import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  err,
  errorFrom,
  type KeelError,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type {
  ManagedTicketStatus,
  ManagedTicketTask,
  ManagedWorkflow,
  ManagedWorkflowEvidence,
  ManagedWorkflowNode,
  ManagedWorkflowNodeStatus,
  ManagedWorkflowStatus,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import { lockIssueOwnership } from '../issue-ownership.js'
import { enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  computeNextAttemptSlice,
  isAnyPolicyRevocationBlocked,
  readRepoAutonomyCapabilitiesInTx,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
} from './budget-evidence.js'
import { isManualPauseError } from './liveness-policy.js'
import {
  isManagedWorkflowTerminal,
  type ManagedWorkflowTrigger,
  resolveWorkflowTransition,
} from './state-machine.js'

export function assertManagedWorkflowStatusTransition(
  from: ManagedWorkflowStatus,
  to: ManagedWorkflowStatus,
  trigger?: ManagedWorkflowTrigger,
  options: { readonly allowSameNonTerminal?: boolean } = {},
): string | null {
  if (options.allowSameNonTerminal === true && from === to && !isManagedWorkflowTerminal(from)) {
    return null
  }
  const resolution = resolveWorkflowTransition(from, to, trigger)
  if (!resolution.ok || resolution.ruleId === undefined) {
    throw makeError('CONFLICT', resolution.reason ?? `非法 workflow 状态转移：${from} -> ${to}`)
  }
  return resolution.ruleId
}

export async function syncManagedWorkflowStatusInTx(
  c: PoolClient,
  workflowId: string,
  targetStatus: ManagedWorkflowStatus,
  trigger?: ManagedWorkflowTrigger,
  options: {
    readonly expectedFromStatuses?: readonly ManagedWorkflowStatus[]
    readonly lastErrorStartsWith?: string
    readonly allowSameNonTerminal?: boolean
    readonly lastError?: string | null
    readonly clearLease?: boolean
    readonly maxAttempts?: number | null
    readonly updatedAt?: string
  } = {},
): Promise<boolean> {
  const current = (
    await c.query<{ status: ManagedWorkflowStatus; last_error: string | null }>(
      'SELECT status, last_error FROM managed_workflow WHERE id=$1 FOR UPDATE',
      [workflowId],
    )
  ).rows[0]
  if (current === undefined) return false
  if (
    options.expectedFromStatuses !== undefined &&
    !options.expectedFromStatuses.includes(current.status)
  ) {
    return false
  }
  if (
    options.lastErrorStartsWith !== undefined &&
    !(current.last_error ?? '').startsWith(options.lastErrorStartsWith)
  ) {
    return false
  }
  assertManagedWorkflowStatusTransition(current.status, targetStatus, trigger, {
    allowSameNonTerminal: options.allowSameNonTerminal ?? false,
  })
  const setClauses = ['status=$2']
  const params: unknown[] = [workflowId, targetStatus]
  if ('lastError' in options) {
    params.push(options.lastError ?? null)
    setClauses.push(`last_error=$${params.length}`)
  }
  if (options.clearLease === true) {
    setClauses.push('lease_token=NULL', 'lease_until=NULL')
  }
  if (options.maxAttempts !== undefined && options.maxAttempts !== null) {
    params.push(options.maxAttempts)
    setClauses.push(`max_attempts=GREATEST(max_attempts, $${params.length})`)
  }
  if (options.updatedAt !== undefined) {
    params.push(options.updatedAt)
    setClauses.push(`updated_at=$${params.length}`)
  } else {
    setClauses.push('updated_at=now()')
  }
  await c.query(`UPDATE managed_workflow SET ${setClauses.join(', ')} WHERE id=$1`, params)
  return true
}

export interface ManagedWorkflowClaim {
  readonly workflow: ManagedWorkflow
  readonly token: string
  readonly attempt: number
}

const TICKET_NODE_STATUS: Readonly<Record<ManagedTicketStatus, ManagedWorkflowNodeStatus>> = {
  READY: 'READY',
  RUNNING: 'READY',
  WAITING_HUMAN: 'WAITING_HUMAN',
  WAITING_GATEWAY: 'WAITING_GATEWAY',
  PR_OPENED: 'WAITING_GATEWAY',
  CHECKING: 'WAITING_GATEWAY',
  PR_READY: 'PR_READY',
  MERGING: 'WAITING_GATEWAY',
  MERGED: 'PR_READY',
  DONE: 'PR_READY',
  PAUSED: 'FAILED',
  PR_CHECKS_FAILED: 'FAILED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
}

export async function workflowEvent(
  c: PoolClient,
  workflowId: string,
  type: string,
  payload: unknown,
): Promise<void> {
  await c.query(
    'INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,$2,$3::jsonb)',
    [workflowId, type, JSON.stringify(payload)],
  )
}

export async function latestWorkflowPlanRejectionInTx(
  c: PoolClient,
  workflowId: string,
): Promise<string | null> {
  const result = await c.query<{ action: string | null; error: string | null }>(
    `SELECT payload->>'action' AS action, left(payload->>'error', 2000) AS error
     FROM managed_workflow_event
     WHERE workflow_id=$1 AND type='ManagedWorkflowStatusChanged'
     ORDER BY seq DESC LIMIT 1`,
    [workflowId],
  )
  const latest = result.rows[0]
  return latest?.action === 'plan_rejected' ? latest.error : null
}

export async function getManagedWorkflow(id: string): Promise<ManagedWorkflow | null> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1', [id]),
  )
  return result.rows[0] ?? null
}

export async function getManagedWorkflowInTx(
  c: PoolClient,
  id: string,
): Promise<ManagedWorkflow | null> {
  const result = await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1', [id])
  return result.rows[0] ?? null
}

export async function listWorkflowNodes(
  workflowId: string,
  graphVersion?: number,
): Promise<readonly ManagedWorkflowNode[]> {
  return asRole('keel_control', (c) => listWorkflowNodesInTx(c, workflowId, graphVersion))
}

export async function listWorkflowNodesInTx(
  c: PoolClient,
  workflowId: string,
  graphVersion?: number,
): Promise<readonly ManagedWorkflowNode[]> {
  const result = await c.query<ManagedWorkflowNode>(
    `SELECT * FROM managed_workflow_node
     WHERE workflow_id=$1 AND ($2::int IS NULL OR graph_version=$2)
     ORDER BY node_key`,
    [workflowId, graphVersion ?? null],
  )
  return result.rows
}

export async function listWorkflowEvidence(
  workflowId: string,
): Promise<readonly ManagedWorkflowEvidence[]> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedWorkflowEvidence>(
      'SELECT * FROM managed_workflow_evidence WHERE workflow_id=$1 ORDER BY created_at DESC',
      [workflowId],
    ),
  )
  return result.rows
}

function nonManualNonBudgetWorkflowPauseSql(alias: 'candidate' | 'w'): string {
  return `NOT (
    COALESCE(${alias}.last_error, '') LIKE 'PAUSED_BY_USER%'
    OR COALESCE(${alias}.last_error, '') LIKE 'MANUALLY_PAUSED%'
    OR COALESCE(${alias}.last_error, '') LIKE 'PAUSED:%'
    OR starts_with(COALESCE(${alias}.last_error, ''), 'OWNER_BUDGET_EXHAUSTED:')
  )`
}

function failedNodeSyncableSql(): string {
  return `(
    n.status <> 'FAILED'
    OR t.status IN ('READY', 'RUNNING')
    OR (
      NOT starts_with(COALESCE(n.last_error, ''), 'archive ')
      AND (
        t.status IN ('MERGED', 'DONE')
        OR (t.status = 'PR_READY' AND t.completion_target <> 'merged')
      )
    )
    OR (
      (
        n.last_error LIKE 'ACTION_UNCERTAIN:%'
        OR n.last_error LIKE 'ORPHANED_GATEWAY_WAIT:%'
        OR n.last_error LIKE 'ACTION_FAILED:%'
      )
      AND t.status IN ('READY', 'WAITING_GATEWAY', 'MERGING', 'PR_OPENED', 'CHECKING', 'PR_READY', 'MERGED', 'DONE')
    )
    OR (
      n.last_error LIKE 'CHECK_FAILED:%'
      AND t.status IN ('CHECKING', 'PR_READY')
      AND EXISTS (
        SELECT 1 FROM managed_check_target ct WHERE ct.task_id = t.id
          AND ct.reobserve_deadline_at IS NOT NULL
          AND ct.status IN ('CHECKING', 'READY')
      )
    )
    OR (
      n.last_error LIKE 'CHECK_FAILED:%'
      AND t.status IN ('READY', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'PR_OPENED', 'CHECKING', 'PR_READY')
      AND EXISTS (
        SELECT 1 FROM managed_ticket_event e WHERE e.task_id = t.id
          AND e.type IN (
            'ManagedCiReworkRequested',
            'ManagedCiReworkEscalated',
            'ManagedHeadDriftAdopted',
            'ManagedPrHeadAdopted',
            'ManagedHeadDriftRejected',
            'ManagedBranchSyncReverifyRequested',
            'ManagedCheckAutoReobserved'
          )
      )
    )
  )`
}

/**
 * 生成 `claimManagedWorkflow` 的认领资格 SQL 条件。
 * 供内层 `fair` 子查询与外层 `w` 同时使用，确保并发下 PostgreSQL `EvalPlanQual`
 * 在拿到 `FOR UPDATE OF w` 后会按最新已提交行重算资格，避免抢走刚变为 `RUNNING` 的工作流。
 */
