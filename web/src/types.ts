import type { StructuredOwnerDecisionCard } from '../../src/control/managed/owner-decision-card.js'
import type { WorkspaceDetailModel } from './utils/detailViewModel.js'

export type OwnerDecisionCardMember = {
  readonly task_id: string
  readonly ticket_id: string
  readonly ticket_title: string
  readonly task_status: string
  readonly request_id: string
  readonly request_revision: number
  readonly decision_key: string
  readonly created_at: string
  readonly question: string
  readonly pr_number: number | null
  readonly pr_url: string | null
  readonly head_sha: string | null
  readonly recommended_option_id?: string | null
  readonly recommended_option_text?: string | null
  readonly recommendation_source?: 'tianwen_proposal' | 'request_suggested' | null
  readonly recommendation_rationale?: string | null
  readonly why_ai_cannot_proceed?: string
}

export type OwnerDecisionCard = Pick<
  StructuredOwnerDecisionCard,
  'dedup_key' | 'repo_id' | 'action_category' | 'root_cause' | 'fact' | 'created_at'
> & {
  readonly affected_tasks: readonly OwnerDecisionCardMember[]
  readonly primary_request_id?: StructuredOwnerDecisionCard['primary_request_id']
  readonly primary_revision?: StructuredOwnerDecisionCard['primary_revision']
  readonly decision_key?: StructuredOwnerDecisionCard['decision_key']
  readonly impact?: StructuredOwnerDecisionCard['impact']
  readonly options?: StructuredOwnerDecisionCard['options']
  readonly recommendation?: StructuredOwnerDecisionCard['recommendation']
  readonly why_ai_cannot_proceed?: StructuredOwnerDecisionCard['why_ai_cannot_proceed']
  readonly suppressed_duplicate_count?: StructuredOwnerDecisionCard['suppressed_duplicate_count']
}

export type ViewMode = 'workspace' | 'triage' | 'overview' | 'workflow'

export type WorkItemType = 'ticket' | 'workflow'

export type WorkItemKind = 'stage' | 'gate' | 'done' | 'bad'

export type LivenessTone = 'active' | 'silent' | 'stuck' | 'none'

export type ProjectActionGroup = 'needs' | 'stage' | 'waiting' | 'terminal'

export interface ConsoleMeta {
  readonly statuses: {
    readonly workflow: readonly string[]
    readonly workflowTerminal: readonly string[]
    readonly ticket: readonly string[]
    readonly ticketTerminal: readonly string[]
    readonly stages: readonly string[]
  }
  readonly managedStatusLabels?: Readonly<Record<string, string>>
  readonly managedStageLabels?: Readonly<Record<string, string>>
  readonly managedEventLabels?: Readonly<Record<string, string>>
  readonly workflowTransitions?: readonly {
    readonly id: string
    readonly from: string
    readonly trigger: string
    readonly to: string
    readonly guardText: string
  }[]
  readonly ticketTransitions?: readonly {
    readonly id: string
    readonly from: string
    readonly trigger: string
    readonly to: string
    readonly guardText: string
  }[]
}

export interface RepoRecord {
  readonly id: string
  readonly provider: string
  readonly repo: string
  readonly default_branch?: string | null
  readonly local_path?: string | null
  readonly created_at?: string | null
}

export interface WorkflowNodeSummary {
  readonly control_has_lease?: boolean
  readonly control_lease_until?: string | null
  readonly pending_decision_id?: string | null
  readonly pending_decision_revision?: number | null
  readonly id?: string
  readonly workflow_id?: string
  readonly graph_version?: number
  readonly node_key?: string
  readonly ticket_id?: string
  readonly external_issue?: string | null
  readonly ticket_title?: string
  readonly ticket_size?: string
  readonly depends_on?: readonly string[]
  readonly scope_paths?: readonly string[]
  readonly acceptance?: readonly string[]
  readonly status?: string
  readonly ticket_task_id?: string | null
  readonly ticket_status?: string | null
  readonly ticket_completion_target?: string | null
  readonly ticket_attempts?: number | null
  readonly ticket_max_attempts?: number | null
  readonly has_bound_pr?: boolean | null
  readonly pr_number?: number | null
  readonly pr_url?: string | null
  readonly check_status?: string | null
  readonly outbox_status?: string | null
  readonly outbox_action?: string | null
  readonly current_stage?: string | null
  readonly ticket_error?: string | null
  readonly decision_status?: string | null
  readonly decision_question?: string | null
  readonly decision_category?: string | null
  readonly run_count?: number | null
  readonly latest_stage?: string | null
  readonly stage_status?: string | null
  readonly stage_attempt?: number | null
  readonly stage_error?: string | null
  readonly stage_started_at?: string | null
  readonly stage_ended_at?: string | null
  readonly last_progress_at?: string | null
  readonly status_updated_at?: string | null
  readonly last_status_event?: string | null
  readonly activity_at?: string | null
  readonly updated_at?: string | null
  readonly base_commit?: string | null
  readonly output_commit?: string | null
  readonly last_error?: string | null
  readonly workflow_status?: string | null
  readonly workflow_request?: string | null
  readonly workflow_scope_paths?: readonly string[]
  readonly current_graph_version?: number
  readonly workflow_external_issue?: string | null
  readonly workflow_completion_target?: string | null
}

