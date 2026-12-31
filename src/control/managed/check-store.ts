import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketStatus, ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { ManagedActionIntent, ManagedExecutionPermit } from '../../generated/managed.js'
import { enqueueManagedTicketWriteback } from '../issue-writeback.js'
import { restoreSameHeadStageAndWorkflowEvidenceInTx } from './same-head-evidence.js'
import { assertManagedTicketStatusTransition, objectRecord, ticketEvent } from './ticket-store.js'

export type ManagedCheckTargetStatus = 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
export type ManagedCheckSource = 'check_run' | 'commit_status' | 'none'
export type ManagedCheckFailure =
  | 'CHECK_RED'
  | 'CHECK_TIMEOUT'
  | 'BLOCKED'
  | 'PR_CONFLICT'
  | 'CHECK_NOT_TRIGGERED'
  | 'PR_HEAD_DRIFT'

export interface ManagedCheckTargetRecord {
  readonly id: string
  readonly action_intent_id: string
  readonly permit_id: string
  readonly task_id: string
  readonly project_id: string
  readonly repo_id: string
  readonly remote_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly base_sha: string | null
  readonly integration_tree_sha: string | null
  readonly diff_digest: string
  readonly authorization_id: string
  readonly authorization_version: number
  readonly pr_number: number
  readonly pr_url: string
  readonly required_checks: readonly string[]
  readonly status: ManagedCheckTargetStatus
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly attempts: number
  readonly next_attempt_at: string | null
  readonly last_observed_at: string | null
  readonly deadline_at: string
  readonly active_deadline_at: string | null
  readonly reobserve_deadline_at: string | null
  readonly failure_kind: ManagedCheckFailure | null
  readonly evidence_digest: string | null
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface ManagedCheckObservationRecord {
  readonly id: string
  readonly target_id: string
  readonly attempt: number
  readonly repo: string
  readonly repo_url: string
  readonly pr_number: number
  readonly pr_url: string
  readonly pr_state: 'open' | 'closed'
  readonly head_branch: string
  readonly base_branch: string
  readonly head_sha: string
  readonly base_sha: string | null
  readonly integration_tree_sha: string | null
  readonly check_name: string
  readonly source: ManagedCheckSource
  readonly conclusion: string
  readonly external_id: string | null
  readonly details_url: string | null
  readonly observed_at: string
  readonly created_at: string
}

export interface ManagedCheckObservationDraft {
  readonly repo: string
  readonly repoUrl: string
  readonly prNumber: number
  readonly prUrl: string
  readonly prState: 'open' | 'closed'
  readonly headBranch: string
  readonly baseBranch: string
  readonly headSha: string
  readonly baseSha?: string | null
  readonly integrationTreeSha?: string | null
  readonly checkName: string
  readonly source: ManagedCheckSource
  readonly conclusion: string
  readonly externalId: string | null
  readonly detailsUrl: string | null
  readonly observedAt: string
}

export interface ManagedCheckClaim {
  readonly target: ManagedCheckTargetRecord
  readonly task: ManagedTicketTask
}

export interface ManagedCheckEvidenceView {
  readonly target: ManagedCheckTargetRecord
  readonly observations: readonly ManagedCheckObservationRecord[]
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : value
}

function requiredChecks(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string'))
    throw makeError('PROTOCOL_ERROR', 'check target required_checks 不是字符串数组')
  return value
}

function targetRow(row: Record<string, unknown>): ManagedCheckTargetRecord {
  return {
    id: String(row.id),
    action_intent_id: String(row.action_intent_id),
    permit_id: String(row.permit_id),
    task_id: String(row.task_id),
    project_id: String(row.project_id),
    repo_id: String(row.repo_id),
    remote_url: String(row.remote_url),
    base_branch: String(row.base_branch),
    head_branch: String(row.head_branch),
    head_sha: String(row.head_sha),
    base_sha: row.base_sha === null || row.base_sha === undefined ? null : String(row.base_sha),
    integration_tree_sha:
      row.integration_tree_sha === null || row.integration_tree_sha === undefined
        ? null
        : String(row.integration_tree_sha),
    diff_digest: String(row.diff_digest),
    authorization_id: String(row.authorization_id),
    authorization_version: Number(row.authorization_version),
    pr_number: Number(row.pr_number),
    pr_url: String(row.pr_url),
    required_checks: requiredChecks(row.required_checks),
    status: row.status as ManagedCheckTargetStatus,
    lease_token: row.lease_token === null ? null : String(row.lease_token),
    lease_until: iso(row.lease_until as Date | string | null),
    attempts: Number(row.attempts),
    next_attempt_at: iso(row.next_attempt_at as Date | string | null),
    last_observed_at: iso(row.last_observed_at as Date | string | null),
    deadline_at: iso(row.deadline_at as Date | string) ?? String(row.deadline_at),
    active_deadline_at: iso(row.active_deadline_at as Date | string | null),
    reobserve_deadline_at: iso(row.reobserve_deadline_at as Date | string | null),
    failure_kind: row.failure_kind as ManagedCheckFailure | null,
    evidence_digest: row.evidence_digest === null ? null : String(row.evidence_digest),
    last_error: row.last_error === null ? null : String(row.last_error),
    created_at: iso(row.created_at as Date | string) ?? String(row.created_at),
    updated_at: iso(row.updated_at as Date | string) ?? String(row.updated_at),
  }
}

function observationRow(row: Record<string, unknown>): ManagedCheckObservationRecord {
  return {
    id: String(row.id),
    target_id: String(row.target_id),
    attempt: Number(row.attempt),
    repo: String(row.repo),
    repo_url: String(row.repo_url),
    pr_number: Number(row.pr_number),
    pr_url: String(row.pr_url),
    pr_state: row.pr_state as 'open' | 'closed',
    head_branch: String(row.head_branch),
    base_branch: String(row.base_branch),
    head_sha: String(row.head_sha),
    base_sha: row.base_sha === null || row.base_sha === undefined ? null : String(row.base_sha),
    integration_tree_sha:
      row.integration_tree_sha === null || row.integration_tree_sha === undefined
        ? null
        : String(row.integration_tree_sha),
    check_name: String(row.check_name),
    source: row.source as ManagedCheckSource,
    conclusion: String(row.conclusion),
    external_id: row.external_id === null ? null : String(row.external_id),
    details_url: row.details_url === null ? null : String(row.details_url),
    observed_at: iso(row.observed_at as Date | string) ?? String(row.observed_at),
    created_at: iso(row.created_at as Date | string) ?? String(row.created_at),
  }
}

export async function lockCheckTargetForRecovery(
  c: PoolClient,
  targetId: string,
  locked: 'nowait' | 'skip' = 'nowait',
): Promise<ManagedCheckTargetRecord | null> {
  const row = (
    await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_check_target WHERE id=$1 FOR UPDATE ${locked === 'skip' ? 'SKIP LOCKED' : 'NOWAIT'}`,
      [targetId],
    )
  ).rows[0]
  return row === undefined ? null : targetRow(row)
}

export async function checkAuthorizationAvailable(
  c: PoolClient,
  target: ManagedCheckTargetRecord,
  controlGeneration: number,
  now: string,
): Promise<boolean> {
  const binding = await c.query<{ available: boolean }>(
    `SELECT managed_action_policy_available(p.authorization_id,p.project_id,p.authorization_version,$2)
       AS available
     FROM managed_execution_permit p JOIN repo r ON r.id=p.repo_id
     WHERE p.id=$1 AND p.status='CONSUMED' AND p.task_control_generation=$3
       AND r.remote_url=$4 AND r.default_branch=$5`,
    [target.permit_id, now, controlGeneration, target.remote_url, target.base_branch],
  )
  if (binding.rows[0]?.available !== true) return false
  const deepCheck = await c.query<{ valid: boolean }>(
    `SELECT (
       r.authorization_epoch = p.authorization_epoch
       AND (
         p.decision_request_id IS NULL
         OR EXISTS (
           SELECT 1
           FROM managed_decision_request req
           JOIN managed_decision_resolution res
             ON res.id = p.decision_resolution_id
            AND res.request_id = req.id
            AND res.request_revision = req.revision
           WHERE req.id = p.decision_request_id
             AND req.revision = p.decision_request_revision
             AND req.project_id = p.project_id
             AND req.managed_ticket_task_id = $3
             AND req.status = 'RESOLVED'
             AND res.input_digest = req.input_digest
             AND res.context_digest = p.decision_digest
             AND res.disposition IN ('delegated', 'human_confirmed')
             AND NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(res.authority_refs) AS a(value)
               LEFT JOIN managed_project_decision pd
                 ON a.value->>'kind' = 'project_decision'
                AND pd.id = (a.value->>'id')::uuid
                AND pd.project_id = p.project_id
                AND pd.version = (a.value->>'version')::int
                AND pd.revoked_at IS NULL
                AND pd.superseded_by IS NULL
                AND pd.valid_from <= $2::timestamptz
                AND (pd.valid_until IS NULL OR pd.valid_until > $2::timestamptz)
               LEFT JOIN managed_delegation_policy dp
                 ON a.value->>'kind' = 'delegation_policy'
                AND dp.id = (a.value->>'id')::uuid
                AND dp.project_id = p.project_id
                AND dp.version = (a.value->>'version')::int
                AND dp.revoked_at IS NULL
                AND dp.superseded_by IS NULL
                AND dp.valid_from <= $2::timestamptz
                AND (dp.valid_until IS NULL OR dp.valid_until > $2::timestamptz)
               WHERE pd.id IS NULL AND dp.id IS NULL
             )
         )
       )
     ) AS valid
     FROM managed_execution_permit p
     JOIN repo r ON r.id = p.repo_id
     WHERE p.id = $1`,
    [target.permit_id, now, target.task_id],
  )
  return deepCheck.rows[0]?.valid === true
}

export async function insertCheckTarget(
  c: PoolClient,
  permit: ManagedExecutionPermit,
  intent: ManagedActionIntent,
  pullRequest: { readonly number: number; readonly url: string },
  deadlineAt: string,
  now: string,
): Promise<string> {
  const id = randomUUID()
  await c.query(
    `INSERT INTO managed_check_target(
      id,action_intent_id,permit_id,task_id,project_id,repo_id,remote_url,
      base_branch,head_branch,head_sha,base_sha,integration_tree_sha,
      diff_digest,authorization_id,authorization_version,
      pr_number,pr_url,required_checks,status,next_attempt_at,deadline_at,created_at,updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,
      'PENDING',$19,$20,$19,$19
    )`,
    [
      id,
      intent.id,
      permit.id,
      intent.task_id,
      intent.project_id,
      intent.repo_id,
      intent.remote_url,
      intent.base_branch,
      intent.head_branch,
      permit.expected_sha,
      intent.base_sha ?? null,
      intent.integration_tree_sha ?? null,
      permit.diff_digest,
      permit.authorization.id,
      permit.authorization.version,
      pullRequest.number,
      pullRequest.url,
      JSON.stringify(permit.required_checks),
      now,
      deadlineAt,
    ],
  )
  await enqueueManagedTicketWriteback(c, {
    ticketTaskId: intent.task_id,
    event: 'pr_opened',
    now,
    pullRequest: {
      number: pullRequest.number,
      url: pullRequest.url,
    },
  })
  return id
}

export async function claimCheckTarget(
  now: string,
  leaseMs = 120_000,
): Promise<ManagedCheckClaim | null> {
  return asRole('keel_control', async (c) => {
    const row = (
      await c.query<Record<string, unknown>>(
        `SELECT t.*, task.status AS task_status FROM managed_check_target t
         JOIN managed_ticket_task task ON task.id=t.task_id
         WHERE t.status IN ('PENDING','CHECKING')
           AND (t.next_attempt_at IS NULL OR t.next_attempt_at <= $1)
           AND (t.lease_until IS NULL OR t.lease_until <= clock_timestamp())
           AND task.status IN ('PR_OPENED','CHECKING')
         ORDER BY t.created_at,t.id
         FOR UPDATE OF t SKIP LOCKED
         LIMIT 1`,
        [now],
      )
    ).rows[0]
    if (row === undefined) return null
    const previous = row.status as ManagedCheckTargetStatus
    const leaseToken = randomUUID()
    const updated = (
      await c.query<Record<string, unknown>>(
        `UPDATE managed_check_target
         SET status='CHECKING',lease_token=$2,
           lease_until=clock_timestamp() + $3::double precision * interval '1 millisecond',
           attempts=attempts+1,updated_at=$1
         WHERE id=$4
         RETURNING *`,
        [now, leaseToken, leaseMs, row.id],
      )
    ).rows[0]
    if (updated === undefined) throw makeError('CONFLICT', 'check target 认领失败')
    assertManagedTicketStatusTransition(
      row.task_status as ManagedTicketStatus,
      'CHECKING',
      'StartCheckPoll',
      { allowSameNonTerminal: true },
    )
    const task = (
      await c.query<ManagedTicketTask>(
        `UPDATE managed_ticket_task
         SET status='CHECKING',lease_token=NULL,lease_until=NULL,updated_at=$1
         WHERE id=$2 AND status IN ('PR_OPENED','CHECKING')
         RETURNING *`,
        [now, row.task_id],
      )
    ).rows[0]
    if (task === undefined) throw makeError('CONFLICT', 'ticket task 已不等待 check')
    if (previous === 'PENDING') {
      await ticketEvent(c, task.id, 'ManagedChecksStarted', {
        targetId: String(row.id),
        attempt: Number(updated.attempts),
        prNumber: Number(updated.pr_number),
        headSha: String(updated.head_sha),
      })
    }
    return { target: targetRow(updated), task }
  })
}

export async function insertCheckObservationsInTx(
  c: PoolClient,
  targetId: string,
  attempt: number,
  observations: readonly ManagedCheckObservationDraft[],
): Promise<void> {
  for (const observation of observations) {
    await c.query(
      `INSERT INTO managed_check_observation(
        id,target_id,attempt,repo,repo_url,pr_number,pr_url,pr_state,head_branch,
        base_branch,head_sha,base_sha,integration_tree_sha,
        check_name,source,conclusion,external_id,details_url,observed_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      ON CONFLICT (target_id,attempt,check_name,source) DO NOTHING`,
      [
        randomUUID(),
        targetId,
        attempt,
        observation.repo,
        observation.repoUrl,
        observation.prNumber,
        observation.prUrl,
        observation.prState,
        observation.headBranch,
        observation.baseBranch,
        observation.headSha,
        observation.baseSha ?? null,
        observation.integrationTreeSha ?? null,
        observation.checkName,
        observation.source,
        observation.conclusion,
        observation.externalId,
        observation.detailsUrl,
        observation.observedAt,
      ],
    )
  }
}

async function insertObservations(
  c: PoolClient,
  claim: ManagedCheckClaim,
  observations: readonly ManagedCheckObservationDraft[],
): Promise<void> {
  await insertCheckObservationsInTx(c, claim.target.id, claim.target.attempts, observations)
}

async function lockLease(c: PoolClient, claim: ManagedCheckClaim): Promise<void> {
  const row = (
    await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_check_target
       WHERE id=$1 AND status='CHECKING' AND lease_token=$2
         AND lease_until > clock_timestamp()
       FOR UPDATE`,
      [claim.target.id, claim.target.lease_token],
    )
  ).rows[0]
  if (row === undefined) throw makeError('CONFLICT', 'check target lease 已过期')
  const task = await c.query(
    `SELECT id FROM managed_ticket_task
     WHERE id=$1 AND status='CHECKING' AND control_generation=$2 FOR UPDATE`,
    [claim.target.task_id, claim.task.control_generation],
  )
  if (task.rowCount !== 1) throw makeError('CONFLICT', 'ticket check 控制代次已变化')
}

