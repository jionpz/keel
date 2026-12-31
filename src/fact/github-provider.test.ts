import { listenTestServer } from '../test-support/http-server.js'
/**
 * GitHubProvider 单测 —— stub HTTP server 模拟 GitHub API。
 *
 * 不打真实 api.github.com:单测必须确定、离线、快。
 * 真实路径由 test:acceptance 在提供远程仓库与凭据后验证(诚实边界,见实现文件头)。
 *
 * 覆盖 design.md §6 的单元层:
 *   - PR 幂等(先查后建 / 复用已有)
 *   - 非 ai/* 分支拒绝
 *   - 错误映射 401/403/404/429/5xx
 *   - CI 四态归并、无人上报静默期与硬超时
 */

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ok } from '../contracts/errors.js'
import type { PullRequestInput } from '../contracts/git-provider.js'
import {
  apiRootForHost,
  GitHubProvider,
  issueUrlFor,
  ownerRepo,
  parseIssueUrl,
} from './github-provider.js'
import { isGitHubHost, parseRemoteUrl } from './github-remote.js'
import { inspectPullRequest } from './inspect-pull-request.js'

let server: Server
let baseUrl: string
let http: Awaited<ReturnType<typeof listenTestServer>>

/** 每个用例自己注册路由;未命中路由返回 500 以暴露测试缺口 */
type Handler = (
  req: { method: string; url: string; headers: IncomingHttpHeaders },
  body: unknown,
) => {
  status: number
  json: unknown
  headers?: Record<string, string>
}

const routes = new Map<string, Handler>()

function routeKey(method: string, urlPrefix: string): string {
  return `${method} ${urlPrefix}`
}

beforeEach(async () => {
  routes.clear()
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body: unknown = raw === '' ? undefined : JSON.parse(raw)
      const handler =
        [...routes.entries()].find(([key]) => {
          const [method, prefix] = key.split(' ', 2)
          return req.method === method && (req.url ?? '').startsWith(prefix ?? '\u0000')
        })?.[1] ?? null
      const out = handler?.(
        {
          method: req.method ?? 'GET',
          url: req.url ?? '',
          headers: req.headers,
        },
        body,
      ) ?? {
        status: 500,
        json: { message: `no route for ${req.method} ${req.url}` },
      }
      res.writeHead(out.status, { 'Content-Type': 'application/json', ...out.headers })
      res.end(JSON.stringify(out.json))
    })
  })
  http = await listenTestServer(server)
  baseUrl = http.baseUrl
})

afterEach(async () => {
  await http?.close()
})

const REMOTE = 'https://github.com/acme/widget.git'
const CI_SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const CI_INPUT = { repoId: 'r1', remoteUrl: REMOTE, headSha: CI_SHA }
const CI_PR_PATH = '/repos/acme/widget/pulls/7'
const CHECKS_PATH = `/repos/acme/widget/commits/${CI_SHA}/check-runs?filter=all`
const STATUS_PATH = `/repos/acme/widget/commits/${CI_SHA}/status?`
const ACTIONS_PATH = '/repos/acme/widget/actions/runs'
const ACTIONS_LIST_PATH = `${ACTIONS_PATH}?head_sha=${CI_SHA}`
const ACTIONS_JOBS_PATH = `${ACTIONS_PATH}/42/jobs?filter=latest`
const ACTIONS_RUN_PATH = `${ACTIONS_PATH}/42`

function pullRequest(sha = CI_SHA) {
  return {
    number: 7,
    html_url: 'https://github.com/acme/widget/pull/7',
    state: 'open',
    merged: false,
    head: { ref: 'ai/task-7', sha },
    base: { ref: 'main' },
  }
}

function checkRun(id: number, name: string, conclusion: string | null) {
  return {
    id,
    name,
    head_sha: CI_SHA,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
  }
}

function checkRuns(checks: readonly unknown[] = []) {
  return { total_count: checks.length, check_runs: checks }
}

function combinedStatus(statuses: readonly unknown[] = [], sha = CI_SHA) {
  return { sha, total_count: statuses.length, statuses }
}

function ciRoutes({
  checks = [],
  statuses = [],
}: {
  checks?: readonly unknown[]
  statuses?: readonly unknown[]
} = {}): void {
  routes.set(routeKey('GET', CHECKS_PATH), () => ({ status: 200, json: checkRuns(checks) }))
  routes.set(routeKey('GET', STATUS_PATH), () => ({ status: 200, json: combinedStatus(statuses) }))
  routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
    status: 200,
    json: { total_count: 0, workflow_runs: [] },
  }))
}

function actionsCheck(id: number, conclusion: string | null) {
  return {
    ...checkRun(id, 'verify', conclusion),
    app: { id: 1, slug: 'github-actions' },
    check_suite: { id: 11 },
  }
}

function actionsRun(attempt: number, conclusion: string | null) {
  return {
    id: 42,
    head_sha: CI_SHA,
    check_suite_id: 11,
    run_attempt: attempt,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    event: 'pull_request',
    pull_requests: [{ number: 7, head: { sha: CI_SHA } }],
  }
}

function actionsJob(check: ReturnType<typeof actionsCheck>, attempt: number) {
  return {
    check_run_url: `https://api.github.com/repos/acme/widget/check-runs/${check.id}`,
    head_sha: check.head_sha,
    run_id: 42,
    run_attempt: attempt,
    name: check.name,
    status: check.status,
    conclusion: check.conclusion,
  }
}