function workflowClaimEligibilitySql(alias: 'candidate' | 'w'): string {
  const nonManual = nonManualNonBudgetWorkflowPauseSql(alias)
  const failedSyncable = failedNodeSyncableSql()
  return `($1::uuid IS NULL OR ${alias}.id=$1)
    AND (
      (
        ${alias}.status = 'ROUTING'
        AND (
          $1::uuid IS NOT NULL
          OR COALESCE((
            SELECT (e.payload->>'retryAfter')::timestamptz <= $4::timestamptz
            FROM managed_workflow_event e
            WHERE e.workflow_id = ${alias}.id
              AND e.type IN ('ManagedWorkflowStatusChanged', 'ManagedWorkflowRetryRequested')
            ORDER BY e.seq DESC
            LIMIT 1
          ), true)
        )
      )
      OR (${alias}.status = 'READY' AND (
        ${alias}.current_graph_version = 0
        OR (
          NOT $3::boolean
          AND (
            $1::uuid IS NOT NULL
            OR EXISTS (
              SELECT 1 FROM managed_workflow_node n
              JOIN managed_ticket_task t ON t.id=n.ticket_task_id
              WHERE n.workflow_id=${alias}.id
                AND n.graph_version=${alias}.current_graph_version
                AND n.status='READY'
                AND t.status='READY'
                AND (
                  t.handoff->'infra_backoff'->>'retry_after' IS NULL
                  OR (t.handoff->'infra_backoff'->>'retry_after')::timestamptz <= $4::timestamptz
                )
            )
          )
        )
        OR EXISTS (
          SELECT 1 FROM managed_workflow_node n
          WHERE n.workflow_id=${alias}.id
            AND n.graph_version=${alias}.current_graph_version
            AND n.status='PENDING'
            AND n.ticket_task_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(n.depends_on) dep
              LEFT JOIN managed_workflow_node dn
                ON dn.workflow_id=${alias}.id
               AND dn.graph_version=${alias}.current_graph_version
               AND dn.node_key=dep
              WHERE dn.id IS NULL OR dn.status <> 'ARCHIVED'
            )
        )
        OR EXISTS (
          SELECT 1 FROM managed_workflow_node n
          WHERE n.workflow_id=${alias}.id
            AND n.graph_version=${alias}.current_graph_version
            AND n.status='PR_READY'
        )
        OR EXISTS (
          SELECT 1 FROM managed_workflow_node n
          JOIN managed_ticket_task t ON t.id=n.ticket_task_id
          WHERE n.workflow_id=${alias}.id
            AND n.graph_version=${alias}.current_graph_version
            AND n.status NOT IN ('ARCHIVED','CANCELLED')
            AND ${failedSyncable}
            AND n.status IS DISTINCT FROM (
              CASE
                WHEN t.status = 'PR_READY' AND t.completion_target = 'merged' THEN 'WAITING_GATEWAY'
                ELSE ($2::jsonb ->> t.status)
              END
            )
        )
        OR NOT EXISTS (
          SELECT 1 FROM managed_workflow_node n
          WHERE n.workflow_id=${alias}.id
            AND n.graph_version=${alias}.current_graph_version
            AND n.status IN ('READY', 'RUNNING')
        )
      ))
      OR (${alias}.status='RUNNING' AND ${alias}.lease_until <= clock_timestamp())
      OR (
        ${alias}.status='PAUSED'
        AND ${alias}.current_graph_version=0
        AND ${nonManual}
        AND NOT starts_with(COALESCE(${alias}.last_error, ''), 'PLAN_REQUIRED:')
        AND NOT starts_with(COALESCE(${alias}.last_error, ''), 'CONTEXT_BUDGET_EXCEEDED:')
        AND NOT starts_with(COALESCE(${alias}.last_error, ''), 'CAPABILITY_UNSUPPORTED:')
        AND ${alias}.updated_at + interval '30 seconds' <= clock_timestamp()
        AND EXISTS (
          SELECT 1 FROM repo r WHERE r.id=${alias}.repo_id AND r.autonomy_preset='high_autonomy'
        )
        AND EXISTS (
          SELECT 1 FROM managed_delegation_policy dp
          WHERE dp.project_id=${alias}.repo_id
            AND dp.revoked_at IS NULL
            AND dp.superseded_by IS NULL
        )
      )
      OR (${alias}.status='PAUSED' AND ${nonManual} AND EXISTS (
        SELECT 1 FROM managed_workflow_node n
        WHERE n.workflow_id=${alias}.id
          AND n.graph_version=${alias}.current_graph_version
          AND n.status='PR_READY'
      ))
      OR (${alias}.status='PAUSED' AND starts_with(${alias}.last_error, 'CHECK_FAILED:')
          AND NOT EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id AND n.graph_version=${alias}.current_graph_version
              AND n.status='FAILED'
          )
          AND EXISTS (
            SELECT 1 FROM managed_workflow_node n
            JOIN managed_ticket_event e ON e.task_id=n.ticket_task_id
            WHERE n.workflow_id=${alias}.id AND n.graph_version=${alias}.current_graph_version
              AND e.type IN ('ManagedCiReworkRequested','ManagedCiReworkEscalated')
          ))
      OR (${alias}.status IN ('WAITING_HUMAN','WAITING_GATEWAY','PAUSED')
        AND (${alias}.status <> 'PAUSED' OR ${nonManual})
        AND EXISTS (
        SELECT 1 FROM managed_workflow_node n
        JOIN managed_ticket_task t ON t.id=n.ticket_task_id
          WHERE n.workflow_id=${alias}.id
            AND n.graph_version=${alias}.current_graph_version
            AND n.status NOT IN ('ARCHIVED','CANCELLED')
            AND n.status IS DISTINCT FROM (
              CASE
                WHEN t.status = 'PR_READY' AND t.completion_target = 'merged' THEN 'WAITING_GATEWAY'
                ELSE ($2::jsonb ->> t.status)
              END
            )
            AND (
            (${alias}.status<>'PAUSED' AND (n.status<>'FAILED' OR t.status='READY'))
            OR (
              n.status='FAILED'
              AND NOT starts_with(COALESCE(n.last_error, ''), 'archive ')
              AND (
                t.status IN ('MERGED','DONE')
                OR (t.status='PR_READY' AND t.completion_target <> 'merged')
              )
            )
            OR (n.status='FAILED' AND (
              n.last_error LIKE 'ACTION_UNCERTAIN:%'
              OR n.last_error LIKE 'ORPHANED_GATEWAY_WAIT:%'
              OR n.last_error LIKE 'ACTION_FAILED:%'
            ) AND t.status IN ('READY','WAITING_GATEWAY','MERGING','PR_OPENED','CHECKING','PR_READY','MERGED','DONE'))
            OR (n.status='FAILED' AND n.last_error LIKE 'CHECK_FAILED:%'
                AND t.status IN ('CHECKING','PR_READY') AND EXISTS (
              SELECT 1 FROM managed_check_target ct WHERE ct.task_id=t.id
                AND ct.reobserve_deadline_at IS NOT NULL
                AND ct.status IN ('CHECKING','READY')
            ))
            OR (n.status='FAILED' AND n.last_error LIKE 'CHECK_FAILED:%'
                AND t.status IN ('READY','WAITING_HUMAN','WAITING_GATEWAY','PR_OPENED','CHECKING','PR_READY')
                AND EXISTS (
              SELECT 1 FROM managed_ticket_event e WHERE e.task_id=t.id
                AND e.type IN (
                  'ManagedCiReworkRequested',
                  'ManagedCiReworkEscalated',
                  'ManagedHeadDriftAdopted',
                  'ManagedPrHeadAdopted',
                  'ManagedHeadDriftRejected',
                  'ManagedBranchSyncReverifyRequested',
                  'ManagedCheckAutoReobserved'
                )
            ))
          )
      ))
      OR (${alias}.status = 'WAITING_HUMAN'
          AND ${alias}.current_graph_version > 0
          AND EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
              AND n.status='WAITING_HUMAN'
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_decision_request dr
            WHERE dr.project_id=${alias}.repo_id
              AND dr.managed_ticket_task_id IS NULL
              AND dr.node_id = 'root:' || ${alias}.id::text
              AND dr.status IN ('OPEN','PROCESSING','WAITING_HUMAN')
          ))
      OR (${alias}.status = 'WAITING_GATEWAY'
          AND ${alias}.current_graph_version > 0
          AND EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
              AND n.status='WAITING_GATEWAY'
          ))
      OR (${alias}.status = 'PAUSED'
          AND ${nonManual}
          AND ${alias}.current_graph_version > 0
          AND EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
              AND n.status='CANCELLED'
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
              AND n.status IN ('READY','RUNNING','PR_READY','WAITING_HUMAN','WAITING_GATEWAY','FAILED')
          ))
      OR (${alias}.status = 'PAUSED'
          AND ${nonManual}
          AND ${alias}.current_graph_version > 0
          AND starts_with(COALESCE(${alias}.last_error, ''), 'ROOT_VERIFY_TRANSIENT:')
          AND EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_workflow_node n
            WHERE n.workflow_id=${alias}.id
              AND n.graph_version=${alias}.current_graph_version
              AND n.status <> 'ARCHIVED'
          )
          AND COALESCE((
            SELECT (e.payload->>'next_retry_at')::timestamptz <= $4::timestamptz
            FROM managed_workflow_event e
            WHERE e.workflow_id = ${alias}.id
              AND e.type = 'ManagedWorkflowRootVerificationDeferred'
            ORDER BY e.seq DESC
            LIMIT 1
          ), true))
    )`
}

