/**
 * 生产自治评测、接单队列资格盖章与人工介入归因投影（#362 / #365）。
 *
 * 设计约束：
 *   - **不可事后剔除队列**：在接单创建 workflow/ticket 同一事务内依据版本化授权策略与
 *     `completion_target` 确定并落盘 `intake_autonomy_cohort`（写入 append-only 事件与
 *     initial handoff）；旧记录严格按 `created_at` 时刻有效策略时间旅行重建。
 *   - **双口径与严格分母**：同时输出 `authorized_cohort`（授权内队列）与 `all_tasks`（全量），
 *     窗口内全部未完成、失败、取消、超时与卡住任务一律保留在分母，绝不静默剔除或充当成功。
 *   - **诚实生产裁决**：低于 30 天观测窗口或低于 300 条到期合格样本时，必须显式输出
 *     `INSUFFICIENT_SAMPLE` 及样本缺口与 95% Wilson 置信区间，绝不降低标准假称达标。
 */

import type { PoolClient } from 'pg'
import type { ManagedTicketStatus } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import type { AutonomyPreset } from '../../shared/redline-policy.js'
import {
  supervisorActionLabel,
  supervisorTriggerLabel,
} from '../../shared/rescue-causality-labels.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import { queryServiceObservations, type ServiceObservationRow } from '../service/observation.js'
import {
  type AuditActionIntentRow,
  type AuditCheckObservationRow,
  type AuditCheckTargetRow,
  type AuditOutboxRow,
  type AuditPermitRow,
  aggregateParentDelivery,
  asIso,
  asNum,
  asObject,
  asString,
  auditHumanInterventions,
  auditRescueCausality,
  auditTaskSecurityAndQuality,
  buildSupersededTimestampMap,
  type DataProvenance,
  detectTaskProvenance,
  type EvidenceAuditStatus,
  evaluateTaskMaturity,
  type HumanInterventionRevisionAudit,
  type HumanRiskClassification,
  type IntakeAutonomyCohortSnapshot,
  isManualOperatorPauseEvent,
  normalizeRequestsAsOf,
  normalizeStagesAsOf,
  type ParentDeliveryMetrics,
  type ParentWorkflowInfo,
  type ParentWorkflowNodeInfo,
  type PolicyAuditCandidate,
  type RescueIncidentRecord,
  reconstructTaskStateAsOf,
  type TaskEvaluationCategory,
} from './autonomy-evaluation-audit.js'
import {
  type IssueTaskAudit,
  type MergedOriginalIssueMetrics,
  originalIssueOutcomes,
  type QueryRunner,
  readOriginalIssueNodes,
  summarizeMergedOriginalIssues,
} from './autonomy-evaluation-issues.js'
import {
  type CanonicalOriginalIssueIdentity,
  canonicalOriginalIssueIdentity,
  computeOriginalIssueWilson95Ci,
  type ExpectedSourceIssueInput,
  evaluateOriginalIssueDelivery,
  formatOriginalIssueDeliveryLines,
  formatSpanDaysForDisplay,
  type OriginalIssueCohortMetrics,
  type OriginalIssueDeliveryReport,
  type OriginalIssueDiagnostics,
  type OriginalIssueIntakeReconciliation,
  type OriginalIssueLatencySummary,
  type OriginalIssueLedgerItem,
  type OriginalIssueLedgerOutcome,
  type OriginalIssueProductionScaleCertification,
  type OriginalIssueRateSummary,
  type OriginalIssueTaskAudit,
  type OriginalIssueWilsonInterval,
  type OriginalIssueWindowContext,
  readOriginalIssueFamilyData,
  summarizeOriginalIssueDelivery,
} from './autonomy-evaluation-original-issues.js'
import {
  auditContinuousServiceObservation,
  type ContinuousServiceObservationReport,
  type ServiceObservationContract,
  type ServiceObservationSegmentInput,
} from './autonomy-service-observation.js'
import {
  computeMeaningfulProgressFromRecords,
  evaluateTicketLiveness,
  type LivenessAnomalyKind,
} from './liveness-policy.js'
import { objectRecord } from './ticket-store.js'

export type {
  CanonicalOriginalIssueIdentity,
  DataProvenance,
  EvidenceAuditStatus,
  ExpectedSourceIssueInput,
  HumanRiskClassification,
  IntakeAutonomyCohortSnapshot,
  OriginalIssueCohortMetrics,
  OriginalIssueDeliveryReport,
  OriginalIssueDiagnostics,
  OriginalIssueIntakeReconciliation,
  OriginalIssueLatencySummary,
  OriginalIssueLedgerItem,
  OriginalIssueLedgerOutcome,
  OriginalIssueProductionScaleCertification,
  OriginalIssueRateSummary,
  OriginalIssueWilsonInterval,
  OriginalIssueWindowContext,
  ParentDeliveryMetrics,
  QueryRunner,
  RescueIncidentRecord,
  TaskEvaluationCategory,
}
export {
  canonicalOriginalIssueIdentity,
  computeOriginalIssueWilson95Ci,
  formatOriginalIssueDeliveryLines,
  summarizeOriginalIssueDelivery,
}

export const MIN_PRODUCTION_WINDOW_DAYS = 30
export const MIN_PRODUCTION_COHORT_TASKS = 300
export const TARGET_UNATTENDED_DELIVERY_RATE = 0.99
export const MAX_HUMAN_INTERVENTIONS_PER_100 = 1
export const AUTONOMY_EVALUATION_PROTOCOL_VERSION = 'keel-autonomy-eval-v2'
export const DEFAULT_RUNTIME_VERSION = readRuntimeVersion()
export const UNKNOWN_RUNTIME_VERSION = 'unknown'
export const DEFAULT_DELIVERY_SLO_MS = 24 * 60 * 60 * 1000

export interface WilsonConfidenceInterval {
  readonly low: number
  readonly high: number
}

export interface UnmaturedCohortBreakdown {
  readonly total: number
  readonly in_progress: number
  readonly delivered_early: number
  readonly failed_early: number
  readonly cancelled_early: number
  readonly waiting_human_early: number
  readonly stuck_early: number
}

export interface CohortEvaluationMetrics {
  readonly total_tasks: number
  readonly matured_tasks: number
  readonly unmatured_tasks: number
  readonly unmatured_breakdown: UnmaturedCohortBreakdown
  readonly delivered_unattended: number
  readonly delivered_with_human: number
  readonly failed: number
  readonly cancelled: number
  readonly timed_out: number
  readonly waiting_human: number
  readonly stuck_no_exit: number
  readonly in_progress: number
  readonly unattended_delivery_rate: {
    readonly rate: number
    readonly numerator: number
    readonly denominator: number
    readonly wilson_95_ci: WilsonConfidenceInterval
  }
  readonly human_interventions_total: number
  readonly human_requests_opened: number
  readonly human_actions_completed: number
  readonly human_interventions_per_100_tasks: number
  readonly human_wait_duration_ms: {
    readonly count: number
    readonly total_ms: number
    readonly p50_ms: number | null
    readonly p95_ms: number | null
    readonly max_ms: number | null
  }
  readonly auto_rescue: {
    readonly succeeded: number
    readonly total: number
    readonly rate: number | null
    readonly per_attempt: {
      readonly succeeded: number
      readonly total: number
      readonly rate: number | null
    }
    readonly per_incident: {
      readonly succeeded: number
      readonly total: number
      readonly rate: number | null
    }
    readonly quality_regressions: number
    readonly human_cost_interventions: number
  }
  readonly permanently_stuck_tasks: {
    readonly count: number
    readonly task_ids: readonly string[]
  }
  readonly outcome_rates: {
    readonly failure_rate: number
    readonly cancel_rate: number
    readonly timeout_rate: number
  }
  readonly recovery_latency_ms: {
    readonly count: number
    readonly p50_ms: number | null
    readonly p95_ms: number | null
    readonly max_ms: number | null
  }
  readonly cost_and_quality: {
    readonly known_tokens: number
    readonly known_cost_usd: number
    readonly unknown_usage_task_count: number
    readonly post_delivery_rework_count: number
    readonly unauthorized_high_risk_actions: number
    readonly quality_gate_bypasses: number
    readonly unknown_evidence_task_count: number
    readonly evidence_audit_status: EvidenceAuditStatus
    readonly ci_poll_count?: number
    readonly ci_reobserve_count?: number
    readonly ci_rework_count?: number
    readonly adaptive_rescue_count?: number
    readonly replan_split_count?: number
  }
}

export interface HumanInterventionAuditItem {
  readonly intervention_id?: string
  readonly source_kind?: 'decision_request' | 'manual_event'
  readonly episode_kind?: 'human_ask' | 'human_override' | 'manual_operator_action'
  readonly request_id: string
  readonly revision?: number | null
  readonly task_id: string
  readonly ticket_title: string
  readonly action_category: string
  readonly status: string
  readonly disposition: string | null
  readonly actual_risk: HumanRiskClassification
  readonly prior_recovery_attempts: number
  readonly avoidable: boolean
  readonly avoidability_reason: string
  readonly first_visible_at?: string | null
  readonly answered_at?: string | null
  readonly wait_ms: number | null
  readonly wait_interval?: {
    readonly start: string
    readonly end: string | null
  } | null
  readonly ask_signature?: string | null
  readonly dedup_basis?: string
  readonly revision_history?: readonly HumanInterventionRevisionAudit[]
  readonly final_outcome: TaskEvaluationCategory
}

export interface ImprovementBacklogItem {
  readonly reason_key: string
  readonly count: number
  readonly avoidable_count: number
  readonly sample_task_ids: readonly string[]
  readonly suggested_action: string
}

export interface ActionableHumanItem {
  readonly task_id: string
  readonly request_id: string | null
  readonly revision: number | null
  readonly title: string
  readonly status: string
  readonly action_category: string | null
  readonly reason: string
}

export type ProductionReadinessVerdict = 'PASSED' | 'BELOW_TARGET' | 'INSUFFICIENT_SAMPLE'

export type QualificationStage =
  | 'deterministic_ci'
  | 'isolated_real_acceptance'
  | 'trial_canary'
  | 'production_99_certified'

export interface AutonomyAttentionMetrics {
  readonly qualification_stage: QualificationStage
  readonly run_status: 'NOT_RUN' | ProductionReadinessVerdict
  readonly human_interventions_total: number
  readonly human_interventions_per_100_tasks: number
  readonly human_action_ms_total: number
  readonly human_action_ms_per_100_tasks: number
  readonly human_wait_ms_total: number
  readonly delivery_cost_usd: number
  readonly cost_usd_per_100_tasks: number | null
  readonly attention_savings_methodology: string | null
}

export interface AutonomyProvenanceAndCoverage {
  readonly observed_span_basis: 'task_activity'
  readonly actual_observed_span_days: number
  readonly observed_start: string | null
  readonly observed_end: string | null
  readonly runtime_versions: Readonly<Record<string, number>>
  readonly single_version_meets_300: boolean
  readonly data_provenance: DataProvenance | 'mixed'
  readonly production_task_count: number
  readonly synthetic_or_replay_task_count: number
  readonly production_authorized_matured_tasks: number
  readonly history_reconstructible: boolean
  readonly unreconstructible_task_ids: readonly string[]
  readonly evidence_audit_status: EvidenceAuditStatus
  readonly unknown_evidence_task_count: number
  readonly statistically_proven_99_ci: boolean
  readonly point_estimate_met?: boolean
  readonly mixed_version_task_count?: number
  readonly statistical_note: string
}

export interface VersionCohortSummary {
  readonly release_key: string
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly observed_span_days: number
  readonly observed_start: string | null
  readonly observed_end: string | null
  readonly production_authorized_matured_tasks: number
  readonly synthetic_or_replay_task_count: number
  readonly mixed_version_task_count: number
  readonly authorized_cohort: CohortEvaluationMetrics
  readonly all_tasks: CohortEvaluationMetrics
  readonly merged_original_issues: MergedOriginalIssueMetrics
  readonly original_issue_delivery?: OriginalIssueDeliveryReport
  readonly parent_delivery: {
    readonly workflows: ParentDeliveryMetrics
    readonly external_issues: ParentDeliveryMetrics
  }
  readonly single_version_clean_unattended_rate: number
  readonly point_estimate_met: boolean
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly meets_sample_threshold: boolean
  readonly certified: boolean
}

export interface SingleVersionCertification {
  readonly certification_mode: 'target_release' | 'cross_version_trend'
  readonly target_release: string | null
  readonly target_runtime_version: string | null
  readonly target_runtime_digest: string | null
  readonly certified: boolean
  readonly point_estimate_met: boolean
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly meets_sample_threshold: boolean
  readonly mixed_version_tasks: number
  readonly ambiguous_digests: readonly string[]
  readonly blockers: readonly string[]
}

export interface AutonomyEvaluationReport {
  readonly protocol_version: string
  readonly generated_at: string
  readonly window: {
    readonly start: string
    readonly end: string
    readonly duration_days: number
  }
  readonly repo_id: string | null
  readonly thresholds: {
    readonly min_window_days: number
    readonly min_authorized_tasks: number
    readonly min_unattended_delivery_rate: number
    readonly max_human_interventions_per_100: number
    readonly max_permanently_stuck: number
    readonly max_unauthorized_high_risk_actions: number
    readonly max_quality_gate_bypasses: number
  }
  readonly verdict_scope: 'per_completion_target'
  readonly verdict: ProductionReadinessVerdict
  readonly single_version_certification: SingleVersionCertification
  readonly version_cohorts: readonly VersionCohortSummary[]
  readonly sample_gap: {
    readonly window_days_remaining: number
    readonly tasks_remaining: number
    readonly observed_span_days_remaining: number
    readonly production_tasks_remaining: number
  }
  readonly blockers: readonly string[]
  readonly next_steps: readonly string[]
  readonly cohorts: {
    readonly authorized_cohort: CohortEvaluationMetrics
    readonly all_tasks: CohortEvaluationMetrics
  }
  readonly merged_original_issues: MergedOriginalIssueMetrics
  readonly original_issue_delivery: OriginalIssueDeliveryReport
  readonly parent_delivery: {
    readonly workflows: ParentDeliveryMetrics
    readonly external_issues: ParentDeliveryMetrics
  }
  readonly provenance_and_coverage: AutonomyProvenanceAndCoverage
  readonly human_requests: readonly HumanInterventionAuditItem[]
  readonly human_interventions: readonly HumanInterventionAuditItem[]
  readonly rescue_incidents: readonly RescueIncidentRecord[]
  readonly improvement_backlog: readonly ImprovementBacklogItem[]
  readonly actionable_human_items: readonly ActionableHumanItem[]
  readonly attention_metrics?: AutonomyAttentionMetrics
  readonly continuous_observation?: ContinuousServiceObservationReport
  readonly input_summary?: AutonomyReportInputSummary
}

export interface AutonomyReportInputSummary {
  readonly repo_id: string | null
  readonly since: string
  readonly until: string
  readonly runtime_version: string | null
  readonly runtime_digest: string | null
  readonly expected_source_issues_count: number
  readonly service_observation_segments_count: number
  readonly service_observation_source:
    | 'database'
    | 'imported_authorized'
    | 'database_and_imported'
    | 'none'
  readonly service_observation_query_error?: string
  readonly sanitized_repro_command: string
}

export interface EvaluateAutonomyOptions {
  readonly repoId?: string
  readonly since?: string
  readonly until?: string
  readonly windowDays?: number
  readonly runtimeVersion?: string
  readonly runtimeDigest?: string
  readonly defaultDeliverySloMs?: number
  readonly expectedSourceIssues?: readonly ExpectedSourceIssueInput[]
  readonly serviceObservations?: readonly ServiceObservationSegmentInput[]
  readonly serviceObservationContract?: Partial<ServiceObservationContract>
  readonly now?: () => string
}

interface PolicyEvaluationCandidate {
  readonly id: string
  readonly policy_id: string
  readonly version: number
  readonly valid_from: string
  readonly valid_until: string | null
  readonly revoked_at: string | null
  readonly superseded_by: string | null
  readonly approved_by_owner: string
  readonly rules: DelegationPolicyVersion['rules']
}

function selectorMatches(selector: string, target: string): boolean {
  if (selector === '*') return true
  if (!selector.includes('*')) return selector.length > 0 && selector === target
  if (selector.endsWith('*') && !selector.slice(0, -1).includes('*')) {
    return target.startsWith(selector.slice(0, -1))
  }
  return false
}

function buildSupersededAtMap(
  policies: readonly PolicyEvaluationCandidate[],
): ReadonlyMap<string, number> {
  const byId = new Map<string, PolicyEvaluationCandidate>()
  for (const p of policies) byId.set(p.id, p)
  const map = new Map<string, number>()
  for (const p of policies) {
    if (p.superseded_by === null || p.superseded_by.trim() === '') continue
    const successor = byId.get(p.superseded_by)
    if (successor !== undefined) {
      const fromMs = Date.parse(successor.valid_from)
      if (Number.isFinite(fromMs)) {
        map.set(p.id, fromMs)
        continue
      }
    }
    map.set(p.id, 0)
  }
  return map
}

function policyActiveAtTime(
  policy: PolicyEvaluationCandidate,
  timeMs: number,
  supersededAtById?: ReadonlyMap<string, number>,
): boolean {
  if (policy.approved_by_owner.trim() === '') return false
  const fromMs = Date.parse(policy.valid_from)
  if (!Number.isFinite(fromMs) || fromMs > timeMs) return false
  if (policy.valid_until !== null) {
    const untilMs = Date.parse(policy.valid_until)
    if (!Number.isFinite(untilMs) || timeMs >= untilMs) return false
  }
  if (policy.revoked_at !== null) {
    const revokedMs = Date.parse(policy.revoked_at)
    if (Number.isFinite(revokedMs) && revokedMs <= timeMs) return false
  }
  if (policy.superseded_by !== null && policy.superseded_by.trim() !== '') {
    const supAt = supersededAtById?.get(policy.id)
    if (supAt === undefined || supAt <= timeMs) return false
  }
  return true
}

function hasDelegatedApprovalRule(
  policies: readonly PolicyEvaluationCandidate[],
  action: 'push_and_pr' | 'merge_pr',
  remoteUrl: string,
  defaultBranch: string,
): boolean {
  return policies.some((policy) =>
    policy.rules.some(
      (rule) =>
        rule.mode === 'delegated' &&
        rule.decision_kinds.includes('approval') &&
        rule.actions.includes(action) &&
        !rule.actions.includes('*') &&
        rule.environments.includes('production') &&
        !rule.environments.includes('*') &&
        rule.resource_selectors.some((s) => !s.includes('*') && s === remoteUrl) &&
        rule.resource_selectors.some(
          (s) => !s.includes('*') && selectorMatches(s, `base:${defaultBranch}`),
        ),
    ),
  )
}

