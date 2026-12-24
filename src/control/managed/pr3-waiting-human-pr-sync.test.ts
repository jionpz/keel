import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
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
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type {
  PullRequestCommitInput,
  PullRequestCommitProvenance,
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
import { readLivePrObservation } from '../../shared/live-pr-observation.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { openDecisionRequestForTicket, recordDelegationPolicy } from './decision-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import {
  pollManagedPrReviewReworkDetailedOnce,
  resetPrReviewPollerState,
} from './pr-review-poller.js'
import { syncWaitingHumanPrState } from './pr-waiting-human-sync.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const T0 = '2026-12-10T00:00:00.000Z'
const T1 = '2026-12-10T00:02:00.000Z'
const T2 = '2026-12-10T00:10:00.000Z'
const MERGE_SHA = '9'.repeat(40)

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`预期存在 ${label}`)
  }
  return value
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
  mergeSha: string | null = MERGE_SHA
  checkConclusion: 'success' | 'failure' | 'in_progress' = 'success'
  provenanceBySha = new Map<string, PullRequestCommitProvenance>()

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
    const sha = input.expectedHeadSha ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: this.merged || this.closed ? 'closed' : 'open',
      prMerged: this.merged,
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: sha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: this.checkConclusion,
          externalId: `cr-${sha.slice(0, 8)}`,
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
      mergedAt: this.merged ? T1 : null,
      mergeSha: this.merged ? this.mergeSha : null,
      closedAt: this.merged || this.closed ? T1 : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    const found = this.provenanceBySha.get(input.sha)
    if (found === undefined) {
      return ok({
        sha: input.sha,
        authorLogin: null,
        committerLogin: null,
        authorName: 'Unknown',
        authorEmail: 'unknown@example.test',
        authorAssociation: 'NONE',
        permission: 'none',
        verified: false,
        parentShas: [],
      })
    }
    return ok(found)
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    return ok({
      merged: true,
      sha: this.mergeSha ?? MERGE_SHA,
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
  resetPrReviewPollerState()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function setupWaitingHumanPrFixture(options: {
  readonly files: Readonly<Record<string, string>>
  readonly completionTarget?: 'merged' | 'pr_ready'
  readonly autonomyPreset?: 'conservative' | 'balanced' | 'high_autonomy'
  readonly protectedPaths?: readonly string[] | null
  readonly twoNodes?: boolean
  readonly skipFinalWorkflowTick?: boolean
}) {
  const base = await mkdtemp(join(tmpdir(), 'keel-pr3-wh-sync-'))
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
  const autonomyPreset = options.autonomyPreset ?? 'conservative'
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         autonomy_preset,merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
         elevated_review,elevated_paths,elevated_review_profile,elevated_review_passes
       ) VALUES($1,'github',$2,'main',$3,'comment_and_close',$4,'squash',true,$5,30,'off',NULL,NULL,1)`,
      [
        repoId,
        remoteUrl,
        root,
        autonomyPreset,
        options.protectedPaths == null ? null : JSON.stringify(options.protectedPaths),
      ],
    ),
  )
  const policy = zeroTouchPolicy(repoId, remoteUrl)
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: options.completionTarget ?? 'merged',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '验证 WAITING_HUMAN PR 同步', {
    scopePaths: ['.github', 'src', 'README.md'],
    worktreeRoot,
    externalIssue: 'acme/widget#301',
  })
  if (!created.ok) throw new Error(created.error.detail)

  let executeRound = 0
  const stageWorker: ManagedTicketWorker = {
    harness: 'pi',
    toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'Agent'],
    run: async (input) => {
      if (input.stage === 'execute') {
        executeRound += 1
        for (const [relPath, content] of Object.entries(options.files)) {
          const full = join(input.workspace_path, relPath)
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, content)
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
              summary: 'review clean',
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
                pr_title: 'feat: sync waiting-human PR',
                pr_body: 'PR body',
              },
            },
          },
        },
      }
    },
  }

  const claudeReviewWorker: ManagedTicketWorker = {
    ...stageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }
  const gateway = new FakePrGateway()
  const workflowId = created.value
  const workflowWorker: ManagedWorkflowWorker = {
    ...stageWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : stageWorker),
    pullRequests: gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.005, cost_basis: 'billed' as const },
        output: options.twoNodes
          ? {
              ...fixtureRoutePlan('S', 2),
              tickets: [
                {
                  key: 'node-a',
                  ticket_id: 'JT-PR3-A',
                  title: '主节点',
                  size: 'XS',
                  depends_on: [],
                  scope_paths: ['.github', 'src'],
                  acceptance: ['主节点完成'],
                },
                {
                  key: 'node-b',
                  ticket_id: 'JT-PR3-B',
                  title: '独立兄弟节点',
                  size: 'XS',
                  depends_on: [],
                  scope_paths: ['README.md'],
                  acceptance: ['兄弟节点保持独立活跃'],
                },
              ],
            }
          : {
              ...fixtureRoutePlan('XS', 1),
              tickets: [
                {
                  key: 'node-a',
                  ticket_id: 'JT-PR3-A',
                  title: '主节点',
                  size: 'XS',
                  depends_on: [],
                  scope_paths: ['.github', 'src'],
                  acceptance: ['主节点完成'],
                },
              ],
            },
      },
    }),
  }

  // 规划并推进主节点至 WAITING_GATEWAY（push_and_pr）
  for (let i = 0; i < 8; i++) {
    const step = await tickManagedWorkflow(workflowWorker, workflowId)
    if (!step.ok) throw new Error(`workflow tick ${i} failed: ${step.error.detail}`)
    if (step.value?.status === 'PAUSED' || step.value?.status === 'FAILED') {
      throw new Error(`workflow tick ${i} halted: ${step.value.status} ${step.value.error ?? ''}`)
    }
    if (step.value?.status === 'WAITING_GATEWAY' || step.value === null) break
  }

  const nodeRows = await asRole('keel_control', (c) =>
    c.query<{ id: string; node_key: string; graph_version: number; ticket_task_id: string | null }>(
      `SELECT id, node_key, graph_version, ticket_task_id
       FROM managed_workflow_node
       WHERE workflow_id=$1
       ORDER BY graph_version DESC, node_key ASC`,
      [workflowId],
    ),
  )
  const nodeA = must(nodeRows.rows[0], 'primary workflow node')
  const taskId = must(nodeA.ticket_task_id, 'primary ticket_task_id')
  for (let i = 0; i < 6; i++) {
    const t = await getManagedTicket(taskId)
    if (!t.ok) throw new Error(t.error.detail)
    if (t.value.status === 'WAITING_GATEWAY') break
    const step = await tickManagedTicket(workflowWorker, taskId, {
      now: T0,
    })
    if (!step.ok) throw new Error(step.error.detail)
  }

  if (options.twoNodes) {
    const nodeBId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title,
           ticket_size, depends_on, scope_paths, acceptance, status
         ) VALUES($1, $2, $3, 'node-b', 'JT-PR3-B', '独立兄弟节点', 'XS', '[]'::jsonb, '["README.md"]'::jsonb, '["兄弟节点保持独立活跃"]'::jsonb, 'READY')`,
        [nodeBId, workflowId, nodeA.graph_version],
      )
      await c.query(
        `INSERT INTO managed_issue_claim(
           id, repo_id, issue_ref, owner_kind, owner_id, status
         ) VALUES($1, $2, 'acme/widget#302', 'managed_node', $3, 'ACTIVE')`,
        [randomUUID(), repoId, nodeBId],
      )
    })
  }

  const pushGw = new GitCliPushGateway(null)
  const pushed = await runActionGatewayOnce({
    push: pushGw,
    pullRequests: gateway,
    now: () => T0,
  })
  if (!pushed.ok || pushed.value?.status !== 'SUCCEEDED') {
    throw new Error(`push_and_pr 失败: ${pushed.ok ? pushed.value?.status : pushed.error.detail}`)
  }

  const checked = await observeThenEvaluateDelivery(
    { checks: gateway, now: () => T0 },
    { pullRequestStates: gateway },
  )
  if (!checked.ok) throw new Error(checked.error.detail)

  const boundTarget = await asRole('keel_control', (c) =>
    c.query<{ head_sha: string }>(
      `SELECT head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [taskId],
    ),
  )
  gateway.headSha = must(boundTarget.rows[0]?.head_sha, 'bound check target head_sha')

  // 同步 workflow 状态，使单节点场景下 workflow 进入 WAITING_HUMAN
  if (!options.twoNodes && !options.skipFinalWorkflowTick) {
    await tickManagedWorkflow(workflowWorker, workflowId)
  }

  const taskRes = await getManagedTicket(taskId)
  if (!taskRes.ok) throw new Error(taskRes.error.detail)
  return {
    base,
    remote,
    root,
    repoId,
    remoteUrl,
    workflowId,
    nodeAId: nodeA.id,
    taskId,
    task: taskRes.value,
    gateway,
    stageWorker,
    claudeReviewWorker,
    workflowWorker,
  }
}

async function pushExternalCommitOnRemoteBranch(input: {
  readonly base: string
  readonly remote: string
  readonly branch: string
  readonly files: Readonly<Record<string, string>>
  readonly message: string
  readonly forceRebaseFromMain?: boolean
  readonly createSymlinkEscape?: boolean
  readonly createSubmoduleGitlink?: boolean
}): Promise<string> {
  const scratch = join(input.base, `ext-${randomUUID().slice(0, 8)}`)
  await run('git', ['clone', '--no-local', '-b', input.branch, input.remote, scratch])
  await git(scratch, 'config', 'user.name', 'Maintainer Alice')
  await git(scratch, 'config', 'user.email', 'alice@example.test')
  if (input.forceRebaseFromMain) {
    await git(scratch, 'reset', '--hard', 'origin/main')
  }
  for (const [relPath, content] of Object.entries(input.files)) {
    const full = join(scratch, relPath)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content)
  }
  if (input.createSymlinkEscape) {
    await symlink('/etc/passwd', join(scratch, 'src', 'escape-link'))
  }
  await git(scratch, 'add', '-A')
  if (input.createSubmoduleGitlink) {
    await git(
      scratch,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${'a'.repeat(40)},src/submod`,
    )
  }
  await git(scratch, 'commit', '-m', input.message)
  const newSha = await git(scratch, 'rev-parse', 'HEAD')
  if (input.forceRebaseFromMain) {
    await git(scratch, 'push', '--force', 'origin', input.branch)
  } else {
    await git(scratch, 'push', 'origin', input.branch)
  }
  return newSha
}

