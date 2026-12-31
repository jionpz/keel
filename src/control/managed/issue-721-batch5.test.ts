import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { managedMain } from '../../cli/managed.js'
import { shouldRedriveReopenedDoneIssue } from '../../cli/managed-ingress.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
} from '../../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitWorkspace } from '../../fact/git-workspace.js'
import { GitHubProvider, type ListedIssue } from '../../fact/github-provider.js'
import type { JstackRoutePackage, JstackRoutePlan } from '../../generated/managed.js'
import { type PollerDeps, pollOnce, type RepoRow } from '../../ingress/poller.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { pullRequestTitle } from '../pr-description.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { resetSupervisorScanCursor } from './tianwen-supervisor.js'
import { pauseManagedTicket, resumeManagedTicket } from './ticket-control.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import {
  createTicketRepository,
  diffDigest,
  formatWorkflowNodeBranch,
  inspectTicketWorktree,
  resolveSemanticCommitMessage,
} from './ticket-workspace.js'
import { DEFAULT_ROOT_VERIFICATION_TIMEOUT_MS } from './workflow-root-verification.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
  tryBuildDirectAutonomousPlan,
} from './workflow-runtime.js'
import { getManagedWorkflow } from './workflow-store.js'

vi.setConfig({ testTimeout: 90_000 })

const run = promisify(execFile)
const tempRoots: string[] = []

const WORKER_TOOLS = [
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
]

function must<T>(val: T | null | undefined, label = 'expected defined value'): T {
  if (val === null || val === undefined) {
    throw new Error(`missing ${label}`)
  }
  return val
}

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  tempRoots.push(dir)
  return dir
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return res.stdout.trim()
}

class RecordingPrGateway implements PullRequestGateway, PullRequestStateGateway {
  prNumber = 7215
  prUrl = 'https://github.com/acme/batch5/pull/7215'
  headBranch = ''
  baseBranch = 'main'
  headSha = ''
  lastTitle = ''
  lastBody = ''
  state: 'open' | 'closed' = 'open'
  merged = false

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    this.baseBranch = input.baseBranch
    this.lastTitle = input.title
    this.lastBody = input.body
    if (typeof input.expectedHeadSha === 'string' && input.expectedHeadSha !== '') {
      this.headSha = input.expectedHeadSha
    }
    return ok({ number: this.prNumber, url: this.prUrl, created: true })
  }

  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    if (this.headBranch === '' || input.headBranch !== this.headBranch) return ok(null)
    return ok({ number: this.prNumber, url: this.prUrl, created: false })
  }

  async getPullRequest() {
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.state,
      merged: this.merged,
      mergedAt: this.merged ? '2026-12-31T10:00:00.000Z' : null,
      mergeSha: this.merged ? 'f'.repeat(40) : null,
      closedAt: this.state === 'closed' ? '2026-12-31T10:00:00.000Z' : null,
      headSha: this.headSha || 'a'.repeat(40),
      baseSha: null,
      headBranch: this.headBranch || 'ai/wf-prev',
      baseBranch: this.baseBranch,
      mergeable: true,
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles() {
    return ok([{ filename: 'src/index.ts', previousFilename: null }])
  }
}

