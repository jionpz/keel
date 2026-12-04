/**
 * 轮询核心单测 —— 全部注入依赖，不碰数据库、不碰真实 GitHub。
 *
 * 覆盖 PRD 的行为面：仓库级 label、新 / 终态 / 非终态、失败隔离、
 * 结构化日志脱敏、SIGTERM 后不再认领。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { IssueList, ListedIssue } from '../fact/github-provider.js'
import {
  createDriveScheduler,
  createStopToken,
  DEFAULT_DRIVE_CONCURRENCY,
  type DriveRequest,
  interruptibleSleep,
  type PollerDeps,
  type PollerSignalSource,
  type PollIssueInput,
  type PollIssueOutcome,
  type PrOpenTask,
  pollOnce,
  type RepoRow,
  runPollerForever,
  scanOnce,
} from './poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from './reconcile.js'
import type { RedriveCandidate } from './redrive.js'

const REPO_A: RepoRow = {
  id: 'repo-a',
  remote_url: 'https://github.com/acme/alpha.git',
  default_branch: 'main',
  issue_label: 'keel',
}

const REPO_B: RepoRow = {
  id: 'repo-b',
  remote_url: 'git@github.com:acme/beta.git',
  default_branch: 'main',
  issue_label: 'triage',
}

function listed(number: number): ListedIssue {
  return { number, title: `issue ${number}`, state: 'open', isPullRequest: false, labels: [] }
}

function issueList(issues: readonly ListedIssue[], truncated = false): Result<IssueList> {
  return ok({ issues, truncated })
}

interface Harness {
  readonly deps: PollerDeps
  readonly logs: Record<string, unknown>[]
  readonly runCalls: PollIssueInput[]
}

function harness(overrides: Partial<PollerDeps> = {}): Harness {
  const logs: Record<string, unknown>[] = []
  const runCalls: PollIssueInput[] = []
  const now = () => '2026-11-04T00:00:00.000Z'
  const log = (line: Record<string, unknown>) => logs.push(line)
  const deps: PollerDeps = {
    listRepos: async () => [REPO_A, REPO_B],
    listIssues: async () => issueList([]),
    taskStatus: async () => undefined,
    runIssue: async (input) => {
      runCalls.push(input)
      return ok<PollIssueOutcome>({ created: true })
    },
    reconcile: {
      // 缺省没有存量任务：对账是零动作，不影响原有断言
      listIngestedTasks: async () => [],
      issueState: async () => ok<IssueState>({ state: 'open', closedAt: null }),
      cancelTask: async () => ok({ advanced: true, transitionId: 'T-040', reason: null }),
      redactDetail: (detail) => detail,
      now,
      log,
    },
    now,
    log,
    ...overrides,
  }
  return { deps, logs, runCalls }
}

function logText(logs: readonly Record<string, unknown>[]): string {
  return logs.map((line) => JSON.stringify(line)).join('\n')
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 调度器的输入形状；ref 与 issue URL 保持真实格式，便于断言日志 */
function drive(number: number): DriveRequest {
  return {
    externalRef: `acme/alpha#${number}`,
    input: {
      issueUrl: `https://github.com/acme/alpha/issues/${number}`,
      repoId: 'repo-a',
      label: 'keel',
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('pollOnce · 仓库级 label 与驱动判定', () => {
  it('每个仓库用自己的 issue_label 扫描，runIssue 带上同一个 label', async () => {
    const seen: { repo: string; label: string }[] = []
    const h = harness({
      listIssues: async (repo) => {
        seen.push({ repo: repo.id, label: repo.issue_label })
        return issueList([listed(1)])
      },
    })

    await pollOnce(h.deps)

    expect(seen).toEqual([
      { repo: 'repo-a', label: 'keel' },
      { repo: 'repo-b', label: 'triage' },
    ])
    expect(h.runCalls).toEqual([
      { issueUrl: 'https://github.com/acme/alpha/issues/1', repoId: 'repo-a', label: 'keel' },
      { issueUrl: 'https://github.com/acme/beta/issues/1', repoId: 'repo-b', label: 'triage' },
    ])
  })

  it('新 issue → 调 runIssue；终态 task 跳过；非终态继续驱动', async () => {
    const statuses: Record<string, 'S-DONE' | 'S-QA' | undefined> = {
      'acme/alpha#1': 'S-DONE',
      'acme/alpha#2': 'S-QA',
      // #3 没有 task
    }
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2), listed(3)]),
      taskStatus: async (ref) => statuses[ref],
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls.map((c) => c.issueUrl)).toEqual([
      'https://github.com/acme/alpha/issues/2',
      'https://github.com/acme/alpha/issues/3',
    ])
    expect(round.stats.skipped).toBe(1)
    expect(round.stats.driven).toBe(2)
  })

  it('重复 tick 不双跑已终态 task —— 第二次 round 全部 skipped', async () => {
    let driven = false
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1)]),
      // 模拟第一轮创建 task 并走到终态
      taskStatus: async () => (driven ? 'S-DONE' : undefined),
      runIssue: async (input) => {
        h.runCalls.push(input)
        driven = true
        return ok<PollIssueOutcome>({ created: true })
      },
    })

    const first = await pollOnce(h.deps)
    const second = await pollOnce(h.deps)

    expect(first.stats.driven).toBe(1)
    expect(second.stats.driven).toBe(0)
    expect(second.stats.skipped).toBe(1)
    expect(h.runCalls).toHaveLength(1)
  })

  it('单个 issue 失败不终止整轮，后续继续驱动', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2)]),
      runIssue: async (input) => {
        h.runCalls.push(input)
        if (input.issueUrl.endsWith('/1')) {
          return err(makeError('WORKSPACE_ERROR', 'clone 失败'))
        }
        return ok<PollIssueOutcome>({ created: false })
      },
    })

    const round = await pollOnce(h.deps)

    expect(round.stats.errors).toBe(1)
    expect(round.stats.driven).toBe(1)
    expect(h.runCalls).toHaveLength(2)
    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(true)
  })

  it('单个仓库列出失败不影响其它仓库', async () => {
    const h = harness({
      listIssues: async (repo) =>
        repo.id === 'repo-a'
          ? err(makeError('HARNESS_UNAVAILABLE', 'rate limited'))
          : issueList([listed(1)]),
    })

    const round = await pollOnce(h.deps)

    expect(round.stats.repos).toBe(2)
    expect(round.stats.errors).toBe(1)
    expect(round.stats.driven).toBe(1)
    expect(h.logs.filter((l) => l.event === 'repo_error')).toHaveLength(1)
  })

  it('日志含聚合字段；任一仓库 truncated 时聚合为 true', async () => {
    const h = harness({
      listIssues: async (repo) =>
        repo.id === 'repo-a' ? issueList([listed(1)], true) : issueList([listed(2)]),
    })

    const round = await pollOnce(h.deps)
    const aggregate = h.logs.find((l) => l.event === 'poll')

    expect(round.stats.truncated).toBe(true)
    expect(aggregate).toMatchObject({
      event: 'poll',
      repos: 2,
      scanned: 2,
      ingested: 2,
      driven: 2,
      skipped: 0,
      errors: 0,
      truncated: true,
      stopped: false,
    })
  })

  it('error detail 经 redactSecrets 脱敏，日志不含 token', async () => {
    const saved = process.env.KEEL_GITHUB_TOKEN
    process.env.KEEL_GITHUB_TOKEN = 'ghp_super_secret'
    try {
      const h = harness({
        listIssues: async () => issueList([listed(1)]),
        runIssue: async (input) => {
          h.runCalls.push(input)
          return err(makeError('AUTH_FAILED', '认证失败: Bearer ghp_super_secret 被拒绝'))
        },
      })

      await pollOnce(h.deps)

      const text = logText(h.logs)
      expect(text).not.toContain('ghp_super_secret')
      expect(text).toContain('***')
      // issue body 不是扫描层的数据，日志里也不该出现
      expect(text).not.toContain('"body"')
    } finally {
      if (saved === undefined) delete process.env.KEEL_GITHUB_TOKEN
      else process.env.KEEL_GITHUB_TOKEN = saved
    }
  })

  it('停止信号在 issue 之间生效：不再认领下一个 issue', async () => {
    let stop = false
    const h = harness({
      // 扫描先于驱动完成（scanOnce + 顺序驱动），所以这里只放一个仓库，
      // 让 scanned 断言仍只反映「本轮看到几个 issue」。
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2)]),
      runIssue: async (input) => {
        h.runCalls.push(input)
        stop = true
        return ok<PollIssueOutcome>({ created: true })
      },
    })

    const round = await pollOnce(h.deps, { shouldStop: () => stop })

    expect(h.runCalls).toHaveLength(1)
    expect(round.stopped).toBe(true)
    expect(round.stats.scanned).toBe(2)
  })

  it('同一轮内同一 issue 只认领一次（重复 repo 行指向同一 remote）', async () => {
    const h = harness({
      // remote_url 没有唯一索引，两条 repo 行可能指向同一个仓库
      listRepos: async () => [REPO_A, { ...REPO_A, id: 'repo-a-duplicate' }],
      listIssues: async () => issueList([listed(7)]),
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls).toHaveLength(1)
    expect(round.stats.scanned).toBe(2)
    expect(round.stats.driven).toBe(1)
  })

  it('repo_error 的 repo 字段剥掉 userinfo，不把内嵌凭据写进日志', async () => {
    const h = harness({
      listRepos: async () => [
        { ...REPO_A, remote_url: 'https://user:ghp_in_remote@gitlab.com/acme/alpha.git' },
      ],
    })

    await pollOnce(h.deps)

    const text = logText(h.logs)
    expect(h.logs.some((l) => l.event === 'repo_error')).toBe(true)
    expect(text).not.toContain('ghp_in_remote')
    expect(text).toContain('***@gitlab.com')
  })
})

