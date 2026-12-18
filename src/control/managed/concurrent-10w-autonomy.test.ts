import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
/**
 * 10-Worker 同仓并发交付、behind 前置同步、统一可解释预算账本与配置残留诊断验收测试（#428 DoD）。
 *
 * 覆盖：
 *   1. 10 个并发 Worker 同时处理同仓同基线（repoA/main）10 张 PR（T01..T10）+ 跨仓独立任务（T11）：
 *      - 独立模块并发实现、并发独立 verify || review、零 LLM 确定性 land、串行 merge 队列；
 *      - 共享热点文件冲突（T08 与 T09 同改 src/hotspot/registry.ts，后合入者触发真实 Git 合并冲突并自动单轮解冲收敛）；
 *      - 外部提交中途推进 origin/main + behind 且 required checks 缺失（T10 在 behindUntriggeredTimeoutMs 内提前识别并执行纯机械基线同步，零 execute 重跑、零返工扣减、零尝试预算净损耗）；
 *      - 全程 0 次人工干预，11/11 任务全部收敛为 DONE（远端真实合并进 bare Git main 分支）。
 *   2. 统一可解释预算账本（IndependentBudgetLedger）：
 *      - 严格拆分 active_execution_ms / external_wait_ms / human_wait_ms / mechanical_sync_count / code_rework_count；
 *      - 外部 CI/人工等待超 4h 但主动执行未超时绝不误杀，触及 owner_hard_deadline_at 立即确定性熔断。
 *   3. readiness-preflight 对 high_autonomy 仓残留 1.0 路线包、低阈值 max_auto_merge_files 与未配置 verification_contract 的联合诊断。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { loadModelRoutingSettings } from '../../execution/model-routing.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { computeIntegrationProof } from '../../fact/git-merge-proof.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import {
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  evaluateAdaptiveRescueBudget,
} from './adaptive-rescue-policy.js'
import { readIndependentBudgetLedgerInTx } from './adaptive-rescue-store.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { listDelegationPolicies, recordDelegationPolicy } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { evaluateRepoReadiness } from './readiness-preflight.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { prepareScopeExpansionDecisionInTx } from './ticket-scope.js'
import { getManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 300_000 })

const run = promisify(execFile)
const TEST_USAGE = {
  tokens_in: 120,
  tokens_out: 60,
  cost_usd: 0.005,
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

interface RealRepoFixture {
  readonly baseDir: string
  readonly repoId: string
  readonly root: string
  readonly remote: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly mergeScratch: string
}

function buildAutonomousMergePolicy(
  projectId: string,
  remoteUrl: string,
  baseBranch = 'main',
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'autonomous-concurrent-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-concurrent',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'allow-push-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 20,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'allow-merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, `base:${baseBranch}`],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 20,
        },
        budget_limits: { max_attempts: 8, max_tokens: 500_000, max_cost_usd: 10 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

async function createRealRepoFixture(prefix: string): Promise<RealRepoFixture> {
  const rawDir = await mkdtemp(join(tmpdir(), `keel-10w-${prefix}-`))
  const baseDir = await realpath(rawDir)
  const remote = join(baseDir, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(baseDir, 'seed')
  const mergeScratch = join(baseDir, 'merge-scratch')
  const worktreeRoot = join(baseDir, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })

  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Concurrent Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src', 'modules'), { recursive: true })
  await mkdir(join(root, 'src', 'hotspot'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const appVersion = "0.10.1"\n')
  await writeFile(
    join(root, 'src', 'hotspot', 'registry.ts'),
    'export const REGISTERED = ["core"]\n',
  )
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial baseline')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')

  await run('git', ['clone', remoteUrl, mergeScratch])
  await git(mergeScratch, 'config', 'user.name', 'GitHub Merge Simulator')
  await git(mergeScratch, 'config', 'user.email', 'merge@github.test')

  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--default-branch',
      'main',
      '--issue-label',
      'ai-work',
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-concurrent',
      '--confirm',
    ])
  } finally {
    process.exitCode = undefined
    logSpy.mockRestore()
    errSpy.mockRestore()
    warnSpy.mockRestore()
  }

  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('failed to register test repo')

  await asOwner((c) =>
    c.query(
      `UPDATE repo
       SET verification_contract=$2::jsonb, max_auto_merge_files=20
       WHERE id=$1`,
      [
        repoRow.id,
        JSON.stringify({
          version: '1',
          checks: [{ id: 'git-status', kind: 'local', argv: ['git', 'status', '--short'] }],
        }),
      ],
    ),
  )
  await asOwner((c) =>
    c.query('DELETE FROM managed_delegation_policy WHERE project_id=$1', [repoRow.id]),
  )
  const recorded = await recordDelegationPolicy(
    buildAutonomousMergePolicy(repoRow.id, remoteUrl, 'main'),
  )
  if (!recorded.ok) throw new Error(recorded.error.detail)

  return {
    baseDir,
    repoId: repoRow.id,
    root,
    remote,
    remoteUrl,
    worktreeRoot,
    mergeScratch,
  }
}

interface SimulatedPrRecord {
  readonly number: number
  readonly url: string
  readonly remoteUrl: string
  readonly headBranch: string
  readonly baseBranch: string
  headSha: string
  state: 'open' | 'closed'
  merged: boolean
  mergeSha: string | null
  mergedAt: string | null
  closedAt: string | null
  readonly title: string
}

/**
 * 基于真实 bare Git 仓库的并发 PR / Required Checks / Merge 模拟器：
 * - `createPullRequest` 对同一 headBranch 幂等复用并刷新最新推送的 headSha；
 * - `getPullRequest` / `observeRequiredChecks` 实时对比 bare remote 上真实的 `refs/heads/main` 与 `refs/heads/<headBranch>`，
 *   真实计算 `clean` / `behind` / `dirty`（合并冲突）；
 * - 支持指定某任务在 `behind` 状态下不产出 CI 检查记录（复现 GitHub 严格分支保护下 behind PR 无 check_run 挂起场景）；
 * - `mergePullRequest` 在真实 git 锁内将 PR 分支合并进 bare remote 的 `main`，使后续在途 PR 真实落后或产生冲突！
 */
class RealBareGitGitHubGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private readonly repos = new Map<string, RealRepoFixture>()
  private readonly prs = new Map<string, SimulatedPrRecord>()
  private readonly prByBranch = new Map<string, number>()
  private readonly mergeLocks = new Map<string, Promise<void>>()
  private readonly mergeabilityCache = new Map<
    string,
    {
      readonly baseSha: string
      readonly headSha: string
      readonly mergeable: boolean
      readonly mergeableState: 'clean' | 'behind' | 'dirty'
      readonly integrationTreeSha: string | null
    }
  >()
  readonly requireUpToDateCiTitles = new Set<string>()
  strictBranchProtection = true
  readonly mergedTitles: string[] = []
  nextPrNumber = 1001

  registerRepo(fixture: RealRepoFixture): void {
    this.repos.set(this.norm(fixture.remoteUrl), fixture)
  }

  private norm(url: string): string {
    return url
      .trim()
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
  }

  private prKey(remoteUrl: string, prNumber: number): string {
    return `${this.norm(remoteUrl)}#${prNumber}`
  }

  private branchKey(remoteUrl: string, headBranch: string): string {
    return `${this.norm(remoteUrl)}:${headBranch}`
  }

  private async withRepoLock<T>(remoteUrl: string, fn: () => Promise<T>): Promise<T> {
    const key = this.norm(remoteUrl)
    const prev = this.mergeLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.mergeLocks.set(
      key,
      prev.then(() => current),
    )
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private async evaluateLiveMergeability(
    fixture: RealRepoFixture,
    pr: SimulatedPrRecord,
  ): Promise<{
    readonly baseSha: string
    readonly headSha: string
    readonly mergeable: boolean
    readonly mergeableState: 'clean' | 'behind' | 'dirty'
    readonly integrationTreeSha: string | null
  }> {
    const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.headBranch}`).catch(
      () => pr.headSha,
    )
    pr.headSha = headSha
    const cacheKey = `${this.norm(fixture.remoteUrl)}:${baseSha}:${headSha}`
    const cached = this.mergeabilityCache.get(cacheKey)
    if (cached !== undefined) return cached

    const isUpToDate = await run('git', [
      '--git-dir',
      fixture.remote,
      'merge-base',
      '--is-ancestor',
      baseSha,
      headSha,
    ])
      .then(() => true)
      .catch(() => false)

    if (isUpToDate) {
      const treeSha = await git(fixture.remote, 'rev-parse', `${headSha}^{tree}`)
      const cleanRes = {
        baseSha,
        headSha,
        mergeable: true,
        mergeableState: 'clean' as const,
        integrationTreeSha: treeSha,
      }
      this.mergeabilityCache.set(cacheKey, cleanRes)
      return cleanRes
    }

    return this.withRepoLock(fixture.remoteUrl, async () => {
      const recheck = this.mergeabilityCache.get(cacheKey)
      if (recheck !== undefined) return recheck
      await git(fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
      const proof = await computeIntegrationProof({
        worktreePath: fixture.mergeScratch,
        baseSha,
        headSha,
      })
      const computed =
        proof.status === 'CONFLICT'
          ? {
              baseSha,
              headSha,
              mergeable: false,
              mergeableState: 'dirty' as const,
              integrationTreeSha: null,
            }
          : {
              baseSha,
              headSha,
              mergeable: true,
              mergeableState: this.strictBranchProtection
                ? ('behind' as const)
                : ('clean' as const),
              integrationTreeSha: proof.status === 'CLEAN' ? proof.integrationTreeSha : null,
            }
      this.mergeabilityCache.set(cacheKey, computed)
      return computed
    })
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    if (fixture === undefined) return err(makeError('NOT_FOUND', 'unknown repo'))
    const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${input.headBranch}`)
    const bKey = this.branchKey(input.remoteUrl, input.headBranch)
    const existingNum = this.prByBranch.get(bKey)
    if (existingNum !== undefined) {
      const existing = this.prs.get(this.prKey(input.remoteUrl, existingNum))
      if (existing !== undefined && existing.state === 'open') {
        existing.headSha = headSha
        return ok({ number: existing.number, url: existing.url, created: false })
      }
    }
    const num = this.nextPrNumber++
    const url = `https://github.com/acme/concurrent-10w/pull/${num}`
    const rec: SimulatedPrRecord = {
      number: num,
      url,
      remoteUrl: input.remoteUrl,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      headSha,
      state: 'open',
      merged: false,
      mergeSha: null,
      mergedAt: null,
      closedAt: null,
      title: input.title,
    }
    this.prs.set(this.prKey(input.remoteUrl, num), rec)
    this.prByBranch.set(bKey, num)
    return ok({ number: num, url, created: true })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(this.prKey(input.remoteUrl, input.number))
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.number} not found`))
    }
    if (pr.state === 'closed') {
      return ok({
        number: pr.number,
        url: pr.url,
        state: 'closed',
        merged: pr.merged,
        mergedAt: pr.mergedAt,
        mergeSha: pr.mergeSha,
        closedAt: pr.closedAt,
        headSha: pr.headSha,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch,
        mergeable: null,
        mergeableState: 'unknown',
      })
    }
    const live = await this.evaluateLiveMergeability(fixture, pr)
    return ok({
      number: pr.number,
      url: pr.url,
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha: live.headSha,
      headBranch: pr.headBranch,
      baseBranch: pr.baseBranch,
      baseSha: live.baseSha,
      ...(live.integrationTreeSha === null ? {} : { integrationTreeSha: live.integrationTreeSha }),
      mergeable: live.mergeable,
      mergeableState: live.mergeableState,
    })
  }

  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(this.prKey(input.remoteUrl, input.number))
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.number} not found`))
    }
    const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const out = await git(fixture.remote, 'diff', '--name-only', `${baseSha}...${pr.headSha}`)
    const files = out
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((filename) => ({ filename, previousFilename: null }))
    return ok(files.length > 0 ? files : [{ filename: 'src/index.ts', previousFilename: null }])
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(this.prKey(input.remoteUrl, input.prNumber))
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.prNumber} not found`))
    }
    const live = await this.evaluateLiveMergeability(fixture, pr)
    const suppressCiBecauseBehind =
      live.mergeableState === 'behind' &&
      [...this.requireUpToDateCiTitles].some((tag) => pr.title.includes(tag))
    const suppressCiBecauseConflict = live.mergeableState === 'dirty'

    return ok({
      repoId: input.repoId,
      repo: 'acme/concurrent-10w',
      remoteUrl: input.remoteUrl,
      prNumber: pr.number,
      prUrl: pr.url,
      prState: pr.state,
      prMerged: pr.merged,
      prMergeable: live.mergeable,
      prMergeableState: live.mergeableState,
      headBranch: pr.headBranch,
      baseBranch: pr.baseBranch,
      headSha: live.headSha,
      baseSha: live.baseSha,
      ...(live.integrationTreeSha === null ? {} : { integrationTreeSha: live.integrationTreeSha }),
      observedAt: input.observedAt,
      checks:
        suppressCiBecauseBehind || suppressCiBecauseConflict
          ? []
          : input.requiredChecks.map((name, idx) => ({
              name,
              source: 'check_run' as const,
              conclusion: 'success' as const,
              externalId: `${pr.number}-${live.headSha.slice(0, 8)}-${idx}`,
              detailsUrl: `${pr.url}/checks`,
            })),
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(this.prKey(input.remoteUrl, input.prNumber))
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.prNumber} not found`))
    }
    return this.withRepoLock(fixture.remoteUrl, async () => {
      await git(fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
      const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
      const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.headBranch}`)
      if (headSha !== input.expectedHeadSha) {
        return err(makeError('CONFLICT', `expected head ${input.expectedHeadSha}, got ${headSha}`))
      }
      await git(fixture.mergeScratch, 'checkout', '-B', 'main', `origin/${pr.baseBranch}`)
      await git(fixture.mergeScratch, 'reset', '--hard', baseSha)
      try {
        await git(
          fixture.mergeScratch,
          'merge',
          '--no-ff',
          '-m',
          `Merge PR #${pr.number}: ${pr.title}`,
          headSha,
        )
      } catch {
        await git(fixture.mergeScratch, 'merge', '--abort').catch(() => undefined)
        return err(
          makeError(
            'CONFLICT',
            `PR #${pr.number} cannot be cleanly merged into ${pr.baseBranch} (merge conflict)`,
          ),
        )
      }
      const mergeSha = await git(fixture.mergeScratch, 'rev-parse', 'HEAD')
      await git(fixture.mergeScratch, 'push', 'origin', `HEAD:refs/heads/${pr.baseBranch}`)
      const now = new Date().toISOString()
      pr.state = 'closed'
      pr.merged = true
      pr.mergeSha = mergeSha
      pr.mergedAt = now
      pr.closedAt = now
      this.mergedTitles.push(pr.title)
      return ok({
        merged: true,
        sha: mergeSha,
        state: 'merged',
        message: 'Pull Request successfully merged',
      })
    })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }
}

