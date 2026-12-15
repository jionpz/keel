import { describe, expect, it } from 'vitest'
import { ok } from '../contracts/errors.js'
import type { RequiredCheckGateway } from '../contracts/required-checks.js'
import { evaluateRequiredChecks } from '../control/managed/check-gateway.js'
import {
  type CheckFaultReplay,
  planCheckFailures,
  planCheckRecoveryPrelude,
  REPLAY_CHECK_NAMES,
  recordCheckInjections,
  verifyCheckFaultReplay,
} from './check-fault-replay.js'
import { computeFaultSeedCommitment } from './fault-schedule.js'

const merge = 'f'.repeat(40)
const reviewed = 'd'.repeat(40)
const integrated = 'c'.repeat(40)
const supplementBody = 'b'.repeat(64)
const mergedArtifact = 'e'.repeat(64)
const holder = 'd15f3b05-3b86-4114-bd41-986dadc4e70a'
const refs = [
  `merge:${merge}`,
  `reviewed-head:${reviewed}`,
  `root-verified:${integrated}`,
  `spec-supplement:2001:${supplementBody}`,
  `merged-artifact:${mergedArtifact}`,
  `hotspot-recovered:${holder}:35`,
]

/** 这里实测观测器与生产检查判定；持久化事件和终态是解析器的合成输入，不代替 PG/Git。 */
async function sample(seed: string): Promise<CheckFaultReplay> {
  const injected: CheckFaultReplay['injected'] = []
  const consumed: CheckFaultReplay['consumed'] = []
  const planned = planCheckFailures(seed)
  for (const [index, failures] of planned.entries()) {
    const head = String(index + 1).repeat(40)
    const gateway: RequiredCheckGateway = {
      async observeRequiredChecks(input) {
        return ok({
          ...input,
          repo: 'fixture/isolated',
          prUrl: 'file:///fixture/1',
          prState: 'open',
          headBranch: 'candidate',
          baseBranch: 'main',
          headSha: head,
          checks: input.requiredChecks.map((name) => ({
            name,
            source: 'check_run',
            conclusion: failures.includes(name) ? 'failure' : 'success',
            externalId: null,
            detailsUrl: null,
          })),
        })
      },
    }
    const observed = await recordCheckInjections(gateway, injected).observeRequiredChecks({
      repoId: 'fixture',
      remoteUrl: 'file:///fixture',
      prNumber: 1,
      requiredChecks: REPLAY_CHECK_NAMES,
      observedAt: '2026-12-15T00:00:00Z',
    })
    if (!observed.ok) throw new Error(observed.error.detail)
    const result = evaluateRequiredChecks(
      REPLAY_CHECK_NAMES,
      observed.value.checks.map((check) => ({
        checkName: check.name,
        conclusion: check.conclusion,
      })),
    )
    expect(result.status).toBe('FAILED')
    const failed = REPLAY_CHECK_NAMES.filter((name) =>
      result.detail?.includes(`${name}=failure`),
    ).sort()
    consumed.push({ head_sha: observed.value.headSha, round: index + 1, failed })
  }
  // Parse-only fixture for the new history: the sibling PG test proves these rows genuinely exist.
  const sequence = planCheckRecoveryPrelude(seed)
  const initialHead = '1'.repeat(40)
  return {
    seed_commitment: computeFaultSeedCommitment(seed),
    root_lease: {
      id: 'fault-root-lease-expiry',
      injected_old_commit: integrated,
      old_verifier_result: 'CONFLICT',
      old_success_records: 0,
      successor_commit: integrated,
      successor_success_records: 1,
      successor_seq: '203',
    },
    hotspot_wait: {
      id: 'fault-hotspot-wait',
      holder_task_id: holder,
      logical_wait_ms: 901_000,
      wait_seq: '21',
      reobserved_seq: '31',
      wake_seq: '35',
      holder_terminal: 'CANCELLED',
    },
    late_supplement: {
      id: 'fault-trusted-supplement-late',
      comment_id: 2001,
      body_digest: supplementBody,
      previous_head: 'a'.repeat(40),
      blocked_merge_outbox: '78b58de4-fbe4-4602-8c19-a7552369ca90',
      recorded_seq: '106',
      rework_seq: '107',
      superseded_obligation: `obl-${'1'.repeat(12)}`,
      current_obligation: `obl-${'2'.repeat(12)}`,
      ledger_revision: 3,
      verified_ledger_revision: 3,
      checked_head: reviewed,
      merged_artifact_digest: mergedArtifact,
    },
    prelude: {
      scope: 'same_original_partial',
      planned: [...sequence],
      injected: sequence.map((id) => ({ id, head_sha: initialHead })),
      consumed: sequence.map((id, index) => ({
        id,
        head_sha: initialHead,
        seq: String(index + 100),
        event:
          id === 'check-not-triggered'
            ? 'ManagedCheckAutoReobserved'
            : 'ManagedPrReviewObservationDegraded',
      })),
      bound_review: { head_sha: reviewed, refused_before_complete_observation: true },
    },
    planned: planned.map((row) => [...row]),
    injected,
    consumed,
    consumer: 'ManagedCiReworkRequested',
    terminal: 'DONE',
    merge_sha: merge,
  }
}