function resultError(cause: unknown): KeelError {
  if (typeof cause === 'object' && cause !== null && 'kind' in cause) {
    const kind = cause.kind
    const detail = 'detail' in cause ? cause.detail : undefined
    if (typeof kind === 'string' && typeof detail === 'string')
      return { ...(cause as KeelError), kind: kind as KeelError['kind'], detail }
  }
  throw cause
}

export async function deferCheck(
  claim: ManagedCheckClaim,
  observations: readonly ManagedCheckObservationDraft[],
  nextAttemptAt: string,
  error: string | null,
  now: string,
  extendActiveDeadlineTo?: string,
): Promise<Result<ManagedCheckTargetRecord>> {
  try {
    return ok(
      await asRole('keel_control', async (c) => {
        await lockLease(c, claim)
        await insertObservations(c, claim, observations)
        const updated = (
          await c.query<Record<string, unknown>>(
            `UPDATE managed_check_target
             SET last_observed_at=COALESCE($3::timestamptz,$4::timestamptz),last_error=$5,
               next_attempt_at=$2,
               active_deadline_at=CASE
                 WHEN $8::timestamptz IS NULL THEN active_deadline_at
                 WHEN active_deadline_at IS NULL OR $8::timestamptz > active_deadline_at THEN $8::timestamptz
                 ELSE active_deadline_at
               END,
               lease_token=NULL,lease_until=NULL,updated_at=$1
             WHERE id=$6 AND status='CHECKING' AND lease_token=$7
               AND lease_until > clock_timestamp()
             RETURNING *`,
            [
              now,
              nextAttemptAt,
              observations[0]?.observedAt ?? null,
              now,
              error,
              claim.target.id,
              claim.target.lease_token,
              extendActiveDeadlineTo ?? null,
            ],
          )
        ).rows[0]
        if (updated === undefined) throw makeError('CONFLICT', 'check target lease 已过期')
        const task = await c.query(
          `UPDATE managed_ticket_task SET last_error=$2,updated_at=$1
           WHERE id=$3 AND status='CHECKING' AND control_generation=$4`,
          [
            now,
            error === null ? null : `CHECK_PENDING: ${error}`,
            claim.target.task_id,
            claim.task.control_generation,
          ],
        )
        if (task.rowCount !== 1) throw makeError('CONFLICT', 'ticket check 控制代次已变化')
        if (extendActiveDeadlineTo !== undefined) {
          await ticketEvent(c, claim.target.task_id, 'ManagedCheckDeadlineExtended', {
            targetId: claim.target.id,
            attempt: claim.target.attempts,
            prNumber: claim.target.pr_number,
            headSha: claim.target.head_sha,
            previousDeadlineAt: claim.target.active_deadline_at ?? claim.target.deadline_at,
            activeDeadlineAt: extendActiveDeadlineTo,
            reason: 'active_queued_or_in_progress',
          })
        }
        await ticketEvent(c, claim.target.task_id, 'ManagedChecksPending', {
          targetId: claim.target.id,
          attempt: claim.target.attempts,
          prNumber: claim.target.pr_number,
          headSha: claim.target.head_sha,
          checks: observations.map((item) => ({
            name: item.checkName,
            source: item.source,
            conclusion: item.conclusion,
            observedAt: item.observedAt,
          })),
          error,
        })
        return targetRow(updated)
      }),
    )
  } catch (cause) {
    return err(resultError(cause))
  }
}

