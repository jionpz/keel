/**
 * Control Plane 统一运行态自治能力解析器（B3 单一事实源）。
 *
 * 将原本散落在 25+ 个控制面文件中的 `autonomy_preset === 'high_autonomy'` 字符串判断、
 * 重复的 `SELECT autonomy_preset FROM repo` 查询、重复的切片扩展计算与分裂的撤销拦截逻辑，
 * 统一收口为显式、可审计的能力契约与纯函数原语。
 *
 * 硬性安全不变量：
 * - 所有动作/决策授权仍严格以有效 `managed_delegation_policy` 与显式仓库护栏为准，预设本身绝不授予免审权限；
 * - 带预算委托策略被撤销且无有效替代版本时，一律阻断自动派发与恢复，不区分预设；
 * - 任何委托策略被撤销且无有效替代版本时，一律阻断自动接单、自动返工与自动恢复。
 */

import type { PoolClient } from 'pg'
import { type AutonomyPreset, DEFAULT_AUTONOMY_PRESET } from '../../shared/redline-policy.js'

export interface AutonomyRuntimeCapabilities {
  readonly preset: AutonomyPreset
  /** 是否允许在显式 owner max_attempts 约束内自动按步长扩展任务内部切片上限。 */
  readonly autoExtendAttempts: boolean
  /** 非业务技术限额是否优先进入受控冷却/干净终结，而非长期阻塞人工。 */
  readonly autoCooldownNonBusiness: boolean
  /** 是否启用 CI / PR 评审 / head drift / spec 补充 / 根验证的受控持续返工与恢复。 */
  readonly autoReworkAndRootRecovery: boolean
  /** 是否允许在所有者 default_scope_paths 与有效 DelegationPolicy 内就地扩圈（隔离 worktree 串行合并）。 */
  readonly allowInPlaceScopeExpansion: boolean
  /** 是否将经验救援阈值（时长/次数）降为软信号，仅受所有者硬预算与策略耗尽约束。 */
  readonly softEmpiricalRescueLimits: boolean
  /** 是否在事实变化时持续允许对 WAITING_HUMAN 进行确定性复查（仍守卫人工确认）。 */
  readonly unboundedDeterministicRecheck: boolean
  /** 是否对敏感代码路径强制要求有效 elevated_review_profile。 */
  readonly enforceSensitiveCodeElevatedReview: boolean
  /** 是否启用基于剩余所有者预算的天问多模型故障转移策略。 */
  readonly adaptiveFailoverPolicy: boolean
  /** 成本不可观测但显式 max_tokens 可观测时是否允许以 token 预算作为安全兜底。 */
  readonly tokenFallbackForCostBudget: boolean
}

const CONSERVATIVE_CAPABILITIES: AutonomyRuntimeCapabilities = Object.freeze({
  preset: 'conservative',
  autoExtendAttempts: false,
  autoCooldownNonBusiness: false,
  autoReworkAndRootRecovery: false,
  allowInPlaceScopeExpansion: false,
  softEmpiricalRescueLimits: false,
  unboundedDeterministicRecheck: false,
  enforceSensitiveCodeElevatedReview: false,
  adaptiveFailoverPolicy: false,
  tokenFallbackForCostBudget: false,
})

const HIGH_AUTONOMY_CAPABILITIES: AutonomyRuntimeCapabilities = Object.freeze({
  preset: 'high_autonomy',
  autoExtendAttempts: true,
  autoCooldownNonBusiness: true,
  autoReworkAndRootRecovery: true,
  allowInPlaceScopeExpansion: true,
  softEmpiricalRescueLimits: true,
  unboundedDeterministicRecheck: true,
  enforceSensitiveCodeElevatedReview: true,
  adaptiveFailoverPolicy: true,
  tokenFallbackForCostBudget: true,
})

export function normalizeAutonomyPreset(raw: string | null | undefined): AutonomyPreset {
  return raw === 'high_autonomy' ? 'high_autonomy' : DEFAULT_AUTONOMY_PRESET
}

/** 将仓库自治预设解析为不可变运行态能力对象。 */
export function resolveAutonomyRuntimeCapabilities(
  preset: AutonomyPreset | string | null | undefined,
): AutonomyRuntimeCapabilities {
  return normalizeAutonomyPreset(preset) === 'high_autonomy'
    ? HIGH_AUTONOMY_CAPABILITIES
    : CONSERVATIVE_CAPABILITIES
}

/** 在控制面事务内读取指定仓库的运行态自治能力。 */
export async function readRepoAutonomyCapabilitiesInTx(
  c: PoolClient,
  repoId: string,
): Promise<AutonomyRuntimeCapabilities> {
  const row = (
    await c.query<{ autonomy_preset: string }>('SELECT autonomy_preset FROM repo WHERE id=$1', [
      repoId,
    ])
  ).rows[0]
  return resolveAutonomyRuntimeCapabilities(row?.autonomy_preset)
}

export const DEFAULT_ATTEMPT_SLICE_STEP = 4

/**
 * 计算任务切片自动扩展后的下一个 `max_attempts`（纯函数）。
 *
 * - 未达当前切片上限时返回 `null`（无需修改）；
 * - 未开启 `autoExtendAttempts` 时返回 `null`；
 * - 若配置了显式 `remainingExplicitAttempts` 且 `<= 0`，严格尊重所有者封顶返回 `null`。
 */
export function computeNextAttemptSlice(input: {
  readonly attempts: number
  readonly maxAttempts: number
  readonly remainingExplicitAttempts: number | null
  readonly allowAutoExtend: boolean
  readonly step?: number
}): number | null {
  if (input.attempts < input.maxAttempts) return null
  if (!input.allowAutoExtend) return null
  if (input.remainingExplicitAttempts !== null && input.remainingExplicitAttempts <= 0) {
    return null
  }
  const step = Math.max(1, Math.trunc(input.step ?? DEFAULT_ATTEMPT_SLICE_STEP))
  const desired = Math.max(input.maxAttempts, input.attempts + step)
  const next =
    input.remainingExplicitAttempts === null
      ? desired
      : Math.min(desired, input.attempts + input.remainingExplicitAttempts)
  return next > input.maxAttempts ? next : null
}

/** 统一撤销门禁（派发/规划层）：带预算委托策略被撤销且无有效替代时，不分预设一律阻断。 */
export function isBudgetedPolicyRevocationBlocked(caps: {
  readonly budgetedPolicyRevokedWithoutActive?: boolean
}): boolean {
  return caps.budgetedPolicyRevokedWithoutActive === true
}

/** 统一撤销门禁（自治接单/返工/恢复层）：任一委托策略被撤销且无有效替代时，不分预设一律阻断。 */
export function isAnyPolicyRevocationBlocked(caps: {
  readonly policyRevokedWithoutActive?: boolean
  readonly budgetedPolicyRevokedWithoutActive?: boolean
}): boolean {
  return (
    caps.policyRevokedWithoutActive === true || caps.budgetedPolicyRevokedWithoutActive === true
  )
}
