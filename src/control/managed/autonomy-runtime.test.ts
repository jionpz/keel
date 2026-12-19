/** 统一运行态自治能力解析器与切片/撤销原语单元测试。 */

import { describe, expect, it } from 'vitest'
import {
  computeNextAttemptSlice,
  isAnyPolicyRevocationBlocked,
  isBudgetedPolicyRevocationBlocked,
  normalizeAutonomyPreset,
  resolveAutonomyRuntimeCapabilities,
} from './autonomy-runtime.js'

describe('autonomy-runtime 统一运行态自治能力', () => {
  it('默认回退为 conservative，仅显式 high_autonomy 开启高自治能力集合', () => {
    expect(normalizeAutonomyPreset(undefined)).toBe('conservative')
    expect(normalizeAutonomyPreset(null)).toBe('conservative')
    expect(normalizeAutonomyPreset('unknown')).toBe('conservative')
    expect(normalizeAutonomyPreset('high_autonomy')).toBe('high_autonomy')

    const cons = resolveAutonomyRuntimeCapabilities('conservative')
    expect(cons.preset).toBe('conservative')
    expect(cons.autoExtendAttempts).toBe(false)
    expect(cons.autoCooldownNonBusiness).toBe(false)
    expect(cons.autoReworkAndRootRecovery).toBe(false)
    expect(cons.allowInPlaceScopeExpansion).toBe(false)
    expect(cons.softEmpiricalRescueLimits).toBe(false)
    expect(cons.unboundedDeterministicRecheck).toBe(false)
    expect(cons.enforceSensitiveCodeElevatedReview).toBe(false)
    expect(cons.adaptiveFailoverPolicy).toBe(false)
    expect(cons.tokenFallbackForCostBudget).toBe(false)

    const high = resolveAutonomyRuntimeCapabilities('high_autonomy')
    expect(high.preset).toBe('high_autonomy')
    expect(high.autoExtendAttempts).toBe(true)
    expect(high.autoCooldownNonBusiness).toBe(true)
    expect(high.autoReworkAndRootRecovery).toBe(true)
    expect(high.allowInPlaceScopeExpansion).toBe(true)
    expect(high.softEmpiricalRescueLimits).toBe(true)
    expect(high.unboundedDeterministicRecheck).toBe(true)
    expect(high.enforceSensitiveCodeElevatedReview).toBe(true)
    expect(high.adaptiveFailoverPolicy).toBe(true)
    expect(high.tokenFallbackForCostBudget).toBe(true)
  })

  it('computeNextAttemptSlice 严格遵守自动扩展开关与显式所有者上限', () => {
    // 未达上限不扩展
    expect(
      computeNextAttemptSlice({
        attempts: 3,
        maxAttempts: 5,
        remainingExplicitAttempts: null,
        allowAutoExtend: true,
      }),
    ).toBeNull()

    // 未开启自动扩展返回 null
    expect(
      computeNextAttemptSlice({
        attempts: 5,
        maxAttempts: 5,
        remainingExplicitAttempts: 10,
        allowAutoExtend: false,
      }),
    ).toBeNull()

    // 无显式上限时按默认步长 4 扩展
    expect(
      computeNextAttemptSlice({
        attempts: 5,
        maxAttempts: 5,
        remainingExplicitAttempts: null,
        allowAutoExtend: true,
      }),
    ).toBe(9)

    // 受显式剩余配额截断
    expect(
      computeNextAttemptSlice({
        attempts: 5,
        maxAttempts: 5,
        remainingExplicitAttempts: 2,
        allowAutoExtend: true,
      }),
    ).toBe(7)

    // 显式配额耗尽严格返回 null
    expect(
      computeNextAttemptSlice({
        attempts: 5,
        maxAttempts: 5,
        remainingExplicitAttempts: 0,
        allowAutoExtend: true,
      }),
    ).toBeNull()
  })

  it('统一撤销门禁对所有预设一致生效', () => {
    expect(isBudgetedPolicyRevocationBlocked({})).toBe(false)
    expect(isBudgetedPolicyRevocationBlocked({ budgetedPolicyRevokedWithoutActive: true })).toBe(
      true,
    )
    expect(isAnyPolicyRevocationBlocked({})).toBe(false)
    expect(isAnyPolicyRevocationBlocked({ policyRevokedWithoutActive: true })).toBe(true)
    expect(isAnyPolicyRevocationBlocked({ budgetedPolicyRevokedWithoutActive: true })).toBe(true)
  })
})
