/**
 * keel poller 的接入层单测：参数校验、凭据前置、依赖接线。
 *
 * 轮询逻辑本身在 `src/ingress/poller.test.ts`；这里只确认 CLI 把正确的东西接上，
 * 且非法参数不会静默退化成缺省值。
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
  type PrOpenTask,
  type RepoRow,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'
import type { RedriveCandidate } from '../ingress/redrive.js'
import { type PollerMainDeps, parseConcurrency, parseIntervalMs, pollerMain } from './poller.js'

const REPO: RepoRow = {
  id: 'repo-a',
  remote_url: 'https://github.com/acme/alpha.git',
  default_branch: 'main',
  issue_label: 'triage',
}

interface FakeLock {
  readonly lock: ResidentLock
  readonly release: ReturnType<typeof vi.fn>
}

/** 能拿到锁的假实现；需要断言释放次数时用它，其余用例只接 `.lock` */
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

/**
 * 测试包装：对账依赖缺省为「没有存量任务」。
 *
 * `pollerMain` 的生产缺省会连数据库；这里只关心接线，统一短路。
 * 需要断言对账的用例显式覆盖这三项。
 */
function runPollerMain(argv: readonly string[], deps: PollerMainDeps = {}): Promise<void> {
  return pollerMain(argv, {
    maintain: async () => undefined,
    listPrOpenTasks: async () => [],
    listIngestedTasks: async () => [],
    issueState: async () => ok<IssueState>({ state: 'open', closedAt: null }),
    cancelTask: async () =>
      ok<CancelOutcome>({ advanced: true, transitionId: 'T-040', reason: null }),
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
      expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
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
    const listRepos = vi.fn(async () => [REPO])
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain([], {
      listRepos,
      tokenResolver: async () => undefined,
      acquireLock: async () => fakeLock().lock,
    })

    expect(process.exitCode).toBe(1)
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(text).toContain('github.com')
    expect(text).toContain('KEEL_GITHUB_TOKEN')
    expect(text).toContain('gh auth login')
  })

  it('repos 为空时不需要凭据（进入循环，不空转为凭据错误）', async () => {
    delete process.env.KEEL_GITHUB_TOKEN
    delete process.env.GITHUB_TOKEN
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const resolver = vi.fn(async () => undefined)

    await runPollerMain([], {
      listRepos: async () => [],
      tokenResolver: resolver,
      acquireLock: async () => fakeLock().lock,
      log: (line) => logs.push(line),
      now: () => '2026-11-05T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    expect(process.exitCode).toBeUndefined()
    // 没有仓库 → 没有 host → 根本不解析 token
    expect(resolver).not.toHaveBeenCalled()
    expect(logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('resolver 有值 → 通过启动期预检并进入轮询', async () => {
    delete process.env.KEEL_GITHUB_TOKEN
    delete process.env.GITHUB_TOKEN
    const signals = fakeSignals()
    const hosts: string[] = []
    const runCalls: unknown[] = []

    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [REPO],
      tokenResolver: async (host) => {
        hosts.push(host)
        return 'resolved-token'
      },
      acquireLock: async () => fakeLock().lock,
      listIssues: async () => ok<IssueList>({ issues: [], truncated: false }),
      taskStatus: async () => undefined,
      runIssue: async (input) => {
        runCalls.push(input)
        return ok<PollIssueOutcome>({ created: false })
      },
      log: () => undefined,
      now: () => '2026-11-05T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    expect(process.exitCode).toBeUndefined()
    expect(hosts).toContain('github.com')
    expect(runCalls).toEqual([])
  })

  it('非法 --ci / --harness / --wall-clock → 拒绝', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain(['--ci', 'rael'])
    expect(process.exitCode).toBe(1)

    // 只写 --ci 不静默回退缺省 real（那会悄悄打真实 GitHub）
    process.exitCode = undefined
    await runPollerMain(['--ci'])
    expect(process.exitCode).toBe(1)

    process.exitCode = undefined
    await runPollerMain(['--harness', 'codex'])
    expect(process.exitCode).toBe(1)

    process.exitCode = undefined
    await runPollerMain(['--wall-clock', '0'])
    expect(process.exitCode).toBe(1)

    expect(errSpy).toHaveBeenCalled()
  })

  it('--label 被拒绝而不是静默忽略 —— 否则用户会以为只扫这个 label', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const listRepos = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain(['--label', 'triage'], { listRepos })

    expect(process.exitCode).toBe(1)
    expect(listRepos).not.toHaveBeenCalled()
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(text).toContain('--label')
    expect(text).toContain('repo.issue_label')
  })

  it('--issue-dependency-check 被拒绝并指向 repo.issue_dependency_check', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const listRepos = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain(['--issue-dependency-check', 'off'], { listRepos })

    expect(process.exitCode).toBe(1)
    expect(listRepos).not.toHaveBeenCalled()
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(text).toContain('--issue-dependency-check')
    expect(text).toContain('repo.issue_dependency_check')
  })

  it('非法 KEEL_MODEL_PROFILE → 启动即拒绝，不进入轮询', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const prevProfile = process.env.KEEL_MODEL_PROFILE
    const listRepos = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      process.env.KEEL_MODEL_PROFILE = 'enterprize'
      await runPollerMain([], { listRepos })

      expect(process.exitCode).toBe(1)
      expect(listRepos).not.toHaveBeenCalled()
      expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('KEEL_MODEL_PROFILE')
    } finally {
      if (prevProfile === undefined) delete process.env.KEEL_MODEL_PROFILE
      else process.env.KEEL_MODEL_PROFILE = prevProfile
    }
  })

  it('allowlist 未覆盖显式模型 → 启动即拒绝，不进入轮询', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const prevAllowlist = process.env.KEEL_MODEL_ALLOWLIST
    const prevModel = process.env.KEEL_MODEL
    const listRepos = vi.fn()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      process.env.KEEL_MODEL = 'deployment/not-allowed'
      process.env.KEEL_MODEL_ALLOWLIST = 'deployment/allowed'
      await runPollerMain([], { listRepos })

      expect(process.exitCode).toBe(1)
      expect(listRepos).not.toHaveBeenCalled()
      expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'KEEL_MODEL_ALLOWLIST',
      )
    } finally {
      if (prevAllowlist === undefined) delete process.env.KEEL_MODEL_ALLOWLIST
      else process.env.KEEL_MODEL_ALLOWLIST = prevAllowlist
      if (prevModel === undefined) delete process.env.KEEL_MODEL
      else process.env.KEEL_MODEL = prevModel
    }
  })

  it('空白 token 视为缺凭据（否则常驻进程每轮撞 401）', async () => {
    process.env.KEEL_GITHUB_TOKEN = '   '
    delete process.env.GITHUB_TOKEN
    const listRepos = vi.fn(async () => [REPO])
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain([], {
      listRepos,
      tokenResolver: async () => undefined,
      acquireLock: async () => fakeLock().lock,
    })

    expect(process.exitCode).toBe(1)
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/KEEL_GITHUB_TOKEN/)
  })

  it('--help 不要求凭据', async () => {
    delete process.env.KEEL_GITHUB_TOKEN
    delete process.env.GITHUB_TOKEN
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await runPollerMain(['--help'])

    expect(process.exitCode).toBeUndefined()
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('keel poller')
  })
})

