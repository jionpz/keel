import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagedTicketTask } from '../contracts/managed.js'
import { buildHighAutonomyDelegationPolicy } from '../control/managed/autonomy-policy.js'
import {
  answerManagedTicketDecision,
  openDecisionRequestForTicket,
  recordDelegationPolicy,
} from '../control/managed/decision-store.js'
import { downgradeTaskOnRedlineInTx } from '../control/managed/merge-controller.js'
import {
  queryOwnerAttentionProjection,
  type StructuredOwnerDecisionCard,
} from '../control/managed/owner-decision-card.js'
import type { CollectAutonomyReadinessOptions } from '../control/managed/readiness-preflight.js'
import { pauseManagedTicket } from '../control/managed/ticket-control.js'
import { asOwner, asOwnerTx, asRole, closePool } from '../fact/db.js'
import { sha256Text } from '../shared/canonical-json.js'
import { evaluateRedline } from '../shared/redline-policy.js'
import { listenTestServer } from '../test-support/http-server.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import { createConsoleHandler } from './console.js'
import { managedMain } from './managed.js'
import { statusMain } from './status.js'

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
  opts?: { readonly readiness?: CollectAutonomyReadinessOptions; readonly timeZone?: string },
) {
  const handler = createConsoleHandler({
    query: (sql, params) =>
      asRole('keel_control', async (client) => {
        if (opts) await client.query('SET TRANSACTION READ ONLY')
        if (opts?.timeZone)
          await client.query("SELECT set_config('TimeZone', $1, true)", [opts.timeZone])
        return (await client.query(sql, [...params])).rows
      }),
    ...(opts?.readiness ? { readinessOptions: opts.readiness } : {}),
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
    const csrf = login.headers.get('x-keel-csrf-token') ?? token
    await use((path, body) =>
      fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-keel-console': body === undefined ? token : csrf,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  } finally {
    await close()
  }
}

describe('控制台真实 PostgreSQL 与 HTTP', () => {
  it('分页边界忽略不可见活动，Token 单独刷新，可见的 CI 转换才重排', async () => {
    const digest = 'c'.repeat(64)
    const task = (n: number) =>
      ['00000000-0000-4000-8001-', n.toString().padStart(12, '0')].join('')
    const workflowId = (n: number) =>
      ['00000000-0000-4000-8000-', n.toString().padStart(12, '0')].join('')
    await asOwnerTx(async (c) => {
      await c.query(
        "INSERT INTO managed_package(digest,body) VALUES ($1,'{}') ON CONFLICT DO NOTHING",
        [digest],
      )
      await c.query(
        `
        INSERT INTO managed_workflow
          (id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,request,scope_paths,completion_target,status,current_graph_version)
        SELECT ('00000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,$1,$2,$2,
          'abcdef1','/tmp/test','任务 ' || i,'["src"]','merged','RUNNING',1 FROM generate_series(1,202) i`,
        [repoId, digest],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
        SELECT id,1,$1,'{}' FROM managed_workflow WHERE repo_id=$2`,
        [digest, repoId],
      )
      await c.query(
        `INSERT INTO managed_ticket_task
        (id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status,completion_target)
        SELECT ('00000000-0000-4000-8001-' || lpad(i::text,12,'0'))::uuid,$1,$2,
          i::text,'任务 ' || i,'abcdef1','/tmp/test','execute','RUNNING','merged' FROM generate_series(1,202) i`,
        [repoId, digest],
      )
      await c.query(
        `INSERT INTO managed_workflow_node
        (id,workflow_id,graph_version,node_key,ticket_id,ticket_title,ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id)
        SELECT gen_random_uuid(),('00000000-0000-4000-8000-' || lpad(ticket_id,12,'0'))::uuid,
          1,'root',ticket_id,ticket_title,'S','[]','["src"]','["通过"]','RUNNING',id
        FROM managed_ticket_task WHERE repo_id=$1`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
        SELECT id,'ManagedTicketStageStarted','{}',now() - ticket_id::int * interval '1 second'
        FROM managed_ticket_task WHERE repo_id=$1`,
        [repoId],
      )
      for (const i of [2, 201]) {
        await c.query(
          `INSERT INTO managed_ticket_stage
          (id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest)
          VALUES($1,$2,'execute',1,'RUNNING',$3,'abcdef1','abcdef1',$3)`,
          [randomUUID(), task(i), digest],
        )
      }
    })
    type Page = {
      readonly watermark: string
      readonly unchanged?: boolean
      readonly workflows: readonly { id: string }[]
      readonly work_items: readonly {
        id: string
        reported_tokens?: number | string | null
        status_updated_at?: string | null
        status: string
      }[]
    }
    await withConsole(async (api) => {
      const getPage = async (path = '/api/workflows') => {
        const response = await api(path)
        expect(response.status).toBe(200)
        return (await response.json()) as Page
      }
      const first = await getPage()
      const tail = await getPage('/api/workflows?offset=200')
      const ids = (page: Page) => page.workflows.map(({ id }) => id)
      const dates = (page: Page) =>
        page.work_items.map(({ status_updated_at }) => status_updated_at)
      expect(ids(first).slice(-2)).toEqual([workflowId(199), workflowId(200)])
      expect(ids(tail)).toEqual([workflowId(201), workflowId(202)])
      expect(first.work_items.find(({ id }) => id === task(2))?.reported_tokens).toBeNull()
      await asOwnerTx(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload)
          SELECT task_id,'ManagedTicketProgress',jsonb_build_object('stageId',id,'kind','progress')
          FROM managed_ticket_stage WHERE task_id=$1`,
          [task(201)],
        )
      })
      await asOwnerTx(async (c) => {
        await c.query('UPDATE managed_workflow SET updated_at=now() WHERE id=$1', [workflowId(201)])
      })
      const beforeUsage = await getPage()
      expect(ids(beforeUsage)).toEqual(ids(first))
      await asOwnerTx(async (c) => {
        await c.query(
          `UPDATE managed_ticket_stage SET usage='{"tokens_in":15000}' WHERE task_id=$1`,
          [task(2)],
        )
      })
      const partial = await getPage(
        `/api/workflows?since=${encodeURIComponent(beforeUsage.watermark)}`,
      )
      const partialItem = partial.work_items.find(({ id }) => id === task(2))
      expect(Number(partialItem?.reported_tokens)).toBe(15000)
      expect(partialItem).toMatchObject({ token_usage_partial: true })
      expect(ids(partial)).toEqual(ids(first))
      await asOwnerTx(async (c) => {
        await c.query(
          `UPDATE managed_ticket_stage SET usage='{"tokens_in":15000,"tokens_out":3420}' WHERE task_id=$1`,
          [task(2)],
        )
      })
      const second = await getPage(`/api/workflows?since=${encodeURIComponent(partial.watermark)}`)
      expect(second.unchanged).not.toBe(true)
      expect(ids(second)).toEqual(ids(first))
      expect(dates(second)).toEqual(dates(first))
      expect(ids(await getPage('/api/workflows?offset=200'))).toEqual(ids(tail))
      expect(Number(second.work_items.find(({ id }) => id === task(2))?.reported_tokens)).toBe(
        18420,
      )
      await asOwnerTx(async (c) => {
        await c.query("UPDATE managed_ticket_task SET status='CHECKING' WHERE id=$1", [task(201)])
        await c.query(
          "INSERT INTO managed_ticket_event(task_id,type,payload) VALUES($1,'ManagedChecksStarted','{}')",
          [task(201)],
        )
      })
      const third = await getPage()
      expect(third.workflows[0]?.id).toBe(workflowId(201))
      expect(third.work_items[0]).toMatchObject({ id: task(201), status: 'CHECKING' })
      expect(third.work_items[0]?.status_updated_at).not.toBe(tail.work_items[0]?.status_updated_at)
    })
  })

  it('按交付日统计根单和独立票，子票、重试和非目标证据不得抬高完成数', async () => {
    const root = randomUUID()
    const child = randomUUID()
    const digest = 'b'.repeat(64)
    await asOwnerTx(async (c) => {
      await c.query("SET LOCAL TIME ZONE 'Asia/Shanghai'")
      await c.query(
        "INSERT INTO managed_package(digest,body) VALUES ($1,'{}') ON CONFLICT DO NOTHING",
        [digest],
      )
      const workflow = async (id: string, issue: string | null) => {
        await c.query(
          `INSERT INTO managed_workflow
          (id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,request,scope_paths,completion_target,status,current_graph_version,external_issue)
          VALUES ($1,$2,$3,$3,'abcdef1','/tmp/test','测试','["src"]','pr_ready','DONE',1,$4)`,
          [id, repoId, digest, issue],
        )
      }
      const wfEvent = async (id: string, type: string, payload: object, offset: number) => {
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id,type,payload,occurred_at)
          VALUES($1,$2,$3,date_trunc('day',now()) + $4 * interval '1 second')`,
          [id, type, payload, offset],
        )
      }
      const ticket = async (target: string, status: string) => {
        const id = randomUUID()
        await c.query(
          `INSERT INTO managed_ticket_task
          (id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status,completion_target)
          VALUES ($1::uuid,$2,$3,$1::text,'测试','abcdef1','/tmp/test','land',$4,$5)`,
          [id, repoId, digest, status, target],
        )
        return id
      }
      const event = async (id: string, type: string, payload: object, offset: number) => {
        await c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
          VALUES($1,$2,$3,date_trunc('day',now()) + $4 * interval '1 second')`,
          [id, type, payload, offset],
        )
      }
      await workflow(root, '#42')
      await wfEvent(root, 'ManagedWorkflowStatusChanged', { to: 'DONE' }, -86401)
      const redrive = randomUUID()
      await workflow(redrive, '#42')
      await wfEvent(redrive, 'ManagedWorkflowStatusChanged', { to: 'DONE' }, -300)
      await workflow(child, null)
      await wfEvent(child, 'ManagedWorkflowBound', { parentWorkflowId: root }, -90000)
      await wfEvent(child, 'ManagedWorkflowStatusChanged', { to: 'DONE' }, -86402)
      await c.query(
        "INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan) VALUES ($1,1,$2,'{}')",
        [root, digest],
      )
      for (const key of ['one', 'two']) {
        const internal = await ticket('branch_ready', 'DONE')
        await event(internal, 'ManagedTicketCompleted', { stage: 'land' }, -86402)
        await c.query(
          `INSERT INTO managed_workflow_node
          (id,workflow_id,graph_version,node_key,ticket_id,ticket_title,ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id)
          VALUES($1,$2,1,$3,$3,'子任务','S','[]','["src"]','["通过"]','ARCHIVED',$4)`,
          [randomUUID(), root, key, internal],
        )
      }
      const old = await ticket('branch_ready', 'DONE')
      await event(old, 'ManagedTicketCompleted', { stage: 'land' }, -14 * 86400)
      await event(old, 'ManagedTicketCompleted', { stage: 'land' }, -500)
      const independent = await ticket('branch_ready', 'DONE')
      await event(independent, 'ManagedTicketCompleted', { stage: 'land' }, -86399)
      const pr = await ticket('pr_ready', 'PR_READY')
      await event(pr, 'ManagedTicketCompleted', { stage: 'land' }, -3 * 86400)
      await event(pr, 'ManagedChecksPassed', {}, -86402)
      await event(pr, 'ManagedChecksPassed', {}, -100)
      const merge = await ticket('merged', 'MERGED')
      await event(merge, 'ManagedChecksPassed', {}, -86420)
      await event(merge, 'ManagedMergeReconciledSuccess', { outboxId: 'good' }, -86398)
      const cancelled = await ticket('merged', 'CANCELLED')
      await event(cancelled, 'ManagedActionSucceededWhileControlled', { outboxId: 'held' }, -120)
      await event(cancelled, 'ManagedMergeSucceeded', { outboxId: 'held' }, -120)
      const retry = await ticket('pr_ready', 'WAITING_GATEWAY')
      await event(
        retry,
        'ManagedSupervisorDeterministicRecovery',
        {
          action: 'recheck_gateway_technical_block',
          outboxId: 'retry-only',
        },
        -60,
      )
      const pending = await ticket('merged', 'PR_READY')
      await event(pending, 'ManagedChecksPassed', {}, -40)
      await event(pending, 'ManagedTicketStageCompleted', { stage: 'review' }, -40)
      await ticket('branch_ready', 'DONE') // 无证据，即使 updated_at 在窗口也不能补造完成日。
    })
    await withConsole(
      async (api) => {
        const response = await api('/api/stats')
        expect(response.status).toBe(200)
        const { days } = (await response.json()) as {
          days: { work_completed: number; time_zone: string }[]
        }
        expect(days.map((d) => d.work_completed)).toEqual([...Array(11).fill(0), 2, 2, 0])
        expect(days.every((d) => d.time_zone === 'Asia/Shanghai')).toBe(true)
      },
      { timeZone: 'Asia/Shanghai' },
    )
  })

  it('#629 只读预检用数据库的真实有效版本区分默认分支覆盖和未核验的远端权限', async () => {
    const path = await mkdtemp(join(tmpdir(), 'keel-readiness-http-'))
    try {
      const routeFile = join(path, 'route.json')
      const remote = 'https://github.com/example/managed-fixture'
      const now = '2026-12-08T12:00:00Z'
      await writeFile(
        routeFile,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      )
      await asOwner((c) =>
        c.query(
          "UPDATE repo SET provider='github',remote_url=$1,local_path=$2,route_package_path=$3,autonomy_preset='high_autonomy' WHERE id=$4",
          [remote, path, routeFile, repoId],
        ),
      )
      const policy = buildHighAutonomyDelegationPolicy({
        projectId: repoId,
        remoteUrl: remote,
        defaultBranch: 'legacy',
        owner: 'owner-fixture',
        now,
      })
      expect(await recordDelegationPolicy(policy)).toMatchObject({ ok: true })
      const opts = { readiness: { env: {}, now: () => now, resolveToken: async () => undefined } }
      await withConsole(async (api) => {
        const res = await api(`/api/readiness?repo=${repoId}`)
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
          repos: Array<{ findings: Array<{ code: string; severity: string; fact: string }> }>
        }
        expect(body.repos[0]?.findings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'delegation_scope_push_and_pr', severity: 'degraded' }),
            expect.objectContaining({
              code: 'delegation_scope_merge_pr',
              severity: 'degraded',
              fact: expect.stringContaining('目标 main'),
            }),
            expect.objectContaining({
              code: 'delegation_scope_supervisor_recovery',
              fact: expect.stringContaining('具体故障与任务未验证'),
            }),
            expect.objectContaining({ code: 'github_credential_missing', severity: 'blocker' }),
          ]),
        )
        expect(
          body.repos[0]?.findings.some(
            (f) => f.code === 'delegation_policy_missing' || f.code === 'delegation_policy_expired',
          ),
        ).toBe(false)
      }, opts)
    } finally {
      await rm(path, { recursive: true, force: true })
    }
  })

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
      await client.query(
        `INSERT INTO managed_ticket_event (task_id,type,payload,occurred_at)
         VALUES ($1,'ManagedTicketStageStarted',$2::jsonb,'2026-11-13T02:02:00Z')`,
        [ticketId, JSON.stringify({ stageId: stageIds[2], stage: 'verify' })],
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
        last_status_event: 'ManagedTicketStageStarted',
        ticket_error: '等待核验',
      })
      // ManagedTicketProgress 更新 activity_at，但不得污染 status_updated_at。
      expect(Date.parse(String(runningTicket?.activity_at))).toBe(
        Date.parse('2026-11-13T02:10:00Z'),
      )
      expect(Date.parse(String(runningTicket?.status_updated_at))).toBe(
        Date.parse('2026-11-13T02:02:00Z'),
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
        totals: {
          tasks: number
          tasks_done: number
          runs: number
          cost_usd: string
          cost_unknown?: boolean
        }
      }
      expect(statsBody.days).toHaveLength(14)
      expect(statsBody.totals).toMatchObject({
        tasks: 2,
        tasks_done: 0,
        runs: 3,
        cost_usd: '0',
      })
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
      await asOwner(async (client) => {
        await client.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,usage
           ) VALUES ($1,$2,'execute',99,'SUCCEEDED',$3,$4,$4,$3,'{"tokens_in":800,"tokens_out":200,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb)`,
          [randomUUID(), ticketId, packageDigest, '0'.repeat(40)],
        )
      })
      const unobservableStats = (await (await api('/api/stats')).json()) as {
        totals: { cost_usd: string; cost_unknown?: boolean }
      }
      expect(unobservableStats.totals).toMatchObject({
        cost_usd: '0',
        cost_unknown: true,
      })

      const wm = (after as unknown as { watermark: string }).watermark
      expect(typeof wm).toBe('string')
      const workflowsEndpoint = ['', 'api', 'workflows'].join('/')
      const statsEndpoint = ['', 'api', 'stats'].join('/')
      const ticketsPrefix = ['', 'api', 'tickets'].join('/')
      const prUrl = ['https:', '', 'example.org', 'pull', '350'].join('/')
      const logUrl = ['https:', '', 'example.org', 'runs', '1'].join('/')
      const usageRefresh = (await (
        await api(`${workflowsEndpoint}?since=${encodeURIComponent(wm)}`)
      ).json()) as { watermark: string; unchanged?: boolean; work_items: Record<string, unknown>[] }
      expect(usageRefresh.unchanged).not.toBe(true)
      expect(usageRefresh.watermark).not.toBe(wm)
      expect(
        Number(usageRefresh.work_items.find((item) => item.id === ticketId)?.reported_tokens),
      ).toBe(1000)
      const shortCircuit = (await (
        await api(`${workflowsEndpoint}?since=${encodeURIComponent(usageRefresh.watermark)}`)
      ).json()) as { unchanged?: boolean; watermark?: string }
      expect(shortCircuit).toEqual({
        projection: 'jstack-managed-v1',
        unchanged: true,
        watermark: usageRefresh.watermark,
      })

      const prReadyTaskId = randomUUID()
      const checkTargetId = randomUUID()
      const intentId = randomUUID()
      const permitId = randomUUID()
      const policyId = randomUUID()
      const headSha = 'a'.repeat(40)
      const diffDigest = 'd'.repeat(64)
      const headBranch = ['ai', 't350'].join('/')
      await asOwner(async (client) => {
        await client.query(
          `INSERT INTO managed_delegation_policy
           (id,policy_id,version,project_id,approved_by_owner,approved_at,valid_from,rules,created_at)
           VALUES ($1,'p1',1,$2,'owner',now(),now(),'[{"id":"r1"}]'::jsonb,now())`,
          [policyId, repoId],
        )
        await client.query(
          `INSERT INTO managed_ticket_task
           (id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
            worktree_path,current_stage,status,completion_target,updated_at)
           VALUES ($1,$2,$3,'pr-ready-1','PR Ready 完成口径',$4,'wt-pr-ready','land','PR_READY','pr_ready',now())`,
          [prReadyTaskId, repoId, packageDigest, headSha],
        )
        await client.query(
          `INSERT INTO managed_action_intent
           (id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
            head_sha,diff_digest,environment,reversibility,affected_resources,pr_title,pr_body,idempotency_key)
           VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main',$5,$6,$7,'production','reversible',
                   '["repo"]'::jsonb,'PR 350','body',$8)`,
          [
            intentId,
            prReadyTaskId,
            repoId,
            prUrl,
            headBranch,
            headSha,
            diffDigest,
            `intent:${intentId}`,
          ],
        )
        await client.query(
          `INSERT INTO managed_execution_permit
           (id,action_intent_id,project_id,repo_id,action,authorization_kind,
            authorization_id,authorization_version,authorization_rule_id,authorization_digest,
            authorization_epoch,task_control_generation,budget,expected_sha,diff_digest,target_digest,
            required_checks,environment,idempotency_key,issued_at,expires_at)
           VALUES ($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,0,0,'{}'::jsonb,
                   $6,$7,$8,'["ci-check"]'::jsonb,'production',$9,now(),now() + interval '1 hour')`,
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
          ],
        )
        await client.query(
          `INSERT INTO managed_check_target
           (id,action_intent_id,permit_id,task_id,project_id,repo_id,remote_url,
            base_branch,head_branch,head_sha,diff_digest,authorization_id,authorization_version,
            pr_number,pr_url,required_checks,status,attempts,deadline_at,created_at)
           VALUES ($1,$2,$3,$4,$5,$5,$6,'main',$7,$8,$9,$10,1,350,$11,
                   '["ci-check"]'::jsonb,'READY',1,now() + interval '1 hour',now())`,
          [
            checkTargetId,
            intentId,
            permitId,
            prReadyTaskId,
            repoId,
            prUrl,
            headBranch,
            headSha,
            diffDigest,
            policyId,
            prUrl,
          ],
        )
        await client.query(
          `INSERT INTO managed_check_observation
           (id,target_id,attempt,repo,repo_url,pr_number,pr_url,pr_state,head_branch,base_branch,head_sha,
            check_name,source,conclusion,details_url,observed_at)
           VALUES ($1,$2,1,'keel',$3,350,$3,'open',$4,'main',$5,'ci-check','check_run','SUCCESS',$6,now())`,
          [randomUUID(), checkTargetId, prUrl, headBranch, headSha, logUrl],
        )
      })
      const prReadyStats = (await (await api(statsEndpoint)).json()) as {
        totals: { tasks: number; tasks_done: number }
        funnel: { completed: number }
      }
      expect(prReadyStats.totals).toMatchObject({ tasks: 3, tasks_done: 2 })
      expect(prReadyStats.funnel.completed).toBe(2)

      const prTicketDetail = (await (await api(`${ticketsPrefix}/${prReadyTaskId}`)).json()) as {
        checkObservations: unknown[]
        view_model: { inspector: { prGovernance?: { prNumber: number; checks: unknown[] } } }
      }
      expect(prTicketDetail.checkObservations).toHaveLength(1)
      expect(prTicketDetail.view_model.inspector.prGovernance?.prNumber).toBe(350)
      expect(prTicketDetail.view_model.inspector.prGovernance?.checks).toHaveLength(1)
    })
  })

  it('同一保护路径的真实 PR 降级归为一张卡，保留每个请求的修订和准确 SHA', async () => {
    const repo = repoId
    const otherRepo = randomUUID()
    const digest = 'a'.repeat(64)
    const now = new Date().toISOString()
    await asOwner(async (c) => {
      await c.query(
        "INSERT INTO managed_package(digest,body) VALUES($1,'{}') ON CONFLICT DO NOTHING",
        [digest],
      )
      await c.query(
        "INSERT INTO repo(id,provider,remote_url,default_branch) VALUES($1,'local',$2,'main')",
        [otherRepo, `file:///tmp/${otherRepo}`],
      )
    })
    const files = Array.from({ length: 11 }, (_, i) => `.github/workflows/ci-${i}.yml`)
    async function downgrade(
      repoId: string,
      pr: number,
      paths = files,
      extraReasons: string[] = [],
      protectedPaths: readonly string[] | null = null,
    ) {
      const taskId = randomUUID()
      const head = sha256Text(String(pr)).slice(0, 40)
      const task = await asOwner(
        async (c) =>
          (
            await c.query<ManagedTicketTask>(
              `INSERT INTO managed_ticket_task(id,repo_id,package_digest,ticket_id,ticket_title,
          baseline_commit,worktree_path,current_stage,status)
       VALUES($1,$2,$3,$4,$4,$5,$6,'land','PR_READY') RETURNING *`,
              [taskId, repoId, digest, `ticket-${pr}`, 'b'.repeat(40), `/tmp/${taskId}`],
            )
          ).rows[0],
      )
      const risk = evaluateRedline({ changedFiles: paths, protectedPaths, maxAutoMergeFiles: 30 })
      if (!task || !risk.triggered) throw new Error('测试任务缺少保护路径命中')
      const request = await asRole('keel_control', (c) =>
        downgradeTaskOnRedlineInTx(
          c,
          task,
          {
            prNumber: pr,
            prUrl: `https://example.test/pull/${pr}`,
            headSha: head,
            headBranch: `ai/${taskId}`,
            baseBranch: 'main',
            remoteUrl: repoId === repo ? 'file:///tmp/console-db' : `file:///tmp/${repoId}`,
            reasons: [...risk.reasons, ...extraReasons],
            matchedFiles: risk.matchedFiles,
            fileCount: risk.fileCount,
          },
          now,
        ),
      )
      if (!request.ok) throw new Error(request.error.detail)
      return {
        task_id: taskId,
        request_id: request.value,
        request_revision: 1,
        pr_number: pr,
        head_sha: head,
      }
    }
    const first = await downgrade(repo, 41)
    const second = await downgrade(repo, 42)
    const otherFile = await downgrade(repo, 43, [
      ...files.slice(0, 10),
      '.github/workflows/other.yml',
    ])
    const otherRule = await downgrade(repo, 44, files, ['缺少已完成的独立 review 阶段证据'])
    const other = await downgrade(otherRepo, 45)
    const selectors = ['.github/workflows/ci-*.yml']
    await asOwner((c) =>
      c.query('UPDATE repo SET protected_paths=$2::jsonb WHERE id=$1', [
        repo,
        JSON.stringify(selectors),
      ]),
    )
    const otherSelector = await downgrade(repo, 46, files, [], selectors)

    const { needs_owner } = await queryOwnerAttentionProjection()
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await statusMain(['--json'], { detectOriginUrl: () => null })
      const cli = JSON.parse(String(output.mock.calls[0]?.[0]))
      expect(cli.owner_attention.needs_owner).toEqual(needs_owner)
      await withConsole(async (api) => {
        const response = await api('/api/workflows?limit=1')
        expect(response.status).toBe(200)
        const web = (await response.json()) as {
          owner_decision_cards: StructuredOwnerDecisionCard[]
        }
        expect(web.owner_decision_cards).toEqual(cli.owner_attention.needs_owner)
      })
      output.mockClear()
      await statusMain([], { detectOriginUrl: () => null })
      const text = output.mock.calls.map(([line]) => line).join('\n')
      for (const member of [first, second]) {
        expect(text).toContain(
          `task=${member.task_id} req=${member.request_id} revision=1 head_sha=${member.head_sha}`,
        )
      }
    } finally {
      output.mockRestore()
    }
    const cards = needs_owner.filter((card) => card.repo_id === repo)
    expect(cards).toHaveLength(4)
    const grouped = cards.find((card) => card.affected_tasks.length === 2)
    expect(grouped?.affected_tasks).toEqual(
      expect.arrayContaining([expect.objectContaining(first), expect.objectContaining(second)]),
    )
    expect(grouped?.suppressed_duplicate_count).toBe(1)
    expect(grouped?.root_cause?.matched_files).toEqual(files.toSorted())
    expect(grouped?.root_cause?.matched_rules).toEqual(['protected_paths:.github/workflows/**'])
    expect(new Set(grouped?.affected_tasks.map((member) => member.decision_key)).size).toBe(2)
    for (const member of [otherFile, otherRule, other, otherSelector]) {
      expect(
        needs_owner.some(
          (card) =>
            card.affected_tasks.length === 1 &&
            card.affected_tasks[0]?.request_id === member.request_id,
        ),
      ).toBe(true)
    }
    // 缺少可选 matched_rules 但保留精确 revision 绑定时仍可归组；缺 revision 则不盲目按 revision 1 归组。
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET handoff = handoff #- '{redline_downgrade,matched_rules}'
         WHERE id = ANY($1::uuid[])`,
        [[first.task_id, second.task_id]],
      ),
    )
    const withoutRules = (await queryOwnerAttentionProjection({ repoId: repo })).needs_owner.find(
      (card) => card.affected_tasks.some((m) => m.request_id === second.request_id),
    )
    expect(withoutRules?.affected_tasks).toHaveLength(2)
    expect((await pauseManagedTicket(first.task_id, '稍后核对首项', now)).ok).toBe(true)
    const remaining = (await queryOwnerAttentionProjection({ repoId: repo })).needs_owner.find(
      (card) => card.dedup_key === withoutRules?.dedup_key,
    )
    expect(remaining?.affected_tasks).toEqual([expect.objectContaining(second)])
  })

  it('#554 CLI JSON、文本与控制台 API 对账：无建议、分歧交换及回答成员后其余项即时更新', async () => {
    const repo = repoId
    const digest = sha256Text('pkg-554')
    const now1 = '2026-12-12T01:00:00.000Z'
    const now2 = '2026-12-12T02:00:00.000Z'
    const nowAnswer = '2026-12-12T03:00:00.000Z'

    await asOwner((c) =>
      c.query(
        `INSERT INTO managed_package(digest,body) VALUES($1,'{}'::jsonb) ON CONFLICT DO NOTHING`,
        [digest],
      ),
    )

    async function seedWaitingBizTask(opts: {
      readonly ticketId: string
      readonly reqId: string
      readonly createdAt: string
      readonly decisionKey: string
      readonly question: string
      readonly options: readonly { readonly id: string; readonly text: string }[]
      readonly proposal?: {
        readonly optionId: string
        readonly rationale: string
        readonly recommendation?: 'answer' | 'approve' | 'reject' | 'defer'
        readonly proposalDigest?: string
      }
    }) {
      const taskId = randomUUID()
      const inputDigest = sha256Text(`digest-${opts.reqId}`)
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,
             current_stage,status,created_at,updated_at
           ) VALUES($1,$2,$3,$4,$4,$5,$6,'execute','READY',$7,$7)`,
          [taskId, repo, digest, opts.ticketId, 'b'.repeat(40), `/tmp/${taskId}`, opts.createdAt],
        )
        await c.query(
          `INSERT INTO managed_decision_request(
             id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
             decision_key,kind,question,options,constraints,missing_information,impact,
             action_category,input_digest,status,created_at,updated_at
           ) VALUES($1,1,$2,$3,$3,$4,$5,'preference',$6,$7::jsonb,'[]'::jsonb,'[]'::jsonb,
             '{"environment":"local","reversibility":"reversible","affected_resources":["src/export.ts"]}'::jsonb,
             'ticket_stage',$8,'WAITING_HUMAN',$9,$9)`,
          [
            opts.reqId,
            `idem-${opts.reqId}`,
            repo,
            taskId,
            opts.decisionKey,
            opts.question,
            JSON.stringify(opts.options),
            inputDigest,
            opts.createdAt,
          ],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1
           WHERE id=$1`,
          [taskId, opts.reqId],
        )
        if (opts.proposal !== undefined) {
          const propDigest = opts.proposal.proposalDigest ?? inputDigest
          await c.query(
            `INSERT INTO managed_tianwen_proposal(id,request_id,request_revision,input_digest,payload,created_at)
             VALUES($1,$2,1,$3,$4::jsonb,$5)`,
            [
              randomUUID(),
              opts.reqId,
              propDigest,
              JSON.stringify({
                schema_version: '1.0',
                request_id: opts.reqId,
                request_revision: 1,
                input_digest: propDigest,
                recommendation: opts.proposal.recommendation ?? 'answer',
                answer_option_id: opts.proposal.optionId,
                rationale: opts.proposal.rationale,
                operator_summary: opts.proposal.rationale,
                claimed_evidence_grade: 'E1',
                basis_refs: [],
                observed_fact_refs: [],
                assumptions: [],
                alternatives: [],
                unresolved_conflicts: [],
                missing_authority: [],
              }),
              opts.createdAt,
            ],
          )
        }
      })
      return { taskId, reqId: opts.reqId }
    }

    const opts = [
      { id: 'option-1', text: 'CSV' },
      { id: 'option-2', text: 'JSONL' },
    ] as const
    // 1) 无建议卡
    const noRec = await seedWaitingBizTask({
      ticketId: 'T-554-NONE',
      reqId: randomUUID(),
      createdAt: now1,
      decisionKey: 'export.none',
      question: '独立无建议选项？',
      options: opts,
    })
    // 2) 分歧组卡（成员 1 建议 CSV，成员 2 建议 JSONL）
    const divA = await seedWaitingBizTask({
      ticketId: 'T-554-CSV',
      reqId: randomUUID(),
      createdAt: now1,
      decisionKey: 'export.format',
      question: '导出格式？',
      options: opts,
      proposal: { optionId: 'option-1', rationale: 'CSV 兼容性优先' },
    })
    const divB = await seedWaitingBizTask({
      ticketId: 'T-554-JSONL',
      reqId: randomUUID(),
      createdAt: now2,
      decisionKey: 'export.format',
      question: '导出格式？',
      options: opts,
      proposal: { optionId: 'option-2', rationale: 'JSONL 流式追加优先' },
    })
    // 3) 独立红线审批卡（不同 head_sha）
    const redTaskId = randomUUID()
    const redHead = sha256Text('red-554').slice(0, 40)
    const redTask = await asOwner(
      async (c) =>
        (
          await c.query<ManagedTicketTask>(
            `INSERT INTO managed_ticket_task(id,repo_id,package_digest,ticket_id,ticket_title,
              baseline_commit,worktree_path,current_stage,status)
             VALUES($1,$2,$3,'T-554-RED','T-554-RED',$4,$5,'land','PR_READY') RETURNING *`,
            [redTaskId, repo, digest, 'b'.repeat(40), `/tmp/${redTaskId}`],
          )
        ).rows[0],
    )
    if (!redTask) throw new Error('redTask seed 失败')
    const redReq = await asRole('keel_control', (c) =>
      downgradeTaskOnRedlineInTx(
        c,
        redTask,
        {
          prNumber: 91,
          prUrl: 'https://example.test/pull/91',
          headSha: redHead,
          headBranch: `ai/${redTaskId}`,
          baseBranch: 'main',
          remoteUrl: 'file:///tmp/console-db',
          reasons: ['命中受保护路径'],
          matchedFiles: ['.github/workflows/ci.yml'],
          fileCount: 1,
        },
        now1,
      ),
    )
    expect(redReq.ok).toBe(true)

    // 4) defer / input_digest 不匹配的陈旧提案：即使存在 answer_option_id 也不得冒充推荐
    const deferredReq = await seedWaitingBizTask({
      ticketId: 'T-554-DEFER',
      reqId: randomUUID(),
      createdAt: now1,
      decisionKey: 'export.defer',
      question: '高风险切换是否继续？',
      options: opts,
      proposal: {
        optionId: 'option-1',
        recommendation: 'defer',
        rationale: '信息不足，请本人确认',
      },
    })
    const staleDigestReq = await seedWaitingBizTask({
      ticketId: 'T-554-STALE',
      reqId: randomUUID(),
      createdAt: now1,
      decisionKey: 'export.stale',
      question: '按新版上下文选择方案？',
      options: opts,
      proposal: {
        optionId: 'option-1',
        recommendation: 'answer',
        rationale: '旧摘要提案',
        proposalDigest: '0'.repeat(64),
      },
    })

    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await statusMain(['--json'], { detectOriginUrl: () => null })
      const cli = JSON.parse(String(output.mock.calls[0]?.[0])) as {
        owner_attention: { needs_owner: StructuredOwnerDecisionCard[] }
      }
      output.mockClear()
      await statusMain([], { detectOriginUrl: () => null })
      const cliText = output.mock.calls.map(([line]) => String(line)).join('\n')
      expect(cliText).toContain('recommendation=divergent')
      expect(cliText).toContain('opinion=option-1')
      expect(cliText).toContain('CSV 兼容性优先')
      expect(cliText).toContain('recommendation=none')
      expect(cliText).toContain('rec=option-1(tianwen_proposal)')
      expect(cliText).toContain('rec=none')

      await withConsole(async (api) => {
        const res = await api('/api/workflows?limit=20')
        expect(res.status).toBe(200)
        const web = (await res.json()) as {
          owner_decision_cards: StructuredOwnerDecisionCard[]
        }
        expect(web.owner_decision_cards).toEqual(cli.owner_attention.needs_owner)

        // /api/tickets/:id 真实 PostgreSQL 投影：defer 与 input_digest 不匹配的请求 suggestedOptionId 必须为 null
        const [deferRes, staleRes, divARes] = await Promise.all([
          api(`/api/tickets/${deferredReq.taskId}`),
          api(`/api/tickets/${staleDigestReq.taskId}`),
          api(`/api/tickets/${divA.taskId}`),
        ])
        expect(deferRes.status).toBe(200)
        expect(staleRes.status).toBe(200)
        expect(divARes.status).toBe(200)
        const deferDetail = (await deferRes.json()) as {
          view_model: { inspector: { gate: { suggestedOptionId: string | null } | null } }
        }
        const staleDetail = (await staleRes.json()) as {
          view_model: { inspector: { gate: { suggestedOptionId: string | null } | null } }
        }
        const divADetail = (await divARes.json()) as {
          view_model: { inspector: { gate: { suggestedOptionId: string | null } | null } }
        }
        expect(deferDetail.view_model.inspector.gate?.suggestedOptionId).toBeNull()
        expect(staleDetail.view_model.inspector.gate?.suggestedOptionId).toBeNull()
        expect(JSON.stringify(staleDetail.view_model)).not.toContain('旧摘要提案')
        expect(
          web.owner_decision_cards.find((card) => card.decision_key === 'export.stale')?.fact,
        ).toBe('按新版上下文选择方案？')
        expect(divADetail.view_model.inspector.gate?.suggestedOptionId).toBe('option-1')

        // 答复其中一个分歧成员后，CLI JSON、文本与 /api/workflows 其余成员即时更新为 consensus
        const ans = await answerManagedTicketDecision(divA.reqId, 1, 'option-1', nowAnswer)
        expect(ans.ok).toBe(true)
        const afterRes = await api('/api/workflows?limit=20')
        expect(afterRes.status).toBe(200)
        const afterWeb = (await afterRes.json()) as {
          owner_decision_cards: StructuredOwnerDecisionCard[]
        }
        const updatedCard = afterWeb.owner_decision_cards.find(
          (c) => c.decision_key === 'export.format',
        )
        expect(updatedCard?.affected_tasks).toHaveLength(1)
        expect(updatedCard?.affected_tasks[0]?.task_id).toBe(divB.taskId)
        expect(updatedCard?.recommendation.status).toBe('consensus')
        expect(updatedCard?.recommendation.option_id).toBe('option-2')

        output.mockClear()
        await statusMain(['--json'], { detectOriginUrl: () => null })
        const afterCli = JSON.parse(String(output.mock.calls[0]?.[0])) as {
          owner_attention: { needs_owner: StructuredOwnerDecisionCard[] }
        }
        expect(afterWeb.owner_decision_cards).toEqual(afterCli.owner_attention.needs_owner)
      })
    } finally {
      output.mockRestore()
    }

    const deferCard = (await queryOwnerAttentionProjection({ repoId: repo })).needs_owner.find(
      (c) => c.primary_request_id === deferredReq.reqId,
    )
    const staleCard = (await queryOwnerAttentionProjection({ repoId: repo })).needs_owner.find(
      (c) => c.primary_request_id === staleDigestReq.reqId,
    )
    expect(deferCard?.recommendation.option_id).toBeNull()
    expect(staleCard?.recommendation.option_id).toBeNull()
    const noneCard = (await queryOwnerAttentionProjection({ repoId: repo })).needs_owner.find(
      (c) => c.primary_request_id === noRec.reqId,
    )
    expect(noneCard?.recommendation.status).toBe('none')
    expect(noneCard?.recommendation.option_id).toBeNull()
  })

  it('#558 & #560：HTTP 决策作用范围（默认仅本次/同范围沿用/排除）、403 不可提升拦截、幂等与 409、stop_and_wait、台账读取/撤销及 CLI 一致性', async () => {
    const digest = 'f'.repeat(64)
    const now = '2026-12-04T10:00:00Z'
    const taskOnceId = randomUUID()
    const taskExcludeId = randomUUID()
    const taskStopId = randomUUID()
    const taskApprovalId = randomUUID()
    await asOwner(async (c) => {
      await c.query(`INSERT INTO managed_package(digest,body) VALUES($1,'{}'::jsonb)`, [digest])
      for (const [tid, label] of [
        [taskOnceId, 't-once'],
        [taskExcludeId, 't-exclude'],
        [taskStopId, 't-stop'],
        [taskApprovalId, 't-approval'],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
            id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
            worktree_path,current_stage,status
          ) VALUES($1,$2,$3,$4,$4,$5,'/tmp/wt','execute','WAITING_HUMAN')`,
          [tid, repoId, digest, label, 'a'.repeat(40)],
        )
      }
    })

    const reqOnce = await openDecisionRequestForTicket(
      {
        task_id: taskOnceId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'http.once.pref',
        kind: 'preference',
        question: '一次性选择编码？',
        options: ['UTF-8', 'GBK'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['docs/a.md'],
        },
        workflow_digest: digest,
      },
      now,
    )
    const reqExclude = await openDecisionRequestForTicket(
      {
        task_id: taskExcludeId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'http.export.format',
        kind: 'preference',
        question: '导出默认格式选哪种？',
        options: ['旧格式 CSV', '新格式 Parquet'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['exports/out.parquet'],
        },
        workflow_digest: digest,
      },
      now,
    )
    const reqStop = await openDecisionRequestForTicket(
      {
        task_id: taskStopId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'http.stop.pref',
        kind: 'preference',
        question: '是否继续执行？',
        options: ['继续实现', '停止并等待人工处理'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/app.ts'],
        },
        workflow_digest: digest,
      },
      now,
    )
    const reqApproval = await openDecisionRequestForTicket(
      {
        task_id: taskApprovalId,
        repo_id: repoId,
        stage: 'land',
        attempt: 1,
        decision_key: 'http.release.approval',
        kind: 'approval',
        question: '是否授权合并高危路径？',
        options: ['批准合入', '退回修改'],
        action_category: 'deploy_release',
        impact: {
          environment: 'production',
          reversibility: 'irreversible',
          affected_resources: ['.github/workflows/ci.yml'],
        },
        workflow_digest: digest,
      },
      now,
    )
    if (!reqOnce.ok || !reqExclude.ok || !reqStop.ok || !reqApproval.ok) {
      throw new Error('创建测试决策请求失败')
    }

    await asOwner(async (c) => {
      for (const [tid, rid] of [
        [taskOnceId, reqOnce.value.id],
        [taskExcludeId, reqExclude.value.id],
        [taskStopId, reqStop.value.id],
        [taskApprovalId, reqApproval.value.id],
      ] as const) {
        await c.query(
          'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1',
          [tid, rid],
        )
      }
    })

    let promotedId = ''
    await withConsole(async (api) => {
      // 1. 默认仅本次（不传 answer_scope）
      const onceRes = await api(`/api/tickets/${taskOnceId}/decision`, {
        request_id: reqOnce.value.id,
        revision: 1,
        option_id: 'option-1',
        client_request_id: 'http-once-req-1',
      })
      expect(onceRes.status).toBe(200)
      const onceJson = (await onceRes.json()) as {
        ok: boolean
        applied_scope: string
        promotion_status: string
      }
      expect(onceJson.ok).toBe(true)
      expect(onceJson.applied_scope).toBe('this_time_only')
      expect(onceJson.promotion_status).toBe('not_requested')

      // 2. 尝试对 approval/受保护路径请求提升：严格返回 403 且任务仍停在 WAITING_HUMAN
      const forbiddenRes = await api(`/api/tickets/${taskApprovalId}/decision`, {
        request_id: reqApproval.value.id,
        revision: 1,
        option_id: 'option-1',
        answer_scope: 'promote_same_scope',
      })
      expect(forbiddenRes.status).toBe(403)

      // 3. stop_and_wait 仅执行约定取消停止，不得提升规则
      const stopRes = await api(`/api/tickets/${taskStopId}/decision`, {
        request_id: reqStop.value.id,
        revision: 1,
        option_id: 'option-2',
        client_request_id: 'http-stop-1',
      })
      expect(stopRes.status).toBe(200)
      const stopJson = (await stopRes.json()) as { task_status: string; promotion_status: string }
      expect(stopJson.task_status).toBe('CANCELLED')
      expect(stopJson.promotion_status).toBe('not_requested')

      // 4. promote_same_scope + exclude 极性：幂等重放 200 idempotent_replay=true，不同客户端并发返回 409
      const promoteRes = await api(`/api/tickets/${taskExcludeId}/decision`, {
        request_id: reqExclude.value.id,
        revision: 1,
        option_id: 'option-2',
        answer_scope: 'promote_same_scope',
        rule_polarity: 'exclude',
        excluded_option_id: 'option-1',
        statement: '本项目导出一律不用旧格式 CSV',
        client_request_id: 'http-excl-1',
      })
      expect(promoteRes.status).toBe(200)
      const promoteJson = (await promoteRes.json()) as {
        applied_scope: string
        promotion_status: string
        promoted_decision?: { id: string }
      }
      expect(promoteJson.applied_scope).toBe('promote_same_scope')
      expect(promoteJson.promotion_status).toBe('promoted')
      promotedId = promoteJson.promoted_decision?.id ?? ''
      expect(promotedId).not.toBe('')

      const replayRes = await api(`/api/tickets/${taskExcludeId}/decision`, {
        request_id: reqExclude.value.id,
        revision: 1,
        option_id: 'option-2',
        answer_scope: 'promote_same_scope',
        rule_polarity: 'exclude',
        excluded_option_id: 'option-1',
        client_request_id: 'http-excl-1',
      })
      expect(replayRes.status).toBe(200)
      const replayJson = (await replayRes.json()) as { idempotent_replay?: boolean }
      expect(replayJson.idempotent_replay).toBe(true)

      const conflictRes = await api(`/api/tickets/${taskExcludeId}/decision`, {
        request_id: reqExclude.value.id,
        revision: 1,
        option_id: 'option-1',
        client_request_id: 'http-excl-other-client',
      })
      expect(conflictRes.status).toBe(409)

      // 5. GET /api/repos/:id/decisions 查询台账原话与排除项
      const listRes = await api(`/api/repos/${repoId}/decisions?activeOnly=1`)
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as {
        decisions: Array<{
          status: string
          polarity: string
          target_option_text: string
          decision: { id: string; statement: string }
          source_trace: { question: string | null }
        }>
      }
      expect(listJson.decisions).toHaveLength(1)
      expect(listJson.decisions[0]?.decision.id).toBe(promotedId)
      expect(listJson.decisions[0]?.polarity).toBe('exclude')
      expect(listJson.decisions[0]?.target_option_text).toBe('旧格式 CSV')
      expect(listJson.decisions[0]?.source_trace.question).toBe('导出默认格式选哪种？')

      // 6. CLI rule-list 与 Web 返回一致，随后通过 Web revoke 并用 CLI rule-list 全量核验撤销历史
      const cliOut = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await managedMain(['rule-list', '--project', repoId, '--active-only'])
        const parsed = JSON.parse(String(cliOut.mock.calls[0]?.[0])) as Array<{
          decision: { id: string }
          status: string
        }>
        expect(parsed.map((d) => d.decision.id)).toEqual([promotedId])
      } finally {
        cliOut.mockRestore()
      }

      const revokeRes = await api(`/api/repos/${repoId}/decisions/${promotedId}/revoke`, {
        reason: '控制台撤销确认',
        owner: 'owner',
      })
      expect(revokeRes.status).toBe(200)

      const activeAfterRevoke = await api(`/api/repos/${repoId}/decisions?activeOnly=1`)
      const activeJson = (await activeAfterRevoke.json()) as { decisions: unknown[] }
      expect(activeJson.decisions).toHaveLength(0)

      const cliAfterOut = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await managedMain(['rule-list', '--project', repoId])
        const allParsed = JSON.parse(String(cliAfterOut.mock.calls[0]?.[0])) as Array<{
          decision: { id: string }
          status: string
          change_history: Array<{ change_type: string }>
        }>
        expect(allParsed[0]?.status).toBe('revoked')
        expect(allParsed[0]?.change_history.some((c) => c.change_type === 'revoked')).toBe(true)
      } finally {
        cliAfterOut.mockRestore()
      }

      // 7. mode=override + promote_same_scope 成功写入规则，且同 client_request_id 在旧 revision(SUPERSEDED) 重放幂等
      const overridePromoteRes = await api(`/api/tickets/${taskOnceId}/decision`, {
        request_id: reqOnce.value.id,
        revision: 1,
        option_id: 'option-2',
        mode: 'override',
        reason: '改用长期规则 GBK',
        answer_scope: 'promote_same_scope',
        client_request_id: 'http-override-promote-1',
      })
      expect(overridePromoteRes.status).toBe(200)
      const overridePromoteJson = (await overridePromoteRes.json()) as {
        applied_scope: string
        promotion_status: string
        promoted_decision?: { id: string; decision_key: string; selected_option_id: string }
      }
      expect(overridePromoteJson.applied_scope).toBe('promote_same_scope')
      expect(overridePromoteJson.promotion_status).toBe('promoted')
      expect(overridePromoteJson.promoted_decision?.decision_key).toBe('http.once.pref')
      expect(overridePromoteJson.promoted_decision?.selected_option_id).toBe('option-2')

      const overrideReplayRes = await api(`/api/tickets/${taskOnceId}/decision`, {
        request_id: reqOnce.value.id,
        revision: 1,
        option_id: 'option-2',
        mode: 'override',
        reason: '改用长期规则 GBK',
        answer_scope: 'promote_same_scope',
        client_request_id: 'http-override-promote-1',
      })
      expect(overrideReplayRes.status).toBe(200)
      const overrideReplayJson = (await overrideReplayRes.json()) as { idempotent_replay?: boolean }
      expect(overrideReplayJson.idempotent_replay).toBe(true)
    })
  })
})
