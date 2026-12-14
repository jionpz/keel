/**
 * JT-06 / #567：服务与执行器持续运行观测台账写入与查询。
 *
 * 将 service 各启用职责（ingress / managed / outbox / checks）与独立 ticket_worker 的
 * 「心跳 vs 完整扫描/消费 vs 降级 vs 停机恢复」按连续时间段持久化到 `managed_service_observation`，
 * 为 30 天自治认证提供可审计、不可回改历史截止快照的连续观测证据。
 */

import type { PoolClient } from 'pg'
import { asRole } from '../../fact/db.js'
import { readRuntimeIdentity } from '../../shared/runtime-version.js'

export type ObservationRole =
  | 'service'
  | 'ingress'
  | 'managed'
  | 'outbox'
  | 'checks'
  | 'ticket_worker'

export type ObservationKind =
  | 'running_scan'
  | 'heartbeat_only'
  | 'shutdown_downtime'
  | 'degraded'
  | 'recovery_backfill'

export type ObservationStatus =
  | 'STARTING'
  | 'RUNNING'
  | 'DEGRADED'
  | 'STOPPING'
  | 'STOPPED'
  | 'BLOCKED'

export type ObservationSourceOrigin =
  | 'runtime_recorder'
  | 'imported_authorized'
  | 'service_shutdown'

export interface RecordServiceObservationInput {
  readonly observationKey: string
  readonly role: ObservationRole
  readonly instanceId: string
  readonly pid?: number | null
  readonly hostLabel?: string | null
  readonly runtimeVersion?: string | null
  readonly runtimeDigest?: string | null
  readonly enabledRoles?: readonly string[]
  readonly observationKind: ObservationKind
  readonly status: ObservationStatus
  readonly scanCompleted?: boolean
  readonly consumeCompleted?: boolean
  readonly idleScan?: boolean
  readonly workPerformed?: boolean
  readonly backfillCompleted?: boolean
  readonly reasonCode?: string | null
  readonly detail?: string | null
  readonly samplingIntervalMs?: number
  readonly segmentStartedAt: string
  readonly segmentEndedAt?: string
  readonly sampleCount?: number
  readonly scanCount?: number
  readonly consumeCount?: number
  readonly sourceOrigin?: ObservationSourceOrigin
}

export interface ServiceObservationRow {
  readonly id?: number
  readonly observation_key: string
  readonly role: ObservationRole
  readonly instance_id: string
  readonly pid: number | null
  readonly host_label: string | null
  readonly runtime_version: string | null
  readonly runtime_digest: string | null
  readonly enabled_roles: readonly string[]
  readonly observation_kind: ObservationKind
  readonly status: ObservationStatus
  readonly scan_completed: boolean
  readonly consume_completed: boolean
  readonly idle_scan: boolean
  readonly work_performed: boolean
  readonly backfill_completed: boolean
  readonly reason_code: string | null
  readonly detail: string | null
  readonly sampling_interval_ms: number
  readonly segment_started_at: string
  readonly segment_ended_at: string
  readonly sample_count: number
  readonly scan_count: number
  readonly consume_count: number
  readonly source_origin: ObservationSourceOrigin
  readonly recorded_at?: string
}

const VALID_ROLES = new Set<ObservationRole>([
  'service',
  'ingress',
  'managed',
  'outbox',
  'checks',
  'ticket_worker',
])

const VALID_KINDS = new Set<ObservationKind>([
  'running_scan',
  'heartbeat_only',
  'shutdown_downtime',
  'degraded',
  'recovery_backfill',
])

const VALID_STATUSES = new Set<ObservationStatus>([
  'STARTING',
  'RUNNING',
  'DEGRADED',
  'STOPPING',
  'STOPPED',
  'BLOCKED',
])

const VALID_ORIGINS = new Set<ObservationSourceOrigin>([
  'runtime_recorder',
  'imported_authorized',
  'service_shutdown',
])

const MAX_SEGMENT_DURATION_MS = 3_600_000
const DEFAULT_SAMPLING_INTERVAL_MS = 5_000

function sanitizeReasonCode(code: string | null | undefined): string | null {
  if (code === undefined || code === null) return null
  const upper = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 96)
  if (!/^[A-Z][A-Z0-9_]{0,95}$/.test(upper)) return null
  return upper
}

function sanitizeText(value: string | null | undefined, maxLen: number): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.slice(0, maxLen)
}

