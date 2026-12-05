/**
 * keel poller 的接入层单测：参数校验、凭据前置、managed 依赖接线。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok } from '../contracts/errors.js'
import { DEFAULT_MAX_RUNNING_RUNS } from '../control/concurrency/limits.js'
import type { IssueList, ListedIssue } from '../fact/github-provider.js'
import type { ResidentLock } from '../fact/resident-lock.js'
import {
  DEFAULT_DRIVE_CONCURRENCY,
  DEFAULT_INTERVAL_MS,
  type PollerSignalSource,
  type PollIssueOutcome,
  type RepoRow,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'
import {
  MAX_INGRESS_CONCURRENCY,
  type PollerMainDeps,
  parseConcurrency,
  parseIntervalMs,
  pollerMain,
} from './poller.js'

const REPO: RepoRow = {
  id: 'repo-a',
  remote_url: 'https://github.com/acme/alpha.git',
  default_branch: 'main',
  issue_label: 'triage',
  ingress_engine: 'managed',
}

interface FakeLock {
  readonly lock: ResidentLock
  readonly release: ReturnType<typeof vi.fn>
}

function fakeLock(): FakeLock {
  const release = vi.fn(async () => undefined)
  return { lock: { role: 'poller', release }, release }
}

interface FakeSignals {
  readonly source: PollerSignalSource
  fire(signal: 'SIGTERM' | 'SIGINT'): void
}

function fakeSignals(): FakeSignals {
  const handlers = new Map<'SIGTERM' | 'SIGINT', () => void>()
  return {
    source: {
      on: (signal, handler) => {
        handlers.set(signal, handler)
      },
      off: (signal) => {
        handlers.delete(signal)
      },
    },
    fire: (signal) => handlers.get(signal)?.(),
  }
}

const savedToken = process.env.KEEL_GITHUB_TOKEN
const savedGithubToken = process.env.GITHUB_TOKEN

function runPollerMain(argv: readonly string[], deps: PollerMainDeps = {}): Promise<void> {
  return pollerMain(argv, {
    maintain: async () => undefined,
    managedPreflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
    managedWorkflowStatus: async () => undefined,
    listIngestedTasks: async () => [],
    issueState: async () => ok<IssueState>({ state: 'open', closedAt: null }),
    cancelTask: async () =>
      ok<CancelOutcome>({
        advanced: true,
        transitionId: 'ManagedWorkflowCancelled',
        reason: null,
      }),
    ...deps,
  })
}

beforeEach(() => {
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  if (savedToken === undefined) delete process.env.KEEL_GITHUB_TOKEN
  else process.env.KEEL_GITHUB_TOKEN = savedToken
  if (savedGithubToken === undefined) delete process.env.GITHUB_TOKEN
  else process.env.GITHUB_TOKEN = savedGithubToken
})

describe('parseIntervalMs', () => {
  it('省略 → 缺省 60000', () => {
    const r = parseIntervalMs(undefined)
    expect(r.ok && r.value).toBe(DEFAULT_INTERVAL_MS)
  })

  it('正整数原样返回', () => {
    for (const ms of [1, 5_000, 60_000]) {
      const r = parseIntervalMs(ms)
      expect(r.ok && r.value).toBe(ms)
    }
  })

  it('0 / 负数 / 小数 / 非数字 / 只写标志 → 拒绝，不静默回退', () => {
    for (const raw of [0, -1, 1.5, 'abc', true] as const) {
      const r = parseIntervalMs(raw)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.kind).toBe('CONFIG_INVALID')
      expect(r.error.retryable).toBe(false)
    }
  })
})

describe('pollerMain · 参数与凭据前置', () => {
  it('非法 --interval → 退出码 1，不起任何依赖', async () => {
    const listRepos = vi.fn()
    await runPollerMain(['--interval', '0'], { listRepos })
    expect(process.exitCode).toBe(1)
    expect(listRepos).not.toHaveBeenCalled()
  })

  it('缺 GitHub 凭据 → 第一轮扫描前失败，文案列出 host 与修复命令', async () => {
    delete process.env.KEEL_GITHUB_TOKEN
    delete process.env.GITHUB_TOKEN
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => {
      errors.push(String(m))
    })
    const listIssues = vi.fn()

    await runPollerMain([], {
      acquireLock: async () => fakeLock().lock,
      listRepos: async () => [REPO],
      listIssues,
      tokenResolver: async () => undefined,
    })

    expect(process.exitCode).toBe(1)
    expect(listIssues).not.toHaveBeenCalled()
    expect(errors.join('\n')).toContain('github.com')
    expect(errors.join('\n')).toContain('gh auth login')
  })

  it('repos 为空时不需要凭据', async () => {
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const closeDb = vi.fn(async () => undefined)

    await runPollerMain([], {
      acquireLock: async () => fakeLock().lock,
      listRepos: async () => [],
      listIssues: async () => ok<IssueList>({ issues: [], truncated: false }),
      tokenResolver: async () => undefined,
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      log: (line) => logs.push(line),
      closeDb,
    })

    expect(process.exitCode).toBeUndefined()
    expect(logs.some((l) => l.event === 'poll' && l.repos === 0)).toBe(true)
    expect(closeDb).toHaveBeenCalledTimes(1)
  })

  it('非法 --harness → 拒绝', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await runPollerMain(['--harness', 'invalid'])
    expect(process.exitCode).toBe(1)
  })

  it('--label 与 --issue-dependency-check 被拒绝', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await runPollerMain(['--label', 'bug'])
    expect(process.exitCode).toBe(1)
    process.exitCode = undefined
    await runPollerMain(['--issue-dependency-check', 'off'])
    expect(process.exitCode).toBe(1)
  })

  it('--help 不要求凭据', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    await runPollerMain(['--help'])
    expect(process.exitCode).toBeUndefined()
  })
})

describe('pollerMain · managed 依赖接线', () => {
  it('managed 仓库按预检结果分派到 runManagedIssue', async () => {
    const signals = fakeSignals()
    const managedCalls: unknown[] = []
    const closeDb = vi.fn(async () => undefined)

    await runPollerMain([], {
      acquireLock: async () => fakeLock().lock,
      listRepos: async () => [REPO],
      listIssues: async () =>
        ok<IssueList>({
          issues: [{ number: 42, title: 'feat', state: 'open', isPullRequest: false, labels: [] }],
          truncated: false,
        }),
      runManagedIssue: async (input) => {
        managedCalls.push(input)
        return ok<PollIssueOutcome>({ created: true })
      },
      tokenResolver: async () => 'ghp_test_token',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      log: () => undefined,
      closeDb,
    })

    expect(managedCalls).toEqual([
      {
        issueUrl: 'https://github.com/acme/alpha/issues/42',
        repoId: 'repo-a',
        label: 'triage',
        managed: {
          externalRef: 'acme/alpha#42',
          issueNumber: 42,
          remoteUrl: 'https://github.com/acme/alpha.git',
          routePackagePath: '/tmp/route.json',
          scopePaths: ['*'],
        },
      },
    ])
    expect(closeDb).toHaveBeenCalledTimes(1)
  })

  it('issue 已关闭的存量 workflow 在轮询里被取消，poll 行带 reconcile 统计', async () => {
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const cancelled: string[] = []
    const tasks: readonly IngestedTask[] = [
      {
        taskId: 'wf-1',
        status: 'READY',
        externalRef: 'acme/alpha#9',
        remoteUrl: REPO.remote_url,
        engine: 'managed',
      },
    ]

    await runPollerMain([], {
      acquireLock: async () => fakeLock().lock,
      listRepos: async () => [REPO],
      listIssues: async () => ok<IssueList>({ issues: [], truncated: false }),
      listIngestedTasks: async () => tasks,
      issueState: async () => ok<IssueState>({ state: 'closed', closedAt: '2026-10-27T00:00:00Z' }),
      cancelTask: async (task) => {
        cancelled.push(task.taskId)
        return ok<CancelOutcome>({
          advanced: true,
          transitionId: 'ManagedWorkflowCancelled',
          reason: null,
        })
      },
      tokenResolver: async () => 'ghp_test_token',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      log: (line) => logs.push(line),
      closeDb: async () => undefined,
    })

    expect(cancelled).toEqual(['wf-1'])
    const poll = logs.find((l) => l.event === 'poll')
    expect(poll?.reconcile).toEqual({ checked: 1, cancelled: 1, skipped: 0, errors: 0 })
  })

  it('循环异常退出时也关闭连接池并释放锁', async () => {
    const fl = fakeLock()
    const closeDb = vi.fn(async () => undefined)
    await expect(
      runPollerMain([], {
        acquireLock: async () => fl.lock,
        listRepos: async () => {
          throw new Error('db down')
        },
        closeDb,
      }),
    ).rejects.toThrow('db down')
    expect(fl.release).toHaveBeenCalledTimes(1)
    expect(closeDb).toHaveBeenCalledTimes(1)
  })
})

describe('parseConcurrency & --concurrency', () => {
  it('接入层缺省值保持向后兼容并支持 1-64 与 CONFIG_INVALID 拒绝', () => {
    expect(DEFAULT_DRIVE_CONCURRENCY).toBe(DEFAULT_MAX_RUNNING_RUNS)
    expect(parseConcurrency(undefined)).toEqual(ok(DEFAULT_MAX_RUNNING_RUNS))
    expect(parseConcurrency(2)).toEqual(ok(2))
    expect(parseConcurrency(6)).toEqual(ok(6))
    const zero = parseConcurrency(0)
    expect(zero.ok).toBe(false)
    if (!zero.ok) expect(zero.error.kind).toBe('CONFIG_INVALID')
    const tooLarge = parseConcurrency(MAX_INGRESS_CONCURRENCY + 1)
    expect(tooLarge.ok).toBe(false)
    if (!tooLarge.ok) expect(tooLarge.error.kind).toBe('CONFIG_INVALID')
  })

  it('--concurrency 2 透传：4 个 issue 时最多 2 个在途', async () => {
    const signals = fakeSignals()
    let active = 0
    let maxActive = 0
    const issues: ListedIssue[] = [1, 2, 3, 4].map((number) => ({
      number,
      title: `i${number}`,
      state: 'open',
      isPullRequest: false,
      labels: [],
    }))

    await runPollerMain(['--concurrency', '2'], {
      acquireLock: async () => fakeLock().lock,
      listRepos: async () => [REPO],
      listIssues: async () => ok<IssueList>({ issues, truncated: false }),
      runManagedIssue: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 10))
        active -= 1
        return ok<PollIssueOutcome>({ created: true })
      },
      tokenResolver: async () => 'ghp_test_token',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      log: () => undefined,
      closeDb: async () => undefined,
    })

    expect(maxActive).toBeLessThanOrEqual(2)
  })
})
