import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { RUN_PID_ENV, workerDatabaseUrl } from '../../../vitest.db.js'
import { findManagedIssueWorkflowStatus } from '../../cli/managed-ingress.js'
import { err, makeError, ok } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRunner,
  ManagedWorkflowTickResult,
} from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { runProjectChecks } from '../../execution/project-verification.js'
import * as db from '../../fact/db.js'
import { asOwner, asOwnerTx, asRole, closePool, getPool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitWorkspace, managedBaselineBranch } from '../../fact/git-workspace.js'
import type {
  DelegationPolicyVersion,
  JstackRoutePlan,
  TianwenDecision,
} from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { MANAGED_STAGE_CLEANUP_MS } from '../../shared/managed-limits.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  interruptAfterAuthorTurn,
  isolateStageRecovery,
} from '../../test-support/ticket-recovery.js'
import { waitForTicketLockWaiter } from '../../test-support/ticket-test-utils.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { claimActionOutbox, enqueueActionIntent, issuePermit, retryAction } from './action-store.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from './budget-evidence.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { answerCheckReobservation, requestCheckReobservation } from './check-recovery.js'
import { listCheckEvidence } from './check-store.js'
import {
  answerManagedTicketDecision,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import { computeStagePolicyDigest } from './execution-identity.js'
import { inspectWork } from './inspect-work.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import {
  applySourceRevisionToObligationLedgerInTx,
  applyTrustedCommentToObligationLedgerInTx,
  extractStageObligationSnapshot,
  inheritWorkflowObligationLedgerInTx,
  MAX_RAW_REQUEST_CHARS,
  queryWorkflowObligationLedger,
  readWorkflowSourceInTx,
  recordObligationEvidenceInTx,
  validateStageObligationVerifications,
} from './requirement-obligations.js'
import { syncManagedSpecSupplements } from './spec-supplement-sync.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { elevatedReviewSnapshotFromHandoff } from './ticket-context.js'
import { cancelManagedTicket, pauseManagedTicket, resumeManagedTicket } from './ticket-control.js'
import { loadTicketPackage, workflowEvidenceTarget } from './ticket-gates.js'
import { stageGateDigest } from './ticket-protocol.js'
import { type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import {
  claimManagedTicketTask,
  integrationConflictForTask,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import { diffDigest, probeAndIntegrateDependencyCommits } from './ticket-workspace.js'
import { materializeOneNode, validateConflictRepairScope } from './workflow-archive.js'
import { cancelManagedWorkflow } from './workflow-control.js'
import {
  reconcileStalledRootVerificationWithTianwen,
  reconcileWorkflowRootDelivery,
} from './workflow-root-verification.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import {
  claimIssue,
  claimManagedWorkflow,
  insertWorkflowEvidence,
  renewManagedWorkflowLease,
  withManagedWorkflowClaim,
  withManagedWorkflowHeartbeat,
} from './workflow-store.js'

// 这些用例会真实启动 PostgreSQL、Git 子进程并执行多阶段编排；5 秒默认预算在隔离环境中会截断正常执行。
// 仅把本文件预算提高到 30 秒，不改变产品逻辑或整仓默认值。
vi.setConfig({ testTimeout: 30_000 })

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

async function head(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD')
}

async function commitFile(cwd: string, path: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await git(cwd, 'add', path)
  await git(cwd, 'commit', '-m', `update ${path}`)
  return head(cwd)
}

function success(
  stage: 'execute' | 'verify' | 'review' | 'land',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema_version: '1.0',
    stage,
    status: 'completed',
    summary: `${stage} completed`,
    ...extra,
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

function workerWith(
  handler: (input: Parameters<ManagedTicketStageRunner>[0]) => Promise<Record<string, unknown>>,
): ManagedTicketWorker {
  return {
    harness: 'pi',
    toolInventory: workerTools,
    run: async (input) => ({
      ok: true,
      value: {
        output: (await handler(input)) as never,
        usage: ZERO_USAGE,
      },
    }),
  }
}

function happyWorker(reworkRound = 0): ManagedTicketWorker {
  return obligationVerifyingWorker(stageWorker(reworkRound))
}

function stageWorker(reworkRound = 0): ManagedTicketWorker {
  return workerWith(async (input) => {
    if (input.stage === 'execute') {
      const safe = input.package.ticket.id.replace(/[^A-Za-z0-9._-]/g, '-')
      const suffix = reworkRound === 0 ? '' : `-rework-${reworkRound}`
      const commit = await commitFile(
        input.workspace_path,
        `src/${safe}${suffix}.txt`,
        `${safe}${suffix}\n`,
      )
      return success('execute', { commit, worktree_head: commit })
    }
    const current = await head(input.workspace_path)
    if (input.stage === 'verify') {
      return success('verify', {
        worktree_head: current,
        checks: [
          {
            command: 'git status --porcelain',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('clean'),
            output_excerpt: 'clean',
          },
        ],
      })
    }
    if (input.stage === 'review') {
      const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
      if (!digest.ok) throw new Error(digest.error.detail)
      return success('review', {
        review: {
          reviewed_commit: current,
          diff_digest: digest.value,
          findings: [],
        },
      })
    }
    const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    return success('land', {
      land: {
        branch,
        commit: current,
        action_intent: {
          kind: 'push_and_pr',
          remote: 'origin',
          pr_title: `workflow ${input.package.ticket.id}`,
          pr_body: 'workflow fixture',
        },
      },
      requested_action: {
        action: 'push fixture branch to origin and open a pull request',
        reason: 'provider still describes the pr_ready handoff',
      },
    })
  })
}

function obligationVerifyingWorker(
  base: ManagedTicketWorker,
  checkCommand = 'git status --porcelain',
): ManagedTicketWorker {
  return {
    ...base,
    run: async (input) => {
      const res = await base.run(input)
      if (!res.ok) return res
      if (input.stage !== 'verify' && input.stage !== 'review') return res
      const snap = extractStageObligationSnapshot(input.context)
      if (snap.obligations.length === 0) return res
      const out = res.value.output as unknown as Record<string, unknown>
      if (out.obligation_verifications !== undefined) return res
      return {
        ...res,
        value: {
          ...res.value,
          output: {
            ...out,
            obligation_verifications: snap.obligations.map((o) =>
              input.stage === 'verify'
                ? {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `verified obligation ${o.obligation_id} at stage check`,
                    check_commands: [checkCommand],
                  }
                : {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `reviewed obligation ${o.obligation_id} against diff`,
                  },
            ),
          } as never,
        },
      }
    },
  }
}

interface SeededWorkflow {
  readonly workflowId: string
  readonly repoId: string
  readonly repo: string
  readonly worktreeRoot: string
}

function fixtureDeliveryPolicy(repoId: string): DelegationPolicyVersion {
  const at = new Date().toISOString()
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'fixture-delivery',
    version: 1,
    project_id: repoId,
    approved_by_owner: 'owner',
    approved_at: at,
    valid_from: at,
    created_at: at,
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
        required_checks: ['test'],
        mode: 'delegated',
      },
    ],
  }
}

async function seedWorkflow(
  plan: JstackRoutePlan,
  options: {
    readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    readonly externalIssue?: string
    readonly importPlan?: boolean
  } = {},
): Promise<SeededWorkflow> {
  const base = await mkdtemp(join(tmpdir(), 'keel-workflow-'))
  const repo = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await run('git', ['init', '-b', 'main', repo])
  await git(repo, 'config', 'user.name', 'Keel Test')
  await git(repo, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'README.md'), '# fixture\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-m', 'initial')
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
       VALUES($1,'local',$2,'main',$3)`,
      [repoId, `file://${repo}`, repo],
    ),
  )
  const routePackagePath = join(base, 'route-package.json')
  await writeFile(
    routePackagePath,
    JSON.stringify(
      fixtureRoutePackage(
        options.completionTarget === undefined
          ? {}
          : { completionTarget: options.completionTarget },
      ),
    ),
  )
  const created = await createManagedWorkflow(
    repoId,
    routePackagePath,
    options.importPlan === false ? '[Epic] deliver fixture' : 'deliver fixture',
    {
      scopePaths: ['src'],
      worktreeRoot,
      ...(options.externalIssue === undefined ? {} : { externalIssue: options.externalIssue }),
    },
  )
  if (!created.ok) throw new Error(created.error.detail)
  if (options.importPlan !== false) {
    const committed = await commitManagedWorkflowPlan(created.value, plan)
    if (!committed.ok) throw new Error(committed.error.detail)
  }
  return { workflowId: created.value, repoId, repo, worktreeRoot }
}

async function tickUntil(
  workflowId: string,
  worker: ManagedWorkflowWorker,
  predicate: (result: ManagedWorkflowTickResult) => boolean,
  maxTicks = 40,
  options: { readonly now?: string } = {},
): Promise<ManagedWorkflowTickResult[]> {
  const results: ManagedWorkflowTickResult[] = []
  for (let index = 0; index < maxTicks; index += 1) {
    const ticked = await tickManagedWorkflow(worker, workflowId, options)
    if (!ticked.ok) throw new Error(ticked.error.detail)
    if (ticked.value === null) break
    results.push(ticked.value)
    if (predicate(ticked.value)) break
  }
  return results
}

async function nodeRow(
  workflowId: string,
  nodeKey: string,
): Promise<{
  id: string
  status: string
  ticket_task_id: string
  scope_paths: string[]
  acceptance: string[]
}> {
  const row = await asRole('keel_control', (c) =>
    c.query(
      `SELECT id,status,ticket_task_id,scope_paths,acceptance
       FROM managed_workflow_node WHERE workflow_id=$1 AND node_key=$2`,
      [workflowId, nodeKey],
    ),
  )
  return row.rows[0] as never
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('managed workflow cancellation', () => {
  const now = () => new Date().toISOString()
  const reason = 'owner confirmed replacement workflow'

  function issuePlan(): JstackRoutePlan {
    const plan = fixtureRoutePlan('M', 2)
    return {
      ...plan,
      tickets: plan.tickets.map((ticket, index) => ({
        ...ticket,
        external_issue: `fixture/repo#${index + 1}`,
      })),
    } as JstackRoutePlan
  }

  async function materialized() {
    const seeded = await seedWorkflow(issuePlan(), { externalIssue: 'fixture/repo#parent' })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    return { ...seeded, node: await nodeRow(seeded.workflowId, 'ticket-1') }
  }

  async function actionFor(taskId: string, repoId: string) {
    return asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [taskId])
      return enqueueActionIntent(c, {
        task_id: taskId,
        project_id: repoId,
        repo_id: repoId,
        remote_url: 'https://github.com/fixture/repo.git',
        base_branch: 'main',
        head_branch: 'ai/fixture',
        head_sha: 'a'.repeat(40),
        diff_digest: 'b'.repeat(64),
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['fixture branch'],
        pr_title: 'fixture',
        pr_body: 'fixture',
        created_at: now(),
      })
    })
  }

  it('取消待答和依赖节点，保留失败证据，交接全部 claim，重复取消不释放新 owner', async () => {
    const seeded = await materialized()
    const stopWorker = workerWith(async (input) =>
      success(input.stage, { status: 'must_stop', summary: 'verify environment requires owner' }),
    )
    await tickManagedWorkflow(stopWorker, seeded.workflowId)
    const before = await asRole('keel_control', async (c) => ({
      task: (
        await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [seeded.node.ticket_task_id])
      ).rows[0],
      stages: (await c.query('SELECT * FROM managed_ticket_stage ORDER BY id')).rows,
    }))
    expect(before.task.status).toBe('WAITING_HUMAN')
    const replacement = await createManagedWorkflow(
      seeded.repoId,
      join(dirname(seeded.repo), 'route-package.json'),
      'replacement',
      { scopePaths: ['src'], worktreeRoot: join(seeded.worktreeRoot, 'replacement') },
    )
    if (!replacement.ok) throw new Error(replacement.error.detail)
    expect((await commitManagedWorkflowPlan(replacement.value, issuePlan())).ok).toBe(false)

    const cancelled = await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())
    if (!cancelled.ok) throw new Error(cancelled.error.detail)
    expect(cancelled.value.cancelledTaskIds).toEqual([seeded.node.ticket_task_id])
    expect(cancelled.value.releasedClaimIds).toHaveLength(3)
    const after = await asRole('keel_control', async (c) => ({
      task: (
        await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [seeded.node.ticket_task_id])
      ).rows[0],
      request: (
        await c.query('SELECT status FROM managed_decision_request WHERE id=$1', [
          before.task.pending_decision_id,
        ])
      ).rows[0],
      stages: (await c.query('SELECT * FROM managed_ticket_stage ORDER BY id')).rows,
    }))
    expect(after.task).toMatchObject({
      status: 'CANCELLED',
      control_generation: before.task.control_generation + 1,
      baseline_commit: before.task.baseline_commit,
      package_digest: before.task.package_digest,
      attempts: before.task.attempts,
      pending_decision_id: null,
      pending_decision_revision: null,
      lease_token: null,
    })
    expect(after.request.status).toBe('CANCELLED')
    expect(after.stages).toEqual(before.stages)
    expect(await git(before.task.worktree_path, 'status', '--porcelain')).toBe('')
    expect((await commitManagedWorkflowPlan(replacement.value, issuePlan())).ok).toBe(true)
    expect(await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).toMatchObject({
      ok: true,
      value: cancelled.value,
    })
    const active = await asRole('keel_control', (c) =>
      c.query(`SELECT * FROM managed_issue_claim WHERE status='ACTIVE'`),
    )
    expect(active.rows).toHaveLength(2)
    const old = await getManagedWorkflowProjection(seeded.workflowId)
    if (!old.ok) throw new Error(old.error.detail)
    expect(old.value.workflow.status).toBe('CANCELLED')
    expect(old.value.nodes.every((node) => node.status === 'CANCELLED')).toBe(true)
    expect((await retryManagedWorkflow(seeded.workflowId)).ok).toBe(false)
    expect(await tickManagedWorkflow(happyWorker(), seeded.workflowId)).toMatchObject({
      ok: true,
      value: null,
    })
  })

  it('拒绝错误图版本、无效参数与不存在流程，不改 claim', async () => {
    const seeded = await materialized()
    expect(await cancelManagedWorkflow(seeded.workflowId, 2, reason, now())).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect((await cancelManagedWorkflow(seeded.workflowId, -1, reason, now())).ok).toBe(false)
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, '', now())).ok).toBe(false)
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, 'bad')).ok).toBe(false)
    expect(await cancelManagedWorkflow(randomUUID(), 1, reason, now())).toMatchObject({
      ok: false,
      error: { kind: 'NOT_FOUND' },
    })
    const claims = await asRole('keel_control', (c) =>
      c.query(`SELECT id FROM managed_issue_claim WHERE status='ACTIVE'`),
    )
    expect(claims.rowCount).toBe(3)
  })

  it('拒绝正在执行的 workflow 或 ticket，保留原租约', async () => {
    const seeded = await materialized()
    const workflowClaim = await claimManagedWorkflow(new Date().toISOString(), seeded.workflowId)
    if (workflowClaim === null) throw new Error('missing workflow claim')
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(false)
    expect((await withManagedWorkflowClaim(workflowClaim, async () => true)).ok).toBe(true)
    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_workflow SET status='READY',lease_token=NULL WHERE id=$1`, [
        seeded.workflowId,
      ]),
    )
    const ticketClaim = await claimManagedTicketTask(now(), seeded.node.ticket_task_id)
    if (ticketClaim === null) throw new Error('missing ticket claim')
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(false)
    expect((await withManagedTicketClaim(ticketClaim, async () => true)).ok).toBe(true)
  })

  it('完成静止交接后拒绝旧 ticket 和 workflow 的迟到结果', async () => {
    const seeded = await materialized()
    const workflowClaim = await claimManagedWorkflow(new Date().toISOString(), seeded.workflowId)
    const ticketClaim = await claimManagedTicketTask(now(), seeded.node.ticket_task_id)
    if (workflowClaim === null || ticketClaim === null) throw new Error('missing claim')
    await pauseManagedTicket(seeded.node.ticket_task_id, 'quiesce', now())
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_workflow SET status='PAUSED',lease_token=NULL,lease_until=NULL WHERE id=$1`,
        [seeded.workflowId],
      ),
    )
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(true)
    expect((await withManagedTicketClaim(ticketClaim, async () => true)).ok).toBe(false)
    expect((await withManagedWorkflowClaim(workflowClaim, async () => true)).ok).toBe(false)
  })

  it('保留 FAILED 节点原状态，取消父流程后不可重试', async () => {
    const seeded = await materialized()
    await pauseManagedTicket(seeded.node.ticket_task_id, 'failed verification', now())
    await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('FAILED')
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(true)
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('FAILED')
    expect((await retryManagedWorkflow(seeded.workflowId, 'ticket-1')).ok).toBe(false)
  })

  it('原单正常完成后释放父流程占用，保留历史工作流和已归档子单所有权', async () => {
    const externalIssue = 'fixture/repo#parent'
    const seeded = await seedWorkflow(issuePlan(), {
      externalIssue,
      completionTarget: 'branch_ready',
    })
    const trace = await tickUntil(
      seeded.workflowId,
      happyWorker(),
      (step) => step.status === 'DONE',
    )
    expect(trace.at(-1)?.status).toBe('DONE')
    const claims = await asRole('keel_control', (c) =>
      c.query(
        'SELECT owner_kind,status FROM managed_issue_claim WHERE repo_id=$1 ORDER BY owner_kind',
        [seeded.repoId],
      ),
    )
    expect(claims.rows).toEqual([
      { owner_kind: 'managed_node', status: 'ACTIVE' },
      { owner_kind: 'managed_node', status: 'ACTIVE' },
      { owner_kind: 'managed_workflow', status: 'RELEASED' },
    ])
    expect(await findManagedIssueWorkflowStatus(seeded.repoId, externalIssue)).toBe('DONE')
  })

  it('显式登记可修复明确终态父单的旧占用；扫描不自动重开，其他旧单无写入', async () => {
    const ref = 'fixture/repo#old'
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), { externalIssue: ref })
    await asOwner((c) =>
      c.query("UPDATE managed_workflow SET status='CANCELLED' WHERE id=$1", [seeded.workflowId]),
    )
    expect(await findManagedIssueWorkflowStatus(seeded.repoId, ref)).toBe('CANCELLED')
    const replacement = await createManagedWorkflow(
      seeded.repoId,
      join(dirname(seeded.repo), 'route-package.json'),
      'new explicit order',
      {
        externalIssue: ref,
        scopePaths: ['src'],
        worktreeRoot: join(seeded.worktreeRoot, 'explicit'),
      },
    )
    if (!replacement.ok) throw new Error(replacement.error.detail)
    const rows = (
      await asRole('keel_control', (c) =>
        c.query(
          'SELECT owner_id,status FROM managed_issue_claim WHERE repo_id=$1 AND issue_ref=$2 ORDER BY status',
          [seeded.repoId, ref],
        ),
      )
    ).rows
    expect(rows).toEqual([
      { owner_id: replacement.value, status: 'ACTIVE' },
      { owner_id: seeded.workflowId, status: 'RELEASED' },
    ])
  })
  it('保留已归档前驱及其 claim，只释放未完成后继', async () => {
    const seeded = await seedWorkflow(issuePlan(), { completionTarget: 'branch_ready' })
    for (let tick = 0; tick < 10; tick += 1) {
      await tickManagedWorkflow(happyWorker(), seeded.workflowId)
      if ((await nodeRow(seeded.workflowId, 'ticket-1')).status === 'ARCHIVED') break
    }
    const first = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(first.status).toBe('ARCHIVED')
    const cancelled = await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())
    if (!cancelled.ok) throw new Error(cancelled.error.detail)
    expect(cancelled.value.releasedClaimIds).toHaveLength(1)
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('ARCHIVED')
    const active = await asRole('keel_control', (c) =>
      c.query(`SELECT owner_id FROM managed_issue_claim WHERE status='ACTIVE'`),
    )
    expect(active.rows).toEqual([{ owner_id: first.id }])
  })

  it('并发持有 ticket 锁时快速返回冲突，事务没有部分取消', async () => {
    const seeded = await materialized()
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        seeded.node.ticket_task_id,
      ])
      expect(await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).toMatchObject({
        ok: false,
        error: { kind: 'CONFLICT' },
      })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(true)
  })

  it('阻断尚未执行的 outbox，重试不能复活动作', async () => {
    const seeded = await materialized()
    const action = await actionFor(seeded.node.ticket_task_id, seeded.repoId)
    const cancelled = await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())
    if (!cancelled.ok) throw new Error(cancelled.error.detail)
    expect(cancelled.value.blockedOutboxIds).toEqual([action.outboxId])
    const outbox = await asRole('keel_control', (c) =>
      c.query('SELECT status FROM managed_action_outbox WHERE id=$1', [action.outboxId]),
    )
    expect(outbox.rows[0].status).toBe('BLOCKED')
    await expect(retryAction(action.outboxId, now())).rejects.toThrow(
      'managed ticket terminal record is immutable',
    )
    const after = await asRole('keel_control', (c) =>
      c.query('SELECT status FROM managed_action_outbox WHERE id=$1', [action.outboxId]),
    )
    expect(after.rows[0].status).toBe('BLOCKED')
  })

  it('许可被 gateway 共享锁定时立即冲突且零副作用，释放锁后撤销许可并完成交接', async () => {
    const seeded = await materialized()
    const action = await actionFor(seeded.node.ticket_task_id, seeded.repoId)
    const at = now()
    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'fixture-delivery',
      version: 1,
      project_id: seeded.repoId,
      approved_by_owner: 'owner',
      approved_at: at,
      valid_from: at,
      created_at: at,
      rules: [
        {
          id: 'push-pr',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
    }
    const recorded = await recordDelegationPolicy(policy)
    if (!recorded.ok) throw new Error(recorded.error.detail)
    const claim = await claimActionOutbox(at)
    if (claim === null) throw new Error('missing action claim')
    const permit = await issuePermit(
      claim,
      {
        ok: true,
        kind: 'delegation_policy',
        policy_id: policy.id,
        policy_version: 1,
        rule_id: 'push-pr',
        digest: 'a'.repeat(64),
        required_checks: [],
        budget: {},
      },
      at,
    )
    const snapshot = () =>
      asRole('keel_control', async (c) => ({
        workflow: (await c.query('SELECT * FROM managed_workflow')).rows,
        tasks: (await c.query('SELECT * FROM managed_ticket_task')).rows,
        outbox: (await c.query('SELECT * FROM managed_action_outbox')).rows,
        permits: (await c.query('SELECT * FROM managed_execution_permit')).rows,
        claims: (await c.query('SELECT * FROM managed_issue_claim ORDER BY id')).rows,
        events: (await c.query('SELECT * FROM managed_workflow_event ORDER BY seq')).rows,
      }))
    const before = await snapshot()
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM managed_execution_permit WHERE id=$1 FOR SHARE', [
        permit.id,
      ])
      await expect(
        cancelManagedWorkflow(seeded.workflowId, 1, reason, now()),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      expect(await snapshot()).toEqual(before)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    const cancelled = await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())
    expect(cancelled).toMatchObject({
      ok: true,
      value: { blockedOutboxIds: [action.outboxId] },
    })
    const after = await snapshot()
    expect(after.permits[0].status).toBe('REVOKED')
    expect(after.outbox[0].status).toBe('BLOCKED')
  })

  it('并发人工答复持有 decision 锁时不死锁，也不留下部分取消', async () => {
    const seeded = await materialized()
    await tickManagedWorkflow(
      workerWith(async (input) => success(input.stage, { status: 'must_stop' })),
      seeded.workflowId,
    )
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(
        'SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1 FOR UPDATE',
        [seeded.node.ticket_task_id],
      )
      expect(await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).toMatchObject({
        ok: false,
        error: { kind: 'CONFLICT' },
      })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('WAITING_HUMAN')
    expect((await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).ok).toBe(true)
  })

  it.each(['EXECUTING', 'UNCERTAIN', 'SUCCEEDED'])(
    '%s 外部动作阻止所有权交接，原状态和 claim 不变',
    async (status) => {
      const seeded = await materialized()
      const action = await actionFor(seeded.node.ticket_task_id, seeded.repoId)
      await asRole('keel_control', async (c) => {
        await c.query(`UPDATE managed_action_outbox SET status='LEASED' WHERE id=$1`, [
          action.outboxId,
        ])
        await c.query(`UPDATE managed_action_outbox SET status='EXECUTING' WHERE id=$1`, [
          action.outboxId,
        ])
        if (status !== 'EXECUTING') {
          await c.query(`UPDATE managed_action_outbox SET status=$2 WHERE id=$1`, [
            action.outboxId,
            status,
          ])
        }
      })
      expect(await cancelManagedWorkflow(seeded.workflowId, 1, reason, now())).toMatchObject({
        ok: false,
        error: { kind: 'CONFLICT' },
      })
      const active = await asRole('keel_control', (c) =>
        c.query(`SELECT id FROM managed_issue_claim WHERE status='ACTIVE'`),
      )
      expect(active.rowCount).toBe(3)
    },
  )
})