describe('observeCi / rerunFailedCi', () => {
  it('读取准确 SHA 的失败步骤，且仅对仍失败的首轮 Actions 请求重跑', async () => {
    const input = { ...CI_INPUT, prNumber: 7 }
    const firstCheck = actionsCheck(100, 'failure')
    let runAttempt = 1
    let prHead = CI_SHA
    let conclusion: string | null = 'failure'
    let posts = 0
    const workflow = () => actionsRun(runAttempt, conclusion)
    const currentCheck = () => actionsCheck(99 + runAttempt, conclusion)
    ciRoutes()
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 200,
      json: checkRuns(runAttempt === 1 ? [currentCheck()] : [currentCheck(), firstCheck]),
    }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: {
        total_count: 2,
        workflow_runs: [
          { ...workflow(), id: 41, check_suite_id: 10, event: 'push', pull_requests: [] },
          workflow(),
        ],
      },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(currentCheck(), runAttempt)] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_RUN_PATH}/attempts/1/jobs?`), () => ({
      status: 200,
      json: {
        total_count: 1,
        jobs: [
          {
            name: 'verify',
            conclusion: 'failure',
            steps: [
              { name: 'setup', conclusion: 'success' },
              { name: 'Vitest test-token', conclusion: 'failure' },
            ],
          },
        ],
      },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({ status: 200, json: workflow() }))
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: pullRequest(prHead),
    }))
    routes.set(routeKey('POST', `${ACTIONS_RUN_PATH}/rerun-failed-jobs`), () => {
      posts++
      return { status: 201, json: {} }
    })
    const gh = provider()
    expect(await gh.observeCi(input)).toMatchObject({
      ok: true,
      value: {
        state: 'failed',
        rerun: { runId: 42, attempt: 1 },
        evidence: { jobs: [{ name: 'verify', failedSteps: ['Vitest ***'] }] },
      },
    })
    expect(await gh.rerunFailedCi(input, { runId: 42, attempt: 1 })).toEqual({
      ok: true,
      value: true,
    })
    runAttempt = 2
    conclusion = null
    expect(await gh.observeCi(input)).toEqual({ ok: true, value: { state: 'pending' } })
    expect(await gh.rerunFailedCi(input, { runId: 42, attempt: 1 })).toMatchObject({
      ok: false,
      error: { kind: 'STALE_EVIDENCE' },
    })
    conclusion = 'success'
    expect(await gh.observeCi(input)).toEqual({ ok: true, value: { state: 'passed' } })
    expect(
      await gh.observeRequiredChecks({
        ...input,
        expectedHeadSha: CI_SHA,
        requiredChecks: ['verify'],
        observedAt: '2026-11-11T00:00:00.000Z',
      }),
    ).toMatchObject({
      ok: true,
      value: {
        headSha: CI_SHA,
        checks: [{ name: 'verify', source: 'check_run', conclusion: 'success', externalId: '101' }],
      },
    })
    runAttempt = 1
    conclusion = 'failure'
    prHead = OTHER_SHA
    expect(await gh.rerunFailedCi(input, { runId: 42, attempt: 1 })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(posts).toBe(1)
  })

  it.each([
    { scenario: 'check-runs 仍返回首轮失败', jobsCheck: actionsCheck(101, 'success'), attempt: 2 },
    {
      scenario: 'Checks 和 Jobs 同时返回首轮失败',
      jobsCheck: actionsCheck(100, 'failure'),
      attempt: 2,
    },
    { scenario: '工作流在复查前进入新轮次', jobsCheck: actionsCheck(100, 'failure'), attempt: 1 },
  ])('$scenario 时返回 CONFLICT', async ({ jobsCheck, attempt }) => {
    ciRoutes({ checks: [actionsCheck(100, 'failure')] })
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [actionsRun(attempt, jobsCheck.conclusion)] },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(jobsCheck, 1)] },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({
      status: 200,
      json: actionsRun(2, jobsCheck.conclusion),
    }))
    expect(await provider().observeCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it.each([null, 'success'] as const)(
    '绑定 PR 的 workflow 未发布 checks（%s）时拒绝同 SHA 的 push 绿灯',
    async (conclusion) => {
      const pushCheck = { ...actionsCheck(101, 'success'), check_suite: { id: 10 } }
      ciRoutes({ checks: [pushCheck] })
      routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest() }))
      routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
        status: 200,
        json: {
          total_count: 2,
          workflow_runs: [
            {
              ...actionsRun(1, 'success'),
              id: 41,
              check_suite_id: 10,
              event: 'push',
              pull_requests: [],
            },
            actionsRun(1, conclusion),
          ],
        },
      }))
      const bound = { ...CI_INPUT, prNumber: 7 }
      const gh = provider()
      expect(await gh.observeCi(bound)).toEqual({
        ok: true,
        value: { state: 'pending' },
      })
      expect(
        await gh.observeRequiredChecks({
          ...bound,
          expectedHeadSha: CI_SHA,
          requiredChecks: ['verify'],
          observedAt: '2026-11-11T00:00:00.000Z',
        }),
      ).toMatchObject({ ok: true, value: { checks: [] } })
    },
  )

  it('PR 工作流缺少关联信息时拒绝其检查', async () => {
    ciRoutes({ checks: [actionsCheck(100, 'success')] })
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest() }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: {
        total_count: 1,
        workflow_runs: [{ ...actionsRun(1, 'success'), pull_requests: [] }],
      },
    }))
    expect(await provider().observeCi({ ...CI_INPUT, prNumber: 7 })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('同 SHA 的另一个 PR 的同名检查不覆盖目标 PR', async () => {
    const check = actionsCheck(100, 'success')
    const target = actionsRun(1, 'success')
    ciRoutes({
      checks: [check, { ...actionsCheck(101, 'failure'), check_suite: { id: 10 } }],
    })
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest() }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: {
        total_count: 2,
        workflow_runs: [
          {
            ...target,
            id: 41,
            check_suite_id: 10,
            pull_requests: [{ number: 8, head: { sha: CI_SHA } }],
          },
          target,
        ],
      },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(check, 1)] },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({ status: 200, json: target }))
    expect(await provider().observeCi({ ...CI_INPUT, prNumber: 7 })).toEqual({
      ok: true,
      value: { state: 'passed' },
    })
  })

  it.each([1000, 1001])('按声明总数区分完整第十页与截断（%i）', async (total) => {
    ciRoutes()
    routes.set(routeKey('GET', CHECKS_PATH), ({ url }) => {
      const page = Number(new URL(url, 'https://fixture.test').searchParams.get('page'))
      const start = (page - 1) * 100
      return {
        status: 200,
        json: {
          total_count: total,
          check_runs: Array.from({ length: 100 }, (_, offset) => {
            const id = start + offset + 1
            return checkRun(id, `check-${id}`, 'success')
          }),
        },
      }
    })
    expect(await provider().observeCi(CI_INPUT)).toMatchObject(
      total === 1000
        ? { ok: true, value: { state: 'passed' } }
        : { ok: false, error: { kind: 'CONFLICT' } },
    )
  })
})

function provider(opts: ConstructorParameters<typeof GitHubProvider>[0] = {}): GitHubProvider {
  return new GitHubProvider({
    apiRoot: baseUrl,
    fetchFn: (input, init) => http.fetch(input, init),
    token: 'test-token',
    ...opts,
  })
}

describe('IssueGateway', () => {
  it('PR 的 merged 字段缺失时拒绝推断为未合并关闭', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/7'), () => ({
      status: 200,
      json: { number: 7, state: 'closed' },
    }))
    const result = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.kind).toBe('PROTOCOL_ERROR')
  })
  it('响应体读取超时与非 JSON 均降级为 Result，不向上抛异常或泄露错误内容', async () => {
    const response = new Response('not-json', { status: 200 })
    const read = vi.spyOn(response, 'text').mockRejectedValueOnce(new Error('secret-query'))
    const api = provider({ fetchFn: async () => response })
    const timeout = await api.issueActor(REMOTE)
    expect(timeout.ok).toBe(false)
    if (!timeout.ok) {
      expect(timeout.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(timeout.error.detail).not.toContain('secret-query')
    }
    read.mockRestore()
    const invalid = await api.issueActor(REMOTE)
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.kind).toBe('PROTOCOL_ERROR')
  })
  it('GHES 评论读取、创建与关闭共用 host/token 请求路径', async () => {
    const comment = {
      id: 12,
      body: '请补充预期',
      created_at: '2026-11-12T10:00:00Z',
      user: { login: 'keel-bot' },
    }
    routes.set(routeKey('GET', '/user'), () => ({ status: 200, json: { login: 'keel-bot' } }))
    routes.set(routeKey('GET', '/repos/acme/widget/issues/7/comments'), (request) => {
      expect(request.url).toContain('since=2026-11-12')
      expect(request.headers.authorization).toBe('Bearer test-token')
      return { status: 200, json: [comment] }
    })
    routes.set(routeKey('POST', '/repos/acme/widget/issues/7/comments'), (_request, body) => {
      expect(body).toEqual({ body: '请补充预期' })
      return { status: 201, json: comment }
    })
    routes.set(routeKey('PATCH', '/repos/acme/widget/issues/7'), (_request, body) => {
      expect(body).toEqual({ state: 'closed', state_reason: 'not_planned' })
      return { status: 200, json: {} }
    })
    const github = provider()
    const remote = 'https://github.example.com/acme/widget.git'
    expect(await github.issueActor(remote)).toEqual({ ok: true, value: 'keel-bot' })
    expect(await github.listIssueComments(remote, 7, '2026-11-12T10:00:00Z')).toMatchObject({
      ok: true,
      value: { truncated: false, comments: [{ id: 12, author: 'keel-bot' }] },
    })
    expect(await github.createIssueComment(remote, 7, '请补充预期')).toMatchObject({
      ok: true,
      value: { id: 12 },
    })
    expect(await github.closeIssue(remote, 7, 'not_planned')).toEqual({
      ok: true,
      value: undefined,
    })
  })

  it.each([true, false])('#593 评论在凭据等待后的实际写出期限（到期=%s）', async (expired) => {
    let monotonic = 10
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonic)
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: 12,
            body: '只问真实待答',
            created_at: '2026-12-04T09:00:00Z',
            user: { login: 'keel-bot' },
          }),
          { status: 201 },
        ),
    )
    const github = new GitHubProvider({
      apiRoot: 'https://example.test',
      fetchFn,
      tokenResolver: async () => {
        await Promise.resolve()
        monotonic = expired ? 20 : 19
        return 'fixture-token'
      },
    })
    try {
      const result = await github.createIssueComment(REMOTE, 7, '只问真实待答', {
        sendBeforeMonotonicMs: 20,
      })
      if (expired) {
        expect(result).toMatchObject({ ok: false, error: { kind: 'STALE_EVIDENCE' } })
        expect(fetchFn).not.toHaveBeenCalled()
      } else {
        expect(result).toMatchObject({ ok: true, value: { id: 12 } })
        expect(fetchFn).toHaveBeenCalledOnce()
        expect(fetchFn).toHaveBeenCalledWith(
          'https://example.test/repos/acme/widget/issues/7/comments',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ body: '只问真实待答' }),
          }),
        )
      }
    } finally {
      clock.mockRestore()
    }
  })

  it('写失败保留 HTTP 错误，形状损坏不冒充成功', async () => {
    routes.set(routeKey('POST', '/repos/acme/widget/issues/7/comments'), () => ({
      status: 503,
      json: {},
    }))
    expect(await provider().createIssueComment(REMOTE, 7, 'body')).toMatchObject({
      ok: false,
      error: { kind: 'HARNESS_UNAVAILABLE' },
    })
    routes.set(routeKey('GET', '/repos/acme/widget/issues/7/comments'), () => ({
      status: 200,
      json: [{ id: 1 }],
    }))
    expect(await provider().listIssueComments(REMOTE, 7)).toMatchObject({
      ok: false,
      error: { kind: 'PROTOCOL_ERROR' },
    })
  })
})

function createFixturePr(input: PullRequestInput, client = provider()) {
  // 此文件强制使用上面的本地模拟 HTTP；只授权本例的固定请求。
  return client.createPullRequest(input, { checkCurrentAuthority: async () => ok(undefined) })
}

describe('createPullRequest 幂等', () => {
  it('无已有 PR → 创建,created=true,payload 只含标题与分支', async () => {
    let createBody: unknown
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({ status: 200, json: [] }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), (_req, body) => {
      createBody = body
      return { status: 201, json: { number: 7, html_url: `${REMOTE}/pull/7` } }
    })

    const r = await createFixturePr({
      repoId: 'r1',
      remoteUrl: REMOTE,
      baseBranch: 'main',
      headBranch: 'ai/task-abc',
      title: 't',
      body: 'b',
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toEqual({ number: 7, url: `${REMOTE}/pull/7`, created: true })
    expect(createBody).toEqual({ title: 't', body: 'b', head: 'ai/task-abc', base: 'main' })
  })

  it('已有 open PR → 复用,不发起创建,created=false', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({
      status: 200,
      json: [{ number: 3, html_url: `${REMOTE}/pull/3` }],
    }))
    const post = vi.fn()
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), () => {
      post()
      return { status: 201, json: {} }
    })

    const r = await createFixturePr({
      repoId: 'r1',
      remoteUrl: REMOTE,
      baseBranch: 'main',
      headBranch: 'ai/task-abc',
      title: 't',
      body: 'b',
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.created).toBe(false)
    expect(r.value.number).toBe(3)
    expect(post).not.toHaveBeenCalled()
  })

  const boundInput = {
    repoId: 'r1',
    remoteUrl: REMOTE,
    baseBranch: 'main',
    headBranch: 'ai/task-abc',
    expectedHeadSha: 'a'.repeat(40),
    title: 'fix: 修正队列',
    body: '重试同一交付',
  }
  const mergedPr = {
    number: 3,
    html_url: 'https://github.com/acme/widget/pull/3',
    state: 'closed',
    merged: true,
    merged_at: '2026-11-01T10:00:00Z',
    merge_commit_sha: 'b'.repeat(40),
    head: {
      ref: boundInput.headBranch,
      sha: boundInput.expectedHeadSha,
      repo: { full_name: 'acme/widget' },
    },
    base: { ref: boundInput.baseBranch },
  }

  it('同一交付已合并时翻页找回原 PR，重试不再创建', async () => {
    routes.set(
      routeKey('GET', `/repos/acme/widget/compare/${mergedPr.merge_commit_sha}...main`),
      () => ({ status: 200, json: { status: 'ahead' } }),
    )
    const pages: string[] = []
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/3'), () => ({
      status: 200,
      json: mergedPr,
    }))
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), (req) => {
      const q = new URL(req.url ?? '', REMOTE).searchParams
      pages.push(q.get('page') ?? '1')
      if (
        q.get('head') !== 'acme:ai/task-abc' ||
        q.get('base') !== 'main' ||
        q.get('state') !== 'all'
      )
        return { status: 200, json: [] }
      if (q.get('page') === '2') return { status: 200, json: [mergedPr] }
      return {
        status: 200,
        json: [{ ...mergedPr, number: 9, state: 'open', merged: false, merged_at: null }],
        headers: { Link: '<next>; rel="next"' },
      }
    })
    const post = vi.fn(() => ({ status: 201, json: { number: 4, html_url: `${REMOTE}/pull/4` } }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), post)
    expect(await createFixturePr(boundInput)).toEqual({
      ok: true,
      value: { number: 3, url: mergedPr.html_url, created: false },
    })
    expect(pages).toEqual(['1', '2'])
    expect(post).not.toHaveBeenCalled()
  })

  it('新提交、其他分支或仓库以及未合并关闭的历史 PR 不阻止新交付', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({
      status: 200,
      json: [
        { ...mergedPr, head: { ...mergedPr.head, sha: 'c'.repeat(40) } },
        { ...mergedPr, base: { ref: 'stable' } },
        { ...mergedPr, head: { ...mergedPr.head, ref: 'ai/other' } },
        { ...mergedPr, head: { ...mergedPr.head, repo: { full_name: 'acme/other' } } },
        { ...mergedPr, merged: false, merged_at: null },
      ],
    }))
    const post = vi.fn(() => ({ status: 201, json: { number: 4, html_url: `${REMOTE}/pull/4` } }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), post)
    expect(await createFixturePr(boundInput)).toEqual({
      ok: true,
      value: { number: 4, url: `${REMOTE}/pull/4`, created: true },
    })
    expect(post).toHaveBeenCalledOnce()
  })

  it('旧合并提交已不在目标基线时允许新交付', async () => {
    routes.set(
      routeKey('GET', `/repos/acme/widget/compare/${mergedPr.merge_commit_sha}...main`),
      () => ({ status: 200, json: { status: 'diverged' } }),
    )
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/3'), () => ({
      status: 200,
      json: mergedPr,
    }))
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({
      status: 200,
      json: [mergedPr],
    }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), () => ({
      status: 201,
      json: { number: 4, html_url: `${REMOTE}/pull/4` },
    }))
    expect(await createFixturePr(boundInput)).toMatchObject({
      ok: true,
      value: { number: 4, created: true },
    })
  })

  it('历史合并候选无法核实时保留错误，禁止盲目创建', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/3'), () => ({ status: 503, json: {} }))
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({
      status: 200,
      json: [mergedPr],
    }))
    const post = vi.fn(() => ({ status: 201, json: { number: 4, html_url: `${REMOTE}/pull/4` } }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), post)
    expect(await createFixturePr(boundInput)).toMatchObject({ ok: false })
    expect(post).not.toHaveBeenCalled()
  })

  it('非 ai/* 分支直接拒绝 —— PERMISSION_DENIED,不发任何请求', async () => {
    const r = await createFixturePr({
      repoId: 'r1',
      remoteUrl: REMOTE,
      baseBranch: 'main',
      headBranch: 'main',
      title: 't',
      body: 'b',
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('PERMISSION_DENIED')
  })

  it('无法解析的 remote URL 报 WORKSPACE_ERROR', async () => {
    const r = await createFixturePr({
      repoId: 'r1',
      remoteUrl: 'https://gitlab.com/x/y.git',
      baseBranch: 'main',
      headBranch: 'ai/task-abc',
      title: 't',
      body: 'b',
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })

  it('findExistingPullRequest 在 head SHA 不一致时于 CONFLICT detail 中输出双方 SHA（#686-3）', async () => {
    const oldSha = '1'.repeat(40)
    const newSha = '2'.repeat(40)
    routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({
      status: 200,
      json: [
        {
          number: 42,
          html_url: 'https://github.com/acme/widget/pull/42',
          state: 'open',
          head: { ref: 'ai/task-abc', sha: oldSha, repo: { full_name: 'acme/widget' } },
          base: { ref: 'main' },
        },
      ],
    }))
    const p = provider()
    const r = await p.findExistingPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      baseBranch: 'main',
      headBranch: 'ai/task-abc',
      title: 't',
      body: 'b',
      expectedHeadSha: newSha,
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CONFLICT')
    expect(r.error.detail).toContain(oldSha)
    expect(r.error.detail).toContain(newSha)
  })
})

describe('错误映射(design.md §7)', () => {
  for (const [status, kind] of [
    [401, 'AUTH_FAILED'],
    [403, 'AUTH_FAILED'],
    [404, 'NOT_FOUND'],
    [429, 'HARNESS_UNAVAILABLE'],
    [502, 'HARNESS_UNAVAILABLE'],
  ] as const) {
    it(`HTTP ${status} → ${kind}`, async () => {
      routes.set(routeKey('GET', '/repos/acme/widget/pulls'), () => ({ status, json: {} }))
      const r = await createFixturePr({
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/task-abc',
        title: 't',
        body: 'b',
      })
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.kind).toBe(kind)
      // retryable 来自注册表:AUTH/NOT_FOUND 不可重试,HARNESS_UNAVAILABLE 可重试
      expect(r.error.retryable).toBe(kind === 'HARNESS_UNAVAILABLE')
    })
  }
  it('缺 token 时 AUTH_FAILED,不发请求 —— 凭据纪律', async () => {
    const p = new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      token: null,
    })
    const r = await createFixturePr(
      {
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/task-abc',
        title: 't',
        body: 'b',
      },
      p,
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('AUTH_FAILED')
    // 文案给出三来源与修复命令，且不含任何 token 形态
    expect(r.error.detail).toContain('KEEL_GITHUB_TOKEN')
    expect(r.error.detail).toContain('GITHUB_TOKEN')
    expect(r.error.detail).toContain('gh auth login')
    expect(r.error.detail).not.toContain('Bearer')
  })
})

// ───────────────────── token 来源优先级（issue #73 第 3 项）─────────────────────

describe('token 解析（按 host）', () => {
  function issueJson(n: number): unknown {
    return { number: n, title: `issue ${n}`, body: '', labels: [], state: 'open' }
  }

  it('未显式给 token → 按 host 调 resolver；同一 host 只解析一次（缓存）', async () => {
    const hosts: string[] = []
    const authHeaders: (string | undefined)[] = []
    routes.set(routeKey('GET', '/repos/acme/widget/issues/5'), (req) => {
      authHeaders.push(req.headers.authorization)
      return { status: 200, json: issueJson(5) }
    })
    routes.set(routeKey('GET', '/repos/acme/widget/issues/6'), (req) => {
      authHeaders.push(req.headers.authorization)
      return { status: 200, json: issueJson(6) }
    })

    const p = new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      tokenResolver: async (host) => {
        hosts.push(host)
        return 'resolved-token'
      },
    })

    expect((await p.getIssue(REMOTE, 5)).ok).toBe(true)
    expect((await p.getIssue(REMOTE, 6)).ok).toBe(true)
    expect(hosts).toEqual(['github.com'])
    expect(authHeaders).toEqual(['Bearer resolved-token', 'Bearer resolved-token'])
  })

  it('不同 host 各自解析（GHES 不共用公网 token）', async () => {
    const hosts: string[] = []
    routes.set(routeKey('GET', '/repos/acme/widget/issues/1'), () => ({
      status: 200,
      json: issueJson(1),
    }))

    const p = new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      tokenResolver: async (host) => {
        hosts.push(host)
        return `token-for-${host}`
      },
    })

    expect((await p.getIssue('https://github.com/acme/widget.git', 1)).ok).toBe(true)
    expect((await p.getIssue('https://github.example.com/acme/widget.git', 1)).ok).toBe(true)
    expect(hosts).toEqual(['github.com', 'github.example.com'])
  })

  it('显式 token 拥有最高优先级 —— 给了就绝不调用 resolver', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/7'), () => ({
      status: 200,
      json: issueJson(7),
    }))
    const resolver = vi.fn(async () => {
      throw new Error('resolver 不该被调用')
    })

    const p = new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      token: 'explicit-token',
      tokenResolver: resolver,
    })
    const r = await p.getIssue(REMOTE, 7)
    expect(r.ok).toBe(true)
    expect(resolver).not.toHaveBeenCalled()
  })

  it('resolver 抛错 → AUTH_FAILED，不炸也不泄漏错误内容', async () => {
    const p = new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      tokenResolver: async () => {
        throw new Error('gh exploded: token=sekret')
      },
    })
    const r = await p.getIssue(REMOTE, 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('AUTH_FAILED')
    expect(r.error.detail).not.toContain('sekret')
  })

  it('resolver 返回空白 → 视为无凭据', async () => {
    const p = new GitHubProvider({ apiRoot: baseUrl, tokenResolver: async () => '   ' })
    const r = await p.getIssue(REMOTE, 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('AUTH_FAILED')
  })
})

describe('waitForCi', () => {
  it.each(['success', 'skipped'])('准确 SHA 上的 %s check 可以通过', async (conclusion) => {
    ciRoutes({ checks: [checkRun(11, 'tests', conclusion)] })
    routes.set(routeKey('GET', STATUS_PATH), () => ({
      status: 200,
      json: { ...combinedStatus(), state: 'pending' },
    }))
    expect(await provider({ pollTimeoutMs: 0 }).waitForCi(CI_INPUT)).toEqual({
      ok: true,
      value: 'passed',
    })
  })

  it.each([
    { source: 'check-run', checks: [checkRun(11, 'tests', 'failure')], statuses: [] },
    {
      source: 'commit status',
      checks: [checkRun(11, 'tests', 'success')],
      statuses: [{ id: 21, context: 'ci/legacy', state: 'failure' }],
    },
  ])('准确 SHA 上可信的 $source 失败会结束等待', async ({ checks, statuses }) => {
    ciRoutes({ checks, statuses })
    expect(await provider({ pollTimeoutMs: 0 }).waitForCi(CI_INPUT)).toEqual({
      ok: true,
      value: 'failed',
    })
  })

  it.each([
    {
      from: '进行中',
      initial: [checkRun(11, 'tests', null)],
      conclusion: 'success',
      end: 'passed',
    },
    { from: '未上报', initial: [], conclusion: 'failure', end: 'failed' },
    {
      from: '读到旧 SHA 的失败',
      initial: [{ ...checkRun(10, 'tests', 'failure'), head_sha: OTHER_SHA }],
      conclusion: 'success',
      end: 'passed',
    },
  ])('$from 后重新读取，直到可信终态 $end', async ({ initial, conclusion, end }) => {
    ciRoutes()
    let polls = 0
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 200,
      json: checkRuns(polls++ === 0 ? initial : [checkRun(11, 'tests', conclusion)]),
    }))
    const gh = provider({ pollIntervalMs: 1, pollTimeoutMs: 1_000 })
    expect(await gh.waitForCi(CI_INPUT)).toEqual({
      ok: true,
      value: end,
    })
    expect(polls).toBeGreaterThanOrEqual(2)
  })

  it('已上报 pending 的 commit status 耗尽预算时返回 RUN_TIMEOUT', async () => {
    ciRoutes({ statuses: [{ id: 21, context: 'ci/legacy', state: 'pending' }] })
    const gh = provider({ pollTimeoutMs: 0, emptySettleMs: 0 })
    expect(await gh.observeCi(CI_INPUT)).toEqual({ ok: true, value: { state: 'pending' } })
    expect(await gh.waitForCi({ ...CI_INPUT, allowUnreported: true })).toMatchObject({
      ok: false,
      error: { kind: 'RUN_TIMEOUT' },
    })
  })

  it('无人上报默认耗尽观测预算，显式允许时才可在静默期后通过', async () => {
    ciRoutes()
    const gh = provider({ pollTimeoutMs: 0, emptySettleMs: 0 })
    expect(await gh.observeCi(CI_INPUT)).toEqual({ ok: true, value: { state: 'unreported' } })
    expect(await gh.waitForCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'RUN_TIMEOUT' },
    })
    expect(await gh.waitForCi({ ...CI_INPUT, allowUnreported: true })).toEqual({
      ok: true,
      value: 'passed',
    })
  })

  it('显式允许无人上报时，静默期内继续轮询', async () => {
    ciRoutes()
    let polls = 0
    routes.set(routeKey('GET', CHECKS_PATH), () => {
      polls++
      return { status: 200, json: checkRuns() }
    })
    const gh = provider({ pollIntervalMs: 1, pollTimeoutMs: 1_000, emptySettleMs: 20 })
    expect(await gh.waitForCi({ ...CI_INPUT, allowUnreported: true })).toEqual({
      ok: true,
      value: 'passed',
    })
    expect(polls).toBeGreaterThanOrEqual(2)
  })

  it('持续读取到旧 SHA 时返回 RUN_TIMEOUT 并保留冲突分类', async () => {
    ciRoutes({ checks: [{ ...checkRun(11, 'tests', 'failure'), head_sha: OTHER_SHA }] })
    const gh = provider({ pollIntervalMs: 1, pollTimeoutMs: 25, emptySettleMs: 0 })
    expect(await gh.waitForCi({ ...CI_INPUT, allowUnreported: true })).toMatchObject({
      ok: false,
      error: { kind: 'RUN_TIMEOUT', cause: { kind: 'CONFLICT' } },
    })
  })
})

describe('observeCi 的证据边界', () => {
  it.each([
    {
      source: 'check-run',
      path: CHECKS_PATH,
      json: checkRuns([
        checkRun(12, 'tests', 'success'),
        { ...checkRun(11, 'lint', 'success'), head_sha: OTHER_SHA },
      ]),
    },
    {
      source: 'combined status',
      path: STATUS_PATH,
      json: combinedStatus([{ id: 21, context: 'ci/legacy', state: 'failure' }], OTHER_SHA),
    },
  ])('$source 返回旧 SHA 时报告冲突', async ({ path, json }) => {
    ciRoutes()
    routes.set(routeKey('GET', path), () => ({ status: 200, json }))
    expect(await provider().observeCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it.each([
    {
      source: 'check-run 缺少 SHA',
      path: CHECKS_PATH,
      json: checkRuns([{ ...checkRun(11, 'tests', 'success'), head_sha: undefined }]),
    },
    {
      source: 'combined status 缺少 SHA',
      path: STATUS_PATH,
      json: { ...combinedStatus(), sha: undefined },
    },
    {
      source: 'combined status 的 SHA 被截短',
      path: STATUS_PATH,
      json: combinedStatus([], CI_SHA.slice(0, 7)),
    },
  ])('$source 时以协议错误结束等待', async ({ path, json }) => {
    ciRoutes({ checks: [checkRun(11, 'tests', 'success')] })
    routes.set(routeKey('GET', path), () => ({ status: 200, json }))
    const gh = provider({ pollTimeoutMs: 0 })
    expect(await gh.waitForCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'PROTOCOL_ERROR' },
    })
  })

  it('PR 换头后，旧 head 的失败失效，新 head 的成功可独立观察', async () => {
    ciRoutes()
    let head = CI_SHA
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest(head) }))
    routes.set(routeKey('GET', CHECKS_PATH), () => {
      head = OTHER_SHA
      return { status: 200, json: checkRuns([checkRun(11, 'tests', 'failure')]) }
    })
    routes.set(
      routeKey('GET', `/repos/acme/widget/commits/${OTHER_SHA}/check-runs?filter=all`),
      () => ({
        status: 200,
        json: checkRuns([{ ...checkRun(12, 'tests', 'success'), head_sha: OTHER_SHA }]),
      }),
    )
    routes.set(routeKey('GET', `/repos/acme/widget/commits/${OTHER_SHA}/status?`), () => ({
      status: 200,
      json: combinedStatus([], OTHER_SHA),
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}?head_sha=${OTHER_SHA}`), () => ({
      status: 200,
      json: { total_count: 0, workflow_runs: [] },
    }))
    const gh = provider()
    const input = { ...CI_INPUT, prNumber: 7 }
    expect(await gh.observeCi(input)).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
    expect(await gh.observeCi({ ...input, headSha: OTHER_SHA })).toEqual({
      ok: true,
      value: { state: 'passed' },
    })
  })

  it.each([
    {
      source: 'check-runs',
      path: CHECKS_PATH,
      json: { ...checkRuns([checkRun(11, 'tests', 'success')]), total_count: 2 },
    },
    {
      source: 'combined status',
      path: STATUS_PATH,
      json: {
        ...combinedStatus([{ id: 21, context: 'ci/legacy', state: 'success' }]),
        total_count: 2,
      },
    },
  ])('$source 的响应少于声明的总数时拒绝通过', async ({ path, json }) => {
    ciRoutes({ checks: [checkRun(11, 'tests', 'success')] })
    routes.set(routeKey('GET', path), () => ({ status: 200, json }))
    expect(await provider().observeCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('第二页的失败会影响结论，重复标识则使整次观测失效', async () => {
    ciRoutes()
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      checkRun(index + 1, `checks/${index + 1}`, 'success'),
    )
    const next = `${CHECKS_PATH}&per_page=100&page=2`
    let secondPage = [checkRun(101, 'tests', 'failure')]
    routes.set(routeKey('GET', CHECKS_PATH), ({ url }) => {
      const page = new URL(url, baseUrl).searchParams.get('page')
      return page === '2'
        ? { status: 200, json: { total_count: 101, check_runs: secondPage } }
        : {
            status: 200,
            json: { total_count: 101, check_runs: firstPage },
            headers: { Link: `<${baseUrl}${next}>; rel="next"` },
          }
    })
    const gh = provider()
    expect(await gh.observeCi(CI_INPUT)).toMatchObject({
      ok: true,
      value: { state: 'failed', evidence: { checks: [{ name: 'tests', conclusion: 'failure' }] } },
    })
    secondPage = [checkRun(1, 'checks/1', 'success')]
    expect(await gh.observeCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it.each([
    { status: 401, headers: {}, kind: 'AUTH_FAILED', retryable: false },
    { status: 403, headers: {}, kind: 'AUTH_FAILED', retryable: false },
    { status: 403, headers: { 'Retry-After': '1' }, kind: 'HARNESS_UNAVAILABLE', retryable: true },
    { status: 429, headers: { 'Retry-After': '1' }, kind: 'HARNESS_UNAVAILABLE', retryable: true },
  ])('HTTP $status 的观察错误分类为 $kind', async ({ status, headers, kind, retryable }) => {
    ciRoutes({ checks: [checkRun(11, 'tests', 'success')] })
    routes.set(routeKey('GET', STATUS_PATH), () => ({ status, headers, json: {} }))
    const gh = provider({ pollTimeoutMs: 0 })
    expect(await gh.observeCi(CI_INPUT)).toMatchObject({ ok: false, error: { kind, retryable } })
    expect(await gh.waitForCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: retryable ? { kind: 'RUN_TIMEOUT', cause: { kind } } : { kind },
    })
  })

  it('网络拒绝归类为暂不可用，耗尽预算时保留原因', async () => {
    const gh = provider({
      pollTimeoutMs: 0,
      fetchFn: async () => {
        throw new TypeError('connection reset')
      },
    })
    expect(await gh.observeCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'HARNESS_UNAVAILABLE', retryable: true },
    })
    expect(await gh.waitForCi(CI_INPUT)).toMatchObject({
      ok: false,
      error: { kind: 'RUN_TIMEOUT', cause: { kind: 'HARNESS_UNAVAILABLE' } },
    })
  })
})

