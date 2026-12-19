/**
 * Control Plane 恢复与非业务退出共享事务原语（Step C 单一事实源）。
 *
 * 将散落在 `check-rework.ts`、`head-drift.ts`、`supervisor-human-reeval.ts`、
 * `supervisor-deterministic.ts` 与 `supervisor-paused-recovery.ts` 中的重复状态转移、
 * 人工暂停守卫与非业务冷却落盘逻辑统一收口，确保每次状态变更严格执行同一套
 * 状态机断言、租约/待决清空、人工暂停拦截、工作流节点隔离/同步与审计事件写入。
 */

import type { PoolClient } from 'pg'
import type { ManagedTicketStatus, ManagedTicketTask } from '../../contracts/managed.js'
import { settleRootDispatchBudgetInTx } from './budget-evidence.js'
import { DEFAULT_NON_BUSINESS_COOLDOWN_MS } from './escalation-policy.js'
import { isManualPauseError } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import type { ManagedTicketTrigger } from './state-machine.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  isolateWorkflowNodeOnNonBusinessExitInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

/**
 * 统一结算过期或被中断的 `RUNNING` 阶段与根工作流预算预留（Step D1 共享原语）。
 *
 * 任何控制面路径将 `RUNNING` 任务转为 `PAUSED` / `WAITING_HUMAN` / `FAILED` 前均应调用，
 * 确保不会遗留孤立的 `RUNNING` 阶段行或未结算的 `ManagedBudgetReserved` 预占导致同工作流兄弟票被假性饥饿。
 */
export async function settleExpiredRunningLeaseInTx(
  c: PoolClient,
  locked: ManagedTicketTask,
  now: string,
  options: { readonly stageError?: string; readonly emitLeaseExpiredEvent?: boolean } = {},
): Promise<void> {
  await c.query(
    `UPDATE managed_ticket_stage
     SET status='FAILED', error=$2, ended_at=$3
     WHERE task_id=$1 AND status='RUNNING'`,
    [locked.id, options.stageError ?? 'owner lease expired', now],
  )
  if (locked.lease_token !== null) {
    await settleRootDispatchBudgetInTx(c, {
      taskId: locked.id,
      leaseToken: locked.lease_token,
      outcome: 'lease_expired',
      settledAt: now,
    })
  }
  if (options.emitLeaseExpiredEvent !== false) {
    await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
      previousToken: locked.lease_token,
      source: 'tianwen_supervisor',
    })
  }
}

/** 计算非业务冷却的下次重试 ISO 时间戳。 */
export function computeNonBusinessCooldownRetryAt(
  nowIso: string,
  cooldownMs: number = DEFAULT_NON_BUSINESS_COOLDOWN_MS,
): string {
  const baseMs = Date.parse(nowIso)
  return new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + cooldownMs).toISOString()
}

/**
 * 锁定待恢复任务并统一执行状态、控制代次与人工暂停守卫（`FOR UPDATE SKIP LOCKED`）。
 *
 * 注意：当需要按 `workflow -> task` 锁序加锁时，调用方应先调用 `lockWorkflowForTaskResumeInTx`。
 */
export async function lockGuardedTaskForRecoveryInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly expectedStatus?: ManagedTicketStatus | readonly ManagedTicketStatus[]
    readonly expectedGeneration?: number
    readonly rejectManualPause?: boolean
  },
): Promise<ManagedTicketTask | null> {
  const locked = (
    await c.query<ManagedTicketTask>(
      'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
      [input.taskId],
    )
  ).rows[0]
  if (locked === undefined) return null

  const allowedStatuses: readonly ManagedTicketStatus[] =
    input.expectedStatus === undefined
      ? ['PAUSED']
      : Array.isArray(input.expectedStatus)
        ? input.expectedStatus
        : [input.expectedStatus]
  if (!allowedStatuses.includes(locked.status)) return null

  if (
    input.expectedGeneration !== undefined &&
    Number(locked.control_generation) !== input.expectedGeneration
  ) {
    return null
  }

  if (input.rejectManualPause !== false) {
    if (isManualPauseError(locked.last_error)) return null
    if (await hasManualPauseEventInTx(c, locked.id)) return null
  }

  return locked
}

