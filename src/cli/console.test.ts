/**
 * 控制台端点的行为测试。
 *
 * 用注入的假 query 起一个真实 http server —— 验证路由 / 状态码 / JSON 形状 / SPA 托管，
 * 不依赖 Postgres。真实数据库的那一段由 `console-db.test.ts` 与 `pnpm run console` 验证。
 *
 * 鉴权：`withServer` 默认先登录并把会话 Cookie 注入 `api`，业务用例不重复关心登录；
 * `{ anonymous: true }` 时不登录，用来断言「未登录进不去」。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRawLogStore } from '../shared/raw-log-store.js'
import { listenTestServer } from '../test-support/http-server.js'
import {
  type ConsoleActions,
  type ConsoleDeps,
  createConsoleDoctorProbe,
  createConsoleHandler,
  type QueryFn,
  type Row,
  startConsole,
} from './console.js'
import { type AuthOptions, ConsoleAuth, SESSION_COOKIE } from './console-auth.js'
import { CONSOLE_TOKEN_PLACEHOLDER } from './console-page.js'
import type { DoctorDeps, DoctorReport } from './doctor.js'
import { resolveGitHubPrGateways } from './pr-gateways.js'

const TASK_ID = '1d891a16-be91-4763-8333-38edd182a824'
const DECISION_ID = '2e991a16-be91-4763-8333-38edd182a824'
const TOKEN = 'test-token-0123456789abcdef'
const PASSWORD = 'test-password-0123456789'

type ServerDeps = Omit<ConsoleDeps, 'auth'> & { readonly auth?: AuthOptions }
type ApiFetch = ((path: string, init?: RequestInit) => Promise<Response>) & {
  readonly csrfToken?: string
}

async function loginSession(
  fetch: typeof globalThis.fetch,
  base: string,
): Promise<{ readonly cookie: string; readonly csrfToken: string }> {
  const res = await loginRequest(fetch, base, PASSWORD)
  if (res.status !== 200) throw new Error(`测试登录失败：HTTP ${res.status}`)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const pair = setCookie.split(';')[0] ?? ''
  if (!pair.startsWith(`${SESSION_COOKIE}=`)) {
    throw new Error(`登录没有返回会话 Cookie：${setCookie}`)
  }
  const body = (await res.json()) as { csrf_token?: string }
  if (typeof body.csrf_token !== 'string' || body.csrf_token === '') {
    throw new Error('登录未返回会话级 csrf_token')
  }
  return { cookie: pair, csrfToken: body.csrf_token }
}

function loginRequest(
  fetch: typeof globalThis.fetch,
  base: string,
  password: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-keel-console': TOKEN, ...extra },
    body: JSON.stringify({ password }),
  })
}

async function withServer(
  deps: QueryFn | ServerDeps,
  fn: (base: string, api: ApiFetch, fetch: typeof globalThis.fetch) => Promise<void>,
  opts: { readonly anonymous?: boolean } = {},
): Promise<void> {
  const input: ServerDeps = typeof deps === 'function' ? { query: deps } : deps
  const resolved: ConsoleDeps = {
    query: input.query,
    token: input.token ?? TOKEN,
    auth: input.auth ?? { password: PASSWORD },
    ...(input.authInstance !== undefined ? { authInstance: input.authInstance } : {}),
    ...(input.rawLogStore !== undefined ? { rawLogStore: input.rawLogStore } : {}),
    ...(input.autonomyCacheTtlMs !== undefined
      ? { autonomyCacheTtlMs: input.autonomyCacheTtlMs }
      : {}),
    ...(input.act !== undefined ? { act: input.act } : {}),
    ...(input.boundHost !== undefined ? { boundHost: input.boundHost } : {}),
    ...(input.secureCookie !== undefined ? { secureCookie: input.secureCookie } : {}),
    ...(input.webDir !== undefined ? { webDir: input.webDir } : {}),
    ...(input.doctor !== undefined ? { doctor: input.doctor } : {}),
  }
  const handler = createConsoleHandler(resolved)
  const server = createServer((req, res) => {
    handler(req, res).catch(() => res.end())
  })
  const { baseUrl: base, fetch, close } = await listenTestServer(server)
  try {
    const logged = opts.anonymous === true ? undefined : await loginSession(fetch, base)
    const rawApi = (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: {
          ...(logged === undefined ? {} : { cookie: logged.cookie }),
          ...(init.headers as Record<string, string> | undefined),
        },
      })
    const api: ApiFetch = Object.assign(
      rawApi,
      logged === undefined ? {} : { csrfToken: logged.csrfToken },
    )
    await fn(base, api, fetch)
  } finally {
    await close()
  }
}

function fakeActions() {
  const calls: string[] = []
  const act: ConsoleActions = {
    async ticketDecision(ticketTaskId, requestId, revision, optionId, mode, reason) {
      calls.push(
        `ticketDecision ${ticketTaskId} ${requestId}@${revision} ${optionId} ${mode} ${reason ?? ''}`,
      )
      return { status: 200, body: { ok: true, requestId, optionId, taskStatus: 'READY' } }
    },
    async ticketControl(ticketTaskId, action, reason) {
      calls.push(`ticketControl ${ticketTaskId} ${action} ${reason ?? ''}`)
      return { status: 200, body: { ok: true, taskId: ticketTaskId, status: 'PAUSED' } }
    },
    async prDecision(ticketTaskId, input) {
      calls.push(
        `prDecision ${ticketTaskId} ${input.decision} ${input.headSha} ${input.feedback ?? input.reason ?? ''}`,
      )
      return {
        status: 200,
        body: { ok: true, taskId: ticketTaskId, decision: input.decision, headSha: input.headSha },
      }
    },
  }
  return { act, calls }
}

function ticketAction(
  api: ApiFetch,
  verb: 'decision' | 'control' | 'pr-decision',
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return api(`/api/tickets/${TASK_ID}/${verb}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-keel-console': api.csrfToken ?? TOKEN,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function fakeQuery(rows: {
  repos?: readonly Row[]
  statsDays?: readonly Row[]
  statsTotals?: readonly Row[]
  workflows?: readonly Row[]
  workflow?: readonly Row[]
  workflowNodes?: readonly Row[]
  workflowEvidence?: readonly Row[]
  workflowGraph?: readonly Row[]
  ticket?: readonly Row[]
  ticketNode?: readonly Row[]
  ticketStages?: readonly Row[]
  ticketEvents?: readonly Row[]
  ticketDecisions?: readonly Row[]
  ticketProposals?: readonly Row[]
  ticketResolutions?: readonly Row[]
  ticketActions?: readonly Row[]
  ticketChecks?: readonly Row[]
  systemicIncidents?: readonly Row[]
  runtimeUpgrades?: readonly Row[]
}): QueryFn {
  return async (sql: string) => {
    if (sql.includes('WITH days AS')) return rows.statsDays ?? []
    if (sql.includes('AS tasks_done')) return rows.statsTotals ?? []
    if (sql.includes('FROM managed_workflow_evidence')) return rows.workflowEvidence ?? []
    if (sql.includes('FROM managed_workflow_graph')) return rows.workflowGraph ?? []
    if (sql.includes('FROM managed_workflow w')) return rows.workflows ?? []
    if (sql.includes('SELECT to_jsonb(nodes) AS node')) {
      return (rows.workflowNodes ?? []).map((node) => ({ node }))
    }
    if (sql.includes('FROM managed_workflow WHERE id = $1')) return rows.workflow ?? []
    if (sql.includes('FROM managed_ticket_task t')) return rows.ticket ?? []
    if (sql.includes('FROM managed_workflow_node n')) return rows.ticketNode ?? []
    if (sql.includes('FROM managed_ticket_stage')) return rows.ticketStages ?? []
    if (sql.includes('FROM managed_ticket_event')) return rows.ticketEvents ?? []
    if (sql.includes('FROM managed_decision_request')) return rows.ticketDecisions ?? []
    if (sql.includes('FROM managed_tianwen_proposal')) return rows.ticketProposals ?? []
    if (sql.includes('FROM managed_decision_resolution')) return rows.ticketResolutions ?? []
    if (sql.includes('FROM managed_action_intent')) return rows.ticketActions ?? []
    if (sql.includes('FROM managed_check_target')) return rows.ticketChecks ?? []
    if (sql.includes('FROM public.managed_systemic_incident')) return rows.systemicIncidents ?? []
    if (sql.includes('FROM public.managed_runtime_upgrade')) return rows.runtimeUpgrades ?? []
    if (sql.includes('FROM repo')) return rows.repos ?? []
    return []
  }
}

describe('keel console 鉴权与 SPA 静态托管', () => {
  it('未登录访问根路径 302 到 /login；静态资源 /assets/* 放行以渲染 SPA 登录页', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-web-anon-'))
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true })
      writeFileSync(
        join(dir, 'index.html'),
        `<!doctype html><html><head><meta name="keel-console-token" content="${CONSOLE_TOKEN_PLACEHOLDER}" /></head><body><div id="root"></div></body></html>`,
      )
      writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("login-spa");')
      writeFileSync(join(dir, 'secret.txt'), 'secret')

      await withServer(
        { query: fakeQuery({}), webDir: dir, token: TOKEN },
        async (base, _api, fetch) => {
          const home = await fetch(`${base}/`, { redirect: 'manual' })
          expect(home.status).toBe(302)
          expect(home.headers.get('location')).toBe('/login')

          const asset = await fetch(`${base}/assets/app.js`)
          expect(asset.status).toBe(200)
          expect(await asset.text()).toBe('console.log("login-spa");')

          const missing = await fetch(`${base}/assets/missing.js`)
          expect(missing.status).toBe(404)

          const traversal = await fetch(`${base}/assets/../secret.txt`, { redirect: 'manual' })
          expect(traversal.status).toBe(302)
          expect(traversal.headers.get('location')).toBe('/login')
        },
        { anonymous: true },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('未登录访问 API 401，不泄漏事实', async () => {
    await withServer(
      fakeQuery({ workflows: [{ id: TASK_ID, status: 'RUNNING' }] }),
      async (base, _api, fetch) => {
        for (const path of [
          '/api/workflows',
          '/api/stats',
          '/api/meta',
          `/api/workflows/${TASK_ID}`,
          `/api/tickets/${TASK_ID}`,
        ]) {
          const res = await fetch(`${base}${path}`)
          expect(res.status).toBe(401)
          const body = (await res.json()) as { ok: boolean; error: string }
          expect(body.ok).toBe(false)
          expect(body.error).toBe('未登录')
        }
      },
      { anonymous: true },
    )
  })

  it('登录页由 SPA /login 承载，注入本机令牌并放行静态资源', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-login-spa-'))
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true })
      writeFileSync(
        join(dir, 'index.html'),
        `<!doctype html><html><head><meta name="keel-console-token" content="${CONSOLE_TOKEN_PLACEHOLDER}" /></head><body><div id="root"></div></body></html>`,
      )
      await withServer(
        { query: fakeQuery({}), webDir: dir, token: TOKEN },
        async (base, _api, fetch) => {
          const res = await fetch(`${base}/login`)
          expect(res.status).toBe(200)
          expect(res.headers.get('content-type')).toContain('text/html')
          const html = await res.text()
          expect(html).toContain('<div id="root"></div>')
          expect(html).toContain(`name="keel-console-token" content="${TOKEN}"`)
          expect(html).not.toContain(CONSOLE_TOKEN_PLACEHOLDER)
        },
        { anonymous: true },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('已登录访问 /login 直接回控制台', async () => {
    await withServer(fakeQuery({}), async (_base, api) => {
      const res = await api('/login', { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/')
    })
  })

  it('错误口令 401，且不签发 Cookie', async () => {
    await withServer(
      fakeQuery({}),
      async (base, _api, fetch) => {
        const res = await loginRequest(fetch, base, 'wrong-password')
        expect(res.status).toBe(401)
        expect(res.headers.get('set-cookie')).toBeNull()
        const body = (await res.json()) as { ok: boolean; error: string }
        expect(body.error).toBe('口令不正确')
      },
      { anonymous: true },
    )
  })

  it('正确口令签发 HttpOnly / SameSite=Strict Cookie', async () => {
    await withServer(
      fakeQuery({}),
      async (base, _api, fetch) => {
        const res = await loginRequest(fetch, base, PASSWORD)
        expect(res.status).toBe(200)
        const setCookie = res.headers.get('set-cookie') ?? ''
        expect(setCookie).toContain(`${SESSION_COOKIE}=`)
        expect(setCookie).toContain('HttpOnly')
        expect(setCookie).toContain('SameSite=Strict')
        expect(setCookie).toContain('Max-Age=43200')
      },
      { anonymous: true },
    )
  })

  it('保持登录使用 7 天会话，限流触发 429，退出清 Cookie', async () => {
    await withServer(
      fakeQuery({}),
      async (base, _api, fetch) => {
        const res = await fetch(`${base}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-keel-console': TOKEN },
          body: JSON.stringify({ password: PASSWORD, remember: true }),
        })
        expect(res.status).toBe(200)
        expect(res.headers.get('set-cookie')).toContain('Max-Age=604800')
      },
      { anonymous: true },
    )

    await withServer(
      fakeQuery({}),
      async (base, _api, fetch) => {
        for (let i = 0; i < 5; i += 1) {
          expect((await loginRequest(fetch, base, 'wrong')).status).toBe(401)
        }
        const limited = await loginRequest(fetch, base, 'wrong')
        expect(limited.status).toBe(429)
        expect(limited.headers.get('retry-after')).toBeTruthy()
      },
      { anonymous: true },
    )

    await withServer(fakeQuery({}), async (_base, api) => {
      expect((await api('/api/workflows')).status).toBe(200)
      const out = await api('/api/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-keel-console': api.csrfToken ?? TOKEN },
        body: '{}',
      })
      expect(out.status).toBe(200)
      expect((await api('/api/workflows')).status).toBe(401)
    })
  })

  it('GET / 注入令牌到 SPA index.html，/assets/* 提供构建产物并拦截路径穿越', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-web-test-'))
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true })
      writeFileSync(
        join(dir, 'index.html'),
        `<!doctype html><html><head><meta name="keel-console-token" content="${CONSOLE_TOKEN_PLACEHOLDER}" /></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>`,
      )
      writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("keel-spa");')
      writeFileSync(join(dir, 'secret.txt'), 'secret')

      await withServer({ query: fakeQuery({}), webDir: dir, token: TOKEN }, async (_base, api) => {
        const page = await api('/')
        expect(page.status).toBe(200)
        expect(page.headers.get('x-frame-options')).toBe('DENY')
        expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
        const html = await page.text()
        expect(html).toContain(`content="${api.csrfToken ?? ''}"`)
        expect(html).not.toContain(CONSOLE_TOKEN_PLACEHOLDER)

        const asset = await api('/assets/app.js')
        expect(asset.status).toBe(200)
        expect(asset.headers.get('content-type')).toContain('application/javascript')
        expect(await asset.text()).toBe('console.log("keel-spa");')

        const traversal = await api('/assets/../secret.txt')
        expect(traversal.status).toBe(404)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺失静态产物目录时返回明确中文提示而非崩溃', async () => {
    await withServer(
      { query: fakeQuery({}), webDir: join(tmpdir(), 'non-existent-keel-web'), token: TOKEN },
      async (_base, api) => {
        const res = await api('/')
        expect(res.status).toBe(200)
        const html = await res.text()
        expect(html).toContain('Keel 前端尚未构建')
        expect(html).toContain('pnpm run build:web')
      },
    )
  })
})

describe('keel console 读写 API', () => {
  it('GET /api/meta 返回纯 managed 状态、标签与转移表映射', async () => {
    await withServer(fakeQuery({}), async (_base, api) => {
      const res = await api('/api/meta')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        statuses: {
          workflow: readonly string[]
          ticket: readonly string[]
          stages: readonly string[]
        }
        statusLabels?: unknown
        managedStatusLabels: Record<string, string>
        managedStageLabels: Record<string, string>
        managedEventLabels: Record<string, string>
        workflowTransitions: readonly { id: string }[]
        ticketTransitions: readonly { id: string }[]
      }
      expect(body.statusLabels).toBeUndefined()
      expect(body.statuses.workflow).toContain('RUNNING')
      expect(body.statuses.ticket).toContain('CHECKING')
      expect(body.statuses.stages).toEqual(['execute', 'verify', 'review', 'land'])
      expect(body.managedStatusLabels.WAITING_HUMAN).toBe('待你处理')
      expect(body.managedStageLabels.verify).toBe('验证')
      expect(body.managedEventLabels.ManagedTicketProgress).toBe('执行进展')
      expect(body.workflowTransitions.some((t) => t.id === 'MW-001')).toBe(true)
      expect(body.ticketTransitions.some((t) => t.id === 'MT-001')).toBe(true)
    })
  })

  it('GET /api/tickets/:id 返回完整 managed ticket 详情，非法或缺失返回 404', async () => {
    const query = fakeQuery({
      ticket: [
        {
          id: TASK_ID,
          ticket_id: 'keel-173',
          ticket_title: '验证恢复',
          current_stage: 'verify',
          status: 'RUNNING',
          repo: 'https://github.com/jionpz/keel.git',
          repo_provider: 'github',
        },
      ],
      ticketNode: [
        {
          id: 'n1',
          workflow_id: 'wf-1',
          current_graph_version: 1,
          node_key: 'verify-recovery',
          external_issue: 'jionpz/keel#173',
          depends_on: ['recovery-policy'],
        },
      ],
      workflowNodes: [
        {
          id: 'n0',
          node_key: 'recovery-policy',
          ticket_id: 'keel-169',
          external_issue: 'jionpz/keel#169',
        },
        {
          id: 'n1',
          node_key: 'verify-recovery',
          ticket_id: 'keel-173',
          external_issue: 'jionpz/keel#173',
          ticket_task_id: TASK_ID,
        },
      ],
      ticketStages: [{ id: 'st-1', stage: 'verify', attempt: 1, status: 'RUNNING' }],
      ticketEvents: [
        {
          seq: 10,
          type: 'ManagedTicketProgress',
          payload: { stage: 'verify', message: '第 3 项运行中' },
          occurred_at: '2026-11-28T10:09:58Z',
        },
      ],
      ticketDecisions: [
        {
          id: DECISION_ID,
          revision: 1,
          status: 'WAITING_HUMAN',
          question: '确认继续？',
          options: [{ id: 'approve' }, { id: 'reject' }],
        },
      ],
      ticketChecks: [
        {
          id: 'chk-1',
          pr_number: 173,
          pr_url: 'https://github.com/jionpz/keel/pull/173',
          status: 'CHECKING',
        },
      ],
    })

    await withServer(query, async (_base, api) => {
      const res = await api(`/api/tickets/${TASK_ID}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        projection: string
        ticket: Row
        node: Row
        siblings: Row[]
        stages: Row[]
        events: Row[]
        decisions: Row[]
        checkTargets: Row[]
        view_model: { title?: string; steps?: unknown[] }
      }
      expect(body.projection).toBe('jstack-managed-v1')
      expect(body.ticket.ticket_title).toBe('验证恢复')
      expect(body.node.external_issue).toBe('jionpz/keel#173')
      expect(body.siblings).toHaveLength(2)
      expect(body.stages).toHaveLength(1)
      expect(body.events).toHaveLength(1)
      expect(body.decisions).toHaveLength(1)
      expect(body.checkTargets[0]?.pr_number).toBe(173)
      expect(body.view_model.steps).toHaveLength(5)

      expect((await api('/api/tickets/not-a-uuid')).status).toBe(404)
    })

    await withServer(fakeQuery({ ticket: [] }), async (_base, api) => {
      expect((await api(`/api/tickets/${TASK_ID}`)).status).toBe(404)
    })
  })

  it('POST /api/tickets/:id/decision 与 /control 严格校验参数、CSRF 并转调动作', async () => {
    const { act, calls } = fakeActions()
    await withServer({ query: fakeQuery({}), act }, async (_base, api) => {
      expect(
        (
          await ticketAction(
            api,
            'decision',
            { request_id: DECISION_ID, revision: 1, option_id: 'approve' },
            { 'x-keel-console': '' },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await ticketAction(api, 'decision', {
            request_id: 'bad',
            revision: 1,
            option_id: 'approve',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await ticketAction(api, 'decision', {
            request_id: DECISION_ID,
            revision: 1,
            option_id: 'approve',
            mode: 'override',
          })
        ).status,
      ).toBe(400)

      const okDecide = await ticketAction(api, 'decision', {
        request_id: DECISION_ID,
        revision: 1,
        option_id: 'approve',
      })
      expect(okDecide.status).toBe(200)

      expect((await ticketAction(api, 'control', { action: 'invalid' })).status).toBe(400)
      const okPause = await ticketAction(api, 'control', { action: 'pause', reason: '排查中' })
      expect(okPause.status).toBe(200)

      expect(calls).toEqual([
        `ticketDecision ${TASK_ID} ${DECISION_ID}@1 approve answer `,
        `ticketControl ${TASK_ID} pause 排查中`,
      ])
    })
  })

  it('POST /api/tickets/:id/pr-decision 校验 head_sha、decision、reason/feedback 与 CSRF 并转调动作', async () => {
    const { act, calls } = fakeActions()
    const headSha = 'a'.repeat(40)
    await withServer({ query: fakeQuery({}), act }, async (_base, api) => {
      expect(
        (
          await ticketAction(
            api,
            'pr-decision',
            { decision: 'approve', head_sha: headSha },
            { 'x-keel-console': '' },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await ticketAction(api, 'pr-decision', {
            decision: 'approve',
            head_sha: 'not-a-sha',
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await ticketAction(api, 'pr-decision', {
            decision: 'rework',
            head_sha: headSha,
          })
        ).status,
      ).toBe(400)
      expect(
        (
          await ticketAction(api, 'pr-decision', {
            decision: 'reject',
            head_sha: headSha,
          })
        ).status,
      ).toBe(400)

      const okApprove = await ticketAction(api, 'pr-decision', {
        decision: 'approve',
        head_sha: headSha,
        reason: '人工复核通过',
      })
      expect(okApprove.status).toBe(200)

      const okRework = await ticketAction(api, 'pr-decision', {
        decision: 'rework',
        head_sha: headSha,
        feedback: '补测边界条件',
      })
      expect(okRework.status).toBe(200)

      expect(calls).toEqual([
        `prDecision ${TASK_ID} approve ${headSha} 人工复核通过`,
        `prDecision ${TASK_ID} rework ${headSha} 补测边界条件`,
      ])
    })
  })

  it('GET /api/workflows 返回 workflows 与 repos，/api/stats 返回统计，旧 /api/tasks 返回 404', async () => {
    const query = fakeQuery({
      repos: [{ id: 'repo-1', repo: 'file:///tmp/x', provider: 'local', default_branch: 'main' }],
      workflows: [{ id: TASK_ID, status: 'RUNNING', current_graph_version: 2, node_count: 1 }],
      workflow: [{ id: TASK_ID, status: 'READY', current_graph_version: 1 }],
      workflowNodes: [{ id: 'n1', node_key: 'ticket-1', status: 'ARCHIVED' }],
      statsDays: [
        {
          date: '2026-11-27',
          runs: 3,
          runs_ok: 3,
          runs_failed: 0,
          cost_usd: '0.5',
          tasks_done: 1,
          tasks_failed: 0,
          issues_solved: 1,
        },
      ],
      statsTotals: [{ tasks: 1, tasks_done: 1, runs: 3, cost_usd: '0.5' }],
      systemicIncidents: [
        {
          id: 'inc-1',
          attribution: 'keel',
          root_cause_code: 'RUNTIME_CRASH',
          status: 'FIX_MERGED_PENDING_DEPLOY',
          issue_number: 388,
          recovery_failures: 1,
          max_recovery_failures: 3,
          last_error: 'pending deploy',
          updated_at: '2026-12-08T00:00:00Z',
        },
      ],
      runtimeUpgrades: [
        {
          id: 'upg-1',
          component: 'keel',
          target_repo_authority: 'github.com/jionpz/keel',
          fix_merge_sha: 'a'.repeat(40),
          from_version: '0.9.0-rc.1',
          to_version: '0.9.0-rc.2',
          to_digest: 'sha256:' + 'b'.repeat(64),
          status: 'ROLLED_BACK',
          rollback_verified: true,
          last_error: 'probe failed',
          updated_at: '2026-12-08T00:01:00Z',
        },
      ],
    })

    await withServer({ query }, async (_base, api) => {
      const workflowsRes = await api('/api/workflows')
      expect(workflowsRes.status).toBe(200)
      const workflowsBody = (await workflowsRes.json()) as {
        projection: string
        watermark: string
        workflows: unknown[]
        repos: unknown[]
        work_items: unknown[]
      }
      expect(workflowsBody.projection).toBe('jstack-managed-v1')
      expect(typeof workflowsBody.watermark).toBe('string')
      expect(workflowsBody.watermark.length).toBeGreaterThan(0)
      expect(workflowsBody.workflows).toHaveLength(1)
      expect(workflowsBody.repos).toHaveLength(1)
      expect(workflowsBody.work_items).toHaveLength(1)

      const unchangedRes = await api(
        `/api/workflows?since=${encodeURIComponent(workflowsBody.watermark)}`,
      )
      expect(unchangedRes.status).toBe(200)
      const unchangedBody = (await unchangedRes.json()) as {
        projection: string
        unchanged?: boolean
        watermark?: string
        workflows?: unknown[]
      }
      expect(unchangedBody.unchanged).toBe(true)
      expect(unchangedBody.watermark).toBe(workflowsBody.watermark)
      expect(unchangedBody.workflows).toBeUndefined()

      const wfDetailRes = await api(`/api/workflows/${TASK_ID}`)
      expect(wfDetailRes.status).toBe(200)
      const wfDetail = (await wfDetailRes.json()) as { view_model?: { steps?: unknown[] } }
      expect(wfDetail.view_model?.steps).toHaveLength(5)
      const statsRes = await api('/api/stats')
      expect(statsRes.status).toBe(200)
      const statsBody = (await statsRes.json()) as {
        funnel?: { completed: number }
        service_health?: unknown[]
        runtime?: { version: string; manifest_status: string }
        systemic_incidents?: { id: string; status: string }[]
        runtime_upgrades?: { id: string; status: string; rollback_verified: boolean }[]
        autonomy?: {
          verdict: string
          thresholds?: { min_authorized_tasks: number }
          sample_gap?: { tasks_remaining: number; window_days_remaining: number }
          improvement_backlog?: unknown[]
        }
      }
      expect(statsBody.funnel).toBeDefined()
      expect(Array.isArray(statsBody.service_health)).toBe(true)
      expect(statsBody.runtime?.version).toBeTruthy()
      expect(statsBody.systemic_incidents).toHaveLength(1)
      expect(statsBody.systemic_incidents?.[0]?.status).toBe('FIX_MERGED_PENDING_DEPLOY')
      expect(statsBody.runtime_upgrades).toHaveLength(1)
      expect(statsBody.runtime_upgrades?.[0]?.rollback_verified).toBe(true)
      const incidentsRes = await api('/api/systemic-incidents')
      expect(incidentsRes.status).toBe(200)
      const incidentsBody = (await incidentsRes.json()) as { incidents: { id: string }[] }
      expect(incidentsBody.incidents[0]?.id).toBe('inc-1')
      const upgradesRes = await api('/api/upgrades')
      expect(upgradesRes.status).toBe(200)
      const upgradesBody = (await upgradesRes.json()) as { upgrades: { id: string }[] }
      expect(upgradesBody.upgrades[0]?.id).toBe('upg-1')
      expect(statsBody.autonomy?.verdict).toBe('INSUFFICIENT_SAMPLE')
      expect(statsBody.autonomy).toMatchObject({
        verdict_scope: 'per_completion_target',
        merged_original_issues: {
          production_all_issues: { matured: 0, on_time_unattended: 0, on_time_rate: null },
        },
      })
      expect(statsBody.autonomy?.thresholds?.min_authorized_tasks).toBe(300)
      expect(statsBody.autonomy?.sample_gap?.window_days_remaining).toBe(0)
      expect(statsBody.autonomy?.sample_gap?.tasks_remaining).toBe(300)
      expect(Array.isArray(statsBody.autonomy?.improvement_backlog)).toBe(true)
      expect((await api('/api/tasks')).status).toBe(404)
      expect((await api(`/api/tasks/${TASK_ID}`)).status).toBe(404)
    })
  })

  it('数据库不可用时：匿名 /healthz 脱敏，已登录保留排障详情', async () => {
    const broken: QueryFn = async () => {
      throw new Error('connection refused')
    }
    await withServer(
      broken,
      async (base, _api, fetch) => {
        const res = await fetch(`${base}/healthz`)
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({ ok: false })
      },
      { anonymous: true },
    )
    await withServer(broken, async (_base, api) => {
      const res = await api('/healthz')
      expect(res.status).toBe(503)
      const body = (await res.json()) as { ok: boolean; error: string; connection: string }
      expect(body.error).toContain('connection refused')
      expect(body.connection).toContain('postgres')
    })
  })

  it('控制台 503 与 /healthz 绝不泄露数据库连接串口令或内联 DSN', async () => {
    const saved = process.env.KEEL_DATABASE_URL
    process.env.KEEL_DATABASE_URL =
      'postgres://keel_user:super_secret_pw@db.internal:5432/keel_prod?sslpassword=keypass'
    try {
      const broken: QueryFn = async () => {
        throw new Error(
          'failed to connect postgresql://keel_user:super_secret_pw@db.internal:5432/keel_prod',
        )
      }
      await withServer(broken, async (_base, api) => {
        const health = await api('/healthz')
        expect(health.status).toBe(503)
        const healthText = await health.text()
        expect(healthText).toContain('postgres://***@db.internal:5432/keel_prod?sslpassword=***')
        expect(healthText).not.toContain('super_secret_pw')
        expect(healthText).not.toContain('keel_user')
        expect(healthText).not.toContain('keypass')

        const workflows = await api('/api/workflows')
        expect(workflows.status).toBe(503)
        const wfText = await workflows.text()
        expect(wfText).toContain('postgres://***@db.internal:5432/keel_prod?sslpassword=***')
        expect(wfText).toContain('postgres://***')
        expect(wfText).not.toContain('super_secret_pw')
        expect(wfText).not.toContain('keel_user')
        expect(wfText).not.toContain('keypass')
      })
    } finally {
      if (saved === undefined) delete process.env.KEEL_DATABASE_URL
      else process.env.KEEL_DATABASE_URL = saved
    }
  })

  it('reconcile-pr、reobserve-checks 与 workflows/:id/retry 校验 CSRF、方法与 UUID 并转发执行', async () => {
    const calls: string[] = []
    const act: ConsoleActions = {
      ...fakeActions().act,
      async reconcilePr(ticketTaskId) {
        calls.push(`reconcilePr ${ticketTaskId}`)
        return { status: 200, body: { ok: true, disposition: 'OPEN' } }
      },
      async reobserveChecks(ticketTaskId) {
        calls.push(`reobserveChecks ${ticketTaskId}`)
        return { status: 200, body: { ok: true, status: 'CHECKING' } }
      },
      async superviseTicket(ticketTaskId) {
        calls.push(`superviseTicket ${ticketTaskId}`)
        return {
          status: 200,
          body: {
            ok: true,
            worked: true,
            result: { kind: 'deterministic_recovery', status: 'RESCUED', taskId: ticketTaskId },
          },
        }
      },
      async workflowRetry(workflowId, nodeKey) {
        calls.push(`workflowRetry ${workflowId} ${nodeKey ?? ''}`)
        return { status: 200, body: { ok: true, workflowId, status: 'READY' } }
      },
    }

    await withServer({ query: fakeQuery({}), act }, async (_base, api) => {
      const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
        api(path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-keel-console': api.csrfToken ?? TOKEN,
            ...headers,
          },
          body: JSON.stringify(body),
        })

      // CSRF 缺失应被 403 拒绝
      expect(
        (await post(`/api/tickets/${TASK_ID}/reconcile-pr`, {}, { 'x-keel-console': '' })).status,
      ).toBe(403)
      expect(
        (await post(`/api/tickets/${TASK_ID}/supervise`, {}, { 'x-keel-console': '' })).status,
      ).toBe(403)
      expect(
        (await post(`/api/workflows/${TASK_ID}/retry`, {}, { 'x-keel-console': '' })).status,
      ).toBe(403)

      // 非法 UUID 与非法方法
      expect((await post('/api/tickets/not-uuid/reconcile-pr')).status).toBe(404)
      expect((await post('/api/tickets/not-uuid/supervise')).status).toBe(404)
      expect((await api(`/api/workflows/${TASK_ID}/retry`, { method: 'GET' })).status).toBe(405)

      // 合法请求正常转发
      expect((await post(`/api/tickets/${TASK_ID}/reconcile-pr`, {})).status).toBe(200)
      expect((await post(`/api/tickets/${TASK_ID}/reobserve-checks`, {})).status).toBe(200)
      expect((await post(`/api/tickets/${TASK_ID}/supervise`, {})).status).toBe(200)
      expect((await post(`/api/workflows/${TASK_ID}/retry`, { node_key: 'n-1' })).status).toBe(200)

      expect(calls).toEqual([
        `reconcilePr ${TASK_ID}`,
        `reobserveChecks ${TASK_ID}`,
        `superviseTicket ${TASK_ID}`,
        `workflowRetry ${TASK_ID} n-1`,
      ])
    })

    // 鉴权与四道写校验矩阵覆盖 reconcile-pr / reobserve-checks / supervise / workflows/:id/retry
    const writeEndpoints = [
      `/api/tickets/${TASK_ID}/reconcile-pr`,
      `/api/tickets/${TASK_ID}/reobserve-checks`,
      `/api/tickets/${TASK_ID}/supervise`,
      `/api/workflows/${TASK_ID}/retry`,
    ]
    await withServer(
      { query: fakeQuery({}), act },
      async (_base, api) => {
        for (const path of writeEndpoints) {
          expect(
            (
              await api(path, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-keel-console': TOKEN },
                body: '{}',
              })
            ).status,
          ).toBe(401)
        }
      },
      { anonymous: true },
    )
    await withServer({ query: fakeQuery({}), act }, async (_base, api) => {
      for (const path of writeEndpoints) {
        expect(
          (
            await api(path, {
              method: 'POST',
              headers: {
                host: 'evil.example.com',
                'content-type': 'application/json',
                'x-keel-console': TOKEN,
              },
              body: '{}',
            })
          ).status,
        ).toBe(403)
        expect(
          (
            await api(path, {
              method: 'POST',
              headers: {
                origin: 'https://evil.example.com',
                'content-type': 'application/json',
                'x-keel-console': TOKEN,
              },
              body: '{}',
            })
          ).status,
        ).toBe(403)
        expect(
          (
            await api(path, {
              method: 'POST',
              headers: {
                'content-type': 'application/json-patch+json',
                'x-keel-console': api.csrfToken ?? TOKEN,
              },
              body: '{}',
            })
          ).status,
        ).toBe(415)
        expect(
          (
            await api(path, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
          ).status,
        ).toBe(403)
      }
    })
  })

  it('reobserve-checks 校验目标 ID / head_sha 参数格式并转发匹配参数', async () => {
    const received: unknown[] = []
    const act: ConsoleActions = {
      ...fakeActions().act,
      async reobserveChecks(ticketTaskId, targetInput) {
        received.push({ ticketTaskId, targetInput })
        if (targetInput?.targetId && targetInput.targetId !== DECISION_ID) {
          return { status: 409, body: { ok: false, kind: 'CONFLICT', error: '目标已过期' } }
        }
        return { status: 200, body: { ok: true, status: 'CHECKING' } }
      },
    }
    await withServer({ query: fakeQuery({}), act }, async (_base, api) => {
      const post = (body: unknown) =>
        api(`/api/tickets/${TASK_ID}/reobserve-checks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-keel-console': api.csrfToken ?? TOKEN },
          body: JSON.stringify(body),
        })
      expect((await post({ target_id: 'bad-id' })).status).toBe(400)
      expect((await post({ head_sha: 'short' })).status).toBe(400)
      const stale = await post({
        target_id: '99999999-9999-4999-8999-999999999999',
        head_sha: 'a'.repeat(40),
      })
      expect(stale.status).toBe(409)
      const okRes = await post({ target_id: DECISION_ID, head_sha: 'b'.repeat(40) })
      expect(okRes.status).toBe(200)
      expect(received).toContainEqual({
        ticketTaskId: TASK_ID,
        targetInput: { targetId: DECISION_ID, headSha: 'b'.repeat(40) },
      })
    })
  })

  it('resolveGitHubPrGateways 依次回退 KEEL_GITHUB_TOKEN > GITHUB_TOKEN > gh auth token，无凭据返回空对象', async () => {
    const fromEnvKeel = await resolveGitHubPrGateways('https://github.com/jionpz/keel.git', {
      env: { KEEL_GITHUB_TOKEN: 'tok-keel', GITHUB_TOKEN: 'tok-gh' },
    })
    expect(fromEnvKeel.pullRequestStates).toBeDefined()
    expect(fromEnvKeel.mergeGateway).toBeDefined()

    const fromEnvGh = await resolveGitHubPrGateways('https://github.com/jionpz/keel.git', {
      env: { GITHUB_TOKEN: 'tok-gh' },
    })
    expect(fromEnvGh.pullRequestStates).toBeDefined()

    const hosts: string[] = []
    const fromCli = await resolveGitHubPrGateways('https://github.enterprise.local/acme/repo.git', {
      env: {},
      resolveToken: async (host) => {
        hosts.push(host)
        return 'tok-cli'
      },
    })
    expect(hosts).toEqual(['github.enterprise.local'])
    expect(fromCli.pullRequestStates).toBeDefined()

    const empty = await resolveGitHubPrGateways('https://github.com/jionpz/keel.git', {
      env: {},
      resolveToken: async () => '   ',
    })
    expect(empty).toEqual({})
  })

  it('GET /api/doctor 受鉴权保护，返回五类 Harness 状态并支持 15s 缓存与 ?refresh=1 强制刷新', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'keel-console-doctor-home-'))
    try {
      let nowMs = 1_000
      let runCalls = 0
      const doctorDeps: DoctorDeps = {
        homeDir: emptyHome,
        env: { OPENAI_API_KEY: 'sk-should-not-leak' },
        platform: 'darwin',
        arch: 'arm64',
        nodeVersion: 'v24.14.1',
        database: async () => ({
          status: 'ready',
          worker_health_ready: true,
          detail: null,
        }),
        githubToken: async () => 'ghp_secret_should_not_leak',
        elevatedReviewRepos: async () => [],
        run: (bin, args) => {
          if (bin === 'omp' && args[0] === '--version') runCalls++
          if (args[0] === '--version') return { ok: true, output: `${bin} 1.0.0\n` }
          if (bin === 'claude' && args[0] === 'auth')
            return { ok: true, output: '{"loggedIn":true}' }
          if (bin === 'codex' && args[0] === 'login') {
            return { ok: true, output: 'Logged in using ChatGPT' }
          }
          return { ok: true, output: '' }
        },
      }
      const probe = createConsoleDoctorProbe(doctorDeps, 15_000, () => nowMs)

      await withServer(
        { query: async () => [], doctor: probe },
        async (base, _api, fetch) => {
          const anon = await fetch(`${base}/api/doctor`)
          expect(anon.status).toBe(401)
        },
        { anonymous: true },
      )

      await withServer({ query: async () => [], doctor: probe }, async (_base, api) => {
        const res1 = await api('/api/doctor')
        expect(res1.status).toBe(200)
        const body1 = (await res1.json()) as DoctorReport
        expect(body1.format).toBe('keel-doctor/v1')
        expect(body1.managed_write.backend).toBe('host')
        expect(body1.harnesses.map((h) => h.id)).toEqual([
          'omp',
          'pi',
          'claude',
          'codex',
          'opencode',
        ])
        expect(JSON.stringify(body1)).not.toContain('sk-should-not-leak')
        expect(JSON.stringify(body1)).not.toContain('ghp_secret_should_not_leak')
        const callsAfterFirst = runCalls

        // 15s TTL 内命中缓存，不重复执行探测
        nowMs += 5_000
        const res2 = await api('/api/doctor')
        expect(res2.status).toBe(200)
        expect(runCalls).toBe(callsAfterFirst)

        // ?refresh=1 强制跳过缓存
        const res3 = await api('/api/doctor?refresh=1')
        expect(res3.status).toBe(200)
        expect(runCalls).toBeGreaterThan(callsAfterFirst)
      })
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('拦截 GET DNS rebinding、跨源 GET、URL 查询参数令牌与会话外/跨会话 CSRF', async () => {
    const { act } = fakeActions()
    await withServer({ query: fakeQuery({}), act, token: TOKEN }, async (base, api, fetch) => {
      // GET DNS rebinding（/login, /api/meta, /healthz）均返回 403
      expect((await fetch(`${base}/login`, { headers: { host: 'evil.example.com' } })).status).toBe(
        403,
      )
      expect((await api('/api/meta', { headers: { host: 'evil.example.com' } })).status).toBe(403)
      expect(
        (await fetch(`${base}/healthz`, { headers: { host: 'evil.example.com' } })).status,
      ).toBe(403)

      // 跨源 GET 拒绝
      expect(
        (await api('/api/meta', { headers: { origin: 'https://evil.example.com' } })).status,
      ).toBe(403)

      // URL query token 拒绝
      expect((await api('/api/meta?token=abc')).status).toBe(400)
      expect((await api('/api/meta?access_token=abc')).status).toBe(400)

      // 会话已轮换 CSRF：拿登录前静态 TOKEN 发起写请求必须被 403 拒绝
      const preLoginCsrfRes = await api(`/api/tickets/${TASK_ID}/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-keel-console': TOKEN },
        body: JSON.stringify({ action: 'pause' }),
      })
      expect(preLoginCsrfRes.status).toBe(403)

      // 第二个独立会话的 csrfToken 与当前会话不得互用
      const otherSession = await loginSession(fetch, base)
      const crossSessionRes = await api(`/api/tickets/${TASK_ID}/control`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-keel-console': otherSession.csrfToken,
        },
        body: JSON.stringify({ action: 'pause' }),
      })
      expect(crossSessionRes.status).toBe(403)
    })
  })

  it('分权限 Bearer 令牌支持 CLI/MCP 无 Origin 访问与 /api/v1/* 统一路由，且非回环裸露 fail-closed', async () => {
    const authInstance = new ConsoleAuth({ password: PASSWORD })
    const readTok = authInstance.issueScopedToken('read', 60_000)
    const adminTok = authInstance.issueScopedToken('admin', 60_000)
    const { act, calls } = fakeActions()

    await withServer(
      { query: fakeQuery({}), authInstance, act },
      async (base, _api, fetch) => {
        // read bearer 可访问 /api/v1/meta 与 /api/meta，不可发起写操作
        const v1Read = await fetch(`${base}/api/v1/meta`, {
          headers: { authorization: `Bearer ${readTok.token}` },
        })
        expect(v1Read.status).toBe(200)

        const writeDeniedForRead = await fetch(`${base}/api/v1/tickets/${TASK_ID}/control`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${readTok.token}`,
          },
          body: JSON.stringify({ action: 'pause' }),
        })
        expect(writeDeniedForRead.status).toBe(403)

        // 带跨源 Origin 的 Bearer 写请求被拒
        const crossOriginBearer = await fetch(`${base}/api/v1/tickets/${TASK_ID}/control`, {
          method: 'POST',
          headers: {
            origin: 'https://evil.example.com',
            'content-type': 'application/json',
            authorization: `Bearer ${adminTok.token}`,
          },
          body: JSON.stringify({ action: 'pause' }),
        })
        expect(crossOriginBearer.status).toBe(403)

        // 合法 CLI/MCP 无 Origin admin Bearer 写请求成功
        const adminOk = await fetch(`${base}/api/v1/tickets/${TASK_ID}/control`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminTok.token}`,
          },
          body: JSON.stringify({ action: 'pause', reason: 'cli-mcp' }),
        })
        expect(adminOk.status).toBe(200)
        expect(calls).toEqual([`ticketControl ${TASK_ID} pause cli-mcp`])
      },
      { anonymous: true },
    )

    // 非回环绑定缺少显式密码或未启用 TLS/allowRemote 时必须 fail-closed 拒绝启动
    await expect(startConsole({ host: '0.0.0.0', query: async () => [] })).rejects.toThrow(
      /KEEL_CONSOLE_PASSWORD/,
    )
    await expect(
      startConsole({ host: '0.0.0.0', auth: { password: PASSWORD }, query: async () => [] }),
    ).rejects.toThrow(/KEEL_CONSOLE_ALLOW_REMOTE|KEEL_CONSOLE_SECURE_COOKIE/)
  })

  it('双轨 SSE：/api/v1/events/stream 支持 Last-Event-ID 游标续传，/api/v1/logs/stream 支持分段偏移与终态关闭', async () => {
    const rawDir = mkdtempSync(join(tmpdir(), 'keel-console-rawlog-'))
    try {
      const rawLogStore = createRawLogStore({ rootDir: rawDir, maxSegmentBytes: 64 })
      rawLogStore.append(
        'run-e1',
        'stdout',
        'header postgresql://user:topsecret@db.internal:5432/keel\n你好🚀\n',
      )
      rawLogStore.seal('run-e1')

      const t1 = '2026-12-08T10:00:00.000Z'
      const t2 = '2026-12-08T10:00:01.000Z'
      const mockEvents = [
        {
          seq: 10,
          task_id: TASK_ID,
          type: 'ManagedTicketStageStarted',
          payload: {},
          occurred_at: t1,
        },
        {
          seq: 11,
          task_id: TASK_ID,
          type: 'ManagedTicketStageCompleted',
          payload: {},
          occurred_at: t2,
        },
      ]

      await withServer(
        {
          query: async (sql: string) => {
            if (sql.includes('FROM public.managed_ticket_event')) return mockEvents
            return []
          },
          rawLogStore,
        },
        async (_base, api) => {
          // 传入 Last-Event-ID 跳过 seq 10，仅补发 seq 11
          const cursorId = `${Date.parse(t1)}:10`
          const sseRes = await api(`/api/v1/events/stream?once=1&task_id=${TASK_ID}`, {
            headers: { 'last-event-id': cursorId },
          })
          expect(sseRes.status).toBe(200)
          expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
          const sseBody = await sseRes.text()
          expect(sseBody).toContain('event: snapshot')
          expect(sseBody).toContain('event: ticket_event')
          expect(sseBody).not.toContain(`"seq":10`)
          expect(sseBody).toContain(`"seq":11`)

          // JSON 方式按分段+偏移续读原始日志，脱敏并看到 EOF+closed
          let seg = 0
          let off = 0
          let collectedText = ''
          let sawClosed = false
          for (let guard = 0; guard < 10; guard += 1) {
            const logJson = await api(
              `/api/v1/logs/stream?run_id=run-e1&stream=stdout&segment=${seg}&offset=${off}`,
            )
            expect(logJson.status).toBe(200)
            const parsedLog = (await logJson.json()) as {
              ok: boolean
              text: string
              closed: boolean
              eof: boolean
              next_segment?: number
              next_offset: number
            }
            expect(parsedLog.ok).toBe(true)
            collectedText += parsedLog.text
            if (parsedLog.eof) {
              sawClosed = parsedLog.closed
              break
            }
            seg = parsedLog.next_segment ?? seg
            off = parsedLog.next_segment !== undefined ? 0 : parsedLog.next_offset
          }
          expect(sawClosed).toBe(true)
          expect(collectedText).toContain('你好🚀')
          expect(collectedText).not.toContain('topsecret')

          // SSE 方式读取原始日志可收到 log 与 close 事件
          const logSse = await api(
            '/api/v1/logs/stream?run_id=run-e1&stream=stdout&format=sse&once=1',
          )
          expect(logSse.status).toBe(200)
          const logSseText = await logSse.text()
          expect(logSseText).toContain('event: log')
          expect(logSseText).toContain('event: close')
        },
      )
    } finally {
      rmSync(rawDir, { recursive: true, force: true })
    }
  })
})
