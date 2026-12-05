import { describe, expect, it } from 'vitest'
import { type RecoveryInput, selectRecovery } from './recovery-policy.js'

const input: RecoveryInput = {
  stage: 'verify',
  binding: { commit: 'head', packageDigest: 'package', workspace: 'workspace' },
  failure: { kind: 'unknown', fingerprint: 'checks', evidenceRef: 'attempt' },
  history: [],
  remaining: { observation: 1, infrastructure: 1, verification: 1, code: 3 },
}

describe('selectRecovery', () => {
  it.each([
    ['observation', 'observe', 'observation'],
    ['infrastructure', 'retry_stage', 'infrastructure'],
    ['environment', 'reverify', 'verification'],
    ['unknown', 'rework', 'code'],
    ['guard', 'rework', 'code'],
    ['permission', 'stop', null],
    ['protocol', 'stop', null],
  ] as const)('分类 %s 返回 %s', (kind, action, budget) => {
    expect(selectRecovery({ ...input, failure: { ...input.failure, kind } })).toMatchObject({
      action,
      budget,
      evidenceRef: 'attempt',
    })
  })

  it('unknown 失败有返工额度时直接进入 rework，environment 只重验一次，各绑定独立计算', () => {
    const history: RecoveryInput['history'] = [
      { action: 'reverify', stage: input.stage, binding: input.binding, fingerprint: 'earlier' },
    ]
    expect(selectRecovery({ ...input })).toMatchObject({
      action: 'rework',
      reason: 'reverify_failed_auto_rework',
      budget: 'code',
    })
    expect(selectRecovery({ ...input, remaining: { ...input.remaining, code: 0 } })).toMatchObject({
      action: 'decide',
      reason: 'budget_exhausted',
      budget: null,
    })
    expect(
      selectRecovery({
        ...input,
        history: [
          ...history,
          { action: 'rework', stage: input.stage, binding: input.binding, fingerprint: 'earlier' },
        ],
      }),
    ).toMatchObject({
      action: 'decide',
      reason: 'no_progress',
      budget: null,
    })
    expect(
      selectRecovery({ ...input, history, failure: { ...input.failure, kind: 'environment' } }),
    ).toMatchObject({
      action: 'decide',
      reason: 'environment_failure',
    })
    expect(
      selectRecovery({
        ...input,
        binding: { ...input.binding, commit: 'different' },
        failure: { ...input.failure, kind: 'environment' },
        history,
      }),
    ).toMatchObject({ action: 'reverify' })
  })

  it('授权匹配时可直接 rework，未匹配或额度耗尽按对应策略处理', () => {
    const authorization = {
      action: 'rework',
      stage: input.stage,
      binding: input.binding,
      fingerprint: input.failure.fingerprint,
      evidenceRef: input.failure.evidenceRef,
    } as const
    expect(selectRecovery({ ...input, authorization })).toMatchObject({
      action: 'rework',
      reason: 'authorized_rework',
    })
    expect(
      selectRecovery({
        ...input,
        authorization: { ...authorization, evidenceRef: 'different' },
      }),
    ).toMatchObject({ action: 'rework', reason: 'reverify_failed_auto_rework' })
    expect(
      selectRecovery({ ...input, authorization, remaining: { ...input.remaining, code: 0 } }),
    ).toMatchObject({ action: 'decide', reason: 'budget_exhausted' })
    expect(
      selectRecovery({
        ...input,
        authorization,
        failure: { ...input.failure, error: 'PERMISSION_DENIED' },
      }),
    ).toMatchObject({ action: 'stop', reason: 'permission_failure' })
    expect(
      selectRecovery({
        ...input,
        authorization,
        failure: { ...input.failure, kind: 'environment' },
      }),
    ).toMatchObject({ action: 'reverify' })
  })
})
