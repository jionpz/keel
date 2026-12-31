/** JT-06 统一服务入口与无副作用健康检查。 */

import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { GitPushGateway } from '../contracts/git-push.js'
import {
  collectAutonomyReadiness,
  probeHostGitCapability,
} from '../control/managed/readiness-preflight.js'
import type { ManagedWorkflowWorker } from '../control/managed/workflow-runtime.js'
import {
  DEFAULT_WORKTREE_GC_INTERVAL_MS,
  resolveWorktreeRetentionMs,
} from '../control/managed/worktree-gc.js'
import { createManagedPoolComponent, createOutboxComponent } from '../control/service/components.js'
import { createGitHubReadComponents } from '../control/service/github-read.js'
import {
  assertServiceSchema,
  readServiceStatus,
  recordServiceHealth,
  tryRecordServiceHealth,
} from '../control/service/health.js'
import {
  processSignals,
  runService,
  type ServiceComponent,
  type ServiceLaunchProfile,
  type ServiceSignalSource,
  serviceReasonCode,
} from '../control/service/runtime.js'
import {
  checkElevatedReviewProfiles,
  loadModelRoutingSettings,
  type ModelRoutingSettings,
  preflightModelRouting,
} from '../execution/model-routing.js'
import { asRole, closePool } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { GitHubProvider } from '../fact/github-provider.js'
import type { ResidentLock, ResidentRole } from '../fact/resident-lock.js'
import { acquireResidentLock, lockErrorMessage } from '../fact/resident-lock.js'
import { createStopToken, DEFAULT_INTERVAL_MS } from '../ingress/poller.js'
import { resolveCheckTimeoutMs } from '../shared/managed-limits.js'
import { redactError } from '../shared/redact.js'
import { parseReviewReworkConfig, type ReviewReworkConfig } from '../shared/review-config.js'
import { readRuntimeVersion } from '../shared/runtime-version.js'
import { parseArgs } from './argv.js'
import { loadEnabledElevatedReviewRepos } from './elevated-review-preflight.js'
import { resolveOptionalModel } from './harness-options.js'
import { loadManagedHarnessRouting } from './managed-harness-routing.js'
import {
  createIntakeDeps,
  type IntakeReadDeps,
  MAX_INGRESS_CONCURRENCY,
} from './managed-ingress.js'
import { createManagedTicketWorker } from './managed-worker.js'

type FlagValue = string | number | boolean

const DEFAULT_HEARTBEAT_MS = 10_000
const LOCK_LOSS_DRAIN_MS = 30_000
const DEFAULT_CHECK_TIMEOUT_MS = resolveCheckTimeoutMs(null)
const DEFAULT_TICKET_WORKERS = 1
const MAX_TICKET_WORKERS = 64
const KEEL_TICKET_WORKERS_ENV = 'KEEL_TICKET_WORKERS'

function integerInRange(raw: unknown, label: string, min: number, max: number): number {
  const normalized = typeof raw === 'number' ? String(raw) : raw
  if (typeof normalized !== 'string' || !/^-?\d+$/.test(normalized.trim())) {
    throw new Error(`${label} 必须是 ${min}-${max} 的整数`)
  }
  const parsed = Number(normalized.trim())
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} 必须是 ${min}-${max} 的整数`)
  }
  return parsed
}

function resolveTicketWorkers(flags: Readonly<Record<string, FlagValue>>): number {
  if (flags.workers !== undefined) {
    return integerInRange(flags.workers, '--workers', 0, MAX_TICKET_WORKERS)
  }
  const fromEnv = process.env[KEEL_TICKET_WORKERS_ENV]
  if (fromEnv !== undefined) {
    return integerInRange(fromEnv, KEEL_TICKET_WORKERS_ENV, 0, MAX_TICKET_WORKERS)
  }
  return DEFAULT_TICKET_WORKERS
}

function resolveIngressConcurrency(flags: Readonly<Record<string, FlagValue>>): number {
  const raw = flags['ingress-concurrency']
  return raw === undefined
    ? 3
    : integerInRange(raw, '--ingress-concurrency', 1, MAX_INGRESS_CONCURRENCY)
}

function optionalString(
  flags: Readonly<Record<string, FlagValue>>,
  name: string,
): string | undefined {
  const value = flags[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`--${name} 需要非空值`)
  return value.trim()
}

function positiveInteger(
  flags: Readonly<Record<string, FlagValue>>,
  name: string,
  fallback: number,
): number {
  const value = flags[name]
  if (value === undefined) return fallback
  const raw = typeof value === 'number' ? String(value) : value
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error(`--${name} 必须是正整数`)
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new Error(`--${name} 必须是安全范围内的正整数`)
  return parsed
}

function noPositionals(positionals: readonly string[]): void {
  if (positionals.length > 0) throw new Error(`不接受位置参数：${positionals.join(' ')}`)
}

export interface ServiceMainDeps {
  readonly acquireLock?: typeof acquireResidentLock
  readonly signals?: ServiceSignalSource
  readonly now?: () => string
  readonly components?: readonly ServiceComponent[]
  readonly worker?: ManagedWorkflowWorker
  readonly push?: GitPushGateway
  readonly provider?: GitHubProvider
  readonly reviewRework?: ReviewReworkConfig
  readonly intakeDeps?: IntakeReadDeps
  readonly closePool?: () => Promise<void>
}

export const SERVICE_HELP = `用法: keel serve [选项]

