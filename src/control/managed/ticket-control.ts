import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageName,
  ManagedTicketStatus,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { blockPendingActionsInTx, type ManagedActionControlBoundary } from './action-control.js'
import { checkRootBudgetForExplicitResumeInTx } from './budget-evidence.js'
import {
  closeOpenCheckTargetsOnTerminalInTx,
  lockCheckTargetForRecovery,
  ticketHasBoundCheckTarget,
} from './check-store.js'
import {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  reverifyAcceptedExecuteInTx,
} from './ticket-resume.js'
import { ciReworkForInput } from './ticket-rework.js'
import { expandManagedTicketScopeInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
  validateManagedTicketStatusTransition,
} from './ticket-store.js'
import {
  reattachWorktreeToBoundBranch,
  resolveExpectedTicketBranchInTx,
  snapshotAndResetWorktree,
} from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  lockWorkflowForTaskResumeInTx,
  syncCancelledNodeAndConvergeWorkflowInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

export { blockPendingActionsInTx, type ManagedActionControlBoundary }

export interface ManagedTicketControlResult extends ManagedActionControlBoundary {
  readonly taskId: string
  readonly status: 'PAUSED' | 'READY' | 'CANCELLED'
  readonly controlGeneration: number
  readonly stage?: ManagedTicketStageName
  readonly adoptedCommit?: string
  readonly worktreeBackupRef?: string
  readonly expandedScopePaths?: readonly string[]
}

export type ResumeManagedTicketMode = 'default' | 'adopt-commit' | 'reset-worktree' | 'reverify'

export interface ResumeManagedTicketOptions {
  readonly mode?: ResumeManagedTicketMode
  readonly expandScope?: readonly string[]
  readonly extendAttempts?: number
}

const RESUME_HANDOFF_CLEANUP_SQL =
  "handoff=((((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'work_turn_handoff' - 'repeated_failure' - 'live_pr_observation' - 'active_writer') #- '{supervision,active_systemic_fault}') #- '{supervision,failover}') #- '{supervision,lease_expiry}') #- '{supervision,technical_rejection}'"

const REVERIFY_RESUME_HANDOFF_CLEANUP_SQL =
  "handoff=((((((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'work_turn_handoff' - 'repeated_failure' - 'live_pr_observation' - 'active_writer' - 'execute_checkpoint' - 'ci_rework' - 'rework_envelope' - 'supervisor_guidance') #- '{supervision,active_systemic_fault}') #- '{supervision,failover}') #- '{supervision,lease_expiry}') #- '{supervision,technical_rejection}') #- '{supervision,non_business_exit}') #- '{supervision,human_reeval}'"

function timestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