export async function finalizeCheckReady(
  claim: ManagedCheckClaim,
  observations: readonly ManagedCheckObservationDraft[],
  evidenceDigest: string,
  handoff: unknown,
  timing: {
    readonly checkedAt: string
    readonly now: () => string
    readonly baseSha?: string | null
    readonly integrationTreeSha?: string | null
    readonly rebindIfNeeded?: (
      c: PoolClient,
      target: ManagedCheckTargetRecord,
      now: string,
    ) => Promise<ManagedCheckTargetRecord | null>
    readonly resolveReadyPayload?: (effectiveTarget: ManagedCheckTargetRecord) => {
      readonly evidenceDigest: string
      readonly handoff: unknown
    }
  },
): Promise<Result<ManagedCheckTargetRecord>> {
  try {
    return ok(
      await asRole('keel_control', async (c) => {
        await lockLease(c, claim)
        const now = timing.now()
        const { task: claimedTask } = claim
        let activeTarget = claim.target
        if (
          !(await checkAuthorizationAvailable(c, activeTarget, claimedTask.control_generation, now))
        ) {
          const rebound =
            timing.rebindIfNeeded === undefined
              ? null
              : await timing.rebindIfNeeded(c, activeTarget, now)
          const sameRequiredChecks =
            rebound !== null &&
            JSON.stringify(rebound.required_checks) === JSON.stringify(claim.target.required_checks)
          if (
            rebound === null ||
            !sameRequiredChecks ||
            !(await checkAuthorizationAvailable(c, rebound, claimedTask.control_generation, now))
          ) {
            throw makeError('CONFLICT', '结算时原 PR 绑定、授权或控制代次已失效')
          }
          activeTarget = rebound
        }
        let effectiveEvidenceDigest = evidenceDigest
        let effectiveHandoff = handoff
        if (
          activeTarget.permit_id !== claim.target.permit_id &&
          timing.resolveReadyPayload !== undefined
        ) {
          const rebuilt = timing.resolveReadyPayload(activeTarget)
          effectiveEvidenceDigest = rebuilt.evidenceDigest
          effectiveHandoff = rebuilt.handoff
        }
        await insertObservations(c, claim, observations)
        const updated = (
          await c.query<Record<string, unknown>>(
            `UPDATE managed_check_target
             SET status='READY',last_observed_at=$2,evidence_digest=$3,last_error=NULL,
               failure_kind=NULL,next_attempt_at=NULL,lease_token=NULL,lease_until=NULL,updated_at=$1,
               base_sha=COALESCE($6,base_sha),
               integration_tree_sha=COALESCE($7,integration_tree_sha)
             WHERE id=$4 AND status='CHECKING' AND lease_token=$5
               AND lease_until > clock_timestamp()
             RETURNING *`,
            [
              now,
              timing.checkedAt,
              effectiveEvidenceDigest,
              claim.target.id,
              claim.target.lease_token,
              timing.baseSha ?? null,
              timing.integrationTreeSha ?? null,
            ],
          )
        ).rows[0]
        if (updated === undefined) throw makeError('CONFLICT', 'check target lease 已过期')
        const restored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
          taskId: claim.target.task_id,
          headSha: activeTarget.head_sha,
          diffDigest: activeTarget.diff_digest,
          now,
          extraHandoffPatch: objectRecord(effectiveHandoff) ?? {},
        })
        assertManagedTicketStatusTransition(claim.task.status, 'PR_READY', 'ChecksPassed')
        const task = await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_READY',current_stage='land',last_error=NULL,
             handoff=$2::jsonb,updated_at=$1
           WHERE id=$3 AND status='CHECKING' AND control_generation=$4`,
          [
            now,
            JSON.stringify(restored.cleanedHandoff),
            claim.target.task_id,
            claim.task.control_generation,
          ],
        )
        if (task.rowCount !== 1) throw makeError('CONFLICT', 'ticket task 不在 CHECKING')
        await ticketEvent(c, claim.target.task_id, 'ManagedChecksPassed', {
          targetId: claim.target.id,
          attempt: claim.target.attempts,
          prNumber: claim.target.pr_number,
          headSha: claim.target.head_sha,
          evidenceDigest,
        })
        await enqueueManagedTicketWriteback(c, {
          ticketTaskId: claim.target.task_id,
          event: 'checks_passed',
          now,
          pullRequest: {
            number: claim.target.pr_number,
            url: claim.target.pr_url,
            headSha: claim.target.head_sha,
          },
        })
        return targetRow(updated)
      }),
    )
  } catch (cause) {
    return err(resultError(cause))
  }
}

export async function finalizeCheckFailed(
  claim: ManagedCheckClaim,
  observations: readonly ManagedCheckObservationDraft[],
  error: string,
  handoff: unknown,
  now: string,
  failureKind: ManagedCheckFailure = 'BLOCKED',
): Promise<Result<ManagedCheckTargetRecord>> {
  try {
    return ok(
      await asRole('keel_control', async (c) => {
        await lockLease(c, claim)
        await insertObservations(c, claim, observations)
        const updated = (
          await c.query<Record<string, unknown>>(
            `UPDATE managed_check_target
             SET status='FAILED',failure_kind=$7,
               last_observed_at=COALESCE($3::timestamptz,$4::timestamptz),last_error=$2,
               next_attempt_at=NULL,lease_token=NULL,lease_until=NULL,updated_at=$1
             WHERE id=$5 AND status='CHECKING' AND lease_token=$6
               AND lease_until > clock_timestamp()
             RETURNING *`,
            [
              now,
              error,
              observations[0]?.observedAt ?? null,
              now,
              claim.target.id,
              claim.target.lease_token,
              failureKind,
            ],
          )
        ).rows[0]
        if (updated === undefined) throw makeError('CONFLICT', 'check target lease 已过期')
        assertManagedTicketStatusTransition(claim.task.status, 'PR_CHECKS_FAILED', 'ChecksFailed')
        const task = await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_CHECKS_FAILED',last_error=$2,
             handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb,updated_at=$1
           WHERE id=$4 AND status='CHECKING' AND control_generation=$5`,
          [
            now,
            `CHECK_FAILED: ${error}`,
            JSON.stringify(handoff),
            claim.target.task_id,
            claim.task.control_generation,
          ],
        )
        if (task.rowCount !== 1) throw makeError('CONFLICT', 'ticket task 不在 CHECKING')
        await ticketEvent(c, claim.target.task_id, 'ManagedChecksFailed', {
          targetId: claim.target.id,
          attempt: claim.target.attempts,
          prNumber: claim.target.pr_number,
          headSha: claim.target.head_sha,
          error,
          failureKind,
        })
        return targetRow(updated)
      }),
    )
  } catch (cause) {
    return err(resultError(cause))
  }
}

