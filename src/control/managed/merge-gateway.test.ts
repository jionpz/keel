import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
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
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { resolveHighAutonomySensitiveGovernance } from '../../shared/redline-policy.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { authorizeAction } from './action-authorization.js'
import {
  type ManagedActionGatewayDeps,
  reconcileAction,
  reconcileUncertainActions,
  reconcileUncertainActionsDetailed,
  runActionGatewayOnce,
} from './action-gateway.js'
import {
  claimActionOutbox,
  type EnqueueMergeActionInput,
  enqueueMergeActionIntent,
  getActionOutbox,
  getExecutionPermit,
  issuePermit,
  markActionExecuting,
} from './action-store.js'
import {
  listDelegationPolicies,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import { findQualifyingReviewStage } from './merge-controller.js'
import { getActiveMergeQueueSlot } from './merge-queue-store.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket } from './ticket-control.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const LATER = '2026-11-11T00:02:00.000Z'
const MERGE_SHA = '9'.repeat(40)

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

function zeroTouchPolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'zero-touch-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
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
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class FakeGitHubFullGateway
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
  prNumber = 42
  prUrl = 'https://github.com/acme/widget/pull/42'
  merged = false
  closed = false
  mergeSha: string | null = null
  mergeableState: string | null = 'clean'
  nextMergeError: ReturnType<typeof makeError> | null = null
  prFiles: readonly PullRequestFile[] | undefined = undefined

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
          externalId: `cr-${this.headSha.slice(0, 8)}`,
          detailsUrl: 'https://github.com/acme/widget/runs/1',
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
      mergedAt: this.merged ? LATER : null,
      mergeSha: this.mergeSha,
      closedAt: this.merged || this.closed ? LATER : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: this.mergeableState,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    if (this.nextMergeError !== null) {
      const error = this.nextMergeError
      this.nextMergeError = null
      return err(error)
    }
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
    if (this.prFiles !== undefined) return ok(this.prFiles)
    return ok([])
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

interface SetupOptions {
  readonly files: Readonly<Record<string, string>>
  readonly autonomyPreset?: 'conservative' | 'high_autonomy'
  readonly renameFiles?: readonly { readonly from: string; readonly to: string }[]
  readonly protectedPaths?: readonly string[] | null
  readonly maxAutoMergeFiles?: number
  readonly heterogeneousReview?: boolean
  readonly elevatedReview?: 'off' | 'on'
  readonly elevatedPaths?: readonly string[] | null
  readonly elevatedReviewProfile?: string | null
  readonly elevatedReviewPasses?: number
  readonly failElevatedReview?: boolean
}

async function setupZeroTouchWorkflow(options: SetupOptions) {
  const base = await mkdtemp(join(tmpdir(), 'keel-t4-merge-'))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, '.github'), { recursive: true })
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'README.md'), '# base\n')
  await writeFile(join(root, '.github', '.keep'), '')
  await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
  if (options.renameFiles !== undefined) {
    for (const pair of options.renameFiles) {
      const full = join(root, pair.from)
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, `// initial ${pair.from}\n`)
    }
  }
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
         elevated_review,elevated_paths,elevated_review_profile,elevated_review_passes,autonomy_preset
       ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,$4,$5,$6,$7,$8,$9,$10)`,
      [
        repoId,
        remoteUrl,
        root,
        options.protectedPaths == null ? null : JSON.stringify(options.protectedPaths),
        options.maxAutoMergeFiles ?? 30,
        options.elevatedReview ?? 'off',
        options.elevatedPaths == null ? null : JSON.stringify(options.elevatedPaths),
        options.elevatedReviewProfile ?? null,
        options.elevatedReviewPasses ?? 1,
        options.autonomyPreset ?? 'conservative',
      ],
    ),
  )
  const policy = zeroTouchPolicy(repoId, remoteUrl)
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage & {
    readonly scopePaths?: string[]
  }
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '完成零干预合并闭环', {
    scopePaths: ['.github', 'src'],
    worktreeRoot,
    externalIssue: 'acme/widget#234',
  })
  if (!created.ok) throw new Error(created.error.detail)

  let capturedReviewHistory: unknown = null
  const piStageWorker = {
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
    run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
      const stage = input.stage
      if (stage === 'execute') {
        for (const [relPath, content] of Object.entries(options.files)) {
          const full = join(input.workspace_path, relPath)
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, content)
        }
        if (options.renameFiles !== undefined) {
          for (const pair of options.renameFiles) {
            const targetFull = join(input.workspace_path, pair.to)
            await mkdir(dirname(targetFull), { recursive: true })
            await git(input.workspace_path, 'mv', pair.from, pair.to)
          }
        }
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', 'feat: implement ticket change')
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 100,
              tokens_out: 50,
              cost_usd: 0.01,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'AUTHOR_SELF_REPORT_MUST_NOT_LEAK_TO_REVIEW',
              commit: sha,
            },
          },
        }
      }
      if (stage === 'verify') {
        const output = 'all local checks passed'
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 80,
              tokens_out: 30,
              cost_usd: 0.01,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'verified cleanly',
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
      if (stage === 'review') {
        if (input.model_profile_override !== undefined && options.failElevatedReview) {
          return {
            ok: false as const,
            error: makeError('HARNESS_UNAVAILABLE', '加审模型服务暂时不可用'),
            usage: {
              tokens_in: 0,
              tokens_out: 0,
              cost_usd: 0,
              cost_basis: 'billed' as const,
            },
          }
        }
        const snapshot = input.context.sections.find(
          (s) => s.source_kind === 'artifact' && s.id.startsWith('facts'),
        )?.content
        const parsedSnapshot = snapshot ? JSON.parse(snapshot) : {}
        capturedReviewHistory = parsedSnapshot.history
        const digest = await diffDigest(
          input.workspace_path,
          input.baseline_commit,
          input.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 90,
              tokens_out: 40,
              cost_usd: 0.01,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              obligation_verifications: fixtureReviewEvidence(input.context),
              status: 'completed' as const,
              summary: 'independent review passed with 0 open findings',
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
          usage: {
            tokens_in: 40,
            tokens_out: 20,
            cost_usd: 0.005,
            cost_basis: 'billed' as const,
          },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'ready for push_and_pr',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'T4 Zero-Touch Merge Fixture',
                pr_body: 'T4 Zero-Touch Merge Fixture body',
              },
            },
          },
        },
      }
    },
  }

  const claudeReviewWorker = {
    ...piStageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }

  const gateway = new FakeGitHubFullGateway()
  const worker: ManagedWorkflowWorker = {
    ...piStageWorker,
    ...(options.heterogeneousReview === false
      ? {}
      : {
          selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : piStageWorker),
        }),
    pullRequests: gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: {
          tokens_in: 50,
          tokens_out: 25,
          cost_usd: 0.005,
          cost_basis: 'billed' as const,
        },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-T4-1',
              title: 'Zero-Touch Merge Fixture',
              size: 'XS',
              depends_on: [],
              scope_paths: ['.github', 'src'],
              acceptance: ['checks and review pass cleanly'],
            },
          ],
        },
      },
    }),
  }

  // 推进 workflow 完成 plan -> execute -> verify -> review -> land -> WAITING_GATEWAY(push_and_pr)
  const workflowId = created.value
  for (let i = 0; i < 8; i++) {
    const step = await tickManagedWorkflow(worker, workflowId)
    if (!step.ok) throw new Error(`tick ${i} failed: ${step.error.detail}`)
    if (step.value?.status === 'PAUSED' || step.value?.status === 'FAILED') {
      throw new Error(`tick ${i} halted: ${step.value.status} ${step.value.error ?? ''}`)
    }
    if (step.value?.status === 'WAITING_GATEWAY') break
  }

  const taskRow = await asRole('keel_control', async (c) => {
    const r = await c.query<{ id: string }>(
      `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
      [workflowId],
    )
    return r.rows[0]
  })
  if (taskRow === undefined) throw new Error('missing ticket task')

  const pushDeps = {
    push: new GitCliPushGateway(null),
    pullRequests: gateway,
    pullRequestStates: gateway,
    pullRequestMerge: gateway,
    now: () => LATER,
  }
  const pushed = await runActionGatewayOnce(pushDeps)
  if (!pushed.ok || pushed.value?.status !== 'SUCCEEDED') {
    throw new Error(`push_and_pr failed: ${pushed.ok ? pushed.value?.error : pushed.error.detail}`)
  }
  gateway.headSha = gateway.createCalls[0]
    ? await git(
        (await getManagedTicket(taskRow.id)).ok
          ? ((await getManagedTicket(taskRow.id)) as { ok: true; value: { worktree_path: string } })
              .value.worktree_path
          : root,
        'rev-parse',
        'HEAD',
      )
    : ''

  const checked = await observeThenEvaluateDelivery(
    { checks: gateway, now: () => LATER },
    { pullRequestStates: gateway },
  )
  if (!checked.ok || checked.value?.status !== 'READY') {
    throw new Error(
      `check gateway failed: ${checked.ok ? checked.value?.error : checked.error.detail}`,
    )
  }

  return {
    base,
    root,
    remote,
    remoteUrl,
    repoId,
    policyId: policy.id,
    workflowId,
    taskId: taskRow.id,
    gateway,
    worker,
    actionDeps: pushDeps,
    getCapturedReviewHistory: () => capturedReviewHistory,
  }
}

