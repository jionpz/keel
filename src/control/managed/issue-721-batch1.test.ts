import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import type { DelegationPolicyVersion, JstackRoutePlan } from '../../generated/managed.js'
import { fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import {
  commitFile,
  happyWorker,
  seedWorkflow,
} from '../../test-support/workflow-runtime-test-utils.js'
import { reconcileUncertainActionsDetailed, runActionGatewayOnce } from './action-gateway.js'
import { buildHighAutonomyDelegationPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { acquireMergeQueueSlotInTx } from './merge-queue-store.js'
import {
  reconcileManagedTicketPrReality,
  scanPausedTasksForExternalMerge,
} from './pr-reality-reconciler.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { createManagedTicketTask } from './ticket-runtime.js'
import { tickManagedWorkflow } from './workflow-runtime.js'
import { claimManagedWorkflow } from './workflow-store.js'

const tempDirs: string[] = []
const NOW = '2026-12-31T06:00:00.000Z'
const LATER_15M = '2026-12-31T06:15:00.000Z'
const MERGE_SHA = '9'.repeat(40)
const TREE_SHA = 'd'.repeat(40)

function makeLocalGitRepo(): {
  readonly root: string
  readonly baseSha: string
  readonly headSha: string
} {
  const base = mkdtempSync(join(tmpdir(), 'keel-721-b1-'))
  tempDirs.push(base)
  const root = join(base, 'repo')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Keel Test',
        GIT_AUTHOR_EMAIL: 'keel@example.com',
        GIT_COMMITTER_NAME: 'Keel Test',
        GIT_COMMITTER_EMAIL: 'keel@example.com',
      },
    }).trim()
  execFileSync('git', ['init', '-b', 'main', root])
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
  writeFileSync(
    join(root, '.github', 'workflows', 'ci.yml'),
    'on:\n  pull_request:\n  merge_group:\n',
    'utf8',
  )
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'chore: init')
  const baseSha = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '-b', 'ai/b1-test')
  writeFileSync(join(root, 'feature.txt'), 'ok\n', 'utf8')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'feat: deliver')
  const headSha = git(root, 'rev-parse', 'HEAD')
  return { root, baseSha, headSha }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('Issue #721 Batch 1: 对账/Outbox/合并槽位解死锁、冷却唤醒路由与多节点防自旋', () => {
  it('手动对账已合并 PR 时同步结清 UNCERTAIN merge_pr outbox、释放合并槽位并回填本地可达 output_commit 解锁下游节点（#721-31 / #721-32）', async () => {
    const basePlan = fixtureRoutePlan('M', 2)
    const [firstTicket, secondTicket] = [basePlan.tickets[0], basePlan.tickets[1]]
    if (firstTicket === undefined || secondTicket === undefined) {
      throw new Error('fixture plan missing tickets')
    }
    const dependentPlan: JstackRoutePlan = {
      ...basePlan,
      tickets: [
        { ...firstTicket, key: 'n1', ticket_id: '721-1', depends_on: [] },
        { ...secondTicket, key: 'n2', ticket_id: '721-2', depends_on: ['n1'] },
      ],
    }
    const seeded = await seedWorkflow(dependentPlan, { completionTarget: 'merged' })
    const worker = happyWorker()

    // 物化根节点 n1 并在其私有工作树中产出真实本地提交（模拟远端 squash 合并产生不同的 MERGE_SHA）
    const firstTick = await tickManagedWorkflow(worker, seeded.workflowId, {
      inlineTicket: false,
      now: NOW,
    })
    expect(firstTick.ok).toBe(true)

    const n1Before = (
      await asOwner((c) =>
        c.query<{ id: string; ticket_task_id: string; worktree_path: string }>(
          `SELECT id, ticket_task_id, worktree_path
           FROM managed_workflow_node
           WHERE workflow_id=$1 AND node_key='n1'`,
          [seeded.workflowId],
        ),
      )
    ).rows[0]
    if (n1Before === undefined) throw new Error('missing n1 row')
    const localHeadSha = await commitFile(n1Before.worktree_path, 'src/n1.txt', 'from-n1\n')

    const intentId = randomUUID()
    const outboxId = randomUUID()
    const permitId = randomUUID()
    const policyId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `UPDATE repo SET provider='github', remote_url='https://github.com/acme/widget.git' WHERE id=$1`,
        [seeded.repoId],
      )
      await c.query(
        `INSERT INTO managed_delegation_policy(
           id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
         ) VALUES($1,'pol-b1',1,$2,'owner',$3,$3,'[{"rule_id":"r1","action":"merge_pr"}]'::jsonb,$3)`,
        [policyId, seeded.repoId, NOW],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='MERGING',
             current_stage='land',
             handoff=$2::jsonb
         WHERE id=$1`,
        [
          n1Before.ticket_task_id,
          JSON.stringify({
            head_sha: localHeadSha,
            pull_request: {
              number: 301,
              url: 'https://github.com/acme/widget/pull/301',
              head_branch: `ai/wf-${seeded.workflowId.slice(0, 8)}-n1`,
              head_sha: localHeadSha,
            },
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_number, pr_title, pr_body, merge_method, delete_branch, idempotency_key, created_at
         ) VALUES(
           $1,$2,$3,$3,'merge_pr','https://github.com/acme/widget.git','main',$4,
           $5,$6,'production','reversible','["https://github.com/acme/widget.git"]'::jsonb,
           301,'feat: n1','body','squash',true,$7,$8
         )`,
        [
          intentId,
          n1Before.ticket_task_id,
          seeded.repoId,
          `ai/wf-${seeded.workflowId.slice(0, 8)}-n1`,
          localHeadSha,
          'a'.repeat(64),
          `idem-${intentId}`,
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
           id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
           authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest,
           required_checks, environment, idempotency_key, status, fencing_token, authorization_epoch,
           task_control_generation, issued_at, expires_at
         ) VALUES(
           $1,$2,$3,$3,'merge_pr','delegation_policy',$4,1,'r1',$5,$6,$7,$5,
           '["ci"]'::jsonb,'production',$8,'VALID',1,1,0,$9,'2026-12-31T09:00:00.000Z'
         )`,
        [
          permitId,
          intentId,
          seeded.repoId,
          policyId,
          'b'.repeat(64),
          localHeadSha,
          'a'.repeat(64),
          `pm-${permitId}`,
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(
           id, action_intent_id, status, permit_id, fence, attempts, created_at, updated_at
         ) VALUES($1,$2,'UNCERTAIN',$3,1,1,$4,$4)`,
        [outboxId, intentId, permitId, NOW],
      )
      await c.query(
        `INSERT INTO managed_merge_queue_slot(
           repo_id, base_branch, holder_task_id, holder_intent_id, holder_head_sha,
           lease_token, lease_until, acquired_at, updated_at
         ) VALUES($1,'main',$2,$3,$4,$5,'2026-12-31T07:50:00.000Z',$6,$6)`,
        [seeded.repoId, n1Before.ticket_task_id, intentId, localHeadSha, randomUUID(), NOW],
      )
    })

    const prStates: PullRequestStateGateway = {
      getPullRequest: async () =>
        ok({
          number: 301,
          url: 'https://github.com/acme/widget/pull/301',
          state: 'closed',
          merged: true,
          mergedAt: NOW,
          mergeSha: MERGE_SHA, // 远端 squash merge SHA（本地工作树中并不存在）
          closedAt: NOW,
          headSha: localHeadSha,
          baseSha: null,
          headBranch: `ai/wf-${seeded.workflowId.slice(0, 8)}-n1`,
          baseBranch: 'main',
          mergeable: null,
          mergeableState: null,
        }),
    }

    const reconciled = await reconcileManagedTicketPrReality({
      taskId: n1Before.ticket_task_id,
      pullRequestStates: prStates,
      now: NOW,
    })
    expect(reconciled.ok && reconciled.value.outcome).toBe('settled_external_merge')

    // 1. UNCERTAIN merge_pr outbox 已结清为 SUCCEEDED，permit 已 CONSUMED，合并队列槽位已释放
    const outboxAfter = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_action_outbox WHERE id=$1`, [
          outboxId,
        ]),
      )
    ).rows[0]
    expect(outboxAfter?.status).toBe('SUCCEEDED')
    const permitAfter = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_execution_permit WHERE id=$1`, [
          permitId,
        ]),
      )
    ).rows[0]
    expect(permitAfter?.status).toBe('CONSUMED')
    const slotCount = (
      await asOwner((c) =>
        c.query(`SELECT 1 FROM managed_merge_queue_slot WHERE repo_id=$1`, [seeded.repoId]),
      )
    ).rowCount
    expect(slotCount).toBe(0)

    // 2. n1 归档并写入本地可达的 output_commit = localHeadSha，推进 workflow 时下游 n2 成功物化不报 CONFLICT
    const n1After = (
      await asOwner((c) =>
        c.query<{ status: string; output_commit: string | null }>(
          `SELECT status, output_commit FROM managed_workflow_node WHERE id=$1`,
          [n1Before.id],
        ),
      )
    ).rows[0]
    expect(n1After).toEqual({ status: 'ARCHIVED', output_commit: localHeadSha })

    const nextTick = await tickManagedWorkflow(worker, seeded.workflowId, {
      inlineTicket: false,
      now: LATER_15M,
    })
    expect(nextTick.ok).toBe(true)
    const n2After = (
      await asOwner((c) =>
        c.query<{ status: string; ticket_task_id: string | null; last_error: string | null }>(
          `SELECT status, ticket_task_id, last_error
           FROM managed_workflow_node
           WHERE workflow_id=$1 AND node_key='n2'`,
          [seeded.workflowId],
        ),
      )
    ).rows[0]
    expect(n2After?.ticket_task_id).not.toBeNull()
    expect(n2After?.status).toBe('READY')
    expect(n2After?.last_error).toBeNull()
  })

  it('历史遗留 DONE 任务挂有孤儿 UNCERTAIN merge_pr 时，批量对账幂等结清且不中断后续任务对账与槽位获取（#721-32）', async () => {
    const repo = makeLocalGitRepo()
    const repoId = randomUUID()
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-721-pkg-'))
    tempDirs.push(pkgDir)
    const pkgPath = join(pkgDir, 'ticket.json')
    writeFileSync(
      pkgPath,
      JSON.stringify(fixtureTicketPackage({ ticketId: 'B1-32', completionTarget: 'merged' })),
    )
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
         VALUES($1, 'github', 'https://github.com/acme/widget.git', 'main', $2, 'high_autonomy')`,
        [repoId, repo.root],
      ),
    )
    const policy = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'pol-test',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'owner',
      approved_at: '2026-12-01T00:00:00.000Z',
      valid_from: '2026-12-01T00:00:00.000Z',
      rules: [
        {
          id: 'autonomy-push-and-pr',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['https://github.com/acme/widget.git'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible', 'partially_reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
        {
          id: 'autonomy-merge-pr',
          decision_kinds: ['approval'],
          actions: ['merge_pr'],
          resource_selectors: ['https://github.com/acme/widget.git'],
          environments: ['production'],
          reversibility: 'partially_reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['partially_reversible', 'reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
      created_at: '2026-12-01T00:00:00.000Z',
    } as unknown as DelegationPolicyVersion
    const recorded = await recordDelegationPolicy(policy)
    expect(recorded.ok).toBe(true)

    const t1 = await createManagedTicketTask(repoId, pkgPath, repo.root)
    const t2 = await createManagedTicketTask(repoId, pkgPath, repo.root)
    if (!t1.ok || !t2.ok) throw new Error('seed task failed')

    const intent1 = randomUUID()
    const outbox1 = randomUUID()
    const permit1 = randomUUID()
    const intent2 = randomUUID()
    const outbox2 = randomUUID()
    const permit2 = randomUUID()

    await asOwner(async (c) => {
      // 任务 1 已处于终态 DONE（不可 UPDATE），但遗留 UNCERTAIN merge_pr outbox 并占着合并队列槽位
      await c.query(`UPDATE managed_ticket_task SET status='DONE' WHERE id=$1`, [t1.value])
      await c.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [t2.value])
      for (const [iid, oid, pid, tid, prNum] of [
        [intent1, outbox1, permit1, t1.value, 51],
        [intent2, outbox2, permit2, t2.value, 52],
      ] as const) {
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, base_sha, integration_tree_sha, diff_digest, environment, reversibility,
             affected_resources, pr_number, pr_title, pr_body, merge_method, delete_branch,
             idempotency_key, created_at
           ) VALUES(
             $1,$2,$3,$3,'merge_pr','https://github.com/acme/widget.git','main','ai/b1-test',
             $4,$5,$6,$7,'production','partially_reversible',
             '["https://github.com/acme/widget.git"]'::jsonb,$8,'feat: x','body','squash',true,
             $9,$10
           )`,
          [
            iid,
            tid,
            repoId,
            repo.headSha,
            repo.baseSha,
            TREE_SHA,
            'e'.repeat(64),
            prNum,
            `k-${iid}`,
            NOW,
          ],
        )
        await c.query(
          `INSERT INTO managed_execution_permit(
             id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
             authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest,
             required_checks, environment, idempotency_key, status, fencing_token, authorization_epoch,
             task_control_generation, issued_at, expires_at
           ) VALUES(
             $1,$2,$3,$3,'merge_pr','delegation_policy',$4,1,'autonomy-merge-pr',$5,$6,$7,$5,
             '[]'::jsonb,'production',$8,'VALID',1,1,0,$9,'2026-12-31T10:00:00.000Z'
           )`,
          [
            pid,
            iid,
            repoId,
            policy.id,
            'f'.repeat(64),
            repo.headSha,
            'e'.repeat(64),
            `pm-${pid}`,
            NOW,
          ],
        )
        await c.query(
          `INSERT INTO managed_action_outbox(
             id, action_intent_id, status, permit_id, fence, attempts, created_at, updated_at
           ) VALUES($1,$2,'UNCERTAIN',$3,1,1,$4,$4)`,
          [oid, iid, pid, NOW],
        )
      }
      await c.query(
        `INSERT INTO managed_merge_queue_slot(
           repo_id, base_branch, holder_task_id, holder_intent_id, holder_head_sha,
           lease_token, lease_until, acquired_at, updated_at
         ) VALUES($1,'main',$2,$3,$4,$5,'2026-12-31T07:50:00.000Z',$6,$6)`,
        [repoId, t1.value, intent1, repo.headSha, randomUUID(), NOW],
      )
    })

    const report = await reconcileUncertainActionsDetailed({
      push: {
        inspect: async () => ok({ state: 'present', headSha: repo.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: {
        getPullRequest: async ({ number }) =>
          ok({
            number,
            url: `https://github.com/acme/widget/pull/${number}`,
            state: 'closed',
            merged: true,
            mergedAt: NOW,
            mergeSha: MERGE_SHA,
            closedAt: NOW,
            headSha: repo.headSha,
            baseSha: repo.baseSha,
            headBranch: 'ai/b1-test',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          }),
      },
      now: () => LATER_15M,
    })

    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(report.value.metrics.settled).toBe(2)

    const t2Row = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_ticket_task WHERE id=$1`, [
          t2.value,
        ]),
      )
    ).rows[0]
    expect(t2Row?.status).toBe('MERGED')

    // 孤儿槽位已释放，同仓其他任务可立即获取合并队列槽位
    const canAcquire = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId,
        baseBranch: 'main',
        holderTaskId: t2.value,
        holderHeadSha: repo.headSha,
        now: LATER_15M,
      }),
    )
    expect(canAcquire.acquired).toBe(true)
  })

  it('父工作流已取消后孤悬在 MERGED 状态的任务可被自动现实对账收口为 DONE（#721-6）', async () => {
    const repoId = randomUUID()
    const wfId = randomUUID()
    const nodeId = randomUUID()
    const taskId = randomUUID()
    const pkgDigest = 'a'.repeat(64)
    const headSha = '3'.repeat(40)

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_writeback)
         VALUES($1, 'github', 'https://github.com/acme/widget.git', 'main', 'off')`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb) ON CONFLICT (digest) DO NOTHING`,
        [pkgDigest],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
           worktree_root, request, scope_paths, completion_target, status, current_graph_version
         ) VALUES($1,$2,$3,$4,'abcdef1','local','/tmp/wf6','req','["src"]'::jsonb,'merged','ROUTING',0)`,
        [wfId, repoId, pkgDigest, 'b'.repeat(64)],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan)
         VALUES($1, 1, $2, '{}'::jsonb)`,
        [wfId, 'c'.repeat(64)],
      )
      await c.query(
        `UPDATE managed_workflow SET current_graph_version=1, status='CANCELLED' WHERE id=$1`,
        [wfId],
      )
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, handoff, updated_at
         ) VALUES($1,$2,$3,'T-6','merged orphan','abcdef1','/tmp/t6','land','MERGED','merged',$4::jsonb,$5)`,
        [
          taskId,
          repoId,
          pkgDigest,
          JSON.stringify({
            head_sha: headSha,
            pull_request: {
              number: 66,
              url: 'https://github.com/acme/widget/pull/66',
              head_branch: 'ai/t-6',
              head_sha: headSha,
            },
          }),
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title,
           ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id
         ) VALUES($1,$2,1,'n1','T-6','merged orphan','S','[]'::jsonb,'["src"]'::jsonb,'[]'::jsonb,'CANCELLED',$3)`,
        [nodeId, wfId, taskId],
      )
    })

    const scanned = await scanPausedTasksForExternalMerge({
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 66,
            url: 'https://github.com/acme/widget/pull/66',
            state: 'closed',
            merged: true,
            mergedAt: NOW,
            mergeSha: MERGE_SHA,
            closedAt: NOW,
            headSha,
            baseSha: null,
            headBranch: 'ai/t-6',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          }),
      },
      now: LATER_15M,
      cooldownMs: 10 * 60_000,
    })
    expect(scanned).toHaveLength(1)
    expect(scanned[0]?.outcome).toBe('settled_external_merge')

    const taskAfter = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_ticket_task WHERE id=$1`, [taskId]),
      )
    ).rows[0]
    expect(taskAfter?.status).toBe('DONE')
  })

  it('GitHub Merge Queue 以未登记必检失败明确拒绝入队时，立即结算 FAILED、释放合并槽位并转 PR_CHECKS_FAILED（#721-25）', async () => {
    const seeded = await seedWorkflow(fixtureRoutePlan('XS', 1), { completionTarget: 'merged' })
    const remoteUrl = 'https://github.com/acme/widget.git'
    await asOwner((c) =>
      c.query(
        `UPDATE repo SET provider='github', remote_url=$2, autonomy_preset='high_autonomy' WHERE id=$1`,
        [seeded.repoId, remoteUrl],
      ),
    )
    const recorded = await recordDelegationPolicy(
      buildHighAutonomyDelegationPolicy({
        projectId: seeded.repoId,
        remoteUrl,
        defaultBranch: 'main',
        owner: 'owner',
        now: '2026-12-01T00:00:00.000Z',
        requiredChecks: ['ci'],
      }),
    )
    expect(recorded.ok).toBe(true)

    // 真实走完 execute -> verify -> review -> land -> WAITING_GATEWAY(push_and_pr)
    const worker = happyWorker()
    for (let i = 0; i < 8; i += 1) {
      const step = await tickManagedWorkflow(worker, seeded.workflowId, { now: NOW })
      if (!step.ok) throw new Error(step.error.detail)
      if (step.value?.status === 'WAITING_GATEWAY') break
    }

    const taskRow = (
      await asOwner((c) =>
        c.query<{ id: string; worktree_path: string; baseline_commit: string }>(
          `SELECT t.id, t.worktree_path, t.baseline_commit
           FROM managed_ticket_task t
           JOIN managed_workflow_node n ON n.ticket_task_id = t.id
           WHERE n.workflow_id = $1
           LIMIT 1`,
          [seeded.workflowId],
        ),
      )
    ).rows[0]
    if (taskRow === undefined) throw new Error('missing task row')
    const headSha = execFileSync('git', ['-C', taskRow.worktree_path, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    const headBranch = execFileSync(
      'git',
      ['-C', taskRow.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8' },
    ).trim()

    // 1. 执行 push_and_pr 创建 PR #42 与 check_target
    const pushed = await runActionGatewayOnce({
      push: {
        inspect: async () => ok({ state: 'absent', headSha: null }),
        push: async () => ok({ headSha, created: true }),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () =>
          ok({
            number: 42,
            url: 'https://github.com/acme/widget/pull/42',
            headBranch,
            baseBranch: 'main',
            headSha,
            created: true,
          }),
      },
      now: () => NOW,
    })
    expect(pushed.ok && pushed.value?.status).toBe('SUCCEEDED')

    // 2. 观测已登记必检 ci 通过 -> PR_READY
    const prStates: PullRequestStateGateway = {
      getPullRequest: async () =>
        ok({
          number: 42,
          url: 'https://github.com/acme/widget/pull/42',
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha,
          baseSha: taskRow.baseline_commit,
          headBranch,
          baseBranch: 'main',
          mergeable: true,
          mergeableState: 'clean',
        }),
      readPullRequestMergeQueue: async () =>
        ok({
          repository: remoteUrl,
          number: 42,
          state: 'observed',
          headSha,
          baseBranch: 'main',
          branchCapability: 'enabled',
          membership: { state: 'not_queued' },
          mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
          latestRemoval: null,
        }),
    }
    const checked = await runCheckGatewayOnce({
      checks: {
        observeRequiredChecks: async () =>
          ok({
            repoId: seeded.repoId,
            repo: 'acme/widget',
            remoteUrl,
            observedAt: NOW,
            prNumber: 42,
            prUrl: 'https://github.com/acme/widget/pull/42',
            prState: 'open',
            headBranch,
            baseBranch: 'main',
            headSha,
            checks: [
              {
                name: 'ci',
                source: 'check_run',
                conclusion: 'success',
                externalId: 'chk-1',
                detailsUrl: 'https://github.com/acme/widget/runs/1',
              },
            ],
          }),
      },
      now: () => NOW,
    })
    expect(checked.ok && checked.value?.status).toBe('READY')

    // 3. merge-controller 入队 merge_pr 并占住合并槽位
    const queued = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: prStates,
      now: () => NOW,
    })
    expect(queued.ok && queued.value[0]?.outcome).toBe('MERGING')

    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-721-25-sib-'))
    tempDirs.push(pkgDir)
    const pkgPath = join(pkgDir, 'ticket.json')
    writeFileSync(
      pkgPath,
      JSON.stringify(fixtureTicketPackage({ ticketId: 'B1-25-SIB', completionTarget: 'merged' })),
    )
    const siblingRes = await createManagedTicketTask(seeded.repoId, pkgPath, seeded.repo)
    if (!siblingRes.ok) throw new Error(siblingRes.error.detail)

    // 4. action-gateway 执行 merge_pr：GitHub GraphQL 以未登记进验证契约的必检失败明确拒绝入队
    const ghProvider = new GitHubProvider({
      token: 'ghp_test_token_redacted',
      fetchFn: async (_url, init) => {
        const bodyText = typeof init?.body === 'string' ? init.body : ''
        if (bodyText.includes('KeelEnqueuePullRequest')) {
          return Response.json({
            data: { enqueuePullRequest: null },
            errors: [
              {
                message:
                  "Pull request #42 cannot be enqueued: Required status check 'security/unregistered-gate' is failing",
              },
            ],
          })
        }
        return Response.json({
          data: {
            repository: {
              nameWithOwner: 'acme/widget',
              pullRequest: {
                id: 'PR_kwDO123',
                number: 42,
                state: 'OPEN',
                merged: false,
                headRefOid: headSha,
                baseRefName: 'main',
                isMergeQueueEnabled: true,
                isInMergeQueue: false,
                mergeQueueEntry: null,
              },
            },
          },
        })
      },
    })

    const executed = await runActionGatewayOnce({
      push: {
        inspect: async () => ok({ state: 'present', headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: prStates,
      pullRequestMerge: {
        mergePullRequest: async () =>
          err(makeError('CONFLICT', 'Pull request must be merged via merge queue')),
        enqueuePullRequestMergeQueue: (args) => ghProvider.enqueuePullRequestMergeQueue(args),
      },
      now: () => NOW,
    })

    expect(executed.ok).toBe(true)
    expect(executed.ok && executed.value?.status).toBe('FAILED')

    const taskAfter = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          `SELECT status, last_error FROM managed_ticket_task WHERE id=$1`,
          [taskRow.id],
        ),
      )
    ).rows[0]
    expect(taskAfter?.status).toBe('PR_CHECKS_FAILED')
    expect(taskAfter?.last_error).toContain('security/unregistered-gate')

    // 合并槽位已立即释放，同仓兄弟任务无需等待租约到期即可入队
    const siblingSlot = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: seeded.repoId,
        baseBranch: 'main',
        holderTaskId: siblingRes.value,
        holderHeadSha: 'c'.repeat(40),
        now: NOW,
      }),
    )
    expect(siblingSlot.acquired).toBe(true)
  })

  it('已推送 PR 且检查 READY 的任务执行 cooldown_reschedule 后，到期直接唤醒至 PR_READY 并重绑检查许可，不回落 READY/land 撞 STALE_EVIDENCE（#721-27）', async () => {
    const repo = makeLocalGitRepo()
    const repoId = randomUUID()
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-721-27-'))
    tempDirs.push(pkgDir)
    const pkgPath = join(pkgDir, 'ticket.json')
    writeFileSync(
      pkgPath,
      JSON.stringify(fixtureTicketPackage({ ticketId: 'B1-27', completionTarget: 'merged' })),
    )
    const remoteUrl = 'https://github.com/acme/widget.git'
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
         VALUES($1, 'github', $2, 'main', $3, 'high_autonomy')`,
        [repoId, remoteUrl, repo.root],
      ),
    )
    const policy = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'pol-test',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'owner',
      approved_at: '2026-12-01T00:00:00.000Z',
      valid_from: '2026-12-01T00:00:00.000Z',
      rules: [
        {
          id: 'autonomy-push-and-pr',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['https://github.com/acme/widget.git'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible', 'partially_reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
        {
          id: 'autonomy-merge-pr',
          decision_kinds: ['approval'],
          actions: ['merge_pr'],
          resource_selectors: ['https://github.com/acme/widget.git'],
          environments: ['production'],
          reversibility: 'partially_reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['partially_reversible', 'reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
      created_at: '2026-12-01T00:00:00.000Z',
    } as unknown as DelegationPolicyVersion
    const recorded = await recordDelegationPolicy(policy)
    expect(recorded.ok).toBe(true)

    const created = await createManagedTicketTask(repoId, pkgPath, repo.root)
    if (!created.ok) throw new Error(created.error.detail)
    const taskId = created.value
    const pushIntentId = randomUUID()
    const pushOutboxId = randomUUID()
    const pushPermitId = randomUUID()
    const checkTargetId = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             current_stage='land',
             last_error='MERGE_QUEUE_REQUEUE_LIMIT: 24h 内已重入 2 次',
             handoff=$2::jsonb
         WHERE id=$1`,
        [
          taskId,
          JSON.stringify({
            head_sha: repo.headSha,
            diff_digest: 'e'.repeat(64),
            pull_request: {
              number: 77,
              url: 'https://github.com/acme/widget/pull/77',
              head_branch: 'ai/b1-test',
              head_sha: repo.headSha,
            },
            merge_queue_eviction: {
              count: 2,
              head_sha: repo.headSha,
              next_requeue_at: '2026-12-31T06:05:00.000Z',
            },
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_title, pr_body, idempotency_key, created_at
         ) VALUES(
           $1,$2,$3,$3,'push_and_pr',$4,'main','ai/b1-test',
           $5,$6,'production','reversible',$7::jsonb,'feat: x','body',$8,$9
         )`,
        [
          pushIntentId,
          taskId,
          repoId,
          remoteUrl,
          repo.headSha,
          'e'.repeat(64),
          JSON.stringify([remoteUrl]),
          `idem-${pushIntentId}`,
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
           id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
           authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest,
           required_checks, environment, idempotency_key, status, fencing_token, authorization_epoch,
           task_control_generation, issued_at, expires_at
         ) VALUES(
           $1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'autonomy-push-and-pr',$5,$6,$7,$5,
           '[]'::jsonb,'production',$8,'CONSUMED',1,1,0,$9,'2026-12-31T10:00:00.000Z'
         )`,
        [
          pushPermitId,
          pushIntentId,
          repoId,
          policy.id,
          'f'.repeat(64),
          repo.headSha,
          'e'.repeat(64),
          `pm-${pushPermitId}`,
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(
           id, action_intent_id, status, permit_id, fence, attempts, created_at, updated_at
         ) VALUES($1,$2,'SUCCEEDED',$3,1,1,$4,$4)`,
        [pushOutboxId, pushIntentId, pushPermitId, NOW],
      )
      await c.query(
        `INSERT INTO managed_check_target(
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, deadline_at, created_at, updated_at
         ) VALUES(
           $1,$2,$3,$4,$5,$5,$6,'main','ai/b1-test',$7,$8,$9,1,
           77,'https://github.com/acme/widget/pull/77','[]'::jsonb,'READY','2026-12-31T09:00:00.000Z',$10,$10
         )`,
        [
          checkTargetId,
          pushIntentId,
          pushPermitId,
          taskId,
          repoId,
          remoteUrl,
          repo.headSha,
          'e'.repeat(64),
          policy.id,
          NOW,
        ],
      )
    })

    // 注入 adaptive_cooldown 并推进时钟到期触发唤醒
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET last_error='ADAPTIVE_RESCUE_COOLDOWN: 等待合并队列恢复',
             handoff = jsonb_set(
               COALESCE(handoff, '{}'::jsonb),
               '{supervision}',
               $2::jsonb
             )
         WHERE id=$1`,
        [
          taskId,
          JSON.stringify({
            adaptive_cooldown: {
              reason: '等待合并队列恢复',
              cooldown_ms: 60_000,
              scheduled_at: NOW,
              next_retry_at: '2026-12-31T06:01:00.000Z',
            },
          }),
        ],
      ),
    )

    const woken = await tickTianwenSupervisor({ now: () => '2026-12-31T06:02:00.000Z' }, { taskId })
    expect(woken.ok).toBe(true)
    expect(woken.ok && woken.value?.action).toBe('cooldown_reschedule_wakeup')
    expect(woken.ok && woken.value?.status).toBe('PR_READY')

    const afterRow = (
      await asOwner((c) =>
        c.query<{
          status: string
          control_generation: string | number
          next_requeue_at: string | null
          permit_gen: string | number
        }>(
          `SELECT t.status,
                  t.control_generation,
                  t.handoff->'merge_queue_eviction'->>'next_requeue_at' AS next_requeue_at,
                  p.task_control_generation AS permit_gen
           FROM managed_ticket_task t
           JOIN managed_check_target ct ON ct.task_id = t.id
           JOIN managed_execution_permit p ON p.id = ct.permit_id
           WHERE t.id = $1`,
          [taskId],
        ),
      )
    ).rows[0]
    expect(afterRow?.status).toBe('PR_READY')
    expect(afterRow?.next_requeue_at).toBeNull()
    expect(Number(afterRow?.permit_gen)).toBe(Number(afterRow?.control_generation))
  })

  it('多节点工作流中一票转入监督 WAITING_HUMAN（或归档门 FAILED）且兄弟票仍在 RUNNING 时，不发生 READY <-> RUNNING 高频紧自旋（#721-29）', async () => {
    const rawPlan = fixtureRoutePlan('M', 2)
    const parallelPlan: JstackRoutePlan = {
      ...rawPlan,
      tickets: rawPlan.tickets.map((t, idx) => ({
        ...t,
        key: `p-${idx + 1}`,
        depends_on: [],
      })),
    }
    const seeded = await seedWorkflow(parallelPlan)
    const worker = happyWorker()

    // 首轮物化两张独立并行子票
    const initTick = await tickManagedWorkflow(worker, seeded.workflowId, {
      inlineTicket: false,
      now: NOW,
    })
    expect(initTick.ok).toBe(true)

    const nodes = (
      await asOwner((c) =>
        c.query<{ id: string; node_key: string; ticket_task_id: string }>(
          `SELECT id, node_key, ticket_task_id
           FROM managed_workflow_node
           WHERE workflow_id=$1
           ORDER BY node_key ASC`,
          [seeded.workflowId],
        ),
      )
    ).rows
    expect(nodes).toHaveLength(2)
    const [nodeA, nodeB] = [nodes[0], nodes[1]]
    if (nodeA === undefined || nodeB === undefined) throw new Error('missing nodes')

    // 场景 1：子票 A 暂停使节点标为 FAILED，随后进入监督 WAITING_HUMAN（节点按状态机守卫保留 FAILED 失败事实）；
    // 子票 B 仍在 RUNNING（workflow 为 READY）：协调循环不得因 nodeA FAILED != WAITING_HUMAN 发生 READY <-> RUNNING 紧自旋
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow_node SET status='FAILED', last_error='STAGE_GATE_FAILED: x' WHERE id=$1`,
        [nodeA.id],
      )
      await c.query(`UPDATE managed_ticket_task SET status='WAITING_HUMAN' WHERE id=$1`, [
        nodeA.ticket_task_id,
      ])
      await c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until='2026-12-31T23:30:00.000Z'
         WHERE id=$1`,
        [nodeB.ticket_task_id, randomUUID()],
      )
      await c.query(`UPDATE managed_workflow SET status='READY' WHERE id=$1`, [seeded.workflowId])
    })

    // 非内联协调认领必须直接跳过（返回 null），0 次空转，绝不抢占工作流行锁
    const spinningClaim = await claimManagedWorkflow(NOW, undefined, 60, { skipInlineTicket: true })
    expect(spinningClaim).toBeNull()

    // 一旦子票 A 经监督或人工恢复回 READY，协调认领精确唤醒 1 次将 nodeA 同步回 READY，随后再次静默返回 null
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='READY', last_error=NULL WHERE id=$1`, [
        nodeA.ticket_task_id,
      ]),
    )
    const syncTick = await tickManagedWorkflow(worker, undefined, {
      inlineTicket: false,
      now: NOW,
    })
    expect(syncTick.ok && syncTick.value?.workflowId).toBe(seeded.workflowId)
    const nodeAAfterResume = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_workflow_node WHERE id=$1`, [
          nodeA.id,
        ]),
      )
    ).rows[0]
    expect(nodeAAfterResume?.status).toBe('READY')
    const afterResumeClaim = await claimManagedWorkflow(NOW, undefined, 60, {
      skipInlineTicket: true,
    })
    expect(afterResumeClaim).toBeNull()

    // 场景 2：nodeA 因归档门失败故意保留 FAILED（last_error='archive ...'，ticket='PR_READY'），nodeB 仍在 RUNNING
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow_node
         SET status='FAILED', last_error='archive 工作树不再匹配 handoff head'
         WHERE id=$1`,
        [nodeA.id],
      )
      await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [
        nodeA.ticket_task_id,
      ])
      await c.query(`UPDATE managed_workflow SET status='READY' WHERE id=$1`, [seeded.workflowId])
    })

    const archiveFailClaim = await claimManagedWorkflow(NOW, undefined, 60, {
      skipInlineTicket: true,
    })
    expect(archiveFailClaim).toBeNull()
  })
})
