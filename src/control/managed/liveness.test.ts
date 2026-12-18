import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { makeError, ok, type Result } from '../../contracts/errors.js'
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
  PullRequestCommitInput,
  PullRequestCommitProvenance,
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
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import {
  listDelegationPolicies,
  openDecisionRequestForTicket,
  resolveDecisionRequestByHumanInTx,
  revokeDelegationPolicy,
} from './decision-store.js'
import {
  MAX_NON_BUSINESS_COOLDOWN_RETRIES,
  type NonBusinessExitMetadata,
} from './escalation-policy.js'
import {
  computeMeaningfulProgressFromRecords,
  evaluateTicketLiveness,
  LIFECYCLE_LIVENESS_MATRIX,
  LOCAL_VERIFICATION_PROGRESS_EVENT,
  type TicketLivenessFacts,
} from './liveness-policy.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { recordDelegationPolicy } from './policy-store.js'
import { writeRunningStageEvent } from './stage-progress-event.js'
import { reconcileStopRuleCatalog } from './stop-rule-catalog.js'
import { tryDeterministicRecovery } from './supervisor-deterministic.js'
import { readHeartbeatStallForFenceInTx, selectAnomalyCandidates } from './supervisor-scanner.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { cancelManagedTicket, pauseManagedTicket } from './ticket-control.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { claimManagedTicketTask, withManagedTicketClaim } from './ticket-store.js'
import { tickPendingTicketTianwen } from './ticket-tianwen.js'
import { diffDigest } from './ticket-workspace.js'
import { summarizeWorkflowNodes } from './workflow-archive.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)
const NOW = '2026-12-07T12:00:00.000Z'
const TEST_USAGE = {
  tokens_in: 100,
  tokens_out: 50,
  cost_usd: 0.01,
  cost_basis: 'billed' as const,
}

function makeBaseFacts(overrides: Partial<TicketLivenessFacts> = {}): TicketLivenessFacts {
  return {
    status: 'READY',
    currentStage: 'execute',
    completionTarget: 'merged',
    attempts: 0,
    maxAttempts: 5,
    leaseToken: null,
    leaseUntil: null,
    pendingDecisionId: null,
    lastError: null,
    handoff: {},
    createdAt: '2026-12-07T11:00:00.000Z',
    updatedAt: '2026-12-07T11:00:00.000Z',
    activeDecisionStatus: null,
    activeDecisionCategory: null,
    activeDecisionExpiresAt: null,
    activeDecisionCreatedAt: null,
    hasUncertainOutbox: false,
    hasExpiredExecutingOutbox: false,
    hasInflightOutbox: false,
    latestOutboxStatus: null,
    latestOutboxAction: null,
    latestOutboxLeaseUntil: null,
    latestOutboxNextAttemptAt: null,
    latestOutboxUpdatedAt: null,
    latestOutboxCreatedAt: null,
    latestCheckTargetId: null,
    latestCheckStatus: null,
    latestCheckDeadlineAt: null,
    latestCheckReobserveDeadlineAt: null,
    latestCheckLeaseUntil: null,
    latestCheckUpdatedAt: null,
    lastMeaningfulProgressAt: '2026-12-07T11:50:00.000Z',
    lastHeartbeatAt: null,
    hasManualPauseEvent: false,
    worktreeAnomalyKind: null,
    recentFailedStageCount: 0,
    ...overrides,
  }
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

async function initGitFixture(baseDir: string) {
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
  await git(root, 'commit', '-m', 'initial')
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
  return repo.id
}

class StubGitHubGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  prState: 'open' | 'closed' = 'open'
  merged = false
  headSha = ''
  headBranch = 'ai/liveness'
  prNumber = 373
  checkConclusion: 'success' | 'pending' = 'success'

  constructor(private readonly bareRemotePath: string) {}

  private async remoteHeadSha(branch: string): Promise<string | null> {
    try {
      return await run(
        'git',
        [
          '--git-dir',
          this.bareRemotePath,
          'rev-parse',
          '--verify',
          `refs/heads/${branch}^{commit}`,
        ],
        { encoding: 'utf8' },
      ).then((r) => r.stdout.trim())
    } catch {
      return null
    }
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    this.headSha = (await this.remoteHeadSha(input.headBranch)) ?? ''
    return ok({
      number: this.prNumber,
      url: `https://example.test/pr/${this.prNumber}`,
      created: true,
    })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const liveSha = (await this.remoteHeadSha(this.headBranch)) ?? this.headSha
    return ok({
      number: this.prNumber,
      url: `https://example.test/pr/${this.prNumber}`,
      state: this.prState,
      merged: this.merged,
      mergedAt: this.merged ? new Date().toISOString() : null,
      mergeSha: this.merged ? liveSha : null,
      closedAt: this.merged ? new Date().toISOString() : null,
      headSha: liveSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles(
    _input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    return ok([{ filename: 'src/liveness-e2e.ts', previousFilename: null }])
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

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.prState = 'closed'
    this.merged = true
    return ok({
      merged: true,
      sha: input.expectedHeadSha,
      message: 'merged',
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const actualHead = (await this.remoteHeadSha(this.headBranch)) ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'example/liveness',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: `https://example.test/pr/${input.prNumber}`,
      prState: this.prState,
      prMergeable: true,
      prMergeableState: 'clean',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: actualHead,
      observedAt: input.observedAt,
      checks: input.requiredChecks.map((name, index) => ({
        name,
        source: 'check_run',
        conclusion: this.checkConclusion,
        externalId: `cr-${index}-${actualHead.slice(0, 8)}`,
        detailsUrl: `https://example.test/runs/${index}`,
      })),
    })
  }
}

async function seedRawRepoAndPackage(): Promise<{
  readonly repoId: string
  readonly digest: string
}> {
  const repoId = randomUUID()
  const digest = sha256Text(`pkg-${repoId}`)
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path)
       VALUES($1, 'github', $2, 'main', $3)`,
      [repoId, `https://example.test/${repoId}.git`, `/tmp/keel-liveness-${repoId}`],
    )
    await c.query(`INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb)`, [digest])
  })
  return { repoId, digest }
}

async function insertRawTask(input: {
  readonly repoId: string
  readonly digest: string
  readonly id?: string
  readonly title?: string
  readonly status?: string
  readonly stage?: string
  readonly baselineCommit?: string
  readonly worktreePath?: string
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly attempts?: number
  readonly maxAttempts?: number
  readonly leaseToken?: string | null
  readonly leaseUntil?: string | null
  readonly lastError?: string | null
  readonly handoff?: Record<string, unknown>
  readonly createdAt?: string
  readonly updatedAt?: string
}): Promise<string> {
  const id = input.id ?? randomUUID()
  const createdAt = input.createdAt ?? '2026-12-07T08:00:00.000Z'
  const updatedAt = input.updatedAt ?? createdAt
  await asOwner((c) =>
    c.query(
      `INSERT INTO managed_ticket_task(
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target,
         attempts, max_attempts, lease_token, lease_until,
         last_error, handoff, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13, $14::timestamptz,
         $15, $16::jsonb, $17::timestamptz, $18::timestamptz
       )`,
      [
        id,
        input.repoId,
        input.digest,
        `T-${id.slice(0, 6)}`,
        input.title ?? `Task ${id.slice(0, 6)}`,
        input.baselineCommit ?? '0'.repeat(40),
        input.worktreePath ?? `/tmp/keel-wt-${id}`,
        input.stage ?? 'execute',
        input.status ?? 'READY',
        input.completionTarget ?? 'merged',
        input.attempts ?? 0,
        input.maxAttempts ?? 5,
        input.leaseToken ?? null,
        input.leaseUntil ?? null,
        input.lastError ?? null,
        JSON.stringify(input.handoff ?? {}),
        createdAt,
        updatedAt,
      ],
    ),
  )
  return id
}