describe('对账 · 已关闭 issue 的任务（issue #82）', () => {
  function closedTask(externalRef = 'acme/alpha#7'): IngestedTask {
    return {
      taskId: 'task-7',
      status: 'S-HUMAN_REVIEW',
      externalRef,
      remoteUrl: 'https://github.com/acme/alpha.git',
    }
  }

  it('scanOnce 返回本轮见到的 open refs —— 对账据此区分「关闭」与「摘 label」', async () => {
    const h = harness({
      listRepos: async () => [REPO_A, REPO_B],
      listIssues: async () => issueList([listed(1)]),
    })

    const scan = await scanOnce(h.deps)

    expect(scan.openRefs).toEqual(new Set(['acme/alpha#1', 'acme/beta#1']))
  })

  it('pollOnce：issue 已关闭的非终态任务被取消，聚合行带 reconcile 统计', async () => {
    const cancelled: { task: IngestedTask; issue: IssueState }[] = []
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([]),
      reconcile: {
        listIngestedTasks: async () => [closedTask()],
        issueState: async () =>
          ok<IssueState>({ state: 'closed', closedAt: '2026-11-07T00:00:00Z' }),
        cancelTask: async (task, issue) => {
          cancelled.push({ task, issue })
          return ok<CancelOutcome>({ advanced: true, transitionId: 'T-040', reason: null })
        },
        redactDetail: (detail) => detail,
        now: () => '2026-11-08T00:00:00.000Z',
        log: (line) => h.logs.push(line),
      },
    })

    const round = await pollOnce(h.deps)

    expect(cancelled).toEqual([
      {
        task: closedTask(),
        issue: { state: 'closed', closedAt: '2026-11-07T00:00:00Z' },
      },
    ])
    expect(round.stats.reconcile).toEqual({ checked: 1, cancelled: 1, skipped: 0, errors: 0 })
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      reconcile: { checked: 1, cancelled: 1, skipped: 0, errors: 0 },
    })
  })

  it('runPollerForever：常态一轮零额外请求（open 列表里见过就不回查）', async () => {
    const signals = fakeSignals()
    const stateCalls: string[] = []
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(7)]),
      reconcile: {
        listIngestedTasks: async () => [closedTask()],
        issueState: async (remoteUrl) => {
          stateCalls.push(remoteUrl)
          return ok<IssueState>({ state: 'open', closedAt: null })
        },
        cancelTask: async () => {
          throw new Error('open 列表里见过的任务不该被取消')
        },
        redactDetail: (detail) => detail,
        now: () => '2026-11-08T00:00:00.000Z',
        log: (line) => h.logs.push(line),
      },
    })

    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    expect(stateCalls).toEqual([])
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      reconcile: { checked: 0, cancelled: 0, skipped: 0, errors: 0 },
    })
  })
})

