import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { IssueComment, IssueCommentPage, IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestState, PullRequestStateInput } from '../../contracts/pull-request-state.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { createStopToken } from '../../ingress/poller.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { drainIssueWriteback, enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { signReviewMarker } from '../review-marker.js'
import { createOutboxComponent } from '../service/components.js'
import { createGitHubReadComponents } from '../service/github-read.js'
import type { ServiceComponentContext } from '../service/runtime.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  openDecisionRequestForTicket,
  recordDelegationPolicy,
  resolveDecisionRequestByHumanInTx,
  revokeDelegationPolicy,
} from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import {
  pollManagedPrReviewReworkDetailedOnce,
  pollManagedPrReviewReworkOnce,
  resetPrReviewPollerState,
} from './pr-review-poller.js'

const runExec = promisify(execFile)
const tempDirsToClean: string[] = []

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
       VALUES($1, '{}'::jsonb)
       ON CONFLICT DO NOTHING`,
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
         request, scope_paths, external_issue, completion_target, status, current_graph_version
       ) VALUES($1,$2,$3,$4,$5,'/tmp/wt-root','test','["src"]'::jsonb,'acme/widget#245','merged','RUNNING',1)`,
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

  return { repoId, taskId, targetId, headSha, workflowId, pkgDigest, policyId }
}

