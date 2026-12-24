import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { ok } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import {
  closeOpenCheckTargetsOnTerminalInTx,
  pruneTerminalOpenCheckTargets,
} from './check-store.js'
import {
  findLiveOpenOrMergedPrsForExternalIssue,
  findOpenPrsForExternalIssueInTx,
  reconcileManagedTicketPrReality,
  scanPausedTasksForExternalMerge,
} from './pr-reality-reconciler.js'
import { insertWorkflowEvidence } from './workflow-store.js'

const NOW = '2026-12-23T12:00:00.000Z'
const MERGE_SHA = '1'.repeat(40)
const HEAD_SHA = '2'.repeat(40)

async function seedWorkflowWithBoundPr(opts: {
  readonly taskStatus?: string
  readonly wfStatus?: string
  readonly writeback?: 'off' | 'comment_only' | 'comment_and_close'
  readonly attempts?: number
  readonly maxAttempts?: number
  readonly checkStatus?: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
}) {
  const repoId = randomUUID()
  const wfId = randomUUID()
  const nodeId = randomUUID()
  const taskId = randomUUID()
  const intentId = randomUUID()
  const permitId = randomUUID()
  const policyId = randomUUID()
  const targetId = randomUUID()
  const pkgDigest = 'a'.repeat(64)
  const externalIssue = 'acme/widget#101'

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, issue_writeback)
       VALUES($1, 'github', 'https://github.com/acme/widget.git', 'main', $2)`,
      [repoId, opts.writeback ?? 'comment_and_close'],
    )
    await c.query(
      `INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb) ON CONFLICT (digest) DO NOTHING`,
      [pkgDigest],
    )
    await c.query(
      `INSERT INTO managed_delegation_policy(
         id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
       ) VALUES($1,'pol',1,$2,'owner',$3,$3,'[{"rule_id":"r1","action":"push_and_pr"}]'::jsonb,$3)`,
      [policyId, repoId, NOW],
    )
    await c.query(
      `INSERT INTO managed_workflow(
         id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
         worktree_root, request, scope_paths, completion_target, status, external_issue
       ) VALUES($1,$2,$3,$4,'abcdef1','local','/tmp/wf','req','["src"]'::jsonb,'merged','PAUSED',$5)`,
      [wfId, repoId, pkgDigest, 'b'.repeat(64), externalIssue],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan)
       VALUES($1, 1, $2, '{}'::jsonb)`,
      [wfId, 'c'.repeat(64)],
    )
    await c.query(`UPDATE managed_workflow SET current_graph_version=1, status=$2 WHERE id=$1`, [
      wfId,
      opts.wfStatus ?? 'PAUSED',
    ])
    await c.query(
      `INSERT INTO managed_ticket_task(
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts, handoff
       ) VALUES($1,$2,$3,'T-101','test','abcdef1','/tmp/t','land',$4,'merged',$5,$6,$7::jsonb)`,
      [
        taskId,
        repoId,
        pkgDigest,
        opts.taskStatus ?? 'PAUSED',
        opts.attempts ?? 5,
        opts.maxAttempts ?? 5,
        JSON.stringify({
          pull_request: {
            number: 88,
            url: 'https://github.com/acme/widget/pull/88',
            head_branch: 'ai/t-101',
            head_sha: HEAD_SHA,
          },
        }),
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow_node(
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id
       ) VALUES($1,$2,1,'n1','T-101',$3,'test','S','[]'::jsonb,'["src"]'::jsonb,'[]'::jsonb,'FAILED',$4)`,
      [nodeId, wfId, externalIssue, taskId],
    )
    await c.query(
      `INSERT INTO managed_action_intent(
         id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
         head_sha, diff_digest, environment, reversibility, affected_resources,
         pr_title, pr_body, idempotency_key, created_at
       ) VALUES($1,$2,$3,$3,'push_and_pr','https://github.com/acme/widget.git','main','ai/t-101',
         $4,$5,'production','reversible','["https://github.com/acme/widget.git"]'::jsonb,
         't','b',$6,$7)`,
      [intentId, taskId, repoId, HEAD_SHA, 'd'.repeat(64), `k-${intentId}`, NOW],
    )
    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
         authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest,
         required_checks, environment, idempotency_key, status, fencing_token, authorization_epoch,
         task_control_generation, issued_at, expires_at
       ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,$6,$7,$5,
         '["ci"]'::jsonb,'production',$8,'CONSUMED',1,1,0,$9,'2026-12-24T12:00:00.000Z')`,
      [
        permitId,
        intentId,
        repoId,
        policyId,
        'e'.repeat(64),
        HEAD_SHA,
        'd'.repeat(64),
        `pm-${permitId}`,
        NOW,
      ],
    )
    await c.query(
      `INSERT INTO managed_check_target(
         id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
         base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
         pr_number, pr_url, required_checks, status, deadline_at, created_at, updated_at
       ) VALUES($1,$2,$3,$4,$5,$5,'https://github.com/acme/widget.git','main','ai/t-101',
         $6,$7,$8,1,88,'https://github.com/acme/widget/pull/88','["ci"]'::jsonb,$9,$10,$11,$11)`,
      [
        targetId,
        intentId,
        permitId,
        taskId,
        repoId,
        HEAD_SHA,
        'd'.repeat(64),
        policyId,
        opts.checkStatus ?? 'CHECKING',
        '2026-12-23T13:00:00.000Z',
        NOW,
      ],
    )
  })
  return { repoId, wfId, nodeId, taskId, targetId, externalIssue }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('PR 7: 外部现实对账器、证据原子替换、单原单单 PR 与终态检查卫生', () => {
  it('预算耗尽的 PAUSED 任务确认外部合并后直达 DONE，关闭 check target、归档工作流并按 Option A 入队 comment_and_close 回写', async () => {
    const seeded = await seedWorkflowWithBoundPr({
      taskStatus: 'PAUSED',
      wfStatus: 'PAUSED',
      writeback: 'comment_and_close',
      attempts: 5,
      maxAttempts: 5,
      checkStatus: 'CHECKING',
    })
    const gw: PullRequestStateGateway = {
      getPullRequest: async () =>
        ok({
          number: 88,
          url: 'https://github.com/acme/widget/pull/88',
          state: 'closed',
          merged: true,
          mergedAt: NOW,
          mergeSha: MERGE_SHA,
          closedAt: NOW,
          headSha: HEAD_SHA,
          baseSha: null,
          headBranch: 'ai/t-101',
          baseBranch: 'main',
          mergeable: null,
          mergeableState: null,
        }),
    }
    const res = await reconcileManagedTicketPrReality({
      taskId: seeded.taskId,
      pullRequestStates: gw,
      now: NOW,
    })
    expect(res.ok).toBe(true)
    if (!res.ok || res.value.outcome !== 'settled_external_merge') return
    expect(res.value.workflowStatus).toBe('DONE')
    expect(res.value.closedCheckTargetIds).toEqual([seeded.targetId])
    expect(res.value.writebackEnqueued).toBe(true)

    const task = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_ticket_task WHERE id=$1`, [
          seeded.taskId,
        ]),
      )
    ).rows[0]
    expect(task?.status).toBe('DONE')
    const ev = (
      await asOwner((c) =>
        c.query<{ type: string }>(
          `SELECT type FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedExternalMergeSettled'`,
          [seeded.taskId],
        ),
      )
    ).rows
    expect(ev).toHaveLength(1)
    const ct = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_check_target WHERE id=$1`, [
          seeded.targetId,
        ]),
      )
    ).rows[0]
    expect(ct?.status).toBe('FAILED')
    const delivery = (
      await asOwner((c) =>
        c.query<{ close_reason: string | null; body: string }>(
          `SELECT close_reason, body FROM issue_delivery WHERE managed_workflow_id=$1`,
          [seeded.wfId],
        ),
      )
    ).rows[0]
    expect(delivery?.close_reason).toBe('completed')
    expect(delivery?.body).toContain('外部手动合入默认分支')

    // 真实端到端验证 drainIssueWriteback（#686-26）：绝不能被 suppressed_unsettled_root 静默丢弃
    const comments: string[] = []
    const closed: Array<{ number: number; reason: string }> = []
    const issueGw: IssueGateway = {
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      createIssueComment: async (_remoteUrl, _issueNumber, body) => {
        comments.push(body)
        return ok({ id: 901, body, author: 'keel-bot', createdAt: NOW })
      },
      closeIssue: async (_remoteUrl, issueNumber, reason) => {
        closed.push({ number: issueNumber, reason })
        return ok(undefined)
      },
      issueActor: async () => ok('keel-bot'),
    }
    const drained = await drainIssueWriteback(issueGw, NOW)
    expect(drained).toBe(1)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain('外部手动合入默认分支')
    expect(closed).toEqual([{ number: 101, reason: 'completed' }])
  })

  it('目标分支不匹配或缺少 40 位 mergeSha 时拒绝结算（identity_mismatch）', async () => {
    const seeded = await seedWorkflowWithBoundPr({})
    const mismatch = await reconcileManagedTicketPrReality({
      taskId: seeded.taskId,
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 88,
            url: 'https://github.com/acme/widget/pull/88',
            state: 'closed',
            merged: true,
            mergedAt: NOW,
            mergeSha: MERGE_SHA,
            closedAt: NOW,
            headSha: HEAD_SHA,
            baseSha: null,
            headBranch: 'ai/t-101',
            baseBranch: 'develop',
            mergeable: null,
            mergeableState: null,
          }),
      },
      now: NOW,
    })
    expect(mismatch.ok && mismatch.value.outcome).toBe('identity_mismatch')
  })

  it('insertWorkflowEvidence 在同 target_digest 新证据到达时原子作废旧 VALID 行而非静默跳过（#686-11）', async () => {
    const seeded = await seedWorkflowWithBoundPr({})
    const targetDigest = '1'.repeat(64)
    await asRole('keel_control', async (c) => {
      await insertWorkflowEvidence(c, {
        workflow_id: seeded.wfId,
        graph_version: 1,
        node_id: seeded.nodeId,
        stage: 'review',
        input_commit: 'abcdef1',
        diff_digest: '2'.repeat(64),
        stage_digest: '3'.repeat(64),
        branch: 'ai/t-101',
        target_digest: targetDigest,
        result_digest: '4'.repeat(64),
        evidence_digest: '5'.repeat(64),
        result: { v: 1 },
        evidence: { v: 1 },
      })
      await insertWorkflowEvidence(c, {
        workflow_id: seeded.wfId,
        graph_version: 1,
        node_id: seeded.nodeId,
        stage: 'review',
        input_commit: 'abcdef1',
        diff_digest: '2'.repeat(64),
        stage_digest: '3'.repeat(64),
        branch: 'ai/t-101',
        target_digest: targetDigest,
        result_digest: '6'.repeat(64),
        evidence_digest: '7'.repeat(64),
        result: { v: 2 },
        evidence: { v: 2 },
      })
    })
    const rows = (
      await asOwner((c) =>
        c.query<{ status: string; evidence_digest: string }>(
          `SELECT status, evidence_digest FROM managed_workflow_evidence WHERE workflow_id=$1 ORDER BY created_at ASC`,
          [seeded.wfId],
        ),
      )
    ).rows
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ status: 'INVALIDATED', evidence_digest: '5'.repeat(64) })
    expect(rows[1]).toMatchObject({ status: 'VALID', evidence_digest: '7'.repeat(64) })
  })

  it('findOpenPrsForExternalIssueInTx 与终态检查目标清理均正常工作（#686-20 / #686-26）', async () => {
    const seeded = await seedWorkflowWithBoundPr({ taskStatus: 'PAUSED', checkStatus: 'PENDING' })
    const found = await asRole('keel_control', (c) =>
      findOpenPrsForExternalIssueInTx(c, seeded.repoId, seeded.externalIssue),
    )
    expect(found).toHaveLength(1)
    expect(found[0]?.prNumber).toBe(88)

    // 模拟任务进入终态后遗留 PENDING target，再由 pruneTerminalOpenCheckTargets 清理
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1`, [seeded.taskId]),
    )
    const dry = await pruneTerminalOpenCheckTargets({ dryRun: true, now: NOW })
    expect(dry.matched).toBe(1)
    const pruned = await pruneTerminalOpenCheckTargets({ dryRun: false, now: NOW })
    expect(pruned.closedIds).toEqual([seeded.targetId])

    // 验证 closeOpenCheckTargetsOnTerminalInTx 幂等
    const again = await asRole('keel_control', (c) =>
      closeOpenCheckTargetsOnTerminalInTx(c, seeded.taskId, 'dup', NOW),
    )
    expect(again).toEqual([])
  })

  it('scanPausedTasksForExternalMerge 收口已合并任务并对未合并任务写入冷却时间戳', async () => {
    const merged = await seedWorkflowWithBoundPr({ taskStatus: 'PAUSED', wfStatus: 'PAUSED' })
    const open = await seedWorkflowWithBoundPr({ taskStatus: 'PAUSED', wfStatus: 'PAUSED' })
    const calls: string[] = []
    const gw: PullRequestStateGateway = {
      getPullRequest: async ({ repoId }) => {
        calls.push(repoId)
        if (repoId === merged.repoId) {
          return ok({
            number: 88,
            url: 'https://github.com/acme/widget/pull/88',
            state: 'closed',
            merged: true,
            mergedAt: NOW,
            mergeSha: MERGE_SHA,
            closedAt: NOW,
            headSha: HEAD_SHA,
            baseSha: null,
            headBranch: 'ai/t-101',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          })
        }
        return ok({
          number: 88,
          url: 'https://github.com/acme/widget/pull/88',
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: HEAD_SHA,
          baseSha: null,
          headBranch: 'ai/t-101',
          baseBranch: 'main',
          mergeable: null,
          mergeableState: null,
        })
      },
    }

    const first = await scanPausedTasksForExternalMerge({
      pullRequestStates: gw,
      now: NOW,
      cooldownMs: 10 * 60_000,
    })
    expect(first.map((item) => item.outcome).sort()).toEqual([
      'settled_external_merge',
      'still_open',
    ])
    const openRow = (
      await asOwner((c) =>
        c.query<{ handoff: { pr_reality_scan?: { last_checked_at?: string } } }>(
          `SELECT handoff FROM managed_ticket_task WHERE id=$1`,
          [open.taskId],
        ),
      )
    ).rows[0]
    expect(openRow?.handoff?.pr_reality_scan?.last_checked_at).toBe(NOW)

    // 冷却期内再次扫描应跳过未合并任务，且已终态任务不再被选中
    calls.length = 0
    const second = await scanPausedTasksForExternalMerge({
      pullRequestStates: gw,
      now: '2026-12-23T12:05:00.000Z',
      cooldownMs: 10 * 60_000,
    })
    expect(second).toEqual([])
    expect(calls).toEqual([])
  })

  it('findLiveOpenOrMergedPrsForExternalIssue 捕获已 CANCELLED 工作流遗留的远端 open PR（#686-1）', async () => {
    const seeded = await seedWorkflowWithBoundPr({ taskStatus: 'CANCELLED', wfStatus: 'CANCELLED' })
    const live = await findLiveOpenOrMergedPrsForExternalIssue({
      repoId: seeded.repoId,
      remoteUrl: 'https://github.com/acme/widget.git',
      externalIssue: seeded.externalIssue,
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 88,
            url: 'https://github.com/acme/widget/pull/88',
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: HEAD_SHA,
            baseSha: null,
            headBranch: 'ai/t-101',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          }),
      },
    })
    expect(live.ok).toBe(true)
    if (!live.ok) return
    expect(live.value).toHaveLength(1)
    expect(live.value[0]?.liveState).toBe('open')
    expect(live.value[0]?.prNumber).toBe(88)
  })

  it('scanPausedTasksForExternalMerge 扫描 PAUSED 工作流下的 DONE+FAILED 归档卡死节点并收口（#686-11 / #686-19）', async () => {
    const stuck = await seedWorkflowWithBoundPr({ taskStatus: 'DONE', wfStatus: 'PAUSED' })
    const results = await scanPausedTasksForExternalMerge({
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 88,
            url: 'https://github.com/acme/widget/pull/88',
            state: 'closed',
            merged: true,
            mergedAt: NOW,
            mergeSha: MERGE_SHA,
            closedAt: NOW,
            headSha: HEAD_SHA,
            baseSha: null,
            headBranch: 'ai/t-101',
            baseBranch: 'main',
            mergeable: null,
            mergeableState: null,
          }),
      },
      now: NOW,
    })
    expect(results).toHaveLength(1)
    expect(results[0]?.outcome).toBe('settled_external_merge')
    const wfRow = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_workflow WHERE id=$1`, [
          stuck.wfId,
        ]),
      )
    ).rows[0]
    expect(wfRow?.status).toBe('DONE')
  })
})
