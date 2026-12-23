import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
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
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway, inspectLocalBranchDrift } from '../../fact/git-push.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { rollbackControlProbe } from '../../test-support/control-rollback-probe.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { isolateStageRecovery } from '../../test-support/ticket-recovery.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { reconcileReplanAndAdaptiveWaits } from './adaptive-rescue-store.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { checkAuthorizationAvailable, listCheckEvidence } from './check-store.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import { readNonBusinessExitState } from './escalation-policy.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { recordDelegationPolicy } from './policy-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, listManagedTicketStages, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)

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

async function commitFile(
  cwd: string,
  relPath: string,
  body: string,
  author?: { readonly name: string; readonly email: string },
): Promise<string> {
  await mkdir(dirname(join(cwd, relPath)), { recursive: true })
  await writeFile(join(cwd, relPath), body)
  await git(cwd, 'add', relPath)
  const effectiveAuthor = author ?? { name: 'Keel Test', email: 'keel@example.test' }
  const authorArgs = [
    '-c',
    `user.name=${effectiveAuthor.name}`,
    '-c',
    `user.email=${effectiveAuthor.email}`,
  ]
  await git(cwd, ...authorArgs, 'commit', '-m', `update ${relPath}`)
  return git(cwd, 'rev-parse', 'HEAD')
}

