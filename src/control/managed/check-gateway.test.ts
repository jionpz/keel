import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { PullRequestGateway, PullRequestInfo } from '../../contracts/git-provider.js'
import type {
  GitPushGateway,
  GitPushInput,
  GitPushInspectInput,
  GitPushInspectResult,
  GitPushResult,
} from '../../contracts/git-push.js'
import type { ManagedCheckGatewayResult } from '../../contracts/managed.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { asOwner, asOwnerTx, asRole, closePool } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import {
  fixtureTicketPackage,
  waitForTicketLockWaiter,
} from '../../test-support/ticket-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { enqueueActionIntent } from './action-store.js'
import { evaluateRequiredChecks, runCheckGatewayOnce } from './check-gateway.js'
import { reconcileManagedPullRequest } from './check-reconcile.js'
import { answerCheckReobservation, requestCheckReobservation } from './check-recovery.js'
import {
  claimCheckTarget,
  deferCheck,
  finalizeCheckFailed,
  finalizeCheckReady,
  listCheckEvidence,
} from './check-store.js'
import {
  answerManagedTicketDecision,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import { pauseManagedTicket, resumeManagedTicket } from './ticket-control.js'
import { createManagedTicketTask, getManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'

// 这些用例会真实启动 PostgreSQL、Git 子进程并执行多阶段编排；5 秒默认预算在隔离环境中会截断正常执行。
// 仅把本文件预算提高到 30 秒，不改变产品逻辑或整仓默认值。
vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:01:00.000Z'
const PR_NUMBER = 7
const PR_URL = 'https://example.test/pull/7'
const ALT_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

class FakePush implements GitPushGateway {
  constructor(private readonly expectedSha: string) {}

  async inspect(_input: GitPushInspectInput): Promise<Result<GitPushInspectResult>> {
    return ok({ state: 'present', headSha: this.expectedSha })
  }

  async push(input: GitPushInput): Promise<Result<GitPushResult>> {
    return ok({ headSha: input.headSha, created: true })
  }
}

class FakePullRequests implements PullRequestGateway {
  async createPullRequest(): Promise<Result<PullRequestInfo>> {
    return ok({ number: PR_NUMBER, url: PR_URL, created: true })
  }
}

class FakeChecks implements RequiredCheckGateway {
  calls = 0
  error?: KeelError
  expectedHeadSha?: string
  lastObservationInput?: RequiredCheckObservationInput
  patch: Partial<RequiredCheckSnapshot> = {}
  facts: readonly RequiredCheckFact[] = [
    {
      name: 'test',
      source: 'check_run',
      conclusion: 'success',
      externalId: 'run-1',
      detailsUrl: 'https://example.test/check/1',
    },
  ]

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.calls++
    this.lastObservationInput = input
    if (input.expectedHeadSha !== undefined) this.expectedHeadSha = input.expectedHeadSha
    if (this.error !== undefined) return err(this.error)
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: PR_URL,
      prState: 'open',
      headBranch: 'ai/ticket-gateway',
      baseBranch: 'main',
      headSha: '1111111111111111111111111111111111111111',
      observedAt: input.observedAt,
      checks: this.facts,
      ...this.patch,
    })
  }
}

interface Seeded {
  readonly taskId: string
  readonly root: string
  readonly head: string
  readonly policyId: string
}

