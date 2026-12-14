import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok } from '../contracts/errors.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { recordDelegationPolicy } from '../control/managed/decision-store.js'
import { extractStageObligationSnapshot } from '../control/managed/requirement-obligations.js'
import type { ManagedTicketWorker } from '../control/managed/ticket-runtime.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
} from '../control/managed/workflow-runtime.js'
import type { ServiceComponent, ServiceSignalSource } from '../control/service/runtime.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'
import {
  acquireResidentLock,
  RESIDENT_LOCK_CLASS_ID,
  RESIDENT_LOCK_OBJ_IDS,
  type ResidentLock,
  type ResidentRole,
} from '../fact/resident-lock.js'
import type { DelegationPolicyVersion } from '../generated/managed.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../test-support/route-test-utils.js'
import { SERVICE_HELP, serveMain } from './service.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const PAST = '2025-01-01T00:00:00Z'
const WORKER_TOOLS = [
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  'Agent',
  'web_search',
  'fetch_content',
]

class FakeSignals implements ServiceSignalSource {
  private readonly handlers = new Map<'SIGTERM' | 'SIGINT', () => void>()

  on(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void {
    this.handlers.set(signal, handler)
  }

  off(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void {
    if (this.handlers.get(signal) === handler) this.handlers.delete(signal)
  }

  emit(signal: 'SIGTERM' | 'SIGINT'): void {
    this.handlers.get(signal)?.()
  }
}

async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

async function commitFile(cwd: string, path: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await git(cwd, 'add', path)
  await git(cwd, 'commit', '-m', `update ${path}`)
  return git(cwd, 'rev-parse', 'HEAD')
}

async function waitUntil(
  label: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 20_000,
  onTimeout?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const extra = onTimeout === undefined ? '' : `\n诊断: ${await onTimeout()}`
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${extra}`)
}

interface FakeIssue {
  readonly number: number
  title: string
  body: string
  state: 'open' | 'closed'
  closed_at: string | null
  labels: string[]
}

interface FakeComment {
  readonly id: number
  readonly issueNumber: number
  readonly body: string
  readonly created_at: string
}

interface FakePr {
  readonly number: number
  readonly html_url: string
  readonly state: 'open' | 'closed'
  readonly merged: boolean
  readonly headRef: string
  readonly headSha: string
  readonly baseRef: string
}

function createFakeGitHub(originBare: string) {
  const defaultCreatedAt = new Date().toISOString()
  const issues = new Map<number, FakeIssue>()
  const comments: FakeComment[] = []
  const prs: FakePr[] = []
  let nextCommentId = 100
  let nextPrNumber = 101

  const fetchFn: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input.toString()
    const url = new URL(rawUrl)
    const method = (init?.method ?? 'GET').toUpperCase()
    const pathname = url.pathname
    const jsonBody = () =>
      typeof init?.body === 'string' && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}
    const respond = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })

    if (method === 'GET' && pathname === '/user') {
      return respond(200, { login: 'keel-bot' })
    }

    if (method === 'GET' && pathname === '/repos/acme/widget/issues') {
      const page = Number(url.searchParams.get('page') ?? '1')
      const state = url.searchParams.get('state') ?? 'open'
      const label = url.searchParams.get('labels') ?? ''
      if (page > 1) return respond(200, [])
      const matched = [...issues.values()]
        .filter(
          (issue) =>
            (state === 'all' || issue.state === state) &&
            (label === '' || issue.labels.includes(label)),
        )
        .map((issue) => ({
          number: issue.number,
          title: issue.title,
          body: issue.body,
          state: issue.state,
          created_at: defaultCreatedAt,
          updated_at: issue.closed_at ?? defaultCreatedAt,
          closed_at: issue.closed_at,
          html_url: `https://github.com/acme/widget/issues/${issue.number}`,
          labels: issue.labels.map((name) => ({ name })),
        }))
      return respond(200, matched)
    }

    const eventsMatch = /^\/repos\/acme\/widget\/issues\/(\d+)\/events$/.exec(pathname)
    if (method === 'GET' && eventsMatch !== null) {
      return respond(200, [])
    }

    const issueMatch = /^\/repos\/acme\/widget\/issues\/(\d+)$/.exec(pathname)
    if (method === 'GET' && issueMatch !== null) {
      const issue = issues.get(Number(issueMatch[1]))
      if (issue === undefined) return respond(404, { message: 'Not Found' })
      return respond(200, {
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: issue.state,
        closed_at: issue.closed_at,
        html_url: `https://github.com/acme/widget/issues/${issue.number}`,
        labels: issue.labels.map((name) => ({ name })),
      })
    }

    const commentsMatch = /^\/repos\/acme\/widget\/issues\/(\d+)\/comments$/.exec(pathname)
    if (commentsMatch !== null) {
      const issueNumber = Number(commentsMatch[1])
      if (method === 'GET') {
        const page = Number(url.searchParams.get('page') ?? '1')
        if (page > 1) return respond(200, [])
        return respond(
          200,
          comments
            .filter((item) => item.issueNumber === issueNumber)
            .map((item) => ({
              id: item.id,
              body: item.body,
              user: { login: 'keel-bot' },
              created_at: item.created_at,
            })),
        )
      }
      if (method === 'POST') {
        const payload = jsonBody()
        const entry: FakeComment = {
          id: ++nextCommentId,
          issueNumber,
          body: String(payload.body ?? ''),
          created_at: new Date().toISOString(),
        }
        comments.push(entry)
        return respond(201, {
          id: entry.id,
          body: entry.body,
          user: { login: 'keel-bot' },
          created_at: entry.created_at,
        })
      }
    }

    if (pathname === '/repos/acme/widget/pulls') {
      if (method === 'GET') {
        const headParam = url.searchParams.get('head') ?? ''
        const state = url.searchParams.get('state') ?? 'open'
        const branch = headParam.includes(':') ? headParam.split(':').slice(1).join(':') : headParam
        const matched = prs
          .filter(
            (pr) =>
              (state === 'all' || pr.state === state) && (branch === '' || pr.headRef === branch),
          )
          .map((pr) => ({
            number: pr.number,
            html_url: pr.html_url,
            state: pr.state,
            merged: pr.merged,
            head: { ref: pr.headRef, sha: pr.headSha, repo: { full_name: 'acme/widget' } },
            base: { ref: pr.baseRef },
          }))
        return respond(200, matched)
      }
      if (method === 'POST') {
        const payload = jsonBody()
        const headRef = String(payload.head ?? '')
        const baseRef = String(payload.base ?? 'main')
        const headSha = await git(originBare, 'rev-parse', `refs/heads/${headRef}`)
        const pr: FakePr = {
          number: nextPrNumber++,
          html_url: `https://github.com/acme/widget/pull/${nextPrNumber - 1}`,
          state: 'open',
          merged: false,
          headRef,
          headSha,
          baseRef,
        }
        prs.push(pr)
        return respond(201, {
          number: pr.number,
          html_url: pr.html_url,
          state: pr.state,
          merged: pr.merged,
          head: { ref: pr.headRef, sha: pr.headSha },
          base: { ref: pr.baseRef },
        })
      }
    }

    const prMatch = /^\/repos\/acme\/widget\/pulls\/(\d+)$/.exec(pathname)
    if (method === 'GET' && prMatch !== null) {
      const pr = prs.find((item) => item.number === Number(prMatch[1]))
      if (pr === undefined) return respond(404, { message: 'Not Found' })
      return respond(200, {
        number: pr.number,
        html_url: pr.html_url,
        state: pr.state,
        merged: pr.merged,
        head: { ref: pr.headRef, sha: pr.headSha },
        base: { ref: pr.baseRef },
      })
    }

    const checkRunsMatch = /^\/repos\/acme\/widget\/commits\/([a-f0-9]{40})\/check-runs$/.exec(
      pathname,
    )
    if (method === 'GET' && checkRunsMatch !== null) {
      const page = Number(url.searchParams.get('page') ?? '1')
      const sha = checkRunsMatch[1] ?? ''
      if (page > 1) return respond(200, { total_count: 1, check_runs: [] })
      return respond(200, {
        total_count: 1,
        check_runs: [
          {
            id: 501,
            name: 'test',
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://github.com/acme/widget/runs/501',
            details_url: 'https://github.com/acme/widget/runs/501',
          },
        ],
      })
    }

    const statusMatch = /^\/repos\/acme\/widget\/commits\/([a-f0-9]{40})\/status$/.exec(pathname)
    if (method === 'GET' && statusMatch !== null) {
      return respond(200, { sha: statusMatch[1], state: 'success', total_count: 0, statuses: [] })
    }

    return respond(404, { message: `Unhandled fake GitHub route: ${method} ${pathname}` })
  }

  return {
    issues,
    comments,
    prs,
    provider: new GitHubProvider({ token: 'ghs_test_token', fetchFn }),
  }
}

