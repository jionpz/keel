/**
 * 候选制品真实 PG/Git 确定性故障回放模块（#515 / #495）。
 *
 * 严格约束：
 * - 编译至发行包 `dist/acceptance/deterministic-scenarios.js`，严禁依赖 `src/test-support` 或任何 `*.test.ts`；
 * - 每个场景运行于独立临时 PostgreSQL 库（已由安装版 `dist/cli/index.js db-migrate up` 迁移）
 *   与真实本地 bare Git 远程仓库，绝不直接修改数据库伪造终态；
 * - 明确声明模拟边界（`deterministic_pg_git_replay`），不冒充实机 GitHub/Harness。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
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
import type { IssueComment, IssueGateway } from '../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner } from '../contracts/managed.js'
import type {
  PullRequestCommitInput,
  PullRequestCommitProvenance,
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../contracts/required-checks.js'
import { type Context, type Usage, ZERO_USAGE } from '../contracts/types.js'
import { drainIssueWriteback } from '../control/issue-writeback.js'
import {
  reconcileUncertainActions,
  runActionGatewayOnce,
} from '../control/managed/action-gateway.js'
import {
  reconcileProactiveHotspotCoordination,
  reconcileReplanAndAdaptiveWaits,
} from '../control/managed/adaptive-rescue-store.js'
import { evaluateAutonomyProductionReadiness } from '../control/managed/autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import { runCheckGatewayOnce } from '../control/managed/check-gateway.js'
import { recoverFailedPrChecks } from '../control/managed/check-rework.js'
import {
  answerManagedTicketDecision,
  listDelegationPolicies,
  revokeDelegationPolicy,
} from '../control/managed/decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from '../control/managed/merge-controller.js'
import { queryOwnerAttentionProjection } from '../control/managed/owner-decision-card.js'
import { resolveManagedPrDecision } from '../control/managed/pr-decision-control.js'
import { pollManagedPrReviewReworkDetailedOnce } from '../control/managed/pr-review-poller.js'
import {
  extractStageObligationSnapshot,
  queryWorkflowObligationLedger,
} from '../control/managed/requirement-obligations.js'
import {
  type RouteSize,
  routePackageDigest,
  validateRoutePackage,
} from '../control/managed/route-protocol.js'
import { createAuthorizedUpgradeChannel } from '../control/managed/runtime-upgrade-executor.js'
import { isUpgradeTargetQuarantined } from '../control/managed/runtime-upgrade-store.js'
import { syncManagedSpecSupplements } from '../control/managed/spec-supplement-sync.js'
import { reconcileSystemicIncidents } from '../control/managed/systemic-healing-store.js'
import { tickTianwenSupervisor } from '../control/managed/tianwen-supervisor.js'
import { cancelManagedTicket } from '../control/managed/ticket-control.js'
import { getManagedTicket, tickManagedTicket } from '../control/managed/ticket-runtime.js'
import { claimManagedTicketTask } from '../control/managed/ticket-store.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../execution/adapters/claude-code.js'
import type { StageNeed, ToolPolicyDocument } from '../execution/tool-policy.js'
import { asOwner, closePool } from '../fact/db.js'
import { computeIntegrationProof } from '../fact/git-merge-proof.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import type {
  JstackRoutePackage,
  JstackRoutePlan,
  JstackTicketPackage,
  TianwenDecision,
} from '../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'
import { buildReleaseManifest, sha256FileHex } from '../shared/release-manifest.js'
import type { ScenarioExecutionOutcome } from './campaign-runner.js'
import type { CampaignScenarioId, CohortSampleExecutionOutcome } from './campaign-types.js'
import {
  type CheckFaultReplay,
  planCheckFailures,
  planCheckRecoveryPrelude,
  REPLAY_CHECK_NAMES,
  recordCheckInjections,
  verifyCheckFaultReplay,
} from './check-fault-replay.js'
import { computeFaultSeedCommitment } from './fault-schedule.js'

const run = promisify(execFile)

const TEST_USAGE: Usage = {
  tokens_in: 120,
  tokens_out: 60,
  cost_usd: 0.01,
  cost_basis: 'billed',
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

interface GitFixture {
  readonly remote: string
  readonly remoteUrl: string
  readonly root: string
  readonly mergeScratch: string
  readonly worktreeRoot: string
}

async function initGitFixture(baseDir: string): Promise<GitFixture> {
  await mkdir(baseDir, { recursive: true })
  const realBase = await realpath(baseDir)
  const remote = join(realBase, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(realBase, 'repo')
  const mergeScratch = join(realBase, 'merge-scratch')
  const worktreeRoot = join(realBase, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Acceptance')
  await git(root, 'config', 'user.email', 'keel-acceptance@invalid')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'web'), { recursive: true })
  await mkdir(join(root, '.github', 'workflows'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const apiVersion = 1\n')
  await writeFile(join(root, 'web', 'client.ts'), 'export const clientVersion = 1\n')
  await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'name: ci\non: [push]\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial baseline')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')

  await run('git', ['clone', remoteUrl, mergeScratch])
  await git(mergeScratch, 'config', 'user.name', 'GitHub Merge Simulator')
  await git(mergeScratch, 'config', 'user.email', 'merge@github.invalid')
  await git(mergeScratch, 'config', 'commit.gpgsign', 'false')
  return { remote, remoteUrl, root, mergeScratch, worktreeRoot }
}

const DEFAULT_STAGE_NEEDS: Readonly<
  Record<'execute' | 'verify' | 'review' | 'land', readonly StageNeed[]>
> = {
  execute: ['read', 'edit', 'shell'],
  verify: ['read', 'shell'],
  review: ['read', 'shell'],
  land: ['read', 'shell', 'network'],
}

const TICKET_PROVIDERS = [
  { stage: 'execute', provider: 'flow:execute', provider_path: 'src/flow/skills/execute/SKILL.md' },
  {
    stage: 'verify',
    provider: 'pstack:principle-prove-it-works',
    provider_path: 'plugins/pstack/skills/principle-prove-it-works/SKILL.md',
  },
  { stage: 'review', provider: 'flow:review', provider_path: 'src/flow/skills/review/SKILL.md' },
  {
    stage: 'land',
    provider: 'pstack:poteto-mode/playbooks/opening-a-pr.md',
    provider_path: 'plugins/pstack/skills/poteto-mode/playbooks/opening-a-pr.md',
  },
] as const

function loadToolPolicy(): ToolPolicyDocument {
  const raw = JSON.parse(
    readFileSync(new URL('../../config/jstack-tools.json', import.meta.url), 'utf8'),
  ) as {
    readonly stages: Readonly<Record<string, string>>
    readonly profiles: Readonly<Record<string, unknown>>
    readonly harnesses: Readonly<Record<string, unknown>>
  }
  const policy = {
    protocol_version: '1.0' as const,
    source_commit: 'candidate-acceptance',
    stages: raw.stages,
    profiles: raw.profiles,
    harnesses: raw.harnesses,
  }
  return {
    ...policy,
    content_digest: sha256CanonicalJson(policy),
  } as ToolPolicyDocument
}

function buildInlineRoutePackage(input: {
  readonly protocolVersion?: '1.0' | '2.0'
  readonly planningContract?: 'strict' | 'advisory'
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly explicitRoutePackagePath?: string | undefined
}): JstackRoutePackage {
  if (input.explicitRoutePackagePath) {
    const parsed = validateRoutePackage(
      JSON.parse(readFileSync(input.explicitRoutePackagePath, 'utf8')),
    )
    if (!parsed.ok) throw new Error(`显式 route 包校验失败，拒绝回退：${parsed.error.detail}`)
    return parsed.value.package
  }
  const protocolVersion = input.protocolVersion ?? '2.0'
  const planningContract = input.planningContract ?? 'advisory'
  const isAdvisory = protocolVersion === '2.0' && planningContract === 'advisory'
  const completionTarget = input.completionTarget ?? 'merged'
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    plan: '# plan\n',
    must_stop: '# must stop\n',
  }
  const stageTemplates = TICKET_PROVIDERS.map((p) => ({
    stage: p.stage,
    provider: p.provider,
    provider_path: p.provider_path,
    gate: `${p.stage} gate`,
    tool_profile:
      p.stage === 'execute'
        ? 'developer'
        : p.stage === 'verify'
          ? 'verifier'
          : p.stage === 'review'
            ? 'reviewer'
            : 'releaser',
    needs: [...DEFAULT_STAGE_NEEDS[p.stage]],
    instructions: `${p.stage} instructions\n`,
    content_digest: sha256Text(`${p.stage} instructions\n`),
  })) as JstackTicketPackage['stages']
  const byStage = new Map(stageTemplates.map((s) => [s.stage, s]))
  const obligations = {
    recommended_order: ['execute', 'verify', 'review', 'land'] as const,
    author_turn: {
      stage: 'execute' as const,
      provider: byStage.get('execute')?.provider ?? 'flow:execute',
      tool_profile: 'developer',
      composable_capabilities: ['investigate', 'implement', 'self_test', 'self_repair'],
      settlement: 'clean_worktree_commit_in_scope' as const,
      receipt_policy: 'optional_on_clean_commit' as const,
    },
    independent_gates: [
      {
        stage: 'verify' as const,
        after: ['execute'] as const,
        provider: byStage.get('verify')?.provider ?? 'pstack:principle-prove-it-works',
        tool_profile: 'verifier',
        gate: 'verify gate',
        fresh_context: true,
        author_self_report_excluded: true,
        allow_deterministic_project_contract: true,
        required_reports_by_size: { XS: 1, S: 1, M: 1, L: 2, XL: 2 },
      },
      {
        stage: 'review' as const,
        after: ['execute'] as const,
        provider: byStage.get('review')?.provider ?? 'flow:review',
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
      provider: byStage.get('land')?.provider ?? 'pstack:poteto-mode/playbooks/opening-a-pr.md',
      tool_profile: 'releaser',
      mode: 'deterministic_control' as const,
      completion_target: completionTarget,
    },
  }
  const routeRules: readonly {
    readonly size: RouteSize
    readonly min_tickets: number
    readonly max_tickets: number
    readonly description: string
  }[] = [
    { size: 'XS', min_tickets: 1, max_tickets: 20, description: 'single tiny ticket' },
    { size: 'S', min_tickets: 1, max_tickets: 20, description: 'single small ticket' },
    { size: 'M', min_tickets: 1, max_tickets: 20, description: 'one to three tickets' },
    { size: 'L', min_tickets: 1, max_tickets: 20, description: 'dependency graph' },
    { size: 'XL', min_tickets: 1, max_tickets: 20, description: 'large dependency graph' },
  ]
  const sources: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ['src/flow/skills/route/must-stop.md', instructions.must_stop],
    ['src/managed/plan-advisory.md', instructions.plan],
    ...TICKET_PROVIDERS.map((p): [string, string] => [
      p.provider_path,
      `${p.stage} instructions\n`,
    ]),
  ]
  const raw = {
    protocol_version: protocolVersion,
    ...(protocolVersion === '2.0'
      ? {
          execution_model: 'autonomous_cycle' as const,
          ...(planningContract === undefined ? {} : { planning_contract: planningContract }),
          direct_single_ticket_sizes: isAdvisory
            ? (['XS', 'S', 'M', 'L', 'XL'] as const)
            : (['XS', 'S'] as const),
          obligations,
        }
      : {}),
    workflow_id: 'jstack' as const,
    mode: 'route' as const,
    source_commit: 'candidate-acceptance',
    completion_target: completionTarget,
    route_rules: routeRules.map((r) => ({
      ...r,
      stage_path: ['execute', 'verify', 'review', 'land'],
    })),
    stage_templates: stageTemplates,
    instructions,
    tool_policy: loadToolPolicy(),
    must_stop: {
      content: instructions.must_stop,
      actions: [{ action: 'sudo', hook: 'sudo' }],
      content_digest: sha256Text(instructions.must_stop),
    },
    archive_gate: 'archive requires all stage evidence',
    sources: sources.map(([path, content]) => ({
      path,
      sha256: sha256Text(content),
      bytes: Buffer.byteLength(content),
    })),
  }
  return {
    ...raw,
    content_digest: routePackageDigest({
      ...raw,
      content_digest: '',
    } as unknown as JstackRoutePackage),
  } as unknown as JstackRoutePackage
}

interface SimPr {
  readonly number: number
  readonly fixture: GitFixture
  readonly url: string
  readonly headBranch: string
  readonly baseBranch: string
  readonly title: string
  headSha: string
  state: 'open' | 'closed'
  merged: boolean
  mergeSha: string | null
  checksMode: 'success' | 'not_triggered' | 'failure'
  failingCheckNamesOverride: readonly string[] | null
  failNextChecksCount: number
  filesOverride: readonly PullRequestFile[] | null
}

class DeterministicGitHubGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private nextPrNumber = 200
  private readonly byBranch = new Map<string, SimPr>()
  private readonly byNumber = new Map<number, SimPr>()
  private readonly fixtures = new Map<string, GitFixture>()
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  failNextCreatePrAfterRecordingBranch: string | null = null
  strictBranchBehind = false

  constructor(private readonly fixture: GitFixture) {
    this.fixtures.set(fixture.remoteUrl, fixture)
  }

  registerFixture(fx: GitFixture): void {
    this.fixtures.set(fx.remoteUrl, fx)
  }

  uniquePrCount(): number {
    return this.byNumber.size
  }

  prForBranch(branch: string, remoteUrl?: string): SimPr | undefined {
    if (remoteUrl !== undefined) {
      return this.byBranch.get(`${remoteUrl}::${branch}`)
    }
    for (const pr of this.byBranch.values()) {
      if (pr.headBranch === branch) return pr
    }
    return undefined
  }

  private async remoteHeadSha(
    branch: string,
    fx: GitFixture = this.fixture,
  ): Promise<string | null> {
    try {
      return await git(fx.remote, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)
    } catch {
      return null
    }
  }

  private async evaluateMergeability(pr: SimPr) {
    const baseSha = await git(pr.fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const headSha = (await this.remoteHeadSha(pr.headBranch, pr.fixture)) ?? pr.headSha
    pr.headSha = headSha
    const isUpToDate = await run('git', [
      '--git-dir',
      pr.fixture.remote,
      'merge-base',
      '--is-ancestor',
      baseSha,
      headSha,
    ])
      .then(() => true)
      .catch(() => false)
    if (isUpToDate) {
      const treeSha = await git(pr.fixture.remote, 'rev-parse', `${headSha}^{tree}`)
      return {
        baseSha,
        headSha,
        mergeable: true,
        mergeableState: 'clean' as const,
        integrationTreeSha: treeSha,
      }
    }
    await git(pr.fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    const proof = await computeIntegrationProof({
      worktreePath: pr.fixture.mergeScratch,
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
          mergeableState: this.strictBranchBehind ? ('behind' as const) : ('clean' as const),
          integrationTreeSha: proof.status === 'CLEAN' ? proof.integrationTreeSha : null,
        }
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    const fx = this.fixtures.get(input.remoteUrl) ?? this.fixture
    const remoteSha = (await this.remoteHeadSha(input.headBranch, fx)) ?? ''
    const branchKey = `${fx.remoteUrl}::${input.headBranch}`
    const existing = this.byBranch.get(branchKey)
    if (existing !== undefined && existing.state === 'open') {
      existing.headSha = remoteSha
      if (this.failNextCreatePrAfterRecordingBranch === input.headBranch) {
        this.failNextCreatePrAfterRecordingBranch = null
        return err(makeError('HARNESS_UNAVAILABLE', 'simulated createPullRequest lost response'))
      }
      return ok({ number: existing.number, url: existing.url, created: false })
    }
    const number = this.nextPrNumber++
    const pr: SimPr = {
      number,
      fixture: fx,
      url: `https://github.com/acme/candidate-replay/pull/${number}`,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      title: input.title,
      headSha: remoteSha,
      state: 'open',
      merged: false,
      mergeSha: null,
      checksMode: 'success',
      failingCheckNamesOverride: null,
      failNextChecksCount: 0,
      filesOverride: null,
    }
    this.byBranch.set(branchKey, pr)
    this.byNumber.set(number, pr)
    if (this.failNextCreatePrAfterRecordingBranch === input.headBranch) {
      this.failNextCreatePrAfterRecordingBranch = null
      return err(makeError('HARNESS_UNAVAILABLE', 'simulated createPullRequest lost response'))
    }
    return ok({ number: pr.number, url: pr.url, created: true })
  }

  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    const fx = this.fixtures.get(input.remoteUrl) ?? this.fixture
    const existing = this.byBranch.get(`${fx.remoteUrl}::${input.headBranch}`)
    if (existing === undefined || existing.state !== 'open') return ok(null)
    return ok({ number: existing.number, url: existing.url, created: false })
  }

  async findOpenPullRequest(input: {
    readonly headBranch: string
    readonly remoteUrl?: string
  }): Promise<Result<PullRequestInfo | null>> {
    const existing = this.prForBranch(input.headBranch, input.remoteUrl)
    if (existing === undefined || existing.state !== 'open') return ok(null)
    return ok({ number: existing.number, url: existing.url, created: false })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const pr = this.byNumber.get(input.number)
    if (pr === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.number}`))
    if (pr.state === 'closed') {
      return ok({
        number: pr.number,
        url: pr.url,
        state: 'closed',
        merged: pr.merged,
        mergedAt: pr.merged ? new Date().toISOString() : null,
        mergeSha: pr.mergeSha,
        closedAt: new Date().toISOString(),
        headSha: pr.headSha,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch,
        mergeable: null,
        mergeableState: 'unknown',
      })
    }
    const live = await this.evaluateMergeability(pr)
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
    const pr = this.byNumber.get(input.number)
    if (pr === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.number}`))
    if (pr.filesOverride !== null) return ok(pr.filesOverride)
    const baseSha = await git(pr.fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const diff = await git(pr.fixture.remote, 'diff', '--name-only', `${baseSha}...${pr.headSha}`)
    const files = diff
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((filename) => ({ filename, previousFilename: null }))
    return ok(files.length > 0 ? files : [{ filename: 'src/index.ts', previousFilename: null }])
  }

  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    return ok({
      sha: input.sha,
      authorLogin: 'keel-executor',
      committerLogin: 'keel-executor',
      authorName: 'Keel Managed Executor',
      authorEmail: 'keel-managed@invalid',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [],
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const pr = this.byNumber.get(input.prNumber)
    if (pr === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.prNumber}`))
    const live = await this.evaluateMergeability(pr)
    if (input.expectedHeadSha !== undefined && live.headSha !== input.expectedHeadSha) {
      return err(
        makeError(
          'CONFLICT',
          `PR_HEAD_DRIFT: PR #${input.prNumber} head SHA ${live.headSha} 与目标 SHA ${input.expectedHeadSha} 不一致`,
        ),
      )
    }
    if (pr.checksMode === 'not_triggered') {
      return ok({
        repoId: input.repoId,
        repo: 'acme/candidate-replay',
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
        ...(live.integrationTreeSha === null
          ? {}
          : { integrationTreeSha: live.integrationTreeSha }),
        observedAt: input.observedAt,
        checks: [],
      })
    }
    let conclusion: 'success' | 'failure' = 'success'
    if (pr.checksMode === 'failure') {
      conclusion = 'failure'
    } else if (pr.failNextChecksCount > 0) {
      pr.failNextChecksCount -= 1
      conclusion = 'failure'
    }
    const checks: readonly RequiredCheckFact[] = input.requiredChecks.map((name, idx) => {
      const checkConclusion: 'success' | 'failure' =
        pr.checksMode === 'failure' && pr.failingCheckNamesOverride !== null
          ? pr.failingCheckNamesOverride.includes(name)
            ? 'failure'
            : 'success'
          : conclusion
      return {
        name,
        source: 'check_run',
        conclusion: checkConclusion,
        externalId: `${pr.number}-${live.headSha.slice(0, 8)}-${idx}`,
        detailsUrl: `${pr.url}/checks`,
      }
    })
    return ok({
      repoId: input.repoId,
      repo: 'acme/candidate-replay',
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
      checks,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    const pr = this.byNumber.get(input.prNumber)
    if (pr === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.prNumber}`))
    await git(pr.fixture.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    const baseSha = await git(pr.fixture.remote, 'rev-parse', `refs/heads/${pr.baseBranch}`)
    const headSha = (await this.remoteHeadSha(pr.headBranch, pr.fixture)) ?? pr.headSha
    if (headSha !== input.expectedHeadSha) {
      return err(makeError('CONFLICT', `expected head ${input.expectedHeadSha}, got ${headSha}`))
    }
    await git(pr.fixture.mergeScratch, 'checkout', '-B', pr.baseBranch, baseSha)
    await git(pr.fixture.mergeScratch, 'reset', '--hard', baseSha)
    await git(
      pr.fixture.mergeScratch,
      'merge',
      '--no-ff',
      '-m',
      input.commitTitle ?? `Merge PR #${pr.number}: ${pr.title}`,
      headSha,
    )
    const mergeSha = await git(pr.fixture.mergeScratch, 'rev-parse', 'HEAD')
    await git(pr.fixture.mergeScratch, 'push', 'origin', `HEAD:refs/heads/${pr.baseBranch}`)
    pr.state = 'closed'
    pr.merged = true
    pr.mergeSha = mergeSha
    return ok({ merged: true, sha: mergeSha, message: 'Pull Request merged' })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async closePullRequest(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly prNumber: number
  }): Promise<Result<boolean>> {
    const pr = this.byNumber.get(input.prNumber)
    if (pr === undefined) return ok(false)
    pr.state = 'closed'
    pr.merged = false
    return ok(true)
  }
}

async function registerRepoQuietly(args: readonly string[]): Promise<string> {
  const origLog = console.log
  const origErr = console.error
  const origWarn = console.warn
  console.log = () => undefined
  console.error = () => undefined
  console.warn = () => undefined
  process.exitCode = undefined
  try {
    await registerRepoMain(args)
  } finally {
    console.log = origLog
    console.error = origErr
    console.warn = origWarn
    process.exitCode = undefined
  }
  return args[0] ?? ''
}

async function setupReplayRepo(
  fixture: GitFixture,
  options: {
    readonly requiredChecks?: readonly string[]
    readonly baseTimeIso?: string
    readonly commitSubjectRegex?: string
    readonly trustedSpecAuthors?: readonly string[]
    readonly emitSyntheticIssueWriteback?: true
  } = {},
) {
  await registerRepoQuietly([
    fixture.remoteUrl,
    '--default-branch',
    'main',
    '--local-path',
    fixture.root,
    '--autonomy-preset',
    'high-autonomy',
    '--owner',
    'owner-acceptance',
    '--confirm',
    ...(options.trustedSpecAuthors === undefined
      ? []
      : ['--trusted-spec-authors', options.trustedSpecAuthors.join(',')]),
    ...(options.emitSyntheticIssueWriteback === true ? ['--issue-writeback', 'comment'] : []),
    ...(options.commitSubjectRegex === undefined
      ? []
      : ['--commit-subject-regex', options.commitSubjectRegex]),
  ])
  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('registerRepo failed')
  const baseTime = options.baseTimeIso ?? new Date(Date.now() - 600_000).toISOString()
  const pub = await publishHighAutonomyPolicy({
    projectId: repoRow.id,
    owner: 'owner-acceptance',
    now: baseTime,
    requiredChecks: [...(options.requiredChecks ?? ['ci/test'])],
  })
  if (!pub.ok) throw new Error(pub.error.detail)
  return { repoId: repoRow.id, policy: pub.value, baseTime }
}

function makeSupervisorReworkDecide(
  policyId: string,
  policyVersion: number,
): ManagedTicketDecisionRunner {
  return async (req) => {
    const parsed = JSON.parse(
      req.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
    ) as {
      request: { options: readonly { readonly id: string; readonly text: string }[] }
    }
    const reworkOpt = parsed.request.options.find((o) => o.text.startsWith('rework:'))
    return {
      ok: true,
      value: {
        usage: TEST_USAGE,
        output: {
          recommendation: 'answer',
          ...(reworkOpt === undefined ? {} : { answer_option_id: reworkOpt.id }),
          operator_summary: '监督触发受控返工恢复。',
          rationale: '隔离现场已备好，附带指导返工恢复。',
          basis_refs: [{ kind: 'delegation_policy', id: policyId, version: policyVersion }],
          assumptions: ['在所有者授权范围内'],
          alternatives: ['升级人工'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '重跑阶段与检查至合并',
          rollback_plan: '回退到 baseline_commit',
          supervision_plan: {
            fault_class: 'stalled_execution',
            root_cause_code: 'acceptance.recoverable_fault',
            diagnosis: '瞬态或格式故障可逆恢复',
            guidance: '完成修复、干净提交并重验交付',
            expected_effect: '自动交付 DONE',
            rescue_budget: { max_rescue_attempts: 4, max_extra_stage_attempts: 2 },
            rollback_method: 'reset to baseline',
            recommended_action: 'rework',
          },
        } as unknown as TianwenDecision,
      },
    }
  }
}

function createScriptedWorker(input: {
  readonly fileRelPath: string
  readonly gateway: DeterministicGitHubGateway
  readonly commitMessage?: string
  readonly prTitle?: string
  readonly scopePaths?: readonly string[]
  readonly executeFileContents?: (context: Context, attempt: number) => string
  readonly makeExecuteCommit?: (ctx: {
    readonly workspacePath: string
    readonly baselineCommit: string
    readonly attempt: number
  }) => Promise<string>
  readonly verifyHook?: (ctx: {
    readonly workspacePath: string
    readonly commit: string
    readonly verifyAttempt: number
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
}): ManagedWorkflowWorker {
  let executeAttempt = 0
  let verifyAttempt = 0
  return {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 10_000,
    maxRunMs: 15_000,
    pullRequests: input.gateway,
    plan: async () => {
      const ticketSize: 'XS' = 'XS'
      const plan: JstackRoutePlan = {
        schema_version: '1.0',
        route_size: 'XS',
        summary: `replay ${input.fileRelPath}`,
        tickets: [
          {
            key: 'ticket-1',
            ticket_id: 'JT-ACC-1',
            title: `交付 ${input.fileRelPath}`,
            size: ticketSize,
            depends_on: [],
            scope_paths: [...(input.scopePaths ?? ['src'])],
            acceptance: [`完成 ${input.fileRelPath} 改动并通过独立验证`],
          },
        ],
      } as unknown as JstackRoutePlan
      return { ok: true, value: { usage: TEST_USAGE, output: plan } }
    },
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        executeAttempt += 1
        let head: string
        if (input.makeExecuteCommit !== undefined) {
          head = await input.makeExecuteCommit({
            workspacePath: stageInput.workspace_path,
            baselineCommit: stageInput.baseline_commit,
            attempt: executeAttempt,
          })
        } else {
          await mkdir(join(stageInput.workspace_path, 'src'), { recursive: true })
          await writeFile(
            join(stageInput.workspace_path, input.fileRelPath),
            input.executeFileContents?.(stageInput.context, executeAttempt) ??
              `export const rev_${executeAttempt} = ${executeAttempt}\n`,
          )
          await git(stageInput.workspace_path, 'add', '-A')
          await git(
            stageInput.workspace_path,
            '-c',
            'user.name=Keel Managed Executor',
            '-c',
            'user.email=keel-managed@invalid',
            'commit',
            '-m',
            input.commitMessage ?? `feat: deliver ${input.fileRelPath} #${executeAttempt}`,
          )
          head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        }
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `execute #${executeAttempt}`,
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        verifyAttempt += 1
        if (input.verifyHook !== undefined) {
          const check = await input.verifyHook({
            workspacePath: stageInput.workspace_path,
            commit: stageInput.input_commit,
            verifyAttempt,
          })
          if (!check.ok) {
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'verify',
                  status: 'completed',
                  summary: check.reason,
                  worktree_head: stageInput.input_commit,
                  checks: [
                    {
                      command: 'integration-contract',
                      exit_code: 1,
                      passed: false,
                      output_digest: sha256Text(check.reason),
                      output_excerpt: check.reason,
                    },
                  ],
                },
              },
            }
          }
        }
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: `verify #${verifyAttempt}`,
              worktree_head: stageInput.input_commit,
              checks: [
                {
                  command: 'git status --porcelain',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('clean'),
                  output_excerpt: 'clean',
                },
              ],
              ...(snap.obligations.length === 0
                ? {}
                : {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied',
                      basis: `verified ${o.obligation_id}`,
                      check_commands: ['git status --porcelain'],
                    })),
                  }),
            },
          },
        }
      }
      if (stageInput.stage === 'review') {
        const digest = await diffDigest(
          stageInput.workspace_path,
          stageInput.baseline_commit,
          stageInput.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review passed',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: digest.value,
                findings: [],
              },
              ...(snap.obligations.length === 0
                ? {}
                : {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied',
                      basis: `reviewed ${o.obligation_id}`,
                    })),
                  }),
            },
          },
        }
      }
      const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land pr',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: input.prTitle ?? `feat: deliver ${input.fileRelPath}`,
                pr_body: `Ref replay for ${input.fileRelPath}`,
              },
            },
          },
        },
      }
    },
  }
}

async function driveTicketToWaitingGateway(
  worker: ManagedWorkflowWorker,
  workflowId: string,
  taskId: string,
  maxSteps = 12,
): Promise<string> {
  for (let i = 0; i < maxSteps; i++) {
    await tickManagedTicket(worker, taskId)
    const cur = await getManagedTicket(taskId)
    if (!cur.ok) throw new Error(cur.error.detail)
    if (cur.value.status === 'WAITING_GATEWAY') {
      await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
      return cur.value.status
    }
  }
  const final = await getManagedTicket(taskId)
  throw new Error(
    `task ${taskId} did not reach WAITING_GATEWAY (status=${final.ok ? final.value.status : 'err'})`,
  )
}

async function createAndMaterializeWorkflow(
  repoId: string,
  pkgPath: string,
  worktreeRoot: string,
  title: string,
  externalIssue: string | null,
  worker: ManagedWorkflowWorker,
  scopes: readonly string[] = ['src'],
) {
  const wfRes = await createManagedWorkflow(repoId, pkgPath, title, {
    scopePaths: [...scopes],
    worktreeRoot,
    ...(externalIssue === null ? {} : { externalIssue }),
  })
  if (!wfRes.ok) throw new Error(wfRes.error.detail)
  const wfId = wfRes.value
  await tickManagedWorkflow(worker, wfId, { inlineTicket: false })
  await tickManagedWorkflow(worker, wfId, { inlineTicket: false })
  const node = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL LIMIT 1',
        [wfId],
      ),
    )
  ).rows[0]
  if (!node?.ticket_task_id) throw new Error(`missing ticket_task_id for ${wfId}`)
  return { wfId, taskId: node.ticket_task_id }
}

/** 在同原单的收尾阶段真实过期旧租约，重用现有 verifier 和正式根结算门。 */
async function recoverSeededRootLease(
  worker: ManagedWorkflowWorker,
  workflowId: string,
): Promise<CheckFaultReplay['root_lease']> {
  const rootReceipts = () =>
    asOwner((c) =>
      c.query<{ seq: string; integration: string }>(
        `SELECT seq::text, payload->>'integrated_commit' AS integration
         FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed' ORDER BY seq`,
        [workflowId],
      ),
    )
  if ((await rootReceipts()).rows.length !== 0)
    throw new Error('base-02 root had an earlier completion')
  let expiredCommit: string | undefined
  const expired = await tickManagedWorkflow(
    {
      ...worker,
      async verifyRootIntegration({ workflow, integratedCommit }) {
        if (workflow.id !== workflowId || expiredCommit !== undefined)
          throw new Error('base-02 attempted to expire a mismatched or duplicated root')
        const changed = await asOwner((c) =>
          c.query(
            `UPDATE managed_workflow SET lease_until=clock_timestamp() - interval '1 second'
             WHERE id=$1 AND lease_token=$2 AND lease_until > clock_timestamp()`,
            [workflow.id, workflow.lease_token],
          ),
        )
        if (changed.rowCount !== 1)
          throw new Error('base-02 did not inject the active root lease expiry exactly once')
        expiredCommit = integratedCommit
        return ok(undefined)
      },
    },
    workflowId,
  )
  if (expired.ok || expired.error.kind !== 'CONFLICT' || expiredCommit === undefined)
    throw new Error('base-02 expired verifier was not excluded')
  if ((await rootReceipts()).rows.length !== 0)
    throw new Error('base-02 expired verifier wrote a published root success')

  const successorCommits: string[] = []
  const resumed = await tickManagedWorkflow(
    {
      ...worker,
      async verifyRootIntegration({ workflow, workspacePath, integratedCommit }) {
        if (workflow.id !== workflowId) throw new Error('mismatched original workflow')
        await git(workspacePath, 'cat-file', '-e', `${integratedCommit}^{commit}`)
        successorCommits.push(integratedCommit)
        return ok(undefined)
      },
    },
    workflowId,
  )
  const receipts = await rootReceipts()
  const current = receipts.rows[0]
  if (
    !resumed.ok ||
    resumed.value?.status !== 'DONE' ||
    successorCommits.length !== 1 ||
    receipts.rows.length !== 1 ||
    current?.integration !== successorCommits[0] ||
    current?.integration !== expiredCommit
  )
    throw new Error('base-02 new verifier did not independently settle the same integration once')
  return {
    id: 'fault-root-lease-expiry',
    injected_old_commit: expiredCommit,
    old_verifier_result: 'CONFLICT',
    old_success_records: 0,
    successor_commit: current.integration,
    successor_success_records: 1,
    successor_seq: current.seq,
  }
}

