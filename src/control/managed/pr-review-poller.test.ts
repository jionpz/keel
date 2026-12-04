import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { ok, type Result } from '../../contracts/errors.js'
import type { IssueComment, IssueCommentPage, IssueGateway } from '../../contracts/issue-gateway.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { signReviewMarker } from '../review-marker.js'
import { pollManagedPrReviewReworkOnce } from './pr-review-poller.js'

const NOW = '2026-12-01T01:00:00.000Z'
const HEAD_SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)

function fakeIssues(comments: readonly IssueComment[]): IssueGateway {
  return {
    async listIssueComments(): Promise<Result<IssueCommentPage>> {
      return ok({ comments, truncated: false })
    },
    async createIssueComment(_remoteUrl, _number, body) {
      return ok({ id: 999, author: 'keel-bot', body, createdAt: NOW })
    },
    async closeIssue() {
      return ok(undefined)
    },
    async issueActor() {
      return ok('keel-bot')
    },
  }
}

async function seedManagedPrTask(
  options: {
    readonly status?: 'CHECKING' | 'PR_READY' | 'WAITING_HUMAN'
    readonly prReworkCount?: number
    readonly headSha?: string
  } = {},
) {
  const repoId = randomUUID()
  const taskId = randomUUID()
  const workflowId = randomUUID()
  const nodeId = randomUUID()
  const intentId = randomUUID()
  const permitId = randomUUID()
  const targetId = randomUUID()
  const policyId = randomUUID()
  const remoteUrl = 'https://github.com/acme/widget.git'
  const headSha = options.headSha ?? HEAD_SHA
  const pkgDigest = 'c'.repeat(64)
  const diffDigest = 'd'.repeat(64)

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, issue_writeback)
       VALUES($1, 'github', $2, 'main', 'comment')`,
      [repoId, remoteUrl],
    )
    await c.query(
      `INSERT INTO managed_package(digest, body)
       VALUES($1, '{}'::jsonb)`,
      [pkgDigest],
    )
    await c.query(
      `INSERT INTO managed_delegation_policy(
         id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
       ) VALUES($1, 'p1', 1, $2, 'owner', $3, $3, '[{"id":"r1"}]'::jsonb, $3)`,
      [policyId, repoId, NOW],
    )
    await c.query(
      `INSERT INTO managed_ticket_task(
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts, pr_rework_count
       ) VALUES($1,$2,$3,'T-1','PR Review Test',$4,'/tmp/wt','land',$5,'merged',1,5,$6)`,
      [
        taskId,
        repoId,
        pkgDigest,
        '0'.repeat(40),
        options.status ?? 'CHECKING',
        options.prReworkCount ?? 0,
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow(
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status
       ) VALUES($1,$2,$3,$4,$5,'/tmp/wt-root','test','["src"]'::jsonb,'acme/widget#245','merged','RUNNING')`,
      [workflowId, repoId, pkgDigest, '1'.repeat(64), '0'.repeat(40)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan)
       VALUES($1, 1, $2, '{}'::jsonb)`,
      [workflowId, 'f'.repeat(64)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node(
         id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
         scope_paths, depends_on, acceptance, status, ticket_task_id
       ) VALUES($1,$2,1,'n1','T-1','PR Review Test','XS','["src"]'::jsonb,'[]'::jsonb,'["ok"]'::jsonb,'WAITING_GATEWAY',$3)`,
      [nodeId, workflowId, taskId],
    )
    await c.query(
      `INSERT INTO managed_action_intent(
         id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
         head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
       ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/t1',$5,$6,'production','reversible','["repo"]'::jsonb,'title','body',$7)`,
      [intentId, taskId, repoId, remoteUrl, headSha, diffDigest, `intent:${intentId}`],
    )
    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action, authorization_kind,
         authorization_id, authorization_version, authorization_rule_id, authorization_digest,
         authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
         required_checks, environment, idempotency_key, issued_at, expires_at
       ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,0,0,'{}'::jsonb,$6,$7,$8,'[]'::jsonb,'production',$9,$10,$11)`,
      [
        permitId,
        intentId,
        repoId,
        policyId,
        '1'.repeat(64),
        headSha,
        diffDigest,
        '2'.repeat(64),
        `permit:${permitId}`,
        NOW,
        '2026-12-01T02:00:00.000Z',
      ],
    )
    await c.query(
      `INSERT INTO managed_check_target(
         id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
         base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
         pr_number, pr_url, required_checks, status, deadline_at, created_at
       ) VALUES($1,$2,$3,$4,$5,$5,$6,'main','ai/t1',$7,$8,$9,1,42,'https://github.com/acme/widget/pull/42','[]'::jsonb,'CHECKING',$10,$11)`,
      [
        targetId,
        intentId,
        permitId,
        taskId,
        repoId,
        remoteUrl,
        headSha,
        diffDigest,
        policyId,
        '2026-12-01T02:00:00.000Z',
        NOW,
      ],
    )
  })

  return { repoId, taskId, targetId, headSha }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('T2 (#245) managed PR 外部 review:v1 轮询', () => {
  it('受信审核方合法签名 review:v1 verdict=changes 触发退回 execute 返工，非受信与过期 SHA 被忽略', async () => {
    const ctx = await seedManagedPrTask({ status: 'CHECKING', prReworkCount: 0 })
    const secret = 'super-secret-key'
    const validSig = signReviewMarker(secret, {
      owner: 'acme',
      repo: 'widget',
      prNumber: 42,
      verdict: 'changes',
      sha: ctx.headSha,
    })
    const comments: IssueComment[] = [
      // 非受信用户
      {
        id: 101,
        author: 'stranger',
        body: `请修改\n<!-- review:v1 verdict=changes sha=${ctx.headSha} sig=${validSig} -->`,
        createdAt: '2026-12-01T01:01:00.000Z',
      },
      // 错误签名
      {
        id: 102,
        author: 'trusted-bot',
        body: `坏签名\n<!-- review:v1 verdict=changes sha=${ctx.headSha} sig=${'0'.repeat(64)} -->`,
        createdAt: '2026-12-01T01:02:00.000Z',
      },
      // 过期 SHA
      {
        id: 103,
        author: 'trusted-bot',
        body: `旧提交\n<!-- review:v1 verdict=changes sha=${OTHER_SHA} sig=${signReviewMarker(secret, { owner: 'acme', repo: 'widget', prNumber: 42, verdict: 'changes', sha: OTHER_SHA })} -->`,
        createdAt: '2026-12-01T01:03:00.000Z',
      },
      // 合法受信审核评论
      {
        id: 104,
        author: 'trusted-bot',
        body: `请修复空指针边界\n<!-- review:v1 verdict=changes sha=${ctx.headSha} sig=${validSig} -->`,
        createdAt: '2026-12-01T01:04:00.000Z',
      },
    ]

    const res = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues(comments),
      reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: secret, maxRounds: 2 },
      now: () => NOW,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toHaveLength(1)
    expect(res.value[0]).toMatchObject({
      taskId: ctx.taskId,
      prNumber: 42,
      commentId: 104,
      outcome: 'revising',
      round: 1,
    })

    const dbState = await asRole('keel_control', async (c) => {
      const task = await c.query<{
        status: string
        current_stage: string
        pr_rework_count: number
        handoff: { pr_rework?: { feedback?: string; source?: string; comment_id?: number } }
      }>(
        `SELECT status, current_stage, pr_rework_count, handoff FROM managed_ticket_task WHERE id=$1`,
        [ctx.taskId],
      )
      const target = await c.query<{ status: string }>(
        `SELECT status FROM managed_check_target WHERE id=$1`,
        [ctx.targetId],
      )
      const rev = await c.query<{ outcome: string; sanitized_body: string }>(
        `SELECT outcome, sanitized_body FROM managed_pr_review_revision WHERE task_id=$1`,
        [ctx.taskId],
      )
      return { task: task.rows[0], target: target.rows[0], rev: rev.rows[0] }
    })
    expect(dbState.task?.status).toBe('READY')
    expect(dbState.task?.current_stage).toBe('execute')
    expect(dbState.task?.pr_rework_count).toBe(1)
    expect(dbState.task?.handoff.pr_rework).toMatchObject({
      source: 'review_v1',
      comment_id: 104,
      feedback: '请修复空指针边界',
    })
    expect(dbState.target?.status).toBe('FAILED')
    expect(dbState.rev).toMatchObject({ outcome: 'revising', sanitized_body: '请修复空指针边界' })

    // 幂等再轮询一次不应重复触发
    const secondPoll = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues(comments),
      reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: secret, maxRounds: 2 },
      now: () => NOW,
    })
    expect(secondPoll.ok && secondPoll.value).toEqual([])
  })

  it('达到 maxRounds 上限时登记 limit_reached 并升级为 WAITING_HUMAN 与 issue 回写', async () => {
    const ctx = await seedManagedPrTask({ status: 'PR_READY', prReworkCount: 2 })
    const comments: IssueComment[] = [
      {
        id: 201,
        author: 'trusted-bot',
        body: `仍然需要修改\n<!-- review:v1 verdict=changes sha=${ctx.headSha} -->`,
        createdAt: '2026-12-01T01:05:00.000Z',
      },
    ]

    const res = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues(comments),
      reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: '', maxRounds: 2 },
      now: () => NOW,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value[0]?.outcome).toBe('limit_reached')

    const dbState = await asRole('keel_control', async (c) => {
      const task = await c.query<{
        status: string
        pending_decision_id: string | null
        last_error: string | null
      }>(`SELECT status, pending_decision_id, last_error FROM managed_ticket_task WHERE id=$1`, [
        ctx.taskId,
      ])
      const dec = await c.query<{ action_category: string }>(
        `SELECT action_category FROM managed_decision_request WHERE id=$1`,
        [task.rows[0]?.pending_decision_id],
      )
      const rev = await c.query<{ outcome: string }>(
        `SELECT outcome FROM managed_pr_review_revision WHERE task_id=$1`,
        [ctx.taskId],
      )
      const wb = await c.query<{ event_name: string }>(
        `SELECT event_name FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human'`,
        [ctx.repoId],
      )
      return {
        task: task.rows[0],
        dec: dec.rows[0],
        rev: rev.rows[0],
        wb: wb.rows,
      }
    })
    expect(dbState.task?.status).toBe('WAITING_HUMAN')
    expect(dbState.task?.last_error).toContain('PR_REWORK_LIMIT')
    expect(dbState.dec?.action_category).toBe('merge_pr.review_rework_limit')
    expect(dbState.rev?.outcome).toBe('limit_reached')
    expect(dbState.wb).toHaveLength(1)
  })
})
