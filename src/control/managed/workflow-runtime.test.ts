import { randomUUID } from 'node:crypto'
import { mkdtemp, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { findManagedIssueWorkflowStatus } from '../../cli/managed-ingress.js'
import { makeError, ok } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asOwnerTx, asRole, closePool, getPool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePlan } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { MANAGED_STAGE_CLEANUP_MS } from '../../shared/managed-limits.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { interruptAfterAuthorTurn } from '../../test-support/ticket-recovery.js'
import { waitForTicketLockWaiter } from '../../test-support/ticket-test-utils.js'
import {
  commitFile,
  fixtureDeliveryPolicy,
  git,
  happyWorker,
  head,
  nodeRow,
  seedWorkflow,
  success,
  tickUntil,
  workerWith,
} from '../../test-support/workflow-runtime-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { claimActionOutbox, enqueueActionIntent, issuePermit, retryAction } from './action-store.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { answerCheckReobservation, requestCheckReobservation } from './check-recovery.js'
import { listCheckEvidence } from './check-store.js'
import { answerManagedTicketDecision, recordDelegationPolicy } from './decision-store.js'
import { computeStagePolicyDigest } from './execution-identity.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { elevatedReviewSnapshotFromHandoff } from './ticket-context.js'
import { cancelManagedTicket, pauseManagedTicket } from './ticket-control.js'
import { loadTicketPackage, workflowEvidenceTarget } from './ticket-gates.js'
import { stageGateDigest } from './ticket-protocol.js'
import { type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { claimManagedTicketTask, withManagedTicketClaim } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import { cancelManagedWorkflow } from './workflow-control.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import {
  claimManagedWorkflow,
  insertWorkflowEvidence,
  renewManagedWorkflowLease,
  withManagedWorkflowClaim,
  withManagedWorkflowHeartbeat,
} from './workflow-store.js'

vi.setConfig({ testTimeout: 30_000 })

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
