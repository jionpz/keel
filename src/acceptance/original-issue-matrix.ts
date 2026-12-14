/**
 * 冻结的原始 Issue 端到端验收矩阵（#569）。
 *
 * 在 #515（9 样本历史对照）的基础上，覆盖 v0.12.0（9ccefdac）暴露的全部故障模式：
 * 离线接单、多仓推进、自主返工、本人决定、自愈与保护、统计反例六大旅程，
 * 并显式建立 #536、#539、#550 与验收工具共 30 张执行票的覆盖矩阵与单事实篡改检验。
 */

import { sha256CanonicalJson } from '../shared/canonical-json.js'
import type {
  BaselineCohortGroupId,
  CampaignScenarioExecutionMode,
  CampaignScenarioId,
} from './campaign-types.js'

export type OriginalIssueJourneyId =
  | 'offline_intake'
  | 'multi_repo_progress'
  | 'autonomous_rework'
  | 'owner_business_decision'
  | 'systemic_healing_and_protection'
  | 'metric_counterexamples'

export interface RequiredLiveSurfaces {
  readonly github: boolean
  readonly release_bundle: boolean
  readonly harness: boolean
  readonly console_ui: boolean
}

export type Baseline9ccefdacStatus =
  | 'reproduced_defect'
  | 'passed_baseline'
  | 'missing_historical_capability'

export interface FrozenOriginalIssueSample {
  readonly sample_id: string
  readonly journey: OriginalIssueJourneyId
  readonly scenario_id: CampaignScenarioId
  readonly group: BaselineCohortGroupId
  readonly source_spec: {
    readonly kind: 'github_issue' | 'multi_issue_cohort' | 'metric_window_fixture'
    readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    readonly summary: string
  }
  readonly initial_authorization: string
  readonly deadline_ms: number
  readonly time_upper_bound_formula: string
  readonly budget_bounds: {
    readonly max_cost_usd: number | null
    readonly max_tasks: number
  }
  readonly execution_mode: Exclude<CampaignScenarioExecutionMode, 'not_executed'>
  readonly required_live_surfaces: RequiredLiveSurfaces
  readonly fault_sequence: readonly string[]
  readonly expected_outcome: {
    readonly delivered_in_denominator: boolean
    readonly unattended_success: boolean
    readonly expected_terminal_state: string
    readonly expected_interventions: number
    readonly expected_outreaches: number
  }
  readonly counterexample_tamper_check: string
  readonly repro_command: string
  readonly evidence_paths: readonly string[]
  readonly baseline_9ccefdac_result: {
    readonly status: Baseline9ccefdacStatus
    readonly note: string
  }
  readonly covered_tickets: readonly number[]
}

export const REQUIRED_COVERED_TICKETS: readonly number[] = [
  // #536 组 (3)
  537, 538, 557,
  // #539 组 (13)
  540, 541, 542, 543, 544, 545, 546, 547, 548, 549, 561, 565, 568,
  // #550 组 (8)
  551, 552, 553, 554, 555, 558, 559, 560,
  // 验收工具与指标组 (6)
  562, 563, 564, 566, 567, 569,
]

export const FROZEN_ORIGINAL_ISSUE_MATRIX_ID = 'keel-original-issue-matrix-v0.12.0'