describe('managed workflow runtime', () => {
  it.each([
    'remote_head_changed',
    'closed_unmerged',
    'merged_missing_evidence',
    'reobserved',
  ] as const)('checks the current bound PR and local archive evidence for %s', async (scenario) => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), { completionTarget: 'pr_ready' })
    expect(await recordDelegationPolicy(fixtureDeliveryPolicy(seeded.repoId))).toMatchObject({
      ok: true,
    })
    const stageWorker = workerWith(async (input) => {
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      const output = { ...result.value.output } as Record<string, unknown>
      delete output.requested_action
      return output
    })
    await tickUntil(seeded.workflowId, stageWorker, (result) => result.status === 'WAITING_GATEWAY')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const headSha = await head(worktree)
    const headBranch = await git(worktree, 'branch', '--show-current')
    const prUrl = 'https://example.test/pull/7'
    const action = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          return ok({ number: 7, url: prUrl, created: true })
        },
      },
    })
    expect(action).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    const [view] = await listCheckEvidence({ taskId: node.ticket_task_id })
    if (view === undefined) throw new Error('fixture 缺少绑定 PR')
    let checkConclusion = scenario === 'reobserved' ? 'failure' : 'success'
    const observeChecks = () =>
      runCheckGatewayOnce({
        checks: {
          async observeRequiredChecks(input) {
            return ok({
              ...input,
              repo: 'acme/workflow',
              prUrl,
              prState: 'open',
              headBranch,
              baseBranch: 'main',
              headSha,
              checks: [
                {
                  name: 'test',
                  source: 'check_run',
                  conclusion: checkConclusion,
                  externalId: checkConclusion,
                  detailsUrl: null,
                },
              ],
            })
          },
        },
      })
    const pullRequests: NonNullable<ManagedWorkflowWorker['pullRequests']> = {
      async getPullRequest(input) {
        expect(input).toEqual({
          repoId: seeded.repoId,
          remoteUrl: `file://${seeded.repo}`,
          number: 7,
        })
        return ok({
          number: 7,
          url: prUrl,
          state:
            scenario === 'closed_unmerged' || scenario === 'merged_missing_evidence'
              ? 'closed'
              : 'open',
          merged: scenario === 'merged_missing_evidence',
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headBranch,
          baseBranch: 'main',
          headSha: scenario === 'remote_head_changed' ? 'b'.repeat(40) : headSha,
        })
      },
    }
    const worker = { ...stageWorker, pullRequests }
    expect(await observeChecks()).toMatchObject({
      ok: true,
      value: { status: scenario === 'reobserved' ? 'FAILED' : 'READY' },
    })
    if (scenario === 'merged_missing_evidence') {
      await asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_workflow_evidence SET status='INVALIDATED',invalidated_at=now(),
             invalidated_reason='fixture invalidated verify'
           WHERE node_id=$1 AND stage='verify'`,
          [node.id],
        ),
      )
    }
    if (scenario === 'reobserved') {
      expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED' },
      })
      const requested = await requestCheckReobservation(view.target.id, new Date().toISOString())
      if (!requested.ok) throw new Error(requested.error.detail)
      expect(
        await answerCheckReobservation(
          {
            targetId: view.target.id,
            requestId: requested.value.id,
            revision: requested.value.revision,
            optionId: 'option-1',
          },
          pullRequests,
        ),
      ).toMatchObject({ ok: true, value: { status: 'CHECKING' } })
      checkConclusion = 'success'
      expect(await observeChecks()).toMatchObject({ ok: true, value: { status: 'READY' } })
    }
    const result = await tickManagedWorkflow(worker, seeded.workflowId)
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    const archived = scenario === 'reobserved'
    const closedUnmerged = scenario === 'closed_unmerged'
    expect(result).toMatchObject({
      ok: true,
      value: { status: archived ? 'DONE' : closedUnmerged ? 'CANCELLED' : 'PAUSED' },
    })
    expect(projection.value.nodes[0]?.status).toBe(
      archived ? 'ARCHIVED' : closedUnmerged ? 'CANCELLED' : 'FAILED',
    )
    expect(
      projection.value.evidence.filter((evidence) => evidence.stage === 'archive'),
    ).toHaveLength(Number(archived))
    if (scenario === 'remote_head_changed')
      expect(projection.value.workflow.last_error).toContain('head 已变化')
    if (closedUnmerged) {
      expect(projection.value.workflow.last_error).toContain('PR_CLOSED_UNMERGED')
      const activeClaims = await asOwner((c) =>
        c.query(
          `SELECT id FROM managed_issue_claim WHERE owner_kind='managed_workflow' AND owner_id=$1 AND status='ACTIVE'`,
          [seeded.workflowId],
        ),
      )
      expect(activeClaims.rowCount).toBe(0)
    }
    if (scenario === 'merged_missing_evidence') {
      expect(projection.value.workflow.last_error).toContain('PR_MERGED_EVIDENCE_MISSING')
      const id = (
        await asOwner((c) =>
          c.query('SELECT id FROM managed_check_target WHERE task_id=$1', [node.ticket_task_id]),
        )
      ).rows[0].id as string
      const cancel = (reconcileMerged?: { targetId: string; gateway: typeof pullRequests }) =>
        cancelManagedWorkflow(
          seeded.workflowId,
          1,
          '只结束本地跟踪；不代表通过验收',
          new Date().toISOString(),
          reconcileMerged ? { reconcileMerged } : {},
        )
      expect((await cancel()).ok).toBe(false)
      expect((await cancel({ targetId: id, gateway: pullRequests })).ok).toBe(false) // 远端没有合并 SHA
      const response = await cancel({
        targetId: id,
        gateway: {
          async getPullRequest(input) {
            const remote = await pullRequests.getPullRequest(input)
            return remote.ok ? ok({ ...remote.value, mergeSha: 'c'.repeat(40) }) : remote
          },
        },
      })
      expect(response).toMatchObject({ ok: true, value: { status: 'CANCELLED' } })
      const end = await getManagedWorkflowProjection(seeded.workflowId)
      if (!end.ok) throw new Error(end.error.detail)
      expect(end.value.evidence.filter((e) => e.stage === 'archive')).toHaveLength(0)
      expect(end.value.workflow.status).toBe('CANCELLED')
    }
    expect(await tickManagedWorkflow(worker, seeded.workflowId)).toEqual({ ok: true, value: null })
  })

  it.each(['pr_ready', 'merged'] as const)(
    'archive 在 PR 返工后使用与当前交付证据匹配的 SHA_2 READY check target（%s）',
    async (scenario) => {
      const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), { completionTarget: scenario })
      // 让 merged 场景的 check-gateway 自动合并评估稳定降级为 PR_READY + WAITING_HUMAN，
      // 以便用受控 rework 决策模拟 PR 返工，而不是让自动 merge_pr 抢先进入 MERGING。
      await asOwner((c) =>
        c.query(`UPDATE repo SET protected_paths=$2::jsonb WHERE id=$1`, [
          seeded.repoId,
          JSON.stringify(['src/**']),
        ]),
      )
      expect(await recordDelegationPolicy(fixtureDeliveryPolicy(seeded.repoId))).toMatchObject({
        ok: true,
      })
      const roundWorker = (round: number) =>
        workerWith(async (input) => {
          const result = await happyWorker(round).run(input)
          if (!result.ok) throw new Error(result.error.detail)
          const output = { ...result.value.output } as Record<string, unknown>
          delete output.requested_action
          return output
        })
      const stageWorker = roundWorker(0)
      const reworkStageWorker = roundWorker(1)
      await tickUntil(
        seeded.workflowId,
        stageWorker,
        (result) => result.status === 'WAITING_GATEWAY',
      )
      const node = await nodeRow(seeded.workflowId, 'ticket-1')
      const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
      const sha1 = await head(worktree)
      const headBranch = await git(worktree, 'branch', '--show-current')
      const prUrl = 'https://example.test/pull/7'
      const mergeSha = '9'.repeat(40)
      const pushDeps = {
        push: new GitCliPushGateway(),
        pullRequests: {
          async createPullRequest() {
            return ok({ number: 7, url: prUrl, created: true })
          },
        },
      }
      expect(await runActionGatewayOnce(pushDeps)).toMatchObject({
        ok: true,
        value: { status: 'SUCCEEDED' },
      })
      let prHead = sha1
      let prState: 'open' | 'closed' = 'open'
      let prMerged = false
      const observeChecks = () =>
        runCheckGatewayOnce({
          checks: {
            async observeRequiredChecks(input) {
              return ok({
                ...input,
                repo: 'acme/workflow',
                prUrl,
                prState: 'open',
                headBranch,
                baseBranch: 'main',
                headSha: prHead,
                checks: [
                  {
                    name: 'test',
                    source: 'check_run',
                    conclusion: 'success',
                    externalId: 'success',
                    detailsUrl: null,
                  },
                ],
              })
            },
          },
        })
      expect(await observeChecks()).toMatchObject({ ok: true, value: { status: 'READY' } })
      const firstRound = await listCheckEvidence({ taskId: node.ticket_task_id })
      expect(firstRound).toHaveLength(1)
      expect(firstRound[0]?.target).toMatchObject({ status: 'READY', head_sha: sha1 })

      // 模拟 PR 返工：把 ticket 退回 execute，产生 SHA_2 并重新跑完 land 与 required checks。
      // merged 场景下检查先落证据，合并判定因门禁请求人工处理；
      // resolveManagedPrDecision 对 PR_READY 与 WAITING_HUMAN 都按同一受控返工路径写回 handoff。
      const rework = await resolveManagedPrDecision({
        taskId: node.ticket_task_id,
        decision: 'rework',
        headSha: sha1,
        feedback: '返工修复',
        now: new Date().toISOString(),
      })
      expect(rework).toMatchObject({ ok: true, value: { status: 'READY' } })
      for (let index = 0; index < 4; index += 1) {
        const ticked = await tickManagedTicket(reworkStageWorker, node.ticket_task_id)
        if (!ticked.ok) throw new Error(ticked.error.detail)
      }
      const sha2 = await head(worktree)
      expect(sha2).not.toBe(sha1)
      prHead = sha2
      expect(await runActionGatewayOnce(pushDeps)).toMatchObject({
        ok: true,
        value: { status: 'SUCCEEDED' },
      })
      expect(await observeChecks()).toMatchObject({ ok: true, value: { status: 'READY' } })
      const reworked = await listCheckEvidence({ taskId: node.ticket_task_id })
      const ready = reworked.filter((entry) => entry.target.status === 'READY')
      expect(ready).toHaveLength(2)
      expect(ready.find((entry) => entry.target.head_sha === sha1)).toBeDefined()
      const sha2Target = ready.find((entry) => entry.target.head_sha === sha2)
      if (sha2Target === undefined) throw new Error('缺少 SHA_2 的 READY check target')

      if (scenario === 'merged') {
        await asRole('keel_control', async (c) => {
          const enqueued = await enqueueActionIntent(c, {
            task_id: node.ticket_task_id,
            project_id: seeded.repoId,
            repo_id: seeded.repoId,
            action: 'merge_pr',
            remote_url: `file://${seeded.repo}`,
            base_branch: 'main',
            head_branch: headBranch,
            head_sha: sha2,
            diff_digest: sha2Target.target.diff_digest,
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [`file://${seeded.repo}`, 'base:main'],
            pr_title: 'merge fixture',
            pr_body: 'merge fixture',
            pr_number: 7,
            merge_method: 'squash',
            delete_branch: false,
            created_at: new Date().toISOString(),
          })
          // outbox 状态机只允许 PENDING→LEASED→EXECUTING→SUCCEEDED，逐级推进以写入合并结果。
          await c.query(`UPDATE managed_action_outbox SET status='LEASED' WHERE id=$1`, [
            enqueued.outboxId,
          ])
          await c.query(`UPDATE managed_action_outbox SET status='EXECUTING' WHERE id=$1`, [
            enqueued.outboxId,
          ])
          await c.query(
            `UPDATE managed_action_outbox SET status='SUCCEEDED',result=$2::jsonb WHERE id=$1`,
            [enqueued.outboxId, JSON.stringify({ merge: { merge_sha: mergeSha } })],
          )
          const merged = await c.query(
            `UPDATE managed_ticket_task
             SET status='MERGED',handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,updated_at=now()
             WHERE id=$1 AND status IN ('PR_READY','WAITING_HUMAN')`,
            [
              node.ticket_task_id,
              JSON.stringify({
                merge_gate: {
                  pr_number: 7,
                  pr_url: prUrl,
                  head_sha: sha2,
                  merge_sha: mergeSha,
                  merge_method: 'squash',
                  branch_deleted: false,
                  merged_at: new Date().toISOString(),
                },
              }),
            ],
          )
          if (merged.rowCount !== 1) throw new Error('无法把 ticket 置为 MERGED')
        })
        prState = 'closed'
        prMerged = true
      }

      const pullRequests: NonNullable<ManagedWorkflowWorker['pullRequests']> = {
        async getPullRequest() {
          return ok({
            number: 7,
            url: prUrl,
            state: prState,
            merged: prMerged,
            mergedAt: null,
            mergeSha: prMerged ? mergeSha : null,
            closedAt: null,
            headBranch,
            baseBranch: 'main',
            headSha: prHead,
          })
        },
      }
      const result = await tickManagedWorkflow({ ...stageWorker, pullRequests }, seeded.workflowId)
      expect(result).toMatchObject({ ok: true, value: { status: 'DONE' } })
      const projection = await getManagedWorkflowProjection(seeded.workflowId)
      if (!projection.ok) throw new Error(projection.error.detail)
      expect(projection.value.workflow.status).toBe('DONE')
      expect(projection.value.nodes[0]?.status).toBe('ARCHIVED')
      const archive = projection.value.evidence.find((entry) => entry.stage === 'archive')
      expect(archive?.input_commit).toBe(sha2)
      expect(archive?.evidence).toMatchObject({
        head_sha: sha2,
        pr: { target_id: sha2Target.target.id, head_sha: sha2 },
      })
      if (scenario === 'merged') {
        expect(archive?.evidence).toMatchObject({
          merge_gate: { head_sha: sha2, merge_sha: mergeSha },
          remote_pr: { disposition: 'MERGED', mergeSha },
        })
      }
      const settled = await listCheckEvidence({ taskId: node.ticket_task_id })
      expect(settled.filter((entry) => entry.target.status === 'READY')).toHaveLength(2)
    },
  )

  it('does not materialize a dependent ticket before its predecessor passes archive', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('M', 2), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    for (let index = 0; index < 4; index += 1) {
      const ticked = await tickManagedTicket(happyWorker(), node.ticket_task_id)
      if (!ticked.ok) throw new Error(ticked.error.detail)
    }
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_workflow_evidence SET status='INVALIDATED',
           invalidated_at=now(),invalidated_reason='invalid predecessor evidence'
         WHERE node_id=$1 AND stage='verify'`,
        [node.id],
      ),
    )
    const result = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value?.status).toBe('PAUSED')
    expect((await nodeRow(seeded.workflowId, 'ticket-2')).status).toBe('PENDING')
  })

  it.each(['invalidated_verify', 'dirty_worktree', 'wrong_check_head'] as const)(
    'refuses archive with %s even when all four stages succeeded',
    async (problem) => {
      const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
        completionTarget: problem === 'wrong_check_head' ? 'pr_ready' : 'branch_ready',
      })
      await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
      const node = await nodeRow(seeded.workflowId, 'ticket-1')
      const worker = workerWith(async (input) => {
        const result = await happyWorker().run(input)
        if (!result.ok) throw new Error(result.error.detail)
        const output = { ...result.value.output } as Record<string, unknown>
        delete output.requested_action
        return output
      })
      for (let index = 0; index < 4; index += 1) {
        const ticked = await tickManagedTicket(worker, node.ticket_task_id)
        if (!ticked.ok) throw new Error(ticked.error.detail)
      }
      const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
      if (problem === 'invalidated_verify') {
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_workflow_evidence SET status='INVALIDATED',
               invalidated_at=now(),invalidated_reason='operator invalidated proof'
             WHERE node_id=$1 AND stage='verify'`,
            [node.id],
          ),
        )
      } else if (problem === 'dirty_worktree') {
        await writeFile(join(worktree, 'src', 'unverified.txt'), 'drift\n')
      } else {
        const current = await head(worktree)
        const baseline = await git(seeded.repo, 'rev-parse', 'HEAD')
        const diff = await diffDigest(worktree, baseline, current)
        if (!diff.ok) throw new Error(diff.error.detail)
        await asOwner((c) =>
          c.query(
            `UPDATE managed_ticket_task SET status='PR_READY',handoff=$2::jsonb WHERE id=$1`,
            [
              node.ticket_task_id,
              JSON.stringify({
                head_sha: current,
                diff_digest: diff.value,
                check_gate: {
                  status: 'READY',
                  head_sha: '0'.repeat(40),
                  evidence_digest: sha256Text('stale checks'),
                },
              }),
            ],
          ),
        )
      }
      const result = await tickManagedWorkflow(worker, seeded.workflowId)
      if (!result.ok) throw new Error(result.error.detail)
      expect(result.value?.status).toBe('PAUSED')
      const projection = await getManagedWorkflowProjection(seeded.workflowId)
      if (!projection.ok) throw new Error(projection.error.detail)
      expect(projection.value.workflow.last_error).toContain('archive')
      expect(projection.value.evidence.some((e) => e.stage === 'archive')).toBe(false)
      const idle = await tickManagedWorkflow(worker, seeded.workflowId)
      expect(idle).toEqual({ ok: true, value: null })
      if (problem === 'dirty_worktree') {
        await unlink(join(worktree, 'src', 'unverified.txt'))
        const retried = await retryManagedWorkflow(seeded.workflowId, 'ticket-1')
        expect(retried.ok).toBe(true)
        const archived = await tickManagedWorkflow(worker, seeded.workflowId)
        if (!archived.ok) throw new Error(archived.error.detail)
        expect(archived.value?.status).toBe('DONE')
        const attempts = await asRole('keel_control', (c) =>
          c.query('SELECT id FROM managed_ticket_stage WHERE task_id=$1', [node.ticket_task_id]),
        )
        expect(attempts.rowCount).toBe(4)
      }
    },
  )

  it('persists planning workspace failures before reporting PAUSED', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), { importPlan: false })
    await asOwner((c) =>
      c.query('UPDATE repo SET local_path=$2 WHERE id=$1', [
        seeded.repoId,
        join(seeded.repo, 'missing'),
      ]),
    )
    const result = await tickManagedWorkflow(
      {
        ...happyWorker(),
        plan: async () => {
          throw new Error('planner must not run')
        },
      },
      seeded.workflowId,
    )
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value).toMatchObject({ status: 'PAUSED', action: 'workspace_error' })
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.workflow).toMatchObject({
      status: 'PAUSED',
      lease_token: null,
      lease_until: null,
      last_error: result.value?.error,
    })
  })

  it.each(['自动规划', '手动导入'])('%s保存规范化的目录 scope 和计划摘要', async (source) => {
    const canonicalPlan = fixtureRoutePlan('S', 1)
    const planWithTrailingSlash = structuredClone(canonicalPlan)
    const firstTicket = planWithTrailingSlash.tickets[0]
    if (firstTicket === undefined) throw new Error('expected ticket in fixtureRoutePlan')
    firstTicket.scope_paths = ['src/']
    const seeded = await seedWorkflow(canonicalPlan, { importPlan: false })

    if (source === '自动规划') {
      const worker: ManagedWorkflowWorker = {
        ...happyWorker(),
        plan: async () => ({
          ok: true,
          value: { output: planWithTrailingSlash, usage: ZERO_USAGE },
        }),
      }
      expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
        ok: true,
        value: { status: 'READY', action: 'planned' },
      })
    } else {
      expect(
        await commitManagedWorkflowPlan(seeded.workflowId, planWithTrailingSlash),
      ).toMatchObject({
        ok: true,
        value: { version: 1 },
      })
    }

    const graph = await asRole('keel_control', (c) =>
      c.query('SELECT plan, plan_digest FROM managed_workflow_graph WHERE workflow_id=$1', [
        seeded.workflowId,
      ]),
    )
    expect(graph.rows).toEqual([
      { plan: canonicalPlan, plan_digest: sha256CanonicalJson(canonicalPlan) },
    ])
    expect(await nodeRow(seeded.workflowId, 'ticket-1')).toMatchObject({ scope_paths: ['src'] })
  })

  it('给固定包补充 ticket 身份规则，重试只携带最近一次规划拒绝原因', async () => {
    const validPlan = fixtureRoutePlan('M', 2)
    const externalIssue = 'fixture/repo#215'
    const seeded = await seedWorkflow(validPlan, { externalIssue, importPlan: false })
    const [firstTicket, secondTicket] = validPlan.tickets
    if (firstTicket === undefined || secondTicket === undefined)
      throw new Error('测试需要两个 ticket')
    const withDuplicateId: JstackRoutePlan = {
      ...validPlan,
      tickets: [
        { ...firstTicket, ticket_id: '215' },
        { ...secondTicket, ticket_id: '215' },
      ],
    }
    const withDuplicateIssue: JstackRoutePlan = {
      ...validPlan,
      tickets: [
        { ...firstTicket, external_issue: externalIssue },
        { ...secondTicket, external_issue: externalIssue },
      ],
    }
    const prompts: string[] = []
    const worker: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async ({ context }) => {
        prompts.push(context.sections.map((entry) => entry.content).join('\n'))
        const output = [withDuplicateId, withDuplicateIssue][prompts.length - 1] ?? validPlan
        return { ok: true, value: { output, usage: ZERO_USAGE } }
      },
    }

    for (const reason of [
      'SCHEMA_VIOLATION: ticket_id 重复：215',
      `SCHEMA_VIOLATION: external_issue 重复：${externalIssue}`,
    ]) {
      expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED', action: 'plan_rejected', error: reason },
      })
      expect(await retryManagedWorkflow(seeded.workflowId)).toMatchObject({
        ok: true,
        value: { status: 'ROUTING' },
      })
    }
    expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
      ok: true,
      value: { status: 'READY', action: 'planned' },
    })
    const [first, second, third] = prompts
    expect(first).toContain('# plan\n')
    expect(first).toContain('ticket_id` 在图内唯一')
    expect(first).toContain('`external_issue` 留空（省略字段）')
    expect(first).toContain(`"external_issue":"${externalIssue}"`)
    expect(first).not.toContain('上一次 plan 校验拒绝')
    expect(second).toContain('ticket_id 重复：215')
    expect(third).toContain(`external_issue 重复：${externalIssue}`)
    expect(third).not.toContain('ticket_id 重复：215')
  })

  it('环境失败后的规划重试不再携带更早的校验拒绝', async () => {
    const validPlan = fixtureRoutePlan('S', 1)
    const seeded = await seedWorkflow(validPlan, { importPlan: false })
    const prompts: string[] = []
    const worker: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async ({ context }) => {
        prompts.push(context.sections.map((entry) => entry.content).join('\n'))
        if (prompts.length === 1)
          return { ok: true, value: { output: fixtureRoutePlan('S', 2), usage: ZERO_USAGE } }
        if (prompts.length === 2)
          return {
            ok: false,
            error: makeError('CAPABILITY_UNSUPPORTED', 'offline'),
            usage: ZERO_USAGE,
          }
        return { ok: true, value: { output: validPlan, usage: ZERO_USAGE } }
      },
    }
    for (const [action, error] of [
      ['plan_rejected', 'SCHEMA_VIOLATION: route S 需要 1..1 个 ticket，实际 2'],
      ['plan_failed', 'CAPABILITY_UNSUPPORTED: offline'],
    ]) {
      expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED', action, error },
      })
      expect((await retryManagedWorkflow(seeded.workflowId)).ok).toBe(true)
    }
    expect(await tickManagedWorkflow(worker, seeded.workflowId)).toMatchObject({
      ok: true,
      value: { status: 'READY', action: 'planned' },
    })
    expect(prompts[1]).toContain('route S 需要 1..1 个 ticket，实际 2')
    expect(prompts[2]).not.toContain('上一次 plan 校验拒绝')
  })

  it('renews a live workflow claim while an inline operation exceeds its initial lease', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const claim = await claimManagedWorkflow(new Date().toISOString(), seeded.workflowId, 2)
    expect(claim).not.toBeNull()
    if (claim === null) return
    // 不睡数秒：缩短这一条认领的剩余有效期，heartbeat 按实际 token 重新续约。
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_workflow SET lease_until=clock_timestamp() + interval '90 milliseconds'
         WHERE id=$1 AND lease_token=$2`,
        [seeded.workflowId, claim.token],
      ),
    )
    const guarded = await withManagedWorkflowHeartbeat(
      claim,
      2,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 160))
        return 'completed'
      },
      15,
    )
    expect(guarded).toEqual({ ok: true, value: 'completed' })
    const settled = await withManagedWorkflowClaim(claim, async (c) =>
      c.query(`SELECT lease_until > clock_timestamp() AS live FROM managed_workflow WHERE id=$1`, [
        seeded.workflowId,
      ]),
    )
    expect(settled.ok).toBe(true)
    if (settled.ok) expect(settled.value.rows[0]?.live).toBe(true)
  })

  it('never renews an expired or replaced workflow token', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1))
    const claim = await claimManagedWorkflow(new Date().toISOString(), seeded.workflowId, 2)
    expect(claim).not.toBeNull()
    if (claim === null) return
    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_workflow SET lease_token=$2 WHERE id=$1`, [
        seeded.workflowId,
        randomUUID(),
      ]),
    )
    const renewed = await renewManagedWorkflowLease(claim, 2)
    expect(renewed.ok).toBe(false)
    if (!renewed.ok) expect(renewed.error.kind).toBe('CONFLICT')
    const guarded = await withManagedWorkflowHeartbeat(
      claim,
      2,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 65))
        return 'late-result'
      },
      10,
    )
    expect(guarded.ok).toBe(false)
    if (!guarded.ok) expect(guarded.error.kind).toBe('CONFLICT')
  })

  it('holds its workflow lease while a ticket stage is executing', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const worker = workerWith(async (input) => {
      const concurrent = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
      expect(concurrent).toEqual({ ok: true, value: null })
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      return result.value.output as unknown as Record<string, unknown>
    })
    const ticked = await tickManagedWorkflow(worker, seeded.workflowId)
    if (!ticked.ok) throw new Error(ticked.error.detail)
    expect(ticked.value?.action).toBe('ticketed')
  })

  it('sizes the workflow and ticket leases to the longest run the worker declares', async () => {
    const maxRunMs = 7_200_000
    const floor = (maxRunMs + MANAGED_STAGE_CLEANUP_MS) / 1000
    const remaining = (table: 'managed_workflow' | 'managed_ticket_task', id: string) =>
      asRole('keel_control', async (c) => {
        const row = await c.query<{ seconds: number }>(
          `SELECT EXTRACT(EPOCH FROM (lease_until-clock_timestamp()))::float8 AS seconds
           FROM ${table} WHERE id=$1`,
          [id],
        )
        return row.rows[0]?.seconds
      })

    // 路线规划在 workflow 租约内联执行。
    const planning = await seedWorkflow(fixtureRoutePlan('S', 1), { importPlan: false })
    let whilePlanning: number | undefined
    const planned = await tickManagedWorkflow(
      {
        ...happyWorker(),
        maxRunMs,
        plan: async () => {
          whilePlanning = await remaining('managed_workflow', planning.workflowId)
          return { ok: true, value: { output: fixtureRoutePlan('S', 1), usage: ZERO_USAGE } }
        },
      },
      planning.workflowId,
    )
    if (!planned.ok) throw new Error(planned.error.detail)
    expect(planned.value?.action).toBe('planned')
    expect(whilePlanning).toBeGreaterThan(floor)
    expect(whilePlanning).toBeLessThanOrEqual(floor + 60)

    // ticket 阶段同样在 workflow 租约内联执行，两个租约都要覆盖它。
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    let whileRunning: { workflow: number | undefined; ticket: number | undefined } | undefined
    const worker: ManagedTicketWorker = {
      ...workerWith(async (input) => {
        whileRunning = {
          workflow: await remaining('managed_workflow', seeded.workflowId),
          ticket: await remaining('managed_ticket_task', node.ticket_task_id),
        }
        const result = await happyWorker().run(input)
        if (!result.ok) throw new Error(result.error.detail)
        return result.value.output as unknown as Record<string, unknown>
      }),
      maxRunMs,
    }
    const ticked = await tickManagedWorkflow(worker, seeded.workflowId)
    if (!ticked.ok) throw new Error(ticked.error.detail)
    expect(ticked.value?.action).toBe('ticketed')
    expect(whileRunning?.workflow).toBeGreaterThan(floor)
    expect(whileRunning?.ticket).toBeGreaterThan(floor)
    expect(whileRunning?.workflow).toBeLessThanOrEqual(floor + 60)
    expect(whileRunning?.ticket).toBeLessThanOrEqual(floor + 60)
  })

  it.each(['execute', 'review'] as const)(
    'returns CONFLICT when its workflow lease expires during %s',
    async (stage) => {
      const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
        completionTarget: 'branch_ready',
      })
      await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')

      const worker = workerWith(async (input) => {
        if (input.stage === stage)
          await asOwner((c) =>
            c.query(
              `UPDATE managed_workflow SET lease_until=now()-interval '1 second' WHERE id=$1`,
              [seeded.workflowId],
            ),
          )
        const result = await happyWorker().run(input)
        if (!result.ok) throw new Error(result.error.detail)
        return result.value.output as unknown as Record<string, unknown>
      })
      const result = await tickManagedWorkflow(worker, seeded.workflowId)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.kind).toBe('CONFLICT')
      const projection = await getManagedWorkflowProjection(seeded.workflowId)
      if (!projection.ok) throw new Error(projection.error.detail)
      expect(projection.value.evidence.some((e) => e.stage === 'archive')).toBe(false)
    },
  )

  it('reports cancellation instead of completion when a dependency is cancelled', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('M', 2), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const cancelled = await cancelManagedTicket(
      node.ticket_task_id,
      'operator cancelled',
      new Date().toISOString(),
    )
    expect(cancelled.ok).toBe(true)

    const result = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value?.status).toBe('CANCELLED')
    expect((await nodeRow(seeded.workflowId, 'ticket-2')).status).toBe('PENDING')
  })

  it('synchronizes a resumed ticket before choosing the next stage', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow_node SET status='WAITING_HUMAN' WHERE id=$1`, [node.id]),
    )
    const result = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value?.action).toBe('ticketed')
    const stages = await asRole('keel_control', (c) =>
      c.query('SELECT stage,status FROM managed_ticket_stage WHERE task_id=$1', [
        node.ticket_task_id,
      ]),
    )
    expect(stages.rows.map((row) => row.stage).sort()).toEqual([
      'execute',
      'land',
      'review',
      'verify',
    ])
    expect(stages.rows.every((row) => row.status === 'SUCCEEDED')).toBe(true)
  })

  it('workflow 租约在等待 ticket 行锁时过期，旧 worker 不能同步节点', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (result) => result.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow_node SET status='WAITING_HUMAN' WHERE id=$1`, [node.id]),
    )
    const { tick } = await asOwnerTx(async (locker) => {
      await locker.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        node.ticket_task_id,
      ])
      const tick = tickManagedWorkflow(happyWorker(), seeded.workflowId)
      await waitForTicketLockWaiter(locker)
      await locker.query(
        `UPDATE managed_workflow SET lease_until=clock_timestamp()-interval '1 second'
         WHERE id=$1 AND status='RUNNING'`,
        [seeded.workflowId],
      )
      return { tick }
    })

    expect(await tick).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('WAITING_HUMAN')
    const updates = await asRole('keel_control', (c) =>
      c.query(
        `SELECT seq FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowNodeUpdated'`,
        [seeded.workflowId],
      ),
    )
    expect(updates.rows).toEqual([])
    expect(await tickManagedWorkflow(happyWorker(), seeded.workflowId)).toMatchObject({
      ok: true,
      value: { action: 'ticketed' },
    })
  })

  it('does not keep an old PR_READY node after its ticket is paused', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1))
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow_node SET status='PR_READY' WHERE id=$1`, [node.id]),
    )
    const paused = await pauseManagedTicket(
      node.ticket_task_id,
      'operator paused',
      new Date().toISOString(),
    )
    expect(paused.ok).toBe(true)

    const result = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value?.status).toBe('PAUSED')
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('FAILED')
  })

  it('materializes and completes a dependent multi-ticket graph', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('M', 2), {
      completionTarget: 'branch_ready',
    })
    const results = await tickUntil(
      seeded.workflowId,
      happyWorker(),
      (result) => result.status === 'DONE',
    )
    expect(results.some((result) => result.action === 'materialized')).toBe(true)
    expect(results.at(-1)?.status).toBe('DONE')

    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.nodes).toHaveLength(2)
    expect(projection.value.nodes.every((node) => node.status === 'ARCHIVED')).toBe(true)
    // 私有提交只存在于各节点副本，串行后继无需先污染宿主对象库或 refs。
    const [first, second] = projection.value.nodes
    expect(second?.base_commit).toBe(first?.output_commit)
    for (const node of projection.value.nodes) {
      expect(await git(node.worktree_path as string, 'rev-parse', '--git-common-dir')).toBe('.git')
      await expect(
        git(seeded.repo, 'cat-file', '-e', `${node.output_commit}^{commit}`),
      ).rejects.toThrow()
    }
    expect(
      (await git(seeded.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads')).split('\n'),
    ).toEqual(['refs/heads/main'])
    const stages = projection.value.evidence.reduce<Record<string, string[]>>((acc, evidence) => {
      const key = evidence.node_id
      acc[key] = [...(acc[key] ?? []), evidence.stage]
      return acc
    }, {})
    for (const node of projection.value.nodes) {
      expect(stages[node.id]).toEqual(
        expect.arrayContaining(['execute', 'verify', 'review', 'land', 'archive']),
      )
    }
    const completed = await asRole('keel_control', (c) =>
      c.query<{ status: string; handoff: Record<string, unknown> | null }>(
        'SELECT status,handoff FROM managed_ticket_task WHERE id=$1',
        [projection.value.nodes[0]?.ticket_task_id],
      ),
    )
    expect(completed.rows[0]?.status).toBe('DONE')
    expect(completed.rows[0]?.handoff).toMatchObject({
      action: 'branch_ready',
      completion_target: 'branch_ready',
    })
    const outbox = await asRole('keel_control', (c) =>
      c.query(
        `SELECT o.id FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=$1`,
        [projection.value.nodes[0]?.ticket_task_id],
      ),
    )
    expect(outbox.rowCount).toBe(0)
  })

  it('keeps independent tickets moving while one waits for a human', async () => {
    const plan = fixtureRoutePlan('M', 2)
    ;(plan.tickets[1] as { depends_on: string[] }).depends_on = []
    const seeded = await seedWorkflow(plan, { completionTarget: 'branch_ready' })
    let blocked = false
    const worker = workerWith(async (input) => {
      if (input.package.ticket.id === 'JT-TEST-1' && input.stage === 'execute' && !blocked) {
        blocked = true
        return {
          schema_version: '1.0',
          stage: 'execute',
          status: 'blocked',
          summary: '需要人工选择',
          decision: {
            decision_key: 'execute.implementation-choice',
            kind: 'preference',
            question: '选择实现方式？',
            options: ['方案 A', '方案 B'],
            action_category: 'ticket_stage',
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: [input.workspace_path],
            },
          },
        }
      }
      return happyWorker()
        .run(input)
        .then((result) => {
          if (!result.ok) throw new Error(result.error.detail)
          return result.value.output as unknown as Record<string, unknown>
        })
    })

    const first = await tickUntil(
      seeded.workflowId,
      worker,
      (result) => result.action === 'ticketed',
      8,
    )
    expect(first.length).toBeGreaterThan(0)
    let firstNode = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(firstNode.status).toBe('WAITING_HUMAN')

    const second = await tickUntil(
      seeded.workflowId,
      worker,
      (result) => result.action === 'materialized' || result.nodeKey === 'ticket-2',
      8,
    )
    expect(second.some((result) => result.nodeKey === 'ticket-2')).toBe(true)
    const secondNode = await nodeRow(seeded.workflowId, 'ticket-2')
    expect(secondNode.status).not.toBe('PENDING')
    firstNode = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(firstNode.status).toBe('WAITING_HUMAN')
    await tickUntil(seeded.workflowId, worker, (result) => result.status === 'WAITING_HUMAN')
    const waiting = await getManagedWorkflowProjection(seeded.workflowId)
    expect(waiting.ok && waiting.value.workflow.status).toBe('WAITING_HUMAN')
    expect((await nodeRow(seeded.workflowId, 'ticket-2')).status).toBe('ARCHIVED')
    const idle = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(idle).toEqual({ ok: true, value: null })
  })

  it('resumes the workflow after a human answers the ticket decision', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    let blocked = false
    const worker = workerWith(async (input) => {
      if (input.stage === 'execute' && !blocked) {
        blocked = true
        return {
          schema_version: '1.0',
          stage: 'execute',
          status: 'blocked',
          summary: '需要人工选择',
          decision: {
            decision_key: 'execute.resume-check',
            kind: 'preference',
            question: '继续使用方案 A？',
            options: ['使用方案 A', '使用方案 B'],
            action_category: 'ticket_stage',
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: [input.workspace_path],
            },
          },
        }
      }
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      return result.value.output as unknown as Record<string, unknown>
    })

    const waiting = await tickUntil(
      seeded.workflowId,
      worker,
      (result) => result.status === 'WAITING_HUMAN',
    )
    expect(waiting.at(-1)?.status).toBe('WAITING_HUMAN')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(node.status).toBe('WAITING_HUMAN')

    const idle = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(idle.ok).toBe(true)
    if (!idle.ok) throw new Error(idle.error.detail)
    expect(idle.value).toBeNull()

    const request = await asRole('keel_control', (c) =>
      c.query<{ id: string; revision: number }>(
        `SELECT id,revision FROM managed_decision_request
         WHERE managed_ticket_task_id=$1 ORDER BY revision DESC LIMIT 1`,
        [node.ticket_task_id],
      ),
    )
    const pending = request.rows[0]
    if (pending === undefined) throw new Error('缺少 ticket decision request')
    const answered = await answerManagedTicketDecision(
      pending.id,
      pending.revision,
      'option-1',
      new Date().toISOString(),
    )
    if (!answered.ok) throw new Error(answered.error.detail)
    expect(answered.value.taskStatus).toBe('READY')

    const resumed = await tickUntil(
      seeded.workflowId,
      worker,
      (result) => result.status === 'DONE',
      60,
    )
    expect(resumed.at(-1)?.status).toBe('DONE')
    const archived = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(archived.status).toBe('ARCHIVED')
  })

  it('retries a paused node after operator repair', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickUntil(seeded.workflowId, happyWorker(), (result) => result.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED',last_error='EVIDENCE_DIGEST_MISMATCH'
         WHERE id=$1`,
        [node.ticket_task_id],
      )
      await c.query(
        `UPDATE managed_workflow_node SET status='FAILED',last_error='EVIDENCE_DIGEST_MISMATCH'
         WHERE id=$1`,
        [node.id],
      )
      await c.query(`UPDATE managed_workflow SET status='PAUSED',last_error=$2 WHERE id=$1`, [
        seeded.workflowId,
        'EVIDENCE_DIGEST_MISMATCH',
      ])
    })

    const retried = await retryManagedWorkflow(seeded.workflowId, 'ticket-1')
    if (!retried.ok) throw new Error(retried.error.detail)
    expect(retried.value).toMatchObject({ status: 'READY', retriedNodes: ['ticket-1'] })
    expect((await nodeRow(seeded.workflowId, 'ticket-1')).status).toBe('READY')

    const resumed = await tickUntil(
      seeded.workflowId,
      happyWorker(),
      (result) => result.status === 'DONE',
      40,
    )
    expect(resumed.at(-1)?.status).toBe('DONE')
  })

  it('rejects retryManagedWorkflow when paused workflow has an active unexpired lease', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1))
    await tickUntil(seeded.workflowId, happyWorker(), (result) => result.action === 'materialized')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [
        node.ticket_task_id,
      ])
      await c.query(`UPDATE managed_workflow_node SET status='FAILED' WHERE id=$1`, [node.id])
      await c.query(
        `UPDATE managed_workflow
         SET status='PAUSED', lease_token=$2, lease_until=now() + interval '10 minutes'
         WHERE id=$1`,
        [seeded.workflowId, randomUUID()],
      )
    })

    const blocked = await retryManagedWorkflow(seeded.workflowId, 'ticket-1')
    expect(blocked).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
  })

  it('partial workflow retry resets only retryable FAILED nodes and blocks when all FAILED nodes are unretryable', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('M', 2))
    await tickUntil(seeded.workflowId, happyWorker(), (result) => result.action === 'materialized')
    await tickUntil(seeded.workflowId, happyWorker(), (result) => result.action === 'ticketed')
    // 让 ticket-1 完成 archive 使 ticket-2 也 materialized
    const wt1 = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    expect(wt1).toBeTruthy()
    await tickUntil(seeded.workflowId, happyWorker(), (r) => r.action === 'materialized').catch(
      () => undefined,
    )

    // 直接构造两个同版本 FAILED 节点验证局部重试与全不可重试分支
    const nodes = await asRole('keel_control', (c) =>
      c.query<{ id: string; node_key: string; ticket_task_id: string | null }>(
        `SELECT id, node_key, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key ASC`,
        [seeded.workflowId],
      ),
    )
    const first = nodes.rows[0]
    const second = nodes.rows[1]
    if (!first?.ticket_task_id || !second) throw new Error('缺少测试节点')

    const secondTaskId = randomUUID()
    const pkgRow = await asRole('keel_control', (c) =>
      c.query<{ package_digest: string; baseline_commit: string; repo_id: string }>(
        `SELECT package_digest, baseline_commit, repo_id FROM managed_ticket_task WHERE id=$1`,
        [first.ticket_task_id],
      ),
    )
    const meta = pkgRow.rows[0]
    if (!meta) throw new Error('缺少 meta')

    await asOwner(async (c) => {
      // first 保持 PAUSED（可重试），second 设为 ticket FAILED（不可就地重试）
      await c.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [
        first.ticket_task_id,
      ])
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, attempts, max_attempts
         ) VALUES($1,$2,$3,'ticket-2-t','t2',$4,'/tmp/t2','execute','FAILED','branch_ready',1,10)`,
        [secondTaskId, meta.repo_id, meta.package_digest, meta.baseline_commit],
      )
      await c.query(
        `UPDATE managed_workflow_node SET status='FAILED', ticket_task_id=$2 WHERE id=$1`,
        [second.id, secondTaskId],
      )
      await c.query(`UPDATE managed_workflow_node SET status='FAILED' WHERE id=$1`, [first.id])
      await c.query(`UPDATE managed_workflow SET status='PAUSED' WHERE id=$1`, [seeded.workflowId])
    })

    // 整体重试：仅重置可重试的 ticket-1，跳过 FAILED ticket 的 ticket-2
    const partial = await retryManagedWorkflow(seeded.workflowId)
    expect(partial).toMatchObject({
      ok: true,
      value: { status: 'READY', retriedNodes: ['ticket-1'] },
    })

    // 再把 ticket-1 也改为不可重试的 FAILED，验证整体重试返回 CONFLICT
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='FAILED' WHERE id=$1`, [
        first.ticket_task_id,
      ])
      await c.query(`UPDATE managed_workflow_node SET status='FAILED' WHERE id=$1`, [first.id])
      await c.query(`UPDATE managed_workflow SET status='PAUSED' WHERE id=$1`, [seeded.workflowId])
    })
    const rejected = await retryManagedWorkflow(seeded.workflowId)
    expect(rejected).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
  })

  it('issue #298: 建票前短暂工作区故障暂停后可整体与按节点重试，并发推进仅建一张 ticket 且保留显式暂停护栏', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const afterPlan = await getManagedWorkflowProjection(seeded.workflowId)
    if (!afterPlan.ok) throw new Error(afterPlan.error.detail)
    expect(afterPlan.value.workflow.current_graph_version).toBe(1)
    expect(afterPlan.value.nodes[0]?.status).toBe('PENDING')
    expect(afterPlan.value.nodes[0]?.ticket_task_id).toBeNull()

    // 建票前临时移走绑定本地仓库目录，触发 materialize_failed → PAUSED
    const movedRepo = `${seeded.repo}.moved`
    await rename(seeded.repo, movedRepo)
    try {
      const pausedTick = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
      expect(pausedTick.ok).toBe(true)
      if (pausedTick.ok) expect(pausedTick.value?.status).toBe('PAUSED')

      const pausedProj = await getManagedWorkflowProjection(seeded.workflowId)
      if (!pausedProj.ok) throw new Error(pausedProj.error.detail)
      expect(pausedProj.value.workflow.status).toBe('PAUSED')
      expect(pausedProj.value.workflow.last_error).toBeTruthy()
      expect(pausedProj.value.nodes[0]?.status).toBe('PENDING')
      expect(pausedProj.value.nodes[0]?.ticket_task_id).toBeNull()
    } finally {
      await rename(movedRepo, seeded.repo)
    }

    // 还原目录后：普通 tick 不接管 PAUSED，但整体 retryManagedWorkflow 可恢复
    expect(await tickManagedWorkflow(happyWorker(), seeded.workflowId)).toEqual({
      ok: true,
      value: null,
    })

    const retriedAll = await retryManagedWorkflow(seeded.workflowId)
    expect(retriedAll).toMatchObject({
      ok: true,
      value: { workflowId: seeded.workflowId, status: 'READY', retriedNodes: ['ticket-1'] },
    })

    // 重复调用整体重试应返回 CONFLICT
    const dupRetry = await retryManagedWorkflow(seeded.workflowId)
    expect(dupRetry).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })

    // 两个 worker 并发推进，仅产生一张 ticket，且能正常跑完 DONE
    const [t1, t2] = await Promise.all([
      tickManagedWorkflow(happyWorker(), seeded.workflowId),
      tickManagedWorkflow(happyWorker(), seeded.workflowId),
    ])
    expect(t1).toMatchObject({ ok: true })
    expect(t2).toMatchObject({ ok: true })

    const ticketRows = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(
        `SELECT t.id FROM managed_ticket_task t
         JOIN managed_workflow_node n ON n.ticket_task_id=t.id
         WHERE n.workflow_id=$1`,
        [seeded.workflowId],
      ),
    )
    expect(ticketRows.rows).toHaveLength(1)

    const doneTicks = await tickUntil(
      seeded.workflowId,
      happyWorker(),
      (r) => r.status === 'DONE',
      20,
    )
    expect(doneTicks.at(-1)?.status).toBe('DONE')

    // 额外验证按 nodeKey 重试与显式人工暂停护栏
    const seeded2 = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const moved2 = `${seeded2.repo}.moved`
    await rename(seeded2.repo, moved2)
    try {
      await tickManagedWorkflow(happyWorker(), seeded2.workflowId)
    } finally {
      await rename(moved2, seeded2.repo)
    }
    const retriedNode = await retryManagedWorkflow(seeded2.workflowId, 'ticket-1')
    expect(retriedNode).toMatchObject({
      ok: true,
      value: { workflowId: seeded2.workflowId, status: 'READY', retriedNodes: ['ticket-1'] },
    })

    // last_error 为空（显式人工暂停）的 PAUSED workflow 不允许重试未物化节点
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET status='PAUSED', last_error=NULL WHERE id=$1`, [
        seeded2.workflowId,
      ]),
    )
    const manualPausedRetry = await retryManagedWorkflow(seeded2.workflowId)
    expect(manualPausedRetry).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
  })

  it('answerCheckReobservation computes reobserve_deadline_at against real clock when no fixed clock is injected', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), { completionTarget: 'pr_ready' })
    const at = new Date().toISOString()
    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'fixture-delivery-clock',
      version: 1,
      project_id: seeded.repoId,
      approved_by_owner: 'owner',
      approved_at: at,
      valid_from: at,
      created_at: at,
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
          required_checks: ['test'],
          mode: 'delegated',
        },
      ],
    }
    expect(await recordDelegationPolicy(policy)).toMatchObject({ ok: true })
    const stageWorker = workerWith(async (input) => {
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      const output = { ...result.value.output } as Record<string, unknown>
      delete output.requested_action
      return output
    })
    await tickUntil(seeded.workflowId, stageWorker, (result) => result.status === 'WAITING_GATEWAY')
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const headSha = await head(worktree)
    const headBranch = await git(worktree, 'branch', '--show-current')
    const prUrl = 'https://example.test/pull/99'
    const action = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          return ok({ number: 99, url: prUrl, created: true })
        },
      },
    })
    expect(action).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    const [view] = await listCheckEvidence({ taskId: node.ticket_task_id })
    if (view === undefined) throw new Error('fixture 缺少绑定 PR')

    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/workflow',
            prUrl,
            prState: 'open',
            headBranch,
            baseBranch: 'main',
            headSha,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'failure',
                externalId: 'failure',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })

    // 未注入固定时钟时，reobserve_deadline_at 应严格按真实当前时钟延后原窗口时长 (deadline_at - created_at)
    const targetRow = (
      await asRole('keel_control', (c) =>
        c.query<{ created_at: Date; deadline_at: Date }>(
          'SELECT created_at, deadline_at FROM managed_check_target WHERE id=$1',
          [view.target.id],
        ),
      )
    ).rows[0]
    if (!targetRow) throw new Error('缺少 check target 行')
    const windowMs = targetRow.deadline_at.getTime() - targetRow.created_at.getTime()
    expect(windowMs).toBeGreaterThan(0)
    const beforeMs = Date.now()
    const requested = await requestCheckReobservation(
      view.target.id,
      new Date(beforeMs).toISOString(),
    )
    if (!requested.ok) throw new Error(requested.error.detail)
    const answered = await answerCheckReobservation(
      {
        targetId: view.target.id,
        requestId: requested.value.id,
        revision: requested.value.revision,
        optionId: 'option-1',
      },
      {
        async getPullRequest(input) {
          return ok({
            number: input.number,
            url: prUrl,
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headBranch,
            baseBranch: 'main',
            headSha,
          })
        },
      },
    )
    if (!answered.ok) throw new Error(answered.error.detail)
    expect(answered).toMatchObject({
      ok: true,
      value: { status: 'CHECKING', targetId: view.target.id },
    })
    const row = await asRole('keel_control', (c) =>
      c.query<{ reobserve_deadline_at: Date }>(
        'SELECT reobserve_deadline_at FROM managed_check_target WHERE id=$1',
        [view.target.id],
      ),
    )
    const reobserveMs = row.rows[0]?.reobserve_deadline_at.getTime() ?? 0
    expect(reobserveMs).toBeGreaterThanOrEqual(beforeMs + windowMs - 5_000)
    expect(reobserveMs).toBeLessThanOrEqual(Date.now() + windowMs + 5_000)
  })

  it('flow:verify 即使同一输入已有证据仍须重新派发', async () => {
    interruptAfterAuthorTurn()
    const plan = fixtureRoutePlan('S', 1)
    const seeded = await seedWorkflow(plan, { completionTarget: 'branch_ready' })
    const worker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const commit = await commitFile(input.workspace_path, 'src/feature.txt', 'feature\n')
        return success('execute', { commit, worktree_head: commit })
      }
      const fresh = await happyWorker().run(input)
      if (!fresh.ok) throw new Error(fresh.error.detail)
      return fresh.value.output as unknown as Record<string, unknown>
    })

    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'materialized')
    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'ticketed')

    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const ticket = await asRole('keel_control', (c) =>
      c.query<{
        baseline_commit: string
        current_stage: string
        package_digest: string
        handoff: unknown
      }>(
        'SELECT baseline_commit,current_stage,package_digest,handoff FROM managed_ticket_task WHERE id=$1',
        [node.ticket_task_id],
      ),
    )
    const task = ticket.rows[0]
    if (task === undefined) throw new Error('缺少 ticket task')
    expect(task.current_stage).toBe('verify')
    const loadedPkg = await asRole('keel_control', (c) => loadTicketPackage(c, task.package_digest))
    if (!loadedPkg.ok) throw new Error(loadedPkg.error.detail)
    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const current = await head(worktree)
    const diff = await diffDigest(worktree, task.baseline_commit, current)
    if (!diff.ok) throw new Error(diff.error.detail)
    const verifyDefinition = loadedPkg.value.package.stages.find(
      (entry) => entry.stage === 'verify',
    )
    if (verifyDefinition === undefined) throw new Error('缺少 verify stage')
    const stageDigest = stageGateDigest(verifyDefinition)
    const policyDigest = computeStagePolicyDigest({
      stageDefinition: verifyDefinition,
      toolPolicyDigest: loadedPkg.value.package.tool_policy?.content_digest ?? null,
      verificationDigest: null,
      repoCommitPolicy: {},
      protectedPaths: null,
      autonomyPreset: 'conservative',
      elevatedReview: elevatedReviewSnapshotFromHandoff(task.handoff),
    })
    const nodeBinding = sha256CanonicalJson({
      ticket_id: 'JT-TEST-1',
      scope_paths: node.scope_paths,
      acceptance: node.acceptance,
    })
    const targetDigest = workflowEvidenceTarget({
      stage: 'verify',
      nodeBinding,
      stageDigest,
      inputCommit: current,
      diffDigest: diff.value,
      branch: '',
      packageDigest: task.package_digest,
      policyDigest,
    })
    const reusedResult = { status: 'completed', stage: 'verify' }
    const reusedEvidence = { reused: true }
    const evidenceResult = await asRole('keel_control', (c) =>
      insertWorkflowEvidence(c, {
        workflow_id: seeded.workflowId,
        graph_version: 1,
        node_id: node.id,
        stage: 'verify',
        input_commit: current,
        diff_digest: diff.value,
        stage_digest: stageDigest,
        branch: '',
        target_digest: targetDigest,
        result_digest: sha256CanonicalJson(reusedResult),
        evidence_digest: sha256CanonicalJson(reusedEvidence),
        result: reusedResult,
        evidence: reusedEvidence,
      }),
    )
    expect(evidenceResult.id).toBeTruthy()

    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'ticketed')
    const stages = await asRole('keel_control', (c) =>
      c.query<{ stage: string; status: string; reused_from_evidence_id: string | null }>(
        'SELECT stage,status,reused_from_evidence_id FROM managed_ticket_stage WHERE task_id=$1 ORDER BY started_at',
        [node.ticket_task_id],
      ),
    )
    const verify = stages.rows.find((record) => record.stage === 'verify')
    expect(verify?.status).toBe('SUCCEEDED')
    expect(verify?.reused_from_evidence_id).toBeNull()
  })

  it('allows replanning only before nodes execute and preserves graph versions', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('M', 2), {
      completionTarget: 'branch_ready',
    })
    const replanned = await commitManagedWorkflowPlan(
      seeded.workflowId,
      fixtureRoutePlan('M', 3),
      true,
    )
    expect(replanned.ok).toBe(true)
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.workflow.current_graph_version).toBe(2)
    expect(projection.value.graph?.version).toBe(2)
    expect(
      await asRole('keel_control', (c) =>
        c.query<{ status: string }>(
          'SELECT status FROM managed_workflow_graph WHERE workflow_id=$1 AND version=1',
          [seeded.workflowId],
        ),
      ),
    ).toMatchObject({ rows: [{ status: 'SUPERSEDED' }] })

    const worker = happyWorker()
    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'materialized')
    const late = await commitManagedWorkflowPlan(seeded.workflowId, fixtureRoutePlan('M', 2), true)
    expect(late.ok).toBe(false)
    if (!late.ok) expect(late.error.detail).toContain('不能替换图')
  })

  it('rejects a second managed workflow claiming the same issue', async () => {
    const first = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'jionpz/keel#92',
    })
    expect(first.workflowId).toBeTruthy()

    const base = await mkdtemp(join(tmpdir(), 'keel-workflow-'))
    const packagePath = join(base, 'route-package.json')
    await writeFile(
      packagePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const second = await createManagedWorkflow(first.repoId, packagePath, 'duplicate issue', {
      scopePaths: ['src'],
      worktreeRoot: join(base, 'worktrees'),
      externalIssue: 'jionpz/keel#92',
    })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error.kind).toBe('CONFLICT')
  })

  it('refuses archive when stage evidence is missing', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const worker = workerWith(async (input) => {
      if (input.stage !== 'execute') throw new Error('only execute should run')
      const commit = await commitFile(input.workspace_path, 'src/feature.txt', 'feature\n')
      return success('execute', { commit, worktree_head: commit })
    })
    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'materialized')
    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'ticketed')

    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const ticket = await asRole('keel_control', (c) =>
      c.query<{ baseline_commit: string; current_stage: string }>(
        'SELECT baseline_commit,current_stage FROM managed_ticket_task WHERE id=$1',
        [node.ticket_task_id],
      ),
    )
    const task = ticket.rows[0]
    if (task === undefined) throw new Error('缺少 ticket task')
    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const current = await head(worktree)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',handoff=$2::jsonb,lease_token=NULL,lease_until=NULL
         WHERE id=$1`,
        [
          node.ticket_task_id,
          JSON.stringify({
            head_sha: current,
            diff_digest: 'fixture',
            check_gate: { status: 'READY', evidence_digest: 'fixture' },
          }),
        ],
      ),
    )
    void task

    const result = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(result.ok).toBe(true)
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.workflow.status).toBe('PAUSED')
    expect(projection.value.workflow.last_error).toContain('archive')
    expect(projection.value.nodes[0]?.status).toBe('FAILED')
    expect(projection.value.nodes[0]?.last_error).toContain('archive')
    expect(projection.value.evidence.some((evidence) => evidence.stage === 'archive')).toBe(false)
  })

  it('rejects execute changes outside the node scope', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const worker = workerWith(async (input) => {
      if (input.stage !== 'execute') throw new Error('only execute should run')
      const commit = await commitFile(input.workspace_path, 'README.md', 'outside scope\n')
      return success('execute', { commit, worktree_head: commit })
    })
    await tickUntil(seeded.workflowId, worker, (result) => result.action === 'materialized')
    const result = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(result.ok).toBe(true)

    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    expect(node.status).toBe('FAILED')
    const ticket = await asRole('keel_control', (c) =>
      c.query<{ last_error: string }>('SELECT last_error FROM managed_ticket_task WHERE id=$1', [
        node.ticket_task_id,
      ]),
    )
    expect(ticket.rows[0]?.last_error).toContain('SCOPE_VIOLATION:')
    expect(ticket.rows[0]?.last_error).toContain('README.md')
  })
})