describe('PR 生命周期观察与重驱动', () => {
  const prTask: PrOpenTask = {
    taskId: 'task-9',
    externalRef: 'acme/alpha#9',
    repoId: 'repo-a',
    remoteUrl: 'https://github.com/acme/alpha.git',
  }

  const redrive: RedriveCandidate = {
    previousTaskId: 'task-old',
    externalRef: 'acme/alpha#9',
    prUrl: 'https://github.com/acme/alpha/pull/11',
    prNumber: 11,
    closedAt: '2026-11-12T02:00:00Z',
  }

  it('issue 已关闭但 Task 仍 S-PR_OPEN → 仍纳入观察，不依赖 open issue 列表', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([]),
      listPrOpenTasks: async () => [prTask],
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls).toEqual([
      {
        issueUrl: 'https://github.com/acme/alpha/issues/9',
        repoId: 'repo-a',
        label: '',
      },
    ])
    expect(round.stats.prOpen).toBe(1)
    expect(round.stats.driven).toBe(1)
  })

  it('open issue 已在本轮认领 → S-PR_OPEN 列表不重复驱动同一 issue', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(9)]),
      listPrOpenTasks: async () => [prTask],
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls).toHaveLength(1)
    expect(h.runCalls[0]?.label).toBe('keel')
    expect(round.stats.prOpen).toBe(1)
  })

  it('S-ABANDONED + pr_closed_unmerged 候选 → 带 redrive 驱动同一 open issue', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(9)]),
      taskStatus: async () => 'S-ABANDONED',
      redriveCandidate: async (ref) => (ref === 'acme/alpha#9' ? redrive : undefined),
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls).toEqual([
      {
        issueUrl: 'https://github.com/acme/alpha/issues/9',
        repoId: 'repo-a',
        label: 'keel',
        redrive,
      },
    ])
    expect(round.stats.driven).toBe(1)
  })

  it('S-ABANDONED 但无合格候选 → 跳过，不无限重开终态任务', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(9)]),
      taskStatus: async () => 'S-ABANDONED',
      redriveCandidate: async () => undefined,
    })

    const round = await pollOnce(h.deps)

    expect(h.runCalls).toEqual([])
    expect(round.stats.skipped).toBe(1)
  })
})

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

describe('runPollerForever · 信号与生命周期', () => {
  it('SIGTERM 后不再开始新轮，打 stopped 行并退出', async () => {
    const signals = fakeSignals()
    let rounds = 0
    const h = harness({
      listRepos: async () => {
        rounds += 1
        return [REPO_A]
      },
      listIssues: async () => issueList([listed(1)]),
      runIssue: async () => {
        signals.fire('SIGTERM')
        return ok<PollIssueOutcome>({ created: true })
      },
    })

    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        throw new Error('收到信号后不应再进入 sleep')
      },
    })

    expect(rounds).toBe(1)
    expect(h.logs.find((l) => l.event === 'poll')).toBeDefined()
    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('正常轮次之间继续扫描，信号后退出', async () => {
    const signals = fakeSignals()
    let rounds = 0
    let sleeps = 0
    const h = harness({
      listRepos: async () => {
        rounds += 1
        return [REPO_A]
      },
      listIssues: async () => issueList([]),
    })

    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        sleeps += 1
        // 第二轮之后停止
        if (sleeps === 2) signals.fire('SIGINT')
      },
    })

    expect(rounds).toBe(2)
    expect(sleeps).toBe(2)
    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('缺省 sleep 可被信号打断 —— 不必等满 interval', async () => {
    const signals = fakeSignals()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([]),
    })

    const running = runPollerForever(h.deps, { intervalMs: 60_000, signals: signals.source })
    // 第一轮结束后进入 60s 的 sleep，10ms 后打断它
    const timer = setTimeout(() => signals.fire('SIGTERM'), 10)
    // 若 interruptibleSleep 没清理 timer，这里会挂满 60s
    await running
    clearTimeout(timer)

    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  }, 2_000)
})

/**
 * 常驻进程的资源行为。
 *
 * 旧实现每轮往**同一个永不 resolve 的 promise** 上挂 `.then`，reaction 只在
 * 该 promise settle 时才被丢弃 —— 7×24 常驻下每天泄漏 1440 个闭包。
 * `listenerCount` 是这个问题的可观测口径：它必须回到 0，不能随轮次增长。
 */
describe('interruptibleSleep · 订阅不随轮次累积', () => {
  it('N 轮之后未结算订阅数回到 0', async () => {
    const stop = createStopToken()
    const counts: number[] = []
    for (let i = 0; i < 50; i += 1) {
      await interruptibleSleep(1, stop)
      counts.push(stop.listenerCount)
    }

    expect(Math.max(...counts)).toBe(0)
    expect(stop.listenerCount).toBe(0)
  })

  it('信号叫醒等待者并清空订阅，不等满 interval', async () => {
    const stop = createStopToken()
    const sleeping = interruptibleSleep(60_000, stop)
    expect(stop.listenerCount).toBe(1)

    stop.request()
    // 没被叫醒的话这里会挂满 60s
    await sleeping

    expect(stop.listenerCount).toBe(0)
    expect(stop.requested).toBe(true)
  }, 2_000)

  it('已停止的 token 上 sleep 立即返回，不注册订阅', async () => {
    const stop = createStopToken()
    stop.request()
    await interruptibleSleep(60_000, stop)
    expect(stop.listenerCount).toBe(0)
  }, 2_000)

  it('runPollerForever 多轮之后订阅数不随轮次增长', async () => {
    const signals = fakeSignals()
    const stop = createStopToken()
    let rounds = 0
    const h = harness({
      listRepos: async () => {
        rounds += 1
        return [REPO_A]
      },
      listIssues: async () => issueList([]),
    })

    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      stopToken: stop,
    })
    // 常驻期间任何时刻最多一个等待者（当前轮的 sleep）
    await vi.waitFor(() => {
      expect(rounds).toBeGreaterThan(5)
      expect(stop.listenerCount).toBeLessThanOrEqual(1)
    })
    signals.fire('SIGTERM')
    await running

    expect(stop.listenerCount).toBe(0)
    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  }, 5_000)
})