统一常驻服务：managed GitHub issue 接入、决策/天问、ticket 与 workflow 执行、
受控 action outbox、issue 回写投递和 required checks。
SIGTERM/SIGINT 停止新认领，等待当前动作到达安全边界后退出。

选项:
  --harness omp|claude|pi|codex|opencode   显式指定时统一覆盖 managed 阶段与 ingress 预检的 Harness
  --model <id>              也可设 KEEL_MODEL；未指定时不传模型
  --no-ingress              不接新 GitHub Issue、不对账原单关闭；继续处理已接单工作
  --workers <n>             并发 ticket worker 协程数（也可设 KEEL_TICKET_WORKERS），缺省 1，范围 0-64（0=仅运行编排协调）
  --ingress-concurrency <n> ingress 在途驱动上限，缺省 3，范围 1-64
  --ingress-interval <ms>   Issue 接入与规范补充扫描间隔，缺省 60000
  --managed-interval <ms>   managed 空闲轮询间隔，缺省 1000
  --outbox-interval <ms>    outbox 空闲轮询间隔，缺省 2000
  --checks-interval <ms>    required checks 轮询间隔，缺省 10000
  --heartbeat-ms <ms>       角色心跳最长间隔，缺省 10000
  --help, -h

说明:
  ingress 扫描 managed 仓库，基于 remote_mirror 基线创建 workflow 并由本服务持续推进至
  PR_READY 或按授权受控合并（merged）。未合并的 PR 关闭不会自动开启新工作流；
  需要重试时，参阅 keel managed --help 中的 workflow-retry 和 issue-redrive。
  outbox 同步投递 issue_delivery 中的 GitHub 评论回写。
  KEEL_JSTACK_ROUTE_PACKAGE 为 managed 仓库提供全局 route 包路径覆盖（未配置时回退内置默认 pr_ready 包）。
  KEEL_MANAGED_HARNESS_ROUTING_FILE 提供 managed 阶段路由；缺省读取 KEEL_HARNESS。
  KEEL_MODEL_PROFILES_FILE / KEEL_MODEL_PROFILE 提供部署方模型路由；项目不预设模型。
  KEEL_WORKTREE_RETENTION_HOURS 配置终态工作流工作树保留时长（小时，缺省 24，设 off 关闭自动清理）。
  同一数据库只允许一个 serve。`

export function buildDefaultComponents(options: {
  readonly worker: ManagedWorkflowWorker
  readonly push?: GitPushGateway
  readonly provider: GitHubProvider
  readonly reviewRework?: ReviewReworkConfig
  readonly modelRouting: ModelRoutingSettings
  readonly now: () => string
  readonly ticketWorkers: number
  readonly intervals: {
    readonly managed: number
    readonly issueScan: number
    readonly outbox: number
    readonly checks: number
  }
  readonly ingress?: {
    readonly intervalMs: number
    readonly concurrency: number
    readonly deps: ReturnType<typeof createIntakeDeps>
    readonly tokenResolver?: IntakeReadDeps['tokenResolver']
  }
}): readonly ServiceComponent[] {
  const provider = options.provider
  const pushGateway = options.push ?? new GitCliPushGateway()
  const allowedProfiles = Object.keys(options.modelRouting.profiles?.profiles ?? {})
  return [
    {
      ...createManagedPoolComponent({
        worker: options.worker,
        ticketWorkers: options.ticketWorkers,
        intervalMs: options.intervals.managed,
        ...(options.ticketWorkers > 1
          ? {
              backpressure: {
                probeIntervalMs: 5_000,
                probeBacklog: async () =>
                  asRole('keel_control', async (c) => {
                    const row = (
                      await c.query<{ n: number }>(
                        `SELECT count(*)::int AS n
                         FROM managed_ticket_task
                         WHERE status IN ('CHECKING', 'PR_OPENED', 'MERGING', 'WAITING_GATEWAY')
                            OR (status = 'PR_READY' AND completion_target = 'merged')`,
                      )
                    ).rows[0]
                    return row?.n ?? 0
                  }),
              },
            }
          : {}),
        delivery: {
          pullRequestStates: provider,
          now: options.now,
          ...(options.reviewRework === undefined ? {} : { reviewRework: options.reviewRework }),
        },
        supervisorDeps: {
          actionDeps: {
            push: pushGateway,
            pullRequests: provider,
            checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
          },
          pullRequestStates: provider,
          requiredChecks: provider,
          issueGateway: provider,
          ...(options.reviewRework === undefined ? {} : { reviewRework: options.reviewRework }),
          allowedProfiles,
          runtimeVersion: readRuntimeVersion(),
          now: options.now,
        },
      }),
    },
    {
      ...createOutboxComponent({
        deps: {
          push: pushGateway,
          pullRequests: provider,
          pullRequestStates: provider,
          pullRequestMerge: provider,
          checks: provider,
          checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
        },
        issues: provider,
        intervalMs: options.intervals.outbox,
        worktreeGc: {
          retentionMs: resolveWorktreeRetentionMs(process.env),
          intervalMs: DEFAULT_WORKTREE_GC_INTERVAL_MS,
        },
      }),
    },
    ...createGitHubReadComponents({
      checks: { checks: provider, pollIntervalMs: options.intervals.checks },
      issues: provider,
      pullRequestStates: provider,
      hostQuotaSnapshot: () => provider.getHostQuotaSnapshot(),
      ...(options.reviewRework === undefined ? {} : { reviewRework: options.reviewRework }),
      checkIntervalMs: options.intervals.checks,
      issueScanIntervalMs: options.intervals.issueScan,
      ...(options.ingress === undefined
        ? {}
        : {
            intake: {
              ...options.ingress,
              refreshCredential: (host) =>
                provider.refreshHostCredential(host, options.ingress?.tokenResolver),
            },
          }),
    }),
  ]
}

async function acquireLockOrThrow(
  role: ResidentRole,
  acquire: typeof acquireResidentLock,
  onLost: (role: ResidentRole, reason: string) => void,
  heartbeatMs: number,
): Promise<ResidentLock> {
  let releasing = false
  const notify = (reason: string) => {
    if (!releasing) onLost(role, reason)
  }
  let lock: ResidentLock | null
  try {
    lock = await acquire(role, { onLost: notify })
  } catch (error) {
    throw new Error(`无法获取 ${role} 单实例锁：${lockErrorMessage(error)}`)
  }
  if (lock === null) throw new Error(`已有 ${role} 实例在运行（同一数据库）`)
  const held = lock
  // 网络半开时可能收不到 error/end。每把锁至多有一个在途核验，查询无响应也按失锁收口。
  let deadline: NodeJS.Timeout | undefined
  const probe = async () => {
    if (held.verifyHeld === undefined || deadline !== undefined) return
    deadline = setTimeout(() => notify('锁会话核验超时'), DEFAULT_HEARTBEAT_MS).unref()
    try {
      if (!(await held.verifyHeld())) notify('后端会话未持有锁')
    } catch (error) {
      notify(lockErrorMessage(error))
    } finally {
      clearTimeout(deadline)
      deadline = undefined
    }
  }
  const timer = setInterval(probe, Math.min(heartbeatMs, DEFAULT_HEARTBEAT_MS)).unref()
  return {
    ...held,
    async release() {
      releasing = true
      clearInterval(timer)
      clearTimeout(deadline)
      await held.release()
    },
  }
}

/** 处理 `serve`；预检失败会写 BLOCKED 健康行并返回非零退出码。 */
export async function serveMain(
  argv: readonly string[],
  deps: ServiceMainDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date().toISOString())
  const locks: ResidentLock[] = []
  const instanceId = randomUUID()
  const stop = createStopToken()
  const startupSignals = deps.signals ?? processSignals
  const onStartupSignal = (): void => {
    stop.request()
  }
  startupSignals.on('SIGTERM', onStartupSignal)
  startupSignals.on('SIGINT', onStartupSignal)
  let lockLost = false
  let lockLossHealth: Promise<boolean> | undefined
  let exitDeadline: NodeJS.Timeout | undefined
  const onLockLost = (role: ResidentRole, reason: string): void => {
    if (lockLost) return
    lockLost = true
    process.exitCode = 1
    stop.request()
    const detail = `${role} 单实例锁丢失：${redactError(reason)}`
    console.error(`[keel-service] RESIDENT_LOCK_LOST: ${detail}`)
    // 锁会话与工作连接独立。在途调用或关池也可能挂起，交由进程管理器限时接管。
    exitDeadline = setTimeout(() => process.exit(1), LOCK_LOSS_DRAIN_MS).unref()
    lockLossHealth = tryRecordServiceHealth({
      component: 'service',
      status: 'BLOCKED',
      reasonCode: 'RESIDENT_LOCK_LOST',
      now: now(),
      instanceId,
      pid: process.pid,
      detail,
      checkpoint: { lost_lock: role },
    })
  }
  let managedBy: 'systemd' | 'cli' =
    process.env.KEEL_SERVICE_MANAGER === 'systemd' ? 'systemd' : 'cli'
  try {
    const { positionals, flags } = parseArgs(argv, { booleanFlags: ['ingress', 'no-ingress'] })
    if (flags.help === true) {
      console.log(SERVICE_HELP)
      return
    }
    noPositionals(positionals)
    const allowed = new Set([
      'harness',
      'model',
      'ingress',
      'no-ingress',
      'workers',
      'ingress-concurrency',
      'ingress-interval',
      'managed-interval',
      'outbox-interval',
      'checks-interval',
      'heartbeat-ms',
    ])
    for (const key of Object.keys(flags)) {
      if (!allowed.has(key)) throw new Error(`未知选项：--${key}`)
    }

    if (flags.ingress === true && flags['no-ingress'] === true)
      throw new Error('--ingress 与 --no-ingress 不能同时使用')
    const withIngress = flags['no-ingress'] !== true
    const cliHarness = optionalString(flags, 'harness')
    const harnessRouting = loadManagedHarnessRouting(cliHarness, process.env)
    const ingressHarness = withIngress ? harnessRouting.defaultHarness : null
    const model = resolveOptionalModel(optionalString(flags, 'model'), process.env.KEEL_MODEL)
    if (!model.ok) throw new Error(model.error.detail)
    const routing = loadModelRoutingSettings(process.env)
    if (!routing.ok) throw new Error(routing.error.detail)
    if (ingressHarness !== null) {
      const preflight = preflightModelRouting({
        harness: ingressHarness,
        routing: routing.value,
        ...(model.value === undefined ? {} : { override: model.value }),
      })
      if (!preflight.ok) throw new Error(preflight.error.detail)
    }
    const ticketWorkers = resolveTicketWorkers(flags)
    const concurrency = resolveIngressConcurrency(flags)
    const ingressInterval = positiveInteger(flags, 'ingress-interval', DEFAULT_INTERVAL_MS)

    const heartbeatMs = positiveInteger(flags, 'heartbeat-ms', DEFAULT_HEARTBEAT_MS)
    const acquire = (role: ResidentRole) =>
      acquireLockOrThrow(role, deps.acquireLock ?? acquireResidentLock, onLockLost, heartbeatMs)
    const serviceLock = await acquire('keel-service')
    locks.push(serviceLock)
    if (stop.requested) return
    if (stop.requested) return
    managedBy = process.env.KEEL_SERVICE_MANAGER === 'systemd' ? 'systemd' : 'cli'
    const launchProfile: ServiceLaunchProfile = {
      cwd: process.cwd(),
      args: [...argv],
      ticket_workers: ticketWorkers,
      with_ingress: withIngress,
      managed_by: managedBy,
      host: hostname(),
    }

    await assertServiceSchema()
    const gitCap = await probeHostGitCapability().catch(() => null)
    if (gitCap !== null && !gitCap.ready) {
      console.warn(
        JSON.stringify({
          event: 'git_capability_warning',
          version: gitCap.versionText,
          detail: gitCap.detail,
          impact: '仅限制需要纯机械合并证明的自动操作，其他就绪任务继续运行',
        }),
      )
    }
    const readiness = await collectAutonomyReadiness({
      env: process.env,
      now,
      selectedHarness: harnessRouting.defaultHarness,
      reviewHarness: harnessRouting.stages.review ?? harnessRouting.defaultHarness,
      ...(gitCap === null ? {} : { gitCapability: gitCap }),
    }).catch(() => null)
    if (readiness !== null) {
      for (const repo of readiness.repos) {
        if (repo.status === 'ready') continue
        console.warn(
          JSON.stringify({
            event: 'repo_autonomy_readiness_gap',
            repo_id: repo.repo_id,
            remote_url: repo.remote_url,
            status: repo.status,
            findings: repo.findings.map((f) => ({
              code: f.code,
              severity: f.severity,
              fact: f.fact,
              remediation: f.remediation,
            })),
          }),
        )
      }
    }
    const elevatedRepos = await loadEnabledElevatedReviewRepos()
    if (elevatedRepos.length > 0) {
      const reviewHarness = harnessRouting.stages.review ?? harnessRouting.defaultHarness
      const elevatedIssues = checkElevatedReviewProfiles({
        repos: elevatedRepos,
        reviewHarness,
        routing: routing.value,
      })
      for (const issue of elevatedIssues) {
        console.warn(
          JSON.stringify({
            event: 'elevated_review_profile_warning',
            repo_id: issue.repoId,
            remote_url: issue.remoteUrl,
            profile: issue.profile,
            harness: issue.harness,
            detail: issue.detail,
            impact: '命中加审路径时将降级为 WAITING_HUMAN，不影响其他仓库运行',
          }),
        )
      }
    }
    const worker =
      deps.worker ??
      (await createManagedTicketWorker({
        harnessRouting,
        ...(model.value === undefined ? {} : { model: model.value }),
        modelRouting: routing.value,
      }))

    let components = deps.components
    if (components === undefined) {
      const reviewRework =
        deps.reviewRework === undefined
          ? parseReviewReworkConfig(process.env)
          : { ok: true as const, value: deps.reviewRework }
      if (!reviewRework.ok) throw new Error(reviewRework.error.detail)
      const provider =
        deps.provider ??
        deps.intakeDeps?.provider ??
        new GitHubProvider(
          deps.intakeDeps?.tokenResolver === undefined
            ? {}
            : { tokenResolver: deps.intakeDeps.tokenResolver },
        )
      const ingressDeps =
        ingressHarness === null
          ? undefined
          : createIntakeDeps({
              deps: { ...deps.intakeDeps, provider },
              now,
            })
      const effectiveWorker: ManagedWorkflowWorker = {
        ...worker,
        ...(deps.worker?.pullRequests === undefined ? { pullRequests: provider } : {}),
        ...(deps.worker?.requiredChecks === undefined ? { requiredChecks: provider } : {}),
      }
      components = buildDefaultComponents({
        worker: effectiveWorker,
        ...(deps.push === undefined ? {} : { push: deps.push }),
        provider,
        reviewRework: reviewRework.value,
        modelRouting: routing.value,
        now,
        ticketWorkers,
        intervals: {
          managed: positiveInteger(flags, 'managed-interval', 1_000),
          issueScan: ingressInterval,
          outbox: positiveInteger(flags, 'outbox-interval', 2_000),
          checks: positiveInteger(flags, 'checks-interval', 10_000),
        },
        ...(ingressDeps === undefined
          ? {}
          : {
              ingress: {
                intervalMs: ingressInterval,
                concurrency,
                deps: ingressDeps,
                tokenResolver: deps.intakeDeps?.tokenResolver,
              },
            }),
      })
    }

    if (stop.requested) return
    startupSignals.off('SIGTERM', onStartupSignal)
    startupSignals.off('SIGINT', onStartupSignal)
    if (stop.requested) return
    await runService({
      components,
      instanceId,
      externalStop: stop,
      recordHealth: (record) => (lockLost ? Promise.resolve() : recordServiceHealth(record)),
      ...(deps.signals === undefined ? {} : { signals: deps.signals }),
      lockBackendPid: serviceLock.backendPid ?? null,
      launchProfile,
      now,
      heartbeatMs,
    })
  } catch (error) {
    const detail = redactError(error)
    if (locks.length > 0 && !lockLost) {
      await tryRecordServiceHealth({
        component: 'service',
        status: 'BLOCKED',
        now: now(),
        instanceId,
        pid: process.pid,
        lockBackendPid: locks[0]?.backendPid ?? null,
        reasonCode: serviceReasonCode(error),
        detail,
        checkpoint: { startup_failed: true },
      })
    }
    console.error(`serve: ${detail}`)
    process.exitCode = 1
  } finally {
    startupSignals.off('SIGTERM', onStartupSignal)
    startupSignals.off('SIGINT', onStartupSignal)
    for (const lock of locks.reverse()) await lock.release().catch(() => undefined)
    await lockLossHealth
    await (deps.closePool ?? closePool)().catch(() => undefined)
    clearTimeout(exitDeadline)
  }
}

function staleAfter(flags: Readonly<Record<string, FlagValue>>): number {
  return positiveInteger(flags, 'stale-ms', 30_000)
}

export async function serviceStatusMain(argv: readonly string[]): Promise<void> {
  try {
    const { positionals, flags } = parseArgs(argv)
    if (flags.help === true) {
      console.log(`用法: keel service-status [--stale-ms <ms>]

