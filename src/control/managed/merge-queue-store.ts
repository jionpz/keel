/**
 * 按 `(repo_id, base_branch)` 租约串行化最终集成与合并队列（#396）：
 * - 同一目标仓库 + 目标基线分支同一时刻只允许一个任务持有集成槽位，防止多 PR 互相践踏；
 * - 不同仓库或不同基线分支彼此独立并行，不退化成全局锁；
 * - 租约使用显式 `lease_until` 边界，崩溃/超时后可由后续竞争者接管，不永久卡死。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { asRole } from '../../fact/db.js'
import { MANAGED_MERGE_QUEUE_LEASE_SECONDS } from '../../shared/managed-limits.js'

export interface ManagedMergeQueueSlotRecord {
  readonly repo_id: string
  readonly base_branch: string
  readonly holder_task_id: string
  readonly holder_intent_id: string | null
  readonly holder_head_sha: string
  readonly base_sha: string | null
  readonly integration_tree_sha: string | null
  readonly lease_token: string
  readonly lease_until: string
  readonly acquired_at: string
  readonly updated_at: string
}

export type AcquireMergeQueueSlotResult =
  | { readonly acquired: true; readonly slot: ManagedMergeQueueSlotRecord }
  | {
      readonly acquired: false
      readonly holderTaskId: string
      readonly holderIntentId: string | null
      readonly holderHeadSha: string
      readonly leaseUntil: string
    }

export type MergeConflictClassification =
  | 'mechanical_pure_base'
  | 'semantic_conflict'
  | 'protected_or_unknown'

export interface ClassifyMergeConflictInput {
  readonly mergeStatus?: 'synced' | 'conflict' | 'up_to_date' | 'unknown'
  readonly conflictFiles?: readonly string[]
  readonly prMergeable?: boolean | null
  readonly prMergeableState?: string | null
  readonly errorKind?: string | null
  readonly errorDetail?: string | null
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : value
}

function slotRow(row: Record<string, unknown>): ManagedMergeQueueSlotRecord {
  return {
    repo_id: String(row.repo_id),
    base_branch: String(row.base_branch),
    holder_task_id: String(row.holder_task_id),
    holder_intent_id: row.holder_intent_id === null ? null : String(row.holder_intent_id),
    holder_head_sha: String(row.holder_head_sha),
    base_sha: row.base_sha === null ? null : String(row.base_sha),
    integration_tree_sha:
      row.integration_tree_sha === null ? null : String(row.integration_tree_sha),
    lease_token: String(row.lease_token),
    lease_until: iso(row.lease_until as Date | string) ?? String(row.lease_until),
    acquired_at: iso(row.acquired_at as Date | string) ?? String(row.acquired_at),
    updated_at: iso(row.updated_at as Date | string) ?? String(row.updated_at),
  }
}

export async function acquireMergeQueueSlotInTx(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly baseBranch: string
    readonly holderTaskId: string
    readonly holderIntentId?: string | null
    readonly holderHeadSha: string
    readonly baseSha?: string | null
    readonly integrationTreeSha?: string | null
    readonly leaseSeconds?: number
    readonly now: string
  },
): Promise<AcquireMergeQueueSlotResult> {
  const leaseSeconds = input.leaseSeconds ?? MANAGED_MERGE_QUEUE_LEASE_SECONDS
  const leaseToken = randomUUID()
  const leaseUntil = new Date(Date.parse(input.now) + leaseSeconds * 1000).toISOString()

  const claimed = await c.query<Record<string, unknown>>(
    `INSERT INTO managed_merge_queue_slot(
       repo_id, base_branch, holder_task_id, holder_intent_id, holder_head_sha,
       base_sha, integration_tree_sha, lease_token, lease_until, acquired_at, updated_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz,$10::timestamptz)
     ON CONFLICT (repo_id, base_branch) DO UPDATE
       SET holder_task_id = EXCLUDED.holder_task_id,
           holder_intent_id = EXCLUDED.holder_intent_id,
           holder_head_sha = EXCLUDED.holder_head_sha,
           base_sha = COALESCE(EXCLUDED.base_sha, managed_merge_queue_slot.base_sha),
           integration_tree_sha = COALESCE(
             EXCLUDED.integration_tree_sha,
             managed_merge_queue_slot.integration_tree_sha
           ),
           lease_token = EXCLUDED.lease_token,
           lease_until = EXCLUDED.lease_until,
           acquired_at = EXCLUDED.acquired_at,
           updated_at = EXCLUDED.updated_at
       WHERE managed_merge_queue_slot.holder_task_id = EXCLUDED.holder_task_id
          OR managed_merge_queue_slot.lease_until <= $10::timestamptz
     RETURNING *`,
    [
      input.repoId,
      input.baseBranch,
      input.holderTaskId,
      input.holderIntentId ?? null,
      input.holderHeadSha,
      input.baseSha ?? null,
      input.integrationTreeSha ?? null,
      leaseToken,
      leaseUntil,
      input.now,
    ],
  )
  const acquired = claimed.rows[0]
  if (acquired !== undefined) {
    return { acquired: true, slot: slotRow(acquired) }
  }

  const existing = (
    await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_merge_queue_slot WHERE repo_id=$1 AND base_branch=$2`,
      [input.repoId, input.baseBranch],
    )
  ).rows[0]
  if (existing === undefined) {
    // 极端竞态下原持有人刚好释放槽位，立即重试一次
    return acquireMergeQueueSlotInTx(c, input)
  }
  const parsed = slotRow(existing)
  return {
    acquired: false,
    holderTaskId: parsed.holder_task_id,
    holderIntentId: parsed.holder_intent_id,
    holderHeadSha: parsed.holder_head_sha,
    leaseUntil: parsed.lease_until,
  }
}

export async function attachMergeQueueIntentInTx(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly baseBranch: string
    readonly holderTaskId: string
    readonly intentId: string
    readonly now: string
  },
): Promise<void> {
  await c.query(
    `UPDATE managed_merge_queue_slot
     SET holder_intent_id=$4, updated_at=$5::timestamptz
     WHERE repo_id=$1 AND base_branch=$2 AND holder_task_id=$3`,
    [input.repoId, input.baseBranch, input.holderTaskId, input.intentId, input.now],
  )
}

export async function releaseMergeQueueSlotInTx(
  c: PoolClient,
  input: {
    readonly repoId?: string
    readonly baseBranch?: string
    readonly holderTaskId?: string
    readonly holderIntentId?: string
  },
): Promise<boolean> {
  const clauses: string[] = []
  const params: unknown[] = []
  if (input.repoId !== undefined) {
    params.push(input.repoId)
    clauses.push(`repo_id=$${params.length}`)
  }
  if (input.baseBranch !== undefined) {
    params.push(input.baseBranch)
    clauses.push(`base_branch=$${params.length}`)
  }
  if (input.holderTaskId !== undefined) {
    params.push(input.holderTaskId)
    clauses.push(`holder_task_id=$${params.length}`)
  }
  if (input.holderIntentId !== undefined) {
    params.push(input.holderIntentId)
    clauses.push(`holder_intent_id=$${params.length}`)
  }
  if (clauses.length === 0) return false
  const res = await c.query(
    `DELETE FROM managed_merge_queue_slot WHERE ${clauses.join(' AND ')}`,
    params,
  )
  return (res.rowCount ?? 0) > 0
}

export async function getActiveMergeQueueSlot(
  repoId: string,
  baseBranch: string,
  at: string = new Date().toISOString(),
): Promise<ManagedMergeQueueSlotRecord | null> {
  return asRole('keel_control', async (c) => {
    const row = (
      await c.query<Record<string, unknown>>(
        `SELECT * FROM managed_merge_queue_slot
         WHERE repo_id=$1 AND base_branch=$2 AND lease_until > $3::timestamptz`,
        [repoId, baseBranch, at],
      )
    ).rows[0]
    return row === undefined ? null : slotRow(row)
  })
}

const PROTECTED_OR_POLICY_RE =
  /protected branch|required status check|review is required|merge queue|ruleset|cannot be merged due to policy|administrator/i
const SEMANTIC_CONFLICT_RE = /\bmerge conflict\b/i
const MECHANICAL_BEHIND_RE = /\b(out[- ]of[- ]date|behind|update branch|base.+moved|base_sha)\b/i

/**
 * 三态区分 PR 集成/合并失败：
 * - `protected_or_unknown`：服务端保护规则、审批/queue 规则或未知拒绝；
 * - `semantic_conflict`：真实文件级或语义合并冲突；
 * - `mechanical_pure_base`：仅因基线前移导致的无冲突落后，可安全进入独立基线同步预算。
 */
export function classifyMergeConflict(
  input: ClassifyMergeConflictInput,
): MergeConflictClassification {
  const detail = input.errorDetail ?? ''
  const mergeableState = input.prMergeableState?.toLowerCase()
  if (
    input.errorKind === 'PERMISSION_DENIED' ||
    PROTECTED_OR_POLICY_RE.test(detail) ||
    (mergeableState === 'blocked' &&
      input.prMergeable !== false &&
      input.mergeStatus !== 'conflict')
  ) {
    return 'protected_or_unknown'
  }
  if (
    input.mergeStatus === 'conflict' ||
    (input.conflictFiles?.length ?? 0) > 0 ||
    input.prMergeable === false ||
    mergeableState === 'dirty' ||
    SEMANTIC_CONFLICT_RE.test(detail)
  ) {
    return 'semantic_conflict'
  }
  if (
    input.mergeStatus === 'synced' ||
    mergeableState === 'behind' ||
    MECHANICAL_BEHIND_RE.test(detail)
  ) {
    return 'mechanical_pure_base'
  }
  return 'protected_or_unknown'
}