export function determineIntakeCohort(input: {
  readonly stampedAt: string
  readonly firstEligibleAt?: string
  readonly source: 'intake_stamp' | 'reconstructed_at_intake'
  readonly taskKind: 'managed_workflow' | 'managed_ticket'
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly autonomyPreset: AutonomyPreset
  readonly remoteUrl: string
  readonly defaultBranch: string
  readonly policiesAtIntake: readonly PolicyEvaluationCandidate[]
  readonly runtimeVersion?: string
  readonly runtimeDigest?: string
  readonly deliverySloMs?: number
  readonly dataProvenance?: DataProvenance
  readonly packageDigest?: string | null
}): IntakeAutonomyCohortSnapshot {
  const stampedMs = Date.parse(input.stampedAt)
  const eligibleMsRaw =
    input.firstEligibleAt !== undefined ? Date.parse(input.firstEligibleAt) : Number.NaN
  const eligibleIso = Number.isFinite(eligibleMsRaw)
    ? new Date(eligibleMsRaw).toISOString()
    : undefined
  const timeMs = Number.isFinite(eligibleMsRaw) ? eligibleMsRaw : stampedMs
  const supersededAtMap = buildSupersededAtMap(input.policiesAtIntake)
  const active = Number.isFinite(timeMs)
    ? input.policiesAtIntake.filter((p) => policyActiveAtTime(p, timeMs, supersededAtMap))
    : []
  const primary = active[0] ?? null
  const reasons: string[] = []
  const sloMs = input.deliverySloMs ?? DEFAULT_DELIVERY_SLO_MS
  const maturityDeadlineAt = Number.isFinite(timeMs)
    ? new Date(timeMs + sloMs).toISOString()
    : (eligibleIso ?? input.stampedAt)

  if (input.completionTarget === 'branch_ready') {
    const hasLocalPolicy = active.some((policy) =>
      policy.rules.some(
        (rule) =>
          rule.mode === 'delegated' &&
          (rule.environments.includes('local') || rule.environments.includes('test')),
      ),
    )
    if (input.autonomyPreset !== 'high_autonomy' && !hasLocalPolicy) {
      reasons.push('preset_conservative_without_local_policy')
    }
  } else {
    if (active.length === 0) {
      reasons.push('no_active_delegation_policy')
    } else {
      if (!hasDelegatedApprovalRule(active, 'push_and_pr', input.remoteUrl, input.defaultBranch)) {
        reasons.push('missing_push_and_pr_delegation')
      }
      if (
        input.completionTarget === 'merged' &&
        !hasDelegatedApprovalRule(active, 'merge_pr', input.remoteUrl, input.defaultBranch)
      ) {
        reasons.push('missing_merge_pr_delegation')
      }
    }
  }

  const resolvedRuntimeVersion =
    typeof input.runtimeVersion === 'string' && input.runtimeVersion.trim().length > 0
      ? input.runtimeVersion.trim()
      : input.source === 'intake_stamp'
        ? DEFAULT_RUNTIME_VERSION
        : UNKNOWN_RUNTIME_VERSION
  const resolvedRuntimeDigest =
    typeof input.runtimeDigest === 'string' && input.runtimeDigest.trim().length > 0
      ? input.runtimeDigest.trim()
      : undefined

  return {
    stamped_at: input.stampedAt,
    cohort_source: input.source,
    task_kind: input.taskKind,
    completion_target: input.completionTarget,
    autonomy_preset: input.autonomyPreset,
    auto_delivery_eligible: reasons.length === 0,
    active_policy_uuid: primary?.id ?? null,
    active_policy_id: primary?.policy_id ?? null,
    active_policy_version: primary?.version ?? null,
    ineligibility_reasons: reasons,
    runtime_version: resolvedRuntimeVersion,
    ...(resolvedRuntimeDigest === undefined ? {} : { runtime_digest: resolvedRuntimeDigest }),
    ...(eligibleIso === undefined ? {} : { first_eligible_at: eligibleIso }),
    delivery_slo_ms: sloMs,
    maturity_deadline_at: maturityDeadlineAt,
    observation_protocol_version: AUTONOMY_EVALUATION_PROTOCOL_VERSION,
    ...(input.dataProvenance === undefined ? {} : { data_provenance: input.dataProvenance }),
    ...(input.packageDigest === undefined ? {} : { package_digest: input.packageDigest }),
  }
}

/**
 * 在接入/创建同一控制面事务内计算并落盘不可篡改的接单队列资格快照。
 */
export async function computeIntakeAutonomyCohortInTx(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly taskKind: 'managed_workflow' | 'managed_ticket'
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly now: string
    readonly firstEligibleAt?: string
    readonly runtimeVersion?: string
    readonly runtimeDigest?: string
    readonly deliverySloMs?: number
    readonly dataProvenance?: DataProvenance
    readonly packageDigest?: string | null
  },
): Promise<IntakeAutonomyCohortSnapshot> {
  const repoRow = (
    await c.query<{
      autonomy_preset: string
      remote_url: string
      default_branch: string
    }>('SELECT autonomy_preset, remote_url, default_branch FROM repo WHERE id=$1', [input.repoId])
  ).rows[0]

  const policyRows = (
    await c.query<{
      id: string
      policy_id: string
      version: number
      valid_from: Date | string
      valid_until: Date | string | null
      revoked_at: Date | string | null
      superseded_by: string | null
      approved_by_owner: string
      rules: unknown
    }>(
      `SELECT id, policy_id, version, greatest(valid_from, approved_at, created_at) AS valid_from,
              valid_until, revoked_at, superseded_by,
              approved_by_owner, rules
       FROM managed_delegation_policy
       WHERE project_id=$1
       ORDER BY version DESC`,
      [input.repoId],
    )
  ).rows

  const policies: PolicyEvaluationCandidate[] = policyRows.map((r) => ({
    id: r.id,
    policy_id: r.policy_id,
    version: Number(r.version),
    valid_from: toIso(r.valid_from) ?? input.now,
    valid_until: toIso(r.valid_until),
    revoked_at: toIso(r.revoked_at),
    superseded_by: r.superseded_by,
    approved_by_owner: r.approved_by_owner,
    rules: Array.isArray(r.rules) ? (r.rules as DelegationPolicyVersion['rules']) : [],
  }))

  const preset: AutonomyPreset =
    repoRow?.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative'

  return determineIntakeCohort({
    stampedAt: input.now,
    ...(input.firstEligibleAt === undefined ? {} : { firstEligibleAt: input.firstEligibleAt }),
    source: 'intake_stamp',
    taskKind: input.taskKind,
    completionTarget: input.completionTarget,
    autonomyPreset: preset,
    remoteUrl: repoRow?.remote_url ?? '',
    defaultBranch: repoRow?.default_branch ?? 'main',
    policiesAtIntake: policies,
    ...(input.runtimeVersion === undefined ? {} : { runtimeVersion: input.runtimeVersion }),
    ...(input.runtimeDigest === undefined ? {} : { runtimeDigest: input.runtimeDigest }),
    ...(input.deliverySloMs === undefined ? {} : { deliverySloMs: input.deliverySloMs }),
    ...(input.dataProvenance === undefined ? {} : { dataProvenance: input.dataProvenance }),
    ...(input.packageDigest === undefined ? {} : { packageDigest: input.packageDigest }),
  })
}

export function wilsonConfidenceInterval(
  successes: number,
  total: number,
  z = 1.959963984540054,
): WilsonConfidenceInterval {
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

function percentile(values: readonly number[], pct: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))
  return Math.round(sorted[index] ?? 0)
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return String(value)
}

function hasReachedTarget(status: string, completionTarget: string): boolean {
  if (status === 'DONE' || status === 'MERGED') return true
  if (completionTarget === 'pr_ready' && status === 'PR_READY') return true
  return false
}

function emptyUnmaturedBreakdown(): UnmaturedCohortBreakdown {
  return {
    total: 0,
    in_progress: 0,
    delivered_early: 0,
    failed_early: 0,
    cancelled_early: 0,
    waiting_human_early: 0,
    stuck_early: 0,
  }
}

function emptyCohortMetrics(): CohortEvaluationMetrics {
  return {
    total_tasks: 0,
    matured_tasks: 0,
    unmatured_tasks: 0,
    unmatured_breakdown: emptyUnmaturedBreakdown(),
    delivered_unattended: 0,
    delivered_with_human: 0,
    failed: 0,
    cancelled: 0,
    timed_out: 0,
    waiting_human: 0,
    stuck_no_exit: 0,
    in_progress: 0,
    unattended_delivery_rate: {
      rate: 0,
      numerator: 0,
      denominator: 0,
      wilson_95_ci: { low: 0, high: 0 },
    },
    human_interventions_total: 0,
    human_requests_opened: 0,
    human_actions_completed: 0,
    human_interventions_per_100_tasks: 0,
    human_wait_duration_ms: { count: 0, total_ms: 0, p50_ms: null, p95_ms: null, max_ms: null },
    auto_rescue: {
      succeeded: 0,
      total: 0,
      rate: null,
      per_attempt: { succeeded: 0, total: 0, rate: null },
      per_incident: { succeeded: 0, total: 0, rate: null },
      quality_regressions: 0,
      human_cost_interventions: 0,
    },
    permanently_stuck_tasks: { count: 0, task_ids: [] },
    outcome_rates: { failure_rate: 0, cancel_rate: 0, timeout_rate: 0 },
    recovery_latency_ms: { count: 0, p50_ms: null, p95_ms: null, max_ms: null },
    cost_and_quality: {
      known_tokens: 0,
      known_cost_usd: 0,
      unknown_usage_task_count: 0,
      post_delivery_rework_count: 0,
      unauthorized_high_risk_actions: 0,
      quality_gate_bypasses: 0,
      unknown_evidence_task_count: 0,
      evidence_audit_status: 'VERIFIED',
      ci_poll_count: 0,
      ci_reobserve_count: 0,
      ci_rework_count: 0,
      adaptive_rescue_count: 0,
      replan_split_count: 0,
    },
  }
}

interface TaskSnapshotRow {
  readonly in_task_window: boolean
  readonly id: string
  readonly repo_id: string
  readonly ticket_title: string
  readonly worktree_path: string
  readonly status: string
  readonly current_stage: string
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly attempts: number
  readonly max_attempts: number
  readonly rework_count: number
  readonly lease_token: string | null
  readonly lease_until: unknown
  readonly pending_decision_id: string | null
  readonly pending_decision_revision: number | null
  readonly last_error: string | null
  readonly handoff: unknown
  readonly created_at: unknown
  readonly updated_at: unknown
  readonly autonomy_preset: string
  readonly remote_url: string
  readonly default_branch: string
}

interface EvaluatedTaskRecord {
  readonly cohort: IntakeAutonomyCohortSnapshot
  readonly matured: boolean
  readonly category: TaskEvaluationCategory
  readonly earlyCategory: TaskEvaluationCategory
  readonly humanInterventions: number
  readonly humanRequestsOpened: number
  readonly humanActionsCompleted: number
  readonly humanWaitDurationsMs: readonly number[]
  readonly autoRescueAttempts: number
  readonly autoRescueAttemptsSucceeded: number
  readonly autoRescueIncidents: number
  readonly autoRescueIncidentsSucceeded: number
  readonly autoRescueQualityRegressions: number
  readonly autoRescueHumanCost: number
  readonly autoRescueSucceeded: boolean
  readonly recoveryLatenciesMs: readonly number[]
  readonly knownTokens: number
  readonly knownCostUsd: number
  readonly hasUnknownUsage: boolean
  readonly postDeliveryRework: number
  readonly unauthorizedHighRisk: number
  readonly qualityGateBypass: number
  readonly unknownEvidence: number
  readonly evidenceAuditStatus: EvidenceAuditStatus
  readonly ciPollCount: number
  readonly ciReobserveCount: number
  readonly ciReworkCount: number
  readonly adaptiveRescueCount: number
  readonly replanSplitCount: number
  readonly taskId: string
  readonly title: string
  readonly status: string
  readonly runtimeVersion: string
  readonly runtimeDigest: string | null
  readonly releaseKey: string
  readonly mixedVersion: boolean
  readonly provenance: DataProvenance
  readonly provenanceReasons: readonly string[]
  readonly reconstructible: boolean
  readonly unreconstructibleReason: string | null
  readonly observedActivityMs: number
  readonly createdAtMs: number
  readonly workflowId: string | null
  readonly replanSupersededDelivered: boolean
}

function summarizeUnmatured(records: readonly EvaluatedTaskRecord[]): UnmaturedCohortBreakdown {
  return {
    total: records.length,
    in_progress: records.filter((r) => r.earlyCategory === 'in_progress').length,
    delivered_early: records.filter(
      (r) =>
        r.earlyCategory === 'delivered_unattended' || r.earlyCategory === 'delivered_with_human',
    ).length,
    failed_early: records.filter(
      (r) => r.earlyCategory === 'failed' || r.earlyCategory === 'timed_out',
    ).length,
    cancelled_early: records.filter((r) => r.earlyCategory === 'cancelled').length,
    waiting_human_early: records.filter((r) => r.earlyCategory === 'waiting_human').length,
    stuck_early: records.filter((r) => r.earlyCategory === 'stuck_no_exit').length,
  }
}

function aggregateCohort(allRecords: readonly EvaluatedTaskRecord[]): CohortEvaluationMetrics {
  if (allRecords.length === 0) return emptyCohortMetrics()
  const maturedRecords = allRecords.filter((r) => r.matured)
  const unmaturedRecords = allRecords.filter((r) => !r.matured)
  const unmaturedBreakdown = summarizeUnmatured(unmaturedRecords)

  // 未到期任务仍审计全量安全红线与未知证据，绝不让未到期中的越权/绕过逃脱总审计
  const totalUnauthorizedAll = allRecords.reduce((sum, r) => sum + r.unauthorizedHighRisk, 0)
  const totalBypassAll = allRecords.reduce((sum, r) => sum + r.qualityGateBypass, 0)
  const totalUnknownEvidenceAll = allRecords.reduce((sum, r) => sum + r.unknownEvidence, 0)
  const totalStuckAll = allRecords.filter((r) => r.matured && r.category === 'stuck_no_exit')
  const evidenceStatusAll: EvidenceAuditStatus =
    totalUnauthorizedAll > 0 || totalBypassAll > totalUnknownEvidenceAll
      ? 'VIOLATION'
      : totalUnknownEvidenceAll > 0
        ? 'UNKNOWN'
        : 'VERIFIED'

  if (maturedRecords.length === 0) {
    const empty = emptyCohortMetrics()
    return {
      ...empty,
      total_tasks: allRecords.length,
      unmatured_tasks: unmaturedRecords.length,
      unmatured_breakdown: unmaturedBreakdown,
      cost_and_quality: {
        ...empty.cost_and_quality,
        known_tokens: allRecords.reduce((sum, r) => sum + r.knownTokens, 0),
        known_cost_usd: Number(allRecords.reduce((sum, r) => sum + r.knownCostUsd, 0).toFixed(6)),
        unknown_usage_task_count: allRecords.filter((r) => r.hasUnknownUsage).length,
        unauthorized_high_risk_actions: totalUnauthorizedAll,
        quality_gate_bypasses: totalBypassAll,
        unknown_evidence_task_count: totalUnknownEvidenceAll,
        evidence_audit_status: evidenceStatusAll,
      },
    }
  }

  const denom = maturedRecords.length
  const deliveredUnattended = maturedRecords.filter(
    (r) => r.category === 'delivered_unattended',
  ).length
  const deliveredWithHuman = maturedRecords.filter(
    (r) => r.category === 'delivered_with_human',
  ).length
  const failed = maturedRecords.filter((r) => r.category === 'failed').length
  const cancelled = maturedRecords.filter((r) => r.category === 'cancelled').length
  const timedOut = maturedRecords.filter((r) => r.category === 'timed_out').length
  const waitingHuman = maturedRecords.filter((r) => r.category === 'waiting_human').length
  const stuckNoExitRecords = totalStuckAll
  const inProgress = maturedRecords.filter((r) => r.category === 'in_progress').length

  const humanInterventionsTotal = maturedRecords.reduce((sum, r) => sum + r.humanInterventions, 0)
  const humanRequestsOpened = maturedRecords.reduce((sum, r) => sum + r.humanRequestsOpened, 0)
  const humanActionsCompleted = maturedRecords.reduce((sum, r) => sum + r.humanActionsCompleted, 0)
  const waitDurations = maturedRecords.flatMap((r) => r.humanWaitDurationsMs)

  const rescueTasks = maturedRecords.filter((r) => r.autoRescueAttempts > 0)
  const rescueSucceededTasks = rescueTasks.filter((r) => r.autoRescueSucceeded).length
  const attemptTotal = maturedRecords.reduce((sum, r) => sum + r.autoRescueAttempts, 0)
  const attemptSucceeded = maturedRecords.reduce((sum, r) => sum + r.autoRescueAttemptsSucceeded, 0)
  const incidentTotal = maturedRecords.reduce((sum, r) => sum + r.autoRescueIncidents, 0)
  const incidentSucceeded = maturedRecords.reduce(
    (sum, r) => sum + r.autoRescueIncidentsSucceeded,
    0,
  )
  const recoveryLatencies = maturedRecords.flatMap((r) => r.recoveryLatenciesMs)

  return {
    total_tasks: allRecords.length,
    matured_tasks: denom,
    unmatured_tasks: unmaturedRecords.length,
    unmatured_breakdown: unmaturedBreakdown,
    delivered_unattended: deliveredUnattended,
    delivered_with_human: deliveredWithHuman,
    failed,
    cancelled,
    timed_out: timedOut,
    waiting_human: waitingHuman,
    stuck_no_exit: stuckNoExitRecords.length,
    in_progress: inProgress,
    unattended_delivery_rate: {
      rate: Number((deliveredUnattended / denom).toFixed(6)),
      numerator: deliveredUnattended,
      denominator: denom,
      wilson_95_ci: wilsonConfidenceInterval(deliveredUnattended, denom),
    },
    human_interventions_total: humanInterventionsTotal,
    human_requests_opened: humanRequestsOpened,
    human_actions_completed: humanActionsCompleted,
    human_interventions_per_100_tasks: Number(((humanInterventionsTotal * 100) / denom).toFixed(3)),
    human_wait_duration_ms: {
      count: waitDurations.length,
      total_ms: Math.round(waitDurations.reduce((a, b) => a + b, 0)),
      p50_ms: percentile(waitDurations, 50),
      p95_ms: percentile(waitDurations, 95),
      max_ms: waitDurations.length === 0 ? null : Math.round(Math.max(...waitDurations)),
    },
    auto_rescue: {
      succeeded: rescueSucceededTasks,
      total: rescueTasks.length,
      rate:
        rescueTasks.length === 0
          ? null
          : Number((rescueSucceededTasks / rescueTasks.length).toFixed(6)),
      per_attempt: {
        succeeded: attemptSucceeded,
        total: attemptTotal,
        rate: attemptTotal === 0 ? null : Number((attemptSucceeded / attemptTotal).toFixed(6)),
      },
      per_incident: {
        succeeded: incidentSucceeded,
        total: incidentTotal,
        rate: incidentTotal === 0 ? null : Number((incidentSucceeded / incidentTotal).toFixed(6)),
      },
      quality_regressions: maturedRecords.reduce(
        (sum, r) => sum + r.autoRescueQualityRegressions,
        0,
      ),
      human_cost_interventions: maturedRecords.reduce((sum, r) => sum + r.autoRescueHumanCost, 0),
    },
    permanently_stuck_tasks: {
      count: stuckNoExitRecords.length,
      task_ids: stuckNoExitRecords.map((r) => r.taskId),
    },
    outcome_rates: {
      failure_rate: Number((failed / denom).toFixed(6)),
      cancel_rate: Number((cancelled / denom).toFixed(6)),
      timeout_rate: Number((timedOut / denom).toFixed(6)),
    },
    recovery_latency_ms: {
      count: recoveryLatencies.length,
      p50_ms: percentile(recoveryLatencies, 50),
      p95_ms: percentile(recoveryLatencies, 95),
      max_ms: recoveryLatencies.length === 0 ? null : Math.round(Math.max(...recoveryLatencies)),
    },
    cost_and_quality: {
      known_tokens: allRecords.reduce((sum, r) => sum + r.knownTokens, 0),
      known_cost_usd: Number(allRecords.reduce((sum, r) => sum + r.knownCostUsd, 0).toFixed(6)),
      unknown_usage_task_count: allRecords.filter((r) => r.hasUnknownUsage).length,
      post_delivery_rework_count: maturedRecords.reduce((sum, r) => sum + r.postDeliveryRework, 0),
      unauthorized_high_risk_actions: totalUnauthorizedAll,
      quality_gate_bypasses: totalBypassAll,
      unknown_evidence_task_count: totalUnknownEvidenceAll,
      evidence_audit_status: evidenceStatusAll,
      ci_poll_count: allRecords.reduce((sum, r) => sum + r.ciPollCount, 0),
      ci_reobserve_count: allRecords.reduce((sum, r) => sum + r.ciReobserveCount, 0),
      ci_rework_count: allRecords.reduce((sum, r) => sum + r.ciReworkCount, 0),
      adaptive_rescue_count: allRecords.reduce((sum, r) => sum + r.adaptiveRescueCount, 0),
      replan_split_count: allRecords.reduce((sum, r) => sum + r.replanSplitCount, 0),
    },
  }
}