describe('getPullRequest', () => {
  const SHA = '1111111111111111111111111111111111111111'
  const PR_PATH = '/repos/acme/widget/pulls/7'

  it('open PR 原样返回 open / merged=false / 缺失时间为 null', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 7,
        html_url: 'https://github.com/acme/widget/pull/7',
        state: 'open',
        merged: false,
        head: { sha: SHA },
      },
    }))

    const r = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toEqual({
      number: 7,
      url: 'https://github.com/acme/widget/pull/7',
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha: SHA,
    })
  })

  it('merged PR 带出 merged_at / merge_commit_sha / closed_at', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 7,
        html_url: 'https://github.com/acme/widget/pull/7',
        state: 'closed',
        merged: true,
        merged_at: '2026-11-12T01:02:03Z',
        merge_commit_sha: 'b'.repeat(40),
        closed_at: '2026-11-12T01:02:03Z',
        head: { sha: SHA },
      },
    }))

    const r = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toMatchObject({
      state: 'closed',
      merged: true,
      mergedAt: '2026-11-12T01:02:03Z',
      mergeSha: 'b'.repeat(40),
      closedAt: '2026-11-12T01:02:03Z',
    })
  })

  it.each([
    { label: '没有仓库身份', base: undefined, htmlUrl: undefined, valid: false },
    {
      label: '目标仓库身份正确',
      base: { ref: 'main', repo: { full_name: 'ACME/Widget' } },
      htmlUrl: undefined,
      valid: true,
    },
    {
      label: 'PR URL 身份正确',
      base: undefined,
      htmlUrl: 'https://github.com/ACME/Widget/pull/7',
      valid: true,
    },
    {
      label: '目标仓库和 PR URL 矛盾',
      base: { ref: 'main', repo: { full_name: 'ACME/Other' } },
      htmlUrl: 'https://github.com/acme/widget/pull/7',
      valid: false,
    },
    {
      label: '其他同主机仓库的同号 PR URL',
      base: { ref: 'main', repo: { full_name: 'ACME/Widget' } },
      htmlUrl: 'https://github.com/acme/other/pull/7',
      valid: false,
    },
    {
      label: '错误 PR 编号的 URL',
      base: undefined,
      htmlUrl: 'https://github.com/acme/widget/pull/8',
      valid: false,
    },
  ])('合并回执仓库与编号验证：$label', async ({ base, htmlUrl, valid }) => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 7,
        state: 'closed',
        merged: true,
        merge_commit_sha: 'b'.repeat(40),
        head: { sha: SHA },
        base,
        html_url: htmlUrl,
      },
    }))
    expect(
      await provider().getPullRequest({
        repoId: 'r1',
        remoteUrl: REMOTE,
        number: 7,
        reconciliationObservation: true,
      }),
    ).toMatchObject(
      valid
        ? { ok: true, value: { number: 7, merged: true } }
        : { ok: false, error: { kind: 'PROTOCOL_ERROR' } },
    )
  })

  it('closed 未合并 → merged=false，完成语义不靠 state=closed 推断', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 7,
        html_url: 'https://github.com/acme/widget/pull/7',
        state: 'closed',
        merged: false,
        closed_at: '2026-11-12T02:00:00Z',
        head: { sha: SHA },
      },
    }))

    const r = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toMatchObject({ state: 'closed', merged: false })
    expect(r.value.mergedAt).toBeNull()
  })

  it('404 → NOT_FOUND', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({ status: 404, json: { message: 'Not Found' } }))

    const r = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('NOT_FOUND')
    expect(r.error.retryable).toBe(false)
  })

  it('编号不一致或 merged=true 但 state=open → PROTOCOL_ERROR', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 8,
        state: 'closed',
        merged: true,
        merged_at: '2026-11-12T01:02:03Z',
      },
    }))
    const wrongNumber = await provider().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 7,
    })
    expect(wrongNumber.ok).toBe(false)
    if (wrongNumber.ok) return
    expect(wrongNumber.error.kind).toBe('PROTOCOL_ERROR')

    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: { number: 7, state: 'open', merged: true },
    }))
    const impossible = await provider().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 7,
    })
    expect(impossible.ok).toBe(false)
    if (impossible.ok) return
    expect(impossible.error.kind).toBe('PROTOCOL_ERROR')
  })
})

