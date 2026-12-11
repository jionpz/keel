import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedTicketStatus,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import {
  isManagedTicketTerminal,
  type ManagedTicketTrigger,
  resolveTicketTransition,
} from './state-machine.js'

export function validateManagedTicketStatusTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
  options: { readonly allowSameNonTerminal?: boolean } = {},
): Result<string | null> {
  if (options.allowSameNonTerminal === true && from === to && !isManagedTicketTerminal(from)) {
    return ok(null)
  }
  const resolution = resolveTicketTransition(from, to, trigger)
  if (!resolution.ok || resolution.ruleId === undefined) {
    return err(makeError('CONFLICT', resolution.reason ?? `非法 ticket 状态转移：${from} -> ${to}`))
  }
  return ok(resolution.ruleId)
}

export function assertManagedTicketStatusTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
  options: { readonly allowSameNonTerminal?: boolean } = {},
): string | null {
  const checked = validateManagedTicketStatusTransition(from, to, trigger, options)
  if (!checked.ok) throw checked.error
  return checked.value
}

export interface ManagedTicketClaim {
  readonly task: ManagedTicketTask
  readonly token: string
  readonly attempt: number
}

export async function ticketEvent(
  c: PoolClient,
  taskId: string,
  type: string,
  payload: unknown,
): Promise<void> {
  await c.query('INSERT INTO managed_ticket_event(task_id,type,payload) VALUES($1,$2,$3::jsonb)', [
    taskId,
    type,
    JSON.stringify(payload),
  ])
}

export async function getManagedTicketTask(id: string): Promise<ManagedTicketTask | null> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [id]),
  )
  return result.rows[0] ?? null
}

export function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function toIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return String(value)
}

export function eventPayload(value: unknown): Record<string, unknown> {
  return objectRecord(value) ?? {}
}

export async function listManagedTicketStages(
  taskId: string,
): Promise<readonly ManagedTicketStageRecord[]> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedTicketStageRecord>(
      'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY started_at, stage, attempt',
      [taskId],
    ),
  )
  return result.rows
}

export async function listManagedTicketStagesInTx(
  c: PoolClient,
  taskId: string,
): Promise<readonly ManagedTicketStageRecord[]> {
  return (
    await c.query<ManagedTicketStageRecord>(
      'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY attempt, stage',
      [taskId],
    )
  ).rows
}

export function expectedInputCommit(
  task: ManagedTicketTask,
  stages: readonly ManagedTicketStageRecord[],
): string {
  const succeeded = stages.filter(
    (record) => record.status === 'SUCCEEDED' || record.status === 'REUSED',
  )
  const last = succeeded[succeeded.length - 1]
  const lastOutput = last?.output_commit ?? task.baseline_commit
  const mergeSync = objectRecord(objectRecord(task.handoff)?.merge_sync)
  const syncedHead =
    typeof mergeSync?.synced_head_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.synced_head_sha)
      ? mergeSync.synced_head_sha
      : null
  const executeAnchor =
    typeof mergeSync?.execute_commit_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.execute_commit_sha)
      ? mergeSync.execute_commit_sha
      : null
  const prevHead =
    typeof mergeSync?.previous_head_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.previous_head_sha)
      ? mergeSync.previous_head_sha
      : null
  if (
    mergeSync?.conflict !== true &&
    syncedHead !== null &&
    (prevHead === lastOutput || executeAnchor === lastOutput)
  ) {
    return syncedHead
  }
  return lastOutput
}