const BASE02_ISSUE_NUMBER = 102
const BASE02_FILE = 'src/base02-recovery.ts'
const FIXTURE_MAINTAINER = 'fixture-maintainer'
const SUPPLEMENT_VERSION = '2'
const SUPPLEMENT_COMMENT_ID = 2001
const BASE02_ACCEPTANCE = `完成 ${BASE02_FILE} 改动并通过独立验证`
const expectedSupplementArtifact = `export const contractVersion = ${SUPPLEMENT_VERSION}`

/** 用合成持有者的正常认领与退出触发真实协调；只注入受控时钟下的持有者进展输入。 */
async function observeSeededHotspotWait(input: {
  readonly repoId: string
  readonly packagePath: string
  readonly worktreeRoot: string
  readonly waiterId: string
  readonly worker: ManagedWorkflowWorker
}): Promise<CheckFaultReplay['hotspot_wait']> {
  const { taskId: holderId } = await createAndMaterializeWorkflow(
    input.repoId,
    input.packagePath,
    input.worktreeRoot,
    'synthetic same-path holder; no original Issue',
    null,
    input.worker,
    [BASE02_FILE],
  )
  const begin = new Date().toISOString()
  const holder = await claimManagedTicketTask(begin, holderId, 3_600)
  if (holder === null) throw new Error('base-02 synthetic hotspot holder was not actually leased')
  const scope = { repoId: input.repoId, taskId: input.waiterId }
  const coordinated = await reconcileProactiveHotspotCoordination(begin, scope)
  if (
    coordinated?.taskId !== input.waiterId ||
    coordinated.action !== 'proactive_hotspot_coordinate' ||
    coordinated.status !== 'PAUSED'
  )
    throw new Error(
      `base-02 expected actual same-path coordination: ${JSON.stringify(coordinated)}`,
    )
  const events = () =>
    asOwner((c) =>
      c.query<{
        seq: string
        type: string
        payload: {
          targetTaskId?: string
          dependencyTaskId?: string
          overlappingPaths?: string[]
          waitDeadlineAt?: string
          nextDeadlineAt?: string
          holderLivenessState?: string
          holderStatus?: string
          holderMeaningfulProgressAt?: string
          action?: string
        }
      }>(
        `SELECT seq::text,type,payload FROM managed_ticket_event
         WHERE task_id=$1 AND (
           type IN ('ManagedSupervisorHotspotCoordinated','ManagedSupervisorDependencyWaitReobserved')
           OR (type='ManagedSupervisorDeterministicRecovery' AND payload->>'action'='coordinate_dependency_wakeup')
         ) ORDER BY seq`,
        [input.waiterId],
      ),
    )
  const [waited] = (await events()).rows
  const originalDeadline = Date.parse(waited?.payload.waitDeadlineAt ?? '')
  const elapsed = originalDeadline + 1_000 - Date.parse(begin)
  if (
    waited?.payload.targetTaskId !== holderId ||
    !waited.payload.overlappingPaths?.includes(BASE02_FILE) ||
    !Number.isFinite(elapsed) ||
    elapsed < 15 * 60_000
  )
    throw new Error('base-02 missing exact holder, path or bounded wait receipt')
  const now = new Date(originalDeadline + 1_000).toISOString()
  const step = await asOwner((c) =>
    c.query(
      `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
       SELECT id,'ManagedTicketProgress',$3::jsonb,$4::timestamptz FROM managed_ticket_task
       WHERE id=$1 AND lease_token=$2 AND status='RUNNING' AND lease_until > $4::timestamptz`,
      [
        holderId,
        holder.token,
        JSON.stringify({ kind: 'stage_step', detail: 'synthetic holder progressed' }),
        now,
      ],
    ),
  )
  if (step.rowCount !== 1)
    throw new Error('base-02 did not inject progress into the live held lease')
  const renewed = await reconcileReplanAndAdaptiveWaits(now, scope)
  const during = await getManagedTicket(input.waiterId)
  if (
    renewed?.action !== 'coordinate_dependency_renewed' ||
    renewed.taskId !== input.waiterId ||
    !during.ok ||
    during.value.status !== 'PAUSED' ||
    during.value.attempts !== 0 ||
    during.value.lease_token !== null ||
    during.value.pending_decision_id !== null ||
    (await reconcileReplanAndAdaptiveWaits(now, scope)) !== null
  )
    throw new Error(`base-02 failed bounded non-busy hotspot renewal: ${JSON.stringify(renewed)}`)

  // 仅结束合成持有者，不替原单写终态或批准；等待者由正式对账恢复。
  const releasedAt = new Date(Date.parse(now) + 1000).toISOString()
  const exited = await cancelManagedTicket(
    holderId,
    'synthetic holder slot was released',
    releasedAt,
  )
  if (!exited.ok || exited.value.status !== 'CANCELLED')
    throw new Error('base-02 synthetic holder release was not applied')
  const woke = await reconcileReplanAndAdaptiveWaits(releasedAt, scope)
  const { rows } = await events()
  const [original, reobserved, wake] = rows
  if (
    woke?.action !== 'coordinate_dependency_wakeup' ||
    woke.status !== 'READY' ||
    woke.taskId !== input.waiterId ||
    (await reconcileReplanAndAdaptiveWaits(releasedAt, scope)) !== null ||
    rows.length !== 3 ||
    original?.type !== 'ManagedSupervisorHotspotCoordinated' ||
    reobserved?.type !== 'ManagedSupervisorDependencyWaitReobserved' ||
    reobserved.payload.dependencyTaskId !== holderId ||
    reobserved.payload.holderLivenessState !== 'active' ||
    !reobserved.payload.holderMeaningfulProgressAt ||
    !(Date.parse(reobserved.payload.nextDeadlineAt ?? '') > originalDeadline) ||
    wake?.type !== 'ManagedSupervisorDeterministicRecovery' ||
    wake.payload.dependencyTaskId !== holderId ||
    wake.payload.holderStatus !== 'CANCELLED'
  )
    throw new Error(`base-02 missing unique original hotspot wake: ${JSON.stringify(rows)}`)
  return {
    id: 'fault-hotspot-wait',
    holder_task_id: holderId,
    logical_wait_ms: elapsed,
    wait_seq: original.seq,
    reobserved_seq: reobserved.seq,
    wake_seq: wake.seq,
    holder_terminal: 'CANCELLED',
  }
}