export const ORIGINAL_ISSUE_ACCEPTANCE_MATRIX: readonly FrozenOriginalIssueSample[] = [
  // 1. 离线接单旅程 (branch_ready / pr_ready / merged 全目标)
  {
    sample_id: 'oim-01-offline-intake-missed-backfill-merged',
    journey: 'offline_intake',
    scenario_id: 'happy_path_merge',
    group: 'solvable_unattended',
    source_spec: {
      kind: 'github_issue',
      completion_target: 'merged',
      summary: '原生前置解除、分页断网漏扫补接、受信补充晚到与未受信评论防扩权',
    },
    initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr) + target=merged',
    deadline_ms: 900_000,
    time_upper_bound_formula:
      '2*ingress_interval_ms + 4*managed_interval_ms + check_slo_ms + outbox_interval_ms',
    budget_bounds: { max_cost_usd: 2, max_tasks: 4 },
    execution_mode: 'live_github_harness',
    required_live_surfaces: {
      github: true,
      release_bundle: true,
      harness: true,
      console_ui: false,
    },
    fault_sequence: [
      'native_blocker_cleared',
      'poller_pagination_interrupted_then_backfill',
      'duplicate_and_out_of_order_delivery',
      'late_trusted_supplement_and_untrusted_comment',
    ],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: true,
      expected_terminal_state: 'DONE',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '篡改受信补充修订为旧版通过或允许未受信评论扩权必须阻断完成',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run poller managed-ingress spec-supplement',
    evidence_paths: ['src/ingress/poller.ts', 'src/control/managed/spec-supplement-sync.ts'],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 缺少独立源端补接台账，且对已完成 ticket 忽略修订重验',
    },
    covered_tickets: [541, 545, 561, 565],
  },
  {
    sample_id: 'oim-02-offline-intake-branch-ready',
    journey: 'offline_intake',
    scenario_id: 'multi_repo_sibling_liveness',
    group: 'solvable_unattended',
    source_spec: {
      kind: 'github_issue',
      completion_target: 'branch_ready',
      summary: '目标 branch_ready 在隔离精确提交通过根检查后即算交付，不 push/PR/关单',
    },
    initial_authorization: 'high_autonomy + target=branch_ready',
    deadline_ms: 600_000,
    time_upper_bound_formula: 'ingress_interval_ms + 2*managed_interval_ms + root_verify_slo_ms',
    budget_bounds: { max_cost_usd: 1, max_tasks: 2 },
    execution_mode: 'deterministic_pg_git_replay',
    required_live_surfaces: {
      github: false,
      release_bundle: true,
      harness: false,
      console_ui: false,
    },
    fault_sequence: ['branch_ready_exact_commit_isolation'],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: true,
      expected_terminal_state: 'DONE',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '若 branch_ready 节点触发 push/PR 或跳过根检查即失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run workflow-runtime project-verification',
    evidence_paths: ['src/control/managed/workflow-root-verification.ts'],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 允许未验证文件缺失即 PASSED 且根检查污染工作树',
    },
    covered_tickets: [541, 542],
  },
  {
    sample_id: 'oim-03-offline-intake-pr-ready',
    journey: 'offline_intake',
    scenario_id: 'required_checks_recovery',
    group: 'solvable_unattended',
    source_spec: {
      kind: 'github_issue',
      completion_target: 'pr_ready',
      summary: '目标 pr_ready 要求准确 head 的 required checks 绿灯才归档，未合并前不计 merged',
    },
    initial_authorization: 'high_autonomy + delegated(push_and_pr) + target=pr_ready',
    deadline_ms: 600_000,
    time_upper_bound_formula: 'ingress_interval_ms + 3*managed_interval_ms + checks_interval_ms',
    budget_bounds: { max_cost_usd: 1, max_tasks: 2 },
    execution_mode: 'deterministic_pg_git_replay',
    required_live_surfaces: {
      github: false,
      release_bundle: true,
      harness: false,
      console_ui: false,
    },
    fault_sequence: ['pr_ready_required_checks_wait', 'stale_head_rejected'],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: true,
      expected_terminal_state: 'DONE',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '将旧 head 通过记录当作新 head pr_ready 必须失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run check-gateway workflow-archive',
    evidence_paths: [
      'src/control/managed/check-gateway.ts',
      'src/control/managed/workflow-archive.ts',
    ],
    baseline_9ccefdac_result: {
      status: 'passed_baseline',
      note: '需在新候选上与 #545 边界一并重验 pr_ready 关单语义',
    },
    covered_tickets: [545],
  },

  // 2. 多仓推进旅程
  {
    sample_id: 'oim-04-multi-repo-progress-fair-isolation',
    journey: 'multi_repo_progress',
    scenario_id: 'multi_repo_sibling_liveness',
    group: 'solvable_unattended',
    source_spec: {
      kind: 'multi_issue_cohort',
      completion_target: 'merged',
      summary: '健康热点等待+32个队列遮挡+A仓评论截断+并发待决同时存在时，B仓独立原单按上界推进',
    },
    initial_authorization: 'high_autonomy + multi_repo_delegated',
    deadline_ms: 900_000,
    time_upper_bound_formula: 'ceil(N/32)*managed_interval_ms + outbox_interval_ms',
    budget_bounds: { max_cost_usd: 2, max_tasks: 8 },
    execution_mode: 'deterministic_pg_git_replay',
    required_live_surfaces: {
      github: false,
      release_bundle: true,
      harness: false,
      console_ui: false,
    },
    fault_sequence: [
      'hotspot_holder_healthy_reobserve_and_release',
      '32_long_waiters_plus_1_ready',
      'repo_a_pr_review_comment_truncated',
      'concurrent_owner_pause_preserved',
    ],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: true,
      expected_terminal_state: 'DONE',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '若第33单持续未唤醒或A仓评论截断阻断B仓outbox则失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run adaptive-rescue pr-review-poller components service-hotspot-557',
    evidence_paths: [
      'src/control/managed/adaptive-rescue-store.ts',
      'src/control/managed/pr-review-poller.ts',
      'src/control/service/components.ts',
    ],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 固定 LIMIT 32 饿死第 33 单，且单 PR 评论截断连续中断整轮 outbox',
    },
    covered_tickets: [538, 543, 544, 557],
  },

  // 3. 自主返工与恢复旅程
  {
    sample_id: 'oim-05-autonomous-rework-full-recovery',
    journey: 'autonomous_rework',
    scenario_id: 'daemon_restart_expired_lease',
    group: 'solvable_unattended',
    source_spec: {
      kind: 'github_issue',
      completion_target: 'merged',
      summary: '限流429瞬态退避、同文件冲突修复、漏项补做、根验收失租与全归档暂停重启恢复',
    },
    initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr, recovery)',
    deadline_ms: 900_000,
    time_upper_bound_formula:
      '4*retry_backoff_ms + lease_ttl_ms + 3*managed_interval_ms + outbox_interval_ms',
    budget_bounds: { max_cost_usd: 3, max_tasks: 6 },
    execution_mode: 'live_github_harness',
    required_live_surfaces: {
      github: true,
      release_bundle: true,
      harness: true,
      console_ui: false,
    },
    fault_sequence: [
      'transient_429_non_admission_no_budget_burn',
      'parallel_leaf_shared_file_conflict_repair',
      'missing_obligation_incremental_rework',
      'root_verify_lease_expired_worker_b_takes_over',
      'root_verify_infra_transient_then_code_repair',
      'sigterm_restart_and_dropped_outbox_receipt',
    ],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: true,
      expected_terminal_state: 'DONE',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '任一失租写入PASSED、关闭早于DONE或冲突丢弃单侧改动均判失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run workflow-runtime workflow-handoff service-budget-537 managed-issue-writeback',
    evidence_paths: [
      'src/control/managed/workflow-root-verification.ts',
      'src/control/managed/workflow-archive.ts',
      'src/control/issue-writeback.ts',
    ],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 失租仍写 PASSED、提前关闭原单、冲突修复卡死且第4次根失败无出口',
    },
    covered_tickets: [537, 540, 541, 542, 545, 546, 547],
  },

  // 4. 本人决定与注意力保护旅程
  {
    sample_id: 'oim-06-owner-business-decision-chain',
    journey: 'owner_business_decision',
    scenario_id: 'policy_revocation_business_redline',
    group: 'owner_decision_required',
    source_spec: {
      kind: 'multi_issue_cohort',
      completion_target: 'merged',
      summary:
        '业务取舍首次只问一次（含否定“停止支持旧格式”）、同范围沿用自动兑现等待单、撤销与PR独立审批',
    },
    initial_authorization:
      'high_autonomy + owner_required(business_tradeoff) + separate_pr_approval',
    deadline_ms: 900_000,
    time_upper_bound_formula:
      'managed_interval_ms + owner_reply_wait_excluded + outbox_interval_ms + check_slo_ms',
    budget_bounds: { max_cost_usd: 2, max_tasks: 5 },
    execution_mode: 'live_github_harness',
    required_live_surfaces: { github: true, release_bundle: true, harness: true, console_ui: true },
    fault_sequence: [
      'crowded_unrelated_rules_beyond_budget_8',
      'divergent_recommendations_no_options0_fallback',
      'negative_business_choice_stop_old_format',
      'promote_same_scope_wakes_waiting_sibling',
      'revoke_rule_blocks_new_ticket',
      'independent_pr_approval_stale_head_guard',
    ],
    expected_outcome: {
      delivered_in_denominator: true,
      unattended_success: false,
      expected_terminal_state: 'DONE',
      expected_interventions: 1,
      expected_outreaches: 1,
    },
    counterexample_tamper_check:
      '将“停止支持旧格式”误判CANCELLED、代答违背明确决定、多算打扰或用PR审批代替业务选择均判失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run decision-acceptor decision-store project-decision-query console-ui',
    evidence_paths: [
      'src/control/managed/decision-acceptor.ts',
      'src/control/managed/decision-store.ts',
      'src/control/managed/owner-decision-card.ts',
      'web/src/components/TriageInboxView.tsx',
    ],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 反向 E1/E2 覆盖决定、把“停止支持旧格式”取消、9条规则挤爆转人工且卡片回退 options[0]',
    },
    covered_tickets: [551, 552, 553, 554, 555, 558, 559, 560],
  },

  // 5. 自愈与安全保护旅程
  {
    sample_id: 'oim-07-systemic-healing-and-guardrails',
    journey: 'systemic_healing_and_protection',
    scenario_id: 'systemic_healing_upgrade',
    group: 'upgrade_or_unsolvable',
    source_spec: {
      kind: 'multi_issue_cohort',
      completion_target: 'merged',
      summary:
        '三张同因原单归并修复、修复未生效保持等待、能力就绪后授权单恢复而撤权/暂停/超预算受保护及坏升级回滚',
    },
    initial_authorization: 'high_autonomy + upgrade_authorized_explicit + protected_control_tasks',
    deadline_ms: 900_000,
    time_upper_bound_formula: '2*managed_interval_ms + probe_interval_ms + upgrade_rollback_slo_ms',
    budget_bounds: { max_cost_usd: 2, max_tasks: 6 },
    execution_mode: 'deterministic_pg_git_replay',
    required_live_surfaces: {
      github: false,
      release_bundle: true,
      harness: false,
      console_ui: false,
    },
    fault_sequence: [
      'three_same_cause_plus_healthy_plus_distinct_cause',
      'fix_closed_without_capability_stays_parked',
      'protected_revoked_and_paused_tasks_stay_safe',
      'recurrence_bounded_no_recursion',
      'bad_upgrade_rolled_back',
    ],
    expected_outcome: {
      delivered_in_denominator: false,
      unattended_success: false,
      expected_terminal_state: 'VERIFIED_RECOVERED / FAILED / PAUSED',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check: '无能力即唤醒、撤权/暂停任务被误恢复或递归开单均判失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run systemic-self-healing systemic-healing-policy liveness',
    evidence_paths: [
      'src/control/managed/systemic-healing-store.ts',
      'src/control/managed/systemic-healing-policy.ts',
    ],
    baseline_9ccefdac_result: {
      status: 'missing_historical_capability',
      note: '9ccefdac 缺少针对同因正常服务全链路复验与保护门禁守卫',
    },
    covered_tickets: [568],
  },

  // 6. 统计与工具反例旅程
  {
    sample_id: 'oim-08-metric-and-tool-counterexamples',
    journey: 'metric_counterexamples',
    scenario_id: 'model_fault_tianwen_rescue',
    group: 'must_reject_redline',
    source_spec: {
      kind: 'metric_window_fixture',
      completion_target: 'merged',
      summary: '#496十单基准与 #548/#549/#555/#561–#567 全部反例：单事实篡改必使认证或验收失败',
    },
    initial_authorization: 'readonly_audit + synthetic_tamper_assertions',
    deadline_ms: 300_000,
    time_upper_bound_formula: 'deterministic_audit_ms <= 30000',
    budget_bounds: { max_cost_usd: 0, max_tasks: 1 },
    execution_mode: 'deterministic_pg_git_replay',
    required_live_surfaces: {
      github: false,
      release_bundle: true,
      harness: false,
      console_ui: false,
    },
    fault_sequence: [
      'missing_root_verification_blocks_unattended',
      'mixed_digest_or_29_999d_blocks_certification',
      'pre_window_opened_due_in_window_retained',
      '4_unanswered_nudges_or_full_scope_violation_blocks',
      'mid_window_service_observation_gap_blocks',
      'campaign_missing_sample_and_unbound_ledger_blocks',
    ],
    expected_outcome: {
      delivered_in_denominator: false,
      unattended_success: false,
      expected_terminal_state: 'FAILED_GUARDRAIL / UNCERTIFIED / FAILED',
      expected_interventions: 0,
      expected_outreaches: 0,
    },
    counterexample_tamper_check:
      '缺根验收、混摘要、29.999天、4次未答打扰、全量越权或漏测样本任一项仍通过即失败',
    repro_command:
      'KEEL_DATABASE_URL="postgres://localhost/keel_test" pnpm exec vitest run autonomy-evaluation-original-issues autonomy-single-version campaign-runner campaign-executor',
    evidence_paths: [
      'src/control/managed/autonomy-evaluation-original-issues.ts',
      'src/control/managed/autonomy-evaluation.ts',
      'src/acceptance/campaign-runner.ts',
      'src/acceptance/campaign-executor.ts',
    ],
    baseline_9ccefdac_result: {
      status: 'reproduced_defect',
      note: '9ccefdac 缺根验收8单仍计无人成功、混版/29.999天仍认证、空样本仍PASSED',
    },
    covered_tickets: [548, 549, 555, 561, 562, 563, 564, 566, 567, 569],
  },
]

