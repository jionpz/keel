/**
 * 预授权运行时升级台账（`managed_runtime_upgrade`）与只增审计事件存储（#388）。
 *
 * 严格 C2 权限：仅 Control Plane（`keel_control`）可读写；Execution Plane 零权限。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { asRole } from '../../fact/db.js'
import {
  ACTIVE_RUNTIME_UPGRADE_STATUSES,
  type AppliedUpgradeReceiptEvidence,
  type RuntimeUpgradeStatus,
} from './runtime-upgrade-policy.js'

export interface RuntimeUpgradeRow {
  readonly id: string
  readonly idempotency_key: string
  readonly incident_id: string | null
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly target_repo_id: string | null
  readonly target_repo_authority: string
  readonly fix_pr_number: number | null
  readonly fix_merge_sha: string
  readonly from_version: string | null
  readonly from_commit: string | null
  readonly from_digest: string | null
  readonly to_version: string
  readonly to_commit: string
  readonly to_digest: string
  readonly artifact_ref: string
  readonly artifact_sha256: string
  readonly authorization_policy_id: string
  readonly authorization_digest: string
  readonly status: RuntimeUpgradeStatus
  readonly attempt: number
  readonly max_attempts: number
  readonly cooldown_until: string | null
  readonly rollback_ref: string | null
  readonly rollback_snapshot: Readonly<Record<string, unknown>> | null
  readonly rollback_verified: boolean
  readonly verification_evidence: Readonly<Record<string, unknown>> | null
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly completed_at: string | null
}

export interface RuntimeUpgradeEventRow {
  readonly seq: string
  readonly upgrade_id: string
  readonly type: string
  readonly actor: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly occurred_at: string
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  const s = String(value)
  return s === '' ? null : new Date(s).toISOString()
}

function mapUpgradeRow(row: Record<string, unknown>): RuntimeUpgradeRow {
  return {
    id: String(row.id),
    idempotency_key: String(row.idempotency_key),
    incident_id: row.incident_id === null ? null : String(row.incident_id),
    component: String(row.component) as 'keel' | 'jstack' | 'jspace',
    target_repo_id: row.target_repo_id === null ? null : String(row.target_repo_id),
    target_repo_authority: String(row.target_repo_authority),
    fix_pr_number: row.fix_pr_number === null ? null : Number(row.fix_pr_number),
    fix_merge_sha: String(row.fix_merge_sha),
    from_version: row.from_version === null ? null : String(row.from_version),
    from_commit: row.from_commit === null ? null : String(row.from_commit),
    from_digest: row.from_digest === null ? null : String(row.from_digest),
    to_version: String(row.to_version),
    to_commit: String(row.to_commit),
    to_digest: String(row.to_digest),
    artifact_ref: String(row.artifact_ref),
    artifact_sha256: String(row.artifact_sha256),
    authorization_policy_id: String(row.authorization_policy_id),
    authorization_digest: String(row.authorization_digest),
    status: String(row.status) as RuntimeUpgradeStatus,
    attempt: Number(row.attempt),
    max_attempts: Number(row.max_attempts),
    cooldown_until: isoOrNull(row.cooldown_until),
    rollback_ref: row.rollback_ref === null ? null : String(row.rollback_ref),
    rollback_snapshot:
      row.rollback_snapshot !== null && typeof row.rollback_snapshot === 'object'
        ? (row.rollback_snapshot as Readonly<Record<string, unknown>>)
        : null,
    rollback_verified: Boolean(row.rollback_verified),
    verification_evidence:
      row.verification_evidence !== null && typeof row.verification_evidence === 'object'
        ? (row.verification_evidence as Readonly<Record<string, unknown>>)
        : null,
    lease_token: row.lease_token === null ? null : String(row.lease_token),
    lease_until: isoOrNull(row.lease_until),
    last_error: row.last_error === null ? null : String(row.last_error),
    created_at: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    updated_at: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
    completed_at: isoOrNull(row.completed_at),
  }
}

export async function recordRuntimeUpgradeEventInTx(
  c: PoolClient,
  input: {
    readonly upgradeId: string
    readonly type: string
    readonly actor: string
    readonly payload?: Readonly<Record<string, unknown>>
    readonly now?: string
  },
): Promise<void> {
  await c.query(
    `INSERT INTO managed_runtime_upgrade_event (upgrade_id, type, actor, payload, occurred_at)
     VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::timestamptz, now()))`,
    [
      input.upgradeId,
      input.type,
      input.actor,
      JSON.stringify(input.payload ?? {}),
      input.now ?? null,
    ],
  )
}

export interface EnqueueRuntimeUpgradeInput {
  readonly idempotencyKey: string
  readonly incidentId?: string | null
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly targetRepoId?: string | null
  readonly targetRepoAuthority: string
  readonly fixPrNumber?: number | null
  readonly fixMergeSha: string
  readonly fromVersion?: string | null
  readonly fromCommit?: string | null
  readonly fromDigest?: string | null
  readonly toVersion: string
  readonly toCommit: string
  readonly toDigest: string
  readonly artifactRef: string
  readonly artifactSha256: string
  readonly authorizationPolicyId: string
  readonly authorizationDigest: string
  readonly maxAttempts?: number
  readonly rollbackSnapshot?: Readonly<Record<string, unknown>> | null
  readonly actor: string
  readonly now: string
}

export type EnqueueRuntimeUpgradeResult =
  | { readonly kind: 'created' | 'existing_idempotent'; readonly row: RuntimeUpgradeRow }
  | { readonly kind: 'active_conflict'; readonly activeRow: RuntimeUpgradeRow }

/** 幂等入队预授权运行时升级请求，同一组件同时最多一条活跃升级记录。 */
export async function enqueueRuntimeUpgradeInTx(
  c: PoolClient,
  input: EnqueueRuntimeUpgradeInput,
): Promise<EnqueueRuntimeUpgradeResult> {
  let row: RuntimeUpgradeRow
  while (true) {
    const match = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_runtime_upgrade
       WHERE idempotency_key=$1 OR (component=$2 AND status=ANY($3::text[]))
       ORDER BY (idempotency_key=$1) DESC LIMIT 1 FOR UPDATE`,
      [input.idempotencyKey, input.component, [...ACTIVE_RUNTIME_UPGRADE_STATUSES]],
    )
    if (match.rows[0] !== undefined) {
      const existing = mapUpgradeRow(match.rows[0])
      return existing.idempotency_key === input.idempotencyKey
        ? { kind: 'existing_idempotent', row: existing }
        : { kind: 'active_conflict', activeRow: existing }
    }

    const prevCount = await c.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM managed_runtime_upgrade
       WHERE ($1::uuid IS NOT NULL AND incident_id=$1)
          OR (component=$2 AND fix_merge_sha=$3)`,
      [input.incidentId ?? null, input.component, input.fixMergeSha.toLowerCase()],
    )
    const attempt = Number(prevCount.rows[0]?.cnt ?? '0') + 1

    const id = randomUUID()
    const inserted = await c.query<Record<string, unknown>>(
      `INSERT INTO managed_runtime_upgrade (
        id, idempotency_key, incident_id, component, target_repo_id, target_repo_authority,
        fix_pr_number, fix_merge_sha, from_version, from_commit, from_digest,
        to_version, to_commit, to_digest, artifact_ref, artifact_sha256,
        authorization_policy_id, authorization_digest, status, attempt, max_attempts,
        rollback_snapshot, created_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,
        $7,$8,$9,$10,$11,
        $12,$13,$14,$15,$16,
        $17,$18,'REQUESTED',$19,$20,
        $21::jsonb,$22::timestamptz,$22::timestamptz
      ) ON CONFLICT DO NOTHING RETURNING *`,
      [
        id,
        input.idempotencyKey,
        input.incidentId ?? null,
        input.component,
        input.targetRepoId ?? null,
        input.targetRepoAuthority,
        input.fixPrNumber ?? null,
        input.fixMergeSha.toLowerCase(),
        input.fromVersion ?? null,
        input.fromCommit ?? null,
        input.fromDigest ?? null,
        input.toVersion,
        input.toCommit.toLowerCase(),
        input.toDigest,
        input.artifactRef,
        input.artifactSha256.toLowerCase(),
        input.authorizationPolicyId,
        input.authorizationDigest,
        attempt,
        input.maxAttempts ?? 2,
        input.rollbackSnapshot === undefined || input.rollbackSnapshot === null
          ? null
          : JSON.stringify(input.rollbackSnapshot),
        input.now,
      ],
    )
    if (inserted.rows[0] !== undefined) {
      row = mapUpgradeRow(inserted.rows[0])
      break
    }
    // 未提交的竞争请求对上一次查询不可见。唯一索引裁定后，重新读取已提交的胜者。
  }
  await recordRuntimeUpgradeEventInTx(c, {
    upgradeId: row.id,
    type: 'RuntimeUpgradeRequested',
    actor: input.actor,
    payload: {
      component: row.component,
      fix_merge_sha: row.fix_merge_sha,
      to_version: row.to_version,
      to_digest: row.to_digest,
      authorization_policy_id: row.authorization_policy_id,
      attempt: row.attempt,
    },
    now: input.now,
  })
  return { kind: 'created', row }
}

