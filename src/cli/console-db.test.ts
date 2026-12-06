import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { listenTestServer } from '../test-support/http-server.js'
import { createConsoleHandler } from './console.js'

const token = 'console-database-test-token'
let repoId: string

beforeEach(async () => {
  repoId = randomUUID()
  await asOwner(async (client) => {
    await client.query('TRUNCATE repo CASCADE')
    await client.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch)
       VALUES ($1,'local','file:///tmp/console-db','main')`,
      [repoId],
    )
  })
})

afterAll(closePool)

async function withConsole(
  use: (api: (path: string, body?: unknown) => Promise<Response>) => Promise<void>,
) {
  const handler = createConsoleHandler({
    query: (sql, params) =>
      asRole('keel_control', async (client) => (await client.query(sql, [...params])).rows),
    auth: { password: 'console-database-test-password' },
    token,
  })
  const server = createServer((request, response) => {
    handler(request, response).catch(() => response.destroy())
  })
  const { baseUrl: base, fetch, close } = await listenTestServer(server)
  try {
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-keel-console': token },
      body: JSON.stringify({ password: 'console-database-test-password' }),
    })
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
    await use((path, body) =>
      fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-keel-console': token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  } finally {
    await close()
  }
}

describe('控制台真实 PostgreSQL 与 HTTP', () => {
  it('工作流列表与详情读取当前图的 ticket、决策、执行次数和当前轮次进展', async () => {
    const workflowId = randomUUID()
    const ticketId = randomUUID()
    const waitingTicketId = randomUUID()
    const decisionId = randomUUID()
    const stageIds = [randomUUID(), randomUUID(), randomUUID()]
    const packageDigest = 'a'.repeat(64)
    await asOwner(async (client) => {
      await client.query(
        `INSERT INTO managed_package (digest,body) VALUES ($1,'{}') ON CONFLICT DO NOTHING`,
        [packageDigest],
      )
      await client.query(
        `INSERT INTO managed_workflow
         (id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
          request,scope_paths,completion_target,status,current_graph_version,updated_at)
         VALUES ($1,$2,$3,$3,'abcdef1','/tmp/console','托管进展','["src"]',
                 'branch_ready','READY',2,'2026-11-13T01:00:00Z')`,
        [workflowId, repoId, packageDigest],
      )
      for (const version of [1, 2]) {
        await client.query(
          `INSERT INTO managed_workflow_graph (workflow_id,version,plan_digest,plan)
           VALUES ($1,$2,$3,'{}')`,
          [workflowId, version, packageDigest],
        )
      }
      for (const [id, status, stage] of [
        [ticketId, 'RUNNING', 'verify'],
        [waitingTicketId, 'WAITING_HUMAN', 'execute'],
      ]) {
        await client.query(
          `INSERT INTO managed_ticket_task
           (id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
            worktree_path,current_stage,status,updated_at,last_error)
           VALUES ($1::uuid,$2,$3,$1::text,'执行测试','abcdef1','/tmp/ticket',$4,$5,
                   '2026-11-13T02:00:00Z','等待核验')`,
          [id, repoId, packageDigest, stage, status],
        )
      }
      for (const [key, version, id] of [
        ['old', 1, null],
        ['running', 2, ticketId],
        ['waiting', 2, waitingTicketId],
      ]) {
        await client.query(
          `INSERT INTO managed_workflow_node
           (id,workflow_id,graph_version,node_key,ticket_id,ticket_title,ticket_size,
            depends_on,scope_paths,acceptance,status,ticket_task_id,updated_at)
           VALUES ($1,$2,$3,$4,$4,'测试节点','S','[]','["src"]','["通过"]',
                   'WAITING_HUMAN',$5,'2026-11-13T01:00:00Z')`,
          [randomUUID(), workflowId, version, key, id],
        )
      }
      for (const [index, id] of stageIds.entries()) {
        await client.query(
          `INSERT INTO managed_ticket_stage
           (id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
            input_digest,started_at,ended_at)
           VALUES ($1,$2,$3,$4,$5,$6,'abcdef1','abcdef1',$6,$7,$8)`,
          [
            id,
            ticketId,
            index === 2 ? 'verify' : 'execute',
            index + 1,
            index === 2 ? 'RUNNING' : 'SUCCEEDED',
            packageDigest,
            `2026-11-13T02:0${index}:00Z`,
            index === 2 ? null : `2026-11-13T02:0${index}:30Z`,
          ],
        )
      }
      await client.query(
        `INSERT INTO managed_decision_request
         (id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
          decision_key,kind,question,options,impact,action_category,input_digest,status,updated_at)
         VALUES ($1::uuid,1,$1::text,$2,$2,$3,'console-check','recovery','是否继续执行',
                 '[{"id":"continue"},{"id":"stop"}]','{}','local',$4,'PROCESSING',
                 '2026-11-13T03:00:00Z')`,
        [decisionId, repoId, waitingTicketId, packageDigest],
      )
      await client.query(
        `UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=1 WHERE id=$1`,
        [waitingTicketId, decisionId],
      )
      // 后写入旧 stage 的事件不能盖掉当前轮次的进展。
      for (const [stageId, observedAt] of [
        [stageIds[2], '2026-11-13T02:10:00Z'],
        [stageIds[0], '2026-11-13T02:11:00Z'],
      ]) {
        await client.query(
          `INSERT INTO managed_ticket_event (task_id,type,payload,occurred_at)
           VALUES ($1,'ManagedTicketProgress',$2::jsonb,$3)`,
          [
            ticketId,
            JSON.stringify({ stageId, stage: 'verify', kind: 'output', observedAt }),
            observedAt,
          ],
        )
      }
    })
    await withConsole(async (api) => {
      const list = await api('/api/workflows')
      expect(list.status).toBe(200)
      const body = (await list.json()) as {
        workflows: Record<string, unknown>[]
        repos: { id: string; repo: string; provider: string }[]
      }
      expect(body.workflows).toHaveLength(1)
      expect(body.repos).toHaveLength(1)
      expect(body.repos[0]).toMatchObject({
        id: repoId,
        repo: 'file:///tmp/console-db',
        provider: 'local',
      })
      const workflow = body.workflows[0]
      expect(workflow).toMatchObject({
        status: 'READY',
        repo: 'file:///tmp/console-db',
        repo_provider: 'local',
        node_count: 2,
        run_count: 3,
        waiting_human: 0,
      })
      const tickets = workflow?.tickets as Record<string, unknown>[]
      const runningTicket = tickets.find((ticket) => ticket.ticket_task_id === ticketId)
      expect(runningTicket).toMatchObject({
        ticket_status: 'RUNNING',
        current_stage: 'verify',
        run_count: 3,
        stage_status: 'RUNNING',
        last_progress_at: '2026-11-13T02:10:00Z',
        last_status_event: null,
        ticket_error: '等待核验',
      })
      // ManagedTicketProgress 更新 activity_at，但不得污染 status_updated_at。
      expect(Date.parse(String(runningTicket?.activity_at))).toBe(
        Date.parse('2026-11-13T02:10:00Z'),
      )
      expect(Date.parse(String(runningTicket?.status_updated_at))).toBe(
        Date.parse('2026-11-13T02:00:00Z'),
      )
      expect(tickets.find((ticket) => ticket.ticket_task_id === waitingTicketId)).toMatchObject({
        decision_status: 'PROCESSING',
        decision_question: '是否继续执行',
        run_count: 0,
        last_progress_at: null,
      })
      const detail = await api(`/api/workflows/${workflowId}`)
      expect(detail.status).toBe(200)
      expect(((await detail.json()) as { nodes: unknown[] }).nodes).toEqual(tickets)
      const statsRes = await api('/api/stats')
      expect(statsRes.status).toBe(200)
      const statsBody = (await statsRes.json()) as {
        days: unknown[]
        totals: { tasks: number; tasks_done: number; runs: number; cost_usd: string }
      }
      expect(statsBody.days).toHaveLength(14)
      expect(statsBody.totals).toMatchObject({ tasks: 2, tasks_done: 0, runs: 3, cost_usd: '0' })
      await asOwner(async (client) => {
        await client.query(
          `UPDATE managed_decision_request SET status='WAITING_HUMAN',updated_at='2026-11-13T04:00:00Z'
           WHERE id=$1`,
          [decisionId],
        )
        await client.query(`UPDATE managed_ticket_task SET status='PAUSED' WHERE id=$1`, [ticketId])
        await client.query(
          `INSERT INTO managed_ticket_event (task_id,type,payload,occurred_at)
           VALUES ($1,'ManagedTicketPaused','{}'::jsonb,'2026-11-13T03:30:00Z')`,
          [ticketId],
        )
        await client.query(`UPDATE managed_ticket_task SET status='MERGED' WHERE id=$1`, [
          waitingTicketId,
        ])
      })
      const afterStats = (await (await api('/api/stats')).json()) as {
        totals: { tasks: number; tasks_done: number }
      }
      expect(afterStats.totals).toMatchObject({ tasks: 2, tasks_done: 1 })
      const after = (await (await api('/api/workflows')).json()) as typeof body
      expect(after.workflows[0]).toMatchObject({ waiting_human: 1, run_count: 3 })
      const afterWorkflow = after.workflows[0]
      if (afterWorkflow === undefined) throw new Error('缺少 workflow')
      const paused = (afterWorkflow.tickets as typeof tickets).find(
        (ticket) => ticket.ticket_task_id === ticketId,
      )
      expect(paused?.last_progress_at).toBeNull()
      expect(paused?.last_status_event).toBe('ManagedTicketPaused')
      expect(Date.parse(String(paused?.status_updated_at))).toBe(Date.parse('2026-11-13T03:30:00Z'))
      expect(Date.parse(String(after.workflows[0]?.activity_at))).toBe(
        Date.parse('2026-11-13T04:00:00Z'),
      )
    })
  })
})
