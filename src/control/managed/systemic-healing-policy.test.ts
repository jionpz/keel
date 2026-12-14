import { describe, expect, it } from 'vitest'
import {
  attributeSystemicFault,
  buildSystemicIdempotencyKey,
  buildSystemicIssueMarker,
  compareSemver,
  computeNextSystemicBackoffIso,
  computeSystemicFingerprint,
  evaluateSystemicRecoveryEvidence,
  evaluateSystemicRecurrenceEligibility,
  isCandidateTaskEligibleForSystemicLink,
  isVersionKnown,
  parseRequiredFixSpec,
  parseSystemicTargetReposJson,
  resolveAuthorizedTargetRepo,
  shouldIsolateSystemicIncident,
} from './systemic-healing-policy.js'

describe('systemic-healing-policy · 纯策略单元测试', () => {
  it('6 类故障归属识别与信号冲突降级为 unknown', () => {
    expect(
      attributeSystemicFault({
        rootCauseCode: 'keel.verify.runner_bug',
        faultClass: 'systemic_keel_defect',
        affectedRepoIds: ['r1', 'r2'],
      }).attribution,
    ).toBe('keel')

    expect(
      attributeSystemicFault({
        rootCauseCode: 'jstack.review.prompt_schema_mismatch',
        faultClass: 'systemic_keel_defect',
        proposedAttribution: 'jstack',
        affectedRepoIds: ['r1', 'r2'],
      }).attribution,
    ).toBe('jstack')

    expect(
      attributeSystemicFault({
        rootCauseCode: 'jspace.workspace.projection_stale',
        faultClass: 'stalled_execution',
        proposedAttribution: 'jspace',
      }).attribution,
    ).toBe('jspace')

    expect(
      attributeSystemicFault({
        rootCauseCode: 'business.auth.migration_bug',
        faultClass: 'repeated_ci_failure',
        affectedRepoIds: ['r1'],
      }).attribution,
    ).toBe('business_project')

    expect(
      attributeSystemicFault({
        rootCauseCode: 'external.registry.outage',
        faultClass: 'model_or_harness_fault',
        affectedRepoIds: ['r1', 'r2'],
      }).attribution,
    ).toBe('external_dependency')

    // 冲突1：命名空间是 keel.* 但建议归属是 business_project -> unknown
    expect(
      attributeSystemicFault({
        rootCauseCode: 'keel.merge.controller_bug',
        faultClass: 'systemic_keel_defect',
        proposedAttribution: 'business_project',
      }).attribution,
    ).toBe('unknown')

    // 冲突2：声称为 business_project 但命中两个不同仓库 -> unknown
    expect(
      attributeSystemicFault({
        rootCauseCode: 'business.test.flake',
        faultClass: 'repeated_ci_failure',
        affectedRepoIds: ['repo-a', 'repo-b'],
      }).attribution,
    ).toBe('unknown')

    // 显式 unknown -> unknown
    expect(
      attributeSystemicFault({
        rootCauseCode: 'unclassified_hang',
        faultClass: 'stalled_execution',
      }).attribution,
    ).toBe('unknown')
  })

  it('跨仓指纹按系统组件聚合，业务/未知指纹按来源仓库隔离', () => {
    const fpA = computeSystemicFingerprint({
      attribution: 'keel',
      rootCauseCode: 'keel.verify.bug',
      originRepoId: 'repo-a',
    })
    const fpB = computeSystemicFingerprint({
      attribution: 'keel',
      rootCauseCode: 'keel.verify.bug',
      originRepoId: 'repo-b',
    })
    expect(fpA).toBe(fpB)

    const bizA = computeSystemicFingerprint({
      attribution: 'business_project',
      rootCauseCode: 'business.ci.fail',
      originRepoId: 'repo-a',
    })
    const bizB = computeSystemicFingerprint({
      attribution: 'business_project',
      rootCauseCode: 'business.ci.fail',
      originRepoId: 'repo-b',
    })
    expect(bizA).not.toBe(bizB)

    const key = buildSystemicIdempotencyKey({ fingerprint: fpA, epoch: 1 })
    const marker = buildSystemicIssueMarker(key, fpA)
    expect(marker).toContain(`idempotency=${key}`)
    expect(marker).toContain(`fingerprint=${fpA}`)
  })

  it('授权目标仓库路由映射：正确授权通过，未配置/禁用/未注册/越权一律拒绝，unknown 仅调查不写入', () => {
    const repos = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        remote_url: 'https://github.com/org/biz-a.git',
        default_branch: 'main',
        issue_label: 'ai-work',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        remote_url: 'https://github.com/org/keel-core.git',
        default_branch: 'main',
        issue_label: 'keel-fix',
      },
    ]

    expect(
      resolveAuthorizedTargetRepo({
        attribution: 'unknown',
        originRepoId: repos[0]!.id,
        affectedRepoIds: [repos[0]!.id],
        registeredRepos: repos,
      }).kind,
    ).toBe('hold_investigate')

    expect(
      resolveAuthorizedTargetRepo({
        attribution: 'external_dependency',
        originRepoId: repos[0]!.id,
        affectedRepoIds: [repos[0]!.id],
        registeredRepos: repos,
      }).kind,
    ).toBe('external_wait')

    // 未配置 keel 映射 -> 拒绝
    expect(
      resolveAuthorizedTargetRepo({
        attribution: 'keel',
        originRepoId: repos[0]!.id,
        affectedRepoIds: [repos[0]!.id],
        registeredRepos: repos,
        config: {},
      }).kind,
    ).toBe('rejected_unauthorized')

    // 被禁用 -> 拒绝
    expect(
      resolveAuthorizedTargetRepo({
        attribution: 'keel',
        originRepoId: repos[0]!.id,
        affectedRepoIds: [repos[0]!.id],
        registeredRepos: repos,
        config: {
          targetRepos: {
            keel: { repoId: repos[1]!.id, enabled: false },
          },
        },
      }).kind,
    ).toBe('rejected_unauthorized')

    // repoId 与 remoteUrl 不匹配 -> 拒绝
    expect(
      resolveAuthorizedTargetRepo({
        attribution: 'keel',
        originRepoId: repos[0]!.id,
        affectedRepoIds: [repos[0]!.id],
        registeredRepos: repos,
        config: {
          targetRepos: {
            keel: { repoId: repos[1]!.id, remoteUrl: repos[0]!.remote_url },
          },
        },
      }).kind,
    ).toBe('rejected_unauthorized')

    // 正常授权映射
    const okRoute = resolveAuthorizedTargetRepo({
      attribution: 'keel',
      originRepoId: repos[0]!.id,
      affectedRepoIds: [repos[0]!.id],
      registeredRepos: repos,
      config: {
        targetRepos: {
          keel: { repoId: repos[1]!.id },
        },
      },
    })
    expect(okRoute.kind).toBe('authorized_repo')
    if (okRoute.kind === 'authorized_repo') {
      expect(okRoute.targetRepo.id).toBe(repos[1]!.id)
      expect(okRoute.targetLabels).toEqual(['keel-systemic-fix', 'keel-fix'])
      expect(okRoute.isCrossRepo).toBe(true)
    }
  })

  it('活跃故障候选过滤：排除健康运行、人工暂停、已恢复进度事件与控制代次变化', () => {
    const fp = 'fp-1'
    const baseFault = {
      attribution: 'keel' as const,
      root_cause_code: 'keel.verify.bug',
      fingerprint: fp,
      control_generation: 3,
      diagnosed_event_seq: 10,
      stage: 'verify',
      fault_error_digest: 'abc',
      component_fingerprint: { keel: '0.7.4' },
      diagnosed_at: '2026-12-07T00:00:00.000Z',
    }
    const nowMs = Date.parse('2026-12-07T01:00:00.000Z')

    expect(
      isCandidateTaskEligibleForSystemicLink({
        status: 'READY',
        lastError: null,
        leaseToken: null,
        leaseUntilMs: null,
        controlGeneration: 3,
        activeFault: baseFault,
        expectedFingerprint: fp,
        hasManualPauseEvent: false,
        latestProgressSeq: 10,
        nowMs,
      }).eligible,
    ).toBe(true)

    // 健康运行中（持有活跃 lease）-> 禁止纳入
    expect(
      isCandidateTaskEligibleForSystemicLink({
        status: 'RUNNING',
        lastError: null,
        leaseToken: 'lease-1',
        leaseUntilMs: nowMs + 60_000,
        controlGeneration: 3,
        activeFault: baseFault,
        expectedFingerprint: fp,
        hasManualPauseEvent: false,
        latestProgressSeq: 10,
        nowMs,
      }).eligible,
    ).toBe(false)

    // 显式人工暂停 -> 禁止纳入
    expect(
      isCandidateTaskEligibleForSystemicLink({
        status: 'PAUSED',
        lastError: 'PAUSED: 手工排查',
        leaseToken: null,
        leaseUntilMs: null,
        controlGeneration: 3,
        activeFault: baseFault,
        expectedFingerprint: fp,
        hasManualPauseEvent: true,
        latestProgressSeq: 10,
        nowMs,
      }).eligible,
    ).toBe(false)

    // 诊断后已有新进度事件（历史旧诊断） -> 禁止纳入
    expect(
      isCandidateTaskEligibleForSystemicLink({
        status: 'READY',
        lastError: null,
        leaseToken: null,
        leaseUntilMs: null,
        controlGeneration: 3,
        activeFault: baseFault,
        expectedFingerprint: fp,
        hasManualPauseEvent: false,
        latestProgressSeq: 11,
        nowMs,
      }).eligible,
    ).toBe(false)

    // 控制代次变化 -> 禁止纳入
    expect(
      isCandidateTaskEligibleForSystemicLink({
        status: 'READY',
        lastError: null,
        leaseToken: null,
        leaseUntilMs: null,
        controlGeneration: 4,
        activeFault: baseFault,
        expectedFingerprint: fp,
        hasManualPauseEvent: false,
        latestProgressSeq: 10,
        nowMs,
      }).eligible,
    ).toBe(false)
  })

  it('4 道修复证据门禁：严格拦截伪关闭、缺 CI、未知版本、未部署合并与探针失败', () => {
    const mergeSha = 'a'.repeat(40)
    const spec = parseRequiredFixSpec('keel', 'runtime:0.8.0', { keel: '0.7.4' })
    const now = '2026-12-07T02:00:00.000Z'

    expect(isVersionKnown(null)).toBe(false)
    expect(isVersionKnown('unknown')).toBe(false)
    expect(isVersionKnown('0.8.0')).toBe(true)
    expect(compareSemver('0.7.4', '0.8.0')).toBe(-1)
    expect(compareSemver('0.8.0', '0.8.0')).toBe(0)
    expect(compareSemver('0.8.1-rc.1', '0.8.1')).toBe(-1)

    // 1. not_planned 关闭 -> 拒绝
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: {
          number: 10,
          title: 'fix',
          body: '',
          state: 'closed',
          stateReason: 'not_planned',
          linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        },
        linkedPullRequests: [],
        requiredSpec: spec,
        currentComponents: { keel: '0.8.0' },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_closed_unfixed')

    // 2. duplicate 标签关闭 -> 拒绝
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: {
          number: 10,
          title: 'fix',
          body: '',
          state: 'closed',
          stateReason: 'completed',
          labels: ['duplicate'],
          linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        },
        linkedPullRequests: [],
        requiredSpec: spec,
        currentComponents: { keel: '0.8.0' },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_closed_unfixed')

    // 3. Issue 关闭但无已合并修复 PR -> 拒绝
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [],
        requiredSpec: spec,
        currentComponents: { keel: '0.8.0' },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: false,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_closed_unfixed')

    // 4. CI 未核验通过 -> 拒绝
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: spec,
        currentComponents: { keel: '0.8.0' },
        checksVerified: false,
        passedChecks: [],
        failedChecks: ['ci/test(failure)'],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_ci_unverified')

    // 5. 运行时版本未知/缺失 -> 绝不跳过，明确拒绝
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: spec,
        currentComponents: { keel: null },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_unknown_version')

    // 6. PR 已合并且 CI 全绿但仍运行旧版本 0.7.4 -> pending_deploy（等待部署生效）
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: spec,
        currentComponents: { keel: '0.7.4' },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('pending_deploy')

    // 6b. 仅版本号变化（0.7.4 -> 0.8.0）但缺少可信清单 / commit / digest -> 禁止仅凭版本号解锁，保持 pending_deploy
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: spec,
        currentComponents: { keel: '0.8.0' },
        targetRemoteUrl: 'https://github.com/org/keel.git',
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('pending_deploy')

    const verifiedComponents = {
      keel: '0.8.0',
      keelCommit: mergeSha,
      keelDigest: `sha256:${'b'.repeat(64)}`,
      keelSourceRepo: 'https://github.com/org/keel.git',
      keelIncludedMergeShas: [mergeSha],
      keelManifestStatus: 'verified' as const,
    }

    // 7. 兼容版本且可信制品已加载生效但定向探针失败 -> blocked_probe_failed
    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'keel',
        issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
        linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: spec,
        currentComponents: verifiedComponents,
        targetRemoteUrl: 'https://github.com/org/keel.git',
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: false, summary: 'repro still fails', checkedAt: now },
        now,
      }).verdict,
    ).toBe('blocked_probe_failed')

    // 8. 全部 4 道门禁通过 -> verified_ready
    const verified = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: { number: 10, title: 'fix', body: '', state: 'closed', stateReason: 'completed' },
      linkedPullRequests: [{ number: 20, merged: true, mergeCommitSha: mergeSha }],
      requiredSpec: spec,
      currentComponents: verifiedComponents,
      targetRemoteUrl: 'https://github.com/org/keel.git',
      checksVerified: true,
      passedChecks: ['ci/test'],
      failedChecks: [],
      fixMergedToTargetBranch: true,
      probeResult: { passed: true, summary: 'repro fixed', checkedAt: now },
      now,
    })
    expect(verified.verdict).toBe('verified_ready')
    expect(verified.evidence?.mergeSha).toBe(mergeSha)
    expect(verified.evidence?.loadedDigest).toBe(verifiedComponents.keelDigest)
    expect(verified.evidence?.probePassed).toBe(true)
  })

  it('退避计算、有界隔离阈值与目标仓库配置解析 fail-closed', () => {
    const nowMs = Date.parse('2026-12-07T00:00:00.000Z')
    expect(computeNextSystemicBackoffIso(1, nowMs, 60_000, 600_000)).toBe(
      '2026-12-07T00:01:00.000Z',
    )
    expect(computeNextSystemicBackoffIso(2, nowMs, 60_000, 600_000)).toBe(
      '2026-12-07T00:02:00.000Z',
    )
    expect(
      shouldIsolateSystemicIncident({
        recoveryFailures: 3,
        maxRecoveryFailures: 3,
        nowMs,
        waitDeadlineAt: '2026-12-08T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(
      shouldIsolateSystemicIncident({
        recoveryFailures: 0,
        maxRecoveryFailures: 3,
        nowMs: Date.parse('2026-12-09T00:00:00.000Z'),
        waitDeadlineAt: '2026-12-08T00:00:00.000Z',
      }),
    ).toBe(true)

    expect(parseSystemicTargetReposJson('{bad json').ok).toBe(false)
    expect(parseSystemicTargetReposJson('{"unknown":{"repoId":"1"}}').ok).toBe(false)
    expect(
      parseSystemicTargetReposJson(
        '{"keel":{"repoId":"22222222-2222-4222-8222-222222222222","enabled":true}}',
      ).ok,
    ).toBe(true)
  })

  it('#568 business_project 同样强制校验 requiredCapability，且复发资格严格受最大轮次与组件变更约束', () => {
    const now = '2026-12-07T02:00:00.000Z'
    const mergeSha = 'c'.repeat(40)
    expect(
      parseRequiredFixSpec('keel', 'runtime: >= 0.8.0 capability:keel_v2_runner_guard', {
        keel: '0.7.4',
      }),
    ).toEqual({
      component: 'keel',
      requiredVersion: '0.8.0',
      requiredCapability: 'keel_v2_runner_guard',
      observedBrokenVersion: '0.7.4',
      fixProbeHint: null,
    })
    const bizSpec = parseRequiredFixSpec('business_project', 'capability:custom_cap', {
      keel: '0.8.0',
    })

    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'business_project',
        issue: {
          number: 30,
          title: 'biz fix',
          body: '',
          state: 'closed',
          stateReason: 'completed',
        },
        linkedPullRequests: [{ number: 31, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: bizSpec,
        currentComponents: { keel: '0.8.0', capabilities: {} },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('pending_deploy')

    expect(
      evaluateSystemicRecoveryEvidence({
        attribution: 'business_project',
        issue: {
          number: 30,
          title: 'biz fix',
          body: '',
          state: 'closed',
          stateReason: 'completed',
        },
        linkedPullRequests: [{ number: 31, merged: true, mergeCommitSha: mergeSha }],
        requiredSpec: bizSpec,
        currentComponents: { keel: '0.8.0', capabilities: { custom_cap: true } },
        checksVerified: true,
        passedChecks: ['ci/test'],
        failedChecks: [],
        fixMergedToTargetBranch: true,
        probeResult: { passed: true, summary: 'ok', checkedAt: now },
        now,
      }).verdict,
    ).toBe('verified_ready')

    // e1 -> e2 合法复发保留前序血缘；组件未变 ISOLATED 拒绝复发；e3 超过上限拒绝
    expect(
      evaluateSystemicRecurrenceEligibility({
        priors: [],
        currentComponents: { keel: '0.7.4' },
      }),
    ).toEqual({ allowed: true, nextEpoch: 1, lineage: null })

    const e2 = evaluateSystemicRecurrenceEligibility({
      priors: [
        {
          id: 'inc-1',
          status: 'VERIFIED_RECOVERED',
          attribution: 'keel',
          component_fingerprint: { keel: '0.7.4', keelCommit: '1'.repeat(40) },
          fix_merge_sha: mergeSha,
        },
      ],
      currentComponents: { keel: '0.8.0', keelCommit: mergeSha },
    })
    expect(e2).toEqual({
      allowed: true,
      nextEpoch: 2,
      lineage: {
        previousIncidentId: 'inc-1',
        priorEpochs: 1,
        previousStatus: 'VERIFIED_RECOVERED',
        previousFixMergeSha: mergeSha,
      },
    })

    expect(
      evaluateSystemicRecurrenceEligibility({
        priors: [
          {
            id: 'inc-iso',
            status: 'ISOLATED',
            attribution: 'keel',
            component_fingerprint: {
              keel: '0.8.0',
              keelCommit: mergeSha,
              keelDigest: 'sha256:aaa',
            },
          },
        ],
        currentComponents: { keel: '0.8.0', keelCommit: mergeSha, keelDigest: 'sha256:aaa' },
      }),
    ).toMatchObject({ allowed: false, reasonCode: 'unchanged_isolated_component' })

    expect(
      evaluateSystemicRecurrenceEligibility({
        priors: [
          {
            id: 'inc-1',
            status: 'VERIFIED_RECOVERED',
            attribution: 'keel',
            component_fingerprint: { keel: '0.7.4' },
          },
          {
            id: 'inc-2',
            status: 'VERIFIED_RECOVERED',
            attribution: 'keel',
            component_fingerprint: { keel: '0.8.0' },
          },
        ],
        currentComponents: { keel: '0.8.1' },
      }),
    ).toMatchObject({ allowed: false, reasonCode: 'recurrence_budget_exhausted' })
  })
})