const dummyWorker = {
  harness: 'pi',
  toolInventory: [],
  run: async () => ({ ok: false, error: { kind: 'HARNESS_UNAVAILABLE', detail: 'fixture' } }),
} as unknown as ManagedTicketWorker

describe('serveMain', () => {
  const tempRoots: string[] = []

  beforeEach(async () => {
    await asOwner((c) =>
      c.query('TRUNCATE repo, managed_package, worker_health RESTART IDENTITY CASCADE'),
    )
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  afterAll(closePool)

  it('--help 输出双引擎 SERVICE_HELP 且不获取常驻锁', async () => {
    const acquired: ResidentRole[] = []
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      lines.push(String(msg))
    })
    try {
      await serveMain(['--help'], {
        acquireLock: async (role) => {
          acquired.push(role)
          return null
        },
        closePool: async () => undefined,
      })
    } finally {
      spy.mockRestore()
    }
    expect(acquired).toEqual([])
    expect(lines.join('\n')).toBe(SERVICE_HELP)
    expect(lines.join('\n')).toContain('ingress 扫描 managed 仓库')
  })

  it('以 --no-ingress 启动统一服务，仅获取服务锁并在信号后释放', async () => {
    const signals = new FakeSignals()
    const roles: ResidentRole[] = []
    const released: ResidentRole[] = []
    const acquireLock = async (role: ResidentRole): Promise<ResidentLock | null> => {
      roles.push(role)
      return {
        role,
        release: async () => {
          released.push(role)
        },
      }
    }
    const components: ServiceComponent[] = [
      {
        name: 'managed',
        intervalMs: 1,
        tick: async () => {
          signals.emit('SIGTERM')
          return { worked: false }
        },
      },
    ]
    const previousExitCode = process.exitCode
    try {
      await serveMain(['--no-ingress', '--harness', 'pi'], {
        acquireLock,
        signals,
        components,
        worker: dummyWorker,
        closePool: async () => undefined,
      })
      expect(process.exitCode).toBe(previousExitCode)
    } finally {
      process.exitCode = previousExitCode
    }
    expect(roles).toEqual(['keel-service'])
    expect(released.sort()).toEqual(['keel-service'])
  })

  it.each(['keel-service', 'poller'] as const)(
    '%s 锁会话断开后停止认领并以非零码退出',
    async (role) => {
      const signals = new FakeSignals()
      let stopped: (() => boolean) | undefined
      let finishTick: (() => void) | undefined
      const inFlight = new Promise<void>((resolve) => {
        finishTick = resolve
      })
      let ticks = 0
      const prior = process.exitCode
      process.exitCode = undefined
      const running = serveMain(['--harness', 'pi'], {
        worker: dummyWorker,
        signals,
        components: [
          {
            name: 'managed',
            intervalMs: 1,
            async tick({ stop }) {
              ticks++
              stopped = () => stop.requested
              await inFlight
              return { worked: true }
            },
          },
        ],
        closePool: async () => undefined,
      })
      try {
        await waitUntil('在途 tick 已启动', () => ticks === 1)
        const terminated = await asOwner((c) =>
          c.query(
            `SELECT pg_terminate_backend(pid) AS terminated FROM pg_locks
         WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
           AND classid=$1::oid AND objid=$2::oid AND objsubid=2 AND granted`,
            [RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS[role]],
          ),
        )
        expect(terminated.rows).toEqual([{ terminated: true }])
        await waitUntil('失锁触发停止令牌', () => stopped?.() === true, 1500)
        finishTick?.()
        await running
        expect(ticks).toBe(1)
        expect(process.exitCode).toBe(1)
        const row = await asOwner((c) =>
          c.query("SELECT status, reason_code FROM worker_health WHERE name='service'"),
        )
        expect(row.rows).toEqual([{ status: 'BLOCKED', reason_code: 'RESIDENT_LOCK_LOST' }])
      } finally {
        signals.emit('SIGTERM')
        finishTick?.()
        await running
        process.exitCode = prior
      }
    },
  )

  it('锁连接未报告断开时，主动核验也能唤醒空闲调度器', async () => {
    const signals = new FakeSignals()
    const prior = process.exitCode
    process.exitCode = undefined
    let held = true
    const running = serveMain(['--harness', 'pi', '--no-ingress', '--heartbeat-ms', '10'], {
      worker: dummyWorker,
      signals,
      acquireLock: async (role) => ({
        role,
        verifyHeld: async () => held,
        release: async () => undefined,
      }),
      components: [
        {
          name: 'managed',
          intervalMs: 60_000,
          async tick() {
            held = false
            return { worked: false }
          },
        },
      ],
      closePool: async () => undefined,
    })
    try {
      await waitUntil('核验失败触发退出', () => process.exitCode === 1, 2500)
      await running
      expect(held).toBe(false)
    } finally {
      signals.emit('SIGTERM')
      await running
      process.exitCode = prior
    }
  })

  it('竞争服务锁失败的进程不能覆盖持锁实例的健康记录', async () => {
    const lock = await acquireResidentLock('keel-service')
    if (lock === null) throw new Error('测试实例未能持锁')
    const owner = randomUUID()
    const prior = process.exitCode
    try {
      await asOwner((c) =>
        c.query(
          "INSERT INTO worker_health(name,last_seen_at,status,instance_id) VALUES ('service',now(),'RUNNING',$1)",
          [owner],
        ),
      )
      process.exitCode = undefined
      await serveMain(['--no-ingress', '--harness', 'pi'], {
        worker: dummyWorker,
        closePool: async () => undefined,
      })
      expect(process.exitCode).toBe(1)
      const row = await asOwner((c) =>
        c.query("SELECT status,instance_id FROM worker_health WHERE name='service'"),
      )
      expect(row.rows).toEqual([{ status: 'RUNNING', instance_id: owner }])
    } finally {
      await lock.release()
      process.exitCode = prior
    }
  })

  it.each(['startup', 'shutdown'] as const)(
    '在 %s 期间丢失仍需持有的锁也以非零码退出',
    async (phase) => {
      const signals = new FakeSignals()
      const released: ResidentRole[] = []
      let loseServiceLock: (() => void) | undefined
      const tick = vi.fn(async () => {
        signals.emit('SIGTERM')
        return { worked: false }
      })
      const prior = process.exitCode
      process.exitCode = undefined
      try {
        await serveMain(['--harness', 'pi'], {
          worker: dummyWorker,
          signals,
          closePool: async () => undefined,
          components: [{ name: 'managed', intervalMs: 1, tick }],
          acquireLock: async (role, options) => {
            if (role === 'keel-service')
              loseServiceLock = () => options?.onLost?.('connection ended')
            else if (phase === 'startup') loseServiceLock?.()
            return {
              role,
              async release() {
                released.push(role)
                if (role === 'poller' && phase === 'shutdown') loseServiceLock?.()
              },
            }
          },
        })
        expect(process.exitCode).toBe(1)
        expect(tick).toHaveBeenCalledTimes(phase === 'startup' ? 0 : 1)
        expect(released).toEqual(['poller', 'keel-service'])
        const row = await asOwner((c) =>
          c.query("SELECT status, reason_code FROM worker_health WHERE name='service'"),
        )
        expect(row.rows).toEqual([{ status: 'BLOCKED', reason_code: 'RESIDENT_LOCK_LOST' }])
      } finally {
        process.exitCode = prior
      }
    },
  )

  it('默认 ingress 在同一实例中报告和恢复凭据与 Issue 列表故障，其他仓库继续接单', async () => {
    const signals = new FakeSignals()
    const enterprise = 'github.example.test:8443'
    const repos = ['github.com', enterprise].map((host, i) => ({
      id: `repo-${i}`,
      remote_url: `https://${host}/acme/widget-${i}.git`,
      default_branch: 'main',
      issue_label: 'keel',
    }))
    let enterpriseToken: string | undefined
    let publicList: 'issues' | 'unavailable' | 'empty' = 'issues'
    let denied = 0
    const provider = new GitHubProvider({
      tokenResolver: async (host) => {
        if (host === 'github.com') return 'test-public'
        if (host === enterprise && enterpriseToken !== undefined) return enterpriseToken
        throw new Error('unavailable')
      },
      fetchFn: async (url, init) => {
        const host = new URL(String(url)).host
        const auth = new Headers(init?.headers).get('authorization')
        if (host !== enterprise && publicList === 'unavailable')
          return new Response(null, { status: 503 })
        if (host !== enterprise && publicList === 'empty') return Response.json([])
        if (host === enterprise && auth !== 'Bearer test-restored') {
          denied++
          return new Response(null, { status: 401 })
        }
        return Response.json([{ number: 1, title: 'fixture', state: 'open', labels: ['keel'] }])
      },
    })
    const scanned = new Set<string>()
    const driven = new Set<string>()
    const reconciled = new Set<string>()
    const health = async () =>
      (
        await asOwner((c) =>
          c.query('SELECT name, status, reason_code, checkpoint, instance_id FROM worker_health'),
        )
      ).rows
    const prior = process.exitCode
    process.exitCode = undefined
    const running = serveMain(
      ['--harness', 'pi', '--workers', '0', '--ingress-interval', '20', '--heartbeat-ms', '10'],
      {
        worker: dummyWorker,
        signals,
        provider,
        closePool: async () => undefined,
        pollerDeps: {
          listRepos: async () => repos,
          listIssues: async (repo) => {
            scanned.add(repo.id)
            return provider.listOpenIssues(repo.remote_url, repo.issue_label)
          },
          managedPreflight: async () => ok({ routePackagePath: 'test-route', scopePaths: ['*'] }),
          managedWorkflowStatus: async () => undefined,
          runManagedIssue: async (input) => {
            driven.add(input.repoId)
            return ok({ created: true })
          },
          listIngestedTasks: async () =>
            repos.map((repo) => ({
              taskId: repo.id,
              status: 'RUNNING',
              externalRef: 'acme/widget#2',
              remoteUrl: repo.remote_url,
            })),
          issueState: async (url) => {
            reconciled.add(url)
            return ok({ state: 'open', closedAt: null })
          },
          log: () => undefined,
        },
      },
    )
    try {
      // 内存回调先于健康行落库触发；须同时等 ingress 本轮结束写入 DEGRADED，否则会读到启动时的 RUNNING 行
      await waitUntil(
        '健康 host 已完成接单与对账，且 ingress 已记录缺凭据降级',
        async () =>
          driven.size > 0 &&
          reconciled.size > 0 &&
          (await health()).find((row) => row.name === 'ingress')?.status === 'DEGRADED',
      )
      expect([...scanned]).toEqual(['repo-0'])
      expect([...driven]).toEqual(['repo-0'])
      expect([...reconciled]).toEqual([repos[0]?.remote_url])
      const rows = await health()
      const service = rows.find((row) => row.name === 'service')
      expect(service?.status).toBe('RUNNING')
      expect(rows.find((row) => row.name === 'ingress')).toMatchObject({
        status: 'DEGRADED',
        reason_code: 'AUTH_FAILED',
        checkpoint: { missing_hosts: [enterprise] },
      })
      enterpriseToken = 'test-expired'
      await waitUntil('被拒凭据在后续轮次重新核验', () => denied >= 2)
      expect([...driven]).toEqual(['repo-0'])
      expect([...reconciled]).toEqual([repos[0]?.remote_url])
      expect((await health()).find((row) => row.name === 'ingress')?.status).toBe('DEGRADED')
      publicList = 'unavailable'
      await waitUntil('混合故障保留认证原因，同时列出暂不可用仓库', async () => {
        const row = (await health()).find((r) => r.name === 'ingress')
        return (
          row?.reason_code === 'AUTH_FAILED' &&
          row.checkpoint.unavailable_repo_ids?.includes('repo-0')
        )
      })
      expect((await health()).find((row) => row.name === 'ingress')?.checkpoint).toMatchObject({
        denied_repo_ids: ['repo-1'],
        unavailable_repo_ids: ['repo-0'],
      })
      enterpriseToken = 'test-restored'
      await waitUntil('其他仓库恢复接单，剩余列表故障独立报告', async () => {
        if (driven.size !== 2 || reconciled.size !== 2) return false
        const row = (await health()).find((r) => r.name === 'ingress')
        return row?.status === 'DEGRADED' && row.reason_code === 'HARNESS_UNAVAILABLE'
      })
      publicList = 'empty'
      await waitUntil('Issue 列表恢复为空列表后 ingress 回到 RUNNING', async () => {
        const row = (await health()).find((r) => r.name === 'ingress')
        return row?.status === 'RUNNING' && row.reason_code === null
      })
      const recovered = await health()
      expect(recovered.find((row) => row.name === 'ingress')).toMatchObject({
        status: 'RUNNING',
        reason_code: null,
        instance_id: service?.instance_id,
        checkpoint: { unavailable_repo_ids: [], denied_repo_ids: [], missing_hosts: [] },
      })
      expect(process.exitCode).toBeUndefined()
    } finally {
      signals.emit('SIGTERM')
      await running
      process.exitCode = prior
    }
  })

  it('端到端：打目标 label -> remote_mirror 创建 workflow -> 推进至 PR_READY/DONE 并完成 issue 回写', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-serve-e2e-')))
    tempRoots.push(base)
    const keelHome = join(base, 'keel-home')
    const originBare = join(base, 'origin.git')
    const seed1 = join(base, 'seed1')
    const seed2 = join(base, 'seed2')
    const localRepo = join(base, 'local-repo')
    const routePackagePath = join(base, 'route-package.json')
    await mkdir(keelHome, { recursive: true })

    await run('git', ['init', '--bare', '-b', 'main', originBare])
    await run('git', ['clone', originBare, seed1])
    await git(seed1, 'config', 'user.name', 'Keel Test')
    await git(seed1, 'config', 'user.email', 'keel@example.test')
    await git(seed1, 'config', 'commit.gpgsign', 'false')
    await commitFile(seed1, 'src/README.md', '# c1\n')
    await git(seed1, 'push', 'origin', 'main')

    await run('git', ['clone', originBare, localRepo])

    await run('git', ['clone', originBare, seed2])
    await git(seed2, 'config', 'user.name', 'Keel Test')
    await git(seed2, 'config', 'user.email', 'keel@example.test')
    await git(seed2, 'config', 'commit.gpgsign', 'false')
    const c2 = await commitFile(seed2, 'src/NEW.md', 'remote c2\n')
    await git(seed2, 'push', 'origin', 'main')

    vi.stubEnv('KEEL_HOME', keelHome)
    vi.stubEnv('KEEL_GITHUB_TOKEN', 'ghs_test_token')
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${originBare}.insteadOf`)
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/acme/widget.git')

    await writeFile(
      routePackagePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })),
    )

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id, provider, remote_url, default_branch, local_path,
           issue_label, ingress_engine, route_package_path, default_scope_paths, issue_writeback
         ) VALUES ($1,'github','https://github.com/acme/widget.git','main',$2,'keel-ready','managed',$3,$4::jsonb,'comment')`,
        [repoId, localRepo, routePackagePath, JSON.stringify(['src'])],
      ),
    )

    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'serve-e2e-push-pr',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'owner',
      approved_at: PAST,
      valid_from: PAST,
      created_at: PAST,
      rules: [
        {
          id: 'push-pr',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: ['test'],
          mode: 'delegated',
        },
      ],
    }
    expect(await recordDelegationPolicy(policy)).toMatchObject({ ok: true })

    const fakeGh = createFakeGitHub(originBare)
    fakeGh.issues.set(7, {
      number: 7,
      title: 'feat: add widget counter',
      body: 'implement src/impl.ts',
      state: 'open',
      closed_at: null,
      labels: [],
    })

    const workflowWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: WORKER_TOOLS,
      plan: async () => ({
        ok: true,
        value: { output: fixtureRoutePlan('S', 1), usage: ZERO_USAGE },
      }),
      run: async (input) => {
        if (input.stage === 'execute') {
          const sha = await commitFile(input.workspace_path, 'src/impl.ts', 'export const ok = 1\n')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'execute done',
                commit: sha,
                worktree_head: sha,
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        if (input.stage === 'verify') {
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify done',
                worktree_head: sha,
                checks: [
                  {
                    command: 'npm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: '0'.repeat(64),
                    output_excerpt: 'ok',
                  },
                ],
                ...(snap.obligations.length > 0
                  ? {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied' as const,
                        basis: `verified obligation ${o.obligation_id}`,
                        check_commands: ['npm test'],
                      })),
                    }
                  : {}),
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, sha)
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'review done',
                review: {
                  reviewed_commit: sha,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length > 0
                  ? {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied' as const,
                        basis: `reviewed obligation ${o.obligation_id}`,
                      })),
                    }
                  : {}),
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'land done',
              land: {
                branch,
                commit: sha,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'feat: add widget counter',
                  pr_body: 'Closes #7',
                },
              },
            } as never,
            usage: ZERO_USAGE,
          },
        }
      },
    }

    const signals = new FakeSignals()
    const roles: ResidentRole[] = []
    const released: ResidentRole[] = []
    const pollLogs: Array<Record<string, unknown>> = []
    const acquireLock = async (role: ResidentRole): Promise<ResidentLock | null> => {
      roles.push(role)
      return {
        role,
        release: async () => {
          released.push(role)
        },
      }
    }

    const previousExitCode = process.exitCode
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let servePromise: Promise<void> | undefined
    try {
      servePromise = serveMain(
        [
          '--harness',
          'pi',
          '--ingress-interval',
          '25',
          '--managed-interval',
          '15',
          '--outbox-interval',
          '15',
          '--checks-interval',
          '15',
          '--heartbeat-ms',
          '100',
        ],
        {
          acquireLock,
          signals,
          worker: workflowWorker,
          provider: fakeGh.provider,
          pollerDeps: {
            tokenResolver: async () => 'ghs_test_token',
            log: (entry) => pollLogs.push(entry),
          },
          push: {
            async push(input) {
              await git(
                input.worktreePath,
                'push',
                originBare,
                `${input.headSha}:refs/heads/${input.headBranch}`,
              )
              return ok({ headSha: input.headSha, created: true })
            },
            async inspect(input) {
              try {
                const sha = await git(originBare, 'rev-parse', `refs/heads/${input.headBranch}`)
                return ok({ state: 'present', headSha: sha })
              } catch {
                return ok({ state: 'absent', headSha: null })
              }
            },
          },
          closePool: async () => undefined,
        },
      )

      await waitUntil('首次 poll 完成且未给未打 label 的 issue 建单', () =>
        pollLogs.some((entry) => entry.event === 'poll'),
      )
      const beforeLabel = await asRole('keel_control', (c) =>
        c.query('SELECT id FROM managed_workflow'),
      )
      expect(beforeLabel.rowCount).toBe(0)

      // 打上目标 label，触发 managed ingress 自动拉起并推进至 PR_READY / DONE
      const issue7 = fakeGh.issues.get(7)
      if (issue7 !== undefined) issue7.labels = ['keel-ready']

      await waitUntil(
        'workflow 推进至 DONE、ticket 进入 PR_READY 且回写 3 条评论送达',
        async () => {
          const wf = (
            await asRole('keel_control', (c) =>
              c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE repo_id=$1', [
                repoId,
              ]),
            )
          ).rows[0]
          const ticket = (
            await asRole('keel_control', (c) =>
              c.query<{ status: string }>(
                'SELECT status FROM managed_ticket_task WHERE repo_id=$1',
                [repoId],
              ),
            )
          ).rows[0]
          return (
            wf?.status === 'DONE' &&
            ticket?.status === 'PR_READY' &&
            fakeGh.comments.filter((item) => item.issueNumber === 7).length === 3
          )
        },
        20_000,
        async () => {
          const wf = await asRole('keel_control', (c) =>
            c.query('SELECT id, status, last_error FROM managed_workflow WHERE repo_id=$1', [
              repoId,
            ]),
          )
          const ticket = await asRole('keel_control', (c) =>
            c.query('SELECT id, status, last_error FROM managed_ticket_task WHERE repo_id=$1', [
              repoId,
            ]),
          )
          const delivery = await asRole('keel_control', (c) =>
            c.query('SELECT event_name, delivered_at, attempts FROM issue_delivery'),
          )
          const checks = await asRole('keel_control', (c) =>
            c.query('SELECT status, last_error FROM managed_check_target'),
          )
          return JSON.stringify({
            wf: wf.rows,
            ticket: ticket.rows,
            delivery: delivery.rows,
            checks: checks.rows,
            comments: fakeGh.comments.length,
            prs: fakeGh.prs.length,
            pollLogs: pollLogs.slice(-3),
          })
        },
      )

      signals.emit('SIGTERM')
      await servePromise
      expect(process.exitCode).toBe(previousExitCode)
    } finally {
      signals.emit('SIGTERM')
      await servePromise?.catch(() => undefined)
      consoleLogSpy.mockRestore()
      process.exitCode = previousExitCode
    }

    expect(roles.sort()).toEqual(['keel-service', 'poller'])
    expect(released.sort()).toEqual(['keel-service', 'poller'])

    const wfRow = (
      await asRole('keel_control', (c) =>
        c.query<{
          id: string
          status: string
          baseline_source: string
          baseline_commit: string
          external_issue: string
        }>(
          'SELECT id, status, baseline_source, baseline_commit, external_issue FROM managed_workflow WHERE repo_id=$1',
          [repoId],
        ),
      )
    ).rows[0]
    expect(wfRow).toMatchObject({
      status: 'DONE',
      baseline_source: 'remote_mirror',
      baseline_commit: c2,
      external_issue: 'acme/widget#7',
    })

    const pr = fakeGh.prs[0]
    expect(pr).toBeDefined()
    if (pr !== undefined) {
      expect(await git(originBare, 'rev-parse', `refs/heads/${pr.headRef}`)).toBe(pr.headSha)
    }

    const issueComments = fakeGh.comments.filter((item) => item.issueNumber === 7)
    expect(issueComments.map((item) => item.body).join('\n')).toContain('event=accepted')
    expect(issueComments.map((item) => item.body).join('\n')).toContain('event=pr_opened')
    expect(issueComments.map((item) => item.body).join('\n')).toContain('event=checks_passed')

    const healthRows = (
      await asRole('keel_control', (c) =>
        c.query<{ name: string; status: string }>(
          'SELECT name, status FROM worker_health WHERE name = ANY($1::text[])',
          [['service', 'ingress', 'managed', 'outbox', 'checks']],
        ),
      )
    ).rows
    expect(healthRows.length).toBe(5)
    expect(healthRows.every((row) => row.status === 'STOPPED')).toBe(true)
  })

  it('端到端：源 issue 外部关闭对账安全取消未绑定 PR 的 workflow 并投递 cancelled 回写', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-serve-cancel-')))
    tempRoots.push(base)
    const keelHome = join(base, 'keel-home')
    const originBare = join(base, 'origin.git')
    const seed = join(base, 'seed')
    const localRepo = join(base, 'local-repo')
    const routePackagePath = join(base, 'route-package.json')
    await mkdir(keelHome, { recursive: true })

    await run('git', ['init', '--bare', '-b', 'main', originBare])
    await run('git', ['clone', originBare, seed])
    await git(seed, 'config', 'user.name', 'Keel Test')
    await git(seed, 'config', 'user.email', 'keel@example.test')
    await git(seed, 'config', 'commit.gpgsign', 'false')
    await commitFile(seed, 'src/README.md', '# c1\n')
    await git(seed, 'push', 'origin', 'main')
    await run('git', ['clone', originBare, localRepo])

    vi.stubEnv('KEEL_HOME', keelHome)
    vi.stubEnv('KEEL_GITHUB_TOKEN', 'ghs_test_token')

    await writeFile(
      routePackagePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })),
    )

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id, provider, remote_url, default_branch, local_path,
           issue_label, ingress_engine, route_package_path, default_scope_paths, issue_writeback
         ) VALUES ($1,'github','https://github.com/acme/widget.git','main',$2,'keel-ready','managed',$3,$4::jsonb,'comment')`,
        [repoId, localRepo, routePackagePath, JSON.stringify(['src'])],
      ),
    )

    const created = await createManagedWorkflow(repoId, routePackagePath, 'cancel on close', {
      scopePaths: ['src'],
      worktreeRoot: join(base, 'worktrees'),
      externalIssue: 'acme/widget#8',
    })
    if (!created.ok) throw new Error(created.error.detail)
    const workflowId = created.value

    // 停放在 PAUSED，避免 managed worker 在对账完成前误推进节点
    await asRole('keel_control', (c) =>
      c.query("UPDATE managed_workflow SET status='PAUSED' WHERE id=$1", [workflowId]),
    )

    const fakeGh = createFakeGitHub(originBare)
    fakeGh.issues.set(8, {
      number: 8,
      title: 'closed issue',
      body: 'no longer needed',
      state: 'closed',
      closed_at: new Date().toISOString(),
      labels: ['keel-ready'],
    })

    const signals = new FakeSignals()
    const previousExitCode = process.exitCode
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let servePromise: Promise<void> | undefined
    try {
      servePromise = serveMain(
        [
          '--harness',
          'pi',
          '--ingress-interval',
          '25',
          '--managed-interval',
          '100',
          '--outbox-interval',
          '15',
          '--checks-interval',
          '100',
          '--heartbeat-ms',
          '100',
        ],
        {
          acquireLock: async (role) => ({ role, release: async () => undefined }),
          signals,
          worker: dummyWorker,
          provider: fakeGh.provider,
          pollerDeps: {
            tokenResolver: async () => 'ghs_test_token',
            log: () => undefined,
          },
          closePool: async () => undefined,
        },
      )

      await waitUntil('issue 关闭对账取消 workflow 且 cancelled 回写送达', async () => {
        const wf = (
          await asRole('keel_control', (c) =>
            c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
              workflowId,
            ]),
          )
        ).rows[0]
        const delivered = fakeGh.comments.filter((item) => item.issueNumber === 8)
        return (
          wf?.status === 'CANCELLED' &&
          delivered.some((item) => item.body.includes('event=cancelled'))
        )
      })

      signals.emit('SIGTERM')
      await servePromise
      expect(process.exitCode).toBe(previousExitCode)
    } finally {
      signals.emit('SIGTERM')
      await servePromise?.catch(() => undefined)
      consoleLogSpy.mockRestore()
      process.exitCode = previousExitCode
    }

    const activeClaims = await asRole('keel_control', (c) =>
      c.query("SELECT id FROM managed_issue_claim WHERE repo_id=$1 AND status='ACTIVE'", [repoId]),
    )
    expect(activeClaims.rowCount).toBe(0)
  })

  it('启动时对失效 elevated_review_profile 输出结构化警告但不阻断服务启动', async () => {
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id, provider, remote_url, default_branch,
           elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes
         ) VALUES ($1, 'github', 'https://github.com/acme/elevated-warn.git', 'main', 'on', '["src/auth/**"]'::jsonb, 'missing-elevated-profile', 1)`,
        [repoId],
      ),
    )

    const signals = new FakeSignals()
    const warnings: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '))
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const noopComponent: ServiceComponent = {
      name: 'managed',
      intervalMs: 50,
      tick: async () => ({ worked: false, checkpoint: { phase: 'noop' } }),
    }
    const previousExitCode = process.exitCode
    try {
      const servePromise = serveMain(['--no-ingress', '--harness', 'pi', '--heartbeat-ms', '50'], {
        acquireLock: async (role) => ({ role, release: async () => undefined }),
        signals,
        worker: dummyWorker,
        components: [noopComponent],
        closePool: async () => undefined,
      })

      await waitUntil('收到 elevated_review_profile_warning 启动警告', () =>
        warnings.some((line) => line.includes('elevated_review_profile_warning')),
      )
      signals.emit('SIGTERM')
      await servePromise
      expect(process.exitCode).toBe(previousExitCode)
      const matched = warnings.find((line) => line.includes('elevated_review_profile_warning'))
      expect(matched).toBeDefined()
      const parsed = JSON.parse(matched ?? '{}') as Record<string, unknown>
      expect(parsed).toMatchObject({
        event: 'elevated_review_profile_warning',
        repo_id: repoId,
        remote_url: 'https://github.com/acme/elevated-warn.git',
        profile: 'missing-elevated-profile',
        harness: 'pi',
      })
    } finally {
      signals.emit('SIGTERM')
      warnSpy.mockRestore()
      logSpy.mockRestore()
      process.exitCode = previousExitCode
    }
  })

  it('启动异步预检期收到 SIGTERM 不丢失信号并立即干净退出', async () => {
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id, provider, remote_url, default_branch,
           elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes
         ) VALUES ($1, 'github', 'https://github.com/acme/early-sigterm.git', 'main', 'on', '["src/auth/**"]'::jsonb, 'missing-elevated-profile', 1)`,
        [repoId],
      ),
    )

    const signals = new FakeSignals()
    let emitted = false
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      const text = args.map((a) => String(a)).join(' ')
      if (!emitted && text.includes('elevated_review_profile_warning')) {
        emitted = true
        // 在 runService 注册信号前、closePriorShutdownDowntimeOnStartup 执行前立即同步投递 SIGTERM
        signals.emit('SIGTERM')
      }
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let tickCalled = false
    const noopComponent: ServiceComponent = {
      name: 'managed',
      intervalMs: 50,
      tick: async () => {
        tickCalled = true
        return { worked: false, checkpoint: { phase: 'noop' } }
      },
    }
    const previousExitCode = process.exitCode
    try {
      await serveMain(['--no-ingress', '--harness', 'pi', '--heartbeat-ms', '50'], {
        acquireLock: async (role) => ({ role, release: async () => undefined }),
        signals,
        worker: dummyWorker,
        components: [noopComponent],
        closePool: async () => undefined,
      })
      expect(emitted).toBe(true)
      expect(tickCalled).toBe(false)
      expect(process.exitCode).toBe(previousExitCode)
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
      process.exitCode = previousExitCode
    }
  })

  it('--workers 与 --ingress-concurrency / --concurrency 参数解析、默认值、环境变量覆盖与边界校验', async () => {
    expect(SERVICE_HELP).toContain('--workers <n>')
    expect(SERVICE_HELP).toContain('--ingress-concurrency <n>')

    const runInvalid = async (argv: readonly string[], env?: Record<string, string>) => {
      if (env !== undefined) {
        for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
      }
      const errors: string[] = []
      const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '))
      })
      const prior = process.exitCode
      process.exitCode = undefined
      try {
        await serveMain(argv, {
          acquireLock: async (role) => ({ role, release: async () => undefined }),
          signals: new FakeSignals(),
          worker: dummyWorker,
          closePool: async () => undefined,
        })
        expect(process.exitCode).toBe(1)
        return errors.join('\n')
      } finally {
        errSpy.mockRestore()
        process.exitCode = prior
        vi.unstubAllEnvs()
      }
    }

    expect(await runInvalid(['--no-ingress', '--harness', 'pi', '--workers', '-1'])).toContain(
      '--workers 必须是 0-64 的整数',
    )
    expect(await runInvalid(['--no-ingress', '--harness', 'pi', '--workers', '65'])).toContain(
      '--workers 必须是 0-64 的整数',
    )
    expect(
      await runInvalid(['--no-ingress', '--harness', 'pi'], { KEEL_TICKET_WORKERS: '99' }),
    ).toContain('KEEL_TICKET_WORKERS 必须是 0-64 的整数')
    expect(
      await runInvalid(['--no-ingress', '--harness', 'pi', '--ingress-concurrency', '65']),
    ).toContain('--ingress-concurrency 必须是 1-64 的整数')
    expect(
      await runInvalid([
        '--no-ingress',
        '--harness',
        'pi',
        '--ingress-concurrency',
        '4',
        '--concurrency',
        '5',
      ]),
    ).toContain('不能指定冲突的并发数')

    const runCleanStartStop = async (
      argv: readonly string[],
      expectedWorkers: number,
      env?: Record<string, string>,
    ) => {
      if (env !== undefined) {
        for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
      }
      const signals = new FakeSignals()
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const errors: string[] = []
      const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '))
      })
      const prior = process.exitCode
      process.exitCode = undefined
      try {
        const promise = serveMain(argv, {
          acquireLock: async (role) => ({ role, release: async () => undefined }),
          signals,
          worker: dummyWorker,
          closePool: async () => undefined,
        })
        await waitUntil(
          'managed 组件写入 worker_health',
          async () => {
            const res = await asRole('keel_control', (c) =>
              c.query<{ status: string; checkpoint: Record<string, unknown> }>(
                "SELECT status, checkpoint FROM worker_health WHERE name='managed'",
              ),
            )
            return (
              res.rows[0]?.status === 'RUNNING' &&
              res.rows[0]?.checkpoint?.workers === expectedWorkers
            )
          },
          5_000,
          async () => errors.join('\n'),
        )
        signals.emit('SIGTERM')
        await promise
        expect(process.exitCode).toBeUndefined()
      } finally {
        signals.emit('SIGTERM')
        errSpy.mockRestore()
        logSpy.mockRestore()
        process.exitCode = prior
        vi.unstubAllEnvs()
      }
    }

    await runCleanStartStop(
      ['--no-ingress', '--harness', 'pi', '--workers', '0', '--managed-interval', '25'],
      0,
    )
    await runCleanStartStop(
      ['--harness', 'pi', '--ingress-concurrency', '6', '--managed-interval', '25'],
      2,
      { KEEL_TICKET_WORKERS: '2' },
    )
    await runCleanStartStop(
      ['--harness', 'pi', '--concurrency', '6', '--managed-interval', '25'],
      1,
    )
  })
})
