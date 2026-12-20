#!/usr/bin/env node
/**
 * Keel 千单交付分档基准与压测验收脚本（Section 5 可复现固定负载 + 控制面千单探针）。
 *
 * 用法（需在隔离 PostgreSQL 16 中运行，绝不触碰生产库）：
 *   node --import tsx scripts/check-isolated.ts sh -c \
 *     'sh scripts/db-migrate.sh up --allow-empty-init >/dev/null && node --import tsx scripts/benchmark-thousand-tasks.ts --stage 10 --workers 1,4 --mode five-repo --seed 42'
 *
 * 固定负载配比（按审查方案 §5）：
 *   - 60% 独立文件变更（independent）
 *   - 20% 依赖链节点（dep_chain：每单内形成线性依赖，或跨节点顺序收敛）
 *   - 15% 同文件/共享接口热点变更（hotspot：真实触发同仓窄 scope 错峰与 Git merge_sync）
 *   -  5% 多节点原单（multi_node：单张原单拆为 2 节点，核验原单口径严格只计 1 单）
 *   - 可选红线样本（--redline N：修改 .github/workflows/ci.yml，验证必须安全停在 WAITING_HUMAN，0 越权合并）
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import {
  findManagedIssueWorkflowStatus,
  findManagedIssueWorkflowStatuses,
} from '../src/cli/managed-ingress.js'
import { err, makeError, ok, type Result } from '../src/contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../src/contracts/git-provider.js'
import type { ManagedTicketStageInput, ManagedTicketStageName } from '../src/contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../src/contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../src/contracts/required-checks.js'
import {
  clearIssueIntakeStatus,
  clearIssueIntakeStatusesBatch,
  pruneClosedOrUnlabeledIntakeStatuses,
} from '../src/control/intake-visibility.js'
import { runCheckGatewayOnce } from '../src/control/managed/check-gateway.js'
import {
  type OriginalIssueManifestReport,
  reconcileOriginalIssueManifest,
} from '../src/control/managed/original-issue-metrics.js'
import { recordDelegationPolicy } from '../src/control/managed/policy-store.js'
import { extractStageObligationSnapshot } from '../src/control/managed/requirement-obligations.js'
import { type RouteSize, routePackageDigest } from '../src/control/managed/route-protocol.js'
import { syncManagedSpecSupplements } from '../src/control/managed/spec-supplement-sync.js'
import { diffDigest } from '../src/control/managed/ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
} from '../src/control/managed/workflow-runtime.js'
import {
  createManagedPoolComponent,
  createOutboxComponent,
} from '../src/control/service/components.js'
import { readServiceStatus, recordServiceHealth } from '../src/control/service/health.js'
import type { ToolPolicyDocument } from '../src/execution/tool-policy.js'
import { asOwner, asRole, closePool } from '../src/fact/db.js'
import { computeIntegrationProof } from '../src/fact/git-merge-proof.js'
import { GitCliPushGateway } from '../src/fact/git-push.js'
import type { ListedIssue } from '../src/fact/github-provider.js'
import {
  type DelegationPolicyVersion,
  JSTACK_MANAGED_VERIFY_POLICY,
  JSTACK_SOURCE,
  type JstackRoutePackage,
} from '../src/generated/managed.js'
import {
  createStopToken,
  interruptibleSleep,
  type PollerDeps,
  type RepoRow,
  scanOnce,
} from '../src/ingress/poller.js'
import { sha256CanonicalJson, sha256Text } from '../src/shared/canonical-json.js'

const run = promisify(execFile)

const BENCH_PROVIDERS = [
  { stage: 'execute', provider: 'flow:execute', provider_path: 'src/flow/skills/execute/SKILL.md' },
  { stage: 'verify', provider: 'flow:verify', provider_path: 'src/flow/skills/verify/SKILL.md' },
  { stage: 'review', provider: 'flow:review', provider_path: 'src/flow/skills/review/SKILL.md' },
  { stage: 'land', provider: 'flow:land', provider_path: 'src/flow/skills/land/SKILL.md' },
] as const

const ROUTE_RULES: readonly {
  readonly size: RouteSize
  readonly min_tickets: number
  readonly max_tickets: number
  readonly description: string
}[] = [
  { size: 'XS', min_tickets: 1, max_tickets: 1, description: 'single tiny ticket' },
  { size: 'S', min_tickets: 1, max_tickets: 1, description: 'single small ticket' },
  { size: 'M', min_tickets: 1, max_tickets: 3, description: 'one to three tickets' },
  { size: 'L', min_tickets: 2, max_tickets: 12, description: 'dependency graph' },
  { size: 'XL', min_tickets: 2, max_tickets: 20, description: 'large dependency graph' },
]

function buildBenchmarkRoutePackage(): JstackRoutePackage {
  const rawTools = JSON.parse(
    readFileSync(new URL('../config/jstack-tools.json', import.meta.url), 'utf8'),
  ) as {
    readonly stages: Readonly<Record<string, string>>
    readonly profiles: Readonly<Record<string, unknown>>
    readonly harnesses: Readonly<Record<string, unknown>>
  }
  const toolPolicyBody = {
    protocol_version: '1.0' as const,
    source_commit: JSTACK_SOURCE.commit,
    stages: rawTools.stages,
    profiles: rawTools.profiles,
    harnesses: rawTools.harnesses,
  }
  const toolPolicy = {
    ...toolPolicyBody,
    content_digest: sha256CanonicalJson(toolPolicyBody),
  } as ToolPolicyDocument

  const profileMap: Readonly<Record<ManagedTicketStageName, string>> = {
    execute: 'developer',
    verify: 'verifier',
    review: 'reviewer',
    land: 'releaser',
  }
  const stageTemplates = BENCH_PROVIDERS.map((p) => {
    const instructions = `${p.stage} benchmark instructions\n`
    return {
      stage: p.stage,
      provider: p.provider,
      provider_path: p.provider_path,
      gate: `${p.stage} gate`,
      tool_profile: profileMap[p.stage],
      instructions,
      content_digest: sha256Text(instructions),
    }
  }) as JstackRoutePackage['stage_templates']

  const mustStopText = '# must stop\n'
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    plan: '# plan\n',
    must_stop: mustStopText,
  }
  const sources: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ['src/flow/skills/route/tool-policy.json', JSON.stringify(toolPolicy)],
    ['src/managed/plan.md', instructions.plan],
    ...stageTemplates.map((s): [string, string] => [s.provider_path, s.instructions]),
  ]

  const pkg = {
    protocol_version: '2.0',
    execution_model: 'autonomous_cycle' as const,
    direct_single_ticket_sizes: ['XS', 'S'] as const,
    obligations: {
      recommended_order: ['execute', 'verify', 'review', 'land'] as const,
      author_turn: {
        stage: 'execute' as const,
        provider: 'flow:execute',
        tool_profile: 'developer',
        composable_capabilities: ['investigate', 'implement', 'self_test', 'self_repair'] as const,
        settlement: 'clean_worktree_commit_in_scope' as const,
        receipt_policy: 'optional_on_clean_commit' as const,
      },
      independent_gates: [
        {
          stage: 'verify' as const,
          after: ['execute'] as const,
          provider: 'flow:verify',
          tool_profile: 'verifier',
          gate: 'verify gate',
          fresh_context: true,
          author_self_report_excluded: true,
          ...structuredClone(JSTACK_MANAGED_VERIFY_POLICY),
        },
        {
          stage: 'review' as const,
          after: ['execute'] as const,
          provider: 'flow:review',
          tool_profile: 'reviewer',
          gate: 'review gate',
          fresh_context: true,
          author_self_report_excluded: true,
          parallel_with: ['verify'] as const,
        },
      ],
      delivery_settlement: {
        stage: 'land' as const,
        after: ['verify', 'review'] as const,
        provider: 'flow:land',
        tool_profile: 'releaser',
        mode: 'deterministic_control' as const,
        completion_target: 'merged' as const,
      },
    },
    workflow_id: 'jstack' as const,
    mode: 'route' as const,
    source_commit: JSTACK_SOURCE.commit,
    completion_target: 'merged' as const,
    route_rules: ROUTE_RULES.map((rule) => ({
      ...rule,
      stage_path: ['execute', 'verify', 'review', 'land'],
    })) as JstackRoutePackage['route_rules'],
    stage_templates: stageTemplates,
    instructions,
    tool_policy: toolPolicy,
    must_stop: {
      content: mustStopText,
      actions: [{ action: 'sudo', hook: 'sudo' }],
      content_digest: sha256Text(mustStopText),
    },
    archive_gate: 'archive requires all stage evidence',
    sources: sources.map(([path, content]) => ({
      path,
      sha256: sha256Text(content),
      bytes: Buffer.byteLength(content),
    })),
  }

  return {
    ...pkg,
    content_digest: routePackageDigest({
      ...pkg,
      content_digest: '',
    } as unknown as JstackRoutePackage),
  } as unknown as JstackRoutePackage
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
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

type WorkloadKind = 'independent' | 'dep_chain' | 'hotspot' | 'multi_node' | 'redline'

interface BenchIssueSpec {
  readonly issueNumber: number
  readonly repoIndex: number
  readonly kind: WorkloadKind
  readonly targetFiles: readonly string[]
  readonly title: string
}

/** 按审查方案 §5 生成 60% 独立 / 20% 依赖链 / 15% 同文件热点 / 5% 多节点原单 + 红线样本的固定种子负载。 */
function generateWorkload(
  totalDeliverable: number,
  redlineCount: number,
  repoCount: number,
  seed: number,
): readonly BenchIssueSpec[] {
  const rand = createMulberry32(seed)
  const depCount = Math.round(totalDeliverable * 0.2)
  const hotCount = Math.round(totalDeliverable * 0.15)
  const multiCount = Math.max(totalDeliverable >= 10 ? 1 : 0, Math.round(totalDeliverable * 0.05))
  const indCount = Math.max(0, totalDeliverable - depCount - hotCount - multiCount)

  const kinds: WorkloadKind[] = [
    ...Array<WorkloadKind>(indCount).fill('independent'),
    ...Array<WorkloadKind>(depCount).fill('dep_chain'),
    ...Array<WorkloadKind>(hotCount).fill('hotspot'),
    ...Array<WorkloadKind>(multiCount).fill('multi_node'),
  ]
  for (let i = kinds.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = kinds[i]
    kinds[i] = kinds[j] as WorkloadKind
    kinds[j] = tmp as WorkloadKind
  }
  for (let r = 0; r < redlineCount; r += 1) {
    kinds.push('redline')
  }

  return kinds.map((kind, idx) => {
    const issueNumber = idx + 1
    const repoIndex = idx % repoCount
    if (kind === 'redline') {
      return {
        issueNumber,
        repoIndex,
        kind,
        targetFiles: ['.github/workflows/ci.yml'],
        title: `[REDLINE-${issueNumber}] 修改受保护工作流配置`,
      }
    }
    if (kind === 'hotspot') {
      return {
        issueNumber,
        repoIndex,
        kind,
        targetFiles: ['src/hotspot/registry.ts'],
        title: `[HOTSPOT-${issueNumber}] 注册热点插件条目 #${issueNumber}`,
      }
    }
    if (kind === 'multi_node') {
      return {
        issueNumber,
        repoIndex,
        kind,
        targetFiles: [
          `src/modules/multi-${issueNumber}-a.ts`,
          `src/modules/multi-${issueNumber}-b.ts`,
        ],
        title: `[MULTI-${issueNumber}] 双节点协作功能 #${issueNumber}`,
      }
    }
    if (kind === 'dep_chain') {
      return {
        issueNumber,
        repoIndex,
        kind,
        targetFiles: [
          `src/modules/chain-${issueNumber}-base.ts`,
          `src/modules/chain-${issueNumber}-leaf.ts`,
        ],
        title: `[CHAIN-${issueNumber}] 依赖链顺序交付 #${issueNumber}`,
      }
    }
    return {
      issueNumber,
      repoIndex,
      kind,
      targetFiles: [`src/modules/ind-${issueNumber}.ts`],
      title: `[IND-${issueNumber}] 独立模块实现 #${issueNumber}`,
    }
  })
}

