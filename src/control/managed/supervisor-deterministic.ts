/**
 * 天问监督器零 LLM 确定性恢复模块（#393 / #373）。
 *
 * 职责边界：
 *   - 优先以零模型调用处理明确可由事实与受控原语收敛的异常：
 *     `uncertain_action`、`stale_outbox_wait`、`orphaned_gateway_wait`、`heartbeat_only_stall`、
 *     `expired_lease_stall`、`ready_budget_exhausted`、`missing_check_target`、`desynced_check_ready`、
 *     `stale_check_target`、`stalled_pr_ready`、`expired_decision_wait` / `expired_supervisor_decision`、
 *     `orphaned_waiting_human`、`pr_checks_failed`、可恢复 worktree 与 `non_business_exit` 冷却收口；
 *   - 复用 `terminateTaskNonBusinessInTx` 与 `escalateTaskForHumanInTx`，严守 `workflow -> task` 锁序。
 */

import type { PoolClient } from 'pg'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { canonicalJson } from '../../shared/canonical-json.js'
import { reconcileUncertainActions } from './action-gateway.js'
import { expireExecutingActions } from './action-store.js'
import {
  deriveRepoExplicitMaxAttempts,
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
  settleRootDispatchBudgetInTx,
} from './budget-evidence.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { checkAuthorizationAvailable, lockCheckTargetForRecovery } from './check-store.js'
import {
  cancelStaleDecisionRequestForReevalInTx,
  getDecisionRequest,
  hasHumanConfirmedResolutionInTx,
  openDecisionRequestForTicket,
  readDecisionResolution,
} from './decision-store.js'
import {
  DEFAULT_NON_BUSINESS_COOLDOWN_MS,
  filterActiveDelegationPolicies,
  MAX_NON_BUSINESS_COOLDOWN_RETRIES,
  type NonBusinessExitMetadata,
  readNonBusinessExitState,
} from './escalation-policy.js'
import {
  DEFAULT_LIVENESS_THRESHOLDS,
  isManualPauseError,
  type LivenessThresholds,
} from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { optionContinues } from './policy-store.js'
import { mergeSupervisionHandoffJson, readSupervisionState } from './supervisor-handoff.js'
import {
  escalateTaskForHumanInTx,
  terminateTaskNonBusinessInTx,
} from './supervisor-human-reeval.js'
import {
  inspectWorktreeSnapshotForHead,
  syncOrphanedGatewayReceiptInTx,
  tryPausedTechnicalRecovery,
  tryRecoverPausedCiNoPathOnNewFacts,
  tryReobserveDueHeadDriftCooldown,
} from './supervisor-paused-recovery.js'
import {
  readHeartbeatStallForFenceInTx,
  type SelectedAnomalyCandidate,
  SUPERVISOR_ACTION_CATEGORY,
  type TianwenSupervisorDeps,
  type TianwenSupervisorTickResult,
} from './supervisor-scanner.js'
import { sanitizeSystemicText } from './systemic-healing-store.js'
import { assessTicketResumeWorktree } from './ticket-resume.js'
import {
  assertManagedTicketStatusTransition,
  objectRecord,
  ticketEvent,
  toIsoString,
} from './ticket-store.js'
import { type ActiveWriterProcessInfo, confirmWriterProcessExited } from './ticket-workspace.js'
import {
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

// 兼容投影可展示旧记录；不可把未知归因或无效到期时刻当成可执行退出。
function readDeterministicNonBusinessExit(handoff: unknown): NonBusinessExitMetadata | null {
  const raw = objectRecord(objectRecord(objectRecord(handoff)?.supervision)?.non_business_exit)
  const exit = readNonBusinessExitState(handoff)
  if (
    raw === null ||
    exit === null ||
    raw.attribution !== exit.attribution ||
    raw.retry_condition !== exit.retry_condition ||
    raw.cooldown_attempts !== exit.cooldown_attempts ||
    raw.next_retry_at !== exit.next_retry_at ||
    !Number.isFinite(Date.parse(exit.exited_at)) ||
    (exit.next_retry_at !== null && !Number.isFinite(Date.parse(exit.next_retry_at))) ||
    (exit.attribution === 'no_feasible_path' && exit.next_retry_at !== null)
  )
    return null
  return exit
}

function isNonBusinessRetryDue(exit: NonBusinessExitMetadata, now: string) {
  return exit.next_retry_at !== null && Date.parse(exit.next_retry_at) <= Date.parse(now)
}

async function lockCurrentNonBusinessExit(
  c: PoolClient,
  scanned: ManagedTicketTask,
  scannedExit: NonBusinessExitMetadata,
  nowFn: () => string,
) {
  const wfLock = await lockWorkflowForTaskResumeInTx(c, scanned.id)
  if (!wfLock.ok) return null
  const task = (
    await c.query<ManagedTicketTask>(
      'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
      [scanned.id],
    )
  ).rows[0]
  if (
    task === undefined ||
    task.status !== 'PAUSED' ||
    task.control_generation !== scanned.control_generation ||
    task.current_stage !== scanned.current_stage ||
    task.lease_token !== null ||
    task.last_error !== scanned.last_error ||
    task.pending_decision_id !== scanned.pending_decision_id ||
    task.pending_decision_revision !== scanned.pending_decision_revision ||
    isManualPauseError(task.last_error)
  )
    return null
  const exit = readDeterministicNonBusinessExit(task.handoff)
  if (exit === null || canonicalJson(exit) !== canonicalJson(scannedExit)) return null
  if (await hasManualPauseEventInTx(c, task.id)) return null
  const now = nowFn()
  if (task.pending_decision_id !== null || task.pending_decision_revision !== null) {
    if (task.pending_decision_id === null || task.pending_decision_revision === null) return null
    const decision = await getDecisionRequest(
      task.pending_decision_id,
      task.pending_decision_revision,
      c,
    )
    if (
      decision === null ||
      (['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(decision.status) &&
        !(decision.expires_at !== undefined && Date.parse(decision.expires_at) <= Date.parse(now)))
    )
      return null
  }
  return { task, exit, now }
}

/** 判断 PAUSED 任务的错误原因与工作树评估是否允许进入确定性恢复。 */
function isPausedWorktreeRecoveryEligible(
  lastError: string | null,
  assessmentKind: string | undefined,
): boolean {
  const errorEligible =
    lastError?.startsWith('RUN_TIMEOUT') === true ||
    lastError?.startsWith('HARNESS_UNAVAILABLE') === true ||
    lastError?.startsWith('SCHEMA_VIOLATION') === true ||
    lastError?.startsWith('PROTOCOL_ERROR') === true ||
    lastError?.startsWith('WORKTREE_DRIFT') === true ||
    lastError?.startsWith('WORKTREE_DIRTY') === true ||
    lastError?.startsWith('WORKSPACE_ERROR') === true ||
    lastError?.startsWith('LEASE_EXPIRED_WORKTREE_DIRTY') === true ||
    lastError?.startsWith('HEARTBEAT_ONLY_STALL') === true ||
    lastError?.includes('owner lease expired') === true
  if (!errorEligible) return false
  if (assessmentKind === 'recoverable') return true
  if (assessmentKind === 'clean') {
    return (
      lastError?.startsWith('LEASE_EXPIRED_WORKTREE_DIRTY') === true ||
      lastError?.startsWith('WORKSPACE_ERROR: ACTIVE_WRITER_RUNNING:') === true
    )
  }
  return false
}

export async function tryDeterministicRecovery(
  candidate: SelectedAnomalyCandidate,
  faultFingerprint: string,
  deps: TianwenSupervisorDeps,
): Promise<TianwenSupervisorTickResult | null> {
  const nowFn = deps.now ?? (() => new Date().toISOString())
  const now = nowFn()
  const thresholds: LivenessThresholds = {
    ...DEFAULT_LIVENESS_THRESHOLDS,
    ...(deps.livenessThresholds ?? {}),
  }

  if (candidate.anomaly === 'uncertain_action') {
    const expiredCount = candidate.task.has_expired_executing_outbox
      ? await expireExecutingActions(now)
      : 0
    if (deps.actionDeps !== undefined) {
      const outboxRow = await asRole('keel_control', async (c) => {
        const res = await c.query<{ id: string }>(
          `SELECT o.id FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id=$1 AND o.status='UNCERTAIN'
           ORDER BY o.updated_at ASC LIMIT 1`,
          [candidate.task.id],
        )
        return res.rows[0]?.id ?? null
      })
      if (outboxRow !== null) {
        const reconciled = await reconcileUncertainActions(deps.actionDeps)
        const entry = reconciled.ok
          ? reconciled.value.find(
              (item) => item.outboxId === outboxRow && item.taskId === candidate.task.id,
            )
          : undefined
        if (entry !== undefined) {
          return {
            kind: 'deterministic_recovery',
            taskId: entry.taskId,
            action: `reconcile_uncertain:${entry.status}`,
            status: entry.status,
            detail: `已回查外部动作 ${entry.outboxId}，结果：${entry.status}`,
          }
        }
      }
    }
    if (expiredCount > 0) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'expire_executing_outbox_to_uncertain',
        status: 'PAUSED',
        detail: `已将 ${expiredCount} 条租约过期 EXECUTING outbox 转为 UNCERTAIN 等待对账`,
      }
    }
  }

  if (candidate.anomaly === 'stale_outbox_wait') {
    const requeued = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return 0
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['WAITING_GATEWAY', 'MERGING'].includes(locked.status)) {
        return 0
      }
      const res = await c.query<{ id: string }>(
        `UPDATE managed_action_outbox o
         SET status='PENDING', lease_token=NULL, lease_until=NULL, next_attempt_at=$2, updated_at=$2
         FROM managed_action_intent i
         WHERE o.action_intent_id = i.id
           AND i.task_id = $1
           AND (
             (o.status = 'LEASED' AND o.lease_until <= $2::timestamptz - ($3::double precision * interval '1 millisecond'))
             OR (o.status = 'PENDING' AND COALESCE(o.next_attempt_at, o.created_at, o.updated_at) <= $2::timestamptz - ($4::double precision * interval '1 millisecond'))
           )
         RETURNING o.id`,
        [locked.id, now, thresholds.outboxLeasedGraceMs, thresholds.outboxPendingStaleMs],
      )
      if (res.rowCount === null || res.rowCount === 0) return 0
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'stale_outbox_wait',
        requeuedOutboxIds: res.rows.map((r) => r.id),
      })
      return res.rowCount
    })
    if (requeued > 0) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'requeue_stale_outbox',
        status: candidate.task.status,
        detail: `已将 ${requeued} 条超时滞留的 outbox 动作重置为立即可执行 PENDING`,
      }
    }
  }

  if (candidate.anomaly === 'orphaned_gateway_wait') {
    const worktreeSnapshot =
      candidate.task.status === 'WAITING_GATEWAY'
        ? await inspectWorktreeSnapshotForHead(
            candidate.task.worktree_path,
            candidate.task.baseline_commit,
          )
        : { clean: false, headSha: null, diffDigestValue: null }
    const settledGateway = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['WAITING_GATEWAY', 'MERGING'].includes(locked.status)) {
        return null
      }
      const inflight = (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt
           FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id = i.id
           WHERE i.task_id=$1
             AND (o.status IN ('PENDING','LEASED','UNCERTAIN')
                  OR (o.status='EXECUTING' AND o.lease_until > $2::timestamptz))`,
          [locked.id, now],
        )
      ).rows[0]?.cnt
      if ((inflight ?? 0) > 0) return null

      const latestOb = (
        await c.query<{
          intent_id: string
          action: string
          head_sha: string
          diff_digest: string
          pr_number: number | null
          outbox_id: string
          status: string
          permit_id: string | null
          result: unknown
        }>(
          `SELECT i.id AS intent_id, i.action, i.head_sha, i.diff_digest, i.pr_number,
                  o.id AS outbox_id, o.status, o.permit_id, o.result
           FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id = i.id
           WHERE i.task_id=$1
           ORDER BY o.updated_at DESC, o.created_at DESC LIMIT 1`,
          [locked.id],
        )
      ).rows[0]

      const nextGen = Number(locked.control_generation) + 1
      if (latestOb !== undefined) {
        const synced = await syncOrphanedGatewayReceiptInTx({
          c,
          locked,
          worktreeSnapshot:
            locked.worktree_path === candidate.task.worktree_path &&
            locked.baseline_commit === candidate.task.baseline_commit
              ? worktreeSnapshot
              : { clean: false, headSha: null, diffDigestValue: null },
          latestOb,
          nextGen,
          now,
        })
        if (synced !== null) return synced
      }

      const trigger =
        locked.status === 'MERGING' ? 'MergePrBlockedOrUncertain' : 'GatewayBlockedOrFailed'
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', trigger)
      const detail = '外部动作网关无在途记录，已安全转为 PAUSED 等待对账或重排'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `ORPHANED_GATEWAY_WAIT: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'ORPHANED_GATEWAY_WAIT',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'orphaned_gateway_wait',
        action: 'pause_orphaned_gateway',
        controlGeneration: nextGen,
      })
      return { action: 'pause_orphaned_gateway', status: 'PAUSED' as const }
    })
    if (settledGateway !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: settledGateway.action,
        status: settledGateway.status,
        detail: `孤立网关等待已确定性对账进入 ${settledGateway.status}`,
      }
    }
  }

  if (candidate.anomaly === 'heartbeat_only_stall') {
    const fenced = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'RUNNING' ||
        isManualPauseError(locked.last_error) ||
        locked.lease_token !== candidate.task.lease_token ||
        Number(locked.control_generation) !== Number(candidate.task.control_generation)
      ) {
        return false
      }
      const now = nowFn()
      const current = await readHeartbeatStallForFenceInTx(
        c,
        locked.id,
        now,
        thresholds.runningNoProgressMs,
      )
      if (current === null) return false
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = '租约持续续约或仅见纯心跳但超过阈值无有效业务进展，已围栏释放租约'
      await c.query(
        `UPDATE managed_ticket_stage
         SET status='FAILED', error=$2, ended_at=$3
         WHERE task_id=$1 AND status='RUNNING'`,
        [locked.id, `HEARTBEAT_ONLY_STALL: ${detail}`, now],
      )
      if (locked.lease_token !== null) {
        await settleRootDispatchBudgetInTx(c, {
          taskId: locked.id,
          leaseToken: locked.lease_token,
          outcome: 'lease_expired',
          settledAt: now,
        })
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `HEARTBEAT_ONLY_STALL: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'HEARTBEAT_ONLY_STALL',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedTicketHeartbeatStallFenced', {
        previousToken: locked.lease_token,
        controlGeneration: nextGen,
        lastMeaningfulProgressAt: current.lastMeaningfulProgressAt,
        lastHeartbeatAt: current.lastHeartbeatAt,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'heartbeat_only_stall',
        action: 'fence_heartbeat_only_stall',
        controlGeneration: nextGen,
      })
      return true
    })
    if (fenced) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'fence_heartbeat_only_stall',
        status: 'PAUSED',
        detail: '识别到仅有纯心跳无有效进展的失联任务，已围栏释放租约并转为 PAUSED',
      }
    }
  }

  if (candidate.anomaly === 'expired_lease_stall') {
    if (Number(candidate.task.attempts) >= Number(candidate.task.max_attempts)) {
      const outcome = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'RUNNING') return null
        if (
          locked.lease_token !== null &&
          locked.lease_until !== null &&
          Date.parse(toIsoString(locked.lease_until) ?? '') > Date.parse(now)
        ) {
          return null
        }
        if (Number(locked.attempts) < Number(locked.max_attempts)) return null
        if (candidate.task.repo_autonomy_preset === 'high_autonomy') {
          const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
          const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
            taskId: locked.id,
            now,
          })
          const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(policies, now)
          if (explicitMaxAttempts === null || rootUsage.knownAttempts < explicitMaxAttempts) {
            if (deps.decide !== undefined) return null
            await c.query(
              `UPDATE managed_ticket_stage
               SET status='FAILED', error='owner lease expired', ended_at=$2
               WHERE task_id=$1 AND status='RUNNING'`,
              [locked.id, now],
            )
            if (locked.lease_token !== null) {
              await settleRootDispatchBudgetInTx(c, {
                taskId: locked.id,
                leaseToken: locked.lease_token,
                outcome: 'lease_expired',
                settledAt: now,
              })
            }
            const nextGen = Number(locked.control_generation) + 1
            const pauseDetail = `ATTEMPT_LIMIT_REACHED: 租约过期且当前切片已达上限（${locked.attempts}/${locked.max_attempts}），转交恢复而非误杀终结`
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                   last_error=$3, updated_at=$4
               WHERE id=$1`,
              [locked.id, nextGen, pauseDetail, now],
            )
            await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
              previousToken: locked.lease_token,
              source: 'tianwen_supervisor',
            })
            await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
              code: 'ATTEMPT_LIMIT_REACHED',
              reason: pauseDetail,
              attempts: locked.attempts,
              maxAttempts: locked.max_attempts,
              knownRootAttempts: rootUsage.knownAttempts,
              explicitMaxAttempts,
              controlGeneration: nextGen,
            })
            return 'PAUSED' as const
          }
          if (deps.decide !== undefined) return null
          assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
          const caps = deriveRepoOwnerBudgetCaps(policies, now, {
            hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
          })
          const budgetGate = evaluateOwnerBudgetGate(caps, rootUsage, now)
          const pauseDetail = budgetGate.exhausted
            ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${budgetGate.detail}`
            : `${OWNER_BUDGET_EXHAUSTED_PREFIX} 租约过期且所有者显式总尝试上限已达（${rootUsage.knownAttempts}/${explicitMaxAttempts}）`
          await c.query(
            `UPDATE managed_ticket_stage
             SET status='FAILED', error='owner lease expired', ended_at=$2
             WHERE task_id=$1 AND status='RUNNING'`,
            [locked.id, now],
          )
          if (locked.lease_token !== null) {
            await settleRootDispatchBudgetInTx(c, {
              taskId: locked.id,
              leaseToken: locked.lease_token,
              outcome: 'lease_expired',
              settledAt: now,
            })
          }
          const nextGen = Number(locked.control_generation) + 1
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, updated_at=$4
             WHERE id=$1`,
            [locked.id, nextGen, pauseDetail, now],
          )
          await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
            previousToken: locked.lease_token,
            source: 'tianwen_supervisor',
          })
          await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
            code: 'OWNER_BUDGET_EXHAUSTED',
            reason: pauseDetail,
            attempts: locked.attempts,
            maxAttempts: locked.max_attempts,
            knownRootAttempts: rootUsage.knownAttempts,
            explicitMaxAttempts,
            controlGeneration: nextGen,
          })
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly: 'expired_lease_stall',
            action: 'pause_expired_lease_owner_budget',
            controlGeneration: nextGen,
          })
          return 'PAUSED_OWNER_BUDGET' as const
        }
        assertManagedTicketStatusTransition(locked.status, 'FAILED', 'FailTicket')
        const nextGen = Number(locked.control_generation) + 1
        const detail = 'managed ticket attempt budget exhausted'
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED', error='owner lease expired', ended_at=$2
           WHERE task_id=$1 AND status='RUNNING'`,
          [locked.id, now],
        )
        if (locked.lease_token !== null) {
          await settleRootDispatchBudgetInTx(c, {
            taskId: locked.id,
            leaseToken: locked.lease_token,
            outcome: 'lease_expired',
            settledAt: now,
          })
        }
        await c.query(
          `UPDATE managed_ticket_task
           SET status='FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, detail, now],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'FAILED', detail, now)
        await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
          previousToken: locked.lease_token,
          source: 'tianwen_supervisor',
        })
        await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
          attempts: locked.attempts,
          maxAttempts: locked.max_attempts,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'expired_lease_stall',
          action: 'fail_budget_exhausted',
          controlGeneration: nextGen,
        })
        return 'FAILED' as const
      })
      if (outcome === 'PAUSED') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'pause_slice_limit_expired_lease',
          status: 'PAUSED',
          detail: '租约过期但仅耗尽内部尝试切片，已安全暂停等待恢复而非终结 FAILED',
        }
      }
      if (outcome === 'PAUSED_OWNER_BUDGET') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'pause_expired_lease_owner_budget',
          status: 'PAUSED',
          detail: '租约过期且已达所有者显式尝试上限，已转入可恢复的 OWNER_BUDGET_EXHAUSTED 暂停态',
        }
      }
      if (outcome === 'FAILED') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'fail_expired_lease_budget_exhausted',
          status: 'FAILED',
          detail: '租约过期且所有者显式尝试次数已耗尽，已安全终结为 FAILED',
        }
      }
    } else if (deps.decide === undefined) {
      const recovered = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'RUNNING') return null
        if (
          locked.lease_token !== null &&
          locked.lease_until !== null &&
          Date.parse(toIsoString(locked.lease_until) ?? '') > Date.parse(now)
        ) {
          return null
        }
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED', error='owner lease expired', ended_at=$2
           WHERE task_id=$1 AND status='RUNNING'`,
          [locked.id, now],
        )
        if (locked.lease_token !== null) {
          await settleRootDispatchBudgetInTx(c, {
            taskId: locked.id,
            leaseToken: locked.lease_token,
            outcome: 'lease_expired',
            settledAt: now,
          })
        }
        await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
          previousToken: locked.lease_token,
          source: 'tianwen_supervisor',
        })
        const assessment = await assessTicketResumeWorktree(c, locked)
        const nextGen = Number(locked.control_generation) + 1
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        if (assessment.kind === 'clean' || assessment.kind === 'recoverable') {
          assertManagedTicketStatusTransition('PAUSED', 'READY', 'ResumeTicket')
          const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
            clearInfraBackoff: true,
          })
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=NULL, handoff=$4::jsonb, updated_at=$3
             WHERE id=$1`,
            [locked.id, nextGen, now, nextHandoff],
          )
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly: 'expired_lease_stall',
            action: 'resume_clean_expired_lease',
            controlGeneration: nextGen,
          })
          await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
          return 'READY' as const
        }
        const detail = `租约过期且工作区需要核验（${assessment.kind}）`
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, `LEASE_EXPIRED_WORKTREE_DIRTY: ${detail}`, now],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'LEASE_EXPIRED_WORKTREE_DIRTY',
          detail,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'expired_lease_stall',
          action: 'pause_dirty_expired_lease',
          controlGeneration: nextGen,
        })
        return 'PAUSED' as const
      })
      if (recovered !== null) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action:
            recovered === 'READY' ? 'resume_clean_expired_lease' : 'pause_dirty_expired_lease',
          status: recovered,
          detail:
            recovered === 'READY'
              ? '租约过期且工作区现场干净，已确定性恢复为 READY'
              : '租约过期但工作区未干净，已转为 PAUSED 等待天问或人工处理',
        }
      }
    }
  }

  if (candidate.anomaly === 'ready_budget_exhausted') {
    const outcome = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'READY' ||
        Number(locked.attempts) < Number(locked.max_attempts)
      ) {
        return null
      }
      if (candidate.task.repo_autonomy_preset === 'high_autonomy') {
        const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
        const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
        const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(policies, now)
        if (explicitMaxAttempts === null || rootUsage.knownAttempts < explicitMaxAttempts) {
          if (deps.decide !== undefined) return null
          assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
          const nextGen = Number(locked.control_generation) + 1
          const pauseDetail = `ATTEMPT_LIMIT_REACHED: READY 任务仅耗尽内部尝试切片（${locked.attempts}/${locked.max_attempts}），转交恢复`
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, updated_at=$4
             WHERE id=$1`,
            [locked.id, nextGen, pauseDetail, now],
          )
          await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
            code: 'ATTEMPT_LIMIT_REACHED',
            reason: pauseDetail,
            attempts: locked.attempts,
            maxAttempts: locked.max_attempts,
            knownRootAttempts: rootUsage.knownAttempts,
            explicitMaxAttempts,
            controlGeneration: nextGen,
          })
          return 'PAUSED' as const
        }
        if (deps.decide !== undefined) return null
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        const caps = deriveRepoOwnerBudgetCaps(policies, now, {
          hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
        })
        const budgetGate = evaluateOwnerBudgetGate(caps, rootUsage, now)
        const pauseDetail = budgetGate.exhausted
          ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${budgetGate.detail}`
          : `${OWNER_BUDGET_EXHAUSTED_PREFIX} 累计阶段尝试 ${rootUsage.knownAttempts} 已达到所有者显式上限 ${explicitMaxAttempts}`
        const nextGen = Number(locked.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, pauseDetail, now],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'OWNER_BUDGET_EXHAUSTED',
          reason: pauseDetail,
          attempts: locked.attempts,
          maxAttempts: locked.max_attempts,
          knownRootAttempts: rootUsage.knownAttempts,
          explicitMaxAttempts,
          controlGeneration: nextGen,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'ready_budget_exhausted',
          action: 'pause_ready_owner_budget',
          controlGeneration: nextGen,
        })
        return 'PAUSED_OWNER_BUDGET' as const
      }
      assertManagedTicketStatusTransition(locked.status, 'FAILED', 'FailTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = 'managed ticket attempt budget exhausted'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, detail, now],
      )
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'FAILED', detail, now)
      await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
        attempts: locked.attempts,
        maxAttempts: locked.max_attempts,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'ready_budget_exhausted',
        action: 'fail_budget_exhausted_ready',
        controlGeneration: nextGen,
      })
      return 'FAILED' as const
    })
    if (outcome === 'PAUSED') {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_slice_limit_ready',
        status: 'PAUSED',
        detail: 'READY 任务仅耗尽内部尝试切片，已安全暂停等待恢复而非终结 FAILED',
      }
    }
    if (outcome === 'PAUSED_OWNER_BUDGET') {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_ready_owner_budget',
        status: 'PAUSED',
        detail: 'READY 任务已达所有者显式尝试上限，已转入可恢复的 OWNER_BUDGET_EXHAUSTED 暂停态',
      }
    }
    if (outcome === 'FAILED') {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'fail_budget_exhausted_ready',
        status: 'FAILED',
        detail: 'READY 任务已耗尽所有者显式尝试预算，已确定性终结为 FAILED',
      }
    }
  }

  if (candidate.anomaly === 'missing_check_target') {
    const pausedMissing = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['PR_OPENED', 'CHECKING'].includes(locked.status)) return false
      const ctCount =
        (
          await c.query<{ cnt: number }>(
            'SELECT count(*)::int AS cnt FROM managed_check_target WHERE task_id=$1',
            [locked.id],
          )
        ).rows[0]?.cnt ?? 0
      if (ctCount > 0) return false
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = `任务处于 ${locked.status} 但缺少关联 check target，已转为暂停等待对账`
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `MISSING_CHECK_TARGET: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'MISSING_CHECK_TARGET',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'missing_check_target',
        action: 'pause_missing_check_target',
        controlGeneration: nextGen,
      })
      return true
    })
    if (pausedMissing) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_missing_check_target',
        status: 'PAUSED',
        detail: '缺失关联 check target 且超过宽限期，已转为 PAUSED 等待恢复',
      }
    }
  }

  if (candidate.anomaly === 'desynced_check_ready') {
    const syncedReady = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'CHECKING') return false
      const ct = (
        await c.query<{ id: string; status: string }>(
          'SELECT id, status FROM managed_check_target WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE',
          [locked.id],
        )
      ).rows[0]
      if (ct?.status !== 'READY') return false
      assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'ChecksPassed')
      const nextGen = Number(locked.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, updated_at=$3
         WHERE id=$1`,
        [locked.id, nextGen, now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'desynced_check_ready',
        targetId: ct.id,
        controlGeneration: nextGen,
      })
      return true
    })
    if (syncedReady) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'sync_ready_check_target',
        status: 'PR_READY',
        detail: 'check target 已 READY，同步推进任务进入 PR_READY',
      }
    }
  }

  if (candidate.anomaly === 'stale_check_target') {
    const settledStale = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['PR_OPENED', 'CHECKING'].includes(locked.status)) return null
      const ct = (
        await c.query<{
          id: string
          status: string
          deadline_at: unknown
          reobserve_deadline_at: unknown
          lease_until: unknown
        }>(
          `SELECT id, status, deadline_at, reobserve_deadline_at, lease_until
           FROM managed_check_target
           WHERE task_id=$1
           ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
          [locked.id],
        )
      ).rows[0]
      if (ct === undefined) return null

      const nowMs = Date.parse(now)
      const leaseMs = Date.parse(toIsoString(ct.lease_until) ?? '')
      if (Number.isFinite(leaseMs) && leaseMs > nowMs) return null

      const effDeadlineMs = Date.parse(
        toIsoString(ct.reobserve_deadline_at) ?? toIsoString(ct.deadline_at) ?? '',
      )
      const isExpired =
        ct.status === 'FAILED' ||
        (Number.isFinite(effDeadlineMs) && effDeadlineMs + thresholds.checkStaleGraceMs <= nowMs)
      if (!isExpired) return null

      if (ct.status === 'PENDING' || ct.status === 'CHECKING') {
        await c.query(
          `UPDATE managed_check_target
           SET status='FAILED', failure_kind='CHECK_TIMEOUT',
               last_error='CHECK_TIMEOUT: check observation deadline expired',
               lease_token=NULL, lease_until=NULL, updated_at=$2
           WHERE id=$1`,
          [ct.id, now],
        )
      }

      const nextGen = Number(locked.control_generation) + 1
      if (locked.status === 'CHECKING') {
        assertManagedTicketStatusTransition(locked.status, 'PR_CHECKS_FAILED', 'ChecksFailed')
        const detail = 'CHECK_TIMEOUT: required checks 观测超期未收敛'
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_CHECKS_FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, detail, now],
        )
        await ticketEvent(c, locked.id, 'ManagedChecksFailed', {
          targetId: ct.id,
          reason: detail,
          source: 'supervisor_liveness',
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'stale_check_target',
          targetId: ct.id,
          status: 'PR_CHECKS_FAILED',
          controlGeneration: nextGen,
        })
        return 'PR_CHECKS_FAILED' as const
      }

      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const detail = 'PR_OPENED 关联 check target 已过期或失败，已转为暂停等待恢复'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `CHECK_TIMEOUT: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'CHECK_TIMEOUT',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'stale_check_target',
        targetId: ct.id,
        status: 'PAUSED',
        controlGeneration: nextGen,
      })
      return 'PAUSED' as const
    })
    if (settledStale !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'timeout_stale_check_target',
        status: settledStale,
        detail: `过期 check target 已确定性收敛至 ${settledStale}`,
      }
    }
  }

  if (candidate.anomaly === 'stalled_pr_ready') {
    const pullRequestStates =
      deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
    const mergeRes = await evaluateAndQueueMergeForReadyTicket({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined
        ? {}
        : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
      ...(deps.reviewRework === undefined ? {} : { reviewRework: deps.reviewRework }),
      now: () => now,
    })
    if (mergeRes.ok) {
      const decision = mergeRes.value[0]
      if (decision !== undefined && decision.outcome !== 'SKIPPED') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'evaluate_stalled_pr_ready',
          status: decision.outcome,
          detail: `滞留 PR_READY 已重新触发合并门禁评估 -> ${decision.outcome}`,
        }
      }
    } else {
      const pausedStalledPr = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'PR_READY') return false
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        const nextGen = Number(locked.control_generation) + 1
        const safeErr = sanitizeSystemicText(mergeRes.error.detail, 800)
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, `PR_READY_STALLED: ${safeErr}`, now],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
           WHERE id=$1`,
          [
            locked.id,
            JSON.stringify({
              pr_ready_stalled: {
                attempts: 1,
                next_retry_at: new Date(Date.parse(now) + 60_000).toISOString(),
                detail: safeErr,
                recorded_at: now,
              },
            }),
          ],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'PR_READY_STALLED',
          detail: safeErr,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'stalled_pr_ready',
          action: 'pause_blocked_pr_ready',
          controlGeneration: nextGen,
        })
        return true
      })
      if (pausedStalledPr) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'pause_blocked_pr_ready',
          status: 'PAUSED',
          detail: 'PR_READY 合并门禁复核受阻，已转为 PAUSED 等待天问恢复',
        }
      }
    }
  }

  if (
    candidate.anomaly === 'expired_decision_wait' ||
    candidate.anomaly === 'expired_supervisor_decision'
  ) {
    const released = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.pending_decision_id === null ||
        locked.pending_decision_revision === null
      ) {
        return null
      }
      if (!['WAITING_HUMAN', 'PAUSED', 'PR_CHECKS_FAILED'].includes(locked.status)) {
        return null
      }
      const req = await getDecisionRequest(
        locked.pending_decision_id,
        locked.pending_decision_revision,
        c,
      )
      if (req === null || !['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(req.status)) {
        return null
      }
      const nowMs = Date.parse(now)
      if (candidate.anomaly === 'expired_decision_wait') {
        const expMs = Date.parse(req.expires_at ?? '')
        if (!Number.isFinite(expMs) || expMs > nowMs) return null
        if (await hasHumanConfirmedResolutionInTx(c, req.id)) return null
      } else {
        if (req.status !== 'PROCESSING' || req.action_category !== SUPERVISOR_ACTION_CATEGORY) {
          return null
        }
        const leaseMs = Date.parse(toIsoString(locked.lease_until) ?? '')
        if (locked.lease_token !== null && Number.isFinite(leaseMs) && leaseMs > nowMs) {
          return null
        }
      }

      if (req.status === 'WAITING_HUMAN') {
        const cancelled = await cancelStaleDecisionRequestForReevalInTx(
          c,
          req.id,
          req.revision,
          now,
        )
        if (!cancelled.ok) return null
      } else {
        await c.query(
          `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
           WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
          [req.id, req.revision, now],
        )
      }
      if (locked.status !== 'PAUSED') {
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      }
      const nextGen = Number(locked.control_generation) + 1
      const code =
        candidate.anomaly === 'expired_decision_wait'
          ? 'DECISION_EXPIRED'
          : 'SUPERVISOR_LEASE_EXPIRED'
      const detail =
        candidate.anomaly === 'expired_decision_wait'
          ? `决策请求 ${req.id}@${req.revision} 已过 expires_at，已释放并等待重新评估`
          : `监督诊断请求 ${req.id}@${req.revision} 短租约过期，已释放等待重排`
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `${code}: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', { code, detail })
      await ticketEvent(c, locked.id, 'ManagedDecisionExpired', {
        requestId: req.id,
        revision: req.revision,
        reason: code,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: candidate.anomaly,
        requestId: req.id,
        controlGeneration: nextGen,
      })
      return code
    })
    if (released !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          released === 'DECISION_EXPIRED'
            ? 'expire_stale_decision_request'
            : 'recover_expired_supervisor_decision',
        status: 'PAUSED',
        detail: `已释放过期决策等待（${released}）并转为 PAUSED 等待重排`,
      }
    }
  }

  if (candidate.anomaly === 'orphaned_waiting_human') {
    // 等待登记/决议落盘竞态恢复：若 pending_decision_id 已有持久化 DecisionResolution，
    // 无论 deps.decide 是否存在都先按重读到的决议收口（绝不误唤醒已拒绝/撤权请求）。
    const settledResolution = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'WAITING_HUMAN' ||
        locked.pending_decision_id === null ||
        locked.pending_decision_revision === null
      ) {
        return null
      }
      const req = await getDecisionRequest(
        locked.pending_decision_id,
        locked.pending_decision_revision,
        c,
      )
      const resolution = await readDecisionResolution(
        locked.pending_decision_id,
        locked.pending_decision_revision,
        c,
      )
      if (req === null || resolution === null) return null

      const option = req.options.find((entry) => entry.id === resolution.answer_option_id)
      const mustStop =
        locked.last_error === 'MUST_STOP' || locked.last_error === 'UNAUTHORIZED_ACTION'
      const shouldContinue = optionContinues(option ?? resolution.answer ?? '', mustStop)
      const nextGen = Number(locked.control_generation) + 1

      if (!shouldContinue) {
        assertManagedTicketStatusTransition(locked.status, 'CANCELLED', 'CancelTicket')
        const cancelReason = `CANCELLED: 决议已否决或终止（${resolution.id}）`
        await c.query(
          `UPDATE managed_ticket_task
           SET status='CANCELLED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, cancelReason, now],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'CANCELLED', cancelReason, now)
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'orphaned_waiting_human',
          action: 'settle_answered_decision_cancelled',
          requestId: req.id,
          revision: req.revision,
          resolutionId: resolution.id,
          controlGeneration: nextGen,
        })
        return {
          action: 'settle_answered_decision_cancelled',
          status: 'CANCELLED' as const,
          detail: 'WAITING_HUMAN 关联决策已有终止型答复，确定性收敛为 CANCELLED（不误唤醒）',
        }
      }

      if (resolution.disposition === 'delegated') {
        const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
        const activePolicies = filterActiveDelegationPolicies(policies, now)
        const revokedBoundPolicy =
          resolution.delegation_policy_id !== undefined &&
          policies.some(
            (p) => p.id === resolution.delegation_policy_id && p.revoked_at !== undefined,
          )
        if (revokedBoundPolicy || activePolicies.length === 0) {
          assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
          const detail = 'POLICY_REVOKED: 委托授权已撤销，停止采纳并发决议并转为 PAUSED'
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, updated_at=$4
             WHERE id=$1`,
            [locked.id, nextGen, detail, now],
          )
          await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
            code: 'POLICY_REVOKED',
            detail,
          })
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly: 'orphaned_waiting_human',
            action: 'pause_revoked_policy_resolution',
            requestId: req.id,
            revision: req.revision,
            resolutionId: resolution.id,
            controlGeneration: nextGen,
          })
          return {
            action: 'pause_revoked_policy_resolution',
            status: 'PAUSED' as const,
            detail: '关联委托策略已撤销，拒绝唤醒并将任务转为 PAUSED',
          }
        }
      }

      assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
             last_error=NULL, updated_at=$3
         WHERE id=$1`,
        [
          locked.id,
          nextGen,
          now,
          JSON.stringify({
            last_decision: {
              request_id: resolution.request_id,
              request_revision: resolution.request_revision,
              resolution_id: resolution.id,
              digest: resolution.context_digest,
              control_generation: nextGen,
            },
          }),
        ],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'orphaned_waiting_human',
        action: 'settle_answered_decision_ready',
        requestId: req.id,
        revision: req.revision,
        resolutionId: resolution.id,
        controlGeneration: nextGen,
      })
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      return {
        action: 'settle_answered_decision_ready',
        status: 'READY' as const,
        detail: 'WAITING_HUMAN 关联决策已有继续型决议落盘，确定性补齐竞态并恢复为 READY',
      }
    })
    if (settledResolution !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: settledResolution.action,
        status: settledResolution.status,
        detail: settledResolution.detail,
      }
    }
  }

  if (candidate.anomaly === 'orphaned_waiting_human' && deps.decide === undefined) {
    const pausedOrphan = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'WAITING_HUMAN') return false
      if (locked.pending_decision_id !== null && locked.pending_decision_revision !== null) {
        const req = await getDecisionRequest(
          locked.pending_decision_id,
          locked.pending_decision_revision,
          c,
        )
        if (req !== null && ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(req.status)) {
          return false
        }
      }
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = 'WAITING_HUMAN 缺少活跃决策请求，已转为 PAUSED 等待恢复'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `ORPHANED_WAITING_HUMAN: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'ORPHANED_WAITING_HUMAN',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'orphaned_waiting_human',
        action: 'pause_orphaned_waiting_human',
        controlGeneration: nextGen,
      })
      return true
    })
    if (pausedOrphan) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_orphaned_waiting_human',
        status: 'PAUSED',
        detail: '孤立 WAITING_HUMAN 任务已确定性释放并转为 PAUSED',
      }
    }
  }

  if (candidate.anomaly === 'pr_checks_failed') {
    const pullRequestStates =
      deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
    const recovered = await recoverFailedPrChecks({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined
        ? {}
        : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
      ...(deps.syncBranch === undefined ? {} : { syncBranch: deps.syncBranch }),
      now: () => now,
    })
    if (recovered.ok && recovered.value !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          recovered.value.status === 'CHECKING'
            ? 'auto_reobserve_checks'
            : recovered.value.status === 'READY'
              ? 'auto_ci_rework'
              : 'ci_escalated',
        status: recovered.value.status,
        detail: `PR 检查失败走确定性恢复流程进入 ${recovered.value.status}`,
      }
    }
  }

  if (candidate.task.status === 'PAUSED') {
    const pausedRecovered = await tryPausedTechnicalRecovery(candidate, deps, now)
    if (pausedRecovered !== null) return pausedRecovered
  }

  if (
    candidate.task.status === 'PAUSED' &&
    isPausedWorktreeRecoveryEligible(candidate.task.last_error, candidate.assessment?.kind)
  ) {
    const supervision = readSupervisionState(candidate.task.handoff)
    const tried = supervision.deterministic_fingerprints ?? []
    const isExpiredDirtyCleanup =
      candidate.task.last_error?.startsWith('LEASE_EXPIRED_WORKTREE_DIRTY') === true
    if (isExpiredDirtyCleanup || !tried.includes(faultFingerprint)) {
      const recovered = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (
          locked === undefined ||
          locked.status !== 'PAUSED' ||
          Number(locked.control_generation) !== Number(candidate.task.control_generation) ||
          locked.pending_decision_id !== null ||
          isManualPauseError(locked.last_error) ||
          (await hasManualPauseEventInTx(c, locked.id))
        ) {
          return null
        }
        const activeWriter = objectRecord(
          objectRecord(locked.handoff)?.active_writer,
        ) as ActiveWriterProcessInfo | null
        if ((await confirmWriterProcessExited(activeWriter)) !== 'confirmed_exited') {
          return null
        }
        const liveAssessment = await assessTicketResumeWorktree(c, locked)
        if (!isPausedWorktreeRecoveryEligible(locked.last_error, liveAssessment.kind)) {
          return null
        }
        const repoRow = (
          await c.query<{ autonomy_preset: string }>(
            'SELECT autonomy_preset FROM repo WHERE id=$1',
            [locked.repo_id],
          )
        ).rows[0]
        const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
        const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
        const caps = deriveRepoOwnerBudgetCaps(policies, now, {
          hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
        })
        if (
          caps.policyRevokedWithoutActive === true ||
          caps.budgetedPolicyRevokedWithoutActive === true ||
          evaluateOwnerBudgetGate(caps, rootUsage, now).exhausted
        ) {
          return null
        }
        const highAutonomy = repoRow?.autonomy_preset === 'high_autonomy'
        let nextMaxAttempts: number | null = null
        if (Number(locked.attempts) >= Number(locked.max_attempts)) {
          if (!highAutonomy) return null
          const remainingExplicit =
            caps.explicitMaxAttempts === undefined || caps.explicitMaxAttempts === null
              ? null
              : Math.max(0, caps.explicitMaxAttempts - rootUsage.knownAttempts)
          if (remainingExplicit !== null && remainingExplicit <= 0) return null
          const step = remainingExplicit === null ? 4 : Math.min(4, remainingExplicit)
          nextMaxAttempts = Math.max(Number(locked.max_attempts), Number(locked.attempts) + step)
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
        const nextGen = Number(locked.control_generation) + 1
        const nextDeterministic = [...tried, faultFingerprint].slice(-12)
        const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
          clearInfraBackoff: true,
          clearActiveWriter: true,
          ...(isExpiredDirtyCleanup ? {} : { deterministicFingerprints: nextDeterministic }),
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
               max_attempts=COALESCE($5, max_attempts),
               last_error=NULL,
               handoff=$4::jsonb,
               updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now, nextHandoff, nextMaxAttempts],
        )
        const assessmentReason =
          liveAssessment.kind === 'recoverable' ? liveAssessment.reason : 'clean_worktree'
        const actionName = isExpiredDirtyCleanup
          ? ('resume_cleaned_expired_lease' as const)
          : ('deterministic_worktree_resume' as const)
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          faultFingerprint,
          action: actionName,
          reason: assessmentReason,
          controlGeneration: nextGen,
        })
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        return { action: actionName, reason: assessmentReason }
      })
      if (recovered !== null) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: recovered.action,
          status: 'READY',
          detail:
            recovered.action === 'resume_cleaned_expired_lease'
              ? '失租脏工作区已恢复干净并重验授权对齐，重新入队 READY'
              : `可恢复现场直接确定性恢复为 READY（${recovered.reason}）`,
        }
      }
    }
  }

  if (candidate.task.status === 'PAUSED') {
    const nonExit = readDeterministicNonBusinessExit(candidate.task.handoff)
    if (nonExit !== null) {
      const retryDue = isNonBusinessRetryDue(nonExit, now)
      if (
        nonExit.code === 'HEAD_DRIFT_LIMIT' &&
        retryDue &&
        (nonExit.cooldown_attempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES ||
          nonExit.attribution === 'no_feasible_path')
      ) {
        const driftReobserved = await tryReobserveDueHeadDriftCooldown(
          candidate,
          nonExit,
          deps,
          now,
        )
        if (driftReobserved !== null) return driftReobserved
      }
      if (nonExit.code === 'CI_REWORK_LIMIT' && nonExit.attribution === 'no_feasible_path') {
        const ciRecovered = await tryRecoverPausedCiNoPathOnNewFacts(
          candidate,
          nonExit,
          deps,
          nowFn,
        )
        if (ciRecovered !== null) return ciRecovered
      }
      if (
        nonExit.attribution === 'no_feasible_path' ||
        (nonExit.next_retry_at !== null &&
          retryDue &&
          nonExit.cooldown_attempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES)
      ) {
        const failed = await asRole('keel_control', async (c) => {
          const current = await lockCurrentNonBusinessExit(c, candidate.task, nonExit, nowFn)
          if (current === null) return false
          if (
            current.exit.attribution !== 'no_feasible_path' &&
            !isNonBusinessRetryDue(current.exit, current.now)
          )
            return false
          const { task: locked, exit: lockedExit, now } = current
          assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
          const nextGen = Number(locked.control_generation) + 1
          const finalExit: NonBusinessExitMetadata = {
            ...lockedExit,
            next_retry_at: null,
            exited_at: now,
          }
          await terminateTaskNonBusinessInTx(c, locked, {
            exitMeta: finalExit,
            lastError: lockedExit.reason,
            isolateReason: lockedExit.reason,
            now,
            nextGeneration: nextGen,
            clearActiveRescue: true,
            clearFailover: true,
          })
          return true
        })
        if (failed) {
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: 'non_business_exit_failed',
            status: 'FAILED',
            detail: `非业务故障（${nonExit.code}）冷却或预算耗尽，安全终结为 FAILED 并计入自治分母`,
          }
        }
      }

      if (
        nonExit.attribution === 'transient_resource_unavailable' &&
        nonExit.next_retry_at !== null &&
        retryDue
      ) {
        if (nonExit.code === 'CHECK_REOBSERVE_EXHAUSTED') {
          const outcome = await asRole('keel_control', async (c) => {
            const current = await lockCurrentNonBusinessExit(c, candidate.task, nonExit, nowFn)
            if (current === null || !isNonBusinessRetryDue(current.exit, current.now)) return null
            const { task: locked, exit: lockedExit, now } = current
            const ctIdRow = (
              await c.query<{ id: string }>(
                `SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
                [locked.id],
              )
            ).rows[0]
            const target =
              ctIdRow === undefined ? null : await lockCheckTargetForRecovery(c, ctIdRow.id)
            const authValid =
              target !== null &&
              (await checkAuthorizationAvailable(c, target, locked.control_generation, now))
            if (!authValid || target === null) {
              const reasonPrefix =
                'AUTHORIZATION_UNAVAILABLE: 冷却到期后原 PR 绑定或委托授权已失效，无法自动重观测'
              const opened = await openDecisionRequestForTicket(
                {
                  task_id: locked.id,
                  repo_id: locked.repo_id,
                  stage: locked.current_stage,
                  attempt: Math.max(1, locked.attempts),
                  decision_key: `check-reobserve-cooldown-auth.${locked.id}.${locked.control_generation}`,
                  kind: 'recovery',
                  question: `${reasonPrefix}：${lockedExit.reason}`.slice(0, 15000),
                  options: ['人工确认授权或重建 PR 后继续', '停止并保留现场'],
                  option_specs: [
                    { text: '人工确认授权或重建 PR 后继续', control_effect: 'approve_once' },
                    { text: '停止并保留现场', control_effect: 'stop_and_wait' },
                  ],
                  action_category: 'ticket.check.reobserve-exhausted',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: [
                      target === null ? `task:${locked.id}` : `check-target:${target.id}`,
                    ],
                  },
                  workflow_digest: locked.package_digest,
                  initial_status: 'WAITING_HUMAN',
                },
                now,
                c,
              )
              if (!opened.ok) return null
              await escalateTaskForHumanInTx(c, locked, {
                request: opened.value,
                reason: 'authorization_unavailable',
                operatorSummary: reasonPrefix,
                now,
                eventType: 'ManagedSupervisorProposalRejected',
                eventPayload: { code: 'AUTHORIZATION_UNAVAILABLE' },
                sqlEpochTag: candidate.task.reeval_epoch_tag,
                attribution: 'missing_or_denied_authority',
              })
              return { action: 'escalate_invalid_auth' as const, status: 'WAITING_HUMAN' as const }
            }

            if (target.status === 'FAILED' && target.reobserve_deadline_at === null) {
              await c.query(
                `UPDATE managed_check_target
                 SET status='CHECKING',
                     failure_kind=NULL,
                     last_error=NULL,
                     next_attempt_at=$2,
                     reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
                     updated_at=$2
                 WHERE id=$1`,
                [target.id, now],
              )
            } else if (target.status === 'PENDING' || target.status === 'CHECKING') {
              await c.query(
                `UPDATE managed_check_target
                 SET next_attempt_at=$2,
                     updated_at=$2
                 WHERE id=$1`,
                [target.id, now],
              )
            } else if (target.status === 'FAILED') {
              assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
              const nextGen = Number(locked.control_generation) + 1
              const finalExit: NonBusinessExitMetadata = {
                ...lockedExit,
                next_retry_at: null,
                exited_at: now,
                reason: `${lockedExit.reason}（check target 一次性重观测配额已耗尽）`.slice(
                  0,
                  2000,
                ),
              }
              await terminateTaskNonBusinessInTx(c, locked, {
                exitMeta: finalExit,
                lastError: finalExit.reason,
                isolateReason: finalExit.reason,
                now,
                nextGeneration: nextGen,
                clearActiveRescue: true,
                clearFailover: true,
                trigger: 'reobserve_budget_consumed',
              })
              return { action: 'non_business_exit_failed' as const, status: 'FAILED' as const }
            }
            assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'ReconcilePrOpened')
            const updatedExit: NonBusinessExitMetadata = {
              ...lockedExit,
              next_retry_at: null,
            }
            const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              nonBusinessExit: updatedExit,
            })
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PR_OPENED',
                   lease_token=NULL,
                   lease_until=NULL,
                   last_error=NULL,
                   handoff=$2::jsonb,
                   updated_at=$3
               WHERE id=$1`,
              [locked.id, nextHandoff, now],
            )
            await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
            await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
              anomaly: 'non_business_cooldown_reobserve',
              targetId: target.id,
              cooldownAttempts: lockedExit.cooldown_attempts,
              status: 'PR_OPENED',
            })
            return {
              action: 'non_business_cooldown_reobserve' as const,
              status: 'PR_OPENED' as const,
            }
          })
          if (outcome !== null) {
            return {
              kind: 'deterministic_recovery',
              taskId: candidate.task.id,
              action: outcome.action,
              status: outcome.status,
              detail:
                outcome.status === 'PR_OPENED'
                  ? 'checks 冷却到期且授权有效，已重新入队 PR_OPENED 观测 required checks'
                  : outcome.status === 'FAILED'
                    ? 'checks 重观测一次性配额已耗尽，按非业务退出安全终结为 FAILED'
                    : 'checks 冷却到期但授权已失效，按红线升级 WAITING_HUMAN',
            }
          }
        }

        if (nonExit.code === 'HEAD_DRIFT_LIMIT') {
          const driftReobserved = await tryReobserveDueHeadDriftCooldown(
            candidate,
            nonExit,
            deps,
            now,
          )
          if (driftReobserved !== null) return driftReobserved
        }

        if (nonExit.code === 'HEAD_DRIFT_LIMIT') {
          const outcome = await asRole('keel_control', async (c) => {
            const current = await lockCurrentNonBusinessExit(c, candidate.task, nonExit, nowFn)
            if (current === null || !isNonBusinessRetryDue(current.exit, current.now)) return null
            const { task: locked, exit: lockedExit, now } = current
            const nextAttempts = lockedExit.cooldown_attempts + 1
            const nextGen = Number(locked.control_generation) + 1
            if (nextAttempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES) {
              assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
              const finalExit: NonBusinessExitMetadata = {
                ...lockedExit,
                attribution: 'no_feasible_path',
                next_retry_at: null,
                cooldown_attempts: nextAttempts,
                exited_at: now,
              }
              await terminateTaskNonBusinessInTx(c, locked, {
                exitMeta: finalExit,
                lastError: lockedExit.reason,
                isolateReason: lockedExit.reason,
                now,
                nextGeneration: nextGen,
              })
              return 'FAILED' as const
            }
            const nextRetryAt = new Date(
              (Date.parse(now) || Date.now()) + DEFAULT_NON_BUSINESS_COOLDOWN_MS,
            ).toISOString()
            const nextExit: NonBusinessExitMetadata = {
              ...lockedExit,
              next_retry_at: nextRetryAt,
              cooldown_attempts: nextAttempts,
            }
            const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
              nonBusinessExit: nextExit,
            })
            await c.query(
              `UPDATE managed_ticket_task
               SET control_generation=$2, handoff=$3::jsonb, updated_at=$4
               WHERE id=$1`,
              [locked.id, nextGen, nextHandoff, now],
            )
            return 'COOLDOWN' as const
          })
          if (outcome === 'FAILED') {
            return {
              kind: 'deterministic_recovery',
              taskId: candidate.task.id,
              action: 'non_business_exit_failed',
              status: 'FAILED',
              detail: 'head drift 冷却次数已耗尽且分支仍未收敛，安全终结为 FAILED',
            }
          }
          if (outcome === 'COOLDOWN') {
            return {
              kind: 'cooldown',
              taskId: candidate.task.id,
              action: 'non_business_cooldown_extend',
              status: 'PAUSED',
              detail: 'head drift 进入下一轮受控冷却窗口等待分支稳定',
            }
          }
        }
      }
    }
  }

  return null
}
