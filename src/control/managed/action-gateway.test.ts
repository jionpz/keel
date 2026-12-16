import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { PullRequestGateway, PullRequestInfo } from '../../contracts/git-provider.js'
import type {
  GitPushGateway,
  GitPushInput,
  GitPushInspectInput,
  GitPushInspectResult,
  GitPushResult,
} from '../../contracts/git-push.js'
import type {
  ManagedActionGatewayResult,
  ManagedActionOutboxRecord,
} from '../../contracts/managed.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import type { DelegationPolicyVersion, ManagedExecutionPermit } from '../../generated/managed.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { type ActionAuthorization, authorizeAction } from './action-authorization.js'
import {
  type ManagedActionGatewayDeps,
  reconcileAction,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from './action-gateway.js'
import { actionTargetDigest, validateActionIntent } from './action-protocol.js'
import {
  claimActionOutbox,
  enqueueActionIntent,
  executionPermitAvailable,
  getActionIntent,
  getActionOutbox,
  getExecutionPermit,
  issuePermit,
  listUncertainActions,
  markActionExecuting,
  settleActionSuccess,
} from './action-store.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  answerManagedTicketDecision,
  listDelegationPolicies,
  openDecisionRequestForTicket,
  overrideManagedTicketDecision,
  recordDelegationPolicy,
  recordProjectDecision,
  revokeDelegationPolicy,
  tryFulfillDecisionDeterministically,
} from './decision-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket } from './ticket-control.js'
import { createManagedTicketTask, getManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:01:00.000Z'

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

class FakePullRequests implements PullRequestGateway {
  calls = 0
  readonly byBranch = new Map<string, PullRequestInfo>()

  async createPullRequest(input: {
    headBranch: string
    baseBranch: string
  }): Promise<Result<PullRequestInfo>> {
    this.calls++
    const existing = this.byBranch.get(input.headBranch)
    if (existing !== undefined) return ok({ ...existing, created: false })
    const created = {
      number: this.byBranch.size + 1,
      url: `https://example.test/pull/${this.byBranch.size + 1}`,
      created: true,
    }
    this.byBranch.set(input.headBranch, created)
    return ok(created)
  }
}

class FlakyPush implements GitPushGateway {
  constructor(private readonly inner: GitPushGateway) {}

  async inspect(input: GitPushInspectInput): Promise<Result<GitPushInspectResult>> {
    return this.inner.inspect(input)
  }

  async push(input: GitPushInput): Promise<Result<GitPushResult>> {
    const pushed = await this.inner.push(input)
    if (!pushed.ok) return pushed
    return err(makeError('HARNESS_UNAVAILABLE', 'simulated gateway crash after push'))
  }
}

interface Seeded {
  readonly repoId: string
  readonly taskId: string
  readonly outboxId: string
  readonly root: string
  readonly remote: string
  readonly localRemote: string
  readonly head: string
  readonly policyId: string
  readonly decisionRequestId?: string
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function seedAction(
  options: {
    readonly stale?: boolean
    readonly bindDecision?: boolean
    readonly mockRemoteUrl?: string
    readonly policyDeadline?: string
    readonly projectDecisionDeadline?: string
  } = {},
): Promise<Seeded> {
  const base = await mkdtemp(join(tmpdir(), 'keel-action-'))
  const remote = join(base, 'remote.git')
  const localRemote = `file://${remote}`
  const remoteUrl = options.mockRemoteUrl ?? localRemote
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
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
       VALUES($1,'local',$2,'main',$3)`,
      [repoId, remoteUrl, root],
    ),
  )
  const packagePath = join(base, 'ticket-package.json')
  await writeFile(packagePath, JSON.stringify(fixtureTicketPackage({ ticketId: 'JT-02D' })))
  const created = await createManagedTicketTask(repoId, packagePath, root)
  if (!created.ok) throw new Error(created.error.detail)
  const baseline = await git(root, 'rev-parse', 'HEAD')
  await writeFile(join(root, 'feature.txt'), 'feature\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'feature')
  const head = await git(root, 'rev-parse', 'HEAD')
  const diff = await diffDigest(root, baseline, head)
  if (!diff.ok) throw new Error(diff.error.detail)
  const policy = {
    ...policyFor(repoId),
    ...(options.policyDeadline === undefined ? {} : { valid_until: options.policyDeadline }),
  }
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)
  let decision:
    | {
        request_id: string
        request_revision: number
        resolution_id: string
        digest: string
      }
    | undefined
  if (options.bindDecision === true || options.projectDecisionDeadline !== undefined) {
    const projectDeadline = options.projectDecisionDeadline
    const decisionOptions = ['停止并等待人工处理（推荐）', '批准本次继续（仅一次）']
    const resources = [remoteUrl, 'branch:ai/ticket-gateway', 'base:main']
    const decisionKey = 'ticket.action.push'
    const ticket = await getManagedTicket(created.value)
    let projectDecisionId: string | undefined
    if (projectDeadline !== undefined) {
      projectDecisionId = randomUUID()
      const saved = await recordProjectDecision({
        schema_version: '1.0',
        id: projectDecisionId,
        project_id: repoId,
        decision_key: decisionKey,
        version: 1,
        statement: '隔离夹具：只允许当前已绑定的交付',
        selected_option_id: 'option-2',
        options: decisionOptions.map((text, index) => ({ id: `option-${index + 1}`, text })),
        scope: {
          decision_kinds: ['preference'],
          actions: ['push_and_pr'],
          resource_selectors: resources,
          environments: ['production'],
          reversibilities: ['reversible'],
        },
        source_type: 'owner_confirmed',
        source_ref: 'owner-message:permit-deadline-fixture',
        created_by: 'fixture-owner',
        valid_from: NOW,
        valid_until: projectDeadline,
        created_at: NOW,
      })
      if (!saved.ok) throw new Error(saved.error.detail)
    }
    if (!ticket.ok) throw new Error(ticket.error.detail)
    const request = await openDecisionRequestForTicket(
      {
        task_id: created.value,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: decisionKey,
        kind: projectDeadline === undefined ? 'approval' : 'preference',
        question: '允许 push_and_pr 吗？',
        options: decisionOptions,
        action_category: 'push_and_pr',
        impact: {
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: resources,
        },
        workflow_digest: ticket.value.package_digest,
        initial_status: projectDeadline === undefined ? 'WAITING_HUMAN' : 'PROCESSING',
      },
      NOW,
    )
    if (!request.ok) throw new Error(request.error.detail)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN',pending_decision_id=$2,pending_decision_revision=$3
         WHERE id=$1`,
        [created.value, request.value.id, request.value.revision],
      ),
    )
    const answer =
      projectDeadline === undefined
        ? await answerManagedTicketDecision(
            request.value.id,
            request.value.revision,
            'option-2',
            NOW,
          )
        : await tryFulfillDecisionDeterministically(request.value.id, request.value.revision, NOW)
    if (!answer.ok) throw new Error(answer.error.detail)
    if (answer.value === null) throw new Error('未兑现隔离夹具的项目决定')
    if (projectDecisionId !== undefined)
      expect(answer.value.resolution.authority_refs).toContainEqual({
        kind: 'project_decision',
        id: projectDecisionId,
        version: 1,
      })
    decision = {
      request_id: answer.value.resolution.request_id,
      request_revision: answer.value.resolution.request_revision,
      resolution_id: answer.value.resolution.id,
      digest: answer.value.resolution.context_digest,
    }
  }
  const enqueued = await asRole('keel_control', async (c) => {
    await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [created.value])
    return enqueueActionIntent(c, {
      task_id: created.value,
      project_id: repoId,
      repo_id: repoId,
      remote_url: remoteUrl,
      base_branch: 'main',
      head_branch: 'ai/ticket-gateway',
      head_sha: options.stale ? baseline : head,
      diff_digest: diff.value,
      environment: 'production',
      reversibility: 'reversible',
      affected_resources: [remoteUrl, 'branch:ai/ticket-gateway', 'base:main'],
      pr_title: 'JT-02D fixture',
      pr_body: 'fixture body',
      ...(decision === undefined ? {} : { decision }),
      created_at: NOW,
    })
  })
  if (options.stale) {
    const next = join(root, 'next.txt')
    await writeFile(next, 'next\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'next')
  }
  return {
    repoId,
    taskId: created.value,
    outboxId: enqueued.outboxId,
    root,
    remote: remoteUrl,
    localRemote,
    head,
    policyId: policy.id,
    ...(decision === undefined ? {} : { decisionRequestId: decision.request_id }),
  }
}