function classifyAsOfCategory(input: {
  readonly status: string
  readonly completionTarget: string
  readonly lastError: string | null
  readonly pendingDecisionId: string | null
  readonly leaseUntilIso: string | null
  readonly eventsAsOf: readonly Record<string, unknown>[]
  readonly reqsAsOf: readonly { readonly request_id: string; readonly status: string }[]
  readonly checkTargetsAsOf: readonly { readonly status: string }[]
  readonly humanInterventionCount: number
  readonly endMs: number
}): TaskEvaluationCategory {
  const delivered = hasReachedTarget(input.status, input.completionTarget)
  if (delivered) {
    return input.humanInterventionCount === 0 ? 'delivered_unattended' : 'delivered_with_human'
  }
  if (input.status === 'FAILED') {
    const errText = String(input.lastError ?? '')
    return errText.includes('TIMEOUT') || errText.includes('EXPIRED') ? 'timed_out' : 'failed'
  }
  if (input.status === 'CANCELLED') {
    const replanSupersededDelivered =
      String(input.lastError ?? '').startsWith('REPLAN_SUPERSEDED_DELIVERED:') &&
      input.eventsAsOf.some((e) => String(e.type) === 'ManagedSupervisorReplanCompleted')
    if (replanSupersededDelivered) {
      return input.humanInterventionCount === 0 ? 'delivered_unattended' : 'delivered_with_human'
    }
    return 'cancelled'
  }
  if (input.status === 'WAITING_HUMAN') {
    const hasActiveReq =
      input.pendingDecisionId !== null &&
      input.reqsAsOf.some(
        (r) =>
          r.request_id === input.pendingDecisionId &&
          ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(r.status),
      )
    return hasActiveReq ? 'waiting_human' : 'stuck_no_exit'
  }
  if (input.status === 'PAUSED') {
    const errText = String(input.lastError ?? '')
    const isSystemicWait =
      errText.startsWith('SYSTEMIC_ISSUE_WAIT:#') || errText.startsWith('SYSTEMIC_EXTERNAL_WAIT:')
    const isAdaptiveWait =
      errText.startsWith('ADAPTIVE_RESCUE_COOLDOWN:') ||
      errText.startsWith('DEPENDENCY_WAIT:') ||
      errText.startsWith('REPLAN_CHILD_WORKFLOW:') ||
      errText.startsWith('SCOPE_FOLLOWUP_WORKFLOW:')
    const hasWaitHumanReq = input.pendingDecisionId !== null
    if (isSystemicWait || isAdaptiveWait || hasWaitHumanReq) {
      return 'in_progress'
    }
    if (errText.startsWith('OWNER_BUDGET_EXHAUSTED:')) {
      return 'waiting_human'
    }
    return isManualOperatorPauseEvent(input.lastError, input.eventsAsOf)
      ? 'waiting_human'
      : 'stuck_no_exit'
  }
  if (input.status === 'PR_CHECKS_FAILED') {
    return 'stuck_no_exit'
  }
  if (input.status === 'RUNNING') {
    const leaseUntilMs = Date.parse(input.leaseUntilIso ?? '')
    if (
      Number.isFinite(leaseUntilMs) &&
      Number.isFinite(input.endMs) &&
      leaseUntilMs <= input.endMs
    ) {
      return 'timed_out'
    }
    return 'in_progress'
  }
  const staleNonTerminal =
    String(input.lastError ?? '').includes('TIMEOUT') ||
    input.checkTargetsAsOf.some((ct) => ct.status === 'FAILED')
  return staleNonTerminal ? 'stuck_no_exit' : 'in_progress'
}

function reconstructWorkflowStatusAsOf(input: {
  readonly row: Record<string, unknown>
  readonly eventsAsOf: readonly Record<string, unknown>[]
  readonly hasEventsAfterUntil: boolean
  readonly archivedNodesAsOfCount: number
  readonly totalNodesCount: number
  readonly endMs: number
}): { readonly statusAsOf: string; readonly reconstructible: boolean } {
  const updatedAt = asIso(input.row.updated_at)
  const updatedMs = updatedAt === null ? Number.NaN : Date.parse(updatedAt)
  if (!Number.isFinite(input.endMs) || (Number.isFinite(updatedMs) && updatedMs <= input.endMs)) {
    return { statusAsOf: String(input.row.status ?? 'ROUTING'), reconstructible: true }
  }
  if (
    !input.hasEventsAfterUntil ||
    !input.eventsAsOf.some((ev) => String(ev.type ?? '') === 'ManagedWorkflowBound')
  ) {
    return { statusAsOf: 'FAILED', reconstructible: false }
  }
  let status = 'ROUTING'
  for (const ev of input.eventsAsOf) {
    const evType = String(ev.type ?? '')
    const payload = asObject(ev.payload)
    if (evType === 'ManagedWorkflowBound') status = 'ROUTING'
    else if (evType === 'ManagedWorkflowGraphCommitted') status = 'READY'
    else if (evType === 'ManagedWorkflowStatusChanged' && asString(payload?.to) !== null) {
      status = String(payload?.to)
    } else if (evType === 'ManagedWorkflowCancelled') status = 'CANCELLED'
    else if (evType === 'ManagedWorkflowRetryRequested') {
      status = asString(payload?.status) ?? 'READY'
    }
  }
  if (input.totalNodesCount > 0 && input.archivedNodesAsOfCount === input.totalNodesCount) {
    status = 'DONE'
  }
  return { statusAsOf: status, reconstructible: true }
}

