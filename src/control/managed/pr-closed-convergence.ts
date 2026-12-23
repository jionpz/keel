/**
 * 远端 PR 关闭且未合并（`closed && !merged`）时的确定性收敛模块（#6）。
 *
 * 职责边界：
 *   - 在 check-gateway、merge-controller、action-gateway、workflow-archive、check-rework 或
 *     supervisor 观测到已绑定 PR 关闭且未合并时，统一将对应 ticket 确定性收敛为 `CANCELLED`，
 *     取消待答决策、阻断待发动作并释放合并队列槽位；
 *   - 同步取消该工作流节点并释放该节点的 `ACTIVE` issue claim；
 *   - 当且仅当当前图无其他活跃兄弟节点（全部节点为 `CANCELLED` 或 `ARCHIVED`）时，
 *     收敛父 workflow 为 `CANCELLED`、释放父流程与未归档节点的 `ACTIVE` claim，
 *     并排入 `cancelled` 评论回写（`close_reason = null`，保持原 GitHub Issue OPEN）；
 *   - 若多节点工作流存在其他活跃独立兄弟节点，绝不连带取消或阻塞兄弟节点；
 *   - 严守全局锁序：`managed_workflow -> managed_action_outbox -> managed_check_target -> managed_ticket_task`
 *     （避免与 check-store / action-store 的 AB-BA 死锁及 SKIP LOCKED 竞态）。
 */

import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketStatus, ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { closeOpenCheckTargetsOnTerminalInTx } from './check-store.js'
import { releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  lockWorkflowForTaskResumeInTx,
  type ManagedWorkflowClaim,
  syncCancelledNodeAndConvergeWorkflowInTx,
  withManagedWorkflowClaim,
} from './workflow-store.js'

export type ClosedUnmergedPrConvergenceSource =
  | 'check_gateway'
  | 'merge_controller'
  | 'action_gateway'
  | 'workflow_archive'
  | 'supervisor_deterministic'
  | 'check_rework'

export interface ConvergeClosedUnmergedPrInput {
  readonly taskId: string
  readonly prNumber?: number | null
  readonly prUrl?: string | null
  readonly detail: string
  readonly source: ClosedUnmergedPrConvergenceSource
  readonly now: string
  /** 若调用方（如 workflow-archive）已持有外层 workflow RUNNING lease，则复用该 lease 校验。 */
  readonly workflowClaim?: ManagedWorkflowClaim
}

export interface ClosedUnmergedPrConvergenceResult {
  readonly converged: boolean
  readonly alreadyTerminal: boolean
  readonly skippedReason?: string
  readonly taskId: string
  readonly taskStatus: ManagedTicketStatus
  readonly nodeId: string | null
  readonly workflowId: string | null
  readonly workflowConvergedToCancelled: boolean
  readonly releasedClaimIds: readonly string[]
  readonly blockedOutboxIds: readonly string[]
  readonly detail: string
}

const TERMINAL_TICKET_STATUSES = new Set<ManagedTicketStatus>([
  'DONE',
  'MERGED',
  'FAILED',
  'CANCELLED',
])

