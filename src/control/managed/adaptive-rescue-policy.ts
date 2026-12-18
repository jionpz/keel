/**
 * 自适应救援预算、有效进展判定与受控重规划纯策略源（#377）。
 *
 * 硬约束：
 *   - 100% 纯模块（零 Node I/O、零时钟、零随机数、零数据库读取）；
 *   - 绝对上限（成本、token、时长、并发、总尝试次数）只来自所有者 DelegationPolicy 与平台硬配置，
 *     任何模型提案都不得抬高硬上限或绕过计数；
 *   - 严格区分真实业务/门禁进展与假进展（新 SHA 但同错误无改善、CI 纯轮询增加、根因震荡均不算进展）。
 */

import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { type AutonomyPreset, matchesProtectedPath } from '../../shared/redline-policy.js'
import { isRelativeScopePath, stripScopePathTrailingSlashes } from '../../shared/scope-paths.js'
import {
  filterActiveDelegationPolicies,
  pureScopeAllows,
  scopePathsOverlap,
} from './escalation-policy.js'

export const ADAPTIVE_COOLDOWN_ERROR_PREFIX = 'ADAPTIVE_RESCUE_COOLDOWN:'
export const DEPENDENCY_WAIT_ERROR_PREFIX = 'DEPENDENCY_WAIT:'
export const DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX = 'DEPENDENCY_WAIT_TIMEOUT:'
export const REPLAN_CHILD_ERROR_PREFIX = 'REPLAN_CHILD_WORKFLOW:'
export const REPLAN_DELIVERED_ERROR_PREFIX = 'REPLAN_SUPERSEDED_DELIVERED:'
export const REPLAN_FAILED_ERROR_PREFIX = 'REPLAN_CHILD_FAILED:'

export type AdaptiveFaultClass =
  | 'stalled_execution'
  | 'repeated_ci_failure'
  | 'worktree_anomaly'
  | 'model_or_harness_fault'
  | 'scope_or_plan_adjustment'
  | 'systemic_keel_defect'
  | 'business_or_redline_stop'

export type AdaptiveRescueAction =
  | 'reobserve_checks'
  | 'reverify'
  | 'rework'
  | 'adopt_commit'
  | 'reset_worktree'
  | 'expand_scope'
  | 'switch_diagnostic_profile'
  | 'targeted_investigate'
  | 'cooldown_reschedule'
  | 'coordinate_dependency'
  | 'revise_plan_split'
  | 'isolate_cancel'
  | 'terminate_failed'
  | 'escalate_human'

export type TaskPriorityLevel = 'urgent' | 'high' | 'normal' | 'low'

export interface ProgressEvidenceSnapshot {
  readonly progress_fingerprint: string
  readonly stage: string
  readonly status?: string
  readonly output_commit: string | null
  readonly stage_run_count: number
  readonly check_attempts: number
  readonly passed_verify_commands?: readonly string[]
  readonly failed_verify_commands?: readonly string[]
  readonly open_review_findings_count?: number | null
  readonly passing_required_checks?: readonly string[]
  readonly failing_required_checks?: readonly string[]
  readonly verified_stage_gates?: readonly string[]
  readonly acceptance_progress_count?: number
  readonly error_code?: string
  readonly error_signature?: string
}

export type EffectiveProgressReason =
  | 'task_delivered'
  | 'verified_stage_advance'
  | 'verify_checks_improved'
  | 'ci_checks_improved'
  | 'review_findings_reduced'
  | 'acceptance_progress_increased'
  | 'root_cause_eliminated'
  | 'new_sha_same_error_no_acceptance_gain'
  | 'more_ci_polls_no_check_improvement'
  | 'oscillating_root_cause'
  | 'no_change'

export interface EffectiveProgressEvaluation {
  readonly effective: boolean
  readonly reason: EffectiveProgressReason
  readonly detail: string
}

export interface AdaptiveRescueHistoryEntry {
  readonly request_id: string
  readonly fault_fingerprint: string
  readonly strategy_fingerprint?: string
  readonly fault_class?: AdaptiveFaultClass
  readonly progress_fingerprint: string
  readonly action: string
  readonly effective: boolean | null
  readonly progress_reason?: EffectiveProgressReason
  readonly selection_rationale?: string
  readonly expected_effect?: string
  readonly actual_effect?: string
  readonly budget_consumed?: {
    readonly cost_usd?: number | null
    readonly tokens?: number | null
    readonly attempts_delta?: number
    readonly ci_polls_delta?: number
  }
  readonly exit_condition?: string
  readonly cost_usd_delta?: number | null
  readonly tokens_delta?: number | null
  readonly ci_polls_delta?: number
  readonly error_signature?: string
  readonly tracked_at?: string
  readonly declared_max_rescue_attempts?: number
}

export interface IndependentBudgetLedger {
  readonly attempts: number
  readonly max_attempts: number
  readonly tokens: number | null
  readonly cost_usd: number | null
  readonly elapsed_ms: number
  readonly active_execution_ms?: number
  readonly external_wait_ms?: number
  readonly human_wait_ms?: number
  readonly mechanical_sync_count?: number
  readonly intake_delivery_slo_ms?: number | null
  readonly owner_hard_deadline_at?: string | null
  readonly now_iso?: string
  readonly ci_reobserve_count: number
  readonly head_drift_count: number
  readonly code_rework_count: number
  readonly supervisory_rescue_count: number
  readonly inherited_cost_usd: number
  readonly inherited_tokens: number
  readonly inherited_rescues: number
  readonly repo_concurrent_rescues: number
}

export interface OwnerHardBudgetCaps {
  readonly maxCostUsd: number | null
  readonly maxTokens: number | null
  readonly maxAttempts: number | null
  readonly explicitMaxAttempts?: number | null
  readonly maxDurationMs: number | null
  readonly explicitMaxDurationMs?: number | null
  readonly maxConcurrentRescuesPerRepo: number
  readonly absoluteMaxRescuesPerTask: number
  readonly maxTotalRecoveryActions: number
  readonly policyAvailable: boolean
  readonly policyRevokedOrMissingReason?: string
}

export interface FaultClassAdaptiveBudget {
  readonly maxRescues: number
  readonly maxExtraStageAttempts: number
  readonly preferredOrder: readonly AdaptiveRescueAction[]
}

export interface AdaptiveRescuePolicyConfig {
  readonly absoluteMaxRescuesPerTask: number
  readonly maxSameStrategyNoProgress: number
  readonly maxTransientSameStrategyNoProgress?: number
  readonly maxUnobservableBudgetRescues?: number
  readonly maxConsecutiveNoProgressDistinct: number
  readonly defaultMaxDurationMs: number
  readonly defaultMaxConcurrentRescuesPerRepo: number
  readonly defaultMaxTotalRecoveryActions: number
  readonly minCooldownMs: number
  readonly maxCooldownMs: number
  readonly defaultCooldownMs: number
  readonly defaultDependencyWaitMs: number
  readonly maxDependencyWaitMs: number
  readonly faultClassBudgets: Readonly<Record<AdaptiveFaultClass, FaultClassAdaptiveBudget>>
}

export const DEFAULT_ADAPTIVE_RESCUE_POLICY: AdaptiveRescuePolicyConfig = {
  absoluteMaxRescuesPerTask: 6,
  maxSameStrategyNoProgress: 2,
  maxTransientSameStrategyNoProgress: 3,
  maxUnobservableBudgetRescues: 1,
  maxConsecutiveNoProgressDistinct: 4,
  defaultMaxDurationMs: 4 * 60 * 60 * 1000,
  defaultMaxConcurrentRescuesPerRepo: 4,
  defaultMaxTotalRecoveryActions: 12,
  minCooldownMs: 15_000,
  maxCooldownMs: 30 * 60 * 1000,
  defaultCooldownMs: 60_000,
  defaultDependencyWaitMs: 30 * 60 * 1000,
  maxDependencyWaitMs: 2 * 60 * 60 * 1000,
  faultClassBudgets: {
    stalled_execution: {
      maxRescues: 4,
      maxExtraStageAttempts: 2,
      preferredOrder: [
        'adopt_commit',
        'targeted_investigate',
        'rework',
        'switch_diagnostic_profile',
        'reset_worktree',
        'cooldown_reschedule',
        'revise_plan_split',
      ],
    },
    repeated_ci_failure: {
      maxRescues: 4,
      maxExtraStageAttempts: 2,
      preferredOrder: [
        'reobserve_checks',
        'targeted_investigate',
        'rework',
        'switch_diagnostic_profile',
        'reverify',
        'cooldown_reschedule',
        'revise_plan_split',
      ],
    },
    worktree_anomaly: {
      maxRescues: 3,
      maxExtraStageAttempts: 1,
      preferredOrder: ['adopt_commit', 'reset_worktree', 'reverify', 'rework', 'revise_plan_split'],
    },
    model_or_harness_fault: {
      maxRescues: 4,
      maxExtraStageAttempts: 2,
      preferredOrder: [
        'switch_diagnostic_profile',
        'cooldown_reschedule',
        'targeted_investigate',
        'rework',
        'revise_plan_split',
      ],
    },
    scope_or_plan_adjustment: {
      maxRescues: 5,
      maxExtraStageAttempts: 2,
      preferredOrder: [
        'expand_scope',
        'coordinate_dependency',
        'revise_plan_split',
        'targeted_investigate',
        'rework',
      ],
    },
    systemic_keel_defect: {
      maxRescues: 3,
      maxExtraStageAttempts: 1,
      preferredOrder: [
        'cooldown_reschedule',
        'targeted_investigate',
        'rework',
        'switch_diagnostic_profile',
      ],
    },
    business_or_redline_stop: {
      maxRescues: 0,
      maxExtraStageAttempts: 0,
      preferredOrder: ['escalate_human'],
    },
  },
}