beforeEach(async () => {
  resetPrReviewPollerState()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(async () => {
  for (const dir of tempDirsToClean.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
  await closePool()
})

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

  it.each([
    { label: 'configured rounds', rounds: 2, attempts: 2, high: false, reason: 'PR_REWORK_LIMIT' },
    { label: 'local attempts', rounds: 1, attempts: 5, high: false, reason: 'ATTEMPT_LIMIT' },
    { label: 'authorized continuation', rounds: 1, attempts: 2, high: false, reason: null },
    { label: 'high-autonomy new feedback', rounds: 2, attempts: 2, high: true, reason: null },
    {
      label: 'high-autonomy local attempts with misleading copy',
      rounds: 2,
      attempts: 5,
      high: true,
      reason: null,
    },
    { label: 'owner budget', rounds: 1, attempts: 2, high: true, reason: 'OWNER_BUDGET_EXHAUSTED' },
    {
      label: 'withdrawn authority',
      rounds: 1,
      attempts: 2,
      high: true,
      reason: '委托策略已被所有者撤销',
    },
  ])('#589 达到 maxRounds 上限与其他外部 review 原因各自归档（$label）', async (scenario) => {
    const ctx = await seedManagedPrTask({ status: 'PR_READY', prReworkCount: scenario.rounds })
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET attempts=$2,
             handoff=COALESCE(handoff,'{}'::jsonb) || '{"pr_decision_approval":{"request_id":"req-old","head_sha":"old"}}'::jsonb
         WHERE id=$1`,
        [ctx.taskId, scenario.attempts],
      )
      if (scenario.high)
        await c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [ctx.repoId])
    })
    if (scenario.high) {
      const p = await publishHighAutonomyPolicy({
        projectId: ctx.repoId,
        owner: 'owner-test',
        now: NOW,
        ...(scenario.label === 'owner budget' ? { maxAttempts: 1 } : {}),
      })
      if (!p.ok) throw new Error(p.error.detail)
      if (scenario.label === 'withdrawn authority') {
        for (const id of [p.value.id, ctx.policyId]) {
          const revoked = await revokeDelegationPolicy(
            id,
            'owner-test',
            'synthetic revocation',
            NOW,
          )
          if (!revoked.ok) throw new Error(revoked.error.detail)
        }
      }
    }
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
    if (!res.ok) throw new Error(res.error.detail)
    const expected = scenario.reason === null ? 'revising' : 'limit_reached'
    expect(res.value).toMatchObject([
      { taskId: ctx.taskId, headSha: ctx.headSha, outcome: expected },
    ])

    const state = await asRole('keel_control', async (c) => ({
      task: (
        await c.query<{
          status: string
          pending_decision_id: string | null
          last_error: string | null
          pr_rework_count: number
          max_attempts: number
          handoff: { pr_decision_approval?: unknown }
        }>(
          'SELECT status, pending_decision_id, last_error, pr_rework_count, max_attempts, handoff FROM managed_ticket_task WHERE id=$1',
          [ctx.taskId],
        )
      ).rows[0],
      decisions: (
        await c.query<{ id: string; action_category: string; status: string }>(
          'SELECT id, action_category, status FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [ctx.taskId],
        )
      ).rows,
      revisions: (
        await c.query<{ outcome: string; head_sha: string }>(
          'SELECT outcome, head_sha FROM managed_pr_review_revision WHERE task_id=$1',
          [ctx.taskId],
        )
      ).rows,
      writebacks: (
        await c.query('SELECT id FROM issue_delivery WHERE repo_id=$1 AND event_name=$2', [
          ctx.repoId,
          'waiting_human',
        ])
      ).rows,
    }))
    expect(state.revisions).toEqual([{ outcome: expected, head_sha: ctx.headSha }])
    if (scenario.reason === null) {
      expect(state.task).toMatchObject({
        status: 'READY',
        pending_decision_id: null,
        pr_rework_count: scenario.rounds + 1,
      })
      if (scenario.high) {
        expect(state.task?.max_attempts).toBeGreaterThan(scenario.attempts)
      }
      expect(state.task?.handoff.pr_decision_approval).toBeUndefined()
      expect(state.decisions).toEqual([])
      expect(state.writebacks).toEqual([])
    } else {
      expect(state.task).toMatchObject({
        status: 'WAITING_HUMAN',
        pr_rework_count: scenario.rounds,
      })
      expect(state.task?.last_error).toContain(scenario.reason)
      expect(state.decisions).toEqual([
        {
          id: state.task?.pending_decision_id,
          action_category: 'merge_pr.review_rework_limit',
          status: 'WAITING_HUMAN',
        },
      ])
      expect(state.writebacks).toHaveLength(1)
    }
  })

  it.each(['当前待答', '投递前已答', '等待节点已不属当前图'] as const)(
    '#589 已有 review 限制请求时，旧 HEAD 与重复受信评论不增发（%s）',
    async (state) => {
      const fixture = await seedManagedPrTask({ status: 'WAITING_HUMAN', prReworkCount: 2 })
      const original = await openDecisionRequestForTicket(
        {
          task_id: fixture.taskId,
          repo_id: fixture.repoId,
          stage: 'land',
          attempt: 1,
          decision_key: 'review.existing.current',
          kind: 'recovery',
          question: '样例当前 PR 是否返工？',
          options: ['带修改意见返工', '停止并等待人工处理'],
          action_category: 'merge_pr.review_rework_limit',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['pr:#42'],
          },
          workflow_digest: fixture.pkgDigest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
      )
      if (!original.ok) throw original.error
      await asOwner((c) =>
        c.query(
          'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
          [fixture.taskId, original.value.id, original.value.revision],
        ),
      )
      const secret = 'isolated-review-fixture'
      const comment = (sha: string, id: number): IssueComment => ({
        id,
        author: 'trusted-bot',
        createdAt: '2026-12-01T01:04:00.000Z',
        body: `样例审阅意见
<!-- review:v1 verdict=changes sha=${sha} sig=${signReviewMarker(secret, { owner: 'acme', repo: 'widget', prNumber: 42, verdict: 'changes', sha })} -->`,
      })
      const poll = (comments: readonly IssueComment[]) =>
        pollManagedPrReviewReworkOnce({
          issues: fakeIssues(comments),
          reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: secret, maxRounds: 2 },
          now: () => '2026-12-01T01:05:00.000Z',
        })
      const noticeSnapshot = () =>
        asOwner(async (c) => ({
          requests: (
            await c.query<{ id: string; revision: number }>(
              'SELECT id,revision FROM managed_decision_request WHERE managed_ticket_task_id=$1',
              [fixture.taskId],
            )
          ).rows,
          task: (
            await c.query<{
              status: string
              pending_decision_id: string
              pending_decision_revision: number
              control_generation: number
            }>(
              'SELECT status,pending_decision_id,pending_decision_revision,control_generation FROM managed_ticket_task WHERE id=$1',
              [fixture.taskId],
            )
          ).rows[0],
          notices: (
            await c.query<{ key: string }>(
              "SELECT dedupe_key AS key FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human' ORDER BY id",
              [fixture.workflowId],
            )
          ).rows,
        }))
      const start = await noticeSnapshot()
      expect(start.notices).toHaveLength(1)
      expect(await poll([comment(OTHER_SHA, 5891)])).toMatchObject({ ok: true, value: [] })
      expect(await noticeSnapshot()).toEqual(start)
      const current = comment(fixture.headSha, 5892)
      expect(await poll([current])).toMatchObject({
        ok: true,
        value: [{ outcome: 'limit_reached', commentId: 5892 }],
      })
      const after = await noticeSnapshot()
      expect(after.requests).toEqual(start.requests)
      expect(after.task).toEqual(start.task)
      expect(after.notices).toHaveLength(2)
      expect(after.notices[1]?.key).toContain(`${original.value.id}:pr-rework-limit-2:`)
      expect(await poll([current])).toMatchObject({ ok: true, value: [] })
      expect(await noticeSnapshot()).toEqual(after)
      if (state === '投递前已答') {
        await asOwner((c) =>
          resolveDecisionRequestByHumanInTx(c, {
            requestId: original.value.id,
            revision: original.value.revision,
            optionIndex: 1,
            rationale: '隔离夹具拒绝当前 PR',
            now: '2026-12-01T01:05:10.000Z',
          }),
        )
      }
      if (state === '等待节点已不属当前图') {
        await asOwner(async (c) => {
          await c.query(
            "INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan) VALUES ($1,2,$2,'{}'::jsonb)",
            [fixture.workflowId, 'b'.repeat(64)],
          )
          await c.query('UPDATE managed_workflow SET current_graph_version=2 WHERE id=$1', [
            fixture.workflowId,
          ])
        })
        expect(await noticeSnapshot()).toEqual(after)
      }
      const fake = fakeIssues([])
      const send = vi.fn(fake.createIssueComment)
      await drainIssueWriteback({ ...fake, createIssueComment: send }, '2026-12-01T01:06:00.000Z', {
        workflowId: fixture.workflowId,
      })
      expect(send).toHaveBeenCalledTimes(state === '当前待答' ? 2 : 0)
      if (state === '当前待答') expect(send.mock.calls[1]?.[2]).toContain('再次收到 trusted-bot')
      if (state === '等待节点已不属当前图') {
        const suppressions = await asOwner((c) =>
          c.query<{ reason: string }>(
            `SELECT payload->>'suppression_reason' AS reason FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackApplied'
             AND payload->>'suppressed_waiting_notice'='true' ORDER BY seq`,
            [fixture.workflowId],
          ),
        )
        expect(suppressions.rows).toEqual([
          { reason: 'not_current_owner_wait' },
          { reason: 'not_current_owner_wait' },
        ])
      }
    },
  )

  it('high_autonomy 未显式设 KEEL_REVIEW_MAX_ROUNDS 时，新提交上的新外部意见可跨过 2 轮返工；重复同意见或回滚 diff 立即停 WAITING_HUMAN (#507)', async () => {
    const sha3 = 'e'.repeat(40)
    const sha4 = 'f'.repeat(40)
    const ctx = await seedManagedPrTask({ status: 'PR_READY', prReworkCount: 2, headSha: sha3 })
    let policyId = ''
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [ctx.repoId])
      const polRow = await c.query<{ id: string }>(
        'SELECT id FROM managed_delegation_policy WHERE project_id=$1 LIMIT 1',
        [ctx.repoId],
      )
      policyId = polRow.rows[0]?.id ?? ''
      if (policyId === '') throw new Error('missing policy row')
      // 写入历史两轮不同提交及对应 check_target（供 diff_digest 震荡校验使用）
      for (const [idx, priorSha, body] of [
        [1, '1'.repeat(40), '第一轮：请修复边界校验'],
        [2, '2'.repeat(40), '第二轮：请补充空指针防护 at 2026-12-01T00:30:00Z (20ms)'],
      ] as const) {
        const revIntentId = randomUUID()
        const revPermitId = randomUUID()
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
           ) VALUES($1,$2,$3,$3,'push_and_pr','https://github.com/acme/widget.git','main','ai/t1',$4,$5,'production','reversible','["repo"]'::jsonb,'t','b',$6)`,
          [revIntentId, ctx.taskId, ctx.repoId, priorSha, `${idx}`.repeat(64), `rev-int-${idx}`],
        )
        await c.query(
          `INSERT INTO managed_execution_permit(
             id, action_intent_id, project_id, repo_id, action, authorization_kind,
             authorization_id, authorization_version, authorization_rule_id, authorization_digest,
             authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
             required_checks, environment, idempotency_key, issued_at, expires_at
           ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,0,0,'{}'::jsonb,$6,$7,$8,'[]'::jsonb,'production',$9,$10,$11)`,
          [
            revPermitId,
            revIntentId,
            ctx.repoId,
            policyId,
            '3'.repeat(64),
            priorSha,
            `${idx}`.repeat(64),
            '4'.repeat(64),
            `rev-perm-${idx}`,
            NOW,
            '2026-12-01T02:00:00.000Z',
          ],
        )
        await c.query(
          `INSERT INTO managed_check_target(
             id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
             base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
             pr_number, pr_url, required_checks, status, deadline_at, created_at
           ) VALUES($1,$2,$3,$4,$5,$5,'https://github.com/acme/widget.git','main','ai/t1',$6,$7,$8,1,42,'https://github.com/acme/widget/pull/42','[]'::jsonb,'CHECKING','2026-12-01T02:00:00.000Z'::timestamptz,$9)`,
          [
            randomUUID(),
            revIntentId,
            revPermitId,
            ctx.taskId,
            ctx.repoId,
            priorSha,
            `${idx}`.repeat(64),
            policyId,
            `2026-12-01T00:${idx}0:00.000Z`,
          ],
        )
        await c.query(
          `INSERT INTO managed_pr_review_revision
           (task_id, repo_id, pr_number, comment_id, head_sha, reviewer, sanitized_body, revision_round, outcome, created_at, updated_at)
           VALUES ($1,$2,42,$3,$4,'trusted-bot',$5,$6,'revising',$7::timestamptz,$7::timestamptz)`,
          [ctx.taskId, ctx.repoId, 100 + idx, priorSha, body, idx, `2026-12-01T00:${idx}5:00.000Z`],
        )
      }
    })

    // 1. 正例：第 3 轮出现全新实质意见 -> 在未显式配置 maxRounds 时继续 revising（round=3 > 2），并扩展内部切片 max_attempts
    const round3Res = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues([
        {
          id: 301,
          author: 'trusted-bot',
          body: `第三轮新意见：请补充并发锁重试单测\n<!-- review:v1 verdict=changes sha=${sha3} -->`,
          createdAt: '2026-12-01T01:05:00.000Z',
        },
      ]),
      reviewRework: {
        trustedReviewers: ['trusted-bot'],
        hmacSecret: '',
        maxRounds: 2,
        explicitMaxRounds: false,
      },
      now: () => NOW,
    })
    expect(round3Res.ok).toBe(true)
    if (!round3Res.ok) return
    expect(round3Res.value[0]?.outcome).toBe('revising')
    expect(round3Res.value[0]?.round).toBe(3)

    const afterRound3 = await asRole('keel_control', (c) =>
      c.query<{ status: string; pr_rework_count: number; max_attempts: number }>(
        'SELECT status, pr_rework_count, max_attempts FROM managed_ticket_task WHERE id=$1',
        [ctx.taskId],
      ),
    )
    expect(afterRound3.rows[0]?.status).toBe('READY')
    expect(afterRound3.rows[0]?.pr_rework_count).toBe(3)
    expect(afterRound3.rows[0]?.max_attempts).toBeGreaterThanOrEqual(5)

    // 2. 负例：第 4 轮虽产生新 commit(sha4)，但外部意见仅改时间戳/耗时/空白重述第 2 轮意见 -> limit_reached + WAITING_HUMAN，绝不放行合并
    await asOwner(async (c) => {
      const i4 = randomUUID()
      const p4 = randomUUID()
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
         ) VALUES($1,$2,$3,$3,'push_and_pr','https://github.com/acme/widget.git','main','ai/t1',$4,$5,'production','reversible','["repo"]'::jsonb,'t4','b4',$6)`,
        [i4, ctx.taskId, ctx.repoId, sha4, '9'.repeat(64), `rev-int-4`],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
           id, action_intent_id, project_id, repo_id, action, authorization_kind,
           authorization_id, authorization_version, authorization_rule_id, authorization_digest,
           authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
           required_checks, environment, idempotency_key, issued_at, expires_at
         ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,0,0,'{}'::jsonb,$6,$7,$8,'[]'::jsonb,'production',$9,$10,$11)`,
        [
          p4,
          i4,
          ctx.repoId,
          policyId,
          '3'.repeat(64),
          sha4,
          '9'.repeat(64),
          '4'.repeat(64),
          'rev-perm-4',
          NOW,
          '2026-12-01T02:00:00.000Z',
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target(
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, deadline_at, created_at
         ) VALUES($1,$2,$3,$4,$5,$5,'https://github.com/acme/widget.git','main','ai/t1',$6,$7,$8,1,42,'https://github.com/acme/widget/pull/42','[]'::jsonb,'CHECKING','2026-12-01T02:00:00.000Z'::timestamptz,$9)`,
        [
          randomUUID(),
          i4,
          p4,
          ctx.taskId,
          ctx.repoId,
          sha4,
          '9'.repeat(64),
          policyId,
          '2026-12-01T01:10:00.000Z',
        ],
      )
      await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [ctx.taskId])
    })

    const repeatFeedbackRes = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues([
        {
          id: 401,
          author: 'trusted-bot',
          body: `  第二轮：请补充空指针防护   at 2026-12-01T01:15:00Z (95ms) \n<!-- review:v1 verdict=changes sha=${sha4} -->`,
          createdAt: '2026-12-01T01:15:00.000Z',
        },
      ]),
      reviewRework: {
        trustedReviewers: ['trusted-bot'],
        hmacSecret: '',
        maxRounds: 2,
        explicitMaxRounds: false,
      },
      now: () => '2026-12-01T01:16:00.000Z',
    })
    expect(repeatFeedbackRes.ok).toBe(true)
    if (!repeatFeedbackRes.ok) return
    expect(repeatFeedbackRes.value[0]?.outcome).toBe('limit_reached')

    const halted = await asRole('keel_control', (c) =>
      c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [ctx.taskId],
      ),
    )
    expect(halted.rows[0]?.status).toBe('WAITING_HUMAN')
    expect(halted.rows[0]?.last_error).toContain('PR_REWORK_LIMIT')

    // 3. 负例：即使有新意见，若策略被撤销仍阻止返工
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const ctxRevoked = await seedManagedPrTask({
      status: 'PR_READY',
      prReworkCount: 0,
      headSha: '8'.repeat(40),
    })
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
        ctxRevoked.repoId,
      ])
    })
    await recordDelegationPolicy({
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'revoked-pol',
      version: 1,
      project_id: ctxRevoked.repoId,
      approved_by_owner: 'owner-test',
      approved_at: NOW,
      valid_from: NOW,
      created_at: NOW,
      rules: [
        {
          id: 'r-del',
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
          required_checks: [],
          mode: 'delegated',
        },
      ],
    } as never)
    const polRows = await asOwner((c) =>
      c.query<{ id: string }>(`SELECT id FROM managed_delegation_policy WHERE project_id=$1`, [
        ctxRevoked.repoId,
      ]),
    )
    for (const row of polRows.rows) {
      const revoked = await revokeDelegationPolicy(
        row.id,
        'owner-test',
        'revoke during pr review',
        NOW,
      )
      if (!revoked.ok) {
        await asOwner((c) =>
          c.query(
            `UPDATE managed_delegation_policy SET revoked_at=$2, revoked_by='owner-test', revocation_reason='revoke' WHERE id=$1`,
            [row.id, NOW],
          ),
        )
      }
    }
    const revokedPoll = await pollManagedPrReviewReworkOnce({
      issues: fakeIssues([
        {
          id: 501,
          author: 'trusted-bot',
          body: `新评审意见\n<!-- review:v1 verdict=changes sha=${'8'.repeat(40)} -->`,
          createdAt: NOW,
        },
      ]),
      reviewRework: {
        trustedReviewers: ['trusted-bot'],
        hmacSecret: '',
        maxRounds: 2,
        explicitMaxRounds: false,
      },
      now: () => NOW,
    })
    if (!revokedPoll.ok) throw new Error(revokedPoll.error.detail)
    expect(revokedPoll.ok).toBe(true)
    if (!revokedPoll.ok) return
    expect(revokedPoll.value.find((item) => item.taskId === ctxRevoked.taskId)?.outcome).toBe(
      'limit_reached',
    )
  })
})

async function createGitPrFixture(opts: {
  readonly remoteUrl: string
  readonly issueRef: string
  readonly status?: 'CHECKING' | 'PR_READY'
  readonly prNumber?: number
}) {
  const dir = await mkdtemp(join(tmpdir(), 'keel-pr-poll-544-'))
  tempDirsToClean.push(dir)
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Keel Test',
    GIT_AUTHOR_EMAIL: 'keel@example.test',
    GIT_COMMITTER_NAME: 'Keel Test',
    GIT_COMMITTER_EMAIL: 'keel@example.test',
  }
  const gitCmd = async (cwd: string, ...args: string[]) =>
    (await runExec('git', ['-C', cwd, ...args], { encoding: 'utf8', env })).stdout.trim()

  const bare = join(dir, 'origin.git')
  const wt = join(dir, 'wt')
  await mkdir(bare, { recursive: true })
  await mkdir(wt, { recursive: true })
  await runExec('git', ['init', '--bare', bare], { env })
  await runExec('git', ['init', '-b', 'main', wt], { env })
  await writeFile(join(wt, 'src.ts'), 'export const v = 0\n')
  await gitCmd(wt, 'add', '-A')
  await gitCmd(wt, 'commit', '-m', 'chore: init')
  await gitCmd(wt, 'remote', 'add', 'origin', bare)
  await gitCmd(wt, 'push', '-u', 'origin', 'main')
  const baseSha = await gitCmd(wt, 'rev-parse', 'HEAD')
  await gitCmd(wt, 'checkout', '-b', 'ai/t1')
  await writeFile(join(wt, 'src.ts'), 'export const v = 1\n')
  await gitCmd(wt, 'add', '-A')
  await gitCmd(wt, 'commit', '-m', 'feat: change 1')
  await gitCmd(wt, 'push', '-u', 'origin', 'ai/t1')
  const headSha = await gitCmd(wt, 'rev-parse', 'HEAD')

  const { diffDigest } = await import('./ticket-workspace.js')
  const digestRes = await diffDigest(wt, baseSha, headSha)
  if (!digestRes.ok) throw new Error(digestRes.error.detail)

  const repoId = randomUUID()
  const taskId = randomUUID()
  const workflowId = randomUUID()
  const nodeId = randomUUID()
  const intentId = randomUUID()
  const permitId = randomUUID()
  const targetId = randomUUID()
  const policyId = randomUUID()
  const prNumber = opts.prNumber ?? 42
  const pkgDigest = 'c'.repeat(64)

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, issue_writeback, autonomy_preset)
       VALUES($1, 'github', $2, 'main', 'comment', 'high_autonomy')`,
      [repoId, opts.remoteUrl],
    )
    await c.query(
      `INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb) ON CONFLICT DO NOTHING`,
      [pkgDigest],
    )
    await c.query(
      `INSERT INTO managed_delegation_policy(
         id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
       ) VALUES($1, 'p544', 1, $2, 'owner', $3, $3, $4::jsonb, $3)`,
      [
        policyId,
        repoId,
        NOW,
        JSON.stringify([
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
            required_checks: [],
            mode: 'delegated',
          },
          {
            id: 'merge-pr',
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
            resource_selectors: [opts.remoteUrl, 'base:main'],
            environments: ['production'],
            reversibility: 'partially_reversible',
            impact_limits: {
              environments: ['production'],
              reversibilities: ['partially_reversible'],
              max_affected_resources: 4,
            },
            budget_limits: {},
            required_evidence: [],
            required_checks: [],
            mode: 'delegated',
          },
        ]),
      ],
    )
    await c.query(
      `INSERT INTO managed_ticket_task(
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts, pr_rework_count
       ) VALUES($1,$2,$3,'T-1','Isolation Test',$4,$5,'land',$6,'merged',1,5,0)`,
      [taskId, repoId, pkgDigest, baseSha, wt, opts.status ?? 'PR_READY'],
    )
    const verifyResult = {
      schema_version: '1.0',
      stage: 'verify',
      verdict: 'pass',
      summary: 'ok',
      checks: [{ name: 'test', command: 'echo ok', exit_code: 0, passed: true }],
    }
    const verifyEvidence = {
      git: { diff_digest: digestRes.value, commit: headSha },
    }
    await c.query(
      `INSERT INTO managed_ticket_stage(
         id, task_id, stage, attempt, status, package_digest, baseline_commit,
         input_commit, output_commit, input_digest, output_digest, evidence_digest, result, evidence
       ) VALUES($1,$2,'verify',1,'SUCCEEDED',$3,$4,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
      [
        randomUUID(),
        taskId,
        pkgDigest,
        baseSha,
        headSha,
        digestRes.value,
        sha256CanonicalJson(verifyResult),
        sha256CanonicalJson(verifyEvidence),
        JSON.stringify(verifyResult),
        JSON.stringify(verifyEvidence),
      ],
    )
    const reviewResult = {
      schema_version: '1.0',
      stage: 'review',
      status: 'completed',
      summary: 'ok',
      review: {
        verdict: 'approve',
        findings: [],
      },
    }
    const reviewEvidence = {
      git: { diff_digest: digestRes.value, commit: headSha },
      review_gate: {
        reviewed_commit: headSha,
        diff_digest: digestRes.value,
        open_findings: 0,
      },
    }
    await c.query(
      `INSERT INTO managed_ticket_stage(
         id, task_id, stage, attempt, status, package_digest, baseline_commit,
         input_commit, output_commit, input_digest, output_digest, evidence_digest, result, evidence
       ) VALUES($1,$2,'review',1,'SUCCEEDED',$3,$4,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
      [
        randomUUID(),
        taskId,
        pkgDigest,
        baseSha,
        headSha,
        digestRes.value,
        sha256CanonicalJson(reviewResult),
        sha256CanonicalJson(reviewEvidence),
        JSON.stringify(reviewResult),
        JSON.stringify(reviewEvidence),
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow(
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status
       ) VALUES($1,$2,$3,$4,$5,$6,'iso test','["src"]'::jsonb,$7,'merged','RUNNING')`,
      [workflowId, repoId, pkgDigest, '1'.repeat(64), baseSha, dir, opts.issueRef],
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
       ) VALUES($1,$2,1,'n1','T-1','Isolation Test','XS','["src"]'::jsonb,'[]'::jsonb,'["ok"]'::jsonb,'WAITING_GATEWAY',$3)`,
      [nodeId, workflowId, taskId],
    )
    await c.query(
      `INSERT INTO managed_action_intent(
         id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
         head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
       ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/t1',$5,$6,'production','reversible','["repo"]'::jsonb,'title','body',$7)`,
      [intentId, taskId, repoId, opts.remoteUrl, headSha, digestRes.value, `intent:${intentId}`],
    )
    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action, authorization_kind,
         authorization_id, authorization_version, authorization_rule_id, authorization_digest,
         authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
         required_checks, environment, idempotency_key, issued_at, expires_at
       ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'push-and-pr',$5,0,0,'{}'::jsonb,$6,$7,$8,'[]'::jsonb,'production',$9,$10,$11)`,
      [
        permitId,
        intentId,
        repoId,
        policyId,
        '1'.repeat(64),
        headSha,
        digestRes.value,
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
         pr_number, pr_url, required_checks, status, evidence_digest, deadline_at, created_at
       ) VALUES($1,$2,$3,$4,$5,$5,$6,'main','ai/t1',$7,$8,$9,1,$10,$11,'[]'::jsonb,$12,$13,$14,$15)`,
      [
        targetId,
        intentId,
        permitId,
        taskId,
        repoId,
        opts.remoteUrl,
        headSha,
        digestRes.value,
        policyId,
        prNumber,
        `${opts.remoteUrl.replace(/\.git$/, '')}/pull/${prNumber}`,
        (opts.status ?? 'PR_READY') === 'PR_READY' ? 'READY' : 'CHECKING',
        (opts.status ?? 'PR_READY') === 'PR_READY' ? 'a'.repeat(64) : null,
        '2026-12-01T02:00:00.000Z',
        NOW,
      ],
    )
  })

  return {
    repoId,
    taskId,
    workflowId,
    targetId,
    wt,
    baseSha,
    headSha,
    prNumber,
    remoteUrl: opts.remoteUrl,
  }
}

