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
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { redactSecretsInText } from '../../shared/redact.js'
import type {
  SourceIssueDisposition,
  SourceIssueLedgerRow,
  SourceScanRecordRow,
} from '../source-intake-reconciliation.js'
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
import type { ContinuousServiceObservationReport } from './autonomy-service-observation.js'
import type { LivenessAnomalyKind, LivenessState } from './liveness-policy.js'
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
  readonly transferred_from?: string | readonly string[] | undefined
  readonly first_eligible_at?: string | null | undefined
  readonly eligible_at?: string | null | undefined
  readonly eligibility_status?:
    | 'eligible'
    | 'blocked_dependency'
    | 'filtered_out'
    | 'unknown'
    | undefined
  readonly eligibility_reason?: string | undefined
  readonly due_deadline_at?: string | null | undefined
  readonly title?: string | undefined
  readonly opened_at: string
  readonly completion_target?: OriginalIssueCompletionTarget | undefined
  readonly authorized_at_intake?: boolean | undefined
  readonly ineligibility_reasons?: readonly string[] | undefined
  readonly runtime_version?: string | undefined
  readonly runtime_digest?: string | null | undefined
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
  readonly output_commit?: string | null | undefined
  readonly depends_on?: readonly string[] | undefined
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
  readonly graph_version?: number | undefined
  readonly node_id: string
  readonly stage?: string | undefined
  readonly input_commit?: string | null | undefined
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

export interface OriginalIssueRepoRow {
  readonly id: string
  readonly autonomy_preset: IntakeAutonomyCohortSnapshot['autonomy_preset']
  readonly remote_url: string
  readonly default_branch: string
}

export interface OriginalIssueFamilyData {
  readonly workflows: readonly OriginalIssueWorkflowRow[]
  readonly nodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly events: readonly OriginalIssueWorkflowEventRow[]
  readonly postUntilWorkflowIds: readonly string[]
  readonly evidence: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly intakeStatuses: readonly OriginalIssueIntakeStatusRow[]
  readonly deliveries?: readonly OriginalIssueDeliveryRow[]
  readonly repos?: readonly OriginalIssueRepoRow[]
  readonly sourceLedger?: readonly SourceIssueLedgerRow[]
  readonly sourceScans?: readonly SourceScanRecordRow[]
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
  readonly livenessState?: LivenessState | undefined
  readonly livenessOwner?: string | undefined
  readonly waitingReason?: string | null | undefined
  readonly nextEligibleAction?: string | null | undefined
  readonly livenessAnomaly?: LivenessAnomalyKind | null | undefined
  readonly lastMeaningfulProgressAt?: string | null | undefined
  readonly lastHeartbeatAt?: string | null | undefined
  readonly consumerBacked?: boolean | null | undefined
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

export type OriginalIssueLivenessClassification =
  | 'terminal_delivered'
  | 'terminal_closed'
  | 'valid_external_wait'
  | 'active_progress'
  | 'stalled_no_consumer'
  | 'heartbeat_only_stall'
  | 'missing_liveness_evidence'

export interface OriginalIssueDiagnostics {
  readonly owner: string
  readonly last_progress_at: string | null
  readonly next_trigger: string | null
  readonly missing_evidence: readonly string[]
  readonly liveness_classification?: OriginalIssueLivenessClassification | undefined
  readonly consumer_backed?: boolean | null | undefined
  readonly liveness_anomaly?: string | null | undefined
  readonly active_consumer_roles?: readonly string[] | undefined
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
  readonly eligibility_unknown?: boolean | undefined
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
  readonly window_start?: string | null | undefined
  readonly window_end?: string | null | undefined
  readonly window_duration_ms?: number | null | undefined
  readonly window_duration_days?: number | null | undefined
  readonly observed_activity_span_ms?: number | null | undefined
  readonly observed_activity_span_days?: number | null | undefined
  readonly continuous_observation?: ContinuousServiceObservationReport | undefined
  readonly full_scope_task_violations?:
    | {
        readonly unauthorized_actions: number
        readonly quality_gate_bypasses: number
        readonly unknown_evidence_tasks: number
        readonly stalled_no_consumer_tasks: readonly string[]
      }
    | undefined
  readonly source_reconciliation?: OriginalIssueSourceReconciliationReport | undefined
}

export interface OriginalIssueBlockingIssue {
  readonly canonical_key: string
  readonly authorized_at_intake: boolean
  readonly matured: boolean
  readonly reasons: readonly string[]
}

export interface OriginalIssueProductionArtifactSummary {
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly artifact_key: string
  readonly due_issues: number
  readonly unattended_on_time_delivered: number
}

export interface OriginalIssueCohortFilterAuditEntry {
  readonly canonical_key: string
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly included_in_certification: boolean
  readonly inclusion_reason: string
  readonly exclusion_reasons: readonly string[]
}

export interface OriginalIssueProductionScaleCertification {
  readonly status:
    | 'CERTIFIED_WINDOW_THRESHOLD'
    | 'UNCERTIFIED_INSUFFICIENT_OBSERVATION'
    | 'FAILED_GUARDRAIL'
  readonly certified: boolean
  readonly required_window_days: number
  readonly observed_window_days: number | null
  readonly observed_window_ms: number | null
  readonly observed_activity_span_days: number
  readonly observed_activity_span_ms: number
  readonly target_artifact: string | null
  readonly distinct_production_artifacts: readonly OriginalIssueProductionArtifactSummary[]
  readonly first_activity_issue: string | null
  readonly first_activity_at: string | null
  readonly last_activity_issue: string | null
  readonly last_activity_at: string | null
  readonly required_due_original_issues: number
  readonly observed_due_original_issues: number
  readonly unattended_on_time_delivered: number
  readonly unattended_on_time_rate: number | null
  readonly unattended_wilson_95_ci: OriginalIssueWilsonInterval
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly owner_outreaches_per_100?: number | null | undefined
  readonly human_interventions_per_100?: number | null | undefined
  readonly blocking_issues?: readonly OriginalIssueBlockingIssue[] | undefined
  readonly continuous_observation?: ContinuousServiceObservationReport | undefined
  readonly source_reconciliation?: OriginalIssueSourceReconciliationReport | undefined
  readonly window_statement: string
  readonly uncertified_gaps: readonly string[]
}

const MIN_ORIGINAL_ISSUE_WINDOW_DAYS = 30
const MIN_ORIGINAL_ISSUE_WINDOW_MS = MIN_ORIGINAL_ISSUE_WINDOW_DAYS * 86_400_000
const MIN_ORIGINAL_ISSUE_DUE_SAMPLE = 300
const TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE = 0.99
const MAX_ORIGINAL_ISSUE_HUMAN_ACTIONS_PER_100 = 1
const MAX_ORIGINAL_ISSUE_OWNER_OUTREACHES_PER_100 = 1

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
    readonly owner_outreaches: number
    readonly owner_outreaches_per_100: number | null
    readonly human_interventions_per_100: number | null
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

export type SourceReconciliationItemCategory =
  | 'expected_eligible_ingested'
  | 'backfilled'
  | 'pending_intake'
  | 'missed_unrecovered'
  | 'excluded'
  | 'unknown'

export interface OriginalIssueSourceReconciliationItem {
  readonly canonical_key: string
  readonly repo_id: string
  readonly issue_number: number
  readonly transferred_from: string | null
  readonly category: SourceReconciliationItemCategory
  readonly disposition: SourceIssueDisposition
  readonly disposition_reason: string
  readonly first_eligible_at: string | null
  readonly original_due_deadline_at: string | null
  readonly due_in_window: boolean
  readonly was_missed: boolean
  readonly missed_detected_at: string | null
  readonly backfilled_at: string | null
  readonly backfilled_overdue: boolean
  readonly disposed_workflow_id: string | null
  readonly history_reconstructible: boolean
  readonly exclusion_basis: string | null
}

export interface OriginalIssueSourceIncompleteScope {
  readonly repo_id: string
  readonly repo_canonical: string
  readonly reason_kind: 'MISSING_SOURCE_SCAN' | 'INCOMPLETE_SCAN_COVERAGE' | 'HISTORY_UNKNOWN'
  readonly detail: string
  readonly affected_issue_refs: readonly string[]
  readonly scan_seq: number | null
}

export interface OriginalIssueControlledImportDiscrepancy {
  readonly canonical_key: string
  readonly mismatch_kind: 'MISSING_LOCALLY' | 'ELIGIBILITY_MISMATCH' | 'DUE_DEADLINE_MISMATCH'
  readonly detail: string
}

export interface OriginalIssueSourceReconciliationReport {
  readonly read_only_guarantee: true
  readonly scan_coverage_complete: boolean
  readonly scans_evaluated: number
  readonly incomplete_scopes: readonly OriginalIssueSourceIncompleteScope[]
  readonly controlled_import_compared: boolean
  readonly controlled_import_discrepancies: readonly OriginalIssueControlledImportDiscrepancy[]
  readonly observed_total_count: number
  readonly expected_eligible_count: number
  readonly ingested_timely_count: number
  readonly backfilled_count: number
  readonly backfilled_overdue_count: number
  readonly originally_missed_count: number
  readonly pending_intake_count: number
  readonly missed_unrecovered_count: number
  readonly excluded_count: number
  readonly unknown_count: number
  readonly window_due_summary: {
    readonly expected_eligible_due: number
    readonly ingested_timely_due: number
    readonly backfilled_due: number
    readonly backfilled_overdue_due: number
    readonly pending_due: number
    readonly missed_unrecovered_due: number
    readonly unknown_due: number
  }
  readonly manifest_digest: string
  readonly items: readonly OriginalIssueSourceReconciliationItem[]
}

export interface OriginalIssueDeliveryReport {
  readonly runtime_filter: { readonly version: string | null; readonly digest: string | null }
  readonly intake_reconciliation: OriginalIssueIntakeReconciliation
  readonly source_reconciliation?: OriginalIssueSourceReconciliationReport | undefined
  readonly all_original_issues: OriginalIssueCohortMetrics
  readonly authorized_original_issues: OriginalIssueCohortMetrics
  readonly production_authorized_original_issues: OriginalIssueCohortMetrics
  readonly production_scale_certification: OriginalIssueProductionScaleCertification
  readonly cohort_filter_audit: readonly OriginalIssueCohortFilterAuditEntry[]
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