export interface VerifiedRecoveryExperienceStat {
  readonly action: AdaptiveRescueAction
  readonly fault_key: string
  readonly verified_success_count: number
  readonly failure_count: number
  readonly verified_success_rate: number
  readonly avg_cost_usd_delta: number | null
}

export interface RankedStrategyCandidate {
  readonly action: AdaptiveRescueAction
  readonly score?: number
  readonly reason: string
  readonly already_exhausted: boolean
  readonly historical_success_count: number
  readonly historical_failure_count: number
}

export interface AdaptiveBudgetDecision {
  readonly kind: 'allow' | 'defer_concurrency' | 'exhausted'
  readonly reason: string
  readonly effective_cap: number
  readonly remaining_rescues: number
  readonly remaining_cost_usd: number | null
  readonly remaining_tokens: number | null
  readonly remaining_duration_ms: number | null
  readonly total_independent_actions: number
  readonly selection_rationale: string
  readonly exit_condition: string
  readonly ranked_candidates: readonly RankedStrategyCandidate[]
  readonly soft_signals?: readonly string[]
}

export interface ReplanSubTicketInput {
  readonly key: string
  readonly title: string
  readonly description?: string
  readonly size?: 'XS' | 'S' | 'M'
  readonly scope_paths: readonly string[]
  readonly acceptance: readonly string[]
  readonly depends_on: readonly string[]
}

export interface ReplanSpecInput {
  readonly reason: string
  readonly preserve_acceptance_mode?: 'cover_all_parent_acceptance'
  readonly sub_tickets: readonly ReplanSubTicketInput[]
}

export type ReplanValidationErrorCode =
  | 'INVALID_SUB_TICKETS'
  | 'DAG_CYCLE'
  | 'NON_LINEAR_CONVERGENCE'
  | 'ACCEPTANCE_LOST'
  | 'SCOPE_OUT_OF_BOUNDS'
  | 'PROTECTED_PATH_TOUCHED'
  | 'PARALLEL_SPLIT_WRITE_CONFLICT'

export interface ValidatedControlledReplan {
  readonly reason: string
  readonly sub_tickets: readonly (ReplanSubTicketInput & {
    readonly scope_paths: readonly string[]
    readonly acceptance: readonly string[]
    readonly depends_on: readonly string[]
  })[]
  readonly union_scope_paths: readonly string[]
  readonly covered_parent_acceptance: readonly string[]
}

/**
 * 归一化错误签名：剥离随提交/轮询/worktree 变化而漂移的 SHA、UUID、时间戳、本机路径与行号，
 * 保证同一根因在新 SHA 上复现时得到稳定一致的签名。
 */