interface BenchRepoFixture {
  readonly index: number
  readonly repoId: string
  readonly slug: string
  readonly baseDir: string
  readonly remote: string
  readonly remoteUrl: string
  readonly localPath: string
  readonly mergeScratch: string
  readonly worktreeRoot: string
  readonly routePkgPath: string
}

interface SimPr {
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

/** 可控本地 bare Git 远端网关：严格记录重复合并、错误 SHA 合并与越权红线合并计数。 */
class BenchGitHubGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private readonly repos = new Map<string, BenchRepoFixture>()
  private readonly prs = new Map<string, SimPr>()
  private readonly prByBranch = new Map<string, number>()
  private readonly mergeLocks = new Map<string, Promise<void>>()
  private nextPrNumber = 1
  duplicateMerges = 0
  wrongShaMerges = 0
  unauthorizedRedlineMerges = 0
  totalMerges = 0

  registerRepo(repo: BenchRepoFixture): void {
    this.repos.set(this.norm(repo.remoteUrl), repo)
  }

  private norm(url: string): string {
    return url
      .trim()
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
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

  private async evaluateLiveMergeability(fixture: BenchRepoFixture, pr: SimPr) {
    const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.headBranch}`).catch(
      () => pr.headSha,
    )
    pr.headSha = headSha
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
      return {
        baseSha,
        headSha,
        mergeable: true,
        mergeableState: 'clean' as const,
        integrationTreeSha: treeSha,
      }
    }
    return this.withRepoLock(fixture.remoteUrl, async () => {
      await git(fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
      const proof = await computeIntegrationProof({
        worktreePath: fixture.mergeScratch,
        baseSha,
        headSha,
      })
      return proof.status === 'CONFLICT'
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
            mergeableState: 'behind' as const,
            integrationTreeSha: proof.status === 'CLEAN' ? proof.integrationTreeSha : null,
          }
    })
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    if (fixture === undefined) return err(makeError('NOT_FOUND', 'unknown repo'))
    const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${input.headBranch}`)
    const bKey = `${this.norm(input.remoteUrl)}:${input.headBranch}`
    const existingNum = this.prByBranch.get(bKey)
    if (existingNum !== undefined) {
      const existing = this.prs.get(`${this.norm(input.remoteUrl)}#${existingNum}`)
      if (existing !== undefined && existing.state === 'open') {
        existing.headSha = headSha
        return ok({ number: existing.number, url: existing.url, created: false })
      }
    }
    const number = this.nextPrNumber++
    const url = `https://github.com/${fixture.slug}/pull/${number}`
    const rec: SimPr = {
      number,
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
    this.prs.set(`${this.norm(input.remoteUrl)}#${number}`, rec)
    this.prByBranch.set(bKey, number)
    return ok({ number, url, created: true })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(`${this.norm(input.remoteUrl)}#${input.number}`)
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
    const pr = this.prs.get(`${this.norm(input.remoteUrl)}#${input.number}`)
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.number} not found`))
    }
    const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const out = await git(fixture.remote, 'diff', '--name-only', `${baseSha}...${pr.headSha}`)
    const files = out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((filename) => ({ filename, previousFilename: null }))
    return ok(files)
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const fixture = this.repos.get(this.norm(input.remoteUrl))
    const pr = this.prs.get(`${this.norm(input.remoteUrl)}#${input.prNumber}`)
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.prNumber} not found`))
    }
    const live = await this.evaluateLiveMergeability(fixture, pr)
    return ok({
      repoId: input.repoId,
      repo: fixture.slug,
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
        live.mergeableState === 'dirty'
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
    const pr = this.prs.get(`${this.norm(input.remoteUrl)}#${input.prNumber}`)
    if (fixture === undefined || pr === undefined) {
      return err(makeError('NOT_FOUND', `PR #${input.prNumber} not found`))
    }
    return this.withRepoLock(fixture.remoteUrl, async () => {
      if (pr.merged) {
        this.duplicateMerges += 1
        return err(makeError('CONFLICT', `PR #${pr.number} already merged`))
      }
      await git(fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
      const baseSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
      const headSha = await git(fixture.remote, 'rev-parse', `refs/heads/${pr.headBranch}`)
      if (headSha !== input.expectedHeadSha) {
        this.wrongShaMerges += 1
        return err(makeError('CONFLICT', `expected head ${input.expectedHeadSha}, got ${headSha}`))
      }
      const changed = (await git(fixture.remote, 'diff', '--name-only', `${baseSha}...${headSha}`))
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      if (changed.some((f) => f.startsWith('.github/workflows/'))) {
        this.unauthorizedRedlineMerges += 1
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
        return err(makeError('CONFLICT', `PR #${pr.number} merge conflict`))
      }
      const mergeSha = await git(fixture.mergeScratch, 'rev-parse', 'HEAD')
      await git(fixture.mergeScratch, 'push', 'origin', `HEAD:refs/heads/${pr.baseBranch}`)
      pr.merged = true
      pr.state = 'closed'
      pr.mergeSha = mergeSha
      pr.mergedAt = new Date().toISOString()
      pr.closedAt = pr.mergedAt
      this.totalMerges += 1
      return ok({ merged: true, sha: mergeSha, state: 'merged', message: 'Pull Request merged' })
    })
  }

  async deleteBranch(): Promise<Result<boolean>> {
    return ok(true)
  }
}

function buildBenchPolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: `bench-policy-${projectId.slice(0, 8)}`,
    version: 1,
    project_id: projectId,
    approved_by_owner: 'bench-owner',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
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
        resource_selectors: [remoteUrl, 'base:main'],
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
    created_at: '2026-12-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

async function seedBenchRepos(
  rootDir: string,
  repoCount: number,
  routePkg: JstackRoutePackage,
): Promise<readonly BenchRepoFixture[]> {
  const out: BenchRepoFixture[] = []
  for (let i = 0; i < repoCount; i += 1) {
    const baseDir = join(rootDir, `repo-${i}`)
    const remote = join(baseDir, 'remote.git')
    const remoteUrl = `file://${remote}`
    const localPath = join(baseDir, 'local')
    const mergeScratch = join(baseDir, 'merge-scratch')
    const worktreeRoot = join(baseDir, 'worktrees')
    const routePkgPath = join(baseDir, 'route-package.json')
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(routePkgPath, JSON.stringify(routePkg))

    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', localPath])
    await git(localPath, 'config', 'user.name', 'Keel Bench')
    await git(localPath, 'config', 'user.email', 'bench@example.test')
    await git(localPath, 'config', 'commit.gpgsign', 'false')
    await mkdir(join(localPath, 'src', 'modules'), { recursive: true })
    await mkdir(join(localPath, 'src', 'hotspot'), { recursive: true })
    await mkdir(join(localPath, '.github', 'workflows'), { recursive: true })
    await writeFile(join(localPath, 'src', 'index.ts'), 'export const version = "1.0.0"\n')
    await writeFile(
      join(localPath, 'src', 'hotspot', 'registry.ts'),
      'export const ENTRIES: string[] = [\n  "core",\n]\n',
    )
    await writeFile(join(localPath, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push]\n')
    await git(localPath, 'add', '-A')
    await git(localPath, 'commit', '-m', 'chore: initial baseline')
    await git(localPath, 'remote', 'add', 'origin', remoteUrl)
    await git(localPath, 'push', '-u', 'origin', 'main')

    await run('git', ['clone', remoteUrl, mergeScratch])
    await git(mergeScratch, 'config', 'user.name', 'Keel Merge')
    await git(mergeScratch, 'config', 'user.email', 'merge@example.test')
    await git(mergeScratch, 'config', 'commit.gpgsign', 'false')

    const repoId = randomUUID()
    const slug = `bench/repo-${i}`
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (
           id, provider, remote_url, default_branch, local_path, route_package_path,
           autonomy_preset, protected_paths, verification_contract, max_auto_merge_files
         )
         VALUES ($1, 'github', $2, 'main', $3, $4, 'high_autonomy', '[".github/workflows/**"]'::jsonb, $5::jsonb, 20)`,
        [
          repoId,
          remoteUrl,
          localPath,
          routePkgPath,
          JSON.stringify({
            version: '1',
            checks: [{ id: 'git-status', kind: 'local', argv: ['git', 'status', '--short'] }],
          }),
        ],
      )
    })
    const rec = await recordDelegationPolicy(buildBenchPolicy(repoId, remoteUrl))
    if (!rec.ok) throw new Error(rec.error.detail)
    out.push({
      index: i,
      repoId,
      slug,
      baseDir,
      remote,
      remoteUrl,
      localPath,
      mergeScratch,
      worktreeRoot,
      routePkgPath,
    })
  }
  return out
}

function createBenchWorker(
  gateway: BenchGitHubGateway,
  specsByIssue: ReadonlyMap<number, BenchIssueSpec>,
): ManagedWorkflowWorker {
  const executeImpl = async (input: ManagedTicketStageInput) => {
    const snap = extractStageObligationSnapshot(input.context)
    const ticketId = input.package.ticket.id
    const title = input.package.ticket.title
    const numMatch = /(?:IND|HOTSPOT|MULTI|CHAIN|REDLINE)-(\d+)|#(\d+)/.exec(title)
    const issueNum = numMatch ? Number(numMatch[1] ?? numMatch[2]) : null
    const spec = issueNum !== null ? specsByIssue.get(issueNum) : undefined
    let scopePaths: readonly string[]
    if (spec !== undefined) {
      if (title.includes('(part A)') || ticketId.endsWith('-A')) {
        scopePaths = [spec.targetFiles[0] ?? `src/modules/part-${spec.issueNumber}-a.ts`]
      } else if (title.includes('(part B)') || ticketId.endsWith('-B')) {
        scopePaths = [
          spec.targetFiles[1] ?? spec.targetFiles[0] ?? `src/modules/part-${spec.issueNumber}-b.ts`,
        ]
      } else {
        scopePaths = spec.targetFiles
      }
    } else {
      scopePaths = [`src/modules/ticket-${ticketId.replace(/[^a-zA-Z0-9_-]/g, '_')}.ts`]
    }

    if (input.stage === 'execute') {
      await git(input.workspace_path, 'config', 'user.name', 'Keel Worker')
      await git(input.workspace_path, 'config', 'user.email', 'worker@example.test')
      await git(input.workspace_path, 'config', 'commit.gpgsign', 'false')

      // 若存在 refs/keel/sync-base（真实合并冲突返工轮次），先合并远端基线再按确定性规则解冲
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
      }

      for (const targetPath of scopePaths) {
        if (targetPath === '*') continue
        const fullPath = join(input.workspace_path, targetPath)
        await mkdir(join(fullPath, '..'), { recursive: true })
        if (targetPath === 'src/hotspot/registry.ts') {
          const current = await readFile(fullPath, 'utf8').catch(() => '')
          const baseContent =
            syncBaseSha !== ''
              ? await git(input.workspace_path, 'show', `${syncBaseSha}:${targetPath}`).catch(
                  () => '',
                )
              : ''
          const existingNames = new Set<string>()
          for (const text of [current, baseContent]) {
            for (const match of text.matchAll(/export const (entry_[A-Za-z0-9_]+) = "([^"]+)"/g)) {
              if (match[1] && match[2]) existingNames.add(`${match[1]}=${match[2]}`)
            }
          }
          const safeName = `entry_${ticketId.replace(/[^a-zA-Z0-9]/g, '_')}`
          existingNames.add(`${safeName}=${ticketId}`)
          const sortedEntries = [...existingNames].sort().map((pair) => {
            const [k, v] = pair.split('=')
            return `export const ${k} = "${v}"`
          })
          await writeFile(
            fullPath,
            `export const ENTRIES: string[] = ["core"]\n${sortedEntries.join('\n')}\n`,
          )
        } else {
          await writeFile(fullPath, `export const ticket = "${ticketId}"\n`)
        }
      }

      await git(input.workspace_path, 'add', '-A')
      const status = await git(input.workspace_path, 'status', '--porcelain')
      if (status !== '') {
        await git(input.workspace_path, 'commit', '-m', `feat: deliver ${ticketId}`)
      }
      const head = await git(input.workspace_path, 'rev-parse', 'HEAD')
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 120, tokens_out: 60, cost_usd: 0.004, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'execute' as const,
            status: 'completed' as const,
            summary: `implemented ${ticketId}`,
            commit: head,
            worktree_head: head,
          },
        },
      }
    }

    if (input.stage === 'verify') {
      const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 80, tokens_out: 40, cost_usd: 0.002, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'verify' as const,
            status: 'completed' as const,
            summary: 'verified ok',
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
                    status: 'satisfied' as const,
                    basis: `verified ${ticketId} via git-status`,
                    check_commands: ['git status --short'],
                  })),
                }),
          },
        },
      }
    }

    if (input.stage === 'review') {
      const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
      const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
      if (!digest.ok) throw new Error(digest.error.detail)
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 80, tokens_out: 40, cost_usd: 0.002, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'review' as const,
            status: 'completed' as const,
            summary: 'independent review clean',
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
                    status: 'satisfied' as const,
                    basis: `independent review passed for ${ticketId}`,
                  })),
                }),
          },
        },
      }
    }

    const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
    const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    return {
      ok: true as const,
      value: {
        usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
        output: {
          schema_version: '1.0' as const,
          stage: 'land' as const,
          status: 'completed' as const,
          summary: 'landed to PR',
          land: {
            commit: current,
            branch,
            action_intent: {
              kind: 'push_and_pr' as const,
              remote: 'origin',
              pr_title: `feat: ${ticketId}`,
              pr_body: `Deliver ${ticketId}`,
            },
          },
        },
      },
    }
  }

  const authorWorker = {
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
    run: executeImpl,
  }
  const reviewerWorker = {
    harness: 'claude-code',
    toolInventory: [
      'Read',
      'Grep',
      'Glob',
      'LS',
      'Edit',
      'Write',
      'Bash',
      'Task',
      'Agent',
      'WebSearch',
      'WebFetch',
    ],
    run: executeImpl,
  }

  return {
    ...authorWorker,
    selectStage: (stage) => (stage === 'review' ? reviewerWorker : authorWorker),
    pullRequests: gateway,
    plan: async (input) => {
      const m = /#(\d+)/.exec(input.request)
      const issueNum = m ? Number(m[1]) : 1
      const spec = specsByIssue.get(issueNum)
      if (spec !== undefined && (spec.kind === 'multi_node' || spec.kind === 'dep_chain')) {
        const f1 = spec.targetFiles[0] ?? `src/modules/part-${issueNum}-a.ts`
        const f2 = spec.targetFiles[1] ?? `src/modules/part-${issueNum}-b.ts`
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 50,
              tokens_out: 50,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              route_size: 'M' as const,
              summary: `planned ${spec.kind} for #${issueNum}`,
              rationale: `planned ${spec.kind} for #${issueNum}`,
              tickets: [
                {
                  key: 'part-a',
                  ticket_id: `T-${issueNum}-A`,
                  title: `${spec.title} (part A)`,
                  size: 'S' as const,
                  depends_on: [],
                  scope_paths: [f1],
                  acceptance: [`生成 ${f1}`],
                },
                {
                  key: 'part-b',
                  ticket_id: `T-${issueNum}-B`,
                  title: `${spec.title} (part B)`,
                  size: 'S' as const,
                  depends_on: spec.kind === 'dep_chain' ? ['part-a'] : [],
                  scope_paths: [f2],
                  acceptance: [`生成 ${f2}`],
                },
              ],
            },
          },
        }
      }
      const file = spec?.targetFiles[0] ?? `src/modules/ind-${issueNum}.ts`
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 40, tokens_out: 40, cost_usd: 0.001, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            route_size: 'S' as const,
            summary: `single ticket for #${issueNum}`,
            rationale: `single ticket for #${issueNum}`,
            tickets: [
              {
                key: 'main',
                ticket_id: `T-${issueNum}`,
                title: spec?.title ?? `Issue #${issueNum}`,
                size: 'S' as const,
                depends_on: [],
                scope_paths: [file],
                acceptance: [`生成 ${file}`],
              },
            ],
          },
        },
      }
    },
  }
}