function fullPolicyFor(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  const now = '2026-11-01T00:00:00.000Z'
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'head-drift-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: now,
    valid_from: now,
    created_at: now,
    rules: [
      {
        id: 'push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: [remoteUrl, 'branch:ai/*', 'base:main'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, 'base:main'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
  } as unknown as DelegationPolicyVersion
}

class MemoryPullRequestController
  implements
    PullRequestGateway,
    PullRequestMergeGateway,
    PullRequestStateGateway,
    RequiredCheckGateway
{
  readonly prNumber = 42
  readonly prUrl = 'https://github.com/acme/widget/pull/42'
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly provenance = new Map<string, PullRequestCommitProvenance>()
  readonly greenShas = new Set<string>()
  headBranch = ''
  constructor(
    private readonly bareRemote: string,
    private readonly remoteUrl: string,
  ) {}

  async remoteHeadSha(): Promise<string | null> {
    if (this.headBranch === '') return null
    try {
      return await git(
        this.bareRemote,
        'rev-parse',
        '--verify',
        `refs/heads/${this.headBranch}^{commit}`,
      )
    } catch {
      return null
    }
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    return ok({ number: this.prNumber, url: this.prUrl, created: this.mergeCalls.length === 0 })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const headSha = await this.remoteHeadSha()
    const mergedCall = this.mergeCalls.at(-1)
    return ok({
      number: input.number,
      url: this.prUrl,
      state: mergedCall !== undefined ? 'closed' : 'open',
      merged: mergedCall !== undefined,
      mergedAt: mergedCall !== undefined ? '2026-11-11T01:00:00.000Z' : null,
      mergeSha: mergedCall !== undefined ? 'f'.repeat(40) : null,
      closedAt: mergedCall !== undefined ? '2026-11-11T01:00:00.000Z' : null,
      headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles() {
    return ok([])
  }

  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    const found = this.provenance.get(input.sha)
    if (found !== undefined) return ok(found)
    return ok({
      sha: input.sha,
      authorLogin: 'trusted-dev',
      committerLogin: 'trusted-dev',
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
    const actualHead = await this.remoteHeadSha()
    if (
      actualHead !== null &&
      input.expectedHeadSha !== undefined &&
      actualHead !== input.expectedHeadSha
    ) {
      return err(
        makeError(
          'CONFLICT',
          `PR_HEAD_DRIFT: PR #${input.prNumber} head SHA ${actualHead} 与目标 SHA ${input.expectedHeadSha} 不一致`,
        ),
      )
    }
    const sha = actualHead ?? input.expectedHeadSha ?? ''
    const isGreen = this.greenShas.has(sha)
    const checks: readonly RequiredCheckFact[] = [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: isGreen ? 'success' : 'pending',
        externalId: `run-${sha.slice(0, 8)}`,
        detailsUrl: 'https://github.com/acme/widget/runs/1',
      },
    ]
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: this.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: sha,
      observedAt: input.observedAt,
      checks,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    const actualHead = await this.remoteHeadSha()
    if (actualHead !== input.expectedHeadSha) {
      return err(
        makeError(
          'CONFLICT',
          `Head branch was modified: expected ${input.expectedHeadSha}, actual ${actualHead ?? 'missing'}`,
        ),
      )
    }
    this.mergeCalls.push(input)
    return ok({ merged: true, sha: 'f'.repeat(40), message: 'merged' })
  }
}

async function setupWorkflowRepo(
  options: {
    readonly completionTarget?: 'pr_ready' | 'merged'
    readonly trustedSpecAuthors?: readonly string[]
    readonly protectedPaths?: readonly string[]
    readonly externalIssue?: string
  } = {},
) {
  const base = await mkdtemp(join(tmpdir(), 'keel-head-drift-'))
  const remote = join(base, 'remote.git')
  const seed = join(base, 'seed')
  const worktreeRoot = join(base, 'worktrees')
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', seed])
  await git(seed, 'config', 'user.name', 'Keel Managed Executor')
  await git(seed, 'config', 'user.email', 'keel-managed@invalid')
  await commitFile(seed, 'src/app.ts', 'export const v = 0\n')
  await commitFile(seed, 'docs/notes.md', 'initial\n')
  await git(seed, 'remote', 'add', 'origin', remote)
  await git(seed, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, local_path,
         trusted_spec_authors, protected_paths, max_auto_merge_files
       ) VALUES($1, 'github', $2, 'main', $3, $4::jsonb, $5::jsonb, 30)`,
      [
        repoId,
        remoteUrl,
        seed,
        options.trustedSpecAuthors === undefined
          ? '[]'
          : JSON.stringify(options.trustedSpecAuthors),
        JSON.stringify(
          options.protectedPaths ?? ['.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
        ),
      ],
    ),
  )
  const recorded = await recordDelegationPolicy(fullPolicyFor(repoId, remoteUrl))
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkgPath = join(base, 'route.json')
  await writeFile(
    routePkgPath,
    JSON.stringify(
      fixtureRoutePackage({
        completionTarget: options.completionTarget ?? 'merged',
      }),
    ),
  )
  const plan = fixtureRoutePlan('XS', 1)
  const created = await createManagedWorkflow(repoId, routePkgPath, 'test head drift', {
    scopePaths: ['src', 'docs'],
    worktreeRoot,
    ...(options.externalIssue === undefined ? {} : { externalIssue: options.externalIssue }),
  })
  if (!created.ok) throw new Error(created.error.detail)
  const committed = await commitManagedWorkflowPlan(created.value, plan)
  if (!committed.ok) throw new Error(committed.error.detail)

  const controller = new MemoryPullRequestController(remote, remoteUrl)
  return {
    base,
    remote,
    remoteUrl,
    seed,
    worktreeRoot,
    repoId,
    workflowId: created.value,
    controller,
  }
}

const workerTools = [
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

function makeWorkflowWorker(
  controller: PullRequestStateGateway,
  options: { readonly commitContent?: () => string; readonly headDriftLimit?: number } = {},
): ManagedWorkflowWorker {
  const usage = {
    tokens_in: 10,
    tokens_out: 10,
    cost_usd: 0.01,
    cost_basis: 'estimated' as const,
  }
  let round = 0
  return {
    harness: 'pi',
    toolInventory: workerTools,
    pullRequests: controller,
    ...(options.headDriftLimit === undefined ? {} : { headDriftLimit: options.headDriftLimit }),
    async run({ context, stage, workspace_path, baseline_commit }) {
      if (stage === 'execute') {
        round += 1
        const sha = await commitFile(
          workspace_path,
          'src/app.ts',
          options.commitContent ? options.commitContent() : `export const v = ${round}\n`,
        )
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `commit ${sha}`,
              commit: sha,
              worktree_head: sha,
            },
          },
        }
      }
      const headSha = await git(workspace_path, 'rev-parse', 'HEAD')
      if (stage === 'verify') {
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verify ok',
              worktree_head: headSha,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(`ok-${headSha}`),
                  output_excerpt: 'ok',
                },
              ],
            },
          },
        }
      }
      if (stage === 'review') {
        const digest = await diffDigest(workspace_path, baseline_commit, headSha)
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'review',
              obligation_verifications: fixtureReviewEvidence(context),
              status: 'completed',
              summary: 'review clean',
              review: {
                reviewed_commit: headSha,
                diff_digest: digest.value,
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
          usage,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land ok',
            land: {
              branch,
              commit: headSha,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'feat: head drift',
                pr_body: 'body',
              },
            },
          },
        },
      }
    },
  }
}

async function getTaskIdForWorkflow(workflowId: string): Promise<string> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ ticket_task_id: string }>(
      'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
      [workflowId],
    )
    const id = res.rows[0]?.ticket_task_id
    if (!id) throw new Error('missing ticket_task_id')
    return id
  })
}

async function advanceUntil(
  workflowId: string,
  worker: ManagedWorkflowWorker,
  stopWhen: (taskStatus: string) => boolean,
  maxSteps = 12,
): Promise<string> {
  const taskId = await getTaskIdForWorkflow(workflowId).catch(() => null)
  let currentTaskId = taskId
  for (let i = 0; i < maxSteps; i += 1) {
    const res = await tickManagedWorkflow(worker, workflowId)
    if (!res.ok) throw new Error(res.error.detail)
    if (currentTaskId === null) {
      currentTaskId = await getTaskIdForWorkflow(workflowId).catch(() => null)
    }
    if (currentTaskId !== null) {
      const task = await getManagedTicket(currentTaskId)
      if (task.ok && stopWhen(task.value.status)) return currentTaskId
    }
  }
  const snap = currentTaskId === null ? null : await getManagedTicket(currentTaskId)
  throw new Error(
    `did not reach expected ticket status in time (status=${snap?.ok ? snap.value.status : 'none'}, stage=${snap?.ok ? snap.value.current_stage : 'none'}, lastError=${snap?.ok ? snap.value.last_error : 'none'})`,
  )
}

async function simulateRemoteUpdateBranch(input: {
  readonly baseDir: string
  readonly bareRemote: string
  readonly headBranch: string
  readonly outOfScopeFile: string
  readonly content: string
  readonly author?: { readonly name: string; readonly email: string }
}): Promise<{ readonly baseSha: string; readonly newHeadSha: string }> {
  const workMain = await mkdtemp(join(input.baseDir, 'remote-op-'))
  await run('git', ['clone', '--no-local', input.bareRemote, workMain])
  await git(workMain, 'checkout', 'main')
  const baseSha = await commitFile(workMain, input.outOfScopeFile, input.content, input.author)
  await git(workMain, 'push', 'origin', 'main')

  await git(workMain, 'checkout', '-b', input.headBranch, `origin/${input.headBranch}`)
  await git(
    workMain,
    '-c',
    'user.name=GitHub',
    '-c',
    'user.email=noreply@github.com',
    'merge',
    '--no-ff',
    '--no-edit',
    baseSha,
  )
  const newHeadSha = await git(workMain, 'rev-parse', 'HEAD')
  await git(workMain, 'push', 'origin', input.headBranch)
  return { baseSha, newHeadSha }
}

async function simulateTrustedExternalCommit(input: {
  readonly baseDir: string
  readonly bareRemote: string
  readonly headBranch: string
  readonly filePath: string
  readonly content: string
  readonly author?: { readonly name: string; readonly email: string }
}): Promise<string> {
  const work = await mkdtemp(join(input.baseDir, 'ext-op-'))
  await run('git', ['clone', '--no-local', input.bareRemote, work])
  await git(work, 'checkout', '-b', input.headBranch, `origin/${input.headBranch}`)
  const newSha = await commitFile(
    work,
    input.filePath,
    input.content,
    input.author ?? {
      name: 'Trusted Reviewer',
      email: 'trusted@example.test',
    },
  )
  await git(work, 'push', 'origin', input.headBranch)
  return newSha
}

async function runGatewayStep(controller: MemoryPullRequestController, now: string) {
  return runActionGatewayOnce({
    push: new GitCliPushGateway(),
    pullRequests: controller,
    pullRequestMerge: controller,
    pullRequestStates: controller,
    now: () => now,
  })
}

async function runCheckPass(controller: MemoryPullRequestController, now: string) {
  const first = await observeThenEvaluateDelivery(
    { checks: controller, now: () => now },
    { pullRequestStates: controller },
  )
  if (!first.ok) throw new Error(first.error.detail)
  return first.value
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('head-drift deterministic re-verification (#361)', () => {
  it('#592 同一时限到期，监督代次栅栏不再阻住有效授权，重签许可后安全重观测，撤权与错误绑定仍阻断', async () => {
    const observeAt = '2026-11-11T00:06:00.000Z'
    const inspect = async (taskId: string, now: string) => {
      const row = await asOwner(
        async (c) =>
          (
            await c.query<{
              task_status: string
              check_status: string
              failure_kind: string | null
              deadline_at: Date
              reobserve_deadline_at: Date | null
              generation: string | number
              permit_generation: string | number
              permit_status: string
              authorization_id: string
              policy_active: boolean
              request_status: string | null
              last_error: string | null
              head_sha: string
            }>(
              `SELECT t.status AS task_status, ct.status AS check_status, ct.failure_kind,
           ct.deadline_at, ct.reobserve_deadline_at, t.control_generation AS generation,
           p.task_control_generation AS permit_generation, p.status AS permit_status, p.authorization_id,
           managed_action_policy_available(p.authorization_id,p.project_id,p.authorization_version,$2) AS policy_active,
           d.status AS request_status, t.last_error, ct.head_sha
         FROM managed_ticket_task t JOIN managed_check_target ct ON ct.task_id=t.id
         JOIN managed_execution_permit p ON p.id=ct.permit_id
         LEFT JOIN managed_decision_request d ON (d.id,d.revision)=(t.pending_decision_id,t.pending_decision_revision)
         WHERE t.id=$1 ORDER BY ct.created_at DESC LIMIT 1`,
              [taskId, now],
            )
          ).rows[0],
      )
      if (!row) throw new Error('缺少当前任务、检查与许可绑定')
      return row
    }
    const prepare = async (poll = true) => {
      const env = await setupWorkflowRepo({ completionTarget: 'pr_ready' })
      const taskId = await advanceUntil(
        env.workflowId,
        makeWorkflowWorker(env.controller),
        (s) => s === 'WAITING_GATEWAY',
        10,
      )
      expect(await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')).toMatchObject({
        ok: true,
        value: { status: 'SUCCEEDED' },
      })
      if (poll) {
        expect(await runCheckPass(env.controller, observeAt)).toMatchObject({ status: 'CHECKING' })
      }
      const before = await inspect(taskId, observeAt)
      expect(before).toMatchObject({
        task_status: poll ? 'CHECKING' : 'PR_OPENED',
        check_status: poll ? 'CHECKING' : 'PENDING',
        permit_status: 'CONSUMED',
        policy_active: true,
        reobserve_deadline_at: null,
        request_status: null,
      })
      expect(Number(before.generation)).toBe(Number(before.permit_generation))
      // 活跃 pending 检查会自动续等至 maxActiveCheckWaitMs（默认 90 分钟），故超过 90m 上限才判定 CHECK_TIMEOUT
      const due = new Date(before.deadline_at.valueOf() + 65 * 60_000 + 1000).toISOString()
      return { env, taskId, before, due }
    }

    const gateway = await prepare()
    expect(await runCheckPass(gateway.env.controller, gateway.due)).toMatchObject({
      status: 'FAILED',
    })
    const gatewayTimeout = await inspect(gateway.taskId, gateway.due)
    expect(gatewayTimeout).toMatchObject({
      task_status: 'PR_CHECKS_FAILED',
      check_status: 'FAILED',
      failure_kind: 'CHECK_TIMEOUT',
      policy_active: true,
    })
    expect(Number(gatewayTimeout.generation)).toBe(Number(gatewayTimeout.permit_generation))
    expect(
      await recoverFailedPrChecks({
        taskId: gateway.taskId,
        now: () => gateway.due,
        pullRequestStates: gateway.env.controller,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'CHECKING' },
    })
    expect(await inspect(gateway.taskId, gateway.due)).toMatchObject({
      task_status: 'CHECKING',
      reobserve_deadline_at: expect.any(Date),
      request_status: null,
    })
    gateway.env.controller.greenShas.add(gateway.before.head_sha)
    expect(await runCheckPass(gateway.env.controller, gateway.due)).toMatchObject({
      status: 'READY',
    })

    // 监督器超时 CHECKING 导致 control_generation=1 > permit_generation=0：现行授权有效时重签当前许可并重观测
    const supervisor = await prepare()
    expect(supervisor.due).toBe(gateway.due)
    expect(
      await tickTianwenSupervisor(
        { now: () => supervisor.due, pullRequestStates: supervisor.env.controller },
        { taskId: supervisor.taskId },
      ),
    ).toMatchObject({
      ok: true,
      value: { action: 'timeout_stale_check_target', status: 'PR_CHECKS_FAILED' },
    })
    const fenced = await inspect(supervisor.taskId, supervisor.due)
    expect(fenced).toMatchObject({
      task_status: 'PR_CHECKS_FAILED',
      check_status: 'FAILED',
      failure_kind: 'CHECK_TIMEOUT',
      policy_active: true,
      permit_status: 'CONSUMED',
      head_sha: supervisor.before.head_sha,
    })
    expect(Number(fenced.generation)).toBe(Number(fenced.permit_generation) + 1)
    expect(
      await recoverFailedPrChecks({
        taskId: supervisor.taskId,
        now: () => supervisor.due,
        pullRequestStates: supervisor.env.controller,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'CHECKING' },
    })
    const reboundSupervisor = await inspect(supervisor.taskId, supervisor.due)
    expect(reboundSupervisor).toMatchObject({
      task_status: 'CHECKING',
      check_status: 'CHECKING',
      policy_active: true,
      permit_status: 'CONSUMED',
      reobserve_deadline_at: expect.any(Date),
      request_status: null,
    })
    expect(Number(reboundSupervisor.generation)).toBe(Number(reboundSupervisor.permit_generation))
    supervisor.env.controller.greenShas.add(supervisor.before.head_sha)
    expect(await runCheckPass(supervisor.env.controller, supervisor.due)).toMatchObject({
      status: 'READY',
    })

    // 数据库触发器 0054 负向对照：拒绝把 check_target 重绑到同代旧许可或错头许可
    await expect(
      asOwner((c) =>
        c.query(`UPDATE managed_check_target SET permit_id=$2, updated_at=$3 WHERE task_id=$1`, [
          supervisor.taskId,
          randomUUID(),
          supervisor.due,
        ]),
      ),
    ).rejects.toThrow()

    // 只有委托撤销：继续升级人工 WAITING_HUMAN，绝不调用 checks 或 merge
    const revoked = await prepare()
    expect(await runCheckPass(revoked.env.controller, revoked.due)).toMatchObject({
      status: 'FAILED',
    })
    expect(
      await revokeDelegationPolicy(
        revoked.before.authorization_id,
        'fixture-owner',
        '撤回合成样本委托',
        revoked.due,
      ),
    ).toMatchObject({ ok: true })
    const beforeRevokedRecovery = await inspect(revoked.taskId, revoked.due)
    expect(beforeRevokedRecovery.policy_active).toBe(false)
    expect(
      await recoverFailedPrChecks({
        taskId: revoked.taskId,
        now: () => revoked.due,
        pullRequestStates: revoked.env.controller,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN' },
    })
    expect(await inspect(revoked.taskId, revoked.due)).toMatchObject({
      policy_active: false,
      reobserve_deadline_at: null,
      request_status: 'WAITING_HUMAN',
      last_error: expect.stringContaining('AUTHORIZATION_UNAVAILABLE'),
    })
    expect(revoked.env.controller.mergeCalls).toHaveLength(0)

    // PR_OPENED 超时暂停也进入统一检查恢复入口：有效授权恢复为 PR_OPENED 后可全绿通过，撤权升级人工
    const unopenedChecks = await prepare(false)
    expect(unopenedChecks.due).toBe(gateway.due)
    expect(
      await tickTianwenSupervisor(
        { now: () => unopenedChecks.due, pullRequestStates: unopenedChecks.env.controller },
        { taskId: unopenedChecks.taskId },
      ),
    ).toMatchObject({
      ok: true,
      value: { action: 'timeout_stale_check_target', status: 'PAUSED' },
    })
    expect(await inspect(unopenedChecks.taskId, unopenedChecks.due)).toMatchObject({
      task_status: 'PAUSED',
      check_status: 'FAILED',
      failure_kind: 'CHECK_TIMEOUT',
      policy_active: true,
    })
    expect(
      await tickTianwenSupervisor(
        { now: () => unopenedChecks.due, pullRequestStates: unopenedChecks.env.controller },
        { taskId: unopenedChecks.taskId },
      ),
    ).toMatchObject({
      ok: true,
      value: { action: 'auto_reobserve_checks', status: 'PR_OPENED' },
    })
    const resumedUnopened = await inspect(unopenedChecks.taskId, unopenedChecks.due)
    expect(resumedUnopened).toMatchObject({
      task_status: 'PR_OPENED',
      check_status: 'PENDING',
      reobserve_deadline_at: expect.any(Date),
    })
    expect(Number(resumedUnopened.generation)).toBe(Number(resumedUnopened.permit_generation))
    // 若一次性重观测窗口已用完并再次陷入 PAUSED(CHECK_TIMEOUT:)，不得静默 return ok(null) 卡死
    const exhaustedPaused = await prepare(false)
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [
        exhaustedPaused.env.repoId,
      ]),
    )
    expect(
      await tickTianwenSupervisor(
        { now: () => exhaustedPaused.due, pullRequestStates: exhaustedPaused.env.controller },
        { taskId: exhaustedPaused.taskId },
      ),
    ).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
    expect(
      await tickTianwenSupervisor(
        { now: () => exhaustedPaused.due, pullRequestStates: exhaustedPaused.env.controller },
        { taskId: exhaustedPaused.taskId },
      ),
    ).toMatchObject({ ok: true, value: { action: 'auto_reobserve_checks', status: 'PR_OPENED' } })
    const consumedReobserve = await inspect(exhaustedPaused.taskId, exhaustedPaused.due)
    expect(consumedReobserve.reobserve_deadline_at).not.toBeNull()
    await asOwner((c) =>
      c.query(
        "UPDATE managed_check_target SET status='FAILED', failure_kind='CHECK_TIMEOUT', last_error='timeout after reobserve', lease_token=NULL, lease_until=NULL WHERE task_id=$1",
        [exhaustedPaused.taskId],
      ),
    )
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET status='PAUSED', last_error='CHECK_TIMEOUT: timeout after reobserve' WHERE id=$1",
        [exhaustedPaused.taskId],
      ),
    )
    const secondExhausted = await recoverFailedPrChecks({
      taskId: exhaustedPaused.taskId,
      now: () => exhaustedPaused.due,
      pullRequestStates: exhaustedPaused.env.controller,
    })
    expect(secondExhausted).toMatchObject({
      ok: true,
      value: { taskId: exhaustedPaused.taskId, status: 'PAUSED' },
    })
    expect((await inspect(exhaustedPaused.taskId, exhaustedPaused.due)).last_error).toContain(
      'CHECK_REOBSERVE_EXHAUSTED:',
    )
    unopenedChecks.env.controller.greenShas.add(unopenedChecks.before.head_sha)
    expect(await runCheckPass(unopenedChecks.env.controller, unopenedChecks.due)).toMatchObject({
      status: 'READY',
    })

    // 同一可信 SHA 的重观测机会自然耗尽，真实授权与代次仍可用；区分技术策略和硬拒绝。
    const exhausted = await prepare()
    expect(await runCheckPass(exhausted.env.controller, exhausted.due)).toMatchObject({
      status: 'FAILED',
    })
    expect(
      await recoverFailedPrChecks({
        taskId: exhausted.taskId,
        now: () => exhausted.due,
        pullRequestStates: exhausted.env.controller,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'CHECKING' },
    })
    const reobserveAt = (await inspect(exhausted.taskId, exhausted.due)).reobserve_deadline_at
    if (reobserveAt === null) throw new Error('必须先取得实际重观测截止')
    const expiredAgain = new Date(reobserveAt.valueOf() + 1000).toISOString()
    expect(await runCheckPass(exhausted.env.controller, expiredAgain)).toMatchObject({
      status: 'FAILED',
    })
    expect(
      await recoverFailedPrChecks({
        taskId: exhausted.taskId,
        now: () => expiredAgain,
        pullRequestStates: exhausted.env.controller,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN' },
    })
    const allowanceUsed = await inspect(exhausted.taskId, expiredAgain)
    expect(Number(allowanceUsed.generation)).toBe(Number(allowanceUsed.permit_generation))
    expect(allowanceUsed).toMatchObject({
      policy_active: true,
      reobserve_deadline_at: reobserveAt,
      request_status: 'WAITING_HUMAN',
      last_error: expect.stringContaining('CHECK_REOBSERVE_EXHAUSTED'),
    })
    expect(exhausted.env.controller.mergeCalls).toHaveLength(0)
  })

  it('review 后至 merge_pr 前多次远端分支头漂移（连续 update-branch + 可信外部同范围提交）全部自动重验并归档 DONE', async () => {
    const env = await setupWorkflowRepo({ completionTarget: 'merged' })
    const worker = makeWorkflowWorker(env.controller)

    // 先推进节点物化并通过 execute → verify → review → land → WAITING_GATEWAY（H1）
    const taskId = await advanceUntil(
      env.workflowId,
      worker,
      (status) => status === 'WAITING_GATEWAY',
      10,
    )
    const afterLand = await getManagedTicket(taskId)
    if (!afterLand.ok) throw new Error(afterLand.error.detail)
    const h1 = (afterLand.value.handoff as Record<string, unknown>).head_sha as string
    expect(h1).toMatch(/^[a-f0-9]{40}$/)

    // 首次 push_and_pr 开 PR #42
    const gwPush = await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
    expect(gwPush.ok && gwPush.value?.status).toBe('SUCCEEDED')

    // 场景 A：CHECKING 阶段远端发生第 1 次 GitHub update-branch（H1 -> H2，main 改了 scope_paths 外的 docs/upstream.md）
    const { newHeadSha: h2 } = await simulateRemoteUpdateBranch({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      outOfScopeFile: 'docs/upstream-1.md',
      content: 'upstream 1\n',
    })

    // Check gateway 第 1 轮返回 CHECKING（REST 延迟缓冲），第 2 轮结算 PR_HEAD_DRIFT
    const poll1 = await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
    expect(poll1?.status).toBe('CHECKING')
    const poll2 = await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
    expect(poll2?.status).toBe('FAILED')

    const failedTask = await getManagedTicket(taskId)
    expect(failedTask.ok && failedTask.value.status).toBe('PR_CHECKS_FAILED')

    // tickWorkflow / recoverFailedPrChecks 自动采纳 H2，从 verify 重验并重推同一 PR #42（不消耗 rework_count / ciReworkCount）
    const rec = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: env.controller,
      now: () => '2026-11-11T00:07:00.000Z',
    })
    expect(rec.ok && rec.value?.status).toBe('READY')

    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush2 = await runGatewayStep(env.controller, '2026-11-11T00:08:00.000Z')
    expect(gwPush2.ok && gwPush2.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h2)
    const checkGreen2 = await runCheckPass(env.controller, '2026-11-11T00:09:00.000Z')
    expect(checkGreen2?.status).toBe('READY')

    // 场景 B：MERGING 阶段（merge_pr 已入队，尚未发起合并）远端连续发生第 2 次 GitHub update-branch（H2 -> H3）
    const { newHeadSha: h3 } = await simulateRemoteUpdateBranch({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      outOfScopeFile: 'docs/upstream-2.md',
      content: 'upstream 2\n',
    })

    // action-gateway 执行 merge_pr 前发现 live PR headSha 已变（H3 !== H2），撤旧 permit、采纳 H3 并退回 verify 重验
    const gwMergeDriftB = await runGatewayStep(env.controller, '2026-11-11T00:10:00.000Z')
    expect(gwMergeDriftB.ok && gwMergeDriftB.value?.status).toBe('FAILED')
    expect(env.controller.mergeCalls).toHaveLength(0)

    const tAfterB = await getManagedTicket(taskId)
    expect(tAfterB.ok && tAfterB.value.status).toBe('READY')
    expect(tAfterB.ok && tAfterB.value.current_stage).toBe('verify')

    // 清除第 2 轮的 15s backoff 以便立即可认领
    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
        taskId,
      ]),
    )
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush3 = await runGatewayStep(env.controller, '2026-11-11T00:11:00.000Z')
    expect(gwPush3.ok && gwPush3.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h3)
    const checkGreen3 = await runCheckPass(env.controller, '2026-11-11T00:12:00.000Z')
    expect(checkGreen3?.status).toBe('READY')

    // 场景 C：MERGING 阶段已签发并准备 mergePullRequest 前，可信协作者推送同范围热修复 H4（src/hotfix.ts）
    const h4 = await simulateTrustedExternalCommit({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      filePath: 'src/hotfix.ts',
      content: 'export const hotfix = true\n',
    })
    env.controller.provenance.set(h4, {
      sha: h4,
      authorLogin: 'collab-1',
      committerLogin: 'collab-1',
      authorName: 'Trusted Reviewer',
      authorEmail: 'trusted@example.test',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [h3],
    })

    // action-gateway 执行 merge_pr 时发现远端变为 H4 -> 自动结算并撤旧 permit，采纳 H4 并重跑 verify -> review -> land -> push_and_pr -> merge_pr
    const gwMergeDrift = await runGatewayStep(env.controller, '2026-11-11T00:14:00.000Z')
    expect(gwMergeDrift.ok && gwMergeDrift.value?.status).toBe('FAILED')
    expect(env.controller.mergeCalls).toHaveLength(0)

    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
        taskId,
      ]),
    )
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush4 = await runGatewayStep(env.controller, '2026-11-11T00:15:00.000Z')
    expect(gwPush4.ok && gwPush4.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h4)
    const checkGreen4 = await runCheckPass(env.controller, '2026-11-11T00:16:00.000Z')
    expect(checkGreen4?.status).toBe('READY')
    const afterGreen4 = await getManagedTicket(taskId)
    expect(afterGreen4.ok && afterGreen4.value.status).toBe('MERGING')

    const merged4 = await runGatewayStep(env.controller, '2026-11-11T00:18:00.000Z')
    expect(merged4.ok && merged4.value?.status).toBe('SUCCEEDED')
    expect(env.controller.mergeCalls).toHaveLength(1)
    expect(env.controller.mergeCalls[0]?.expectedHeadSha).toBe(h4)

    // Workflow 归档完成到 DONE（同时验证了 H1 -> H2 -> H3 多轮 update-branch 与 H4 外部提交后 execute 证据链完备！）
    const doneTick = await tickManagedWorkflow(worker, env.workflowId)
    if (!doneTick.ok) throw new Error(doneTick.error.detail)
    if (doneTick.value?.status !== 'DONE') {
      const wfDiag = await asRole('keel_control', (c) =>
        c.query(
          `SELECT w.status AS wf_status, w.last_error AS wf_err, n.status AS node_status, n.last_error AS node_err
           FROM managed_workflow w
           JOIN managed_workflow_node n ON n.workflow_id=w.id
           WHERE w.id=$1`,
          [env.workflowId],
        ),
      )
      throw new Error(`archive did not reach DONE: ${JSON.stringify(wfDiag.rows[0])}`)
    }
    expect(doneTick.value?.status).toBe('DONE')

    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('DONE')
    expect(finalTask.ok && finalTask.value.rework_count).toBe(0)

    const ciReworkEvents = await asRole('keel_control', (c) =>
      c.query(
        `SELECT count(*)::int AS cnt FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedCiReworkRequested'`,
        [taskId],
      ),
    )
    expect(ciReworkEvents.rows[0]?.cnt).toBe(0)
  })

  it.each([false, true])('本地可信提交触发重验并交付，含新基线=%s', async (withBaseMerge) => {
    const env = await setupWorkflowRepo({ completionTarget: 'merged' })
    const worker = makeWorkflowWorker(env.controller)

    const taskId = await advanceUntil(env.workflowId, worker, (status) => status === 'READY', 5)
    // 让 execute 与 verify 完成，停在 READY / review
    isolateStageRecovery()
    const reviewTask = await advanceUntil(env.workflowId, worker, (status) => status === 'READY', 4)
    expect(reviewTask).toBe(taskId)
    const beforeTask = await getManagedTicket(taskId)
    if (!beforeTask.ok) throw new Error(beforeTask.error.detail)
    // 快进到本地下一个 stage 是 review
    while ((await getManagedTicket(taskId)).ok) {
      const snap = await getManagedTicket(taskId)
      if (!snap.ok || snap.value.current_stage === 'review') break
      await tickManagedWorkflow(worker, env.workflowId)
    }
    const atReview = await getManagedTicket(taskId)
    if (!atReview.ok) throw new Error(atReview.error.detail)
    const prevHead = await git(atReview.value.worktree_path, 'rev-parse', 'HEAD')
    if (withBaseMerge) {
      const tree = atReview.value.worktree_path
      await git(tree, 'update-ref', 'refs/keel/sync-base', atReview.value.baseline_commit)
      await commitFile(env.seed, 'upstream/other-ticket.txt', 'merged independently\n')
      await git(env.seed, 'push', 'origin', 'main')
      await git(tree, 'fetch', env.remoteUrl, 'refs/heads/main')
      await git(
        tree,
        '-c',
        'user.name=Keel Test',
        '-c',
        'user.email=test@example.test',
        'merge',
        '--no-ff',
        '--no-edit',
        'FETCH_HEAD',
      )
    }
    // 外部在本地工作树追加同作者同范围提交
    const localNew = await commitFile(
      atReview.value.worktree_path,
      'src/local-fix.ts',
      'export const localFix = 1\n',
      { name: 'Keel Managed Executor', email: 'keel-managed@invalid' },
    )
    expect(localNew).not.toBe(prevHead)

    // tick 到 review 时应触发 reconcileLocalStageHeadDrift，退回 READY / verify 重验
    const r = await tickManagedWorkflow(worker, env.workflowId)
    expect(r.ok).toBe(true)
    const afterDrift = await getManagedTicket(taskId)
    expect(afterDrift.ok && afterDrift.value.status).toBe('READY')
    expect(afterDrift.ok && afterDrift.value.current_stage).toBe('verify')

    // 跑完剩余阶段 -> push_and_pr
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush = await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
    expect(gwPush.ok && gwPush.value?.status).toBe('SUCCEEDED')
    env.controller.greenShas.add(localNew)
    const checkGreen = await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
    expect(checkGreen?.status).toBe('READY')
  })

  it('#592 合法 PR 换头禁止旧归档，冷却到期后只读重观测稳定头并重验', async () => {
    async function prepare(protectedPath?: string) {
      const env = await setupWorkflowRepo({
        completionTarget: 'pr_ready',
        ...(protectedPath === undefined ? {} : { protectedPaths: [protectedPath] }),
      })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      const pushed = await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      expect(pushed.ok && pushed.value?.status).toBe('SUCCEEDED')
      const initial = await getManagedTicket(taskId)
      if (!initial.ok) throw new Error(initial.error.detail)
      const a = await git(initial.value.worktree_path, 'rev-parse', 'HEAD')
      env.controller.greenShas.add(a)
      expect((await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z'))?.status).toBe('READY')
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: { status: 'PR_READY' },
      })
      const b = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: protectedPath ?? 'src/from-trusted-reviewer.ts',
        content: 'export const verifiedScope = true\n',
      })
      env.controller.provenance.set(b, {
        sha: b,
        authorLogin: 'fixture-collaborator',
        committerLogin: 'fixture-collaborator',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [a],
      })
      return { env, worker, taskId, a, b }
    }
    const left = await prepare()
    const bareRefsBeforeArchive = await git(left.env.seed, 'ls-remote', 'origin')
    const archived = await tickManagedWorkflow(left.worker, left.env.workflowId)
    expect(archived.ok).toBe(true)
    expect(archived.ok && archived.value?.status).not.toBe('DONE')
    const failures = await asOwner((c) =>
      c.query<{ reason: string }>(
        `SELECT payload->>'reason' AS reason FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowArchiveFailed'`,
        [left.env.workflowId],
      ),
    )
    expect(failures.rows).toEqual([])
    const rebound = await getManagedTicket(left.taskId)
    expect(rebound).toMatchObject({
      ok: true,
      value: { status: 'READY', current_stage: 'verify', handoff: { head_sha: left.b } },
    })
    if (!rebound.ok) throw new Error(rebound.error.detail)
    expect(rebound.value.handoff).not.toHaveProperty('check_gate')
    expect(left.env.controller.mergeCalls).toHaveLength(0)
    expect(await git(left.env.seed, 'ls-remote', 'origin')).toBe(bareRefsBeforeArchive)
    // #594 续跑实证：合法换头 b 阻断旧归档并重绑 verify 后，必须能在新头 b 上重跑 verify/checks 并最终归档 DONE。
    await advanceUntil(left.env.workflowId, left.worker, (s) => s === 'WAITING_GATEWAY', 10)
    const gwPushB = await runGatewayStep(left.env.controller, '2026-11-11T00:06:10.000Z')
    expect(gwPushB.ok && gwPushB.value?.status).toBe('SUCCEEDED')
    left.env.controller.greenShas.add(left.b)
    expect((await runCheckPass(left.env.controller, '2026-11-11T00:06:30.000Z'))?.status).toBe(
      'READY',
    )
    expect(await tickManagedWorkflow(left.worker, left.env.workflowId)).toMatchObject({
      ok: true,
      value: { status: 'DONE' },
    })
    expect(await getManagedTicket(left.taskId)).toMatchObject({
      ok: true,
      value: { status: 'PR_READY', handoff: { head_sha: left.b } },
    })

    for (const change of ['pr_identity', 'git_head'] as const) {
      const mismatched = await prepare()
      const readCurrent = mismatched.env.controller.getPullRequest.bind(mismatched.env.controller)
      const wrongPull = vi
        .spyOn(mismatched.env.controller, 'getPullRequest')
        .mockImplementation(async (input) => {
          const observed = await readCurrent(input)
          if (!observed.ok) return observed
          return ok({
            ...observed.value,
            ...(change === 'pr_identity'
              ? { number: observed.value.number + 1 }
              : { headSha: 'f'.repeat(40) }),
          })
        })
      try {
        const before = await git(mismatched.env.seed, 'ls-remote', 'origin')
        const rejected = await tickManagedWorkflow(mismatched.worker, mismatched.env.workflowId)
        expect(rejected).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
        const ticket = await getManagedTicket(mismatched.taskId)
        expect(ticket).toMatchObject({
          ok: true,
          value: { status: 'PR_READY', handoff: { head_sha: mismatched.a } },
        })
        if (!ticket.ok) throw new Error(ticket.error.detail)
        expect(await git(ticket.value.worktree_path, 'rev-parse', 'HEAD')).toBe(mismatched.a)
        expect(await git(mismatched.env.seed, 'ls-remote', 'origin')).toBe(before)
        expect(mismatched.env.controller.mergeCalls).toHaveLength(0)
      } finally {
        wrongPull.mockRestore()
      }
    }

    for (const change of ['lease', 'check_target'] as const) {
      const stale = await prepare()
      const inspect = stale.env.controller.inspectCommit.bind(stale.env.controller)
      let changed = false
      const duringInspection = vi
        .spyOn(stale.env.controller, 'inspectCommit')
        .mockImplementation(async (input) => {
          const inspected = await inspect(input)
          if (input.sha === stale.b && !changed) {
            await asOwner((c) =>
              change === 'lease'
                ? c.query(
                    `UPDATE managed_workflow SET lease_token=$2, lease_until=clock_timestamp()+interval '2 minutes'
                     WHERE id=$1 AND status='RUNNING'`,
                    [stale.env.workflowId, randomUUID()],
                  )
                : c.query(
                    `UPDATE managed_ticket_task
                     SET handoff=jsonb_set(handoff,'{check_gate,target_id}',to_jsonb($2::text),false)
                     WHERE id=$1 AND status='PR_READY'`,
                    [stale.taskId, randomUUID()],
                  ),
            )
            changed = true
          }
          return inspected
        })
      try {
        const before = await git(stale.env.seed, 'ls-remote', 'origin')
        const rejected = await tickManagedWorkflow(stale.worker, stale.env.workflowId)
        expect(changed).toBe(true)
        expect(rejected.ok && rejected.value?.status).not.toBe('DONE')
        const ticket = await getManagedTicket(stale.taskId)
        expect(ticket).toMatchObject({
          ok: true,
          value: { status: 'PR_READY', handoff: { head_sha: stale.a } },
        })
        if (!ticket.ok) throw new Error(ticket.error.detail)
        expect(await git(ticket.value.worktree_path, 'rev-parse', 'HEAD')).toBe(stale.a)
        const adopted = await asOwner((c) =>
          c.query(
            `SELECT seq FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHeadDriftAdopted'`,
            [stale.taskId],
          ),
        )
        expect(adopted.rowCount).toBe(0)
        expect(await git(stale.env.seed, 'ls-remote', 'origin')).toBe(before)
        expect(stale.env.controller.mergeCalls).toHaveLength(0)
      } finally {
        duringInspection.mockRestore()
      }
    }

    const protectedFile = await prepare('src/protected-archive-case.ts')
    const refsBeforeRejection = await git(protectedFile.env.seed, 'ls-remote', 'origin')
    const protectedResult = await tickManagedWorkflow(
      protectedFile.worker,
      protectedFile.env.workflowId,
    )
    expect(protectedResult.ok && protectedResult.value?.status).not.toBe('DONE')
    const untouched = await getManagedTicket(protectedFile.taskId)
    expect(untouched).toMatchObject({
      ok: true,
      value: { status: 'PR_READY', handoff: { head_sha: protectedFile.a } },
    })
    if (!untouched.ok) throw new Error(untouched.error.detail)
    expect(await git(untouched.value.worktree_path, 'rev-parse', 'HEAD')).toBe(protectedFile.a)
    expect(protectedFile.env.controller.mergeCalls).toHaveLength(0)
    expect(await git(protectedFile.env.seed, 'ls-remote', 'origin')).toBe(refsBeforeRejection)
    const decisionRequests = await asOwner((c) =>
      c.query('SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1', [
        protectedFile.taskId,
      ]),
    )
    expect(decisionRequests.rowCount).toBe(0)

    const right = await prepare()
    const outcome = await reconcileTicketHeadDrift({
      taskId: right.taskId,
      remoteUrl: right.env.remoteUrl,
      baseBranch: 'main',
      headBranch: right.env.controller.headBranch,
      prNumber: right.env.controller.prNumber,
      trigger: 'archive_pr_ready',
      pullRequestStates: right.env.controller,
      now: '2026-11-11T00:07:00.000Z',
    })
    expect(outcome).toMatchObject({ ok: true, value: { outcome: 'adopted_reverify' } })
    expect(await getManagedTicket(right.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', current_stage: 'verify' },
    })
    expect(right.env.controller.mergeCalls).toHaveLength(0)
    // 不调低任何阈值，用合法同树后继触发默认高自治的无进展冷却。
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [right.env.repoId]),
    )
    await advanceUntil(right.env.workflowId, right.worker, (s) => s === 'WAITING_GATEWAY', 10)
    expect((await runGatewayStep(right.env.controller, '2026-11-11T00:08:00.000Z')).ok).toBe(true)
    const observer = join(right.env.base, 'external-same-tree-observer')
    await run('git', ['clone', right.env.remote, observer])
    const branch = right.env.controller.headBranch
    await git(observer, 'checkout', '-b', branch, `origin/${branch}`)
    await git(
      observer,
      '-c',
      'user.name=Trusted Reviewer',
      '-c',
      'user.email=trusted@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'synthetic no-progress descendant',
    )
    const sameTreeHead = await git(observer, 'rev-parse', 'HEAD')
    expect(await git(observer, 'rev-parse', `${right.b}^{tree}`)).toBe(
      await git(observer, 'rev-parse', `${sameTreeHead}^{tree}`),
    )
    await git(observer, 'push', 'origin', branch)
    right.env.controller.provenance.set(sameTreeHead, {
      sha: sameTreeHead,
      authorLogin: 'fixture-collaborator',
      committerLogin: 'fixture-collaborator',
      authorName: 'Trusted Reviewer',
      authorEmail: 'trusted@example.test',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [right.b],
    })
    const paused = await reconcileTicketHeadDrift({
      taskId: right.taskId,
      remoteUrl: right.env.remoteUrl,
      baseBranch: 'main',
      headBranch: branch,
      prNumber: right.env.controller.prNumber,
      trigger: 'archive_pr_ready',
      pullRequestStates: right.env.controller,
      now: '2026-11-11T00:09:00.000Z',
    })
    expect(paused).toMatchObject({
      ok: true,
      value: { outcome: 'paused_cooldown', reason: 'HEAD_DRIFT_LIMIT' },
    })
    const afterTruePause = await getManagedTicket(right.taskId)
    if (!afterTruePause.ok) throw new Error(afterTruePause.error.detail)
    const cooldown = readNonBusinessExitState(afterTruePause.value.handoff)
    expect(cooldown).toMatchObject({
      code: 'HEAD_DRIFT_LIMIT',
      retry_condition: 'remote_branch_stabilized_after_cooldown',
      cooldown_attempts: 1,
    })
    const retryAt = cooldown?.next_retry_at
    if (!retryAt) throw new Error('必须写入冷却截止')
    const stableHead = await simulateTrustedExternalCommit({
      baseDir: right.env.base,
      bareRemote: right.env.remote,
      headBranch: branch,
      filePath: 'src/final-stabilized-component.ts',
      content: 'export const fixtureStable = true\n',
    })
    right.env.controller.provenance.set(stableHead, {
      sha: stableHead,
      authorLogin: 'fixture-collaborator',
      committerLogin: 'fixture-collaborator',
      authorName: 'Trusted Reviewer',
      authorEmail: 'trusted@example.test',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [sameTreeHead],
    })
    expect(await right.env.controller.remoteHeadSha()).toBe(stableHead)
    const due = new Date(Date.parse(retryAt) + 1000).toISOString()
    const bareRefs = await git(right.env.seed, 'ls-remote', 'origin')
    const originalLocalHead = await git(afterTruePause.value.worktree_path, 'rev-parse', 'HEAD')
    const oldTarget = (await listCheckEvidence({ taskId: right.taskId })).find(
      ({ target }) => target.head_branch === branch && target.head_sha === right.b,
    )?.target
    if (oldTarget === undefined) throw new Error('必须保留原 PR 绑定作为不可复用的对照')
    expect(
      await asRole('keel_control', (c) =>
        checkAuthorizationAvailable(c, oldTarget, afterTruePause.value.control_generation, due),
      ),
    ).toBe(false)
    const readOnDueTime = vi.spyOn(right.env.controller, 'getPullRequest')
    try {
      // 负向对照 1（仅在事务回滚内运行，不改动磁盘工作树）：若到期时 PR 读取暂态失败，则延长冷却保持 PAUSED。
      await rollbackControlProbe(async () => {
        readOnDueTime.mockResolvedValueOnce(
          err(makeError('HARNESS_UNAVAILABLE', 'transient cooldown read failure')),
        )
        const next = await tickTianwenSupervisor(
          { pullRequestStates: right.env.controller, now: () => due },
          { taskId: right.taskId },
        )
        expect(next).toMatchObject({
          ok: true,
          value: { action: 'non_business_exit_failed', status: 'FAILED' },
        })
        expect(readOnDueTime).toHaveBeenCalledOnce()
      })
      readOnDueTime.mockClear()

      // 负向对照 2：若到期前委托策略已撤销，监督器先读真实 PR，但在授权复核阶段 fail-closed 升级 WAITING_HUMAN，绝不改写本地工作树 HEAD。
      await rollbackControlProbe(async () => {
        const [activePol] = await listDelegationPolicies(right.env.repoId)
        if (activePol === undefined) throw new Error('missing active policy')
        const rev = await revokeDelegationPolicy(activePol.id, 'owner-test', 'revoked', due)
        if (!rev.ok) throw rev.error
        const next = await tickTianwenSupervisor(
          { pullRequestStates: right.env.controller, now: () => due },
          { taskId: right.taskId },
        )
        expect(next).toMatchObject({
          ok: true,
          value: { action: 'head_drift_cooldown_escalated', status: 'WAITING_HUMAN' },
        })
        expect(await git(afterTruePause.value.worktree_path, 'rev-parse', 'HEAD')).toBe(
          originalLocalHead,
        )
        expect(await git(right.env.seed, 'ls-remote', 'origin')).toBe(bareRefs)
      })
      readOnDueTime.mockClear()
      expect(await getManagedTicket(right.taskId)).toEqual(afterTruePause)

      // 正向路径：冷却到期后 tickTianwenSupervisor 自动重读 PR，发现已稳定至 stableHead，安全采纳并重验。
      const restored = await tickTianwenSupervisor(
        { pullRequestStates: right.env.controller, now: () => due },
        { taskId: right.taskId },
      )
      expect(restored).toMatchObject({
        ok: true,
        value: { action: 'head_drift_cooldown_adopted_reverify', status: 'READY' },
      })
      expect(readOnDueTime).toHaveBeenCalledOnce()
      const current = await getManagedTicket(right.taskId)
      if (!current.ok) throw current.error
      expect(current.value).toMatchObject({ status: 'READY', current_stage: 'verify' })
      expect(current.value.handoff).not.toHaveProperty('check_gate')
      expect(readNonBusinessExitState(current.value.handoff)).toBeNull()
      expect(await git(current.value.worktree_path, 'rev-parse', 'HEAD')).toBe(stableHead)
      expect(
        (await listCheckEvidence({ taskId: right.taskId })).some(
          ({ target }) => target.head_sha === stableHead && target.status === 'READY',
        ),
      ).toBe(false)
      const verifiedInputs: string[] = []
      const ticked = await tickManagedTicket(
        {
          ...right.worker,
          async run(input) {
            expect(input.stage).toBe('verify')
            verifiedInputs.push(input.input_commit)
            return right.worker.run(input)
          },
        },
        right.taskId,
        { respectInfraBackoff: true },
      )
      expect(ticked.ok).toBe(true)
      expect(verifiedInputs).toEqual([stableHead])
      expect(await listManagedTicketStages(right.taskId)).toContainEqual(
        expect.objectContaining({ stage: 'verify', status: 'SUCCEEDED', input_commit: stableHead }),
      )

      expect(await git(right.env.seed, 'ls-remote', 'origin')).toBe(bareRefs)
      expect(right.env.controller.mergeCalls).toHaveLength(0)
      console.info(
        JSON.stringify({
          fixture: 'head-drift-due-current-bound-read-v1',
          fixed_due_clock: due,
          package_digest: current.value.package_digest,
          input_generation: afterTruePause.value.control_generation,
          input_head: originalLocalHead,
          bound_pr: oldTarget.pr_number,
          current_head_observed_and_verified: stableHead,
          baseline_pr_reads: 0,
          baseline_terminal: 'FAILED',
          isolated_pr_reads: 1,
          old_delivery_permit_reused: false,
          remote_refs_changed: false,
          merge_calls: 0,
        }),
      )
    } finally {
      readOnDueTime.mockRestore()
    }
  })

  it('不可信作者、越界路径、evil merge 与非快进强推均 fail-closed 保留本地 HEAD 并升 WAITING_HUMAN', async () => {
    // 1. 不可信作者
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const badSha = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/intruder.ts',
        content: 'export const x = 1\n',
        author: { name: 'Random', email: 'random@external.invalid' },
      })
      env.controller.provenance.set(badSha, {
        sha: badSha,
        authorLogin: 'stranger',
        committerLogin: 'stranger',
        authorName: 'Random',
        authorEmail: 'random@external.invalid',
        authorAssociation: 'NONE',
        permission: 'read',
        parentShas: [localHead],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }

    // 2. 越界路径 + evil merge + 非快进强推
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const outScopeSha = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'secrets/leak.txt',
        content: 'bad\n',
      })
      env.controller.provenance.set(outScopeSha, {
        sha: outScopeSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead],
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }

    // 3. Evil merge（合并 main 时额外偷偷改动 .github/workflows/ci.yml）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'evil-merge-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'docs/up.md', 'upstream\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await git(
        workMain,
        '-c',
        'user.name=Keel Test',
        '-c',
        'user.email=keel@example.test',
        'merge',
        '--no-commit',
        '--no-ff',
        baseSha,
      )
      await mkdir(join(workMain, '.github/workflows'), { recursive: true })
      await writeFile(join(workMain, '.github/workflows/ci.yml'), 'name: pwn\n')
      await git(workMain, 'add', '.github/workflows/ci.yml')
      await git(
        workMain,
        '-c',
        'user.name=Trusted',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'evil merge',
      )
      const evilSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
      expect(evilSha).not.toBe(localHead)
    }

    // 4. 非快进强推（rebase/amend 改写历史）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workForce = await mkdtemp(join(env.base, 'nff-'))
      await run('git', ['clone', '--no-local', env.remote, workForce])
      await git(
        workForce,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await git(workForce, 'reset', '--hard', 'HEAD~1')
      await commitFile(workForce, 'src/app.ts', 'export const rewritten = true\n')
      await git(workForce, 'push', '--force', 'origin', env.controller.headBranch)

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }
  })

  it.each([
    { mode: 'authorized-current', reason: null },
    { mode: 'dirty-local', reason: 'WORKTREE_DIRTY' },
    { mode: 'withdrawn-authority', reason: 'AUTHORIZATION_CHANGED' },
    { mode: 'configured-zero-rounds', reason: 'HEAD_DRIFT_LIMIT' },
    { mode: 'owner-root-attempt-limit', reason: 'OWNER_BUDGET_EXHAUSTED' },
  ])(
    '#592 同一合法新远端 HEAD，脏现场、撤权、所有者根预算与技术轮次分别举证（$mode）',
    async ({ mode, reason }) => {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      if (mode === 'owner-root-attempt-limit') {
        await asOwner((c) =>
          c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [env.repoId]),
        )
        const p = await publishHighAutonomyPolicy({
          projectId: env.repoId,
          owner: 'owner-test',
          now: '2026-11-11T00:00:00.000Z',
          maxAttempts: 10,
        })
        if (!p.ok) throw new Error(p.error.detail)
      }
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(
        env.workflowId,
        worker,
        (status) => status === 'WAITING_GATEWAY',
        10,
      )
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const task = await getManagedTicket(taskId)
      if (!task.ok) throw new Error(task.error.detail)
      const local = await realpath(task.value.worktree_path)
      if (!local.startsWith(`${await realpath(env.base)}/`)) throw new Error('非独立工作树')
      const lastHead = await git(local, 'rev-parse', 'HEAD')
      const { newHeadSha } = await simulateRemoteUpdateBranch({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        outOfScopeFile: 'docs/clean-bound-head.md',
        content: 'benign updated base document\n',
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:20.000Z')
      const pending = await getManagedTicket(taskId)
      expect(pending).toMatchObject({ ok: true, value: { status: 'PR_CHECKS_FAILED' } })

      if (mode === 'dirty-local')
        await writeFile(join(local, 'local-note.txt'), 'preserve user WIP\n')
      if (mode === 'withdrawn-authority') {
        const [policy] = await listDelegationPolicies(env.repoId)
        if (policy === undefined) throw new Error('missing fixture policy')
        const revoked = await revokeDelegationPolicy(
          policy.id,
          'owner-test',
          'fixture withdrawn',
          '2026-11-11T00:06:30.000Z',
        )
        if (!revoked.ok) throw new Error(revoked.error.detail)
      }
      if (mode === 'owner-root-attempt-limit') {
        await asOwner((c) =>
          c.query('UPDATE managed_ticket_task SET attempts=10,max_attempts=16 WHERE id=$1', [
            taskId,
          ]),
        )
      }
      const result = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
        ...(mode === 'configured-zero-rounds' ? { headDriftLimit: 0 } : {}),
      })
      expect(result).toMatchObject({
        ok: true,
        value: {
          status:
            reason === null
              ? 'READY'
              : mode === 'owner-root-attempt-limit'
                ? 'PAUSED'
                : 'WAITING_HUMAN',
        },
      })
      const decisions = await asOwner((c) =>
        c.query<{ action_category: string; expires: string | null }>(
          'SELECT action_category,expires_at::text AS expires FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [taskId],
        ),
      )
      if (reason === null) {
        expect(await git(local, 'rev-parse', 'HEAD')).toBe(newHeadSha)
        expect(decisions.rows).toEqual([])
      } else if (mode === 'owner-root-attempt-limit') {
        expect(await git(local, 'rev-parse', 'HEAD')).toBe(lastHead)
        expect(decisions.rows).toEqual([])
        const pausedBudget = await getManagedTicket(taskId)
        expect(pausedBudget).toMatchObject({
          ok: true,
          value: {
            status: 'PAUSED',
            last_error: expect.stringContaining('OWNER_BUDGET_EXHAUSTED:'),
            pending_decision_id: null,
            handoff: {
              head_drift_rejection: {
                reason: 'OWNER_BUDGET_EXHAUSTED',
                observed_head_sha: newHeadSha,
              },
            },
          },
        })
        if (pausedBudget.ok) {
          expect(readNonBusinessExitState(pausedBudget.value.handoff)).toBeNull()
        }
        // 所有者调高总尝试上限后，确定性自动重跑头漂移采纳并恢复 READY/verify
        const raised = await publishHighAutonomyPolicy({
          projectId: env.repoId,
          owner: 'owner-test',
          now: '2026-11-11T00:08:00.000Z',
          maxAttempts: 20,
        })
        if (!raised.ok) throw new Error(raised.error.detail)
        const woke = await reconcileReplanAndAdaptiveWaits('2026-11-11T00:08:00.000Z', {
          taskId,
          pullRequestStates: env.controller,
        })
        expect(woke).not.toBeNull()
        expect(await getManagedTicket(taskId)).toMatchObject({
          ok: true,
          value: { status: 'READY', current_stage: 'verify' },
        })
        expect(await git(local, 'rev-parse', 'HEAD')).toBe(newHeadSha)
      } else {
        expect(await git(local, 'rev-parse', 'HEAD')).toBe(lastHead)
        expect(await getManagedTicket(taskId)).toMatchObject({
          ok: true,
          value: {
            handoff: { head_drift_rejection: { reason } },
            pending_decision_id: expect.any(String),
          },
        })
        expect(decisions.rows).toEqual([
          {
            action_category:
              reason === 'HEAD_DRIFT_LIMIT'
                ? 'ticket.delivery.head-drift-limit'
                : 'ticket.delivery.head-drift-rejected',
            expires: reason === 'AUTHORIZATION_CHANGED' ? null : expect.any(String),
          },
        ])
        if (mode === 'dirty-local')
          expect(await readFile(join(local, 'local-note.txt'), 'utf8')).toBe('preserve user WIP\n')
      }
    },
  )

  it('策略撤销时停止自动重验并升 WAITING_HUMAN；独立预算在第 4 次超限退出且记录 15s/60s 退避', async () => {
    // 1. 策略撤销（check-gateway 已写入 PR_HEAD_DRIFT 后再撤策略 -> recoverFailedPrChecks 拒绝自动重验并升 WAITING_HUMAN）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      await simulateRemoteUpdateBranch({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        outOfScopeFile: 'docs/up-revoked.md',
        content: 'revoked\n',
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:20.000Z')

      const policies = await listDelegationPolicies(env.repoId)
      const policy = policies[0]
      if (!policy) throw new Error('missing policy')
      await revokeDelegationPolicy(
        policy.id,
        'owner-test',
        'revoke test',
        '2026-11-11T00:06:30.000Z',
      )

      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
    }

    // 2. 独立头漂移预算（上限 3 次 + 退避 0s / 15s / 60s）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      const recordedBackoffs: number[] = []
      for (let round = 1; round <= 3; round += 1) {
        const { newHeadSha } = await simulateRemoteUpdateBranch({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          outOfScopeFile: `docs/up-${round}.md`,
          content: `r${round}\n`,
        })
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:00.000Z`)
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:20.000Z`)
        const rec = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => `2026-11-11T00:1${round}:30.000Z`,
        })
        expect(rec.ok && rec.value?.status).toBe('READY')
        const snap = await getManagedTicket(taskId)
        if (!snap.ok) throw new Error(snap.error.detail)
        const backoff =
          (
            (snap.value.handoff as Record<string, unknown>).infra_backoff as
              | { seconds?: number }
              | undefined
          )?.seconds ?? 0
        recordedBackoffs.push(backoff)

        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
        await runGatewayStep(env.controller, `2026-11-11T00:1${round}:40.000Z`)
        expect(newHeadSha).toMatch(/^[a-f0-9]{40}$/)
      }
      expect(recordedBackoffs).toEqual([0, 15, 60])

      // 第 4 次漂移触达 HEAD_DRIFT_LIMIT -> 升 WAITING_HUMAN
      await simulateRemoteUpdateBranch({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        outOfScopeFile: 'docs/up-4.md',
        content: 'r4\n',
      })
      await runCheckPass(env.controller, '2026-11-11T00:20:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:20:20.000Z')
      const rec4 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:20:30.000Z',
      })
      expect(rec4.ok && rec4.value?.status).toBe('WAITING_HUMAN')
      const finalSnap = await getManagedTicket(taskId)
      expect(finalSnap.ok && finalSnap.value.rework_count).toBe(0)
    }
  })

  it('受信任范围的 conflict_base_merge 进入全量 verify/review 而不误判 evil merge；越界或受保护路径仍拒绝', async () => {
    // 1. 合法受信任的冲突解决合并（在 scope src/** 内）-> 接纳进 READY/verify 全量重验，rework_count=0
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'conflict-ok-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'src/app.ts', 'export const conflict = "main"\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await run('git', ['-C', workMain, 'merge', '--no-commit', '--no-ff', baseSha]).catch(
        () => undefined,
      )
      await writeFile(join(workMain, 'src/app.ts'), 'export const conflict = "resolved"\n')
      await git(workMain, 'add', 'src/app.ts')
      await git(
        workMain,
        '-c',
        'user.name=Trusted Reviewer',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'resolve conflict cleanly',
      )
      const resolvedSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)
      env.controller.provenance.set(resolvedSha, {
        sha: resolvedSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead, baseSha],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('READY')
      const after = await getManagedTicket(taskId)
      expect(after.ok && after.value.current_stage).toBe('verify')
      expect(after.ok && after.value.rework_count).toBe(0)
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(resolvedSha)
    }

    // 2. 冲突解决同时触及受保护路径 .github/workflows/ci.yml -> 仍 fail-closed 升 WAITING_HUMAN
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'conflict-protected-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'src/app.ts', 'export const v = "main"\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await run('git', ['-C', workMain, 'merge', '--no-commit', '--no-ff', baseSha]).catch(
        () => undefined,
      )
      await writeFile(join(workMain, 'src/app.ts'), 'export const v = "resolved"\n')
      await mkdir(join(workMain, '.github/workflows'), { recursive: true })
      await writeFile(join(workMain, '.github/workflows/ci.yml'), 'name: tampered\n')
      await git(workMain, 'add', 'src/app.ts', '.github/workflows/ci.yml')
      await git(
        workMain,
        '-c',
        'user.name=Trusted Reviewer',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'resolve conflict + protected path',
      )
      const badResolvedSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)
      env.controller.provenance.set(badResolvedSha, {
        sha: badResolvedSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead, baseSha],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }
  })

  it('机械合并证明遇到 UNKNOWN（如自定义 merge 属性）时返回 merge_proof_unknown 而非 evil merge', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-unknown-drift-'))
    const repo = join(base, 'repo')
    await mkdir(repo, { recursive: true })
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Test')
    await git(repo, 'config', 'user.email', 'test@example.test')
    await writeFile(join(repo, '.gitattributes'), '*.txt merge=custom\n')
    await writeFile(join(repo, 'x.txt'), '0\n')
    await git(repo, 'add', '.gitattributes', 'x.txt')
    await git(repo, 'commit', '-m', 'base')

    await git(repo, 'checkout', '-b', 'ai/topic')
    const anchor = await commitFile(repo, 'a.txt', '1\n')
    await git(repo, 'checkout', 'main')
    const baseTip = await commitFile(repo, 'b.txt', '2\n')
    await git(repo, 'checkout', 'ai/topic')
    await git(repo, 'merge', '--no-commit', '--no-ff', baseTip)
    await writeFile(join(repo, 'x.txt'), 'custom-driver-result\n')
    await git(repo, 'add', 'x.txt')
    await git(repo, 'commit', '-m', 'custom attr merge')
    await git(repo, 'update-ref', 'refs/remotes/origin/main', baseTip)
    const head = await git(repo, 'rev-parse', 'HEAD')

    const inspected = await inspectLocalBranchDrift({
      worktreePath: repo,
      expectedInputSha: anchor,
      remoteUrl: repo,
      localHeadSha: head,
      baseBranch: 'main',
    })
    expect(inspected.ok).toBe(true)
    if (inspected.ok) {
      expect(inspected.value.status).toBe('merge_proof_unknown')
      if (inspected.value.status === 'merge_proof_unknown') {
        expect(inspected.value.proofCode).toBe('GIT_CAPABILITY_UNSUPPORTED')
        expect(inspected.value.retryable).toBe(false)
      }
    }
  })

  it('high_autonomy 下连续 4 次合法头漂移自动重验并交付 DONE；diff 回滚震荡与撤权立即拒绝 (#507)', async () => {
    // 1. 正例：连续 4 次（> MANAGED_TICKET_HEAD_DRIFT_LIMIT=3）合法 update-branch 全部自动重验并归档 DONE
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      await asOwner((c) =>
        c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [env.repoId]),
      )
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      let latestHead = ''
      for (let round = 1; round <= 4; round += 1) {
        await simulateRemoteUpdateBranch({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          outOfScopeFile: `docs/ha-drift-${round}.md`,
          content: `advance ${round}\n`,
        })
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:00.000Z`)
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:20.000Z`)
        const rec = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => `2026-11-11T00:1${round}:30.000Z`,
        })
        expect(rec.ok && rec.value?.status).toBe('READY')
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
        await runGatewayStep(env.controller, `2026-11-11T00:1${round}:40.000Z`)
        const snap = await getManagedTicket(taskId)
        if (!snap.ok) throw new Error(snap.error.detail)
        latestHead = (snap.value.handoff as Record<string, unknown>).head_sha as string
      }

      env.controller.greenShas.add(latestHead)
      const green = await runCheckPass(env.controller, '2026-11-11T00:25:00.000Z')
      expect(green?.status).toBe('READY')
      const mergeExec = await runGatewayStep(env.controller, '2026-11-11T00:26:00.000Z')
      expect(mergeExec.ok && mergeExec.value?.status).toBe('SUCCEEDED')
      const wfDone = await tickManagedWorkflow(worker, env.workflowId)
      expect(wfDone.ok && wfDone.value?.status).toBe('DONE')
      const finalTask = await getManagedTicket(taskId)
      expect(finalTask.ok && finalTask.value.rework_count).toBe(0)
    }

    // 2. 负例：可信作者外部提交将文件回滚到已见 diff_digest -> 拒绝追随并升 WAITING_HUMAN，绝不空转
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      await asOwner((c) =>
        c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [env.repoId]),
      )
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      // 读取当前 src/app.ts 原始内容以便稍后精确回滚到相同 diff_digest
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const originalAppTs = await git(tBefore.value.worktree_path, 'show', 'HEAD:src/app.ts')

      // 第 1 次可信外部改动
      const sha1 = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/app.ts',
        content: 'export const v = "changed-1"\n',
      })
      env.controller.provenance.set(sha1, {
        sha: sha1,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [tBefore.value.baseline_commit],
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:20.000Z')
      const rec1 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:06:30.000Z',
      })
      expect(rec1.ok && rec1.value?.status).toBe('READY')
      await asRole('keel_control', (c) =>
        c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
          taskId,
        ]),
      )
      await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
      await runGatewayStep(env.controller, '2026-11-11T00:07:00.000Z')

      // 第 2 次外部提交把 src/app.ts 改回原值（与第 1 次 drift 的 previousHeadSha 树状态一致 -> 空净变化/震荡）
      const shaRevert = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/app.ts',
        content: `${originalAppTs}\n`,
      })
      env.controller.provenance.set(shaRevert, {
        sha: shaRevert,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [sha1],
      })
      await runCheckPass(env.controller, '2026-11-11T00:08:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:08:20.000Z')
      const rec2 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:08:30.000Z',
      })
      // 注意：因为 originalAppTs 本身与 baseline_commit..sha1 不同但可能包含额外换行差异，若想确保完全同 diff，也可再推送一轮改回 changed-1；
      // 无论在哪一轮，只要回到已见 diff_digest 必须立刻 WAITING_HUMAN
      if (rec2.ok && rec2.value?.status === 'READY') {
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
        await runGatewayStep(env.controller, '2026-11-11T00:09:00.000Z')
        const shaOsc = await simulateTrustedExternalCommit({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          filePath: 'src/app.ts',
          content: 'export const v = "changed-1"\n',
        })
        env.controller.provenance.set(shaOsc, {
          sha: shaOsc,
          authorLogin: 'collab-1',
          committerLogin: 'collab-1',
          authorName: 'Trusted Reviewer',
          authorEmail: 'trusted@example.test',
          authorAssociation: 'COLLABORATOR',
          permission: 'write',
          parentShas: [shaRevert],
        })
        await runCheckPass(env.controller, '2026-11-11T00:10:00.000Z')
        await runCheckPass(env.controller, '2026-11-11T00:10:20.000Z')
        const rec3 = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => '2026-11-11T00:10:30.000Z',
        })
        expect(rec3.ok && rec3.value?.status).toBe('PAUSED')
      } else {
        expect(rec2.ok && rec2.value?.status).toBe('PAUSED')
      }
    }
  })

  it('#593 检查重观测耗尽区分高自治技术隔离零通知与撤权单次本人触达', async () => {
    const observeAt = '2026-11-11T00:05:30.000Z'
    const setupExhaustedTimeout = async () => {
      const env = await setupWorkflowRepo({
        completionTarget: 'pr_ready',
        externalIssue: 'acme/reobserve#593',
      })
      await asOwner((c) =>
        c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [env.repoId]),
      )
      const taskId = await advanceUntil(
        env.workflowId,
        makeWorkflowWorker(env.controller),
        (s) => s === 'WAITING_GATEWAY',
        10,
      )
      const gw = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: env.controller,
        now: () => '2026-11-11T00:05:00.000Z',
        checkTimeoutMs: 60_000,
      })
      expect(gw.ok && gw.value?.status).toBe('SUCCEEDED')
      const poll1 = await observeThenEvaluateDelivery(
        {
          checks: env.controller,

          now: () => observeAt,
        },
        { pullRequestStates: env.controller },
      )
      expect(poll1.ok && poll1.value?.status).toBe('CHECKING')
      const row = await asOwner((c) =>
        c.query<{ deadline_at: Date }>(
          'SELECT deadline_at FROM managed_check_target WHERE task_id=$1',
          [taskId],
        ),
      )
      const deadlineAt = row.rows[0]?.deadline_at
      if (deadlineAt === undefined) throw new Error('missing check deadline')
      // 活跃 pending 检查会自动续等至 maxActiveCheckWaitMs（最低 90 分钟；本用例 checkTimeoutMs=60s），故须推进 >90m 才判定 CHECK_TIMEOUT
      const due = new Date(deadlineAt.valueOf() + 90 * 60_000 + 1000).toISOString()
      const timedOut = await observeThenEvaluateDelivery(
        {
          checks: env.controller,

          now: () => due,
        },
        { pullRequestStates: env.controller },
      )
      expect(timedOut.ok && timedOut.value?.status).toBe('FAILED')
      const reobs = await recoverFailedPrChecks({
        taskId,
        now: () => due,
        pullRequestStates: env.controller,
      })
      expect(reobs).toMatchObject({ ok: true, value: { status: 'CHECKING' } })
      const reobsRow = await asOwner((c) =>
        c.query<{ reobserve_deadline_at: Date | null }>(
          'SELECT reobserve_deadline_at FROM managed_check_target WHERE task_id=$1',
          [taskId],
        ),
      )
      const reobserveAt = reobsRow.rows[0]?.reobserve_deadline_at
      if (reobserveAt === null || reobserveAt === undefined) {
        throw new Error('missing reobserve deadline')
      }
      const expiredAgain = new Date(reobserveAt.valueOf() + 1000).toISOString()
      const timedOutAgain = await observeThenEvaluateDelivery(
        {
          checks: env.controller,

          now: () => expiredAgain,
        },
        { pullRequestStates: env.controller },
      )
      expect(timedOutAgain.ok && timedOutAgain.value?.status).toBe('FAILED')
      return { env, taskId, expiredAgain }
    }

    // 路径 A：high_autonomy 有效授权下重观测耗尽仅技术暂停，零 DecisionRequest 与零外部评论
    const tech = await setupExhaustedTimeout()
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [tech.env.repoId]),
    )
    const techRec = await recoverFailedPrChecks({
      taskId: tech.taskId,
      now: () => tech.expiredAgain,
      pullRequestStates: tech.env.controller,
    })
    expect(techRec).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
    const makeCommentsGw = (sink: string[], baseId: number) => ({
      createIssueComment: async (_remote: string, _num: number, body: string) => {
        sink.push(body)
        return ok({
          id: baseId + sink.length,
          body,
          author: 'keel-bot',
          createdAt: tech.expiredAgain,
        })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    })
    const techComments: string[] = []
    const drainedTech = await drainIssueWriteback(
      makeCommentsGw(techComments, 1),
      tech.expiredAgain,
      {
        workflowId: tech.env.workflowId,
      },
    )
    expect(
      techComments.filter((b) => b.includes('需人工') || b.includes('CHECK_REOBSERVE')),
    ).toEqual([])
    void drainedTech
    const techAudit = await asOwner(async (c) => ({
      task: (
        await c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [tech.taskId],
        )
      ).rows[0],
      decisions: (
        await c.query('SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1', [
          tech.taskId,
        ])
      ).rows,
      notices: (
        await c.query(
          "SELECT id FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
          [tech.env.workflowId],
        )
      ).rows,
    }))
    expect(techAudit.task?.status).toBe('PAUSED')
    expect(techAudit.task?.last_error).toContain('CHECK_REOBSERVE_EXHAUSTED')
    expect(techAudit.decisions).toEqual([])
    expect(techAudit.notices).toEqual([])

    // 路径 B：同一耗尽边界下撤权后升级 WAITING_HUMAN，精确建 1 单并仅投递 1 次所有者通知
    const revokedCase = await setupExhaustedTimeout()
    const policies = await listDelegationPolicies(revokedCase.env.repoId)
    for (const policy of policies) {
      if (policy.revoked_at === undefined && policy.superseded_by === undefined) {
        const rev = await revokeDelegationPolicy(
          policy.id,
          'owner-test',
          'revoked for reobserve outreach',
          revokedCase.expiredAgain,
        )
        expect(rev.ok).toBe(true)
      }
    }
    const revokedRec = await recoverFailedPrChecks({
      taskId: revokedCase.taskId,
      now: () => revokedCase.expiredAgain,
      pullRequestStates: revokedCase.env.controller,
    })
    expect(revokedRec).toMatchObject({ ok: true, value: { status: 'WAITING_HUMAN' } })
    const ownerComments: string[] = []
    const ownerGw = makeCommentsGw(ownerComments, 10)
    const sentRevoked = await drainIssueWriteback(ownerGw, revokedCase.expiredAgain, {
      workflowId: revokedCase.env.workflowId,
    })
    expect(sentRevoked).toBeGreaterThanOrEqual(1)
    expect(
      await drainIssueWriteback(ownerGw, revokedCase.expiredAgain, {
        workflowId: revokedCase.env.workflowId,
      }),
    ).toBe(0)
    expect(ownerComments.some((b) => b.includes('CHECK_REOBSERVE') || b.includes('需要'))).toBe(
      true,
    )
    const revokedAudit = await asOwner(async (c) => ({
      decisions: (
        await c.query<{ status: string }>(
          'SELECT status FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [revokedCase.taskId],
        )
      ).rows,
      notices: (
        await c.query<{ delivered_at: Date | null }>(
          "SELECT delivered_at FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
          [revokedCase.env.workflowId],
        )
      ).rows,
    }))
    expect(revokedAudit.decisions).toEqual([{ status: 'WAITING_HUMAN' }])
    expect(revokedAudit.notices).toHaveLength(1)
    expect(revokedAudit.notices[0]?.delivered_at).not.toBeNull()
  })
})
