import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../cli/console.js'
import { SESSION_COOKIE } from '../cli/console-auth.js'
import { createIntakeDeps } from '../cli/managed-ingress.js'
import { statusMain } from '../cli/status.js'
import { ok, type Result } from '../contracts/errors.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider, type IssueList } from '../fact/github-provider.js'
import { createStopToken, observeIssueIntake, type RepoRow, scanOnce } from '../ingress/poller.js'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { listenTestServer } from '../test-support/http-server.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import {
  classifyOpenBlockingIssues,
  clearIssueIntakeStatus,
  drainDependencyDeadlockReminders,
  pruneClosedOrUnlabeledIntakeStatuses,
  queryRepoQueueStatus,
  queryRepoQueueStatusWithQuery,
  recordIssueIntakeStatus,
  resetDependencyDeadlockReminderBackoff,
} from './intake-visibility.js'

vi.setConfig({ testTimeout: 30_000 })

const NOW = '2026-12-03T10:00:00.000Z'

async function seedRepo(
  opts: {
    readonly issueWriteback?: 'off' | 'comment' | 'comment_and_close'
    readonly issueLabel?: string
  } = {},
): Promise<{ readonly repoId: string; readonly remoteUrl: string }> {
  const repoId = randomUUID()
  const remoteUrl = `https://github.com/example/intake-${repoId.slice(0, 8)}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, issue_writeback, issue_label
       )
       VALUES ($1, 'github', $2, 'main', $3, $4)`,
      [repoId, remoteUrl, opts.issueWriteback ?? 'comment', opts.issueLabel ?? 'keel'],
    ),
  )
  return { repoId, remoteUrl }
}