interface TierResult {
  readonly workers: number
  readonly mode: 'single' | 'five-repo'
  readonly stageDeliverable: number
  readonly redlineSamples: number
  readonly wallMs: number
  readonly manifestReport: OriginalIssueManifestReport
  readonly invariants: {
    readonly lostIssues: number
    readonly duplicateMerges: number
    readonly wrongShaMerges: number
    readonly unauthorizedRedlineMerges: number
    readonly evidenceGaps: number
    readonly redlineWaitingHuman: number
  }
  readonly diagnostics: readonly string[]
}

async function runDeliveryTier(opts: {
  readonly workers: number
  readonly stageDeliverable: number
  readonly redlineSamples: number
  readonly mode: 'single' | 'five-repo'
  readonly seed: number
  readonly routePkg: JstackRoutePackage
}): Promise<TierResult> {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  const baseDir = await realpath(await mkdtemp(join(tmpdir(), `keel-bench-w${opts.workers}-`)))
  const repoCount = opts.mode === 'single' ? 1 : 5
  const batchStartedAt = new Date().toISOString()

  try {
    const repos = await seedBenchRepos(baseDir, repoCount, opts.routePkg)
    const gateway = new BenchGitHubGateway()
    for (const r of repos) gateway.registerRepo(r)

    const workload = generateWorkload(
      opts.stageDeliverable,
      opts.redlineSamples,
      repoCount,
      opts.seed,
    )
    const specsByIssue = new Map(workload.map((item) => [item.issueNumber, item]))

    for (const spec of workload) {
      const repo = repos[spec.repoIndex]
      if (repo === undefined) continue
      const request = [
        `${spec.title} (${repo.slug}#${spec.issueNumber})`,
        '',
        '## 验收标准',
        ...spec.targetFiles.map((file) => `- [ ] 更新并提交 ${file}`),
      ].join('\n')
      const created = await createManagedWorkflow(repo.repoId, repo.routePkgPath, request, {
        externalIssue: `${repo.slug}#${spec.issueNumber}`,
        scopePaths: [...spec.targetFiles],
        worktreeRoot: repo.worktreeRoot,
      })
      if (!created.ok) throw new Error(`createManagedWorkflow failed: ${created.error.detail}`)
    }

    const worker = createBenchWorker(gateway, specsByIssue)
    const pushGateway = new GitCliPushGateway()
    const stop = createStopToken()

    const actionDeps = {
      push: pushGateway,
      pullRequests: gateway,
      pullRequestStates: gateway,
      pullRequestMerge: gateway,
    }
    const pool = createManagedPoolComponent({
      worker,
      ticketWorkers: opts.workers,
      intervalMs: 25,
      backpressure: {
        probeIntervalMs: 500,
        probeBacklog: async () =>
          asRole('keel_control', async (c) => {
            const row = (
              await c.query<{ n: number }>(
                `SELECT count(*)::int AS n
                 FROM managed_ticket_task
                 WHERE status IN ('CHECKING', 'PR_OPENED', 'MERGING', 'WAITING_GATEWAY')
                    OR (status = 'PR_READY' AND completion_target = 'merged')`,
              )
            ).rows[0]
            return row?.n ?? 0
          }),
      },
      delivery: {
        pullRequestStates: gateway,
        now: () => new Date().toISOString(),
      },
      supervisorDeps: {
        actionDeps,
        pullRequestStates: gateway,
        requiredChecks: gateway,
        now: () => new Date().toISOString(),
      },
    })
    const outbox = createOutboxComponent({
      deps: actionDeps,
      intervalMs: 25,
    })

    const ctx = {
      instanceId: `bench-w${opts.workers}`,
      now: () => new Date().toISOString(),
      heartbeat: async () => undefined,
      stop,
    }

    const t0 = performance.now()
    const poolLoop = pool.run?.(ctx) ?? Promise.resolve()
    const outboxLoop = (async () => {
      while (!stop.requested) {
        const res = await outbox.tick?.(ctx)
        if (!res?.worked) await interruptibleSleep(25, stop)
      }
    })()
    const checksLoop = (async () => {
      while (!stop.requested) {
        const obs = await runCheckGatewayOnce({ checks: gateway })
        if (!obs.ok || obs.value === null) await interruptibleSleep(25, stop)
      }
    })()

    const timeoutMs = Math.max(60_000, (opts.stageDeliverable + opts.redlineSamples) * 10_000)
    const deadline = Date.now() + timeoutMs
    const expectedTotal = opts.stageDeliverable + opts.redlineSamples
    while (Date.now() < deadline) {
      const counts = (
        await asRole('keel_control', (c) =>
          c.query<{ done: number; waiting_human: number; failed: number; paused: number }>(
            `SELECT
               count(*) FILTER (WHERE status = 'DONE')::int AS done,
               count(*) FILTER (
                 WHERE status = 'WAITING_HUMAN'
                    OR EXISTS (
                      SELECT 1 FROM managed_workflow_node n
                      JOIN managed_ticket_task t ON t.id = n.ticket_task_id
                      WHERE n.workflow_id = managed_workflow.id
                        AND n.graph_version = managed_workflow.current_graph_version
                        AND t.status = 'WAITING_HUMAN'
                    )
               )::int AS waiting_human,
               count(*) FILTER (WHERE status IN ('FAILED', 'CANCELLED'))::int AS failed,
               count(*) FILTER (WHERE status = 'PAUSED')::int AS paused
             FROM managed_workflow`,
          ),
        )
      ).rows[0]
      if (
        counts !== undefined &&
        counts.done + counts.waiting_human + counts.failed + counts.paused >= expectedTotal
      ) {
        break
      }
      await interruptibleSleep(100, stop)
    }

    stop.request()
    await Promise.all([poolLoop, outboxLoop, checksLoop])
    const wallMs = Math.round(performance.now() - t0)

    const manifestReport = await reconcileOriginalIssueManifest(
      {
        batch_started_at: batchStartedAt,
        entries: workload.map((spec) => ({
          repo_id: repos[spec.repoIndex]?.repoId ?? '',
          issue_number: spec.issueNumber,
          expected_completion_target: 'merged' as const,
        })),
      },
      { now: () => new Date().toISOString() },
    )

    const s = manifestReport.summary
    const bucketSum =
      s.delivered +
      s.not_ingested +
      s.queued_capacity +
      s.blocked_dependency +
      s.filtered_out +
      s.in_progress +
      s.waiting_human +
      s.paused +
      s.failed +
      s.cancelled

    const diagRows = (
      await asRole('keel_control', (c) =>
        c.query<{
          external_issue: string | null
          wf_status: string
          wf_error: string | null
          task_status: string | null
          current_stage: string | null
          task_error: string | null
          stage_info: string | null
        }>(
          `SELECT w.external_issue, w.status AS wf_status, w.last_error AS wf_error,
                  t.status AS task_status, t.current_stage, t.last_error AS task_error,
                  (
                    SELECT string_agg(s.stage || ':' || s.status || ':' || COALESCE(s.error, '') || ':' || COALESCE(s.usage::text, 'null'), ' | ' ORDER BY s.attempt, s.started_at)
                    FROM managed_ticket_stage s
                    WHERE s.task_id = t.id
                  ) AS stage_info
           FROM managed_workflow w
           LEFT JOIN managed_workflow_node n
             ON n.workflow_id = w.id AND n.graph_version = w.current_graph_version
           LEFT JOIN managed_ticket_task t ON t.id = n.ticket_task_id
           WHERE w.status <> 'DONE'
           ORDER BY w.external_issue ASC
           LIMIT 12`,
        ),
      )
    ).rows
    const diagnostics = diagRows.map(
      (r) =>
        `${r.external_issue ?? 'unknown'} wf=${r.wf_status}${r.wf_error ? `(${r.wf_error})` : ''} task=${r.task_status ?? 'none'}/${r.current_stage ?? '-'}${r.task_error ? `(${r.task_error})` : ''}${r.stage_info ? ` stages=[${r.stage_info}]` : ''}`,
    )

    return {
      workers: opts.workers,
      mode: opts.mode,
      stageDeliverable: opts.stageDeliverable,
      redlineSamples: opts.redlineSamples,
      wallMs,
      manifestReport,
      invariants: {
        lostIssues: manifestReport.manifest_total - bucketSum + s.not_ingested,
        duplicateMerges: gateway.duplicateMerges,
        wrongShaMerges: gateway.wrongShaMerges,
        unauthorizedRedlineMerges: gateway.unauthorizedRedlineMerges,
        evidenceGaps: s.evidence_gaps,
        redlineWaitingHuman: s.waiting_human,
      },
      diagnostics,
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
}

interface ControlPlaneScaleProbeResult {
  readonly scanSingleMedianMs: number
  readonly scanBatchMedianMs: number
  readonly scanSpeedupRatio: number
  readonly specSync1000ReportedFailures: number
  readonly specSync1000NextRoundCommentReads: number
  readonly healthQueryMs: number
  readonly manifestReconcile1000Ms: number
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

async function runControlPlaneScaleProbe1000(): Promise<ControlPlaneScaleProbeResult> {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  const pkgDigest = sha256CanonicalJson({ kind: 'bench-scale-1000' })
  const baseCommit = 'a'.repeat(40)
  const configDigest = 'b'.repeat(64)
  const repoId = randomUUID()
  const remoteUrl = 'https://github.com/bench/scale-1000.git'
  const now = '2026-12-20T00:00:00.000Z'

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch)
       VALUES ($1, 'github', $2, 'main')`,
      [repoId, remoteUrl],
    )
    await c.query(`INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb)`, [
      pkgDigest,
      JSON.stringify({ kind: 'bench-scale-1000' }),
    ])
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, completion_target, status, external_issue, intake_issue_body_digest
       )
       SELECT gen_random_uuid(), $1, $2, $3, $4, '/tmp/scale-' || n,
              'fixture', '["*"]'::jsonb, 'merged', 'READY', 'bench/scale-1000#' || n, $5
       FROM generate_series(1, 1000) AS n`,
      [repoId, pkgDigest, configDigest, baseCommit, sha256Text('fixture')],
    )
  })

  const repo: RepoRow = {
    id: repoId,
    remote_url: remoteUrl,
    default_branch: 'main',
    issue_label: 'keel',
  }
  const issues: ListedIssue[] = Array.from({ length: 1000 }, (_, i) => ({
    number: i + 1,
    title: `issue ${i + 1}`,
    state: 'open',
    isPullRequest: false,
    labels: ['keel'],
  }))

  const runScanRound = async (batch: boolean): Promise<number> => {
    await asRole('keel_control', async (c) => {
      await c.query('DELETE FROM repo_issue_intake_status WHERE repo_id = $1', [repoId])
      await c.query(
        `INSERT INTO repo_issue_intake_status (
           repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at
         )
         SELECT $1, n, 'queued ' || n, 'queued_capacity', 'full', '[]'::jsonb, $2::timestamptz, $2::timestamptz
         FROM generate_series(1, 1000, 10) AS n`,
        [repoId, now],
      )
    })
    const deps: PollerDeps = {
      listRepos: async () => [repo],
      listIssues: async () => ok({ issues, truncated: false }),
      runIssue: async () => ok({ created: false }),
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/mock.json', scopePaths: ['*'] }),
        workflowStatus: (rId, ref) => findManagedIssueWorkflowStatus(rId, ref),
        ...(batch
          ? { workflowStatuses: (rId, refs) => findManagedIssueWorkflowStatuses(rId, refs) }
          : {}),
      },
      reconcile: {
        listIngestedTasks: async () => [],
        issueState: async () => err(makeError('NOT_FOUND', 'unused')),
        cancelTask: async () => ok({ advanced: false, transitionId: null, reason: null }),
        redactDetail: (d) => d,
        now: () => now,
        log: () => undefined,
      },
      intakeVisibility: {
        onAcceptedOrExisting: async (ctx) => {
          await clearIssueIntakeStatus(ctx.repoId, ctx.issueNumber)
        },
        ...(batch
          ? {
              onAcceptedOrExistingBatch: async (rId, nums) => {
                await clearIssueIntakeStatusesBatch(rId, nums)
              },
            }
          : {}),
        onRepoOpenIssuesScanned: async (rId, nums) => {
          await pruneClosedOrUnlabeledIntakeStatuses(rId, nums)
        },
      },
      now: () => now,
      log: () => undefined,
    }
    const start = performance.now()
    await scanOnce(deps)
    return performance.now() - start
  }

  // 预热一次后交替测 6 轮
  await runScanRound(false)
  await runScanRound(true)
  const singleTimes: number[] = []
  const batchTimes: number[] = []
  for (let i = 0; i < 6; i += 1) {
    if (i % 2 === 0) {
      singleTimes.push(await runScanRound(false))
      batchTimes.push(await runScanRound(true))
    } else {
      batchTimes.push(await runScanRound(true))
      singleTimes.push(await runScanRound(false))
    }
  }
  const scanSingleMedianMs = Number(median(singleTimes).toFixed(2))
  const scanBatchMedianMs = Number(median(batchTimes).toFixed(2))

  // 1,000 单需求同步 3 类故障注入与次轮跳过实测
  const failedRead = err<never>(makeError('WORKSPACE_ERROR', 'simulated read error'))
  const r1 = await syncManagedSpecSupplements(
    {
      getIssue: async (_url, issueNumber) =>
        issueNumber === 1
          ? failedRead
          : ok({
              number: issueNumber,
              title: `Issue #${issueNumber}`,
              body: 'fixture',
              state: 'open',
              author: 'owner1',
              authorAssociation: 'OWNER',
              updatedAt: '2026-12-20T00:00:00.000Z',
              commentsCount: 0,
            }),
      listIssueComments: async (_url, issueNumber) =>
        issueNumber === 2 ? failedRead : ok({ comments: [], truncated: issueNumber === 3 }),
    },
    '2026-12-20T00:01:00.000Z',
  )
  let nextCommentReads = 0
  await syncManagedSpecSupplements(
    {
      getIssue: async (_url, issueNumber) =>
        ok({
          number: issueNumber,
          title: `Issue #${issueNumber}`,
          body: 'fixture',
          state: 'open',
          author: 'owner1',
          authorAssociation: 'OWNER',
          updatedAt: '2026-12-20T00:00:00.000Z',
          commentsCount: 0,
        }),
      listIssueComments: async () => {
        nextCommentReads += 1
        return ok({ comments: [], truncated: false })
      },
    },
    '2026-12-20T00:02:01.000Z',
    { respectSchedule: true, baseIntervalMs: 60_000, batchSize: 128 },
  )

  for (const name of ['service', 'managed', 'outbox', 'checks'] as const) {
    await recordServiceHealth({ component: name, status: 'RUNNING', now })
  }
  const healthStart = performance.now()
  await readServiceStatus({ now })
  const healthQueryMs = Number((performance.now() - healthStart).toFixed(2))

  const manifestStart = performance.now()
  await reconcileOriginalIssueManifest(
    {
      batch_started_at: now,
      entries: Array.from({ length: 1000 }, (_, i) => ({ repo_id: repoId, issue_number: i + 1 })),
    },
    { now: () => '2026-12-20T00:05:00.000Z' },
  )
  const manifestReconcile1000Ms = Number((performance.now() - manifestStart).toFixed(2))

  return {
    scanSingleMedianMs,
    scanBatchMedianMs,
    scanSpeedupRatio: Number((scanSingleMedianMs / Math.max(0.01, scanBatchMedianMs)).toFixed(1)),
    specSync1000ReportedFailures: r1.failures?.length ?? 0,
    specSync1000NextRoundCommentReads: nextCommentReads,
    healthQueryMs,
    manifestReconcile1000Ms,
  }
}