function policyFor(projectId: string, requiredChecks: readonly string[]): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'ticket-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner',
    approved_at: '2026-11-10T00:00:00.000Z',
    valid_from: '2026-11-10T00:00:00.000Z',
    rules: [
      {
        id: 'push-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: [...requiredChecks],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-10T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function seedAction(
  options: {
    readonly requiredChecks?: readonly string[]
    readonly checkTimeoutMs?: number
    readonly repoCheckTimeoutMs?: number
    readonly policyValidUntil?: string
  } = {},
): Promise<Seeded & { readonly checks: FakeChecks; readonly targetId: string }> {
  const base = await mkdtemp(join(tmpdir(), 'keel-check-'))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await writeFile(join(root, 'README.md'), '# fixture\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'checkout', '-b', 'ai/ticket-gateway')
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,check_timeout_ms)
       VALUES($1,'local',$2,'main',$3,$4)`,
      [repoId, `file://${remote}`, root, options.repoCheckTimeoutMs ?? null],
    ),
  )
  const packagePath = join(base, 'ticket-package.json')
  await writeFile(
    packagePath,
    JSON.stringify({
      ...fixtureTicketPackage({ ticketId: 'JT-02E' }),
      completion_target: 'pr_ready',
    }),
  )
  const created = await createManagedTicketTask(repoId, packagePath, root)
  if (!created.ok) throw new Error(created.error.detail)
  await asRole('keel_control', (c) =>
    c.query(`UPDATE managed_ticket_task SET current_stage='land' WHERE id=$1`, [created.value]),
  )
  const baseline = await git(root, 'rev-parse', 'HEAD')
  await writeFile(join(root, 'feature.txt'), 'feature\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'feature')
  const head = await git(root, 'rev-parse', 'HEAD')
  const diff = await diffDigest(root, baseline, head)
  if (!diff.ok) throw new Error(diff.error.detail)
  const policy = {
    ...policyFor(repoId, options.requiredChecks ?? ['test']),
    ...(options.policyValidUntil === undefined ? {} : { valid_until: options.policyValidUntil }),
  }
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)
  await asRole('keel_control', async (c) => {
    await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [created.value])
    return enqueueActionIntent(c, {
      task_id: created.value,
      project_id: repoId,
      repo_id: repoId,
      remote_url: `file://${remote}`,
      base_branch: 'main',
      head_branch: 'ai/ticket-gateway',
      head_sha: head,
      diff_digest: diff.value,
      environment: 'production',
      reversibility: 'reversible',
      affected_resources: [`file://${remote}`, 'branch:ai/ticket-gateway', 'base:main'],
      pr_title: 'JT-02E fixture',
      pr_body: 'fixture body',
      created_at: NOW,
    })
  })
  const checks = new FakeChecks()
  checks.patch = { headSha: head }
  const gateway = await runActionGatewayOnce({
    push: new FakePush(head),
    pullRequests: new FakePullRequests(),
    now: () => NOW,
    ...(options.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: options.checkTimeoutMs }),
  })
  if (!gateway.ok || gateway.value === null || gateway.value.status !== 'SUCCEEDED')
    throw new Error('fixture action gateway 未成功')
  const evidence = await listCheckEvidence({ taskId: created.value })
  const targetId = evidence[0]?.target.id
  if (targetId === undefined) throw new Error('fixture 没有 check target')
  return {
    taskId: created.value,
    root,
    head,
    policyId: policy.id,
    checks,
    targetId,
  }
}

function requireCheckResult(
  result: Result<ManagedCheckGatewayResult | null>,
): ManagedCheckGatewayResult {
  if (!result.ok) throw new Error(`${result.error.kind}: ${result.error.detail}`)
  if (result.value === null) throw new Error('check gateway 没有认领 target')
  return result.value
}