describe('pollerMain · 依赖接线', () => {
  it('把 repo 自己的 label 与规范化 Issue URL 传给 runIssue，并输出聚合日志', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const runCalls: unknown[] = []

    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [REPO],
      listIssues: async (repo) => {
        expect(repo.issue_label).toBe('triage')
        return ok<IssueList>({
          issues: [{ number: 7, title: 't', state: 'open', isPullRequest: false, labels: [] }],
          truncated: false,
        })
      },
      taskStatus: async () => undefined,
      runIssue: async (input) => {
        runCalls.push(input)
        return ok<PollIssueOutcome>({ created: true })
      },
      acquireLock: async () => fakeLock().lock,
      log: (line) => logs.push(line),
      now: () => '2026-11-04T00:00:00.000Z',
      signals: signals.source,
      // 第一轮结束后触发 SIGTERM，避免测试进入常驻
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    expect(process.exitCode).toBeUndefined()
    expect(runCalls).toEqual([
      { issueUrl: 'https://github.com/acme/alpha/issues/7', repoId: 'repo-a', label: 'triage' },
    ])
    expect(logs.find((l) => l.event === 'repo')).toMatchObject({
      repo: 'acme/alpha',
      label: 'triage',
      scanned: 1,
    })
    // 常驻路径的 poll 行承诺「本轮调度了什么」，不再承诺完成数
    expect(logs.find((l) => l.event === 'poll')).toMatchObject({
      repos: 1,
      scanned: 1,
      skipped: 0,
      errors: 0,
      truncated: false,
      scheduled: 1,
      deferred: 0,
      inFlight: 1,
    })
    expect(logs.find((l) => l.event === 'issue_driven')).toMatchObject({
      ref: 'acme/alpha#7',
      created: true,
    })
    expect(logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('managed 仓库按引擎分派到 runManagedIssue，不调用 legacy runIssue', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const runLegacyCalls: unknown[] = []
    const runManagedCalls: unknown[] = []
    const managedRepo: RepoRow = {
      ...REPO,
      ingress_engine: 'managed',
      local_path: '/tmp/alpha',
    }

    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [managedRepo],
      listIssues: async () =>
        ok<IssueList>({
          issues: [{ number: 7, title: 't', state: 'open', isPullRequest: false, labels: [] }],
          truncated: false,
        }),
      managedPreflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
      managedWorkflowStatus: async () => undefined,
      runManagedIssue: async (input) => {
        runManagedCalls.push(input)
        return ok<PollIssueOutcome>({ created: true })
      },
      runIssue: async (input) => {
        runLegacyCalls.push(input)
        return ok<PollIssueOutcome>({ created: true })
      },
      acquireLock: async () => fakeLock().lock,
      log: () => undefined,
      now: () => '2026-11-04T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    expect(process.exitCode).toBeUndefined()
    expect(runLegacyCalls).toEqual([])
    expect(runManagedCalls).toEqual([
      {
        issueUrl: 'https://github.com/acme/alpha/issues/7',
        repoId: 'repo-a',
        label: 'triage',
        managed: {
          externalRef: 'acme/alpha#7',
          issueNumber: 7,
          remoteUrl: 'https://github.com/acme/alpha.git',
          routePackagePath: '/pkg/route.json',
          scopePaths: ['*'],
        },
      },
    ])
  })

  it('停止后关闭连接池 —— 否则 pg 的 idle client 让进程挂着不退出', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const closeDb = vi.fn(async () => undefined)

    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [],
      listIssues: async () => ok<IssueList>({ issues: [], truncated: false }),
      taskStatus: async () => undefined,
      runIssue: async () => ok<PollIssueOutcome>({ created: false }),
      acquireLock: async () => fakeLock().lock,
      log: (line) => logs.push(line),
      now: () => '2026-11-04T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb,
    })

    expect(logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
    expect(closeDb).toHaveBeenCalledTimes(1)
  })

  it('issue 已关闭的存量任务在轮询里被取消，poll 行带 reconcile 统计', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const logs: Record<string, unknown>[] = []
    const cancelled: IngestedTask[] = []
    const stored: IngestedTask = {
      taskId: 'task-7',
      status: 'S-HUMAN_REVIEW',
      externalRef: 'acme/alpha#7',
      remoteUrl: 'https://github.com/acme/alpha.git',
    }

    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [REPO],
      // issue 已关闭：不再出现在 open 列表里
      listIssues: async () => ok<IssueList>({ issues: [], truncated: false }),
      taskStatus: async () => 'S-HUMAN_REVIEW',
      runIssue: async () => ok<PollIssueOutcome>({ created: false }),
      listIngestedTasks: async () => [stored],
      issueState: async () => ok<IssueState>({ state: 'closed', closedAt: '2026-11-07T00:00:00Z' }),
      cancelTask: async (task) => {
        cancelled.push(task)
        return ok<CancelOutcome>({ advanced: true, transitionId: 'T-040', reason: null })
      },
      acquireLock: async () => fakeLock().lock,
      log: (line) => logs.push(line),
      now: () => '2026-11-08T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    expect(cancelled).toEqual([stored])
    expect(logs.find((l) => l.event === 'poll')).toMatchObject({
      reconcile: { checked: 1, cancelled: 1, skipped: 0, errors: 0 },
    })
  })

  it('S-PR_OPEN 独立列表与重驱动候选都接到 runIssue', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const prTask: PrOpenTask = {
      taskId: 'task-9',
      externalRef: 'acme/alpha#9',
      repoId: 'repo-a',
      remoteUrl: 'https://github.com/acme/alpha.git',
    }
    const candidate: RedriveCandidate = {
      previousTaskId: 'task-old',
      externalRef: 'acme/alpha#8',
      prUrl: 'https://github.com/acme/alpha/pull/11',
      prNumber: 11,
      closedAt: '2026-11-12T02:00:00Z',
    }
    const runCalls: unknown[] = []

    const signals = fakeSignals()
    await runPollerMain(['--interval', '1'], {
      listRepos: async () => [REPO],
      listIssues: async () =>
        ok<IssueList>({
          issues: [
            {
              number: 8,
              title: '旧任务',
              state: 'open',
              isPullRequest: false,
              labels: ['triage'],
            },
          ],
          truncated: false,
        }),
      taskStatus: async (ref) => (ref === 'acme/alpha#8' ? 'S-ABANDONED' : undefined),
      listPrOpenTasks: async () => [prTask],
      redriveCandidate: async (ref) => (ref === 'acme/alpha#8' ? candidate : undefined),
      runIssue: async (input) => {
        runCalls.push(input)
        return ok<PollIssueOutcome>({ created: true })
      },
      acquireLock: async () => fakeLock().lock,
      log: () => undefined,
      now: () => '2026-11-12T03:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    expect(runCalls).toEqual([
      {
        issueUrl: 'https://github.com/acme/alpha/issues/8',
        repoId: 'repo-a',
        label: 'triage',
        redrive: candidate,
      },
      {
        issueUrl: 'https://github.com/acme/alpha/issues/9',
        repoId: 'repo-a',
        label: '',
      },
    ])
  })

  it('循环异常退出时也关闭连接池（不是只在优雅路径收尾）', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const closeDb = vi.fn(async () => undefined)

    await expect(
      pollerMain([], {
        listRepos: async () => {
          throw new Error('数据库挂了')
        },
        acquireLock: async () => fakeLock().lock,
        closeDb,
      }),
    ).rejects.toThrow('数据库挂了')

    expect(closeDb).toHaveBeenCalledTimes(1)
  })
})