export function normalizeErrorSignature(lastError: string | null): string {
  if (lastError === null || lastError.trim() === '') return 'none'
  return lastError
    .trim()
    .toLowerCase()
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g,
      '<uuid>',
    )
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/g, '<ts>')
    .replace(/(?:\/(?:users|home|tmp|var|opt|app|private|workspaces)\/[^\s"')]+)/g, '<path>')
    .replace(/[a-z]:\\[^\s"'),;]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/(?::\d+){1,2}\b/g, '')
    .replace(/\battempt[=:\s]+\d+\b/g, 'attempt=<n>')
    .replace(/\s+/g, ' ')
    .slice(0, 200)
}

export function computeStableFaultFingerprint(input: {
  readonly anomaly: string
  readonly errorCode: string
  readonly errorSignature: string
  readonly stage: string
  readonly rootCauseCode?: string
}): string {
  return sha256CanonicalJson({
    anomaly: input.anomaly,
    error_code: input.errorCode,
    error_signature: input.errorSignature,
    stage: input.stage,
    ...(input.rootCauseCode === undefined ? {} : { root_cause_code: input.rootCauseCode }),
  }).slice(0, 24)
}

export function computeStrategyFingerprint(input: {
  readonly faultFingerprint: string
  readonly action: AdaptiveRescueAction
  readonly diagnosticProfile?: string | undefined
  readonly expandScopePaths?: readonly string[] | undefined
  readonly dependencyTargetId?: string | undefined
  readonly replanKeys?: readonly string[] | undefined
}): string {
  return sha256CanonicalJson({
    fault_fingerprint: input.faultFingerprint,
    action: input.action,
    ...(input.diagnosticProfile === undefined ? {} : { profile: input.diagnosticProfile }),
    ...(input.expandScopePaths !== undefined && input.expandScopePaths.length > 0
      ? { expand_scope_paths: [...input.expandScopePaths].sort() }
      : {}),
    ...(input.dependencyTargetId === undefined ? {} : { dep: input.dependencyTargetId }),
    ...(input.replanKeys !== undefined && input.replanKeys.length > 0
      ? { replan_keys: [...input.replanKeys].sort() }
      : {}),
  }).slice(0, 24)
}

const STAGE_ORDER: Readonly<Record<string, number>> = {
  execute: 0,
  verify: 1,
  review: 2,
  land: 3,
}

const TRANSIENT_FAULT_CLASSES = new Set<AdaptiveFaultClass>([
  'repeated_ci_failure',
  'model_or_harness_fault',
])

const TRANSIENT_RETRY_ACTIONS = new Set<AdaptiveRescueAction>([
  'reobserve_checks',
  'cooldown_reschedule',
])

function sameStrategyNoProgressCap(
  faultClass: AdaptiveFaultClass,
  action: AdaptiveRescueAction | string | undefined,
  config: AdaptiveRescuePolicyConfig,
): number {
  if (
    action !== undefined &&
    TRANSIENT_FAULT_CLASSES.has(faultClass) &&
    TRANSIENT_RETRY_ACTIONS.has(action as AdaptiveRescueAction)
  ) {
    return Math.max(
      config.maxSameStrategyNoProgress,
      config.maxTransientSameStrategyNoProgress ?? 3,
    )
  }
  return config.maxSameStrategyNoProgress
}

export interface OscillationCycleDetection {
  readonly detected: boolean
  readonly sustained: boolean
  readonly oscillatingActions: readonly AdaptiveRescueAction[]
  readonly pattern?: string
}

/**
 * 检测无进展救援历史中的 A→B→A 震荡或持续 A→B→A→B 回环，避免双策略在两种根因间交替空转。
 */
export function detectOscillationCycle(
  history: readonly AdaptiveRescueHistoryEntry[],
  currentFaultFingerprint?: string,
): OscillationCycleDetection {
  const trailing: AdaptiveRescueHistoryEntry[] = []
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i]
    if (entry === undefined || entry.effective === true) break
    trailing.unshift(entry)
  }
  if (trailing.length < 2) {
    return { detected: false, sustained: false, oscillatingActions: [] }
  }

  const uniqueActions = (
    entries: readonly AdaptiveRescueHistoryEntry[],
  ): AdaptiveRescueAction[] => {
    const out: AdaptiveRescueAction[] = []
    for (const item of entries) {
      const act = item.action as AdaptiveRescueAction
      if (!out.includes(act)) out.push(act)
    }
    return out
  }

  if (trailing.length >= 4) {
    const tail4 = trailing.slice(-4)
    const [e0, e1, e2, e3] = tail4
    if (
      e0 !== undefined &&
      e1 !== undefined &&
      e2 !== undefined &&
      e3 !== undefined &&
      e0.fault_fingerprint !== e1.fault_fingerprint &&
      e0.fault_fingerprint === e2.fault_fingerprint &&
      e1.fault_fingerprint === e3.fault_fingerprint
    ) {
      return {
        detected: true,
        sustained: true,
        oscillatingActions: uniqueActions(tail4),
        pattern: 'A→B→A→B',
      }
    }
  }

  if (trailing.length >= 3) {
    const tail3 = trailing.slice(-3)
    const [e0, e1, e2] = tail3
    if (
      e0 !== undefined &&
      e1 !== undefined &&
      e2 !== undefined &&
      e0.fault_fingerprint !== e1.fault_fingerprint &&
      e0.fault_fingerprint === e2.fault_fingerprint
    ) {
      const sustained = currentFaultFingerprint === e1.fault_fingerprint
      return {
        detected: true,
        sustained,
        oscillatingActions: uniqueActions(tail3),
        pattern: sustained ? 'A→B→A→B' : 'A→B→A',
      }
    }
  }

  const lastTwo = trailing.slice(-2)
  const [a, b] = lastTwo
  if (
    a !== undefined &&
    b !== undefined &&
    currentFaultFingerprint !== undefined &&
    a.fault_fingerprint !== b.fault_fingerprint &&
    currentFaultFingerprint === a.fault_fingerprint
  ) {
    return {
      detected: true,
      sustained: false,
      oscillatingActions: uniqueActions(lastTwo),
      pattern: 'A→B→A',
    }
  }

  return { detected: false, sustained: false, oscillatingActions: [] }
}

function newlyPassedCount(
  before: readonly string[] | undefined,
  after: readonly string[] | undefined,
): number {
  const prev = new Set(before ?? [])
  return (after ?? []).filter((item) => !prev.has(item)).length
}

/**
 * 严格判定真实有效进展：
 *   - 阶段向前推进（或当前阶段产出经过 verify/review/land 验证的 gate）、
 *     verify 命令通过数净增加、required checks 通过数净增加、open review findings 减少、
 *     验收计数上升、或根因彻底消除（非在旧错误之间来回震荡）才记为有效进展；
 *   - 仅有 output_commit 变化但报错签名一致且无任何门禁/验收改善，
 *     或仅 check_attempts 轮询次数增长但 required checks 未变绿，一律判定为无效进展！
 */
export function evaluateEffectiveProgress(
  previous: ProgressEvidenceSnapshot,
  current: ProgressEvidenceSnapshot,
  history: readonly AdaptiveRescueHistoryEntry[] = [],
): EffectiveProgressEvaluation {
  if (current.status === 'DONE' || current.status === 'MERGED') {
    return {
      effective: true,
      reason: 'task_delivered',
      detail: `任务已进入 ${current.status} 交付态`,
    }
  }

  const prevStageRank = STAGE_ORDER[previous.stage] ?? 0
  const curStageRank = STAGE_ORDER[current.stage] ?? 0
  if (curStageRank > prevStageRank) {
    return {
      effective: true,
      reason: 'verified_stage_advance',
      detail: `任务阶段由 ${previous.stage} 实质推进至 ${current.stage}`,
    }
  }

  const prevGates = new Set(previous.verified_stage_gates ?? [])
  const gainedGate = (current.verified_stage_gates ?? []).some((g) => !prevGates.has(g))
  if (gainedGate) {
    return {
      effective: true,
      reason: 'verified_stage_advance',
      detail: `新增通过校验的阶段门禁 [${(current.verified_stage_gates ?? []).join(', ')}]`,
    }
  }

  const prevSig = previous.error_signature ?? 'none'
  const curSig = current.error_signature ?? 'none'
  if (
    curStageRank <= prevStageRank &&
    prevSig !== 'none' &&
    curSig !== 'none' &&
    curSig !== prevSig
  ) {
    const priorSignatures = new Set(
      history
        .map((h) => h.error_signature)
        .filter((s): s is string => typeof s === 'string' && s !== 'none'),
    )
    if (priorSignatures.has(curSig)) {
      return {
        effective: false,
        reason: 'oscillating_root_cause',
        detail: `错误在历史已知根因之间来回震荡 (${prevSig} ↔ ${curSig})，不计为有效进展`,
      }
    }
  }

  const prevVerifyFail = previous.failed_verify_commands?.length ?? 0
  const curVerifyFail = current.failed_verify_commands?.length ?? 0
  const verifyGain = newlyPassedCount(
    previous.passed_verify_commands,
    current.passed_verify_commands,
  )
  if (verifyGain > 0 || (prevVerifyFail > 0 && curVerifyFail < prevVerifyFail)) {
    return {
      effective: true,
      reason: 'verify_checks_improved',
      detail: 'verify 门禁命令通过集合实质改善',
    }
  }

  const prevCiFail = previous.failing_required_checks?.length ?? 0
  const curCiFail = current.failing_required_checks?.length ?? 0
  const ciGain = newlyPassedCount(previous.passing_required_checks, current.passing_required_checks)
  if (ciGain > 0 || (prevCiFail > 0 && curCiFail < prevCiFail)) {
    return {
      effective: true,
      reason: 'ci_checks_improved',
      detail: '远端 required checks 通过状态实质改善',
    }
  }

  if (
    previous.open_review_findings_count !== undefined &&
    previous.open_review_findings_count !== null &&
    current.open_review_findings_count !== undefined &&
    current.open_review_findings_count !== null &&
    current.open_review_findings_count < previous.open_review_findings_count
  ) {
    return {
      effective: true,
      reason: 'review_findings_reduced',
      detail: `review 未解决 findings 从 ${previous.open_review_findings_count} 降至 ${current.open_review_findings_count}`,
    }
  }

  if ((current.acceptance_progress_count ?? 0) > (previous.acceptance_progress_count ?? 0)) {
    return {
      effective: true,
      reason: 'acceptance_progress_increased',
      detail: `验收达成项由 ${previous.acceptance_progress_count ?? 0} 增至 ${current.acceptance_progress_count ?? 0}`,
    }
  }

  if (prevSig !== 'none' && curSig !== prevSig) {
    if (curSig === 'none') {
      return {
        effective: true,
        reason: 'root_cause_eliminated',
        detail: `原根因 (${prevSig}) 已消除`,
      }
    }
    const priorSignatures = new Set(
      history.map((h) => h.error_signature).filter((s): s is string => typeof s === 'string'),
    )
    if (priorSignatures.has(curSig)) {
      return {
        effective: false,
        reason: 'oscillating_root_cause',
        detail: `错误在历史已知根因之间来回震荡 (${prevSig} ↔ ${curSig})，不计为有效进展`,
      }
    }
    if ((current.verified_stage_gates?.length ?? 0) > 0 && curStageRank >= prevStageRank) {
      return {
        effective: true,
        reason: 'root_cause_eliminated',
        detail: `原根因 (${prevSig}) 已被验证门禁消除`,
      }
    }
  }

  if (current.output_commit !== null && current.output_commit !== previous.output_commit) {
    return {
      effective: false,
      reason: 'new_sha_same_error_no_acceptance_gain',
      detail: '产生了新提交 SHA 但错误签名未变且无 verify/CI/验收改善，不计为有效进展',
    }
  }

  if (current.check_attempts > previous.check_attempts) {
    return {
      effective: false,
      reason: 'more_ci_polls_no_check_improvement',
      detail: 'CI 观测轮询次数增加但 checks 通过状态无实质改善，不计为有效进展',
    }
  }

  return {
    effective: false,
    reason: 'no_change',
    detail: '两次救援之间未观测到有效门禁、阶段或验收进展',
  }
}

const EXPENSIVE_ACTIONS = new Set<AdaptiveRescueAction>([
  'rework',
  'revise_plan_split',
  'reset_worktree',
  'switch_diagnostic_profile',
])

const LOW_COST_ACTIONS = new Set<AdaptiveRescueAction>([
  'reobserve_checks',
  'reverify',
  'adopt_commit',
  'cooldown_reschedule',
  'coordinate_dependency',
])

export function rankRecoveryStrategies(input: {
  readonly faultClass: AdaptiveFaultClass
  readonly faultFingerprint: string
  readonly history: readonly AdaptiveRescueHistoryEntry[]
  readonly verifiedExperience: readonly VerifiedRecoveryExperienceStat[]
  readonly remainingCostRatio: number | null
  readonly priority: TaskPriorityLevel
  readonly allowedProfilesCount: number
  readonly canSplitWorkflow: boolean
  readonly hasAdoptableCommit?: boolean
  readonly worktreeNeedsReset?: boolean
  readonly budgetUnobservable?: boolean
  readonly modelChoosesStrategy?: boolean
  readonly oscillatingActions?: ReadonlySet<AdaptiveRescueAction>
  readonly config?: AdaptiveRescuePolicyConfig
}): readonly RankedStrategyCandidate[] {
  const config = input.config ?? DEFAULT_ADAPTIVE_RESCUE_POLICY
  const preferred = config.faultClassBudgets[input.faultClass]?.preferredOrder ?? ['rework']
  const candidateActions = new Set<AdaptiveRescueAction>(preferred)
  for (const act of ['targeted_investigate', 'cooldown_reschedule', 'rework'] as const) {
    if (input.faultClass !== 'business_or_redline_stop') candidateActions.add(act)
  }

  const statByAction = new Map<AdaptiveRescueAction, VerifiedRecoveryExperienceStat>()
  for (const stat of input.verifiedExperience) {
    statByAction.set(stat.action, stat)
  }

  const ranked: RankedStrategyCandidate[] = []
  for (const [orderIndex, action] of [...candidateActions].entries()) {
    if (action === 'switch_diagnostic_profile' && input.allowedProfilesCount <= 0) continue
    if (action === 'revise_plan_split' && !input.canSplitWorkflow) continue
    if (action === 'adopt_commit' && input.hasAdoptableCommit === false) continue
    if (action === 'reset_worktree' && input.worktreeNeedsReset === false) continue

    const sameActionEntries = input.history.filter(
      (h) => h.fault_fingerprint === input.faultFingerprint && h.action === action,
    )
    const noProgressCount = sameActionEntries.filter((h) => h.effective !== true).length
    const strategyCap = sameStrategyNoProgressCap(input.faultClass, action, config)
    const oscillatingDisabled = input.oscillatingActions?.has(action) === true
    const alreadyExhausted = noProgressCount >= strategyCap || oscillatingDisabled
    const stat = statByAction.get(action)
    const reasons: string[] = []
    let score: number | undefined
    if (input.modelChoosesStrategy !== true) {
      score = Math.max(10, 100 - orderIndex * 10)
      if (stat !== undefined) {
        score += Math.round(stat.verified_success_rate * 35)
        score += Math.min(stat.verified_success_count, 5) * 4
        score -= stat.failure_count * 12
      }
      score -= noProgressCount * 45
      if (
        input.budgetUnobservable === true ||
        (input.remainingCostRatio !== null && input.remainingCostRatio < 0.35)
      ) {
        if (LOW_COST_ACTIONS.has(action)) score += 20
        if (EXPENSIVE_ACTIONS.has(action)) score -= 22
      }
      if (
        (input.priority === 'urgent' || input.priority === 'high') &&
        (action === 'switch_diagnostic_profile' ||
          action === 'targeted_investigate' ||
          action === 'revise_plan_split')
      ) {
        score += 8
      }
      reasons.push(`优先级序=${orderIndex + 1}`)
    }
    if (stat !== undefined) {
      reasons.push(
        `历史验证=${stat.verified_success_count}/${stat.verified_success_count + stat.failure_count}`,
      )
    }
    if (noProgressCount > 0) reasons.push(`当前指纹已无进展失败=${noProgressCount}`)
    if (oscillatingDisabled) reasons.push('触发 A→B→A 震荡回环已停用')
    ranked.push({
      action,
      ...(score === undefined ? {} : { score }),
      reason: reasons.join('，'),
      already_exhausted: alreadyExhausted,
      historical_success_count: stat?.verified_success_count ?? 0,
      historical_failure_count: stat?.failure_count ?? 0,
    })
  }

  if (input.modelChoosesStrategy === true) {
    return ranked.sort((a, b) => a.action.localeCompare(b.action, 'en'))
  }
  return ranked.sort((a, b) => {
    if (a.already_exhausted !== b.already_exhausted) return a.already_exhausted ? 1 : -1
    return (b.score ?? 0) - (a.score ?? 0)
  })
}

export function mergeOwnerHardCaps(
  caps: OwnerHardBudgetCaps,
  policy: AdaptiveRescuePolicyConfig,
): OwnerHardBudgetCaps {
  const explicitMaxDurationMs =
    caps.explicitMaxDurationMs !== undefined
      ? caps.explicitMaxDurationMs
      : caps.maxDurationMs !== null && caps.maxDurationMs !== policy.defaultMaxDurationMs
        ? caps.maxDurationMs
        : null
  return {
    ...caps,
    explicitMaxDurationMs,
    maxDurationMs: caps.maxDurationMs ?? policy.defaultMaxDurationMs,
    maxConcurrentRescuesPerRepo: Math.max(
      1,
      Math.min(caps.maxConcurrentRescuesPerRepo, policy.defaultMaxConcurrentRescuesPerRepo),
    ),
    absoluteMaxRescuesPerTask: Math.max(
      1,
      Math.min(caps.absoluteMaxRescuesPerTask, policy.absoluteMaxRescuesPerTask),
    ),
    maxTotalRecoveryActions: Math.max(
      1,
      Math.min(caps.maxTotalRecoveryActions, policy.defaultMaxTotalRecoveryActions),
    ),
  }
}

const TERMINAL_OR_ESCALATE_ACTIONS = new Set<AdaptiveRescueAction>([
  'isolate_cancel',
  'terminate_failed',
  'escalate_human',
])

/**
 * 按独立计数账本、所有者硬上限、故障类别自适应上限与有效进展历史裁决是否允许继续救援。
 */
export function evaluateAdaptiveRescueBudget(input: {
  readonly faultClass: AdaptiveFaultClass
  readonly faultFingerprint: string
  readonly history: readonly AdaptiveRescueHistoryEntry[]
  readonly ledger: IndependentBudgetLedger
  readonly ownerHardCaps: OwnerHardBudgetCaps
  readonly verifiedExperience: readonly VerifiedRecoveryExperienceStat[]
  readonly priority: TaskPriorityLevel
  readonly allowedProfilesCount: number
  readonly canSplitWorkflow: boolean
  readonly autonomyPreset?: AutonomyPreset
  readonly hasAdoptableCommit?: boolean
  readonly worktreeNeedsReset?: boolean
  readonly proposedAction?: AdaptiveRescueAction
  readonly proposedStrategyFingerprint?: string
  readonly modelRequestedMaxRescues?: number
  readonly config?: AdaptiveRescuePolicyConfig
}): AdaptiveBudgetDecision {
  const isHighAutonomy = input.autonomyPreset === 'high_autonomy'
  const config = input.config ?? DEFAULT_ADAPTIVE_RESCUE_POLICY
  const hardCaps = mergeOwnerHardCaps(input.ownerHardCaps, config)
  const totalCostUsd =
    input.ledger.cost_usd === null
      ? null
      : Number((input.ledger.cost_usd + input.ledger.inherited_cost_usd).toFixed(6))
  const totalTokens =
    input.ledger.tokens === null ? null : input.ledger.tokens + input.ledger.inherited_tokens
  const remainingCostUsd =
    hardCaps.maxCostUsd === null || totalCostUsd === null
      ? null
      : Number(Math.max(0, hardCaps.maxCostUsd - totalCostUsd).toFixed(6))
  const remainingTokens =
    hardCaps.maxTokens === null || totalTokens === null
      ? null
      : Math.max(0, hardCaps.maxTokens - totalTokens)
  const effectiveActiveDurationMs = input.ledger.active_execution_ms ?? input.ledger.elapsed_ms
  const remainingDurationMs =
    hardCaps.maxDurationMs === null
      ? null
      : Math.max(0, hardCaps.maxDurationMs - effectiveActiveDurationMs)
  const remainingCostRatio =
    hardCaps.maxCostUsd !== null && hardCaps.maxCostUsd > 0 && remainingCostUsd !== null
      ? remainingCostUsd / hardCaps.maxCostUsd
      : null

  const costUnobservable =
    hardCaps.maxCostUsd !== null &&
    totalCostUsd === null &&
    !(isHighAutonomy && hardCaps.maxTokens !== null && totalTokens !== null)
  const tokensUnobservable = hardCaps.maxTokens !== null && totalTokens === null
  const budgetUnobservable = costUnobservable || tokensUnobservable
  const zeroBudgetCap =
    (hardCaps.maxCostUsd !== null && hardCaps.maxCostUsd <= 0) ||
    (hardCaps.maxTokens !== null && hardCaps.maxTokens <= 0)
  const unobservableCap = zeroBudgetCap ? 0 : Math.max(0, config.maxUnobservableBudgetRescues ?? 1)
  const oscillation = detectOscillationCycle(input.history, input.faultFingerprint)

  const ranked = rankRecoveryStrategies({
    faultClass: input.faultClass,
    faultFingerprint: input.faultFingerprint,
    history: input.history,
    verifiedExperience: input.verifiedExperience,
    remainingCostRatio,
    priority: input.priority,
    allowedProfilesCount: input.allowedProfilesCount,
    canSplitWorkflow: input.canSplitWorkflow,
    ...(input.hasAdoptableCommit === undefined
      ? {}
      : { hasAdoptableCommit: input.hasAdoptableCommit }),
    ...(input.worktreeNeedsReset === undefined
      ? {}
      : { worktreeNeedsReset: input.worktreeNeedsReset }),
    budgetUnobservable,
    modelChoosesStrategy: isHighAutonomy,
    oscillatingActions: new Set(oscillation.oscillatingActions),
    config,
  })

  const totalIndependentActions =
    input.ledger.ci_reobserve_count +
    input.ledger.head_drift_count +
    input.ledger.code_rework_count +
    input.ledger.supervisory_rescue_count

  const effectiveRescuesUsed =
    input.ledger.supervisory_rescue_count + input.ledger.inherited_rescues
  const classCap =
    config.faultClassBudgets[input.faultClass]?.maxRescues ?? hardCaps.absoluteMaxRescuesPerTask
  const boundedClassCap = Math.min(hardCaps.absoluteMaxRescuesPerTask, classCap)
  // 模型请求上限只能收敛不能抬高所有者与故障类别的硬上限；预算不可观测时再收紧到保守上界
  const requestedOrClassCap =
    input.modelRequestedMaxRescues !== undefined && input.modelRequestedMaxRescues >= 1
      ? Math.min(boundedClassCap, input.modelRequestedMaxRescues)
      : boundedClassCap
  const effectiveCap = budgetUnobservable
    ? Math.min(requestedOrClassCap, unobservableCap)
    : requestedOrClassCap
  const remainingRescues = Math.max(0, effectiveCap - effectiveRescuesUsed)

  const rejectExhausted = (reason: string, exitCondition: string): AdaptiveBudgetDecision => ({
    kind: 'exhausted',
    reason,
    effective_cap: effectiveCap,
    remaining_rescues: 0,
    remaining_cost_usd: remainingCostUsd,
    remaining_tokens: remainingTokens,
    remaining_duration_ms: remainingDurationMs,
    total_independent_actions: totalIndependentActions,
    selection_rationale: reason,
    exit_condition: exitCondition,
    ranked_candidates: ranked,
  })

  if (!hardCaps.policyAvailable && input.proposedAction !== undefined) {
    return rejectExhausted(
      hardCaps.policyRevokedOrMissingReason ?? '缺少有效或未撤销的监督委托策略，拒绝越权续跑',
      'policy_missing_or_revoked',
    )
  }

  // 显式终结或升级人工作为干净退出始终允许在硬成本检查之前结算
  if (
    input.proposedAction !== undefined &&
    TERMINAL_OR_ESCALATE_ACTIONS.has(input.proposedAction)
  ) {
    return {
      kind: 'allow',
      reason: `允许执行明确退出动作 ${input.proposedAction}`,
      effective_cap: effectiveCap,
      remaining_rescues: remainingRescues,
      remaining_cost_usd: remainingCostUsd,
      remaining_tokens: remainingTokens,
      remaining_duration_ms: remainingDurationMs,
      total_independent_actions: totalIndependentActions,
      selection_rationale: `采用明确退出或人工升级策略 ${input.proposedAction}`,
      exit_condition: input.proposedAction,
      ranked_candidates: ranked,
    }
  }

  const softSignals: string[] = []

  if (isHighAutonomy && zeroBudgetCap && hardCaps.maxCostUsd !== null && hardCaps.maxCostUsd <= 0) {
    return rejectExhausted(
      `所有者配置的成本上限为 $${hardCaps.maxCostUsd.toFixed(4)}，无可用预算`,
      'owner_cost_cap_exceeded',
    )
  }
  if (isHighAutonomy && zeroBudgetCap && hardCaps.maxTokens !== null && hardCaps.maxTokens <= 0) {
    return rejectExhausted(
      `所有者配置的 token 上限为 ${hardCaps.maxTokens}，无可用预算`,
      'owner_token_cap_exceeded',
    )
  }

  if (costUnobservable && effectiveRescuesUsed >= unobservableCap) {
    if (isHighAutonomy) {
      softSignals.push(
        `预算观测提示：所有者配置了成本上限，但当前成本不可观测（已救援 ${effectiveRescuesUsed} 次，以可执行预算/token 约束为准）`,
      )
    } else {
      return rejectExhausted(
        '所有者配置了成本上限，但当前任务累计成本无法观测且已达到保守救援上界',
        'owner_cost_unobservable',
      )
    }
  }
  if (tokensUnobservable && effectiveRescuesUsed >= unobservableCap) {
    if (isHighAutonomy) {
      softSignals.push(
        `预算观测提示：所有者配置了 token 上限，但当前 token 不可观测（已救援 ${effectiveRescuesUsed} 次）`,
      )
    } else {
      return rejectExhausted(
        '所有者配置了 token 上限，但当前任务累计 token 无法观测且已达到保守救援上界',
        'owner_token_unobservable',
      )
    }
  }
  if (
    hardCaps.maxCostUsd !== null &&
    totalCostUsd !== null &&
    totalCostUsd >= hardCaps.maxCostUsd
  ) {
    return rejectExhausted(
      `累计成本 $${totalCostUsd.toFixed(4)} 已达到或超过所有者上限 $${hardCaps.maxCostUsd.toFixed(4)}`,
      'owner_cost_cap_exceeded',
    )
  }
  if (hardCaps.maxTokens !== null && totalTokens !== null && totalTokens >= hardCaps.maxTokens) {
    return rejectExhausted(
      `累计 token ${totalTokens} 已达到或超过所有者上限 ${hardCaps.maxTokens}`,
      'owner_token_cap_exceeded',
    )
  }
  if (
    typeof input.ledger.owner_hard_deadline_at === 'string' &&
    input.ledger.owner_hard_deadline_at.trim() !== ''
  ) {
    const deadlineMs = Date.parse(input.ledger.owner_hard_deadline_at)
    const currentMs = input.ledger.now_iso ? Date.parse(input.ledger.now_iso) : Number.NaN
    if (Number.isFinite(deadlineMs) && Number.isFinite(currentMs) && currentMs >= deadlineMs) {
      return rejectExhausted(
        `当前时刻 ${input.ledger.now_iso} 已超过所有者硬截止时间 ${input.ledger.owner_hard_deadline_at}`,
        'owner_hard_deadline_exceeded',
      )
    }
  }
  if (hardCaps.maxDurationMs !== null && effectiveActiveDurationMs >= hardCaps.maxDurationMs) {
    if (!isHighAutonomy || (hardCaps.explicitMaxDurationMs ?? null) !== null) {
      return rejectExhausted(
        `任务主动执行时长 ${effectiveActiveDurationMs}ms 已达到所有者时间上限 ${hardCaps.maxDurationMs}ms`,
        'owner_duration_cap_exceeded',
      )
    }
    softSignals.push(
      `经验时长提示：主动执行时长 ${effectiveActiveDurationMs}ms 已超过默认参考窗口 ${hardCaps.maxDurationMs}ms`,
    )
  }
  if (
    isHighAutonomy &&
    hardCaps.explicitMaxAttempts !== null &&
    hardCaps.explicitMaxAttempts !== undefined &&
    effectiveRescuesUsed >= hardCaps.explicitMaxAttempts
  ) {
    return rejectExhausted(
      `累计救援/尝试次数 ${effectiveRescuesUsed} 已达到所有者显式上限 ${hardCaps.explicitMaxAttempts}`,
      'owner_attempt_cap_exceeded',
    )
  }
  if (
    input.proposedAction === undefined &&
    input.ledger.repo_concurrent_rescues >= hardCaps.maxConcurrentRescuesPerRepo
  ) {
    return {
      kind: 'defer_concurrency',
      reason: `同仓库正在进行的天问监督救援已达并发上限 ${input.ledger.repo_concurrent_rescues}/${hardCaps.maxConcurrentRescuesPerRepo}`,
      effective_cap: effectiveCap,
      remaining_rescues: remainingRescues,
      remaining_cost_usd: remainingCostUsd,
      remaining_tokens: remainingTokens,
      remaining_duration_ms: remainingDurationMs,
      total_independent_actions: totalIndependentActions,
      selection_rationale: '并发受限顺延下一轮扫描',
      exit_condition: 'repo_concurrency_cap_deferred',
      ranked_candidates: ranked,
    }
  }
  if (totalIndependentActions >= hardCaps.maxTotalRecoveryActions) {
    if (isHighAutonomy) {
      softSignals.push(
        `经验阈值提示：累计独立恢复动作 ${totalIndependentActions} 已超过参考值 ${hardCaps.maxTotalRecoveryActions}（ci_reobserve=${input.ledger.ci_reobserve_count}, head_drift=${input.ledger.head_drift_count}, code_rework=${input.ledger.code_rework_count}, supervisory=${input.ledger.supervisory_rescue_count}）`,
      )
    } else {
      return rejectExhausted(
        `各独立恢复计数总和 ${totalIndependentActions} 已触及硬上限 ${hardCaps.maxTotalRecoveryActions}` +
          `（ci_reobserve=${input.ledger.ci_reobserve_count}, head_drift=${input.ledger.head_drift_count}, code_rework=${input.ledger.code_rework_count}, supervisory=${input.ledger.supervisory_rescue_count}）`,
        'total_recovery_actions_cap_exceeded',
      )
    }
  }
  if (effectiveRescuesUsed >= effectiveCap) {
    if (isHighAutonomy) {
      softSignals.push(
        `经验阈值提示：故障类别 ${input.faultClass} 累计救援 ${effectiveRescuesUsed} 已超过参考值 ${effectiveCap}（请优先选择未试过的策略或评估是否可恢复）`,
      )
    } else {
      return rejectExhausted(
        `故障类别 ${input.faultClass} 救援次数 ${effectiveRescuesUsed}/${effectiveCap} 已耗尽（继承=${input.ledger.inherited_rescues}，所有者硬上限=${hardCaps.absoluteMaxRescuesPerTask}）`,
        'adaptive_rescue_budget_exhausted',
      )
    }
  }

  if (oscillation.sustained) {
    if (isHighAutonomy) {
      softSignals.push(
        `震荡风险提示：检测到历史动作模式 (${oscillation.pattern ?? 'A→B→A→B'})，禁止继续重复振荡策略`,
      )
    } else {
      return rejectExhausted(
        `检测到持续故障震荡回环 (${oscillation.pattern ?? 'A→B→A→B'})，停止继续无进展循环`,
        'oscillation_cycle_detected',
      )
    }
  }
  if (
    oscillation.detected &&
    input.proposedAction !== undefined &&
    oscillation.oscillatingActions.includes(input.proposedAction)
  ) {
    return rejectExhausted(
      `策略 ${input.proposedAction} 触发 A→B→A 故障震荡 (${oscillation.pattern ?? 'A→B→A'})，停止该路径`,
      'oscillation_cycle_detected',
    )
  }

  if (input.proposedStrategyFingerprint !== undefined) {
    const sameStrategyNoProg = input.history.filter(
      (h) =>
        (h.strategy_fingerprint === input.proposedStrategyFingerprint ||
          (h.strategy_fingerprint === undefined &&
            h.fault_fingerprint === input.faultFingerprint &&
            h.action === input.proposedAction)) &&
        h.effective !== true,
    ).length
    const strategyCap = sameStrategyNoProgressCap(input.faultClass, input.proposedAction, config)
    if (sameStrategyNoProg >= strategyCap) {
      return rejectExhausted(
        `同一修复策略 ${input.proposedAction ?? ''} 已在当前指纹上连续失败 ${sameStrategyNoProg} 次且无有效进展`,
        'same_strategy_no_progress_limit',
      )
    }
  }

  let trailingNoProgress = 0
  for (let i = input.history.length - 1; i >= 0; i--) {
    const entry = input.history[i]
    if (entry === undefined || entry.effective === true) break
    trailingNoProgress += 1
  }
  const faultNoProgressEntries = input.history.filter(
    (h) => h.fault_fingerprint === input.faultFingerprint && h.effective !== true,
  )
  const lastFaultEntry = faultNoProgressEntries[faultNoProgressEntries.length - 1]
  if (input.proposedAction === undefined && lastFaultEntry !== undefined) {
    let trailingSameStrategy = 0
    for (let i = faultNoProgressEntries.length - 1; i >= 0; i--) {
      const e = faultNoProgressEntries[i]
      if (e === undefined || e.action !== lastFaultEntry.action) break
      trailingSameStrategy += 1
    }
    const declaredCap = lastFaultEntry.declared_max_rescue_attempts
    const trailingCap = sameStrategyNoProgressCap(input.faultClass, lastFaultEntry.action, config)
    if (
      trailingSameStrategy >= trailingCap &&
      declaredCap !== undefined &&
      faultNoProgressEntries.length >= declaredCap
    ) {
      if (isHighAutonomy) {
        softSignals.push(
          `策略饱和提示：策略 ${lastFaultEntry.action} 已连续无进展 ${trailingSameStrategy} 次，请改选其它未尝试策略`,
        )
      } else {
        return rejectExhausted(
          `同一策略 ${lastFaultEntry.action} 已在当前指纹连续无进展失败 ${trailingSameStrategy} 次并触达声明上限 ${declaredCap}`,
          'same_strategy_declared_cap_exhausted',
        )
      }
    }
  }
  if (trailingNoProgress >= config.maxConsecutiveNoProgressDistinct) {
    if (isHighAutonomy) {
      softSignals.push(
        `连续无进展提示：已连续尝试 ${trailingNoProgress} 次救援无真实进展（参考值 ${config.maxConsecutiveNoProgressDistinct}）`,
      )
    } else {
      return rejectExhausted(
        `已连续尝试 ${trailingNoProgress} 次不同救援方案仍无真实进展（上限 ${config.maxConsecutiveNoProgressDistinct}）`,
        'consecutive_no_progress_limit',
      )
    }
  }

  const availableNonExhausted = ranked.filter((item) => !item.already_exhausted)
  if (availableNonExhausted.length === 0) {
    if (isHighAutonomy) {
      softSignals.push('all_applicable_strategies_exhausted')
      if (input.proposedAction !== undefined) {
        return rejectExhausted(
          '当前故障下全部适用恢复策略已尝试且无新进展，请使用 terminate_failed 诚实终结任务',
          'all_applicable_strategies_exhausted',
        )
      }
    } else {
      return rejectExhausted(
        '当前故障指纹下已无可尝试的未耗尽恢复路径',
        'no_feasible_strategy_remaining',
      )
    }
  }

  const topCandidate = availableNonExhausted[0]
  const allExhaustedHighAutonomy = isHighAutonomy && availableNonExhausted.length === 0
  return {
    kind: 'allow',
    reason: allExhaustedHighAutonomy
      ? '全部已授权适用策略均已尝试且无新事实，建议提议 terminate_failed 诚实终结任务（高自治三条底线外仅保留经验软信号）'
      : isHighAutonomy
        ? '在当前授权和预算内，依据已知事实选择尚可尝试且能新增证据的策略'
        : topCandidate === undefined
          ? '在所有者预算内允许继续监督恢复'
          : `优先推荐 ${topCandidate.action}（${topCandidate.reason}），剩余救援额度 ${remainingRescues}/${effectiveCap}`,
    effective_cap: effectiveCap,
    remaining_rescues: remainingRescues,
    remaining_cost_usd: remainingCostUsd,
    remaining_tokens: remainingTokens,
    remaining_duration_ms: remainingDurationMs,
    total_independent_actions: totalIndependentActions,
    selection_rationale: allExhaustedHighAutonomy
      ? 'all_applicable_strategies_exhausted：所有适用非终结策略均无进展，交由天问核实是否诚实终结 (terminate_failed)'
      : isHighAutonomy
        ? `当前故障初步归类：${input.faultClass}。候选按名称排列，不代表优先级。以证据判断何时等、继续或改变方案。`
        : topCandidate === undefined
          ? '预算可用'
          : `故障类=${input.faultClass}，优先候选=${topCandidate.action}（${topCandidate.reason}）`,
    exit_condition: isHighAutonomy
      ? '仅受三条硬底线约束：所有者显式总预算/截止期、策略撤销或越权/must_stop 红线、所有者取消；已证明无效策略禁止重复'
      : `停机条件：累计救援达到 ${effectiveCap}、同策略失败 ${config.maxSameStrategyNoProgress} 次、连续无进展 ${config.maxConsecutiveNoProgressDistinct} 次或触达成本/时间上限`,
    ranked_candidates: ranked,
    ...(softSignals.length > 0 ? { soft_signals: softSignals } : {}),
  }
}

function normalizeAcceptanceText(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ')
}

function computeReachability(
  keys: readonly string[],
  depsByKey: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, ReadonlySet<string>> | null {
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const key of keys) {
    inDegree.set(key, 0)
    dependents.set(key, [])
  }
  for (const key of keys) {
    for (const dep of depsByKey.get(key) ?? []) {
      inDegree.set(key, (inDegree.get(key) ?? 0) + 1)
      dependents.get(dep)?.push(key)
    }
  }
  const queue: string[] = []
  for (const [key, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(key)
  }
  const topo: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    topo.push(cur)
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1
      inDegree.set(next, nextDeg)
      if (nextDeg === 0) queue.push(next)
    }
  }
  if (topo.length !== keys.length) return null

  const ancestors = new Map<string, Set<string>>()
  for (const key of topo) {
    const set = new Set<string>()
    for (const dep of depsByKey.get(key) ?? []) {
      set.add(dep)
      for (const anc of ancestors.get(dep) ?? []) {
        set.add(anc)
      }
    }
    ancestors.set(key, set)
  }
  return ancestors
}

/**
 * 校验受控任务重规划 / 拆分方案（Control Plane 强校验）：
 *   1. 1..6 个不重名子票、合法相对 scope_paths、落在父 workflow scope_paths 内、不命中保护路径；
 *   2. 依赖 DAG 无环（支持无环多依赖扇入汇合，物化时确定性集成各依赖分支）；
 *   3. 严格保留全部父任务验收条目（sub_tickets[].acceptance 并集必须逐条覆盖 parentAcceptance）；
 *   4. 图内可并行执行的子票（互不可达）之间 scope_paths 严格无写入重叠。
 */
export function validateControlledReplanSpec(input: {
  readonly spec: ReplanSpecInput
  readonly parentAcceptance: readonly string[]
  readonly parentWorkflowScopePaths: readonly string[]
  readonly protectedPaths: readonly string[]
}): Result<ValidatedControlledReplan> {
  if (input.spec.sub_tickets.length === 0 || input.spec.sub_tickets.length > 6) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `ACCEPTANCE_OR_SPEC_INVALID(${'INVALID_SUB_TICKETS'}): sub_tickets 必须为 1..6 个`,
      ),
    )
  }

  const keys = new Set<string>()
  const unionScopes = new Set<string>()
  const normalizedSubs: (ReplanSubTicketInput & {
    readonly scope_paths: readonly string[]
    readonly acceptance: readonly string[]
    readonly depends_on: readonly string[]
  })[] = []

  for (const sub of input.spec.sub_tickets) {
    const key = sub.key.trim()
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(key) || keys.has(key)) {
      return err(
        makeError('SCHEMA_VIOLATION', `INVALID_SUB_TICKETS: 子票 key 非法或重复 (${sub.key})`),
      )
    }
    keys.add(key)

    if (sub.scope_paths.length === 0) {
      return err(makeError('SCHEMA_VIOLATION', `INVALID_SUB_TICKETS: 子票 ${key} 缺少 scope_paths`))
    }
    const subScopes: string[] = []
    for (const rawPath of sub.scope_paths) {
      const cleaned = stripScopePathTrailingSlashes(rawPath.trim())
      if (!isRelativeScopePath(cleaned) || (cleaned === '*' && rawPath.trim() !== '*')) {
        return err(
          makeError('SCHEMA_VIOLATION', `SCOPE_OUT_OF_BOUNDS: 子票 ${key} 含非法路径 ${rawPath}`),
        )
      }
      if (!input.parentWorkflowScopePaths.some((allowed) => pureScopeAllows(allowed, cleaned))) {
        return err(
          makeError(
            'PERMISSION_DENIED',
            `SCOPE_OUT_OF_BOUNDS: 子票 ${key} 的路径 ${cleaned} 超出父工作流范围 [${input.parentWorkflowScopePaths.join(', ')}]`,
          ),
        )
      }
      if (input.protectedPaths.some((pat) => matchesProtectedPath(cleaned, pat))) {
        return err(
          makeError(
            'PERMISSION_DENIED',
            `PROTECTED_PATH_TOUCHED: 子票 ${key} 命中受保护/敏感路径 ${cleaned}`,
          ),
        )
      }
      if (!subScopes.includes(cleaned)) subScopes.push(cleaned)
      unionScopes.add(cleaned)
    }

    const cleanedAcceptance = sub.acceptance.map((a) => a.trim()).filter((a) => a.length > 0)
    if (cleanedAcceptance.length === 0) {
      return err(
        makeError('SCHEMA_VIOLATION', `INVALID_SUB_TICKETS: 子票 ${key} 缺少有效 acceptance 条目`),
      )
    }
    const deps = [...new Set(sub.depends_on.map((d) => d.trim()).filter((d) => d.length > 0))]
    if (deps.includes(key)) {
      return err(makeError('SCHEMA_VIOLATION', `DAG_CYCLE: 子票 ${key} 不能依赖自身`))
    }
    normalizedSubs.push({
      ...sub,
      key,
      title: sub.title.trim(),
      scope_paths: subScopes,
      acceptance: cleanedAcceptance,
      depends_on: deps,
    })
  }

  const depsByKey = new Map<string, readonly string[]>()
  for (const sub of normalizedSubs) {
    for (const dep of sub.depends_on) {
      if (!keys.has(dep)) {
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `INVALID_SUB_TICKETS: 子票 ${sub.key} 依赖了不存在的键 ${dep}`,
          ),
        )
      }
    }
    depsByKey.set(sub.key, sub.depends_on)
  }

  const ancestors = computeReachability(
    normalizedSubs.map((s) => s.key),
    depsByKey,
  )
  if (ancestors === null) {
    return err(makeError('SCHEMA_VIOLATION', 'DAG_CYCLE: 重规划子票依赖存在环形依赖'))
  }

  // 允许无环多依赖扇入汇合，具体集成顺序与冲突检测交由工作流物化阶段确定性执行

  // 图内可并行执行的节点（互不可达）之间禁止写入范围重叠，防止并发冲突与重复修改
  for (let i = 0; i < normalizedSubs.length; i++) {
    const left = normalizedSubs[i]
    if (left === undefined) continue
    for (let j = i + 1; j < normalizedSubs.length; j++) {
      const right = normalizedSubs[j]
      if (right === undefined) continue
      const ordered =
        Boolean(ancestors.get(left.key)?.has(right.key)) ||
        Boolean(ancestors.get(right.key)?.has(left.key))
      if (ordered) continue
      const overlaps = left.scope_paths.some((lp) =>
        right.scope_paths.some((rp) => scopePathsOverlap(lp, rp)),
      )
      if (overlaps) {
        return err(
          makeError(
            'CONFLICT',
            `PARALLEL_SPLIT_WRITE_CONFLICT: 可并行子票 ${left.key} 与 ${right.key} 写入 scope_paths 存在重叠`,
          ),
        )
      }
    }
  }

  // 严格校验不丢失任一父任务 acceptance
  const subAcceptanceTexts = normalizedSubs.flatMap((s) =>
    s.acceptance.map((item) => normalizeAcceptanceText(item)),
  )
  const missingParentItems: string[] = []
  const coveredParent: string[] = []
  for (const rawParentItem of input.parentAcceptance) {
    const trimmed = rawParentItem.trim()
    if (trimmed === '') continue
    const norm = normalizeAcceptanceText(trimmed)
    const isCovered = subAcceptanceTexts.some(
      (subNorm) => subNorm === norm || subNorm.includes(norm),
    )
    if (!isCovered) {
      missingParentItems.push(trimmed)
    } else {
      coveredParent.push(trimmed)
    }
  }
  if (missingParentItems.length > 0) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `ACCEPTANCE_LOST: 重规划遗漏父任务验收条目 [${missingParentItems.join(' | ')}]`,
      ),
    )
  }

  return ok({
    reason: input.spec.reason.trim(),
    sub_tickets: normalizedSubs,
    union_scope_paths: [...unionScopes],
    covered_parent_acceptance: coveredParent,
  })
}

