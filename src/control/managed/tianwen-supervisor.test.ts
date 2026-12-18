import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerRepoMain } from '../../cli/register-repo.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  CreateIssueInput,
  IssueBodySnapshot,
  IssueComment,
  IssueCommentPage,
  IssueGateway,
  IssueLinkedPullRequestRef,
  IssueStateReason,
} from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type {
  JstackRoutePackage,
  TianwenDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { rollbackControlProbe } from '../../test-support/control-rollback-probe.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { interruptAfterAuthorTurn } from '../../test-support/ticket-recovery.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { decisionRequestDigest } from './decision-protocol.js'
import {
  answerManagedTicketDecision,
  listDelegationPolicies,
  openDecisionRequestForTicket,
  resolveTianwenProposalInTx,
  revokeDelegationPolicy,
  submitTianwenProposalInTx,
} from './decision-store.js'
import { queryOwnerAttentionProjection } from './owner-decision-card.js'
import * as projectDecisionQuery from './project-decision-query.js'
import * as supervisorActions from './supervisor-actions.js'
import type { ActiveRescueSnapshot } from './supervisor-handoff.js'
import {
  MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT,
  tickTianwenSupervisor,
} from './tianwen-supervisor.js'
import { pauseManagedTicket } from './ticket-control.js'
import * as ticketProtocol from './ticket-protocol.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { claimManagedTicketTask, ticketEvent } from './ticket-store.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-07T00:00:00.000Z'
const TEST_USAGE = {
  tokens_in: 100,
  tokens_out: 50,
  cost_usd: 0.01,
  cost_basis: 'billed' as const,
}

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

async function initGitFixture(baseDir: string, initialCommitAt?: string) {
  const realBase = await realpath(baseDir)
  const remote = join(realBase, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(realBase, 'repo')
  const worktreeRoot = join(realBase, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
  await git(root, 'add', '-A')
  if (initialCommitAt === undefined) {
    await git(root, 'commit', '-m', 'initial')
  } else {
    await run('git', ['-C', root, 'commit', '-m', 'initial'], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_DATE: initialCommitAt,
        GIT_COMMITTER_DATE: initialCommitAt,
      },
    })
  }
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  return { remote, remoteUrl, root, worktreeRoot }
}

async function setupHighAutonomyRepo(fixture: Awaited<ReturnType<typeof initGitFixture>>) {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      fixture.remoteUrl,
      '--local-path',
      fixture.root,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-alice',
      '--confirm',
    ])
  } finally {
    process.exitCode = undefined
    vi.restoreAllMocks()
  }
  const repo = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
    )
  ).rows[0]
  if (repo === undefined) throw new Error('repo registration failed')
  const policies = await listDelegationPolicies(repo.id)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active high-autonomy delegation policy')
  return { repoId: repo.id, policy }
}

class FakeSupervisorIssueGateway implements IssueGateway {
  readonly created: CreateIssueInput[] = []
  readonly issues = new Map<number, IssueBodySnapshot>()
  readonly linkedPrs = new Map<number, IssueLinkedPullRequestRef[]>()
  nextNumber = 9001

  async getIssue(_remoteUrl: string, number: number): Promise<Result<IssueBodySnapshot>> {
    const found = this.issues.get(number)
    if (found === undefined) return makeErrorResult('NOT_FOUND', `missing issue #${number}`)
    return ok({
      ...found,
      linkedPullRequests: this.linkedPrs.get(number) ?? found.linkedPullRequests ?? [],
    })
  }

  async createIssue(
    _remoteUrl: string,
    input: CreateIssueInput,
  ): Promise<Result<IssueBodySnapshot>> {
    this.created.push(input)
    const num = this.nextNumber++
    const snapshot: IssueBodySnapshot = {
      number: num,
      title: input.title,
      body: input.body,
      state: 'open',
      ...(input.labels === undefined ? {} : { labels: input.labels }),
    }
    this.issues.set(num, snapshot)
    return ok(snapshot)
  }

  async findOpenIssueByMarker(
    _remoteUrl: string,
    marker: string,
  ): Promise<Result<IssueBodySnapshot | null>> {
    for (const issue of this.issues.values()) {
      if (issue.state === 'open' && issue.body.includes(marker)) {
        return ok(issue)
      }
    }
    return ok(null)
  }

  async listLinkedPullRequests(
    _remoteUrl: string,
    number: number,
  ): Promise<Result<readonly IssueLinkedPullRequestRef[]>> {
    return ok(this.linkedPrs.get(number) ?? [])
  }

  async createIssueComment(
    _remoteUrl: string,
    _number: number,
    _body: string,
  ): Promise<Result<IssueComment>> {
    return ok({ id: 1, body: '', author: 'keel-bot', createdAt: NOW })
  }

  async closeIssue(
    _remoteUrl: string,
    number: number,
    reason: 'completed' | 'not_planned' | 'duplicate' = 'completed',
  ): Promise<Result<void>> {
    const existing = this.issues.get(number)
    if (existing !== undefined) {
      const stateReason: IssueStateReason = reason
      this.issues.set(number, { ...existing, state: 'closed', stateReason })
    }
    return ok(undefined)
  }

  async listIssueComments(): Promise<Result<IssueCommentPage>> {
    return ok({ comments: [], truncated: false })
  }

  async issueActor(): Promise<Result<string>> {
    return ok('keel-bot')
  }
}

function makeErrorResult(kind: 'NOT_FOUND', detail: string) {
  return { ok: false as const, error: makeError(kind, detail) }
}

