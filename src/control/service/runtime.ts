/**
 * 统一服务运行器。
 *
 * 每个角色一个独立 promise；角色异常只降级自己并按指数退避重启，不拖垮
 * 其他角色。SIGTERM / SIGINT 只停止“下一轮认领”：当前 tick 或长驻扫描
 * 自然收尾后再退出，因此不会在模型调用或外部动作中途强杀。
 */

import { randomUUID } from 'node:crypto'
import type { KeelError } from '../../contracts/errors.js'
import { isDatabaseInfraError } from '../../fact/db.js'
import { createStopToken, interruptibleSleep, type StopToken } from '../../ingress/poller.js'
import { redactSecretsInText } from '../../shared/redact.js'
import { readRuntimeIdentity } from '../../shared/runtime-version.js'
import {
  recordServiceHealth,
  type ServiceCheckpoint,
  type ServiceComponentName,
  type ServiceHealthRecord,
  type ServiceHealthStatus,
} from './health.js'
import {
  type ObservationKind,
  type ObservationStatus,
  type RecordServiceObservationInput,
  ServiceObservationRecorder,
} from './observation.js'

export interface ServiceTickResult {
  readonly worked: boolean
  readonly scanCompleted?: boolean
  readonly consumeCompleted?: boolean
  readonly backfillCompleted?: boolean
  readonly reasonCode?: string | null
  readonly detail?: string | null
  readonly checkpoint?: ServiceCheckpoint
}

export interface ServiceComponentContext {
  readonly stop: StopToken
  readonly now: () => string
  readonly instanceId: string
  heartbeat(checkpoint?: ServiceCheckpoint): Promise<void>
  reportHealth?(update: {
    readonly status: 'RUNNING' | 'DEGRADED'
    readonly reasonCode?: string | null
    readonly detail?: string | null
    readonly checkpoint?: ServiceCheckpoint
    readonly worked?: boolean
    readonly scanCompleted?: boolean
    readonly consumeCompleted?: boolean
    readonly backfillCompleted?: boolean
  }): Promise<void>
}

export interface ServiceComponent {
  readonly name: ServiceComponentName
  /** tick 模式两次空闲轮询之间的等待；常驻 run 模式忽略 */
  readonly intervalMs: number
  readonly tick?: (context: ServiceComponentContext) => Promise<ServiceTickResult>
  readonly run?: (context: ServiceComponentContext) => Promise<void>
}