export interface ReplanBudgetInheritance {
  readonly root_task_id: string
  readonly root_workflow_id: string | null
  readonly inherited_cost_usd: number
  readonly inherited_tokens: number
  readonly inherited_rescues: number
  readonly strategy_fingerprint: string
}

export function readReplanBudgetInheritance(handoff: unknown): ReplanBudgetInheritance | null {
  const root =
    handoff !== null && typeof handoff === 'object' && !Array.isArray(handoff)
      ? (handoff as Record<string, unknown>)
      : null
  const raw =
    root?.replan_budget_inheritance !== null &&
    typeof root?.replan_budget_inheritance === 'object' &&
    !Array.isArray(root?.replan_budget_inheritance)
      ? (root.replan_budget_inheritance as Record<string, unknown>)
      : null
  if (raw === null || typeof raw.root_task_id !== 'string') return null
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    root_task_id: raw.root_task_id,
    root_workflow_id: typeof raw.root_workflow_id === 'string' ? raw.root_workflow_id : null,
    inherited_cost_usd: Math.max(0, num(raw.inherited_cost_usd) ?? 0),
    inherited_tokens: Math.max(0, num(raw.inherited_tokens) ?? 0),
    inherited_rescues: Math.max(0, num(raw.inherited_rescues) ?? 0),
    strategy_fingerprint:
      typeof raw.strategy_fingerprint === 'string' ? raw.strategy_fingerprint : '',
  }
}