export interface WorkflowRecord {
  readonly id: string
  readonly repo_id?: string
  readonly repo?: string | null
  readonly repo_provider?: string | null
  readonly status: string
  readonly current_graph_version?: number
  readonly request?: string | null
  readonly scope_paths?: readonly string[]
  readonly external_issue?: string | null
  readonly completion_target?: string | null
  readonly package_digest?: string | null
  readonly baseline_commit?: string | null
  readonly last_error?: string | null
  readonly created_at?: string | null
  readonly updated_at?: string | null
  readonly activity_at?: string | null
  readonly node_count?: number
  readonly archived_count?: number
  readonly waiting_human?: number
  readonly failed_count?: number
  readonly run_count?: number | null
  readonly tickets?: readonly WorkflowNodeSummary[]
}

export interface WorkItem {
  readonly owner_decision_card?: OwnerDecisionCard
  readonly id: string
  readonly item_type: WorkItemType
  readonly title: string
  readonly shortRef: string
  readonly status: string
  readonly repo: string
  readonly repo_id?: string | null
  readonly repo_provider?: string | null
  readonly workflow_id?: string | null
  readonly workflow_external_issue?: string | null
  readonly workflow_title?: string | null
  readonly workflow_status?: string | null
  readonly ticket_task_id?: string | null
  readonly node_key?: string | null
  readonly node_status?: string | null
  readonly depends_on?: readonly string[]
  readonly completion_target?: string | null
  readonly ticket_id?: string | null
  readonly external_issue?: string | null
  readonly current_stage?: string | null
  readonly decision_status?: string | null
  readonly decision_question?: string | null
  readonly decision_category?: string | null
  readonly is_redline?: boolean
  readonly pr_number?: number | null
  readonly pr_url?: string | null
  readonly check_status?: string | null
  readonly outbox_status?: string | null
  readonly outbox_action?: string | null
  readonly model_call_summary?: string | null
  readonly liveness_tone?: LivenessTone
  readonly ticket_error?: string | null
  readonly work_branch?: string | null
  readonly control_mode?: string | null
  readonly run_count?: number | null
  readonly total_cost_usd?: string | number | null
  readonly updated_at: string | null
  readonly status_updated_at?: string | null
  readonly last_status_event?: string | null
  readonly last_progress_at?: string | null
  readonly raw: WorkflowNodeSummary | WorkflowRecord
}

export interface ProjectGroup {
  readonly repo: string
  readonly repoId: string | null
  readonly shortName: string
  readonly provider: string | null
  readonly defaultBranch: string | null
  readonly items: readonly WorkItem[]
  readonly counts: {
    readonly all: number
    readonly stage: number
    readonly gate: number
    readonly done: number
    readonly bad: number
  }
  readonly needsYou: number
  readonly runs: number
  readonly nodes: number
  readonly unknownRuns: number
  readonly totalCostUsd: number
  readonly lastUpdated: string | null
}

export interface TicketStageRecord {
  readonly id: string
  readonly task_id: string
  readonly stage: 'execute' | 'verify' | 'review' | 'land'
  readonly attempt: number
  readonly status: 'RUNNING' | 'SUCCEEDED' | 'REUSED' | 'REWORK' | 'FAILED' | 'MUST_STOP'
  readonly baseline_commit: string
  readonly input_commit: string
  readonly output_commit: string | null
  readonly result: Record<string, unknown> | null
  readonly evidence: Record<string, unknown> | null
  readonly usage: Record<string, unknown> | null
  readonly error: string | null
  readonly started_at: string
  readonly ended_at: string | null
}

