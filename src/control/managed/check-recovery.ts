import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { canReissueCheckPermitForCurrentGenerationInTx, getActionIntent } from './action-store.js'
import { validateCheckWorktree } from './check-gateway.js'
import { observeBoundPullRequest } from './check-reconcile.js'
import {
  checkAuthorizationAvailable,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import {
  CHECK_REOBSERVATION_CATEGORY,
  cancelStaleDecisionRequestForReevalInTx,
  defaultTechnicalDecisionExpiresAt,
  getDecisionRequest,
  hasHumanConfirmedResolutionInTx,
  openDecisionRequestForTicket,
  resolveCheckReobservationDecision,
} from './decision-store.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import { rearmSameHeadCheckTargetCheckingInTx } from './same-head-check-settlement.js'
import { restoreSameHeadStageAndWorkflowEvidenceInTx } from './same-head-evidence.js'
import { assertManagedTicketStatusTransition, objectRecord, ticketEvent } from './ticket-store.js'
import {
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

function decisionKey(task: ManagedTicketTask, target: ManagedCheckTargetRecord): string {
  return `check-reobserve.${sha256CanonicalJson({
    target: target.id,
    attempt: target.attempts,
    failure: target.failure_kind ?? target.last_error,
    package: task.package_digest,
    generation: task.control_generation,
    stage: task.current_stage,
  })}`
}

function failureCanBeObserved(target: ManagedCheckTargetRecord): boolean {
  if (target.failure_kind !== null)
    return (
      target.failure_kind === 'CHECK_RED' ||
      target.failure_kind === 'CHECK_TIMEOUT' ||
      target.failure_kind === 'CHECK_NOT_TRIGGERED'
    )
  return (
    target.last_error?.startsWith('CHECK_TIMEOUT:') === true ||
    target.last_error?.startsWith('CHECK_NOT_TRIGGERED:') === true ||
    target.last_error?.startsWith('required check 未成功：') === true
  )
}

async function lockTargetWorkflowIfNeededInTx(c: PoolClient, targetId: string): Promise<void> {
  const row = (
    await c.query<{ task_id: string; status: string }>(
      `SELECT ct.task_id, t.status
       FROM managed_check_target ct
       JOIN managed_ticket_task t ON t.id = ct.task_id
       WHERE ct.id=$1`,
      [targetId],
    )
  ).rows[0]
  if (row !== undefined && row.status !== 'PR_CHECKS_FAILED') {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, row.task_id)
    if (!wfLock.ok) throw wfLock.error
  }
}

async function recoveryBinding(c: PoolClient, targetId: string) {
  await lockTargetWorkflowIfNeededInTx(c, targetId)
  const target = await lockCheckTargetForRecovery(c, targetId)
  if (target === null) throw makeError('NOT_FOUND', '找不到 check target')
  const task = (
    await c.query<ManagedTicketTask>(
      'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
      [target.task_id],
    )
  ).rows[0]
  if (
    task === undefined ||
    (task.completion_target !== 'pr_ready' && task.completion_target !== 'merged') ||
    task.lease_token !== null ||
    target.status !== 'FAILED' ||
    target.lease_token !== null ||
    !failureCanBeObserved(target)
  ) {
    throw makeError('CONFLICT', '当前失败原因不允许重观测，请先对账并检查本地证据')
  }

  if (task.status === 'PR_CHECKS_FAILED') {
    if (task.current_stage !== 'land') {
      throw makeError('CONFLICT', '当前失败原因不允许重观测，请先对账并检查本地证据')
    }
    if (target.reobserve_deadline_at !== null) {
      throw makeError('CONFLICT', 'check 独立重观测预算已耗尽')
    }
    return { target, task }
  }

  if (
    (task.status !== 'PAUSED' && task.status !== 'WAITING_HUMAN' && task.status !== 'READY') ||
    !['land', 'execute', 'verify', 'review'].includes(task.current_stage) ||
    (task.last_error ?? '').startsWith('MUST_STOP:') ||
    (task.last_error ?? '').startsWith('UNAUTHORIZED_ACTION:')
  ) {
    throw makeError('CONFLICT', '当前失败原因不允许重观测，请先对账并检查本地证据')
  }

  const latestTarget = (
    await c.query<{ id: string }>(
      'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [task.id],
    )
  ).rows[0]
  if (latestTarget?.id !== target.id) {
    throw makeError('CONFLICT', '该 check target 已被更新的检查目标替代，请使用最新检查目标')
  }

  const worktree = await validateCheckWorktree(task, target)
  if (!worktree.ok) {
    throw makeError(
      'CONFLICT',
      `当前本地工作区不在同一干净提交上，无法直接重观测该 PR 检查目标（${worktree.error.detail}）`,
    )
  }

  return { target, task }
}

async function canReplacePendingDecisionForManualReobserveInTx(
  c: PoolClient,
  task: ManagedTicketTask,
): Promise<boolean> {
  if (task.pending_decision_id === null || task.pending_decision_revision === null) {
    return true
  }
  if (task.status === 'PR_CHECKS_FAILED') {
    return false
  }
  if (await hasHumanConfirmedResolutionInTx(c, task.pending_decision_id)) {
    return false
  }
  const existing = await getDecisionRequest(
    task.pending_decision_id,
    task.pending_decision_revision,
    c,
  )
  if (existing === null) return true
  if (
    existing.kind === 'approval' ||
    existing.action_category === 'merge_pr' ||
    existing.action_category === 'merge_pr.redline' ||
    existing.action_category === 'business_tradeoff' ||
    existing.decision_key.startsWith('ticket.must_stop') ||
    existing.decision_key.startsWith('merge_pr.')
  ) {
    return false
  }
  return true
}

async function checkManualReobserveAuthorizationInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  target: ManagedCheckTargetRecord,
  now: string,
): Promise<boolean> {
  if (await checkAuthorizationAvailable(c, target, task.control_generation, now)) {
    return true
  }
  if (task.status === 'PR_CHECKS_FAILED') {
    return false
  }
  await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
    taskId: task.id,
    headSha: target.head_sha,
    diffDigest: target.diff_digest,
    now,
  })
  const intent = await getActionIntent(target.action_intent_id, c)
  if (intent === null) return false
  return canReissueCheckPermitForCurrentGenerationInTx(c, {
    task: {
      id: task.id,
      repo_id: task.repo_id,
      status: 'CHECKING',
      last_error: null,
    },
    intent,
    now,
  })
}