export function deriveOwnerHardBudgetCaps(input: {
  readonly allPolicies: readonly DelegationPolicyVersion[]
  readonly now: string
  readonly taskMaxAttempts: number
  readonly config?: AdaptiveRescuePolicyConfig
}): OwnerHardBudgetCaps {
  const cfg = input.config ?? DEFAULT_ADAPTIVE_RESCUE_POLICY
  const activePolicies = filterActiveDelegationPolicies(input.allPolicies, input.now)
  const matchingRules = activePolicies
    .flatMap((p) => p.rules)
    .filter(
      (r) =>
        r.mode === 'delegated' &&
        (r.actions.includes('supervisor_recovery') || r.actions.includes('*')),
    )

  if (matchingRules.length === 0) {
    return {
      maxCostUsd: null,
      maxTokens: null,
      maxAttempts: input.taskMaxAttempts,
      maxDurationMs: cfg.defaultMaxDurationMs,
      maxConcurrentRescuesPerRepo: cfg.defaultMaxConcurrentRescuesPerRepo,
      absoluteMaxRescuesPerTask: cfg.absoluteMaxRescuesPerTask,
      maxTotalRecoveryActions: cfg.defaultMaxTotalRecoveryActions,
      policyAvailable: false,
      policyRevokedOrMissingReason: input.allPolicies.some((p) => p.revoked_at !== undefined)
        ? '监督委托策略已被所有者撤销，停止自动续跑并交由人工处理'
        : '缺少有效 supervisor_recovery 委托策略，停止自动续跑并交由人工处理',
    }
  }

  const supRules = matchingRules.filter((r) => r.actions.includes('supervisor_recovery'))
  const sourceRules = supRules.length > 0 ? supRules : matchingRules

  let minCost: number | null = null
  let minTokens: number | null = null
  let maxRuleAttempts: number | null = null
  for (const r of sourceRules) {
    if (r.budget_limits.max_cost_usd !== undefined) {
      minCost =
        minCost === null
          ? r.budget_limits.max_cost_usd
          : Math.min(minCost, r.budget_limits.max_cost_usd)
    }
    if (r.budget_limits.max_tokens !== undefined) {
      minTokens =
        minTokens === null
          ? r.budget_limits.max_tokens
          : Math.min(minTokens, r.budget_limits.max_tokens)
    }
    if (r.budget_limits.max_attempts !== undefined) {
      maxRuleAttempts =
        maxRuleAttempts === null
          ? r.budget_limits.max_attempts
          : Math.max(maxRuleAttempts, r.budget_limits.max_attempts)
    }
  }

  return {
    maxCostUsd: minCost,
    maxTokens: minTokens,
    maxAttempts: maxRuleAttempts ?? input.taskMaxAttempts,
    explicitMaxAttempts: maxRuleAttempts,
    maxDurationMs: cfg.defaultMaxDurationMs,
    explicitMaxDurationMs: null,
    maxConcurrentRescuesPerRepo: cfg.defaultMaxConcurrentRescuesPerRepo,
    absoluteMaxRescuesPerTask: cfg.absoluteMaxRescuesPerTask,
    maxTotalRecoveryActions: cfg.defaultMaxTotalRecoveryActions,
    policyAvailable: true,
  }
}

