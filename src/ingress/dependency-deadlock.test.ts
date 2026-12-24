import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { statusMain } from '../cli/status.js'
import { ok } from '../contracts/errors.js'
import type { IssueGateway } from '../contracts/issue-gateway.js'
import {
  classifyOpenBlockingIssues,
  DEPENDENCY_DEADLOCK_COMMENT_MARKER,
  DEPENDENCY_DEADLOCK_REASON_PREFIX,
  drainDependencyDeadlockReminders,
  queryRepoQueueStatus,
  recordIssueIntakeStatus,
} from '../control/intake-visibility.js'
import { readServiceStatus, recordServiceHealth } from '../control/service/health.js'
import { asOwner, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'

const NOW = '2026-12-23T18:00:00.000Z'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, worker_health RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('PR 8: 依赖死锁分类、去重提醒与可观测性 (#686-15)', () => {
  it('GitHubProvider.listOpenBlockingIssues 解析标签/标题/链接并兼容 404 回退与编号助手', async () => {
    const server = createServer((req, res) => {
      if (req.url?.includes('/issues/10/dependencies/blocked_by')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 5,
              title: 'closed blocker',
              state: 'closed',
              labels: [],
              html_url: 'https://github.com/acme/demo/issues/5',
            },
            {
              number: 9,
              title: 'unmanaged blocker',
              state: 'open',
              labels: [{ name: 'bug' }, 'needs-triage'],
              html_url: 'https://github.com/acme/demo/issues/9',
            },
            {
              number: 3,
              title: 'managed blocker',
              state: 'open',
              labels: [{ name: 'keel' }],
              html_url: 'https://github.com/acme/demo/issues/3',
            },
          ]),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Not Found' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      const provider = new GitHubProvider({
        apiRoot: `http://127.0.0.1:${port}`,
        token: 'test-token',
      })
      const detailed = await provider.listOpenBlockingIssues('https://github.com/acme/demo.git', 10)
      expect(detailed.ok).toBe(true)
      if (!detailed.ok) return
      expect(detailed.value).toEqual([
        {
          number: 3,
          title: 'managed blocker',
          labels: ['keel'],
          state: 'open',
          htmlUrl: 'https://github.com/acme/demo/issues/3',
          repoFullName: 'acme/demo',
        },
        {
          number: 9,
          title: 'unmanaged blocker',
          labels: ['bug', 'needs-triage'],
          state: 'open',
          htmlUrl: 'https://github.com/acme/demo/issues/9',
          repoFullName: 'acme/demo',
        },
      ])
      const numbers = await provider.listOpenBlockingIssueNumbers(
        'https://github.com/acme/demo.git',
        10,
      )
      expect(numbers).toEqual(ok([3, 9]))

      const missing = await provider.listOpenBlockingIssues('https://github.com/acme/demo.git', 99)
      expect(missing).toEqual(ok([]))
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
    }
  })

  it('classifyOpenBlockingIssues 正确区分在途受管依赖与未打标外部死锁', () => {
    const inFlight = classifyOpenBlockingIssues({
      repoLabel: 'keel',
      blockers: [
        { number: 3, title: 'labeled', labels: ['Keel'], state: 'open', htmlUrl: null },
        { number: 4, title: 'active wf', labels: ['backend'], state: 'open', htmlUrl: null },
      ],
      activeWorkflowIssueNumbers: new Set([4]),
      openBlockersFallbackCount: 2,
    })
    expect(inFlight.kind).toBe('blocker_in_flight')
    expect(inFlight.reason.startsWith('blocker_in_flight:')).toBe(true)
    expect(inFlight.unmanagedBlockerNumbers).toEqual([])

    const deadlock = classifyOpenBlockingIssues({
      repoLabel: 'keel',
      blockers: [
        { number: 3, title: 'labeled', labels: ['keel'], state: 'open', htmlUrl: null },
        { number: 9, title: 'unmanaged', labels: ['bug'], state: 'open', htmlUrl: null },
      ],
      activeWorkflowIssueNumbers: new Set(),
      openBlockersFallbackCount: 2,
    })
    expect(deadlock.kind).toBe('blocker_unmanaged_deadlock')
    expect(deadlock.reason.startsWith(DEPENDENCY_DEADLOCK_REASON_PREFIX)).toBe(true)
    expect(deadlock.reason).toContain('#9')
    expect(deadlock.unmanagedBlockerNumbers).toEqual([9])
  })

  it('drainDependencyDeadlockReminders 按 digest 幂等发送与原地更新，且尊重 issue_writeback=off', async () => {
    const repoOn = randomUUID()
    const repoOff = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label, issue_writeback)
         VALUES ($1, 'github', 'https://github.com/acme/on.git', 'main', 'keel', 'comment_and_close'),
                ($2, 'github', 'https://github.com/acme/off.git', 'main', 'keel', 'off')`,
        [repoOn, repoOff],
      )
    })

    await recordIssueIntakeStatus({
      repoId: repoOn,
      issueNumber: 20,
      issueTitle: 'deadlocked issue',
      status: 'blocked_dependency',
      reason: `${DEPENDENCY_DEADLOCK_REASON_PREFIX} 前置依赖 #9 未标记 \`keel\` 且无活跃 Keel 工作流`,
      blockerNumbers: [9],
      now: NOW,
    })
    await recordIssueIntakeStatus({
      repoId: repoOn,
      issueNumber: 21,
      issueTitle: 'in-flight blocked',
      status: 'blocked_dependency',
      reason: 'blocker_in_flight: 等待受管前置依赖 #3 完成',
      blockerNumbers: [3],
      now: NOW,
    })
    await recordIssueIntakeStatus({
      repoId: repoOff,
      issueNumber: 30,
      issueTitle: 'writeback off deadlock',
      status: 'blocked_dependency',
      reason: `${DEPENDENCY_DEADLOCK_REASON_PREFIX} 前置依赖 #12 未标记 \`keel\``,
      blockerNumbers: [12],
      now: NOW,
    })

    const created: Array<{ issue: number; body: string }> = []
    const updated: Array<{ commentId: number; body: string }> = []
    const gateway: IssueGateway = {
      createIssueComment: async (_remoteUrl, issueNumber, body) => {
        created.push({ issue: issueNumber, body })
        return ok({ id: 501, body, author: 'keel-bot', createdAt: NOW })
      },
      updateIssueComment: async (_remoteUrl, commentId, body) => {
        updated.push({ commentId, body })
        return ok({ id: commentId, body, author: 'keel-bot', createdAt: NOW })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    }

    expect(await drainDependencyDeadlockReminders(gateway, NOW)).toBe(1)
    expect(created).toHaveLength(1)
    expect(created[0]?.issue).toBe(20)
    expect(created[0]?.body).toContain(DEPENDENCY_DEADLOCK_COMMENT_MARKER)
    expect(created[0]?.body).toContain('#9')

    // 未变更重复执行不得重复发评论
    expect(await drainDependencyDeadlockReminders(gateway, NOW)).toBe(0)
    expect(created).toHaveLength(1)
    expect(updated).toHaveLength(0)

    // 阻塞清单变更后应原地更新已有评论
    await recordIssueIntakeStatus({
      repoId: repoOn,
      issueNumber: 20,
      issueTitle: 'deadlocked issue',
      status: 'blocked_dependency',
      reason: `${DEPENDENCY_DEADLOCK_REASON_PREFIX} 前置依赖 #9, #15 未标记 \`keel\` 且无活跃 Keel 工作流`,
      blockerNumbers: [9, 15],
      now: NOW,
    })
    expect(await drainDependencyDeadlockReminders(gateway, NOW)).toBe(1)
    expect(created).toHaveLength(1)
    expect(updated).toHaveLength(1)
    expect(updated[0]?.commentId).toBe(501)
    expect(updated[0]?.body).toContain('#15')

    // 不污染 issue_delivery
    const deliveries = await asOwner((c) => c.query('SELECT 1 FROM issue_delivery'))
    expect(deliveries.rowCount).toBe(0)
  })

  it('queryRepoQueueStatus、readServiceStatus 与 keel status 均暴露死锁计数与明细且不误标 degraded', async () => {
    const repoId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/obs.git', 'main', 'keel')`,
        [repoId],
      )
    })
    for (const component of ['service', 'managed', 'outbox', 'checks'] as const) {
      await recordServiceHealth({ component, status: 'RUNNING', now: NOW })
    }
    await recordIssueIntakeStatus({
      repoId,
      issueNumber: 44,
      issueTitle: 'blocked forever',
      status: 'blocked_dependency',
      reason: `${DEPENDENCY_DEADLOCK_REASON_PREFIX} 前置依赖 #7 未标记 \`keel\``,
      blockerNumbers: [7],
      now: NOW,
    })

    const queue = await queryRepoQueueStatus(repoId)
    expect(queue?.counts.blocked_dependency).toBe(1)
    expect(queue?.counts.dependency_deadlock).toBe(1)
    expect(queue?.deadlocked_issues).toMatchObject([{ issue_number: 44, blocker_numbers: [7] }])

    const status = await readServiceStatus({ now: NOW })
    expect(status.state).toBe('healthy')
    expect(status.recovery.dependency_deadlock_count).toBe(1)
    expect(status.deadlocked_issues).toMatchObject([
      { repo_id: repoId, issue_number: 44, blocker_numbers: [7] },
    ])

    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      await statusMain(['--repo', repoId])
      const output = lines.join('\n')
      expect(output).toContain('dependency_deadlock=1')
      expect(output).toContain('[DEADLOCK] #44 blocked forever')
    } finally {
      spy.mockRestore()
    }
  })
})