export interface TicketEventRecord {
  readonly seq: number | string
  readonly task_id: string
  readonly type: string
  readonly payload: Record<string, unknown>
  readonly occurred_at: string
}

export interface DecisionOption {
  readonly id: string
  readonly text?: string
  readonly label?: string
  readonly consequence?: string
  readonly control_effect?: 'business_choice' | 'approve_once' | 'stop_and_wait'
  readonly controlEffect?: 'business_choice' | 'approve_once' | 'stop_and_wait'
  readonly promotable?: boolean
}

export interface DecisionRequestRecord {
  readonly id: string
  readonly revision: number
  readonly decision_key: string
  readonly kind: string
  readonly question: string
  readonly options: readonly DecisionOption[]
  readonly suggested_option_id?: string | null
  readonly constraints?: readonly unknown[]
  readonly missing_information?: readonly unknown[]
  readonly impact?: Record<string, unknown>
  readonly action_category: string
  readonly input_digest?: string | null
  readonly status: 'OPEN' | 'PROCESSING' | 'WAITING_HUMAN' | 'RESOLVED' | 'CANCELLED' | 'SUPERSEDED'
  readonly expires_at?: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface TianwenProposalRecord {
  readonly id: string
  readonly request_id: string
  readonly request_revision: number
  readonly input_digest?: string | null
  readonly payload: Record<string, unknown>
  readonly created_at: string
}

export interface DecisionResolutionRecord {
  readonly id: string
  readonly request_id: string
  readonly request_revision: number
  readonly disposition: 'delegated' | 'human_confirmed' | 'owner_required' | 'denied'
  readonly answer_option_id: string | null
  readonly answer: string | null
  readonly rationale: string
  readonly evidence_grade: string
  readonly actor: Record<string, unknown>
  readonly resolved_at: string
}

export interface TicketActionRecord {
  readonly intent_id: string
  readonly action: string
  readonly target_remote_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly pr_title: string
  readonly pr_number?: number | null
  readonly merge_method?: string | null
  readonly delete_branch?: boolean | null
  readonly intent_created_at: string
  readonly outbox_id: string | null
  readonly outbox_status: string | null
  readonly remote_id: string | null
  readonly pr_url: string | null
  readonly outbox_error: string | null
  readonly outbox_updated_at: string | null
}

export interface CheckTargetRecord {
  readonly id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly required_checks: readonly unknown[]
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly failure_kind?: string | null
  readonly reobserve_deadline_at?: string | null
  readonly attempts: number
  readonly last_observed_at: string | null
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface CheckObservationRecord {
  readonly id: string
  readonly target_id: string
  readonly attempt: number
  readonly pr_number: number
  readonly head_sha: string
  readonly check_name: string
  readonly source: string
  readonly conclusion: string
  readonly details_url?: string | null
  readonly observed_at: string
}

export interface PrReviewRevisionRecord {
  readonly id: number | string
  readonly pr_number: number
  readonly comment_id: number | string
  readonly head_sha: string
  readonly reviewer: string
  readonly sanitized_body: string
  readonly revision_round: number
  readonly outcome: string
  readonly pushed_sha?: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface SpecSupplementRecord {
  readonly id: string
  readonly issue_number: number
  readonly comment_id?: number | string | null
  readonly source_kind?: string
  readonly revision?: number | null
  readonly author_login: string
  readonly author_association?: string | null
  readonly body: string
  readonly phase_applied: string
  readonly comment_created_at?: string | null
  readonly applied_at: string
}

export interface RepoQueueIntakeItem {
  readonly issue_number: number
  readonly issue_title: string
  readonly status: 'queued_capacity' | 'blocked_dependency' | 'filtered_out'
  readonly reason: string
  readonly blocker_numbers: readonly number[]
  readonly active_count: number | null
  readonly concurrency_limit: number | null
  readonly comment_id: number | null
  readonly first_seen_at: string
  readonly updated_at: string
}

export interface RepoQueueStatusResponse {
  readonly ok?: boolean
  readonly counts: {
    readonly running: number
    readonly ready?: number
    readonly paused?: number
    readonly waiting_external?: number
    readonly waiting_human: number
    readonly active_workflows?: number
    readonly queued_capacity: number
    readonly blocked_dependency: number
    readonly filtered_out: number
  }
  readonly queued_capacity: readonly RepoQueueIntakeItem[]
  readonly blocked_dependency: readonly RepoQueueIntakeItem[]
  readonly filtered_out: readonly RepoQueueIntakeItem[]
}

export interface TicketDetailResponse {
  readonly projection: string
  readonly ticket: {
    readonly id: string
    readonly repo_id: string
    readonly package_digest: string
    readonly ticket_id: string
    readonly ticket_title: string
    readonly baseline_commit: string
    readonly worktree_path: string
    readonly current_stage: 'execute' | 'verify' | 'review' | 'land'
    readonly status: string
    readonly completion_target: string
    readonly attempts: number
    readonly max_attempts: number
    readonly rework_count: number
    readonly pr_rework_count?: number
    readonly pending_decision_id: string | null
    readonly pending_decision_revision: number | null
    readonly last_error: string | null
    readonly handoff: Record<string, unknown> | null
    readonly created_at: string
    readonly updated_at: string
    readonly repo: string
    readonly repo_provider: string
    readonly default_branch?: string | null
    readonly repo_default_scope_paths?: readonly string[] | null
    readonly merge_method?: string | null
    readonly delete_branch_on_merge?: boolean | null
    readonly protected_paths?: readonly string[] | null
    readonly max_auto_merge_files?: number | null
    readonly elevated_review?: string | null
    readonly elevated_paths?: readonly string[] | null
    readonly elevated_review_profile?: string | null
    readonly elevated_review_passes?: number | null
  }
  readonly node: WorkflowNodeSummary | null
  readonly siblings: readonly WorkflowNodeSummary[]
  readonly stages: readonly TicketStageRecord[]
  readonly events: readonly TicketEventRecord[]
  readonly decisions: readonly DecisionRequestRecord[]
  readonly proposals: readonly TianwenProposalRecord[]
  readonly resolutions: readonly DecisionResolutionRecord[]
  readonly actions: readonly TicketActionRecord[]
  readonly checkTargets: readonly CheckTargetRecord[]
  readonly checkObservations?: readonly CheckObservationRecord[]
  readonly prReviewRevisions?: readonly PrReviewRevisionRecord[]
  readonly specSupplements?: readonly SpecSupplementRecord[]
  readonly evidence: readonly Record<string, unknown>[]
  readonly view_model?: WorkspaceDetailModel
}

export interface WorkflowDetailResponse {
  readonly projection: string
  readonly workflow: WorkflowRecord
  readonly graph: {
    readonly version: number
    readonly status: string
    readonly plan_digest?: string
    readonly committed_at?: string
  } | null
  readonly nodes: readonly WorkflowNodeSummary[]
  readonly evidence: readonly Record<string, unknown>[]
  readonly view_model?: WorkspaceDetailModel
}

export interface StatsFunnel {
  readonly queued: number
  readonly running: number
  readonly waiting_human: number
  readonly pr_checking: number
  readonly completed: number
  readonly failed: number
}

export interface WorkerHealthItem {
  readonly name: string
  readonly status: 'STARTING' | 'OK' | 'DEGRADED' | 'STOPPED' | string
  readonly reason_code?: string | null
  readonly detail?: string | null
  readonly last_seen_at?: string | null
  readonly last_error?: string | null
  readonly started_at?: string | null
  readonly last_success_at?: string | null
  readonly pid?: number | null
  readonly stale?: boolean
}

export interface StatsAutonomyCohort {
  readonly total_tasks?: number
  readonly matured_tasks: number
  readonly unmatured_tasks?: number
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
    readonly wilson_95_ci: {
      readonly low?: number
      readonly high?: number
      readonly lower?: number
      readonly upper?: number
    }
  }
  readonly human_interventions_total: number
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
    readonly unknown_evidence_task_count?: number
    readonly evidence_audit_status?: 'VERIFIED' | 'VIOLATION' | 'UNKNOWN'
    readonly ci_poll_count?: number
    readonly ci_reobserve_count?: number
    readonly ci_rework_count?: number
    readonly adaptive_rescue_count?: number
    readonly replan_split_count?: number
  }
}

export interface StatsAutonomyImprovementItem {
  readonly reason_key: string
  readonly count: number
  readonly avoidable_count: number
  readonly sample_task_ids: readonly string[]
  readonly suggested_action: string
}

export interface StatsAutonomyActionableItem {
  readonly task_id: string
  readonly request_id: string | null
  readonly revision: number | null
  readonly title: string
  readonly status: string
  readonly action_category: string | null
  readonly reason: string
}

export interface StatsAutonomyRescueIncident {
  readonly incident_id: string
  readonly task_id: string
  readonly fault_type: string
  readonly resolved_without_human: boolean
  readonly causal_chain: string
}

export interface StatsAutonomyParentDelivery {
  readonly workflows: {
    readonly total: number
    readonly matured: number
    readonly unmatured: number
    readonly delivered_unattended: number
    readonly failed_or_incomplete: number
    readonly unattended_delivery_rate: number
  }
  readonly external_issues: {
    readonly total: number
    readonly matured: number
    readonly unmatured: number
    readonly delivered_unattended: number
    readonly failed_or_incomplete: number
    readonly unattended_delivery_rate: number
  }
}

export interface StatsAutonomyProvenanceCoverage {
  readonly actual_observed_span_days: number
  readonly data_provenance: 'production' | 'synthetic' | 'replay' | 'mixed'
  readonly production_task_count: number
  readonly synthetic_or_replay_task_count: number
  readonly history_reconstructible: boolean
  readonly evidence_audit_status: 'VERIFIED' | 'VIOLATION' | 'UNKNOWN'
  readonly unknown_evidence_task_count: number
  readonly statistically_proven_99_ci: boolean
  readonly point_estimate_met?: boolean
  readonly mixed_version_task_count?: number
}

export interface StatsSingleVersionCertification {
  readonly certification_mode: 'target_release' | 'cross_version_trend'
  readonly target_release: string | null
  readonly target_runtime_version: string | null
  readonly target_runtime_digest: string | null
  readonly certified: boolean
  readonly point_estimate_met: boolean
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly meets_sample_threshold: boolean
  readonly mixed_version_tasks: number
  readonly ambiguous_digests?: readonly string[]
  readonly blockers?: readonly string[]
}

export interface StatsVersionCohortSummary {
  readonly release_key: string
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly observed_span_days: number
  readonly production_authorized_matured_tasks: number
  readonly mixed_version_task_count: number
  readonly point_estimate_met: boolean
  readonly wilson_95_ci_lower_bound_met: boolean
  readonly certified: boolean
}

export interface StatsAutonomySummary {
  readonly protocol_version?: string
  readonly verdict: 'PASSED' | 'BELOW_TARGET' | 'INSUFFICIENT_SAMPLE'
  readonly merged_original_issues?: {
    readonly production_all_issues: {
      readonly matured: number
      readonly unmatured: number
      readonly on_time_unattended: number
      readonly on_time_rate: number | null
    }
  }
  readonly single_version_certification?: StatsSingleVersionCertification
  readonly original_issue_delivery?: {
    readonly all_original_issues?: {
      readonly due_issues: number
      readonly unattended_on_time_delivered: number
    }
    readonly authorized_original_issues?: {
      readonly due_issues: number
      readonly unattended_on_time_delivered: number
      readonly owner_outreaches_per_100: number | null
      readonly human_interventions_per_100: number | null
    }
    readonly production_scale_certification?: {
      readonly status: string
      readonly certified: boolean
      readonly owner_outreaches_per_100?: number | null
      readonly human_interventions_per_100?: number | null
      readonly blocking_issues?: readonly {
        readonly canonical_key: string
        readonly authorized_at_intake: boolean
        readonly matured: boolean
        readonly reasons: readonly string[]
      }[]
      readonly uncertified_gaps?: readonly string[]
    }
  }
  readonly continuous_observation?: {
    readonly status: string
    readonly certified: boolean
    readonly active_coverage_ratio: number
    readonly max_unobserved_gap_ms: number
    readonly cumulative_downtime_ms: number
    readonly affected_original_issues: readonly string[]
    readonly blocking_reasons: readonly string[]
    readonly active_consumers_as_of_until?: {
      readonly known: boolean
      readonly inactive_roles: readonly string[]
    }
  }
  readonly version_cohorts?: readonly StatsVersionCohortSummary[]
  readonly window: {
    readonly start: string
    readonly end: string
    readonly duration_days: number
  }
  readonly authorized_cohort: StatsAutonomyCohort
  readonly all_tasks: StatsAutonomyCohort
  readonly parent_delivery?: StatsAutonomyParentDelivery
  readonly provenance_and_coverage?: StatsAutonomyProvenanceCoverage
  readonly thresholds?: {
    readonly min_window_days: number
    readonly min_authorized_tasks: number
    readonly min_unattended_delivery_rate: number
    readonly max_human_interventions_per_100: number
    readonly max_permanently_stuck: number
    readonly max_unauthorized_high_risk_actions: number
    readonly max_quality_gate_bypasses: number
  }
  readonly sample_gap?: {
    readonly window_days_remaining: number
    readonly tasks_remaining: number
  }
  readonly blockers: readonly string[]
  readonly next_steps: readonly string[]
  readonly improvement_backlog?: readonly StatsAutonomyImprovementItem[]
  readonly actionable_human_items: readonly StatsAutonomyActionableItem[]
  readonly rescue_incidents?: readonly StatsAutonomyRescueIncident[]
}

export interface StatsRuntimeIdentity {
  readonly version: string
  readonly tag: string | null
  readonly source_commit: string | null
  readonly runtime_digest: string | null
  readonly manifest_status: 'verified' | 'dev_source' | 'tampered' | 'missing'
}

export interface StatsSystemicIncidentSummary {
  readonly id: string
  readonly attribution: string
  readonly root_cause_code: string
  readonly target_remote_url: string | null
  readonly status: string
  readonly issue_number: number | null
  readonly issue_title: string | null
  readonly recovery_failures: number
  readonly max_recovery_failures: number
  readonly last_error: string | null
  readonly updated_at: string
}

export interface StatsRuntimeUpgradeSummary {
  readonly id: string
  readonly component: string
  readonly target_repo_authority: string
  readonly fix_pr_number: number | null
  readonly fix_merge_sha: string
  readonly from_version: string | null
  readonly to_version: string
  readonly to_digest: string
  readonly status: string
  readonly attempt: number
  readonly max_attempts: number
  readonly rollback_ref: string | null
  readonly rollback_verified: boolean
  readonly last_error: string | null
  readonly updated_at: string
}

export interface StatsResponse {
  readonly days: readonly {
    readonly date: string
    readonly time_zone: string
    readonly work_completed: number
    readonly runs: number
    readonly runs_ok: number
    readonly runs_failed: number
    readonly cost_usd: string
    readonly cost_unknown?: boolean
    readonly has_unobservable_cost?: boolean
    readonly tasks_done: number
    readonly tasks_failed: number
    readonly issues_solved: number
  }[]
  readonly totals: {
    readonly tasks: number
    readonly tasks_done: number
    readonly runs: number
    readonly cost_usd: string
    readonly cost_unknown?: boolean
    readonly has_unobservable_cost?: boolean
  }
  readonly funnel?: StatsFunnel
  readonly service_health?: readonly WorkerHealthItem[]
  readonly runtime?: StatsRuntimeIdentity
  readonly systemic_incidents?: readonly StatsSystemicIncidentSummary[]
  readonly runtime_upgrades?: readonly StatsRuntimeUpgradeSummary[]
  readonly autonomy?: StatsAutonomySummary
  readonly generated_at: string
}

export interface DoctorHarnessConfig {
  readonly config_present: boolean
  readonly config_path: string | null
  readonly skills_count: number
  readonly mcp_count: number
  readonly hooks_configured: boolean
  readonly extensions_count: number
  readonly hints: readonly string[]
}

export interface DoctorHarnessReadiness {
  readonly id: string
  readonly binary: string
  readonly available: boolean
  readonly version: string | null
  readonly tier: 'L0' | 'L1' | 'L2'
  readonly capabilities: readonly string[]
  readonly credentials: {
    readonly status: 'ready' | 'missing' | 'unknown'
    readonly method: string
  }
  readonly config: DoctorHarnessConfig
  readonly verification: 'native-live' | 'compat-live' | 'deterministic-only'
  readonly evidence: string
  readonly limits: readonly string[]
}

export interface ReadinessFindingView {
  readonly repo_id: string | null
  readonly remote_url: string | null
  readonly host: string | null
  readonly code: string
  readonly severity: 'blocker' | 'degraded' | 'optional_unavailable' | 'unverified' | 'ready'
  readonly fact: string
  readonly impact: string
  readonly remediation: string
  readonly requires_owner_confirmation?: boolean
  readonly probed_at: string
}

export interface RepoReadinessView {
  readonly repo_id: string
  readonly remote_url: string
  readonly host: string | null
  readonly ingress_engine: string
  readonly autonomy_preset: string
  readonly status: 'ready' | 'degraded' | 'blocker'
  readonly findings: readonly ReadinessFindingView[]
  readonly probed_at: string
}

export interface DoctorReportResponse {
  readonly format: 'keel-doctor/v1'
  readonly observed_at: string
  readonly scope: 'full' | 'ticket'
  readonly selected_harness: string
  readonly ok: boolean
  readonly blockers: readonly string[]
  readonly warnings: readonly string[]
  readonly github?: {
    readonly host: string
    readonly credential: 'available' | 'missing'
    readonly hosts?: readonly {
      readonly host: string
      readonly credential: 'available' | 'missing'
    }[]
  }
  readonly git_capability?: {
    readonly ready: boolean
    readonly version: { readonly raw: string } | null
    readonly versionText: string | null
    readonly preferredMethod: 'merge_tree_write_tree' | 'isolated_ort_worktree' | null
    readonly detail: string
    readonly probedAt: string
  }
  readonly autonomy_readiness?: {
    readonly format: 'keel-readiness/v1'
    readonly overall_status: 'ready' | 'degraded' | 'blocker'
    readonly repos: readonly RepoReadinessView[]
    readonly human_attention: {
      readonly total_decisions: number
      readonly total_human_action_ms: number
      readonly total_human_wait_ms: number
    }
  }
  readonly managed_write: {
    readonly supported: boolean
    readonly backend: 'host' | null
    readonly detail: string
  }
  readonly harnesses: readonly DoctorHarnessReadiness[]
}

export interface ProjectDecisionCitationItem {
  readonly resolution_id: string
  readonly request_id: string
  readonly request_revision: number
  readonly disposition: string
  readonly answer_option_id: string | null
  readonly answer: string | null
  readonly resolved_at: string
  readonly ticket_task_id: string | null
  readonly ticket_id: string | null
  readonly task_status: string | null
}

export interface ProjectDecisionChangeItem {
  readonly seq: number
  readonly change_type: 'superseded' | 'revoked'
  readonly actor: string
  readonly reason: string | null
  readonly changed_at: string
}

export interface ProjectDecisionDetailItem {
  readonly decision: {
    readonly id: string
    readonly project_id: string
    readonly decision_key: string
    readonly version: number
    readonly statement: string
    readonly selected_option_id: string
    readonly options: readonly DecisionOption[]
    readonly scope: {
      readonly decision_kinds: readonly string[]
      readonly actions: readonly string[]
      readonly resource_selectors: readonly string[]
      readonly environments: readonly string[]
      readonly reversibilities: readonly string[]
      readonly polarity?: 'select' | 'exclude'
    }
    readonly source_type: string
    readonly source_ref: string
    readonly created_by: string
    readonly valid_from: string
    readonly valid_until?: string
    readonly supersedes_id?: string
    readonly superseded_by?: string
    readonly revoked_at?: string
    readonly revoked_by?: string
    readonly revocation_reason?: string
    readonly created_at: string
  }
  readonly status: 'active' | 'revoked' | 'superseded' | 'expired'
  readonly polarity: 'select' | 'exclude'
  readonly target_option_text: string
  readonly source_trace: {
    readonly request_id: string | null
    readonly request_revision: number | null
    readonly question: string | null
    readonly action_category: string | null
    readonly ticket_task_id: string | null
    readonly ticket_id: string | null
    readonly answered_at: string | null
  }
  readonly citing_resolutions: readonly ProjectDecisionCitationItem[]
  readonly change_history: readonly ProjectDecisionChangeItem[]
}

export interface RepoDecisionsResponse {
  readonly ok: boolean
  readonly repo_id: string
  readonly decisions: readonly ProjectDecisionDetailItem[]
}