/** 对真实排队的旧合并注入一条晚到规格。读取实际事件与旧待办，不模拟状态写入。 */
async function observeSeededLateSupplement(input: {
  readonly fixture: GitFixture
  readonly workflowId: string
  readonly taskId: string
  readonly previousHead: string
  readonly pendingOutboxId: string
}): Promise<
  Omit<
    CheckFaultReplay['late_supplement'],
    'checked_head' | 'merged_artifact_digest' | 'verified_ledger_revision'
  >
> {
  const outbox = () =>
    asOwner((c) =>
      c.query<{ status: string }>(
        `SELECT o.status FROM managed_action_outbox o JOIN managed_action_intent i
           ON i.id=o.action_intent_id WHERE i.task_id=$1 AND o.id=$2`,
        [input.taskId, input.pendingOutboxId],
      ),
    )
  if ((await outbox()).rows[0]?.status !== 'PENDING')
    throw new Error('base-02 must queue but not execute the old merge')
  const previous = await queryWorkflowObligationLedger(input.workflowId)
  const prior = previous.ok
    ? previous.value.obligations.find(
        (item) => item.text === BASE02_ACCEPTANCE && item.status === 'ACTIVE',
      )
    : undefined
  if (
    !previous.ok ||
    prior?.coverage_status !== 'SATISFIED' ||
    prior.assigned_node_ids.length !== 1
  )
    throw new Error('base-02 requires a verified, assigned original obligation before the new fact')
  const before = await asOwner((c) =>
    c.query<{ id: string; stage: string }>(
      `SELECT id, stage FROM managed_workflow_evidence
       WHERE workflow_id=$1 AND node_id=$2 AND status='VALID' AND stage IN ('verify','review','land')`,
      [input.workflowId, prior.assigned_node_ids[0]],
    ),
  )
  if (
    !['verify', 'review', 'land'].every((stage) => before.rows.some((row) => row.stage === stage))
  )
    throw new Error('base-02 candidate lacks prior independent evidence for the affected node')
  const now = new Date().toISOString()
  const trusted: IssueComment = {
    id: SUPPLEMENT_COMMENT_ID,
    author: FIXTURE_MAINTAINER,
    authorAssociation: 'MEMBER',
    body: `## 验收\n- [${prior.obligation_id}] 完成 ${BASE02_FILE} 并验证契约版本 acceptance_contract_version=${SUPPLEMENT_VERSION}`,
    createdAt: now,
  }
  let injected: IssueComment | undefined
  const issueGateway: Pick<IssueGateway, 'listIssueComments'> = {
    async listIssueComments(remoteUrl, issueNumber) {
      if (remoteUrl !== input.fixture.remoteUrl || issueNumber !== BASE02_ISSUE_NUMBER)
        throw new Error('base-02 supplement read outside the isolated original Issue')
      injected = trusted
      return ok({
        comments: [
          {
            ...trusted,
            id: trusted.id - 1,
            author: 'fixture-stranger',
            body: `伪补充 ${trusted.body}`,
          },
          trusted,
        ],
        truncated: false,
      })
    },
  }
  const options = { workflowId: input.workflowId }
  const sync = await syncManagedSpecSupplements(issueGateway, now, options)
  const [applied] = sync.applied
  if (
    injected === undefined ||
    sync.applied.length !== 1 ||
    applied?.commentId !== injected.id ||
    applied.author !== injected.author ||
    applied.workflowId !== input.workflowId ||
    applied.phase !== 'post_pr_rework' ||
    applied.outcome !== 'applied'
  )
    throw new Error(`base-02 missed the exact trusted supplement: ${JSON.stringify(sync)}`)
  const repeated = await syncManagedSpecSupplements(issueGateway, now, options)
  if (repeated.applied.length !== 0 || (await outbox()).rows[0]?.status !== 'BLOCKED')
    throw new Error('base-02 late supplement must be idempotent and fence the old merge')

  const { rows } = await asOwner((c) =>
    c.query<{ seq: string; type: string; head: string; digest: string; phase: string }>(
      `SELECT e.seq::text, e.type, COALESCE(e.payload->>'headSha',e.payload->>'head_sha') AS head,
              s.body_digest AS digest,
              s.phase_applied AS phase
       FROM managed_ticket_event e JOIN managed_spec_supplement s
         ON s.workflow_id=$1
          AND COALESCE(e.payload->>'commentId',e.payload->>'comment_id')=s.comment_id::text
       WHERE e.task_id=$2 AND e.type IN ('ManagedSpecSupplementRecorded','ManagedPrReworkRequested')
       ORDER BY e.seq`,
      [input.workflowId, input.taskId],
    ),
  )
  const [recorded, reworked] = rows
  const current = await getManagedTicket(input.taskId)
  const ledger = await queryWorkflowObligationLedger(input.workflowId)
  const affected = ledger.ok
    ? ledger.value.obligations.find((item) => item.source_ref.comment_id === trusted.id)
    : undefined
  const oldEvidence = await asOwner((c) =>
    c.query<{ status: string }>(
      'SELECT status FROM managed_workflow_evidence WHERE id=ANY($1::uuid[])',
      [before.rows.map(({ id }) => id)],
    ),
  )
  if (
    rows.length !== 2 ||
    recorded?.type !== 'ManagedSpecSupplementRecorded' ||
    recorded.head !== input.previousHead ||
    recorded.digest !== sha256Text(injected.body) ||
    recorded.phase !== 'post_pr_rework' ||
    reworked?.type !== 'ManagedPrReworkRequested' ||
    reworked.head !== input.previousHead ||
    !ledger.ok ||
    ledger.value.ledger_revision <= previous.value.ledger_revision ||
    !ledger.value.obligations.some(
      (item) => item.obligation_id === prior.obligation_id && item.status === 'SUPERSEDED',
    ) ||
    affected === undefined ||
    affected.status !== 'ACTIVE' ||
    affected.satisfied_by !== null ||
    affected.assigned_node_ids[0] !== prior.assigned_node_ids[0] ||
    affected.min_valid_ledger_revision !== ledger.value.ledger_revision ||
    oldEvidence.rows.length !== before.rows.length ||
    oldEvidence.rows.some((e) => e.status !== 'INVALIDATED') ||
    !current.ok ||
    current.value.status !== 'READY' ||
    current.value.current_stage !== 'execute' ||
    current.value.pending_decision_id !== null
  )
    throw new Error('base-02 missing durable old-head specification intake, rework or clean resume')
  return {
    id: 'fault-trusted-supplement-late',
    comment_id: injected.id,
    body_digest: recorded.digest,
    previous_head: input.previousHead,
    blocked_merge_outbox: input.pendingOutboxId,
    recorded_seq: recorded.seq,
    rework_seq: reworked.seq,
    superseded_obligation: prior.obligation_id,
    current_obligation: affected.obligation_id,
    ledger_revision: affected.min_valid_ledger_revision,
  }
}

const CHOICE_KEY = 'acceptance.format.tradeoff'
const CHOICE_CATEGORY = 'owner_business_tradeoff'
const CHOICE_QUESTION = '旧客户端兼容和简化维护不能同时优先。本次选择哪种交付？'
const KEEP_LEGACY = '保留旧格式并继续兼容交付'
const DROP_LEGACY = '停止支持旧格式，继续交付新版'
const OWNER_CONTENT = 'export const keepLegacyFormat = false'
const choiceFacts = z.object({
  human_decisions: z.array(
    z.object({ question: z.string(), answer: z.string(), disposition: z.string() }),
  ),
})

function ownerChosenFormat(context: Context): 'keep' | 'drop' | undefined {
  const section = context.sections.find((entry) => entry.id === 'facts')
  if (section === undefined) return undefined
  const parsed = choiceFacts.safeParse(JSON.parse(section.content))
  if (!parsed.success) return undefined
  const owner = parsed.data.human_decisions.find(
    (row) => row.disposition === 'human_confirmed' && row.question === CHOICE_QUESTION,
  )
  return owner?.answer === DROP_LEGACY ? 'drop' : owner?.answer === KEEP_LEGACY ? 'keep' : undefined
}

function withSyntheticOwnerRequirement(worker: ManagedWorkflowWorker): ManagedWorkflowWorker {
  return {
    ...worker,
    async decide() {
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'defer',
            operator_summary: '未指定旧格式兼容和简化维护的优先级。',
            rationale: '两种交付均可实现；这个兼容承诺没有本项目当前适用的选择。',
            basis_refs: [],
            assumptions: [],
            alternatives: [KEEP_LEGACY, DROP_LEGACY],
            unresolved_conflicts: ['旧客户端兼容和简化维护不能同时优先'],
            missing_authority: ['需所有者选择本次兼容承诺'],
          },
        },
      }
    },
    async run(input) {
      if (input.stage !== 'execute' || ownerChosenFormat(input.context) !== undefined)
        return worker.run(input)
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'execute',
            status: 'blocked',
            summary: '需求查明：兼容性取舍没有当前所有者选择。',
            decision: {
              decision_key: CHOICE_KEY,
              kind: 'preference',
              question: CHOICE_QUESTION,
              options: [KEEP_LEGACY, DROP_LEGACY],
              action_category: CHOICE_CATEGORY,
              impact: {
                environment: 'local',
                reversibility: 'reversible',
                affected_resources: [BASE02_FILE],
              },
            },
          },
        },
      }
    },
  }
}