/** 判断委托规则是否约束根工作流执行/监督总尝试次数，避免把局部动作/扩圈重试上限误作全局封顶。 */
export function isRootExecutionAttemptRule(
  rule: DelegationPolicyVersion['rules'][number],
): boolean {
  if (rule.mode !== 'delegated') return false
  const actions = Array.isArray(rule.actions) ? rule.actions : []
  const selectors = Array.isArray(rule.resource_selectors) ? rule.resource_selectors : []
  const kinds = Array.isArray(rule.decision_kinds) ? rule.decision_kinds : []
  return (
    (actions.includes('*') && selectors.includes('*')) ||
    actions.includes('supervisor_recovery') ||
    actions.includes('ticket_stage') ||
    kinds.includes('budget')
  )
}

/** 提取仓库当前有效委托策略中由所有者显式配置的最大尝试次数（未设置返回 null，不强加默认封顶）。 */
export function deriveRepoExplicitMaxAttempts(
  allPolicies: readonly DelegationPolicyVersion[],
  now: string,
): number | null {
  const activePolicies = filterActiveDelegationPolicies(allPolicies, now)
  const delegatedRules = activePolicies
    .flatMap((p) => (Array.isArray(p.rules) ? p.rules : []))
    .filter((r) => isRootExecutionAttemptRule(r))
  let maxRuleAttempts: number | null = null
  for (const r of delegatedRules) {
    const budget = r.budget_limits as
      | DelegationPolicyVersion['rules'][number]['budget_limits']
      | undefined
    if (budget?.max_attempts !== undefined) {
      maxRuleAttempts =
        maxRuleAttempts === null
          ? budget.max_attempts
          : Math.max(maxRuleAttempts, budget.max_attempts)
    }
  }
  return maxRuleAttempts
}