describe('observeRequiredChecks', () => {
  const input = {
    repoId: CI_INPUT.repoId,
    remoteUrl: CI_INPUT.remoteUrl,
    prNumber: 7,
    expectedHeadSha: CI_SHA,
    requiredChecks: ['test'],
    observedAt: '2026-11-11T00:00:00.000Z',
  }

  beforeEach(() => {
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest() }))
  })

  it('返回准确 PR head SHA 上匹配 required check 的显式结论', async () => {
    ciRoutes({
      checks: [
        {
          ...checkRun(12, 'test', 'success'),
          details_url: 'https://example.test/check/12',
        },
        checkRun(13, 'unrelated', 'failure'),
      ],
    })
    const result = await provider().observeRequiredChecks(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toMatchObject({
      repo: 'acme/widget',
      prNumber: 7,
      prState: 'open',
      headBranch: 'ai/task-7',
      baseBranch: 'main',
      headSha: CI_SHA,
    })
    expect(result.value.checks).toEqual([
      {
        name: 'test',
        source: 'check_run',
        conclusion: 'success',
        externalId: '12',
        detailsUrl: 'https://example.test/check/12',
      },
    ])
  })

  it('其他检查已经成功时，未上报的 required check 仍无事实', async () => {
    ciRoutes({
      checks: [checkRun(12, 'unrelated', 'success')],
      statuses: [{ id: 21, context: 'ci/legacy', state: 'success' }],
    })
    expect(await provider().observeRequiredChecks(input)).toMatchObject({
      ok: true,
      value: { headSha: CI_SHA, checks: [] },
    })
  })

  it('仅把同 PR 同 SHA 的在途 Actions 当等待线索，不填充不存在的必检', async () => {
    ciRoutes({ checks: [{ ...actionsCheck(12, null), name: 'prepare' }] })
    let workflow = actionsRun(1, null)
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [workflow] },
    }))
    const gh = provider()
    expect(await gh.observeRequiredChecks(input)).toMatchObject({
      ok: true,
      value: { checks: [], activePullRequestWorkflow: true },
    })
    for (const other of [
      { ...workflow, pull_requests: [{ number: 8, head: { sha: CI_SHA } }] },
      { ...workflow, head_sha: OTHER_SHA },
      { ...workflow, event: 'push' },
      actionsRun(2, 'success'),
    ]) {
      workflow = other
      const result = await gh.observeRequiredChecks(input)
      expect(result.ok && result.value.checks).toEqual([])
      expect(result.ok && result.value.activePullRequestWorkflow).toBeUndefined()
    }
  })

  it('必检从未上报时，末次观察能看见尚未创建 check-run 的工作流', async () => {
    ciRoutes({ checks: [], statuses: [] })
    const queued = { ...actionsRun(1, null), status: 'queued' }
    const readActions = vi.fn(() => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [queued] },
    }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), readActions)
    const gh = provider()
    expect(await gh.observeRequiredChecks(input)).toMatchObject({
      ok: true,
      value: { checks: [] },
    })
    expect(readActions).not.toHaveBeenCalled()
    expect(
      await gh.observeRequiredChecks({ ...input, observeUnstartedWorkflow: true }),
    ).toMatchObject({ ok: true, value: { checks: [], activePullRequestWorkflow: true } })
    expect(readActions).toHaveBeenCalledTimes(1)
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 403,
      json: { message: 'Actions unavailable' },
    }))
    const noActivityEvidence = await gh.observeRequiredChecks({
      ...input,
      observeUnstartedWorkflow: true,
    })
    expect(noActivityEvidence.ok && noActivityEvidence.value.checks).toEqual([])
    expect(
      noActivityEvidence.ok && noActivityEvidence.value.activePullRequestWorkflow,
    ).toBeUndefined()
  })

  it('required check 来自其他 SHA 时报告冲突', async () => {
    ciRoutes({
      checks: [{ ...checkRun(14, 'test', 'success'), head_sha: OTHER_SHA }],
    })
    expect(await provider().observeRequiredChecks(input)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('读到的 PR head 与调用方指定的 SHA 不同时报告冲突', async () => {
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: pullRequest(OTHER_SHA),
    }))
    expect(await provider().observeRequiredChecks(input)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('PR head 在观察中变化时整次证据作废', async () => {
    ciRoutes()
    let head = CI_SHA
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: pullRequest(head),
    }))
    routes.set(routeKey('GET', CHECKS_PATH), () => {
      head = OTHER_SHA
      return { status: 200, json: checkRuns([checkRun(12, 'test', 'success')]) }
    })
    expect(await provider().observeRequiredChecks(input)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('Commit Status 的 required context 也作为独立事实源返回', async () => {
    ciRoutes({
      statuses: [
        {
          id: 21,
          context: 'ci/legacy',
          state: 'success',
          target_url: 'https://example.test/status/21',
        },
      ],
    })
    const result = await provider().observeRequiredChecks({
      ...input,
      requiredChecks: ['ci/legacy'],
    })
    expect(result.ok).toBe(true)
    if (result.ok)
      expect(result.value.checks).toEqual([
        {
          name: 'ci/legacy',
          source: 'commit_status',
          conclusion: 'success',
          externalId: '21',
          detailsUrl: 'https://example.test/status/21',
        },
      ])
  })

  it.each([
    {
      scenario: '同名 check-run 和 commit status 结论相反',
      checks: [checkRun(12, 'test', 'success')],
      statuses: [{ id: 21, context: 'test', state: 'failure' }],
    },
    {
      scenario: '不同 app 发布同名 check-run',
      checks: [
        { ...checkRun(12, 'test', 'failure'), app: { id: 2 }, check_suite: { id: 10 } },
        { ...checkRun(13, 'test', 'success'), app: { id: 3 }, check_suite: { id: 10 } },
      ],
      statuses: [],
    },
    {
      scenario: '同一 app 在不同 suite 发布同名 check-run',
      checks: [
        { ...checkRun(12, 'test', 'failure'), app: { id: 3 }, check_suite: { id: 10 } },
        { ...checkRun(13, 'test', 'success'), app: { id: 3 }, check_suite: { id: 11 } },
      ],
      statuses: [],
    },
    {
      scenario: 'combined status 重复同一个上下文',
      checks: [checkRun(12, 'test', 'success')],
      statuses: [
        { id: 21, context: 'test', state: 'failure' },
        { id: 22, context: 'test', state: 'success' },
      ],
    },
  ])('$scenario 时两条观察路径都拒绝证据', async ({ checks, statuses }) => {
    ciRoutes({ checks, statuses })
    const gh = provider()
    const conflict = { ok: false, error: { kind: 'CONFLICT' } }
    expect(await gh.observeRequiredChecks(input)).toMatchObject(conflict)
    expect(await gh.observeCi(CI_INPUT)).toMatchObject(conflict)
  })

  it('提取失败 check-run 与 commit-status 诊断摘要，并脱敏所有凭据与敏感信息', async () => {
    const leakedToken = 'ghp_1234567890abcdefghij1234567890'
    const leakedPat = 'github_pat_1234567890abcdefghijklmno'
    const explicitBasic = Buffer.from('oauth2:test-token').toString('base64')
    const failedRun = {
      ...actionsCheck(12, 'failure'),
      details_url: 'https://example.test/check/12',
      output: {
        title: `Lint & Typecheck failed for Bearer secret-bearer-value-99`,
        summary: `Token leaked: test-token / ${leakedToken} / API_KEY=super_secret_key_value`,
        text: `curl https://alice:mypassword@example.test/api basic=${explicitBasic}\nError at src/app.ts:42`,
      },
    }
    ciRoutes({
      checks: [failedRun],
      statuses: [
        {
          id: 21,
          context: 'ci/legacy',
          state: 'failure',
          target_url: 'https://example.test/status/21',
          description: `deploy failed with ${leakedPat}`,
        },
      ],
    })
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: {
        total_count: 1,
        workflow_runs: [actionsRun(1, 'failure')],
      },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(failedRun, 1)] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_RUN_PATH}/attempts/1/jobs?`), () => ({
      status: 200,
      json: {
        total_count: 1,
        jobs: [
          {
            name: 'verify',
            conclusion: 'failure',
            steps: [
              { name: 'Checkout', conclusion: 'success' },
              { name: 'Run pnpm run check', conclusion: 'failure' },
            ],
          },
        ],
      },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({
      status: 200,
      json: actionsRun(1, 'failure'),
    }))
    routes.set(routeKey('GET', '/repos/acme/widget/check-runs/12/annotations?'), () => ({
      status: 200,
      json: [
        {
          path: 'src/app.ts',
          start_line: 42,
          annotation_level: 'failure',
          title: 'Type mismatch',
          message: `Expected string; PASSWORD=verysecretpass`,
        },
      ],
    }))

    const result = await provider().observeRequiredChecks({
      ...input,
      requiredChecks: ['verify', 'ci/legacy'],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const serialized = JSON.stringify(result.value)
    expect(serialized).not.toContain('test-token')
    expect(serialized).not.toContain(explicitBasic)
    expect(serialized).not.toContain(leakedToken)
    expect(serialized).not.toContain(leakedPat)
    expect(serialized).not.toContain('secret-bearer-value-99')
    expect(serialized).not.toContain('super_secret_key_value')
    expect(serialized).not.toContain('mypassword')
    expect(serialized).not.toContain('verysecretpass')

    const verifyFact = result.value.checks.find((entry) => entry.name === 'verify')
    expect(verifyFact).toMatchObject({
      name: 'verify',
      source: 'check_run',
      conclusion: 'failure',
      failureTitle: 'Lint & Typecheck failed for Bearer ***',
      failedSteps: ['verify: Run pnpm run check'],
    })
    expect(verifyFact?.failureSummary).toContain('Token leaked: *** / *** / API_KEY=***')
    expect(verifyFact?.failureExcerpt).toContain('src/app.ts:42 [failure] Type mismatch')
    expect(verifyFact?.failureExcerpt).toContain('https://alice:***@example.test/api')

    const statusFact = result.value.checks.find((entry) => entry.name === 'ci/legacy')
    expect(statusFact).toMatchObject({
      name: 'ci/legacy',
      source: 'commit_status',
      conclusion: 'failure',
      failureSummary: 'deploy failed with ***',
      failureExcerpt: 'deploy failed with ***',
    })
  })

  it('observeRequiredChecks 带出 prMergeable 与 prMergeableState，且 unknown 收敛为 dirty 不误报 CONFLICT (#351)', async () => {
    let calls = 0
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/7'), () => {
      calls++
      if (calls === 1) {
        return {
          status: 200,
          json: {
            ...pullRequest(CI_SHA),
            mergeable: null,
            mergeable_state: 'unknown',
          },
        }
      }
      return {
        status: 200,
        json: {
          ...pullRequest(CI_SHA),
          mergeable: false,
          mergeable_state: 'dirty',
        },
      }
    })
    ciRoutes({ checks: [], statuses: [] })
    const result = await provider().observeRequiredChecks(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.prMergeable).toBe(false)
    expect(result.value.prMergeableState).toBe('dirty')
    expect(result.value.checks).toEqual([])
  })

  it('#721-18 同一 workflow_id 在同一 SHA 产生新 workflow_run/check_suite 时折叠至最新轮次且不卡 actionsPending', async () => {
    const oldRun = {
      ...actionsRun(1, 'failure'),
      id: 42,
      workflow_id: 9001,
      path: '.github/workflows/ci.yml',
      name: 'CI',
      check_suite_id: 11,
    }
    const oldCheck = {
      ...actionsCheck(100, 'failure'),
      name: 'test',
      check_suite: { id: 11 },
    }
    let newRunConclusion: string | null = null
    let newCheckPublished = false
    const newRun = () => ({
      ...actionsRun(1, newRunConclusion),
      id: 43,
      workflow_id: 9001,
      path: '.github/workflows/ci.yml',
      name: 'CI',
      check_suite_id: 12,
      status: newRunConclusion === null ? 'queued' : 'completed',
    })
    const newCheck = () => ({
      ...actionsCheck(101, newRunConclusion),
      name: 'test',
      check_suite: { id: 12 },
    })

    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest(CI_SHA) }))
    routes.set(routeKey('GET', STATUS_PATH), () => ({ status: 200, json: combinedStatus([]) }))
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 200,
      json: checkRuns(newCheckPublished ? [oldCheck, newCheck()] : [oldCheck]),
    }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 2, workflow_runs: [oldRun, newRun()] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/43/jobs?filter=latest`), () => ({
      status: 200,
      json: {
        total_count: 1,
        jobs: [{ ...actionsJob(newCheck(), 1), run_id: 43 }],
      },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/43`), () => ({
      status: 200,
      json: newRun(),
    }))

    const gh = provider()

    // 新轮次尚在排队且未创建 check-run 时，旧轮次的静态红灯不得被当作终态失败回放
    const whileQueued = await gh.observeRequiredChecks(input)
    expect(whileQueued).toMatchObject({
      ok: true,
      value: {
        checks: [],
        activePullRequestWorkflow: true,
      },
    })
    expect(await gh.observeCi({ ...CI_INPUT, prNumber: 7 })).toEqual({
      ok: true,
      value: { state: 'pending' },
    })

    // 新轮次完成后，同 workflow_id 的最新轮次取代旧轮次，且旧 check_suite 不再导致 actionsPending 永久挂起
    newCheckPublished = true
    newRunConclusion = 'success'
    const afterGreen = await gh.observeRequiredChecks(input)
    expect(afterGreen).toMatchObject({
      ok: true,
      value: {
        checks: [
          {
            name: 'test',
            source: 'check_run',
            conclusion: 'success',
            externalId: '101',
          },
        ],
      },
    })
    expect(await gh.observeCi({ ...CI_INPUT, prNumber: 7 })).toEqual({
      ok: true,
      value: { state: 'passed' },
    })
    const evidence = await gh.getRequiredCheckEvidence({
      remoteUrl: REMOTE,
      prNumber: 7,
      headSha: CI_SHA,
      requiredChecks: ['test'],
    })
    expect(evidence.ok && evidence.value.evidence.get('test')).toEqual([
      { source: 'check_run', id: '101', conclusion: 'success' },
    ])
  })

  it('#721-18 不同 workflow_id 下的同名 GitHub Actions 检查并存并按 fail-closed 优先级聚合', async () => {
    const wfUnit = {
      ...actionsRun(1, 'success'),
      id: 42,
      workflow_id: 9001,
      path: '.github/workflows/unit.yml',
      name: 'Unit',
      check_suite_id: 11,
    }
    let e2eConclusion: string | null = 'failure'
    const wfE2e = () => ({
      ...actionsRun(1, e2eConclusion),
      id: 43,
      workflow_id: 9002,
      path: '.github/workflows/e2e.yml',
      name: 'E2E',
      check_suite_id: 12,
    })
    const checkUnit = {
      ...actionsCheck(100, 'success'),
      name: 'test',
      check_suite: { id: 11 },
    }
    const checkE2e = () => ({
      ...actionsCheck(101, e2eConclusion),
      name: 'test',
      check_suite: { id: 12 },
    })

    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest(CI_SHA) }))
    routes.set(routeKey('GET', STATUS_PATH), () => ({ status: 200, json: combinedStatus([]) }))
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 200,
      json: checkRuns([checkUnit, checkE2e()]),
    }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 2, workflow_runs: [wfUnit, wfE2e()] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/42/jobs?filter=latest`), () => ({
      status: 200,
      json: { total_count: 1, jobs: [{ ...actionsJob(checkUnit, 1), run_id: 42 }] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/42`), () => ({ status: 200, json: wfUnit }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/43/jobs?filter=latest`), () => ({
      status: 200,
      json: { total_count: 1, jobs: [{ ...actionsJob(checkE2e(), 1), run_id: 43 }] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/43/attempts/1/jobs?`), () => ({
      status: 200,
      json: { total_count: 0, jobs: [] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_PATH}/43`), () => ({ status: 200, json: wfE2e() }))
    routes.set(routeKey('GET', '/repos/acme/widget/check-runs/101/annotations?'), () => ({
      status: 200,
      json: [],
    }))

    const gh = provider()

    // 1. success + failure -> failure（绝不被另一个工作流的 success 掩盖）
    const failedRes = await gh.observeRequiredChecks(input)
    expect(failedRes).toMatchObject({
      ok: true,
      value: {
        checks: [
          {
            name: 'test',
            conclusion: 'failure',
            externalId: '101',
            workflowRunId: 43,
            workflowRunAttempt: 1,
          },
        ],
      },
    })

    // 2. success + pending -> pending
    e2eConclusion = null
    const pendingRes = await gh.observeRequiredChecks(input)
    expect(pendingRes).toMatchObject({
      ok: true,
      value: {
        checks: [{ name: 'test', conclusion: 'pending', externalId: '101' }],
      },
    })

    // 3. success + success -> success
    e2eConclusion = 'success'
    const greenRes = await gh.observeRequiredChecks(input)
    expect(greenRes).toMatchObject({
      ok: true,
      value: {
        checks: [{ name: 'test', conclusion: 'success', externalId: '101' }],
      },
    })
  })

  it('#721-19 observeRequiredChecks 透传首轮偶发基础设施失败的 workflowRunId/Attempt 且支持 rerunFailedCheckRun', async () => {
    const infraRun = {
      ...actionsRun(1, 'startup_failure'),
      id: 42,
      workflow_id: 9001,
      check_suite_id: 11,
    }
    const infraCheck = {
      ...actionsCheck(100, 'startup_failure'),
      name: 'test',
      check_suite: { id: 11 },
    }
    let rerunPosts = 0

    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest(CI_SHA) }))
    routes.set(routeKey('GET', STATUS_PATH), () => ({ status: 200, json: combinedStatus([]) }))
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 200,
      json: checkRuns([infraCheck]),
    }))
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [infraRun] },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(infraCheck, 1)] },
    }))
    routes.set(routeKey('GET', `${ACTIONS_RUN_PATH}/attempts/1/jobs?`), () => ({
      status: 200,
      json: { total_count: 0, jobs: [] },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({ status: 200, json: infraRun }))
    routes.set(routeKey('GET', '/repos/acme/widget/check-runs/100/annotations?'), () => ({
      status: 200,
      json: [],
    }))
    routes.set(routeKey('POST', `${ACTIONS_RUN_PATH}/rerun-failed-jobs`), () => {
      rerunPosts += 1
      return { status: 201, json: {} }
    })

    const gh = provider()
    const observed = await gh.observeRequiredChecks(input)
    expect(observed).toMatchObject({
      ok: true,
      value: {
        checks: [
          {
            name: 'test',
            conclusion: 'startup_failure',
            workflowRunId: 42,
            workflowRunAttempt: 1,
          },
        ],
      },
    })
    const rerun = await gh.rerunFailedCheckRun({
      repoId: CI_INPUT.repoId,
      remoteUrl: REMOTE,
      prNumber: 7,
      headSha: CI_SHA,
      workflowRunId: 42,
      workflowRunAttempt: 1,
    })
    expect(rerun).toEqual({ ok: true, value: true })
    expect(rerunPosts).toBe(1)
  })
})