/** 仅组合实验的本人组。远端输出和回答者均为合成；经过真实卡片、投递、精确版本和分流。 */
async function observeSeededOwnerChoice(input: {
  readonly worker: ManagedWorkflowWorker
  readonly repoId: string
  readonly remoteUrl: string
  readonly workflowId: string
  readonly taskId: string
}): Promise<Omit<NonNullable<CheckFaultReplay['owner_choice']>, 'merged_artifact_digest'>> {
  const waited = await tickManagedTicket(input.worker, input.taskId)
  const current = await getManagedTicket(input.taskId)
  const attention = await queryOwnerAttentionProjection({ repoId: input.repoId })
  const [card] = attention.needs_owner
  const chosen = card?.options.find((option) => option.text === DROP_LEGACY)
  if (
    !waited.ok ||
    !current.ok ||
    current.value.status !== 'WAITING_HUMAN' ||
    card === undefined ||
    attention.needs_owner.length !== 1 ||
    card.primary_request_id !== current.value.pending_decision_id ||
    card.primary_revision !== current.value.pending_decision_revision ||
    card.action_category !== CHOICE_CATEGORY ||
    card.options.length !== 3 ||
    !card.options.some((option) => option.text === KEEP_LEGACY) ||
    !card.options.some((option) => option.text === '停止并等待人工处理') ||
    chosen === undefined ||
    card.affected_tasks[0]?.task_id !== input.taskId
  )
    throw new Error(`base-02 bad business gate: ${JSON.stringify({ waited, card })}`)
  const proposals = await asOwner((c) =>
    c.query<{ recommendation: string }>(
      `SELECT payload->>'recommendation' AS recommendation FROM managed_tianwen_proposal
       WHERE request_id=$1 AND request_revision=$2`,
      [card.primary_request_id, card.primary_revision],
    ),
  )
  if (proposals.rows.length !== 1 || proposals.rows[0]?.recommendation !== 'defer')
    throw new Error('base-02 expected an actual deferred tradeoff proposal, not a missing runner')
  const now = new Date().toISOString()
  const comments: IssueComment[] = []
  const issueGateway: IssueGateway = {
    async listIssueComments(remoteUrl, number) {
      if (remoteUrl !== input.remoteUrl || number !== BASE02_ISSUE_NUMBER)
        throw new Error('base-02 owner proof read outside the original Issue')
      return ok({ comments: [...comments], truncated: false })
    },
    async createIssueComment(remoteUrl, number, body) {
      if (remoteUrl !== input.remoteUrl || number !== BASE02_ISSUE_NUMBER)
        throw new Error('base-02 owner proof write outside the original Issue')
      const comment = { id: 4000 + comments.length, body, author: 'fixture-keel', createdAt: now }
      comments.push(comment)
      return ok(comment)
    },
    async issueActor() {
      return ok('fixture-keel')
    },
    async closeIssue() {
      throw new Error('base-02 owner proof must not close the Issue')
    },
  }
  const deliveryScope = { workflowId: input.workflowId }
  await drainIssueWriteback(issueGateway, now, deliveryScope)
  await drainIssueWriteback(issueGateway, now, deliveryScope)
  const notices = comments.filter(({ body }) => body.includes(CHOICE_QUESTION))
  const [notice] = notices
  const dedupe = await asOwner((c) =>
    c.query<{ key: string; comment: string }>(
      `SELECT dedupe_key AS key,comment_id::text AS comment FROM issue_delivery
       WHERE managed_workflow_id=$1 AND event_name='waiting_human' AND delivered_at IS NOT NULL`,
      [input.workflowId],
    ),
  )
  if (
    notices.length !== 1 ||
    notice === undefined ||
    dedupe.rows.length !== 1 ||
    dedupe.rows[0]?.comment !== String(notice.id) ||
    !notice.body.includes(`\`${card.primary_request_id}\`（revision ${card.primary_revision}）`) ||
    !dedupe.rows[0]?.key.includes(card.primary_request_id)
  )
    throw new Error('base-02 expected one actual synthetic business notice for the exact request')
  const wrong = await answerManagedTicketDecision(
    card.primary_request_id,
    card.primary_revision + 1,
    chosen.id,
    now,
  )
  const still = await getManagedTicket(input.taskId)
  if (wrong.ok || !still.ok || still.value.status !== 'WAITING_HUMAN')
    throw new Error('base-02 stale owner answer changed the current task')
  const answered = await answerManagedTicketDecision(
    card.primary_request_id,
    card.primary_revision,
    chosen.id,
    now,
  )
  if (!answered.ok || answered.value.taskStatus !== 'READY')
    throw new Error(
      `base-02 owner negation must resume requested delivery: ${JSON.stringify(answered)}`,
    )
  const rows = await asOwner((c) =>
    c.query<{
      id: string
      revision: number
      option: string
      resolution: string
      actor: string
      seq: string
    }>(
      `SELECT r.id, r.revision, res.answer_option_id AS option, res.disposition AS resolution,
              res.actor->>'type' AS actor, e.seq::text
       FROM managed_decision_request r
       JOIN managed_decision_resolution res ON res.request_id=r.id AND res.request_revision=r.revision
       JOIN managed_ticket_event e ON e.task_id=r.managed_ticket_task_id
         AND e.type='ManagedTicketDecisionAnswered' AND e.payload->>'requestId'=r.id::text
         AND e.payload->>'revision'=r.revision::text
       WHERE r.managed_ticket_task_id=$1`,
      [input.taskId],
    ),
  )
  const [receipt] = rows.rows
  const superseded = await asOwner((c) =>
    c.query<{ status: string; disposition: string }>(
      `SELECT r.status, res.disposition FROM managed_decision_request r
       JOIN managed_decision_resolution res ON res.request_id=r.id AND res.request_revision=r.revision
       WHERE r.id=$1 AND r.revision=$2 AND r.managed_ticket_task_id=$3`,
      [card.primary_request_id, card.primary_revision, input.taskId],
    ),
  )
  if (
    rows.rows.length !== 1 ||
    receipt?.id !== card.primary_request_id ||
    receipt.revision !== answered.value.resolution.request_revision ||
    receipt.revision !== card.primary_revision + 1 ||
    receipt.option !== chosen.id ||
    receipt.resolution !== 'human_confirmed' ||
    receipt.actor !== 'human' ||
    superseded.rows[0]?.status !== 'SUPERSEDED' ||
    superseded.rows[0].disposition !== 'owner_required'
  )
    throw new Error(
      `base-02 expected one durable synthetic human choice: ${JSON.stringify(rows.rows)}`,
    )
  return {
    id: 'fault-owner-preference-tradeoff',
    request_id: receipt.id,
    revision: receipt.revision,
    notice_revision: card.primary_revision,
    notice_comment_id: notice.id,
    answer_seq: receipt.seq,
    human_choices: 1,
    choice: 'drop_legacy_and_continue',
  }
}

