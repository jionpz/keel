import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestCloseInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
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
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { evaluateAutonomyProductionReadiness } from './autonomy-evaluation.js'
import { answerManagedTicketDecision, recordDelegationPolicy } from './decision-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import { claimManagedWorkflow } from './workflow-store.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const LATER = '2026-12-01T00:02:00.000Z'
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
        budget_limits: { max_attempts: 4 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class FakePrGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly closeCalls: PullRequestCloseInput[] = []
  readonly deletedBranches: string[] = []
  headSha = ''
  headBranch = ''
  prNumber = 42
  prUrl = 'https://github.com/acme/widget/pull/42'
  merged = false
  closed = false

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
      mergeSha: this.merged ? MERGE_SHA : null,
      closedAt: this.merged || this.closed ? LATER : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    return ok({
      merged: true,
      sha: MERGE_SHA,
      message: 'Pull Request successfully merged',
    })
  }

  async closePullRequest(input: PullRequestCloseInput): Promise<Result<boolean>> {
    this.closeCalls.push(input)
    this.closed = true
    return ok(true)
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async listPullRequestFiles() {
    return ok([])
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function setupPrWorkflow(options: {
  readonly files: Readonly<Record<string, string>>
  readonly protectedPaths?: readonly string[] | null
  readonly elevatedReview?: 'off' | 'on'
  readonly elevatedPaths?: readonly string[] | null
  readonly failElevatedReview?: boolean
}) {
  const base = await mkdtemp(join(tmpdir(), 'keel-t2-pr-decide-'))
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
         elevated_review,elevated_paths,elevated_review_profile,elevated_review_passes
       ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,$4,30,$5,$6,$7,1)`,
      [
        repoId,
        remoteUrl,
        root,
        options.protectedPaths == null ? null : JSON.stringify(options.protectedPaths),
        options.elevatedReview ?? 'off',
        options.elevatedPaths == null ? null : JSON.stringify(options.elevatedPaths),
        options.elevatedReview === 'on' ? 'strict-security' : null,
      ],
    ),
  )
  const policy = zeroTouchPolicy(repoId, remoteUrl)
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '完成 PR 决策闭环', {
    scopePaths: ['.github', 'src'],
    worktreeRoot,
    externalIssue: 'acme/widget#245',
  })
  if (!created.ok) throw new Error(created.error.detail)

  let executeRound = 0
  let capturedPrReworkFeedback: string | null = null
  const stageWorker = {
    harness: 'pi',
    toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'Agent'],
    run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
      if (input.stage === 'execute') {
        executeRound += 1
        const prReworkSection = input.context.sections.find((s) => s.id === 'pr_rework')
        if (prReworkSection !== undefined) {
          capturedPrReworkFeedback = prReworkSection.content
        }
        if (executeRound === 1) {
          for (const [relPath, content] of Object.entries(options.files)) {
            const full = join(input.workspace_path, relPath)
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, content)
          }
        } else {
          const patchFile = join(input.workspace_path, 'src', 'rework-fix.ts')
          await mkdir(dirname(patchFile), { recursive: true })
          await writeFile(patchFile, `export const reworkRound = ${executeRound}\n`)
        }
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', `feat: round ${executeRound}`)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: `executed round ${executeRound}`,
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        const output = 'verified'
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'verify ok',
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
        if (input.model_profile_override !== undefined && options.failElevatedReview) {
          return {
            ok: false as const,
            error: {
              kind: 'HARNESS_UNAVAILABLE' as const,
              detail: '加审模型暂时不可用',
              retryable: true,
            },
            usage: { tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_basis: 'billed' as const },
          }
        }
        const digest = await diffDigest(
          input.workspace_path,
          input.baseline_commit,
          input.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              obligation_verifications: fixtureReviewEvidence(input.context),
              status: 'completed' as const,
              summary: 'review ok',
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
            summary: 'land ready',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'feat: pr decision workflow',
                pr_body: 'PR body',
              },
            },
          },
        },
      }
    },
  }

  const claudeReviewWorker = {
    ...stageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }
  const gateway = new FakePrGateway()
  const workflowId = created.value
  const worker: ManagedWorkflowWorker = {
    ...stageWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : stageWorker),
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
              ticket_id: 'JT-T2-1',
              title: '完成 PR 决策闭环',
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
  let tickMs = Date.parse(LATER)
  const nextIso = () => new Date(++tickMs).toISOString()
  const actionDeps = {
    push: new GitCliPushGateway(null),
    pullRequests: gateway,
    pullRequestMerge: gateway,
    pullRequestStates: gateway,
    now: nextIso,
  }
  const checkDeps = {
    checks: gateway,
    now: nextIso,
  }

  const advanceToCheckReady = async () => {
    for (let i = 0; i < 8; i++) {
      const step = await tickManagedWorkflow(worker, workflowId)
      if (!step.ok) throw new Error(`tick ${i} failed: ${step.error.detail}`)
      if (step.value?.status === 'PAUSED' || step.value?.status === 'FAILED') {
        throw new Error(`tick ${i} halted: ${step.value.status} ${step.value.error ?? ''}`)
      }
      if (step.value?.status === 'WAITING_GATEWAY') break
    }
    const pushed = await runActionGatewayOnce(actionDeps)
    expect(pushed.ok && pushed.value?.status).toBe('SUCCEEDED')
    const chk = await observeThenEvaluateDelivery(checkDeps, { pullRequestStates: gateway })
    expect(chk.ok).toBe(true)
    const row = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(
        'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY graph_version DESC LIMIT 1',
        [workflowId],
      ),
    )
    const taskId = row.rows[0]?.id ?? ''
    if (taskId === '') throw new Error('missing ticket task')
    const headSha = await asRole('keel_control', async (c) => {
      const r = await c.query<{ head_sha: string }>(
        `SELECT head_sha FROM managed_check_target WHERE task_id=$1 AND status='READY' ORDER BY created_at DESC LIMIT 1`,
        [taskId],
      )
      return r.rows[0]?.head_sha ?? ''
    })
    if (headSha === '') throw new Error('missing READY head_sha')
    gateway.headSha = headSha
    return { taskId, headSha }
  }

  const first = await advanceToCheckReady()
  return {
    workflowId,
    repoId,
    remoteUrl,
    taskId: first.taskId,
    headSha: first.headSha,
    gateway,
    worker,
    actionDeps,
    checkDeps,
    getExecuteRound: () => executeRound,
    getCapturedPrReworkFeedback: () => capturedPrReworkFeedback,
    advanceToCheckReady,
  }
}

describe('T2 (#245) PR 阶段受控决策与返工闭环', () => {
  it('红线降级后可通过 approve 人工放行并在网关跳过同 SHA 红线门禁完成受控 merge_pr 与归档', async () => {
    const ctx = await setupPrWorkflow({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
    })

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok && task.value.status).toBe('WAITING_HUMAN')
    if (!task.ok) return
    expect(task.value.pending_decision_id).not.toBeNull()
    if (task.value.pending_decision_id === null) return

    // 通用 ticket-answer 不得绕过 PR 决策流程
    const genericDenied = await answerManagedTicketDecision(
      task.value.pending_decision_id,
      task.value.pending_decision_revision ?? 1,
      'option-1',
      LATER,
    )
    expect(genericDenied.ok).toBe(false)

    // 传入旧 SHA 必须被 fail-closed 拦截
    const wrongSha = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'approve',
      headSha: '1'.repeat(40),
      reason: '人工复核 CI 改动',
      pullRequestStates: ctx.gateway,
      now: LATER,
    })
    expect(wrongSha.ok).toBe(false)
    if (!wrongSha.ok) expect(wrongSha.error.kind).toBe('STALE_EVIDENCE')

    // 精确 headSha approve 放行：入队 merge_pr 并置 MERGING
    const approved = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'approve',
      headSha: ctx.headSha,
      reason: '人工复核 workflow 改动风险可控',
      pullRequestStates: ctx.gateway,
      now: LATER,
    })
    expect(approved.ok).toBe(true)
    if (!approved.ok) return
    expect(approved.value.status).toBe('MERGING')
    expect(approved.value.resolutionId).toBeDefined()

    // action-gateway 执行 merge_pr：放行同 SHA 的已批准红线，完成 mergePullRequest + 删分支
    const merged = await runActionGatewayOnce(ctx.actionDeps)
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    expect(merged.value?.status).toBe('SUCCEEDED')
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
    expect(ctx.gateway.deletedBranches).toHaveLength(1)

    const afterMerge = await getManagedTicket(ctx.taskId)
    expect(afterMerge.ok && afterMerge.value.status).toBe('MERGED')

    // 归档收口
    await tickManagedWorkflow(ctx.worker, ctx.workflowId)
    const afterArchive = await getManagedTicket(ctx.taskId)
    expect(afterArchive.ok && afterArchive.value.status).toBe('DONE')
  })

  it('加审降级后的 approve 仅豁免 elevated_review；若放行前仓库收紧出红线仍阻断保护', async () => {
    const ctx = await setupPrWorkflow({
      files: { 'src/auth-helper.ts': 'export const ok = true\n' },
      elevatedReview: 'on',
      elevatedPaths: ['src/**'],
      failElevatedReview: true,
    })

    const waiting = await getManagedTicket(ctx.taskId)
    expect(waiting.ok && waiting.value.status).toBe('WAITING_HUMAN')

    // 批准仅加审降级的任务
    const approved = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'approve',
      headSha: ctx.headSha,
      reason: '人工代审安全路径通过',
      now: LATER,
    })
    expect(approved.ok).toBe(true)

    // 合并前管理员突然将 src/auth-helper.ts 加入红线 protected_paths
    await asOwner((c) =>
      c.query(`UPDATE repo SET protected_paths=$2::jsonb WHERE id=$1`, [
        ctx.repoId,
        JSON.stringify(['src/auth-helper.ts']),
      ]),
    )
    const blocked = await runActionGatewayOnce(ctx.actionDeps)
    expect(blocked.ok).toBe(true)
    if (!blocked.ok) return
    expect(blocked.value?.status).toBe('BLOCKED')
    expect(ctx.gateway.mergeCalls).toHaveLength(0)

    // 再次针对新 redline 决策人工 approve（验证部分唯一索引允许新 decision_resolution_id 入队 merge_pr）
    const approvedRedline = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'approve',
      headSha: ctx.headSha,
      reason: '人工二次确认新增红线路径可合入',
      now: '2026-12-01T00:04:00.000Z',
    })
    expect(approvedRedline.ok).toBe(true)
    const merged = await runActionGatewayOnce(ctx.actionDeps)
    expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
  })

  it('reject 否决关闭 PR、取消任务与工作流节点并入队 cancelled 回写', async () => {
    const ctx = await setupPrWorkflow({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
    })
    const rejected = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'reject',
      headSha: ctx.headSha,
      reason: '方案变更过大，暂不合入',
      mergeGateway: ctx.gateway,
      pullRequestStates: ctx.gateway,
      now: LATER,
    })
    expect(rejected.ok).toBe(true)
    if (!rejected.ok) return
    expect(rejected.value.status).toBe('CANCELLED')
    expect(rejected.value.prClosed).toBe(true)
    expect(ctx.gateway.closeCalls).toHaveLength(1)
    expect(ctx.gateway.closeCalls[0]?.prNumber).toBe(42)

    const task = await getManagedTicket(ctx.taskId)
    expect(task.ok && task.value.status).toBe('CANCELLED')

    const dbState = await asRole('keel_control', async (c) => {
      const node = await c.query<{ status: string }>(
        `SELECT status FROM managed_workflow_node WHERE ticket_task_id=$1 ORDER BY graph_version DESC LIMIT 1`,
        [ctx.taskId],
      )
      const wf = await c.query<{ status: string; last_error: string | null }>(
        `SELECT status, last_error FROM managed_workflow WHERE id=$1`,
        [ctx.workflowId],
      )
      const activeDecisions = await c.query(
        `SELECT id FROM managed_decision_request
         WHERE managed_ticket_task_id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [ctx.taskId],
      )
      const activeClaims = await c.query(
        `SELECT id FROM managed_issue_claim WHERE repo_id=$1 AND status='ACTIVE'`,
        [ctx.repoId],
      )
      const delivery = await c.query<{ event_name: string; body: string }>(
        `SELECT event_name, body FROM issue_delivery WHERE repo_id=$1 AND event_name='cancelled'`,
        [ctx.repoId],
      )
      return {
        node: node.rows[0],
        wf: wf.rows[0],
        activeDecisions: activeDecisions.rowCount ?? 0,
        activeClaims: activeClaims.rowCount ?? 0,
        delivery: delivery.rows[0],
      }
    })
    expect(dbState.node?.status).toBe('CANCELLED')
    expect(dbState.wf?.status).toBe('CANCELLED')
    expect(dbState.wf?.last_error).toContain('PR_REJECTED: 方案变更过大，暂不合入')
    expect(dbState.activeDecisions).toBe(0)
    expect(dbState.activeClaims).toBe(0)
    expect(dbState.delivery?.body).toContain('方案变更过大，暂不合入')
    expect(await claimManagedWorkflow(LATER)).toBeNull()
  })

  it('rework 携带修改意见退回 execute 生成新提交重推，并在超出返工上限时 fail-closed 停人', async () => {
    const ctx = await setupPrWorkflow({
      files: { 'src/feature.ts': 'export const ok = true\n' },
      protectedPaths: ['src/**'],
    })

    const waiting = await getManagedTicket(ctx.taskId)
    expect(waiting.ok && waiting.value.status).toBe('WAITING_HUMAN')

    const reworked = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'rework',
      headSha: ctx.headSha,
      feedback: '<!-- hidden -->请补充 src/rework-fix.ts 的边界处理\n',
      maxPrReworkRounds: 1,
      now: LATER,
    })
    expect(reworked.ok).toBe(true)
    if (!reworked.ok) return
    expect(reworked.value.status).toBe('READY')
    expect(reworked.value.prReworkCount).toBe(1)

    // 跑完整第二轮流程：execute(注入 pr_rework 意见并剥离 HTML 注释) -> verify -> review -> push_and_pr -> WAITING_HUMAN
    const second = await ctx.advanceToCheckReady()
    expect(ctx.getExecuteRound()).toBe(2)
    expect(second.headSha).not.toBe(ctx.headSha)
    expect(ctx.getCapturedPrReworkFeedback()).toContain('请补充 src/rework-fix.ts 的边界处理')
    expect(ctx.getCapturedPrReworkFeedback()).not.toContain('<!-- hidden -->')

    // 再次尝试第 2 次 rework（上限为 1），必须 fail-closed
    const deniedLimit = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'rework',
      headSha: second.headSha,
      feedback: '继续第 2 次退回',
      maxPrReworkRounds: 1,
      now: '2026-12-01T00:05:00.000Z',
    })
    expect(deniedLimit.ok).toBe(false)
    if (!deniedLimit.ok) {
      expect(deniedLimit.error.kind).toBe('CONFLICT')
      expect(deniedLimit.error.detail).toContain('PR_REWORK_LIMIT')
    }

    // 确认已入队 waiting_human 回写，且 task 停在 WAITING_HUMAN
    const writebacks = await asRole('keel_control', (c) =>
      c.query<{ event_name: string; body: string }>(
        `SELECT event_name, body FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human' ORDER BY id ASC`,
        [ctx.repoId],
      ),
    )
    expect(writebacks.rows.length).toBeGreaterThanOrEqual(1)
    expect(writebacks.rows[writebacks.rows.length - 1]?.body).toContain('PR_REWORK_LIMIT')

    // 第二轮之后可人工 approve 放行完成合并
    const approved = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'approve',
      headSha: second.headSha,
      reason: '返工已满足要求，放行合并',
      now: '2026-12-01T00:06:00.000Z',
    })
    expect(approved.ok && approved.value.status).toBe('MERGING')
    const merged = await runActionGatewayOnce(ctx.actionDeps)
    expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
    expect(ctx.gateway.mergeCalls).toHaveLength(1)
  })
})

