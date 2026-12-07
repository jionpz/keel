import { describe, expect, it } from 'vitest'
import {
  type AdaptiveRescueHistoryEntry,
  computeStableFaultFingerprint,
  computeStrategyFingerprint,
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  evaluateAdaptiveRescueBudget,
  evaluateEffectiveProgress,
  type IndependentBudgetLedger,
  normalizeErrorSignature,
  type OwnerHardBudgetCaps,
  type ProgressEvidenceSnapshot,
  validateControlledReplanSpec,
} from './adaptive-rescue-policy.js'

function baseLedger(overrides: Partial<IndependentBudgetLedger> = {}): IndependentBudgetLedger {
  return {
    attempts: 1,
    max_attempts: 5,
    tokens: 500,
    cost_usd: 0.05,
    elapsed_ms: 10_000,
    ci_reobserve_count: 0,
    head_drift_count: 0,
    code_rework_count: 0,
    supervisory_rescue_count: 0,
    inherited_cost_usd: 0,
    inherited_tokens: 0,
    inherited_rescues: 0,
    repo_concurrent_rescues: 0,
    ...overrides,
  }
}

function baseCaps(overrides: Partial<OwnerHardBudgetCaps> = {}): OwnerHardBudgetCaps {
  return {
    maxCostUsd: 10,
    maxTokens: 1_000_000,
    maxAttempts: 5,
    maxDurationMs: 3_600_000,
    maxConcurrentRescuesPerRepo: 4,
    absoluteMaxRescuesPerTask: 6,
    maxTotalRecoveryActions: 12,
    policyAvailable: true,
    ...overrides,
  }
}