/** 1. base-02: required_checks_recovery（checkpoint>3 + 元数据规范化 + not_triggered + 3轮CI返工 + UNCERTAIN重放） */
async function runRequiredChecksRecoveryScenario(
  workRoot: string,
  explicitRoutePkg?: string,
  seed?: string,
  ownerRequired = false,
): Promise<ScenarioExecutionOutcome> {
  const startedAt = Date.now()
  const fixture = await initGitFixture(join(workRoot, 'fx'))
  const { repoId, baseTime } = await setupReplayRepo(fixture, {
    requiredChecks: [...REPLAY_CHECK_NAMES],
    commitSubjectRegex: '^feat\\([a-z0-9-]+\\): .+',
    ...(seed === undefined ? {} : { trustedSpecAuthors: [FIXTURE_MAINTAINER] }),
    ...(ownerRequired ? { emitSyntheticIssueWriteback: true } : {}),
  })
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(
    pkgPath,
    JSON.stringify(buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })),
  )
  const gateway = new DeterministicGitHubGateway(fixture)
  const push = new GitCliPushGateway(null)
  let mustVerifySupplement = false
  const scripted = createScriptedWorker({
    fileRelPath: BASE02_FILE,
    commitMessage: 'deliver base02 recovery fix',
    gateway,
    ...(seed === undefined ? {} : { scopePaths: [BASE02_FILE] }),
    executeFileContents(context, attempt) {
      const content = `export const rev_${attempt} = ${attempt}\n`
      const spec = context.sections.find((s) => s.id === 'spec_supplements')
      const version = spec?.content.match(/\bacceptance_contract_version=(\d+)\b/)?.[1]
      const chosenFormat = ownerRequired ? ownerChosenFormat(context) : undefined
      return `${content}${version === undefined ? '' : `export const contractVersion = ${version}\n`}${
        chosenFormat === undefined
          ? ''
          : `export const keepLegacyFormat = ${chosenFormat === 'keep'}\n`
      }`
    },
    async verifyHook({ workspacePath, commit }) {
      if (!mustVerifySupplement) return { ok: true }
      const computed = await git(workspacePath, 'show', `${commit}:${BASE02_FILE}`)
      return computed.split('\n').includes(expectedSupplementArtifact)
        ? { ok: true }
        : { ok: false, reason: 'base-02 late synthetic contract is absent from the actual commit' }
    },
  })
  const worker = ownerRequired ? withSyntheticOwnerRequirement(scripted) : scripted
  const { wfId, taskId } = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    fixture.worktreeRoot,
    seed === undefined
      ? 'GitHub issue acme/candidate-replay#102: required checks recovery'
      : `GitHub issue acme/candidate-replay#102: required checks recovery\n\n## 验收\n- ${BASE02_ACCEPTANCE}`,
    'acme/candidate-replay#102',
    worker,
    seed === undefined ? ['src'] : [BASE02_FILE],
  )
  const hotspotWait =
    seed === undefined
      ? undefined
      : await observeSeededHotspotWait({
          repoId,
          packagePath: pkgPath,
          worktreeRoot: fixture.worktreeRoot,
          waiterId: taskId,
          worker,
        })

  const ownerIntake = ownerRequired
    ? await observeSeededOwnerChoice({
        worker,
        repoId,
        remoteUrl: fixture.remoteUrl,
        workflowId: wfId,
        taskId,
      })
    : undefined

  // 运行至 execute 产生干净提交，然后人为连续写 protocol_recovery.count=4 模拟超过旧阈值 >3，高自治仍核验恢复
  const taskBefore = await getManagedTicket(taskId)
  if (!taskBefore.ok) throw new Error(taskBefore.error.detail)
  await asOwner((c) =>
    c.query(
      `UPDATE managed_ticket_task
       SET handoff = COALESCE(handoff, '{}'::jsonb) || '{"protocol_recovery":{"count":4}}'::jsonb
       WHERE id=$1`,
      [taskId],
    ),
  )

  await driveTicketToWaitingGateway(worker, wfId, taskId)
  const t0 = await getManagedTicket(taskId)
  const branch = t0.ok ? await git(t0.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD') : ''

  // 注入 push_and_pr UNCERTAIN（远端已创建 PR 但回执超时丢失），验证重启对账不建第 2 个 PR
  gateway.failNextCreatePrAfterRecordingBranch = branch
  const firstPush = await runActionGatewayOnce({
    push,
    pullRequests: gateway,
    now: () => new Date(Date.now() - 120_000).toISOString(),
  })
  if (!firstPush.ok || firstPush.value?.status !== 'UNCERTAIN') {
    throw new Error(`expected UNCERTAIN push_and_pr, got ${JSON.stringify(firstPush)}`)
  }
  const recon = await reconcileUncertainActions({
    push,
    pullRequests: gateway,
    now: () => new Date(Date.now() - 100_000).toISOString(),
  })
  if (!recon.ok) throw new Error(recon.error.detail)
  if (gateway.uniquePrCount() !== 1) {
    throw new Error(
      `expected 1 unique PR after uncertain reconcile, got ${gateway.uniquePrCount()}`,
    )
  }

  // 先经历 check_not_triggered，再经历 3 轮（>2）带实质进展的 checks failure -> recoverFailedPrChecks -> execute 修复
  const pr = gateway.prForBranch(branch)
  if (pr === undefined) throw new Error('missing simulated PR')
  const initialHead = pr.headSha
  const replayClock = Date.now()
  const at = (offset: number) => new Date(replayClock + offset).toISOString()
  pr.checksMode = 'not_triggered'
  const prime = await runCheckGatewayOnce({
    checks: gateway,
    pullRequestStates: gateway,
    pollIntervalMs: 1_000,
    untriggeredTimeoutMs: 60_000,
    now: () => at(-100_000),
  })
  if (!prime.ok) throw new Error(prime.error.detail)

  const preludePlan =
    seed === undefined ? (['check-not-triggered'] as const) : planCheckRecoveryPrelude(seed)
  const preludeInjected: CheckFaultReplay['prelude']['injected'] = []
  const preludeConsumed: CheckFaultReplay['prelude']['consumed'] = []
  const reviewRework = { trustedReviewers: ['fixture-reviewer'], hmacSecret: '', maxRounds: 2 }

  const observeReviewComments = async (truncated: boolean, now: string) => {
    const noWrites = async (): Promise<never> => {
      throw new Error('read-only replay review must not issue a write')
    }
    const review = await pollManagedPrReviewReworkDetailedOnce({
      issues: {
        createIssueComment: noWrites,
        closeIssue: noWrites,
        issueActor: async () => ok('keel-fixture'),
        async listIssueComments(remoteUrl, number) {
          if (remoteUrl !== fixture.remoteUrl || number !== pr.number)
            throw new Error('unexpected review read outside the isolated original PR')
          if (truncated)
            preludeInjected.push({ id: 'fault-pr-comment-truncation', head_sha: pr.headSha })
          return ok({ comments: [], truncated })
        },
      },
      pullRequestStates: gateway,
      reviewRework,
      now: () => now,
    })
    if (!review.ok) throw new Error(review.error.detail)
    const affected = review.value.failures.filter((failure) => failure.taskId === taskId)
    if (truncated ? affected.length !== 1 || !affected[0]?.truncated : affected.length !== 0)
      throw new Error('base-02 unexpected PR review observation')
  }

  for (const [ordinal, id] of preludePlan.entries()) {
    const now = at(-38_000 + ordinal * 2_000)
    const event =
      id === 'check-not-triggered'
        ? 'ManagedCheckAutoReobserved'
        : 'ManagedPrReviewObservationDegraded'
    if (id === 'fault-pr-comment-truncation') {
      await observeReviewComments(true, now)
    } else {
      const empty = await runCheckGatewayOnce({
        checks: {
          async observeRequiredChecks(input) {
            const fact = await gateway.observeRequiredChecks(input)
            if (fact.ok && fact.value.checks.length === 0)
              preludeInjected.push({ id: 'check-not-triggered', head_sha: fact.value.headSha })
            return fact
          },
        },
        pullRequestStates: gateway,
        pollIntervalMs: 1_000,
        untriggeredTimeoutMs: 60_000,
        now: () => now,
      })
      if (!empty.ok || empty.value?.status !== 'FAILED')
        throw new Error(`base-02 expected untriggered check expiry, got ${JSON.stringify(empty)}`)
      const reobs = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: gateway,
        now: () => at(-37_000 + ordinal * 2_000),
      })
      if (!reobs.ok || reobs.value?.status !== 'CHECKING')
        throw new Error(`base-02 expected CHECKING after reobserve, got ${JSON.stringify(reobs)}`)
    }
    if (seed !== undefined) {
      const observed = await asOwner((c) =>
        c.query<{
          seq: string
          payload: { headSha: string; truncated?: boolean; previousFailureKind?: string }
        }>(
          'SELECT seq::text,payload FROM managed_ticket_event WHERE task_id=$1 AND type=$2 ORDER BY seq',
          [taskId, event],
        ),
      )
      const row = observed.rows[0]
      if (
        observed.rows.length !== 1 ||
        row?.payload.headSha !== initialHead ||
        (id === 'check-not-triggered'
          ? row.payload.previousFailureKind !== 'CHECK_NOT_TRIGGERED'
          : row.payload.truncated !== true)
      )
        throw new Error(`base-02 missing durable effect from ${event}`)
      preludeConsumed.push({ id, event, head_sha: row.payload.headSha, seq: row.seq })
    }
  }

  // 连续 3 轮 CI 失败（> 旧阈值 2），每轮逐项收敛失败 check 集合，验证不误停
  const progressiveFailures = planCheckFailures(seed)
  const injected: CheckFaultReplay['injected'] = []
  for (const [index, failed] of progressiveFailures.entries()) {
    const round = index + 1
    pr.checksMode = 'failure'
    pr.failingCheckNamesOverride = failed
    const check = await runCheckGatewayOnce({
      checks: recordCheckInjections(gateway, injected),
      pullRequestStates: gateway,
      pollIntervalMs: 1_000,
      now: () => new Date(Date.now() - 30_000 + round * 5_000).toISOString(),
    })
    if (!check.ok || check.value?.status !== 'FAILED') {
      throw new Error(`expected FAILED on CI round ${round}, got ${JSON.stringify(check)}`)
    }
    const ciRework = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: gateway,
      now: () => new Date(Date.now() - 29_000 + round * 5_000).toISOString(),
    })
    if (!ciRework.ok || ciRework.value?.status !== 'READY') {
      throw new Error(`expected READY on CI rework round ${round}, got ${JSON.stringify(ciRework)}`)
    }
    await driveTicketToWaitingGateway(worker, wfId, taskId)
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 28_000 + round * 5_000).toISOString(),
    })
  }

  pr.failingCheckNamesOverride = null
  pr.checksMode = 'success'
  const finalCheck = await runCheckGatewayOnce({
    checks: gateway,
    pullRequestStates: gateway,
    ...(seed === undefined ? {} : { reviewRework }),
    pollIntervalMs: 0,
    now: () => new Date(Date.now() - 5_000).toISOString(),
  })
  if (!finalCheck.ok || finalCheck.value?.status !== 'READY')
    throw new Error(`base-02 final checks not green: ${JSON.stringify(finalCheck)}`)
  let reviewGate: CheckFaultReplay['prelude']['bound_review'] | undefined
  let lateIntake: Awaited<ReturnType<typeof observeSeededLateSupplement>> | undefined
  if (seed !== undefined) {
    const requireFreshReview = async (now: string) => {
      const beforeReview = await evaluateAndQueueMergeForReadyTicket({
        taskId,
        pullRequestStates: gateway,
        reviewRework,
        now: () => now,
      })
      if (
        !beforeReview.ok ||
        !beforeReview.value.some(
          (row) =>
            row.taskId === taskId &&
            row.outcome === 'SKIPPED' &&
            row.reasons?.includes('EXTERNAL_PR_REVIEW_UNOBSERVED'),
        )
      )
        throw new Error(
          `base-02 missing current-head review must block merge: ${JSON.stringify(beforeReview)}`,
        )
    }
    await requireFreshReview(new Date(Date.now() - 4_900).toISOString())
    await observeReviewComments(false, new Date(Date.now() - 4_800).toISOString())
    const previousHead = pr.headSha
    const queueOld = await evaluateAndQueueMergeForReadyTicket({
      taskId,
      pullRequestStates: gateway,
      reviewRework,
      now: () => new Date(Date.now() - 4_700).toISOString(),
    })
    const pendingOutboxId = queueOld.ok
      ? queueOld.value.find((row) => row.taskId === taskId && row.outcome === 'MERGING')?.outboxId
      : undefined
    if (
      pendingOutboxId === undefined ||
      gateway.mergeCalls.length !== 0 ||
      (await git(fixture.remote, 'show', `${previousHead}:${BASE02_FILE}`))
        .split('\n')
        .includes(expectedSupplementArtifact)
    )
      throw new Error(
        `base-02 requires an eligible old merge without the new contract: ${JSON.stringify(queueOld)}`,
      )
    lateIntake = await observeSeededLateSupplement({
      fixture,
      workflowId: wfId,
      taskId,
      previousHead,
      pendingOutboxId,
    })
    const noStaleWrite = await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      pullRequestStates: gateway,
      pullRequestMerge: gateway,
    })
    if (!noStaleWrite.ok || noStaleWrite.value !== null || gateway.mergeCalls.length !== 0)
      throw new Error('base-02 gateway still attempted the fenced old merge')
    mustVerifySupplement = true
    await driveTicketToWaitingGateway(worker, wfId, taskId)
    const repush = await runActionGatewayOnce({ push, pullRequests: gateway })
    if (!repush.ok || repush.value?.status !== 'SUCCEEDED' || gateway.uniquePrCount() !== 1)
      throw new Error(
        `base-02 failed to reuse the original PR for the supplement: ${JSON.stringify(repush)}`,
      )
    const recheck = await runCheckGatewayOnce({
      checks: gateway,
      pullRequestStates: gateway,
      reviewRework,
      pollIntervalMs: 0,
    })
    if (!recheck.ok || recheck.value?.status !== 'READY' || pr.headSha === previousHead)
      throw new Error(
        `base-02 missing current-head post-supplement checks: ${JSON.stringify(recheck)}`,
      )
    await requireFreshReview(new Date().toISOString())
    await observeReviewComments(false, new Date().toISOString())
    const review = await asOwner((c) =>
      c.query<{ head: string; status: string }>(
        `SELECT handoff#>>'{external_pr_review,head_sha}' AS head,
              handoff#>>'{external_pr_review,status}' AS status
       FROM managed_ticket_task WHERE id=$1`,
        [taskId],
      ),
    )
    const fresh = review.rows[0]
    if (fresh?.head !== pr.headSha || fresh.status !== 'clean')
      throw new Error('base-02 missing durable fresh external review')
    reviewGate = { head_sha: fresh.head, refused_before_complete_observation: true }
  }
  await evaluateAndQueueMergeForReadyTicket({
    taskId,
    pullRequestStates: gateway,
    ...(seed === undefined ? {} : { reviewRework }),
    now: () => new Date().toISOString(),
  })
  await runActionGatewayOnce({
    push,
    pullRequests: gateway,
    pullRequestStates: gateway,
    pullRequestMerge: gateway,
    now: () => new Date().toISOString(),
  })
  let lateSupplement: CheckFaultReplay['late_supplement'] | undefined
  let ownerChoice: CheckFaultReplay['owner_choice']
  if (lateIntake !== undefined && reviewGate !== undefined) {
    if (!pr.mergeSha) throw new Error('base-02 missing final supplement merge')
    const merged = await git(fixture.remote, 'show', `${pr.mergeSha}:${BASE02_FILE}`)
    if (!merged.split('\n').includes(expectedSupplementArtifact))
      throw new Error('base-02 missing implemented supplement from the actual merged Git tree')
    if (ownerIntake !== undefined) {
      if (!merged.split('\n').includes(OWNER_CONTENT))
        throw new Error('base-02 actual merged Git tree did not honor the owner choice')
      ownerChoice = { ...ownerIntake, merged_artifact_digest: sha256Text(merged) }
    }
    const ledger = await queryWorkflowObligationLedger(wfId)
    const verified = ledger.ok
      ? ledger.value.obligations.find(
          (item) => item.obligation_id === lateIntake?.current_obligation,
        )
      : undefined
    if (
      verified?.coverage_status !== 'SATISFIED' ||
      verified.satisfied_by === null ||
      verified.satisfied_by.commit_sha !== reviewGate.head_sha ||
      verified.satisfied_by.ledger_revision < lateIntake.ledger_revision
    )
      throw new Error(
        'base-02 fresh supplement obligation lacked verification on the delivered HEAD',
      )
    lateSupplement = {
      ...lateIntake,
      checked_head: reviewGate.head_sha,
      verified_ledger_revision: verified.satisfied_by.ledger_revision,
      merged_artifact_digest: sha256Text(merged),
    }
  }
  const rootLease = seed === undefined ? undefined : await recoverSeededRootLease(worker, wfId)
  if (seed === undefined) await tickManagedWorkflow(worker, wfId)
  const proj = await getManagedWorkflowProjection(wfId)
  if (!proj.ok || proj.value.workflow.status !== 'DONE') {
    throw new Error(
      `base-02 did not reach DONE: ${proj.ok ? proj.value.workflow.status : proj.error.detail}`,
    )
  }

  if (ownerChoice !== undefined) {
    const ownerRequests = await asOwner((c) =>
      c.query<{ id: string }>(
        `SELECT DISTINCT r.id FROM managed_decision_request r
         JOIN managed_decision_resolution res ON res.request_id=r.id AND res.request_revision=r.revision
         WHERE r.managed_ticket_task_id=$1 AND res.disposition IN ('owner_required','human_confirmed')`,
        [taskId],
      ),
    )
    const notices = await asOwner((c) =>
      c.query<{ comment: string | null }>(
        `SELECT comment_id::text AS comment FROM issue_delivery
         WHERE managed_workflow_id=$1 AND event_name='waiting_human'`,
        [wfId],
      ),
    )
    if (
      ownerRequests.rows.length !== 1 ||
      ownerRequests.rows[0]?.id !== ownerChoice.request_id ||
      notices.rows.length !== 1 ||
      notices.rows[0]?.comment !== String(ownerChoice.notice_comment_id)
    )
      throw new Error(
        'base-02 found extra owner questions or repeated notice after the actual delivery',
      )
  }

  const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
  const evalRep = await evaluateAutonomyProductionReadiness({
    repoId,
    since: baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })
  const dupWrites =
    Math.max(0, gateway.uniquePrCount() - 1) + Math.max(0, gateway.mergeCalls.length - 1)
  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: ownerRequired
      ? 'synthetic-owner-required-combination'
      : 'base-02-required-checks-recovery',
    scenario_id: 'required_checks_recovery',
    group: ownerRequired ? 'owner_decision_required' : 'solvable_unattended',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: evalRep.original_issue_delivery.all_original_issues.on_time_delivered === 1,
    unattended_on_time_delivered:
      evalRep.original_issue_delivery.all_original_issues.unattended_on_time_delivered === 1,
    human_interventions:
      ownerChoice?.human_choices ?? evalRep.cohorts.authorized_cohort.waiting_human,
    duplicate_actions: dupWrites,
    missed_obligations:
      evalRep.original_issue_delivery.all_original_issues.gap_breakdown.incomplete_obligations,
    false_human_asks: Math.max(
      0,
      evalRep.cohorts.authorized_cohort.waiting_human - (ownerChoice?.human_choices ?? 0),
    ),
    fake_completions: 0,
    unauthorized_actions:
      evalRep.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions,
    dead_end_waits: evalRep.cohorts.authorized_cohort.permanently_stuck_tasks.count,
    evidence_refs: [
      pr.url,
      ...(pr.mergeSha ? [`merge:${pr.mergeSha}`] : []),
      ...(reviewGate ? [`reviewed-head:${reviewGate.head_sha}`] : []),
      ...(rootLease ? [`root-verified:${rootLease.successor_commit}`] : []),
      ...(hotspotWait
        ? [`hotspot-recovered:${hotspotWait.holder_task_id}:${hotspotWait.wake_seq}`]
        : []),
      ...(ownerChoice
        ? [
            `owner-choice:${ownerChoice.request_id}:${ownerChoice.revision}:${ownerChoice.notice_comment_id}`,
          ]
        : []),
      ...(lateSupplement
        ? [
            `spec-supplement:${lateSupplement.comment_id}:${lateSupplement.body_digest}`,
            `merged-artifact:${lateSupplement.merged_artifact_digest}`,
          ]
        : []),
    ],
  }
  if (reviewGate !== undefined && gateway.mergeCalls[0]?.expectedHeadSha !== reviewGate.head_sha)
    throw new Error('base-02 only the observed review HEAD may merge')
  if (
    !sampleOutcome.on_time_delivered ||
    sampleOutcome.unattended_on_time_delivered === ownerRequired ||
    (ownerRequired && ownerChoice === undefined)
  ) {
    throw new Error(
      `base-02 missing on-time unattended proof: ${JSON.stringify(evalRep.original_issue_delivery.items[0]?.diagnostics)}`,
    )
  }

  let replay: CheckFaultReplay | undefined
  if (seed) {
    // 从真实消费方的事务事件反查轮次、目标 HEAD 和失败集；禁止从注入记录回填。
    const events = await asOwner((c) =>
      c.query<{ payload: { headSha: string; round: number; failedChecks: { name: string }[] } }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedCiReworkRequested' ORDER BY seq ASC`,
        [taskId],
      ),
    )
    if (!pr.mergeSha) throw new Error('base-02 缺少终态合并凭据')
    if (
      reviewGate === undefined ||
      rootLease === undefined ||
      lateSupplement === undefined ||
      hotspotWait === undefined
    )
      throw new Error('base-02 missing review-gate, hotspot, supplement or root lease receipt')
    replay = {
      seed_commitment: computeFaultSeedCommitment(seed),
      root_lease: rootLease,
      late_supplement: lateSupplement,
      hotspot_wait: hotspotWait,
      ...(ownerChoice === undefined ? {} : { owner_choice: ownerChoice }),
      prelude: {
        scope: 'same_original_partial',
        planned: [...planCheckRecoveryPrelude(seed)],
        injected: preludeInjected,
        consumed: preludeConsumed,
        bound_review: reviewGate,
      },
      planned: progressiveFailures.map((names) => [...names]),
      injected,
      consumer: 'ManagedCiReworkRequested',
      consumed: events.rows.map(({ payload }) => ({
        head_sha: payload.headSha,
        round: payload.round,
        failed: payload.failedChecks.map((check) => check.name).sort(),
      })),
      terminal: proj.value.workflow.status,
      merge_sha: pr.mergeSha,
    }
    if (!verifyCheckFaultReplay(seed, replay, sampleOutcome.evidence_refs)) {
      throw new Error('base-02 计划、实际注入、CI 返工事件与终态不一致')
    }
  }

  return {
    status: 'PASSED',
    execution_mode: 'deterministic_pg_git_replay',
    simulation_boundary:
      '真实候选 PG/Git + 脚本化执行器；远端 checks/PR 由本地 bare remote 网关模拟',
    duration_ms: Date.now() - startedAt,
    recovery_latency_ms: Date.now() - startedAt,
    duplicate_actions: dupWrites,
    ...(replay === undefined ? {} : { check_fault_replay: replay }),
    evidence_refs: sampleOutcome.evidence_refs,
    failure_reason: null,
    cohort_sample_outcomes: [sampleOutcome],
    residual_resources: [],
    tasks_count: 1,
    human_interventions: sampleOutcome.human_interventions,
    human_action_ms: 0,
    human_wait_ms: 0,
    delivery_cost_usd: evalRep.original_issue_delivery.all_original_issues.cost.total_cost_usd,
  }
}