interface WorkflowWaitScanCursor {
  readonly updatedAt: string
  readonly workflowId: string
}

type WorkflowWaitCandidateRow = {
  readonly id: string
  readonly repo_id: string
  readonly cursor_updated_at: string
}

const workflowWaitCursors = new Map<string, WorkflowWaitScanCursor>()
const lastServedWorkflowWait = new Map<string, string>()

export function resetWorkflowWaitScanCursor(): void {
  workflowWaitCursors.clear()
  lastServedWorkflowWait.clear()
}

function hasActiveWorkflowLease(
  leaseToken: string | null,
  leaseUntil: string | null,
  nowIso: string,
): boolean {
  if (leaseToken === null || leaseUntil === null) return false
  const leaseMs = Date.parse(leaseUntil)
  const nowMs = Date.parse(nowIso)
  return Number.isFinite(leaseMs) && (!Number.isFinite(nowMs) || leaseMs > nowMs)
}

/** 当所有者放宽或移除总预算上限后，自动恢复在规划期或聚合期因 OWNER_BUDGET_EXHAUSTED 暂停的可恢复工作流。 */
export async function wakeOwnerBudgetExhaustedWorkflowsInTx(
  c: PoolClient,
  now: string,
  options: { readonly workflowId?: string; readonly repoId?: string } = {},
): Promise<{ readonly workflowId: string; readonly status: 'ROUTING' | 'READY' } | null> {
  const pageSize = 16
  const bucketKey = `${options.repoId ?? '*'}:${options.workflowId ?? '*'}`
  const activeCursor =
    options.workflowId === undefined ? (workflowWaitCursors.get(bucketKey) ?? null) : null
  const lastServedRepo =
    options.workflowId === undefined ? (lastServedWorkflowWait.get(bucketKey) ?? null) : null

  const cteSql = `WITH eligible_wf AS (
    SELECT id, repo_id, updated_at,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at
    FROM managed_workflow
    WHERE status='PAUSED'
      AND (lease_token IS NULL OR lease_until IS NULL OR lease_until <= $4::timestamptz)
      AND last_error LIKE $1
      AND ($2::uuid IS NULL OR id=$2)
      AND ($3::uuid IS NULL OR repo_id=$3)
  )`
  const baseParams = [
    `${OWNER_BUDGET_EXHAUSTED_PREFIX}%`,
    options.workflowId ?? null,
    options.repoId ?? null,
    now,
  ]

  const probeLimit = options.workflowId === undefined ? 4 : 0
  const probeRows =
    probeLimit > 0
      ? (
          await c.query<WorkflowWaitCandidateRow>(
            `${cteSql},
             fair_heads AS (
               SELECT DISTINCT ON (repo_id) *
               FROM eligible_wf
               ORDER BY repo_id, updated_at ASC, id ASC
             )
             SELECT id, repo_id, cursor_updated_at FROM fair_heads
             ORDER BY CASE WHEN $5::uuid IS NOT NULL AND repo_id = $5 THEN 1 ELSE 0 END ASC,
                      updated_at ASC, id ASC
             LIMIT $6`,
            [...baseParams, lastServedRepo, probeLimit],
          )
        ).rows
      : []

  const seqLimit = Math.max(1, pageSize - probeRows.length)
  const seqRows = (
    await c.query<WorkflowWaitCandidateRow>(
      `${cteSql}
       SELECT id, repo_id, cursor_updated_at FROM eligible_wf
       WHERE ($5::timestamptz IS NULL OR (updated_at, id) > ($5::timestamptz, $6::uuid))
       ORDER BY updated_at ASC, id ASC
       LIMIT $7`,
      [...baseParams, activeCursor?.updatedAt ?? null, activeCursor?.workflowId ?? null, seqLimit],
    )
  ).rows

  let wrappedAround = false
  let wrapRows: WorkflowWaitCandidateRow[] = []
  if (activeCursor !== null && seqRows.length < seqLimit) {
    wrappedAround = true
    const remaining = seqLimit - seqRows.length
    if (remaining > 0) {
      wrapRows = (
        await c.query<WorkflowWaitCandidateRow>(
          `${cteSql}
           SELECT id, repo_id, cursor_updated_at FROM eligible_wf
           WHERE (updated_at, id) <= ($5::timestamptz, $6::uuid)
           ORDER BY updated_at ASC, id ASC
           LIMIT $7`,
          [...baseParams, activeCursor.updatedAt, activeCursor.workflowId, remaining],
        )
      ).rows
    }
  } else if (activeCursor === null && seqRows.length < seqLimit) {
    wrappedAround = true
  }

  let endCursor: WorkflowWaitScanCursor | null = null
  if (activeCursor === null) {
    if (seqRows.length === seqLimit && seqRows.length > 0) {
      const tail = seqRows.at(-1)
      if (tail !== undefined) {
        endCursor = { updatedAt: tail.cursor_updated_at, workflowId: tail.id }
      }
    }
  } else if (wrappedAround) {
    if (wrapRows.length > 0 && seqRows.length + wrapRows.length >= seqLimit) {
      const tail = wrapRows.at(-1)
      if (tail !== undefined) {
        endCursor = { updatedAt: tail.cursor_updated_at, workflowId: tail.id }
      }
    }
  } else if (seqRows.length > 0) {
    const tail = seqRows.at(-1)
    if (tail !== undefined) {
      endCursor = { updatedAt: tail.cursor_updated_at, workflowId: tail.id }
    }
  }

  const seenIds = new Set<string>()
  const merged: WorkflowWaitCandidateRow[] = []
  const seqIds = new Set<string>()
  for (const r of [...seqRows, ...wrapRows]) seqIds.add(r.id)
  for (const r of [...probeRows, ...seqRows, ...wrapRows]) {
    if (seenIds.has(r.id)) continue
    seenIds.add(r.id)
    merged.push(r)
  }
  if (merged.length === 0) return null

  const recordWorkflowServedAndAdvance = (wf: WorkflowWaitCandidateRow) => {
    if (options.workflowId !== undefined) return
    lastServedWorkflowWait.set(bucketKey, wf.repo_id)
    if (seqIds.has(wf.id)) {
      workflowWaitCursors.set(bucketKey, {
        updatedAt: wf.cursor_updated_at,
        workflowId: wf.id,
      })
    } else if (endCursor !== null) {
      workflowWaitCursors.set(bucketKey, endCursor)
    } else {
      workflowWaitCursors.delete(bucketKey)
    }
  }

  const policiesByRepo = new Map<string, readonly DelegationPolicyVersion[]>()
  for (const wf of merged) {
    const lockedWf = (
      await c.query<{
        id: string
        repo_id: string
        status: ManagedWorkflowStatus
        current_graph_version: number
        attempts: number
        max_attempts: number
        last_error: string | null
        lease_token: string | null
        lease_until: string | null
      }>(
        `SELECT id, repo_id, status, current_graph_version, attempts, max_attempts, last_error, lease_token, lease_until
         FROM managed_workflow WHERE id=$1 FOR UPDATE SKIP LOCKED`,
        [wf.id],
      )
    ).rows[0]
    if (
      lockedWf === undefined ||
      lockedWf.status !== 'PAUSED' ||
      hasActiveWorkflowLease(lockedWf.lease_token, lockedWf.lease_until, now) ||
      isManualPauseError(lockedWf.last_error) ||
      !(lockedWf.last_error ?? '').startsWith(OWNER_BUDGET_EXHAUSTED_PREFIX)
    ) {
      continue
    }
    let policies = policiesByRepo.get(lockedWf.repo_id)
    if (policies === undefined) {
      policies = await readRepoDelegationPoliciesInTx(c, lockedWf.repo_id)
      policiesByRepo.set(lockedWf.repo_id, policies)
    }
    const usage = await readRootWorkflowBudgetUsageInTx(c, { workflowId: lockedWf.id, now })
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: usage.ownerHardDeadlineAt,
    })
    if (isAnyPolicyRevocationBlocked(caps)) {
      continue
    }
    if (evaluateOwnerBudgetGate(caps, usage, now).exhausted) continue
    const graphVer = Number(lockedWf.current_graph_version)
    if (graphVer > 0) {
      const failedNodes = (
        await c.query<{ id: string; last_error: string | null }>(
          `SELECT id, last_error FROM managed_workflow_node
           WHERE workflow_id=$1 AND graph_version=$2 AND status='FAILED'`,
          [lockedWf.id, graphVer],
        )
      ).rows
      if (
        failedNodes.some(
          (node) => !(node.last_error ?? '').startsWith(OWNER_BUDGET_EXHAUSTED_PREFIX),
        )
      ) {
        continue
      }
      for (const node of failedNodes) {
        await c.query(
          `UPDATE managed_workflow_node SET status='READY', last_error=NULL, updated_at=$2 WHERE id=$1`,
          [node.id, now],
        )
      }
    }
    let nextMaxAttempts: number | null = null
    if (graphVer === 0 && lockedWf.attempts >= lockedWf.max_attempts) {
      const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, lockedWf.repo_id)
      nextMaxAttempts = computeNextAttemptSlice({
        attempts: lockedWf.attempts,
        maxAttempts: lockedWf.max_attempts,
        remainingExplicitAttempts: null,
        allowAutoExtend: autonomyCaps.autoExtendAttempts,
      })
      if (nextMaxAttempts === null) continue
    }
    const targetStatus: 'ROUTING' | 'READY' = graphVer === 0 ? 'ROUTING' : 'READY'
    const trigger = targetStatus === 'ROUTING' ? 'WorkflowReplan' : 'WorkflowRetry'
    assertManagedWorkflowStatusTransition('PAUSED', targetStatus, trigger)
    await c.query(
      `UPDATE managed_workflow
       SET status=$2, last_error=NULL, max_attempts=COALESCE($4, max_attempts),
           lease_token=NULL, lease_until=NULL, updated_at=$3
       WHERE id=$1`,
      [lockedWf.id, targetStatus, now, nextMaxAttempts],
    )
    await workflowEvent(c, lockedWf.id, 'ManagedWorkflowStatusChanged', {
      from: 'PAUSED',
      to: targetStatus,
      action: 'owner_budget_resumed',
      error: null,
      ...(nextMaxAttempts === null ? {} : { budgetExtendedTo: nextMaxAttempts }),
    })
    recordWorkflowServedAndAdvance(wf)
    return { workflowId: lockedWf.id, status: targetStatus }
  }
  if (options.workflowId === undefined) {
    if (endCursor !== null) {
      workflowWaitCursors.set(bucketKey, endCursor)
    } else {
      workflowWaitCursors.delete(bucketKey)
    }
  }
  return null
}