function buildObservationKey(input: {
  role: ObservationRole
  instanceId: string
  observationKind: ObservationKind
  status: ObservationStatus
  startedAtMs: number
  seq: number
}): string {
  const raw = `${input.role}:${input.instanceId}:${input.observationKind}:${input.status}:${input.startedAtMs}:${input.seq}`
  return raw.slice(0, 200)
}

function normalizeAndValidateObservationInput(
  input: RecordServiceObservationInput,
  defaultOrigin: ObservationSourceOrigin,
): readonly unknown[] {
  if (!VALID_ROLES.has(input.role)) {
    throw new Error(`非法观测角色: ${String(input.role)}`)
  }
  if (!VALID_KINDS.has(input.observationKind)) {
    throw new Error(`非法观测类型: ${String(input.observationKind)}`)
  }
  if (!VALID_STATUSES.has(input.status)) {
    throw new Error(`非法观测状态: ${String(input.status)}`)
  }
  const sourceOrigin = input.sourceOrigin ?? defaultOrigin
  if (!VALID_ORIGINS.has(sourceOrigin)) {
    throw new Error(`非法观测来源: ${String(sourceOrigin)}`)
  }
  const startedMs = Date.parse(input.segmentStartedAt)
  const endedMs = Date.parse(input.segmentEndedAt ?? input.segmentStartedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs)) {
    throw new Error(`观测时间段非法: ${input.observationKey}`)
  }
  const normalizedStartedIso = new Date(startedMs).toISOString()
  const normalizedEndedIso = new Date(Math.max(startedMs, endedMs)).toISOString()
  const samplingMs = Math.max(
    1,
    Math.min(3_600_000, Math.round(input.samplingIntervalMs ?? DEFAULT_SAMPLING_INTERVAL_MS)),
  )
  const enabledRoles = [
    ...new Set((input.enabledRoles ?? []).filter((r) => typeof r === 'string' && r.length > 0)),
  ]
  const sampleCount = Math.max(1, Math.round(input.sampleCount ?? 1))
  const scanCount = Math.max(0, Math.round(input.scanCount ?? (input.scanCompleted ? 1 : 0)))
  const consumeCount = Math.max(
    0,
    Math.round(input.consumeCount ?? (input.consumeCompleted ? 1 : 0)),
  )

  return [
    input.observationKey.slice(0, 200),
    input.role,
    input.instanceId,
    input.pid ?? null,
    sanitizeText(input.hostLabel, 128),
    sanitizeText(input.runtimeVersion, 128),
    sanitizeText(input.runtimeDigest, 128),
    JSON.stringify(enabledRoles),
    input.observationKind,
    input.status,
    input.scanCompleted ?? false,
    input.consumeCompleted ?? false,
    input.idleScan ?? false,
    input.workPerformed ?? false,
    input.backfillCompleted ?? false,
    sanitizeReasonCode(input.reasonCode),
    sanitizeText(input.detail, 2000),
    samplingMs,
    normalizedStartedIso,
    normalizedEndedIso,
    sampleCount,
    scanCount,
    consumeCount,
    sourceOrigin,
  ]
}