async function controlTicket(
  taskId: string,
  target: 'PAUSED' | 'CANCELLED',
  reason: string,
  now: string,
): Promise<Result<ManagedTicketControlResult>> {
  if (!reason.trim()) return err(makeError('SCHEMA_VIOLATION', '控制原因不能为空'))
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '控制时间不是合法时间'))
  return asRole('keel_control', async (c) => {
    const task = await c.query<{
      id: string
      status: string
      control_generation: string | number
    }>(
      `SELECT id,status,control_generation FROM managed_ticket_task
       WHERE id=$1`,
      [taskId],
    )
    const preflight = task.rows[0]
    if (preflight === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    if (['DONE', 'FAILED', 'CANCELLED', 'MERGED'].includes(preflight.status))
      return err(makeError('CONFLICT', `ticket task 当前是 ${preflight.status}，不能人工控制`))
    const transitionCheck = validateManagedTicketStatusTransition(
      preflight.status as ManagedTicketStatus,
      target,
      target === 'PAUSED' ? undefined : 'CancelTicket',
      { allowSameNonTerminal: target === 'PAUSED' },
    )
    if (!transitionCheck.ok) return transitionCheck

    if (target === 'CANCELLED') {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
      if (!wfLock.ok) return wfLock
    }
    let boundary: ManagedActionControlBoundary
    try {
      boundary = await blockPendingActionsInTx(c, taskId, reason, now, {
        rejectStatuses: ['DONE', 'FAILED', 'CANCELLED', 'MERGED'],
      })
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'kind' in error && 'detail' in error) {
        return err(error as ReturnType<typeof makeError>)
      }
      throw error
    }
    const locked = await c.query<{ control_generation: string | number }>(
      'SELECT control_generation FROM managed_ticket_task WHERE id=$1',
      [taskId],
    )
    const generation = Number(locked.rows[0]?.control_generation) + 1
    if (!Number.isSafeInteger(generation) || generation < 1)
      return err(makeError('CONFLICT', 'ticket task 控制代次溢出'))
    await c.query(
      `UPDATE managed_ticket_stage
       SET status='FAILED',error='HUMAN_OVERRODE_ACTIVE_STAGE',ended_at=$2
       WHERE task_id=$1 AND status='RUNNING'`,
      [taskId, now],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET status=$2,control_generation=$3,lease_token=NULL,lease_until=NULL,
           handoff=(COALESCE(handoff,'{}'::jsonb) - 'infra_backoff') #- '{supervision,active_systemic_fault}',
           pending_decision_id=NULL,pending_decision_revision=NULL,
           last_error=$4,updated_at=$1
       WHERE id=$5`,
      [now, target, generation, `${target}: ${reason.trim()}`, taskId],
    )
    await c.query(
      `UPDATE managed_decision_request
       SET status='CANCELLED',updated_at=$2
       WHERE managed_ticket_task_id=$1
         AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
      [taskId, now],
    )
    if (target === 'CANCELLED') {
      await closeOpenCheckTargetsOnTerminalInTx(
        c,
        taskId,
        `TASK_TERMINAL_PRUNED: ${reason.trim()}`,
        now,
      )
      const uncertainOutbox = await c.query(
        `SELECT 1 FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id=$1 AND o.status='UNCERTAIN'
         LIMIT 1`,
        [taskId],
      )
      const hasInflightExternal =
        boundary.executingOutboxIds.length > 0 || uncertainOutbox.rowCount !== 0
      await syncCancelledNodeAndConvergeWorkflowInTx(
        c,
        taskId,
        `CANCELLED: ${reason.trim()}`,
        reason.trim(),
        now,
        {
          skipWorkflowStatusSync: hasInflightExternal,
          preserveClaims: hasInflightExternal,
        },
      )
    }
    await ticketEvent(c, taskId, `ManagedTicket${target === 'PAUSED' ? 'Paused' : 'Cancelled'}`, {
      reason: reason.trim(),
      controlGeneration: generation,
      ...boundary,
    })
    return ok({
      taskId,
      status: target,
      controlGeneration: generation,
      ...boundary,
    })
  })
}

export async function pauseManagedTicket(
  taskId: string,
  reason: string,
  now: string,
): Promise<Result<ManagedTicketControlResult>> {
  return controlTicket(taskId, 'PAUSED', reason, now)
}

export async function cancelManagedTicket(
  taskId: string,
  reason: string,
  now: string,
): Promise<Result<ManagedTicketControlResult>> {
  return controlTicket(taskId, 'CANCELLED', reason, now)
}

/**
 * 显式暂停后的 CI 返工可以回到同一个已接受的本地提交，不重观测旧 PR，也不继承旧凭据。
 * 历史检查记录保留，新的修复仍经过 execute / verify / review / land。
 */
async function canResetBoundCiRework(c: PoolClient, task: ManagedTicketTask): Promise<boolean> {
  if (
    task.current_stage !== 'execute' ||
    task.pending_decision_id !== null ||
    task.lease_token !== null
  )
    return false
  const stages = await listManagedTicketStagesInTx(c, task.id)
  const rework = ciReworkForInput(task.handoff, expectedInputCommit(task, stages))
  if (rework === null) return false
  const latest = (
    await c.query<{ id: string }>(
      'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',
      [task.id],
    )
  ).rows[0]
  if (latest?.id !== rework.target_id) return false
  const target = await lockCheckTargetForRecovery(c, latest.id, 'skip')
  if (
    target === null ||
    target.status !== 'FAILED' ||
    !['CHECK_RED', 'CHECK_TIMEOUT', 'CHECK_NOT_TRIGGERED', 'PR_CONFLICT', 'PR_HEAD_DRIFT'].includes(
      target.failure_kind ?? '',
    ) ||
    target.lease_token !== null ||
    target.head_sha !== rework.head_sha ||
    target.pr_number !== rework.pr_number ||
    target.pr_url !== rework.pr_url
  )
    return false
  const effects = await c.query(
    `SELECT 1
       FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id
      WHERE i.task_id=$1 AND
        (o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN')
         OR (i.action='merge_pr' AND o.status='SUCCEEDED'))
      LIMIT 1`,
    [task.id],
  )
  return effects.rowCount === 0
}

