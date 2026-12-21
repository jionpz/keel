import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { err, makeError, ok, type Result, withOperationalFact } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeQueueEnqueueInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  PullRequestFile,
  PullRequestMergeQueueSnapshot,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import {
  reconcileAction,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from './action-gateway.js'
import { resetTaskForMergeBranchSync } from './action-merge-store.js'
import {
  claimActionOutbox,
  getActionOutbox,
  getExecutionPermit,
  issuePermit,
  markActionExecuting,
} from './action-store.js'
import { HIGH_AUTONOMY_MAX_ATTEMPTS, publishHighAutonomyPolicy } from './autonomy-policy.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import {
  acquireMergeQueueSlotInTx,
  getActiveMergeQueueSlot,
  releaseMergeQueueSlotInTx,
} from './merge-queue-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { getManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'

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

interface MockPrRecord {
  number: number
  url: string
  headBranch: string
  baseBranch: string
  headSha: string
  baseSha: string
  merged: boolean
  closed: boolean
  mergeSha: string | null
  mergeable: boolean | null
  mergeableState: string | null
  files: PullRequestFile[]
}

/**
 * 基于真实 bare Git 仓库驱动 PR 状态的测试网关，支持多 PR 并发推进 `refs/heads/main`、
 * 精确判断落后/冲突、以及按测试脚本注入超时/迟到成功/405/409 等不确定结果。
 */