  const suffixNumMatch = /^(.+)#([1-9][0-9]*)$/.exec(trimmedIssue)
  if (
    suffixNumMatch !== null &&
    (normalizeRemoteUrl(suffixNumMatch[1] ?? '') === normalizeRemoteUrl(remoteUrl) ||
      repoLoc.host === 'local')
  ) {
    const issueRef = `#${suffixNumMatch[2] ?? ''}`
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
  _since: string,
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

  const [
    nodeRows,
    eventRows,
    postUntilRows,
    evidenceRows,
    intakeRows,
    deliveryRows,
    repoRows,
    sourceLedgerRows,
    sourceScanRows,
  ] = await Promise.all([
    wfIds.length === 0
      ? Promise.resolve([] as readonly Record<string, unknown>[])
      : query(
          `SELECT n.workflow_id, n.id AS node_id, n_origin.id AS origin_node_id, n.node_key, n.graph_version,
                  COALESCE(n.ticket_task_id, n_origin.ticket_task_id) AS ticket_task_id,
                  n.status,
                  COALESCE(n.output_commit, n_origin.output_commit) AS output_commit,
                  n.depends_on,
                  n.created_at::text AS created_at,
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
             SELECT prev.id, prev.graph_version, prev.ticket_task_id, prev.output_commit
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
          `SELECT id, workflow_id, graph_version, node_id, stage, input_commit,
                  evidence_digest, status,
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
                 WHERE w0.repo_id = s.repo_id AND w0.created_at <= $2::timestamptz
                 ORDER BY w0.created_at DESC, w0.id DESC
                 LIMIT 1),
                'merged'
              ) AS inferred_target
       FROM public.repo_issue_intake_status s
       JOIN public.repo r ON r.id = s.repo_id
       WHERE ($1::uuid IS NULL OR s.repo_id = $1)
         AND s.first_seen_at <= $2::timestamptz
       ORDER BY s.first_seen_at ASC, s.issue_number ASC`,
      [repoId, until],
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
    query(
      `SELECT id, autonomy_preset, remote_url, default_branch
         FROM public.repo
         WHERE ($1::uuid IS NULL OR id = $1)`,
      [repoId],
    ),
    query(
      `SELECT repo_id, issue_number, canonical_key, transferred_from, issue_title,
                remote_state, has_target_label, open_blockers, opened_at, closed_at,
                first_seen_at, first_eligible_at, original_due_deadline_at,
                original_completion_target, authorized_at_first_eligible, frozen_cohort,
                runtime_version, runtime_digest, disposition, disposition_reason,
                was_missed, missed_detected_at, backfilled_at, disposed_workflow_id,
                history_reconstructible, evidence, updated_at
         FROM public.managed_source_issue_ledger
         WHERE ($1::uuid IS NULL OR repo_id = $1)
           AND first_seen_at <= $2::timestamptz
         ORDER BY repo_id ASC, issue_number ASC`,
      [repoId, until],
    ),
    query(
      `SELECT seq, repo_id, scan_kind, window_since, window_until,
                started_at, completed_at, pages_scanned, issues_observed,
                truncated, coverage_complete, affected_scope,
                error_kind, error_detail, runtime_version, runtime_digest, manifest_digest
         FROM public.managed_source_scan_record
         WHERE ($1::uuid IS NULL OR repo_id = $1)
           AND completed_at <= $2::timestamptz
         ORDER BY completed_at ASC, seq ASC`,
      [repoId, until],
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
      output_commit:
        row.output_commit === null || row.output_commit === undefined
          ? null
          : String(row.output_commit),
      depends_on: Array.isArray(row.depends_on)
        ? row.depends_on.map((dep) => String(dep))
        : undefined,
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
      graph_version:
        row.graph_version === null || row.graph_version === undefined
          ? undefined
          : Number(row.graph_version),
      node_id: String(row.node_id),
      stage: row.stage === null || row.stage === undefined ? undefined : String(row.stage),
      input_commit:
        row.input_commit === null || row.input_commit === undefined
          ? null
          : String(row.input_commit),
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
    repos: repoRows.map((row) => ({
      id: String(row.id),
      autonomy_preset: row.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative',
      remote_url: String(row.remote_url ?? ''),
      default_branch: String(row.default_branch ?? 'main'),
    })),
    sourceLedger: sourceLedgerRows.map((row) => ({
      repo_id: String(row.repo_id),
      issue_number: Number(row.issue_number ?? 0),
      canonical_key: String(row.canonical_key ?? ''),
      transferred_from:
        row.transferred_from === null || row.transferred_from === undefined
          ? null
          : String(row.transferred_from),
      issue_title: String(row.issue_title ?? ''),
      remote_state: row.remote_state === 'closed' ? 'closed' : 'open',
      has_target_label: row.has_target_label === true,
      open_blockers:
        row.open_blockers === null || row.open_blockers === undefined
          ? null
          : Number(row.open_blockers),
      opened_at: asIso(row.opened_at),
      closed_at: asIso(row.closed_at),
      first_seen_at: asIso(row.first_seen_at) ?? until,
      first_eligible_at: asIso(row.first_eligible_at),
      original_due_deadline_at: asIso(row.original_due_deadline_at),
      original_completion_target: normalizeCompletionTarget(row.original_completion_target),
      authorized_at_first_eligible:
        typeof row.authorized_at_first_eligible === 'boolean'
          ? row.authorized_at_first_eligible
          : null,
      frozen_cohort: asObject(row.frozen_cohort),
      runtime_version:
        row.runtime_version === null || row.runtime_version === undefined
          ? null
          : String(row.runtime_version),
      runtime_digest:
        row.runtime_digest === null || row.runtime_digest === undefined
          ? null
          : String(row.runtime_digest),
      disposition: String(row.disposition ?? 'history_unknown') as SourceIssueDisposition,
      disposition_reason: String(row.disposition_reason ?? ''),
      was_missed: row.was_missed === true,
      missed_detected_at: asIso(row.missed_detected_at),
      backfilled_at: asIso(row.backfilled_at),
      disposed_workflow_id:
        row.disposed_workflow_id === null || row.disposed_workflow_id === undefined
          ? null
          : String(row.disposed_workflow_id),
      history_reconstructible: row.history_reconstructible !== false,
      evidence: asObject(row.evidence) ?? {},
      updated_at: asIso(row.updated_at) ?? until,
    })),
    sourceScans: sourceScanRows.map((row) => ({
      seq: Number(row.seq ?? 0),
      repo_id: String(row.repo_id),
      scan_kind:
        row.scan_kind === 'poller_open' || row.scan_kind === 'controlled_import'
          ? row.scan_kind
          : 'window_reconcile',
      window_since: asIso(row.window_since),
      window_until: asIso(row.window_until),
      started_at: asIso(row.started_at) ?? until,
      completed_at: asIso(row.completed_at) ?? until,
      pages_scanned: Number(row.pages_scanned ?? 0),
      issues_observed: Number(row.issues_observed ?? 0),
      truncated: row.truncated === true,
      coverage_complete: row.coverage_complete === true,
      affected_scope: asObject(row.affected_scope) ?? {},
      error_kind:
        row.error_kind === null || row.error_kind === undefined ? null : String(row.error_kind),
      error_detail:
        row.error_detail === null || row.error_detail === undefined
          ? null
          : String(row.error_detail),
      runtime_version: String(row.runtime_version ?? 'unknown'),
      runtime_digest:
        row.runtime_digest === null || row.runtime_digest === undefined
          ? null
          : String(row.runtime_digest),
      manifest_digest: String(row.manifest_digest ?? ''),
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
      latestRootVerificationType = null
    } else if (ev.type === 'ManagedWorkflowNodeArchived') {
      const nodeId = asString(ev.payload?.nodeId)
      if (nodeId !== null) archivedNodeIds.add(nodeId)
    } else if (ev.type === 'ManagedWorkflowRootVerificationPassed') {
      latestRootVerificationType = ev.type
    } else if (ev.type === 'ManagedWorkflowRootVerificationFailed') {
      latestRootVerificationType = ev.type
      if (status === 'DONE') {
        status = 'FAILED'
      }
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
    latestRootVerificationType === 'ManagedWorkflowRootVerificationPassed' &&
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
  readonly evidenceStatus: EvidenceAuditStatus
  readonly missingEvidence: readonly string[]
  readonly completedAtMs: number | null
}

function isEvidenceValidAsOf(ev: OriginalIssueWorkflowEvidenceRow, endMs: number): boolean {
  const invMs = ev.invalidated_at === null ? Number.NaN : Date.parse(ev.invalidated_at)
  return (
    ev.status === 'VALID' || (Number.isFinite(invMs) && Number.isFinite(endMs) && invMs > endMs)
  )
}

interface ChildSatisfiedObligationEntry {
  readonly obligation_id: string
  readonly text_digest: string
  readonly node_key: string
  readonly commit_sha: string
  readonly evidence_digest: string
  readonly ledger_revision: number
  readonly max_ledger_revision: number
  readonly verified_at: string
}

function collectAllowedNodeCommits(
  node: OriginalIssueWorkflowNodeRow,
  evidenceRows: readonly OriginalIssueWorkflowEvidenceRow[],
): Set<string> {
  const allowed = new Set<string>()
  if (
    node.output_commit !== null &&
    node.output_commit !== undefined &&
    node.output_commit !== ''
  ) {
    allowed.add(node.output_commit)
  }
  for (const ev of evidenceRows) {
    if (
      ev.stage === 'archive' &&
      (ev.node_id === node.node_id ||
        (node.origin_node_id !== null &&
          node.origin_node_id !== undefined &&
          ev.node_id === node.origin_node_id)) &&
      ev.input_commit !== null &&
      ev.input_commit !== undefined &&
      ev.input_commit !== ''
    ) {
      allowed.add(ev.input_commit)
    }
  }
  return allowed
}

function validateRootVerificationConsistency(input: {
  readonly workflow: OriginalIssueWorkflowRow
  readonly activeGraphVersionAsOf: number
  readonly activeNodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly descendantNodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly activeObligations: readonly ReturnType<typeof projectObligationCoverage>[]
  readonly latestLedger: ManagedWorkflowObligationLedgerSnapshot | null
  readonly rootPayload: Record<string, unknown> | null
  readonly validEvidenceRows: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly descendantValidEvidenceRows: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly childMaxLedgerRevByKey: ReadonlyMap<string, number>
}): readonly string[] {
  const reasons: string[] = []
  const payload = input.rootPayload
  if (payload === null) {
    return ['root_verification:MISSING_PAYLOAD (根工作流验收事件缺少载荷)']
  }

  const payloadStatus = asString(payload.status)
  if (payloadStatus !== null && payloadStatus !== 'PASSED') {
    reasons.push(`root_verification:INVALID_STATUS (${payloadStatus})`)
  }

  const rootGraphVer = asNum(payload.graph_version ?? payload.graphVersion)
  if (
    input.activeGraphVersionAsOf <= 0 ||
    rootGraphVer === null ||
    rootGraphVer !== input.activeGraphVersionAsOf
  ) {
    reasons.push(
      `root_verification:GRAPH_VERSION_MISMATCH (event=${rootGraphVer ?? 'missing'}, active=${input.activeGraphVersionAsOf})`,
    )
  }

  const rootLedgerRev = asNum(payload.ledger_revision ?? payload.ledgerRevision)
  if (input.latestLedger === null) {
    reasons.push('root_verification:LEDGER_MISSING (缺少截至 --until 的需求义务台账)')
  } else if (rootLedgerRev === null || rootLedgerRev !== input.latestLedger.ledger_revision) {
    reasons.push(
      `root_verification:LEDGER_REVISION_MISMATCH (event=${rootLedgerRev ?? 'missing'}, latest=${input.latestLedger.ledger_revision})`,
    )
  }

  const rootTargetRaw = asString(payload.completion_target ?? payload.completionTarget)
  const rootTargetValid =
    rootTargetRaw !== null &&
    VALID_COMPLETION_TARGETS.has(rootTargetRaw as OriginalIssueCompletionTarget)
  if (
    !rootTargetValid ||
    targetRank(rootTargetRaw as OriginalIssueCompletionTarget) <
      targetRank(input.workflow.completion_target)
  ) {
    reasons.push(
      `root_verification:TARGET_MISMATCH (event=${rootTargetRaw ?? 'missing'}, workflow=${input.workflow.completion_target})`,
    )
  }

  const nonReplacedNodes = input.activeNodes.filter((n) => n.replaced_by_child_workflow_id === null)
  const replacedNodes = input.activeNodes.filter((n) => n.replaced_by_child_workflow_id !== null)
  const nodeByKey = new Map(input.activeNodes.map((n) => [n.node_key, n]))
  const descendantNodeByKey = new Map(input.descendantNodes.map((n) => [n.node_key, n]))
  const allEvidenceRows = [...input.validEvidenceRows, ...input.descendantValidEvidenceRows]

  const integratedCommit = asString(payload.integrated_commit)
  if (integratedCommit === null || integratedCommit.trim() === '') {
    reasons.push('root_verification:MISSING_INTEGRATED_COMMIT (缺少候选集成提交 SHA)')
  } else if (nonReplacedNodes.length === 1 && replacedNodes.length === 0) {
    const singleNode = nonReplacedNodes[0]
    if (singleNode !== undefined) {
      const allowedCommits = collectAllowedNodeCommits(singleNode, input.validEvidenceRows)
      if (allowedCommits.size > 0 && !allowedCommits.has(integratedCommit)) {
        reasons.push(
          `root_verification:CANDIDATE_COMMIT_MISMATCH (integrated=${integratedCommit}, allowed=${[...allowedCommits].join('|')})`,
        )
      }
    }
  }

  if (Array.isArray(payload.input_commits)) {
    const seenInputKeys = new Set<string>()
    for (const rawEntry of payload.input_commits) {
      const entry = asObject(rawEntry)
      const nk = asString(entry?.node_key)
      const sha = asString(entry?.commit_sha)
      if (nk === null || sha === null) {
        reasons.push('root_verification:MALFORMED_INPUT_COMMIT (input_commits 字段不完整)')
        continue
      }
      seenInputKeys.add(nk)
      const node = nodeByKey.get(nk)
      if (node === undefined) {
        reasons.push(`root_verification:UNKNOWN_INPUT_NODE (${nk} 不在当前活跃图节点中)`)
        continue
      }
      if (node.output_commit && node.output_commit !== sha) {
        reasons.push(
          `root_verification:INPUT_COMMIT_MISMATCH (${nk}: event=${sha}, node=${node.output_commit})`,
        )
      }
    }
    if (nonReplacedNodes.length > 1) {
      for (const n of nonReplacedNodes) {
        if (n.output_commit && !seenInputKeys.has(n.node_key)) {
          reasons.push(`root_verification:MISSING_INPUT_COMMIT (${n.node_key})`)
        }
      }
    }
  } else if (
    nonReplacedNodes.length > 1 &&
    nonReplacedNodes.some((n) => n.output_commit !== null)
  ) {
    reasons.push('root_verification:MISSING_INPUT_COMMITS (多节点工作流缺少 input_commits)')
  }

  if (input.activeObligations.length > 0) {
    const rawItems = Array.isArray(payload.items) ? payload.items : null
    if (rawItems === null) {
      reasons.push('root_verification:MISSING_ITEMS (缺少逐项需求义务验收回执)')
    } else {
      const itemByOblId = new Map<string, Record<string, unknown>>()
      for (const raw of rawItems) {
        const obj = asObject(raw)
        const oid = asString(obj?.obligation_id)
        if (obj !== null && oid !== null) itemByOblId.set(oid, obj)
      }
      for (const obl of input.activeObligations) {
        const item = itemByOblId.get(obl.obligation_id)
        if (item === undefined) {
          reasons.push(`root_verification:MISSING_OBLIGATION_ITEM (${obl.obligation_id})`)
          continue
        }
        const itemDigest = asString(item.evidence_digest)
        const itemCommit = asString(item.commit_sha)
        const itemNodeKey = asString(item.node_key)
        const itemLedgerRev = asNum(item.ledger_revision)
        if (itemDigest === null) {
          reasons.push(`root_verification:MISSING_ITEM_DIGEST (${obl.obligation_id})`)
          continue
        }
        if (itemNodeKey === null) {
          reasons.push(`root_verification:MISSING_ITEM_NODE_KEY (${obl.obligation_id})`)
          continue
        }
        if (itemCommit === null) {
          reasons.push(`root_verification:MISSING_ITEM_COMMIT (${obl.obligation_id})`)
          continue
        }
        const parentNode = nodeByKey.get(itemNodeKey)
        const childNode =
          replacedNodes.length > 0 ? descendantNodeByKey.get(itemNodeKey) : undefined
        const matchedNode = parentNode ?? childNode
        if (matchedNode === undefined) {
          reasons.push(
            `root_verification:UNKNOWN_ITEM_NODE (${obl.obligation_id}: node_key=${itemNodeKey})`,
          )
          continue
        }
        const candidateEvidence =
          parentNode !== undefined ? input.validEvidenceRows : input.descendantValidEvidenceRows
        const ev = candidateEvidence.find(
          (row) =>
            row.evidence_digest === itemDigest &&
            (row.node_id === matchedNode.node_id ||
              (matchedNode.origin_node_id !== null &&
                matchedNode.origin_node_id !== undefined &&
                row.node_id === matchedNode.origin_node_id)),
        )
        if (ev === undefined) {
          reasons.push(
            `root_verification:INVALID_OR_MISSING_EVIDENCE (${obl.obligation_id}: digest=${itemDigest})`,
          )
          continue
        }
        if (
          parentNode !== undefined &&
          ev.node_id === matchedNode.node_id &&
          ev.graph_version !== undefined &&
          ev.graph_version !== input.activeGraphVersionAsOf
        ) {
          reasons.push(
            `root_verification:EVIDENCE_GRAPH_MISMATCH (${obl.obligation_id}: ev_graph=${ev.graph_version}, active=${input.activeGraphVersionAsOf})`,
          )
        }
        if (ev.input_commit && ev.input_commit !== itemCommit) {
          reasons.push(
            `root_verification:ITEM_COMMIT_MISMATCH (${obl.obligation_id}: item=${itemCommit}, evidence=${ev.input_commit})`,
          )
        }
        const allowedCommits = collectAllowedNodeCommits(matchedNode, allEvidenceRows)
        if (allowedCommits.size > 0 && !allowedCommits.has(itemCommit)) {
          reasons.push(
            `root_verification:CANDIDATE_COMMIT_MISMATCH (${obl.obligation_id}: item=${itemCommit}, allowed=${[...allowedCommits].join('|')})`,
          )
        }
        const maxAllowedRev =
          parentNode !== undefined
            ? (input.latestLedger?.ledger_revision ?? 0)
            : (input.childMaxLedgerRevByKey.get(obl.obligation_id) ??
              input.latestLedger?.ledger_revision ??
              0)
        if (
          itemLedgerRev === null ||
          itemLedgerRev < obl.min_valid_ledger_revision ||
          (maxAllowedRev > 0 && itemLedgerRev > maxAllowedRev)
        ) {
          reasons.push(
            `root_verification:ITEM_LEDGER_MISMATCH (${obl.obligation_id}: rev=${itemLedgerRev ?? 'missing'}, min=${obl.min_valid_ledger_revision}, max=${maxAllowedRev})`,
          )
        }
      }
    }
  }

  return reasons
}

function auditWorkflowObligationsAsOf(input: {
  readonly workflow: OriginalIssueWorkflowRow
  readonly eventsAsOf: readonly OriginalIssueWorkflowEventRow[]
  readonly nodes: readonly OriginalIssueWorkflowNodeRow[]
  readonly evidenceAsOf: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly descendantNodes?: readonly OriginalIssueWorkflowNodeRow[]
  readonly descendantEvidenceAsOf?: readonly OriginalIssueWorkflowEvidenceRow[]
  readonly childSatisfiedObligations?: readonly ChildSatisfiedObligationEntry[]
  readonly activeGraphVersionAsOf: number
  readonly statusAsOf: string
  readonly endMs: number
}): ObligationAuditResult {
  let latestLedger: ManagedWorkflowObligationLedgerSnapshot | null = null
  let latestRootEvent: OriginalIssueWorkflowEventRow | null = null
  for (const ev of input.eventsAsOf) {
    if (ev.type === 'ManagedWorkflowObligationLedgerUpdated' && ev.payload !== null) {
      latestLedger = ev.payload as unknown as ManagedWorkflowObligationLedgerSnapshot
    } else if (ev.type === 'ManagedWorkflowRetryRequested') {
      latestRootEvent = null
    } else if (
      ev.type === 'ManagedWorkflowRootVerificationPassed' ||
      ev.type === 'ManagedWorkflowRootVerificationFailed'
    ) {
      const verifiedAtIso = asString(ev.payload?.verified_at)
      const verifiedAtMs = verifiedAtIso === null ? Number.NaN : Date.parse(verifiedAtIso)
      if (
        Number.isFinite(verifiedAtMs) &&
        Number.isFinite(input.endMs) &&
        verifiedAtMs > input.endMs
      ) {
        continue
      }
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

  const activeNodes = input.nodes.filter(
    (n) => input.activeGraphVersionAsOf > 0 && n.graph_version === input.activeGraphVersionAsOf,
  )
  const replacedNodeKeys = new Set(
    activeNodes.filter((n) => n.replaced_by_child_workflow_id !== null).map((n) => n.node_key),
  )
  const nodesAllArchivedAsOf =
    activeNodes.length > 0 &&
    activeNodes.every((n) => isNodeArchivedAsOf(n, input.eventsAsOf, input.endMs).archived)
  const settledAsDone = input.statusAsOf === 'DONE' || nodesAllArchivedAsOf

  const filterValidEvidence = (rows: readonly OriginalIssueWorkflowEvidenceRow[]) =>
    rows
      .filter((ev) => isEvidenceValidAsOf(ev, input.endMs))
      .map((ev) => ({ ...ev, status: 'VALID' as const }))

  const validEvidenceRows = filterValidEvidence(input.evidenceAsOf)
  const descendantValidEvidenceRows = filterValidEvidence(input.descendantEvidenceAsOf ?? [])
  const validEvidenceByNode = new Map<string, OriginalIssueWorkflowEvidenceRow[]>()
  for (const ev of validEvidenceRows) {
    const list = validEvidenceByNode.get(ev.node_id) ?? []
    list.push(ev)
    validEvidenceByNode.set(ev.node_id, list)
  }

  const childMaxLedgerRevByKey = new Map<string, number>()
  const childEntries = input.childSatisfiedObligations ?? []

  const views =
    latestLedger === null
      ? []
      : latestLedger.obligations.map((obl) => {
          let base = projectObligationCoverage(
            obl,
            latestLedger.ledger_revision,
            validEvidenceByNode,
          )
          if (base.coverage_status === 'SATISFIED' && base.satisfied_by !== null) {
            const verifiedMs = Date.parse(base.satisfied_by.verified_at)
            if (
              Number.isFinite(verifiedMs) &&
              Number.isFinite(input.endMs) &&
              verifiedMs > input.endMs
            ) {
              base = { ...base, coverage_status: 'ASSIGNED' as const }
            }
          }
          if (
            base.coverage_status !== 'SATISFIED' &&
            base.assigned_node_keys.some((k) => replacedNodeKeys.has(k))
          ) {
            const matchedChild = childEntries.find(
              (c) =>
                (c.obligation_id === obl.obligation_id || c.text_digest === obl.text_digest) &&
                c.ledger_revision >= obl.min_valid_ledger_revision &&
                (!Number.isFinite(input.endMs) ||
                  !Number.isFinite(Date.parse(c.verified_at)) ||
                  Date.parse(c.verified_at) <= input.endMs),
            )
            if (matchedChild !== undefined) {
              childMaxLedgerRevByKey.set(obl.obligation_id, matchedChild.max_ledger_revision)
              base = {
                ...base,
                coverage_status: 'SATISFIED' as const,
                satisfied_by: {
                  node_id: base.assigned_node_ids[0] ?? 'child-replaced',
                  node_key: matchedChild.node_key,
                  stage: 'verify',
                  commit_sha: matchedChild.commit_sha,
                  evidence_digest: matchedChild.evidence_digest,
                  ledger_revision: matchedChild.ledger_revision,
                  verified_at: matchedChild.verified_at,
                },
              }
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

  const missingEvidence: string[] = []
  if (uncoveredIds.length > 0) {
    missingEvidence.push(`未满足的需求义务：${uncoveredIds.join(', ')}`)
  }
  if (staleIds.length > 0) {
    missingEvidence.push(`陈旧修订的需求义务：${staleIds.join(', ')}`)
  }

  let evidenceStatus: EvidenceAuditStatus = 'VERIFIED'
  let proofValid = false

  if (rootVerificationStatus === 'FAILED') {
    missingEvidence.push('根工作流最终组合验收 FAILED (#511)')
  } else if (rootVerificationStatus === 'MISSING') {
    if (settledAsDone && uncoveredIds.length === 0 && staleIds.length === 0) {
      evidenceStatus = 'UNKNOWN'
      missingEvidence.push(
        'root_verification:MISSING (已声称 DONE/全归档但缺少匹配的根工作流验收通过事件)',
      )
    } else if (uncoveredIds.length === 0 && staleIds.length === 0) {
      missingEvidence.push('root_verification:MISSING (尚未完成根工作流最终组合验收)')
    }
  } else if (uncoveredIds.length === 0 && staleIds.length === 0 && satisfied === active.length) {
    const consistencyErrors = validateRootVerificationConsistency({
      workflow: input.workflow,
      activeGraphVersionAsOf: input.activeGraphVersionAsOf,
      activeNodes,
      descendantNodes: input.descendantNodes ?? [],
      activeObligations: active,
      latestLedger,
      rootPayload: latestRootEvent?.payload ?? null,
      validEvidenceRows,
      descendantValidEvidenceRows,
      childMaxLedgerRevByKey,
    })
    if (consistencyErrors.length > 0) {
      evidenceStatus = 'UNKNOWN'
      missingEvidence.push(...consistencyErrors)
    } else {
      proofValid = true
    }
  }

  const satisfiedAll =
    rootVerificationStatus === 'PASSED' &&
    proofValid &&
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
    evidenceStatus,
    missingEvidence,
    completedAtMs: satisfiedAll && Number.isFinite(rootPassedAtMs) ? rootPassedAtMs : null,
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
  if (obl === undefined) {
    evidenceStatus = 'UNKNOWN'
    missing.push(`工作流 ${wf.id} 缺少义务与根验证审计结果`)
  } else if (!obl.satisfiedAll) {
    if (obl.evidenceStatus === 'VIOLATION') {
      evidenceStatus = 'VIOLATION'
    } else if (obl.evidenceStatus === 'UNKNOWN' && evidenceStatus === 'VERIFIED') {
      evidenceStatus = 'UNKNOWN'
    }
    missing.push(...obl.missingEvidence.map((m) => `工作流 ${wf.id}: ${m}`))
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

function normalizeSourceAliasIdentities(
  defaultRemoteUrl: string,
  defaultRepoKey: string,
  rawAliases: string | readonly string[] | undefined,
): CanonicalOriginalIssueIdentity[] {
  if (rawAliases === undefined) return []
  const list = typeof rawAliases === 'string' ? [rawAliases] : rawAliases
  const out: CanonicalOriginalIssueIdentity[] = []
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') continue
    out.push(canonicalOriginalIssueIdentity(defaultRemoteUrl, defaultRepoKey, item.trim()))
  }
  return out
}

function isWithinDueWindow(
  firstEligibleMs: number,
  dueMs: number,
  startMs: number,
  endMs: number,
): boolean {
  if (Number.isFinite(endMs) && Number.isFinite(firstEligibleMs) && firstEligibleMs > endMs) {
    return false
  }
  if (Number.isFinite(startMs) && Number.isFinite(dueMs) && dueMs <= startMs) {
    return false
  }
  return true
}

function extractWorkflowTransferAliases(
  wf: OriginalIssueWorkflowRow,
  eventsAsOf: readonly OriginalIssueWorkflowEventRow[],
): string[] {
  const aliases: string[] = []
  const pushRaw = (val: unknown) => {
    if (typeof val === 'string' && val.trim() !== '') aliases.push(val.trim())
    else if (Array.isArray(val)) {
      for (const x of val) {
        if (typeof x === 'string' && x.trim() !== '') aliases.push(x.trim())
      }
    }
  }
  const stampRec = wf.stamp as Record<string, unknown> | null
  pushRaw(stampRec?.transferred_from ?? stampRec?.transferredFrom)
  for (const ev of eventsAsOf) {
    if (ev.type === 'ManagedWorkflowBound' && ev.payload !== null) {
      pushRaw(ev.payload.transferred_from ?? ev.payload.transferredFrom)
    }
  }
  return aliases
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
  readonly activeConsumerRoles?: readonly string[] | null
  readonly continuousObservation?: ContinuousServiceObservationReport
  readonly fullScopeTaskViolations?: OriginalIssueWindowContext['full_scope_task_violations']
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
  for (const wf of familyData.workflows) {
    const eventsAsOf = eventsByWfId.get(wf.id) ?? []
    const nodes = nodesByWfId.get(wf.id) ?? []
    reconByWfId.set(
      wf.id,
      reconstructWorkflowAsOf({
        workflow: wf,
        eventsAsOf,
        nodes,
        hasEventsAfterUntil: postUntilWfSet.has(wf.id),
        endMs,
      }),
    )
  }

  const collectDescendantContext = (rootWfId: string) => {
    const descendantNodes: OriginalIssueWorkflowNodeRow[] = []
    const descendantEvidenceAsOf: OriginalIssueWorkflowEvidenceRow[] = []
    const childSatisfiedObligations: ChildSatisfiedObligationEntry[] = []
    const seen = new Set<string>([rootWfId])
    const queue: string[] = []
    const rootRecon = reconByWfId.get(rootWfId)
    for (const n of nodesByWfId.get(rootWfId) ?? []) {
      if (
        (rootRecon === undefined || n.graph_version === rootRecon.activeGraphVersionAsOf) &&
        n.replaced_by_child_workflow_id !== null
      ) {
        queue.push(n.replaced_by_child_workflow_id)
      }
    }
    while (queue.length > 0) {
      const cWfId = queue.shift()
      if (cWfId === undefined || seen.has(cWfId)) continue
      seen.add(cWfId)
      const cRecon = reconByWfId.get(cWfId)
      const cNodes = (nodesByWfId.get(cWfId) ?? []).filter(
        (n) =>
          cRecon === undefined ||
          cRecon.activeGraphVersionAsOf === 0 ||
          n.graph_version === cRecon.activeGraphVersionAsOf,
      )
      descendantNodes.push(...cNodes)
      descendantEvidenceAsOf.push(...(evidenceByWfId.get(cWfId) ?? []))
      for (const n of cNodes) {
        if (n.replaced_by_child_workflow_id !== null) queue.push(n.replaced_by_child_workflow_id)
      }
      const cEvents = eventsByWfId.get(cWfId) ?? []
      let cLedger: ManagedWorkflowObligationLedgerSnapshot | null = null
      for (const ev of cEvents) {
        if (ev.type === 'ManagedWorkflowObligationLedgerUpdated' && ev.payload !== null) {
          cLedger = ev.payload as unknown as ManagedWorkflowObligationLedgerSnapshot
        }
      }
      if (cLedger !== null) {
        const cValidByNode = new Map<string, OriginalIssueWorkflowEvidenceRow[]>()
        for (const ev of evidenceByWfId.get(cWfId) ?? []) {
          if (!isEvidenceValidAsOf(ev, endMs)) continue
          const list = cValidByNode.get(ev.node_id) ?? []
          list.push({ ...ev, status: 'VALID' })
          cValidByNode.set(ev.node_id, list)
        }
        for (const co of cLedger.obligations) {
          const view = projectObligationCoverage(co, cLedger.ledger_revision, cValidByNode)
          if (
            view.status === 'ACTIVE' &&
            view.coverage_status === 'SATISFIED' &&
            view.satisfied_by !== null
          ) {
            childSatisfiedObligations.push({
              obligation_id: view.obligation_id,
              text_digest: view.text_digest,
              node_key: view.satisfied_by.node_key,
              commit_sha: view.satisfied_by.commit_sha,
              evidence_digest: view.satisfied_by.evidence_digest,
              ledger_revision: view.satisfied_by.ledger_revision,
              max_ledger_revision: cLedger.ledger_revision,
              verified_at: view.satisfied_by.verified_at,
            })
          }
        }
      }
    }
    return { descendantNodes, descendantEvidenceAsOf, childSatisfiedObligations }
  }

  const obligationByWfId = new Map<string, ObligationAuditResult>()
  for (const wf of familyData.workflows) {
    const eventsAsOf = eventsByWfId.get(wf.id) ?? []
    const nodes = nodesByWfId.get(wf.id) ?? []
    const recon = reconByWfId.get(wf.id)
    if (recon === undefined) continue
    const desc = collectDescendantContext(wf.id)
    obligationByWfId.set(
      wf.id,
      auditWorkflowObligationsAsOf({
        workflow: wf,
        eventsAsOf,
        nodes,
        evidenceAsOf: evidenceByWfId.get(wf.id) ?? [],
        descendantNodes: desc.descendantNodes,
        descendantEvidenceAsOf: desc.descendantEvidenceAsOf,
        childSatisfiedObligations: desc.childSatisfiedObligations,
        activeGraphVersionAsOf: recon.activeGraphVersionAsOf,
        statusAsOf: recon.statusAsOf,
        endMs,
      }),
    )
  }

  const repoById = new Map((familyData.repos ?? []).map((r) => [r.id, r]))

  // 构建转仓/重定向身份别名表（同一原单转仓或重投仅计 1 个分母并继承首次符合条件时刻）
  const aliasToCanonicalKey = new Map<string, string>()
  const expectedByKey = new Map<
    string,
    { readonly src: ExpectedSourceIssueInput; readonly identity: CanonicalOriginalIssueIdentity }
  >()
  for (const src of input.expectedSourceIssues ?? []) {
    const repoKey = src.repo_id ?? normalizeRemoteUrl(src.remote_url)
    const identity = canonicalOriginalIssueIdentity(src.remote_url, repoKey, src.external_issue)
    if (!expectedByKey.has(identity.canonical_key)) {
      expectedByKey.set(identity.canonical_key, { src, identity })
    }
    for (const alias of normalizeSourceAliasIdentities(
      src.remote_url,
      repoKey,
      src.transferred_from,
    )) {
      aliasToCanonicalKey.set(alias.canonical_key, identity.canonical_key)
    }
  }

  const resolveCanonicalKey = (canonicalKey: string): string => {
    let cur = canonicalKey
    const seen = new Set<string>()
    while (!seen.has(cur)) {
      const next = aliasToCanonicalKey.get(cur)
      if (next === undefined) break
      seen.add(cur)
      cur = next
    }
    return cur
  }

  for (const wf of familyData.workflows) {
    if (
      wf.parent_workflow_id !== null ||
      wf.external_issue === null ||
      wf.external_issue.trim() === ''
    ) {
      continue
    }
    const wfIdentity = canonicalOriginalIssueIdentity(wf.remote_url, wf.repo_id, wf.external_issue)
    const targetKey = resolveCanonicalKey(wfIdentity.canonical_key)
    const aliases = extractWorkflowTransferAliases(wf, eventsByWfId.get(wf.id) ?? [])
    for (const alias of normalizeSourceAliasIdentities(wf.remote_url, wf.repo_id, aliases)) {
      aliasToCanonicalKey.set(alias.canonical_key, targetKey)
    }
  }

  const intakeByKey = new Map<string, OriginalIssueIntakeStatusRow>()
  for (const s of familyData.intakeStatuses) {
    const id = canonicalOriginalIssueIdentity(s.remote_url, s.repo_id, `#${s.issue_number}`)
    const resolved = resolveCanonicalKey(id.canonical_key)
    if (!intakeByKey.has(resolved)) {
      intakeByKey.set(resolved, s)
    }
  }

  const workflowIdsAsOfUntil = new Set(familyData.workflows.map((w) => w.id))
  const sourceLedgerRaw = (familyData.sourceLedger ?? []).filter((row) => {
    if (!Number.isFinite(endMs)) return true
    const seenMs = Date.parse(row.first_seen_at)
    return Number.isFinite(seenMs) && seenMs <= endMs
  })
  const canonicalIdentityForLedgerRow = (
    row: SourceIssueLedgerRow,
  ): CanonicalOriginalIssueIdentity => {
    const repoMeta = repoById.get(row.repo_id)
    if (repoMeta !== undefined) {
      return canonicalOriginalIssueIdentity(
        repoMeta.remote_url,
        row.repo_id,
        `#${row.issue_number}`,
      )
    }
    const rawKey = row.canonical_key.trim()
    const hashIdx = rawKey.lastIndexOf('#')
    const issueRef = hashIdx >= 0 ? rawKey.slice(hashIdx) : `#${row.issue_number}`
    const repoPart = hashIdx >= 0 ? rawKey.slice(0, hashIdx) : row.repo_id
    const slashIdx = repoPart.indexOf('/')
    const host = slashIdx > 0 ? repoPart.slice(0, slashIdx) : 'github.com'
    const repoIdentity = slashIdx > 0 ? repoPart.slice(slashIdx + 1) : row.repo_id
    return {
      github_host: host,
      repo_identity: repoIdentity,
      issue_ref: issueRef,
      canonical_key: rawKey !== '' ? rawKey : `${host}/${repoIdentity}#${row.issue_number}`,
    }
  }
  for (const row of sourceLedgerRaw) {
    const rawId = canonicalIdentityForLedgerRow(row)
    const targetKey = resolveCanonicalKey(rawId.canonical_key)
    if (row.transferred_from !== null && row.transferred_from.trim() !== '') {
      const repoMeta = repoById.get(row.repo_id)
      const remoteForAlias =
        repoMeta?.remote_url ?? `https://${rawId.github_host}/${rawId.repo_identity}.git`
      for (const alias of normalizeSourceAliasIdentities(
        remoteForAlias,
        row.repo_id,
        row.transferred_from,
      )) {
        aliasToCanonicalKey.set(alias.canonical_key, targetKey)
      }
    }
  }

  // 按唯一原始 Issue 身份聚合并保留历史上所有已接单原单（含窗口前创建但在窗口内到期的原单），避免重驱或转仓重复计分母
  const rootGroups = new Map<
    string,
    {
      identity: CanonicalOriginalIssueIdentity
      readonly roots: OriginalIssueWorkflowRow[]
      readonly aliasKeys: Set<string>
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
    const rawIdentity = canonicalOriginalIssueIdentity(wf.remote_url, wf.repo_id, wf.external_issue)
    const resolvedKey = resolveCanonicalKey(rawIdentity.canonical_key)
    const group = rootGroups.get(resolvedKey)
    if (group === undefined) {
      const targetIdentity = expectedByKey.get(resolvedKey)?.identity ?? rawIdentity
      rootGroups.set(resolvedKey, {
        identity: targetIdentity,
        roots: [wf],
        aliasKeys: new Set([rawIdentity.canonical_key, resolvedKey]),
      })
    } else {
      group.roots.push(wf)
      group.aliasKeys.add(rawIdentity.canonical_key)
      if (rawIdentity.canonical_key === resolvedKey) {
        group.identity = rawIdentity
      }
    }
  }

  const allIngestedKeys = new Set<string>()
  for (const [k, g] of rootGroups.entries()) {
    allIngestedKeys.add(k)
    for (const ak of g.aliasKeys) allIngestedKeys.add(ak)
  }

  interface AsOfSourceLedgerEntry {
    readonly row: SourceIssueLedgerRow
    readonly identity: CanonicalOriginalIssueIdentity
    readonly resolvedKey: string
    readonly hasWorkflowAsOf: boolean
    readonly effectiveFirstEligible: string | null
    readonly effectiveDueDeadline: string | null
    readonly effectiveWasMissed: boolean
    readonly effectiveMissedDetectedAt: string | null
    readonly effectiveBackfilledAt: string | null
    readonly effectiveHistoryReconstructible: boolean
    readonly effectiveDisposition: SourceIssueDisposition
    readonly effectiveDispositionReason: string
    readonly effectiveExclusionBasis: string | null
  }
  const firstRootCreatedMsByKey = new Map<string, number>()
  for (const [k, g] of rootGroups.entries()) {
    const earliestMs = g.roots
      .map((r) => Date.parse(r.created_at))
      .filter((ms) => Number.isFinite(ms))
      .sort((a, b) => a - b)[0]
    if (earliestMs !== undefined) {
      firstRootCreatedMsByKey.set(k, earliestMs)
      for (const ak of g.aliasKeys) firstRootCreatedMsByKey.set(ak, earliestMs)
    }
  }
  const sourceLedgerAsOfList: AsOfSourceLedgerEntry[] = sourceLedgerRaw.map((row) => {
    const rawId = canonicalIdentityForLedgerRow(row)
    const resolvedKey = resolveCanonicalKey(rawId.canonical_key)
    const firstEligMs =
      row.first_eligible_at === null ? Number.NaN : Date.parse(row.first_eligible_at)
    const effectiveFirstEligible =
      row.first_eligible_at !== null &&
      Number.isFinite(firstEligMs) &&
      (!Number.isFinite(endMs) || firstEligMs <= endMs)
        ? row.first_eligible_at
        : null
    const cohortSloMs = asNum(asObject(row.frozen_cohort)?.delivery_slo_ms)
    const sloMs = cohortSloMs !== null && cohortSloMs > 0 ? cohortSloMs : defaultDeliverySloMs
    const effectiveDueDeadline =
      effectiveFirstEligible === null
        ? null
        : (row.original_due_deadline_at ??
          new Date(Date.parse(effectiveFirstEligible) + sloMs).toISOString())
    const dueMs = effectiveDueDeadline === null ? Number.NaN : Date.parse(effectiveDueDeadline)
    const hasWorkflowAsOf =
      (row.disposed_workflow_id !== null && workflowIdsAsOfUntil.has(row.disposed_workflow_id)) ||
      allIngestedKeys.has(resolvedKey) ||
      allIngestedKeys.has(rawId.canonical_key)
    const effectiveBackfilledAt =
      hasWorkflowAsOf &&
      row.backfilled_at !== null &&
      (!Number.isFinite(endMs) || Date.parse(row.backfilled_at) <= endMs)
        ? row.backfilled_at
        : null
    const effectiveMissedDetectedAt =
      row.missed_detected_at !== null &&
      (!Number.isFinite(endMs) || Date.parse(row.missed_detected_at) <= endMs)
        ? row.missed_detected_at
        : null
    const effectiveWasMissed =
      effectiveFirstEligible !== null &&
      ((row.was_missed &&
        (effectiveMissedDetectedAt !== null ||
          effectiveBackfilledAt !== null ||
          (Number.isFinite(dueMs) && Number.isFinite(endMs) && dueMs <= endMs))) ||
        (!hasWorkflowAsOf && Number.isFinite(dueMs) && Number.isFinite(endMs) && dueMs <= endMs))

    const evidenceObj = asObject(row.evidence)
    const unblockedIso = asIso(evidenceObj?.first_unblocked_at)
    const unblockedAfterEnd =
      unblockedIso !== null &&
      Number.isFinite(endMs) &&
      Number.isFinite(Date.parse(unblockedIso)) &&
      Date.parse(unblockedIso) > endMs
    const exclusionObservedIso = asIso(evidenceObj?.exclusion_observed_at)
    const exclusionAfterEnd =
      exclusionObservedIso !== null &&
      Number.isFinite(endMs) &&
      Number.isFinite(Date.parse(exclusionObservedIso)) &&
      Date.parse(exclusionObservedIso) > endMs
    const closedMs = row.closed_at === null ? Number.NaN : Date.parse(row.closed_at)
    const closedByEnd =
      row.closed_at !== null &&
      Number.isFinite(closedMs) &&
      (!Number.isFinite(endMs) || closedMs <= endMs)
    const closedAfterEnd =
      row.closed_at !== null &&
      Number.isFinite(closedMs) &&
      Number.isFinite(endMs) &&
      closedMs > endMs

    let effectiveDisposition: SourceIssueDisposition
    let effectiveDispositionReason: string
    let effectiveExclusionBasis: string | null = null

    if (!row.history_reconstructible) {
      effectiveDisposition = 'history_unknown'
      effectiveDispositionReason = row.disposition_reason
    } else if (effectiveFirstEligible === null) {
      const stillExcludedInCurrentRow =
        row.first_eligible_at === null &&
        (row.disposition === 'blocked_dependency' ||
          row.disposition === 'filtered_out' ||
          row.disposition === 'closed_before_eligible' ||
          row.disposition === 'revoked_or_unauthorized')
      if (stillExcludedInCurrentRow && !closedAfterEnd) {
        effectiveDisposition = row.disposition
        effectiveDispositionReason = row.disposition_reason
        effectiveExclusionBasis = asString(evidenceObj?.exclusion_basis) ?? row.disposition_reason
      } else if (closedByEnd) {
        effectiveDisposition = 'closed_before_eligible'
        effectiveDispositionReason = 'Issue 在合资格接单前已关闭'
        effectiveExclusionBasis = effectiveDispositionReason
      } else if (
        evidenceObj?.ever_blocked === true &&
        (unblockedIso === null || unblockedAfterEnd)
      ) {
        effectiveDisposition = 'blocked_dependency'
        effectiveDispositionReason =
          asString(evidenceObj?.last_blocked_reason) ?? '截至窗口末存在未关闭前置依赖阻塞'
        effectiveExclusionBasis = effectiveDispositionReason
      } else {
        effectiveDisposition = 'filtered_out'
        effectiveDispositionReason =
          asString(evidenceObj?.exclusion_basis) ?? '截至窗口末尚未携带目标标签或尚未符合接单条件'
        effectiveExclusionBasis = effectiveDispositionReason
      }
    } else if (hasWorkflowAsOf) {
      effectiveDisposition = effectiveWasMissed ? 'backfilled' : 'ingested'
      effectiveDispositionReason =
        row.disposition === effectiveDisposition
          ? row.disposition_reason
          : effectiveWasMissed
            ? '历史漏接原单已自动补接并绑定工作流'
            : '已在正常流程接单并绑定工作流'
    } else if (
      effectiveWasMissed ||
      (Number.isFinite(dueMs) && Number.isFinite(endMs) && dueMs <= endMs)
    ) {
      effectiveDisposition = 'missed_unrecovered'
      effectiveDispositionReason =
        exclusionAfterEnd || closedAfterEnd
          ? '截至窗口末合资格原单尚未接单（missed）'
          : row.disposition === 'missed_unrecovered'
            ? row.disposition_reason
            : '截至窗口末合资格原单尚未接单（missed）'
    } else {
      effectiveDisposition = 'queued_capacity'
      effectiveDispositionReason =
        exclusionAfterEnd || closedAfterEnd || row.disposition !== 'queued_capacity'
          ? '截至窗口末排队等待接单'
          : row.disposition_reason
    }

    return {
      row,
      identity: expectedByKey.get(resolvedKey)?.identity ?? rawId,
      resolvedKey,
      hasWorkflowAsOf,
      effectiveFirstEligible,
      effectiveDueDeadline,
      effectiveWasMissed,
      effectiveMissedDetectedAt,
      effectiveBackfilledAt,
      effectiveHistoryReconstructible: row.history_reconstructible,
      effectiveDisposition,
      effectiveDispositionReason,
      effectiveExclusionBasis,
    }
  })
  const sourceLedgerAsOfByKey = new Map<string, AsOfSourceLedgerEntry>()
  for (const entry of sourceLedgerAsOfList) {
    if (!sourceLedgerAsOfByKey.has(entry.resolvedKey)) {
      sourceLedgerAsOfByKey.set(entry.resolvedKey, entry)
    }
    if (!sourceLedgerAsOfByKey.has(entry.identity.canonical_key)) {
      sourceLedgerAsOfByKey.set(entry.identity.canonical_key, entry)
    }
  }

  const items: OriginalIssueLedgerItem[] = []
  let blockedDependencyObserved = 0
  let filteredOutObserved = 0
  let queuedCapacityMissed = 0
  let sourceManifestMissed = 0

  for (const [groupKey, group] of rootGroups.entries()) {
    group.roots.sort((a, b) => {
      const aMs = Date.parse(a.created_at)
      const bMs = Date.parse(b.created_at)
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs
      return a.id.localeCompare(b.id)
    })
    const firstRoot = group.roots[0]
    const latestRoot = group.roots.at(-1)
    if (firstRoot === undefined || latestRoot === undefined) continue

    const matchingSrc =
      expectedByKey.get(groupKey)?.src ??
      [...group.aliasKeys].map((k) => expectedByKey.get(k)?.src).find((x) => x !== undefined)
    const matchingIntake =
      intakeByKey.get(groupKey) ??
      [...group.aliasKeys].map((k) => intakeByKey.get(k)).find((x) => x !== undefined)
    const matchingLedger =
      sourceLedgerAsOfByKey.get(groupKey) ??
      [...group.aliasKeys].map((k) => sourceLedgerAsOfByKey.get(k)).find((x) => x !== undefined)

    const rootCreatedMs = Date.parse(firstRoot.created_at)
    const stampRec = firstRoot.stamp as Record<string, unknown> | null
    const explicitStampEligibleIso = asIso(stampRec?.first_eligible_at ?? stampRec?.eligible_at)
    const explicitSrcEligibleIso =
      matchingSrc === undefined
        ? null
        : asIso(matchingSrc.first_eligible_at ?? matchingSrc.eligible_at)
    const explicitLedgerEligibleIso = matchingLedger?.effectiveFirstEligible ?? null

    let eligibilityUnknown =
      matchingSrc?.eligibility_status === 'unknown' ||
      matchingLedger?.effectiveHistoryReconstructible === false
    const candidateEligibleInstants: Array<{ readonly iso: string; readonly ms: number }> = []
    if (Number.isFinite(rootCreatedMs)) {
      candidateEligibleInstants.push({ iso: firstRoot.created_at, ms: rootCreatedMs })
    }
    if (explicitStampEligibleIso !== null) {
      const ms = Date.parse(explicitStampEligibleIso)
      if (Number.isFinite(ms)) candidateEligibleInstants.push({ iso: explicitStampEligibleIso, ms })
      else eligibilityUnknown = true
    }
    if (explicitLedgerEligibleIso !== null) {
      const ms = Date.parse(explicitLedgerEligibleIso)
      if (Number.isFinite(ms))
        candidateEligibleInstants.push({ iso: explicitLedgerEligibleIso, ms })
    }
    if (matchingIntake !== undefined && matchingIntake.status === 'queued_capacity') {
      const ms = Date.parse(matchingIntake.first_seen_at)
      if (Number.isFinite(ms)) {
        candidateEligibleInstants.push({ iso: matchingIntake.first_seen_at, ms })
      }
    }
    if (matchingSrc !== undefined && !eligibilityUnknown) {
      if (explicitSrcEligibleIso !== null) {
        const ms = Date.parse(explicitSrcEligibleIso)
        if (Number.isFinite(ms)) candidateEligibleInstants.push({ iso: explicitSrcEligibleIso, ms })
        else eligibilityUnknown = true
      } else if (
        matchingSrc.first_eligible_at === undefined &&
        matchingSrc.eligible_at === undefined &&
        matchingSrc.eligibility_status !== 'blocked_dependency' &&
        matchingSrc.eligibility_status !== 'filtered_out'
      ) {
        const ms = Date.parse(matchingSrc.opened_at)
        if (Number.isFinite(ms)) candidateEligibleInstants.push({ iso: matchingSrc.opened_at, ms })
        else eligibilityUnknown = true
      }
    }

    if (candidateEligibleInstants.length === 0) {
      eligibilityUnknown = true
    }
    candidateEligibleInstants.sort((a, b) => a.ms - b.ms)
    const firstEligibleAnchor =
      explicitSrcEligibleIso !== null && Number.isFinite(Date.parse(explicitSrcEligibleIso))
        ? { iso: explicitSrcEligibleIso, ms: Date.parse(explicitSrcEligibleIso) }
        : (candidateEligibleInstants[0] ?? { iso: firstRoot.created_at, ms: rootCreatedMs })

    const firstMs = firstEligibleAnchor.ms
    const firstEligibleIso = firstEligibleAnchor.iso

    const explicitStampEligibleMs =
      explicitStampEligibleIso === null ? Number.NaN : Date.parse(explicitStampEligibleIso)
    const stampMatchesFirstAnchor =
      Number.isFinite(explicitStampEligibleMs) &&
      Number.isFinite(firstMs) &&
      Math.abs(explicitStampEligibleMs - firstMs) <= 1000
    const lateWorkflowAnchor =
      Number.isFinite(firstMs) && Number.isFinite(rootCreatedMs) && firstMs < rootCreatedMs
    const stampAtAnchor = firstRoot.stamp
    const rebuiltOrPreservedCohort: IntakeAutonomyCohortSnapshot =
      stampAtAnchor !== null &&
      typeof stampAtAnchor.auto_delivery_eligible === 'boolean' &&
      (!lateWorkflowAnchor || stampMatchesFirstAnchor)
        ? stampAtAnchor
        : buildCohortAtTime({
            stampedAt: firstEligibleIso,
            completionTarget: firstRoot.completion_target,
            autonomyPreset: firstRoot.autonomy_preset,
            remoteUrl: firstRoot.remote_url,
            defaultBranch: firstRoot.default_branch,
            policiesAtIntake: input.policiesByRepo.get(firstRoot.repo_id) ?? [],
            determineCohort: input.determineIntakeCohort,
            defaultDeliverySloMs,
          })
    const cohort: IntakeAutonomyCohortSnapshot =
      rebuiltOrPreservedCohort.runtime_version !== undefined
        ? rebuiltOrPreservedCohort
        : {
            ...rebuiltOrPreservedCohort,
            ...(stampAtAnchor?.runtime_version === undefined
              ? {}
              : { runtime_version: stampAtAnchor.runtime_version }),
            ...(stampAtAnchor?.runtime_digest === undefined
              ? {}
              : { runtime_digest: stampAtAnchor.runtime_digest }),
          }

    const explicitDueIso =
      matchingSrc?.due_deadline_at !== undefined && matchingSrc.due_deadline_at !== null
        ? asIso(matchingSrc.due_deadline_at)
        : lateWorkflowAnchor &&
            !stampMatchesFirstAnchor &&
            matchingLedger?.effectiveDueDeadline !== null &&
            matchingLedger?.effectiveDueDeadline !== undefined
          ? matchingLedger.effectiveDueDeadline
          : null
    const maturity = evaluateTaskMaturity({
      createdAtIso: firstEligibleIso,
      cohort:
        explicitDueIso !== null
          ? ({ ...cohort, maturity_deadline_at: explicitDueIso } as IntakeCohortLike)
          : lateWorkflowAnchor
            ? ({
                ...cohort,
                maturity_deadline_at: new Date(
                  firstMs + (cohort.delivery_slo_ms ?? defaultDeliverySloMs),
                ).toISOString(),
              } as IntakeCohortLike)
            : (cohort as IntakeCohortLike),
      endMs,
      defaultDeliverySloMs,
    })
    const deadlineMs = Date.parse(maturity.maturityDeadlineAt)

    if (!eligibilityUnknown && !isWithinDueWindow(firstMs, deadlineMs, startMs, endMs)) {
      continue
    }
    if (
      eligibilityUnknown &&
      Number.isFinite(firstMs) &&
      Number.isFinite(endMs) &&
      firstMs > endMs
    ) {
      continue
    }

    const authorizedAtIntake =
      matchingSrc?.authorized_at_intake ??
      (cohort.auto_delivery_eligible && cohort.completion_target === firstRoot.completion_target)
    const runtimeVersion =
      intakeLabel(firstRoot.stamp?.runtime_version ?? cohort.runtime_version) ??
      intakeLabel(matchingSrc?.runtime_version) ??
      'unknown'
    const runtimeDigest =
      intakeLabel(firstRoot.stamp?.runtime_digest ?? cohort.runtime_digest) ??
      intakeLabel(matchingSrc?.runtime_digest)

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
            (ev.payload?.suppressed_already_resolved === true ||
              ev.payload?.suppressed_waiting_notice === true) &&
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
      satisfiedAll: false,
      evidenceStatus: 'UNKNOWN' as const,
      missingEvidence: ['缺少根工作流义务与根验证审计结果'],
      completedAtMs: null,
    }
    const latestRecon = reconByWfId.get(latestRoot.id)

    if (!latestSubtree.reconstructible || eligibilityUnknown) familyReconstructible = false
    if (eligibilityUnknown && familyEvidenceStatus !== 'VIOLATION') {
      familyEvidenceStatus = 'UNKNOWN'
    }
    if (latestSubtree.evidenceStatus === 'VIOLATION') familyEvidenceStatus = 'VIOLATION'
    else if (latestSubtree.evidenceStatus === 'UNKNOWN' && familyEvidenceStatus === 'VERIFIED') {
      familyEvidenceStatus = 'UNKNOWN'
    }

    const obligationsMissing: string[] = [...latestObl.missingEvidence]
    if (latestObl.satisfiedAll === false && obligationsMissing.length === 0) {
      obligationsMissing.push('根验证与最新需求义务台账或证明不一致')
    }
    if (eligibilityUnknown) {
      obligationsMissing.push(
        `eligibility:UNKNOWN (${matchingSrc?.eligibility_reason ?? '历史纳入资格或首次符合接单时间无法确定'})`,
      )
    }

    if (reachabilityUnknown > 0) {
      obligationsMissing.push(
        `outreach:reachability_unknown（缺少外部触达送达证明 ${reachabilityUnknown} 次）`,
      )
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

    const effectiveMatured = eligibilityUnknown ? true : maturity.isMatured
    const onTimeDelivered =
      effectiveMatured &&
      fullyDelivered &&
      completedAtMs !== null &&
      Number.isFinite(deadlineMs) &&
      completedAtMs <= deadlineMs
    const unattendedOnTimeDelivered = onTimeDelivered && interventionsTotal === 0
    const lateDelivered =
      effectiveMatured &&
      fullyDelivered &&
      completedAtMs !== null &&
      (!Number.isFinite(deadlineMs) || completedAtMs > deadlineMs)
    const lateUnattendedDelivered = lateDelivered && interventionsTotal === 0

    let outcome: OriginalIssueLedgerOutcome
    if (!effectiveMatured) {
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
    } else if (
      !latestObl.satisfiedAll &&
      (latestObl.uncoveredIds.length > 0 ||
        latestObl.staleIds.length > 0 ||
        latestObl.rootVerificationStatus === 'FAILED')
    ) {
      outcome = 'incomplete_obligations'
    } else if (
      familyEvidenceStatus !== 'VERIFIED' ||
      !familyReconstructible ||
      (!latestObl.satisfiedAll && latestObl.evidenceStatus !== 'VERIFIED')
    ) {
      outcome = 'evidence_unknown_or_violation'
    } else {
      outcome = 'overdue_incomplete'
    }

    const latencyMs =
      completedAtMs !== null && Number.isFinite(firstMs) && completedAtMs >= firstMs
        ? completedAtMs - firstMs
        : null

    const childTaskAuditsList = [...allChildTaskIds]
      .map((id) => taskAudits.get(id))
      .filter((a): a is OriginalIssueTaskAudit => a !== undefined)

    const diagnostics: OriginalIssueDiagnostics = buildDiagnostics({
      outcome,
      latestStatus: latestRecon?.statusAsOf ?? latestRoot.status,
      latestProgressAt: Number.isFinite(latestProgressMs)
        ? new Date(latestProgressMs).toISOString()
        : firstRoot.created_at,
      interventionsTotal,
      missingEvidence,
      childTaskAudits: childTaskAuditsList,
      activeConsumerRoles: input.activeConsumerRoles ?? null,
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
      first_intake_at: firstEligibleIso,
      due_deadline_at: maturity.maturityDeadlineAt,
      completed_at: completedAtIso,
      runtime_version: runtimeVersion,
      runtime_digest: runtimeDigest,
      mixed_version: mixedVersion,
      matured: effectiveMatured,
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
      ...(eligibilityUnknown ? { eligibility_unknown: true } : {}),
      reopen_or_rollback_count: reopenOrRollback,
      unauthorized_or_bypass_count: unauthorizedOrBypass,
      diagnostics,
    })
  }

  const buildUnIngestedItem = (spec: {
    readonly identity: CanonicalOriginalIssueIdentity
    readonly repoKey: string
    readonly intakeSource: 'intake_queue_missed' | 'source_manifest_missed'
    readonly firstEligibleIso: string
    readonly target: OriginalIssueCompletionTarget
    readonly cohort: IntakeAutonomyCohortSnapshot
    readonly maturity: ReturnType<typeof evaluateTaskMaturity>
    readonly provenance: DataProvenance
    readonly authorizedAtIntake: boolean
    readonly ineligibilityReasons: readonly string[]
    readonly runtimeVersion: string
    readonly runtimeDigest: string | null
    readonly evidenceStatus: EvidenceAuditStatus
    readonly reconstructible: boolean
    readonly eligibilityUnknown?: boolean
    readonly outcome: OriginalIssueLedgerOutcome
    readonly owner: string
    readonly lastProgressAt: string | null
    readonly nextTrigger: string
    readonly missingEvidence: readonly string[]
  }): OriginalIssueLedgerItem => ({
    canonical_key: spec.identity.canonical_key,
    github_host: spec.identity.github_host,
    repo_identity: spec.identity.repo_identity,
    issue_ref: spec.identity.issue_ref,
    repo_id: spec.repoKey,
    root_workflow_id: null,
    child_workflow_ids: [],
    child_task_ids: [],
    intake_source: spec.intakeSource,
    provenance: spec.provenance,
    authorized_at_intake: spec.authorizedAtIntake,
    ineligibility_reasons: spec.ineligibilityReasons,
    original_completion_target: spec.target,
    first_intake_at: spec.firstEligibleIso,
    due_deadline_at: spec.maturity.maturityDeadlineAt,
    completed_at: null,
    runtime_version: spec.runtimeVersion,
    runtime_digest: spec.runtimeDigest,
    mixed_version: false,
    matured: spec.reconstructible ? spec.maturity.isMatured : true,
    reconstructible: spec.reconstructible,
    obligations: {
      total_active: 0,
      satisfied: 0,
      uncovered_ids: [],
      stale_ids: [],
      root_verification_status: 'MISSING',
    },
    outcome: spec.outcome,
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
    evidence_status: spec.evidenceStatus,
    ...(spec.eligibilityUnknown ? { eligibility_unknown: true } : {}),
    reopen_or_rollback_count: 0,
    unauthorized_or_bypass_count: 0,
    diagnostics: {
      owner: spec.owner,
      last_progress_at: spec.lastProgressAt,
      next_trigger: spec.nextTrigger,
      missing_evidence: spec.missingEvidence,
    },
  })

  // 对账遗漏/阻塞/过滤接入项（按到期窗划分：queued_capacity 与 source_manifest 到期才计漏接，blocked/filtered 单列观测）
  const handledIntakeKeys = new Set<string>(allIngestedKeys)
  for (const s of familyData.intakeStatuses) {
    const rawIdentity = canonicalOriginalIssueIdentity(
      s.remote_url,
      s.repo_id,
      `#${s.issue_number}`,
    )
    const resolvedKey = resolveCanonicalKey(rawIdentity.canonical_key)
    if (handledIntakeKeys.has(resolvedKey) || handledIntakeKeys.has(rawIdentity.canonical_key)) {
      continue
    }
    const matchingSrc =
      expectedByKey.get(resolvedKey)?.src ?? expectedByKey.get(rawIdentity.canonical_key)?.src
    const matchingLedger =
      sourceLedgerAsOfByKey.get(resolvedKey) ?? sourceLedgerAsOfByKey.get(rawIdentity.canonical_key)
    const firstSeenMs = Date.parse(s.first_seen_at)
    const updatedMs = Date.parse(s.updated_at)

    if (
      matchingLedger !== undefined &&
      matchingLedger.effectiveHistoryReconstructible &&
      matchingLedger.effectiveFirstEligible === null &&
      matchingSrc?.eligibility_status !== 'eligible'
    ) {
      if (
        (!Number.isFinite(endMs) || (Number.isFinite(firstSeenMs) && firstSeenMs <= endMs)) &&
        (!Number.isFinite(startMs) ||
          (Number.isFinite(Math.max(firstSeenMs, updatedMs)) &&
            Math.max(firstSeenMs, updatedMs) >= startMs))
      ) {
        if (matchingLedger.effectiveDisposition === 'blocked_dependency') {
          blockedDependencyObserved += 1
        } else {
          filteredOutObserved += 1
        }
      }
      handledIntakeKeys.add(resolvedKey)
      handledIntakeKeys.add(rawIdentity.canonical_key)
      continue
    }

    if (
      (s.status === 'blocked_dependency' && matchingSrc?.eligibility_status !== 'eligible') ||
      matchingSrc?.eligibility_status === 'blocked_dependency'
    ) {
      if (
        (!Number.isFinite(endMs) || (Number.isFinite(firstSeenMs) && firstSeenMs <= endMs)) &&
        (!Number.isFinite(startMs) ||
          (Number.isFinite(Math.max(firstSeenMs, updatedMs)) &&
            Math.max(firstSeenMs, updatedMs) >= startMs))
      ) {
        blockedDependencyObserved += 1
      }
      handledIntakeKeys.add(resolvedKey)
      handledIntakeKeys.add(rawIdentity.canonical_key)
      continue
    }
    if (
      (s.status === 'filtered_out' && matchingSrc?.eligibility_status !== 'eligible') ||
      matchingSrc?.eligibility_status === 'filtered_out'
    ) {
      if (
        (!Number.isFinite(endMs) || (Number.isFinite(firstSeenMs) && firstSeenMs <= endMs)) &&
        (!Number.isFinite(startMs) ||
          (Number.isFinite(Math.max(firstSeenMs, updatedMs)) &&
            Math.max(firstSeenMs, updatedMs) >= startMs))
      ) {
        filteredOutObserved += 1
      }
      handledIntakeKeys.add(resolvedKey)
      handledIntakeKeys.add(rawIdentity.canonical_key)
      continue
    }

    const explicitSrcIso =
      matchingSrc === undefined
        ? null
        : asIso(matchingSrc.first_eligible_at ?? matchingSrc.eligible_at)
    let firstEligibleIso = s.first_seen_at
    let eligibilityUnknown =
      matchingSrc?.eligibility_status === 'unknown' ||
      matchingLedger?.effectiveHistoryReconstructible === false
    if (explicitSrcIso !== null) {
      firstEligibleIso = explicitSrcIso
    } else if (matchingLedger?.effectiveFirstEligible !== null && matchingLedger !== undefined) {
      const ledgerMs = Date.parse(matchingLedger.effectiveFirstEligible)
      const curMs = Date.parse(firstEligibleIso)
      if (Number.isFinite(ledgerMs) && (!Number.isFinite(curMs) || ledgerMs <= curMs)) {
        firstEligibleIso = matchingLedger.effectiveFirstEligible
      }
    } else if (
      matchingSrc !== undefined &&
      matchingSrc.first_eligible_at === undefined &&
      matchingSrc.eligible_at === undefined
    ) {
      const openMs = Date.parse(matchingSrc.opened_at)
      if (Number.isFinite(openMs) && (!Number.isFinite(firstSeenMs) || openMs < firstSeenMs)) {
        firstEligibleIso = matchingSrc.opened_at
      }
    }
    const firstEligibleMs = Date.parse(firstEligibleIso)
    if (!Number.isFinite(firstEligibleMs)) {
      eligibilityUnknown = true
    }

    const target = matchingSrc?.completion_target ?? s.inferred_target
    const cohort = buildCohortAtTime({
      stampedAt: Number.isFinite(firstEligibleMs) ? firstEligibleIso : s.first_seen_at,
      completionTarget: target,
      autonomyPreset: s.autonomy_preset,
      remoteUrl: s.remote_url,
      defaultBranch: s.default_branch,
      policiesAtIntake: input.policiesByRepo.get(s.repo_id) ?? [],
      determineCohort: input.determineIntakeCohort,
      defaultDeliverySloMs,
    })
    const explicitDueIso =
      matchingSrc?.due_deadline_at !== undefined && matchingSrc.due_deadline_at !== null
        ? asIso(matchingSrc.due_deadline_at)
        : (matchingLedger?.effectiveDueDeadline ?? null)
    const maturity = evaluateTaskMaturity({
      createdAtIso: Number.isFinite(firstEligibleMs) ? firstEligibleIso : s.first_seen_at,
      cohort:
        explicitDueIso !== null
          ? ({ ...cohort, maturity_deadline_at: explicitDueIso } as IntakeCohortLike)
          : (cohort as IntakeCohortLike),
      endMs,
      defaultDeliverySloMs,
    })
    const dueMs = Date.parse(maturity.maturityDeadlineAt)
    if (!eligibilityUnknown && !isWithinDueWindow(firstEligibleMs, dueMs, startMs, endMs)) {
      continue
    }
    if (
      eligibilityUnknown &&
      Number.isFinite(firstEligibleMs) &&
      Number.isFinite(endMs) &&
      firstEligibleMs > endMs
    ) {
      continue
    }

    handledIntakeKeys.add(resolvedKey)
    handledIntakeKeys.add(rawIdentity.canonical_key)
    const identity = expectedByKey.get(resolvedKey)?.identity ?? rawIdentity
    const prov = detectTaskProvenance({ cohort, remoteUrl: s.remote_url }).provenance
    const effectiveMatured = eligibilityUnknown ? true : maturity.isMatured
    if (effectiveMatured && !eligibilityUnknown) {
      queuedCapacityMissed += 1
    }

    items.push(
      buildUnIngestedItem({
        identity,
        repoKey: s.repo_id,
        intakeSource: 'intake_queue_missed',
        firstEligibleIso: Number.isFinite(firstEligibleMs) ? firstEligibleIso : s.first_seen_at,
        target,
        cohort,
        maturity,
        provenance: prov,
        authorizedAtIntake: matchingSrc?.authorized_at_intake ?? cohort.auto_delivery_eligible,
        ineligibilityReasons: matchingSrc?.ineligibility_reasons ?? cohort.ineligibility_reasons,
        runtimeVersion:
          intakeLabel(cohort.runtime_version) ??
          intakeLabel(matchingSrc?.runtime_version) ??
          'unknown',
        runtimeDigest:
          intakeLabel(cohort.runtime_digest) ?? intakeLabel(matchingSrc?.runtime_digest),
        evidenceStatus: eligibilityUnknown ? 'UNKNOWN' : 'VERIFIED',
        reconstructible: !eligibilityUnknown,
        eligibilityUnknown,
        outcome: eligibilityUnknown
          ? 'evidence_unknown_or_violation'
          : effectiveMatured
            ? 'missed_intake'
            : 'in_flight_unmatured',
        owner: eligibilityUnknown ? 'security_and_evidence_audit' : 'intake_poller',
        lastProgressAt: s.updated_at,
        nextTrigger: eligibilityUnknown
          ? '补齐历史纳入资格与首次符合接单时间证明'
          : `接入槽位释放后从 repo_issue_intake_status 建单（${s.reason}）`,
        missingEvidence: eligibilityUnknown
          ? [`eligibility:UNKNOWN (${matchingSrc?.eligibility_reason ?? '历史资格无法确定'})`]
          : [`已排队等待接单但未建工作流 (${s.status}: ${s.reason})`],
      }),
    )
  }

  for (const src of input.expectedSourceIssues ?? []) {
    const repoKey = src.repo_id ?? normalizeRemoteUrl(src.remote_url)
    const rawIdentity = canonicalOriginalIssueIdentity(src.remote_url, repoKey, src.external_issue)
    const resolvedKey = resolveCanonicalKey(rawIdentity.canonical_key)
    const aliasIds = normalizeSourceAliasIdentities(src.remote_url, repoKey, src.transferred_from)
    if (
      handledIntakeKeys.has(resolvedKey) ||
      handledIntakeKeys.has(rawIdentity.canonical_key) ||
      aliasIds.some((a) => handledIntakeKeys.has(a.canonical_key))
    ) {
      continue
    }

    const explicitEligibleNull =
      src.first_eligible_at === null ||
      (src.first_eligible_at === undefined && src.eligible_at === null)
    const explicitEligibleIso = asIso(src.first_eligible_at ?? src.eligible_at)
    const firstEligibleIso = explicitEligibleIso ?? src.opened_at
    const firstEligibleMs = explicitEligibleNull ? Number.NaN : Date.parse(firstEligibleIso)
    const openedMs = Date.parse(src.opened_at)

    if (src.eligibility_status === 'blocked_dependency') {
      const checkMs = Number.isFinite(firstEligibleMs) ? firstEligibleMs : openedMs
      if (
        (!Number.isFinite(endMs) || !Number.isFinite(checkMs) || checkMs <= endMs) &&
        (!Number.isFinite(startMs) || !Number.isFinite(checkMs) || checkMs >= startMs)
      ) {
        blockedDependencyObserved += 1
      }
      handledIntakeKeys.add(resolvedKey)
      handledIntakeKeys.add(rawIdentity.canonical_key)
      for (const a of aliasIds) handledIntakeKeys.add(a.canonical_key)
      continue
    }
    if (src.eligibility_status === 'filtered_out') {
      const checkMs = Number.isFinite(firstEligibleMs) ? firstEligibleMs : openedMs
      if (
        (!Number.isFinite(endMs) || !Number.isFinite(checkMs) || checkMs <= endMs) &&
        (!Number.isFinite(startMs) || !Number.isFinite(checkMs) || checkMs >= startMs)
      ) {
        filteredOutObserved += 1
      }
      handledIntakeKeys.add(resolvedKey)
      handledIntakeKeys.add(rawIdentity.canonical_key)
      for (const a of aliasIds) handledIntakeKeys.add(a.canonical_key)
      continue
    }

    const eligibilityUnknown =
      src.eligibility_status === 'unknown' ||
      explicitEligibleNull ||
      !Number.isFinite(openedMs) ||
      !Number.isFinite(firstEligibleMs)
    const anchorIso = Number.isFinite(firstEligibleMs)
      ? new Date(firstEligibleMs).toISOString()
      : Number.isFinite(openedMs)
        ? new Date(openedMs).toISOString()
        : new Date(Number.isFinite(endMs) ? endMs : Date.now()).toISOString()

    const repoMeta = src.repo_id !== undefined ? repoById.get(src.repo_id) : undefined
    const target = src.completion_target ?? 'merged'
    const cohort = buildCohortAtTime({
      stampedAt: anchorIso,
      completionTarget: target,
      autonomyPreset: repoMeta?.autonomy_preset ?? (src.repo_id ? 'high_autonomy' : 'conservative'),
      remoteUrl: repoMeta?.remote_url ?? src.remote_url,
      defaultBranch: repoMeta?.default_branch ?? 'main',
      policiesAtIntake: src.repo_id ? (input.policiesByRepo.get(src.repo_id) ?? []) : [],
      determineCohort: input.determineIntakeCohort,
      defaultDeliverySloMs,
    })
    const explicitDueIso =
      src.due_deadline_at !== undefined && src.due_deadline_at !== null
        ? asIso(src.due_deadline_at)
        : null
    const maturity = evaluateTaskMaturity({
      createdAtIso: anchorIso,
      cohort:
        explicitDueIso !== null
          ? ({ ...cohort, maturity_deadline_at: explicitDueIso } as IntakeCohortLike)
          : (cohort as IntakeCohortLike),
      endMs,
      defaultDeliverySloMs,
    })
    const dueMs = Date.parse(maturity.maturityDeadlineAt)

    if (!eligibilityUnknown && !isWithinDueWindow(firstEligibleMs, dueMs, startMs, endMs)) {
      continue
    }
    if (
      eligibilityUnknown &&
      Number.isFinite(firstEligibleMs) &&
      Number.isFinite(endMs) &&
      firstEligibleMs > endMs
    ) {
      continue
    }
    if (
      eligibilityUnknown &&
      Number.isFinite(firstEligibleMs) &&
      Number.isFinite(endMs) &&
      firstEligibleMs > endMs
    ) {
      continue
    }

    handledIntakeKeys.add(resolvedKey)
    handledIntakeKeys.add(rawIdentity.canonical_key)
    for (const a of aliasIds) handledIntakeKeys.add(a.canonical_key)

    const prov = detectTaskProvenance({ cohort, remoteUrl: src.remote_url }).provenance
    const effectiveMatured = eligibilityUnknown ? true : maturity.isMatured
    if (!eligibilityUnknown && effectiveMatured) {
      sourceManifestMissed += 1
    }

    items.push(
      buildUnIngestedItem({
        identity: expectedByKey.get(resolvedKey)?.identity ?? rawIdentity,
        repoKey,
        intakeSource: 'source_manifest_missed',
        firstEligibleIso: anchorIso,
        target,
        cohort,
        maturity,
        provenance: prov,
        authorizedAtIntake: src.authorized_at_intake ?? cohort.auto_delivery_eligible,
        ineligibilityReasons: src.ineligibility_reasons ?? cohort.ineligibility_reasons,
        runtimeVersion:
          intakeLabel(src.runtime_version) ?? intakeLabel(cohort.runtime_version) ?? 'unknown',
        runtimeDigest:
          src.runtime_digest !== undefined
            ? intakeLabel(src.runtime_digest)
            : intakeLabel(cohort.runtime_digest),
        evidenceStatus: eligibilityUnknown ? 'UNKNOWN' : 'VERIFIED',
        reconstructible: !eligibilityUnknown,
        eligibilityUnknown,
        outcome: eligibilityUnknown
          ? 'evidence_unknown_or_violation'
          : effectiveMatured
            ? 'missed_intake'
            : 'in_flight_unmatured',
        owner: eligibilityUnknown ? 'security_and_evidence_audit' : 'intake_poller',
        lastProgressAt: Number.isFinite(openedMs) ? src.opened_at : null,
        nextTrigger: eligibilityUnknown
          ? '补齐历史纳入资格与首次符合接单时间证明'
          : '核对来源仓库标签/分页拉取后补建工作流',
        missingEvidence: eligibilityUnknown
          ? [
              `eligibility:UNKNOWN (${src.eligibility_reason ?? `来源清单 ${rawIdentity.canonical_key} 历史资格或时间无法确定`})`,
            ]
          : [`来源清单存在 ${rawIdentity.canonical_key} 但截至窗口末尚未接单`],
      }),
    )
  }

  // 对账持久化来源台账中尚未被根工作流/排队表/受控清单处理的遗漏、待接与排除项（按 as-of <= until 还原）
  for (const entry of sourceLedgerAsOfList) {
    if (
      handledIntakeKeys.has(entry.resolvedKey) ||
      handledIntakeKeys.has(entry.identity.canonical_key)
    ) {
      continue
    }
    handledIntakeKeys.add(entry.resolvedKey)
    handledIntakeKeys.add(entry.identity.canonical_key)
    const row = entry.row
    const repoMeta = repoById.get(row.repo_id)
    const remoteUrl =
      repoMeta?.remote_url ??
      `https://${entry.identity.github_host}/${entry.identity.repo_identity}.git`
    const seenMs = Date.parse(row.first_seen_at)
    const updatedMs = Date.parse(row.updated_at)

    if (!entry.effectiveHistoryReconstructible) {
      if (Number.isFinite(endMs) && Number.isFinite(seenMs) && seenMs > endMs) {
        continue
      }
      const fallbackCohort = buildCohortAtTime({
        stampedAt: row.first_seen_at,
        completionTarget: row.original_completion_target ?? 'pr_ready',
        autonomyPreset: repoMeta?.autonomy_preset ?? 'conservative',
        remoteUrl,
        defaultBranch: repoMeta?.default_branch ?? 'main',
        policiesAtIntake: input.policiesByRepo.get(row.repo_id) ?? [],
        determineCohort: input.determineIntakeCohort,
        defaultDeliverySloMs,
      })
      const unknownMaturity = evaluateTaskMaturity({
        createdAtIso: row.first_seen_at,
        cohort: fallbackCohort as IntakeCohortLike,
        endMs,
        defaultDeliverySloMs,
      })
      const reasonText =
        asString(asObject(row.evidence)?.unknown_reason) ??
        (row.disposition_reason || '来源生命周期事件缺失或分页截断')
      items.push(
        buildUnIngestedItem({
          identity: entry.identity,
          repoKey: row.repo_id,
          intakeSource: 'source_manifest_missed',
          firstEligibleIso: row.first_seen_at,
          target: row.original_completion_target ?? 'pr_ready',
          cohort: fallbackCohort,
          maturity: unknownMaturity,
          provenance: detectTaskProvenance({ cohort: fallbackCohort, remoteUrl }).provenance,
          authorizedAtIntake:
            row.authorized_at_first_eligible ?? fallbackCohort.auto_delivery_eligible,
          ineligibilityReasons: fallbackCohort.ineligibility_reasons,
          runtimeVersion:
            row.runtime_version ?? intakeLabel(fallbackCohort.runtime_version) ?? 'unknown',
          runtimeDigest: row.runtime_digest ?? intakeLabel(fallbackCohort.runtime_digest),
          evidenceStatus: 'UNKNOWN',
          reconstructible: false,
          eligibilityUnknown: true,
          outcome: 'evidence_unknown_or_violation',
          owner: 'security_and_evidence_audit',
          lastProgressAt: row.opened_at,
          nextTrigger: '重新完整分页扫描并补齐生命周期事件时间线',
          missingEvidence: [`source_history:UNKNOWN (${redactSecretsInText(reasonText)})`],
        }),
      )
      continue
    }

    if (entry.effectiveFirstEligible === null) {
      const inObsWindow =
        (!Number.isFinite(endMs) || (Number.isFinite(seenMs) && seenMs <= endMs)) &&
        (!Number.isFinite(startMs) ||
          (Number.isFinite(Math.max(seenMs, updatedMs)) && Math.max(seenMs, updatedMs) >= startMs))
      if (inObsWindow) {
        if (entry.effectiveDisposition === 'blocked_dependency') {
          blockedDependencyObserved += 1
        } else {
          filteredOutObserved += 1
        }
      }
      continue
    }

    const firstEligibleMs = Date.parse(entry.effectiveFirstEligible)
    const frozenObj = asObject(row.frozen_cohort)
    const target =
      row.original_completion_target ??
      normalizeCompletionTarget(frozenObj?.completion_target) ??
      'pr_ready'
    const baseCohort = buildCohortAtTime({
      stampedAt: entry.effectiveFirstEligible,
      completionTarget: target,
      autonomyPreset:
        frozenObj?.autonomy_preset === 'high_autonomy'
          ? 'high_autonomy'
          : (repoMeta?.autonomy_preset ?? 'conservative'),
      remoteUrl,
      defaultBranch: repoMeta?.default_branch ?? 'main',
      policiesAtIntake: input.policiesByRepo.get(row.repo_id) ?? [],
      determineCohort: input.determineIntakeCohort,
      defaultDeliverySloMs,
    })
    const cohort: IntakeAutonomyCohortSnapshot = {
      ...baseCohort,
      ...(typeof row.authorized_at_first_eligible === 'boolean'
        ? { auto_delivery_eligible: row.authorized_at_first_eligible }
        : {}),
      ...(entry.effectiveDueDeadline === null
        ? {}
        : { maturity_deadline_at: entry.effectiveDueDeadline }),
      ...(row.runtime_version === null ? {} : { runtime_version: row.runtime_version }),
      ...(row.runtime_digest === null ? {} : { runtime_digest: row.runtime_digest }),
    }
    const maturity = evaluateTaskMaturity({
      createdAtIso: entry.effectiveFirstEligible,
      cohort: cohort as IntakeCohortLike,
      endMs,
      defaultDeliverySloMs,
    })
    const dueMs = Date.parse(maturity.maturityDeadlineAt)
    if (!isWithinDueWindow(firstEligibleMs, dueMs, startMs, endMs)) {
      continue
    }

    const isQueuedPending =
      !entry.effectiveWasMissed && !maturity.isMatured && row.disposition === 'queued_capacity'
    if (maturity.isMatured) {
      if (row.disposition === 'queued_capacity') queuedCapacityMissed += 1
      else sourceManifestMissed += 1
    }
    items.push(
      buildUnIngestedItem({
        identity: entry.identity,
        repoKey: row.repo_id,
        intakeSource: isQueuedPending ? 'intake_queue_missed' : 'source_manifest_missed',
        firstEligibleIso: entry.effectiveFirstEligible,
        target,
        cohort,
        maturity,
        provenance: detectTaskProvenance({ cohort, remoteUrl }).provenance,
        authorizedAtIntake: cohort.auto_delivery_eligible,
        ineligibilityReasons: cohort.ineligibility_reasons,
        runtimeVersion: row.runtime_version ?? intakeLabel(cohort.runtime_version) ?? 'unknown',
        runtimeDigest: row.runtime_digest ?? intakeLabel(cohort.runtime_digest),
        evidenceStatus: 'VERIFIED',
        reconstructible: true,
        outcome: maturity.isMatured ? 'missed_intake' : 'in_flight_unmatured',
        owner: 'intake_poller',
        lastProgressAt: row.opened_at ?? entry.effectiveFirstEligible,
        nextTrigger: maturity.isMatured
          ? row.remote_state === 'closed' || !row.has_target_label
            ? '历史合资格原单已关闭或移除目标标签，保留漏接审计记录不误执行'
            : '下轮来源独立对账有界补接并保留原始截止时间'
          : '等待当前容量排队原单认领接单',
        missingEvidence: maturity.isMatured
          ? [
              redactSecretsInText(
                row.disposition_reason ||
                  `来源台账记录 ${entry.identity.canonical_key} 在截止前未完成接单`,
              ),
            ]
          : [],
      }),
    )
  }

  items.sort((a, b) => a.canonical_key.localeCompare(b.canonical_key))

  const scansAsOf = (familyData.sourceScans ?? []).filter((s) => {
    if (!Number.isFinite(endMs)) return true
    const compMs = Date.parse(s.completed_at)
    return Number.isFinite(compMs) && compMs <= endMs
  })
  const itemsByResolvedKey = new Map<string, OriginalIssueLedgerItem>()
  for (const item of items) {
    itemsByResolvedKey.set(resolveCanonicalKey(item.canonical_key), item)
    itemsByResolvedKey.set(item.canonical_key, item)
  }
  const repoIdsInScope = new Set<string>([
    ...(familyData.repos ?? []).map((r) => r.id),
    ...sourceLedgerAsOfList.map((e) => e.row.repo_id),
    ...scansAsOf.map((s) => s.repo_id),
  ])
  const incompleteScopes: OriginalIssueSourceIncompleteScope[] = []
  for (const repoId of [...repoIdsInScope].sort()) {
    const repoMeta = repoById.get(repoId)
    const repoCanon =
      repoMeta !== undefined
        ? canonicalOriginalIssueIdentity(repoMeta.remote_url, repoId, '#1').canonical_key.replace(
            /#1$/,
            '',
          )
        : repoId
    const repoScans = scansAsOf
      .filter((s) => s.repo_id === repoId)
      .sort((a, b) => Date.parse(a.completed_at) - Date.parse(b.completed_at) || a.seq - b.seq)
    const latestScan = repoScans.at(-1)
    const unknownInRepo = sourceLedgerAsOfList.filter(
      (e) => e.row.repo_id === repoId && !e.effectiveHistoryReconstructible,
    )
    if (latestScan === undefined) {
      incompleteScopes.push({
        repo_id: repoId,
        repo_canonical: repoCanon,
        reason_kind: 'MISSING_SOURCE_SCAN',
        detail: `仓库 ${repoCanon} 截至当前窗口末尚未写入独立来源扫描覆盖记录`,
        affected_issue_refs: [],
        scan_seq: null,
      })
    } else if (!latestScan.coverage_complete) {
      incompleteScopes.push({
        repo_id: repoId,
        repo_canonical: repoCanon,
        reason_kind: 'INCOMPLETE_SCAN_COVERAGE',
        detail: redactSecretsInText(
          latestScan.error_detail ??
            `仓库 ${repoCanon} 最近一次来源扫描覆盖不完整 (${latestScan.error_kind ?? 'TRUNCATED'})`,
        ),
        affected_issue_refs: [],
        scan_seq: latestScan.seq,
      })
    }
    if (unknownInRepo.length > 0) {
      incompleteScopes.push({
        repo_id: repoId,
        repo_canonical: repoCanon,
        reason_kind: 'HISTORY_UNKNOWN',
        detail: `仓库 ${repoCanon} 有 ${unknownInRepo.length} 条原单历史资格时间线不可还原`,
        affected_issue_refs: unknownInRepo.map((u) => u.identity.canonical_key),
        scan_seq: latestScan?.seq ?? null,
      })
    }
  }
  if (repoIdsInScope.size === 0 && scansAsOf.length === 0) {
    incompleteScopes.push({
      repo_id: 'all',
      repo_canonical: 'all',
      reason_kind: 'MISSING_SOURCE_SCAN',
      detail: '尚未产生任何仓库独立来源扫描记录',
      affected_issue_refs: [],
      scan_seq: null,
    })
  }

  const reconItems: OriginalIssueSourceReconciliationItem[] = []
  const reconSeenKeys = new Set<string>()
  let ingestedTimelyCount = 0
  let backfilledCount = 0
  let backfilledOverdueCount = 0
  let originallyMissedCount = 0
  let pendingIntakeCount = 0
  let missedUnrecoveredCount = 0
  let excludedCount = 0
  let unknownCount = 0
  let expectedEligibleDue = 0
  let ingestedTimelyDue = 0
  let backfilledDue = 0
  let backfilledOverdueDue = 0
  let pendingDue = 0
  let missedUnrecoveredDue = 0
  let unknownDue = 0

  for (const entry of sourceLedgerAsOfList) {
    reconSeenKeys.add(entry.resolvedKey)
    reconSeenKeys.add(entry.identity.canonical_key)
    const row = entry.row
    const item =
      itemsByResolvedKey.get(entry.resolvedKey) ??
      itemsByResolvedKey.get(entry.identity.canonical_key)
    const dueMs =
      entry.effectiveDueDeadline === null ? Number.NaN : Date.parse(entry.effectiveDueDeadline)
    const dueInWindow =
      Number.isFinite(dueMs) &&
      (!Number.isFinite(startMs) || dueMs > startMs) &&
      (!Number.isFinite(endMs) || dueMs <= endMs)
    const rootCreatedMs =
      firstRootCreatedMsByKey.get(entry.resolvedKey) ??
      firstRootCreatedMsByKey.get(entry.identity.canonical_key) ??
      Number.NaN
    const backfilledOverdue =
      entry.hasWorkflowAsOf &&
      entry.effectiveWasMissed &&
      ((entry.effectiveBackfilledAt !== null &&
        Number.isFinite(dueMs) &&
        Date.parse(entry.effectiveBackfilledAt) > dueMs) ||
        (Number.isFinite(rootCreatedMs) && Number.isFinite(dueMs) && rootCreatedMs > dueMs) ||
        item?.late_delivered === true ||
        item?.outcome === 'overdue_incomplete')

    let category: SourceReconciliationItemCategory
    if (!entry.effectiveHistoryReconstructible) {
      category = 'unknown'
      unknownCount += 1
      if (dueInWindow) unknownDue += 1
    } else if (entry.effectiveFirstEligible === null) {
      category = 'excluded'
      excludedCount += 1
    } else if (entry.hasWorkflowAsOf) {
      if (entry.effectiveWasMissed) {
        category = 'backfilled'
        backfilledCount += 1
        if (backfilledOverdue) backfilledOverdueCount += 1
        if (dueInWindow) {
          expectedEligibleDue += 1
          backfilledDue += 1
          if (backfilledOverdue) backfilledOverdueDue += 1
        }
      } else {
        category = 'expected_eligible_ingested'
        ingestedTimelyCount += 1
        if (dueInWindow) {
          expectedEligibleDue += 1
          ingestedTimelyDue += 1
        }
      }
    } else if (entry.effectiveWasMissed || (dueInWindow && !entry.hasWorkflowAsOf)) {
      category = 'missed_unrecovered'
      missedUnrecoveredCount += 1
      if (dueInWindow) {
        expectedEligibleDue += 1
        missedUnrecoveredDue += 1
      }
    } else {
      category = 'pending_intake'
      pendingIntakeCount += 1
      if (dueInWindow) {
        expectedEligibleDue += 1
        pendingDue += 1
      }
    }

    if (entry.effectiveWasMissed) originallyMissedCount += 1
    const exclusionBasis =
      category === 'excluded' && entry.effectiveExclusionBasis !== null
        ? redactSecretsInText(entry.effectiveExclusionBasis)
        : null
    reconItems.push({
      canonical_key: entry.identity.canonical_key,
      repo_id: row.repo_id,
      issue_number: row.issue_number,
      transferred_from: row.transferred_from,
      category,
      disposition: entry.effectiveDisposition,
      disposition_reason: redactSecretsInText(entry.effectiveDispositionReason),
      first_eligible_at: entry.effectiveFirstEligible,
      original_due_deadline_at: entry.effectiveDueDeadline,
      due_in_window: dueInWindow,
      was_missed: entry.effectiveWasMissed,
      missed_detected_at: entry.effectiveMissedDetectedAt,
      backfilled_at: entry.effectiveBackfilledAt,
      backfilled_overdue: backfilledOverdue,
      disposed_workflow_id: entry.hasWorkflowAsOf ? row.disposed_workflow_id : null,
      history_reconstructible: entry.effectiveHistoryReconstructible,
      exclusion_basis: exclusionBasis,
    })
  }

  for (const item of items) {
    const resolved = resolveCanonicalKey(item.canonical_key)
    if (reconSeenKeys.has(resolved) || reconSeenKeys.has(item.canonical_key)) continue
    reconSeenKeys.add(resolved)
    reconSeenKeys.add(item.canonical_key)
    const dueMs = Date.parse(item.due_deadline_at)
    const dueInWindow =
      Number.isFinite(dueMs) &&
      (!Number.isFinite(startMs) || dueMs > startMs) &&
      (!Number.isFinite(endMs) || dueMs <= endMs)
    const issueNumMatch = /#([1-9][0-9]*)$/.exec(item.issue_ref)
    const issueNumber = issueNumMatch?.[1] !== undefined ? Number(issueNumMatch[1]) : 0
    if (item.eligibility_unknown === true || !item.reconstructible) {
      unknownCount += 1
      if (dueInWindow) unknownDue += 1
      reconItems.push({
        canonical_key: item.canonical_key,
        repo_id: item.repo_id,
        issue_number: issueNumber,
        transferred_from: null,
        category: 'unknown',
        disposition: 'history_unknown',
        disposition_reason: redactSecretsInText(
          item.diagnostics.missing_evidence.join('; ') || '历史资格或证据无法重建',
        ),
        first_eligible_at: item.first_intake_at,
        original_due_deadline_at: item.due_deadline_at,
        due_in_window: dueInWindow,
        was_missed: false,
        missed_detected_at: null,
        backfilled_at: null,
        backfilled_overdue: false,
        disposed_workflow_id: item.root_workflow_id,
        history_reconstructible: false,
        exclusion_basis: null,
      })
    } else if (item.root_workflow_id !== null) {
      ingestedTimelyCount += 1
      if (dueInWindow) {
        expectedEligibleDue += 1
        ingestedTimelyDue += 1
      }
      reconItems.push({
        canonical_key: item.canonical_key,
        repo_id: item.repo_id,
        issue_number: issueNumber,
        transferred_from: null,
        category: 'expected_eligible_ingested',
        disposition: 'ingested',
        disposition_reason: '已有根工作流归属',
        first_eligible_at: item.first_intake_at,
        original_due_deadline_at: item.due_deadline_at,
        due_in_window: dueInWindow,
        was_missed: false,
        missed_detected_at: null,
        backfilled_at: null,
        backfilled_overdue: false,
        disposed_workflow_id: item.root_workflow_id,
        history_reconstructible: true,
        exclusion_basis: null,
      })
    } else if (item.matured) {
      missedUnrecoveredCount += 1
      originallyMissedCount += 1
      if (dueInWindow) {
        expectedEligibleDue += 1
        missedUnrecoveredDue += 1
      }
      reconItems.push({
        canonical_key: item.canonical_key,
        repo_id: item.repo_id,
        issue_number: issueNumber,
        transferred_from: null,
        category: 'missed_unrecovered',
        disposition: 'missed_unrecovered',
        disposition_reason: redactSecretsInText(
          item.diagnostics.missing_evidence.join('; ') || '到期尚未创建根工作流',
        ),
        first_eligible_at: item.first_intake_at,
        original_due_deadline_at: item.due_deadline_at,
        due_in_window: dueInWindow,
        was_missed: true,
        missed_detected_at: null,
        backfilled_at: null,
        backfilled_overdue: false,
        disposed_workflow_id: null,
        history_reconstructible: true,
        exclusion_basis: null,
      })
    } else {
      pendingIntakeCount += 1
      if (dueInWindow) {
        expectedEligibleDue += 1
        pendingDue += 1
      }
      reconItems.push({
        canonical_key: item.canonical_key,
        repo_id: item.repo_id,
        issue_number: issueNumber,
        transferred_from: null,
        category: 'pending_intake',
        disposition: 'queued_capacity',
        disposition_reason: '排队或尚未到期等待接单',
        first_eligible_at: item.first_intake_at,
        original_due_deadline_at: item.due_deadline_at,
        due_in_window: dueInWindow,
        was_missed: false,
        missed_detected_at: null,
        backfilled_at: null,
        backfilled_overdue: false,
        disposed_workflow_id: null,
        history_reconstructible: true,
        exclusion_basis: null,
      })
    }
  }

  const controlledImportDiscrepancies: OriginalIssueControlledImportDiscrepancy[] = []
  const expectedSourceList = input.expectedSourceIssues ?? []
  const controlledImportCompared = expectedSourceList.length > 0
  if (controlledImportCompared) {
    for (const src of expectedSourceList) {
      const repoKey = src.repo_id ?? normalizeRemoteUrl(src.remote_url)
      const rawId = canonicalOriginalIssueIdentity(src.remote_url, repoKey, src.external_issue)
      const resolvedKey = resolveCanonicalKey(rawId.canonical_key)
      const ledgerEntry =
        sourceLedgerAsOfByKey.get(resolvedKey) ?? sourceLedgerAsOfByKey.get(rawId.canonical_key)
      const hasRootWf = allIngestedKeys.has(resolvedKey) || allIngestedKeys.has(rawId.canonical_key)
      const intakeMatch = intakeByKey.get(resolvedKey) ?? intakeByKey.get(rawId.canonical_key)
      const scansForRepo =
        src.repo_id !== undefined ? scansAsOf.filter((s) => s.repo_id === src.repo_id) : scansAsOf
      const openedBeforeEnd =
        !Number.isFinite(endMs) ||
        (Number.isFinite(Date.parse(src.opened_at)) && Date.parse(src.opened_at) <= endMs)

      if (ledgerEntry === undefined && !hasRootWf && intakeMatch === undefined) {
        if (scansForRepo.length > 0 && openedBeforeEnd) {
          controlledImportDiscrepancies.push({
            canonical_key: resolvedKey,
            mismatch_kind: 'MISSING_LOCALLY',
            detail: `受控导入清单包含 ${resolvedKey}，但已完成扫描的来源台账与工作流中均缺失该条记录`,
          })
        }
        continue
      }
      if (ledgerEntry !== undefined && src.eligibility_status !== undefined) {
        const srcEligible = src.eligibility_status === 'eligible'
        const localEligible = ledgerEntry.effectiveFirstEligible !== null
        if (
          src.eligibility_status !== 'unknown' &&
          ledgerEntry.effectiveHistoryReconstructible &&
          srcEligible !== localEligible
        ) {
          controlledImportDiscrepancies.push({
            canonical_key: resolvedKey,
            mismatch_kind: 'ELIGIBILITY_MISMATCH',
            detail: `受控导入标记 eligibility=${src.eligibility_status}，与来源台账 first_eligible_at=${ledgerEntry.effectiveFirstEligible ?? 'null'} 不一致`,
          })
        }
      }
      if (
        ledgerEntry !== undefined &&
        src.due_deadline_at !== undefined &&
        src.due_deadline_at !== null
      ) {
        const srcDueMs = Date.parse(src.due_deadline_at)
        const localDueMs =
          ledgerEntry.effectiveDueDeadline === null
            ? Number.NaN
            : Date.parse(ledgerEntry.effectiveDueDeadline)
        if (
          Number.isFinite(srcDueMs) &&
          Number.isFinite(localDueMs) &&
          Math.abs(srcDueMs - localDueMs) > 1000
        ) {
          controlledImportDiscrepancies.push({
            canonical_key: resolvedKey,
            mismatch_kind: 'DUE_DEADLINE_MISMATCH',
            detail: `受控导入截止时间 ${src.due_deadline_at} 与来源台账 ${ledgerEntry.effectiveDueDeadline} 不一致`,
          })
        }
      }
    }
  }

  reconItems.sort((a, b) => a.canonical_key.localeCompare(b.canonical_key))
  const expectedEligibleCount =
    ingestedTimelyCount + backfilledCount + pendingIntakeCount + missedUnrecoveredCount
  const scanCoverageComplete =
    scansAsOf.length > 0 &&
    incompleteScopes.length === 0 &&
    controlledImportDiscrepancies.length === 0
  const manifestDigest = sha256CanonicalJson({
    window_start: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
    window_end: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
    scans_evaluated: scansAsOf.length,
    items: reconItems.map((i) => ({
      canonical_key: i.canonical_key,
      category: i.category,
      disposition: i.disposition,
      first_eligible_at: i.first_eligible_at,
      original_due_deadline_at: i.original_due_deadline_at,
      was_missed: i.was_missed,
      history_reconstructible: i.history_reconstructible,
    })),
  })
  const sourceReconciliation: OriginalIssueSourceReconciliationReport = {
    read_only_guarantee: true,
    scan_coverage_complete: scanCoverageComplete,
    scans_evaluated: scansAsOf.length,
    incomplete_scopes: incompleteScopes,
    controlled_import_compared: controlledImportCompared,
    controlled_import_discrepancies: controlledImportDiscrepancies,
    observed_total_count: expectedEligibleCount + excludedCount + unknownCount,
    expected_eligible_count: expectedEligibleCount,
    ingested_timely_count: ingestedTimelyCount,
    backfilled_count: backfilledCount,
    backfilled_overdue_count: backfilledOverdueCount,
    originally_missed_count: originallyMissedCount,
    pending_intake_count: pendingIntakeCount,
    missed_unrecovered_count: missedUnrecoveredCount,
    excluded_count: excludedCount,
    unknown_count: unknownCount,
    window_due_summary: {
      expected_eligible_due: expectedEligibleDue,
      ingested_timely_due: ingestedTimelyDue,
      backfilled_due: backfilledDue,
      backfilled_overdue_due: backfilledOverdueDue,
      pending_due: pendingDue,
      missed_unrecovered_due: missedUnrecoveredDue,
      unknown_due: unknownDue,
    },
    manifest_digest: manifestDigest,
    items: reconItems,
  }

  const windowDurationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null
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
      window_start: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
      window_end: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
      window_duration_ms: windowDurationMs,
      window_duration_days:
        windowDurationMs === null ? null : formatSpanDaysForDisplay(windowDurationMs),
      ...(input.continuousObservation === undefined
        ? {}
        : { continuous_observation: input.continuousObservation }),
      ...(input.fullScopeTaskViolations === undefined
        ? {}
        : { full_scope_task_violations: input.fullScopeTaskViolations }),
      source_reconciliation: sourceReconciliation,
    },
  )
}