describe('adaptive-rescue-policy 纯策略单测 (#377)', () => {
  it('稳定错误签名剥离新 SHA、UUID、路径与行号，避免同错换 SHA 被判成有效进展', () => {
    const sig1 = normalizeErrorSignature(
      'VERIFY_FAILED at /tmp/wt-alpha/src/index.ts:42:5 commit 1234abcd5678ef90 attempt=1',
    )
    const sig2 = normalizeErrorSignature(
      'VERIFY_FAILED at /tmp/wt-beta/src/index.ts:88:12 commit fedcba0987654321 attempt=3',
    )
    expect(sig1).toBe(sig2)

    const prev: ProgressEvidenceSnapshot = {
      progress_fingerprint: 'fp-1',
      stage: 'verify',
      output_commit: 'a'.repeat(40),
      stage_run_count: 2,
      check_attempts: 1,
      passed_verify_commands: [],
      failed_verify_commands: ['pnpm test'],
      passing_required_checks: [],
      failing_required_checks: ['ci/test'],
      verified_stage_gates: [],
      error_signature: sig1,
    }

    // 仅产出新 SHA 与更多 CI 轮询次数，但 verify/CI/阶段毫无改善 -> 严格判无效进展
    const nextFakeSha: ProgressEvidenceSnapshot = {
      ...prev,
      progress_fingerprint: 'fp-2',
      output_commit: 'b'.repeat(40),
      stage_run_count: 3,
      check_attempts: 5,
      error_signature: sig2,
    }
    const fakeEval = evaluateEffectiveProgress(prev, nextFakeSha)
    expect(fakeEval.effective).toBe(false)
    expect(fakeEval.reason).toBe('new_sha_same_error_no_acceptance_gain')

    // 无新提交仅 CI 轮询增多 -> 同样判无效进展
    const nextPollOnly: ProgressEvidenceSnapshot = {
      ...prev,
      progress_fingerprint: 'fp-3',
      check_attempts: 4,
      error_signature: sig2,
    }
    const pollEval = evaluateEffectiveProgress(prev, nextPollOnly)
    expect(pollEval.effective).toBe(false)
    expect(pollEval.reason).toBe('more_ci_polls_no_check_improvement')

    // verify 门禁实际改善（原失败命令转通过） -> 判为有效进展
    const nextImproved: ProgressEvidenceSnapshot = {
      ...nextFakeSha,
      passed_verify_commands: ['pnpm test'],
      failed_verify_commands: [],
      verified_stage_gates: ['verify'],
      error_signature: 'none',
    }
    const realEval = evaluateEffectiveProgress(prev, nextImproved)
    expect(realEval.effective).toBe(true)
    expect(['verified_stage_advance', 'verify_checks_improved']).toContain(realEval.reason)

    // 在两个旧根因间震荡 -> 不计有效进展
    const history: AdaptiveRescueHistoryEntry[] = [
      {
        request_id: 'r1',
        fault_fingerprint: 'ff',
        progress_fingerprint: 'p0',
        action: 'rework',
        effective: false,
        error_signature: 'err_b',
      },
    ]
    const osc = evaluateEffectiveProgress(
      { ...prev, error_signature: 'err_a' },
      { ...prev, error_signature: 'err_b' },
      history,
    )
    expect(osc.effective).toBe(false)
    expect(osc.reason).toBe('oscillating_root_cause')
  })

  it('严守所有者成本/时间/并发与总动作上限，禁止模型自行抬高硬上限，优先未试过且高成功率路径', () => {
    const faultFp = computeStableFaultFingerprint({
      anomaly: 'model_or_harness_fault',
      errorCode: 'HARNESS_UNAVAILABLE',
      errorSignature: 'harness timeout',
      stage: 'execute',
    })
    const reworkStrategy = computeStrategyFingerprint({
      faultFingerprint: faultFp,
      action: 'rework',
    })
    const history: AdaptiveRescueHistoryEntry[] = [
      {
        request_id: 'req-1',
        fault_fingerprint: faultFp,
        strategy_fingerprint: reworkStrategy,
        progress_fingerprint: 'p1',
        action: 'rework',
        effective: false,
      },
      {
        request_id: 'req-2',
        fault_fingerprint: faultFp,
        strategy_fingerprint: reworkStrategy,
        progress_fingerprint: 'p2',
        action: 'rework',
        effective: false,
      },
    ]

    // 模型企图把 max_rescue_attempts 抬高到 10，但所有者与类别硬上限锁定为 4
    const allowSwitch = evaluateAdaptiveRescueBudget({
      faultClass: 'model_or_harness_fault',
      faultFingerprint: faultFp,
      history,
      ledger: baseLedger({ supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [
        {
          action: 'switch_diagnostic_profile',
          fault_key: faultFp,
          verified_success_count: 3,
          failure_count: 0,
          verified_success_rate: 1,
          avg_cost_usd_delta: 0.02,
        },
      ],
      priority: 'high',
      allowedProfilesCount: 1,
      canSplitWorkflow: true,
      modelRequestedMaxRescues: 10,
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(allowSwitch.kind).toBe('allow')
    expect(allowSwitch.effective_cap).toBe(4)
    expect(allowSwitch.remaining_rescues).toBe(2)
    expect(allowSwitch.ranked_candidates[0]?.action).toBe('switch_diagnostic_profile')

    // 同一策略已连续失败 2 次时，若强行再次提交相同策略必须被拒绝
    const repeatDenied = evaluateAdaptiveRescueBudget({
      faultClass: 'model_or_harness_fault',
      faultFingerprint: faultFp,
      history,
      ledger: baseLedger({ supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: true,
      proposedAction: 'rework',
      proposedStrategyFingerprint: reworkStrategy,
    })
    expect(repeatDenied.kind).toBe('exhausted')
    expect(repeatDenied.exit_condition).toBe('same_strategy_no_progress_limit')

    // 独立计数叠加触顶 & 继承成本超限均正确耗尽
    const totalActionsExceeded = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({
        ci_reobserve_count: 5,
        head_drift_count: 3,
        code_rework_count: 3,
        supervisory_rescue_count: 1,
      }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(totalActionsExceeded.kind).toBe('exhausted')
    expect(totalActionsExceeded.exit_condition).toBe('total_recovery_actions_cap_exceeded')

    const costExceeded = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({ cost_usd: 4.5, inherited_cost_usd: 5.6 }),
      ownerHardCaps: baseCaps({ maxCostUsd: 10 }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(costExceeded.kind).toBe('exhausted')
    expect(costExceeded.exit_condition).toBe('owner_cost_cap_exceeded')
  })

  it('受控重规划/拆分严格拒绝丢失验收、环依赖、非线汇合、越界与并行写冲突，放行合法拆分', () => {
    const parentAcc = ['支持配置项校验', '补充集成回归测试']

    const missingAcc = validateControlledReplanSpec({
      spec: {
        reason: 'split',
        sub_tickets: [
          {
            key: 'part-a',
            title: '子票 A',
            scope_paths: ['src/a'],
            acceptance: ['支持配置项校验'],
            depends_on: [],
          },
        ],
      },
      parentAcceptance: parentAcc,
      parentWorkflowScopePaths: ['src'],
      protectedPaths: ['migrations/**'],
    })
    expect(missingAcc.ok).toBe(false)
    if (!missingAcc.ok) expect(missingAcc.error.detail).toContain('ACCEPTANCE_LOST')

    const cyclic = validateControlledReplanSpec({
      spec: {
        reason: 'split',
        sub_tickets: [
          {
            key: 'a',
            title: 'A',
            scope_paths: ['src/a'],
            acceptance: ['支持配置项校验'],
            depends_on: ['b'],
          },
          {
            key: 'b',
            title: 'B',
            scope_paths: ['src/b'],
            acceptance: ['补充集成回归测试'],
            depends_on: ['a'],
          },
        ],
      },
      parentAcceptance: parentAcc,
      parentWorkflowScopePaths: ['src'],
      protectedPaths: [],
    })
    expect(cyclic.ok).toBe(false)
    if (!cyclic.ok) expect(cyclic.error.detail).toContain('DAG_CYCLE')

    const parallelOverlap = validateControlledReplanSpec({
      spec: {
        reason: 'split',
        sub_tickets: [
          {
            key: 'a',
            title: 'A',
            scope_paths: ['src/shared'],
            acceptance: ['支持配置项校验'],
            depends_on: [],
          },
          {
            key: 'b',
            title: 'B',
            scope_paths: ['src/shared/sub'],
            acceptance: ['补充集成回归测试'],
            depends_on: [],
          },
        ],
      },
      parentAcceptance: parentAcc,
      parentWorkflowScopePaths: ['src'],
      protectedPaths: [],
    })
    expect(parallelOverlap.ok).toBe(false)
    if (!parallelOverlap.ok) {
      expect(parallelOverlap.error.detail).toContain('PARALLEL_SPLIT_WRITE_CONFLICT')
    }

    const validParallel = validateControlledReplanSpec({
      spec: {
        reason: '拆分为无写冲突的两张独立子票',
        sub_tickets: [
          {
            key: 'part-config',
            title: '配置校验子票',
            size: 'S',
            scope_paths: ['src/config'],
            acceptance: ['支持配置项校验'],
            depends_on: [],
          },
          {
            key: 'part-tests',
            title: '集成测试子票',
            size: 'S',
            scope_paths: ['src/tests'],
            acceptance: ['补充集成回归测试'],
            depends_on: [],
          },
        ],
      },
      parentAcceptance: parentAcc,
      parentWorkflowScopePaths: ['src'],
      protectedPaths: ['migrations/**'],
    })
    expect(validParallel.ok).toBe(true)
    if (validParallel.ok) {
      expect(validParallel.value.covered_parent_acceptance).toEqual(parentAcc)
      expect(validParallel.value.union_scope_paths).toEqual(['src/config', 'src/tests'])
    }
  })
})
