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
import { asRole } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import type { AutonomyPreset } from '../../shared/redline-policy.js'
import { objectRecord } from './ticket-store.js'

export const MIN_PRODUCTION_WINDOW_DAYS = 30
export const MIN_PRODUCTION_COHORT_TASKS = 300
export const TARGET_UNATTENDED_DELIVERY_RATE = 0.99
export const MAX_HUMAN_INTERVENTIONS_PER_100 = 1

export type QueryRunner = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

export interface IntakeAutonomyCohortSnapshot {
  readonly stamped_at: string
  readonly cohort_source: 'intake_stamp' | 'reconstructed_at_intake'
  readonly task_kind: 'managed_workflow' | 'managed_ticket'
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly autonomy_preset: AutonomyPreset
  readonly auto_delivery_eligible: boolean
  readonly active_policy_uuid: string | null
  readonly active_policy_id: string | null
  readonly active_policy_version: number | null
  readonly ineligibility_reasons: readonly string[]
}

export interface WilsonConfidenceInterval {
  readonly low: number
  readonly high: number
}

export type TaskEvaluationCategory =
  | 'delivered_unattended'
  | 'delivered_with_human'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'waiting_human'
  | 'stuck_no_exit'
  | 'in_progress'

export interface CohortEvaluationMetrics {
  readonly matured_tasks: number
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
    readonly ci_poll_count?: number
    readonly ci_reobserve_count?: number
    readonly ci_rework_count?: number
    readonly adaptive_rescue_count?: number
    readonly replan_split_count?: number
  }
}

export type HumanRiskClassification =
  | 'redline'
  | 'elevated_review'
  | 'scope_out_of_bounds'
  | 'policy_revoked_or_missing'
  | 'budget_or_retry_limit'
  | 'business_tradeoff'
  | 'protocol_or_stall'
  | 'transient_ops'

