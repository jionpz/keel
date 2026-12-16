import { expect, it } from 'vitest'
import type { TianwenDecision } from '../../generated/managed.js'
import { validateTianwenDecision } from './decision-protocol.js'
import {
  canReobserveDeferredRootWithoutNewAuthority,
  ROOT_VERIFY_NO_PROGRESS_PREFIX,
} from './workflow-root-verification.js'

const checkStall = `${ROOT_VERIFY_NO_PROGRESS_PREFIX} 已归档根没有新检查证据`
const decide = (proposal: TianwenDecision) =>
  canReobserveDeferredRootWithoutNewAuthority(proposal, checkStall)

const plan = {
  fault_class: 'repeated_ci_failure',
  root_cause_code: 'root.verify.synthetic.reobserve',
  diagnosis: '现行根证据暂未重验',
  recommended_action: 'reobserve_checks',
  expected_effect: '只重验已归档证据',
  rescue_budget: { max_rescue_attempts: 1 },
  rollback_method: '保持原图与已接受证据',
} satisfies NonNullable<TianwenDecision['supervision_plan']>

const deferred = {
  recommendation: 'defer',
  rationale: '保留现有范围，重新观察检查',
  basis_refs: [],
  assumptions: [],
  alternatives: [],
  unresolved_conflicts: [],
  missing_authority: [],
  supervision_plan: plan,
} satisfies TianwenDecision

it('#593 根技术暂缓仅在已有机械重验动作时自动重新取证', () => {
  expect(decide(deferred)).toBe(true)
  expect(
    decide({
      ...deferred,
      supervision_plan: { ...plan, recommended_action: 'reverify' },
    }),
  ).toBe(true)
  expect(
    decide({
      ...deferred,
      supervision_plan: { ...plan, recommended_action: 'escalate_human' },
    }),
  ).toBe(true)
  expect(
    decide({
      ...deferred,
      supervision_plan: {
        ...plan,
        fault_class: 'model_or_harness_fault',
        recommended_action: 'escalate_human',
      },
    }),
  ).toBe(false)
})

it('#593 同一根重验建议有本人选择或授权冲突时不自动越过', () => {
  expect(
    decide({
      ...deferred,
      supervision_plan: {
        ...plan,
        recommended_action: 'escalate_human',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '保留旧 CSV，还是迁移至 JSON？',
          options: ['保留', '迁移'],
          why_owner_needed: '尚无当前所有者决定',
        },
      },
    }),
  ).toBe(false)
  expect(
    decide({
      ...deferred,
      missing_authority: ['需所有者重新授予授权'],
    }),
  ).toBe(false)
})

it('#593 合法的显式冷却不会被当成可以立即重验的技术暂缓', () => {
  for (const recommended_action of ['reobserve_checks', 'escalate_human'] as const) {
    for (const cooldown_ms of [0, 5000]) {
      const parsed = validateTianwenDecision({
        ...deferred,
        supervision_plan: { ...plan, recommended_action, cooldown_ms },
      })
      if (!parsed.ok) throw new Error(`合法冷却夹具未通过校验：${parsed.error.detail}`)
      expect(decide(parsed.value)).toBe(cooldown_ms === 0)
    }
  }
})

it('#593 真实合流冲突、耗尽或未知根因和显式系统性处置不被模型标签覆盖', () => {
  const technicalEscalation = {
    ...deferred,
    supervision_plan: { ...plan, recommended_action: 'escalate_human' },
  } satisfies TianwenDecision
  expect(decide(technicalEscalation)).toBe(true)
  for (const lockedPauseReason of [
    null,
    'INTEGRATION_CONFLICT_NO_PROGRESS: 真实合流冲突',
    'ROOT_VERIFY_INFRA_EXHAUSTED: 基础设施已耗尽',
    'ROOT_VERIFY_UNSPECIFIED: 无可靠分类',
  ]) {
    expect(
      canReobserveDeferredRootWithoutNewAuthority(technicalEscalation, lockedPauseReason),
    ).toBe(false)
  }
  expect(
    decide({
      ...technicalEscalation,
      supervision_plan: { ...technicalEscalation.supervision_plan, systemic: true },
    }),
  ).toBe(false)
})