async function insertObservationRow(
  client: PoolClient,
  input: RecordServiceObservationInput,
  mode: 'coalesce' | 'ignore_duplicate',
): Promise<boolean> {
  const params = normalizeAndValidateObservationInput(
    input,
    mode === 'ignore_duplicate' ? 'imported_authorized' : 'runtime_recorder',
  )
  const conflictClause =
    mode === 'ignore_duplicate'
      ? 'ON CONFLICT (observation_key) DO NOTHING'
      : `ON CONFLICT (observation_key) DO UPDATE SET
         pid = COALESCE(EXCLUDED.pid, managed_service_observation.pid),
         host_label = COALESCE(EXCLUDED.host_label, managed_service_observation.host_label),
         runtime_version = COALESCE(managed_service_observation.runtime_version, EXCLUDED.runtime_version),
         runtime_digest = COALESCE(managed_service_observation.runtime_digest, EXCLUDED.runtime_digest),
         scan_completed = managed_service_observation.scan_completed OR EXCLUDED.scan_completed,
         consume_completed = managed_service_observation.consume_completed OR EXCLUDED.consume_completed,
         idle_scan = managed_service_observation.idle_scan AND EXCLUDED.idle_scan,
         work_performed = managed_service_observation.work_performed OR EXCLUDED.work_performed,
         backfill_completed = managed_service_observation.backfill_completed OR EXCLUDED.backfill_completed,
         reason_code = COALESCE(EXCLUDED.reason_code, managed_service_observation.reason_code),
         detail = COALESCE(EXCLUDED.detail, managed_service_observation.detail),
         segment_ended_at = GREATEST(managed_service_observation.segment_ended_at, EXCLUDED.segment_ended_at),
         sample_count = managed_service_observation.sample_count + EXCLUDED.sample_count,
         scan_count = managed_service_observation.scan_count + EXCLUDED.scan_count,
         consume_count = managed_service_observation.consume_count + EXCLUDED.consume_count,
         updated_at = now()`

  const res = await client.query(
    `INSERT INTO managed_service_observation (
       observation_key, role, instance_id, pid, host_label,
       runtime_version, runtime_digest, enabled_roles,
       observation_kind, status,
       scan_completed, consume_completed, idle_scan, work_performed, backfill_completed,
       reason_code, detail, sampling_interval_ms,
       segment_started_at, segment_ended_at,
       sample_count, scan_count, consume_count, source_origin
     )
     VALUES (
       $1, $2, $3::uuid, $4, $5,
       $6, $7, $8::jsonb,
       $9, $10,
       $11, $12, $13, $14, $15,
       $16, $17, $18,
       $19::timestamptz, $20::timestamptz,
       $21, $22, $23, $24
     )
     ${conflictClause}`,
    [...params],
  )
  return (res.rowCount ?? 0) > 0
}

/** 确认迁移 052 已创建连续观测台账表（只读预检）。 */
export async function assertServiceObservationSchema(): Promise<void> {
  await asRole('keel_control', async (c) => {
    await c.query(
      `SELECT observation_key, role, instance_id, runtime_version, runtime_digest,
              observation_kind, status, scan_completed, consume_completed,
              segment_started_at, segment_ended_at
       FROM managed_service_observation LIMIT 0`,
    )
  })
}

/** 插入或单调向前延伸一条连续运行观测分段。 */
export async function upsertServiceObservationSegment(
  input: RecordServiceObservationInput,
): Promise<void> {
  await asRole('keel_control', async (c) => {
    await insertObservationRow(c, input, 'coalesce')
  })
}

/**
 * 服务或重启拉起时检查最近一段同制品停机尾标并闭合 `[prev_stop, restart_at]` 可追溯停机窗口，
 * 避免计划重启或升级跨度被误判为失联盲区，同时将真实停机计入累计统计。
 * 返回存在停机重启需补扫标志的角色集合。
 */
export async function closePriorShutdownDowntimeOnStartup<
  TRole extends ObservationRole = ObservationRole,
>(input: {
  readonly instanceId: string
  readonly pid: number
  readonly roles: readonly TRole[]
  readonly runtimeVersion: string | null
  readonly runtimeDigest: string | null
  readonly now: string
}): Promise<Set<TRole>> {
  const bridgedRoles = new Set<TRole>()
  const restartMs = Date.parse(input.now)
  if (!Number.isFinite(restartMs)) return bridgedRoles

  await asRole('keel_control', async (c) => {
    for (const role of input.roles) {
      const prev = await c.query<{
        status: string
        observation_kind: string
        runtime_version: string | null
        runtime_digest: string | null
        segment_ended_at: Date | string
        reason_code: string | null
      }>(
        `SELECT status, observation_kind, runtime_version, runtime_digest, segment_ended_at, reason_code
         FROM managed_service_observation
         WHERE role = $1
         ORDER BY segment_ended_at DESC, id DESC
         LIMIT 1`,
        [role],
      )
      const latest = prev.rows[0]
      if (latest === undefined) continue
      const isStopped =
        latest.observation_kind === 'shutdown_downtime' ||
        latest.status === 'STOPPED' ||
        latest.status === 'STOPPING'
      if (!isStopped) continue
      const stopIso =
        latest.segment_ended_at instanceof Date
          ? latest.segment_ended_at.toISOString()
          : new Date(String(latest.segment_ended_at)).toISOString()
      const stopMs = Date.parse(stopIso)
      if (!Number.isFinite(stopMs) || stopMs >= restartMs) continue
      const verMatch = latest.runtime_version === input.runtimeVersion
      const digMatch = latest.runtime_digest === input.runtimeDigest
      if (!verMatch || !digMatch) continue
      await insertObservationRow(
        c,
        {
          observationKey: `shutdown_bridge:${role}:${input.instanceId}`,
          role,
          instanceId: input.instanceId,
          pid: input.pid,
          runtimeVersion: input.runtimeVersion,
          runtimeDigest: input.runtimeDigest,
          enabledRoles: input.roles,
          observationKind: 'shutdown_downtime',
          status: 'STOPPED',
          scanCompleted: false,
          consumeCompleted: false,
          reasonCode: latest.reason_code ?? 'PLANNED_SHUTDOWN',
          detail: '服务优雅停机至本次同制品拉起之间的可追溯停机窗口',
          segmentStartedAt: stopIso,
          segmentEndedAt: new Date(restartMs).toISOString(),
          sourceOrigin: 'service_shutdown',
        },
        'coalesce',
      )
      bridgedRoles.add(role)
    }
  })
  return bridgedRoles
}