/**
 * 统一执行非业务冷却/退出暂停转移：
 * - 校验状态机转移（允许调用方在任务已为 PAUSED 时传 `transitionTrigger: null`）；
 * - 原子清空 `pending_decision_id/revision`、`lease_token/until` 并落盘 `last_error` 与 `handoff`；
 * - 按需隔离工作流节点（避免单票故障阻塞独立兄弟节点）；
 * - 按需追加 `ManagedTicketPaused` 与 `ManagedNonBusinessExit` 只增审计事件。
 */
export async function pauseTaskNonBusinessInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly lastError: string
    readonly handoff: Record<string, unknown> | string
    readonly now: string
    readonly transitionTrigger?: ManagedTicketTrigger | null | undefined
    readonly bumpControlGeneration?: boolean
    readonly nextControlGeneration?: number
    readonly isolateReason?: string | null
    readonly pausedEventPayload?: Record<string, unknown>
    readonly nonBusinessExitEventPayload?: Record<string, unknown>
  },
): Promise<{ readonly controlGeneration: number }> {
  const trigger = input.transitionTrigger === undefined ? 'PauseTicket' : input.transitionTrigger
  if (trigger !== null) {
    assertManagedTicketStatusTransition(task.status, 'PAUSED', trigger)
  }
  const nextGen =
    input.nextControlGeneration ??
    (input.bumpControlGeneration === true
      ? Number(task.control_generation) + 1
      : Number(task.control_generation))
  const handoffJson =
    typeof input.handoff === 'string' ? input.handoff : JSON.stringify(input.handoff)
  await c.query(
    `UPDATE managed_ticket_task
     SET status='PAUSED',
         pending_decision_id=NULL,
         pending_decision_revision=NULL,
         control_generation=$2,
         last_error=$3,
         handoff=$4::jsonb,
         lease_token=NULL,
         lease_until=NULL,
         updated_at=$5
     WHERE id=$1`,
    [task.id, nextGen, input.lastError.slice(0, 2000), handoffJson, input.now],
  )
  if (input.isolateReason !== undefined && input.isolateReason !== null) {
    await isolateWorkflowNodeOnNonBusinessExitInTx(c, task.id, input.isolateReason, input.now)
  }
  if (input.pausedEventPayload !== undefined) {
    await ticketEvent(c, task.id, 'ManagedTicketPaused', input.pausedEventPayload)
  }
  if (input.nonBusinessExitEventPayload !== undefined) {
    await ticketEvent(c, task.id, 'ManagedNonBusinessExit', input.nonBusinessExitEventPayload)
  }
  return { controlGeneration: nextGen }
}

/**
 * 统一执行确定性恢复回到 `READY` 的事务转移：
 * - 校验状态机转移（默认 `ResumeTicket`）；
 * - 原子递增 `control_generation`、清空租约、按需更新 `max_attempts` 与 `handoff`；
 * - 同步唤醒父工作流并追加指定审计事件。
 */
export async function resumeTaskToReadyInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly now: string
    readonly transitionTrigger?: ManagedTicketTrigger
    readonly nextMaxAttempts?: number | null
    readonly handoff?: Record<string, unknown> | string
    readonly lastError?: string | null
    readonly eventType?: string
    readonly eventPayload?: Record<string, unknown>
  },
): Promise<{ readonly controlGeneration: number }> {
  assertManagedTicketStatusTransition(
    task.status,
    'READY',
    input.transitionTrigger ?? 'ResumeTicket',
  )
  const nextGen = Number(task.control_generation) + 1
  const handoffJson =
    input.handoff === undefined
      ? null
      : typeof input.handoff === 'string'
        ? input.handoff
        : JSON.stringify(input.handoff)
  const nextLastError = input.lastError === undefined ? null : input.lastError
  await c.query(
    `UPDATE managed_ticket_task
     SET status='READY',
         control_generation=$2,
         lease_token=NULL,
         lease_until=NULL,
         max_attempts=COALESCE($5, max_attempts),
         last_error=$6,
         handoff=COALESCE($4::jsonb, handoff),
         updated_at=$3
     WHERE id=$1`,
    [task.id, nextGen, input.now, handoffJson, input.nextMaxAttempts ?? null, nextLastError],
  )
  await syncWorkflowOnTaskResumeInTx(c, task.id, input.now)
  if (input.eventType !== undefined) {
    await ticketEvent(c, task.id, input.eventType, input.eventPayload ?? {})
  }
  return { controlGeneration: nextGen }
}
