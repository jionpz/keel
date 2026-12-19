import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import type { IssueComment, IssueGateway } from '../contracts/issue-gateway.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { createStopToken } from '../ingress/poller.js'
import {
  drainIssueWriteback,
  enqueueManagedWorkflowWriteback,
  loadKeelPrCommentIds,
} from './issue-writeback.js'
import { createOutboxComponent } from './service/components.js'

const now = '2026-11-12T14:00:00Z'
let workflowId: string
let repoId: string
const pkgDigest = 'a'.repeat(64)

beforeEach(async () => {
  workflowId = randomUUID()
  repoId = randomUUID()
  await asOwner(async (client) => {
    await client.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
    await client.query(
      `INSERT INTO repo (id,provider,remote_url,default_branch)
       VALUES ($1,'github','https://github.example.com/acme/widget.git','main')`,
      [repoId],
    )
    await client.query(
      `INSERT INTO managed_package (digest, body)
       VALUES ($1, '{}'::jsonb)`,
      [pkgDigest],
    )
    await client.query(
      `INSERT INTO managed_workflow
         (id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
          request,scope_paths,external_issue,completion_target,status,current_graph_version,
          created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'/tmp/wf','回写测试','["*"]'::jsonb,'acme/widget#7',
               'merged','READY',0,$6,$6)`,
      [workflowId, repoId, pkgDigest, 'b'.repeat(64), 'c'.repeat(40), now],
    )
  })
})
afterAll(closePool)

function gateway() {
  const comments: IssueComment[] = []
  const create = vi.fn(async (_remote: string, _number: number, body: string) => {
    const comment = {
      id: Math.max(99, ...comments.map((item) => item.id)) + 1,
      body,
      author: 'keel-bot',
      createdAt: now,
    }
    comments.push(comment)
    return ok(comment)
  })
  const close = vi.fn(async () => ok(undefined))
  const listed = vi.fn(async () => ok({ comments: [...comments], truncated: false }))
  const api: IssueGateway = {
    createIssueComment: create,
    closeIssue: close,
    listIssueComments: listed,
    issueActor: async () => ok('keel-bot'),
  }
  return { api, comments, create, close, listed }
}

async function enable(mode = 'comment') {
  await asOwner((client) =>
    client.query('UPDATE repo SET issue_writeback=$2 WHERE id=$1', [repoId, mode]),
  )
}

