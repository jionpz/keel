import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { answerManagedTicketDecision, recordDelegationPolicy } from './decision-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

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
    capabilityMode: 'needs-only',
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
    toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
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
    pullRequestStates: gateway,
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
    const chk = await runCheckGatewayOnce(checkDeps)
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
      const delivery = await c.query<{ event_name: string; body: string }>(
        `SELECT event_name, body FROM issue_delivery WHERE repo_id=$1 AND event_name='cancelled'`,
        [ctx.repoId],
      )
      return { node: node.rows[0], delivery: delivery.rows[0] }
    })
    expect(dbState.node?.status).toBe('CANCELLED')
    expect(dbState.delivery?.body).toContain('方案变更过大，暂不合入')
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