function policyFor(projectId: string): DelegationPolicyVersion {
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
        required_checks: [],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-10T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

function actionRequestFor(seeded: Seeded) {
  return {
    project_id: seeded.repoId,
    action: 'push_and_pr' as const,
    environment: 'production' as const,
    reversibility: 'reversible' as const,
    affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
    now: NOW,
  }
}

function deps(
  push: GitPushGateway,
  pullRequests: PullRequestGateway,
  now = NOW,
): ManagedActionGatewayDeps {
  return { push, pullRequests, now: () => now }
}

function requireResult(
  result: Result<ManagedActionGatewayResult | null>,
): ManagedActionGatewayResult {
  if (!result.ok) throw new Error(`${result.error.kind}: ${result.error.detail}`)
  if (result.value === null) throw new Error('gateway 没有认领 action')
  return result.value
}

describe('managed action gateway', () => {
  it('重验 SHA/diff/授权后推送并幂等创建 PR', async () => {
    const seeded = await seedAction()
    const pullRequests = new FakePullRequests()
    const create = vi.spyOn(pullRequests, 'createPullRequest')
    const push = new GitCliPushGateway(null)
    const first = requireResult(await runActionGatewayOnce(deps(push, pullRequests)))
    expect(first.status).toBe('SUCCEEDED')
    expect(first.prNumber).toBe(1)
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok).toBe(true)
    if (task.ok) {
      expect(task.value.status).toBe('PR_OPENED')
      expect(task.value.handoff).toMatchObject({ pull_request: { number: 1 } })
    }
    const outbox = await getActionOutbox(seeded.outboxId)
    const permit = (
      await asOwner((c) =>
        c.query('SELECT * FROM managed_execution_permit WHERE action_intent_id=$1', [
          outbox?.action_intent_id,
        ]),
      )
    ).rows[0]
    expect(permit).toMatchObject({
      status: 'CONSUMED',
      authorization_version: 1,
      expected_sha: seeded.head,
      environment: 'production',
    })
    expect(String(permit?.target_digest)).toMatch(/^[a-f0-9]{64}$/)

    const intent = await getActionIntent(String(permit?.action_intent_id))
    expect(intent).not.toBeNull()
    expect(outbox).not.toBeNull()
    if (intent !== null && outbox !== null) {
      const stale = await settleActionSuccess(
        { outbox, intent },
        permit as unknown as ManagedExecutionPermit,
        { number: 99, url: 'https://example.test/pull/99', created: false },
        LATER,
      )
      expect(stale.ok).toBe(false)
    }

    const second = await runActionGatewayOnce(deps(push, pullRequests, LATER))
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.value).toBeNull()
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ expectedHeadSha: seeded.head }),
      expect.objectContaining({ checkCurrentAuthority: expect.any(Function) }),
    )
    expect(create).toHaveBeenCalledOnce()
  })

  it.each([
    'current',
    'revoked during PR read',
    'expired during PR read',
    'expired during final permit read',
    'governing policy expires during final authority read',
    'referenced project decision expires during final authority read',
  ] as const)('#592 真实 Provider 发送创建 PR 请求之前复核当前许可（%s）', async (arm) => {
    const mockRemoteUrl = 'https://github.com/example/fixture.git'
    const policyDeadline = '2026-11-11T00:02:00.000Z'
    const projectDecisionDeadline = '2026-11-11T00:01:30.000Z'
    const governed =
      arm === 'governing policy expires during final authority read' ||
      arm === 'referenced project decision expires during final authority read'
    const seeded = await seedAction({
      mockRemoteUrl,
      ...(governed ? { policyDeadline } : {}),
      ...(arm === 'referenced project decision expires during final authority read'
        ? { projectDecisionDeadline }
        : {}),
    })
    let at = NOW
    let expireAfterClockSample: string | undefined
    const now = () => {
      const sampled = at
      if (expireAfterClockSample !== undefined) {
        at = expireAfterClockSample
        expireAfterClockSample = undefined
      }
      return sampled
    }
    const methods: string[] = []
    const fetchFn: typeof fetch = async (resource, init) => {
      expect(new URL(String(resource)).origin).toBe('https://github-api.fixture.invalid')
      const method = init?.method ?? 'GET'
      methods.push(method)
      if (method === 'GET') {
        const outbox = await getActionOutbox(seeded.outboxId)
        if (outbox?.permit_id == null) throw new Error('缺少本次 push 的真实许可')
        const permit = await getExecutionPermit(outbox.permit_id)
        if (permit === null) throw new Error('许可未落库')
        expect(await executionPermitAvailable(permit.id, at)).toBe(true)
        if (arm === 'expired during PR read') at = permit.expires_at
        if (arm === 'expired during final permit read') expireAfterClockSample = permit.expires_at
        if (governed) {
          const bound =
            arm === 'governing policy expires during final authority read'
              ? policyDeadline
              : projectDecisionDeadline
          expect(Date.parse(bound)).toBeLessThan(Date.parse(permit.expires_at))
          expect(await executionPermitAvailable(permit.id, bound)).toBe(false)
          expireAfterClockSample = bound
        }
        if (arm === 'revoked during PR read') {
          at = LATER
          expect(
            await revokeDelegationPolicy(seeded.policyId, 'owner-fixture', '本地夹具撤权', at),
          ).toEqual(ok(undefined))
        }
        return Response.json([])
      }
      expect(method).toBe('POST')
      return Response.json(
        { number: 5, html_url: 'https://github.com/example/fixture/pull/5' },
        { status: 201 },
      )
    }
    const provider = new GitHubProvider({
      apiRoot: 'https://github-api.fixture.invalid',
      token: 'fixture-token',
      fetchFn,
    })
    const gitPush = new GitCliPushGateway(null)
    const safeInput = <T extends { readonly remoteUrl: string }>(input: T): T => {
      expect(input.remoteUrl).toBe(mockRemoteUrl)
      return { ...input, remoteUrl: seeded.localRemote }
    }
    const outcome = requireResult(
      await runActionGatewayOnce({
        now,
        push: {
          push: (input) => gitPush.push(safeInput(input)),
          inspect: (input) => gitPush.inspect(safeInput(input)),
        },
        pullRequests: provider,
      }),
    )
    if (arm === 'current') {
      expect(methods).toEqual(['GET', 'POST'])
      expect(outcome).toMatchObject({ status: 'SUCCEEDED', prNumber: 5 })
    } else {
      expect(methods).toEqual(['GET'])
      expect(outcome).toMatchObject({
        status: 'UNCERTAIN',
        error: expect.stringContaining('不允许发送创建 PR 请求'),
      })
      expect(await getActionOutbox(seeded.outboxId)).toMatchObject({ status: 'UNCERTAIN' })
    }
    const pushed = await gitPush.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.localRemote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(pushed).toMatchObject({
      ok: true,
      value: { state: 'present', headSha: seeded.head },
    })
  })

  it.each([
    { mode: 'unsafe-stale', outbox: 'BLOCKED', calls: 0, actualHead: false },
    { mode: 'technical-dirty', outbox: 'BLOCKED', calls: 0, actualHead: false },
    { mode: 'authority-revoked', outbox: 'BLOCKED', calls: 0, actualHead: false },
    { mode: 'remote-definite-rejection', outbox: 'FAILED', calls: 1, actualHead: false },
    { mode: 'remote-lost-ack', outbox: 'UNCERTAIN', calls: 1, actualHead: true },
  ])('#589 共用 PAUSED 不等同许可拒绝、已拒外部动作或未知结果（$mode）', async (scenario) => {
    const seeded = await seedAction({ stale: scenario.mode === 'unsafe-stale' })
    if (scenario.mode === 'technical-dirty')
      await writeFile(join(seeded.root, 'note.txt'), 'keep local uncommitted work\n')
    if (scenario.mode === 'authority-revoked') {
      const revoked = await revokeDelegationPolicy(
        seeded.policyId,
        'owner',
        'synthetic withdrawn authority',
        LATER,
      )
      if (!revoked.ok) throw new Error(revoked.error.detail)
    }
    const gitPush = new GitCliPushGateway(null)
    const pullRequests = new FakePullRequests()
    const push = vi.fn<GitPushGateway['push']>(async (input) => {
      if (scenario.mode === 'remote-definite-rejection')
        return err(makeError('PERMISSION_DENIED', 'synthetic remote explicitly declined'))
      if (scenario.mode === 'remote-lost-ack') return new FlakyPush(gitPush).push(input)
      throw new Error('action observed an unsafe pre-permit provider call')
    })
    const adapter = { push, inspect: gitPush.inspect.bind(gitPush) }
    const gateway = deps(adapter, pullRequests, LATER)
    const result = requireResult(await runActionGatewayOnce(gateway))
    expect(result).toMatchObject({ outboxId: seeded.outboxId, status: scenario.outbox })
    const outbox = await getActionOutbox(seeded.outboxId)
    expect(outbox?.status).toBe(scenario.outbox)
    expect(outbox?.permit_id === null).toBe(scenario.outbox === 'BLOCKED')
    if (scenario.outbox === 'FAILED') {
      const permit = await asOwner((c) =>
        c.query('SELECT status FROM managed_execution_permit WHERE id=$1', [outbox?.permit_id]),
      )
      expect(permit.rows).toEqual([{ status: 'REVOKED' }])
    }
    expect(await getManagedTicket(seeded.taskId)).toMatchObject({
      ok: true,
      value: {
        status: 'PAUSED',
        last_error: expect.stringContaining(`ACTION_${scenario.outbox}`),
        pending_decision_id: null,
      },
    })
    expect(await runActionGatewayOnce(gateway)).toEqual({ ok: true, value: null })
    const remote = await gitPush.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.remote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(remote).toMatchObject({
      ok: true,
      value: scenario.actualHead
        ? {
            state: 'present',
            headSha: seeded.head,
          }
        : { state: 'absent' },
    })
    expect(push).toHaveBeenCalledTimes(scenario.calls)
    expect(pullRequests.calls).toBe(0)
  })

  it('授权撤销后阻止动作，不推送', async () => {
    const seeded = await seedAction()
    const revoked = await revokeDelegationPolicy(seeded.policyId, 'owner', 'fixture revoke', LATER)
    expect(revoked.ok).toBe(true)
    const pullRequests = new FakePullRequests()
    const push = new GitCliPushGateway(null)
    const result = requireResult(await runActionGatewayOnce(deps(push, pullRequests, LATER)))
    expect(result.status).toBe('BLOCKED')
    expect(pullRequests.calls).toBe(0)
    const remote = await push.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.remote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(remote.ok).toBe(true)
    if (remote.ok) expect(remote.value.state).toBe('absent')
  })

  it('签发许可后撤销授权，迟到 gateway 不能开始动作', async () => {
    const seeded = await seedAction()
    const claim = await claimActionOutbox(NOW)
    expect(claim).not.toBeNull()
    if (claim === null) throw new Error('missing action claim')
    const policies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), policies)
    expect(authorization.ok).toBe(true)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(
      claim,
      authorization as Extract<ActionAuthorization, { ok: true }>,
      NOW,
    )
    const revoked = await revokeDelegationPolicy(
      seeded.policyId,
      'owner',
      'fixture revoke after permit',
      LATER,
    )
    expect(revoked.ok).toBe(true)
    const mark = await markActionExecuting(claim, permit, LATER, 'push_and_pr')
    expect(mark.ok).toBe(false)
    const outbox = await getActionOutbox(seeded.outboxId)
    expect(outbox?.status).toBe('BLOCKED')
  })

  it('人工暂停立即阻断尚未执行的 outbox，留下控制代次与审计边界', async () => {
    const seeded = await seedAction()
    const paused = await pauseManagedTicket(seeded.taskId, 'owner pause', LATER)
    expect(paused.ok).toBe(true)
    if (!paused.ok) throw new Error(paused.error.detail)
    expect(paused.value.blockedOutboxIds).toEqual([seeded.outboxId])
    expect(paused.value.executingOutboxIds).toEqual([])
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok).toBe(true)
    if (task.ok) {
      expect(task.value.status).toBe('PAUSED')
      expect(task.value.control_generation).toBe(1)
    }
    const outbox = await getActionOutbox(seeded.outboxId)
    expect(outbox?.status).toBe('BLOCKED')
    const pullRequests = new FakePullRequests()
    const result = await runActionGatewayOnce(
      deps(new GitCliPushGateway(null), pullRequests, LATER),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBeNull()
    expect(pullRequests.calls).toBe(0)
  })

  it('#589 项目 epoch 独立作废当前任务和策略都未变的已签发许可', async () => {
    const seeded = await seedAction()
    const claim = await claimActionOutbox(NOW)
    if (claim === null) throw new Error('缺少待执行动作')
    const initialPolicies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), initialPolicies)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(claim, authorization, NOW)
    expect(await executionPermitAvailable(permit.id, LATER)).toBe(true)
    const readFence = async () =>
      (
        await asRole('keel_control', (c) =>
          c.query<{
            project_epoch: number
            permit_epoch: number
            permit_state: string
            task_generation: number
            task_state: string
            action_state: string
            has_same_lease: boolean
          }>(
            `SELECT r.authorization_epoch::int AS project_epoch,
                p.authorization_epoch::int AS permit_epoch,p.status AS permit_state,
                t.control_generation::int AS task_generation,t.status AS task_state,
                o.status AS action_state,(o.lease_token=$2) AS has_same_lease
          FROM managed_execution_permit p JOIN repo r ON r.id=p.repo_id
          JOIN managed_action_intent i ON i.id=p.action_intent_id
          JOIN managed_ticket_task t ON t.id=i.task_id
          JOIN managed_action_outbox o ON o.action_intent_id=i.id
          WHERE p.id=$1`,
            [permit.id, claim.outbox.lease_token],
          ),
        )
      ).rows[0]
    const before = await readFence()
    if (before === undefined) throw new Error('缺少精确旧许可绑定')
    expect(before).toMatchObject({
      project_epoch: before.permit_epoch,
      permit_state: 'VALID',
      task_state: 'WAITING_GATEWAY',
      action_state: 'LEASED',
      has_same_lease: true,
    })
    // 只经正常写入口加入同项目、不参与本动作授权的本地报告偏好。
    expect(
      await recordProjectDecision({
        schema_version: '1.0',
        id: randomUUID(),
        project_id: seeded.repoId,
        decision_key: 'fixture.report.language',
        version: 1,
        statement: '隔离报表用中文',
        selected_option_id: 'option-zh',
        options: [
          { id: 'option-zh', text: '中文' },
          { id: 'option-en', text: '英文' },
        ],
        scope: {
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['docs/report.md'],
          environments: ['local'],
          reversibilities: ['reversible'],
        },
        source_type: 'owner_confirmed',
        source_ref: 'owner-message:fixture',
        created_by: 'fixture-owner',
        valid_from: LATER,
        created_at: LATER,
      }),
    ).toMatchObject({ ok: true })
    expect(await listDelegationPolicies(seeded.repoId)).toEqual(initialPolicies)
    expect(await readFence()).toEqual({ ...before, project_epoch: before.project_epoch + 1 })
    expect(await executionPermitAvailable(permit.id, LATER)).toBe(false)
    expect(await markActionExecuting(claim, permit, LATER, 'push_and_pr')).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(await readFence()).toEqual({ ...before, project_epoch: before.project_epoch + 1 })
    const fresh = await issuePermit(claim, authorization, LATER)
    expect(fresh.authorization_epoch).toBe(before.project_epoch + 1)
    expect(await executionPermitAvailable(fresh.id, LATER)).toBe(true)
    // 到许可核对为止，不执行 provider 动作；新当前许可只是同绑定正向对照。
    console.info(
      JSON.stringify({
        fixture: 'same-permit-authorization-epoch-only-v1',
        epoch_before: before.project_epoch,
        epoch_after: fresh.authorization_epoch,
        old_available_before: true,
        old_available_after: false,
        new_available: true,
        same_task_generation: true,
        same_policy: true,
        same_lease: true,
        repository_adapter_calls: 0,
      }),
    )
  })

  it.each(['remote', 'default-branch'] as const)(
    '#589 仓库绑定单项变化时旧 intent 不可改写也不能到达写入适配器：%s',
    async (change) => {
      const seeded = await seedAction()
      const outbox = await getActionOutbox(seeded.outboxId)
      if (outbox === null) throw new Error('缺少动作 outbox')
      const original = await getActionIntent(outbox.action_intent_id)
      if (original === null) throw new Error('缺少不可变动作绑定')
      const replacementRemote = `file://${join(dirname(fileURLToPath(seeded.remote)), 'different.git')}`
      const replacementBase = 'different-main'
      // 属主也不能在已排队的 intent 上改历史绑定；真正的配置变化用隔离 repo 当前行模拟。
      await expect(
        asOwner((c) =>
          change === 'remote'
            ? c.query('UPDATE managed_action_intent SET remote_url=$2 WHERE id=$1', [
                original.id,
                replacementRemote,
              ])
            : c.query('UPDATE managed_action_intent SET base_branch=$2 WHERE id=$1', [
                original.id,
                replacementBase,
              ]),
        ),
      ).rejects.toThrow('managed action intent is immutable')
      const refs = await git(
        fileURLToPath(seeded.remote),
        'for-each-ref',
        '--format=%(refname) %(objectname)',
      )
      await asOwner((c) =>
        change === 'remote'
          ? c.query('UPDATE repo SET remote_url=$2 WHERE id=$1', [seeded.repoId, replacementRemote])
          : c.query('UPDATE repo SET default_branch=$2 WHERE id=$1', [
              seeded.repoId,
              replacementBase,
            ]),
      )
      const push = new GitCliPushGateway(null)
      const blockedPush = vi.spyOn(push, 'push').mockImplementation(async () => {
        throw new Error('旧绑定禁止触达写入')
      })
      const pullRequests = new FakePullRequests()
      expect(
        requireResult(await runActionGatewayOnce(deps(push, pullRequests, NOW))),
      ).toMatchObject({
        status: 'BLOCKED',
        error:
          change === 'remote'
            ? 'repo remote 已变化，拒绝使用旧 action intent'
            : 'repo base branch 已变化，拒绝使用旧 action intent',
      })
      expect(blockedPush).not.toHaveBeenCalled()
      expect(pullRequests.calls).toBe(0)
      expect(await getActionIntent(original.id)).toEqual(original)
      expect(await getActionOutbox(seeded.outboxId)).toMatchObject({
        status: 'BLOCKED',
        permit_id: null,
      })
      expect(
        await git(
          fileURLToPath(seeded.remote),
          'for-each-ref',
          '--format=%(refname) %(objectname)',
        ),
      ).toBe(refs)
      console.info(
        JSON.stringify({
          fixture: 'immutable-delivery-repository-binding-v1',
          change,
          intent_update_rejected: true,
          outbox: 'BLOCKED',
          permit_issued: false,
          writes: 0,
          bare_refs_changed: false,
        }),
      )
    },
  )

  it.each(['期限边界', '任务控制代次', '绑定决定已非当前'] as const)(
    '#589 同一已签发许可在期限前可用，代次和决定各自围栏（%s）',
    async (cause) => {
      const seeded = await seedAction({ bindDecision: true })
      const claim = await claimActionOutbox(NOW)
      if (claim === null || claim.intent.decision === undefined)
        throw new Error('隔离夹具需要当前任务和真实决定绑定')
      const auth = authorizeAction(
        actionRequestFor(seeded),
        await listDelegationPolicies(seeded.repoId),
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claim, auth, NOW)
      const beforeBoundary = new Date(Date.parse(permit.expires_at) - 1).toISOString()

      // outbox 由正常领取路径维持有效，不能把动作租约也过期归到许可期限。
      const held = await claimActionOutbox(beforeBoundary)
      if (held === null) throw new Error('隔离夹具需要同一动作重新合法领取')
      expect(held.intent).toEqual(claim.intent)
      expect(held.outbox).toMatchObject({ id: seeded.outboxId, status: 'LEASED' })
      expect(Date.parse(held.outbox.lease_until ?? '')).toBeGreaterThan(
        Date.parse(permit.expires_at),
      )

      const snapshot = () =>
        asRole('keel_control', async (c) => ({
          permit: await getExecutionPermit(permit.id, c),
          outbox: await getActionOutbox(held.outbox.id, c),
          binding: (
            await c.query<{
              generation: number
              epoch: number
              request_status: string
              policy_revoked: boolean
            }>(
              `SELECT t.control_generation::int AS generation,r.authorization_epoch::int AS epoch,
                    d.status AS request_status,p.revoked_at IS NOT NULL AS policy_revoked
             FROM managed_execution_permit x
             JOIN managed_action_intent i ON i.id=x.action_intent_id
             JOIN managed_ticket_task t ON t.id=i.task_id
             JOIN repo r ON r.id=x.project_id
             JOIN managed_delegation_policy p ON p.id=x.authorization_id
             JOIN managed_decision_request d ON d.id=x.decision_request_id AND d.revision=x.decision_request_revision
             WHERE x.id=$1`,
              [permit.id],
            )
          ).rows[0],
        }))
      const before = await snapshot()
      expect(before).toMatchObject({
        permit: {
          id: permit.id,
          status: 'VALID',
          expires_at: permit.expires_at,
          decision: permit.decision,
        },
        outbox: { id: held.outbox.id, status: 'LEASED', result: null },
        binding: {
          generation: permit.task_control_generation,
          epoch: permit.authorization_epoch,
          request_status: 'RESOLVED',
          policy_revoked: false,
        },
      })
      expect(await executionPermitAvailable(permit.id, beforeBoundary)).toBe(true)
      const bound = before.binding
      if (bound === undefined) throw new Error('缺少确切许可对应的持久绑定')
      if (cause === '期限边界') {
        expect(await executionPermitAvailable(permit.id, permit.expires_at)).toBe(false)
        expect(await snapshot()).toEqual(before)
      } else {
        const decision = claim.intent.decision
        // 隔离重建不同步的当前事实，保留既发许可、任务状态、策略、epoch 和 outbox。
        const updated = await asRole('keel_control', (c) =>
          cause === '任务控制代次'
            ? c.query(
                `UPDATE managed_ticket_task SET control_generation=control_generation+1
               WHERE id=$1 AND status='WAITING_GATEWAY' AND control_generation=$2`,
                [seeded.taskId, bound.generation],
              )
            : c.query(
                `UPDATE managed_decision_request SET status='SUPERSEDED'
               WHERE id=$1 AND revision=$2 AND status='RESOLVED'`,
                [decision.request_id, decision.request_revision],
              ),
        )
        expect(updated.rowCount).toBe(1)
        expect(await executionPermitAvailable(permit.id, beforeBoundary)).toBe(false)
        expect(await snapshot()).toEqual({
          ...before,
          binding: {
            ...bound,
            ...(cause === '任务控制代次'
              ? { generation: bound.generation + 1 }
              : { request_status: 'SUPERSEDED' }),
          },
        })
      }
      expect(await git(fileURLToPath(seeded.remote), 'for-each-ref')).toBe('')
    },
  )

  it('#589 同一已绑定许可的完整元组与缺字段、错引用分开由数据库拒绝', async () => {
    const seeded = await seedAction({ bindDecision: true })
    const claim = await claimActionOutbox(NOW)
    if (claim === null || claim.intent.decision === undefined)
      throw new Error('必须使用真实当前决定绑定')
    const auth = authorizeAction(
      actionRequestFor(seeded),
      await listDelegationPolicies(seeded.repoId),
    )
    if (!auth.ok) throw new Error(auth.reason)
    const complete = await issuePermit(claim, auth, NOW)
    expect(complete.decision).toEqual(claim.intent.decision)
    expect(await executionPermitAvailable(complete.id, NOW)).toBe(true)

    // 项目/请求/裁决各引用有独立保护；克隆现有有效形状，只改一个逻辑维度避免互相遮挡。
    const otherRepo = randomUUID()
    await asOwner((c) =>
      c.query(
        "INSERT INTO repo(id,provider,remote_url,default_branch) VALUES($1,'local',$2,'main')",
        [otherRepo, `file:///fixture/keel-589-${otherRepo}`],
      ),
    )
    const intentId = randomUUID()
    const insertIntent = (overrides: object) =>
      asRole('keel_control', (c) =>
        c.query(
          `INSERT INTO managed_action_intent
       SELECT (jsonb_populate_record(NULL::managed_action_intent, to_jsonb(i) ||
         jsonb_build_object('id',$2::uuid,'idempotency_key',$3::text,'head_sha',$4::text) ||
         $5::jsonb)).*
       FROM managed_action_intent i WHERE i.id=$1 RETURNING id`,
          [
            claim.intent.id,
            intentId,
            `fixture-intent:${intentId}`,
            'e'.repeat(40),
            JSON.stringify(overrides),
          ],
        ),
      )
    for (const [change, constraint] of [
      [
        { project_id: otherRepo, repo_id: otherRepo },
        'managed_action_intent_task_id_project_id_fkey',
      ],
      [
        { decision_request_revision: claim.intent.decision.request_revision + 1 },
        'managed_action_intent_decision_request_fk',
      ],
      [{ decision_resolution_id: randomUUID() }, 'managed_action_intent_decision_resolution_fk'],
    ] as const) {
      await expect(insertIntent(change)).rejects.toMatchObject({ code: '23503', constraint })
    }

    const permitId = randomUUID()
    const insertPermit = (overrides: object) =>
      asRole('keel_control', (c) =>
        c.query(
          `INSERT INTO managed_execution_permit
       SELECT (jsonb_populate_record(NULL::managed_execution_permit, to_jsonb(p) ||
         jsonb_build_object('id',$2::uuid,'idempotency_key',$3::text,
          'fencing_token',nextval('managed_execution_permit_fence_seq')) || $4::jsonb)).*
       FROM managed_execution_permit p WHERE p.id=$1 RETURNING id`,
          [complete.id, permitId, `fixture-permit:${permitId}`, JSON.stringify(overrides)],
        ),
      )
    await expect(insertPermit({ decision_digest: null })).rejects.toMatchObject({
      code: '23514',
      constraint: 'managed_execution_permit_decision_shape',
    })
    await expect(insertPermit({ budget: { fixture_unknown: 1 } })).rejects.toMatchObject({
      code: '23514',
      constraint: 'managed_execution_permit_budget_shape',
    })
    const residue = await asRole('keel_control', (c) =>
      c.query(
        `SELECT
        EXISTS (SELECT id FROM managed_action_intent WHERE id=$1) AS intent,
        EXISTS (SELECT id FROM managed_execution_permit WHERE id=$2) AS permit`,
        [intentId, permitId],
      ),
    )
    expect(residue.rows).toEqual([{ intent: false, permit: false }])
    expect(await executionPermitAvailable(complete.id, NOW)).toBe(true)
    console.info(
      JSON.stringify({
        fixture: 'action-binding-and-permit-shape-direct-db-v1',
        valid_complete_permit: true,
        independent_foreign_key_rejections: 3,
        independent_check_rejections: 2,
        rejected_rows_persisted: 0,
        repository_adapter_calls: 0,
      }),
    )
  })

  it('已签发许可后人工暂停，迟到 gateway 不能开始动作', async () => {
    const seeded = await seedAction()
    const claim = await claimActionOutbox(NOW)
    if (claim === null) throw new Error('missing action claim')
    const policies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), policies)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(
      claim,
      authorization as Extract<ActionAuthorization, { ok: true }>,
      NOW,
    )
    const paused = await pauseManagedTicket(seeded.taskId, 'owner pause after permit', LATER)
    expect(paused.ok).toBe(true)
    const mark = await markActionExecuting(claim, permit, LATER, 'push_and_pr')
    expect(mark.ok).toBe(false)
    const outbox = await getActionOutbox(seeded.outboxId)
    expect(outbox?.status).toBe('BLOCKED')
  })

  it('已 EXECUTING 后人工暂停，成功结算保持 PAUSED 并记录外部动作完成边界', async () => {
    const seeded = await seedAction()
    const claim = await claimActionOutbox(NOW)
    if (claim === null) throw new Error('missing action claim')
    const policies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), policies)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(
      claim,
      authorization as Extract<ActionAuthorization, { ok: true }>,
      NOW,
    )
    const executing = await markActionExecuting(claim, permit, NOW, 'push_and_pr')
    expect(executing.ok).toBe(true)
    const paused = await pauseManagedTicket(seeded.taskId, 'owner pause during execute', LATER)
    expect(paused.ok).toBe(true)
    if (!paused.ok) throw new Error(paused.error.detail)
    expect(paused.value.executingOutboxIds).toEqual([seeded.outboxId])

    const settled = await settleActionSuccess(
      claim,
      permit,
      { number: 7, url: 'https://example.test/pull/7', created: true },
      LATER,
    )
    expect(settled.ok).toBe(true)
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok).toBe(true)
    if (task.ok) {
      expect(task.value.status).toBe('PAUSED')
      expect(task.value.last_error).toBe('PAUSED: owner pause during execute')
      expect(task.value.handoff).toMatchObject({
        pull_request: { number: 7 },
        external_action_completed: true,
      })
    }
  })

  it('决定被人工覆盖后，已签发许可不能开始动作', async () => {
    const seeded = await seedAction({ bindDecision: true })
    const claim = await claimActionOutbox(NOW)
    if (claim === null) throw new Error('missing action claim')
    const policies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), policies)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(
      claim,
      authorization as Extract<ActionAuthorization, { ok: true }>,
      NOW,
    )
    expect(permit.decision).toMatchObject({
      request_id: seeded.decisionRequestId,
      request_revision: 1,
    })
    if (seeded.decisionRequestId === undefined) throw new Error('missing decision request')
    const overridden = await overrideManagedTicketDecision(
      seeded.decisionRequestId,
      1,
      'option-1',
      'owner override',
      LATER,
    )
    expect(overridden.ok).toBe(true)
    const mark = await markActionExecuting(claim, permit, LATER, 'push_and_pr')
    expect(mark.ok).toBe(false)
    const outbox = await getActionOutbox(seeded.outboxId)
    expect(outbox?.status).toBe('BLOCKED')
  })

  it('worktree HEAD 变化后阻止旧 intent', async () => {
    await seedAction({ stale: true })
    const pullRequests = new FakePullRequests()
    const result = requireResult(
      await runActionGatewayOnce(deps(new GitCliPushGateway(null), pullRequests, LATER)),
    )
    expect(result.status).toBe('BLOCKED')
    expect(pullRequests.calls).toBe(0)
  })

  it.each(['当前许可有效', 'push 后到期', 'push 后撤权'] as const)(
    '#592 部分推送对账只重排；普通入口用新许可决定是否创建 PR（%s）',
    async (arm) => {
      const seeded = await seedAction()
      const real = new GitCliPushGateway(null)
      const flaky = new FlakyPush(real)
      const pullRequests = new FakePullRequests()
      const absent = vi.fn(async () => ok(null))
      const create = vi.spyOn(pullRequests, 'createPullRequest')
      try {
        const first = requireResult(await runActionGatewayOnce(deps(flaky, pullRequests)))
        expect(first.status).toBe('UNCERTAIN')
        const uncertain = await getActionOutbox(seeded.outboxId)
        if (uncertain?.permit_id == null) throw new Error('缺少旧许可')
        const oldPermitId = uncertain.permit_id
        const oldFence = uncertain.fence
        const noWrite = async (): Promise<never> => {
          throw new Error('回查不可执行远端写入')
        }
        const observed = await reconcileAction(
          seeded.outboxId,
          deps(
            { inspect: (input) => real.inspect(input), push: noWrite },
            { findExistingPullRequest: absent, createPullRequest: noWrite },
            LATER,
          ),
        )
        expect(observed).toMatchObject({
          ok: true,
          value: { outboxId: seeded.outboxId, status: 'PENDING' },
        })
        expect(absent).toHaveBeenCalledWith(
          expect.objectContaining({ expectedHeadSha: seeded.head, remoteUrl: seeded.remote }),
        )
        expect(create).not.toHaveBeenCalled()
        expect((await getExecutionPermit(oldPermitId))?.status).toBe('REVOKED')
        expect((await getActionOutbox(seeded.outboxId))?.attempts).toBe(uncertain.attempts)

        let at = LATER
        const resumed = requireResult(
          await runActionGatewayOnce({
            ...deps(real, pullRequests, LATER),
            now: () => at,
            push: {
              inspect: (input) => real.inspect(input),
              async push(input) {
                const executing = await getActionOutbox(seeded.outboxId)
                if (executing?.permit_id == null) throw new Error('缺少新许可')
                const permit = await getExecutionPermit(executing.permit_id)
                if (permit === null) throw new Error('找不到新许可')
                const intent = await getActionIntent(executing.action_intent_id)
                if (intent === null) throw new Error('找不到执行意图')
                expect(executing.status).toBe('EXECUTING')
                expect(permit.id).not.toBe(oldPermitId)
                expect(permit.fencing_token).toBeGreaterThan(oldFence)
                expect(permit).toMatchObject({
                  expected_sha: seeded.head,
                  target_digest: actionTargetDigest(intent),
                  diff_digest: intent.diff_digest,
                })
                expect(await executionPermitAvailable(permit.id, at)).toBe(true)
                const result = await real.push(input)
                expect(result).toEqual(ok({ headSha: seeded.head, created: false }))
                if (arm === 'push 后到期') at = permit.expires_at
                if (arm === 'push 后撤权')
                  expect(
                    await revokeDelegationPolicy(
                      seeded.policyId,
                      'owner-test',
                      'synthetic freeze',
                      at,
                    ),
                  ).toEqual(ok(undefined))
                return result
              },
            },
          }),
        )
        if (arm === '当前许可有效') {
          expect(resumed).toMatchObject({ status: 'SUCCEEDED', prNumber: 1 })
          expect(create).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ expectedHeadSha: seeded.head }),
            expect.objectContaining({ checkCurrentAuthority: expect.any(Function) }),
          )
          expect(await getManagedTicket(seeded.taskId)).toMatchObject({
            ok: true,
            value: { status: 'PR_OPENED' },
          })
        } else {
          expect(resumed).toMatchObject({
            status: 'UNCERTAIN',
            error: expect.stringContaining('控制或授权变化'),
          })
          expect(create).not.toHaveBeenCalled()
          expect(await getManagedTicket(seeded.taskId)).toMatchObject({
            ok: true,
            value: { status: 'PAUSED' },
          })
        }
      } finally {
        await rm(dirname(seeded.root), { recursive: true, force: true })
      }
    },
  )

  it('#592 无法确认对应 PR 是否存在时保留原 UNCERTAIN，不先看分支或重排', async () => {
    const seed = await seedAction()
    const real = new GitCliPushGateway(null)
    const forbidden = vi.fn(async (): Promise<never> => {
      throw new Error('不完整的 PR 观测不能引发其他操作')
    })
    try {
      const first = requireResult(
        await runActionGatewayOnce(
          deps(new FlakyPush(real), {
            createPullRequest: forbidden,
          }),
        ),
      )
      expect(first.status).toBe('UNCERTAIN')
      const original = await getActionOutbox(seed.outboxId)
      const readers: ReadonlyArray<Pick<PullRequestGateway, 'findExistingPullRequest'>> = [
        {},
        {
          findExistingPullRequest: async () =>
            err(makeError('HARNESS_UNAVAILABLE', 'synthetic read unavailable')),
        },
      ]
      for (const reads of readers) {
        const observed = await reconcileAction(
          seed.outboxId,
          deps(
            { inspect: forbidden, push: forbidden },
            { ...reads, createPullRequest: forbidden },
            LATER,
          ),
        )
        expect(observed).toMatchObject({ ok: true, value: { status: 'UNCERTAIN' } })
        expect(await getActionOutbox(seed.outboxId)).toEqual(original)
      }
      expect(forbidden).not.toHaveBeenCalled()
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('#592 最终回查：迟到找到 PR 不绑定旧许可，读取当前尝试后仅建立一个检查目标', async () => {
    const seed = await seedAction()
    const real = new GitCliPushGateway(null)
    const localPush = vi.spyOn(real, 'push')
    const flaky = new FlakyPush(real)
    const forbidden = vi.fn(async (): Promise<never> => {
      throw new Error('隔离对账夹具不得创建 PR')
    })
    const execution = { push: flaky, pullRequests: { createPullRequest: forbidden } }
    try {
      expect(await runActionGatewayOnce({ ...execution, now: () => NOW })).toMatchObject({
        ok: true,
        value: { outboxId: seed.outboxId, status: 'UNCERTAIN' },
      })
      const previous = await getActionOutbox(seed.outboxId)
      if (previous?.permit_id == null) throw new Error('初次 push 尝试需要绑定许可')

      let reply: (answer: Result<PullRequestInfo | null>) => void = () => {
        throw new Error('隔离测试同步点未初始化')
      }
      const delayed = new Promise<Result<PullRequestInfo | null>>((resolve) => {
        reply = resolve
      })
      const oldLookup = vi.fn(() => delayed)
      const staleRead = reconcileAction(seed.outboxId, {
        push: real,
        pullRequests: { createPullRequest: forbidden, findExistingPullRequest: oldLookup },
        now: () => LATER,
      })
      try {
        await vi.waitFor(() => expect(oldLookup).toHaveBeenCalledOnce(), {
          interval: 10,
          timeout: 2_000,
        })
        expect(
          await reconcileAction(seed.outboxId, {
            push: real,
            pullRequests: {
              createPullRequest: forbidden,
              findExistingPullRequest: async () => ok(null),
            },
            now: () => LATER,
          }),
        ).toMatchObject({ ok: true, value: { status: 'PENDING' } })
        expect(
          await runActionGatewayOnce({
            ...execution,
            now: () => '2026-11-11T00:01:01.000Z',
          }),
        ).toMatchObject({ ok: true, value: { outboxId: seed.outboxId, status: 'UNCERTAIN' } })
        const newer = await getActionOutbox(seed.outboxId)
        if (newer?.permit_id == null) throw new Error('新 push 尝试需要绑定新许可')
        expect(newer.attempts).toBe(previous.attempts + 1)
        expect(newer.fence).toBeGreaterThan(previous.fence)
        expect(newer.permit_id).not.toBe(previous.permit_id)
        const oldPermit = await getExecutionPermit(previous.permit_id)
        const currentPermit = await getExecutionPermit(newer.permit_id)
        const task = await getManagedTicket(seed.taskId)
        expect(oldPermit?.status).toBe('REVOKED')
        expect(currentPermit?.status).toBe('VALID')
        const targets = async () =>
          (
            await asOwner((c) =>
              c.query<{ permit_id: string; head_sha: string; pr_number: number }>(
                `SELECT permit_id, head_sha, pr_number FROM managed_check_target
                 WHERE action_intent_id=$1`,
                [newer.action_intent_id],
              ),
            )
          ).rows

        const existing = { number: 45, url: 'https://example.test/pull/45', created: false }
        reply(ok(existing))
        expect(await staleRead).toMatchObject({
          ok: false,
          error: { kind: 'CONFLICT', detail: expect.stringContaining('选择的尝试已变化') },
        })
        expect(await getActionOutbox(seed.outboxId)).toEqual(newer)
        expect(await getManagedTicket(seed.taskId)).toEqual(task)
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getExecutionPermit(newer.permit_id)).toEqual(currentPermit)
        expect(await targets()).toEqual([])

        const freshLookup = vi.fn(async () => ok(existing))
        expect(
          await reconcileUncertainActions({
            push: real,
            pullRequests: { createPullRequest: forbidden, findExistingPullRequest: freshLookup },
            now: () => '2026-11-11T00:01:02.000Z',
          }),
        ).toMatchObject({
          ok: true,
          value: [{ outboxId: seed.outboxId, status: 'SUCCEEDED', prNumber: 45 }],
        })
        expect(freshLookup).toHaveBeenCalledWith(
          expect.objectContaining({ repoId: seed.repoId, expectedHeadSha: seed.head }),
        )
        expect(await getActionOutbox(seed.outboxId)).toMatchObject({
          status: 'SUCCEEDED',
          permit_id: newer.permit_id,
          result: { pull_request: existing, reconciled: true },
        })
        expect(await targets()).toEqual([
          { permit_id: newer.permit_id, head_sha: seed.head, pr_number: 45 },
        ])
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getExecutionPermit(newer.permit_id)).toMatchObject({ status: 'CONSUMED' })
        expect(await getManagedTicket(seed.taskId)).toMatchObject({
          ok: true,
          value: { status: 'PR_OPENED' },
        })
        expect(localPush).toHaveBeenCalledTimes(2)
        expect(forbidden).not.toHaveBeenCalled()
      } finally {
        reply(err(makeError('RUN_CANCELLED', '隔离测试结束')))
        await staleRead.catch(() => undefined)
      }
    } finally {
      localPush.mockRestore()
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it.each(['stale_settlement', 'missing_permit'] as const)(
    '#592 批量回查只略过陈旧终态结算：%s',
    async (boundary) => {
      const older = await seedAction()
      const roots = [older.root]
      const real = new GitCliPushGateway(null)
      const localPush = vi.spyOn(real, 'push')
      const forbidden = vi.fn(async (): Promise<never> => {
        throw new Error('只读对账不得再次发起创建')
      })
      const initial = { push: new FlakyPush(real), pullRequests: { createPullRequest: forbidden } }
      try {
        expect(await runActionGatewayOnce({ ...initial, now: () => NOW })).toMatchObject({
          ok: true,
          value: { outboxId: older.outboxId, status: 'UNCERTAIN' },
        })
        const healthy = await seedAction()
        roots.push(healthy.root)
        expect(await runActionGatewayOnce({ ...initial, now: () => LATER })).toMatchObject({
          ok: true,
          value: { outboxId: healthy.outboxId, status: 'UNCERTAIN' },
        })
        if (boundary === 'missing_permit') {
          await asRole('keel_control', (c) =>
            c.query('UPDATE managed_action_outbox SET permit_id=NULL WHERE id=$1', [
              older.outboxId,
            ]),
          )
        }
        const priorOlder = await getActionOutbox(older.outboxId)
        const batchAt = '2026-11-11T00:02:00.000Z'
        expect((await listUncertainActions(batchAt)).map((entry) => entry.outbox.id)).toEqual([
          older.outboxId,
          healthy.outboxId,
        ])
        const olderPR = { number: 45, url: 'https://example.test/older/pull/45', created: false }
        const healthyPR = {
          number: 46,
          url: 'https://example.test/healthy/pull/46',
          created: false,
        }
        const visits: string[] = []
        let firstSettled: ManagedActionOutboxRecord | null = null
        const read = vi.fn<NonNullable<PullRequestGateway['findExistingPullRequest']>>(
          async (input) => {
            visits.push(input.repoId)
            if (input.repoId === older.repoId) {
              expect(input.remoteUrl).toBe(older.remote)
              expect(input.expectedHeadSha).toBe(older.head)
              if (boundary === 'missing_permit') return ok(olderPR)
              expect(
                await reconcileAction(older.outboxId, {
                  push: real,
                  pullRequests: {
                    createPullRequest: forbidden,
                    findExistingPullRequest: async () => ok(olderPR),
                  },
                  now: () => batchAt,
                }),
              ).toMatchObject({ ok: true, value: { status: 'SUCCEEDED', prNumber: 45 } })
              firstSettled = await getActionOutbox(older.outboxId)
              return ok(olderPR)
            }
            expect(input.repoId).toBe(healthy.repoId)
            expect(input.remoteUrl).toBe(healthy.remote)
            expect(input.expectedHeadSha).toBe(healthy.head)
            return ok(healthyPR)
          },
        )
        const priorHealthy = await getActionOutbox(healthy.outboxId)
        if (priorHealthy?.permit_id == null) throw new Error('健康仓回查需要当前许可')
        expect(priorHealthy.status).toBe('UNCERTAIN')
        const batch = reconcileUncertainActions({
          push: real,
          pullRequests: { createPullRequest: forbidden, findExistingPullRequest: read },
          now: () => batchAt,
        })
        if (boundary === 'missing_permit') {
          await expect(batch).rejects.toEqual(
            makeError('CONFLICT', 'UNCERTAIN action 缺少 ExecutionPermit'),
          )
          expect(visits).toEqual([older.repoId])
          expect(await getActionOutbox(older.outboxId)).toEqual(priorOlder)
          expect(await getActionOutbox(healthy.outboxId)).toEqual(priorHealthy)
          expect(await getExecutionPermit(priorHealthy.permit_id)).toMatchObject({
            status: 'VALID',
          })
        } else {
          expect(await batch).toEqual({
            ok: true,
            value: [
              expect.objectContaining({
                outboxId: healthy.outboxId,
                status: 'SUCCEEDED',
                prNumber: 46,
              }),
            ],
          })
          expect(visits).toEqual([older.repoId, healthy.repoId])
          expect(firstSettled).not.toBeNull()
          expect(await getActionOutbox(older.outboxId)).toEqual(firstSettled)
          expect(await getActionOutbox(healthy.outboxId)).toMatchObject({
            status: 'SUCCEEDED',
            permit_id: priorHealthy.permit_id,
            remote_id: '46',
          })
          expect(await getExecutionPermit(priorHealthy.permit_id)).toMatchObject({
            status: 'CONSUMED',
          })
        }
        expect(localPush).toHaveBeenCalledTimes(2)
        expect(forbidden).not.toHaveBeenCalled()
      } finally {
        localPush.mockRestore()
        for (const root of roots) await rm(dirname(root), { recursive: true, force: true })
      }
    },
  )

  it('#592 typed Retry-After 单独推迟 UNCERTAIN 回查；恢复后只核销已存在 PR', async () => {
    const seed = await seedAction()
    const real = new GitCliPushGateway(null)
    const forbidden = vi.fn(async (): Promise<never> => {
      throw new Error('仅可对账，不得重复推送或创建 PR')
    })
    try {
      const started = requireResult(
        await runActionGatewayOnce(deps(new FlakyPush(real), { createPullRequest: forbidden })),
      )
      expect(started.status).toBe('UNCERTAIN')
      const before = await getActionOutbox(seed.outboxId)
      expect(before?.status).toBe('UNCERTAIN')
      const due = '2026-11-11T00:04:00.000Z'
      const provider = {
        createPullRequest: forbidden,
        findExistingPullRequest: vi
          .fn<NonNullable<PullRequestGateway['findExistingPullRequest']>>()
          .mockResolvedValueOnce(
            err({
              ...makeError('HARNESS_UNAVAILABLE', 'synthetic structured limit'),
              rateLimit: {
                provider: 'github',
                status: 429,
                notBeforeMs: Date.parse(due),
                basis: 'retry_after',
              },
            }),
          )
          .mockResolvedValueOnce(
            ok({ number: 45, url: 'https://example.test/pull/45', created: false }),
          ),
      }
      const push = { inspect: forbidden, push: forbidden }
      expect(await reconcileUncertainActions(deps(push, provider, LATER))).toMatchObject({
        ok: true,
        value: [{ outboxId: seed.outboxId, status: 'UNCERTAIN' }],
      })
      expect(await getActionOutbox(seed.outboxId)).toEqual({ ...before, next_attempt_at: due })
      expect(
        await reconcileUncertainActions(deps(push, provider, '2026-11-11T00:03:59.999Z')),
      ).toEqual(ok([]))
      expect(provider.findExistingPullRequest).toHaveBeenCalledOnce()
      expect(await reconcileUncertainActions(deps(push, provider, due))).toMatchObject({
        ok: true,
        value: [{ outboxId: seed.outboxId, status: 'SUCCEEDED', prNumber: 45 }],
      })
      expect(provider.findExistingPullRequest).toHaveBeenCalledTimes(2)
      expect(forbidden).not.toHaveBeenCalled()
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('#592 PG/Git 20+1 UNCERTAIN 选窗配对：真实批量选窗有界轮转', async () => {
    const unreadable = await seedAction()
    const roots = [unreadable.root]
    try {
      // 让二十个第一次发出的旧动作通过实际 Gateway/PG；只在本地 Git 和假 provider
      // 制造回执丢失。不能预写 UNCERTAIN 或绕过实际状态/许可转换。
      const push = new GitCliPushGateway(null)
      const unavailable = vi.fn<PullRequestGateway['createPullRequest']>(async () =>
        err(makeError('HARNESS_UNAVAILABLE', 'synthetic old response lost')),
      )
      const enterUncertain = async (outboxId: string) => {
        const first = requireResult(
          await runActionGatewayOnce(deps(push, { createPullRequest: unavailable }, NOW)),
        )
        expect(first).toMatchObject({ outboxId, status: 'UNCERTAIN' })
      }
      const baseline = await git(unreadable.root, 'rev-parse', 'HEAD^')
      const unreadableIds = [unreadable.outboxId]
      await enterUncertain(unreadable.outboxId)
      for (let index = 1; index < 20; index++) {
        await writeFile(
          join(unreadable.root, 'fixture.txt'),
          `synthetic round ${index}
`,
        )
        await git(unreadable.root, 'add', '--', 'fixture.txt')
        await git(unreadable.root, 'commit', '-m', `synthetic historical work ${index}`)
        const head = await git(unreadable.root, 'rev-parse', 'HEAD')
        const diff = await diffDigest(unreadable.root, baseline, head)
        if (!diff.ok) throw new Error(diff.error.detail)
        const queued = await asRole('keel_control', async (c) => {
          // Test-only fixture admission; the subsequent action still must obtain real permission.
          await c.query("UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1", [
            unreadable.taskId,
          ])
          return enqueueActionIntent(c, {
            task_id: unreadable.taskId,
            project_id: unreadable.repoId,
            repo_id: unreadable.repoId,
            remote_url: unreadable.remote,
            base_branch: 'main',
            head_branch: 'ai/ticket-gateway',
            head_sha: head,
            diff_digest: diff.value,
            environment: 'production',
            reversibility: 'reversible',
            affected_resources: [unreadable.remote, 'branch:ai/ticket-gateway', 'base:main'],
            pr_title: 'previous uncertain work',
            pr_body: 'synthetic historical action before recovery',
            created_at: NOW,
          })
        })
        unreadableIds.push(queued.outboxId)
        await enterUncertain(queued.outboxId)
      }
      expect(unavailable).toHaveBeenCalledTimes(20)

      const healthy = await seedAction()
      roots.push(healthy.root)
      const remotePr = new FakePullRequests()
      const created = vi.fn<PullRequestGateway['createPullRequest']>(async (input) => {
        expect(input.remoteUrl).toBe(healthy.remote)
        expect(input.expectedHeadSha).toBe(healthy.head)
        await remotePr.createPullRequest(input)
        return err(makeError('HARNESS_UNAVAILABLE', 'synthetic response lost after recording PR'))
      })
      const first = requireResult(
        await runActionGatewayOnce(
          deps(new GitCliPushGateway(null), { createPullRequest: created }, LATER),
        ),
      )
      expect(first).toMatchObject({ outboxId: healthy.outboxId, status: 'UNCERTAIN' })
      expect(created).toHaveBeenCalledOnce()
      expect(
        await git(fileURLToPath(healthy.remote), 'rev-parse', 'refs/heads/ai/ticket-gateway'),
      ).toBe(healthy.head)

      let round = 0
      const visits: { repoId: string; round: number }[] = []
      const forbidden = vi.fn(async (): Promise<never> => {
        throw new Error('read-only reconciliation must not repeat an external write')
      })
      const find: NonNullable<PullRequestGateway['findExistingPullRequest']> = async (input) => {
        visits.push({ repoId: input.repoId, round })
        if (input.repoId === unreadable.repoId && input.remoteUrl === unreadable.remote) {
          return err(makeError('HARNESS_UNAVAILABLE', 'synthetic read unavailable'))
        }
        expect(input.repoId).toBe(healthy.repoId)
        expect(input.remoteUrl).toBe(healthy.remote)
        expect(input.expectedHeadSha).toBe(healthy.head)
        const matching = remotePr.byBranch.get(input.headBranch)
        if (matching === undefined) throw new Error('missing bound synthetic PR receipt')
        return ok({ ...matching, created: false })
      }
      const retained = new Map<string, ManagedActionOutboxRecord>()
      for (const id of unreadableIds) {
        const before = await getActionOutbox(id)
        if (before === null) throw new Error('缺少真实 UNKNOWN 动作')
        retained.set(id, before)
      }
      // 第一轮仍遵守 20 条上限；第二轮即使故障仓又到期，健康仓仍先进入窗口。
      const clocks = [
        '2026-11-11T00:02:00.000Z',
        '2026-11-11T00:03:00.000Z',
        '2026-11-11T00:03:00.001Z',
        '2026-11-11T00:03:59.999Z',
      ]
      const seenByRound: ReadonlyArray<ManagedActionGatewayResult>[] = []
      for (const at of clocks) {
        round++
        const observed = await reconcileUncertainActions(
          deps(
            { inspect: forbidden, push: forbidden },
            { createPullRequest: forbidden, findExistingPullRequest: find },
            at,
          ),
        )
        if (!observed.ok) throw new Error(observed.error.detail)
        seenByRound.push(observed.value)
        if (round === 1) {
          for (const id of unreadableIds) {
            expect(await getActionOutbox(id)).toEqual({
              ...retained.get(id),
              next_attempt_at: clocks[1],
            })
          }
        }
      }
      expect(seenByRound.map((entries) => entries.length)).toEqual([20, 20, 1, 0])
      expect(seenByRound[1]?.[0]).toMatchObject({
        outboxId: healthy.outboxId,
        taskId: healthy.taskId,
        status: 'SUCCEEDED',
        prNumber: 1,
      })
      const remaining = seenByRound[2]?.[0]
      expect(remaining?.status).toBe('UNCERTAIN')
      expect(seenByRound[1]?.some(({ outboxId }) => outboxId === remaining?.outboxId)).toBe(false)
      expect(visits.filter(({ repoId }) => repoId === healthy.repoId)).toEqual([
        { repoId: healthy.repoId, round: 2 },
      ])
      expect(visits.filter(({ repoId }) => repoId === unreadable.repoId)).toHaveLength(40)
      expect(forbidden).not.toHaveBeenCalled()
      expect(remotePr.calls).toBe(1)
      const proof = await asRole('keel_control', async (c) => {
        const state = await c.query<{ status: string }>(
          'SELECT status FROM managed_ticket_task WHERE id=$1',
          [healthy.taskId],
        )
        const durable = await c.query<{ head_sha: string; pr_number: number }>(
          'SELECT head_sha,pr_number FROM managed_check_target WHERE task_id=$1',
          [healthy.taskId],
        )
        const events = await c.query(
          "SELECT seq FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedActionReconciledSuccess'",
          [healthy.taskId],
        )
        return {
          state: state.rows[0]?.status,
          targets: durable.rows,
          eventCount: events.rowCount,
        }
      })
      expect((await getActionOutbox(healthy.outboxId))?.status).toBe('SUCCEEDED')
      expect(proof.state).toBe('PR_OPENED')
      expect(proof.targets).toEqual([{ head_sha: healthy.head, pr_number: 1 }])
      expect(proof.eventCount).toBe(1)
      for (const id of unreadableIds) {
        const after = await getActionOutbox(id)
        expect(after).toMatchObject({
          ...retained.get(id),
          next_attempt_at:
            id === remaining?.outboxId ? '2026-11-11T00:04:00.001Z' : '2026-11-11T00:04:00.000Z',
        })
      }
    } finally {
      await Promise.all(roots.map((root) => rm(dirname(root), { recursive: true, force: true })))
    }
  }, 30_000)

  it('单 ticket 可记录多轮不同 head_sha 的 push_and_pr 与 merge_pr 意图，同 (task,action,sha) 重复被拒绝', async () => {
    const seeded = await seedAction()
    const secondSha = 'b'.repeat(40)
    const digest = 'c'.repeat(64)
    const secondPush = await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      return enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: secondSha,
        diff_digest: digest,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'JT-02D second push',
        pr_body: 'second push body',
        created_at: LATER,
      })
    })
    const secondOutbox = await getActionOutbox(secondPush.outboxId)
    expect(secondOutbox).not.toBeNull()
    const secondIntent =
      secondOutbox === null ? null : await getActionIntent(secondOutbox.action_intent_id)
    expect(secondIntent).not.toBeNull()
    if (secondIntent !== null) {
      expect(validateActionIntent(secondIntent).ok).toBe(true)
      expect(secondIntent.head_sha).toBe(secondSha)
    }

    const mergeEnqueued = await asRole('keel_control', (c) =>
      enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'merge_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: secondSha,
        diff_digest: digest,
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'JT-02D merge',
        pr_body: 'merge body',
        pr_number: 42,
        merge_method: 'squash',
        delete_branch: true,
        review_evidence_digest: 'd'.repeat(64),
        check_evidence_digest: 'e'.repeat(64),
        created_at: LATER,
      }),
    )
    const mergeOutbox = await getActionOutbox(mergeEnqueued.outboxId)
    expect(mergeOutbox).not.toBeNull()
    const mergeIntent =
      mergeOutbox === null ? null : await getActionIntent(mergeOutbox.action_intent_id)
    expect(mergeIntent).toMatchObject({
      action: 'merge_pr',
      head_sha: secondSha,
      pr_number: 42,
      merge_method: 'squash',
      delete_branch: true,
      review_evidence_digest: 'd'.repeat(64),
      check_evidence_digest: 'e'.repeat(64),
    })
    expect(validateActionIntent(mergeIntent).ok).toBe(true)

    await expect(
      asRole('keel_control', async (c) => {
        await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [
          seeded.taskId,
        ])
        return enqueueActionIntent(c, {
          task_id: seeded.taskId,
          project_id: seeded.repoId,
          repo_id: seeded.repoId,
          action: 'push_and_pr',
          remote_url: seeded.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: secondSha,
          diff_digest: digest,
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
          pr_title: 'duplicate',
          pr_body: 'duplicate',
          created_at: LATER,
        })
      }),
    ).rejects.toThrow()
  })

  it('push 成功但 PR 失败后推进新提交，后续 push_and_pr 凭已知推送头快进而不误判冲突 (#442)', async () => {
    const seeded = await seedAction()
    const real = new GitCliPushGateway(null)
    const pullRequests = new FakePullRequests()
    const baseline = await git(seeded.root, 'rev-parse', `${seeded.head}~1`)

    // 第 1 轮 H1：push + PR 成功
    const first = requireResult(await runActionGatewayOnce(deps(real, pullRequests)))
    expect(first.status).toBe('SUCCEEDED')

    // 第 2 轮 H2：push 成功写入远端 bare 仓库，但 PR 接口返回 CONFLICT（例如远端 PR head 索引尚未同步）
    await writeFile(join(seeded.root, 'feature.txt'), 'round 2\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'h2')
    const h2 = await git(seeded.root, 'rev-parse', 'HEAD')
    const diff2 = await diffDigest(seeded.root, baseline, h2)
    if (!diff2.ok) throw new Error(diff2.error.detail)

    const outbox2 = await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      return enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: h2,
        diff_digest: diff2.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'JT-02D h2',
        pr_body: 'h2 body',
        created_at: LATER,
      })
    })
    const conflictingPrs: PullRequestGateway = {
      async createPullRequest() {
        return err(makeError('CONFLICT', 'simulated stale PR head index'))
      },
    }
    const second = requireResult(await runActionGatewayOnce(deps(real, conflictingPrs, LATER)))
    expect(second.status).toBe('FAILED')
    const row2 = await getActionOutbox(outbox2.outboxId)
    expect(row2?.result).toMatchObject({ push: { head_sha: h2, created: false } })
    const remoteAtH2 = await real.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.remote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(remoteAtH2.ok && remoteAtH2.value.headSha).toBe(h2)

    // 第 3 轮 H3：工单推进到后代提交 H3，即使 H2 对应的 outbox 为 FAILED，仍可合法快进到 H3 并复用 PR
    await writeFile(join(seeded.root, 'feature.txt'), 'round 3\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'h3')
    const h3 = await git(seeded.root, 'rev-parse', 'HEAD')
    const diff3 = await diffDigest(seeded.root, baseline, h3)
    if (!diff3.ok) throw new Error(diff3.error.detail)

    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      return enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: h3,
        diff_digest: diff3.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'JT-02D h3',
        pr_body: 'h3 body',
        created_at: LATER,
      })
    })
    const third = requireResult(await runActionGatewayOnce(deps(real, pullRequests, LATER)))
    expect(third.status).toBe('SUCCEEDED')
    expect(third.prNumber).toBe(1)
    const remoteAtH3 = await real.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.remote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(remoteAtH3.ok && remoteAtH3.value.headSha).toBe(h3)
  })

  it.each(['真实同头', '执行中人工暂停'] as const)(
    '#589 push 冲突后当前远端同头只暂停对应任务，不误写或压住健康仓（%s）',
    async (state) => {
      const seed = await seedAction()
      const paths = [dirname(seed.root)]
      try {
        const branch = 'ai/ticket-gateway'
        await git(seed.root, 'push', seed.remote, 'main')
        await git(seed.root, 'push', seed.remote, `HEAD:refs/heads/${branch}`)
        await asOwner((c) =>
          c.query(
            "UPDATE managed_ticket_task SET handoff=handoff || jsonb_build_object('head_sha',$2::text) WHERE id=$1",
            [seed.taskId, seed.head],
          ),
        )
        const provider = new FakePullRequests()
        const real = new GitCliPushGateway(null)
        const transport = vi.fn(async (): Promise<Result<GitPushResult>> => {
          if (state === '执行中人工暂停') {
            const paused = await pauseManagedTicket(seed.taskId, '夹具当前人工暂停', NOW)
            if (!paused.ok) throw paused.error
          }
          return err(makeError('CONFLICT', '夹具报告确定的推送冲突，未产生写入'))
        })
        const injected: GitPushGateway = {
          push: transport,
          inspect: (input) => real.inspect(input),
        }
        const failed = requireResult(await runActionGatewayOnce(deps(injected, provider)))
        expect(failed).toMatchObject({
          taskId: seed.taskId,
          outboxId: seed.outboxId,
          status: 'FAILED',
        })
        expect(transport).toHaveBeenCalledTimes(1)
        const task = await getManagedTicket(seed.taskId)
        if (!task.ok) throw task.error
        expect(task.value.status).toBe('PAUSED')
        expect(task.value.last_error).toEqual(
          expect.stringContaining(
            state === '真实同头' ? 'ACTION_FAILED: 夹具报告确定的推送冲突' : '夹具当前人工暂停',
          ),
        )
        expect(provider.calls).toBe(0)
        const remote = await real.inspect({
          worktreePath: seed.root,
          remoteUrl: seed.remote,
          headBranch: branch,
        })
        expect(remote).toMatchObject({ ok: true, value: { headSha: seed.head } })
        const after = await reconcileUncertainActions(deps(injected, provider, LATER))
        expect(after).toMatchObject({ ok: true, value: [] })
        expect(transport).toHaveBeenCalledTimes(1)
        expect((await getActionOutbox(seed.outboxId))?.status).toBe('FAILED')
        const sibling = await seedAction()
        paths.push(dirname(sibling.root))
        const delivered = requireResult(await runActionGatewayOnce(deps(real, provider, LATER)))
        expect(delivered).toMatchObject({
          taskId: sibling.taskId,
          outboxId: sibling.outboxId,
          status: 'SUCCEEDED',
        })
        expect(provider.calls).toBe(1)
        expect((await getActionOutbox(seed.outboxId))?.status).toBe('FAILED')
      } finally {
        for (const path of paths) await rm(path, { recursive: true, force: true })
      }
    },
  )

  it.each(['无成功回执', '同头回执', '仅历史目标'] as const)(
    '#589 基线：孤立网关按真实回执结算，但历史检查不等于当前绑定（%s）',
    async (evidence) => {
      const seed = await seedAction()
      try {
        const gitPush = new GitCliPushGateway(null)
        const pullRequests = new FakePullRequests()
        const now = '2026-11-11T00:12:00.000Z'
        const tick = async () => {
          const result = await tickTianwenSupervisor({ now: () => now }, { taskId: seed.taskId })
          if (!result.ok) throw result.error
          return result.value
        }
        const initialChecks = () =>
          asOwner(async (c) =>
            (
              await c.query<{ head_sha: string }>(
                'SELECT head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at',
                [seed.taskId],
              )
            ).rows.map(({ head_sha }) => head_sha),
          )
        let currentHead = seed.head
        if (evidence === '无成功回执') {
          const definite: GitPushGateway = {
            push: async () => err(makeError('SCHEMA_VIOLATION', '夹具明确拒绝，无外部写')),
            inspect: (input) => gitPush.inspect(input),
          }
          expect(
            requireResult(await runActionGatewayOnce(deps(definite, pullRequests))).status,
          ).toBe('FAILED')
          expect(await initialChecks()).toEqual([])
        } else {
          expect(
            requireResult(await runActionGatewayOnce(deps(gitPush, pullRequests))).status,
          ).toBe('SUCCEEDED')
          expect(await initialChecks()).toContain(seed.head)
          if (evidence === '仅历史目标') {
            await writeFile(join(seed.root, 'feature.txt'), 'fixture second accepted head\n')
            await git(seed.root, 'add', '-A')
            await git(seed.root, 'commit', '-m', 'second head')
            currentHead = await git(seed.root, 'rev-parse', 'HEAD')
            const intent = await getActionOutbox(seed.outboxId)
            if (intent === null) throw new Error('夹具缺少前次动作')
            const original = await getActionIntent(intent.action_intent_id)
            if (original === null) throw new Error('夹具缺少前次意图')
            const base = await git(seed.root, 'rev-parse', `${seed.head}~1`)
            const diff = await diffDigest(seed.root, base, currentHead)
            if (!diff.ok) throw diff.error
            const second = await asRole('keel_control', async (c) => {
              await c.query("UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1", [
                seed.taskId,
              ])
              return enqueueActionIntent(c, {
                task_id: seed.taskId,
                project_id: seed.repoId,
                repo_id: seed.repoId,
                action: 'push_and_pr',
                remote_url: seed.remote,
                base_branch: 'main',
                head_branch: original.head_branch,
                head_sha: currentHead,
                diff_digest: diff.value,
                environment: 'production',
                reversibility: 'reversible',
                affected_resources: [seed.remote, `branch:${original.head_branch}`, 'base:main'],
                pr_title: 'real second receipt',
                pr_body: 'temporary fixture',
                created_at: LATER,
              })
            })
            expect(
              requireResult(await runActionGatewayOnce(deps(gitPush, pullRequests, LATER))),
            ).toMatchObject({ outboxId: second.outboxId, status: 'SUCCEEDED' })
            expect(await initialChecks()).toContain(currentHead)
            // 仅模拟导入/投影不一致：正常网关同事务结算，不把删掉自己的模拟当前目标当作真实崩溃复现。
            const removed = await asOwner((c) =>
              c.query('DELETE FROM managed_check_target WHERE task_id=$1 AND head_sha=$2', [
                seed.taskId,
                currentHead,
              ]),
            )
            expect(removed.rowCount).toBe(1)
            expect(await initialChecks()).toEqual([seed.head])
          }
        }
        const providerCalls = pullRequests.calls
        // 当前已存在的 store 事实不动，只制造待结算任务投影来触发监督器的真实消费者。
        await asOwner((c) =>
          c.query(
            "UPDATE managed_ticket_task SET status='WAITING_GATEWAY',updated_at=$2 WHERE id=$1",
            [seed.taskId, NOW],
          ),
        )
        expect(await tick()).toMatchObject(
          evidence === '无成功回执'
            ? { action: 'pause_orphaned_gateway', status: 'PAUSED' }
            : { action: 'sync_orphaned_gateway_pr_opened', status: 'PR_OPENED' },
        )
        expect(pullRequests.calls).toBe(providerCalls)
        const current = await getManagedTicket(seed.taskId)
        if (!current.ok) throw current.error
        if (evidence === '无成功回执') {
          expect(current.value.last_error).toContain('ORPHANED_GATEWAY_WAIT:')
          expect(await tick()).toBeNull()
        } else {
          const remoteFact = await gitPush.inspect({
            worktreePath: seed.root,
            remoteUrl: seed.remote,
            headBranch: 'ai/ticket-gateway',
          })
          expect(remoteFact).toMatchObject({ ok: true, value: { headSha: currentHead } })
          const checks = vi.fn<RequiredCheckGateway['observeRequiredChecks']>(async () =>
            err(makeError('PROTOCOL_ERROR', '夹具禁止真实外部检查')),
          )
          const check = await runCheckGatewayOnce({
            checks: { observeRequiredChecks: checks },
            now: () => now,
          })
          expect(check.ok).toBe(true)
          if (evidence === '同头回执') {
            expect(check).toMatchObject({
              ok: true,
              value: {
                taskId: seed.taskId,
                headSha: currentHead,
                status: 'FAILED',
                error: '授权策略已撤销、替代或过期',
              },
            })
            const generations = await asOwner(
              async (c) =>
                (
                  await c.query<{ permit: number; current: number; policy_active: boolean }>(
                    `SELECT p.task_control_generation::int AS permit,t.control_generation AS current,
                        managed_action_policy_available(p.authorization_id,p.project_id,p.authorization_version,$2) AS policy_active
                   FROM managed_check_target ct JOIN managed_execution_permit p ON p.id=ct.permit_id
                   JOIN managed_ticket_task t ON t.id=ct.task_id WHERE t.id=$1`,
                    [seed.taskId, now],
                  )
                ).rows,
            )
            expect(generations).toEqual([{ permit: 0, current: 1, policy_active: true }])
          }
          expect(checks).not.toHaveBeenCalled()
          const after = await getManagedTicket(seed.taskId)
          if (!after.ok) throw after.error
          expect(after.value.status).not.toBe('PR_READY')
        }
      } finally {
        await rm(dirname(seed.root), { recursive: true, force: true })
      }
    },
  )

  it('reconcile 发现远端已在前序新提交 H2 而当前 intent 为旧提交 H1 时，标记 FAILED 不回退也不重排 (#442)', async () => {
    const seeded = await seedAction()
    await git(seeded.root, 'push', seeded.remote, 'main')
    const real = new GitCliPushGateway(null)
    const pullRequests = new FakePullRequests()
    expect(requireResult(await runActionGatewayOnce(deps(real, pullRequests))).status).toBe(
      'SUCCEEDED',
    )

    // 再推 H2（SUCCEEDED）后，把一颗陈旧 H1 intent 置于 UNCERTAIN 并从 H2 触发 reconcile
    await writeFile(join(seeded.root, 'feature.txt'), 'round 2\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'h2')
    const h2 = await git(seeded.root, 'rev-parse', 'HEAD')
    const baseline = await git(seeded.root, 'rev-parse', `${seeded.head}~1`)
    const diff2 = await diffDigest(seeded.root, baseline, h2)
    if (!diff2.ok) throw new Error(diff2.error.detail)

    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      return enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: h2,
        diff_digest: diff2.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'h2',
        pr_body: 'h2',
        created_at: LATER,
      })
    })
    expect(requireResult(await runActionGatewayOnce(deps(real, pullRequests, LATER))).status).toBe(
      'SUCCEEDED',
    )

    // 对一条较早的 UNCERTAIN 旧祖先 H0 intent 执行 reconcile：远端指向 H2（H0 的后代），必须拒绝重排
    const h0 = baseline
    const h0Diff = await diffDigest(seeded.root, h0, h0)
    if (!h0Diff.ok) throw new Error(h0Diff.error.detail)
    await git(seeded.root, 'reset', '--hard', h0)
    const staleOutbox = await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      const enq = await enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: h0,
        diff_digest: h0Diff.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'stale h0',
        pr_body: 'stale h0',
        created_at: '2026-11-10T00:00:00.000Z',
      })
      await c.query(`UPDATE managed_action_outbox SET status='LEASED' WHERE id=$1`, [enq.outboxId])
      await c.query(`UPDATE managed_action_outbox SET status='EXECUTING' WHERE id=$1`, [
        enq.outboxId,
      ])
      await c.query(`UPDATE managed_action_outbox SET status='UNCERTAIN' WHERE id=$1`, [
        enq.outboxId,
      ])
      await c.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [seeded.taskId])
      return enq.outboxId
    })
    const rec = await reconcileAction(
      staleOutbox,
      deps(
        real,
        {
          findExistingPullRequest: async () => ok(null),
          createPullRequest: () => {
            throw new Error('旧头不能创建新 PR')
          },
        },
        LATER,
      ),
    )
    expect(rec.ok && rec.value.status).toBe('FAILED')
  })

  it('采纳远端漂移 H2 后本地返工提交 H3，push_and_pr 凭 ManagedHeadDriftAdopted 合法快进 (#442)', async () => {
    const seeded = await seedAction()
    const real = new GitCliPushGateway(null)
    const pullRequests = new FakePullRequests()
    const baseline = await git(seeded.root, 'rev-parse', `${seeded.head}~1`)

    expect(requireResult(await runActionGatewayOnce(deps(real, pullRequests))).status).toBe(
      'SUCCEEDED',
    )

    // 模拟远端漂移 H2 并被采纳写入 ManagedHeadDriftAdopted 事件
    await writeFile(join(seeded.root, 'feature.txt'), 'drift h2\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'drift h2')
    const h2 = await git(seeded.root, 'rev-parse', 'HEAD')
    await git(seeded.root, 'push', seeded.remote, `${h2}:refs/heads/ai/ticket-gateway`)

    // 本地返工提交 H3
    await writeFile(join(seeded.root, 'feature.txt'), 'rework h3\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'rework h3')
    const h3 = await git(seeded.root, 'rev-parse', 'HEAD')
    const diff3 = await diffDigest(seeded.root, baseline, h3)
    if (!diff3.ok) throw new Error(diff3.error.detail)

    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload)
         VALUES($1,'ManagedHeadDriftAdopted',$2::jsonb)`,
        [seeded.taskId, JSON.stringify({ adoptedHeadSha: h2 })],
      )
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [seeded.taskId])
      return enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        action: 'push_and_pr',
        remote_url: seeded.remote,
        base_branch: 'main',
        head_branch: 'ai/ticket-gateway',
        head_sha: h3,
        diff_digest: diff3.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remote, 'branch:ai/ticket-gateway', 'base:main'],
        pr_title: 'rework h3',
        pr_body: 'rework h3',
        created_at: LATER,
      })
    })
    const res = requireResult(await runActionGatewayOnce(deps(real, pullRequests, LATER)))
    expect(res.status).toBe('SUCCEEDED')
    const remoteAtH3 = await real.inspect({
      worktreePath: seeded.root,
      remoteUrl: seeded.remote,
      headBranch: 'ai/ticket-gateway',
    })
    expect(remoteAtH3.ok && remoteAtH3.value.headSha).toBe(h3)
  })

  it('push_and_pr 已合并删分支但回执丢失入 UNCERTAIN：优先只读查远端 PR 直接核销且零重复推送 (#512)', async () => {
    const seeded = await seedAction()
    const claim = await claimActionOutbox(NOW)
    if (claim === null) throw new Error('missing action claim')
    const policies = await listDelegationPolicies(seeded.repoId)
    const authorization = authorizeAction(actionRequestFor(seeded), policies)
    if (!authorization.ok) throw new Error(authorization.reason)
    const permit = await issuePermit(
      claim,
      authorization as Extract<ActionAuthorization, { ok: true }>,
      NOW,
    )
    expect((await markActionExecuting(claim, permit, NOW, 'push_and_pr')).ok).toBe(true)
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_action_outbox SET status='UNCERTAIN', last_error='lost receipt after remote merge' WHERE id=$1`,
        [seeded.outboxId],
      )
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='ACTION_UNCERTAIN: lost receipt' WHERE id=$1`,
        [seeded.taskId],
      )
    })

    // 远端分支因合并后删分支已不存在（push.inspect -> absent），但只读 PR 查询能找回已合并 PR #88
    const findPr = vi.fn(async () =>
      ok({ number: 88, url: 'https://example.test/pull/88', created: false }),
    )
    const createPr = vi.fn(async () =>
      ok({ number: 99, url: 'https://example.test/pull/99', created: true }),
    )
    const real = new GitCliPushGateway(null)
    const pushSpy = vi.spyOn(real, 'push')
    const prGateway: PullRequestGateway = {
      findExistingPullRequest: findPr,
      createPullRequest: createPr,
    }

    const reconciled = await reconcileAction(seeded.outboxId, deps(real, prGateway, LATER))
    expect(reconciled.ok).toBe(true)
    expect(reconciled.ok && reconciled.value.status).toBe('SUCCEEDED')
    expect(reconciled.ok && reconciled.value.prNumber).toBe(88)
    expect(findPr).toHaveBeenCalledOnce()
    expect(createPr).not.toHaveBeenCalled()
    expect(pushSpy).not.toHaveBeenCalled()

    const taskAfter = await getManagedTicket(seeded.taskId)
    expect(taskAfter.ok && taskAfter.value.status).toBe('PR_OPENED')
  })

  it('UNCERTAIN 负向护栏：人工暂停或策略撤销后不得自动重排 PENDING 或唤醒任务 (#512)', async () => {
    const manualSeed = await seedAction()
    const c1 = await claimActionOutbox(NOW)
    if (c1 === null) throw new Error('missing claim 1')
    const pols1 = await listDelegationPolicies(manualSeed.repoId)
    const auth1 = authorizeAction(actionRequestFor(manualSeed), pols1)
    if (!auth1.ok) throw new Error(auth1.reason)
    const p1 = await issuePermit(c1, auth1 as Extract<ActionAuthorization, { ok: true }>, NOW)
    expect((await markActionExecuting(c1, p1, NOW, 'push_and_pr')).ok).toBe(true)
    await pauseManagedTicket(manualSeed.taskId, 'owner explicit pause before reconcile', LATER)
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_action_outbox SET status='UNCERTAIN', last_error='lost' WHERE id=$1`,
        [manualSeed.outboxId],
      ),
    )

    const real = new GitCliPushGateway(null)
    const noRemotePr: PullRequestGateway = {
      findExistingPullRequest: async () => ok(null),
      createPullRequest: async () =>
        ok({ number: 1, url: 'https://example.test/pull/1', created: true }),
    }
    const manualRec = await reconcileAction(manualSeed.outboxId, deps(real, noRemotePr, LATER))
    expect(manualRec.ok).toBe(true)
    expect(manualRec.ok && manualRec.value.status).toBe('FAILED')
    const manualTask = await getManagedTicket(manualSeed.taskId)
    expect(manualTask.ok && manualTask.value.status).toBe('PAUSED')
    expect(manualTask.ok && manualTask.value.last_error).toContain('PAUSED:')

    // 另一任务：委托策略撤销后 UNCERTAIN 亦禁止自动重排 PENDING
    const revokedSeed = await seedAction()
    const c2 = await claimActionOutbox(NOW)
    if (c2 === null) throw new Error('missing claim 2')
    const pols2 = await listDelegationPolicies(revokedSeed.repoId)
    const auth2 = authorizeAction(actionRequestFor(revokedSeed), pols2)
    if (!auth2.ok) throw new Error(auth2.reason)
    const p2 = await issuePermit(c2, auth2 as Extract<ActionAuthorization, { ok: true }>, NOW)
    expect((await markActionExecuting(c2, p2, NOW, 'push_and_pr')).ok).toBe(true)
    expect(
      (await revokeDelegationPolicy(revokedSeed.policyId, 'owner-alice', 'revoke for audit', LATER))
        .ok,
    ).toBe(true)
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_action_outbox SET status='UNCERTAIN', last_error='lost' WHERE id=$1`,
        [revokedSeed.outboxId],
      ),
    )

    const revokedRec = await reconcileAction(revokedSeed.outboxId, deps(real, noRemotePr, LATER))
    expect(revokedRec.ok).toBe(true)
    expect(revokedRec.ok && revokedRec.value.status).toBe('FAILED')
    const outboxAfterRevoke = await getActionOutbox(revokedSeed.outboxId)
    expect(outboxAfterRevoke?.status).toBe('FAILED')
  })
})