async function seedCheckTargetFixture(input: {
  readonly repoId: string
  readonly taskId: string
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly headBranch: string
  readonly headSha: string
  readonly diffDigest: string
  readonly prNumber: number
  readonly prUrl: string
  readonly requiredChecks: readonly string[]
  readonly deadlineAt: string
  readonly createdAt: string
  readonly updatedAt: string
}): Promise<void> {
  const remoteUrl = `https://example.test/${input.repoId}.git`
  const intentId = randomUUID()
  const permitId = randomUUID()
  const targetId = randomUUID()
  await asOwner(async (c) => {
    const existingPolicy = await c.query<{ id: string }>(
      `SELECT id FROM managed_delegation_policy
       WHERE project_id=$1 AND policy_id='liveness-test-policy' AND version=1`,
      [input.repoId],
    )
    let policyId = existingPolicy.rows[0]?.id
    if (policyId === undefined) {
      policyId = randomUUID()
      await c.query(
        `INSERT INTO managed_delegation_policy(
           id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules
         ) VALUES ($1,'liveness-test-policy',1,$2,'owner-test','2026-12-07T00:00:00.000Z'::timestamptz,'2026-12-07T00:00:00.000Z'::timestamptz,'[{"id":"rule-1","action":"push_and_pr"}]'::jsonb)`,
        [policyId, input.repoId],
      )
    }

    await c.query(
      `INSERT INTO managed_action_intent(
         id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
         head_sha, diff_digest, environment, reversibility, affected_resources,
         pr_title, pr_body, idempotency_key, created_at
       ) VALUES (
         $1, $2, $3, $3, 'push_and_pr', $4, 'main', $5,
         $6, $7, 'production', 'reversible', '["branch:main"]'::jsonb,
         'test pr', 'test', $8, $9::timestamptz
       )`,
      [
        intentId,
        input.taskId,
        input.repoId,
        remoteUrl,
        input.headBranch,
        input.headSha,
        input.diffDigest,
        `intent-${intentId}`,
        input.createdAt,
      ],
    )

    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action,
         authorization_kind, authorization_id, authorization_version, authorization_rule_id,
         authorization_digest, expected_sha, diff_digest, target_digest, required_checks,
         environment, idempotency_key, issued_at, expires_at, status, created_at
       ) VALUES (
         $1, $2, $3, $3, 'push_and_pr',
         'delegation_policy', $4, 1, 'rule-1',
         $5, $6, $7, $8, $9::jsonb,
         'production', $10, '2026-12-07T09:00:00.000Z'::timestamptz, '2026-12-07T15:00:00.000Z'::timestamptz, 'CONSUMED', $11::timestamptz
       )`,
      [
        permitId,
        intentId,
        input.repoId,
        policyId,
        sha256Text('liveness-policy'),
        input.headSha,
        input.diffDigest,
        sha256Text(`target-${input.prNumber}`),
        JSON.stringify(input.requiredChecks),
        `permit-${permitId}`,
        input.createdAt,
      ],
    )

    await c.query(
      `INSERT INTO managed_check_target(
         id, action_intent_id, permit_id, task_id, project_id, repo_id,
         remote_url, base_branch, head_branch, head_sha, diff_digest,
         authorization_id, authorization_version, pr_number, pr_url,
         required_checks, status, deadline_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $5,
         $6, 'main', $7, $8, $9,
         $10, 1, $11, $12,
         $13::jsonb, $14, $15::timestamptz, $16::timestamptz, $17::timestamptz
       )`,
      [
        targetId,
        intentId,
        permitId,
        input.taskId,
        input.repoId,
        remoteUrl,
        input.headBranch,
        input.headSha,
        input.diffDigest,
        policyId,
        input.prNumber,
        input.prUrl,
        JSON.stringify(input.requiredChecks),
        input.status,
        input.deadlineAt,
        input.createdAt,
        input.updatedAt,
      ],
    )
  })
}

describe('全生命周期活性策略与监督活性保证 (#373)', () => {
  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    await closePool()
  })

  it('纯策略矩阵覆盖全部非终态并严格区分纯心跳与有效业务进展', () => {
    const matrixStatuses = new Set(LIFECYCLE_LIVENESS_MATRIX.map((r) => r.status))
    for (const status of [
      'READY',
      'RUNNING',
      'WAITING_HUMAN',
      'WAITING_GATEWAY',
      'PAUSED',
      'PR_OPENED',
      'CHECKING',
      'PR_READY',
      'PR_CHECKS_FAILED',
      'MERGING',
      'MERGED',
    ] as const) {
      expect(matrixStatuses.has(status)).toBe(true)
    }

    const progress = computeMeaningfulProgressFromRecords({
      taskCreatedAt: '2026-12-07T10:00:00.000Z',
      stages: [{ started_at: '2026-12-07T10:05:00.000Z', ended_at: null }],
      events: [
        {
          type: 'ManagedTicketProgress',
          payload: { kind: 'heartbeat', observedAt: '2026-12-07T11:55:00.000Z' },
          occurred_at: '2026-12-07T11:55:00.000Z',
        },
        {
          type: 'ManagedTicketProgress',
          payload: { kind: 'keepalive', observedAt: '2026-12-07T11:58:00.000Z' },
          occurred_at: '2026-12-07T11:58:00.000Z',
        },
      ],
    })
    expect(progress.lastMeaningfulProgressAt).toBe('2026-12-07T10:05:00.000Z')
    expect(progress.lastHeartbeatAt).toBe('2026-12-07T11:58:00.000Z')

    const heartbeatStall = evaluateTicketLiveness(
      makeBaseFacts({
        status: 'RUNNING',
        leaseToken: randomUUID(),
        leaseUntil: '2026-12-07T12:05:00.000Z',
        lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
        lastHeartbeatAt: progress.lastHeartbeatAt,
      }),
      NOW,
    )
    expect(heartbeatStall.liveness_state).toBe('anomalous')
    expect(heartbeatStall.anomaly).toBe('heartbeat_only_stall')
    expect(heartbeatStall.owner).toBe('tianwen_supervisor')

    const toolActive = computeMeaningfulProgressFromRecords({
      taskCreatedAt: '2026-12-07T10:00:00.000Z',
      stages: [{ started_at: '2026-12-07T10:05:00.000Z', ended_at: null }],
      events: [
        {
          type: 'ManagedTicketProgress',
          payload: { kind: 'tool_use', observedAt: '2026-12-07T11:50:00.000Z' },
          occurred_at: '2026-12-07T11:50:00.000Z',
        },
      ],
    })
    const activeRunning = evaluateTicketLiveness(
      makeBaseFacts({
        status: 'RUNNING',
        leaseToken: randomUUID(),
        leaseUntil: '2026-12-07T12:05:00.000Z',
        lastMeaningfulProgressAt: toolActive.lastMeaningfulProgressAt,
        lastHeartbeatAt: toolActive.lastHeartbeatAt,
      }),
      NOW,
    )
    expect(activeRunning.liveness_state).toBe('active')
    expect(activeRunning.anomaly).toBeNull()
    expect(activeRunning.owner).toBe('ticket_worker')

    // 全生命周期典型分支核对
    expect(evaluateTicketLiveness(makeBaseFacts({ status: 'DONE' }), NOW).liveness_state).toBe(
      'terminal',
    )
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({ status: 'PAUSED', lastError: 'PAUSED: 人工检查' }),
        NOW,
      ).owner,
    ).toBe('human_operator')
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({ status: 'PAUSED', lastError: 'SYSTEMIC_ISSUE_WAIT:#88' }),
        NOW,
      ).owner,
    ).toBe('systemic_reconciler')
    expect(
      evaluateTicketLiveness(makeBaseFacts({ status: 'READY', attempts: 5, maxAttempts: 5 }), NOW)
        .anomaly,
    ).toBe('ready_budget_exhausted')
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({
          status: 'WAITING_GATEWAY',
          hasInflightOutbox: false,
          updatedAt: '2026-12-07T11:00:00.000Z',
        }),
        NOW,
      ).anomaly,
    ).toBe('orphaned_gateway_wait')
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({
          status: 'PR_OPENED',
          latestCheckTargetId: null,
          updatedAt: '2026-12-07T11:00:00.000Z',
        }),
        NOW,
      ).anomaly,
    ).toBe('missing_check_target')
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({
          status: 'PR_READY',
          completionTarget: 'merged',
          updatedAt: '2026-12-07T11:00:00.000Z',
        }),
        NOW,
      ).anomaly,
    ).toBe('stalled_pr_ready')
    expect(
      evaluateTicketLiveness(
        makeBaseFacts({
          status: 'MERGED',
          updatedAt: '2026-12-07T11:59:00.000Z',
        }),
        NOW,
      ).owner,
    ).toBe('workflow_archive')
  })

  it('消除 LIMIT 32 饥饿：40 个被跳过旧任务排在前面时，第 41 个可恢复任务 1 轮命中恢复且健康任务零干扰', async () => {
    const { repoId, digest } = await seedRawRepoAndPackage()
    const skippedIds: string[] = []

    for (let i = 0; i < 40; i++) {
      const ts = new Date(Date.parse('2026-12-07T08:00:00.000Z') + i * 1_000).toISOString()
      const kind = i % 5
      if (kind === 0) {
        // 正常 READY
        skippedIds.push(
          await insertRawTask({ repoId, digest, status: 'READY', createdAt: ts, updatedAt: ts }),
        )
      } else if (kind === 1) {
        // 持有效租约且近期有进展的 RUNNING
        skippedIds.push(
          await insertRawTask({
            repoId,
            digest,
            status: 'RUNNING',
            leaseToken: randomUUID(),
            leaseUntil: '2026-12-07T12:10:00.000Z',
            createdAt: '2026-12-07T11:55:00.000Z',
            updatedAt: ts,
          }),
        )
      } else if (kind === 2) {
        // 人工显式暂停
        skippedIds.push(
          await insertRawTask({
            repoId,
            digest,
            status: 'PAUSED',
            lastError: 'PAUSED: 维护者显式暂停',
            createdAt: ts,
            updatedAt: ts,
          }),
        )
      } else if (kind === 3) {
        // 等待未过期的活跃 WAITING_HUMAN 决策
        const taskId = await insertRawTask({
          repoId,
          digest,
          status: 'WAITING_HUMAN',
          createdAt: ts,
          updatedAt: ts,
        })
        const req = await openDecisionRequestForTicket(
          {
            task_id: taskId,
            repo_id: repoId,
            stage: 'execute',
            attempt: 1,
            decision_key: `manual.${i}`,
            kind: 'design',
            question: '等待人工确认',
            options: ['方案 A', '方案 B'],
            action_category: 'design',
            workflow_digest: digest,
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: [`file:src/${i}.ts`],
            },
            initial_status: 'WAITING_HUMAN',
          },
          ts,
        )
        if (!req.ok) throw req.error
        await asOwner(async (c) => {
          await c.query(
            `UPDATE managed_decision_request SET expires_at=$3::timestamptz WHERE id=$1 AND revision=$2`,
            [req.value.id, req.value.revision, '2026-12-07T20:00:00.000Z'],
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET pending_decision_id=$2, pending_decision_revision=$3, updated_at=$4::timestamptz
             WHERE id=$1`,
            [taskId, req.value.id, req.value.revision, ts],
          )
        })
        skippedIds.push(taskId)
      } else {
        // SYSTEMIC_ISSUE_WAIT
        skippedIds.push(
          await insertRawTask({
            repoId,
            digest,
            status: 'PAUSED',
            lastError: 'SYSTEMIC_ISSUE_WAIT:#500 (shared_bug)',
            createdAt: ts,
            updatedAt: ts,
          }),
        )
      }
    }

    // 第 41 个任务（updated_at 最晚）：READY 耗尽尝试次数，必须在第 1 次扫描中直接命中并收敛
    const victimId = await insertRawTask({
      repoId,
      digest,
      status: 'READY',
      attempts: 5,
      maxAttempts: 5,
      createdAt: '2026-12-07T09:00:00.000Z',
      updatedAt: '2026-12-07T09:00:00.000Z',
    })

    const tick = await tickTianwenSupervisor({ now: () => NOW }, { pageSize: 32 })
    if (!tick.ok) throw tick.error
    expect(tick.value?.taskId).toBe(victimId)
    expect(tick.value?.kind).toBe('deterministic_recovery')
    expect(tick.value?.status).toBe('FAILED')
    expect(tick.value?.scanStats?.scannedRows).toBe(1)

    // 确认 40 个前置正常/人工任务未受任何影响
    const untouched = await asOwner((c) =>
      c.query<{ id: string; control_generation: number }>(
        'SELECT id, control_generation FROM managed_ticket_task WHERE id = ANY($1::uuid[])',
        [skippedIds],
      ),
    )
    expect(untouched.rows).toHaveLength(40)
    expect(untouched.rows.every((r) => Number(r.control_generation) === 0)).toBe(true)
  })

  it('千级多仓混合队列（1024 任务 × 5 仓库）受 pageSize 严格上界且跨仓公平无饥饿收敛', async () => {
    const repos: { readonly repoId: string; readonly digest: string }[] = []
    for (let r = 0; r < 5; r++) {
      repos.push(await seedRawRepoAndPackage())
    }

    const totalTasks = 1024
    const recoverableIds: string[] = []
    const healthyIds: string[] = []
    const pageSize = 32
    let insertedRecoverableInLastRepo = 0

    // 批量构造 1024 条任务：前 4 仓含大量健康任务 + 多种异常；第 5 仓放最晚时间戳的可恢复异常
    await asOwner(async (c) => {
      for (let i = 0; i < totalTasks; i++) {
        const repoIdx = i < 960 ? i % 4 : 4
        const targetRepo = repos[repoIdx]
        if (targetRepo === undefined) throw new Error(`missing repo at ${repoIdx}`)
        const { repoId, digest } = targetRepo
        const id = randomUUID()
        const ts = new Date(Date.parse('2026-12-07T01:00:00.000Z') + i * 1_000).toISOString()

        // 约 120 条可恢复异常分散在所有仓库，其余为健康 READY / 人工 PAUSED
        const isRecoverable = i >= 990 || i % 9 === 0
        if (isRecoverable) {
          recoverableIds.push(id)
          if (repoIdx === 4) insertedRecoverableInLastRepo++
          const mod = i % 3
          if (mod === 0) {
            await c.query(
              `INSERT INTO managed_ticket_task(
                 id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
                 worktree_path, current_stage, status, completion_target,
                 attempts, max_attempts, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,'execute','READY','merged',5,5,$8::timestamptz,$8::timestamptz)`,
              [
                id,
                repoId,
                digest,
                `R-${i}`,
                `ScaleReady-${i}`,
                '0'.repeat(40),
                `/tmp/wt-${id}`,
                ts,
              ],
            )
          } else if (mod === 1) {
            await c.query(
              `INSERT INTO managed_ticket_task(
                 id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
                 worktree_path, current_stage, status, completion_target,
                 attempts, max_attempts, lease_token, lease_until, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,'execute','RUNNING','merged',5,5,$8,'2026-12-07T11:30:00.000Z',$9::timestamptz,$9::timestamptz)`,
              [
                id,
                repoId,
                digest,
                `R-${i}`,
                `ScaleExpired-${i}`,
                '0'.repeat(40),
                `/tmp/wt-${id}`,
                randomUUID(),
                ts,
              ],
            )
          } else {
            await c.query(
              `INSERT INTO managed_ticket_task(
                 id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
                 worktree_path, current_stage, status, completion_target,
                 attempts, max_attempts, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,'land','PR_OPENED','merged',1,5,$8::timestamptz,$8::timestamptz)`,
              [
                id,
                repoId,
                digest,
                `R-${i}`,
                `ScaleCheck-${i}`,
                '0'.repeat(40),
                `/tmp/wt-${id}`,
                ts,
              ],
            )
          }
        } else {
          healthyIds.push(id)
          const isManual = i % 2 === 0
          await c.query(
            `INSERT INTO managed_ticket_task(
               id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
               worktree_path, current_stage, status, completion_target,
               attempts, max_attempts, last_error, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,'execute',$8,'merged',0,5,$9,$10::timestamptz,$10::timestamptz)`,
            [
              id,
              repoId,
              digest,
              `H-${i}`,
              `Healthy-${i}`,
              '0'.repeat(40),
              `/tmp/wt-${id}`,
              isManual ? 'PAUSED' : 'READY',
              isManual ? 'PAUSED: 人工保留' : null,
              ts,
            ],
          )
        }
      }
    })

    expect(recoverableIds.length).toBeGreaterThan(100)
    expect(insertedRecoverableInLastRepo).toBeGreaterThan(0)

    const startMs = Date.now()
    const servicedReposInFirst10Ticks: string[] = []
    let ticks = 0
    let maxScanned = 0

    while (ticks < recoverableIds.length + 10) {
      const res = await tickTianwenSupervisor({ now: () => NOW }, { pageSize })
      if (!res.ok) throw res.error
      if (res.value === null) break
      ticks++
      maxScanned = Math.max(maxScanned, res.value.scanStats?.scannedRows ?? 0)
      expect(res.value.scanStats?.scannedRows ?? 0).toBeLessThanOrEqual(pageSize)
      if (ticks <= 10 && res.value.taskId !== undefined) {
        const hitTaskId = res.value.taskId
        const row = (
          await asOwner((c) =>
            c.query<{ repo_id: string }>('SELECT repo_id FROM managed_ticket_task WHERE id=$1', [
              hitTaskId,
            ]),
          )
        ).rows[0]
        if (row !== undefined) servicedReposInFirst10Ticks.push(row.repo_id)
      }
    }

    const elapsedMs = Date.now() - startMs
    expect(ticks).toBe(recoverableIds.length)
    expect(maxScanned).toBeLessThanOrEqual(pageSize)
    // 跨仓公平：前 10 轮必须覆盖多个仓库，包含第 5 仓（不因前 4 仓大量旧任务而饿死）
    expect(new Set(servicedReposInFirst10Ticks).size).toBeGreaterThanOrEqual(4)
    expect(servicedReposInFirst10Ticks).toContain(repos[4]?.repoId)

    // 验证健康任务 0 误抢
    const healthyCount =
      (
        await asOwner((c) =>
          c.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM managed_ticket_task
             WHERE id = ANY($1::uuid[]) AND control_generation = 0`,
            [healthyIds],
          ),
        )
      ).rows[0]?.cnt ?? 0
    expect(healthyCount).toBe(healthyIds.length)

    // 供验收记录：1024 混合任务队列实测扫描上界与总收敛耗时
    expect(elapsedMs).toBeLessThan(30_000)
  })

  it('#589 孤立决策指针不冒充有效人审或覆盖当前拒绝', async () => {
    const { repoId, digest } = await seedRawRepoAndPackage()
    const createdAt = '2026-12-07T10:00:00.000Z'
    const seedWait = () =>
      insertRawTask({
        repoId,
        digest,
        status: 'WAITING_HUMAN',
        leaseToken: randomUUID(),
        leaseUntil: '2026-12-07T11:00:00.000Z',
        createdAt,
      })
    const orphan = await seedWait()
    const active = await seedWait()
    const refused = await seedWait()
    const bindOwnerRequest = (taskId: string) =>
      asOwner(async (c) => {
        const opened = await openDecisionRequestForTicket(
          {
            task_id: taskId,
            repo_id: repoId,
            stage: 'execute',
            attempt: 1,
            decision_key: 'liveness.owner-choice',
            kind: 'design',
            question: '当前业务取舍是否继续？',
            options: ['继续', '拒绝继续'],
            option_specs: [
              { text: '继续', control_effect: 'business_choice' },
              { text: '拒绝继续', control_effect: 'stop_and_wait' },
            ],
            action_category: 'business_tradeoff',
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: ['file:src/owner-choice.ts'],
            },
            workflow_digest: digest,
            initial_status: 'WAITING_HUMAN',
            expires_at: '2026-12-07T14:00:00.000Z',
          },
          createdAt,
          c,
        )
        if (!opened.ok) throw opened.error
        await c.query(
          'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
          [taskId, opened.value.id, opened.value.revision],
        )
        return opened.value
      })
    const activeRequest = await bindOwnerRequest(active)
    const refusedRequest = await bindOwnerRequest(refused)
    await asOwner((c) =>
      resolveDecisionRequestByHumanInTx(c, {
        requestId: refusedRequest.id,
        revision: refusedRequest.revision,
        optionIndex: 1,
        rationale: '隔离夹具的当前业务拒绝',
        now: '2026-12-07T11:54:00.000Z',
      }),
    )
    const observe = (taskId: string) =>
      asOwner(
        async (c) =>
          (
            await c.query<{
              status: string
              generation: number
              last_error: string | null
              lease_token: string | null
              pending: string | null
              request_count: number
              outbox_count: number
            }>(
              `SELECT t.status, t.control_generation::int AS generation, t.last_error, t.lease_token,
                    t.pending_decision_id AS pending,
                    (SELECT count(*)::int FROM managed_decision_request d WHERE d.managed_ticket_task_id=t.id) AS request_count,
                    (SELECT count(*)::int FROM managed_action_outbox o JOIN managed_action_intent i
                      ON i.id=o.action_intent_id WHERE i.task_id=t.id) AS outbox_count
               FROM managed_ticket_task t WHERE t.id=$1`,
              [taskId],
            )
          ).rows[0],
      )
    const tick = async (taskId: string) => {
      const value = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
      if (!value.ok) throw value.error
      return value.value
    }
    const activeBefore = await observe(active)
    expect(await tick(orphan)).toMatchObject({ action: 'pause_orphaned_waiting_human' })
    expect(await observe(orphan)).toMatchObject({
      status: 'PAUSED',
      generation: 1,
      pending: null,
      lease_token: null,
      request_count: 0,
      outbox_count: 0,
      last_error: expect.stringMatching(/^ORPHANED_WAITING_HUMAN:/),
    })
    const pausedOrphan = await observe(orphan)
    expect(await tick(orphan)).toBeNull()
    expect(await observe(orphan)).toEqual(pausedOrphan)
    await tick(active)
    expect(activeBefore).toMatchObject({
      status: 'WAITING_HUMAN',
      pending: activeRequest.id,
      request_count: 1,
    })
    expect(await observe(active)).toEqual(activeBefore)
    expect(await tick(refused)).toMatchObject({ action: 'settle_answered_decision_cancelled' })
    expect(await observe(refused)).toMatchObject({
      status: 'CANCELLED',
      generation: 1,
      pending: null,
      lease_token: null,
      request_count: 1,
      outbox_count: 0,
    })
  })

  it.each(['PR_OPENED', 'CHECKING'] as const)(
    '#589 %s 缺少检查目标的宽限期和后补目标不是通过证明',
    async (status) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      const createdAt = '2026-12-07T10:00:00.000Z'
      const seedTask = (updatedAt: string) =>
        insertRawTask({ repoId, digest, status, createdAt, updatedAt })
      const absent = await seedTask(createdAt)
      const inGrace = await seedTask('2026-12-07T11:59:59.999Z')
      const present = await seedTask(createdAt)
      const addPendingTarget = (taskId: string, prNumber: number) =>
        seedCheckTargetFixture({
          repoId,
          taskId,
          status: 'PENDING',
          headBranch: 'ai/missing-check-link',
          headSha: 'a'.repeat(40),
          diffDigest: 'b'.repeat(64),
          prNumber,
          prUrl: `https://example.test/pr/${prNumber}`,
          requiredChecks: ['ci/typecheck'],
          deadlineAt: '2026-12-07T13:00:00.000Z',
          createdAt,
          updatedAt: NOW,
        })
      await addPendingTarget(present, 5891)
      const tick = async (taskId: string) => {
        const value = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
        if (!value.ok) throw value.error
        return value.value
      }
      const snapshot = (taskId: string) =>
        asOwner(
          async (c) =>
            (
              await c.query<{
                status: string
                generation: number
                reason: string | null
                outboxes: number
              }>(
                `SELECT t.status,t.control_generation::int AS generation,t.last_error AS reason,
                      (SELECT count(*)::int FROM managed_action_outbox o JOIN managed_action_intent i
                        ON i.id=o.action_intent_id WHERE i.task_id=t.id) AS outboxes
                 FROM managed_ticket_task t WHERE id=$1`,
                [taskId],
              )
            ).rows[0],
        )
      expect(await tick(inGrace)).toBeNull()
      expect(await tick(present)).toBeNull()
      for (const taskId of [inGrace, present]) {
        expect(await snapshot(taskId)).toMatchObject({
          status,
          generation: 0,
          reason: null,
          outboxes: 0,
        })
      }
      expect(await tick(absent)).toMatchObject({
        action: 'pause_missing_check_target',
        status: 'PAUSED',
      })
      const paused = await snapshot(absent)
      expect(paused).toMatchObject({
        status: 'PAUSED',
        generation: 1,
        outboxes: 0,
        reason: expect.stringMatching(/^MISSING_CHECK_TARGET:/),
      })
      // 模拟稍后才发现目标，但缺少当前通过证据；仅有 PENDING 行不是确定唤醒。
      await addPendingTarget(absent, 5892)
      expect(await tick(absent)).toBeNull()
      expect(await snapshot(absent)).toEqual(paused)
    },
  )

  it.each(['active_policy', 'revoked_policy'] as const)(
    '#592 MISSING_CHECK_TARGET 仅当存在已验证 push_and_pr 回执与开放 PR 且现行授权有效时才重建目标（%s）',
    async (arm) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-592-missing-target-'))
      try {
        const fixture = await initGitFixture(dir)
        await git(fixture.root, 'checkout', '-b', 'ai/rebuild-check')
        const baseline = await git(fixture.root, 'rev-parse', 'HEAD')
        await writeFile(join(fixture.root, 'feature.ts'), 'export const feature = 1\n')
        await git(fixture.root, 'add', '-A')
        await git(fixture.root, 'commit', '-m', 'feat: missing target')
        const headSha = await git(fixture.root, 'rev-parse', 'HEAD')
        await git(fixture.root, 'push', fixture.remote, 'ai/rebuild-check')
        const diff = await diffDigest(fixture.root, baseline, headSha)
        if (!diff.ok) throw new Error(diff.error.detail)

        const { repoId, digest } = await seedRawRepoAndPackage()
        await asOwner((c) =>
          c.query('UPDATE repo SET remote_url=$2, local_path=$3 WHERE id=$1', [
            repoId,
            `file://${fixture.remote}`,
            fixture.root,
          ]),
        )
        const policyId = randomUUID()
        const recPol = await recordDelegationPolicy({
          schema_version: '1.0',
          id: policyId,
          policy_id: 'missing-target-delivery',
          project_id: repoId,
          version: 1,
          approved_by_owner: 'owner-test',
          approved_at: '2026-11-01T00:00:00.000Z',
          valid_from: '2026-11-01T00:00:00.000Z',
          rules: [
            {
              id: 'allow-push',
              decision_kinds: ['approval'],
              actions: ['push_and_pr'],
              environments: ['production'],
              reversibility: 'reversible',
              resource_selectors: [
                `file://${fixture.remote}`,
                'branch:ai/rebuild-check',
                'base:main',
              ],
              mode: 'delegated',
              budget_limits: { max_attempts: 4, max_tokens: 100_000, max_cost_usd: 10 },
              required_checks: ['ci/verify'],
              required_evidence: [],
              impact_limits: {
                environments: ['production'],
                reversibilities: ['reversible'],
                max_affected_resources: 5,
              },
            },
          ],
          created_at: '2026-11-01T00:00:00.000Z',
        })
        if (!recPol.ok) throw new Error(recPol.error.detail)

        const taskId = await insertRawTask({
          repoId,
          digest,
          status: 'WAITING_GATEWAY',
          baselineCommit: baseline,
          worktreePath: fixture.root,
          createdAt: '2026-12-07T10:00:00.000Z',
          updatedAt: '2026-12-07T10:00:00.000Z',
        })
        const intentId = randomUUID()
        const outboxId = randomUUID()
        const permitId = randomUUID()
        await asOwner(async (c) => {
          await c.query(
            `INSERT INTO managed_action_intent(
               id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
               head_sha,diff_digest,environment,reversibility,affected_resources,
               pr_title,pr_body,idempotency_key,created_at
             ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/rebuild-check',$5,$6,'production','reversible',$7::jsonb,'feat: pr','body',$8,$9)`,
            [
              intentId,
              taskId,
              repoId,
              `file://${fixture.remote}`,
              headSha,
              diff.value,
              JSON.stringify([`file://${fixture.remote}`, 'branch:ai/rebuild-check', 'base:main']),
              `idemp-${intentId}`,
              '2026-12-07T10:00:00.000Z',
            ],
          )
          await c.query(
            `INSERT INTO managed_execution_permit(
               id,action_intent_id,project_id,repo_id,action,authorization_kind,authorization_id,
               authorization_version,authorization_rule_id,authorization_digest,authorization_epoch,
               task_control_generation,budget,expected_sha,diff_digest,target_digest,required_checks,
               environment,status,fencing_token,idempotency_key,issued_at,expires_at
             ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'allow-push',$5,0,0,$6::jsonb,$7,$8,$9,$10::jsonb,'production','CONSUMED',1,$11,$12,$13)`,
            [
              permitId,
              intentId,
              repoId,
              policyId,
              sha256Text('pol'),
              JSON.stringify({ max_attempts: 4 }),
              headSha,
              diff.value,
              sha256Text('target'),
              JSON.stringify(['ci/verify']),
              `permit-${permitId}`,
              '2026-12-07T10:00:00.000Z',
              '2026-12-07T13:00:00.000Z',
            ],
          )
          await c.query(
            `INSERT INTO managed_action_outbox(
               id,action_intent_id,status,permit_id,fence,attempts,remote_kind,remote_id,remote_url,result,created_at,updated_at
             ) VALUES($1,$2,'SUCCEEDED',$3,1,1,'pull_request','91','https://example.test/pr/91',$4::jsonb,$5,$5)`,
            [
              outboxId,
              intentId,
              permitId,
              JSON.stringify({
                pull_request: { number: 91, url: 'https://example.test/pr/91', created: true },
              }),
              '2026-12-07T10:00:00.000Z',
            ],
          )
          await c.query(
            `UPDATE managed_ticket_task SET status='PR_OPENED', updated_at='2026-12-07T10:00:00.000Z' WHERE id=$1`,
            [taskId],
          )
        })

        // 首先由监督器因缺失 check target 转为 PAUSED (MISSING_CHECK_TARGET:)
        const pausedRes = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
        expect(pausedRes).toMatchObject({
          ok: true,
          value: { action: 'pause_missing_check_target', status: 'PAUSED' },
        })

        if (arm === 'revoked_policy') {
          const rev = await revokeDelegationPolicy(
            policyId,
            'owner-test',
            'revoke before rebuild',
            NOW,
          )
          if (!rev.ok) throw rev.error
        }

        const prGateway: PullRequestStateGateway = {
          async getPullRequest(input) {
            return ok({
              number: input.number,
              url: `https://example.test/pr/${input.number}`,
              state: 'open',
              merged: false,
              headSha,
              baseBranch: 'main',
              mergedAt: null,
              mergeSha: null,
              closedAt: null,
            })
          },
        }
        const rebuilt = await tickTianwenSupervisor(
          { now: () => NOW, pullRequestStates: prGateway },
          { taskId },
        )
        if (arm === 'active_policy') {
          expect(rebuilt).toMatchObject({
            ok: true,
            value: { action: 'rebuild_missing_check_target', status: 'PR_OPENED' },
          })
          const targetCount = (
            await asOwner((c) =>
              c.query<{ cnt: number }>(
                'SELECT count(*)::int AS cnt FROM managed_check_target WHERE task_id=$1',
                [taskId],
              ),
            )
          ).rows[0]?.cnt
          expect(targetCount).toBe(1)
        } else {
          expect(rebuilt).toEqual(ok(null))
          const taskRow = (
            await asOwner((c) =>
              c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
                taskId,
              ]),
            )
          ).rows[0]
          expect(taskRow?.status).toBe('PAUSED')
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  it.each(['干净', '有未提交改动'] as const)(
    '#589 失租恢复只接受干净或合法工作区，并拒绝旧回调（%s）',
    async (state) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-589-expired-worktree-'))
      try {
        const fixture = await initGitFixture(dir)
        const expectedHead = await git(fixture.root, 'rev-parse', 'HEAD')
        const { repoId, digest } = await seedRawRepoAndPackage()
        const isolated = join(fixture.worktreeRoot, 'ticket')
        await run('git', ['clone', '--no-local', fixture.remote, isolated])
        const taskId = await insertRawTask({
          repoId,
          digest,
          stage: 'verify',
          baselineCommit: expectedHead,
          worktreePath: isolated,
        })
        const claim = await claimManagedTicketTask(NOW, taskId)
        if (claim === null) throw new Error('隔离夹具没有得到真实初始认领')
        const path = join(isolated, 'uncommitted-operator-note.txt')
        if (state === '有未提交改动') await writeFile(path, 'fixture WIP must be preserved\n')
        const expired = await asOwner((c) =>
          c.query(
            'UPDATE managed_ticket_task SET lease_until=$3::timestamptz WHERE id=$1 AND lease_token=$2',
            [taskId, claim.token, '2026-12-07T11:00:00.000Z'],
          ),
        )
        expect(expired.rowCount).toBe(1)
        const report = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
        if (!report.ok) throw report.error
        const clean = state === '干净'
        expect(report.value).toMatchObject(
          clean
            ? { action: 'resume_clean_expired_lease', status: 'READY' }
            : { action: 'pause_dirty_expired_lease', status: 'PAUSED' },
        )
        const settled = await getManagedTicket(taskId)
        if (!settled.ok) throw settled.error
        expect(settled.value.control_generation).toBe(claim.task.control_generation + 1)
        expect(settled.value.lease_token).toBeNull()
        const oldCallback = vi.fn(async () => true)
        expect(await withManagedTicketClaim(claim, oldCallback)).toMatchObject({
          ok: false,
          error: { kind: 'CONFLICT' },
        })
        expect(oldCallback).not.toHaveBeenCalled()
        expect(await git(isolated, 'rev-parse', 'HEAD')).toBe(expectedHead)
        if (!clean) {
          expect(settled.value.last_error).toContain('LEASE_EXPIRED_WORKTREE_DIRTY:')
          expect(await readFile(path, 'utf8')).toBe('fixture WIP must be preserved\n')
          // #594 整理干净工作区 + 无有效委托/撤权阻断 + 有效授权后确定性重验恢复，旧回调始终被拒绝
          await rm(path)
          expect(await git(isolated, 'status', '--porcelain')).toBe('')
          const revokedPolicy = await publishHighAutonomyPolicy({
            projectId: repoId,
            owner: 'owner-fixture',
            now: '2026-12-07T12:04:00.000Z',
            maxAttempts: 5,
          })
          if (!revokedPolicy.ok) throw revokedPolicy.error
          await revokeDelegationPolicy(
            revokedPolicy.value.id,
            'owner-fixture',
            'revoked before clean recheck',
            '2026-12-07T12:05:00.000Z',
          )
          expect(
            await tickTianwenSupervisor({ now: () => '2026-12-07T12:06:00.000Z' }, { taskId }),
          ).toMatchObject({ ok: true, value: null })
          expect(await getManagedTicket(taskId)).toMatchObject({
            ok: true,
            value: { status: 'PAUSED' },
          })

          const activePolicy = await publishHighAutonomyPolicy({
            projectId: repoId,
            owner: 'owner-fixture',
            now: '2026-12-07T12:06:30.000Z',
            maxAttempts: 5,
          })
          if (!activePolicy.ok) throw activePolicy.error
          expect(
            await tickTianwenSupervisor({ now: () => '2026-12-07T12:07:00.000Z' }, { taskId }),
          ).toMatchObject({
            ok: true,
            value: { action: 'resume_cleaned_expired_lease', status: 'READY' },
          })
          expect(await getManagedTicket(taskId)).toMatchObject({
            ok: true,
            value: {
              status: 'READY',
              control_generation: settled.value.control_generation + 1,
              last_error: null,
            },
          })
          expect(await withManagedTicketClaim(claim, oldCallback)).toMatchObject({
            ok: false,
            error: { kind: 'CONFLICT' },
          })
          expect(oldCallback).not.toHaveBeenCalled()
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  it.each([
    { variant: '保守且根预算有余', high: false, cap: 4, expected: 'FAILED' },
    { variant: '高自治且根预算有余', high: true, cap: 4, expected: 'ATTEMPT_LIMIT_REACHED' },
    { variant: '高自治且显式根预算真耗尽', high: true, cap: 3, expected: 'OWNER_BUDGET_EXHAUSTED' },
  ])('#589 入队时局部切片与所有者总预算分开：$variant', async ({ high, cap, expected }) => {
    const { repoId, digest } = await seedRawRepoAndPackage()
    if (high) {
      await asOwner((c) =>
        c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [repoId]),
      )
    }
    const policy = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-fixture',
      now: '2026-12-07T08:00:00.000Z',
      maxAttempts: cap,
    })
    if (!policy.ok) throw policy.error
    const saturated = await insertRawTask({
      repoId,
      digest,
      status: 'READY',
      attempts: 3,
      maxAttempts: 3,
      createdAt: '2026-12-07T09:00:00.000Z',
    })
    const healthy = await insertRawTask({
      repoId,
      digest,
      status: 'READY',
      attempts: 0,
      maxAttempts: 3,
      createdAt: '2026-12-07T10:00:00.000Z',
    })
    const claim = await claimManagedTicketTask(NOW)
    const task = await getManagedTicket(saturated)
    if (!task.ok) throw task.error
    expect(task.value.lease_token).toBeNull()
    const events = await asOwner(
      async (c) =>
        (
          await c.query<{ type: string; code: string | null }>(
            `SELECT type,payload->>'code' AS code FROM managed_ticket_event
         WHERE task_id=$1 AND type IN ('ManagedTicketPaused','ManagedTicketBudgetExhausted')`,
            [saturated],
          )
        ).rows,
    )
    if (expected === 'FAILED') {
      expect(task.value).toMatchObject({
        status: 'FAILED',
        last_error: 'managed ticket attempt budget exhausted',
      })
      expect(events).toEqual([{ type: 'ManagedTicketBudgetExhausted', code: null }])
      // 保守局部终结不阻挡健康兄弟任务在同一次扫描里直接认领推进。
      expect(claim?.task.id).toBe(healthy)
    } else {
      expect(task.value.status).toBe('PAUSED')
      expect(task.value.last_error).toContain(`${expected}:`)
      expect(events).toEqual([{ type: 'ManagedTicketPaused', code: expected }])
      expect(claim?.task.id).toBe(healthy)
    }
    expect(await getManagedTicket(healthy)).toMatchObject({
      ok: true,
      value: { status: 'RUNNING', attempts: 1 },
    })
  })

  const supervisorBudgetCases = (['READY', 'RUNNING'] as const).flatMap((status) => [
    { status, high: false, cap: 4, variant: '保守且有余', expected: 'FAILED' },
    { status, high: true, cap: 4, variant: '高自治且有余', expected: 'PAUSED' },
    { status, high: true, cap: 3, variant: '高自治显式耗尽', expected: 'PAUSED' },
  ])
  it.each(supervisorBudgetCases)(
    '#589 监督结算独立区分局部切片、明确根预算与旧租约：$status $variant',
    async ({ status, high, cap, expected }) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      if (high) {
        await asOwner((c) =>
          c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [repoId]),
        )
      }
      const issued = await publishHighAutonomyPolicy({
        projectId: repoId,
        owner: 'owner-fixture',
        now: '2026-12-07T08:00:00.000Z',
        maxAttempts: cap,
      })
      if (!issued.ok) throw issued.error
      const taskId = await insertRawTask({
        repoId,
        digest,
        status: 'READY',
        attempts: status === 'RUNNING' ? 2 : 3,
        maxAttempts: 3,
      })
      const lease =
        status === 'RUNNING'
          ? await claimManagedTicketTask('2026-12-07T10:00:00.000Z', taskId)
          : null
      if (status === 'RUNNING') {
        if (lease === null || !lease.budgetReservationId)
          throw new Error('必须先取得真实预算预留和阶段租约')
        await asOwner(async (c) => {
          await c.query(
            `INSERT INTO managed_ticket_stage(id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest)
             VALUES($1,$2,'execute',3,'RUNNING',$3,$4,$4,$3)`,
            [randomUUID(), taskId, digest, '0'.repeat(40)],
          )
          const expired = await c.query(
            'UPDATE managed_ticket_task SET lease_until=$3::timestamptz WHERE id=$1 AND lease_token=$2',
            [taskId, lease.token, '2026-12-07T11:00:00.000Z'],
          )
          expect(expired.rowCount).toBe(1)
        })
      }
      const result = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
      const expectedAction =
        status === 'READY'
          ? !high
            ? 'fail_budget_exhausted_ready'
            : cap === 3
              ? 'pause_ready_owner_budget'
              : 'pause_slice_limit_ready'
          : !high
            ? 'fail_expired_lease_budget_exhausted'
            : cap === 3
              ? 'pause_expired_lease_owner_budget'
              : 'pause_slice_limit_expired_lease'
      expect(result).toMatchObject({
        ok: true,
        value: { action: expectedAction, status: expected },
      })
      const after = await getManagedTicket(taskId)
      if (!after.ok) throw after.error
      expect(after.value.status).toBe(expected)
      expect(after.value.lease_token).toBeNull()
      expect(after.value.control_generation).toBe(1)
      expect(after.value.last_error).toContain(
        !high
          ? 'managed ticket attempt budget exhausted'
          : cap === 3
            ? 'OWNER_BUDGET_EXHAUSTED:'
            : 'ATTEMPT_LIMIT_REACHED:',
      )
      if (lease !== null) {
        const events = await asOwner(async (c) => ({
          settled: (
            await c.query<{ outcome: string; reservation: string }>(
              `SELECT payload->>'outcome' AS outcome,payload->>'reservationId' AS reservation
             FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedBudgetSettled'`,
              [taskId],
            )
          ).rows,
          stages: (
            await c.query<{ status: string }>(
              'SELECT status FROM managed_ticket_stage WHERE task_id=$1',
              [taskId],
            )
          ).rows,
        }))
        expect(events.settled).toEqual([
          { outcome: 'lease_expired', reservation: lease.budgetReservationId },
        ])
        expect(events.stages).toEqual([{ status: 'FAILED' }])
      }
      if (high && cap === 3) {
        // #594 上调所有者预算前仍不能重新认领；撤权下上调也不能续跑；有效上调后可安全恢复认领。
        expect(await claimManagedTicketTask(NOW, taskId)).toBeNull()
        const raisedAt = '2026-12-07T12:01:00.000Z'
        const raised = await publishHighAutonomyPolicy({
          projectId: repoId,
          owner: 'owner-fixture',
          now: raisedAt,
          maxAttempts: 5,
        })
        if (!raised.ok) throw raised.error
        const wokenClaim = await claimManagedTicketTask(raisedAt, taskId)
        expect(wokenClaim).toMatchObject({ task: { id: taskId, status: 'RUNNING', attempts: 4 } })
      }
      const healthy = await insertRawTask({
        repoId,
        digest,
        status: 'READY',
        attempts: 0,
        maxAttempts: 3,
      })
      expect((await claimManagedTicketTask('2026-12-07T12:02:00.000Z'))?.task.id).toBe(healthy)
    },
  )

  it.each([
    'running',
    'deadline',
    'terminated',
    'completed',
    'old generation',
    'old attempt',
    'sibling terminated',
    'expired lease',
  ] as const)('#633 本地验证窗口只保护当前实际运行的阶段（%s）', async (variant) => {
    const { repoId, digest } = await seedRawRepoAndPackage()
    const started = new Date(Date.now() - 35 * 60_000)
    const at = (minutes: number) => new Date(started.getTime() + minutes * 60_000).toISOString()
    const reviewAt = at(variant === 'deadline' ? 40 : 35)
    const taskId = await insertRawTask({ repoId, digest, createdAt: at(0), stage: 'verify' })
    const claim = await claimManagedTicketTask(at(0), taskId, 3600)
    if (claim === null) throw new Error('未取得实际租约')
    const stageId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage
          (id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,started_at)
         VALUES($1,$2,'verify',1,'RUNNING',$3,$4,$4,$3,$5)`,
        [stageId, taskId, digest, '0'.repeat(40), at(0)],
      )
      await c.query('UPDATE managed_ticket_event SET occurred_at=$2 WHERE task_id=$1', [
        taskId,
        at(0),
      ])
    })
    const identity = {
      stageId,
      executionId: 'local-report',
      controlGeneration: String(claim.task.control_generation),
      step: 0,
    }
    expect(
      await writeRunningStageEvent(
        claim,
        stageId,
        { ...identity, phase: 'started', remainingMs: 40 * 60_000 },
        LOCAL_VERIFICATION_PROGRESS_EVENT,
      ),
    ).toBe(true)
    await asOwner(async (c) => {
      await c.query('UPDATE managed_ticket_event SET occurred_at=$2 WHERE task_id=$1', [
        taskId,
        at(0),
      ])
    })
    const closes = ['terminated', 'completed', 'sibling terminated'].includes(variant)
    if (closes) {
      expect(
        await writeRunningStageEvent(
          claim,
          stageId,
          {
            ...identity,
            phase: 'finished',
            executionId: variant === 'sibling terminated' ? 'other-report' : identity.executionId,
            exitCode: variant === 'completed' ? 0 : null,
          },
          LOCAL_VERIFICATION_PROGRESS_EVENT,
        ),
      ).toBe(true)
      await asOwner((c) =>
        c.query(
          "UPDATE managed_ticket_event SET occurred_at=$3 WHERE task_id=$1 AND type=$2 AND payload->>'phase'='finished'",
          [taskId, LOCAL_VERIFICATION_PROGRESS_EVENT, at(15)],
        ),
      )
    }
    if (variant === 'expired lease') {
      await asOwner((c) =>
        c.query('UPDATE managed_ticket_task SET lease_until=$2 WHERE id=$1', [taskId, at(31)]),
      )
    }
    if (variant === 'old generation') {
      await asOwner((c) =>
        c.query('UPDATE managed_ticket_task SET control_generation=1 WHERE id=$1', [taskId]),
      )
    }
    if (variant === 'old attempt') {
      await asOwner((c) =>
        c.query('UPDATE managed_ticket_task SET attempts=2 WHERE id=$1', [taskId]),
      )
    }
    const canContinue = ['running', 'completed', 'sibling terminated'].includes(variant)
    const expectedAnomaly =
      variant === 'expired lease' ? 'expired_lease_stall' : 'heartbeat_only_stall'
    const scan = await asRole('keel_control', (c) =>
      selectAnomalyCandidates(c, { now: () => reviewAt }, { taskId }),
    )
    expect(scan.candidates.map((x) => x.anomaly)).toEqual(canContinue ? [] : [expectedAnomaly])
    const projection = await asRole('keel_control', (c) =>
      readTicketLivenessInTx(c, taskId, reviewAt),
    )
    expect(projection).toMatchObject({
      anomaly: canContinue ? null : expectedAnomaly,
      last_meaningful_progress_at: at(variant === 'completed' ? 15 : 0),
    })
    if (variant === 'running') expect(projection?.deadline_at).toBe(at(40))
    const fence = await asRole('keel_control', (c) =>
      readHeartbeatStallForFenceInTx(c, taskId, reviewAt, 30 * 60_000),
    )
    expect(fence !== null).toBe(!canContinue && variant !== 'expired lease')
    if (variant === 'expired lease') {
      expect(
        await writeRunningStageEvent(
          claim,
          stageId,
          { ...identity, phase: 'started', remainingMs: 40 * 60_000 },
          LOCAL_VERIFICATION_PROGRESS_EVENT,
        ),
      ).toBe(false)
    }
  })

  it.each(['heartbeat', 'tool_use'] as const)(
    '#589 心跳策略与当前租约写入栅栏分开（%s）',
    async (kind) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      const taskId = await insertRawTask({ repoId, digest, createdAt: '2026-12-07T10:00:00.000Z' })
      const live = await claimManagedTicketTask('2026-12-07T10:00:00.000Z', taskId, 1_800)
      if (live === null) throw new Error('隔离夹具没有获取可用租约')
      const check = vi.fn(async () => true)
      expect(await withManagedTicketClaim(live, check)).toEqual(ok(true))
      await asOwner(async (c) => {
        await c.query(
          "UPDATE managed_ticket_event SET occurred_at='2026-12-07T10:00:00.000Z' WHERE task_id=$1",
          [taskId],
        )
        await c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
           VALUES($1,'ManagedTicketProgress',$2::jsonb,'2026-12-07T11:58:00.000Z')`,
          [taskId, JSON.stringify({ kind, observedAt: '2026-12-07T11:58:00.000Z' })],
        )
      })
      const response = await tickTianwenSupervisor({ now: () => NOW }, { taskId })
      const task = await getManagedTicket(taskId)
      if (!task.ok) throw task.error
      const result = await withManagedTicketClaim(live, check)
      if (kind === 'heartbeat') {
        expect(response).toMatchObject({
          ok: true,
          value: { action: 'fence_heartbeat_only_stall', status: 'PAUSED' },
        })
        expect(task.value).toMatchObject({
          status: 'PAUSED',
          lease_token: null,
          control_generation: 1,
        })
        expect(result).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
        expect(check).toHaveBeenCalledTimes(1)
      } else {
        expect(response).toMatchObject({ ok: true, value: null })
        expect(task.value).toMatchObject({
          status: 'RUNNING',
          lease_token: live.token,
          control_generation: 0,
        })
        expect(result).toEqual(ok(true))
        expect(check).toHaveBeenCalledTimes(2)
      }
    },
  )

  it.each([
    '仅心跳',
    '定制阈值内仅心跳',
    '扫描后有效进展',
    '扫描后有效进展但 worker 时间滞后',
    '仅有旧进展但 worker 时间超前',
  ] as const)('#594 扫描后当前进展：扫描后同一租约的有效进展与空转对照（%s）', async (arm) => {
    const { repoId, digest } = await seedRawRepoAndPackage()
    const customThreshold = arm === '定制阈值内仅心跳'
    const start = customThreshold ? '2026-12-07T11:56:00.000Z' : '2026-12-07T10:00:00.000Z'
    const activePolicy = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-fixture',
      now: '2026-12-07T08:00:00.000Z',
      maxAttempts: 4,
    })
    if (!activePolicy.ok) throw activePolicy.error
    const taskId = await insertRawTask({ repoId, digest, createdAt: start })
    const claim = await claimManagedTicketTask(start, taskId, 1_800)
    if (claim?.budgetReservationId == null) throw new Error('隔离夹具未取得同一租约的预算预留')
    const stageId = randomUUID()
    await asOwner(async (c) => {
      await c.query('UPDATE managed_ticket_event SET occurred_at=$2 WHERE task_id=$1', [
        taskId,
        start,
      ])
      await c.query(
        `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,started_at
           ) VALUES($1,$2,'execute',1,'RUNNING',$3,$4,$4,$3,$5)`,
        [stageId, taskId, digest, '0'.repeat(40), start],
      )
    })

    const recordProgress = (kind: 'heartbeat' | 'tool_use', at: string, observedAt = at) =>
      withManagedTicketClaim(claim, async (c) => {
        const inserted = await c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
             VALUES($1,'ManagedTicketProgress',$2::jsonb,$3)`,
          [taskId, JSON.stringify({ kind, stageId, observedAt }), at],
        )
        return inserted.rowCount
      })
    expect(await recordProgress('heartbeat', '2026-12-07T11:57:00.000Z')).toEqual(ok(1))
    const reportedAhead = arm === '仅有旧进展但 worker 时间超前'
    if (reportedAhead) {
      expect(await recordProgress('tool_use', start, '2026-12-07T12:20:00.000Z')).toEqual(ok(1))
    }

    const deps = {
      now: () => NOW,
      ...(customThreshold ? { livenessThresholds: { runningNoProgressMs: 180_000 } } : {}),
    }
    const scope = { taskId }
    const {
      candidates: [captured],
    } = await asRole('keel_control', (c) => selectAnomalyCandidates(c, deps, scope))
    if (captured === undefined) throw new Error('没有捕获到异常扫描')
    expect(captured).toMatchObject({
      anomaly: 'heartbeat_only_stall',
      task: { id: taskId, lease_token: claim.token, control_generation: 0 },
      liveness: { last_meaningful_progress_at: start },
    })

    const progressed = arm.startsWith('扫描后有效进展')
    if (progressed) {
      const at = '2026-12-07T11:58:00.000Z'
      const reportedAt = arm === '扫描后有效进展但 worker 时间滞后' ? start : at
      expect(await recordProgress('tool_use', at, reportedAt)).toEqual(ok(1))
      expect(await tickTianwenSupervisor(deps, scope)).toEqual(ok(null))
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: { status: 'RUNNING', lease_token: claim.token, control_generation: 0 },
      })
    }

    const observed = await tryDeterministicRecovery(captured, sha256Text(taskId), deps)
    const callback = vi.fn(async () => true)
    if (progressed) {
      expect(observed).toBeNull()
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: { status: 'RUNNING', lease_token: claim.token, control_generation: 0 },
      })
      expect(await withManagedTicketClaim(claim, callback)).toEqual(ok(true))
      expect(callback).toHaveBeenCalledOnce()
    } else {
      expect(observed).toMatchObject({
        taskId,
        action: 'fence_heartbeat_only_stall',
        status: 'PAUSED',
      })
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED', lease_token: null, control_generation: 1 },
      })
      expect(await withManagedTicketClaim(claim, callback)).toMatchObject({
        ok: false,
        error: { kind: 'CONFLICT' },
      })
      expect(callback).not.toHaveBeenCalled()
    }
    expect(await tryDeterministicRecovery(captured, sha256Text(taskId), deps)).toBeNull()
    const receipts = await asOwner(async (c) => ({
      progress: (
        await c.query<{ kind: string }>(
          `SELECT payload->>'kind' AS kind FROM managed_ticket_event
             WHERE task_id=$1 AND type='ManagedTicketProgress' ORDER BY seq`,
          [taskId],
        )
      ).rows.map(({ kind }) => kind),
      stage: (
        await c.query<{ status: string }>('SELECT status FROM managed_ticket_stage WHERE id=$1', [
          stageId,
        ])
      ).rows[0]?.status,
      settledReservations: (
        await c.query<{ reservation: string }>(
          `SELECT payload->>'reservationId' AS reservation FROM managed_ticket_event
             WHERE task_id=$1 AND type='ManagedBudgetSettled' ORDER BY seq`,
          [taskId],
        )
      ).rows.map((row) => row.reservation),
    }))
    expect(receipts.progress).toEqual(
      progressed || reportedAhead ? ['heartbeat', 'tool_use'] : ['heartbeat'],
    )
    expect(receipts.stage).toBe(progressed ? 'RUNNING' : 'FAILED')
    expect(receipts.settledReservations).toEqual(progressed ? [] : [claim.budgetReservationId])
  })

  it.each(['ticket_lease', 'outbox_lease'] as const)(
    '#594 陈旧心跳候选不抢占更新后的租约异常（%s）',
    async (boundary) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      const start = '2026-12-07T10:00:00.000Z'
      const expiresAt = '2026-12-07T12:01:00.000Z'
      const afterExpiry = '2026-12-07T12:02:00.000Z'
      const taskId = await insertRawTask({ repoId, digest, createdAt: start })
      const claim = await claimManagedTicketTask(start, taskId, 1_800)
      if (claim === null) throw new Error('隔离夹具未取得实际租约')
      await asOwner(async (c) => {
        await c.query('UPDATE managed_ticket_event SET occurred_at=$2 WHERE task_id=$1', [
          taskId,
          start,
        ])
        if (boundary === 'ticket_lease') {
          await c.query('UPDATE managed_ticket_task SET lease_until=$2 WHERE id=$1', [
            taskId,
            expiresAt,
          ])
          return
        }
        const intentId = randomUUID()
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources,
             pr_title, pr_body, idempotency_key
           ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/test-heartbeat',$5,$6,
             'production','reversible','["branch:ai/test-heartbeat"]'::jsonb,
             'isolated fixture','isolated fixture',$7)`,
          [
            intentId,
            taskId,
            repoId,
            'https://example.test/test.git',
            'a'.repeat(40),
            'b'.repeat(64),
            intentId,
          ],
        )
        await c.query(
          `INSERT INTO managed_action_outbox(
             id, action_intent_id, status, lease_token, lease_until, attempts, created_at, updated_at
           ) VALUES($1,$2,'EXECUTING',$3,$4,1,$5,$5)`,
          [randomUUID(), intentId, randomUUID(), expiresAt, start],
        )
      })
      const {
        candidates: [before],
      } = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { now: () => NOW }, { taskId }),
      )
      expect(before?.anomaly).toBe('heartbeat_only_stall')

      // 三次预同步、候选扫描、确定性分支入口都使用原时刻；锁内重查时才越过租约边界。
      let nowReads = 0
      const decide = vi.fn(async (): Promise<never> => {
        throw new Error('已失效的心跳候选不得启动诊断')
      })
      expect(
        await tickTianwenSupervisor(
          { now: () => (++nowReads <= 5 ? NOW : afterExpiry), decide },
          { taskId },
        ),
      ).toEqual(ok(null))
      expect(nowReads).toBeGreaterThan(5)
      expect(decide).not.toHaveBeenCalled()
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: {
          status: 'RUNNING',
          lease_token: claim.token,
          control_generation: 0,
          pending_decision_id: null,
        },
      })
      const { candidates: after } = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { now: () => afterExpiry }, { taskId }),
      )
      if (boundary === 'ticket_lease') {
        expect(after[0]?.anomaly).toBe('expired_lease_stall')
      } else {
        expect(after).toEqual([])
        const liveness = await asRole('keel_control', (c) =>
          readTicketLivenessInTx(c, taskId, afterExpiry),
        )
        expect(liveness).toMatchObject({
          anomaly: 'uncertain_action',
          owner: 'action_gateway',
          next_eligible_action: 'reconcile_uncertain_outbox',
        })
      }
    },
  )

  it.each([
    {
      name: '尚未到期',
      attribution: 'transient_resource_unavailable',
      next: '2026-12-07T12:05:00.000Z',
      retries: MAX_NON_BUSINESS_COOLDOWN_RETRIES,
      action: null,
    },
    {
      name: '到期未耗尽',
      attribution: 'transient_resource_unavailable',
      next: '2026-12-07T11:59:00.000Z',
      retries: 0,
      action: 'non_business_cooldown_extend',
    },
    {
      name: '到期且耗尽',
      attribution: 'transient_resource_unavailable',
      next: '2026-12-07T11:59:00.000Z',
      retries: MAX_NON_BUSINESS_COOLDOWN_RETRIES,
      action: 'non_business_exit_failed',
    },
    {
      name: '已记无可行路径',
      attribution: 'no_feasible_path',
      next: null,
      retries: 0,
      action: 'non_business_exit_failed',
    },
  ] as const)(
    '#589 非业务冷却时点不等同有证据的无路可走：$name',
    async ({ attribution, next, retries, action }) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      const exit: NonBusinessExitMetadata = {
        attribution,
        code: 'HEAD_DRIFT_LIMIT',
        reason: '隔离夹具的绑定远端现象',
        retry_condition: 'remote_branch_stabilized_after_cooldown',
        next_retry_at: next,
        cooldown_attempts: retries,
        exited_at: '2026-12-07T11:40:00.000Z',
      }
      const taskId = await insertRawTask({
        repoId,
        digest,
        status: 'PAUSED',
        lastError: `HEAD_DRIFT_LIMIT: ${exit.reason}`,
        handoff: { supervision: { non_business_exit: exit } },
      })
      const providerRead = vi.fn<PullRequestStateGateway['getPullRequest']>(async () => {
        throw new Error('隔离夹具不允许真实 provider 动作')
      })
      const result = await tickTianwenSupervisor(
        { now: () => NOW, pullRequestStates: { getPullRequest: providerRead } },
        { taskId },
      )
      if (!result.ok) throw result.error
      if (action === null) expect(result.value).toBeNull()
      else expect(result.value).toMatchObject({ action })
      const task = await getManagedTicket(taskId)
      if (!task.ok) throw task.error
      expect(task.value.status).toBe(action === 'non_business_exit_failed' ? 'FAILED' : 'PAUSED')
      expect(task.value.control_generation).toBe(action === null ? 0 : 1)
      expect(providerRead).not.toHaveBeenCalled()
      // 真正终结或延长暂停仍不等于核验了远端，无权把时间/次数写成实质不可解证明。
      const other = await insertRawTask({ repoId, digest, status: 'READY' })
      expect((await claimManagedTicketTask(NOW))?.task.id).toBe(other)
    },
  )

  const currentNonBusinessCauseArms = [
    '原终止依据不变',
    '同码新原因另定到期',
    '更新为未知归因',
    '同码新依据仍能终止',
  ] as const
  it.each(currentNonBusinessCauseArms)(
    '#594 扫描后同码的新冷却原因不得冒称原终止依据（%s）',
    async (arm) => {
      const { repoId, digest } = await seedRawRepoAndPackage()
      const exhausted: NonBusinessExitMetadata = {
        attribution: 'no_feasible_path',
        code: 'HEAD_DRIFT_LIMIT',
        reason: '夹具原已确认路径耗尽',
        retry_condition: 'remote_branch_stabilized_after_cooldown',
        next_retry_at: null,
        cooldown_attempts: MAX_NON_BUSINESS_COOLDOWN_RETRIES,
        exited_at: '2026-12-07T11:40:00.000Z',
      }
      const renewed: NonBusinessExitMetadata = {
        ...exhausted,
        attribution: 'transient_resource_unavailable',
        reason: '夹具已记录远端新事实，下一次复查尚未到期',
        next_retry_at: '2026-12-07T12:05:00.000Z',
        cooldown_attempts: 0,
        exited_at: '2026-12-07T11:58:00.000Z',
      }
      const handoff = (
        value:
          | NonBusinessExitMetadata
          | (Omit<NonBusinessExitMetadata, 'attribution'> & { attribution: 'unknown' }),
      ) => ({
        supervision: { non_business_exit: value },
      })
      const oldError = `${exhausted.code}: ${exhausted.reason}`
      const taskId = await insertRawTask({
        repoId,
        digest,
        status: 'PAUSED',
        lastError: oldError,
        handoff: handoff(exhausted),
      })
      const providerRead = vi.fn<PullRequestStateGateway['getPullRequest']>(async () => {
        throw new Error('隔离夹具不允许访问 provider')
      })
      const deps = { now: () => NOW, pullRequestStates: { getPullRequest: providerRead } }
      const scope = { taskId }
      const {
        candidates: [captured],
      } = await asRole('keel_control', (c) => selectAnomalyCandidates(c, deps, scope))
      if (captured === undefined) throw new Error('没有捕获到旧冷却异常扫描')
      expect(captured.task).toMatchObject({
        id: taskId,
        status: 'PAUSED',
        control_generation: 0,
        handoff: handoff(exhausted),
      })

      const lockedFacts = {
        原终止依据不变: exhausted,
        同码新原因另定到期: renewed,
        更新为未知归因: { ...exhausted, attribution: 'unknown' },
        同码新依据仍能终止: {
          ...exhausted,
          reason: '夹具下次扫描才能采用的独立终止依据',
          exited_at: '2026-12-07T11:58:00.000Z',
        },
      } as const
      const current = lockedFacts[arm]
      if (arm !== '原终止依据不变') {
        // 只变当前停机证据；不借 last_error、状态或代次变化触发其他守卫。
        const updated = await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff=$2::jsonb
             WHERE id=$1 AND status='PAUSED' AND control_generation=0`,
            [taskId, JSON.stringify(handoff(current))],
          ),
        )
        expect(updated.rowCount).toBe(1)
      }

      const observed = await tryDeterministicRecovery(captured, sha256Text(taskId), deps)
      if (arm !== '原终止依据不变') {
        expect(observed).toBeNull()
        expect(await getManagedTicket(taskId)).toMatchObject({
          ok: true,
          value: {
            status: 'PAUSED',
            control_generation: 0,
            last_error: oldError,
            handoff: handoff(current),
          },
        })
      }
      if (arm === '原终止依据不变' || arm === '同码新依据仍能终止') {
        const fresh = arm === '原终止依据不变' ? observed : await tickTianwenSupervisor(deps, scope)
        expect(fresh).toMatchObject(
          arm === '原终止依据不变'
            ? {
                taskId,
                action: 'non_business_exit_failed',
                status: 'FAILED',
              }
            : ok({
                taskId,
                action: 'non_business_exit_failed',
                status: 'FAILED',
              }),
        )
        expect(await getManagedTicket(taskId)).toMatchObject({
          ok: true,
          value: {
            status: 'FAILED',
            control_generation: 1,
            last_error: current.reason,
            handoff: handoff({ ...current, next_retry_at: null, exited_at: NOW }),
          },
        })
      } else {
        expect(await tickTianwenSupervisor(deps, scope)).toEqual(ok(null))
      }
      expect(providerRead).not.toHaveBeenCalled()
    },
  )

  it('覆盖全生命周期故障注入、失联纯心跳围栏、健康任务零误抢、并发与人工撤销竞态', async () => {
    const { repoId, digest } = await seedRawRepoAndPackage()

    // 1. 失联但仍有心跳（lease_until 在未来 + 仅有 heartbeat 事件 + 超 30m）-> 围栏释放并拒绝旧 worker
    const hbStallId = await insertRawTask({
      repoId,
      digest,
      status: 'READY',
      attempts: 0,
      maxAttempts: 5,
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
    })
    const staleClaim = await claimManagedTicketTask('2026-12-07T10:00:00.000Z', hbStallId, 300)
    if (staleClaim === null) throw new Error('expected staleClaim to succeed')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET lease_until = '2026-12-07T12:15:00.000Z'::timestamptz,
             created_at = '2026-12-07T10:00:00.000Z'::timestamptz,
             updated_at = '2026-12-07T11:58:00.000Z'::timestamptz
         WHERE id=$1`,
        [hbStallId],
      ),
    )
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_event
         SET occurred_at = '2026-12-07T10:00:00.000Z'::timestamptz
         WHERE task_id=$1`,
        [hbStallId],
      ),
    )
    await asRole('keel_control', (c) =>
      c.query(
        `INSERT INTO managed_ticket_event(task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketProgress', $2::jsonb, '2026-12-07T11:58:00.000Z'::timestamptz)`,
        [hbStallId, JSON.stringify({ kind: 'heartbeat', observedAt: '2026-12-07T11:58:00.000Z' })],
      ),
    )

    // 对照：持有效租约且 10 分钟前产生 tool_use 有效进展的 RUNNING 任务绝不误抢
    const healthyRunningId = await insertRawTask({
      repoId,
      digest,
      status: 'RUNNING',
      leaseToken: randomUUID(),
      leaseUntil: '2026-12-07T12:15:00.000Z',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T11:50:00.000Z',
    })
    await asRole('keel_control', (c) =>
      c.query(
        `INSERT INTO managed_ticket_event(task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketProgress', $2::jsonb, '2026-12-07T11:50:00.000Z'::timestamptz)`,
        [
          healthyRunningId,
          JSON.stringify({ kind: 'tool_use', observedAt: '2026-12-07T11:50:00.000Z' }),
        ],
      ),
    )

    const hbRes = await tickTianwenSupervisor({ now: () => NOW })
    if (!hbRes.ok) throw hbRes.error
    expect(hbRes.value?.taskId).toBe(hbStallId)
    expect(hbRes.value?.action).toBe('fence_heartbeat_only_stall')
    expect(hbRes.value?.status).toBe('PAUSED')

    // 旧 worker 尝试用原 claim 结算必须被拒绝（CONFLICT）
    const lateWrite = await withManagedTicketClaim(staleClaim, async () => true)
    expect(lateWrite.ok).toBe(false)
    if (!lateWrite.ok) expect(lateWrite.error.kind).toBe('CONFLICT')

    // 健康 RUNNING 零误抢
    const healthyRunningAfter = await getManagedTicket(healthyRunningId)
    expect(healthyRunningAfter.ok && healthyRunningAfter.value.status).toBe('RUNNING')
    // 清理 healthyRunning，避免影响后续全量 tick
    await pauseManagedTicket(healthyRunningId, '测试人工暂停', NOW)

    // 2. outbox: 过期 LEASED -> 重置 PENDING；过期 EXECUTING -> UNCERTAIN 对账；孤儿 WAITING_GATEWAY -> PAUSED
    const leasedOutboxTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'WAITING_GATEWAY',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const intent1 = randomUUID()
    const outbox1 = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_title, pr_body, idempotency_key
         ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main','ai/feat-1',$5,$6,'production','reversible','["branch:ai/feat-1"]'::jsonb,'title','body',$7)`,
        [
          intent1,
          leasedOutboxTaskId,
          repoId,
          `https://example.test/${repoId}.git`,
          'a'.repeat(40),
          'b'.repeat(64),
          `idem-${intent1}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(
           id, action_intent_id, status, lease_token, lease_until, attempts, created_at, updated_at
         ) VALUES ($1,$2,'LEASED',$3,'2026-12-07T11:50:00.000Z'::timestamptz,1,'2026-12-07T11:40:00.000Z'::timestamptz,'2026-12-07T11:40:00.000Z'::timestamptz)`,
        [outbox1, intent1, randomUUID()],
      )
    })

    const resOutbox = await tickTianwenSupervisor(
      { now: () => NOW },
      { taskId: leasedOutboxTaskId },
    )
    expect(resOutbox.ok && resOutbox.value?.action).toBe('requeue_stale_outbox')
    const obRow = (
      await asOwner((c) =>
        c.query<{ status: string }>('SELECT status FROM managed_action_outbox WHERE id=$1', [
          outbox1,
        ]),
      )
    ).rows[0]
    expect(obRow?.status).toBe('PENDING')

    // 过期 EXECUTING outbox -> UNCERTAIN
    const execOutboxTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'MERGING',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const intent2 = randomUUID()
    const outbox2 = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_title, pr_body, idempotency_key
         ) VALUES ($1,$2,$3,$3,'merge_pr',$4,'main','ai/feat-2',$5,$6,'production','partially_reversible','["branch:ai/feat-2"]'::jsonb,'title','body',$7)`,
        [
          intent2,
          execOutboxTaskId,
          repoId,
          `https://example.test/${repoId}.git`,
          'c'.repeat(40),
          'd'.repeat(64),
          `idem-${intent2}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(
           id, action_intent_id, status, lease_token, lease_until, attempts, created_at, updated_at
         ) VALUES ($1,$2,'EXECUTING',$3,'2026-12-07T11:55:00.000Z'::timestamptz,1,'2026-12-07T11:50:00.000Z'::timestamptz,'2026-12-07T11:50:00.000Z'::timestamptz)`,
        [outbox2, intent2, randomUUID()],
      )
    })
    const resExec = await tickTianwenSupervisor({ now: () => NOW }, { taskId: execOutboxTaskId })
    expect(resExec).toEqual(ok(null))
    const beforeSweep = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_action_outbox WHERE id=$1', [
        outbox2,
      ]),
    )
    expect(beforeSweep.rows[0]?.status).toBe('EXECUTING')
    const createPullRequest = vi.fn(async (): Promise<never> => {
      throw new Error('stop 之后不得认领或写远端')
    })
    expect(
      await runActionGatewayOnce(
        {
          now: () => NOW,
          push: new GitCliPushGateway(null),
          pullRequests: { createPullRequest },
        },
        () => true,
      ),
    ).toEqual(ok(null))
    expect(createPullRequest).not.toHaveBeenCalled()
    const obRow2 = (
      await asOwner((c) =>
        c.query<{ status: string }>('SELECT status FROM managed_action_outbox WHERE id=$1', [
          outbox2,
        ]),
      )
    ).rows[0]
    expect(obRow2?.status).toBe('UNCERTAIN')

    // 孤立 WAITING_GATEWAY（无 outbox）-> PAUSED
    const orphanGwId = await insertRawTask({
      repoId,
      digest,
      status: 'WAITING_GATEWAY',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const resOrphanGw = await tickTianwenSupervisor({ now: () => NOW }, { taskId: orphanGwId })
    if (!resOrphanGw.ok) throw resOrphanGw.error
    expect(resOrphanGw.value?.action).toBe('pause_orphaned_gateway')
    expect(resOrphanGw.value?.status).toBe('PAUSED')

    // 3. check target: 缺失 / 陈旧超时 / READY 脱节
    const missingCtTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'PR_OPENED',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const resMissingCt = await tickTianwenSupervisor(
      { now: () => NOW },
      { taskId: missingCtTaskId },
    )
    expect(resMissingCt.ok && resMissingCt.value?.action).toBe('pause_missing_check_target')

    const staleCtTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'CHECKING',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
    })
    await seedCheckTargetFixture({
      repoId,
      taskId: staleCtTaskId,
      status: 'CHECKING',
      headBranch: 'ai/ct-stale',
      headSha: 'e'.repeat(40),
      diffDigest: 'f'.repeat(64),
      prNumber: 401,
      prUrl: 'https://example.test/pr/401',
      requiredChecks: ['ci'],
      deadlineAt: '2026-12-07T11:00:00.000Z',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const resStaleCt = await tickTianwenSupervisor({ now: () => NOW }, { taskId: staleCtTaskId })
    if (!resStaleCt.ok) throw resStaleCt.error
    expect(resStaleCt.value?.action).toBe('timeout_stale_check_target')
    expect(resStaleCt.value?.status).toBe('PR_CHECKS_FAILED')

    const desyncedCtTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'CHECKING',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
    })
    await seedCheckTargetFixture({
      repoId,
      taskId: desyncedCtTaskId,
      status: 'READY',
      headBranch: 'ai/ct-ready',
      headSha: '1'.repeat(40),
      diffDigest: '2'.repeat(64),
      prNumber: 402,
      prUrl: 'https://example.test/pr/402',
      requiredChecks: ['ci'],
      deadlineAt: '2026-12-07T13:00:00.000Z',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const resDesync = await tickTianwenSupervisor({ now: () => NOW }, { taskId: desyncedCtTaskId })
    if (!resDesync.ok) throw resDesync.error
    expect(resDesync.value?.action).toBe('sync_ready_check_target')
    expect(resDesync.value?.status).toBe('PR_READY')

    // 4. 过期 DecisionRequest 与崩溃残留 PROCESSING 监督请求（且 tickPendingTicketTianwen 不抢 supervisor_recovery）
    const expDecTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'WAITING_HUMAN',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
    })
    const expReq = await openDecisionRequestForTicket(
      {
        task_id: expDecTaskId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'exp.req',
        kind: 'design',
        question: '已过期的确认请求',
        options: ['A', 'B'],
        action_category: 'design',
        workflow_digest: digest,
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['file:src/a.ts'],
        },
        initial_status: 'WAITING_HUMAN',
      },
      '2026-12-07T10:00:00.000Z',
    )
    if (!expReq.ok) throw expReq.error
    await asOwner(async (c) => {
      await c.query(
        'UPDATE managed_decision_request SET expires_at=$3::timestamptz WHERE id=$1 AND revision=$2',
        [expReq.value.id, expReq.value.revision, '2026-12-07T11:00:00.000Z'],
      )
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1',
        [expDecTaskId, expReq.value.id, expReq.value.revision],
      )
    })
    const resExpDec = await tickTianwenSupervisor({ now: () => NOW }, { taskId: expDecTaskId })
    if (!resExpDec.ok) throw resExpDec.error
    expect(resExpDec.value?.action).toBe('expire_stale_decision_request')
    expect(resExpDec.value?.status).toBe('PAUSED')

    // 监督 PROCESSING 租约过期：tickPendingTicketTianwen 不得抢走，交监督器恢复
    const supProcTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'WAITING_HUMAN',
      leaseToken: randomUUID(),
      leaseUntil: '2026-12-07T11:30:00.000Z',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:30:00.000Z',
    })
    const supReq = await openDecisionRequestForTicket(
      {
        task_id: supProcTaskId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'supervisor.rescue.g0',
        kind: 'recovery',
        question: '监督救援中',
        options: ['rework: a', 'escalate_human: b'],
        action_category: 'supervisor_recovery',
        workflow_digest: digest,
        impact: {
          environment: 'local',
          reversibility: 'partially_reversible',
          affected_resources: [`supervisor:task:${supProcTaskId}`],
        },
        initial_status: 'PROCESSING',
      },
      '2026-12-07T11:00:00.000Z',
    )
    if (!supReq.ok) throw supReq.error
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1',
        [supProcTaskId, supReq.value.id, supReq.value.revision],
      ),
    )
    const nonSupTick = await tickPendingTicketTianwen(
      async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'defer',
            rationale: 'should not be called',
            basis_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
          usage: ZERO_USAGE,
        },
      }),
      supProcTaskId,
    )
    expect(nonSupTick.ok && nonSupTick.value).toBeNull()

    const resSupProc = await tickTianwenSupervisor({ now: () => NOW }, { taskId: supProcTaskId })
    if (!resSupProc.ok) throw resSupProc.error
    expect(resSupProc.value?.action).toBe('recover_expired_supervisor_decision')
    expect(resSupProc.value?.status).toBe('PAUSED')

    // 5. 并发竞态与人工取消竞态
    const raceTaskId = await insertRawTask({
      repoId,
      digest,
      status: 'READY',
      attempts: 5,
      maxAttempts: 5,
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    const [rA, rB] = await Promise.all([
      tickTianwenSupervisor({ now: () => NOW }, { taskId: raceTaskId }),
      tickTianwenSupervisor({ now: () => NOW }, { taskId: raceTaskId }),
    ])
    expect(rA.ok && rB.ok).toBe(true)
    const hitCount = [rA.ok ? rA.value : null, rB.ok ? rB.value : null].filter(Boolean).length
    expect(hitCount).toBe(1)

    // 人工取消后的终态绝不复活
    const cancelledId = await insertRawTask({
      repoId,
      digest,
      status: 'PAUSED',
      lastError: 'RUN_TIMEOUT: 临时超时',
      createdAt: '2026-12-07T11:00:00.000Z',
      updatedAt: '2026-12-07T11:00:00.000Z',
    })
    await cancelManagedTicket(cancelledId, '人工取消任务', NOW)
    const afterCancel = await tickTianwenSupervisor({ now: () => NOW }, { taskId: cancelledId })
    expect(afterCancel.ok && afterCancel.value).toBeNull()
  })

  it('端到端队列活性回归：36 个前置跳过任务压队下，租约过期卡单被恢复并跑通至 DONE，且投影完整一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-liveness-e2e-'))
    try {
      const fixture = await initGitFixture(dir)
      const repoId = await setupHighAutonomyRepo(fixture)
      const gateway = new StubGitHubGateway(fixture.remote)

      const pkg = fixtureRoutePackage({
        completionTarget: 'merged',
      }) as unknown as JstackRoutePackage
      const pkgPath = join(dir, 'route-package.json')
      await writeFile(pkgPath, JSON.stringify(pkg))

      const basePlan = fixtureRoutePlan('XS', 1)
      const firstTicket = basePlan.tickets[0]
      if (firstTicket === undefined) throw new Error('missing ticket')
      const plan = {
        ...basePlan,
        tickets: [{ ...firstTicket, title: '端到端活性闭环', scope_paths: ['src'] }],
      }

      const worker: ManagedWorkflowWorker = {
        harness: 'claude-code',
        toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
        verifyTimeoutMs: 5_000,
        maxRunMs: 15_000,
        pullRequests: gateway,
        plan: async () => ({ ok: true, value: { output: plan, usage: TEST_USAGE } }),
        run: async ({ stage, baseline_commit, input_commit, workspace_path }) => {
          if (stage === 'execute') {
            await mkdir(join(workspace_path, 'src'), { recursive: true })
            await writeFile(
              join(workspace_path, 'src', 'liveness-e2e.ts'),
              'export const ok = true\n',
            )
            await git(workspace_path, 'add', '-A')
            await git(workspace_path, 'commit', '-m', 'feat: liveness e2e')
            const head = await git(workspace_path, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'execute ok',
                  commit: head,
                  worktree_head: head,
                },
              },
            }
          }
          if (stage === 'verify') {
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'verify',
                  status: 'completed',
                  summary: 'verify ok',
                  worktree_head: input_commit,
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
            const diff = await diffDigest(workspace_path, baseline_commit, input_commit)
            if (!diff.ok) throw new Error(diff.error.detail)
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'review ok',
                  review: {
                    reviewed_commit: input_commit,
                    diff_digest: diff.value,
                    findings: [],
                  },
                },
              },
            }
          }
          const branch = await git(workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'land',
                status: 'completed',
                summary: 'land ok',
                land: {
                  branch,
                  commit: input_commit,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: 'feat: liveness e2e',
                    pr_body: 'e2e',
                  },
                },
              },
            },
          }
        },
        decide: async () => ({
          ok: true,
          value: {
            output: {
              recommendation: 'defer',
              rationale: 'not used',
              basis_refs: [],
              assumptions: [],
              alternatives: [],
              unresolved_conflicts: [],
              missing_authority: [],
            },
            usage: TEST_USAGE,
          },
        }),
      }

      // 在同一仓库前面压入 36 条被跳过的旧任务（人工暂停 + 正常 READY 冷却）
      const digest = sha256Text('dummy-pkg')
      await asOwner((c) =>
        c.query(`INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb)`, [digest]),
      )
      for (let i = 0; i < 36; i++) {
        const ts = new Date(Date.parse('2026-12-07T01:00:00.000Z') + i * 1_000).toISOString()
        await insertRawTask({
          repoId,
          digest,
          status: 'PAUSED',
          lastError: 'PAUSED: 人工挂起对比队列',
          createdAt: ts,
          updatedAt: ts,
        })
      }

      const created = await createManagedWorkflow(repoId, pkgPath, '端到端活性验证', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      if (!created.ok) throw created.error
      const wfId = created.value

      // 推进规划与物化节点
      await tickManagedWorkflow(worker, wfId, { inlineTicket: false })
      await tickManagedWorkflow(worker, wfId, { inlineTicket: false })
      const taskRow = (
        await asOwner((c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL`,
            [wfId],
          ),
        )
      ).rows[0]
      if (taskRow === undefined) throw new Error('missing ticket task')
      const taskId = taskRow.id

      await asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='RUNNING', lease_token=$2, lease_until='2026-12-07T11:50:00.000Z'::timestamptz,
               attempts=1, updated_at='2026-12-07T11:50:00.000Z'::timestamptz
           WHERE id=$1`,
          [taskId, randomUUID()],
        ),
      )

      const expiredProj = await asRole('keel_control', (c) =>
        readTicketLivenessInTx(c, taskId, NOW),
      )
      expect(expiredProj?.anomaly).toBe('expired_lease_stall')
      expect(expiredProj?.owner).toBe('tianwen_supervisor')

      // 尽管有 36 条前置跳过任务，监督器第 1 轮扫描即恢复该任务为 READY
      const rescued = await tickTianwenSupervisor({ now: () => NOW }, { pageSize: 32 })
      if (!rescued.ok) throw rescued.error
      expect(rescued.value?.taskId).toBe(taskId)
      expect(rescued.value?.status).toBe('READY')

      // 完整驱动至 WAITING_GATEWAY -> PR_OPENED -> CHECKING -> PR_READY -> MERGING -> MERGED -> DONE
      for (let step = 0; step < 8; step++) {
        const tick = await tickManagedTicket(worker, taskId)
        if (!tick.ok) throw tick.error
        if (tick.value?.status === 'WAITING_GATEWAY') break
      }

      const pushGw = new GitCliPushGateway(null)
      const gw1 = await runActionGatewayOnce({ push: pushGw, pullRequests: gateway })
      if (!gw1.ok) throw gw1.error
      const ck1 = await observeThenEvaluateDelivery(
        { checks: gateway },
        { pullRequestStates: gateway },
      )
      if (!ck1.ok) throw ck1.error
      const mq1 = await evaluateAndQueueMergeForReadyTicket({
        taskId,
        pullRequestStates: gateway,
      })
      if (!mq1.ok) throw mq1.error
      const gw2 = await runActionGatewayOnce({ push: pushGw, pullRequests: gateway })
      if (!gw2.ok) throw gw2.error
      const wf2 = await tickManagedWorkflow(worker, wfId, { inlineTicket: false })
      if (!wf2.ok) throw wf2.error

      const finalTask = await getManagedTicket(taskId)
      expect(finalTask.ok && finalTask.value.status).toBe('DONE')

      const terminalProj = await asRole('keel_control', (c) => readTicketLivenessInTx(c, taskId))
      expect(terminalProj?.liveness_state).toBe('terminal')
      expect(terminalProj?.owner).toBe('none')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('#512 PR_READY 汇总、子票完成唤醒卡在 PAUSED 的父工作流、规划期孤儿唤醒与负向保护', async () => {
    // 1. 纯函数 summarizeWorkflowNodes 遇到 PR_READY 节点必须返回 READY 而非 PAUSED
    expect(
      summarizeWorkflowNodes([
        {
          id: randomUUID(),
          workflow_id: randomUUID(),
          graph_version: 1,
          node_key: 'n1',
          ticket_id: 'T-1',
          external_issue: null,
          ticket_title: 'done child',
          ticket_size: 'XS',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['ok'],
          ticket_task_id: randomUUID(),
          status: 'PR_READY',
          base_commit: null,
          worktree_path: null,
          output_commit: null,
          last_error: null,
          created_at: NOW,
          updated_at: NOW,
        },
      ]),
    ).toEqual({ status: 'READY', lastError: null })

    const dir = await mkdtemp(join(tmpdir(), 'keel-512-wf-'))
    try {
      const fixture = await initGitFixture(dir)
      const repoId = await setupHighAutonomyRepo(fixture)
      const gateway = new StubGitHubGateway(fixture.remote)
      const pkg = fixtureRoutePackage({
        completionTarget: 'branch_ready',
      }) as unknown as JstackRoutePackage
      const pkgPath = join(dir, 'route-pkg.json')
      await writeFile(pkgPath, JSON.stringify(pkg))

      const plan = fixtureRoutePlan('XS', 1)
      const firstTicket = plan.tickets[0]
      if (firstTicket === undefined) throw new Error('missing ticket in plan')
      const fixedPlan = {
        ...plan,
        tickets: [{ ...firstTicket, scope_paths: ['src'] }],
      }

      const healthyCalls = 0
      const wfWorker: ManagedWorkflowWorker = {
        harness: 'claude-code',
        toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
        verifyTimeoutMs: 5_000,
        maxRunMs: 15_000,
        pullRequests: gateway,
        plan: async () => ({ ok: true, value: { output: fixedPlan, usage: ZERO_USAGE } }),
        run: async ({ context, stage, baseline_commit, input_commit, workspace_path }) => {
          if (stage === 'execute') {
            await writeFile(join(workspace_path, 'src', 'index.ts'), 'export const value = 512\n')
            await git(workspace_path, 'add', '-A')
            await git(
              workspace_path,
              '-c',
              'user.name=Keel Managed Executor',
              '-c',
              'user.email=keel-managed@invalid',
              'commit',
              '-m',
              'feat: child done parent pause',
            )
            const head = await git(workspace_path, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'done',
                  commit: head,
                  worktree_head: head,
                },
              },
            }
          }
          if (stage === 'verify') {
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'verify',
                  status: 'completed',
                  summary: 'verified',
                  worktree_head: input_commit,
                  checks: [
                    {
                      command: 'git status --porcelain',
                      exit_code: 0,
                      passed: true,
                      output_digest: sha256Text('clean'),
                      output_excerpt: 'clean',
                    },
                  ],
                },
              },
            }
          }
          if (stage === 'review') {
            const diff = await diffDigest(workspace_path, baseline_commit, input_commit)
            if (!diff.ok) throw new Error(diff.error.detail)
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  obligation_verifications: fixtureReviewEvidence(context),
                  status: 'completed',
                  summary: 'reviewed',
                  review: {
                    reviewed_commit: input_commit,
                    diff_digest: diff.value,
                    findings: [],
                  },
                },
              },
            }
          }
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'land',
                status: 'completed',
                summary: 'landed',
                land: {
                  branch: await git(workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD'),
                  commit: input_commit,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: 'feat: 512',
                    pr_body: 'test',
                  },
                },
              },
            },
          }
        },
      }

      // 2. 子票已完成但父单因历史 ACTION_UNCERTAIN 卡在 PAUSED，且节点卡在 FAILED -> 自动唤醒归档 DONE
      const wfRes = await createManagedWorkflow(repoId, pkgPath, '子票完成父单归档恢复', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      if (!wfRes.ok) throw wfRes.error
      const wfId = wfRes.value
      await tickManagedWorkflow(wfWorker, wfId, { inlineTicket: false })
      await tickManagedWorkflow(wfWorker, wfId, { inlineTicket: false })
      const taskRow = (
        await asOwner((c) =>
          c.query<{ id: string }>(
            'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL',
            [wfId],
          ),
        )
      ).rows[0]
      if (taskRow === undefined) throw new Error('missing task')
      for (let i = 0; i < 4; i++) {
        await tickManagedTicket(wfWorker, taskRow.id)
      }
      const doneChild = await getManagedTicket(taskRow.id)
      expect(doneChild.ok && doneChild.value.status).toBe('DONE')

      // 人工制造卡在 PAUSED (ACTION_UNCERTAIN:) + 节点卡在 FAILED (ACTION_UNCERTAIN:) 的失联态
      await asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='ACTION_UNCERTAIN: transient gateway pause' WHERE workflow_id=$1`,
          [wfId],
        )
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='ACTION_UNCERTAIN: transient gateway pause' WHERE id=$1`,
          [wfId],
        )
      })
      const woken = await tickManagedWorkflow(wfWorker, undefined, { inlineTicket: false })
      expect(woken.ok).toBe(true)
      expect(woken.ok && woken.value?.workflowId).toBe(wfId)
      expect(woken.ok && woken.value?.status).toBe('DONE')

      // 3. 规划期 PAUSED 孤儿在冷却期过后自动唤醒并建图 READY；人工 PAUSED_BY_USER 不被唤醒；健康 RUNNING 不被抢占
      const wfOrphanRes = await createManagedWorkflow(repoId, pkgPath, '规划期 PAUSED 孤儿恢复', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      const wfManualRes = await createManagedWorkflow(repoId, pkgPath, '人工暂停规划保护反例', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      const wfHealthyRes = await createManagedWorkflow(repoId, pkgPath, '健康运行中保护反例', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      if (!wfOrphanRes.ok || !wfManualRes.ok || !wfHealthyRes.ok)
        throw new Error('wf create failed')
      await asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='PLAN_TRANSIENT: interrupted', updated_at=now() - interval '60 seconds' WHERE id=$1`,
          [wfOrphanRes.value],
        )
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='PAUSED_BY_USER: manual pause', updated_at=now() - interval '60 seconds' WHERE id=$1`,
          [wfManualRes.value],
        )
        await c.query(
          `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes' WHERE id=$1`,
          [wfHealthyRes.value, randomUUID()],
        )
      })
      const orphanTick = await tickManagedWorkflow(wfWorker, undefined, { inlineTicket: false })
      expect(orphanTick.ok && orphanTick.value?.workflowId).toBe(wfOrphanRes.value)
      expect(orphanTick.ok && orphanTick.value?.status).toBe('READY')
      // 显式人工暂停与健康 RUNNING 工作流未被认领抢占
      expect(
        await tickManagedWorkflow(wfWorker, wfManualRes.value, { inlineTicket: false }),
      ).toEqual(ok(null))
      expect(
        await tickManagedWorkflow(wfWorker, wfHealthyRes.value, { inlineTicket: false }),
      ).toEqual(ok(null))
      expect(healthyCalls).toBe(0)

      // 4. 等人竞态与已答复请求保护反例：WAITING_HUMAN 下已落盘拒绝决议时确定性收口 CANCELLED（不误唤醒 READY）
      await tickManagedWorkflow(wfWorker, wfOrphanRes.value, { inlineTicket: false })
      const raceTaskRow = (
        await asOwner((c) =>
          c.query<{ id: string }>(
            'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL',
            [wfOrphanRes.value],
          ),
        )
      ).rows[0]
      if (raceTaskRow === undefined) throw new Error('missing race task')
      const opened = await openDecisionRequestForTicket(
        {
          task_id: raceTaskRow.id,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'ticket.race.reject',
          kind: 'approval',
          question: '竞态拒绝测试',
          options: ['继续执行', '停止并取消任务'],
          action_category: 'ticket.resume',
          impact: {
            environment: 'production',
            reversibility: 'reversible',
            affected_resources: ['src'],
          },
          workflow_digest: (await getManagedWorkflowProjection(wfOrphanRes.value)).ok
            ? (
                (await getManagedWorkflowProjection(wfOrphanRes.value)) as {
                  ok: true
                  value: { workflow: { package_digest: string } }
                }
              ).value.workflow.package_digest
            : sha256Text('fallback'),
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
      )
      if (!opened.ok) throw opened.error
      await asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1`,
          [raceTaskRow.id, opened.value.id],
        ),
      )
      // 模拟登记等待竞态：决议已落盘 RESOLVED，但 ticket 滞留在 WAITING_HUMAN
      await asOwner(async (c) => {
        const resDigest = sha256CanonicalJson({
          request_id: opened.value.id,
          request_revision: 1,
          input_digest: opened.value.input_digest,
          answer_option_id: 'option-2',
          answer: '停止并取消任务',
          actor: 'human:local-operator',
          now: NOW,
        })
        await c.query(
          `INSERT INTO managed_decision_resolution(
             id, request_id, request_revision, input_digest, disposition,
             answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
             authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
             delegation_policy_version, context_digest, resolved_at
           ) VALUES(
             $1,$2,1,$3,'human_confirmed','option-2','停止并取消任务','竞态测试拒绝',
             'E3','[]'::jsonb,'{"type":"human","authenticated_id":"local-operator"}'::jsonb,
             '[]'::jsonb,'["human answer"]'::jsonb,$4,NULL,NULL,$5,$6
           )`,
          [
            randomUUID(),
            opened.value.id,
            opened.value.input_digest,
            opened.value.observed_memory_epoch ?? null,
            resDigest,
            NOW,
          ],
        )
        await c.query(
          `UPDATE managed_decision_request SET status='RESOLVED', updated_at=$2 WHERE id=$1 AND revision=1`,
          [opened.value.id, NOW],
        )
      })
      const raceRec = await tickTianwenSupervisor(
        {
          now: () => '2026-12-07T12:10:00.000Z',
          decide: async () => {
            throw new Error('已答复请求不得再触发 decide')
          },
        },
        { taskId: raceTaskRow.id },
      )
      expect(raceRec.ok && raceRec.value?.status).toBe('CANCELLED')
      const finalRaceTask = await getManagedTicket(raceTaskRow.id)
      expect(finalRaceTask.ok && finalRaceTask.value.status).toBe('CANCELLED')

      // 5. 策略撤销负向保护：规划期 PAUSED 在策略全部撤销后不被自动唤醒
      const pols = await listDelegationPolicies(repoId)
      for (const p of pols) {
        if (p.revoked_at === undefined) {
          await revokeDelegationPolicy(p.id, 'owner-alice', 'revoke all policies', NOW)
        }
      }
      const wfRevokedRes = await createManagedWorkflow(repoId, pkgPath, '撤权规划暂停保护', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      if (!wfRevokedRes.ok) throw wfRevokedRes.error
      await asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='PLAN_TRANSIENT: waiting', updated_at=now() - interval '60 seconds' WHERE id=$1`,
          [wfRevokedRes.value],
        ),
      )
      expect(
        await tickManagedWorkflow(wfWorker, wfRevokedRes.value, { inlineTicket: false }),
      ).toEqual(ok(null))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('#514 隔离恢复双端协同与台账对账闭合：同纪元静默、变更纪元双端放行并交 DONE，PAUSED_BY_USER 不误醒', async () => {
    expect(reconcileStopRuleCatalog().undecidedCount).toBe(0)

    const dir = await mkdtemp(join(tmpdir(), 'keel-514-liveness-'))
    try {
      const fixture = await initGitFixture(dir)
      const repoId = await setupHighAutonomyRepo(fixture)
      const pols = await listDelegationPolicies(repoId)
      const policy = pols.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
      if (policy === undefined) throw new Error('missing active policy')

      const pkg = fixtureRoutePackage({
        completionTarget: 'branch_ready',
      }) as unknown as JstackRoutePackage
      const pkgPath = join(dir, 'pkg.json')
      await writeFile(pkgPath, JSON.stringify(pkg))

      const plan = fixtureRoutePlan('XS', 1)
      const firstTicket = plan.tickets[0]
      if (firstTicket === undefined) throw new Error('missing ticket')
      const fixedPlan = {
        ...plan,
        tickets: [{ ...firstTicket, scope_paths: ['src'] }],
      }

      const wfWorker: ManagedWorkflowWorker = {
        harness: 'claude-code',
        toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
        verifyTimeoutMs: 5_000,
        maxRunMs: 15_000,
        plan: async () => ({ ok: true, value: { output: fixedPlan, usage: ZERO_USAGE } }),
        run: async ({ stage, baseline_commit, input_commit, workspace_path }) => {
          if (stage === 'execute') {
            await writeFile(join(workspace_path, 'src', 'index.ts'), 'export const value = 514\n')
            await git(workspace_path, 'add', '-A')
            await git(
              workspace_path,
              '-c',
              'user.name=Keel Managed Executor',
              '-c',
              'user.email=keel-managed@invalid',
              'commit',
              '-m',
              'feat: deliver 514',
            )
            const head = await git(workspace_path, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'execute done',
                  commit: head,
                  worktree_head: head,
                },
              },
            }
          }
          if (stage === 'verify') {
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'verify',
                  status: 'completed',
                  summary: 'verify ok',
                  worktree_head: input_commit,
                  checks: [
                    {
                      command: 'git status --porcelain',
                      exit_code: 0,
                      passed: true,
                      output_digest: sha256Text('clean'),
                      output_excerpt: 'clean',
                    },
                  ],
                },
              },
            }
          }
          if (stage === 'review') {
            const diff = await diffDigest(workspace_path, baseline_commit, input_commit)
            if (!diff.ok) throw new Error(diff.error.detail)
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'review ok',
                  review: {
                    reviewed_commit: input_commit,
                    diff_digest: diff.value,
                    findings: [],
                  },
                },
              },
            }
          }
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'land',
                status: 'completed',
                summary: 'land ok',
                land: {
                  branch: await git(workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD'),
                  commit: input_commit,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: 'feat: 514',
                    pr_body: 'test',
                  },
                },
              },
            },
          }
        },
      }

      const wfRes = await createManagedWorkflow(repoId, pkgPath, '#514 隔离恢复全闭环', {
        scopePaths: ['src'],
        worktreeRoot: fixture.worktreeRoot,
      })
      if (!wfRes.ok) throw wfRes.error
      await tickManagedWorkflow(wfWorker, wfRes.value, { inlineTicket: false })
      await tickManagedWorkflow(wfWorker, wfRes.value, { inlineTicket: false })
      const taskRow = (
        await asOwner((c) =>
          c.query<{ id: string }>(
            'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL',
            [wfRes.value],
          ),
        )
      ).rows[0]
      if (taskRow === undefined) throw new Error('missing task')

      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_FAIL_514' WHERE id=$1`,
          [taskRow.id],
        ),
      )

      const iso = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-liveness-1',
          allowedProfiles: ['backup-1'],
          decide: async () => ({
            ok: false,
            error: makeError('AUTH_FAILED', '401 invalid'),
            usage: ZERO_USAGE,
          }),
        },
        { taskId: taskRow.id },
      )
      expect(iso.ok && iso.value?.kind).toBe('isolated')

      // 同纪元静默
      const sameEpoch = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-liveness-1',
          decide: async () => {
            throw new Error('同纪元不得重入')
          },
        },
        { taskId: taskRow.id },
      )
      expect(sameEpoch.ok && sameEpoch.value).toBeNull()

      // 新纪元双端协同恢复至 READY 并交付 DONE
      const woken = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-liveness-2',
          allowedProfiles: ['backup-1'],
          decide: async (input) => {
            const facts = JSON.parse(
              input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
            ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
            const reworkOpt = facts.request.options.find((o) => o.text.startsWith('rework:'))
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  recommendation: 'answer',
                  ...(reworkOpt === undefined ? {} : { answer_option_id: reworkOpt.id }),
                  operator_summary: '版本升级后恢复返工',
                  rationale: '配置纪元更新后恢复推进',
                  basis_refs: [
                    { kind: 'delegation_policy', id: policy.id, version: policy.version },
                  ],
                  assumptions: ['在授权范围内'],
                  alternatives: ['取消'],
                  unresolved_conflicts: [],
                  missing_authority: [],
                  validation_plan: '完成交付核验',
                  rollback_plan: '回退基线',
                  supervision_plan: {
                    fault_class: 'stalled_execution',
                    root_cause_code: 'stage.recoverable_fault',
                    diagnosis: '版本修复后返工',
                    guidance: '执行并交付',
                    expected_effect: 'DONE',
                    rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
                    rollback_method: 'reset',
                    recommended_action: 'rework',
                  },
                } as unknown as Parameters<typeof tickTianwenSupervisor>[0] extends never
                  ? never
                  : import('../../generated/managed.js').TianwenDecision,
              },
            }
          },
        },
        { taskId: taskRow.id },
      )
      expect(woken.ok && woken.value?.kind).toBe('rescued')
      expect(woken.ok && woken.value?.status).toBe('READY')

      for (let i = 0; i < 6; i++) {
        await tickManagedTicket(wfWorker, taskRow.id)
      }
      const delivered = await getManagedTicket(taskRow.id)
      expect(delivered.ok && delivered.value.status).toBe('DONE')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('#557 依赖/热点等待与旧超时记录的活性投影明确区分重观测、重建与缺证停人工职责', () => {
    const baseFacts = (overrides: Partial<TicketLivenessFacts>): TicketLivenessFacts => ({
      status: 'PAUSED',
      currentStage: 'execute',
      completionTarget: 'branch_ready',
      attempts: 0,
      maxAttempts: 4,
      leaseToken: null,
      leaseUntil: null,
      pendingDecisionId: null,
      lastError: null,
      handoff: {},
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      activeDecisionStatus: null,
      activeDecisionCategory: null,
      activeDecisionExpiresAt: null,
      activeDecisionCreatedAt: null,
      hasUncertainOutbox: false,
      hasExpiredExecutingOutbox: false,
      hasInflightOutbox: false,
      latestOutboxStatus: null,
      latestOutboxAction: null,
      latestOutboxLeaseUntil: null,
      latestOutboxNextAttemptAt: null,
      latestOutboxUpdatedAt: null,
      latestOutboxCreatedAt: null,
      latestCheckTargetId: null,
      latestCheckStatus: null,
      latestCheckDeadlineAt: null,
      latestCheckReobserveDeadlineAt: null,
      latestCheckLeaseUntil: null,
      latestCheckUpdatedAt: null,
      lastMeaningfulProgressAt: '2026-12-14T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-14T00:00:00.000Z',
      hasManualPauseEvent: false,
      worktreeAnomalyKind: null,
      recentFailedStageCount: 0,
      controlGeneration: 1,
      ...overrides,
    })
    const targetId = randomUUID()
    const nowIso = '2026-12-14T00:20:00.000Z'

    const validWait = evaluateTicketLiveness(
      baseFacts({
        lastError: `DEPENDENCY_WAIT:${targetId}:proactive_hotspot_coordination`,
        handoff: {
          supervision: {
            dependency_wait: {
              target_task_id: targetId,
              wait_deadline_at: '2026-12-14T00:30:00.000Z',
              reason: 'proactive_hotspot_contention',
            },
          },
        },
      }),
      nowIso,
    )
    expect(validWait).toMatchObject({
      liveness_state: 'valid_wait',
      owner: 'tianwen_supervisor',
      next_eligible_action: 'reconcile_dependency_wait',
    })

    const dueReobserve = evaluateTicketLiveness(
      baseFacts({
        lastError: `DEPENDENCY_WAIT:${targetId}:proactive_hotspot_coordination`,
        handoff: {
          supervision: {
            dependency_wait: {
              target_task_id: targetId,
              wait_deadline_at: '2026-12-14T00:15:00.000Z',
              reason: 'proactive_hotspot_contention',
            },
          },
        },
      }),
      nowIso,
    )
    expect(dueReobserve).toMatchObject({
      liveness_state: 'expired_wait',
      owner: 'tianwen_supervisor',
      next_eligible_action: 'reobserve_dependency_wait',
    })

    const missingTarget = evaluateTicketLiveness(
      baseFacts({
        lastError: `DEPENDENCY_WAIT:${targetId}:broken`,
        handoff: {},
      }),
      nowIso,
    )
    expect(missingTarget).toMatchObject({
      liveness_state: 'anomalous',
      owner: 'human_operator',
      next_eligible_action: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
    })

    const legacyPending = evaluateTicketLiveness(
      baseFacts({
        lastError: `DEPENDENCY_WAIT_TIMEOUT: 等待任务 ${targetId} 超时`,
        handoff: {},
      }),
      nowIso,
    )
    expect(legacyPending).toMatchObject({
      liveness_state: 'expired_wait',
      owner: 'tianwen_supervisor',
      next_eligible_action: 'reconstruct_legacy_dependency_wait',
    })

    const legacyGap = evaluateTicketLiveness(
      baseFacts({
        lastError: `DEPENDENCY_WAIT_TIMEOUT: 等待任务 ${targetId} 超时`,
        handoff: {
          supervision: {
            dependency_wait_legacy_gap: {
              detected_at: nowIso,
              missing_evidence: 'missing_structured_dependency_source',
              owner: 'human_operator',
              next_trigger: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
            },
          },
        },
      }),
      nowIso,
    )
    expect(legacyGap).toMatchObject({
      liveness_state: 'anomalous',
      owner: 'human_operator',
      next_eligible_action: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
    })
  })
})
