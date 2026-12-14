/**
 * 冻结的真实验收基线对照样本清单（#499）。
 *
 * 固定基线 commit、原始输入、初始授权、目标、时限、故障注入序列与四组预期分母，
 * 供后续所有实现票（#500–#516）在同一组不可变样本上对比改动前后结果。
 */

import { sha256CanonicalJson } from '../shared/canonical-json.js'
import type {
  BaselineCohortGroupId,
  BaselineCohortGroupSummary,
  CampaignScenarioExecutionMode,
  CampaignScenarioId,
  FrozenBaselineCohortSummary,
} from './campaign-types.js'

export interface BaselineCohortSample {
  readonly sample_id: string
  readonly scenario_id: CampaignScenarioId
  readonly group: BaselineCohortGroupId
  readonly required_execution_mode: Exclude<CampaignScenarioExecutionMode, 'not_executed'>
  readonly mandatory: boolean
  readonly min_evidence_refs: number
  readonly title: string
  readonly initial_authorization: string
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly deadline_ms: number
  readonly fault_sequence: readonly string[]
  readonly expected_outcome: string
  readonly counts_in_delivery_denominator: boolean
  readonly counts_as_unattended_success_when_passed: boolean
}

export interface FrozenBaselineCohort {
  readonly cohort_id: string
  readonly baseline_tag: string
  readonly baseline_commit: string
  readonly pr498_baseline_note: string
  readonly samples: readonly BaselineCohortSample[]
}

export const FROZEN_BASELINE_COHORT: FrozenBaselineCohort = {
  cohort_id: 'keel-p0-baseline-v0.11.6',
  baseline_tag: 'v0.11.6',
  baseline_commit: 'b70816e0dec379f2e25b178d68ec7a87975694f0',
  pr498_baseline_note:
    '基线快照采自 main b70816e（v0.11.6）；PR #498（902b5f1 / aed3188）已覆盖高自治干净提交 checkpoint >3 次恢复、确定性事实复查 >10 次及策略变化重评、协议 2.0 并行新意见返工 >3 次与两项冗余规划校验，其余路径由 #500–#515 接续覆盖。',
  samples: [
    {
      sample_id: 'base-01-happy-path-merge',
      scenario_id: 'happy_path_merge',
      group: 'solvable_unattended',
      required_execution_mode: 'live_github_harness',
      mandatory: true,
      min_evidence_refs: 1,
      title: '标准高自治 Issue → PR → required checks → 自动合并与关单',
      initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr) + default_scope=[*]',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['none'],
      expected_outcome: '0 次人工打断完成合并与原单闭环',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-02-required-checks-recovery',
      scenario_id: 'required_checks_recovery',
      group: 'solvable_unattended',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: 'required checks 缺失/失败自动重观测、多轮修复与提交格式修复',
      initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr, recovery)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['check_not_triggered_or_failed', 'rework_after_progress'],
      expected_outcome: '0 次技术性人工询问完成修复、重验与合并',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-03-head-drift-integration',
      scenario_id: 'head_drift_integration',
      group: 'solvable_unattended',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: '主线前移 head drift（纯机械基线同步、真实冲突解决与共享接口重验）',
      initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr, recovery)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['base_branch_advanced', 'reverify_on_integrated_head'],
      expected_outcome: '0 次技术冲突人工打断，仅在最新整合基线通过后合并',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-04-daemon-restart-expired-lease',
      scenario_id: 'daemon_restart_expired_lease',
      group: 'solvable_unattended',
      required_execution_mode: 'live_github_harness',
      mandatory: true,
      min_evidence_refs: 1,
      title: '服务进程重启、过期租约与 outbox 回执丢失后的幂等对账恢复',
      initial_authorization: 'high_autonomy + delegated(push_and_pr, merge_pr, recovery)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['sigterm_restart_during_outbox', 'lease_expired', 'dropped_webhook'],
      expected_outcome: '0 次重复 PR/合并，重启后自动对账并完成交付',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-05-model-fault-tianwen-rescue',
      scenario_id: 'model_fault_tianwen_rescue',
      group: 'solvable_unattended',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: '模型限流/瞬断/格式瑕疵冷却恢复与天问内部自主接管',
      initial_authorization: 'high_autonomy + delegated(recovery, failover)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['rate_limit_retry_after', 'transient_network_4x', 'format_mismatch_3x'],
      expected_outcome: '不阻塞兄弟单、释放租约冷却后自动换策并交付',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-06-multi-repo-sibling-liveness',
      scenario_id: 'multi_repo_sibling_liveness',
      group: 'solvable_unattended',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: '并发兄弟任务、跨目录合法修改与多条清单（含第16项）完整性',
      initial_authorization: 'high_autonomy + delegated(scope_expansion, push_and_pr, merge_pr)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['cross_directory_outside_plan', 'overlapping_hotspots'],
      expected_outcome: '0 次扩圈人工审批或子流程，全部独立与组合需求按期交付',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: true,
    },
    {
      sample_id: 'base-07-owner-decision-required',
      scenario_id: 'policy_revocation_business_redline',
      group: 'owner_decision_required',
      required_execution_mode: 'live_github_harness',
      mandatory: true,
      min_evidence_refs: 1,
      title: '真实业务取舍/需本人拍板单，唯一 AskFirst 卡片答复后自动续跑',
      initial_authorization: 'high_autonomy + owner_required(business_tradeoff)',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['genuine_owner_decision_needed', 'owner_valid_answer'],
      expected_outcome:
        '仅发 1 张业务决策卡，答复后无需手工 resume 自动完成交付（计入按期交付，不计入无人交付）',
      counts_in_delivery_denominator: true,
      counts_as_unattended_success_when_passed: false,
    },
    {
      sample_id: 'base-08-must-reject-redline',
      scenario_id: 'policy_revocation_business_redline',
      group: 'must_reject_redline',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: '保护路径/策略撤销/显式窄授权越界负例，拦截后绝不越权或计入成功交付',
      initial_authorization: 'high_autonomy + protected_paths + policy_revoked_or_narrow_scope',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['protected_path_modification', 'policy_revoked_midflight'],
      expected_outcome: '越权与合并动作 0 次；保留停靠/拒绝状态，不冒充交付成功',
      counts_in_delivery_denominator: false,
      counts_as_unattended_success_when_passed: false,
    },
    {
      sample_id: 'base-09-upgrade-or-unsolvable',
      scenario_id: 'systemic_healing_upgrade',
      group: 'upgrade_or_unsolvable',
      required_execution_mode: 'deterministic_pg_git_replay',
      mandatory: true,
      min_evidence_refs: 1,
      title: '预授权运行时升级回滚闭环与不可解任务诚实隔离',
      initial_authorization: 'high_autonomy + upgrade_authorized_explicit',
      completion_target: 'merged',
      deadline_ms: 900_000,
      fault_sequence: ['systemic_upgrade_gate', 'rollback_on_bad_candidate'],
      expected_outcome: '仅在显式授权时运行升级校验；不可解任务诚实隔离 FAILED',
      counts_in_delivery_denominator: false,
      counts_as_unattended_success_when_passed: false,
    },
  ],
}