describe('concurrent-10w-autonomy · 10-Worker 同仓并发交付、前置恢复与统一预算账本（#428）', () => {
  const createdDirs: string[] = []

  beforeEach(async () => {
    await asOwner(async (c) => {
      await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
    })
  })

  afterAll(async () => {
    for (const dir of createdDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await closePool()
  })

  it('10 个并发 Worker 在同仓同基线交付 10 张 PR + 1 张跨仓 PR：覆盖热点冲突、中途外部提交与 behind 缺 CI 前置同步，0 人工干预 100% 收敛 DONE', async () => {
    const repoA = await createRealRepoFixture('repo-a')
    const repoB = await createRealRepoFixture('repo-b')
    createdDirs.push(repoA.baseDir, repoB.baseDir)

    const gh = new RealBareGitGitHubGateway()
    gh.registerRepo(repoA)
    gh.registerRepo(repoB)
    gh.requireUpToDateCiTitles.add('[T10-BEHIND]')
    const pushGateway = new GitCliPushGateway()
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })

    let plannerCalls = 0
    let landLlmCalls = 0
    let activeWorkers = 0
    let peakConcurrentWorkers = 0
    const executeRunsByTicket = new Map<string, number>()

    const specs: ReadonlyArray<{
      readonly key: string
      readonly repo: RealRepoFixture
      readonly title: string
      readonly targetFile: string
      readonly mode: 'independent' | 'hotspot_a' | 'hotspot_b' | 'behind_missing_ci'
    }> = [
      ...Array.from({ length: 7 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0')
        return {
          key: `T${idx}`,
          repo: repoA,
          title: `feat(mod-${idx}): 新增并发独立模块 ${idx}`,
          targetFile: `src/modules/mod-${idx}.ts`,
          mode: 'independent' as const,
        }
      }),
      {
        key: 'T08',
        repo: repoA,
        title: 'feat(hotspot): 注册支付插件条目 [T08-HOTSPOT]',
        targetFile: 'src/hotspot/registry.ts',
        mode: 'hotspot_a',
      },
      {
        key: 'T09',
        repo: repoA,
        title: 'feat(hotspot): 注册审计插件条目 [T09-HOTSPOT]',
        targetFile: 'src/hotspot/registry.ts',
        mode: 'hotspot_b',
      },
      {
        key: 'T10',
        repo: repoA,
        title: 'feat(behind): 新增健康探针模块 [T10-BEHIND]',
        targetFile: 'src/modules/health-probe.ts',
        mode: 'behind_missing_ci',
      },
      {
        key: 'T11',
        repo: repoB,
        title: 'feat(cross-repo): 跨仓独立配套客户端交付 [T11-SIBLING]',
        targetFile: 'src/modules/sibling-client.ts',
        mode: 'independent',
      },
    ]

    const workflowWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gh,
      plan: async () => {
        plannerCalls += 1
        throw new Error('协议 2.0 单逻辑任务严禁触发 planner LLM')
      },
      run: async () => {
        throw new Error('inlineTicket=false 协调循环不应内联执行 stage')
      },
    }

    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      run: async (input) => {
        activeWorkers += 1
        if (activeWorkers > peakConcurrentWorkers) {
          peakConcurrentWorkers = activeWorkers
        }
        try {
          await new Promise((r) => setTimeout(r, 25))
          if (input.stage === 'land') {
            landLlmCalls += 1
            throw new Error('协议 2.0 确定性 land 严禁触发 LLM')
          }
          if (input.stage === 'execute') {
            const title = input.package.ticket.title
            const spec = specs.find((s) => title.includes(s.title))
            if (spec === undefined) throw new Error(`unknown ticket title: ${title}`)
            const runNumber = (executeRunsByTicket.get(spec.key) ?? 0) + 1
            executeRunsByTicket.set(spec.key, runNumber)

            // T10 略微延后首次提交，确保至少有前序任务或外部热修已推进 origin/main，真实触发 behind + 缺 CI
            if (spec.mode === 'behind_missing_ci' && runNumber === 1) {
              await new Promise((r) => setTimeout(r, 120))
            }

            const fullPath = join(input.workspace_path, spec.targetFile)
            await mkdir(dirname(fullPath), { recursive: true })

            // 若存在 refs/keel/sync-base（真实合并冲突返工轮次），先把远端基线合并进当前分支并解冲提交
            const syncBaseSha = await git(
              input.workspace_path,
              'rev-parse',
              '--verify',
              'refs/keel/sync-base^{commit}',
            ).catch(() => '')

            if (syncBaseSha !== '') {
              const syncHead = await git(input.workspace_path, 'rev-parse', 'HEAD')
              const alreadyMerged = await run('git', [
                '-C',
                input.workspace_path,
                'merge-base',
                '--is-ancestor',
                syncBaseSha,
                syncHead,
              ])
                .then(() => true)
                .catch(() => false)
              if (!alreadyMerged) {
                await run('git', [
                  '-C',
                  input.workspace_path,
                  'merge',
                  '--no-commit',
                  '--no-ff',
                  syncBaseSha,
                ]).catch(() => undefined)
              }
              const baseFileContent = await git(
                input.workspace_path,
                'show',
                `${syncBaseSha}:${spec.targetFile}`,
              ).catch(() => '')
              const hasBilling = baseFileContent.includes('"billing"') || spec.mode === 'hotspot_a'
              const hasAudit = baseFileContent.includes('"audit"') || spec.mode === 'hotspot_b'
              const entries = ['"core"']
              if (hasBilling) entries.push('"billing"')
              if (hasAudit) entries.push('"audit"')
              await writeFile(
                fullPath,
                `export const REGISTERED = [${entries.join(', ')}]\n`,
                'utf8',
              )
              await git(input.workspace_path, 'add', spec.targetFile)
              await git(
                input.workspace_path,
                'commit',
                '-m',
                `fix: resolve merge conflict for ${spec.key}`,
              )
            } else {
              if (spec.mode === 'hotspot_a' || spec.mode === 'hotspot_b') {
                const existing = await readFile(fullPath, 'utf8').catch(() => '')
                const hasBilling = existing.includes('"billing"') || spec.mode === 'hotspot_a'
                const hasAudit = existing.includes('"audit"') || spec.mode === 'hotspot_b'
                const entries = ['"core"']
                if (hasBilling) entries.push('"billing"')
                if (hasAudit) entries.push('"audit"')
                await writeFile(
                  fullPath,
                  `export const REGISTERED = [${entries.join(', ')}]\n`,
                  'utf8',
                )
              } else {
                await writeFile(fullPath, `export const moduleKey = "${spec.key}"\n`, 'utf8')
              }
              await git(input.workspace_path, 'add', spec.targetFile)
              await git(input.workspace_path, 'commit', '-m', `feat: implement ${spec.key}`)
            }
            const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: `implemented ${spec.key}`,
                  commit,
                  worktree_head: commit,
                } as never,
              },
            }
          }
          if (input.stage === 'review') {
            const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw new Error(digest.error.detail)
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'independent review passed',
                  review: {
                    reviewed_commit: current,
                    diff_digest: digest.value,
                    findings: [],
                  },
                  ...(snap.obligations.length === 0
                    ? {}
                    : {
                        obligation_verifications: snap.obligations.map((o) => ({
                          obligation_id: o.obligation_id,
                          status: 'satisfied',
                          basis: `reviewed obligation ${o.obligation_id}`,
                        })),
                      }),
                } as never,
              },
            }
          }
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified isolated checkout',
                worktree_head: current,
                checks: [
                  {
                    command: 'git status --short',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `verified obligation ${o.obligation_id}`,
                        check_commands: ['git status --short'],
                      })),
                    }),
              } as never,
            },
          }
        } finally {
          activeWorkers -= 1
        }
      },
    }

    const startedAtMs = Date.now()
    const routePkgPath = join(repoA.baseDir, 'route-v2-merged.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')
    const workflowIds = new Map<string, string>()
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      if (spec === undefined) continue
      const created = await createManagedWorkflow(
        spec.repo.repoId,
        routePkgPath,
        `${spec.title}\n\n实现并合并 ${spec.targetFile}`,
        {
          scopePaths: ['src'],
          worktreeRoot: spec.repo.worktreeRoot,
          externalIssue: `acme/${spec.repo === repoA ? 'repo-a' : 'repo-b'}#${100 + i}`,
        },
      )
      expect(created.ok).toBe(true)
      if (!created.ok) return
      workflowIds.set(spec.key, created.value)
    }

    // 第一轮协调：11 个单逻辑任务全部零 planner 直通物化为 READY ticket
    for (let i = 0; i < specs.length + 2; i++) {
      const wfTick = await tickManagedWorkflow(workflowWorker, undefined, { inlineTicket: false })
      expect(wfTick.ok).toBe(true)
      if (wfTick.ok && wfTick.value === null) break
    }
    expect(plannerCalls).toBe(0)

    // 在途并发期间向 repoA 的 origin/main 直接推入一笔外部 hotfix 提交，制造真实基线漂移
    const externalClone = join(repoA.baseDir, 'external-hotfix')
    await run('git', ['clone', repoA.remoteUrl, externalClone])
    await git(externalClone, 'config', 'user.name', 'External Maintainer')
    await git(externalClone, 'config', 'user.email', 'ext@acme.test')
    await writeFile(
      join(externalClone, 'src', 'external-hotfix.ts'),
      'export const hotfix = true\n',
    )
    await git(externalClone, 'add', 'src/external-hotfix.ts')
    await git(externalClone, 'commit', '-m', 'fix: external urgent hotfix on main')
    await git(externalClone, 'push', 'origin', 'HEAD:refs/heads/main')

    let stopLoops = false
    let loopError: unknown = null
    const recoveryErrors = new Map<string, number>()
    const isAllDone = async (): Promise<boolean> => {
      for (const wfId of workflowIds.values()) {
        const proj = await getManagedWorkflowProjection(wfId)
        if (!proj.ok || proj.value.workflow.status !== 'DONE') return false
      }
      return true
    }

    // 启动 10 个真实并发 Ticket Worker 循环
    const workerLoops = Array.from({ length: 10 }, async () => {
      while (!stopLoops) {
        const res = await tickManagedTicket(ticketWorker).catch(() => null)
        if (res === null || (res.ok && res.value === null)) {
          await new Promise((r) => setTimeout(r, 20))
        }
      }
    })

    // 启动与生产服务一致的解耦并发网关循环：outbox（含 merge 入队 + action 执行）、checks（含 behind 120ms 快速同步）与 workflow 归档并行推进
    const outboxLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          const evalRes = await evaluateAndQueueMergeForReadyTicket({
            pullRequestStates: gh,
            now: () => new Date().toISOString(),
          })
          if (evalRes.ok && evalRes.value.some((d) => d.outcome !== 'SKIPPED')) {
            worked = true
          }
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const act = await runActionGatewayOnce({
              push: pushGateway,
              pullRequests: gh,
              pullRequestMerge: gh,
              pullRequestStates: gh,
              now: () => new Date().toISOString(),
            })
            if (!act.ok || act.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const checksLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const chk = await observeThenEvaluateDelivery(
              {
                checks: gh,

                pollIntervalMs: 20,
                untriggeredTimeoutMs: 5 * 60_000,
                behindUntriggeredTimeoutMs: 100,
                now: () => new Date().toISOString(),
              },
              { pullRequestStates: gh },
            )
            if (!chk.ok || chk.value === null) break
            worked = true
          }
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const rec = await recoverFailedPrChecks({
              pullRequestStates: gh,
              now: () => new Date().toISOString(),
            })
            if (!rec.ok) {
              const detail = `${rec.error.kind}: ${rec.error.detail}`
              if (recoveryErrors.has(detail) || recoveryErrors.size < 12)
                recoveryErrors.set(detail, (recoveryErrors.get(detail) ?? 0) + 1)
              break
            }
            if (rec.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const workflowLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const wf = await tickManagedWorkflow(workflowWorker, undefined, { inlineTicket: false })
            if (!wf.ok || wf.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 20))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const deadline = Date.now() + 180_000
    while (Date.now() < deadline && !stopLoops) {
      if (await isAllDone()) break
      await new Promise((r) => setTimeout(r, 50))
    }
    stopLoops = true
    await Promise.all([...workerLoops, outboxLoop, checksLoop, workflowLoop])
    if (loopError !== null) throw loopError

    if (!(await isAllDone())) {
      const evalRes = await evaluateAndQueueMergeForReadyTicket({
        pullRequestStates: gh,
        now: () => new Date().toISOString(),
      })
      const diag = await asRole('keel_control', async (c) => {
        const tasks = await c.query<{
          ticket_title: string
          status: string
          current_stage: string
          attempts: number
          max_attempts: number
          rework_count: number
          last_error: string | null
          worktree_path: string
        }>(
          'SELECT ticket_title, status, current_stage, attempts, max_attempts, rework_count, last_error, worktree_path FROM managed_ticket_task ORDER BY ticket_title',
        )
        const wfs = await c.query(
          'SELECT status, last_error FROM managed_workflow ORDER BY created_at',
        )
        const mq = await c.query('SELECT * FROM managed_merge_queue_slot')
        const outbox = await c.query(
          `SELECT i.action, o.status, o.last_error
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id=o.action_intent_id
           WHERE o.status <> 'SUCCEEDED'`,
        )
        return {
          evalRes,
          tasks: tasks.rows,
          workflows: wfs.rows,
          mergeQueue: mq.rows,
          outbox: outbox.rows,
          recoveryErrors: Object.fromEntries(recoveryErrors),
        }
      })
      throw new Error(`10w delivery did not finish within 180s: ${JSON.stringify(diag, null, 2)}`)
    }
    const makespanMs = Date.now() - startedAtMs

    // 核验全部 11 张任务（repoA 同基线 10 张 PR + repoB 跨仓 1 张 PR）100% 零人工收敛 DONE
    for (const [key, wfId] of workflowIds.entries()) {
      const proj = await getManagedWorkflowProjection(wfId)
      expect(proj.ok, `workflow ${key} projection ok`).toBe(true)
      if (!proj.ok) continue
      expect(proj.value.workflow.status, `workflow ${key} status`).toBe('DONE')
      const taskId = proj.value.nodes[0]?.ticket_task_id
      expect(taskId).toBeTruthy()
      if (!taskId) continue
      const task = await getManagedTicket(taskId)
      expect(task.ok).toBe(true)
      if (task.ok) {
        expect(task.value.status, `ticket ${key} status`).toBe('DONE')
      }
    }

    // 核验零 planner、零 land LLM、高并发有效并行度与 0 人工确认决议
    expect(plannerCalls).toBe(0)
    expect(landLlmCalls).toBe(0)
    expect(peakConcurrentWorkers).toBeGreaterThanOrEqual(4)
    const humanDecisions = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_decision_resolution
         WHERE disposition IN ('human_confirmed', 'owner_required')`,
      ),
    )
    expect(Number(humanDecisions.rows[0]?.count ?? 0)).toBe(0)

    // 核验 T10（behind + 缺 CI）通过 behind_checks_synced 前置同步恢复：0 次额外 execute 重跑、0 次语义返工扣减
    const t10WfId = workflowIds.get('T10')
    if (!t10WfId) throw new Error('missing T10 workflowId')
    const t10Wf = await getManagedWorkflowProjection(t10WfId)
    const t10TaskId = t10Wf.ok ? t10Wf.value.nodes[0]?.ticket_task_id : null
    expect(t10TaskId).toBeTruthy()
    if (!t10TaskId) throw new Error('missing T10 taskId')
    expect(executeRunsByTicket.get('T10')).toBe(1)
    const t10Task = await getManagedTicket(t10TaskId)
    expect(t10Task.ok).toBe(true)
    if (t10Task.ok) {
      expect(t10Task.value.rework_count).toBe(0)
      expect(t10Task.value.max_attempts).toBeGreaterThan(5)
    }
    const behindEvents = await asRole('keel_control', (c) =>
      c.query<{ reason: string }>(
        `SELECT payload->>'reason' AS reason FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedBranchSyncReverifyRequested'`,
        [t10TaskId],
      ),
    )
    expect(behindEvents.rows.some((r) => r.reason === 'behind_checks_synced')).toBe(true)

    // 核验 T08 与 T09 的共享热点冲突在远端 main 真实保留了双方的注册条目（无静默覆盖丢失）
    await git(repoA.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    const finalRegistry = await git(
      repoA.mergeScratch,
      'show',
      'origin/main:src/hotspot/registry.ts',
    )
    expect(finalRegistry).toContain('"core"')
    expect(finalRegistry).toContain('"billing"')
    expect(finalRegistry).toContain('"audit"')
    expect((executeRunsByTicket.get('T08') ?? 0) + (executeRunsByTicket.get('T09') ?? 0)).toBe(3)
    expect(makespanMs).toBeLessThan(180_000)
  })

  it('统一预算账本拆分主动执行/外部等待/机械同步计数，且 readiness-preflight 诊断 high_autonomy 旧配置残留', async () => {
    const repo = await createRealRepoFixture('ledger')
    createdDirs.push(repo.baseDir)

    const baseline = await git(repo.remote, 'rev-parse', 'refs/heads/main')
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })
    const routePkgPath = join(repo.baseDir, 'route-v2-ledger.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')
    const created = await createManagedWorkflow(
      repo.repoId,
      routePkgPath,
      'feat(ledger): 校验统一预算账本拆分字段',
      {
        scopePaths: ['src'],
        worktreeRoot: repo.worktreeRoot,
      },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => {
        throw new Error('no planner expected')
      },
      run: async () => {
        throw new Error('no inline stage expected')
      },
    }
    await tickManagedWorkflow(noopWfWorker, created.value, { inlineTicket: false })
    const proj = await getManagedWorkflowProjection(created.value)
    expect(proj.ok).toBe(true)
    if (!proj.ok) return
    const taskId = proj.value.nodes[0]?.ticket_task_id
    expect(taskId).toBeTruthy()

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET created_at='2026-12-09T00:00:00.000Z',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          taskId,
          JSON.stringify({
            merge_sync: { count: 2, pure_base_sync_count: 2, conflict: false },
            intake_autonomy_cohort: { delivery_slo_ms: 1_800_000 },
            owner_hard_deadline_at: '2026-12-09T08:00:00.000Z',
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest,
           usage, started_at, ended_at
         ) VALUES
           ($1,$2,'execute',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T00:01Z','2026-12-09T00:03Z'),
           ($6,$2,'verify',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T01:00Z','2026-12-09T03:00Z'),
           ($7,$2,'review',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T02:00Z','2026-12-09T04:00Z')`,
        [
          randomUUID(),
          taskId,
          'a'.repeat(64),
          baseline,
          JSON.stringify(TEST_USAGE),
          randomUUID(),
          randomUUID(),
        ],
      )
    })

    if (!taskId) throw new Error('missing ledger taskId')
    const taskRes = await getManagedTicket(taskId)
    expect(taskRes.ok).toBe(true)
    if (!taskRes.ok) return
    const policies = await listDelegationPolicies(repo.repoId)

    const duringParallelStages = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T02:30:00.000Z'),
    )
    expect(duringParallelStages.ledger.active_execution_ms).toBe(92 * 60_000)

    const atFiveHours = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T05:00:00.000Z'),
    )
    expect(atFiveHours.ledger.elapsed_ms).toBe(5 * 3600_000)
    expect(atFiveHours.ledger.active_execution_ms).toBe(182 * 60_000)
    expect(atFiveHours.ledger.external_wait_ms).toBe(118 * 60_000)
    expect(atFiveHours.ledger.mechanical_sync_count).toBe(2)
    expect(atFiveHours.ledger.code_rework_count).toBe(0)
    expect(atFiveHours.ledger.intake_delivery_slo_ms).toBe(1_800_000)

    const budgetAllow = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: 'fp-ci-flake',
      history: [],
      ledger: atFiveHours.ledger,
      ownerHardCaps: atFiveHours.ownerHardCaps,
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: false,
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(budgetAllow.kind).toBe('allow')

    // 到达 08:05（超过 owner_hard_deadline_at）：立即确定性熔断退出！
    const atAfterHardDeadline = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T08:05:00.000Z'),
    )
    const budgetStop = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: 'fp-ci-flake',
      history: [],
      ledger: atAfterHardDeadline.ledger,
      ownerHardCaps: atAfterHardDeadline.ownerHardCaps,
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: false,
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(budgetStop.kind).toBe('exhausted')
    expect(budgetStop.exit_condition).toBe('owner_hard_deadline_exceeded')

    // 核验 readiness-preflight 对 high_autonomy 残留 v1.0 包 + 低阈值 max_auto_merge_files=5 + 未配 verification_contract 的合并修复诊断
    const v1RoutePath = join(repo.baseDir, 'legacy-v1-route.json')
    await writeFile(
      v1RoutePath,
      JSON.stringify({
        ...fixtureRoutePackage({ completionTarget: 'merged' }),
        protocol_version: '1.0',
      }),
      'utf8',
    )
    const readiness = evaluateRepoReadiness({
      repo: {
        id: repo.repoId,
        provider: 'github',
        remote_url: 'https://github.com/acme/high-autonomy-repo.git',
        ingress_engine: 'managed',
        local_path: repo.root,
        route_package_path: v1RoutePath,
        autonomy_preset: 'high_autonomy',
        max_auto_merge_files: 5,
        verification_contract: null,
        elevated_review: 'off',
      },
      policies,
      routing: loadModelRoutingSettings({}),
      selectedHarness: 'claude',
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
      now: '2026-12-09T05:00:00.000Z',
    })
    const codes = readiness.findings.map((f) => f.code)
    expect(codes).toContain('route_package_invalid')
    expect(codes).toContain('conservative_threshold_residue')
    expect(codes).toContain('verification_contract_unconfigured')
    const v1Finding = readiness.findings.find((f) => f.code === 'route_package_invalid')
    expect(v1Finding?.remediation).toContain('--protocol-version 2.0')
    expect(v1Finding?.severity).toBe('blocker')
    expect(
      readiness.findings.find((f) => f.code === 'conservative_threshold_residue')?.remediation,
    ).toContain('--max-auto-merge-files 0')
  })

  it('#504 10 个并发任务（同文件无冲突 / 真实冲突 / 跨文件共享接口回归）：非 strict 远端强制新基线重验并零人工收敛 DONE', async () => {
    const repo = await createRealRepoFixture('p504')
    createdDirs.push(repo.baseDir)

    // 在基线植入同文件多区块文件、跨文件共享契约脚本，并配置真实本地 verification_contract
    await mkdir(join(repo.root, 'src', 'shared'), { recursive: true })
    await mkdir(join(repo.root, 'src', 'contracts'), { recursive: true })
    await mkdir(join(repo.root, 'src', 'consumers'), { recursive: true })
    await mkdir(join(repo.root, 'scripts'), { recursive: true })

    const filler = Array.from({ length: 12 }, (_, idx) => `// filler line ${idx}`).join('\n')
    await writeFile(
      join(repo.root, 'src', 'shared', 'sections.ts'),
      [
        'export const SECTION_1 = "init"',
        filler,
        'export const SECTION_2 = "init"',
        filler,
        'export const SECTION_3 = "init"',
        filler,
        'export const SECTION_4 = "init"',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(repo.root, 'src', 'contracts', 'rpc.mjs'),
      'export const RPC_SCHEMA_VERSION = 1\n',
      'utf8',
    )
    await writeFile(
      join(repo.root, 'scripts', 'verify-contracts.mjs'),
      [
        'import { existsSync, readFileSync } from "node:fs"',
        'import { join } from "node:path"',
        'const root = process.cwd()',
        'const rpcText = readFileSync(join(root, "src/contracts/rpc.mjs"), "utf8")',
        'const rpcMatch = /RPC_SCHEMA_VERSION\\s*=\\s*(\\d+)/.exec(rpcText)',
        'const rpcVersion = rpcMatch ? Number(rpcMatch[1]) : 0',
        'for (const rel of ["src/consumers/client-a.mjs", "src/consumers/client-b.mjs"]) {',
        '  const full = join(root, rel)',
        '  if (!existsSync(full)) continue',
        '  const text = readFileSync(full, "utf8")',
        '  const m = /CONSUMER_SCHEMA_VERSION\\s*=\\s*(\\d+)/.exec(text)',
        '  const v = m ? Number(m[1]) : 0',
        '  if (v !== rpcVersion) {',
        '    console.error("Contract mismatch in " + rel + ": consumer=" + v + ", rpc=" + rpcVersion)',
        '    process.exit(1)',
        '  }',
        '}',
        'console.log("Contract check passed at RPC v" + rpcVersion)',
        '',
      ].join('\n'),
      'utf8',
    )
    await git(repo.root, 'add', '-A')
    await git(repo.root, 'commit', '-m', 'chore: seed #504 three-cohort fixture')
    await git(repo.root, 'push', 'origin', 'main')

    await asOwner((c) =>
      c.query(`UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1`, [
        repo.repoId,
        JSON.stringify({
          version: '1',
          checks: [
            {
              id: 'verify-contracts',
              kind: 'local',
              argv: ['node', 'scripts/verify-contracts.mjs'],
            },
          ],
        }),
      ]),
    )

    // 验证同仓重叠 scope 决策隔离：high_autonomy 允许就地扩圈，conservative 仍保留并行冲突拦停
    const gh = new RealBareGitGitHubGateway()
    gh.registerRepo(repo)
    gh.strictBranchProtection = false

    const pushGateway = new GitCliPushGateway()
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })
    const routePkgPath = join(repo.baseDir, 'route-v2-504.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')

    interface CohortSpec {
      readonly key: string
      readonly title: string
      readonly cohort: 'same_file_non_conflict' | 'true_conflict' | 'shared_interface_contract'
      readonly sectionNum?: number
      readonly pluginName?: string
      readonly role?: 'provider' | 'consumer_a' | 'consumer_b'
    }

    const specs: readonly CohortSpec[] = [
      {
        key: 'C01',
        title: 'feat(sec-1): 更新区块 1 [C01]',
        cohort: 'same_file_non_conflict',
        sectionNum: 1,
      },
      {
        key: 'C02',
        title: 'feat(sec-2): 更新区块 2 [C02]',
        cohort: 'same_file_non_conflict',
        sectionNum: 2,
      },
      {
        key: 'C03',
        title: 'feat(sec-3): 更新区块 3 [C03]',
        cohort: 'same_file_non_conflict',
        sectionNum: 3,
      },
      {
        key: 'C04',
        title: 'feat(sec-4): 更新区块 4 [C04]',
        cohort: 'same_file_non_conflict',
        sectionNum: 4,
      },
      {
        key: 'C05',
        title: 'feat(reg-5): 注册插件 c05 [C05]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c05"',
      },
      {
        key: 'C06',
        title: 'feat(reg-6): 注册插件 c06 [C06]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c06"',
      },
      {
        key: 'C07',
        title: 'feat(reg-7): 注册插件 c07 [C07]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c07"',
      },
      {
        key: 'C08',
        title: 'feat(rpc): 升级 RPC 契约至 v2 [C08]',
        cohort: 'shared_interface_contract',
        role: 'provider',
      },
      {
        key: 'C09',
        title: 'feat(client-a): 接入 RPC 消费端 A [C09]',
        cohort: 'shared_interface_contract',
        role: 'consumer_a',
      },
      {
        key: 'C10',
        title: 'feat(client-b): 接入 RPC 消费端 B [C10]',
        cohort: 'shared_interface_contract',
        role: 'consumer_b',
      },
    ]

    const workflowIds = new Map<string, string>()
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      if (spec === undefined) continue
      const created = await createManagedWorkflow(
        repo.repoId,
        routePkgPath,
        `${spec.title}\n\n#504 并发交付验证`,
        {
          scopePaths: ['src'],
          worktreeRoot: repo.worktreeRoot,
          externalIssue: `acme/p504#${200 + i}`,
        },
      )
      expect(created.ok).toBe(true)
      if (!created.ok) return
      workflowIds.set(spec.key, created.value)
    }

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gh,
      plan: async () => {
        throw new Error('协议 2.0 不应触发 planner')
      },
      run: async () => {
        throw new Error('不应内联执行 stage')
      },
    }
    for (let i = 0; i < specs.length + 2; i++) {
      const wfTick = await tickManagedWorkflow(noopWfWorker, undefined, { inlineTicket: false })
      expect(wfTick.ok).toBe(true)
      if (wfTick.ok && wfTick.value === null) break
    }

    // 核验：在 10 个活跃兄弟共享 src 范围时，high_autonomy 就地扩圈不被静态重叠拦停，conservative 仍拦停
    const probePkgPath = join(repo.baseDir, 'route-probe.json')
    await writeFile(
      probePkgPath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      'utf8',
    )
    const probeWf = await createManagedWorkflow(
      repo.repoId,
      probePkgPath,
      '[Epic] 窄节点作用域扩圈校验',
      { scopePaths: ['src'], worktreeRoot: repo.worktreeRoot },
    )
    expect(probeWf.ok).toBe(true)
    if (!probeWf.ok) return
    const probePlanWfWorker: ManagedWorkflowWorker = {
      ...noopWfWorker,
      plan: async () => {
        const base = fixtureRoutePlan('XS', 1)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              ...base,
              tickets: base.tickets.map((t) => ({ ...t, scope_paths: ['src/shared'] })),
            } as never,
          },
        }
      },
    }
    const t1 = await tickManagedWorkflow(probePlanWfWorker, probeWf.value, { inlineTicket: false })
    const t2 = await tickManagedWorkflow(probePlanWfWorker, probeWf.value, { inlineTicket: false })
    const probeProj = await getManagedWorkflowProjection(probeWf.value)
    expect(probeProj.ok).toBe(true)
    const probeTaskId = probeProj.ok ? probeProj.value.nodes[0]?.ticket_task_id : null
    if (!probeTaskId) {
      throw new Error(`probeTaskId missing: ${JSON.stringify({ t1, t2, probeProj })}`)
    }
    if (!probeTaskId) return

    const probeTaskRow = await getManagedTicketTask(probeTaskId)
    if (probeTaskRow === null) throw new Error('missing probe task')
    const highAutoDecision = await asRole('keel_control', (c) =>
      prepareScopeExpansionDecisionInTx(c, probeTaskRow, {
        question: '需要写入 src/extra/util.ts',
        options: ['允许写入 src/extra/util.ts', '取消任务'],
        affectedResources: ['src/extra/util.ts'],
      }),
    )
    expect(highAutoDecision.expandable).toBe(true)

    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='conservative' WHERE id=$1`, [repo.repoId]),
    )
    const conservativeDecision = await asRole('keel_control', (c) =>
      prepareScopeExpansionDecisionInTx(c, probeTaskRow, {
        question: '需要写入 src/extra/util.ts',
        options: ['允许写入 src/extra/util.ts', '取消任务'],
        affectedResources: ['src/extra/util.ts'],
      }),
    )
    expect(conservativeDecision.expandable).toBe(false)
    expect(conservativeDecision.constraints).toContain('scope_expansion:parallel_write_conflict')
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [repo.repoId])
      await c.query(`UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1`, [probeTaskId])
      await c.query(`UPDATE managed_workflow_node SET status='CANCELLED' WHERE workflow_id=$1`, [
        probeWf.value,
      ])
      await c.query(`UPDATE managed_workflow SET status='CANCELLED' WHERE id=$1`, [probeWf.value])
      // 提高 C08（RPC 契约提供方）调度优先级，确保在慢速 CI 运行机上也在 C09/C10 之前先行合入 main
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff = COALESCE(handoff, '{}'::jsonb) || '{"supervision":{"scheduling_priority":10}}'::jsonb
         WHERE ticket_title LIKE '%[C08]%'`,
      )
    })

    let stopLoops = false

    const executeRuns = new Map<string, number>()
    const consumerSyncBaseSnapshot = new Map<string, string>()

    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      run: async (input) => {
        if (input.stage === 'land') {
          throw new Error('协议 2.0 确定性 land 不应触发 LLM')
        }
        if (input.stage === 'review') {
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'review ok',
                review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed obligation ${o.obligation_id}`,
                      })),
                    }),
              } as never,
            },
          }
        }
        const title = input.package.ticket.title
        const spec = specs.find((s) => title.includes(s.title))
        if (spec === undefined) throw new Error(`unknown spec: ${title}`)
        const runNum = (executeRuns.get(spec.key) ?? 0) + 1
        executeRuns.set(spec.key, runNum)

        if (spec.cohort === 'same_file_non_conflict') {
          if (runNum === 1) await new Promise((r) => setTimeout(r, 80))
          const target = join(input.workspace_path, 'src', 'shared', 'sections.ts')
          const syncBaseSha = await git(
            input.workspace_path,
            'rev-parse',
            '--verify',
            'refs/keel/sync-base^{commit}',
          ).catch(() => '')
          if (syncBaseSha !== '') {
            await run('git', ['-C', input.workspace_path, 'merge', '--no-edit', syncBaseSha]).catch(
              () => undefined,
            )
          }
          const content = await readFile(target, 'utf8')
          const updated = content.replace(
            `export const SECTION_${spec.sectionNum} = "init"`,
            `export const SECTION_${spec.sectionNum} = "done-${spec.key}"`,
          )
          await writeFile(target, updated, 'utf8')
          await git(input.workspace_path, 'add', 'src/shared/sections.ts')
          await git(input.workspace_path, 'commit', '-m', `feat: update section ${spec.sectionNum}`)
        } else if (spec.cohort === 'true_conflict') {
          if (runNum === 1) await new Promise((r) => setTimeout(r, 80))
          const target = join(input.workspace_path, 'src', 'hotspot', 'registry.ts')
          const syncBaseSha = await git(
            input.workspace_path,
            'rev-parse',
            '--verify',
            'refs/keel/sync-base^{commit}',
          ).catch(() => '')
          const baseContent =
            syncBaseSha !== ''
              ? await git(
                  input.workspace_path,
                  'show',
                  `${syncBaseSha}:src/hotspot/registry.ts`,
                ).catch(() => '')
              : await readFile(target, 'utf8')
          if (syncBaseSha !== '') {
            await run('git', [
              '-C',
              input.workspace_path,
              'merge',
              '--no-commit',
              '--no-ff',
              syncBaseSha,
            ]).catch(() => undefined)
          }
          const entries = ['"core"']
          for (const tag of ['"plugin-c05"', '"plugin-c06"', '"plugin-c07"']) {
            if (baseContent.includes(tag) || spec.pluginName === tag) {
              entries.push(tag)
            }
          }
          await writeFile(target, `export const REGISTERED = [${entries.join(', ')}]\n`, 'utf8')
          await git(input.workspace_path, 'add', 'src/hotspot/registry.ts')
          await git(input.workspace_path, 'commit', '-m', `feat: register ${spec.key}`)
        } else if (spec.role === 'provider') {
          await writeFile(
            join(input.workspace_path, 'src', 'contracts', 'rpc.mjs'),
            'export const RPC_SCHEMA_VERSION = 2\n',
            'utf8',
          )
          await git(input.workspace_path, 'add', 'src/contracts/rpc.mjs')
          if ((await git(input.workspace_path, 'status', '--porcelain')) !== '') {
            await git(input.workspace_path, 'commit', '-m', 'feat: bump RPC_SCHEMA_VERSION to 2')
          }
        } else {
          // 消费端在首个 run 等待 C08 合并上主干，再以旧工作树里的 base_0 rpc=1 生成客户端；
          // 从非 strict 远端看没有文本冲突，必须由 merge_sync 集成新基线并在新 verify 暴露组合回归后自动返工升级至 v2
          if (runNum === 1) {
            while (!gh.mergedTitles.some((t) => t.includes('[C08]')) && !stopLoops) {
              await new Promise((r) => setTimeout(r, 30))
            }
          }
          const rpcText = await readFile(
            join(input.workspace_path, 'src', 'contracts', 'rpc.mjs'),
            'utf8',
          )
          const match = /RPC_SCHEMA_VERSION\s*=\s*(\d+)/.exec(rpcText)
          const rpcVer = match ? Number(match[1]) : 1
          consumerSyncBaseSnapshot.set(`${spec.key}:run${runNum}`, String(rpcVer))
          const rel =
            spec.role === 'consumer_a' ? 'src/consumers/client-a.mjs' : 'src/consumers/client-b.mjs'
          await mkdir(dirname(join(input.workspace_path, rel)), { recursive: true })
          await writeFile(
            join(input.workspace_path, rel),
            `export const CONSUMER_SCHEMA_VERSION = ${rpcVer}\n`,
            'utf8',
          )
          await git(input.workspace_path, 'add', rel)
          await git(input.workspace_path, 'commit', '-m', `feat: consumer ${spec.key} v${rpcVer}`)
        }

        const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `done ${spec.key}`,
              commit,
              worktree_head: commit,
            } as never,
          },
        }
      },
    }

    let loopError: unknown = null
    const queueBusyObserved = { queueBusy: 0, syncPipelineBusy: 0 }
    const isAllDone = async (): Promise<boolean> => {
      for (const wfId of workflowIds.values()) {
        const proj = await getManagedWorkflowProjection(wfId)
        if (!proj.ok || proj.value.workflow.status !== 'DONE') return false
      }
      return true
    }

    const workerLoops = Array.from({ length: 10 }, async () => {
      while (!stopLoops) {
        const res = await tickManagedTicket(ticketWorker).catch(() => null)
        if (res === null || (res.ok && res.value === null)) {
          await new Promise((r) => setTimeout(r, 20))
        }
      }
    })

    const outboxLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          const evalRes = await evaluateAndQueueMergeForReadyTicket({
            pullRequestStates: gh,
            now: () => new Date().toISOString(),
          })
          if (evalRes.ok) {
            for (const d of evalRes.value) {
              if (d.reasons?.includes('MERGE_QUEUE_BUSY')) queueBusyObserved.queueBusy += 1
              if (d.reasons?.includes('MERGE_SYNC_PIPELINE_BUSY')) {
                queueBusyObserved.syncPipelineBusy += 1
              }
              if (d.outcome !== 'SKIPPED') worked = true
            }
          }
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const act = await runActionGatewayOnce({
              push: pushGateway,
              pullRequests: gh,
              pullRequestMerge: gh,
              pullRequestStates: gh,
              now: () => new Date().toISOString(),
            })
            if (!act.ok || act.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const checksLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const chk = await observeThenEvaluateDelivery(
              {
                checks: gh,

                pollIntervalMs: 20,
                untriggeredTimeoutMs: 5 * 60_000,
                now: () => new Date().toISOString(),
              },
              { pullRequestStates: gh },
            )
            if (!chk.ok || chk.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const workflowLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const wf = await tickManagedWorkflow(noopWfWorker, undefined, { inlineTicket: false })
            if (!wf.ok || wf.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 20))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const deadline = Date.now() + 240_000
    while (Date.now() < deadline && !stopLoops) {
      if (await isAllDone()) break
      await new Promise((r) => setTimeout(r, 50))
    }
    stopLoops = true
    await Promise.all([...workerLoops, outboxLoop, checksLoop, workflowLoop])
    if (loopError !== null) throw loopError

    if (!(await isAllDone())) {
      const diag = await asRole('keel_control', async (c) => {
        const tasks = await c.query(
          'SELECT ticket_title, status, current_stage, attempts, max_attempts, rework_count, last_error FROM managed_ticket_task ORDER BY ticket_title',
        )
        return { tasks: tasks.rows }
      })
      throw new Error(`#504 delivery did not finish within 240s: ${JSON.stringify(diag, null, 2)}`)
    }

    // 1. 全 10 单 0 人工干预收敛 DONE
    const humanDecisions = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_decision_resolution
         WHERE disposition IN ('human_confirmed', 'owner_required')`,
      ),
    )
    expect(Number(humanDecisions.rows[0]?.count ?? 0)).toBe(0)

    // 2. 核验跨文件共享接口回归组合：C09 与 C10 首次写出 v1，合入 C08 基线并重验暴露不兼容后自动返工升级至 v2
    expect(consumerSyncBaseSnapshot.get('C09:run1')).toBe('1')
    expect(consumerSyncBaseSnapshot.get('C10:run1')).toBe('1')
    expect(executeRuns.get('C09')).toBeGreaterThanOrEqual(2)
    expect(executeRuns.get('C10')).toBeGreaterThanOrEqual(2)
    expect(consumerSyncBaseSnapshot.get(`C09:run${executeRuns.get('C09')}`)).toBe('2')
    expect(consumerSyncBaseSnapshot.get(`C10:run${executeRuns.get('C10')}`)).toBe('2')

    // 3. 拉取远端真实 main 并验证全部三组产物 + 运行实机契约检查通过 + 无重复/陈旧基线合并
    await git(repo.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    await git(repo.mergeScratch, 'checkout', '-B', 'verify-final', 'origin/main')
    const finalSections = await readFile(
      join(repo.mergeScratch, 'src', 'shared', 'sections.ts'),
      'utf8',
    )
    for (const key of ['C01', 'C02', 'C03', 'C04']) {
      expect(finalSections).toContain(`"done-${key}"`)
    }
    const finalRegistry = await readFile(
      join(repo.mergeScratch, 'src', 'hotspot', 'registry.ts'),
      'utf8',
    )
    expect(finalRegistry).toContain('"plugin-c05"')
    expect(finalRegistry).toContain('"plugin-c06"')
    expect(finalRegistry).toContain('"plugin-c07"')

    const contractResult = await run('node', ['scripts/verify-contracts.mjs'], {
      cwd: repo.mergeScratch,
      encoding: 'utf8',
    })
    expect(contractResult.stdout).toContain('Contract check passed at RPC v2')

    expect(gh.mergedTitles).toHaveLength(10)
    const syncedEvents = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_ticket_event
         WHERE type IN ('ManagedMergeBranchSynced','ManagedMergeBranchSyncConflict')`,
      ),
    )
    expect(Number(syncedEvents.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(5)
    expect(queueBusyObserved.queueBusy + queueBusyObserved.syncPipelineBusy).toBeGreaterThan(0)
  })
})