describe('pollerMain · 单实例锁', () => {
  it('已有实例（锁为 null）→ 退出码 1，不读 repo、不解析 token', async () => {
    const listRepos = vi.fn(async () => [REPO])
    const tokenResolver = vi.fn(async () => 't')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain([], {
      acquireLock: async () => null,
      listRepos,
      tokenResolver,
    })

    expect(process.exitCode).toBe(1)
    expect(listRepos).not.toHaveBeenCalled()
    expect(tokenResolver).not.toHaveBeenCalled()
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('已有实例在运行')
  })

  it('获取锁抛错 → 退出码 1，连接串脱敏后才输出', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await runPollerMain([], {
      acquireLock: async () => {
        throw new Error('connect ECONNREFUSED postgres://u:p@h:5432/db down')
      },
    })

    expect(process.exitCode).toBe(1)
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(text).toContain('postgres://***')
    expect(text).not.toContain('u:p')
  })

  it('循环正常结束 → release 恰好一次', async () => {
    const signals = fakeSignals()
    const { lock, release } = fakeLock()

    await runPollerMain(['--interval', '1'], {
      acquireLock: async () => lock,
      listRepos: async () => [],
      log: () => undefined,
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    expect(process.exitCode).toBeUndefined()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('listRepos 抛错 → 异常照常抛出，release 仍恰好一次', async () => {
    const { lock, release } = fakeLock()

    await expect(
      pollerMain([], {
        acquireLock: async () => lock,
        listRepos: async () => {
          throw new Error('数据库挂了')
        },
        closeDb: async () => undefined,
      }),
    ).rejects.toThrow('数据库挂了')

    expect(release).toHaveBeenCalledTimes(1)
  })
})

function listedIssue(number: number): ListedIssue {
  return { number, title: `issue ${number}`, state: 'open', isPullRequest: false, labels: [] }
}

describe('parseConcurrency', () => {
  it('接入层缺省值与全局 RUNNING 上限不漂移', () => {
    // src/ingress 不 import src/control，所以数值在两处声明；
    // 这条断言是防漂移的机械保证（CLI 用全局常量校验，ingress 用自己那份）。
    expect(DEFAULT_DRIVE_CONCURRENCY).toBe(DEFAULT_MAX_RUNNING_RUNS)
  })

  it('省略 → 全局 RUNNING 上限', () => {
    const r = parseConcurrency(undefined)
    expect(r.ok && r.value).toBe(DEFAULT_MAX_RUNNING_RUNS)
  })

  it('1..上限的整数原样返回', () => {
    for (const n of [1, 2, DEFAULT_MAX_RUNNING_RUNS]) {
      const r = parseConcurrency(n)
      expect(r.ok && r.value).toBe(n)
    }
  })

  it('0 / 负数 / 小数 / 非数字 / 只写标志 → 拒绝，不静默回退', () => {
    for (const raw of [0, -1, 1.5, 'abc', true] as const) {
      const r = parseConcurrency(raw)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
      expect(r.error.retryable).toBe(false)
      expect(r.error.detail).toContain('--concurrency')
    }
  })

  it('超过全局上限 → 拒绝，文案点名上限', () => {
    const r = parseConcurrency(DEFAULT_MAX_RUNNING_RUNS + 1)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.detail).toContain(String(DEFAULT_MAX_RUNNING_RUNS))
  })
})

describe('pollerMain · --concurrency', () => {
  it('非法值 → 退出码 1，不读 repo、不取锁、不解析 token', async () => {
    process.env.KEEL_GITHUB_TOKEN = 't'
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const listRepos = vi.fn(async () => [REPO])
    const acquireLock = vi.fn(async () => fakeLock().lock)
    const tokenResolver = vi.fn(async () => 't')

    for (const raw of ['0', '-1', '1.5', 'abc', String(DEFAULT_MAX_RUNNING_RUNS + 1)]) {
      process.exitCode = undefined
      await runPollerMain(['--concurrency', raw], { listRepos, acquireLock, tokenResolver })
      expect(process.exitCode, `--concurrency ${raw}`).toBe(1)
    }

    // 只写标志（解析成 true）同样拒绝
    process.exitCode = undefined
    await runPollerMain(['--concurrency'], { listRepos, acquireLock, tokenResolver })
    expect(process.exitCode).toBe(1)

    expect(listRepos).not.toHaveBeenCalled()
    expect(acquireLock).not.toHaveBeenCalled()
    expect(tokenResolver).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalled()
  })

  it('--concurrency 2 透传：4 个 issue 时最多 2 个在途', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const started: number[] = []
    const releasers: Array<() => void> = []

    const main = runPollerMain(['--interval', '1', '--concurrency', '2'], {
      listRepos: async () => [REPO],
      listIssues: async () =>
        ok<IssueList>({ issues: [1, 2, 3, 4].map(listedIssue), truncated: false }),
      taskStatus: async () => undefined,
      runIssue: (input) =>
        new Promise((resolve) => {
          started.push(Number(input.issueUrl.split('/').at(-1)))
          releasers.push(() => resolve(ok<PollIssueOutcome>({ created: false })))
        }),
      acquireLock: async () => fakeLock().lock,
      log: () => undefined,
      now: () => '2026-11-04T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    await vi.waitFor(() => expect(started).toHaveLength(2))
    expect(started).toEqual([1, 2])

    for (const release of releasers) release()
    await main
    expect(process.exitCode).toBeUndefined()
  })

  it('缺省取全局上限：4 个 issue 时启动 3 个，第 4 个 deferred', async () => {
    process.env.KEEL_GITHUB_TOKEN = 'ghp_test_token'
    const signals = fakeSignals()
    const started: number[] = []
    const releasers: Array<() => void> = []
    const logs: Record<string, unknown>[] = []

    const main = runPollerMain(['--interval', '1'], {
      listRepos: async () => [REPO],
      listIssues: async () =>
        ok<IssueList>({ issues: [1, 2, 3, 4].map(listedIssue), truncated: false }),
      taskStatus: async () => undefined,
      runIssue: (input) =>
        new Promise((resolve) => {
          started.push(Number(input.issueUrl.split('/').at(-1)))
          releasers.push(() => resolve(ok<PollIssueOutcome>({ created: false })))
        }),
      acquireLock: async () => fakeLock().lock,
      log: (line) => logs.push(line),
      now: () => '2026-11-04T00:00:00.000Z',
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
      closeDb: async () => undefined,
    })

    await vi.waitFor(() => expect(started).toHaveLength(DEFAULT_MAX_RUNNING_RUNS))
    expect(logs.find((l) => l.event === 'poll')).toMatchObject({
      scheduled: DEFAULT_MAX_RUNNING_RUNS,
      deferred: 1,
      inFlight: DEFAULT_MAX_RUNNING_RUNS,
    })

    for (const release of releasers) release()
    await main
    expect(process.exitCode).toBeUndefined()
  })
})
