import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { observeThenEvaluateDelivery } from '../acceptance/delivery-step.js'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../contracts/git-provider.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../contracts/required-checks.js'
import { runActionGatewayOnce } from '../control/managed/action-gateway.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import { getManagedTicketTask } from '../control/managed/ticket-store.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../execution/adapters/claude-code.js'
import { asOwner } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import type { JstackRoutePackage } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from './route-test-utils.js'

export const run = promisify(execFile)
export const NOW = '2026-11-11T00:00:00.000Z'

export async function git(cwd: string, ...args: string[]): Promise<string> {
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

export interface MockPrRecord {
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
export class BareRemotePrHub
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

export async function setupRepoFixture(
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

export function makeStageWorker(opts: {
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

export async function createAndDriveToPrReady(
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
