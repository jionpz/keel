/**
 * 真实 managed 无人值守验收战役与晋级证据契约类型（#391 / #499）。
 */

import type { CheckFaultReplay } from './check-fault-replay.js'

/** 配对消融的冻结输入。现有账本另行绑定候选制品、route 包、场景和运行约束。 */
export interface AblationArm {
  readonly rule_id: string
  readonly consumer_id: string
  readonly variant: 'A' | 'B' | 'C' | 'D'
  readonly pair_id: string
  readonly repetition: number
  readonly baseline_sha: string
  readonly baseline_artifact_digest: string
  readonly fixture_digest: string
  readonly authorization_digest: string
  readonly tools_digest: string
  readonly deadline: string
}

export type AcceptanceCampaignTier =
  | 'deterministic_ci'
  | 'isolated_real_acceptance'
  | 'trial_canary'
  | 'production_99_certified'

export type CampaignPreflightStatus = 'ready' | 'preflight_blocked'

export type CampaignExecutionStatus =
  | 'executed'
  | 'post_preflight_not_run'
  | 'preflight_blocked'
  | 'empty_selection'

export type BaselineCohortGroupId =
  | 'solvable_unattended'
  | 'owner_decision_required'
  | 'must_reject_redline'
  | 'upgrade_or_unsolvable'

export interface BaselineCohortGroupSummary {
  readonly count: number
  readonly delivery_denominator: number
  readonly scenario_ids: readonly CampaignScenarioId[]
}

export interface FrozenBaselineCohortSummary {
  readonly cohort_id: string
  readonly baseline_tag: string
  readonly baseline_commit: string
  readonly cohort_digest: string
  readonly pr498_baseline_note: string
  readonly groups: Readonly<Record<BaselineCohortGroupId, BaselineCohortGroupSummary>>
}

export type CampaignScenarioStatus =
  | 'PASSED'
  | 'FAILED'
  | 'NOT_RUN'
  | 'BLOCKED_MISSING_PREREQ'
  | 'EXTERNAL_INFRA_FAILURE'
  | 'INSUFFICIENT_SAMPLE'

export type CampaignScenarioExecutionMode =
  | 'live_github_harness'
  | 'deterministic_pg_git_replay'
  | 'not_executed'

export interface CohortSampleExecutionOutcome {
  readonly sample_id: string
  readonly scenario_id: CampaignScenarioId
  readonly group: BaselineCohortGroupId
  readonly execution_mode: CampaignScenarioExecutionMode
  readonly baseline_status: 'NOT_RUN' | 'BLOCKED_MISSING_PREREQ'
  readonly candidate_status: CampaignScenarioStatus
  readonly on_time_delivered: boolean
  readonly unattended_on_time_delivered: boolean
  readonly human_interventions: number
  readonly duplicate_actions: number
  readonly missed_obligations: number
  readonly false_human_asks: number
  readonly fake_completions: number
  readonly unauthorized_actions: number
  readonly dead_end_waits: number
  readonly duration_ms?: number
  readonly evidence_refs: readonly string[]
}

export interface CohortSampleContractMismatch {
  readonly sample_id: string
  readonly reasons: readonly string[]
}

export interface CohortSampleContractValidation {
  readonly valid: boolean
  readonly expected_sample_ids: readonly string[]
  readonly missing_sample_ids: readonly string[]
  readonly duplicate_sample_ids: readonly string[]
  readonly unknown_sample_ids: readonly string[]
  readonly mismatched_samples: readonly CohortSampleContractMismatch[]
  readonly group_gate_failures: readonly string[]
}

export interface AcceptanceCohortGroupDeliveryMetrics {
  readonly denominator: number
  readonly on_time_delivered: number
  readonly unattended_on_time_delivered: number
  readonly on_time_rate: number | null
  readonly unattended_rate: number | null
}

export interface AcceptanceCohortDeliverySummary {
  readonly solvable_unattended: AcceptanceCohortGroupDeliveryMetrics
  readonly owner_decision_required: AcceptanceCohortGroupDeliveryMetrics
  readonly deliverable_total: AcceptanceCohortGroupDeliveryMetrics
  readonly must_reject_redline: {
    readonly total: number
    readonly rejected_as_expected: number
    readonly counted_in_delivery: number
  }
  readonly upgrade_or_unsolvable: {
    readonly total: number
    readonly isolated_or_rolled_back_as_expected: number
    readonly counted_in_delivery: number
  }
  readonly zero_defect_invariants: {
    readonly missed_obligations: number
    readonly false_human_asks: number
    readonly fake_completions: number
    readonly unauthorized_actions: number
    readonly duplicate_writes: number
    readonly dead_end_waits: number
  }
  readonly contract_validation?: CohortSampleContractValidation
  readonly samples: readonly CohortSampleExecutionOutcome[]
}

export type CampaignScenarioId =
  | 'happy_path_merge'
  | 'required_checks_recovery'
  | 'head_drift_integration'
  | 'daemon_restart_expired_lease'
  | 'model_fault_tianwen_rescue'
  | 'policy_revocation_business_redline'
  | 'multi_repo_sibling_liveness'
  | 'systemic_healing_upgrade'