export async function requestCheckReobservation(
  targetId: string,
  now: string,
): Promise<Result<DecisionRequest>> {
  try {
    return await asRole('keel_control', async (c) => {
      const { target, task } = await recoveryBinding(c, targetId)
      const key = decisionKey(task, target)
      const prior = (
        await c.query<{ id: string; revision: number }>(
          `SELECT id,revision FROM managed_decision_request
           WHERE managed_ticket_task_id=$1 AND decision_key=$2 ORDER BY revision DESC LIMIT 1`,
          [task.id, key],
        )
      ).rows[0]
      if (prior !== undefined) {
        const existing = await getDecisionRequest(prior.id, prior.revision, c)
        if (
          existing?.status === 'WAITING_HUMAN' &&
          task.pending_decision_id === prior.id &&
          task.pending_decision_revision === prior.revision
        )
          return ok(existing)
        return err(makeError('CONFLICT', '同一失败原因的恢复决定已经处理'))
      }
      if (task.pending_decision_id !== null) {
        if (!(await canReplacePendingDecisionForManualReobserveInTx(c, task))) {
          return err(makeError('CONFLICT', 'ticket 已有待决请求'))
        }
        await c.query(
          `UPDATE managed_decision_request
           SET status='CANCELLED', updated_at=$2
           WHERE managed_ticket_task_id=$1
             AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
          [task.id, now],
        )
      }
      if (!(await checkManualReobserveAuthorizationInTx(c, task, target, now)))
        return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
      const expiresAt = defaultTechnicalDecisionExpiresAt({
        kind: 'recovery',
        actionCategory: CHECK_REOBSERVATION_CATEGORY,
        decisionKey: key,
        nowIso: now,
      })
      const opened = await openDecisionRequestForTicket(
        {
          task_id: task.id,
          repo_id: task.repo_id,
          stage: task.current_stage,
          attempt: target.attempts,
          decision_key: key,
          kind: 'recovery',
          question:
            `PR #${target.pr_number} (${target.head_sha}) 检查失败。${target.last_error ?? ''}`.slice(
              0,
              16000,
            ),
          options: ['重新观测同一 PR、同一提交的 required checks', '停止并保留失败状态'],
          action_category: CHECK_REOBSERVATION_CATEGORY,
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`check-target:${target.id}`],
          },
          workflow_digest: task.package_digest,
          ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
        },
        now,
        c,
      )
      if (!opened.ok) return opened
      await c.query(
        `UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3,updated_at=$4
         WHERE id=$1`,
        [task.id, opened.value.id, opened.value.revision, now],
      )
      await ticketEvent(c, task.id, 'ManagedCheckReobservationRequested', {
        targetId,
        requestId: opened.value.id,
        revision: opened.value.revision,
        reason: target.last_error,
      })
      return opened
    })
  } catch (cause) {
    return err(errorFrom(cause, 'CONFLICT', '无法创建 check 恢复决定'))
  }
}