export interface ImportServiceObservationsResult {
  readonly imported: number
  readonly deduplicated: number
}

/**
 * 导入已授权的外部运维观测证据（幂等写入，不覆盖历史同 key 分段）。
 */
export async function importAuthorizedServiceObservations(
  rows: readonly RecordServiceObservationInput[],
): Promise<ImportServiceObservationsResult> {
  let imported = 0
  let deduplicated = 0
  await asRole('keel_control', async (c) => {
    for (const row of rows) {
      const inserted = await insertObservationRow(c, row, 'ignore_duplicate')
      if (inserted) imported += 1
      else deduplicated += 1
    }
  })
  return { imported, deduplicated }
}

interface ActiveSegmentState {
  readonly observationKey: string
  readonly observationKind: ObservationKind
  readonly status: ObservationStatus
  readonly runtimeVersion: string | null
  readonly runtimeDigest: string | null
  readonly samplingIntervalMs: number
  readonly sourceOrigin: ObservationSourceOrigin
  readonly segmentStartedAtMs: number
  segmentEndedAtMs: number
}

export interface TrackerSampleInput {
  readonly role: ObservationRole
  readonly now: string
  readonly observationKind: ObservationKind
  readonly status: ObservationStatus
  readonly scanCompleted?: boolean
  readonly consumeCompleted?: boolean
  readonly idleScan?: boolean
  readonly workPerformed?: boolean
  readonly backfillCompleted?: boolean
  readonly reasonCode?: string | null
  readonly detail?: string | null
  readonly samplingIntervalMs?: number
  readonly sourceOrigin?: ObservationSourceOrigin
}

/**
 * 在单个服务 / Worker 进程生命周期内合并连续同类观测分段并控制单段时长上限（默认 1 小时切段）。
 *
 * 关键不变量：
 * 1. 按 `(role, observationKind)` 独立追踪活跃分段，避免纯 `heartbeat_only` 信号打断正在合并的 `running_scan`；
 * 2. 一旦发生 `degraded` 或 `shutdown_downtime`，立即清空对应角色的 `running_scan` / `recovery_backfill` 游标，防止跨停机/故障静默拼连；
 * 3. 同角色写入严格串行且先持久化后更新内存游标，数据库写入失败时不伪造连续跨度，恢复后自然留下可审计缺口。
 */
export class ServiceObservationRecorder {
  private readonly segments = new Map<string, ActiveSegmentState>()
  private readonly pendingByRole = new Map<ObservationRole, Promise<void>>()
  private seq = 0
  private readonly persist: (input: RecordServiceObservationInput) => Promise<void>
  private readonly instanceId: string
  private readonly pid: number
  private readonly hostLabel: string | null
  private readonly runtimeVersion: string | null
  private readonly runtimeDigest: string | null
  private readonly enabledRoles: readonly string[]
  private readonly maxCoalesceGapMs: number

  constructor(options: {
    readonly instanceId: string
    readonly pid?: number
    readonly hostLabel?: string | null
    readonly runtimeVersion?: string | null
    readonly runtimeDigest?: string | null
    readonly enabledRoles: readonly string[]
    readonly maxCoalesceGapMs?: number
    readonly persist?: (input: RecordServiceObservationInput) => Promise<void>
  }) {
    const rtId =
      options.runtimeVersion !== undefined && options.runtimeDigest !== undefined
        ? null
        : readRuntimeIdentity()
    this.instanceId = options.instanceId
    this.pid = options.pid ?? process.pid
    this.hostLabel = sanitizeText(options.hostLabel, 128)
    this.runtimeVersion =
      options.runtimeVersion !== undefined
        ? sanitizeText(options.runtimeVersion, 128)
        : sanitizeText(rtId?.version, 128)
    this.runtimeDigest =
      options.runtimeDigest !== undefined
        ? sanitizeText(options.runtimeDigest, 128)
        : sanitizeText(rtId?.runtimeDigest, 128)
    this.enabledRoles = [...new Set(options.enabledRoles)]
    this.maxCoalesceGapMs = Math.max(10_000, options.maxCoalesceGapMs ?? 120_000)
    this.persist = options.persist ?? upsertServiceObservationSegment
  }

