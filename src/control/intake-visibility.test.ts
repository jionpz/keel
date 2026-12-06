import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../cli/console.js'
import { SESSION_COOKIE } from '../cli/console-auth.js'
import { buildPollerRuntime } from '../cli/poller.js'
import { statusMain } from '../cli/status.js'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { IssueComment, IssueCommentPage, IssueGateway } from '../contracts/issue-gateway.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider, type IssueList } from '../fact/github-provider.js'
import { createStopToken, type RepoRow, runPollerForever, scanOnce } from '../ingress/poller.js'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { listenTestServer } from '../test-support/http-server.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import {
  clearIssueIntakeStatus,
  intakeStatusMarker,
  pruneClosedOrUnlabeledIntakeStatuses,
  queryRepoQueueStatus,
  queryRepoQueueStatusWithQuery,
  syncIssueIntakeVisibility,
} from './intake-visibility.js'
import { handleAutomationApiRequest } from './managed/automation-api.js'
import { createAutomationToken } from './managed/automation-token-store.js'

vi.setConfig({ testTimeout: 30_000 })

const NOW = '2026-12-03T10:00:00.000Z'

class FakeIssueGateway implements IssueGateway {
  readonly comments = new Map<number, IssueComment[]>()
  nextCommentId = 100
  createdCalls = 0
  updatedCalls = 0
  listedCalls = 0
  blockingNumbers = new Map<number, readonly number[]>()

  async issueActor(): Promise<Result<string>> {
    return ok('keel-bot')
  }

  async listIssueComments(_remoteUrl: string, number: number): Promise<Result<IssueCommentPage>> {
    this.listedCalls += 1
    return ok({ comments: [...(this.comments.get(number) ?? [])], truncated: false })
  }

  async createIssueComment(
    _remoteUrl: string,
    number: number,
    body: string,
  ): Promise<Result<IssueComment>> {
    this.createdCalls += 1
    const comment: IssueComment = {
      id: this.nextCommentId++,
      body,
      author: 'keel-bot',
      createdAt: NOW,
    }
    const existing = this.comments.get(number) ?? []
    this.comments.set(number, [...existing, comment])
    return ok(comment)
  }

  async updateIssueComment(
    _remoteUrl: string,
    commentId: number,
    body: string,
  ): Promise<Result<IssueComment>> {
    this.updatedCalls += 1
    for (const [issueNumber, list] of this.comments.entries()) {
      const idx = list.findIndex((c) => c.id === commentId)
      if (idx !== -1) {
        const updated: IssueComment = {
          id: commentId,
          body,
          author: list[idx]?.author ?? 'keel-bot',
          createdAt: list[idx]?.createdAt ?? NOW,
        }
        const copy = [...list]
        copy[idx] = updated
        this.comments.set(issueNumber, copy)
        return ok(updated)
      }
    }
    return err(makeError('NOT_FOUND', `找不到评论 ${commentId}`))
  }

  async listOpenBlockingIssueNumbers(
    _remoteUrl: string,
    number: number,
  ): Promise<Result<readonly number[]>> {
    return ok(this.blockingNumbers.get(number) ?? [])
  }

  async closeIssue(): Promise<Result<void>> {
    return ok(undefined)
  }
}

async function seedRepo(
  opts: {
    readonly issueWriteback?: 'off' | 'comment' | 'comment_and_close'
    readonly ingressEngine?: 'legacy' | 'managed'
    readonly issueLabel?: string
  } = {},
): Promise<{ readonly repoId: string; readonly remoteUrl: string }> {
  const repoId = randomUUID()
  const remoteUrl = `https://github.com/example/intake-${repoId.slice(0, 8)}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, issue_writeback, ingress_engine, issue_label
       )
       VALUES ($1, 'github', $2, 'main', $3, $4, $5)`,
      [
        repoId,
        remoteUrl,
        opts.issueWriteback ?? 'comment',
        opts.ingressEngine ?? 'managed',
        opts.issueLabel ?? 'keel',
      ],
    ),
  )
  return { repoId, remoteUrl }
}

