/**
 * PR 2 回归测试：
 *   - 问题 #1：终态 workflow 工作树与 bare mirror 基线引用 GC（保留期、路径安全边界、dryRun、幂等性），
 *     以及决策终止、单票取消、预算耗尽 FAILED、claimIssue 自愈等路径的 ACTIVE claim 释放。
 *   - 问题 #6：远端 PR 关闭且未合并（closed && !merged）时，check-gateway、merge-controller、
 *     action-gateway、supervisor-deterministic、manual workflow-cancel(--reconcile-closed-target)
 *     的确定性收敛与多节点兄弟隔离（不误杀独立活跃兄弟，不自动关闭 GitHub Issue）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestMergeGateway,
} from '../../contracts/git-provider.js'
import type {
  GitPushGateway,
  GitPushInput,
  GitPushInspectInput,
  GitPushInspectResult,
  GitPushResult,
} from '../../contracts/git-push.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitWorkspace, managedBaselineBranch } from '../../fact/git-workspace.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { reconcileAction, runActionGatewayOnce } from './action-gateway.js'
import { enqueueActionIntent, enqueueMergeActionIntent } from './action-store.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { listCheckEvidence } from './check-store.js'
import {
  answerManagedTicketDecision,
  openDecisionRequestForTicket,
  recordDelegationPolicy,
} from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { cancelManagedTicket } from './ticket-control.js'
import { diffDigest } from './ticket-workspace.js'
import { cancelManagedWorkflow } from './workflow-control.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import { claimIssue, claimManagedWorkflow } from './workflow-store.js'
import {
  DEFAULT_TERMINAL_WORKTREE_RETENTION_MS,
  pruneTerminalWorkflowWorktrees,
  resolveWorktreeRetentionMs,
} from './worktree-gc.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const BASE_TIME = '2026-12-20T00:00:00.000Z'
const LATER_25H = '2026-12-21T01:00:00.000Z'
const LATER_1M = '2026-12-20T00:01:00.000Z'
const LATER_1H = '2026-12-20T01:00:00.000Z'
const PR_NUMBER = 42
const PR_URL = 'https://github.com/acme/keel-pr2-test/pull/42'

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

async function initGitRepo(baseDir: string): Promise<{
  readonly repoDir: string
  readonly remoteDir: string
  readonly worktreeRoot: string
  readonly baseSha: string
}> {
  const remoteDir = join(baseDir, 'remote.git')
  const repoDir = join(baseDir, 'repo')
  const worktreeRoot = join(baseDir, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remoteDir])
  await run('git', ['init', '-b', 'main', repoDir])
  await git(repoDir, 'config', 'user.name', 'Keel Test')
  await git(repoDir, 'config', 'user.email', 'keel@example.test')
  await writeFile(join(repoDir, 'README.md'), '# fixture\n')
  await git(repoDir, 'add', '-A')
  await git(repoDir, 'commit', '-m', 'init')
  await git(repoDir, 'remote', 'add', 'origin', `file://${remoteDir}`)
  await git(repoDir, 'push', '-u', 'origin', 'main')
  const baseSha = await git(repoDir, 'rev-parse', 'HEAD')
  return { repoDir, remoteDir, worktreeRoot, baseSha }
}

async function insertRepoRow(input: {
  readonly repoDir: string
  readonly remoteUrl: string
  readonly issueWriteback?: 'off' | 'comment' | 'comment_and_close'
  readonly autonomyPreset?: 'conservative' | 'high_autonomy'
}): Promise<string> {
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, issue_writeback, autonomy_preset)
       VALUES($1, 'github', $2, 'main', $3, $4, $5)`,
      [
        repoId,
        input.remoteUrl,
        input.repoDir,
        input.issueWriteback ?? 'comment',
        input.autonomyPreset ?? 'conservative',
      ],
    ),
  )
  return repoId
}

function pushAndPrPolicy(
  projectId: string,
  requiredChecks: readonly string[],
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'pr2-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner',
    approved_at: BASE_TIME,
    valid_from: BASE_TIME,
    created_at: BASE_TIME,
    rules: [
      {
        id: 'push-pr',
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
        required_checks: [...requiredChecks],
        mode: 'delegated',
      },
      {
        id: 'merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: ['required_checks'],
        required_checks: [...requiredChecks],
        mode: 'delegated',
      },
    ],
  } as unknown as DelegationPolicyVersion
}

async function seedSingleNodeWorkflowWithTask(
  options: {
    readonly externalIssue?: string
    readonly completionTarget?: 'pr_ready' | 'merged' | 'branch_ready'
    readonly issueWriteback?: 'off' | 'comment' | 'comment_and_close'
    readonly autonomyPreset?: 'conservative' | 'high_autonomy'
    readonly maxAttempts?: number
    readonly planNodes?: 1 | 2
    readonly parallel?: boolean
  } = {},
): Promise<{
  readonly baseDir: string
  readonly repoDir: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly repoId: string
  readonly workflowId: string
  readonly baseSha: string
  readonly nodes: readonly {
    readonly nodeId: string
    readonly nodeKey: string
    readonly taskId: string
    readonly worktreePath: string
    readonly branch: string
    readonly headSha: string
    readonly diff: string
  }[]
}> {
  const baseDir = await mkdtemp(join(tmpdir(), 'keel-pr2-'))
  const { repoDir, remoteDir, worktreeRoot, baseSha } = await initGitRepo(baseDir)
  const remoteUrl = `file://${remoteDir}`
  const repoId = await insertRepoRow({
    repoDir,
    remoteUrl,
    ...(options.issueWriteback === undefined ? {} : { issueWriteback: options.issueWriteback }),
    ...(options.autonomyPreset === undefined ? {} : { autonomyPreset: options.autonomyPreset }),
  })
  const routePath = join(baseDir, 'route.json')
  const routePkg = fixtureRoutePackage({
    completionTarget: options.completionTarget ?? 'pr_ready',
  })
  await writeFile(routePath, JSON.stringify(routePkg))
  const created = await createManagedWorkflow(repoId, routePath, 'PR2 fixture workflow', {
    scopePaths: ['*'],
    worktreeRoot,
    externalIssue:
      options.externalIssue ?? `acme/keel-pr2-test#${Math.floor(Math.random() * 1000) + 1}`,
  })
  if (!created.ok) throw new Error(created.error.detail)
  const workflowId = created.value

  const nodeCount = options.planNodes ?? 1
  const basePlan = fixtureRoutePlan(nodeCount === 1 ? 'S' : 'M', nodeCount)
  const plan =
    nodeCount === 2 && options.parallel === true
      ? {
          ...basePlan,
          tickets: basePlan.tickets.map((t, idx) => ({
            ...t,
            depends_on: [],
            external_issue: `acme/keel-pr2-test#${900 + idx}`,
          })),
        }
      : basePlan
  const committed = await commitManagedWorkflowPlan(workflowId, plan)
  if (!committed.ok) throw new Error(committed.error.detail)

  // 物化节点（使用 inlineTicket=false 只物化不运行阶段）
  const noopWorker: ManagedWorkflowWorker = {
    harness: 'pi',
    toolInventory: ['read', 'edit', 'write', 'bash'],
    run: async () => {
      throw new Error('不应触发阶段执行')
    },
  }
  const ticked = await tickManagedWorkflow(noopWorker, workflowId, { inlineTicket: false })
  if (!ticked.ok) throw new Error(ticked.error.detail)

  const nodeRows = (
    await asOwner((c) =>
      c.query<{
        id: string
        node_key: string
        ticket_task_id: string
        worktree_path: string
      }>(
        `SELECT id, node_key, ticket_task_id, worktree_path
         FROM managed_workflow_node
         WHERE workflow_id=$1 AND graph_version=1
         ORDER BY node_key`,
        [workflowId],
      ),
    )
  ).rows

  const nodes = []
  for (const row of nodeRows) {
    await writeFile(join(row.worktree_path, `${row.node_key}.txt`), `change for ${row.node_key}\n`)
    await git(row.worktree_path, 'add', '-A')
    await git(row.worktree_path, 'commit', '-m', `feat: ${row.node_key}`)
    const headSha = await git(row.worktree_path, 'rev-parse', 'HEAD')
    const branch = await git(row.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    const d = await diffDigest(row.worktree_path, baseSha, headSha)
    if (!d.ok) throw new Error(d.error.detail)
    nodes.push({
      nodeId: row.id,
      nodeKey: row.node_key,
      taskId: row.ticket_task_id,
      worktreePath: row.worktree_path,
      branch,
      headSha,
      diff: d.value,
    })
  }
  return { baseDir, repoDir, remoteUrl, worktreeRoot, repoId, workflowId, baseSha, nodes }
}

async function bindPushPrAndCheckTarget(input: {
  readonly repoId: string
  readonly taskId: string
  readonly remoteUrl: string
  readonly headBranch: string
  readonly headSha: string
  readonly diff: string
  readonly prNumber?: number
  readonly prUrl?: string
  readonly requiredChecks?: readonly string[]
}): Promise<{ readonly targetId: string; readonly outboxId: string }> {
  const prNumber = input.prNumber ?? PR_NUMBER
  const prUrl = input.prUrl ?? PR_URL
  const policy = pushAndPrPolicy(input.repoId, input.requiredChecks ?? ['test'])
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  await asRole('keel_control', (c) =>
    c.query(
      `UPDATE managed_ticket_task
       SET current_stage='land',
           status='RUNNING',
           handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
       WHERE id=$1`,
      [
        input.taskId,
        JSON.stringify({
          head_sha: input.headSha,
          diff_digest: input.diff,
          branch: input.headBranch,
        }),
      ],
    ),
  )

  const enqueued = await asRole('keel_control', (c) =>
    enqueueActionIntent(c, {
      task_id: input.taskId,
      project_id: input.repoId,
      repo_id: input.repoId,
      action: 'push_and_pr',
      environment: 'production',
      reversibility: 'reversible',
      affected_resources: [input.remoteUrl, `branch:${input.headBranch}`, 'base:main'],
      remote_url: input.remoteUrl,
      base_branch: 'main',
      head_branch: input.headBranch,
      head_sha: input.headSha,
      diff_digest: input.diff,
      pr_title: 'PR2 test',
      pr_body: 'PR2 body',
      project_required_checks: input.requiredChecks ?? ['test'],
      created_at: BASE_TIME,
    }),
  )

  const fakePush: GitPushGateway = {
    async inspect(_in: GitPushInspectInput): Promise<Result<GitPushInspectResult>> {
      return ok({ state: 'present', headSha: input.headSha })
    },
    async push(pushIn: GitPushInput): Promise<Result<GitPushResult>> {
      return ok({ headSha: pushIn.headSha, created: true })
    },
  }
  const fakePr: PullRequestGateway = {
    async createPullRequest(): Promise<Result<PullRequestInfo>> {
      return ok({ number: prNumber, url: prUrl, created: true })
    },
  }
  const ran = await runActionGatewayOnce({
    push: fakePush,
    pullRequests: fakePr,
    now: () => BASE_TIME,
  })
  if (!ran.ok || ran.value === null) {
    throw new Error(ran.ok ? 'action gateway returned null' : ran.error.detail)
  }
  const targets = await listCheckEvidence({ taskId: input.taskId })
  const targetId = targets[0]?.target.id
  if (targetId === undefined) throw new Error('expected check target created after push_and_pr')
  return { targetId, outboxId: enqueued.outboxId }
}

async function countActiveClaimsForWorkflow(workflowId: string): Promise<number> {
  const row = (
    await asOwner((c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM managed_issue_claim
         WHERE status='ACTIVE'
           AND (
             (owner_kind='managed_workflow' AND owner_id=$1)
             OR (owner_kind='managed_node' AND owner_id IN (
               SELECT id FROM managed_workflow_node WHERE workflow_id=$1
             ))
           )`,
        [workflowId],
      ),
    )
  ).rows[0]
  return row?.n ?? 0
}

function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`test fixture missing ${label}`)
  }
  return value
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('Issue #1: terminal worktree GC and claim cleanup', () => {
  it('parses KEEL_WORKTREE_RETENTION_HOURS env values safely', () => {
    expect(resolveWorktreeRetentionMs({})).toBe(DEFAULT_TERMINAL_WORKTREE_RETENTION_MS)
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: 'off' })).toBeNull()
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: 'DISABLED' })).toBeNull()
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: '-1' })).toBeNull()
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: '0' })).toBe(0)
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: '12' })).toBe(
      12 * 3600 * 1000,
    )
    expect(resolveWorktreeRetentionMs({ KEEL_WORKTREE_RETENTION_HOURS: 'bad' })).toBe(
      DEFAULT_TERMINAL_WORKTREE_RETENTION_MS,
    )
  })

  it('prunes expired terminal workflow worktrees and bare mirror baseline refs while respecting retention, dryRun, and safety boundaries', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask()
    const node = must(seeded.nodes[0], 'node')
    expect(existsSync(node.worktreePath)).toBe(true)

    // 在临时 GitWorkspace bare mirror 中写入一个对应的 keel-baseline/<workflowId> 引用
    const mirrorRoot = join(seeded.baseDir, 'mirror-workspace')
    const gitWs = new GitWorkspace({ root: mirrorRoot })
    const bareDir = gitWs.managedMirrorPath(seeded.repoId)
    await mkdir(join(mirrorRoot, 'repos'), { recursive: true })
    await run('git', ['clone', '--bare', seeded.remoteUrl, bareDir])
    await git(
      bareDir,
      'update-ref',
      `refs/heads/${managedBaselineBranch(seeded.workflowId)}`,
      seeded.baseSha,
    )
    expect(await gitWs.hasManagedBaseline(seeded.repoId, seeded.workflowId)).toBe(true)

    // 将 ticket 与 workflow 标为终态（updated_at = BASE_TIME）
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='CANCELLED', updated_at=$2 WHERE id=$1`, [
        node.taskId,
        BASE_TIME,
      ]),
    )
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow_node SET status='CANCELLED', updated_at=$2 WHERE id=$1`, [
        node.nodeId,
        BASE_TIME,
      ]),
    )
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET status='CANCELLED', updated_at=$2 WHERE id=$1`, [
        seeded.workflowId,
        BASE_TIME,
      ]),
    )

    // 1. 未满 24h 保留期：不清理
    const tooEarly = await pruneTerminalWorkflowWorktrees({
      now: LATER_1H,
      gitWorkspace: gitWs,
    })
    expect(tooEarly.ok).toBe(true)
    if (!tooEarly.ok) return
    expect(tooEarly.value.scannedWorkflows).toBe(0)
    expect(existsSync(node.worktreePath)).toBe(true)

    // 2. 满 24h 保留期 + dryRun：报告待清理路径但不删除目录与基线引用
    const dry = await pruneTerminalWorkflowWorktrees({
      now: LATER_25H,
      dryRun: true,
      gitWorkspace: gitWs,
    })
    expect(dry.ok).toBe(true)
    if (!dry.ok) return
    expect(dry.value.scannedWorkflows).toBe(1)
    expect(dry.value.removedPaths).toBe(1)
    expect(dry.value.releasedBaselineRefs).toBe(1)
    expect(existsSync(node.worktreePath)).toBe(true)
    expect(await gitWs.hasManagedBaseline(seeded.repoId, seeded.workflowId)).toBe(true)

    // 3. 正式清理：删除目录 + 删除 bare mirror baseline ref + 写审计事件
    const pruned = await pruneTerminalWorkflowWorktrees({
      now: LATER_25H,
      gitWorkspace: gitWs,
    })
    expect(pruned.ok).toBe(true)
    if (!pruned.ok) return
    expect(pruned.value.prunedWorkflows).toBe(1)
    expect(pruned.value.removedPaths).toBe(1)
    expect(pruned.value.releasedBaselineRefs).toBe(1)
    expect(existsSync(node.worktreePath)).toBe(false)
    expect(await gitWs.hasManagedBaseline(seeded.repoId, seeded.workflowId)).toBe(false)

    // 4. 幂等二次扫描：已记录 ManagedWorkflowWorktreesPruned，不再重复扫描
    const second = await pruneTerminalWorkflowWorktrees({
      now: LATER_25H,
      gitWorkspace: gitWs,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.value.scannedWorkflows).toBe(0)
  })

  it('refuses to prune symlink, path outside worktree_root, active-parent replan child, or worktree still owned by a non-terminal ticket', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask()
    const node = must(seeded.nodes[0], 'node')

    // 非终态 ticket 阻止清理即使 workflow 已终态（批量模式直接跳过避免饿死，定向模式显式报告 blocker）
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET status='FAILED', updated_at=$2 WHERE id=$1`, [
        seeded.workflowId,
        BASE_TIME,
      ]),
    )
    const batchSkipped = await pruneTerminalWorkflowWorktrees({ now: LATER_25H })
    expect(batchSkipped.ok).toBe(true)
    if (!batchSkipped.ok) return
    expect(batchSkipped.value.scannedWorkflows).toBe(0)
    expect(existsSync(node.worktreePath)).toBe(true)

    const blocked = await pruneTerminalWorkflowWorktrees({
      now: LATER_25H,
      workflowId: seeded.workflowId,
    })
    expect(blocked.ok).toBe(true)
    if (!blocked.ok) return
    expect(blocked.value.removedPaths).toBe(0)
    expect(blocked.value.items[0]?.skippedPaths[0]?.reason).toBe('non_terminal_ticket')
    expect(existsSync(node.worktreePath)).toBe(true)

    // 活跃父工作流引用的 DONE replan 子流程不得被回收
    const parentSeeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#199',
    })
    const childSeeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#198',
    })
    const childNode = must(childSeeded.nodes[0], 'childNode')
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='DONE', updated_at=$2 WHERE id=$1`, [
        childNode.taskId,
        BASE_TIME,
      ])
      await c.query(
        `UPDATE managed_workflow_node SET status='ARCHIVED', updated_at=$2 WHERE id=$1`,
        [childNode.nodeId, BASE_TIME],
      )
      await c.query(`UPDATE managed_workflow SET status='DONE', updated_at=$2 WHERE id=$1`, [
        childSeeded.workflowId,
        BASE_TIME,
      ])
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id, type, payload)
         VALUES($1, 'ManagedWorkflowBound', $2::jsonb)`,
        [childSeeded.workflowId, JSON.stringify({ parentWorkflowId: parentSeeded.workflowId })],
      )
    })
    const childBlocked = await pruneTerminalWorkflowWorktrees({
      now: LATER_25H,
      workflowId: childSeeded.workflowId,
    })
    expect(childBlocked.ok).toBe(true)
    if (!childBlocked.ok) return
    expect(childBlocked.value.removedPaths).toBe(0)
    expect(childBlocked.value.items[0]?.skippedPaths[0]?.reason).toBe(
      'referenced_by_active_parent_workflow',
    )
    expect(existsSync(childNode.worktreePath)).toBe(true)

    // 伪造符号链接（将原工作树替换成指向外部敏感目录的 symlink）与越界路径：均必须拒绝删除
    const outsideDir = join(seeded.baseDir, 'outside-precious')
    await mkdir(outsideDir, { recursive: true })
    await rm(node.worktreePath, { recursive: true, force: true })
    await symlink(outsideDir, node.worktreePath)

    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='FAILED', updated_at=$2 WHERE id=$1`, [
        node.taskId,
        BASE_TIME,
      ]),
    )
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow_node SET status='FAILED', worktree_path=$2, updated_at=$3 WHERE id=$1`,
        [node.nodeId, outsideDir, BASE_TIME],
      ),
    )

    const guarded = await pruneTerminalWorkflowWorktrees({ now: LATER_25H })
    expect(guarded.ok).toBe(true)
    if (!guarded.ok) return
    expect(guarded.value.removedPaths).toBe(0)
    expect(existsSync(outsideDir)).toBe(true)
    expect(existsSync(node.worktreePath)).toBe(true)
    const reasons = guarded.value.items[0]?.skippedPaths.map((s) => s.reason).sort()
    expect(reasons).toEqual(['outside_worktree_root', 'symlink_rejected'])
  })

  it('releases ACTIVE claims on decision-stop cancellation, ticket-cancel, budget-exhausted FAILED, and self-heals FAILED in claimIssue', async () => {
    // (a) 决策停止选项收敛父 workflow 并释放 ACTIVE claim
    const seededStop = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#101',
    })
    const stopNode = must(seededStop.nodes[0], 'stopNode')
    expect(await countActiveClaimsForWorkflow(seededStop.workflowId)).toBe(1)

    const pkgDigestRow = (
      await asOwner((c) =>
        c.query<{ package_digest: string }>(
          'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
          [stopNode.taskId],
        ),
      )
    ).rows[0]
    const opened = await openDecisionRequestForTicket(
      {
        repo_id: seededStop.repoId,
        task_id: stopNode.taskId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'stop-claim-check',
        kind: 'recovery',
        question: '是否停止？',
        options: ['继续重试', '停止并保留现场'],
        option_specs: [
          { text: '继续重试', control_effect: 'approve_once' },
          { text: '停止并保留现场', control_effect: 'stop_and_wait' },
        ],
        action_category: 'ticket.recovery',
        impact: { environment: 'local', reversibility: 'reversible', affected_resources: ['a'] },
        workflow_digest: pkgDigestRow?.package_digest ?? '',
        initial_status: 'WAITING_HUMAN',
      },
      BASE_TIME,
    )
    if (!opened.ok) throw new Error(opened.error.detail)
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3
         WHERE id=$1`,
        [stopNode.taskId, opened.value.id, opened.value.revision],
      ),
    )
    const answered = await answerManagedTicketDecision(
      opened.value.id,
      opened.value.revision,
      'option-2',
      LATER_1H,
    )
    if (!answered.ok)
      throw new Error(`answerManagedTicketDecision failed: ${answered.error.detail}`)
    expect(answered.ok).toBe(true)
    const stopProj = await getManagedWorkflowProjection(seededStop.workflowId)
    if (!stopProj.ok) throw new Error(stopProj.error.detail)
    expect(stopProj.value.workflow.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seededStop.workflowId)).toBe(0)

    // (b) cancelManagedTicket 单节点立即收敛并释放 ACTIVE claim
    const seededCancel = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#102',
    })
    const cancelNode = must(seededCancel.nodes[0], 'cancelNode')
    expect(await countActiveClaimsForWorkflow(seededCancel.workflowId)).toBe(1)
    const cancelled = await cancelManagedTicket(cancelNode.taskId, '手动取消', LATER_1H)
    expect(cancelled.ok).toBe(true)
    const cancelProj = await getManagedWorkflowProjection(seededCancel.workflowId)
    if (!cancelProj.ok) throw new Error(cancelProj.error.detail)
    expect(cancelProj.value.workflow.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seededCancel.workflowId)).toBe(0)

    // (c) claimManagedWorkflow 预算耗尽转 FAILED 释放 ACTIVE claim
    const baseDir = await mkdtemp(join(tmpdir(), 'keel-pr2-budget-'))
    const { repoDir, remoteDir, worktreeRoot } = await initGitRepo(baseDir)
    const repoId = await insertRepoRow({ repoDir, remoteUrl: `file://${remoteDir}` })
    const routePath = join(baseDir, 'route.json')
    await writeFile(
      routePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const budgetWf = await createManagedWorkflow(
      repoId,
      routePath,
      'budget exhaustion claim release',
      {
        scopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/keel-pr2-test#103',
      },
    )
    if (!budgetWf.ok) throw new Error(budgetWf.error.detail)
    const budgetWfId = budgetWf.value
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET attempts=1, max_attempts=1 WHERE id=$1`, [budgetWfId]),
    )
    expect(await countActiveClaimsForWorkflow(budgetWfId)).toBe(1)
    const claimedBudget = await claimManagedWorkflow(LATER_1H, budgetWfId)
    expect(claimedBudget).toBeNull()
    const budgetProj = await getManagedWorkflowProjection(budgetWfId)
    if (!budgetProj.ok) throw new Error(budgetProj.error.detail)
    expect(budgetProj.value.workflow.status).toBe('FAILED')
    expect(await countActiveClaimsForWorkflow(budgetWfId)).toBe(0)

    // (d) claimIssue 自愈历史 FAILED workflow 遗留的 ACTIVE claim
    const legacyWf = await createManagedWorkflow(repoId, routePath, 'legacy failed claim', {
      scopePaths: ['*'],
      worktreeRoot,
      externalIssue: 'acme/keel-pr2-test#104',
    })
    if (!legacyWf.ok) throw new Error(legacyWf.error.detail)
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET status='FAILED' WHERE id=$1`, [legacyWf.value]),
    )
    expect(await countActiveClaimsForWorkflow(legacyWf.value)).toBe(1)
    const newOwnerId = randomUUID()
    const healed = await asRole('keel_control', (c) =>
      claimIssue(c, {
        repo_id: repoId,
        issue_ref: 'acme/keel-pr2-test#104',
        owner_kind: 'managed_workflow',
        owner_id: newOwnerId,
      }),
    )
    expect(healed.ok).toBe(true)
  })
})

describe('Issue #6: deterministic convergence on closed unmerged PR', () => {
  it('converges single-node workflow cleanly via check-gateway when PR is closed unmerged (even if head changed) without closing GitHub issue', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#201',
      issueWriteback: 'comment_and_close',
    })
    const node = must(seeded.nodes[0], 'node')
    await bindPushPrAndCheckTarget({
      repoId: seeded.repoId,
      taskId: node.taskId,
      remoteUrl: seeded.remoteUrl,
      headBranch: node.branch,
      headSha: node.headSha,
      diff: node.diff,
    })

    const fakeChecks: RequiredCheckGateway = {
      async observeRequiredChecks(
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> {
        return ok({
          repo: 'acme/keel-pr2-test',
          repoId: input.repoId,
          remoteUrl: input.remoteUrl,
          prNumber: PR_NUMBER,
          prUrl: PR_URL,
          prState: 'closed',
          prMerged: false,
          headBranch: node.branch,
          baseBranch: 'main',
          // 即使关闭前 head 变动，仍应直接按 closed && !merged 收敛
          headSha: 'f'.repeat(40),
          observedAt: LATER_1M,
          checks: [],
        })
      },
    }

    const res = await runCheckGatewayOnce({ checks: fakeChecks, now: () => LATER_1M })
    expect(res.ok).toBe(true)

    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    expect(proj.value.workflow.status).toBe('CANCELLED')
    expect(proj.value.workflow.last_error).toContain('PR_CLOSED_UNMERGED')
    expect(proj.value.nodes[0]?.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seeded.workflowId)).toBe(0)

    const taskRow = (
      await asOwner((c) =>
        c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
          node.taskId,
        ]),
      )
    ).rows[0]
    expect(taskRow?.status).toBe('CANCELLED')

    // 即使仓库开了 comment_and_close，取消回写也绝不设置 close_reason（保持 GitHub Issue OPEN）
    const deliveries = (
      await asOwner((c) =>
        c.query<{ close_reason: string | null; body: string }>(
          `SELECT close_reason, body FROM issue_delivery WHERE repo_id=$1 ORDER BY created_at DESC`,
          [seeded.repoId],
        ),
      )
    ).rows
    expect(deliveries.some((d) => d.body.includes('event=cancelled'))).toBe(true)
    expect(deliveries.every((d) => d.close_reason === null)).toBe(true)
  })

  it('converges via merge-controller when PR is closed unmerged without enqueueing merge_pr', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#202',
      completionTarget: 'merged',
      autonomyPreset: 'high_autonomy',
    })
    const node = must(seeded.nodes[0], 'node')
    const { targetId } = await bindPushPrAndCheckTarget({
      repoId: seeded.repoId,
      taskId: node.taskId,
      remoteUrl: seeded.remoteUrl,
      headBranch: node.branch,
      headSha: node.headSha,
      diff: node.diff,
    })
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_check_target SET status='CHECKING' WHERE id=$1`, [targetId])
      await c.query(
        `UPDATE managed_check_target SET status='READY', evidence_digest=$2 WHERE id=$1`,
        [targetId, 'e'.repeat(64)],
      )
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          node.taskId,
          JSON.stringify({
            head_sha: node.headSha,
            diff_digest: node.diff,
            check_gate: {
              target_id: targetId,
              status: 'READY',
              pr_number: PR_NUMBER,
              pr_url: PR_URL,
              head_sha: node.headSha,
              evidence_digest: 'e'.repeat(64),
            },
          }),
        ],
      ),
    )

    const closedGateway: PullRequestStateGateway = {
      async getPullRequest(): Promise<Result<PullRequestState>> {
        return ok({
          number: PR_NUMBER,
          url: PR_URL,
          state: 'closed',
          merged: false,
          headBranch: node.branch,
          baseBranch: 'main',
          headSha: node.headSha,
          mergeSha: null,
          mergedAt: null,
          closedAt: LATER_1H,
        })
      },
    }

    const res = await evaluateAndQueueMergeForReadyTicket({
      taskId: node.taskId,
      pullRequestStates: closedGateway,
      now: () => LATER_1H,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value[0]?.outcome).toBe('SKIPPED')
    expect(res.value[0]?.reasons?.[0]).toContain('PR_CLOSED_UNMERGED')

    const mergeIntents = await asOwner((c) =>
      c.query(`SELECT id FROM managed_action_intent WHERE task_id=$1 AND action='merge_pr'`, [
        node.taskId,
      ]),
    )
    expect(mergeIntents.rowCount).toBe(0)
    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    expect(proj.value.workflow.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seeded.workflowId)).toBe(0)
  })

  it('converges via action-gateway when merge_pr execution or uncertain reconcile observes closed unmerged PR', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#203',
      completionTarget: 'merged',
    })
    const node = must(seeded.nodes[0], 'node')
    const { targetId } = await bindPushPrAndCheckTarget({
      repoId: seeded.repoId,
      taskId: node.taskId,
      remoteUrl: seeded.remoteUrl,
      headBranch: node.branch,
      headSha: node.headSha,
      diff: node.diff,
      requiredChecks: [],
    })
    const pub = await publishHighAutonomyPolicy({
      projectId: seeded.repoId,
      owner: 'owner',
      now: BASE_TIME,
      requiredChecks: [],
    })
    if (!pub.ok) throw new Error(pub.error.detail)
    const checkDigest = 'd'.repeat(64)
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_check_target SET status='CHECKING' WHERE id=$1`, [targetId])
      await c.query(
        `UPDATE managed_check_target SET status='READY', evidence_digest=$2 WHERE id=$1`,
        [targetId, checkDigest],
      )
    })
    const taskMeta = must(
      (
        await asOwner((c) =>
          c.query<{ package_digest: string; baseline_commit: string }>(
            'SELECT package_digest, baseline_commit FROM managed_ticket_task WHERE id=$1',
            [node.taskId],
          ),
        )
      ).rows[0],
      'taskMeta',
    )
    const verifyResult = {
      schema_version: '1.0',
      stage: 'verify',
      status: 'completed',
      summary: 'ok',
      checks: [{ name: 'test', command: 'true', passed: true, exit_code: 0 }],
    }
    const verifyEvidence = { git: { diff_digest: node.diff } }
    const reviewResult = {
      schema_version: '1.0',
      stage: 'review',
      status: 'completed',
      summary: 'ok',
      review: { verdict: 'approve', findings: [] },
    }
    const reviewEvidence = { git: { diff_digest: node.diff } }
    const reviewEvDigest = sha256CanonicalJson(reviewEvidence)
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, gate_digest, baseline_commit,
           input_commit, input_digest, output_commit, output_digest, evidence_digest, result, evidence, started_at, ended_at
         ) VALUES
           ($1,$2,'verify',1,'SUCCEEDED',$3,$16,$4,$4,$15,$5,$6,$7,$8::jsonb,$9::jsonb,$14,$14),
           ($10,$2,'review',1,'SUCCEEDED',$3,$17,$4,$5,$15,$5,$11,$12,$13::jsonb,$9::jsonb,$14,$14)`,
        [
          randomUUID(),
          node.taskId,
          taskMeta.package_digest,
          taskMeta.baseline_commit,
          node.headSha,
          sha256CanonicalJson(verifyResult),
          sha256CanonicalJson(verifyEvidence),
          JSON.stringify(verifyResult),
          JSON.stringify(verifyEvidence),
          randomUUID(),
          sha256CanonicalJson(reviewResult),
          reviewEvDigest,
          JSON.stringify(reviewResult),
          BASE_TIME,
          'b'.repeat(64),
          '1'.repeat(64),
          '2'.repeat(64),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          node.taskId,
          JSON.stringify({
            head_sha: node.headSha,
            diff_digest: node.diff,
            check_gate: {
              target_id: targetId,
              status: 'READY',
              pr_number: PR_NUMBER,
              pr_url: PR_URL,
              head_sha: node.headSha,
              evidence_digest: checkDigest,
            },
          }),
        ],
      )
    })
    await asRole('keel_control', (c) =>
      enqueueMergeActionIntent(c, {
        task_id: node.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        remote_url: seeded.remoteUrl,
        base_branch: 'main',
        head_branch: node.branch,
        head_sha: node.headSha,
        diff_digest: node.diff,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded.remoteUrl, `branch:${node.branch}`, 'base:main'],
        pr_number: PR_NUMBER,
        pr_title: 'PR2 merge test',
        pr_body: 'body',
        merge_method: 'squash',
        delete_branch: false,
        project_required_checks: [],
        review_evidence_digest: reviewEvDigest,
        check_evidence_digest: checkDigest,
        created_at: BASE_TIME,
      }),
    )

    const closedMergeGateway: PullRequestGateway &
      PullRequestStateGateway &
      PullRequestMergeGateway = {
      async createPullRequest() {
        return ok({ number: PR_NUMBER, url: PR_URL, created: true })
      },
      async getPullRequest() {
        return ok({
          number: PR_NUMBER,
          url: PR_URL,
          state: 'closed',
          merged: false,
          headBranch: node.branch,
          baseBranch: 'main',
          headSha: node.headSha,
          mergeSha: null,
          mergedAt: null,
          closedAt: LATER_1H,
        })
      },
      async mergePullRequest() {
        throw new Error('不应调用 mergePullRequest')
      },
    }
    const fakePush: GitPushGateway = {
      async inspect() {
        return ok({ state: 'present', headSha: node.headSha })
      },
      async push() {
        return ok({ headSha: node.headSha, created: false })
      },
    }
    const ran = await runActionGatewayOnce({
      push: fakePush,
      pullRequests: closedMergeGateway,
      pullRequestStates: closedMergeGateway,
      pullRequestMerge: closedMergeGateway,
      now: () => LATER_1H,
    })
    expect(ran.ok).toBe(true)
    if (!ran.ok) return
    expect(ran.value).toMatchObject({ status: 'FAILED' })

    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    expect(proj.value.workflow.status).toBe('CANCELLED')
    expect(proj.value.nodes[0]?.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seeded.workflowId)).toBe(0)

    // 同步验证 UNCERTAIN merge_pr 回查对账遇到 closed && !merged 也确定性收敛
    const seeded2 = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#2030',
      completionTarget: 'merged',
    })
    const node2 = must(seeded2.nodes[0], 'node2')
    const { targetId: targetId2 } = await bindPushPrAndCheckTarget({
      repoId: seeded2.repoId,
      taskId: node2.taskId,
      remoteUrl: seeded2.remoteUrl,
      headBranch: node2.branch,
      headSha: node2.headSha,
      diff: node2.diff,
      requiredChecks: [],
    })
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_check_target SET status='CHECKING' WHERE id=$1`, [targetId2])
      await c.query(
        `UPDATE managed_check_target SET status='READY', evidence_digest=$2 WHERE id=$1`,
        [targetId2, checkDigest],
      )
      await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [node2.taskId])
    })
    const mergeEnq2 = await asRole('keel_control', (c) =>
      enqueueMergeActionIntent(c, {
        task_id: node2.taskId,
        project_id: seeded2.repoId,
        repo_id: seeded2.repoId,
        remote_url: seeded2.remoteUrl,
        base_branch: 'main',
        head_branch: node2.branch,
        head_sha: node2.headSha,
        diff_digest: node2.diff,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [seeded2.remoteUrl, `branch:${node2.branch}`, 'base:main'],
        pr_number: PR_NUMBER,
        pr_title: 'PR2 merge uncertain',
        pr_body: 'body',
        merge_method: 'squash',
        delete_branch: false,
        project_required_checks: [],
        review_evidence_digest: reviewEvDigest,
        check_evidence_digest: checkDigest,
        created_at: BASE_TIME,
      }),
    )
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_action_outbox SET status='LEASED' WHERE id=$1`, [
        mergeEnq2.outboxId,
      ])
      await c.query(`UPDATE managed_action_outbox SET status='EXECUTING' WHERE id=$1`, [
        mergeEnq2.outboxId,
      ])
      await c.query(
        `UPDATE managed_action_outbox SET status='UNCERTAIN', updated_at=$2 WHERE id=$1`,
        [mergeEnq2.outboxId, BASE_TIME],
      )
    })
    const reconciled = await reconcileAction(mergeEnq2.outboxId, {
      push: fakePush,
      pullRequests: closedMergeGateway,
      pullRequestStates: closedMergeGateway,
      pullRequestMerge: closedMergeGateway,
      now: () => LATER_1H,
    })
    expect(reconciled.ok).toBe(true)
    const proj2 = await getManagedWorkflowProjection(seeded2.workflowId)
    if (!proj2.ok) throw new Error(proj2.error.detail)
    expect(proj2.value.workflow.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seeded2.workflowId)).toBe(0)
  })

  it('converges legacy PR_CLOSED_UNMERGED stuck task in supervisor-deterministic with zero LLM calls and isolates independent sibling nodes', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#204',
      planNodes: 2,
      parallel: true,
    })
    const nodeA = must(seeded.nodes[0], 'nodeA')
    const nodeB = must(seeded.nodes[1], 'nodeB')

    // 模拟历史 v0.18 遗留：nodeA 处于 PR_CHECKS_FAILED 且 last_error 含 PR_CLOSED_UNMERGED，nodeB 仍正常 READY
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PR_CHECKS_FAILED',
             last_error='STALE_EVIDENCE: PR_CLOSED_UNMERGED: PR #42 已关闭且未合并',
             updated_at=$2
         WHERE id=$1`,
        [nodeA.taskId, BASE_TIME],
      ),
    )
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow_node SET status='FAILED' WHERE id=$1`, [nodeA.nodeId]),
    )

    let decideCalled = 0
    const res = await tickTianwenSupervisor(
      {
        now: () => LATER_1H,
        decide: async () => {
          decideCalled++
          throw new Error('PR_CLOSED_UNMERGED 不应唤醒天问 LLM 或开 rescue 决策')
        },
      },
      { taskId: nodeA.taskId },
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(decideCalled).toBe(0)
    expect(res.value?.kind).toBe('deterministic_recovery')
    expect(res.value?.action).toBe('converge_closed_unmerged_pr')
    expect(res.value?.status).toBe('CANCELLED')

    // nodeA 已取消并释放其节点 claim，但独立兄弟 nodeB 与父 workflow 保持活跃不被误杀
    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    const projA = proj.value.nodes.find((n) => n.id === nodeA.nodeId)
    const projB = proj.value.nodes.find((n) => n.id === nodeB.nodeId)
    expect(projA?.status).toBe('CANCELLED')
    expect(projB?.status).toBe('READY')
    expect(proj.value.workflow.status).not.toBe('CANCELLED')

    const nodeAClaims = await asOwner((c) =>
      c.query(
        `SELECT id FROM managed_issue_claim WHERE owner_kind='managed_node' AND owner_id=$1 AND status='ACTIVE'`,
        [nodeA.nodeId],
      ),
    )
    const nodeBClaims = await asOwner((c) =>
      c.query(
        `SELECT id FROM managed_issue_claim WHERE owner_kind='managed_node' AND owner_id=$1 AND status='ACTIVE'`,
        [nodeB.nodeId],
      ),
    )
    expect(nodeAClaims.rowCount).toBe(0)
    expect(nodeBClaims.rowCount).toBe(1)

    // 没有为 nodeA 打开任何 rescue 决策
    const openReqs = await asOwner((c) =>
      c.query(
        `SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [nodeA.taskId],
      ),
    )
    expect(openReqs.rowCount).toBe(0)
    // 负向防误杀验证：无 PR 的 PAUSED 任务若仅在测试报错文本中包含 PR_CLOSED_UNMERGED 子串，绝不能误取消
    const nonPrSeeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#2040',
      completionTarget: 'branch_ready',
    })
    const nonPrNode = must(nonPrSeeded.nodes[0], 'nonPrNode')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='STAGE_GATE_FAILED: test failed asserting PR_CLOSED_UNMERGED in vitest output',
             updated_at=$2
         WHERE id=$1`,
        [nonPrNode.taskId, BASE_TIME],
      ),
    )
    const nonPrTick = await tickTianwenSupervisor(
      { now: () => LATER_1H },
      { taskId: nonPrNode.taskId },
    )
    expect(nonPrTick.ok).toBe(true)
    const nonPrTaskAfter = (
      await asOwner((c) =>
        c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
          nonPrNode.taskId,
        ]),
      )
    ).rows[0]
    expect(nonPrTaskAfter?.status).toBe('PAUSED')
  })

  it('allows manual cancelManagedWorkflow with reconcileClosed when push_and_pr outbox SUCCEEDED and PR is closed unmerged', async () => {
    const seeded = await seedSingleNodeWorkflowWithTask({
      externalIssue: 'acme/keel-pr2-test#205',
    })
    const node = must(seeded.nodes[0], 'node')
    const { targetId } = await bindPushPrAndCheckTarget({
      repoId: seeded.repoId,
      taskId: node.taskId,
      remoteUrl: seeded.remoteUrl,
      headBranch: node.branch,
      headSha: node.headSha,
      diff: node.diff,
    })

    // 未提供 reconcileClosed 时，因存在 SUCCEEDED push_and_pr 仍拒绝盲取消
    const plainCancel = await cancelManagedWorkflow(seeded.workflowId, 1, '手动取消', LATER_1H)
    expect(plainCancel.ok).toBe(false)

    // 远端 PR 仍 OPEN 时，reconcileClosed 拒绝取消
    const openGw: PullRequestStateGateway = {
      async getPullRequest() {
        return ok({
          number: PR_NUMBER,
          url: PR_URL,
          state: 'open',
          merged: false,
          headBranch: node.branch,
          baseBranch: 'main',
          headSha: node.headSha,
          mergeSha: null,
          mergedAt: null,
          closedAt: null,
        })
      },
    }
    const rejectOpen = await cancelManagedWorkflow(seeded.workflowId, 1, '核对关闭取消', LATER_1H, {
      reconcileClosed: { targetId, gateway: openGw },
    })
    expect(rejectOpen.ok).toBe(false)

    // 远端 PR 已关闭且未合并时，reconcileClosed 成功取消并释放 claim
    const closedGw: PullRequestStateGateway = {
      async getPullRequest() {
        return ok({
          number: PR_NUMBER,
          url: PR_URL,
          state: 'closed',
          merged: false,
          headBranch: node.branch,
          baseBranch: 'main',
          headSha: node.headSha,
          mergeSha: null,
          mergedAt: null,
          closedAt: LATER_1H,
        })
      },
    }
    const okClosed = await cancelManagedWorkflow(seeded.workflowId, 1, '核对关闭取消', LATER_1H, {
      reconcileClosed: { targetId, gateway: closedGw },
    })
    expect(okClosed.ok).toBe(true)
    if (!okClosed.ok) return
    expect(okClosed.value.status).toBe('CANCELLED')
    expect(await countActiveClaimsForWorkflow(seeded.workflowId)).toBe(0)

    const ev = await asOwner((c) =>
      c.query(
        `SELECT type FROM managed_workflow_event WHERE workflow_id=$1 AND type='ManagedWorkflowExternalCloseObservedForCancellation'`,
        [seeded.workflowId],
      ),
    )
    expect(ev.rowCount).toBe(1)
  })
})