/** `leaseSeconds` 必须覆盖认领方单次阶段运行的墙钟上限与清理等待。 */
export async function claimManagedTicketTask(
  now: string,
  taskId?: string,
  leaseSeconds: number = managedExecutionLeaseSeconds(),
): Promise<ManagedTicketClaim | null> {
  return asRole('keel_control', async (c) => {
    const candidates = await c.query<ManagedTicketTask>(
      `SELECT t.* FROM managed_ticket_task t
       JOIN (
         SELECT
           cand.id,
           ROW_NUMBER() OVER (
             PARTITION BY cand.repo_id
             ORDER BY
               CASE WHEN EXISTS (
                 SELECT 1
                 FROM managed_workflow_node n
                 JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
                 JOIN managed_systemic_incident si ON si.target_repo_id = w.repo_id
                 WHERE n.ticket_task_id = cand.id
                   AND si.status IN ('OPEN', 'FIX_MERGED_PENDING_DEPLOY')
                   AND si.issue_number IS NOT NULL
                   AND (
                     si.fix_workflow_id = w.id
                     OR w.external_issue LIKE '%#' || si.issue_number::text
                   )
               ) THEN 0 ELSE 1 END ASC,
               CASE cand.current_stage
                 WHEN 'land' THEN 0
                 WHEN 'review' THEN 1
                 WHEN 'verify' THEN 2
                 ELSE 3
               END,
               COALESCE(
                 CASE
                   WHEN (cand.handoff->'supervision'->>'scheduling_priority') ~ '^-?[0-9]+$'
                   THEN (cand.handoff->'supervision'->>'scheduling_priority')::int
                   ELSE 0
                 END,
                 0
               ) DESC,
               cand.updated_at,
               cand.id
           ) AS repo_rank
         FROM managed_ticket_task cand
         WHERE ($1::uuid IS NULL OR cand.id=$1)
           AND NOT EXISTS (
             SELECT 1 FROM managed_runtime_upgrade u
             WHERE u.component='keel'
               AND u.status IN ('DRAINING','APPLYING','MIGRATING','VERIFYING','ROLLING_BACK')
           )
           AND (
             (
               cand.status='READY'
               AND NOT (
                 cand.handoff ? 'repeated_failure'
                 AND (cand.handoff->'repeated_failure'->>'detected_at_generation') ~ '^[0-9]+$'
                 AND (cand.handoff->'repeated_failure'->>'detected_at_generation')::int = cand.control_generation
               )
               AND (
                 $1::uuid IS NOT NULL
                 OR cand.handoff->'infra_backoff'->>'retry_after' IS NULL
                 OR (cand.handoff->'infra_backoff'->>'retry_after')::timestamptz <= clock_timestamp()
               )
             )
             OR (cand.status='RUNNING' AND cand.lease_until <= clock_timestamp())
           )
       ) fair ON fair.id=t.id
       WHERE NOT EXISTS (
         SELECT 1 FROM managed_runtime_upgrade u
         WHERE u.component='keel'
           AND u.status IN ('DRAINING','APPLYING','MIGRATING','VERIFYING','ROLLING_BACK')
       )
       AND (
         (
           t.status='READY'
           AND NOT (
             t.handoff ? 'repeated_failure'
             AND (t.handoff->'repeated_failure'->>'detected_at_generation') ~ '^[0-9]+$'
             AND (t.handoff->'repeated_failure'->>'detected_at_generation')::int = t.control_generation
           )
           AND (
             $1::uuid IS NOT NULL
             OR t.handoff->'infra_backoff'->>'retry_after' IS NULL
             OR (t.handoff->'infra_backoff'->>'retry_after')::timestamptz <= clock_timestamp()
           )
         )
         OR (t.status='RUNNING' AND t.lease_until <= clock_timestamp())
       )
       ORDER BY
         CASE WHEN EXISTS (
           SELECT 1
           FROM managed_workflow_node n
           JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
           JOIN managed_systemic_incident si ON si.target_repo_id = w.repo_id
           WHERE n.ticket_task_id = t.id
             AND si.status IN ('OPEN', 'FIX_MERGED_PENDING_DEPLOY')
             AND si.issue_number IS NOT NULL
             AND (
               si.fix_workflow_id = w.id
               OR w.external_issue LIKE '%#' || si.issue_number::text
             )
         ) THEN 0 ELSE 1 END ASC,
         fair.repo_rank ASC,
         COALESCE(
           CASE
             WHEN (t.handoff->'supervision'->>'scheduling_priority') ~ '^-?[0-9]+$'
             THEN (t.handoff->'supervision'->>'scheduling_priority')::int
             ELSE 0
           END,
           0
         ) DESC,
         t.updated_at,t.id
       FOR UPDATE OF t SKIP LOCKED LIMIT 1`,
      [taskId ?? null],
    )
    const task = candidates.rows[0]
    if (task === undefined) return null
    if (task.status === 'RUNNING') {
      await c.query(
        `UPDATE managed_ticket_stage SET status='FAILED',ended_at=$2,error='owner lease expired'
         WHERE task_id=$1 AND status='RUNNING'`,
        [task.id, now],
      )
      const activeWriter = objectRecord(objectRecord(task.handoff)?.active_writer)
      await ticketEvent(c, task.id, 'ManagedTicketLeaseExpired', {
        token: task.lease_token,
        ...(activeWriter === null ? {} : { activeWriter }),
      })
    }
    if (task.attempts >= task.max_attempts) {
      assertManagedTicketStatusTransition(task.status, 'FAILED', 'FailTicket')
      await c.query(
        `UPDATE managed_ticket_task SET status='FAILED',last_error='managed ticket attempt budget exhausted',
           lease_token=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1`,
        [task.id, now],
      )
      await ticketEvent(c, task.id, 'ManagedTicketBudgetExhausted', {})
      return null
    }
    const token = randomUUID()
    const attempt = task.attempts + 1
    assertManagedTicketStatusTransition(task.status, 'RUNNING', 'ClaimStage', {
      allowSameNonTerminal: task.status === 'RUNNING',
    })
    await c.query(
      `UPDATE managed_ticket_task SET status='RUNNING',lease_token=$2,
         lease_until=clock_timestamp() + $4 * interval '1 second',
         attempts=attempts+1,last_error=NULL,updated_at=$3 WHERE id=$1`,
      [task.id, token, now, leaseSeconds],
    )
    await ticketEvent(c, task.id, 'ManagedTicketAttemptStarted', {
      attempt,
      token,
      stage: task.current_stage,
    })
    return {
      task: { ...task, status: 'RUNNING', lease_token: token, attempts: attempt },
      token,
      attempt,
    }
  })
}