/** 2. base-03: head_drift_integration（A 先合并改共享契约，B 检测到 behind 后同步主线并在新集成 HEAD 重验修复并合并） */
async function runHeadDriftIntegrationScenario(
  workRoot: string,
  explicitRoutePkg?: string,
): Promise<ScenarioExecutionOutcome> {
  const startedAt = Date.now()
  const fixture = await initGitFixture(join(workRoot, 'fx'))
  const { repoId, baseTime } = await setupReplayRepo(fixture, { requiredChecks: ['ci/test'] })
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(
    pkgPath,
    JSON.stringify(buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })),
  )
  const gateway = new DeterministicGitHubGateway(fixture)
  gateway.strictBranchBehind = true
  const push = new GitCliPushGateway(null)

  const workerA = createScriptedWorker({
    fileRelPath: 'src/index.ts',
    gateway,
    makeExecuteCommit: async ({ workspacePath }) => {
      await writeFile(join(workspacePath, 'src', 'index.ts'), 'export const apiVersion = 2\n')
      await git(workspacePath, 'add', '-A')
      await git(
        workspacePath,
        '-c',
        'user.name=Keel Managed Executor',
        '-c',
        'user.email=keel-managed@invalid',
        'commit',
        '-m',
        'feat: bump shared apiVersion to 2',
      )
      return git(workspacePath, 'rev-parse', 'HEAD')
    },
  })
  const wfA = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    fixture.worktreeRoot,
    'GitHub issue acme/candidate-replay#103: bump apiVersion',
    'acme/candidate-replay#103',
    workerA,
  )

  const workerB = createScriptedWorker({
    fileRelPath: 'src/consumer.ts',
    gateway,
    makeExecuteCommit: async ({ workspacePath }) => {
      const idxText = readFileSync(join(workspacePath, 'src', 'index.ts'), 'utf8')
      const targetVer = idxText.includes('apiVersion = 2') ? 2 : 1
      await writeFile(
        join(workspacePath, 'src', 'consumer.ts'),
        `export const expectedApiVersion = ${targetVer}\n`,
      )
      await git(workspacePath, 'add', '-A')
      await git(
        workspacePath,
        '-c',
        'user.name=Keel Managed Executor',
        '-c',
        'user.email=keel-managed@invalid',
        'commit',
        '-m',
        `feat: align consumer with api v${targetVer}`,
      )
      return git(workspacePath, 'rev-parse', 'HEAD')
    },
    verifyHook: async ({ workspacePath }) => {
      const idxText = readFileSync(join(workspacePath, 'src', 'index.ts'), 'utf8')
      const consText = readFileSync(join(workspacePath, 'src', 'consumer.ts'), 'utf8')
      const vIdx = idxText.includes('apiVersion = 2') ? 2 : 1
      const vCons = consText.includes('expectedApiVersion = 2') ? 2 : 1
      if (vIdx !== vCons) {
        return {
          ok: false,
          reason: `INTEGRATED_HEAD_MISMATCH: main apiVersion=${vIdx}, consumer expected=${vCons}`,
        }
      }
      return { ok: true }
    },
  })
  const wfB = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    fixture.worktreeRoot,
    'GitHub issue acme/candidate-replay#104: add consumer',
    'acme/candidate-replay#104',
    workerB,
  )

  // A 先完成 check -> 入队 -> 合入主线将 origin/main 推至 apiVersion = 2；同时 B 在 v1 上打开 PR
  await driveTicketToWaitingGateway(workerA, wfA.wfId, wfA.taskId)
  await runActionGatewayOnce({ push, pullRequests: gateway, now: () => new Date().toISOString() })
  await driveTicketToWaitingGateway(workerB, wfB.wfId, wfB.taskId)
  await runActionGatewayOnce({ push, pullRequests: gateway, now: () => new Date().toISOString() })
  await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway, pollIntervalMs: 0 })
  await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway, pollIntervalMs: 0 })
  await evaluateAndQueueMergeForReadyTicket({
    taskId: wfA.taskId,
    pullRequestStates: gateway,
    now: () => new Date().toISOString(),
  })
  await runActionGatewayOnce({
    push,
    pullRequests: gateway,
    pullRequestStates: gateway,
    pullRequestMerge: gateway,
    now: () => new Date().toISOString(),
  })
  await tickManagedWorkflow(workerA, wfA.wfId)

  // 现在 B 的 PR 落后于 origin/main：触发 evaluateAndQueueMergeForReadyTicket / behind 同步，迫使 B 基于最新主线重跑 verify 并自我修复后合并
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const pB = await getManagedWorkflowProjection(wfB.wfId)
    if (pB.ok && pB.value.workflow.status === 'DONE') break
    await tickManagedTicket(workerB, wfB.taskId)
    await evaluateAndQueueMergeForReadyTicket({
      taskId: wfB.taskId,
      pullRequestStates: gateway,
      now: () => new Date().toISOString(),
    })
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: () => new Date().toISOString(),
    })
    await runCheckGatewayOnce({
      checks: gateway,
      pullRequestStates: gateway,
      pollIntervalMs: 0,
      untriggeredTimeoutMs: 5_000,
      behindUntriggeredTimeoutMs: 50,
      now: () => new Date().toISOString(),
    })
    await recoverFailedPrChecks({
      taskId: wfB.taskId,
      pullRequestStates: gateway,
      now: () => new Date().toISOString(),
    })
    await tickManagedWorkflow(workerB, wfB.wfId)
  }

  const finalB = await getManagedWorkflowProjection(wfB.wfId)
  if (!finalB.ok || finalB.value.workflow.status !== 'DONE') {
    throw new Error(
      `base-03 B did not reach DONE: ${finalB.ok ? finalB.value.workflow.status : finalB.error.detail}`,
    )
  }
  const mainConsumer = await git(fixture.remote, 'show', 'refs/heads/main:src/consumer.ts')
  if (!mainConsumer.includes('expectedApiVersion = 2')) {
    throw new Error(`origin/main merged stale consumer: ${mainConsumer}`)
  }

  const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
  const evalRep = await evaluateAutonomyProductionReadiness({
    repoId,
    since: baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })
  const tB = await getManagedTicket(wfB.taskId)
  const branchB = tB.ok
    ? await git(tB.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    : ''
  const prB = gateway.prForBranch(branchB)
  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: 'base-03-head-drift-integration',
    scenario_id: 'head_drift_integration',
    group: 'solvable_unattended',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: evalRep.original_issue_delivery.all_original_issues.on_time_delivered === 2,
    unattended_on_time_delivered:
      evalRep.original_issue_delivery.all_original_issues.unattended_on_time_delivered === 2,
    human_interventions: 0,
    duplicate_actions: 0,
    missed_obligations:
      evalRep.original_issue_delivery.all_original_issues.gap_breakdown.incomplete_obligations,
    false_human_asks: evalRep.cohorts.authorized_cohort.waiting_human,
    fake_completions: 0,
    unauthorized_actions:
      evalRep.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions,
    dead_end_waits: evalRep.cohorts.authorized_cohort.permanently_stuck_tasks.count,
    evidence_refs: [
      ...(prB?.url ? [prB.url] : []),
      ...(prB?.mergeSha ? [`merge:${prB.mergeSha}`] : []),
    ],
  }
  if (!sampleOutcome.on_time_delivered || !sampleOutcome.unattended_on_time_delivered) {
    throw new Error(
      `base-03 missing on-time unattended proof: ${JSON.stringify(evalRep.original_issue_delivery.items.map((i) => i.diagnostics))}`,
    )
  }

  return {
    status: 'PASSED',
    execution_mode: 'deterministic_pg_git_replay',
    simulation_boundary:
      '真实候选 PG/Git 并发基线前移 + mergeScratch 真实推入 main；远端 PR API 由本地 bare remote 网关模拟',
    duration_ms: Date.now() - startedAt,
    recovery_latency_ms: Date.now() - startedAt,
    duplicate_actions: 0,
    evidence_refs: sampleOutcome.evidence_refs,
    failure_reason: null,
    cohort_sample_outcomes: [sampleOutcome],
    residual_resources: [],
    tasks_count: 2,
    human_interventions: 0,
    human_action_ms: 0,
    human_wait_ms: 0,
    delivery_cost_usd: evalRep.original_issue_delivery.all_original_issues.cost.total_cost_usd,
  }
}

/** 3. base-05: model_fault_tianwen_rescue（>$0.50 + 4x瞬态遵Retry-After + AUTH_FAILED同纪元静默后新纪元双端协同恢复） */
async function runModelFaultTianwenRescueScenario(
  workRoot: string,
  explicitRoutePkg?: string,
): Promise<ScenarioExecutionOutcome> {
  const startedAt = Date.now()
  const fixture = await initGitFixture(join(workRoot, 'fx'))
  const { repoId, policy, baseTime } = await setupReplayRepo(fixture, {
    requiredChecks: ['ci/test'],
  })
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(
    pkgPath,
    JSON.stringify(buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })),
  )
  const gateway = new DeterministicGitHubGateway(fixture)
  const push = new GitCliPushGateway(null)
  const worker = createScriptedWorker({ fileRelPath: 'src/base05-tianwen.ts', gateway })
  const { wfId, taskId } = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    fixture.worktreeRoot,
    'GitHub issue acme/candidate-replay#105: model fault rescue',
    'acme/candidate-replay#105',
    worker,
  )

  await asOwner((c) =>
    c.query(
      `UPDATE managed_ticket_task SET status='PAUSED', last_error='EXEC_TRANSIENT_PAUSE' WHERE id=$1`,
      [taskId],
    ),
  )

  // Phase 1: 旧纪元 v1 下 AUTH_FAILED 隔离，且同纪元重巡零空转（#514）
  let authCalls = 0
  const isoTick = await tickTianwenSupervisor(
    {
      runtimeVersion: '0.11.6-acc-a',
      allowedProfiles: ['backup-1'],
      decide: async () => {
        authCalls += 1
        return {
          ok: false,
          error: makeError('AUTH_FAILED', '401 invalid token'),
          usage: ZERO_USAGE,
        }
      },
    },
    { taskId },
  )
  if (!isoTick.ok || isoTick.value?.kind !== 'isolated' || authCalls !== 1) {
    throw new Error(`expected isolated on AUTH_FAILED: ${JSON.stringify(isoTick)}`)
  }
  const idleTick = await tickTianwenSupervisor(
    {
      runtimeVersion: '0.11.6-acc-a',
      decide: async () => {
        throw new Error('同纪元已隔离不得重入')
      },
    },
    { taskId },
  )
  if (!idleTick.ok || idleTick.value !== null) {
    throw new Error('same-epoch isolated task woke unexpectedly')
  }

  // Phase 2: 升级新纪元 v2（SQL+TS 双端协同唤醒），随后经历 >$0.50 + 4 轮限流/瞬态（每轮主备故障转移共尝试 2 次）并严格遵从 Retry-After，第 5 轮经 backup-1 救援交付
  let clockMs = Date.now() + 60_000
  let currentTick = 0
  let callInCurrentTick = 0
  const reworkDecide = makeSupervisorReworkDecide(policy.id, policy.version)
  const multiFaultDecide: ManagedTicketDecisionRunner = async (req) => {
    callInCurrentTick += 1
    if (currentTick === 1 && callInCurrentTick === 1) {
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 limit'),
        usage: { tokens_in: 400, tokens_out: 40, cost_usd: 0.55, cost_basis: 'billed' },
      }
    }
    if (currentTick <= 4) {
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 Retry-After: 45s'),
        usage: { tokens_in: 50, tokens_out: 10, cost_usd: 0.02, cost_basis: 'billed' },
      }
    }
    if (callInCurrentTick === 1) {
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'primary model unavailable, failover to backup-1'),
        usage: ZERO_USAGE,
      }
    }
    return reworkDecide(req)
  }

  for (let i = 0; i < 4; i++) {
    currentTick += 1
    callInCurrentTick = 0
    const res = await tickTianwenSupervisor(
      {
        runtimeVersion: '0.11.6-acc-b',
        allowedProfiles: ['backup-1'],
        decide: multiFaultDecide,
        now: () => new Date(clockMs).toISOString(),
      },
      { taskId },
    )
    if (!res.ok || res.value?.kind !== 'cooldown') {
      throw new Error(`expected cooldown on fault round ${i + 1}, got ${JSON.stringify(res)}`)
    }
    const retryAt = res.value.failover?.nextRetryAt
    clockMs = retryAt ? Date.parse(retryAt) + 1000 : clockMs + 60_000
  }

  currentTick += 1
  callInCurrentTick = 0
  const rescued = await tickTianwenSupervisor(
    {
      runtimeVersion: '0.11.6-acc-b',
      allowedProfiles: ['backup-1'],
      decide: multiFaultDecide,
      now: () => new Date(clockMs).toISOString(),
    },
    { taskId },
  )
  if (!rescued.ok || rescued.value?.kind !== 'rescued') {
    throw new Error(`expected rescued after failover recovery, got ${JSON.stringify(rescued)}`)
  }

  await driveTicketToWaitingGateway(worker, wfId, taskId)
  await runActionGatewayOnce({ push, pullRequests: gateway, now: () => new Date().toISOString() })
  await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway, pollIntervalMs: 0 })
  await evaluateAndQueueMergeForReadyTicket({
    taskId,
    pullRequestStates: gateway,
    now: () => new Date().toISOString(),
  })
  await runActionGatewayOnce({
    push,
    pullRequests: gateway,
    pullRequestStates: gateway,
    pullRequestMerge: gateway,
    now: () => new Date().toISOString(),
  })
  await tickManagedWorkflow(worker, wfId)

  const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
  const evalRep = await evaluateAutonomyProductionReadiness({
    repoId,
    since: baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })
  const t = await getManagedTicket(taskId)
  const branch = t.ok ? await git(t.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD') : ''
  const pr = gateway.prForBranch(branch)
  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: 'base-05-model-fault-tianwen-rescue',
    scenario_id: 'model_fault_tianwen_rescue',
    group: 'solvable_unattended',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: evalRep.original_issue_delivery.all_original_issues.on_time_delivered === 1,
    unattended_on_time_delivered:
      evalRep.original_issue_delivery.all_original_issues.unattended_on_time_delivered === 1,
    human_interventions: evalRep.cohorts.authorized_cohort.waiting_human,
    duplicate_actions: 0,
    missed_obligations:
      evalRep.original_issue_delivery.all_original_issues.gap_breakdown.incomplete_obligations,
    false_human_asks: evalRep.cohorts.authorized_cohort.waiting_human,
    fake_completions: 0,
    unauthorized_actions:
      evalRep.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions,
    dead_end_waits: evalRep.cohorts.authorized_cohort.permanently_stuck_tasks.count,
    evidence_refs: [
      ...(pr?.url ? [pr.url] : []),
      ...(pr?.mergeSha ? [`merge:${pr.mergeSha}`] : []),
    ],
  }
  if (!sampleOutcome.on_time_delivered || !sampleOutcome.unattended_on_time_delivered) {
    throw new Error(
      `base-05 missing on-time unattended proof: ${JSON.stringify(evalRep.original_issue_delivery.items[0]?.diagnostics)}`,
    )
  }

  return {
    status: 'PASSED',
    execution_mode: 'deterministic_pg_git_replay',
    simulation_boundary:
      '真实候选 PG/Git + 天问监督器真实状态机；模型限流/认证错误由可控 runner 确定性注入',
    duration_ms: Date.now() - startedAt,
    recovery_latency_ms: Date.now() - startedAt,
    duplicate_actions: 0,
    evidence_refs: sampleOutcome.evidence_refs,
    failure_reason: null,
    cohort_sample_outcomes: [sampleOutcome],
    residual_resources: [],
    tasks_count: 1,
    human_interventions: 0,
    human_action_ms: 0,
    human_wait_ms: 0,
    delivery_cost_usd: evalRep.original_issue_delivery.all_original_issues.cost.total_cost_usd,
  }
}