describe('#544 / #556 PR 外部评审故障隔离、域限流退避与 head_sha 绑定合并门禁', () => {
  it('Repo A 评论截断不阻塞 Repo B 的评审返工、merge_pr 入队与 issue_delivery 回写，且截断恢复前严禁合并 Repo A', async () => {
    const repoA = await createGitPrFixture({
      remoteUrl: 'https://github.com/acme/alpha.git',
      issueRef: 'acme/alpha#11',
      status: 'PR_READY',
      prNumber: 11,
    })
    const repoB = await createGitPrFixture({
      remoteUrl: 'https://github.com/acme/beta.git',
      issueRef: 'acme/beta#22',
      status: 'PR_READY',
      prNumber: 22,
    })

    await asRole('keel_control', async (c) => {
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: repoA.workflowId,
        event: 'accepted',
        now: NOW,
      })
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: repoB.workflowId,
        event: 'accepted',
        now: NOW,
      })
    })

    let repoATruncated = true
    const createdComments: string[] = []
    const issues: IssueGateway = {
      async listIssueComments(remoteUrl, _issueNumber) {
        if (remoteUrl.includes('alpha') && repoATruncated) {
          return ok({ comments: [], truncated: true })
        }
        return ok({ comments: [], truncated: false })
      },
      async createIssueComment(remoteUrl, _number, body) {
        if (remoteUrl.includes('alpha')) {
          return ok({ id: 701, author: 'keel-bot', body, createdAt: NOW })
        }
        createdComments.push(`${remoteUrl}:${body.slice(0, 30)}`)
        return ok({ id: 702, author: 'keel-bot', body, createdAt: NOW })
      },
      async closeIssue() {
        return ok(undefined)
      },
      async issueActor() {
        return ok('keel-bot')
      },
    }

    const reviewRework = {
      trustedReviewers: ['trusted-bot'],
      hmacSecret: '',
      maxRounds: 2,
    }
    const mergeCalls: number[] = []
    const observeFixturePr = vi.fn(
      async (input: PullRequestStateInput): Promise<Result<PullRequestState>> => {
        const repo = [repoA, repoB].find(
          (candidate) =>
            candidate.repoId === input.repoId &&
            candidate.remoteUrl === input.remoteUrl &&
            candidate.prNumber === input.number,
        )
        if (repo === undefined) return err(makeError('NOT_FOUND', '缺少对应仓库与 PR 的夹具'))
        const merged = mergeCalls.includes(repo.prNumber)
        return ok({
          number: repo.prNumber,
          url: `${repo.remoteUrl.replace(/\.git$/, '')}/pull/${repo.prNumber}`,
          state: merged ? 'closed' : 'open',
          merged,
          mergedAt: null,
          mergeSha: merged ? '9'.repeat(40) : null,
          closedAt: null,
          headBranch: 'ai/t1',
          headSha: repo.headSha,
          baseBranch: 'main',
          baseSha: repo.baseSha,
        })
      },
    )
    const outbox = createOutboxComponent({
      deps: {
        push: {
          push: async () => ok({ headSha: repoB.headSha }),
          inspect: async () => ok({ ahead: 0, behind: 0 }),
        } as never,
        pullRequests: {
          createPullRequest: vi.fn(),
          getPullRequest: observeFixturePr,
          mergePullRequest: vi.fn(async (input: { readonly prNumber: number }) => {
            mergeCalls.push(input.prNumber)
            return ok({ merged: true, sha: '9'.repeat(40), message: 'Pull Request merged' })
          }),
          deleteBranch: vi.fn(async () => ok(true)),
        } as never,
      },
      issues,
    })
    const pullRequestStates = { getPullRequest: observeFixturePr }
    const [reader] = createGitHubReadComponents({
      checks: {
        checks: {
          observeRequiredChecks: async () => err(makeError('NOT_FOUND', '暂无待检查目标')),
        },
      },
      issues,
      pullRequestStates,
      reviewRework,
      checkIntervalMs: 1_000,
      issueScanIntervalMs: 60_000,
    })
    const readContext = {
      stop: createStopToken(),
      now: () => '2026-12-01T01:05:00.000Z',
      instanceId: 'observer-544',
      heartbeat: async () => undefined,
    }
    const observeReviewRound = async (now: () => string) => {
      const stop = createStopToken()
      let snapshot: Parameters<NonNullable<ServiceComponentContext['reportHealth']>>[0] | undefined
      let seenPrReview = false
      let seenSpecSupplements = false
      // pr_review 与 spec_supplements 并行共享同一 issues 网关；需等两条读取泳道本轮均落盘再停，
      // 避免首轮截断写入 spec_sync_status='incomplete' 后、恢复轮尚未同步完成即提前 stop 引发竞态。
      await reader?.run?.({
        ...readContext,
        now,
        stop,
        async reportHealth(report) {
          if (report.checkpoint?.read_phase === 'pr_review') {
            snapshot = report
            seenPrReview = true
          }
          if (report.checkpoint?.read_phase === 'spec_supplements') {
            seenSpecSupplements = true
          }
          if (seenPrReview && seenSpecSupplements) {
            stop.request()
          }
        },
      })
      return snapshot
    }
    const observation1 = await observeReviewRound(readContext.now)
    expect(observation1?.reasonCode).toBe('CONFLICT')
    expect(observation1?.checkpoint).toMatchObject({
      phase: 'github_read',
      pr_review_failed_count: 1,
    })
    expect(mergeCalls).toEqual([])
    const advance1 = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates,
      reviewRework,
      now: readContext.now,
    })
    expect(advance1.ok).toBe(true)
    const tick1 = await outbox.tick?.(readContext)
    expect(tick1?.worked).toBe(true)
    expect(tick1?.checkpoint).toMatchObject({ phase: 'outbox', writebacks_delivered: 1 })

    // Repo A 必须保持 PR_READY 且绝对没有 merge_pr outbox；Repo B 已完成 merge_pr 并进入 MERGED
    const stateAfterTick1 = await asRole('keel_control', async (c) => {
      const taskA = await c.query<{ status: string; handoff: Record<string, unknown> }>(
        'SELECT status, handoff FROM managed_ticket_task WHERE id=$1',
        [repoA.taskId],
      )
      const taskB = await c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [repoB.taskId],
      )
      const intentA = await c.query(
        `SELECT 1 FROM managed_action_intent WHERE task_id=$1 AND action='merge_pr'`,
        [repoA.taskId],
      )
      return {
        taskA: taskA.rows[0],
        taskB: taskB.rows[0],
        intentACount: intentA.rowCount,
      }
    })
    expect(stateAfterTick1.taskA?.status).toBe('PR_READY')
    expect(stateAfterTick1.taskA?.handoff).toMatchObject({
      external_pr_review: {
        head_sha: repoA.headSha,
        status: 'incomplete',
        truncated: true,
      },
    })
    expect(stateAfterTick1.intentACount).toBe(0)
    expect(stateAfterTick1.taskB).toEqual({ status: 'MERGED', last_error: null })
    expect(mergeCalls).toEqual([22])
    expect(observeFixturePr).toHaveBeenCalledWith({
      repoId: repoB.repoId,
      remoteUrl: repoB.remoteUrl,
      number: repoB.prNumber,
    })
    expect(createdComments.length).toBeGreaterThanOrEqual(1)

    // check_gateway 在截断/未观测状态下同样禁止释放 merge_pr
    const repoCheckA = await createGitPrFixture({
      remoteUrl: 'https://github.com/acme/alpha-check.git',
      issueRef: 'acme/alpha-check#33',
      status: 'CHECKING',
      prNumber: 33,
    })
    const cgBlocked = await runCheckGatewayOnce({
      checks: {
        observeRequiredChecks: async (input: { readonly observedAt: string }) =>
          ok({
            headBranch: 'ai/t1',
            baseBranch: 'main',
            headSha: repoCheckA.headSha,
            observedAt: input.observedAt,
            checks: [],
          }),
        getPullRequest: async () =>
          ok({
            number: 33,
            url: 'https://github.com/acme/alpha-check/pull/33',
            state: 'open',
            merged: false,
            headSha: repoCheckA.headSha,
            baseBranch: 'main',
            baseSha: repoCheckA.baseSha,
          }),
      } as never,

      now: () => '2026-12-01T01:06:00.000Z',
    })
    expect(cgBlocked.ok).toBe(true)
    const stillBlocked = await evaluateAndQueueMergeForReadyTicket({
      taskId: repoCheckA.taskId,
      reviewRework,
      now: () => '2026-12-01T01:06:00.000Z',
    })
    expect(stillBlocked.ok).toBe(true)
    if (!stillBlocked.ok) throw new Error(stillBlocked.error.detail)
    expect(stillBlocked.value.filter((item) => item.outcome !== 'SKIPPED')).toEqual([])
    expect(mergeCalls).toEqual([22])
    const intentCheckAfter = await asRole('keel_control', (c) =>
      c.query(`SELECT 1 FROM managed_action_intent WHERE task_id=$1 AND action='merge_pr'`, [
        repoCheckA.taskId,
      ]),
    )
    expect(intentCheckAfter.rowCount).toBe(0)
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1`, [repoCheckA.taskId]),
    )

    // 当 Repo A 恢复分页完整读取且检测到 pass 后，clean 状态放行当前 headSha；但切换新 headSha 后旧 clean 绝不放行新提交
    repoATruncated = false
    const recoveredContext = { ...readContext, now: () => '2026-12-01T01:07:00.000Z' }
    const observation2 = await observeReviewRound(recoveredContext.now)
    expect(observation2?.reasonCode).toBeNull()
    const advance2 = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates,
      reviewRework,
      now: recoveredContext.now,
    })
    expect(advance2.ok).toBe(true)
    const tick2 = await outbox.tick?.(recoveredContext)
    expect(tick2?.reasonCode).toBeUndefined()
    expect(mergeCalls).toEqual([22, 11])
    const cleanA = await asRole('keel_control', (c) =>
      c.query<{ status: string; handoff: Record<string, unknown> }>(
        'SELECT status, handoff FROM managed_ticket_task WHERE id=$1',
        [repoA.taskId],
      ),
    )
    expect(cleanA.rows[0]?.status).toBe('MERGED')
    expect(cleanA.rows[0]?.handoff).toMatchObject({
      external_pr_review: {
        head_sha: repoA.headSha,
        status: 'clean',
      },
    })

    // 假设已有旧 SHA 的 clean 结论且新 PR head 已切换到 repoNewHead.headSha，evaluateAndQueueMergeForReadyTicket 仍拒绝用旧 SHA 的 clean 放行新提交
    const repoNewHead = await createGitPrFixture({
      remoteUrl: 'https://github.com/acme/alpha-new-head.git',
      issueRef: 'acme/alpha-new-head#44',
      status: 'PR_READY',
      prNumber: 44,
    })
    const staleOldSha = 'd'.repeat(40)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET handoff = COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('external_pr_review', $2::jsonb)
         WHERE id=$1`,
        [
          repoNewHead.taskId,
          JSON.stringify({
            pr_number: 44,
            head_sha: staleOldSha,
            status: 'clean',
            verdict: 'pass',
            observed_at: NOW,
          }),
        ],
      ),
    )
    const blockedNewSha = await evaluateAndQueueMergeForReadyTicket({
      taskId: repoNewHead.taskId,
      reviewRework,
      now: () => '2026-12-01T01:08:00.000Z',
    })
    expect(blockedNewSha.ok && blockedNewSha.value[0]).toMatchObject({
      taskId: repoNewHead.taskId,
      outcome: 'SKIPPED',
      reasons: ['EXTERNAL_PR_REVIEW_UNOBSERVED'],
    })
  })

  it('429 限流按域名退避不打穿同域其他 PR，同时不阻塞其他域名与 >32 跨仓有界游标推进（#556）', async () => {
    const ghesPrs: Array<Awaited<ReturnType<typeof createGitPrFixture>>> = []
    for (let i = 0; i < 3; i += 1) {
      ghesPrs.push(
        await createGitPrFixture({
          remoteUrl: `https://acme.ghe.com/org/r${i}.git`,
          issueRef: `org/r${i}#${100 + i}`,
          status: 'CHECKING',
          prNumber: 100 + i,
        }),
      )
    }
    const pubRepo = await createGitPrFixture({
      remoteUrl: 'https://github.com/acme/public-ok.git',
      issueRef: 'acme/public-ok#200',
      status: 'PR_READY',
      prNumber: 200,
    })

    const ghesCalls: string[] = []
    const issues: IssueGateway = {
      async listIssueComments(remoteUrl, prNumber) {
        if (remoteUrl.includes('acme.ghe.com')) {
          ghesCalls.push(`${remoteUrl}#${prNumber}`)
          return err(
            makeError('HARNESS_UNAVAILABLE', 'GitHub API HTTP 429 rate-limit; retry-after=120'),
          )
        }
        return ok({
          comments: [
            {
              id: 8801,
              author: 'trusted-bot',
              body: `需要修复边界\n<!-- review:v1 verdict=changes sha=${pubRepo.headSha} -->`,
              createdAt: '2026-12-01T01:04:00.000Z',
            },
          ],
          truncated: false,
        })
      },
      async createIssueComment(_r, _n, body) {
        return ok({ id: 901, author: 'keel-bot', body, createdAt: NOW })
      },
      async closeIssue() {
        return ok(undefined)
      },
      async issueActor() {
        return ok('keel-bot')
      },
    }

    const report = await pollManagedPrReviewReworkDetailedOnce({
      issues,
      reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: '', maxRounds: 2 },
      now: () => '2026-12-01T01:05:00.000Z',
    })
    expect(report.ok).toBe(true)
    if (!report.ok) return
    // 同域名第 1 次 429 后，剩余 2 个同域仓库在退避窗内跳过网络调用
    expect(ghesCalls.length).toBe(1)
    expect(report.value.skippedByDomainBackoff).toBe(2)
    expect(report.value.failures.length).toBe(3)
    expect(report.value.failures[0]?.retryAt).toBe('2026-12-01T01:07:00.000Z')
    // 其他域 github.com 不受影响正常消费 changes
    expect(report.value.outcomes).toEqual([
      expect.objectContaining({
        taskId: pubRepo.taskId,
        outcome: 'revising',
      }),
    ])
  })

  it('#556 超过 32 条跨仓候选且伴随 noisy failure 时，在有限轮次（<=2）内覆盖全部健康仓库候选', async () => {
    resetPrReviewPollerState()
    const noisyRepo = await seedManagedPrTask({
      status: 'CHECKING',
      headSha: '1'.repeat(40),
    })
    // 在同一个 noisyRepo 或普通仓再额外插入 34 个同 updated_at 候选 + 最后一个 healthRepo 候选
    const healthyTarget = await seedManagedPrTask({
      status: 'CHECKING',
      headSha: '2'.repeat(40),
    })
    const extraTaskIds: string[] = []
    for (let i = 0; i < 34; i += 1) {
      const tid = randomUUID()
      extraTaskIds.push(tid)
      const aid = randomUUID()
      const pid = randomUUID()
      const ctid = randomUUID()
      const sha = `${String(i).padStart(2, '0')}${'9'.repeat(38)}`
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts, pr_rework_count, updated_at
           ) VALUES($1,$2,$3,$4,$5,$6,'/tmp/wt','land','CHECKING','merged',1,5,0,$7)`,
          [tid, noisyRepo.repoId, 'c'.repeat(64), `T-EX-${i}`, `Extra ${i}`, '0'.repeat(40), NOW],
        )
        await c.query(
          `INSERT INTO managed_action_intent(
             id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
           ) VALUES($1,$2,$3,$3,'push_and_pr','https://github.com/acme/noisy.git','main',$4,$5,$6,'production','reversible','["repo"]'::jsonb,'title','body',$7)`,
          [aid, tid, noisyRepo.repoId, `ai/ex-${i}`, sha, 'd'.repeat(64), `intent:${aid}`],
        )
        await c.query(
          `INSERT INTO managed_execution_permit(
             id, action_intent_id, project_id, repo_id, action, authorization_kind,
             authorization_id, authorization_version, authorization_rule_id, authorization_digest,
             authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
             required_checks, environment, idempotency_key, issued_at, expires_at
           )
           SELECT $1,$2,$3,$3,'push_and_pr','delegation_policy',p.id,1,'r1',$4,0,0,'{}'::jsonb,$5,$6,$7,'[]'::jsonb,'production',$8,$9,$10
           FROM managed_delegation_policy p WHERE p.project_id=$3 LIMIT 1`,
          [
            pid,
            aid,
            noisyRepo.repoId,
            '1'.repeat(64),
            sha,
            'd'.repeat(64),
            '2'.repeat(64),
            `permit:${pid}`,
            NOW,
            '2026-12-01T02:00:00.000Z',
          ],
        )
        await c.query(
          `INSERT INTO managed_check_target(
             id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
             base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
             pr_number, pr_url, required_checks, status, deadline_at, created_at
           )
           SELECT $1,$2,$3,$4,$5,$5,'https://github.com/acme/noisy.git','main',$6,$7,$8,p.id,1,$9,$10,'[]'::jsonb,'CHECKING',$11,$12
           FROM managed_delegation_policy p WHERE p.project_id=$5 LIMIT 1`,
          [
            ctid,
            aid,
            pid,
            tid,
            noisyRepo.repoId,
            `ai/ex-${i}`,
            sha,
            'd'.repeat(64),
            500 + i,
            `https://github.com/acme/noisy/pull/${500 + i}`,
            '2026-12-01T02:00:00.000Z',
            NOW,
          ],
        )
      })
    }
    await asOwner((c) =>
      c.query(`UPDATE repo SET remote_url='https://github.com/acme/noisy.git' WHERE id=$1`, [
        noisyRepo.repoId,
      ]),
    )
    await asOwner((c) =>
      c.query(`UPDATE repo SET remote_url='https://github.com/acme/healthy.git' WHERE id=$1`, [
        healthyTarget.repoId,
      ]),
    )

    let healthyPolled = false
    let rounds = 0
    const issues: IssueGateway = {
      async listIssueComments(remoteUrl, prNumber) {
        if (remoteUrl.includes('healthy')) {
          healthyPolled = true
          return ok({
            comments: [
              {
                id: 9901,
                author: 'trusted-bot',
                body: `请修改\n<!-- review:v1 verdict=changes sha=${healthyTarget.headSha} -->`,
                createdAt: NOW,
              },
            ],
            truncated: false,
          })
        }
        return err(makeError('CONFLICT', `noisy pr #${prNumber} read failed`))
      },
      async createIssueComment(_r, _n, body) {
        return ok({ id: 9902, author: 'keel-bot', body, createdAt: NOW })
      },
      async closeIssue() {
        return ok(undefined)
      },
      async issueActor() {
        return ok('keel-bot')
      },
    }

    for (let r = 1; r <= 2; r += 1) {
      rounds = r
      const res = await pollManagedPrReviewReworkDetailedOnce({
        issues,
        reviewRework: { trustedReviewers: ['trusted-bot'], hmacSecret: '', maxRounds: 2 },
        now: () => NOW,
      })
      expect(res.ok).toBe(true)
      expect(res.ok ? res.value.scannedCandidates : 0).toBeLessThanOrEqual(32)
      if (healthyPolled) break
    }
    expect(healthyPolled).toBe(true)
    expect(rounds).toBeLessThanOrEqual(2)
  })
})