describe('managed required check gateway', () => {
  it('准确 head 的全部 required check 显式 success 后才进入 PR_READY，并保存证据链', async () => {
    const seeded = await seedAction()
    const before = await getManagedTicket(seeded.taskId)
    expect(before.ok && before.value.status).toBe('PR_OPENED')

    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(result.status).toBe('READY')
    expect(result.evidenceDigest).toMatch(/^[a-f0-9]{64}$/)

    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('PR_READY')
    const evidence = await listCheckEvidence({ targetId: seeded.targetId })
    expect(evidence).toHaveLength(1)
    expect(evidence[0]?.target).toMatchObject({
      status: 'READY',
      head_sha: seeded.head,
      pr_number: PR_NUMBER,
      required_checks: ['test'],
    })
    expect(evidence[0]?.observations).toEqual([
      expect.objectContaining({
        repo: 'acme/widget',
        pr_number: PR_NUMBER,
        head_sha: seeded.head,
        check_name: 'test',
        conclusion: 'success',
        observed_at: LATER,
      }),
    ])

    // 不是只读 catalog：同一真实 READY 行允许维护时点，拒绝改成另一条合法形状但错误的提交证据。
    const settled = evidence[0]?.target
    if (settled === undefined) throw new Error('缺少实际 READY 目标')
    const rejectedId = randomUUID()
    // 原目标由正式 writer 成功插入；修改一个具备合法形状的绑定字段，须命中 BEFORE INSERT 而非唯一键/FK。
    await expect(
      asRole('keel_control', (c) =>
        c.query(
          `INSERT INTO managed_check_target
       SELECT (jsonb_populate_record(NULL::managed_check_target,to_jsonb(t) ||
         jsonb_build_object('id',$2::uuid,'base_branch',$3::text))).*
       FROM managed_check_target t WHERE t.id=$1 RETURNING id`,
          [
            settled.id,
            rejectedId,
            settled.base_branch === 'other-fixture' ? 'fixture-alt' : 'other-fixture',
          ],
        ),
      ),
    ).rejects.toThrow('check target does not match action intent and execution permit')
    expect(await listCheckEvidence({ targetId: rejectedId })).toEqual([])

    const otherTree =
      settled.integration_tree_sha === 'd'.repeat(40) ? 'e'.repeat(40) : 'd'.repeat(40)
    await expect(
      asRole('keel_control', (c) =>
        c.query('UPDATE managed_check_target SET integration_tree_sha=$2 WHERE id=$1', [
          settled.id,
          otherTree,
        ]),
      ),
    ).rejects.toThrow('check target integration evidence is immutable after READY')
    const touched = await asRole('keel_control', (c) =>
      c.query<{
        status: string
        head_sha: string
        integration_tree_sha: string | null
      }>(
        'UPDATE managed_check_target SET updated_at=$2 WHERE id=$1 RETURNING status,head_sha,integration_tree_sha',
        [settled.id, new Date(Date.parse(LATER) + 1000).toISOString()],
      ),
    )
    expect(touched.rows).toEqual([
      {
        status: 'READY',
        head_sha: settled.head_sha,
        integration_tree_sha: settled.integration_tree_sha,
      },
    ])
    console.info(
      JSON.stringify({
        fixture: 'check-target-ready-integration-evidence-immutable-v1',
        stayed_ready: true,
        shape_valid_changed_tree_rejected: true,
        metadata_update_row_count: touched.rowCount,
        different_insert_binding_rejected: true,
      }),
    )
  })

  it('required check 缺失时不完成，截止后进入 PR_CHECKS_FAILED', async () => {
    const seeded = await seedAction({ requiredChecks: ['test', 'integration'] })
    const first = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => NOW }),
    )
    expect(first.status).toBe('CHECKING')
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('CHECKING')

    const timedOut = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        now: () => '2026-11-11T00:31:00.000Z',
      }),
    )
    expect(timedOut.status).toBe('FAILED')
    expect(timedOut.error).toContain('CHECK_TIMEOUT')
    const failed = await getManagedTicket(seeded.taskId)
    expect(failed.ok && failed.value.status).toBe('PR_CHECKS_FAILED')
  })

  it.each(['cancelled', 'timed_out'])(
    '精确同头仅 %s 保留原检查预算，后续真实结论才决定；真实汇总红灯优先',
    async (conclusion) => {
      const seeded = await seedAction({ requiredChecks: ['required'] })
      const fact = {
        name: 'required',
        source: 'check_run' as const,
        conclusion,
        externalId: 'run-1',
        detailsUrl: null,
      }
      seeded.checks.facts = [fact]
      const interrupted = requireCheckResult(
        await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
      )
      expect(interrupted.status).toBe('CHECKING')
      expect(interrupted.error).toContain('在原提交上')
      const ticket = await getManagedTicket(seeded.taskId)
      expect(ticket.ok && ticket.value.status).toBe('CHECKING')
      expect(
        (await listCheckEvidence({ targetId: seeded.targetId }))[0]?.observations.some(
          (o) => o.conclusion === conclusion,
        ),
      ).toBe(true)
      expect(
        evaluateRequiredChecks(
          ['required', 'aggregate'],
          [
            { checkName: 'required', conclusion },
            { checkName: 'aggregate', conclusion: 'failure' },
          ],
        ).status,
      ).toBe('FAILED')
      seeded.checks.facts = [{ ...fact, conclusion: 'success', externalId: 'run-2' }]
      expect(
        requireCheckResult(
          await runCheckGatewayOnce({
            checks: seeded.checks,
            now: () => '2026-11-11T00:03:00.000Z',
          }),
        ).status,
      ).toBe('READY')
    },
  )

  it('pending 或 failure 结论都不能放行', async () => {
    const pending = await seedAction()
    pending.checks.facts = [
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'pending',
        externalId: 'run-2',
        detailsUrl: null,
      },
    ]
    expect(
      requireCheckResult(await runCheckGatewayOnce({ checks: pending.checks, now: () => LATER }))
        .status,
    ).toBe('CHECKING')

    const failure = await seedAction()
    failure.checks.facts = [
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-3',
        detailsUrl: null,
      },
    ]
    expect(
      requireCheckResult(await runCheckGatewayOnce({ checks: failure.checks, now: () => LATER }))
        .status,
    ).toBe('FAILED')
    const task = await getManagedTicket(failure.taskId)
    expect(task.ok && task.value.status).toBe('PR_CHECKS_FAILED')
  })

  it('SHA-A 的绿色 check 不能满足 SHA-B 目标', async () => {
    const seeded = await seedAction()
    seeded.checks.patch = { headSha: ALT_SHA }
    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(seeded.checks.expectedHeadSha).toBe(seeded.head)
    expect(result.status).toBe('CHECKING')
    expect(result.error).toContain('不一致')
    const evidence = await listCheckEvidence({ targetId: seeded.targetId })
    expect(evidence[0]?.observations).toEqual([])
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('CHECKING')
  })

  it.each(['CONFLICT', 'HARNESS_UNAVAILABLE'] as const)(
    '观测暂不可用 %s 时仅推迟读取',
    async (kind) => {
      const seeded = await seedAction()
      seeded.checks.error = makeError(kind, 'fixture 观测未稳定')
      const deferred = requireCheckResult(
        await runCheckGatewayOnce({ checks: seeded.checks, now: () => NOW }),
      )
      expect(deferred).toMatchObject({ status: 'CHECKING', error: `${kind}: fixture 观测未稳定` })
      expect((await listCheckEvidence({ targetId: seeded.targetId }))[0]?.observations).toEqual([])
      delete seeded.checks.error
      const recovered = requireCheckResult(
        await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
      )
      expect(recovered.status).toBe('READY')
    },
  )

  it.each(['AUTH_FAILED', 'PROTOCOL_ERROR'] as const)(
    '观测拒绝 %s 时保留独立诊断',
    async (kind) => {
      const seeded = await seedAction()
      seeded.checks.error = makeError(kind, 'fixture 拒绝')
      const rejected = requireCheckResult(
        await runCheckGatewayOnce({ checks: seeded.checks, now: () => NOW }),
      )
      expect(rejected).toMatchObject({ status: 'FAILED', error: `${kind}: fixture 拒绝` })
      expect((await listCheckEvidence({ targetId: seeded.targetId }))[0]?.observations).toEqual([])
    },
  )

  it('旧批准撤销后不能凭已创建 PR 进入 PR_READY', async () => {
    const seeded = await seedAction()
    const revoked = await revokeDelegationPolicy(seeded.policyId, 'owner', 'fixture', LATER)
    expect(revoked.ok).toBe(true)
    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(result.status).toBe('FAILED')
    expect(seeded.checks.calls).toBe(0)
  })

  it('模型或阶段自报 completed 不替代 GitHub check 事实', async () => {
    const seeded = await seedAction()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          seeded.taskId,
          JSON.stringify({
            completion_target: 'pr_ready',
            self_reported: { status: 'completed', checks: [{ passed: true }] },
          }),
        ],
      ),
    )
    seeded.checks.facts = []
    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(result.status).toBe('CHECKING')
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('CHECKING')
  })

  it('旧 PR 编号与绑定目标不一致时不完成', async () => {
    const seeded = await seedAction()
    seeded.checks.patch = { prNumber: 99 }
    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(result.status).toBe('FAILED')
    expect(result.error).toContain('PR 编号')
  })

  it('worktree 在 PR 后发生变化时拒绝把 check 绑定到旧提交', async () => {
    const seeded = await seedAction()
    await writeFile(join(seeded.root, 'later.txt'), 'later\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'later')
    const result = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }),
    )
    expect(result.status).toBe('FAILED')
    expect(seeded.checks.calls).toBe(0)
  })
})