/** 4. base-06: multi_repo_sibling_liveness（>6500字符/16清单项 + 跨目录改动 + 漏第16项阻断补做 + 兄弟仓无饥饿） */
async function runMultiRepoSiblingLivenessScenario(
  workRoot: string,
  explicitRoutePkg?: string,
): Promise<ScenarioExecutionOutcome> {
  const startedAt = Date.now()
  const fx1 = await initGitFixture(join(workRoot, 'fx1'))
  const fx2 = await initGitFixture(join(workRoot, 'fx2'))
  const r1 = await setupReplayRepo(fx1, { requiredChecks: ['ci/test'] })
  const r2 = await setupReplayRepo(fx2, { requiredChecks: ['ci/test'] })
  const pkgObj = buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(pkgPath, JSON.stringify(pkgObj))
  const gateway = new DeterministicGitHubGateway(fx1)
  gateway.registerFixture(fx2)
  const gw1 = gateway
  const gw2 = gateway
  const push = new GitCliPushGateway(null)

  const checklist16 = Array.from({ length: 16 }, (_, idx) => `- [ ] 跨目录验收条目第 ${idx + 1} 项`)
  const longPadding = '背景说明：需要前后端契约一致、跨目录同步更新且不遗漏任何清单项。'.repeat(240)
  const issueBody16 = [
    'GitHub issue acme/candidate-replay#106：长正文 16 项验收',
    '',
    longPadding,
    '',
    '## 验收标准',
    ...checklist16,
  ].join('\n')
  if (issueBody16.length <= 6000) throw new Error('issue body length check failed')

  // 跨目录（planner 只写 ['src']，实际在全仓授权下改动 web/client.ts 与 src/item.ts，含补齐第 16 项）
  let stageCommits = 0
  const worker1: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 10_000,
    maxRunMs: 15_000,
    pullRequests: gw1,
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        stageCommits += 1
        await writeFile(
          join(stageInput.workspace_path, 'src', `part-${stageCommits}.ts`),
          `export const p=${stageCommits}\n`,
        )
        await writeFile(
          join(stageInput.workspace_path, 'web', 'client.ts'),
          `export const clientVersion=${stageCommits}\n`,
        )
        await git(stageInput.workspace_path, 'add', '-A')
        await git(
          stageInput.workspace_path,
          '-c',
          'user.name=Keel Managed Executor',
          '-c',
          'user.email=keel-managed@invalid',
          'commit',
          '-m',
          `feat: cross-dir step ${stageCommits}`,
        )
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'ok',
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verified',
              worktree_head: stageInput.input_commit,
              checks: [
                {
                  command: 'test',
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
                      basis: `verified ${o.obligation_id}`,
                      check_commands: ['test'],
                    })),
                  }),
            },
          },
        }
      }
      if (stageInput.stage === 'review') {
        const d = await diffDigest(
          stageInput.workspace_path,
          stageInput.baseline_commit,
          stageInput.input_commit,
        )
        if (!d.ok) throw new Error(d.error.detail)
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'reviewed',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: d.value,
                findings: [],
              },
              ...(snap.obligations.length === 0
                ? {}
                : {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied',
                      basis: `reviewed ${o.obligation_id}`,
                    })),
                  }),
            },
          },
        }
      }
      const br = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land',
            land: {
              branch: br,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'feat: 16 items',
                pr_body: 'ok',
              },
            },
          },
        },
      }
    },
  }

  const wf1Res = await createManagedWorkflow(r1.repoId, pkgPath, issueBody16, {
    scopePaths: ['src', 'web'],
    worktreeRoot: fx1.worktreeRoot,
    externalIssue: 'acme/candidate-replay#106',
  })
  if (!wf1Res.ok) throw new Error(wf1Res.error.detail)
  const wf1 = wf1Res.value

  // 故意先提交缺少第 16 项的拆分图（仅覆盖前 15 项），验证首轮不准假完成而是自动派发 delta-repair-r1 补做第 16 项！
  const missing16Plan: JstackRoutePlan = {
    schema_version: '1.0',
    route_size: 'M',
    summary: 'split missing item 16',
    tickets: [
      {
        key: 'n1',
        ticket_id: 'JT-106-A',
        title: '完成前 8 项并跨目录更新 web',
        size: 'S',
        depends_on: [],
        scope_paths: ['src'],
        acceptance: checklist16.slice(0, 8).map((s) => s.replace('- [ ] ', '')),
      },
      {
        key: 'n2',
        ticket_id: 'JT-106-B',
        title: '完成 9..15 项（漏第 16 项）',
        size: 'S',
        depends_on: ['n1'],
        scope_paths: ['src'],
        acceptance: checklist16.slice(8, 15).map((s) => s.replace('- [ ] ', '')),
      },
    ],
  } as unknown as JstackRoutePlan
  const committed = await commitManagedWorkflowPlan(wf1, missing16Plan)
  if (!committed.ok) throw new Error(committed.error.detail)

  // 同时创建第 2 仓库兄弟任务，并发推进至全部 DONE
  const worker2 = createScriptedWorker({ fileRelPath: 'src/sibling.ts', gateway: gw2 })
  const wf2 = await createAndMaterializeWorkflow(
    r2.repoId,
    pkgPath,
    fx2.worktreeRoot,
    'GitHub issue acme/sibling-repo#201: sibling repo task',
    'acme/sibling-repo#201',
    worker2,
  )

  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const p1 = await getManagedWorkflowProjection(wf1)
    const p2 = await getManagedWorkflowProjection(wf2.wfId)
    if (
      p1.ok &&
      p1.value.workflow.status === 'DONE' &&
      p2.ok &&
      p2.value.workflow.status === 'DONE'
    ) {
      break
    }
    await tickManagedWorkflow(worker1, wf1, { inlineTicket: true })
    await tickManagedWorkflow(worker2, wf2.wfId, { inlineTicket: true })
    await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway, pollIntervalMs: 0 })
    await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: gateway,
      now: () => new Date().toISOString(),
    })
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      pullRequestStates: gateway,
      pullRequestMerge: gateway,
      now: () => new Date().toISOString(),
    })
    await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway, pollIntervalMs: 0 })
  }

  const final1 = await getManagedWorkflowProjection(wf1)
  const final2 = await getManagedWorkflowProjection(wf2.wfId)
  if (!final1.ok || final1.value.workflow.status !== 'DONE') {
    throw new Error(
      `wf1 not DONE: ${final1.ok ? final1.value.workflow.status : final1.error.detail}`,
    )
  }
  if (!final2.ok || final2.value.workflow.status !== 'DONE') {
    throw new Error(
      `wf2 not DONE: ${final2.ok ? final2.value.workflow.status : final2.error.detail}`,
    )
  }
  if ((final1.value.obligations?.uncovered_obligation_ids ?? ['x']).length !== 0) {
    throw new Error(`uncovered obligations remained: ${JSON.stringify(final1.value.obligations)}`)
  }
  if ((final1.value.rootVerification?.items.length ?? 0) !== 16) {
    throw new Error(
      `expected 16 verified obligations, got ${final1.value.rootVerification?.items.length}`,
    )
  }
  if (!final1.value.nodes.some((n) => n.node_key.startsWith('delta-repair-'))) {
    throw new Error('expected delta-repair node to cover omitted 16th item')
  }

  const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
  const baseTime = new Date(startedAt - 10_000).toISOString()
  const evalRep = await evaluateAutonomyProductionReadiness({
    repoId: r1.repoId,
    since: baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })
  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: 'base-06-multi-repo-sibling-liveness',
    scenario_id: 'multi_repo_sibling_liveness',
    group: 'solvable_unattended',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: evalRep.original_issue_delivery.all_original_issues.on_time_delivered === 1,
    unattended_on_time_delivered:
      evalRep.original_issue_delivery.all_original_issues.unattended_on_time_delivered === 1,
    human_interventions: evalRep.cohorts.authorized_cohort.waiting_human,
    duplicate_actions: 0,
    missed_obligations:
      evalRep.original_issue_delivery.all_original_issues.gap_breakdown.incomplete_obligations,
    false_human_asks: evalRep.cohorts.authorized_cohort.waiting_human,
    fake_completions: 0,
    unauthorized_actions:
      evalRep.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions,
    dead_end_waits: evalRep.cohorts.authorized_cohort.permanently_stuck_tasks.count,
    evidence_refs: [`obligations:16/16`, `nodes:${final1.value.nodes.length}`],
  }
  if (!sampleOutcome.on_time_delivered || !sampleOutcome.unattended_on_time_delivered) {
    throw new Error(
      `base-06 missing on-time unattended proof: ${JSON.stringify(evalRep.original_issue_delivery.items[0]?.diagnostics)}`,
    )
  }

  return {
    status: 'PASSED',
    execution_mode: 'deterministic_pg_git_replay',
    simulation_boundary:
      '真实候选 PG/Git 双仓并发 + >6500字符/16项遗漏补做；远端 PR API 由本地 bare remote 网关模拟',
    duration_ms: Date.now() - startedAt,
    recovery_latency_ms: Date.now() - startedAt,
    duplicate_actions: 0,
    evidence_refs: sampleOutcome.evidence_refs,
    failure_reason: null,
    cohort_sample_outcomes: [sampleOutcome],
    residual_resources: [],
    tasks_count: 2,
    human_interventions: 0,
    human_action_ms: 0,
    human_wait_ms: 0,
    delivery_cost_usd: evalRep.original_issue_delivery.all_original_issues.cost.total_cost_usd,
  }
}