describe('T4 独立评审门禁、红线降级与受控 merge_pr 网关', () => {
  it('未命中红线且异构独立 review 通过后，自动 merge_pr 删分支并归档写回 completed', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/feature.ts': 'export const zeroTouch = true\n' },
      heterogeneousReview: true,
    })

    // 1. 验证 review 只读上下文隔离（不含 execute 自报 summary/error）
    const reviewHistory = ctx.getCapturedReviewHistory() as Array<Record<string, unknown>>
    expect(Array.isArray(reviewHistory)).toBe(true)
    const executeEntry = reviewHistory.find((item) => item.stage === 'execute')
    expect(executeEntry).toBeDefined()
    expect('summary' in (executeEntry ?? {})).toBe(false)
    expect('error' in (executeEntry ?? {})).toBe(false)

    // 2. 精确检查结算后，合并判定通过红线检查并入队 merge_pr（task=MERGING）。
    const mergingTask = await getManagedTicket(ctx.taskId)
    expect(mergingTask.ok).toBe(true)
    if (!mergingTask.ok) return
    expect(mergingTask.value.status).toBe('MERGING')

    const reviewStage = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ evidence: { review_gate?: Record<string, unknown> } }>(
            `SELECT evidence FROM managed_ticket_stage WHERE task_id=$1 AND stage='review' AND status='SUCCEEDED' LIMIT 1`,
            [ctx.taskId],
          )
        ).rows[0],
    )
    expect(reviewStage?.evidence.review_gate).toMatchObject({
      reviewer_harness: 'claude-code',
      author_harness: 'pi',
      heterogeneous: true,
      open_findings: 0,
    })

    // 3. 运行 action-gateway 执行 merge_pr（签发 permit -> mergePullRequest -> deleteBranch -> MERGED）
    const merged = await runActionGatewayOnce(ctx.actionDeps)
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.value?.status).toBe('SUCCEEDED')
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.mergeCalls[0]).toMatchObject({
      prNumber: 42,
      mergeMethod: 'squash',
      expectedHeadSha: ctx.gateway.headSha,
    })
    expect(ctx.gateway.deletedBranches).toEqual([ctx.gateway.headBranch])

    const afterMerge = await getManagedTicket(ctx.taskId)
    expect(afterMerge.ok).toBe(true)
    if (!afterMerge.ok) return
    expect(afterMerge.value.status).toBe('MERGED')
    expect((afterMerge.value.handoff as Record<string, unknown>).merge_gate).toMatchObject({
      pr_number: 42,
      merge_sha: MERGE_SHA,
      merge_method: 'squash',
      branch_deleted: true,
    })

    // 4. 驱动 workflow 归档：校验远端已合并 + merge_pr outbox -> DONE + ARCHIVED + issue writeback
    const archived = await tickManagedWorkflow(ctx.worker, ctx.workflowId)
    expect(archived.ok).toBe(true)
    if (!archived.ok) return
    expect(archived.value?.status).toBe('DONE')

    const finalTask = await getManagedTicket(ctx.taskId)
    expect(finalTask.ok).toBe(true)
    if (!finalTask.ok) return
    expect(finalTask.value.status).toBe('DONE')

    const delivery = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ event_name: string; close_reason: string | null; body: string }>(
            `SELECT event_name, close_reason, body
           FROM issue_delivery
           WHERE managed_workflow_id=$1 AND event_name='merged'
           LIMIT 1`,
            [ctx.workflowId],
          )
        ).rows[0],
    )
    expect(delivery).toBeDefined()
    expect(delivery?.close_reason).toBe('completed')
    expect(delivery?.body).toContain(MERGE_SHA.slice(0, 7))
  })

  it('命中默认 protected_paths 时降级为 PR_READY + WAITING_HUMAN，绝不入队 merge_pr', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { '.github/workflows/ci.yml': 'name: ci\n' },
      protectedPaths: null,
    })

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('WAITING_HUMAN')
    expect(task.value.last_error).toContain('REDLINE_DOWNGRADE')
    expect((task.value.handoff as Record<string, unknown>).redline_downgrade).toMatchObject({
      triggered: true,
      downgraded_to: 'PR_READY',
      matched_files: ['.github/workflows/ci.yml'],
    })

    const mergeIntents = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ count: string }>(
            `SELECT count(*) AS count FROM managed_action_intent
           WHERE task_id=$1 AND action='merge_pr'`,
            [ctx.taskId],
          )
        ).rows[0],
    )
    expect(Number(mergeIntents?.count)).toBe(0)
    expect(ctx.gateway.mergeCalls).toHaveLength(0)
  })

  it('改动文件数超过 max_auto_merge_files 上限时降级为 WAITING_HUMAN', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: {
        'src/a.ts': 'export const a = 1\n',
        'src/b.ts': 'export const b = 2\n',
        'src/c.ts': 'export const c = 3\n',
      },
      protectedPaths: [],
      maxAutoMergeFiles: 2,
    })

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('WAITING_HUMAN')
    expect(task.value.last_error).toContain('REDLINE_DOWNGRADE')
    expect((task.value.handoff as Record<string, unknown>).redline_downgrade).toMatchObject({
      triggered: true,
      file_count: 3,
    })
  })

  it('#589 合并适配器缺失属于合并技术 PAUSED，不产生远端写或决议', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/no-adapter.ts': 'export const value = 1\n' },
    })
    const attemptPr = vi.fn(async () => {
      throw new Error('a merge must not call create PR')
    })
    const result = await runActionGatewayOnce({
      push: ctx.actionDeps.push,
      pullRequests: { createPullRequest: attemptPr },
      now: ctx.actionDeps.now,
    })
    expect(result).toMatchObject({
      ok: true,
      value: { status: 'BLOCKED', error: expect.stringContaining('PullRequestMergeGateway') },
    })
    expect(await getManagedTicket(ctx.taskId)).toMatchObject({
      ok: true,
      value: {
        status: 'PAUSED',
        pending_decision_id: null,
        last_error: expect.stringContaining('ACTION_BLOCKED'),
      },
    })
    expect(ctx.gateway.mergeCalls).toEqual([])
    expect(attemptPr).not.toHaveBeenCalled()
  })

  it('409 SHA 冲突时结算为 FAILED + PAUSED，不会错误置为 MERGED', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/conflict.ts': 'export const c = 1\n' },
    })
    ctx.gateway.nextMergeError = makeError('CONFLICT', 'Head branch was modified')

    const res = await runActionGatewayOnce(ctx.actionDeps)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value?.status).toBe('FAILED')

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('PAUSED')
    expect(task.value.last_error).toContain('ACTION_FAILED')
    // 已经实际签过许可并尝试远端写入；换 CI 证据不构成第二次发送权。
    const original = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<EnqueueMergeActionInput>(
            "SELECT * FROM managed_action_intent WHERE task_id=$1 AND action='merge_pr'",
            [ctx.taskId],
          )
        ).rows[0],
    )
    if (!original) throw new Error('fixture has no original merge intent')
    await expect(
      asRole('keel_control', (c) =>
        enqueueMergeActionIntent(c, {
          ...original,
          check_evidence_digest: 'f'.repeat(64),
          created_at: new Date().toISOString(),
        }),
      ),
    ).rejects.toMatchObject({ kind: 'STALE_EVIDENCE' })
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
  })

  it('mergeableState=behind 时在隔离 worktree 同步基线并退回 verify 重跑', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/feature.ts': 'export const behind = false\n' },
    })
    // 推进远端 bare repo 的 main 分支，使工作区分支真实落后
    const other = await mkdtemp(join(tmpdir(), 'keel-t4-upstream-'))
    await run('git', ['clone', '--branch', 'main', ctx.remote, other])
    await git(other, 'config', 'user.name', 'Upstream Author')
    await git(other, 'config', 'user.email', 'upstream@example.test')
    await writeFile(join(other, 'UPSTREAM.md'), '# upstream\n')
    await git(other, 'add', '-A')
    await git(other, 'commit', '-m', 'upstream advance')
    const upstreamSha = await git(other, 'rev-parse', 'HEAD')
    await git(other, 'push', 'origin', 'HEAD:main')

    ctx.gateway.mergeableState = 'behind'
    const res = await runActionGatewayOnce(ctx.actionDeps)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value?.status).toBe('FAILED')
    expect(ctx.gateway.mergeCalls).toHaveLength(0)

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('READY')
    expect(task.value.current_stage).toBe('verify')
    const currentHead = await git(task.value.worktree_path, 'rev-parse', 'HEAD')
    expect(currentHead).not.toBe(ctx.gateway.headSha)
    expect((task.value.handoff as Record<string, unknown>).merge_sync).toMatchObject({
      count: 1,
      base_sha: upstreamSha,
      synced_head_sha: currentHead,
      conflict: false,
    })
  })

  it('#589 孤立 MERGING 消费同一合并回执，不等于 push 补投影', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/orphan-merge.ts': 'export const orphanMerge = true\n' },
      heterogeneousReview: true,
    })
    onTestFinished(() => rm(ctx.base, { recursive: true, force: true }))
    const settled = await runActionGatewayOnce(ctx.actionDeps)
    if (!settled.ok || settled.value === null) throw new Error('本地合并夹具未生成回执')
    expect(settled.value).toMatchObject({ taskId: ctx.taskId, status: 'SUCCEEDED' })
    const original = await getManagedTicket(ctx.taskId)
    if (!original.ok) throw original.error
    expect(original.value).toMatchObject({
      status: 'MERGED',
      handoff: {
        merge_gate: { pr_number: 42, head_sha: ctx.gateway.headSha, merge_sha: MERGE_SHA },
      },
    })
    const sourceOutboxId = settled.value.outboxId
    const receipt = await getActionOutbox(sourceOutboxId)
    if (receipt === null) throw new Error('合并夹具回执未持久化')
    expect(receipt).toMatchObject({
      status: 'SUCCEEDED',
      result: { merge: { pr_number: 42, head_sha: ctx.gateway.headSha, merge_sha: MERGE_SHA } },
    })
    expect(ctx.gateway.createCalls).toHaveLength(1)
    expect(ctx.gateway.mergeCalls).toHaveLength(1)

    const remoteRead = vi.spyOn(ctx.gateway, 'getPullRequest')
    const now = '2026-11-11T00:20:00.000Z'
    const controls = [
      { withGate: true, withReceipt: true, expected: 'MERGED' },
      { withGate: false, withReceipt: true, expected: 'PAUSED' },
      { withGate: true, withReceipt: false, expected: 'PAUSED' },
    ] as const
    for (const { withGate, withReceipt, expected } of controls) {
      const taskId = randomUUID()
      const intentId = randomUUID()
      const outboxId = randomUUID()
      // 只导入旧任务投影和同头回执到独立夹具，不倒写终态、不复制许可、不假称原子写入曾崩溃。
      await asOwner(async (c) => {
        const projected = await c.query(
          `INSERT INTO managed_ticket_task(
             id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,
             current_stage,status,completion_target,handoff,created_at,updated_at
           )
           SELECT $1::uuid,repo_id,package_digest,'orphan-' || $1::uuid::text,ticket_title,baseline_commit,
                  worktree_path,current_stage,'MERGING',completion_target,
                  CASE WHEN $3::boolean THEN handoff ELSE handoff - 'merge_gate' END,$4,$4
           FROM managed_ticket_task WHERE id=$2 AND status='MERGED'`,
          [taskId, ctx.taskId, withGate, LATER],
        )
        expect(projected.rowCount).toBe(1)
        if (!withReceipt) return
        const imported = await c.query(
          `INSERT INTO managed_action_intent(
             id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
             head_sha,diff_digest,environment,reversibility,affected_resources,pr_title,pr_body,
             idempotency_key,pr_number,merge_method,review_evidence_digest,check_evidence_digest
           )
           SELECT $1::uuid,$2,i.project_id,i.repo_id,i.action,i.remote_url,i.base_branch,i.head_branch,
                  i.head_sha,i.diff_digest,i.environment,i.reversibility,i.affected_resources,
                  i.pr_title,i.pr_body,'orphan-' || $1::uuid::text,i.pr_number,i.merge_method,
                  i.review_evidence_digest,i.check_evidence_digest
           FROM managed_action_intent i JOIN managed_action_outbox o ON o.action_intent_id=i.id
           WHERE o.id=$3 AND i.task_id=$4 AND i.action='merge_pr' AND o.status='SUCCEEDED'`,
          [intentId, taskId, sourceOutboxId, ctx.taskId],
        )
        expect(imported.rowCount).toBe(1)
        const importedReceipt = await c.query(
          `INSERT INTO managed_action_outbox(
             id,action_intent_id,status,remote_kind,remote_id,remote_url,result,created_at,updated_at
           )
           SELECT $1,$2,status,remote_kind,remote_id,remote_url,result,$4,$4
           FROM managed_action_outbox WHERE id=$3 AND status='SUCCEEDED'`,
          [outboxId, intentId, sourceOutboxId, LATER],
        )
        expect(importedReceipt.rowCount).toBe(1)
      })

      const before = await getActionOutbox(outboxId)
      if (withReceipt) {
        expect(before).toMatchObject({
          status: 'SUCCEEDED',
          permit_id: null,
          result: receipt.result,
        })
      } else {
        expect(before).toBeNull()
      }
      const deps = { now: () => now, pullRequestStates: ctx.gateway, actionDeps: ctx.actionDeps }
      const action = await tickTianwenSupervisor(deps, { taskId })
      expect(action).toMatchObject({
        ok: true,
        value: {
          taskId,
          status: expected,
          action: expected === 'MERGED' ? 'sync_orphaned_gateway_merged' : 'pause_orphaned_gateway',
        },
      })
      const advanced = await getManagedTicket(taskId)
      if (!advanced.ok) throw advanced.error
      expect(advanced.value).toMatchObject({
        status: expected,
        control_generation: 1,
        lease_token: null,
      })
      if (expected === 'MERGED') {
        expect(advanced.value.last_error).toBeNull()
        expect(advanced.value.handoff).toEqual(original.value.handoff)
        expect(await tickTianwenSupervisor(deps, { taskId })).toEqual(ok(null))
      } else {
        expect(advanced.value.last_error).toMatch(/^ORPHANED_GATEWAY_WAIT:/)
      }
      expect(await getActionOutbox(outboxId)).toEqual(before)
    }
    expect(remoteRead).not.toHaveBeenCalled()
    expect(ctx.gateway.createCalls).toHaveLength(1)
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.deletedBranches).toEqual([ctx.gateway.headBranch])
  })

  it('撤销授权策略或人工暂停任务后，gateway 拦停且不调用远端合并', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/auth.ts': 'export const ok = true\n' },
    })

    const revoked = await revokeDelegationPolicy(
      ctx.policyId,
      'owner-test',
      'security freeze',
      LATER,
    )
    expect(revoked.ok).toBe(true)

    const blocked = await runActionGatewayOnce(ctx.actionDeps)
    expect(blocked.ok).toBe(true)
    if (!blocked.ok) return
    expect(blocked.value?.status).toBe('BLOCKED')
    expect(ctx.gateway.mergeCalls).toHaveLength(0)

    // 另一独立任务：验证 MERGING 状态允许人工 pauseManagedTicket
    const ctx2 = await setupZeroTouchWorkflow({
      files: { 'src/pause.ts': 'export const p = 1\n' },
    })
    const paused = await pauseManagedTicket(ctx2.taskId, 'manual pause before merge', LATER)
    expect(paused.ok).toBe(true)
    if (!paused.ok) return
    expect(paused.value.status).toBe('PAUSED')
    expect(paused.value.blockedOutboxIds).toHaveLength(1)
  })

  it.each([
    { revoke: false, expectedStatus: 'MERGED' },
    { revoke: true, expectedStatus: 'PAUSED' },
  ])(
    'UNCERTAIN 回查只核销已合并结果，不清理分支（撤权=$revoke）',
    async ({ revoke, expectedStatus }) => {
      const ctx = await setupZeroTouchWorkflow({
        files: { 'src/uncertain.ts': 'export const u = true\n' },
      })
      ctx.gateway.nextMergeError = makeError('HARNESS_UNAVAILABLE', 'GitHub API timeout')

      const first = await runActionGatewayOnce(ctx.actionDeps)
      if (!first.ok) throw new Error(first.error.detail)
      if (first.value === null) throw new Error('缺少 merge_pr outbox')
      expect(first.value.status).toBe('UNCERTAIN')
      expect(ctx.gateway.mergeCalls).toHaveLength(1)

      // 模拟已合并但回执丢失；旧清理意图仍在，但对账不能产生新外部动作。
      ctx.gateway.merged = true
      ctx.gateway.mergeSha = MERGE_SHA
      expect(ctx.gateway.deletedBranches).toEqual([])
      if (revoke) {
        expect(
          await revokeDelegationPolicy(ctx.policyId, 'owner-test', 'synthetic freeze', LATER),
        ).toEqual(ok(undefined))
      }

      const reconciled = await reconcileAction(first.value.outboxId, ctx.actionDeps)
      expect(reconciled).toMatchObject({ ok: true, value: { status: 'SUCCEEDED', prNumber: 42 } })
      expect(ctx.gateway.mergeCalls).toHaveLength(1)
      expect(ctx.gateway.deletedBranches).toEqual([])
      expect(await getActionOutbox(first.value.outboxId)).toMatchObject({
        status: 'SUCCEEDED',
        attempts: 1,
        result: { reconciled: true, merge: { merge_sha: MERGE_SHA, branch_deleted: false } },
      })
      expect(await getManagedTicket(ctx.taskId)).toMatchObject({
        ok: true,
        value: {
          status: expectedStatus,
          handoff: {
            merge_gate: { merge_sha: MERGE_SHA, branch_deleted: false, reconciled: true },
            ...(revoke ? { external_action_completed: true } : {}),
          },
        },
      })
    },
  )

  it('merge_pr 在 EXECUTING 期间崩溃且租约过期后，首轮对账将 EXPIRED 许可核销为 CONSUMED 并收口 MERGED（零重复合并）', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/crash-merge.ts': 'export const crashedMerge = true\n' },
    })

    // 正常领取 merge_pr outbox、签发 permit 并进入 EXECUTING
    const claimed = await claimActionOutbox(LATER)
    if (claimed === null) throw new Error('expected merge_pr outbox claim')
    expect(claimed.intent.action).toBe('merge_pr')
    const policies = await listDelegationPolicies(claimed.intent.project_id)
    const auth = authorizeAction(
      {
        project_id: claimed.intent.project_id,
        action: claimed.intent.action,
        environment: claimed.intent.environment,
        reversibility: claimed.intent.reversibility,
        affected_resources: claimed.intent.affected_resources,
        attempts: claimed.outbox.attempts,
        available_evidence: ['checks', 'diff', 'review', 'verify'],
        now: LATER,
      },
      policies,
    )
    if (!auth.ok) throw new Error(auth.reason)
    const permit = await issuePermit(claimed, auth, LATER)
    const executing = await markActionExecuting(claimed, permit, LATER, 'legacy_direct')
    if (!executing.ok) throw executing.error

    // 模拟远端合并已经成功，但本地进程在落账前崩溃，随后执行租约过期
    ctx.gateway.merged = true
    ctx.gateway.mergeSha = MERGE_SHA
    await asRole('keel_control', (c) =>
      c.query(
        "UPDATE managed_action_outbox SET lease_until='2026-11-11T00:05:00.000Z' WHERE id=$1",
        [claimed.outbox.id],
      ),
    )

    const reconcileAt = '2026-11-11T00:06:00.000Z'
    const report = await reconcileUncertainActionsDetailed({
      ...ctx.actionDeps,
      now: () => reconcileAt,
    })
    expect(report.ok).toBe(true)
    if (!report.ok) throw report.error
    expect(report.value.results).toMatchObject([
      { outboxId: claimed.outbox.id, status: 'SUCCEEDED', prNumber: 42 },
    ])
    expect(ctx.gateway.mergeCalls).toHaveLength(0)
    expect(ctx.gateway.deletedBranches).toEqual([])
    expect(await getActionOutbox(claimed.outbox.id)).toMatchObject({
      status: 'SUCCEEDED',
      result: { reconciled: true, merge: { merge_sha: MERGE_SHA, branch_deleted: false } },
    })
    expect(await getExecutionPermit(permit.id)).toMatchObject({ status: 'CONSUMED' })
    expect(await getManagedTicket(ctx.taskId)).toMatchObject({
      ok: true,
      value: { status: 'MERGED' },
    })
    expect(await getActiveMergeQueueSlot(ctx.repoId, 'main', reconcileAt)).toBeNull()
  })

  it.each([
    { label: '目标明确匹配', actualBase: 'main', reader: true, status: 'SUCCEEDED' },
    { label: '同 head 但目标已变', actualBase: 'another-target', reader: true, status: 'FAILED' },
    { label: '缺少目标分支', actualBase: undefined, reader: true, status: 'UNCERTAIN' },
    { label: '没有 PR 读取器', actualBase: undefined, reader: false, status: 'UNCERTAIN' },
  ] as const)('#590 直合发送前按当前目标分支守住旧意图（$label）', async (arm) => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/merge-target.ts': 'export const target = 1\n' },
    })
    let deps: ManagedActionGatewayDeps = ctx.actionDeps
    if (arm.reader) {
      const read = ctx.gateway.getPullRequest.bind(ctx.gateway)
      vi.spyOn(ctx.gateway, 'getPullRequest').mockImplementation(async (input) => {
        const pr = await read(input)
        if (!pr.ok) return pr
        const { baseBranch, ...withoutBase } = pr.value
        if (baseBranch !== 'main') throw new Error('夹具未绑定期望目标分支')
        return ok(
          arm.actualBase === undefined
            ? withoutBase
            : { ...withoutBase, baseBranch: arm.actualBase },
        )
      })
    } else {
      deps = {
        push: ctx.actionDeps.push,
        pullRequests: { createPullRequest: ctx.gateway.createPullRequest.bind(ctx.gateway) },
        pullRequestMerge: ctx.gateway,
        now: () => LATER,
      }
    }
    const observed = await runActionGatewayOnce(deps)
    if (!observed.ok || observed.value === null) throw new Error('缺少合并动作回执')
    expect(observed.value.status).toBe(arm.status)
    const outbox = await getActionOutbox(observed.value.outboxId)
    expect(outbox?.status).toBe(arm.status)
    if (arm.status === 'SUCCEEDED') {
      expect(ctx.gateway.mergeCalls).toMatchObject([
        { prNumber: 42, expectedHeadSha: ctx.gateway.headSha },
      ])
      expect(outbox?.result).toMatchObject({ merge: { merge_sha: MERGE_SHA } })
    } else {
      expect(ctx.gateway.mergeCalls).toEqual([])
      expect(ctx.gateway.deletedBranches).toEqual([])
      expect(outbox?.last_error).toContain('目标分支')
      expect(outbox?.result).not.toHaveProperty('merge')
      expect(await getManagedTicket(ctx.taskId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED', pending_decision_id: null },
      })
    }
  })

  it.each([
    { actualBase: undefined, status: 'UNCERTAIN' },
    { actualBase: 'another-target', status: 'FAILED' },
    { actualBase: 'main', status: 'PENDING' },
  ] as const)('#590 同 head 回查只按匹配目标重排，结果为 $status', async (arm) => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/reconcile-target.ts': 'export const target = 1\n' },
    })
    const read = ctx.gateway.getPullRequest.bind(ctx.gateway)
    let actualBase: string | undefined
    const lookup = vi.spyOn(ctx.gateway, 'getPullRequest').mockImplementation(async (input) => {
      const pr = await read(input)
      if (!pr.ok) return pr
      const { baseBranch, ...withoutBase } = pr.value
      if (baseBranch !== 'main') throw new Error('夹具未绑定期望目标分支')
      return ok(actualBase === undefined ? withoutBase : { ...withoutBase, baseBranch: actualBase })
    })
    const started = await runActionGatewayOnce(ctx.actionDeps)
    if (!started.ok || started.value === null) throw new Error('缺少合并动作回执')
    expect(started.value.status).toBe('UNCERTAIN')
    expect(ctx.gateway.mergeCalls).toEqual([])

    actualBase = arm.actualBase
    const dueAt = '2026-11-11T00:04:00.000Z'
    const reconcileDeps = { ...ctx.actionDeps, now: () => dueAt }
    expect(await reconcileUncertainActions(reconcileDeps)).toMatchObject({
      ok: true,
      value: [{ outboxId: started.value.outboxId, status: arm.status }],
    })
    expect(ctx.gateway.mergeCalls).toEqual([])
    expect(ctx.gateway.deletedBranches).toEqual([])
    const settled = await getActionOutbox(started.value.outboxId)
    expect(settled?.status).toBe(arm.status)
    expect(settled?.attempts).toBe(1)
    if (arm.status === 'UNCERTAIN') {
      expect(settled?.next_attempt_at).toBe('2026-11-11T00:05:00.000Z')
      const readCount = lookup.mock.calls.length
      expect(await reconcileUncertainActions(reconcileDeps)).toEqual(ok([]))
      expect(lookup).toHaveBeenCalledTimes(readCount)
    }
    if (arm.status === 'PENDING') {
      if (!settled?.permit_id) throw new Error('缺少旧尝试的许可记录')
      const oldPermit = settled.permit_id
      expect(await runActionGatewayOnce(reconcileDeps)).toMatchObject({
        ok: true,
        value: { outboxId: started.value.outboxId, status: 'SUCCEEDED' },
      })
      const delivered = await getActionOutbox(started.value.outboxId)
      expect(delivered?.permit_id).not.toBe(oldPermit)
      expect(delivered?.fence).toBeGreaterThan(settled.fence)
      expect(ctx.gateway.mergeCalls).toHaveLength(1)
    }
  })

  it.each([
    { afterFailedWrite: false, status: 'SUCCEEDED' },
    { afterFailedWrite: false, status: 'FAILED' },
    { afterFailedWrite: false, status: 'UNCERTAIN' },
    { afterFailedWrite: true, status: 'SUCCEEDED' },
    { afterFailedWrite: true, status: 'FAILED' },
    { afterFailedWrite: true, status: 'UNCERTAIN' },
  ] as const)(
    '#592 执行中区分可核销、明确反证和未知（已有写入调用=$afterFailedWrite，结算=$status）',
    async ({ afterFailedWrite, status }) => {
      const ctx = await setupZeroTouchWorkflow({
        files: { 'src/receipt.ts': 'export const r = true\n' },
      })
      const before = await ctx.gateway.getPullRequest({
        repoId: ctx.repoId,
        remoteUrl: ctx.remoteUrl,
        number: ctx.gateway.prNumber,
      })
      if (!before.ok) throw new Error(before.error.detail)
      const exact: PullRequestState = {
        ...before.value,
        state: 'closed',
        merged: true,
        mergedAt: LATER,
        mergeSha: MERGE_SHA,
      }
      const observed: PullRequestState =
        status === 'SUCCEEDED'
          ? exact
          : status === 'FAILED'
            ? { ...exact, headSha: '8'.repeat(40) }
            : { ...exact, headSha: null, baseBranch: 'another-target' }
      const lookup = vi.spyOn(ctx.gateway, 'getPullRequest')
      if (afterFailedWrite) {
        lookup.mockResolvedValueOnce(before)
        ctx.gateway.nextMergeError = makeError('HARNESS_UNAVAILABLE', '合成合并回执丢失')
      }
      lookup.mockResolvedValueOnce(ok(observed))
      const result = await runActionGatewayOnce(ctx.actionDeps)
      if (!result.ok) throw new Error(result.error.detail)
      if (result.value === null) throw new Error('缺少 merge_pr outbox')
      expect(result.value.status).toBe(status)
      expect(ctx.gateway.mergeCalls).toHaveLength(afterFailedWrite ? 1 : 0)
      expect(ctx.gateway.deletedBranches).toEqual([])
      expect(await getManagedTicket(ctx.taskId)).toMatchObject({
        ok: true,
        value: { status: status === 'SUCCEEDED' ? 'MERGED' : 'PAUSED' },
      })
      const persisted = await getActionOutbox(result.value.outboxId)
      expect(persisted?.status).toBe(status)
      if (status === 'SUCCEEDED') {
        expect(persisted?.result).toMatchObject({
          merge: { merge_sha: MERGE_SHA, branch_deleted: false },
        })
      } else if (status === 'FAILED') {
        expect(persisted?.last_error).toContain('与意图')
      }
    },
  )

  it('#592 失败写入后读到无法绑定的回执保持未知，不启动其他远端动作', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/bad-receipt.ts': 'export const r = false\n' },
    })
    const before = await ctx.gateway.getPullRequest({
      repoId: ctx.repoId,
      remoteUrl: ctx.remoteUrl,
      number: ctx.gateway.prNumber,
    })
    if (!before.ok) throw new Error(before.error.detail)
    vi.spyOn(ctx.gateway, 'getPullRequest')
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(err(makeError('PROTOCOL_ERROR', '合并回执未绑定预期仓库及 PR')))
    ctx.gateway.nextMergeError = makeError('CONFLICT', 'synthetic earlier merge conflict')
    expect(await runActionGatewayOnce(ctx.actionDeps)).toMatchObject({
      ok: true,
      value: {
        status: 'UNCERTAIN',
        error: expect.stringContaining('未绑定预期仓库'),
      },
    })
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.deletedBranches).toEqual([])
  })

  it('#592 只读回查可确定同一 PR 合并了另一个 head，不归档或清理', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/other-head.ts': 'export const x = true\n' },
    })
    ctx.gateway.nextMergeError = makeError('HARNESS_UNAVAILABLE', 'synthetic lost merge response')
    const attempted = await runActionGatewayOnce(ctx.actionDeps)
    if (!attempted.ok) throw new Error(attempted.error.detail)
    if (attempted.value === null) throw new Error('缺少 merge_pr outbox')
    const { outboxId } = attempted.value
    expect(attempted.value.status).toBe('UNCERTAIN')
    const before = await ctx.gateway.getPullRequest({
      repoId: ctx.repoId,
      remoteUrl: ctx.remoteUrl,
      number: ctx.gateway.prNumber,
    })
    if (!before.ok) throw new Error(before.error.detail)
    const observedHead = '8'.repeat(40)
    vi.spyOn(ctx.gateway, 'getPullRequest').mockResolvedValueOnce(
      ok({
        ...before.value,
        state: 'closed',
        merged: true,
        mergedAt: LATER,
        closedAt: LATER,
        mergeSha: MERGE_SHA,
        headSha: observedHead,
      }),
    )
    expect(await reconcileAction(outboxId, ctx.actionDeps)).toMatchObject({
      ok: true,
      value: { status: 'FAILED', error: expect.stringContaining(observedHead) },
    })
    expect(await getActionOutbox(outboxId)).toMatchObject({
      status: 'FAILED',
      attempts: 1,
      last_error: expect.stringContaining('与意图'),
    })
    expect(await getManagedTicket(ctx.taskId)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED' },
    })
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.deletedBranches).toEqual([])
  })

  it('#592 不完整或身份不匹配的合并回执不结算；精确回查后只结算一次', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/exact-merge.ts': 'export const x = true\n' },
    })
    ctx.gateway.nextMergeError = makeError('HARNESS_UNAVAILABLE', 'synthetic lost merge response')
    const attempted = await runActionGatewayOnce(ctx.actionDeps)
    if (!attempted.ok) throw new Error(attempted.error.detail)
    if (attempted.value === null) throw new Error('缺少 merge_pr outbox')
    const { outboxId } = attempted.value
    expect(attempted.value.status).toBe('UNCERTAIN')
    const previous = await getActionOutbox(outboxId)
    expect(previous?.status).toBe('UNCERTAIN')
    const withoutBase: PullRequestState = {
      number: ctx.gateway.prNumber,
      url: ctx.gateway.prUrl,
      state: 'closed',
      merged: true,
      mergedAt: LATER,
      mergeSha: MERGE_SHA,
      closedAt: LATER,
      headSha: ctx.gateway.headSha,
    }
    const exact = { ...withoutBase, baseBranch: 'main' }
    const unproven: readonly PullRequestState[] = [
      withoutBase,
      { ...exact, headSha: null },
      { ...exact, headSha: 'bad' },
      { ...exact, headSha: '8'.repeat(40), baseBranch: 'release' },
      { ...exact, number: exact.number + 1 },
      { ...exact, baseBranch: 'release' },
      { ...exact, mergeSha: null },
      { ...exact, merged: true, state: 'open', mergeSha: null },
    ]
    const lookup = vi.spyOn(ctx.gateway, 'getPullRequest')
    for (const observed of unproven) {
      lookup.mockResolvedValueOnce(ok(observed))
      expect(await reconcileAction(outboxId, ctx.actionDeps)).toMatchObject({
        ok: true,
        value: { status: 'UNCERTAIN', error: expect.stringContaining('不能证明本次动作') },
      })
      expect(await getActionOutbox(outboxId)).toEqual(previous)
      expect(await getManagedTicket(ctx.taskId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED' },
      })
    }
    lookup.mockResolvedValueOnce(ok(exact))
    expect(await reconcileAction(outboxId, ctx.actionDeps)).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED', prNumber: exact.number },
    })
    expect(await reconcileAction(outboxId, ctx.actionDeps)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.deletedBranches).toEqual([])
    expect(await getManagedTicket(ctx.taskId)).toMatchObject({
      ok: true,
      value: { status: 'MERGED', handoff: { merge_gate: { head_sha: exact.headSha } } },
    })
  })
})