export async function listCheckEvidence(options: {
  readonly taskId?: string
  readonly targetId?: string
}): Promise<readonly ManagedCheckEvidenceView[]> {
  return asRole('keel_control', (c) => listCheckEvidenceInTx(c, options))
}

export async function supersedeStaleCheckTargetsInTx(
  c: PoolClient,
  taskId: string,
  currentHeadSha: string,
  now: string,
  reason = 'PR_HEAD_DRIFT: 已有更新的提交检查目标，作废历史检查目标',
): Promise<number> {
  const res = await c.query(
    `UPDATE managed_check_target
     SET status='FAILED', failure_kind='PR_HEAD_DRIFT', last_error=$3,
         lease_token=NULL, lease_until=NULL, next_attempt_at=NULL, updated_at=$1
     WHERE task_id=$2 AND head_sha <> $4 AND status IN ('PENDING','CHECKING')`,
    [now, taskId, reason, currentHeadSha],
  )
  return res.rowCount ?? 0
}

export async function ticketHasBoundCheckTarget(
  taskId: string,
  client?: PoolClient,
): Promise<boolean> {
  const run = async (c: PoolClient) => {
    const found = await c.query('SELECT id FROM managed_check_target WHERE task_id=$1 LIMIT 1', [
      taskId,
    ])
    return found.rowCount === 1
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export async function listCheckEvidenceInTx(
  c: PoolClient,
  options: { readonly taskId?: string; readonly targetId?: string },
): Promise<readonly ManagedCheckEvidenceView[]> {
  const targets = await c.query<Record<string, unknown>>(
    `SELECT * FROM managed_check_target
       WHERE ($1::uuid IS NULL OR task_id=$1)
         AND ($2::uuid IS NULL OR id=$2)
       ORDER BY created_at DESC, id DESC`,
    [options.taskId ?? null, options.targetId ?? null],
  )
  const out: ManagedCheckEvidenceView[] = []
  for (const row of targets.rows) {
    const target = targetRow(row)
    const observations = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_check_observation
         WHERE target_id=$1
         ORDER BY attempt,check_name,source`,
      [target.id],
    )
    out.push({ target, observations: observations.rows.map(observationRow) })
  }
  return out
}

/** 终态任务收口时关闭遗留的 PENDING/CHECKING 检查目标，防止健康检查与队列长期误报（#686-26）。 */
export async function closeOpenCheckTargetsOnTerminalInTx(
  c: PoolClient,
  taskId: string,
  reason: string,
  now: string,
): Promise<readonly string[]> {
  const res = await c.query<{ id: string }>(
    `UPDATE managed_check_target
     SET status='FAILED',
         failure_kind='BLOCKED',
         last_error=$2,
         lease_token=NULL,
         lease_until=NULL,
         next_attempt_at=NULL,
         updated_at=$3
     WHERE task_id=$1
       AND status IN ('PENDING','CHECKING')
     RETURNING id`,
    [taskId, reason.slice(0, 2000), now],
  )
  return res.rows.map((row) => row.id)
}

/** 清理历史遗留在终态任务上的活跃（PENDING/CHECKING）检查目标（#686-26）。 */
export async function pruneTerminalOpenCheckTargets(options: {
  readonly dryRun?: boolean
  readonly now: string
}): Promise<{
  readonly dryRun: boolean
  readonly matched: number
  readonly closedIds: readonly string[]
}> {
  const dryRun = options.dryRun === true
  return asRole('keel_control', async (c) => {
    if (dryRun) {
      const rows = (
        await c.query<{ id: string }>(
          `SELECT ct.id
           FROM managed_check_target ct
           JOIN managed_ticket_task t ON t.id = ct.task_id
           WHERE ct.status IN ('PENDING','CHECKING')
             AND t.status IN ('DONE','MERGED','FAILED','CANCELLED')
           ORDER BY ct.created_at ASC`,
        )
      ).rows
      return { dryRun: true, matched: rows.length, closedIds: rows.map((r) => r.id) }
    }
    const updated = (
      await c.query<{ id: string }>(
        `UPDATE managed_check_target ct
         SET status='FAILED',
             failure_kind='BLOCKED',
             last_error='TASK_TERMINAL_PRUNED: task already in terminal status',
             lease_token=NULL,
             lease_until=NULL,
             next_attempt_at=NULL,
             updated_at=$1
         FROM managed_ticket_task t
         WHERE t.id = ct.task_id
           AND ct.status IN ('PENDING','CHECKING')
           AND t.status IN ('DONE','MERGED','FAILED','CANCELLED')
         RETURNING ct.id`,
        [options.now],
      )
    ).rows
    return { dryRun: false, matched: updated.length, closedIds: updated.map((r) => r.id) }
  })
}