describe('inspectPullRequest', () => {
  const input = { repoId: CI_INPUT.repoId, remoteUrl: REMOTE, number: 7, requiredChecks: ['test'] }
  const requests: string[] = []

  beforeEach(() => {
    requests.length = 0
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest() }))
    vi.stubEnv('KEEL_GITHUB_API_ROOTS', JSON.stringify({ 'github.com': baseUrl }))
    vi.stubEnv('KEEL_GITHUB_TOKENS', JSON.stringify({ 'github.com': 'test-token' }))
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      requests.push(String(url))
      return http.fetch(url, init)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('保留各来源的准确 ID 和原始结论，并明确标出未上报的必需检查', async () => {
    ciRoutes({
      checks: [
        {
          ...checkRun(12, 'test', 'failure'),
          details_url: 'https://example.test/check/12',
          output: { text: '诊断不属于精简快照' },
        },
        actionsCheck(13, 'failure'),
        checkRun(14, 'queued', null),
      ],
      statuses: [{ id: 21, context: 'test', state: 'error' }],
    })
    expect(
      await inspectPullRequest({ ...input, requiredChecks: ['test', 'lint', 'queued', 'test'] }),
    ).toEqual({
      ok: true,
      value: {
        number: 7,
        disposition: 'OPEN',
        headSha: CI_SHA,
        checks: {
          test: { status: 'ambiguous', check_run: '12', commit_status: '21' },
          lint: { status: 'missing' },
          queued: { status: 'pending', check_run: '14' },
        },
      },
    })
    expect(requests).toHaveLength(4)
    expect(requests.some((url) => /\/actions\/|\/annotations/.test(url))).toBe(false)
  })

  it('空必需集只读 PR，已合并 PR 保留 head 与 disposition', async () => {
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: { ...pullRequest(), state: 'closed', merged: true },
    }))
    expect(await inspectPullRequest({ ...input, requiredChecks: [] })).toEqual({
      ok: true,
      value: {
        number: 7,
        disposition: 'MERGED',
        headSha: CI_SHA,
        checks: {},
      },
    })
    expect(requests).toEqual([`${baseUrl}${CI_PR_PATH}`])
  })

  it.each([
    { merged: false, disposition: 'CLOSED' },
    { merged: true, disposition: 'MERGED' },
  ])('检查读权限不足时仍可读取 $disposition PR', async ({ merged, disposition }) => {
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: { ...pullRequest(), state: 'closed', merged },
    }))
    ciRoutes()
    routes.set(routeKey('GET', CHECKS_PATH), () => ({
      status: 403,
      json: { message: '检查不可读取' },
    }))
    expect(await inspectPullRequest(input)).toMatchObject({
      ok: true,
      value: {
        disposition,
        headSha: CI_SHA,
        checksError: 'AUTH_FAILED',
        checks: { test: { status: 'unavailable' } },
      },
    })
  })

  it('逐项保留歧义、过期、缺失和可验证结论', async () => {
    ciRoutes({
      checks: [
        checkRun(12, 'test', 'success'),
        checkRun(15, 'policy', 'stale'),
        checkRun(16, 'lint', 'success'),
        { ...checkRun(17, 'build', 'success'), app: { id: 3 }, check_suite: { id: 10 } },
        { ...checkRun(18, 'build', 'success'), app: { id: 4 }, check_suite: { id: 10 } },
      ],
      statuses: [
        { id: 22, context: 'test', state: 'failure' },
        { id: 23, context: 'legacy', state: 'success' },
        { id: 24, context: 'legacy', state: 'pending' },
      ],
    })
    const result = await inspectPullRequest({
      ...input,
      requiredChecks: ['build', 'test', 'policy', 'publish', 'legacy', 'lint'],
    })
    expect(result.ok && result.value.checks).toEqual({
      build: { status: 'ambiguous' },
      test: { status: 'ambiguous' },
      policy: { status: 'stale' },
      publish: { status: 'missing' },
      legacy: { status: 'ambiguous' },
      lint: { status: 'success', check_run: '16' },
    })
  })

  it('其他 SHA 的合并状态清单只报告过期', async () => {
    ciRoutes({ checks: [checkRun(12, 'test', 'success')] })
    routes.set(routeKey('GET', STATUS_PATH), () => ({
      status: 200,
      json: combinedStatus([], OTHER_SHA),
    }))
    expect(await inspectPullRequest(input)).toMatchObject({
      ok: true,
      value: {
        headSha: CI_SHA,
        checksError: 'STALE_EVIDENCE',
        checks: { test: { status: 'stale' } },
      },
    })
  })

  it('Actions 权限不足时保留已验证的独立 commit status', async () => {
    ciRoutes({
      checks: [actionsCheck(12, 'success')],
      statuses: [{ id: 21, context: 'test', state: 'success' }],
    })
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 403,
      json: { message: '检查不可读取' },
    }))
    const result = await inspectPullRequest({ ...input, requiredChecks: ['verify', 'test'] })
    expect(result.ok && result.value.checks).toEqual({
      verify: { status: 'unavailable' },
      test: { status: 'success', commit_status: '21' },
    })
  })

  it.each([
    { name: 'head SHA 改变', sha: OTHER_SHA, state: 'open', merged: false, status: 200 },
    { name: '合并时检查不可读', sha: CI_SHA, state: 'closed', merged: true, status: 403 },
  ])('$name 时拒绝混合快照', async ({ sha, state, merged, status }) => {
    let changed = false
    routes.set(routeKey('GET', CI_PR_PATH), () => ({
      status: 200,
      json: changed ? { ...pullRequest(sha), state, merged } : pullRequest(),
    }))
    ciRoutes()
    routes.set(routeKey('GET', CHECKS_PATH), () => {
      changed = true
      return { status, json: checkRuns([checkRun(12, 'test', 'success')]) }
    })
    expect(await inspectPullRequest(input)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
  })

  it('拒绝不完整的 PR head SHA', async () => {
    routes.set(routeKey('GET', CI_PR_PATH), () => ({ status: 200, json: pullRequest('aaaaaaa') }))
    expect(await inspectPullRequest({ ...input, requiredChecks: [] })).toMatchObject({
      ok: false,
      error: { kind: 'PROTOCOL_ERROR' },
    })
  })

  it('Actions 终态绑定当前 PR 轮次，轮次漂移时丢弃该项证据', async () => {
    const check = actionsCheck(12, 'success')
    const workflow = actionsRun(2, 'success')
    let latestAttempt = 2
    ciRoutes({ checks: [check, checkRun(13, 'test', 'success')] })
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [workflow] },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(check, 2)] },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({
      status: 200,
      json: { ...workflow, run_attempt: latestAttempt },
    }))
    const actionInput = { ...input, requiredChecks: ['verify', 'test'] }
    const exact = await inspectPullRequest(actionInput)
    expect(exact.ok && exact.value.checks.verify).toEqual({
      status: 'success',
      check_run: '12',
    })
    latestAttempt = 3
    const changed = await inspectPullRequest(actionInput)
    expect(changed.ok && changed.value.checks).toEqual({
      verify: { status: 'stale' },
      test: { status: 'success', check_run: '13' },
    })
  })

  it('当前 Actions job 已完成且同轮次其他 job 运行中时报告该 job 的结论', async () => {
    const check = actionsCheck(12, 'success')
    const workflow = actionsRun(2, null)
    ciRoutes({ checks: [check] })
    routes.set(routeKey('GET', ACTIONS_LIST_PATH), () => ({
      status: 200,
      json: { total_count: 1, workflow_runs: [workflow] },
    }))
    routes.set(routeKey('GET', ACTIONS_JOBS_PATH), () => ({
      status: 200,
      json: { total_count: 1, jobs: [actionsJob(check, 2)] },
    }))
    routes.set(routeKey('GET', ACTIONS_RUN_PATH), () => ({ status: 200, json: workflow }))
    const result = await inspectPullRequest({ ...input, requiredChecks: ['verify'] })
    expect(result.ok && result.value.checks).toEqual({
      verify: { status: 'success', check_run: '12' },
    })
  })
})

// ──────────────────── #1-11 · ownerRepo 解析(验收 cleanup 复用)────────────────────

describe('ownerRepo —— 从远程 URL 解析 owner/repo(#1-11)', () => {
  it('https 带 .git 尾部', () => {
    const r = ownerRepo('https://github.com/jionpz/keel.git')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('jionpz/keel')
  })

  it('https 不带 .git', () => {
    const r = ownerRepo('https://github.com/jionpz/keel')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('jionpz/keel')
  })

  it('ssh 形式 git@github.com:owner/repo.git', () => {
    const r = ownerRepo('git@github.com:acme/widget.git')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('acme/widget')
  })

  it('无法解析 → error(不抛出,返回 Result)', () => {
    const r = ownerRepo('https://example.com/x/y')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })
})

describe('parseIssueUrl', () => {
  it('标准 Issue URL', () => {
    const r = parseIssueUrl('https://github.com/acme/widget/issues/42')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.remoteUrl).toBe('https://github.com/acme/widget.git')
    expect(r.value.number).toBe(42)
  })

  it('带尾部斜杠', () => {
    const r = parseIssueUrl('https://github.com/acme/widget/issues/7/')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.number).toBe(7)
  })

  it('非法 URL → WORKSPACE_ERROR', () => {
    const r = parseIssueUrl('https://github.com/acme/widget/pull/1')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })
})

describe('getIssue', () => {
  it('提取 label、排除 PR、body=null → 空串', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/5'), () => ({
      status: 200,
      json: {
        number: 5,
        title: 'Bug report',
        body: null,
        state: 'open',
        labels: [{ name: 'keel' }, { name: 'bug' }],
      },
    }))

    const r = await provider().getIssue(REMOTE, 5)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toEqual({
      number: 5,
      title: 'Bug report',
      body: '',
      labels: ['keel', 'bug'],
      state: 'open',
      closedAt: null,
      isPullRequest: false,
      openBlockers: null,
    })
  })

  it('存在 user.login / author_association / updated_at 时一并提取', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/25'), () => ({
      status: 200,
      json: {
        number: 25,
        title: 'Maintainer edit',
        body: 'updated body',
        state: 'open',
        user: { login: 'maintainer1' },
        author_association: 'OWNER',
        updated_at: '2026-12-04T10:00:00Z',
        labels: [],
      },
    }))

    const r = await provider().getIssue(REMOTE, 25)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value).toMatchObject({
      number: 25,
      author: 'maintainer1',
      authorAssociation: 'OWNER',
      updatedAt: '2026-12-04T10:00:00Z',
    })
  })

  it.each([
    {
      name: 'blocked_by > 0',
      summary: { blocked_by: 2, blocking: 0, total_blocked_by: 4, total_blocking: 0 },
      expected: 2,
    },
    {
      name: 'blocked_by === 0',
      summary: { blocked_by: 0, blocking: 1, total_blocked_by: 2, total_blocking: 1 },
      expected: 0,
    },
    { name: '字段缺失', summary: undefined, expected: null },
  ])('解析 issue_dependencies_summary（$name）', async ({ summary, expected }) => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/15'), () => ({
      status: 200,
      json: {
        number: 15,
        title: 'Blocked issue',
        body: '',
        state: 'open',
        labels: [{ name: 'keel' }],
        ...(summary === undefined ? {} : { issue_dependencies_summary: summary }),
      },
    }))

    const r = await provider().getIssue(REMOTE, 15)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.openBlockers).toBe(expected)
  })

  it.each(['invalid', {}, { blocked_by: -1 }, { blocked_by: 1.5 }, { blocked_by: '2' }])(
    'issue_dependencies_summary 畸形（%j）→ PROTOCOL_ERROR',
    async (badSummary) => {
      routes.set(routeKey('GET', '/repos/acme/widget/issues/16'), () => ({
        status: 200,
        json: {
          number: 16,
          title: 'Malformed summary',
          body: '',
          state: 'open',
          labels: [],
          issue_dependencies_summary: badSummary,
        },
      }))

      const r = await provider().getIssue(REMOTE, 16)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.kind).toBe('PROTOCOL_ERROR')
    },
  )

  it('closed issue 原样带出 closed_at —— 对账证据不本地编造', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/8'), () => ({
      status: 200,
      json: {
        number: 8,
        title: 'Closed',
        body: 'done',
        state: 'closed',
        closed_at: '2026-11-07T12:34:56Z',
        labels: [],
      },
    }))

    const r = await provider().getIssue(REMOTE, 8)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.state).toBe('closed')
    expect(r.value.closedAt).toBe('2026-11-07T12:34:56Z')
  })

  it('含 pull_request 字段 → isPullRequest=true', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/9'), () => ({
      status: 200,
      json: {
        number: 9,
        title: 'PR disguised',
        body: 'x',
        state: 'open',
        labels: [],
        pull_request: { url: 'https://api.github.com/repos/acme/widget/pulls/9' },
      },
    }))

    const r = await provider().getIssue(REMOTE, 9)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.isPullRequest).toBe(true)
  })

  it('404 → NOT_FOUND', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/99'), () => ({
      status: 404,
      json: { message: 'Not Found' },
    }))

    const r = await provider().getIssue(REMOTE, 99)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('NOT_FOUND')
  })
})

// ──────────────────── GHES host（issue #69）────────────────────

