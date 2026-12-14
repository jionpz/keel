/** JT-06 统一服务入口与无副作用健康检查。 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import type { GitPushGateway } from '../contracts/git-push.js'
import {
  collectAutonomyReadiness,
  probeHostGitCapability,
} from '../control/managed/readiness-preflight.js'
import type { SystemicFaultProbe } from '../control/managed/systemic-healing-policy.js'
import type { ManagedWorkflowWorker } from '../control/managed/workflow-runtime.js'
import {
  createChecksComponent,
  createManagedPoolComponent,
  createOutboxComponent,
} from '../control/service/components.js'
import {
  assertServiceSchema,
  readServiceStatus,
  recordServiceHealth,
  tryRecordServiceHealth,
} from '../control/service/health.js'
import {
  closePriorShutdownDowntimeOnStartup,
  upsertServiceObservationSegment,
} from '../control/service/observation.js'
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
import {
  acquireResidentLock,
  lockErrorMessage,
  RESIDENT_LOCK_CLASS_ID,
  RESIDENT_LOCK_OBJ_IDS,
} from '../fact/resident-lock.js'
import {
  createStopToken,
  DEFAULT_INTERVAL_MS,
  type PollerSignalSource,
  runPollerForever,
} from '../ingress/poller.js'
import { redactError } from '../shared/redact.js'
import { parseReviewReworkConfig, type ReviewReworkConfig } from '../shared/review-config.js'
import { readRuntimeIdentity, readRuntimeVersion } from '../shared/runtime-version.js'
import { parseArgs } from './argv.js'
import { loadEnabledElevatedReviewRepos } from './elevated-review-preflight.js'
import { resolveOptionalModel } from './harness-options.js'
import { loadManagedHarnessRouting } from './managed-harness-routing.js'
import {
  createPollerDeps,
  MAX_INGRESS_CONCURRENCY,
  type PollerMainDeps,
} from './managed-ingress.js'
import { createManagedTicketWorker } from './managed-worker.js'
import { loadSystemicRuntimeSettings, type SystemicRuntimeSettings } from './supervisor-runtime.js'

type FlagValue = string | number | boolean

const DEFAULT_HEARTBEAT_MS = 10_000
const LOCK_LOSS_DRAIN_MS = 30_000
const DEFAULT_CHECK_TIMEOUT_MS = 30 * 60_000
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
  const hasIngress = flags['ingress-concurrency'] !== undefined
  const hasLegacy = flags.concurrency !== undefined
  if (hasIngress && hasLegacy) {
    const ingressVal = integerInRange(
      flags['ingress-concurrency'],
      '--ingress-concurrency',
      1,
      MAX_INGRESS_CONCURRENCY,
    )
    const legacyVal = integerInRange(flags.concurrency, '--concurrency', 1, MAX_INGRESS_CONCURRENCY)
    if (ingressVal !== legacyVal) {
      throw new Error('--ingress-concurrency 与 --concurrency 不能指定冲突的并发数')
    }
    return ingressVal
  }
  if (hasIngress) {
    return integerInRange(
      flags['ingress-concurrency'],
      '--ingress-concurrency',
      1,
      MAX_INGRESS_CONCURRENCY,
    )
  }
  if (hasLegacy) {
    return integerInRange(flags.concurrency, '--concurrency', 1, MAX_INGRESS_CONCURRENCY)
  }
  return 3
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
  readonly systemicSettings?: SystemicRuntimeSettings
  readonly systemicFaultProbe?: SystemicFaultProbe
  readonly pollerDeps?: PollerMainDeps
  readonly closePool?: () => Promise<void>
}

export const SERVICE_HELP = `用法: keel serve [选项]

统一常驻服务：managed GitHub issue 接入、决策/天问、ticket 与 workflow 执行、
受控 action outbox、issue 回写投递和 required checks。
SIGTERM/SIGINT 停止新认领，等待当前动作到达安全边界后退出。

选项:
  --harness omp|claude|pi|codex   显式指定时统一覆盖 managed 阶段与 ingress 预检的 Harness
  --model <id>              也可设 KEEL_MODEL；未指定时不传模型
  --no-ingress              不运行 GitHub issue 接入 poller（默认运行）
  --workers <n>             并发 ticket worker 协程数（也可设 KEEL_TICKET_WORKERS），缺省 1，范围 0-64（0=仅运行编排协调）
  --ingress-concurrency <n> ingress 在途驱动上限，缺省 3，范围 1-64（--concurrency 为兼容别名）
  --ingress-interval <ms>   Issue 接入与规范补充扫描间隔，缺省 60000
  --managed-interval <ms>   managed 空闲轮询间隔，缺省 1000
  --outbox-interval <ms>    outbox 空闲轮询间隔，缺省 2000
  --checks-interval <ms>    required checks 轮询间隔，缺省 10000
  --heartbeat-ms <ms>       角色心跳最长间隔，缺省 10000
  --help, -h

说明:
  ingress 扫描 managed 仓库，基于 remote_mirror 基线创建 workflow 并由本服务持续推进至
  PR_READY 或受控自动合并（merged），含关闭对账与 PR 未合并重驱动；
  --no-ingress 时仅推进已持久化工作。
  outbox 同步投递 issue_delivery 中的 GitHub 评论回写。
  KEEL_JSTACK_ROUTE_PACKAGE 为 managed 仓库提供全局 pr_ready/merged route 包路径回退。
  KEEL_MANAGED_HARNESS_ROUTING_FILE 提供 managed 阶段路由；缺省读取 KEEL_HARNESS。
  KEEL_MODEL_PROFILES_FILE / KEEL_MODEL_PROFILE 提供部署方模型路由；项目不预设模型。
  同一数据库只允许一个 serve；启用 ingress 时还会与独立 poller 互斥。`

export function buildDefaultComponents(options: {
  readonly worker: ManagedWorkflowWorker
  readonly push?: GitPushGateway
  readonly provider: GitHubProvider
  readonly reviewRework?: ReviewReworkConfig
  readonly modelRouting: ModelRoutingSettings
  readonly now: () => string
  readonly ticketWorkers: number
  readonly systemicSettings?: SystemicRuntimeSettings
  readonly systemicFaultProbe?: SystemicFaultProbe
  readonly intervals: {
    readonly managed: number
    readonly issueScan: number
    readonly outbox: number
    readonly checks: number
  }
  readonly ingress?: {
    readonly intervalMs: number
    readonly concurrency: number
    readonly deps: ReturnType<typeof createPollerDeps>
    readonly tokenResolver?: PollerMainDeps['tokenResolver']
  }
}): readonly ServiceComponent[] {
  const provider = options.provider
  const pushGateway = options.push ?? new GitCliPushGateway()
  const allowedProfiles = Object.keys(options.modelRouting.profiles?.profiles ?? {})
  const systemic = options.systemicSettings ?? loadSystemicRuntimeSettings()
  const components: ServiceComponent[] = [
    {
      ...createManagedPoolComponent({
        worker: options.worker,
        ticketWorkers: options.ticketWorkers,
        intervalMs: options.intervals.managed,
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
          componentVersions: systemic.getComponentVersions,
          ...(systemic.systemicHealing === undefined
            ? {}
            : { systemicHealing: systemic.systemicHealing }),
          ...(systemic.upgradeChannel === undefined
            ? {}
            : { upgradeChannel: systemic.upgradeChannel }),
          ...(options.systemicFaultProbe === undefined
            ? {}
            : { systemicFaultProbe: options.systemicFaultProbe }),
          now: options.now,
        },
      }),
    },
    {
      ...createOutboxComponent({
        deps: {
          push: pushGateway,
          pullRequests: provider,
          checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
        },
        issues: provider,
        ...(options.reviewRework === undefined ? {} : { reviewRework: options.reviewRework }),
        intervalMs: options.intervals.outbox,
        supplementPollIntervalMs: options.intervals.issueScan,
      }),
    },
    {
      ...createChecksComponent({
        deps: {
          checks: provider,
          pollIntervalMs: options.intervals.checks,
          ...(options.reviewRework === undefined ? {} : { reviewRework: options.reviewRework }),
        },
        intervalMs: options.intervals.checks,
      }),
    },
  ]

  if (options.ingress !== undefined) {
    const noSignals: PollerSignalSource = { on: () => undefined, off: () => undefined }
    const ingress = options.ingress
    components.push({
      name: 'ingress',
      intervalMs: ingress.intervalMs,
      async run(context) {
        if (context.stop.requested) return
        const stop = createStopToken()
        const unsubscribe = context.stop.subscribe(() => stop.request())
        try {
          await runPollerForever(ingress.deps, {
            intervalMs: ingress.intervalMs,
            concurrency: ingress.concurrency,
            signals: noSignals,
            stopToken: stop,
            hostCredentials: {
              refresh: (host) => provider.refreshHostCredential(host, ingress.tokenResolver),
              report: async (missingHosts, deniedRepoIds, listFailures) => {
                const reasonCode =
                  missingHosts.length > 0 || deniedRepoIds.length > 0
                    ? 'AUTH_FAILED'
                    : listFailures[0]?.kind
                await context.reportHealth?.({
                  ...(reasonCode === undefined
                    ? { status: 'RUNNING', scanCompleted: true, consumeCompleted: false }
                    : {
                        status: 'DEGRADED',
                        scanCompleted: false,
                        consumeCompleted: false,
                        reasonCode,
                        detail: [
                          ...(missingHosts.length
                            ? [`GitHub 凭据不可用（${missingHosts.join(', ')}）`]
                            : []),
                          ...(deniedRepoIds.length
                            ? [`GitHub 拒绝访问 ${deniedRepoIds.length} 个仓库`]
                            : []),
                          ...(listFailures.length
                            ? [`无法读取 ${listFailures.length} 个仓库的 Issue 列表`]
                            : []),
                        ].join('；'),
                      }),
                  checkpoint: {
                    missing_hosts: missingHosts,
                    denied_repo_ids: deniedRepoIds,
                    unavailable_repo_ids: listFailures.map((failure) => failure.repoId),
                  },
                })
              },
            },
          })
        } finally {
          unsubscribe()
        }
      },
    })
  }
  return components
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
  let drainUpgradeIdPromise: Promise<string | null> | null = null
  let runCompletedNormally = false
  try {
    const { positionals, flags } = parseArgs(argv)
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
      'concurrency',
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
    const systemicSettings = deps.systemicSettings ?? loadSystemicRuntimeSettings(process.env)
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
    if (withIngress) locks.push(await acquire('poller'))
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
        deps.pollerDeps?.provider ??
        new GitHubProvider(
          deps.pollerDeps?.tokenResolver === undefined
            ? {}
            : { tokenResolver: deps.pollerDeps.tokenResolver },
        )
      const ingressDeps =
        ingressHarness === null
          ? undefined
          : createPollerDeps({
              maintenanceOwner: 'outbox',
              harness: ingressHarness,
              ...(model.value === undefined ? {} : { model: model.value }),
              modelRouting: routing.value,
              reviewRework: reviewRework.value,
              deps: { ...deps.pollerDeps, provider },
              shouldStop: () => stop.requested,
              now,
            })
      components = buildDefaultComponents({
        worker:
          deps.worker?.pullRequests === undefined ? { ...worker, pullRequests: provider } : worker,
        ...(deps.push === undefined ? {} : { push: deps.push }),
        provider,
        reviewRework: reviewRework.value,
        modelRouting: routing.value,
        now,
        ticketWorkers,
        systemicSettings,
        ...(deps.systemicFaultProbe === undefined
          ? {}
          : { systemicFaultProbe: deps.systemicFaultProbe }),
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
                tokenResolver: deps.pollerDeps?.tokenResolver,
              },
            }),
      })
    }

    if (stop.requested) return
    const rtId = readRuntimeIdentity({ bypassCache: true })
    const recoveryBackfillRoles = !lockLost
      ? await closePriorShutdownDowntimeOnStartup({
          instanceId,
          pid: process.pid,
          roles: ['service', ...components.map((c) => c.name)],
          runtimeVersion: rtId.version,
          runtimeDigest: rtId.runtimeDigest,
          now: now(),
        }).catch(() => new Set<never>())
      : new Set<never>()
    startupSignals.off('SIGTERM', onStartupSignal)
    startupSignals.off('SIGINT', onStartupSignal)
    if (stop.requested) return
    await runService({
      components,
      instanceId,
      externalStop: stop,
      recoveryBackfillRoles,
      recordHealth: (record) => (lockLost ? Promise.resolve() : recordServiceHealth(record)),
      recordObservation: (record) =>
        lockLost ? Promise.resolve() : upsertServiceObservationSegment(record),
      ...(deps.signals === undefined ? {} : { signals: deps.signals }),
      lockBackendPid: serviceLock.backendPid ?? null,
      launchProfile,
      onStopSignal: (signal) => {
        if (signal === 'SIGTERM' && deps.signals === undefined && drainUpgradeIdPromise === null) {
          drainUpgradeIdPromise = asRole('keel_control', async (c) => {
            const res = await c.query<{ id: string }>(
              `SELECT id FROM managed_runtime_upgrade
               WHERE component='keel' AND status='DRAINING'
               ORDER BY updated_at DESC LIMIT 1`,
            )
            return res.rows[0]?.id ?? null
          }).catch(() => null)
        }
      },
      now,
      heartbeatMs,
    })
    runCompletedNormally = true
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
    const drainUpgradeId = drainUpgradeIdPromise === null ? null : await drainUpgradeIdPromise
    for (const lock of locks.reverse()) await lock.release().catch(() => undefined)
    if (
      runCompletedNormally &&
      !lockLost &&
      drainUpgradeId !== null &&
      deps.signals === undefined
    ) {
      await handleLateDrainExitRecovery({ drainUpgradeId, managedBy, argv }).catch(() => undefined)
    }
    await lockLossHealth
    await (deps.closePool ?? closePool)().catch(() => undefined)
    clearTimeout(exitDeadline)
  }
}

async function handleLateDrainExitRecovery(input: {
  readonly drainUpgradeId: string
  readonly managedBy: 'systemd' | 'cli'
  readonly argv: readonly string[]
}): Promise<void> {
  const state = await asRole('keel_control', async (c) => {
    const upgRes = await c.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM managed_runtime_upgrade WHERE id=$1 LIMIT 1`,
      [input.drainUpgradeId],
    )
    const activeRes = await c.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM managed_runtime_upgrade
         WHERE component='keel'
           AND status IN ('DRAINING','APPLYING','MIGRATING','VERIFYING','ROLLING_BACK')
       ) AS exists`,
    )
    const locksRes = await c.query<{ service_held: boolean; upgrade_held: boolean }>(
      `SELECT
         EXISTS (
           SELECT 1 FROM pg_locks
           WHERE locktype='advisory'
             AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
             AND classid=$1::oid AND objid=$2::oid AND objsubid=2
             AND mode='ExclusiveLock' AND granted
         ) AS service_held,
         EXISTS (
           SELECT 1 FROM pg_locks
           WHERE locktype='advisory'
             AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
             AND classid=$1::oid AND objid=$3::oid AND objsubid=2
             AND mode='ExclusiveLock' AND granted
         ) AS upgrade_held`,
      [
        RESIDENT_LOCK_CLASS_ID,
        RESIDENT_LOCK_OBJ_IDS['keel-service'],
        RESIDENT_LOCK_OBJ_IDS['keel-upgrade'],
      ],
    )
    return {
      upgrade: upgRes.rows[0],
      hasActiveUpgrade: activeRes.rows[0]?.exists === true,
      serviceHeld: locksRes.rows[0]?.service_held === true,
      upgradeHeld: locksRes.rows[0]?.upgrade_held === true,
    }
  })
  if (
    state.upgrade === undefined ||
    state.upgrade.status !== 'FAILED' ||
    !(state.upgrade.last_error ?? '').includes('排空超时') ||
    state.hasActiveUpgrade ||
    state.serviceHeld ||
    state.upgradeHeld
  ) {
    return
  }
  if (input.managedBy === 'systemd') {
    console.warn(
      JSON.stringify({
        event: 'service_late_drain_exit_recovery',
        upgrade_id: input.drainUpgradeId,
        managed_by: 'systemd',
        exit_code: 75,
        detail:
          '排空超时结算 FAILED 后迟到退出，返回非零退出码交由 systemd Restart=on-failure 拉起',
      }),
    )
    process.exitCode = 75
    return
  }
  const installRoot = process.env.KEEL_INSTALL_ROOT?.trim()
  const currentEntry =
    installRoot !== undefined && installRoot !== ''
      ? join(resolve(installRoot), 'current', 'dist', 'cli', 'index.js')
      : null
  const entry =
    currentEntry !== null && existsSync(currentEntry)
      ? currentEntry
      : (process.argv[1] ?? resolve('dist/cli/index.js'))
  if (!existsSync(entry)) return
  const child = spawn(process.execPath, [entry, 'serve', ...input.argv], {
    cwd: process.cwd(),
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  child.unref()
  console.warn(
    JSON.stringify({
      event: 'service_late_drain_exit_recovery',
      upgrade_id: input.drainUpgradeId,
      managed_by: 'cli',
      replacement_pid: child.pid ?? null,
      detail: '排空超时结算 FAILED 后迟到退出，已在保留原启动参数下自愈拉起替代 serve 实例',
    }),
  )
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
    const { positionals, flags } = parseArgs(argv)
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
          `decisions=${status.pending.decisions} outbox=${status.pending.outbox}`,
      )
    }
    if (!status.ok) process.exitCode = 1
  } catch (error) {
    console.error(`service-health: ${redactError(error)}`)
    process.exitCode = 1
  }
}