/** `leaseSeconds` 必须覆盖认领方内联执行的路线规划或 ticket 阶段。 */
export async function claimManagedWorkflow(
  now: string,
  workflowId?: string,
  leaseSeconds: number = managedExecutionLeaseSeconds(),
  options: { readonly skipInlineTicket?: boolean } = {},
): Promise<ManagedWorkflowClaim | null> {
  const skipInlineTicket = Boolean(options.skipInlineTicket) && workflowId === undefined
  return asRole('keel_control', async (c) => {
    await wakeOwnerBudgetExhaustedWorkflowsInTx(
      c,
      now,
      ...(workflowId === undefined ? [] : [{ workflowId }]),
    )
    const candidates = await c.query<ManagedWorkflow>(
      `SELECT w.* FROM managed_workflow w
       JOIN (
         SELECT DISTINCT ON (candidate.repo_id) candidate.id
         FROM managed_workflow candidate
         WHERE ${workflowClaimEligibilitySql('candidate')}
         ORDER BY candidate.repo_id, candidate.updated_at, candidate.id
       ) fair ON fair.id=w.id
       WHERE ${workflowClaimEligibilitySql('w')}
       ORDER BY w.updated_at, w.id
       FOR UPDATE OF w SKIP LOCKED
       LIMIT 1`,
      [workflowId ?? null, JSON.stringify(TICKET_NODE_STATUS), skipInlineTicket, now],
    )
    const workflow = candidates.rows[0]
    if (workflow === undefined) return null
    if (
      workflow.status === 'PAUSED' &&
      (workflow.last_error ?? '').startsWith('ROOT_VERIFY_TRANSIENT:')
    ) {
      const policies = await readRepoDelegationPoliciesInTx(c, workflow.repo_id)
      const usage = await readRootWorkflowBudgetUsageInTx(c, { workflowId: workflow.id, now })
      const caps = deriveRepoOwnerBudgetCaps(policies, now, {
        hardDeadlineAt: usage.ownerHardDeadlineAt,
      })
      const revoked = isAnyPolicyRevocationBlocked(caps)
      const gate = evaluateOwnerBudgetGate(caps, usage, now)
      if (revoked || gate.exhausted) {
        const blockCode = revoked ? 'AUTH_BLOCKED' : 'OWNER_BUDGET_EXHAUSTED'
        const blockDetail = revoked
          ? '委托策略已被所有者撤销且无有效替代版本，中止根验证自动重观测'
          : gate.exhausted
            ? gate.detail
            : ''
        const blockReason = `${blockCode}: ${blockDetail}`
        await c.query(
          `UPDATE managed_workflow
           SET last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$3
           WHERE id=$1`,
          [workflow.id, blockReason, now],
        )
        await workflowEvent(c, workflow.id, 'ManagedWorkflowRootVerificationFailed', {
          graphVersion: workflow.current_graph_version,
          failureCode: blockCode,
          failureDetail: blockDetail,
          failure_class: revoked ? 'auth_blocked' : 'owner_budget_exhausted',
          responsibility: 'owner',
        })
        await workflowEvent(c, workflow.id, 'ManagedWorkflowStatusChanged', {
          from: 'PAUSED',
          to: 'PAUSED',
          action: revoked ? 'auth_blocked' : 'budget_exhausted',
          error: blockReason,
        })
        return null
      }
    }
    const resumed = ['WAITING_HUMAN', 'WAITING_GATEWAY', 'PAUSED'].includes(workflow.status)
    // 规划后的 READY 编排协调/节点同步与恢复认领不计入工作流执行尝试预算，防止多 worker 高频空转烧穿预算。
    // 规划期（current_graph_version === 0）重入规划仍需消耗规划尝试预算并在耗尽后收敛 FAILED。
    const isCoordinationClaim =
      workflow.current_graph_version > 0 && (resumed || workflow.status === 'READY')
    if (workflow.status === 'RUNNING') {
      await workflowEvent(c, workflow.id, 'ManagedWorkflowLeaseExpired', {
        token: workflow.lease_token,
      })
    }
    let allowSucceededBypass = false
    if (!isCoordinationClaim && workflow.attempts >= workflow.max_attempts) {
      const nodeTickets =
        workflow.current_graph_version > 0
          ? (
              await c.query<{
                node_key: string
                node_status: string
                ticket_id: string | null
                ticket_status: string | null
              }>(
                `SELECT n.node_key, n.status AS node_status, t.id::text AS ticket_id, t.status AS ticket_status
                 FROM managed_workflow_node n
                 LEFT JOIN managed_ticket_task t ON t.id = n.ticket_task_id
                 WHERE n.workflow_id = $1 AND n.graph_version = $2`,
                [workflow.id, workflow.current_graph_version],
              )
            ).rows
          : []
      const inFlight = nodeTickets.filter(
        (entry) =>
          !['ARCHIVED', 'CANCELLED'].includes(entry.node_status) &&
          entry.ticket_status !== null &&
          ['RUNNING', 'MERGING', 'CHECKING', 'PR_OPENED', 'WAITING_GATEWAY'].includes(
            entry.ticket_status,
          ),
      )
      if (inFlight.length > 0) {
        const deferStatus: ManagedWorkflowStatus = inFlight.some(
          (entry) => entry.ticket_status === 'RUNNING',
        )
          ? 'READY'
          : 'WAITING_GATEWAY'
        if (workflow.status === 'RUNNING') {
          assertManagedWorkflowStatusTransition(
            workflow.status,
            deferStatus,
            deferStatus === 'READY' ? 'AggregateReady' : 'AggregateWaitingGateway',
          )
          await c.query(
            `UPDATE managed_workflow
             SET status=$3,lease_token=NULL,lease_until=NULL,updated_at=$2
             WHERE id=$1`,
            [workflow.id, now, deferStatus],
          )
        }
        await workflowEvent(c, workflow.id, 'ManagedWorkflowBudgetDeferred', {
          attempts: workflow.attempts,
          maxAttempts: workflow.max_attempts,
          activeTickets: inFlight.map((entry) => ({
            nodeKey: entry.node_key,
            ticketId: entry.ticket_id,
            status: entry.ticket_status,
          })),
        })
        return null
      }
      const succeeded = nodeTickets.filter(
        (entry) =>
          !['ARCHIVED', 'CANCELLED'].includes(entry.node_status) &&
          (entry.node_status === 'PR_READY' ||
            (entry.ticket_status !== null &&
              ['PR_READY', 'MERGED', 'DONE'].includes(entry.ticket_status))),
      )
      if (succeeded.length > 0) {
        allowSucceededBypass = true
      } else {
        const recentRows = (
          await c.query<{
            type: string
            payload: Record<string, unknown> | null
            occurred_at: string | Date
          }>(
            `SELECT type, payload, occurred_at
             FROM managed_workflow_event
             WHERE workflow_id=$1
               AND type IN ('ManagedWorkflowAttemptStarted','ManagedWorkflowStatusChanged','ManagedWorkflowLeaseExpired','ManagedWorkflowResumed')
             ORDER BY seq DESC
             LIMIT 10`,
            [workflow.id],
          )
        ).rows
        const recentClaims = recentRows.map((entry) => {
          const payload = entry.payload ?? {}
          const ts =
            entry.occurred_at instanceof Date
              ? entry.occurred_at.toISOString()
              : String(entry.occurred_at)
          const from = typeof payload.from === 'string' ? payload.from : undefined
          const to = typeof payload.to === 'string' ? payload.to : undefined
          const action = typeof payload.action === 'string' ? payload.action : undefined
          const error = typeof payload.error === 'string' ? payload.error : undefined
          return {
            at: ts,
            type: entry.type,
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(action === undefined ? {} : { action }),
            ...(error === undefined ? {} : { error: error.slice(0, 120) }),
          }
        })
        const recentSummary = recentClaims
          .slice(0, 5)
          .map((item) => {
            const transition =
              item.from !== undefined && item.to !== undefined
                ? `${item.from}->${item.to}`
                : item.type
            const actionPart = item.action === undefined ? '' : `(${item.action})`
            const errPart = item.error === undefined ? '' : `[${item.error}]`
            return `${item.at} ${transition}${actionPart}${errPart}`
          })
          .join('; ')
        const hasArchivedProgress = nodeTickets.some((entry) => entry.node_status === 'ARCHIVED')
        const exhaustedStatus: ManagedWorkflowStatus = hasArchivedProgress ? 'PAUSED' : 'FAILED'
        const reason =
          `ATTEMPT_LIMIT: managed workflow attempt budget exhausted (${workflow.attempts}/${workflow.max_attempts})` +
          (recentSummary === '' ? '' : `; recent: ${recentSummary}`)
        assertManagedWorkflowStatusTransition(
          workflow.status,
          exhaustedStatus,
          exhaustedStatus === 'PAUSED'
            ? 'AggregatePaused'
            : workflow.status === 'PAUSED'
              ? 'SupervisorWorkflowFailed'
              : 'WorkflowFailed',
        )
        await c.query(
          `UPDATE managed_workflow SET status=$3,last_error=$4,
             lease_token=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1`,
          [workflow.id, now, exhaustedStatus, reason],
        )
        if (exhaustedStatus === 'FAILED') {
          const nodesForBudget =
            workflow.current_graph_version > 0
              ? await listWorkflowNodesInTx(c, workflow.id, workflow.current_graph_version)
              : []
          await releaseWorkflowAndUnarchivedClaimsInTx(c, workflow.id, nodesForBudget, now)
        }
        await workflowEvent(c, workflow.id, 'ManagedWorkflowBudgetExhausted', {
          attempts: workflow.attempts,
          maxAttempts: workflow.max_attempts,
          outcome: exhaustedStatus,
          recentClaims,
        })
        await enqueueManagedWorkflowWriteback(
          c,
          exhaustedStatus === 'PAUSED'
            ? {
                workflowId: workflow.id,
                event: 'paused',
                state: 'PAUSED',
                action: 'budget_exhausted',
                attempt: workflow.attempts,
                now,
                reason,
              }
            : {
                workflowId: workflow.id,
                event: 'failed',
                state: 'FAILED',
                now,
                reason,
              },
        )
        return null
      }
    }
    const token = randomUUID()
    const attempt =
      isCoordinationClaim || allowSucceededBypass ? workflow.attempts : workflow.attempts + 1
    assertManagedWorkflowStatusTransition(workflow.status, 'RUNNING', 'ClaimWorkflow', {
      allowSameNonTerminal: workflow.status === 'RUNNING',
    })
    await c.query(
      `UPDATE managed_workflow SET status='RUNNING',lease_token=$2,
         lease_until=clock_timestamp() + $5 * interval '1 second',
         attempts=$4,last_error=NULL,updated_at=$3 WHERE id=$1`,
      [workflow.id, token, now, attempt, leaseSeconds],
    )
    await workflowEvent(
      c,
      workflow.id,
      resumed ? 'ManagedWorkflowResumed' : 'ManagedWorkflowAttemptStarted',
      {
        attempt,
        token,
        from: workflow.status,
        ...(isCoordinationClaim || allowSucceededBypass ? { coordinationOnly: true } : {}),
      },
    )
    return {
      workflow: { ...workflow, status: 'RUNNING', lease_token: token, attempts: attempt },
      token,
      attempt,
    }
  })
}