const STRUCTURED_CLOSED_UNMERGED_RE =
  /^(?:(?:STALE_EVIDENCE|CHECK_FAILED|ACTION_FAILED|ACTION_UNCERTAIN|PR_CHECKS_FAILED|PAUSED):\s*)*(?:PR_CLOSED_UNMERGED:|PR\s*#\d+\s*已关闭且未合并|远端\s*PR\s*#\d+\s*状态为\s*closed（merged=false)/

/** 仅匹配由控制面结构化前缀写入的远端 PR 关闭未合并诊断文本，防止正文子串误触发取消。 */
export function isClosedUnmergedPrError(lastError: string | null | undefined): boolean {
  if (typeof lastError !== 'string') return false
  const trimmed = lastError.trim()
  if (trimmed === '') return false
  return STRUCTURED_CLOSED_UNMERGED_RE.test(trimmed)
}

function normalizeClosedUnmergedDetail(detail: string, prNumber?: number | null): string {
  const trimmed = detail.trim()
  if (trimmed.startsWith('PR_CLOSED_UNMERGED:')) return trimmed.slice(0, 1500)
  const prefix =
    prNumber !== undefined && prNumber !== null
      ? `PR_CLOSED_UNMERGED: PR #${prNumber} 已关闭且未合并`
      : 'PR_CLOSED_UNMERGED: 远端 PR 已关闭且未合并'
  if (trimmed === '') return prefix
  if (trimmed.includes('PR_CLOSED_UNMERGED:')) return trimmed.slice(0, 1500)
  return `${prefix}（${trimmed}）`.slice(0, 1500)
}

async function convergeClosedUnmergedPrTaskInTx(
  c: PoolClient,
  input: ConvergeClosedUnmergedPrInput,
  skipWorkflowStatusSync: boolean,
): Promise<Result<ClosedUnmergedPrConvergenceResult>> {
  const normalizedDetail = normalizeClosedUnmergedDetail(input.detail, input.prNumber)

  // 严守全局锁序（调用方已锁 managed_workflow）：
  //   1. managed_action_outbox (FOR UPDATE，不用 SKIP LOCKED，防止与 claimActionOutbox 并发遗漏)
  //   2. managed_check_target (FOR UPDATE，与 check-store 的 target -> task 锁序一致，消除 AB-BA 死锁)
  //   3. managed_ticket_task (FOR UPDATE)
  const lockedOutboxes = (
    await c.query<{ id: string; status: string }>(
      `SELECT o.id, o.status
       FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id = o.action_intent_id
       WHERE i.task_id=$1 AND o.status IN ('PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN')
       ORDER BY o.id
       FOR UPDATE OF o`,
      [input.taskId],
    )
  ).rows

  const lockedTargets = (
    await c.query<{ id: string }>(
      `SELECT id
       FROM managed_check_target
       WHERE task_id=$1 AND status IN ('PENDING', 'CHECKING')
       ORDER BY id
       FOR UPDATE`,
      [input.taskId],
    )
  ).rows

  const task = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      input.taskId,
    ])
  ).rows[0]
  if (task === undefined) {
    return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  }

  if (TERMINAL_TICKET_STATUSES.has(task.status)) {
    if (task.status === 'CANCELLED') {
      const hasInflight = lockedOutboxes.some(
        (row) => row.status === 'EXECUTING' || row.status === 'UNCERTAIN',
      )
      const synced = await syncCancelledNodeAndConvergeWorkflowInTx(
        c,
        task.id,
        normalizedDetail,
        normalizedDetail,
        input.now,
        {
          skipWorkflowStatusSync: skipWorkflowStatusSync || hasInflight,
          preserveClaims: hasInflight,
        },
      )
      return ok({
        converged: synced.workflowConvergedToCancelled || synced.releasedClaimIds.length > 0,
        alreadyTerminal: true,
        taskId: task.id,
        taskStatus: task.status,
        nodeId: synced.nodeId,
        workflowId: synced.workflowId,
        workflowConvergedToCancelled: synced.workflowConvergedToCancelled,
        releasedClaimIds: synced.releasedClaimIds,
        blockedOutboxIds: [],
        detail: normalizedDetail,
      })
    }
    return ok({
      converged: false,
      alreadyTerminal: true,
      taskId: task.id,
      taskStatus: task.status,
      nodeId: null,
      workflowId: null,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
      blockedOutboxIds: [],
      detail: normalizedDetail,
    })
  }

  if (task.status === 'RUNNING') {
    return ok({
      converged: false,
      alreadyTerminal: false,
      skippedReason: 'task_running',
      taskId: task.id,
      taskStatus: task.status,
      nodeId: null,
      workflowId: null,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
      blockedOutboxIds: [],
      detail: normalizedDetail,
    })
  }

  const runningStage = await c.query(
    `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
    [task.id],
  )
  if (runningStage.rowCount !== 0) {
    return ok({
      converged: false,
      alreadyTerminal: false,
      skippedReason: 'stage_running',
      taskId: task.id,
      taskStatus: task.status,
      nodeId: null,
      workflowId: null,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
      blockedOutboxIds: [],
      detail: normalizedDetail,
    })
  }

  if (lockedOutboxes.some((row) => row.status === 'EXECUTING' || row.status === 'UNCERTAIN')) {
    return ok({
      converged: false,
      alreadyTerminal: false,
      skippedReason: 'active_outbox_in_flight',
      taskId: task.id,
      taskStatus: task.status,
      nodeId: null,
      workflowId: null,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
      blockedOutboxIds: [],
      detail: normalizedDetail,
    })
  }

  assertManagedTicketStatusTransition(task.status, 'CANCELLED', 'CancelTicket')

  const blockedOutboxIds: string[] = []
  for (const row of lockedOutboxes) {
    const updated = await c.query(
      `UPDATE managed_action_outbox
       SET status='BLOCKED', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$1
       WHERE id=$3 AND status IN ('PENDING', 'LEASED')`,
      [input.now, `CONTROL_OVERRIDE: ${normalizedDetail}`, row.id],
    )
    if (updated.rowCount === 1) blockedOutboxIds.push(row.id)
  }
  await c.query(
    `UPDATE managed_execution_permit p
     SET status='REVOKED'
     FROM managed_action_intent i
     WHERE p.action_intent_id = i.id
       AND i.task_id=$1
       AND p.status='VALID'`,
    [task.id],
  )
  await releaseMergeQueueSlotInTx(c, { holderTaskId: task.id })
  if (blockedOutboxIds.length > 0) {
    await ticketEvent(c, task.id, 'ManagedActionBlockedByControl', {
      reason: normalizedDetail,
      outboxIds: blockedOutboxIds,
    })
  }

  const nextGen = Number(task.control_generation) + 1
  if (!Number.isSafeInteger(nextGen) || nextGen < 1) {
    return err(makeError('CONFLICT', 'ticket task 控制代次溢出'))
  }

  if (lockedTargets.length > 0) {
    await c.query(
      `UPDATE managed_check_target
       SET status='FAILED',
           failure_kind='BLOCKED',
           last_error=$2,
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$3
       WHERE id = ANY($1::uuid[]) AND status IN ('PENDING', 'CHECKING')`,
      [lockedTargets.map((t) => t.id), normalizedDetail, input.now],
    )
  }

  await closeOpenCheckTargetsOnTerminalInTx(
    c,
    task.id,
    `TASK_TERMINAL_PRUNED: ${normalizedDetail}`,
    input.now,
  )
  await c.query(
    `UPDATE managed_decision_request
     SET status='CANCELLED', updated_at=$2
     WHERE managed_ticket_task_id=$1
       AND status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')`,
    [task.id, input.now],
  )

  await c.query(
    `UPDATE managed_ticket_task
     SET status='CANCELLED',
         control_generation=$2,
         lease_token=NULL,
         lease_until=NULL,
         pending_decision_id=NULL,
         pending_decision_revision=NULL,
         handoff=(((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'repeated_failure')
           #- '{supervision,active_systemic_fault}')
           #- '{supervision,failover}')
           #- '{supervision,active_rescue}',
         last_error=$3,
         updated_at=$4
     WHERE id=$1`,
    [task.id, nextGen, normalizedDetail, input.now],
  )

  await ticketEvent(c, task.id, 'ManagedTicketCancelled', {
    reason: normalizedDetail,
    source: input.source,
    ...(input.prNumber === undefined || input.prNumber === null
      ? {}
      : { prNumber: input.prNumber }),
    ...(input.prUrl === undefined || input.prUrl === null ? {} : { prUrl: input.prUrl }),
    controlGeneration: nextGen,
    blockedOutboxIds,
    executingOutboxIds: [],
  })
  await ticketEvent(c, task.id, 'ManagedPrClosedUnmergedConverged', {
    source: input.source,
    ...(input.prNumber === undefined || input.prNumber === null
      ? {}
      : { prNumber: input.prNumber }),
    ...(input.prUrl === undefined || input.prUrl === null ? {} : { prUrl: input.prUrl }),
    fromStatus: task.status,
    detail: normalizedDetail,
    controlGeneration: nextGen,
  })

  const synced = await syncCancelledNodeAndConvergeWorkflowInTx(
    c,
    task.id,
    normalizedDetail,
    normalizedDetail,
    input.now,
    { skipWorkflowStatusSync },
  )

  return ok({
    converged: true,
    alreadyTerminal: false,
    taskId: task.id,
    taskStatus: 'CANCELLED',
    nodeId: synced.nodeId,
    workflowId: synced.workflowId,
    workflowConvergedToCancelled: synced.workflowConvergedToCancelled,
    releasedClaimIds: synced.releasedClaimIds,
    blockedOutboxIds,
    detail: normalizedDetail,
  })
}

/**
 * 确定性收敛已观测到远端 PR 关闭且未合并的 managed ticket 及其所属节点/工作流。
 */
export async function convergeClosedUnmergedPrTask(
  input: ConvergeClosedUnmergedPrInput,
): Promise<Result<ClosedUnmergedPrConvergenceResult>> {
  if (!Number.isFinite(Date.parse(input.now))) {
    return err(makeError('SCHEMA_VIOLATION', '收敛时间不是合法 ISO 时间'))
  }
  try {
    if (input.workflowClaim !== undefined) {
      const wrapped = await withManagedWorkflowClaim(input.workflowClaim, (c) =>
        convergeClosedUnmergedPrTaskInTx(c, input, true),
      )
      if (!wrapped.ok) return wrapped
      return wrapped.value
    }
    return await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, input.taskId)
      if (!wfLock.ok) return wfLock
      return convergeClosedUnmergedPrTaskInTx(c, input, false)
    })
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '收敛已关闭未合并 PR 任务失败'))
  }
}