describe('scanOnce · 只扫描不驱动', () => {
  it('返回待驱动请求，但不调用 runIssue', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2)]),
    })

    const scan = await scanOnce(h.deps)

    expect(scan.drives.map((d) => d.externalRef)).toEqual(['acme/alpha#1', 'acme/alpha#2'])
    expect(h.runCalls).toHaveLength(0)
    expect(scan.stopped).toBe(false)
  })

  it('停止信号在扫描中生效：不收集后续 issue，也不再扫后面的仓库', async () => {
    let stop = false
    const h = harness({
      listRepos: async () => [REPO_A, REPO_B],
      listIssues: async () => issueList([listed(1), listed(2)]),
      taskStatus: async (ref) => {
        if (ref === 'acme/alpha#1') stop = true
        return undefined
      },
    })

    const scan = await scanOnce(h.deps, { shouldStop: () => stop })

    expect(scan.stopped).toBe(true)
    // 停止前已收集的那一个保留；同仓库的下一个 issue 与下一个仓库都不再收集
    expect(scan.drives.map((d) => d.externalRef)).toEqual(['acme/alpha#1'])
    expect(h.runCalls).toHaveLength(0)
  })
})

describe('createDriveScheduler · 有界并发与在途集合', () => {
  it('N+1 个可驱动 issue：最多 N 个同时启动，其余 at_capacity', async () => {
    const h = harness()
    const gates: Deferred<Result<PollIssueOutcome>>[] = []
    const scheduler = createDriveScheduler(
      {
        ...h.deps,
        runIssue: (input) => {
          h.runCalls.push(input)
          const gate = deferred<Result<PollIssueOutcome>>()
          gates.push(gate)
          return gate.promise
        },
      },
      { concurrency: 2 },
    )

    expect(scheduler.schedule(drive(1))).toBe('scheduled')
    expect(scheduler.schedule(drive(2))).toBe('scheduled')
    expect(scheduler.schedule(drive(3))).toBe('at_capacity')

    expect(scheduler.inFlight).toBe(2)
    expect(h.runCalls).toHaveLength(2)

    for (const gate of gates) gate.resolve(ok<PollIssueOutcome>({ created: false }))
    await scheduler.drain()

    expect(scheduler.inFlight).toBe(0)
    expect(h.logs.filter((l) => l.event === 'issue_driven')).toHaveLength(2)
  })

  it('同一 externalRef 在驱动未结束时再次调度 → in_flight，不双跑', async () => {
    const h = harness()
    const gates: Deferred<Result<PollIssueOutcome>>[] = []
    const scheduler = createDriveScheduler(
      {
        ...h.deps,
        runIssue: (input) => {
          h.runCalls.push(input)
          const gate = deferred<Result<PollIssueOutcome>>()
          gates.push(gate)
          return gate.promise
        },
      },
      { concurrency: 3 },
    )

    expect(scheduler.schedule(drive(1))).toBe('scheduled')
    expect(scheduler.schedule(drive(1))).toBe('in_flight')
    expect(h.runCalls).toHaveLength(1)

    gates[0]?.resolve(ok<PollIssueOutcome>({ created: false }))
    await scheduler.drain()

    // 驱动结束后同一个 ref 可以再次被调度（幂等由 runIssue / feedback 唯一键保证）
    expect(scheduler.schedule(drive(1))).toBe('scheduled')
    expect(h.runCalls).toHaveLength(2)
    gates[1]?.resolve(ok<PollIssueOutcome>({ created: false }))
    await scheduler.drain()
  })

  it('drain 等在途驱动收尾；集合为空时立即 resolve', async () => {
    const h = harness()
    const gate = deferred<Result<PollIssueOutcome>>()
    const scheduler = createDriveScheduler(
      { ...h.deps, runIssue: () => gate.promise },
      {
        concurrency: 1,
      },
    )

    expect(scheduler.schedule(drive(1))).toBe('scheduled')

    let drained = false
    const draining = scheduler.drain().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drained).toBe(false)

    gate.resolve(ok<PollIssueOutcome>({ created: false }))
    await draining
    expect(drained).toBe(true)
    expect(scheduler.inFlight).toBe(0)

    // 空集合：立即完成
    await scheduler.drain()
  })

  it('停止后 schedule 返回 stopped，不再启动新驱动', () => {
    const h = harness()
    let stopped = false
    const scheduler = createDriveScheduler(h.deps, {
      concurrency: 2,
      shouldStop: () => stopped,
    })

    stopped = true
    expect(scheduler.schedule(drive(1))).toBe('stopped')
    expect(h.runCalls).toHaveLength(0)
  })

  it('驱动返回 err → issue_error（detail 脱敏），其它驱动照常成功', async () => {
    const saved = process.env.KEEL_GITHUB_TOKEN
    process.env.KEEL_GITHUB_TOKEN = 'ghp_super_secret'
    try {
      const h = harness({
        runIssue: async (input) => {
          h.runCalls.push(input)
          if (input.issueUrl.endsWith('/1')) {
            return err(makeError('AUTH_FAILED', '认证失败: Bearer ghp_super_secret 被拒绝'))
          }
          return ok<PollIssueOutcome>({ created: false })
        },
      })
      const scheduler = createDriveScheduler(h.deps, { concurrency: 2 })

      expect(scheduler.schedule(drive(1))).toBe('scheduled')
      expect(scheduler.schedule(drive(2))).toBe('scheduled')
      await scheduler.drain()

      expect(h.logs.filter((l) => l.event === 'issue_error')).toHaveLength(1)
      expect(h.logs.filter((l) => l.event === 'issue_driven')).toHaveLength(1)
      const text = logText(h.logs)
      expect(text).not.toContain('ghp_super_secret')
      expect(text).toContain('***')
    } finally {
      if (saved === undefined) delete process.env.KEEL_GITHUB_TOKEN
      else process.env.KEEL_GITHUB_TOKEN = saved
    }
  })

  it('驱动抛异常 → 只记首个 fatal、onFatal 请求停止，drain 仍能收尾', async () => {
    const h = harness()
    const boom = new Error('数据库连接断了')
    const gates: Deferred<Result<PollIssueOutcome>>[] = []
    let stopped = false
    const onFatal = vi.fn(() => {
      stopped = true
    })
    const scheduler = createDriveScheduler(
      {
        ...h.deps,
        runIssue: (input) => {
          h.runCalls.push(input)
          const gate = deferred<Result<PollIssueOutcome>>()
          gates.push(gate)
          return gate.promise
        },
      },
      { concurrency: 2, shouldStop: () => stopped, onFatal },
    )

    expect(scheduler.schedule(drive(1))).toBe('scheduled')
    expect(scheduler.schedule(drive(2))).toBe('scheduled')

    gates[0]?.reject(boom)
    gates[1]?.reject(new Error('第二个异常不作为 fatal'))
    await scheduler.drain()

    expect(onFatal).toHaveBeenCalledTimes(1)
    expect(scheduler.takeFatal()).toEqual({ value: boom })
    expect(scheduler.takeFatal()).toBeUndefined()

    // fatal 已请求停止：后续 schedule 不再启动
    expect(scheduler.schedule(drive(3))).toBe('stopped')
    expect(h.runCalls).toHaveLength(2)
    // 抛异常不冒充可预期的 issue_error
    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(false)
  })
})