async function setupGitRepoAndRegister(input: {
  readonly baseDir: string
  readonly preset?: 'conservative' | 'high-autonomy'
  readonly files?: Readonly<Record<string, string>>
  readonly remoteUrlOverride?: string
  readonly verificationContract?: Record<string, unknown>
}) {
  const remote = join(input.baseDir, 'remote.git')
  const remoteUrl = input.remoteUrlOverride ?? `file://${remote}`
  const root = join(input.baseDir, 'repo')
  const worktreeRoot = join(input.baseDir, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await git(root, 'config', 'commit.gpgsign', 'false')

  const initialFiles = input.files ?? { 'src/index.ts': 'export const init = 1\n' }
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = join(root, rel)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial baseline')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  if (remoteUrl.startsWith('file://')) {
    await git(root, 'push', '-u', 'origin', 'main')
  }
  const baselineSha = await git(root, 'rev-parse', 'HEAD')

  let contractArgs: string[] = []
  if (input.verificationContract !== undefined) {
    const contractFile = join(input.baseDir, 'verification-contract.json')
    await writeFile(contractFile, JSON.stringify(input.verificationContract), 'utf8')
    contractArgs = ['--verification-contract', contractFile]
  }

  const regErrors: string[] = []
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    regErrors.push(args.map(String).join(' '))
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      input.preset ?? 'conservative',
      '--owner',
      'owner-batch5',
      '--confirm',
      ...contractArgs,
    ])
  } finally {
    vi.restoreAllMocks()
    process.exitCode = undefined
  }

  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string; remote_url: string }>(
        'SELECT id, remote_url FROM repo ORDER BY created_at DESC LIMIT 1',
      ),
    )
  ).rows[0]
  if (repoRow === undefined) {
    throw new Error(`missing registered repoId: ${regErrors.join('; ')}`)
  }

  return {
    repoId: repoRow.id,
    remote,
    remoteUrl: repoRow.remote_url,
    root,
    worktreeRoot,
    baselineSha,
  }
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('Issue #721 批次五（#4, #5, #10, #26, #35［含 #33］）集成回归', () => {
  it('#35/#33 工作树处于 detached HEAD 时自动归位 ai/* 分支打通 verify->review->land，且 --reset-worktree 与 review/land --adopt-commit 全链路自愈', async () => {
    const baseDir = await makeTempRoot('keel-721-35-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'high-autonomy',
    })
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    // 场景 A：execute 期间或进入 verify/review/land 前产生 detached HEAD，无需暂停即可自动归位跑通 land
    const createdA = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#351：feat(core): auto-reattach detached worktree branch',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#351',
      },
    )
    if (!createdA.ok) throw new Error(createdA.error.detail)
    const wfIdA = createdA.value

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async () => {
        throw new Error('should not run ticket inline')
      },
    }
    expect(await tickManagedWorkflow(noopWfWorker, wfIdA, { inlineTicket: false })).toMatchObject({
      ok: true,
    })
    const projA = await getManagedWorkflowProjection(wfIdA)
    if (!projA.ok) throw new Error(projA.error.detail)
    const nodeA = must(projA.value.nodes[0], 'nodeA')
    const taskIdA = must(nodeA.ticket_task_id, 'taskIdA')
    const wtPathA = must(nodeA.worktree_path, 'wtPathA')
    const expectedBranchA = formatWorkflowNodeBranch(wfIdA, nodeA.node_key)

    // 先把工作树切到 detached HEAD 再启动整个四阶段执行，同时在 execute 内保持 detached HEAD 提交
    await git(wtPathA, 'checkout', '--detach', 'HEAD')
    expect(await git(wtPathA, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')

    const workerA: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          await writeFile(join(wtPathA, 'src/index.ts'), 'export const init = 351\n', 'utf8')
          await git(wtPathA, 'add', 'src/index.ts')
          await git(wtPathA, 'commit', '-m', 'feat(core): implement 351')
          const sha = await git(wtPathA, 'rev-parse', 'HEAD')
          // 模拟执行器在提交后把工作树留在 detached HEAD
          await git(wtPathA, 'checkout', '--detach', sha)
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented 351 in detached HEAD',
                commit: sha,
                worktree_head: sha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const sha = await git(wtPathA, 'rev-parse', 'HEAD')
        if (input.stage === 'verify') {
          // 再次模拟 verify 之前意外进入 detached HEAD，验证后续 land 也能无损自动归位
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified 351',
                worktree_head: sha,
                checks: [
                  {
                    command: 'node -e "process.exit(0)"',
                    exit_code: 0,
                    passed: true,
                    output_digest: '0'.repeat(64),
                    output_excerpt: 'ok',
                  },
                ],
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const digest = await diffDigest(wtPathA, input.baseline_commit, sha)
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'reviewed 351',
              review: {
                reviewed_commit: sha,
                diff_digest: digest.value,
                findings: [],
              },
              obligation_verifications: fixtureReviewEvidence(input.context),
            },
            usage: ZERO_USAGE,
          },
        }
      },
    }

    const tickResA = await tickManagedTicket(workerA, taskIdA)
    expect(tickResA).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })
    const finalWtA = await inspectTicketWorktree(wtPathA)
    expect(finalWtA).toMatchObject({
      ok: true,
      value: { branch: expectedBranchA, clean: true },
    })

    // 场景 B：detached HEAD + 脏 WIP / 漂移下的 --reset-worktree 一步恢复绑定 ai/* 分支；
    // 随后在 land 与 review 阶段测试 --adopt-commit（含同提交已验保真停在 land 与新提交回 verify）
    const createdB = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#352：feat(core): support reset-worktree and adopt-commit on land',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#352',
      },
    )
    if (!createdB.ok) throw new Error(createdB.error.detail)
    const wfIdB = createdB.value
    expect(await tickManagedWorkflow(noopWfWorker, wfIdB, { inlineTicket: false })).toMatchObject({
      ok: true,
    })
    const projB = await getManagedWorkflowProjection(wfIdB)
    if (!projB.ok) throw new Error(projB.error.detail)
    const nodeB = must(projB.value.nodes[0], 'nodeB')
    const taskIdB = must(nodeB.ticket_task_id, 'taskIdB')
    const wtPathB = must(nodeB.worktree_path, 'wtPathB')
    const expectedBranchB = formatWorkflowNodeBranch(wfIdB, nodeB.node_key)

    // 先暂停任务，制造 detached HEAD + 未提交脏文件，验证 --reset-worktree 备份并恢复回 ai/* 分支
    const now1 = '2026-12-31T11:00:00.000Z'
    expect(await pauseManagedTicket(taskIdB, 'simulate detached drift', now1)).toMatchObject({
      ok: true,
    })
    await git(wtPathB, 'checkout', '--detach', 'HEAD')
    await writeFile(join(wtPathB, 'src/dirty.ts'), 'export const wip = true\n', 'utf8')
    expect(await git(wtPathB, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')

    const resetRes = await resumeManagedTicket(taskIdB, '2026-12-31T11:01:00.000Z', {
      mode: 'reset-worktree',
    })
    expect(resetRes).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await git(wtPathB, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(expectedBranchB)
    expect(existsSync(join(wtPathB, 'src/dirty.ts'))).toBe(false)

    // 让任务在 review 阶段暂停并在 detached HEAD 下产生新提交 H1，测试 review 阶段 --adopt-commit
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='review' WHERE id=$1`,
        [taskIdB],
      ),
    )
    await git(wtPathB, 'checkout', '--detach', 'HEAD')
    await writeFile(join(wtPathB, 'src/index.ts'), 'export const init = 352\n', 'utf8')
    await git(wtPathB, 'add', 'src/index.ts')
    await git(wtPathB, 'commit', '-m', 'feat(core): manual fix while paused in review')
    const h1 = await git(wtPathB, 'rev-parse', 'HEAD')

    const adoptFromReview = await resumeManagedTicket(taskIdB, '2026-12-31T11:02:00.000Z', {
      mode: 'adopt-commit',
    })
    expect(adoptFromReview).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify', adoptedCommit: h1 },
    })
    expect(await git(wtPathB, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(expectedBranchB)

    // 跑完 verify + review 后模拟旧版本遗留：任务停在 PAUSED / land 且处于同一已验证提交 h1 的 detached HEAD
    let verifyReviewCalls = 0
    const gateOnlyWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async (input) => {
        verifyReviewCalls += 1
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify h1',
                worktree_head: h1,
                checks: [
                  {
                    command: 'node -e "process.exit(0)"',
                    exit_code: 0,
                    passed: true,
                    output_digest: '0'.repeat(64),
                    output_excerpt: 'ok',
                  },
                ],
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const digest = await diffDigest(wtPathB, input.baseline_commit, h1)
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review h1',
              review: {
                reviewed_commit: h1,
                diff_digest: digest.value,
                findings: [],
              },
              obligation_verifications: fixtureReviewEvidence(input.context),
            },
            usage: ZERO_USAGE,
          },
        }
      },
    }
    // 临时去掉 repoBinding 的 default_branch 使其在 verify+review 成功后停在 land PAUSED，再恢复 default_branch
    await asOwner((c) =>
      c.query(`UPDATE repo SET default_branch=$2 WHERE id=$1`, [repoId, expectedBranchB]),
    )
    const landPausedTick = await tickManagedTicket(gateOnlyWorker, taskIdB)
    expect(landPausedTick).toMatchObject({
      ok: true,
      value: { status: 'PAUSED' },
    })
    await asOwner((c) => c.query(`UPDATE repo SET default_branch='main' WHERE id=$1`, [repoId]))
    await git(wtPathB, 'checkout', '--detach', h1)
    expect(await git(wtPathB, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')

    const callsBeforeLandAdopt = verifyReviewCalls
    const adoptAtLand = await resumeManagedTicket(taskIdB, '2026-12-31T11:05:00.000Z', {
      mode: 'adopt-commit',
    })
    expect(adoptAtLand).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'land', adoptedCommit: h1 },
    })
    expect(await git(wtPathB, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(expectedBranchB)

    const landDone = await tickManagedTicket(gateOnlyWorker, taskIdB)
    expect(landDone).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })
    // 已具备同提交有效 verify+review 证据，land 确定性直通，零重复 LLM 调用
    expect(verifyReviewCalls).toBe(callsBeforeLandAdopt)
  })

  it('#26 剥离 GitHub issue 接单信封前缀保留合规原单标题，且非规范原单经多轮返工后 PR 标题选取最早主 Conventional Commit', async () => {
    const baseDir = await makeTempRoot('keel-721-26-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'high-autonomy',
    })
    await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-batch5',
      now: '2026-12-31T08:00:00.000Z',
    })

    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    // 1. 原单标题本身符合 Conventional Commits 时：直通规划剥离信封前缀，存量带信封前缀的 ticket_title 也优先命中原单标题
    const created1 = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#261：feat(oauth): support PKCE S256 challenge\n\nImplement PKCE.',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#261',
      },
    )
    if (!created1.ok) throw new Error(created1.error.detail)
    const wfRow1 = must(await getManagedWorkflow(created1.value), 'wfRow1')
    const directPlan1 = must(tryBuildDirectAutonomousPlan(wfRow1, pkg), 'directPlan1')
    if (!directPlan1.ok) throw new Error(directPlan1.error.detail)
    expect(directPlan1.value.plan.tickets[0]?.title).toBe(
      'feat(oauth): support PKCE S256 challenge',
    )
    expect(
      pullRequestTitle({
        issueTitle: 'GitHub issue acme/batch5#261：feat(oauth): support PKCE S256 challenge',
        commitMessage: 'fix: address review comment on typo',
      }),
    ).toBe('feat(oauth): support PKCE S256 challenge')

    // 2. 原单为非规范中文标题且开 PR 前经历多轮返工补丁提交时：端到端开出的 PR 标题取最早的主功能提交而非末尾 fix:/test:
    const created2 = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#262：支持大批量账单流式 CSV 导出\n\n实现流式导出器。',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#262',
      },
    )
    if (!created2.ok) throw new Error(created2.error.detail)
    const wfId2 = created2.value
    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async () => {
        throw new Error('no inline ticket')
      },
    }
    expect(await tickManagedWorkflow(noopWfWorker, wfId2, { inlineTicket: false })).toMatchObject({
      ok: true,
    })
    const proj2 = await getManagedWorkflowProjection(wfId2)
    if (!proj2.ok) throw new Error(proj2.error.detail)
    const node2 = must(proj2.value.nodes[0], 'node2')
    const taskId2 = must(node2.ticket_task_id, 'taskId2')
    const wtPath2 = must(node2.worktree_path, 'wtPath2')

    let executeRound = 0
    let reviewRound = 0
    const reworkWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          executeRound += 1
          if (executeRound === 1) {
            await writeFile(
              join(wtPath2, 'src/index.ts'),
              'export const exportCsvStream = () => "csv-v1"\n',
              'utf8',
            )
            await git(wtPath2, 'add', 'src/index.ts')
            await git(
              wtPath2,
              'commit',
              '-m',
              'feat(billing): implement streaming CSV invoice exporter',
            )
          } else {
            await writeFile(
              join(wtPath2, 'src/index.ts'),
              'export const exportCsvStream = () => "csv-v2"\n',
              'utf8',
            )
            await git(wtPath2, 'add', 'src/index.ts')
            await git(wtPath2, 'commit', '-m', 'test: add trailing newline assertion')
            await writeFile(
              join(wtPath2, 'src/index.ts'),
              'export const exportCsvStream = () => "csv-v3"\n',
              'utf8',
            )
            await git(wtPath2, 'add', 'src/index.ts')
            await git(wtPath2, 'commit', '-m', 'fix: address review nit')
          }
          const sha = await git(wtPath2, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `execute round ${executeRound}`,
                commit: sha,
                worktree_head: sha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const sha = await git(wtPath2, 'rev-parse', 'HEAD')
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify ok',
                worktree_head: sha,
                checks: [
                  {
                    command: 'node -e "process.exit(0)"',
                    exit_code: 0,
                    passed: true,
                    output_digest: '0'.repeat(64),
                    output_excerpt: 'ok',
                  },
                ],
              },
              usage: ZERO_USAGE,
            },
          }
        }
        reviewRound += 1
        const digest = await diffDigest(wtPath2, input.baseline_commit, sha)
        if (!digest.ok) throw new Error(digest.error.detail)
        if (reviewRound === 1) {
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'rework',
                summary: 'minor nit found',
                review: {
                  reviewed_commit: sha,
                  diff_digest: digest.value,
                  findings: [
                    {
                      id: 'f-nit',
                      severity: 'medium',
                      summary: 'refine return value in src/index.ts',
                      disposition: 'open',
                      reason: 'return value should reflect v3 after assertion update',
                    },
                  ],
                },
              },
              usage: ZERO_USAGE,
            },
          }
        }
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'lgtm',
              review: {
                reviewed_commit: sha,
                diff_digest: digest.value,
                findings: [],
              },
              obligation_verifications: fixtureReviewEvidence(input.context),
            },
            usage: ZERO_USAGE,
          },
        }
      },
    }

    // 第 1 轮：execute(feat) -> review(rework) -> READY/execute
    expect(await tickManagedTicket(reworkWorker, taskId2)).toMatchObject({
      ok: true,
      value: { status: 'READY' },
    })
    // 第 2 轮：execute(test + fix) -> verify -> review(0 findings) -> land -> WAITING_GATEWAY
    expect(await tickManagedTicket(reworkWorker, taskId2)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })

    const task2 = await getManagedTicket(taskId2)
    if (!task2.ok) throw new Error(task2.error.detail)
    const head2 = await git(wtPath2, 'rev-parse', 'HEAD')
    expect(await resolveSemanticCommitMessage(wtPath2, head2, task2.value)).toBe(
      'feat(billing): implement streaming CSV invoice exporter',
    )

    const prGw = new RecordingPrGateway()
    const gwRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: prGw,
      pullRequestStates: prGw,
    })
    expect(gwRes).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED' },
    })
    expect(prGw.lastTitle).toBe('feat(billing): implement streaming CSV invoice exporter')
  })

  it('#10 合并后根验证默认超时放宽至 300s、支持 repo.check_timeout_ms，且本地检查超时归入 transient_infra 退避放大重验、绝不派生 delta-repair', async () => {
    expect(DEFAULT_ROOT_VERIFICATION_TIMEOUT_MS).toBe(300_000)

    const baseDir = await makeTempRoot('keel-721-10-')
    const markerDir = join(baseDir, 'markers')
    await mkdir(markerDir, { recursive: true })

    // 构造一个耗时约 130ms 的验证契约：首轮传入 70ms 触发 RUN_TIMEOUT，次轮因超时重试自动 2x 放大至 140ms 变绿通过！
    const slowCheckScript = `const fs = require('fs'); const p = ${JSON.stringify(join(markerDir, 'runs.txt'))}; fs.appendFileSync(p, '1\\n'); setTimeout(() => process.exit(0), 120);`
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'high-autonomy',
      files: {
        'src/a.ts': 'export const a = 1\n',
        'src/b.ts': 'export const b = 1\n',
      },
      verificationContract: {
        version: '1',
        checks: [
          {
            id: 'root_slow_suite',
            kind: 'local',
            argv: ['node', '-e', slowCheckScript],
          },
        ],
      },
    })
    await asOwner((c) =>
      c.query('UPDATE repo SET check_timeout_ms = 420000 WHERE id = $1', [repoId]),
    )

    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const created = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#10：[Epic] 双节点合流根验证超时退避回归',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#10',
      },
    )
    if (!created.ok) throw new Error(created.error.detail)
    const wfId = created.value

    const plan: JstackRoutePlan = {
      ...fixtureRoutePlan('M', 2),
      route_size: 'M',
      tickets: [
        {
          key: 'node-a',
          ticket_id: 'B5-10-A',
          title: 'feat: update module a',
          description: 'update src/a.ts',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/a.ts'],
          acceptance: ['update src/a.ts'],
        },
        {
          key: 'node-b',
          ticket_id: 'B5-10-B',
          title: 'feat: update module b',
          description: 'update src/b.ts',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/b.ts'],
          acceptance: ['update src/b.ts'],
        },
      ],
    }
    expect(await commitManagedWorkflowPlan(wfId, plan)).toMatchObject({ ok: true })

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async () => {
        throw new Error('no inline')
      },
    }
    // 物化两个并行叶节点并跑完到 ARCHIVED
    expect(await tickManagedWorkflow(noopWfWorker, wfId, { inlineTicket: false })).toMatchObject({
      ok: true,
    })
    const projInit = await getManagedWorkflowProjection(wfId)
    if (!projInit.ok) throw new Error(projInit.error.detail)

    for (const node of projInit.value.nodes) {
      const tid = must(node.ticket_task_id, `task for ${node.node_key}`)
      const wt = must(node.worktree_path, `wt for ${node.node_key}`)
      const targetFile = node.node_key === 'node-a' ? 'src/a.ts' : 'src/b.ts'
      const worker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: WORKER_TOOLS,
        run: async (input) => {
          if (input.stage === 'execute') {
            await writeFile(join(wt, targetFile), `export const v = "${node.node_key}"\n`, 'utf8')
            await git(wt, 'add', targetFile)
            await git(wt, 'commit', '-m', `feat: implement ${node.node_key}`)
            const sha = await git(wt, 'rev-parse', 'HEAD')
            return {
              ok: true as const,
              value: {
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: `done ${node.node_key}`,
                  commit: sha,
                  worktree_head: sha,
                },
                usage: ZERO_USAGE,
              },
            }
          }
          const sha = await git(wt, 'rev-parse', 'HEAD')
          const digest = await diffDigest(wt, input.baseline_commit, sha)
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'reviewed',
                review: {
                  reviewed_commit: sha,
                  diff_digest: digest.value,
                  findings: [],
                },
                obligation_verifications: fixtureReviewEvidence(input.context),
              },
              usage: ZERO_USAGE,
            },
          }
        },
      }
      const tickRes = await tickManagedTicket(worker, tid)
      expect(tickRes).toMatchObject({
        ok: true,
        value: { status: 'DONE', stage: 'land' },
      })
    }

    // 同步节点到 ARCHIVED，同时首轮传入 70ms 验证超时触发 RUN_TIMEOUT -> deferred_backoff（不生 delta-repair！）
    const rootTimeoutWorker: ManagedWorkflowWorker = {
      ...noopWfWorker,
      verifyTimeoutMs: 70,
    }
    const firstRootTick = await tickManagedWorkflow(rootTimeoutWorker, wfId, {
      inlineTicket: false,
      now: '2026-12-31T12:00:00.000Z',
    })
    expect(firstRootTick).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', action: 'root_verify_backoff' },
    })
    const projAfterTimeout = await getManagedWorkflowProjection(wfId)
    if (!projAfterTimeout.ok) throw new Error(projAfterTimeout.error.detail)
    // 图版本必须仍为 1，严禁派生任何 delta-repair 节点！
    expect(projAfterTimeout.value.workflow.current_graph_version).toBe(1)
    expect(projAfterTimeout.value.nodes.map((n) => n.node_key).sort()).toEqual(['node-a', 'node-b'])
    expect(projAfterTimeout.value.workflow.last_error).toContain('ROOT_VERIFY_TRANSIENT')

    // 第 2 轮重试：若单次基础超时设为 40ms（2x 放大后 80ms 仍 < 120ms），继续归入 transient_infra 退避，绝不派生 delta-repair
    const secondTimeoutTick = await tickManagedWorkflow(
      { ...noopWfWorker, verifyTimeoutMs: 40 },
      wfId,
      {
        inlineTicket: false,
        now: '2026-12-31T12:02:00.000Z',
      },
    )
    expect(secondTimeoutTick).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', action: 'root_verify_backoff' },
    })

    // 第 3 轮重试：验证两方面——(1) 基础 90ms 因历史超时自动 2x 放大至 180ms (> 120ms)；(2) 不显式传 verifyTimeoutMs 时默认读取 repo.check_timeout_ms (420s >= 300s) 直接通过并结算 DONE！
    const thirdRootRes = await tickManagedWorkflow(noopWfWorker, wfId, {
      inlineTicket: false,
      now: '2026-12-31T12:08:00.000Z',
    })
    expect(thirdRootRes).toMatchObject({
      ok: true,
      value: { status: 'DONE' },
    })
    const projDone = await getManagedWorkflowProjection(wfId)
    if (!projDone.ok) throw new Error(projDone.error.detail)
    expect(projDone.value.workflow.status).toBe('DONE')
    expect(projDone.value.workflow.current_graph_version).toBe(1)
  })

  it('#5 createTicketRepository 失败清理半成品目录、ensureWorktree 在 workflow-retry 自动清理残留目录，且 GitWorkspace 裸仓半成品自愈不留 .tmp', async () => {
    const baseDir = await makeTempRoot('keel-721-5-')
    const { repoId, root, remote, worktreeRoot } = await setupGitRepoAndRegister({ baseDir })

    // 1. createTicketRepository 遇到非法 base commit 检出失败时，立即抹除半成品 clone 目录
    const brokenCloneTarget = join(baseDir, 'half-cloned-ticket')
    await expect(
      createTicketRepository(root, brokenCloneTarget, 'ai/test-half', 'deadbeef'.repeat(5)),
    ).rejects.toThrow()
    expect(existsSync(brokenCloneTarget)).toBe(false)

    // 2. GitWorkspace.prepareManagedBaseline：裸仓缓存目录存在损坏半成品时自动清理重克隆自愈，且零残留 .tmp-*
    const keelHome = join(baseDir, 'keel-home')
    const gw = new GitWorkspace({ root: keelHome })
    const bareMirrorPath = gw.managedMirrorPath(repoId)
    await mkdir(join(bareMirrorPath, 'objects'), { recursive: true })
    await writeFile(join(bareMirrorPath, 'CORRUPT_PARTIAL'), 'interrupted\n', 'utf8')

    const baselineRes = await gw.prepareManagedBaseline(
      repoId,
      `file://${remote}`,
      'main',
      randomUUID(),
    )
    expect(baselineRes.ok).toBe(true)
    const reposEntries = await readdir(join(keelHome, 'repos'))
    expect(reposEntries.filter((name) => name.startsWith('.tmp-'))).toEqual([])

    // 3. ensureWorktree + workflow-retry：节点物化前磁盘残留半成品非空目录时，自动清理并物化成功
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const created = await createManagedWorkflow(
      repoId,
      pkgPath,
      'GitHub issue acme/batch5#5：feat: self-heal half-baked worktree on materialize',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/batch5#5',
      },
    )
    if (!created.ok) throw new Error(created.error.detail)
    const wfId = created.value
    const singlePlan: JstackRoutePlan = {
      ...fixtureRoutePlan('S', 1),
      tickets: [
        {
          key: 'n1',
          ticket_id: 'B5-5-1',
          title: 'feat: self-heal worktree',
          description: 'test worktree cleanup',
          size: 'S',
          depends_on: [],
          scope_paths: ['*'],
          acceptance: ['worktree materialized cleanly'],
        },
      ],
    }
    expect(await commitManagedWorkflowPlan(wfId, singlePlan)).toMatchObject({ ok: true })

    // 模拟上次物化克隆中断：节点仍为 PENDING（ticket_task_id IS NULL），磁盘残留半成品非空工作树目录，工作流因 materialize_failed 处于 PAUSED
    const expectedWtPath = join(worktreeRoot, `${wfId.slice(0, 8)}-n1`)
    await mkdir(join(expectedWtPath, '.git', 'objects'), { recursive: true })
    await writeFile(join(expectedWtPath, 'partial.txt'), 'half-baked\n', 'utf8')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='PAUSED', last_error='WORKSPACE_ERROR: clone timed out'
         WHERE id=$1`,
        [wfId],
      ),
    )

    const retried = await retryManagedWorkflow(wfId)
    expect(retried).toMatchObject({
      ok: true,
      value: { status: 'READY', retriedNodes: ['n1'] },
    })

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      run: async () => {
        throw new Error('no inline')
      },
    }
    expect(await tickManagedWorkflow(noopWfWorker, wfId, { inlineTicket: false })).toMatchObject({
      ok: true,
    })

    const proj = await getManagedWorkflowProjection(wfId)
    if (!proj.ok) throw new Error(proj.error.detail)
    const node = must(proj.value.nodes[0], 'materialized node')
    expect(node.ticket_task_id).toBeTruthy()
    expect(existsSync(join(expectedWtPath, 'partial.txt'))).toBe(false)
    const healedWt = await inspectTicketWorktree(expectedWtPath)
    expect(healedWt).toMatchObject({
      ok: true,
      value: { branch: formatWorkflowNodeBranch(wfId, 'n1'), clean: true },
    })
  })

  it('#4 DONE 工作流支持显式 issue-redrive（校验远端 OPEN + 豁免上代已合并 PR）与后台 poller 零误报自动续接真正 Reopen 的原单', async () => {
    const baseDir = await makeTempRoot('keel-721-4-')
    const { repoId, remote, remoteUrl, root, worktreeRoot, baselineSha } =
      await setupGitRepoAndRegister({
        baseDir,
        remoteUrlOverride: 'https://github.com/acme/batch5-redrive.git',
      })
    await git(root, 'push', `file://${remote}`, 'main:main')
    // 准备 bare mirror 供 runManagedIssue remote_mirror 建单使用
    const keelHome = join(baseDir, 'keel-home-4')
    const prevKeelHome = process.env.KEEL_HOME
    process.env.KEEL_HOME = keelHome

    try {
      const pkg = fixtureRoutePackage({
        planningContract: 'advisory',
        completionTarget: 'merged',
      }) as unknown as JstackRoutePackage
      const pkgPath = join(baseDir, 'route-pkg.json')
      await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')
      await asOwner((c) =>
        c.query('UPDATE repo SET route_package_path = $2 WHERE id = $1', [repoId, pkgPath]),
      )

      // 写入第 1 代已完结 DONE 工作流 w1 及关联的历史已合并 PR #88（模拟 pr_ready/merged 完结现场）
      const created1 = await createManagedWorkflow(
        repoId,
        pkgPath,
        'GitHub issue acme/batch5-redrive#4：feat: generation 1 implementation',
        {
          baselineCommit: baselineSha,
          scopePaths: ['*'],
          worktreeRoot,
          externalIssue: 'acme/batch5-redrive#4',
        },
      )
      if (!created1.ok) throw new Error(created1.error.detail)
      const wfId1 = created1.value
      const noopWfWorker: ManagedWorkflowWorker = {
        harness: 'pi',
        toolInventory: WORKER_TOOLS,
        run: async () => {
          throw new Error('no inline')
        },
      }
      expect(await tickManagedWorkflow(noopWfWorker, wfId1, { inlineTicket: false })).toMatchObject(
        { ok: true },
      )
      const proj1 = await getManagedWorkflowProjection(wfId1)
      if (!proj1.ok) throw new Error(proj1.error.detail)
      const node1 = must(proj1.value.nodes[0], 'node1')
      const taskId1 = must(node1.ticket_task_id, 'taskId1')

      const doneAt = '2026-12-31T09:00:00.000Z'
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_ticket_task
           SET status = 'PR_READY',
               handoff = jsonb_build_object(
                 'pull_request',
                 jsonb_build_object(
                   'number', 88,
                   'url', 'https://github.com/acme/batch5-redrive/pull/88',
                   'head_branch', 'ai/wf-gen1'
                 )
               ),
               updated_at = $2
           WHERE id = $1`,
          [taskId1, doneAt],
        )
        await c.query(
          `UPDATE managed_workflow_node SET status = 'ARCHIVED', updated_at = $2 WHERE id = $1`,
          [node1.id, doneAt],
        )
        await c.query(
          `UPDATE managed_workflow SET status = 'DONE', updated_at = $2 WHERE id = $1`,
          [wfId1, doneAt],
        )
      })

      const repoRow: RepoRow = {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        local_path: join(baseDir, 'repo'),
        route_package_path: pkgPath,
        default_scope_paths: ['*'],
      }

      const mergedPrStates: PullRequestStateGateway = {
        getPullRequest: async () =>
          ok({
            number: 88,
            url: 'https://github.com/acme/batch5-redrive/pull/88',
            state: 'closed',
            merged: true,
            mergedAt: doneAt,
            mergeSha: baselineSha,
            closedAt: doneAt,
            headSha: baselineSha,
            baseSha: null,
            headBranch: 'ai/wf-gen1',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          }),
      }
      const openPrStates: PullRequestStateGateway = {
        getPullRequest: async () =>
          ok({
            number: 88,
            url: 'https://github.com/acme/batch5-redrive/pull/88',
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: baselineSha,
            baseSha: null,
            headBranch: 'ai/wf-gen1',
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          }),
      }

      // 1. 后台 poller 防死循环校验：
      // (a) 从未关闭过的普通 DONE open issue（stateReason: null，无关单投递）-> 必须返回 false！
      const neverClosedIssue: ListedIssue = {
        number: 4,
        title: 'feat: generation 1 implementation',
        state: 'open',
        stateReason: null,
        isPullRequest: false,
        labels: ['keel'],
      }
      expect(
        await shouldRedriveReopenedDoneIssue(
          { repo: repoRow, externalRef: 'acme/batch5-redrive#4', issue: neverClosedIssue },
          {
            pullRequestStates: mergedPrStates,
            listIssueLifecycleEvents: async () => {
              throw new Error('常规未重开 DONE 单不得调用 lifecycle API')
            },
          },
        ),
      ).toBe(false)

      // (b) stateReason='reopened' 但最新 reopened 事件早于 w1.updated_at（进单前曾重开，非完结后重开）-> 必须返回 false！
      const staleReopenedIssue: ListedIssue = {
        ...neverClosedIssue,
        stateReason: 'reopened',
      }
      expect(
        await shouldRedriveReopenedDoneIssue(
          { repo: repoRow, externalRef: 'acme/batch5-redrive#4', issue: staleReopenedIssue },
          {
            pullRequestStates: mergedPrStates,
            listIssueLifecycleEvents: async () =>
              ok({
                events: [{ event: 'reopened', createdAt: '2026-12-31T08:00:00.000Z' }],
                pagesScanned: 1,
                truncated: false,
              }),
          },
        ),
      ).toBe(false)

      // (c) 证据 B：stateReason='reopened' 且最新 reopened 事件晚于 w1.updated_at，但旧 PR 仍处于 open -> 返回 false 不并发重开 PR；旧 PR 已 merged -> 返回 true！
      expect(
        await shouldRedriveReopenedDoneIssue(
          { repo: repoRow, externalRef: 'acme/batch5-redrive#4', issue: staleReopenedIssue },
          {
            pullRequestStates: openPrStates,
            listIssueLifecycleEvents: async () =>
              ok({
                events: [{ event: 'reopened', createdAt: '2026-12-31T09:30:00.000Z' }],
                pagesScanned: 1,
                truncated: false,
              }),
          },
        ),
      ).toBe(false)
      expect(
        await shouldRedriveReopenedDoneIssue(
          { repo: repoRow, externalRef: 'acme/batch5-redrive#4', issue: staleReopenedIssue },
          {
            pullRequestStates: mergedPrStates,
            listIssueLifecycleEvents: async () =>
              ok({
                events: [{ event: 'reopened', createdAt: '2026-12-31T09:30:00.000Z' }],
                pagesScanned: 1,
                truncated: false,
              }),
          },
        ),
      ).toBe(true)

      // (d) 证据 A：issue_delivery 曾为 w1 成功投递关单记录，如今原单重新为 open -> 无需 lifecycle API 直接确认 Reopen 并由 pollOnce 驱动！
      await asOwner((c) =>
        c.query(
          `INSERT INTO issue_delivery(
             managed_workflow_id, repo_id, remote_url, issue_number, event_name,
             dedupe_key, body, close_reason, attempts, delivered_at, created_at
           ) VALUES ($1, $2, $3, 4, 'done', $4, 'closed by w1', 'completed', 1, $5, $5)`,
          [wfId1, repoId, remoteUrl, `done:${wfId1}`, doneAt],
        ),
      )
      const drivenCalls: unknown[] = []
      const pollerDeps: PollerDeps = {
        listRepos: async () => [repoRow],
        listIssues: async () => ok({ issues: [neverClosedIssue], truncated: false }),
        managed: {
          preflight: async () => ok({ routePackagePath: pkgPath, scopePaths: ['*'], worktreeRoot }),
          workflowStatus: async () => 'DONE',
          shouldRedriveReopenedDoneIssue: (item) =>
            shouldRedriveReopenedDoneIssue(item, {
              pullRequestStates: mergedPrStates,
              listIssueLifecycleEvents: async () =>
                ok({ events: [], pagesScanned: 1, truncated: false }),
            }),
        },
        runIssue: async (item) => {
          drivenCalls.push(item)
          return ok({ created: true })
        },
        reconcile: {
          listIngestedTasks: async () => [],
          issueState: async () => ok({ state: 'open', closedAt: null }),
          cancelTask: async () => ok({ advanced: false, transitionId: null, reason: null }),
          redactDetail: (e) => String(e),
          now: () => '2026-12-31T10:00:00.000Z',
          log: () => undefined,
        },
        now: () => '2026-12-31T10:00:00.000Z',
        log: () => undefined,
      }
      const pollRes = await pollOnce(pollerDeps)
      expect(pollRes.stats.driven).toBe(1)
      expect(pollRes.stats.skipped).toBe(0)
      expect(drivenCalls).toMatchObject([
        {
          managed: {
            externalRef: 'acme/batch5-redrive#4',
            operatorRedrive: true,
          },
        },
      ])

      // 2. 显式 CLI `keel managed issue-redrive`：
      // (a) 远端原单为 closed 时拒绝并给出清晰 Reopen 提示
      vi.spyOn(GitHubProvider.prototype, 'getIssue').mockResolvedValueOnce(
        ok({
          number: 4,
          title: 'feat: generation 1 implementation',
          body: 'Updated requirements for gen 2',
          state: 'closed',
          stateReason: 'completed',
          closedAt: doneAt,
          labels: ['keel'],
          isPullRequest: false,
          openBlockers: null,
        }),
      )
      const errLogs: string[] = []
      vi.spyOn(console, 'error').mockImplementation((...args) => {
        errLogs.push(args.map(String).join(' '))
      })
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      process.exitCode = undefined
      await managedMain(['issue-redrive', '--issue', 'acme/batch5-redrive#4'])
      expect(process.exitCode).toBe(1)
      expect(errLogs.join('\n')).toContain('重新打开（Reopen）原单后再执行 issue-redrive')

      // (b) 远端原单为 open 但上代 DONE 工作流的 PR #88 仍处于 open 时：未传 --allow-duplicate-pr 继续拦截防重开 PR
      errLogs.length = 0
      process.exitCode = undefined
      vi.spyOn(GitHubProvider.prototype, 'getIssue').mockResolvedValue(
        ok({
          number: 4,
          title: 'feat: generation 2 follow-up',
          body: 'Follow-up requirements after reopen',
          state: 'open',
          stateReason: 'reopened',
          closedAt: null,
          labels: ['keel'],
          isPullRequest: false,
          openBlockers: null,
        }),
      )
      vi.spyOn(GitHubProvider.prototype, 'getPullRequest').mockResolvedValueOnce(
        ok({
          number: 88,
          url: 'https://github.com/acme/batch5-redrive/pull/88',
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: baselineSha,
          baseSha: null,
          headBranch: 'ai/wf-gen1',
          baseBranch: 'main',
          mergeable: true,
          mergeableState: 'clean',
        }),
      )
      await managedMain(['issue-redrive', '--issue', 'acme/batch5-redrive#4'])
      expect(process.exitCode).toBe(1)
      expect(errLogs.join('\n')).toContain('仍存在远端 open PR #88')

      // (c) 远端原单为 open 且上代 DONE 工作流的历史 PR #88 已 merged 时：零新开关直接放行创建第 2 代新工作流（旧 DONE 行不改写！）
      process.exitCode = undefined
      vi.spyOn(GitHubProvider.prototype, 'listIssueComments').mockResolvedValue(
        ok({ comments: [], truncated: false }),
      )
      vi.spyOn(GitHubProvider.prototype, 'getPullRequest').mockResolvedValue(
        ok({
          number: 88,
          url: 'https://github.com/acme/batch5-redrive/pull/88',
          state: 'closed',
          merged: true,
          mergedAt: doneAt,
          mergeSha: baselineSha,
          closedAt: doneAt,
          headSha: baselineSha,
          baseSha: null,
          headBranch: 'ai/wf-gen1',
          baseBranch: 'main',
          mergeable: null,
          mergeableState: null,
        }),
      )
      const origPrepareBaseline = GitWorkspace.prototype.prepareManagedBaseline
      vi.spyOn(GitWorkspace.prototype, 'prepareManagedBaseline').mockImplementation(
        async (rId, _url, _base, wfId) => {
          const realGw = new GitWorkspace({ root: keelHome })
          return origPrepareBaseline.call(realGw, rId, `file://${remote}`, 'main', wfId)
        },
      )

      errLogs.length = 0
      const outLogs: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...args) => {
        outLogs.push(args.map(String).join(' '))
      })
      await managedMain(['issue-redrive', '--issue', 'acme/batch5-redrive#4'])
      expect(errLogs).toEqual([])
      expect(process.exitCode).toBeUndefined()
      expect(JSON.parse(outLogs.join('\n'))).toMatchObject({
        issue: 'acme/batch5-redrive#4',
        created: true,
      })

      const wfRows = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string; status: string }>(
            `SELECT id, status FROM managed_workflow
             WHERE repo_id = $1 AND external_issue = 'acme/batch5-redrive#4'
             ORDER BY created_at ASC`,
            [repoId],
          ),
        )
      ).rows
      expect(wfRows).toHaveLength(2)
      expect(wfRows[0]).toEqual({ id: wfId1, status: 'DONE' })
      expect(wfRows[1]?.id).not.toBe(wfId1)
      expect(wfRows[1]?.status).toBe('ROUTING')
    } finally {
      if (prevKeelHome === undefined) delete process.env.KEEL_HOME
      else process.env.KEEL_HOME = prevKeelHome
    }
  })
})
