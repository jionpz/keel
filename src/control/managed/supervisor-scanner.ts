/**
 * 天问监督器候选扫描与调度模块（#393 / #373）。
 *
 * 职责边界：
 *   - 集中定义监督器公开类型与常量（供下层子模块与入口重导出共用，避免循环依赖）；
 *   - 提供单一 `sqlEpochTagExpr` SQL 片段，与全量扫描 SQL 下推共同维持单调/防抖不变量；
 *   - 管理游标有界翻页（`(updated_at, id) > cursor` + 环回）与跨仓×跨故障类别轮转防饥饿。
 */

import type { PoolClient } from 'pg'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner, ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import type { syncTicketBranchWithBase } from '../../fact/git-push.js'
import type { ReviewReworkConfig } from '../../shared/review-config.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import type { AdaptiveRescuePolicyConfig } from './adaptive-rescue-policy.js'
import {
  MAX_DETERMINISTIC_FACT_RECHECKS_PER_REQUEST,
  MAX_HUMAN_REEVALS_PER_REQUEST,
  MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
} from './escalation-policy.js'
import {
  DEFAULT_LIVENESS_THRESHOLDS,
  evaluateTicketLiveness,
  type LivenessAnomalyKind,
  type LivenessThresholds,
  LOCAL_VERIFICATION_PROGRESS_EVENT,
  MEANINGFUL_PROGRESS_EVENT_TYPES,
  PAUSE_LIFECYCLE_EVENT_TYPES,
  type TicketLivenessProjection,
} from './liveness-policy.js'
import { localVerificationWaitJoin } from './stage-progress-event.js'
import type { TianwenFailoverPolicy, TianwenFailureCategory } from './tianwen-failover-policy.js'
import { assessTicketResumeWorktree, type TicketResumeWorktreeAssessment } from './ticket-resume.js'
import { listManagedTicketStagesInTx, toIsoString } from './ticket-store.js'

export const MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT = 2
export const SUPERVISOR_ACTION_CATEGORY = 'supervisor_recovery'
export const SUPERVISOR_DECISION_KEY = 'supervisor.rescue'

export const DEFAULT_SUPERVISOR_PAGE_SIZE = 32
export const MAX_SUPERVISOR_PAGE_SIZE = 128

export interface SupervisorScanCursor {
  readonly updatedAt: string
  readonly taskId: string
}

export interface SupervisorScanStats {
  readonly pageSize: number
  readonly scannedRows: number
  readonly eligibleCandidates: number
  readonly wrappedAround: boolean
  readonly nextCursor: SupervisorScanCursor | null
}

export { sanitizeSupervisionText } from './task-diagnostic-snapshot.js'

export interface TianwenSupervisorDeps {
  readonly decide?: ManagedTicketDecisionRunner
  readonly actionDeps?: import('./action-gateway.js').ManagedActionGatewayDeps
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly issueGateway?: IssueGateway
  readonly reviewRework?: ReviewReworkConfig
  readonly allowedProfiles?: readonly string[]
  readonly runtimeVersion?: string
  readonly syncBranch?: typeof syncTicketBranchWithBase
  readonly livenessThresholds?: Partial<LivenessThresholds>
  readonly failoverPolicy?: Partial<TianwenFailoverPolicy>
  readonly adaptiveRescuePolicy?: Partial<AdaptiveRescuePolicyConfig>
  readonly enableLeaseRenewal?: boolean
  readonly now?: () => string
}

export interface TianwenSupervisorOptions {
  readonly taskId?: string
  readonly repoId?: string
  readonly pageSize?: number
  readonly cursor?: SupervisorScanCursor | null
}

export type SupervisorOutcomeKind =
  | 'deterministic_recovery'
  | 'rescued'
  | 'cooldown'
  | 'isolated'
  | 'escalated'
  | 'rejected'
  | 'budget_exhausted'

export interface SupervisorFailoverSummary {
  readonly selectedRoute?: string
  readonly switchedFrom?: readonly string[]
  readonly failureCategory?: TianwenFailureCategory
  readonly nextRetryAt?: string | null
  readonly isolatedReason?: string | null
  readonly attemptCount: number
  readonly costUsd: number
  readonly latencyMs: number
}

export interface TianwenSupervisorTickResult {
  readonly kind: SupervisorOutcomeKind
  readonly taskId?: string
  readonly workflowId?: string
  readonly requestId?: string
  readonly revision?: number
  readonly issueNumber?: number
  readonly action?: string
  readonly status: string
  readonly detail: string
  readonly scanStats?: SupervisorScanStats
  readonly failover?: SupervisorFailoverSummary
}

export interface CandidateTaskRow extends ManagedTicketTask {
  readonly lease_active: boolean
  readonly active_request_status: string | null
  readonly active_request_category: string | null
  readonly active_request_expires_at: unknown
  readonly active_request_created_at: unknown
  readonly has_uncertain_outbox: boolean
  readonly has_expired_executing_outbox: boolean
  readonly has_inflight_outbox: boolean
  readonly has_stale_outbox: boolean
  readonly latest_outbox_status: string | null
  readonly latest_outbox_action: string | null
  readonly latest_outbox_lease_until: unknown
  readonly latest_outbox_next_attempt_at: unknown
  readonly latest_outbox_updated_at: unknown
  readonly latest_outbox_created_at: unknown
  readonly latest_check_target_id: string | null
  readonly check_status: string | null
  readonly check_deadline_at: unknown
  readonly check_reobserve_deadline_at: unknown
  readonly check_lease_until: unknown
  readonly check_last_observed_at: unknown
  readonly check_updated_at: unknown
  readonly last_meaningful_progress_at: unknown
  readonly last_heartbeat_at: unknown
  readonly local_verification_deadline_at: unknown
  readonly has_manual_pause_event: boolean
  readonly reeval_epoch_tag: string
  readonly repo_autonomy_preset?: string
  readonly anomaly_bucket: string
  readonly cursor_updated_at: string
}