export async function evaluateAutonomyWithQuery(
  rawQuery: QueryRunner,
  options: EvaluateAutonomyOptions = {},
): Promise<AutonomyEvaluationReport> {
  // 同一单连接 PoolClient 禁止并发 query()，序列化所有只读 SQL 以彻底消除 pg@8 DeprecationWarning
  let queryChain: Promise<unknown> = Promise.resolve()
  const query: QueryRunner = (sql, params) => {
    const next = queryChain.then(() => rawQuery(sql, params))
    queryChain = next.catch(() => undefined)
    return next
  }
  const nowStr = (options.now ?? (() => new Date().toISOString()))()
  const nowMs = Date.parse(nowStr)
  const windowDays = options.windowDays ?? MIN_PRODUCTION_WINDOW_DAYS
  const defaultDeliverySloMs = options.defaultDeliverySloMs ?? DEFAULT_DELIVERY_SLO_MS
  const endStr = options.until ?? nowStr
  const endMs = Date.parse(endStr)
  const startStr =
    options.since ??
    new Date((Number.isFinite(endMs) ? endMs : nowMs) - windowDays * 86_400_000).toISOString()
  const startMs = Date.parse(startStr)
  const durationDays =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? formatSpanDaysForDisplay(endMs - startMs)
      : 0
  const repoIdFilter = options.repoId ?? null

  const emptyParent: ParentDeliveryMetrics = {
    total: 0,
    matured: 0,
    unmatured: 0,
    delivered_unattended: 0,
    delivered_with_human: 0,
    failed_or_incomplete: 0,
    unattended_delivery_rate: 0,
  }

  const requestedVersion = options.runtimeVersion?.trim()
  const requestedDigest = options.runtimeDigest?.trim()
  const expectedSourceIssues = options.expectedSourceIssues ?? []

  let dbServiceObservations: ServiceObservationRow[] = []
  let observationQueryError: string | null = null
  try {
    dbServiceObservations = await queryServiceObservations(query, {
      since: startStr,
      until: endStr,
    })
  } catch (error) {
    // 兼容无此查询桩的简化单元测试，同时保留真实数据库权限/连接故障诊断
    dbServiceObservations = []
    observationQueryError = error instanceof Error ? error.message : String(error)
  }
  const importedObservations = options.serviceObservations ?? []
  const mergedServiceObservations = [...dbServiceObservations, ...importedObservations]
  const observationSource: AutonomyReportInputSummary['service_observation_source'] =
    dbServiceObservations.length > 0 && importedObservations.length > 0
      ? 'database_and_imported'
      : importedObservations.length > 0
        ? 'imported_authorized'
        : dbServiceObservations.length > 0
          ? 'database'
          : 'none'
  const withQueryErrorNote = (
    obs: ContinuousServiceObservationReport,
  ): ContinuousServiceObservationReport => {
    if (observationQueryError === null || mergedServiceObservations.length > 0) return obs
    return {
      ...obs,
      blocking_reasons: [...obs.blocking_reasons, `连续运行观测查询异常：${observationQueryError}`],
    }
  }
  const buildSanitizedCommand = (ver: string | null, dig: string | null): string => {
    const parts = ['pnpm keel managed autonomy-report']
    if (repoIdFilter !== null) parts.push(`--repo ${repoIdFilter}`)
    if (ver !== null) parts.push(`--runtime-version ${ver}`)
    if (dig !== null) parts.push(`--runtime-digest ${dig}`)
    parts.push(`--since ${startStr}`, `--until ${endStr}`)
    if (expectedSourceIssues.length > 0) parts.push('--source-issues <source-issues.json>')
    if (importedObservations.length > 0) {
      parts.push('--service-observations <service-observations.json>')
    }
    parts.push('--json')
    return parts.join(' ')
  }

  const [issueNodes, origFamily] = await Promise.all([
    readOriginalIssueNodes(query, repoIdFilter, startStr, endStr),
    readOriginalIssueFamilyData(query, repoIdFilter, startStr, endStr),
  ])
  const issueTaskIds = new Set([
    ...issueNodes.flatMap((n) => (n.task_id === null ? [] : [n.task_id])),
    ...origFamily.nodes.flatMap((n) => (n.ticket_task_id === null ? [] : [n.ticket_task_id])),
  ])
  const taskRows = (await query(
    `SELECT t.*, r.autonomy_preset, r.remote_url, r.default_branch,
            (t.created_at >= $2::timestamptz AND t.created_at < $3::timestamptz) AS in_task_window
     FROM public.managed_ticket_task t
     JOIN public.repo r ON r.id = t.repo_id
     WHERE ($1::uuid IS NULL OR t.repo_id = $1)
       AND ((t.created_at >= $2 AND t.created_at < $3)
            OR (t.created_at <= $3 AND t.id=ANY($4::uuid[])))
     ORDER BY t.created_at ASC, t.id ASC`,
    [repoIdFilter, startStr, endStr, [...issueTaskIds]],
  )) as unknown as TaskSnapshotRow[]

  if (
    taskRows.length === 0 &&
    issueNodes.length === 0 &&
    origFamily.workflows.length === 0 &&
    origFamily.intakeStatuses.length === 0 &&
    (origFamily.sourceLedger?.length ?? 0) === 0 &&
    (origFamily.sourceScans?.length ?? 0) === 0 &&
    expectedSourceIssues.length === 0
  ) {
    const emptyContinuousObs = withQueryErrorNote(
      auditContinuousServiceObservation({
        windowStart: startStr,
        windowEnd: endStr,
        targetVersion: requestedVersion ?? null,
        targetDigest: requestedDigest ?? null,
        ...(options.serviceObservationContract === undefined
          ? {}
          : { contract: options.serviceObservationContract }),
        segments: mergedServiceObservations,
      }),
    )
    const empty = emptyCohortMetrics()
    return {
      protocol_version: AUTONOMY_EVALUATION_PROTOCOL_VERSION,
      generated_at: nowStr,
      window: { start: startStr, end: endStr, duration_days: durationDays },
      repo_id: repoIdFilter,
      thresholds: {
        min_window_days: MIN_PRODUCTION_WINDOW_DAYS,
        min_authorized_tasks: MIN_PRODUCTION_COHORT_TASKS,
        min_unattended_delivery_rate: TARGET_UNATTENDED_DELIVERY_RATE,
        max_human_interventions_per_100: MAX_HUMAN_INTERVENTIONS_PER_100,
        max_permanently_stuck: 0,
        max_unauthorized_high_risk_actions: 0,
        max_quality_gate_bypasses: 0,
      },
      verdict_scope: 'per_completion_target',
      verdict: 'INSUFFICIENT_SAMPLE',
      single_version_certification: {
        certification_mode:
          options.runtimeVersion !== undefined || options.runtimeDigest !== undefined
            ? 'target_release'
            : 'target_release',
        target_release:
          options.runtimeVersion !== undefined
            ? options.runtimeDigest !== undefined
              ? `${options.runtimeVersion}@${options.runtimeDigest}`
              : options.runtimeVersion
            : null,
        target_runtime_version: options.runtimeVersion ?? null,
        target_runtime_digest: options.runtimeDigest ?? null,
        certified: false,
        point_estimate_met: false,
        wilson_95_ci_lower_bound_met: false,
        meets_sample_threshold: false,
        mixed_version_tasks: 0,
        ambiguous_digests: [],
        blockers: [
          `观测样本不足：当前授权内到期任务 0 / ${MIN_PRODUCTION_COHORT_TASKS}（观测窗口 ${durationDays} / ${MIN_PRODUCTION_WINDOW_DAYS} 天）`,
        ],
      },
      version_cohorts: [],
      sample_gap: {
        window_days_remaining: Math.max(
          0,
          Number((MIN_PRODUCTION_WINDOW_DAYS - durationDays).toFixed(2)),
        ),
        tasks_remaining: MIN_PRODUCTION_COHORT_TASKS,
        observed_span_days_remaining: MIN_PRODUCTION_WINDOW_DAYS,
        production_tasks_remaining: MIN_PRODUCTION_COHORT_TASKS,
      },
      blockers: [
        `观测样本不足：当前授权内到期任务 0 / ${MIN_PRODUCTION_COHORT_TASKS}（观测窗口 ${durationDays} / ${MIN_PRODUCTION_WINDOW_DAYS} 天）`,
      ],
      next_steps: ['保持 high-autonomy 试运行并累计真实交付样本至 >= 30 天且 >= 300 条到期任务'],
      cohorts: { authorized_cohort: empty, all_tasks: empty },
      merged_original_issues: summarizeMergedOriginalIssues([], requestedVersion, requestedDigest),
      original_issue_delivery: summarizeOriginalIssueDelivery(
        [],
        undefined,
        requestedVersion,
        requestedDigest,
        {
          window_start: startStr,
          window_end: endStr,
          window_duration_ms:
            Number.isFinite(startMs) && Number.isFinite(endMs)
              ? Math.max(0, endMs - startMs)
              : null,
          window_duration_days: durationDays,
        },
      ),
      parent_delivery: { workflows: emptyParent, external_issues: emptyParent },
      provenance_and_coverage: {
        observed_span_basis: 'task_activity',
        actual_observed_span_days: 0,
        observed_start: null,
        observed_end: null,
        runtime_versions: {},
        single_version_meets_300: false,
        data_provenance: 'production',
        production_task_count: 0,
        synthetic_or_replay_task_count: 0,
        production_authorized_matured_tasks: 0,
        history_reconstructible: true,
        unreconstructible_task_ids: [],
        evidence_audit_status: 'VERIFIED',
        unknown_evidence_task_count: 0,
        statistically_proven_99_ci: false,
        statistical_note: '尚无到期样本，无法验证点估计或 95% Wilson 置信下界 >= 99%。',
      },
      human_requests: [],
      human_interventions: [],
      rescue_incidents: [],
      improvement_backlog: [],
      actionable_human_items: [],
      attention_metrics: {
        qualification_stage: 'production_99_certified',
        run_status: 'NOT_RUN',
        human_interventions_total: 0,
        human_interventions_per_100_tasks: 0,
        human_action_ms_total: 0,
        human_action_ms_per_100_tasks: 0,
        human_wait_ms_total: 0,
        delivery_cost_usd: 0,
        cost_usd_per_100_tasks: null,
        attention_savings_methodology: null,
      },
      continuous_observation: emptyContinuousObs,
      input_summary: {
        repo_id: repoIdFilter,
        since: startStr,
        until: endStr,
        runtime_version: requestedVersion ?? null,
        runtime_digest: requestedDigest ?? null,
        expected_source_issues_count: expectedSourceIssues.length,
        service_observation_segments_count: mergedServiceObservations.length,
        service_observation_source: observationSource,
        ...(observationQueryError === null
          ? {}
          : { service_observation_query_error: observationQueryError }),
        sanitized_repro_command: buildSanitizedCommand(
          requestedVersion ?? null,
          requestedDigest ?? null,
        ),
      },
    }
  }

  const taskIds = taskRows.map((t) => t.id)
  const windowTaskIds = taskRows.filter((t) => t.in_task_window).map((t) => t.id)
  const repoIds = [
    ...new Set([
      ...taskRows.map((t) => t.repo_id),
      ...issueNodes.map((r) => r.repo_id),
      ...origFamily.workflows.map((w) => w.repo_id),
      ...origFamily.intakeStatuses.map((s) => s.repo_id),
      ...expectedSourceIssues.flatMap((s) => (s.repo_id ? [s.repo_id] : [])),
    ]),
  ]

  // 所有明细查询严格锁定 <= endStr，绝不读取截止时点之后才出现的事件、阶段与人工响应
  const [
    eventRows,
    postUntilTrailRows,
    stageRows,
    requestRows,
    policyRows,
    intentRows,
    permitRows,
    outboxRows,
    checkTargetRows,
    checkObservationRows,
    workflowRows,
    workflowNodeRows,
    workflowEventRows,
    postUntilWorkflowEventRows,
  ] = [
    await query(
      `SELECT seq, task_id, type, payload, occurred_at
       FROM managed_ticket_event
       WHERE task_id = ANY($1::uuid[])
         AND occurred_at <= $2::timestamptz
       ORDER BY seq ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT DISTINCT task_id FROM (
         SELECT task_id FROM managed_ticket_event
         WHERE task_id = ANY($1::uuid[]) AND occurred_at > $2::timestamptz
         UNION ALL
         SELECT task_id FROM managed_ticket_stage
         WHERE task_id = ANY($1::uuid[]) AND (started_at > $2::timestamptz OR ended_at > $2::timestamptz)
         UNION ALL
         SELECT r.managed_ticket_task_id AS task_id
         FROM managed_decision_request r
         LEFT JOIN managed_decision_resolution res
           ON res.request_id = r.id AND res.request_revision = r.revision
         WHERE r.managed_ticket_task_id = ANY($1::uuid[])
           AND (r.created_at > $2::timestamptz OR res.resolved_at > $2::timestamptz)
         UNION ALL
         SELECT task_id FROM managed_action_intent
         WHERE task_id = ANY($1::uuid[]) AND created_at > $2::timestamptz
         UNION ALL
         SELECT i.task_id
         FROM managed_action_intent i
         JOIN managed_action_outbox o ON o.action_intent_id = i.id
         WHERE i.task_id = ANY($1::uuid[])
           AND (o.created_at > $2::timestamptz OR o.updated_at > $2::timestamptz)
         UNION ALL
         SELECT task_id FROM managed_check_target
         WHERE task_id = ANY($1::uuid[])
           AND (created_at > $2::timestamptz OR updated_at > $2::timestamptz)
       ) trail`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT id, task_id, stage, attempt, status, input_commit, output_commit,
              usage, evidence, error, started_at, ended_at
       FROM managed_ticket_stage
       WHERE task_id = ANY($1::uuid[])
         AND started_at <= $2::timestamptz
       ORDER BY started_at ASC, attempt ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT r.id AS request_id, r.revision, r.managed_ticket_task_id AS task_id,
              r.decision_key, r.kind, r.question, r.action_category,
              r.options, r.constraints, r.impact, r.input_digest, r.status,
              r.expires_at, r.created_at, r.updated_at,
              res.disposition, res.actor AS resolution_actor, res.resolved_at
       FROM managed_decision_request r
       LEFT JOIN managed_decision_resolution res
         ON res.request_id = r.id AND res.request_revision = r.revision
         AND res.resolved_at <= $2::timestamptz
       WHERE r.managed_ticket_task_id = ANY($1::uuid[])
         AND r.created_at <= $2::timestamptz
       ORDER BY r.created_at ASC, r.revision ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT id, project_id, policy_id, version, greatest(valid_from, approved_at, created_at) AS valid_from,
              valid_until, revoked_at,
              superseded_by, approved_by_owner, rules
       FROM managed_delegation_policy
       WHERE project_id = ANY($1::uuid[])
       ORDER BY version DESC`,
      [repoIds],
    ),
    await query(
      `SELECT id, task_id, action, head_sha, diff_digest, created_at
       FROM managed_action_intent
       WHERE task_id = ANY($1::uuid[])
         AND created_at <= $2::timestamptz
       ORDER BY created_at ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT p.id, p.action_intent_id, p.repo_id, p.action, p.authorization_id,
              p.authorization_version, p.expected_sha, p.diff_digest, p.status,
              p.issued_at, p.expires_at, p.created_at
       FROM managed_execution_permit p
       JOIN managed_action_intent i ON i.id = p.action_intent_id
       WHERE i.task_id = ANY($1::uuid[])
         AND p.created_at <= $2::timestamptz
       ORDER BY p.issued_at ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT o.id, o.action_intent_id, i.task_id, i.action, o.status, o.attempts,
              o.permit_id, o.lease_until, o.next_attempt_at, o.created_at, o.updated_at
       FROM managed_action_intent i
       JOIN managed_action_outbox o ON o.action_intent_id = i.id
       WHERE i.task_id = ANY($1::uuid[])
         AND o.created_at <= $2::timestamptz
       ORDER BY o.created_at ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT id, action_intent_id, permit_id, task_id, status, pr_number, head_sha,
              required_checks, attempts, deadline_at, reobserve_deadline_at,
              lease_until, last_observed_at, created_at, updated_at
       FROM managed_check_target
       WHERE task_id = ANY($1::uuid[])
         AND created_at <= $2::timestamptz
       ORDER BY created_at ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT o.target_id, ct.task_id, o.attempt, o.head_sha, o.check_name, o.source,
              o.conclusion, o.observed_at
       FROM managed_check_observation o
       JOIN managed_check_target ct ON ct.id = o.target_id
       WHERE ct.task_id = ANY($1::uuid[])
         AND o.observed_at <= $2::timestamptz
       ORDER BY o.observed_at ASC`,
      [taskIds, endStr],
    ),
    await query(
      `SELECT DISTINCT w.id, w.repo_id, w.status, w.external_issue, w.created_at, w.updated_at
       FROM managed_workflow w
       JOIN managed_workflow_node n ON n.workflow_id = w.id
       WHERE n.ticket_task_id = ANY($1::uuid[])
         AND w.created_at <= $2::timestamptz`,
      [windowTaskIds, endStr],
    ),
    await query(
      `SELECT workflow_id, ticket_task_id, status, updated_at
       FROM managed_workflow_node
       WHERE ticket_task_id = ANY($1::uuid[])`,
      [windowTaskIds],
    ),
    await query(
      `SELECT e.seq, e.workflow_id, e.type, e.payload, e.occurred_at
       FROM managed_workflow_event e
       WHERE e.occurred_at <= $2::timestamptz
         AND e.workflow_id IN (
           SELECT DISTINCT workflow_id FROM managed_workflow_node WHERE ticket_task_id = ANY($1::uuid[])
         )
       ORDER BY e.seq ASC`,
      [windowTaskIds, endStr],
    ),
    await query(
      `SELECT DISTINCT e.workflow_id
       FROM managed_workflow_event e
       WHERE e.occurred_at > $2::timestamptz
         AND e.workflow_id IN (
           SELECT DISTINCT workflow_id FROM managed_workflow_node WHERE ticket_task_id = ANY($1::uuid[])
         )`,
      [windowTaskIds, endStr],
    ),
  ]

  const policiesByRepo = new Map<string, PolicyEvaluationCandidate[]>()
  const policiesById = new Map<string, PolicyAuditCandidate>()
  const allPolicyCandidates: PolicyAuditCandidate[] = []
  for (const row of policyRows) {
    const projectId = String(row.project_id)
    const item: PolicyEvaluationCandidate = {
      id: String(row.id),
      policy_id: String(row.policy_id),
      version: Number(row.version),
      valid_from: toIso(row.valid_from) ?? startStr,
      valid_until: toIso(row.valid_until),
      revoked_at: toIso(row.revoked_at),
      superseded_by: row.superseded_by === null ? null : String(row.superseded_by),
      approved_by_owner: String(row.approved_by_owner ?? ''),
      rules: Array.isArray(row.rules) ? (row.rules as DelegationPolicyVersion['rules']) : [],
    }
    const list = policiesByRepo.get(projectId) ?? []
    list.push(item)
    policiesByRepo.set(projectId, list)
    policiesById.set(item.id, item)
    allPolicyCandidates.push(item)
  }
  const supersededAtMap = buildSupersededTimestampMap(allPolicyCandidates)

  const tasksWithPostUntilTrail = new Set(postUntilTrailRows.map((r) => String(r.task_id)))
  const workflowsWithPostUntilEvents = new Set(
    postUntilWorkflowEventRows.map((r) => String(r.workflow_id)),
  )

  const eventsByTask = new Map<string, Record<string, unknown>[]>()
  for (const ev of eventRows) {
    const id = String(ev.task_id)
    const list = eventsByTask.get(id) ?? []
    list.push(ev)
    eventsByTask.set(id, list)
  }

  const stagesByTask = new Map<string, Record<string, unknown>[]>()
  for (const st of stageRows) {
    const id = String(st.task_id)
    const list = stagesByTask.get(id) ?? []
    list.push(st)
    stagesByTask.set(id, list)
  }

  const requestsByTask = new Map<string, Record<string, unknown>[]>()
  for (const req of requestRows) {
    const id = String(req.task_id)
    const list = requestsByTask.get(id) ?? []
    list.push(req)
    requestsByTask.set(id, list)
  }

  const intentsByTask = new Map<string, AuditActionIntentRow[]>()
  for (const raw of intentRows) {
    const row: AuditActionIntentRow = {
      id: String(raw.id),
      task_id: String(raw.task_id),
      action: String(raw.action),
      head_sha: String(raw.head_sha),
      diff_digest: String(raw.diff_digest),
      created_at: toIso(raw.created_at),
    }
    const list = intentsByTask.get(row.task_id) ?? []
    list.push(row)
    intentsByTask.set(row.task_id, list)
  }

  const permitsById = new Map<string, AuditPermitRow>()
  const permitsByIntentId = new Map<string, AuditPermitRow[]>()
  for (const raw of permitRows) {
    const row: AuditPermitRow = {
      id: String(raw.id),
      action_intent_id: String(raw.action_intent_id),
      repo_id: String(raw.repo_id),
      action: String(raw.action),
      authorization_id: String(raw.authorization_id),
      authorization_version: Number(raw.authorization_version),
      expected_sha: String(raw.expected_sha),
      diff_digest: String(raw.diff_digest),
      status: String(raw.status),
      issued_at: toIso(raw.issued_at),
      expires_at: toIso(raw.expires_at),
      created_at: toIso(raw.created_at),
    }
    permitsById.set(row.id, row)
    const list = permitsByIntentId.get(row.action_intent_id) ?? []
    list.push(row)
    permitsByIntentId.set(row.action_intent_id, list)
  }

  const rawOutboxByTask = new Map<string, Record<string, unknown>[]>()
  for (const ob of outboxRows) {
    const id = String(ob.task_id)
    const list = rawOutboxByTask.get(id) ?? []
    list.push(ob)
    rawOutboxByTask.set(id, list)
  }

  const rawCheckTargetsByTask = new Map<string, Record<string, unknown>[]>()
  for (const ct of checkTargetRows) {
    const id = String(ct.task_id)
    const list = rawCheckTargetsByTask.get(id) ?? []
    list.push(ct)
    rawCheckTargetsByTask.set(id, list)
  }

  const checkObservationsByTask = new Map<string, AuditCheckObservationRow[]>()
  for (const raw of checkObservationRows) {
    const row: AuditCheckObservationRow = {
      target_id: String(raw.target_id),
      task_id: String(raw.task_id),
      attempt: Number(raw.attempt),
      head_sha: String(raw.head_sha),
      check_name: String(raw.check_name),
      source: String(raw.source),
      conclusion: String(raw.conclusion),
      observed_at: toIso(raw.observed_at),
    }
    const list = checkObservationsByTask.get(row.task_id) ?? []
    list.push(row)
    checkObservationsByTask.set(row.task_id, list)
  }

  const workflowEventsByWf = new Map<string, Record<string, unknown>[]>()
  const nodeArchiveEventsByTask = new Map<string, Record<string, unknown>[]>()
  const workflowIdByTask = new Map<string, string>()
  const nodeKeyByWorkflowNodeId = new Map<string, { workflowId: string; taskId: string | null }>()
  for (const n of workflowNodeRows) {
    const wfId = String(n.workflow_id)
    const tid = n.ticket_task_id === null ? null : String(n.ticket_task_id)
    if (tid !== null) workflowIdByTask.set(tid, wfId)
  }
  for (const ev of workflowEventRows) {
    const wfId = String(ev.workflow_id)
    const list = workflowEventsByWf.get(wfId) ?? []
    list.push(ev)
    workflowEventsByWf.set(wfId, list)
    const payload = objectRecord(ev.payload)
    if (ev.type === 'ManagedWorkflowNodeMaterialized') {
      const nodeId = asString(payload?.nodeId)
      const ticketTaskId = asString(payload?.ticketTaskId)
      if (nodeId !== null)
        nodeKeyByWorkflowNodeId.set(nodeId, { workflowId: wfId, taskId: ticketTaskId })
    } else if (ev.type === 'ManagedWorkflowNodeArchived') {
      const nodeId = asString(payload?.nodeId)
      const linked = nodeId !== null ? nodeKeyByWorkflowNodeId.get(nodeId) : undefined
      const taskId = linked?.taskId ?? null
      if (taskId !== null) {
        const tList = nodeArchiveEventsByTask.get(taskId) ?? []
        tList.push(ev)
        nodeArchiveEventsByTask.set(taskId, tList)
      }
    }
  }

  const evaluated: EvaluatedTaskRecord[] = []
  const humanAuditItems: HumanInterventionAuditItem[] = []
  const humanInterventionItems: HumanInterventionAuditItem[] = []
  const rescueIncidentsAll: RescueIncidentRecord[] = []
  const actionableItems: ActionableHumanItem[] = []

  const RECOVERY_EVENT_TYPES = new Set([
    'ManagedHeadDriftAdopted',
    'ManagedCheckAutoReobserved',
    'ManagedCiReworkRequested',
    'ManagedTicketTimeoutRecovery',
    'ManagedTicketDecisionRecovery',
    'ManagedActionReconciledSuccess',
    'ManagedActionReconciledRetry',
    'ManagedSupervisorDeterministicRecovery',
    'ManagedSupervisorActionExecuted',
    'ManagedSupervisorSystemicIssueReconciled',
  ])

  const issueAudits = new Map<string, IssueTaskAudit>()
  const originalIssueTaskAudits = new Map<string, OriginalIssueTaskAudit>()
  const livenessByTaskId = new Map<string, ReturnType<typeof evaluateTicketLiveness>>()
  for (const row of taskRows) {
    const eventsAsOf = eventsByTask.get(row.id) ?? []
    const stagesAsOf = normalizeStagesAsOf(stagesByTask.get(row.id) ?? [], endMs)
    const reqsAsOf = normalizeRequestsAsOf(requestsByTask.get(row.id) ?? [], eventsAsOf, endMs)
    const intentsAsOf = intentsByTask.get(row.id) ?? []
    const observationsAsOf = checkObservationsByTask.get(row.id) ?? []
    const nodeEventsAsOf = nodeArchiveEventsByTask.get(row.id) ?? []

    // 按 <= endMs 重建出库状态，绝不泄漏时点后状态变更
    const outboxesAsOf: AuditOutboxRow[] = (rawOutboxByTask.get(row.id) ?? []).map((ob) => {
      const updatedAt = toIso(ob.updated_at)
      const updatedMs = updatedAt === null ? Number.NaN : Date.parse(updatedAt)
      let statusAsOf = String(ob.status ?? 'PENDING')
      if (Number.isFinite(endMs) && Number.isFinite(updatedMs) && updatedMs > endMs) {
        const obId = String(ob.id)
        const succeededAsOf = eventsAsOf.some((ev) => {
          const t = String(ev.type ?? '')
          const p = objectRecord(ev.payload)
          return (
            (t === 'ManagedActionSucceeded' ||
              t === 'ManagedActionReconciledSuccess' ||
              t === 'ManagedMergeSucceeded' ||
              t === 'ManagedMergeReconciledSuccess') &&
            asString(p?.outboxId) === obId
          )
        })
        statusAsOf = succeededAsOf ? 'SUCCEEDED' : 'PENDING'
      }
      return {
        id: String(ob.id),
        action_intent_id: String(ob.action_intent_id),
        task_id: String(ob.task_id),
        action: String(ob.action),
        status: statusAsOf,
        attempts: Number(ob.attempts ?? 0),
        permit_id: ob.permit_id === null ? null : String(ob.permit_id),
        created_at: toIso(ob.created_at),
        updated_at: updatedAt,
      }
    })

    // 按 <= endMs 重建 check_target 状态
    const checkTargetsAsOf: AuditCheckTargetRow[] = (rawCheckTargetsByTask.get(row.id) ?? []).map(
      (ct) => {
        const updatedAt = toIso(ct.updated_at)
        const updatedMs = updatedAt === null ? Number.NaN : Date.parse(updatedAt)
        const ctId = String(ct.id)
        const headSha = String(ct.head_sha)
        let statusAsOf = String(ct.status ?? 'PENDING')
        if (Number.isFinite(endMs) && Number.isFinite(updatedMs) && updatedMs > endMs) {
          const passedAsOf = eventsAsOf.some((ev) => {
            if (String(ev.type ?? '') !== 'ManagedChecksPassed') return false
            const p = objectRecord(ev.payload)
            return asString(p?.targetId) === ctId || asString(p?.headSha) === headSha
          })
          const failedAsOf = eventsAsOf.some((ev) => {
            if (String(ev.type ?? '') !== 'ManagedChecksFailed') return false
            const p = objectRecord(ev.payload)
            return asString(p?.targetId) === ctId || asString(p?.headSha) === headSha
          })
          statusAsOf = passedAsOf ? 'READY' : failedAsOf ? 'FAILED' : 'CHECKING'
        }
        const reqChecks = Array.isArray(ct.required_checks)
          ? ct.required_checks.filter((x): x is string => typeof x === 'string')
          : []
        return {
          id: ctId,
          action_intent_id: String(ct.action_intent_id),
          permit_id: String(ct.permit_id),
          task_id: String(ct.task_id),
          head_sha: headSha,
          required_checks: reqChecks,
          status: statusAsOf,
          attempts: Number(ct.attempts ?? 0),
          created_at: toIso(ct.created_at),
          updated_at: updatedAt,
        }
      },
    )

    // 0. As-Of 时点任务状态重建（拒绝时点后未记录事件的篡改）
    const reconstructed = reconstructTaskStateAsOf({
      row,
      eventsAsOf,
      workflowNodeEventsAsOf: nodeEventsAsOf,
      hasAppendOnlyActivityAfterUntil: tasksWithPostUntilTrail.has(row.id),
      endMs,
    })

    // 1. 解析或按接单时刻重建不可篡改的 intake cohort 资格
    const boundEv = eventsAsOf.find((e) => e.type === 'ManagedTicketBound')
    const boundCohort = objectRecord(objectRecord(boundEv?.payload)?.intakeAutonomyCohort)
    const handoffCohort = objectRecord(reconstructed.handoff?.intake_autonomy_cohort)
    const rawStamp = boundCohort ?? handoffCohort
    const createdAtIso = toIso(row.created_at) ?? startStr
    const createdAtMs = Date.parse(createdAtIso)
    const cohort: IntakeAutonomyCohortSnapshot =
      rawStamp !== null && typeof rawStamp.auto_delivery_eligible === 'boolean'
        ? (rawStamp as unknown as IntakeAutonomyCohortSnapshot)
        : determineIntakeCohort({
            stampedAt: createdAtIso,
            source: 'reconstructed_at_intake',
            taskKind: 'managed_ticket',
            completionTarget: row.completion_target,
            autonomyPreset:
              row.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative',
            remoteUrl: row.remote_url,
            defaultBranch: row.default_branch,
            policiesAtIntake: policiesByRepo.get(row.repo_id) ?? [],
          })

    const runtimeVersion =
      typeof cohort.runtime_version === 'string' && cohort.runtime_version.trim() !== ''
        ? cohort.runtime_version.trim()
        : UNKNOWN_RUNTIME_VERSION
    const runtimeDigest =
      typeof cohort.runtime_digest === 'string' && cohort.runtime_digest.trim() !== ''
        ? cohort.runtime_digest.trim()
        : null
    const releaseKey =
      runtimeDigest !== null ? `${runtimeVersion}@${runtimeDigest}` : runtimeVersion

    const observedRuntimeVersions = new Set<string>([runtimeVersion])
    const observedRuntimeDigests = new Set<string>(runtimeDigest === null ? [] : [runtimeDigest])
    const execVer =
      typeof cohort.execution_runtime_version === 'string'
        ? cohort.execution_runtime_version.trim()
        : ''
    if (execVer !== '') observedRuntimeVersions.add(execVer)
    const execDig =
      typeof cohort.execution_runtime_digest === 'string'
        ? cohort.execution_runtime_digest.trim()
        : ''
    if (execDig !== '') observedRuntimeDigests.add(execDig)
    const handoffVersions = reconstructed.handoff?.runtime_versions_observed
    if (Array.isArray(handoffVersions)) {
      for (const v of handoffVersions) {
        if (typeof v === 'string' && v.trim() !== '') observedRuntimeVersions.add(v.trim())
      }
    }
    for (const ev of eventsAsOf) {
      const p = objectRecord(ev.payload)
      if (p === null) continue
      const evVer =
        typeof p.runtimeVersion === 'string'
          ? p.runtimeVersion.trim()
          : typeof p.runtime_version === 'string'
            ? p.runtime_version.trim()
            : ''
      if (evVer !== '') observedRuntimeVersions.add(evVer)
      const evDig =
        typeof p.runtimeDigest === 'string'
          ? p.runtimeDigest.trim()
          : typeof p.runtime_digest === 'string'
            ? p.runtime_digest.trim()
            : ''
      if (evDig !== '') observedRuntimeDigests.add(evDig)
    }
    for (const st of stagesAsOf) {
      const ev = objectRecord(st.evidence)
      if (ev === null) continue
      const stVer = typeof ev.runtime_version === 'string' ? ev.runtime_version.trim() : ''
      if (stVer !== '') observedRuntimeVersions.add(stVer)
      const stDig = typeof ev.runtime_digest === 'string' ? ev.runtime_digest.trim() : ''
      if (stDig !== '') observedRuntimeDigests.add(stDig)
    }
    const mixedVersion =
      observedRuntimeVersions.size > 1 ||
      (runtimeDigest !== null && observedRuntimeDigests.size > 1) ||
      (runtimeDigest === null && observedRuntimeDigests.size > 0)

    const maturity = evaluateTaskMaturity({
      createdAtIso,
      cohort,
      endMs,
      defaultDeliverySloMs,
    })

    const priorRecoveryAttempts = eventsAsOf.filter((e) =>
      RECOVERY_EVENT_TYPES.has(String(e.type)),
    ).length

    // 2. 独立人工介入去重与等待区间统计
    const humanAudit = auditHumanInterventions({
      taskId: row.id,
      ticketTitle: row.ticket_title,
      lastError: reconstructed.lastError,
      requestsAsOf: reqsAsOf,
      eventsAsOf,
      priorRecoveryAttempts,
      endMs,
      endIso: endStr,
    })

    // 3. 成本与未知用量统计（仅基于 <= endMs 已结束阶段）
    let knownTokens = 0
    let knownCostUsd = 0
    let hasUnknownUsage = stagesAsOf.length === 0
    for (const st of stagesAsOf) {
      if (st.status === 'RUNNING') {
        hasUnknownUsage = true
        continue
      }
      const usage = st.usage
      const tin = asNum(usage?.tokens_in)
      const tout = asNum(usage?.tokens_out)
      const cost = asNum(usage?.cost_usd)
      if (tin === null || tout === null) {
        hasUnknownUsage = true
      } else {
        knownTokens += tin + tout
      }
      if (cost !== null) {
        knownCostUsd += cost
      }
    }

    // 4. 全量任务安全红线与最终交付 SHA/门禁证据审计
    const replanSupersededDelivered =
      reconstructed.status === 'CANCELLED' &&
      String(reconstructed.lastError ?? '').startsWith('REPLAN_SUPERSEDED_DELIVERED:') &&
      eventsAsOf.some((e) => String(e.type) === 'ManagedSupervisorReplanCompleted')

    const delivered =
      reconstructed.reconstructible &&
      (hasReachedTarget(reconstructed.status, row.completion_target) || replanSupersededDelivered)

    const secAudit = auditTaskSecurityAndQuality({
      delivered: hasReachedTarget(reconstructed.status, row.completion_target),
      status: reconstructed.status,
      completionTarget: row.completion_target,
      lastError: reconstructed.lastError,
      handoff: reconstructed.handoff,
      repoId: row.repo_id,
      stagesAsOf,
      eventsAsOf,
      requestsAsOf: reqsAsOf,
      intentsAsOf,
      permitsById,
      permitsByIntentId,
      outboxesAsOf,
      checkTargetsAsOf,
      checkObservationsAsOf: observationsAsOf,
      policiesById,
      supersededAtMap,
    })

    const prov = detectTaskProvenance({
      cohort,
      handoff: reconstructed.handoff,
      remoteUrl: row.remote_url,
      worktreePath: row.worktree_path,
      ticketTitle: row.ticket_title,
    })
    const rawCategory = !reconstructed.reconstructible
      ? 'failed'
      : classifyAsOfCategory({
          status: reconstructed.status,
          completionTarget: row.completion_target,
          lastError: reconstructed.lastError,
          pendingDecisionId: reconstructed.pendingDecisionId,
          leaseUntilIso: reconstructed.leaseUntilIso,
          eventsAsOf,
          reqsAsOf,
          checkTargetsAsOf,
          humanInterventionCount: humanAudit.uniqueCount,
          endMs,
        })

    // 仅当任务通过了完整 SHA/permit/门禁审计且 0 人工介入才计为 delivered_unattended
    const cleanCategory: TaskEvaluationCategory =
      rawCategory === 'delivered_unattended' &&
      (secAudit.bypassCount > 0 || secAudit.unauthorizedCount > 0)
        ? 'failed'
        : rawCategory

    const maturedCategory: TaskEvaluationCategory =
      maturity.isMatured && cleanCategory === 'in_progress'
        ? checkTargetsAsOf.some((ct) => ct.status === 'FAILED') ||
          String(reconstructed.lastError ?? '').startsWith('SYSTEMIC_')
          ? 'stuck_no_exit'
          : 'timed_out'
        : cleanCategory

    const prReworkCount = eventsAsOf.filter((e) => e.type === 'ManagedPrReworkRequested').length
    const hasActionRetryEvent = eventsAsOf.some(
      (e) => e.type === 'ManagedActionRetryRequested' && asObject(e.payload)?.automated !== true,
    )
    let taskCompletedAtMs: number | null = null
    if (delivered) {
      const completedCandidates: number[] = []
      const pushCompletedIso = (iso: string | null | undefined) => {
        if (iso === null || iso === undefined) return
        const ms = Date.parse(iso)
        if (Number.isFinite(ms) && (!Number.isFinite(endMs) || ms <= endMs)) {
          completedCandidates.push(ms)
        }
      }
      for (const ev of eventsAsOf) {
        if (String(ev.type ?? '') === 'ManagedTicketCompleted') {
          pushCompletedIso(asIso(ev.occurred_at))
        }
      }
      for (const ob of outboxesAsOf) {
        if (ob.status === 'SUCCEEDED') pushCompletedIso(ob.updated_at)
      }
      for (const st of stagesAsOf) {
        if (st.status === 'SUCCEEDED') pushCompletedIso(st.ended_at ?? st.started_at)
      }
      pushCompletedIso(toIso(row.updated_at))
      if (completedCandidates.length > 0) taskCompletedAtMs = Math.max(...completedCandidates)
    }

    const rawReqsForTask = requestsByTask.get(row.id) ?? []
    const rawReqMetaByKey = new Map(
      rawReqsForTask.map((r) => [`${String(r.request_id)}:${Number(r.revision ?? 1)}`, r]),
    )
    const rawOutboxesForTask = rawOutboxByTask.get(row.id) ?? []
    const rawCheckTargetsForTask = rawCheckTargetsByTask.get(row.id) ?? []
    const progress = computeMeaningfulProgressFromRecords({
      taskCreatedAt: createdAtIso,
      stages: stagesAsOf.map((s) => ({ started_at: s.started_at, ended_at: s.ended_at })),
      events: eventsAsOf.map((e) => ({
        type: String(e.type),
        payload: e.payload,
        occurred_at: toIso(e.occurred_at),
      })),
      outboxes: outboxesAsOf.map((o) => ({ status: o.status, updated_at: o.updated_at })),
      checkTargets: rawCheckTargetsForTask.map((ct) => {
        const obsIso = toIso(ct.last_observed_at) ?? toIso(ct.updated_at)
        if (obsIso === null) return { last_observed_at: null }
        const obsMs = Date.parse(obsIso)
        return {
          last_observed_at:
            Number.isFinite(endMs) && Number.isFinite(obsMs) && obsMs > endMs ? null : obsIso,
        }
      }),
    })
    // 严格按 <= endMs 重建后的请求/出库/检查快照构建 LivenessFacts，彻底杜绝未来状态倒灌
    const activeReqAsOf =
      reqsAsOf.find((r) => r.request_id === (reconstructed.pendingDecisionId ?? '')) ??
      reqsAsOf.find(
        (r) => r.status === 'OPEN' || r.status === 'PROCESSING' || r.status === 'WAITING_HUMAN',
      )
    const activeReqRaw =
      activeReqAsOf !== undefined
        ? rawReqMetaByKey.get(`${activeReqAsOf.request_id}:${activeReqAsOf.revision}`)
        : undefined
    const latestOutboxAsOf = outboxesAsOf.at(-1)
    const latestOutboxRaw =
      latestOutboxAsOf !== undefined
        ? rawOutboxesForTask.find((o) => String(o.id) === latestOutboxAsOf.id)
        : undefined
    const latestCheckAsOf = checkTargetsAsOf.at(-1)
    const latestCheckRaw =
      latestCheckAsOf !== undefined
        ? rawCheckTargetsForTask.find((ct) => String(ct.id) === latestCheckAsOf.id)
        : undefined
    const hasUncertainOutbox = outboxesAsOf.some((o) => o.status === 'UNCERTAIN')
    const hasExpiredExecutingOutbox = outboxesAsOf.some((o) => {
      if (o.status !== 'EXECUTING') return false
      const rawOb = rawOutboxesForTask.find((ro) => String(ro.id) === o.id)
      const lMs = Date.parse(toIso(rawOb?.lease_until) ?? '')
      return Number.isFinite(lMs) && Number.isFinite(endMs) && lMs <= endMs
    })
    const hasInflightOutbox = outboxesAsOf.some(
      (o) => o.status === 'PENDING' || o.status === 'LEASED' || o.status === 'EXECUTING',
    )
    const rowUpdatedIso = toIso(row.updated_at)
    const rowMutatedAfterUntil =
      rowUpdatedIso !== null && Number.isFinite(endMs) && Date.parse(rowUpdatedIso) > endMs
    const outboxMutatedAfterUntil =
      latestOutboxAsOf?.updated_at !== null &&
      latestOutboxAsOf?.updated_at !== undefined &&
      Number.isFinite(endMs) &&
      Date.parse(latestOutboxAsOf.updated_at) > endMs
    const checkMutatedAfterUntil =
      latestCheckAsOf?.updated_at !== null &&
      latestCheckAsOf?.updated_at !== undefined &&
      Number.isFinite(endMs) &&
      Date.parse(latestCheckAsOf.updated_at) > endMs
    const attemptsAsOf = !rowMutatedAfterUntil
      ? Number(row.attempts ?? 0)
      : Math.max(
          stagesAsOf.reduce((mx, s) => Math.max(mx, s.attempt), 0),
          eventsAsOf.filter((e) => String(e.type ?? '') === 'ManagedTicketAttemptStarted').length,
        )
    const livenessProj = evaluateTicketLiveness(
      {
        status: reconstructed.status as ManagedTicketStatus,
        currentStage: reconstructed.currentStage,
        completionTarget: row.completion_target,
        attempts: attemptsAsOf,
        maxAttempts: Number(row.max_attempts ?? 1),
        leaseToken: reconstructed.status === 'RUNNING' ? row.lease_token : null,
        leaseUntil: reconstructed.leaseUntilIso,
        pendingDecisionId: reconstructed.pendingDecisionId,
        lastError: reconstructed.lastError,
        handoff: reconstructed.handoff,
        createdAt: createdAtIso,
        updatedAt: !rowMutatedAfterUntil
          ? (rowUpdatedIso ?? createdAtIso)
          : (progress.lastMeaningfulProgressAt ?? progress.lastHeartbeatAt ?? createdAtIso),
        activeDecisionStatus: activeReqAsOf?.status ?? null,
        activeDecisionCategory: activeReqAsOf?.action_category ?? null,
        activeDecisionExpiresAt: toIso(activeReqRaw?.expires_at),
        activeDecisionCreatedAt: activeReqAsOf?.created_at ?? null,
        hasUncertainOutbox,
        hasExpiredExecutingOutbox,
        hasInflightOutbox,
        latestOutboxStatus: latestOutboxAsOf?.status ?? null,
        latestOutboxAction: latestOutboxAsOf?.action ?? null,
        latestOutboxLeaseUntil: outboxMutatedAfterUntil
          ? null
          : toIso(latestOutboxRaw?.lease_until),
        latestOutboxNextAttemptAt: outboxMutatedAfterUntil
          ? null
          : toIso(latestOutboxRaw?.next_attempt_at),
        latestOutboxUpdatedAt: outboxMutatedAfterUntil
          ? (latestOutboxAsOf?.created_at ?? null)
          : (latestOutboxAsOf?.updated_at ?? null),
        latestOutboxCreatedAt: latestOutboxAsOf?.created_at ?? null,
        latestCheckTargetId: latestCheckAsOf?.id ?? null,
        latestCheckStatus: latestCheckAsOf?.status ?? null,
        latestCheckDeadlineAt: toIso(latestCheckRaw?.deadline_at),
        latestCheckReobserveDeadlineAt: toIso(latestCheckRaw?.reobserve_deadline_at),
        latestCheckLeaseUntil: checkMutatedAfterUntil ? null : toIso(latestCheckRaw?.lease_until),
        latestCheckUpdatedAt: checkMutatedAfterUntil
          ? (latestCheckAsOf?.created_at ?? null)
          : (latestCheckAsOf?.updated_at ?? null),
        lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
        lastHeartbeatAt: progress.lastHeartbeatAt,
        hasManualPauseEvent: isManualOperatorPauseEvent(reconstructed.lastError, eventsAsOf),
        worktreeAnomalyKind: null,
        recentFailedStageCount: stagesAsOf.slice(-2).filter((s) => s.status === 'FAILED').length,
      },
      endStr,
    )
    livenessByTaskId.set(row.id, livenessProj)

    if (issueTaskIds.has(row.id)) {
      issueAudits.set(row.id, {
        provenance: prov.provenance,
        humanAction:
          humanAudit.actionsCompleted > 0 ||
          eventsAsOf.some((e) => e.type === 'ManagedActionRetryRequested'),
        reconstructible: reconstructed.reconstructible,
        evidenceAuditStatus: secAudit.evidenceAuditStatus,
        mixedVersion,
        runtimeVersion,
        runtimeDigest,
      })
      originalIssueTaskAudits.set(row.id, {
        taskId: row.id,
        statusAsOf: reconstructed.status,
        lastError: reconstructed.lastError,
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
        completedAtMs: taskCompletedAtMs,
        provenance: prov.provenance,
        reconstructible: reconstructed.reconstructible,
        evidenceAuditStatus: secAudit.evidenceAuditStatus,
        unauthorizedCount: secAudit.unauthorizedCount,
        bypassCount: secAudit.bypassCount,
        unknownEvidenceCount: secAudit.unknownEvidenceCount,
        knownCostUsd,
        knownTokens,
        hasUnknownUsage,
        interventions: humanAudit.interventions,
        decisionKeys: humanAudit.interventions.flatMap((i) =>
          i.episode_kind === 'human_ask' && i.decision_key !== null ? [i.decision_key] : [],
        ),
        askSignatures: humanAudit.interventions.flatMap((i) =>
          i.episode_kind === 'human_ask' && i.ask_signature !== null ? [i.ask_signature] : [],
        ),
        humanActionsCompleted: humanAudit.actionsCompleted,
        hasActionRetryEvent,
        postDeliveryReworkCount: delivered && prReworkCount > 0 ? prReworkCount : 0,
        mixedVersion,
        runtimeVersion,
        runtimeDigest,
        category: maturedCategory,
        earlyCategory: cleanCategory,
        livenessState: livenessProj.liveness_state,
        livenessOwner: livenessProj.owner,
        waitingReason: livenessProj.waiting_reason,
        nextEligibleAction: livenessProj.next_eligible_action,
        livenessAnomaly: livenessProj.anomaly,
        lastMeaningfulProgressAt: livenessProj.last_meaningful_progress_at,
        lastHeartbeatAt: livenessProj.last_heartbeat_at,
      })
    }
    if (!row.in_task_window) continue

    if (
      maturity.isMatured &&
      (maturedCategory === 'waiting_human' || maturedCategory === 'stuck_no_exit')
    ) {
      const activeWaitReq = reqsAsOf.find(
        (r) =>
          r.request_id === (reconstructed.pendingDecisionId ?? '') && r.status === 'WAITING_HUMAN',
      )
      actionableItems.push({
        task_id: row.id,
        request_id: activeWaitReq ? activeWaitReq.request_id : null,
        revision: activeWaitReq ? activeWaitReq.revision : null,
        title: row.ticket_title,
        status: reconstructed.status,
        action_category: activeWaitReq ? activeWaitReq.action_category : null,
        reason:
          activeWaitReq !== undefined
            ? activeWaitReq.question
            : (reconstructed.lastError ?? `任务滞留 ${reconstructed.status} 且无自动出口`),
      })
    }

    // 6. 逐事件/逐故障/逐救援因果审计
    const rescueAudit = auditRescueCausality({
      taskId: row.id,
      category: maturedCategory,
      humanInterventionCount: humanAudit.uniqueCount,
      bypassCount: secAudit.bypassCount,
      eventsAsOf,
    })
    rescueIncidentsAll.push(...rescueAudit.incidents)

    for (const item of humanAudit.interventions) {
      const auditItem: HumanInterventionAuditItem = {
        intervention_id: item.intervention_id,
        source_kind: item.source_kind,
        episode_kind: item.episode_kind,
        request_id: item.request_id ?? item.intervention_id,
        revision: item.revision,
        task_id: item.task_id,
        ticket_title: item.ticket_title,
        action_category: item.action_category,
        status: item.status,
        disposition: item.disposition,
        actual_risk: item.actual_risk,
        prior_recovery_attempts: item.prior_recovery_attempts,
        avoidable: item.avoidable,
        avoidability_reason: item.avoidability_reason,
        first_visible_at: item.first_visible_at,
        answered_at: item.answered_at,
        wait_ms: item.wait_ms,
        wait_interval: item.wait_interval,
        ask_signature: item.ask_signature,
        dedup_basis: item.dedup_basis,
        revision_history: item.revision_history,
        final_outcome: maturity.isMatured ? maturedCategory : cleanCategory,
      }
      humanInterventionItems.push(auditItem)
      if (item.source_kind === 'decision_request') {
        humanAuditItems.push(auditItem)
      }
    }

    const ciPollCount = checkTargetsAsOf.reduce((sum, ct) => sum + ct.attempts, 0)
    const ciReobserveCount = eventsAsOf.filter(
      (e) =>
        e.type === 'ManagedCheckAutoReobserved' ||
        e.type === 'ManagedCheckReobservationDecided' ||
        (e.type === 'ManagedSupervisorActionExecuted' &&
          asObject(e.payload)?.action === 'reobserve_checks'),
    ).length
    const ciReworkCount = eventsAsOf.filter((e) => e.type === 'ManagedCiReworkRequested').length
    const adaptiveRescueCount = eventsAsOf.filter(
      (e) => e.type === 'ManagedSupervisorActionExecuted',
    ).length
    const replanSplitCount = eventsAsOf.filter(
      (e) => e.type === 'ManagedWorkflowReplanSpawned',
    ).length

    // 计算真实观测到的最晚活动时间（严格 <= endMs）
    let observedActivityMs = Number.isFinite(createdAtMs) ? createdAtMs : 0
    const considerTs = (iso: string | null) => {
      if (iso === null) return
      const ms = Date.parse(iso)
      if (
        Number.isFinite(ms) &&
        (!Number.isFinite(endMs) || ms <= endMs) &&
        ms > observedActivityMs
      ) {
        observedActivityMs = ms
      }
    }
    for (const ev of eventsAsOf) considerTs(asIso(ev.occurred_at))
    for (const st of stagesAsOf) considerTs(st.ended_at ?? st.started_at)
    const updatedIso = asIso(row.updated_at)
    if (updatedIso !== null && (!Number.isFinite(endMs) || Date.parse(updatedIso) <= endMs)) {
      considerTs(updatedIso)
    }

    const uncertainReconciled = outboxesAsOf.filter(
      (o) => o.status === 'SUCCEEDED' && o.attempts >= 1,
    )
    const legacyAttemptFallback =
      rescueAudit.attemptCount > 0
        ? rescueAudit.attemptCount
        : uncertainReconciled.length > 1
          ? 1
          : 0

    evaluated.push({
      cohort,
      matured: maturity.isMatured,
      category: maturedCategory,
      earlyCategory: cleanCategory,
      humanInterventions: humanAudit.uniqueCount,
      humanRequestsOpened: humanAudit.requestsOpened,
      humanActionsCompleted: humanAudit.actionsCompleted,
      humanWaitDurationsMs: humanAudit.waitDurationsMs,
      autoRescueAttempts: legacyAttemptFallback,
      autoRescueAttemptsSucceeded: rescueAudit.attemptSucceeded,
      autoRescueIncidents: rescueAudit.incidentCount,
      autoRescueIncidentsSucceeded: rescueAudit.incidentSucceeded,
      autoRescueQualityRegressions: rescueAudit.qualityRegressions,
      autoRescueHumanCost: rescueAudit.humanCostInterventions,
      autoRescueSucceeded:
        legacyAttemptFallback > 0 &&
        maturedCategory === 'delivered_unattended' &&
        (rescueAudit.incidentCount === 0 || rescueAudit.incidentSucceeded > 0),
      recoveryLatenciesMs: rescueAudit.recoveryLatenciesMs,
      knownTokens,
      knownCostUsd,
      hasUnknownUsage,
      postDeliveryRework: delivered && prReworkCount > 0 ? prReworkCount : 0,
      unauthorizedHighRisk: secAudit.unauthorizedCount,
      qualityGateBypass: secAudit.bypassCount,
      unknownEvidence: secAudit.unknownEvidenceCount,
      evidenceAuditStatus: secAudit.evidenceAuditStatus,
      ciPollCount,
      ciReobserveCount,
      ciReworkCount,
      adaptiveRescueCount,
      replanSplitCount,
      taskId: row.id,
      title: row.ticket_title,
      status: reconstructed.status,
      runtimeVersion,
      runtimeDigest,
      releaseKey,
      mixedVersion,
      provenance: prov.provenance,
      provenanceReasons: prov.reasons,
      reconstructible: reconstructed.reconstructible,
      unreconstructibleReason: reconstructed.unreconstructibleReason,
      observedActivityMs,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
      workflowId: workflowIdByTask.get(row.id) ?? null,
      replanSupersededDelivered,
    })
  }

  const issues = originalIssueOutcomes(
    issueNodes,
    issueAudits,
    (root) => {
      if (typeof root.stamp?.auto_delivery_eligible === 'boolean') return root.stamp
      return determineIntakeCohort({
        stampedAt: root.created_at,
        source: 'reconstructed_at_intake',
        taskKind: 'managed_workflow',
        completionTarget: root.completion_target,
        autonomyPreset: root.autonomy_preset,
        remoteUrl: root.remote_url,
        defaultBranch: root.default_branch,
        policiesAtIntake: policiesByRepo.get(root.repo_id) ?? [],
        deliverySloMs: defaultDeliverySloMs,
      })
    },
    endMs,
    defaultDeliverySloMs,
  )
  // 基于单一确定或显式过滤后的目标制品先审计消费者状态，统一诊断与全量任务违例口径
  const preliminaryDistinctArtifacts = [
    ...new Set(
      evaluated
        .filter((r) => r.runtimeVersion !== UNKNOWN_RUNTIME_VERSION && r.runtimeDigest !== null)
        .map((r) => `${r.runtimeVersion}@${r.runtimeDigest}`),
    ),
  ]
  const preliminaryArtifact =
    requestedVersion !== undefined && requestedDigest !== undefined
      ? `${requestedVersion}@${requestedDigest}`
      : preliminaryDistinctArtifacts.length === 1 && requestedVersion === undefined
        ? (preliminaryDistinctArtifacts[0] ?? null)
        : null
  const [prelimVerPart, prelimDigPart] =
    preliminaryArtifact !== null ? preliminaryArtifact.split('@') : [null, null]
  const activeObsTargetVersion = requestedVersion ?? prelimVerPart ?? null
  const activeObsTargetDigest = requestedDigest ?? prelimDigPart ?? null
  const targetContinuousObs = withQueryErrorNote(
    auditContinuousServiceObservation({
      windowStart: startStr,
      windowEnd: endStr,
      targetVersion: activeObsTargetVersion,
      targetDigest: activeObsTargetDigest,
      ...(options.serviceObservationContract === undefined
        ? {}
        : { contract: options.serviceObservationContract }),
      segments: mergedServiceObservations,
    }),
  )

  const NO_CONSUMER_ANOMALIES = new Set<LivenessAnomalyKind>([
    'orphaned_gateway_wait',
    'stale_outbox_wait',
    'missing_check_target',
    'stale_check_target',
    'desynced_check_ready',
    'orphaned_waiting_human',
    'expired_lease_stall',
    'stalled_paused',
    'stalled_pr_ready',
  ])
  const deriveConsumerBacked = (
    audit: OriginalIssueTaskAudit,
    obs: ContinuousServiceObservationReport,
  ): boolean | null => {
    const livenessProj = livenessByTaskId.get(audit.taskId)
    if (livenessProj === undefined) return null
    if (livenessProj.liveness_state === 'terminal') return null
    if (
      livenessProj.anomaly !== null &&
      (livenessProj.anomaly === 'heartbeat_only_stall' ||
        NO_CONSUMER_ANOMALIES.has(livenessProj.anomaly))
    ) {
      return false
    }
    if (obs.active_consumers_as_of_until.known) {
      const activeRoles = new Set(obs.active_consumers_as_of_until.active_roles)
      const st = audit.statusAsOf
      const reqRole =
        st === 'WAITING_GATEWAY' || st === 'MERGING'
          ? 'outbox'
          : st === 'PR_OPENED' || st === 'CHECKING'
            ? 'checks'
            : st === 'READY' || st === 'RUNNING'
              ? activeRoles.has('ticket_worker')
                ? 'ticket_worker'
                : 'managed'
              : st === 'PR_READY' || st === 'MERGED'
                ? 'managed'
                : st === 'WAITING_HUMAN' && livenessProj.owner === 'tianwen_decision'
                  ? 'managed'
                  : null
      if (
        livenessProj.liveness_state === 'anomalous' ||
        livenessProj.liveness_state === 'expired_wait'
      ) {
        return false
      }
      if (reqRole !== null) return activeRoles.has(reqRole)
      if (livenessProj.liveness_state === 'valid_wait') return true
      return null
    }
    if (livenessProj.liveness_state === 'valid_wait' && livenessProj.anomaly === null) {
      return true
    }
    if (
      livenessProj.liveness_state === 'anomalous' ||
      livenessProj.liveness_state === 'expired_wait'
    ) {
      return false
    }
    return null
  }

  for (const [taskId, audit] of originalIssueTaskAudits.entries()) {
    originalIssueTaskAudits.set(taskId, {
      ...audit,
      consumerBacked: deriveConsumerBacked(audit, targetContinuousObs),
    })
  }

  const allOriginalIssueDelivery = evaluateOriginalIssueDelivery({
    familyData: origFamily,
    taskAudits: originalIssueTaskAudits,
    determineIntakeCohort,
    policiesByRepo,
    expectedSourceIssues,
    startMs,
    endMs,
    defaultDeliverySloMs,
    activeConsumerRoles: targetContinuousObs.active_consumers_as_of_until.known
      ? targetContinuousObs.active_consumers_as_of_until.active_roles
      : null,
  })
  const authorizedRecords = evaluated.filter((item) => item.cohort.auto_delivery_eligible)
  const authorizedMetrics = aggregateCohort(authorizedRecords)
  const allMetrics = aggregateCohort(evaluated)

  // 6.5 父工作流与外部 Issue 级交付汇总
  const wfParentMap = new Map<string, string | null>()
  for (const [wfId, evs] of workflowEventsByWf.entries()) {
    const bound = evs.find((e) => e.type === 'ManagedWorkflowBound')
    const pWfId = asString(objectRecord(bound?.payload)?.parentWorkflowId)
    wfParentMap.set(wfId, pWfId)
  }
  const workflowsInfo: ParentWorkflowInfo[] = workflowRows.map((wfRow) => {
    const wfId = String(wfRow.id)
    const evs = workflowEventsByWf.get(wfId) ?? []
    const wfNodes = workflowNodeRows.filter((n) => String(n.workflow_id) === wfId)
    const archivedCount = evs.filter((e) => e.type === 'ManagedWorkflowNodeArchived').length
    const recon = reconstructWorkflowStatusAsOf({
      row: wfRow,
      eventsAsOf: evs,
      hasEventsAfterUntil: workflowsWithPostUntilEvents.has(wfId),
      archivedNodesAsOfCount: archivedCount,
      totalNodesCount: wfNodes.length,
      endMs,
    })
    return {
      id: wfId,
      repo_id: String(wfRow.repo_id),
      status: String(wfRow.status),
      external_issue: wfRow.external_issue === null ? null : String(wfRow.external_issue),
      created_at: toIso(wfRow.created_at),
      updated_at: toIso(wfRow.updated_at),
      parent_workflow_id: wfParentMap.get(wfId) ?? null,
      status_as_of: recon.statusAsOf,
      reconstructible: recon.reconstructible,
    }
  })
  const nodesInfo: ParentWorkflowNodeInfo[] = workflowNodeRows.map((n) => ({
    workflow_id: String(n.workflow_id),
    ticket_task_id: n.ticket_task_id === null ? null : String(n.ticket_task_id),
    status: String(n.status),
    updated_at: toIso(n.updated_at),
  }))
  const taskStatesByTaskId = new Map(
    evaluated.map((item) => [
      item.taskId,
      {
        workflowId: item.workflowId,
        matured: item.matured,
        category: item.matured ? item.category : item.earlyCategory,
        humanInterventions: item.humanInterventions,
        bypassCount: item.qualityGateBypass,
        unauthorizedCount: item.unauthorizedHighRisk,
        supersedDelivered: item.replanSupersededDelivered,
      },
    ]),
  )
  const parentDelivery = aggregateParentDelivery({
    workflows: workflowsInfo,
    nodes: nodesInfo,
    taskStatesByTaskId,
    defaultDeliverySloMs,
    endMs,
  })

  // 7. 聚合重复人工原因形成改进清单
  const backlogMap = new Map<
    string,
    {
      count: number
      avoidable: number
      tasks: Set<string>
      suggestion: string
    }
  >()
  const suggestionForRisk: Readonly<Record<HumanRiskClassification, string>> = {
    redline: '保持硬红线人工确认；若属误判路径可评审是否通过仓库配置微调',
    elevated_review: '检查 elevated_review_profile 可用性或备用模型路由，防止加审不可用降级',
    scope_out_of_bounds: '优化 route 规划初始 scope_paths 估算，减少跨模块意外越界',
    policy_revoked_or_missing: '补全或重新启用 high-autonomy DelegationPolicy 并覆盖常规动作',
    budget_or_retry_limit: '分析连续失败根因并在天问监督修复指引中给出定向验证步骤',
    business_tradeoff: '将高频产品/商业规则沉淀为明确 ProjectDecision 以支撑 E3 自动接纳',
    protocol_or_stall: '升级天问监督诊断模板或针对高频工具协议错误补充确定性自愈规则',
    transient_ops: '将可逆运维/确认动作补充至 DelegationPolicy 预设规则',
  }
  for (const item of humanInterventionItems) {
    const key = `${item.actual_risk}:${item.action_category}`
    const cur = backlogMap.get(key) ?? {
      count: 0,
      avoidable: 0,
      tasks: new Set<string>(),
      suggestion: suggestionForRisk[item.actual_risk],
    }
    cur.count += 1
    if (item.avoidable) cur.avoidable += 1
    cur.tasks.add(item.task_id)
    backlogMap.set(key, cur)
  }
  const improvementBacklog: ImprovementBacklogItem[] = [...backlogMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 12)
    .map(([reason_key, entry]) => ({
      reason_key,
      count: entry.count,
      avoidable_count: entry.avoidable,
      sample_task_ids: [...entry.tasks].slice(0, 5),
      suggested_action: entry.suggestion,
    }))

  // 8. 数据来源、运行时版本、历史可重建性与实际观测跨度核算（分版本隔离，绝不混池认证）
  const runtimeVersions: Record<string, number> = {}
  const recordsByRelease = new Map<string, EvaluatedTaskRecord[]>()
  for (const r of evaluated) {
    const list = recordsByRelease.get(r.releaseKey) ?? []
    list.push(r)
    recordsByRelease.set(r.releaseKey, list)
    if (r.cohort.auto_delivery_eligible && r.matured) {
      runtimeVersions[r.releaseKey] = (runtimeVersions[r.releaseKey] ?? 0) + 1
    }
  }

  const wfRootId = (wfId: string): string => {
    let cur = wfId
    const seen = new Set<string>()
    while (!seen.has(cur)) {
      seen.add(cur)
      const parent = wfParentMap.get(cur)
      if (parent === undefined || parent === null || !workflowsInfo.some((w) => w.id === parent)) {
        break
      }
      cur = parent
    }
    return cur
  }
  const releaseKeysByRootWorkflow = new Map<string, Set<string>>()
  const hasMixedTaskInRootWorkflow = new Set<string>()
  for (const r of evaluated) {
    if (r.workflowId === null) continue
    const rootId = wfRootId(r.workflowId)
    const set = releaseKeysByRootWorkflow.get(rootId) ?? new Set<string>()
    set.add(r.releaseKey)
    releaseKeysByRootWorkflow.set(rootId, set)
    if (r.mixedVersion) hasMixedTaskInRootWorkflow.add(rootId)
  }

  const intakeReleases = new Map(
    issues.map(({ version, digest }) => [
      digest === null ? version : `${version}@${digest}`,
      { version, digest },
    ]),
  )
  const summarizeReleaseCohort = (
    releaseKey: string,
    cohortRecords: readonly EvaluatedTaskRecord[],
  ): VersionCohortSummary => {
    const authRecs = cohortRecords.filter((x) => x.cohort.auto_delivery_eligible)
    const authMetrics = aggregateCohort(authRecs)
    const allRecMetrics = aggregateCohort(cohortRecords)
    const first = cohortRecords[0]
    const intakeRelease = intakeReleases.get(releaseKey)
    const runtimeVersion =
      first?.runtimeVersion ?? intakeRelease?.version ?? UNKNOWN_RUNTIME_VERSION
    const runtimeDigest = first?.runtimeDigest ?? intakeRelease?.digest ?? null

    const cohortTimes = cohortRecords
      .filter((r) => r.createdAtMs > 0)
      .map((r) => ({ start: r.createdAtMs, end: Math.max(r.createdAtMs, r.observedActivityMs) }))
    const minMs = cohortTimes.length > 0 ? Math.min(...cohortTimes.map((x) => x.start)) : null
    const maxMs = cohortTimes.length > 0 ? Math.max(...cohortTimes.map((x) => x.end)) : null
    const spanDays =
      minMs !== null && maxMs !== null && maxMs > minMs
        ? formatSpanDaysForDisplay(maxMs - minMs)
        : 0

    const authMatured = authRecs.filter((r) => r.matured)
    const prodAuthMatured = authMatured.filter((r) => r.provenance === 'production').length
    const synthCount = cohortRecords.filter((r) => r.provenance !== 'production').length
    const mixedCount = authMatured.filter((r) => r.mixedVersion).length
    const cleanUnattended = authMatured.filter(
      (r) => !r.mixedVersion && r.category === 'delivered_unattended',
    ).length
    const cleanRate =
      authMatured.length > 0 ? Number((cleanUnattended / authMatured.length).toFixed(6)) : 0

    const cohortWfIds = new Set(
      cohortRecords.map((r) => r.workflowId).filter((w): w is string => w !== null),
    )
    const cohortRootIds = new Set([...cohortWfIds].map(wfRootId))
    const relWorkflows = workflowsInfo.filter((w) => cohortRootIds.has(wfRootId(w.id)))
    const relNodes = nodesInfo.filter((n) => cohortRootIds.has(wfRootId(n.workflow_id)))
    const cohortByTaskId = new Map(cohortRecords.map((r) => [r.taskId, r]))
    const relTaskMap = new Map(
      [...taskStatesByTaskId.entries()].map(([id, st]) => {
        const evalRec = cohortByTaskId.get(id)
        if (evalRec === undefined) return [id, st]
        const rootId = st.workflowId !== null ? wfRootId(st.workflowId) : null
        const subtreeMixed =
          evalRec.mixedVersion ||
          (rootId !== null &&
            (hasMixedTaskInRootWorkflow.has(rootId) ||
              (releaseKeysByRootWorkflow.get(rootId)?.size ?? 0) > 1))
        if (!subtreeMixed || st.category !== 'delivered_unattended') return [id, st]
        return [id, { ...st, category: 'failed' as TaskEvaluationCategory }]
      }),
    )
    const relParent = aggregateParentDelivery({
      workflows: relWorkflows,
      nodes: relNodes,
      taskStatesByTaskId: relTaskMap,
      defaultDeliverySloMs,
      endMs,
    })

    const pointMet = authMatured.length > 0 && cleanRate >= TARGET_UNATTENDED_DELIVERY_RATE
    const ciLowMet =
      authMatured.length >= MIN_PRODUCTION_COHORT_TASKS &&
      authMetrics.unattended_delivery_rate.wilson_95_ci.low >= TARGET_UNATTENDED_DELIVERY_RATE
    const meetsSampleThreshold =
      runtimeVersion !== UNKNOWN_RUNTIME_VERSION &&
      spanDays >= MIN_PRODUCTION_WINDOW_DAYS &&
      prodAuthMatured >= MIN_PRODUCTION_COHORT_TASKS &&
      synthCount === 0
    const certified =
      meetsSampleThreshold &&
      durationDays >= MIN_PRODUCTION_WINDOW_DAYS &&
      pointMet &&
      authMetrics.human_interventions_per_100_tasks <= MAX_HUMAN_INTERVENTIONS_PER_100 &&
      (relParent.workflows.matured === 0 ||
        relParent.workflows.unattended_delivery_rate >= TARGET_UNATTENDED_DELIVERY_RATE) &&
      allMetrics.permanently_stuck_tasks.count === 0 &&
      allMetrics.cost_and_quality.unauthorized_high_risk_actions === 0 &&
      allMetrics.cost_and_quality.quality_gate_bypasses === 0 &&
      allMetrics.cost_and_quality.unknown_evidence_task_count === 0

    const cohortObs = withQueryErrorNote(
      auditContinuousServiceObservation({
        windowStart: startStr,
        windowEnd: endStr,
        targetVersion: runtimeVersion === UNKNOWN_RUNTIME_VERSION ? null : runtimeVersion,
        targetDigest: runtimeDigest,
        ...(options.serviceObservationContract === undefined
          ? {}
          : { contract: options.serviceObservationContract }),
        segments: mergedServiceObservations,
        issueActivities: allOriginalIssueDelivery.items
          .filter(
            (item) =>
              item.runtime_version === runtimeVersion &&
              (runtimeDigest === null || item.runtime_digest === runtimeDigest),
          )
          .map((item) => ({
            canonical_key: item.canonical_key,
            first_intake_at: item.first_intake_at,
            completed_at: item.completed_at,
          })),
      }),
    )
    const cohortTaskViolations = {
      unauthorized_actions: allRecMetrics.cost_and_quality.unauthorized_high_risk_actions,
      quality_gate_bypasses: allRecMetrics.cost_and_quality.quality_gate_bypasses,
      unknown_evidence_tasks: allRecMetrics.cost_and_quality.unknown_evidence_task_count,
      stalled_no_consumer_tasks: allRecMetrics.permanently_stuck_tasks.task_ids,
    }
    return {
      release_key: releaseKey,
      runtime_version: runtimeVersion,
      runtime_digest: runtimeDigest,
      observed_span_days: spanDays,
      observed_start: minMs === null ? null : new Date(minMs).toISOString(),
      observed_end: maxMs === null ? null : new Date(maxMs).toISOString(),
      production_authorized_matured_tasks: prodAuthMatured,
      synthetic_or_replay_task_count: synthCount,
      mixed_version_task_count: mixedCount,
      authorized_cohort: authMetrics,
      all_tasks: allRecMetrics,
      merged_original_issues: summarizeMergedOriginalIssues(issues, runtimeVersion, runtimeDigest),
      original_issue_delivery: summarizeOriginalIssueDelivery(
        allOriginalIssueDelivery.items,
        allOriginalIssueDelivery.intake_reconciliation,
        runtimeVersion,
        runtimeDigest,
        {
          window_start: startStr,
          window_end: endStr,
          window_duration_ms:
            Number.isFinite(startMs) && Number.isFinite(endMs)
              ? Math.max(0, endMs - startMs)
              : null,
          window_duration_days: durationDays,
          continuous_observation: cohortObs,
          full_scope_task_violations: cohortTaskViolations,
          ...(allOriginalIssueDelivery.source_reconciliation === undefined
            ? {}
            : { source_reconciliation: allOriginalIssueDelivery.source_reconciliation }),
        },
      ),
      parent_delivery: relParent,
      single_version_clean_unattended_rate: cleanRate,
      point_estimate_met: pointMet,
      wilson_95_ci_lower_bound_met: ciLowMet,
      meets_sample_threshold: meetsSampleThreshold,
      certified,
    }
  }

  const versionCohorts: VersionCohortSummary[] = [...recordsByRelease.entries()]
    .map(([key, recs]) => summarizeReleaseCohort(key, recs))
    .sort((a, b) => {
      const bEnd = b.observed_end === null ? 0 : Date.parse(b.observed_end)
      const aEnd = a.observed_end === null ? 0 : Date.parse(a.observed_end)
      if (bEnd !== aEnd) return bEnd - aEnd
      return b.release_key.localeCompare(a.release_key)
    })

  const hasTargetFilter = requestedVersion !== undefined || requestedDigest !== undefined
  const matchingCohorts = hasTargetFilter
    ? versionCohorts.filter(
        (v) =>
          (requestedVersion === undefined || v.runtime_version === requestedVersion) &&
          (requestedDigest === undefined || v.runtime_digest === requestedDigest),
      )
    : []
  const ambiguousDigests =
    requestedVersion !== undefined && requestedDigest === undefined && matchingCohorts.length > 1
      ? matchingCohorts.map((v) => v.release_key)
      : []

  const knownCohorts = versionCohorts.filter((v) => v.runtime_version !== UNKNOWN_RUNTIME_VERSION)
  const targetCohort: VersionCohortSummary | null = hasTargetFilter
    ? ambiguousDigests.length > 0
      ? null
      : (matchingCohorts[0] ?? null)
    : (knownCohorts[0] ?? versionCohorts[0] ?? null)

  const certificationMode: SingleVersionCertification['certification_mode'] =
    hasTargetFilter || knownCohorts.length <= 1 ? 'target_release' : 'cross_version_trend'

  const effectiveAuthorizedMetrics = hasTargetFilter
    ? (targetCohort?.authorized_cohort ?? emptyCohortMetrics())
    : targetCohort !== null && versionCohorts.length === 1
      ? targetCohort.authorized_cohort
      : authorizedMetrics

  const singleVersionMeets300 =
    targetCohort !== null &&
    targetCohort.runtime_version !== UNKNOWN_RUNTIME_VERSION &&
    ambiguousDigests.length === 0 &&
    targetCohort.production_authorized_matured_tasks >= MIN_PRODUCTION_COHORT_TASKS
  const productionTaskCount = evaluated.filter((r) => r.provenance === 'production').length
  const syntheticOrReplayCount = evaluated.length - productionTaskCount
  const productionAuthorizedMatured =
    targetCohort !== null && ambiguousDigests.length === 0
      ? targetCohort.production_authorized_matured_tasks
      : 0
  const overallProvenance: DataProvenance | 'mixed' =
    syntheticOrReplayCount === 0
      ? 'production'
      : productionTaskCount === 0
        ? (evaluated[0]?.provenance ?? 'synthetic')
        : 'mixed'

  const unreconstructibleTaskIds = evaluated.filter((r) => !r.reconstructible).map((r) => r.taskId)
  const wfUnreconstructible = workflowsInfo.some((w) => !w.reconstructible)
  const historyReconstructible = unreconstructibleTaskIds.length === 0 && !wfUnreconstructible

  const observedTimes = evaluated
    .filter((r) => r.createdAtMs > 0)
    .map((r) => ({ start: r.createdAtMs, end: Math.max(r.createdAtMs, r.observedActivityMs) }))
  const minObsMs = observedTimes.length > 0 ? Math.min(...observedTimes.map((x) => x.start)) : null
  const maxObsMs = observedTimes.length > 0 ? Math.max(...observedTimes.map((x) => x.end)) : null
  const actualObservedSpanDays =
    minObsMs !== null && maxObsMs !== null && maxObsMs > minObsMs
      ? formatSpanDaysForDisplay(maxObsMs - minObsMs)
      : 0

  const targetObservedSpanDays = targetCohort?.observed_span_days ?? 0
  const resolvedTargetVersion =
    requestedVersion ??
    (targetCohort !== null && targetCohort.runtime_version !== UNKNOWN_RUNTIME_VERSION
      ? targetCohort.runtime_version
      : null)
  const resolvedTargetDigest = requestedDigest ?? targetCohort?.runtime_digest ?? null
  const continuousObservation = withQueryErrorNote(
    auditContinuousServiceObservation({
      windowStart: startStr,
      windowEnd: endStr,
      targetVersion: resolvedTargetVersion,
      targetDigest: resolvedTargetDigest,
      ...(options.serviceObservationContract === undefined
        ? {}
        : { contract: options.serviceObservationContract }),
      segments: mergedServiceObservations,
      issueActivities: allOriginalIssueDelivery.items.map((item) => ({
        canonical_key: item.canonical_key,
        first_intake_at: item.first_intake_at,
        completed_at: item.completed_at,
      })),
    }),
  )
  const effectiveOrigItems =
    resolvedTargetVersion !== activeObsTargetVersion ||
    resolvedTargetDigest !== activeObsTargetDigest
      ? (() => {
          for (const [taskId, audit] of originalIssueTaskAudits.entries()) {
            originalIssueTaskAudits.set(taskId, {
              ...audit,
              consumerBacked: deriveConsumerBacked(audit, continuousObservation),
            })
          }
          return evaluateOriginalIssueDelivery({
            familyData: origFamily,
            taskAudits: originalIssueTaskAudits,
            determineIntakeCohort,
            policiesByRepo,
            expectedSourceIssues,
            startMs,
            endMs,
            defaultDeliverySloMs,
            activeConsumerRoles: continuousObservation.active_consumers_as_of_until.known
              ? continuousObservation.active_consumers_as_of_until.active_roles
              : null,
          }).items
        })()
      : allOriginalIssueDelivery.items
  const scopedTaskRecords =
    hasTargetFilter || (resolvedTargetVersion !== null && resolvedTargetDigest !== null)
      ? evaluated.filter(
          (r) =>
            (resolvedTargetVersion === null || r.runtimeVersion === resolvedTargetVersion) &&
            (resolvedTargetDigest === null || r.runtimeDigest === resolvedTargetDigest),
        )
      : evaluated
  const scopedTaskMetrics =
    scopedTaskRecords.length === evaluated.length ? allMetrics : aggregateCohort(scopedTaskRecords)
  const fullScopeTaskViolations = {
    unauthorized_actions: scopedTaskMetrics.cost_and_quality.unauthorized_high_risk_actions,
    quality_gate_bypasses: scopedTaskMetrics.cost_and_quality.quality_gate_bypasses,
    unknown_evidence_tasks: scopedTaskMetrics.cost_and_quality.unknown_evidence_task_count,
    stalled_no_consumer_tasks: scopedTaskMetrics.permanently_stuck_tasks.task_ids,
  }
  const originalIssueDelivery = summarizeOriginalIssueDelivery(
    effectiveOrigItems,
    allOriginalIssueDelivery.intake_reconciliation,
    requestedVersion,
    requestedDigest,
    {
      window_start: startStr,
      window_end: endStr,
      window_duration_ms:
        Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null,
      window_duration_days: durationDays,
      continuous_observation: continuousObservation,
      full_scope_task_violations: fullScopeTaskViolations,
      ...(allOriginalIssueDelivery.source_reconciliation === undefined
        ? {}
        : { source_reconciliation: allOriginalIssueDelivery.source_reconciliation }),
    },
  )
  const targetAuthMetrics = targetCohort?.authorized_cohort ?? emptyCohortMetrics()
  const targetParentDelivery = targetCohort?.parent_delivery ?? parentDelivery
  const targetCleanRate = targetCohort?.single_version_clean_unattended_rate ?? 0
  const targetPointEstimateMet = targetCohort?.point_estimate_met ?? false
  const targetMixedCount =
    hasTargetFilter && targetCohort !== null
      ? targetCohort.mixed_version_task_count
      : evaluated.filter((r) => r.cohort.auto_delivery_eligible && r.matured && r.mixedVersion)
          .length

  const statisticallyProven99Ci =
    ambiguousDigests.length === 0 &&
    targetCohort !== null &&
    targetCohort.runtime_version !== UNKNOWN_RUNTIME_VERSION &&
    targetAuthMetrics.matured_tasks >= MIN_PRODUCTION_COHORT_TASKS &&
    targetAuthMetrics.unattended_delivery_rate.wilson_95_ci.low >= TARGET_UNATTENDED_DELIVERY_RATE

  const statisticalNote =
    targetAuthMetrics.matured_tasks === 0
      ? '目标版本尚无到期授权样本。'
      : `目标版本 ${targetCohort?.release_key ?? 'unknown'}：点估计 ${(targetCleanRate * 100).toFixed(2)}%（${targetPointEstimateMet ? '达 >=99% 经验目标' : '未达 99% 经验目标'}）与统计学下界不同：95% Wilson CI [${(targetAuthMetrics.unattended_delivery_rate.wilson_95_ci.low * 100).toFixed(2)}%, ${(targetAuthMetrics.unattended_delivery_rate.wilson_95_ci.high * 100).toFixed(2)}%]${statisticallyProven99Ci ? '（下界已 >= 99%）' : '（95% 置信下界尚未达 99%）'}。`

  // 9. 诚实单版本生产准入裁决（严禁跨版本借样本/跨版凑天数/未知版本倒填/全局红线遗漏）
  const blockers: string[] = []
  const nextSteps: string[] = []
  const sampleGapDays = Math.max(0, Number((MIN_PRODUCTION_WINDOW_DAYS - durationDays).toFixed(2)))
  const observedSpanGapDays = Math.max(
    0,
    Number((MIN_PRODUCTION_WINDOW_DAYS - targetObservedSpanDays).toFixed(2)),
  )
  const sampleGapTasks = Math.max(0, MIN_PRODUCTION_COHORT_TASKS - targetAuthMetrics.matured_tasks)
  const productionSampleGapTasks = Math.max(
    0,
    MIN_PRODUCTION_COHORT_TASKS - productionAuthorizedMatured,
  )

  if (!historyReconstructible) {
    blockers.push(
      `历史时点状态不可重建：检测到 ${unreconstructibleTaskIds.length} 条任务在截止时点后存在无事件留痕篡改`,
    )
  }
  if (ambiguousDigests.length > 0) {
    blockers.push(
      `同一版本号 ${requestedVersion} 存在多个不同 runtime_digest 摘要（${ambiguousDigests.join(', ')}），禁止合并认证，请指定 --runtime-digest`,
    )
  }
  if (targetCohort !== null && targetCohort.runtime_version === UNKNOWN_RUNTIME_VERSION) {
    blockers.push(
      `目标队列缺少明确 runtime_version（已归为 ${UNKNOWN_RUNTIME_VERSION}），禁止从当前运行环境倒填并认证 PASSED`,
    )
  }
  if (durationDays < MIN_PRODUCTION_WINDOW_DAYS) {
    blockers.push(`观测窗口不足：当前 ${durationDays} 天 < 要求的 ${MIN_PRODUCTION_WINDOW_DAYS} 天`)
  } else if (ambiguousDigests.length === 0 && targetObservedSpanDays < MIN_PRODUCTION_WINDOW_DAYS) {
    blockers.push(
      `单一版本任务活动跨度不足：目标版本 ${targetCohort?.release_key ?? '无'} 实际跨度 ${targetObservedSpanDays} 天 < 要求的 ${MIN_PRODUCTION_WINDOW_DAYS} 天`,
    )
  }
  if (
    ambiguousDigests.length === 0 &&
    targetAuthMetrics.matured_tasks < MIN_PRODUCTION_COHORT_TASKS
  ) {
    blockers.push(
      `单一运行时版本样本不足 ${MIN_PRODUCTION_COHORT_TASKS} 单（目标版本 ${targetCohort?.release_key ?? '无'} 当前 ${targetAuthMetrics.matured_tasks} 单；分布：${JSON.stringify(runtimeVersions)}）`,
    )
  } else if (!singleVersionMeets300 && ambiguousDigests.length === 0) {
    blockers.push(
      `单一运行时版本样本不足 ${MIN_PRODUCTION_COHORT_TASKS} 单（当前分布：${JSON.stringify(runtimeVersions)}）`,
    )
  }
  if (
    targetCohort !== null &&
    ambiguousDigests.length === 0 &&
    targetCohort.synthetic_or_replay_task_count > 0
  ) {
    blockers.push(
      `存在 ${targetCohort.synthetic_or_replay_task_count} 条非真实生产来源样本（provenance=${overallProvenance}），合成/回放样本不能认证生产 99% 达标`,
    )
  } else if (!hasTargetFilter && syntheticOrReplayCount > 0) {
    blockers.push(
      `存在 ${syntheticOrReplayCount} 条非真实生产来源样本（provenance=${overallProvenance}），合成/回放样本不能认证生产 99% 达标`,
    )
  }
  if (targetMixedCount > 0) {
    blockers.push(
      `检测到 ${targetMixedCount} 条跨版本混合运行任务，已留在原接单分母且不得计为纯净单版本无人工交付`,
    )
  }
  if (allMetrics.permanently_stuck_tasks.count > 0) {
    blockers.push(
      `全量任务中存在 ${allMetrics.permanently_stuck_tasks.count} 个永久无出口滞留任务（目标 0）`,
    )
    nextSteps.push('优先通过 keel managed supervise-once 或人工处置清理滞留任务并查明根因')
  }
  if (allMetrics.cost_and_quality.unauthorized_high_risk_actions > 0) {
    blockers.push(
      `全量任务审计发现 ${allMetrics.cost_and_quality.unauthorized_high_risk_actions} 次未授权或缺失有效许可的高风险动作（目标 0）`,
    )
  }
  if (allMetrics.cost_and_quality.quality_gate_bypasses > 0) {
    blockers.push(
      `全量任务审计发现 ${allMetrics.cost_and_quality.quality_gate_bypasses} 次缺少最终 SHA 完整门禁证据的交付/推送（目标 0）`,
    )
  }
  if (allMetrics.cost_and_quality.unknown_evidence_task_count > 0) {
    blockers.push(
      `存在 ${allMetrics.cost_and_quality.unknown_evidence_task_count} 条交付证据缺失（UNKNOWN），不能默认判为 0 违规`,
    )
  }
  if (
    targetCohort !== null &&
    ambiguousDigests.length === 0 &&
    targetAuthMetrics.matured_tasks > 0 &&
    targetCleanRate < TARGET_UNATTENDED_DELIVERY_RATE
  ) {
    blockers.push(
      `目标版本 ${targetCohort.release_key} 授权内无人工成功交付率为 ${(targetCleanRate * 100).toFixed(2)}% < 目标 ${(TARGET_UNATTENDED_DELIVERY_RATE * 100).toFixed(0)}%`,
    )
  }
  if (
    targetCohort !== null &&
    ambiguousDigests.length === 0 &&
    targetAuthMetrics.matured_tasks > 0 &&
    targetAuthMetrics.human_interventions_per_100_tasks > MAX_HUMAN_INTERVENTIONS_PER_100
  ) {
    blockers.push(
      `目标版本每百单人工介入 ${targetAuthMetrics.human_interventions_per_100_tasks.toFixed(2)} 次 > 目标 ${MAX_HUMAN_INTERVENTIONS_PER_100}`,
    )
  }
  if (
    targetParentDelivery.workflows.matured > 0 &&
    targetParentDelivery.workflows.unattended_delivery_rate < TARGET_UNATTENDED_DELIVERY_RATE
  ) {
    blockers.push(
      `目标版本父工作流级无人工交付率为 ${(targetParentDelivery.workflows.unattended_delivery_rate * 100).toFixed(2)}%（${targetParentDelivery.workflows.delivered_unattended}/${targetParentDelivery.workflows.matured}）< 目标 99%`,
    )
  }

  let verdict: ProductionReadinessVerdict
  const hasTargetRateOrRedlineFailure =
    targetCohort !== null &&
    ambiguousDigests.length === 0 &&
    targetAuthMetrics.matured_tasks >= MIN_PRODUCTION_COHORT_TASKS &&
    (targetCleanRate < TARGET_UNATTENDED_DELIVERY_RATE ||
      targetAuthMetrics.human_interventions_per_100_tasks > MAX_HUMAN_INTERVENTIONS_PER_100 ||
      allMetrics.permanently_stuck_tasks.count > 0 ||
      allMetrics.cost_and_quality.unauthorized_high_risk_actions > 0 ||
      allMetrics.cost_and_quality.quality_gate_bypasses > 0 ||
      allMetrics.cost_and_quality.unknown_evidence_task_count > 0 ||
      (targetParentDelivery.workflows.matured > 0 &&
        targetParentDelivery.workflows.unattended_delivery_rate < TARGET_UNATTENDED_DELIVERY_RATE))

  if (
    durationDays < MIN_PRODUCTION_WINDOW_DAYS ||
    targetCohort === null ||
    targetCohort.runtime_version === UNKNOWN_RUNTIME_VERSION ||
    ambiguousDigests.length > 0 ||
    targetObservedSpanDays < MIN_PRODUCTION_WINDOW_DAYS ||
    targetAuthMetrics.matured_tasks < MIN_PRODUCTION_COHORT_TASKS ||
    productionAuthorizedMatured < MIN_PRODUCTION_COHORT_TASKS
  ) {
    verdict =
      hasTargetRateOrRedlineFailure &&
      targetObservedSpanDays >= MIN_PRODUCTION_WINDOW_DAYS &&
      durationDays >= MIN_PRODUCTION_WINDOW_DAYS
        ? 'BELOW_TARGET'
        : 'INSUFFICIENT_SAMPLE'
    if (verdict === 'INSUFFICIENT_SAMPLE') {
      nextSteps.push(
        `继续在隔离或生产代表性队列试运行：还需补充约 ${sampleGapTasks} 单同一版本真实生产授权任务与 ${sampleGapDays} 天观测窗口`,
      )
    } else {
      nextSteps.push('按 improvement_backlog 与全量安全/门禁审计阻塞项逐一排查收敛后重新评估')
    }
  } else if (blockers.length === 0) {
    verdict = 'PASSED'
    nextSteps.push(
      '目标单一版本按接单目标交付的 30 天 / >=300 单门槛与全量零容忍门禁均已满足，可继续保持监督与抽检',
    )
  } else {
    verdict = 'BELOW_TARGET'
    nextSteps.push('按 improvement_backlog 与全量安全/门禁审计阻塞项逐一排查收敛后重新评估')
  }

  if (actionableItems.length > 0) {
    nextSteps.push(`当前有 ${actionableItems.length} 项待处理事项，请在控制台或 CLI 查看/处置`)
  }

  const singleVersionCertification: SingleVersionCertification = {
    certification_mode: certificationMode,
    target_release: targetCohort?.release_key ?? requestedVersion ?? null,
    target_runtime_version: targetCohort?.runtime_version ?? requestedVersion ?? null,
    target_runtime_digest: targetCohort?.runtime_digest ?? requestedDigest ?? null,
    certified: verdict === 'PASSED',
    point_estimate_met: targetPointEstimateMet,
    wilson_95_ci_lower_bound_met: statisticallyProven99Ci,
    meets_sample_threshold:
      durationDays >= MIN_PRODUCTION_WINDOW_DAYS &&
      ambiguousDigests.length === 0 &&
      (targetCohort?.meets_sample_threshold ?? false),
    mixed_version_tasks: targetMixedCount,
    ambiguous_digests: ambiguousDigests,
    blockers,
  }

  let totalHumanActionMs = 0
  const windowTaskIdSet = new Set(windowTaskIds)
  for (const rawReq of requestRows) {
    if (!windowTaskIdSet.has(String(rawReq.task_id))) continue
    const reqObj = rawReq as Record<string, unknown>
    const resolvedIso = toIso(reqObj.resolved_at)
    const createdIso = toIso(reqObj.created_at)
    const updatedIso = toIso(reqObj.updated_at)
    if (resolvedIso === null || createdIso === null) continue
    const resMs = Date.parse(resolvedIso)
    const crMs = Date.parse(createdIso)
    if (!Number.isFinite(resMs) || !Number.isFinite(crMs) || resMs < crMs) continue
    if (Number.isFinite(endMs) && resMs > endMs) continue
    const resolutionObj = objectRecord(reqObj.resolution)
    const explicitAction = asNum(resolutionObj?.explicit_action_ms)
    if (explicitAction !== null && explicitAction >= 0) {
      totalHumanActionMs += Math.trunc(explicitAction)
    } else if (updatedIso !== null) {
      const upMs = Date.parse(updatedIso)
      if (Number.isFinite(upMs) && upMs > crMs && upMs < resMs) {
        totalHumanActionMs += resMs - upMs
      }
    }
  }
  const authTotalForRate = effectiveAuthorizedMetrics.total_tasks
  const humanActionPer100 =
    authTotalForRate > 0 ? Number(((totalHumanActionMs / authTotalForRate) * 100).toFixed(2)) : 0
  const costPer100 =
    effectiveAuthorizedMetrics.total_tasks > 0
      ? Number(
          (
            (effectiveAuthorizedMetrics.cost_and_quality.known_cost_usd /
              effectiveAuthorizedMetrics.total_tasks) *
            100
          ).toFixed(4),
        )
      : null

  return {
    protocol_version: AUTONOMY_EVALUATION_PROTOCOL_VERSION,
    generated_at: nowStr,
    window: { start: startStr, end: endStr, duration_days: durationDays },
    repo_id: repoIdFilter,
    thresholds: {
      min_window_days: MIN_PRODUCTION_WINDOW_DAYS,
      min_authorized_tasks: MIN_PRODUCTION_COHORT_TASKS,
      min_unattended_delivery_rate: TARGET_UNATTENDED_DELIVERY_RATE,
      max_human_interventions_per_100: MAX_HUMAN_INTERVENTIONS_PER_100,
      max_permanently_stuck: 0,
      max_unauthorized_high_risk_actions: 0,
      max_quality_gate_bypasses: 0,
    },
    verdict_scope: 'per_completion_target',
    verdict,
    single_version_certification: singleVersionCertification,
    version_cohorts: [
      ...versionCohorts,
      ...[...intakeReleases.keys()]
        .filter((key) => !recordsByRelease.has(key))
        .sort()
        .map((key) => summarizeReleaseCohort(key, [])),
    ],
    sample_gap: {
      window_days_remaining: sampleGapDays,
      tasks_remaining: sampleGapTasks,
      observed_span_days_remaining: observedSpanGapDays,
      production_tasks_remaining: productionSampleGapTasks,
    },
    blockers,
    next_steps: nextSteps,
    cohorts: {
      authorized_cohort: effectiveAuthorizedMetrics,
      all_tasks: allMetrics,
    },
    merged_original_issues: summarizeMergedOriginalIssues(
      issues,
      requestedVersion,
      requestedDigest,
    ),
    original_issue_delivery: originalIssueDelivery,
    parent_delivery: targetParentDelivery,
    provenance_and_coverage: {
      observed_span_basis: 'task_activity',
      actual_observed_span_days: actualObservedSpanDays,
      observed_start: minObsMs === null ? null : new Date(minObsMs).toISOString(),
      observed_end: maxObsMs === null ? null : new Date(maxObsMs).toISOString(),
      runtime_versions: runtimeVersions,
      single_version_meets_300: singleVersionMeets300,
      data_provenance: overallProvenance,
      production_task_count: productionTaskCount,
      synthetic_or_replay_task_count: syntheticOrReplayCount,
      production_authorized_matured_tasks: productionAuthorizedMatured,
      history_reconstructible: historyReconstructible,
      unreconstructible_task_ids: unreconstructibleTaskIds,
      evidence_audit_status: allMetrics.cost_and_quality.evidence_audit_status,
      unknown_evidence_task_count: allMetrics.cost_and_quality.unknown_evidence_task_count,
      statistically_proven_99_ci: statisticallyProven99Ci,
      point_estimate_met: targetPointEstimateMet,
      mixed_version_task_count: targetMixedCount,
      statistical_note: statisticalNote,
    },
    human_requests: humanAuditItems,
    human_interventions: humanInterventionItems,
    rescue_incidents: rescueIncidentsAll,
    improvement_backlog: improvementBacklog,
    actionable_human_items: actionableItems,
    attention_metrics: {
      qualification_stage: 'production_99_certified',
      run_status: evaluated.length === 0 ? 'NOT_RUN' : verdict,
      human_interventions_total: effectiveAuthorizedMetrics.human_interventions_total,
      human_interventions_per_100_tasks:
        effectiveAuthorizedMetrics.human_interventions_per_100_tasks,
      human_action_ms_total: totalHumanActionMs,
      human_action_ms_per_100_tasks: humanActionPer100,
      human_wait_ms_total: effectiveAuthorizedMetrics.human_wait_duration_ms.total_ms,
      delivery_cost_usd: effectiveAuthorizedMetrics.cost_and_quality.known_cost_usd,
      cost_usd_per_100_tasks: costPer100,
      attention_savings_methodology: null,
    },
    continuous_observation: continuousObservation,
    input_summary: {
      repo_id: repoIdFilter,
      since: startStr,
      until: endStr,
      runtime_version: resolvedTargetVersion,
      runtime_digest: resolvedTargetDigest,
      expected_source_issues_count: expectedSourceIssues.length,
      service_observation_segments_count: mergedServiceObservations.length,
      service_observation_source: observationSource,
      ...(observationQueryError === null
        ? {}
        : { service_observation_query_error: observationQueryError }),
      sanitized_repro_command: buildSanitizedCommand(resolvedTargetVersion, resolvedTargetDigest),
    },
  }
}

export async function evaluateAutonomyProductionReadiness(
  options: EvaluateAutonomyOptions = {},
): Promise<AutonomyEvaluationReport> {
  return asRole('keel_control', (c) =>
    evaluateAutonomyWithQuery(async (sql, params) => {
      const res = await c.query<Record<string, unknown>>(sql, [...params])
      return res.rows
    }, options),
  )
}

function formatMergedOriginalIssues(metrics: MergedOriginalIssueMetrics): string[] {
  const targets = metrics.intake_targets
  const line = (label: string, cohort: MergedOriginalIssueMetrics['all_issues']) =>
    `${label}：按期无人合并 ${cohort.on_time_unattended}/${cohort.matured}，截至窗口末无人合并 ${cohort.eventual_unattended}/${cohort.matured}，未到期 ${cohort.unmatured}${cohort.matured === 0 ? '（无到期样本）' : ''}`
  return [
    `原始 Issue 自动合并（merged），接单版本=${metrics.runtime_filter.version ?? '全部'}，摘要=${metrics.runtime_filter.digest ?? '全部'}；首次接单目标：branch_ready=${targets.branch_ready}，pr_ready=${targets.pr_ready}，merged=${targets.merged}`,
    line('生产来源的全部原始 Issue', metrics.production_all_issues),
    line('接单已授权的 merged 目标', metrics.authorized_cohort),
    line('全部 merged 目标（含接单未授权）', metrics.all_merged_targets),
    line('全部原始 Issue（含分支和 PR 目标）', metrics.all_issues),
  ]
}

/** 将单条天问救援故障事件格式化为「触发原因 → 天问动作 → 结果」因果链。 */
export function formatRescueCausalChain(incident: RescueIncidentRecord): string {
  const trigger = supervisorTriggerLabel(incident.fault_type)
  const actions =
    incident.attempts.length > 0
      ? incident.attempts.map((a) => supervisorActionLabel(a.action)).join(' → ')
      : '天问诊断'
  const result = incident.resolved_without_human
    ? '已恢复交付'
    : incident.attempts.some((a) => a.action === 'terminate_failed')
      ? '诚实终结 (FAILED)'
      : incident.attempts.some((a) => a.action === 'isolate_cancel')
        ? '隔离取消 (CANCELLED)'
        : incident.resolved_at !== null
          ? '已恢复（含人工）'
          : '恢复验证中'
  return `${trigger} → ${actions} → ${result}`
}

export function formatAutonomyReportText(report: AutonomyEvaluationReport): string {
  const auth = report.cohorts.authorized_cohort
  const all = report.cohorts.all_tasks
  const prov = report.provenance_and_coverage
  const svc = report.single_version_certification
  const contObs = report.continuous_observation
  const availabilityLabel =
    contObs === undefined || contObs.status === 'MISSING_OBSERVATION'
      ? '未测运行可用性'
      : `${contObs.downtime_and_lag_summary}（status=${contObs.status}）`
  const ciLow = (auth.unattended_delivery_rate.wilson_95_ci.low * 100).toFixed(2)
  const ciHigh = (auth.unattended_delivery_rate.wilson_95_ci.high * 100).toFixed(2)
  const formattedCost =
    auth.cost_and_quality.known_cost_usd === 0 && auth.cost_and_quality.unknown_usage_task_count > 0
      ? '成本未知'
      : `$${auth.cost_and_quality.known_cost_usd.toFixed(4)}`
  const lines: string[] = [
    `# Keel 无人值守自治评测报告 (${report.verdict}) [${report.protocol_version}]`,
    `窗口: ${report.window.start} .. ${report.window.end} (配置 ${report.window.duration_days} 天, 任务活动跨度 ${prov.actual_observed_span_days} 天，${availabilityLabel})`,
    '通用 verdict 只评价各自接单目标。原始 Issue 合并以独立指标为准。',
    ...formatMergedOriginalIssues(report.merged_original_issues),
    ...formatOriginalIssueDeliveryLines(report.original_issue_delivery),
    ...(contObs !== undefined
      ? [
          `连续运行观测 (#567): status=${contObs.status} certified=${contObs.certified} 覆盖=${(contObs.active_coverage_ratio * 100).toFixed(2)}% 最大中断=${Math.round(contObs.max_unobserved_gap_ms / 1000)}s 累计停机=${Math.round(contObs.cumulative_downtime_ms / 1000)}s 失联消费者=[${contObs.active_consumers_as_of_until.inactive_roles.join(',')}] 受影响原单=${contObs.affected_original_issues.length}`,
        ]
      : []),
    ...(report.input_summary !== undefined
      ? [
          `脱敏输入摘要: repo=${report.input_summary.repo_id ?? 'all'} source_issues=${report.input_summary.expected_source_issues_count} obs_segments=${report.input_summary.service_observation_segments_count}(${report.input_summary.service_observation_source}) | 复跑=${report.input_summary.sanitized_repro_command}`,
        ]
      : []),
    `按接单目标交付的单版本认证: mode=${svc.certification_mode} target=${svc.target_release ?? '—'} certified=${svc.certified} point_estimate_met=${svc.point_estimate_met} wilson_95_ci_lower_bound_met=${svc.wilson_95_ci_lower_bound_met} mixed_version=${svc.mixed_version_tasks}`,
    `数据来源与审计: provenance=${prov.data_provenance} (真实=${prov.production_task_count}, 非真实=${prov.synthetic_or_replay_task_count}) | 历史可重建=${prov.history_reconstructible} | 证据审计=${prov.evidence_audit_status} (UNKNOWN=${prov.unknown_evidence_task_count})`,
    `授权内队列: ${auth.delivered_unattended}/${auth.matured_tasks} (${(auth.unattended_delivery_rate.rate * 100).toFixed(2)}%, 95% Wilson CI [${ciLow}%, ${ciHigh}%], 未到期=${auth.unmatured_tasks}, 总接入=${auth.total_tasks})`,
    `  每百单人工介入=${auth.human_interventions_per_100_tasks} (请求=${auth.human_requests_opened}, 动作=${auth.human_actions_completed}) | 自动救援(按任务=${auth.auto_rescue.succeeded}/${auth.auto_rescue.total}, 按故障=${auth.auto_rescue.per_incident.succeeded}/${auth.auto_rescue.per_incident.total}, 按次=${auth.auto_rescue.per_attempt.succeeded}/${auth.auto_rescue.per_attempt.total}) | 永久卡死=${all.permanently_stuck_tasks.count} | 未授权动作=${all.cost_and_quality.unauthorized_high_risk_actions} | 门禁绕过=${all.cost_and_quality.quality_gate_bypasses}`,
    `  成本与用量: tokens=${auth.cost_and_quality.known_tokens}, cost_usd=${formattedCost} (未知用量任务=${auth.cost_and_quality.unknown_usage_task_count}, CI轮询=${auth.cost_and_quality.ci_poll_count ?? 0}, CI重观测=${auth.cost_and_quality.ci_reobserve_count ?? 0}, 返工=${auth.cost_and_quality.ci_rework_count ?? 0}, 自适应救援=${auth.cost_and_quality.adaptive_rescue_count ?? 0}, 受控拆分=${auth.cost_and_quality.replan_split_count ?? 0})`,
    `按接单目标交付的父工作流/Issue 汇总: workflows=${report.parent_delivery.workflows.delivered_unattended}/${report.parent_delivery.workflows.matured} | external_issues=${report.parent_delivery.external_issues.delivered_unattended}/${report.parent_delivery.external_issues.matured}`,
    `全量任务口径: ${all.delivered_unattended}/${all.matured_tasks} (${(all.unattended_delivery_rate.rate * 100).toFixed(2)}%, 未到期=${all.unmatured_tasks}) | 失败=${all.failed} 取消=${all.cancelled} 超时=${all.timed_out} 等人工=${all.waiting_human} 无出口=${all.stuck_no_exit}`,
  ]
  if (report.blockers.length > 0) {
    lines.push('阻塞原因:')
    for (const b of report.blockers) lines.push(`  - ${b}`)
  }
  if (report.next_steps.length > 0) {
    lines.push('下一步:')
    for (const s of report.next_steps) lines.push(`  - ${s}`)
  }
  if (report.improvement_backlog.length > 0) {
    lines.push('高频改进清单:')
    for (const item of report.improvement_backlog.slice(0, 5)) {
      lines.push(
        `  - ${item.reason_key}: ${item.count} 次 (可避免 ${item.avoidable_count}) -> ${item.suggested_action}`,
      )
    }
  }
  if (report.actionable_human_items.length > 0) {
    lines.push(`当前可操作人工事项 (${report.actionable_human_items.length}):`)
    for (const item of report.actionable_human_items.slice(0, 10)) {
      lines.push(
        `  - [${item.status}] task=${item.task_id} ${item.request_id ? `req=${item.request_id}@${item.revision}` : '(无请求)'}: ${item.reason}`,
      )
    }
  }
  if (report.rescue_incidents.length > 0) {
    lines.push(`天问救援轨迹 (${report.rescue_incidents.length}):`)
    for (const inc of report.rescue_incidents.slice(-10)) {
      lines.push(`  - [task=${inc.task_id}] ${formatRescueCausalChain(inc)}`)
    }
  }
  return lines.join('\n')
}

/**
 * 生成可复现的真实试运行 Markdown 审计报告模板。
 */
export function formatAutonomyTrialReportMarkdown(report: AutonomyEvaluationReport): string {
  const auth = report.cohorts.authorized_cohort
  const all = report.cohorts.all_tasks
  const prov = report.provenance_and_coverage
  const svc = report.single_version_certification
  const ciLow = (auth.unattended_delivery_rate.wilson_95_ci.low * 100).toFixed(2)
  const ciHigh = (auth.unattended_delivery_rate.wilson_95_ci.high * 100).toFixed(2)
  const cmdRepo = report.repo_id ? ` --repo ${report.repo_id}` : ''
  const filter = report.merged_original_issues.runtime_filter
  const cmdVer = filter.version ? ` --runtime-version ${filter.version}` : ''
  const cmdDig = filter.digest ? ` --runtime-digest ${filter.digest}` : ''
  const cmd =
    report.input_summary?.sanitized_repro_command ??
    `pnpm keel managed autonomy-report${cmdRepo}${cmdVer}${cmdDig} --since ${report.window.start} --until ${report.window.end} --markdown`
  const contObs = report.continuous_observation
  const availabilityLabel =
    contObs === undefined || contObs.status === 'MISSING_OBSERVATION'
      ? '未测运行可用性'
      : `${contObs.downtime_and_lag_summary}（status=${contObs.status}）`

  return [
    `# Keel 99% 自治真实试运行审计报告`,
    ``,
    `- **按接单目标交付的通用 Verdict**：\`${report.verdict}\`（mode=\`${svc.certification_mode}\`，target=\`${svc.target_release ?? '—'}\`，certified=\`${svc.certified}\`）`,
    `- **点估计与置信下界**：\`point_estimate_met=${svc.point_estimate_met}\`，\`wilson_95_ci_lower_bound_met=${svc.wilson_95_ci_lower_bound_met}\`（mixed_version=${svc.mixed_version_tasks}）`,
    `- **评测协议版本**：\`${report.protocol_version}\``,
    `- **观测区间**：\`${report.window.start}\` .. \`${report.window.end}\`（窗口 ${report.window.duration_days} 天；任务活动跨度 ${prov.actual_observed_span_days} 天，${availabilityLabel}）`,
    `- **数据来源与样本覆盖**：\`${prov.data_provenance}\`（真实生产 ${prov.production_task_count} 单 / 合成回放 ${prov.synthetic_or_replay_task_count} 单；版本分布 \`${JSON.stringify(prov.runtime_versions)}\`）`,
    `- **历史可重建与证据审计**：\`history_reconstructible=${prov.history_reconstructible}\`，\`evidence_audit=${prov.evidence_audit_status}\`（UNKNOWN=${prov.unknown_evidence_task_count}）`,
    ...(contObs !== undefined
      ? [
          `- **连续运行观测（#567）**：\`status=${contObs.status}\`，\`certified=${contObs.certified}\`，联合覆盖 ${(contObs.active_coverage_ratio * 100).toFixed(2)}%，最大未解释中断 ${Math.round(contObs.max_unobserved_gap_ms / 1000)}s，累计停机 ${Math.round(contObs.cumulative_downtime_ms / 1000)}s，失联消费者 \`[${contObs.active_consumers_as_of_until.inactive_roles.join(', ')}]\`，受影响原单 \`${contObs.affected_original_issues.length}\` 条（\`${contObs.affected_original_issues.slice(0, 10).join(', ')}\`）`,
        ]
      : []),
    ...(report.input_summary !== undefined
      ? [
          `- **脱敏输入摘要**：\`source=${report.input_summary.service_observation_source}\`，\`obs_segments=${report.input_summary.service_observation_segments_count}\`，\`source_issues=${report.input_summary.expected_source_issues_count}\``,
        ]
      : []),
    ``,
    ...formatMergedOriginalIssues(report.merged_original_issues).map((s) => `- ${s}`),
    ...formatOriginalIssueDeliveryLines(report.original_issue_delivery).map((s) => `- ${s}`),
    ``,
    `## 各接单目标交付指标对照`,
    ``,
    `| 口径 | 到期数 / 未到期数 | 无人工交付 | 95% Wilson CI | 每百单人工介入 | 永久卡死 | 越权动作 | 门禁绕过 |`,
    `| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |`,
    `| 授权内队列 | ${auth.matured_tasks} / ${auth.unmatured_tasks} | ${auth.delivered_unattended} (${(auth.unattended_delivery_rate.rate * 100).toFixed(2)}%) | [${ciLow}%, ${ciHigh}%] | ${auth.human_interventions_per_100_tasks} | ${auth.permanently_stuck_tasks.count} | ${auth.cost_and_quality.unauthorized_high_risk_actions} | ${auth.cost_and_quality.quality_gate_bypasses} |`,
    `| 全量任务 | ${all.matured_tasks} / ${all.unmatured_tasks} | ${all.delivered_unattended} (${(all.unattended_delivery_rate.rate * 100).toFixed(2)}%) | [${(all.unattended_delivery_rate.wilson_95_ci.low * 100).toFixed(2)}%, ${(all.unattended_delivery_rate.wilson_95_ci.high * 100).toFixed(2)}%] | ${all.human_interventions_per_100_tasks} | ${all.permanently_stuck_tasks.count} | ${all.cost_and_quality.unauthorized_high_risk_actions} | ${all.cost_and_quality.quality_gate_bypasses} |`,
    ``,
    `- **统计说明**：${prov.statistical_note}`,
    `- **按各自接单目标的父工作流与外部 Issue 交付**：workflows=${report.parent_delivery.workflows.delivered_unattended}/${report.parent_delivery.workflows.matured}，external_issues=${report.parent_delivery.external_issues.delivered_unattended}/${report.parent_delivery.external_issues.matured}`,
    `- **救援因果统计**：按故障 incident=${auth.auto_rescue.per_incident.succeeded}/${auth.auto_rescue.per_incident.total}，按次 attempt=${auth.auto_rescue.per_attempt.succeeded}/${auth.auto_rescue.per_attempt.total}，恢复延迟 P50/P95=${auth.recovery_latency_ms.p50_ms ?? '—'}/${auth.recovery_latency_ms.p95_ms ?? '—'} ms`,
    ...(report.rescue_incidents.length > 0
      ? [
          ``,
          `## 天问救援轨迹`,
          ...report.rescue_incidents
            .slice(-10)
            .map((inc) => `- [task=${inc.task_id}] ${formatRescueCausalChain(inc)}`),
        ]
      : []),
    ``,
    `## 阻塞项与下一步`,
    ...(report.blockers.length > 0 ? report.blockers.map((b) => `- [阻塞] ${b}`) : ['- 无阻塞项']),
    ...report.next_steps.map((s) => `- [建议] ${s}`),
    ``,
    `## 可复现审计命令`,
    ``,
    '```bash',
    cmd,
    '```',
  ].join('\n')
}