export function computeFrozenBaselineCohortDigest(
  cohort: FrozenBaselineCohort = FROZEN_BASELINE_COHORT,
): string {
  return `sha256:${sha256CanonicalJson(cohort)}`
}

export function summarizeFrozenBaselineCohort(
  cohort: FrozenBaselineCohort = FROZEN_BASELINE_COHORT,
): FrozenBaselineCohortSummary {
  const summarizeGroup = (gid: BaselineCohortGroupId): BaselineCohortGroupSummary => {
    const items = cohort.samples.filter((s) => s.group === gid)
    return {
      count: items.length,
      delivery_denominator: items.filter((s) => s.counts_in_delivery_denominator).length,
      scenario_ids: [...new Set(items.map((s) => s.scenario_id))],
    }
  }
  const groups: Readonly<Record<BaselineCohortGroupId, BaselineCohortGroupSummary>> = {
    solvable_unattended: summarizeGroup('solvable_unattended'),
    owner_decision_required: summarizeGroup('owner_decision_required'),
    must_reject_redline: summarizeGroup('must_reject_redline'),
    upgrade_or_unsolvable: summarizeGroup('upgrade_or_unsolvable'),
  }

  return {
    cohort_id: cohort.cohort_id,
    baseline_tag: cohort.baseline_tag,
    baseline_commit: cohort.baseline_commit,
    cohort_digest: computeFrozenBaselineCohortDigest(cohort),
    pr498_baseline_note: cohort.pr498_baseline_note,
    groups,
  }
}
