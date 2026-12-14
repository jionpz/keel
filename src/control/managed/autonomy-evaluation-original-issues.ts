/**
 * 按到期原始 Issue 统计按期交付率与无人按期交付率（#513 / #496）。
 *
 * 设计约束：
 *   - **唯一原单去重键**：统一按 `(github_host, repo_identity, issue_ref)` 去重；
 *     跨主机同号单列，同主机同仓库的重复事件、重规划、红区重构或重驱绝不制造新分母。
 *   - **接单冻结快照**：首次接单的 `stamped_at`、接单授权资格、原始完成目标与原始到期期限
 *     一旦写入即冻结；后续创建子工作流/子票、人工介入或逾期补交绝不推迟到期分母或篡改历史 `--until` 快照。
 *   - **#494 义务与根验证硬门禁**：子票全绿但原始 Issue 存在未覆盖/陈旧 `#510` 需求义务或 `#511` 根验证失败时，
 *     原单必须判定为未交付。
 *   - **未知不填零**：未知成本与缺失证据显式保留 `null` 与 `unknown_*` 计数，绝不伪装成 0。
 */

import type { ManagedWorkflowEvidence } from '../../contracts/managed.js'
import { normalizeRemoteUrl } from '../../fact/remote-url.js'
import {
  asIso,
  asNum,
  asObject,
  asString,
  type DataProvenance,
  detectTaskProvenance,
  type EvidenceAuditStatus,
  evaluateTaskMaturity,
  type HumanInterventionRecord,
  type IntakeAutonomyCohortSnapshot,
  type IntakeCohortLike,
  type TaskEvaluationCategory,
} from './autonomy-evaluation-audit.js'
import {
  type ManagedWorkflowObligationLedgerSnapshot,
  projectObligationCoverage,
} from './requirement-obligations.js'

export type OriginalIssueQueryRunner = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

export type OriginalIssueCompletionTarget = IntakeAutonomyCohortSnapshot['completion_target']

export interface CanonicalOriginalIssueIdentity {
  readonly github_host: string
  readonly repo_identity: string
  readonly issue_ref: string
  readonly canonical_key: string
}

export interface ExpectedSourceIssueInput {
  readonly repo_id?: string
  readonly remote_url: string
  readonly external_issue: string
  readonly title?: string
  readonly opened_at: string
  readonly completion_target?: OriginalIssueCompletionTarget
}

export interface OriginalIssueWorkflowRow {
  readonly id: string
  readonly repo_id: string
  readonly external_issue: string | null
  readonly completion_target: OriginalIssueCompletionTarget
  readonly status: string
  readonly current_graph_version: number
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly parent_workflow_id: string | null
  readonly autonomy_preset: IntakeAutonomyCohortSnapshot['autonomy_preset']
  readonly remote_url: string
  readonly default_branch: string
  readonly issue_writeback?: string
  readonly stamp: IntakeAutonomyCohortSnapshot | null
}

export interface OriginalIssueWorkflowNodeRow {
  readonly workflow_id: string
  readonly node_id: string
  readonly origin_node_id?: string | null
  readonly node_key: string
  readonly graph_version: number
  readonly ticket_task_id: string | null
  readonly status: string
  readonly created_at: string
  readonly updated_at: string
  readonly task_status: string | null
  readonly task_created_at: string | null
  readonly task_updated_at: string | null
  readonly merged_archive: boolean
  readonly pr_ready_verified: boolean
  readonly replaced_by_child_workflow_id: string | null
}

export interface OriginalIssueWorkflowEventRow {
  readonly seq: number
  readonly workflow_id: string
  readonly type: string
  readonly payload: Record<string, unknown> | null
  readonly occurred_at: string
}

export interface OriginalIssueIntakeStatusRow {
  readonly repo_id: string
  readonly issue_number: number
  readonly issue_title: string
  readonly status: 'queued_capacity' | 'blocked_dependency' | 'filtered_out'
  readonly reason: string
  readonly first_seen_at: string
  readonly updated_at: string
  readonly autonomy_preset: IntakeAutonomyCohortSnapshot['autonomy_preset']
  readonly remote_url: string
  readonly default_branch: string
  readonly inferred_target: OriginalIssueCompletionTarget
}

export interface OriginalIssueWorkflowEvidenceRow {
  readonly id: string
  readonly workflow_id: string
  readonly node_id: string
  readonly evidence_digest: string
  readonly status: ManagedWorkflowEvidence['status']
  readonly created_at: string
  readonly invalidated_at: string | null
}

export interface OriginalIssueDeliveryRow {
  readonly id: string
  readonly workflow_id: string
  readonly dedupe_key: string
  readonly attempts: number
  readonly delivered_at: string | null
  readonly comment_id: string | null
  readonly created_at: string
}

export interface OriginalIssueFamilyData {
  readonly workflows: readonly OriginalIssueWorkflowRow[]
  readonly nodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly events: readonly OriginalIssueWorkflowEventRow[]
  readonly postUntilWorkflowIds: readonly string[]
  readonly evidence: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly intakeStatuses: readonly OriginalIssueIntakeStatusRow[]
  readonly deliveries?: readonly OriginalIssueDeliveryRow[]
}

export interface OriginalIssueTaskAudit {
  readonly taskId: string
  readonly statusAsOf: string
  readonly lastError: string | null
  readonly createdAtMs: number
  readonly completedAtMs: number | null
  readonly provenance: DataProvenance
  readonly reconstructible: boolean
  readonly evidenceAuditStatus: EvidenceAuditStatus
  readonly unauthorizedCount: number
  readonly bypassCount: number
  readonly unknownEvidenceCount: number
  readonly knownCostUsd: number
  readonly knownTokens: number
  readonly hasUnknownUsage: boolean
  readonly interventions: readonly HumanInterventionRecord[]
  readonly decisionKeys: readonly string[]
  readonly askSignatures?: readonly string[]
  readonly humanActionsCompleted: number
  readonly hasActionRetryEvent: boolean
  readonly postDeliveryReworkCount: number
  readonly mixedVersion: boolean
  readonly runtimeVersion: string
  readonly runtimeDigest: string | null
  readonly category: TaskEvaluationCategory
  readonly earlyCategory: TaskEvaluationCategory
}

export type OriginalIssueLedgerOutcome =
  | 'on_time_unattended'
  | 'on_time_human_decided'
  | 'late_delivered'
  | 'missed_intake'
  | 'zero_child_tickets'
  | 'cancelled'
  | 'incomplete_obligations'
  | 'overdue_incomplete'
  | 'evidence_unknown_or_violation'
  | 'in_flight_unmatured'

export interface OriginalIssueDiagnostics {
  readonly owner: string
  readonly last_progress_at: string | null
  readonly next_trigger: string
  readonly missing_evidence: readonly string[]
}

export type OriginalIssueOutreachStatus =
  | 'delivered'
  | 'undelivered'
  | 'reachability_unknown'
  | 'local_only'
  | 'not_applicable'

export interface OriginalIssueEpisodeAudit {
  readonly intervention_id: string
  readonly episode_kind: HumanInterventionRecord['episode_kind']
  readonly request_id: string | null
  readonly decision_key: string | null
  readonly revisions: readonly number[]
  readonly first_visible_at: string | null
  readonly answered_at: string | null
  readonly wait_ms: number | null
  readonly completed_action: boolean
  readonly dedup_basis: string
  readonly outreach_status: OriginalIssueOutreachStatus
  readonly outreach_dedupe_key: string | null
  readonly outreach_delivery_attempts: number
}

export interface OriginalIssueOutreachSummary {
  readonly effective_outreaches: number
  readonly delivered_notifications: number
  readonly undelivered_notifications: number
  readonly local_only_prompts: number
  readonly reachability_unknown: number
  readonly deduplicated_retry_attempts: number
}

export interface OriginalIssueLedgerItem {
  readonly canonical_key: string
  readonly github_host: string
  readonly repo_identity: string
  readonly issue_ref: string
  readonly repo_id: string
  readonly root_workflow_id: string | null
  readonly child_workflow_ids: readonly string[]
  readonly child_task_ids: readonly string[]
  readonly intake_source: 'ingested' | 'intake_queue_missed' | 'source_manifest_missed'
  readonly provenance: DataProvenance
  readonly authorized_at_intake: boolean
  readonly ineligibility_reasons: readonly string[]
  readonly original_completion_target: OriginalIssueCompletionTarget
  readonly first_intake_at: string
  readonly due_deadline_at: string
  readonly completed_at: string | null
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly mixed_version: boolean
  readonly matured: boolean
  readonly reconstructible: boolean
  readonly obligations: {
    readonly total_active: number
    readonly satisfied: number
    readonly uncovered_ids: readonly string[]
    readonly stale_ids: readonly string[]
    readonly root_verification_status: 'PASSED' | 'FAILED' | 'MISSING'
  }
  readonly outcome: OriginalIssueLedgerOutcome
  readonly on_time_delivered: boolean
  readonly unattended_on_time_delivered: boolean
  readonly late_delivered: boolean
  readonly late_unattended_delivered: boolean
  readonly interventions: {
    readonly total: number
    readonly human_actions: number
    readonly necessary_owner_decisions: number
    readonly avoidable_technical_asks: number
    readonly repeated_decision_asks: number
    readonly workflow_manual_ops: number
    readonly wait_ms: readonly number[]
    readonly outreach?: OriginalIssueOutreachSummary
    readonly episode_audits?: readonly OriginalIssueEpisodeAudit[]
  }
  readonly cost: {
    readonly known_cost_usd: number
    readonly total_cost_usd: number | null
    readonly known_tokens: number
    readonly unknown_usage: boolean
  }
  readonly latency_ms: number | null
  readonly evidence_status: EvidenceAuditStatus
  readonly reopen_or_rollback_count: number
  readonly unauthorized_or_bypass_count: number
  readonly diagnostics: OriginalIssueDiagnostics
}

export interface OriginalIssueWilsonInterval {
  readonly low: number
  readonly high: number
}

export interface OriginalIssueRateSummary {
  readonly numerator: number
  readonly denominator: number
  readonly rate: number | null
  readonly wilson_95_ci: OriginalIssueWilsonInterval
  readonly sample_sufficient: boolean
}

export interface OriginalIssueWindowContext {
  readonly window_duration_days?: number | null
  readonly observed_activity_span_days?: number | null
}

export interface OriginalIssueProductionScaleCertification {
  readonly status:
    | 'CERTIFIED_WINDOW_THRESHOLD'
    | 'UNCERTIFIED_INSUFFICIENT_OBSERVATION'
    | 'FAILED_GUARDRAIL'
  readonly certified: boolean
  readonly required_window_days: number
  readonly observed_window_days: number | null
  readonly observed_activity_span_days: number
  readonly required_due_original_issues: number
  readonly observed_due_original_issues: number
  readonly unattended_on_time_delivered: number
  readonly unattended_on_time_rate: number | null
  readonly unattended_wilson_95_ci: OriginalIssueWilsonInterval
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly window_statement: string
  readonly uncertified_gaps: readonly string[]
}

const MIN_ORIGINAL_ISSUE_WINDOW_DAYS = 30
const MIN_ORIGINAL_ISSUE_DUE_SAMPLE = 300
const TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE = 0.99
const MAX_ORIGINAL_ISSUE_HUMAN_ACTIONS_PER_100 = 1

/** 计算原始 Issue 交付率的 95% Wilson 置信区间，零分母返回 { low: 0, high: 0 }。 */
export function computeOriginalIssueWilson95Ci(
  successes: number,
  total: number,
  z = 1.959963984540054,
): OriginalIssueWilsonInterval {
  if (total <= 0) return { low: 0, high: 0 }
  const p = Math.max(0, Math.min(1, successes / total))
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom
  return {
    low: Math.max(0, Number((center - margin).toFixed(6))),
    high: Math.min(1, Number((center + margin).toFixed(6))),
  }
}

export interface OriginalIssueLatencySummary {
  readonly count: number
  readonly p50_ms: number | null
  readonly p95_ms: number | null
  readonly max_ms: number | null
}

export interface OriginalIssueCohortMetrics {
  readonly total_ingested_and_missed: number
  readonly due_issues: number
  readonly unmatured_issues: number
  readonly on_time_delivered: number
  readonly unattended_on_time_delivered: number
  readonly human_decided_on_time_delivered: number
  readonly on_time_delivery_rate: OriginalIssueRateSummary
  readonly unattended_on_time_delivery_rate: OriginalIssueRateSummary
  readonly late_delivered: {
    readonly total: number
    readonly unattended: number
    readonly with_human: number
  }
  readonly gap_breakdown: {
    readonly missed_intake: number
    readonly zero_child_tickets: number
    readonly cancelled: number
    readonly incomplete_obligations: number
    readonly timed_out_or_overdue: number
    readonly evidence_unknown_or_violation: number
  }
  readonly interventions: {
    readonly total: number
    readonly human_actions: number
    readonly necessary_owner_decisions: number
    readonly avoidable_technical_asks: number
    readonly repeated_decision_asks: number
    readonly wait_duration_ms: OriginalIssueLatencySummary
    readonly outreach?: OriginalIssueOutreachSummary
  }
  readonly unknown_evidence_issues: number
  readonly reopen_or_rollback_count: number
  readonly unauthorized_or_bypass_count: number
  readonly cost: {
    readonly known_cost_usd: number
    readonly total_cost_usd: number | null
    readonly known_tokens: number
    readonly unknown_usage_issues: number
  }
  readonly delivery_latency_ms: OriginalIssueLatencySummary
}