describe('runPollerForever · 扫描与驱动解耦', () => {
  it('一个永不返回的驱动不阻塞后续轮扫描，同一 ref 跨轮不双跑', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    let rounds = 0
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => {
        rounds += 1
        return issueList(rounds === 1 ? [listed(1)] : [listed(1), listed(2)])
      },
      runIssue: (input) => {
        h.runCalls.push(input)
        if (input.issueUrl.endsWith('/1')) return slow.promise
        return Promise.resolve(ok<PollIssueOutcome>({ created: false }))
      },
    })

    let sleeps = 0
    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        sleeps += 1
        if (sleeps === 2) signals.fire('SIGTERM')
        await Promise.resolve()
      },
    })

    await vi.waitFor(() => {
      expect(h.logs.some((l) => l.event === 'issue_driven' && l.ref === 'acme/alpha#2')).toBe(true)
    })

    expect(rounds).toBeGreaterThanOrEqual(2)
    // 第二轮看到 #1，但它在途 → 只记 skipped，不重复驱动
    const polls = h.logs.filter((l) => l.event === 'poll')
    expect(polls[1]).toMatchObject({ scheduled: 1, deferred: 0, inFlight: 2, skipped: 1 })
    expect(h.runCalls.filter((c) => c.issueUrl.endsWith('/1'))).toHaveLength(1)
    // 慢驱动仍在途：进程还没退出
    expect(h.logs.some((l) => l.event === 'poller')).toBe(false)

    slow.resolve(ok<PollIssueOutcome>({ created: true }))
    await running

    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('SIGTERM 后不再调度新 issue，等在途驱动结束后才退出', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2)]),
      runIssue: (input) => {
        h.runCalls.push(input)
        // 第一条驱动开始的瞬间收到信号：第二个 issue 不得再被调度
        signals.fire('SIGTERM')
        return slow.promise
      },
    })

    let finished = false
    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        throw new Error('SIGTERM 后不应再进入 sleep')
      },
    }).then(() => {
      finished = true
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.runCalls).toHaveLength(1)
    expect(finished).toBe(false)

    slow.resolve(ok<PollIssueOutcome>({ created: false }))
    await running

    expect(finished).toBe(true)
    expect(h.logs.at(-1)).toMatchObject({ event: 'poller', state: 'stopped' })
  })

  it('并发上限生效：排不下的 issue 记为 deferred 且不启动', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2)]),
      runIssue: (input) => {
        h.runCalls.push(input)
        return slow.promise
      },
    })

    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      concurrency: 1,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    await vi.waitFor(() => expect(h.logs.some((l) => l.event === 'poll')).toBe(true))
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      scheduled: 1,
      deferred: 1,
      inFlight: 1,
    })
    expect(h.runCalls).toHaveLength(1)

    slow.resolve(ok<PollIssueOutcome>({ created: false }))
    await running
  })

  it('驱动抛异常 → 等在途收尾后照常抛出，不打 stopped 行', async () => {
    const signals = fakeSignals()
    const boom = new Error('数据库挂了')
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1)]),
      runIssue: () => Promise.reject(boom),
    })

    await expect(
      runPollerForever(h.deps, {
        intervalMs: 1,
        signals: signals.source,
        // fatal 会通过 onFatal 请求停止；给微任务一个窗口让循环看到停止位
        sleep: async () => {
          await Promise.resolve()
        },
      }),
    ).rejects.toBe(boom)

    expect(h.logs.some((l) => l.event === 'poller')).toBe(false)
    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(false)
  })

  it('驱动抛 undefined 也不被吞：仍以抛出结束，不打 stopped 行', async () => {
    const signals = fakeSignals()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1)]),
      // `Promise.reject()` 不带值也是合法的抛出值；不能被当成「没有 fatal」
      runIssue: () => Promise.reject(),
    })

    await expect(
      runPollerForever(h.deps, {
        intervalMs: 1,
        signals: signals.source,
        sleep: async () => {
          await Promise.resolve()
        },
      }),
    ).rejects.toBeUndefined()

    expect(h.logs.some((l) => l.event === 'poller')).toBe(false)
  })

  it('扫描抛错：在途驱动仍收尾后才抛出（drain 在 finally）', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    const boom = new Error('repo 表不可读')
    let rounds = 0
    const h = harness({
      listRepos: async () => {
        rounds += 1
        if (rounds === 2) throw boom
        return [REPO_A]
      },
      listIssues: async () => issueList([listed(1)]),
      runIssue: (input) => {
        h.runCalls.push(input)
        return slow.promise
      },
    })

    let settled = false
    let caught: unknown
    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        await Promise.resolve()
      },
    }).catch((e: unknown) => {
      settled = true
      caught = e
    })

    await vi.waitFor(() => expect(rounds).toBe(2))
    // 第二轮扫描已抛错，但第一轮的在途驱动还没结束：finally 里的 drain 必须等它
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)

    slow.resolve(ok<PollIssueOutcome>({ created: false }))
    await running

    expect(settled).toBe(true)
    expect(caught).toBe(boom)
    // 抛错退出不打正常停止行
    expect(h.logs.some((l) => l.event === 'poller')).toBe(false)
  })

  it('缺省并发与 DEFAULT_DRIVE_CONCURRENCY 一致（N+1 时只启动 N 个）', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    const issues = Array.from({ length: DEFAULT_DRIVE_CONCURRENCY + 1 }, (_, i) => listed(i + 1))
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList(issues),
      runIssue: (input) => {
        h.runCalls.push(input)
        return slow.promise
      },
    })

    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    await vi.waitFor(() => expect(h.logs.some((l) => l.event === 'poll')).toBe(true))
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      scheduled: DEFAULT_DRIVE_CONCURRENCY,
      deferred: 1,
      inFlight: DEFAULT_DRIVE_CONCURRENCY,
    })
    expect(h.runCalls).toHaveLength(DEFAULT_DRIVE_CONCURRENCY)

    slow.resolve(ok<PollIssueOutcome>({ created: false }))
    await running
  })
})