/**
 * 外层 workflow 可能内联执行 ticket 阶段与随后的天问：两次独立推理的总时长
 * 可以超过单次推理租约。仅凭增大租约会把 worker 崩溃后的重新认领延后数小时。
 * 定期按 token / 状态 / 未过期租约续约，不复活过期或被替换的认领。
 */
export async function renewManagedWorkflowLease(
  claim: ManagedWorkflowClaim,
  leaseSeconds: number,
): Promise<Result<true>> {
  return asRole('keel_control', async (c) => {
    const renewed = await c.query(
      `UPDATE managed_workflow
       SET lease_until=clock_timestamp() + $3 * interval '1 second'
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2
         AND lease_until > clock_timestamp()`,
      [claim.workflow.id, claim.token, leaseSeconds],
    )
    if (renewed.rowCount !== 1)
      return err(makeError('CONFLICT', 'managed workflow 租约已过期或认领被替换，禁止续约'))
    return ok(true)
  })
}

/**
 * 只在外层仍拥有 workflow lease 时延长它，不改变 updated_at / 尝试预算。
 * 如果续约失败，等待当前内层调用结束后返回 CONFLICT，交给 fencing 阻止迟到结算。
 * 间隔参数仅供缩时回归测试；正式运行按 30 秒刷新。
 */
export async function withManagedWorkflowHeartbeat<T>(
  claim: ManagedWorkflowClaim,
  leaseSeconds: number,
  run: () => Promise<T>,
  intervalMs = 30_000,
): Promise<Result<T>> {
  let inFlight: Promise<void> | null = null
  let failure: KeelError | null = null
  const heartbeat = () => {
    if (inFlight !== null || failure !== null) return
    inFlight = renewManagedWorkflowLease(claim, leaseSeconds)
      .then((renewed) => {
        if (!renewed.ok) failure = renewed.error
      })
      .catch((error) => {
        failure = errorFrom(error, 'CONFLICT', 'managed workflow 租约续约失败')
      })
      .finally(() => {
        inFlight = null
      })
  }
  const timer = setInterval(heartbeat, intervalMs)
  timer.unref()
  let value: T
  try {
    value = await run()
  } finally {
    clearInterval(timer)
    if (inFlight !== null) await inFlight
  }
  if (failure !== null) return err(failure)
  return ok(value)
}

export async function withManagedWorkflowClaim<T>(
  claim: ManagedWorkflowClaim,
  fn: (c: PoolClient) => Promise<T>,
): Promise<Result<T>> {
  return asRole('keel_control', async (c) => {
    const locked = await c.query(
      `SELECT id FROM managed_workflow
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2 AND lease_until > clock_timestamp()
       FOR UPDATE`,
      [claim.workflow.id, claim.token],
    )
    if (locked.rowCount !== 1)
      return err(makeError('CONFLICT', 'managed workflow lease 已过期或被其他 worker 替代'))
    return ok(await fn(c))
  })
}

