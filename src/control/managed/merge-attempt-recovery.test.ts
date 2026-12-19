import type { PoolClient } from 'pg'
import { beforeEach, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { ManagedActionOutboxClaim } from '../../contracts/managed.js'
import type { PullRequestState } from '../../contracts/pull-request-state.js'
import type { ManagedActionIntent, ManagedExecutionPermit } from '../../generated/managed.js'
import { MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS } from '../../shared/managed-limits.js'
import { type ManagedActionGatewayDeps, reconcileUncertainActions } from './action-gateway.js'
import { markActionExecuting, outboxRow } from './action-store.js'
import { legacyDirectAttempt } from './merge-attempt-mode.js'

const store = vi.hoisted(() => ({
  query: vi.fn(),
  expireExecutingActions: vi.fn(),
  listUncertainActions: vi.fn(),
  markReconciledRetry: vi.fn(),
  deferUncertainObservation: vi.fn(),
}))

vi.mock('../../fact/db.js', async (load) => ({
  ...(await load<typeof import('../../fact/db.js')>()),
  asRole: async (_role: unknown, fn: (client: Pick<PoolClient, 'query'>) => Promise<unknown>) =>
    fn({ query: store.query }),
}))

vi.mock('./action-store.js', async (load) => ({
  ...(await load<typeof import('./action-store.js')>()),
  ...store,
}))

const NOW = '2026-12-15T12:00:00.000Z'
const due = (delay = MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS) =>
  new Date(Date.parse(NOW) + delay).toISOString()

const intent: ManagedActionIntent = {
  schema_version: '1.0',
  id: 'intent-fixture',
  project_id: 'project-fixture',
  repo_id: 'repo-fixture',
  task_id: 'task-fixture',
  action: 'merge_pr',
  remote_url: 'https://github.invalid/example/repo.git',
  base_branch: 'main',
  head_branch: 'ai/fixture',
  head_sha: 'a'.repeat(40),
  diff_digest: 'fixture-diff',
  environment: 'test',
  reversibility: 'reversible',
  affected_resources: ['base:main'],
  pr_number: 7,
  merge_method: 'squash',
  pr_title: 'fixture',
  pr_body: 'fixture',
  idempotency_key: 'fixture-intent',
  created_at: NOW,
}

const open: PullRequestState = {
  number: 7,
  url: 'https://github.invalid/example/repo/pull/7',
  state: 'open',
  merged: false,
  mergedAt: null,
  mergeSha: null,
  closedAt: null,
  baseBranch: 'main',
  headSha: intent.head_sha,
}

const permitIdentity = {
  action_intent_id: intent.id,
  id: 'prior-permit-fixture',
  fencing_token: 3,
}

const legacy = legacyDirectAttempt(permitIdentity)

function restore(
  result: unknown,
  permitId: string | null = permitIdentity.id,
): ManagedActionOutboxClaim {
  // 只替换持久层；每次从序列化后的当前行重新加载，保留实际生产的 gateway 和行解码器。
  const raw: unknown = JSON.parse(
    JSON.stringify({
      id: 'outbox-fixture',
      action_intent_id: intent.id,
      status: 'UNCERTAIN',
      attempts: 1,
      fence: 3,
      permit_id: permitId,
      lease_token: null,
      lease_until: null,
      remote_kind: null,
      remote_id: null,
      remote_url: null,
      last_error: null,
      next_attempt_at: null,
      created_at: NOW,
      updated_at: NOW,
      result,
    }),
  )
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('合成 outbox 行不可解析')
  return { intent, outbox: outboxRow(Object.fromEntries(Object.entries(raw))) }
}

function gateways(
  state: ReturnType<NonNullable<ManagedActionGatewayDeps['pullRequestStates']>['getPullRequest']>,
) {
  return {
    now: () => NOW,
    push: { push: vi.fn(), inspect: vi.fn() },
    pullRequests: { createPullRequest: vi.fn() },
    pullRequestMerge: { mergePullRequest: vi.fn(), deleteBranch: vi.fn() },
    pullRequestStates: { getPullRequest: vi.fn(() => state) },
  } satisfies ManagedActionGatewayDeps
}

beforeEach(() => {
  vi.resetAllMocks()
  store.expireExecutingActions.mockResolvedValue(0)
})

it.each([
  {
    label: '显式异步',
    envelope: { merge_attempt: { ...legacy.merge_attempt, mode: 'native_async' } },
  },
  { label: '显式不明', envelope: { merge_attempt: { ...legacy.merge_attempt, mode: 'unknown' } } },
  { label: '缺少绑定', envelope: { merge_attempt: { version: 1, mode: 'legacy_direct' } } },
  { label: '旧 fence', envelope: { merge_attempt: { ...legacy.merge_attempt, fence: 2 } } },
  {
    label: '错 intent',
    envelope: { merge_attempt: { ...legacy.merge_attempt, intent_id: 'wrong' } },
  },
  { label: '旧直合标记但无当前许可', envelope: legacy, permitId: null },
])('$label：恢复后 open 且同头仍只回查', async ({ envelope, permitId }) => {
  const claim = restore(envelope, permitId)
  store.listUncertainActions.mockResolvedValueOnce([claim])
  const deps = gateways(Promise.resolve(ok(open)))
  expect(await reconcileUncertainActions(deps)).toMatchObject({
    ok: true,
    value: [{ status: 'UNCERTAIN' }],
  })
  expect(deps.pullRequestStates.getPullRequest).toHaveBeenCalledWith({
    repoId: intent.repo_id,
    remoteUrl: intent.remote_url,
    number: 7,
    reconciliationObservation: true,
  })
  expect(store.deferUncertainObservation).toHaveBeenCalledOnce()
  expect(store.deferUncertainObservation).toHaveBeenCalledWith(claim, due())
  expect(store.markReconciledRetry).not.toHaveBeenCalled()
  expect(deps.push.push).not.toHaveBeenCalled()
  expect(deps.pullRequests.createPullRequest).not.toHaveBeenCalled()
  expect(deps.pullRequestMerge.mergePullRequest).not.toHaveBeenCalled()
})

it.each([null, legacy])('已知旧同步尝试 %j 只交回正常执行路径', async (envelope) => {
  const claim = restore(envelope)
  store.listUncertainActions.mockResolvedValueOnce([claim])
  store.markReconciledRetry.mockResolvedValueOnce(ok({ ...claim.outbox, status: 'PENDING' }))
  const deps = gateways(Promise.resolve(ok(open)))
  expect(await reconcileUncertainActions(deps)).toMatchObject({
    ok: true,
    value: [{ status: 'PENDING' }],
  })
  expect(store.markReconciledRetry).toHaveBeenCalledOnce()
  expect(store.deferUncertainObservation).not.toHaveBeenCalled()
  expect(deps.pullRequestMerge.mergePullRequest).not.toHaveBeenCalled()
  expect(deps.pullRequestMerge.deleteBranch).not.toHaveBeenCalled()
})

it('异步回查返回限流时，使用该动作的观察下界而不是回队', async () => {
  const claim = restore({ merge_attempt: { ...legacy.merge_attempt, mode: 'native_async' } })
  store.listUncertainActions.mockResolvedValueOnce([claim])
  const deps = gateways(
    Promise.resolve(
      err({
        ...makeError('HARNESS_UNAVAILABLE', '合成限流响应'),
        rateLimit: {
          provider: 'github',
          status: 403,
          basis: 'retry_after',
          notBeforeMs: Date.parse(due(120_000)),
        },
      }),
    ),
  )
  expect(await reconcileUncertainActions(deps)).toMatchObject({
    ok: true,
    value: [{ status: 'UNCERTAIN' }],
  })
  expect(store.deferUncertainObservation).toHaveBeenCalledWith(claim, due(120_000))
  expect(store.markReconciledRetry).not.toHaveBeenCalled()
  expect(deps.pullRequestMerge.mergePullRequest).not.toHaveBeenCalled()
})

it.each([permitIdentity.id, null])(
  '正常直合或已清除旧许可的重排（当前 permit=%s）仅在新许可可用后换标记',
  async (priorPermitId) => {
    const permit: ManagedExecutionPermit = {
      schema_version: '1.0',
      id: 'current-permit-fixture',
      action_intent_id: intent.id,
      project_id: intent.project_id,
      repo_id: intent.repo_id,
      action: 'merge_pr',
      authorization: {
        kind: 'delegation_policy',
        id: 'fixture-policy',
        version: 1,
        rule_id: 'fixture',
        digest: 'fixture',
      },
      authorization_epoch: 0,
      task_control_generation: 0,
      budget: {},
      expected_sha: intent.head_sha,
      diff_digest: intent.diff_digest,
      target_digest: 'fixture-target',
      required_checks: [],
      environment: intent.environment,
      fencing_token: 4,
      idempotency_key: 'fixture-permit',
      issued_at: NOW,
      expires_at: due(),
      status: 'VALID',
    }
    const lease = (result: unknown): ManagedActionOutboxClaim => {
      const claim = restore(result, priorPermitId)
      return {
        ...claim,
        outbox: { ...claim.outbox, status: 'LEASED', lease_token: 'fixture-lease' },
      }
    }
    const direct = lease(legacy)
    expect(direct.outbox.result).toEqual(legacy)
    expect(direct.outbox.permit_id).toBe(priorPermitId)
    expect(
      await markActionExecuting(direct, { ...permit, id: permitIdentity.id }, NOW, 'legacy_direct'),
    ).toMatchObject({ ok: false, error: { kind: 'PROTOCOL_ERROR' } })
    expect(
      await markActionExecuting(
        direct,
        { ...permit, fencing_token: permitIdentity.fencing_token },
        NOW,
        'legacy_direct',
      ),
    ).toMatchObject({ ok: false, error: { kind: 'PROTOCOL_ERROR' } })
    expect(store.query).not.toHaveBeenCalled()
    store.query.mockResolvedValueOnce({ rows: [{ available: false }] })
    expect(await markActionExecuting(direct, permit, NOW, 'legacy_direct')).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(store.query).toHaveBeenCalledTimes(1)
    expect(direct.outbox.result).toEqual(legacy)
    const nextAttempt = legacyDirectAttempt(permit)
    store.query
      .mockResolvedValueOnce({ rows: [{ available: true }] })
      .mockImplementationOnce(async (sql: string, values: readonly unknown[]) => {
        expect(sql).toMatch(/status='EXECUTING',permit_id=\$2,fence=\$3/)
        expect(sql).toContain('result = CASE WHEN $7::jsonb IS NULL')
        expect(values).toEqual([
          NOW,
          permit.id,
          4,
          due(300_000),
          direct.outbox.id,
          direct.outbox.lease_token,
          JSON.stringify(nextAttempt),
        ])
        return {
          rows: [
            {
              ...direct.outbox,
              status: 'EXECUTING',
              permit_id: permit.id,
              fence: permit.fencing_token,
              result: nextAttempt,
            },
          ],
        }
      })
    expect(await markActionExecuting(direct, permit, NOW, 'legacy_direct')).toMatchObject({
      ok: true,
      value: { status: 'EXECUTING', result: nextAttempt },
    })
    for (const mode of ['native_async', 'unknown']) {
      const notDirect = lease({ merge_attempt: { ...legacy.merge_attempt, mode } })
      expect(await markActionExecuting(notDirect, permit, NOW, 'legacy_direct')).toMatchObject({
        ok: false,
        error: { kind: 'PROTOCOL_ERROR' },
      })
    }
    expect(store.query).toHaveBeenCalledTimes(3)
  },
)

it('回查后同 id 仍 UNCERTAIN 但尝试模式已变：CAS 拒绝旧直合观察，不撤许可、不唤醒', async () => {
  const actual = await vi.importActual<typeof import('./action-store.js')>('./action-store.js')
  const selected = restore(legacy)
  const current = restore({ merge_attempt: { ...legacy.merge_attempt, mode: 'native_async' } })
  expect(current.outbox).toMatchObject({
    id: selected.outbox.id,
    status: 'UNCERTAIN',
    attempts: selected.outbox.attempts,
    fence: selected.outbox.fence,
    permit_id: selected.outbox.permit_id,
  })
  store.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockImplementationOnce(async (sql: string, values: readonly unknown[]) => {
      expect(sql).toContain("WHERE id=$3 AND status='UNCERTAIN'")
      expect(sql).toContain('action_intent_id=$4 AND attempts=$5 AND fence=$6')
      expect(sql).toContain('permit_id IS NOT DISTINCT FROM $7::uuid')
      expect(sql).toContain('result IS NOT DISTINCT FROM $8::jsonb')
      expect(values.slice(2)).toEqual([
        selected.outbox.id,
        intent.id,
        current.outbox.attempts,
        current.outbox.fence,
        current.outbox.permit_id,
        JSON.stringify(selected.outbox.result),
      ])
      return { rows: values[7] === JSON.stringify(current.outbox.result) ? [current.outbox] : [] }
    })
  expect(await actual.markReconciledRetry(selected, '合成直合未完成回执', NOW)).toMatchObject({
    ok: false,
    error: { kind: 'CONFLICT' },
  })
  expect(store.query).toHaveBeenCalledTimes(3)
})
