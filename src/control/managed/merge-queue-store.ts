/**
 * 按 `(repo_id, base_branch)` 租约串行化最终集成与合并队列（#396）：
 * - 同一目标仓库 + 目标基线分支同一时刻只允许一个任务持有集成槽位，防止多 PR 互相践踏；
 * - 不同仓库或不同基线分支彼此独立并行，不退化成全局锁；
 * - 租约使用显式 `lease_until` 边界，崩溃/超时后可由后续竞争者接管，不永久卡死。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { makeError } from '../../contracts/errors.js'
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
  readonly lease_generation: number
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
    lease_generation: Number(row.lease_generation ?? 1),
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
           base_sha = CASE
             WHEN managed_merge_queue_slot.holder_task_id = EXCLUDED.holder_task_id
             THEN COALESCE(EXCLUDED.base_sha, managed_merge_queue_slot.base_sha)
             ELSE EXCLUDED.base_sha
           END,
           integration_tree_sha = CASE
             WHEN managed_merge_queue_slot.holder_task_id = EXCLUDED.holder_task_id
             THEN COALESCE(
               EXCLUDED.integration_tree_sha,
               managed_merge_queue_slot.integration_tree_sha
             )
             ELSE EXCLUDED.integration_tree_sha
           END,
           lease_token = EXCLUDED.lease_token,
           lease_generation = managed_merge_queue_slot.lease_generation + 1,
           lease_until = EXCLUDED.lease_until,
           acquired_at = EXCLUDED.acquired_at,
           updated_at = EXCLUDED.updated_at
       WHERE (
         managed_merge_queue_slot.holder_task_id = EXCLUDED.holder_task_id
         OR managed_merge_queue_slot.lease_until <= $10::timestamptz
       )
         AND NOT EXISTS (
           SELECT 1
           FROM managed_action_outbox o
           WHERE managed_merge_queue_slot.holder_intent_id IS NOT NULL
             AND o.action_intent_id = managed_merge_queue_slot.holder_intent_id
             AND managed_merge_queue_slot.holder_task_id <> EXCLUDED.holder_task_id
             AND o.status IN ('EXECUTING', 'UNCERTAIN')
         )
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
    readonly leaseToken?: string
    readonly now: string
  },
): Promise<void> {
  const params: unknown[] = [
    input.repoId,
    input.baseBranch,
    input.holderTaskId,
    input.intentId,
    input.now,
  ]
  let leaseClause = ''
  if (input.leaseToken !== undefined) {
    params.push(input.leaseToken)
    leaseClause = ` AND lease_token=$${params.length}`
  }
  const updated = await c.query(
    `UPDATE managed_merge_queue_slot
     SET holder_intent_id=$4, updated_at=$5::timestamptz
     WHERE repo_id=$1 AND base_branch=$2 AND holder_task_id=$3${leaseClause}`,
    params,
  )
  if (input.leaseToken !== undefined && updated.rowCount !== 1) {
    throw makeError('CONFLICT', '合并队列槽位租约已变化，拒绝绑定旧 intent')
  }
}

export async function releaseMergeQueueSlotInTx(
  c: PoolClient,
  input: {
    readonly repoId?: string
    readonly baseBranch?: string
    readonly holderTaskId?: string
    readonly holderIntentId?: string
    readonly leaseToken?: string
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
  if (input.leaseToken !== undefined) {
    params.push(input.leaseToken)
    clauses.push(`lease_token=$${params.length}`)
  }
  if (clauses.length === 0) return false
  const res = await c.query(
    `DELETE FROM managed_merge_queue_slot WHERE ${clauses.join(' AND ')}`,
    params,
  )
  return (res.rowCount ?? 0) > 0
}

export type VerifyMergeSlotResult =
  | { readonly ok: true; readonly slot: ManagedMergeQueueSlotRecord }
  | { readonly ok: false; readonly reason: 'MERGE_SLOT_LOST'; readonly detail: string }

/**
 * 在签发 merge_pr 执行许可前校验并续期 `(repo_id, base_branch)` 槽位所有权，
 * 防止队列租约过期转移给新持有人后，旧 intent 仍以过期队列身份继续调用远端 merge API。
 */