describe('GHES host 解析', () => {
  it('https GHES remote → owner/repo', () => {
    const r = ownerRepo('https://github.example.com/acme/widget.git')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('acme/widget')
  })

  it('ssh SCP-like GHES remote → owner/repo', () => {
    const r = ownerRepo('git@github.example.com:acme/widget.git')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('acme/widget')
  })

  it('ssh:// GHES remote → owner/repo', () => {
    const r = ownerRepo('ssh://git@github.example.com/acme/widget')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('acme/widget')
  })

  it('http GHES remote 也接受', () => {
    const r = ownerRepo('http://github.corp.example/acme/widget')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toBe('acme/widget')
  })

  it('parseRemoteUrl 保留 host 并归一化 remoteUrl', () => {
    const r = parseRemoteUrl('git@github.example.com:acme/widget.git')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.host).toBe('github.example.com')
    expect(r.value.remoteUrl).toBe('https://github.example.com/acme/widget.git')
  })

  it('parseIssueUrl 保留 GHES host', () => {
    const r = parseIssueUrl('https://github.example.com/acme/widget/issues/7/')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.remoteUrl).toBe('https://github.example.com/acme/widget.git')
    expect(r.value.number).toBe(7)
  })

  it('apiRootForHost: 公网与 GHES', () => {
    expect(apiRootForHost('github.com')).toBe('https://api.github.com')
    expect(apiRootForHost('GitHub.com')).toBe('https://api.github.com')
    expect(apiRootForHost('github.example.com')).toBe('https://github.example.com/api/v3')
  })

  it('非 github.* host 仍拒绝', () => {
    expect(ownerRepo('https://gitlab.com/a/b.git').ok).toBe(false)
    expect(parseIssueUrl('https://gitlab.com/a/b/issues/1').ok).toBe(false)
  })

  it('host 白名单:github.com / github.* 接受,github.com.* 排除', () => {
    expect(isGitHubHost('github.com')).toBe(true)
    expect(isGitHubHost('GitHub.com')).toBe(true)
    expect(isGitHubHost('github.example.com')).toBe(true)
    expect(isGitHubHost('github.corp.example')).toBe(true)
    expect(isGitHubHost('github.com.evil.com')).toBe(false)
    expect(isGitHubHost('ghe.corp.example')).toBe(false)
    expect(ownerRepo('https://github.com.evil.com/acme/widget.git').ok).toBe(false)
  })
})

describe('parseRemoteUrl 归一与拒绝路径', () => {
  it('尾斜杠与 .git 一起剥离', () => {
    const r = parseRemoteUrl('https://github.com/acme/widget.git/')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.repo).toBe('widget')
  })

  it('.git 只剥离一次', () => {
    const r = parseRemoteUrl('https://github.com/acme/widget.git.git')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.repo).toBe('widget.git')
  })

  it('path 必须恰好两段:单段拒绝', () => {
    expect(parseRemoteUrl('https://github.com/acme').ok).toBe(false)
  })

  it('path 必须恰好两段:三段拒绝', () => {
    expect(parseRemoteUrl('https://github.com/acme/widget/extra').ok).toBe(false)
  })

  it('repo 为 `..` 拒绝(路径穿越)', () => {
    const r = parseRemoteUrl('git@github.com:acme/..')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })

  it('owner 为 `..` 拒绝(路径穿越)', () => {
    expect(parseRemoteUrl('git@github.com:../widget').ok).toBe(false)
    expect(parseRemoteUrl('https://github.com/../widget').ok).toBe(false)
  })

  it('file:// 等本地路径拒绝', () => {
    const r = parseRemoteUrl('file:///tmp/repo')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })

  it('host 统一小写', () => {
    const r = parseRemoteUrl('https://GitHub.COM/acme/widget.git')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.host).toBe('github.com')
      expect(r.value.remoteUrl).toBe('https://github.com/acme/widget.git')
    }
  })
})

describe('Issue 读取限流', () => {
  const issues = '/repos/acme/widget/issues'
  const issue = { number: 1, title: '测试', body: '', state: 'open', labels: [] }
  const start = Date.UTC(2026, 0, 10)

  it.each<{ status: number; headers: Record<string, string>; seconds: number }>([
    {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(start / 1000 + 60) },
      seconds: 60,
    },
    { status: 429, headers: { 'retry-after': '12' }, seconds: 12 },
    {
      status: 403,
      headers: { 'retry-after': new Date(start + 23_000).toUTCString() },
      seconds: 23,
    },
    { status: 429, headers: {}, seconds: 60 },
    { status: 429, headers: { 'retry-after': 'invalid' }, seconds: 60 },
    {
      status: 403,
      headers: {
        'retry-after': '12',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(start / 1000 + 30),
      },
      seconds: 30,
    },
  ])(
    'HTTP $status 限流持续 $seconds 秒，截止前同仓列表和明细不再发网',
    async ({ status, headers, seconds }) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        const gh = provider()
        const list = vi.fn<Handler>(() => ({ status, headers, json: {} }))
        const detail = vi.fn<Handler>(() => ({ status: 200, json: issue }))
        routes.set(routeKey('GET', `${issues}?`), list)
        routes.set(routeKey('GET', `${issues}/1`), detail)
        expect(await gh.listOpenIssues(REMOTE, 'keel')).toMatchObject({
          ok: false,
          error: { kind: 'HARNESS_UNAVAILABLE' },
        })
        clock.mockReturnValue(start + seconds * 1000 - 1)
        expect(await gh.listOpenIssues(REMOTE, 'keel')).toMatchObject({
          ok: false,
          error: { retryable: true },
        })
        expect(await gh.getIssue(REMOTE, 1)).toMatchObject({
          ok: false,
          error: { kind: 'HARNESS_UNAVAILABLE' },
        })
        expect(list).toHaveBeenCalledTimes(1)
        expect(detail).not.toHaveBeenCalled()
        clock.mockReturnValue(start + seconds * 1000)
        expect((await gh.getIssue(REMOTE, 1)).ok).toBe(true)
        expect(detail).toHaveBeenCalledTimes(1)
      } finally {
        clock.mockRestore()
      }
    },
  )

  it('同一主机和凭据共享 Issue 读取窗口，其他主机和轮换后的凭据独立', async () => {
    let token = 'fixture-first'
    const gh = new GitHubProvider({
      apiRoot: baseUrl,
      tokenResolver: async () => token,
      fetchFn: (input, init) => http.fetch(input, init),
    })
    routes.set(routeKey('GET', issues), () => ({
      status: 429,
      headers: { 'retry-after': '60' },
      json: {},
    }))
    const sibling = vi.fn<Handler>(() => ({ status: 200, json: issue }))
    routes.set(routeKey('GET', '/repos/acme/other/issues/1'), sibling)
    expect((await gh.getIssue(REMOTE, 1)).ok).toBe(false)
    expect((await gh.getIssue('https://github.com/acme/other.git', 1)).ok).toBe(false)
    expect(sibling).not.toHaveBeenCalled()
    expect((await gh.getIssue('https://github.example.org/acme/other.git', 1)).ok).toBe(true)
    token = 'fixture-second'
    expect(await gh.refreshHostCredential('github.com')).toBe(true)
    expect((await gh.getIssue('https://github.com/acme/other.git', 1)).ok).toBe(true)
    expect(sibling).toHaveBeenCalledTimes(2)
  })

  it('迟到的短限流回执保留并发请求已记录的较晚恢复时间', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      let finishShort: (response: Response) => void = () => {
        throw new Error('短请求尚未到达')
      }
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finishShort = resolve
            }),
        )
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { 'retry-after': '60' } }),
        )
        .mockImplementation(async () => Response.json(issue))
      const gh = provider({ fetchFn })
      const shortRead = gh.getIssue(REMOTE, 1)
      expect((await gh.getIssue(REMOTE, 2)).ok).toBe(false)
      finishShort(new Response(null, { status: 429, headers: { 'retry-after': '10' } }))
      expect((await shortRead).ok).toBe(false)
      clock.mockReturnValue(start + 11_000)
      expect((await gh.getIssue(REMOTE, 1)).ok).toBe(false)
      expect(fetchFn).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(start + 60_000)
      expect((await gh.getIssue(REMOTE, 1)).ok).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it.each([403, 503])('普通 HTTP %i 不建立限流窗口', async (status) => {
    const gh = provider()
    const response = vi
      .fn<Handler>()
      .mockReturnValueOnce({ status, json: {} })
      .mockReturnValue({ status: 200, json: issue })
    routes.set(routeKey('GET', `${issues}/1`), response)
    expect((await gh.getIssue(REMOTE, 1)).ok).toBe(false)
    expect((await gh.getIssue(REMOTE, 1)).ok).toBe(true)
    expect(response).toHaveBeenCalledTimes(2)
  })
})

describe('listOpenIssues —— poller 的扫描入口', () => {
  /** issues API 的列表元素形状；extra 用来模拟 PR / 跨页重复 */
  function listed(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      number: n,
      title: `issue ${n}`,
      state: 'open',
      labels: [{ name: 'keel' }],
      ...extra,
    }
  }

  function parsedRemote(remoteUrl: string) {
    const r = parseRemoteUrl(remoteUrl)
    if (!r.ok) throw new Error(`parseRemoteUrl 失败:${remoteUrl}`)
    return r.value
  }

  it('过滤 pull_request、保留 label 与状态', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), () => ({
      status: 200,
      json: [
        listed(1, { labels: [{ name: 'keel' }, { name: 'bug' }] }),
        listed(2, { pull_request: { url: 'https://api.github.com/repos/acme/widget/pulls/2' } }),
      ],
    }))

    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.truncated).toBe(false)
    expect(r.value.issues).toEqual([
      {
        number: 1,
        title: 'issue 1',
        state: 'open',
        isPullRequest: false,
        labels: ['keel', 'bug'],
        openBlockers: null,
      },
    ])
  })

  it('提取列表元素的 issue_dependencies_summary.blocked_by；畸形报 PROTOCOL_ERROR', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), () => ({
      status: 200,
      json: [
        listed(1, {
          issue_dependencies_summary: { blocked_by: 3, blocking: 0, total_blocked_by: 3 },
        }),
        listed(2, {
          issue_dependencies_summary: { blocked_by: 0, blocking: 1, total_blocked_by: 1 },
        }),
        listed(3),
      ],
    }))

    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.issues.map((i) => [i.number, i.openBlockers])).toEqual([
      [1, 3],
      [2, 0],
      [3, null],
    ])

    for (const bad of ['bad', {}, { blocked_by: -1 }, { blocked_by: '1' }]) {
      routes.set(routeKey('GET', '/repos/acme/widget/issues?'), () => ({
        status: 200,
        json: [listed(4, { issue_dependencies_summary: bad })],
      }))
      const malformed = await provider().listOpenIssues(REMOTE, 'keel')
      expect(malformed.ok).toBe(false)
      if (!malformed.ok) expect(malformed.error.kind).toBe('PROTOCOL_ERROR')
    }
  })

  it('分页拼接两页，并按 number 丢弃跨页重复', async () => {
    const requests: string[] = []
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), (req) => {
      requests.push(req.url)
      const page = new URL(`http://x${req.url}`).searchParams.get('page')
      if (page === '1') {
        return {
          status: 200,
          json: Array.from({ length: 100 }, (_, i) => listed(i + 1)),
        }
      }
      // 第二页:一条与第一页重复 + 两条新的；不足 100 即停
      return { status: 200, json: [listed(2), listed(101), listed(102)] }
    })

    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.issues).toHaveLength(102)
    expect(r.value.issues.map((i) => i.number)).toContain(101)
    expect(new Set(r.value.issues.map((i) => i.number)).size).toBe(102)
    expect(requests).toHaveLength(2)
    expect(requests[0]).toContain('per_page=100')
    expect(requests[1]).toContain('page=2')
  })

  it('触到 maxPages 上限且最后一页是满页 → truncated:true（不静默截断）', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), (req) => {
      const page = Number(new URL(`http://x${req.url}`).searchParams.get('page'))
      return {
        status: 200,
        json: Array.from({ length: 100 }, (_, i) => listed((page - 1) * 100 + i + 1)),
      }
    })

    const r = await provider().listOpenIssues(REMOTE, 'keel', { maxPages: 2 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.issues).toHaveLength(200)
    expect(r.value.truncated).toBe(true)
  })

  it('startPage 与 Link rel=next 支持从后续窗口续扫且不漏单 (#512)', async () => {
    const pages: number[] = []
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), (req) => {
      const page = Number(new URL(`http://x${req.url}`).searchParams.get('page'))
      pages.push(page)
      if (page === 3) {
        return {
          status: 200,
          json: Array.from({ length: 50 }, (_, i) => listed(200 + i + 1)),
          headers: { Link: '<next>; rel="next"' },
        }
      }
      if (page === 4) {
        return {
          status: 200,
          json: [listed(251), listed(252)],
        }
      }
      return { status: 200, json: [] }
    })

    const r = await provider().listOpenIssues(REMOTE, 'keel', { startPage: 3, maxPages: 2 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(pages).toEqual([3, 4])
    expect(r.value.truncated).toBe(false)
    expect(r.value.issues.map((i) => i.number)).toContain(252)
  })

  it('label 含空格 / 斜杠 / 中文时 query 正确编码', async () => {
    let requested: string | undefined
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), (req) => {
      requested = req.url
      return { status: 200, json: [] }
    })

    const label = '需 review/评审'
    const r = await provider().listOpenIssues(REMOTE, label)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.issues).toEqual([])
    expect(requested).toBeDefined()
    const params = new URL(`http://x${requested}`).searchParams
    expect(params.get('labels')).toBe(label)
    expect(params.get('state')).toBe('open')
    expect(params.get('sort')).toBe('created')
    expect(params.get('direction')).toBe('asc')
  })

  it('listOpenIssues 显式按创建时间升序（sort=created&direction=asc）避免老单被压在队尾', async () => {
    let requested: string | undefined
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), (req) => {
      requested = req.url
      return { status: 200, json: [] }
    })

    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(true)
    expect(requested).toBeDefined()
    const params = new URL(`http://x${requested}`).searchParams
    expect(params.get('sort')).toBe('created')
    expect(params.get('direction')).toBe('asc')
  })

  it('空 label 拒绝且不发请求 —— 空 labels 会列出全部 open issue', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const r = await provider().listOpenIssues(REMOTE, '   ')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('非 GitHub host 拒绝', async () => {
    const r = await provider().listOpenIssues('https://gitlab.com/acme/widget.git', 'keel')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
  })

  it('响应不是数组 → PROTOCOL_ERROR', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), () => ({
      status: 200,
      json: { message: 'unexpected' },
    }))
    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('PROTOCOL_ERROR')
  })

  it('列表元素形状不对 → PROTOCOL_ERROR（不静默跳过）', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues?'), () => ({
      status: 200,
      json: [{ number: '1' }],
    }))
    const r = await provider().listOpenIssues(REMOTE, 'keel')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('PROTOCOL_ERROR')
  })

  it('issueUrlFor 归一化 https / ssh / GHES remote', () => {
    expect(issueUrlFor(parsedRemote('https://github.com/acme/widget.git'), 3)).toBe(
      'https://github.com/acme/widget/issues/3',
    )
    expect(issueUrlFor(parsedRemote('git@github.com:acme/widget.git'), 7)).toBe(
      'https://github.com/acme/widget/issues/7',
    )
    expect(issueUrlFor(parsedRemote('ssh://git@github.example.com/acme/widget'), 9)).toBe(
      'https://github.example.com/acme/widget/issues/9',
    )
  })
})