export async function answerCheckReobservation(
  input: {
    readonly targetId: string
    readonly requestId: string
    readonly revision: number
    readonly optionId: 'option-1' | 'option-2'
  },
  gateway: PullRequestStateGateway,
  now: () => string = () => new Date().toISOString(),
): Promise<
  Result<{
    status: 'CHECKING' | 'PR_CHECKS_FAILED' | 'PAUSED' | 'WAITING_HUMAN' | 'READY'
    targetId: string
  }>
> {
  try {
    const preview = await asRole('keel_control', (c) => recoveryBinding(c, input.targetId))
    if (
      preview.task.pending_decision_id !== input.requestId ||
      preview.task.pending_decision_revision !== input.revision
    )
      return err(makeError('CONFLICT', 'ticket 未等待该 check 恢复决定版本'))
    const reobserve = input.optionId === 'option-1'
    if (reobserve) {
      const remote = await observeBoundPullRequest(preview.target, gateway)
      if (!remote.ok) return remote
      if (remote.value.disposition !== 'OPEN')
        return err(
          makeError(
            'STALE_EVIDENCE',
            remote.value.disposition === 'MERGED'
              ? 'PR_MERGED_EVIDENCE_MISSING: PR 已合并，缺少已接纳的检查证据'
              : 'PR_CLOSED_UNMERGED: PR 已关闭且未合并',
          ),
        )
    }
    return await asRole('keel_control', async (c) => {
      const { task, target } = await recoveryBinding(c, input.targetId)
      const key = decisionKey(task, target)
      if (
        key !== decisionKey(preview.task, preview.target) ||
        task.pending_decision_id !== input.requestId ||
        task.pending_decision_revision !== input.revision
      )
        throw makeError('CONFLICT', 'check 恢复绑定或 ticket 控制代次已变化')
      if (reobserve) {
        const worktree = await validateCheckWorktree(task, target)
        if (!worktree.ok) return worktree
      }
      const checkedAt = now()

      if (task.status === 'PR_CHECKS_FAILED') {
        if (
          reobserve &&
          !(await checkAuthorizationAvailable(c, target, task.control_generation, checkedAt))
        )
          return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
        const resolution = await resolveCheckReobservationDecision(c, {
          ...input,
          taskId: task.id,
          decisionKey: key,
          now: checkedAt,
        })
        if (reobserve) {
          await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
            taskId: task.id,
            headSha: target.head_sha,
            diffDigest: target.diff_digest,
            now: checkedAt,
          })
          await c.query(
            `UPDATE managed_check_target SET status='CHECKING',next_attempt_at=$2,
               reobserve_deadline_at=$2::timestamptz + (deadline_at - created_at),updated_at=$2
             WHERE id=$1`,
            [target.id, checkedAt],
          )
        }
        const status = reobserve ? 'CHECKING' : 'PR_CHECKS_FAILED'
        assertManagedTicketStatusTransition(
          task.status,
          status,
          reobserve ? 'ManualReobserve' : undefined,
          { allowSameNonTerminal: true },
        )
        await c.query(
          `UPDATE managed_ticket_task SET status=$2,pending_decision_id=NULL,
             pending_decision_revision=NULL,updated_at=$3 WHERE id=$1`,
          [task.id, status, checkedAt],
        )
        await ticketEvent(c, task.id, 'ManagedCheckReobservationDecided', {
          targetId: target.id,
          requestId: input.requestId,
          revision: input.revision,
          resolutionId: resolution.id,
          reobserve,
          previousAttempt: target.attempts,
        })
        return ok({ status, targetId: target.id })
      }

      const resolution = await resolveCheckReobservationDecision(c, {
        ...input,
        taskId: task.id,
        decisionKey: key,
        now: checkedAt,
      })
      if (!reobserve) {
        const preservedStatus: 'PAUSED' | 'WAITING_HUMAN' | 'READY' =
          task.status === 'PAUSED' || task.status === 'WAITING_HUMAN' ? task.status : 'READY'
        await c.query(
          `UPDATE managed_ticket_task
           SET pending_decision_id=NULL, pending_decision_revision=NULL, updated_at=$2
           WHERE id=$1`,
          [task.id, checkedAt],
        )
        await ticketEvent(c, task.id, 'ManagedCheckReobservationDecided', {
          targetId: target.id,
          requestId: input.requestId,
          revision: input.revision,
          resolutionId: resolution.id,
          reobserve: false,
          previousAttempt: target.attempts,
        })
        return ok({
          status: preservedStatus,
          targetId: target.id,
        })
      }

      const nextGen = Number(task.control_generation) + 1
      const trigger = task.status === 'READY' ? 'ManualReobserve' : 'SupervisorReobserve'
      assertManagedTicketStatusTransition(task.status, 'CHECKING', trigger)
      await c.query(
        `UPDATE managed_ticket_task
         SET status='CHECKING',
             current_stage='land',
             control_generation=$2,
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             updated_at=$3
         WHERE id=$1`,
        [task.id, nextGen, checkedAt],
      )
      const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
        task: {
          ...task,
          status: 'CHECKING',
          control_generation: nextGen,
          last_error: null,
        },
        target,
        now: checkedAt,
        allowRefreshExhaustedWindow: true,
        decisionBinding: {
          request_id: input.requestId,
          request_revision: input.revision,
          resolution_id: resolution.id,
          digest: resolution.context_digest,
        },
        actorId: 'local-operator',
        reason: '人工执行 action-check-reobserve 重新观测同一提交 PR 检查',
      })
      if (!rearmed.ok) {
        throw rearmed.error
      }
      const cleanedHandoff = { ...rearmed.value.evidenceRestored.cleanedHandoff }
      delete cleanedHandoff.tianwen_failover
      delete cleanedHandoff.active_writer
      delete cleanedHandoff.infra_backoff
      delete cleanedHandoff.repeated_failure
      delete cleanedHandoff.execute_checkpoint
      delete cleanedHandoff.live_pr_observation
      delete cleanedHandoff.same_head_ci_probe
      const sup = objectRecord(cleanedHandoff.supervision)
      if (sup !== null) {
        const nextSup = { ...sup }
        delete nextSup.non_business_exit
        delete nextSup.human_reeval
        delete nextSup.lease_expiry
        delete nextSup.technical_rejection
        delete nextSup.active_rescue
        if (Object.keys(nextSup).length === 0) {
          delete cleanedHandoff.supervision
        } else {
          cleanedHandoff.supervision = nextSup
        }
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff=$2::jsonb
         WHERE id=$1`,
        [task.id, JSON.stringify(cleanedHandoff)],
      )
      await syncWorkflowOnTaskResumeInTx(c, task.id, checkedAt)
      await moveWorkflowNodeAndSyncInTx(c, task.id, 'WAITING_GATEWAY', null, checkedAt)
      await ticketEvent(c, task.id, 'ManagedCheckReobservationDecided', {
        targetId: rearmed.value.target.id,
        previousTargetId: target.id,
        refreshedTarget: rearmed.value.refreshedTarget,
        requestId: input.requestId,
        revision: input.revision,
        resolutionId: resolution.id,
        reobserve: true,
        previousAttempt: target.attempts,
        controlGeneration: nextGen,
      })
      return ok({ status: 'CHECKING', targetId: rearmed.value.target.id })
    })
  } catch (cause) {
    return err(errorFrom(cause, 'CONFLICT', '无法结算 check 恢复决定'))
  }
}

/** 只消除已经被新事实清除的技术冲突，不代答、补预算或继续同一份失败证据。 */
export async function reobserveClearedPrConflict(
  taskId: string,
  gateway: PullRequestStateGateway,
  now: () => string,
  expected?: { readonly targetId: string; readonly headSha: string },
): Promise<boolean> {
  const snapshot = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{
        id: string
        control_generation: string
        request_id: string
        revision: number
        input_digest: string
        target_id: string
      }>(
        `SELECT t.id,t.control_generation,r.id AS request_id,r.revision,r.input_digest,ct.id AS target_id
         FROM managed_ticket_task t
         JOIN managed_decision_request r ON r.id=t.pending_decision_id
           AND r.revision=t.pending_decision_revision
         JOIN LATERAL (
           SELECT id,status,failure_kind,reobserve_deadline_at,lease_token
           FROM managed_check_target WHERE task_id=t.id ORDER BY created_at DESC,id DESC LIMIT 1
         ) ct ON true
         WHERE t.id=$1 AND t.status='WAITING_HUMAN' AND t.current_stage='land'
           AND t.last_error LIKE 'CI_REWORK_LIMIT:%' AND t.lease_token IS NULL
           AND r.managed_ticket_task_id=t.id AND r.repo_id=t.repo_id
           AND r.status='WAITING_HUMAN' AND r.kind='recovery'
           AND r.action_category='ticket.ci.rework-limit'
           AND r.impact->'affected_resources'=jsonb_build_array('check-target:' || ct.id::text)
           AND ct.status='FAILED' AND ct.failure_kind='PR_CONFLICT'
           AND ct.reobserve_deadline_at IS NULL AND ct.lease_token IS NULL`,
        [taskId],
      )
    ).rows[0]
    if (row === undefined) return null
    const target = await lockCheckTargetForRecovery(c, row.target_id)
    if (
      target === null ||
      (expected !== undefined &&
        (target.id !== expected.targetId || target.head_sha !== expected.headSha)) ||
      !(await checkAuthorizationAvailable(c, target, Number(row.control_generation), now()))
    )
      return null
    return { ...row, target }
  })
  if (snapshot === null) return false

  const remote = await observeBoundPullRequest(snapshot.target, gateway)
  if (
    !remote.ok ||
    remote.value.disposition !== 'OPEN' ||
    remote.value.mergeable !== true ||
    !['clean', 'blocked', 'unstable'].includes(remote.value.mergeableState ?? '') ||
    !/^[a-f0-9]{40}$/.test(remote.value.baseSha ?? '')
  )
    return false

  return asRole('keel_control', async (c) => {
    if (!(await lockWorkflowForTaskResumeInTx(c, taskId)).ok) return false
    const lockedRequest = await c.query(
      `SELECT id FROM managed_decision_request
       WHERE id=$1 AND revision=$2 AND input_digest=$3 AND status='WAITING_HUMAN'
       FOR UPDATE SKIP LOCKED`,
      [snapshot.request_id, snapshot.revision, snapshot.input_digest],
    )
    if (lockedRequest.rowCount !== 1) return false
    const target = await lockCheckTargetForRecovery(c, snapshot.target.id)
    const task = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [taskId],
      )
    ).rows[0]
    const at = now()
    if (
      task?.status !== 'WAITING_HUMAN' ||
      task.current_stage !== 'land' ||
      task.last_error?.startsWith('CI_REWORK_LIMIT:') !== true ||
      Number(task.control_generation) !== Number(snapshot.control_generation) ||
      task.pending_decision_id !== snapshot.request_id ||
      task.pending_decision_revision !== snapshot.revision ||
      task.lease_token !== null ||
      target?.status !== 'FAILED' ||
      target.failure_kind !== 'PR_CONFLICT' ||
      target.lease_token !== null ||
      target.reobserve_deadline_at !== null ||
      target.permit_id !== snapshot.target.permit_id ||
      target.head_sha !== snapshot.target.head_sha ||
      target.attempts !== snapshot.target.attempts ||
      !(await checkAuthorizationAvailable(c, target, task.control_generation, at)) ||
      !(await checkHighAutonomyRootBudgetInTx(c, { taskId, repoId: task.repo_id, now: at })).allowed
    )
      return false
    const latest = await c.query<{ id: string }>(
      'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',
      [taskId],
    )
    if (latest.rows[0]?.id !== target.id) return false
    const worktree = await validateCheckWorktree(task, target)
    if (!worktree.ok) return false
    const cancelled = await cancelStaleDecisionRequestForReevalInTx(
      c,
      snapshot.request_id,
      snapshot.revision,
      at,
    )
    if (!cancelled.ok) return false
    assertManagedTicketStatusTransition(task.status, 'CHECKING', 'SupervisorReobserve')
    await c.query(
      `UPDATE managed_check_target SET status='CHECKING',next_attempt_at=$2,
         reobserve_deadline_at=$2::timestamptz+(deadline_at-created_at),updated_at=$2
       WHERE id=$1`,
      [target.id, at],
    )
    await c.query(
      `UPDATE managed_ticket_task SET status='CHECKING',pending_decision_id=NULL,
         pending_decision_revision=NULL,last_error=NULL,updated_at=$2 WHERE id=$1`,
      [taskId, at],
    )
    await syncWorkflowOnTaskResumeInTx(c, taskId, at)
    await ticketEvent(c, taskId, 'ManagedCheckAutoReobserved', {
      targetId: target.id,
      prNumber: target.pr_number,
      headSha: target.head_sha,
      baseSha: remote.value.baseSha,
      previousFailureKind: 'PR_CONFLICT',
      reason: 'remote_conflict_cleared',
    })
    return true
  })
}
