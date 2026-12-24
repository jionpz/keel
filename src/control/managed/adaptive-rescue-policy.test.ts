import { describe, expect, it } from 'vitest'
import { mergeUsage, ZERO_USAGE } from '../../contracts/types.js'
import {
  type AdaptiveRescueHistoryEntry,
  computeStableFaultFingerprint,
  computeStrategyFingerprint,
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  detectOscillationCycle,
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

  it('高自治保留事实但不预选方案，也不接受越权或原样死循环', () => {
    const faultFingerprint = 'no-progress-context'
    const strategy = computeStrategyFingerprint({ faultFingerprint, action: 'rework' })
    const input = {
      faultClass: 'model_or_harness_fault',
      faultFingerprint,
      history: ['earlier', 'later'].map((request_id) => ({
        request_id,
        fault_fingerprint: faultFingerprint,
        strategy_fingerprint: strategy,
        progress_fingerprint: 'same-evidence',
        action: 'rework' as const,
        effective: false,
      })),
      ledger: baseLedger({ supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [
        {
          action: 'switch_diagnostic_profile',
          fault_key: faultFingerprint,
          verified_success_count: 5,
          failure_count: 1,
          verified_success_rate: 5 / 6,
          avg_cost_usd_delta: 0.1,
        },
      ],
      priority: 'urgent',
      allowedProfilesCount: 1,
      canSplitWorkflow: true,
      autonomyPreset: 'high_autonomy',
    } satisfies Parameters<typeof evaluateAdaptiveRescueBudget>[0]
    const initial = evaluateAdaptiveRescueBudget(input)
    expect(initial.kind).toBe('allow')
    const names = initial.ranked_candidates.map(({ action }) => action)
    expect(names).toEqual([...names].sort())
    expect(initial.ranked_candidates.every((candidate) => candidate.score === undefined)).toBe(true)
    expect(initial.ranked_candidates).toContainEqual(
      expect.objectContaining({
        action: 'switch_diagnostic_profile',
        historical_success_count: 5,
        historical_failure_count: 1,
      }),
    )
    expect(initial.selection_rationale).not.toContain('优先候选')
    expect(
      evaluateAdaptiveRescueBudget({ ...input, proposedAction: 'targeted_investigate' }).kind,
    ).toBe('allow')
    expect(
      evaluateAdaptiveRescueBudget({
        ...input,
        proposedAction: 'rework',
        proposedStrategyFingerprint: strategy,
      }).exit_condition,
    ).toBe('same_strategy_no_progress_limit')
    expect(
      evaluateAdaptiveRescueBudget({
        ...input,
        proposedAction: 'targeted_investigate',
        ownerHardCaps: baseCaps({ policyAvailable: false }),
      }).exit_condition,
    ).toBe('policy_missing_or_revoked')
    expect(
      evaluateAdaptiveRescueBudget({
        ...input,
        proposedAction: 'targeted_investigate',
        ledger: baseLedger({ cost_usd: 10 }),
      }).exit_condition,
    ).toBe('owner_cost_cap_exceeded')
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

  it('mergeUsage 保持不可观测 usage 为 null/unavailable，不伪造 0 或 estimated', () => {
    expect(mergeUsage(ZERO_USAGE, ZERO_USAGE)).toEqual({
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      cost_basis: 'unavailable',
    })

    const billed = { tokens_in: 100, tokens_out: 40, cost_usd: 0.02, cost_basis: 'billed' as const }
    expect(mergeUsage(ZERO_USAGE, billed)).toEqual(billed)

    const est = { tokens_in: 50, tokens_out: 10, cost_usd: 0.01, cost_basis: 'estimated' as const }
    expect(mergeUsage(billed, est)).toEqual({
      tokens_in: 150,
      tokens_out: 50,
      cost_usd: 0.03,
      cost_basis: 'estimated',
    })
  })

  it('配置 maxCostUsd/maxTokens 但用量不可观测时收敛保守上界并 fail-closed', () => {
    const faultFp = computeStableFaultFingerprint({
      anomaly: 'stalled_execution',
      errorCode: 'RUN_TIMEOUT',
      stage: 'execute',
      errorSignature: 'run_timeout',
    })

    const firstAllow = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({ cost_usd: null, tokens: null, supervisory_rescue_count: 0 }),
      ownerHardCaps: baseCaps({ maxCostUsd: 10, maxTokens: 1_000_000 }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(firstAllow.kind).toBe('allow')
    expect(firstAllow.effective_cap).toBe(1)
    expect(firstAllow.remaining_cost_usd).toBeNull()
    expect(firstAllow.remaining_tokens).toBeNull()

    const costUnobs = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({ cost_usd: null, tokens: 500, supervisory_rescue_count: 1 }),
      ownerHardCaps: baseCaps({ maxCostUsd: 10, maxTokens: 1_000_000 }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(costUnobs.kind).toBe('exhausted')
    expect(costUnobs.exit_condition).toBe('owner_cost_unobservable')

    const tokenUnobs = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({ cost_usd: 0.1, tokens: null, supervisory_rescue_count: 1 }),
      ownerHardCaps: baseCaps({ maxCostUsd: 10, maxTokens: 1_000_000 }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(tokenUnobs.kind).toBe('exhausted')
    expect(tokenUnobs.exit_condition).toBe('owner_token_unobservable')

    const zeroCap = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: faultFp,
      history: [],
      ledger: baseLedger({ cost_usd: null, tokens: 0, supervisory_rescue_count: 0 }),
      ownerHardCaps: baseCaps({ maxCostUsd: 0, maxTokens: 1_000_000 }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
    })
    expect(zeroCap.kind).toBe('exhausted')
    expect(zeroCap.exit_condition).toBe('owner_cost_unobservable')
  })

  it('A→B→A 震荡与暂态容错：阻止来回打乒乓同时允许切换有效新策略与暂态退避', () => {
    const prev: ProgressEvidenceSnapshot = {
      progress_fingerprint: 'fp-a1',
      stage: 'verify',
      output_commit: 'a'.repeat(40),
      stage_run_count: 2,
      check_attempts: 1,
      passed_verify_commands: ['lint'],
      failed_verify_commands: ['unit', 'e2e'],
      passing_required_checks: [],
      failing_required_checks: [],
      verified_stage_gates: [],
      error_signature: 'sig-B',
    }
    const returnToA: ProgressEvidenceSnapshot = {
      ...prev,
      progress_fingerprint: 'fp-a2',
      failed_verify_commands: ['unit'], // 失败数表面减少，但实际回跳到了历史已知根因 sig-A
      error_signature: 'sig-A',
    }
    const oscEval = evaluateEffectiveProgress(prev, returnToA, [
      {
        request_id: 'r1',
        fault_fingerprint: 'fp-A',
        progress_fingerprint: 'p1',
        action: 'rework',
        effective: false,
        error_signature: 'sig-A',
      },
      {
        request_id: 'r2',
        fault_fingerprint: 'fp-B',
        progress_fingerprint: 'p2',
        action: 'reset_worktree',
        effective: false,
        error_signature: 'sig-B',
      },
    ])
    expect(oscEval.effective).toBe(false)
    expect(oscEval.reason).toBe('oscillating_root_cause')

    const abaHistory: AdaptiveRescueHistoryEntry[] = [
      {
        request_id: 'h1',
        fault_fingerprint: 'fp-A',
        progress_fingerprint: 'p1',
        action: 'rework',
        effective: false,
      },
      {
        request_id: 'h2',
        fault_fingerprint: 'fp-B',
        progress_fingerprint: 'p2',
        action: 'reset_worktree',
        effective: false,
      },
    ]
    const aba = detectOscillationCycle(abaHistory, 'fp-A')
    expect(aba.detected).toBe(true)
    expect(aba.sustained).toBe(false)
    expect(aba.oscillatingActions).toEqual(['rework', 'reset_worktree'])

    const rejectSamePath = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: 'fp-A',
      history: abaHistory,
      ledger: baseLedger({ supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: true,
      proposedAction: 'rework',
    })
    expect(rejectSamePath.kind).toBe('exhausted')
    expect(rejectSamePath.exit_condition).toBe('oscillation_cycle_detected')

    // A→B→A→B 持续震荡无条件终止
    const ababHistory: AdaptiveRescueHistoryEntry[] = [
      ...abaHistory,
      {
        request_id: 'h3',
        fault_fingerprint: 'fp-A',
        progress_fingerprint: 'p3',
        action: 'rework',
        effective: false,
      },
      {
        request_id: 'h4',
        fault_fingerprint: 'fp-B',
        progress_fingerprint: 'p4',
        action: 'reset_worktree',
        effective: false,
      },
    ]
    const abab = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: 'fp-A',
      history: ababHistory,
      ledger: baseLedger({ supervisory_rescue_count: 3 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: true,
      proposedAction: 'switch_diagnostic_profile',
    })
    expect(abab.kind).toBe('exhausted')
    expect(abab.exit_condition).toBe('oscillation_cycle_detected')

    // 暂态故障容错：reobserve_checks 允许 2 次无进展后第 3 次仍可放行，rework 保持 2 次即止
    const ciFp = computeStableFaultFingerprint({
      anomaly: 'repeated_ci_failure',
      errorCode: 'CI_FAILED',
      stage: 'land',
      errorSignature: 'ci_timeout',
    })
    const twoReobserve: AdaptiveRescueHistoryEntry[] = [
      {
        request_id: 'c1',
        fault_fingerprint: ciFp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: ciFp,
          action: 'reobserve_checks',
        }),
        progress_fingerprint: 'p1',
        action: 'reobserve_checks',
        effective: false,
      },
      {
        request_id: 'c2',
        fault_fingerprint: ciFp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: ciFp,
          action: 'reobserve_checks',
        }),
        progress_fingerprint: 'p2',
        action: 'reobserve_checks',
        effective: false,
      },
    ]
    const thirdReobserve = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: ciFp,
      history: twoReobserve,
      ledger: baseLedger({ supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
      proposedAction: 'reobserve_checks',
      proposedStrategyFingerprint: computeStrategyFingerprint({
        faultFingerprint: ciFp,
        action: 'reobserve_checks',
      }),
    })
    expect(thirdReobserve.kind).toBe('allow')

    const fourthReobserve = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: ciFp,
      history: [
        ...twoReobserve,
        {
          request_id: 'c3',
          fault_fingerprint: ciFp,
          strategy_fingerprint: computeStrategyFingerprint({
            faultFingerprint: ciFp,
            action: 'reobserve_checks',
          }),
          progress_fingerprint: 'p3',
          action: 'reobserve_checks',
          effective: false,
        },
      ],
      ledger: baseLedger({ supervisory_rescue_count: 3 }),
      ownerHardCaps: baseCaps(),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 0,
      canSplitWorkflow: false,
      proposedAction: 'reobserve_checks',
      proposedStrategyFingerprint: computeStrategyFingerprint({
        faultFingerprint: ciFp,
        action: 'reobserve_checks',
      }),
    })
    expect(fourthReobserve.kind).toBe('exhausted')
    expect(fourthReobserve.exit_condition).toBe('same_strategy_no_progress_limit')
  })

  it('#485 high_autonomy 经验阈值降为软信号：救援超 6 次且同策略 2 次失败仍有未试策略时允许继续，仅三条底线/策略耗尽终结；conservative 保持硬上限', () => {
    const fp = 'fp-soft-signal'
    const history: AdaptiveRescueHistoryEntry[] = [
      {
        request_id: 'r1',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'rework',
        }),
        progress_fingerprint: 'p1',
        action: 'rework',
        effective: false,
      },
      {
        request_id: 'r2',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'rework',
        }),
        progress_fingerprint: 'p2',
        action: 'rework',
        effective: false,
      },
      {
        request_id: 'r3',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'targeted_investigate',
        }),
        progress_fingerprint: 'p3',
        action: 'targeted_investigate',
        effective: false,
      },
      {
        request_id: 'r4',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'targeted_investigate',
        }),
        progress_fingerprint: 'p4',
        action: 'targeted_investigate',
        effective: false,
      },
      {
        request_id: 'r5',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'cooldown_reschedule',
        }),
        progress_fingerprint: 'p5',
        action: 'cooldown_reschedule',
        effective: false,
      },
      {
        request_id: 'r6',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'cooldown_reschedule',
        }),
        progress_fingerprint: 'p6',
        action: 'cooldown_reschedule',
        effective: false,
      },
      {
        request_id: 'r7',
        fault_fingerprint: fp,
        strategy_fingerprint: computeStrategyFingerprint({
          faultFingerprint: fp,
          action: 'switch_diagnostic_profile',
          diagnosticProfile: 'alt-1',
        }),
        progress_fingerprint: 'p7',
        action: 'switch_diagnostic_profile',
        effective: false,
      },
    ]

    // high_autonomy + >6 rescues + >4h active duration + 仍有未耗尽策略 (switch_diagnostic_profile 第2次 / revise_plan_split) -> allow + soft_signals
    const highAllow = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: fp,
      history,
      ledger: baseLedger({
        supervisory_rescue_count: 7,
        elapsed_ms: 5 * 3_600_000,
        active_execution_ms: 5 * 3_600_000,
      }),
      ownerHardCaps: baseCaps({
        maxCostUsd: null,
        maxTokens: null,
        maxDurationMs: DEFAULT_ADAPTIVE_RESCUE_POLICY.defaultMaxDurationMs,
        explicitMaxDurationMs: null,
      }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 2,
      canSplitWorkflow: true,
      autonomyPreset: 'high_autonomy',
      hasAdoptableCommit: false,
      worktreeNeedsReset: false,
    })
    expect(highAllow.kind).toBe('allow')
    expect(highAllow.soft_signals?.length).toBeGreaterThanOrEqual(3)

    // 同策略 rework 已连续 2 次无进展，若模型仍执意提议 rework 则确定性拒绝
    const highRejectDup = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: fp,
      history,
      ledger: baseLedger({ supervisory_rescue_count: 7 }),
      ownerHardCaps: baseCaps({
        maxCostUsd: null,
        maxTokens: null,
        maxDurationMs: DEFAULT_ADAPTIVE_RESCUE_POLICY.defaultMaxDurationMs,
        explicitMaxDurationMs: null,
      }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 2,
      canSplitWorkflow: true,
      autonomyPreset: 'high_autonomy',
      hasAdoptableCommit: false,
      worktreeNeedsReset: false,
      proposedAction: 'rework',
      proposedStrategyFingerprint: computeStrategyFingerprint({
        faultFingerprint: fp,
        action: 'rework',
      }),
    })
    expect(highRejectDup.kind).toBe('exhausted')
    expect(highRejectDup.exit_condition).toBe('same_strategy_no_progress_limit')

    // conservative 预设保持旧经验硬上限（>4h 立即 exhausted）
    const conservativeStop = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: fp,
      history,
      ledger: baseLedger({
        supervisory_rescue_count: 7,
        elapsed_ms: 5 * 3_600_000,
        active_execution_ms: 5 * 3_600_000,
      }),
      ownerHardCaps: baseCaps({
        maxCostUsd: null,
        maxTokens: null,
        maxDurationMs: DEFAULT_ADAPTIVE_RESCUE_POLICY.defaultMaxDurationMs,
        explicitMaxDurationMs: null,
      }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 2,
      canSplitWorkflow: true,
      autonomyPreset: 'conservative',
    })
    expect(conservativeStop.kind).toBe('exhausted')
  })

  it('DEFAULT_ADAPTIVE_RESCUE_POLICY 不硬编码 maxUnobservableBudgetRescues，high_autonomy 无 maxCostUsd 默认上限 3（#686-6）', () => {
    expect(DEFAULT_ADAPTIVE_RESCUE_POLICY.maxUnobservableBudgetRescues).toBeUndefined()
    const fp = computeStableFaultFingerprint({
      anomaly: 'PAUSED_STALLED',
      errorCode: 'VERIFY_FAILED',
      errorSignature: 'sig-unobs',
      stage: 'verify',
    })
    const history: AdaptiveRescueHistoryEntry[] = [1, 2].map((idx) => ({
      request_id: `req-${idx}`,
      fault_fingerprint: fp,
      strategy_fingerprint: `strat-${idx}`,
      progress_fingerprint: `prog-${idx}`,
      action: idx === 1 ? 'targeted_investigate' : 'switch_diagnostic_profile',
      started_at: `2026-12-23T0${idx}:00:00.000Z`,
      settled_at: `2026-12-23T0${idx}:05:00.000Z`,
      effective: true,
      outcome: 'effective_progress',
    }))
    const res = evaluateAdaptiveRescueBudget({
      faultClass: 'stalled_execution',
      faultFingerprint: fp,
      history,
      ledger: baseLedger({ cost_usd: null, tokens: null, supervisory_rescue_count: 2 }),
      ownerHardCaps: baseCaps({ maxCostUsd: null, maxTokens: null }),
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 2,
      canSplitWorkflow: false,
      autonomyPreset: 'high_autonomy',
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(res.kind).toBe('allow')
  })
})
