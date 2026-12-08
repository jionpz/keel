import type { PoolClient } from 'pg'
import { makeError } from '../../contracts/errors.js'
import { releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { ticketEvent } from './ticket-store.js'

export interface ManagedActionControlBoundary {
  readonly blockedOutboxIds: readonly string[]
  readonly executingOutboxIds: readonly string[]
}

/**
 * 控制面覆盖先锁 outbox，再锁 task，和 gateway 的 outbox -> permit/task 顺序一致。
 * 持锁后先按需要复核 task.status，再决定是否阻塞动作；尚未开始的动作变 BLOCKED；
 * 已经 EXECUTING 的只记录外部边界，不谎报撤销。
 */
export async function blockPendingActionsInTx(
  c: PoolClient,
  taskId: string,
  reason: string,
  now: string,
  opts?: {
    readonly rejectStatuses?: readonly string[]
    readonly skipStatuses?: readonly string[]
    readonly taskAlreadyLocked?: boolean
  },
): Promise<ManagedActionControlBoundary> {
  const rows = await c.query<{
    id: string
    status: string
    permit_id: string | null
  }>(
    opts?.taskAlreadyLocked === true
      ? `SELECT o.id,o.status,o.permit_id
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=$1 AND o.status IN ('PENDING','LEASED','EXECUTING')
         ORDER BY o.id
         FOR UPDATE OF o SKIP LOCKED`
      : `SELECT o.id,o.status,o.permit_id
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=$1 AND o.status IN ('PENDING','LEASED','EXECUTING')
         ORDER BY o.id
         FOR UPDATE OF o`,
    [taskId],
  )
  const task = await c.query<{ id: string; status: string }>(
    opts?.taskAlreadyLocked === true
      ? 'SELECT id,status FROM managed_ticket_task WHERE id=$1'
      : 'SELECT id,status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
    [taskId],
  )
  const lockedTask = task.rows[0]
  if (lockedTask === undefined) throw makeError('NOT_FOUND', '找不到 managed ticket task')
  if (opts?.rejectStatuses?.includes(lockedTask.status)) {
    throw makeError('CONFLICT', `ticket task 当前是 ${lockedTask.status}，不能人工控制`)
  }
  if (opts?.skipStatuses?.includes(lockedTask.status)) {
    return { blockedOutboxIds: [], executingOutboxIds: [] }
  }
  const blockedOutboxIds: string[] = []
  const executingOutboxIds: string[] = []
  for (const row of rows.rows) {
    if (row.status === 'PENDING' || row.status === 'LEASED') {
      const updated = await c.query(
        `UPDATE managed_action_outbox
         SET status='BLOCKED',last_error=$2,lease_token=NULL,lease_until=NULL,updated_at=$1
         WHERE id=$3 AND status IN ('PENDING','LEASED')`,
        [now, `CONTROL_OVERRIDE: ${reason}`, row.id],
      )
      if (updated.rowCount === 1) blockedOutboxIds.push(row.id)
    } else {
      executingOutboxIds.push(row.id)
    }
  }
  await c.query(
    `UPDATE managed_execution_permit p
     SET status='REVOKED'
     FROM managed_action_intent i
     WHERE p.action_intent_id=i.id
       AND i.task_id=$1
       AND p.status='VALID'`,
    [taskId],
  )
  if (executingOutboxIds.length === 0) {
    await releaseMergeQueueSlotInTx(c, { holderTaskId: taskId })
  }
  if (blockedOutboxIds.length > 0) {
    await ticketEvent(c, taskId, 'ManagedActionBlockedByControl', {
      reason,
      outboxIds: blockedOutboxIds,
    })
  }
  if (executingOutboxIds.length > 0) {
    await ticketEvent(c, taskId, 'ManagedActionControlBoundary', {
      reason,
      outboxIds: executingOutboxIds,
      boundary: 'external action already started; check remote state before retry or compensation',
    })
  }
  return { blockedOutboxIds, executingOutboxIds }
}