export async function unlockWorkflow(
  c: PoolClient,
  workflowId: string,
  status: ManagedWorkflowStatus,
  lastError: string | null,
  options: { readonly decrementAttempt?: boolean } = {},
): Promise<void> {
  const current = (
    await c.query<{ status: ManagedWorkflowStatus }>(
      'SELECT status FROM managed_workflow WHERE id=$1',
      [workflowId],
    )
  ).rows[0]
  if (current !== undefined) {
    assertManagedWorkflowStatusTransition(current.status, status, undefined, {
      allowSameNonTerminal: true,
    })
  }
  await c.query(
    options.decrementAttempt === true
      ? `UPDATE managed_workflow SET status=$2,last_error=$3,
           attempts=GREATEST(attempts-1, 0),
           lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`
      : `UPDATE managed_workflow SET status=$2,last_error=$3,
           lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,
    [workflowId, status, lastError],
  )
}

export async function attachNodeTicket(
  c: PoolClient,
  nodeId: string,
  ticket: {
    readonly task_id: string
    readonly base_commit: string
    readonly worktree_path: string
  },
): Promise<void> {
  await c.query(
    `UPDATE managed_workflow_node
     SET ticket_task_id=$2,base_commit=$3,worktree_path=$4,status='READY',
       last_error=NULL,updated_at=now()
     WHERE id=$1`,
    [nodeId, ticket.task_id, ticket.base_commit, ticket.worktree_path],
  )
}

export async function setNodeStatus(
  c: PoolClient,
  nodeId: string,
  status: ManagedWorkflowNodeStatus,
  extra: {
    readonly outputCommit?: string | null
    readonly lastError?: string | null
  } = {},
): Promise<void> {
  await c.query(
    `UPDATE managed_workflow_node SET status=$2,
       output_commit=COALESCE($3,output_commit),
       last_error=$4,updated_at=now()
     WHERE id=$1`,
    [nodeId, status, extra.outputCommit ?? null, extra.lastError ?? null],
  )
}

export function nodeStatusForTicket(task: ManagedTicketTask): {
  readonly status: ManagedWorkflowNodeStatus
  readonly outputCommit: string | null
  readonly lastError: string | null
} {
  const status =
    task.status === 'PR_READY' && task.completion_target === 'merged'
      ? 'WAITING_GATEWAY'
      : TICKET_NODE_STATUS[task.status]
  const head =
    typeof task.handoff === 'object' && task.handoff !== null && 'head_sha' in task.handoff
      ? task.handoff.head_sha
      : null
  return {
    status,
    outputCommit: status === 'PR_READY' && typeof head === 'string' ? head : null,
    lastError: status === 'PR_READY' ? null : task.last_error,
  }
}

export interface EvidenceInput {
  readonly workflow_id: string
  readonly graph_version: number
  readonly node_id: string
  readonly source_node_id?: string
  readonly stage: ManagedWorkflowEvidence['stage']
  readonly input_commit: string
  readonly diff_digest: string
  readonly stage_digest: string
  readonly branch: string
  readonly target_digest: string
  readonly result_digest: string
  readonly evidence_digest: string
  readonly result: unknown
  readonly evidence: unknown
}

export async function insertWorkflowEvidence(
  c: PoolClient,
  input: EvidenceInput,
): Promise<ManagedWorkflowEvidence> {
  // 同一 (workflow_id, stage, target_digest) 若已存在内容不同的旧 VALID 证据，先原子作废再写入新证据（#686-11）
  await c.query(
    `UPDATE managed_workflow_evidence
     SET status='INVALIDATED',
         invalidated_reason='superseded_by_fresh_stage_evidence',
         invalidated_at=clock_timestamp()
     WHERE workflow_id=$1
       AND stage=$2
       AND target_digest=$3
       AND status='VALID'
       AND (evidence_digest <> $4 OR result_digest <> $5)`,
    [
      input.workflow_id,
      input.stage,
      input.target_digest,
      input.evidence_digest,
      input.result_digest,
    ],
  )
  const id = randomUUID()
  const row = await c.query<ManagedWorkflowEvidence>(
    `INSERT INTO managed_workflow_evidence(
       id,workflow_id,graph_version,node_id,source_node_id,stage,input_commit,diff_digest,
       stage_digest,branch,target_digest,result_digest,evidence_digest,result,evidence
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb)
     ON CONFLICT (workflow_id, stage, target_digest) WHERE status='VALID' DO NOTHING
     RETURNING *`,
    [
      id,
      input.workflow_id,
      input.graph_version,
      input.node_id,
      input.source_node_id ?? null,
      input.stage,
      input.input_commit,
      input.diff_digest,
      input.stage_digest,
      input.branch,
      input.target_digest,
      input.result_digest,
      input.evidence_digest,
      JSON.stringify(input.result),
      JSON.stringify(input.evidence),
    ],
  )
  if (row.rows[0] !== undefined) return row.rows[0]
  const existing = await c.query<ManagedWorkflowEvidence>(
    `SELECT * FROM managed_workflow_evidence
     WHERE workflow_id=$1 AND stage=$2 AND target_digest=$3 AND status='VALID'
     LIMIT 1`,
    [input.workflow_id, input.stage, input.target_digest],
  )
  if (existing.rows[0] === undefined)
    throw makeError('CONFLICT', 'workflow evidence 未写入且找不到既有记录')
  return existing.rows[0]
}

export async function findReusableWorkflowEvidence(
  c: PoolClient,
  workflowId: string,
  stage: ManagedWorkflowEvidence['stage'],
  targetDigest: string,
): Promise<ManagedWorkflowEvidence | null> {
  const row = await c.query<ManagedWorkflowEvidence>(
    `SELECT * FROM managed_workflow_evidence
     WHERE workflow_id=$1 AND stage=$2 AND target_digest=$3 AND status='VALID'
     LIMIT 1`,
    [workflowId, stage, targetDigest],
  )
  return row.rows[0] ?? null
}

export async function invalidateNodeEvidence(
  c: PoolClient,
  workflowId: string,
  nodeId: string,
  reason: string,
  stages?: readonly ManagedWorkflowEvidence['stage'][],
): Promise<void> {
  await c.query(
    `UPDATE managed_workflow_evidence
     SET status='INVALIDATED',invalidated_reason=$3,invalidated_at=now()
     WHERE workflow_id=$1 AND node_id=$2 AND status='VALID'
       AND ($4::text[] IS NULL OR stage = ANY($4::text[]))`,
    [workflowId, nodeId, reason, stages === undefined ? null : [...stages]],
  )
}

export async function claimIssue(
  c: PoolClient,
  input: {
    readonly repo_id: string
    readonly issue_ref: string
    readonly owner_kind: 'managed_workflow' | 'managed_node'
    readonly skipExistingIssue?: true
    readonly owner_id: string
  },
): Promise<Result<true>> {
  await lockIssueOwnership(c, input.repo_id, input.issue_ref)
  if (input.skipExistingIssue) {
    const existing = await c.query(
      'SELECT 1 FROM managed_workflow WHERE repo_id=$1 AND external_issue=$2 AND id<>$3 LIMIT 1',
      [input.repo_id, input.issue_ref, input.owner_id],
    )
    if (existing.rowCount)
      return err(makeError('CONFLICT', '已有该原单的历史工作流，不自动重新登记'))
  }
  // 重新登记同一父流程标的时才就地修复旧版终态父 claim；节点不得借此认领旧父单。
  if (input.owner_kind === 'managed_workflow')
    await c.query(
      `UPDATE managed_issue_claim claim SET status='RELEASED',released_at=now()
    FROM managed_workflow w WHERE claim.repo_id=$1 AND claim.issue_ref=$2
      AND claim.status='ACTIVE' AND claim.owner_kind='managed_workflow'
      AND claim.owner_id=w.id AND claim.repo_id=w.repo_id AND w.external_issue=claim.issue_ref AND w.status IN ('DONE','CANCELLED','FAILED')`,
      [input.repo_id, input.issue_ref],
    )
  try {
    await c.query(
      `INSERT INTO managed_issue_claim(id,repo_id,issue_ref,owner_kind,owner_id)
       VALUES($1,$2,$3,$4,$5)`,
      [randomUUID(), input.repo_id, input.issue_ref, input.owner_kind, input.owner_id],
    )
    return ok(true)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      return err(makeError('CONFLICT', `issue 已被另一个执行引擎占用：${input.issue_ref}`))
    }
    throw error
  }
}

/** 仅释放单个已取消/终止节点名下的 ACTIVE issue claim，不影响独立兄弟节点或父 workflow。 */
export async function releaseSingleNodeIssueClaimsInTx(
  c: PoolClient,
  nodeId: string,
  now: string,
): Promise<readonly string[]> {
  const claims = await c.query<{ id: string; repo_id: string; issue_ref: string }>(
    `SELECT id, repo_id, issue_ref FROM managed_issue_claim
     WHERE status='ACTIVE' AND owner_kind='managed_node' AND owner_id=$1
     ORDER BY repo_id, issue_ref`,
    [nodeId],
  )
  for (const claim of claims.rows) {
    await lockIssueOwnership(c, claim.repo_id, claim.issue_ref)
  }
  if (claims.rows.length === 0) return []
  const released = await c.query<{ id: string }>(
    `UPDATE managed_issue_claim SET status='RELEASED', released_at=$2
     WHERE id=ANY($1::uuid[]) AND status='ACTIVE'
     RETURNING id`,
    [claims.rows.map((claim) => claim.id), now],
  )
  return released.rows.map((row) => row.id)
}

export interface ManagedWorkflowCancellation {
  readonly workflowId: string
  readonly graphVersion: number
  readonly status: 'CANCELLED'
  readonly cancelledTaskIds: readonly string[]
  readonly releasedClaimIds: readonly string[]
  readonly blockedOutboxIds: readonly string[]
}

/** 调用方已锁住工作流并处理受影响的节点与占用；在同一事务内结算终态及对外回写。 */
export async function finishManagedWorkflowCancellationInTx(
  c: PoolClient,
  workflow: Pick<ManagedWorkflow, 'id' | 'status' | 'current_graph_version'>,
  effects: Pick<
    ManagedWorkflowCancellation,
    'cancelledTaskIds' | 'releasedClaimIds' | 'blockedOutboxIds'
  >,
  input: {
    readonly now: string
    readonly reason: string
    readonly lastError?: string
    readonly automated?: boolean
  },
): Promise<ManagedWorkflowCancellation> {
  assertManagedWorkflowStatusTransition(workflow.status, 'CANCELLED', 'WorkflowCancel')
  await c.query(
    `UPDATE managed_workflow SET status='CANCELLED',last_error=$2,
       lease_token=NULL,lease_until=NULL,updated_at=$3 WHERE id=$1`,
    [workflow.id, input.lastError ?? `CANCELLED: ${input.reason}`, input.now],
  )
  const result: ManagedWorkflowCancellation = {
    workflowId: workflow.id,
    graphVersion: workflow.current_graph_version,
    status: 'CANCELLED',
    ...effects,
  }
  await workflowEvent(c, workflow.id, 'ManagedWorkflowCancelled', {
    ...result,
    ...(input.automated ? { automated: true } : {}),
    reason: input.reason,
  })
  await enqueueManagedWorkflowWriteback(c, {
    workflowId: workflow.id,
    event: 'cancelled',
    state: 'CANCELLED',
    now: input.now,
    reason: input.reason,
  })
  return result
}

/** 交还父流程及指定未归档节点的 ACTIVE issue claim；已归档子项不动。 */
export async function releaseWorkflowAndUnarchivedClaimsInTx(
  c: PoolClient,
  workflowId: string,
  nodes: readonly ManagedWorkflowNode[],
  now: string,
): Promise<readonly string[]> {
  const nonArchivedNodeIds = nodes
    .filter((node) => node.status !== 'ARCHIVED')
    .map((node) => node.id)
  const claims = await c.query<{ id: string; repo_id: string; issue_ref: string }>(
    `SELECT id, repo_id, issue_ref FROM managed_issue_claim
     WHERE status='ACTIVE' AND (
       (owner_kind='managed_workflow' AND owner_id=$1)
       OR (owner_kind='managed_node' AND owner_id=ANY($2::uuid[]))
     )
     ORDER BY repo_id, issue_ref`,
    [workflowId, nonArchivedNodeIds],
  )
  for (const claim of claims.rows) {
    await lockIssueOwnership(c, claim.repo_id, claim.issue_ref)
  }
  if (claims.rows.length === 0) return []
  const released = await c.query<{ id: string }>(
    `UPDATE managed_issue_claim SET status='RELEASED', released_at=$2
     WHERE id=ANY($1::uuid[]) AND status='ACTIVE'
     RETURNING id`,
    [claims.rows.map((claim) => claim.id), now],
  )
  return released.rows.map((row) => row.id)
}

/**
 * 恢复 ticket 或重试其阻塞动作前，先按 `managed_workflow -> ticket/outbox` 锁序锁定所属当前图版本工作流，
 * 避免与工作流编排器互锁死锁，并拒绝覆盖正在持有有效租约的工作流执行。
 */
export async function lockWorkflowForTaskResumeInTx(
  c: PoolClient,
  taskId: string,
): Promise<Result<void>> {
  const boundWorkflow = (
    await c.query<{ workflow_id: string }>(
      `SELECT w.id AS workflow_id
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (boundWorkflow === undefined) return ok(undefined)

  const wfRow = (
    await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE', [
      boundWorkflow.workflow_id,
    ])
  ).rows[0]
  if (wfRow === undefined) return ok(undefined)

  const nowMs = Date.now()
  const hasActiveLease =
    wfRow.lease_token !== null &&
    wfRow.lease_until !== null &&
    Date.parse(wfRow.lease_until) > nowMs
  if (wfRow.status === 'RUNNING' || hasActiveLease) {
    return err(
      makeError('CONFLICT', '所属 workflow 当前正由 worker 持有有效租约，请勿覆盖活动执行'),
    )
  }
  return ok(undefined)
}