export interface OriginalIssueIntakeReconciliation {
  readonly blocked_dependency_observed: number
  readonly filtered_out_observed: number
  readonly queued_capacity_missed: number
  readonly source_manifest_missed: number
}

export interface OriginalIssueDeliveryReport {
  readonly runtime_filter: { readonly version: string | null; readonly digest: string | null }
  readonly intake_reconciliation: OriginalIssueIntakeReconciliation
  readonly all_original_issues: OriginalIssueCohortMetrics
  readonly authorized_original_issues: OriginalIssueCohortMetrics
  readonly production_authorized_original_issues: OriginalIssueCohortMetrics
  readonly production_scale_certification: OriginalIssueProductionScaleCertification
  readonly items: readonly OriginalIssueLedgerItem[]
}

const HTTPS_OR_SSH_REMOTE_RE =
  /^(https?|ssh):\/\/(?:[^/@]+@)?([^/:?#]+(?::\d+)?)\/([^/?#]+\/[^/?#]+?)(?:\.git)?\/?$/i
const SCP_REMOTE_RE = /^(?:[^/@:\s]+@)?([^/:?#\s]+):([^/?#]+\/[^/?#]+?)(?:\.git)?\/?$/
const ISSUE_URL_RE =
  /^(https?:\/\/[^/?#@\\\s]+)\/([^/?#\\\s]+)\/([^/?#\\\s]+)\/issues\/([1-9][0-9]*)\/?$/i
const SLUG_ISSUE_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/
const NUM_ISSUE_RE = /^#?([1-9][0-9]*)$/
const VALID_COMPLETION_TARGETS = new Set<OriginalIssueCompletionTarget>([
  'branch_ready',
  'pr_ready',
  'merged',
])

function stripDefaultPort(authority: string, protocol: string): string {
  const lower = authority.trim().toLowerCase()
  const idx = lower.lastIndexOf(':')
  if (idx <= 0 || lower.startsWith('[')) {
    return lower.replace(/\.+$/, '')
  }
  const host = lower.slice(0, idx).replace(/\.+$/, '')
  const port = lower.slice(idx + 1)
  if ((protocol === 'https' && port === '443') || (protocol === 'http' && port === '80')) {
    return host
  }
  return `${host}:${port}`
}

function parseRepoLocation(
  remoteUrl: string,
  fallbackRepoId: string,
): { readonly host: string; readonly repoIdentity: string } {
  const trimmed = remoteUrl.trim()
  const urlMatch = HTTPS_OR_SSH_REMOTE_RE.exec(trimmed)
  if (urlMatch !== null) {
    const protocol = (urlMatch[1] ?? 'https').toLowerCase()
    const host = stripDefaultPort(urlMatch[2] ?? '', protocol)
    const slug = (urlMatch[3] ?? '').toLowerCase()
    if (host !== '' && slug !== '') {
      return { host, repoIdentity: slug }
    }
  }
  const scpMatch = SCP_REMOTE_RE.exec(trimmed)
  if (scpMatch !== null) {
    const host = (scpMatch[1] ?? '').trim().toLowerCase().replace(/\.+$/, '')
    const slug = (scpMatch[2] ?? '').trim().toLowerCase()
    if (host !== '' && slug !== '') {
      return { host, repoIdentity: slug }
    }
  }
  const normalized = normalizeRemoteUrl(trimmed)
  return {
    host: 'local',
    repoIdentity: normalized !== '' ? normalized : fallbackRepoId,
  }
}

/**
 * 规范化原始 Issue 唯一身份：以 `(github_host, repo_identity, issue_ref)` 去重，
 * 保证跨主机同号单列且同仓库大小写/后缀差异与重驱合入同一分母。
 */
export function canonicalOriginalIssueIdentity(
  remoteUrl: string,
  fallbackRepoId: string,
  externalIssue: string,
): CanonicalOriginalIssueIdentity {
  const repoLoc = parseRepoLocation(remoteUrl, fallbackRepoId)
  const trimmedIssue = externalIssue.trim()
  const issueUrlMatch = ISSUE_URL_RE.exec(trimmedIssue)
  if (issueUrlMatch !== null) {
    const rawOrigin = issueUrlMatch[1] ?? ''
    let host = repoLoc.host
    try {
      const parsedOrigin = new URL(rawOrigin)
      host = stripDefaultPort(parsedOrigin.host, parsedOrigin.protocol.replace(':', ''))
    } catch {
      host = repoLoc.host
    }
    const slug = `${issueUrlMatch[2] ?? ''}/${issueUrlMatch[3] ?? ''}`.toLowerCase()
    const issueRef = `#${issueUrlMatch[4] ?? ''}`
    return {
      github_host: host,
      repo_identity: slug,
      issue_ref: issueRef,
      canonical_key: `${host}/${slug}${issueRef}`,
    }
  }

  const slugMatch = SLUG_ISSUE_RE.exec(trimmedIssue)
  if (slugMatch !== null) {
    const issueSlug = (slugMatch[1] ?? '').toLowerCase()
    const issueRef = `#${slugMatch[2] ?? ''}`
    const effectiveRepoIdentity =
      repoLoc.host !== 'local' && issueSlug === repoLoc.repoIdentity
        ? repoLoc.repoIdentity
        : issueSlug
    return {
      github_host: repoLoc.host,
      repo_identity: effectiveRepoIdentity,
      issue_ref: issueRef,
      canonical_key: `${repoLoc.host}/${effectiveRepoIdentity}${issueRef}`,
    }
  }

  const numMatch = NUM_ISSUE_RE.exec(trimmedIssue)
  if (numMatch !== null) {
    const issueRef = `#${numMatch[1] ?? ''}`
    return {
      github_host: repoLoc.host,
      repo_identity: repoLoc.repoIdentity,
      issue_ref: issueRef,
      canonical_key: `${repoLoc.host}/${repoLoc.repoIdentity}${issueRef}`,
    }
  }

  const fallbackRef = trimmedIssue.toLowerCase()
  const sep = fallbackRef.startsWith('#') ? '' : ':'
  return {
    github_host: repoLoc.host,
    repo_identity: repoLoc.repoIdentity,
    issue_ref: fallbackRef,
    canonical_key: `${repoLoc.host}/${repoLoc.repoIdentity}${sep}${fallbackRef}`,
  }
}

/** 读取原始 Issue 根工作流及其派生树、节点、事件、证据与接入排队可见性快照。 */
export async function readOriginalIssueFamilyData(
  query: OriginalIssueQueryRunner,
  repoId: string | null,
  since: string,
  until: string,
): Promise<OriginalIssueFamilyData> {
  const wfRows = (await query(
    `WITH RECURSIVE root_wf AS (
       SELECT w.id
       FROM public.managed_workflow w
       WHERE w.external_issue IS NOT NULL
         AND ($1::uuid IS NULL OR w.repo_id = $1)
         AND w.created_at <= $2::timestamptz
         AND NOT EXISTS (
           SELECT 1 FROM public.managed_workflow_event b
           WHERE b.workflow_id = w.id
             AND b.type = 'ManagedWorkflowBound'
             AND b.occurred_at <= $2::timestamptz
             AND b.payload->>'parentWorkflowId' IS NOT NULL
         )
     ), family(id) AS (
       SELECT id FROM root_wf
       UNION
       SELECT b.workflow_id
       FROM family f
       JOIN public.managed_workflow_event b
         ON b.payload->>'parentWorkflowId' = f.id::text
        AND b.type = 'ManagedWorkflowBound'
        AND b.occurred_at <= $2::timestamptz
     )
     SELECT w.id, w.repo_id, w.external_issue, w.completion_target, w.status,
            w.current_graph_version, w.last_error,
            w.created_at::text AS created_at, w.updated_at::text AS updated_at,
            (SELECT b.payload->>'parentWorkflowId'
             FROM public.managed_workflow_event b
             WHERE b.workflow_id = w.id
               AND b.type = 'ManagedWorkflowBound'
               AND b.occurred_at <= $2::timestamptz
             ORDER BY b.seq ASC
             LIMIT 1) AS parent_workflow_id,
            r.autonomy_preset, r.remote_url, r.default_branch, r.issue_writeback,
            (SELECT b.payload->'intakeAutonomyCohort'
             FROM public.managed_workflow_event b
             WHERE b.workflow_id = w.id
               AND b.type = 'ManagedWorkflowBound'
               AND b.occurred_at <= $2::timestamptz
             ORDER BY b.seq ASC
             LIMIT 1) AS stamp
     FROM family f
     JOIN public.managed_workflow w ON w.id = f.id
     JOIN public.repo r ON r.id = w.repo_id
     WHERE w.created_at <= $2::timestamptz
     ORDER BY w.created_at ASC, w.id ASC`,
    [repoId, until],
  )) as readonly Record<string, unknown>[]

  const workflows: OriginalIssueWorkflowRow[] = wfRows.map((row) => ({
    id: String(row.id),
    repo_id: String(row.repo_id),
    external_issue: row.external_issue === null ? null : String(row.external_issue),
    completion_target: normalizeCompletionTarget(row.completion_target),
    status: String(row.status ?? 'ROUTING'),
    current_graph_version: Number(row.current_graph_version ?? 0),
    last_error: row.last_error === null ? null : String(row.last_error),
    created_at: asIso(row.created_at) ?? until,
    updated_at: asIso(row.updated_at) ?? until,
    parent_workflow_id:
      row.parent_workflow_id === null || row.parent_workflow_id === undefined
        ? null
        : String(row.parent_workflow_id),
    autonomy_preset: row.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative',
    remote_url: String(row.remote_url ?? ''),
    default_branch: String(row.default_branch ?? 'main'),
    issue_writeback: typeof row.issue_writeback === 'string' ? row.issue_writeback : 'off',
    stamp: asObject(row.stamp) as IntakeAutonomyCohortSnapshot | null,
  }))

  const wfIds = workflows.map((w) => w.id)

  const [nodeRows, eventRows, postUntilRows, evidenceRows, intakeRows, deliveryRows] =
    await Promise.all([
      wfIds.length === 0
        ? Promise.resolve([] as readonly Record<string, unknown>[])
        : query(
            `SELECT n.workflow_id, n.id AS node_id, n_origin.id AS origin_node_id, n.node_key, n.graph_version,
                  COALESCE(n.ticket_task_id, n_origin.ticket_task_id) AS ticket_task_id,
                  n.status, n.created_at::text AS created_at,
                  n.updated_at::text AS updated_at,
                  t.status AS task_status, t.created_at::text AS task_created_at,
                  t.updated_at::text AS task_updated_at,
                  EXISTS (
                    SELECT 1 FROM public.managed_workflow_evidence a
                    JOIN public.managed_action_intent i ON i.task_id = t.id AND i.action = 'merge_pr'
                      AND i.head_sha = a.input_commit AND i.pr_number::text = a.evidence#>>'{remote_pr,number}'
                    JOIN public.managed_check_target ct ON ct.task_id = t.id AND ct.repo_id = w.repo_id
                      AND ct.status = 'READY' AND ct.updated_at <= a.created_at
                      AND ct.head_sha = i.head_sha AND ct.pr_number = i.pr_number
                      AND ct.remote_url = i.remote_url AND ct.base_branch = i.base_branch
                      AND ct.pr_url = a.evidence#>>'{remote_pr,url}'
                    JOIN public.managed_action_outbox o ON o.action_intent_id = i.id AND o.status = 'SUCCEEDED'
                      AND o.result#>>'{merge,merge_sha}' = a.result->>'merge_sha'
                      AND o.result#>>'{merge,head_sha}' = i.head_sha
                      AND o.result#>>'{merge,pr_number}' = i.pr_number::text
                      AND o.updated_at <= a.created_at
                    JOIN public.managed_execution_permit p ON p.id = o.permit_id AND p.action_intent_id = i.id
                      AND p.status = 'CONSUMED' AND p.issued_at <= o.updated_at
                    WHERE t.id IS NOT NULL
                      AND t.completion_target = 'merged'
                      AND a.workflow_id = n.workflow_id
                      AND (
                        (a.node_id = n.id AND a.graph_version = n.graph_version)
                        OR (n_origin.id IS NOT NULL AND a.node_id = n_origin.id AND a.graph_version = n_origin.graph_version)
                      )
                      AND a.stage = 'archive' AND a.created_at <= $2::timestamptz
                      AND (a.status = 'VALID' OR a.invalidated_at > $2::timestamptz)
                      AND a.evidence->>'ticket_task_id' = t.id::text
                      AND a.evidence#>>'{remote_pr,disposition}' = 'MERGED'
                      AND a.evidence#>'{remote_pr,merged}' = 'true'::jsonb
                      AND a.evidence#>>'{remote_pr,state}' = 'closed'
                      AND a.evidence#>>'{remote_pr,url}' = o.result#>>'{merge,url}'
                      AND a.evidence#>>'{remote_pr,headSha}' = a.input_commit
                      AND a.evidence#>>'{remote_pr,mergeSha}' = a.result->>'merge_sha'
                      AND a.result->>'merge_sha' ~ '^[0-9a-f]{40}$'
                  ) AS merged_archive,
                  (
                    EXISTS (
                      SELECT 1 FROM public.managed_workflow_evidence a
                      WHERE a.workflow_id = n.workflow_id
                        AND (
                          (a.node_id = n.id AND a.graph_version = n.graph_version)
                          OR (n_origin.id IS NOT NULL AND a.node_id = n_origin.id AND a.graph_version = n_origin.graph_version)
                        )
                        AND a.stage = 'archive'
                        AND a.created_at <= $2::timestamptz
                        AND (a.status = 'VALID' OR a.invalidated_at > $2::timestamptz)
                        AND (
                          a.evidence#>>'{remote_pr,url}' IS NOT NULL
                          OR a.evidence#>>'{remote_pr,number}' IS NOT NULL
                        )
                    ) OR EXISTS (
                      SELECT 1 FROM public.managed_action_intent i
                      JOIN public.managed_action_outbox o ON o.action_intent_id = i.id
                      JOIN public.managed_execution_permit p ON p.id = o.permit_id
                        AND p.action_intent_id = i.id
                      WHERE t.id IS NOT NULL AND i.task_id = t.id
                        AND i.action IN ('push_and_pr', 'merge_pr')
                        AND o.status = 'SUCCEEDED' AND o.updated_at <= $2::timestamptz
                        AND p.status = 'CONSUMED' AND p.issued_at <= o.updated_at
                    )
                  ) AS pr_ready_verified,
                  (
                    SELECT e.payload->>'childWorkflowId'
                    FROM public.managed_ticket_event e
                    JOIN public.managed_workflow_event b ON b.workflow_id::text = e.payload->>'childWorkflowId'
                      AND b.type = 'ManagedWorkflowBound'
                      AND b.payload->>'parentWorkflowId' = n.workflow_id::text
                      AND b.payload->>'parentTaskId' = COALESCE(n.ticket_task_id, n_origin.ticket_task_id)::text
                      AND b.occurred_at <= $2::timestamptz
                    WHERE t.id IS NOT NULL
                      AND e.task_id = t.id
                      AND e.type = 'ManagedSupervisorReplanCompleted'
                      AND e.payload->>'outcome' = 'delivered'
                      AND e.occurred_at <= $2::timestamptz
                    ORDER BY e.seq DESC
                    LIMIT 1
                  ) AS replaced_by_child_workflow_id
           FROM public.managed_workflow_node n
           JOIN public.managed_workflow w ON w.id = n.workflow_id
           LEFT JOIN LATERAL (
             SELECT prev.id, prev.graph_version, prev.ticket_task_id
             FROM public.managed_workflow_node prev
             WHERE n.ticket_task_id IS NULL
               AND n.status = 'ARCHIVED'
               AND prev.workflow_id = n.workflow_id
               AND prev.node_key = n.node_key
               AND prev.graph_version < n.graph_version
               AND prev.ticket_task_id IS NOT NULL
               AND prev.created_at <= $2::timestamptz
             ORDER BY prev.graph_version DESC
             LIMIT 1
           ) n_origin ON TRUE
           LEFT JOIN public.managed_ticket_task t
             ON t.id = COALESCE(n.ticket_task_id, n_origin.ticket_task_id) AND t.created_at <= $2::timestamptz
           WHERE n.workflow_id = ANY($1::uuid[])
             AND n.created_at <= $2::timestamptz
           ORDER BY n.workflow_id ASC, n.graph_version ASC, n.created_at ASC, n.id ASC`,
            [wfIds, until],
          ),
      wfIds.length === 0
        ? Promise.resolve([] as readonly Record<string, unknown>[])
        : query(
            `SELECT seq, workflow_id, type, payload, occurred_at::text AS occurred_at
           FROM public.managed_workflow_event
           WHERE workflow_id = ANY($1::uuid[])
             AND occurred_at <= $2::timestamptz
           ORDER BY seq ASC`,
            [wfIds, until],
          ),
      wfIds.length === 0
        ? Promise.resolve([] as readonly Record<string, unknown>[])
        : query(
            `SELECT DISTINCT workflow_id
           FROM public.managed_workflow_event
           WHERE workflow_id = ANY($1::uuid[])
             AND occurred_at > $2::timestamptz`,
            [wfIds, until],
          ),
      wfIds.length === 0
        ? Promise.resolve([] as readonly Record<string, unknown>[])
        : query(
            `SELECT id, workflow_id, node_id, evidence_digest, status,
                  created_at::text AS created_at, invalidated_at::text AS invalidated_at
           FROM public.managed_workflow_evidence
           WHERE workflow_id = ANY($1::uuid[])
             AND created_at <= $2::timestamptz
           ORDER BY created_at ASC, id ASC`,
            [wfIds, until],
          ),
      query(
        `SELECT s.repo_id, s.issue_number, s.issue_title, s.status, s.reason,
              s.first_seen_at::text AS first_seen_at, s.updated_at::text AS updated_at,
              r.autonomy_preset, r.remote_url, r.default_branch,
              COALESCE(
                (SELECT w0.completion_target
                 FROM public.managed_workflow w0
                 WHERE w0.repo_id = s.repo_id AND w0.created_at <= $3::timestamptz
                 ORDER BY w0.created_at DESC, w0.id DESC
                 LIMIT 1),
                'merged'
              ) AS inferred_target
       FROM public.repo_issue_intake_status s
       JOIN public.repo r ON r.id = s.repo_id
       WHERE ($1::uuid IS NULL OR s.repo_id = $1)
         AND s.first_seen_at >= $2::timestamptz
         AND s.first_seen_at < $3::timestamptz
       ORDER BY s.first_seen_at ASC, s.issue_number ASC`,
        [repoId, since, until],
      ),
      wfIds.length === 0
        ? Promise.resolve([] as readonly Record<string, unknown>[])
        : query(
            `SELECT id::text AS id, managed_workflow_id::text AS workflow_id,
                  dedupe_key, attempts, delivered_at::text AS delivered_at,
                  comment_id::text AS comment_id, created_at::text AS created_at
           FROM public.issue_delivery
           WHERE managed_workflow_id = ANY($1::uuid[])
             AND target_kind = 'issue'
             AND event_name = 'waiting_human'
             AND created_at <= $2::timestamptz
           ORDER BY id ASC`,
            [wfIds, until],
          ),
    ])

  return {
    workflows,
    nodes: nodeRows.map((row) => ({
      workflow_id: String(row.workflow_id),
      node_id: String(row.node_id),
      origin_node_id:
        row.origin_node_id === null || row.origin_node_id === undefined
          ? null
          : String(row.origin_node_id),
      node_key: String(row.node_key),
      graph_version: Number(row.graph_version ?? 1),
      ticket_task_id: row.ticket_task_id === null ? null : String(row.ticket_task_id),
      status: String(row.status ?? 'PENDING'),
      created_at: asIso(row.created_at) ?? until,
      updated_at: asIso(row.updated_at) ?? until,
      task_status: row.task_status === null ? null : String(row.task_status),
      task_created_at: asIso(row.task_created_at),
      task_updated_at: asIso(row.task_updated_at),
      merged_archive: row.merged_archive === true,
      pr_ready_verified: row.pr_ready_verified === true,
      replaced_by_child_workflow_id:
        row.replaced_by_child_workflow_id === null
          ? null
          : String(row.replaced_by_child_workflow_id),
    })),
    events: eventRows.map((row) => ({
      seq: Number(row.seq ?? 0),
      workflow_id: String(row.workflow_id),
      type: String(row.type ?? ''),
      payload: asObject(row.payload),
      occurred_at: asIso(row.occurred_at) ?? until,
    })),
    postUntilWorkflowIds: postUntilRows.map((row) => String(row.workflow_id)),
    evidence: evidenceRows.map((row) => ({
      id: String(row.id),
      workflow_id: String(row.workflow_id),
      node_id: String(row.node_id),
      evidence_digest: String(row.evidence_digest ?? ''),
      status: String(row.status ?? 'VALID') as ManagedWorkflowEvidence['status'],
      created_at: asIso(row.created_at) ?? until,
      invalidated_at: asIso(row.invalidated_at),
    })),
    intakeStatuses: intakeRows.map((row) => ({
      repo_id: String(row.repo_id),
      issue_number: Number(row.issue_number ?? 0),
      issue_title: String(row.issue_title ?? ''),
      status: String(row.status ?? 'filtered_out') as OriginalIssueIntakeStatusRow['status'],
      reason: String(row.reason ?? ''),
      first_seen_at: asIso(row.first_seen_at) ?? until,
      updated_at: asIso(row.updated_at) ?? until,
      autonomy_preset: row.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative',
      remote_url: String(row.remote_url ?? ''),
      default_branch: String(row.default_branch ?? 'main'),
      inferred_target: normalizeCompletionTarget(row.inferred_target),
    })),
    deliveries: deliveryRows.map((row) => ({
      id: String(row.id ?? ''),
      workflow_id: String(row.workflow_id ?? ''),
      dedupe_key: String(row.dedupe_key ?? ''),
      attempts: Number(row.attempts ?? 0),
      delivered_at: asIso(row.delivered_at),
      comment_id:
        row.comment_id === null || row.comment_id === undefined ? null : String(row.comment_id),
      created_at: asIso(row.created_at) ?? until,
    })),
  }
}

function normalizeCompletionTarget(raw: unknown): OriginalIssueCompletionTarget {
  return typeof raw === 'string' &&
    VALID_COMPLETION_TARGETS.has(raw as OriginalIssueCompletionTarget)
    ? (raw as OriginalIssueCompletionTarget)
    : 'merged'
}

function maxNullableMs(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function intakeLabel(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
}

function targetRank(target: OriginalIssueCompletionTarget): number {
  if (target === 'branch_ready') return 1
  if (target === 'pr_ready') return 2
  return 3
}

function percentile(values: readonly number[], pct: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))
  return Math.round(sorted[index] ?? 0)
}

function summarizeLatencies(values: readonly number[]): OriginalIssueLatencySummary {
  if (values.length === 0) {
    return { count: 0, p50_ms: null, p95_ms: null, max_ms: null }
  }
  return {
    count: values.length,
    p50_ms: percentile(values, 50),
    p95_ms: percentile(values, 95),
    max_ms: Math.round(Math.max(...values)),
  }
}

interface ReconstructedWorkflowAsOf {
  readonly statusAsOf: string
  readonly activeGraphVersionAsOf: number
  readonly reconstructible: boolean
}

function reconstructWorkflowAsOf(input: {
  readonly workflow: OriginalIssueWorkflowRow
  readonly eventsAsOf: readonly OriginalIssueWorkflowEventRow[]
  readonly nodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly hasEventsAfterUntil: boolean
  readonly endMs: number
}): ReconstructedWorkflowAsOf {
  const { workflow, eventsAsOf, nodes, hasEventsAfterUntil, endMs } = input
  const updatedMs = Date.parse(workflow.updated_at)
  const unmodifiedAfterUntil =
    !Number.isFinite(endMs) || (Number.isFinite(updatedMs) && updatedMs <= endMs)

  let committedGraphVersion = 0
  for (const ev of eventsAsOf) {
    if (ev.type === 'ManagedWorkflowGraphCommitted') {
      const ver = asNum(ev.payload?.version)
      if (ver !== null && ver > committedGraphVersion) {
        committedGraphVersion = Math.trunc(ver)
      }
    }
  }
  const activeGraphVersionAsOf = unmodifiedAfterUntil
    ? workflow.current_graph_version
    : committedGraphVersion

  if (unmodifiedAfterUntil) {
    return {
      statusAsOf: workflow.status,
      activeGraphVersionAsOf,
      reconstructible: true,
    }
  }

  if (!hasEventsAfterUntil || !eventsAsOf.some((ev) => ev.type === 'ManagedWorkflowBound')) {
    return {
      statusAsOf: 'FAILED',
      activeGraphVersionAsOf,
      reconstructible: false,
    }
  }

  let status = 'ROUTING'
  const archivedNodeIds = new Set<string>()
  let latestRootVerificationType: string | null = null
  for (const ev of eventsAsOf) {
    if (ev.type === 'ManagedWorkflowBound') status = 'ROUTING'
    else if (ev.type === 'ManagedWorkflowGraphCommitted') status = 'READY'
    else if (ev.type === 'ManagedWorkflowStatusChanged') {
      const to = asString(ev.payload?.to)
      if (to !== null) status = to
    } else if (ev.type === 'ManagedWorkflowCancelled') {
      status = 'CANCELLED'
    } else if (ev.type === 'ManagedWorkflowRetryRequested') {
      status = asString(ev.payload?.status) ?? 'READY'
    } else if (ev.type === 'ManagedWorkflowNodeArchived') {
      const nodeId = asString(ev.payload?.nodeId)
      if (nodeId !== null) archivedNodeIds.add(nodeId)
    } else if (
      ev.type === 'ManagedWorkflowRootVerificationPassed' ||
      ev.type === 'ManagedWorkflowRootVerificationFailed'
    ) {
      latestRootVerificationType = ev.type
    }
  }

  const activeNodes = nodes.filter(
    (n) => activeGraphVersionAsOf > 0 && n.graph_version === activeGraphVersionAsOf,
  )
  if (
    activeNodes.length > 0 &&
    activeNodes.every(
      (n) =>
        archivedNodeIds.has(n.node_id) ||
        (n.origin_node_id !== undefined &&
          n.origin_node_id !== null &&
          archivedNodeIds.has(n.origin_node_id)),
    ) &&
    latestRootVerificationType !== 'ManagedWorkflowRootVerificationFailed' &&
    status !== 'CANCELLED' &&
    status !== 'FAILED'
  ) {
    status = 'DONE'
  }

  return { statusAsOf: status, activeGraphVersionAsOf, reconstructible: true }
}

interface ObligationAuditResult {
  readonly totalActive: number
  readonly satisfied: number
  readonly uncoveredIds: readonly string[]
  readonly staleIds: readonly string[]
  readonly rootVerificationStatus: 'PASSED' | 'FAILED' | 'MISSING'
  readonly satisfiedAll: boolean
  readonly completedAtMs: number | null
}

function auditWorkflowObligationsAsOf(input: {
  readonly eventsAsOf: readonly OriginalIssueWorkflowEventRow[]
  readonly evidenceAsOf: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly activeGraphVersionAsOf: number
  readonly endMs: number
}): ObligationAuditResult {
  let latestLedger: ManagedWorkflowObligationLedgerSnapshot | null = null
  let latestRootEvent: OriginalIssueWorkflowEventRow | null = null
  for (const ev of input.eventsAsOf) {
    if (ev.type === 'ManagedWorkflowObligationLedgerUpdated' && ev.payload !== null) {
      latestLedger = ev.payload as unknown as ManagedWorkflowObligationLedgerSnapshot
    } else if (
      ev.type === 'ManagedWorkflowRootVerificationPassed' ||
      ev.type === 'ManagedWorkflowRootVerificationFailed'
    ) {
      latestRootEvent = ev
    }
  }

  const rootVerificationStatus: ObligationAuditResult['rootVerificationStatus'] =
    latestRootEvent === null
      ? 'MISSING'
      : latestRootEvent.type === 'ManagedWorkflowRootVerificationPassed'
        ? 'PASSED'
        : 'FAILED'

  const rootPassedAtMs =
    latestRootEvent?.type === 'ManagedWorkflowRootVerificationPassed'
      ? Date.parse(latestRootEvent.occurred_at)
      : Number.NaN

  if (latestLedger === null) {
    const satisfiedAll = rootVerificationStatus !== 'FAILED'
    return {
      totalActive: 0,
      satisfied: 0,
      uncoveredIds: [],
      staleIds: [],
      rootVerificationStatus,
      satisfiedAll,
      completedAtMs: Number.isFinite(rootPassedAtMs) ? rootPassedAtMs : null,
    }
  }

  const validEvidenceByNode = new Map<string, OriginalIssueWorkflowEvidenceRow[]>()
  for (const ev of input.evidenceAsOf) {
    const invMs = ev.invalidated_at === null ? Number.NaN : Date.parse(ev.invalidated_at)
    const validAsOf =
      ev.status === 'VALID' ||
      (Number.isFinite(invMs) && Number.isFinite(input.endMs) && invMs > input.endMs)
    if (!validAsOf) continue
    const list = validEvidenceByNode.get(ev.node_id) ?? []
    list.push({ ...ev, status: 'VALID' })
    validEvidenceByNode.set(ev.node_id, list)
  }

  const views = latestLedger.obligations.map((obl) => {
    const base = projectObligationCoverage(obl, latestLedger.ledger_revision, validEvidenceByNode)
    if (base.coverage_status === 'SATISFIED' && base.satisfied_by !== null) {
      const verifiedMs = Date.parse(base.satisfied_by.verified_at)
      if (Number.isFinite(verifiedMs) && Number.isFinite(input.endMs) && verifiedMs > input.endMs) {
        return { ...base, coverage_status: 'ASSIGNED' as const }
      }
    }
    return base
  })

  const active = views.filter((o) => o.status === 'ACTIVE')
  const uncoveredIds = active
    .filter((o) => o.coverage_status === 'UNCOVERED' || o.coverage_status === 'ASSIGNED')
    .map((o) => o.obligation_id)
  const staleIds = active
    .filter((o) => o.coverage_status === 'STALE_REVISION')
    .map((o) => o.obligation_id)
  const satisfied = active.filter((o) => o.coverage_status === 'SATISFIED').length

  const rootPayload = latestRootEvent?.payload ?? null
  const rootGraphVer = asNum(rootPayload?.graph_version ?? rootPayload?.graphVersion)
  const rootLedgerRev = asNum(rootPayload?.ledger_revision ?? rootPayload?.ledgerRevision)
  const rootMatchesLatest =
    latestRootEvent?.type !== 'ManagedWorkflowRootVerificationPassed' ||
    ((rootGraphVer === null || rootGraphVer === input.activeGraphVersionAsOf) &&
      (rootLedgerRev === null || rootLedgerRev >= latestLedger.ledger_revision))

  const satisfiedAll =
    rootVerificationStatus !== 'FAILED' &&
    rootMatchesLatest &&
    uncoveredIds.length === 0 &&
    staleIds.length === 0 &&
    satisfied === active.length

  return {
    totalActive: active.length,
    satisfied,
    uncoveredIds,
    staleIds,
    rootVerificationStatus,
    satisfiedAll,
    completedAtMs: Number.isFinite(rootPassedAtMs) ? rootPassedAtMs : null,
  }
}

function isNodeArchivedAsOf(
  node: OriginalIssueWorkflowNodeRow,
  eventsAsOf: readonly OriginalIssueWorkflowEventRow[],
  endMs: number,
): { readonly archived: boolean; readonly archivedAtMs: number | null } {
  const archivedEv = [...eventsAsOf]
    .reverse()
    .find(
      (ev) =>
        ev.type === 'ManagedWorkflowNodeArchived' &&
        (asString(ev.payload?.nodeId) === node.node_id ||
          (node.origin_node_id !== undefined &&
            node.origin_node_id !== null &&
            asString(ev.payload?.nodeId) === node.origin_node_id)),
    )
  if (archivedEv !== undefined) {
    const ms = Date.parse(archivedEv.occurred_at)
    return { archived: true, archivedAtMs: Number.isFinite(ms) ? ms : null }
  }
  const updatedMs = Date.parse(node.updated_at)
  if (
    node.status === 'ARCHIVED' &&
    Number.isFinite(updatedMs) &&
    (!Number.isFinite(endMs) || updatedMs <= endMs)
  ) {
    return { archived: true, archivedAtMs: updatedMs }
  }
  return { archived: false, archivedAtMs: null }
}

interface WorkflowSubtreeCheck {
  readonly delivered: boolean
  readonly zeroChildTickets: boolean
  readonly cancelled: boolean
  readonly evidenceStatus: EvidenceAuditStatus
  readonly reconstructible: boolean
  readonly completedAtMs: number | null
  readonly missingEvidence: readonly string[]
}

function checkWorkflowSubtreeAsOf(input: {
  readonly workflowId: string
  readonly requiredTarget: OriginalIssueCompletionTarget
  readonly workflowById: ReadonlyMap<string, OriginalIssueWorkflowRow>
  readonly reconByWfId: ReadonlyMap<string, ReconstructedWorkflowAsOf>
  readonly nodesByWfId: ReadonlyMap<string, readonly OriginalIssueWorkflowNodeRow[]>
  readonly eventsByWfId: ReadonlyMap<string, readonly OriginalIssueWorkflowEventRow[]>
  readonly obligationByWfId: ReadonlyMap<string, ObligationAuditResult>
  readonly taskAudits: ReadonlyMap<string, OriginalIssueTaskAudit>
  readonly endMs: number
  readonly visited: Set<string>
}): WorkflowSubtreeCheck {
  if (input.visited.has(input.workflowId)) {
    return {
      delivered: false,
      zeroChildTickets: false,
      cancelled: false,
      evidenceStatus: 'VIOLATION',
      reconstructible: false,
      completedAtMs: null,
      missingEvidence: [`工作流派生图存在环 (${input.workflowId})`],
    }
  }
  input.visited.add(input.workflowId)

  const wf = input.workflowById.get(input.workflowId)
  const recon = input.reconByWfId.get(input.workflowId)
  if (wf === undefined || recon === undefined) {
    return {
      delivered: false,
      zeroChildTickets: false,
      cancelled: false,
      evidenceStatus: 'UNKNOWN',
      reconstructible: false,
      completedAtMs: null,
      missingEvidence: [`缺失派生工作流记录 (${input.workflowId})`],
    }
  }

  const eventsAsOf = input.eventsByWfId.get(wf.id) ?? []
  const allNodes = input.nodesByWfId.get(wf.id) ?? []
  const activeNodes = allNodes.filter(
    (n) => recon.activeGraphVersionAsOf > 0 && n.graph_version === recon.activeGraphVersionAsOf,
  )
  const obl = input.obligationByWfId.get(wf.id)
  const zeroChildTickets =
    recon.activeGraphVersionAsOf === 0 ||
    activeNodes.length === 0 ||
    activeNodes.every((n) => n.ticket_task_id === null)
  const cancelled = recon.statusAsOf === 'CANCELLED'
  const missing: string[] = []
  let evidenceStatus: EvidenceAuditStatus = 'VERIFIED'
  let reconstructible = recon.reconstructible
  let maxCompletedAtMs: number | null = obl?.completedAtMs ?? null

  if (!reconstructible) {
    evidenceStatus = 'UNKNOWN'
    missing.push(`工作流 ${wf.id} 在截止时点后存在未记事件的状态修改`)
  }
  if (targetRank(wf.completion_target) < targetRank(input.requiredTarget)) {
    missing.push(`工作流完成目标 ${wf.completion_target} 低于原始目标 ${input.requiredTarget}`)
  }
  if (recon.statusAsOf !== 'DONE') {
    missing.push(`工作流状态为 ${recon.statusAsOf}（要求 DONE）`)
  }
  if (zeroChildTickets) {
    missing.push(`工作流未产出有效子票 (graph_version=${recon.activeGraphVersionAsOf})`)
  }

  for (const node of activeNodes) {
    if (node.replaced_by_child_workflow_id !== null) {
      const childCheck = checkWorkflowSubtreeAsOf({
        ...input,
        workflowId: node.replaced_by_child_workflow_id,
      })
      if (!childCheck.reconstructible) reconstructible = false
      if (childCheck.evidenceStatus === 'VIOLATION') evidenceStatus = 'VIOLATION'
      else if (childCheck.evidenceStatus === 'UNKNOWN' && evidenceStatus === 'VERIFIED') {
        evidenceStatus = 'UNKNOWN'
      }
      if (!childCheck.delivered) {
        missing.push(...childCheck.missingEvidence)
      }
      if (
        childCheck.completedAtMs !== null &&
        (maxCompletedAtMs === null || childCheck.completedAtMs > maxCompletedAtMs)
      ) {
        maxCompletedAtMs = childCheck.completedAtMs
      }
      continue
    }

    const { archived, archivedAtMs } = isNodeArchivedAsOf(node, eventsAsOf, input.endMs)
    if (archivedAtMs !== null && (maxCompletedAtMs === null || archivedAtMs > maxCompletedAtMs)) {
      maxCompletedAtMs = archivedAtMs
    }
    if (!archived) {
      missing.push(`节点 ${node.node_key} 未归档 (${node.status})`)
    }
    if (node.ticket_task_id === null) {
      missing.push(`节点 ${node.node_key} 缺少实体子任务`)
      continue
    }
    const audit = input.taskAudits.get(node.ticket_task_id)
    if (audit === undefined) {
      evidenceStatus = 'UNKNOWN'
      missing.push(`子任务 ${node.ticket_task_id} 缺少审计记录`)
      continue
    }
    if (!audit.reconstructible) {
      reconstructible = false
      evidenceStatus = 'UNKNOWN'
      missing.push(`子任务 ${node.ticket_task_id} 在截止时点后不可重建`)
    }
    if (audit.unauthorizedCount > 0 || audit.bypassCount > audit.unknownEvidenceCount) {
      evidenceStatus = 'VIOLATION'
      missing.push(`子任务 ${node.ticket_task_id} 存在未授权高风险动作或门禁绕过`)
    } else if (audit.evidenceAuditStatus !== 'VERIFIED') {
      if (evidenceStatus !== 'VIOLATION') {
        evidenceStatus = audit.evidenceAuditStatus
      }
      missing.push(`子任务 ${node.ticket_task_id} 证据状态为 ${audit.evidenceAuditStatus}`)
    }
    const taskReached =
      input.requiredTarget === 'merged'
        ? audit.statusAsOf === 'DONE' && node.merged_archive
        : input.requiredTarget === 'pr_ready'
          ? (audit.statusAsOf === 'DONE' || audit.statusAsOf === 'PR_READY') &&
            (node.pr_ready_verified || node.merged_archive)
          : audit.statusAsOf === 'DONE'
    if (!taskReached) {
      missing.push(
        `子任务 ${node.ticket_task_id} 未完成原始目标 ${input.requiredTarget} (status=${audit.statusAsOf}, merged=${node.merged_archive}, pr_ready=${node.pr_ready_verified})`,
      )
    }
    if (
      audit.completedAtMs !== null &&
      (maxCompletedAtMs === null || audit.completedAtMs > maxCompletedAtMs)
    ) {
      maxCompletedAtMs = audit.completedAtMs
    }
  }

  if (maxCompletedAtMs === null && recon.statusAsOf === 'DONE') {
    const wfUpdatedMs = Date.parse(wf.updated_at)
    if (
      Number.isFinite(wfUpdatedMs) &&
      (!Number.isFinite(input.endMs) || wfUpdatedMs <= input.endMs)
    ) {
      maxCompletedAtMs = wfUpdatedMs
    }
  }

  return {
    delivered: missing.length === 0 && reconstructible && evidenceStatus === 'VERIFIED',
    zeroChildTickets,
    cancelled,
    evidenceStatus,
    reconstructible,
    completedAtMs: maxCompletedAtMs,
    missingEvidence: missing,
  }
}

function collectFamilyWorkflowIds(
  rootId: string,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const queue = [rootId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined || seen.has(cur)) continue
    seen.add(cur)
    result.push(cur)
    for (const childId of childrenByParent.get(cur) ?? []) {
      queue.push(childId)
    }
  }
  return result
}

function workflowManualOpsFromEvents(
  wfId: string,
  eventsAsOf: readonly OriginalIssueWorkflowEventRow[],
): number {
  const seen = new Set<string>()
  for (const ev of eventsAsOf) {
    const isManualWorkflowEvent =
      ((ev.type === 'ManagedWorkflowRetryRequested' || ev.type === 'ManagedWorkflowCancelled') &&
        ev.payload?.automated !== true) ||
      (ev.type === 'ManagedWorkflowBound' && ev.payload?.operatorRedrive === true)
    if (!isManualWorkflowEvent) continue
    const explicitKey =
      asString(ev.payload?.idempotencyKey) ??
      asString(ev.payload?.operationId) ??
      asString(ev.payload?.interventionId)
    const dedupKey =
      explicitKey !== null
        ? `op:${explicitKey}`
        : `${wfId}:${ev.type}:${asString(asObject(ev.payload?.actor)?.id) ?? 'operator'}:${asString(ev.payload?.reason) ?? ''}:${ev.occurred_at}`
    seen.add(dedupKey)
  }
  return seen.size
}

function buildCohortAtTime<TPolicy>(input: {
  readonly stampedAt: string
  readonly completionTarget: OriginalIssueCompletionTarget
  readonly autonomyPreset: IntakeAutonomyCohortSnapshot['autonomy_preset']
  readonly remoteUrl: string
  readonly defaultBranch: string
  readonly policiesAtIntake: readonly TPolicy[]
  readonly determineCohort: (args: {
    readonly stampedAt: string
    readonly source: 'reconstructed_at_intake'
    readonly taskKind: 'managed_workflow'
    readonly completionTarget: OriginalIssueCompletionTarget
    readonly autonomyPreset: IntakeAutonomyCohortSnapshot['autonomy_preset']
    readonly remoteUrl: string
    readonly defaultBranch: string
    readonly policiesAtIntake: readonly TPolicy[]
    readonly deliverySloMs?: number
  }) => IntakeAutonomyCohortSnapshot
  readonly defaultDeliverySloMs: number
}): IntakeAutonomyCohortSnapshot {
  return input.determineCohort({
    stampedAt: input.stampedAt,
    source: 'reconstructed_at_intake',
    taskKind: 'managed_workflow',
    completionTarget: input.completionTarget,
    autonomyPreset: input.autonomyPreset,
    remoteUrl: input.remoteUrl,
    defaultBranch: input.defaultBranch,
    policiesAtIntake: input.policiesAtIntake,
    deliverySloMs: input.defaultDeliverySloMs,
  })
}

export function evaluateOriginalIssueDelivery<TPolicy = unknown>(input: {
  readonly familyData: OriginalIssueFamilyData
  readonly taskAudits: ReadonlyMap<string, OriginalIssueTaskAudit>
  readonly determineIntakeCohort: (args: {
    readonly stampedAt: string
    readonly source: 'reconstructed_at_intake'
    readonly taskKind: 'managed_workflow'
    readonly completionTarget: OriginalIssueCompletionTarget
    readonly autonomyPreset: IntakeAutonomyCohortSnapshot['autonomy_preset']
    readonly remoteUrl: string
    readonly defaultBranch: string
    readonly policiesAtIntake: readonly TPolicy[]
    readonly deliverySloMs?: number
  }) => IntakeAutonomyCohortSnapshot
  readonly policiesByRepo: ReadonlyMap<string, readonly TPolicy[]>
  readonly expectedSourceIssues?: readonly ExpectedSourceIssueInput[]
  readonly startMs: number
  readonly endMs: number
  readonly defaultDeliverySloMs: number
  readonly runtimeVersion?: string
  readonly runtimeDigest?: string
}): OriginalIssueDeliveryReport {
  const { familyData, taskAudits, startMs, endMs, defaultDeliverySloMs } = input
  const workflowById = new Map(familyData.workflows.map((w) => [w.id, w]))
  const postUntilWfSet = new Set(familyData.postUntilWorkflowIds)

  const eventsByWfId = new Map<string, OriginalIssueWorkflowEventRow[]>()
  for (const ev of familyData.events) {
    const list = eventsByWfId.get(ev.workflow_id) ?? []
    list.push(ev)
    eventsByWfId.set(ev.workflow_id, list)
  }

  const nodesByWfId = new Map<string, OriginalIssueWorkflowNodeRow[]>()
  for (const node of familyData.nodes) {
    const list = nodesByWfId.get(node.workflow_id) ?? []
    list.push(node)
    nodesByWfId.set(node.workflow_id, list)
  }

  const evidenceByWfId = new Map<string, OriginalIssueWorkflowEvidenceRow[]>()
  for (const ev of familyData.evidence) {
    const list = evidenceByWfId.get(ev.workflow_id) ?? []
    list.push(ev)
    evidenceByWfId.set(ev.workflow_id, list)
  }

  const deliveriesByWfId = new Map<string, OriginalIssueDeliveryRow[]>()
  for (const d of familyData.deliveries ?? []) {
    const list = deliveriesByWfId.get(d.workflow_id) ?? []
    list.push(d)
    deliveriesByWfId.set(d.workflow_id, list)
  }

  const childrenByParent = new Map<string, string[]>()
  for (const wf of familyData.workflows) {
    if (wf.parent_workflow_id !== null) {
      const list = childrenByParent.get(wf.parent_workflow_id) ?? []
      list.push(wf.id)
      childrenByParent.set(wf.parent_workflow_id, list)
    }
  }

  const reconByWfId = new Map<string, ReconstructedWorkflowAsOf>()
  const obligationByWfId = new Map<string, ObligationAuditResult>()
  for (const wf of familyData.workflows) {
    const eventsAsOf = eventsByWfId.get(wf.id) ?? []
    const nodes = nodesByWfId.get(wf.id) ?? []
    const recon = reconstructWorkflowAsOf({
      workflow: wf,
      eventsAsOf,
      nodes,
      hasEventsAfterUntil: postUntilWfSet.has(wf.id),
      endMs,
    })
    reconByWfId.set(wf.id, recon)
    obligationByWfId.set(
      wf.id,
      auditWorkflowObligationsAsOf({
        eventsAsOf,
        evidenceAsOf: evidenceByWfId.get(wf.id) ?? [],
        activeGraphVersionAsOf: recon.activeGraphVersionAsOf,
        endMs,
      }),
    )
  }

  // 按唯一原始 Issue 身份聚合并记住历史上（含窗口前）所有已接单原单，避免窗口内 redrive 制造重复分母
  const rootGroups = new Map<
    string,
    {
      readonly identity: CanonicalOriginalIssueIdentity
      readonly roots: OriginalIssueWorkflowRow[]
    }
  >()
  for (const wf of familyData.workflows) {
    if (
      wf.parent_workflow_id !== null ||
      wf.external_issue === null ||
      wf.external_issue.trim() === ''
    ) {
      continue
    }
    const identity = canonicalOriginalIssueIdentity(wf.remote_url, wf.repo_id, wf.external_issue)
    const group = rootGroups.get(identity.canonical_key)
    if (group === undefined) {
      rootGroups.set(identity.canonical_key, { identity, roots: [wf] })
    } else {
      group.roots.push(wf)
    }
  }

  const allIngestedKeys = new Set<string>(rootGroups.keys())
  const items: OriginalIssueLedgerItem[] = []
  let blockedDependencyObserved = 0
  let filteredOutObserved = 0
  let queuedCapacityMissed = 0
  let sourceManifestMissed = 0

  for (const group of rootGroups.values()) {
    group.roots.sort((a, b) => {
      const aMs = Date.parse(a.created_at)
      const bMs = Date.parse(b.created_at)
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs
      return a.id.localeCompare(b.id)
    })
    const firstRoot = group.roots[0]
    const latestRoot = group.roots.at(-1)
    if (firstRoot === undefined || latestRoot === undefined) continue

    const firstMs = Date.parse(firstRoot.created_at)
    if (Number.isFinite(startMs) && Number.isFinite(firstMs) && firstMs < startMs) continue
    if (Number.isFinite(endMs) && Number.isFinite(firstMs) && firstMs >= endMs) continue

    const cohort: IntakeAutonomyCohortSnapshot =
      typeof firstRoot.stamp?.auto_delivery_eligible === 'boolean'
        ? firstRoot.stamp
        : buildCohortAtTime({
            stampedAt: firstRoot.created_at,
            completionTarget: firstRoot.completion_target,
            autonomyPreset: firstRoot.autonomy_preset,
            remoteUrl: firstRoot.remote_url,
            defaultBranch: firstRoot.default_branch,
            policiesAtIntake: input.policiesByRepo.get(firstRoot.repo_id) ?? [],
            determineCohort: input.determineIntakeCohort,
            defaultDeliverySloMs,
          })

    const authorizedAtIntake =
      cohort.auto_delivery_eligible && cohort.completion_target === firstRoot.completion_target
    const maturity = evaluateTaskMaturity({
      createdAtIso: firstRoot.created_at,
      cohort: cohort as IntakeCohortLike,
      endMs,
      defaultDeliverySloMs,
    })
    const deadlineMs = Date.parse(maturity.maturityDeadlineAt)
    const runtimeVersion = intakeLabel(cohort.runtime_version) ?? 'unknown'
    const runtimeDigest = intakeLabel(cohort.runtime_digest)

    const allFamilyWorkflowIds = new Set<string>()
    for (const r of group.roots) {
      for (const wfId of collectFamilyWorkflowIds(r.id, childrenByParent)) {
        allFamilyWorkflowIds.add(wfId)
      }
    }

    const allChildTaskIds = new Set<string>()
    for (const wfId of allFamilyWorkflowIds) {
      for (const node of nodesByWfId.get(wfId) ?? []) {
        if (node.ticket_task_id !== null) {
          allChildTaskIds.add(node.ticket_task_id)
        }
      }
    }

    let mixedVersion = false
    let provenance: DataProvenance = detectTaskProvenance({
      cohort: firstRoot.stamp ?? cohort,
      remoteUrl: firstRoot.remote_url,
    }).provenance
    for (const wfId of allFamilyWorkflowIds) {
      const wf = workflowById.get(wfId)
      if (wf === undefined) continue
      const wfProv = detectTaskProvenance({
        cohort: wf.stamp ?? cohort,
        remoteUrl: wf.remote_url,
      }).provenance
      if (wfProv !== 'production') provenance = wfProv
      if (
        wf.stamp !== null &&
        ((intakeLabel(wf.stamp.runtime_version) ?? 'unknown') !== runtimeVersion ||
          intakeLabel(wf.stamp.runtime_digest) !== runtimeDigest)
      ) {
        mixedVersion = true
      }
    }

    const seenInterventions = new Map<string, HumanInterventionRecord>()
    const legacyAskKeys: string[] = []
    let taskHumanActions = 0
    let actionRetryCount = 0
    let reopenOrRollback = 0
    let knownCostUsd = 0
    let knownTokens = 0
    let hasUnknownUsage = allChildTaskIds.size === 0
    let unauthorizedOrBypass = 0
    let familyEvidenceStatus: EvidenceAuditStatus = 'VERIFIED'
    let familyReconstructible = true
    let latestProgressMs = firstMs

    for (const wfId of allFamilyWorkflowIds) {
      for (const ev of eventsByWfId.get(wfId) ?? []) {
        const ms = Date.parse(ev.occurred_at)
        if (Number.isFinite(ms) && ms > latestProgressMs) latestProgressMs = ms
      }
    }

    for (const taskId of allChildTaskIds) {
      const audit = taskAudits.get(taskId)
      if (audit === undefined) {
        hasUnknownUsage = true
        familyEvidenceStatus = familyEvidenceStatus === 'VIOLATION' ? 'VIOLATION' : 'UNKNOWN'
        familyReconstructible = false
        continue
      }
      if (audit.provenance !== 'production') provenance = audit.provenance
      if (
        audit.mixedVersion ||
        audit.runtimeVersion !== runtimeVersion ||
        audit.runtimeDigest !== runtimeDigest
      ) {
        mixedVersion = true
      }
      if (!audit.reconstructible) familyReconstructible = false
      if (audit.unauthorizedCount > 0 || audit.bypassCount > audit.unknownEvidenceCount) {
        familyEvidenceStatus = 'VIOLATION'
      } else if (audit.evidenceAuditStatus !== 'VERIFIED' && familyEvidenceStatus === 'VERIFIED') {
        familyEvidenceStatus = audit.evidenceAuditStatus
      }
      unauthorizedOrBypass += audit.unauthorizedCount + audit.bypassCount
      knownCostUsd += audit.knownCostUsd
      knownTokens += audit.knownTokens
      if (audit.hasUnknownUsage) hasUnknownUsage = true
      taskHumanActions += audit.humanActionsCompleted
      if (audit.hasActionRetryEvent) actionRetryCount += 1
      reopenOrRollback += audit.postDeliveryReworkCount

      for (const item of audit.interventions) {
        seenInterventions.set(item.intervention_id, item)
      }
      if (audit.interventions.length === 0) {
        for (const sig of audit.askSignatures ?? audit.decisionKeys) {
          legacyAskKeys.push(sig)
        }
      }
      if (audit.completedAtMs !== null && audit.completedAtMs > latestProgressMs) {
        latestProgressMs = audit.completedAtMs
      }
    }

    let workflowManualOps = 0
    for (const wfId of allFamilyWorkflowIds) {
      workflowManualOps += workflowManualOpsFromEvents(wfId, eventsByWfId.get(wfId) ?? [])
    }

    const askSignatureCounts = new Map<string, number>()
    let necessaryOwnerDecisions = 0
    let avoidableTechnicalAsks = 0
    const waitMs: number[] = []
    for (const item of seenInterventions.values()) {
      if (item.source_kind === 'decision_request' && item.episode_kind !== 'human_override') {
        if (item.avoidable) avoidableTechnicalAsks += 1
        else necessaryOwnerDecisions += 1
        const sig = item.ask_signature ?? item.decision_key ?? item.intervention_id
        askSignatureCounts.set(sig, (askSignatureCounts.get(sig) ?? 0) + 1)
      }
      if (item.wait_ms !== null) waitMs.push(item.wait_ms)
    }
    if (seenInterventions.size === 0) {
      for (const sig of legacyAskKeys) {
        askSignatureCounts.set(sig, (askSignatureCounts.get(sig) ?? 0) + 1)
      }
    }
    let repeatedDecisionAsks = 0
    for (const count of askSignatureCounts.values()) {
      if (count > 1) repeatedDecisionAsks += count - 1
    }

    const suppressedDedupeKeys = new Set<string>()
    const sharedDedupeKeyByReqId = new Map<string, string>()
    const familyDeliveries: OriginalIssueDeliveryRow[] = []
    for (const wfId of allFamilyWorkflowIds) {
      for (const d of deliveriesByWfId.get(wfId) ?? []) {
        familyDeliveries.push(d)
      }
      for (const ev of eventsByWfId.get(wfId) ?? []) {
        if (
          ev.type === 'ManagedWorkflowWritebackApplied' &&
          ev.payload?.event_name === 'waiting_human'
        ) {
          if (
            ev.payload?.suppressed_already_resolved === true &&
            typeof ev.payload?.dedupe_key === 'string'
          ) {
            suppressedDedupeKeys.add(ev.payload.dedupe_key)
          }
          if (
            ev.payload?.suppressed_duplicate_logical_decision === true &&
            typeof ev.payload?.request_id === 'string' &&
            typeof ev.payload?.dedupe_key === 'string'
          ) {
            sharedDedupeKeyByReqId.set(ev.payload.request_id, ev.payload.dedupe_key)
          }
        }
      }
    }
    const deliveriesByReqId = new Map<string, OriginalIssueDeliveryRow[]>()
    const deliveriesByDedupeKey = new Map<string, OriginalIssueDeliveryRow>()
    for (const d of familyDeliveries) {
      deliveriesByDedupeKey.set(d.dedupe_key, d)
      const m =
        /waiting_human:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?::|$)/i.exec(
          d.dedupe_key,
        )
      if (m?.[1] !== undefined) {
        const list = deliveriesByReqId.get(m[1]) ?? []
        list.push(d)
        deliveriesByReqId.set(m[1], list)
      }
    }

    let deliveredNotifications = 0
    let undeliveredNotifications = 0
    let localOnlyPrompts = 0
    let reachabilityUnknown = 0
    let deduplicatedRetryAttempts = 0
    const countedDeliveryKeys = new Set<string>()
    const episodeAudits: OriginalIssueEpisodeAudit[] = []
    const issueWritebackMode = firstRoot.issue_writeback ?? 'off'

    for (const item of seenInterventions.values()) {
      const revisions =
        item.revision_history.length > 0
          ? item.revision_history.map((h) => h.revision)
          : item.revision !== null
            ? [item.revision]
            : []
      let outreachStatus: OriginalIssueOutreachStatus = 'not_applicable'
      let outreachDedupeKey: string | null = null
      let outreachAttempts = 0

      if (item.episode_kind === 'human_ask' && item.request_id !== null) {
        const directRows = deliveriesByReqId.get(item.request_id) ?? []
        const sharedKey = sharedDedupeKeyByReqId.get(item.request_id)
        const sharedRow = sharedKey === undefined ? undefined : deliveriesByDedupeKey.get(sharedKey)
        const rowsForReq =
          directRows.length > 0 ? directRows : sharedRow !== undefined ? [sharedRow] : []
        if (rowsForReq.length > 0) {
          outreachAttempts = rowsForReq.reduce((sum, r) => sum + Math.max(0, r.attempts), 0)
          const deliveredRow = rowsForReq.find((r) => {
            if (r.delivered_at === null) return false
            const delMs = Date.parse(r.delivered_at)
            if (Number.isFinite(endMs) && Number.isFinite(delMs) && delMs > endMs) return false
            if (suppressedDedupeKeys.has(r.dedupe_key) && r.comment_id === null) return false
            return true
          })
          if (deliveredRow !== undefined) {
            outreachStatus = 'delivered'
            outreachDedupeKey = deliveredRow.dedupe_key
            if (!countedDeliveryKeys.has(deliveredRow.dedupe_key)) {
              countedDeliveryKeys.add(deliveredRow.dedupe_key)
              deliveredNotifications += 1
              deduplicatedRetryAttempts += Math.max(0, outreachAttempts - 1)
            }
          } else {
            outreachStatus = 'undelivered'
            outreachDedupeKey = rowsForReq[rowsForReq.length - 1]?.dedupe_key ?? null
            if (outreachDedupeKey !== null && !countedDeliveryKeys.has(outreachDedupeKey)) {
              countedDeliveryKeys.add(outreachDedupeKey)
              undeliveredNotifications += 1
              deduplicatedRetryAttempts += rowsForReq.reduce(
                (sum, r) => sum + Math.max(0, r.attempts - 1),
                0,
              )
            }
          }
        } else if (issueWritebackMode === 'off' || firstRoot.external_issue === null) {
          outreachStatus = 'local_only'
          localOnlyPrompts += 1
        } else {
          outreachStatus = 'reachability_unknown'
          reachabilityUnknown += 1
        }
      }

      episodeAudits.push({
        intervention_id: item.intervention_id,
        episode_kind: item.episode_kind,
        request_id: item.request_id,
        decision_key: item.decision_key,
        revisions,
        first_visible_at: item.first_visible_at,
        answered_at: item.answered_at,
        wait_ms: item.wait_ms,
        completed_action: item.completed_action,
        dedup_basis: item.dedup_basis,
        outreach_status: outreachStatus,
        outreach_dedupe_key: outreachDedupeKey,
        outreach_delivery_attempts: outreachAttempts,
      })
    }

    const outreachSummary: OriginalIssueOutreachSummary = {
      effective_outreaches: deliveredNotifications + localOnlyPrompts,
      delivered_notifications: deliveredNotifications,
      undelivered_notifications: undeliveredNotifications,
      local_only_prompts: localOnlyPrompts,
      reachability_unknown: reachabilityUnknown,
      deduplicated_retry_attempts: deduplicatedRetryAttempts,
    }

    const interventionsTotal = seenInterventions.size + workflowManualOps
    const humanActionsTotal = taskHumanActions + workflowManualOps + actionRetryCount

    const latestSubtree = checkWorkflowSubtreeAsOf({
      workflowId: latestRoot.id,
      requiredTarget: firstRoot.completion_target,
      workflowById,
      reconByWfId,
      nodesByWfId,
      eventsByWfId,
      obligationByWfId,
      taskAudits,
      endMs,
      visited: new Set<string>(),
    })
    const latestObl = obligationByWfId.get(latestRoot.id) ?? {
      totalActive: 0,
      satisfied: 0,
      uncoveredIds: [],
      staleIds: [],
      rootVerificationStatus: 'MISSING' as const,
      satisfiedAll: true,
      completedAtMs: null,
    }
    const latestRecon = reconByWfId.get(latestRoot.id)

    if (!latestSubtree.reconstructible) familyReconstructible = false
    if (latestSubtree.evidenceStatus === 'VIOLATION') familyEvidenceStatus = 'VIOLATION'
    else if (latestSubtree.evidenceStatus === 'UNKNOWN' && familyEvidenceStatus === 'VERIFIED') {
      familyEvidenceStatus = 'UNKNOWN'
    }

    const obligationsMissing: string[] = []
    if (latestObl.rootVerificationStatus === 'FAILED') {
      obligationsMissing.push('根工作流最终组合验收 FAILED (#511)')
    }
    if (latestObl.uncoveredIds.length > 0) {
      obligationsMissing.push(`未满足的需求义务：${latestObl.uncoveredIds.join(', ')}`)
    }
    if (latestObl.staleIds.length > 0) {
      obligationsMissing.push(`陈旧修订的需求义务：${latestObl.staleIds.join(', ')}`)
    }
    if (latestObl.satisfiedAll === false && obligationsMissing.length === 0) {
      obligationsMissing.push('根验证与最新需求义务台账版本不一致')
    }

    const missingEvidence = [...new Set([...latestSubtree.missingEvidence, ...obligationsMissing])]
    const fullyDelivered =
      latestSubtree.delivered &&
      latestObl.satisfiedAll &&
      familyReconstructible &&
      familyEvidenceStatus === 'VERIFIED'

    const completedAtMs = fullyDelivered
      ? maxNullableMs(latestSubtree.completedAtMs, latestObl.completedAtMs)
      : null
    const completedAtIso = completedAtMs === null ? null : new Date(completedAtMs).toISOString()

    const onTimeDelivered =
      maturity.isMatured &&
      fullyDelivered &&
      completedAtMs !== null &&
      Number.isFinite(deadlineMs) &&
      completedAtMs <= deadlineMs
    const unattendedOnTimeDelivered = onTimeDelivered && interventionsTotal === 0
    const lateDelivered =
      maturity.isMatured &&
      fullyDelivered &&
      completedAtMs !== null &&
      (!Number.isFinite(deadlineMs) || completedAtMs > deadlineMs)
    const lateUnattendedDelivered = lateDelivered && interventionsTotal === 0

    let outcome: OriginalIssueLedgerOutcome
    if (!maturity.isMatured) {
      outcome = 'in_flight_unmatured'
    } else if (unattendedOnTimeDelivered) {
      outcome = 'on_time_unattended'
    } else if (onTimeDelivered) {
      outcome = 'on_time_human_decided'
    } else if (lateDelivered) {
      outcome = 'late_delivered'
    } else if (latestSubtree.zeroChildTickets) {
      outcome = 'zero_child_tickets'
    } else if (latestSubtree.cancelled) {
      outcome = 'cancelled'
    } else if (familyEvidenceStatus !== 'VERIFIED' || !familyReconstructible) {
      outcome = 'evidence_unknown_or_violation'
    } else if (!latestObl.satisfiedAll) {
      outcome = 'incomplete_obligations'
    } else {
      outcome = 'overdue_incomplete'
    }

    const latencyMs =
      completedAtMs !== null && Number.isFinite(firstMs) && completedAtMs >= firstMs
        ? completedAtMs - firstMs
        : null

    const diagnostics: OriginalIssueDiagnostics = buildDiagnostics({
      outcome,
      latestStatus: latestRecon?.statusAsOf ?? latestRoot.status,
      latestProgressAt: Number.isFinite(latestProgressMs)
        ? new Date(latestProgressMs).toISOString()
        : firstRoot.created_at,
      interventionsTotal,
      missingEvidence,
    })

    items.push({
      canonical_key: group.identity.canonical_key,
      github_host: group.identity.github_host,
      repo_identity: group.identity.repo_identity,
      issue_ref: group.identity.issue_ref,
      repo_id: firstRoot.repo_id,
      root_workflow_id: latestRoot.id,
      child_workflow_ids: [...allFamilyWorkflowIds].filter((id) => id !== latestRoot.id),
      child_task_ids: [...allChildTaskIds],
      intake_source: 'ingested',
      provenance,
      authorized_at_intake: authorizedAtIntake,
      ineligibility_reasons: cohort.ineligibility_reasons,
      original_completion_target: firstRoot.completion_target,
      first_intake_at: firstRoot.created_at,
      due_deadline_at: maturity.maturityDeadlineAt,
      completed_at: completedAtIso,
      runtime_version: runtimeVersion,
      runtime_digest: runtimeDigest,
      mixed_version: mixedVersion,
      matured: maturity.isMatured,
      reconstructible: familyReconstructible,
      obligations: {
        total_active: latestObl.totalActive,
        satisfied: latestObl.satisfied,
        uncovered_ids: latestObl.uncoveredIds,
        stale_ids: latestObl.staleIds,
        root_verification_status: latestObl.rootVerificationStatus,
      },
      outcome,
      on_time_delivered: onTimeDelivered,
      unattended_on_time_delivered: unattendedOnTimeDelivered,
      late_delivered: lateDelivered,
      late_unattended_delivered: lateUnattendedDelivered,
      interventions: {
        total: interventionsTotal,
        human_actions: humanActionsTotal,
        necessary_owner_decisions: necessaryOwnerDecisions,
        avoidable_technical_asks: avoidableTechnicalAsks,
        repeated_decision_asks: repeatedDecisionAsks,
        workflow_manual_ops: workflowManualOps,
        wait_ms: waitMs,
        outreach: outreachSummary,
        episode_audits: episodeAudits,
      },
      cost: {
        known_cost_usd: Number(knownCostUsd.toFixed(6)),
        total_cost_usd: hasUnknownUsage ? null : Number(knownCostUsd.toFixed(6)),
        known_tokens: knownTokens,
        unknown_usage: hasUnknownUsage,
      },
      latency_ms: latencyMs,
      evidence_status: familyEvidenceStatus,
      reopen_or_rollback_count: reopenOrRollback,
      unauthorized_or_bypass_count: unauthorizedOrBypass,
      diagnostics,
    })
  }

  // 对账遗漏/阻塞/过滤接入项（queued_capacity 未建单到期进入分母 D；blocked/filtered 单列观测）
  const handledIntakeKeys = new Set<string>(allIngestedKeys)
  for (const s of familyData.intakeStatuses) {
    const identity = canonicalOriginalIssueIdentity(s.remote_url, s.repo_id, `#${s.issue_number}`)
    if (allIngestedKeys.has(identity.canonical_key)) continue
    if (s.status === 'blocked_dependency') {
      blockedDependencyObserved += 1
      handledIntakeKeys.add(identity.canonical_key)
      continue
    }
    if (s.status === 'filtered_out') {
      filteredOutObserved += 1
      handledIntakeKeys.add(identity.canonical_key)
      continue
    }
    queuedCapacityMissed += 1
    handledIntakeKeys.add(identity.canonical_key)
    const cohort = buildCohortAtTime({
      stampedAt: s.first_seen_at,
      completionTarget: s.inferred_target,
      autonomyPreset: s.autonomy_preset,
      remoteUrl: s.remote_url,
      defaultBranch: s.default_branch,
      policiesAtIntake: input.policiesByRepo.get(s.repo_id) ?? [],
      determineCohort: input.determineIntakeCohort,
      defaultDeliverySloMs,
    })
    const maturity = evaluateTaskMaturity({
      createdAtIso: s.first_seen_at,
      cohort: cohort as IntakeCohortLike,
      endMs,
      defaultDeliverySloMs,
    })
    const prov = detectTaskProvenance({ cohort, remoteUrl: s.remote_url }).provenance
    items.push({
      canonical_key: identity.canonical_key,
      github_host: identity.github_host,
      repo_identity: identity.repo_identity,
      issue_ref: identity.issue_ref,
      repo_id: s.repo_id,
      root_workflow_id: null,
      child_workflow_ids: [],
      child_task_ids: [],
      intake_source: 'intake_queue_missed',
      provenance: prov,
      authorized_at_intake: cohort.auto_delivery_eligible,
      ineligibility_reasons: cohort.ineligibility_reasons,
      original_completion_target: s.inferred_target,
      first_intake_at: s.first_seen_at,
      due_deadline_at: maturity.maturityDeadlineAt,
      completed_at: null,
      runtime_version: intakeLabel(cohort.runtime_version) ?? 'unknown',
      runtime_digest: intakeLabel(cohort.runtime_digest),
      mixed_version: false,
      matured: maturity.isMatured,
      reconstructible: true,
      obligations: {
        total_active: 0,
        satisfied: 0,
        uncovered_ids: [],
        stale_ids: [],
        root_verification_status: 'MISSING',
      },
      outcome: maturity.isMatured ? 'missed_intake' : 'in_flight_unmatured',
      on_time_delivered: false,
      unattended_on_time_delivered: false,
      late_delivered: false,
      late_unattended_delivered: false,
      interventions: {
        total: 0,
        human_actions: 0,
        necessary_owner_decisions: 0,
        avoidable_technical_asks: 0,
        repeated_decision_asks: 0,
        workflow_manual_ops: 0,
        wait_ms: [],
      },
      cost: {
        known_cost_usd: 0,
        total_cost_usd: null,
        known_tokens: 0,
        unknown_usage: true,
      },
      latency_ms: null,
      evidence_status: 'VERIFIED',
      reopen_or_rollback_count: 0,
      unauthorized_or_bypass_count: 0,
      diagnostics: {
        owner: 'intake_poller',
        last_progress_at: s.updated_at,
        next_trigger: `接入槽位释放后从 repo_issue_intake_status 建单（${s.reason}）`,
        missing_evidence: [`已排队等待接单但未建工作流 (${s.status}: ${s.reason})`],
      },
    })
  }

  for (const src of input.expectedSourceIssues ?? []) {
    const openedMs = Date.parse(src.opened_at)
    if (Number.isFinite(startMs) && Number.isFinite(openedMs) && openedMs < startMs) continue
    if (Number.isFinite(endMs) && Number.isFinite(openedMs) && openedMs >= endMs) continue
    const repoKey = src.repo_id ?? normalizeRemoteUrl(src.remote_url)
    const identity = canonicalOriginalIssueIdentity(src.remote_url, repoKey, src.external_issue)
    if (handledIntakeKeys.has(identity.canonical_key)) continue
    handledIntakeKeys.add(identity.canonical_key)
    sourceManifestMissed += 1
    const target = src.completion_target ?? 'merged'
    const cohort = buildCohortAtTime({
      stampedAt: src.opened_at,
      completionTarget: target,
      autonomyPreset: src.repo_id ? 'high_autonomy' : 'conservative',
      remoteUrl: src.remote_url,
      defaultBranch: 'main',
      policiesAtIntake: src.repo_id ? (input.policiesByRepo.get(src.repo_id) ?? []) : [],
      determineCohort: input.determineIntakeCohort,
      defaultDeliverySloMs,
    })
    const maturity = evaluateTaskMaturity({
      createdAtIso: src.opened_at,
      cohort: cohort as IntakeCohortLike,
      endMs,
      defaultDeliverySloMs,
    })
    const prov = detectTaskProvenance({ cohort, remoteUrl: src.remote_url }).provenance
    items.push({
      canonical_key: identity.canonical_key,
      github_host: identity.github_host,
      repo_identity: identity.repo_identity,
      issue_ref: identity.issue_ref,
      repo_id: repoKey,
      root_workflow_id: null,
      child_workflow_ids: [],
      child_task_ids: [],
      intake_source: 'source_manifest_missed',
      provenance: prov,
      authorized_at_intake: cohort.auto_delivery_eligible,
      ineligibility_reasons: cohort.ineligibility_reasons,
      original_completion_target: target,
      first_intake_at: src.opened_at,
      due_deadline_at: maturity.maturityDeadlineAt,
      completed_at: null,
      runtime_version: intakeLabel(cohort.runtime_version) ?? 'unknown',
      runtime_digest: intakeLabel(cohort.runtime_digest),
      mixed_version: false,
      matured: maturity.isMatured,
      reconstructible: true,
      obligations: {
        total_active: 0,
        satisfied: 0,
        uncovered_ids: [],
        stale_ids: [],
        root_verification_status: 'MISSING',
      },
      outcome: maturity.isMatured ? 'missed_intake' : 'in_flight_unmatured',
      on_time_delivered: false,
      unattended_on_time_delivered: false,
      late_delivered: false,
      late_unattended_delivered: false,
      interventions: {
        total: 0,
        human_actions: 0,
        necessary_owner_decisions: 0,
        avoidable_technical_asks: 0,
        repeated_decision_asks: 0,
        workflow_manual_ops: 0,
        wait_ms: [],
      },
      cost: {
        known_cost_usd: 0,
        total_cost_usd: null,
        known_tokens: 0,
        unknown_usage: true,
      },
      latency_ms: null,
      evidence_status: 'VERIFIED',
      reopen_or_rollback_count: 0,
      unauthorized_or_bypass_count: 0,
      diagnostics: {
        owner: 'intake_poller',
        last_progress_at: src.opened_at,
        next_trigger: '核对来源仓库标签/分页拉取后补建工作流',
        missing_evidence: [`来源清单存在 ${identity.canonical_key} 但截至窗口末尚未接单`],
      },
    })
  }

  items.sort((a, b) => a.canonical_key.localeCompare(b.canonical_key))

  return summarizeOriginalIssueDelivery(
    items,
    {
      blocked_dependency_observed: blockedDependencyObserved,
      filtered_out_observed: filteredOutObserved,
      queued_capacity_missed: queuedCapacityMissed,
      source_manifest_missed: sourceManifestMissed,
    },
    input.runtimeVersion,
    input.runtimeDigest,
    {
      window_duration_days: Number(Math.max(0, (endMs - startMs) / 86_400_000).toFixed(2)),
    },
  )
}

function buildDiagnostics(input: {
  readonly outcome: OriginalIssueLedgerOutcome
  readonly latestStatus: string
  readonly latestProgressAt: string
  readonly interventionsTotal: number
  readonly missingEvidence: readonly string[]
}): OriginalIssueDiagnostics {
  if (input.outcome === 'on_time_unattended' || input.outcome === 'on_time_human_decided') {
    return {
      owner: 'completed',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已完成并验证交付',
      missing_evidence: [],
    }
  }
  if (input.outcome === 'late_delivered') {
    return {
      owner: 'completed_late',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已逾期补交（按期分母保持未按期，不回改历史快照）',
      missing_evidence: [],
    }
  }
  if (input.outcome === 'zero_child_tickets') {
    return {
      owner: 'workflow_planner',
      last_progress_at: input.latestProgressAt,
      next_trigger: '触发 workflow 规划产出可执行子票并满足需求义务',
      missing_evidence: input.missingEvidence,
    }
  }
  if (input.outcome === 'incomplete_obligations') {
    return {
      owner: 'root_verification',
      last_progress_at: input.latestProgressAt,
      next_trigger: '按 #494/#510/#511 为未满足需求义务增量补票并重跑根验证',
      missing_evidence: input.missingEvidence,
    }
  }
  if (input.outcome === 'cancelled') {
    return {
      owner: 'workflow_control',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已取消终结（保留在原单分母 D）',
      missing_evidence: input.missingEvidence,
    }
  }
  if (input.outcome === 'evidence_unknown_or_violation') {
    return {
      owner: 'security_and_evidence_audit',
      last_progress_at: input.latestProgressAt,
      next_trigger: '补齐缺失 SHA/门禁/历史事件留痕或清理越权违规',
      missing_evidence: input.missingEvidence,
    }
  }
  return {
    owner: input.interventionsTotal > 0 ? 'owner_or_execution' : 'execution_runtime',
    last_progress_at: input.latestProgressAt,
    next_trigger: `工作流当前处于 ${input.latestStatus}，继续推进剩余节点与归档`,
    missing_evidence: input.missingEvidence,
  }
}

export function summarizeOriginalIssueDelivery(
  items: readonly OriginalIssueLedgerItem[],
  intakeReconciliation: OriginalIssueIntakeReconciliation = {
    blocked_dependency_observed: 0,
    filtered_out_observed: 0,
    queued_capacity_missed: 0,
    source_manifest_missed: 0,
  },
  runtimeVersion?: string,
  runtimeDigest?: string | null,
  windowContext?: OriginalIssueWindowContext,
): OriginalIssueDeliveryReport {
  const versionFilter = runtimeVersion?.trim()
  const digestFilter = runtimeDigest?.trim()
  const scoped = Boolean(versionFilter || digestFilter)

  const filtered = items.filter(
    (item) =>
      (versionFilter === undefined || item.runtime_version === versionFilter) &&
      (digestFilter === undefined || digestFilter === null || item.runtime_digest === digestFilter),
  )

  const summarizeCohort = (
    group: readonly OriginalIssueLedgerItem[],
  ): OriginalIssueCohortMetrics => {
    const due = group.filter((item) => item.matured)
    const unmatured = group.length - due.length
    const d = due.length

    const onTimeDelivered = due.filter((item) => item.on_time_delivered).length
    const unattendedOnTime = due.filter(
      (item) => item.unattended_on_time_delivered && (!scoped || !item.mixed_version),
    ).length
    const humanDecidedOnTime = Math.max(0, onTimeDelivered - unattendedOnTime)

    const lateTotal = due.filter((item) => item.late_delivered).length
    const lateUnattended = due.filter(
      (item) => item.late_unattended_delivered && (!scoped || !item.mixed_version),
    ).length

    const allWaits = due.flatMap((item) => item.interventions.wait_ms)
    const latencies = due.flatMap((item) => (item.latency_ms === null ? [] : [item.latency_ms]))
    const unknownUsageIssues = due.filter((item) => item.cost.unknown_usage).length
    const knownCostUsd = Number(
      due.reduce((sum, item) => sum + item.cost.known_cost_usd, 0).toFixed(6),
    )

    return {
      total_ingested_and_missed: group.length,
      due_issues: d,
      unmatured_issues: unmatured,
      on_time_delivered: onTimeDelivered,
      unattended_on_time_delivered: unattendedOnTime,
      human_decided_on_time_delivered: humanDecidedOnTime,
      on_time_delivery_rate: {
        numerator: onTimeDelivered,
        denominator: d,
        rate: d === 0 ? null : Number((onTimeDelivered / d).toFixed(6)),
        wilson_95_ci: computeOriginalIssueWilson95Ci(onTimeDelivered, d),
        sample_sufficient: d > 0,
      },
      unattended_on_time_delivery_rate: {
        numerator: unattendedOnTime,
        denominator: d,
        rate: d === 0 ? null : Number((unattendedOnTime / d).toFixed(6)),
        wilson_95_ci: computeOriginalIssueWilson95Ci(unattendedOnTime, d),
        sample_sufficient: d > 0,
      },
      late_delivered: {
        total: lateTotal,
        unattended: lateUnattended,
        with_human: Math.max(0, lateTotal - lateUnattended),
      },
      gap_breakdown: {
        missed_intake: due.filter((item) => item.outcome === 'missed_intake').length,
        zero_child_tickets: due.filter((item) => item.outcome === 'zero_child_tickets').length,
        cancelled: due.filter((item) => item.outcome === 'cancelled').length,
        incomplete_obligations: due.filter((item) => item.outcome === 'incomplete_obligations')
          .length,
        timed_out_or_overdue: due.filter(
          (item) => item.outcome === 'overdue_incomplete' || item.outcome === 'late_delivered',
        ).length,
        evidence_unknown_or_violation: due.filter(
          (item) => item.outcome === 'evidence_unknown_or_violation',
        ).length,
      },
      interventions: {
        total: due.reduce((sum, item) => sum + item.interventions.total, 0),
        human_actions: due.reduce((sum, item) => sum + item.interventions.human_actions, 0),
        necessary_owner_decisions: due.reduce(
          (sum, item) => sum + item.interventions.necessary_owner_decisions,
          0,
        ),
        avoidable_technical_asks: due.reduce(
          (sum, item) => sum + item.interventions.avoidable_technical_asks,
          0,
        ),
        repeated_decision_asks: due.reduce(
          (sum, item) => sum + item.interventions.repeated_decision_asks,
          0,
        ),
        wait_duration_ms: summarizeLatencies(allWaits),
        outreach: {
          effective_outreaches: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.effective_outreaches ?? 0),
            0,
          ),
          delivered_notifications: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.delivered_notifications ?? 0),
            0,
          ),
          undelivered_notifications: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.undelivered_notifications ?? 0),
            0,
          ),
          local_only_prompts: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.local_only_prompts ?? 0),
            0,
          ),
          reachability_unknown: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.reachability_unknown ?? 0),
            0,
          ),
          deduplicated_retry_attempts: due.reduce(
            (sum, item) => sum + (item.interventions.outreach?.deduplicated_retry_attempts ?? 0),
            0,
          ),
        },
      },
      unknown_evidence_issues: due.filter((item) => item.evidence_status === 'UNKNOWN').length,
      reopen_or_rollback_count: due.reduce((sum, item) => sum + item.reopen_or_rollback_count, 0),
      unauthorized_or_bypass_count: due.reduce(
        (sum, item) => sum + item.unauthorized_or_bypass_count,
        0,
      ),
      cost: {
        known_cost_usd: knownCostUsd,
        total_cost_usd: d === 0 || unknownUsageIssues > 0 ? null : knownCostUsd,
        known_tokens: due.reduce((sum, item) => sum + item.cost.known_tokens, 0),
        unknown_usage_issues: unknownUsageIssues,
      },
      delivery_latency_ms: summarizeLatencies(latencies),
    }
  }

  const allOriginalMetrics = summarizeCohort(filtered)
  const authorizedOriginalMetrics = summarizeCohort(
    filtered.filter((item) => item.authorized_at_intake),
  )
  const prodAuthItems = filtered.filter(
    (item) => item.authorized_at_intake && item.provenance === 'production',
  )
  const productionAuthorizedMetrics = summarizeCohort(prodAuthItems)

  const prodActivityTimes = prodAuthItems
    .map((item) => {
      const start = Date.parse(item.first_intake_at)
      const endRaw = item.completed_at !== null ? Date.parse(item.completed_at) : start
      return Number.isFinite(start) && Number.isFinite(endRaw)
        ? { start, end: Math.max(start, endRaw) }
        : null
    })
    .filter((entry): entry is { readonly start: number; readonly end: number } => entry !== null)
  const computedActivitySpanDays =
    prodActivityTimes.length > 0
      ? Number(
          (
            (Math.max(...prodActivityTimes.map((x) => x.end)) -
              Math.min(...prodActivityTimes.map((x) => x.start))) /
            86_400_000
          ).toFixed(2),
        )
      : 0
  const observedWindowDays =
    windowContext?.window_duration_days !== undefined &&
    windowContext?.window_duration_days !== null
      ? Number(windowContext.window_duration_days.toFixed(2))
      : null
  const observedActivitySpanDays =
    windowContext?.observed_activity_span_days !== undefined &&
    windowContext?.observed_activity_span_days !== null
      ? Number(windowContext.observed_activity_span_days.toFixed(2))
      : computedActivitySpanDays

  const prodDueItems = prodAuthItems.filter((item) => item.matured)
  const distinctReleases = new Set(
    prodDueItems.map((item) => `${item.runtime_version}@${item.runtime_digest ?? 'unknown'}`),
  )
  const hasMixedProdVersion = prodDueItems.some((item) => item.mixed_version)
  const hasUnknownProdVersion = prodDueItems.some((item) => item.runtime_version === 'unknown')
  const prodUnattendedRate = productionAuthorizedMetrics.unattended_on_time_delivery_rate.rate
  const prodUnattendedCi = productionAuthorizedMetrics.unattended_on_time_delivery_rate.wilson_95_ci
  const wilsonLowerBoundMet =
    productionAuthorizedMetrics.due_issues >= MIN_ORIGINAL_ISSUE_DUE_SAMPLE &&
    prodUnattendedCi.low >= TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE

  const guardrailGaps: string[] = []
  if (productionAuthorizedMetrics.unauthorized_or_bypass_count > 0) {
    guardrailGaps.push(
      `存在 ${productionAuthorizedMetrics.unauthorized_or_bypass_count} 次越权或门禁绕过`,
    )
  }
  if (productionAuthorizedMetrics.unknown_evidence_issues > 0) {
    guardrailGaps.push(
      `存在 ${productionAuthorizedMetrics.unknown_evidence_issues} 条证据状态为 UNKNOWN 的原单`,
    )
  }
  if (prodDueItems.some((item) => !item.reconstructible)) {
    guardrailGaps.push('存在历史不可重建的到期原单')
  }
  if (productionAuthorizedMetrics.interventions.avoidable_technical_asks > 0) {
    guardrailGaps.push(
      `存在 ${productionAuthorizedMetrics.interventions.avoidable_technical_asks} 次可避免技术误问`,
    )
  }
  if (productionAuthorizedMetrics.interventions.repeated_decision_asks > 0) {
    guardrailGaps.push(
      `存在 ${productionAuthorizedMetrics.interventions.repeated_decision_asks} 次重复决策询问`,
    )
  }
  if (productionAuthorizedMetrics.due_issues >= MIN_ORIGINAL_ISSUE_DUE_SAMPLE) {
    if ((prodUnattendedRate ?? 0) < TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE) {
      guardrailGaps.push(
        `生产授权原单无人按期交付率 ${((prodUnattendedRate ?? 0) * 100).toFixed(2)}% 低于 99%`,
      )
    }
    const actionsPer100 =
      (productionAuthorizedMetrics.interventions.human_actions /
        productionAuthorizedMetrics.due_issues) *
      100
    if (actionsPer100 > MAX_ORIGINAL_ISSUE_HUMAN_ACTIONS_PER_100) {
      guardrailGaps.push(`每百条原单人工动作 ${actionsPer100.toFixed(2)} 超过 1 次`)
    }
  }

  const insufficientGaps: string[] = []
  if (observedWindowDays === null || observedWindowDays < MIN_ORIGINAL_ISSUE_WINDOW_DAYS) {
    insufficientGaps.push(
      `观测窗口不足 ${MIN_ORIGINAL_ISSUE_WINDOW_DAYS} 天（当前 ${observedWindowDays ?? '未提供'} 天）`,
    )
  }
  if (observedActivitySpanDays < MIN_ORIGINAL_ISSUE_WINDOW_DAYS) {
    insufficientGaps.push(
      `真实生产原单活动跨度不足 ${MIN_ORIGINAL_ISSUE_WINDOW_DAYS} 天（当前 ${observedActivitySpanDays} 天）`,
    )
  }
  if (productionAuthorizedMetrics.due_issues < MIN_ORIGINAL_ISSUE_DUE_SAMPLE) {
    insufficientGaps.push(
      `单一版本到期生产授权原单不足 ${MIN_ORIGINAL_ISSUE_DUE_SAMPLE} 条（当前 ${productionAuthorizedMetrics.due_issues}/${MIN_ORIGINAL_ISSUE_DUE_SAMPLE}）`,
    )
  }
  if (hasUnknownProdVersion) {
    insufficientGaps.push('存在缺失运行时版本号的生产授权原单')
  }
  if (hasMixedProdVersion || (versionFilter === undefined && distinctReleases.size > 1)) {
    insufficientGaps.push('混杂多个运行时版本或混合执行（需锁定单一运行时版本与摘要）')
  }

  const certStatus: OriginalIssueProductionScaleCertification['status'] =
    guardrailGaps.length > 0
      ? 'FAILED_GUARDRAIL'
      : insufficientGaps.length > 0
        ? 'UNCERTIFIED_INSUFFICIENT_OBSERVATION'
        : 'CERTIFIED_WINDOW_THRESHOLD'
  const certified = certStatus === 'CERTIFIED_WINDOW_THRESHOLD'
  const n = productionAuthorizedMetrics.unattended_on_time_delivered
  const d = productionAuthorizedMetrics.due_issues
  const windowStatement = certified
    ? `已达窗口门槛：该窗口 ${n}/${d}（95% Wilson CI [${(prodUnattendedCi.low * 100).toFixed(2)}%, ${(prodUnattendedCi.high * 100).toFixed(2)}%]；99% 门槛不等于 100%，不承诺未知任务永远成功）`
    : certStatus === 'FAILED_GUARDRAIL'
      ? `未认证（护栏未通过）：该窗口 ${n}/${d}（不可推广为长期 100% 保证）`
      : `未认证：该窗口 ${n}/${d}（真实生产观测尚未满足 >=30 天与 >=300 到期原单门槛，不代表长期 100% 保证）`

  return {
    runtime_filter: { version: versionFilter ?? null, digest: digestFilter ?? null },
    intake_reconciliation: intakeReconciliation,
    all_original_issues: allOriginalMetrics,
    authorized_original_issues: authorizedOriginalMetrics,
    production_authorized_original_issues: productionAuthorizedMetrics,
    production_scale_certification: {
      status: certStatus,
      certified,
      required_window_days: MIN_ORIGINAL_ISSUE_WINDOW_DAYS,
      observed_window_days: observedWindowDays,
      observed_activity_span_days: observedActivitySpanDays,
      required_due_original_issues: MIN_ORIGINAL_ISSUE_DUE_SAMPLE,
      observed_due_original_issues: d,
      unattended_on_time_delivered: n,
      unattended_on_time_rate: prodUnattendedRate,
      unattended_wilson_95_ci: prodUnattendedCi,
      wilson_95_ci_lower_bound_met: wilsonLowerBoundMet,
      window_statement: windowStatement,
      uncertified_gaps: [...guardrailGaps, ...insufficientGaps],
    },
    items: filtered,
  }
}

