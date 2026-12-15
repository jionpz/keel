/** #589：只核对 base-02 已执行的组合段和三轮 CI 故障，不把全局盲测计划算作注入。 */
import { z } from 'zod'
import type { RequiredCheckGateway } from '../contracts/required-checks.js'
import { canonicalJson } from '../shared/canonical-json.js'
import { computeFaultSeedCommitment, createSeededFaultScheduler } from './fault-schedule.js'

export const REPLAY_CHECK_NAMES = ['ci/lint', 'ci/typecheck', 'ci/test'] as const

/** 置换修复次序，每轮失败集合严格收缩；无 seed 保留原有回放顺序。 */
export function planCheckFailures(seed?: string): readonly (readonly string[])[] {
  const order = seed
    ? createSeededFaultScheduler(seed).permute(REPLAY_CHECK_NAMES)
    : REPLAY_CHECK_NAMES
  return order.map((_, index) => order.slice(index).sort())
}

const preludeFaultIds = ['check-not-triggered', 'fault-pr-comment-truncation'] as const

export function planCheckRecoveryPrelude(seed: string) {
  return createSeededFaultScheduler(seed).permute(preludeFaultIds)
}

const sha = z.string().regex(/^[a-f0-9]{40}$/)
const observation = z.strictObject({
  head_sha: sha,
  failed: z.array(z.string()),
})
const preludeInjected = z.strictObject({
  id: z.enum(preludeFaultIds),
  head_sha: sha,
})
const preludeEvidence = z.strictObject({
  scope: z.literal('same_original_partial'),
  planned: z.array(z.enum(preludeFaultIds)),
  injected: z.array(preludeInjected),
  consumed: z.array(
    preludeInjected.extend({
      event: z.enum(['ManagedCheckAutoReobserved', 'ManagedPrReviewObservationDegraded']),
      seq: z.string().regex(/^[1-9][0-9]*$/),
    }),
  ),
  bound_review: z.strictObject({
    head_sha: sha,
    refused_before_complete_observation: z.literal(true),
  }),
})
const rootLeaseEvidence = z.strictObject({
  id: z.literal('fault-root-lease-expiry'),
  injected_old_commit: sha,
  old_verifier_result: z.literal('CONFLICT'),
  old_success_records: z.literal(0),
  successor_commit: sha,
  successor_success_records: z.literal(1),
  successor_seq: z.string().regex(/^[1-9][0-9]*$/),
})
const hotspotEvidence = z.strictObject({
  id: z.literal('fault-hotspot-wait'),
  holder_task_id: z.string().uuid(),
  logical_wait_ms: z
    .number()
    .int()
    .min(15 * 60_000),
  wait_seq: z.string().regex(/^[1-9][0-9]*$/),
  reobserved_seq: z.string().regex(/^[1-9][0-9]*$/),
  wake_seq: z.string().regex(/^[1-9][0-9]*$/),
  holder_terminal: z.literal('CANCELLED'),
})
const lateSupplementEvidence = z.strictObject({
  id: z.literal('fault-trusted-supplement-late'),
  comment_id: z.number().int().positive(),
  body_digest: z.string().regex(/^[a-f0-9]{64}$/),
  previous_head: sha,
  blocked_merge_outbox: z.string().uuid(),
  recorded_seq: z.string().regex(/^[1-9][0-9]*$/),
  rework_seq: z.string().regex(/^[1-9][0-9]*$/),
  superseded_obligation: z.string().regex(/^obl-[a-f0-9]{12}(?:-\d+)?$/),
  current_obligation: z.string().regex(/^obl-[a-f0-9]{12}(?:-\d+)?$/),
  ledger_revision: z.number().int().min(2),
  verified_ledger_revision: z.number().int().min(2),
  checked_head: sha,
  merged_artifact_digest: z.string().regex(/^[a-f0-9]{64}$/),
})
const ownerChoiceEvidence = z.strictObject({
  id: z.literal('fault-owner-preference-tradeoff'),
  request_id: z.string().uuid(),
  revision: z.number().int().positive(),
  notice_revision: z.number().int().positive(),
  notice_comment_id: z.number().int().positive(),
  human_choices: z.literal(1),
  choice: z.literal('drop_legacy_and_continue'),
  answer_seq: z.string().regex(/^[1-9][0-9]*$/),
  merged_artifact_digest: z.string().regex(/^[a-f0-9]{64}$/),
})
const checkReplay = z.strictObject({
  seed_commitment: z.string(),
  prelude: preludeEvidence,
  root_lease: rootLeaseEvidence,
  late_supplement: lateSupplementEvidence,
  hotspot_wait: hotspotEvidence,
  owner_choice: ownerChoiceEvidence.optional(),
  planned: z.array(z.array(z.string())),
  injected: z.array(observation),
  consumed: z.array(observation.extend({ round: z.number().int().positive() })),
  consumer: z.literal('ManagedCiReworkRequested'),
  terminal: z.literal('DONE'),
  merge_sha: sha,
})
export type CheckFaultReplay = z.infer<typeof checkReplay>

/** 只记录实际返回给生产消费者的失败事实，不能从计划复制。 */
export function recordCheckInjections(
  gateway: RequiredCheckGateway,
  injected: CheckFaultReplay['injected'],
): RequiredCheckGateway {
  return {
    async observeRequiredChecks(input) {
      const snapshot = await gateway.observeRequiredChecks(input)
      if (snapshot.ok) {
        injected.push({
          head_sha: snapshot.value.headSha,
          failed: snapshot.value.checks
            .filter((check) => check.conclusion === 'failure')
            .map((check) => check.name)
            .sort(),
        })
      }
      return snapshot
    },
  }
}