只读输出角色心跳、队列积压、待答问题、outbox 与 dead-letter 计数。`)
      return
    }
    noPositionals(positionals)
    if (Object.keys(flags).some((key) => key !== 'stale-ms'))
      throw new Error('service-status 只接受 --stale-ms')
    console.log(
      JSON.stringify(await readServiceStatus({ staleAfterMs: staleAfter(flags) }), null, 2),
    )
  } catch (error) {
    console.error(`service-status: ${redactError(error)}`)
    process.exitCode = 1
  }
}

export async function serviceHealthMain(argv: readonly string[]): Promise<void> {
  try {
    const { positionals, flags } = parseArgs(argv, { booleanFlags: ['json'] })
    if (flags.help === true) {
      console.log(`用法: keel service-health [--stale-ms <ms>] [--json]

只读健康检查；不认领、不调用模型、不访问 GitHub。任一必需角色缺失/陈旧/降级，
或存在 dead-letter/uncertain action 时，退出码为 1。`)
      return
    }
    noPositionals(positionals)
    if (Object.keys(flags).some((key) => !['stale-ms', 'json'].includes(key)))
      throw new Error('service-health 只接受 --stale-ms 和 --json')
    const status = await readServiceStatus({ staleAfterMs: staleAfter(flags) })
    if (flags.json === true) {
      console.log(JSON.stringify(status, null, 2))
    } else {
      console.log(
        `keel service: ${status.state} components=${status.components.length}/${status.components.length + status.missing_components.length} ` +
          `tickets=${status.pending.tickets} workflows=${status.pending.workflows} ` +
          `decisions=${status.pending.decisions} outbox=${status.pending.outbox}` +
          (status.recovery.dependency_deadlock_count > 0
            ? ` dependency_deadlocks=${status.recovery.dependency_deadlock_count}`
            : ''),
      )
      if (!status.ok) {
        const unhealthy = status.components
          .filter((c) => c.stale || c.status !== 'RUNNING')
          .map((c) => `${c.name}(${c.stale ? '心跳超时' : c.status})`)
        const missing = status.missing_components.map((name) => `${name}(未启动)`)
        const issues = [...unhealthy, ...missing]
        if (issues.length > 0) {
          console.log(`异常组件: ${issues.join('、')}`)
        }
        console.log('排查建议: 运行 keel service-status 查看明细，或运行 keel doctor 检查环境')
      }
    }
    if (!status.ok) process.exitCode = 1
  } catch (error) {
    console.error(`service-health: ${redactError(error)}`)
    process.exitCode = 1
  }
}