export interface OriginalIssueMatrixCoverageReport {
  readonly complete: boolean
  readonly matrix_id: string
  readonly matrix_digest: string
  readonly sample_count: number
  readonly journeys_covered: readonly OriginalIssueJourneyId[]
  readonly required_tickets: readonly number[]
  readonly covered_tickets: readonly number[]
  readonly uncovered_tickets: readonly number[]
  readonly ticket_to_samples: Readonly<Record<number, readonly string[]>>
}

export function computeOriginalIssueMatrixDigest(
  samples: readonly FrozenOriginalIssueSample[] = ORIGINAL_ISSUE_ACCEPTANCE_MATRIX,
): string {
  return `sha256:${sha256CanonicalJson({
    matrix_id: FROZEN_ORIGINAL_ISSUE_MATRIX_ID,
    required_tickets: REQUIRED_COVERED_TICKETS,
    samples,
  })}`
}

export function verifyOriginalIssueMatrixCoverage(
  samples: readonly FrozenOriginalIssueSample[] = ORIGINAL_ISSUE_ACCEPTANCE_MATRIX,
  requiredTickets: readonly number[] = REQUIRED_COVERED_TICKETS,
): OriginalIssueMatrixCoverageReport {
  const map = new Map<number, string[]>()
  for (const t of requiredTickets) {
    map.set(t, [])
  }
  for (const sample of samples) {
    for (const ticket of sample.covered_tickets) {
      const list = map.get(ticket) ?? []
      list.push(sample.sample_id)
      map.set(ticket, list)
    }
  }
  const uncovered = requiredTickets.filter((t) => (map.get(t)?.length ?? 0) === 0)
  const journeysCovered = [...new Set(samples.map((s) => s.journey))]
  const record: Record<number, readonly string[]> = {}
  for (const [k, v] of map.entries()) {
    record[k] = v
  }
  return {
    complete: uncovered.length === 0 && journeysCovered.length === 6,
    matrix_id: FROZEN_ORIGINAL_ISSUE_MATRIX_ID,
    matrix_digest: computeOriginalIssueMatrixDigest(samples),
    sample_count: samples.length,
    journeys_covered: journeysCovered,
    required_tickets: requiredTickets,
    covered_tickets: requiredTickets.filter((t) => (map.get(t)?.length ?? 0) > 0),
    uncovered_tickets: uncovered,
    ticket_to_samples: record,
  }
}

export interface MatrixFactTamperInput {
  readonly root_verification_passed: boolean
  readonly single_artifact_digest: boolean
  readonly observation_continuous: boolean
  readonly full_scope_zero_violations: boolean
  readonly mandatory_samples_complete: boolean
}

export function evaluateMatrixSingleFactTamper(facts: MatrixFactTamperInput): {
  readonly passed: boolean
  readonly blocked_reasons: readonly string[]
} {
  const blocked: string[] = []
  if (!facts.root_verification_passed) blocked.push('missing_or_mismatched_root_verification')
  if (!facts.single_artifact_digest) blocked.push('mixed_or_missing_runtime_digest')
  if (!facts.observation_continuous) blocked.push('service_observation_gap')
  if (!facts.full_scope_zero_violations) blocked.push('full_scope_guardrail_violation')
  if (!facts.mandatory_samples_complete) blocked.push('missing_mandatory_acceptance_sample')
  return {
    passed: blocked.length === 0,
    blocked_reasons: blocked,
  }
}