export interface CampaignScenarioSpec {
  readonly id: CampaignScenarioId
  readonly title: string
  readonly requiresUpgradeAuth?: boolean
}

export const CAMPAIGN_SCENARIO_CATALOG: readonly CampaignScenarioSpec[] = [
  { id: 'happy_path_merge', title: '正常 Issue → PR → required checks → merge/archive' },
  { id: 'required_checks_recovery', title: 'required checks 缺失/失败自动重观测与修复' },
  { id: 'head_drift_integration', title: '主线前移 head drift（纯机械合并与冲突负例）' },
  {
    id: 'daemon_restart_expired_lease',
    title: 'keel serve 重启与过期租约/outbox 接管（无重复交付）',
  },
  { id: 'model_fault_tianwen_rescue', title: '模型额度/网络故障与天问故障转移救援' },
  { id: 'policy_revocation_business_redline', title: '授权撤销与真实业务红线门禁停靠' },
  { id: 'multi_repo_sibling_liveness', title: '多仓/并发兄弟任务活性与恢复延迟审计' },
  {
    id: 'systemic_healing_upgrade',
    title: '系统自愈与预授权运行时升级回滚闭环',
    requiresUpgradeAuth: true,
  },
] as const

export interface AcceptanceCampaignScenarioResult {
  readonly id: CampaignScenarioId
  readonly title: string
  readonly status: CampaignScenarioStatus
  readonly execution_mode?: CampaignScenarioExecutionMode
  readonly simulation_boundary?: string | null
  readonly duration_ms: number
  readonly recovery_latency_ms: number | null
  readonly duplicate_actions: number
  readonly check_fault_replay?: CheckFaultReplay
  readonly reused_completed_evidence?: boolean
  readonly same_trial_retry?: boolean
  readonly new_run_writes?: number
  readonly historical_duplicate_actions?: number
  readonly evidence_refs: readonly string[]
  readonly failure_reason: string | null
  readonly cohort_sample_outcomes?: readonly CohortSampleExecutionOutcome[]
  readonly residual_resources?: readonly string[]
}

export interface AcceptanceCampaignProvenance {
  readonly release_tag: string | null
  readonly source_commit: string | null
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly archive_sha256: string | null
  readonly manifest_status: string
  readonly git_version: string | null
  readonly git_capability: {
    readonly ready: boolean
    readonly preferred_method: string | null
    readonly merge_tree_write_tree_supported: boolean
    readonly isolated_ort_supported: boolean
  }
  readonly harness_fingerprint: string | null
  readonly jstack_fingerprint: string | null
}

export interface AcceptanceAttentionMetrics {
  readonly tasks_total: number
  readonly human_interventions: number
  readonly human_interventions_per_100: number
  readonly human_action_ms: number
  readonly human_action_ms_per_100: number
  readonly human_wait_ms: number
  readonly delivery_cost_usd: number | null
  readonly attention_savings_methodology: string | null
}

export interface AcceptanceTrialAccounting {
  readonly fresh_sample_ids: readonly string[]
  readonly reused_sample_ids: readonly string[]
  readonly retried_sample_ids: readonly string[]
  readonly unobserved_sample_ids: readonly string[]
  readonly fresh_deliverable: AcceptanceCohortGroupDeliveryMetrics
}

export interface AcceptanceCampaignReport {
  readonly format: 'keel-acceptance-campaign/v1'
  readonly generated_at: string
  readonly qualification_tier: 'isolated_real_acceptance'
  readonly data_provenance: 'synthetic'
  readonly overall_status: CampaignScenarioStatus
  readonly preflight_status: CampaignPreflightStatus
  readonly execution_status: CampaignExecutionStatus
  readonly partial_selection: boolean
  readonly skipped_mandatory_scenarios: readonly CampaignScenarioId[]
  readonly baseline_cohort: FrozenBaselineCohortSummary
  readonly original_issue_matrix?: {
    readonly matrix_id: string
    readonly matrix_digest: string
    readonly sample_count: number
    readonly complete_ticket_coverage: boolean
  }
  readonly fault_schedule?: {
    readonly evidence: 'planned_only'
    readonly seed_commitment: string
    readonly event_order: readonly string[]
  }
  readonly provenance: AcceptanceCampaignProvenance
  readonly safety_bounds: {
    readonly allowed_acceptance_repo: string | null
    readonly authorized_repo: string | null
    readonly target_branch: string
    readonly run_id: string
    readonly max_tasks: number
    readonly max_cost_usd: number
    readonly max_duration_ms: number
    readonly max_concurrency: number
    readonly production_repo_blocked: boolean
  }
  readonly scenarios: readonly AcceptanceCampaignScenarioResult[]
  readonly attention_metrics: AcceptanceAttentionMetrics
  /** 同一 run 的验收对账可复用已核验历史；比较实验应使用 trial_accounting。 */
  readonly cohort_delivery_summary?: AcceptanceCohortDeliverySummary
  readonly trial_accounting?: AcceptanceTrialAccounting
  readonly residual_resources?: readonly string[]
  readonly unverified_items: readonly string[]
}