describe('前置依赖检查（issue #210）', () => {
  it('未建单且 openBlockers > 0 时本轮跳过：不调 runIssue、记 blocked、打 issue_blocked、仍保留 openRefs 零对账请求', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () =>
        issueList([
          { ...listed(1), openBlockers: 2 },
          { ...listed(2), openBlockers: 0 },
          { ...listed(3), openBlockers: null },
        ]),
      reconcile: {
        listIngestedTasks: async () => [
          {
            taskId: 't-1',
            status: 'S-NEW',
            externalRef: 'acme/alpha#1',
            remoteUrl: REPO_A.remote_url,
          },
        ],
        issueState: async () => {
          throw new Error('blocked 的 open issue 不应触发 reconcile 回查')
        },
        cancelTask: async () => ok({ advanced: true, transitionId: 'T-040', reason: null }),
        redactDetail: (detail) => detail,
        now: () => '2026-11-04T00:00:00.000Z',
        log: () => undefined,
      },
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.blocked).toBe(1)
    expect(round.stats.driven).toBe(2)
    expect(round.stats.reconcile).toEqual({ checked: 0, cancelled: 0, skipped: 0, errors: 0 })
    expect(h.runCalls.map((c) => c.issueUrl)).toEqual([
      'https://github.com/acme/alpha/issues/2',
      'https://github.com/acme/alpha/issues/3',
    ])
    expect(h.logs.find((l) => l.event === 'issue_blocked')).toEqual({
      ts: '2026-11-04T00:00:00.000Z',
      event: 'issue_blocked',
      ref: 'acme/alpha#1',
      openBlockers: 2,
    })
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      blocked: 1,
      skipped: 0,
      driven: 2,
    })
  })

  it('前置关闭后下一轮 openBlockers 归零 → 自动接单', async () => {
    let blockers = 1
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([{ ...listed(10), openBlockers: blockers }]),
    })

    const first = await pollOnce(h.deps)
    expect(first.stats.blocked).toBe(1)
    expect(first.stats.driven).toBe(0)

    blockers = 0
    const second = await pollOnce(h.deps)
    expect(second.stats.blocked).toBe(0)
    expect(second.stats.driven).toBe(1)
    expect(h.runCalls).toHaveLength(1)
  })

  it('已有非终态 Task 不受 openBlockers 阻塞；S-ABANDONED 重驱动新建单则受阻塞', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () =>
        issueList([
          { ...listed(1), openBlockers: 3 },
          { ...listed(2), openBlockers: 2 },
        ]),
      taskStatus: async (ref) => {
        if (ref === 'acme/alpha#1') return 'S-DEVELOPING'
        if (ref === 'acme/alpha#2') return 'S-ABANDONED'
        return undefined
      },
      redriveCandidate: async (ref) =>
        ref === 'acme/alpha#2'
          ? {
              previousTaskId: 'prev-2',
              externalRef: ref,
              prUrl: 'https://github.com/acme/alpha/pull/9',
              prNumber: 9,
              closedAt: '2026-11-03T00:00:00Z',
            }
          : undefined,
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.blocked).toBe(1)
    expect(round.stats.driven).toBe(1)
    expect(h.runCalls.map((c) => c.issueUrl)).toEqual(['https://github.com/acme/alpha/issues/1'])
  })

  it('repo.issue_dependency_check = off 时放行带阻塞前置的 issue', async () => {
    const h = harness({
      listRepos: async () => [{ ...REPO_A, issue_dependency_check: 'off' }],
      listIssues: async () => issueList([{ ...listed(5), openBlockers: 4 }]),
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.blocked).toBe(0)
    expect(round.stats.driven).toBe(1)
  })

  it('扫描放行到 runIssue 认领期间刚被挂上依赖 → 记为 issue_blocked 而非 issue_error', async () => {
    const signals = fakeSignals()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([{ ...listed(8), openBlockers: 0 }]),
      runIssue: async () => ok<PollIssueOutcome>({ created: false, openBlockers: 1 }),
    })

    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(false)
    expect(h.logs.some((l) => l.event === 'issue_driven')).toBe(false)
    expect(h.logs.find((l) => l.event === 'issue_blocked')).toMatchObject({
      ref: 'acme/alpha#8',
      openBlockers: 1,
    })
  })
})