export interface SelectedAnomalyCandidate {
  readonly task: CandidateTaskRow
  readonly anomaly: Exclude<LivenessAnomalyKind, 'uncertain_action'>
  readonly liveness: TicketLivenessProjection
  readonly assessment: TicketResumeWorktreeAssessment | null
}

const supervisorScanCursors = new Map<string, SupervisorScanCursor>()
const lastServedFairness = new Map<string, { readonly repoId: string; readonly bucket: string }>()

export function resetSupervisorScanCursor(): void {
  supervisorScanCursors.clear()
  lastServedFairness.clear()
}

function scanBucketKey(options: TianwenSupervisorOptions): string {
  return `${options.repoId ?? '*'}:${options.taskId ?? '*'}`
}

export function recordLastServedFairness(
  options: TianwenSupervisorOptions,
  candidate: SelectedAnomalyCandidate,
): void {
  if (options.taskId === undefined) {
    lastServedFairness.set(scanBucketKey(options), {
      repoId: candidate.task.repo_id,
      bucket: candidate.task.anomaly_bucket,
    })
  }
}

/**
 * 构建 `reeval_epoch_tag` 的唯一 MD5 SQL 表达式，供全量扫描与局部回写复用（消除 D6 漂移）。
 * 调用方查询须提供别名为 `t`、`r`、`pol`、`pd`、`ct`、`rv`、`ps` 的表/子查询。
 */
export function sqlEpochTagExpr(runtimeCapabilityParam: string): string {
  return `md5(
    COALESCE(r.autonomy_preset, '') || '|' ||
    COALESCE(r.protected_paths::text, 'null') || '|' ||
    r.max_auto_merge_files::text || '|' ||
    r.elevated_review || '|' ||
    COALESCE(r.elevated_paths::text, 'null') || '|' ||
    COALESCE(r.elevated_review_profile, '') || '|' ||
    r.elevated_review_passes::text || '|' ||
    COALESCE(r.default_scope_paths::text, 'null') || '|' ||
    COALESCE(pol.policy_epoch, '') || '|' ||
    COALESCE(pd.decision_epoch, '') || '|' ||
    COALESCE(ct.id::text, '') || ':' || COALESCE(ct.status, '') || ':' || COALESCE(ct.head_sha, '') || ':' || COALESCE(ct.failure_kind, '') || '|' ||
    COALESCE(rv.rev_key, '') || '|' ||
    COALESCE((t.handoff->'elevated_review_unavailable')::text, '') || '|' ||
    COALESCE(t.handoff->'execute_checkpoint'->>'checkpoint_digest', '') || '|' ||
    COALESCE(${runtimeCapabilityParam}::text, '') || '|' ||
    COALESCE(ps.parallel_scopes, '')
  )`
}

export async function computeSqlEpochTagInTx(
  c: PoolClient,
  taskId: string,
  runtimeCapabilityTag = '',
): Promise<string | null> {
  const row = (
    await c.query<{ tag: string }>(
      `SELECT ${sqlEpochTagExpr('$2')} AS tag
       FROM managed_ticket_task t
       JOIN repo r ON r.id = t.repo_id
       LEFT JOIN LATERAL (
         SELECT string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS policy_epoch
         FROM managed_delegation_policy
         WHERE project_id = t.repo_id
       ) pol ON true
       LEFT JOIN LATERAL (
         SELECT string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS decision_epoch
         FROM managed_project_decision
         WHERE project_id = t.repo_id
       ) pd ON true
       LEFT JOIN LATERAL (
         SELECT id::text || ':' || status || ':' || COALESCE(output_commit, '') AS rev_key
         FROM managed_ticket_stage
         WHERE task_id = t.id AND stage = 'review'
         ORDER BY attempt DESC, started_at DESC
         LIMIT 1
       ) rv ON true
       LEFT JOIN LATERAL (
         SELECT string_agg(
           o.id::text || ':' || COALESCE(n.scope_paths::text, ''),
           ';' ORDER BY o.id
         ) AS parallel_scopes
         FROM managed_ticket_task o
         LEFT JOIN managed_workflow_node n ON n.ticket_task_id = o.id
         WHERE o.repo_id = t.repo_id
           AND o.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
           AND (n.id IS NULL OR n.status NOT IN ('ARCHIVED', 'CANCELLED'))
       ) ps ON true
       LEFT JOIN LATERAL (
         SELECT id, status, head_sha, failure_kind
         FROM managed_check_target
         WHERE task_id = t.id
         ORDER BY updated_at DESC
         LIMIT 1
       ) ct ON true
       WHERE t.id = $1`,
      [taskId, runtimeCapabilityTag],
    )
  ).rows[0]
  return row?.tag ?? null
}

// 扫描与锁内复查共用持久记录的事实；不使用 worker 随事件上报的时钟。
const lastMeaningfulProgressSql = `GREATEST(
          t.created_at,
          st.last_stage_at,
          ev.last_meaningful_event_at,
          ct.last_evidence_at,
          ob.last_succeeded_at
        )`