export function formatOriginalIssueDeliveryLines(report: OriginalIssueDeliveryReport): string[] {
  const formatRate = (rate: OriginalIssueRateSummary) =>
    rate.rate === null
      ? '样本不足 (0/0)'
      : `${rate.numerator}/${rate.denominator} (${(rate.rate * 100).toFixed(1)}%) [95% Wilson CI ${(rate.wilson_95_ci.low * 100).toFixed(2)}%, ${(rate.wilson_95_ci.high * 100).toFixed(2)}%]`
  const renderCohort = (label: string, m: OriginalIssueCohortMetrics) => {
    const costStr =
      m.cost.total_cost_usd === null
        ? `未知(已观测 $${m.cost.known_cost_usd.toFixed(4)}, 缺用量=${m.cost.unknown_usage_issues})`
        : `$${m.cost.total_cost_usd.toFixed(4)}`
    const outreachSuffix =
      m.interventions.outreach === undefined
        ? ''
        : ` ｜ 触达[已送达=${m.interventions.outreach.delivered_notifications} 未交付=${m.interventions.outreach.undelivered_notifications} 本地=${m.interventions.outreach.local_only_prompts} 未知=${m.interventions.outreach.reachability_unknown} 重投去重=${m.interventions.outreach.deduplicated_retry_attempts}]`
    return `${label}：到期原单 D=${m.due_issues}（在途未到期=${m.unmatured_issues}）｜ 按期交付率=${formatRate(m.on_time_delivery_rate)} ｜ 无人按期交付率=${formatRate(m.unattended_on_time_delivery_rate)} ｜ 拍板按期=${m.human_decided_on_time_delivered} ｜ 逾期补交=${m.late_delivered.total}（无人=${m.late_delivered.unattended}）｜ 差异[漏接=${m.gap_breakdown.missed_intake} 零子票=${m.gap_breakdown.zero_child_tickets} 取消=${m.gap_breakdown.cancelled} 漏义务=${m.gap_breakdown.incomplete_obligations} 超期=${m.gap_breakdown.timed_out_or_overdue} 证据未知/违规=${m.gap_breakdown.evidence_unknown_or_violation}] ｜ 介入[总=${m.interventions.total} 动作=${m.interventions.human_actions} 必要决策=${m.interventions.necessary_owner_decisions} 技术误问=${m.interventions.avoidable_technical_asks} 重复询问=${m.interventions.repeated_decision_asks}]${outreachSuffix} ｜ 成本=${costStr}`
  }
  const cert = report.production_scale_certification
  return [
    `原始 Issue 到期交付汇总（intake_reconciliation：blocked_dependency=${report.intake_reconciliation.blocked_dependency_observed}, filtered_out=${report.intake_reconciliation.filtered_out_observed}, queued_capacity_missed=${report.intake_reconciliation.queued_capacity_missed}, source_manifest_missed=${report.intake_reconciliation.source_manifest_missed}）`,
    renderCohort('全量原始 Issue（到期分母 D）', report.all_original_issues),
    renderCohort('接单预授权原始 Issue（禁止事后调组）', report.authorized_original_issues),
    renderCohort(
      '真实生产预授权原始 Issue（规模认证口径）',
      report.production_authorized_original_issues,
    ),
    `原单生产规模认证：status=${cert.status} certified=${cert.certified} ｜ ${cert.window_statement}${cert.uncertified_gaps.length > 0 ? ` ｜ 缺口=${cert.uncertified_gaps.join('；')}` : ''}`,
  ]
}