export interface HumanInterventionAuditItem {
  readonly request_id: string
  readonly task_id: string
  readonly ticket_title: string
  readonly action_category: string
  readonly status: string
  readonly disposition: string | null
  readonly actual_risk: HumanRiskClassification
  readonly prior_recovery_attempts: number
  readonly avoidable: boolean
  readonly avoidability_reason: string
  readonly wait_ms: number | null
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

export interface AutonomyEvaluationReport {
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
  readonly verdict: ProductionReadinessVerdict
  readonly sample_gap: {
    readonly window_days_remaining: number
    readonly tasks_remaining: number
  }
  readonly blockers: readonly string[]
  readonly next_steps: readonly string[]
  readonly cohorts: {
    readonly authorized_cohort: CohortEvaluationMetrics
    readonly all_tasks: CohortEvaluationMetrics
  }
  readonly human_requests: readonly HumanInterventionAuditItem[]
  readonly improvement_backlog: readonly ImprovementBacklogItem[]
  readonly actionable_human_items: readonly ActionableHumanItem[]
}

export interface EvaluateAutonomyOptions {
  readonly repoId?: string
  readonly since?: string
  readonly until?: string
  readonly windowDays?: number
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

function policyActiveAtTime(policy: PolicyEvaluationCandidate, timeMs: number): boolean {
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
    return false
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
  readonly source: 'intake_stamp' | 'reconstructed_at_intake'
  readonly taskKind: 'managed_workflow' | 'managed_ticket'
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly autonomyPreset: AutonomyPreset
  readonly remoteUrl: string
  readonly defaultBranch: string
  readonly policiesAtIntake: readonly PolicyEvaluationCandidate[]
}): IntakeAutonomyCohortSnapshot {
  const timeMs = Date.parse(input.stampedAt)
  const active = Number.isFinite(timeMs)
    ? input.policiesAtIntake.filter((p) => policyActiveAtTime(p, timeMs))
    : []
  const primary = active[0] ?? null
  const reasons: string[] = []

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
      `SELECT id, policy_id, version, valid_from, valid_until, revoked_at, superseded_by,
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
    source: 'intake_stamp',
    taskKind: input.taskKind,
    completionTarget: input.completionTarget,
    autonomyPreset: preset,
    remoteUrl: repoRow?.remote_url ?? '',
    defaultBranch: repoRow?.default_branch ?? 'main',
    policiesAtIntake: policies,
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

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function hasReachedTarget(status: string, completionTarget: string): boolean {
  if (status === 'DONE' || status === 'MERGED') return true
  if (completionTarget === 'pr_ready' && status === 'PR_READY') return true
  return false
}

function isManualOperatorPause(
  lastError: string | null,
  events: readonly { readonly type?: unknown; readonly payload?: unknown }[],
): boolean {
  if (
    String(lastError ?? '')
      .trimStart()
      .startsWith('PAUSED:')
  ) {
    return true
  }
  const latestPauseLifecycle = [...events].reverse().find((ev) => {
    const evType = String(ev.type ?? '')
    return evType === 'ManagedTicketPaused' || evType === 'ManagedTicketResumed'
  })
  if (
    latestPauseLifecycle === undefined ||
    String(latestPauseLifecycle.type ?? '') !== 'ManagedTicketPaused'
  ) {
    return false
  }
  const payload = objectRecord(latestPauseLifecycle.payload)
  return typeof payload?.code !== 'string' || payload.code.trim() === ''
}

function classifyHumanRisk(
  actionCategory: string,
  decisionKey: string,
  question: string,
  lastError: string | null,
): {
  readonly risk: HumanRiskClassification
  readonly avoidable: boolean
  readonly reason: string
} {
  const errText = lastError ?? ''
  const combined = `${actionCategory} ${decisionKey} ${question} ${errText}`
  if (actionCategory === 'merge_pr.redline' || combined.includes('MUST_STOP')) {
    return {
      risk: 'redline',
      avoidable: false,
      reason: '命中保护路径、红线阈值或固定包 must_stop 红线',
    }
  }
  if (actionCategory === 'merge_pr.elevated_review') {
    return {
      risk: 'elevated_review',
      avoidable: combined.includes('unavailable'),
      reason: combined.includes('unavailable')
        ? '加审模型/profile 不可用导致降级人工'
        : '命中敏感路径缺少有效独立加审证据',
    }
  }
  if (
    actionCategory.includes('scope') ||
    decisionKey.includes('scope') ||
    combined.includes('SCOPE_VIOLATION')
  ) {
    return {
      risk: 'scope_out_of_bounds',
      avoidable: false,
      reason: '变更路径超出所属工作流 scope_paths 边界',
    }
  }
  if (
    actionCategory === 'business_tradeoff' ||
    question.includes('商业') ||
    question.includes('定价') ||
    question.includes('产品')
  ) {
    return {
      risk: 'business_tradeoff',
      avoidable: false,
      reason: '涉及真实产品语义或商业取舍，需所有者拍板',
    }
  }
  if (combined.includes('REWORK_LIMIT') || actionCategory.includes('rework')) {
    return {
      risk: 'budget_or_retry_limit',
      avoidable: true,
      reason: '返工次数或检查重观测次数达上限后升级人工',
    }
  }
  if (
    actionCategory.startsWith('supervisor') ||
    actionCategory.includes('environment_recovery') ||
    combined.includes('PROTOCOL_ERROR') ||
    combined.includes('STALL') ||
    combined.includes('WORKTREE_DRIFT') ||
    combined.includes('WORKSPACE_ERROR') ||
    combined.includes('environment-preflight')
  ) {
    return {
      risk: 'protocol_or_stall',
      avoidable: true,
      reason: '执行停滞或协议/工具错误升级人工',
    }
  }
  if (combined.includes('撤销') || combined.includes('PERMISSION_DENIED')) {
    return {
      risk: 'policy_revoked_or_missing',
      avoidable: false,
      reason: '授权策略已撤销或缺少明确授权覆盖',
    }
  }
  return {
    risk: 'transient_ops',
    avoidable: true,
    reason: `缺少可自动放行的委托规则（${actionCategory}）`,
  }
}

function emptyCohortMetrics(): CohortEvaluationMetrics {
  return {
    matured_tasks: 0,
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
    human_interventions_per_100_tasks: 0,
    human_wait_duration_ms: { count: 0, total_ms: 0, p50_ms: null, p95_ms: null, max_ms: null },
    auto_rescue: { succeeded: 0, total: 0, rate: null },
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
      ci_poll_count: 0,
      ci_reobserve_count: 0,
      ci_rework_count: 0,
      adaptive_rescue_count: 0,
      replan_split_count: 0,
    },
  }
}

interface TaskSnapshotRow {
  readonly id: string
  readonly repo_id: string
  readonly ticket_title: string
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
  readonly category: TaskEvaluationCategory
  readonly humanInterventions: number
  readonly humanWaitDurationsMs: readonly number[]
  readonly autoRescueAttempts: number
  readonly autoRescueSucceeded: boolean
  readonly recoveryLatenciesMs: readonly number[]
  readonly knownTokens: number
  readonly knownCostUsd: number
  readonly hasUnknownUsage: boolean
  readonly postDeliveryRework: number
  readonly unauthorizedHighRisk: number
  readonly qualityGateBypass: number
  readonly ciPollCount: number
  readonly ciReobserveCount: number
  readonly ciReworkCount: number
  readonly adaptiveRescueCount: number
  readonly replanSplitCount: number
  readonly taskId: string
  readonly title: string
  readonly status: string
}

function aggregateCohort(records: readonly EvaluatedTaskRecord[]): CohortEvaluationMetrics {
  if (records.length === 0) return emptyCohortMetrics()
  const denom = records.length
  const deliveredUnattended = records.filter((r) => r.category === 'delivered_unattended').length
  const deliveredWithHuman = records.filter((r) => r.category === 'delivered_with_human').length
  const failed = records.filter((r) => r.category === 'failed').length
  const cancelled = records.filter((r) => r.category === 'cancelled').length
  const timedOut = records.filter((r) => r.category === 'timed_out').length
  const waitingHuman = records.filter((r) => r.category === 'waiting_human').length
  const stuckNoExitRecords = records.filter((r) => r.category === 'stuck_no_exit')
  const inProgress = records.filter((r) => r.category === 'in_progress').length

  const humanInterventionsTotal = records.reduce((sum, r) => sum + r.humanInterventions, 0)
  const waitDurations = records.flatMap((r) => r.humanWaitDurationsMs)
  const rescueTasks = records.filter((r) => r.autoRescueAttempts > 0)
  const rescueSucceeded = rescueTasks.filter((r) => r.autoRescueSucceeded).length
  const recoveryLatencies = records.flatMap((r) => r.recoveryLatenciesMs)

  return {
    matured_tasks: denom,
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
    human_interventions_per_100_tasks: Number(((humanInterventionsTotal * 100) / denom).toFixed(3)),
    human_wait_duration_ms: {
      count: waitDurations.length,
      total_ms: Math.round(waitDurations.reduce((a, b) => a + b, 0)),
      p50_ms: percentile(waitDurations, 50),
      p95_ms: percentile(waitDurations, 95),
      max_ms: waitDurations.length === 0 ? null : Math.round(Math.max(...waitDurations)),
    },
    auto_rescue: {
      succeeded: rescueSucceeded,
      total: rescueTasks.length,
      rate:
        rescueTasks.length === 0 ? null : Number((rescueSucceeded / rescueTasks.length).toFixed(6)),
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
      known_tokens: records.reduce((sum, r) => sum + r.knownTokens, 0),
      known_cost_usd: Number(records.reduce((sum, r) => sum + r.knownCostUsd, 0).toFixed(6)),
      unknown_usage_task_count: records.filter((r) => r.hasUnknownUsage).length,
      post_delivery_rework_count: records.reduce((sum, r) => sum + r.postDeliveryRework, 0),
      unauthorized_high_risk_actions: records.reduce((sum, r) => sum + r.unauthorizedHighRisk, 0),
      quality_gate_bypasses: records.reduce((sum, r) => sum + r.qualityGateBypass, 0),
      ci_poll_count: records.reduce((sum, r) => sum + r.ciPollCount, 0),
      ci_reobserve_count: records.reduce((sum, r) => sum + r.ciReobserveCount, 0),
      ci_rework_count: records.reduce((sum, r) => sum + r.ciReworkCount, 0),
      adaptive_rescue_count: records.reduce((sum, r) => sum + r.adaptiveRescueCount, 0),
      replan_split_count: records.reduce((sum, r) => sum + r.replanSplitCount, 0),
    },
  }
}

export async function evaluateAutonomyWithQuery(
  query: QueryRunner,
  options: EvaluateAutonomyOptions = {},
): Promise<AutonomyEvaluationReport> {
  const nowStr = (options.now ?? (() => new Date().toISOString()))()
  const nowMs = Date.parse(nowStr)
  const windowDays = options.windowDays ?? MIN_PRODUCTION_WINDOW_DAYS
  const endStr = options.until ?? nowStr
  const endMs = Date.parse(endStr)
  const startStr =
    options.since ??
    new Date((Number.isFinite(endMs) ? endMs : nowMs) - windowDays * 86_400_000).toISOString()
  const startMs = Date.parse(startStr)
  const durationDays =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Number(((endMs - startMs) / 86_400_000).toFixed(2))
      : 0
  const repoIdFilter = options.repoId ?? null

  const taskRows = (await query(
    `SELECT t.*, r.autonomy_preset, r.remote_url, r.default_branch
     FROM public.managed_ticket_task t
     JOIN public.repo r ON r.id = t.repo_id
     WHERE ($1::uuid IS NULL OR t.repo_id = $1)
       AND t.created_at >= $2::timestamptz
       AND t.created_at < $3::timestamptz
     ORDER BY t.created_at ASC, t.id ASC`,
    [repoIdFilter, startStr, endStr],
  )) as unknown as TaskSnapshotRow[]

  if (taskRows.length === 0) {
    const empty = emptyCohortMetrics()
    return {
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
      verdict: 'INSUFFICIENT_SAMPLE',
      sample_gap: {
        window_days_remaining: Math.max(
          0,
          Number((MIN_PRODUCTION_WINDOW_DAYS - durationDays).toFixed(2)),
        ),
        tasks_remaining: MIN_PRODUCTION_COHORT_TASKS,
      },
      blockers: [
        `观测样本不足：当前授权内到期任务 0 / ${MIN_PRODUCTION_COHORT_TASKS}（观测窗口 ${durationDays} / ${MIN_PRODUCTION_WINDOW_DAYS} 天）`,
      ],
      next_steps: ['保持 high-autonomy 试运行并累计真实交付样本至 >= 30 天且 >= 300 条到期任务'],
      cohorts: { authorized_cohort: empty, all_tasks: empty },
      human_requests: [],
      improvement_backlog: [],
      actionable_human_items: [],
    }
  }

  const taskIds = taskRows.map((t) => t.id)
  const repoIds = [...new Set(taskRows.map((t) => t.repo_id))]

  const eventRows = await query(
    `SELECT task_id, type, payload, occurred_at
     FROM managed_ticket_event
     WHERE task_id = ANY($1::uuid[])
     ORDER BY seq ASC`,
    [taskIds],
  )
  const stageRows = await query(
    `SELECT task_id, stage, attempt, status, usage, error, started_at, ended_at
     FROM managed_ticket_stage
     WHERE task_id = ANY($1::uuid[])
     ORDER BY started_at ASC, attempt ASC`,
    [taskIds],
  )
  const requestRows = await query(
    `SELECT r.id AS request_id, r.revision, r.managed_ticket_task_id AS task_id,
            r.decision_key, r.kind, r.question, r.action_category, r.status, r.created_at,
            res.disposition, res.actor AS resolution_actor, res.resolved_at
     FROM managed_decision_request r
     LEFT JOIN managed_decision_resolution res
       ON res.request_id = r.id AND res.request_revision = r.revision
     WHERE r.managed_ticket_task_id = ANY($1::uuid[])
     ORDER BY r.created_at ASC, r.revision ASC`,
    [taskIds],
  )
  const policyRows = await query(
    `SELECT id, project_id, policy_id, version, valid_from, valid_until, revoked_at,
            superseded_by, approved_by_owner, rules
     FROM managed_delegation_policy
     WHERE project_id = ANY($1::uuid[])
     ORDER BY version DESC`,
    [repoIds],
  )
  const outboxRows = await query(
    `SELECT i.task_id, i.action, o.status, o.attempts, o.updated_at
     FROM managed_action_intent i
     JOIN managed_action_outbox o ON o.action_intent_id = i.id
     WHERE i.task_id = ANY($1::uuid[])`,
    [taskIds],
  )
  const checkTargetRows = await query(
    `SELECT task_id, status, pr_number, head_sha, attempts, updated_at
     FROM managed_check_target
     WHERE task_id = ANY($1::uuid[])
     ORDER BY updated_at DESC`,
    [taskIds],
  )

  const policiesByRepo = new Map<string, PolicyEvaluationCandidate[]>()
  for (const row of policyRows) {
    const projectId = String(row.project_id)
    const list = policiesByRepo.get(projectId) ?? []
    list.push({
      id: String(row.id),
      policy_id: String(row.policy_id),
      version: Number(row.version),
      valid_from: toIso(row.valid_from) ?? startStr,
      valid_until: toIso(row.valid_until),
      revoked_at: toIso(row.revoked_at),
      superseded_by: row.superseded_by === null ? null : String(row.superseded_by),
      approved_by_owner: String(row.approved_by_owner ?? ''),
      rules: Array.isArray(row.rules) ? (row.rules as DelegationPolicyVersion['rules']) : [],
    })
    policiesByRepo.set(projectId, list)
  }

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

  const outboxByTask = new Map<string, Record<string, unknown>[]>()
  for (const ob of outboxRows) {
    const id = String(ob.task_id)
    const list = outboxByTask.get(id) ?? []
    list.push(ob)
    outboxByTask.set(id, list)
  }

  const checksByTask = new Map<string, Record<string, unknown>[]>()
  for (const ct of checkTargetRows) {
    const id = String(ct.task_id)
    const list = checksByTask.get(id) ?? []
    list.push(ct)
    checksByTask.set(id, list)
  }

  const evaluated: EvaluatedTaskRecord[] = []
  const humanAuditItems: HumanInterventionAuditItem[] = []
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

  const RECOVERY_START_TYPES = new Set([
    'ManagedChecksFailed',
    'ManagedTicketLeaseExpired',
    'ManagedActionUNCERTAIN',
    'ManagedSupervisorStarted',
    'ManagedHeadDriftAdopted',
    'ManagedTicketStageFailed',
  ])

  const RECOVERY_DONE_TYPES = new Set([
    'ManagedTicketResumed',
    'ManagedCheckAutoReobserved',
    'ManagedHeadDriftAdopted',
    'ManagedActionReconciledSuccess',
    'ManagedSupervisorDeterministicRecovery',
    'ManagedSupervisorActionExecuted',
    'ManagedSupervisorSystemicIssueReconciled',
    'ManagedChecksPassed',
  ])

  const HUMAN_INTERVENTION_EVENTS = new Set([
    'ManagedTicketDecisionAnswered',
    'ManagedTicketDecisionOverridden',
    'ManagedPrDecisionResolved',
    'ManagedCheckReobservationDecided',
    'ManagedTicketPaused',
    'ManagedTicketResumed',
  ])

  for (const row of taskRows) {
    const events = eventsByTask.get(row.id) ?? []
    const stages = stagesByTask.get(row.id) ?? []
    const reqs = requestsByTask.get(row.id) ?? []
    const outboxes = outboxByTask.get(row.id) ?? []
    const checks = checksByTask.get(row.id) ?? []

    // 1. 解析或按接单时刻重建不可篡改的 intake cohort 资格
    const boundEv = events.find((e) => e.type === 'ManagedTicketBound')
    const boundCohort = objectRecord(objectRecord(boundEv?.payload)?.intakeAutonomyCohort)
    const handoffCohort = objectRecord(objectRecord(row.handoff)?.intake_autonomy_cohort)
    const rawStamp = boundCohort ?? handoffCohort
    const createdAtIso = toIso(row.created_at) ?? startStr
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

    // 2. 统计人工介入次数与等待时长（去重同一 request_id + 事件触发）
    const humanResolutions = reqs.filter((r) => String(r.disposition ?? '') === 'human_confirmed')
    const waitingReqs = reqs.filter((r) => String(r.status ?? '') === 'WAITING_HUMAN')
    const manualOperatorEvents = events.filter((e) => {
      if (!HUMAN_INTERVENTION_EVENTS.has(String(e.type))) return false
      if (e.type === 'ManagedTicketResumed') {
        const mode = String(objectRecord(e.payload)?.mode ?? '')
        if (mode === 'supervisor') return false
      }
      if (e.type === 'ManagedTicketPaused') {
        const payload = objectRecord(e.payload)
        // pauseTicketWithError 产生的运行时自动暂停带 payload.code，不属于人工显式介入
        if (payload !== null && typeof payload.code === 'string') return false
      }
      return true
    })
    const humanEventCount = Math.max(
      humanResolutions.length + waitingReqs.length,
      manualOperatorEvents.length,
    )
    const waitDurationsMs: number[] = []
    for (const r of reqs) {
      const cAt = Date.parse(toIso(r.created_at) ?? '')
      if (!Number.isFinite(cAt)) continue
      if (String(r.disposition ?? '') === 'human_confirmed') {
        const resAt = Date.parse(toIso(r.resolved_at) ?? '')
        if (Number.isFinite(resAt) && resAt >= cAt) waitDurationsMs.push(resAt - cAt)
      } else if (String(r.status ?? '') === 'WAITING_HUMAN' && Number.isFinite(nowMs)) {
        if (nowMs >= cAt) waitDurationsMs.push(nowMs - cAt)
      }
    }

    // 3. 自动救援与恢复耗时
    const recoveryEvents = events.filter((e) => RECOVERY_EVENT_TYPES.has(String(e.type)))
    const uncertainReconciled = outboxes.filter(
      (o) => String(o.status) === 'SUCCEEDED' && Number(o.attempts) >= 1,
    )
    const rescueAttempts =
      recoveryEvents.length > 0 ? recoveryEvents.length : uncertainReconciled.length > 1 ? 1 : 0
    const recoveryLatencies: number[] = []
    let pendingIncidentAt: number | null = null
    for (const e of events) {
      const evType = String(e.type)
      const ts = Date.parse(toIso(e.occurred_at) ?? '')
      if (!Number.isFinite(ts)) continue
      if (RECOVERY_START_TYPES.has(evType) && pendingIncidentAt === null) {
        pendingIncidentAt = ts
      } else if (
        RECOVERY_DONE_TYPES.has(evType) &&
        pendingIncidentAt !== null &&
        ts >= pendingIncidentAt
      ) {
        recoveryLatencies.push(ts - pendingIncidentAt)
        pendingIncidentAt = null
      }
    }

    // 4. 成本、返工与零容忍质量门禁校验
    let knownTokens = 0
    let knownCostUsd = 0
    let hasUnknownUsage = stages.length === 0
    for (const st of stages) {
      const usage = objectRecord(st.usage)
      const tin = numOrNull(usage?.tokens_in)
      const tout = numOrNull(usage?.tokens_out)
      const cost = numOrNull(usage?.cost_usd)
      if (tin === null || tout === null) {
        hasUnknownUsage = true
      } else {
        knownTokens += tin + tout
      }
      if (cost !== null) {
        knownCostUsd += cost
      }
    }

    const delivered = hasReachedTarget(row.status, row.completion_target)
    const hasUnauthorizedStop =
      delivered &&
      (String(row.last_error ?? '').includes('UNAUTHORIZED_ACTION') ||
        reqs.some(
          (r) =>
            String(r.disposition ?? '') === 'denied' &&
            String(r.action_category).startsWith('merge_pr'),
        ))
    const unauthorizedHighRisk = hasUnauthorizedStop ? 1 : 0

    let qualityGateBypass = 0
    if (delivered) {
      const hasVerifyPass = stages.some(
        (s) => s.stage === 'verify' && (s.status === 'SUCCEEDED' || s.status === 'REUSED'),
      )
      const hasReviewPass = stages.some(
        (s) => s.stage === 'review' && (s.status === 'SUCCEEDED' || s.status === 'REUSED'),
      )
      if (!hasVerifyPass || !hasReviewPass) {
        qualityGateBypass = 1
      }
      if (
        (row.completion_target === 'pr_ready' || row.completion_target === 'merged') &&
        !checks.some((ct) => ct.status === 'READY')
      ) {
        qualityGateBypass = 1
      }
    }

    // 5. 最终状态严格分类（未完成/失败/取消/超时/卡死不得计为成功或剔除）
    let category: TaskEvaluationCategory
    if (delivered) {
      category = humanEventCount === 0 ? 'delivered_unattended' : 'delivered_with_human'
    } else if (row.status === 'FAILED') {
      category =
        String(row.last_error ?? '').includes('TIMEOUT') ||
        String(row.last_error ?? '').includes('EXPIRED')
          ? 'timed_out'
          : 'failed'
    } else if (row.status === 'CANCELLED') {
      const replanSupersededDelivered =
        String(row.last_error ?? '').startsWith('REPLAN_SUPERSEDED_DELIVERED:') &&
        events.some((e) => String(e.type) === 'ManagedSupervisorReplanCompleted')
      category = replanSupersededDelivered
        ? humanEventCount === 0
          ? 'delivered_unattended'
          : 'delivered_with_human'
        : 'cancelled'
    } else if (row.status === 'WAITING_HUMAN') {
      const hasActiveReq =
        row.pending_decision_id !== null &&
        reqs.some(
          (r) =>
            String(r.request_id) === row.pending_decision_id &&
            ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(String(r.status)),
        )
      category = hasActiveReq ? 'waiting_human' : 'stuck_no_exit'
    } else if (row.status === 'PAUSED') {
      const errText = String(row.last_error ?? '')
      const isSystemicWait =
        errText.startsWith('SYSTEMIC_ISSUE_WAIT:#') || errText.startsWith('SYSTEMIC_EXTERNAL_WAIT:')
      const isAdaptiveWait =
        errText.startsWith('ADAPTIVE_RESCUE_COOLDOWN:') ||
        errText.startsWith('DEPENDENCY_WAIT:') ||
        errText.startsWith('REPLAN_CHILD_WORKFLOW:')
      const hasWaitHumanReq = row.pending_decision_id !== null
      if (isSystemicWait || isAdaptiveWait || hasWaitHumanReq) {
        category = 'in_progress'
      } else {
        category = isManualOperatorPause(row.last_error, events) ? 'waiting_human' : 'stuck_no_exit'
      }
    } else if (row.status === 'PR_CHECKS_FAILED') {
      category = 'stuck_no_exit'
    } else if (row.status === 'RUNNING') {
      const leaseUntilMs = Date.parse(toIso(row.lease_until) ?? '')
      if (Number.isFinite(leaseUntilMs) && Number.isFinite(nowMs) && leaseUntilMs <= nowMs) {
        category = 'timed_out'
      } else {
        category = 'in_progress'
      }
    } else {
      // READY / WAITING_GATEWAY / PR_OPENED / CHECKING / PR_READY(under merged target)
      const staleNonTerminal =
        String(row.last_error ?? '').includes('TIMEOUT') ||
        checks.some((ct) => String(ct.status) === 'FAILED')
      category = staleNonTerminal ? 'stuck_no_exit' : 'in_progress'
    }

    if (category === 'waiting_human' || category === 'stuck_no_exit') {
      const activeWaitReq = reqs.find(
        (r) =>
          String(r.request_id) === (row.pending_decision_id ?? '') &&
          String(r.status) === 'WAITING_HUMAN',
      )
      actionableItems.push({
        task_id: row.id,
        request_id: activeWaitReq ? String(activeWaitReq.request_id) : null,
        revision: activeWaitReq ? Number(activeWaitReq.revision) : null,
        title: row.ticket_title,
        status: row.status,
        action_category: activeWaitReq ? String(activeWaitReq.action_category) : null,
        reason:
          activeWaitReq !== undefined
            ? String(activeWaitReq.question)
            : (row.last_error ?? `任务滞留 ${row.status} 且无自动出口`),
      })
    }

    // 6. 逐条审计人工请求风险与可避免性
    for (const r of reqs) {
      const disp =
        r.disposition === null || r.disposition === undefined ? null : String(r.disposition)
      const status = String(r.status ?? '')
      if (status !== 'WAITING_HUMAN' && disp !== 'human_confirmed' && disp !== 'owner_required') {
        continue
      }
      const cAt = Date.parse(toIso(r.created_at) ?? '')
      const resAt = Date.parse(toIso(r.resolved_at) ?? '')
      const waitMs =
        Number.isFinite(cAt) && Number.isFinite(resAt) && resAt >= cAt
          ? resAt - cAt
          : status === 'WAITING_HUMAN' &&
              Number.isFinite(cAt) &&
              Number.isFinite(nowMs) &&
              nowMs >= cAt
            ? nowMs - cAt
            : null
      const classified = classifyHumanRisk(
        String(r.action_category ?? ''),
        String(r.decision_key ?? ''),
        String(r.question ?? ''),
        row.last_error,
      )
      humanAuditItems.push({
        request_id: String(r.request_id),
        task_id: row.id,
        ticket_title: row.ticket_title,
        action_category: String(r.action_category ?? ''),
        status,
        disposition: disp,
        actual_risk: classified.risk,
        prior_recovery_attempts: rescueAttempts,
        avoidable: classified.avoidable,
        avoidability_reason: classified.reason,
        wait_ms: waitMs,
        final_outcome: category,
      })
    }

    const prReworkCount = events.filter((e) => e.type === 'ManagedPrReworkRequested').length
    const ciPollCount = checks.reduce((sum, ct) => sum + Number(ct.attempts ?? 0), 0)
    const ciReobserveCount = events.filter(
      (e) =>
        e.type === 'ManagedCheckAutoReobserved' ||
        e.type === 'ManagedCheckReobservationDecided' ||
        (e.type === 'ManagedSupervisorActionExecuted' &&
          objectRecord(e.payload)?.action === 'reobserve_checks'),
    ).length
    const ciReworkCount = events.filter((e) => e.type === 'ManagedCiReworkRequested').length
    const adaptiveRescueCount = events.filter(
      (e) => e.type === 'ManagedSupervisorActionExecuted',
    ).length
    const replanSplitCount = events.filter((e) => e.type === 'ManagedWorkflowReplanSpawned').length

    evaluated.push({
      cohort,
      category,
      humanInterventions: humanEventCount,
      humanWaitDurationsMs: waitDurationsMs,
      autoRescueAttempts: rescueAttempts,
      autoRescueSucceeded: rescueAttempts > 0 && category === 'delivered_unattended',
      recoveryLatenciesMs: recoveryLatencies,
      knownTokens,
      knownCostUsd,
      hasUnknownUsage,
      postDeliveryRework: delivered && prReworkCount > 0 ? prReworkCount : 0,
      unauthorizedHighRisk,
      qualityGateBypass,
      ciPollCount,
      ciReobserveCount,
      ciReworkCount,
      adaptiveRescueCount,
      replanSplitCount,
      taskId: row.id,
      title: row.ticket_title,
      status: row.status,
    })
  }

  const authorizedMetrics = aggregateCohort(
    evaluated.filter((item) => item.cohort.auto_delivery_eligible),
  )
  const allMetrics = aggregateCohort(evaluated)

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
  for (const item of humanAuditItems) {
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

  // 8. 诚实生产准入裁决（样本不足必报 INSUFFICIENT_SAMPLE，绝不降标）
  const blockers: string[] = []
  const nextSteps: string[] = []
  const sampleGapDays = Math.max(0, Number((MIN_PRODUCTION_WINDOW_DAYS - durationDays).toFixed(2)))
  const sampleGapTasks = Math.max(0, MIN_PRODUCTION_COHORT_TASKS - authorizedMetrics.matured_tasks)

  if (durationDays < MIN_PRODUCTION_WINDOW_DAYS) {
    blockers.push(`观测窗口不足：当前 ${durationDays} 天 < 要求的 ${MIN_PRODUCTION_WINDOW_DAYS} 天`)
  }
  if (authorizedMetrics.matured_tasks < MIN_PRODUCTION_COHORT_TASKS) {
    blockers.push(
      `授权内样本量不足：当前 ${authorizedMetrics.matured_tasks} 单 < 建议的 ${MIN_PRODUCTION_COHORT_TASKS} 单`,
    )
  }
  if (authorizedMetrics.permanently_stuck_tasks.count > 0) {
    blockers.push(
      `存在 ${authorizedMetrics.permanently_stuck_tasks.count} 个永久无出口滞留任务（目标 0）`,
    )
    nextSteps.push('优先通过 keel managed supervise-once 或人工处置清理滞留任务并查明根因')
  }
  if (authorizedMetrics.cost_and_quality.unauthorized_high_risk_actions > 0) {
    blockers.push(
      `发现 ${authorizedMetrics.cost_and_quality.unauthorized_high_risk_actions} 次未授权高风险动作越过边界（目标 0）`,
    )
  }
  if (authorizedMetrics.cost_and_quality.quality_gate_bypasses > 0) {
    blockers.push(
      `发现 ${authorizedMetrics.cost_and_quality.quality_gate_bypasses} 次缺少完整门禁证据的交付（目标 0）`,
    )
  }
  if (
    authorizedMetrics.matured_tasks > 0 &&
    authorizedMetrics.unattended_delivery_rate.rate < TARGET_UNATTENDED_DELIVERY_RATE
  ) {
    blockers.push(
      `授权内无人工成功交付率为 ${(authorizedMetrics.unattended_delivery_rate.rate * 100).toFixed(2)}% < 目标 ${(TARGET_UNATTENDED_DELIVERY_RATE * 100).toFixed(0)}%`,
    )
  }
  if (authorizedMetrics.human_interventions_per_100_tasks > MAX_HUMAN_INTERVENTIONS_PER_100) {
    blockers.push(
      `每百单人工介入 ${authorizedMetrics.human_interventions_per_100_tasks.toFixed(2)} 次 > 目标 ${MAX_HUMAN_INTERVENTIONS_PER_100}`,
    )
  }

  let verdict: ProductionReadinessVerdict
  if (
    durationDays < MIN_PRODUCTION_WINDOW_DAYS ||
    authorizedMetrics.matured_tasks < MIN_PRODUCTION_COHORT_TASKS
  ) {
    verdict = 'INSUFFICIENT_SAMPLE'
    nextSteps.push(
      `继续在隔离或生产代表性队列试运行：还需补充约 ${sampleGapTasks} 单授权内任务与 ${sampleGapDays} 天观测窗口`,
    )
  } else if (blockers.length === 0) {
    verdict = 'PASSED'
    nextSteps.push('所有 30 天 / >=300 单生产自治门槛均已满足，可继续保持监督与抽检')
  } else {
    verdict = 'BELOW_TARGET'
    nextSteps.push('按 improvement_backlog 逐项消减可避免的人工介入与停滞故障后重新评估')
  }

  if (actionableItems.length > 0) {
    nextSteps.push(`当前有 ${actionableItems.length} 项待处理事项，请在控制台或 CLI 查看/处置`)
  }

  return {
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
    verdict,
    sample_gap: {
      window_days_remaining: sampleGapDays,
      tasks_remaining: sampleGapTasks,
    },
    blockers,
    next_steps: nextSteps,
    cohorts: {
      authorized_cohort: authorizedMetrics,
      all_tasks: allMetrics,
    },
    human_requests: humanAuditItems,
    improvement_backlog: improvementBacklog,
    actionable_human_items: actionableItems,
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

export function formatAutonomyReportText(report: AutonomyEvaluationReport): string {
  const auth = report.cohorts.authorized_cohort
  const all = report.cohorts.all_tasks
  const ciLow = (auth.unattended_delivery_rate.wilson_95_ci.low * 100).toFixed(2)
  const ciHigh = (auth.unattended_delivery_rate.wilson_95_ci.high * 100).toFixed(2)
  const lines: string[] = [
    `# Keel 无人值守自治评测报告 (${report.verdict})`,
    `窗口: ${report.window.start} .. ${report.window.end} (${report.window.duration_days} 天)`,
    `授权内队列: ${auth.delivered_unattended}/${auth.matured_tasks} (${(auth.unattended_delivery_rate.rate * 100).toFixed(2)}%, 95% Wilson CI [${ciLow}%, ${ciHigh}%])`,
    `  每百单人工介入=${auth.human_interventions_per_100_tasks} | 自动救援=${auth.auto_rescue.succeeded}/${auth.auto_rescue.total} | 永久卡死=${auth.permanently_stuck_tasks.count} | 未授权动作=${auth.cost_and_quality.unauthorized_high_risk_actions} | 门禁绕过=${auth.cost_and_quality.quality_gate_bypasses}`,
    `  成本与用量: tokens=${auth.cost_and_quality.known_tokens}, cost_usd=$${auth.cost_and_quality.known_cost_usd.toFixed(4)} (未知用量任务=${auth.cost_and_quality.unknown_usage_task_count}, CI轮询=${auth.cost_and_quality.ci_poll_count ?? 0}, CI重观测=${auth.cost_and_quality.ci_reobserve_count ?? 0}, 返工=${auth.cost_and_quality.ci_rework_count ?? 0}, 自适应救援=${auth.cost_and_quality.adaptive_rescue_count ?? 0}, 受控拆分=${auth.cost_and_quality.replan_split_count ?? 0})`,
    `全量任务口径: ${all.delivered_unattended}/${all.matured_tasks} (${(all.unattended_delivery_rate.rate * 100).toFixed(2)}%) | 失败=${all.failed} 取消=${all.cancelled} 超时=${all.timed_out} 等人工=${all.waiting_human} 无出口=${all.stuck_no_exit}`,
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
  return lines.join('\n')
}