export async function isUpgradeTargetQuarantined(input: {
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly fixMergeSha: string
  readonly toDigest?: string | null
}): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ exists_q: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM managed_runtime_upgrade
         WHERE component=$1
           AND fix_merge_sha=$2
           AND ($3::text IS NULL OR to_digest=$3)
           AND status IN ('ROLLED_BACK', 'FAILED', 'REJECTED')
       ) AS exists_q`,
      [input.component, input.fixMergeSha.toLowerCase(), input.toDigest ?? null],
    )
    return res.rows[0]?.exists_q === true
  })
}

export async function getIncidentUpgradeAttemptSummary(input: {
  readonly incidentId: string
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly fixMergeSha: string
}): Promise<{ readonly attempts: number; readonly cooldownUntil: string | null }> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ cnt: string; max_cd: unknown }>(
      `SELECT count(*)::text AS cnt, max(cooldown_until) AS max_cd
       FROM managed_runtime_upgrade
       WHERE incident_id=$1 OR (component=$2 AND fix_merge_sha=$3)`,
      [input.incidentId, input.component, input.fixMergeSha.toLowerCase()],
    )
    return {
      attempts: Number(res.rows[0]?.cnt ?? '0'),
      cooldownUntil: isoOrNull(res.rows[0]?.max_cd),
    }
  })
}

export async function findLatestVerifiedAppliedUpgradeForIncident(input: {
  readonly incidentId: string
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly fixMergeSha: string
}): Promise<AppliedUpgradeReceiptEvidence | null> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_runtime_upgrade
       WHERE status = 'APPLIED'
         AND component = $1
         AND fix_merge_sha = $2
         AND ($3::uuid IS NULL OR incident_id = $3 OR incident_id IS NULL)
       ORDER BY completed_at DESC NULLS LAST, updated_at DESC
       LIMIT 1`,
      [input.component, input.fixMergeSha.toLowerCase(), input.incidentId],
    )
    const row = res.rows[0]
    if (row === undefined) return null
    const mapped = mapUpgradeRow(row)
    return {
      upgradeId: mapped.id,
      component: mapped.component,
      targetRepoAuthority: mapped.target_repo_authority,
      fixMergeSha: mapped.fix_merge_sha,
      toVersion: mapped.to_version,
      toCommit: mapped.to_commit,
      toDigest: mapped.to_digest,
      status: mapped.status,
    }
  })
}