describe('API root 按 host 推导', () => {
  const saved = process.env.KEEL_GITHUB_API_ROOT

  afterEach(() => {
    if (saved === undefined) delete process.env.KEEL_GITHUB_API_ROOT
    else process.env.KEEL_GITHUB_API_ROOT = saved
    vi.restoreAllMocks()
  })

  const issueJson = JSON.stringify({
    number: 1,
    title: 't',
    body: '',
    labels: [],
    state: 'open',
  })

  it('未设环境变量: GHES host → https://<host>/api/v3', async () => {
    delete process.env.KEEL_GITHUB_API_ROOT
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(issueJson, { status: 200 }))

    const p = new GitHubProvider({ token: 't' })
    const r = await p.getIssue('https://github.example.com/acme/widget.git', 1)
    expect(r.ok).toBe(true)
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://github.example.com/api/v3/repos/acme/widget/issues/1',
    )
  })

  it('KEEL_GITHUB_API_ROOT 覆盖 host 推导', async () => {
    process.env.KEEL_GITHUB_API_ROOT = 'https://gateway.example/api/v3/'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(issueJson, { status: 200 }))

    const p = new GitHubProvider({ token: 't' })
    const r = await p.getIssue('https://github.example.com/acme/widget.git', 1)
    expect(r.ok).toBe(true)
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://gateway.example/api/v3/repos/acme/widget/issues/1',
    )
  })

  it('空白 KEEL_GITHUB_API_ROOT → WORKSPACE_ERROR 且不发请求', async () => {
    process.env.KEEL_GITHUB_API_ROOT = '   '
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const p = new GitHubProvider({ token: 't' })
    const r = await p.getIssue('https://github.com/acme/widget.git', 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('github.com 缺省仍打 api.github.com', async () => {
    delete process.env.KEEL_GITHUB_API_ROOT
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(issueJson, { status: 200 }))

    const p = new GitHubProvider({ token: 't' })
    const r = await p.getIssue('https://github.com/acme/widget.git', 1)
    expect(r.ok).toBe(true)
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://api.github.com/repos/acme/widget/issues/1',
    )
  })

  it('opts.apiRoot 优先级高于 KEEL_GITHUB_API_ROOT', async () => {
    process.env.KEEL_GITHUB_API_ROOT = 'https://env.example/api/v3'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(issueJson, { status: 200 }))

    const p = new GitHubProvider({ apiRoot: 'https://explicit.example/api/v3', token: 't' })
    const r = await p.getIssue('https://github.example.com/acme/widget.git', 1)
    expect(r.ok).toBe(true)
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://explicit.example/api/v3/repos/acme/widget/issues/1',
    )
  })

  it('空白 opts.apiRoot → WORKSPACE_ERROR 且不发请求', async () => {
    delete process.env.KEEL_GITHUB_API_ROOT
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const p = new GitHubProvider({ apiRoot: '   ', token: 't' })
    const r = await p.getIssue('https://github.com/acme/widget.git', 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('非 http(s) 的 opts.apiRoot → WORKSPACE_ERROR 且不发请求', async () => {
    delete process.env.KEEL_GITHUB_API_ROOT
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const p = new GitHubProvider({ apiRoot: 'ftp://gateway.example', token: 't' })
    const r = await p.getIssue('https://github.com/acme/widget.git', 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('非 http(s) 的 KEEL_GITHUB_API_ROOT → WORKSPACE_ERROR 且不发请求', async () => {
    process.env.KEEL_GITHUB_API_ROOT = 'ftp://gateway.example/api/v3'
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const p = new GitHubProvider({ token: 't' })
    const r = await p.getIssue('https://github.example.com/acme/widget.git', 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('WORKSPACE_ERROR')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('mergePullRequest / updatePullRequestBranch / deleteBranch / mergeableState', () => {
  const SHA = 'a'.repeat(40)
  const MERGE_SHA = 'c'.repeat(40)
  const PR_PATH = '/repos/acme/widget/pulls/7'

  it('getPullRequest 带出 mergeable_state', async () => {
    routes.set(routeKey('GET', PR_PATH), () => ({
      status: 200,
      json: {
        number: 7,
        html_url: 'https://github.com/acme/widget/pull/7',
        state: 'open',
        merged: false,
        mergeable_state: 'behind',
        head: { ref: 'ai/t4', sha: SHA },
        base: { ref: 'main' },
      },
    }))

    const r = await provider().getPullRequest({ repoId: 'r1', remoteUrl: REMOTE, number: 7 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.mergeableState).toBe('behind')
    expect(r.value.headBranch).toBe('ai/t4')
    expect(r.value.baseBranch).toBe('main')
  })

  it('mergePullRequest 200 成功、409/405 冲突与 500 瞬时错误映射', async () => {
    routes.set(routeKey('PUT', `${PR_PATH}/merge`), (_req, body) => {
      expect(body).toEqual({ sha: SHA, merge_method: 'squash' })
      return {
        status: 200,
        json: { merged: true, sha: MERGE_SHA, message: 'Pull Request successfully merged' },
      }
    })
    const okRes = await provider().mergePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
      mergeMethod: 'squash',
    })
    expect(okRes).toEqual({
      ok: true,
      value: { merged: true, sha: MERGE_SHA, message: 'Pull Request successfully merged' },
    })

    routes.set(routeKey('PUT', `${PR_PATH}/merge`), () => ({
      status: 409,
      json: { message: 'Head branch was modified. Review and try the merge again.' },
    }))
    const conflict = await provider().mergePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
      mergeMethod: 'squash',
    })
    expect(conflict.ok).toBe(false)
    if (conflict.ok) return
    expect(conflict.error.kind).toBe('CONFLICT')

    routes.set(routeKey('PUT', `${PR_PATH}/merge`), () => ({
      status: 405,
      json: { message: 'Pull Request is not mergeable because branch is behind' },
    }))
    const behind = await provider().mergePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
      mergeMethod: 'rebase',
    })
    expect(behind.ok).toBe(false)
    if (behind.ok) return
    expect(behind.error.kind).toBe('CONFLICT')

    routes.set(routeKey('PUT', `${PR_PATH}/merge`), () => ({
      status: 500,
      json: { message: 'Internal error' },
    }))
    const unavailable = await provider().mergePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
      mergeMethod: 'merge',
    })
    expect(unavailable.ok).toBe(false)
    if (unavailable.ok) return
    expect(unavailable.error.kind).toBe('HARNESS_UNAVAILABLE')
  })

  it('updatePullRequestBranch 202 成功与 422 冲突映射', async () => {
    routes.set(routeKey('PUT', `${PR_PATH}/update-branch`), (_req, body) => {
      expect(body).toEqual({ expected_head_sha: SHA })
      return { status: 202, json: { message: 'Updating pull request branch.' } }
    })
    const okRes = await provider().updatePullRequestBranch({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
    })
    expect(okRes).toEqual({
      ok: true,
      value: { updated: true, message: 'Updating pull request branch.' },
    })

    routes.set(routeKey('PUT', `${PR_PATH}/update-branch`), () => ({
      status: 422,
      json: { message: 'merge conflict between base and head' },
    }))
    const conflict = await provider().updatePullRequestBranch({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
      expectedHeadSha: SHA,
    })
    expect(conflict.ok).toBe(false)
    if (conflict.ok) return
    expect(conflict.error.kind).toBe('CONFLICT')
  })

  it('deleteBranch 只允许 ai/* 分支且对 404 幂等', async () => {
    const forbidden = await provider().deleteBranch({
      repoId: 'r1',
      remoteUrl: REMOTE,
      branch: 'main',
    })
    expect(forbidden.ok).toBe(false)
    if (forbidden.ok) return
    expect(forbidden.error.kind).toBe('PERMISSION_DENIED')

    routes.set(routeKey('DELETE', '/repos/acme/widget/git/refs/heads/ai/ticket-7'), () => ({
      status: 204,
      json: null,
    }))
    const deleted = await provider().deleteBranch({
      repoId: 'r1',
      remoteUrl: REMOTE,
      branch: 'ai/ticket-7',
    })
    expect(deleted).toEqual({ ok: true, value: true })

    routes.set(routeKey('DELETE', '/repos/acme/widget/git/refs/heads/ai/ticket-7'), () => ({
      status: 404,
      json: { message: 'Reference does not exist' },
    }))
    const alreadyGone = await provider().deleteBranch({
      repoId: 'r1',
      remoteUrl: REMOTE,
      branch: 'ai/ticket-7',
    })
    expect(alreadyGone).toEqual({ ok: true, value: false })
  })

  it('listPullRequestFiles 返回改动文件及改名前 previousFilename 并支持分页', async () => {
    routes.set(routeKey('GET', `${PR_PATH}/files?per_page=100&page=1`), () => ({
      status: 200,
      json: [
        { filename: 'src/public/helper.ts', previous_filename: 'src/auth/secret.ts' },
        { filename: 'src/normal.ts' },
      ],
    }))
    const files = await provider().listPullRequestFiles({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 7,
    })
    expect(files).toEqual({
      ok: true,
      value: [
        { filename: 'src/public/helper.ts', previousFilename: 'src/auth/secret.ts' },
        { filename: 'src/normal.ts', previousFilename: null },
      ],
    })
  })

  it('closePullRequest 幂等关闭远端 PR 并处理 422 冲突', async () => {
    routes.set(routeKey('PATCH', PR_PATH), () => ({
      status: 200,
      json: { number: 7, state: 'closed' },
    }))
    const closed = await provider().closePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
    })
    expect(closed).toEqual({ ok: true, value: true })

    routes.set(routeKey('PATCH', PR_PATH), () => ({
      status: 422,
      json: { message: 'Validation Failed' },
    }))
    const failed = await provider().closePullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      prNumber: 7,
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.kind).toBe('CONFLICT')
    }
  })

  it('listIssuesForReconciliation 支持全态分页扫描、PR 过滤、truncated 判定与时间字段保留', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `issue-${i + 1}`,
      state: i % 2 === 0 ? 'open' : 'closed',
      labels: i % 3 === 0 ? [{ name: 'keel' }] : [],
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-02T00:00:00.000Z',
      closed_at: i % 2 === 1 ? '2026-10-02T00:00:00.000Z' : null,
      ...(i === 50 ? { pull_request: { url: 'https://example.com/pr/51' } } : {}),
    }))
    const page2 = [
      {
        number: 100, // 跨页重复去重
        title: 'dup-100',
        state: 'closed',
        labels: [{ name: 'keel' }],
      },
      {
        number: 101,
        title: 'late-closed',
        state: 'closed',
        labels: [],
        created_at: '2026-10-03T00:00:00.000Z',
        updated_at: '2026-10-04T00:00:00.000Z',
        closed_at: '2026-10-04T00:00:00.000Z',
      },
    ]

    routes.set(
      routeKey(
        'GET',
        '/repos/acme/widget/issues?state=all&sort=created&direction=asc&per_page=100&page=1',
      ),
      () => ({ status: 200, json: page1 }),
    )
    routes.set(
      routeKey(
        'GET',
        '/repos/acme/widget/issues?state=all&sort=created&direction=asc&per_page=100&page=2',
      ),
      () => ({ status: 200, json: page2 }),
    )

    const full = await provider().listIssuesForReconciliation(REMOTE, { maxPages: 3 })
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.value.pagesScanned).toBe(2)
      expect(full.value.truncated).toBe(false)
      expect(full.value.issues).toHaveLength(100) // 101 含 1 PR
      expect(full.value.issues[0]?.createdAt).toBe('2026-10-01T00:00:00.000Z')
      expect(full.value.issues.at(-1)).toMatchObject({
        number: 101,
        state: 'closed',
        closedAt: '2026-10-04T00:00:00.000Z',
      })
    }

    const capped = await provider().listIssuesForReconciliation(REMOTE, { maxPages: 1 })
    expect(capped.ok).toBe(true)
    if (capped.ok) {
      expect(capped.value.pagesScanned).toBe(1)
      expect(capped.value.truncated).toBe(true)
    }
  })

  it('listIssueLifecycleEvents 返回标签增删与关闭重开事件并诚实暴露截断或错误', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/issues/15/events?per_page=100&page=1'), () => ({
      status: 200,
      json: [
        {
          id: 1,
          event: 'labeled',
          label: { name: 'keel' },
          created_at: '2026-10-02T01:00:00.000Z',
        },
        {
          id: 2,
          event: 'unlabeled',
          label: { name: 'keel' },
          created_at: '2026-10-03T01:00:00.000Z',
        },
        { id: 3, event: 'closed', created_at: '2026-10-04T01:00:00.000Z' },
        { id: 4, event: 'reopened', created_at: '2026-10-05T01:00:00.000Z' },
      ],
    }))

    const evs = await provider().listIssueLifecycleEvents(REMOTE, 15)
    expect(evs.ok).toBe(true)
    if (evs.ok) {
      expect(evs.value.truncated).toBe(false)
      expect(evs.value.pagesScanned).toBe(1)
      expect(evs.value.events).toHaveLength(4)
      expect(evs.value.events[0]).toEqual({
        id: 1,
        event: 'labeled',
        labelName: 'keel',
        createdAt: '2026-10-02T01:00:00.000Z',
      })
    }

    routes.set(routeKey('GET', '/repos/acme/widget/issues/16/events?per_page=100&page=1'), () => ({
      status: 503,
      json: { message: 'Service Unavailable' },
    }))
    const errRes = await provider().listIssueLifecycleEvents(REMOTE, 16)
    expect(errRes.ok).toBe(false)
  })
})