describe('#538 PR reject 后父工作流按现有聚合规则收敛与中断对账', () => {
  async function seedTwoNodeWorkflow(options: {
    readonly dependentSecond?: boolean
    readonly secondPr?: boolean
  }) {
    const base = await mkdtemp(join(tmpdir(), 'keel-538-multi-'))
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
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,'[".github/workflows/**"]'::jsonb,30)`,
        [repoId, remoteUrl, root],
      ),
    )
    const policy = zeroTouchPolicy(repoId, remoteUrl)
    const recorded = await recordDelegationPolicy(policy)
    if (!recorded.ok) throw new Error(recorded.error.detail)

    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '多节点 PR reject 对账', {
      scopePaths: ['.github', 'src'],
      worktreeRoot,
      externalIssue: 'acme/widget#538',
    })
    if (!created.ok) throw new Error(created.error.detail)
    const workflowId = created.value

    const plan = {
      ...fixtureRoutePlan('M', 2),
      tickets: [
        {
          key: 'ticket-1',
          ticket_id: 'JT-538-1',
          title: 'node 1',
          size: 'S' as const,
          depends_on: [],
          scope_paths: ['.github', 'src'],
          acceptance: ['node 1 done'],
        },
        {
          key: 'ticket-2',
          ticket_id: 'JT-538-2',
          title: 'node 2',
          size: 'S' as const,
          depends_on: options.dependentSecond === true ? ['ticket-1'] : [],
          scope_paths: ['.github', 'src'],
          acceptance: ['node 2 done'],
        },
      ],
    }
    const committed = await commitManagedWorkflowPlan(workflowId, plan)
    if (!committed.ok) throw new Error(committed.error.detail)

    const prRecords = new Map<
      string,
      {
        prNumber: number
        prUrl: string
        headBranch: string
        headSha: string
        closed: boolean
        merged: boolean
      }
    >()
    let nextPrNum = 100
    const closeCalls: PullRequestCloseInput[] = []
    const gateway: PullRequestGateway &
      PullRequestStateGateway &
      PullRequestMergeGateway &
      RequiredCheckGateway = {
      async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
        const existing = prRecords.get(input.headBranch)
        if (existing !== undefined) {
          return ok({ number: existing.prNumber, url: existing.prUrl, created: false })
        }
        const prNumber = nextPrNum++
        const prUrl = `https://github.com/acme/widget/pull/${prNumber}`
        prRecords.set(input.headBranch, {
          prNumber,
          prUrl,
          headBranch: input.headBranch,
          headSha: '',
          closed: false,
          merged: false,
        })
        return ok({ number: prNumber, url: prUrl, created: true })
      },
      async observeRequiredChecks(
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> {
        const rec = [...prRecords.values()].find((r) => r.prNumber === input.prNumber)
        if (rec === undefined) {
          throw new Error(`missing PR ${input.prNumber}`)
        }
        if (input.expectedHeadSha !== undefined) rec.headSha = input.expectedHeadSha
        return ok({
          repoId: input.repoId,
          repo: 'acme/widget',
          remoteUrl: input.remoteUrl,
          prNumber: rec.prNumber,
          prUrl: rec.prUrl,
          prState: rec.closed || rec.merged ? 'closed' : 'open',
          headBranch: rec.headBranch,
          baseBranch: 'main',
          headSha: rec.headSha,
          observedAt: input.observedAt,
          checks: [
            {
              name: 'ci/test',
              source: 'check_run',
              conclusion: 'success',
              externalId: `cr-${rec.prNumber}`,
              detailsUrl: 'https://github.com/acme/widget/runs/1',
            },
          ],
        })
      },
      async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
        const rec = [...prRecords.values()].find((r) => r.prNumber === input.number)
        if (rec === undefined) throw new Error(`missing PR ${input.number}`)
        return ok({
          number: rec.prNumber,
          url: rec.prUrl,
          state: rec.merged || rec.closed ? 'closed' : 'open',
          merged: rec.merged,
          mergedAt: rec.merged ? LATER : null,
          mergeSha: rec.merged ? MERGE_SHA : null,
          closedAt: rec.merged || rec.closed ? LATER : null,
          headSha: rec.headSha,
          headBranch: rec.headBranch,
          baseBranch: 'main',
          mergeableState: 'clean',
        })
      },
      async mergePullRequest(
        input: PullRequestMergeInput,
      ): Promise<Result<PullRequestMergeResult>> {
        const rec = [...prRecords.values()].find((r) => r.prNumber === input.prNumber)
        if (rec !== undefined) rec.merged = true
        return ok({ merged: true, sha: MERGE_SHA, message: 'merged' })
      },
      async closePullRequest(input: PullRequestCloseInput): Promise<Result<boolean>> {
        closeCalls.push(input)
        const rec = [...prRecords.values()].find((r) => r.prNumber === input.prNumber)
        if (rec !== undefined) rec.closed = true
        return ok(true)
      },
      async deleteBranch(): Promise<Result<boolean>> {
        return ok(true)
      },
    }

    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'Agent'],
      pullRequests: gateway,
      run: async (input) => {
        if (input.stage === 'execute') {
          const isNode1 = input.package.ticket.id === 'JT-538-1'
          const filePath = isNode1
            ? '.github/workflows/ci1.yml'
            : options.secondPr === true
              ? '.github/workflows/ci2.yml'
              : 'src/node2.ts'
          const full = join(input.workspace_path, filePath)
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, `// ${input.package.ticket.id}\n`)
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', `feat: ${input.package.ticket.id}`)
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 40,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: `committed ${filePath}`,
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 20,
                tokens_out: 10,
                cost_usd: 0.005,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'verify ok',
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
            ok: true as const,
            value: {
              usage: {
                tokens_in: 20,
                tokens_out: 10,
                cost_usd: 0.005,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                obligation_verifications: fixtureReviewEvidence(input.context),
                status: 'completed' as const,
                summary: 'review ok',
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
            usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.005, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'land ready',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: `PR for ${input.package.ticket.id}`,
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }

    let tickMs = Date.parse(LATER)
    const nextIso = () => new Date(++tickMs).toISOString()
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: nextIso,
    }
    const checkDeps = {
      checks: gateway,
      now: nextIso,
    }

    return { base, repoId, workflowId, gateway, closeCalls, worker, actionDeps, checkDeps }
  }

  it('已滞留的 CANCELLED 单节点工作流通过无参常规对账收敛为 CANCELLED、释放 claim、不消耗 attempts 且稳态不重复认领', async () => {
    const ctx = await setupPrWorkflow({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
    })
    await tickManagedWorkflow(ctx.worker, ctx.workflowId)

    // 人为构造“子票与节点已 CANCELLED，但父 workflow 仍滞留 WAITING_HUMAN 且保留活跃 claim”的存量断点
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='CANCELLED', pending_decision_id=NULL, pending_decision_revision=NULL,
             last_error='PR_REJECTED: 存量滞留回归样本'
         WHERE id=$1`,
        [ctx.taskId],
      )
      await c.query(
        `UPDATE managed_workflow_node
         SET status='CANCELLED', last_error='PR_REJECTED: 存量滞留回归样本'
         WHERE ticket_task_id=$1`,
        [ctx.taskId],
      )
    })

    const beforeProj = await getManagedWorkflowProjection(ctx.workflowId)
    expect(beforeProj.ok && beforeProj.value.workflow.status).toBe('WAITING_HUMAN')
    const attemptsBefore = beforeProj.ok ? beforeProj.value.workflow.attempts : -1

    // 无参后台常规对账（不指定 workflowId）：精确拾取滞留工作流并收敛 CANCELLED
    const tick = await tickManagedWorkflow(ctx.worker)
    expect(tick).toMatchObject({
      ok: true,
      value: { workflowId: ctx.workflowId, status: 'CANCELLED', action: 'waiting' },
    })

    const afterProj = await getManagedWorkflowProjection(ctx.workflowId)
    expect(afterProj.ok && afterProj.value.workflow.status).toBe('CANCELLED')
    expect(afterProj.ok && afterProj.value.workflow.last_error).toContain('存量滞留回归样本')
    expect(afterProj.ok && afterProj.value.workflow.attempts).toBe(attemptsBefore)

    const claims = await asRole('keel_control', (c) =>
      c.query(`SELECT id FROM managed_issue_claim WHERE repo_id=$1 AND status='ACTIVE'`, [
        ctx.repoId,
      ]),
    )
    expect(claims.rowCount).toBe(0)

    const delivery = await asRole('keel_control', (c) =>
      c.query<{ event_name: string; body: string }>(
        `SELECT event_name, body FROM issue_delivery WHERE repo_id=$1 AND event_name='cancelled'`,
        [ctx.repoId],
      ),
    )
    expect(delivery.rowCount).toBe(1)
    expect(delivery.rows[0]?.body).toContain('存量滞留回归样本')

    // 稳态重复扫描：不再认领、不消耗 attempts
    expect(await claimManagedWorkflow(LATER)).toBeNull()
    expect(await tickManagedWorkflow(ctx.worker)).toEqual(ok(null))
  })

  it('多节点覆盖：独立兄弟继续推进、真实待决保留、依赖阻塞、归档/失败聚合与活跃租约及旧图版本隔离', async () => {
    const dirs: string[] = []
    try {
      // 1) 独立兄弟：node-1 (WAITING_HUMAN) 与 node-2 (WAITING_HUMAN) 同时存在时 reject node-1
      //    -> 父 workflow 保留 WAITING_HUMAN，不误发 workflow cancelled 回写，稳态不反复认领；
      //    -> node-2 仍保持真实待决且可继续推进；
      const both = await seedTwoNodeWorkflow({ dependentSecond: false, secondPr: true })
      dirs.push(both.base)
      for (let i = 0; i < 14; i += 1) {
        await tickManagedWorkflow(both.worker, undefined, { inlineTicket: false })
        await tickManagedWorkflow(both.worker, both.workflowId)
        await runActionGatewayOnce(both.actionDeps)
        await observeThenEvaluateDelivery(both.checkDeps, {
          pullRequestStates: both.actionDeps.pullRequestStates,
        })
      }
      const bothNodes = await asRole('keel_control', (c) =>
        c.query<{
          node_key: string
          status: string
          ticket_task_id: string
          head_sha: string | null
        }>(
          `SELECT n.node_key, n.status, n.ticket_task_id, ct.head_sha
           FROM managed_workflow_node n
           LEFT JOIN managed_check_target ct ON ct.task_id = n.ticket_task_id
           WHERE n.workflow_id=$1
           ORDER BY n.node_key`,
          [both.workflowId],
        ),
      )
      const n1 = bothNodes.rows.find((r) => r.node_key === 'ticket-1')
      const n2 = bothNodes.rows.find((r) => r.node_key === 'ticket-2')
      expect(n1?.status).toBe('WAITING_HUMAN')
      expect(n2?.status).toBe('WAITING_HUMAN')
      if (!n1?.head_sha || !n2?.head_sha) throw new Error('missing node head_sha')

      // 为 node-2 插入独立 node claim，验证 reject node-1 绝不释放兄弟节点的 claim
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_issue_claim(id, repo_id, issue_ref, owner_kind, owner_id)
           SELECT $1, $2, 'acme/widget#9992', 'managed_node', id
           FROM managed_workflow_node WHERE workflow_id=$3 AND node_key='ticket-2'`,
          [randomUUID(), both.repoId, both.workflowId],
        ),
      )

      const rej1 = await resolveManagedPrDecision({
        taskId: n1.ticket_task_id,
        decision: 'reject',
        headSha: n1.head_sha,
        reason: '否决节点 1，保留节点 2',
        mergeGateway: both.gateway,
        pullRequestStates: both.gateway,
        now: LATER,
      })
      expect(rej1.ok && rej1.value.status).toBe('CANCELLED')

      const afterRej1 = await asRole('keel_control', async (c) => {
        const wf = await c.query<{ status: string }>(
          'SELECT status FROM managed_workflow WHERE id=$1',
          [both.workflowId],
        )
        const n2Req = await c.query<{ status: string }>(
          'SELECT status FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [n2.ticket_task_id],
        )
        const n2Claim = await c.query(
          `SELECT status FROM managed_issue_claim WHERE repo_id=$1 AND issue_ref='acme/widget#9992'`,
          [both.repoId],
        )
        const cancelDelivery = await c.query(
          `SELECT id FROM issue_delivery WHERE repo_id=$1 AND event_name='cancelled'`,
          [both.repoId],
        )
        return {
          wfStatus: wf.rows[0]?.status,
          n2ReqStatus: n2Req.rows[0]?.status,
          n2ClaimStatus: n2Claim.rows[0]?.status,
          cancelDeliveryCount: cancelDelivery.rowCount ?? 0,
        }
      })
      expect(afterRej1.wfStatus).toBe('WAITING_HUMAN')
      expect(afterRej1.n2ReqStatus).toBe('WAITING_HUMAN')
      expect(afterRej1.n2ClaimStatus).toBe('ACTIVE')
      expect(afterRej1.cancelDeliveryCount).toBe(0)
      // 稳态下仍有 WAITING_HUMAN 节点，不应无谓认领
      expect(await claimManagedWorkflow(LATER)).toBeNull()

      // 若兄弟节点转为 READY（独立可运行）-> reject 后或唤醒后父 workflow 为 READY 并继续推进 node-2 至 ARCHIVED，
      // 最终全部只剩 CANCELLED + ARCHIVED -> 聚合为 CANCELLED（不假绿 DONE）
      const app2 = await resolveManagedPrDecision({
        taskId: n2.ticket_task_id,
        decision: 'approve',
        headSha: n2.head_sha,
        reason: '批准节点 2 合并',
        now: LATER,
      })
      expect(app2.ok && app2.value.status).toBe('MERGING')
      const merged2 = await runActionGatewayOnce(both.actionDeps)
      expect(merged2.ok && merged2.value?.status).toBe('SUCCEEDED')
      const settled2 = await tickManagedWorkflow(both.worker)
      expect(settled2).toMatchObject({
        ok: true,
        value: { workflowId: both.workflowId, status: 'CANCELLED' },
      })
      const nodeStatesFinal = await asRole('keel_control', (c) =>
        c.query<{ node_key: string; status: string; output_commit: string | null }>(
          `SELECT node_key, status, output_commit
           FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key`,
          [both.workflowId],
        ),
      )
      expect(nodeStatesFinal.rows).toEqual([
        { node_key: 'ticket-1', status: 'CANCELLED', output_commit: null },
        { node_key: 'ticket-2', status: 'ARCHIVED', output_commit: n2.head_sha },
      ])

      // 2) 依赖下游：node-2 依赖 node-1，reject node-1 后 node-2 保持 PENDING 不越过 ARCHIVED 门，父收敛 CANCELLED
      const dep = await seedTwoNodeWorkflow({ dependentSecond: true })
      dirs.push(dep.base)
      for (let i = 0; i < 8; i += 1) {
        await tickManagedWorkflow(dep.worker, dep.workflowId)
        await runActionGatewayOnce(dep.actionDeps)
        await observeThenEvaluateDelivery(dep.checkDeps, {
          pullRequestStates: dep.actionDeps.pullRequestStates,
        })
      }
      const depNodes = await asRole('keel_control', (c) =>
        c.query<{
          node_key: string
          status: string
          ticket_task_id: string | null
          head_sha: string | null
        }>(
          `SELECT n.node_key, n.status, n.ticket_task_id, ct.head_sha
           FROM managed_workflow_node n
           LEFT JOIN managed_check_target ct ON ct.task_id = n.ticket_task_id
           WHERE n.workflow_id=$1 ORDER BY n.node_key`,
          [dep.workflowId],
        ),
      )
      const depN1 = depNodes.rows[0]
      expect(depN1?.status).toBe('WAITING_HUMAN')
      expect(depNodes.rows[1]?.status).toBe('PENDING')
      expect(depNodes.rows[1]?.ticket_task_id).toBeNull()
      if (!depN1?.ticket_task_id || !depN1.head_sha) throw new Error('missing dep node 1')

      await resolveManagedPrDecision({
        taskId: depN1.ticket_task_id,
        decision: 'reject',
        headSha: depN1.head_sha,
        reason: '上游节点被拒',
        mergeGateway: dep.gateway,
        pullRequestStates: dep.gateway,
        now: LATER,
      })
      const depProj = await getManagedWorkflowProjection(dep.workflowId)
      expect(depProj.ok && depProj.value.workflow.status).toBe('CANCELLED')
      expect(depProj.ok && depProj.value.nodes.find((n) => n.node_key === 'ticket-2')?.status).toBe(
        'PENDING',
      )
      expect(
        depProj.ok && depProj.value.nodes.find((n) => n.node_key === 'ticket-2')?.ticket_task_id,
      ).toBeNull()
      expect(await claimManagedWorkflow(LATER)).toBeNull()

      // 3) 兄弟处于 FAILED + 父处于 PAUSED + 活跃租约保护 + 旧 graph_version 隔离
      const failSib = await seedTwoNodeWorkflow({ dependentSecond: false, secondPr: true })
      dirs.push(failSib.base)
      for (let i = 0; i < 14; i += 1) {
        await tickManagedWorkflow(failSib.worker, undefined, { inlineTicket: false })
        await tickManagedWorkflow(failSib.worker, failSib.workflowId)
        await runActionGatewayOnce(failSib.actionDeps)
        await observeThenEvaluateDelivery(failSib.checkDeps, {
          pullRequestStates: failSib.actionDeps.pullRequestStates,
        })
      }
      const failNodes = await asRole('keel_control', (c) =>
        c.query<{ node_key: string; ticket_task_id: string; head_sha: string | null }>(
          `SELECT n.node_key, n.ticket_task_id, ct.head_sha
           FROM managed_workflow_node n
           LEFT JOIN managed_check_target ct ON ct.task_id = n.ticket_task_id
           WHERE n.workflow_id=$1 ORDER BY n.node_key`,
          [failSib.workflowId],
        ),
      )
      const fn1 = failNodes.rows[0]
      const fn2 = failNodes.rows[1]
      if (!fn1?.head_sha || !fn2) throw new Error('missing failSib nodes')

      // 模拟 node-2 失败且父 workflow 正处于 RUNNING 持有活跃租约 -> reject 不抢占租约
      const activeLeaseToken = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='RUN_TIMEOUT: node2 failed'
           WHERE ticket_task_id=$1`,
          [fn2.ticket_task_id],
        )
        await c.query(
          `UPDATE managed_workflow
           SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes'
           WHERE id=$1`,
          [failSib.workflowId, activeLeaseToken],
        )
      })
      const rejWhileRunning = await resolveManagedPrDecision({
        taskId: fn1.ticket_task_id,
        decision: 'reject',
        headSha: fn1.head_sha,
        reason: '运行中 reject 不抢占租约',
        mergeGateway: failSib.gateway,
        pullRequestStates: failSib.gateway,
        now: LATER,
      })
      expect(rejWhileRunning.ok && rejWhileRunning.value.status).toBe('CANCELLED')
      const runningWf = await getManagedWorkflowProjection(failSib.workflowId)
      expect(runningWf.ok && runningWf.value.workflow.status).toBe('RUNNING')
      expect(runningWf.ok && runningWf.value.workflow.lease_token).toBe(activeLeaseToken)

      // 租约过期或释放后，常规对账将其收敛为 PAUSED（保留 node-2 的 FAILED 失败事实）
      await asOwner((c) =>
        c.query(`UPDATE managed_workflow SET lease_until=now() - interval '1 minute' WHERE id=$1`, [
          failSib.workflowId,
        ]),
      )
      const pausedTick = await tickManagedWorkflow(failSib.worker)
      expect(pausedTick).toMatchObject({
        ok: true,
        value: { workflowId: failSib.workflowId, status: 'PAUSED' },
      })
      const pausedWf = await getManagedWorkflowProjection(failSib.workflowId)
      expect(pausedWf.ok && pausedWf.value.workflow.last_error).toContain(
        'RUN_TIMEOUT: node2 failed',
      )

      // 模拟 workflow 切到 graph_version=2 READY，对旧版本 (v1) 已取消任务重复 reject 不应改写新图版本状态
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status)
           SELECT workflow_id, 2, repeat('2', 64), plan, 'COMMITTED'
           FROM managed_workflow_graph WHERE workflow_id=$1 AND version=1`,
          [failSib.workflowId],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
             ticket_size,depends_on,scope_paths,acceptance,status
           )
           SELECT $2, workflow_id, 2, 'node-v2', ticket_id, external_issue, ticket_title,
                  ticket_size, '[]'::jsonb, scope_paths, acceptance, 'READY'
           FROM managed_workflow_node
           WHERE workflow_id=$1 AND graph_version=1
           LIMIT 1`,
          [failSib.workflowId, randomUUID()],
        )
        await c.query(
          `UPDATE managed_workflow
           SET status='READY', current_graph_version=2, last_error=NULL
           WHERE id=$1`,
          [failSib.workflowId],
        )
      })
      const staleGraphRej = await resolveManagedPrDecision({
        taskId: fn1.ticket_task_id,
        decision: 'reject',
        headSha: fn1.head_sha,
        reason: '旧图版本重复 reject',
        mergeGateway: failSib.gateway,
        pullRequestStates: failSib.gateway,
        now: LATER,
      })
      expect(staleGraphRej.ok && staleGraphRej.value.status).toBe('CANCELLED')
      const v2Wf = await getManagedWorkflowProjection(failSib.workflowId)
      expect(v2Wf.ok && v2Wf.value.workflow.status).toBe('READY')
      expect(v2Wf.ok && v2Wf.value.workflow.current_graph_version).toBe(2)
    } finally {
      for (const dir of dirs) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('#556 断点恢复：远端 PR 已关闭但本地回执未落库时，常规后台对账与重复 reject 幂等补齐回执且不重复关 PR，统计归 cancelled', async () => {
    const ctx = await setupPrWorkflow({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
    })

    // 模拟“远端已关闭 PR，但本地既未写 ManagedPrClosedOnReject 也尚滞留 WAITING_HUMAN”的中断点
    let closeCalls = 0
    const partialCloseGateway: PullRequestMergeGateway & PullRequestStateGateway = {
      async getPullRequest(input) {
        return ctx.gateway.getPullRequest(input)
      },
      async mergePullRequest(input) {
        return ctx.gateway.mergePullRequest(input)
      },
      async closePullRequest(input) {
        closeCalls += 1
        await ctx.gateway.closePullRequest(input)
        // 远端已经关闭，但模拟本地回执落库前网络超时失败
        return {
          ok: false,
          error: {
            kind: 'HARNESS_UNAVAILABLE',
            detail: 'simulated post-close timeout',
            retryable: true,
          },
        }
      },
      async deleteBranch(input) {
        return ctx.gateway.deleteBranch(input)
      },
    }

    // 模拟“父 workflow 当时正处于 RUNNING（未抢占），且远端已关闭 PR 后本地写回执超时失败”的断点
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes'
         WHERE id=$1`,
        [ctx.workflowId, randomUUID()],
      ),
    )

    const firstReject = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'reject',
      headSha: ctx.headSha,
      reason: '远端关单后回执超时断点',
      mergeGateway: partialCloseGateway,
      pullRequestStates: partialCloseGateway,
      now: LATER,
    })
    expect(firstReject.ok).toBe(false)
    expect(closeCalls).toBe(1)
    expect(ctx.gateway.closed).toBe(true)

    // 模拟租约失联后转为 WAITING_HUMAN 滞留（仍缺 ManagedPrClosedOnReject），验证后台无参对账可补齐回执并收敛父 workflow
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET status='WAITING_HUMAN', lease_token=NULL, lease_until=NULL, last_error=NULL
         WHERE id=$1`,
        [ctx.workflowId],
      ),
    )

    const bgTick = await tickManagedWorkflow(ctx.worker)
    expect(bgTick).toMatchObject({
      ok: true,
      value: { workflowId: ctx.workflowId, status: 'CANCELLED' },
    })
    // 后台只读对账不触发任何重复 closePullRequest
    expect(closeCalls).toBe(1)

    const closedEventsAfterBg = await asRole('keel_control', (c) =>
      c.query<{ payload: { reconciled?: boolean } }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedPrClosedOnReject'`,
        [ctx.taskId],
      ),
    )
    expect(closedEventsAfterBg.rowCount).toBe(1)
    expect(closedEventsAfterBg.rows[0]?.payload.reconciled).toBe(true)

    // 重复调用 reject：幂等返回 ok({ status: 'CANCELLED', prClosed: true }) 且不重复调用 closePullRequest
    const repeated = await resolveManagedPrDecision({
      taskId: ctx.taskId,
      decision: 'reject',
      headSha: ctx.headSha,
      reason: '重复确认 reject',
      mergeGateway: partialCloseGateway,
      pullRequestStates: partialCloseGateway,
      now: LATER,
    })
    expect(repeated).toMatchObject({
      ok: true,
      value: { taskId: ctx.taskId, decision: 'reject', status: 'CANCELLED', prClosed: true },
    })
    expect(closeCalls).toBe(1)

    // 统计分母验证：evaluateAutonomyProductionReadiness 计入 cancelled，不计入 delivered_unattended / waiting_human / stuck_no_exit
    const afterSloIso = new Date(Date.now() + 25 * 3_600_000).toISOString()
    const report = await evaluateAutonomyProductionReadiness({
      repoId: ctx.repoId,
      windowDays: 2,
      until: afterSloIso,
      now: () => afterSloIso,
    })
    expect(report.cohorts.all_tasks.cancelled).toBeGreaterThanOrEqual(1)
    expect(report.cohorts.all_tasks.delivered_unattended).toBe(0)
    expect(report.cohorts.all_tasks.waiting_human).toBe(0)
    expect(report.cohorts.all_tasks.stuck_no_exit).toBe(0)
  })
})
