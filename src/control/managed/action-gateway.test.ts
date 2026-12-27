import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestMergeGateway,
} from '../../contracts/git-provider.js'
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
import type {
  PullRequestMergeQueueSnapshot,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import type { DelegationPolicyVersion, ManagedExecutionPermit } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { rollbackControlProbe } from '../../test-support/control-rollback-probe.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { type ActionAuthorization, authorizeAction } from './action-authorization.js'
import {
  type ManagedActionGatewayDeps,
  reconcileAction,
  reconcileUncertainActions,
  reconcileUncertainActionsDetailed,
  runActionGatewayOnce,
} from './action-gateway.js'
import { actionTargetDigest, validateActionIntent } from './action-protocol.js'
import {
  blockAction,
  claimActionOutbox,
  enqueueActionIntent,
  enqueueMergeActionIntent,
  executionPermitAvailable,
  expireExecutingActions,
  getActionIntent,
  getActionOutbox,
  getExecutionPermit,
  getManagedActionTask,
  issuePermit,
  listUncertainActions,
  markActionExecuting,
  settleActionFailure,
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
    readonly completionTarget?: 'pr_ready' | 'merged'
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
  await writeFile(
    packagePath,
    JSON.stringify(
      fixtureTicketPackage({
        ticketId: 'JT-02D',
        ...(options.completionTarget === undefined
          ? {}
          : { completionTarget: options.completionTarget }),
      }),
    ),
  )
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
  it('重复同一交付意图复用持久动作，不重复排队或改变已交付 PR', async () => {
    const seeded = await seedAction()
    const old = await getActionOutbox(seeded.outboxId)
    if (old === null) throw new Error('fixture action outbox missing')
    const intent = await getActionIntent(old.action_intent_id)
    if (intent === null) throw new Error('fixture action intent missing')
    const replay = (prBody = intent.pr_body) =>
      asRole('keel_control', (c) =>
        enqueueActionIntent(c, { ...intent, pr_body: prBody, created_at: LATER }),
      )

    expect(await replay()).toEqual({ intentId: intent.id, outboxId: seeded.outboxId })
    const ready = await getActionOutbox(seeded.outboxId)
    expect(ready).toEqual(old)
    await expect(replay('别的交付内容')).rejects.toMatchObject({ kind: 'STALE_EVIDENCE' })
    const provider = new FakePullRequests()
    const sent = await runActionGatewayOnce(deps(new GitCliPushGateway(null), provider, NOW))
    expect(sent.ok && sent.value?.status).toBe('SUCCEEDED')
    expect(await replay()).toEqual({ intentId: intent.id, outboxId: seeded.outboxId })
    expect(await runActionGatewayOnce(deps(new GitCliPushGateway(null), provider, LATER))).toEqual(
      ok(null),
    )
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value.status).toBe('PR_OPENED')
    const events = await asRole('keel_control', (c) =>
      c.query(
        "SELECT seq FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketActionQueued'",
        [seeded.taskId],
      ),
    )
    expect(events.rowCount).toBe(1)
  })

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

    // #594 补充 PG 约束内省（活跃约束 vs 0043 已退役约束）与单一因子许可围栏对照（authorization_epoch / policy 撤销）
    const activeConstraints = await asOwner(
      async (c) =>
        (
          await c.query<{ conname: string }>(
            `SELECT conname FROM pg_constraint
             WHERE conname=ANY($1::text[]) AND convalidated ORDER BY conname`,
            [
              [
                'managed_action_intent_decision_shape',
                'managed_execution_permit_budget_shape',
                'managed_execution_permit_decision_shape',
                'managed_action_intent_decision_request_fk',
                'managed_action_intent_decision_resolution_fk',
              ],
            ],
          )
        ).rows,
    )
    expect(activeConstraints).toHaveLength(5)
    const retiredTables = await asOwner(
      async (c) =>
        (
          await c.query<{ reg: string | null }>(
            `SELECT to_regclass('public.managed_human_feedback')::text AS reg`,
          )
        ).rows[0],
    )
    expect(retiredTables?.reg).toBeNull()

    await asOwner((c) =>
      c.query('UPDATE repo SET authorization_epoch=authorization_epoch+1 WHERE id=$1', [
        seeded.repoId,
      ]),
    )
    expect(await executionPermitAvailable(complete.id, NOW)).toBe(false)
    await asOwner((c) =>
      c.query('UPDATE repo SET authorization_epoch=authorization_epoch-1 WHERE id=$1', [
        seeded.repoId,
      ]),
    )
    expect(await executionPermitAvailable(complete.id, NOW)).toBe(true)

    expect((await revokeDelegationPolicy(seeded.policyId, 'owner', 'revoke permit', NOW)).ok).toBe(
      true,
    )
    expect(await executionPermitAvailable(complete.id, NOW)).toBe(false)
    console.info(
      JSON.stringify({
        fixture: 'action-binding-and-permit-shape-direct-db-v1',
        valid_complete_permit: true,
        independent_foreign_key_rejections: 3,
        independent_check_rejections: 2,
        live_pg_constraints_validated: 5,
        epoch_and_policy_single_factor_fenced: true,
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

  it.each(['无成功回执', '同头回执', '同头撤权', '仅历史目标'] as const)(
    '#592 孤立网关按真实回执重签当前许可并重建绑定，撤权或无回执安全暂停（%s）',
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
            // 仅模拟导入/投影不一致：删掉当前头 target 保留旧 target，触发监督器重建。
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
        if (evidence === '同头撤权') {
          const rev = await revokeDelegationPolicy(seed.policyId, 'owner-test', 'revoked', now)
          if (!rev.ok) throw rev.error
        }
        const providerCalls = pullRequests.calls
        await asOwner((c) =>
          c.query(
            "UPDATE managed_ticket_task SET status='WAITING_GATEWAY',updated_at=$2 WHERE id=$1",
            [seed.taskId, NOW],
          ),
        )
        const pausedCase = evidence === '无成功回执' || evidence === '同头撤权'
        expect(await tick()).toMatchObject(
          pausedCase
            ? { action: 'pause_orphaned_gateway', status: 'PAUSED' }
            : { action: 'sync_orphaned_gateway_pr_opened', status: 'PR_OPENED' },
        )
        expect(pullRequests.calls).toBe(providerCalls)
        const current = await getManagedTicket(seed.taskId)
        if (!current.ok) throw current.error
        const checks = vi.fn<RequiredCheckGateway['observeRequiredChecks']>(async () =>
          err(makeError('PROTOCOL_ERROR', '夹具禁止真实外部检查')),
        )
        if (pausedCase) {
          expect(current.value.last_error).toContain('ORPHANED_GATEWAY_WAIT:')
          expect(await tick()).toBeNull()
          await runCheckGatewayOnce({ checks: { observeRequiredChecks: checks }, now: () => now })
          expect(checks).not.toHaveBeenCalled()
        } else {
          const remoteFact = await gitPush.inspect({
            worktreePath: seed.root,
            remoteUrl: seed.remote,
            headBranch: 'ai/ticket-gateway',
          })
          expect(remoteFact).toMatchObject({ ok: true, value: { headSha: currentHead } })
          const generations = await asOwner(
            async (c) =>
              (
                await c.query<{
                  head_sha: string
                  status: string
                  permit: number
                  current: number
                  policy_active: boolean
                }>(
                  `SELECT ct.head_sha, ct.status, p.task_control_generation::int AS permit,
                          t.control_generation::int AS current,
                          managed_action_policy_available(p.authorization_id,p.project_id,p.authorization_version,$2) AS policy_active
                   FROM managed_check_target ct JOIN managed_execution_permit p ON p.id=ct.permit_id
                   JOIN managed_ticket_task t ON t.id=ct.task_id
                   WHERE t.id=$1
                   ORDER BY ct.created_at ASC`,
                  [seed.taskId, now],
                )
              ).rows,
          )
          if (evidence === '同头回执') {
            expect(generations).toEqual([
              {
                head_sha: currentHead,
                status: 'PENDING',
                permit: 1,
                current: 1,
                policy_active: true,
              },
            ])
          } else {
            expect(generations).toEqual([
              { head_sha: seed.head, status: 'FAILED', permit: 0, current: 1, policy_active: true },
              {
                head_sha: currentHead,
                status: 'PENDING',
                permit: 1,
                current: 1,
                policy_active: true,
              },
            ])
          }
          const check = await runCheckGatewayOnce({
            checks: { observeRequiredChecks: checks },
            now: () => now,
          })
          expect(check.ok).toBe(true)
          expect(checks).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ expectedHeadSha: currentHead }),
          )
          const after = await getManagedTicket(seed.taskId)
          if (!after.ok) throw after.error
          expect(after.value.status).not.toBe('PR_READY')
        }
      } finally {
        await rm(dirname(seed.root), { recursive: true, force: true })
      }
    },
  )

  it('祖先证据不可用时不推送，批量回查冷却；证据恢复后以新许可快进', async () => {
    const seed = await seedAction()
    const priorPath = process.env.PATH
    const gateway = new GitCliPushGateway(null)
    const pullRequests = new FakePullRequests()
    const create = vi.fn(pullRequests.createPullRequest.bind(pullRequests))
    const find = vi.fn(async () => ok(null))
    const dep = (now: string): ManagedActionGatewayDeps => ({
      push: gateway,
      pullRequests: { createPullRequest: create, findExistingPullRequest: find },
      now: () => now,
    })

    try {
      const parent = await git(seed.root, 'rev-parse', `${seed.head}~1`)
      await git(seed.root, 'push', seed.remote, 'main', `${parent}:refs/heads/ai/ticket-gateway`)
      await git(seed.root, 'merge-base', '--is-ancestor', parent, seed.head)
      await asRole('keel_control', (c) =>
        c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload)
           VALUES($1,'ManagedHeadDriftAdopted',$2::jsonb)`,
          [seed.taskId, JSON.stringify({ adoptedHeadSha: parent })],
        ),
      )
      const remoteHead = async () =>
        (await git(seed.root, 'ls-remote', seed.remote, 'refs/heads/ai/ticket-gateway')).split(
          '\t',
        )[0]
      const shimDir = join(dirname(seed.root), 'git-fixture')
      await mkdir(shimDir)
      const realGit = (await run('which', ['git'], { encoding: 'utf8' })).stdout.trim()
      await writeFile(
        join(shimDir, 'git'),
        [
          '#!/bin/sh',
          'case " $* " in *" merge-base --is-ancestor "*) exit 128;; esac',
          `exec "${realGit}" "$@"`,
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      process.env.PATH = `${shimDir}:${priorPath ?? '/usr/bin:/bin'}`

      expect(requireResult(await runActionGatewayOnce(dep(NOW)))).toMatchObject({
        status: 'UNCERTAIN',
        error: expect.stringContaining('祖先'),
      })
      const failed = await getActionOutbox(seed.outboxId)
      if (failed?.permit_id == null) throw new Error('夹具缺少首次执行许可')
      expect(await remoteHead()).toBe(parent)

      const next = '2026-11-11T00:02:00.000Z'
      expect(await reconcileUncertainActionsDetailed(dep(LATER))).toMatchObject({
        ok: true,
        value: {
          results: [{ outboxId: seed.outboxId, status: 'UNCERTAIN' }],
          metrics: { attempted: 1, blocked: 1, nextObservationAt: { [seed.outboxId]: next } },
        },
      })
      expect(
        await reconcileUncertainActionsDetailed(dep('2026-11-11T00:01:30.000Z')),
      ).toMatchObject({
        ok: true,
        value: { results: [], metrics: { attempted: 0 } },
      })
      expect(await getActionOutbox(seed.outboxId)).toMatchObject({
        status: 'UNCERTAIN',
        attempts: failed.attempts,
        fence: failed.fence,
        permit_id: failed.permit_id,
      })
      expect(find).toHaveBeenCalledTimes(1)
      expect(create).not.toHaveBeenCalled()
      expect(await remoteHead()).toBe(parent)

      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
      expect(await reconcileUncertainActions(dep(next))).toMatchObject({
        ok: true,
        value: [{ outboxId: seed.outboxId, status: 'PENDING' }],
      })
      expect(await getExecutionPermit(failed.permit_id)).toMatchObject({ status: 'REVOKED' })
      expect(create).not.toHaveBeenCalled()
      expect(await remoteHead()).toBe(parent)

      expect(requireResult(await runActionGatewayOnce(dep(next)))).toMatchObject({
        status: 'SUCCEEDED',
      })
      const finished = await getActionOutbox(seed.outboxId)
      expect(finished).toMatchObject({ status: 'SUCCEEDED', attempts: failed.attempts + 1 })
      expect(finished?.permit_id).not.toBe(failed.permit_id)
      expect(Number(finished?.fence)).toBeGreaterThan(Number(failed.fence))
      expect(await remoteHead()).toBe(seed.head)
      expect(create).toHaveBeenCalledTimes(1)
    } finally {
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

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

  it('#592/#590 共享原生合并队列 UNCERTAIN 对账：queued 持有可唤醒等待，not_queued/限流/权限区分事实', async () => {
    const seed = await seedAction()
    try {
      const pushClaim = await claimActionOutbox(NOW)
      if (pushClaim === null || pushClaim.outbox.id !== seed.outboxId) {
        throw new Error('missing initial push claim')
      }
      const blockedPush = await blockAction(pushClaim, 'seeded for merge_pr mq test', NOW)
      if (!blockedPush.ok) throw blockedPush.error
      const mergeOutbox = await asRole('keel_control', async (c) => {
        await c.query("UPDATE managed_ticket_task SET status='MERGING' WHERE id=$1", [seed.taskId])
        return enqueueActionIntent(c, {
          task_id: seed.taskId,
          project_id: seed.repoId,
          repo_id: seed.repoId,
          action: 'merge_pr',
          remote_url: seed.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: seed.head,
          diff_digest: 'a'.repeat(64),
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
          pr_title: 'mq uncertain contract',
          pr_body: 'body',
          pr_number: 88,
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: 'b'.repeat(64),
          check_evidence_digest: 'c'.repeat(64),
          created_at: NOW,
        })
      })
      const claim = await claimActionOutbox(NOW)
      if (claim === null || claim.outbox.id !== mergeOutbox.outboxId) {
        throw new Error('missing merge claim')
      }
      const recordedMergePolicy = await recordDelegationPolicy({
        ...policyFor(seed.repoId),
        id: randomUUID(),
        policy_id: 'ticket-merge',
        rules: [
          {
            id: 'merge-pr',
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
            resource_selectors: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
            environments: ['production'],
            reversibility: 'partially_reversible',
            impact_limits: {
              environments: ['production'],
              reversibilities: ['partially_reversible'],
              max_affected_resources: 8,
            },
            budget_limits: {},
            required_evidence: [],
            required_checks: [],
            mode: 'delegated',
          },
        ],
      } as unknown as DelegationPolicyVersion)
      if (!recordedMergePolicy.ok) throw recordedMergePolicy.error
      const pols = await listDelegationPolicies(seed.repoId)
      const auth = authorizeAction(
        {
          project_id: seed.repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
          attempts: 0,
          usage: { tokens: 0, cost_usd: 0 },
          available_evidence: ['diff', 'verify', 'review', 'checks'],
          now: NOW,
        },
        pols,
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(
        claim,
        auth as Extract<ActionAuthorization, { ok: true }>,
        NOW,
      )
      const exec = await markActionExecuting(claim, permit, NOW, 'native_merge_queue')
      if (!exec.ok) throw exec.error
      const failed = await settleActionFailure(claim, permit, 'UNCERTAIN', 'enqueue lost ack', NOW)
      if (!failed.ok) throw failed.error

      const queuedSnap: PullRequestMergeQueueSnapshot = {
        repository: 'acme/widget',
        number: 88,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'QUEUED' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: 'f'.repeat(40),
          checks: [],
          checksTruncated: false,
        },
      }
      const makeStates = (
        mqFn: NonNullable<PullRequestStateGateway['readPullRequestMergeQueue']>,
      ): PullRequestStateGateway => ({
        async getPullRequest(input) {
          return ok({
            number: input.number,
            url: `https://example.test/pull/${input.number}`,
            state: 'open',
            merged: false,
            headSha: seed.head,
            baseBranch: 'main',
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
          })
        },
        readPullRequestMergeQueue: mqFn,
      })
      const noWrite = async (): Promise<never> => {
        throw new Error('queued 只读观测不得重复写')
      }
      const qRes = await reconcileAction(
        mergeOutbox.outboxId,
        deps({ inspect: noWrite, push: noWrite }, { createPullRequest: noWrite }, LATER),
      )
      expect(qRes.ok && qRes.value.status).toBe('UNCERTAIN')

      const qQueued = await reconcileAction(mergeOutbox.outboxId, {
        push: { inspect: noWrite, push: noWrite },
        pullRequests: { createPullRequest: noWrite },
        pullRequestStates: makeStates(async () => ok(queuedSnap)),
        now: () => LATER,
      })
      expect(qQueued).toMatchObject({
        ok: true,
        value: { outboxId: mergeOutbox.outboxId, status: 'UNCERTAIN' },
      })
      expect((await getActionOutbox(mergeOutbox.outboxId))?.result).toMatchObject({
        merge_attempt: { mode: 'native_merge_queue' },
        queue_observation: { state: 'queued', entry_state: 'QUEUED' },
      })

      // 限流 vs 权限拒绝 vs 暂态不可查，各自结构化留痕
      const qRate = await reconcileAction(mergeOutbox.outboxId, {
        push: { inspect: noWrite, push: noWrite },
        pullRequests: { createPullRequest: noWrite },
        pullRequestStates: makeStates(async (input) => {
          input.onUnavailableFact?.({
            provider: 'github',
            category: 'rate_limited',
            httpStatus: 403,
            retryNotBeforeMs: Date.parse('2026-11-11T00:05:00.000Z'),
            remoteEffectUnknown: false,
          })
          return ok({
            repository: 'acme/widget',
            number: 88,
            state: 'unavailable',
            reason: 'rate_limited',
            retryNotBefore: '2026-11-11T00:05:00.000Z',
            branchCapability: 'unknown',
            membership: { state: 'unknown' },
            mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
          })
        }),
        now: () => LATER,
      })
      expect(qRate.ok && qRate.value.status).toBe('UNCERTAIN')
      expect((await getActionOutbox(mergeOutbox.outboxId))?.result).toMatchObject({
        queue_observation: { state: 'unavailable', category: 'rate_limited' },
        operational_fact: {
          provider: 'github',
          category: 'rate_limited',
          httpStatus: 403,
          remoteEffectUnknown: false,
        },
      })

      const qAuth = await reconcileAction(mergeOutbox.outboxId, {
        push: { inspect: noWrite, push: noWrite },
        pullRequests: { createPullRequest: noWrite },
        pullRequestStates: makeStates(async (input) => {
          input.onUnavailableFact?.({
            provider: 'github',
            category: 'auth_denied',
            httpStatus: 403,
            remoteEffectUnknown: false,
          })
          return ok({
            repository: 'acme/widget',
            number: 88,
            state: 'unavailable',
            reason: 'query_unavailable',
            branchCapability: 'unknown',
            membership: { state: 'unknown' },
            mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
          })
        }),
        now: () => LATER,
      })
      expect(qAuth.ok && qAuth.value.status).toBe('UNCERTAIN')
      expect((await getActionOutbox(mergeOutbox.outboxId))?.result).toMatchObject({
        queue_observation: { state: 'unavailable', category: 'auth_denied' },
        operational_fact: {
          provider: 'github',
          category: 'auth_denied',
          httpStatus: 403,
          remoteEffectUnknown: false,
        },
      })

      // 从队列移出且未合并 -> FAILED 等待重新门禁评估
      const qNotQueued = await reconcileAction(mergeOutbox.outboxId, {
        push: { inspect: noWrite, push: noWrite },
        pullRequests: { createPullRequest: noWrite },
        pullRequestStates: makeStates(async () =>
          ok({
            ...queuedSnap,
            membership: { state: 'not_queued' },
            mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
          }),
        ),
        now: () => LATER,
      })
      expect(qNotQueued).toMatchObject({
        ok: true,
        value: { outboxId: mergeOutbox.outboxId, status: 'FAILED' },
      })
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('#592 Outbox 分仓回查各自回执、监督不再读取或结算', async () => {
    const cold = await seedAction()
    let healthy: Awaited<ReturnType<typeof seedAction>> | null = null
    try {
      const real = new GitCliPushGateway(null)
      const coldCreate = vi.fn<PullRequestGateway['createPullRequest']>(async () =>
        err(makeError('HARNESS_UNAVAILABLE', 'cold ack lost')),
      )
      const coldClaim = requireResult(
        await runActionGatewayOnce(deps(real, { createPullRequest: coldCreate }, NOW)),
      )
      expect(coldClaim).toMatchObject({ outboxId: cold.outboxId, status: 'UNCERTAIN' })

      healthy = await seedAction()
      const healthyRepoId = healthy.repoId
      const remotePr = new FakePullRequests()
      const healthyCreate = vi.fn<PullRequestGateway['createPullRequest']>(async (input) => {
        await remotePr.createPullRequest(input)
        return err(makeError('HARNESS_UNAVAILABLE', 'healthy ack lost'))
      })
      const healthyClaim = requireResult(
        await runActionGatewayOnce(deps(real, { createPullRequest: healthyCreate }, LATER)),
      )
      expect(healthyClaim).toMatchObject({ outboxId: healthy.outboxId, status: 'UNCERTAIN' })

      const report = await reconcileUncertainActionsDetailed({
        push: { inspect: (i) => real.inspect(i), push: () => Promise.reject(new Error('no push')) },
        pullRequests: {
          createPullRequest: () => Promise.reject(new Error('no create')),
          findExistingPullRequest: async (input) => {
            if (input.repoId === cold.repoId || input.repoId !== healthyRepoId) {
              return err(makeError('HARNESS_UNAVAILABLE', 'cold read down'))
            }
            const pr = remotePr.byBranch.get(input.headBranch)
            return ok(pr === undefined ? null : { ...pr, created: false })
          },
        },
        now: () => '2026-11-11T00:02:00.000Z',
      })
      expect(report).toMatchObject({
        ok: true,
        value: {
          metrics: {
            attempted: 2,
            settled: 1,
            blocked: 1,
            nextObservationAt: {
              [cold.outboxId]: '2026-11-11T00:03:00.000Z',
            },
          },
        },
      })
      const findExistingPullRequest = vi.fn<
        NonNullable<PullRequestGateway['findExistingPullRequest']>
      >(async () => err(makeError('HARNESS_UNAVAILABLE', 'still cold')))
      const now = () => '2026-11-11T00:03:00.000Z'
      const actionDeps: ManagedActionGatewayDeps = {
        push: real,
        pullRequests: {
          createPullRequest: () => Promise.reject(new Error('no create')),
          findExistingPullRequest,
        },
        now,
      }
      expect(await tickTianwenSupervisor({ now, actionDeps }, { taskId: cold.taskId })).toEqual(
        ok(null),
      )
      expect(findExistingPullRequest).not.toHaveBeenCalled()
      const retried = await reconcileUncertainActionsDetailed(actionDeps)
      expect(retried).toMatchObject({
        ok: true,
        value: { results: [{ taskId: cold.taskId, outboxId: cold.outboxId, status: 'UNCERTAIN' }] },
      })
      expect(findExistingPullRequest).toHaveBeenCalledTimes(1)
    } finally {
      await rm(dirname(cold.root), { recursive: true, force: true })
      if (healthy !== null) {
        await rm(dirname(healthy.root), { recursive: true, force: true })
      }
    }
  })

  it.each(['clean_then_resumed', 'revoked_stays_paused'] as const)(
    '#592 技术前置阻断在现场修复且授权有效时恢复，撤权保持 PAUSED（%s）',
    async (arm) => {
      const seed = await seedAction()
      try {
        const claim = await claimActionOutbox(NOW)
        if (claim === null) throw new Error('missing claim')
        const blocked = await blockAction(
          claim,
          'worktree 不干净，暂无法推送',
          NOW,
          'technical_precondition',
        )
        expect(blocked.ok && blocked.value.status).toBe('BLOCKED')
        expect(blocked.ok && blocked.value.result).toMatchObject({
          block_attribution: 'technical_precondition',
        })
        const dirtyFile = join(seed.root, 'temp-dirty.txt')
        await writeFile(dirtyFile, 'dirty WIP\n')

        // 未清理前，监督器保持 PAUSED 且不重排
        const whileDirty = await tickTianwenSupervisor(
          { now: () => LATER },
          { taskId: seed.taskId },
        )
        expect(whileDirty).toEqual(ok(null))
        expect((await getActionOutbox(seed.outboxId))?.status).toBe('BLOCKED')

        await rm(dirtyFile, { force: true })
        if (arm === 'revoked_stays_paused') {
          const rev = await revokeDelegationPolicy(seed.policyId, 'owner-test', 'revoke', LATER)
          if (!rev.ok) throw rev.error
        }

        const res = await tickTianwenSupervisor({ now: () => LATER }, { taskId: seed.taskId })
        if (arm === 'clean_then_resumed') {
          expect(res).toMatchObject({
            ok: true,
            value: {
              taskId: seed.taskId,
              action: 'recheck_gateway_technical_block',
              status: 'WAITING_GATEWAY',
            },
          })
          expect((await getActionOutbox(seed.outboxId))?.status).toBe('PENDING')
        } else {
          expect(res).toEqual(ok(null))
          expect((await getActionOutbox(seed.outboxId))?.status).toBe('BLOCKED')
          expect(await getManagedTicket(seed.taskId)).toMatchObject({
            ok: true,
            value: { status: 'PAUSED' },
          })
        }
      } finally {
        await rm(dirname(seed.root), { recursive: true, force: true })
      }
    },
  )

  it('#592 VALID permit 下委托策略过期时 UNCERTAIN 对账拒绝重排并转 FAILED', async () => {
    const expiredAt = LATER
    const seed = await seedAction({ policyDeadline: expiredAt })
    try {
      const claim = await claimActionOutbox(NOW)
      if (claim === null) throw new Error('missing claim')
      const pols = await listDelegationPolicies(seed.repoId)
      const auth = authorizeAction(actionRequestFor(seed), pols)
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claim, auth, NOW)
      const exec = await markActionExecuting(claim, permit, NOW, 'push_and_pr')
      if (!exec.ok) throw exec.error
      const unc = await settleActionFailure(claim, permit, 'UNCERTAIN', 'ack lost', NOW)
      if (!unc.ok) throw unc.error

      const real = new GitCliPushGateway(null)
      const afterPolicyExpiry = '2026-11-11T00:02:00.000Z'
      const rec = await reconcileAction(
        seed.outboxId,
        deps(
          real,
          {
            createPullRequest: () => Promise.reject(new Error('unused')),
            findExistingPullRequest: async () => ok(null),
          },
          afterPolicyExpiry,
        ),
      )
      expect(rec).toMatchObject({ ok: true, value: { outboxId: seed.outboxId, status: 'FAILED' } })
      const ob = await getActionOutbox(seed.outboxId)
      expect(ob?.status).toBe('FAILED')
      expect(ob?.permit_id).toBe(permit.id)
      expect(ob?.last_error).toContain('当前无有效委托授权')
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it.each([
    'push_rearm_authorized',
    'push_revoked_stays_paused',
    'merge_open_rearm',
    'merge_already_merged',
  ] as const)('#592 gateway_same_head_fallback 按合法状态机重武装或核销（%s）', async (mode) => {
    const seed = await seedAction({
      completionTarget: mode.startsWith('merge_') ? 'merged' : 'pr_ready',
    })
    try {
      const real = new GitCliPushGateway(null)
      const remotePr = new FakePullRequests()
      const mergePr = vi.fn(
        async (): Promise<Result<never>> => err(makeError('NOT_FOUND', 'unused')),
      )

      if (mode === 'push_rearm_authorized' || mode === 'push_revoked_stays_paused') {
        const pushClaim = await claimActionOutbox(NOW)
        if (pushClaim === null) throw new Error('missing push claim')
        const pols = await listDelegationPolicies(seed.repoId)
        const auth = authorizeAction(actionRequestFor(seed), pols)
        if (!auth.ok) throw new Error(auth.reason)
        const permit = await issuePermit(pushClaim, auth, NOW)
        const exec = await markActionExecuting(pushClaim, permit, NOW, 'push_and_pr')
        if (!exec.ok) throw exec.error
        const failed = await settleActionFailure(
          pushClaim,
          permit,
          'FAILED',
          'gateway push conflict',
          NOW,
        )
        if (!failed.ok) throw failed.error
        await remotePr.createPullRequest({
          headBranch: 'ai/ticket-gateway',
          baseBranch: 'main',
        } as never)
        await asOwner((c) =>
          c.query(
            `UPDATE managed_ticket_task
               SET status='PAUSED',
                   last_error='ACTION_FAILED: same head fallback',
                   handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
               WHERE id=$1`,
            [
              seed.taskId,
              JSON.stringify({
                gateway_same_head_fallback: {
                  outbox_id: seed.outboxId,
                  intent_id: failed.value.action_intent_id,
                  head_sha: seed.head,
                  recorded_at: NOW,
                },
              }),
            ],
          ),
        )
        if (mode === 'push_revoked_stays_paused') {
          const rev = await revokeDelegationPolicy(seed.policyId, 'owner-test', 'revoked', LATER)
          if (!rev.ok) throw rev.error
        }

        const pushSpy = vi.fn(real.push.bind(real))
        const supRes = await tickTianwenSupervisor(
          {
            now: () => LATER,
            actionDeps: {
              push: { inspect: real.inspect.bind(real), push: pushSpy },
              pullRequests: {
                createPullRequest: remotePr.createPullRequest.bind(remotePr),
                findExistingPullRequest: async () =>
                  ok(remotePr.byBranch.get('ai/ticket-gateway') ?? null),
              },
            },
          },
          { taskId: seed.taskId },
        )
        if (mode === 'push_revoked_stays_paused') {
          expect(supRes).toEqual(ok(null))
          expect((await getActionOutbox(seed.outboxId))?.status).toBe('FAILED')
          expect((await getManagedTicket(seed.taskId)).ok).toBe(true)
          return
        }

        expect(supRes).toMatchObject({
          ok: true,
          value: {
            taskId: seed.taskId,
            action: 'rearm_same_head_gateway',
            status: 'WAITING_GATEWAY',
          },
        })
        expect(pushSpy).not.toHaveBeenCalled()
        expect((await getActionOutbox(seed.outboxId))?.status).toBe('PENDING')

        const executed = requireResult(
          await runActionGatewayOnce(
            deps(
              real,
              {
                createPullRequest: remotePr.createPullRequest.bind(remotePr),
                findExistingPullRequest: async () => {
                  const existing = remotePr.byBranch.get('ai/ticket-gateway')
                  return ok(existing === undefined ? null : { ...existing, created: false })
                },
              },
              LATER,
            ),
          ),
        )
        expect(executed).toMatchObject({ outboxId: seed.outboxId, status: 'SUCCEEDED' })
        expect(await getManagedTicket(seed.taskId)).toMatchObject({
          ok: true,
          value: { status: 'PR_OPENED' },
        })
        return
      }

      // merge_pr arms: complete initial push_and_pr & checks -> PR_READY, then enqueue merge_pr -> FAILED + PAUSED
      const pushExec = requireResult(await runActionGatewayOnce(deps(real, remotePr, NOW)))
      expect(pushExec.status).toBe('SUCCEEDED')
      const tRow = (
        await asOwner((c) =>
          c.query<{ package_digest: string; baseline_commit: string }>(
            'SELECT package_digest, baseline_commit FROM managed_ticket_task WHERE id=$1',
            [seed.taskId],
          ),
        )
      ).rows[0]
      if (!tRow) throw new Error('missing task')
      const realDiff = await diffDigest(seed.root, tRow.baseline_commit, seed.head)
      if (!realDiff.ok) throw new Error(realDiff.error.detail)
      const reviewResult = { review: { findings: [] } }
      const reviewEvidence = { git: { diff_digest: realDiff.value } }
      const reviewOutputDigest = sha256CanonicalJson(reviewResult)
      const reviewDigest = sha256CanonicalJson(reviewEvidence)
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_check_target
             SET status='CHECKING', updated_at=$2
             WHERE task_id=$1 AND head_sha=$3`,
          [seed.taskId, NOW, seed.head],
        )
        await c.query(
          `UPDATE managed_check_target
             SET status='READY', evidence_digest=$2, updated_at=$3
             WHERE task_id=$1 AND head_sha=$4`,
          [seed.taskId, 'e'.repeat(64), NOW, seed.head],
        )
        await c.query(
          `INSERT INTO managed_ticket_stage(
               id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
               input_digest,output_commit,output_digest,evidence_digest,result,evidence,started_at,ended_at
             ) VALUES($1,$2,'review',1,'SUCCEEDED',$3,$4,$5,$6,$5,$7,$8,$9::jsonb,$10::jsonb,$11,$11)`,
          [
            randomUUID(),
            seed.taskId,
            tRow.package_digest,
            tRow.baseline_commit,
            seed.head,
            realDiff.value,
            reviewOutputDigest,
            reviewDigest,
            JSON.stringify(reviewResult),
            JSON.stringify(reviewEvidence),
            NOW,
          ],
        )
        await c.query(
          `UPDATE managed_ticket_task
             SET status='PR_READY', current_stage='land',
                 handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb, updated_at=$3
             WHERE id=$1`,
          [
            seed.taskId,
            JSON.stringify({
              head_sha: seed.head,
              diff_digest: realDiff.value,
              pull_request: { number: 1, url: 'https://example.test/pull/1', created: false },
              check_gate: { evidence_digest: 'e'.repeat(64), head_sha: seed.head },
              review_gate: { evidence_digest: reviewDigest, head_sha: seed.head },
            }),
            NOW,
          ],
        )
      })
      const recordedMergePolicy = await recordDelegationPolicy({
        ...policyFor(seed.repoId),
        id: randomUUID(),
        policy_id: 'ticket-merge-fallback',
        rules: [
          {
            id: 'merge-pr',
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
            resource_selectors: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
            environments: ['production'],
            reversibility: 'partially_reversible',
            impact_limits: {
              environments: ['production'],
              reversibilities: ['partially_reversible'],
              max_affected_resources: 8,
            },
            budget_limits: {},
            required_evidence: [],
            required_checks: [],
            mode: 'delegated',
          },
        ],
      } as unknown as DelegationPolicyVersion)
      if (!recordedMergePolicy.ok) throw recordedMergePolicy.error

      const mergeOutbox = await asRole('keel_control', async (c) => {
        await c.query("UPDATE managed_ticket_task SET status='MERGING' WHERE id=$1", [seed.taskId])
        return enqueueActionIntent(c, {
          task_id: seed.taskId,
          project_id: seed.repoId,
          repo_id: seed.repoId,
          action: 'merge_pr',
          remote_url: seed.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: seed.head,
          diff_digest: realDiff.value,
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
          pr_title: 'merge fallback test',
          pr_body: 'body',
          pr_number: 1,
          merge_method: 'squash',
          delete_branch: false,
          review_evidence_digest: reviewDigest,
          check_evidence_digest: 'e'.repeat(64),
          created_at: NOW,
        })
      })
      const mergeClaim = await claimActionOutbox(NOW)
      if (mergeClaim === null || mergeClaim.outbox.id !== mergeOutbox.outboxId) {
        throw new Error('missing merge claim')
      }
      const pols = await listDelegationPolicies(seed.repoId)
      const mergeAuth = authorizeAction(
        {
          project_id: seed.repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
          attempts: 0,
          usage: { tokens: 0, cost_usd: 0 },
          available_evidence: ['diff', 'verify', 'review', 'checks'],
          now: NOW,
        },
        pols,
      )
      if (!mergeAuth.ok) throw new Error(mergeAuth.reason)
      const mergePermit = await issuePermit(
        mergeClaim,
        mergeAuth as Extract<ActionAuthorization, { ok: true }>,
        NOW,
      )
      const execMerge = await markActionExecuting(mergeClaim, mergePermit, NOW, 'legacy_direct')
      if (!execMerge.ok) throw execMerge.error
      const failedMerge = await settleActionFailure(
        mergeClaim,
        mergePermit,
        'FAILED',
        'merge fallback',
        NOW,
      )
      if (!failedMerge.ok) throw failedMerge.error
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
             SET status='PAUSED',
                 last_error='ACTION_FAILED: merge fallback',
                 handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
             WHERE id=$1`,
          [
            seed.taskId,
            JSON.stringify({
              gateway_same_head_fallback: {
                outbox_id: mergeOutbox.outboxId,
                intent_id: mergeOutbox.intentId,
                head_sha: seed.head,
                recorded_at: NOW,
              },
            }),
          ],
        ),
      )

      const prStates: PullRequestStateGateway = {
        getPullRequest: async () =>
          ok({
            number: 1,
            url: 'https://example.test/pull/1',
            state: mode === 'merge_already_merged' ? 'closed' : 'open',
            merged: mode === 'merge_already_merged',
            mergedAt: mode === 'merge_already_merged' ? NOW : null,
            mergeSha: mode === 'merge_already_merged' ? 'f'.repeat(40) : null,
            closedAt: mode === 'merge_already_merged' ? NOW : null,
            ...(mode === 'merge_already_merged' ? { mergeCommitSha: 'f'.repeat(40) } : {}),
            headSha: seed.head,
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          }),
      }

      const supMergeRes = await tickTianwenSupervisor(
        {
          now: () => LATER,
          pullRequestStates: prStates,
          actionDeps: {
            push: real,
            pullRequests: remotePr,
            pullRequestStates: prStates,
            pullRequestMerge: { mergePullRequest: mergePr },
          },
        },
        { taskId: seed.taskId },
      )

      if (mode === 'merge_already_merged') {
        expect(supMergeRes).toMatchObject({
          ok: true,
          value: {
            taskId: seed.taskId,
            action: 'settle_same_head_merged',
            status: 'MERGED',
          },
        })
        expect((await getActionOutbox(mergeOutbox.outboxId))?.status).toBe('SUCCEEDED')
        expect(mergePr).not.toHaveBeenCalled()
      } else {
        expect(supMergeRes).toMatchObject({
          ok: true,
          value: {
            taskId: seed.taskId,
            action: 'rearm_same_head_merge',
            status: 'MERGING',
          },
        })
        expect((await getActionOutbox(mergeOutbox.outboxId))?.status).toBe('PENDING')
        // The saved action keeps its original no-delete behavior, even if today's repo default is broader.
        const recorded = await asOwner((c) =>
          c.query(
            "SELECT handoff#>>'{merge_intent,delete_branch}' AS remove FROM managed_ticket_task WHERE id=$1",
            [seed.taskId],
          ),
        )
        expect(recorded.rows[0]?.remove).toBe('false')
      }
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏', async () => {
    const seed = await seedAction()
    try {
      const real = new GitCliPushGateway(null)
      const remotePr: PullRequestGateway = {
        findExistingPullRequest: async () => err(makeError('NOT_FOUND', 'no pr')),
        createPullRequest: async () =>
          ok({ number: 90, url: 'https://example.test/pull/90', created: true }),
      }
      const pushed = await runActionGatewayOnce({
        push: real,
        pullRequests: remotePr,
        now: () => NOW,
      })
      expect(pushed.ok && pushed.value?.status).toBe('SUCCEEDED')
      const seedDiff = (
        await asOwner((c) =>
          c.query<{ diff_digest: string }>(
            'SELECT diff_digest FROM managed_action_intent WHERE task_id=$1 LIMIT 1',
            [seed.taskId],
          ),
        )
      ).rows[0]?.diff_digest
      if (seedDiff === undefined) throw new Error('missing seedDiff')

      const taskMeta = (
        await asOwner((c) =>
          c.query<{ package_digest: string; baseline_commit: string }>(
            'SELECT package_digest, baseline_commit FROM managed_ticket_task WHERE id=$1',
            [seed.taskId],
          ),
        )
      ).rows[0]
      if (taskMeta === undefined) throw new Error('missing taskMeta')
      const verifyResult = { checks: [{ name: 'test', passed: true, exit_code: 0 }] }
      const verifyEvidence = { harness: 'codex', git: { diff_digest: seedDiff } }
      const reviewResult = {
        review: { reviewed_commit: seed.head, diff_digest: seedDiff, findings: [] },
      }
      const reviewEvidence = { harness: 'claude-code', git: { diff_digest: seedDiff } }
      const reviewEvDigest = sha256CanonicalJson(reviewEvidence)
      await asOwner(async (c) => {
        for (const row of [
          {
            stage: 'verify',
            res: verifyResult,
            ev: verifyEvidence,
            evDigest: sha256CanonicalJson(verifyEvidence),
          },
          {
            stage: 'review',
            res: reviewResult,
            ev: reviewEvidence,
            evDigest: reviewEvDigest,
          },
        ]) {
          await c.query(
            `INSERT INTO managed_ticket_stage(
               id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
               input_digest,output_digest,evidence_digest,result,evidence,usage,started_at,ended_at
             ) VALUES($1,$2,$3,1,'SUCCEEDED',$4,$5,$6,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$13)`,
            [
              randomUUID(),
              seed.taskId,
              row.stage,
              taskMeta.package_digest,
              taskMeta.baseline_commit,
              seed.head,
              sha256CanonicalJson({ taskId: seed.taskId, stage: row.stage }),
              sha256CanonicalJson(row.res),
              row.evDigest,
              JSON.stringify(row.res),
              JSON.stringify(row.ev),
              JSON.stringify({
                tokens_in: 10,
                tokens_out: 5,
                cost_usd: 0.001,
                cost_basis: 'billed',
              }),
              NOW,
            ],
          )
        }
        await c.query(
          `UPDATE managed_check_target
           SET status='CHECKING', updated_at=$2
           WHERE task_id=$1 AND status='PENDING'`,
          [seed.taskId, NOW],
        )
        await c.query(
          `UPDATE managed_check_target
           SET status='READY', evidence_digest=$2, updated_at=$3
           WHERE task_id=$1 AND status='CHECKING'`,
          [seed.taskId, 'e'.repeat(64), NOW],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='PR_READY', updated_at=$2 WHERE id=$1`,
          [seed.taskId, NOW],
        )
      })

      await asRole('keel_control', (c) =>
        enqueueMergeActionIntent(c, {
          task_id: seed.taskId,
          project_id: seed.repoId,
          repo_id: seed.repoId,
          remote_url: seed.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: seed.head,
          diff_digest: seedDiff,
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'base:main'],
          pr_title: 'Merge PR #90: native queue lifecycle',
          pr_body: 'body',
          pr_number: 90,
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: reviewEvDigest,
          check_evidence_digest: 'e'.repeat(64),
          created_at: NOW,
        }),
      )
      const mergePolicyId = randomUUID()
      const recordedMergePolicy = await recordDelegationPolicy({
        ...policyFor(seed.repoId),
        id: mergePolicyId,
        policy_id: 'ticket-merge-90',
        rules: [
          {
            id: 'allow-merge-90',
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
            resource_selectors: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
            environments: ['production'],
            reversibility: 'partially_reversible',
            impact_limits: {
              environments: ['production'],
              reversibilities: ['partially_reversible'],
              max_affected_resources: 8,
            },
            budget_limits: {},
            required_evidence: [],
            required_checks: [],
            mode: 'delegated',
          },
        ],
      } as unknown as DelegationPolicyVersion)
      if (!recordedMergePolicy.ok) throw recordedMergePolicy.error

      // 1. REST merge 返回必须走 merge queue 且网关具备 enqueuePullRequestMergeQueue -> 自适应切换为 PR_READY + native_merge_queue
      const mergePr = vi.fn<PullRequestMergeGateway['mergePullRequest']>(async () =>
        err(makeError('SCHEMA_VIOLATION', 'Changes must be made through the merge queue')),
      )
      const enqueueMq = vi.fn<NonNullable<PullRequestMergeGateway['enqueuePullRequestMergeQueue']>>(
        async () =>
          ok({
            state: 'enqueued',
            entryId: 'MQE_90',
            entryState: 'AWAITING_CHECKS',
            position: 1,
            headSha: seed.head,
            baseBranch: 'main',
          }),
      )
      const dequeueMq = vi.fn<NonNullable<PullRequestMergeGateway['dequeuePullRequestMergeQueue']>>(
        async () => ok({ state: 'dequeued', entryId: 'MQE_90' }),
      )
      const deleteBranch = vi.fn<NonNullable<PullRequestMergeGateway['deleteBranch']>>(async () =>
        ok(true),
      )

      let mqState: PullRequestMergeQueueSnapshot = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'disabled',
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      let prMerged = false
      let prState: 'open' | 'closed' = 'open'
      let prMergeableState: string | null = 'clean'
      const prStates: PullRequestStateGateway = {
        getPullRequest: async () =>
          ok({
            number: 90,
            url: 'https://example.test/pull/90',
            state: prMerged || prState === 'closed' ? 'closed' : 'open',
            merged: prMerged,
            mergedAt: prMerged ? LATER : null,
            mergeSha: prMerged ? '9'.repeat(40) : null,
            closedAt: prMerged ? LATER : null,
            headSha: seed.head,
            baseBranch: 'main',
            baseSha: taskMeta.baseline_commit,
            mergeable: true,
            mergeableState: prMergeableState,
          }),
        readPullRequestMergeQueue: async () => ok(mqState),
      }
      const mergeGw: PullRequestMergeGateway = {
        mergePullRequest: mergePr,
        enqueuePullRequestMergeQueue: enqueueMq,
        dequeuePullRequestMergeQueue: dequeueMq,
        deleteBranch,
      }

      const adapted = await runActionGatewayOnce({
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => NOW,
      })
      expect(adapted).toMatchObject({ ok: true, value: { status: 'FAILED' } })
      expect(mergePr).toHaveBeenCalledTimes(1)
      expect((await getManagedActionTask(seed.taskId))?.status).toBe('PR_READY')

      // 2. 用切换后的 integration_assurance=native_merge_queue 重新入队，即便 mergeableState=behind 也不重写分支，直接走 GraphQL 入队并驻留 UNCERTAIN
      prMergeableState = 'behind'
      const mergeOutbox2 = await asRole('keel_control', (c) =>
        enqueueMergeActionIntent(c, {
          task_id: seed.taskId,
          project_id: seed.repoId,
          repo_id: seed.repoId,
          remote_url: seed.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: seed.head,
          diff_digest: seedDiff,
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'base:main'],
          pr_title: 'Merge PR #90: native queue retry',
          pr_body: 'body',
          pr_number: 90,
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: reviewEvDigest,
          check_evidence_digest: 'e'.repeat(64),
          created_at: LATER,
        }),
      )
      const enqueued = await runActionGatewayOnce({
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(enqueued.ok && enqueued.value?.status).toBe('UNCERTAIN')
      expect(enqueueMq).toHaveBeenCalledTimes(1)
      expect(mergePr).toHaveBeenCalledTimes(1)

      // 3. 在队观察到 merge_group 检查与无过错移出 -> 不重写代码回到 PR_READY
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: 'b'.repeat(40),
          baseCommitOid: 'a'.repeat(40),
          rollupState: 'SUCCESS',
          checks: [
            { kind: 'check_run', name: 'ci/group', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
          checksTruncated: false,
        },
      }
      const inQueueObs = await reconcileAction(mergeOutbox2.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(inQueueObs.ok && inQueueObs.value.status).toBe('UNCERTAIN')

      mqState = {
        ...mqState,
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      const innocentEvict = await reconcileAction(mergeOutbox2.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(innocentEvict.ok && innocentEvict.value.status).toBe('FAILED')
      const afterInnocent = await getManagedActionTask(seed.taskId)
      expect(afterInnocent?.status).toBe('PR_READY')
      expect(afterInnocent?.rework_count).toBe(0)

      // 4. 缺失 merge_group 触发器（rollup EXPECTED 且 0 checks）移出 -> PR_CHECKS_FAILED + CHECK_NOT_TRIGGERED
      const mergeOutbox3 = await asRole('keel_control', (c) =>
        enqueueMergeActionIntent(c, {
          task_id: seed.taskId,
          project_id: seed.repoId,
          repo_id: seed.repoId,
          remote_url: seed.remote,
          base_branch: 'main',
          head_branch: 'ai/ticket-gateway',
          head_sha: seed.head,
          diff_digest: seedDiff,
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [seed.remote, 'base:main'],
          pr_title: 'Merge PR #90: missing trigger',
          pr_body: 'body',
          pr_number: 90,
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: reviewEvDigest,
          check_evidence_digest: 'e'.repeat(64),
          created_at: LATER,
        }),
      )
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      await runActionGatewayOnce({
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: 'c'.repeat(40),
          baseCommitOid: 'a'.repeat(40),
          rollupState: 'EXPECTED',
          checks: [],
          checksTruncated: false,
        },
      }
      await reconcileAction(mergeOutbox3.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      mqState = {
        ...mqState,
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      // 按 #686-9 契约：仅当本地 .github/workflows/*.{yml,yaml} 存在且均未配置 merge_group: 时才诊断 CHECK_NOT_TRIGGERED
      await mkdir(join(seed.root, '.github', 'workflows'), { recursive: true })
      await writeFile(
        join(seed.root, '.github', 'workflows', 'ci.yml'),
        'on:\n  pull_request:\n',
        'utf8',
      )
      const missingTriggerEvict = await reconcileAction(mergeOutbox3.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      await rm(join(seed.root, '.github'), { recursive: true, force: true })
      expect(missingTriggerEvict.ok && missingTriggerEvict.value.status).toBe('FAILED')
      const afterMissingTrigger = await getManagedActionTask(seed.taskId)
      expect(afterMissingTrigger?.status).toBe('PR_CHECKS_FAILED')
      expect(afterMissingTrigger?.last_error).toContain('CHECK_NOT_TRIGGERED:')
      await asOwner(async (c) => {
        const ctRow = (
          await c.query<{ failure_kind: string | null; permit_status: string }>(
            `SELECT ct.failure_kind, p.status AS permit_status
             FROM managed_check_target ct
             JOIN managed_execution_permit p ON p.id = ct.permit_id
             WHERE ct.action_intent_id = $1`,
            [mergeOutbox3.intentId],
          )
        ).rows[0]
        expect(ctRow).toEqual({ failure_kind: 'CHECK_NOT_TRIGGERED', permit_status: 'CONSUMED' })
      })

      const enqueueAndEnterMq = async (title: string) => {
        await asOwner((c) =>
          c.query(`UPDATE managed_ticket_task SET status='PR_READY', updated_at=$2 WHERE id=$1`, [
            seed.taskId,
            LATER,
          ]),
        )
        const box = await asRole('keel_control', (c) =>
          enqueueMergeActionIntent(c, {
            task_id: seed.taskId,
            project_id: seed.repoId,
            repo_id: seed.repoId,
            remote_url: seed.remote,
            base_branch: 'main',
            head_branch: 'ai/ticket-gateway',
            head_sha: seed.head,
            diff_digest: seedDiff,
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [seed.remote, 'base:main'],
            pr_title: title,
            pr_body: 'body',
            pr_number: 90,
            merge_method: 'squash',
            delete_branch: true,
            review_evidence_digest: reviewEvDigest,
            check_evidence_digest: 'e'.repeat(64),
            created_at: LATER,
          }),
        )
        mqState = {
          repository: 'acme/widget',
          number: 90,
          state: 'observed',
          headSha: seed.head,
          baseBranch: 'main',
          branchCapability: 'enabled',
          membership: { state: 'not_queued' },
          mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
        }
        await runActionGatewayOnce({
          push: real,
          pullRequests: remotePr,
          pullRequestStates: prStates,
          pullRequestMerge: mergeGw,
          now: () => LATER,
        })
        return box
      }
      const addMergePolicy = async (policyKey: string) => {
        const polId = randomUUID()
        const rec = await recordDelegationPolicy({
          ...policyFor(seed.repoId),
          id: polId,
          policy_id: policyKey,
          rules: [
            {
              id: `allow-${policyKey}`,
              decision_kinds: ['approval'],
              actions: ['merge_pr'],
              resource_selectors: [seed.remote, 'branch:ai/ticket-gateway', 'base:main'],
              environments: ['production'],
              reversibility: 'partially_reversible',
              impact_limits: {
                environments: ['production'],
                reversibilities: ['partially_reversible'],
                max_affected_resources: 8,
              },
              budget_limits: {},
              required_evidence: [],
              required_checks: [],
              mode: 'delegated',
            },
          ],
        } as unknown as DelegationPolicyVersion)
        if (!rec.ok) throw rec.error
        return polId
      }

      // 4b. mergeGroup FAILURE 检查红灯移出 -> PR_CHECKS_FAILED + CHECK_FAILED + CHECK_RED + CONSUMED permit
      const mergeOutbox3b = await enqueueAndEnterMq('Merge PR #90: mergeGroup check failure')
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: 'c'.repeat(40),
          baseCommitOid: 'a'.repeat(40),
          rollupState: 'FAILURE',
          checks: [
            {
              name: 'ci/merge-group',
              kind: 'check_run',
              conclusion: 'FAILURE',
              status: 'COMPLETED',
            },
          ],
          checksTruncated: false,
        },
      }
      await reconcileAction(mergeOutbox3b.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      mqState = {
        ...mqState,
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      const redCheckEvict = await reconcileAction(mergeOutbox3b.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(redCheckEvict.ok && redCheckEvict.value.status).toBe('FAILED')
      const afterRedCheck = await getManagedActionTask(seed.taskId)
      expect(afterRedCheck?.status).toBe('PR_CHECKS_FAILED')
      expect(afterRedCheck?.last_error).toContain('CHECK_FAILED:')
      expect(afterRedCheck?.handoff).toMatchObject({
        check_gate: {
          merge_queue_evicted: true,
          trigger_missing: false,
          failed_checks: [{ name: 'ci/merge-group', conclusion: 'FAILURE' }],
        },
      })
      await asOwner(async (c) => {
        const ctRow = (
          await c.query<{ failure_kind: string | null; permit_status: string }>(
            `SELECT ct.failure_kind, p.status AS permit_status
             FROM managed_check_target ct
             JOIN managed_execution_permit p ON p.id = ct.permit_id
             WHERE ct.action_intent_id = $1`,
            [mergeOutbox3b.intentId],
          )
        ).rows[0]
        expect(ctRow).toEqual({ failure_kind: 'CHECK_RED', permit_status: 'CONSUMED' })
      })

      // 4c. 原生队列在途期间远端 PR 被未合并关闭（state=closed, merged=false）-> 不滞留 UNCERTAIN，结算 FAILED 且任务确定性收敛为终态 CANCELLED
      await rollbackControlProbe(async () => {
        const mergeOutbox3c = await enqueueAndEnterMq('Merge PR #90: closed unmerged while queued')
        prState = 'closed'
        const closedUnmerged = await reconcileAction(mergeOutbox3c.outboxId, {
          push: real,
          pullRequests: remotePr,
          pullRequestStates: prStates,
          pullRequestMerge: mergeGw,
          now: () => LATER,
        })
        expect(closedUnmerged.ok && closedUnmerged.value.status).toBe('FAILED')
        const afterClosedUnmerged = await getManagedActionTask(seed.taskId)
        expect(afterClosedUnmerged?.status).toBe('CANCELLED')
        expect(afterClosedUnmerged?.last_error).toContain('PR_CLOSED_UNMERGED:')
      })
      prState = 'open'

      // 5. 撤权后仍在队但退队确认成功（deq.ok === true）-> outbox FAILED + 记录 dequeued，且 MERGING 必须安全转入 PAUSED
      const mergeOutbox4 = await enqueueAndEnterMq('Merge PR #90: confirmed dequeue on revocation')
      const revokedMergePol = await revokeDelegationPolicy(
        mergePolicyId,
        'owner-test',
        'revoke before confirmed dequeue',
        LATER,
      )
      if (!revokedMergePol.ok) throw revokedMergePol.error
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      dequeueMq.mockResolvedValueOnce(
        ok({ state: 'dequeued', entryId: 'MQE_90_DEQ', headSha: seed.head }),
      )
      const confirmedDeq = await reconcileAction(mergeOutbox4.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(confirmedDeq.ok && confirmedDeq.value.status).toBe('FAILED')
      expect((await getActionOutbox(mergeOutbox4.outboxId))?.result).toMatchObject({
        dequeue_observation: { outcome: 'dequeued', entry_id: 'MQE_90_DEQ' },
      })
      const afterConfirmedDeq = await getManagedActionTask(seed.taskId)
      expect(afterConfirmedDeq?.status).toBe('PAUSED')
      expect(afterConfirmedDeq?.last_error).toContain('ACTION_UNCERTAIN:')

      // 6. 撤权后远端已 not_queued 移出 -> handleNativeMergeQueueEviction 命中受控/撤权守卫，不自动回 PR_READY，MERGING 转 PAUSED
      const mergePolicyId2 = await addMergePolicy('ticket-merge-90-v2')
      const mergeOutbox5 = await enqueueAndEnterMq('Merge PR #90: evicted after revocation')
      const revokedPol2 = await revokeDelegationPolicy(
        mergePolicyId2,
        'owner-test',
        'revoke before external eviction',
        LATER,
      )
      if (!revokedPol2.ok) throw revokedPol2.error
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'not_queued' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      const revokedEviction = await reconcileAction(mergeOutbox5.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(revokedEviction.ok && revokedEviction.value.status).toBe('FAILED')
      const afterRevokedEviction = await getManagedActionTask(seed.taskId)
      expect(afterRevokedEviction?.status).toBe('PAUSED')
      expect(afterRevokedEviction?.last_error).toContain('ACTION_UNCERTAIN:')

      // 7. 撤权后仍在队但退队失败、随后远端迟到合并：先如实留痕 UNCERTAIN，迟到合入仅记 merge_gate + PAUSED，不标 MERGED、不删分支
      const mergePolicyId3 = await addMergePolicy('ticket-merge-90-v3')
      const mergeOutbox6 = await enqueueAndEnterMq('Merge PR #90: revoked late merge')
      const revokedPol3 = await revokeDelegationPolicy(
        mergePolicyId3,
        'owner-test',
        'revoke merge policy while queued',
        LATER,
      )
      if (!revokedPol3.ok) throw revokedPol3.error
      mqState = {
        repository: 'acme/widget',
        number: 90,
        state: 'observed',
        headSha: seed.head,
        baseBranch: 'main',
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'LOCKED' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      }
      dequeueMq.mockResolvedValueOnce(err(makeError('CONFLICT', 'already locked in merge group')))
      const lockedDeq = await reconcileAction(mergeOutbox6.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(lockedDeq.ok && lockedDeq.value.status).toBe('UNCERTAIN')
      expect((await getActionOutbox(mergeOutbox6.outboxId))?.result).toMatchObject({
        dequeue_observation: { outcome: 'remote_async_cancel_uncertain' },
      })

      prMerged = true
      const lateMerged = await reconcileAction(mergeOutbox6.outboxId, {
        push: real,
        pullRequests: remotePr,
        pullRequestStates: prStates,
        pullRequestMerge: mergeGw,
        now: () => LATER,
      })
      expect(lateMerged.ok && lateMerged.value.status).toBe('SUCCEEDED')
      const finalTask = await getManagedActionTask(seed.taskId)
      expect(finalTask?.status).toBe('PAUSED')
      expect(finalTask?.last_error).toContain('LATE_REMOTE_MERGE_AFTER_REVOCATION:')
      expect(finalTask?.handoff).toMatchObject({
        external_action_completed: true,
        late_merge_after_revocation: true,
        merge_gate: { pr_number: 90, branch_deleted: false },
      })
      expect(deleteBranch).not.toHaveBeenCalled()
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  }, 30_000)

  it('崩溃遗留的过期 EXECUTING 在首轮 reconcileUncertainActionsDetailed 即刻过期并回查远端，零重复副作用', async () => {
    const seed = await seedAction()
    const real = new GitCliPushGateway(null)
    const forbiddenPush = vi.fn(async (): Promise<never> => {
      throw new Error('崩溃恢复回查不得重复推送')
    })
    const forbiddenCreate = vi.fn(async (): Promise<never> => {
      throw new Error('崩溃恢复回查不得重复创建 PR')
    })
    try {
      const claimed = await claimActionOutbox(NOW)
      if (claimed === null) throw new Error('expected outbox claim')
      const policies = await listDelegationPolicies(claimed.intent.project_id)
      const auth = authorizeAction(
        {
          project_id: claimed.intent.project_id,
          action: claimed.intent.action,
          environment: claimed.intent.environment,
          reversibility: claimed.intent.reversibility,
          affected_resources: claimed.intent.affected_resources,
          attempts: claimed.outbox.attempts,
          now: NOW,
        },
        policies,
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claimed, auth, NOW)
      // 模拟网关在发出远端请求后进程崩溃，EXECUTING 租约于 00:01:00Z 过期
      const executing = await markActionExecuting(claimed, permit, NOW, 'push_and_pr')
      if (!executing.ok) throw executing.error
      await asRole('keel_control', (c) =>
        c.query(
          "UPDATE managed_action_outbox SET lease_until='2026-11-11T00:01:00.000Z' WHERE id=$1",
          [seed.outboxId],
        ),
      )

      const remotePr = { number: 45, url: 'https://example.test/pull/45', created: false }
      const findExisting = vi.fn(async () => ok(remotePr))
      // 直接调用对账（不先调 runActionGatewayOnce），应同轮完成过期收口与远端核销
      const report = await reconcileUncertainActionsDetailed({
        push: { inspect: real.inspect.bind(real), push: forbiddenPush },
        pullRequests: { createPullRequest: forbiddenCreate, findExistingPullRequest: findExisting },
        now: () => '2026-11-11T00:01:05.000Z',
      })
      expect(report.ok).toBe(true)
      if (!report.ok) throw report.error
      expect(report.value.results).toMatchObject([
        { outboxId: seed.outboxId, status: 'SUCCEEDED', prNumber: 45 },
      ])
      expect(report.value.metrics.settled).toBe(1)
      expect(findExisting).toHaveBeenCalledTimes(1)
      expect(forbiddenPush).not.toHaveBeenCalled()
      expect(forbiddenCreate).not.toHaveBeenCalled()
      expect(await getActionOutbox(seed.outboxId)).toMatchObject({
        status: 'SUCCEEDED',
        remote_id: '45',
      })
      expect(await getExecutionPermit(permit.id)).toMatchObject({ status: 'CONSUMED' })
      expect(await getManagedTicket(seed.taskId)).toMatchObject({
        ok: true,
        value: { status: 'PR_OPENED' },
      })
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('安全门禁：EXPIRED 许可无法发起新执行，未落账 SUCCEEDED 时触发器仍拒绝 EXPIRED->CONSUMED，REVOKED 永远不可逆', async () => {
    const seed = await seedAction()
    try {
      const claimed = await claimActionOutbox(NOW)
      if (claimed === null) throw new Error('expected outbox claim')
      const policies = await listDelegationPolicies(claimed.intent.project_id)
      const auth = authorizeAction(
        {
          project_id: claimed.intent.project_id,
          action: claimed.intent.action,
          environment: claimed.intent.environment,
          reversibility: claimed.intent.reversibility,
          affected_resources: claimed.intent.affected_resources,
          attempts: claimed.outbox.attempts,
          now: NOW,
        },
        policies,
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claimed, auth, NOW)
      const executing = await markActionExecuting(claimed, permit, NOW, 'push_and_pr')
      if (!executing.ok) throw executing.error
      await asRole('keel_control', (c) =>
        c.query(
          "UPDATE managed_action_outbox SET lease_until='2026-11-11T00:01:00.000Z' WHERE id=$1",
          [seed.outboxId],
        ),
      )

      // 租约过期将 outbox 置为 UNCERTAIN、permit 置为 EXPIRED
      expect(await expireExecutingActions('2026-11-11T00:01:05.000Z')).toBe(1)
      expect(await getExecutionPermit(permit.id)).toMatchObject({ status: 'EXPIRED' })

      // 1) EXPIRED 许可即使尚在原 expires_at 之前，也绝对不可再通过 managed_execution_permit_available()
      expect(await executionPermitAvailable(permit.id, '2026-11-11T00:01:05.000Z')).toBe(false)

      // 2) outbox 仍处于 UNCERTAIN（尚未核销 SUCCEEDED）时，DB 触发器必须拒绝 EXPIRED -> CONSUMED 与 EXPIRED -> VALID
      await expect(
        asRole('keel_control', (c) =>
          c.query("UPDATE managed_execution_permit SET status='CONSUMED' WHERE id=$1", [permit.id]),
        ),
      ).rejects.toThrow(/illegal execution permit transition EXPIRED -> CONSUMED/)
      await expect(
        asRole('keel_control', (c) =>
          c.query("UPDATE managed_execution_permit SET status='VALID' WHERE id=$1", [permit.id]),
        ),
      ).rejects.toThrow(/illegal execution permit transition EXPIRED -> VALID/)

      // 3) 独立验证 REVOKED 许可永远不可逆，哪怕强行尝试转为 CONSUMED 也由触发器拒绝
      const revokedSeed = await seedAction()
      try {
        const revokedClaim = await claimActionOutbox(LATER)
        if (revokedClaim === null) throw new Error('expected second outbox claim')
        const revokedPolicies = await listDelegationPolicies(revokedClaim.intent.project_id)
        const revokedAuth = authorizeAction(
          {
            project_id: revokedClaim.intent.project_id,
            action: revokedClaim.intent.action,
            environment: revokedClaim.intent.environment,
            reversibility: revokedClaim.intent.reversibility,
            affected_resources: revokedClaim.intent.affected_resources,
            attempts: revokedClaim.outbox.attempts,
            now: LATER,
          },
          revokedPolicies,
        )
        if (!revokedAuth.ok) throw new Error(revokedAuth.reason)
        const revokedPermit = await issuePermit(revokedClaim, revokedAuth, LATER)
        await asRole('keel_control', (c) =>
          c.query("UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1", [
            revokedPermit.id,
          ]),
        )
        await expect(
          asRole('keel_control', (c) =>
            c.query("UPDATE managed_execution_permit SET status='CONSUMED' WHERE id=$1", [
              revokedPermit.id,
            ]),
          ),
        ).rejects.toThrow(/illegal execution permit transition REVOKED -> CONSUMED/)
      } finally {
        await rm(dirname(revokedSeed.root), { recursive: true, force: true })
      }
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })

  it('批量 UNCERTAIN 对账隔离单条非安全 Result 故障并继续核销健康仓，不发生队头饿死', async () => {
    const older = await seedAction()
    const roots = [older.root]
    const real = new GitCliPushGateway(null)
    const forbiddenCreate = vi.fn(async (): Promise<never> => {
      throw new Error('只读对账不得重复创建 PR')
    })
    const initial = {
      push: new FlakyPush(real),
      pullRequests: { createPullRequest: forbiddenCreate },
    }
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

      // 制造 older 发生漂移且本地 worktree 已被破坏，导致 reconcileTicketHeadDrift 返回 WORKSPACE_ERROR（Result 错误）
      await rm(older.root, { recursive: true, force: true })
      const healthyPr = { number: 46, url: 'https://example.test/healthy/pull/46', created: false }
      const batchAt = '2026-11-11T00:02:00.000Z'
      const report = await reconcileUncertainActionsDetailed({
        push: {
          inspect: async (input) => {
            if (input.remoteUrl === older.remote) {
              return ok({ state: 'present' as const, headSha: 'e'.repeat(40) })
            }
            return real.inspect(input)
          },
          push: real.push.bind(real),
        },
        pullRequests: {
          createPullRequest: forbiddenCreate,
          findExistingPullRequest: async (input) => {
            if (input.repoId === older.repoId) {
              return err(makeError('CONFLICT', '远端分支已偏移'))
            }
            return ok(healthyPr)
          },
        },
        now: () => batchAt,
      })
      expect(report.ok).toBe(true)
      if (!report.ok) throw report.error
      // 健康仓动作照常在本轮核销成功，不被 older 的本地工作区故障队头阻塞
      expect(report.value.results).toMatchObject([
        { outboxId: healthy.outboxId, status: 'SUCCEEDED', prNumber: 46 },
      ])
      expect(report.value.failures).toMatchObject([
        {
          outboxId: older.outboxId,
          taskId: older.taskId,
          error: { kind: 'WORKSPACE_ERROR' },
        },
      ])
      expect(await getActionOutbox(healthy.outboxId)).toMatchObject({
        status: 'SUCCEEDED',
        remote_id: '46',
      })
      expect(forbiddenCreate).not.toHaveBeenCalled()
    } finally {
      for (const root of roots) await rm(dirname(root), { recursive: true, force: true })
    }
  })

  it('仓库级 git_remote_timeout_ms 透传至 push 网关并同步延长 EXECUTING 租约与执行许可有效期', async () => {
    const seed = await seedAction()
    try {
      await asOwner((c) =>
        c.query('UPDATE repo SET git_remote_timeout_ms=$1 WHERE id=$2', [20 * 60_000, seed.repoId]),
      )
      let observedPushTimeoutMs: number | undefined
      const real = new GitCliPushGateway(null)
      const res = await runActionGatewayOnce({
        push: {
          inspect: (input) => real.inspect(input),
          push: async (input) => {
            observedPushTimeoutMs = input.timeoutMs
            // 模拟慢速大仓 push 耗时 12 分钟：此时超过旧 5 分钟上限但仍在 20 分钟 + 60 秒租约期内，不得被误判过期
            const midPushAt = new Date(Date.parse(NOW) + 12 * 60_000).toISOString()
            expect(await expireExecutingActions(midPushAt)).toBe(0)
            return real.push(input)
          },
        },
        pullRequests: {
          createPullRequest: async () =>
            ok({ number: 88, url: 'https://example.test/pull/88', created: true }),
        },
        now: () => NOW,
      })
      expect(observedPushTimeoutMs).toBe(20 * 60_000)
      expect(res).toMatchObject({
        ok: true,
        value: { outboxId: seed.outboxId, status: 'SUCCEEDED', prNumber: 88 },
      })
    } finally {
      await rm(dirname(seed.root), { recursive: true, force: true })
    }
  })
})