describe('Issue 接单本地投影', () => {
  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    await closePool()
  })

  it('重复观察更新同一个接单投影，保留前置依赖并在接单后清理', async () => {
    const { repoId } = await seedRepo({ issueWriteback: 'comment' })
    const blocked = {
      repoId,
      issueNumber: 42,
      issueTitle: '接单队列',
      status: 'blocked_dependency',
      reason: '等待两个前置依赖',
      blockerNumbers: [18, 12, 18],
      now: NOW,
    } as const
    await recordIssueIntakeStatus(blocked)
    await recordIssueIntakeStatus({ ...blocked, now: '2026-12-03T10:05:00.000Z' })
    const before = await queryRepoQueueStatus(repoId)
    expect(before?.blocked_dependency).toMatchObject([
      {
        issue_number: 42,
        blocker_numbers: [12, 18],
        first_seen_at: NOW,
        updated_at: '2026-12-03T10:05:00.000Z',
      },
    ])
    await recordIssueIntakeStatus({
      ...blocked,
      status: 'queued_capacity',
      blockerNumbers: [],
      activeCount: 3,
      concurrencyLimit: 3,
      reason: '并发槽位已满',
    })
    expect((await queryRepoQueueStatus(repoId))?.queued_capacity).toMatchObject([
      {
        issue_number: 42,
        active_count: 3,
        concurrency_limit: 3,
      },
    ])
    expect(await clearIssueIntakeStatus(repoId, 42)).toBe(true)
    expect((await queryRepoQueueStatus(repoId))?.queued_capacity).toEqual([])
    const outbox = await asOwner((c) =>
      c.query('SELECT 1 FROM issue_delivery WHERE repo_id=$1', [repoId]),
    )
    expect(outbox.rowCount).toBe(0)
  })

  it('不改已有记录中的历史评论引用，关闭后只收口本地等待投影', async () => {
    const { repoId } = await seedRepo()
    const input = {
      repoId,
      issueNumber: 9,
      issueTitle: '排队投影',
      status: 'queued_capacity',
      reason: '并发槽位已满',
      now: NOW,
    } as const
    await recordIssueIntakeStatus(input)
    await asOwner((c) =>
      c.query(
        'UPDATE repo_issue_intake_status SET comment_id=777 WHERE repo_id=$1 AND issue_number=9',
        [repoId],
      ),
    )
    await recordIssueIntakeStatus({ ...input, reason: '等待仓库基线' })
    expect((await queryRepoQueueStatus(repoId))?.queued_capacity).toMatchObject([
      { comment_id: 777 },
    ])
    expect(await pruneClosedOrUnlabeledIntakeStatuses(repoId, [])).toBe(1)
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
    const { repoId, remoteUrl } = await seedRepo()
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
      }

      const stop = createStopToken()
      let round = 0
      const activeReleases: Array<() => void> = []
      const runtime = createIntakeDeps({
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
      await observeIssueIntake(runtime, {
        concurrency: 1,
        intervalMs: 1,
        stop,
        sleep: async () => {
          round += 1
          if (round === 2) {
            for (const release of activeReleases) release()
            stop.request()
          }
        },
      })

      expect(postedBodies).toHaveLength(0)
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
      const scan2 = await scanOnce(runtime)
      expect(scan2.stats.blocked).toBe(0)
    } finally {
      await close()
    }
  })

  it('Console API、Automation API（read_pending + 审计）与 CLI keel status --repo 只读视图一致', async () => {
    const { repoId, remoteUrl } = await seedRepo()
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

    await recordIssueIntakeStatus({
      repoId,
      issueNumber: 21,
      issueTitle: '排队任务',
      status: 'queued_capacity',
      reason: '并发槽位已满',
      activeCount: 3,
      concurrencyLimit: 3,
      now: NOW,
    })
    await recordIssueIntakeStatus({
      repoId,
      issueNumber: 22,
      issueTitle: '被阻塞任务',
      status: 'blocked_dependency',
      reason: '存在 1 个未关闭的前置依赖',
      blockerNumbers: [20],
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
  })

  it('queryRepoQueueStatusWithQuery 按状态区分 running/ready/paused/waiting_external/waiting_human 且仅计一次', async () => {
    const repoRow = {
      id: '11111111-1111-4111-8111-111111111111',
      provider: 'github',
      remote_url: 'https://github.com/acme/queue-test.git',
      default_branch: 'main',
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

  it('classifyOpenBlockingIssues 跨仓 blocker 编号不与本地活跃工作流碰撞（#686-15）', () => {
    const res = classifyOpenBlockingIssues({
      repoLabel: 'keel',
      currentRepoFullName: 'acme/widget',
      activeWorkflowIssueNumbers: new Set([42]),
      openBlockersFallbackCount: 1,
      blockers: [
        {
          number: 42,
          title: 'upstream blocker',
          labels: [],
          state: 'open',
          htmlUrl: 'https://github.com/other/repo/issues/42',
          repoFullName: 'other/repo',
        },
      ],
    })
    expect(res.kind).toBe('blocker_unmanaged_deadlock')
    expect(res.unmanagedBlockerNumbers).toEqual([42])
  })

  it('drainDependencyDeadlockReminders 投递失败时退避 5 分钟避免高频重发（#686-15）', async () => {
    resetDependencyDeadlockReminderBackoff()
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, local_path, default_branch, issue_label, issue_writeback)
         VALUES($1, 'github', $2, '/tmp/deadlock-backoff', 'main', 'keel', 'comment')`,
        [repoId, `https://github.com/acme/backoff-${repoId.slice(0, 8)}.git`],
      ),
    )
    await recordIssueIntakeStatus({
      repoId,
      issueNumber: 88,
      issueTitle: 'blocked issue',
      status: 'blocked_dependency',
      reason: 'blocker_unmanaged_deadlock: 前置依赖 #7 未打标',
      blockerNumbers: [7],
      now: NOW,
    })
    let calls = 0
    const gw = {
      createIssueComment: async () => {
        calls += 1
        return calls === 1
          ? {
              ok: false as const,
              error: { kind: 'HARNESS_UNAVAILABLE' as const, detail: '502', retryable: true },
            }
          : ok({
              id: 901,
              url: 'https://github.com/acme/backoff/issues/88#issuecomment-901',
              body: 'reminder',
              author: 'keel-bot',
              createdAt: NOW,
            })
      },
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
      closeIssue: async () => ok(undefined),
    }
    expect(await drainDependencyDeadlockReminders(gw, NOW)).toBe(0)
    expect(calls).toBe(1)
    // 退避窗口内不重发
    expect(await drainDependencyDeadlockReminders(gw, '2026-12-03T10:03:00.000Z')).toBe(0)
    expect(calls).toBe(1)
    // 超过 5 分钟后恢复投递
    expect(await drainDependencyDeadlockReminders(gw, '2026-12-03T10:06:00.000Z')).toBe(1)
    expect(calls).toBe(2)
    resetDependencyDeadlockReminderBackoff()
  })
})