/**
 * 在 ticket 或其阻塞外部动作恢复推进后，同步解除当前图版本 `FAILED` 节点，
 * 并在确认同图无其他阻断节点且非人工主动暂停时将 `PAUSED` 父工作流唤醒为 `READY`。
 */
export async function syncWorkflowOnTaskResumeInTx(
  c: PoolClient,
  taskId: string,
  now: string,
): Promise<void> {
  const bound = (
    await c.query<{
      node_id: string
      node_key: string
      node_status: string
      workflow_id: string
      graph_version: number
      workflow_status: string
      workflow_last_error: string | null
      workflow_attempts: number
      workflow_max_attempts: number
    }>(
      `SELECT n.id AS node_id, n.node_key, n.status AS node_status,
              w.id AS workflow_id, w.current_graph_version AS graph_version,
              w.status AS workflow_status, w.last_error AS workflow_last_error,
              w.attempts AS workflow_attempts, w.max_attempts AS workflow_max_attempts
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (bound === undefined) return

  // 数据库触发器要求 FAILED 节点必须先回到 READY，再由协调器推进至 WAITING_GATEWAY 等下游状态；直接从人工等待恢复时也同步置回 READY。
  if (bound.node_status === 'FAILED' || bound.node_status === 'WAITING_HUMAN') {
    await c.query(
      `UPDATE managed_workflow_node
       SET status='READY', last_error=NULL, updated_at=$2
       WHERE id=$1`,
      [bound.node_id, now],
    )
  }

  const wfErr = bound.workflow_last_error ?? ''
  if (
    (bound.workflow_status !== 'WAITING_HUMAN' && bound.workflow_status !== 'PAUSED') ||
    wfErr.startsWith('PAUSED_BY_USER') ||
    wfErr.startsWith('MANUALLY_PAUSED')
  ) {
    return
  }
  const currentWfStatus: 'WAITING_HUMAN' | 'PAUSED' =
    bound.workflow_status === 'WAITING_HUMAN' ? 'WAITING_HUMAN' : 'PAUSED'
  const isWaitingHuman = currentWfStatus === 'WAITING_HUMAN'

  const siblings = (
    await c.query<{
      status: string
      ticket_task_id: string | null
      last_error: string | null
    }>(
      `SELECT status, ticket_task_id, last_error
       FROM managed_workflow_node
       WHERE workflow_id=$1 AND graph_version=$2`,
      [bound.workflow_id, bound.graph_version],
    )
  ).rows
  if (isWaitingHuman) {
    // 兄弟节点可能仍在等另一独立人工审批，但当前节点已 READY 即允许工作流回到 READY 继续推进。
    const hasReadyWork = siblings.some(
      (entry) =>
        ['READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(entry.status) ||
        (entry.status === 'PENDING' &&
          !(entry.ticket_task_id === null && entry.last_error !== null)),
    )
    if (!hasReadyWork) return
  } else {
    const stillBlocked = siblings.some(
      (entry) =>
        entry.status === 'FAILED' ||
        (entry.status === 'PENDING' && entry.ticket_task_id === null && entry.last_error !== null),
    )
    if (stillBlocked) return
  }

  const extendedMaxAttempts =
    bound.workflow_attempts >= bound.workflow_max_attempts ? bound.workflow_attempts + 5 : null
  const wfEvent = isWaitingHuman ? 'ResumeReady' : 'WorkflowRetry'
  assertManagedWorkflowStatusTransition(currentWfStatus, 'READY', wfEvent)
  await c.query(
    `UPDATE managed_workflow
     SET status='READY', last_error=NULL,
         max_attempts=COALESCE($2, max_attempts),
         lease_token=NULL, lease_until=NULL, updated_at=$3
     WHERE id=$1`,
    [bound.workflow_id, extendedMaxAttempts, now],
  )
  await workflowEvent(c, bound.workflow_id, 'ManagedWorkflowNodeResumedByTask', {
    nodeId: bound.node_id,
    nodeKey: bound.node_key,
    ticketTaskId: taskId,
    status: 'READY',
    nodeStatus: 'READY',
    ...(extendedMaxAttempts === null ? {} : { budgetExtendedTo: extendedMaxAttempts }),
  })
}

/**
 * 在 ticket 因非业务技术故障进入隔离 PAUSED / FAILED 时同步隔离其所属工作流节点，
 * 同时确保同图内尚可推进的独立兄弟节点不被阻塞。
 */
export async function isolateWorkflowNodeOnNonBusinessExitInTx(
  c: PoolClient,
  taskId: string,
  lastError: string,
  now: string,
): Promise<void> {
  const node = (
    await c.query<{ id: string; workflow_id: string; graph_version: number; status: string }>(
      `SELECT n.id, n.workflow_id, n.graph_version, n.status
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (node === undefined || ['ARCHIVED', 'CANCELLED'].includes(node.status)) return

  if (node.status !== 'FAILED') {
    await c.query(
      `UPDATE managed_workflow_node
       SET status='FAILED', last_error=$2, updated_at=$3
       WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED','FAILED')`,
      [node.id, lastError, now],
    )
  }

  const wf = (
    await c.query<{ status: string; last_error: string | null }>(
      'SELECT status, last_error FROM managed_workflow WHERE id=$1 FOR UPDATE',
      [node.workflow_id],
    )
  ).rows[0]
  if (wf === undefined) return

  const isManualWfPause = isManualPauseError(wf.last_error)

  const siblings = (
    await c.query<{ status: string }>(
      `SELECT status FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2`,
      [node.workflow_id, node.graph_version],
    )
  ).rows
  const hasRunWork = siblings.some((s) =>
    ['PENDING', 'READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status),
  )
  const hasOtherWaitingHuman = siblings.some((s) => s.status === 'WAITING_HUMAN')

  if (hasRunWork) {
    if (wf.status === 'PAUSED' && !isManualWfPause) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    } else if (wf.status === 'WAITING_HUMAN') {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'ResumeReady', {
        expectedFromStatuses: ['WAITING_HUMAN'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }

  if (hasOtherWaitingHuman) return

  if (wf.status === 'WAITING_HUMAN') {
    await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'ResumeReady', {
      expectedFromStatuses: ['WAITING_HUMAN'],
      lastError: null,
      clearLease: true,
      updatedAt: now,
    })
  } else if (wf.status === 'WAITING_GATEWAY') {
    await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'GatewaySettled', {
      expectedFromStatuses: ['WAITING_GATEWAY'],
      lastError: null,
      clearLease: true,
      updatedAt: now,
    })
  }
  await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'PAUSED', 'AggregatePaused', {
    expectedFromStatuses: ['READY', 'RUNNING', 'ROUTING'],
    lastError,
    clearLease: true,
    updatedAt: now,
  })
}

/**
 * 监督器/人工控制面在隔离、取消、升级等人或就绪切换时，原子同步所属工作流节点与父工作流状态，
 * 遵循数据库 `managed_workflow_node_guard`（FAILED 必须先回到 READY 再切目标状态）。
 */
export async function moveWorkflowNodeAndSyncInTx(
  c: PoolClient,
  taskId: string,
  targetNodeStatus:
    | 'READY'
    | 'WAITING_GATEWAY'
    | 'PR_READY'
    | 'WAITING_HUMAN'
    | 'CANCELLED'
    | 'FAILED',
  lastError: string | null,
  now: string,
): Promise<void> {
  const node = (
    await c.query<{ id: string; workflow_id: string; graph_version: number; status: string }>(
      `SELECT n.id, n.workflow_id, n.graph_version, n.status
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (node === undefined || ['ARCHIVED', 'CANCELLED'].includes(node.status)) return

  if (node.status === 'FAILED' && targetNodeStatus !== 'READY') {
    await c.query(
      `UPDATE managed_workflow_node SET status='READY', last_error=NULL, updated_at=$2 WHERE id=$1`,
      [node.id, now],
    )
  }
  await c.query(
    `UPDATE managed_workflow_node
     SET status=$2, last_error=$3, updated_at=$4
     WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
    [node.id, targetNodeStatus, lastError, now],
  )

  if (targetNodeStatus === 'READY') {
    await syncWorkflowOnTaskResumeInTx(c, taskId, now)
    return
  }

  const wf = (
    await c.query<{ status: string; last_error: string | null }>(
      'SELECT status, last_error FROM managed_workflow WHERE id=$1',
      [node.workflow_id],
    )
  ).rows[0]
  if (wf === undefined) return
  if (targetNodeStatus === 'WAITING_GATEWAY') {
    if (
      wf.status === 'PAUSED' &&
      !isManualPauseError(wf.last_error) &&
      !(wf.last_error ?? '').startsWith('OWNER_BUDGET_EXHAUSTED:')
    ) {
      const siblings = (
        await c.query<{ status: string }>(
          `SELECT status FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2`,
          [node.workflow_id, node.graph_version],
        )
      ).rows
      const hasReadyWork = siblings.some((s) => ['READY', 'RUNNING', 'PR_READY'].includes(s.status))
      const hasBlockedFailed = siblings.some((s) => s.status === 'FAILED')
      if (hasReadyWork) {
        await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
          expectedFromStatuses: ['PAUSED'],
          lastError: null,
          clearLease: true,
          updatedAt: now,
        })
      } else if (!hasBlockedFailed) {
        await syncManagedWorkflowStatusInTx(
          c,
          node.workflow_id,
          'WAITING_GATEWAY',
          'AggregateWaitingGateway',
          {
            expectedFromStatuses: ['PAUSED'],
            lastError: null,
            clearLease: true,
            updatedAt: now,
          },
        )
      }
    } else if (wf.status === 'WAITING_HUMAN') {
      await syncManagedWorkflowStatusInTx(
        c,
        node.workflow_id,
        'WAITING_GATEWAY',
        'AggregateWaitingGateway',
        {
          expectedFromStatuses: ['WAITING_HUMAN'],
          lastError: null,
          clearLease: true,
          updatedAt: now,
        },
      )
    }
    return
  }
  if (targetNodeStatus === 'PR_READY') {
    if (wf.status === 'WAITING_HUMAN') {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'ResumeReady', {
        expectedFromStatuses: ['WAITING_HUMAN'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    } else if (wf.status === 'WAITING_GATEWAY') {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'GatewaySettled', {
        expectedFromStatuses: ['WAITING_GATEWAY'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    } else if (
      wf.status === 'PAUSED' &&
      !isManualPauseError(wf.last_error) &&
      !(wf.last_error ?? '').startsWith('OWNER_BUDGET_EXHAUSTED:')
    ) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }
  if (targetNodeStatus === 'CANCELLED') {
    const siblings = (
      await c.query<{ status: string; ticket_task_id: string | null }>(
        `SELECT status, ticket_task_id FROM managed_workflow_node
         WHERE workflow_id=$1 AND graph_version=$2`,
        [node.workflow_id, node.graph_version],
      )
    ).rows
    const hasRunWork = siblings.some((s) =>
      ['PENDING', 'READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status),
    )
    if (hasRunWork && wf.status === 'PAUSED' && !isManualPauseError(wf.last_error)) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }

  if (targetNodeStatus === 'WAITING_HUMAN') {
    await syncManagedWorkflowStatusInTx(
      c,
      node.workflow_id,
      'WAITING_HUMAN',
      'AggregateWaitingHuman',
      {
        expectedFromStatuses: ['READY', 'PAUSED', 'WAITING_GATEWAY'],
        ...(lastError === null ? {} : { lastError }),
        clearLease: true,
        updatedAt: now,
      },
    )
  }
}

export interface SyncCancelledNodeWorkflowResult {
  readonly nodeId: string | null
  readonly workflowId: string | null
  readonly workflowConvergedToCancelled: boolean
  readonly releasedClaimIds: readonly string[]
}

/**
 * 将已取消的 ticket 对应的当前图版本工作流节点同步为 `CANCELLED`，释放该节点的 `ACTIVE` issue claim；
 * 若当前图全部节点均已处于 `CANCELLED`/`ARCHIVED`（无任何仍需推进或待处理的兄弟节点），
 * 则在同一事务内收敛父工作流为 `CANCELLED`、释放父工作流与未归档节点的 `ACTIVE` claim，
 * 并排入 `cancelled` 评论回写（不关闭原 GitHub Issue）。
 */
export async function syncCancelledNodeAndConvergeWorkflowInTx(
  c: PoolClient,
  taskId: string,
  lastError: string,
  reason: string,
  now: string,
  options: {
    readonly skipWorkflowStatusSync?: boolean
    /** 存在 EXECUTING/UNCERTAIN 外部动作时暂不释放 ACTIVE issue claim，待远端结算后再交还。 */
    readonly preserveClaims?: boolean
  } = {},
): Promise<SyncCancelledNodeWorkflowResult> {
  const workflowHint = (
    await c.query<{ workflow_id: string }>(
      `SELECT w.id AS workflow_id
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (workflowHint === undefined) {
    return {
      nodeId: null,
      workflowId: null,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
    }
  }

  // 先锁定父工作流行，再重读并锁定当前图版本的节点行，避免陈旧快照触发 managed_workflow_node_guard。
  const wfRow = (
    await c.query<{
      id: string
      status: ManagedWorkflowStatus
      last_error: string | null
      current_graph_version: number
    }>(
      `SELECT id, status, last_error, current_graph_version
       FROM managed_workflow
       WHERE id=$1
       FOR UPDATE`,
      [workflowHint.workflow_id],
    )
  ).rows[0]
  if (wfRow === undefined) {
    return {
      nodeId: null,
      workflowId: workflowHint.workflow_id,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
    }
  }

  const lockedNode = (
    await c.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM managed_workflow_node
       WHERE workflow_id=$1 AND graph_version=$2 AND ticket_task_id=$3
       LIMIT 1
       FOR UPDATE`,
      [wfRow.id, wfRow.current_graph_version, taskId],
    )
  ).rows[0]
  if (lockedNode === undefined) {
    return {
      nodeId: null,
      workflowId: wfRow.id,
      workflowConvergedToCancelled: false,
      releasedClaimIds: [],
    }
  }

  if (!['ARCHIVED', 'CANCELLED'].includes(lockedNode.status)) {
    if (lockedNode.status === 'FAILED') {
      await c.query(
        `UPDATE managed_workflow_node
         SET status='READY', last_error=NULL, updated_at=$2
         WHERE id=$1 AND status='FAILED'`,
        [lockedNode.id, now],
      )
    }
    await c.query(
      `UPDATE managed_workflow_node
       SET status='CANCELLED', last_error=$2, updated_at=$3
       WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
      [lockedNode.id, lastError, now],
    )
  }

  const releasedClaimIds: string[] =
    options.preserveClaims === true
      ? []
      : [...(await releaseSingleNodeIssueClaimsInTx(c, lockedNode.id, now))]

  if (options.skipWorkflowStatusSync === true || isManagedWorkflowTerminal(wfRow.status)) {
    return {
      nodeId: lockedNode.id,
      workflowId: wfRow.id,
      workflowConvergedToCancelled: false,
      releasedClaimIds,
    }
  }

  const siblings = await listWorkflowNodesInTx(c, wfRow.id, wfRow.current_graph_version)
  const allCancelledOrArchived =
    siblings.length > 0 &&
    siblings.some((s) => s.status === 'CANCELLED') &&
    siblings.every((s) => s.status === 'CANCELLED' || s.status === 'ARCHIVED')

  if (allCancelledOrArchived) {
    const wfTrigger = wfRow.status === 'RUNNING' ? 'AggregateCancelled' : 'WorkflowCancel'
    await syncManagedWorkflowStatusInTx(c, wfRow.id, 'CANCELLED', wfTrigger, {
      expectedFromStatuses:
        wfRow.status === 'RUNNING'
          ? ['RUNNING']
          : ['ROUTING', 'READY', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'PAUSED'],
      lastError,
      clearLease: true,
      updatedAt: now,
    })
    if (options.preserveClaims !== true) {
      const wfClaims = await releaseWorkflowAndUnarchivedClaimsInTx(c, wfRow.id, siblings, now)
      releasedClaimIds.push(...wfClaims)
    }
    await workflowEvent(c, wfRow.id, 'ManagedWorkflowStatusChanged', {
      from: wfRow.status,
      to: 'CANCELLED',
      action: 'node_cancelled_convergence',
      error: lastError,
      nodeId: lockedNode.id,
      ticketTaskId: taskId,
      releasedClaimIds,
    })
    await enqueueManagedWorkflowWriteback(c, {
      workflowId: wfRow.id,
      event: 'cancelled',
      state: 'CANCELLED',
      now,
      reason,
    })
    return {
      nodeId: lockedNode.id,
      workflowId: wfRow.id,
      workflowConvergedToCancelled: true,
      releasedClaimIds,
    }
  }

  const archivedKeys = new Set(
    siblings.filter((s) => s.status === 'ARCHIVED').map((s) => s.node_key),
  )
  const hasRunnableWork = siblings.some(
    (s) =>
      ['READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status) ||
      (s.status === 'PENDING' &&
        s.ticket_task_id === null &&
        s.depends_on.every((dep) => archivedKeys.has(dep))),
  )
  const hasBlockingFailedOrHuman = siblings.some(
    (s) => s.status === 'FAILED' || s.status === 'WAITING_HUMAN',
  )
  if (
    wfRow.status === 'PAUSED' &&
    !isManualPauseError(wfRow.last_error) &&
    (hasRunnableWork || !hasBlockingFailedOrHuman)
  ) {
    await syncManagedWorkflowStatusInTx(c, wfRow.id, 'READY', 'WorkflowRetry', {
      expectedFromStatuses: ['PAUSED'],
      lastError: null,
      clearLease: true,
      updatedAt: now,
    })
  }
  return {
    nodeId: lockedNode.id,
    workflowId: wfRow.id,
    workflowConvergedToCancelled: false,
    releasedClaimIds,
  }
}