export async function verifyOrRenewMergeSlotForExecutionInTx(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly baseBranch: string
    readonly holderTaskId: string
    readonly intentId: string
    readonly outboxId: string
    readonly holderHeadSha: string
    readonly baseSha?: string | null
    readonly integrationTreeSha?: string | null
    readonly expectedLeaseToken: string | null
    readonly expectedGeneration: number | null
    readonly leaseSeconds?: number
    readonly now: string
  },
): Promise<VerifyMergeSlotResult> {
  const leaseSeconds = input.leaseSeconds ?? MANAGED_MERGE_QUEUE_LEASE_SECONDS
  const currentRow = (
    await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_merge_queue_slot WHERE repo_id=$1 AND base_branch=$2 FOR UPDATE`,
      [input.repoId, input.baseBranch],
    )
  ).rows[0]

  if (input.expectedLeaseToken !== null) {
    if (currentRow === undefined) {
      return {
        ok: false,
        reason: 'MERGE_SLOT_LOST',
        detail: `合并队列槽位（${input.baseBranch}）已释放，旧 merge_pr 意图 ${input.intentId} 不能继续执行`,
      }
    }
    const current = slotRow(currentRow)
    const intentMatches =
      current.holder_intent_id === null || current.holder_intent_id === input.intentId
    const exactLeaseMatch =
      current.lease_token === input.expectedLeaseToken &&
      (input.expectedGeneration === null || current.lease_generation === input.expectedGeneration)
    const reboundSameHolder =
      current.holder_intent_id === null && current.holder_head_sha === input.holderHeadSha
    if (
      current.holder_task_id !== input.holderTaskId ||
      !intentMatches ||
      (!exactLeaseMatch && !reboundSameHolder)
    ) {
      return {
        ok: false,
        reason: 'MERGE_SLOT_LOST',
        detail: `合并队列槽位（${input.baseBranch}）当前由任务 ${current.holder_task_id}（代次 ${current.lease_generation}）持有，旧意图 ${input.intentId} 已失去所有权`,
      }
    }
    const leaseUntil = new Date(Date.parse(input.now) + leaseSeconds * 1000).toISOString()
    const renewed = await c.query<Record<string, unknown>>(
      `UPDATE managed_merge_queue_slot
       SET holder_intent_id=$4, lease_until=$5::timestamptz, updated_at=$6::timestamptz
       WHERE repo_id=$1 AND base_branch=$2 AND holder_task_id=$3 AND lease_token=$7
       RETURNING *`,
      [
        input.repoId,
        input.baseBranch,
        input.holderTaskId,
        input.intentId,
        leaseUntil,
        input.now,
        current.lease_token,
      ],
    )
    const renewedRow = renewed.rows[0]
    if (renewedRow === undefined) {
      return {
        ok: false,
        reason: 'MERGE_SLOT_LOST',
        detail: `合并队列槽位（${input.baseBranch}）续期并发冲突，旧意图 ${input.intentId} 需回队重审`,
      }
    }
    if (!exactLeaseMatch) {
      await c.query(
        `UPDATE managed_action_outbox
         SET merge_slot_lease_token=$2, merge_slot_generation=$3
         WHERE id=$1`,
        [input.outboxId, current.lease_token, current.lease_generation],
      )
    }
    return { ok: true, slot: slotRow(renewedRow) }
  }

  const acquired = await acquireMergeQueueSlotInTx(c, {
    repoId: input.repoId,
    baseBranch: input.baseBranch,
    holderTaskId: input.holderTaskId,
    holderIntentId: input.intentId,
    holderHeadSha: input.holderHeadSha,
    baseSha: input.baseSha ?? null,
    integrationTreeSha: input.integrationTreeSha ?? null,
    leaseSeconds,
    now: input.now,
  })
  if (!acquired.acquired) {
    return {
      ok: false,
      reason: 'MERGE_SLOT_LOST',
      detail: `合并队列槽位（${input.baseBranch}）正由任务 ${acquired.holderTaskId} 持有（租约至 ${acquired.leaseUntil}）`,
    }
  }
  await c.query(
    `UPDATE managed_action_outbox
     SET merge_slot_lease_token=$2, merge_slot_generation=$3
     WHERE id=$1`,
    [input.outboxId, acquired.slot.lease_token, acquired.slot.lease_generation],
  )
  return { ok: true, slot: acquired.slot }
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