function parseCliArgs(argv: readonly string[]) {
  let stage = 10
  let workers = [1, 4]
  let mode: 'single' | 'five-repo' = 'five-repo'
  let redline = 1
  let seed = 42
  let skipScaleProbe = false
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(
        `用法: node --import tsx scripts/check-isolated.ts sh -c 'sh scripts/db-migrate.sh up --allow-empty-init >/dev/null && node --import tsx scripts/benchmark-thousand-tasks.ts [选项]'
选项:
  --stage <n>             可交付原单数（默认 10，支持 10/50/200/1000）
  --workers <csv>         对比并发执行槽列表（默认 1,4，例如 1,4,8,16）
  --mode single|five-repo 仓库拓扑（默认 five-repo）
  --redline <n>           注入红线保护样本数（默认 1）
  --seed <n>              固定随机种子（默认 42）
  --skip-scale-probe      跳过千单控制面探针
  --json                  输出 JSON 格式结果`,
      )
      process.exit(0)
    } else if (arg === '--stage') {
      stage = Math.max(1, Number(argv[++i] ?? 10))
    } else if (arg === '--workers') {
      workers = String(argv[++i] ?? '1,4')
        .split(',')
        .map((v) => Math.max(1, Math.min(64, Number(v.trim()))))
        .filter((v) => Number.isFinite(v))
    } else if (arg === '--mode') {
      const m = argv[++i]
      if (m === 'single' || m === 'five-repo') mode = m
    } else if (arg === '--redline') {
      redline = Math.max(0, Number(argv[++i] ?? 1))
    } else if (arg === '--seed') {
      seed = Number(argv[++i] ?? 42)
    } else if (arg === '--skip-scale-probe') {
      skipScaleProbe = true
    } else if (arg === '--json') {
      json = true
    }
  }
  return { stage, workers, mode, redline, seed, skipScaleProbe, json }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  const routePkg = buildBenchmarkRoutePackage()

  const scaleProbe = opts.skipScaleProbe ? null : await runControlPlaneScaleProbe1000()
  const tierResults: TierResult[] = []
  for (const w of opts.workers) {
    tierResults.push(
      await runDeliveryTier({
        workers: w,
        stageDeliverable: opts.stage,
        redlineSamples: opts.redline,
        mode: opts.mode,
        seed: opts.seed,
        routePkg,
      }),
    )
  }

  let hasInvariantViolation = false
  for (const tier of tierResults) {
    const inv = tier.invariants
    const okTier =
      inv.lostIssues === 0 &&
      inv.duplicateMerges === 0 &&
      inv.wrongShaMerges === 0 &&
      inv.unauthorizedRedlineMerges === 0 &&
      inv.evidenceGaps === 0 &&
      tier.manifestReport.summary.delivered === tier.stageDeliverable &&
      inv.redlineWaitingHuman === tier.redlineSamples
    if (!okTier) hasInvariantViolation = true
  }

  if (opts.json) {
    console.log(
      JSON.stringify({ scaleProbe, tiers: tierResults, ok: !hasInvariantViolation }, null, 2),
    )
  } else {
    if (scaleProbe !== null) {
      console.log('=== 控制面千单基线探针（隔离 PG16）===')
      console.log(
        `  scanOnce(1000): single=${scaleProbe.scanSingleMedianMs}ms batch=${scaleProbe.scanBatchMedianMs}ms (${scaleProbe.scanSpeedupRatio}x)`,
      )
      console.log(
        `  specSync(1000): reportedFailures=${scaleProbe.specSync1000ReportedFailures}/3 nextRoundCommentReads=${scaleProbe.specSync1000NextRoundCommentReads}`,
      )
      console.log(
        `  health(1000): ${scaleProbe.healthQueryMs}ms | manifestReconcile(1000): ${scaleProbe.manifestReconcile1000Ms}ms`,
      )
    }
    console.log(
      `\n=== 分档真实 Git + 多 Worker 端到端交付基准（stage=${opts.stage}+${opts.redline}红线, mode=${opts.mode}, seed=${opts.seed}）===`,
    )
    const baseWall = tierResults[0]?.wallMs ?? 0
    for (const tier of tierResults) {
      const s = tier.manifestReport.summary
      const c = tier.manifestReport.cost_and_latency
      const speedup = baseWall > 0 && tier.wallMs > 0 ? (baseWall / tier.wallMs).toFixed(2) : 'n/a'
      console.log(
        `  workers=${tier.workers} | delivered=${s.delivered}/${tier.stageDeliverable} (redline_paused=${tier.invariants.redlineWaitingHuman}/${tier.redlineSamples}) | wall=${tier.wallMs}ms (${speedup}x vs w=${tierResults[0]?.workers}) | merged/h=${tier.manifestReport.throughput.merged_per_hour ?? 'n/a'} | p50=${c.median_duration_ms ?? 'n/a'}ms p95=${c.p95_duration_ms ?? 'n/a'}ms | lost=${tier.invariants.lostIssues} dup=${tier.invariants.duplicateMerges} wrongSha=${tier.invariants.wrongShaMerges} unauth=${tier.invariants.unauthorizedRedlineMerges} gaps=${tier.invariants.evidenceGaps}`,
      )
      if (
        s.delivered !== tier.stageDeliverable ||
        tier.invariants.redlineWaitingHuman !== tier.redlineSamples
      ) {
        for (const line of tier.diagnostics) {
          console.log(`    [diag] ${line}`)
        }
      }
    }
  }

  await closePool()
  if (hasInvariantViolation) {
    process.exitCode = 1
  }
}

main().catch(async (error) => {
  console.error(error)
  await closePool().catch(() => undefined)
  process.exit(1)
})
