import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { registerRepoMain } from '../cli/register-repo.js'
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
import { recordDelegationPolicy } from '../control/managed/decision-store.js'
import { asOwner } from '../fact/db.js'
import { computeIntegrationProof } from '../fact/git-merge-proof.js'
import type { DelegationPolicyVersion } from '../generated/managed.js'

export const run = promisify(execFile)
export const TEST_USAGE = {
  tokens_in: 120,
  tokens_out: 60,
  cost_usd: 0.005,
  cost_basis: 'billed' as const,
}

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

export interface RealRepoFixture {
  readonly baseDir: string
  readonly repoId: string
  readonly root: string
  readonly remote: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly mergeScratch: string
}

export function buildAutonomousMergePolicy(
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

export async function createRealRepoFixture(prefix: string): Promise<RealRepoFixture> {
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

  const origLog = console.log
  const origErr = console.error
  const origWarn = console.warn
  console.log = () => undefined
  console.error = () => undefined
  console.warn = () => undefined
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
    console.log = origLog
    console.error = origErr
    console.warn = origWarn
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

export interface SimulatedPrRecord {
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
export class RealBareGitGitHubGateway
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
