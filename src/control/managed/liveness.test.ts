import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  listDelegationPolicies,
  openDecisionRequestForTicket,
  revokeDelegationPolicy,
} from './decision-store.js'
import {
  computeMeaningfulProgressFromRecords,
  evaluateTicketLiveness,
  LIFECYCLE_LIVENESS_MATRIX,
  type TicketLivenessFacts,
} from './liveness-policy.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { reconcileStopRuleCatalog } from './stop-rule-catalog.js'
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
        '0'.repeat(40),
        `/tmp/keel-wt-${id}`,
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
    expect(resExec.ok && resExec.value?.action).toBe('expire_executing_outbox_to_uncertain')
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
      const ck1 = await runCheckGatewayOnce({ checks: gateway, pullRequestStates: gateway })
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
        run: async ({ stage, baseline_commit, input_commit, workspace_path }) => {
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