describe('managed ingress remote mirror baseline', () => {
  const tempRoots: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function seedRemoteMirrorFixture(options: { readonly attachLocalPath?: boolean } = {}) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-wf-mirror-')))
    tempRoots.push(base)
    const keelHome = join(base, 'keel-home')
    await mkdir(keelHome, { recursive: true })
    vi.stubEnv('KEEL_HOME', keelHome)

    const originBare = join(base, 'origin.git')
    const seed1 = join(base, 'seed1')
    const seed2 = join(base, 'seed2')
    const localRepo = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')

    await run('git', ['init', '--bare', '-b', 'main', originBare])
    await run('git', ['clone', originBare, seed1])
    await git(seed1, 'config', 'user.name', 'Keel Test')
    await git(seed1, 'config', 'user.email', 'keel@example.test')
    await git(seed1, 'config', 'commit.gpgsign', 'false')
    const c1 = await commitFile(seed1, 'src/README.md', '# c1\n')
    await git(seed1, 'push', 'origin', 'main')

    await run('git', ['clone', originBare, localRepo])
    await git(localRepo, 'config', 'user.name', 'Keel Test')
    await git(localRepo, 'config', 'user.email', 'keel@example.test')
    await git(localRepo, 'config', 'commit.gpgsign', 'false')
    await git(localRepo, 'checkout', '-b', 'feature/wip')
    await commitFile(localRepo, 'src/LOCAL_ONLY.md', 'wip\n')
    await writeFile(join(localRepo, 'dirty.txt'), 'uncommitted wip\n')

    await run('git', ['clone', originBare, seed2])
    await git(seed2, 'config', 'user.name', 'Keel Test')
    await git(seed2, 'config', 'user.email', 'keel@example.test')
    await git(seed2, 'config', 'commit.gpgsign', 'false')
    const c2 = await commitFile(seed2, 'src/NEW.md', 'remote c2\n')
    await git(seed2, 'push', 'origin', 'main')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
         VALUES($1,'local',$2,'main',$3)`,
        [repoId, `file://${originBare}`, options.attachLocalPath === false ? null : localRepo],
      ),
    )

    const routePackagePath = join(base, 'route-package.json')
    await writeFile(
      routePackagePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )

    return { base, keelHome, originBare, localRepo, worktreeRoot, routePackagePath, repoId, c1, c2 }
  }

  it('创建时同步远端默认分支、记录 remote_mirror 并对本地工作树零写入', async () => {
    const f = await seedRemoteMirrorFixture()
    const beforeRefs = await git(f.localRepo, 'for-each-ref')
    const beforeStatus = await git(f.localRepo, 'status', '--porcelain')
    const beforeHead = await head(f.localRepo)
    const beforeBranch = await git(f.localRepo, 'rev-parse', '--abbrev-ref', 'HEAD')

    const created = await createManagedWorkflow(f.repoId, f.routePackagePath, 'ingress feature', {
      baselineSource: 'remote_mirror',
      scopePaths: ['src'],
      worktreeRoot: f.worktreeRoot,
      externalIssue: 'fixture/repo#42',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const projection = await getManagedWorkflowProjection(created.value)
    expect(projection.ok).toBe(true)
    if (!projection.ok) return
    expect(projection.value.workflow.baseline_commit).toBe(f.c2)
    expect(projection.value.workflow.baseline_source).toBe('remote_mirror')

    expect(await git(f.localRepo, 'for-each-ref')).toBe(beforeRefs)
    expect(await git(f.localRepo, 'status', '--porcelain')).toBe(beforeStatus)
    expect(await head(f.localRepo)).toBe(beforeHead)
    expect(await git(f.localRepo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(beforeBranch)
    await expect(git(f.localRepo, 'cat-file', '-e', f.c2)).rejects.toThrow()

    const mirrorDir = join(f.keelHome, 'repos', `${f.repoId}.git`)
    const pinRef = `refs/heads/${managedBaselineBranch(created.value)}`
    expect(await git(mirrorDir, 'rev-parse', pinRef)).toBe(f.c2)
  })

  it('从 bare mirror 物化节点 worktree 并检出准确基线 C2', async () => {
    const f = await seedRemoteMirrorFixture()
    const created = await createManagedWorkflow(
      f.repoId,
      f.routePackagePath,
      'ingress materialize',
      {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: f.worktreeRoot,
      },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const committed = await commitManagedWorkflowPlan(created.value, fixtureRoutePlan('S', 1))
    expect(committed.ok).toBe(true)

    await tickUntil(created.value, happyWorker(), (r) => r.action === 'materialized')
    const nodeWt = join(f.worktreeRoot, `${created.value.slice(0, 8)}-ticket-1`)
    expect(await head(nodeWt)).toBe(f.c2)
    expect(existsSync(join(nodeWt, 'src', 'NEW.md'))).toBe(true)
  })

  it('规划阶段检出临时基线工作区供 worker.plan 读取并在结束后清理', async () => {
    const f = await seedRemoteMirrorFixture()
    const created = await createManagedWorkflow(
      f.repoId,
      f.routePackagePath,
      '[Epic] ingress plan',
      {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: f.worktreeRoot,
      },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return

    let observedPath = ''
    let observedHead = ''
    let observedHasNew = false
    const worker: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async (input) => {
        observedPath = input.workspace_path
        observedHead = await head(input.workspace_path)
        observedHasNew = existsSync(join(input.workspace_path, 'src', 'NEW.md'))
        return {
          ok: false,
          error: makeError('PROTOCOL_ERROR', 'stop after inspect'),
          usage: ZERO_USAGE,
        }
      },
    }

    const ticked = await tickManagedWorkflow(worker, created.value)
    expect(ticked.ok).toBe(true)
    expect(observedHead).toBe(f.c2)
    expect(observedHasNew).toBe(true)
    expect(dirname(observedPath)).toBe(f.worktreeRoot)
    expect(existsSync(observedPath)).toBe(false)

    const projection = await getManagedWorkflowProjection(created.value)
    expect(projection.ok).toBe(true)
    if (!projection.ok) return
    expect(projection.value.workflow.status).toBe('PAUSED')
    expect(projection.value.workflow.last_error).toContain('stop after inspect')
  })

  it('同仓工作流并行重试时分别检出各自固定的基线', async () => {
    const f = await seedRemoteMirrorFixture()
    const plan = fixtureRoutePlan('S', 1)
    const workflowIds = []
    for (const issue of ['fixture/repo#381', 'fixture/repo#382']) {
      const created = await createManagedWorkflow(f.repoId, f.routePackagePath, `[Epic] ${issue}`, {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: f.worktreeRoot,
        externalIssue: issue,
      })
      if (!created.ok) throw new Error(created.error.detail)
      workflowIds.push(created.value)
    }
    const rejected: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async () => ({
        ok: true,
        value: { output: fixtureRoutePlan('S', 2), usage: ZERO_USAGE },
      }),
    }
    for (const workflowId of workflowIds) {
      expect(await tickManagedWorkflow(rejected, workflowId)).toMatchObject({
        ok: true,
        value: { action: 'plan_rejected' },
      })
      expect((await retryManagedWorkflow(workflowId)).ok).toBe(true)
    }

    const checkouts = new Map<string, string>()
    const retrying: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async ({ workspace_path, workflow_id }) => {
        const [checkedOut, upstreamRefs] = await Promise.all([
          head(workspace_path),
          git(workspace_path, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'),
        ])
        expect(checkedOut).toBe(f.c2)
        expect(upstreamRefs).toBe(`origin/${managedBaselineBranch(workflow_id)}`)
        checkouts.set(workflow_id, workspace_path)
        return { ok: true, value: { output: plan, usage: ZERO_USAGE } }
      },
    }
    const results = await Promise.all(
      workflowIds.map((workflowId) => tickManagedWorkflow(retrying, workflowId)),
    )
    expect(results).toEqual(
      workflowIds.map((workflowId) => ({
        ok: true,
        value: { workflowId, status: 'READY', action: 'planned' },
      })),
    )
    expect(new Set(checkouts.values()).size).toBe(2)
    for (const path of checkouts.values()) expect(existsSync(path)).toBe(false)
  })

  it('remote_mirror 拒绝传 baselineCommit 且缺少 local_path 时拒绝创建', async () => {
    const f = await seedRemoteMirrorFixture()
    const withCommit = await createManagedWorkflow(f.repoId, f.routePackagePath, 'reject commit', {
      baselineSource: 'remote_mirror',
      baselineCommit: f.c1,
      scopePaths: ['src'],
      worktreeRoot: f.worktreeRoot,
    })
    expect(withCommit.ok).toBe(false)
    if (!withCommit.ok) expect(withCommit.error.kind).toBe('SCHEMA_VIOLATION')

    const noLocal = await seedRemoteMirrorFixture({ attachLocalPath: false })
    const missingLocal = await createManagedWorkflow(
      noLocal.repoId,
      noLocal.routePackagePath,
      'missing local_path',
      {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: noLocal.worktreeRoot,
      },
    )
    expect(missingLocal.ok).toBe(false)
    if (!missingLocal.ok) expect(missingLocal.error.kind).toBe('WORKSPACE_ERROR')
  })

  it('默认 local 手动路径仍拒绝非本地 HEAD 的 baselineCommit', async () => {
    const f = await seedRemoteMirrorFixture()
    const rejected = await createManagedWorkflow(f.repoId, f.routePackagePath, 'manual check', {
      baselineCommit: f.c1,
      scopePaths: ['src'],
      worktreeRoot: f.worktreeRoot,
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error.kind).toBe('WORKSPACE_ERROR')
      expect(rejected.error.detail).toContain('workflow baseline 必须等于 repo 当前 HEAD')
    }
  })

  it('数据库触发器禁止篡改 managed_workflow.baseline_source', async () => {
    const f = await seedRemoteMirrorFixture()
    const created = await createManagedWorkflow(f.repoId, f.routePackagePath, 'immutable guard', {
      baselineSource: 'remote_mirror',
      scopePaths: ['src'],
      worktreeRoot: f.worktreeRoot,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    await expect(
      asOwner((c) =>
        c.query("UPDATE managed_workflow SET baseline_source='local' WHERE id=$1", [created.value]),
      ),
    ).rejects.toThrow('managed workflow baseline source is immutable')
  })

  it('ticket 阶段失败携带 CONFIG_INVALID detail 透传到 ManagedWorkflowStatusChanged 与 issue_delivery 回写', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/repo#286',
    })
    // 启用 repo writeback，验证回写携带完整 detail
    await asOwner(async (c) => {
      await c.query(
        `UPDATE repo SET issue_writeback='comment', remote_url='https://github.com/acme/repo.git' WHERE id=$1`,
        [seeded.repoId],
      )
    })

    const worker: ManagedWorkflowWorker = {
      ...happyWorker(),
      run: async () => ({
        ok: false as const,
        error: makeError('CONFIG_INVALID', 'KEEL_MODEL_PROFILES_FILE 缺少 claude 路由表'),
        usage: ZERO_USAGE,
      }),
    }
    const materialize = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(materialize).toMatchObject({
      ok: true,
      value: { status: 'READY', action: 'materialized' },
    })

    const failedTick = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(failedTick).toMatchObject({
      ok: true,
      value: {
        status: 'PAUSED',
        action: 'ticketed',
      },
    })
    if (!failedTick.ok || failedTick.value === null) return
    expect(failedTick.value.error).toContain('CONFIG_INVALID')
    expect(failedTick.value.error).toContain('KEEL_MODEL_PROFILES_FILE 缺少 claude 路由表')

    const deliveries = await asRole('keel_control', (c) =>
      c.query<{ body: string; event_name: string }>(
        `SELECT body, event_name FROM issue_delivery WHERE managed_workflow_id=$1 ORDER BY id DESC LIMIT 1`,
        [seeded.workflowId],
      ),
    )
    expect(deliveries.rows[0]?.event_name).toBe('paused')
    expect(deliveries.rows[0]?.body).toContain('CONFIG_INVALID')
    expect(deliveries.rows[0]?.body).toContain('KEEL_MODEL_PROFILES_FILE 缺少 claude 路由表')
  })

  it('ticket-resume --adopt-commit 推进到 verify 后可完整走完并归档，workflow-retry 自动备份并重置漂移 worktree', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    const task = await asRole('keel_control', (c) =>
      c.query<{ worktree_path: string; baseline_commit: string }>(
        'SELECT worktree_path, baseline_commit FROM managed_ticket_task WHERE id=$1',
        [node.ticket_task_id],
      ),
    )
    const wt = task.rows[0]?.worktree_path
    if (wt === undefined) throw new Error('missing ticket task row')

    // 在 worktree 提交合规成品后暂停，再用 --adopt-commit 接续完成至 archive DONE
    const finished = await commitFile(wt, 'src/adopted.ts', 'export const adopted = true\n')
    await pauseManagedTicket(
      node.ticket_task_id,
      'simulate pause after commit',
      new Date().toISOString(),
    )
    const adopted = await resumeManagedTicket(node.ticket_task_id, new Date().toISOString(), {
      mode: 'adopt-commit',
    })
    expect(adopted).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify', adoptedCommit: finished },
    })

    const ticks = await tickUntil(
      seeded.workflowId,
      happyWorker(),
      (res) => res.status === 'DONE',
      15,
    )
    expect(ticks.at(-1)?.status).toBe('DONE')

    // 再测 workflow-retry 对非自动恢复的越界/漂移失败节点自动备份 + reset
    const driftWf = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
    })
    const outOfScopeWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const commit = await commitFile(input.workspace_path, 'outside.txt', 'drift\n')
        return success('execute', { commit, worktree_head: commit })
      }
      return success(input.stage)
    })
    await tickUntil(driftWf.workflowId, outOfScopeWorker, (res) => res.status === 'PAUSED', 10)
    const driftNode = await nodeRow(driftWf.workflowId, 'ticket-1')
    const driftTask = await asRole('keel_control', (c) =>
      c.query<{ worktree_path: string; baseline_commit: string }>(
        'SELECT worktree_path, baseline_commit FROM managed_ticket_task WHERE id=$1',
        [driftNode.ticket_task_id],
      ),
    )
    const driftRow = driftTask.rows[0]
    if (driftRow === undefined) throw new Error('missing drift task row')
    expect(await head(driftRow.worktree_path)).not.toBe(driftRow.baseline_commit)

    const retried = await retryManagedWorkflow(driftWf.workflowId)
    expect(retried).toMatchObject({
      ok: true,
      value: { status: 'READY', retriedNodes: ['ticket-1'] },
    })
    expect(await head(driftRow.worktree_path)).toBe(driftRow.baseline_commit)

    const cleanedEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketWorktreeCleaned'`,
        [driftNode.ticket_task_id],
      ),
    )
    expect(cleanedEvents.rows).toHaveLength(1)
    expect(cleanedEvents.rows[0]?.payload).toMatchObject({
      reason: 'workflow_retry_reset',
    })
    expect(String(cleanedEvents.rows[0]?.payload.backupRef)).toMatch(/^refs\/keel\/backups\//)
  })

  it('恢复返工后残留的 CHECK_FAILED 父状态，保留人工暂停和仍失败的节点 (#457)', async () => {
    const { workflowId } = await seedWorkflow(fixtureRoutePlan('M', 2), {
      completionTarget: 'merged',
    })
    const worker = happyWorker()
    const tick = () => tickManagedWorkflow(worker, undefined, { inlineTicket: false })
    await tick()
    const first = await nodeRow(workflowId, 'ticket-1')
    const pause = (reason: string) =>
      asRole('keel_control', (c) =>
        c.query("UPDATE managed_workflow SET status='PAUSED',last_error=$2 WHERE id=$1", [
          workflowId,
          reason,
        ]),
      )
    await pause('CHECK_FAILED: ci/test')
    expect(await tick()).toEqual(ok(null))
    await asRole('keel_control', (c) =>
      ticketEvent(c, first.ticket_task_id, 'ManagedCiReworkRequested', {}),
    )
    await pause('PAUSED_BY_USER: review')
    expect(await tick()).toEqual(ok(null))

    await pause('CHECK_FAILED: ci/test')
    expect(await tick()).toMatchObject({ ok: true, value: { workflowId, status: 'READY' } })
    expect(await tick()).toEqual(ok(null))

    await pause('CHECK_FAILED: ci/test')
    await asRole('keel_control', (c) =>
      c.query(
        "UPDATE managed_workflow_node SET status='FAILED',last_error='WORKSPACE_ERROR' WHERE workflow_id=$1 AND node_key='ticket-2'",
        [workflowId],
      ),
    )
    expect(await tick()).toEqual(ok(null))
  })

  it('inlineTicket=false 时跳过已物化但仍在运行 ticket 的 workflow 并在完成后重新接管归档，withManagedMirrorLock 串行化同仓操作', async () => {
    const wfA = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#2841',
    })
    const wfB = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#2842',
    })

    // 1. 第一轮 inlineTicket=false 物化 wfA（但不内联跑 execute）
    const first = await tickManagedWorkflow(happyWorker(), undefined, { inlineTicket: false })
    expect(first).toMatchObject({
      ok: true,
      value: { workflowId: wfA.workflowId, status: 'READY', action: 'materialized' },
    })
    const nodeA = await nodeRow(wfA.workflowId, 'ticket-1')
    expect(nodeA.status).toBe('READY')

    // 2. wfA 节点已在 READY 等 ticket worker 执行；inlineTicket=false 跳过 wfA 直接物化 wfB
    const second = await tickManagedWorkflow(happyWorker(), undefined, { inlineTicket: false })
    expect(second).toMatchObject({
      ok: true,
      value: { workflowId: wfB.workflowId, status: 'READY', action: 'materialized' },
    })

    // 3. 当 wfA 和 wfB 都在 READY/RUNNING 且没有其他未物化工作流时，inlineTicket=false 返回 null（不空转抢锁）
    const idle = await tickManagedWorkflow(happyWorker(), undefined, { inlineTicket: false })
    expect(idle).toEqual(ok(null))

    // 4. ticket worker 跑完 wfA 的 execute→verify→review→land 到达 PR_READY 后，coordinator 重新认领 wfA 并归档 DONE
    const worker = happyWorker()
    for (let i = 0; i < 4; i++) {
      await tickManagedTicket(worker, nodeA.ticket_task_id)
    }
    const archived = await tickManagedWorkflow(worker, undefined, { inlineTicket: false })
    expect(archived).toMatchObject({
      ok: true,
      value: { workflowId: wfA.workflowId, status: 'DONE' },
    })

    // 5. 同仓 bare mirror 锁互斥串行执行
    const lockRoot = await realpath(await mkdtemp(join(tmpdir(), 'keel-mirror-lock-')))
    try {
      const ws = new GitWorkspace({ root: lockRoot })
      const timeline: string[] = []
      let releaseFirst!: () => void
      const firstEntered = new Promise<void>((resolve) => {
        void ws.withManagedMirrorLock(wfA.repoId, 'clone-1', async () => {
          timeline.push('enter-1')
          resolve()
          await new Promise<void>((done) => {
            releaseFirst = done
          })
          timeline.push('exit-1')
          return ok(1)
        })
      })
      await firstEntered
      const secondDone = ws.withManagedMirrorLock(wfA.repoId, 'clone-2', async () => {
        timeline.push('enter-2')
        timeline.push('exit-2')
        return ok(2)
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(timeline).toEqual(['enter-1'])
      releaseFirst()
      await secondDone
      expect(timeline).toEqual(['enter-1', 'exit-1', 'enter-2', 'exit-2'])
    } finally {
      await rm(lockRoot, { recursive: true, force: true })
    }
  })

  it('状态同步与协调认领不消耗 workflow attempts，预算满时保护在途/已成功票，真耗尽带诊断并支持 retry 扩容 (#287)', async () => {
    // 1. READY 图协调（inlineTicket=false）与 WAITING/PAUSED 同步不增加 workflow.attempts
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#2871',
    })
    const before = await getManagedWorkflowProjection(seeded.workflowId)
    if (!before.ok) throw new Error(before.error.detail)
    const initialAttempts = before.value.workflow.attempts

    const mat = await tickManagedWorkflow(happyWorker(), undefined, { inlineTicket: false })
    expect(mat).toMatchObject({
      ok: true,
      value: { workflowId: seeded.workflowId, action: 'materialized', status: 'READY' },
    })
    const afterMat = await getManagedWorkflowProjection(seeded.workflowId)
    if (!afterMat.ok) throw new Error(afterMat.error.detail)
    expect(afterMat.value.workflow.attempts).toBe(initialAttempts)

    // 2. 即使 workflow attempts 已被规划耗时占满到 max_attempts：
    //    2a) 若有 ticket 正在 RUNNING，claimManagedWorkflow 延后而不是判 FAILED
    const node = await nodeRow(seeded.workflowId, 'ticket-1')
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow
         SET status='RUNNING',lease_token=gen_random_uuid(),
             lease_until=now() - interval '10 seconds',
             attempts=10,max_attempts=10
         WHERE id=$1`,
        [seeded.workflowId],
      )
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [
        node.ticket_task_id,
      ])
    })
    const deferredClaim = await claimManagedWorkflow(new Date().toISOString(), seeded.workflowId)
    expect(deferredClaim).toBeNull()
    const deferredProj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!deferredProj.ok) throw new Error(deferredProj.error.detail)
    expect(deferredProj.value.workflow.status).toBe('READY')
    expect(
      deferredProj.value.workflow.status !== 'FAILED',
      '在途 ticket 未落地时不能把工作流判死',
    ).toBe(true)

    //    2b) 若 ticket 已经完成至 DONE/PR_READY，即使工作流 attempts=max_attempts 仍放行同步并归档 DONE
    await tickManagedTicket(happyWorker(), node.ticket_task_id)
    for (let i = 0; i < 4; i++) {
      await asOwner((c) =>
        c.query(`UPDATE managed_ticket_task SET status='READY' WHERE id=$1 AND status='RUNNING'`, [
          node.ticket_task_id,
        ]),
      )
      await tickManagedTicket(happyWorker(), node.ticket_task_id)
    }
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET status='RUNNING',lease_token=gen_random_uuid(),
             lease_until=now() - interval '10 seconds',
             attempts=10,max_attempts=10
         WHERE id=$1`,
        [seeded.workflowId],
      ),
    )
    const archived = await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    expect(archived).toMatchObject({
      ok: true,
      value: { workflowId: seeded.workflowId, status: 'DONE' },
    })

    // 3. 真正在无图且无在途票时耗尽预算 → 判 FAILED 且 last_error + event 含最近认领诊断
    const routingExhausted = await seedWorkflow(fixtureRoutePlan('S', 1), {
      importPlan: false,
      externalIssue: 'acme/widget#2872',
    })
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET attempts=5,max_attempts=5 WHERE id=$1`, [
        routingExhausted.workflowId,
      ]),
    )
    const exhaustedClaim = await claimManagedWorkflow(
      new Date().toISOString(),
      routingExhausted.workflowId,
    )
    expect(exhaustedClaim).toBeNull()
    const failedProj = await getManagedWorkflowProjection(routingExhausted.workflowId)
    if (!failedProj.ok) throw new Error(failedProj.error.detail)
    expect(failedProj.value.workflow.status).toBe('FAILED')
    expect(failedProj.value.workflow.last_error).toContain('ATTEMPT_LIMIT:')
    expect(failedProj.value.workflow.last_error).toContain('5/5')

    // 4. PAUSED 规划重试在 attempts >= max_attempts 时自动扩容 max_attempts 而不丢历史计数
    const pausedRetry = await seedWorkflow(fixtureRoutePlan('S', 1), {
      importPlan: false,
      externalIssue: 'acme/widget#2873',
    })
    await asOwner((c) =>
      c.query(`UPDATE managed_workflow SET status='PAUSED',attempts=8,max_attempts=8 WHERE id=$1`, [
        pausedRetry.workflowId,
      ]),
    )
    const retried = await retryManagedWorkflow(pausedRetry.workflowId)
    expect(retried).toMatchObject({ ok: true, value: { status: 'ROUTING' } })
    const afterRetry = await getManagedWorkflowProjection(pausedRetry.workflowId)
    if (!afterRetry.ok) throw new Error(afterRetry.error.detail)
    expect(afterRetry.value.workflow.attempts).toBe(8)
    expect(afterRetry.value.workflow.max_attempts).toBe(13)
  })

  it('buildPlanContext 包含覆盖伴生测试/共享模块/文档配置的 plan_scope_guidance (#288)', async () => {
    let seenSections: readonly { id: string; content: string }[] = []
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      importPlan: false,
      externalIssue: 'acme/widget#2881',
    })
    const worker: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async (input) => {
        seenSections = input.context.sections.map((s) => ({ id: s.id, content: s.content }))
        return {
          ok: true,
          value: {
            output: fixtureRoutePlan('S', 1),
            usage: ZERO_USAGE,
          },
          usage: ZERO_USAGE,
        }
      },
    }
    const planned = await tickManagedWorkflow(worker, seeded.workflowId)
    expect(planned).toMatchObject({ ok: true, value: { status: 'READY', action: 'planned' } })
    const guidance = seenSections.find((s) => s.id === 'plan_scope_guidance')
    expect(guidance?.content).toContain('伴生测试目录')
    expect(guidance?.content).toContain('patterns')
    expect(guidance?.content).toContain('package.json')
    expect(guidance?.content).toContain('消费一致性测试')
  })

  it('resumeManagedTicket 联动解除节点 FAILED 与 PAUSED 工作流，多节点仍有其他 FAILED 时保持 PAUSED', async () => {
    // 1. 单节点 SCOPE_VIOLATION 进入 PAUSED 后，仅调用 resumeManagedTicket 即可恢复并走完 DONE
    const scopedPlan = {
      schema_version: '1.0',
      route_size: 'S',
      summary: 'narrow scope',
      tickets: [
        {
          key: 'ticket-1',
          ticket_id: 'JT-TEST-1',
          title: 'ticket 1',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: ['tests pass'],
        },
      ],
    } as unknown as JstackRoutePlan
    const single = await seedWorkflow(scopedPlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#401',
    })
    const oosWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const commit = await commitFile(
          input.workspace_path,
          'src/shared/extra.ts',
          'export const expanded = true\n',
        )
        return success('execute', { commit, worktree_head: commit })
      }
      return success(input.stage)
    })
    await tickUntil(single.workflowId, oosWorker, (res) => res.status === 'PAUSED', 10)
    const pausedProj = await getManagedWorkflowProjection(single.workflowId)
    if (!pausedProj.ok) throw new Error(pausedProj.error.detail)
    expect(pausedProj.value.workflow.status).toBe('PAUSED')
    const singleNode = pausedProj.value.nodes[0]
    if (singleNode?.ticket_task_id === null || singleNode === undefined)
      throw new Error('missing single node task')
    expect(singleNode.status).toBe('FAILED')

    const resumed = await resumeManagedTicket(singleNode.ticket_task_id, new Date().toISOString(), {
      mode: 'adopt-commit',
      expandScope: ['src/shared'],
    })
    expect(resumed).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify', expandedScopePaths: ['src/app', 'src/shared'] },
    })
    const afterResume = await getManagedWorkflowProjection(single.workflowId)
    if (!afterResume.ok) throw new Error(afterResume.error.detail)
    expect(afterResume.value.workflow.status).toBe('READY')
    expect(afterResume.value.workflow.last_error).toBeNull()
    expect(afterResume.value.nodes[0]?.status).toBe('READY')
    expect(afterResume.value.nodes[0]?.last_error).toBeNull()

    const finished = await tickUntil(
      single.workflowId,
      happyWorker(),
      (r) => r.status === 'DONE',
      10,
    )
    expect(finished.at(-1)?.status).toBe('DONE')

    // 2. 双并发节点同时 FAILED 时，只恢复其中一单，父工作流仍保持 PAUSED 直到另一单也恢复
    const parallelPlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'parallel pause',
      tickets: [
        {
          key: 'ticket-a',
          ticket_id: 'JT-TEST-A',
          title: 'ticket a',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/a'],
          acceptance: ['tests pass'],
        },
        {
          key: 'ticket-b',
          ticket_id: 'JT-TEST-B',
          title: 'ticket b',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/b'],
          acceptance: ['tests pass'],
        },
      ],
    } as unknown as JstackRoutePlan
    const dual = await seedWorkflow(parallelPlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#402',
    })
    await tickUntil(dual.workflowId, happyWorker(), () => false, 2).catch(() => undefined)
    const dualProj = await getManagedWorkflowProjection(dual.workflowId)
    if (!dualProj.ok) throw new Error(dualProj.error.detail)
    const [nodeA, nodeB] = dualProj.value.nodes
    if (nodeA?.ticket_task_id == null || nodeB?.ticket_task_id == null)
      throw new Error('missing parallel tasks')

    await pauseManagedTicket(nodeA.ticket_task_id, 'pause A', new Date().toISOString())
    await pauseManagedTicket(nodeB.ticket_task_id, 'pause B', new Date().toISOString())
    const dualPaused = await tickManagedWorkflow(happyWorker(), dual.workflowId)
    expect(dualPaused).toMatchObject({ ok: true, value: { status: 'PAUSED' } })

    expect((await resumeManagedTicket(nodeA.ticket_task_id, new Date().toISOString())).ok).toBe(
      true,
    )
    const afterFirst = await getManagedWorkflowProjection(dual.workflowId)
    if (!afterFirst.ok) throw new Error(afterFirst.error.detail)
    expect(afterFirst.value.nodes.find((n) => n.node_key === 'ticket-a')?.status).toBe('READY')
    expect(afterFirst.value.nodes.find((n) => n.node_key === 'ticket-b')?.status).toBe('FAILED')
    expect(afterFirst.value.workflow.status).toBe('PAUSED')

    expect((await resumeManagedTicket(nodeB.ticket_task_id, new Date().toISOString())).ok).toBe(
      true,
    )
    const afterSecond = await getManagedWorkflowProjection(dual.workflowId)
    if (!afterSecond.ok) throw new Error(afterSecond.error.detail)
    expect(afterSecond.value.nodes.every((n) => n.status === 'READY')).toBe(true)
    expect(afterSecond.value.workflow.status).toBe('READY')
  })

  it('retryAction 解除 ACTION_BLOCKED 后同步唤醒 FAILED 节点与 PAUSED 工作流并完成归档', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#403',
    })
    const stageWorker = workerWith(async (input) => {
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      const output = { ...result.value.output } as Record<string, unknown>
      delete output.requested_action
      return output
    })
    await tickUntil(seeded.workflowId, stageWorker, (res) => res.status === 'WAITING_GATEWAY', 10)
    const blockedAction = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          return ok({ number: 12, url: 'https://example.test/pull/12', created: true })
        },
      },
    })
    expect(blockedAction).toMatchObject({ ok: true, value: { status: 'BLOCKED' } })
    await tickManagedWorkflow(happyWorker(), seeded.workflowId)
    const pausedProj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!pausedProj.ok) throw new Error(pausedProj.error.detail)
    expect(pausedProj.value.workflow.status).toBe('PAUSED')
    const node = pausedProj.value.nodes[0]
    if (node?.ticket_task_id == null) throw new Error('missing node task')
    expect(node.status).toBe('FAILED')

    const at = new Date().toISOString()
    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'cycle4-push-pr',
      version: 1,
      project_id: seeded.repoId,
      approved_by_owner: 'owner',
      approved_at: at,
      valid_from: at,
      created_at: at,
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
          required_checks: ['test'],
          mode: 'delegated',
        },
      ],
    }
    expect((await recordDelegationPolicy(policy)).ok).toBe(true)
    if (!blockedAction.ok || blockedAction.value === null) throw new Error('missing outbox')
    expect((await retryAction(blockedAction.value.outboxId, new Date().toISOString())).ok).toBe(
      true,
    )

    const resumedProj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!resumedProj.ok) throw new Error(resumedProj.error.detail)
    expect(resumedProj.value.workflow.status).toBe('READY')
    expect(resumedProj.value.nodes[0]?.status).toBe('READY')

    const pushed = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          return ok({ number: 12, url: 'https://example.test/pull/12', created: true })
        },
      },
    })
    expect(pushed).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const headSha = await head(worktree)
    const headBranch = await git(worktree, 'branch', '--show-current')
    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/workflow',
            prUrl: 'https://example.test/pull/12',
            prState: 'open',
            headBranch,
            baseBranch: 'main',
            headSha,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'success',
                externalId: 'ok',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })
    const archived = await tickManagedWorkflow(
      {
        ...happyWorker(),
        pullRequests: {
          async getPullRequest() {
            return ok({
              number: 12,
              url: 'https://example.test/pull/12',
              state: 'open',
              merged: false,
              mergedAt: null,
              mergeSha: null,
              closedAt: null,
              headBranch,
              baseBranch: 'main',
              headSha,
            })
          },
        },
      },
      seeded.workflowId,
    )
    expect(archived).toMatchObject({ ok: true, value: { status: 'DONE' } })
  })

  it('pr_ready 交付的 PR 在归档前被外部同步分支并合并（headSha 变化但已 MERGED）仍可正常归档为 DONE，merged 模式保持严格校验', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#404',
    })
    expect((await recordDelegationPolicy(fixtureDeliveryPolicy(seeded.repoId))).ok).toBe(true)
    const stageWorker = workerWith(async (input) => {
      const result = await happyWorker().run(input)
      if (!result.ok) throw new Error(result.error.detail)
      const output = { ...result.value.output } as Record<string, unknown>
      delete output.requested_action
      return output
    })
    await tickUntil(seeded.workflowId, stageWorker, (res) => res.status === 'WAITING_GATEWAY', 10)
    const pushed = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          return ok({ number: 331, url: 'https://example.test/pull/331', created: true })
        },
      },
    })
    expect(pushed).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const headSha = await head(worktree)
    const headBranch = await git(worktree, 'branch', '--show-current')
    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/workflow',
            prUrl: 'https://example.test/pull/331',
            prState: 'open',
            headBranch,
            baseBranch: 'main',
            headSha,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'success',
                externalId: 'ok',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })

    // 模拟维护者在 GitHub 点击 Update branch + Squash and merge：headSha 已改变，但 PR 已 closed+merged
    const updatedBranchHeadSha = '1'.repeat(40)
    const mergeSha = '2'.repeat(40)
    const archived = await tickManagedWorkflow(
      {
        ...stageWorker,
        pullRequests: {
          async getPullRequest() {
            return ok({
              number: 331,
              url: 'https://example.test/pull/331',
              state: 'closed',
              merged: true,
              mergedAt: new Date().toISOString(),
              mergeSha,
              closedAt: new Date().toISOString(),
              headBranch,
              baseBranch: 'main',
              headSha: updatedBranchHeadSha,
            })
          },
        },
      },
      seeded.workflowId,
    )
    expect(archived).toMatchObject({ ok: true, value: { status: 'DONE' } })
    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    expect(proj.value.workflow.status).toBe('DONE')
    expect(proj.value.nodes[0]?.status).toBe('ARCHIVED')
  })

  it('#589 全局认领模板的 ROUTING 到期边界与健康仓分开', async () => {
    const older = await seedWorkflow(fixtureRoutePlan('S', 1), { importPlan: false })
    onTestFinished(() => rm(dirname(older.repo), { recursive: true, force: true }))
    const independent = await seedWorkflow(fixtureRoutePlan('S', 1), { importPlan: false })
    onTestFinished(() => rm(dirname(independent.repo), { recursive: true, force: true }))
    const now = '2026-12-07T12:00:00.000Z'
    const rejectedPlanner = vi.fn<NonNullable<ManagedWorkflowWorker['plan']>>(async () => ({
      ok: false,
      error: makeError('HARNESS_UNAVAILABLE', 'synthetic upstream 429 quota exceeded'),
      usage: ZERO_USAGE,
    }))
    expect(
      await tickManagedWorkflow({ ...happyWorker(), plan: rejectedPlanner }, older.workflowId, {
        now,
      }),
    ).toMatchObject({
      ok: true,
      value: { workflowId: older.workflowId, status: 'ROUTING', action: 'plan_backoff' },
    })
    const deadline = await asOwner(
      async (c) =>
        (
          await c.query<{ due: string }>(
            `SELECT payload->>'retryAfter' AS due FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowStatusChanged'
           AND payload->>'action'='plan_backoff' ORDER BY seq DESC LIMIT 1`,
            [older.workflowId],
          )
        ).rows[0]?.due,
    )
    if (deadline === undefined) throw new Error('真实退避写入没有产生到期时间')
    expect(Date.parse(deadline)).toBeGreaterThan(Date.parse(now))
    const before = new Date(Date.parse(deadline) - 1).toISOString()

    // 必须走全局认领，不用有目标 ID 的强制重试入口。
    expect(await claimManagedWorkflow(before)).toMatchObject({
      workflow: { id: independent.workflowId },
    })
    expect(await claimManagedWorkflow(before)).toBeNull()
    expect(await getManagedWorkflowProjection(older.workflowId)).toMatchObject({
      ok: true,
      value: { workflow: { status: 'ROUTING', lease_token: null, attempts: 0 } },
    })
    expect(await claimManagedWorkflow(deadline)).toMatchObject({
      workflow: { id: older.workflowId },
    })
    expect(await getManagedWorkflowProjection(older.workflowId)).toMatchObject({
      ok: true,
      value: { workflow: { status: 'RUNNING', lease_token: expect.any(String) } },
    })
    expect(await claimManagedWorkflow(deadline)).toBeNull()
    expect(rejectedPlanner).toHaveBeenCalledTimes(1)
  })

  it('ROUTING 阶段连续 HARNESS_UNAVAILABLE 走指数退避且不烧 attempts，第 4 次转 PAUSED，workflow-retry 后重置计数', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#405',
    })
    await cancelManagedWorkflow(seeded.workflowId, 1, 'setup', new Date().toISOString())
    const created = await createManagedWorkflow(
      seeded.repoId,
      join(dirname(seeded.repo), 'route-package.json'),
      '[Epic] routing backoff test',
      { scopePaths: ['src'], worktreeRoot: join(seeded.worktreeRoot, 'routing-backoff') },
    )
    if (!created.ok) throw new Error(created.error.detail)
    const wfId = created.value

    let shouldFail = true
    const planWorker: ManagedWorkflowWorker = {
      ...happyWorker(),
      plan: async () => {
        if (shouldFail) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'upstream 429 quota exceeded'),
            usage: ZERO_USAGE,
          }
        }
        return { ok: true, value: { output: fixtureRoutePlan('S', 1), usage: ZERO_USAGE } }
      },
    }

    // 第 1-3 次 HARNESS_UNAVAILABLE：保持 ROUTING 并写入退避窗，attempts 回滚不递增
    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'ROUTING', action: 'plan_backoff' },
    })
    // 无定向 worker 轮询在退避窗内跳过该 ROUTING workflow
    expect(await claimManagedWorkflow(new Date().toISOString())).toBeNull()

    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'ROUTING', action: 'plan_backoff' },
    })
    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'ROUTING', action: 'plan_backoff' },
    })

    // 第 4 次耗尽 30s/120s/300s 退避后转为 PAUSED，attempts 保持为 0（未被 429 烧光）
    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'PAUSED', action: 'plan_failed' },
    })
    const pausedProj = await getManagedWorkflowProjection(wfId)
    expect(pausedProj.ok && pausedProj.value.workflow.attempts).toBe(0)

    // workflow-retry 重置为 ROUTING 且清零连续退避计数
    expect(await retryManagedWorkflow(wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'ROUTING' },
    })
    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'ROUTING', action: 'plan_backoff' },
    })

    // 模型恢复后（含明确指定 workflowId 立即重试）完成规划进入 READY
    shouldFail = false
    expect(await tickManagedWorkflow(planWorker, wfId)).toMatchObject({
      ok: true,
      value: { workflowId: wfId, status: 'READY', action: 'planned' },
    })
  })

  it('#508 协商 planning_contract=advisory 时支持超长单交付直通、单节点 L/XL、动态重排并保留旧包严格边界与越权拒绝', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5079',
    })
    const strictV2 = fixtureRoutePackage({
      completionTarget: 'branch_ready',
    })
    const advisoryV2 = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    })
    const strictPath = join(dirname(seeded.repo), 'route-strict-508.json')
    const advisoryPath = join(dirname(seeded.repo), 'route-advisory-508.json')
    await writeFile(strictPath, JSON.stringify(strictV2), 'utf8')
    await writeFile(advisoryPath, JSON.stringify(advisoryV2), 'utf8')
    const longSingleRequest = `实现跨模块导出规范 ${' detail'.repeat(1300)}` // > 8000 chars

    // 1. new × old: strict 2.0 (>6000 字符) 不会直通，仍等待 planner；advisory 则可直接单节点 L 直达 READY 且落库 ticket_size='L'
    const strictCreated = await createManagedWorkflow(
      seeded.repoId,
      strictPath,
      longSingleRequest,
      {
        scopePaths: ['src', 'docs'],
        worktreeRoot: join(seeded.worktreeRoot, 'strict-508'),
        externalIssue: 'acme/widget#5080',
      },
    )
    expect(strictCreated.ok).toBe(true)
    if (!strictCreated.ok) throw new Error(strictCreated.error.detail)
    const strictWfId = strictCreated.value
    const { plan: _omittedPlan, ...noPlanWorker } = happyWorker()
    void _omittedPlan
    const strictTick = await tickManagedWorkflow(noPlanWorker, strictWfId)
    expect(strictTick).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', action: 'plan_required' },
    })

    const advisoryCreated = await createManagedWorkflow(
      seeded.repoId,
      advisoryPath,
      longSingleRequest,
      {
        scopePaths: ['src', 'docs'],
        worktreeRoot: join(seeded.worktreeRoot, 'advisory-508'),
        externalIssue: 'acme/widget#5081',
      },
    )
    expect(advisoryCreated.ok).toBe(true)
    if (!advisoryCreated.ok) throw new Error(advisoryCreated.error.detail)
    const advisoryWfId = advisoryCreated.value
    const directTick = await tickManagedWorkflow(happyWorker(), advisoryWfId, {
      inlineTicket: false,
    })
    expect(directTick).toMatchObject({ ok: true, value: { status: 'READY' } })
    const directProj = await getManagedWorkflowProjection(advisoryWfId)
    expect(directProj.ok).toBe(true)
    if (directProj.ok) {
      expect(directProj.value.nodes).toHaveLength(1)
      expect(directProj.value.nodes[0]?.ticket_size).toBe('L')
    }

    // 2. 动态重排（未物化工作流允许 replan 为 L->多节点并行图；narrow scope 越权仍拒绝）
    const manualCreated = await createManagedWorkflow(
      seeded.repoId,
      advisoryPath,
      '[Epic] 自主动态重排验证',
      {
        scopePaths: ['src/app'],
        worktreeRoot: join(seeded.worktreeRoot, 'replan-508'),
        externalIssue: 'acme/widget#5082',
      },
    )
    if (!manualCreated.ok) throw new Error(manualCreated.error.detail)
    const manualWfId = manualCreated.value
    const initialPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'XL',
      summary: 'initial single XL node',
      tickets: [
        {
          key: 'n1',
          ticket_id: 'JT-5082-1',
          title: 'single XL node',
          size: 'XL',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: ['done'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(manualWfId, initialPlan)).ok).toBe(true)

    const unauthorizedReplan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'outside scope',
      tickets: [
        {
          key: 'n1',
          ticket_id: 'JT-5082-1',
          title: 'outside',
          size: 'L',
          depends_on: [],
          scope_paths: ['docs/other'],
          acceptance: ['no'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(manualWfId, unauthorizedReplan, true)).ok).toBe(false)

    const validReplan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'XS',
      summary: 'replanned parallel two nodes',
      tickets: [
        {
          key: 'p1',
          ticket_id: 'JT-5082-A',
          title: 'parallel A',
          size: 'L',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: ['A done'],
        },
        {
          key: 'p2',
          ticket_id: 'JT-5082-B',
          title: 'parallel B',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: ['B done'],
        },
      ],
    }
    expect(await commitManagedWorkflowPlan(manualWfId, validReplan, true)).toMatchObject({
      ok: true,
      value: { version: 2, nodeKeys: ['p1', 'p2'] },
    })
    const replannedProj = await getManagedWorkflowProjection(manualWfId)
    expect(replannedProj.ok && replannedProj.value.nodes.map((n) => n.ticket_size)).toEqual([
      'L',
      'S',
    ])
  })

  it('#510 全链路需求义务账本：覆盖 16+ 项、>2000/>16000 字符、背景清单分离、纯正文抽取与重规划/修订/迟到回执隔离', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5100',
    })
    const baselineCommit = await head(seeded.repo)
    const advisoryV2 = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    })
    const advisoryPath = join(dirname(seeded.repo), 'route-advisory-510.json')
    await writeFile(advisoryPath, JSON.stringify(advisoryV2), 'utf8')

    // 1. 类 A + B：18 条清单 + 单项超过 2500 字符 + 总正文超过 18500 字符，均无lossy截断
    const filler2500 = 'x'.repeat(2300)
    const longItem17 = `第17项条件头部 ${filler2500} CRITICAL_AFTER_2300_CONDITION`
    const paddingBlock = `补充上下文细节：${'p'.repeat(16500)}`
    const items1To18 = [
      ...Array.from({ length: 16 }, (_, idx) => `- [ ] 交付条件 #${idx + 1}`),
      `- [ ] ${longItem17}`,
      `- [ ] 尾部超越16000字符的关键要求 TAIL_AFTER_16000`,
    ]
    const reqAB = [
      'GitHub issue acme/widget#5101：超长多清单完整保留测试',
      '',
      '## 交付目标',
      paddingBlock,
      '',
      '## 验收标准',
      ...items1To18,
      '',
      '来源：https://github.com/acme/widget/issues/5101',
    ].join('\n')
    expect(reqAB.length).toBeGreaterThan(18_500)

    const createdAB = await createManagedWorkflow(seeded.repoId, advisoryPath, reqAB, {
      scopePaths: ['src/app'],
      worktreeRoot: join(seeded.worktreeRoot, 'obl-ab'),
      externalIssue: 'acme/widget#5101',
    })
    if (!createdAB.ok) throw new Error(createdAB.error.detail)
    const wfAB = createdAB.value

    // 超过 MAX_RAW_REQUEST_CHARS 时 fail-closed，绝不静默丢尾
    const oversize = await createManagedWorkflow(
      seeded.repoId,
      advisoryPath,
      'A'.repeat(MAX_RAW_REQUEST_CHARS + 1),
      {
        scopePaths: ['src/app'],
        worktreeRoot: join(seeded.worktreeRoot, 'obl-oversize'),
        externalIssue: 'acme/widget#5109',
      },
    )
    expect(oversize.ok).toBe(false)
    if (!oversize.ok) expect(oversize.error.kind).toBe('CONTEXT_BUDGET_EXCEEDED')

    const restoredSource = await asRole('keel_control', (c) => readWorkflowSourceInTx(c, wfAB))
    expect(restoredSource.chunkCount).toBeGreaterThanOrEqual(3)
    expect(restoredSource.text).toContain('CRITICAL_AFTER_2300_CONDITION')
    expect(restoredSource.text).toContain('TAIL_AFTER_16000')

    // 直通接单保留全部 18 条，且不截断第 17 条 2300 字符后条件与第 18 条
    const tickedAB = await tickManagedWorkflow(happyWorker(), wfAB, { inlineTicket: false })
    expect(tickedAB).toMatchObject({ ok: true, value: { action: 'materialized' } })
    const projAB = await getManagedWorkflowProjection(wfAB)
    if (!projAB.ok) throw new Error(projAB.error.detail)
    expect(projAB.value.nodes[0]?.acceptance).toHaveLength(18)
    expect(projAB.value.nodes[0]?.acceptance[16]).toContain('CRITICAL_AFTER_2300_CONDITION')
    expect(projAB.value.nodes[0]?.acceptance[17]).toContain('TAIL_AFTER_16000')
    expect(projAB.value.obligations?.total_active).toBe(18)
    expect(projAB.value.obligations?.uncovered_obligation_ids).toEqual([])

    // 2. 类 C：背景 checklist 混入 + 独立验收段 + 明确非目标；拆分漏掉第 16 项时可在账本精确定位未覆盖项
    const checklist16 = Array.from({ length: 16 }, (_, idx) => `- [ ] 核心交付条目 ${idx + 1}`)
    const reqC = [
      '# 多阶段交付任务',
      '',
      '## 背景与历史上下文',
      '- [x] 背景调研已完成（历史步骤，非本票验收项）',
      '- [ ] 背景补充材料待归档',
      '',
      '## 非目标',
      '- 不修改数据库表结构（严格保留 31 张表）',
      '',
      '## 验收标准',
      ...checklist16,
    ].join('\n')
    const createdC = await createManagedWorkflow(seeded.repoId, advisoryPath, reqC, {
      scopePaths: ['src/app'],
      worktreeRoot: join(seeded.worktreeRoot, 'obl-c'),
      externalIssue: 'acme/widget#5102',
    })
    if (!createdC.ok) throw new Error(createdC.error.detail)
    const wfC = createdC.value
    const ledgerC1 = await queryWorkflowObligationLedger(wfC)
    if (!ledgerC1.ok) throw new Error(ledgerC1.error.detail)
    expect(ledgerC1.value.active_count).toBe(16)
    expect(ledgerC1.value.non_goals.map((n) => n.text)).toEqual([
      '不修改数据库表结构（严格保留 31 张表）',
    ])
    expect(ledgerC1.value.obligations.some((o) => o.text.includes('背景调研已完成'))).toBe(false)

    // 拆分图故意漏掉第 16 条：plan 允许提交，但账本精确报告仅第 16 条处于 UNCOVERED
    const splitMissing16: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'split two nodes missing item 16',
      tickets: [
        {
          key: 'part-a',
          ticket_id: 'JT-5102-A',
          title: '前半交付',
          size: 'S',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: checklist16.slice(0, 8).map((s) => s.replace('- [ ] ', '')),
        },
        {
          key: 'part-b',
          ticket_id: 'JT-5102-B',
          title: '后半交付（遗漏第16条）',
          size: 'S',
          depends_on: ['part-a'],
          scope_paths: ['src/app'],
          acceptance: checklist16.slice(8, 15).map((s) => s.replace('- [ ] ', '')),
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfC, splitMissing16)).ok).toBe(true)
    const afterSplitLedger = await queryWorkflowObligationLedger(wfC)
    if (!afterSplitLedger.ok) throw new Error(afterSplitLedger.error.detail)
    expect(afterSplitLedger.value.uncovered_obligation_ids).toHaveLength(1)
    const missing16 = afterSplitLedger.value.obligations.find((o) =>
      afterSplitLedger.value.uncovered_obligation_ids.includes(o.obligation_id),
    )
    expect(missing16?.text).toBe('核心交付条目 16')

    // 重规划继承未完成项 + 受控正文修订仅令改动项失效 + 旧版迟到回执不得关闭新增条目
    const replanWith16: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'L',
      summary: 'replan with all 16 items',
      tickets: [
        {
          key: 'full-node',
          ticket_id: 'JT-5102-ALL',
          title: '补齐第 16 项后的全量节点',
          size: 'L',
          depends_on: [],
          scope_paths: ['src/app'],
          acceptance: checklist16.map((s) => s.replace('- [ ] ', '')),
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfC, replanWith16, true)).ok).toBe(true)
    const childWfId = randomUUID()
    const inherited = await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(
           id,repo_id,package_digest,repo_config_digest,baseline_commit,baseline_source,
           worktree_root,request,scope_paths,external_issue,completion_target,status
         )
         SELECT $1,repo_id,package_digest,repo_config_digest,baseline_commit,baseline_source,
                worktree_root,'replan child',scope_paths,NULL,completion_target,'READY'
         FROM managed_workflow WHERE id=$2`,
        [childWfId, wfC],
      )
      return inheritWorkflowObligationLedgerInTx(c, {
        parentWorkflowId: wfC,
        childWorkflowId: childWfId,
        childCompletionTarget: 'branch_ready',
        fallbackTitle: 'replan child',
        tickets: replanWith16.tickets,
        nodesByKey: new Map([['full-node', '00000000-0000-4000-8000-000000000510']]),
        reason: 'test_inheritance',
      })
    })
    expect(inherited.obligations.filter((o) => o.status === 'ACTIVE')).toHaveLength(16)

    // 先按 ledger_revision=2 为条目 1..15 绑定验证证据，随后注入正文修订（保留 1..15，新增条目 17）与可信评论（新增条目 18）
    const projC = await getManagedWorkflowProjection(wfC)
    const nodeFull = projC.ok ? projC.value.nodes[0] : undefined
    expect(nodeFull).toBeDefined()
    const ledgerBeforeEdit = await queryWorkflowObligationLedger(wfC)
    if (!ledgerBeforeEdit.ok || nodeFull === undefined) throw new Error('expected ledgerBeforeEdit')
    const first15Ids = ledgerBeforeEdit.value.obligations.slice(0, 15).map((o) => o.obligation_id)
    const evAccepted = await asRole('keel_control', async (c) => {
      await insertWorkflowEvidence(c, {
        workflow_id: wfC,
        graph_version: 2,
        node_id: nodeFull.id,
        stage: 'verify',
        input_commit: baselineCommit,
        diff_digest: 'd'.repeat(64),
        stage_digest: 'e'.repeat(64),
        branch: '',
        target_digest: 'f'.repeat(64),
        result_digest: 'c'.repeat(64),
        evidence_digest: 'a'.repeat(64),
        result: { ok: true },
        evidence: { verified: 15 },
      })
      return recordObligationEvidenceInTx(c, {
        workflowId: wfC,
        nodeId: nodeFull.id,
        nodeKey: nodeFull.node_key,
        obligationIds: first15Ids,
        stage: 'verify',
        commitSha: baselineCommit,
        evidenceDigest: 'a'.repeat(64),
        evidenceLedgerRevision: ledgerBeforeEdit.value.ledger_revision,
        verifiedAt: new Date().toISOString(),
      })
    })
    expect(evAccepted.acceptedIds).toHaveLength(15)

    // 正文修订：保留前 16 条列表义务，以正文追加第 17 条。
    await asRole('keel_control', async (c) => {
      const nodes = (
        await c.query(
          'SELECT * FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=2',
          [wfC],
        )
      ).rows
      await applySourceRevisionToObligationLedgerInTx(c, {
        workflowId: wfC,
        completionTarget: 'branch_ready',
        fallbackTitle: '多阶段交付任务',
        bodyRevision: 1,
        sanitizedBody: `${reqC}\n\n核心交付条目 17（修订新增）`,
        author: 'maintainer',
        nodes,
        now: new Date().toISOString(),
      })
      await applyTrustedCommentToObligationLedgerInTx(c, {
        workflowId: wfC,
        completionTarget: 'branch_ready',
        fallbackTitle: '多阶段交付任务',
        commentId: 9901,
        sanitizedBody: '- [ ] 维护者评论补充条款 18',
        author: 'maintainer',
        nodes,
        now: new Date().toISOString(),
      })
    })
    const ledgerAfterRevision = await queryWorkflowObligationLedger(wfC)
    if (!ledgerAfterRevision.ok) throw new Error(ledgerAfterRevision.error.detail)
    const added17 = ledgerAfterRevision.value.obligations.find((o) =>
      o.text.includes('核心交付条目 17（修订新增）'),
    )
    const added18 = ledgerAfterRevision.value.obligations.find((o) =>
      o.text.includes('维护者评论补充条款 18'),
    )
    if (added17 === undefined || added18 === undefined) {
      throw new Error('expected added17 and added18')
    }
    expect(added17.min_valid_ledger_revision).toBeGreaterThan(
      ledgerBeforeEdit.value.ledger_revision,
    )
    // 未修改的前 15 条仍保留 SATISFIED；用旧版本 ledger_revision 试图核销新增的 17/18 号项必须被拒绝！
    expect(ledgerAfterRevision.value.satisfied_count).toBe(15)
    const lateOldReceipt = await asRole('keel_control', (c) =>
      recordObligationEvidenceInTx(c, {
        workflowId: wfC,
        nodeId: nodeFull.id,
        nodeKey: nodeFull.node_key,
        obligationIds: [added17.obligation_id, added18.obligation_id],
        stage: 'verify',
        commitSha: baselineCommit,
        evidenceDigest: 'b'.repeat(64),
        evidenceLedgerRevision: ledgerBeforeEdit.value.ledger_revision,
        verifiedAt: new Date().toISOString(),
      }),
    )
    expect(lateOldReceipt.acceptedIds).toEqual([])
    expect(lateOldReceipt.rejectedStaleIds).toEqual([added17.obligation_id, added18.obligation_id])

    // 3. 类 D：无 checklist 纯正文分段抽取出可观察需求义务（直接直通，也不用标题笼统兜底）
    const reqD = [
      '## 实现目标',
      '系统需要在用户上传导出任务后生成唯一追踪号并持久化任务状态。当后台导出服务重启时自动恢复未完成作业并补发完成通知。',
      '',
      '## 示例参考',
      '例如订单号 ORD-1001 仅用于演示说明。',
    ].join('\n')
    const createdD = await createManagedWorkflow(seeded.repoId, advisoryPath, reqD, {
      scopePaths: ['src/app'],
      worktreeRoot: join(seeded.worktreeRoot, 'obl-d'),
      externalIssue: 'acme/widget#5103',
    })
    if (!createdD.ok) throw new Error(createdD.error.detail)
    const ledgerD = await queryWorkflowObligationLedger(createdD.value)
    if (!ledgerD.ok) throw new Error(ledgerD.error.detail)
    expect(ledgerD.value.obligations.map((o) => o.origin)).toEqual(['prose_clause', 'prose_clause'])
    expect(ledgerD.value.obligations.some((o) => o.text.includes('ORD-1001'))).toBe(false)
  })

  it('#511 终极组合验证：遗漏第 16 项、双节点接口组合失败与陈旧工作树触发最小增量返工，阻断假绿与弱化测试并支持重启幂等', async () => {
    // 1. 场景 A：16 条清单初始拆单遗漏第 16 项 -> 子票全部 ARCHIVED 后拒绝 DONE，自动派生 delta-repair-r1 补做并幂等收敛 DONE
    const seededA = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5111',
      importPlan: false,
    })
    const advisoryV2 = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    })
    const advisoryPathA = join(dirname(seededA.repo), 'route-advisory-511a.json')
    await writeFile(advisoryPathA, JSON.stringify(advisoryV2), 'utf8')
    const checklist16 = Array.from({ length: 16 }, (_, idx) => `- [ ] 组合验收第 ${idx + 1} 项`)
    const wfAReq = [
      'GitHub issue acme/widget#5111：16 项终验防漏项测试',
      '',
      '## 验收标准',
      ...checklist16,
    ].join('\n')
    const createdA = await createManagedWorkflow(seededA.repoId, advisoryPathA, wfAReq, {
      scopePaths: ['src'],
      worktreeRoot: join(seededA.worktreeRoot, 'root-a'),
      externalIssue: 'acme/widget#51111',
    })
    if (!createdA.ok) throw new Error(createdA.error.detail)
    const wfA = createdA.value
    const splitMissing16: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'split missing item 16',
      tickets: [
        {
          key: 'part-a',
          ticket_id: 'JT-5111-A',
          title: '前半部分',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: checklist16.slice(0, 8).map((s) => s.replace('- [ ] ', '')),
        },
        {
          key: 'part-b',
          ticket_id: 'JT-5111-B',
          title: '后半部分（漏16）',
          size: 'S',
          depends_on: ['part-a'],
          scope_paths: ['src'],
          acceptance: checklist16.slice(8, 15).map((s) => s.replace('- [ ] ', '')),
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfA, splitMissing16)).ok).toBe(true)

    const traceA = await tickUntil(
      wfA,
      obligationVerifyingWorker(happyWorker()),
      (res) => res.status === 'DONE',
      40,
    )
    expect(traceA.at(-1)?.status).toBe('DONE')
    const projA = await getManagedWorkflowProjection(wfA)
    if (!projA.ok) throw new Error(projA.error.detail)
    // 原拆单节点与 delta-repair-r1 均已 ARCHIVED，16/16 条需求义务全部带 commit/digest 逐项核验通过
    expect(projA.value.graph?.version).toBe(2)
    expect(projA.value.nodes).toHaveLength(3)
    expect(
      projA.value.nodes
        .map((n) => [n.node_key, n.status] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      ['delta-repair-r1', 'ARCHIVED'],
      ['part-a', 'ARCHIVED'],
      ['part-b', 'ARCHIVED'],
    ])
    expect(projA.value.obligations?.uncovered_obligation_ids).toEqual([])
    expect(projA.value.obligations?.stale_obligation_ids).toEqual([])
    expect(projA.value.rootVerification?.status).toBe('PASSED')
    expect(projA.value.rootVerification?.items).toHaveLength(16)

    // 重启幂等：在相同 (graph_version, ledger_revision) 上再次调用根验证不新增事件
    const fakeClaim = { workflow: projA.value.workflow, token: 'replay', attempt: 1 }
    const replayA = await reconcileWorkflowRootDelivery(fakeClaim, advisoryV2)
    expect(replayA.ok && replayA.value.kind).toBe('passed')
    const passedEventsCount = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'`,
        [wfA],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(passedEventsCount).toBe(1)

    // 2. 场景 B：双并行节点 p1/p2 单票各自 verify 全绿，但组合后 repo.verification_contract 脚本失败 -> 保留已归档历史并自动生成 delta-repair-r1 修复合流接口
    const seededB = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5112',
      importPlan: false,
    })
    const contractCheckArgv = [
      'node',
      '-e',
      "const fs=require('fs');const a=fs.existsSync('src/mod_a.txt')?fs.readFileSync('src/mod_a.txt','utf8').trim():null;const b=fs.existsSync('src/mod_b.txt')?fs.readFileSync('src/mod_b.txt','utf8').trim():null;if(a!==null&&b!==null&&a!==b){console.error('MISMATCH',a,b);process.exit(1)}",
    ] as const
    const contractObj = {
      version: '1',
      checks: [
        {
          id: 'integration-contract',
          kind: 'local',
          argv: [...contractCheckArgv],
          paths: ['.'],
        },
      ],
    }
    await asOwner((c) =>
      c.query('UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1', [
        seededB.repoId,
        JSON.stringify(contractObj),
      ]),
    )
    const advisoryPathB = join(dirname(seededB.repo), 'route-advisory-511b.json')
    await writeFile(advisoryPathB, JSON.stringify(advisoryV2), 'utf8')
    const wfBRes = await createManagedWorkflow(
      seededB.repoId,
      advisoryPathB,
      [
        'GitHub issue acme/widget#5112：双节点组合一致性',
        '',
        '## 验收标准',
        '- [ ] 模块 A 导出版本签名',
        '- [ ] 模块 B 匹配调用签名',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seededB.worktreeRoot, 'root-b'),
        externalIssue: 'acme/widget#51120',
      },
    )
    if (!wfBRes.ok) throw new Error(wfBRes.error.detail)
    const wfB = wfBRes.value
    const parallelMismatchPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'two parallel mismatched nodes',
      tickets: [
        {
          key: 'p1',
          ticket_id: 'JT-5112-A',
          title: '实现模块 A',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['模块 A 导出版本签名'],
        },
        {
          key: 'p2',
          ticket_id: 'JT-5112-B',
          title: '实现模块 B',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['模块 B 匹配调用签名'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfB, parallelMismatchPlan)).ok).toBe(true)
    const integrationWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        if (input.package.ticket.id === 'JT-5112-A') {
          const commit = await commitFile(input.workspace_path, 'src/mod_a.txt', 'v2-signature\n')
          return success('execute', { commit, worktree_head: commit })
        }
        if (input.package.ticket.id === 'JT-5112-B') {
          const commit = await commitFile(input.workspace_path, 'src/mod_b.txt', 'v1-stale\n')
          return success('execute', { commit, worktree_head: commit })
        }
        // delta-repair-r1 在合并后的基线上修正 mod_b 与 mod_a 一致
        const commit = await commitFile(input.workspace_path, 'src/mod_b.txt', 'v2-signature\n')
        return success('execute', { commit, worktree_head: commit })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        const res = await run('node', contractCheckArgv.slice(1), {
          cwd: input.workspace_path,
          encoding: 'utf8',
        })
        const excerpt = (res.stdout || 'ok').trim()
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: contractCheckArgv.join(' '),
              exit_code: 0,
              passed: true,
              output_digest: sha256Text(excerpt),
              output_excerpt: excerpt,
            },
          ],
          project_check_results: [
            {
              id: 'integration-contract',
              argv: [...contractCheckArgv],
              exit_code: 0,
              output_excerpt: excerpt,
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return success('review', {
          review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
        })
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return success('land', {
        land: {
          branch,
          commit: current,
          action_intent: {
            kind: 'push_and_pr',
            remote: 'origin',
            pr_title: input.package.ticket.title,
            pr_body: 'ok',
          },
        },
      })
    })
    const traceB = await tickUntil(
      wfB,
      obligationVerifyingWorker(integrationWorker, contractCheckArgv.join(' ')),
      (res) => res.status === 'DONE',
      40,
    )
    expect(traceB.at(-1)?.status).toBe('DONE')
    const projB = await getManagedWorkflowProjection(wfB)
    if (!projB.ok) throw new Error(projB.error.detail)
    expect(projB.value.graph?.version).toBe(2)
    expect(
      projB.value.nodes.some((n) => n.node_key === 'delta-repair-r1' && n.status === 'ARCHIVED'),
    ).toBe(true)
    expect(projB.value.rootVerification?.status).toBe('PASSED')

    // 3. 场景 C：测试弱化（新增 .skip 且删减 expect 断言）与未合并 PR 冒充 merged 均被阻断，绝不误报 DONE
    const seededWeak = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5113',
      importPlan: false,
    })
    const advisoryPathC = join(dirname(seededWeak.repo), 'route-advisory-511c.json')
    await writeFile(advisoryPathC, JSON.stringify(advisoryV2), 'utf8')
    await mkdir(join(seededWeak.repo, 'src'), { recursive: true })
    await writeFile(
      join(seededWeak.repo, 'src', 'feature.test.ts'),
      'expect(1 + 1).toBe(2)\nexpect(2 + 2).toBe(4)\n',
    )
    await git(seededWeak.repo, 'add', '-A')
    await git(seededWeak.repo, 'commit', '-m', 'add baseline test')
    const wfWeakRes = await createManagedWorkflow(
      seededWeak.repoId,
      advisoryPathC,
      [
        'GitHub issue acme/widget#5113：拒绝测试弱化',
        '',
        '## 验收标准',
        '- [ ] 保持既有断言完整并通过',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seededWeak.worktreeRoot, 'root-c'),
        externalIssue: 'acme/widget#51130',
      },
    )
    if (!wfWeakRes.ok) throw new Error(wfWeakRes.error.detail)
    const weakeningWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const commit = await commitFile(
          input.workspace_path,
          'src/feature.test.ts',
          "it.skip('weakened test', () => {})\n",
        )
        return success('execute', { commit, worktree_head: commit })
      }
      const res = await happyWorker().run(input)
      if (!res.ok) throw new Error(res.error.detail)
      return res.value.output as unknown as Record<string, unknown>
    })
    const traceWeak = await tickUntil(
      wfWeakRes.value,
      weakeningWorker,
      (res) => res.status === 'PAUSED' || res.status === 'DONE',
      20,
    )
    expect(traceWeak.at(-1)?.status).toBe('PAUSED')
    expect(traceWeak.at(-1)?.error).toMatch(/TEST_WEAKENING_DETECTED|检测到疑似测试弱化行为/)

    // 4. 场景 D：陈旧 worktree SHA 偏移与 merged 契约隔离（open PR 不得冒充已合并）
    const seededStale = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5114',
      importPlan: false,
    })
    const wfStaleRes = await createManagedWorkflow(
      seededStale.repoId,
      advisoryPathA,
      [
        'GitHub issue acme/widget#5114：陈旧 SHA 检测',
        '',
        '## 验收标准',
        '- [ ] 实现稳态校验',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seededStale.worktreeRoot, 'root-d'),
        externalIssue: 'acme/widget#51140',
      },
    )
    if (!wfStaleRes.ok) throw new Error(wfStaleRes.error.detail)
    const wfStale = wfStaleRes.value
    const singlePlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'S',
      summary: 'single node for stale check',
      tickets: [
        {
          key: 'main',
          ticket_id: 'JT-5114-1',
          title: '实现稳态校验',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['实现稳态校验'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfStale, singlePlan)).ok).toBe(true)
    const tickMat = await tickManagedWorkflow(happyWorker(), wfStale, { inlineTicket: false })
    expect(tickMat.ok).toBe(true)
    const preStaleProj = await getManagedWorkflowProjection(wfStale)
    if (!preStaleProj.ok) throw new Error(preStaleProj.error.detail)
    const mainTaskId = preStaleProj.value.nodes[0]?.ticket_task_id
    if (mainTaskId == null) throw new Error('expected ticket task')
    expect((await tickManagedTicket(happyWorker(), mainTaskId)).ok).toBe(true)
    const nodeMain = preStaleProj.value.nodes[0]
    if (nodeMain?.worktree_path == null) throw new Error('missing worktree path')
    const driftedHead = await commitFile(
      nodeMain.worktree_path,
      'src/unverified_extra.ts',
      'export const stale = true\n',
    )
    expect(driftedHead).toMatch(/^[a-f0-9]{40}$/)
    const staleTick = await tickManagedWorkflow(happyWorker(), wfStale)
    expect(staleTick.ok && staleTick.value?.status !== 'DONE').toBe(true)

    // 验证 merged 契约下未合并 open PR 无法绕过 root verification 结案
    const mergedPkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'merged',
    })
    const mergedPath = join(dirname(seededStale.repo), 'route-merged-511.json')
    await writeFile(mergedPath, JSON.stringify(mergedPkg), 'utf8')
    const wfMergedRes = await createManagedWorkflow(
      seededStale.repoId,
      mergedPath,
      [
        'GitHub issue acme/widget#5115：未合并 PR 不得结案',
        '',
        '## 验收标准',
        '- [ ] 完成 PR 合并',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seededStale.worktreeRoot, 'root-e'),
        externalIssue: 'acme/widget#5115',
      },
    )
    if (!wfMergedRes.ok) throw new Error(wfMergedRes.error.detail)
    const tickMergedInit = await tickUntil(
      wfMergedRes.value,
      happyWorker(),
      (r) => r.status === 'WAITING_GATEWAY',
      10,
    )
    expect(tickMergedInit.at(-1)?.status).toBe('WAITING_GATEWAY')
    const mergedProj = await getManagedWorkflowProjection(wfMergedRes.value)
    if (!mergedProj.ok) throw new Error(mergedProj.error.detail)
    const fakeArchiveCheck = await reconcileWorkflowRootDelivery(
      {
        workflow: mergedProj.value.workflow,
        token: 'noop',
        attempt: 1,
      },
      mergedPkg,
    )
    expect(fakeArchiveCheck.ok && fakeArchiveCheck.value.kind).toBe('blocked')
  })

  it('#540 阻止过期租约写入根验收结果、接班者复用旧结论，并拦截晚到旧 worker 覆盖较新事实', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5401',
    })
    const wfId = seeded.workflowId

    let rootVerifyCalls = 0
    let expiredWorkerReturned = false
    let successorVerifyCalls = 0
    let staleBlockedSettled = false

    const baseWorker = happyWorker()
    // 第 1 阶段：worker A 执行并归档节点，在 verifyRootIntegration 返回成功前把租约置为数据库时钟前 1 秒
    const workerA: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () => {
        rootVerifyCalls += 1
        await asOwner((c) =>
          c.query(
            "UPDATE managed_workflow SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [wfId],
          ),
        )
        return ok(undefined)
      },
    }

    let conflictResult: Awaited<ReturnType<typeof tickManagedWorkflow>> | undefined
    for (let i = 0; i < 10; i += 1) {
      const res = await tickManagedWorkflow(workerA, wfId)
      if (!res.ok) {
        conflictResult = res
        break
      }
    }
    expect(conflictResult?.ok).toBe(false)
    if (conflictResult !== undefined && !conflictResult.ok) {
      expect(conflictResult.error.kind).toBe('CONFLICT')
    }
    expect(rootVerifyCalls).toBe(1)

    // 旧 worker 失租时写入的权威 PASSED 事件必须为 0
    const passedAfterExpire = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'`,
        [wfId],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(passedAfterExpire).toBe(0)

    // 接班者 worker B 重新认领，必须重新运行根验收（总计 2 次）且完成只有 1 次有效结算 DONE
    const workerB: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () => {
        rootVerifyCalls += 1
        successorVerifyCalls += 1
        return ok(undefined)
      },
    }
    const tick2 = await tickManagedWorkflow(workerB, wfId)
    expect(tick2.ok).toBe(true)
    if (tick2.ok) {
      expect(tick2.value?.status).toBe('DONE')
    }
    expect(successorVerifyCalls).toBe(1)
    expect(rootVerifyCalls).toBe(2)

    const passedAfterB = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'`,
        [wfId],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(passedAfterB).toBe(1)

    // 场景 2：worker A 在归档后进入 verifyRootIntegration 并失租，接班者 B 失败并推进到 v2 delta-repair-r1 后，A 才晚返回（以及过期 token 写阻塞失败），均不能覆盖新事实或产生多余修复票
    const seeded2 = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5402',
    })
    const wfId2 = seeded2.workflowId
    const pkgV2 = fixtureRoutePackage({
      completionTarget: 'branch_ready',
    })
    // 仅物化节点，下一次认领将完成自主执行、确定性交付和根验收。
    await tickUntil(wfId2, baseWorker, (result) => result.action === 'materialized')

    let resolveDelayedA!: () => void
    let notifyEnteredVerifyA!: () => void
    const waitDelayedA = new Promise<void>((resolveWait) => {
      resolveDelayedA = resolveWait
    })
    const enteredVerifyA = new Promise<void>((resolveEntered) => {
      notifyEnteredVerifyA = resolveEntered
    })
    const workerDelayedA: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () => {
        await asOwner((c) =>
          c.query(
            "UPDATE managed_workflow SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [wfId2],
          ),
        )
        notifyEnteredVerifyA()
        await waitDelayedA
        expiredWorkerReturned = true
        return ok(undefined)
      },
    }
    const delayedPromise = tickManagedWorkflow(workerDelayedA, wfId2)
    await enteredVerifyA

    // B 接管并遇到一次真实集成失败 -> 生成 v2 delta-repair-r1
    const workerFailB: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () =>
        err(makeError('STAGE_GATE_FAILED', '集成契约失败：生成唯一修复节点')),
    }
    const tickFailB = await tickManagedWorkflow(workerFailB, wfId2)
    expect(tickFailB.ok).toBe(true)
    if (tickFailB.ok) {
      expect(tickFailB.value?.status).toBe('READY')
      expect(tickFailB.value?.nodeKey).toBe('delta-repair-r1')
    }

    // 放行晚到的 A：必须被租约与图版本围栏拦截为 CONFLICT，且不新增修复节点或 PASSED 事件
    resolveDelayedA()
    const lateResA = await delayedPromise
    expect(lateResA.ok).toBe(false)
    if (!lateResA.ok) expect(lateResA.error.kind).toBe('CONFLICT')
    expect(expiredWorkerReturned).toBe(true)

    const projAfterLateA = await getManagedWorkflowProjection(wfId2)
    if (!projAfterLateA.ok) throw new Error(projAfterLateA.error.detail)
    expect(projAfterLateA.value.workflow.status).toBe('READY')
    expect(projAfterLateA.value.workflow.current_graph_version).toBe(2)
    expect(
      projAfterLateA.value.nodes.filter((n) => n.node_key.startsWith('delta-repair-r')),
    ).toHaveLength(1)

    // 场景 3：全部节点 ARCHIVED 时直接用过期租约触发 blocked 根检查失败，以及持活租约期间需求账本漂移（需立即释放锁回 READY）
    const seeded3 = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5403',
    })
    const wfId3 = seeded3.workflowId
    await tickUntil(wfId3, baseWorker, (result) => result.action === 'materialized')
    // 场景 3a：在有效租约期间推进需求修订版本（snapshot 漂移），应返回 CONFLICT 并立即释放租约回 READY，且不写 PASSED
    const workerDriftInLease: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () => {
        await asRole('keel_control', async (c) => {
          const curNodes = (
            await c.query(
              'SELECT * FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=1',
              [wfId3],
            )
          ).rows
          await applyTrustedCommentToObligationLedgerInTx(c, {
            workflowId: wfId3,
            completionTarget: 'branch_ready',
            fallbackTitle: 'deliver fixture',
            commentId: 9901,
            sanitizedBody: '- [ ] 租约有效期内新增补充需求条款',
            author: 'owner',
            nodes: curNodes as never,
            now: new Date().toISOString(),
          })
        })
        return ok(undefined)
      },
    }
    const driftRes = await tickManagedWorkflow(workerDriftInLease, wfId3)
    expect(driftRes.ok).toBe(false)
    if (!driftRes.ok) expect(driftRes.error.kind).toBe('CONFLICT')
    const projAfterDrift = await getManagedWorkflowProjection(wfId3)
    if (!projAfterDrift.ok) throw new Error(projAfterDrift.error.detail)
    expect(projAfterDrift.value.workflow.status).toBe('READY')
    expect(projAfterDrift.value.workflow.lease_token).toBeNull()
    const passedAfterDrift = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'`,
        [wfId3],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(passedAfterDrift).toBe(0)

    // 场景 3b：全部节点 ARCHIVED 且 verifyRootIntegration 返回 blocked（PROTOCOL_ERROR）前先令租约过期，必须被拦为 CONFLICT 且零写入 FAILED
    const seeded4 = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5404',
    })
    const wfId4 = seeded4.workflowId
    await tickUntil(wfId4, baseWorker, (result) => result.action === 'materialized')
    const workerBlockedExpired: ManagedWorkflowWorker = {
      ...baseWorker,
      verifyRootIntegration: async () => {
        await asOwner((c) =>
          c.query(
            "UPDATE managed_workflow SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
            [wfId4],
          ),
        )
        staleBlockedSettled = true
        return err(makeError('PROTOCOL_ERROR', '过期 worker 的失败结论不得落库'))
      },
    }
    const expiredBlockedTick = await tickManagedWorkflow(workerBlockedExpired, wfId4)
    expect(staleBlockedSettled).toBe(true)
    expect(expiredBlockedTick.ok).toBe(false)
    if (!expiredBlockedTick.ok) expect(expiredBlockedTick.error.kind).toBe('CONFLICT')
    const failedEvents4 = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationFailed'`,
        [wfId4],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(failedEvents4).toBe(0)

    // 场景 3c：真实 blocked 路径（归档证据被置为 INVALIDATED 且使用过期 token 调用 reconcileWorkflowRootDelivery）同样被租约检查拦为 CONFLICT 且零写入 FAILED
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_workflow_evidence SET status='INVALIDATED' WHERE workflow_id=$1 AND stage='archive'`,
        [wfId3],
      ),
    )
    const staleArchiveBlockedCall = await reconcileWorkflowRootDelivery(
      { workflow: projAfterDrift.value.workflow, token: randomUUID(), attempt: 1 },
      pkgV2,
    )
    expect(staleArchiveBlockedCall.ok).toBe(false)
    if (!staleArchiveBlockedCall.ok) expect(staleArchiveBlockedCall.error.kind).toBe('CONFLICT')
    const failedEvents3 = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationFailed'`,
        [wfId3],
      )
      return Number(r.rows[0]?.count ?? 0)
    })
    expect(failedEvents3).toBe(0)

    // 直接对非全归档工作流调用 reconcileWorkflowRootDelivery，只读返回 blocked 不触及状态
    const staleFailedCall = await reconcileWorkflowRootDelivery(
      { workflow: projAfterLateA.value.workflow, token: randomUUID(), attempt: 1 },
      pkgV2,
    )
    expect(staleFailedCall.ok && staleFailedCall.value.kind).toBe('blocked')
  })

  it('#542 在隔离精确提交上运行根组合检查：工作树与 TMPDIR 零污染、覆盖串行单叶/单父多子叶/已合并差异/候选缺失/单叶复用', {
    timeout: 60_000,
  }, async () => {
    const baseWorker = happyWorker()

    // 1. 串行双节点 (n1 -> n2，单叶) + 合同检查向 cwd 写 check-output.txt、向 $TMPDIR 写同名临时文件、且核对 HEAD
    const seededSerial = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#5421',
      importPlan: false,
    })
    const contractSerial = {
      version: '1',
      checks: [
        {
          id: 'write-and-check-tmpdir-1',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const fs=require('fs'),cp=require('child_process');fs.writeFileSync('check-output.txt','pollute');fs.writeFileSync(require('path').join(process.env.TMPDIR,'same-name.txt'),'one');console.log('HEAD='+cp.execSync('git rev-parse HEAD').toString().trim());",
          ],
          paths: ['.'],
        },
        {
          id: 'verify-isolated-tmpdir-2',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const fs=require('fs'),p=require('path').join(process.env.TMPDIR,'same-name.txt');if(fs.existsSync(p)){console.error('TMPDIR COLLISION');process.exit(1);}fs.writeFileSync(p,'two');",
          ],
          paths: ['.'],
        },
      ],
    }
    await asOwner((c) =>
      c.query('UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1', [
        seededSerial.repoId,
        JSON.stringify(contractSerial),
      ]),
    )
    const advPkgPath = join(dirname(seededSerial.repo), 'pkg-542-advisory.json')
    await writeFile(
      advPkgPath,
      JSON.stringify(
        fixtureRoutePackage({
          planningContract: 'advisory',
          completionTarget: 'branch_ready',
        }),
      ),
      'utf8',
    )
    const wfSerialRes = await createManagedWorkflow(
      seededSerial.repoId,
      advPkgPath,
      [
        'GitHub issue acme/widget#5421：串行单叶隔离根验证',
        '',
        '## 验收标准',
        '- [ ] 完成串行交付',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seededSerial.worktreeRoot, 'serial'),
        externalIssue: 'acme/widget#54210',
      },
    )
    if (!wfSerialRes.ok) throw new Error(wfSerialRes.error.detail)
    const wfSerialId = wfSerialRes.value
    const serialPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'serial n1 -> n2',
      tickets: [
        {
          key: 'n1',
          ticket_id: 'JT-542-1',
          title: '前置步骤',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['完成前置提交'],
        },
        {
          key: 'n2',
          ticket_id: 'JT-542-2',
          title: '终端单叶',
          size: 'S',
          depends_on: ['n1'],
          scope_paths: ['src'],
          acceptance: ['完成串行交付'],
        },
      ],
    }
    const committedSerial = await commitManagedWorkflowPlan(wfSerialId, serialPlan)
    if (!committedSerial.ok) throw new Error(committedSerial.error.detail)

    // 先把两个串行节点走完，使用带逐项核验声明的 worker（在 verify/review 前不执行根检查）
    const serialWorker = obligationVerifyingWorker(baseWorker)
    const settledSerial = await tickUntil(
      wfSerialId,
      serialWorker,
      (r) => r.status === 'DONE' || r.status === 'PAUSED' || r.status === 'FAILED',
      25,
    )
    const lastSerialTick = settledSerial.at(-1)
    expect(lastSerialTick?.status).toBe('DONE')

    const projSerial = await getManagedWorkflowProjection(wfSerialId)
    if (!projSerial.ok) throw new Error(projSerial.error.detail)
    const leafN2 = projSerial.value.nodes.find((n) => n.node_key === 'n2')
    expect(leafN2?.status).toBe('ARCHIVED')
    expect(leafN2?.output_commit).toMatch(/^[a-f0-9]{40}$/)
    expect(leafN2?.worktree_path).not.toBeNull()

    // 确认交付工作树 n2 没有 ?? check-output.txt 等未跟踪文件
    const cleanAfterPass = await git(leafN2!.worktree_path!, 'status', '--porcelain')
    expect(cleanAfterPass.trim()).toBe('')

    const passedEv542 = projSerial.value.evidence.find((e) => e.stage === 'archive')
    expect(passedEv542).toBeDefined()
    const rootPassedRows = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
            [wfSerialId],
          )
        ).rows,
    )
    const rootPayload = rootPassedRows[0]?.payload
    const realTreeSha = await git(
      leafN2!.worktree_path!,
      'rev-parse',
      `${leafN2!.output_commit}^{tree}`,
    )
    expect(rootPayload).toMatchObject({
      status: 'PASSED',
      integrated_commit: leafN2!.output_commit,
      tree_sha: realTreeSha,
      reused_single_node: false,
    })
    expect(typeof rootPayload?.contract_digest).toBe('string')
    const passedChecks = rootPayload?.checks as Array<{
      id: string
      exit_code: number
      output_excerpt: string
    }>
    expect(passedChecks).toHaveLength(2)
    expect(passedChecks[0]?.output_excerpt).toContain(`HEAD=${leafN2!.output_commit}`)

    // 2. 在选定候选和启动检查之间移动工作分支，并测试失败/超时后 worktree 仍干净且验证仍在原精确候选提交运行
    const parkAtArchivedReady = async (
      repoId: string,
      worktreeRoot: string,
      externalIssue: string,
      verificationContract?: Record<string, unknown>,
    ) => {
      const parked = await seedWorkflow(fixtureRoutePlan('S', 1), {
        completionTarget: 'branch_ready',
        externalIssue,
      })
      if (verificationContract !== undefined) {
        await asOwner((c) =>
          c.query('UPDATE managed_workflow SET verification_contract=$2::jsonb WHERE id=$1', [
            parked.workflowId,
            JSON.stringify(verificationContract),
          ]),
        )
      }
      void repoId
      void worktreeRoot
      // 走完 execute -> verify -> review -> land/archive，并在首次进入 verifyRootIntegration 时令租约过期以停在非终态 READY/ARCHIVED
      const parkWorker: ManagedWorkflowWorker = {
        ...obligationVerifyingWorker(baseWorker),
        verifyRootIntegration: async () => {
          await asOwner((c) =>
            c.query(
              "UPDATE managed_workflow SET lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
              [parked.workflowId],
            ),
          )
          return ok(undefined)
        },
      }
      for (let i = 0; i < 6; i += 1) {
        const res = await tickManagedWorkflow(parkWorker, parked.workflowId)
        if (!res.ok) break
      }
      await asOwner((c) =>
        c.query(
          `UPDATE managed_workflow SET status='READY', lease_token=NULL, lease_until=NULL WHERE id=$1`,
          [parked.workflowId],
        ),
      )
      const proj = await getManagedWorkflowProjection(parked.workflowId)
      if (!proj.ok) throw new Error(proj.error.detail)
      return { parked, proj: proj.value }
    }

    const { parked: movedPark, proj: projMoved } = await parkAtArchivedReady(
      seededSerial.repoId,
      seededSerial.worktreeRoot,
      'acme/widget#5422',
    )
    const movedNode = projMoved.nodes[0]!
    const movedBaseline = await git(movedNode.worktree_path!, 'rev-parse', 'HEAD')
    expect(movedBaseline).toBe(movedNode.output_commit)

    let observedHookHead: string | null = null
    let hookWorktreePath: string | null = null
    const advPkgParsed = JSON.parse(
      await (await import('node:fs/promises')).readFile(advPkgPath, 'utf8'),
    )
    const movedTick = await tickManagedWorkflow(
      {
        ...baseWorker,
        verifyRootIntegration: async ({ workspacePath, integratedCommit }) => {
          hookWorktreePath = workspacePath
          // 在已进入根集成校验时移动原交付工作树分支与新增提交，并污染当前临时验证目录
          await writeFile(join(movedNode.worktree_path!, 'src', 'moved-branch.txt'), 'moved\n')
          await git(movedNode.worktree_path!, 'add', 'src/moved-branch.txt')
          await git(
            movedNode.worktree_path!,
            'commit',
            '-m',
            'move worktree branch during root check',
          )
          observedHookHead = await git(workspacePath, 'rev-parse', 'HEAD')
          await writeFile(join(workspacePath, 'check-output.txt'), 'from-hook\n')
          expect(integratedCommit).toBe(movedBaseline)
          return ok(undefined)
        },
      },
      movedPark.workflowId,
    )
    expect(movedTick.ok).toBe(true)
    if (movedTick.ok) expect(movedTick.value?.status).toBe('DONE')
    expect(observedHookHead).toBe(movedBaseline)
    expect(hookWorktreePath).not.toBe(movedNode.worktree_path)
    // 原工作树不应出现未跟踪 check-output.txt
    expect((await git(movedNode.worktree_path!, 'status', '--porcelain')).trim()).toBe('')

    // 超时场景（verificationTimeoutMs=250ms）：超时退出后交付 worktree 仍无污染
    const { parked: timeoutPark, proj: projTimeout0 } = await parkAtArchivedReady(
      seededSerial.repoId,
      seededSerial.worktreeRoot,
      'acme/widget#5422b',
    )
    const timeoutNode = projTimeout0.nodes[0]!
    const timeoutToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET status='RUNNING',
             lease_token=$2,
             lease_until=clock_timestamp()+interval '60 second',
             verification_contract=$3::jsonb
         WHERE id=$1`,
        [
          timeoutPark.workflowId,
          timeoutToken,
          JSON.stringify({
            version: '1',
            checks: [
              {
                id: 'slow-timeout',
                kind: 'local',
                argv: ['node', '-e', 'setTimeout(()=>{}, 10000)'],
                paths: ['.'],
              },
            ],
          }),
        ],
      ),
    )
    const projTimeout = await getManagedWorkflowProjection(timeoutPark.workflowId)
    if (!projTimeout.ok) throw new Error(projTimeout.error.detail)
    const timeoutRes = await reconcileWorkflowRootDelivery(
      {
        workflow: { ...projTimeout.value.workflow, status: 'RUNNING' },
        token: timeoutToken,
        attempt: 1,
      },
      fixtureRoutePackage({ completionTarget: projTimeout.value.workflow.completion_target }),
      {
        deferPassedSettlement: true,
        verificationTimeoutMs: 250,
      },
    )
    expect(timeoutRes.ok).toBe(true)
    if (timeoutRes.ok) {
      expect(timeoutRes.value.kind).toBe('delta_spawned')
      if (timeoutRes.value.kind === 'delta_spawned') {
        expect(timeoutRes.value.failureCode).toBe('INTEGRATION_VERIFICATION_FAILED')
      }
    }
    expect((await git(timeoutNode.worktree_path!, 'status', '--porcelain')).trim()).toBe('')

    // 3. 单父节点被双叶子工作流替代（nodes.length === 1 但 childLeafNodes.length === 2）：绝不跳过合流验证
    const parentSeed = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5423',
      importPlan: false,
    })
    const parentPkgPath = join(dirname(parentSeed.repo), 'pkg-542-parent.json')
    await writeFile(parentPkgPath, JSON.stringify(advPkgParsed), 'utf8')
    const parentWfRes = await createManagedWorkflow(
      parentSeed.repoId,
      parentPkgPath,
      [
        'GitHub issue acme/widget#5423：单父多子叶根合流',
        '',
        '## 验收标准',
        '- [ ] 完成子叶 1',
        '- [ ] 完成子叶 2',
      ].join('\n'),
      { scopePaths: ['src'], worktreeRoot: join(parentSeed.worktreeRoot, 'parent') },
    )
    if (!parentWfRes.ok) throw new Error(parentWfRes.error.detail)
    const parentWfId = parentWfRes.value
    const childWfRes = await createManagedWorkflow(
      parentSeed.repoId,
      parentPkgPath,
      [
        'GitHub issue acme/widget#54230：双叶并行子工作流',
        '',
        '## 验收标准',
        '- [ ] 完成子叶 1',
        '- [ ] 完成子叶 2',
      ].join('\n'),
      { scopePaths: ['src'], worktreeRoot: join(parentSeed.worktreeRoot, 'child') },
    )
    if (!childWfRes.ok) throw new Error(childWfRes.error.detail)
    const childWfId = childWfRes.value
    const twoLeafPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'two parallel leaves in child',
      tickets: [
        {
          key: 'c1',
          ticket_id: 'JT-542-C1',
          title: '子叶 1',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['完成子叶 1'],
        },
        {
          key: 'c2',
          ticket_id: 'JT-542-C2',
          title: '子叶 2',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['完成子叶 2'],
        },
      ],
    }
    const commitChild = await commitManagedWorkflowPlan(childWfId, twoLeafPlan)
    if (!commitChild.ok) throw new Error(commitChild.error.detail)
    const childDone = await tickUntil(
      childWfId,
      obligationVerifyingWorker(baseWorker),
      (r) => r.status === 'DONE' || r.status === 'PAUSED' || r.status === 'FAILED',
      30,
    )
    expect(childDone.at(-1)?.status).toBe('DONE')

    const parentSinglePlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'S',
      summary: 'single parent node',
      tickets: [
        {
          key: 'root-step',
          ticket_id: 'JT-542-P1',
          title: '父单节点',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['完成子叶 1', '完成子叶 2'],
        },
      ],
    }
    const commitParent = await commitManagedWorkflowPlan(parentWfId, parentSinglePlan)
    if (!commitParent.ok) throw new Error(commitParent.error.detail)
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_workflow_node
         SET status='ARCHIVED', last_error=$2
         WHERE workflow_id=$1 AND node_key='root-step'`,
        [parentWfId, `REPLAN_SUPERSEDED_DELIVERED:${childWfId}`],
      ),
    )
    const projParent = await getManagedWorkflowProjection(parentWfId)
    if (!projParent.ok) throw new Error(projParent.error.detail)
    const parentToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=clock_timestamp()+interval '60 second' WHERE id=$1`,
        [parentWfId, parentToken],
      ),
    )
    const parentReconcile = await reconcileWorkflowRootDelivery(
      {
        workflow: { ...projParent.value.workflow, status: 'RUNNING' },
        token: parentToken,
        attempt: 1,
      },
      advPkgParsed,
    )
    expect(parentReconcile.ok).toBe(true)
    if (parentReconcile.ok) {
      expect(parentReconcile.value).toMatchObject({ kind: 'passed' })
      if (parentReconcile.value.kind === 'passed') {
        expect(parentReconcile.value.report.reused_single_node).toBe(false)
        expect(parentReconcile.value.report.tree_sha).toMatch(/^[a-f0-9]{40}$/)
      }
    }

    // 4. 候选提交缺失（交付 worktree 丢失且源镜像未保存该提交）必须返回 CANDIDATE_COMMIT_UNAVAILABLE 且不得 PASSED
    const { parked: missingPark, proj: projMissing } = await parkAtArchivedReady(
      seededSerial.repoId,
      seededSerial.worktreeRoot,
      'acme/widget#5424',
    )
    const missingNode = projMissing.nodes[0]!
    await rm(missingNode.worktree_path!, { recursive: true, force: true })
    const projMissing2 = await getManagedWorkflowProjection(missingPark.workflowId)
    if (!projMissing2.ok) throw new Error(projMissing2.error.detail)
    const missingToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=clock_timestamp()+interval '60 second' WHERE id=$1`,
        [missingPark.workflowId, missingToken],
      ),
    )
    const missingRes = await reconcileWorkflowRootDelivery(
      {
        workflow: { ...projMissing2.value.workflow, status: 'RUNNING' },
        token: missingToken,
        attempt: 1,
      },
      fixtureRoutePackage({ completionTarget: 'branch_ready' }),
    )
    expect(missingRes.ok).toBe(true)
    if (missingRes.ok) {
      expect(missingRes.value.kind).toBe('delta_spawned')
      if (missingRes.value.kind === 'delta_spawned') {
        expect(missingRes.value.failureCode).toBe('CANDIDATE_COMMIT_UNAVAILABLE')
      }
    }

    // 5. 合法单叶同提交证据复用（reused_single_node: true）与真实 tree_sha
    const reuseSeed = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5425',
    })
    const reuseTicks = await tickUntil(
      reuseSeed.workflowId,
      baseWorker,
      (r) => r.status === 'DONE' || r.status === 'PAUSED' || r.status === 'FAILED',
      15,
    )
    expect(reuseTicks.at(-1)?.status).toBe('DONE')
    const reuseEvents = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
            [reuseSeed.workflowId],
          )
        ).rows,
    )
    expect(reuseEvents[0]?.payload).toMatchObject({
      status: 'PASSED',
      reused_single_node: true,
    })
    expect(reuseEvents[0]?.payload.tree_sha).toMatch(/^[a-f0-9]{40}$/)

    // 6. 已合并 SHA 与本地 stage HEAD 不同时：禁止单叶复用，必须在精确 mergeSha 隔离工作区运行检查
    const squashSeed = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'merged',
      externalIssue: 'acme/widget#5426',
    })
    expect(await recordDelegationPolicy(fixtureDeliveryPolicy(squashSeed.repoId))).toMatchObject({
      ok: true,
    })
    const squashContract = {
      version: '1',
      checks: [
        {
          id: 'verify-squash-head',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const cp=require('child_process');console.log('SQUASH_HEAD='+cp.execSync('git rev-parse HEAD').toString().trim());",
          ],
          paths: ['.'],
        },
      ],
    }
    await asOwner((c) =>
      c.query('UPDATE managed_workflow SET verification_contract=$2::jsonb WHERE id=$1', [
        squashSeed.workflowId,
        JSON.stringify(squashContract),
      ]),
    )
    const squashWorker = workerWith(async (input) => {
      const result = await baseWorker.run(input)
      if (!result.ok) throw new Error(result.error.detail)
      const output = { ...result.value.output } as Record<string, unknown>
      delete output.requested_action
      return output
    })
    await tickUntil(
      squashSeed.workflowId,
      squashWorker,
      (r) => r.status === 'WAITING_GATEWAY' || r.status === 'PAUSED' || r.status === 'FAILED',
      15,
    )
    const projBeforeLand = await getManagedWorkflowProjection(squashSeed.workflowId)
    if (!projBeforeLand.ok) throw new Error(projBeforeLand.error.detail)
    const squashNode = projBeforeLand.value.nodes[0]!
    const localStageHead = await git(squashNode.worktree_path!, 'rev-parse', 'HEAD')
    const squashHeadBranch = await git(squashNode.worktree_path!, 'branch', '--show-current')
    const squashPrUrl = `https://github.com/acme/widget/pull/5426`
    expect(
      await runActionGatewayOnce({
        push: new GitCliPushGateway(),
        pullRequests: {
          async createPullRequest() {
            return ok({ number: 5426, url: squashPrUrl, created: true })
          },
        },
      }),
    ).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    // 在远端 bare/local repo 上生成一个与 localStageHead 不同的真实 squash 提交 remoteMergeSha
    await writeFile(join(squashSeed.repo, 'src', 'squashed.txt'), 'squashed merge commit\n')
    await git(squashSeed.repo, 'add', 'src/squashed.txt')
    await git(squashSeed.repo, 'commit', '-m', 'remote squash commit distinct from stage HEAD')
    const remoteMergeSha = await git(squashSeed.repo, 'rev-parse', 'HEAD')
    expect(remoteMergeSha).not.toBe(localStageHead)

    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/widget',
            prUrl: squashPrUrl,
            prState: 'open',
            headBranch: squashHeadBranch,
            baseBranch: 'main',
            headSha: localStageHead,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'success',
                externalId: '5426',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })
    await asRole('keel_control', async (c) => {
      const targetRow = (
        await c.query<{ diff_digest: string }>(
          `SELECT diff_digest FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
          [squashNode.ticket_task_id],
        )
      ).rows[0]
      const existingOutbox = (
        await c.query<{ id: string }>(
          `SELECT o.id FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id=$1 AND i.action='merge_pr'
           ORDER BY i.created_at DESC LIMIT 1`,
          [squashNode.ticket_task_id],
        )
      ).rows[0]
      const outboxId =
        existingOutbox?.id ??
        (
          await enqueueActionIntent(c, {
            task_id: squashNode.ticket_task_id!,
            project_id: squashSeed.repoId,
            repo_id: squashSeed.repoId,
            action: 'merge_pr',
            remote_url: `file://${squashSeed.repo}`,
            base_branch: 'main',
            head_branch: squashHeadBranch,
            head_sha: localStageHead,
            diff_digest: targetRow!.diff_digest,
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [`file://${squashSeed.repo}`, 'base:main'],
            pr_title: 'merge squash',
            pr_body: 'merge squash',
            pr_number: 5426,
            merge_method: 'squash',
            delete_branch: false,
            created_at: new Date().toISOString(),
          })
        ).outboxId
      await c.query(`UPDATE managed_action_outbox SET status='LEASED' WHERE id=$1`, [outboxId])
      await c.query(`UPDATE managed_action_outbox SET status='EXECUTING' WHERE id=$1`, [outboxId])
      await c.query(
        `UPDATE managed_action_outbox SET status='SUCCEEDED', result=$2::jsonb WHERE id=$1`,
        [outboxId, JSON.stringify({ merge: { merge_sha: remoteMergeSha } })],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='MERGED',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             updated_at=now()
         WHERE id=$1`,
        [
          squashNode.ticket_task_id,
          JSON.stringify({
            merge_gate: {
              pr_number: 5426,
              pr_url: squashPrUrl,
              head_sha: localStageHead,
              merge_sha: remoteMergeSha,
              merge_method: 'squash',
              branch_deleted: false,
              merged_at: new Date().toISOString(),
            },
          }),
        ],
      )
    })
    const squashReconcile = await tickManagedWorkflow(
      {
        ...squashWorker,
        pullRequests: {
          async getPullRequest() {
            return ok({
              number: 5426,
              url: squashPrUrl,
              state: 'closed',
              merged: true,
              mergedAt: new Date().toISOString(),
              mergeSha: remoteMergeSha,
              closedAt: new Date().toISOString(),
              headBranch: squashHeadBranch,
              baseBranch: 'main',
              headSha: localStageHead,
            })
          },
        },
      },
      squashSeed.workflowId,
    )
    expect(squashReconcile.ok).toBe(true)
    if (squashReconcile.ok) {
      expect(squashReconcile.value).toMatchObject({ status: 'DONE' })
    }
    const squashEvents = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
            [squashSeed.workflowId],
          )
        ).rows,
    )
    expect(squashEvents[0]?.payload).toMatchObject({
      status: 'PASSED',
      reused_single_node: false,
      integrated_commit: remoteMergeSha,
    })
    const squashChecks = squashEvents[0]?.payload.checks as Array<{ output_excerpt: string }>
    expect(squashChecks[0]?.output_excerpt).toContain(`SQUASH_HEAD=${remoteMergeSha}`)

    // 7. 无效 verification_contract 必须阻断为 INVALID_VERIFICATION_CONTRACT，不得 PASSED
    const { parked: badContractPark, proj: projBadContract0 } = await parkAtArchivedReady(
      seededSerial.repoId,
      seededSerial.worktreeRoot,
      'acme/widget#5427',
    )
    const badContractToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET status='RUNNING',
             lease_token=$2,
             lease_until=clock_timestamp()+interval '60 second',
             verification_contract='{"version":"99","checks":[]}'::jsonb
         WHERE id=$1`,
        [badContractPark.workflowId, badContractToken],
      ),
    )
    const projBadContract = await getManagedWorkflowProjection(badContractPark.workflowId)
    if (!projBadContract.ok) throw new Error(projBadContract.error.detail)
    void projBadContract0
    const badContractRes = await reconcileWorkflowRootDelivery(
      {
        workflow: { ...projBadContract.value.workflow, status: 'RUNNING' },
        token: badContractToken,
        attempt: 1,
      },
      fixtureRoutePackage({ completionTarget: 'branch_ready' }),
    )
    expect(badContractRes.ok).toBe(true)
    if (badContractRes.ok) {
      expect(badContractRes.value).toMatchObject({
        kind: 'blocked',
        code: 'INVALID_VERIFICATION_CONTRACT',
      })
    }
  })

  it('#541 逐项核验原始需求：拦截仅凭节点归档判定全部满足、支持 1-to-many 与受信补充定向重验及 work inspect 追溯', async () => {
    const baseWorker = stageWorker()
    const seed = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5410',
      importPlan: false,
    })
    await asOwner((c) =>
      c.query(
        `UPDATE repo SET provider='github', trusted_spec_authors='["maintainer"]'::jsonb WHERE id=$1`,
        [seed.repoId],
      ),
    )
    const advPkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    })
    const advPath = join(dirname(seed.repo), 'pkg-541.json')
    await writeFile(advPath, JSON.stringify(advPkg), 'utf8')

    // 1. 复现原单现象：要求创建 src/red.txt 与 src/blue.txt，raw happyWorker 只提交 JT-TEST-1.txt 且无 obligation_verifications
    // 禁止 DONE / SATISFIED / PASSED，且会在缺口处转增量返工（若未产出则最终 PAUSED，绝不假绿）
    const wfReproRes = await createManagedWorkflow(
      seed.repoId,
      advPath,
      [
        'GitHub issue acme/widget#5411：红蓝交付校验',
        '',
        '## 验收标准',
        '- [ ] 创建 src/red.txt',
        '- [ ] 创建 src/blue.txt',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seed.worktreeRoot, 'repro'),
        externalIssue: 'acme/widget#5411',
      },
    )
    if (!wfReproRes.ok) throw new Error(wfReproRes.error.detail)
    const reproPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'S',
      summary: 'single node listing red and blue',
      tickets: [
        {
          key: 'main',
          ticket_id: 'JT-TEST-1',
          title: '红蓝文件交付',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['创建 src/red.txt', '创建 src/blue.txt'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfReproRes.value, reproPlan)).ok).toBe(true)
    const rawTicks = await tickUntil(
      wfReproRes.value,
      baseWorker,
      (r) => r.status === 'DONE' || r.status === 'PAUSED' || r.status === 'FAILED',
      45,
    )
    expect(rawTicks.at(-1)?.status).not.toBe('DONE')
    const reproLedger = await queryWorkflowObligationLedger(wfReproRes.value)
    if (!reproLedger.ok) throw new Error(reproLedger.error.detail)
    expect(reproLedger.value.obligations.some((o) => o.coverage_status === 'SATISFIED')).toBe(false)

    // 2. 部分实现（只交付 src/red.txt 并只验证第 1 项）-> 仅第 1 项 SATISFIED，第 2 项触发 delta-repair-r1 补做，且补做后第 1 项复用原证据提交
    const wfPartialRes = await createManagedWorkflow(
      seed.repoId,
      advPath,
      [
        'GitHub issue acme/widget#5412：部分交付收敛',
        '',
        '## 验收标准',
        '- [ ] 创建 src/red.txt',
        '- [ ] 创建 src/blue.txt',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seed.worktreeRoot, 'partial'),
        externalIssue: 'acme/widget#5412',
      },
    )
    if (!wfPartialRes.ok) throw new Error(wfPartialRes.error.detail)
    expect((await commitManagedWorkflowPlan(wfPartialRes.value, reproPlan)).ok).toBe(true)
    const partialWorker = workerWith(async (input) => {
      const snap = extractStageObligationSnapshot(input.context)
      if (input.stage === 'execute') {
        const isDelta = input.package.ticket.id.includes('DELTA')
        const commit = isDelta
          ? await commitFile(input.workspace_path, 'src/blue.txt', 'blue\n')
          : await commitFile(input.workspace_path, 'src/red.txt', 'red\n')
        return success('execute', { commit, worktree_head: commit })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        const redObl = snap.obligations.find((o) => o.text.includes('src/red.txt'))
        const blueObl = snap.obligations.find((o) => o.text.includes('src/blue.txt'))
        const isDelta = input.package.ticket.id.includes('DELTA')
        const checks = [
          {
            command: 'node -e "process.exit(0)"',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('ok'),
            output_excerpt: 'ok',
          },
        ]
        if (!isDelta && redObl !== undefined) {
          return success('verify', {
            worktree_head: current,
            checks,
            obligation_verifications: [
              {
                obligation_id: redObl.obligation_id,
                status: 'satisfied',
                basis: 'created src/red.txt and verified on commit',
                check_commands: ['node -e "process.exit(0)"'],
              },
            ],
          })
        }
        return success('verify', {
          worktree_head: current,
          checks,
          obligation_verifications: [
            ...(blueObl === undefined
              ? []
              : [
                  {
                    obligation_id: blueObl.obligation_id,
                    status: 'satisfied' as const,
                    basis: 'created src/blue.txt in delta repair',
                    check_commands: ['node -e "process.exit(0)"'],
                  },
                ]),
          ],
        })
      }
      const res = await baseWorker.run(input)
      if (!res.ok) throw new Error(res.error.detail)
      return res.value.output as unknown as Record<string, unknown>
    })
    const partialTicks = await tickUntil(
      wfPartialRes.value,
      partialWorker,
      (r) => r.status === 'DONE' || r.status === 'PAUSED' || r.status === 'FAILED',
      30,
    )
    expect(partialTicks.at(-1)?.status).toBe('DONE')
    const partialProj = await getManagedWorkflowProjection(wfPartialRes.value)
    if (!partialProj.ok) throw new Error(partialProj.error.detail)
    const mainNode = partialProj.value.nodes.find((n) => n.node_key === 'main')!
    const deltaNode = partialProj.value.nodes.find((n) => n.node_key === 'delta-repair-r1')!
    expect(mainNode.status).toBe('ARCHIVED')
    expect(deltaNode.status).toBe('ARCHIVED')

    // inspectWork 对每条义务均可回查到准确 commit_sha、node_key、evidence_digest 与 basis
    const inspected = await inspectWork(`workflow:${wfPartialRes.value}`)
    expect(inspected.ok).toBe(true)
    if (
      inspected.ok &&
      'kind' in inspected.value &&
      inspected.value.kind === 'workflow' &&
      'obligations' in inspected.value.managed.evidence
    ) {
      const items = inspected.value.managed.evidence.obligations?.items ?? []
      expect(items).toHaveLength(2)
      const itemRed = items.find((i) => i.node_key === 'main')
      const itemBlue = items.find((i) => i.node_key === 'delta-repair-r1')
      expect(itemRed?.commit_sha).toBe(mainNode.output_commit)
      expect(itemRed?.basis).toContain('src/red.txt')
      expect(itemBlue?.commit_sha).toBe(deltaNode.output_commit)
      expect(itemBlue?.basis).toContain('src/blue.txt')
    }

    // 3. 校验器直测：1-to-many 通过、重复 ID / 伪造 ID / 缺失交付文件 declaratively 拒绝、旧修订迟到回执被拦
    const ledgerPartial = await queryWorkflowObligationLedger(wfPartialRes.value)
    if (!ledgerPartial.ok) throw new Error(ledgerPartial.error.detail)
    const twoObls = ledgerPartial.value.obligations.slice(0, 2).map((o) => ({
      obligation_id: o.obligation_id,
      text: o.text,
      min_valid_ledger_revision: o.min_valid_ledger_revision,
    }))
    const oneToManyRes = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'single command verifies both',
        checks: [
          {
            command: 'pnpm test:red-blue',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('pass'),
            output_excerpt: 'pass',
          },
        ],
        obligation_verifications: twoObls.map((o) => ({
          obligation_id: o.obligation_id,
          status: 'satisfied',
          basis: 'verified by pnpm test:red-blue',
          check_commands: ['pnpm test:red-blue'],
        })),
      },
      afterHead: deltaNode.output_commit!,
      worktreePath: deltaNode.worktree_path!,
      projectResults: null,
      snapshot: { ledgerRevision: ledgerPartial.value.ledger_revision, obligations: twoObls },
    })
    expect(oneToManyRes.ok && oneToManyRes.value.satisfied).toHaveLength(2)

    const dupRes = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'dup',
        checks: [
          {
            command: 'pnpm test',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('pass'),
            output_excerpt: 'pass',
          },
        ],
        obligation_verifications: [
          { obligation_id: twoObls[0]!.obligation_id, status: 'satisfied', basis: 'ok' },
          { obligation_id: twoObls[0]!.obligation_id, status: 'satisfied', basis: 'dup' },
        ],
      },
      afterHead: deltaNode.output_commit!,
      worktreePath: deltaNode.worktree_path!,
      projectResults: null,
      snapshot: { ledgerRevision: 1, obligations: twoObls },
    })
    expect(dupRes.ok).toBe(false)

    const fakeIdRes = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'fake id',
        checks: [
          {
            command: 'pnpm test',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('pass'),
            output_excerpt: 'pass',
          },
        ],
        obligation_verifications: [
          { obligation_id: 'OBL-FABRICATED-999', status: 'satisfied', basis: 'fake' },
        ],
      },
      afterHead: deltaNode.output_commit!,
      worktreePath: deltaNode.worktree_path!,
      projectResults: null,
      snapshot: { ledgerRevision: 1, obligations: twoObls },
    })
    expect(fakeIdRes.ok).toBe(false)

    // 声明 satisfied 但实际提交未包含该文件 -> 拒绝假绿
    const missingFileClaimRes = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'fake file',
        checks: [
          {
            command: 'git status --porcelain',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('clean'),
            output_excerpt: 'clean',
          },
        ],
        obligation_verifications: [
          {
            obligation_id: twoObls[1]!.obligation_id,
            status: 'satisfied',
            basis: 'falsely claimed',
          },
        ],
      },
      afterHead: mainNode.output_commit!,
      worktreePath: mainNode.worktree_path!,
      projectResults: null,
      snapshot: { ledgerRevision: 1, obligations: twoObls },
    })
    expect(missingFileClaimRes.ok).toBe(false)

    // 4. 在 verify 完成后通过受信补充变更第 2 项（未受信评论无效），注入旧修订晚到回执被拦，且不受影响第 1 项保留有效
    await asOwner((c) =>
      c.query(`UPDATE repo SET provider = 'github' WHERE id = $1`, [seed.repoId]),
    )
    const suppPkgPath = join(dirname(seed.repo), 'pkg-541-supp.json')
    await writeFile(
      suppPkgPath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
      'utf8',
    )
    const wfSuppRes = await createManagedWorkflow(
      seed.repoId,
      suppPkgPath,
      [
        'GitHub issue acme/widget#5414：受信补充定向重验',
        '',
        '## 验收标准',
        '- [ ] 创建 src/item1.txt',
        '- [ ] 创建 src/item2.txt',
      ].join('\n'),
      {
        scopePaths: ['src'],
        worktreeRoot: join(seed.worktreeRoot, 'supp'),
        externalIssue: 'acme/widget#5414',
      },
    )
    if (!wfSuppRes.ok) throw new Error(wfSuppRes.error.detail)
    const wfSuppId = wfSuppRes.value
    const suppPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: 'two independent nodes for selective supplement test',
      tickets: [
        {
          key: 'part-1',
          ticket_id: 'JT-5414-1',
          title: '实现 item1',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['创建 src/item1.txt'],
        },
        {
          key: 'part-2',
          ticket_id: 'JT-5414-2',
          title: '实现 item2',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['创建 src/item2.txt'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfSuppId, suppPlan)).ok).toBe(true)
    let part1ExecuteCount = 0
    const suppWorkerV1 = workerWith(async (input) => {
      const snap = extractStageObligationSnapshot(input.context)
      if (input.stage === 'execute') {
        if (input.package.ticket.id === 'JT-5414-1') {
          part1ExecuteCount += 1
          const c1 = await commitFile(input.workspace_path, 'src/item1.txt', 'item1\n')
          return success('execute', { commit: c1, worktree_head: c1 })
        }
        const c2 = await commitFile(
          input.workspace_path,
          snap.obligations.some((o) => o.text.includes('src/item2b.txt'))
            ? 'src/item2b.txt'
            : 'src/item2.txt',
          'item2\n',
        )
        return success('execute', { commit: c2, worktree_head: c2 })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: 'pnpm test:items',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('ok'),
              output_excerpt: 'ok',
            },
          ],
          obligation_verifications: snap.obligations.map((o) => ({
            obligation_id: o.obligation_id,
            status: 'satisfied',
            basis: `verified ${o.obligation_id}`,
            check_commands: ['pnpm test:items'],
          })),
        })
      }
      const res = await baseWorker.run(input)
      if (!res.ok) throw new Error(res.error.detail)
      return res.value.output as unknown as Record<string, unknown>
    })
    isolateStageRecovery()
    // 推进到 part-1 已归档、part-2 的 verify 刚完成（两项均 SATISFIED 且工作流未 DONE）
    for (let i = 0; i < 12; i += 1) {
      await tickManagedWorkflow(suppWorkerV1, wfSuppId)
      const checkLedger = await queryWorkflowObligationLedger(wfSuppId)
      if (
        checkLedger.ok &&
        checkLedger.value.obligations.every((o) => o.coverage_status === 'SATISFIED')
      ) {
        break
      }
    }
    const ledgerBeforeSupp = await queryWorkflowObligationLedger(wfSuppId)
    if (!ledgerBeforeSupp.ok) throw new Error(ledgerBeforeSupp.error.detail)
    const obl1Id = ledgerBeforeSupp.value.obligations.find((o) =>
      o.text.includes('src/item1.txt'),
    )!.obligation_id
    const obl2Before = ledgerBeforeSupp.value.obligations.find((o) =>
      o.text.includes('src/item2.txt'),
    )!
    expect(ledgerBeforeSupp.value.obligations.every((o) => o.coverage_status === 'SATISFIED')).toBe(
      true,
    )

    // 先同步一条未受信用户评论与一条受信补充（点名替换第 2 项为 src/item2b.txt）
    const suppSync = await syncManagedSpecSupplements(
      {
        async getIssue() {
          return ok({
            number: 5414,
            title: '受信补充定向重验',
            body: [
              'GitHub issue acme/widget#5414：受信补充定向重验',
              '',
              '## 验收标准',
              '- [ ] 创建 src/item1.txt',
              '- [ ] 创建 src/item2.txt',
            ].join('\n'),
            state: 'open',
            author: 'maintainer',
            labels: ['managed'],
          })
        },
        async listIssueComments() {
          return ok({
            comments: [
              {
                id: 77001,
                body: '- [ ] 冒充补充：创建 src/untrusted.txt',
                author: 'random-stranger',
                authorAssociation: 'NONE',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              {
                id: 77002,
                body: `修改 [${obl2Before.obligation_id}]：\n- [ ] 创建 src/item2b.txt`,
                author: 'maintainer',
                authorAssociation: 'OWNER',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
            truncated: false,
          })
        },
      },
      new Date().toISOString(),
      { workflowId: wfSuppId },
    )
    expect(suppSync.applied.filter((a) => a.author === 'maintainer')).toHaveLength(1)
    expect(suppSync.applied.filter((a) => a.author === 'random-stranger')).toHaveLength(0)

    const ledgerAfterSupp = await queryWorkflowObligationLedger(wfSuppId)
    if (!ledgerAfterSupp.ok) throw new Error(ledgerAfterSupp.error.detail)
    // 第 1 项保留原 SATISFIED；未受信项未入账；新 item2b 要求更高 revision
    const item1After = ledgerAfterSupp.value.obligations.find((o) => o.obligation_id === obl1Id)
    const item2bAfter = ledgerAfterSupp.value.obligations.find((o) =>
      o.text.includes('src/item2b.txt'),
    )
    const untrustedAfter = ledgerAfterSupp.value.obligations.find((o) =>
      o.text.includes('untrusted.txt'),
    )
    expect(item1After?.coverage_status).toBe('SATISFIED')
    expect(untrustedAfter).toBeUndefined()
    expect(item2bAfter).toBeDefined()
    expect(item2bAfter!.min_valid_ledger_revision).toBeGreaterThan(1)

    // 注入旧修订（r1）迟到回执：必须被 rejectedStaleIds 拒绝，不得标绿新项 item2b
    const projSuppNow = await getManagedWorkflowProjection(wfSuppId)
    if (!projSuppNow.ok) throw new Error(projSuppNow.error.detail)
    const nodeSupp = projSuppNow.value.nodes.find((n) => n.node_key === 'part-2')!
    const lateReceiptRes = await asRole('keel_control', (c) =>
      recordObligationEvidenceInTx(c, {
        workflowId: wfSuppId,
        nodeId: nodeSupp.id,
        nodeKey: nodeSupp.node_key,
        obligationIds: [item2bAfter!.obligation_id],
        stage: 'verify',
        commitSha: '1'.repeat(40),
        evidenceDigest: '2'.repeat(64),
        evidenceLedgerRevision: 1,
        verifiedAt: new Date().toISOString(),
      }),
    )
    expect(lateReceiptRes.acceptedIds).toEqual([])
    expect(lateReceiptRes.rejectedStaleIds).toEqual([item2bAfter!.obligation_id])

    // 跑完工作流：仅 part-2 自动重跑并交付 src/item2b.txt -> DONE（part-1 未被重复执行），同时原 external_issue 等主记录保持可追溯
    const suppDone = await tickUntil(wfSuppId, suppWorkerV1, (r) => r.status === 'DONE', 30)
    expect(suppDone.at(-1)?.status).toBe('DONE')
    expect(part1ExecuteCount).toBe(1)
    const projSuppFinal = await getManagedWorkflowProjection(wfSuppId)
    if (!projSuppFinal.ok) throw new Error(projSuppFinal.error.detail)
    expect(projSuppFinal.value.workflow.external_issue).toBe('acme/widget#5414')

    // 5. 已有实现代码但初始 verify 缺细粒度回执时：delta-repair-r1 可直接补验并通过，无需伪造新提交
    const legacySeed = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5415',
      importPlan: false,
    })
    const legacyPkg = fixtureRoutePackage({
      completionTarget: 'branch_ready',
    })
    const legacyPkgPath = join(dirname(legacySeed.repo), 'pkg-541-legacy.json')
    await writeFile(legacyPkgPath, JSON.stringify(legacyPkg), 'utf8')
    const wfLegacyRes = await createManagedWorkflow(
      legacySeed.repoId,
      legacyPkgPath,
      [
        'GitHub issue acme/widget#5415：已有提交补验路径',
        '',
        '## 验收标准',
        '- [ ] 导出模块 alpha',
        '- [ ] 导出模块 beta',
      ].join('\n'),
      { scopePaths: ['src'], worktreeRoot: join(legacySeed.worktreeRoot, 'legacy') },
    )
    if (!wfLegacyRes.ok) throw new Error(wfLegacyRes.error.detail)
    const legacyPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'S',
      summary: '已有实现节点',
      tickets: [
        {
          key: 'main',
          ticket_id: 'JT-5415',
          title: '实现 alpha 与 beta',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['导出模块 alpha', '导出模块 beta'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfLegacyRes.value, legacyPlan)).ok).toBe(true)
    const legacyReverifyWorker = workerWith(async (input) => {
      if (input.stage === 'execute' && input.package.ticket.id.includes('DELTA')) {
        // 代码已在前序实现：补验首轮允许直接确认 inputCommit（无需新文件改动）
        return success('execute', {
          commit: input.baseline_commit,
          worktree_head: input.baseline_commit,
        })
      }
      if (input.stage === 'verify' && input.package.ticket.id.includes('DELTA')) {
        const snap = extractStageObligationSnapshot(input.context)
        const current = await head(input.workspace_path)
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: 'pnpm test:legacy-reverify',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('ok'),
              output_excerpt: 'ok',
            },
          ],
          obligation_verifications: snap.obligations.map((o) => ({
            obligation_id: o.obligation_id,
            status: 'satisfied',
            basis: 're-verified existing implementation',
            check_commands: ['pnpm test:legacy-reverify'],
          })),
        })
      }
      const res = await baseWorker.run(input)
      if (!res.ok) throw new Error(res.error.detail)
      return res.value.output as unknown as Record<string, unknown>
    })
    const legacyDone = await tickUntil(
      wfLegacyRes.value,
      legacyReverifyWorker,
      (r) => r.status === 'DONE',
      30,
    )
    expect(legacyDone.at(-1)?.status).toBe('DONE')
    const legacyProj = await getManagedWorkflowProjection(wfLegacyRes.value)
    if (!legacyProj.ok) throw new Error(legacyProj.error.detail)
    expect(
      legacyProj.value.nodes.some(
        (n) => n.node_key === 'delta-repair-r1' && n.status === 'ARCHIVED',
      ),
    ).toBe(true)
  })

  it('#546 合流冲突修复票自动物化执行、双独立行为断言防 -s ours、基线前移防旧证据复用并保留输入映射', async () => {
    const plan = fixtureRoutePlan('M', 2)
    const parallelConflictPlan: JstackRoutePlan = {
      ...plan,
      summary: 'two independent leaves editing same file for conflict repair',
      tickets: plan.tickets.map((t) => ({
        ...t,
        depends_on: [],
        scope_paths: ['src'],
        acceptance: [`实现 ${t.key} 行为并在 src/shared.txt 保留标记`],
      })),
    }
    const seeded = await seedWorkflow(parallelConflictPlan, {
      completionTarget: 'branch_ready',
      importPlan: false,
    })
    const advisoryPath = join(dirname(seeded.repo), 'route-546-advisory.json')
    await writeFile(
      advisoryPath,
      JSON.stringify(
        fixtureRoutePackage({
          planningContract: 'advisory',
          completionTarget: 'branch_ready',
        }),
      ),
    )
    // 提前在 repo 写入两条互相独立的本地行为断言（仅当某侧分支出现在祖先历史时检查该侧成果，不依赖事先硬编码 SHA）
    const dualIndependentChecks = {
      version: '1',
      checks: [
        {
          id: 'preserve-p1',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const {execFileSync}=require('child_process'),fs=require('fs');const log=execFileSync('git',['log','--format=%s','-n','20','HEAD'],{encoding:'utf8'});if(log.includes('part-1-commit')&&!fs.readFileSync('src/shared.txt','utf8').includes('FROM_P1'))process.exit(1)",
          ],
          paths: ['.'],
        },
        {
          id: 'preserve-p2',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const {execFileSync}=require('child_process'),fs=require('fs');const log=execFileSync('git',['log','--format=%s','-n','20','HEAD'],{encoding:'utf8'});if(log.includes('part-2-commit')&&!fs.readFileSync('src/shared.txt','utf8').includes('FROM_P2'))process.exit(1)",
          ],
          paths: ['.'],
        },
      ],
    }
    await asOwner((c) =>
      c.query('UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1', [
        seeded.repoId,
        JSON.stringify(dualIndependentChecks),
      ]),
    )
    const wfRes = await createManagedWorkflow(
      seeded.repoId,
      advisoryPath,
      [
        'GitHub issue acme/widget#546：双并行叶节点写同一文件合流修复',
        '',
        '## 验收标准',
        '- [ ] part-1 在 src/shared.txt 写入 FROM_P1',
        '- [ ] part-2 在 src/shared.txt 写入 FROM_P2',
      ].join('\n'),
      { scopePaths: ['src'], worktreeRoot: join(seeded.worktreeRoot, 'run-546') },
    )
    if (!wfRes.ok) throw new Error(wfRes.error.detail)
    const wfId = wfRes.value
    expect((await commitManagedWorkflowPlan(wfId, parallelConflictPlan)).ok).toBe(true)

    const branchCommits = new Map<string, string>()
    let repairMode: 'drop_side' | 'merge_ours' | 'proper' = 'drop_side'
    let sawIntegrationConflictContext = false
    let driftedBase: string | null = null
    let injectDriftOnDeltaReview = false
    const makeConflictWorker = (): ManagedWorkflowWorker => {
      const ticketWorker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: workerTools,
        verifyProject: runProjectChecks,
        run: async (input) => {
          if (input.stage === 'execute') {
            if (input.package.ticket.id === parallelConflictPlan.tickets[0]!.ticket_id) {
              await mkdir(join(input.workspace_path, 'src'), { recursive: true })
              await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P1\n')
              await git(input.workspace_path, 'add', 'src/shared.txt')
              await git(input.workspace_path, 'commit', '-m', 'part-1-commit')
              const sha = await head(input.workspace_path)
              branchCommits.set('ticket-1', sha)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            if (input.package.ticket.id === parallelConflictPlan.tickets[1]!.ticket_id) {
              await mkdir(join(input.workspace_path, 'src'), { recursive: true })
              await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P2\n')
              await git(input.workspace_path, 'add', 'src/shared.txt')
              await git(input.workspace_path, 'commit', '-m', 'part-2-commit')
              const sha = await head(input.workspace_path)
              branchCommits.set('ticket-2', sha)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            // delta-repair-r1：确认上下文收到 integration_conflict 事实 JSON 与提示段
            const hasSection = input.context.sections.some((s) => s.id === 'integration_conflict')
            const factsSection = input.context.sections.find((s) => s.id === 'facts')
            if (hasSection && factsSection?.content.includes('"integration_conflict"')) {
              sawIntegrationConflictContext = true
            }
            if (repairMode === 'drop_side') {
              const sha = await commitFile(
                input.workspace_path,
                'src/shared.txt',
                'FROM_P1\nONLY_ONE\n',
              )
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            if (repairMode === 'merge_ours') {
              await git(
                input.workspace_path,
                'merge',
                '--no-edit',
                '-s',
                'ours',
                'refs/keel/conflict-inputs/ticket-2',
              )
              const sha = await head(input.workspace_path)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            // proper：合并两侧并发提交并合并前移基线（若已注入 merge_sync），同时在 src/shared.txt 保留双方需求
            try {
              await git(
                input.workspace_path,
                'merge',
                '--no-edit',
                'refs/keel/conflict-inputs/ticket-2',
              )
            } catch {
              // 解决内容冲突：保留 FROM_P1 与 FROM_P2
            }
            if (driftedBase !== null) {
              await git(input.workspace_path, 'fetch', '--no-tags', seeded.repo, driftedBase).catch(
                () => undefined,
              )
              const baseMerged = await git(
                input.workspace_path,
                'merge-base',
                '--is-ancestor',
                driftedBase,
                'HEAD',
              )
                .then(() => true)
                .catch(() => false)
              if (!baseMerged) {
                await git(input.workspace_path, 'merge', '--no-edit', driftedBase)
              }
            }
            await mkdir(join(input.workspace_path, 'src'), { recursive: true })
            await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P1\nFROM_P2\n')
            await git(input.workspace_path, 'add', 'src/shared.txt')
            if ((await git(input.workspace_path, 'status', '--porcelain')).trim() !== '') {
              await git(
                input.workspace_path,
                'commit',
                '--no-edit',
                '-m',
                'fix(integration): merge both sides cleanly',
              )
            }
            const sha = await head(input.workspace_path)
            return {
              ok: true,
              value: {
                output: success('execute', { commit: sha, worktree_head: sha }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                output: success('verify', {
                  worktree_head: current,
                  checks: [
                    {
                      command: 'node -e "check-both"',
                      exit_code: 0,
                      passed: true,
                      output_digest: sha256Text('ok'),
                      output_excerpt: 'ok',
                    },
                  ],
                  ...(snap.obligations.length > 0
                    ? {
                        obligation_verifications: snap.obligations.map((o) => ({
                          obligation_id: o.obligation_id,
                          status: 'satisfied',
                          basis: `verified obligation ${o.obligation_id}`,
                          check_commands: ['node -e "check-both"'],
                        })),
                      }
                    : {}),
                }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          if (input.stage === 'review') {
            if (
              injectDriftOnDeltaReview &&
              driftedBase === null &&
              input.package.ticket.id.includes('DELTA')
            ) {
              injectDriftOnDeltaReview = false
              driftedBase = await commitFile(
                seeded.repo,
                'src/upstream_546.txt',
                'upstream main advance\n',
              )
              const deltaRow = (
                await asRole('keel_control', (c) =>
                  c.query<{ id: string }>(
                    `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND node_key='delta-repair-r1' ORDER BY graph_version DESC LIMIT 1`,
                    [wfId],
                  ),
                )
              ).rows[0]
              if (deltaRow?.id) {
                await asOwner((c) =>
                  c.query(
                    `UPDATE managed_ticket_task
                     SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('merge_sync', jsonb_build_object('base_sha', $2::text, 'synced_head_sha', $3::text, 'conflict', false))
                     WHERE id=$1`,
                    [deltaRow.id, driftedBase, current],
                  ),
                )
              }
            }
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw new Error(digest.error.detail)
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                output: success('review', {
                  review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
                  ...(snap.obligations.length > 0
                    ? {
                        obligation_verifications: snap.obligations.map((o) => ({
                          obligation_id: o.obligation_id,
                          status: 'satisfied',
                          basis: `reviewed obligation ${o.obligation_id}`,
                        })),
                      }
                    : {}),
                }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return {
            ok: true,
            value: {
              output: success('land', {
                land: {
                  branch,
                  commit: current,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: '546',
                    pr_body: '546',
                  },
                },
              }) as never,
              usage: ZERO_USAGE,
            },
          }
        },
      }
      return obligationVerifyingWorker(ticketWorker, 'git status --porcelain')
    }

    // 1. 先运行到 delta-repair-r1 自动生成并物化（无需人工 workflow-retry）
    const untilDeltaMat = await tickUntil(
      wfId,
      makeConflictWorker(),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    expect(untilDeltaMat.at(-1)?.status).toBe('READY')
    expect(untilDeltaMat.some((r) => r.status === 'PAUSED')).toBe(false)

    const p1Sha = branchCommits.get('ticket-1')!
    const p2Sha = branchCommits.get('ticket-2')!
    expect(p1Sha).toMatch(/^[a-f0-9]{40}$/)
    expect(p2Sha).toMatch(/^[a-f0-9]{40}$/)

    // 校验重复物化 / 重启幂等：仅有一张 delta-repair-r1 且 integration_conflict 与双侧本地 ref 已就绪
    const projMat = await getManagedWorkflowProjection(wfId)
    if (!projMat.ok) throw new Error(projMat.error.detail)
    const deltaNode = projMat.value.nodes.find((n) => n.node_key === 'delta-repair-r1')!
    expect(deltaNode.ticket_task_id).toBeTruthy()
    expect(projMat.value.nodes.filter((n) => n.node_key.startsWith('delta-repair-'))).toHaveLength(
      1,
    )
    const deltaTask = await asRole('keel_control', (c) =>
      c.query<{ id: string; handoff: unknown; worktree_path: string }>(
        'SELECT id, handoff, worktree_path FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    const parsedConflict = integrationConflictForTask(deltaTask.rows[0]!.handoff)
    expect(parsedConflict).not.toBeNull()
    expect(parsedConflict?.conflict_files).toEqual(['src/shared.txt'])
    expect(parsedConflict?.inputs.map((i) => `${i.node_key}:${i.commit_sha}`)).toEqual([
      `ticket-1:${p1Sha}`,
      `ticket-2:${p2Sha}`,
    ])
    expect(
      (
        await git(
          deltaTask.rows[0]!.worktree_path,
          'rev-parse',
          'refs/keel/conflict-inputs/ticket-1',
        )
      ).trim(),
    ).toBe(p1Sha)
    expect(
      (
        await git(
          deltaTask.rows[0]!.worktree_path,
          'rev-parse',
          'refs/keel/conflict-inputs/ticket-2',
        )
      ).trim(),
    ).toBe(p2Sha)
    // 再次物化同一工作流无新节点产生（持锁重入或二次物化均幂等）
    const rematToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes' WHERE id=$1`,
        [wfId, rematToken],
      ),
    )
    const wfRunningProj = await getManagedWorkflowProjection(wfId)
    if (!wfRunningProj.ok) throw new Error(wfRunningProj.error.detail)
    const remat = await materializeOneNode(
      {
        workflow: wfRunningProj.value.workflow,
        token: rematToken,
        attempt: 1,
      },
      JSON.parse(JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' }))),
    )
    expect(remat).toEqual({ ok: true, value: null })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='READY', lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [wfId],
      ),
    )

    // 2. 反例 A：丢弃一侧提交未合并 ticket-2 -> execute 阶段门禁直接拒绝
    repairMode = 'drop_side'
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    expect(sawIntegrationConflictContext).toBe(true)
    const afterDrop = await asRole('keel_control', (c) =>
      c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    expect(afterDrop.rows[0]?.status).toBe('PAUSED')
    expect(afterDrop.rows[0]?.last_error).toContain('未合入并行依赖节点 ticket-2')

    // 重置工作区到 clean prefix 后测试反例 B（-s ours）：祖先满足但丢失 FROM_P2 -> verify 独立行为断言失败
    await git(deltaTask.rows[0]!.worktree_path, 'reset', '--hard', parsedConflict!.base_commit)
    const resumedForOurs = await resumeManagedTicket(
      deltaNode.ticket_task_id!,
      new Date().toISOString(),
    )
    if (!resumedForOurs.ok) throw new Error(resumedForOurs.error.detail)
    repairMode = 'merge_ours'
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    const verifyOursStages = await asRole('keel_control', (c) =>
      c.query<{
        status: string
        error: string | null
        evidence: { project_verification?: { local?: { id: string; exit_code: number }[] } } | null
      }>(
        `SELECT status, error, evidence FROM managed_ticket_stage
         WHERE task_id=$1 AND stage='verify' ORDER BY attempt DESC, started_at DESC LIMIT 1`,
        [deltaNode.ticket_task_id],
      ),
    )
    expect(
      verifyOursStages.rows[0]?.evidence?.project_verification?.local?.find(
        (c) => c.id === 'preserve-p2',
      )?.exit_code,
    ).toBe(1)

    // 3. 正确解决冲突并通过旧基线 verify -> 在同轮 review 前触发基线前移 -> 拒绝旧基线结果并重验后收敛 DONE
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET max_attempts=16 WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    repairMode = 'proper'
    injectDriftOnDeltaReview = true
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    expect(driftedBase).toMatch(/^[a-f0-9]{40}$/)
    const afterStaleReview = await asRole('keel_control', (c) =>
      c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    expect(afterStaleReview.rows[0]?.status).toBe('PAUSED')
    expect(afterStaleReview.rows[0]?.last_error).toContain('STALE_EVIDENCE')

    // 让 delta-repair-r1 通过正规恢复入口继续 execute（在已有冲突解基础上 merge 最新 B1）-> verify -> review -> root -> DONE
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET max_attempts=16 WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    const resumedAfterDrift = await resumeManagedTicket(
      deltaNode.ticket_task_id!,
      new Date().toISOString(),
    )
    if (!resumedAfterDrift.ok) throw new Error(resumedAfterDrift.error.detail)
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET current_stage='execute' WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    const converged = await tickUntil(wfId, makeConflictWorker(), (r) => r.status === 'DONE', 25)
    const endProj = await getManagedWorkflowProjection(wfId)
    if (!endProj.ok) throw new Error(endProj.error.detail)
    if (converged.at(-1)?.status !== 'DONE') {
      throw new Error(
        `#546 convergence failed: status=${endProj.value.workflow.status} last_error=${endProj.value.workflow.last_error} node=${JSON.stringify(endProj.value.nodes.map((n) => [n.node_key, n.status, n.last_error]))}`,
      )
    }
    expect(converged.at(-1)?.status).toBe('DONE')
    expect(endProj.value.nodes.find((n) => n.node_key === 'ticket-1')?.status).toBe('ARCHIVED')
    expect(endProj.value.nodes.find((n) => n.node_key === 'ticket-2')?.status).toBe('ARCHIVED')
    expect(endProj.value.nodes.find((n) => n.node_key === 'delta-repair-r1')?.status).toBe(
      'ARCHIVED',
    )

    const passedEventRow = (
      await asRole('keel_control', (c) =>
        c.query<{ payload: unknown }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
          [wfId],
        ),
      )
    ).rows[0]
    expect(passedEventRow).toBeDefined()
    const report = passedEventRow?.payload as {
      baseline_commit?: string
      integrated_commit?: string
      input_commits?: { node_key: string; commit_sha: string }[]
    }
    expect(report.baseline_commit).toBe(endProj.value.workflow.baseline_commit)
    const reviewStageEv = await asRole('keel_control', (c) =>
      c.query<{
        evidence: { conflict_resolution_provenance?: { synced_base_commit?: string } } | null
      }>(
        `SELECT evidence FROM managed_ticket_stage
         WHERE task_id=$1 AND stage='review' AND status='SUCCEEDED'
         ORDER BY attempt DESC LIMIT 1`,
        [deltaNode.ticket_task_id],
      ),
    )
    expect(
      reviewStageEv.rows[0]?.evidence?.conflict_resolution_provenance?.synced_base_commit,
    ).toBe(driftedBase!)
    expect(report.input_commits).toEqual(
      expect.arrayContaining([
        { node_key: 'ticket-1', commit_sha: p1Sha },
        { node_key: 'ticket-2', commit_sha: p2Sha },
      ]),
    )
    const finalWorktree = endProj.value.nodes.find(
      (n) => n.node_key === 'delta-repair-r1',
    )?.worktree_path
    expect(finalWorktree).toBeTruthy()
    expect(await head(finalWorktree!)).toBe(report.integrated_commit)
  })

  it('#546 冲突保护矩阵：同指纹无进展切换处置、越界冲突拒绝、缺失对象分离以及取消收敛', async () => {
    // 1. 缺失对象 vs 内容冲突分离
    const tmpRepo = await mkdtemp(join(tmpdir(), 'keel-546-matrix-'))
    await run('git', ['init', '-b', 'main', tmpRepo])
    await git(tmpRepo, 'config', 'user.name', 'Keel Test')
    await git(tmpRepo, 'config', 'user.email', 'keel@example.test')
    const baseSha = await commitFile(tmpRepo, 'src/a.txt', 'base\n')
    const fakeMissingSha = 'f'.repeat(40)
    const missingRes = await probeAndIntegrateDependencyCommits(tmpRepo, [
      { key: 'p1', commit: baseSha, sourcePath: tmpRepo },
      { key: 'p2', commit: fakeMissingSha, sourcePath: tmpRepo },
    ])
    expect(missingRes.ok).toBe(false)
    if (!missingRes.ok) {
      expect(missingRes.error.kind).toBe('WORKSPACE_ERROR')
      expect(missingRes.error.detail).toContain('DEPENDENCY_OBJECT_MISSING')
    }
    await rm(tmpRepo, { recursive: true, force: true })

    // 2. 同指纹无进展切换处置（不再重复生成第 2 轮冲突修复）+ 越界冲突拒绝 + 取消收敛
    const plan = fixtureRoutePlan('M', 2)
    const parallelPlan: JstackRoutePlan = {
      ...plan,
      tickets: plan.tickets.map((t) => ({
        ...t,
        depends_on: [],
        scope_paths: ['src'],
        acceptance: [`实现 ${t.key}`],
      })),
    }
    const seeded = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    const p1SharedWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const isFirst = input.package.ticket.id === parallelPlan.tickets[0]!.ticket_id
        const commit = await commitFile(
          input.workspace_path,
          'src/shared.txt',
          isFirst ? 'SIDE_A\n' : 'SIDE_B\n',
        )
        return success('execute', { commit, worktree_head: commit })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: 'git status --porcelain',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('clean'),
              output_excerpt: 'clean',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return success('review', {
          review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
        })
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return success('land', {
        land: {
          branch,
          commit: current,
          action_intent: { kind: 'push_and_pr', remote: 'origin', pr_title: 'x', pr_body: 'x' },
        },
      })
    })
    // 运行到 delta-repair-r1 物化前停下或物化后测试取消 & 越界
    const matTrace = await tickUntil(
      seeded.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    expect(matTrace.at(-1)?.status).toBe('READY')

    // 测试重复同一冲突指纹触发 INTEGRATION_CONFLICT_NO_PROGRESS 阻断（禁止反复派单空转）
    const projNow = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projNow.ok) throw new Error(projNow.error.detail)
    const leaf1 = projNow.value.nodes.find((n) => n.node_key === 'ticket-1')!
    const leaf2 = projNow.value.nodes.find((n) => n.node_key === 'ticket-2')!
    const pkgObj = JSON.parse(
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const leaseToken546 = randomUUID()
    const probeSecond = await asOwnerTx(async (c) => {
      const claimRes = await c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes' WHERE id=$1 RETURNING *`,
        [seeded.workflowId, leaseToken546],
      )
      return claimRes.rows[0]
    })
    expect(probeSecond).toBeDefined()
    // 构造仅有相同冲突两叶且已生成过一次相同 fingerprint 的归档快照测试 no-progress 切换
    await asOwner(async (c) => {
      await c.query(
        `DELETE FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2 AND node_key='delta-repair-r1'`,
        [seeded.workflowId, projNow.value.workflow.current_graph_version],
      )
    })
    const latestWf = await getManagedWorkflowProjection(seeded.workflowId)
    if (!latestWf.ok) throw new Error(latestWf.error.detail)
    const noProgRoot = await reconcileWorkflowRootDelivery(
      { workflow: latestWf.value.workflow, token: leaseToken546, attempt: 1 },
      pkgObj,
    )
    expect(noProgRoot.ok).toBe(true)
    if (noProgRoot.ok) {
      expect(noProgRoot.value.kind).toBe('blocked')
      if (noProgRoot.value.kind === 'blocked') {
        expect(noProgRoot.value.code).toBe('INTEGRATION_CONFLICT_NO_PROGRESS')
      }
    }

    // 取消冲突修复工作流收敛到 CANCELLED
    const seededCancel = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    await tickUntil(
      seededCancel.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    const cancelProj = await getManagedWorkflowProjection(seededCancel.workflowId)
    if (!cancelProj.ok) throw new Error(cancelProj.error.detail)
    const canceled = await cancelManagedWorkflow(
      seededCancel.workflowId,
      cancelProj.value.workflow.current_graph_version,
      'stop 546',
      new Date().toISOString(),
    )
    if (!canceled.ok) throw new Error(canceled.error.detail)
    expect(canceled.value.status).toBe('CANCELLED')

    // 3. 冲突越界拒绝：scope_paths 校验拦截非授权目录，且受保护路径拦截碰撞到受保护文件
    const oosScopeRes = validateConflictRepairScope(['outside/shared.txt'], ['src'], ['src'])
    expect(oosScopeRes.ok).toBe(false)
    if (!oosScopeRes.ok) {
      expect(oosScopeRes.error.kind).toBe('PERMISSION_DENIED')
      expect(oosScopeRes.error.detail).toContain('DEPENDENCY_CONFLICT_OUT_OF_SCOPE')
    }
    const seededOos = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    await tickUntil(
      seededOos.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'planned' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    await asOwner((c) =>
      c.query('UPDATE repo SET protected_paths=$2::jsonb WHERE id=$1', [
        seededOos.repoId,
        JSON.stringify(['src/shared.txt']),
      ]),
    )
    const oosTick = await tickUntil(
      seededOos.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.status === 'PAUSED' || r.status === 'DONE',
      10,
    )
    expect(oosTick.at(-1)?.status).toBe('PAUSED')
    const oosProj = await getManagedWorkflowProjection(seededOos.workflowId)
    if (!oosProj.ok) throw new Error(oosProj.error.detail)
    expect(oosProj.value.workflow.status).toBe('PAUSED')
    expect(oosProj.value.workflow.last_error).toContain('DEPENDENCY_CONFLICT_OUT_OF_SCOPE')
    expect(leaf1.node_key).toBe('ticket-1')
    expect(leaf2.node_key).toBe('ticket-2')
  })

  it('#547 / #556 根验证结构化分类：同文案按暂障退避自动重观测、真实缺陷派修与撤销授权阻断分流', async () => {
    const SHARED_PROSE = 'external root verification service returned anomalous payload'
    const basePlan = fixtureRoutePlan('S', 1)
    const t0 = '2026-12-10T10:00:00.000Z'
    const tBeforeBackoff = '2026-12-10T10:00:03.000Z'
    const tAfterBackoff = '2026-12-10T10:00:06.000Z'

    // 路径 1：HARNESS_UNAVAILABLE（retryable transient）-> 退避暂停 -> 普通 non-inline serve 到期自动重观测收敛 DONE（0 额外修复票）
    const seededTransient = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5471',
    })
    let transientHealthy = false
    const transientWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        transientHealthy ? ok(undefined) : err(makeError('HARNESS_UNAVAILABLE', SHARED_PROSE)),
    }
    const deferredTicks = await tickUntil(
      seededTransient.workflowId,
      transientWorker,
      (r) => r.status === 'PAUSED' && r.action === 'root_verify_backoff',
      20,
      { now: t0 },
    )
    expect(deferredTicks.at(-1)).toMatchObject({
      workflowId: seededTransient.workflowId,
      status: 'PAUSED',
      action: 'root_verify_backoff',
    })

    const projDeferred = await getManagedWorkflowProjection(seededTransient.workflowId)
    if (!projDeferred.ok) throw new Error(projDeferred.error.detail)
    expect(projDeferred.value.nodes).toHaveLength(1)
    expect(projDeferred.value.workflow.last_error).toContain('ROOT_VERIFY_TRANSIENT:')
    expect(projDeferred.value.rootVerification).toMatchObject({
      status: 'DEFERRED',
      failure_class: 'transient_infra',
      responsibility: 'service',
    })

    const inspectDeferred = await inspectWork(`workflow:${seededTransient.workflowId}`)
    expect(inspectDeferred.ok).toBe(true)
    if (
      inspectDeferred.ok &&
      'managed' in inspectDeferred.value &&
      inspectDeferred.value.kind === 'workflow' &&
      'root_verification' in inspectDeferred.value.managed.evidence
    ) {
      expect(inspectDeferred.value.managed.evidence.root_verification).toMatchObject({
        status: 'DEFERRED',
        failure_code: 'ROOT_VERIFY_TRANSIENT',
        failure_class: 'transient_infra',
        responsibility: 'service',
      })
      expect(inspectDeferred.value.managed.evidence.root_verification?.next_retry_at).toBeTruthy()
    } else {
      throw new Error('expected inspectWork workflow result with root_verification')
    }

    // 退避窗内普通 non-inline serve tick 返回 null（不提前重跑也不多开修复票）
    const beforeDue = await tickManagedWorkflow(transientWorker, undefined, {
      inlineTicket: false,
      now: tBeforeBackoff,
    })
    expect(beforeDue).toEqual(ok(null))

    // 暂障恢复且退避到期后，普通 non-inline serve tick 自动认领并重验通过 -> DONE
    transientHealthy = true
    const afterDue = await tickManagedWorkflow(transientWorker, undefined, {
      inlineTicket: false,
      now: tAfterBackoff,
    })
    expect(afterDue).toMatchObject({
      ok: true,
      value: { workflowId: seededTransient.workflowId, status: 'DONE' },
    })
    const projDoneTransient = await getManagedWorkflowProjection(seededTransient.workflowId)
    if (!projDoneTransient.ok) throw new Error(projDoneTransient.error.detail)
    expect(projDoneTransient.value.nodes).toHaveLength(1)

    // 路径 2：同错误文案 + STAGE_GATE_FAILED -> 真实代码缺陷派生 delta-repair-r1 -> DONE
    const seededDefect = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5472',
    })
    let defectFixed = false
    let defectHookCalls = 0
    const defectWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        defectHookCalls += 1
        if (defectHookCalls === 1 || !defectFixed) {
          defectFixed = true
          return err(makeError('STAGE_GATE_FAILED', SHARED_PROSE))
        }
        return ok(undefined)
      },
    }
    const defectTrace = await tickUntil(
      seededDefect.workflowId,
      defectWorker,
      (r) => r.status === 'DONE',
      25,
      { now: t0 },
    )
    expect(defectTrace.at(-1)?.status).toBe('DONE')
    const projDefect = await getManagedWorkflowProjection(seededDefect.workflowId)
    if (!projDefect.ok) throw new Error(projDefect.error.detail)
    expect(projDefect.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'ticket-1',
    ])
    expect(projDefect.value.rootVerification?.status).toBe('PASSED')

    // 路径 3：同错误文案 + 委托策略已撤销 -> 立即阻断 AUTH_BLOCKED（0 退避/0 修复票），重建策略后可 retry 收敛
    const seededRevoked = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5473',
    })
    const initialPolicy = fixtureDeliveryPolicy(seededRevoked.repoId)
    expect(await recordDelegationPolicy(initialPolicy)).toMatchObject({ ok: true })
    expect(
      await revokeDelegationPolicy(initialPolicy.id, 'owner', 'revoke for 547 auth test', t0),
    ).toMatchObject({ ok: true })

    let allowAuthRetryPass = false
    const authBlockedWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        allowAuthRetryPass ? ok(undefined) : err(makeError('STAGE_GATE_FAILED', SHARED_PROSE)),
    }
    const authPausedTrace = await tickUntil(
      seededRevoked.workflowId,
      authBlockedWorker,
      (r) => r.status === 'PAUSED',
      20,
      { now: t0 },
    )
    expect(authPausedTrace.at(-1)?.status).toBe('PAUSED')
    const projAuthPaused = await getManagedWorkflowProjection(seededRevoked.workflowId)
    if (!projAuthPaused.ok) throw new Error(projAuthPaused.error.detail)
    expect(projAuthPaused.value.workflow.last_error).toContain('AUTH_BLOCKED:')
    expect(projAuthPaused.value.nodes).toHaveLength(1)
    expect(projAuthPaused.value.rootVerification).toMatchObject({
      status: 'FAILED',
      failure_code: 'AUTH_BLOCKED',
      failure_class: 'auth_blocked',
      responsibility: 'owner',
    })

    // 策略未恢复前禁止显式 retry
    expect(
      await retryManagedWorkflow(seededRevoked.workflowId, undefined, { now: tAfterBackoff }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 重新授权后显式 retry 仅重验根门并收敛 DONE
    const replacementPolicy: DelegationPolicyVersion = {
      ...fixtureDeliveryPolicy(seededRevoked.repoId),
      id: randomUUID(),
      policy_id: 'fixture-delivery-renewed',
      version: 1,
      valid_from: tAfterBackoff,
      approved_at: tAfterBackoff,
      created_at: tAfterBackoff,
    }
    expect(await recordDelegationPolicy(replacementPolicy)).toMatchObject({ ok: true })
    allowAuthRetryPass = true
    expect(
      await retryManagedWorkflow(seededRevoked.workflowId, undefined, { now: tAfterBackoff }),
    ).toMatchObject({
      ok: true,
      value: { workflowId: seededRevoked.workflowId, status: 'READY', retriedNodes: [] },
    })
    const authDoneTick = await tickManagedWorkflow(authBlockedWorker, undefined, {
      inlineTicket: false,
      now: tAfterBackoff,
    })
    expect(authDoneTick).toMatchObject({
      ok: true,
      value: { workflowId: seededRevoked.workflowId, status: 'DONE' },
    })
  })

  it('#547 真实缺陷第 4 次仍有进展继续派修 vs 重复无进展由天问切换策略与安全终止', async () => {
    const basePlan = fixtureRoutePlan('S', 1)
    const now = '2026-12-10T11:00:00.000Z'

    // 路径 A：high_autonomy 连续 4 次不同故障（每轮有新进展），第 5 次通过 -> 成功派生 delta-repair-r4 并收敛 DONE
    const seededProgress = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5474',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
        seededProgress.repoId,
      ]),
    )
    const haPolA = await publishHighAutonomyPolicy({
      projectId: seededProgress.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolA.ok) throw new Error(haPolA.error.detail)

    let progressAttempt = 0
    const progressWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        progressAttempt += 1
        if (progressAttempt <= 4) {
          return err(
            makeError('STAGE_GATE_FAILED', `distinct regression defect phase-${progressAttempt}`),
          )
        }
        return ok(undefined)
      },
    }
    const progressTrace = await tickUntil(
      seededProgress.workflowId,
      progressWorker,
      (r) => r.status === 'DONE',
      60,
      { now },
    )
    const projProgress = await getManagedWorkflowProjection(seededProgress.workflowId)
    if (!projProgress.ok) throw new Error(projProgress.error.detail)
    if (progressTrace.at(-1)?.status !== 'DONE') {
      throw new Error(
        `progressTrace ended at ${progressTrace.at(-1)?.status} (${progressTrace.at(-1)?.action}): last_error=${projProgress.value.workflow.last_error} root=${JSON.stringify(projProgress.value.rootVerification)}`,
      )
    }
    expect(progressTrace.at(-1)?.status).toBe('DONE')
    expect(projProgress.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'delta-repair-r2',
      'delta-repair-r3',
      'delta-repair-r4',
      'ticket-1',
    ])
    expect(projProgress.value.rootVerification?.status).toBe('PASSED')

    // 路径 B1：重复无进展直接收敛 ROOT_VERIFY_NO_PROGRESS -> 天问切换策略 guided_repair -> 指导 r2 收敛 DONE
    const seededNoProg = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5475',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [seededNoProg.repoId]),
    )
    const haPolB = await publishHighAutonomyPolicy({
      projectId: seededNoProg.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolB.ok) throw new Error(haPolB.error.detail)

    let guidedFixed = false
    let noProgVerifyCalls = 0
    let seenGuidancePrompt = false
    const guidedBase = obligationVerifyingWorker(happyWorker())
    const noProgWorker: ManagedWorkflowWorker = {
      ...guidedBase,
      run: async (input) => {
        if (input.package.ticket.id.includes('DELTA-2')) {
          seenGuidancePrompt =
            input.package.ticket.description?.includes('修正集成导出签名') === true
          guidedFixed = true
        }
        return guidedBase.run(input)
      },
      verifyRootIntegration: async () => {
        noProgVerifyCalls += 1
        if (guidedFixed) return ok(undefined)
        return err(makeError('STAGE_GATE_FAILED', 'persistent identical root defect'))
      },
    }
    const noProgTrace = await tickUntil(
      seededNoProg.workflowId,
      noProgWorker,
      (r) => r.status === 'PAUSED',
      25,
      { now },
    )
    expect(noProgTrace.at(-1)?.status).toBe('PAUSED')
    const projNoProg = await getManagedWorkflowProjection(seededNoProg.workflowId)
    if (!projNoProg.ok) throw new Error(projNoProg.error.detail)
    expect(noProgVerifyCalls).toBe(2)
    expect(projNoProg.value.workflow.last_error).toContain('ROOT_VERIFY_NO_PROGRESS:')
    expect(projNoProg.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'ticket-1',
    ])
    expect(projNoProg.value.rootVerification).toMatchObject({
      status: 'FAILED',
      failure_code: 'ROOT_VERIFY_NO_PROGRESS',
      used_repair_rounds: 1,
      responsibility: 'tianwen_supervisor',
    })

    const decideGuided: NonNullable<
      Parameters<typeof tickTianwenSupervisor>[0]['decide']
    > = async () => ({
      ok: true,
      value: {
        usage: ZERO_USAGE,
        output: {
          recommendation: 'approve',
          operator_summary: '改用天问指导策略重新生成 delta repair 修复根本缺陷',
          rationale: '连续两次同一报错无新进展，切换 guided_repair 明确修复目标',
          basis_refs: [
            { kind: 'delegation_policy', id: haPolB.value.id, version: haPolB.value.version },
          ],
          assumptions: ['在限定 scope 内执行最小指导修复'],
          alternatives: ['直接失败退出'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '重新运行根集成验证',
          rollback_plan: '保留原已归档提交',
          supervision_plan: {
            fault_class: 'repeated_ci_failure',
            root_cause_code: 'root.verify.no_progress',
            diagnosis: 'r1 未消除同一根级断言失败，需要定向修复指令',
            recommended_action: 'rework',
            guidance: '修正集成导出签名后再触发根验证',
            expected_effect: '生成 delta-repair-r2 并通过根验证',
            rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
            rollback_method: '保留 baseline_commit',
          },
        } satisfies TianwenDecision,
      },
    })
    const supGuided = await tickTianwenSupervisor(
      { decide: decideGuided },
      { repoId: seededNoProg.repoId },
    )
    expect(supGuided).toMatchObject({
      ok: true,
      value: {
        kind: 'rescued',
        workflowId: seededNoProg.workflowId,
        status: 'READY',
        action: 'root_strategy_guided_repair',
      },
    })
    const guidedDone = await tickUntil(
      seededNoProg.workflowId,
      noProgWorker,
      (r) => r.status === 'DONE',
      25,
      { now },
    )
    expect(guidedDone.at(-1)?.status).toBe('DONE')
    expect(seenGuidancePrompt).toBe(true)

    // 路径 B2：不可解故障由天问判定 reject/terminate_failed -> 干净收敛 FAILED（MW-035），绝不误报 DONE
    const seededUnrecoverable = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5476',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
        seededUnrecoverable.repoId,
      ]),
    )
    const haPolC = await publishHighAutonomyPolicy({
      projectId: seededUnrecoverable.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolC.ok) throw new Error(haPolC.error.detail)
    const unrecWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        err(makeError('STAGE_GATE_FAILED', 'unsolvable external contract mismatch')),
    }
    await tickUntil(seededUnrecoverable.workflowId, unrecWorker, (r) => r.status === 'PAUSED', 25, {
      now,
    })
    const decideReject: NonNullable<
      Parameters<typeof tickTianwenSupervisor>[0]['decide']
    > = async () => ({
      ok: true,
      value: {
        usage: ZERO_USAGE,
        output: {
          recommendation: 'reject',
          operator_summary: '确认底层依赖契约不可解，干净终止',
          rationale: '无可行修复路径，终止避免空转消耗预算',
          basis_refs: [
            { kind: 'delegation_policy', id: haPolC.value.id, version: haPolC.value.version },
          ],
          assumptions: ['外部契约无法由本仓单方面满足'],
          alternatives: ['升级人工确认'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '终止并记录原因',
          rollback_plan: '无远端变更需回滚',
          supervision_plan: {
            fault_class: 'repeated_ci_failure',
            root_cause_code: 'root.verify.unresolvable',
            diagnosis: '重复无进展且无替代修复方向',
            recommended_action: 'terminate_failed',
            guidance: '安全终结为 FAILED',
            expected_effect: '收敛为终态 FAILED',
            rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
            rollback_method: '保留现状',
          },
        } satisfies TianwenDecision,
      },
    })
    const supFailed = await tickTianwenSupervisor(
      { decide: decideReject },
      { repoId: seededUnrecoverable.repoId },
    )
    expect(supFailed).toMatchObject({
      ok: true,
      value: {
        kind: 'escalated',
        workflowId: seededUnrecoverable.workflowId,
        status: 'FAILED',
        action: 'root_strategy_terminate_failed',
      },
    })
    const projFailed = await getManagedWorkflowProjection(seededUnrecoverable.workflowId)
    if (!projFailed.ok) throw new Error(projFailed.error.detail)
    expect(projFailed.value.workflow.status).toBe('FAILED')
  }, 60_000)

  it('#594 根诊断冷却到期不饿死独立根，保留 #589/#593 决策基线', async () => {
    const now = '2026-12-10T11:00:00.000Z'
    const prepare = async (externalIssue: string) => {
      const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
        completionTarget: 'branch_ready',
        externalIssue,
      })
      await asOwner((c) =>
        c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [seeded.repoId]),
      )
      const policy = await publishHighAutonomyPolicy({
        projectId: seeded.repoId,
        owner: 'synthetic-owner',
        now,
        maxAttempts: 40,
      })
      if (!policy.ok) throw new Error(policy.error.detail)
      const base = obligationVerifyingWorker(happyWorker())
      let repaired = false
      const worker: ManagedWorkflowWorker = {
        ...base,
        async run(input) {
          if (input.package.ticket.id.includes('DELTA-2')) repaired = true
          return base.run(input)
        },
        verifyRootIntegration: async () =>
          repaired
            ? ok(undefined)
            : err(makeError('STAGE_GATE_FAILED', 'fixture identical root fault')),
      }
      await tickUntil(seeded.workflowId, worker, (r) => r.status === 'PAUSED', 25, { now })
      const p = await getManagedWorkflowProjection(seeded.workflowId)
      if (!p.ok) throw new Error(p.error.detail)
      expect(p.value.workflow.last_error).toContain('ROOT_VERIFY_NO_PROGRESS:')
      expect(p.value.nodes.every(({ status }) => status === 'ARCHIVED')).toBe(true)
      return { ...seeded, policy: policy.value, worker }
    }

    const older = await prepare('acme/widget#8201')
    const younger = await prepare('acme/widget#8202')
    const retime = async (id: string, when: string) =>
      asOwner((c) => c.query('UPDATE managed_workflow SET updated_at=$2 WHERE id=$1', [id, when]))
    await retime(older.workflowId, '2026-12-10T10:59:50.000Z')
    await retime(younger.workflowId, '2026-12-10T10:59:55.000Z')

    let tickTime = now
    const offered: string[] = []
    const decide: NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']> = async (
      input,
    ) => {
      const data = input.context.sections.find(({ id }) => id === 'root_verification_stall')
      const { workflow_id: id } = JSON.parse(data?.content ?? '{}') as { workflow_id?: string }
      if (!id) throw new Error('wrong root context')
      offered.push(id)
      if (id === older.workflowId) {
        // 诊断已经开始两分钟后才报错；截止应从故障确认时刻起算。
        tickTime = new Date(Date.parse(tickTime) + 120_000).toISOString()
        return {
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', 'synthetic failed diagnosis of first root'),
          usage: ZERO_USAGE,
        }
      }
      if (id !== younger.workflowId) throw new Error('unexpected eligible workflow')
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'approve',
            operator_summary: 'guided repair for an independent eligible root',
            rationale: 'same isolated retry conditions',
            basis_refs: [
              { kind: 'delegation_policy', id: younger.policy.id, version: younger.policy.version },
            ],
            assumptions: ['within existing project scope'],
            alternatives: ['wait'],
            unresolved_conflicts: [],
            missing_authority: [],
            validation_plan: 'new delta runs and independently verifies the root',
            rollback_plan: 'retain accepted previous objects',
            supervision_plan: {
              fault_class: 'repeated_ci_failure',
              root_cause_code: 'root.verify.synthetic.no_progress',
              diagnosis: 'synthetic correctable defect',
              recommended_action: 'rework',
              guidance: 'repair isolated root',
              expected_effect: 'generate delta and pass root gate',
              rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
              rollback_method: 'retain baseline',
            },
          } satisfies TianwenDecision,
        },
      }
    }
    const fetchPause = (id: string) =>
      asOwner((c) =>
        c.query<{
          status: string
          updated_at: Date
          next_retry_at: string | null
          recent: string
        }>(
          `SELECT status,updated_at,to_jsonb(w)->>'next_retry_at' AS next_retry_at,
       (SELECT count(*) FROM managed_workflow_event e WHERE e.workflow_id=w.id)::text AS recent
       FROM managed_workflow w WHERE id=$1`,
          [id],
        ),
      )
    const readCooldown = () =>
      asOwner((c) =>
        c.query<{ next_retry_at: string; error_kind: string }>(
          `SELECT payload->>'next_retry_at' AS next_retry_at, payload->>'error_kind' AS error_kind
           FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootDiagnosisDeferred' ORDER BY seq ASC`,
          [older.workflowId],
        ),
      )
    const before = (await fetchPause(older.workflowId)).rows[0]
    expect(before).toBeDefined()
    const first = await tickTianwenSupervisor({ decide, now: () => tickTime })
    expect(first).toMatchObject({
      ok: true,
      value: {
        kind: 'cooldown',
        workflowId: older.workflowId,
        status: 'PAUSED',
        action: 'root_strategy_decide_failed',
      },
    })
    const due = '2026-12-10T11:02:15.000Z'
    expect((await readCooldown()).rows).toEqual([
      { next_retry_at: due, error_kind: 'HARNESS_UNAVAILABLE' },
    ])
    const cooled = (await fetchPause(older.workflowId)).rows[0]
    expect(cooled?.status).toBe('PAUSED')
    expect(cooled?.updated_at).toEqual(before?.updated_at)

    // 重开池并用同一事实库消费，断言不依赖服务内存或手改排序。
    await closePool()
    tickTime = new Date(Date.parse(due) - 1).toISOString()
    expect(
      await tickTianwenSupervisor({ decide, now: () => tickTime }, { repoId: older.repoId }),
    ).toEqual({ ok: true, value: null })
    expect(offered).toEqual([older.workflowId])
    expect((await readCooldown()).rowCount).toBe(1)

    // 无全局 tick 落在冷却期内，到期的老根也不能抢在一直等待的独立根前面。
    tickTime = due
    const independent = await tickTianwenSupervisor({ decide, now: () => tickTime })
    expect(independent).toMatchObject({
      ok: true,
      value: { kind: 'rescued', workflowId: younger.workflowId, status: 'READY' },
    })
    expect(offered).toEqual([older.workflowId, younger.workflowId])
    expect((await readCooldown()).rowCount).toBe(1)
    const done = await tickUntil(
      younger.workflowId,
      younger.worker,
      (r) => r.status === 'DONE',
      25,
      { now: tickTime },
    )
    expect(done.at(-1)?.status).toBe('DONE')
    console.log(
      JSON.stringify({
        fixture: 'root-diagnosis-durable-cooldown-isolated-v2',
        due,
        cooling_root_skipped_after_reconnect: true,
        earlier_root_cooldown_receipts: 1,
        sibling_done_on_first_global_tick_at_expiry: true,
      }),
    )
    // 对同一个实际归档根回放三个输出；每次在真实 PG 事务内观测，随后回滚至同一输入。
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [older.repoId]),
    )
    const frozen = (await fetchPause(older.workflowId)).rows[0]
    const rootChoice = {
      kind: 'business_tradeoff',
      question: '已发布的报表消费者要兼容原 CSV，还是统一迁移 JSON？',
      options: ['保留原 CSV 兼容', '协调下游后迁移 JSON'],
      why_owner_needed: '夹具明确保留该兼容承诺给所有者，项目没有已确认偏好',
    } as const
    const originalTransaction = db.asRole
    const resetArm = new Error('夹具还原精确归档根输入')
    let frozenContext: string | undefined
    const rootOutput = (
      mode:
        | 'technical-defer'
        | 'technical-reobserve'
        | 'technical-escalation'
        | 'owner-only-choice',
    ): TianwenDecision => ({
      recommendation: mode === 'technical-reobserve' ? 'approve' : 'defer',
      operator_summary: mode === 'owner-only-choice' ? rootChoice.question : '根验证暂未取得证据',
      rationale:
        mode === 'owner-only-choice'
          ? rootChoice.why_owner_needed
          : '不改变业务约束，只重读当前证据',
      basis_refs: [
        { kind: 'delegation_policy', id: older.policy.id, version: older.policy.version },
      ],
      assumptions: ['接受已归档子节点的范围与结果'],
      alternatives: mode === 'owner-only-choice' ? [...rootChoice.options] : ['重新验证现有证据'],
      unresolved_conflicts: [],
      missing_authority: mode === 'owner-only-choice' ? [rootChoice.why_owner_needed] : [],
      validation_plan: '保持归档图与当前授权，观察根门决策与实际通知',
      rollback_plan: '不进行任何远端写入',
      supervision_plan: {
        fault_class:
          mode === 'owner-only-choice' ? 'business_or_redline_stop' : 'repeated_ci_failure',
        root_cause_code: 'root.verify.synthetic.same_archived_input',
        diagnosis: '复用这一份归档图和根验证事实',
        recommended_action:
          mode === 'owner-only-choice' || mode === 'technical-escalation'
            ? 'escalate_human'
            : 'reobserve_checks',
        expected_effect: '仅当前证据允许重验，业务兼容选择必须由题目指定的所有者确认',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留原节点与根证据',
        ...(mode === 'owner-only-choice'
          ? { owner_escalation: { ...rootChoice, options: [...rootChoice.options] } }
          : {}),
      },
    })
    const conflictPause = 'INTEGRATION_CONFLICT_NO_PROGRESS: 隔离夹具已持久化的真实合流冲突'
    for (const mode of [
      'technical-defer',
      'technical-reobserve',
      'technical-escalation',
      'owner-only-choice',
      'persisted-conflict-mislabel',
      'stale-locked-cause',
    ] as const) {
      await expect(
        originalTransaction('keel_control', async (c) => {
          const inSameTransaction = <T>(
            role: db.KeelRole,
            work: (client: PoolClient) => Promise<T>,
          ) => {
            if (role !== 'keel_control') throw new Error('该成对根夹具只允许控制事务')
            return work(c)
          }
          const binding = vi.spyOn(db, 'asRole').mockImplementation(inSameTransaction)
          const replacePauseReason = () =>
            c.query('UPDATE managed_workflow SET last_error=$2 WHERE id=$1', [
              older.workflowId,
              conflictPause,
            ])
          try {
            const conflicting = mode === 'persisted-conflict-mislabel'
            if (conflicting) await replacePauseReason()
            const stale = mode === 'stale-locked-cause'
            const modelMode =
              mode === 'persisted-conflict-mislabel' || mode === 'stale-locked-cause'
                ? 'technical-escalation'
                : mode
            const tried = await reconcileStalledRootVerificationWithTianwen(
              {
                decide: async ({ context }) => {
                  const section = context.sections.find(
                    ({ id }) => id === 'root_verification_stall',
                  )
                  if (section === undefined) throw new Error('必须真正接收根验证上下文')
                  if (conflicting) {
                    expect(section.content).toContain('INTEGRATION_CONFLICT_NO_PROGRESS:')
                  } else {
                    frozenContext ??= section.content
                    expect(section.content).toBe(frozenContext)
                  }
                  if (stale) await replacePauseReason()
                  return { ok: true, value: { usage: ZERO_USAGE, output: rootOutput(modelMode) } }
                },
              },
              () => due,
              { repoId: older.repoId },
            )
            if (stale) {
              expect(tried).toBeNull()
              const locked = await c.query<{ status: string; last_error: string }>(
                'SELECT status,last_error FROM managed_workflow WHERE id=$1',
                [older.workflowId],
              )
              expect(locked.rows).toEqual([{ status: 'PAUSED', last_error: conflictPause }])
              console.info(
                JSON.stringify({
                  fixture: 'root-technical-reobserve-locked-cause-changed-v1',
                  result: tried,
                  persisted_status: locked.rows[0]?.status,
                }),
              )
              throw resetArm
            }
            const reobserve = !conflicting && mode !== 'owner-only-choice'
            expect(tried).toMatchObject({
              workflowId: older.workflowId,
              status: reobserve ? 'READY' : 'WAITING_HUMAN',
              action: reobserve ? 'root_strategy_reobserve' : 'root_strategy_escalate_human',
            })
            const create = vi.fn(async (_remote: string, _number: number, body: string) =>
              ok({ id: 8101, body, author: 'fixture-bot', createdAt: due }),
            )
            const drained = await drainIssueWriteback(
              {
                createIssueComment: create,
                closeIssue: async () => {
                  throw new Error('隔离根夹具不得关闭 Issue')
                },
                listIssueComments: async () => ok({ comments: [], truncated: false }),
                issueActor: async () => ok('fixture-bot'),
              },
              due,
              { workflowId: older.workflowId },
            )
            const facts = await c.query<{
              requests: number
              notices: number
              active_nodes: number
            }>(
              `SELECT
              (SELECT count(*)::int FROM managed_decision_request WHERE project_id=$1) AS requests,
              (SELECT count(*)::int FROM issue_delivery
               WHERE managed_workflow_id=$2 AND event_name='waiting_human') AS notices,
              (SELECT count(*)::int FROM managed_workflow_node
               WHERE workflow_id=$2 AND status<>'ARCHIVED') AS active_nodes`,
              [older.repoId, older.workflowId],
            )
            expect(facts.rows).toEqual([
              reobserve
                ? { requests: 0, notices: 0, active_nodes: 0 }
                : { requests: 1, notices: 1, active_nodes: 0 },
            ])
            expect(drained).toBe(reobserve ? 0 : 1)
            expect(create).toHaveBeenCalledTimes(reobserve ? 0 : 1)
            const claimed = await claimManagedWorkflow(due, older.workflowId)
            if (reobserve) {
              expect(claimed?.workflow).toMatchObject({ id: older.workflowId, status: 'RUNNING' })
            } else {
              expect(claimed).toBeNull()
            }
            expect(frozenContext).toBeDefined()
            console.info(
              JSON.stringify({
                fixture: conflicting
                  ? 'root-conflicting-persisted-cause-controls-model-mislabel-v1'
                  : 'same-archived-root-owner-choice-v1',
                condition: mode,
                input_context: conflicting ? null : sha256Text(frozenContext ?? ''),
                input_head: await head(older.repo),
                package_digest: claimed?.workflow.package_digest,
                policy_terms_digest: sha256CanonicalJson(older.policy.rules),
                fixed_clock: due,
                result: tried?.status,
                persisted_request_in_transaction: 0,
                fake_owner_notification_touches: 0,
                archived_graph_preserved: true,
                reclaimed_without_answer: true,
              }),
            )
          } finally {
            binding.mockRestore()
          }
          throw resetArm
        }),
      ).rejects.toBe(resetArm)
      expect((await fetchPause(older.workflowId)).rows[0]).toEqual(frozen)
    }

    const genuineOutreachCount = async () =>
      asOwner((c) =>
        c.query<{ ask_rows: number; writebacks: number }>(
          `SELECT
             (SELECT count(*)::int FROM managed_decision_request WHERE project_id=$1) AS ask_rows,
             (SELECT count(*)::int FROM issue_delivery
              WHERE managed_workflow_id=$2 AND event_name='waiting_human') AS writebacks`,
          [older.repoId, older.workflowId],
        ),
      )
    const beforeAsk = (await genuineOutreachCount()).rows[0]
    const deferred = await tickTianwenSupervisor(
      {
        now: () => due,
        decide: async () => ({
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              recommendation: 'defer',
              operator_summary: 'defer a simulated technical problem',
              rationale: 'not a new business decision',
              basis_refs: [
                { kind: 'delegation_policy', id: older.policy.id, version: older.policy.version },
              ],
              assumptions: ['stay within the existing project scope'],
              alternatives: ['technical repair'],
              unresolved_conflicts: [],
              missing_authority: [],
              validation_plan: 'check whether a genuine actionable request exists',
              rollback_plan: 'no external write',
              supervision_plan: {
                fault_class: 'repeated_ci_failure',
                root_cause_code: 'root.verify.synthetic.technical_wait',
                diagnosis: 'simulated technical problem',
                recommended_action: 'escalate_human',
                guidance: 'wait rather than claim a successful root',
                expected_effect: 'preserve the settled child results',
                rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
                rollback_method: 'retain accepted results',
              },
            } satisfies TianwenDecision,
          },
        }),
      },
      { repoId: older.repoId },
    )
    expect(deferred).toMatchObject({
      ok: true,
      value: {
        kind: 'rescued',
        workflowId: older.workflowId,
        status: 'READY',
        action: 'root_strategy_reobserve',
      },
    })
    expect((await genuineOutreachCount()).rows[0]).toEqual(beforeAsk)
    const current = await claimManagedWorkflow(due, older.workflowId)
    expect(current?.workflow).toMatchObject({ id: older.workflowId, status: 'RUNNING' })
    expect((await genuineOutreachCount()).rows[0]).toEqual(beforeAsk)
    console.log(
      JSON.stringify({
        fixture: 'root-mislabelled-technical-escalation-v2',
        requested_action: 'escalate_human',
        applied_action: deferred.ok ? deferred.value?.action : null,
        result: deferred.ok ? deferred.value?.status : null,
        new_decision_requests: 0,
        new_waiting_human_writebacks: 0,
        reclaimed_for_reverification: current?.workflow.status === 'RUNNING',
      }),
    )
  }, 50_000)

  async function seedStalledRootForDiagnosis(
    now: string,
    ownerDeadline?: string,
    externalIssue?: string,
  ) {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      ...(externalIssue === undefined ? {} : { externalIssue }),
    })
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [seeded.repoId]),
    )
    const policy = await publishHighAutonomyPolicy({
      projectId: seeded.repoId,
      owner: 'synthetic-owner',
      now,
      maxAttempts: 40,
    })
    if (!policy.ok) throw new Error(policy.error.detail)
    const worker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        err(makeError('STAGE_GATE_FAILED', 'synthetic unchanged root integration defect')),
    }
    if (ownerDeadline !== undefined) {
      const materialized = await tickUntil(
        seeded.workflowId,
        worker,
        (r) => r.action === 'materialized',
        12,
        { now },
      )
      expect(materialized.at(-1)?.action).toBe('materialized')
      const ticket = await nodeRow(seeded.workflowId, 'ticket-1')
      const configured = await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('owner_hard_deadline_at',$2::text)
           WHERE id=$1 AND status='READY'`,
          [ticket.ticket_task_id, ownerDeadline],
        ),
      )
      expect(configured.rowCount).toBe(1)
    }
    const paused = await tickUntil(seeded.workflowId, worker, (r) => r.status === 'PAUSED', 25, {
      now,
    })
    expect(paused.at(-1)?.error).toContain('ROOT_VERIFY_NO_PROGRESS:')
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.nodes.every(({ status }) => status === 'ARCHIVED')).toBe(true)
    if (ownerDeadline !== undefined) {
      const usage = await asRole('keel_control', (c) =>
        readRootWorkflowBudgetUsageInTx(c, { workflowId: seeded.workflowId, now }),
      )
      expect(usage.ownerHardDeadlineAt).toBe(ownerDeadline)
    }
    const decision = {
      recommendation: 'approve',
      operator_summary: '重读当前归档根验收证据',
      rationale: '在原有授权范围内读取当前验收结果',
      basis_refs: [
        { kind: 'delegation_policy', id: policy.value.id, version: policy.value.version },
      ],
      assumptions: ['不改变业务范围'],
      alternatives: ['保留当前暂停'],
      unresolved_conflicts: [],
      missing_authority: [],
      validation_plan: '重新读取根门证据',
      rollback_plan: '保留现有归档',
    } satisfies TianwenDecision
    return { ...seeded, worker, decision }
  }

  async function stalledRootFacts(workflowId: string) {
    const row = await asOwner((c) =>
      c.query<{
        status: string
        last_error: string
        graph: number
        updated_at: string
        pauses: number
        strategies: number
        cooldowns: number
        writebacks: number
      }>(
        `SELECT status, last_error, current_graph_version AS graph, updated_at::text,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowStatusChanged' AND e.payload->>'to'='PAUSED') AS pauses,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowRootStrategySwitched') AS strategies,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowRootDiagnosisDeferred') AS cooldowns,
          (SELECT count(*)::int FROM issue_delivery i WHERE i.managed_workflow_id=w.id) AS writebacks
         FROM managed_workflow w WHERE id=$1`,
        [workflowId],
      ),
    )
    const facts = row.rows[0]
    if (facts === undefined) throw new Error('缺少根工作流事实')
    return facts
  }

  async function returnToSameRootPause(
    root: Awaited<ReturnType<typeof seedStalledRootForDiagnosis>>,
    before: Awaited<ReturnType<typeof stalledRootFacts>>,
    now: string,
  ) {
    expect(await retryManagedWorkflow(root.workflowId, undefined, { now })).toMatchObject({
      ok: true,
      value: { status: 'READY', retriedNodes: [] },
    })
    const repaused = await tickManagedWorkflow(root.worker, root.workflowId, { now })
    expect(repaused).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', error: before.last_error },
    })
    // 真实重试与再次暂停已完成，只固定时钟字段，模拟两次状态提交具有同一 PG 时间戳。
    await asOwner((c) =>
      c.query('UPDATE managed_workflow SET updated_at=$2::timestamptz WHERE id=$1', [
        root.workflowId,
        before.updated_at,
      ]),
    )
    expect(await stalledRootFacts(root.workflowId)).toMatchObject({
      status: 'PAUSED',
      last_error: before.last_error,
      graph: before.graph,
      updated_at: before.updated_at,
      pauses: before.pauses + 1,
    })
  }

  it.each(['成功建议', '失败冷却'] as const)(
    '#594 同时钟再次暂停不消费旧根诊断：%s',
    async (outcome) => {
      const now = new Date().toISOString()
      const root = await seedStalledRootForDiagnosis(now)
      const before = await stalledRootFacts(root.workflowId)
      const decide = vi.fn<NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']>>(
        async ({ context }) => {
          expect(context.sections.map(({ id }) => id)).toContain('root_verification_stall')
          await returnToSameRootPause(root, before, now)
          return outcome === '成功建议'
            ? { ok: true, value: { output: root.decision, usage: ZERO_USAGE } }
            : {
                ok: false,
                error: makeError('HARNESS_UNAVAILABLE', 'synthetic old root diagnosis failed'),
                usage: ZERO_USAGE,
              }
        },
      )
      const scope = { repoId: root.repoId }
      expect(await tickTianwenSupervisor({ decide, now: () => now }, scope)).toEqual(ok(null))
      expect(decide).toHaveBeenCalledTimes(1)
      expect(await stalledRootFacts(root.workflowId)).toMatchObject({
        status: 'PAUSED',
        pauses: before.pauses + 1,
        strategies: before.strategies,
        cooldowns: before.cooldowns,
      })
      expect(
        await tickTianwenSupervisor(
          {
            now: () => now,
            decide: async () => ({ ok: true, value: { output: root.decision, usage: ZERO_USAGE } }),
          },
          scope,
        ),
      ).toMatchObject({
        ok: true,
        value: { status: 'READY', action: 'root_strategy_reobserve' },
      })
      expect((await stalledRootFacts(root.workflowId)).strategies).toBe(before.strategies + 1)
    },
  )

  it('#594 同时钟再次暂停不继承前次根诊断冷却', async () => {
    const now = new Date().toISOString()
    const root = await seedStalledRootForDiagnosis(now)
    const before = await stalledRootFacts(root.workflowId)
    const scope = { repoId: root.repoId }
    expect(
      await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'synthetic failure from the first pause'),
            usage: ZERO_USAGE,
          }),
        },
        scope,
      ),
    ).toMatchObject({ ok: true, value: { status: 'PAUSED', kind: 'cooldown' } })
    expect((await stalledRootFacts(root.workflowId)).cooldowns).toBe(before.cooldowns + 1)
    await returnToSameRootPause(root, before, now)
    expect(
      await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({ ok: true, value: { output: root.decision, usage: ZERO_USAGE } }),
        },
        scope,
      ),
    ).toMatchObject({
      ok: true,
      value: { status: 'READY', action: 'root_strategy_reobserve' },
    })
    expect(await stalledRootFacts(root.workflowId)).toMatchObject({
      pauses: before.pauses + 1,
      strategies: before.strategies + 1,
      cooldowns: before.cooldowns + 1,
    })
  })

  it.each([-1, 0])('#594 根诊断接纳使用最新所有者截止时间（差值 %i ms）', async (offset) => {
    const dispatchAt = new Date().toISOString()
    const deadline = new Date(Date.parse(dispatchAt) + 5 * 60_000).toISOString()
    const root = await seedStalledRootForDiagnosis(dispatchAt, deadline)
    const before = await stalledRootFacts(root.workflowId)
    let now = dispatchAt
    const returnAt = new Date(Date.parse(deadline) + offset).toISOString()
    const decide = vi.fn<NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']>>(
      async ({ context }) => {
        expect(context.sections.map(({ id }) => id)).toContain('root_verification_stall')
        now = returnAt
        return { ok: true, value: { output: root.decision, usage: ZERO_USAGE } }
      },
    )
    const result = await tickTianwenSupervisor({ decide, now: () => now }, { repoId: root.repoId })
    expect(decide).toHaveBeenCalledTimes(1)
    const after = await stalledRootFacts(root.workflowId)
    if (offset === 0) {
      expect(result).toEqual(ok(null))
      expect(after).toEqual(before)
      expect(
        await tickTianwenSupervisor({ decide, now: () => now }, { repoId: root.repoId }),
      ).toEqual(ok(null))
      expect(decide).toHaveBeenCalledTimes(1)
    } else {
      expect(result).toMatchObject({
        ok: true,
        value: { status: 'READY', action: 'root_strategy_reobserve' },
      })
      expect(after).toMatchObject({ strategies: before.strategies + 1, status: 'READY' })
      expect(new Date(after.updated_at).toISOString()).toBe(returnAt)
    }
  })

  it('#547 全归档暂停单显式与无人恢复、并发重试幂等、外部动作零重复及安全护栏', async () => {
    const now = '2026-12-10T12:00:00.000Z'

    // 路径 A：pr_ready 全归档且已执行 1 次 push_and_pr 外部动作，显式并发 retry 不重复执行外部动作并检验所有护栏
    const seededPr = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#5477',
    })
    const baseDeliveryPol = fixtureDeliveryPolicy(seededPr.repoId)
    expect(await recordDelegationPolicy(baseDeliveryPol)).toMatchObject({
      ok: true,
    })
    const prStageWorker = obligationVerifyingWorker(
      workerWith(async (input) => {
        const result = await happyWorker().run(input)
        if (!result.ok) throw new Error(result.error.detail)
        const output = { ...result.value.output } as Record<string, unknown>
        delete output.requested_action
        return output
      }),
    )
    await tickUntil(seededPr.workflowId, prStageWorker, (r) => r.status === 'WAITING_GATEWAY', 20, {
      now,
    })
    const prNode = await nodeRow(seededPr.workflowId, 'ticket-1')
    const prWorktree = join(seededPr.worktreeRoot, `${seededPr.workflowId.slice(0, 8)}-ticket-1`)
    const prHead = await head(prWorktree)
    const prBranch = await git(prWorktree, 'branch', '--show-current')
    const prUrl = 'https://example.test/pull/5477'
    let prCreateCount = 0
    const actionRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          prCreateCount += 1
          return ok({ number: 5477, url: prUrl, created: true })
        },
      },
    })
    expect(actionRes).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    expect(prCreateCount).toBe(1)

    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/widget',
            prUrl,
            prState: 'open',
            headBranch: prBranch,
            baseBranch: 'main',
            headSha: prHead,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'success',
                externalId: 'ok-5477',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })

    let failPrRoot = true
    const prPullRequests: NonNullable<ManagedWorkflowWorker['pullRequests']> = {
      async getPullRequest(input) {
        return ok({
          number: input.number,
          url: prUrl,
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headBranch: prBranch,
          baseBranch: 'main',
          headSha: prHead,
        })
      },
    }
    const prFullWorker: ManagedWorkflowWorker = {
      ...prStageWorker,
      pullRequests: prPullRequests,
      verifyRootIntegration: async () =>
        failPrRoot
          ? err(makeError('HARNESS_UNAVAILABLE', 'initial transient pr check outage'))
          : ok(undefined),
    }

    // 推动 ticket-1 真实经过 land/archive 并因暂态根门故障停入 PAUSED，随后验证手动暂停/安全拦截/超预算护栏
    const archivedPrTick = await tickManagedWorkflow(prFullWorker, seededPr.workflowId, { now })
    expect(archivedPrTick).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'PAUSED', action: 'root_verify_backoff' },
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='PAUSED', lease_token=NULL, lease_until=NULL, last_error='MANUALLY_PAUSED: operator hold' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    // 护栏 1：手动暂停禁止 retry
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 护栏 2：TEST_WEAKENING_DETECTED 等安全拦截禁止 retry
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET last_error='TEST_WEAKENING_DETECTED: assertions removed' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 护栏 3：超出所有者真实 max_attempts 硬预算禁止 retry（必须包含 root execution attempt 规则并高于已用 attempts）
    expect(
      await revokeDelegationPolicy(baseDeliveryPol.id, 'owner', 'replace with capped', now),
    ).toMatchObject({ ok: true })
    const budgetCapPolicy: DelegationPolicyVersion = {
      ...baseDeliveryPol,
      id: randomUUID(),
      policy_id: 'cap-547',
      version: 2,
      valid_from: now,
      approved_at: now,
      created_at: now,
      rules: [
        {
          id: 'cap-root-exec',
          decision_kinds: ['recovery', 'budget', 'approval'],
          actions: ['*'],
          resource_selectors: ['*'],
          environments: ['local', 'test', 'production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local', 'test', 'production'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: { max_attempts: 1 },
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
    }
    expect(await recordDelegationPolicy(budgetCapPolicy)).toMatchObject({ ok: true })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET last_error='ROOT_DELTA_REPAIR_LIMIT: capped' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 放宽预算后并发显式 retry：仅一个成功重置根门（retriedNodes: []），另一个返回 CONFLICT，外部动作零重复
    const liftedPolicy: DelegationPolicyVersion = {
      ...budgetCapPolicy,
      id: randomUUID(),
      policy_id: 'cap-547',
      version: 3,
      supersedes_id: budgetCapPolicy.id,
      rules: [{ ...budgetCapPolicy.rules[0]!, budget_limits: { max_attempts: 20 } }],
    }
    expect(await recordDelegationPolicy(liftedPolicy)).toMatchObject({ ok: true })

    const [r1, r2] = await Promise.all([
      retryManagedWorkflow(seededPr.workflowId, undefined, { now }),
      retryManagedWorkflow(seededPr.workflowId, undefined, { now }),
    ])
    const successes = [r1, r2].filter((r) => r.ok)
    const conflicts = [r1, r2].filter((r) => !r.ok)
    expect(successes).toHaveLength(1)
    expect(conflicts).toHaveLength(1)
    expect(successes[0]).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'READY', retriedNodes: [] },
    })

    failPrRoot = false
    const prPassWorker: ManagedWorkflowWorker = {
      ...prFullWorker,
      verifyRootIntegration: async () => ok(undefined),
    }
    const prDoneTick = await tickManagedWorkflow(prPassWorker, undefined, {
      inlineTicket: false,
      now,
    })
    expect(prDoneTick).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'DONE' },
    })
    const outboxCount = await asRole('keel_control', async (c) => {
      const r = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=$1`,
        [prNode.ticket_task_id],
      )
      return r.rows[0]?.cnt ?? 0
    })
    expect(outboxCount).toBe(1)
    expect(prCreateCount).toBe(1)

    // 路径 B：切到 high_autonomy 后，全归档滞留单（ROOT_DELTA_REPAIR_LIMIT）由天问 Step A2 自动唤醒并收敛 DONE
    const seededHighAuto = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5478',
    })
    let repairFailCount = 0
    const repairWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        repairFailCount += 1
        return repairFailCount <= 4
          ? err(makeError('STAGE_GATE_FAILED', `distinct defect ${repairFailCount}`))
          : ok(undefined)
      },
    }
    const pausedRoot = await tickUntil(
      seededHighAuto.workflowId,
      repairWorker,
      (r) => r.status === 'PAUSED',
      50,
      { now },
    )
    expect(pausedRoot.at(-1)?.status).toBe('PAUSED')
    await asOwner(async (c) => {
      await c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [
        seededHighAuto.repoId,
      ])
      await c.query(
        `UPDATE managed_workflow
         SET last_error='ROOT_DELTA_REPAIR_LIMIT: 已达根集成最小返工上限（3/3）'
         WHERE id=$1`,
        [seededHighAuto.workflowId],
      )
    })

    const autoResumed = await tickTianwenSupervisor({}, { repoId: seededHighAuto.repoId })
    expect(autoResumed).toMatchObject({
      ok: true,
      value: {
        kind: 'deterministic_recovery',
        workflowId: seededHighAuto.workflowId,
        action: 'root_gate_auto_resumed',
        status: 'READY',
      },
    })
    const resumedDone = await tickManagedWorkflow(repairWorker, undefined, {
      inlineTicket: false,
      now,
    })
    expect(resumedDone).toMatchObject({
      ok: true,
      value: { workflowId: seededHighAuto.workflowId, status: 'DONE' },
    })
  }, 60_000)

  it('#593 全归档根级真实业务升级绑定根 DecisionRequest、单次触达、无答禁绕开且答后重验或取消', async () => {
    const now = '2026-12-11T10:00:00.000Z'
    const root1 = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-esc#5931')
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [root1.repoId]),
    )

    const ownerEscalationDecision: TianwenDecision = {
      ...root1.decision,
      recommendation: 'defer',
      operator_summary: '根交付前需由所有者确认报表兼容格式',
      rationale: '当前没有项目授权默认值，必须由所有者二选一',
      alternatives: ['保留 CSV 兼容层', '全量切换 JSON 输出'],
      missing_authority: ['未授权变更既有报表消费契约'],
      supervision_plan: {
        fault_class: 'business_or_redline_stop',
        root_cause_code: 'root.verify.owner_contract_choice',
        diagnosis: '全归档根验证命中真实外部契约选择',
        recommended_action: 'escalate_human',
        expected_effect: '绑定根 DecisionRequest 并等待所有者明确选择',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留当前归档提交',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '全归档根交付保留 CSV 兼容还是切换 JSON？',
          options: ['保留 CSV 兼容', '全量切换 JSON'],
          why_owner_needed: '跨下游契约破坏需所有者确认',
        },
      },
    }

    const escalated = await tickTianwenSupervisor(
      {
        now: () => now,
        decide: async () => ({
          ok: true,
          value: { output: ownerEscalationDecision, usage: ZERO_USAGE },
        }),
      },
      { repoId: root1.repoId },
    )
    expect(escalated).toMatchObject({
      ok: true,
      value: { workflowId: root1.workflowId, action: 'root_strategy_escalate_human' },
    })

    const afterEscalation = await asOwner(async (c) => ({
      wf: (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          root1.workflowId,
        ])
      ).rows[0],
      reqs: (
        await c.query<{
          id: string
          revision: number
          status: string
          managed_ticket_task_id: string | null
          node_id: string | null
          question: string
        }>(
          'SELECT id, revision, status, managed_ticket_task_id, node_id, question FROM managed_decision_request WHERE project_id=$1 ORDER BY created_at',
          [root1.repoId],
        )
      ).rows,
    }))
    expect(afterEscalation.wf?.status).toBe('WAITING_HUMAN')
    expect(afterEscalation.reqs).toEqual([
      expect.objectContaining({
        revision: 1,
        status: 'WAITING_HUMAN',
        managed_ticket_task_id: null,
        node_id: `root:${root1.workflowId}`,
        question: '全归档根交付保留 CSV 兼容还是切换 JSON？',
      }),
    ])
    const firstRootReq = afterEscalation.reqs[0]
    if (firstRootReq === undefined) throw new Error('missing root decision request')
    const req1Id = firstRootReq.id

    const ownerComments: string[] = []
    const issueGw = {
      createIssueComment: async (_remote: string, _num: number, body: string) => {
        ownerComments.push(body)
        return ok({ id: ownerComments.length + 100, body, author: 'keel-bot', createdAt: now })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    }
    expect(
      await drainIssueWriteback(issueGw, now, { workflowId: root1.workflowId }),
    ).toBeGreaterThanOrEqual(1)
    expect(await drainIssueWriteback(issueGw, now, { workflowId: root1.workflowId })).toBe(0)
    const rootWaitingComments = ownerComments.filter((body) => body.includes(req1Id))
    expect(rootWaitingComments).toHaveLength(1)
    expect(rootWaitingComments[0]).toContain('全归档根交付保留 CSV 兼容还是切换 JSON？')

    // 未答复前，worklfow 调度的 tick 严禁重新认领或绕开 root_verify
    let blockedVerifyCalls = 0
    const verifyRootHook = async () => {
      blockedVerifyCalls += 1
      return ok(undefined)
    }
    const blockedPassWorker: ManagedWorkflowWorker = {
      ...root1.worker,
      verifyRootIntegration: verifyRootHook,
    }
    const blockedTick = await tickManagedWorkflow(blockedPassWorker, root1.workflowId, {
      inlineTicket: false,
      now,
    })
    expect(blockedTick).toEqual(ok(null))
    expect(blockedVerifyCalls).toBe(0)

    // 直接调用 reconcileWorkflowRootDelivery (含 deferPassedSettlement: true) 也不得绕过未决根决策
    const syntheticClaimWf = (
      await asOwner((c) =>
        c.query('SELECT * FROM managed_workflow WHERE id=$1', [root1.workflowId]),
      )
    ).rows[0]
    if (syntheticClaimWf === undefined) throw new Error('missing workflow row for direct claim')
    const directReconcile = await reconcileWorkflowRootDelivery(
      { workflow: syntheticClaimWf as never, token: randomUUID(), attempt: 1 },
      fixtureRoutePackage({ completionTarget: 'branch_ready' }),
      {
        deferPassedSettlement: true,
        verifyRootIntegration: verifyRootHook,
        now,
      },
    )
    expect(directReconcile).toEqual(
      ok({
        kind: 'blocked',
        code: 'ROOT_DECISION_PENDING',
        detail: expect.stringContaining('根级人工决策尚未答复'),
      }),
    )
    expect(blockedVerifyCalls).toBe(0)

    // 错误 revision 必败 NOT_FOUND
    const wrongRev = await answerManagedTicketDecision(req1Id, 99, 'option-1', now)
    expect(wrongRev).toMatchObject({ ok: false, error: { kind: 'NOT_FOUND' } })

    // 正确 revision 答复 option-1 恢复 READY，随后重新执行 verifyRootIntegration 并归档 DONE
    const answered = await answerManagedTicketDecision(req1Id, 1, 'option-1', now)
    expect(answered.ok).toBe(true)
    const resumedWf = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        root1.workflowId,
      ]),
    )
    expect(resumedWf.rows[0]?.status).toBe('READY')

    const doneSeq = await tickUntil(
      root1.workflowId,
      blockedPassWorker,
      (r) => r.status === 'DONE',
      10,
      { now },
    )
    expect(doneSeq.at(-1)?.status).toBe('DONE')
    expect(blockedVerifyCalls).toBe(1)

    // 负向对照：第二个全归档根的 owner_escalation.options 自带「停止/取消」选项 -> 自动归类 stop_and_wait，答复 option-2 直接 CANCELLED
    const root2 = await seedStalledRootForDiagnosis(now)
    const root2Decision: TianwenDecision = {
      ...ownerEscalationDecision,
      basis_refs: root2.decision.basis_refs,
      supervision_plan: {
        fault_class: 'business_or_redline_stop',
        root_cause_code: 'root.verify.owner_contract_choice',
        diagnosis: '全归档根验证命中真实外部契约选择',
        recommended_action: 'escalate_human',
        expected_effect: '绑定根 DecisionRequest 并等待所有者明确选择',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留当前归档提交',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '全归档根交付保留 CSV 兼容还是取消本次交付？',
          options: ['继续验证根交付', '停止并取消本次交付'],
          why_owner_needed: '跨下游契约破坏需所有者确认',
        },
      },
    }
    const esc2 = await tickTianwenSupervisor(
      {
        now: () => now,
        decide: async () => ({
          ok: true,
          value: {
            output: root2Decision,
            usage: ZERO_USAGE,
          },
        }),
      },
      { repoId: root2.repoId },
    )
    expect(esc2.ok).toBe(true)
    const req2 = await asOwner((c) =>
      c.query<{ id: string }>(
        "SELECT id FROM managed_decision_request WHERE project_id=$1 AND managed_ticket_task_id IS NULL AND status='WAITING_HUMAN'",
        [root2.repoId],
      ),
    )
    expect(req2.rows).toHaveLength(1)
    const secondRootReq = req2.rows[0]
    if (secondRootReq === undefined) throw new Error('missing second root decision request')
    const stopped = await answerManagedTicketDecision(secondRootReq.id, 1, 'option-2', now)
    expect(stopped.ok).toBe(true)
    const cancelledWf = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        root2.workflowId,
      ]),
    )
    expect(cancelledWf.rows[0]?.status).toBe('CANCELLED')
  }, 60_000)

  it('#594 全归档根诊断覆盖冲突与暂障前缀、策略切换上限 FAILED 与预算撤销跳过不阻断兄弟根', async () => {
    const now = '2026-12-12T10:00:00.000Z'
    const conflictRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5941')
    const infraRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5942')
    const exhaustedRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5943')
    const siblingRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5944')

    const conflictPolId = await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow SET last_error='INTEGRATION_CONFLICT_NO_PROGRESS: sync conflict', updated_at='2026-12-12T09:50:00.000Z' WHERE id=$1`,
        [conflictRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET last_error='ROOT_VERIFY_INFRA_EXHAUSTED: transient exhausted', updated_at='2026-12-12T09:51:00.000Z' WHERE id=$1`,
        [infraRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET last_error='ROOT_VERIFY_NO_PROGRESS: strategy max hit', updated_at='2026-12-12T09:52:00.000Z' WHERE id=$1`,
        [exhaustedRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET updated_at='2026-12-12T09:55:00.000Z' WHERE id=$1`,
        [siblingRoot.workflowId],
      )
      for (let i = 0; i < 4; i += 1) {
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id, type, payload, occurred_at)
           VALUES($1, 'ManagedWorkflowRootStrategySwitched', '{"action":"reobserve_checks"}'::jsonb, $2)`,
          [exhaustedRoot.workflowId, now],
        )
      }
      const [conflictPol] = (
        await c.query<{ id: string }>(
          'SELECT id FROM managed_delegation_policy WHERE project_id=$1 AND revoked_at IS NULL LIMIT 1',
          [conflictRoot.repoId],
        )
      ).rows
      return conflictPol?.id ?? null
    })
    if (conflictPolId !== null) {
      await revokeDelegationPolicy(conflictPolId, 'owner-test', 'revoked root conflict', now)
    }

    // 1. 被撤权的 conflictRoot 跳过，infraRoot 冷却失败写持久退避事件
    let failedFirst = true
    const seenIds: string[] = []
    const res1 = await tickTianwenSupervisor({
      now: () => now,
      decide: async ({ context }) => {
        const sec = context.sections.find(({ id }) => id === 'root_verification_stall')
        const parsed = JSON.parse(sec?.content ?? '{}') as { workflow_id?: string }
        if (parsed.workflow_id) seenIds.push(parsed.workflow_id)
        if (failedFirst) {
          failedFirst = false
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'transient diagnosis failure on infraRoot'),
            usage: ZERO_USAGE,
          }
        }
        return { ok: true, value: { output: siblingRoot.decision, usage: ZERO_USAGE } }
      },
    })
    expect(res1).toMatchObject({
      ok: true,
      value: { kind: 'cooldown', workflowId: infraRoot.workflowId, status: 'PAUSED' },
    })
    expect(seenIds).not.toContain(conflictRoot.workflowId)

    // 2. 达到 MAX_ROOT_STRATEGY_SWITCHES (4) 的 exhaustedRoot 按预期终结为 FAILED (ROOT_VERIFY_STALLED_EXHAUSTED)
    const res2 = await tickTianwenSupervisor({
      now: () => now,
      decide: async () => ({
        ok: true,
        value: { output: siblingRoot.decision, usage: ZERO_USAGE },
      }),
    })
    expect(res2).toMatchObject({
      ok: true,
      value: {
        kind: 'escalated',
        workflowId: exhaustedRoot.workflowId,
        status: 'FAILED',
        action: 'root_strategy_exhausted',
      },
    })

    // 3. infraRoot 在冷却期内且 exhaustedRoot 已 FAILED，独立健康 siblingRoot 在下次扫描直接被救回 READY
    const res3 = await tickTianwenSupervisor({
      now: () => now,
      decide: async ({ context }) => {
        const sec = context.sections.find(({ id }) => id === 'root_verification_stall')
        const parsed = JSON.parse(sec?.content ?? '{}') as { workflow_id?: string }
        expect(parsed.workflow_id).toBe(siblingRoot.workflowId)
        return { ok: true, value: { output: siblingRoot.decision, usage: ZERO_USAGE } }
      },
    })
    expect(res3).toMatchObject({
      ok: true,
      value: { kind: 'rescued', workflowId: siblingRoot.workflowId, status: 'READY' },
    })
  }, 60_000)

  it('#593 根级停止与标准取消共享终态、锁序、归档与幂等', async () => {
    const now = '2026-12-11T10:00:00.000Z'
    const cases = [
      { action: 'owner-stop', issue: 'fixtures/root-stop#6171' },
      { action: 'normal-cancel', issue: 'fixtures/root-stop#6172' },
    ] as const
    const databaseUrl = process.env.KEEL_DATABASE_URL
    const baseUrl = process.env.KEEL_TEST_BASE_DATABASE_URL
    const poolId = process.env.VITEST_POOL_ID
    const runPid = process.env[RUN_PID_ENV]
    if (
      databaseUrl === undefined ||
      baseUrl === undefined ||
      poolId === undefined ||
      runPid === undefined ||
      databaseUrl !== workerDatabaseUrl(baseUrl, poolId, runPid)
    ) {
      throw new Error('CLI fixture 必须使用本次 Vitest worker 的隔离数据库')
    }
    async function invokeCli(args: readonly string[]): Promise<unknown> {
      const executed = await run(
        'node',
        ['--import', 'tsx', 'src/cli/index.ts', 'managed', ...args],
        {
          cwd: process.cwd(),
          timeout: 30_000,
          encoding: 'utf8',
          env: {
            HOME: process.env.HOME ?? '',
            KEEL_HOME: process.env.KEEL_HOME ?? '',
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            TMPDIR: tmpdir(),
            KEEL_DATABASE_URL: databaseUrl,
            ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
            ...(process.env.PGUSER === undefined ? {} : { PGUSER: process.env.PGUSER }),
          },
        },
      )
      expect(executed.stderr).toBe('')
      return JSON.parse(executed.stdout)
    }
    async function facts(workflowId: string) {
      const row = await asOwner((c) =>
        c.query<{
          status: string
          graph: number
          lease_cleared: boolean
          active_claims: number
          released_claims: number
          pending_notices: number
          cancelled_outbox: number
          normal_cancel_event: number
          archived: number
          archived_claims: number
          archive_evidence: string[][]
        }>(
          `SELECT status, current_graph_version AS graph, lease_token IS NULL AS lease_cleared,
           (SELECT count(*)::int FROM managed_issue_claim q WHERE q.owner_id=w.id
              AND q.owner_kind='managed_workflow' AND q.status='ACTIVE') AS active_claims,
           (SELECT count(*)::int FROM managed_issue_claim q WHERE q.owner_id=w.id
              AND q.owner_kind='managed_workflow' AND q.status='RELEASED') AS released_claims,
           (SELECT count(*)::int FROM issue_delivery d WHERE d.managed_workflow_id=w.id
              AND d.event_name='waiting_human' AND d.delivered_at IS NULL) AS pending_notices,
           (SELECT count(*)::int FROM issue_delivery d WHERE d.managed_workflow_id=w.id
              AND d.event_name='cancelled') AS cancelled_outbox,
           (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
              AND e.type='ManagedWorkflowCancelled') AS normal_cancel_event,
           (SELECT count(*)::int FROM managed_workflow_node n WHERE n.workflow_id=w.id
              AND n.graph_version=w.current_graph_version AND n.status='ARCHIVED') AS archived,
           (SELECT count(*)::int FROM managed_issue_claim q
              JOIN managed_workflow_node n ON n.id=q.owner_id
              WHERE q.owner_kind='managed_node' AND q.status='ACTIVE'
              AND n.workflow_id=w.id AND n.graph_version=w.current_graph_version
              AND n.status='ARCHIVED') AS archived_claims,
           (SELECT COALESCE(jsonb_agg(jsonb_build_array(e.node_id,e.evidence_digest) ORDER BY e.id),'[]')
              FROM managed_workflow_evidence e WHERE e.workflow_id=w.id
              AND e.stage='archive' AND e.status='VALID') AS archive_evidence
           FROM managed_workflow w WHERE w.id=$1`,
          [workflowId],
        ),
      )
      if (row.rows[0] === undefined) throw new Error('missing fixture workflow')
      return row.rows[0]
    }
    for (const pick of cases) {
      const root = await seedStalledRootForDiagnosis(now, undefined, pick.issue)
      const archive = await getManagedWorkflowProjection(root.workflowId)
      if (!archive.ok) throw new Error(archive.error.detail)
      const archivedNode = archive.value.nodes.find((node) => node.status === 'ARCHIVED')
      if (archivedNode === undefined) throw new Error('missing archived fixture')
      await asOwner((c) =>
        c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [root.repoId]),
      )
      const archivedClaim = await asRole('keel_control', (c) =>
        claimIssue(c, {
          repo_id: root.repoId,
          issue_ref:
            pick.action === 'owner-stop' ? 'fixtures/root-stop#6181' : 'fixtures/root-stop#6182',
          owner_kind: 'managed_node',
          owner_id: archivedNode.id,
        }),
      )
      expect(archivedClaim).toEqual(ok(true))
      const response: TianwenDecision = {
        ...root.decision,
        recommendation: 'defer',
        operator_summary: '需要本地夹具所有者决定是否继续验收',
        rationale: '当前没有业务约定的默认答案',
        alternatives: ['继续验证根交付', '停止并取消本次交付'],
        missing_authority: ['不能替所有者停止或继续本次交付'],
        supervision_plan: {
          fault_class: 'business_or_redline_stop',
          root_cause_code: 'root.verify.owner_contract_choice',
          diagnosis: '全归档根验证命中真实外部契约选择',
          recommended_action: 'escalate_human',
          expected_effect: '等待当前根决策的明确选择',
          rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
          rollback_method: '保留当前归档提交',
          owner_escalation: {
            kind: 'business_tradeoff',
            question: '继续验证根交付还是取消本次交付？',
            options: ['继续验证根交付', '停止并取消本次交付'],
            why_owner_needed: '需要所有者选择是否继续本次交付',
          },
        },
      }
      const escalated = await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({ ok: true, value: { output: response, usage: ZERO_USAGE } }),
        },
        { repoId: root.repoId },
      )
      expect(escalated).toMatchObject({
        ok: true,
        value: { workflowId: root.workflowId, status: 'WAITING_HUMAN' },
      })
      const before = await facts(root.workflowId)
      expect(before).toMatchObject({
        status: 'WAITING_HUMAN',
        active_claims: 1,
        released_claims: 0,
        pending_notices: 1,
        cancelled_outbox: 0,
        normal_cancel_event: 0,
        archived_claims: 1,
      })
      expect(before.archived).toBeGreaterThan(0)
      expect(before.archive_evidence.length).toBeGreaterThan(0)
      const cancelArgs = [
        'workflow-cancel',
        '--workflow',
        root.workflowId,
        '--graph-version',
        String(before.graph),
        '--reason',
        'fixture owner explicitly stops this delivery',
      ]
      if (pick.action === 'owner-stop') {
        const selected = await asOwner((c) =>
          c.query<{ id: string; revision: number }>(
            `SELECT id, revision FROM managed_decision_request
              WHERE project_id=$1 AND managed_ticket_task_id IS NULL
              AND node_id=$2 AND status='WAITING_HUMAN'`,
            [root.repoId, `root:${root.workflowId}`],
          ),
        )
        expect(selected.rowCount).toBe(1)
        const request = selected.rows[0]
        if (request === undefined) throw new Error('missing root request')
        const answerArgs = [
          'ticket-answer',
          request.id,
          '--revision',
          String(request.revision),
          '--option',
          'option-2',
        ]
        const blocker = await getPool().connect()
        let answer: Promise<unknown> | undefined
        try {
          await blocker.query('BEGIN')
          await blocker.query('SELECT id FROM managed_workflow WHERE id=$1 FOR UPDATE', [
            root.workflowId,
          ])
          answer = invokeCli(answerArgs)
          // 等待观察期间即登记 rejection handler，随后仍由下面的断言接收原结果。
          void answer.catch(() => {})
          await expect
            .poll(
              async () => {
                await blocker.query('SELECT pg_stat_clear_snapshot()')
                return (
                  await blocker.query(
                    `SELECT pid FROM pg_stat_activity
                 WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
                   AND query LIKE '%FROM managed_workflow WHERE id=%FOR UPDATE%'`,
                  )
                ).rowCount
              },
              { timeout: 15_000 },
            )
            .toBe(1)
          await expect(
            asOwnerTx((c) =>
              c.query(
                'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE NOWAIT',
                [request.id, request.revision],
              ),
            ),
          ).rejects.toMatchObject({ code: '55P03' })
          await expect(invokeCli(cancelArgs)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining('流程正在被其他控制操作推进'),
          })
          expect(await facts(root.workflowId)).toEqual(before)
        } finally {
          try {
            await blocker.query('ROLLBACK')
          } finally {
            blocker.release()
          }
        }
        if (answer === undefined) throw new Error('missing owner CLI process')
        expect(await answer).toMatchObject({
          taskStatus: 'CANCELLED',
          resolution: { answer_option_id: 'option-2' },
        })
        await expect(invokeCli(answerArgs)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('不可人工答复'),
        })
      } else {
        expect(await invokeCli(cancelArgs)).toMatchObject({ status: 'CANCELLED' })
      }
      expect(await tickManagedWorkflow(root.worker, root.workflowId, { now })).toEqual(ok(null))
      const settled = await facts(root.workflowId)
      // 普通入口对自己或根决策已完成的取消都只返回原回执，不重复释放或回写。
      expect(await invokeCli(cancelArgs)).toMatchObject({
        status: 'CANCELLED',
        cancelledTaskIds: [],
        releasedClaimIds: [expect.any(String)],
        blockedOutboxIds: [],
      })
      const after = await facts(root.workflowId)
      expect(after).toEqual(settled)
      expect(after).toMatchObject({
        status: 'CANCELLED',
        lease_cleared: true,
        archived: before.archived,
        archived_claims: before.archived_claims,
        archive_evidence: before.archive_evidence,
        active_claims: 0,
        released_claims: 1,
        cancelled_outbox: 1,
        normal_cancel_event: 1,
        pending_notices: pick.action === 'owner-stop' ? 0 : before.pending_notices,
      })
      console.log(
        JSON.stringify({
          fixture: pick.action,
          before: { ...before, archive_evidence: before.archive_evidence.length },
          after: { ...after, archive_evidence: after.archive_evidence.length },
          next_tick: 'none',
          dedup: 'unchanged',
          locked_order:
            pick.action === 'owner-stop'
              ? 'decision-held-before-workflow; ordinary NOWAIT'
              : 'standard',
        }),
      )
    }
  }, 70_000)
})
