/**
 * #592：SQLite 执行生产选窗与延后语句；结算、远端与其余事实是合成输入。
 * 基线 #597 的旧窗 A/B 和真实 PG/Git 证据保留在历史；这里验实际调度，不手调选窗。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { PoolClient } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import type { PullRequestGateway, PullRequestInput } from '../contracts/git-provider.js'
import {
  type ManagedActionGatewayDeps,
  reconcileUncertainActions,
} from '../control/managed/action-gateway.js'
import * as store from '../control/managed/action-store.js'
import * as adaptive from '../control/managed/adaptive-rescue-store.js'
import * as scanner from '../control/managed/supervisor-scanner.js'
import * as systemic from '../control/managed/systemic-healing-store.js'
import { tickTianwenSupervisor } from '../control/managed/tianwen-supervisor.js'
import * as db from '../fact/db.js'
import * as gitProof from '../fact/git-merge-proof.js'
import { GitHubProvider } from '../fact/github-provider.js'

afterEach(() => vi.restoreAllMocks())

const INITIAL = '2026-12-15T00:00:00.000Z'
const LATER_ARRIVAL = '2026-12-15T00:01:00.000Z'
const FIRST = '2026-12-15T00:02:00.000Z'
const BEFORE_DUE = '2026-12-15T00:02:59.999Z'
const DUE = '2026-12-15T00:03:00.000Z'
const NEXT = '2026-12-15T00:03:00.001Z'
const COLD = 'synthetic unreadable observation'

function windowFixture(
  unreadable: number,
  readCold?: NonNullable<PullRequestGateway['findExistingPullRequest']>,
  readHealthy?: NonNullable<PullRequestGateway['findExistingPullRequest']>,
) {
  const sql = new DatabaseSync(':memory:')
  const forbidden = async (): Promise<never> => {
    throw new Error('隔离选窗只读远端事实，不允许远端写入或重推')
  }
  sql.exec(`CREATE TABLE managed_action_outbox (
    id TEXT PRIMARY KEY, action_intent_id TEXT NOT NULL, status TEXT NOT NULL,
    updated_at TEXT, created_at TEXT, next_attempt_at TEXT,
    fence INTEGER NOT NULL, attempts INTEGER NOT NULL, permit_id TEXT, last_error TEXT, result TEXT
  )`)
  const put = sql.prepare(`INSERT INTO managed_action_outbox VALUES
    (?,?,'UNCERTAIN',?,?,NULL,3,1,?,?,NULL)`)
  for (let n = 1; n <= unreadable + 1; n++) {
    const id = String(n).padStart(2, '0')
    const time = n > unreadable ? LATER_ARRIVAL : INITIAL
    put.run(id, id, time, time, `permit-${id}`, 'original error')
  }
  const client = {
    async query(query: string, params: SQLInputValue[]) {
      const named = Object.fromEntries(params.map((v, index) => [String(index + 1), v]))
      if (query.includes('SELECT o.id FROM managed_action_outbox o')) {
        const id = String(params[0]).replace(/^task-/, '')
        expect(query).toMatch(/WHERE i.task_id=\$1 AND o.status='UNCERTAIN'/)
        return {
          rows: sql
            .prepare("SELECT id FROM managed_action_outbox WHERE id=? AND status='UNCERTAIN'")
            .all(id),
        }
      }
      if (
        query.includes('UPDATE managed_action_outbox') &&
        query.includes('SET result=COALESCE(result')
      ) {
        const outboxId = params[1] ?? null
        const intentId = params[2] ?? null
        const attempts = params[3] ?? null
        const fence = params[4] ?? null
        const existing = sql
          .prepare(
            "SELECT * FROM managed_action_outbox WHERE id=? AND status='UNCERTAIN' AND action_intent_id=? AND attempts=? AND fence=?",
          )
          .get(outboxId, intentId, attempts, fence) as Record<string, SQLInputValue> | undefined
        if (!existing || (existing.permit_id ?? null) !== (params[5] ?? null)) {
          return { rows: [] }
        }
        const existingResult =
          typeof existing.result === 'string'
            ? (JSON.parse(existing.result) as Record<string, unknown>)
            : null
        const expectedResult =
          typeof params[6] === 'string' ? (JSON.parse(params[6]) as Record<string, unknown>) : null
        if (JSON.stringify(existingResult) !== JSON.stringify(expectedResult)) {
          return { rows: [] }
        }
        const merged = {
          ...(existingResult ?? {}),
          ...(JSON.parse(String(params[0])) as Record<string, unknown>),
        }
        sql
          .prepare('UPDATE managed_action_outbox SET result=? WHERE id=?')
          .run(JSON.stringify(merged), outboxId)
        return { rows: [{ ...existing, result: merged }] }
      }
      if (query.includes('FROM managed_action_outbox')) {
        expect(params.at(-1)).toBe(20)
        const rows = sql.prepare(query).all(named) as Record<string, unknown>[]
        return {
          rows: rows.map((row) =>
            typeof row.result === 'string'
              ? { ...row, result: JSON.parse(row.result) as unknown }
              : row,
          ),
        }
      }
      if (query.includes('UPDATE managed_action_outbox SET next_attempt_at')) {
        return { rowCount: sql.prepare(query).run(named).changes }
      }
      const id = String(params[0])
      if (query.includes('FROM managed_action_intent')) {
        const repo = Number(params[0]) > unreadable ? 'healthy' : 'unreadable'
        return {
          rows: [
            {
              body: {
                id,
                task_id: `task-${id}`,
                action: 'push_and_pr',
                repo_id: repo,
                remote_url: `file:///fixture/${repo}`,
                head_branch: `ai/${id}`,
                base_branch: 'main',
                head_sha: 'e'.repeat(40),
                pr_title: 'synthetic',
                pr_body: '',
              },
            },
          ],
        }
      }
      if (query.includes('FROM managed_ticket_task')) return { rows: [{ id }] }
      if (query.includes('FROM repo WHERE')) return { rows: [] }
      throw new Error(`隔离选窗收到未知 SQL：${query}`)
    },
  } as unknown as PoolClient
  vi.spyOn(db, 'asRole').mockImplementation(async (role, run) => {
    expect(role).toBe('keel_control')
    return run(client)
  })
  const settled = vi
    .spyOn(store, 'markReconciledSuccess')
    .mockImplementation(async ({ outbox }) => {
      sql.prepare("UPDATE managed_action_outbox SET status='SUCCEEDED' WHERE id=?").run(outbox.id)
      return ok({ ...outbox, status: 'SUCCEEDED' })
    })
  function actionDeps(now: string, read: string[] = []): ManagedActionGatewayDeps {
    return {
      now: () => now,
      push: { push: forbidden, inspect: forbidden },
      pullRequests: {
        createPullRequest: forbidden,
        async findExistingPullRequest(input: PullRequestInput) {
          read.push(input.headBranch)
          if (input.repoId === 'healthy')
            return readHealthy === undefined
              ? ok({ created: false, number: 21, url: 'file:///fixture/healthy/21' })
              : readHealthy(input)
          return readCold === undefined
            ? err(makeError('HARNESS_UNAVAILABLE', COLD))
            : readCold(input)
        },
      },
    }
  }
  return {
    sql,
    settled,
    actionDeps,
    async tick(now: string, stopAfter = Number.POSITIVE_INFINITY) {
      const read: string[] = []
      const result = await reconcileUncertainActions(
        actionDeps(now, read),
        () => read.length >= stopAfter,
      )
      if (!result.ok) throw new Error(result.error.detail)
      expect(read.length).toBeLessThanOrEqual(20)
      return { read, results: result.value }
    },
  }
}

it('19+1 同轮观测，健康仓只结算一次，到期前不重复询问故障仓', async () => {
  const f = windowFixture(19)
  try {
    expect((await f.tick(FIRST)).read).toHaveLength(20)
    expect(f.settled).toHaveBeenCalledOnce()
    expect((await f.tick(BEFORE_DUE)).read).toEqual([])
  } finally {
    f.sql.close()
  }
})

it('20+1 默认预算不变，跨两轮有界处理健康仓，原始未知与未观测动作均保留', async () => {
  const f = windowFixture(20)
  try {
    const first = await f.tick(FIRST)
    expect(first.read).toHaveLength(20)
    expect(f.settled).not.toHaveBeenCalled()
    expect(
      f.sql
        .prepare(
          "SELECT count(*) AS n FROM managed_action_outbox WHERE status='UNCERTAIN' AND next_attempt_at=? AND updated_at=? AND last_error='original error' AND attempts=1 AND fence=3",
        )
        .get(DUE, INITIAL),
    ).toMatchObject({ n: 20 })
    const second = await f.tick(DUE)
    expect(second.read).toHaveLength(20)
    expect(second.results[0]).toMatchObject({ outboxId: '21', status: 'SUCCEEDED' })
    const third = await f.tick(NEXT)
    expect(third.read).toHaveLength(1)
    expect(second.read).not.toContain(third.read[0])
    expect(f.settled).toHaveBeenCalledOnce()
    expect(
      f.sql
        .prepare("SELECT count(*) AS n FROM managed_action_outbox WHERE status='UNCERTAIN'")
        .get(),
    ).toMatchObject({ n: 20 })
  } finally {
    f.sql.close()
  }
})

it('中断时只移动实际看过的动作；未读项和健康仓继续就绪', async () => {
  const f = windowFixture(20)
  try {
    expect((await f.tick(FIRST, 3)).read).toHaveLength(3)
    const continuation = await f.tick(BEFORE_DUE)
    expect(continuation.read).toHaveLength(18)
    expect(continuation.results.at(-1)).toMatchObject({ outboxId: '21', status: 'SUCCEEDED' })
    expect(f.settled).toHaveBeenCalledOnce()
  } finally {
    f.sql.close()
  }
})

it('429 的结构化 Retry-After 计入当前观察下次到期，不阻塞健康仓或改变历史结果', async () => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(FIRST))
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toMatch(
      /^https:\/\/uncertain-fixture\.invalid\/repos\/test-fixture\/cold\/pulls\?/,
    )
    expect(init?.method).toBe('GET')
    return new Response('{}', { status: 429, headers: { 'Retry-After': '180' } })
  })
  const provider = new GitHubProvider({
    token: 'synthetic-not-an-api-key',
    apiRoot: 'https://uncertain-fixture.invalid',
    fetchFn: transport,
  })
  const f = windowFixture(1, (input) =>
    provider.findExistingPullRequest({
      ...input,
      remoteUrl: 'https://github.com/test-fixture/cold.git',
    }),
  )
  try {
    const awaited = '2026-12-15T00:05:00.000Z'
    const observed = await f.tick(FIRST)
    expect(observed.results.map(({ status }) => status)).toEqual(['UNCERTAIN', 'SUCCEEDED'])
    expect(f.settled).toHaveBeenCalledOnce()
    expect(
      f.sql
        .prepare(
          'SELECT status,next_attempt_at,attempts,fence,last_error FROM managed_action_outbox WHERE id=?',
        )
        .get('01'),
    ).toMatchObject({
      status: 'UNCERTAIN',
      next_attempt_at: awaited,
      attempts: 1,
      fence: 3,
      last_error: 'original error',
    })
    expect((await f.tick(DUE)).read).toEqual([])
    expect(transport).toHaveBeenCalledOnce()
    time.mockReturnValue(Date.parse(awaited))
    expect((await f.tick(awaited)).read).toEqual(['ai/01'])
    expect(transport).toHaveBeenCalledTimes(2)
    expect(f.settled).toHaveBeenCalledOnce()
  } finally {
    f.sql.close()
  }
})

it.each([Number.MAX_SAFE_INTEGER, Number.NaN, Date.parse(FIRST)])(
  '无效或过期 Retry-After %s 不破坏正常到期，不把未知当成功',
  async (notBeforeMs) => {
    const f = windowFixture(1, async () =>
      err({
        ...makeError('HARNESS_UNAVAILABLE', COLD),
        rateLimit: { provider: 'github', status: 429, notBeforeMs, basis: 'retry_after' },
      }),
    )
    try {
      expect((await f.tick(FIRST)).results[0]?.status).toBe('UNCERTAIN')
      expect(
        f.sql.prepare('SELECT next_attempt_at FROM managed_action_outbox WHERE id=?').get('01'),
      ).toMatchObject({ next_attempt_at: DUE })
    } finally {
      f.sql.close()
    }
  },
)

it('20 个同主机及凭据的动作只用一次实际限流读；另一主机在下一窗口仍结算', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(FIRST))
  const requests: string[] = []
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    expect(new URL(String(url)).origin).toBe('https://fake-proxy.invalid')
    expect(init?.method).toBe('GET')
    requests.push(path)
    if (path === '/repos/fixture/cold/pulls') {
      return new Response('{}', { status: 429, headers: { 'Retry-After': '180' } })
    }
    expect(path).toBe('/repos/fixture/healthy/pulls')
    return Response.json([
      {
        number: 21,
        state: 'open',
        html_url: 'https://fake-proxy.invalid/pull/21',
        head: { ref: 'ai/21', sha: 'e'.repeat(40), repo: { full_name: 'fixture/healthy' } },
        base: { ref: 'main' },
      },
    ])
  })
  // 同一个 adapter、同一个假凭据、相同测试代理 origin；请求仍按仓库主机分开。
  const provider = new GitHubProvider({
    token: 'synthetic-same-fixture',
    apiRoot: 'https://fake-proxy.invalid',
    fetchFn: transport,
  })
  const f = windowFixture(
    20,
    (input) =>
      provider.findExistingPullRequest({
        ...input,
        remoteUrl: 'https://github.cold.invalid/fixture/cold.git',
      }),
    (input) =>
      provider.findExistingPullRequest({
        ...input,
        remoteUrl: 'https://github.healthy.invalid/fixture/healthy.git',
      }),
  )
  try {
    const first = await f.tick(FIRST)
    expect(first.results).toHaveLength(20)
    expect(first.results.every(({ status }) => status === 'UNCERTAIN')).toBe(true)
    expect(requests).toEqual(['/repos/fixture/cold/pulls'])
    expect(
      f.sql
        .prepare(
          "SELECT count(*) AS n FROM managed_action_outbox WHERE status='UNCERTAIN' AND next_attempt_at=?",
        )
        .get('2026-12-15T00:05:00.000Z'),
    ).toMatchObject({ n: 20 })
    const second = await f.tick(DUE)
    expect(second.results).toMatchObject([{ outboxId: '21', status: 'SUCCEEDED' }])
    expect(requests).toEqual(['/repos/fixture/cold/pulls', '/repos/fixture/healthy/pulls'])
    expect(f.settled).toHaveBeenCalledOnce()
  } finally {
    f.sql.close()
  }
})

it('同一主机轮换凭据不会继承旧对账限制，普通状态读取也不进入回查限流域', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(FIRST))
  const p1 = 'fixture-credential-first'
  const p2 = 'fixture-credential-second'
  let credential = p1
  const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new URL(String(url)).origin).toBe('https://fixture-budget.invalid')
    expect(init?.method).toBe('GET')
    const auth = new Headers(init?.headers).get('Authorization')
    if (new URL(String(url)).pathname.endsWith('/pulls/31')) {
      return Response.json({ number: 31, state: 'open', merged: false })
    }
    if (auth === `Bearer ${p1}`)
      return new Response('{}', { status: 429, headers: { 'Retry-After': '180' } })
    expect(auth === `Bearer ${p2}`).toBe(true)
    return Response.json([])
  })
  const provider = new GitHubProvider({
    apiRoot: 'https://fixture-budget.invalid',
    tokenResolver: async () => credential,
    fetchFn: request,
  })
  const base = { repoId: 'same', remoteUrl: 'https://github.same.invalid/org/repo.git' }
  const find = () =>
    provider.findExistingPullRequest({
      ...base,
      headBranch: 'ai/synthetic',
      baseBranch: 'main',
      expectedHeadSha: 'e'.repeat(40),
      title: '',
      body: '',
    })
  const limit = await find()
  expect(limit).toMatchObject({ ok: false, error: { rateLimit: { status: 429 } } })
  expect(
    await provider.getPullRequest({
      ...base,
      number: 31,
      reconciliationObservation: true,
    }),
  ).toMatchObject({ ok: false, error: { rateLimit: { status: 429 } } })
  expect(request).toHaveBeenCalledOnce()
  expect(await provider.getPullRequest({ ...base, number: 31 })).toMatchObject({
    ok: true,
    value: { number: 31 },
  })
  expect(request).toHaveBeenCalledTimes(2)
  credential = p2
  expect(await provider.refreshHostCredential('github.same.invalid')).toBe(true)
  expect(await find()).toEqual(ok(null))
  expect(request).toHaveBeenCalledTimes(3)
  credential = p1
  expect(await provider.refreshHostCredential('github.same.invalid')).toBe(true)
  expect(await find()).toMatchObject({ ok: false, error: { rateLimit: { status: 429 } } })
  expect(request).toHaveBeenCalledTimes(3)
})

it('选中回查不能冒用其他任务成功回执，未到期时不进模型；到期只报告自己的观察', async () => {
  const f = windowFixture(20)
  vi.spyOn(systemic, 'reconcileSystemicIncidents').mockResolvedValue(null)
  vi.spyOn(adaptive, 'reconcileReplanAndAdaptiveWaits').mockResolvedValue(null)
  vi.spyOn(adaptive, 'reconcileProactiveHotspotCoordination').mockResolvedValue(null)
  vi.spyOn(gitProof, 'probeGitMergeProofCapability').mockResolvedValue({
    ready: false,
    gitBin: 'synthetic',
    resolvedPath: null,
    versionText: null,
    version: null,
    mergeTreeWriteTreeSupported: false,
    isolatedOrtSupported: false,
    preferredMethod: null,
    minimumRequiredVersion: 'synthetic',
    fingerprint: 'fixture-identity',
    probedAt: FIRST,
    detail: '受控选窗不运行 Git 能力探测',
  })
  const scanStats: scanner.SupervisorScanStats = {
    pageSize: 20,
    scannedRows: 1,
    eligibleCandidates: 1,
    wrappedAround: false,
    nextCursor: null,
  }
  const candidate = {
    task: {
      id: 'task-01',
      status: 'PAUSED',
      repo_id: 'unreadable',
      handoff: {},
      last_error: 'original error',
      current_stage: 'land',
      anomaly_bucket: 'uncertain_action',
      has_expired_executing_outbox: false,
    },
    assessment: null,
    anomaly: 'uncertain_action',
  } as scanner.SelectedAnomalyCandidate
  vi.spyOn(scanner, 'selectAnomalyCandidates').mockResolvedValue({
    candidates: [candidate],
    scanStats,
  })
  const decide = vi.fn(async (): Promise<never> => {
    throw new Error('未到期的 UNCERTAIN 对账不应触发模型')
  })
  try {
    expect((await f.tick(FIRST)).read).toHaveLength(20)
    expect(f.settled).not.toHaveBeenCalled()
    const waiting = await tickTianwenSupervisor(
      {
        now: () => BEFORE_DUE,
        actionDeps: f.actionDeps(BEFORE_DUE),
        runtimeVersion: 'synthetic',
        decide,
      },
      { taskId: 'task-01' },
    )
    expect(waiting).toEqual(ok(null))
    expect(f.settled).toHaveBeenCalledOnce()
    expect(f.settled.mock.calls[0]?.[0].outbox.id).toBe('21')
    expect(decide).not.toHaveBeenCalled()
    expect(
      f.sql.prepare("SELECT status,next_attempt_at FROM managed_action_outbox WHERE id='01'").get(),
    ).toMatchObject({ status: 'UNCERTAIN', next_attempt_at: DUE })
    const exact = await tickTianwenSupervisor(
      {
        now: () => DUE,
        actionDeps: f.actionDeps(DUE),
        runtimeVersion: 'synthetic',
        decide,
      },
      { taskId: 'task-01' },
    )
    expect(exact).toMatchObject({
      ok: true,
      value: {
        taskId: 'task-01',
        action: 'reconcile_uncertain:UNCERTAIN',
        status: 'UNCERTAIN',
        detail: '已回查外部动作 01，结果：UNCERTAIN',
      },
    })
    expect(decide).not.toHaveBeenCalled()
  } finally {
    f.sql.close()
  }
})

it('同主机同凭据的普通 403 不向另一个仓传播冷却', async () => {
  const requests = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new URL(String(url)).origin).toBe('https://fixture-permission.invalid')
    expect(init?.method).toBe('GET')
    return String(url).includes('/denied/pulls?')
      ? new Response('{}', { status: 403 })
      : Response.json([])
  })
  const provider = new GitHubProvider({
    apiRoot: 'https://fixture-permission.invalid',
    token: 'synthetic-permission-fixture',
    fetchFn: requests,
  })
  const input = {
    repoId: 'repo',
    baseBranch: 'main',
    headBranch: 'ai/synthetic',
    expectedHeadSha: 'e'.repeat(40),
    title: '',
    body: '',
  }
  const denied = await provider.findExistingPullRequest({
    ...input,
    remoteUrl: 'https://github.same.invalid/org/denied.git',
  })
  expect(denied).toMatchObject({ ok: false, error: { kind: 'AUTH_FAILED' } })
  if (!denied.ok) expect(denied.error.rateLimit).toBeUndefined()
  expect(
    await provider.findExistingPullRequest({
      ...input,
      remoteUrl: 'https://github.same.invalid/org/healthy.git',
    }),
  ).toEqual(ok(null))
  expect(requests).toHaveBeenCalledTimes(2)
})