describe('managed Issue 回写投递', () => {
  it('投递账本只向 control 授权，execution 无读写权限且已退役 keel_ingress 零权限', async () => {
    await expect(
      asRole('keel_execution', (client) => client.query('SELECT * FROM issue_delivery')),
    ).rejects.toMatchObject({ code: '42501' })
    const ingressPriv = await asOwner((client) =>
      client.query<{ allowed: boolean }>(
        `SELECT CASE
           WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keel_ingress')
             THEN has_table_privilege('keel_ingress', 'public.issue_delivery', 'SELECT')
           ELSE false
         END AS allowed`,
      ),
    )
    expect(ingressPriv.rows).toEqual([{ allowed: false }])
    await expect(
      asRole('keel_control', (client) => client.query('DELETE FROM issue_delivery')),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('Outbox 不读 Issue 规格，仍负责下一轮投递及去重', async () => {
    const { api, create } = gateway()
    const getIssue = vi.fn(async () =>
      ok({ number: 7, title: '需求', body: '正文', state: 'open' as const }),
    )
    await enable()
    await asOwner((c) =>
      c.query('UPDATE managed_workflow SET intake_issue_body_digest=$2 WHERE id=$1', [
        workflowId,
        pkgDigest,
      ]),
    )
    const outbox = createOutboxComponent({
      deps: {
        push: { push: vi.fn(), inspect: vi.fn() },
        pullRequests: { createPullRequest: vi.fn() },
      },
      issues: { ...api, getIssue },
    })
    const stop = createStopToken()
    const tickAt = (elapsedMs: number) =>
      outbox.tick?.({
        now: () => new Date(Date.parse(now) + elapsedMs).toISOString(),
        instanceId: 'outbox-test',
        stop,
        heartbeat: async () => undefined,
      })
    await tickAt(0)
    expect(getIssue).not.toHaveBeenCalled()
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    await tickAt(2_000)
    expect(create).toHaveBeenCalledTimes(1)
    await tickAt(60_000)
    expect(getIssue).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('人工处理建议改写成中文，不把文字中引用的内部编号当作执行承诺，相同通知只入队一次', async () => {
    await enable()
    const message = {
      workflowId,
      event: 'waiting_human' as const,
      now,
      requestId: randomUUID(),
      revision: 1,
      actionCategory: 'owner_decision',
      question: '要怎么处理这张任务？',
      options: ['targeted_investigate (option-8): 仅核对记录', '保留兼容方案'],
    }
    for (let i = 0; i < 2; i++) {
      await asRole('keel_control', (c) => enqueueManagedWorkflowWriteback(c, message))
    }
    const rows = await asRole(
      'keel_control',
      async (c) =>
        (
          await c.query<{ body: string }>(
            "SELECT body FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
            [workflowId],
          )
        ).rows,
    )
    expect(rows).toHaveLength(1)
    const body = rows[0]?.body
    expect(body).toContain('先查为什么卡住')
    expect(body).toContain('不能说明答复的实际效果')
    expect(body).toContain('仅核对记录')
    expect(body).toContain('保留兼容方案')
    expect(body).not.toContain('option-8')
  })

  it('默认 off 无出站调用；启用后标记稳定、重放幂等', async () => {
    const { api, create, listed } = gateway()
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    expect(await drainIssueWriteback(api, now)).toBe(0)
    expect(listed).not.toHaveBeenCalled()

    await enable()
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    expect(await drainIssueWriteback(api, now)).toBe(1)
    expect(await drainIssueWriteback(api, now)).toBe(0)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[2]).toContain(
      `<!-- keel:v1 event=accepted workflow=${workflowId} state=ROUTING -->`,
    )
  })

  it('失败留证并在下一轮恢复；远端成功但本地回执丢失不重复评论', async () => {
    const { api, create, listed } = gateway()
    await enable()
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    listed.mockResolvedValueOnce(err(makeError('AUTH_FAILED', 'GitHub 认证失败(HTTP 403)')))
    expect(await drainIssueWriteback(api, now)).toBe(0)

    const failed = await asOwner((client) =>
      client.query(
        `SELECT payload FROM managed_workflow_event WHERE type='ManagedWorkflowWritebackFailed'`,
      ),
    )
    expect(failed.rows[0]?.payload.http_status).toBe('403')

    expect(await drainIssueWriteback(api, now)).toBe(1)
    await asOwner((client) =>
      client.query('UPDATE issue_delivery SET delivered_at=NULL,comment_id=NULL'),
    )
    expect(await drainIssueWriteback(api, now)).toBe(1)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('在途回写完成后停止，接班实例只投递剩余评论', async () => {
    const { api, comments } = gateway()
    await enable()
    await asRole('keel_control', async (client) => {
      await enqueueManagedWorkflowWriteback(client, { workflowId, event: 'accepted', now })
      await enqueueManagedWorkflowWriteback(client, {
        workflowId,
        event: 'pr_opened',
        now,
        pullRequest: { number: 12, url: 'https://github.example.com/acme/widget/pull/12' },
      })
    })
    expect(await drainIssueWriteback(api, now, { shouldStop: () => comments.length > 0 })).toBe(1)
    expect(await drainIssueWriteback(api, now)).toBe(1)
    expect(await drainIssueWriteback(api, now)).toBe(0)
    expect(comments).toHaveLength(2)
  })

  it('comment 不关闭；comment_and_close 仅在权威 DONE 结算后关闭，未结算抑制外写，关闭失败或失收重启不重发/重复关单', async () => {
    const { api, create, close } = gateway()
    const issueClosed = false
    const getIssueMock = vi.fn(async () =>
      ok({
        number: 7,
        title: 'fixture',
        body: 'fixture',
        state: issueClosed ? ('closed' as const) : ('open' as const),
        labels: [],
      }),
    )
    const apiWithGetIssue: IssueGateway = { ...api, getIssue: getIssueMock }

    await enable('comment_and_close')
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId,
        event: 'merged',
        pullRequest: { number: 11, url: 'https://github.example.com/acme/widget/pull/11' },
        mergeSha: 'c'.repeat(40),
        now,
      }),
    )
    // 工作流尚未结算为 DONE 时，投递前复核必须抑制 merged 回写与关单（0 外发投递，队列行已完结抑制）
    expect(await drainIssueWriteback(apiWithGetIssue, now)).toBe(0)
    expect(create).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(await drainIssueWriteback(apiWithGetIssue, now)).toBe(0)

    // 权威结算 DONE + ManagedWorkflowRootVerificationPassed 后，comment_and_close 才会真实外写并在失收重试时不重复关单
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow SET status='DONE', current_graph_version=1 WHERE id=$1`,
        [workflowId],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES ($1,'ManagedWorkflowRootVerificationPassed',$2::jsonb)`,
        [
          workflowId,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: 'merged',
          }),
        ],
      )
    })

    await enable('comment')
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId,
        event: 'merged',
        pullRequest: { number: 12, url: 'https://github.example.com/acme/widget/pull/12' },
        mergeSha: 'd'.repeat(40),
        now,
      }),
    )
    await drainIssueWriteback(apiWithGetIssue, now)
    expect(close).not.toHaveBeenCalled()

    await enable('comment_and_close')
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId,
        event: 'merged',
        pullRequest: { number: 13, url: 'https://github.example.com/acme/widget/pull/13' },
        mergeSha: 'e'.repeat(40),
        now,
      }),
    )
    close.mockResolvedValueOnce(err(makeError('HARNESS_UNAVAILABLE', 'HTTP 503')))
    expect(await drainIssueWriteback(apiWithGetIssue, now)).toBe(0)
    expect(await drainIssueWriteback(apiWithGetIssue, now)).toBe(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenLastCalledWith(
      'https://github.example.com/acme/widget.git',
      7,
      'completed',
    )

    // 模拟上次 closeIssue 远端已成功但响应丢失后重启：先查 getIssue 见 closed，不再重复 closeIssue 或发第二条评论
    const closeCountBeforeRestart = close.mock.calls.length
    const issueClosedApi: IssueGateway = {
      ...api,
      getIssue: vi.fn(async () =>
        ok({
          number: 7,
          title: 'fixture',
          body: 'fixture',
          state: 'closed' as const,
          labels: [],
        }),
      ),
    }
    await asOwner((c) =>
      c.query(
        `UPDATE issue_delivery SET delivered_at=NULL WHERE managed_workflow_id=$1 AND event_name='merged' AND close_reason='completed' AND comment_id IS NOT NULL`,
        [workflowId],
      ),
    )
    expect(await drainIssueWriteback(issueClosedApi, now)).toBe(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(closeCountBeforeRestart)
  })

  it('耗尽重试或评论分页截断均停止外写；loadKeelPrCommentIds 只读已记录 PR 评论 ID', async () => {
    const { api, create, listed } = gateway()
    await enable()
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now }),
    )
    listed.mockResolvedValue(ok({ comments: [], truncated: true }))
    for (let index = 0; index < 6; index++) await drainIssueWriteback(api, now)
    expect(listed).toHaveBeenCalledTimes(5)
    expect(create).not.toHaveBeenCalled()

    await asOwner((c) =>
      c.query(
        `INSERT INTO issue_delivery
           (managed_workflow_id, repo_id, remote_url, issue_number, target_kind, event_name, dedupe_key, body, comment_id, delivered_at, created_at)
         VALUES ($1, $2, 'https://github.example.com/acme/widget.git', 88, 'pr', 'pr_opened', 'pr-test-key', 'body', 777, $3, $3)`,
        [workflowId, repoId, now],
      ),
    )
    const ids = await loadKeelPrCommentIds(repoId, 88)
    expect([...ids]).toEqual([777])
  })

  it('#544 单仓截断或失败不阻塞同一轮 drainIssueWriteback 内其他仓库的投递', async () => {
    const repoB = randomUUID()
    const wfB = randomUUID()
    const { api, create } = gateway()
    await enable()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id,provider,remote_url,default_branch,issue_writeback)
         VALUES ($1,'github','https://github.example.com/acme/other.git','main','comment')`,
        [repoB],
      )
      await c.query(
        `INSERT INTO managed_workflow
           (id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
            request,scope_paths,external_issue,completion_target,status,current_graph_version,
            created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'/tmp/wf-b','回写测试 B','["*"]'::jsonb,'acme/other#9',
                 'merged','READY',0,$6,$6)`,
        [wfB, repoB, pkgDigest, 'b'.repeat(64), 'c'.repeat(40), now],
      )
    })
    await asRole('keel_control', async (c) => {
      await enqueueManagedWorkflowWriteback(c, { workflowId, event: 'accepted', now })
      await enqueueManagedWorkflowWriteback(c, { workflowId: wfB, event: 'accepted', now })
    })
    const isolatedApi: IssueGateway = {
      ...api,
      listIssueComments: async (remoteUrl) =>
        remoteUrl.includes('widget')
          ? ok({ comments: [], truncated: true })
          : ok({ comments: [], truncated: false }),
    }

    expect(await drainIssueWriteback(isolatedApi, now)).toBe(1)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      'https://github.example.com/acme/other.git',
      9,
      expect.any(String),
    )
  })
})