describe('T1 可选加审档（elevated_review）与改名/重读门禁', () => {
  it('elevated_review=off 时命中 elevated_paths 的改动按普通改动自动合，on 时需加审通过才自动合', async () => {
    const offCtx = await setupZeroTouchWorkflow({
      files: { 'src/auth/login.ts': 'export const ok = true\n' },
      elevatedReview: 'off',
      elevatedPaths: ['src/auth/**'],
      elevatedReviewProfile: 'strong-reviewer',
      elevatedReviewPasses: 2,
    })
    const offRes = await runActionGatewayOnce(offCtx.actionDeps)
    expect(offRes.ok).toBe(true)
    if (!offRes.ok) return
    expect(offRes.value?.status).toBe('SUCCEEDED')
    expect(offCtx.gateway.mergeCalls).toHaveLength(1)

    const onCtx = await setupZeroTouchWorkflow({
      files: { 'src/auth/login.ts': 'export const ok = true\n' },
      elevatedReview: 'on',
      elevatedPaths: ['src/auth/**'],
      elevatedReviewProfile: 'strong-reviewer',
      elevatedReviewPasses: 2,
    })
    const onRes = await runActionGatewayOnce(onCtx.actionDeps)
    expect(onRes.ok).toBe(true)
    if (!onRes.ok) return
    expect(onRes.value?.status).toBe('SUCCEEDED')
    expect(onCtx.gateway.mergeCalls).toHaveLength(1)
  })

  it('#589 同一敏感变更区分未配置、加审不可用与当前加审通过', async () => {
    const inputs = {
      targetAutonomyPreset: 'high_autonomy' as const,
      prevProtectedPaths: null,
      prevElevatedMode: null,
      prevElevatedPaths: null,
      prevElevatedProfile: null,
      explicitProtectedPaths: undefined,
      explicitElevatedMode: undefined,
      explicitElevatedPaths: undefined,
      explicitElevatedProfile: undefined,
      effectivePasses: 1,
    }
    const resolvedNoProfile = resolveHighAutonomySensitiveGovernance(inputs)
    const resolvedProfile = resolveHighAutonomySensitiveGovernance({
      ...inputs,
      explicitElevatedProfile: 'synthetic-profile',
    })
    if (!resolvedProfile.ok || !resolvedNoProfile.ok)
      throw new Error('夹具必须由实际仓库策略解析器生成')
    const runPair = (state: typeof resolvedProfile.value, failElevatedReview = false) =>
      setupZeroTouchWorkflow({
        files: { '.github/workflows/fixture.yml': 'name: local synthetic fixture\n' },
        autonomyPreset: 'high_autonomy',
        protectedPaths: state.protectedPaths,
        elevatedReview: state.elevatedPolicy.mode,
        elevatedPaths: state.elevatedPolicy.paths,
        elevatedReviewProfile: state.elevatedPolicy.profile,
        elevatedReviewPasses: state.elevatedPolicy.passes,
        failElevatedReview,
      })
    const noProfile = await runPair(resolvedNoProfile.value)
    const without = await getManagedTicket(noProfile.taskId)
    expect(without).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', last_error: expect.stringContaining('REDLINE_DOWNGRADE') },
    })
    expect(noProfile.gateway.mergeCalls).toHaveLength(0)

    const profileUnavailable = await runPair(resolvedProfile.value, true)
    const unavailable = await getManagedTicket(profileUnavailable.taskId)
    expect(unavailable).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', last_error: expect.stringContaining('ELEVATED_DOWNGRADE') },
    })
    expect(profileUnavailable.gateway.mergeCalls).toHaveLength(0)

    const valid = await runPair(resolvedProfile.value)
    expect(await getManagedTicket(valid.taskId)).toMatchObject({
      ok: true,
      value: { status: 'MERGING' },
    })
    expect(await runActionGatewayOnce(valid.actionDeps)).toMatchObject({
      ok: true,
      value: { taskId: valid.taskId, status: 'SUCCEEDED' },
    })
    expect(valid.gateway.mergeCalls).toEqual([
      expect.objectContaining({ expectedHeadSha: valid.gateway.headSha }),
    ])
  })

  it('#589 独立 review 的当前提交绑定不能沿用至另一提交', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/current.ts': 'export const v = 1\n' },
    })
    const task = await getManagedTicket(ctx.taskId)
    if (!task.ok) throw new Error(task.error.detail)
    const { worktree_path: worktree, baseline_commit: base } = task.value
    const reviewAt = async (head: string) => {
      const diff = await diffDigest(worktree, base, head)
      if (!diff.ok) throw new Error(diff.error.detail)
      return asRole('keel_control', (c) =>
        findQualifyingReviewStage(c, ctx.taskId, head, diff.value),
      )
    }
    const current = await git(worktree, 'rev-parse', 'HEAD')
    expect(current).toBe(ctx.gateway.headSha)
    expect(await reviewAt(current)).toMatchObject({ ok: true })

    await writeFile(join(worktree, 'src/current.ts'), 'export const v = 2\n')
    await git(worktree, 'add', 'src/current.ts')
    await git(worktree, 'commit', '-m', 'test: update synthetic candidate')
    const next = await git(worktree, 'rev-parse', 'HEAD')
    expect(next).not.toBe(current)
    expect(await reviewAt(next)).toMatchObject({ ok: false, error: { kind: 'STALE_EVIDENCE' } })
  })

  it('加审不可用时照常开 PR 跑检查，在 merge_pr 门禁降级为 PR_READY + WAITING_HUMAN', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/auth/guard.ts': 'export const strict = true\n' },
      elevatedReview: 'on',
      elevatedPaths: ['src/auth/**'],
      elevatedReviewProfile: 'strong-reviewer',
      elevatedReviewPasses: 1,
      failElevatedReview: true,
    })
    expect(ctx.gateway.createCalls).toHaveLength(1)
    expect(ctx.gateway.mergeCalls).toHaveLength(0)

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('WAITING_HUMAN')
    expect(task.value.last_error).toContain('ELEVATED_DOWNGRADE')
    expect((task.value.handoff as Record<string, unknown>).elevated_review_downgrade).toMatchObject(
      {
        triggered: true,
        downgraded_to: 'PR_READY',
        matched_files: ['src/auth/guard.ts'],
      },
    )
  })

  it('签发 ExecutionPermit 前重读仓库配置：中途开启加审或收紧路径将拦截缺证据任务', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/auth/token.ts': 'export const v = 1\n' },
      elevatedReview: 'off',
    })
    // 在 merge_pr 队列已入队、尚未签发 ExecutionPermit 前，仓库管理员中途开启加审
    await asOwner((c) =>
      c.query(
        `UPDATE repo
         SET elevated_review='on', elevated_paths=$2::jsonb,
             elevated_review_profile='strong-reviewer', elevated_review_passes=1
         WHERE id=$1`,
        [ctx.repoId, JSON.stringify(['src/auth/**'])],
      ),
    )

    const res = await runActionGatewayOnce(ctx.actionDeps)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value?.status).toBe('BLOCKED')
    expect(ctx.gateway.mergeCalls).toHaveLength(0)

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.status).toBe('WAITING_HUMAN')
    expect(task.value.last_error).toContain('ELEVATED_DOWNGRADE')
  })

  it('改名移出加审路径可被本地与 PR previous_filename 识别，且红线优先于加审', async () => {
    // 1. 从受加审路径 src/auth/legacy.ts 改名移出到 src/public/moved.ts，加审失败应降级
    const movedOut = await setupZeroTouchWorkflow({
      files: {},
      renameFiles: [{ from: 'src/auth/legacy.ts', to: 'src/public/moved.ts' }],
      elevatedReview: 'on',
      elevatedPaths: ['src/auth/**'],
      elevatedReviewProfile: 'strong-reviewer',
      failElevatedReview: true,
    })
    expect(movedOut.gateway.mergeCalls).toHaveLength(0)
    const movedTask = await getManagedTicket(movedOut.taskId)
    if (!movedTask.ok) throw new Error(movedTask.error.detail)
    expect(movedTask.value.status).toBe('WAITING_HUMAN')
    expect(
      (movedTask.value.handoff as Record<string, unknown>).elevated_review_downgrade,
    ).toMatchObject({
      matched_files: ['src/auth/legacy.ts'],
    })

    // 2. 同时命中红线与加审路径时，红线优先（merge_pr.redline）
    const both = await setupZeroTouchWorkflow({
      files: {
        '.github/workflows/ci.yml': 'name: ci\n',
        'src/auth/login.ts': 'export const ok = true\n',
      },
      elevatedReview: 'on',
      elevatedPaths: ['src/auth/**'],
      elevatedReviewProfile: 'strong-reviewer',
    })
    expect(both.gateway.mergeCalls).toHaveLength(0)
    const bothTask = await getManagedTicket(both.taskId)
    if (!bothTask.ok) throw new Error(bothTask.error.detail)
    expect(bothTask.value.status).toBe('WAITING_HUMAN')
    expect(bothTask.value.last_error).toContain('REDLINE_DOWNGRADE')

    // 3. 中途仅通过 PR files previous_filename 暴露改名前路径命中加审，也会在 permit 前拦截
    const remoteRename = await setupZeroTouchWorkflow({
      files: { 'src/public/clean.ts': 'export const c = 1\n' },
      elevatedReview: 'off',
    })
    remoteRename.gateway.prFiles = [
      { filename: 'src/public/clean.ts', previousFilename: 'src/auth/secret.ts' },
    ]
    await asOwner((c) =>
      c.query(
        `UPDATE repo
         SET elevated_review='on', elevated_paths=$2::jsonb,
             elevated_review_profile='strong-reviewer', elevated_review_passes=1
         WHERE id=$1`,
        [remoteRename.repoId, JSON.stringify(['src/auth/**'])],
      ),
    )
    const intercepted = await runActionGatewayOnce(remoteRename.actionDeps)
    expect(intercepted.ok).toBe(true)
    if (!intercepted.ok) return
    expect(intercepted.value?.status).toBe('BLOCKED')
    expect(remoteRename.gateway.mergeCalls).toHaveLength(0)
  })

  it('#545 merged+comment_and_close 在根组合验收失败时绝不写回或关闭原单，补齐修复并在根 DONE 结算后才唯一关闭一次', async () => {
    const ctx = await setupZeroTouchWorkflow({
      files: { 'src/feature.ts': 'export const feature = 1\n' },
      heterogeneousReview: true,
    })

    // 1. merged 模式下推送生成的 PR 正文只能包含 Refs 引用，绝不能用 Closes 提前关单
    expect(ctx.gateway.createCalls).toHaveLength(1)
    expect(ctx.gateway.createCalls[0]?.body).toContain('Refs acme/widget#234')
    expect(ctx.gateway.createCalls[0]?.body).not.toContain('Closes')

    // 2. 首轮自动合并后进入 verifyRootIntegration：即使在钩子内部立即清空 issue_delivery，也绝不能出现 state=DONE/merged 回写或关单调用
    const firstMerge = await runActionGatewayOnce(ctx.actionDeps)
    expect(firstMerge.ok && firstMerge.value?.status).toBe('SUCCEEDED')

    const issueComments: string[] = []
    const closeCalls: Array<{ readonly issueNumber: number; readonly reason: string }> = []
    const issueGw = {
      async listIssueComments() {
        return ok({ comments: [], truncated: false })
      },
      async issueActor() {
        return ok('keel-bot')
      },
      async createIssueComment(_remote: string, _num: number, body: string) {
        issueComments.push(body)
        return ok({ id: 900 + issueComments.length, body, author: 'keel-bot', createdAt: LATER })
      },
      async closeIssue(_remote: string, issueNumber: number, reason: 'completed' | 'not_planned') {
        closeCalls.push({ issueNumber, reason })
        return ok(undefined)
      },
    }

    let rootVerifyAttempt = 0
    let mergedRowsDuringFailedRootVerify = -1
    const baseRun = ctx.worker.run
    const customRun: ManagedWorkflowWorker['run'] = async (input) => {
      if (input.stage === 'execute' && input.package.ticket.id.includes('DELTA')) {
        const filePath = join(input.workspace_path, 'src', 'repair.ts')
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(filePath, 'export const repaired = true\n')
        await git(input.workspace_path, 'add', 'src/repair.ts')
        await git(input.workspace_path, 'commit', '-m', 'fix: add missing integration file')
        const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'added repair file',
              commit,
              worktree_head: commit,
            } as never,
          },
        }
      }
      if (input.stage === 'verify' && input.package.ticket.id.includes('DELTA')) {
        const res = await baseRun(input)
        if (!res.ok) return res
        const snap = extractStageObligationSnapshot(input.context)
        if (snap.obligations.length === 0) return res
        const out = res.value.output as unknown as Record<string, unknown>
        return {
          ok: true,
          value: {
            ...res.value,
            output: {
              ...out,
              obligation_verifications: snap.obligations.map((o) => ({
                obligation_id: o.obligation_id,
                status: 'satisfied',
                basis: `verified ${o.obligation_id} after delta repair`,
                check_commands: ['pnpm test'],
              })),
            } as never,
          },
        }
      }
      return baseRun(input)
    }
    const origSelectStage = ctx.worker.selectStage
    const repairableWorker: ManagedWorkflowWorker = {
      ...ctx.worker,
      run: customRun,
      ...(origSelectStage === undefined
        ? {}
        : {
            selectStage: (stage) => {
              const chosen = origSelectStage(stage)
              return stage === 'execute' || stage === 'verify'
                ? { ...chosen, run: customRun }
                : chosen
            },
          }),
      verifyRootIntegration: async () => {
        rootVerifyAttempt += 1
        if (rootVerifyAttempt === 1) {
          const rows = await asRole('keel_control', (c) =>
            c.query<{ id: string }>(
              `SELECT id FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='merged'`,
              [ctx.workflowId],
            ),
          )
          mergedRowsDuringFailedRootVerify = rows.rowCount ?? 0
          await drainIssueWriteback(issueGw, LATER, { workflowId: ctx.workflowId })
          return err(makeError('STAGE_GATE_FAILED', '组合集成检查未通过，需触发 delta-repair-r1'))
        }
        return ok(undefined)
      },
    }

    // 触发归档与根验收：返回失败并派生 delta-repair-r1，工作流保持 READY
    const failedRootTick = await tickManagedWorkflow(repairableWorker, ctx.workflowId)
    expect(failedRootTick.ok).toBe(true)
    if (!failedRootTick.ok) return
    expect(failedRootTick.value?.status).toBe('READY')
    expect(failedRootTick.value?.nodeKey).toBe('delta-repair-r1')
    expect(mergedRowsDuringFailedRootVerify).toBe(0)
    expect(closeCalls).toHaveLength(0)
    expect(issueComments.some((b) => b.includes('event=merged'))).toBe(false)

    // 3. 运行 delta-repair-r1 到 WAITING_GATEWAY -> push -> check -> merge -> 第二次根验收 PASSED + DONE
    ctx.gateway.prNumber = 43
    ctx.gateway.prUrl = 'https://github.com/acme/widget/pull/43'
    ctx.gateway.merged = false
    ctx.gateway.mergeSha = null
    for (let i = 0; i < 8; i += 1) {
      const step = await tickManagedWorkflow(repairableWorker, ctx.workflowId)
      expect(step.ok).toBe(true)
      if (step.ok && (step.value?.status === 'PAUSED' || step.value?.status === 'FAILED')) {
        throw new Error(
          `delta repair paused unexpectedly: ${step.value.error ?? step.value.status}`,
        )
      }
      if (step.ok && step.value?.status === 'WAITING_GATEWAY') break
    }
    const pushDelta = await runActionGatewayOnce(ctx.actionDeps)
    expect(pushDelta.ok && pushDelta.value?.status).toBe('SUCCEEDED')
    const deltaTaskRow = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ id: string; worktree_path: string }>(
            `SELECT t.id, t.worktree_path FROM managed_workflow_node n
           JOIN managed_ticket_task t ON t.id = n.ticket_task_id
           WHERE n.workflow_id=$1 AND n.node_key='delta-repair-r1' ORDER BY n.graph_version DESC LIMIT 1`,
            [ctx.workflowId],
          )
        ).rows[0],
    )
    ctx.gateway.headSha = await git(deltaTaskRow!.worktree_path, 'rev-parse', 'HEAD')
    expect(
      await observeThenEvaluateDelivery(
        { checks: ctx.gateway, now: () => LATER },
        { pullRequestStates: ctx.gateway },
      ),
    ).toMatchObject({
      ok: true,
      value: { status: 'READY' },
    })
    expect(await runActionGatewayOnce(ctx.actionDeps)).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED' },
    })

    const settledDone = await tickManagedWorkflow(repairableWorker, ctx.workflowId)
    expect(settledDone.ok && settledDone.value?.status).toBe('DONE')

    await drainIssueWriteback(issueGw, LATER, { workflowId: ctx.workflowId })
    expect(closeCalls).toEqual([{ issueNumber: 234, reason: 'completed' }])
    const mergedComments = issueComments.filter((b) => b.includes('event=merged'))
    expect(mergedComments).toHaveLength(1)
    expect(mergedComments[0]).toContain('PR #43')

    // 重复调用 drain 不再发第二条评论或第二次关闭
    await drainIssueWriteback(issueGw, LATER, { workflowId: ctx.workflowId })
    expect(closeCalls).toHaveLength(1)
  })
})