function pullRequest(
  headSha: string,
  patch: Partial<PullRequestState> = {},
): PullRequestStateGateway {
  return {
    async getPullRequest() {
      return ok({
        number: PR_NUMBER,
        url: PR_URL,
        state: 'open',
        merged: false,
        mergedAt: null,
        mergeSha: null,
        closedAt: null,
        headSha,
        headBranch: 'ai/ticket-gateway',
        baseBranch: 'main',
        ...patch,
      })
    },
  }
}

describe('managed check recovery', () => {
  it('等待 ticket 行锁期间授权过期，绿灯观测不能结算为 PR_READY', async () => {
    const seeded = await seedAction({ policyValidUntil: LATER })
    let currentTime = NOW
    const { settlement } = await asOwnerTx(async (locker) => {
      const checks: RequiredCheckGateway = {
        async observeRequiredChecks(input) {
          await locker.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
            seeded.taskId,
          ])
          return seeded.checks.observeRequiredChecks(input)
        },
      }
      const settlement = runCheckGatewayOnce({ checks, now: () => currentTime })
      await waitForTicketLockWaiter(locker)
      currentTime = LATER
      return { settlement }
    })
    expect(await settlement).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
    expect(await getManagedTicket(seeded.taskId)).toMatchObject({
      ok: true,
      value: { status: 'CHECKING' },
    })
    expect(await listCheckEvidence({ targetId: seeded.targetId })).toMatchObject([
      { target: { status: 'CHECKING', evidence_digest: null }, observations: [] },
    ])
  })

  it('暂停且已绑定待检查 PR 的 ticket 拒绝通用恢复，仍可只读对账', async () => {
    const seeded = await seedAction()
    expect(await pauseManagedTicket(seeded.taskId, '人工暂停', NOW)).toMatchObject({ ok: true })
    const paused = await getManagedTicket(seeded.taskId)
    expect(await listCheckEvidence({ taskId: seeded.taskId })).toMatchObject([
      { target: { id: seeded.targetId, status: 'PENDING' }, observations: [] },
    ])

    expect(await resumeManagedTicket(seeded.taskId, LATER)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT', detail: expect.stringContaining('keel inspect ticket:') },
    })
    expect(
      await reconcileManagedPullRequest(seeded.targetId, pullRequest(seeded.head)),
    ).toMatchObject({
      ok: true,
      value: {
        target: { status: 'PENDING' },
        pullRequest: { disposition: 'OPEN' },
        missingCheckEvidence: true,
      },
    })
    expect(await getManagedTicket(seeded.taskId)).toEqual(paused)
  })

  it('拒绝无接手 worker 的过期结算，允许新认领结算', async () => {
    const seeded = await seedAction()
    const expired = await claimCheckTarget(NOW, 10)
    if (expired === null) throw new Error('fixture 没有认领到 check target')
    await asOwner((c) => c.query('SELECT pg_sleep(0.03)'))
    expect(await deferCheck(expired, [], LATER, null, NOW)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(
      await finalizeCheckReady(
        expired,
        [],
        'a'.repeat(64),
        {},
        {
          checkedAt: NOW,
          now: () => NOW,
        },
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(await finalizeCheckFailed(expired, [], 'expired', {}, NOW)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    const fresh = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => NOW }),
    )
    expect(fresh.status).toBe('READY')
    expect(await listCheckEvidence({ targetId: seeded.targetId })).toMatchObject([
      { observations: [{ attempt: 2, conclusion: 'success' }] },
    ])
  })

  it.each(['success', 'failure'] as const)(
    '同一 SHA 允许一次重观测，结果为 %s',
    async (conclusion) => {
      const seeded = await seedAction()
      const check = {
        name: 'test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'original',
        detailsUrl: null,
      } as const
      seeded.checks.facts = [check]
      expect(
        requireCheckResult(await runCheckGatewayOnce({ checks: seeded.checks, now: () => NOW }))
          .status,
      ).toBe('FAILED')
      const before = await getManagedTicket(seeded.taskId)
      const decision = await requestCheckReobservation(seeded.targetId, LATER)
      if (!decision.ok) throw new Error(decision.error.detail)
      const { id, revision } = decision.value
      expect(await requestCheckReobservation(seeded.targetId, LATER)).toEqual(decision)
      const input = {
        targetId: seeded.targetId,
        requestId: id,
        revision,
        optionId: 'option-1',
      } as const
      expect(await answerManagedTicketDecision(id, revision, 'option-1', LATER)).toMatchObject({
        ok: false,
      })
      expect(
        await answerCheckReobservation(
          { ...input, revision: revision + 1 },
          pullRequest(seeded.head),
          () => LATER,
        ),
      ).toMatchObject({ ok: false })
      expect(
        await reconcileManagedPullRequest(
          seeded.targetId,
          pullRequest(seeded.head, {
            state: 'closed',
            merged: true,
          }),
        ),
      ).toMatchObject({
        ok: true,
        value: {
          pullRequest: { disposition: 'MERGED' },
          missingCheckEvidence: true,
          summary: expect.stringContaining('已合并，但 Keel 缺少该提交的完整 CI 证据'),
        },
      })
      expect(
        await reconcileManagedPullRequest(
          seeded.targetId,
          pullRequest(seeded.head, {
            state: 'closed',
          }),
        ),
      ).toMatchObject({ ok: true, value: { pullRequest: { disposition: 'CLOSED_UNMERGED' } } })
      expect(
        await answerCheckReobservation(
          input,
          pullRequest(seeded.head, {
            state: 'closed',
            merged: true,
          }),
          () => LATER,
        ),
      ).toMatchObject({
        ok: false,
        error: { detail: expect.stringContaining('PR_MERGED_EVIDENCE_MISSING') },
      })
      expect(
        await answerCheckReobservation(input, pullRequest(ALT_SHA), () => LATER),
      ).toMatchObject({ ok: false })
      expect(
        await answerCheckReobservation(
          input,
          pullRequest(seeded.head, { number: PR_NUMBER + 1 }),
          () => LATER,
        ),
      ).toMatchObject({ ok: false })
      await writeFile(join(seeded.root, 'dirty'), 'drift\n')
      expect(
        await answerCheckReobservation(input, pullRequest(seeded.head), () => LATER),
      ).toMatchObject({ ok: false })
      await git(seeded.root, 'clean', '-f', '--', 'dirty')
      const answered = await Promise.all([
        answerCheckReobservation(input, pullRequest(seeded.head), () => LATER),
        answerCheckReobservation(input, pullRequest(seeded.head), () => LATER),
      ])
      expect(answered.filter((answer) => answer.ok)).toHaveLength(1)
      await closePool()
      seeded.checks.facts = [{ ...check, conclusion, externalId: 'rerun' }]
      expect(
        requireCheckResult(await runCheckGatewayOnce({ checks: seeded.checks, now: () => LATER }))
          .status,
      ).toBe(conclusion === 'success' ? 'READY' : 'FAILED')
      expect(await requestCheckReobservation(seeded.targetId, LATER)).toMatchObject({ ok: false })
      expect(await listCheckEvidence({ targetId: seeded.targetId })).toMatchObject([
        {
          observations: [
            { attempt: 1, conclusion: 'failure' },
            { attempt: 2, conclusion },
          ],
        },
      ])
      const after = await getManagedTicket(seeded.taskId)
      expect(before.ok && after.ok && after.value.attempts).toBe(before.ok && before.value.attempts)
      expect(before.ok && after.ok && after.value.rework_count).toBe(
        before.ok && before.value.rework_count,
      )
    },
  )

  it('evaluateRequiredChecks 区分 missing 与 pending (#351)', () => {
    expect(
      evaluateRequiredChecks(
        ['ci/build', 'ci/test'],
        [
          { checkName: 'ci/build', conclusion: 'missing' },
          { checkName: 'ci/test', conclusion: 'missing' },
        ],
      ),
    ).toEqual({
      status: 'PENDING',
      detail: 'required check 尚未上报：ci/build,ci/test',
      allMissing: true,
    })

    expect(
      evaluateRequiredChecks(
        ['ci/build', 'ci/test'],
        [
          { checkName: 'ci/build', conclusion: 'missing' },
          { checkName: 'ci/test', conclusion: 'pending' },
        ],
      ),
    ).toEqual({
      status: 'PENDING',
      detail: 'required check 尚未上报：ci/build',
      allMissing: false,
    })

    expect(
      evaluateRequiredChecks(
        ['ci/build', 'ci/test'],
        [
          { checkName: 'ci/build', conclusion: 'success' },
          { checkName: 'ci/test', conclusion: 'pending' },
        ],
      ),
    ).toEqual({
      status: 'PENDING',
      detail: 'required check 仍在运行：ci/test',
      allMissing: false,
    })
  })

  it('PR 合并冲突（dirty / mergeable=false）秒级失败为 PR_CONFLICT，不误判 unknown，不允许原地重观测 (#351)', async () => {
    const seeded = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    seeded.checks.facts = []
    seeded.checks.patch = {
      headSha: seeded.head,
      prMergeable: null,
      prMergeableState: 'unknown',
    }

    // unknown 期间不得误判为 PR_CONFLICT
    const first = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => '2026-11-11T00:00:10.000Z' }),
    )
    expect(first.status).toBe('CHECKING')

    // 下一轮确认 dirty：秒级失败为 PR_CONFLICT
    seeded.checks.patch = {
      headSha: seeded.head,
      prMergeable: false,
      prMergeableState: 'dirty',
    }
    const conflicted = requireCheckResult(
      await runCheckGatewayOnce({ checks: seeded.checks, now: () => '2026-11-11T00:00:20.000Z' }),
    )
    expect(conflicted.status).toBe('FAILED')
    expect(conflicted.error).toContain('PR_CONFLICT:')
    expect(conflicted.error).toContain(seeded.head.slice(0, 7))

    const evidence = await listCheckEvidence({ targetId: seeded.targetId })
    expect(evidence[0]?.target.failure_kind).toBe('PR_CONFLICT')

    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('PR_CHECKS_FAILED')
    expect(task.ok && task.value.last_error).toContain('PR_CONFLICT:')

    // PR_CONFLICT 不能通过原地重观测解决，requestCheckReobservation 应拒绝
    const reobserve = await requestCheckReobservation(seeded.targetId, '2026-11-11T00:00:30.000Z')
    expect(reobserve.ok).toBe(false)
  })

  it.each(['ready', 'deadline'])(
    '同一候选的 CI 在途自动延长 active_deadline_at 并受总上限封顶：%s',
    async (end) => {
      const seeded = await seedAction({ checkTimeoutMs: 30 * 60_000 })
      const requiredCheck = seeded.checks.facts
      seeded.checks.facts = []
      seeded.checks.patch = {
        headSha: seeded.head,
        prMergeable: true,
        prMergeableState: 'clean',
        activePullRequestWorkflow: true,
      }
      const observeAt = async (time: string) =>
        requireCheckResult(
          await runCheckGatewayOnce({
            checks: seeded.checks,
            untriggeredTimeoutMs: 5 * 60_000,
            now: () => time,
          }),
        )
      expect((await observeAt('2026-11-11T00:00:10.000Z')).status).toBe('CHECKING')
      expect(seeded.checks.lastObservationInput?.observeUnstartedWorkflow).toBeUndefined()
      const active = await observeAt('2026-11-11T00:05:10.000Z')
      expect(seeded.checks.lastObservationInput?.observeUnstartedWorkflow).toBe(true)
      expect(active.status).toBe('CHECKING')
      expect(active.error).toContain('在运行或排队')
      const [evidence] = await listCheckEvidence({ targetId: seeded.targetId })
      expect(evidence?.target.status).toBe('CHECKING')
      expect(evidence?.target.reobserve_deadline_at).toBeNull()
      if (end === 'ready') {
        seeded.checks.facts = requiredCheck
        expect((await observeAt('2026-11-11T00:07:00.000Z')).status).toBe('READY')
      } else {
        // 超过初始 30m 但仍在途且未达 90m 活跃总上限：自动延长 active_deadline_at，不消耗 reobserve_deadline_at
        const extended = await observeAt('2026-11-11T00:30:01.000Z')
        expect(extended.status).toBe('CHECKING')
        const [afterExtend] = await listCheckEvidence({ targetId: seeded.targetId })
        expect(afterExtend?.target.active_deadline_at).not.toBeNull()
        expect(afterExtend?.target.reobserve_deadline_at).toBeNull()
        // 达到 90m 总活跃上限后仍然未完成：判定 CHECK_TIMEOUT
        const failed = await observeAt('2026-11-11T01:30:01.000Z')
        expect(failed.status).toBe('FAILED')
        expect(failed.error).toContain('CHECK_TIMEOUT:')
      }
    },
  )

  it('仓库级 check_timeout_ms 可配置为 90m（40m 队列不超时），且默认值仍为 30m', async () => {
    const seeded = await seedAction({ repoCheckTimeoutMs: 90 * 60_000 })
    const [createdEv] = await listCheckEvidence({ targetId: seeded.targetId })
    const configuredWindowMs =
      Date.parse(createdEv?.target.deadline_at ?? '') -
      Date.parse(createdEv?.target.created_at ?? '')
    expect(configuredWindowMs).toBe(90 * 60_000)

    seeded.checks.facts = [
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'pending',
        externalId: 'run-q',
        detailsUrl: 'https://example.test/check/q',
      },
    ]
    const queued = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        now: () => '2026-11-11T00:40:00.000Z',
      }),
    )
    expect(queued.status).toBe('CHECKING')
    const [ev] = await listCheckEvidence({ targetId: seeded.targetId })
    expect(ev?.target.status).toBe('CHECKING')
    expect(ev?.target.active_deadline_at).toBeNull()

    // 未配置 repo.check_timeout_ms 时默认窗口仍为 30 分钟
    const defaultSeeded = await seedAction()
    const [defaultEv] = await listCheckEvidence({ targetId: defaultSeeded.targetId })
    const windowMs =
      Date.parse(defaultEv?.target.deadline_at ?? '') -
      Date.parse(defaultEv?.target.created_at ?? '')
    expect(windowMs).toBe(30 * 60_000)
  })

  it('全部 check 持续 missing 且无活跃 workflow 时仍按 deadline 判定 CHECK_TIMEOUT', async () => {
    const seeded = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    seeded.checks.facts = []
    seeded.checks.patch = {
      headSha: seeded.head,
      prMergeable: true,
      prMergeableState: 'clean',
    }
    const failed = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        untriggeredTimeoutMs: 60 * 60_000,
        now: () => '2026-11-11T00:30:01.000Z',
      }),
    )
    expect(failed.status).toBe('FAILED')
    expect(failed.error).toContain('CHECK_TIMEOUT:')
  })

  it('全部 check 持续 missing 超过 untriggeredTimeoutMs 时提前判定 CHECK_NOT_TRIGGERED 并支持重观测 (#351)', async () => {
    const seeded = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    seeded.checks.facts = []
    seeded.checks.patch = {
      headSha: seeded.head,
      prMergeable: true,
      prMergeableState: 'clean',
    }

    // 首次（attempts=1）仍在等待
    const first = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        untriggeredTimeoutMs: 5 * 60_000,
        now: () => '2026-11-11T00:00:10.000Z',
      }),
    )
    expect(first.status).toBe('CHECKING')

    // 超过 5 分钟（attempts=2）：无需等满 30 分钟，直接判定 CHECK_NOT_TRIGGERED
    const failed = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        untriggeredTimeoutMs: 5 * 60_000,
        now: () => '2026-11-11T00:05:10.000Z',
      }),
    )
    expect(failed.status).toBe('FAILED')
    expect(failed.error).toContain('CHECK_NOT_TRIGGERED:')
    expect(failed.error).toContain('mergeable_state=clean')

    const evidence = await listCheckEvidence({ targetId: seeded.targetId })
    expect(evidence[0]?.target.failure_kind).toBe('CHECK_NOT_TRIGGERED')

    // CHECK_NOT_TRIGGERED 允许人工/重观测恢复
    const reobserve = await requestCheckReobservation(seeded.targetId, '2026-11-11T00:05:20.000Z')
    expect(reobserve.ok).toBe(true)
  })

  it('同代次委托策略轮换（v1 -> v2）时自动重绑 check permit 并完成 READY 结算，变更 required_checks 不误绿，无替代撤销仍阻断（#686-14）', async () => {
    const seeded = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    const oldTarget = (await listCheckEvidence({ targetId: seeded.targetId }))[0]?.target
    if (!oldTarget) throw new Error('missing seeded check target')
    const oldPolicyId = oldTarget.authorization_id
    const oldPolicyMeta = (
      await asOwner((c) =>
        c.query<{ policy_id: string; version: number }>(
          `SELECT policy_id, version FROM managed_delegation_policy WHERE id=$1`,
          [oldPolicyId],
        ),
      )
    ).rows[0]
    if (!oldPolicyMeta) throw new Error('missing old policy meta')
    const newPolicyId = randomUUID()
    const published = await recordDelegationPolicy({
      schema_version: '1.0',
      id: newPolicyId,
      policy_id: oldPolicyMeta.policy_id,
      version: oldPolicyMeta.version + 1,
      project_id: oldTarget.project_id,
      supersedes_id: oldPolicyId,
      approved_by_owner: 'owner',
      approved_at: '2026-11-10T23:55:00.000Z',
      valid_from: '2026-11-10T23:55:00.000Z',
      rules: [
        {
          id: 'allow-push',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: ['test'],
          mode: 'delegated',
        },
      ],
      created_at: '2026-11-10T23:55:00.000Z',
    } as unknown as DelegationPolicyVersion)
    expect(published.ok).toBe(true)
    seeded.checks.facts = [
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'run-rot',
        detailsUrl: 'https://example.test/check/rot',
      },
    ]
    seeded.checks.patch = { headSha: seeded.head, prMergeable: true, prMergeableState: 'clean' }
    const res = requireCheckResult(
      await runCheckGatewayOnce({
        checks: seeded.checks,
        now: () => '2026-11-11T00:00:10.000Z',
      }),
    )
    expect(res.status).toBe('READY')
    const afterEv = (await listCheckEvidence({ targetId: seeded.targetId }))[0]?.target
    expect(afterEv?.permit_id).not.toBe(oldTarget.permit_id)
    expect(afterEv?.authorization_id).toBe(newPolicyId)
    expect(afterEv?.authorization_version).toBe(oldPolicyMeta.version + 1)
    const updatedTask = await getManagedTicket(seeded.taskId)
    expect(updatedTask.ok).toBe(true)
    const checkGate = updatedTask.ok
      ? (updatedTask.value.handoff as { check_gate?: { permit_id?: string } } | null)?.check_gate
      : undefined
    expect(checkGate?.permit_id).toBe(afterEv?.permit_id)

    // 新增必需检查项且尚未绿灯时，重绑后绝不误判 READY
    const s2 = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    const old2 = (await listCheckEvidence({ targetId: s2.targetId }))[0]?.target
    if (!old2) throw new Error('missing seeded check target 2')
    const old2Meta = (
      await asOwner((c) =>
        c.query<{ policy_id: string; version: number }>(
          `SELECT policy_id, version FROM managed_delegation_policy WHERE id=$1`,
          [old2.authorization_id],
        ),
      )
    ).rows[0]
    if (!old2Meta) throw new Error('missing old policy meta 2')
    const p3 = randomUUID()
    const pub3 = await recordDelegationPolicy({
      schema_version: '1.0',
      id: p3,
      policy_id: old2Meta.policy_id,
      version: old2Meta.version + 1,
      project_id: old2.project_id,
      supersedes_id: old2.authorization_id,
      approved_by_owner: 'owner',
      approved_at: '2026-11-10T23:55:00.000Z',
      valid_from: '2026-11-10T23:55:00.000Z',
      rules: [
        {
          id: 'allow-push',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: ['test', 'lint'],
          mode: 'delegated',
        },
      ],
      created_at: '2026-11-10T23:55:00.000Z',
    } as unknown as DelegationPolicyVersion)
    expect(pub3.ok).toBe(true)
    s2.checks.facts = [
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'run-2',
        detailsUrl: 'https://example.test/check/2',
      },
    ]
    s2.checks.patch = { headSha: s2.head, prMergeable: true, prMergeableState: 'clean' }
    const res2 = requireCheckResult(
      await runCheckGatewayOnce({
        checks: s2.checks,
        now: () => '2026-11-11T00:00:10.000Z',
      }),
    )
    expect(res2.status).toBe('CHECKING')

    // 无替代撤销仍 fail-closed（PERMISSION_DENIED / FAILED）
    const s3 = await seedAction({ checkTimeoutMs: 30 * 60_000 })
    const old3 = (await listCheckEvidence({ targetId: s3.targetId }))[0]?.target
    if (!old3) throw new Error('missing seeded check target 3')
    await revokeDelegationPolicy(
      old3.authorization_id,
      'owner',
      'revoked',
      '2026-11-11T00:00:05.000Z',
    )
    const res3 = requireCheckResult(
      await runCheckGatewayOnce({
        checks: s3.checks,
        now: () => '2026-11-11T00:00:10.000Z',
      }),
    )
    expect(res3.status).toBe('FAILED')
    expect(res3.error).toContain('授权策略已撤销')
  })
})