describe('managed 引擎分派', () => {
  const REPO_M: RepoRow = {
    id: 'repo-m',
    remote_url: 'https://github.com/acme/managed.git',
    default_branch: 'main',
    issue_label: 'keel',
    ingress_engine: 'managed',
    local_path: '/x',
  }

  it('预检成功且无既有 workflow 时产出带 managed 参数的驱动请求，且不查 legacy taskStatus', async () => {
    const taskStatus = vi.fn(async () => undefined)
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues: async () => issueList([listed(12)]),
      taskStatus,
      managed: {
        preflight: async () =>
          ok({ routePackagePath: '/pkg/route.json', scopePaths: ['src', 'docs'] }),
        workflowStatus: async () => undefined,
      },
    })

    const round = await scanOnce(h.deps)
    expect(round.stats.errors).toBe(0)
    expect(round.stats.skipped).toBe(0)
    expect(taskStatus).not.toHaveBeenCalled()
    expect(round.drives).toEqual([
      {
        externalRef: 'acme/managed#12',
        priority: 'work',
        input: {
          issueUrl: 'https://github.com/acme/managed/issues/12',
          repoId: 'repo-m',
          label: 'keel',
          managed: {
            externalRef: 'acme/managed#12',
            issueNumber: 12,
            remoteUrl: 'https://github.com/acme/managed.git',
            routePackagePath: '/pkg/route.json',
            scopePaths: ['src', 'docs'],
          },
        },
      },
    ])
  })

  it('预检失败记 repo_error 且跳过 listIssues，不影响同一轮其他 legacy 仓库', async () => {
    const listIssues = vi.fn(async (repo: RepoRow) =>
      repo.id === 'repo-a' ? issueList([listed(3)]) : issueList([listed(99)]),
    )
    const h = harness({
      listRepos: async () => [REPO_M, REPO_A],
      listIssues,
      managed: {
        preflight: async () => err(makeError('WORKSPACE_ERROR', 'missing local_path')),
        workflowStatus: async () => undefined,
      },
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.errors).toBe(1)
    expect(round.stats.driven).toBe(1)
    expect(listIssues).toHaveBeenCalledTimes(1)
    expect(listIssues).toHaveBeenCalledWith(REPO_A)
    expect(h.logs.find((l) => l.event === 'repo_error')).toMatchObject({
      repo: 'acme/managed',
      kind: 'WORKSPACE_ERROR',
    })
    expect(h.runCalls).toHaveLength(1)
    expect(h.runCalls[0]?.repoId).toBe('repo-a')
  })

  it.each(['RUNNING', 'DONE', 'CLAIMED', 'LEGACY_OWNED'])(
    'workflowStatus 返回 %s 时跳过且递增 skipped',
    async (status) => {
      const h = harness({
        listRepos: async () => [REPO_M],
        listIssues: async () => issueList([listed(5)]),
        managed: {
          preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
          workflowStatus: async () => status,
        },
      })

      const round = await pollOnce(h.deps)
      expect(round.stats.skipped).toBe(1)
      expect(round.stats.driven).toBe(0)
      expect(h.runCalls).toEqual([])
    },
  )

  it('未注入 deps.managed 时，managed 仓库记 repo_error', async () => {
    const listIssues = vi.fn(async () => issueList([listed(1)]))
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues,
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.errors).toBe(1)
    expect(listIssues).not.toHaveBeenCalled()
    expect(h.logs.find((l) => l.event === 'repo_error')).toMatchObject({
      repo: 'acme/managed',
      kind: 'CAPABILITY_UNSUPPORTED',
    })
  })

  it('存在未关闭前置依赖且检查开启时，记 issue_blocked 且不驱动', async () => {
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues: async () => issueList([{ ...listed(15), openBlockers: 2 }]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
        workflowStatus: async () => undefined,
      },
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.blocked).toBe(1)
    expect(round.stats.driven).toBe(0)
    expect(h.runCalls).toEqual([])
    expect(h.logs.find((l) => l.event === 'issue_blocked')).toMatchObject({
      ref: 'acme/managed#15',
      openBlockers: 2,
    })
  })

  it.each(['PAUSED', 'DONE'] as const)(
    '%s 且存在 PR 未合并关闭候选 → 产出的 drive 携带 managed.redrive',
    async (previousStatus) => {
      const candidate = {
        previousWorkflowId: 'wf-prev',
        previousStatus,
        prNumber: 5,
        prUrl: 'https://github.com/acme/managed/pull/5',
      }
      const h = harness({
        listRepos: async () => [REPO_M],
        listIssues: async () => issueList([listed(12)]),
        managed: {
          preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
          workflowStatus: async () => previousStatus,
          redriveCandidate: async () => candidate,
        },
      })

      const round = await scanOnce(h.deps)
      expect(round.stats.skipped).toBe(0)
      expect(round.drives).toHaveLength(1)
      expect(round.drives[0]?.input.managed?.redrive).toEqual(candidate)
    },
  )

  it('PAUSED 但 redriveCandidate 返回 undefined → 跳过且递增 skipped', async () => {
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues: async () => issueList([listed(12)]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
        workflowStatus: async () => 'PAUSED',
        redriveCandidate: async () => undefined,
      },
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.skipped).toBe(1)
    expect(round.stats.driven).toBe(0)
    expect(h.runCalls).toEqual([])
  })

  it('FAILED 状态不调用 redriveCandidate，直接跳过', async () => {
    const redriveCandidate = vi.fn(async () => undefined)
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues: async () => issueList([listed(12)]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
        workflowStatus: async () => 'FAILED',
        redriveCandidate,
      },
    })

    const round = await pollOnce(h.deps)
    expect(redriveCandidate).not.toHaveBeenCalled()
    expect(round.stats.skipped).toBe(1)
    expect(round.stats.driven).toBe(0)
  })

  it('未提供 redriveCandidate 时，PAUSED 状态直接跳过', async () => {
    const h = harness({
      listRepos: async () => [REPO_M],
      listIssues: async () => issueList([listed(12)]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/pkg/route.json', scopePaths: ['*'] }),
        workflowStatus: async () => 'PAUSED',
      },
    })

    const round = await pollOnce(h.deps)
    expect(round.stats.skipped).toBe(1)
    expect(round.stats.driven).toBe(0)
  })
})