  record(sample: TrackerSampleInput): Promise<RecordServiceObservationInput> {
    const prevQueue = this.pendingByRole.get(sample.role) ?? Promise.resolve()
    let release!: () => void
    const nextQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    this.pendingByRole.set(sample.role, nextQueue)
    return prevQueue
      .catch(() => {})
      .then(() => this.recordSerialized(sample))
      .finally(() => {
        release()
      })
  }

  private async recordSerialized(
    sample: TrackerSampleInput,
  ): Promise<RecordServiceObservationInput> {
    const nowMs = Date.parse(sample.now)
    if (!Number.isFinite(nowMs)) {
      throw new Error(`无效观测时间: ${sample.now}`)
    }
    const samplingIntervalMs = Math.max(
      1,
      Math.min(3_600_000, Math.round(sample.samplingIntervalMs ?? DEFAULT_SAMPLING_INTERVAL_MS)),
    )
    const sourceOrigin = sample.sourceOrigin ?? 'runtime_recorder'
    const slotKey = `${sample.role}:${sample.observationKind}`
    const prev = this.segments.get(slotKey)
    const maxGapMs = Math.max(samplingIntervalMs * 2 + 60_000, this.maxCoalesceGapMs)
    const canCoalesce =
      prev !== undefined &&
      prev.observationKind === sample.observationKind &&
      prev.status === sample.status &&
      prev.runtimeVersion === this.runtimeVersion &&
      prev.runtimeDigest === this.runtimeDigest &&
      prev.samplingIntervalMs === samplingIntervalMs &&
      prev.sourceOrigin === sourceOrigin &&
      nowMs >= prev.segmentEndedAtMs &&
      nowMs - prev.segmentEndedAtMs <= maxGapMs &&
      nowMs - prev.segmentStartedAtMs <= MAX_SEGMENT_DURATION_MS

    const nextState: ActiveSegmentState =
      canCoalesce && prev !== undefined
        ? {
            ...prev,
            segmentEndedAtMs: nowMs,
          }
        : (() => {
            this.seq += 1
            return {
              observationKey: buildObservationKey({
                role: sample.role,
                instanceId: this.instanceId,
                observationKind: sample.observationKind,
                status: sample.status,
                startedAtMs: nowMs,
                seq: this.seq,
              }),
              observationKind: sample.observationKind,
              status: sample.status,
              runtimeVersion: this.runtimeVersion,
              runtimeDigest: this.runtimeDigest,
              samplingIntervalMs,
              sourceOrigin,
              segmentStartedAtMs: nowMs,
              segmentEndedAtMs: nowMs,
            }
          })()

    const record: RecordServiceObservationInput = {
      observationKey: nextState.observationKey,
      role: sample.role,
      instanceId: this.instanceId,
      pid: this.pid,
      hostLabel: this.hostLabel,
      runtimeVersion: this.runtimeVersion,
      runtimeDigest: this.runtimeDigest,
      enabledRoles: this.enabledRoles,
      observationKind: sample.observationKind,
      status: sample.status,
      scanCompleted: sample.scanCompleted ?? false,
      consumeCompleted: sample.consumeCompleted ?? false,
      idleScan: sample.idleScan ?? false,
      workPerformed: sample.workPerformed ?? false,
      backfillCompleted: sample.backfillCompleted ?? false,
      reasonCode: sample.reasonCode ?? null,
      detail: sample.detail ?? null,
      samplingIntervalMs,
      segmentStartedAt: new Date(nextState.segmentStartedAtMs).toISOString(),
      segmentEndedAt: new Date(nowMs).toISOString(),
      sampleCount: 1,
      scanCount: sample.scanCompleted ? 1 : 0,
      consumeCount: sample.consumeCompleted ? 1 : 0,
      sourceOrigin,
    }
    await this.persist(record)
    // 严格在持久化成功后提交内存状态；发生故障/停机时断开活跃扫描段合并
    if (sample.observationKind === 'degraded' || sample.observationKind === 'shutdown_downtime') {
      this.segments.delete(`${sample.role}:running_scan`)
      this.segments.delete(`${sample.role}:recovery_backfill`)
    }
    this.segments.set(slotKey, nextState)
    return record
  }
}

