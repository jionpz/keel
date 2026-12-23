/**
 * Issue #680 隔离回放回归测试（无模型调用、真实 PostgreSQL + 真实 Git 工作树 + 假网关）：
 *   1. 写前 PR 读取超时 / 429 限流：首轮合并调用数为 0，动作记录 dispatch_phase='not_dispatched'
 *      并退避重排为 PENDING（撤销未用许可、不暂停任务、不重跑作者阶段）；退避到期恢复后重验全门禁
 *      并签发更高 fence 新许可，最终最多合并 1 次至 MERGED；
 *   2. 远端已合并但响应中断并重启（以及 EXECUTING 租约过期）：先只读观测确认同一 PR/head/merge_sha
 *      后结算 SUCCEEDED/MERGED，合并调用不增加；
 *   3. 派发边界崩溃（无阶段与 dispatch_started）、对账仍未知、旧记录无 dispatch_phase、撤权与提交漂移：
 *      绝不以缺证推断未写入，绝不盲重发或误记成功，旧记录维持保守只读对账；
 *   4. 校验许可、代次、fencing_token、幂等键与精确 SHA 约束及调用计数记录。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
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
import { asOwner, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { reconcileUncertainActions, runActionGatewayOnce } from './action-gateway.js'
import {
  expireExecutingActions,
  getActionIntent,
  getActionOutbox,
  getExecutionPermit,
  getManagedActionTask,
} from './action-store.js'
import { recordDelegationPolicy, revokeDelegationPolicy } from './decision-store.js'
import { legacyDirectAttempt, readDirectMergeDispatchPhase } from './merge-attempt-mode.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-20T10:00:00.000Z'
const MERGE_SHA = '8'.repeat(40)

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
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

function mergePolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'merge-policy-680',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-and-pr',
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
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, 'base:main'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 5 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-12-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class FakeDirectMergeGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly getPrCalls: PullRequestStateInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  headSha = ''
  headBranch = ''
  prNumber = 680
  prUrl = 'https://github.com/acme/widget/pull/680'
  merged = false
  closed = false
  mergeSha: string | null = null
  getPrErrorQueue: ReturnType<typeof makeError>[] = []
  mergeHandler: ((input: PullRequestMergeInput) => Promise<Result<PullRequestMergeResult>>) | null =
    null

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    this.headBranch = input.headBranch
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      created: this.createCalls.length === 1,
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.headSha = input.expectedHeadSha ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: this.merged || this.closed ? 'closed' : 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: this.headSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `cr-${this.headSha.slice(0, 8)}`,
          detailsUrl: 'https://github.com/acme/widget/runs/680',
        },
      ],
    })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    this.getPrCalls.push(input)
    const nextErr = this.getPrErrorQueue.shift()
    if (nextErr !== undefined) return err(nextErr)
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.merged || this.closed ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? NOW : null,
      mergeSha: this.mergeSha,
      closedAt: this.merged || this.closed ? NOW : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    if (this.mergeHandler !== null) {
      return this.mergeHandler(input)
    }
    this.merged = true
    this.mergeSha = MERGE_SHA
    return ok({
      merged: true,
      sha: MERGE_SHA,
      message: 'Pull Request successfully merged',
    })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async listPullRequestFiles(
    _input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    return ok([])
  }
}

async function seedQueuedDirectMerge() {
  const base = await mkdtemp(join(tmpdir(), 'keel-680-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'README.md'), '# base\n')
  await writeFile(join(root, 'src', 'index.ts'), 'export const v = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
         elevated_review,elevated_review_passes,autonomy_preset
       ) VALUES($1,'github',$2,'main',$3,'comment','squash',true,NULL,30,'off',1,'high_autonomy')`,
      [repoId, remoteUrl, root],
    ),
  )
  const policy = mergePolicy(repoId, remoteUrl)
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '区分写前暂态与未知回执', {
    scopePaths: ['src'],
    worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)

  const stageWorker: ManagedTicketWorker = {
    harness: 'pi',
    toolInventory: [
      'read',
      'grep',
      'find',
      'ls',
      'edit',
      'write',
      'bash',
      'Agent',
      'web_search',
      'fetch_content',
    ],
    run: async (input) => {
      if (input.stage === 'execute') {
        const full = join(input.workspace_path, 'src', 'index.ts')
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, 'export const v = 2\n')
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', 'feat: update module')
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'updated module',
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        const output = 'ok'
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'verified',
              worktree_head: input.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(output),
                  output_excerpt: output,
                },
              ],
            },
          },
        }
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(
          input.workspace_path,
          input.baseline_commit,
          input.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              obligation_verifications: fixtureReviewEvidence(input.context),
              status: 'completed' as const,
              summary: 'reviewed',
              review: {
                reviewed_commit: input.input_commit,
                diff_digest: digest.value,
                findings: [],
              },
            },
          },
        }
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'land',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'Direct Merge Preflight Replay',
                pr_body: 'Replay PR body',
              },
            },
          },
        },
      }
    },
  }

  const gateway = new FakeDirectMergeGateway()
  const workflowWorker: ManagedWorkflowWorker = {
    ...stageWorker,
    pullRequests: gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 30, tokens_out: 10, cost_usd: 0.005, cost_basis: 'billed' as const },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-680-1',
              title: 'Direct Merge Preflight Replay',
              size: 'XS',
              depends_on: [],
              scope_paths: ['src'],
              acceptance: ['direct merge succeeds once'],
            },
          ],
        },
      },
    }),
  }

  const workflowId = created.value
  for (let i = 0; i < 12; i += 1) {
    const step = await tickManagedWorkflow(workflowWorker, workflowId)
    if (!step.ok) throw step.error
    if (step.value?.status === 'WAITING_GATEWAY') break
  }

  const taskRow = (
    await asOwner((c) =>
      c.query<{ id: string; worktree_path: string }>(
        `SELECT t.id, t.worktree_path
         FROM managed_ticket_task t
         JOIN managed_workflow_node n ON n.ticket_task_id = t.id
         WHERE n.workflow_id = $1
         LIMIT 1`,
        [workflowId],
      ),
    )
  ).rows[0]
  if (taskRow === undefined) throw new Error('missing task row')

  const pushed = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: gateway,
    now: () => NOW,
  })
  if (!pushed.ok || pushed.value?.status !== 'SUCCEEDED') {
    throw new Error(`push failed: ${JSON.stringify(pushed)}`)
  }
  const headSha = await git(taskRow.worktree_path, 'rev-parse', 'HEAD')
  gateway.headSha = headSha

  const observed = await observeThenEvaluateDelivery(
    { checks: gateway, now: () => NOW },
    { pullRequestStates: gateway },
  )
  if (!observed.ok || observed.value?.status !== 'READY') {
    throw new Error(`checks failed: ${JSON.stringify(observed)}`)
  }
  const queued = await evaluateAndQueueMergeForReadyTicket({
    pullRequestStates: gateway,
    now: () => NOW,
  })
  if (!queued.ok) throw queued.error

  const mergeOutboxRow = (
    await asOwner((c) =>
      c.query<{ id: string; action_intent_id: string }>(
        `SELECT o.id, o.action_intent_id
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id = $1 AND i.action = 'merge_pr'
         ORDER BY o.created_at DESC
         LIMIT 1`,
        [taskRow.id],
      ),
    )
  ).rows[0]
  if (mergeOutboxRow === undefined) throw new Error('missing merge outbox')

  const authorStageCount = (
    await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_stage WHERE task_id=$1`,
        [taskRow.id],
      ),
    )
  ).rows[0]?.cnt

  return {
    repoId,
    remoteUrl,
    workflowId,
    taskId: taskRow.id,
    worktreePath: taskRow.worktree_path,
    headSha,
    policy,
    gateway,
    mergeOutboxId: mergeOutboxRow.id,
    mergeIntentId: mergeOutboxRow.action_intent_id,
    initialStageCount: authorStageCount ?? 0,
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

it('1. 写前 PR 读取超时与 429 限流：首轮 0 合并调用、退避重排为 PENDING、恢复后重验并仅合并 1 次', async () => {
  const env = await seedQueuedDirectMerge()
  const rateLimitNotBefore = plusMs(NOW, 90_000)
  env.gateway.getPrErrorQueue.push(makeError('HARNESS_UNAVAILABLE', 'preflight PR read timeout'), {
    ...makeError('HARNESS_UNAVAILABLE', 'GitHub secondary rate limit 429'),
    rateLimit: {
      provider: 'github',
      status: 429,
      basis: 'retry_after',
      notBeforeMs: Date.parse(rateLimitNotBefore),
    },
    operationalFact: {
      provider: 'github',
      category: 'rate_limited',
      httpStatus: 429,
      retryNotBeforeMs: Date.parse(rateLimitNotBefore),
      remoteEffectUnknown: true,
    },
  })

  const deps = {
    push: new GitCliPushGateway(null),
    pullRequests: env.gateway,
    pullRequestStates: env.gateway,
    pullRequestMerge: env.gateway,
  }

  // 第 1 轮：写前超时 -> 0 合并调用，PENDING + dispatch_phase=not_dispatched + 旧 permit 撤销 + 任务保持 MERGING
  const r1 = await runActionGatewayOnce({ ...deps, now: () => NOW })
  expect(r1).toMatchObject({ ok: true, value: { outboxId: env.mergeOutboxId, status: 'PENDING' } })
  expect(env.gateway.mergeCalls).toHaveLength(0)

  const ob1 = await getActionOutbox(env.mergeOutboxId)
  const intent = await getActionIntent(env.mergeIntentId)
  if (ob1 === null || intent === null) throw new Error('missing outbox/intent')
  expect(readDirectMergeDispatchPhase({ outbox: ob1, intent })).toBe('not_dispatched')
  expect(ob1.result).toMatchObject({
    merge_attempt: { preflight_failures: 1 },
    operational_fact: { remoteEffectUnknown: false },
  })
  expect(ob1.permit_id).not.toBeNull()
  const permit1 = await getExecutionPermit(ob1.permit_id ?? '')
  expect(permit1?.status).toBe('REVOKED')
  expect((await getManagedActionTask(env.taskId))?.status).toBe('MERGING')

  // 退避到期前不抢跑
  const beforeDue = await runActionGatewayOnce({ ...deps, now: () => plusMs(NOW, 5_000) })
  expect(beforeDue).toEqual(ok(null))
  expect(env.gateway.mergeCalls).toHaveLength(0)

  // 第 2 轮：写前 429 限流（带 Retry-After） -> 仍 0 合并调用，尊重更晚的 rateLimit.notBeforeMs
  const t2 = plusMs(NOW, 20_000)
  const r2 = await runActionGatewayOnce({ ...deps, now: () => t2 })
  expect(r2).toMatchObject({ ok: true, value: { outboxId: env.mergeOutboxId, status: 'PENDING' } })
  expect(env.gateway.mergeCalls).toHaveLength(0)
  const ob2 = await getActionOutbox(env.mergeOutboxId)
  expect(ob2?.result).toMatchObject({
    merge_attempt: { preflight_failures: 2 },
    operational_fact: { remoteEffectUnknown: false },
  })
  expect(ob2?.fence).toBeGreaterThan(ob1.fence)
  expect(Date.parse(ob2?.next_attempt_at ?? '')).toBeGreaterThanOrEqual(
    Date.parse(rateLimitNotBefore),
  )
  const permit2 = await getExecutionPermit(ob2?.permit_id ?? '')
  expect(permit2?.status).toBe('REVOKED')
  expect(permit2?.fencing_token).toBeGreaterThan(permit1?.fencing_token ?? 0)

  // 限流窗口内不抢跑
  const duringRateLimit = await runActionGatewayOnce({
    ...deps,
    now: () => plusMs(rateLimitNotBefore, -10_000),
  })
  expect(duringRateLimit).toEqual(ok(null))

  // 第 3 轮：恢复后完整重验门禁、签发更高 fence 新许可并仅执行 1 次合并
  const t3 = plusMs(rateLimitNotBefore, 1_000)
  const r3 = await runActionGatewayOnce({ ...deps, now: () => t3 })
  expect(r3).toMatchObject({
    ok: true,
    value: { outboxId: env.mergeOutboxId, status: 'SUCCEEDED' },
  })
  expect(env.gateway.mergeCalls).toHaveLength(1)
  expect(env.gateway.mergeCalls[0]?.expectedHeadSha).toBe(env.headSha)
  const ob3 = await getActionOutbox(env.mergeOutboxId)
  expect(ob3?.fence).toBeGreaterThan(ob2?.fence ?? 0)
  expect(ob3?.result).toMatchObject({
    merge: {
      head_sha: env.headSha,
      merge_sha: MERGE_SHA,
    },
  })
  expect(
    (await getManagedTicket(env.taskId)).ok && (await getManagedActionTask(env.taskId))?.status,
  ).toBe('MERGED')
  // 未重跑任何无关作者阶段
  const finalStageCount = (
    await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_stage WHERE task_id=$1`,
        [env.taskId],
      ),
    )
  ).rows[0]?.cnt
  expect(finalStageCount).toBe(env.initialStageCount)
})

it('2. 远端已合并但响应中断并重启：先只读观测确认后结算，合并调用不增加', async () => {
  const env = await seedQueuedDirectMerge()
  env.gateway.mergeHandler = async () => {
    // 远端已完成合并，但响应丢失；紧接着的一次读取也模拟超时，触发 UNCERTAIN
    env.gateway.merged = true
    env.gateway.mergeSha = MERGE_SHA
    env.gateway.getPrErrorQueue.push(makeError('HARNESS_UNAVAILABLE', 'post-merge read timeout'))
    return err(makeError('HARNESS_UNAVAILABLE', 'merge response lost'))
  }

  const deps = {
    push: new GitCliPushGateway(null),
    pullRequests: env.gateway,
    pullRequestStates: env.gateway,
    pullRequestMerge: env.gateway,
  }
  const first = await runActionGatewayOnce({ ...deps, now: () => NOW })
  expect(first).toMatchObject({
    ok: true,
    value: { outboxId: env.mergeOutboxId, status: 'UNCERTAIN' },
  })
  expect(env.gateway.mergeCalls).toHaveLength(1)

  const ob = await getActionOutbox(env.mergeOutboxId)
  const intent = await getActionIntent(env.mergeIntentId)
  if (ob === null || intent === null) throw new Error('missing outbox/intent')
  expect(readDirectMergeDispatchPhase({ outbox: ob, intent })).toBe('dispatch_started')

  // 重启后只读对账：确认同一 PR、headSha 与 mergeSha 后直接结算 SUCCEEDED/MERGED，mergeCalls 仍为 1
  const reconciled = await reconcileUncertainActions({ ...deps, now: () => plusMs(NOW, 120_000) })
  expect(reconciled).toMatchObject({
    ok: true,
    value: [{ outboxId: env.mergeOutboxId, status: 'SUCCEEDED' }],
  })
  expect(env.gateway.mergeCalls).toHaveLength(1)
  expect((await getManagedActionTask(env.taskId))?.status).toBe('MERGED')
})

it('3. 派发边界崩溃、对账仍未知、旧记录无阶段、撤权与提交漂移均维持保守护栏', async () => {
  // 3a. 旧记录无 dispatch_phase（或 EXECUTING 刚写完未落 dispatch_started 即崩溃）：判定 unknown 并保守只读对账
  const legacyEnv = await seedQueuedDirectMerge()
  const legacyDeps = {
    push: new GitCliPushGateway(null),
    pullRequests: legacyEnv.gateway,
    pullRequestStates: legacyEnv.gateway,
    pullRequestMerge: legacyEnv.gateway,
  }
  // 模拟进程在 markActionExecuting 后、recordDirectMergeDispatchStarted 前崩溃（EXECUTING 无 dispatch_phase）
  const intent = await getActionIntent(legacyEnv.mergeIntentId)
  if (intent === null) throw new Error('missing intent')
  const syntheticPermit = {
    action_intent_id: intent.id,
    id: randomUUID(),
    fencing_token: 42,
  }
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO managed_execution_permit(
         id,action_intent_id,project_id,repo_id,action,authorization_kind,
         authorization_id,authorization_version,authorization_rule_id,authorization_digest,
         authorization_epoch,task_control_generation,budget,expected_sha,diff_digest,
         target_digest,required_checks,environment,idempotency_key,issued_at,expires_at,
         status,fencing_token
       ) VALUES(
         $1,$2,$3,$4,'merge_pr','delegation_policy',$5,1,'merge-pr',$12,0,0,'{}'::jsonb,
         $6,$7,$13,'["ci/test"]'::jsonb,'production',$8,$9,$10,'VALID',$11
       )`,
      [
        syntheticPermit.id,
        intent.id,
        intent.project_id,
        intent.repo_id,
        legacyEnv.policy.id,
        intent.head_sha,
        intent.diff_digest,
        `permit:legacy:${randomUUID()}`,
        NOW,
        plusMs(NOW, 60_000),
        syntheticPermit.fencing_token,
        'd'.repeat(64),
        '0'.repeat(64),
      ],
    )
    await c.query(
      `UPDATE managed_action_outbox SET status='LEASED', attempts=1, updated_at=$2 WHERE id=$1`,
      [legacyEnv.mergeOutboxId, NOW],
    )
    await c.query(
      `UPDATE managed_action_outbox
       SET status='EXECUTING', permit_id=$2, fence=$3, lease_until=$4, result=$5::jsonb, updated_at=$6
       WHERE id=$1`,
      [
        legacyEnv.mergeOutboxId,
        syntheticPermit.id,
        syntheticPermit.fencing_token,
        plusMs(NOW, 60_000),
        JSON.stringify(legacyDirectAttempt(syntheticPermit)),
        NOW,
      ],
    )
  })
  const expiredCount = await expireExecutingActions(plusMs(NOW, 61_000))
  expect(expiredCount).toBe(1)
  const crashedOb = await getActionOutbox(legacyEnv.mergeOutboxId)
  if (crashedOb === null) throw new Error('missing crashed outbox')
  expect(crashedOb.status).toBe('UNCERTAIN')
  expect((await getManagedActionTask(legacyEnv.taskId))?.status).toBe('PAUSED')
  expect(readDirectMergeDispatchPhase({ outbox: crashedOb, intent })).toBe('unknown')
  // 旧记录 result: null 同样保守判为 unknown
  expect(
    readDirectMergeDispatchPhase({
      outbox: { ...crashedOb, result: null },
      intent,
    }),
  ).toBe('unknown')

  // 对账期间 getPullRequest 仍超时 -> 保持 UNCERTAIN，0 合并调用，绝不推断未写入
  legacyEnv.gateway.getPrErrorQueue.push(makeError('HARNESS_UNAVAILABLE', 'reconcile timeout'))
  const stillUnknown = await reconcileUncertainActions({
    ...legacyDeps,
    now: () => plusMs(NOW, 120_000),
  })
  expect(stillUnknown).toMatchObject({
    ok: true,
    value: [{ outboxId: legacyEnv.mergeOutboxId, status: 'UNCERTAIN' }],
  })
  expect(legacyEnv.gateway.mergeCalls).toHaveLength(0)

  // 对账期间若远端 PR headSha 已漂移且未合并 -> fail-closed 为 FAILED，绝不盲重发或误记成功
  legacyEnv.gateway.headSha = 'a'.repeat(40)
  const driftedReconcile = await reconcileUncertainActions({
    ...legacyDeps,
    now: () => plusMs(NOW, 240_000),
  })
  expect(driftedReconcile).toMatchObject({
    ok: true,
    value: [{ outboxId: legacyEnv.mergeOutboxId, status: 'FAILED' }],
  })
  expect(legacyEnv.gateway.mergeCalls).toHaveLength(0)

  // 3b. 写前读暂态同时发生撤权 -> 直接 FAILED 并暂停，绝不重试或进入 UNCERTAIN
  const revokedEnv = await seedQueuedDirectMerge()
  revokedEnv.gateway.getPrErrorQueue.push(makeError('HARNESS_UNAVAILABLE', 'preflight timeout'))
  const originalGetPr = revokedEnv.gateway.getPullRequest.bind(revokedEnv.gateway)
  revokedEnv.gateway.getPullRequest = async (input) => {
    await revokeDelegationPolicy(revokedEnv.policy.id, 'owner-test', 'revoke during read', NOW)
    return originalGetPr(input)
  }
  const revokedRes = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: revokedEnv.gateway,
    pullRequestStates: revokedEnv.gateway,
    pullRequestMerge: revokedEnv.gateway,
    now: () => NOW,
  })
  expect(revokedRes).toMatchObject({
    ok: true,
    value: { outboxId: revokedEnv.mergeOutboxId, status: 'FAILED' },
  })
  expect(revokedEnv.gateway.mergeCalls).toHaveLength(0)
  expect((await getManagedActionTask(revokedEnv.taskId))?.status).toBe('PAUSED')

  // 3c. 写前暂态退避后恢复，但远端 PR headSha 已漂移 -> 拒绝合并旧 intent（0 合并调用）
  const driftEnv = await seedQueuedDirectMerge()
  driftEnv.gateway.getPrErrorQueue.push(makeError('HARNESS_UNAVAILABLE', 'preflight timeout'))
  const d1 = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: driftEnv.gateway,
    pullRequestStates: driftEnv.gateway,
    pullRequestMerge: driftEnv.gateway,
    now: () => NOW,
  })
  expect(d1).toMatchObject({ ok: true, value: { status: 'PENDING' } })
  driftEnv.gateway.headSha = 'c'.repeat(40)
  const d2 = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: driftEnv.gateway,
    pullRequestStates: driftEnv.gateway,
    pullRequestMerge: driftEnv.gateway,
    now: () => plusMs(NOW, 20_000),
  })
  expect(d2).toMatchObject({ ok: true, value: { status: 'FAILED' } })
  expect(driftEnv.gateway.mergeCalls).toHaveLength(0)
})