export async function claimUpgradeExecutionLease(input: {
  readonly upgradeId: string
  readonly leaseToken: string
  readonly leaseSeconds: number
  readonly now: string
}): Promise<RuntimeUpgradeRow | null> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `UPDATE managed_runtime_upgrade
       SET lease_token = $2::uuid,
           lease_until = ($3::timestamptz + ($4::int * interval '1 second')),
           updated_at = $3::timestamptz
       WHERE id = $1::uuid
         AND (lease_token IS NULL OR lease_until IS NULL OR lease_until <= $3::timestamptz)
       RETURNING *`,
      [input.upgradeId, input.leaseToken, input.now, input.leaseSeconds],
    )
    return res.rows[0] === undefined ? null : mapUpgradeRow(res.rows[0])
  })
}

export async function transitionRuntimeUpgradeState(input: {
  readonly upgradeId: string
  readonly leaseToken: string
  readonly status: RuntimeUpgradeStatus
  readonly actor: string
  readonly eventType: string
  readonly now: string
  readonly eventPayload?: Readonly<Record<string, unknown>>
  readonly rollbackRef?: string | null
  readonly rollbackSnapshot?: Readonly<Record<string, unknown>> | null
  readonly rollbackVerified?: boolean
  readonly verificationEvidence?: Readonly<Record<string, unknown>> | null
  readonly cooldownUntil?: string | null
  readonly lastError?: string | null
  readonly completed?: boolean
}): Promise<RuntimeUpgradeRow | null> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `UPDATE managed_runtime_upgrade
       SET status = $3,
           rollback_ref = COALESCE($4, rollback_ref),
           rollback_snapshot = COALESCE($5::jsonb, rollback_snapshot),
           rollback_verified = CASE WHEN $6::boolean IS NOT NULL THEN $6::boolean ELSE rollback_verified END,
           verification_evidence = COALESCE($7::jsonb, verification_evidence),
           cooldown_until = COALESCE($8::timestamptz, cooldown_until),
           last_error = $9,
           lease_token = CASE WHEN $10 THEN NULL ELSE lease_token END,
           lease_until = CASE WHEN $10 THEN NULL ELSE lease_until END,
           completed_at = CASE WHEN $10 THEN $11::timestamptz ELSE completed_at END,
           updated_at = $11::timestamptz
       WHERE id = $1::uuid
         AND lease_token = $2::uuid
       RETURNING *`,
      [
        input.upgradeId,
        input.leaseToken,
        input.status,
        input.rollbackRef ?? null,
        input.rollbackSnapshot === undefined || input.rollbackSnapshot === null
          ? null
          : JSON.stringify(input.rollbackSnapshot),
        input.rollbackVerified ?? null,
        input.verificationEvidence === undefined || input.verificationEvidence === null
          ? null
          : JSON.stringify(input.verificationEvidence),
        input.cooldownUntil ?? null,
        input.lastError ?? null,
        input.completed === true,
        input.now,
      ],
    )
    if (res.rows[0] === undefined) return null
    const row = mapUpgradeRow(res.rows[0])
    await recordRuntimeUpgradeEventInTx(c, {
      upgradeId: row.id,
      type: input.eventType,
      actor: input.actor,
      payload: input.eventPayload ?? { status: row.status },
      now: input.now,
    })
    return row
  })
}

