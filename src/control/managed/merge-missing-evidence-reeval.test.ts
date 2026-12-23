/**
 * Issue #679 隔离回放回归测试（无模型调用、真实 PostgreSQL + 真实 Git 工作树 + 假网关）：
 *   1. 同一当前 SHA、有效合并委托、无红线、CI 先未就绪后就绪 -> 自动转 CHECKING 重观测，
 *      0 新增人工通知/拍板，未就绪 0 合并调用，就绪后仅合并 1 次至 MERGED；
 *   2. 工作树/差异读取暂态失败 vs 事实长时间未知 -> 暂态按 60s 退避补查（ownerOnly=false），
 *      持续缺失转静默技术阻塞 PAUSED（MERGE_FACTS_UNAVAILABLE），不推断权限缺失、不空转、0 合并调用；
 *   3. 明确拒绝/撤权、操作者显式暂停、实际硬红线、等待期间提交改变 -> 原门禁逐项生效；
 *   4. 旧归因路径与候选路径的拍板通知次数、重查次数与外部写入次数对照断言。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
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
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type {
  DecisionRequest,
  DelegationPolicyVersion,
  JstackRoutePackage,
  ProjectDecision,
} from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import {
  openDecisionRequestForTicket,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import {
  attributeEscalation,
  MAX_MERGE_MISSING_FACT_RECHECKS,
  MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
} from './escalation-policy.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const BASE_NOW = '2026-12-20T08:00:00.000Z'
const MERGE_SHA = '7'.repeat(40)

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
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

function mergePolicy(
  projectId: string,
  remoteUrl: string,
  mode: 'delegated' | 'deny' | 'owner_required' = 'delegated',
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: `merge-policy-${mode}`,
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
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
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 3 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode,
      },
    ],
    created_at: '2026-12-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

function sampleMergeRequest(
  projectId: string,
  repoId: string,
  remoteUrl: string,
  category: 'merge_pr.redline' | 'merge_pr.elevated_review' = 'merge_pr.redline',
): DecisionRequest {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    revision: 1,
    project_id: projectId,
    repo_id: repoId,
    decision_key: `merge-redline.${randomUUID()}`,
    kind: 'approval',
    question: '当前改动命中合并门禁，是否批准合并？',
    options: [
      { id: 'opt-approve', text: '批准合并' },
      { id: 'opt-reject', text: '拒绝并关闭 PR' },
    ],
    constraints: [],
    missing_information: [],
    impact: {
      environment: 'production',
      reversibility: 'partially_reversible',
      affected_resources: [remoteUrl, 'base:main'],
    },
    action_category: category,
    status: 'WAITING_HUMAN',
    created_at: BASE_NOW,
    expires_at: plusMs(BASE_NOW, 24 * 60 * 60_000),
  } as unknown as DecisionRequest
}

class FakeMergeReplayGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  headSha = ''
  headBranch = ''
  prNumber = 679
  prUrl = 'https://github.com/acme/widget/pull/679'
  merged = false
  closed = false
  mergeSha: string | null = null
  checkConclusion: 'pending' | 'success' = 'pending'

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    this.headBranch = input.headBranch
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      created: this.createCalls.length === 1,
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.headSha = input.expectedHeadSha ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: this.merged || this.closed ? 'closed' : 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: this.headSha,
      observedAt: input.observedAt,
      checks:
        this.checkConclusion === 'pending'
          ? []
          : [
              {
                name: 'ci/test',
                source: 'check_run',
                conclusion: 'success',
                externalId: `cr-${this.headSha.slice(0, 8)}`,
                detailsUrl: 'https://github.com/acme/widget/runs/679',
              },
            ],
    })
  }

  async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.merged || this.closed ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? BASE_NOW : null,
      mergeSha: this.mergeSha,
      closedAt: this.merged || this.closed ? BASE_NOW : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    this.mergeSha = MERGE_SHA
    return ok({
      merged: true,
      sha: MERGE_SHA,
      message: 'Pull Request successfully merged',
    })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async listPullRequestFiles(
    _input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    return ok([])
  }
}

async function seedOpenPrTicket(options?: {
  readonly files?: Readonly<Record<string, string>>
  readonly protectedPaths?: readonly string[] | null
  readonly autonomyPreset?: 'conservative' | 'high_autonomy'
  readonly policyMode?: 'delegated' | 'deny' | 'owner_required'
}) {
  const base = await mkdtemp(join(tmpdir(), 'keel-679-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'README.md'), '# base\n')
  await writeFile(join(root, 'src', 'index.ts'), 'export const v = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
         elevated_review,elevated_review_passes,autonomy_preset
       ) VALUES($1,'github',$2,'main',$3,'comment','squash',true,$4,30,'off',1,$5)`,
      [
        repoId,
        remoteUrl,
        root,
        options?.protectedPaths == null ? null : JSON.stringify(options.protectedPaths),
        options?.autonomyPreset ?? 'high_autonomy',
      ],
    ),
  )
  const policy = mergePolicy(repoId, remoteUrl, options?.policyMode ?? 'delegated')
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '回放合并缺证补查', {
    scopePaths: ['src', '.github'],
    worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)

  const filesToWrite = options?.files ?? { 'src/index.ts': 'export const v = 2\n' }
  const worker: ManagedTicketWorker & {
    readonly decide: ReturnType<typeof vi.fn>
  } = {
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
    run: async (input) => {
      if (input.stage === 'execute') {
        for (const [relPath, content] of Object.entries(filesToWrite)) {
          const full = join(input.workspace_path, relPath)
          await mkdir(join(full, '..'), { recursive: true })
          await writeFile(full, content)
        }
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', 'feat: update module')
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 50, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'updated file',
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        const output = 'all local checks passed'
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 30, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'checks passed',
              worktree_head: input.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(output),
                  output_excerpt: output,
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
            usage: { tokens_in: 30, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              obligation_verifications: fixtureReviewEvidence(input.context),
              status: 'completed' as const,
              summary: 'review passed',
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
          usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'ready to push',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'Merge Missing Evidence Replay',
                pr_body: 'Replay fixture PR body',
              },
            },
          },
        },
      }
    },
    decide: vi.fn(async () => {
      throw new Error('不应调用天问模型')
    }),
  }

  const gateway = new FakeMergeReplayGateway()
  const workflowWorker: ManagedWorkflowWorker = {
    ...worker,
    pullRequests: gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.005, cost_basis: 'billed' as const },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-679-1',
              title: 'Merge Missing Evidence Replay',
              size: 'XS',
              depends_on: [],
              scope_paths: ['src', '.github'],
              acceptance: ['checks and review pass cleanly'],
            },
          ],
        },
      },
    }),
  }

  const workflowId = created.value
  for (let i = 0; i < 12; i += 1) {
    const step = await tickManagedWorkflow(workflowWorker, workflowId)
    if (!step.ok) throw step.error
    if (step.value?.status === 'PAUSED' || step.value?.status === 'FAILED') {
      throw new Error(`tick ${i} halted: ${step.value.status} ${step.value.error ?? ''}`)
    }
    if (step.value?.status === 'WAITING_GATEWAY') break
  }

  const taskRow = await asOwner((c) =>
    c.query<{ id: string; status: string; worktree_path: string; baseline_commit: string }>(
      `SELECT t.id, t.status, t.worktree_path, t.baseline_commit
       FROM managed_ticket_task t
       JOIN managed_workflow_node n ON n.ticket_task_id = t.id
       WHERE n.workflow_id = $1
       LIMIT 1`,
      [workflowId],
    ),
  )
  const task = taskRow.rows[0]
  if (task === undefined) throw new Error('missing ticket task')
  if (task.status !== 'WAITING_GATEWAY') {
    throw new Error(`expected WAITING_GATEWAY before push_and_pr, got ${task.status}`)
  }

  const pushed = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: gateway,
    now: () => BASE_NOW,
  })
  if (!pushed.ok || pushed.value?.status !== 'SUCCEEDED') {
    throw new Error(`push_and_pr failed: ${JSON.stringify(pushed)}`)
  }
  const headSha = await git(task.worktree_path, 'rev-parse', 'HEAD')
  gateway.headSha = headSha

  return {
    base,
    remote,
    root,
    repoId,
    remoteUrl,
    workflowId,
    taskId: task.id,
    worktreePath: task.worktree_path,
    baselineCommit: task.baseline_commit,
    headSha,
    policy,
    worker,
    gateway,
  }
}

async function attachMergeWaitingHuman(
  env: Awaited<ReturnType<typeof seedOpenPrTicket>>,
  options?: {
    readonly category?: 'merge_pr.redline' | 'merge_pr.elevated_review'
    readonly downgradeHeadSha?: string
    readonly matchedFiles?: readonly string[]
  },
): Promise<string> {
  const category = options?.category ?? 'merge_pr.redline'
  const downgradeHead = options?.downgradeHeadSha ?? env.headSha
  const reqId = await asRole('keel_control', async (c) => {
    const taskRes = await c.query<{ attempts: number; package_digest: string }>(
      'SELECT attempts, package_digest FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
      [env.taskId],
    )
    const row = taskRes.rows[0]
    if (row === undefined) throw new Error('missing task')
    const opened = await openDecisionRequestForTicket(
      {
        task_id: env.taskId,
        repo_id: env.repoId,
        stage: 'land',
        attempt: Math.max(1, row.attempts),
        decision_key: `${category}.${randomUUID()}`,
        kind: 'approval',
        question: '存量合并门禁等待确认',
        options: ['批准合并', '拒绝并关闭 PR'],
        option_specs: [
          { text: '批准合并', control_effect: 'approve_once' },
          { text: '拒绝并关闭 PR', control_effect: 'stop_and_wait' },
        ],
        action_category: category,
        impact: {
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [env.remoteUrl, 'base:main'],
        },
        workflow_digest: row.package_digest,
        initial_status: 'WAITING_HUMAN',
      },
      BASE_NOW,
      c,
    )
    if (!opened.ok) throw opened.error
    const downgradeKey =
      category === 'merge_pr.elevated_review' ? 'elevated_review_downgrade' : 'redline_downgrade'
    await c.query(
      `UPDATE managed_ticket_task
       SET status='WAITING_HUMAN',
           pending_decision_id=$2,
           pending_decision_revision=$3,
           handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
           updated_at=$5
       WHERE id=$1`,
      [
        env.taskId,
        opened.value.id,
        opened.value.revision,
        JSON.stringify({
          [downgradeKey]: {
            decision_request_id: opened.value.id,
            decision_request_revision: opened.value.revision,
            pr_number: env.gateway.prNumber,
            pr_url: env.gateway.prUrl,
            head_sha: downgradeHead,
            matched_files: options?.matchedFiles ?? [],
            reasons: ['历史合并等待记录'],
          },
        }),
        BASE_NOW,
      ],
    )
    await c.query(
      `UPDATE managed_workflow_node SET status='WAITING_HUMAN', updated_at=$2 WHERE ticket_task_id=$1`,
      [env.taskId, BASE_NOW],
    )
    return opened.value.id
  })
  return reqId
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

it('1. 同一 SHA、有效委托、无红线、CI 先未就绪后就绪：0 人工拍板、未就绪 0 合并，就绪后仅合并 1 次', async () => {
  const env = await seedOpenPrTicket()
  await attachMergeWaitingHuman(env)

  // 对照：旧路径在缺少 READY check 时把 ownerOnly 设为 true 并停在 keep_waiting_human；
  // 候选路径归因为 transient_resource_unavailable、ownerOnly=false、reobserve_merge_checks。
  const candidateAttr = attributeEscalation({
    projectId: env.repoId,
    repoAutonomyPreset: 'high_autonomy',
    repoProtectedPaths: null,
    repoMaxAutoMergeFiles: 30,
    repoElevatedReview: { mode: 'off', paths: null, profile: null, passes: 1 },
    lastErrorCode: null,
    lastError: null,
    hasManualPauseEvent: false,
    hasHumanConfirmedResolution: false,
    request: sampleMergeRequest(env.repoId, env.repoId, env.remoteUrl),
    latestResolution: null,
    latestProposal: null,
    activePolicies: [env.policy],
    allPolicies: [env.policy],
    activeDecisions: [] as readonly ProjectDecision[],
    mergeGovernance: {
      changedFiles: ['src/index.ts'],
      hasReadyChecks: false,
      hasQualifyingElevatedReview: false,
      hadTransientElevatedUnavailable: false,
      hasMergePolicyAuthority: true,
      factsComplete: true,
      canObserveCurrentHeadChecks: true,
      missingFactRecheckCount: 0,
    },
    scopeExpansion: null,
    authValidForChecks: null,
    headDriftReason: null,
    nowIso: BASE_NOW,
  })
  expect(candidateAttr).toMatchObject({
    attribution: 'transient_resource_unavailable',
    ownerOnly: false,
    reevaluatable: true,
    recommendedExit: 'reobserve_merge_checks',
  })

  // 执行重评：CI 尚未就绪（check_target=PENDING） -> 自动取消旧待决转 CHECKING，0 合并写入、0 新增通知
  const reeval = await tickTianwenSupervisor(
    { now: () => BASE_NOW, decide: env.worker.decide, pullRequestStates: env.gateway },
    { taskId: env.taskId },
  )
  expect(reeval).toMatchObject({
    ok: true,
    value: {
      taskId: env.taskId,
      action: 'reobserve_merge_checks',
      status: 'CHECKING',
    },
  })
  expect(env.gateway.mergeCalls).toHaveLength(0)
  expect(env.worker.decide).not.toHaveBeenCalled()

  // 未就绪时观测一次：仍保持 CHECKING，0 合并写入
  const pendingObs = await observeThenEvaluateDelivery(
    { checks: env.gateway, now: () => plusMs(BASE_NOW, 10_000) },
    { pullRequestStates: env.gateway },
  )
  expect(pendingObs.ok && pendingObs.value?.status).toBe('CHECKING')
  expect(env.gateway.mergeCalls).toHaveLength(0)

  // CI 变为绿灯 -> 推进到 PR_READY -> 自动入队合并 -> 合并网关仅调用 1 次至 MERGED
  env.gateway.checkConclusion = 'success'
  const readyObs = await observeThenEvaluateDelivery(
    { checks: env.gateway, now: () => plusMs(BASE_NOW, 70_000) },
    { pullRequestStates: env.gateway },
  )
  expect(readyObs.ok && readyObs.value?.status).toBe('READY')
  const mergedExec = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: env.gateway,
    pullRequestStates: env.gateway,
    pullRequestMerge: env.gateway,
    now: () => plusMs(BASE_NOW, 80_000),
  })
  expect(mergedExec.ok && mergedExec.value?.status).toBe('SUCCEEDED')
  expect(env.gateway.mergeCalls).toHaveLength(1)

  const notices = await asOwner((c) =>
    c.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human'`,
      [env.repoId],
    ),
  )
  expect(notices.rows[0]?.cnt).toBe(0)
})

it('2. 工作树/差异暂态失败按退避补查；长时间未知转静默技术阻塞 MERGE_FACTS_UNAVAILABLE 且不空转', async () => {
  const env = await seedOpenPrTicket()
  await attachMergeWaitingHuman(env)

  // 模拟工作树目录暂时不可读
  const backupPath = `${env.worktreePath}.tmp-hidden`
  await rename(env.worktreePath, backupPath)
  try {
    let rechecks = 0
    // 第一次补查（recheck_count: 0 -> 1）
    const r1 = await tickTianwenSupervisor(
      { now: () => BASE_NOW, decide: env.worker.decide, pullRequestStates: env.gateway },
      { taskId: env.taskId },
    )
    expect(r1).toEqual(ok(null))
    rechecks += 1
    const after1 = await getManagedTicket(env.taskId)
    expect(after1.ok && after1.value.status).toBe('WAITING_HUMAN')
    const attr1 = await asOwner((c) =>
      c.query<{ payload: { attribution?: string; ownerOnly?: boolean } }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
        [env.taskId],
      ),
    )
    expect(attr1.rows[0]?.payload).toMatchObject({
      attribution: 'transient_resource_unavailable',
      ownerOnly: false,
    })

    // 退避窗口内不空转重复补查
    const insideWindow = await tickTianwenSupervisor(
      {
        now: () => plusMs(BASE_NOW, MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS - 10_000),
        decide: env.worker.decide,
        pullRequestStates: env.gateway,
      },
      { taskId: env.taskId },
    )
    expect(insideWindow).toEqual(ok(null))
    const attrCountInside = await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed'`,
        [env.taskId],
      ),
    )
    expect(attrCountInside.rows[0]?.cnt).toBe(1)

    // 到达退避窗口后完成第 2 次补查（1 -> 2）
    const t2 = plusMs(BASE_NOW, MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS + 1_000)
    await tickTianwenSupervisor(
      { now: () => t2, decide: env.worker.decide, pullRequestStates: env.gateway },
      { taskId: env.taskId },
    )
    rechecks += 1
    expect(rechecks).toBe(MAX_MERGE_MISSING_FACT_RECHECKS)

    // 第 3 次补查（recheck_count >= 2）：转入明确技术阻塞 PAUSED (MERGE_FACTS_UNAVAILABLE)
    const t3 = plusMs(t2, MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS + 1_000)
    const blocked = await tickTianwenSupervisor(
      { now: () => t3, decide: env.worker.decide, pullRequestStates: env.gateway },
      { taskId: env.taskId },
    )
    expect(blocked).toMatchObject({
      ok: true,
      value: {
        taskId: env.taskId,
        action: 'merge_facts_unavailable_pause',
        status: 'PAUSED',
      },
    })
    const pausedTask = await getManagedTicket(env.taskId)
    expect(pausedTask.ok && pausedTask.value.status).toBe('PAUSED')
    expect(pausedTask.ok && pausedTask.value.last_error).toContain('MERGE_FACTS_UNAVAILABLE')
    expect(pausedTask.ok && pausedTask.value.handoff).toMatchObject({
      supervision: {
        non_business_exit: {
          attribution: 'transient_resource_unavailable',
          code: 'MERGE_FACTS_UNAVAILABLE',
          missing_facts: ['worktree_or_diff'],
          retry_condition: 'worktree_diff_and_bound_pr_checks_available_on_epoch_change',
        },
      },
    })

    // 事实未变期间完全静默，0 空转、0 合并调用、0 模型调用
    const idle = await tickTianwenSupervisor(
      {
        now: () => plusMs(t3, 10 * 60_000),
        decide: env.worker.decide,
        pullRequestStates: env.gateway,
      },
      { taskId: env.taskId },
    )
    expect(idle).toEqual(ok(null))
    expect(env.gateway.mergeCalls).toHaveLength(0)
    expect(env.worker.decide).not.toHaveBeenCalled()
  } finally {
    await rename(backupPath, env.worktreePath)
  }

  // 工作树恢复且 check_target 变更为 READY（SQL epoch 变化）后自动唤醒至 PR_READY 并收敛
  env.gateway.checkConclusion = 'success'
  await asOwner((c) =>
    c.query(
      `UPDATE managed_check_target SET status='CHECKING', updated_at=$2 WHERE task_id=$1 AND status='PENDING'`,
      [env.taskId, plusMs(BASE_NOW, 14 * 60_000)],
    ),
  )
  await asOwner((c) =>
    c.query(
      `UPDATE managed_check_target SET status='READY', evidence_digest=$3, updated_at=$2 WHERE task_id=$1`,
      [env.taskId, plusMs(BASE_NOW, 15 * 60_000), 'e'.repeat(64)],
    ),
  )
  const recovered = await tickTianwenSupervisor(
    {
      now: () => plusMs(BASE_NOW, 16 * 60_000),
      decide: env.worker.decide,
      pullRequestStates: env.gateway,
    },
    { taskId: env.taskId },
  )
  expect(recovered).toMatchObject({
    ok: true,
    value: {
      taskId: env.taskId,
      action: 'resume_merge_facts_recovered_pr_ready',
      status: 'PR_READY',
    },
  })
  expect(env.gateway.mergeCalls).toHaveLength(0)
})

it('3. 撤权、显式拒绝、操作者暂停、硬红线与提交改变均保留人工门禁且不放行合并', async () => {
  // 3a. 撤权
  const revokedEnv = await seedOpenPrTicket()
  await attachMergeWaitingHuman(revokedEnv)
  const revoked = await revokeDelegationPolicy(
    revokedEnv.policy.id,
    'owner-test',
    'revoke test',
    BASE_NOW,
  )
  expect(revoked.ok).toBe(true)
  const revokedRes = await tickTianwenSupervisor(
    {
      now: () => BASE_NOW,
      decide: revokedEnv.worker.decide,
      pullRequestStates: revokedEnv.gateway,
    },
    { taskId: revokedEnv.taskId },
  )
  expect(revokedRes).toEqual(ok(null))
  const revokedAttr = await asOwner((c) =>
    c.query<{ payload: { attribution?: string; ownerOnly?: boolean } }>(
      `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
      [revokedEnv.taskId],
    ),
  )
  expect(revokedAttr.rows[0]?.payload).toMatchObject({
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
  })
  expect(revokedEnv.gateway.mergeCalls).toHaveLength(0)

  // 3b. 显式拒绝（deny 策略）
  const denyAttr = attributeEscalation({
    projectId: revokedEnv.repoId,
    repoAutonomyPreset: 'high_autonomy',
    repoProtectedPaths: null,
    repoMaxAutoMergeFiles: 30,
    repoElevatedReview: { mode: 'off', paths: null, profile: null, passes: 1 },
    lastErrorCode: null,
    lastError: null,
    hasManualPauseEvent: false,
    hasHumanConfirmedResolution: false,
    request: sampleMergeRequest(revokedEnv.repoId, revokedEnv.repoId, revokedEnv.remoteUrl),
    latestResolution: null,
    latestProposal: null,
    activePolicies: [mergePolicy(revokedEnv.repoId, revokedEnv.remoteUrl, 'deny')],
    allPolicies: [mergePolicy(revokedEnv.repoId, revokedEnv.remoteUrl, 'deny')],
    activeDecisions: [],
    mergeGovernance: {
      changedFiles: ['src/index.ts'],
      hasReadyChecks: true,
      hasQualifyingElevatedReview: false,
      hadTransientElevatedUnavailable: false,
      hasMergePolicyAuthority: true,
      factsComplete: true,
      canObserveCurrentHeadChecks: false,
    },
    scopeExpansion: null,
    authValidForChecks: null,
    headDriftReason: null,
    nowIso: BASE_NOW,
  })
  expect(denyAttr).toMatchObject({
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
    recommendedExit: 'keep_waiting_human',
  })

  // 3c. 操作者显式暂停
  const pausedEnv = await seedOpenPrTicket()
  await attachMergeWaitingHuman(pausedEnv)
  await asOwner((c) =>
    c.query(`UPDATE managed_ticket_task SET last_error='PAUSED: owner hold' WHERE id=$1`, [
      pausedEnv.taskId,
    ]),
  )
  const pausedRes = await tickTianwenSupervisor(
    { now: () => BASE_NOW, decide: pausedEnv.worker.decide, pullRequestStates: pausedEnv.gateway },
    { taskId: pausedEnv.taskId },
  )
  expect(pausedRes).toEqual(ok(null))
  expect((await getManagedTicket(pausedEnv.taskId)).ok).toBe(true)
  expect(pausedEnv.gateway.mergeCalls).toHaveLength(0)

  // 3d. 实际硬红线（命中 protected_paths）
  const redlineEnv = await seedOpenPrTicket({
    files: { '.github/workflows/ci.yml': 'name: changed\n' },
    protectedPaths: ['.github/workflows/**'],
  })
  await attachMergeWaitingHuman(redlineEnv, { matchedFiles: ['.github/workflows/ci.yml'] })
  const redlineRes = await tickTianwenSupervisor(
    {
      now: () => BASE_NOW,
      decide: redlineEnv.worker.decide,
      pullRequestStates: redlineEnv.gateway,
    },
    { taskId: redlineEnv.taskId },
  )
  expect(redlineRes).toEqual(ok(null))
  const redlineAttr = await asOwner((c) =>
    c.query<{ payload: { attribution?: string; ownerOnly?: boolean } }>(
      `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
      [redlineEnv.taskId],
    ),
  )
  expect(redlineAttr.rows[0]?.payload).toMatchObject({
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
  })
  expect(redlineEnv.gateway.mergeCalls).toHaveLength(0)

  // 3e. 提交在等待期间改变（本地分支头推进到新 SHA）
  const driftEnv = await seedOpenPrTicket()
  await attachMergeWaitingHuman(driftEnv, { downgradeHeadSha: driftEnv.headSha })
  await writeFile(join(driftEnv.worktreePath, 'src', 'index.ts'), 'export const v = 3\n')
  await git(driftEnv.worktreePath, 'add', 'src/index.ts')
  await git(driftEnv.worktreePath, 'commit', '-m', 'chore: head moved while waiting')
  const driftRes = await tickTianwenSupervisor(
    { now: () => BASE_NOW, decide: driftEnv.worker.decide, pullRequestStates: driftEnv.gateway },
    { taskId: driftEnv.taskId },
  )
  expect(driftRes).toEqual(ok(null))
  const driftAttr = await asOwner((c) =>
    c.query<{ payload: { attribution?: string; ownerOnly?: boolean; evidenceSummary?: string[] } }>(
      `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
      [driftEnv.taskId],
    ),
  )
  expect(driftAttr.rows[0]?.payload).toMatchObject({
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
  })
  expect(driftAttr.rows[0]?.payload.evidenceSummary).toContain('merge_head_changed=true')
  // 3f. 等待期间远端 live_pr_observation.observed_head_sha 改变
  const remoteDriftEnv = await seedOpenPrTicket()
  await attachMergeWaitingHuman(remoteDriftEnv, { downgradeHeadSha: remoteDriftEnv.headSha })
  const newRemoteSha = 'f'.repeat(40)
  remoteDriftEnv.gateway.headSha = newRemoteSha
  await asOwner((c) =>
    c.query(
      `UPDATE managed_ticket_task
       SET handoff = COALESCE(handoff, '{}'::jsonb) || $2::jsonb
       WHERE id=$1`,
      [
        remoteDriftEnv.taskId,
        JSON.stringify({
          live_pr_observation: {
            pr_number: remoteDriftEnv.gateway.prNumber,
            pr_url: remoteDriftEnv.gateway.prUrl,
            bound_head_sha: remoteDriftEnv.headSha,
            observed_head_sha: newRemoteSha,
            head_changed: true,
            state: 'open',
            merged: false,
            merge_sha: null,
            checks_status: 'green',
            checks_summary: null,
            auto_adopt_blocked_reason: null,
            observed_at: BASE_NOW,
          },
        }),
      ],
    ),
  )
  const remoteDriftRes = await tickTianwenSupervisor(
    {
      now: () => BASE_NOW,
      decide: remoteDriftEnv.worker.decide,
      pullRequestStates: remoteDriftEnv.gateway,
    },
    { taskId: remoteDriftEnv.taskId },
  )
  expect(remoteDriftRes).toEqual(ok(null))
  const remoteDriftAttr = await asOwner((c) =>
    c.query<{ payload: { attribution?: string; ownerOnly?: boolean; evidenceSummary?: string[] } }>(
      `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
      [remoteDriftEnv.taskId],
    ),
  )
  expect(remoteDriftAttr.rows[0]?.payload).toMatchObject({
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
  })
  expect(remoteDriftAttr.rows[0]?.payload.evidenceSummary).toContain('merge_head_changed=true')
  expect(remoteDriftEnv.gateway.mergeCalls).toHaveLength(0)
})

it('4. 暂态工作树恢复（未达上限）后自动收敛，并对比旧路径与候选路径计数', async () => {
  const env = await seedOpenPrTicket()
  await attachMergeWaitingHuman(env)
  const backupPath = `${env.worktreePath}.tmp-transient`
  await rename(env.worktreePath, backupPath)
  try {
    const t1 = await tickTianwenSupervisor(
      { now: () => BASE_NOW, decide: env.worker.decide, pullRequestStates: env.gateway },
      { taskId: env.taskId },
    )
    expect(t1).toEqual(ok(null))
    const attr1 = await asOwner((c) =>
      c.query<{ payload: { attribution?: string; ownerOnly?: boolean } }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' ORDER BY seq DESC LIMIT 1`,
        [env.taskId],
      ),
    )
    expect(attr1.rows[0]?.payload).toMatchObject({
      attribution: 'transient_resource_unavailable',
      ownerOnly: false,
    })
  } finally {
    await rename(backupPath, env.worktreePath)
  }

  // 退避到期前恢复现场 -> CHECKS 变成 READY 后自动回到 PR_READY 并合并 1 次
  const afterBackoff = plusMs(BASE_NOW, MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS + 1_000)
  await asOwner((c) =>
    c.query(
      `UPDATE managed_check_target SET status='CHECKING', updated_at=$2 WHERE task_id=$1 AND status='PENDING'`,
      [env.taskId, afterBackoff],
    ),
  )
  await asOwner((c) =>
    c.query(
      `UPDATE managed_check_target SET status='READY', evidence_digest=$3, updated_at=$2 WHERE task_id=$1`,
      [env.taskId, afterBackoff, 'a'.repeat(64)],
    ),
  )
  const recovered = await tickTianwenSupervisor(
    { now: () => afterBackoff, decide: env.worker.decide, pullRequestStates: env.gateway },
    { taskId: env.taskId },
  )
  expect(recovered).toMatchObject({
    ok: true,
    value: {
      taskId: env.taskId,
      action: 'requeue_merge_gate',
      status: 'PR_READY',
    },
  })
  const queued = await evaluateAndQueueMergeForReadyTicket({
    pullRequestStates: env.gateway,
    now: () => plusMs(afterBackoff, 2_000),
  })
  expect(queued.ok).toBe(true)
  const merged = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: env.gateway,
    pullRequestStates: env.gateway,
    pullRequestMerge: env.gateway,
    now: () => plusMs(afterBackoff, 5_000),
  })
  expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
  const ownerOnlyTrueCount = await asOwner((c) =>
    c.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM managed_ticket_event
       WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed' AND (payload->>'ownerOnly')::boolean = true`,
      [env.taskId],
    ),
  )
  const noticeCount = await asOwner((c) =>
    c.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human'`,
      [env.repoId],
    ),
  )
  // 旧路径对照：缺少 worktree/diff 与缺少 READY check 均返回 ownerOnly=true (共 2 次拍板归因)；
  // 候选路径：ownerOnly=true 为 0 次、外发通知 0 次、外部合并写入恰好 1 次。
  expect(ownerOnlyTrueCount.rows[0]?.cnt).toBe(0)
  expect(noticeCount.rows[0]?.cnt).toBe(0)
  expect(env.gateway.mergeCalls).toHaveLength(1)
})