describe('PR3: WAITING_HUMAN 跟随远端 PR 最新状态与 adopt_head', () => {
  it('远端 PR 人工合并（缺本地受控 merge_pr 回执）时干净收口 CANCELLED，释放 claim 且不伪造验收证据，不误伤独立兄弟节点', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      expect(fixture.task.status).toBe('WAITING_HUMAN')
      expect(fixture.task.pending_decision_id).not.toBeNull()

      // 模拟人工直接在 GitHub 合并了 PR（无受控 merge_pr outbox）
      fixture.gateway.merged = true

      const tick = await tickTianwenSupervisor(
        {
          pullRequestStates: fixture.gateway,
          requiredChecks: fixture.gateway,
          now: () => T2,
        },
        { taskId: fixture.taskId },
      )
      expect(tick.ok).toBe(true)
      expect(tick.ok && tick.value?.action).toBe('settle_external_pr_merge')
      expect(tick.ok && tick.value?.status).toBe('DONE')

      const settledTask = await getManagedTicket(fixture.taskId)
      expect(settledTask.ok && settledTask.value.status).toBe('DONE')
      expect(settledTask.ok && settledTask.value.pending_decision_id).toBeNull()
      expect(
        settledTask.ok &&
          (settledTask.value.handoff as { external_merge_settlement?: { settled_as?: string } })
            ?.external_merge_settlement?.settled_as,
      ).toBe('DONE')

      // 旧待决请求已取消，所有 ACTIVE issue claim 已释放，workflow 已按 Option A 收敛为 DONE 并入队外部合并回写
      const checks = await asRole('keel_control', async (c) => {
        const dec = await c.query<{ status: string }>(
          'SELECT status FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [fixture.taskId],
        )
        const wf = await c.query<{ status: string }>(
          'SELECT status FROM managed_workflow WHERE id=$1',
          [fixture.workflowId],
        )
        const claims = await c.query<{ status: string }>(
          `SELECT status FROM managed_issue_claim WHERE repo_id=$1 AND status='ACTIVE'`,
          [fixture.repoId],
        )
        const wb = await c.query<{ event_name: string; close_reason: string | null }>(
          `SELECT event_name, close_reason FROM issue_delivery
           WHERE managed_workflow_id=$1`,
          [fixture.workflowId],
        )
        return { dec: dec.rows, wf: wf.rows[0], activeClaims: claims.rows, wbs: wb.rows }
      })
      expect(checks.dec.every((row) => row.status === 'CANCELLED')).toBe(true)
      expect(checks.wf?.status).toBe('DONE')
      expect(checks.activeClaims).toHaveLength(0)
      expect(checks.wbs.some((row) => row.event_name === 'merged')).toBe(true)
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('多节点工作流下外部合并只收口对应节点并释放其 claim，绝不取消独立活跃兄弟节点', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
      twoNodes: true,
    })
    try {
      expect(fixture.task.status).toBe('WAITING_HUMAN')
      fixture.gateway.merged = true

      const synced = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(synced.ok).toBe(true)
      expect(synced.ok && synced.value).toMatchObject({
        kind: 'settled_external_merge',
        status: 'DONE',
      })

      const state = await asRole('keel_control', async (c) => {
        const wf = await c.query<{ status: string }>(
          'SELECT status FROM managed_workflow WHERE id=$1',
          [fixture.workflowId],
        )
        const nodes = await c.query<{ node_key: string; status: string }>(
          `SELECT node_key, status FROM managed_workflow_node
           WHERE workflow_id=$1 AND graph_version=1 ORDER BY node_key ASC`,
          [fixture.workflowId],
        )
        const siblingClaim = await c.query<{ status: string }>(
          `SELECT status FROM managed_issue_claim
           WHERE repo_id=$1 AND issue_ref='acme/widget#302'`,
          [fixture.repoId],
        )
        return {
          wfStatus: wf.rows[0]?.status,
          nodes: nodes.rows,
          siblingClaimStatus: siblingClaim.rows[0]?.status,
        }
      })
      expect(state.wfStatus).not.toBe('CANCELLED')
      expect(state.wfStatus).not.toBe('DONE')
      expect(state.nodes.find((n) => n.node_key !== 'node-b')?.status).toBe('ARCHIVED')
      expect(state.nodes.find((n) => n.node_key === 'node-b')?.status).not.toBe('CANCELLED')
      expect(state.siblingClaimStatus).toBe('ACTIVE')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('pr_ready 目标本地必检证据完整匹配时，WAITING_HUMAN 观测远端合并按 MT-071 转 PR_READY 并正常归档 DONE', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { 'src/feature.ts': 'export const okFlag = 1\n' },
      completionTarget: 'pr_ready',
      autonomyPreset: 'conservative',
      skipFinalWorkflowTick: true,
    })
    try {
      // pr_ready 完成后模拟落入 WAITING_HUMAN（例如人工复核挂起），但本地 READY check_gate 与阶段证据完好
      await asRole('keel_control', async (c) => {
        const opened = await openDecisionRequestForTicket(
          {
            task_id: fixture.taskId,
            repo_id: fixture.repoId,
            stage: 'land',
            attempt: 1,
            decision_key: 'pr-ready-hold',
            kind: 'approval',
            question: '等待人工核对',
            options: ['继续', '停止'],
            action_category: 'merge_pr.redline',
            impact: {
              environment: 'production',
              reversibility: 'partially_reversible',
              affected_resources: ['pr:42'],
            },
            workflow_digest: fixture.task.package_digest,
            constraints: [],
            initial_status: 'WAITING_HUMAN',
          },
          T0,
          c,
        )
        if (!opened.ok) throw new Error(opened.error.detail)
        await c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3, updated_at=$4
           WHERE id=$1`,
          [fixture.taskId, opened.value.id, opened.value.revision, T0],
        )
        await c.query(
          `UPDATE managed_workflow_node SET status='WAITING_HUMAN', updated_at=$2 WHERE id=$1`,
          [fixture.nodeAId, T0],
        )
        await c.query(
          `UPDATE managed_workflow SET status='WAITING_HUMAN', updated_at=$2 WHERE id=$1`,
          [fixture.workflowId, T0],
        )
      })

      fixture.gateway.merged = true
      const synced = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(synced.ok).toBe(true)
      expect(synced.ok && synced.value).toMatchObject({
        kind: 'settled_external_merge',
        status: 'PR_READY',
      })

      const afterSync = await getManagedTicket(fixture.taskId)
      expect(afterSync.ok && afterSync.value.status).toBe('PR_READY')
      expect(afterSync.ok && afterSync.value.pending_decision_id).toBeNull()

      // 归档收口到 DONE
      await tickManagedWorkflow(fixture.workflowWorker, fixture.workflowId)
      const finalWf = await asRole('keel_control', (c) =>
        c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          fixture.workflowId,
        ]),
      )
      expect(finalWf.rows[0]?.status).toBe('DONE')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('merged 目标存在精确匹配的已成功受控 merge_pr 回执时，WAITING_HUMAN 按 MT-072 转 MERGED 并归档 DONE', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      expect(fixture.task.status).toBe('WAITING_HUMAN')
      // 模拟此前已存在精确匹配 head_sha 与 merge_sha 的受控 SUCCEEDED merge_pr 回执
      await asOwner(async (c) => {
        const mergeIntentId = randomUUID()
        const mergeOutboxId = randomUUID()
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources,
             pr_title, pr_body, idempotency_key, created_at, project_required_checks,
             pr_number, merge_method, delete_branch
           )
           SELECT $1, task_id, project_id, repo_id, 'merge_pr', remote_url, base_branch, head_branch,
                  head_sha, diff_digest, environment, reversibility, affected_resources,
                  pr_title, pr_body, $2, $3, project_required_checks, 42, 'squash', true
           FROM managed_action_intent
           WHERE task_id=$4 AND action='push_and_pr'
           ORDER BY created_at DESC LIMIT 1`,
          [mergeIntentId, `merge-test-${mergeIntentId}`, T0, fixture.taskId],
        )
        await c.query(
          `INSERT INTO managed_action_outbox(
             id, action_intent_id, status, attempts, result, created_at, updated_at
           ) VALUES($1, $2, 'SUCCEEDED', 1, $3::jsonb, $4, $4)`,
          [
            mergeOutboxId,
            mergeIntentId,
            JSON.stringify({ merge: { merged: true, merge_sha: MERGE_SHA } }),
            T0,
          ],
        )
      })

      fixture.gateway.merged = true
      const synced = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(synced.ok).toBe(true)
      expect(synced.ok && synced.value).toMatchObject({
        kind: 'settled_external_merge',
        status: 'MERGED',
        mergeSha: MERGE_SHA,
      })

      const afterSync = await getManagedTicket(fixture.taskId)
      expect(afterSync.ok && afterSync.value.status).toBe('MERGED')
      expect(afterSync.ok && afterSync.value.pending_decision_id).toBeNull()

      await tickManagedWorkflow(fixture.workflowWorker, fixture.workflowId)
      const finalWf = await asRole('keel_control', (c) =>
        c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          fixture.workflowId,
        ]),
      )
      expect(finalWf.rows[0]?.status).toBe('DONE')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('conservative 仓下开放 PR head 推进且必检全绿时，记录 live_pr_observation 并允许人工 adopt_head 同步工作树、失效旧证据并重跑验证', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      const oldHeadSha = fixture.gateway.headSha
      expect(fixture.task.status).toBe('WAITING_HUMAN')

      // 外部维护者在原 PR 分支上提交修复并推到远端
      const newHeadSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/hotfix.ts': 'export const fixed = true\n' },
        message: 'fix: resolve review note on PR',
      })
      fixture.gateway.headSha = newHeadSha
      fixture.gateway.checkConclusion = 'success'

      const synced = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        requiredChecks: fixture.gateway,
        now: T1,
      })
      expect(synced.ok).toBe(true)
      expect(synced.ok && synced.value).toMatchObject({
        kind: 'head_updated_waiting_human',
        boundHeadSha: oldHeadSha,
        observedHeadSha: newHeadSha,
        checksStatus: 'green',
      })

      const observedTask = await getManagedTicket(fixture.taskId)
      expect(observedTask.ok && observedTask.value.status).toBe('WAITING_HUMAN')
      const livePr = readLivePrObservation(observedTask.ok ? observedTask.value.handoff : null)
      expect(livePr).toMatchObject({
        pr_number: 42,
        bound_head_sha: oldHeadSha,
        observed_head_sha: newHeadSha,
        head_changed: true,
        checks_status: 'green',
      })

      // 负向校验：提交旧 SHA 必须被 STALE_EVIDENCE 拒绝
      const staleAdopt = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: oldHeadSha,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(staleAdopt.ok).toBe(false)
      expect(!staleAdopt.ok && staleAdopt.error.kind).toBe('STALE_EVIDENCE')

      // 正向路径：人工采纳当前最新 headSha
      const adopted = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: newHeadSha,
        actorId: 'operator-bob',
        pullRequestStates: fixture.gateway,
        now: T2,
      })
      expect(adopted.ok).toBe(true)
      expect(adopted.ok && adopted.value).toMatchObject({
        decision: 'adopt_head',
        status: 'READY',
        headSha: newHeadSha,
        prClosed: false,
      })

      // 工作树已推进至 newHeadSha，并保留旧提交备份 ref
      expect(await git(fixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(newHeadSha)
      const backupRefs = await git(
        fixture.task.worktree_path,
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        'refs/keel-backup',
      )
      expect(backupRefs).toContain(oldHeadSha)

      // 任务进入 READY / verify，旧待决决策取消，父工作流唤醒为 READY，且可继续跑通 verify -> review -> land -> push_and_pr
      const resumedTask = await getManagedTicket(fixture.taskId)
      expect(resumedTask.ok && resumedTask.value.status).toBe('READY')
      expect(resumedTask.ok && resumedTask.value.current_stage).toBe('verify')
      expect(resumedTask.ok && resumedTask.value.pending_decision_id).toBeNull()
      expect(readLivePrObservation(resumedTask.ok ? resumedTask.value.handoff : null)).toBeNull()

      const wfAfter = await asRole('keel_control', (c) =>
        c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          fixture.workflowId,
        ]),
      )
      expect(wfAfter.rows[0]?.status).toBe('READY')

      // 验证后续 verify -> review -> land -> push_and_pr 在采纳后的新提交上完整通行
      for (let i = 0; i < 4; i++) {
        const cur = await getManagedTicket(fixture.taskId)
        if (!cur.ok) throw new Error(cur.error.detail)
        if (cur.value.status === 'WAITING_GATEWAY') break
        const step = await tickManagedTicket(fixture.workflowWorker, fixture.taskId, {
          now: T2,
        })
        if (!step.ok) throw new Error(step.error.detail)
      }
      const pushedAgain = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: fixture.gateway,
        now: () => T2,
      })
      expect(pushedAgain.ok && pushedAgain.value?.status).toBe('SUCCEEDED')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('非 fast-forward（rebase/force-push）PR head 可由人工显式 adopt_head 安全切齐并留存备份 ref，且阻断非法符号链接逃逸', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      const oldHeadSha = fixture.gateway.headSha

      // 1. 含符号链接逃逸的远端提交即使人工采纳也必须 fail-closed 拒绝，本地 HEAD 不动
      const evilSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/safe.ts': 'export const v = 1\n' },
        message: 'evil symlink commit',
        forceRebaseFromMain: true,
        createSymlinkEscape: true,
      })
      fixture.gateway.headSha = evilSha
      const rejectedEvil = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: evilSha,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(rejectedEvil.ok).toBe(false)
      expect(await git(fixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(oldHeadSha)

      // 2. 干净的 rebased 提交可成功采纳并备份原提交
      const rebasedSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/rebased.ts': 'export const rebased = true\n' },
        message: 'feat: clean rebased head',
        forceRebaseFromMain: true,
      })
      fixture.gateway.headSha = rebasedSha
      const adopted = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: rebasedSha,
        pullRequestStates: fixture.gateway,
        now: T2,
      })
      expect(adopted.ok).toBe(true)
      expect(adopted.ok && adopted.value.status).toBe('READY')
      expect(await git(fixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(rebasedSha)
      const backupRefs = await git(
        fixture.task.worktree_path,
        'for-each-ref',
        '--format=%(objectname)',
        'refs/keel-backup',
      )
      expect(backupRefs).toContain(oldHeadSha)
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('high_autonomy 仓下 WAITING_HUMAN 观测到可信同范围快进提交自动按 MT-070 采纳重验；命中红线时安全退回人工并记录阻断原因', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'high_autonomy',
    })
    try {
      expect(fixture.task.status).toBe('WAITING_HUMAN')

      // 场景 A：新提交触碰红线路径 -> high_autonomy 也不自动采纳，保留 WAITING_HUMAN 并记录阻断原因
      const redlineSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { '.github/workflows/ci.yml': 'name: CI v2\n' },
        message: 'ci: touch workflow redline',
      })
      fixture.gateway.headSha = redlineSha
      fixture.gateway.provenanceBySha.set(redlineSha, {
        sha: redlineSha,
        authorLogin: 'alice',
        committerLogin: 'alice',
        authorName: 'Maintainer Alice',
        authorEmail: 'alice@example.test',
        authorAssociation: 'MEMBER',
        permission: 'write',
        verified: true,
        parentShas: [],
      })

      const blockedSync = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        requiredChecks: fixture.gateway,
        now: T1,
      })
      expect(blockedSync.ok).toBe(true)
      expect(blockedSync.ok && blockedSync.value.kind).toBe('head_updated_waiting_human')
      expect(
        blockedSync.ok &&
          blockedSync.value.kind === 'head_updated_waiting_human' &&
          blockedSync.value.autoAdoptBlockedReason,
      ).toBeTruthy()
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }

    // 场景 B：可信同范围安全快进提交 -> high_autonomy 自动采纳并进入 READY / verify
    const safeFixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'high_autonomy',
    })
    try {
      const prevHead = safeFixture.gateway.headSha
      const safeSha = await pushExternalCommitOnRemoteBranch({
        base: safeFixture.base,
        remote: safeFixture.remote,
        branch: safeFixture.gateway.headBranch,
        files: { 'src/safe-fix.ts': 'export const safe = 42\n' },
        message: 'fix: trusted in-scope update',
      })
      safeFixture.gateway.headSha = safeSha
      safeFixture.gateway.provenanceBySha.set(safeSha, {
        sha: safeSha,
        authorLogin: 'alice',
        committerLogin: 'alice',
        authorName: 'Maintainer Alice',
        authorEmail: 'alice@example.test',
        authorAssociation: 'MEMBER',
        permission: 'write',
        verified: true,
        parentShas: [prevHead],
      })

      const autoSynced = await syncWaitingHumanPrState({
        taskId: safeFixture.taskId,
        pullRequestStates: safeFixture.gateway,
        requiredChecks: safeFixture.gateway,
        now: T1,
      })
      expect(autoSynced.ok).toBe(true)
      expect(autoSynced.ok && autoSynced.value).toMatchObject({
        kind: 'auto_adopted',
        status: 'READY',
        nextStage: 'verify',
        adoptedHeadSha: safeSha,
      })

      const updated = await getManagedTicket(safeFixture.taskId)
      expect(updated.ok && updated.value.status).toBe('READY')
      expect(updated.ok && updated.value.current_stage).toBe('verify')
      expect(updated.ok && updated.value.pending_decision_id).toBeNull()
      expect(await git(safeFixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(safeSha)

      const wfRow = await asRole('keel_control', (c) =>
        c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          safeFixture.workflowId,
        ]),
      )
      expect(wfRow.rows[0]?.status).toBe('READY')
    } finally {
      await rm(safeFixture.base, { recursive: true, force: true })
    }
  })

  it('pr-review-poller 观测到 WAITING_HUMAN 任务远端 PR head 更新时自动触发同步记录，不再静默跳过', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      const newHeadSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/polled-fix.ts': 'export const polled = true\n' },
        message: 'fix: push while waiting human',
      })
      fixture.gateway.headSha = newHeadSha

      const dummyIssues = {
        listIssueComments: async () => ok({ comments: [], truncated: false }),
      } as unknown as IssueGateway

      const polled = await pollManagedPrReviewReworkDetailedOnce({
        issues: dummyIssues,
        pullRequestStates: fixture.gateway,
        requiredChecks: fixture.gateway,
        reviewRework: {
          trustedReviewers: ['alice'],
          hmacSecret: '',
          maxRounds: 3,
          explicitMaxRounds: false,
        },
        now: () => T1,
      })
      expect(polled.ok).toBe(true)

      const afterPoll = await getManagedTicket(fixture.taskId)
      const livePr = readLivePrObservation(afterPoll.ok ? afterPoll.value.handoff : null)
      expect(livePr).toMatchObject({
        pr_number: 42,
        observed_head_sha: newHeadSha,
        head_changed: true,
        checks_status: 'green',
      })
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('安全与原子性回归：阻断 160000 子模块、活跃工作流租约冲突不移动工作树、非 file:// 缺网关拒绝采纳、连续两次 adopt_head 不触发 23505', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      const oldHeadSha = fixture.gateway.headSha

      // 1. 含 160000 gitlink 子模块的远端提交必须 fail-closed 拒绝且本地 HEAD 不动
      const submodSha = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/with-submod.ts': 'export const s = 1\n' },
        message: 'feat: add forbidden submodule',
        createSubmoduleGitlink: true,
      })
      fixture.gateway.headSha = submodSha
      const rejectedSubmod = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: submodSha,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(rejectedSubmod.ok).toBe(false)
      expect(!rejectedSubmod.ok && rejectedSubmod.error.detail).toContain('SUBMODULE_FORBIDDEN')
      expect(await git(fixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(oldHeadSha)

      // 2. 活跃工作流租约冲突时，adopt_head 在事务内拒绝，且工作树 HEAD 必须保持在 oldHeadSha
      const cleanSha1 = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/clean-1.ts': 'export const v1 = 1\n' },
        message: 'feat: clean commit 1',
        forceRebaseFromMain: true,
      })
      fixture.gateway.headSha = cleanSha1
      await asOwner((c) =>
        c.query(
          `UPDATE managed_workflow
           SET lease_token=$2, lease_until='2099-01-01T00:00:00.000Z'
           WHERE id=$1`,
          [fixture.workflowId, randomUUID()],
        ),
      )
      const leaseConflict = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: cleanSha1,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(leaseConflict.ok).toBe(false)
      expect(!leaseConflict.ok && leaseConflict.error.kind).toBe('CONFLICT')
      expect(await git(fixture.task.worktree_path, 'rev-parse', 'HEAD')).toBe(oldHeadSha)
      // 清除租约以便后续验证
      await asOwner((c) =>
        c.query(`UPDATE managed_workflow SET lease_token=NULL, lease_until=NULL WHERE id=$1`, [
          fixture.workflowId,
        ]),
      )

      // 3. 连续两次 adopt_head（模拟二次推进后重新采纳）推进 task.attempts，后续 verify/rework 不触发 23505
      const adopt1 = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: cleanSha1,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(adopt1.ok).toBe(true)

      await asOwner((c) =>
        c.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [fixture.taskId]),
      )
      const cleanSha2 = await pushExternalCommitOnRemoteBranch({
        base: fixture.base,
        remote: fixture.remote,
        branch: fixture.gateway.headBranch,
        files: { 'src/clean-2.ts': 'export const v2 = 2\n' },
        message: 'feat: clean commit 2',
      })
      fixture.gateway.headSha = cleanSha2
      const adopt2 = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: cleanSha2,
        pullRequestStates: fixture.gateway,
        now: T2,
      })
      expect(adopt2.ok).toBe(true)
      const afterAdopt2 = await getManagedTicket(fixture.taskId)
      const maxStageAttempt = await asRole('keel_control', (c) =>
        c.query<{ max_attempt: number }>(
          'SELECT MAX(attempt)::int AS max_attempt FROM managed_ticket_stage WHERE task_id=$1',
          [fixture.taskId],
        ),
      )
      expect(afterAdopt2.ok && Number(afterAdopt2.value.attempts)).toBeGreaterThanOrEqual(
        Number(maxStageAttempt.rows[0]?.max_attempt ?? 0),
      )

      // 4. 非 file:// 远端缺少 pullRequestStates 网关时，adopt_head 必须 fail-closed 返回 CAPABILITY_UNSUPPORTED
      await asOwner(async (c) => {
        await c.query(
          `UPDATE repo SET remote_url='https://github.com/acme/widget.git' WHERE id=$1`,
          [fixture.repoId],
        )
        await c.query(
          `DELETE FROM managed_check_observation
           WHERE target_id IN (SELECT id FROM managed_check_target WHERE task_id=$1)`,
          [fixture.taskId],
        )
        await c.query(`DELETE FROM managed_check_target WHERE task_id=$1`, [fixture.taskId])
        const httpsIntentId = randomUUID()
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources,
             pr_title, pr_body, idempotency_key, created_at, project_required_checks
           )
           SELECT $1, task_id, project_id, repo_id, 'push_and_pr',
                  'https://github.com/acme/widget.git', base_branch, head_branch,
                  $5, diff_digest, environment, reversibility, affected_resources,
                  pr_title, pr_body, $2, $3::timestamptz, project_required_checks
           FROM managed_action_intent
           WHERE task_id=$4 AND action='push_and_pr'
           ORDER BY created_at DESC LIMIT 1`,
          [
            httpsIntentId,
            `https-intent-${httpsIntentId}`,
            '2099-01-01T00:00:00.000Z',
            fixture.taskId,
            cleanSha2,
          ],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED',
               handoff=COALESCE(handoff,'{}'::jsonb) || '{"pull_request":{"number":42,"url":"https://github.com/acme/widget/pull/42"}}'::jsonb
           WHERE id=$1`,
          [fixture.taskId],
        )
      })
      const missingGw = await resolveManagedPrDecision({
        taskId: fixture.taskId,
        decision: 'adopt_head',
        headSha: cleanSha2,
        now: T2,
      })
      expect(missingGw.ok).toBe(false)
      expect(!missingGw.ok && missingGw.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })

  it('外部合并缺少完整可归档证据或远端 headSha 为空时 fail-closed 收口 CANCELLED，绝不锁死在不可逆 MERGED', async () => {
    const fixture = await setupWaitingHumanPrFixture({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
      completionTarget: 'merged',
      autonomyPreset: 'conservative',
    })
    try {
      // 模拟存在 SUCCEEDED merge_pr outbox，但工作流阶段证据已被标记为 INVALID（不可归档）
      await asOwner(async (c) => {
        const mergeIntentId = randomUUID()
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources,
             pr_title, pr_body, idempotency_key, created_at, project_required_checks,
             pr_number, merge_method, delete_branch
           )
           SELECT $1, task_id, project_id, repo_id, 'merge_pr', remote_url, base_branch, head_branch,
                  head_sha, diff_digest, environment, reversibility, affected_resources,
                  pr_title, pr_body, $2, $3, project_required_checks, 42, 'squash', true
           FROM managed_action_intent
           WHERE task_id=$4 AND action='push_and_pr'
           ORDER BY created_at DESC LIMIT 1`,
          [mergeIntentId, `merge-incomplete-${mergeIntentId}`, T0, fixture.taskId],
        )
        await c.query(
          `INSERT INTO managed_action_outbox(
             id, action_intent_id, status, attempts, result, created_at, updated_at
           ) VALUES($1, $2, 'SUCCEEDED', 1, $3::jsonb, $4, $4)`,
          [
            randomUUID(),
            mergeIntentId,
            JSON.stringify({ merge: { merged: true, merge_sha: MERGE_SHA } }),
            T0,
          ],
        )
        await c.query(
          `UPDATE managed_workflow_evidence SET status='INVALIDATED' WHERE workflow_id=$1 AND stage='review'`,
          [fixture.workflowId],
        )
      })

      fixture.gateway.merged = true
      const synced = await syncWaitingHumanPrState({
        taskId: fixture.taskId,
        pullRequestStates: fixture.gateway,
        now: T1,
      })
      expect(synced.ok).toBe(true)
      expect(synced.ok && synced.value).toMatchObject({
        kind: 'settled_external_merge',
        status: 'DONE',
      })
      const finalTask = await getManagedTicket(fixture.taskId)
      expect(finalTask.ok && finalTask.value.status).toBe('DONE')
    } finally {
      await rm(fixture.base, { recursive: true, force: true })
    }
  })
})