export async function listRuntimeUpgrades(
  options: {
    readonly limit?: number
    readonly component?: 'keel' | 'jstack' | 'jspace'
    readonly incidentId?: string
  } = {},
): Promise<readonly RuntimeUpgradeRow[]> {
  return asRole('keel_control', async (c) => {
    const limit = Math.min(200, Math.max(1, options.limit ?? 50))
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_runtime_upgrade
       WHERE ($1::text IS NULL OR component = $1)
         AND ($2::uuid IS NULL OR incident_id = $2)
       ORDER BY created_at DESC
       LIMIT $3`,
      [options.component ?? null, options.incidentId ?? null, limit],
    )
    return res.rows.map(mapUpgradeRow)
  })
}

export async function getRuntimeUpgradeById(upgradeId: string): Promise<RuntimeUpgradeRow | null> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      'SELECT * FROM managed_runtime_upgrade WHERE id=$1::uuid LIMIT 1',
      [upgradeId],
    )
    return res.rows[0] === undefined ? null : mapUpgradeRow(res.rows[0])
  })
}

export async function listRuntimeUpgradeEvents(
  upgradeId: string,
  limit = 100,
): Promise<readonly RuntimeUpgradeEventRow[]> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `SELECT seq::text AS seq, upgrade_id, type, actor, payload, occurred_at
       FROM managed_runtime_upgrade_event
       WHERE upgrade_id=$1::uuid
       ORDER BY seq ASC
       LIMIT $2`,
      [upgradeId, limit],
    )
    return res.rows.map((r) => ({
      seq: String(r.seq),
      upgrade_id: String(r.upgrade_id),
      type: String(r.type),
      actor: String(r.actor),
      payload: (r.payload as Readonly<Record<string, unknown>>) ?? {},
      occurred_at: isoOrNull(r.occurred_at) ?? new Date(0).toISOString(),
    }))
  })
}

export async function listUncertainOrPendingUpgrades(
  nowIso: string,
): Promise<readonly RuntimeUpgradeRow[]> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_runtime_upgrade
       WHERE status = ANY($1::text[])
         AND (lease_token IS NULL OR lease_until IS NULL OR lease_until <= $2::timestamptz)
       ORDER BY
         CASE WHEN status IN ('UNCERTAIN', 'ROLLING_BACK', 'VERIFYING', 'APPLYING', 'MIGRATING', 'DRAINING') THEN 0 ELSE 1 END,
         created_at ASC`,
      [[...ACTIVE_RUNTIME_UPGRADE_STATUSES], nowIso],
    )
    return res.rows.map(mapUpgradeRow)
  })
}
