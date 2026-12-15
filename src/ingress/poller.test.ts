/**
 * 轮询核心单测（纯 managed 引擎）—— 全部注入依赖，不碰数据库、不碰真实 GitHub。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { GitHubProvider, type IssueList, type ListedIssue } from '../fact/github-provider.js'
import {
  createDriveScheduler,
  createStopToken,
  DEFAULT_DRIVE_CONCURRENCY,
  type DriveRequest,
  interruptibleSleep,
  orderDrivesForRound,
  type PollerDeps,
  type PollerSignalSource,
  type PollIssueInput,
  type PollIssueOutcome,
  pollOnce,
  type RepoRow,
  runPollerForever,
  scanOnce,
} from './poller.js'
import type { IngestedTask, IssueState } from './reconcile.js'

const REPO_A: RepoRow = {
  id: 'repo-a',
  remote_url: 'https://github.com/acme/alpha.git',
  default_branch: 'main',
  issue_label: 'keel',
  ingress_engine: 'managed',
}

const REPO_B: RepoRow = {
  id: 'repo-b',
  remote_url: 'git@github.com:acme/beta.git',
  default_branch: 'main',
  issue_label: 'triage',
  ingress_engine: 'managed',
}

function listed(number: number, openBlockers?: number): ListedIssue {
  return {
    number,
    title: `issue ${number}`,
    state: 'open',
    isPullRequest: false,
    labels: [],
    ...(openBlockers === undefined ? {} : { openBlockers }),
  }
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
    managed: {
      preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
      workflowStatus: async () => undefined,
    },
    runIssue: async (input) => {
      runCalls.push(input)
      return ok<PollIssueOutcome>({ created: true })
    },
    reconcile: {
      listIngestedTasks: async () => [],
      issueState: async () => ok<IssueState>({ state: 'open', closedAt: null }),
      cancelTask: async () =>
        ok({ advanced: true, transitionId: 'ManagedWorkflowCancelled', reason: null }),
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

function drive(number: number, priority: 'work' | 'wait' = 'work'): DriveRequest {
  return {
    externalRef: `acme/alpha#${number}`,
    priority,
    input: {
      issueUrl: `https://github.com/acme/alpha/issues/${number}`,
      repoId: 'repo-a',
      label: 'keel',
      managed: {
        externalRef: `acme/alpha#${number}`,
        issueNumber: number,
        remoteUrl: 'https://github.com/acme/alpha.git',
        routePackagePath: '/tmp/route.json',
        scopePaths: ['*'],
      },
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('pollOnce · managed 仓库扫描与驱动判定', () => {
  it('同一 host 上一个仓库被拒绝，仍接单另一个可访问仓库，已见 open 的 Issue 无需回查', async () => {
    const issueState = vi.fn(async () => ok<IssueState>({ state: 'open', closedAt: null }))
    const h = harness({
      listIssues: async (repo) =>
        repo.id === REPO_A.id ? issueList([listed(11)]) : err(makeError('AUTH_FAILED', 'HTTP 403')),
    })
    const report = vi.fn(async () => undefined)
    await pollOnce(
      {
        ...h.deps,
        reconcile: {
          ...h.deps.reconcile,
          issueState,
          listIngestedTasks: async () =>
            [REPO_A, REPO_B].map((repo) => ({
              taskId: repo.id,
              status: 'READY',
              externalRef: repo === REPO_A ? 'acme/alpha#11' : 'acme/beta#11',
              remoteUrl: repo.remote_url,
            })),
        },
      },
      { hostCredentials: { refresh: async () => true, report } },
    )
    expect(h.runCalls.map((req) => req.repoId)).toEqual([REPO_A.id])
    expect(issueState).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith([], [REPO_B.id], [])
  })

  it('截断仓库不触发缺席清理，完整仓库仍独立触发；后续完整扫描才确认缺席', async () => {
    const scanned: { repoId: string; issueNumbers: readonly number[] }[] = []
    let firstScan = true
    const h = harness({
      listIssues: async (repo) =>
        firstScan
          ? repo.id === REPO_A.id
            ? issueList([listed(11)], true)
            : issueList([listed(21)])
          : issueList([listed(11)]),
      intakeVisibility: {
        onRepoOpenIssuesScanned: async (repoId, issueNumbers) => {
          scanned.push({ repoId, issueNumbers })
        },
      },
    })

    await scanOnce(h.deps)

    expect(scanned).toEqual([{ repoId: REPO_B.id, issueNumbers: [21] }])

    scanned.length = 0
    firstScan = false
    await scanOnce(h.deps)

    expect(scanned).toEqual([
      { repoId: REPO_A.id, issueNumbers: [11] },
      { repoId: REPO_B.id, issueNumbers: [11] },
    ])
  })

  it('每个仓库用自己的 issue_label 扫描并传入 managed 参数', async () => {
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
    expect(h.runCalls).toHaveLength(2)
    expect(h.runCalls[0]?.managed.externalRef).toBe('acme/alpha#1')
    expect(h.runCalls[1]?.managed.externalRef).toBe('acme/beta#1')
  })

  it('已存在非终态或终态 workflow 时跳过（除非满足 redrive）', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1), listed(2), listed(3)]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
        workflowStatus: async (_repoId, ref) => {
          if (ref.endsWith('#1')) return 'DONE'
          if (ref.endsWith('#2')) return 'READY'
          return undefined
        },
      },
    })

    const res = await pollOnce(h.deps)
    expect(res.stats.skipped).toBe(2)
    expect(res.stats.driven).toBe(1)
    expect(h.runCalls.map((c) => c.managed.externalRef)).toEqual(['acme/alpha#3'])
  })

  it('历史遗留 legacy 仓库记录 repo_error 并跳过，不影响同轮 managed 仓库', async () => {
    const legacyRepo: RepoRow = { ...REPO_A, id: 'repo-legacy', ingress_engine: 'legacy' }
    const h = harness({
      listRepos: async () => [legacyRepo, REPO_B],
      listIssues: async (repo) => {
        if (repo.id === 'repo-legacy') throw new Error('legacy repo should not list issues')
        return issueList([listed(5)])
      },
    })

    const res = await pollOnce(h.deps)
    expect(res.stats.errors).toBe(1)
    expect(res.stats.driven).toBe(1)
    expect(logText(h.logs)).toContain('legacy-v01 引擎已移除')
  })

  it('PAUSED 且满足 redriveCandidate 时携带 redrive 上下文重驱动', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(10)]),
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
        workflowStatus: async () => 'PAUSED',
        redriveCandidate: async () => ({
          previousWorkflowId: 'wf-old',
          previousStatus: 'PAUSED',
          prNumber: 77,
          prUrl: 'https://github.com/acme/alpha/pull/77',
        }),
      },
    })

    const res = await pollOnce(h.deps)
    expect(res.stats.driven).toBe(1)
    expect(h.runCalls[0]?.managed.redrive).toMatchObject({
      previousWorkflowId: 'wf-old',
      prNumber: 77,
    })
  })

  it('存在未关闭前置依赖且检查开启时记录 issue_blocked 并跳过', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(7, 2)]),
    })
    const res = await pollOnce(h.deps)
    expect(res.stats.blocked).toBe(1)
    expect(res.stats.driven).toBe(0)
    expect(h.runCalls).toHaveLength(0)
  })

  it('#589 原生前置未满足不接单，解除后只驱动一次，再扫复用已登记的原单', async () => {
    let blockers = 2
    const accepted = new Set<string>()
    const sentNativeBlockers: number[] = []
    const provider = new GitHubProvider({
      apiRoot: 'https://synthetic.invalid',
      token: 'fixture-not-a-credential',
      fetchFn: async (target, init) => {
        const url = new URL(String(target))
        expect(url.origin).toBe('https://synthetic.invalid')
        expect(url.pathname).toBe('/repos/acme/alpha/issues')
        expect(init?.method ?? 'GET').toBe('GET')
        sentNativeBlockers.push(blockers)
        return Response.json([
          {
            number: 7,
            title: 'wait for actual blocker result',
            state: 'open',
            labels: [{ name: 'keel' }],
            issue_dependencies_summary: { blocked_by: blockers },
          },
        ])
      },
    })
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async (repo) => provider.listOpenIssues(repo.remote_url, repo.issue_label),
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
        workflowStatus: async (_repoId, ref) => (accepted.has(ref) ? 'READY' : undefined),
      },
      runIssue: async (input) => {
        h.runCalls.push(input)
        accepted.add(input.managed.externalRef)
        return ok<PollIssueOutcome>({ created: true })
      },
    })
    expect((await pollOnce(h.deps)).stats.blocked).toBe(1)
    blockers = 1
    expect((await pollOnce(h.deps)).stats.blocked).toBe(1)
    expect(h.runCalls).toHaveLength(0)
    blockers = 0
    expect((await pollOnce(h.deps)).stats.driven).toBe(1)
    expect((await pollOnce(h.deps)).stats.skipped).toBe(1)
    expect(h.runCalls.map((call) => call.managed.externalRef)).toEqual(['acme/alpha#7'])
    expect(sentNativeBlockers).toEqual([2, 1, 0, 0])
    expect(
      h.logs
        .filter(({ event }) => event === 'issue_blocked')
        .map(({ ref, openBlockers }) => ({
          ref,
          openBlockers,
        })),
    ).toEqual([
      { ref: 'acme/alpha#7', openBlockers: 2 },
      { ref: 'acme/alpha#7', openBlockers: 1 },
    ])
  })

  it('#589 BASE-INGRESS-01 A/B：只更改合成仓库的依赖检查，记录条件、停止与恢复', async () => {
    const trace = async (check: 'on' | 'off') => {
      let blockers = 1
      const accepted = new Set<string>()
      const h = harness({
        listRepos: async () => [{ ...REPO_A, issue_dependency_check: check }],
        listIssues: async () => issueList([listed(7, blockers)]),
        managed: {
          preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
          workflowStatus: async (_id, ref) => (accepted.has(ref) ? 'READY' : undefined),
        },
        runIssue: async (input) => {
          h.runCalls.push(input)
          accepted.add(input.managed.externalRef)
          return ok<PollIssueOutcome>({ created: true })
        },
      })
      const results = []
      for (const input of [1, 0, 0]) {
        blockers = input
        const { stats } = await pollOnce(h.deps)
        results.push({
          open_blockers: input,
          blocked: stats.blocked,
          dispatched: stats.driven,
          skipped: stats.skipped,
        })
      }
      return {
        events: h.logs
          .filter((line) => line.event === 'issue_blocked')
          .map((line) => ({ ref: line.ref, open_blockers: line.openBlockers })),
        results,
        dispatched: h.runCalls.map((call) => call.managed.externalRef),
      }
    }
    const baseline = await trace('on')
    // 仅测试夹具已有选项，不改任何仓库配置；对照证明该门能挡住同事实的过早接单。
    const variant = await trace('off')
    expect(baseline).toEqual(await trace('on'))
    expect(baseline.events).toEqual([{ ref: 'acme/alpha#7', open_blockers: 1 }])
    expect(variant.events).toEqual([])
    expect(baseline.results.map((step) => step.dispatched)).toEqual([0, 1, 0])
    expect(variant.results.map((step) => step.dispatched)).toEqual([1, 0, 0])
    expect(baseline.dispatched).toEqual(['acme/alpha#7'])
    expect(variant.dispatched).toEqual(baseline.dispatched)
  })

  it('repo.issue_dependency_check = off 时放行阻塞前置', async () => {
    const h = harness({
      listRepos: async () => [{ ...REPO_A, issue_dependency_check: 'off' }],
      listIssues: async () => issueList([listed(7, 2)]),
    })
    const res = await pollOnce(h.deps)
    expect(res.stats.blocked).toBe(0)
    expect(res.stats.driven).toBe(1)
  })

  it('单个仓库预检或拉取失败不影响同一轮其他仓库', async () => {
    const h = harness({
      listIssues: async (repo) => {
        if (repo.id === 'repo-a') {
          return err(makeError('HARNESS_UNAVAILABLE', 'https://x-access-token:secret@github.com'))
        }
        return issueList([listed(8)])
      },
    })
    const res = await pollOnce(h.deps)
    expect(res.stats.errors).toBe(1)
    expect(res.stats.driven).toBe(1)
    expect(logText(h.logs)).not.toContain('secret')
    expect(logText(h.logs)).toContain('***@')
  })
})

describe('对账 · 已关闭 issue 的 workflow', () => {
  it('不在 open 列表里的非终态 workflow 若远端 issue 已关闭则取消', async () => {
    const tasks: IngestedTask[] = [
      {
        taskId: 'wf-1',
        status: 'READY',
        externalRef: 'acme/alpha#9',
        remoteUrl: REPO_A.remote_url,
        engine: 'managed',
      },
    ]
    const cancelled: string[] = []
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([]),
      reconcile: {
        listIngestedTasks: async () => tasks,
        issueState: async () =>
          ok<IssueState>({ state: 'closed', closedAt: '2026-11-04T00:00:00Z' }),
        cancelTask: async (t) => {
          cancelled.push(t.taskId)
          return ok({ advanced: true, transitionId: 'ManagedWorkflowCancelled', reason: null })
        },
        redactDetail: (d) => d,
        now: () => '2026-11-04T00:00:00Z',
        log: () => undefined,
      },
    })

    const res = await pollOnce(h.deps)
    expect(cancelled).toEqual(['wf-1'])
    expect(res.stats.reconcile.cancelled).toBe(1)
  })
})

describe('createDriveScheduler / runPollerForever / interruptibleSleep', () => {
  it('同名仓库与 Issue 号位于不同 host 时可同时占用两个执行位', async () => {
    const h = harness()
    const sched = createDriveScheduler(h.deps, { concurrency: 2 })
    const first = drive(7)
    const second = {
      ...first,
      input: {
        ...first.input,
        repoId: 'enterprise',
        issueUrl: 'https://github.example.test/acme/alpha/issues/7',
        managed: {
          ...first.input.managed,
          remoteUrl: 'https://github.example.test/acme/alpha.git',
        },
      },
    }
    expect(sched.schedule(first)).toBe('scheduled')
    expect(sched.schedule(second)).toBe('scheduled')
    await sched.drain()
    expect(h.runCalls).toHaveLength(2)
  })

  it('有界并发限制与在途去重', async () => {
    const gate = deferred<Result<PollIssueOutcome>>()
    const h = harness({
      runIssue: async () => gate.promise,
    })
    const sched = createDriveScheduler(h.deps, { concurrency: 2 })
    expect(sched.schedule(drive(1))).toBe('scheduled')
    expect(sched.schedule(drive(1))).toBe('in_flight')
    expect(sched.schedule(drive(2))).toBe('scheduled')
    expect(sched.schedule(drive(3))).toBe('at_capacity')
    gate.resolve(ok({ created: true }))
    await sched.drain()
    expect(sched.inFlight).toBe(0)
  })

  it('scanOnce 只扫描不驱动', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1)]),
    })
    const scan = await scanOnce(h.deps)
    expect(scan.drives).toHaveLength(1)
    expect(h.runCalls).toHaveLength(0)
  })

  it('preflight 返回 WORKSPACE_ERROR 时记录仓库级阻塞且不扫描或派发 issue (#304)', async () => {
    let listIssuesCalls = 0
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => {
        listIssuesCalls += 1
        return issueList([listed(1), listed(2)])
      },
      managed: {
        preflight: async () =>
          err(
            makeError(
              'WORKSPACE_ERROR',
              'KEEL_HOME 推导的 managed worktree_root 位于绑定仓库工作树内；请将 KEEL_HOME 设为仓库外路径后重启服务',
            ),
          ),
        workflowStatus: async () => undefined,
      },
    })
    const scan1 = await scanOnce(h.deps)
    const scan2 = await scanOnce(h.deps)
    expect(listIssuesCalls).toBe(0)
    expect(scan1.drives).toHaveLength(0)
    expect(scan2.drives).toHaveLength(0)
    expect(scan1.stats.errors).toBe(1)
    expect(scan2.stats.errors).toBe(1)
    expect(h.logs.filter((l) => l.event === 'repo_error')).toHaveLength(2)
    expect(logText(h.logs)).toContain('WORKSPACE_ERROR')
    expect(logText(h.logs)).toContain('KEEL_HOME')
  })

  it('interruptibleSleep 退订后不随轮次累积监听', async () => {
    const stop = createStopToken()
    for (let i = 0; i < 5; i++) {
      await interruptibleSleep(1, stop)
    }
    expect(stop.listenerCount).toBe(0)
  })

  it('orderDrivesForRound 优先 work 并按最近调度轮次防饿死', () => {
    const d1 = drive(1, 'work')
    const d2 = drive(2, 'work')
    const w1 = drive(3, 'wait')
    const ordered = orderDrivesForRound([w1, d1, d2], new Map([[d1.input.issueUrl, 5]]))
    expect(ordered.map((d) => d.externalRef)).toEqual([
      'acme/alpha#2',
      'acme/alpha#1',
      'acme/alpha#3',
    ])
  })

  it('runPollerForever 收到 SIGTERM 后 drain 在途任务并退出', async () => {
    const handlers = new Map<'SIGTERM' | 'SIGINT', () => void>()
    const signals: PollerSignalSource = {
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    }
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(1)]),
    })
    await runPollerForever(h.deps, {
      concurrency: DEFAULT_DRIVE_CONCURRENCY,
      signals,
      sleep: async () => {
        handlers.get('SIGTERM')?.()
      },
    })
    expect(h.runCalls).toHaveLength(1)
    expect(logText(h.logs)).toContain('"state":"stopped"')
  })

  it('活跃基线锁超时记录 issue_waiting_baseline_lock 与可见性回调，释放后下一轮接单清理；遗留死锁仍报 issue_error (#305)', async () => {
    const events: string[] = []
    let lockHeld = true
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(10)]),
      runIssue: async (input) => {
        h.runCalls.push(input)
        if (lockHeld) {
          return err(
            makeError(
              'WORKSPACE_ERROR',
              '[lock_timeout] 等待仓库基线锁超时: holder="pid=24680 host=h op=managed-baseline alive=yes" hint="pnpm keel unlock repo-a"',
            ),
          )
        }
        return ok({ created: true })
      },
      intakeVisibility: {
        onWaitingBaselineLock: async (ctx) => {
          events.push(`wait:${ctx.externalRef}`)
        },
        onAcceptedOrExisting: async (ctx) => {
          events.push(`accepted:${ctx.externalRef}`)
        },
      },
    })

    const round1 = await pollOnce(h.deps)
    expect(round1.stats.errors).toBe(0)
    expect(events).toEqual(['wait:acme/alpha#10'])
    expect(h.logs.some((l) => l.event === 'issue_waiting_baseline_lock')).toBe(true)
    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(false)

    // 并发调度路径也遵循相同行为
    const sched = createDriveScheduler(h.deps, { concurrency: 1 })
    expect(sched.schedule(drive(10))).toBe('scheduled')
    await sched.drain()
    expect(h.logs.filter((l) => l.event === 'issue_waiting_baseline_lock')).toHaveLength(2)
    expect(h.logs.some((l) => l.event === 'issue_error')).toBe(false)

    // 锁释放后下一轮自动接单并清理可见性状态
    lockHeld = false
    const round2 = await pollOnce(h.deps)
    expect(round2.stats.ingested).toBe(1)
    expect(events).toContain('accepted:acme/alpha#10')

    // 持有者已退出的遗留锁仍记为 issue_error 供排查
    const deadErr = makeError(
      'WORKSPACE_ERROR',
      '[lock_timeout] 等待锁超时: holder="pid=99999 host=h op=managed-baseline alive=no" hint="pnpm keel unlock repo-a --force --pid 99999"',
    )
    const deadHarness = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () => issueList([listed(11)]),
      runIssue: async () => err(deadErr),
    })
    const deadRound = await pollOnce(deadHarness.deps)
    expect(deadRound.stats.errors).toBe(1)
    expect(deadHarness.logs.some((l) => l.event === 'issue_error')).toBe(true)
  })

  it('多窗口续扫突破单窗口截断并在接单前后故障或漏 webhook 后一轮内幂等恢复 (#512)', async () => {
    const seenStartPages: number[] = []
    const existingRefs = new Set<string>()
    let failFirstDrive = true

    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async (_repo, scanOpts) => {
        const startPage = scanOpts?.startPage ?? 1
        seenStartPages.push(startPage)
        if (startPage === 1) {
          return issueList([listed(101), listed(102)], true)
        }
        return issueList([listed(102), listed(1001)], false)
      },
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['*'] }),
        workflowStatus: async (_repoId, externalRef) =>
          existingRefs.has(externalRef) ? 'READY' : undefined,
      },
      runIssue: async (input) => {
        h.runCalls.push(input)
        if (input.managed.externalRef === 'acme/alpha#1001' && failFirstDrive) {
          failFirstDrive = false
          return err(makeError('HARNESS_UNAVAILABLE', 'simulated intake write failure'))
        }
        existingRefs.add(input.managed.externalRef)
        return ok({ created: true })
      },
    })

    const round1 = await pollOnce(h.deps)
    expect(seenStartPages).toEqual([1, 11])
    expect(round1.stats.truncated).toBe(false)
    expect(round1.stats.scanned).toBe(3)
    expect(round1.stats.ingested).toBe(2)
    expect(round1.stats.errors).toBe(1)

    // 漏 webhook / 接单前故障恢复：下一轮 poller 仅重新驱动失败项 #1001，已接单 #101/#102 零重复创建
    const round2 = await pollOnce(h.deps)
    expect(round2.stats.ingested).toBe(1)
    expect(round2.stats.skipped).toBe(2)
    expect(round2.stats.errors).toBe(0)
    expect(h.runCalls.filter((c) => c.managed.externalRef === 'acme/alpha#1001')).toHaveLength(2)
    expect(h.runCalls.filter((c) => c.managed.externalRef === 'acme/alpha#101')).toHaveLength(1)
  })

  it('#565 reconcileSources 合并漏接有界补接驱动、注入 firstEligibleAt 并拦截已撤销/已关闭驱动', async () => {
    const h = harness({
      listRepos: async () => [REPO_A],
      listIssues: async () =>
        issueList([
          {
            number: 1,
            title: 'Normal drive',
            state: 'open',
            isPullRequest: false,
            labels: ['keel'],
          },
          {
            number: 2,
            title: 'Blocked drive',
            state: 'open',
            isPullRequest: false,
            labels: ['keel'],
          },
        ]),
      reconcileSources: async ({ plannedDriveUrls }) => {
        expect([...plannedDriveUrls]).toEqual([
          'https://github.com/acme/alpha/issues/1',
          'https://github.com/acme/alpha/issues/2',
        ])
        return {
          backfillDrives: [
            {
              externalRef: 'acme/alpha#99',
              priority: 'work',
              input: {
                issueUrl: 'https://github.com/acme/alpha/issues/99',
                repoId: REPO_A.id,
                label: 'keel',
                managed: {
                  externalRef: 'acme/alpha#99',
                  issueNumber: 99,
                  remoteUrl: REPO_A.remote_url,
                  routePackagePath: '/tmp/route.json',
                  scopePaths: ['*'],
                  firstEligibleAt: '2026-10-01T00:00:00.000Z',
                  backfill: true,
                },
              },
            },
          ],
          blockedDriveUrls: new Set(['https://github.com/acme/alpha/issues/2']),
          enrichByIssueUrl: new Map([
            [
              'https://github.com/acme/alpha/issues/1',
              { firstEligibleAt: '2026-10-02T00:00:00.000Z', backfill: false },
            ],
          ]),
        }
      },
    })

    const res = await pollOnce(h.deps)
    expect(res.stats.ingested).toBe(2)
    expect(h.runCalls.map((c) => c.managed.externalRef)).toEqual(['acme/alpha#1', 'acme/alpha#99'])
    expect(h.runCalls[0]?.managed.firstEligibleAt).toBe('2026-10-02T00:00:00.000Z')
    expect(h.runCalls[0]?.managed.backfill).toBeUndefined()
    expect(h.runCalls[1]?.managed.firstEligibleAt).toBe('2026-10-01T00:00:00.000Z')
    expect(h.runCalls[1]?.managed.backfill).toBe(true)
  })
})