const lastSucceededActionSql = `MAX(o.updated_at) FILTER (WHERE o.status = 'SUCCEEDED')`
const hasUncertainOutboxSql = `bool_or(o.status = 'UNCERTAIN')`

function hasExpiredExecutingOutboxSql(now: '$2::timestamptz' | 'p.ref_now'): string {
  return `bool_or(o.status = 'EXECUTING' AND o.lease_until <= ${now})`
}
const latestCheckTargetJoin = `LEFT JOIN LATERAL (
        SELECT id, status, head_sha, failure_kind, deadline_at, active_deadline_at, reobserve_deadline_at, lease_until, last_observed_at, MAX(last_observed_at) OVER () AS last_evidence_at, updated_at
        FROM managed_check_target
        WHERE task_id = t.id
        ORDER BY updated_at DESC
        LIMIT 1
      ) ct ON true`
const latestStageProgressJoin = `LEFT JOIN LATERAL (
        SELECT MAX(COALESCE(ended_at, started_at)) AS last_stage_at
        FROM managed_ticket_stage
        WHERE task_id = t.id
      ) st ON true`

function progressEventJoin(eventTypes: string): string {
  return `LEFT JOIN LATERAL (
        SELECT
          MAX(occurred_at) FILTER (
            WHERE type = ANY(${eventTypes}::text[])
               OR (type = '${LOCAL_VERIFICATION_PROGRESS_EVENT}' AND payload->>'phase'='finished'
                   AND jsonb_typeof(payload->'exitCode')='number')
               OR (type = 'ManagedTicketProgress'
                   AND LOWER(BTRIM(COALESCE(payload->>'kind', ''))) NOT IN ('heartbeat', 'ping', 'keepalive', 'lease_renewed', 'spawn', 'model_stream_meta'))
          ) AS last_meaningful_event_at,
          MAX(occurred_at) FILTER (WHERE type = 'ManagedTicketProgress') AS last_heartbeat_at
        FROM managed_ticket_event
        WHERE task_id = t.id
      ) ev ON true`
}

// 控制台使用扫描器的同一组事实（同一数据库时钟），而不另起前端阈值。
export const runningConsoleEvidenceJoin = `LEFT JOIN LATERAL (
  SELECT ${lastMeaningfulProgressSql} AS last_progress, ev.last_heartbeat_at AS last_heartbeat,
         lv.deadline AS local_verification_deadline_at,
         (COALESCE(ob.has_uncertain,false) OR COALESCE(ob.has_expired,false)) AS outbox_preempts
  FROM (VALUES (1)) one(x)
  LEFT JOIN LATERAL (
    SELECT ${lastSucceededActionSql} AS last_succeeded_at, ${hasUncertainOutboxSql} AS has_uncertain,
           bool_or(o.status='EXECUTING' AND o.lease_until<=now()) AS has_expired
    FROM managed_action_intent i JOIN managed_action_outbox o ON o.action_intent_id=i.id WHERE i.task_id=t.id
  ) ob ON true
  ${latestStageProgressJoin}
  ${latestCheckTargetJoin}
  ${localVerificationWaitJoin}
  ${progressEventJoin(`ARRAY[${MEANINGFUL_PROGRESS_EVENT_TYPES.map((type) => `'${type}'`).join(',')}]`)}
  WHERE t.status='RUNNING'
) ls ON true`

function runningProgressDueSql(
  progress: string,
  now: string,
  delay: '$3' | '$4',
  localDeadline: string,
): string {
  return `(${progress} <= ${now} - (${delay}::double precision * interval '1 millisecond')
           AND (${localDeadline} IS NULL OR ${localDeadline} <= ${now}))`
}

export async function readHeartbeatStallForFenceInTx(
  c: PoolClient,
  taskId: string,
  now: string,
  runningNoProgressMs: number,
) {
  const row = (
    await c.query<{ last_meaningful_progress_at: unknown; last_heartbeat_at: unknown }>(
      `SELECT ${lastMeaningfulProgressSql} AS last_meaningful_progress_at, ev.last_heartbeat_at
       FROM managed_ticket_task t
       LEFT JOIN LATERAL (
         SELECT
           ${lastSucceededActionSql} AS last_succeeded_at,
           ${hasUncertainOutboxSql} AS has_uncertain_outbox,
           ${hasExpiredExecutingOutboxSql('$2::timestamptz')} AS has_expired_executing_outbox
         FROM managed_action_intent i
         JOIN managed_action_outbox o ON o.action_intent_id = i.id
         WHERE i.task_id = t.id
       ) ob ON true
       ${latestCheckTargetJoin}
       ${latestStageProgressJoin}
       ${localVerificationWaitJoin}
       ${progressEventJoin('$4')}
       WHERE t.id=$1 AND t.status='RUNNING' AND t.lease_token IS NOT NULL
         AND t.lease_until > $2::timestamptz
         AND NOT COALESCE(ob.has_uncertain_outbox, false)
         AND NOT COALESCE(ob.has_expired_executing_outbox, false)
         AND ${runningProgressDueSql(lastMeaningfulProgressSql, '$2::timestamptz', '$3', 'lv.deadline')}`,
      [taskId, now, runningNoProgressMs, [...MEANINGFUL_PROGRESS_EVENT_TYPES]],
    )
  ).rows[0]
  return row === undefined
    ? null
    : {
        lastMeaningfulProgressAt: toIsoString(row.last_meaningful_progress_at),
        lastHeartbeatAt: toIsoString(row.last_heartbeat_at),
      }
}