describe('#589 base-02 CI 故障消费证明', () => {
  it('可选本人组依赖精确答复次序与同一验收制品，缺记录的报告不能冒充本人组', async () => {
    const base = await sample('seed-a')
    const request = '1caa197b-80d7-4b7c-a751-4ce852182d41'
    const owner: NonNullable<CheckFaultReplay['owner_choice']> = {
      id: 'fault-owner-preference-tradeoff',
      request_id: request,
      revision: 2,
      notice_revision: 1,
      notice_comment_id: 4001,
      answer_seq: '40',
      human_choices: 1,
      choice: 'drop_legacy_and_continue',
      merged_artifact_digest: mergedArtifact,
    }
    const refsWithOwner = [...refs, `owner-choice:${request}:2:4001`]
    const receipt = { ...base, owner_choice: owner }
    expect(verifyCheckFaultReplay('seed-a', receipt, refsWithOwner)).toBe(true)
    expect(verifyCheckFaultReplay('seed-a', base, refsWithOwner)).toBe(false)
    expect(verifyCheckFaultReplay('seed-a', receipt, refs)).toBe(false)
    expect(
      verifyCheckFaultReplay(
        'seed-a',
        { ...receipt, owner_choice: { ...owner, answer_seq: '33' } },
        refsWithOwner,
      ),
    ).toBe(false)
    expect(
      verifyCheckFaultReplay(
        'seed-a',
        { ...receipt, owner_choice: { ...owner, merged_artifact_digest: supplementBody } },
        refsWithOwner,
      ),
    ).toBe(false)
  })

  it('两组 seed 真正交换失败检查的收敛次序；同一个输入可复算', async () => {
    const a = await sample('seed-a')
    const b = await sample('seed-b')
    expect(a).toEqual(await sample('seed-a'))
    expect(a.injected.map((row) => row.failed)).not.toEqual(b.injected.map((row) => row.failed))
    expect(a.consumed.at(-1)?.failed).toEqual(['ci/typecheck'])
    expect(b.consumed.at(-1)?.failed).toEqual(['ci/lint'])
    expect(verifyCheckFaultReplay('seed-a', a, refs)).toBe(true)
    expect(verifyCheckFaultReplay('seed-b', b, refs)).toBe(true)
    expect(planCheckFailures()).toEqual([
      ['ci/lint', 'ci/test', 'ci/typecheck'],
      ['ci/test', 'ci/typecheck'],
      ['ci/test'],
    ])
  })

  it('只改报告、漏注入、未消费、错误次序、复用 HEAD 或缺失终态凭据均失败', async () => {
    const a = await sample('seed-a')
    const b = await sample('seed-b')
    for (const edited of [
      { seed_commitment: a.seed_commitment, planned: a.planned },
      { ...b, seed_commitment: a.seed_commitment, planned: a.planned },
      { ...a, injected: a.injected.slice(1) },
      { ...a, consumed: [] },
      { ...a, consumed: [...a.consumed].reverse() },
      { ...a, consumed: a.consumed.map((row) => ({ ...row, head_sha: merge })) },
      {
        ...a,
        injected: a.injected.map((row) => ({ ...row, head_sha: merge })),
        consumed: a.consumed.map((row) => ({ ...row, head_sha: merge })),
      },
      { ...a, prelude: undefined },
      { ...a, prelude: { ...a.prelude, injected: [] } },
      { ...a, prelude: { ...a.prelude, consumed: b.prelude.consumed } },
      {
        ...a,
        prelude: {
          ...a.prelude,
          consumed: a.prelude.consumed.map((event) => ({ ...event, seq: '100' })),
        },
      },
      {
        ...a,
        prelude: { ...a.prelude, bound_review: { ...a.prelude.bound_review, head_sha: merge } },
      },
      { ...a, hotspot_wait: undefined },
      { ...a, hotspot_wait: { ...a.hotspot_wait, logical_wait_ms: 22 } },
      { ...a, hotspot_wait: { ...a.hotspot_wait, reobserved_seq: '36' } },
      { ...a, late_supplement: undefined },
      { ...a, late_supplement: { ...a.late_supplement, previous_head: reviewed } },
      { ...a, late_supplement: { ...a.late_supplement, checked_head: '7'.repeat(40) } },
      { ...a, late_supplement: { ...a.late_supplement, rework_seq: '105' } },
      { ...a, late_supplement: { ...a.late_supplement, verified_ledger_revision: 2 } },
      { ...a, late_supplement: { ...a.late_supplement, merged_artifact_digest: supplementBody } },
      { ...a, root_lease: undefined },
      { ...a, root_lease: { ...a.root_lease, old_success_records: 1 } },
      { ...a, root_lease: { ...a.root_lease, successor_commit: merge } },
      { ...a, terminal: 'WAITING_HUMAN' },
    ])
      expect(verifyCheckFaultReplay('seed-a', edited, refs)).toBe(false)
    expect(verifyCheckFaultReplay('seed-b', a, refs)).toBe(false)
    expect(verifyCheckFaultReplay('seed-a', a, [])).toBe(false)
  })
})