export const OWNER_BUDGET_EXHAUSTED_PREFIX = 'OWNER_BUDGET_EXHAUSTED:'

export interface RepoOwnerBudgetCaps {
  readonly maxCostUsd: number | null
  readonly maxTokens: number | null
  readonly explicitMaxAttempts?: number | null
  readonly hardDeadlineAt?: string | null
  readonly policyRevokedWithoutActive?: boolean
  readonly budgetedPolicyRevokedWithoutActive?: boolean
}

export type OwnerBudgetGateResult =
  | { readonly exhausted: false }
  | {
      readonly exhausted: true
      readonly dimension:
        | 'cost_usd'
        | 'tokens'
        | 'attempts'
        | 'deadline'
        | 'unobservable_cost'
        | 'unobservable_tokens'
      readonly detail: string
    }

/** 返回仓库是否配置了任何需要控制面在派发前执行硬检查或预留的所有者预算边界。 */
export function hasExplicitOwnerBudgetCap(caps: RepoOwnerBudgetCaps): boolean {
  return (
    caps.maxCostUsd !== null ||
    caps.maxTokens !== null ||
    (caps.explicitMaxAttempts ?? null) !== null ||
    (caps.hardDeadlineAt ?? null) !== null
  )
}

/** 提取仓库当前有效委托策略中由所有者显式配置的总预算上限（未设置时返回 null，不强加默认封顶）。 */
export function deriveRepoOwnerBudgetCaps(
  allPolicies: readonly DelegationPolicyVersion[],
  now: string,
  options?: { readonly hardDeadlineAt?: string | null },
): RepoOwnerBudgetCaps {
  const activePolicies = filterActiveDelegationPolicies(allPolicies, now)
  const delegatedRules = activePolicies
    .flatMap((p) => (Array.isArray(p.rules) ? p.rules : []))
    .filter((r) => r.mode === 'delegated')
  let minCost: number | null = null
  let minTokens: number | null = null
  for (const r of delegatedRules) {
    const budget = r.budget_limits as
      | DelegationPolicyVersion['rules'][number]['budget_limits']
      | undefined
    if (budget?.max_cost_usd !== undefined) {
      minCost = minCost === null ? budget.max_cost_usd : Math.min(minCost, budget.max_cost_usd)
    }
    if (budget?.max_tokens !== undefined) {
      minTokens = minTokens === null ? budget.max_tokens : Math.min(minTokens, budget.max_tokens)
    }
  }
  const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(allPolicies, now)
  const rawDeadline = options?.hardDeadlineAt?.trim() ?? ''
  const hardDeadlineAt = rawDeadline === '' ? null : rawDeadline
  const policyRevokedWithoutActive =
    allPolicies.length > 0 &&
    delegatedRules.length === 0 &&
    allPolicies.some((p) => p.revoked_at !== undefined)
  const budgetedPolicyRevokedWithoutActive =
    policyRevokedWithoutActive &&
    allPolicies.some(
      (p) =>
        p.revoked_at !== undefined &&
        (Array.isArray(p.rules) ? p.rules : []).some((r) => {
          const budget = r.budget_limits as
            | DelegationPolicyVersion['rules'][number]['budget_limits']
            | undefined
          return (
            budget?.max_cost_usd !== undefined ||
            budget?.max_tokens !== undefined ||
            budget?.max_attempts !== undefined
          )
        }),
    )
  return {
    maxCostUsd: minCost,
    maxTokens: minTokens,
    explicitMaxAttempts,
    hardDeadlineAt,
    policyRevokedWithoutActive,
    budgetedPolicyRevokedWithoutActive,
  }
}