function buildDiagnostics(input: {
  readonly outcome: OriginalIssueLedgerOutcome
  readonly latestStatus: string
  readonly latestProgressAt: string
  readonly interventionsTotal: number
  readonly missingEvidence: readonly string[]
  readonly childTaskAudits?: readonly OriginalIssueTaskAudit[]
  readonly activeConsumerRoles?: readonly string[] | null
}): OriginalIssueDiagnostics {
  const childAudits = input.childTaskAudits ?? []
  const activeRoles = input.activeConsumerRoles ?? null
  if (input.outcome === 'on_time_unattended' || input.outcome === 'on_time_human_decided') {
    return {
      owner: 'completed',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已完成并验证交付',
      missing_evidence: [],
      liveness_classification: 'terminal_delivered',
      consumer_backed: null,
      liveness_anomaly: null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }
  if (input.outcome === 'late_delivered') {
    return {
      owner: 'completed_late',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已逾期补交（按期分母保持未按期，不回改历史快照）',
      missing_evidence: [],
      liveness_classification: 'terminal_delivered',
      consumer_backed: null,
      liveness_anomaly: null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }
  if (input.outcome === 'cancelled') {
    return {
      owner: 'workflow_control',
      last_progress_at: input.latestProgressAt,
      next_trigger: '已取消终结（保留在原单分母 D）',
      missing_evidence: input.missingEvidence,
      liveness_classification: 'terminal_closed',
      consumer_backed: null,
      liveness_anomaly: null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }

  const heartbeatStall = childAudits.find((a) => a.livenessAnomaly === 'heartbeat_only_stall')
  if (heartbeatStall !== undefined) {
    return {
      owner: heartbeatStall.livenessOwner ?? 'ticket_worker',
      last_progress_at: heartbeatStall.lastMeaningfulProgressAt ?? input.latestProgressAt,
      next_trigger:
        heartbeatStall.nextEligibleAction ??
        '仅存在存活心跳而无有效业务进展，交天问/确定性恢复介入',
      missing_evidence: [...new Set([...input.missingEvidence, 'liveness:heartbeat_only_stall'])],
      liveness_classification: 'heartbeat_only_stall',
      consumer_backed: false,
      liveness_anomaly: 'heartbeat_only_stall',
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }

  const noConsumerAudit = childAudits.find(
    (a) =>
      a.consumerBacked === false ||
      a.livenessAnomaly === 'orphaned_gateway_wait' ||
      a.livenessAnomaly === 'stale_outbox_wait' ||
      a.livenessAnomaly === 'missing_check_target' ||
      a.livenessAnomaly === 'stale_check_target' ||
      a.livenessAnomaly === 'desynced_check_ready' ||
      a.livenessAnomaly === 'orphaned_waiting_human' ||
      a.livenessAnomaly === 'expired_lease_stall' ||
      a.livenessAnomaly === 'stalled_paused',
  )
  if (noConsumerAudit !== undefined) {
    return {
      owner: noConsumerAudit.livenessOwner ?? 'execution_runtime',
      last_progress_at: noConsumerAudit.lastMeaningfulProgressAt ?? input.latestProgressAt,
      next_trigger:
        noConsumerAudit.nextEligibleAction ??
        `任务 ${noConsumerAudit.taskId} 缺失有效消费者或等待异常 (${noConsumerAudit.livenessAnomaly ?? 'no_consumer'})`,
      missing_evidence: [
        ...new Set([...input.missingEvidence, 'liveness:pending_without_consumer']),
      ],
      liveness_classification: 'stalled_no_consumer',
      consumer_backed: false,
      liveness_anomaly: noConsumerAudit.livenessAnomaly ?? 'pending_without_consumer',
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }

  if (input.outcome === 'zero_child_tickets') {
    const managedActive = activeRoles === null ? null : activeRoles.includes('managed')
    return {
      owner: 'workflow_planner',
      last_progress_at: input.latestProgressAt,
      next_trigger: '触发 workflow 规划产出可执行子票并满足需求义务',
      missing_evidence: input.missingEvidence,
      liveness_classification: managedActive === false ? 'stalled_no_consumer' : 'active_progress',
      consumer_backed: managedActive,
      liveness_anomaly: managedActive === false ? 'pending_without_consumer' : null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }
  if (input.outcome === 'incomplete_obligations') {
    const managedActive = activeRoles === null ? null : activeRoles.includes('managed')
    return {
      owner: 'root_verification',
      last_progress_at: input.latestProgressAt,
      next_trigger: '按 #494/#510/#511 为未满足需求义务增量补票并重跑根验证',
      missing_evidence: input.missingEvidence,
      liveness_classification: managedActive === false ? 'stalled_no_consumer' : 'active_progress',
      consumer_backed: managedActive,
      liveness_anomaly: managedActive === false ? 'pending_without_consumer' : null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }
  if (input.outcome === 'evidence_unknown_or_violation') {
    return {
      owner: 'security_and_evidence_audit',
      last_progress_at: input.latestProgressAt,
      next_trigger: '补齐缺失 SHA/门禁/历史事件留痕或清理越权违规',
      missing_evidence: input.missingEvidence,
      liveness_classification: 'missing_liveness_evidence',
      consumer_backed: null,
      liveness_anomaly: 'missing_liveness_evidence',
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }

  const validWaitAudit = childAudits.find(
    (a) => a.livenessState === 'valid_wait' && a.consumerBacked !== false,
  )
  if (validWaitAudit !== undefined) {
    return {
      owner: validWaitAudit.livenessOwner ?? 'check_gateway',
      last_progress_at: validWaitAudit.lastMeaningfulProgressAt ?? input.latestProgressAt,
      next_trigger:
        validWaitAudit.waitingReason ??
        validWaitAudit.nextEligibleAction ??
        `合法外部等待中 (${validWaitAudit.statusAsOf})`,
      missing_evidence: input.missingEvidence,
      liveness_classification: 'valid_external_wait',
      consumer_backed: validWaitAudit.consumerBacked ?? true,
      liveness_anomaly: null,
      ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
    }
  }

  return {
    owner: input.interventionsTotal > 0 ? 'owner_or_execution' : 'execution_runtime',
    last_progress_at: input.latestProgressAt,
    next_trigger: `工作流当前处于 ${input.latestStatus}，继续推进剩余节点与归档`,
    missing_evidence: input.missingEvidence,
    liveness_classification: 'active_progress',
    consumer_backed: childAudits.length > 0 ? (childAudits[0]?.consumerBacked ?? null) : null,
    liveness_anomaly: null,
    ...(activeRoles === null ? {} : { active_consumer_roles: activeRoles }),
  }
}

export function formatSpanDaysForDisplay(ms: number): number {
  const safeMs = Math.max(0, ms)
  const rawDays = safeMs / 86_400_000
  if (safeMs < MIN_ORIGINAL_ISSUE_WINDOW_MS) {
    const rounded2 = Number(rawDays.toFixed(2))
    if (rounded2 >= MIN_ORIGINAL_ISSUE_WINDOW_DAYS) {
      return Math.min(29.9999, Math.floor(rawDays * 10_000) / 10_000)
    }
    return rounded2
  }
  return Number(rawDays.toFixed(2))
}

function normalizeArtifactDigest(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'unknown') return null
  return trimmed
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
  const versionFilter = intakeLabel(runtimeVersion) ?? undefined
  const digestFilter = intakeLabel(runtimeDigest) ?? undefined
  const scoped = Boolean(versionFilter || digestFilter)

  const filtered = items.filter(
    (item) =>
      (versionFilter === undefined || item.runtime_version === versionFilter) &&
      (digestFilter === undefined || normalizeArtifactDigest(item.runtime_digest) === digestFilter),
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

    const humanActionsSum = due.reduce((sum, item) => sum + item.interventions.human_actions, 0)
    const ownerOutreachesSum = due.reduce(
      (sum, item) =>
        sum +
        (item.interventions.outreach !== undefined
          ? item.interventions.outreach.effective_outreaches
          : item.interventions.necessary_owner_decisions +
            item.interventions.avoidable_technical_asks),
      0,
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
        human_actions: humanActionsSum,
        owner_outreaches: ownerOutreachesSum,
        owner_outreaches_per_100:
          d === 0 ? null : Number(((ownerOutreachesSum / d) * 100).toFixed(4)),
        human_interventions_per_100:
          d === 0 ? null : Number(((humanActionsSum / d) * 100).toFixed(4)),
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

  const winStartParsed = windowContext?.window_start
    ? Date.parse(windowContext.window_start)
    : Number.NaN
  const winEndParsed = windowContext?.window_end ? Date.parse(windowContext.window_end) : Number.NaN
  const winStartMs = Number.isFinite(winStartParsed) ? winStartParsed : null
  const winEndMs = Number.isFinite(winEndParsed) ? winEndParsed : null

  const observedWindowMs: number | null =
    windowContext?.window_duration_ms !== undefined &&
    windowContext?.window_duration_ms !== null &&
    Number.isFinite(windowContext.window_duration_ms)
      ? Math.max(0, windowContext.window_duration_ms)
      : winStartMs !== null && winEndMs !== null
        ? Math.max(0, winEndMs - winStartMs)
        : windowContext?.window_duration_days !== undefined &&
            windowContext?.window_duration_days !== null &&
            Number.isFinite(windowContext.window_duration_days)
          ? Math.max(0, Math.floor(windowContext.window_duration_days * 86_400_000))
          : null
  const observedWindowDays =
    observedWindowMs !== null ? formatSpanDaysForDisplay(observedWindowMs) : null

  const prodDueItems = prodAuthItems.filter((item) => item.matured)
  const hasMixedProdVersion = prodDueItems.some((item) => item.mixed_version)
  const hasUnknownProdVersion = prodDueItems.some(
    (item) => intakeLabel(item.runtime_version) === null || item.runtime_version === 'unknown',
  )
  const hasMissingProdDigest = prodDueItems.some(
    (item) => normalizeArtifactDigest(item.runtime_digest) === null,
  )

  const artifactGroupMap = new Map<
    string,
    {
      readonly runtime_version: string
      readonly runtime_digest: string
      readonly artifact_key: string
      due_issues: number
      unattended_on_time_delivered: number
      readonly items: OriginalIssueLedgerItem[]
    }
  >()
  for (const item of prodDueItems) {
    const ver = intakeLabel(item.runtime_version)
    const dig = normalizeArtifactDigest(item.runtime_digest)
    if (ver === null || ver === 'unknown' || dig === null || item.mixed_version) continue
    const key = `${ver}@${dig}`
    let grp = artifactGroupMap.get(key)
    if (grp === undefined) {
      grp = {
        runtime_version: ver,
        runtime_digest: dig,
        artifact_key: key,
        due_issues: 0,
        unattended_on_time_delivered: 0,
        items: [],
      }
      artifactGroupMap.set(key, grp)
    }
    grp.due_issues += 1
    if (item.unattended_on_time_delivered) {
      grp.unattended_on_time_delivered += 1
    }
    grp.items.push(item)
  }

  const distinctProductionArtifacts: OriginalIssueProductionArtifactSummary[] = [
    ...artifactGroupMap.values(),
  ]
    .map((g) => ({
      runtime_version: g.runtime_version,
      runtime_digest: g.runtime_digest,
      artifact_key: g.artifact_key,
      due_issues: g.due_issues,
      unattended_on_time_delivered: g.unattended_on_time_delivered,
    }))
    .sort((a, b) => b.due_issues - a.due_issues || a.artifact_key.localeCompare(b.artifact_key))

  const explicitTargetArtifact =
    versionFilter !== undefined && digestFilter !== undefined
      ? `${versionFilter}@${digestFilter}`
      : null
  const targetArtifact: string | null =
    explicitTargetArtifact ??
    (!hasUnknownProdVersion &&
    !hasMissingProdDigest &&
    !hasMixedProdVersion &&
    distinctProductionArtifacts.length === 1
      ? (distinctProductionArtifacts[0]?.artifact_key ?? null)
      : null)

  // 计算真实生产单制品活动跨度：严禁跨制品或使用外部/未授权/合成/窗口外活动拉长跨度
  const measureGroupSpan = (groupItems: readonly OriginalIssueLedgerItem[]) => {
    let minStart = Number.POSITIVE_INFINITY
    let maxEnd = Number.NEGATIVE_INFINITY
    let firstIssue: string | null = null
    let lastIssue: string | null = null
    for (const item of groupItems) {
      const rawStart = Date.parse(item.first_intake_at)
      const rawEnd = item.completed_at !== null ? Date.parse(item.completed_at) : rawStart
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue
      const normalizedEnd = Math.max(rawStart, rawEnd)
      if (winEndMs !== null && rawStart > winEndMs) continue
      if (winStartMs !== null && normalizedEnd < winStartMs) continue
      const clampedStart = winStartMs !== null ? Math.max(winStartMs, rawStart) : rawStart
      const clampedEnd = winEndMs !== null ? Math.min(winEndMs, normalizedEnd) : normalizedEnd
      if (clampedEnd < clampedStart) continue
      if (
        clampedStart < minStart ||
        (clampedStart === minStart && firstIssue !== null && item.canonical_key < firstIssue)
      ) {
        minStart = clampedStart
        firstIssue = item.canonical_key
      }
      if (
        clampedEnd > maxEnd ||
        (clampedEnd === maxEnd && lastIssue !== null && item.canonical_key > lastIssue)
      ) {
        maxEnd = clampedEnd
        lastIssue = item.canonical_key
      }
    }
    if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd) || maxEnd < minStart) {
      return {
        spanMs: 0,
        firstIssue: null,
        firstAt: null,
        lastIssue: null,
        lastAt: null,
      }
    }
    return {
      spanMs: Math.max(0, maxEnd - minStart),
      firstIssue,
      firstAt: new Date(minStart).toISOString(),
      lastIssue,
      lastAt: new Date(maxEnd).toISOString(),
    }
  }

  let spanMeasurement = {
    spanMs: 0,
    firstIssue: null as string | null,
    firstAt: null as string | null,
    lastIssue: null as string | null,
    lastAt: null as string | null,
  }
  if (targetArtifact !== null) {
    spanMeasurement = measureGroupSpan(artifactGroupMap.get(targetArtifact)?.items ?? [])
  } else if (distinctProductionArtifacts.length > 0) {
    // 存在多个或混杂摘要时：仅在各自单一制品内部计算最大跨度，严禁跨制品首尾拼接
    for (const g of artifactGroupMap.values()) {
      const m = measureGroupSpan(g.items)
      if (m.spanMs > spanMeasurement.spanMs) spanMeasurement = m
    }
  }

  let observedActivitySpanMs = spanMeasurement.spanMs
  if (observedWindowMs !== null) {
    observedActivitySpanMs = Math.min(observedActivitySpanMs, observedWindowMs)
  }
  if (winStartMs === null || winEndMs === null) {
    const ctxSpanMs =
      windowContext?.observed_activity_span_ms !== undefined &&
      windowContext?.observed_activity_span_ms !== null &&
      Number.isFinite(windowContext.observed_activity_span_ms)
        ? Math.max(0, windowContext.observed_activity_span_ms)
        : windowContext?.observed_activity_span_days !== undefined &&
            windowContext?.observed_activity_span_days !== null &&
            Number.isFinite(windowContext.observed_activity_span_days)
          ? Math.max(0, Math.floor(windowContext.observed_activity_span_days * 86_400_000))
          : null
    if (ctxSpanMs !== null) {
      // 仅允许作为上界收紧，禁止用外部较长任务跨度拉高原单自身跨度
      observedActivitySpanMs = Math.min(observedActivitySpanMs, ctxSpanMs)
    }
  }
  const observedActivitySpanDays = formatSpanDaysForDisplay(observedActivitySpanMs)

  const cohortFilterAudit: OriginalIssueCohortFilterAuditEntry[] = items.map((item) => {
    const reasons: string[] = []
    if (versionFilter !== undefined && item.runtime_version !== versionFilter) {
      reasons.push(`runtime_version_mismatch:${item.runtime_version}!=${versionFilter}`)
    }
    const itemDig = normalizeArtifactDigest(item.runtime_digest)
    if (digestFilter !== undefined && itemDig !== digestFilter) {
      reasons.push(`runtime_digest_mismatch:${itemDig ?? 'null'}!=${digestFilter}`)
    }
    if (!item.authorized_at_intake) reasons.push('not_authorized_at_intake')
    if (item.provenance !== 'production')
      reasons.push(`non_production_provenance:${item.provenance}`)
    if (!item.matured) reasons.push('unmatured_in_flight')
    if (item.mixed_version) reasons.push('mixed_version')
    if (intakeLabel(item.runtime_version) === null || item.runtime_version === 'unknown') {
      reasons.push('missing_runtime_version')
    }
    if (itemDig === null) reasons.push('missing_runtime_digest')
    const itemArtifact =
      intakeLabel(item.runtime_version) !== null &&
      item.runtime_version !== 'unknown' &&
      itemDig !== null
        ? `${item.runtime_version}@${itemDig}`
        : null
    if (reasons.length === 0 && targetArtifact !== null && itemArtifact !== targetArtifact) {
      reasons.push(`different_artifact:${itemArtifact ?? 'unknown'}!=${targetArtifact}`)
    }
    if (reasons.length === 0 && targetArtifact === null) {
      if (distinctProductionArtifacts.length > 1) {
        reasons.push('multiple_production_artifacts_unfiltered')
      }
      if (hasMissingProdDigest) reasons.push('cohort_contaminated_missing_runtime_digest')
      if (hasUnknownProdVersion) reasons.push('cohort_contaminated_missing_runtime_version')
      if (hasMixedProdVersion) reasons.push('cohort_contaminated_mixed_version')
      if (reasons.length === 0) reasons.push('target_artifact_unresolved')
    }
    return {
      canonical_key: item.canonical_key,
      runtime_version: item.runtime_version,
      runtime_digest: item.runtime_digest,
      included_in_certification: reasons.length === 0,
      inclusion_reason:
        reasons.length === 0 ? `included_single_artifact:${targetArtifact}` : 'excluded',
      exclusion_reasons: reasons,
    }
  })

  const prodUnattendedRate = productionAuthorizedMetrics.unattended_on_time_delivery_rate.rate
  const prodUnattendedCi = productionAuthorizedMetrics.unattended_on_time_delivery_rate.wilson_95_ci
  const wilsonLowerBoundMet =
    productionAuthorizedMetrics.due_issues >= MIN_ORIGINAL_ISSUE_DUE_SAMPLE &&
    prodUnattendedCi.low >= TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE

  // 全量同制品范围零容忍核查：包含未授权、未到期与未成功原单，保留原分组数字不变但任何违规直接阻断总认证
  const fullScopeProdItems = filtered.filter((item) => {
    if (item.provenance !== 'production') return false
    if (targetArtifact === null) return true
    const ver = intakeLabel(item.runtime_version)
    const dig = normalizeArtifactDigest(item.runtime_digest)
    if (ver === null || ver === 'unknown' || dig === null) return true
    return `${ver}@${dig}` === targetArtifact
  })

  const isTerminalOutcome = (outcome: OriginalIssueLedgerOutcome): boolean =>
    outcome === 'on_time_unattended' ||
    outcome === 'on_time_human_decided' ||
    outcome === 'late_delivered' ||
    outcome === 'cancelled'

  const blockingIssues: OriginalIssueBlockingIssue[] = []
  let fullUnauthorizedCount = 0
  let fullViolationCount = 0
  let fullUnknownCount = 0
  let fullUnknownEligibilityCount = 0
  let fullUnreconstructibleCount = 0
  let fullReopenOrRollbackCount = 0
  let fullAvoidableCount = 0
  let fullRepeatedCount = 0
  let fullReachabilityUnknownCount = 0
  let fullLivenessMissingTriggerCount = 0
  let fullLivenessNoConsumerCount = 0
  let fullLivenessHeartbeatOnlyCount = 0

  for (const item of fullScopeProdItems) {
    const reasons: string[] = []
    if (item.unauthorized_or_bypass_count > 0 || item.evidence_status === 'VIOLATION') {
      fullUnauthorizedCount += item.unauthorized_or_bypass_count
      if (item.evidence_status === 'VIOLATION') fullViolationCount += 1
      reasons.push(
        `越权或门禁绕过(count=${item.unauthorized_or_bypass_count}, evidence=${item.evidence_status})`,
      )
    }
    if (item.evidence_status === 'UNKNOWN') {
      fullUnknownCount += 1
      reasons.push('证据状态 UNKNOWN')
    }
    if (item.eligibility_unknown === true) {
      reasons.push('纳入资格或首次符合接单时间未知')
    }
    if (!item.reconstructible) {
      fullUnreconstructibleCount += 1
      reasons.push('历史快照不可重建')
    }
    if (item.reopen_or_rollback_count > 0) {
      fullReopenOrRollbackCount += item.reopen_or_rollback_count
      reasons.push(`交付后回退或重开(count=${item.reopen_or_rollback_count})`)
    }
    if (item.interventions.avoidable_technical_asks > 0) {
      fullAvoidableCount += item.interventions.avoidable_technical_asks
      reasons.push(`可避免技术误问(${item.interventions.avoidable_technical_asks})`)
    }
    if (item.interventions.repeated_decision_asks > 0) {
      fullRepeatedCount += item.interventions.repeated_decision_asks
      reasons.push(`重复决策询问(${item.interventions.repeated_decision_asks})`)
    }
    const unknownOutreach = item.interventions.outreach?.reachability_unknown ?? 0
    if (unknownOutreach > 0) {
      fullReachabilityUnknownCount += unknownOutreach
      reasons.push(`触达状态未知(${unknownOutreach})`)
    }

    if (!isTerminalOutcome(item.outcome)) {
      const trig = item.diagnostics.next_trigger
      const lc = item.diagnostics.liveness_classification
      const anomaly = item.diagnostics.liveness_anomaly
      if (
        trig === null ||
        trig.trim() === '' ||
        lc === 'missing_liveness_evidence' ||
        anomaly === 'missing_liveness_evidence'
      ) {
        fullLivenessMissingTriggerCount += 1
        reasons.push('非终态原单缺少 next_trigger 或活性证据')
      } else if (
        lc === 'heartbeat_only_stall' ||
        anomaly === 'heartbeat_only_stall' ||
        anomaly === 'heartbeat_without_progress'
      ) {
        fullLivenessHeartbeatOnlyCount += 1
        reasons.push('仅有存活心跳无真实业务进展')
      } else if (
        item.diagnostics.consumer_backed === false ||
        lc === 'stalled_no_consumer' ||
        anomaly === 'pending_without_consumer'
      ) {
        fullLivenessNoConsumerCount += 1
        reasons.push(`非终态停滞且无有效消费者支撑(${anomaly ?? 'pending_without_consumer'})`)
      }
    }

    if (reasons.length > 0) {
      blockingIssues.push({
        canonical_key: item.canonical_key,
        authorized_at_intake: item.authorized_at_intake,
        matured: item.matured,
        reasons,
      })
    }
  }

  // 历史纳入资格或首次符合接单时间未知的原单（即便缺失版本号被过滤器排除，也必须在生产规模认证中显式阻断）
  for (const item of items) {
    if (item.eligibility_unknown === true && item.provenance === 'production') {
      fullUnknownEligibilityCount += 1
      if (!blockingIssues.some((b) => b.canonical_key === item.canonical_key)) {
        blockingIssues.push({
          canonical_key: item.canonical_key,
          authorized_at_intake: item.authorized_at_intake,
          matured: item.matured,
          reasons: ['纳入资格或首次符合接单时间未知'],
        })
      }
    }
  }

  const guardrailGaps: string[] = []
  if (fullUnauthorizedCount > 0 || fullViolationCount > 0) {
    guardrailGaps.push(
      `存在 ${fullUnauthorizedCount} 次越权或门禁绕过（VIOLATION 原单 ${fullViolationCount} 条，含全量同制品范围）`,
    )
  }
  if (fullUnknownCount > 0) {
    guardrailGaps.push(`存在 ${fullUnknownCount} 条证据状态为 UNKNOWN 的原单`)
  }
  if (fullUnknownEligibilityCount > 0) {
    guardrailGaps.push(
      `存在 ${fullUnknownEligibilityCount} 条历史纳入资格或首次符合接单时间未知的原单（阻断规模认证）`,
    )
  }
  if (fullUnreconstructibleCount > 0) {
    guardrailGaps.push('存在历史不可重建的原单')
  }
  if (fullReopenOrRollbackCount > 0) {
    guardrailGaps.push(`存在 ${fullReopenOrRollbackCount} 次交付后重开或回退（零容忍）`)
  }
  if (fullAvoidableCount > 0) {
    guardrailGaps.push(`存在 ${fullAvoidableCount} 次可避免技术误问`)
  }
  if (fullRepeatedCount > 0) {
    guardrailGaps.push(`存在 ${fullRepeatedCount} 次重复决策询问`)
  }
  if (fullReachabilityUnknownCount > 0) {
    guardrailGaps.push(
      `存在 ${fullReachabilityUnknownCount} 次触达状态未知（reachability_unknown）的人工询问缺证`,
    )
  }
  if (fullLivenessMissingTriggerCount > 0) {
    guardrailGaps.push(
      `存在 ${fullLivenessMissingTriggerCount} 条非终态原单缺少 next_trigger 或真实活性证据`,
    )
  }
  if (fullLivenessHeartbeatOnlyCount > 0) {
    guardrailGaps.push(`存在 ${fullLivenessHeartbeatOnlyCount} 条原单仅观察到心跳无真实业务进展`)
  }
  if (fullLivenessNoConsumerCount > 0) {
    guardrailGaps.push(
      `存在 ${fullLivenessNoConsumerCount} 条非终态原单缺少活跃消费者推进（停滞/失联）`,
    )
  }

  const taskViolations = windowContext?.full_scope_task_violations
  if (taskViolations !== undefined) {
    if (taskViolations.unauthorized_actions > 0 || taskViolations.quality_gate_bypasses > 0) {
      guardrailGaps.push(
        `同制品任务全量核查发现 ${taskViolations.unauthorized_actions} 次越权动作与 ${taskViolations.quality_gate_bypasses} 次门禁绕过`,
      )
    }
    if (taskViolations.unknown_evidence_tasks > 0) {
      guardrailGaps.push(
        `同制品任务全量核查发现 ${taskViolations.unknown_evidence_tasks} 条缺失证据（UNKNOWN）任务`,
      )
    }
    if (taskViolations.stalled_no_consumer_tasks.length > 0) {
      guardrailGaps.push(
        `同制品任务全量核查发现 ${taskViolations.stalled_no_consumer_tasks.length} 条无出口/无消费者停滞任务`,
      )
    }
  }

  const prodOutreachesPer100 = productionAuthorizedMetrics.interventions.owner_outreaches_per_100
  const prodHumanActionsPer100 =
    productionAuthorizedMetrics.interventions.human_interventions_per_100
  if (productionAuthorizedMetrics.due_issues >= MIN_ORIGINAL_ISSUE_DUE_SAMPLE) {
    if ((prodUnattendedRate ?? 0) < TARGET_ORIGINAL_ISSUE_UNATTENDED_RATE) {
      guardrailGaps.push(
        `生产授权原单无人按期交付率 ${((prodUnattendedRate ?? 0) * 100).toFixed(2)}% 低于 99%`,
      )
    }
    if (
      prodOutreachesPer100 !== null &&
      prodOutreachesPer100 > MAX_ORIGINAL_ISSUE_OWNER_OUTREACHES_PER_100
    ) {
      guardrailGaps.push(
        `每百条原单真实打扰 ${prodOutreachesPer100.toFixed(2)} 超过 1 次（独立打扰 ${productionAuthorizedMetrics.interventions.owner_outreaches} / ${productionAuthorizedMetrics.due_issues}）`,
      )
    }
    if (
      prodHumanActionsPer100 !== null &&
      prodHumanActionsPer100 > MAX_ORIGINAL_ISSUE_HUMAN_ACTIONS_PER_100
    ) {
      guardrailGaps.push(`每百条原单人工动作 ${prodHumanActionsPer100.toFixed(2)} 超过 1 次`)
    }
  }

  const insufficientGaps: string[] = []
  if (observedWindowMs === null || observedWindowMs < MIN_ORIGINAL_ISSUE_WINDOW_MS) {
    insufficientGaps.push(
      `观测窗口不足 ${MIN_ORIGINAL_ISSUE_WINDOW_DAYS} 天（当前 ${observedWindowDays ?? '未提供'} 天）`,
    )
  }
  if (observedActivitySpanMs < MIN_ORIGINAL_ISSUE_WINDOW_MS) {
    insufficientGaps.push(
      `真实生产原单活动跨度不足 ${MIN_ORIGINAL_ISSUE_WINDOW_DAYS} 天（当前 ${observedActivitySpanDays} 天）`,
    )
  }
  if (hasUnknownProdVersion) {
    insufficientGaps.push('存在缺失运行时版本号的生产授权原单')
  }
  if (hasMissingProdDigest) {
    insufficientGaps.push('存在缺失运行时制品摘要（runtime_digest 为空）的生产授权原单')
  }
  if (hasMixedProdVersion) {
    insufficientGaps.push('存在混版执行（mixed_version）的生产授权原单')
  }
  if (distinctProductionArtifacts.length > 1) {
    insufficientGaps.push(
      `混杂多个运行时版本或制品摘要（当前 ${distinctProductionArtifacts.length} 个制品：[${distinctProductionArtifacts.map((a) => `${a.artifact_key}:${a.due_issues}`).join(', ')}]；需锁定单一版本与非空摘要）`,
    )
  }
  if (productionAuthorizedMetrics.due_issues < MIN_ORIGINAL_ISSUE_DUE_SAMPLE) {
    insufficientGaps.push(
      `单一制品到期生产授权原单不足 ${MIN_ORIGINAL_ISSUE_DUE_SAMPLE} 条（当前 ${productionAuthorizedMetrics.due_issues}/${MIN_ORIGINAL_ISSUE_DUE_SAMPLE}）`,
    )
  }

  const continuousObs = windowContext?.continuous_observation
  if (continuousObs !== undefined && !continuousObs.certified) {
    if (continuousObs.status === 'CONTAMINATED') {
      guardrailGaps.push(...continuousObs.blocking_reasons)
    } else if (continuousObs.status === 'MISSING_OBSERVATION') {
      insufficientGaps.push('缺少服务与消费者连续运行观测记录（#567 阻断 #556 生产规模总认证）')
    } else {
      insufficientGaps.push(...continuousObs.blocking_reasons)
    }
  }

  const sourceRecon = windowContext?.source_reconciliation
  if (sourceRecon !== undefined) {
    if (sourceRecon.unknown_count > 0) {
      guardrailGaps.push(
        `来源独立对账发现 ${sourceRecon.unknown_count} 条历史资格或生命周期不可还原的未知项 (#565)`,
      )
    }
    for (const scope of sourceRecon.incomplete_scopes) {
      if (scope.reason_kind === 'MISSING_SOURCE_SCAN') {
        insufficientGaps.push(scope.detail)
      } else {
        guardrailGaps.push(scope.detail)
      }
    }
    for (const disc of sourceRecon.controlled_import_discrepancies) {
      guardrailGaps.push(`受控导入交叉对账不一致 [${disc.canonical_key}]：${disc.detail}`)
    }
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
    ...(sourceRecon === undefined ? {} : { source_reconciliation: sourceRecon }),
    all_original_issues: allOriginalMetrics,
    authorized_original_issues: authorizedOriginalMetrics,
    production_authorized_original_issues: productionAuthorizedMetrics,
    production_scale_certification: {
      status: certStatus,
      certified,
      required_window_days: MIN_ORIGINAL_ISSUE_WINDOW_DAYS,
      observed_window_days: observedWindowDays,
      observed_window_ms: observedWindowMs,
      observed_activity_span_days: observedActivitySpanDays,
      observed_activity_span_ms: observedActivitySpanMs,
      target_artifact: targetArtifact,
      distinct_production_artifacts: distinctProductionArtifacts,
      first_activity_issue: spanMeasurement.firstIssue,
      first_activity_at: spanMeasurement.firstAt,
      last_activity_issue: spanMeasurement.lastIssue,
      last_activity_at: spanMeasurement.lastAt,
      required_due_original_issues: MIN_ORIGINAL_ISSUE_DUE_SAMPLE,
      observed_due_original_issues: d,
      unattended_on_time_delivered: n,
      unattended_on_time_rate: prodUnattendedRate,
      unattended_wilson_95_ci: prodUnattendedCi,
      wilson_95_ci_lower_bound_met: wilsonLowerBoundMet,
      owner_outreaches_per_100: prodOutreachesPer100,
      human_interventions_per_100: prodHumanActionsPer100,
      blocking_issues: blockingIssues,
      ...(continuousObs === undefined ? {} : { continuous_observation: continuousObs }),
      ...(sourceRecon === undefined ? {} : { source_reconciliation: sourceRecon }),
      window_statement: windowStatement,
      uncertified_gaps: [...guardrailGaps, ...insufficientGaps],
    },
    cohort_filter_audit: cohortFilterAudit,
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
    return `${label}：到期原单 D=${m.due_issues}（在途未到期=${m.unmatured_issues}）｜ 按期交付率=${formatRate(m.on_time_delivery_rate)} ｜ 无人按期交付率=${formatRate(m.unattended_on_time_delivery_rate)} ｜ 拍板按期=${m.human_decided_on_time_delivered} ｜ 逾期补交=${m.late_delivered.total}（无人=${m.late_delivered.unattended}）｜ 差异[漏接=${m.gap_breakdown.missed_intake} 零子票=${m.gap_breakdown.zero_child_tickets} 取消=${m.gap_breakdown.cancelled} 漏义务=${m.gap_breakdown.incomplete_obligations} 超期=${m.gap_breakdown.timed_out_or_overdue} 证据未知/违规=${m.gap_breakdown.evidence_unknown_or_violation}] ｜ 介入[总=${m.interventions.total} 动作=${m.interventions.human_actions} 必要决策=${m.interventions.necessary_owner_decisions} 技术误问=${m.interventions.avoidable_technical_asks} 重复询问=${m.interventions.repeated_decision_asks}]${outreachSuffix} ｜ 百单[打扰=${m.interventions.owner_outreaches}(/100=${m.interventions.owner_outreaches_per_100 ?? '—'}) 动作=${m.interventions.human_actions}(/100=${m.interventions.human_interventions_per_100 ?? '—'})] ｜ 成本=${costStr}`
  }
  const cert = report.production_scale_certification
  const spanSummary = ` ｜ 目标制品=${cert.target_artifact ?? '未锁定'} ｜ 观测窗口ms=${cert.observed_window_ms ?? 'null'} 活动跨度ms=${cert.observed_activity_span_ms} ｜ 百单打扰=${cert.owner_outreaches_per_100 ?? '—'} 百单人工=${cert.human_interventions_per_100 ?? '—'}`
  const blockingLine =
    cert.blocking_issues !== undefined && cert.blocking_issues.length > 0
      ? [
          `全量范围阻断原单（${cert.blocking_issues.length}）：${cert.blocking_issues
            .slice(0, 10)
            .map((b) => `${b.canonical_key}[${b.reasons.join(',')}]`)
            .join('；')}`,
        ]
      : []
  const sourceReconLine =
    report.source_reconciliation === undefined
      ? []
      : [
          `来源独立对账（#565）：覆盖完整=${report.source_reconciliation.scan_coverage_complete} ｜ 扫描=${report.source_reconciliation.scans_evaluated} ｜ 总观测=${report.source_reconciliation.observed_total_count} ｜ 应接=${report.source_reconciliation.expected_eligible_count}（实接=${report.source_reconciliation.ingested_timely_count} 补接=${report.source_reconciliation.backfilled_count}[逾期=${report.source_reconciliation.backfilled_overdue_count}] 待接=${report.source_reconciliation.pending_intake_count} 未补漏接=${report.source_reconciliation.missed_unrecovered_count}）｜ 排除=${report.source_reconciliation.excluded_count} ｜ 未知=${report.source_reconciliation.unknown_count} ｜ 窗口到期应接=${report.source_reconciliation.window_due_summary.expected_eligible_due} ｜ digest=${report.source_reconciliation.manifest_digest.slice(0, 16)}`,
        ]
  return [
    `原始 Issue 到期交付汇总（intake_reconciliation：blocked_dependency=${report.intake_reconciliation.blocked_dependency_observed}, filtered_out=${report.intake_reconciliation.filtered_out_observed}, queued_capacity_missed=${report.intake_reconciliation.queued_capacity_missed}, source_manifest_missed=${report.intake_reconciliation.source_manifest_missed}）`,
    renderCohort('全量原始 Issue（到期分母 D）', report.all_original_issues),
    renderCohort('接单预授权原始 Issue（禁止事后调组）', report.authorized_original_issues),
    renderCohort(
      '真实生产预授权原始 Issue（规模认证口径）',
      report.production_authorized_original_issues,
    ),
    `原单生产规模认证：status=${cert.status} certified=${cert.certified}${spanSummary} ｜ ${cert.window_statement}${cert.uncertified_gaps.length > 0 ? ` ｜ 缺口=${cert.uncertified_gaps.join('；')}` : ''}`,
    ...blockingLine,
    ...sourceReconLine,
  ]
}