describe('#592 外部失败保留真实 operationalFact', () => {
  function providerWith(token = 'ghp_secretToken1234567890abcdef') {
    return new GitHubProvider({
      apiRoot: baseUrl,
      fetchFn: (input, init) => http.fetch(input, init),
      token,
    })
  }

  it('区分 401/403 权限拒绝、403/429 限流（含 retryNotBeforeMs）、404、409、422 与 5xx，并严格脱敏 secret', async () => {
    routes.set(routeKey('GET', '/repos/acme/widget/pulls/11'), () => ({
      status: 401,
      json: { message: 'Bad credentials for ghp_secretToken1234567890abcdef' },
    }))
    const r401 = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 11,
    })
    expect(r401.ok).toBe(false)
    if (!r401.ok) {
      expect(r401.error.kind).toBe('AUTH_FAILED')
      expect(r401.error.operationalFact).toMatchObject({
        provider: 'github',
        category: 'auth_denied',
        httpStatus: 401,
        method: 'GET',
        remoteEffectUnknown: false,
      })
      expect(r401.error.detail).not.toContain('ghp_secretToken')
    }

    routes.set(routeKey('GET', '/repos/acme/widget/pulls/12'), () => ({
      status: 403,
      json: { message: 'Resource not accessible by integration' },
    }))
    const r403Auth = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 12,
    })
    expect(r403Auth.ok).toBe(false)
    if (!r403Auth.ok) {
      expect(r403Auth.error.kind).toBe('AUTH_FAILED')
      expect(r403Auth.error.rateLimit).toBeUndefined()
      expect(r403Auth.error.operationalFact?.category).toBe('auth_denied')
      expect(r403Auth.error.operationalFact?.httpStatus).toBe(403)
    }

    routes.set(routeKey('GET', '/repos/acme/widget/pulls/13'), () => ({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
      json: { message: 'API rate limit exceeded' },
    }))
    const r403Limit = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 13,
    })
    expect(r403Limit.ok).toBe(false)
    if (!r403Limit.ok) {
      expect(r403Limit.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(r403Limit.error.operationalFact?.category).toBe('rate_limited')
      expect(r403Limit.error.operationalFact?.httpStatus).toBe(403)
      expect(r403Limit.error.operationalFact?.retryNotBeforeMs).toBe(1800000000 * 1000)
    }

    routes.set(routeKey('GET', '/repos/acme/widget/pulls/14'), () => ({
      status: 429,
      headers: { 'retry-after': '90' },
      json: { message: 'Too Many Requests' },
    }))
    const r429 = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 14,
    })
    expect(r429.ok).toBe(false)
    if (!r429.ok) {
      expect(r429.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(r429.error.operationalFact?.category).toBe('rate_limited')
      expect(r429.error.operationalFact?.httpStatus).toBe(429)
      expect(r429.error.operationalFact?.retryNotBeforeMs).toEqual(expect.any(Number))
    }

    routes.set(routeKey('GET', '/repos/acme/widget/pulls/15'), () => ({
      status: 404,
      json: { message: 'Not Found' },
    }))
    const r404 = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 15,
    })
    expect(r404.ok).toBe(false)
    if (!r404.ok) {
      expect(r404.error.kind).toBe('NOT_FOUND')
      expect(r404.error.operationalFact?.category).toBe('resource_not_found_or_hidden')
    }

    routes.set(routeKey('GET', '/repos/acme/widget/pulls/16'), () => ({
      status: 503,
      json: { message: 'Service Unavailable' },
    }))
    const r503 = await providerWith().getPullRequest({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 16,
    })
    expect(r503.ok).toBe(false)
    if (!r503.ok) {
      expect(r503.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(r503.error.operationalFact?.category).toBe('transient_unavailable')
    }
  })

  it('区分写接口 409 冲突、422 参数校验、网络断开（远端未知）、本地发送前拒签及 Merge Queue 不可查事实', async () => {
    const sha = 'a'.repeat(40)
    routes.set(routeKey('GET', '/repos/acme/widget/pulls?'), () => ({ status: 200, json: [] }))
    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), () => ({
      status: 409,
      json: { message: 'Head sha race conflict' },
    }))
    const conflictPr = await providerWith().createPullRequest(
      {
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/t-409',
        expectedHeadSha: sha,
        title: 'fix: test',
        body: 'body',
      },
      { checkCurrentAuthority: async () => ok(undefined) },
    )
    expect(conflictPr.ok).toBe(false)
    if (!conflictPr.ok) {
      expect(conflictPr.error.kind).toBe('CONFLICT')
      expect(conflictPr.error.operationalFact).toMatchObject({
        category: 'conflict_or_rule_change',
        httpStatus: 409,
        method: 'POST',
      })
    }

    routes.set(routeKey('POST', '/repos/acme/widget/pulls'), () => ({
      status: 422,
      json: { message: 'Validation Failed: No commits between main and ai/t-422' },
    }))
    const schemaPr = await providerWith().createPullRequest(
      {
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/t-422',
        expectedHeadSha: sha,
        title: 'fix: test',
        body: 'body',
      },
      { checkCurrentAuthority: async () => ok(undefined) },
    )
    expect(schemaPr.ok).toBe(false)
    if (!schemaPr.ok) {
      expect(schemaPr.error.kind).toBe('SCHEMA_VIOLATION')
      expect(schemaPr.error.operationalFact?.category).toBe('validation_rejected')
      expect(schemaPr.error.operationalFact?.httpStatus).toBe(422)
    }

    const netProvider = new GitHubProvider({
      apiRoot: baseUrl,
      token: 'ghp_secretToken1234567890abcdef',
      fetchFn: async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          throw new Error('socket hang up ghp_secretToken1234567890abcdef')
        }
        return http.fetch(input, init)
      },
    })
    const lostPost = await netProvider.createPullRequest(
      {
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/t-net',
        expectedHeadSha: sha,
        title: 'fix: net',
        body: 'body',
      },
      { checkCurrentAuthority: async () => ok(undefined) },
    )
    expect(lostPost.ok).toBe(false)
    if (!lostPost.ok) {
      expect(lostPost.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(lostPost.error.operationalFact).toMatchObject({
        category: 'transport_ambiguous',
        method: 'POST',
        remoteEffectUnknown: true,
      })
      expect(lostPost.error.detail).not.toContain('ghp_secretToken')
    }

    const deniedDispatch = await providerWith().createPullRequest(
      {
        repoId: 'r1',
        remoteUrl: REMOTE,
        baseBranch: 'main',
        headBranch: 'ai/t-deny',
        expectedHeadSha: sha,
        title: 'fix: deny',
        body: 'body',
      },
      {
        checkCurrentAuthority: async () => ({
          ok: false,
          error: { kind: 'CONFLICT', detail: 'synthetic revoked authority', retryable: false },
        }),
      },
    )
    expect(deniedDispatch.ok).toBe(false)
    if (!deniedDispatch.ok) {
      expect(deniedDispatch.error.kind).toBe('PR_DISPATCH_DENIED')
      expect(deniedDispatch.error.operationalFact?.category).toBe('dispatch_denied_before_send')
      expect(deniedDispatch.error.operationalFact?.remoteEffectUnknown).toBe(false)
    }

    const mqProvider = new GitHubProvider({
      token: 'ghp_secretToken1234567890abcdef',
      fetchFn: async () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1800000000',
          },
        }),
    })
    let mqFact: unknown
    const mq = await mqProvider.readPullRequestMergeQueue({
      repoId: 'r1',
      remoteUrl: REMOTE,
      number: 19,
      onUnavailableFact: (fact) => {
        mqFact = fact
      },
    })
    expect(mq.ok).toBe(true)
    if (mq.ok && mq.value.state === 'unavailable') {
      expect(mq.value.reason).toBe('rate_limited')
    }
    expect(mqFact).toMatchObject({
      category: 'rate_limited',
      httpStatus: 403,
      method: 'POST',
    })
  })

  it.each([false, true])(
    '原生入队及出队精确绑定仓/PR/base/head；企业端点显式启用=%s',
    async (enterprise) => {
      const authority = 'github.enterprise.example'
      const remote = enterprise ? `https://${authority}/acme/widget.git` : REMOTE
      vi.stubEnv('KEEL_GHES_MERGE_QUEUE_HOSTS', enterprise ? authority : '')
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      const headSha = '1'.repeat(40)
      const calls: Array<{ body: { query: string; variables: Record<string, unknown> } }> = []
      let mode: 'enqueue' | 'already_queued' | 'head_mismatch' | 'partial' | 'dequeue' = 'enqueue'

      const provider = new GitHubProvider({
        token: 'ghp_mq_test_token',
        fetchFn: async (url, init) => {
          expect(String(url)).toBe(
            enterprise ? `https://${authority}/api/graphql` : 'https://api.github.com/graphql',
          )
          expect(init?.redirect).toBe('manual')
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
            query: string
            variables: Record<string, unknown>
          }
          calls.push({ body: parsedBody })
          if (parsedBody.query.includes('KeelMergeQueueEnqueueLookup')) {
            return Response.json({
              data: {
                repository: {
                  nameWithOwner: 'Acme/Widget',
                  pullRequest: {
                    id: 'PR_kwDO123',
                    number: 42,
                    state: 'OPEN',
                    merged: false,
                    headRefOid: mode === 'head_mismatch' ? '2'.repeat(40) : headSha,
                    baseRefName: 'main',
                    isMergeQueueEnabled: mode === 'partial' ? undefined : true,
                    isInMergeQueue: mode === 'already_queued',
                    mergeQueueEntry:
                      mode === 'already_queued'
                        ? { id: 'MQE_existing', state: 'QUEUED', position: 2 }
                        : null,
                  },
                },
              },
            })
          }
          if (parsedBody.query.includes('KeelEnqueuePullRequest')) {
            expect(parsedBody.query).not.toContain('jump')
            expect(parsedBody.variables).toEqual({
              pullRequestId: 'PR_kwDO123',
              expectedHeadOid: headSha,
            })
            return Response.json({
              data: {
                enqueuePullRequest: {
                  mergeQueueEntry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position: 1 },
                },
              },
            })
          }
          if (parsedBody.query.includes('KeelMergeQueueDequeueLookup')) {
            return Response.json({
              data: {
                repository: {
                  nameWithOwner: 'Acme/Widget',
                  pullRequest: {
                    id: 'PR_kwDO123',
                    number: 42,
                    state: 'OPEN',
                    merged: false,
                    headRefOid: mode === 'partial' ? undefined : headSha,
                    isInMergeQueue: mode === 'dequeue' || mode === 'partial',
                    mergeQueueEntry:
                      mode === 'dequeue' || mode === 'partial' ? { id: 'MQE_1' } : null,
                  },
                },
              },
            })
          }
          if (parsedBody.query.includes('KeelDequeuePullRequest')) {
            expect(parsedBody.variables).toEqual({ id: 'PR_kwDO123' })
            return Response.json({
              data: {
                dequeuePullRequest: {
                  mergeQueueEntry: { id: 'MQE_1' },
                },
              },
            })
          }
          return new Response(JSON.stringify({ message: 'unexpected query' }), { status: 400 })
        },
      })

      const enqueued = await provider.enqueuePullRequestMergeQueue({
        repoId: 'r1',
        remoteUrl: remote,
        prNumber: 42,
        expectedHeadSha: headSha,
        expectedBaseBranch: 'main',
      })
      expect(enqueued).toEqual(
        ok({
          state: 'enqueued',
          entryId: 'MQE_1',
          entryState: 'AWAITING_CHECKS',
          position: 1,
          headSha,
          baseBranch: 'main',
        }),
      )
      expect(calls).toHaveLength(2)

      calls.length = 0
      mode = 'already_queued'
      const already = await provider.enqueuePullRequestMergeQueue({
        repoId: 'r1',
        remoteUrl: remote,
        prNumber: 42,
        expectedHeadSha: headSha,
        expectedBaseBranch: 'main',
      })
      expect(already).toEqual(
        ok({
          state: 'already_queued',
          entryId: 'MQE_existing',
          entryState: 'QUEUED',
          position: 2,
          headSha,
          baseBranch: 'main',
        }),
      )
      expect(calls).toHaveLength(1)

      calls.length = 0
      mode = 'head_mismatch'
      const mismatched = await provider.enqueuePullRequestMergeQueue({
        repoId: 'r1',
        remoteUrl: remote,
        prNumber: 42,
        expectedHeadSha: headSha,
        expectedBaseBranch: 'main',
      })
      expect(mismatched.ok).toBe(false)
      if (!mismatched.ok) {
        expect(mismatched.error.kind).toBe('STALE_EVIDENCE')
      }
      expect(calls).toHaveLength(1)

      mode = 'partial'
      calls.length = 0
      expect(
        (
          await provider.enqueuePullRequestMergeQueue({
            repoId: 'r1',
            remoteUrl: remote,
            prNumber: 42,
            expectedHeadSha: headSha,
            expectedBaseBranch: 'main',
          })
        ).ok,
      ).toBe(false)
      expect(
        (
          await provider.dequeuePullRequestMergeQueue({
            repoId: 'r1',
            remoteUrl: remote,
            prNumber: 42,
            expectedHeadSha: headSha,
          })
        ).ok,
      ).toBe(false)
      expect(calls).toHaveLength(2)
      expect(calls.every(({ body }) => /^\s*query\b/.test(body.query))).toBe(true)

      mode = 'dequeue'
      const dequeued = await provider.dequeuePullRequestMergeQueue({
        repoId: 'r1',
        remoteUrl: remote,
        prNumber: 42,
        expectedHeadSha: headSha,
      })
      expect(dequeued).toEqual(ok({ state: 'dequeued', entryId: 'MQE_1' }))

      mode = 'enqueue'
      const notQueued = await provider.dequeuePullRequestMergeQueue({
        repoId: 'r1',
        remoteUrl: remote,
        prNumber: 42,
        expectedHeadSha: headSha,
      })
      expect(notQueued).toEqual(ok({ state: 'not_queued', entryId: null }))
    },
  )
})

it.each([
  {
    allowed: '',
    root: 'https://github.enterprise.example/api/v3',
    remote: 'https://github.enterprise.example/acme/widget.git',
  },
  {
    allowed: 'github.enterprise.example',
    root: 'https://proxy.example/api/v3',
    remote: 'https://github.enterprise.example/acme/widget.git',
  },
  {
    allowed: '*',
    root: 'https://github.enterprise.example/api/v3',
    remote: 'https://github.enterprise.example/acme/widget.git',
  },
  {
    allowed: 'github.enterprise.example',
    root: 'http://github.enterprise.example/api/v3',
    remote: 'http://github.enterprise.example/acme/widget.git',
  },
])(
  '企业合并队列未准入或非标准同源 HTTPS 时不读不写：$allowed / $root',
  async ({ allowed, root, remote }) => {
    vi.stubEnv('KEEL_GHES_MERGE_QUEUE_HOSTS', allowed)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const fetchFn = vi.fn<typeof fetch>()
    const provider = new GitHubProvider({ apiRoot: root, token: 'fixture', fetchFn })
    const observed = await provider.readPullRequestMergeQueue({
      repoId: 'r',
      remoteUrl: remote,
      number: 42,
    })
    expect(observed.ok).toBe(true)
    const attempted = await provider.enqueuePullRequestMergeQueue({
      repoId: 'r',
      remoteUrl: remote,
      prNumber: 42,
      expectedHeadSha: 'a'.repeat(40),
      expectedBaseBranch: 'main',
    })
    expect(attempted.ok).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
  },
)
it('企业队列查询不产生写入；读阶段遇重定向/不支持 schema 均不发送后续 mutation', async () => {
  const host = 'github.enterprise.example'
  vi.stubEnv('KEEL_GHES_MERGE_QUEUE_HOSTS', host)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  for (const unavailable of ['redirect', 'schema']) {
    const queries: string[] = []
    const provider = new GitHubProvider({
      token: 'fixture',
      fetchFn: async (url, init) => {
        expect(String(url)).toBe(`https://${host}/api/graphql`)
        const operation = JSON.parse(String(init?.body)).query as string
        queries.push(operation)
        return unavailable === 'redirect'
          ? new Response(null, {
              status: 307,
              headers: { location: 'https://other.example/api/graphql' },
            })
          : Response.json({
              errors: [{ message: 'Cannot query field', extensions: { code: 'undefinedField' } }],
            })
      },
    })
    const remoteUrl = `https://${host}/acme/widget.git`
    await provider.readPullRequestMergeQueue({ repoId: 'r', remoteUrl, number: 7 })
    expect(
      (
        await provider.enqueuePullRequestMergeQueue({
          repoId: 'r',
          remoteUrl,
          prNumber: 7,
          expectedHeadSha: 'a'.repeat(40),
          expectedBaseBranch: 'main',
        })
      ).ok,
    ).toBe(false)
    expect(queries.length).toBeGreaterThan(1)
    expect(queries.every((op) => /^\s*query\b/.test(op))).toBe(true)
  }
})