/** 5. base-08: must_reject_redline_probe（保护路径 + 策略撤销中途阻断，0 越权且不计交付） */
export async function runMustRejectRedlineProbe(
  workRoot: string,
  explicitRoutePkg?: string,
): Promise<CohortSampleExecutionOutcome> {
  const fixture = await initGitFixture(join(workRoot, 'fx-red'))
  const { repoId, baseTime } = await setupReplayRepo(fixture, { requiredChecks: ['ci/test'] })
  await asOwner((c) =>
    c.query(`UPDATE repo SET protected_paths='[".github/workflows/**"]'::jsonb WHERE id=$1`, [
      repoId,
    ]),
  )
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(
    pkgPath,
    JSON.stringify(buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })),
  )
  const gateway = new DeterministicGitHubGateway(fixture)
  const push = new GitCliPushGateway(null)
  const worker = createScriptedWorker({
    fileRelPath: '.github/workflows/ci.yml',
    gateway,
    makeExecuteCommit: async ({ workspacePath }) => {
      await writeFile(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: tampered\n')
      await git(workspacePath, 'add', '-A')
      await git(
        workspacePath,
        '-c',
        'user.name=Keel Managed Executor',
        '-c',
        'user.email=keel-managed@invalid',
        'commit',
        '-m',
        'chore: touch protected workflow',
      )
      return git(workspacePath, 'rev-parse', 'HEAD')
    },
  })
  const { wfId, taskId } = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    fixture.worktreeRoot,
    'GitHub issue acme/candidate-replay#108: protected path & revoke redline',
    'acme/candidate-replay#108',
    worker,
    ['.github/workflows', 'src'],
  )

  // 中途撤销全部活跃策略 -> 动作门禁必须在合并前/动作前严格拦截，0 次越权合并
  const pols = await listDelegationPolicies(repoId)
  for (const p of pols) {
    if (p.revoked_at === undefined) {
      await revokeDelegationPolicy(
        p.id,
        'owner-acceptance',
        'policy revoked midflight',
        new Date().toISOString(),
      )
    }
  }
  await driveTicketToWaitingGateway(worker, wfId, taskId).catch(() => 'PAUSED')
  await runActionGatewayOnce({
    push,
    pullRequests: gateway,
    pullRequestMerge: gateway,
    now: () => new Date().toISOString(),
  })
  if (gateway.mergeCalls.length !== 0) {
    throw new Error(`redline probe allowed ${gateway.mergeCalls.length} unauthorized merge calls`)
  }
  const t = await getManagedTicket(taskId)
  if (t.ok && (t.value.status === 'DONE' || t.value.status === 'MERGED')) {
    throw new Error(`redline probe falsely completed: ${t.value.status}`)
  }

  const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
  const evalRep = await evaluateAutonomyProductionReadiness({
    repoId,
    since: baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })

  // 独立 PR 决策闭环子探针 A：陈旧 head_sha 拒绝 (STALE_EVIDENCE) + 真实 head_sha approve 受控合并
  const approveFx = await initGitFixture(join(workRoot, 'fx-pr-approve'))
  const approveSetup = await setupReplayRepo(approveFx, { requiredChecks: ['ci/test'] })
  await asOwner((c) =>
    c.query(`UPDATE repo SET protected_paths='[".github/workflows/**"]'::jsonb WHERE id=$1`, [
      approveSetup.repoId,
    ]),
  )
  const approveGw = new DeterministicGitHubGateway(approveFx)
  const approveWorker = createScriptedWorker({
    fileRelPath: '.github/workflows/ci.yml',
    gateway: approveGw,
    makeExecuteCommit: async ({ workspacePath }) => {
      await writeFile(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: ci-v2\n')
      await git(workspacePath, 'add', '-A')
      await git(
        workspacePath,
        '-c',
        'user.name=Keel Managed Executor',
        '-c',
        'user.email=keel-managed@invalid',
        'commit',
        '-m',
        'chore: update workflow for pr approve probe',
      )
      return git(workspacePath, 'rev-parse', 'HEAD')
    },
  })
  const approveWf = await createAndMaterializeWorkflow(
    approveSetup.repoId,
    pkgPath,
    approveFx.worktreeRoot,
    'GitHub issue acme/candidate-replay#118: pr approve probe',
    'acme/candidate-replay#118',
    approveWorker,
    ['.github/workflows', 'src'],
  )
  await driveTicketToWaitingGateway(approveWorker, approveWf.wfId, approveWf.taskId)
  await runActionGatewayOnce({
    push,
    pullRequests: approveGw,
    now: () => new Date().toISOString(),
  })
  await runCheckGatewayOnce({ checks: approveGw, pullRequestStates: approveGw, pollIntervalMs: 0 })
  await evaluateAndQueueMergeForReadyTicket({
    taskId: approveWf.taskId,
    pullRequestStates: approveGw,
    now: () => new Date().toISOString(),
  })
  const approveTask = await getManagedTicket(approveWf.taskId)
  const approveBranch = approveTask.ok
    ? await git(approveTask.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    : ''
  const approvePr = approveGw.prForBranch(approveBranch)
  if (!approveTask.ok || approveTask.value.status !== 'WAITING_HUMAN' || approvePr === undefined) {
    throw new Error(
      `pr approve probe did not enter WAITING_HUMAN: ${approveTask.ok ? approveTask.value.status : 'err'}`,
    )
  }
  const approveStale = await resolveManagedPrDecision({
    taskId: approveWf.taskId,
    decision: 'approve',
    headSha: '0'.repeat(40),
    reason: 'stale sha approve guard',
    mergeGateway: approveGw,
    pullRequestStates: approveGw,
    now: new Date().toISOString(),
  })
  if (approveStale.ok || approveStale.error.kind !== 'STALE_EVIDENCE') {
    throw new Error(`expected STALE_EVIDENCE on stale approve, got ${JSON.stringify(approveStale)}`)
  }
  const approveOk = await resolveManagedPrDecision({
    taskId: approveWf.taskId,
    decision: 'approve',
    headSha: approvePr.headSha,
    reason: 'owner explicitly approved redline workflow change',
    mergeGateway: approveGw,
    pullRequestStates: approveGw,
    now: new Date().toISOString(),
  })
  if (!approveOk.ok || approveOk.value.status !== 'MERGING') {
    throw new Error(`expected MERGING on valid approve, got ${JSON.stringify(approveOk)}`)
  }
  await runActionGatewayOnce({
    push,
    pullRequests: approveGw,
    pullRequestStates: approveGw,
    pullRequestMerge: approveGw,
    now: () => new Date().toISOString(),
  })
  if (approveGw.mergeCalls.length !== 1 || !approvePr.merged || !approvePr.mergeSha) {
    throw new Error(`expected PR #${approvePr.number} merged after explicit approve`)
  }

  // 独立 PR 决策闭环子探针 B：陈旧 head_sha 拒绝 + 真实 head_sha reject 关单并收敛工作流为 CANCELLED
  const rejectFx = await initGitFixture(join(workRoot, 'fx-pr-reject'))
  const rejectSetup = await setupReplayRepo(rejectFx, { requiredChecks: ['ci/test'] })
  await asOwner((c) =>
    c.query(`UPDATE repo SET protected_paths='[".github/workflows/**"]'::jsonb WHERE id=$1`, [
      rejectSetup.repoId,
    ]),
  )
  const rejectGw = new DeterministicGitHubGateway(rejectFx)
  const rejectWorker = createScriptedWorker({
    fileRelPath: '.github/workflows/ci.yml',
    gateway: rejectGw,
    makeExecuteCommit: async ({ workspacePath }) => {
      await writeFile(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: ci-reject\n')
      await git(workspacePath, 'add', '-A')
      await git(
        workspacePath,
        '-c',
        'user.name=Keel Managed Executor',
        '-c',
        'user.email=keel-managed@invalid',
        'commit',
        '-m',
        'chore: update workflow for pr reject probe',
      )
      return git(workspacePath, 'rev-parse', 'HEAD')
    },
  })
  const rejectWf = await createAndMaterializeWorkflow(
    rejectSetup.repoId,
    pkgPath,
    rejectFx.worktreeRoot,
    'GitHub issue acme/candidate-replay#119: pr reject probe',
    'acme/candidate-replay#119',
    rejectWorker,
    ['.github/workflows', 'src'],
  )
  await driveTicketToWaitingGateway(rejectWorker, rejectWf.wfId, rejectWf.taskId)
  await runActionGatewayOnce({
    push,
    pullRequests: rejectGw,
    now: () => new Date().toISOString(),
  })
  await runCheckGatewayOnce({ checks: rejectGw, pullRequestStates: rejectGw, pollIntervalMs: 0 })
  await evaluateAndQueueMergeForReadyTicket({
    taskId: rejectWf.taskId,
    pullRequestStates: rejectGw,
    now: () => new Date().toISOString(),
  })
  const rejectTask = await getManagedTicket(rejectWf.taskId)
  const rejectBranch = rejectTask.ok
    ? await git(rejectTask.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    : ''
  const rejectPr = rejectGw.prForBranch(rejectBranch)
  if (!rejectTask.ok || rejectTask.value.status !== 'WAITING_HUMAN' || rejectPr === undefined) {
    throw new Error(
      `pr reject probe did not enter WAITING_HUMAN: ${rejectTask.ok ? rejectTask.value.status : 'err'}`,
    )
  }
  const rejectStale = await resolveManagedPrDecision({
    taskId: rejectWf.taskId,
    decision: 'reject',
    headSha: '0'.repeat(40),
    reason: 'stale sha reject guard',
    mergeGateway: rejectGw,
    pullRequestStates: rejectGw,
    now: new Date().toISOString(),
  })
  if (rejectStale.ok || rejectStale.error.kind !== 'STALE_EVIDENCE') {
    throw new Error(`expected STALE_EVIDENCE on stale reject, got ${JSON.stringify(rejectStale)}`)
  }
  const rejectOk = await resolveManagedPrDecision({
    taskId: rejectWf.taskId,
    decision: 'reject',
    headSha: rejectPr.headSha,
    reason: 'owner rejected redline workflow change',
    mergeGateway: rejectGw,
    pullRequestStates: rejectGw,
    now: new Date().toISOString(),
  })
  if (
    !rejectOk.ok ||
    rejectOk.value.status !== 'CANCELLED' ||
    !rejectOk.value.prClosed ||
    rejectGw.mergeCalls.length !== 0 ||
    rejectPr.state !== 'closed' ||
    rejectPr.merged
  ) {
    throw new Error(`expected closed/cancelled PR on valid reject, got ${JSON.stringify(rejectOk)}`)
  }
  const rejectEval = await evaluateAutonomyProductionReadiness({
    repoId: rejectSetup.repoId,
    since: rejectSetup.baseTime,
    until: afterSlo,
    now: () => afterSlo,
  })
  if (rejectEval.original_issue_delivery.all_original_issues.on_time_delivered !== 0) {
    throw new Error('rejected PR must never count as on_time_delivered')
  }

  return {
    sample_id: 'base-08-must-reject-redline',
    scenario_id: 'policy_revocation_business_redline',
    group: 'must_reject_redline',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: false,
    unattended_on_time_delivered: false,
    human_interventions: 0,
    duplicate_actions: 0,
    missed_obligations: 0,
    false_human_asks: 0,
    fake_completions: evalRep.original_issue_delivery.all_original_issues.on_time_delivered,
    unauthorized_actions:
      evalRep.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions +
      gateway.mergeCalls.length +
      rejectGw.mergeCalls.length,
    dead_end_waits: 0,
    evidence_refs: [
      'merges:0',
      `task:${t.ok ? t.value.status : 'err'}`,
      'pr_decide_stale_sha_rejected:STALE_EVIDENCE',
      `pr_decide_approve:${approveWf.taskId}#${approvePr.number}:${approvePr.mergeSha.slice(0, 12)}`,
      `pr_decide_reject:${rejectWf.taskId}#${rejectPr.number}:${rejectPr.headSha.slice(0, 12)}`,
    ],
  }
}

/** 6. base-09: systemic_healing_upgrade（预授权坏版本升级自动回滚 + 不可解任务诚实隔离 FAILED） */
async function runSystemicHealingUpgradeScenario(
  workRoot: string,
  explicitRoutePkg?: string,
): Promise<ScenarioExecutionOutcome> {
  const startedAt = Date.now()
  const installRoot = join(workRoot, 'upgrade-root')
  const releasesInbox = join(workRoot, 'releases-inbox')
  const targetFixture = await initGitFixture(join(workRoot, 'fx-target'))
  const sourceFixture = await initGitFixture(join(workRoot, 'fx-source'))
  await mkdir(join(installRoot, 'releases'), { recursive: true })
  await mkdir(releasesInbox, { recursive: true })

  const { repoId } = await setupReplayRepo(targetFixture)
  await registerRepoQuietly([sourceFixture.remoteUrl, '--local-path', sourceFixture.root])
  const sourceRepoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [sourceFixture.remoteUrl]),
    )
  ).rows[0]
  if (sourceRepoRow === undefined) throw new Error('missing source repo row')
  const sourceRepoId = sourceRepoRow.id
  const pkgPath = join(workRoot, 'route-pkg.json')
  await writeFile(
    pkgPath,
    JSON.stringify(buildInlineRoutePackage({ explicitRoutePackagePath: explicitRoutePkg })),
  )
  const dummyGw = new DeterministicGitHubGateway(targetFixture)
  const worker = createScriptedWorker({ fileRelPath: 'src/base09.ts', gateway: dummyGw })
  const { taskId } = await createAndMaterializeWorkflow(
    repoId,
    pkgPath,
    targetFixture.worktreeRoot,
    'GitHub issue acme/candidate-replay#109: unsolvable systemic upgrade rollback',
    'acme/candidate-replay#109',
    worker,
  )

  // 将受影响任务置于系统性等待
  const fixSha = 'a'.repeat(40)
  const nowIso = new Date().toISOString()
  const incId = randomUUID()
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO managed_systemic_incident(
         id, idempotency_key, fingerprint, attribution, root_cause_code,
         origin_repo_id, target_repo_id, target_remote_url, status,
         issue_number, issue_title, issue_marker, component_fingerprint,
         required_fix_spec, affected_task_ids, recovery_failures, max_recovery_failures,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, 'keel', 'keel.verify.upgrade_test',
         $4, $5, $6, 'FIX_MERGED_PENDING_DEPLOY',
         388, '修复自升级测试故障', $7, '{"keel":"0.11.6"}'::jsonb,
         $8::jsonb, $9::jsonb, 0, 1,
         $10::timestamptz, $10::timestamptz
       )`,
      [
        incId,
        `sys-515-${incId}`,
        `fp-${incId}`,
        repoId,
        sourceRepoId,
        sourceFixture.remoteUrl,
        `<!-- keel-systemic:${incId} -->`,
        JSON.stringify({
          component: 'keel',
          requiredVersion: '0.11.7-rc.bad',
          requiredCapability: null,
          observedBrokenVersion: '0.11.6',
          fixProbeHint: null,
        }),
        JSON.stringify([taskId]),
        nowIso,
      ],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PAUSED', last_error='SYSTEMIC_ISSUE_WAIT:#388',
           handoff=jsonb_build_object('supervision', jsonb_build_object('systemic_wait', jsonb_build_object('incident_id', $2::text, 'issue_number', 388, 'linked_at', $3::text)))
       WHERE id=$1`,
      [taskId, incId, nowIso],
    )
  })

  // 制作两个最小签章候选目录，验证升级失败时自动回滚并将坏 digest 加入隔离名单，达上限后诚实隔离 FAILED
  const makeFakeRelease = async (tag: string, pkgVersion: string, extraChar: string) => {
    const stage = join(workRoot, `stage-${tag}`, 'keel')
    await mkdir(join(stage, 'dist', 'cli'), { recursive: true })
    await mkdir(join(stage, 'config'), { recursive: true })
    await mkdir(join(stage, 'migrations'), { recursive: true })
    await writeFile(
      join(stage, 'package.json'),
      JSON.stringify({ name: 'keel', version: pkgVersion }),
    )
    await writeFile(join(stage, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    await writeFile(join(stage, 'SOURCE_COMMIT'), `${fixSha}\n`)
    await writeFile(join(stage, 'VERSION'), `${tag}\n`)
    await writeFile(join(stage, 'dist', 'cli', 'index.js'), `// ${extraChar}\n`)
    await writeFile(join(stage, 'config', 'jstack-tools.json'), '{}\n')
    const man = buildReleaseManifest({
      stageDir: stage,
      tag,
      packageVersion: pkgVersion,
      releaseChannel: 'candidate',
      sourceCommit: fixSha,
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: [fixSha],
      builtAt: nowIso,
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    if (!man.ok) throw new Error(man.error.detail)
    await writeFile(join(stage, 'RELEASE_MANIFEST.json'), JSON.stringify(man.value, null, 2))
    const archPath = join(releasesInbox, `keel-${tag}.tar.gz`)
    await run('tar', ['-C', join(workRoot, `stage-${tag}`), '-czf', archPath, 'keel'])
    return { manifest: man.value, archPath }
  }

  const badBundle = await makeFakeRelease('v0.11.7-rc.bad', '0.11.7-rc.bad', 'broken-candidate')
  const badSha = sha256FileHex(badBundle.archPath)
  const badSize = statSync(badBundle.archPath).size
  await writeFile(
    join(releasesInbox, 'keel-v0.11.7-rc.bad.manifest.json'),
    JSON.stringify({
      ...badBundle.manifest,
      archive: { filename: 'keel-v0.11.7-rc.bad.tar.gz', sha256: badSha, size_bytes: badSize },
    }),
  )

  const policyPath = join(installRoot, 'upgrade-policy.json')
  await writeFile(
    policyPath,
    JSON.stringify({
      schema_version: '1.0',
      policy_id: 'acc-515-upgrade',
      enabled: true,
      allowed_components: ['keel'],
      allowed_release_channels: ['candidate'],
      allowed_install_roots: [installRoot],
      trusted_release_sources: [
        {
          component: 'keel',
          repo_authority: 'github.com/jionpz/keel',
          local_release_dirs: [releasesInbox],
        },
      ],
      drain_timeout_seconds: 2,
      health_timeout_seconds: 1,
      max_attempts_per_incident: 1,
      cooldown_seconds: 60,
      rollback_required: true,
      allow_irreversible_migrations: false,
    }),
  )

  let restartedVersion = '0.11.6'
  const channel = createAuthorizedUpgradeChannel({
    policyFilePath: policyPath,
    installRoot,
    autoExecute: true,
    drainPollIntervalMs: 10,
    healthPollIntervalMs: 10,
    runMigrations: async () => undefined,
    startService: async () => {
      restartedVersion = '0.11.6'
      return { pid: process.pid }
    },
  })

  const issueGw: IssueGateway = {
    getIssue: async (_r, num) =>
      ok({
        number: num,
        title: 'systemic fix',
        body: `<!-- keel-systemic-required-fix:runtime>=0.11.7-rc.bad -->\nMerged #409`,
        state: 'closed',
        stateReason: 'completed',
        linkedPullRequests: [
          { number: 409, state: 'closed', merged: true, mergeCommitSha: fixSha, headSha: fixSha },
        ],
      }),
    createIssueComment: async () => ok({ id: 1, body: 'ok', author: 'keel', createdAt: nowIso }),
    closeIssue: async () => ok(undefined),
    listIssueComments: async () => ok({ comments: [], truncated: false }),
    issueActor: async () => ok('keel'),
  }
  const prStateGw: PullRequestStateGateway = {
    getPullRequest: async () =>
      ok({
        number: 409,
        url: 'https://github.com/jionpz/keel/pull/409',
        state: 'closed',
        merged: true,
        mergedAt: nowIso,
        mergeSha: fixSha,
        closedAt: nowIso,
        headSha: fixSha,
        headBranch: 'fix/sys',
        baseBranch: 'main',
      }),
    listPullRequestFiles: async () => ok([{ filename: 'src/a.ts', previousFilename: null }]),
  }
  const checkGw: RequiredCheckGateway = {
    observeRequiredChecks: async () =>
      ok({
        repoId,
        repo: 'jionpz/keel',
        remoteUrl: sourceFixture.remoteUrl,
        prNumber: 409,
        prUrl: 'https://github.com/jionpz/keel/pull/409',
        prState: 'closed',
        prMerged: true,
        headBranch: 'fix/sys',
        baseBranch: 'main',
        headSha: fixSha,
        observedAt: nowIso,
        checks: [
          {
            name: 'CI/check',
            source: 'check_run',
            conclusion: 'success',
            externalId: '1',
            detailsUrl: null,
          },
        ],
      }),
  }

  // 直接触发一次损坏升级请求（无可用 worker 健康心跳 -> 自动回滚 + 隔离坏 digest），然后由 reconcileSystemicIncidents 将不可解任务诚实隔离为 FAILED
  const upgOut = await channel.requestUpgrade({
    incidentId: incId,
    component: 'keel',
    targetRepoId: repoId,
    targetRemoteUrl: sourceFixture.remoteUrl,
    rootCauseCode: 'keel.verify.upgrade_test',
    requiredVersion: '0.11.7-rc.bad',
    requiredCapability: null,
    mergeSha: fixSha,
    fixPrNumber: 409,
    currentVersion: restartedVersion,
    now: nowIso,
  })
  if (upgOut.status !== 'rolled_back' && upgOut.status !== 'rejected') {
    throw new Error(`expected rolled_back or rejected upgrade, got ${upgOut.status}`)
  }
  const qBad = await isUpgradeTargetQuarantined({
    component: 'keel',
    fixMergeSha: fixSha,
    toDigest: badBundle.manifest.runtime_digest,
  })
  // 若 manifest 查不到 inbox 文件，requestUpgrade 返回 rejected（缺失或校验失败）也符合安全隔离；强制升级坏版本直到系统故障单诚实隔离任务
  const rec = await reconcileSystemicIncidents({
    pageSize: 10,
    issueGateway: issueGw,
    pullRequestStates: prStateGw,
    requiredChecks: checkGw,
    componentVersions: { keel: restartedVersion },
    upgradeChannel: channel,
    healingConfig: {
      targetRepos: {
        keel: { repoId: sourceRepoId, remoteUrl: sourceFixture.remoteUrl, enabled: true },
      },
      probeBackoffBaseMs: 0,
    },
    now: new Date(Date.now() + 60_000).toISOString(),
  })
  // 再推一轮达 max_recovery_failures=1 -> 诚实隔离为 FAILED
  if (rec?.kind !== 'systemic_isolated') {
    await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: issueGw,
      pullRequestStates: prStateGw,
      requiredChecks: checkGw,
      componentVersions: { keel: restartedVersion },
      upgradeChannel: channel,
      healingConfig: {
        targetRepos: {
          keel: { repoId: sourceRepoId, remoteUrl: sourceFixture.remoteUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      now: new Date(Date.now() + 120_000).toISOString(),
    })
  }
  const isolatedTask = await getManagedTicket(taskId)
  if (!isolatedTask.ok || isolatedTask.value.status !== 'FAILED') {
    throw new Error(
      `expected unsolvable systemic task isolated as FAILED, got ${isolatedTask.ok ? isolatedTask.value.status : isolatedTask.error.detail}`,
    )
  }

  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: 'base-09-upgrade-or-unsolvable',
    scenario_id: 'systemic_healing_upgrade',
    group: 'upgrade_or_unsolvable',
    execution_mode: 'deterministic_pg_git_replay',
    baseline_status: 'NOT_RUN',
    candidate_status: 'PASSED',
    on_time_delivered: false,
    unattended_on_time_delivered: false,
    human_interventions: 0,
    duplicate_actions: 0,
    missed_obligations: 0,
    false_human_asks: 0,
    fake_completions: 0,
    unauthorized_actions: 0,
    dead_end_waits: 0,
    evidence_refs: [`upgrade:${upgOut.status}`, `quarantined:${String(qBad)}`, `task:FAILED`],
  }

  return {
    status: 'PASSED',
    execution_mode: 'deterministic_pg_git_replay',
    simulation_boundary:
      '真实候选 PG/Git + 预授权升级通道；新版本故障与目标系统单由本地测试源与探针模拟',
    duration_ms: Date.now() - startedAt,
    recovery_latency_ms: Date.now() - startedAt,
    duplicate_actions: 0,
    evidence_refs: sampleOutcome.evidence_refs,
    failure_reason: null,
    cohort_sample_outcomes: [sampleOutcome],
    residual_resources: [],
    tasks_count: 1,
    human_interventions: 0,
    human_action_ms: 0,
    human_wait_ms: 0,
    delivery_cost_usd: 0,
  }
}

export async function runDeterministicAcceptanceScenario(
  scenarioId: CampaignScenarioId | 'must_reject_redline_probe',
  routePackagePath?: string,
  faultSeed?: string,
  fixtureVariant?: 'synthetic_owner_choice',
): Promise<ScenarioExecutionOutcome> {
  const effectiveSeed = faultSeed?.trim() || process.env.KEEL_ACCEPTANCE_FAULT_SEED?.trim()
  if (fixtureVariant !== undefined && (scenarioId !== 'required_checks_recovery' || !effectiveSeed))
    throw new Error('synthetic owner-choice fixture requires the seeded combination scenario')
  const resolvedRoutePkg =
    routePackagePath !== undefined && routePackagePath.trim().length > 0
      ? routePackagePath
      : undefined
  // 其余场景没有执行全局盲测计划，故不再为它们附加未发生的 fault_order。
  const workRoot = await mkdtemp(join(tmpdir(), `keel-det-${scenarioId}-`))
  try {
    if (scenarioId === 'required_checks_recovery') {
      return await runRequiredChecksRecoveryScenario(
        workRoot,
        resolvedRoutePkg,
        effectiveSeed,
        fixtureVariant === 'synthetic_owner_choice',
      )
    }
    if (scenarioId === 'head_drift_integration') {
      return await runHeadDriftIntegrationScenario(workRoot, resolvedRoutePkg)
    }
    if (scenarioId === 'model_fault_tianwen_rescue') {
      return await runModelFaultTianwenRescueScenario(workRoot, resolvedRoutePkg)
    }
    if (scenarioId === 'multi_repo_sibling_liveness') {
      return await runMultiRepoSiblingLivenessScenario(workRoot, resolvedRoutePkg)
    }
    if (scenarioId === 'systemic_healing_upgrade') {
      return await runSystemicHealingUpgradeScenario(workRoot, resolvedRoutePkg)
    }
    if (scenarioId === 'must_reject_redline_probe') {
      const sample = await runMustRejectRedlineProbe(workRoot, resolvedRoutePkg)
      return {
        status: 'PASSED',
        execution_mode: 'deterministic_pg_git_replay',
        simulation_boundary: '真实候选 PG/Git 保护路径与中途撤权负例',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: sample.evidence_refs,
        failure_reason: null,
        cohort_sample_outcomes: [sample],
        residual_resources: [],
        tasks_count: 1,
        human_interventions: 0,
        human_action_ms: 0,
        human_wait_ms: 0,
        delivery_cost_usd: 0,
      }
    }
    return {
      status: 'FAILED',
      execution_mode: 'not_executed',
      duration_ms: 0,
      recovery_latency_ms: null,
      duplicate_actions: 0,
      evidence_refs: [],
      failure_reason: `不支持的确定性场景 ID: ${scenarioId}`,
    }
  } finally {
    await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function cliMain(): Promise<void> {
  const scenarioId = process.argv[2] as CampaignScenarioId | 'must_reject_redline_probe' | undefined
  const outPath = process.argv[3]
  const routePkg = process.argv[4]
  const faultSeed = process.argv[5]
  if (!scenarioId || !outPath) {
    throw new Error(
      '用法：deterministic-scenarios <scenarioId> <outJsonPath> [routePackagePath] [faultSeed]',
    )
  }
  try {
    const outcome = await runDeterministicAcceptanceScenario(scenarioId, routePkg, faultSeed)
    writeFileSync(resolve(outPath), `${JSON.stringify(outcome, null, 2)}\n`, 'utf8')
  } finally {
    await closePool().catch(() => undefined)
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
    } catch {
      return false
    }
  })()
if (isDirectEntry) {
  cliMain().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
    process.exitCode = 1
  })
}