function verifyCheckRecoveryPrelude(seed: string, receipt: CheckFaultReplay) {
  const { prelude, injected, consumed } = receipt
  const initialHead = injected[0]?.head_sha
  const lastFailedHead = consumed.at(-1)?.head_sha
  const planned = planCheckRecoveryPrelude(seed)
  return (
    canonicalJson(prelude.planned) === canonicalJson(planned) &&
    prelude.injected.length === planned.length &&
    prelude.consumed.length === planned.length &&
    !!lastFailedHead &&
    prelude.bound_review.head_sha !== lastFailedHead &&
    planned.every((id, index) => {
      const sent = prelude.injected[index]
      const witnessed = prelude.consumed[index]
      const previous = prelude.consumed[index - 1]
      const event =
        id === 'check-not-triggered'
          ? 'ManagedCheckAutoReobserved'
          : 'ManagedPrReviewObservationDegraded'
      return (
        sent?.id === id &&
        sent.head_sha === initialHead &&
        witnessed?.id === id &&
        witnessed.head_sha === sent.head_sha &&
        witnessed.event === event &&
        (previous === undefined || BigInt(previous.seq) < BigInt(witnessed.seq))
      )
    })
  )
}

function verifyLateSupplement(receipt: CheckFaultReplay, evidence: readonly string[]) {
  const { late_supplement: late, prelude, consumed } = receipt
  const degraded = prelude.consumed.at(-1)
  return (
    degraded !== undefined &&
    BigInt(degraded.seq) < BigInt(late.recorded_seq) &&
    BigInt(late.recorded_seq) < BigInt(late.rework_seq) &&
    late.checked_head === prelude.bound_review.head_sha &&
    late.previous_head !== late.checked_head &&
    late.superseded_obligation !== late.current_obligation &&
    late.verified_ledger_revision >= late.ledger_revision &&
    consumed.every(
      ({ head_sha }) => head_sha !== late.previous_head && head_sha !== late.checked_head,
    ) &&
    evidence.includes(`spec-supplement:${late.comment_id}:${late.body_digest}`) &&
    evidence.includes(`merged-artifact:${late.merged_artifact_digest}`)
  )
}

function verifyHotspot(receipt: CheckFaultReplay, evidence: readonly string[]) {
  const { hotspot_wait: hot, prelude } = receipt
  const first = prelude.consumed[0]
  return (
    first !== undefined &&
    BigInt(hot.wait_seq) < BigInt(hot.reobserved_seq) &&
    BigInt(hot.reobserved_seq) < BigInt(hot.wake_seq) &&
    BigInt(hot.wake_seq) < BigInt(first.seq) &&
    evidence.includes(`hotspot-recovered:${hot.holder_task_id}:${hot.wake_seq}`)
  )
}

function verifyOwnerChoice(receipt: CheckFaultReplay, evidence: readonly string[]) {
  const { owner_choice: choice, prelude, hotspot_wait, late_supplement } = receipt
  if (choice === undefined) return !evidence.some((ref) => ref.startsWith('owner-choice:'))
  const first = prelude.consumed[0]
  return (
    first !== undefined &&
    BigInt(hotspot_wait.wake_seq) < BigInt(choice.answer_seq) &&
    BigInt(choice.answer_seq) < BigInt(first.seq) &&
    choice.merged_artifact_digest === late_supplement.merged_artifact_digest &&
    choice.revision === choice.notice_revision + 1 &&
    evidence.includes(
      `owner-choice:${choice.request_id}:${choice.revision}:${choice.notice_comment_id}`,
    )
  )
}

/** 从原始 seed 重新算计划，逐次对照网关返回与独立的持久化事件，而非报告自述。 */
export function verifyCheckFaultReplay(
  seed: string,
  receipt: unknown,
  evidence: readonly string[],
): boolean {
  const parsed = checkReplay.safeParse(receipt)
  if (!parsed.success || !seed.trim() || !Array.isArray(evidence)) return false
  const { seed_commitment, planned, injected, consumed, merge_sha } = parsed.data
  const expected = planCheckFailures(seed)
  if (
    seed_commitment !== computeFaultSeedCommitment(seed) ||
    canonicalJson(planned) !== canonicalJson(expected) ||
    injected.length !== expected.length ||
    consumed.length !== expected.length ||
    new Set(injected.map((sample) => sample.head_sha)).size !== expected.length ||
    !evidence.includes(`merge:${merge_sha}`) ||
    !evidence.includes(`reviewed-head:${parsed.data.prelude.bound_review.head_sha}`) ||
    !verifyCheckRecoveryPrelude(seed, parsed.data) ||
    !verifyLateSupplement(parsed.data, evidence) ||
    !verifyHotspot(parsed.data, evidence) ||
    !verifyOwnerChoice(parsed.data, evidence) ||
    parsed.data.root_lease.injected_old_commit !== parsed.data.root_lease.successor_commit ||
    !evidence.includes(`root-verified:${parsed.data.root_lease.successor_commit}`)
  )
    return false
  return expected.every((failed, i) => {
    const observed = injected[i]
    const recorded = consumed[i]
    return (
      observed !== undefined &&
      recorded !== undefined &&
      observed.head_sha === recorded.head_sha &&
      recorded.round === i + 1 &&
      canonicalJson(observed.failed) === canonicalJson(failed) &&
      canonicalJson(recorded.failed) === canonicalJson(failed)
    )
  })
}