class BareRemotePrHub
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private nextPrNumber = 100
  readonly prsByBranch = new Map<string, MockPrRecord>()
  readonly prsByNumber = new Map<number, MockPrRecord>()
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  onMergeHook:
    | ((
        input: PullRequestMergeInput,
        pr: MockPrRecord,
      ) => Promise<Result<PullRequestMergeResult> | null>)
    | null = null
  precheckAdvanceOnce: ((pr: MockPrRecord) => Promise<void>) | null = null

  constructor(
    readonly remotePath: string,
    readonly remoteUrl: string,
    readonly scratchRoot: string,
    readonly defaultBranch = 'main',
    readonly slug = 'acme/widget',
  ) {}

  async readRemoteBaseSha(): Promise<string> {
    return git(this.remotePath, 'rev-parse', `refs/heads/${this.defaultBranch}`)
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const existing = this.prsByBranch.get(input.headBranch)
    const headSha = await git(this.remotePath, 'rev-parse', `refs/heads/${input.headBranch}`)
    const baseSha = await this.readRemoteBaseSha()
    if (existing !== undefined) {
      existing.headSha = headSha
      existing.baseSha = baseSha
      return ok({ number: existing.number, url: existing.url, created: false })
    }
    const number = ++this.nextPrNumber
    const url = `https://github.com/${this.slug}/pull/${number}`
    const rec: MockPrRecord = {
      number,
      url,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      headSha,
      baseSha,
      merged: false,
      closed: false,
      mergeSha: null,
      mergeable: true,
      mergeableState: 'clean',
      files: [],
    }
    this.prsByBranch.set(input.headBranch, rec)
    this.prsByNumber.set(number, rec)
    return ok({ number, url, created: true })
  }

  private async refreshDynamicPrState(rec: MockPrRecord): Promise<void> {
    if (rec.merged || rec.closed) return
    const remoteHead = await git(
      this.remotePath,
      'rev-parse',
      `refs/heads/${rec.headBranch}`,
    ).catch(() => rec.headSha)
    const remoteBase = await this.readRemoteBaseSha()
    rec.headSha = remoteHead
    rec.baseSha = remoteBase
    // 若 baseSha 已不是 headSha 的祖先，说明远端主干前进了
    const isBehind = await run('git', [
      '-C',
      this.remotePath,
      'merge-base',
      '--is-ancestor',
      remoteBase,
      remoteHead,
    ])
      .then(() => false)
      .catch(() => true)
    rec.mergeableState = isBehind ? 'behind' : 'clean'
    rec.mergeable = true
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const rec = this.prsByNumber.get(input.prNumber)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.prNumber} 不存在`))
    await this.refreshDynamicPrState(rec)
    const diffOut = await git(
      this.remotePath,
      'diff',
      '--name-only',
      `${rec.baseSha}...${rec.headSha}`,
    ).catch(() => '')
    rec.files = diffOut
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map((filename) => ({ filename, previousFilename: null }))
    return ok({
      repoId: input.repoId,
      repo: this.slug,
      remoteUrl: input.remoteUrl,
      prNumber: rec.number,
      prUrl: rec.url,
      prState: rec.merged || rec.closed ? 'closed' : 'open',
      prMergeable: rec.mergeable,
      prMergeableState: rec.mergeableState,
      headBranch: rec.headBranch,
      baseBranch: rec.baseBranch,
      headSha: input.expectedHeadSha ?? rec.headSha,
      baseSha: rec.baseSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `cr-${rec.number}-${(input.expectedHeadSha ?? rec.headSha).slice(0, 8)}`,
          detailsUrl: `https://github.com/${this.slug}/runs/${rec.number}`,
        },
      ],
    })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const rec = this.prsByNumber.get(input.number)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.number} 不存在`))
    await this.refreshDynamicPrState(rec)
    if (this.precheckAdvanceOnce !== null) {
      const fn = this.precheckAdvanceOnce
      this.precheckAdvanceOnce = null
      await fn(rec)
    }
    return ok({
      number: rec.number,
      url: rec.url,
      state: rec.merged || rec.closed ? 'closed' : 'open',
      merged: rec.merged,
      mergedAt: rec.merged ? NOW : null,
      mergeSha: rec.mergeSha,
      closedAt: rec.merged || rec.closed ? NOW : null,
      headSha: rec.headSha,
      headBranch: rec.headBranch,
      baseBranch: rec.baseBranch,
      baseSha: rec.baseSha,
      mergeable: rec.mergeable,
      mergeableState: rec.mergeableState,
    })
  }

  async commitSquashToBare(rec: MockPrRecord, message?: string): Promise<string> {
    const workDir = join(this.scratchRoot, `merge-${rec.number}-${randomUUID().slice(0, 8)}`)
    await run('git', ['clone', '-b', this.defaultBranch, this.remotePath, workDir])
    await git(workDir, 'config', 'user.name', 'Keel Merge Bot')
    await git(workDir, 'config', 'user.email', 'bot@example.test')
    await git(workDir, 'fetch', 'origin', rec.headBranch)
    await git(workDir, 'merge', '--squash', 'FETCH_HEAD')
    await git(workDir, 'commit', '-m', message ?? `merge pr #${rec.number}`)
    await git(workDir, 'push', 'origin', this.defaultBranch)
    const sha = await git(workDir, 'rev-parse', 'HEAD')
    await rm(workDir, { recursive: true, force: true })
    rec.merged = true
    rec.mergeSha = sha
    rec.baseSha = sha
    return sha
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    const rec = this.prsByNumber.get(input.prNumber)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.prNumber} 不存在`))
    if (this.onMergeHook !== null) {
      const hooked = await this.onMergeHook(input, rec)
      if (hooked !== null) return hooked
    }
    await this.refreshDynamicPrState(rec)
    if (rec.headSha !== input.expectedHeadSha) {
      return err(
        makeError('CONFLICT', `Head branch modified (${rec.headSha} !== ${input.expectedHeadSha})`),
      )
    }
    if (rec.mergeableState === 'behind') {
      return err(makeError('CONFLICT', 'Head branch is out of date with base branch'))
    }
    const sha = await this.commitSquashToBare(rec, input.commitTitle)
    return ok({ merged: true, sha, message: 'Pull Request successfully merged' })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    const rec = this.prsByNumber.get(input.number)
    return ok(rec?.files ?? [])
  }
}

async function setupRepoFixture(
  baseDir: string,
  opts: {
    readonly suffix: string
    readonly defaultBranch?: string
    readonly extraProtectedPaths?: readonly string[]
  },
) {
  const defaultBranch = opts.defaultBranch ?? 'main'
  const remote = join(baseDir, `remote-${opts.suffix}.git`)
  const root = join(baseDir, `repo-${opts.suffix}`)
  const worktreeRoot = join(baseDir, `wt-${opts.suffix}`)
  const scratch = join(baseDir, `scratch-${opts.suffix}`)
  await mkdir(worktreeRoot, { recursive: true })
  await mkdir(scratch, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`])
  await run('git', ['init', '-b', defaultBranch, root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'base.ts'), 'export const base = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial base')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', defaultBranch)
  const initialBaseSha = await git(root, 'rev-parse', 'HEAD')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,max_auto_merge_files,elevated_review,protected_paths
       ) VALUES($1,'github',$2,$3,$4,'comment_and_close','squash',true,30,'off',$5::jsonb)`,
      [repoId, remoteUrl, defaultBranch, root, JSON.stringify(opts.extraProtectedPaths ?? [])],
    ),
  )
  const published = await publishHighAutonomyPolicy({
    projectId: repoId,
    owner: 'owner-419',
    now: NOW,
  })
  if (!published.ok) throw new Error(published.error.detail)
  const hub = new BareRemotePrHub(remote, remoteUrl, scratch, defaultBranch, `acme/${opts.suffix}`)
  return {
    repoId,
    remote,
    remoteUrl,
    root,
    worktreeRoot,
    scratch,
    defaultBranch,
    initialBaseSha,
    policy: published.value,
    hub,
  }
}

function makeStageWorker(opts: {
  readonly file: string
  readonly content: string
  readonly title: string
  readonly hub: BareRemotePrHub
}): ManagedWorkflowWorker {
  const baseWorker = {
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
    run: async (input: Parameters<NonNullable<ManagedWorkflowWorker['run']>>[0]) => {
      if (input.stage === 'execute') {
        const full = join(input.workspace_path, opts.file)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, opts.content)
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', `feat: ${opts.title}`)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 50,
              tokens_out: 25,
              cost_usd: 0.005,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'implemented',
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        const out = 'ok'
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 20,
              tokens_out: 10,
              cost_usd: 0.002,
              cost_basis: 'billed' as const,
            },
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
                  output_digest: sha256Text(out),
                  output_excerpt: out,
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
            usage: {
              tokens_in: 20,
              tokens_out: 10,
              cost_usd: 0.002,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              status: 'completed' as const,
              summary: 'clean review',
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
          usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'landed to PR',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: opts.title,
                pr_body: `${opts.title} body`,
              },
            },
          },
        },
      }
    },
  }
  const claudeReview = {
    ...baseWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }
  return {
    ...baseWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReview : baseWorker),
    pullRequests: opts.hub,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 't1',
              ticket_id: `T-${randomUUID().slice(0, 6)}`,
              title: opts.title,
              size: 'XS' as const,
              depends_on: [],
              scope_paths: ['src'],
              acceptance: ['passes'],
            },
          ],
        },
      },
    }),
  }
}

async function createAndDriveToPrReady(
  baseDir: string,
  repo: Awaited<ReturnType<typeof setupRepoFixture>>,
  opts: {
    readonly file: string
    readonly content: string
    readonly title: string
    readonly gatewayNow?: string
    readonly skipChecks?: boolean
    readonly checkPullRequestStates?: PullRequestStateGateway
  },
) {
  const pkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(baseDir, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const created = await createManagedWorkflow(repo.repoId, pkgPath, opts.title, {
    scopePaths: ['src'],
    worktreeRoot: repo.worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)
  const worker = makeStageWorker({
    file: opts.file,
    content: opts.content,
    title: opts.title,
    hub: repo.hub,
  })
  for (let i = 0; i < 8; i++) {
    const tick = await tickManagedWorkflow(worker, created.value)
    if (!tick.ok) throw new Error(tick.error.detail)
    if (tick.value?.status === 'WAITING_GATEWAY') break
  }
  const taskId = (
    await asOwner((c) =>
      c.query<{ id: string }>(
        'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [created.value],
      ),
    )
  ).rows[0]?.id
  if (taskId === undefined) throw new Error('missing taskId')

  const pushTime = opts.gatewayNow ?? NOW
  const purePullRequests: PullRequestGateway = {
    createPullRequest: (input) => repo.hub.createPullRequest(input),
  }
  const gw = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: purePullRequests,
    now: () => pushTime,
  })
  if (!gw.ok || gw.value === null || gw.value.status !== 'SUCCEEDED') {
    throw new Error(`push_and_pr gateway unexpected: ${JSON.stringify(gw)}`)
  }

  if (opts.skipChecks === true) {
    return { workflowId: created.value, taskId, worker }
  }

  const chk = await observeThenEvaluateDelivery(
    {
      checks: repo.hub,

      now: () => pushTime,
    },
    { pullRequestStates: opts.checkPullRequestStates ?? repo.hub },
  )
  if (!chk.ok || chk.value === null) {
    const taskNow = await getManagedTicketTask(taskId)
    throw new Error(
      `check gateway failed: chk=${JSON.stringify(chk)} task=${JSON.stringify(taskNow?.status)} err=${taskNow?.last_error}`,
    )
  }

  return { workflowId: created.value, taskId, worker }
}

const tempDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

describe('#419 合并队列所有权、UNCERTAIN 对账、能力探测与 10 并发自主收敛', () => {
  it('槽位过期接管后旧 intent（自动与人工放行路径）均在 permit/merge 前被拒绝并 MT-066 安全回队；同任务续租免疫迟到释放，跨 holder 不继承 base/tree，且拦截同 base 震荡', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-ownership-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'own' })

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/a.ts',
      content: 'export const a = 1\n',
      title: 'task A',
      gatewayNow: '2026-11-11T00:00:00.000Z',
      skipChecks: true,
    })
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/b.ts',
      content: 'export const b = 1\n',
      title: 'task B',
      gatewayNow: '2026-11-11T00:00:05.000Z',
      skipChecks: true,
    })

    // 两张单先均完成 checks（首张 A 通过 check 后即自动获取合并队列槽位进入 MERGING）
    const chkA = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:01.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(chkA.ok && chkA.value?.status).toBe('READY')
    const chkB = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:10.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(chkB.ok && chkB.value?.status).toBe('READY')

    const slotGen1 = await getActiveMergeQueueSlot(repo.repoId, 'main', NOW)
    expect(slotGen1?.holder_task_id).toBe(tA.taskId)
    expect(slotGen1?.lease_generation).toBe(1)

    // 300s 后租约过期，B 以空 base_sha / integration_tree_sha 接管槽位，绝不可 COALESCE 继承 A 的值
    const EXPIRED = '2026-11-11T00:06:00.000Z'
    const bTakeover = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '1'.repeat(40),
        baseSha: null,
        integrationTreeSha: null,
        now: EXPIRED,
      }),
    )
    expect(bTakeover.acquired).toBe(true)
    if (bTakeover.acquired) {
      expect(bTakeover.slot.lease_generation).toBe(2)
      expect(bTakeover.slot.base_sha).toBeNull()
      expect(bTakeover.slot.integration_tree_sha).toBeNull()
    }

    // 迟到的旧租约释放（使用 Gen1 leaseToken）不得误删 Gen2 的新租约
    if (slotGen1 === null) throw new Error('missing slotGen1')
    const lateRelease = await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        leaseToken: slotGen1.lease_token,
      }),
    )
    expect(lateRelease).toBe(false)
    const afterLateRelease = await getActiveMergeQueueSlot(repo.repoId, 'main', EXPIRED)
    expect(afterLateRelease?.holder_task_id).toBe(tB.taskId)

    // A 迟到进入 ActionGateway：必须在签发 ExecutionPermit 与 PUT /merge 前被拒绝，并 MT-066 回到 PR_READY
    const aMergeCountBefore = repo.hub.mergeCalls.length
    const runStaleA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => EXPIRED,
    })
    expect(runStaleA.ok && runStaleA.value?.status).toBe('BLOCKED')
    expect(repo.hub.mergeCalls).toHaveLength(aMergeCountBefore)

    const stalePermits = await asOwner((c) =>
      c.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM managed_execution_permit p
         JOIN managed_action_intent i ON i.id=p.action_intent_id
         WHERE i.task_id=$1 AND i.action='merge_pr'`,
        [tA.taskId],
      ),
    )
    expect(stalePermits.rows[0]?.c).toBe(0)

    const tAAfterStale = await getManagedTicketTask(tA.taskId)
    expect(tAAfterStale?.status).toBe('PR_READY')

    // 清空 B 的占位并用人工放行路径验证同样受槽位代次保护且回队后不需二次人工审批
    await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, { repoId: repo.repoId, baseBranch: 'main' }),
    )
    const tARowNow = await getManagedTicketTask(tA.taskId)
    expect(tARowNow?.status).toBe('PR_READY')
    const prANum = (
      (await getManagedTicketTask(tA.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prA = prANum === undefined ? undefined : repo.hub.prsByNumber.get(prANum)
    if (prA === undefined) throw new Error('missing PR 101')
    const manualApprove = await resolveManagedPrDecision({
      taskId: tA.taskId,
      decision: 'approve',
      headSha: prA.headSha,
      reason: '人工放行测试',
      actorId: 'owner-419',
      now: EXPIRED,
    })
    expect(manualApprove.ok).toBe(true)

    // 人工放行后再次过期被 B 抢占 -> A 被安全回队至 PR_READY 且保留 pr_decision_approval -> B 完成后 A 自动重入队完成合并
    const EXPIRED_2 = '2026-11-11T00:12:00.000Z'
    const bTakeover2 = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '2'.repeat(40),
        now: EXPIRED_2,
      }),
    )
    expect(bTakeover2.acquired).toBe(true)

    const staleManualRun = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => EXPIRED_2,
    })
    expect(staleManualRun.ok && staleManualRun.value?.status).toBe('BLOCKED')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('PR_READY')

    // 释放 B 后，A 自动重入队（复用已保留的人工批准决策）并完成合并
    await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, { repoId: repo.repoId, baseBranch: 'main' }),
    )
    const requeuedA = await evaluateAndQueueMergeForReadyTicket({
      taskId: tA.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:13:00.000Z',
    })
    expect(requeuedA.ok && requeuedA.value[0]?.outcome).toBe('MERGING')
    const mergedA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:13:10.000Z',
    })
    expect(mergedA.ok && mergedA.value?.status).toBe('SUCCEEDED')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')

    // 反震荡校验：同一 baseSha 第二次调用纯机械 merge_sync 直接阻断为 PAUSED (MERGE_SYNC_OSCILLATION)
    const tBOsc = await getManagedTicketTask(tB.taskId)
    if (tBOsc === null) throw new Error('missing tB')
    await evaluateAndQueueMergeForReadyTicket({
      taskId: tB.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:14:00.000Z',
    })
    const claimed = await claimActionOutbox('2026-11-11T00:14:10.000Z')
    if (claimed === null) throw new Error('missing claimed B')
    const prBNum = (
      (await getManagedTicketTask(tB.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prB = prBNum === undefined ? undefined : repo.hub.prsByNumber.get(prBNum)
    if (prB === undefined) throw new Error('missing PR B')
    const auth = authorizeAction(
      {
        project_id: repo.repoId,
        action: 'merge_pr',
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [repo.remoteUrl, 'base:main'],
        attempts: 0,
        usage: { tokens: 0, cost_usd: 0 },
        available_evidence: ['diff', 'verify', 'review', 'checks'],
        now: '2026-11-11T00:14:10.000Z',
      },
      [repo.policy],
    )
    if (!auth.ok) throw new Error(auth.reason)
    const permit1 = await issuePermit(claimed, auth, '2026-11-11T00:14:10.000Z')
    await markActionExecuting(claimed, permit1, '2026-11-11T00:14:10.000Z', 'legacy_direct')
    const dupBase = repo.initialBaseSha
    const s1 = await resetTaskForMergeBranchSync(
      claimed,
      permit1,
      { status: 'synced', baseSha: dupBase, headSha: claimed.intent.head_sha },
      '2026-11-11T00:14:20.000Z',
    )
    expect(s1.ok && s1.value.status).toBe('READY')
    // 直接伪造再次以相同 baseSha 触发 sync -> 触发 MERGE_SYNC_OSCILLATION 暂停
    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='MERGING' WHERE id=$1`, [tB.taskId])
      const prevOutbox = await getActionOutbox(claimed.outbox.id, c)
      if (prevOutbox?.status === 'FAILED') {
        await c.query(`UPDATE managed_action_outbox SET status='PENDING' WHERE id=$1`, [
          prevOutbox.id,
        ])
      }
    })
    const claimed2 = await claimActionOutbox('2026-11-11T00:15:00.000Z')
    if (claimed2 === null) throw new Error('missing claimed2 B')
    const auth2 = authorizeAction(
      {
        project_id: repo.repoId,
        action: 'merge_pr',
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [repo.remoteUrl, 'base:main'],
        attempts: 0,
        usage: { tokens: 0, cost_usd: 0 },
        available_evidence: ['diff', 'verify', 'review', 'checks'],
        now: '2026-11-11T00:15:00.000Z',
      },
      [repo.policy],
    )
    if (!auth2.ok) throw new Error(auth2.reason)
    const permit2 = await issuePermit(claimed2, auth2, '2026-11-11T00:15:00.000Z')
    await markActionExecuting(claimed2, permit2, '2026-11-11T00:15:00.000Z', 'legacy_direct')
    const s2 = await resetTaskForMergeBranchSync(
      claimed2,
      permit2,
      { status: 'synced', baseSha: dupBase, headSha: prB.headSha },
      '2026-11-11T00:15:10.000Z',
    )
    expect(s2.ok && s2.value.status).toBe('PAUSED')
    expect((await getManagedTicketTask(tB.taskId))?.last_error).toContain('MERGE_SYNC_OSCILLATION')
  })

  it.each(['merged', 'closed'] as const)(
    '#592 最终回查：迟到 %s 不能结算旧尝试，刷新后只处理当前许可',
    async (terminalState) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-592-merge-settlement-binding-'))
      tempDirs.push(dir)
      const repo = await setupRepoFixture(dir, { suffix: 'merge-settlement-binding' })
      const ticket = await createAndDriveToPrReady(dir, repo, {
        file: 'src/binding.ts',
        content: 'export const binding = 1\n',
        title: 'merge settlement binding',
      })

      repo.hub.onMergeHook = async () => err(makeError('RUN_TIMEOUT', '隔离夹具丢失合并响应'))
      const gateway = {
        push: new GitCliPushGateway(null),
        pullRequests: repo.hub,
        pullRequestStates: repo.hub,
        pullRequestMerge: repo.hub,
      }
      const first = await runActionGatewayOnce({ ...gateway, now: () => NOW })
      expect(first).toMatchObject({ ok: true, value: { status: 'UNCERTAIN' } })
      if (!first.ok || first.value === null) throw new Error('缺少初次直合回执')
      const outboxId = first.value.outboxId
      const previous = await getActionOutbox(outboxId)
      if (previous?.permit_id == null) throw new Error('初次直合需要绑定许可')

      function pending<T>() {
        let resolve: (value: T) => void = () => {
          throw new Error('隔离测试同步点未初始化')
        }
        const promise = new Promise<T>((done) => {
          resolve = done
        })
        return { promise, resolve }
      }

      const selected = pending<void>()
      const reply = pending<Result<PullRequestState>>()
      const beforeRetry = '2026-11-11T00:01:00.000Z'
      const retry = '2026-11-11T00:01:01.000Z'
      const fresh = '2026-11-11T00:01:02.000Z'
      const staleRead = reconcileAction(outboxId, {
        ...gateway,
        now: () => beforeRetry,
        pullRequestStates: {
          getPullRequest: async () => {
            selected.resolve(undefined)
            return reply.promise
          },
        },
      })
      try {
        await Promise.race([
          selected.promise,
          staleRead.then(() => {
            throw new Error('旧尝试未进入预期回查')
          }),
        ])
        expect(
          await reconcileAction(outboxId, { ...gateway, now: () => beforeRetry }),
        ).toMatchObject({
          ok: true,
          value: { status: 'PENDING' },
        })
        expect(await runActionGatewayOnce({ ...gateway, now: () => retry })).toMatchObject({
          ok: true,
          value: { outboxId, status: 'UNCERTAIN' },
        })
        const newer = await getActionOutbox(outboxId)
        if (newer?.permit_id == null) throw new Error('新直合需要绑定新许可')
        expect(newer.attempts).toBe(previous.attempts + 1)
        expect(newer.fence).toBeGreaterThan(previous.fence)
        expect(newer.permit_id).not.toBe(previous.permit_id)
        const oldPermit = await getExecutionPermit(previous.permit_id)
        const currentPermit = await getExecutionPermit(newer.permit_id)
        const taskBeforeLateRead = await getManagedTicketTask(ticket.taskId)
        const slotBeforeLateRead = await getActiveMergeQueueSlot(repo.repoId, 'main', retry)
        expect(slotBeforeLateRead).not.toBeNull()
        expect(oldPermit?.status).toBe('REVOKED')
        expect(currentPermit?.status).toBe('VALID')

        const pr = repo.hub.prsByNumber.values().next().value
        if (pr === undefined) throw new Error('缺少隔离 PR')
        const mergeSha = terminalState === 'merged' ? await repo.hub.commitSquashToBare(pr) : null
        if (terminalState === 'closed') pr.closed = true
        reply.resolve(
          await repo.hub.getPullRequest({
            repoId: repo.repoId,
            remoteUrl: repo.remoteUrl,
            number: pr.number,
          }),
        )
        expect(await staleRead).toMatchObject({
          ok: false,
          error: { kind: 'CONFLICT', detail: expect.stringContaining('选择的尝试已变化') },
        })
        expect(await getActionOutbox(outboxId)).toEqual(newer)
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getExecutionPermit(newer.permit_id)).toEqual(currentPermit)
        expect(await getManagedTicketTask(ticket.taskId)).toEqual(taskBeforeLateRead)
        expect(await getActiveMergeQueueSlot(repo.repoId, 'main', retry)).toEqual(
          slotBeforeLateRead,
        )

        const observed = await reconcileUncertainActions({ ...gateway, now: () => fresh })
        const task = await getManagedTicketTask(ticket.taskId)
        if (terminalState === 'merged') {
          expect(observed).toMatchObject({
            ok: true,
            value: [{ outboxId, status: 'SUCCEEDED', prNumber: pr.number }],
          })
          expect(await getActionOutbox(outboxId)).toMatchObject({
            status: 'SUCCEEDED',
            permit_id: newer.permit_id,
            result: { merge: { merge_sha: mergeSha, branch_deleted: false }, reconciled: true },
          })
          expect(await getExecutionPermit(newer.permit_id)).toMatchObject({ status: 'CONSUMED' })
          expect(task?.status).toBe('MERGED')
        } else {
          expect(observed).toMatchObject({ ok: true, value: [{ outboxId, status: 'FAILED' }] })
          expect(await getActionOutbox(outboxId)).toMatchObject({
            status: 'FAILED',
            permit_id: newer.permit_id,
          })
          expect(await getExecutionPermit(newer.permit_id)).toMatchObject({ status: 'REVOKED' })
          expect(task?.status).toBe('CANCELLED')
        }
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getActiveMergeQueueSlot(repo.repoId, 'main', fresh)).toBeNull()
        expect(repo.hub.mergeCalls).toHaveLength(2)
        expect(repo.hub.deletedBranches).toEqual([])
      } finally {
        reply.resolve(err(makeError('RUN_CANCELLED', '隔离测试结束')))
        await staleRead.catch(() => undefined)
      }
    },
  )

  it('UNCERTAIN 阻塞过期接管、并对账迟到成功（含 GET open -> 重试 PUT 409 后补读已合入），拒绝错误 headSha 虚假核销', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-uncertain-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'unc' })

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/ua.ts',
      content: 'export const ua = 1\n',
      title: 'uncertain A',
      gatewayNow: '2026-11-11T00:00:00.000Z',
      skipChecks: true,
    })
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/ub.ts',
      content: 'export const ub = 1\n',
      title: 'uncertain B',
      gatewayNow: '2026-11-11T00:00:05.000Z',
      skipChecks: true,
    })
    await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:01.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:10.000Z',
      },
      { pullRequestStates: repo.hub },
    )

    // 注入：PUT /merge 先超时返回 NETWORK_ERROR（远端实际延迟成功，或第一次对账仍 open、第二次 PUT 返回 409 但远端已合入）
    let mode: 'late_commit_after_reconcile_open' | 'normal' = 'late_commit_after_reconcile_open'
    repo.hub.onMergeHook = async (input, pr) => {
      if (mode !== 'late_commit_after_reconcile_open') return null
      if (repo.hub.mergeCalls.length === 1) {
        return err(makeError('RUN_TIMEOUT', 'GitHub merge gateway timeout'))
      }
      // 第二次重排 PUT 时模拟远端刚刚提交了第一次请求：先写入 bare 仓库并返回 409 Conflict
      await repo.hub.commitSquashToBare(pr, input.commitTitle)
      return err(makeError('CONFLICT', '409 Pull Request is already merged'))
    }

    const firstExec = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => NOW,
    })
    expect(firstExec.ok && firstExec.value?.status).toBe('UNCERTAIN')
    if (!firstExec.ok || firstExec.value === null) throw new Error('缺少合并尝试回执')
    const firstOutbox = await getActionOutbox(firstExec.value.outboxId)
    expect(firstOutbox?.result).toMatchObject({
      merge_attempt: {
        version: 1,
        mode: 'legacy_direct',
        intent_id: firstOutbox?.action_intent_id,
        permit_id: firstOutbox?.permit_id,
        fence: firstOutbox?.fence,
      },
    })
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('PAUSED')

    // 即使超过 300s 租约边界，A 仍处于 UNCERTAIN 时 B 绝不能抢占槽位
    const AFTER_LEASE = '2026-11-11T00:07:00.000Z'
    const stolenDuringUncertain = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '3'.repeat(40),
        now: AFTER_LEASE,
      }),
    )
    expect(stolenDuringUncertain.acquired).toBe(false)

    // 第一轮对账：远端此时仍见 open -> 回退 PENDING 且刷新槽位租约
    const reconciledList = await reconcileUncertainActions({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => AFTER_LEASE,
    })
    expect(reconciledList.ok && reconciledList.value[0]?.status).toBe('PENDING')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')

    // 第二轮执行：重发 PUT 遇 409 -> action-gateway 补读 getPullRequest 见已按同 headSha 合入 -> 幂等结算 MERGED 并释放槽位
    const retryExec = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:20.000Z',
    })
    expect(retryExec.ok && retryExec.value?.status).toBe('SUCCEEDED')
    const retriedOutbox = await getActionOutbox(firstExec.value.outboxId)
    expect(retriedOutbox?.attempts).toBe(2)
    expect(retriedOutbox?.permit_id).not.toBe(firstOutbox?.permit_id)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')
    expect(
      await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:07:20.000Z'),
    ).toBeNull()

    // B 恢复正常入队并因 A 已合入触发纯机械 merge_sync，重跑验证后完成合并
    mode = 'normal'
    const qB = await evaluateAndQueueMergeForReadyTicket({
      taskId: tB.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:07:30.000Z',
    })
    expect(qB.ok && qB.value[0]?.outcome).toBe('MERGING')
    const bBehind = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:35.000Z',
    })
    expect(bBehind.ok && bBehind.value?.status).toBe('FAILED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('READY')

    for (let k = 0; k < 6; k++) {
      const tick = await tickManagedWorkflow(tB.worker, tB.workflowId)
      if (!tick.ok) throw new Error(tick.error.detail)
      const row = await getManagedTicketTask(tB.taskId)
      if (row?.status === 'WAITING_GATEWAY') break
    }
    const bPush = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: { createPullRequest: (input) => repo.hub.createPullRequest(input) },
      now: () => '2026-11-11T00:07:40.000Z',
    })
    expect(bPush.ok && bPush.value?.status).toBe('SUCCEEDED')
    const bChk = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:07:45.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(bChk.ok && bChk.value?.status).toBe('READY')
    const bMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:50.000Z',
    })
    expect(bMerge.ok && bMerge.value?.status).toBe('SUCCEEDED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGED')

    // C 验证当远端报告 merged=true 但 headSha 与 intent 不一致时，绝不虚假核销为 MERGED
    const tC = await createAndDriveToPrReady(dir, repo, {
      file: 'src/uc.ts',
      content: 'export const uc = 1\n',
      title: 'wrong headSha C',
      gatewayNow: '2026-11-11T00:08:00.000Z',
    })
    const prCNum = (
      (await getManagedTicketTask(tC.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prC = prCNum === undefined ? undefined : repo.hub.prsByNumber.get(prCNum)
    if (prC === undefined) throw new Error('missing PR C')
    prC.merged = true
    prC.mergeSha = 'f'.repeat(40)
    prC.headSha = 'e'.repeat(40)
    const bogusMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:08:10.000Z',
    })
    expect(bogusMerge.ok && bogusMerge.value?.status).toBe('FAILED')
    expect((await getManagedTicketTask(tC.taskId))?.status).toBe('PAUSED')
  })

  it('覆盖预检与 PUT 之间外部推进 base 的分类路由、HIGH_AUTONOMY_MAX_ATTEMPTS 对齐以及 403/404 远端能力探测降级', async () => {
    expect(HIGH_AUTONOMY_MAX_ATTEMPTS).toBe(24)

    // 1. 探测 GitHubProvider.probeMergeIntegrationCapability 在 4 类远端响应下的诚实分类
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      const url = req.url ?? ''
      if (url.includes('/acme/mq/rules/branches/')) {
        res.end(JSON.stringify([{ type: 'merge_queue' }]))
        return
      }
      if (url.includes('/acme/strict/rules/branches/')) {
        res.end(JSON.stringify([]))
        return
      }
      if (url.includes('/acme/strict/branches/main/protection')) {
        res.end(JSON.stringify({ required_status_checks: { strict: true } }))
        return
      }
      if (url.includes('/acme/loose/rules/branches/')) {
        res.end(JSON.stringify([]))
        return
      }
      if (url.includes('/acme/loose/branches/main/protection')) {
        res.end(JSON.stringify({ required_status_checks: { strict: false } }))
        return
      }
      res.statusCode = 403
      res.end(JSON.stringify({ message: 'Forbidden on GHES / read-only token' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') throw new Error('bad server addr')
      const provider = new GitHubProvider({
        token: 'test-token',
        apiRoot: `http://127.0.0.1:${addr.port}`,
      })

      const cMq = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/mq.git',
        baseBranch: 'main',
      })
      expect(cMq.ok && cMq.value.mode).toBe('native_merge_queue')
      expect(cMq.ok && cMq.value.atomicBaseBinding).toBe(true)
      expect(cMq.ok && cMq.value.residualRisk).toBeNull()

      const cStrict = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/strict.git',
        baseBranch: 'main',
      })
      expect(cStrict.ok && cStrict.value.mode).toBe('strict_required_checks')
      expect(cStrict.ok && cStrict.value.atomicBaseBinding).toBe(true)

      const cLoose = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/loose.git',
        baseBranch: 'main',
      })
      expect(cLoose.ok && cLoose.value.mode).toBe('rest_expected_head')
      expect(cLoose.ok && cLoose.value.atomicBaseBinding).toBe(false)
      expect(cLoose.ok && cLoose.value.residualRisk).toBe(
        'external_base_advance_between_precheck_and_put',
      )

      const cGhes = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/ghes403.git',
        baseBranch: 'main',
      })
      expect(cGhes.ok && cGhes.value.mode).toBe('rest_expected_head_unverified')
      expect(cGhes.ok && cGhes.value.atomicBaseBinding).toBe(false)
      expect(cGhes.ok && cGhes.value.residualRisk).toBe(
        'external_base_advance_between_precheck_and_put',
      )
    } finally {
      server.close()
    }

    // 2. 注入最终预检与 PUT 之间外部推进 base -> 触发 behind 拒绝 -> 机械同步而不扣语义返工
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-between-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'btw' })
    const probe = vi.fn(async () =>
      ok({
        mode: 'native_merge_queue' as const,
        atomicBaseBinding: true,
        nativeMergeQueueEnabled: true,
        strictRequiredStatusChecks: null,
        residualRisk: null,
        reason: 'isolated synthetic provider reports the capability',
      }),
    )
    const stateWithNativeCapability = (hub: BareRemotePrHub): PullRequestStateGateway => ({
      getPullRequest: hub.getPullRequest.bind(hub),
      listPullRequestFiles: hub.listPullRequestFiles.bind(hub),
      probeMergeIntegrationCapability: probe,
    })
    // 能力标签为 native 的独立正对照，没有外部推进时仍走现行 merge 入口。
    const stable = await setupRepoFixture(dir, { suffix: 'native-stable' })
    const stableTask = await createAndDriveToPrReady(dir, stable, {
      file: 'src/stable-native.ts',
      content: 'export const nativeCase = 1\n',
      title: 'native metadata with stable base',
      checkPullRequestStates: stateWithNativeCapability(stable.hub),
    })
    expect(probe).toHaveBeenCalledOnce()
    const stableQueued = await getManagedTicketTask(stableTask.taskId)
    expect(stableQueued).toMatchObject({
      status: 'MERGING',
      handoff: {
        integration_assurance: { mode: 'native_merge_queue', native_merge_queue_enabled: true },
      },
    })
    if (!stableQueued) throw new Error('missing stable current-head merge task')
    const currentHead = await git(stableQueued.worktree_path, 'rev-parse', 'HEAD')
    const stableMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: stable.hub,
      pullRequestStates: stable.hub,
      pullRequestMerge: stable.hub,
      now: () => '2026-11-11T00:01:00.000Z',
    })
    expect(stableMerge.ok && stableMerge.value?.status).toBe('SUCCEEDED')
    expect(stable.hub.mergeCalls).toEqual([
      expect.objectContaining({ expectedHeadSha: currentHead }),
    ])
    expect(await git(stable.remote, 'show', 'main:src/stable-native.ts')).toBe(
      'export const nativeCase = 1',
    )
    probe.mockClear()

    const t1 = await createAndDriveToPrReady(dir, repo, {
      file: 'src/btw.ts',
      content: 'export const btw = 1\n',
      title: 'between window',
      checkPullRequestStates: stateWithNativeCapability(repo.hub),
    })
    expect(probe).toHaveBeenCalledOnce()
    const intentTask = await getManagedTicketTask(t1.taskId)
    expect(intentTask).toMatchObject({
      status: 'MERGING',
      handoff: {
        integration_assurance: { mode: 'native_merge_queue', native_merge_queue_enabled: true },
      },
    })
    expect(repo.hub.mergeCalls).toEqual([])

    // 网关观察期间外部直接推入新基线；和上面稳定基线的实际合并分开判定。
    const extDir = join(dir, 'ext-push')
    await run('git', ['clone', '-b', 'main', repo.remote, extDir])
    await git(extDir, 'config', 'user.name', 'External Dev')
    await git(extDir, 'config', 'user.email', 'ext@example.test')
    repo.hub.precheckAdvanceOnce = async (pr) => {
      await writeFile(join(extDir, 'src', 'ext.ts'), 'export const ext = 1\n')
      await git(extDir, 'add', '-A')
      await git(extDir, 'commit', '-m', 'chore: external commit during precheck->put window')
      await git(extDir, 'push', 'origin', 'main')
      pr.mergeableState = 'behind'
    }

    const gwRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:01:00.000Z',
    })
    expect(gwRes.ok && gwRes.value?.status).toBe('FAILED')
    // 此对照在网关复查时已看到新基线，应先同步，不发起旧基线的合并。
    expect(repo.hub.mergeCalls).toEqual([])
    const afterSync = await getManagedTicketTask(t1.taskId)
    expect(afterSync?.status).toBe('READY')
    expect(afterSync?.current_stage).toBe('verify')
    expect(afterSync?.rework_count).toBe(0)
  })

  it('10 并发同分支 PR + 外部主干持续推进 + 跨仓库并行 + remote_mirror 精确基线溯源全部自主收敛', {
    timeout: 180_000,
  }, async () => {
    const startMs = Date.now()
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-scale10-'))
    tempDirs.push(dir)
    const repoA = await setupRepoFixture(dir, { suffix: 'main10' })
    const repoB = await setupRepoFixture(dir, { suffix: 'other1' })

    // 额外验证一条 remote_mirror 入口 workflow 的精确远端 SHA 溯源事件与主工作区零污染
    const mirrorPkg = fixtureRoutePackage({
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const mirrorPkgPath = join(dir, 'mirror-pkg.json')
    await writeFile(mirrorPkgPath, JSON.stringify(mirrorPkg))
    const mirrorWf = await createManagedWorkflow(
      repoA.repoId,
      mirrorPkgPath,
      'remote mirror audit',
      {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: repoA.worktreeRoot,
      },
    )
    if (!mirrorWf.ok) throw new Error(mirrorWf.error.detail)
    const mirrorEvent = (
      await asOwner((c) =>
        c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowBound'
           ORDER BY seq DESC LIMIT 1`,
          [mirrorWf.value],
        ),
      )
    ).rows[0]?.payload
    expect(mirrorEvent?.baselineSource).toBe('remote_mirror')
    expect(mirrorEvent?.baselineCommit).toBe(repoA.initialBaseSha)
    expect(await git(repoA.root, 'rev-parse', 'HEAD')).toBe(repoA.initialBaseSha)

    // 创建 10 个 repoA/main 并发单与 1 个 repoB/main 独立单，全部先推 PR 再统一跑 checks
    const totalA = 10
    const ticketsA: Array<{ workflowId: string; taskId: string; worker: ManagedWorkflowWorker }> =
      []
    for (let i = 1; i <= totalA; i++) {
      const idx = String(i).padStart(2, '0')
      const driven = await createAndDriveToPrReady(dir, repoA, {
        file: `src/feature_${idx}.ts`,
        content: `export const feature${idx} = ${i}\n`,
        title: `feature ${idx}`,
        skipChecks: true,
      })
      ticketsA.push(driven)
    }
    const ticketB = await createAndDriveToPrReady(dir, repoB, {
      file: 'src/cross_repo.ts',
      content: 'export const crossRepo = true\n',
      title: 'cross repo feature',
      skipChecks: true,
    })

    const compositeGateway: PullRequestGateway &
      PullRequestStateGateway &
      PullRequestMergeGateway &
      RequiredCheckGateway = {
      createPullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).createPullRequest(input),
      observeRequiredChecks: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).observeRequiredChecks(input),
      getPullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).getPullRequest(input),
      listPullRequestFiles: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).listPullRequestFiles(input),
      mergePullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).mergePullRequest(input),
      deleteBranch: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).deleteBranch(input),
    }

    for (let i = 0; i < totalA + 1; i++) {
      const chk = await observeThenEvaluateDelivery(
        {
          checks: compositeGateway,

          now: () => NOW,
        },
        { pullRequestStates: compositeGateway },
      )
      if (!chk.ok || chk.value === null) throw new Error('initial check gateway failed')
    }

    // 注入 1 次外部主干提交（模拟高并发期间外部 PR 合入 main）
    const extDir = join(dir, 'ext-main')
    await run('git', ['clone', '-b', 'main', repoA.remote, extDir])
    await git(extDir, 'config', 'user.name', 'External Bot')
    await git(extDir, 'config', 'user.email', 'ext@example.test')
    await writeFile(join(extDir, 'src', 'external.ts'), 'export const externalAdvance = 1\n')
    await git(extDir, 'add', '-A')
    await git(extDir, 'commit', '-m', 'chore: external PR landed')
    await git(extDir, 'push', 'origin', 'main')

    const allDrivers = [...ticketsA, ticketB]
    let stepMinute = 1
    let crossRepoMergedTick = -1

    for (let round = 0; round < 90; round++) {
      const nowIso = new Date(Date.parse(NOW) + stepMinute * 30_000).toISOString()
      stepMinute += 1

      // 推进处于 READY/RUNNING（merge_sync 后重验）的任务回到 WAITING_GATEWAY
      for (const drv of allDrivers) {
        const cur = await getManagedTicketTask(drv.taskId)
        if (cur !== null && (cur.status === 'READY' || cur.status === 'RUNNING')) {
          const t = await tickManagedWorkflow(drv.worker, drv.workflowId)
          if (!t.ok) throw new Error(t.error.detail)
        }
      }

      // 执行就绪的 merge_pr / 同步重推 push_and_pr
      for (let g = 0; g < 6; g++) {
        const gwRes = await runActionGatewayOnce({
          push: new GitCliPushGateway(null),
          pullRequests: compositeGateway,
          pullRequestStates: compositeGateway,
          pullRequestMerge: compositeGateway,
          now: () => nowIso,
        })
        if (!gwRes.ok) throw new Error(gwRes.error.detail)
        if (gwRes.value === null) break
      }

      // 观测 checks
      for (let cStep = 0; cStep < 6; cStep++) {
        const chkRes = await observeThenEvaluateDelivery(
          {
            checks: compositeGateway,

            now: () => nowIso,
          },
          { pullRequestStates: compositeGateway },
        )
        if (!chkRes.ok) throw new Error(chkRes.error.detail)
        if (chkRes.value === null) break
      }

      // 评估合并队列（包含跨仓 repoB，按 repoId 路由远端状态网关）
      const qAll = await evaluateAndQueueMergeForReadyTicket({
        pullRequestStates: compositeGateway,
        now: () => nowIso,
      })
      if (!qAll.ok) throw new Error(qAll.error.detail)

      const bState = await getManagedTicketTask(ticketB.taskId)
      if (bState?.status === 'MERGED' && crossRepoMergedTick === -1) {
        crossRepoMergedTick = round
      }

      const states = await Promise.all(allDrivers.map((d) => getManagedTicketTask(d.taskId)))
      const abnormal = states.find(
        (s) =>
          s !== null &&
          (s.status === 'PAUSED' || s.status === 'FAILED' || s.status === 'WAITING_HUMAN'),
      )
      if (abnormal !== undefined && abnormal !== null) {
        throw new Error(
          `unexpected non-convergent state round=${round} task=${abnormal.id} status=${abnormal.status} err=${abnormal.last_error}`,
        )
      }
      if (states.every((s) => s?.status === 'MERGED')) break
    }

    const finalA = await Promise.all(ticketsA.map((d) => getManagedTicketTask(d.taskId)))
    const finalB = await getManagedTicketTask(ticketB.taskId)
    let totalPureBaseSyncs = 0
    let totalConflictSyncs = 0
    let maxAttempts = 0
    let semanticReworkCount = 0
    let humanWaitCount = 0

    for (const row of finalA) {
      expect(row?.status).toBe('MERGED')
      expect(row?.rework_count).toBe(0)
      maxAttempts = Math.max(maxAttempts, row?.attempts ?? 0)
      semanticReworkCount += row?.rework_count ?? 0
      const ms = (row?.handoff as { merge_sync?: Record<string, unknown> } | null)?.merge_sync
      totalPureBaseSyncs +=
        typeof ms?.pure_base_sync_count === 'number' ? ms.pure_base_sync_count : 0
      totalConflictSyncs += typeof ms?.conflict_sync_count === 'number' ? ms.conflict_sync_count : 0
      if (row?.status === 'WAITING_HUMAN') humanWaitCount += 1
    }
    expect(finalB?.status).toBe('MERGED')
    expect(totalConflictSyncs).toBe(0)
    expect(semanticReworkCount).toBe(0)
    expect(humanWaitCount).toBe(0)
    expect(crossRepoMergedTick).toBeLessThanOrEqual(2)

    // 确认 bare remote main 真实包含全部 10 个功能文件与外部提交
    const verifyClone = join(dir, 'verify-final')
    await run('git', ['clone', '-b', 'main', repoA.remote, verifyClone])
    const treeFiles = (await git(verifyClone, 'ls-files')).split('\n')
    expect(treeFiles).toContain('src/external.ts')
    for (let i = 1; i <= totalA; i++) {
      expect(treeFiles).toContain(`src/feature_${String(i).padStart(2, '0')}.ts`)
    }

    const elapsedMs = Date.now() - startMs
    console.info(
      `[419-BENCHMARK] completed_repoA=${totalA}/${totalA} cross_repo=${finalB?.status} cross_repo_round=${crossRepoMergedTick} total_pure_base_syncs=${totalPureBaseSyncs} conflicts=${totalConflictSyncs} max_ticket_attempts=${maxAttempts} semantic_rework=${semanticReworkCount} human_waits=${humanWaitCount} elapsed_ms=${elapsedMs}`,
    )
  })

  it.each(['未发送', '回执未知'] as const)(
    '原生合并队列据真实发送证据结算（%s）',
    async (boundary) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-native-dispatch-boundary-'))
      tempDirs.push(dir)
      const repo = await setupRepoFixture(dir, { suffix: 'mq-dispatch-boundary' })
      const fetchFn = vi.fn<typeof fetch>(async () => {
        throw new Error('fixture prohibits HTTP sends')
      })
      const provider = new GitHubProvider({ token: 'queue-test-token', fetchFn })
      const stateGateway: PullRequestStateGateway = {
        getPullRequest: repo.hub.getPullRequest.bind(repo.hub),
        listPullRequestFiles: repo.hub.listPullRequestFiles.bind(repo.hub),
        probeMergeIntegrationCapability: async () =>
          ok({
            mode: 'native_merge_queue',
            atomicBaseBinding: true,
            nativeMergeQueueEnabled: true,
            strictRequiredStatusChecks: true,
            residualRisk: null,
            reason: 'REST 规则显示该分支要求原生队列',
          }),
        readPullRequestMergeQueue: async (input) =>
          provider.readPullRequestMergeQueue({
            ...input,
            remoteUrl: 'https://github.example.test/acme/widget.git',
          }),
      }
      const { taskId } = await createAndDriveToPrReady(dir, repo, {
        file: 'src/mq-boundary.ts',
        content: 'export const boundary = true\n',
        title: '区分已发送和未发送',
        checkPullRequestStates: stateGateway,
      })
      const checkedAt = '2026-11-11T00:01:10.000Z'
      const current = await getActiveMergeQueueSlot(repo.repoId, 'main', checkedAt)
      expect(current?.holder_task_id).toBe(taskId)
      const result = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: repo.hub,
        pullRequestStates: stateGateway,
        pullRequestMerge: {
          mergePullRequest: repo.hub.mergePullRequest.bind(repo.hub),
          deleteBranch: repo.hub.deleteBranch.bind(repo.hub),
          enqueuePullRequestMergeQueue: async (input) =>
            boundary === '未发送'
              ? provider.enqueuePullRequestMergeQueue({
                  ...input,
                  remoteUrl: 'https://github.example.test/acme/widget.git',
                })
              : err(
                  withOperationalFact(makeError('HARNESS_UNAVAILABLE', '无法确定入队响应'), {
                    provider: 'github',
                    category: 'transport_ambiguous',
                    remoteEffectUnknown: true,
                  }),
                ),
        },
        now: () => checkedAt,
      })
      expect(fetchFn).not.toHaveBeenCalled()
      expect(repo.hub.mergeCalls).toEqual([])
      if (!result.ok || result.value === null) throw new Error('fixture could not process merge')
      const task = await getManagedTicketTask(taskId)
      const outbox = await getActionOutbox(result.value.outboxId)
      const slot = await getActiveMergeQueueSlot(repo.repoId, 'main', checkedAt)
      if (boundary === '未发送') {
        expect(result.value.status).toBe('FAILED')
        expect(task?.status).toBe('PAUSED')
        expect(slot).toBeNull()
        expect(outbox).toMatchObject({
          result: {
            operational_fact: {
              category: 'dispatch_denied_before_send',
              remoteEffectUnknown: false,
            },
          },
        })
      } else {
        expect(result.value.status).toBe('UNCERTAIN')
        expect(task?.status).toBe('MERGING')
        expect(slot?.holder_task_id).toBe(taskId)
      }
    },
  )

  it('#590 原生合并队列自适应入队释放本地槽位允许兄弟入队，且能力元数据与 GraphQL 入队分离', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-590-native-dispatch-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'mq-native' })
    const mqQueuedPrs = new Set<number>()
    const enqueueCalls: PullRequestMergeQueueEnqueueInput[] = []

    const probe = vi.fn(async () =>
      ok({
        mode: 'native_merge_queue' as const,
        atomicBaseBinding: true,
        nativeMergeQueueEnabled: true,
        strictRequiredStatusChecks: true,
        residualRisk: null,
        reason: 'isolated test confirms rulesets merge_queue',
      }),
    )
    const stateGw: PullRequestStateGateway = {
      getPullRequest: repo.hub.getPullRequest.bind(repo.hub),
      listPullRequestFiles: repo.hub.listPullRequestFiles.bind(repo.hub),
      probeMergeIntegrationCapability: probe,
      readPullRequestMergeQueue: async (input) => {
        const pr = await repo.hub.getPullRequest(input)
        if (!pr.ok) return pr
        const queued = mqQueuedPrs.has(input.number)
        return ok({
          repository: 'acme/mq-native',
          number: input.number,
          state: 'observed',
          headSha: pr.value.headSha ?? '0'.repeat(40),
          baseBranch: pr.value.baseBranch ?? 'main',
          branchCapability: 'enabled',
          membership: queued ? { state: 'queued', entryState: 'QUEUED' } : { state: 'not_queued' },
          mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
        } satisfies PullRequestMergeQueueSnapshot)
      },
    }
    const mergeGw: PullRequestMergeGateway = {
      mergePullRequest: repo.hub.mergePullRequest.bind(repo.hub),
      deleteBranch: repo.hub.deleteBranch.bind(repo.hub),
      enqueuePullRequestMergeQueue: async (input) => {
        enqueueCalls.push(input)
        mqQueuedPrs.add(input.prNumber)
        return ok({
          state: 'enqueued',
          entryId: `MQE_${input.prNumber}`,
          entryState: 'AWAITING_CHECKS',
          position: enqueueCalls.length,
          headSha: input.expectedHeadSha,
          baseBranch: input.expectedBaseBranch,
        })
      },
    }

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/mq-a.ts',
      content: 'export const mqA = 1\n',
      title: 'MQ task A',
      checkPullRequestStates: stateGw,
    })
    // createAndDriveToPrReady 内的 runCheckGatewayOnce 已将 A 推入 MERGING 并持有槽位，现在入队 native MQ 后释放本地槽位
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')
    const gwA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:01:10.000Z',
    })
    expect(gwA.ok && gwA.value?.status).toBe('UNCERTAIN')
    // 绝不退回 REST direct PUT，也不将 200 enqueued 误标为 MERGED
    expect(repo.hub.mergeCalls).toEqual([])
    expect(enqueueCalls).toHaveLength(1)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')
    expect((await getManagedTicketTask(tA.taskId))?.lease_token).toBeNull()
    expect(
      await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:01:10.000Z'),
    ).toBeNull()

    // 因为本地槽位在 A 入队 GitHub MQ 后已释放，兄弟 PR B 可以并发通过 PR_READY -> MERGING 并入队，不被 A 长期饿死
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/mq-b.ts',
      content: 'export const mqB = 2\n',
      title: 'MQ task B',
      gatewayNow: '2026-11-11T00:01:20.000Z',
      checkPullRequestStates: stateGw,
    })
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGING')
    const gwB = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:01:30.000Z',
    })
    expect(gwB.ok && gwB.value?.status).toBe('UNCERTAIN')
    expect(repo.hub.mergeCalls).toEqual([])
    expect(enqueueCalls).toHaveLength(2)

    // 真实 commit-to-bare 合并后，经对账核销 A 与 B 为 MERGED
    const taskARow = await getManagedTicketTask(tA.taskId)
    const taskBRow = await getManagedTicketTask(tB.taskId)
    const aPrNum = (taskARow?.handoff as { pull_request?: { number?: number } })?.pull_request
      ?.number
    const bPrNum = (taskBRow?.handoff as { pull_request?: { number?: number } })?.pull_request
      ?.number
    if (aPrNum === undefined || bPrNum === undefined) throw new Error('missing PR numbers')
    const recA = repo.hub.prsByNumber.get(aPrNum)
    const recB = repo.hub.prsByNumber.get(bPrNum)
    if (!recA || !recB) throw new Error('missing hub PR records')
    await repo.hub.commitSquashToBare(recA, 'merge A from native MQ')
    await repo.hub.commitSquashToBare(recB, 'merge B from native MQ')
    mqQueuedPrs.clear()

    const recon = await reconcileUncertainActions({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:06:00.000Z',
    })
    expect(recon.ok).toBe(true)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGED')
  })

  it('#590 候选选窗 20 忙 1 健康防饥饿：20 个同仓占锁等待中的 PR_READY 不饿死第 21 个健康仓候选', {
    timeout: 180_000,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-590-window20-'))
    tempDirs.push(dir)
    const busyRepo = await setupRepoFixture(dir, { suffix: 'busy20' })
    const healthyRepo = await setupRepoFixture(dir, { suffix: 'healthy1' })

    // 制造 1 个持有 busyRepo/main 槽位的任务，并清掉其 PENDING check_target 避免被后续 runCheckGatewayOnce 顺带推进
    const holder = await createAndDriveToPrReady(dir, busyRepo, {
      file: 'src/busy-holder.ts',
      content: 'export const holder = 0\n',
      title: 'Busy holder',
      skipChecks: true,
    })
    await asOwner((c) =>
      c.query(`DELETE FROM managed_check_target WHERE task_id=$1`, [holder.taskId]),
    )
    const slotRes = await asOwner((c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: busyRepo.repoId,
        baseBranch: 'main',
        holderTaskId: holder.taskId,
        holderHeadSha: 'a'.repeat(40),
        leaseSeconds: 600,
        now: '2026-11-11T00:00:00.000Z',
      }),
    )
    expect(slotRes.acquired).toBe(true)

    // 先创建 20 个较早 updated_at 且在 busyRepo 上 PR_READY 的候选任务，再创建 1 个较晚 updated_at 的健康仓候选
    const busyTaskIds: string[] = []
    for (let i = 1; i <= 20; i++) {
      const busyItem = await createAndDriveToPrReady(dir, busyRepo, {
        file: `src/busy-item-${i}.ts`,
        content: `export const busyItem = ${i}\n`,
        title: `Busy queued item ${i}`,
      })
      busyTaskIds.push(busyItem.taskId)
    }

    // 临时锁定 healthyRepo/main 槽位，避免 createAndDriveToPrReady 内的 runCheckGatewayOnce 把第 21 个健康候选提前推进到 MERGING
    const tempHealthySlot = await asOwner((c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: healthyRepo.repoId,
        baseBranch: 'main',
        holderTaskId: holder.taskId,
        holderHeadSha: 'b'.repeat(40),
        leaseSeconds: 600,
        now: '2026-11-11T00:00:00.000Z',
      }),
    )
    expect(tempHealthySlot.acquired).toBe(true)

    const healthy = await createAndDriveToPrReady(dir, healthyRepo, {
      file: 'src/healthy-21st.ts',
      content: 'export const healthy21 = true\n',
      title: 'Healthy 21st candidate',
    })
    // 释放 healthyRepo 临时槽位，让 20 个 busy 候选与第 21 个健康候选一起从 PR_READY 参与候选评估
    await asOwner((c) =>
      c.query(`DELETE FROM managed_merge_queue_slot WHERE repo_id=$1`, [healthyRepo.repoId]),
    )
    expect((await getManagedTicketTask(healthy.taskId))?.status).toBe('PR_READY')

    // 刻意让 busy 的 20 个 updated_at 比 healthy 更早，检验选窗不按纯 FIFO 饿死第 21 个健康任务
    await asOwner(async (c) => {
      for (const [idx, tid] of busyTaskIds.entries()) {
        await c.query(`UPDATE managed_ticket_task SET updated_at=$2::timestamptz WHERE id=$1`, [
          tid,
          `2026-11-11T00:00:${String(idx + 1).padStart(2, '0')}.000Z`,
        ])
      }
      await c.query(
        `UPDATE managed_ticket_task SET updated_at='2026-11-11T00:05:00.000Z'::timestamptz WHERE id=$1`,
        [healthy.taskId],
      )
    })

    const evalAll = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: healthyRepo.hub,
      now: () => '2026-11-11T00:06:00.000Z',
    })
    expect(evalAll.ok).toBe(true)
    if (evalAll.ok) {
      expect(evalAll.value).toContainEqual(
        expect.objectContaining({ taskId: healthy.taskId, outcome: 'MERGING' }),
      )
    }
    expect((await getManagedTicketTask(healthy.taskId))?.status).toBe('MERGING')
  })
})