export interface ServiceSignalSource {
  on(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void
  off(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void
}

export const processSignals: ServiceSignalSource = {
  on: (signal, handler) => {
    process.on(signal, handler)
  },
  off: (signal, handler) => {
    process.off(signal, handler)
  },
}

export interface ServiceLaunchProfile {
  readonly cwd: string
  readonly args: readonly string[]
  readonly ticket_workers: number
  readonly with_ingress: boolean
  readonly managed_by: 'systemd' | 'cli'
  readonly host: string
}

export interface RunServiceOptions {
  readonly components: readonly ServiceComponent[]
  readonly signals?: ServiceSignalSource
  readonly now?: () => string
  readonly instanceId?: string
  readonly pid?: number
  readonly lockBackendPid?: number | null
  readonly launchProfile?: ServiceLaunchProfile | null
  readonly onStopSignal?: (signal: 'SIGTERM' | 'SIGINT') => void
  readonly heartbeatMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly externalStop?: StopToken
  readonly onLog?: (line: Record<string, unknown>) => void
  readonly onHealthError?: (error: unknown) => void
  /** 曾停机/降级，需要下一次成功扫描写入 recovery_backfill 标志的职责集合。 */
  readonly recoveryBackfillRoles?: ReadonlySet<ServiceComponentName>
  /** 测试注入；生产默认写 `worker_health`。 */
  readonly recordHealth?: (record: ServiceHealthRecord) => Promise<void>
  /** 测试注入；传入后同步将运行观测分段写入 `managed_service_observation`。 */
  readonly recordObservation?: (record: RecordServiceObservationInput) => Promise<void>
}

interface ComponentState {
  failures: number
  lastHeartbeatAt: number
  lastSuccessAt: string | null
  status: ServiceHealthStatus
  reasonCode: string | null
  detail: string | null
  checkpoint: ServiceCheckpoint
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function clipped(value: string, limit = 2_000): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 20)}…[truncated]`
}

function errorDetail(error: unknown): string {
  const raw =
    typeof error === 'object' &&
    error !== null &&
    'detail' in error &&
    typeof (error as { detail?: unknown }).detail === 'string'
      ? String((error as { detail: string }).detail)
      : error instanceof Error
        ? error.message
        : String(error)
  return clipped(redactSecretsInText(raw))
}

export function serviceReasonCode(error: unknown): string {
  const kind =
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    typeof (error as { kind?: unknown }).kind === 'string'
      ? String((error as KeelError).kind)
      : null
  if (kind !== null) return kind
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : null
  if (code === 'ETIMEDOUT' || (error instanceof Error && error.name === 'TimeoutError'))
    return 'TIMEOUT'
  if (isDatabaseInfraError(error)) return 'DB_UNAVAILABLE'
  return 'COMPONENT_ERROR'
}

function validComponent(component: ServiceComponent): void {
  if ((component.tick === undefined) === (component.run === undefined))
    throw new Error(`服务组件 ${component.name} 必须且只能提供 tick 或 run`)
  if (!Number.isSafeInteger(component.intervalMs) || component.intervalMs <= 0)
    throw new Error(`服务组件 ${component.name} 的 intervalMs 必须是正整数`)
}

function backoffMs(failures: number, base: number, max: number): number {
  const exponent = Math.max(0, failures - 1)
  return Math.min(max, base * 2 ** Math.min(exponent, 20))
}

/**
 * 启动全部组件，直到收到停止信号。
 *
 * 返回值只在所有组件都已收尾后产生；调用方可以据此关闭连接池和释放实例锁。
 */
export async function runService(options: RunServiceOptions): Promise<void> {
  for (const component of options.components) validComponent(component)
  if (
    new Set(options.components.map((component) => component.name)).size !==
    options.components.length
  )
    throw new Error('服务组件名称不能重复')

  const now = options.now ?? (() => new Date().toISOString())
  const instanceId = options.instanceId ?? randomUUID()
  const pid = options.pid ?? process.pid
  const heartbeatMs = options.heartbeatMs ?? 10_000
  const backoffBaseMs = options.backoffBaseMs ?? 1_000
  const backoffMaxMs = options.backoffMaxMs ?? 60_000
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0)
    throw new Error('heartbeatMs 必须是正整数')
  if (!Number.isSafeInteger(backoffBaseMs) || backoffBaseMs <= 0)
    throw new Error('backoffBaseMs 必须是正整数')
  if (!Number.isSafeInteger(backoffMaxMs) || backoffMaxMs < backoffBaseMs)
    throw new Error('backoffMaxMs 必须是不小于 backoffBaseMs 的正整数')

  const signals = options.signals ?? processSignals
  const stop = options.externalStop ?? createStopToken()
  const onLog = options.onLog ?? ((line) => console.log(JSON.stringify(line)))
  const persistHealth = options.recordHealth ?? recordServiceHealth
  const onHealthError =
    options.onHealthError ??
    ((error: unknown) => console.warn('[service] health write failed', error))
  const startedAt = now()
  const componentStartedAt = new Map<ServiceComponentName, string>()

  const pendingHealthWrites = new Map<ServiceComponentName, Promise<boolean>>()
  const write = (
    component: ServiceComponentName,
    status: ServiceHealthStatus,
    input: {
      reasonCode?: string | null
      detail?: string | null
      checkpoint?: ServiceCheckpoint
      lastSuccessAt?: string | null
    } = {},
  ): Promise<boolean> => {
    const record: ServiceHealthRecord = {
      component,
      status,
      now: now(),
      instanceId,
      lockBackendPid: options.lockBackendPid ?? null,
      pid,
      reasonCode: input.reasonCode ?? null,
      detail: input.detail ?? null,
      checkpoint: input.checkpoint ?? {},
      startedAt: componentStartedAt.get(component) ?? null,
      lastSuccessAt: input.lastSuccessAt ?? null,
    }
    const persist = () =>
      persistHealth(record).then(
        () => true,
        (error: unknown) => {
          onHealthError(error)
          return false
        },
      )
    // 每个角色按提交次序落盘；慢心跳不能覆盖更新的扫描或关停状态。
    const previous = pendingHealthWrites.get(component)
    const pending = previous === undefined ? persist() : previous.then(persist, persist)
    pendingHealthWrites.set(component, pending)
    const clear = () => {
      if (pendingHealthWrites.get(component) === pending) pendingHealthWrites.delete(component)
    }
    void pending.then(clear, clear)
    return pending
  }

  const rtId = readRuntimeIdentity({ bypassCache: true })
  const pendingBackfillRoles = new Set<ServiceComponentName>(
    options.recoveryBackfillRoles === undefined ? [] : [...options.recoveryBackfillRoles],
  )
  const intervalByComponent = new Map<ServiceComponentName, number>(
    options.components.map((component) => [component.name, component.intervalMs]),
  )
  const observationRecorder =
    options.recordObservation !== undefined || options.recordHealth === undefined
      ? new ServiceObservationRecorder({
          instanceId,
          pid,
          runtimeVersion: rtId.version,
          runtimeDigest: rtId.runtimeDigest,
          enabledRoles: ['service', ...options.components.map((c) => c.name)],
          ...(options.recordObservation === undefined
            ? {}
            : { persist: options.recordObservation }),
        })
      : null
  const recordObs = async (
    name: ServiceComponentName,
    kind: ObservationKind,
    status: ObservationStatus,
    extra: {
      readonly scanCompleted?: boolean
      readonly consumeCompleted?: boolean
      readonly idleScan?: boolean
      readonly workPerformed?: boolean
      readonly backfillCompleted?: boolean
      readonly reasonCode?: string | null
      readonly detail?: string | null
      readonly sourceOrigin?: 'runtime_recorder' | 'service_shutdown'
    } = {},
  ): Promise<void> => {
    if (observationRecorder === null) return
    try {
      await observationRecorder.record({
        role: name,
        now: iso(now()),
        observationKind: kind,
        status,
        samplingIntervalMs: intervalByComponent.get(name) ?? heartbeatMs,
        ...extra,
      })
    } catch (error) {
      onHealthError(error)
    }
  }
  const runtimeCheckpoint = {
    version: rtId.version,
    tag: rtId.tag,
    source_commit: rtId.sourceCommit,
    runtime_digest: rtId.runtimeDigest,
    manifest_status: rtId.manifestStatus,
    release_root: rtId.releaseRoot,
  }

  const buildServiceCheckpoint = (draining: boolean): ServiceCheckpoint => ({
    components: options.components.map((component) => component.name),
    pid,
    started_at: startedAt,
    lock_backend_pid: options.lockBackendPid ?? null,
    ...(options.launchProfile == null ? {} : { launch_profile: options.launchProfile }),
    runtime: runtimeCheckpoint,
    draining,
  })

  const handleSignal = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (stop.requested) return
    stop.request()
    options.onStopSignal?.(signal)
    void write('service', 'RUNNING', {
      checkpoint: buildServiceCheckpoint(true),
    })
    onLog({ ts: now(), event: 'service', state: 'stopping', instance_id: instanceId })
  }
  const onSigterm = (): void => handleSignal('SIGTERM')
  const onSigint = (): void => handleSignal('SIGINT')

  signals.on('SIGTERM', onSigterm)
  signals.on('SIGINT', onSigint)
  componentStartedAt.set('service', startedAt)
  await write('service', 'STARTING', {
    checkpoint: buildServiceCheckpoint(false),
  })

  const states = new Map<ServiceComponentName, ComponentState>()
  for (const component of options.components) {
    if (stop.requested) break
    componentStartedAt.set(component.name, now())
    states.set(component.name, {
      failures: 0,
      lastHeartbeatAt: 0,
      lastSuccessAt: null,
      status: 'RUNNING',
      reasonCode: null,
      detail: null,
      checkpoint: { mode: component.run === undefined ? 'tick' : 'long_running' },
    })
    await write(component.name, 'STARTING', {
      checkpoint: states.get(component.name)?.checkpoint ?? {},
    })
  }
  if (!stop.requested) {
    await write('service', 'RUNNING', {
      checkpoint: buildServiceCheckpoint(false),
    })
    if (!stop.requested)
      onLog({ ts: now(), event: 'service', state: 'running', instance_id: instanceId, pid })
  }

  let serviceHeartbeatActive = true
  const serviceCheckpoint = (): ServiceCheckpoint => buildServiceCheckpoint(stop.requested)
  let pendingServiceHeartbeat: Promise<boolean> | undefined
  const serviceHeartbeat = setInterval(() => {
    if (!serviceHeartbeatActive || pendingHealthWrites.has('service')) return
    pendingServiceHeartbeat = write('service', 'RUNNING', {
      checkpoint: serviceCheckpoint(),
    }).then(async (ok) => {
      await recordObs('service', 'heartbeat_only', 'RUNNING', {
        scanCompleted: false,
        consumeCompleted: false,
      })
      return ok
    })
  }, heartbeatMs)
  serviceHeartbeat.unref?.()

  const heartbeat = async (
    name: ServiceComponentName,
    checkpoint?: ServiceCheckpoint,
    force = false,
  ): Promise<void> => {
    const state = states.get(name)
    if (state === undefined) return
    if (checkpoint !== undefined) state.checkpoint = checkpoint
    const current = Date.parse(now())
    if (
      !force &&
      Number.isFinite(current) &&
      state.lastHeartbeatAt > 0 &&
      current - state.lastHeartbeatAt < heartbeatMs
    )
      return
    if (Number.isFinite(current)) state.lastHeartbeatAt = current
    await write(name, state.status, {
      reasonCode: state.reasonCode,
      detail: state.detail,
      checkpoint: state.checkpoint,
      lastSuccessAt: state.lastSuccessAt,
    })
    await recordObs(
      name,
      state.status === 'DEGRADED' ? 'degraded' : 'heartbeat_only',
      state.status,
      {
        scanCompleted: false,
        consumeCompleted: false,
        reasonCode: state.reasonCode,
        detail: state.detail,
      },
    )
  }

  const reportHealth = async (
    name: ServiceComponentName,
    update: {
      readonly status: 'RUNNING' | 'DEGRADED'
      readonly reasonCode?: string | null
      readonly detail?: string | null
      readonly checkpoint?: ServiceCheckpoint
      readonly worked?: boolean
      readonly scanCompleted?: boolean
      readonly consumeCompleted?: boolean
      readonly backfillCompleted?: boolean
    },
  ): Promise<void> => {
    const state = states.get(name)
    if (state === undefined) return
    if (update.checkpoint !== undefined) state.checkpoint = update.checkpoint
    if (update.worked === true) state.lastSuccessAt = now()
    const nextStatus = update.status
    const nextReason = nextStatus === 'DEGRADED' ? (update.reasonCode ?? 'COMPONENT_ERROR') : null
    const nextDetail =
      nextStatus === 'DEGRADED' && update.detail ? errorDetail(update.detail) : null
    const changed =
      state.status !== nextStatus || state.reasonCode !== nextReason || state.detail !== nextDetail
    state.status = nextStatus
    state.reasonCode = nextReason
    state.detail = nextDetail
    const obsKind: ObservationKind =
      nextStatus === 'DEGRADED'
        ? 'degraded'
        : update.backfillCompleted === true
          ? 'recovery_backfill'
          : update.scanCompleted === true || update.worked === true
            ? 'running_scan'
            : 'heartbeat_only'
    if (!changed) {
      if (obsKind === 'running_scan' || obsKind === 'recovery_backfill') {
        const isRecovery = obsKind === 'recovery_backfill' || pendingBackfillRoles.delete(name)
        await recordObs(name, isRecovery ? 'recovery_backfill' : 'running_scan', nextStatus, {
          scanCompleted: update.scanCompleted ?? true,
          consumeCompleted: update.consumeCompleted ?? Boolean(update.worked),
          idleScan: update.worked !== true,
          workPerformed: Boolean(update.worked),
          backfillCompleted: Boolean(update.backfillCompleted) || isRecovery,
        })
        return
      }
      await heartbeat(name, state.checkpoint)
      return
    }
    const current = Date.parse(now())
    if (Number.isFinite(current)) state.lastHeartbeatAt = current
    await write(name, nextStatus, {
      reasonCode: nextReason,
      detail: nextDetail,
      checkpoint: state.checkpoint,
      lastSuccessAt: state.lastSuccessAt,
    })
    const isRecovery =
      nextStatus === 'RUNNING' &&
      (obsKind === 'recovery_backfill' ||
        (obsKind === 'running_scan' && pendingBackfillRoles.delete(name)))
    await recordObs(name, isRecovery ? 'recovery_backfill' : obsKind, nextStatus, {
      scanCompleted:
        update.scanCompleted ?? (obsKind !== 'heartbeat_only' && nextStatus === 'RUNNING'),
      consumeCompleted: update.consumeCompleted ?? Boolean(update.worked),
      idleScan: nextStatus === 'RUNNING' && update.worked !== true && obsKind === 'running_scan',
      workPerformed: Boolean(update.worked),
      backfillCompleted: Boolean(update.backfillCompleted) || isRecovery,
      reasonCode: nextReason,
      detail: nextDetail,
    })
    onLog({
      ts: now(),
      event: nextStatus === 'DEGRADED' ? 'component_degraded' : 'component_recovered',
      component: name,
      reason_code: nextReason,
      detail: nextDetail,
    })
  }

  const withPeriodicHeartbeat = async <T>(
    name: ServiceComponentName,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const timer = setInterval(() => {
      // 周期心跳非业务进度；上一次落盘未结束，不排队累计心跳。
      if (!pendingHealthWrites.has(name)) void heartbeat(name, undefined, true)
    }, heartbeatMs)
    timer.unref?.()
    try {
      return await fn()
    } finally {
      clearInterval(timer)
    }
  }

  /** 长间隔休眠或退避等待期间保持周期心跳，避免轮询间隔接近 stale 阈值时误报失联。 */
  const sleepWithHeartbeat = async (name: ServiceComponentName, ms: number): Promise<void> => {
    if (stop.requested) return
    if (ms <= heartbeatMs) {
      await interruptibleSleep(ms, stop)
      return
    }
    await withPeriodicHeartbeat(name, () => interruptibleSleep(ms, stop))
  }

  const recordFailure = async (
    component: ServiceComponent,
    state: ComponentState,
    error: unknown,
  ): Promise<void> => {
    state.failures += 1
    const reason = serviceReasonCode(error)
    const detail = errorDetail(error)
    const delay = backoffMs(state.failures, backoffBaseMs, backoffMaxMs)
    state.status = 'DEGRADED'
    state.reasonCode = reason
    state.detail = detail
    state.checkpoint = {
      mode: component.run === undefined ? 'tick' : 'long_running',
      failures: state.failures,
      next_retry_in_ms: delay,
    }
    await write(component.name, 'DEGRADED', {
      reasonCode: reason,
      detail,
      checkpoint: state.checkpoint,
      lastSuccessAt: state.lastSuccessAt,
    })
    pendingBackfillRoles.add(component.name)
    await recordObs(component.name, 'degraded', 'DEGRADED', {
      scanCompleted: false,
      consumeCompleted: false,
      reasonCode: reason,
      detail,
    })
    onLog({
      ts: now(),
      event: 'component_error',
      component: component.name,
      reason_code: reason,
      detail,
      failures: state.failures,
      retry_in_ms: delay,
    })
  }

  const tickLoop = async (
    component: ServiceComponent & {
      tick: NonNullable<ServiceComponent['tick']>
    },
  ): Promise<void> => {
    const state = states.get(component.name)
    if (state === undefined) return
    const context: ServiceComponentContext = {
      stop,
      now,
      instanceId,
      heartbeat: (checkpoint) => heartbeat(component.name, checkpoint),
      reportHealth: (update) => reportHealth(component.name, update),
    }
    while (!stop.requested) {
      try {
        const result = await withPeriodicHeartbeat(component.name, () => component.tick(context))
        if (result.checkpoint !== undefined) state.checkpoint = result.checkpoint
        if (result.reasonCode != null) {
          if (result.worked) state.lastSuccessAt = now()
          const nextDetail =
            result.detail === undefined || result.detail === null
              ? null
              : errorDetail(result.detail)
          state.status = 'DEGRADED'
          state.reasonCode = result.reasonCode
          state.detail = nextDetail
          await write(component.name, 'DEGRADED', {
            reasonCode: result.reasonCode,
            detail: nextDetail,
            checkpoint: state.checkpoint,
            lastSuccessAt: state.lastSuccessAt,
          })
          await recordObs(component.name, 'degraded', 'DEGRADED', {
            scanCompleted: result.scanCompleted ?? false,
            consumeCompleted: result.consumeCompleted ?? false,
            workPerformed: result.worked,
            reasonCode: result.reasonCode,
            detail: nextDetail,
          })
          pendingBackfillRoles.add(component.name)
          await sleepWithHeartbeat(component.name, component.intervalMs)
          continue
        }
        state.status = 'RUNNING'
        state.reasonCode = null
        state.detail = null
        if (result.worked) {
          state.failures = 0
          state.lastSuccessAt = now()
          state.lastHeartbeatAt = Date.parse(state.lastSuccessAt)
          await write(component.name, 'RUNNING', {
            reasonCode: result.reasonCode ?? null,
            detail: result.detail ?? null,
            checkpoint: state.checkpoint,
            lastSuccessAt: state.lastSuccessAt,
          })
          const isRecovery =
            Boolean(result.backfillCompleted) || pendingBackfillRoles.delete(component.name)
          await recordObs(
            component.name,
            isRecovery ? 'recovery_backfill' : 'running_scan',
            'RUNNING',
            {
              scanCompleted: result.scanCompleted ?? true,
              consumeCompleted: result.consumeCompleted ?? true,
              idleScan: false,
              workPerformed: true,
              backfillCompleted: isRecovery,
              reasonCode: result.reasonCode ?? null,
              detail: result.detail ?? null,
            },
          )
          continue
        }
        state.failures = 0
        await heartbeat(component.name, state.checkpoint)
        if (result.scanCompleted !== false) {
          const isRecovery =
            Boolean(result.backfillCompleted) || pendingBackfillRoles.delete(component.name)
          await recordObs(
            component.name,
            isRecovery ? 'recovery_backfill' : 'running_scan',
            'RUNNING',
            {
              scanCompleted: true,
              consumeCompleted: result.consumeCompleted ?? false,
              idleScan: true,
              workPerformed: false,
              backfillCompleted: isRecovery,
            },
          )
        }
        await sleepWithHeartbeat(component.name, component.intervalMs)
      } catch (error) {
        if (stop.requested) break
        await recordFailure(component, state, error)
        await sleepWithHeartbeat(
          component.name,
          backoffMs(state.failures, backoffBaseMs, backoffMaxMs),
        )
      }
    }
  }

  const runLoop = async (
    component: ServiceComponent & {
      run: NonNullable<ServiceComponent['run']>
    },
  ): Promise<void> => {
    const state = states.get(component.name)
    if (state === undefined) return
    const context: ServiceComponentContext = {
      stop,
      now,
      instanceId,
      heartbeat: (checkpoint) => heartbeat(component.name, checkpoint),
      reportHealth: (update) => reportHealth(component.name, update),
    }
    while (!stop.requested) {
      try {
        await withPeriodicHeartbeat(component.name, () => component.run(context))
        if (stop.requested) break
        await recordFailure(
          component,
          state,
          Object.assign(new Error('长驻组件在未收到停止信号时返回'), {
            kind: 'UNEXPECTED_COMPONENT_RETURN',
          }),
        )
        await interruptibleSleep(backoffMs(state.failures, backoffBaseMs, backoffMaxMs), stop)
      } catch (error) {
        if (stop.requested) break
        await recordFailure(component, state, error)
        await interruptibleSleep(backoffMs(state.failures, backoffBaseMs, backoffMaxMs), stop)
      }
    }
  }

  try {
    await Promise.all(
      options.components.map(async (component) => {
        if (component.tick !== undefined) await tickLoop({ ...component, tick: component.tick })
        else if (component.run !== undefined) await runLoop({ ...component, run: component.run })
      }),
    )
  } finally {
    serviceHeartbeatActive = false
    clearInterval(serviceHeartbeat)
    await pendingServiceHeartbeat
    signals.off('SIGTERM', onSigterm)
    signals.off('SIGINT', onSigint)
    await write('service', 'STOPPING', {
      checkpoint: {
        components: options.components.map((component) => component.name),
        stopped_at: now(),
      },
    })
    for (const component of options.components) {
      const state = states.get(component.name)
      await write(component.name, 'STOPPED', {
        checkpoint: state?.checkpoint ?? {},
        lastSuccessAt: state?.lastSuccessAt ?? null,
      })
      await recordObs(component.name, 'shutdown_downtime', 'STOPPED', {
        reasonCode: stop.requested ? 'PLANNED_SHUTDOWN' : 'SERVICE_EXIT',
        sourceOrigin: 'service_shutdown',
      })
    }
    await write('service', 'STOPPED', {
      checkpoint: {
        components: options.components.map((component) => component.name),
        started_at: startedAt,
        stopped_at: iso(now()),
        runtime: runtimeCheckpoint,
        draining: false,
      },
    })
    await recordObs('service', 'shutdown_downtime', 'STOPPED', {
      reasonCode: stop.requested ? 'PLANNED_SHUTDOWN' : 'SERVICE_EXIT',
      sourceOrigin: 'service_shutdown',
    })
    onLog({ ts: now(), event: 'service', state: 'stopped', instance_id: instanceId })
  }
}