/** 读取指定观测窗口内的服务持续观测分段（严格裁剪到 <= until）。 */
export async function queryServiceObservations(
  query: (sql: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>,
  options: {
    readonly since?: string
    readonly until?: string
  } = {},
): Promise<ServiceObservationRow[]> {
  const params: unknown[] = []
  const where: string[] = []
  if (options.since !== undefined) {
    params.push(options.since)
    where.push(`segment_ended_at >= $${params.length}::timestamptz`)
  }
  if (options.until !== undefined) {
    params.push(options.until)
    where.push(`segment_started_at <= $${params.length}::timestamptz`)
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const rows = await query(
    `SELECT id, observation_key, role, instance_id, pid, host_label,
            runtime_version, runtime_digest, enabled_roles,
            observation_kind, status,
            scan_completed, consume_completed, idle_scan, work_performed, backfill_completed,
            reason_code, detail, sampling_interval_ms,
            segment_started_at, segment_ended_at,
            sample_count, scan_count, consume_count, source_origin, recorded_at
     FROM managed_service_observation
     ${whereClause}
     ORDER BY segment_started_at ASC, segment_ended_at ASC, observation_key ASC`,
    params,
  )
  return rows.map((row) => {
    const startRaw = row.segment_started_at
    const endRaw = row.segment_ended_at
    const recRaw = row.recorded_at
    const startIso =
      startRaw instanceof Date ? startRaw.toISOString() : new Date(String(startRaw)).toISOString()
    const endIso =
      endRaw instanceof Date ? endRaw.toISOString() : new Date(String(endRaw)).toISOString()
    const recordedIso =
      recRaw instanceof Date
        ? recRaw.toISOString()
        : recRaw !== null && recRaw !== undefined
          ? new Date(String(recRaw)).toISOString()
          : undefined
    const rolesRaw = Array.isArray(row.enabled_roles)
      ? row.enabled_roles.filter((v): v is string => typeof v === 'string')
      : []
    const untilMs = options.until !== undefined ? Date.parse(options.until) : Number.NaN
    // 严防恢复后延伸的分段倒灌截止快照之后
    const clippedEndIso =
      Number.isFinite(untilMs) && Date.parse(endIso) > untilMs
        ? new Date(untilMs).toISOString()
        : endIso
    return {
      ...(typeof row.id === 'number' || typeof row.id === 'string' ? { id: Number(row.id) } : {}),
      observation_key: String(row.observation_key),
      role: String(row.role) as ObservationRole,
      instance_id: String(row.instance_id),
      pid: typeof row.pid === 'number' ? row.pid : null,
      host_label: typeof row.host_label === 'string' ? row.host_label : null,
      runtime_version: typeof row.runtime_version === 'string' ? row.runtime_version : null,
      runtime_digest: typeof row.runtime_digest === 'string' ? row.runtime_digest : null,
      enabled_roles: rolesRaw,
      observation_kind: String(row.observation_kind) as ObservationKind,
      status: String(row.status) as ObservationStatus,
      scan_completed: Boolean(row.scan_completed),
      consume_completed: Boolean(row.consume_completed),
      idle_scan: Boolean(row.idle_scan),
      work_performed: Boolean(row.work_performed),
      backfill_completed: Boolean(row.backfill_completed),
      reason_code: typeof row.reason_code === 'string' ? row.reason_code : null,
      detail: typeof row.detail === 'string' ? row.detail : null,
      sampling_interval_ms: Number(row.sampling_interval_ms ?? DEFAULT_SAMPLING_INTERVAL_MS),
      segment_started_at: startIso,
      segment_ended_at: clippedEndIso,
      sample_count: Number(row.sample_count ?? 1),
      scan_count: Number(row.scan_count ?? 0),
      consume_count: Number(row.consume_count ?? 0),
      source_origin: String(row.source_origin ?? 'runtime_recorder') as ObservationSourceOrigin,
      ...(recordedIso === undefined ? {} : { recorded_at: recordedIso }),
    }
  })
}