export async function resumeManagedTicket(
  taskId: string,
  now: string,
  options: ResumeManagedTicketOptions = {},
): Promise<Result<ManagedTicketControlResult>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '恢复时间不是合法时间'))
  const mode = options.mode ?? 'default'
  return asRole('keel_control', async (c) => {
    const workflowLock = await lockWorkflowForTaskResumeInTx(c, taskId)
    if (!workflowLock.ok) return workflowLock

    const task = await c.query<ManagedTicketTask>(
      `SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE`,
      [taskId],
    )
    const row = task.rows[0]
    if (row === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    const allowWaitingHumanReverify =
      mode === 'reverify' && (row.status === 'WAITING_HUMAN' || row.status === 'PR_CHECKS_FAILED')
    if (row.status !== 'PAUSED' && !allowWaitingHumanReverify)
      return err(
        makeError(
          'CONFLICT',
          mode === 'reverify'
            ? `ticket task 当前是 ${row.status}，只有 PAUSED、WAITING_HUMAN 或 PR_CHECKS_FAILED 支持 --reverify`
            : `ticket task 当前是 ${row.status}，不是 PAUSED`,
        ),
      )
    if (allowWaitingHumanReverify) {
      const leaseUntilMs = row.lease_until === null ? Number.NaN : Date.parse(row.lease_until)
      const nowMs = Date.parse(now)
      if (row.lease_token !== null && Number.isFinite(leaseUntilMs) && leaseUntilMs > nowMs) {
        return err(
          makeError(
            'CONFLICT',
            '当前待决请求或阶段租约仍在活跃处理中（PROCESSING），请等待完成后再执行 --reverify 或使用 --takeover-processing 接管',
          ),
        )
      }
    }
    assertManagedTicketStatusTransition(
      row.status,
      'READY',
      row.status === 'WAITING_HUMAN'
        ? 'DecisionAccepted'
        : row.status === 'PR_CHECKS_FAILED'
          ? 'AutoRework'
          : 'ResumeTicket',
    )
    if (await ticketHasBoundCheckTarget(taskId, c)) {
      const latestTarget = (
        await c.query<{ status: string; head_sha: string }>(
          'SELECT status, head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',
          [taskId],
        )
      ).rows[0]
      const rawCiRework =
        row.handoff !== null && typeof row.handoff === 'object' && !Array.isArray(row.handoff)
          ? (row.handoff as Record<string, unknown>).ci_rework
          : null
      const ciReworkHead =
        rawCiRework !== null &&
        typeof rawCiRework === 'object' &&
        !Array.isArray(rawCiRework) &&
        typeof (rawCiRework as Record<string, unknown>).head_sha === 'string'
          ? ((rawCiRework as Record<string, unknown>).head_sha as string)
          : null
      const ciReworkHeadAligned = ciReworkHead === null || ciReworkHead === latestTarget?.head_sha
      const rawPrRework =
        row.handoff !== null && typeof row.handoff === 'object' && !Array.isArray(row.handoff)
          ? (row.handoff as Record<string, unknown>).pr_rework
          : null
      const hasPrRework =
        rawPrRework !== null && typeof rawPrRework === 'object' && !Array.isArray(rawPrRework)
      const latestFailedOrRework =
        (latestTarget?.status === 'FAILED' || (hasPrRework && latestTarget?.status === 'READY')) &&
        ciReworkHeadAligned &&
        ['execute', 'verify', 'review', 'land'].includes(row.current_stage) &&
        row.pending_decision_id === null &&
        row.lease_token === null
      const resettable = await canResetBoundCiRework(c, row)
      let allowBoundPrReverify = false
      if (mode === 'reverify' && options.expandScope === undefined) {
        const livePrObs = objectRecord(objectRecord(row.handoff)?.live_pr_observation)
        const externallyMerged = livePrObs?.observed_state === 'MERGED'
        const blockingEffects = await c.query(
          `SELECT 1
             FROM managed_action_outbox o
             JOIN managed_action_intent i ON i.id = o.action_intent_id
            WHERE i.task_id = $1
              AND (
                o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN')
                OR (i.action = 'merge_pr' AND o.status = 'SUCCEEDED')
              )
            LIMIT 1`,
          [taskId],
        )
        allowBoundPrReverify = !externallyMerged && blockingEffects.rowCount === 0
      }
      const allowNarrowResume =
        options.expandScope === undefined &&
        (allowBoundPrReverify ||
          (mode === 'reset-worktree' &&
            (resettable || (latestFailedOrRework && ciReworkHead === null))) ||
          (mode === 'adopt-commit' && latestFailedOrRework))
      if (!allowNarrowResume) {
        return err(
          makeError(
            'CONFLICT',
            resettable
              ? `当前 CI 返工可备份并恢复本地工作区：ticket-resume ${taskId} --reset-worktree；此操作不调整范围或改写远端检查`
              : `任务已绑定 PR，请先运行 keel managed ticket-reconcile-pr ${taskId} 或 keel inspect ticket:${taskId} --view checks 核对远端 PR 状态`,
          ),
        )
      }
    }

    const budgetCheck = await checkRootBudgetForExplicitResumeInTx(c, {
      taskId,
      repoId: row.repo_id,
      now,
    })
    if (!budgetCheck.ok) {
      return err(makeError('CONFLICT', budgetCheck.reason))
    }
    let extendedSliceMaxAttempts: number | null = null
    if (options.extendAttempts !== undefined) {
      if (
        !Number.isSafeInteger(options.extendAttempts) ||
        options.extendAttempts < 1 ||
        options.extendAttempts > 20
      ) {
        return err(makeError('SCHEMA_VIOLATION', '--extend-attempts 必须是 1..20 的整数'))
      }
      if (
        budgetCheck.remainingExplicitAttempts !== null &&
        budgetCheck.remainingExplicitAttempts <= 0
      ) {
        return err(
          makeError('CONFLICT', `ticket ${row.ticket_id} 已达所有者显式尝试上限，无法扩充尝试预算`),
        )
      }
      const allowedExtra =
        budgetCheck.remainingExplicitAttempts === null
          ? options.extendAttempts
          : Math.min(options.extendAttempts, budgetCheck.remainingExplicitAttempts)
      extendedSliceMaxAttempts = Math.max(row.max_attempts, row.attempts) + allowedExtra
    } else if (row.attempts >= row.max_attempts) {
      if (!budgetCheck.highAutonomy) {
        return err(
          makeError(
            'CONFLICT',
            `ticket ${row.ticket_id} 尝试预算已耗尽（${row.attempts}/${row.max_attempts}），需人工调整预算`,
          ),
        )
      }
      if (
        budgetCheck.remainingExplicitAttempts !== null &&
        budgetCheck.remainingExplicitAttempts <= 0
      ) {
        return err(
          makeError('CONFLICT', `ticket ${row.ticket_id} 已达所有者显式尝试上限，无法恢复执行`),
        )
      }
      const step =
        budgetCheck.remainingExplicitAttempts === null
          ? 4
          : Math.min(4, budgetCheck.remainingExplicitAttempts)
      extendedSliceMaxAttempts = Math.max(row.max_attempts, row.attempts + step)
    }

    const generation = Number(row.control_generation) + 1
    let expandedScopePaths: readonly string[] | undefined
    let hasExpandSavepoint = false
    const failWithRollback = async <T>(result: Result<T>): Promise<Result<T>> => {
      if (hasExpandSavepoint) {
        await c.query('ROLLBACK TO SAVEPOINT keel_before_expand_scope')
      }
      return result
    }

    if (options.expandScope !== undefined) {
      if (options.expandScope.length === 0) {
        return err(makeError('SCHEMA_VIOLATION', '--expand-scope 至少需要指定一个相对路径'))
      }
      await c.query('SAVEPOINT keel_before_expand_scope')
      hasExpandSavepoint = true
      const expanded = await expandManagedTicketScopeInTx(c, row, options.expandScope, generation)
      if (!expanded.ok) return failWithRollback(expanded)
      expandedScopePaths = expanded.value.nextScopePaths
    }

    const keepAcceptedExecute =
      mode === 'reverify'
        ? options.expandScope === undefined &&
          ['execute', 'verify', 'review', 'land'].includes(row.current_stage) &&
          (await reverifyAcceptedExecuteInTx(c, row, now, { explicitReverify: true }))
        : mode === 'default' &&
          options.expandScope === undefined &&
          row.current_stage === 'execute' &&
          (await reverifyAcceptedExecuteInTx(c, row, now))
    if (mode === 'reverify' && row.current_stage !== 'verify' && !keepAcceptedExecute) {
      return failWithRollback(
        err(makeError('CONFLICT', '没有可直接重验的已接纳提交；新的或尚未确认的改动仍需完成开发')),
      )
    }
    if (mode === 'reverify' && !keepAcceptedExecute) {
      const boundNode = await workflowNodeForTicketInTx(c, taskId)
      if (boundNode !== null) {
        await invalidateNodeEvidence(
          c,
          boundNode.workflow_id,
          boundNode.id,
          'ticket_resume_reverify',
          ['verify', 'review', 'land'],
        )
      }
    }

    if (mode === 'adopt-commit') {
      const adopted = await adoptManagedTicketCommitInTx(c, row, now)
      if (!adopted.ok) return failWithRollback(adopted)
      const nextStage = adopted.value.nextStage ?? 'verify'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',current_stage=$6,attempts=GREATEST(attempts,$4),
             max_attempts=GREATEST(max_attempts, COALESCE($5, max_attempts)),
             ${RESUME_HANDOFF_CLEANUP_SQL},
             control_generation=$2,lease_token=NULL,lease_until=NULL,
             last_error=NULL,updated_at=$1
         WHERE id=$3`,
        [now, generation, taskId, adopted.value.attempt, extendedSliceMaxAttempts, nextStage],
      )
      await ticketEvent(c, taskId, 'ManagedTicketResumed', {
        controlGeneration: generation,
        mode,
        adoptedCommit: adopted.value.commit,
        nextStage,
        ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
      })
      await syncWorkflowOnTaskResumeInTx(c, taskId, now)
      return ok({
        taskId,
        status: 'READY',
        stage: nextStage,
        adoptedCommit: adopted.value.commit,
        ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
        controlGeneration: generation,
        blockedOutboxIds: [],
        executingOutboxIds: [],
      })
    }

    const assessment = keepAcceptedExecute ? null : await assessTicketResumeWorktree(c, row)
    const forceVerifyStage = mode === 'reverify' || keepAcceptedExecute
    const resumeStage = forceVerifyStage ? 'verify' : row.current_stage
    if (mode === 'reset-worktree' && assessment !== null) {
      if (assessment.kind === 'missing_worktree') {
        return failWithRollback(err(makeError('WORKSPACE_ERROR', assessment.detail)))
      }
      let worktreeBackupRef: string | undefined
      if (assessment.kind !== 'clean') {
        const expectedBranch = await resolveExpectedTicketBranchInTx(c, row)
        const cleaned = await snapshotAndResetWorktree(
          row.worktree_path,
          assessment.expectedInput,
          taskId,
          now,
          expectedBranch,
        )
        if (!cleaned.ok) return failWithRollback(cleaned)
        worktreeBackupRef = cleaned.value.backupRef
        await ticketEvent(c, taskId, 'ManagedTicketWorktreeCleaned', {
          ...cleaned.value,
          reason: 'ticket_resume_reset',
        })
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',${RESUME_HANDOFF_CLEANUP_SQL},
             max_attempts=COALESCE($4, max_attempts),
             control_generation=$2,lease_token=NULL,lease_until=NULL,
             last_error=NULL,updated_at=$1
         WHERE id=$3`,
        [now, generation, taskId, extendedSliceMaxAttempts],
      )
      await ticketEvent(c, taskId, 'ManagedTicketResumed', {
        controlGeneration: generation,
        mode,
        ...(worktreeBackupRef === undefined ? {} : { worktreeBackupRef }),
        ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
      })
      await syncWorkflowOnTaskResumeInTx(c, taskId, now)
      return ok({
        taskId,
        status: 'READY',
        stage: row.current_stage,
        ...(worktreeBackupRef === undefined ? {} : { worktreeBackupRef }),
        ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
        controlGeneration: generation,
        blockedOutboxIds: [],
        executingOutboxIds: [],
      })
    }

    if (assessment?.kind === 'adoptable_commit') {
      return failWithRollback(
        err(
          makeError(
            'CONFLICT',
            `检测到 execute 阶段已提交成品 ${assessment.head} 领先于绑定输入 ${assessment.expectedInput}；` +
              `请使用 \`keel managed ticket-resume ${taskId} --adopt-commit\` 校验并直接进入 verify，` +
              `或使用 \`keel managed ticket-resume ${taskId} --reset-worktree\` 备份至 refs/keel/backups/ 后重置`,
          ),
        ),
      )
    }
    if (assessment?.kind === 'drifted') {
      // #721-35：若仅因 detached HEAD / 脱离 ai/* 分支被判为 drifted，而工作树干净且 HEAD 精确等于 expectedInput，直接自动归位放行
      if (assessment.clean && assessment.head === assessment.expectedInput) {
        const expectedBranch = await resolveExpectedTicketBranchInTx(c, row)
        const reattached = await reattachWorktreeToBoundBranch({
          worktreePath: row.worktree_path,
          expectedBranch,
          targetHeadSha: assessment.expectedInput,
          baselineCommit: row.baseline_commit,
          expectedInputCommit: assessment.expectedInput,
        })
        if (!reattached.ok) return failWithRollback(reattached)
      } else {
        return failWithRollback(
          err(
            makeError(
              'CONFLICT',
              `worktree 存在${assessment.clean ? '' : '未提交改动或'}漂移` +
                `（HEAD=${assessment.head}，绑定输入=${assessment.expectedInput}）；` +
                `直接恢复会被认领校验再次暂停，请使用 \`keel managed ticket-resume ${taskId} --reset-worktree\` 自动备份现场并重置后恢复`,
            ),
          ),
        )
      }
    }

    if (assessment?.kind === 'missing_worktree' && mode === 'reverify') {
      return failWithRollback(err(makeError('WORKSPACE_ERROR', assessment.detail)))
    }

    if (allowWaitingHumanReverify || (mode === 'reverify' && row.pending_decision_id !== null)) {
      await c.query(
        `UPDATE managed_decision_request
         SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [taskId, now],
      )
    }
    await c.query(
      `UPDATE managed_ticket_stage
       SET status='FAILED', error='HUMAN_OVERRODE_ACTIVE_STAGE', ended_at=$2
       WHERE task_id=$1 AND status='RUNNING'`,
      [taskId, now],
    )
    const grantReworkHeadroom =
      (mode === 'reverify' && !keepAcceptedExecute) ||
      (row.last_error ?? '').startsWith('REWORK_LIMIT')
    const handoffCleanupSql =
      mode === 'reverify' ? REVERIFY_RESUME_HANDOFF_CLEANUP_SQL : RESUME_HANDOFF_CLEANUP_SQL
    await c.query(
      grantReworkHeadroom
        ? `UPDATE managed_ticket_task
           SET status='READY',rework_count=LEAST(rework_count, 2),
               current_stage=CASE WHEN $5::boolean THEN 'verify' ELSE current_stage END,
               pending_decision_id=NULL,pending_decision_revision=NULL,
               max_attempts=COALESCE($4, max_attempts),
               ${handoffCleanupSql},
               control_generation=$2,lease_token=NULL,lease_until=NULL,
               last_error=NULL,updated_at=$1
           WHERE id=$3`
        : `UPDATE managed_ticket_task
           SET status='READY',${handoffCleanupSql},
               current_stage=CASE WHEN $5::boolean THEN 'verify' ELSE current_stage END,
               pending_decision_id=NULL,pending_decision_revision=NULL,
               max_attempts=COALESCE($4, max_attempts),
               control_generation=$2,lease_token=NULL,lease_until=NULL,
               last_error=NULL,updated_at=$1
           WHERE id=$3`,
      [now, generation, taskId, extendedSliceMaxAttempts, forceVerifyStage],
    )
    await ticketEvent(c, taskId, 'ManagedTicketResumed', {
      controlGeneration: generation,
      mode,
      ...(forceVerifyStage ? { nextStage: resumeStage } : {}),
      ...(allowWaitingHumanReverify ? { cancelledWaitingHumanDecision: true } : {}),
      ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
    })
    await syncWorkflowOnTaskResumeInTx(c, taskId, now)
    return ok({
      taskId,
      status: 'READY',
      stage: resumeStage,
      ...(expandedScopePaths === undefined ? {} : { expandedScopePaths }),
      controlGeneration: generation,
      blockedOutboxIds: [],
      executingOutboxIds: [],
    })
  })
}