export async function withManagedTicketClaim<T>(
  claim: ManagedTicketClaim,
  fn: (c: PoolClient) => Promise<T>,
): Promise<Result<T>> {
  return asRole('keel_control', async (c) => {
    const locked = await c.query(
      `SELECT id FROM managed_ticket_task
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2
         AND control_generation=$3 AND lease_until > clock_timestamp()
       FOR UPDATE`,
      [claim.task.id, claim.token, claim.task.control_generation],
    )
    if (locked.rowCount !== 1)
      return err(
        makeError(
          'CONFLICT',
          'managed ticket lease 或 control_generation 已过期或被其他 worker 替代',
        ),
      )
    return ok(await fn(c))
  })
}

/**
 * 仅在当前 worker 仍持有 RUNNING 认领、control_generation 一致且租约未过期时顺延 `lease_until`，
 * 不复活已过期或已被暂停/控制代次接管的认领。
 */
export async function renewManagedTicketLease(
  taskId: string,
  token: string,
  leaseSeconds: number,
  controlGeneration?: number,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const renewed = await c.query(
      `UPDATE managed_ticket_task
       SET lease_until=clock_timestamp() + $3 * interval '1 second'
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2
         AND ($4::bigint IS NULL OR control_generation=$4)
         AND lease_until > clock_timestamp()`,
      [taskId, token, leaseSeconds, controlGeneration ?? null],
    )
    return renewed.rowCount === 1
  })
}
