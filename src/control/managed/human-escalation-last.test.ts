import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectTicketViewModel } from '../../cli/console-projection.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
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
  DecisionRequest,
  DelegationPolicyVersion,
  ProjectDecision,
  TianwenDecision,
} from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { evaluateAutonomyProductionReadiness } from './autonomy-evaluation.js'
import { buildHighAutonomyDelegationPolicy, publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { decisionRequestDigest, validateTianwenDecision } from './decision-protocol.js'
import {
  answerManagedTicketDecision,
  listDelegationPolicies,
  openDecisionRequestForTicket,
  resolveDecisionRequestByHumanInTx,
  revokeDelegationPolicy,
  submitTianwenProposalInTx,
} from './decision-store.js'
import {
  attributeEscalation,
  findParallelScopeConflicts,
  MAX_HUMAN_REEVALS_PER_REQUEST,
  shouldTriggerHumanReeval,
} from './escalation-policy.js'
import { inspectWork } from './inspect-work.js'
import {
  evaluateAndQueueMergeForReadyTicket,
  verifyElevatedReviewGate,
} from './merge-controller.js'
import { queryOwnerAttentionProjection } from './owner-decision-card.js'
import { isInternalSupervisoryMenuOptions, SUPERVISORY_OPTIONS } from './supervisor-handoff.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { spawnControlledScopeFollowupWorkflowInTx } from './ticket-scope.js'
import { ticketEvent } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const runExec = promisify(execFile)
const BASE_MS = Date.now()
const PAST = new Date(BASE_MS - 3_600_000).toISOString()
const NOW = new Date(BASE_MS - 600_000).toISOString()
const RETRY_AT = new Date(BASE_MS - 300_000).toISOString()
const LEASE_UNTIL = new Date(BASE_MS + 3_600_000).toISOString()
const currentIso = () => new Date().toISOString()
const MERGE_SHA = 'e'.repeat(40)
const TEST_USAGE = {
  tokens_in: 50,
  tokens_out: 25,
  cost_usd: 0.005,
  cost_basis: 'billed' as const,
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runExec('git', ['-C', cwd, ...args], {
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

async function initGitFixture(baseDir: string) {
  const realBase = await realpath(baseDir)
  const remote = join(realBase, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(realBase, 'repo')
  const worktreeRoot = join(realBase, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await runExec('git', ['init', '--bare', remote])
  await runExec('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await runExec('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'lib'), { recursive: true })
  await mkdir(join(root, 'migrations'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
  await writeFile(join(root, 'lib', 'shared.ts'), 'export const shared = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  return { remote, remoteUrl, root, worktreeRoot }
}

async function runRegisterCli(args: readonly string[]): Promise<void> {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain(args)
    if (process.exitCode && process.exitCode !== 0) {
      throw new Error(`register-repo failed with exitCode=${process.exitCode}`)
    }
  } finally {
    process.exitCode = undefined
    vi.restoreAllMocks()
  }
}

class FakeDeliveryGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly prFiles: PullRequestFile[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  headBranch = ''
  headSha = ''
  prNumber = 374
  prUrl = 'https://github.com/acme/repo/pull/374'
  merged = false
  closed = false
  mergeSha: string | null = null
  checksMode: 'success' | 'timeout' = 'success'

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    return ok({ number: this.prNumber, url: this.prUrl, created: true })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.headSha = input.expectedHeadSha ?? this.headSha
    if (this.checksMode === 'timeout') {
      return ok({
        repoId: input.repoId,
        repo: 'acme/repo',
        remoteUrl: input.remoteUrl,
        prNumber: input.prNumber,
        prUrl: this.prUrl,
        prState: 'open',
        headBranch: this.headBranch,
        baseBranch: 'main',
        headSha: this.headSha,
        observedAt: input.observedAt,
        checks: [
          {
            name: 'ci/test',
            source: 'check_run',
            conclusion: 'pending',
            externalId: `pending-${this.headSha.slice(0, 8)}`,
            detailsUrl: 'https://github.com/acme/repo/runs/1',
          },
        ],
      })
    }
    return ok({
      repoId: input.repoId,
      repo: 'acme/repo',
      remoteUrl: input.remoteUrl,
      prNumber: this.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: this.headSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `pass-${this.headSha.slice(0, 8)}`,
          detailsUrl: 'https://github.com/acme/repo/runs/1',
        },
      ],
    })
  }

  async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const nowIso = currentIso()
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.merged || this.closed ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? nowIso : null,
      mergeSha: this.mergeSha,
      closedAt: this.merged || this.closed ? nowIso : null,
      baseBranch: 'main',
      headBranch: this.headBranch,
      headSha: this.headSha,
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles(): Promise<Result<readonly PullRequestFile[]>> {
    return ok(this.prFiles)
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    this.mergeSha = MERGE_SHA
    return ok({ merged: true, sha: MERGE_SHA, message: 'merged' })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }
}

async function createRepoWorkflowTask(input: {
  readonly baseDir: string
  readonly remoteUrl: string
  readonly root: string
  readonly worktreeRoot: string
  readonly scopePaths?: readonly string[]
  readonly defaultScopePaths?: string
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly highAutonomy?: boolean
  readonly elevatedProfile?: string
  readonly routeSize?: 'XS' | 'M'
  readonly includeMustStop?: boolean
  readonly title?: string
}) {
  const args = [
    input.remoteUrl,
    '--local-path',
    input.root,
    '--issue-label',
    'keel',
    ...(input.defaultScopePaths ? ['--default-scope', input.defaultScopePaths] : []),
    ...(input.highAutonomy
      ? ['--autonomy-preset', 'high-autonomy', '--owner', 'owner-alice', '--confirm']
      : []),
    ...(input.elevatedProfile ? ['--elevated-review-profile', input.elevatedProfile] : []),
  ]
  await runRegisterCli(args)
  const repoId = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [input.remoteUrl]),
    )
  ).rows[0]?.id
  if (repoId === undefined) throw new Error('missing repoId')
  if (input.highAutonomy) {
    await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: NOW,
      requiredChecks: ['ci/test'],
    })
  }
  const routePkg = fixtureRoutePackage({
    completionTarget: input.completionTarget ?? 'merged',
    capabilityMode: 'needs-only',
    ...(input.includeMustStop === undefined ? {} : { includeMustStop: input.includeMustStop }),
  })
  const pkgPath = join(input.baseDir, `route-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(routePkg))
  const created = await createManagedWorkflow(
    repoId,
    pkgPath,
    input.title ?? 'Human Escalation Last',
    {
      scopePaths: input.scopePaths ?? ['src'],
      worktreeRoot: input.worktreeRoot,
    },
  )
  if (!created.ok) throw new Error(created.error.detail)

  const basePlan = fixtureRoutePlan(input.routeSize ?? 'XS', input.routeSize === 'M' ? 2 : 1)
  const plan = {
    ...basePlan,
    tickets: basePlan.tickets.map((t) => ({
      ...t,
      depends_on: [],
      scope_paths: [...(input.scopePaths ?? ['src'])],
    })),
  }
  const bootstrapWorker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
    plan: async () => ({ ok: true, value: { usage: TEST_USAGE, output: plan } }),
    run: async () => ({
      ok: true,
      value: {
        usage: ZERO_USAGE,
        output: { schema_version: '1.0', stage: 'execute', status: 'completed', summary: 'noop' },
      },
    }),
  }
  const routed = await tickManagedWorkflow(bootstrapWorker, created.value, { inlineTicket: false })
  if (!routed.ok) throw new Error(routed.error.detail)
  const materialized = await tickManagedWorkflow(bootstrapWorker, created.value, {
    inlineTicket: false,
  })
  if (!materialized.ok) throw new Error(materialized.error.detail)
  const rows = (
    await asOwner((c) =>
      c.query<{ id: string | null }>(
        `SELECT ticket_task_id AS id FROM managed_workflow_node
         WHERE workflow_id=$1 ORDER BY node_key ASC`,
        [created.value],
      ),
    )
  ).rows
  const taskIds = rows.map((r) => {
    if (r.id === null) throw new Error('workflow node ticket_task_id was not materialized')
    return r.id
  })
  return { repoId, workflowId: created.value, taskIds, plan }
}

function makeSampleRequest(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
  const base: DecisionRequest = {
    schema_version: '1.0',
    id: randomUUID(),
    revision: 1,
    idempotency_key: `req:${randomUUID()}`,
    project_id: randomUUID(),
    repo_id: randomUUID(),
    decision_key: 'tech.choice',
    kind: 'design',
    question: '选择技术方案',
    options: [
      { id: 'option-1', text: '继续执行（推荐）' },
      { id: 'option-2', text: '停止并等待人工' },
    ],
    constraints: [],
    missing_information: [],
    impact: {
      environment: 'local',
      reversibility: 'reversible',
      affected_resources: ['file:src/index.ts'],
    },
    action_category: 'design',
    input_digest: '',
    status: 'WAITING_HUMAN',
    created_at: NOW,
    ...overrides,
  }
  return {
    ...base,
    input_digest: decisionRequestDigest(base),
  }
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo RESTART IDENTITY CASCADE'))
})

afterAll(async () => {
  await asOwner((c) => c.query('TRUNCATE repo RESTART IDENTITY CASCADE'))
  await closePool()
})

describe('Human Escalation Last (#374)', () => {
  it('1. 7 类结构化归因、strictest-mode 扩圈、protected_paths 语义、loop 上限与并行写冲突校验', () => {
    const projectId = randomUUID()
    const policy = buildHighAutonomyDelegationPolicy({
      projectId,
      remoteUrl: 'https://github.com/acme/repo.git',
      defaultBranch: 'main',
      owner: 'owner-alice',
      now: NOW,
      requiredChecks: ['ci/test'],
    })

    const baseFacts = {
      projectId,
      repoAutonomyPreset: 'high_autonomy' as const,
      repoProtectedPaths: [] as readonly string[],
      repoMaxAutoMergeFiles: 0,
      repoElevatedReview: {
        mode: 'on' as const,
        paths: ['.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
        profile: 'strong-reviewer',
        passes: 1,
      },
      lastErrorCode: null,
      lastError: null,
      hasManualPauseEvent: false,
      hasHumanConfirmedResolution: false,
      latestResolution: null,
      latestProposal: null,
      activePolicies: [policy] as readonly DelegationPolicyVersion[],
      allPolicies: [policy] as readonly DelegationPolicyVersion[],
      activeDecisions: [] as readonly ProjectDecision[],
      mergeGovernance: null,
      scopeExpansion: null,
      authValidForChecks: null,
      headDriftReason: null,
      nowIso: NOW,
    }

    // Class 1: real_business_tradeoff (structured action_category / irreversible)
    expect(
      attributeEscalation({
        ...baseFacts,
        request: makeSampleRequest({
          project_id: projectId,
          action_category: 'business_tradeoff',
        }),
      }).attribution,
    ).toBe('real_business_tradeoff')

    // Class 2: missing_or_denied_authority (explicit protected_paths or MUST_STOP or deny policy)
    expect(
      attributeEscalation({
        ...baseFacts,
        lastErrorCode: 'MUST_STOP',
        request: makeSampleRequest({ project_id: projectId }),
      }).attribution,
    ).toBe('missing_or_denied_authority')

    // Class 3: explicit_operator_pause
    expect(
      attributeEscalation({
        ...baseFacts,
        lastError: 'PAUSED: operator pause',
        hasManualPauseEvent: true,
        request: makeSampleRequest({ project_id: projectId }),
      }).attribution,
    ).toBe('explicit_operator_pause')

    // Class 4: mechanically_recoverable_fault (expired request)
    expect(
      attributeEscalation({
        ...baseFacts,
        request: makeSampleRequest({
          project_id: projectId,
          expires_at: PAST,
        }),
      }).attribution,
    ).toBe('mechanically_recoverable_fault')

    // Class 5: delegatable_within_policy
    const delegatable = attributeEscalation({
      ...baseFacts,
      request: makeSampleRequest({
        project_id: projectId,
        kind: 'design',
        action_category: 'design',
      }),
    })
    expect(delegatable.attribution).toBe('delegatable_within_policy')
    expect(delegatable.recommendedExit).toBe('reevaluate_with_tianwen')

    // Class 6: transient_resource_unavailable (CHECK_REOBSERVE_EXHAUSTED with valid auth under high_autonomy)
    const transient = attributeEscalation({
      ...baseFacts,
      authValidForChecks: true,
      request: makeSampleRequest({
        project_id: projectId,
        kind: 'recovery',
        action_category: 'ticket.check.reobserve-exhausted',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['check-target:1'],
        },
      }),
    })
    expect(transient.attribution).toBe('transient_resource_unavailable')
    expect(transient.recommendedExit).toBe('cooldown_pause')

    // Class 7: no_feasible_path (CI_REWORK_LIMIT under high_autonomy)
    const exhausted = attributeEscalation({
      ...baseFacts,
      request: makeSampleRequest({
        project_id: projectId,
        kind: 'recovery',
        action_category: 'ticket.ci.rework-limit',
      }),
    })
    expect(exhausted.attribution).toBe('no_feasible_path')
    expect(exhausted.recommendedExit).toBe('terminate_failed')

    // Out-of-workflow scope attribution: strictest-mode (owner_required beats delegated) + repoProtectedPaths=null fallback
    const scopeReq = makeSampleRequest({
      project_id: projectId,
      decision_key: 'scope_expansion.lib',
      action_category: 'scope_expansion',
      constraints: ['scope_expansion:blocked_by_workflow', 'scope_expansion_paths:["lib/a.ts"]'],
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['lib/a.ts'],
      },
    })
    const denyOverridePolicy: DelegationPolicyVersion = {
      ...policy,
      id: randomUUID(),
      policy_id: 'scope-restriction',
      rules: [
        {
          id: 'restrict-lib',
          decision_kinds: ['design'],
          actions: ['*'],
          resource_selectors: ['scope:lib/*'],
          environments: ['local'],
          reversibility: 'partially_reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible', 'partially_reversible'],
            max_affected_resources: 8,
          },
          budget_limits: { max_attempts: 2 },
          required_evidence: [],
          required_checks: [],
          mode: 'owner_required',
        },
      ],
    }
    const deniedFollowup = attributeEscalation({
      ...baseFacts,
      activePolicies: [policy, denyOverridePolicy],
      allPolicies: [policy, denyOverridePolicy],
      scopeExpansion: {
        isScopeExpansion: true,
        requestedPaths: ['lib/a.ts'],
        workflowScopePaths: ['src'],
        repoDefaultScopePaths: ['src', 'lib'],
        parallelConflicts: [],
      },
      request: scopeReq,
    })
    expect(deniedFollowup.attribution).toBe('missing_or_denied_authority')
    expect(deniedFollowup.recommendedExit).toBe('keep_waiting_human')

    // Loop cap + parallel conflicts
    expect(
      shouldTriggerHumanReeval({
        prior: {
          request_id: scopeReq.id,
          last_evaluated_revision: 1,
          repo_config_tag: 'old',
          policy_epoch_tag: 'p',
          fact_epoch_tag: 'f',
          reeval_count: MAX_HUMAN_REEVALS_PER_REQUEST,
          last_evaluated_at: NOW,
          recheck_after: null,
          last_attribution: 'missing_or_denied_authority',
          last_owner_only: true,
          last_reason: 'cap',
        },
        requestId: scopeReq.id,
        repoConfigTag: 'new',
        policyEpochTag: 'p2',
        factEpochTag: 'f2',
        nowIso: NOW,
      }),
    ).toBe(false)

    expect(
      findParallelScopeConflicts(
        ['lib/helper.ts'],
        [{ taskId: 't2', ticketId: 'T-2', scopePaths: ['lib'] }],
      ),
    ).toHaveLength(1)
  })

  it('2. 存量 conservative 技术类 WAITING_HUMAN 开启 high-autonomy 后自动重评估并端到端交付至 DONE（零人工点击、零死循环）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-tech-'))
    const fixture = await initGitFixture(dir)
    const { repoId, workflowId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      highAutonomy: false,
      completionTarget: 'merged',
    })
    const taskId = taskIds[0]
    if (taskId === undefined) throw new Error('missing taskId')

    // Step 1: Under conservative, execute blocks on technical design choice -> WAITING_HUMAN
    const gateway = new FakeDeliveryGateway()
    let executeBlocked = false
    const worker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: { usage: TEST_USAGE, output: fixtureRoutePlan('XS', 1) },
      }),
      run: async (input) => {
        if (input.stage === 'execute' && !executeBlocked) {
          executeBlocked = true
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'blocked',
                summary: '选择结构化配置模块写法',
                decision: {
                  kind: 'design',
                  decision_key: 'tech.config.style',
                  question: '采用哪一种配置合并实现？',
                  options: ['方案 A：增量纯函数合并（推荐）', '停止并等待人工'],
                  action_category: 'design',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: ['file:src/index.ts'],
                  },
                },
              },
            },
          }
        }
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'index.ts'), 'export const value = 2\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: implement after reeval')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified',
                worktree_head: input.input_commit,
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
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'clean',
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
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push pr',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Auto delivery after reeval',
                  pr_body: 'Delivered cleanly',
                },
              },
            },
          },
        }
      },
    }

    const blockedTick = await tickManagedTicket(worker, taskId)
    expect(blockedTick.ok && blockedTick.value?.status).toBe('WAITING_HUMAN')
    const blockedTask = await getManagedTicket(taskId)
    if (!blockedTask.ok || blockedTask.value.pending_decision_id === null) {
      throw new Error('expected WAITING_HUMAN request')
    }
    const reqId = blockedTask.value.pending_decision_id

    // Step 2: Owner enables high-autonomy
    await runRegisterCli([
      fixture.remoteUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-alice',
      '--confirm',
      '--elevated-review-profile',
      'strong-reviewer',
    ])
    const policy = (await listDelegationPolicies(repoId)).find(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    if (policy === undefined) throw new Error('missing active high-autonomy policy')

    // Step 3: Supervisor re-evaluates existing WAITING_HUMAN -> SUPERSEDED r1 -> RESOLVED r2 -> READY
    let decideCalls = 0
    const decide: ManagedTicketDecisionRunner = async (input) => {
      decideCalls++
      const facts = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
      const opt = facts.request.options[0]
      const decision: TianwenDecision = {
        recommendation: 'answer',
        answer_option_id: opt?.id ?? 'option-1',
        rationale: '高自治策略已覆盖可逆设计决策',
        basis_refs: [
          {
            kind: 'delegation_policy',
            id: policy.id,
            version: policy.version,
          },
        ],
        assumptions: [],
        alternatives: [],
        unresolved_conflicts: [],
        missing_authority: [],
        validation_plan: 'run pnpm test after merge',
        rollback_plan: 'git revert commit if regression observed',
      }
      return { ok: true, value: { usage: TEST_USAGE, output: decision } }
    }

    const reeval = await tickTianwenSupervisor({ decide, now: currentIso }, { taskId })
    expect(reeval.ok).toBe(true)
    expect(reeval.ok && reeval.value?.action).toBe('reevaluate_waiting_human')
    expect(reeval.ok && reeval.value?.status).toBe('READY')
    expect(decideCalls).toBe(1)

    const revRows = await asOwner((c) =>
      c.query<{ revision: number; status: string }>(
        'SELECT revision, status FROM managed_decision_request WHERE id=$1 ORDER BY revision',
        [reqId],
      ),
    )
    expect(revRows.rows).toEqual([
      { revision: 1, status: 'SUPERSEDED' },
      { revision: 2, status: 'RESOLVED' },
    ])

    // Sync workflow from WAITING_HUMAN back to READY then drive ticket through full delivery -> DONE
    for (let i = 0; i < 6; i++) {
      const t = await tickManagedTicket(worker, taskId)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    const pushRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      now: currentIso,
    })
    expect(pushRes.ok && pushRes.value?.status).toBe('SUCCEEDED')

    const checkRes = await runCheckGatewayOnce({
      checks: gateway,
      now: currentIso,
    })
    expect(checkRes.ok && checkRes.value?.status).toBe('READY')

    const queuedTask2 = await getManagedTicket(taskId)
    expect(queuedTask2.ok && queuedTask2.value.status).toBe('MERGING')

    const mergeExec = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      now: currentIso,
    })
    expect(mergeExec.ok && mergeExec.value?.status).toBe('SUCCEEDED')

    // Ensure workflow syncs and archives to DONE without human click
    await tickManagedWorkflow(worker, workflowId)
    await tickManagedWorkflow(worker, workflowId)

    const doneTask = await getManagedTicket(taskId)
    expect(doneTask.ok && doneTask.value.status).toBe('DONE')
  })

  it('3. 存量 merge_pr.redline WAITING_HUMAN（文件数 > 30）开启 high-autonomy 后通过 MT-064 重入合并并精确绑定 head_sha 到 DONE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-merge-redline-'))
    const fixture = await initGitFixture(dir)
    const { repoId, workflowId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      highAutonomy: false,
      completionTarget: 'merged',
    })
    const taskId = taskIds[0]
    if (taskId === undefined) throw new Error('missing taskId')
    await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: NOW,
      requiredChecks: ['ci/test'],
    })

    const gateway = new FakeDeliveryGateway()
    const worker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: { usage: TEST_USAGE, output: fixtureRoutePlan('XS', 1) },
      }),
      run: async (input) => {
        if (input.stage === 'execute') {
          for (let i = 0; i < 31; i++) {
            await writeFile(
              join(input.workspace_path, 'src', `f-${i}.ts`),
              `export const f${i} = ${i}\n`,
            )
          }
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: 31 files change')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: '31 files',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: input.input_commit,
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
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'ok',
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
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: '31 files PR',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }

    for (let i = 0; i < 6; i++) {
      const r = await tickManagedTicket(worker, taskId)
      if (!r.ok) throw new Error(r.error.detail)
      if (r.value?.status === 'WAITING_GATEWAY') break
    }
    const pushRes3 = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      now: () => NOW,
    })
    expect(pushRes3.ok && pushRes3.value?.status).toBe('SUCCEEDED')
    const checkRes3 = await runCheckGatewayOnce({ checks: gateway, now: () => NOW })
    expect(checkRes3.ok && checkRes3.value?.status).toBe('READY')

    // Conservative max_auto_merge_files=30 -> runCheckGatewayOnce auto-evaluates and downgrades to WAITING_HUMAN (merge_pr.redline)
    const downgradedTask = await getManagedTicket(taskId)
    expect(downgradedTask.ok && downgradedTask.value.status).toBe('WAITING_HUMAN')
    expect(downgradedTask.ok && downgradedTask.value.pending_decision_id).not.toBeNull()

    // Enable high-autonomy -> re-eval via MT-064 (WAITING_HUMAN -> PR_READY) with 0 LLM calls
    await runRegisterCli([
      fixture.remoteUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-alice',
      '--confirm',
    ])
    const reeval = await tickTianwenSupervisor({ now: currentIso }, { taskId })
    expect(reeval.ok).toBe(true)
    expect(reeval.ok && reeval.value?.action).toBe('requeue_merge_gate')
    expect(reeval.ok && reeval.value?.status).toBe('PR_READY')

    const queued = await evaluateAndQueueMergeForReadyTicket({
      taskId,
      pullRequestStates: gateway,
      now: currentIso,
    })
    expect(queued.ok && queued.value[0]?.outcome).toBe('MERGING')
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      now: currentIso,
    })
    expect(gateway.mergeCalls[0]?.expectedHeadSha).toBe(gateway.headSha)
    await tickManagedWorkflow(worker, workflowId)
    await tickManagedWorkflow(worker, workflowId)
    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('DONE')
  })

  it('4. high_autonomy 敏感代码（migrations/001.sql）无加审 profile 严格阻断；补配 profile 后重排精确 SHA/diffDigest 加审并拒绝陈旧 SHA', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-sensitive-'))
    const fixture = await initGitFixture(dir)
    const { repoId, workflowId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      scopePaths: ['src', 'migrations'],
      highAutonomy: true,
      completionTarget: 'merged',
    })
    const taskId = taskIds[0]
    if (taskId === undefined) throw new Error('missing taskId')

    // Deliberately clear protected_paths in DB to simulate legacy misconfigured row without elevated profile -> must STILL fail closed pre-merge!
    await asOwner((c) =>
      c.query("UPDATE repo SET protected_paths='[]'::jsonb WHERE id=$1", [repoId]),
    )

    const gateway = new FakeDeliveryGateway()
    const worker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gateway,
      plan: async () => {
        const base = fixtureRoutePlan('XS', 1)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              ...base,
              tickets: base.tickets.map((t) => ({ ...t, scope_paths: ['src', 'migrations'] })),
            },
          },
        }
      },
      run: async (input) => {
        if (input.stage === 'execute') {
          await mkdir(join(input.workspace_path, 'migrations'), { recursive: true })
          await writeFile(
            join(input.workspace_path, 'migrations', '001.sql'),
            'CREATE TABLE t_test(id int);\n',
          )
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: add migration 001')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'migration',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: input.input_commit,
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
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: input.model_profile_override
                  ? `elevated:${input.model_profile_override}`
                  : 'normal review',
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
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Migration PR',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }

    for (let i = 0; i < 6; i++) {
      const r = await tickManagedTicket(worker, taskId)
      if (!r.ok) throw new Error(r.error.detail)
      if (r.value?.status === 'WAITING_GATEWAY') break
    }
    const pushRes4 = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      now: () => NOW,
    })
    expect(pushRes4.ok && pushRes4.value?.status).toBe('SUCCEEDED')
    const checkRes4 = await runCheckGatewayOnce({ checks: gateway, now: () => NOW })
    expect(checkRes4.ok && checkRes4.value?.status).toBe('READY')

    // Without elevated profile, runCheckGatewayOnce auto-evaluates pre-merge and MUST fail closed to WAITING_HUMAN even with empty protected_paths!
    const blockedTask = await getManagedTicket(taskId)
    expect(blockedTask.ok && blockedTask.value.status).toBe('WAITING_HUMAN')
    expect(blockedTask.ok && blockedTask.value.pending_decision_id).not.toBeNull()

    // Stale-SHA elevated review evidence must be rejected
    const staleGateRes = verifyElevatedReviewGate(
      {
        profile: 'strong-reviewer',
        requiredPasses: 1,
        completedPasses: 1,
        reviewedCommit: '0'.repeat(40),
        diffDigest: sha256Text('wrong'),
        openFindings: 0,
      },
      gateway.headSha,
      sha256Text('right'),
      { elevated_review_profile: 'strong-reviewer', elevated_review_passes: 1 },
    )
    expect(staleGateRes.ok).toBe(false)

    // Repeated supervisor tick BEFORE configuring profile does NOT bypass -> keeps WAITING_HUMAN
    const keepHuman = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
    expect(keepHuman.ok && keepHuman.value).toBeNull()

    // Now configure --elevated-review-profile strong-reviewer -> supervisor routes requeue_elevated_review -> READY/review
    await runRegisterCli([fixture.remoteUrl, '--elevated-review-profile', 'strong-reviewer'])
    const requeued = await tickTianwenSupervisor({ now: currentIso }, { taskId })
    expect(requeued.ok).toBe(true)
    expect(requeued.ok && requeued.value?.action).toBe('requeue_elevated_review')
    expect(requeued.ok && requeued.value?.status).toBe('READY')

    // Run review (now with elevated profile snapshot) -> MT-065 directly reuses READY checks -> PR_READY -> merge -> DONE
    const reviewTick = await tickManagedTicket(worker, taskId)
    expect(reviewTick.ok && reviewTick.value?.status).toBe('PR_READY')
    const mergedQueue = await evaluateAndQueueMergeForReadyTicket({
      taskId,
      pullRequestStates: gateway,
      now: currentIso,
    })
    expect(mergedQueue.ok && mergedQueue.value[0]?.outcome).toBe('MERGING')
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      now: currentIso,
    })
    await tickManagedWorkflow(worker, workflowId)
    await tickManagedWorkflow(worker, workflowId)
    const done = await getManagedTicket(taskId)
    expect(done.ok && done.value.status).toBe('DONE')
  })

  it('5. 硬红线负例保留且可解释审计，多次 tick 零循环、零 LLM 调用', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-redlines-'))
    const fixture = await initGitFixture(dir)
    const { repoId } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      highAutonomy: true,
      elevatedProfile: 'strong-reviewer',
    })
    // Configure explicit protected path deploy/**
    await runRegisterCli([fixture.remoteUrl, '--protected-paths', 'deploy/**'])

    const activePolicy = (await listDelegationPolicies(repoId)).find(
      (p) => p.revoked_at === undefined,
    )
    if (activePolicy === undefined) throw new Error('missing active policy')

    const makeBlockedTask = async (opts: {
      readonly category: string
      readonly kind?: DecisionRequest['kind']
      readonly env?: 'local' | 'production'
      readonly resources?: readonly string[]
      readonly lastError?: string
      readonly expiresAt?: string
      readonly humanConfirmed?: boolean
      readonly manualPause?: boolean
    }) => {
      const taskId = randomUUID()
      await asOwner(async (c) => {
        const digest = (
          await c.query<{ digest: string }>('SELECT digest FROM managed_package LIMIT 1')
        ).rows[0]?.digest
        if (digest === undefined) throw new Error('missing digest')
        const sha = await git(fixture.root, 'rev-parse', 'HEAD')
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, last_error, completion_target
           ) VALUES($1,$2,$3,$4,$5,$6,$7,'execute','WAITING_HUMAN',$8,'merged')`,
          [
            taskId,
            repoId,
            digest,
            `T-${taskId.slice(0, 6)}`,
            'Hard redline check',
            sha,
            fixture.root,
            opts.lastError ?? null,
          ],
        )
        const opened = await openDecisionRequestForTicket(
          {
            task_id: taskId,
            repo_id: repoId,
            stage: 'execute',
            attempt: 1,
            decision_key: `key.${taskId.slice(0, 8)}`,
            kind: opts.kind ?? 'design',
            question: '请所有者裁决',
            options: ['批准继续', '拒绝'],
            action_category: opts.category,
            impact: {
              environment: opts.env ?? 'local',
              reversibility: 'partially_reversible',
              affected_resources: [...(opts.resources ?? [`file:src/${taskId.slice(0, 6)}.ts`])],
            },
            workflow_digest: digest,
            initial_status: 'WAITING_HUMAN',
          },
          NOW,
          c,
        )
        if (!opened.ok) throw opened.error
        if (opts.expiresAt !== undefined) {
          await c.query(`UPDATE managed_decision_request SET expires_at=$2 WHERE id=$1`, [
            opened.value.id,
            opts.expiresAt,
          ])
        }
        await c.query(
          `UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
          [taskId, opened.value.id, opened.value.revision],
        )
        if (opts.humanConfirmed) {
          await resolveDecisionRequestByHumanInTx(c, {
            requestId: opened.value.id,
            revision: opened.value.revision,
            optionIndex: 0,
            rationale: 'human explicitly confirmed',
            now: NOW,
          })
          // keep request open on new revision in WAITING_HUMAN or resolve already tested; check explicit attribution:
          await c.query(`UPDATE managed_decision_request SET status='WAITING_HUMAN' WHERE id=$1`, [
            opened.value.id,
          ])
        }
        if (opts.manualPause) {
          await ticketEvent(c, taskId, 'ManagedTicketPaused', { note: 'operator manual pause' })
        }
      })
      return taskId
    }

    const tBiz = await makeBlockedTask({ category: 'business_tradeoff' })
    const tMustStop = await makeBlockedTask({ category: 'must_stop', lastError: 'MUST_STOP' })
    const tProdApproval = await makeBlockedTask({
      category: 'deploy.custom',
      kind: 'approval',
      env: 'production',
      resources: ['https://example.com/prod-env'],
    })
    const tProtected = await makeBlockedTask({
      category: 'scope_expansion',
      constraints: undefined,
      resources: ['deploy/prod.yaml'],
    } as Parameters<typeof makeBlockedTask>[0])
    const tPause = await makeBlockedTask({
      category: 'design',
      lastError: 'PAUSED: maintainer stopped',
      manualPause: true,
    })
    const tExpired = await makeBlockedTask({
      category: 'design',
      expiresAt: PAST,
    })

    // Verify forged input_digest proposal is strictly rejected
    const bizTask = await getManagedTicket(tBiz)
    if (!bizTask.ok || bizTask.value.pending_decision_id === null) throw new Error('missing biz')
    const bizPendingDecisionId = bizTask.value.pending_decision_id
    const forgedSubmit = await asRole('keel_control', (c) =>
      submitTianwenProposalInTx(
        c,
        bizPendingDecisionId,
        1,
        {
          schema_version: '1.0',
          request_id: bizPendingDecisionId,
          request_revision: 1,
          input_digest: '0'.repeat(64),
          recommendation: 'answer',
          answer_option_id: 'option-1',
          rationale: 'forged digest',
          claimed_evidence_grade: 'E0',
          basis_refs: [
            {
              kind: 'delegation_policy',
              id: activePolicy.id,
              version: activePolicy.version,
            },
          ],
          observed_fact_refs: [],
          assumptions: [],
          alternatives: [],
          unresolved_conflicts: [],
          missing_authority: [],
        },
        NOW,
      ),
    )
    expect(forgedSubmit.ok).toBe(false)

    // Repeated supervisor ticks must NEVER call decide or loop on these owner-only tasks
    let llmCalls = 0
    const decideSpy: ManagedTicketDecisionRunner = async () => {
      llmCalls++
      throw new Error('must not be called')
    }

    for (const id of [tBiz, tMustStop, tProdApproval, tProtected, tPause]) {
      const r1 = await tickTianwenSupervisor({ decide: decideSpy, now: () => NOW }, { taskId: id })
      expect(r1.ok && r1.value).toBeNull()
      const r2 = await tickTianwenSupervisor({ decide: decideSpy, now: () => NOW }, { taskId: id })
      expect(r2.ok && r2.value).toBeNull()
      const cur = await getManagedTicket(id)
      expect(cur.ok && cur.value.status).toBe('WAITING_HUMAN')
    }
    expect(llmCalls).toBe(0)

    // Verify explainable attribution event was recorded
    const bizAttrEvents = await asOwner((c) =>
      c.query<{ payload: { attribution?: string; ownerOnly?: boolean; ownerOnlyReason?: string } }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed'`,
        [tBiz],
      ),
    )
    expect(bizAttrEvents.rows).toHaveLength(1)
    expect(bizAttrEvents.rows[0]?.payload.ownerOnly).toBe(true)
    expect(bizAttrEvents.rows[0]?.payload.attribution).toBe('real_business_tradeoff')
    expect(bizAttrEvents.rows[0]?.payload.ownerOnlyReason?.length).toBeGreaterThan(5)

    // Expired request releases via deterministic expired_decision_wait, never delegated
    const expRes = await tickTianwenSupervisor(
      { decide: decideSpy, now: () => NOW },
      { taskId: tExpired },
    )
    expect(expRes.ok && expRes.value?.action).toBe('expire_stale_decision_request')
    expect(expRes.ok && expRes.value?.status).toBe('PAUSED')

    // Revoking policy blocks subsequent automated resolution
    await revokeDelegationPolicy(activePolicy.id, 'owner-alice', 'revoke test', NOW)
    const afterRevoke = await tickTianwenSupervisor(
      { decide: decideSpy, now: () => NOW },
      { taskId: tBiz },
    )
    expect(afterRevoke.ok && afterRevoke.value).toBeNull()
    expect(llmCalls).toBe(0)
  })

  it('6. 非业务例行故障退出（冷却到期->FAILED / CI_REWORK_LIMIT / HEAD_DRIFT_LIMIT / 预算耗尽->FAILED）绝不伪造 CANCELLED、不阻塞兄弟任务且计入自治分母', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-nonbiz-'))
    const fixture = await initGitFixture(dir)
    const { repoId, workflowId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      highAutonomy: true,
      elevatedProfile: 'strong-reviewer',
      routeSize: 'M',
      completionTarget: 'merged',
    })
    const [failingTaskId, siblingTaskId] = taskIds
    if (failingTaskId === undefined || siblingTaskId === undefined) throw new Error('missing tasks')

    // Case A: CHECK_REOBSERVE_EXHAUSTED max cooldowns expired -> FAILED
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='CHECK_REOBSERVE_EXHAUSTED: checks never started',
             handoff = jsonb_build_object(
               'supervision', jsonb_build_object(
                 'non_business_exit', jsonb_build_object(
                   'attribution', 'transient_resource_unavailable',
                   'code', 'CHECK_REOBSERVE_EXHAUSTED',
                   'reason', 'checks timeout exhausted',
                   'retry_condition', 'ci_checks_cooldown_or_remote_state_change',
                   'next_retry_at', $2::text,
                   'cooldown_attempts', 2,
                   'exited_at', $3::text
                 )
               )
             )
         WHERE id=$1`,
        [failingTaskId, RETRY_AT, NOW],
      ),
    )
    const exitCheck = await tickTianwenSupervisor({ now: currentIso }, { taskId: failingTaskId })
    expect(exitCheck.ok && exitCheck.value?.status).toBe('FAILED')
    expect(exitCheck.ok && exitCheck.value?.action).toBe('non_business_exit_failed')

    // Case B: Simulate CI_REWORK_LIMIT / HEAD_DRIFT_LIMIT / supervisor budget exhaustion in separate tasks under same repo
    const insertExtraTask = async (code: string, actionCategory: string) => {
      const id = randomUUID()
      const sha = await git(fixture.root, 'rev-parse', 'HEAD')
      const digest = (
        await asOwner((c) =>
          c.query<{ digest: string }>('SELECT digest FROM managed_package LIMIT 1'),
        )
      ).rows[0]?.digest
      if (digest === undefined) throw new Error('missing digest')
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, last_error, completion_target, handoff
           ) VALUES($1,$2,$3,$4,$5,$6,$7,'land','WAITING_HUMAN',$8,'merged',$9::jsonb)`,
          [
            id,
            repoId,
            digest,
            `T-${code}`,
            `Non-business ${code}`,
            sha,
            fixture.root,
            `${code}: non-business`,
            JSON.stringify({
              intake_autonomy_cohort: {
                stamped_at: NOW,
                cohort_source: 'intake_stamp',
                task_kind: 'managed_ticket',
                completion_target: 'merged',
                autonomy_preset: 'high_autonomy',
                auto_delivery_eligible: true,
                active_policy_uuid: null,
                active_policy_id: null,
                active_policy_version: null,
                ineligibility_reasons: [],
              },
              ...(code === 'HEAD_DRIFT_LIMIT'
                ? {
                    supervision: {
                      non_business_exit: {
                        attribution: 'transient_resource_unavailable',
                        code: 'HEAD_DRIFT_LIMIT',
                        reason: 'head drift limit exhausted',
                        retry_condition: 'remote_branch_stabilized_after_cooldown',
                        next_retry_at: RETRY_AT,
                        cooldown_attempts: 1,
                        exited_at: NOW,
                      },
                    },
                  }
                : {}),
            }),
          ],
        )
        const req = await openDecisionRequestForTicket(
          {
            task_id: id,
            repo_id: repoId,
            stage: 'land',
            attempt: 1,
            decision_key: `key.${code.toLowerCase()}`,
            kind: 'recovery',
            question: `non business ${code}`,
            options: ['continue', 'stop'],
            action_category: actionCategory,
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: [`task:${id}`],
            },
            workflow_digest: digest,
            initial_status: 'WAITING_HUMAN',
          },
          NOW,
          c,
        )
        if (!req.ok) throw req.error
        await c.query(
          `UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
          [id, req.value.id, req.value.revision],
        )
      })
      return id
    }

    const ciLimitTaskId = await insertExtraTask('CI_REWORK_LIMIT', 'ticket.ci.rework-limit')
    const rCi = await tickTianwenSupervisor({ now: () => NOW }, { taskId: ciLimitTaskId })
    expect(rCi.ok && rCi.value?.status).toBe('FAILED')
    const ciTask = await getManagedTicket(ciLimitTaskId)
    expect(ciTask.ok && ciTask.value.status).toBe('FAILED')

    // Sibling task in same multi-node workflow finishes DONE independently (and failed node is NEVER CANCELLED)
    const gateway = new FakeDeliveryGateway()
    const siblingWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: { usage: TEST_USAGE, output: fixtureRoutePlan('M', 2) },
      }),
      run: async (input) => {
        if (input.stage === 'execute') {
          await writeFile(
            join(input.workspace_path, 'src', 'index.ts'),
            'export const value = 99\n',
          )
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: sibling success')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'sibling done',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: input.input_commit,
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
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'ok',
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
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Sibling PR',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }
    for (let i = 0; i < 6; i++) {
      const r = await tickManagedTicket(siblingWorker, siblingTaskId)
      if (!r.ok) throw new Error(r.error.detail)
      if (r.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      now: currentIso,
    })
    await runCheckGatewayOnce({ checks: gateway, now: currentIso })
    await evaluateAndQueueMergeForReadyTicket({
      taskId: siblingTaskId,
      pullRequestStates: gateway,
      now: currentIso,
    })
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      now: currentIso,
    })
    const sibMerge = await getManagedTicket(siblingTaskId)
    expect(sibMerge.ok && sibMerge.value.status).toBe('MERGED')

    // Also test HEAD_DRIFT_LIMIT cooldown PAUSED -> expiry -> FAILED
    const driftTaskId = await insertExtraTask(
      'HEAD_DRIFT_LIMIT',
      'ticket.delivery.head-drift-limit',
    )
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL WHERE id=$1",
        [driftTaskId],
      ),
    )
    const driftFail = await tickTianwenSupervisor({ now: currentIso }, { taskId: driftTaskId })
    expect(driftFail.ok && driftFail.value?.status).toBe('FAILED')

    // evaluateAutonomyProductionReadiness preserves all failed tasks in denominator (never cancelled!)
    const afterSloIso = new Date(Date.now() + 25 * 3_600_000).toISOString()
    const report = await evaluateAutonomyProductionReadiness({
      repoId,
      windowDays: 2,
      until: afterSloIso,
      now: () => afterSloIso,
    })
    expect(report.cohorts.all_tasks.failed).toBeGreaterThanOrEqual(3)
    expect(report.cohorts.all_tasks.cancelled).toBe(0)
    expect(workflowId).toBeTruthy()
  })

  it('7. 受控工作流外技术扩圈：repo.default_scope_paths 内且无并行冲突生成关联子工作流；并行冲突/越界/敏感路径/撤销策略/目标变更全部拒绝', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-scope-followup-'))
    const fixture = await initGitFixture(dir)
    const { repoId, workflowId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      scopePaths: ['src'],
      defaultScopePaths: 'src,lib',
      highAutonomy: true,
      elevatedProfile: 'strong-reviewer',
      routeSize: 'M',
    })
    const [task1Id, task2Id] = taskIds
    if (task1Id === undefined || task2Id === undefined) throw new Error('missing tasks')

    const policies = await listDelegationPolicies(repoId)
    const activePolicies = policies.filter(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )

    // Snapshot original parent workflow graph nodes to prove immutability
    const parentNodesBefore = await asOwner((c) =>
      c.query<{ id: string; scope_paths: string[] }>(
        'SELECT id, scope_paths FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key',
        [workflowId],
      ),
    )

    const t1 = await getManagedTicket(task1Id)
    if (!t1.ok) throw new Error('missing t1')

    // Case A: Happy path via existing WAITING_HUMAN re-eval -> propose_repo_scope_followup -> child ROUTING workflow
    const opened = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: task1Id,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'scope_expansion.lib',
          kind: 'design',
          question: '需要修改 lib/shared.ts 以共享纯函数',
          options: ['扩展 scope_paths 到 lib/shared.ts 并继续', '停止'],
          action_category: 'scope_expansion',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['lib/shared.ts'],
          },
          workflow_digest: t1.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      ),
    )
    if (!opened.ok) throw opened.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [task1Id, opened.value.id, opened.value.revision],
      ),
    )

    const decideScope: ManagedTicketDecisionRunner = async (input) => {
      const facts = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
      const policy = activePolicies[0]
      const opt = facts.request.options[0]
      if (policy === undefined || opt === undefined) {
        throw new Error('missing active policy or request option')
      }
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            recommendation: 'answer',
            answer_option_id: opt.id,
            rationale:
              'lib/shared.ts 在所有者预授权 repo.default_scope_paths 内且无并行写冲突，发起受控后续子工作流',
            basis_refs: [
              {
                kind: 'delegation_policy',
                id: policy.id,
                version: policy.version,
              },
            ],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
            validation_plan: 'child workflow runs execute/verify/review/land and full checks',
            rollback_plan:
              'cancel or revert child workflow branch without mutating parent workflow',
          },
        },
      }
    }

    const resFollowup = await tickTianwenSupervisor(
      { decide: decideScope, now: currentIso },
      { taskId: task1Id },
    )
    expect(resFollowup.ok).toBe(true)
    expect(resFollowup.ok && resFollowup.value?.action).toBe('propose_repo_scope_followup')
    expect(resFollowup.ok && resFollowup.value?.status).toBe('PAUSED')

    const t1After = await getManagedTicket(task1Id)
    expect(t1After.ok && t1After.value.last_error).toMatch(/^SCOPE_FOLLOWUP_WORKFLOW:/)
    const childId =
      t1After.ok && t1After.value.last_error !== null
        ? t1After.value.last_error.slice('SCOPE_FOLLOWUP_WORKFLOW:'.length)
        : ''
    const childWf = await asOwner((c) =>
      c.query<{ id: string; status: string; scope_paths: string[] }>(
        'SELECT id, status, scope_paths FROM managed_workflow WHERE id=$1',
        [childId],
      ),
    )
    expect(childWf.rows[0]?.status).toBe('ROUTING')
    expect(childWf.rows[0]?.scope_paths).toContain('lib/shared.ts')

    // Executed parent workflow graph nodes remain completely immutable!
    const parentNodesAfter = await asOwner((c) =>
      c.query<{ id: string; scope_paths: string[] }>(
        'SELECT id, scope_paths FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key',
        [workflowId],
      ),
    )
    expect(parentNodesAfter.rows).toEqual(parentNodesBefore.rows)

    // Case B: Negative boundaries on spawnControlledScopeFollowupWorkflowInTx
    const libPkgPath = join(dir, `route-lib-${randomUUID()}.json`)
    await writeFile(
      libPkgPath,
      JSON.stringify(
        fixtureRoutePackage({
          completionTarget: 'merged',
          capabilityMode: 'needs-only',
        }),
      ),
    )
    const wf2 = await createManagedWorkflow(repoId, libPkgPath, 'Parallel lib workflow', {
      scopePaths: ['lib'],
      worktreeRoot: fixture.worktreeRoot,
    })
    if (!wf2.ok) throw new Error(wf2.error.detail)
    const baseLibPlan = fixtureRoutePlan('XS', 1)
    const libPlan = {
      ...baseLibPlan,
      tickets: baseLibPlan.tickets.map((t) => ({
        ...t,
        depends_on: [],
        scope_paths: ['lib'],
      })),
    }
    const libWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => ({ ok: true, value: { usage: TEST_USAGE, output: libPlan } }),
      run: async () => ({
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: { schema_version: '1.0', stage: 'execute', status: 'completed', summary: 'noop' },
        },
      }),
    }
    const wf2Routed = await tickManagedWorkflow(libWorker, wf2.value, { inlineTicket: false })
    if (!wf2Routed.ok) throw new Error(wf2Routed.error.detail)
    const wf2Mat = await tickManagedWorkflow(libWorker, wf2.value, { inlineTicket: false })
    if (!wf2Mat.ok) throw new Error(wf2Mat.error.detail)

    const badResults = await asRole('keel_control', async (c) => {
      const evalNow = currentIso()
      // 1. Out of repo.default_scope_paths (docs/other.md not in [src, lib])
      const outRepo = await spawnControlledScopeFollowupWorkflowInTx(c, {
        task: t1.value,
        rawPaths: ['docs/other.md'],
        activePolicies,
        now: evalNow,
      })
      // 2. Protected / sensitive path (migrations/001.sql)
      const hitSensitive = await spawnControlledScopeFollowupWorkflowInTx(c, {
        task: t1.value,
        rawPaths: ['migrations/001.sql'],
        activePolicies,
        now: evalNow,
      })
      // 3. Parallel write conflict with active workflow owning lib
      const parallelConflict = await spawnControlledScopeFollowupWorkflowInTx(c, {
        task: t1.value,
        rawPaths: ['lib/shared.ts'],
        activePolicies,
        now: evalNow,
      })
      // 4. Revoked policy
      const revoked = await spawnControlledScopeFollowupWorkflowInTx(c, {
        task: t1.value,
        rawPaths: ['lib/other.ts'],
        activePolicies: [],
        now: evalNow,
      })
      return { outRepo, hitSensitive, parallelConflict, revoked }
    })
    expect(badResults.outRepo.ok).toBe(false)
    expect(badResults.hitSensitive.ok).toBe(false)
    expect(badResults.parallelConflict.ok).toBe(false)
    expect(badResults.revoked.ok).toBe(false)

    // 5. Goal change (approval / production) must NOT trigger propose_repo_scope_followup
    const policy = activePolicies[0]
    if (policy === undefined) throw new Error('missing policy')
    const goalChanged = attributeEscalation({
      projectId: repoId,
      repoAutonomyPreset: 'high_autonomy',
      repoProtectedPaths: [],
      repoMaxAutoMergeFiles: 0,
      repoElevatedReview: { mode: 'on', paths: [], profile: 'strong-reviewer', passes: 1 },
      lastErrorCode: null,
      lastError: null,
      hasManualPauseEvent: false,
      hasHumanConfirmedResolution: false,
      request: makeSampleRequest({
        project_id: repoId,
        kind: 'approval',
        action_category: 'scope_expansion',
        impact: {
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: ['lib/shared.ts'],
        },
      }),
      latestResolution: null,
      latestProposal: null,
      activePolicies,
      allPolicies: policies,
      activeDecisions: [],
      mergeGovernance: null,
      scopeExpansion: {
        isScopeExpansion: true,
        requestedPaths: ['lib/shared.ts'],
        workflowScopePaths: ['src'],
        repoDefaultScopePaths: ['src', 'lib'],
        parallelConflicts: [],
      },
      authValidForChecks: null,
      headDriftReason: null,
      nowIso: currentIso(),
    })
    expect(goalChanged.ownerOnly).toBe(true)
    expect(goalChanged.recommendedExit).toBe('keep_waiting_human')
    expect(policy.id).toBeTruthy()
  })

  it('8. 并发与重启韧性：人工抢答不被覆盖、不抢占 PROCESSING 租约、policy-revoke 秒级 fail-closed、重启保留持久重评计数', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-374-concurrency-'))
    const fixture = await initGitFixture(dir)
    const { repoId, taskIds } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      highAutonomy: true,
      elevatedProfile: 'strong-reviewer',
    })
    const taskId = taskIds[0]
    if (taskId === undefined) throw new Error('missing taskId')
    const task = await getManagedTicket(taskId)
    if (!task.ok) throw new Error('missing task')

    const req = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'concurrency.check',
          kind: 'design',
          question: '并发与重启测试请求',
          options: ['继续（推荐）', '停止'],
          action_category: 'design',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['file:src/index.ts'],
          },
          workflow_digest: task.value.package_digest,
          initial_status: 'PROCESSING',
        },
        NOW,
        c,
      ),
    )
    if (!req.ok) throw req.error

    // 8a: Active PROCESSING lease is NEVER preempted by re-evaluation
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
             lease_token=$4, lease_until=$5
         WHERE id=$1`,
        [taskId, req.value.id, req.value.revision, randomUUID(), LEASE_UNTIL],
      )
    })
    let decideCalls = 0
    const runner: ManagedTicketDecisionRunner = async () => {
      decideCalls++
      throw new Error('should not preempt or override')
    }
    const busyTick = await tickTianwenSupervisor({ decide: runner, now: () => NOW }, { taskId })
    expect(busyTick.ok && busyTick.value).toBeNull()
    expect(decideCalls).toBe(0)

    // 8b: Human answer recorded concurrently -> human_confirmed is NEVER overwritten even after restart
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_decision_request SET status='WAITING_HUMAN' WHERE id=$1 AND revision=$2`,
        [req.value.id, req.value.revision],
      )
      await c.query(
        `UPDATE managed_ticket_task SET lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [taskId],
      )
      await resolveDecisionRequestByHumanInTx(c, {
        requestId: req.value.id,
        revision: req.value.revision,
        optionIndex: 0,
        rationale: 'operator decided concurrently',
        now: NOW,
      })
      // Even if a subsequent revision on the same request_id is still WAITING_HUMAN, re-eval MUST ignore human_confirmed
      await c.query(
        `INSERT INTO managed_decision_request(
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           node_id, attempt_id, decision_key, kind, question, options,
           constraints, missing_information, impact, action_category, workflow_digest,
           input_digest, status, created_at, updated_at
         )
         SELECT
           id, 2, idempotency_key || ':r2', project_id, repo_id, managed_ticket_task_id,
           node_id, attempt_id, decision_key, kind, question, options,
           constraints, missing_information, impact, action_category, workflow_digest,
           input_digest, 'WAITING_HUMAN', created_at, $2
         FROM managed_decision_request
         WHERE id=$1 AND revision=1`,
        [req.value.id, NOW],
      )
      await c.query(`UPDATE managed_ticket_task SET pending_decision_revision=2 WHERE id=$1`, [
        taskId,
      ])
    })
    resetSupervisorScanCursor()
    const afterHumanTick = await tickTianwenSupervisor(
      { decide: runner, now: currentIso },
      { taskId },
    )
    expect(afterHumanTick.ok && afterHumanTick.value).toBeNull()
    expect(decideCalls).toBe(0)

    // 8c: Persistent reeval_count + epoch state survives restart & concurrent policy-revoke fails closed without loop
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET pending_decision_id=NULL, pending_decision_revision=NULL
         WHERE id=$1`,
        [taskId],
      )
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2 WHERE id=$1 AND revision=2`,
        [req.value.id, currentIso()],
      )
    })
    const req2 = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 2,
          decision_key: 'concurrency.check.2',
          kind: 'design',
          question: '撤销策略与持久化计数测试',
          options: ['继续（推荐）', '停止'],
          action_category: 'design',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['file:src/index.ts'],
          },
          workflow_digest: task.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      ),
    )
    if (!req2.ok) throw req2.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [taskId, req2.value.id, req2.value.revision],
      ),
    )
    const activePolicy = (await listDelegationPolicies(repoId)).find(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    if (activePolicy === undefined) throw new Error('missing policy')
    const revoked = await revokeDelegationPolicy(
      activePolicy.id,
      'owner-alice',
      'concurrent revoke',
      currentIso(),
    )
    expect(revoked.ok).toBe(true)

    resetSupervisorScanCursor()
    const revokeTick = await tickTianwenSupervisor({ decide: runner, now: currentIso }, { taskId })
    expect(revokeTick.ok && revokeTick.value).toBeNull()
    expect(decideCalls).toBe(0)

    const persisted = await getManagedTicket(taskId)
    expect(
      persisted.ok &&
        (
          persisted.value.handoff as {
            supervision?: { human_reeval?: { reeval_count?: number; sql_epoch_tag?: string } }
          }
        )?.supervision?.human_reeval?.reeval_count,
    ).toBe(1)

    // Restart process cursor -> does NOT re-trigger once sql_epoch_tag matches
    resetSupervisorScanCursor()
    const tickAfterRestart = await tickTianwenSupervisor(
      { decide: runner, now: currentIso },
      { taskId },
    )
    expect(tickAfterRestart.ok && tickAfterRestart.value).toBeNull()
    expect(decideCalls).toBe(0)
  })

  it('9. #503 人离线混合队列：天问内部恢复 0 误问、真实业务升级替代 14 项菜单、投递前已解决不推送、答复自动续跑与存量清洗', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-503-askfirst-'))
    const fixture = await initGitFixture(dir)
    const { repoId } = await createRepoWorkflowTask({
      baseDir: dir,
      remoteUrl: fixture.remoteUrl,
      root: fixture.root,
      worktreeRoot: fixture.worktreeRoot,
      scopePaths: ['src'],
      highAutonomy: true,
      elevatedProfile: 'strong-reviewer',
    })
    await asOwner((c) => c.query(`UPDATE repo SET issue_writeback='comment' WHERE id=$1`, [repoId]))
    const pkgPath = join(dir, 'pkg-503.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureRoutePackage({ completionTarget: 'merged', capabilityMode: 'needs-only' }),
      ),
    )

    // 1. validateTianwenDecision 禁止在 owner_escalation 中夹带内部 14 项菜单动作
    const badEsc = validateTianwenDecision({
      recommendation: 'answer',
      answer_option_id: 'option-14',
      rationale: 'illegal leak test',
      basis_refs: [],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: ['need owner'],
      supervision_plan: {
        fault_class: 'business_or_redline_stop',
        root_cause_code: 'biz.choice',
        diagnosis: 'choice',
        recommended_action: 'escalate_human',
        expected_effect: 'ask owner',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: 'hold',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '请选择计费策略',
          options: ['rework: 内部恢复动作泄漏', '按月计费（推荐）'],
          why_owner_needed: '业务定价',
        },
      },
    })
    expect(badEsc.ok).toBe(false)

    // 构造 3 个离线任务：techTask (技术恢复，0卡片)、bizTaskA (真实业务取舍)、legacyTask (存量 14 项菜单行)
    const wfTech = await createManagedWorkflow(repoId, pkgPath, '技术恢复任务', {
      scopePaths: ['src'],
      worktreeRoot: fixture.worktreeRoot,
      externalIssue: 'acme/demo#5031',
    })
    const wfBiz = await createManagedWorkflow(repoId, pkgPath, '真实业务定价取舍', {
      scopePaths: ['src'],
      worktreeRoot: fixture.worktreeRoot,
      externalIssue: 'acme/demo#5032',
    })
    const wfLegacy = await createManagedWorkflow(repoId, pkgPath, '存量旧菜单清洗验证', {
      scopePaths: ['src'],
      worktreeRoot: fixture.worktreeRoot,
      externalIssue: 'acme/demo#5033',
    })
    if (!wfTech.ok || !wfBiz.ok || !wfLegacy.ok) throw new Error('workflow init failed')

    const dummyWorker: ManagedWorkflowWorker = {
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
      plan: async () => ({
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'main',
                ticket_id: 'JT-503',
                title: '单节点',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['完成'],
              },
            ],
          },
        },
      }),
      run: async () => ({
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'execute',
            status: 'completed',
            summary: 'ok',
            commit: fixture.root,
          },
        },
      }),
    }
    for (const wfId of [wfTech.value, wfBiz.value, wfLegacy.value]) {
      const s1 = await tickManagedWorkflow(dummyWorker, wfId)
      expect(s1.ok).toBe(true)
      const s2 = await tickManagedWorkflow(dummyWorker, wfId)
      expect(s2.ok).toBe(true)
    }
    const rawIds = await asOwner(async (c) => {
      const getTid = async (wfId: string) =>
        (
          await c.query<{ ticket_task_id: string }>(
            'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
            [wfId],
          )
        ).rows[0]?.ticket_task_id
      return {
        techId: await getTid(wfTech.value),
        bizId: await getTid(wfBiz.value),
        legacyId: await getTid(wfLegacy.value),
      }
    })
    if (!rawIds.techId || !rawIds.bizId || !rawIds.legacyId) throw new Error('missing tasks')
    const taskIds = {
      techId: rawIds.techId,
      bizId: rawIds.bizId,
      legacyId: rawIds.legacyId,
    }
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_BUG: need fix' WHERE id=$1 OR id=$2`,
        [taskIds.techId, taskIds.bizId],
      ),
    )

    const policies = (await listDelegationPolicies(repoId)).filter(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    const activePolicy = policies[0]
    if (activePolicy === undefined) throw new Error('missing active policy')

    // Case 1: techTask 由天问自动选 rework 恢复 -> status=READY，无 owner 卡片，无 waiting_human 外推
    const decideTech: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      const reworkOpt = parsed.request.options.find((o) => o.text.startsWith('rework:'))
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'answer',
            answer_option_id: reworkOpt?.id ?? 'option-3',
            rationale: '测试断言缺失，自动回到 execute 补齐',
            basis_refs: [
              { kind: 'delegation_policy', id: activePolicy.id, version: activePolicy.version },
            ],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
            validation_plan: 'pnpm run check',
            rollback_plan: 'git reset',
            supervision_plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'verify.assertion_fix',
              diagnosis: '修复单元测试即可恢复',
              recommended_action: 'rework',
              guidance: '补充缺失边界断言后重跑 verify',
              expected_effect: '进入 READY 继续 execute',
              rescue_budget: { max_rescue_attempts: 2 },
              rollback_method: '保留分支快照',
            },
          } as unknown as TianwenDecision,
        },
      }
    }
    resetSupervisorScanCursor()
    const techRes = await tickTianwenSupervisor({ decide: decideTech }, { taskId: taskIds.techId })
    expect(techRes.ok && techRes.value?.status).toBe('READY')

    // Case 2: bizTaskA 需要真实业务定夺 -> rev 1 (14 项菜单) 被 SUPERSEDED，rev 2 (干净 3 项 AskFirst) 为 WAITING_HUMAN
    const decideBiz: ManagedTicketDecisionRunner = async (input) => {
      const parsed = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as {
        request: { options: readonly { readonly id: string; readonly text: string }[] }
      }
      const escOpt = parsed.request.options.find((o) => o.text.startsWith('escalate_human:'))
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'answer',
            answer_option_id: escOpt?.id ?? 'option-14',
            operator_summary: '计费口径存在两种合法方案，请确认采用按量阶梯或包月固定收费。',
            rationale: '两种计费模式对应不同商业合同，AI 无法代为决定。',
            basis_refs: [
              { kind: 'delegation_policy', id: activePolicy.id, version: activePolicy.version },
            ],
            assumptions: [],
            alternatives: ['按量阶梯计费（推荐）', '包月固定额度计费'],
            unresolved_conflicts: [],
            missing_authority: ['计费商业策略需项目所有者亲自拍板'],
            validation_plan: '人工选择后继续实现并跑通测试',
            rollback_plan: '停止并保留现状',
            supervision_plan: {
              fault_class: 'business_or_redline_stop',
              root_cause_code: 'business.billing_model',
              diagnosis: '按量计费与包月固定额度均合理且互斥',
              recommended_action: 'escalate_human',
              expected_effect: '仅呈报一张干净的业务二选一 AskFirst 决策卡',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保留现场等待所有者裁决',
              owner_escalation: {
                kind: 'business_tradeoff',
                question: '计费接口应采用哪种商业定价模型？（不依赖计费的其他任务继续交付）',
                options: [
                  '采用按量阶梯计费并继续执行（推荐）',
                  '采用包月固定额度并继续执行',
                  '取消并停止当前计费需求开发',
                ],
                why_owner_needed: '两种商业定价模型均合法且无法从代码/文档推断。',
              },
            },
          } as unknown as TianwenDecision,
        },
      }
    }
    resetSupervisorScanCursor()
    const bizRes = await tickTianwenSupervisor({ decide: decideBiz }, { taskId: taskIds.bizId })
    expect(bizRes.ok && bizRes.value?.status).toBe('WAITING_HUMAN')

    const bizTaskRow = await getManagedTicket(taskIds.bizId)
    if (!bizTaskRow.ok || !bizTaskRow.value.pending_decision_id)
      throw new Error('missing biz decision')
    expect(bizTaskRow.value.pending_decision_revision).toBe(2)

    const revRows = (
      await asOwner((c) =>
        c.query<{
          revision: number
          status: string
          action_category: string
          options: ReadonlyArray<{ readonly id: string; readonly text: string }>
        }>(
          'SELECT revision, status, action_category, options FROM managed_decision_request WHERE id=$1 ORDER BY revision',
          [bizTaskRow.value.pending_decision_id],
        ),
      )
    ).rows
    expect(revRows.map((r) => ({ revision: r.revision, status: r.status }))).toEqual([
      { revision: 1, status: 'SUPERSEDED' },
      { revision: 2, status: 'WAITING_HUMAN' },
    ])
    expect(isInternalSupervisoryMenuOptions(revRows[0]?.options ?? [])).toBe(true)
    expect(isInternalSupervisoryMenuOptions(revRows[1]?.options ?? [])).toBe(false)
    expect(revRows[1]?.options.map((o) => o.text)).toEqual([
      '采用按量阶梯计费并继续执行（推荐）',
      '采用包月固定额度并继续执行',
      '取消并停止当前计费需求开发',
    ])

    // 存量兼容性验证：注入一条遗留的带 14 项菜单且 status='WAITING_HUMAN' 的行，验证查询卡、inspectWork 和 UI projection 均自动清洗
    const legacyTask = await getManagedTicket(taskIds.legacyId)
    if (!legacyTask.ok) throw new Error('missing legacy task')
    const legacyOpen = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: taskIds.legacyId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'managed.supervisor_recovery.legacy',
          kind: 'recovery',
          question: '存量测试：遇到依赖或验证问题，请决定。',
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          action_category: 'supervisor_recovery',
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${taskIds.legacyId}`],
          },
          workflow_digest: legacyTask.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      ),
    )
    if (!legacyOpen.ok) throw legacyOpen.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [taskIds.legacyId, legacyOpen.value.id, legacyOpen.value.revision],
      ),
    )

    // 检查 owner_decision_card（仅 2 张 WAITING_HUMAN 卡：bizTaskA 干净 + legacy 清洗；techTask 0 张）
    const attention = await queryOwnerAttentionProjection({ repoId })
    expect(attention.needs_owner).toHaveLength(2)
    for (const card of attention.needs_owner) {
      expect(isInternalSupervisoryMenuOptions(card.options)).toBe(false)
      expect(card.options.length).toBeLessThanOrEqual(4)
      expect(card.why_ai_cannot_proceed.trim().length).toBeGreaterThan(0)
    }
    // inspectWork 清洗存量行 & 呈现干净 biz 卡
    const inspectedBiz = await inspectWork(`ticket:${taskIds.bizId}`)
    expect(inspectedBiz.ok).toBe(true)
    if (
      inspectedBiz.ok &&
      'owner_decisions' in inspectedBiz.value &&
      Array.isArray(inspectedBiz.value.owner_decisions)
    ) {
      expect(inspectedBiz.value.owner_decisions[0]?.options.length).toBe(3)
      expect(
        isInternalSupervisoryMenuOptions(inspectedBiz.value.owner_decisions[0]?.options ?? []),
      ).toBe(false)
    }
    const inspectedLegacy = await inspectWork(`ticket:${taskIds.legacyId}`)
    expect(inspectedLegacy.ok).toBe(true)
    if (
      inspectedLegacy.ok &&
      'owner_decisions' in inspectedLegacy.value &&
      Array.isArray(inspectedLegacy.value.owner_decisions)
    ) {
      expect(
        isInternalSupervisoryMenuOptions(inspectedLegacy.value.owner_decisions[0]?.options ?? []),
      ).toBe(false)
    }

    // UI 投影：PROCESSING supervisor_recovery 不露出 managed_override；WAITING_HUMAN 存量 14 项不漏到 UI gate 或 dialogue
    const legacyDetailBase = {
      ...legacyTask.value,
      handoff: null,
      status: 'WAITING_HUMAN',
      pending_decision_id: legacyOpen.value.id,
      pending_decision_revision: legacyOpen.value.revision,
      repo: fixture.remoteUrl,
      repo_provider: 'github' as const,
    }
    const processingUi = projectTicketViewModel({
      ticket: legacyDetailBase,
      node: null,
      siblings: [],
      stages: [],
      events: [],
      decisions: [{ ...legacyOpen.value, status: 'PROCESSING', updated_at: NOW }],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [],
      evidence: [],
      specSupplements: [],
    })
    expect(processingUi.inspector.gate).toBeNull()
    expect(processingUi.inspector.dialogueMessages.some((m) => m.sender === 'agent')).toBe(false)

    const sanitizedLegacyUi = projectTicketViewModel({
      ticket: legacyDetailBase,
      node: null,
      siblings: [],
      stages: [],
      events: [],
      decisions: [{ ...legacyOpen.value, updated_at: NOW }],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [],
      evidence: [],
      specSupplements: [],
    })
    expect(sanitizedLegacyUi.inspector.gate?.kind).toBe('managed_decision')
    expect(isInternalSupervisoryMenuOptions(sanitizedLegacyUi.inspector.gate?.options ?? [])).toBe(
      false,
    )

    // 过期 rev 1 回答被拒绝；回答 clean rev 2 自动续跑（READY），再重复回答 rev 2 被拒绝（CONFLICT）
    const staleAns = await answerManagedTicketDecision(
      bizTaskRow.value.pending_decision_id,
      1,
      'option-1',
      currentIso(),
    )
    expect(staleAns.ok).toBe(false)

    const ownerAns = await answerManagedTicketDecision(
      bizTaskRow.value.pending_decision_id,
      2,
      'option-1',
      currentIso(),
    )
    expect(ownerAns.ok).toBe(true)
    expect(ownerAns.ok && ownerAns.value.taskStatus).toBe('READY')
    const resumedBiz = await getManagedTicket(taskIds.bizId)
    expect(resumedBiz.ok && resumedBiz.value.status).toBe('READY')
    expect(resumedBiz.ok && resumedBiz.value.pending_decision_id).toBeNull()

    const dupAns = await answerManagedTicketDecision(
      bizTaskRow.value.pending_decision_id,
      2,
      'option-1',
      currentIso(),
    )
    expect(dupAns.ok).toBe(false)

    // 投递前核验：bizTaskA 已被 owner 答复为 READY，drainIssueWriteback 跳过推送该 waiting_human 评论！
    let createCommentCalls = 0
    await drainIssueWriteback(
      {
        listIssueComments: async () => ok({ comments: [], truncated: false }),
        issueActor: async () => ok('keel-bot'),
        createIssueComment: async (_u, _n, body) => {
          createCommentCalls += 1
          return ok({
            id: createCommentCalls,
            url: `https://example.invalid/${body.length}`,
            body,
            author: 'keel-bot',
            createdAt: currentIso(),
          })
        },
        closeIssue: async () => ok(undefined),
      },
      currentIso(),
      { workflowId: wfBiz.value },
    )
    // wfBiz 只应发送 accepted，等待人工卡片因为投递前已解决被抑制（suppressed_already_resolved）
    const bizDeliveries = (
      await asOwner((c) =>
        c.query<{ event_name: string; comment_id: string | null }>(
          `SELECT event_name, comment_id FROM issue_delivery WHERE managed_workflow_id=$1 ORDER BY id`,
          [wfBiz.value],
        ),
      )
    ).rows
    expect(
      bizDeliveries.some((d) => d.event_name === 'waiting_human' && d.comment_id === null),
    ).toBe(true)
    expect(createCommentCalls).toBe(1) // 仅 accepted 评论，waiting_human 0 推送

    // 所有者选择拒绝（option-2 on legacyTask）-> 干净取消（CANCELLED），不反悔续跑
    const cleanLegacyAns = await answerManagedTicketDecision(
      legacyOpen.value.id,
      1,
      'option-14',
      currentIso(),
    )
    expect(cleanLegacyAns.ok).toBe(true) // legacy test note: option-14 is escalate_human on raw row; now test explicit reject option
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='READY' WHERE id=$1 AND status='CANCELLED'`, [
        taskIds.legacyId,
      ]),
    )
    const cancelTaskReq = await openDecisionRequestForTicket(
      {
        task_id: taskIds.legacyId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 2,
        decision_key: 'biz.reject_check',
        kind: 'preference',
        question: '是否继续实施？',
        options: ['继续（推荐）', '取消并停止当前计费需求开发'],
        action_category: 'owner_business_tradeoff',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/billing.ts'],
        },
        workflow_digest: legacyTask.value.package_digest,
        initial_status: 'WAITING_HUMAN',
      },
      NOW,
    )
    if (!cancelTaskReq.ok) throw cancelTaskReq.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [taskIds.legacyId, cancelTaskReq.value.id, cancelTaskReq.value.revision],
      ),
    )
    const rejectedAns = await answerManagedTicketDecision(
      cancelTaskReq.value.id,
      1,
      'option-2',
      currentIso(),
    )
    expect(rejectedAns.ok && rejectedAns.value.taskStatus).toBe('CANCELLED')
    const afterReject = await getManagedTicket(taskIds.legacyId)
    expect(afterReject.ok && afterReject.value.status).toBe('CANCELLED')
  })
})