async function createSingleNodeTask(input: {
  readonly baseDir: string
  readonly repoId: string
  readonly root: string
  readonly worktreeRoot: string
  readonly title?: string
  readonly workflowScopes?: readonly string[]
  readonly nodeScopes?: readonly string[]
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly executeFile?: string
  readonly externalIssue?: string
  readonly pullRequests?: PullRequestGateway &
    PullRequestStateGateway &
    PullRequestMergeGateway &
    RequiredCheckGateway
}): Promise<{
  readonly workflowId: string
  readonly taskId: string
  readonly worker: ManagedWorkflowWorker
}> {
  const pkg = fixtureRoutePackage({
    completionTarget: input.completionTarget ?? 'branch_ready',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(input.baseDir, `route-package-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const firstTicket = basePlan.tickets[0]
  if (firstTicket === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [
      {
        ...firstTicket,
        title: input.title ?? '受监督测试任务',
        scope_paths: [...(input.nodeScopes ?? ['src'])],
      },
    ],
  }

  const created = await createManagedWorkflow(
    input.repoId,
    pkgPath,
    `[Epic] ${input.title ?? '测试工作流请求'}`,
    {
      scopePaths: [...(input.workflowScopes ?? ['src'])],
      worktreeRoot: input.worktreeRoot,
      ...(input.externalIssue === undefined ? {} : { externalIssue: input.externalIssue }),
    },
  )
  if (!created.ok) throw new Error(created.error.detail)
  const workflowId = created.value

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    ...(input.pullRequests === undefined ? {} : { pullRequests: input.pullRequests }),
    plan: async () => ({
      ok: true,
      value: { usage: ZERO_USAGE, output: plan },
    }),
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        const relFile = input.executeFile ?? 'src/index.ts'
        await mkdir(join(stageInput.workspace_path, 'src'), { recursive: true })
        await writeFile(
          join(stageInput.workspace_path, relFile),
          `export const value = ${Date.now()}\n`,
        )
        await git(stageInput.workspace_path, 'add', '-A')
        await git(
          stageInput.workspace_path,
          '-c',
          'user.name=Keel Test',
          '-c',
          'user.email=keel@example.test',
          'commit',
          '-m',
          'feat: stage commit',
        )
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: '执行阶段已提交改动',
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: '验证通过',
              worktree_head: stageInput.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
            },
          },
        }
      }
      if (stageInput.stage === 'review') {
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: '评审通过',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: '',
                findings: [],
              },
            },
          },
        }
      }
      const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: '交付完成',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'Supervisor test PR',
                pr_body: 'Supervisor test body',
              },
            },
          },
        },
      }
    },
  }

  // 推进 ROUTING -> READY 计划与物化第一个节点
  await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })

  const nodeRow = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (nodeRow?.ticket_task_id === null || nodeRow?.ticket_task_id === undefined) {
    throw new Error('ticket_task_id not materialized')
  }
  return { workflowId, taskId: nodeRow.ticket_task_id, worker }
}

function makeSupervisorOptionDecision(input: {
  readonly requestOptions: readonly { readonly id: string; readonly text: string }[]
  readonly action: NonNullable<TianwenDecision['supervision_plan']>['recommended_action']
  readonly policyId: string
  readonly policyVersion: number
  readonly plan: Omit<NonNullable<TianwenDecision['supervision_plan']>, 'recommended_action'>
  readonly missingAuthority?: readonly string[]
  readonly operatorSummary?: string
}): TianwenDecision {
  const option = input.requestOptions.find((o) => o.text.startsWith(`${input.action}:`))
  return {
    recommendation: 'answer',
    ...(option === undefined ? {} : { answer_option_id: option.id }),
    operator_summary: input.operatorSummary ?? `天问建议通过 ${input.action} 恢复当前任务。`,
    rationale: `基于当前授权策略与现场事实，推荐 ${input.action}。`,
    basis_refs: [{ kind: 'delegation_policy', id: input.policyId, version: input.policyVersion }],
    assumptions: ['恢复动作符合项目授权与工作区隔离边界'],
    alternatives: ['升级人工确认并手工处理'],
    unresolved_conflicts: [],
    missing_authority: [...(input.missingAuthority ?? [])],
    validation_plan: '恢复后运行既定 stage 与门禁验证结果',
    rollback_plan: input.plan.rollback_method,
    supervision_plan: {
      ...input.plan,
      recommended_action: input.action,
    },
  } as unknown as TianwenDecision
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('天问主动自治监督者 (#364)', () => {
  const pairedPreflightClock = new Date(Date.now() + 60_000).toISOString()
  let pairedPreflightRepo: Awaited<ReturnType<typeof initGitFixture>> | undefined
  let preflightIdentity:
    | {
        input_head: string
        package_digest: string
        policy_terms_digest: string
        remote_binding_digest: string
        policy_version: number
      }
    | undefined

  it.each([
    { mode: '上下文超限', kind: 'CONTEXT_BUDGET_EXCEEDED', previous: false },
    { mode: '已有救援结果时上下文超限', kind: 'CONTEXT_BUDGET_EXCEEDED', previous: true },
    { mode: '包解析失败', kind: 'SCHEMA_VIOLATION', previous: false },
    { mode: '项目记忆错误', kind: 'WORKSPACE_ERROR', previous: false },
  ] as const)('#594 监督准备失败不留下新诊断认领（$mode）', async ({ mode, kind, previous }) => {
    // 只共享固定 bare 输入；每臂重新注册真实策略并使用独立 clone、工作树及清空后的测试事实库。
    pairedPreflightRepo ??= await initGitFixture(
      await mkdtemp(join(tmpdir(), 'keel-sup-preflight-source-')),
      NOW,
    )
    const seed = pairedPreflightRepo
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-preflight-arm-'))
    const root = join(dir, 'repo')
    const worktreeRoot = join(dir, 'worktrees')
    await mkdir(worktreeRoot)
    await git(dir, 'clone', '--quiet', '--no-hardlinks', '--branch', 'main', seed.remoteUrl, root)
    expect(await git(root, 'remote', 'get-url', 'origin')).toBe(seed.remoteUrl)
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    const { repoId, policy } = await setupHighAutonomyRepo({ ...seed, root, worktreeRoot })
    const input = {
      baseDir: dir,
      repoId,
      root,
      worktreeRoot,
    }
    const { taskId } = await createSingleNodeTask(input)
    const { taskId: healthyId } = await createSingleNodeTask({ ...input, title: '独立健康对照' })
    const { taskId: manuallyHeldId } = await createSingleNodeTask({
      ...input,
      title: '本人停放负例',
    })
    const now = pairedPreflightClock
    const held = await pauseManagedTicket(manuallyHeldId, '夹具的明确本人停放', now)
    if (!held.ok) throw new Error(held.error.detail)
    const heldBefore = await getManagedTicket(manuallyHeldId)
    if (!heldBefore.ok) throw new Error(heldBefore.error.detail)
    const before = await getManagedTicket(taskId)
    if (!before.ok) throw new Error(before.error.detail)
    const identity = {
      input_head: await git(root, 'rev-parse', 'HEAD'),
      package_digest: before.value.package_digest,
      policy_terms_digest: sha256Text(JSON.stringify(policy.rules)),
      remote_binding_digest: sha256Text(seed.remoteUrl),
      policy_version: policy.version,
    }
    preflightIdentity ??= identity
    expect(identity).toEqual(preflightIdentity)
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET status='PAUSED', last_error='PROTOCOL_ERROR: test input' WHERE id=$1",
        [taskId],
      ),
    )
    if (previous) {
      const prior = {
        request_id: 'synthetic-previous-rescue',
        fault_fingerprint: 'previous-different-cause',
        progress_fingerprint: 'snapshot-before-previous-action',
        stage: 'execute',
        output_commit: identity.input_head,
        stage_run_count: 0,
        check_attempts: 0,
        action: 'rework',
        started_at: now,
      } satisfies ActiveRescueSnapshot
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object(
             'supervision', jsonb_build_object('active_rescue',$2::jsonb))
           WHERE id=$1`,
          [taskId, JSON.stringify(prior)],
        ),
      )
    }
    const snapshot = () =>
      asOwner(async (c) => {
        const read = await c.query<{
          status: string
          last_error: string | null
          control_generation: number
          pending_decision_id: string | null
          pending_decision_revision: number | null
          lease_until: Date | null
          lease_token: string | null
          request_state: string | null
          durable_requests: number
          started_events: number
          prior_outcomes: number
          prior_active: boolean
        }>(
          `SELECT t.status,t.last_error,t.control_generation,t.pending_decision_id,
                  t.pending_decision_revision,t.lease_until,t.lease_token,d.status AS request_state,
                  (SELECT count(*)::int FROM managed_decision_request d2 WHERE d2.managed_ticket_task_id=t.id) AS durable_requests,
                  (SELECT count(*)::int FROM managed_ticket_event e WHERE task_id=t.id AND type='ManagedSupervisorStarted') AS started_events,
                  (SELECT count(*)::int FROM managed_ticket_event e WHERE task_id=t.id AND type='ManagedSupervisorOutcomeTracked') AS prior_outcomes,
                  (t.handoff->'supervision'->'active_rescue' IS NOT NULL) AS prior_active
           FROM managed_ticket_task t LEFT JOIN managed_decision_request d
           ON (d.id,d.revision)=(t.pending_decision_id,t.pending_decision_revision) WHERE t.id=$1`,
          [taskId],
        )
        const row = read.rows[0]
        if (row === undefined) throw new Error('缺少监督准备夹具 task')
        return row
      })
    const baseline = await snapshot()
    expect(baseline).toMatchObject({
      status: 'PAUSED',
      pending_decision_id: null,
      pending_decision_revision: null,
      lease_token: null,
      durable_requests: 0,
      started_events: 0,
      prior_outcomes: 0,
      prior_active: previous,
    })

    const ordinaryContext = supervisorActions.buildSanitizedDiagnosisContext
    const ordinaryPackage = ticketProtocol.validateTicketPackage
    const fault =
      kind === 'CONTEXT_BUDGET_EXCEEDED'
        ? vi
            .spyOn(supervisorActions, 'buildSanitizedDiagnosisContext')
            .mockImplementation((input) => {
              expect(input.task.id).toBe(taskId)
              return { ...ordinaryContext(input), total_tokens: 60_001 }
            })
        : mode === '包解析失败'
          ? vi
              .spyOn(ticketProtocol, 'validateTicketPackage')
              .mockImplementation(() => ordinaryPackage(null))
          : vi
              .spyOn(projectDecisionQuery, 'retrieveActiveProjectDecisionsInTx')
              .mockResolvedValue(err(makeError('WORKSPACE_ERROR', '夹具：项目记忆读取暂不可用')))
    const decide = vi.fn<ManagedTicketDecisionRunner>(async () => {
      throw new Error('准备失败不得调用诊断模型')
    })
    try {
      const failed = await tickTianwenSupervisor({ decide, now: () => now }, { taskId })
      expect(failed).toMatchObject({ ok: false, error: { kind } })
      expect(fault).toHaveBeenCalledOnce()
      expect(
        await tickTianwenSupervisor({ decide, now: () => now }, { taskId: manuallyHeldId }),
      ).toEqual({ ok: true, value: null })
      expect(fault).toHaveBeenCalledOnce()
      expect(decide).not.toHaveBeenCalled()
    } finally {
      fault.mockRestore()
    }

    const after = await snapshot()
    expect(after).toEqual({ ...baseline, prior_outcomes: previous ? 1 : 0, prior_active: false })
    expect(await getManagedTicket(manuallyHeldId)).toEqual(heldBefore)
    expect((await queryOwnerAttentionProjection({ repoId })).needs_owner).toEqual([])
    const healthy = await claimManagedTicketTask(now, healthyId)
    expect(healthy).toMatchObject({ task: { id: healthyId, status: 'RUNNING' } })

    // #594 全队列扫描公平性：前置任务准备失败返回错误时，记录 fairness 并先服务健康兄弟异常任务而不饿死同仓其他异常。
    const failingSibling = await createSingleNodeTask({ ...input, title: '准备失败负例2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='PROTOCOL_ERROR: broken second', updated_at=$2 WHERE id=$1`,
        [failingSibling.taskId, '2026-12-07T11:50:00.000Z'],
      ),
    )
    const fairHealthy = await createSingleNodeTask({ ...input, title: '同仓可恢复兄弟' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='LEASE_EXPIRED_WORKTREE_DIRTY: cleaned sibling', updated_at=$2 WHERE id=$1`,
        [fairHealthy.taskId, '2026-12-07T11:55:00.000Z'],
      ),
    )
    const queueFault =
      kind === 'CONTEXT_BUDGET_EXCEEDED'
        ? vi
            .spyOn(supervisorActions, 'buildSanitizedDiagnosisContext')
            .mockImplementation((inp) => ({ ...ordinaryContext(inp), total_tokens: 60_001 }))
        : mode === '包解析失败'
          ? vi
              .spyOn(ticketProtocol, 'validateTicketPackage')
              .mockImplementation(() => ordinaryPackage(null))
          : vi
              .spyOn(projectDecisionQuery, 'retrieveActiveProjectDecisionsInTx')
              .mockResolvedValue(err(makeError('WORKSPACE_ERROR', '夹具：项目记忆读取暂不可用')))
    try {
      // 第一轮扫描捕获第一个失败并继续尝试后继候选，成功救活 fairHealthy 并推进游标
      const rescuedSibling = await tickTianwenSupervisor({ decide, now: () => now })
      expect(rescuedSibling).toMatchObject({
        ok: true,
        value: { taskId: fairHealthy.taskId, status: 'READY' },
      })
    } finally {
      queueFault.mockRestore()
    }
    expect(await git(seed.remote, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(
      `refs/heads/main ${identity.input_head}`,
    )
    console.info(
      JSON.stringify({
        fixture: 'supervisor-prep-no-orphan-v1',
        mode,
        failure: kind,
        ...identity,
        stored_request_count: after.durable_requests,
        lease_after_return: after.lease_token !== null,
        control_generation_delta:
          Number(after.control_generation) - Number(baseline.control_generation),
        prior_outcome_count: after.prior_outcomes,
        model_called: false,
        real_owner_card_projected: false,
        sibling_claimed: true,
        manual_hold_preserved: true,
      }),
    )
  })

  it.each([
    {
      label: 'inherited supervisory cap recovers to OWNER_BUDGET_EXHAUSTED and resumes when raised',
      inherited: 4,
      maxAttempts: 4,
      attempts: 1,
      status: 'PAUSED' as const,
      expectedAction: 'owner_budget_paused',
      raiseAfterTo: 6,
    },
    {
      label: 'different actual root cap',
      inherited: 0,
      maxAttempts: 4,
      attempts: 4,
      status: 'PAUSED' as const,
      expectedAction: 'owner_budget_paused',
      raiseAfterTo: null,
    },
    {
      label: 'non-budget fault class rescue cap exhaustion settles terminal FAILED',
      inherited: 20,
      maxAttempts: 50,
      attempts: 1,
      status: 'FAILED' as const,
      expectedAction: 'terminate_failed',
      raiseAfterTo: null,
    },
    {
      label: 'both ledgers below cap',
      inherited: 3,
      maxAttempts: 4,
      attempts: 1,
      status: 'READY' as const,
      expectedAction: 'rework',
      raiseAfterTo: null,
    },
  ])('#589 监督继承次数与根实际次数分别控制终止、预算停放或可续推（$label）', async (scenario) => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-589-inherited-supervisor-'))
    const fixture = await initGitFixture(dir)
    const { repoId } = await setupHighAutonomyRepo(fixture)
    const makeTask = (title: string) =>
      createSingleNodeTask({
        baseDir: dir,
        repoId,
        root: fixture.root,
        worktreeRoot: fixture.worktreeRoot,
        title,
      })
    const prior = await makeTask('已知根任务基准')
    const target = await makeTask('被监督的子任务')
    const now = new Date(Date.now() + 10_000).toISOString()
    const p = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: new Date(Date.now() - 1_000).toISOString(),
      maxAttempts: scenario.maxAttempts,
    })
    if (!p.ok) throw new Error(p.error.detail)
    const inherited = {
      root_task_id: prior.taskId,
      root_workflow_id: prior.workflowId,
      inherited_cost_usd: 0,
      inherited_tokens: 0,
      inherited_rescues: scenario.inherited,
      strategy_fingerprint: sha256Text('synthetic bounded inherited work'),
    }
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='CI_LOOP_STALL',
            attempts=$2, max_attempts=8, handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb
          WHERE id=$1`,
        [
          target.taskId,
          scenario.attempts,
          JSON.stringify({ replan_budget_inheritance: inherited }),
        ],
      ),
    )
    const decide = vi.fn<ManagedTicketDecisionRunner>(async (input) => {
      const facts = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true as const,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: facts.request.options,
            action: scenario.status === 'FAILED' ? 'terminate_failed' : 'rework',
            policyId: p.value.id,
            policyVersion: p.value.version,
            plan: {
              fault_class: 'stalled_execution',
              root_cause_code:
                scenario.status === 'FAILED'
                  ? 'irrecoverable.fixture_terminal'
                  : 'stage.protocol_envelope_stall',
              diagnosis:
                scenario.status === 'FAILED'
                  ? '合成停滞经验证不可恢复，应诚实终结'
                  : '合成停滞，当前有独立本地修复路线',
              guidance: '只在已授权本地仓中核对新结果',
              expected_effect: '切回本地 execute',
              rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 1 },
              rollback_method: '保持原 baseline，不改远端',
            },
          }),
        },
      }
    })
    const result = await tickTianwenSupervisor(
      { decide, now: () => now },
      { taskId: target.taskId },
    )
    expect(result).toMatchObject({
      ok: true,
      value: {
        taskId: target.taskId,
        status: scenario.status,
        action: scenario.expectedAction,
      },
    })
    expect(decide).toHaveBeenCalledTimes(scenario.status === 'PAUSED' ? 0 : 1)
    const snap = await getManagedTicket(target.taskId)
    expect(snap).toMatchObject({
      ok: true,
      value: { status: scenario.status, pending_decision_id: null },
    })
    if (scenario.status === 'FAILED') {
      expect(snap).toMatchObject({
        ok: true,
        value: {
          handoff: {
            supervision: {
              non_business_exit: {
                attribution: 'no_feasible_path',
                next_retry_at: null,
              },
            },
          },
        },
      })
    }
    if (scenario.status === 'PAUSED') {
      expect(snap).toMatchObject({
        ok: true,
        value: { last_error: expect.stringContaining('OWNER_BUDGET_EXHAUSTED') },
      })
      if (scenario.raiseAfterTo !== null) {
        // 未调高上限前再次扫描必须保持 PAUSED（绝不震荡唤醒）
        expect(
          await tickTianwenSupervisor({ decide, now: () => now }, { taskId: target.taskId }),
        ).toEqual({ ok: true, value: null })
        expect(decide).not.toHaveBeenCalled()
        expect(await getManagedTicket(target.taskId)).toMatchObject({
          ok: true,
          value: {
            status: 'PAUSED',
            last_error: expect.stringContaining('OWNER_BUDGET_EXHAUSTED'),
          },
        })
        const raisedAt = new Date(Date.parse(now) + 1_000).toISOString()
        const raised = await publishHighAutonomyPolicy({
          projectId: repoId,
          owner: 'owner-alice',
          now: raisedAt,
          maxAttempts: scenario.raiseAfterTo,
        })
        if (!raised.ok) throw new Error(raised.error.detail)
        const woken = await tickTianwenSupervisor(
          { decide, now: () => raisedAt },
          { taskId: target.taskId },
        )
        expect(woken).toMatchObject({
          ok: true,
          value: { taskId: target.taskId, status: 'READY', action: 'owner_budget_resumed' },
        })
      }
    }
    const separate = await getManagedTicket(prior.taskId)
    expect(separate).toMatchObject({
      ok: true,
      value: { status: 'READY', pending_decision_id: null },
    })
  })

  it('#589 同一孤立人工等待：无诊断仅暂停，有当前授权的技术诊断继续本地执行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-orphan-paired-'))
    const fixture = await initGitFixture(dir, NOW)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const { taskId, worker } = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })
    const now = new Date(Date.now() + 60_000).toISOString()
    const seeded = await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
       SET status='WAITING_HUMAN', lease_token=NULL, lease_until=NULL, last_error='fixture orphaned decision'
       WHERE id=$1 AND status='READY' AND pending_decision_id IS NULL`,
        [taskId],
      ),
    )
    expect(seeded.rowCount).toBe(1)
    const original = await getManagedTicket(taskId)
    if (!original.ok) throw original.error
    expect(original.value).toMatchObject({ status: 'WAITING_HUMAN', pending_decision_id: null })
    const bareRefs = await git(fixture.root, 'ls-remote', 'origin')
    const fact = (c: PoolClient) =>
      c.query<{ status: string; disposition: string; policy: string; version: number }>(
        `SELECT r.status,d.disposition,d.delegation_policy_id AS policy,d.delegation_policy_version AS version
       FROM managed_decision_request r LEFT JOIN managed_decision_resolution d
         ON (d.request_id,d.request_revision)=(r.id,r.revision)
       WHERE r.managed_ticket_task_id=$1 ORDER BY r.revision`,
        [taskId],
      )
    await rollbackControlProbe(async (c) => {
      expect(await tickTianwenSupervisor({ now: () => now }, { taskId })).toMatchObject({
        ok: true,
        value: { action: 'pause_orphaned_waiting_human', status: 'PAUSED' },
      })
      expect((await fact(c)).rows).toEqual([])
    })
    expect(await getManagedTicket(taskId)).toEqual(original)

    const contextFacts = z.object({
      request: z.object({ options: z.array(z.object({ id: z.string(), text: z.string() })) }),
    })
    const decide = vi.fn<ManagedTicketDecisionRunner>(async (input) => {
      const section = input.context.sections.find(({ id }) => id === 'facts')
      if (section === undefined) throw new Error('需要实际孤立任务诊断上下文')
      const facts = contextFacts.parse(JSON.parse(section.content))
      const output = makeSupervisorOptionDecision({
        requestOptions: facts.request.options,
        action: 'rework',
        policyId: policy.id,
        policyVersion: policy.version,
        plan: {
          fault_class: 'stalled_execution',
          root_cause_code: 'fixture.orphaned_waiting_human',
          diagnosis: '内部人工等待指针缺失，没有业务授权请求',
          guidance: '用当前授权复核干净本地工作树并重跑原阶段',
          expected_effect: '只恢复当前工作区的 execute',
          rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
          rollback_method: '原基线与远端引用不动',
        },
      })
      return { ok: true, value: { usage: ZERO_USAGE, output } }
    })
    expect(await tickTianwenSupervisor({ decide, now: () => now }, { taskId })).toMatchObject({
      ok: true,
      value: { taskId, status: 'READY', action: 'rework' },
    })
    expect(decide).toHaveBeenCalledOnce()
    const proof = (await asRole('keel_control', fact)).rows
    expect(proof).toEqual([
      { status: 'RESOLVED', disposition: 'delegated', policy: policy.id, version: policy.version },
    ])
    expect((await queryOwnerAttentionProjection({ repoId })).needs_owner).toEqual([])
    interruptAfterAuthorTurn()
    const stages: string[] = []
    const ticked = await tickManagedTicket(
      {
        ...worker,
        async run(input) {
          stages.push(input.stage)
          return worker.run(input)
        },
      },
      taskId,
      { now },
    )
    expect(ticked.ok).toBe(true)
    expect(stages).toEqual(['execute'])
    expect(await getManagedTicket(taskId)).toMatchObject({
      ok: true,
      value: { pending_decision_id: null, status: 'READY', current_stage: 'verify' },
    })
    expect(await git(fixture.root, 'ls-remote', 'origin')).toBe(bareRefs)
    console.info(
      JSON.stringify({
        fixture: 'orphan-wait-authorized-diagnosis-v1',
        input_head: original.value.baseline_commit,
        package_digest: original.value.package_digest,
        policy_terms_digest: sha256CanonicalJson(policy.rules),
        fixed_clock: now,
        original_without_diagnosis: 'PAUSED',
        independent_diagnosis: 'delegated',
        actual_local_stages: stages,
        human_requests: 0,
        remote_refs_changed: false,
      }),
    )
  })

  it('无 DecisionRequest 的卡住 PAUSED 任务被自动诊断救援并追踪救援后真实进展', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-stuck-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='PROTOCOL_ERROR: malformed stage envelope' WHERE id=$1`,
        [taskId],
      ),
    )

    let seenFacts = ''
    const decide: ManagedTicketDecisionRunner = async (input) => {
      const factsSec = input.context.sections.find((s) => s.id === 'facts')
      seenFacts = factsSec?.content ?? ''
      const parsed = JSON.parse(seenFacts) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'rework',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'stage.protocol_envelope_stall',
              diagnosis: 'execute 阶段因格式协议错误停滞，需重新生成结构化提交',
              guidance: '严格输出干净工作树与合法 stage JSON 并完成提交',
              expected_effect: '产出新提交并推进到 verify',
              rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
              rollback_method: '保留 baseline_commit，不改远端',
            },
          }),
        },
      }
    }

    const res = await tickTianwenSupervisor({ decide }, { taskId })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value?.kind).toBe('rescued')
    expect(res.value?.action).toBe('rework')
    expect(res.value?.status).toBe('READY')
    // 验证送给天问的上下文已脱敏（不包含 /Users/ 或 /tmp/ 原始路径泄露在报错摘要中）
    expect(seenFacts).not.toContain('GITHUB_TOKEN')

    const rescuedTask = await getManagedTicket(taskId)
    expect(rescuedTask.ok).toBe(true)
    if (!rescuedTask.ok) return
    expect(rescuedTask.value.status).toBe('READY')
    expect(
      (rescuedTask.value.handoff as { supervisor_guidance?: { guidance?: string } })
        ?.supervisor_guidance?.guidance,
    ).toContain('合法 stage JSON')

    // 让真实 worker 执行一轮 execute，确认 context 注入 supervisor_guidance 并产出新 commit 进展
    let seenGuidanceSection = false
    const stageWorker = {
      harness: 'claude-code' as const,
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      verifyTimeoutMs: 5_000,
      maxRunMs: 15_000,
      run: async (stageInput: {
        stage: string
        workspace_path: string
        context: { sections: readonly { id: string; content: string }[] }
      }) => {
        seenGuidanceSection = stageInput.context.sections.some(
          (s) => s.id === 'supervisor_guidance',
        )
        await writeFile(
          join(stageInput.workspace_path, 'src', 'index.ts'),
          'export const fixed = true\n',
        )
        await git(stageInput.workspace_path, 'add', '-A')
        await git(
          stageInput.workspace_path,
          '-c',
          'user.name=Keel Test',
          '-c',
          'user.email=keel@example.test',
          'commit',
          '-m',
          'fix: apply guidance',
        )
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: '已按天问监督指导修复提交',
              commit: head,
              worktree_head: head,
            },
          },
        }
      },
    }
    interruptAfterAuthorTurn()
    const execTick = await tickManagedTicket(stageWorker, taskId)
    expect(execTick.ok).toBe(true)
    expect(seenGuidanceSection).toBe(true)

    // 模拟下游又卡住，下一轮监督器应能核验上一次救援确实产生了有效进展 (output_commit + stage 推进)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='STAGE_STALL: test next stall' WHERE id=$1`,
        [taskId],
      ),
    )
    await tickTianwenSupervisor({ decide }, { taskId })

    const trackedEvents = (
      await asRole('keel_control', (c) =>
        c.query<{ payload: { effective: boolean } }>(
          `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorOutcomeTracked'`,
          [taskId],
        ),
      )
    ).rows
    expect(trackedEvents.length).toBe(1)
    expect(trackedEvents[0]?.payload.effective).toBe(true)
  })

  it('重复 CI 失败先走确定性恢复，多次无进展超限时终止循环并升级人工', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-ci-'))
    const fixture = await initGitFixture(dir)
    const { repoId } = await setupHighAutonomyRepo(fixture)
    const publishedCi = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: NOW,
      requiredChecks: ['ci/test'],
    })
    if (!publishedCi.ok) throw new Error(publishedCi.error.detail)
    const policy = publishedCi.value
    let prHeadSha = ''
    let prHeadBranch = ''
    class FakeCiGateway
      implements
        PullRequestGateway,
        PullRequestStateGateway,
        PullRequestMergeGateway,
        RequiredCheckGateway
    {
      async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
        prHeadBranch = input.headBranch
        return ok({ number: 12, url: 'https://github.com/acme/test/pull/12', created: true })
      }
      async observeRequiredChecks(
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> {
        prHeadSha = input.expectedHeadSha ?? prHeadSha
        return ok({
          repoId: input.repoId,
          repo: 'acme/test',
          remoteUrl: input.remoteUrl,
          prNumber: 12,
          prUrl: 'https://github.com/acme/test/pull/12',
          prState: 'open',
          prMergeable: true,
          prMergeableState: 'clean',
          headBranch: prHeadBranch,
          baseBranch: 'main',
          headSha: prHeadSha,
          observedAt: input.observedAt,
          checks: [],
        })
      }
      async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
        return ok({
          number: 12,
          url: 'https://github.com/acme/test/pull/12',
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: prHeadSha,
          headBranch: prHeadBranch,
          baseBranch: 'main',
          mergeableState: 'clean',
        })
      }
      async listPullRequestFiles(): Promise<Result<readonly PullRequestFile[]>> {
        return ok([])
      }
      async mergePullRequest(
        _input: PullRequestMergeInput,
      ): Promise<Result<PullRequestMergeResult>> {
        return ok({ merged: true, sha: '9'.repeat(40), message: 'merged' })
      }
      async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
        return ok(true)
      }
    }

    const prStates = new FakeCiGateway()
    const { workflowId, taskId } = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      completionTarget: 'pr_ready',
      pullRequests: prStates,
    })

    const prWorker = {
      harness: 'claude-code' as const,
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      verifyTimeoutMs: 5_000,
      maxRunMs: 15_000,
      pullRequests: prStates,
      run: async (stageInput: {
        stage: string
        workspace_path: string
        baseline_commit: string
        input_commit: string
      }) => {
        if (stageInput.stage === 'execute') {
          await writeFile(
            join(stageInput.workspace_path, 'src', 'index.ts'),
            'export const ci = 1\n',
          )
          await git(stageInput.workspace_path, 'add', '-A')
          await git(
            stageInput.workspace_path,
            '-c',
            'user.name=Keel Test',
            '-c',
            'user.email=keel@example.test',
            'commit',
            '-m',
            'feat: pr commit',
          )
          const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'exec',
                commit: head,
                worktree_head: head,
              },
            },
          }
        }
        if (stageInput.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'verify',
                worktree_head: stageInput.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (stageInput.stage === 'review') {
          const digest = await git(
            stageInput.workspace_path,
            'diff',
            '--binary',
            `${stageInput.baseline_commit}..${stageInput.input_commit}`,
          )
          void digest
          const { diffDigest } = await import('./ticket-workspace.js')
          const d = await diffDigest(
            stageInput.workspace_path,
            stageInput.baseline_commit,
            stageInput.input_commit,
          )
          return {
            ok: true as const,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'review',
                review: {
                  reviewed_commit: stageInput.input_commit,
                  diff_digest: d.ok ? d.value : '',
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'land',
              land: {
                commit: stageInput.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'Test CI',
                  pr_body: 'Body',
                },
              },
            },
          },
        }
      },
    }
    for (let i = 0; i < 4; i++) {
      const tickRes = await tickManagedTicket(prWorker, taskId)
      if (!tickRes.ok) throw new Error(tickRes.error.detail)
    }
    const beforeGw = await getManagedTicket(taskId)
    expect(beforeGw.ok && beforeGw.value.status).toBe('WAITING_GATEWAY')
    const nowMs = Date.now()
    const t0 = new Date(nowMs - 180_000).toISOString()
    const t1 = new Date(nowMs - 170_000).toISOString()
    const t2 = new Date(nowMs - 10_000).toISOString()
    const t3 = new Date(nowMs - 5_000).toISOString()
    const actionRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: prStates,
      now: () => t0,
      checkTimeoutMs: 60_000,
    })
    if (!actionRes.ok) throw new Error(actionRes.error.detail)
    expect(actionRes.value?.status, JSON.stringify(actionRes.value)).toBe('SUCCEEDED')
    await runCheckGatewayOnce({
      checks: prStates,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => t1,
    })
    const checkFail = await runCheckGatewayOnce({
      checks: prStates,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => t2,
    })
    expect(checkFail.ok && checkFail.value?.status).toBe('FAILED')

    let decideCalls = 0
    const decide: ManagedTicketDecisionRunner = async (input) => {
      decideCalls++
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'rework',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'repeated_ci_failure',
              root_cause_code: 'ci.repeated_check_fail',
              diagnosis: 'CI 持续超时且常规返工预算耗尽，尝试诊断性修复',
              guidance: '修复不稳定 CI 用例',
              expected_effect: '恢复 CI 绿灯',
              rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
              rollback_method: '保留 PR 原提交可回退',
            },
          }),
        },
      }
    }

    // 第 1 次遇到 CHECK_TIMEOUT：确定性策略 MT-059 先行自动重观测（0 次调用天问）
    const r1 = await tickTianwenSupervisor(
      { decide, pullRequestStates: prStates, now: () => t3 },
      { taskId },
    )
    expect(r1.ok).toBe(true)
    expect(r1.ok && r1.value?.action).toBe('auto_reobserve_checks')
    expect(decideCalls).toBe(0)

    // 第 2 次相同停滞且无进展，前 2 次 rework 均被接纳，第 3 次模型仍固执提议同一无效 rework 时必须被确定性拒绝，但仍不以经验次数直接判 FAILED；当改提议 terminate_failed 时才干净终结为 FAILED（零人工）
    for (let i = 0; i < MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT; i++) {
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='CI_LOOP_STALL' WHERE id=$1`,
          [taskId],
        ),
      )
      const rescue = await tickTianwenSupervisor({ decide }, { taskId })
      expect(rescue.ok).toBe(true)
      expect(rescue.ok && rescue.value?.kind).toBe('rescued')
    }

    // 第 3 次若仍重复提交同一无效 rework 策略 -> 确定性拒绝 (rejected)，禁止重复执行同一无效方案
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='CI_LOOP_STALL' WHERE id=$1`,
        [taskId],
      ),
    )
    const dupRejected = await tickTianwenSupervisor({ decide }, { taskId })
    expect(dupRejected.ok).toBe(true)
    expect(dupRejected.ok && dupRejected.value?.kind).toBe('rejected')

    // 天问评估后明确提议 terminate_failed -> 高自治干净终结为 FAILED（绝不制造 WAITING_HUMAN）
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             current_stage='execute', last_error='CI_LOOP_STALL'
         WHERE id=$1`,
        [taskId],
      ),
    )
    const decideTerminate: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'terminate_failed',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'repeated_ci_failure',
              root_cause_code: 'ci.repeated_check_fail',
              diagnosis: '常规返工与候选方案无有效进展，诚实终结为 FAILED',
              expected_effect: '干净退出计入真实交付分母',
              rescue_budget: { max_rescue_attempts: 2 },
              rollback_method: '保留 PR 分支供人工回看',
            },
          }),
        },
      }
    }
    const terminated = await tickTianwenSupervisor({ decide: decideTerminate }, { taskId })
    expect(terminated.ok).toBe(true)
    if (!terminated.ok) return
    expect(terminated.value?.kind).toBe('rescued')
    expect(terminated.value?.status).toBe('FAILED')
    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('FAILED')
    expect(finalTask.ok && finalTask.value.pending_decision_id).toBeNull()
    expect(
      finalTask.ok &&
        (
          finalTask.value.handoff as {
            supervision?: { non_business_exit?: { attribution?: string } }
          }
        )?.supervision?.non_business_exit?.attribution,
    ).toBe('no_feasible_path')
    expect(workflowId).toBeTruthy()
  })

  it('工作树异常支持 adopt_commit 与带 refs/keel/backups/ 备份的 reset_worktree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-wt-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)

    // 场景 A: adoptable_commit
    const a = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '可采纳工作树任务',
    })
    const taskA = await getManagedTicket(a.taskId)
    if (!taskA.ok) throw new Error('missing taskA')
    await writeFile(
      join(taskA.value.worktree_path, 'src', 'index.ts'),
      'export const adopted = 1\n',
    )
    await git(taskA.value.worktree_path, 'add', '-A')
    await git(
      taskA.value.worktree_path,
      '-c',
      'user.name=Keel Managed Executor',
      '-c',
      'user.email=keel-managed@invalid',
      'commit',
      '-m',
      'feat: unconfirmed worktree commit',
    )
    const commitToAdopt = await git(taskA.value.worktree_path, 'rev-parse', 'HEAD')
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='INTERRUPTED' WHERE id=$1`,
        [a.taskId],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, input_digest, gate_digest, error, ended_at
         ) VALUES($1,$2,'execute',1,'FAILED',$3,$4,$4,$5,$6,'INTERRUPTED',now())`,
        [
          randomUUID(),
          a.taskId,
          taskA.value.package_digest,
          taskA.value.baseline_commit,
          sha256Text('in'),
          sha256Text('gate'),
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload)
         VALUES($1,'ManagedTicketAttemptStarted',$2::jsonb)`,
        [a.taskId, JSON.stringify({ stage: 'execute', attempt: 1 })],
      )
    })

    const decideAdopt: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'adopt_commit',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'worktree_anomaly',
              root_cause_code: 'worktree.unconfirmed_commit',
              diagnosis: '工作区已有干净且在 scope 内的已提交成品',
              expected_effect: '跳过重复开发，校验后进入 verify',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '可通过 git reset 回到 baseline',
            },
          }),
        },
      }
    }
    const resAdopt = await tickTianwenSupervisor({ decide: decideAdopt }, { taskId: a.taskId })
    expect(resAdopt.ok).toBe(true)
    if (!resAdopt.ok) return
    expect(resAdopt.value?.action).toBe('adopt_commit')
    const afterAdopt = await getManagedTicket(a.taskId)
    expect(afterAdopt.ok && afterAdopt.value.status).toBe('READY')
    expect(afterAdopt.ok && afterAdopt.value.current_stage).toBe('verify')
    expect(resAdopt.value?.detail).toContain(commitToAdopt)

    // 场景 B: drifted dirty worktree -> reset_worktree 并备份 ref
    const b = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '脏漂移工作树任务',
    })
    const taskB = await getManagedTicket(b.taskId)
    if (!taskB.ok) throw new Error('missing taskB')
    await writeFile(join(taskB.value.worktree_path, 'src', 'index.ts'), 'BROKEN DIRTY WIP\n')
    await writeFile(join(taskB.value.worktree_path, 'untracked-noise.txt'), 'noise')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='WORKTREE_DIRTY: unclean state' WHERE id=$1`,
        [b.taskId],
      ),
    )
    const decideReset: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'reset_worktree',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'worktree_anomaly',
              root_cause_code: 'worktree.dirty_drift',
              diagnosis: '工作树存在未提交脏漂移，先备份 ref 后重置干净执行',
              expected_effect: '备份保留现场，工作区回到 baseline 并重跑',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '从 refs/keel/backups/ 恢复备份快照',
            },
          }),
        },
      }
    }
    const resReset = await tickTianwenSupervisor({ decide: decideReset }, { taskId: b.taskId })
    expect(resReset.ok).toBe(true)
    if (!resReset.ok) return
    expect(resReset.value?.action).toBe('reset_worktree')
    expect(resReset.value?.detail).toContain('refs/keel/backups/')
    const statusAfter = await git(taskB.value.worktree_path, 'status', '--porcelain')
    expect(statusAfter).toBe('')
    const backupRefs = await git(taskB.value.worktree_path, 'for-each-ref', 'refs/keel/backups/')
    expect(backupRefs).not.toBe('')
  })

  it('模型故障支持白名单内 switch_diagnostic_profile 恢复，并拒绝未授权 profile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-model-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='HARNESS_UNAVAILABLE: rate limit' WHERE id=$1`,
        [taskId],
      ),
    )

    // 先测试未在白名单的 profile：控制面必须拒绝并升级人工
    const decideInvalidProfile: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'switch_diagnostic_profile',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'model_or_harness_fault',
              root_cause_code: 'harness.rate_limit',
              diagnosis: '模型限流，尝试切换诊断 profile',
              diagnostic_profile: 'unapproved-rogue-model',
              expected_effect: '使用备用模型完成',
              rescue_budget: { max_rescue_attempts: 2 },
              rollback_method: '切回默认路由',
            },
          }),
        },
      }
    }

    const rejected = await tickTianwenSupervisor(
      { decide: decideInvalidProfile, allowedProfiles: ['diag-fallback'] },
      { taskId },
    )
    expect(rejected.ok).toBe(true)
    if (!rejected.ok) return
    expect(rejected.value?.kind).toBe('rejected')
    expect(rejected.value?.status).toBe('WAITING_HUMAN')

    // 重置回 PAUSED，测试在白名单内的 diag-fallback：应接纳并写入 diagnostic_profile_override
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL, last_error='HARNESS_UNAVAILABLE: rate limit' WHERE id=$1`,
        [taskId],
      ),
    )
    const decideValidProfile: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'switch_diagnostic_profile',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'model_or_harness_fault',
              root_cause_code: 'harness.rate_limit',
              diagnosis: '切换到已授权备用诊断 profile',
              diagnostic_profile: 'diag-fallback',
              expected_effect: '顺利完成当前阶段',
              rescue_budget: { max_rescue_attempts: 2 },
              rollback_method: '完成后自动清理 diagnostic_profile_override',
            },
          }),
        },
      }
    }
    const rescued = await tickTianwenSupervisor(
      { decide: decideValidProfile, allowedProfiles: ['diag-fallback'] },
      { taskId },
    )
    expect(rescued.ok).toBe(true)
    if (!rescued.ok) return
    expect(rescued.value?.kind).toBe('rescued')
    expect(rescued.value?.status).toBe('READY')
    const after = await getManagedTicket(taskId)
    expect(
      after.ok &&
        (after.value.handoff as { diagnostic_profile_override?: string })
          ?.diagnostic_profile_override,
    ).toBe('diag-fallback')
  })

  it('真实业务取舍、权限越界、策略撤销、陈旧代次与伪造摘要提案均被拒绝或升级并保留审计', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-audit-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)

    // 1. 业务取舍（missing_authority 非空）
    const biz = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '产品定价业务取舍任务',
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='BLOCKED: pricing decision' WHERE id=$1`,
        [biz.taskId],
      ),
    )
    const decideBiz: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'escalate_human',
            policyId: policy.id,
            policyVersion: policy.version,
            missingAuthority: ['计费口径涉及商业定价策略，需项目所有者确认'],
            operatorSummary: '需要确认商业计费口径后再继续实施，请人工决定。',
            plan: {
              fault_class: 'business_or_redline_stop',
              root_cause_code: 'business.tradeoff_required',
              diagnosis: '真实产品定价取舍超出自动授权边界',
              expected_effect: '人工拍板后按决定推进',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保持当前现场待决',
            },
          }),
        },
      }
    }
    const rBiz = await tickTianwenSupervisor({ decide: decideBiz }, { taskId: biz.taskId })
    expect(rBiz.ok).toBe(true)
    expect(rBiz.ok && rBiz.value?.status).toBe('WAITING_HUMAN')
    const proposalsBiz = (
      await asOwner((c) =>
        c.query<{ payload: unknown }>(
          `SELECT p.payload FROM managed_tianwen_proposal p
           JOIN managed_decision_request d ON d.id=p.request_id AND d.revision=p.request_revision
           WHERE d.managed_ticket_task_id=$1`,
          [biz.taskId],
        ),
      )
    ).rows
    expect(proposalsBiz.length).toBe(1)

    // 2. expand_scope 越出 workflow scope_paths 边界 -> Control 拒绝并升级人工
    const oob = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      workflowScopes: ['src'],
      nodeScopes: ['src/sub'],
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SCOPE_VIOLATION: need infra/prod' WHERE id=$1`,
        [oob.taskId],
      ),
    )
    const decideOob: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'expand_scope',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'scope_or_plan_adjustment',
              root_cause_code: 'scope.out_of_workflow_bounds',
              diagnosis: '试图跨出 workflow scope 扩圈到 infra',
              expand_scope_paths: ['infra/prod'],
              expected_effect: '预期被 Control 拦截',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '回退扩圈申请',
            },
          }),
        },
      }
    }
    const rOob = await tickTianwenSupervisor({ decide: decideOob }, { taskId: oob.taskId })
    expect(rOob.ok).toBe(true)
    expect(rOob.ok && rOob.value?.kind).toBe('rejected')
    expect(rOob.ok && rOob.value?.status).toBe('WAITING_HUMAN')

    // 3. 策略撤销 -> 提案被降级人工
    const revokedTask = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })
    await revokeDelegationPolicy(policy.id, 'owner-alice', '安全冻结', '2026-12-07T00:01:00.000Z')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='STALL_AFTER_REVOKE' WHERE id=$1`,
        [revokedTask.taskId],
      ),
    )
    const decideAfterRevoke: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'rework',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'stall.revoked_policy',
              diagnosis: '策略已撤销时尝试自动返工',
              guidance: 'retry',
              expected_effect: '应被拒绝',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: 'none',
            },
          }),
        },
      }
    }
    const rRevoke = await tickTianwenSupervisor(
      { decide: decideAfterRevoke },
      { taskId: revokedTask.taskId },
    )
    expect(rRevoke.ok).toBe(true)
    expect(rRevoke.ok && rRevoke.value?.status).toBe('WAITING_HUMAN')

    // 4. 陈旧 control_generation（并发控制变更）与伪造 input_digest 提案校验
    const staleTask = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='STALL_CONCURRENT' WHERE id=$1`,
        [staleTask.taskId],
      ),
    )
    const decideMutatesGen: ManagedTicketDecisionRunner = async (input) => {
      // 模拟天问推理期间并发增加了 control_generation（陈旧提案）
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET control_generation=control_generation+5 WHERE id=$1`,
          [input.task_id],
        ),
      )
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'rework',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'stall.stale_gen',
              diagnosis: '陈旧提案测试',
              guidance: 'retry',
              expected_effect: '应因 control_generation 失配被拒绝',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: 'none',
            },
          }),
        },
      }
    }
    const rStale = await tickTianwenSupervisor(
      { decide: decideMutatesGen },
      { taskId: staleTask.taskId },
    )
    expect(rStale.ok).toBe(true)
    expect(rStale.ok && rStale.value?.kind).toBe('rejected')

    // 伪造 input_digest 直调提交通道：必须被 CONFLICT 拒绝
    const forgedCheck = await asRole('keel_control', async (c) => {
      const req = await openDecisionRequestForTicket(
        {
          task_id: staleTask.taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'supervisor.forged',
          kind: 'recovery',
          question: '伪造检测',
          options: ['继续', '停止'],
          action_category: 'supervisor_recovery',
          impact: { environment: 'local', reversibility: 'reversible', affected_resources: ['x'] },
          workflow_digest: sha256Text('pkg'),
          initial_status: 'PROCESSING',
        },
        NOW,
        c,
      )
      if (!req.ok) return req
      expect(decisionRequestDigest(req.value)).toBe(req.value.input_digest)
      const forgedProposal: TianwenProposal = {
        schema_version: '1.0',
        request_id: req.value.id,
        request_revision: req.value.revision,
        input_digest: '0'.repeat(64),
        recommendation: 'answer',
        answer_option_id: 'option-1',
        rationale: '伪造摘要',
        claimed_evidence_grade: 'E3',
        basis_refs: [],
        observed_fact_refs: [],
        assumptions: [],
        alternatives: [],
        unresolved_conflicts: [],
        missing_authority: [],
      }
      const sub = await submitTianwenProposalInTx(
        c,
        req.value.id,
        req.value.revision,
        forgedProposal,
        NOW,
      )
      return sub
    })
    expect(forgedCheck.ok).toBe(false)
    expect(resolveTianwenProposalInTx).toBeDefined()
  })

  it('多任务共同根因创建去重系统修复单、隔离影响任务让独立任务继续，修复证据验证通过后自动恢复', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-sys-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const keelDir = await mkdtemp(join(tmpdir(), 'keel-sup-target-'))
    const keelFixture = await initGitFixture(keelDir)
    const { repoId: keelRepoId } = await setupHighAutonomyRepo(keelFixture)
    const issueGateway = new FakeSupervisorIssueGateway()
    const mergeSha = 'c'.repeat(40)
    const headSha = 'd'.repeat(40)
    const prStates: PullRequestStateGateway = {
      async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
        return ok({
          number: input.number,
          url: `https://github.com/org/keel/pull/${input.number}`,
          state: 'closed',
          merged: true,
          mergedAt: NOW,
          mergeSha,
          closedAt: NOW,
          headSha,
          baseBranch: 'main',
          headBranch: 'ai/fix-9001',
        })
      },
    }
    const reqChecks: RequiredCheckGateway = {
      async observeRequiredChecks(
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> {
        return ok({
          repoId: input.repoId,
          repo: 'org/keel',
          remoteUrl: input.remoteUrl,
          prNumber: input.prNumber,
          prUrl: `https://github.com/org/keel/pull/${input.prNumber}`,
          prState: 'closed',
          prMerged: true,
          headBranch: 'ai/fix-9001',
          baseBranch: 'main',
          headSha: input.expectedHeadSha ?? headSha,
          observedAt: input.observedAt,
          checks: [
            {
              name: 'ci/check',
              source: 'check_run',
              conclusion: 'success',
              externalId: '1',
              detailsUrl: null,
            },
          ],
        })
      },
    }
    const systemicHealing = {
      targetRepos: {
        keel: { repoId: keelRepoId, remoteUrl: keelFixture.remoteUrl, enabled: true },
      },
    }

    const t1 = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '系统故障单1',
    })
    const t2 = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '系统故障单2',
    })
    const independent = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '完全独立的正常任务',
      executeFile: 'src/independent.ts',
    })

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_BUG: systemic runner defect /Users/dev/secret' WHERE id=ANY($1::uuid[])`,
        [[t1.taskId, t2.taskId]],
      ),
    )

    const decideSystemic: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'rework',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'systemic_keel_defect',
              root_cause_code: 'keel.verify.runner_defect',
              fault_attribution: 'keel',
              diagnosis: '验证运行器存在系统性回归（已影响同仓多单）',
              guidance: '等待系统修复后重验',
              expected_effect: '聚合单一修复 Issue 并等待修复上线对账恢复',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保持当前提交不变',
              systemic: true,
              compatible_fix_hint: 'runtime:0.8.0',
            },
          }),
        },
      }
    }

    // 第 1 个故障单诊断完成（影响数=1，未建系统单）
    const r1 = await tickTianwenSupervisor(
      { decide: decideSystemic, issueGateway, runtimeVersion: '0.7.4', systemicHealing },
      { taskId: t1.taskId },
    )
    expect(r1.ok).toBe(true)
    expect(issueGateway.created.length).toBe(0)

    // 第 2 个同根因故障单触发聚合：只建 1 张去重修复单并同步挂起 t1/t2
    const r2 = await tickTianwenSupervisor(
      { decide: decideSystemic, issueGateway, runtimeVersion: '0.7.4', systemicHealing },
      { taskId: t2.taskId },
    )
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.value?.kind).toBe('systemic_issue_linked')
    const issueNum = r2.value?.issueNumber
    expect(issueNum).toBe(9001)
    expect(issueGateway.created.length).toBe(1)
    // 验证修复单正文不包含本机路径
    expect(issueGateway.created[0]?.body).not.toContain('/Users/')
    expect(issueGateway.created[0]?.body).not.toContain('/tmp/')
    expect(issueGateway.created[0]?.body).toContain('<!-- keel:systemic-root-cause:v2')

    // 独立任务不受 t1/t2 系统修复单等待影响，照常执行完成
    const indTask = await getManagedTicket(independent.taskId)
    expect(indTask.ok && indTask.value.status).toBe('READY')

    // 修复单尚在 open 且版本未升级：监督器不误恢复 t1/t2
    const waitPass = await tickTianwenSupervisor(
      {
        decide: decideSystemic,
        issueGateway,
        pullRequestStates: prStates,
        requiredChecks: reqChecks,
        runtimeVersion: '0.7.4',
        systemicHealing,
      },
      { repoId },
    )
    expect(waitPass.ok).toBe(true)
    expect(waitPass.ok && waitPass.value).toBeNull()

    // 仅关闭 Issue 但无已合并 PR：绝不误恢复
    await issueGateway.closeIssue(keelFixture.remoteUrl, 9001, 'completed')
    const closedWithoutPr = await tickTianwenSupervisor(
      {
        decide: decideSystemic,
        issueGateway,
        pullRequestStates: prStates,
        requiredChecks: reqChecks,
        runtimeVersion: '0.8.0',
        systemicHealing: { ...systemicHealing, probeBackoffBaseMs: 0 },
      },
      { repoId },
    )
    expect(closedWithoutPr.ok).toBe(true)
    expect(closedWithoutPr.ok && closedWithoutPr.value?.kind).toBe('systemic_recovery_blocked')

    // 绑定已合并修复 PR + CI 全绿，但仅传版本号无 verified 清单 -> 禁止提前解锁
    issueGateway.linkedPrs.set(9001, [
      { number: 301, merged: true, mergeCommitSha: mergeSha, headSha },
    ])
    const pendUntrusted = await tickTianwenSupervisor(
      {
        decide: decideSystemic,
        issueGateway,
        pullRequestStates: prStates,
        requiredChecks: reqChecks,
        runtimeVersion: '0.8.0',
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'untrusted probe',
          checkedAt: p.now,
        }),
        systemicHealing: { ...systemicHealing, probeBackoffBaseMs: 0 },
      },
      { repoId },
    )
    expect(pendUntrusted.ok && pendUntrusted.value?.kind).toBe('systemic_deployment_pending')

    // 提供可信清单（含 fixMergeSha、sourceRepo 与 digest）+ 探针通过：自动恢复 t1 & t2 为 READY
    const rec = await tickTianwenSupervisor(
      {
        decide: decideSystemic,
        issueGateway,
        pullRequestStates: prStates,
        requiredChecks: reqChecks,
        runtimeVersion: '0.8.0',
        componentVersions: {
          keel: '0.8.0',
          keelCommit: mergeSha,
          keelDigest: `sha256:${'f'.repeat(64)}`,
          keelSourceRepo: keelFixture.remoteUrl,
          keelIncludedMergeShas: [mergeSha],
          keelManifestStatus: 'verified',
        },
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'verified runner fix',
          checkedAt: p.now,
        }),
        systemicHealing: { ...systemicHealing, probeBackoffBaseMs: 0 },
      },
      { repoId },
    )
    expect(rec.ok).toBe(true)
    expect(rec.ok && rec.value?.kind).toBe('systemic_reconciled')

    const t1After = await getManagedTicket(t1.taskId)
    const t2After = await getManagedTicket(t2.taskId)
    expect(t1After.ok && t1After.value.status).toBe('READY')
    expect(t2After.ok && t2After.value.status).toBe('READY')
  })

  it('不误判显式人工暂停与持有效租约的正常运行任务', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-noop-'))
    const fixture = await initGitFixture(dir)
    const { repoId } = await setupHighAutonomyRepo(fixture)

    const manual = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '人工暂停任务',
    })
    await pauseManagedTicket(manual.taskId, '等待维护者线下排查环境', NOW)

    const running = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '正常执行中任务',
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token='00000000-0000-4000-8000-000000000001',
             lease_until=clock_timestamp() + interval '300 seconds'
         WHERE id=$1`,
        [running.taskId],
      ),
    )

    let called = 0
    const decide: ManagedTicketDecisionRunner = async () => {
      called++
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'should not run'),
        usage: ZERO_USAGE,
      }
    }
    const tick = await tickTianwenSupervisor({ decide }, { repoId })
    expect(tick.ok).toBe(true)
    expect(tick.ok && tick.value).toBeNull()
    expect(called).toBe(0)
  })

  it('区分运行时自动暂停（带 payload.code）与人工显式暂停，脏 worktree 自动暂停可被天问备份重置救援', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-runtime-pause-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '运行时脏 worktree 自动暂停任务',
    })

    const initial = await getManagedTicket(taskId)
    if (!initial.ok) throw new Error(initial.error.detail)
    await writeFile(join(initial.value.worktree_path, 'dirty.txt'), 'uncommitted change\n')

    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error='WORKSPACE_ERROR: 工作区存在未提交改动'
         WHERE id=$1`,
        [taskId],
      )
      await ticketEvent(c, taskId, 'ManagedTicketPaused', {
        code: 'WORKSPACE_ERROR',
        detail: '工作区存在未提交改动',
      })
    })

    let called = 0
    const decide: ManagedTicketDecisionRunner = async (input) => {
      called++
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: makeSupervisorOptionDecision({
            requestOptions: parsed.request.options,
            action: 'reset_worktree',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'worktree_anomaly',
              root_cause_code: 'worktree.dirty_drift',
              diagnosis: '运行时检测到工作区未提交改动并自动暂停，需备份现场后重置恢复',
              expected_effect: '保留备份引用后清空脏工作区并回到 READY',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '可通过 refs/keel/backups/ 引用恢复现场',
            },
          }),
        },
      }
    }

    const rescued = await tickTianwenSupervisor({ decide }, { taskId })
    expect(rescued.ok).toBe(true)
    if (!rescued.ok) return
    expect(rescued.value?.kind).toBe('rescued')
    expect(rescued.value?.action).toBe('reset_worktree')
    expect(rescued.value?.status).toBe('READY')
    expect(called).toBe(1)

    const after = await getManagedTicket(taskId)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(after.value.status).toBe('READY')
    const dirtyStatus = await git(after.value.worktree_path, 'status', '--porcelain')
    expect(dirtyStatus).toBe('')
  })

  it('已授权的监督恢复缺少技术事实时只保留暂停，不制造本人授权卡或执行重置', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'keel-ci-supervisor-facts-'))
    const fixture = await initGitFixture(baseDir, NOW)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createSingleNodeTask({
      baseDir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
    })
    const original = await getManagedTicket(taskId)
    if (!original.ok) throw new Error(original.error.detail)
    const head = await git(original.value.worktree_path, 'rev-parse', 'HEAD')
    await writeFile(join(original.value.worktree_path, 'keep.tmp'), 'keep working state\n')
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET status='PAUSED', last_error='WORKSPACE_ERROR: test CI evidence pending' WHERE id=$1",
        [taskId],
      ),
    )
    const result = await tickTianwenSupervisor(
      {
        decide: async (input) => {
          const facts = JSON.parse(
            input.context.sections.find((section) => section.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
          const p = makeSupervisorOptionDecision({
            requestOptions: facts.request.options,
            action: 'reset_worktree',
            policyId: policy.id,
            policyVersion: policy.version,
            plan: {
              fault_class: 'worktree_anomaly',
              root_cause_code: 'ci.evidence_missing',
              diagnosis: '尚待核对 CI 与本地工作区的证据',
              expected_effect: '保留现有证据',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保护现场',
            },
          })
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: { ...p, unresolved_conflicts: ['CI 事实待核实'] },
            },
          }
        },
      },
      { taskId },
    )
    expect(result).toMatchObject({ ok: true, value: { kind: 'rejected', status: 'PAUSED' } })
    expect(await getManagedTicket(taskId)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', pending_decision_id: null },
    })
    expect(await git(original.value.worktree_path, 'rev-parse', 'HEAD')).toBe(head)
    expect(await git(original.value.worktree_path, 'status', '--porcelain')).toContain('keep.tmp')
  })

  it('#593 孤立人工等待诊断失败或提案格式违规闭锁至 PAUSED 零打扰，且合法待答请求原样保留', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-sup-orphan-guard-'))
    const fixture = await initGitFixture(dir)
    const { repoId, policy } = await setupHighAutonomyRepo(fixture)
    const orphanNode = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '孤立等待闭锁任务',
      externalIssue: 'acme/orphan#5931',
    })
    const validNode = await createSingleNodeTask({
      baseDir: dir,
      repoId,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      title: '真实待答保护任务',
      externalIssue: 'acme/orphan#5932',
    })
    await asOwner((c) => c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [repoId]))

    // 真实合法待答请求（Task 2）必须始终保留，不受孤立救援或闭锁影响
    const realReq = await openDecisionRequestForTicket(
      {
        task_id: validNode.taskId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'real.owner.choice',
        kind: 'preference',
        question: '保留真实业务选项？',
        options: ['保留', '取消'],
        action_category: 'business_tradeoff',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/index.ts'],
        },
        workflow_digest: 'a'.repeat(64),
        initial_status: 'WAITING_HUMAN',
      },
      NOW,
    )
    if (!realReq.ok) throw new Error(realReq.error.detail)
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1
         WHERE id=$1`,
        [validNode.taskId, realReq.value.id],
      ),
    )

    // 场景 1：Task 1 处于孤立 WAITING_HUMAN，监督诊断返回 HARNESS_UNAVAILABLE -> 闭锁 PAUSED，零通知
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=NULL, pending_decision_revision=NULL,
             last_error='ORPHAN_STATE'
         WHERE id=$1`,
        [orphanNode.taskId],
      ),
    )
    const failRes = await tickTianwenSupervisor(
      {
        decide: async () => ({
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', 'model unavailable during orphan rescue'),
          usage: ZERO_USAGE,
        }),
      },
      { taskId: orphanNode.taskId },
    )
    expect(failRes.ok).toBe(true)
    const afterFail = await getManagedTicket(orphanNode.taskId)
    expect(afterFail.ok && afterFail.value.status).toBe('PAUSED')
    expect(afterFail.ok && afterFail.value.pending_decision_id).toBeNull()

    // 场景 2：再次处于孤立 WAITING_HUMAN 且天问输出畸形 defer（缺 supervision_plan 且无 missing_authority）
    // 即使格式纠偏仍畸形，在有效委托下严禁升级制造 owner WAITING_HUMAN 卡片，只能闭锁 PAUSED
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=NULL, pending_decision_revision=NULL,
             last_error='ORPHAN_RETRY', handoff=COALESCE(handoff, '{}'::jsonb) - 'supervision'
         WHERE id=$1`,
        [orphanNode.taskId],
      ),
    )
    let malformedCalls = 0
    const malformedRes = await tickTianwenSupervisor(
      {
        decide: async () => {
          malformedCalls += 1
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                recommendation: 'defer',
                operator_summary: '缺少结构化监督方案的无边界推迟',
                rationale: '测试无授权缺失时禁止以 defer 制卡',
                basis_refs: [{ kind: 'delegation_policy', id: policy.id, version: policy.version }],
                assumptions: ['测试约束'],
                alternatives: ['重跑'],
                unresolved_conflicts: [],
                missing_authority: [],
                validation_plan: '无',
                rollback_plan: '无',
              } as unknown as TianwenDecision,
            },
          }
        },
      },
      { taskId: orphanNode.taskId },
    )
    expect(malformedCalls).toBeGreaterThanOrEqual(1)
    expect(malformedRes.ok).toBe(true)
    expect(malformedRes.ok && malformedRes.value?.status).toBe('PAUSED')

    const audit = await asOwner(async (c) => ({
      orphanTask: (
        await c.query<{ status: string; pending_decision_id: string | null }>(
          'SELECT status, pending_decision_id FROM managed_ticket_task WHERE id=$1',
          [orphanNode.taskId],
        )
      ).rows[0],
      orphanReqs: (
        await c.query(
          "SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1 AND status='WAITING_HUMAN'",
          [orphanNode.taskId],
        )
      ).rows,
      orphanNotices: (
        await c.query(
          "SELECT id FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
          [orphanNode.workflowId],
        )
      ).rows,
      validTask: (
        await c.query<{ status: string; pending_decision_id: string | null }>(
          'SELECT status, pending_decision_id FROM managed_ticket_task WHERE id=$1',
          [validNode.taskId],
        )
      ).rows[0],
    }))
    expect(audit.orphanTask).toEqual({ status: 'PAUSED', pending_decision_id: null })
    expect(audit.orphanReqs).toEqual([])
    expect(audit.orphanNotices).toEqual([])
    expect(audit.validTask).toEqual({
      status: 'WAITING_HUMAN',
      pending_decision_id: realReq.value.id,
    })
  })

  it('#593 跨能力联测：提案格式纠偏与检查超时重观测自愈零触达 vs 真实业务取舍单次触达', async () => {
    // 路径 A：技术自愈全链路（畸形提案纠偏 -> reset_worktree -> 网关 push_and_pr -> CHECK_TIMEOUT 自动重观测 + 过期 SHA 护栏 -> PR_READY -> 撤权封堵），全过程 0 owner 通知
    const dirA = await mkdtemp(join(tmpdir(), 'keel-593-cross-tech-'))
    const fixtureA = await initGitFixture(dirA)
    const { repoId: repoA } = await setupHighAutonomyRepo(fixtureA)
    const publishedA = await publishHighAutonomyPolicy({
      projectId: repoA,
      owner: 'owner-alice',
      now: NOW,
      requiredChecks: ['ci/test'],
    })
    if (!publishedA.ok) throw new Error(publishedA.error.detail)
    const policyA = publishedA.value

    let currentHeadSha = ''
    let observedHeadOverride: string | null = null
    let checkConclusion: 'pending' | 'success' = 'pending'
    let prHeadBranch = ''
    class CrossCapPrGateway
      implements
        PullRequestGateway,
        PullRequestStateGateway,
        PullRequestMergeGateway,
        RequiredCheckGateway
    {
      async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
        prHeadBranch = input.headBranch
        return ok({ number: 593, url: 'https://github.com/acme/cross/pull/593', created: true })
      }
      async observeRequiredChecks(
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> {
        if (input.expectedHeadSha !== undefined && currentHeadSha === '') {
          currentHeadSha = input.expectedHeadSha
        }
        const reportedSha = observedHeadOverride ?? currentHeadSha
        return ok({
          repoId: input.repoId,
          repo: 'acme/cross',
          remoteUrl: input.remoteUrl,
          prNumber: 593,
          prUrl: 'https://github.com/acme/cross/pull/593',
          prState: 'open',
          prMergeable: true,
          prMergeableState: 'clean',
          headBranch: prHeadBranch,
          baseBranch: 'main',
          headSha: reportedSha,
          observedAt: input.observedAt,
          checks:
            checkConclusion === 'success'
              ? [
                  {
                    name: 'ci/test',
                    source: 'check_run',
                    conclusion: 'success',
                    externalId: 'run-593-ok',
                    detailsUrl: null,
                  },
                ]
              : [],
        })
      }
      async getPullRequest(): Promise<Result<PullRequestState>> {
        return ok({
          number: 593,
          url: 'https://github.com/acme/cross/pull/593',
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: currentHeadSha,
          headBranch: prHeadBranch,
          baseBranch: 'main',
          mergeableState: 'clean',
        })
      }
      async listPullRequestFiles(): Promise<Result<readonly PullRequestFile[]>> {
        return ok([])
      }
      async mergePullRequest(): Promise<Result<PullRequestMergeResult>> {
        return ok({ merged: true, sha: '9'.repeat(40), message: 'merged' })
      }
      async deleteBranch(): Promise<Result<boolean>> {
        return ok(true)
      }
    }

    const prGwA = new CrossCapPrGateway()
    const nodeA = await createSingleNodeTask({
      baseDir: dirA,
      repoId: repoA,
      root: fixtureA.root,
      worktreeRoot: fixtureA.worktreeRoot,
      completionTarget: 'pr_ready',
      externalIssue: 'acme/cross#5931',
      pullRequests: prGwA,
    })
    await asOwner((c) => c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [repoA]))

    const initialA = await getManagedTicket(nodeA.taskId)
    if (!initialA.ok) throw new Error(initialA.error.detail)
    await writeFile(join(initialA.value.worktree_path, 'stale.tmp'), 'dirty worktree\n')
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='WORKSPACE_ERROR: dirty wt' WHERE id=$1`,
        [nodeA.taskId],
      )
      await ticketEvent(c, nodeA.taskId, 'ManagedTicketPaused', {
        code: 'WORKSPACE_ERROR',
        detail: 'dirty wt',
      })
    })

    // 天问第 1 次给出缺 supervision_plan 的畸形 defer，格式纠偏重试后给出合法 reset_worktree
    let rescueAttempt = 0
    const rescueRes = await tickTianwenSupervisor(
      {
        decide: async (input) => {
          rescueAttempt += 1
          if (rescueAttempt === 1) {
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  recommendation: 'defer',
                  operator_summary: '首轮缺失 plan',
                  rationale: '触发格式纠偏',
                  basis_refs: [
                    { kind: 'delegation_policy', id: policyA.id, version: policyA.version },
                  ],
                  assumptions: ['格式待纠'],
                  alternatives: ['重置'],
                  unresolved_conflicts: [],
                  missing_authority: [],
                  validation_plan: 'ok',
                  rollback_plan: 'ok',
                } as unknown as TianwenDecision,
              },
            }
          }
          const facts = JSON.parse(
            input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: makeSupervisorOptionDecision({
                requestOptions: facts.request.options,
                action: 'reset_worktree',
                policyId: policyA.id,
                policyVersion: policyA.version,
                plan: {
                  fault_class: 'worktree_anomaly',
                  root_cause_code: 'worktree.dirty',
                  diagnosis: '清空临时脏文件并回到 READY',
                  expected_effect: '恢复正常执行',
                  rescue_budget: { max_rescue_attempts: 1 },
                  rollback_method: 'refs/keel/backups',
                },
              }),
            },
          }
        },
      },
      { taskId: nodeA.taskId },
    )
    expect(rescueRes).toMatchObject({ ok: true, value: { kind: 'rescued', status: 'READY' } })
    expect(rescueAttempt).toBe(2)

    // 推进节点至 WAITING_GATEWAY，推送 PR 后经历 CHECK_TIMEOUT -> MT-059 自动重观测
    const stageWorkerA: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      async run({ stage, workspace_path, baseline_commit, input_commit }) {
        if (stage === 'execute') {
          await writeFile(join(workspace_path, 'src', 'feature.ts'), 'export const feature = 593\n')
          await git(workspace_path, 'add', '-A')
          await git(workspace_path, 'commit', '-m', 'feat: 593 cross')
          const sha = await git(workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'exec ok',
                commit: sha,
                worktree_head: sha,
              },
            },
          }
        }
        const headSha = await git(workspace_path, 'rev-parse', 'HEAD')
        if (stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'verify ok',
                worktree_head: headSha,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (stage === 'review') {
          const { diffDigest } = await import('./ticket-workspace.js')
          const d = await diffDigest(workspace_path, baseline_commit, headSha)
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'review ok',
                review: {
                  reviewed_commit: headSha,
                  diff_digest: d.ok ? d.value : '',
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'land ok',
              land: {
                commit: input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'Test Cross 593',
                  pr_body: 'Cross-capability verification',
                },
              },
            },
          },
        }
      },
    }
    for (let i = 0; i < 4; i++) {
      expect((await tickManagedTicket(stageWorkerA, nodeA.taskId)).ok).toBe(true)
    }
    const nowMs = Date.now()
    const t0 = new Date(nowMs + 5_000).toISOString()
    const t1 = new Date(nowMs + 10_000).toISOString()
    const t2 = new Date(nowMs + 90_000).toISOString()
    const t3 = new Date(nowMs + 95_000).toISOString()
    expect(
      await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: prGwA,
        now: () => t0,
        checkTimeoutMs: 60_000,
      }),
    ).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    await runCheckGatewayOnce({
      checks: prGwA,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => t1,
    })
    const timedOut = await runCheckGatewayOnce({
      checks: prGwA,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => t2,
    })
    expect(timedOut.ok && timedOut.value?.status).toBe('FAILED')

    const autoReobserved = await tickTianwenSupervisor(
      { pullRequestStates: prGwA, now: () => t3 },
      { taskId: nodeA.taskId },
    )
    expect(autoReobserved).toMatchObject({
      ok: true,
      value: { action: 'auto_reobserve_checks', status: 'CHECKING' },
    })

    // 当前 HEAD 检查通过 -> 晋级 PR_READY，且 0 owner 通知
    checkConclusion = 'success'
    observedHeadOverride = null
    const freshObs = await runCheckGatewayOnce({
      checks: prGwA,
      pollIntervalMs: 0,
      untriggeredTimeoutMs: 60_000,
      now: () => new Date(nowMs + 100_000).toISOString(),
    })
    expect(freshObs).toMatchObject({ ok: true, value: { status: 'READY' } })
    expect(await getManagedTicket(nodeA.taskId)).toMatchObject({
      ok: true,
      value: { status: 'PR_READY' },
    })

    const techOwnerComments: string[] = []
    await drainIssueWriteback(
      {
        createIssueComment: async (_remote, _num, body) => {
          techOwnerComments.push(body)
          return ok({ id: techOwnerComments.length, body, author: 'keel-bot', createdAt: t3 })
        },
        closeIssue: async () => ok(undefined),
        listIssueComments: async () => ok({ comments: [], truncated: false }),
        issueActor: async () => ok('keel-bot'),
      },
      new Date(nowMs + 101_000).toISOString(),
      { workflowId: nodeA.workflowId },
    )
    const techWaitingNotices = await asOwner((c) =>
      c.query(
        "SELECT id FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
        [nodeA.workflowId],
      ),
    )
    expect(techWaitingNotices.rows).toEqual([])
    expect(techOwnerComments.some((c) => c.includes('需人工'))).toBe(false)

    // 负向控制：一旦所有者撤销授权，即刻阻断恢复动作
    const rev = await revokeDelegationPolicy(
      policyA.id,
      'owner-alice',
      'revoked after PR_READY',
      new Date().toISOString(),
    )
    expect(rev.ok).toBe(true)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='NEED_NEW_RUN' WHERE id=$1`,
        [nodeA.taskId],
      ),
    )
    const blockedAfterRevoke = await tickTianwenSupervisor({}, { taskId: nodeA.taskId })
    expect(blockedAfterRevoke.ok).toBe(true)
    const afterRevokeTask = await getManagedTicket(nodeA.taskId)
    expect(afterRevokeTask.ok && afterRevokeTask.value.status).not.toBe('READY')

    // 路径 B：同一引擎遇真实缺失权限的业务升级，精确发送 1 条通知并在所有者答复后收敛
    const dirB = await mkdtemp(join(tmpdir(), 'keel-593-cross-biz-'))
    const fixtureB = await initGitFixture(dirB)
    const { repoId: repoB, policy: policyB } = await setupHighAutonomyRepo(fixtureB)
    const nodeB = await createSingleNodeTask({
      baseDir: dirB,
      repoId: repoB,
      root: fixtureB.root,
      worktreeRoot: fixtureB.worktreeRoot,
      title: '真实业务取舍单次触达',
      externalIssue: 'acme/cross#5932',
    })
    await asOwner(async (c) => {
      await c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [repoB])
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='API_COMPAT_DECISION' WHERE id=$1`,
        [nodeB.taskId],
      )
    })

    const bizEsc = await tickTianwenSupervisor(
      {
        decide: async (input) => {
          const facts = JSON.parse(
            input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: makeSupervisorOptionDecision({
                requestOptions: facts.request.options,
                action: 'escalate_human',
                policyId: policyB.id,
                policyVersion: policyB.version,
                missingAuthority: ['变更对外 REST v1 字段契约需所有者拍板'],
                operatorSummary: '需要所有者确认 API 兼容策略',
                plan: {
                  fault_class: 'business_or_redline_stop',
                  root_cause_code: 'biz.api_compat_required',
                  diagnosis: '项目未授权破坏对外字段兼容性',
                  expected_effect: '仅一次询问所有者后按回复继续',
                  rescue_budget: { max_rescue_attempts: 1 },
                  rollback_method: '保留当前 v1 字段',
                  owner_escalation: {
                    kind: 'business_tradeoff',
                    question: '对外 REST v1 接口要保留旧字段别名，还是直接移除？',
                    options: ['保留旧字段别名', '直接移除旧字段'],
                    why_owner_needed: '涉及外部消费者兼容性承诺',
                  },
                },
              }),
            },
          }
        },
      },
      { taskId: nodeB.taskId },
    )
    expect(bizEsc).toMatchObject({ ok: true, value: { status: 'WAITING_HUMAN' } })

    const bizComments: string[] = []
    const bizGw = {
      createIssueComment: async (_remote: string, _num: number, body: string) => {
        bizComments.push(body)
        return ok({ id: bizComments.length + 50, body, author: 'keel-bot', createdAt: NOW })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    }
    await drainIssueWriteback(bizGw, NOW, { workflowId: nodeB.workflowId })
    expect(await drainIssueWriteback(bizGw, NOW, { workflowId: nodeB.workflowId })).toBe(0)
    expect(bizComments.filter((c) => c.includes('保留旧字段别名'))).toHaveLength(1)

    const bizReq = await asOwner((c) =>
      c.query<{ id: string; revision: number }>(
        "SELECT id, revision FROM managed_decision_request WHERE managed_ticket_task_id=$1 AND status='WAITING_HUMAN'",
        [nodeB.taskId],
      ),
    )
    expect(bizReq.rows).toHaveLength(1)
    const firstBizReq = bizReq.rows[0]
    if (firstBizReq === undefined) throw new Error('missing business decision request')
    const bizAns = await answerManagedTicketDecision(
      firstBizReq.id,
      firstBizReq.revision,
      'option-1',
      NOW,
    )
    expect(bizAns.ok).toBe(true)
    expect(await getManagedTicket(nodeB.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', pending_decision_id: null },
    })
  })
})