export async function selectAnomalyCandidates(
  c: PoolClient,
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions,
): Promise<{
  readonly candidates: readonly SelectedAnomalyCandidate[]
  readonly scanStats: SupervisorScanStats
}> {
  const thresholds: LivenessThresholds = {
    ...DEFAULT_LIVENESS_THRESHOLDS,
    ...(deps.livenessThresholds ?? {}),
  }
  const pageSize = Math.min(
    MAX_SUPERVISOR_PAGE_SIZE,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_SUPERVISOR_PAGE_SIZE)),
  )
  const key = scanBucketKey(options)
  const useManagedCursor = options.taskId === undefined && options.cursor === undefined
  const activeCursor =
    options.taskId !== undefined
      ? null
      : options.cursor !== undefined
        ? options.cursor
        : (supervisorScanCursors.get(key) ?? null)
  const explicitNow = deps.now === undefined ? null : deps.now()
  const refNowIso = explicitNow ?? new Date().toISOString()
  const lastServed = options.taskId === undefined ? (lastServedFairness.get(key) ?? null) : null
  const gitCap = await probeGitMergeProofCapability()
  const runtimeCapabilityTag = `${deps.runtimeVersion ?? readRuntimeVersion()}:${gitCap.fingerprint}`

  const ctePrefix = `
    WITH params AS (
      SELECT COALESCE($3::timestamptz, clock_timestamp()) AS ref_now
    ),
    repo_pol AS (
      SELECT
        project_id AS repo_id,
        MAX(created_at) FILTER (WHERE revoked_at IS NULL AND superseded_by IS NULL) AS latest_active_policy_at,
        string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS policy_epoch
      FROM managed_delegation_policy
      WHERE ($2::uuid IS NULL OR project_id = $2)
      GROUP BY project_id
    ),
    repo_pd AS (
      SELECT
        project_id AS repo_id,
        MAX(created_at) FILTER (WHERE revoked_at IS NULL AND superseded_by IS NULL) AS latest_active_decision_at,
        string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS decision_epoch
      FROM managed_project_decision
      WHERE ($2::uuid IS NULL OR project_id = $2)
      GROUP BY project_id
    ),
    repo_ps AS (
      SELECT
        o.repo_id,
        string_agg(
          o.id::text || ':' || COALESCE(n.scope_paths::text, ''),
          ';' ORDER BY o.id
        ) AS parallel_scopes
      FROM managed_ticket_task o
      LEFT JOIN managed_workflow_node n ON n.ticket_task_id = o.id
      WHERE o.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
        AND (n.id IS NULL OR n.status NOT IN ('ARCHIVED', 'CANCELLED'))
        AND ($2::uuid IS NULL OR o.repo_id = $2)
      GROUP BY o.repo_id
    ),
    base AS (
      SELECT
        t.*,
        (t.lease_token IS NOT NULL AND t.lease_until > p.ref_now) AS lease_active,
        d.status AS active_request_status,
        d.action_category AS active_request_category,
        d.constraints AS active_request_constraints,
        d.expires_at AS active_request_expires_at,
        d.created_at AS active_request_created_at,
        COALESCE(ob.has_uncertain_outbox, false) AS has_uncertain_outbox,
        COALESCE(ob.has_expired_executing_outbox, false) AS has_expired_executing_outbox,
        COALESCE(ob.has_inflight_outbox, false) AS has_inflight_outbox,
        COALESCE(ob.has_stale_outbox, false) AS has_stale_outbox,
        ob.latest_status AS latest_outbox_status,
        ob.latest_action AS latest_outbox_action,
        ob.latest_lease_until AS latest_outbox_lease_until,
        ob.latest_next_attempt_at AS latest_outbox_next_attempt_at,
        ob.latest_updated_at AS latest_outbox_updated_at,
        ob.latest_created_at AS latest_outbox_created_at,
        ct.id AS latest_check_target_id,
        ct.status AS check_status,
        ct.deadline_at AS check_deadline_at,
        COALESCE(ct.reobserve_deadline_at, ct.active_deadline_at) AS check_reobserve_deadline_at,
        ct.lease_until AS check_lease_until,
        ct.last_observed_at AS check_last_observed_at,
        ct.updated_at AS check_updated_at,
        ${lastMeaningfulProgressSql} AS last_meaningful_progress_at,
        ev.last_heartbeat_at,
        lv.deadline AS local_verification_deadline_at,
        COALESCE(lp.is_manual_pause, false) AS has_manual_pause_event,
        COALESCE(dres.has_human_confirmed, false) AS has_human_confirmed,
        ep.reeval_epoch_tag AS reeval_epoch_tag,
        pol.latest_active_policy_at,
        pd.latest_active_decision_at,
        r.autonomy_preset AS repo_autonomy_preset,
        r.max_auto_merge_files AS repo_max_auto_merge_files,
        r.elevated_review AS repo_elevated_review,
        to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
        p.ref_now
      FROM managed_ticket_task t
      CROSS JOIN params p
      JOIN repo r ON r.id = t.repo_id
      LEFT JOIN managed_decision_request d
        ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision
      LEFT JOIN LATERAL (
        SELECT EXISTS(
          SELECT 1 FROM managed_decision_resolution dr
          WHERE dr.request_id = d.id AND dr.disposition = 'human_confirmed'
        ) AS has_human_confirmed
      ) dres ON d.id IS NOT NULL
      LEFT JOIN repo_pol pol ON pol.repo_id = t.repo_id
      LEFT JOIN repo_pd pd ON pd.repo_id = t.repo_id
      LEFT JOIN LATERAL (
        SELECT id::text || ':' || status || ':' || COALESCE(output_commit, '') AS rev_key
        FROM managed_ticket_stage
        WHERE task_id = t.id AND stage = 'review'
        ORDER BY attempt DESC, started_at DESC
        LIMIT 1
      ) rv ON true
      LEFT JOIN repo_ps ps ON ps.repo_id = t.repo_id
      LEFT JOIN LATERAL (
        SELECT
          ${hasUncertainOutboxSql} AS has_uncertain_outbox,
          ${hasExpiredExecutingOutboxSql('p.ref_now')} AS has_expired_executing_outbox,
          bool_or(
            o.status IN ('PENDING', 'LEASED')
            OR (o.status = 'EXECUTING' AND o.lease_until > p.ref_now)
          ) AS has_inflight_outbox,
          bool_or(
            (o.status = 'LEASED' AND o.lease_until <= p.ref_now - ($5::double precision * interval '1 millisecond'))
            OR (o.status = 'PENDING' AND COALESCE(o.next_attempt_at, o.created_at, o.updated_at) <= p.ref_now - ($6::double precision * interval '1 millisecond'))
          ) AS has_stale_outbox,
          ${lastSucceededActionSql} AS last_succeeded_at,
          (ARRAY_AGG(o.status ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_status,
          (ARRAY_AGG(i.action ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_action,
          (ARRAY_AGG(o.lease_until ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_lease_until,
          (ARRAY_AGG(o.next_attempt_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_next_attempt_at,
          (ARRAY_AGG(o.updated_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_updated_at,
          (ARRAY_AGG(o.created_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_created_at
        FROM managed_action_intent i
        JOIN managed_action_outbox o ON o.action_intent_id = i.id
        WHERE i.task_id = t.id
      ) ob ON true
      ${latestCheckTargetJoin}
      ${latestStageProgressJoin}
      ${localVerificationWaitJoin}
      ${progressEventJoin('$12')}
      LEFT JOIN LATERAL (
        SELECT (e.type = 'ManagedTicketPaused' AND (e.payload IS NULL OR NOT (e.payload ? 'code') OR COALESCE(e.payload->>'code', '') = '')) AS is_manual_pause
        FROM managed_ticket_event e
        WHERE t.status = 'PAUSED'
          AND e.task_id = t.id
          AND e.type = ANY($14::text[])
        ORDER BY e.seq DESC
        LIMIT 1
      ) lp ON true
      CROSS JOIN LATERAL (
        SELECT ${sqlEpochTagExpr('$13')} AS reeval_epoch_tag
      ) ep
      WHERE t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
        AND ($1::uuid IS NULL OR t.id = $1)
        AND ($2::uuid IS NULL OR t.repo_id = $2)
        AND NOT (COALESCE(t.last_error, '') LIKE 'SCOPE_FOLLOWUP_WORKFLOW:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'REPLAN_CHILD_WORKFLOW:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'OWNER_BUDGET_EXHAUSTED:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'DEPENDENCY_WAIT:%')
        AND NOT (
          t.status = 'PAUSED'
          AND COALESCE(t.last_error, '') LIKE 'ADAPTIVE_RESCUE_COOLDOWN:%'
          AND NULLIF(t.handoff->'supervision'->'adaptive_cooldown'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'adaptive_cooldown'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          COALESCE(t.last_error, '') LIKE 'PAUSED:%'
          OR COALESCE(t.last_error, '') LIKE 'PAUSED_BY_USER%'
          OR COALESCE(t.last_error, '') LIKE 'MANUALLY_PAUSED%'
        )
        AND NOT (t.status = 'PAUSED' AND COALESCE(lp.is_manual_pause, false))
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'failover'->>'isolated_at', '') IS NOT NULL
          AND (
            NULLIF(t.handoff->'supervision'->'failover'->>'isolated_sql_epoch_tag', '') IS NULL
            OR (t.handoff->'supervision'->'failover'->>'isolated_sql_epoch_tag') = ep.reeval_epoch_tag
          )
        )
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'failover'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'failover'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'non_business_exit'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'non_business_exit'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'technical_rejection'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'technical_rejection'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          t.status = 'PAUSED'
          AND COALESCE(t.last_error, '') LIKE 'MERGE_FACTS_UNAVAILABLE:%'
          AND NULLIF(t.handoff->'supervision'->'non_business_exit'->>'blocked_sql_epoch_tag', '') IS NOT NULL
          AND (t.handoff->'supervision'->'non_business_exit'->>'blocked_sql_epoch_tag') = ep.reeval_epoch_tag
        )
        AND NOT (
          t.status = 'PAUSED'
          AND COALESCE(t.last_error, '') LIKE 'PR_READY_STALLED:%'
          AND NULLIF(t.handoff->'pr_ready_stalled'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'pr_ready_stalled'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          t.status = 'PAUSED'
          AND (
            COALESCE(t.last_error, '') LIKE 'MERGE_SYNC_OSCILLATION:%'
            OR COALESCE(t.last_error, '') LIKE 'MERGE_SYNC_LIMIT:%'
          )
          AND NULLIF(t.handoff->'merge_sync_recovery'->>'next_check_at', '') IS NOT NULL
          AND (t.handoff->'merge_sync_recovery'->>'next_check_at')::timestamptz > p.ref_now
        )
    ),
    classified AS (
      SELECT *,
        CASE
          -- 已发送/未知动作由 Outbox 处理；仅 PR_READY_STALLED 且旧 UNCERTAIN merge_pr 已超 60s 宽限期时放行至只读对账恢复（#686-10）。
          WHEN has_expired_executing_outbox THEN NULL
          WHEN has_uncertain_outbox AND NOT (
            status = 'PAUSED'
            AND COALESCE(last_error, '') LIKE 'PR_READY_STALLED:%'
            AND latest_outbox_action = 'merge_pr'
            AND latest_outbox_status = 'UNCERTAIN'
            AND latest_outbox_updated_at <= ref_now - interval '60 seconds'
          ) THEN NULL
          WHEN status = 'PR_CHECKS_FAILED'
            AND NOT (
              pending_decision_id IS NOT NULL
              AND active_request_status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
              AND (active_request_expires_at IS NULL OR active_request_expires_at > ref_now)
            ) THEN 'pr_checks_failed'
          WHEN status = 'WAITING_HUMAN' AND (
            pending_decision_id IS NULL
            OR active_request_status IS NULL
            OR active_request_status NOT IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
            OR (active_request_expires_at IS NOT NULL AND active_request_expires_at <= ref_now)
            OR (
              active_request_status = 'PROCESSING'
              AND active_request_category = 'supervisor_recovery'
              AND NOT lease_active
              AND (
                (lease_until IS NOT NULL AND lease_until <= ref_now)
                OR (
                  lease_until IS NULL
                  AND updated_at <= ref_now - ($10::double precision * interval '1 millisecond')
                )
              )
            )
          ) THEN 'expired_or_orphaned_decision'
          WHEN status = 'WAITING_HUMAN'
            AND active_request_status = 'WAITING_HUMAN'
            AND NOT has_human_confirmed
            AND (active_request_expires_at IS NULL OR active_request_expires_at > ref_now)
            AND (
              (handoff->'supervision'->'human_reeval'->>'request_id') IS DISTINCT FROM pending_decision_id::text
              OR COALESCE((handoff->'supervision'->'human_reeval'->>'reeval_count')::int, 0) < $15::int
              OR (
                (handoff->'supervision'->'human_reeval'->>'sql_epoch_tag') IS DISTINCT FROM reeval_epoch_tag
                AND (
                  (latest_active_policy_at IS NOT NULL AND latest_active_policy_at >= active_request_created_at)
                  OR (latest_active_decision_at IS NOT NULL AND latest_active_decision_at >= active_request_created_at)
                  OR COALESCE(active_request_constraints, '[]'::jsonb) @> '["scope_expansion:parallel_write_conflict"]'::jsonb
                  OR COALESCE(last_error, '') LIKE 'SCOPE_VIOLATION:%'
                  OR (
                    (repo_autonomy_preset = 'high_autonomy' OR COALESCE((handoff->'supervision'->'human_reeval'->>'deterministic_recheck_count')::int, 0) < $16::int)
                    AND (
                      NULLIF(handoff->'supervision'->'human_reeval'->>'last_deterministic_recheck_at', '') IS NULL
                      OR (handoff->'supervision'->'human_reeval'->>'last_deterministic_recheck_at')::timestamptz <= ref_now - ($17::double precision * interval '1 millisecond')
                    )
                  )
                )
              )
            )
            AND (
              (
                NULLIF(handoff->'supervision'->'human_reeval'->>'recheck_after', '') IS NOT NULL
                AND (handoff->'supervision'->'human_reeval'->>'recheck_after')::timestamptz <= ref_now
              )
              OR (
                (handoff->'supervision'->'human_reeval'->>'request_id') IS DISTINCT FROM pending_decision_id::text
                AND (
                  repo_autonomy_preset = 'high_autonomy'
                  OR (latest_active_policy_at IS NOT NULL AND latest_active_policy_at >= active_request_created_at)
                  OR (latest_active_decision_at IS NOT NULL AND latest_active_decision_at >= active_request_created_at)
                  OR COALESCE(active_request_constraints, '[]'::jsonb) @> '["scope_expansion:parallel_write_conflict"]'::jsonb
                  OR COALESCE(last_error, '') LIKE 'SCOPE_VIOLATION:%'
                  OR (
                    active_request_category IN ('merge_pr.redline', 'merge_pr.elevated_review')
                    AND (repo_max_auto_merge_files = 0 OR repo_elevated_review = 'on')
                  )
                )
              )
              OR (
                (handoff->'supervision'->'human_reeval'->>'request_id') = pending_decision_id::text
                AND (handoff->'supervision'->'human_reeval'->>'sql_epoch_tag') IS DISTINCT FROM reeval_epoch_tag
              )
            ) THEN 'waiting_human_reeval'
          WHEN $18::boolean
            AND status = 'WAITING_HUMAN'
            AND active_request_status = 'WAITING_HUMAN'
            AND NOT lease_active
            AND latest_check_target_id IS NOT NULL
            AND (
              NULLIF(handoff->'live_pr_observation'->>'observed_at', '') IS NULL
              OR (handoff->'live_pr_observation'->>'observed_at')::timestamptz <= ref_now - ($17::double precision * interval '1 millisecond')
            ) THEN 'waiting_human_pr_sync'
          WHEN status = 'RUNNING' AND (
            NOT lease_active
            OR ${runningProgressDueSql('last_meaningful_progress_at', 'ref_now', '$4', 'local_verification_deadline_at')}
          ) THEN 'running_stall'
          WHEN status IN ('WAITING_GATEWAY', 'MERGING') AND (
            has_stale_outbox
            OR (
              NOT has_inflight_outbox
              AND updated_at <= ref_now - ($7::double precision * interval '1 millisecond')
            )
          ) THEN 'gateway_or_merge_stall'
          WHEN status IN ('PR_OPENED', 'CHECKING') AND (
            (latest_check_target_id IS NULL AND updated_at <= ref_now - ($8::double precision * interval '1 millisecond'))
            OR check_status = 'FAILED'
            OR (check_status = 'READY' AND COALESCE(check_updated_at, updated_at) <= ref_now - ($8::double precision * interval '1 millisecond'))
            OR (
              check_status IN ('PENDING', 'CHECKING')
              AND COALESCE(check_reobserve_deadline_at, check_deadline_at) IS NOT NULL
              AND (check_lease_until IS NULL OR check_lease_until <= ref_now)
              AND COALESCE(check_reobserve_deadline_at, check_deadline_at) <= ref_now - ($9::double precision * interval '1 millisecond')
            )
          ) THEN 'check_stall'
          WHEN status = 'PR_READY'
            AND completion_target = 'merged'
            AND pending_decision_id IS NULL
            AND NOT has_inflight_outbox
            AND updated_at <= ref_now - ($11::double precision * interval '1 millisecond') THEN 'pr_ready_stall'
          WHEN status = 'READY'
            AND COALESCE(
              handoff ? 'repeated_failure'
              AND (handoff->'repeated_failure'->>'detected_at_generation') ~ '^[0-9]+$'
              AND (handoff->'repeated_failure'->>'detected_at_generation')::int = control_generation,
              false
            )
            AND NOT (
              pending_decision_id IS NOT NULL
              AND active_request_status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
              AND (active_request_expires_at IS NULL OR active_request_expires_at > ref_now)
            ) THEN 'ready_repeated_failure'
          WHEN status = 'READY' AND attempts >= max_attempts THEN 'ready_budget_exhausted'
          WHEN status = 'PAUSED' AND (
            pending_decision_id IS NULL
            OR active_request_status IS NULL
            OR active_request_status NOT IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
            OR (active_request_expires_at IS NOT NULL AND active_request_expires_at <= ref_now)
          ) THEN 'paused_anomaly'
          ELSE NULL
        END AS anomaly_bucket
      FROM base
    ),
    anomalies AS (
      SELECT * FROM classified WHERE anomaly_bucket IS NOT NULL
    )
  `

  const baseParams: unknown[] = [
    options.taskId ?? null,
    options.repoId ?? null,
    explicitNow,
    thresholds.runningNoProgressMs,
    thresholds.outboxLeasedGraceMs,
    thresholds.outboxPendingStaleMs,
    thresholds.gatewayMissingOutboxGraceMs,
    thresholds.checkMissingTargetGraceMs,
    thresholds.checkStaleGraceMs,
    thresholds.decisionProcessingGraceMs,
    thresholds.prReadyMergeGraceMs,
    [...MEANINGFUL_PROGRESS_EVENT_TYPES],
    runtimeCapabilityTag,
    [...PAUSE_LIFECYCLE_EVENT_TYPES],
    MAX_HUMAN_REEVALS_PER_REQUEST,
    MAX_DETERMINISTIC_FACT_RECHECKS_PER_REQUEST,
    MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
    deps.pullRequestStates?.getPullRequest !== undefined,
  ]

  // 1. 跨仓库 × 跨故障类别公平探测（受 pageSize/4 上限约束，按上轮服务对象轮转）
  const probeLimit =
    options.taskId === undefined && pageSize >= 4 ? Math.min(8, Math.floor(pageSize / 4)) : 0
  const probeRows: CandidateTaskRow[] =
    probeLimit > 0
      ? (
          await c.query<CandidateTaskRow>(
            `${ctePrefix},
             fair_heads AS (
               SELECT DISTINCT ON (repo_id, anomaly_bucket) *
               FROM anomalies
               ORDER BY repo_id, anomaly_bucket, updated_at ASC, id ASC
             )
             SELECT * FROM fair_heads
             ORDER BY
               CASE WHEN $19::uuid IS NOT NULL AND repo_id = $19 THEN 1 ELSE 0 END ASC,
               CASE WHEN $20::text IS NOT NULL AND anomaly_bucket = $20 THEN 1 ELSE 0 END ASC,
               updated_at ASC, id ASC
             LIMIT $21`,
            [...baseParams, lastServed?.repoId ?? null, lastServed?.bucket ?? null, probeLimit],
          )
        ).rows
      : []

  // 2. 游标推进的顺序有界扫描（确保在 ceil(N / seqLimit) 轮内覆盖全部异常）
  const seqLimit = Math.max(1, pageSize - probeRows.length)
  const seqRows = (
    await c.query<CandidateTaskRow>(
      `${ctePrefix}
       SELECT * FROM anomalies
       WHERE ($19::timestamptz IS NULL OR (updated_at, id) > ($19::timestamptz, $20::uuid))
       ORDER BY updated_at ASC, id ASC
       LIMIT $21`,
      [...baseParams, activeCursor?.updatedAt ?? null, activeCursor?.taskId ?? null, seqLimit],
    )
  ).rows

  let wrappedAround = false
  let wrapRows: CandidateTaskRow[] = []
  if (activeCursor !== null && seqRows.length < seqLimit) {
    wrappedAround = true
    const remaining = seqLimit - seqRows.length
    if (remaining > 0) {
      wrapRows = (
        await c.query<CandidateTaskRow>(
          `${ctePrefix}
           SELECT * FROM anomalies
           WHERE (updated_at, id) <= ($19::timestamptz, $20::uuid)
           ORDER BY updated_at ASC, id ASC
           LIMIT $21`,
          [...baseParams, activeCursor.updatedAt, activeCursor.taskId, remaining],
        )
      ).rows
    }
  } else if (activeCursor === null && seqRows.length < seqLimit) {
    wrappedAround = true
  }

  let nextCursor: SupervisorScanCursor | null = null
  if (activeCursor === null) {
    if (seqRows.length === seqLimit && seqRows.length > 0) {
      const tail = seqRows[seqRows.length - 1]
      if (tail !== undefined) {
        nextCursor = {
          updatedAt: tail.cursor_updated_at,
          taskId: tail.id,
        }
      }
    }
  } else if (wrappedAround) {
    if (wrapRows.length > 0 && seqRows.length + wrapRows.length >= seqLimit) {
      const tail = wrapRows[wrapRows.length - 1]
      if (tail !== undefined) {
        nextCursor = {
          updatedAt: tail.cursor_updated_at,
          taskId: tail.id,
        }
      }
    }
  } else if (seqRows.length > 0) {
    const tail = seqRows[seqRows.length - 1]
    if (tail !== undefined) {
      nextCursor = {
        updatedAt: tail.cursor_updated_at,
        taskId: tail.id,
      }
    }
  }

  if (useManagedCursor) {
    if (nextCursor !== null) {
      supervisorScanCursors.set(key, nextCursor)
    } else {
      supervisorScanCursors.delete(key)
    }
  }

  const seenIds = new Set<string>()
  const combinedRows: CandidateTaskRow[] = []
  for (const row of [...probeRows, ...seqRows, ...wrapRows]) {
    if (seenIds.has(row.id)) continue
    seenIds.add(row.id)
    combinedRows.push(row)
    if (combinedRows.length >= pageSize) break
  }

  const candidates: SelectedAnomalyCandidate[] = []
  for (const row of combinedRows) {
    let assessment: TicketResumeWorktreeAssessment | null = null
    let worktreeAnomalyKind: 'adoptable_commit' | 'drifted' | 'missing_worktree' | null = null
    let recentFailedStageCount = 0

    if (row.status === 'PAUSED' || row.anomaly_bucket === 'ready_repeated_failure') {
      assessment = await assessTicketResumeWorktree(c, row)
      if (
        row.status === 'PAUSED' &&
        (assessment.kind === 'adoptable_commit' ||
          assessment.kind === 'drifted' ||
          assessment.kind === 'missing_worktree')
      ) {
        worktreeAnomalyKind = assessment.kind
      }
      const stages = await listManagedTicketStagesInTx(c, row.id)
      recentFailedStageCount = stages.slice(-2).filter((s) => s.status === 'FAILED').length
    }

    const liveness = evaluateTicketLiveness(
      {
        status: row.status,
        currentStage: row.current_stage,
        completionTarget: row.completion_target,
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        leaseToken: row.lease_token,
        leaseUntil: toIsoString(row.lease_until),
        pendingDecisionId: row.pending_decision_id,
        lastError: row.last_error,
        handoff: row.handoff,
        createdAt: toIsoString(row.created_at) ?? refNowIso,
        updatedAt: toIsoString(row.updated_at) ?? refNowIso,
        activeDecisionStatus: row.active_request_status,
        activeDecisionCategory: row.active_request_category,
        activeDecisionExpiresAt: toIsoString(row.active_request_expires_at),
        activeDecisionCreatedAt: toIsoString(row.active_request_created_at),
        hasUncertainOutbox: row.has_uncertain_outbox,
        hasExpiredExecutingOutbox: row.has_expired_executing_outbox,
        hasInflightOutbox: row.has_inflight_outbox,
        latestOutboxStatus: row.latest_outbox_status,
        latestOutboxAction: row.latest_outbox_action,
        latestOutboxLeaseUntil: toIsoString(row.latest_outbox_lease_until),
        latestOutboxNextAttemptAt: toIsoString(row.latest_outbox_next_attempt_at),
        latestOutboxUpdatedAt: toIsoString(row.latest_outbox_updated_at),
        latestOutboxCreatedAt: toIsoString(row.latest_outbox_created_at),
        latestCheckTargetId: row.latest_check_target_id,
        latestCheckStatus: row.check_status,
        latestCheckDeadlineAt: toIsoString(row.check_deadline_at),
        latestCheckReobserveDeadlineAt: toIsoString(row.check_reobserve_deadline_at),
        latestCheckLeaseUntil: toIsoString(row.check_lease_until),
        latestCheckUpdatedAt: toIsoString(row.check_updated_at),
        lastMeaningfulProgressAt: toIsoString(row.last_meaningful_progress_at),
        lastHeartbeatAt: toIsoString(row.last_heartbeat_at),
        localVerificationDeadlineAt: toIsoString(row.local_verification_deadline_at),
        hasManualPauseEvent: row.has_manual_pause_event,
        worktreeAnomalyKind,
        recentFailedStageCount,
        controlGeneration: Number(row.control_generation),
        waitingHumanReevalEligible:
          row.anomaly_bucket === 'waiting_human_reeval' ||
          row.anomaly_bucket === 'waiting_human_pr_sync',
      },
      refNowIso,
      thresholds,
    )

    if (liveness.anomaly !== null && liveness.anomaly !== 'uncertain_action') {
      candidates.push({
        task: row,
        anomaly: liveness.anomaly,
        liveness,
        assessment,
      })
    }
  }

  return {
    candidates,
    scanStats: {
      pageSize,
      scannedRows: combinedRows.length,
      eligibleCandidates: candidates.length,
      wrappedAround,
      nextCursor,
    },
  }
}