describe('R5（#248）· Issue 排队/阻塞可见性与原地同步', () => {
  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    await closePool()
  })

  it('状态不变时连续同步零写请求；状态变化后原地 PATCH 同一条评论；接单后更新并清理行', async () => {
    const { repoId, remoteUrl } = await seedRepo()
    const gateway = new FakeIssueGateway()

    const first = await syncIssueIntakeVisibility({
      repoId,
      remoteUrl,
      issueNumber: 42,
      issueTitle: '实现 R5 队列可见性',
      status: 'blocked_dependency',
      reason: '存在 2 个未关闭的前置依赖',
      blockerNumbers: [18, 12, 18],
      issueWriteback: 'comment',
      gateway,
      now: NOW,
    })
    expect(first.action).toBe('created')
    expect(first.commentId).toBe(100)
    expect(gateway.createdCalls).toBe(1)
    expect(gateway.comments.get(42)?.[0]?.body).toContain('#12、#18')
    expect(gateway.comments.get(42)?.[0]?.body).toContain(intakeStatusMarker(repoId, 42))

    // 第二轮同样参数（即使时间戳推进）：零 create/update/list 调用
    const unchanged = await syncIssueIntakeVisibility({
      repoId,
      remoteUrl,
      issueNumber: 42,
      issueTitle: '实现 R5 队列可见性',
      status: 'blocked_dependency',
      reason: '存在 2 个未关闭的前置依赖',
      blockerNumbers: [12, 18],
      issueWriteback: 'comment',
      gateway,
      now: '2026-12-03T10:05:00.000Z',
    })
    expect(unchanged.action).toBe('unchanged')
    expect(gateway.createdCalls).toBe(1)
    expect(gateway.updatedCalls).toBe(0)
    expect(gateway.listedCalls).toBe(1)

    // 前置依赖解除但并发槽位已满 -> 原地 PATCH 为 queued_capacity
    const queued = await syncIssueIntakeVisibility({
      repoId,
      remoteUrl,
      issueNumber: 42,
      issueTitle: '实现 R5 队列可见性',
      status: 'queued_capacity',
      reason: '并发槽位已满，等待空闲名额',
      activeCount: 3,
      concurrencyLimit: 3,
      issueWriteback: 'comment',
      gateway,
      now: '2026-12-03T10:06:00.000Z',
    })
    expect(queued.action).toBe('updated')
    expect(queued.commentId).toBe(100)
    expect(gateway.createdCalls).toBe(1)
    expect(gateway.updatedCalls).toBe(1)
    expect(gateway.comments.get(42)).toHaveLength(1)
    expect(gateway.comments.get(42)?.[0]?.body).toContain('`3 / 3`')

    // 正式接单清理：删除表记录并将该条评论更新为已接单
    const cleared = await clearIssueIntakeStatus(repoId, remoteUrl, 42, {
      resolution: 'accepted',
      issueWriteback: 'comment',
      gateway,
    })
    expect(cleared).toBe(true)
    expect(gateway.createdCalls).toBe(1)
    expect(gateway.updatedCalls).toBe(2)
    expect(gateway.comments.get(42)?.[0]?.body).toContain('已接单开始处理')

    const rows = await asOwner((c) =>
      c.query('SELECT 1 FROM repo_issue_intake_status WHERE repo_id=$1', [repoId]),
    )
    expect(rows.rowCount).toBe(0)
  })

  it('无 DB 缓存 comment_id 时可认领已有同标记评论，issue_writeback=off 仅写库不调 GitHub', async () => {
    const repoA = await seedRepo({ issueWriteback: 'comment' })
    const gwA = new FakeIssueGateway()
    const marker = intakeStatusMarker(repoA.repoId, 7)
    gwA.comments.set(7, [
      { id: 777, body: `旧状态\n\n${marker}`, author: 'keel-bot', createdAt: NOW },
    ])

    const resA = await syncIssueIntakeVisibility({
      repoId: repoA.repoId,
      remoteUrl: repoA.remoteUrl,
      issueNumber: 7,
      issueTitle: '领养旧评论',
      status: 'filtered_out',
      reason: '缺少 label "keel"',
      issueWriteback: 'comment',
      gateway: gwA,
      now: NOW,
    })
    expect(resA.action).toBe('updated')
    expect(resA.commentId).toBe(777)
    expect(gwA.createdCalls).toBe(0)
    expect(gwA.updatedCalls).toBe(1)
    expect(gwA.comments.get(7)).toHaveLength(1)

    const repoB = await seedRepo({ issueWriteback: 'off' })
    const gwB = new FakeIssueGateway()
    const resB = await syncIssueIntakeVisibility({
      repoId: repoB.repoId,
      remoteUrl: repoB.remoteUrl,
      issueNumber: 9,
      issueTitle: '关闭写回时仅写库',
      status: 'queued_capacity',
      reason: '并发槽位已满',
      activeCount: 2,
      concurrencyLimit: 2,
      issueWriteback: 'off',
      gateway: gwB,
      now: NOW,
    })
    expect(resB.action).toBe('db_only')
    expect(gwB.createdCalls).toBe(0)
    expect(gwB.updatedCalls).toBe(0)
    expect(gwB.listedCalls).toBe(0)

    const queueB = await queryRepoQueueStatus(repoB.repoId)
    expect(queueB?.counts.queued_capacity).toBe(1)
    expect(queueB?.queued_capacity[0]?.issue_number).toBe(9)

    // 清理闭单/摘标签记录（保留 filtered_out，删 queued_capacity）
    const pruned = await pruneClosedOrUnlabeledIntakeStatuses(repoB.repoId, [])
    expect(pruned).toBe(1)
  })

  it('keel_execution 对 repo_issue_intake_status 零权限', async () => {
    const res = await asRole('keel_execution', async (c) => {
      try {
        await c.query('SELECT * FROM repo_issue_intake_status')
        return 'allowed'
      } catch (e) {
        return (e as { code?: string }).code ?? 'denied'
      }
    })
    expect(res).toBe('42501')
  })

  it('Poller 扫描与并发排队真实同步 blocker / queued 状态，且下轮不变零刷屏', async () => {
    const { repoId, remoteUrl } = await seedRepo({ ingressEngine: 'managed' })
    const requests: string[] = []
    let blockerState: 'open' | 'closed' = 'open'
    let commentSeq = 500
    const postedBodies: string[] = []
    const patchedBodies: string[] = []
    const fakeServer = createServer((req, res) => {
      const url = req.url ?? '/'
      requests.push(`${req.method} ${url}`)
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && url.includes('/dependencies/blocked_by')) {
          res.statusCode = 200
          res.end(
            JSON.stringify(
              blockerState === 'open'
                ? [{ number: 3, state: 'open' }]
                : [{ number: 3, state: 'closed' }],
            ),
          )
          return
        }
        if (req.method === 'GET' && url.endsWith('/comments?per_page=100&page=1')) {
          res.statusCode = 200
          res.end(JSON.stringify([]))
          return
        }
        if (req.method === 'POST' && url.includes('/issues/') && url.endsWith('/comments')) {
          commentSeq += 1
          const parsed = JSON.parse(rawBody) as { body: string }
          postedBodies.push(parsed.body)
          res.statusCode = 201
          res.end(
            JSON.stringify({
              id: commentSeq,
              body: parsed.body,
              created_at: NOW,
              user: { login: 'keel-bot' },
            }),
          )
          return
        }
        if (req.method === 'PATCH' && url.includes('/issues/comments/')) {
          const parsed = JSON.parse(rawBody) as { body: string }
          patchedBodies.push(parsed.body)
          res.statusCode = 200
          res.end(
            JSON.stringify({
              id: commentSeq,
              body: parsed.body,
              created_at: NOW,
              user: { login: 'keel-bot' },
            }),
          )
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    const { baseUrl, fetch, close } = await listenTestServer(fakeServer)
    try {
      const provider = new GitHubProvider({
        apiRoot: baseUrl,
        token: 'test-token',
        fetchFn: fetch,
      })
      const repoRow: RepoRow = {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        issue_dependency_check: 'on',
        issue_writeback: 'comment',
        ingress_engine: 'managed',
      }

      const stop = createStopToken()
      let round = 0
      const activeReleases: Array<() => void> = []
      const runtime = await buildPollerRuntime({
        harness: 'omp',
        now: () => NOW,
        log: () => undefined,
        deps: {
          provider,
          listRepos: async () => [repoRow],
          listIssues: async (): Promise<Result<IssueList>> =>
            ok({
              issues: [
                {
                  number: 10,
                  title: '正在跑的任务',
                  state: 'open',
                  isPullRequest: false,
                  labels: ['keel'],
                  openBlockers: 0,
                },
                {
                  number: 11,
                  title: '等名额的任务',
                  state: 'open',
                  isPullRequest: false,
                  labels: ['keel'],
                  openBlockers: 0,
                },
                {
                  number: 12,
                  title: '被 #3 阻塞的任务',
                  state: 'open',
                  isPullRequest: false,
                  labels: ['keel'],
                  openBlockers: blockerState === 'open' ? 1 : 0,
                },
              ],
              truncated: false,
            }),
          managedPreflight: async () =>
            ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
          managedWorkflowStatus: async () => undefined,
          listIngestedTasks: async () => [],
          runManagedIssue: async () => {
            await new Promise<void>((resolve) => {
              activeReleases.push(resolve)
            })
            return ok({ created: true })
          },
        },
      })

      // 跑 2 轮 concurrency=1：第 1 轮 #10 占满槽位，#11 queued_capacity，#12 blocked_dependency；
      // 第 2 轮状态一致 -> 不应新增评论
      await runPollerForever(runtime.deps, {
        concurrency: 1,
        intervalMs: 1,
        stopToken: stop,
        sleep: async () => {
          round += 1
          if (round === 2) {
            for (const release of activeReleases) release()
            stop.request()
          }
        },
      })

      expect(postedBodies).toHaveLength(2)
      expect(patchedBodies).toHaveLength(0)

      const snapshot = await queryRepoQueueStatus(repoId)
      expect(snapshot?.counts.queued_capacity).toBe(1)
      expect(snapshot?.queued_capacity[0]?.issue_number).toBe(11)
      expect(snapshot?.queued_capacity[0]?.active_count).toBe(1)
      expect(snapshot?.queued_capacity[0]?.concurrency_limit).toBe(1)
      expect(snapshot?.counts.blocked_dependency).toBe(1)
      expect(snapshot?.blocked_dependency[0]?.issue_number).toBe(12)
      expect(snapshot?.blocked_dependency[0]?.blocker_numbers).toEqual([3])

      // 验证 scanOnce 本轮清掉不再存在的前置依赖
      blockerState = 'closed'
      const scan2 = await scanOnce(runtime.deps)
      expect(scan2.stats.blocked).toBe(0)
    } finally {
      await close()
    }
  })

  it('Console API、Automation API（read_pending + 审计）与 CLI keel status --repo 只读视图一致', async () => {
    const { repoId, remoteUrl } = await seedRepo({ ingressEngine: 'managed' })
    const pkgBody = fixtureRoutePackage({ completionTarget: 'pr_ready' })
    const pkgDigest = sha256CanonicalJson(pkgBody)
    const wfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_package(digest, body, created_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (digest) DO NOTHING`,
        [pkgDigest, JSON.stringify(pkgBody), NOW],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit,
           worktree_root, request, scope_paths, external_issue, completion_target,
           status, current_graph_version, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, '/tmp/wf', 'GitHub issue a/b#5：工作流测试', '["*"]'::jsonb, 'example/repo#5', 'pr_ready', 'RUNNING', 0, $6, $6)`,
        [wfId, repoId, pkgDigest, '0'.repeat(64), 'a'.repeat(40), NOW],
      )
    })

    await syncIssueIntakeVisibility({
      repoId,
      remoteUrl,
      issueNumber: 21,
      issueTitle: '排队任务',
      status: 'queued_capacity',
      reason: '并发槽位已满',
      activeCount: 3,
      concurrencyLimit: 3,
      issueWriteback: 'off',
      now: NOW,
    })
    await syncIssueIntakeVisibility({
      repoId,
      remoteUrl,
      issueNumber: 22,
      issueTitle: '被阻塞任务',
      status: 'blocked_dependency',
      reason: '存在 1 个未关闭的前置依赖',
      blockerNumbers: [20],
      issueWriteback: 'off',
      now: NOW,
    })

    // 1. CLI status --repo <uuid> --json & status --repo <remoteUrl>
    const logs: string[] = []
    const origLog = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '))
    }
    try {
      await statusMain(['--repo', repoId, '--json'])
      const parsed = JSON.parse(logs.join('\n')) as {
        repo: { id: string }
        counts: { running: number; queued_capacity: number; blocked_dependency: number }
      }
      expect(parsed.repo.id).toBe(repoId)
      expect(parsed.counts.running).toBe(1)
      expect(parsed.counts.queued_capacity).toBe(1)
      expect(parsed.counts.blocked_dependency).toBe(1)

      logs.length = 0
      await statusMain(['--repo', `${remoteUrl}.git`])
      const textOut = logs.join('\n')
      expect(textOut).toContain('queued_capacity:')
      expect(textOut).toContain('slots=3/3')
      expect(textOut).toContain('blockers=#20')
    } finally {
      console.log = origLog
    }

    // 2. Console GET /api/repos/:repoId/queue-status
    const token = 'console-secret-token-123'
    const password = 'console-password-123'
    const consoleHandler = createConsoleHandler({
      query: (sql, params) =>
        asRole('keel_control', (c) => c.query(sql, [...params]).then((r) => r.rows)),
      token,
      auth: { password },
    })
    const consoleSrv = createServer((req, res) => {
      consoleHandler(req, res).catch(() => res.end())
    })
    const consoleNet = await listenTestServer(consoleSrv)
    try {
      const anon = await consoleNet.fetch(`${consoleNet.baseUrl}/api/repos/${repoId}/queue-status`)
      expect(anon.status).toBe(401)

      const loginRes = await consoleNet.fetch(`${consoleNet.baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-keel-console': token },
        body: JSON.stringify({ password }),
      })
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true)

      const okRes = await consoleNet.fetch(
        `${consoleNet.baseUrl}/api/repos/${repoId}/queue-status`,
        {
          headers: { cookie },
        },
      )
      expect(okRes.status).toBe(200)
      const body = (await okRes.json()) as {
        ok: boolean
        counts: { running: number; queued_capacity: number; blocked_dependency: number }
      }
      expect(body.ok).toBe(true)
      expect(body.counts.running).toBe(1)
      expect(body.counts.queued_capacity).toBe(1)
      expect(body.counts.blocked_dependency).toBe(1)
    } finally {
      await consoleNet.close()
    }

    // 3. Automation GET /api/v1/automation/repos/:repoId/queue-status
    const readTok = await createAutomationToken({
      repoId,
      name: 'reader',
      scopes: ['read_pending'],
      createdBy: 'owner-test',
      now: NOW,
    })
    const writeOnlyTok = await createAutomationToken({
      repoId,
      name: 'writer',
      scopes: ['submit_evidence'],
      createdBy: 'owner-test',
      now: NOW,
    })
    expect(readTok.ok && writeOnlyTok.ok).toBe(true)
    if (!readTok.ok || !writeOnlyTok.ok) return

    const autoSrv = createServer((req, res) => {
      handleAutomationApiRequest(req, res, { boundHost: '127.0.0.1', now: () => NOW }).catch(() =>
        res.end(),
      )
    })
    const autoNet = await listenTestServer(autoSrv)
    try {
      const forbidden = await autoNet.fetch(
        `${autoNet.baseUrl}/api/v1/automation/repos/${repoId}/queue-status`,
        { headers: { authorization: `Bearer ${writeOnlyTok.value.rawToken}` } },
      )
      expect(forbidden.status).toBe(403)

      const allowed = await autoNet.fetch(
        `${autoNet.baseUrl}/api/v1/automation/repos/${repoId}/queue-status`,
        { headers: { authorization: `Bearer ${readTok.value.rawToken}` } },
      )
      expect(allowed.status).toBe(200)
      const data = (await allowed.json()) as {
        ok: boolean
        counts: { queued_capacity: number; blocked_dependency: number }
      }
      expect(data.ok).toBe(true)
      expect(data.counts.queued_capacity).toBe(1)
      expect(data.counts.blocked_dependency).toBe(1)

      const audit = await asOwner((c) =>
        c.query<{ outcome: string; status_code: number }>(
          `SELECT outcome, status_code FROM managed_automation_audit
           WHERE repo_id=$1 AND endpoint LIKE '%/queue-status' ORDER BY id ASC`,
          [repoId],
        ),
      )
      expect(audit.rows).toEqual([
        { outcome: 'rejected', status_code: 403 },
        { outcome: 'accepted', status_code: 200 },
      ])
    } finally {
      await autoNet.close()
    }
  })

  it('queryRepoQueueStatusWithQuery 按状态区分 running/ready/paused/waiting_external/waiting_human 且仅计一次', async () => {
    const repoRow = {
      id: '11111111-1111-4111-8111-111111111111',
      provider: 'github',
      remote_url: 'https://github.com/acme/queue-test.git',
      default_branch: 'main',
      ingress_engine: 'managed',
      issue_label: 'keel',
      issue_dependency_check: 'on',
    }
    const baseRow = (
      id: string,
      status: string,
      hasWaitingHuman: boolean,
    ): Record<string, unknown> => ({
      id,
      status,
      external_issue: `acme/queue-test#${id}`,
      request: `request ${id}`,
      updated_at: NOW,
      has_waiting_human: hasWaitingHuman,
    })

    const onlyPaused = await queryRepoQueueStatusWithQuery(async (sql) => {
      if (sql.includes('FROM repo ')) return [repoRow]
      if (sql.includes('FROM managed_workflow ')) return [baseRow('wf-p', 'PAUSED', false)]
      return []
    }, repoRow.id)
    expect(onlyPaused?.counts).toMatchObject({
      running: 0,
      ready: 0,
      paused: 1,
      waiting_external: 0,
      waiting_human: 0,
      active_workflows: 1,
    })

    const mixed = await queryRepoQueueStatusWithQuery(async (sql) => {
      if (sql.includes('FROM repo ')) return [repoRow]
      if (sql.includes('FROM managed_workflow ')) {
        return [
          baseRow('wf-paused', 'PAUSED', false),
          baseRow('wf-gw', 'WAITING_GATEWAY', false),
          baseRow('wf-ready', 'READY', false),
          baseRow('wf-run', 'RUNNING', false),
          baseRow('wf-escalated', 'RUNNING', true),
        ]
      }
      return []
    }, repoRow.id)
    expect(mixed?.counts).toMatchObject({
      running: 1,
      ready: 1,
      paused: 1,
      waiting_external: 1,
      waiting_human: 1,
      active_workflows: 5,
    })
    expect(mixed?.waiting_human.map((item) => item.id)).toEqual(['wf-escalated'])
    expect(mixed?.running.map((item) => item.id)).toEqual(['wf-run'])
    expect(mixed?.ready.map((item) => item.id)).toEqual(['wf-ready'])
    expect(mixed?.paused.map((item) => item.id)).toEqual(['wf-paused'])
    expect(mixed?.waiting_external.map((item) => item.id)).toEqual(['wf-gw'])
  })
})