describe('优先级分桶与桶内防饿死调度', () => {
  it('scanOnce 将外部等待态排在活跃推进之后、保持桶内稳定且不丢 openRefs 与去重', async () => {
    const statuses: Record<
      string,
      | 'S-PR_OPEN'
      | 'S-HUMAN_REVIEW'
      | 'S-NEED_CLARIFICATION'
      | 'S-NEW'
      | 'S-RFC_READY'
      | 'S-DEVELOPING'
      | 'S-ABANDONED'
      | undefined
    > = {
      'acme/alpha#1': 'S-PR_OPEN',
      'acme/alpha#2': 'S-HUMAN_REVIEW',
      'acme/alpha#3': 'S-NEED_CLARIFICATION',
      'acme/alpha#4': undefined,
      'acme/alpha#5': 'S-NEW',
      'acme/alpha#6': 'S-RFC_READY',
      'acme/alpha#7': 'S-DEVELOPING',
      'acme/alpha#8': 'S-ABANDONED',
    }
    const redrive: RedriveCandidate = {
      previousTaskId: 'prev-8',
      externalRef: 'acme/alpha#8',
      prUrl: 'https://github.com/acme/alpha/pull/80',
      prNumber: 80,
      closedAt: '2026-11-12T02:00:00Z',
    }
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([1, 2, 3, 4, 5, 6, 7, 8].map((n) => listed(n))),
      taskStatus: async (ref) => statuses[ref],
      redriveCandidate: async (ref) => (ref === 'acme/alpha#8' ? redrive : undefined),
      listPrOpenTasks: async () => [
        {
          taskId: 'task-1',
          externalRef: 'acme/alpha#1',
          repoId: 'repo-a',
          remoteUrl: REPO_A.remote_url,
        },
        {
          taskId: 'task-9',
          externalRef: 'acme/alpha#9',
          repoId: 'repo-a',
          remoteUrl: REPO_A.remote_url,
        },
      ],
    })

    const scan = await scanOnce(h.deps)

    expect(scan.drives.map((d) => [d.externalRef, d.priority])).toEqual([
      ['acme/alpha#4', 'work'],
      ['acme/alpha#5', 'work'],
      ['acme/alpha#6', 'work'],
      ['acme/alpha#7', 'work'],
      ['acme/alpha#8', 'work'],
      ['acme/alpha#1', 'wait'],
      ['acme/alpha#2', 'wait'],
      ['acme/alpha#3', 'wait'],
      ['acme/alpha#9', 'wait'],
    ])
    // open issue #1 已入 waitDrives，listPrOpenTasks 不重复入队
    expect(scan.drives.filter((d) => d.externalRef === 'acme/alpha#1')).toHaveLength(1)
    expect(scan.stats.prOpen).toBe(2)
    // openRefs 仍包含所有扫描到的 open issue，避免触发多余对账请求
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      expect(scan.openRefs.has(`acme/alpha#${n}`)).toBe(true)
    }
  })

  it('runPollerForever：3 张 S-PR_OPEN 排在新 issue 前面且 concurrency=3 时，新 issue 首轮即被调度', async () => {
    const signals = fakeSignals()
    const slow = deferred<Result<PollIssueOutcome>>()
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2), listed(3), listed(4)]),
      taskStatus: async (ref) => (ref === 'acme/alpha#4' ? undefined : 'S-PR_OPEN'),
      runIssue: (input) => {
        h.runCalls.push(input)
        return slow.promise
      },
    })

    const running = runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      concurrency: 3,
      sleep: async () => {
        signals.fire('SIGTERM')
      },
    })

    await vi.waitFor(() => expect(h.logs.some((l) => l.event === 'poll')).toBe(true))
    expect(h.runCalls.map((c) => c.issueUrl)).toEqual([
      'https://github.com/acme/alpha/issues/4',
      'https://github.com/acme/alpha/issues/1',
      'https://github.com/acme/alpha/issues/2',
    ])
    expect(h.logs.find((l) => l.event === 'poll')).toMatchObject({
      scheduled: 3,
      deferred: 1,
      inFlight: 3,
    })

    slow.resolve(ok<PollIssueOutcome>({ created: false }))
    await running
  })

  it('runPollerForever：4 张 S-PR_OPEN、concurrency=2 连续两轮轮转调度，全部被观察且不饿死', async () => {
    const signals = fakeSignals()
    const perRound: string[][] = []
    let currentRound: string[] = []
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2), listed(3), listed(4)]),
      taskStatus: async () => 'S-PR_OPEN',
      runIssue: async (input) => {
        h.runCalls.push(input)
        currentRound.push(input.issueUrl.split('/').at(-1) ?? '')
        return ok<PollIssueOutcome>({ created: false })
      },
    })

    let sleeps = 0
    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      concurrency: 2,
      sleep: async () => {
        perRound.push(currentRound)
        currentRound = []
        sleeps += 1
        if (sleeps === 2) signals.fire('SIGTERM')
      },
    })

    expect(perRound).toEqual([
      ['1', '2'],
      ['3', '4'],
    ])
  })

  it('runPollerForever：跨轮出现新 work 单时，即便有未调度过的 wait 单，新 work 单仍严格优先', async () => {
    const signals = fakeSignals()
    let scanRound = 0
    const roundCalls: string[][] = []
    let currentCalls: string[] = []
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => {
        scanRound += 1
        // 第 1 轮：3 张 S-PR_OPEN (#1,#2,#3)，#3 被 deferred
        // 第 2 轮：新来 1 张待开发单 (#4) 与已有 S-PR_OPEN (#1,#2,#3)
        return scanRound === 1
          ? issueList([listed(1), listed(2), listed(3)])
          : issueList([listed(1), listed(2), listed(3), listed(4)])
      },
      taskStatus: async (ref) => (ref === 'acme/alpha#4' ? undefined : 'S-PR_OPEN'),
      runIssue: async (input) => {
        currentCalls.push(input.issueUrl.split('/').at(-1) ?? '')
        return ok<PollIssueOutcome>({ created: false })
      },
    })

    let sleeps = 0
    await runPollerForever(h.deps, {
      intervalMs: 1,
      signals: signals.source,
      concurrency: 2,
      sleep: async () => {
        roundCalls.push(currentCalls)
        currentCalls = []
        sleeps += 1
        if (sleeps === 2) signals.fire('SIGTERM')
      },
    })

    // 第 1 轮调度 #1, #2（#3 未调度）；第 2 轮新到的 work 单 #4 必须排在从未调度的 #3 之前
    expect(roundCalls).toEqual([
      ['1', '2'],
      ['4', '3'],
    ])
  })
})