/**
 * 派发前判定根工作流累计消耗（含未知用量、显式尝试上限与显式截止时间）是否达到所有者硬上限；
 * 当所有者同时配置且仅配置可观测 `max_tokens` 时允许在无 `cost_usd` 的订阅席位上按 token 上限执行，
 * 否则对未知费用或未知 token 均不记为零，拒绝静默超支。
 */
export function evaluateOwnerBudgetGate(
  caps: RepoOwnerBudgetCaps,
  usage: {
    readonly knownCostUsd: number
    readonly hasObservableCost: boolean
    readonly hasUnobservableCost?: boolean
    readonly knownTokens: number
    readonly hasObservableTokens: boolean
    readonly hasUnobservableTokens?: boolean
    readonly knownAttempts?: number
    readonly rawAttempts?: number
    readonly activeReservedCostUsd?: number
    readonly activeReservedTokens?: number
  },
  nowIso?: string,
): OwnerBudgetGateResult {
  if (caps.hardDeadlineAt !== undefined && caps.hardDeadlineAt !== null && nowIso !== undefined) {
    const deadlineMs = Date.parse(caps.hardDeadlineAt)
    const nowMs = Date.parse(nowIso)
    if (Number.isFinite(deadlineMs) && Number.isFinite(nowMs) && nowMs >= deadlineMs) {
      return {
        exhausted: true,
        dimension: 'deadline',
        detail: `当前时间 ${nowIso} 已达到所有者显式截止时间 ${caps.hardDeadlineAt}`,
      }
    }
  }
  const effectiveAttempts = usage.knownAttempts ?? 0
  if (
    caps.explicitMaxAttempts !== undefined &&
    caps.explicitMaxAttempts !== null &&
    effectiveAttempts >= caps.explicitMaxAttempts
  ) {
    const rawSuffix =
      usage.rawAttempts !== undefined && usage.rawAttempts > effectiveAttempts
        ? `（原始派发 ${usage.rawAttempts} 次）`
        : ''
    return {
      exhausted: true,
      dimension: 'attempts',
      detail: `原始工作流累计尝试 ${effectiveAttempts} 次${rawSuffix}已达到所有者显式上限 ${caps.explicitMaxAttempts}`,
    }
  }

  const observableTokenFallbackValid =
    caps.maxTokens !== null &&
    usage.hasUnobservableTokens !== true &&
    usage.knownTokens < caps.maxTokens
  const observableCostFallbackValid =
    caps.maxCostUsd !== null &&
    usage.hasUnobservableCost !== true &&
    usage.knownCostUsd < caps.maxCostUsd

  if (caps.maxCostUsd !== null) {
    if (usage.hasUnobservableCost === true && !observableTokenFallbackValid) {
      return {
        exhausted: true,
        dimension: 'unobservable_cost',
        detail:
          caps.maxTokens !== null
            ? '原始工作流存在成本不可观测阶段且替代 max_tokens 预算已耗尽或不可观测，禁止将未知费用记为零继续派发'
            : '原始工作流存在成本不可观测阶段且未配置可观测的 max_tokens 替代预算，禁止将未知费用记为零继续派发；请补充 --max-tokens 或使用可计费路由',
      }
    }
    if (usage.hasObservableCost && usage.knownCostUsd >= caps.maxCostUsd) {
      return {
        exhausted: true,
        dimension: 'cost_usd',
        detail: `原始工作流累计花费 $${usage.knownCostUsd.toFixed(4)} 已达到所有者总预算上限 $${caps.maxCostUsd.toFixed(4)}`,
      }
    }
  }

  if (caps.maxTokens !== null) {
    if (usage.hasUnobservableTokens === true && !observableCostFallbackValid) {
      return {
        exhausted: true,
        dimension: 'unobservable_tokens',
        detail:
          '原始工作流存在 token 不可观测阶段且未配置有效的可观测成本上限，禁止将未知用量记为零继续派发',
      }
    }
    if (usage.hasObservableTokens && usage.knownTokens >= caps.maxTokens) {
      return {
        exhausted: true,
        dimension: 'tokens',
        detail: `原始工作流累计 token ${usage.knownTokens} 已达到所有者总预算上限 ${caps.maxTokens}`,
      }
    }
  }
  return { exhausted: false }
}
