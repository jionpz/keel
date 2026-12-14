/**
 * #567：连续服务观测窗口审计与消费者活性判断。
 *
 * 将 `managed_service_observation` 或导入的授权观测证据按冻结的 SLO 契约裁剪至 `[windowStart, windowEnd]`，
 * 核对全启用职责（ingress / managed / outbox / checks / 可选 ticket_worker）是否连续真实扫描消费，
 * 严格区分「真实扫描/空闲扫描」与「仅首尾心跳 / 无版本归属 / 混入异版填空 / 采集中断 / 角色失联 / 可追溯停机恢复」。
 */

import type {
  ObservationKind,
  ObservationRole,
  ObservationSourceOrigin,
  ObservationStatus,
  ServiceObservationRow,
} from '../service/observation.js'

export type RequiredObservationRole = Exclude<ObservationRole, 'service'>

export const DEFAULT_REQUIRED_OBSERVATION_ROLES: readonly RequiredObservationRole[] = [
  'ingress',
  'managed',
  'outbox',
  'checks',
]

export interface ServiceObservationContract {
  readonly contract_version: 'keel.service_observation.v1'
  readonly required_roles: readonly ObservationRole[]
  readonly expected_sampling_interval_ms: number
  readonly max_allowed_sample_lag_ms: number
  readonly max_single_outage_ms: number
  readonly max_cumulative_downtime_ms: number
  readonly min_scan_coverage_ratio: number
  readonly rationale: string
}

export const DEFAULT_SERVICE_OBSERVATION_CONTRACT: ServiceObservationContract = {
  contract_version: 'keel.service_observation.v1',
  required_roles: DEFAULT_REQUIRED_OBSERVATION_ROLES,
  expected_sampling_interval_ms: 5_000,
  max_allowed_sample_lag_ms: 60_000,
  max_single_outage_ms: 1_800_000,
  max_cumulative_downtime_ms: 3_600_000,
  min_scan_coverage_ratio: 0.95,
  rationale:
    '依据 service-runtime SLO：各启用组件默认轮询 <=5s、worker_health STALE 容限 15s；放宽至 <=60s 允许单轮慢检查或短暂调度抖动而不掩盖盲区；单次可追溯重启/故障恢复停机 <=30m 且全窗累计 <=60m，避免超出 24h 交付时限而不自知。',
}

export type ServiceObservationSegmentInput = {
  readonly observation_key?: string
  readonly observationKey?: string
  readonly role: ObservationRole
  readonly instance_id?: string
  readonly instanceId?: string
  readonly runtime_version?: string | null
  readonly runtimeVersion?: string | null
  readonly runtime_digest?: string | null
  readonly runtimeDigest?: string | null
  readonly enabled_roles?: readonly string[]
  readonly enabledRoles?: readonly string[]
  readonly observation_kind?: ObservationKind
  readonly observationKind?: ObservationKind
  readonly status: ObservationStatus
  readonly scan_completed?: boolean
  readonly scanCompleted?: boolean
  readonly consume_completed?: boolean
  readonly consumeCompleted?: boolean
  readonly idle_scan?: boolean
  readonly idleScan?: boolean
  readonly work_performed?: boolean
  readonly workPerformed?: boolean
  readonly backfill_completed?: boolean
  readonly backfillCompleted?: boolean
  readonly reason_code?: string | null
  readonly reasonCode?: string | null
  readonly detail?: string | null
  readonly sampling_interval_ms?: number
  readonly samplingIntervalMs?: number
  readonly segment_started_at?: string
  readonly segmentStartedAt?: string
  readonly segment_ended_at?: string
  readonly segmentEndedAt?: string
  readonly sample_count?: number
  readonly sampleCount?: number
  readonly scan_count?: number
  readonly scanCount?: number
  readonly consume_count?: number
  readonly consumeCount?: number
  readonly source_origin?: ObservationSourceOrigin
  readonly sourceOrigin?: ObservationSourceOrigin
  readonly recorded_at?: string
  readonly recordedAt?: string
}

export type ServiceObservationGapKind =
  | 'MISSING_OBSERVATION'
  | 'UNATTRIBUTED_VERSION'
  | 'FOREIGN_ARTIFACT_MIXED'
  | 'HEARTBEAT_ONLY_NO_SCAN'
  | 'ROLE_NO_CONSUMPTION'
  | 'COLLECTOR_INTERRUPTED'
  | 'UNOBSERVED_GAP'
  | 'DOWNTIME_SLO_EXCEEDED'
  | 'UNRECOVERED_DOWNTIME'

export interface ServiceObservationGapRecord {
  readonly kind: ServiceObservationGapKind
  readonly role: ObservationRole | 'all'
  readonly start_at: string
  readonly end_at: string
  readonly duration_ms: number
  readonly detail: string
  readonly affected_original_issues: readonly string[]
}

export interface RoleObservationCoverageSummary {
  readonly role: ObservationRole
  readonly active_scan_ms: number
  readonly idle_scan_ms: number
  readonly work_scan_ms: number
  readonly heartbeat_only_ms: number
  readonly degraded_ms: number
  readonly traceable_downtime_ms: number
  readonly recovery_backfill_count: number
  readonly unobserved_gap_ms: number
  readonly foreign_artifact_ms: number
  readonly unattributed_ms: number
  readonly max_gap_ms: number
  readonly scan_count: number
  readonly consume_count: number
  readonly active_as_of_until: boolean
  readonly coverage_ratio: number
}

export interface ContinuousServiceObservationReport {
  readonly status: 'CERTIFIED' | 'MISSING_OBSERVATION' | 'GAP_OR_STARVATION' | 'CONTAMINATED'
  readonly certified: boolean
  readonly contract: ServiceObservationContract
  readonly window_start: string
  readonly window_end: string
  readonly window_duration_ms: number
  readonly target_artifact: string | null
  readonly segments_total: number
  readonly duplicate_segments_collapsed: number
  readonly out_of_order_segments_reordered: number
  readonly post_until_backfills_excluded: number
  readonly active_coverage_ms: number
  readonly active_coverage_ratio: number
  readonly idle_scan_ms: number
  readonly traceable_downtime_ms: number
  readonly max_single_outage_ms: number
  readonly cumulative_downtime_ms: number
  readonly max_unobserved_gap_ms: number
  readonly unattributed_segments: number
  readonly foreign_artifact_segments: number
  readonly heartbeat_only_without_scan_gaps: number
  readonly role_summaries: readonly RoleObservationCoverageSummary[]
  readonly active_consumers_as_of_until: {
    readonly known: boolean
    readonly as_of: string
    readonly active_roles: readonly ObservationRole[]
    readonly inactive_roles: readonly ObservationRole[]
  }
  readonly gaps: readonly ServiceObservationGapRecord[]
  readonly blocking_reasons: readonly string[]
  readonly affected_original_issues: readonly string[]
  readonly downtime_and_lag_summary: string
}

interface NormalizedSegment {
  readonly observationKey: string
  readonly role: ObservationRole
  readonly instanceId: string
  readonly runtimeVersion: string | null
  readonly runtimeDigest: string | null
  readonly observationKind: ObservationKind
  readonly status: ObservationStatus
  readonly scanCompleted: boolean
  readonly consumeCompleted: boolean
  readonly idleScan: boolean
  readonly workPerformed: boolean
  readonly backfillCompleted: boolean
  readonly reasonCode: string | null
  readonly samplingIntervalMs: number
  readonly startMs: number
  readonly endMs: number
  readonly scanCount: number
  readonly consumeCount: number
  readonly sourceOrigin: ObservationSourceOrigin
  readonly recordedMs: number | null
}

interface IntervalMs {
  readonly start: number
  readonly end: number
}

export interface IssueActivityWindowRef {
  readonly canonical_key: string
  readonly first_intake_at: string
  readonly completed_at: string | null
}

function normStr(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed.length === 0 || trimmed === 'unknown' ? null : trimmed
}

function mergeIntervals(intervals: readonly IntervalMs[], joinGapMs = 0): IntervalMs[] {
  if (intervals.length === 0) return []
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: IntervalMs[] = []
  for (const item of sorted) {
    if (item.end < item.start) continue
    const last = merged[merged.length - 1]
    if (last === undefined) {
      merged.push(item)
      continue
    }
    if (item.start <= last.end + joinGapMs) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, item.end) }
    } else {
      merged.push(item)
    }
  }
  return merged
}

function sumIntervalsMs(intervals: readonly IntervalMs[]): number {
  return intervals.reduce((sum, item) => sum + Math.max(0, item.end - item.start), 0)
}

function subtractIntervals(
  domainStart: number,
  domainEnd: number,
  covered: readonly IntervalMs[],
): IntervalMs[] {
  if (domainEnd <= domainStart) return []
  const merged = mergeIntervals(
    covered
      .map((item) => ({
        start: Math.max(domainStart, item.start),
        end: Math.min(domainEnd, item.end),
      }))
      .filter((item) => item.end > item.start),
  )
  const gaps: IntervalMs[] = []
  let cursor = domainStart
  for (const seg of merged) {
    if (seg.start > cursor) {
      gaps.push({ start: cursor, end: seg.start })
    }
    cursor = Math.max(cursor, seg.end)
  }
  if (cursor < domainEnd) {
    gaps.push({ start: cursor, end: domainEnd })
  }
  return gaps
}

function intersectIntervals(a: readonly IntervalMs[], b: readonly IntervalMs[]): IntervalMs[] {
  const ma = mergeIntervals(a)
  const mb = mergeIntervals(b)
  const out: IntervalMs[] = []
  let i = 0
  let j = 0
  while (i < ma.length && j < mb.length) {
    const segA = ma[i]
    const segB = mb[j]
    if (segA === undefined || segB === undefined) break
    const start = Math.max(segA.start, segB.start)
    const end = Math.min(segA.end, segB.end)
    if (end > start) out.push({ start, end })
    if (segA.end < segB.end) i += 1
    else j += 1
  }
  return out
}

function findAffectedIssues(
  startMs: number,
  endMs: number,
  issues: readonly IssueActivityWindowRef[],
  windowEndMs: number,
): string[] {
  const keys: string[] = []
  for (const issue of issues) {
    const s = Date.parse(issue.first_intake_at)
    const e = issue.completed_at !== null ? Date.parse(issue.completed_at) : windowEndMs
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue
    const issueEnd = Math.max(s, e)
    if (s <= endMs && issueEnd >= startMs) {
      keys.push(issue.canonical_key)
    }
  }
  return [...new Set(keys)].sort()
}

function normalizeSegment(
  raw: ServiceObservationSegmentInput | ServiceObservationRow,
  index: number,
): {
  readonly seg: NormalizedSegment
  readonly rawStartMs: number
} | null {
  const startRaw =
    raw.segment_started_at ?? ('segmentStartedAt' in raw ? raw.segmentStartedAt : undefined)
  const endRaw =
    raw.segment_ended_at ?? ('segmentEndedAt' in raw ? raw.segmentEndedAt : undefined) ?? startRaw
  if (!startRaw || !endRaw) return null
  const startMs = Date.parse(startRaw)
  const endMs = Date.parse(endRaw)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null
  const recRaw = raw.recorded_at ?? ('recordedAt' in raw ? raw.recordedAt : undefined)
  const recordedMs = recRaw ? Date.parse(recRaw) : Number.NaN
  const observationKind =
    raw.observation_kind ??
    ('observationKind' in raw ? raw.observationKind : undefined) ??
    'running_scan'
  const scanCompleted =
    raw.scan_completed ?? ('scanCompleted' in raw ? raw.scanCompleted : undefined) ?? false
  const consumeCompleted =
    raw.consume_completed ?? ('consumeCompleted' in raw ? raw.consumeCompleted : undefined) ?? false
  const idleScan = raw.idle_scan ?? ('idleScan' in raw ? raw.idleScan : undefined) ?? false
  const workPerformed =
    raw.work_performed ?? ('workPerformed' in raw ? raw.workPerformed : undefined) ?? false
  const backfillCompleted =
    raw.backfill_completed ??
    ('backfillCompleted' in raw ? raw.backfillCompleted : undefined) ??
    false
  const samplingIntervalMs = Math.max(
    1,
    Math.round(
      raw.sampling_interval_ms ??
        ('samplingIntervalMs' in raw ? raw.samplingIntervalMs : undefined) ??
        5_000,
    ),
  )
  return {
    rawStartMs: startMs,
    seg: {
      observationKey:
        raw.observation_key ??
        ('observationKey' in raw ? raw.observationKey : undefined) ??
        `anon:${raw.role}:${startMs}:${index}`,
      role: raw.role,
      instanceId:
        raw.instance_id ??
        ('instanceId' in raw ? raw.instanceId : undefined) ??
        '00000000-0000-0000-0000-000000000000',
      runtimeVersion: normStr(
        raw.runtime_version ?? ('runtimeVersion' in raw ? raw.runtimeVersion : undefined),
      ),
      runtimeDigest: normStr(
        raw.runtime_digest ?? ('runtimeDigest' in raw ? raw.runtimeDigest : undefined),
      ),
      observationKind,
      status: raw.status,
      scanCompleted,
      consumeCompleted,
      idleScan,
      workPerformed,
      backfillCompleted,
      reasonCode: normStr(raw.reason_code ?? ('reasonCode' in raw ? raw.reasonCode : undefined)),
      samplingIntervalMs,
      startMs,
      endMs,
      scanCount: Math.max(
        0,
        Math.round(
          raw.scan_count ??
            ('scanCount' in raw ? raw.scanCount : undefined) ??
            (scanCompleted ? 1 : 0),
        ),
      ),
      consumeCount: Math.max(
        0,
        Math.round(
          raw.consume_count ??
            ('consumeCount' in raw ? raw.consumeCount : undefined) ??
            (consumeCompleted ? 1 : 0),
        ),
      ),
      sourceOrigin:
        raw.source_origin ??
        ('sourceOrigin' in raw ? raw.sourceOrigin : undefined) ??
        'runtime_recorder',
      recordedMs: Number.isFinite(recordedMs) ? recordedMs : null,
    },
  }
}

export interface AuditContinuousServiceObservationInput {
  readonly windowStart: string
  readonly windowEnd: string
  readonly targetVersion?: string | null
  readonly targetDigest?: string | null
  readonly contract?: Partial<ServiceObservationContract>
  readonly segments: readonly (ServiceObservationSegmentInput | ServiceObservationRow)[]
  readonly issueActivities?: readonly IssueActivityWindowRef[]
}

/**
 * 审计窗口内的服务连续观测记录，输出精确缺口、受影响原单与每职责消费覆盖率。
 */
export function auditContinuousServiceObservation(
  input: AuditContinuousServiceObservationInput,
): ContinuousServiceObservationReport {
  const windowStartMs = Date.parse(input.windowStart)
  const windowEndMs = Date.parse(input.windowEnd)
  if (
    !Number.isFinite(windowStartMs) ||
    !Number.isFinite(windowEndMs) ||
    windowEndMs < windowStartMs
  ) {
    throw new Error(`观测审计窗口非法: ${input.windowStart} .. ${input.windowEnd}`)
  }
  const windowDurationMs = Math.max(0, windowEndMs - windowStartMs)
  const contract: ServiceObservationContract = {
    ...DEFAULT_SERVICE_OBSERVATION_CONTRACT,
    ...input.contract,
    required_roles:
      input.contract?.required_roles ?? DEFAULT_SERVICE_OBSERVATION_CONTRACT.required_roles,
  }
  const targetVer = normStr(input.targetVersion)
  const targetDig = normStr(input.targetDigest)
  const targetArtifact =
    targetVer !== null && targetDig !== null ? `${targetVer}@${targetDig}` : null
  const issueRefs = input.issueActivities ?? []

  if (input.segments.length === 0) {
    return {
      status: 'MISSING_OBSERVATION',
      certified: false,
      contract,
      window_start: new Date(windowStartMs).toISOString(),
      window_end: new Date(windowEndMs).toISOString(),
      window_duration_ms: windowDurationMs,
      target_artifact: targetArtifact,
      segments_total: 0,
      duplicate_segments_collapsed: 0,
      out_of_order_segments_reordered: 0,
      post_until_backfills_excluded: 0,
      active_coverage_ms: 0,
      active_coverage_ratio: 0,
      idle_scan_ms: 0,
      traceable_downtime_ms: 0,
      max_single_outage_ms: 0,
      cumulative_downtime_ms: 0,
      max_unobserved_gap_ms: windowDurationMs,
      unattributed_segments: 0,
      foreign_artifact_segments: 0,
      heartbeat_only_without_scan_gaps: 0,
      role_summaries: [],
      active_consumers_as_of_until: {
        known: false,
        as_of: new Date(windowEndMs).toISOString(),
        active_roles: [],
        inactive_roles: [...contract.required_roles],
      },
      gaps: [
        {
          kind: 'MISSING_OBSERVATION',
          role: 'all',
          start_at: new Date(windowStartMs).toISOString(),
          end_at: new Date(windowEndMs).toISOString(),
          duration_ms: windowDurationMs,
          detail: '未提供服务连续运行观测记录（需采集 managed_service_observation 或授权运维日志）',
          affected_original_issues: findAffectedIssues(
            windowStartMs,
            windowEndMs,
            issueRefs,
            windowEndMs,
          ),
        },
      ],
      blocking_reasons: ['缺少服务与消费者连续观测记录（未验证观测窗口内无盲区与无掉线）'],
      affected_original_issues: findAffectedIssues(
        windowStartMs,
        windowEndMs,
        issueRefs,
        windowEndMs,
      ),
      downtime_and_lag_summary: '未采集连续运行观测记录，无法统计运行覆盖与停机恢复延迟',
    }
  }

  let outOfOrderCount = 0
  let prevRawStart = Number.NEGATIVE_INFINITY
  let postUntilBackfillsExcluded = 0
  const parsed: NormalizedSegment[] = []

  for (let i = 0; i < input.segments.length; i += 1) {
    const raw = input.segments[i]
    if (raw === undefined) continue
    const item = normalizeSegment(raw, i)
    if (item === null) continue
    if (item.rawStartMs < prevRawStart) outOfOrderCount += 1
    prevRawStart = item.rawStartMs

    const seg = item.seg
    // 严格阻止 --until 之后的恢复/补写改写历史截止快照
    if (seg.startMs > windowEndMs || seg.endMs < windowStartMs) {
      if (seg.observationKind === 'recovery_backfill' && seg.startMs > windowEndMs) {
        postUntilBackfillsExcluded += 1
      }
      continue
    }
    if (
      seg.observationKind === 'recovery_backfill' &&
      seg.recordedMs !== null &&
      seg.recordedMs > windowEndMs &&
      seg.sourceOrigin !== 'imported_authorized'
    ) {
      postUntilBackfillsExcluded += 1
      continue
    }

    parsed.push({
      ...seg,
      startMs: Math.max(windowStartMs, seg.startMs),
      endMs: Math.min(windowEndMs, seg.endMs),
    })
  }

  parsed.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      a.endMs - b.endMs ||
      a.role.localeCompare(b.role) ||
      a.observationKey.localeCompare(b.observationKey),
  )

  // 去重完全重复的同键或同签名时段
  const seenSig = new Set<string>()
  const deduped: NormalizedSegment[] = []
  let duplicateCollapsed = 0
  for (const seg of parsed) {
    const sig = `${seg.role}|${seg.instanceId}|${seg.observationKind}|${seg.status}|${seg.runtimeVersion ?? ''}|${seg.runtimeDigest ?? ''}|${seg.startMs}|${seg.endMs}`
    if (seenSig.has(sig)) {
      duplicateCollapsed += 1
      continue
    }
    seenSig.add(sig)
    deduped.push(seg)
  }

  if (deduped.length === 0) {
    const empty = auditContinuousServiceObservation({
      ...input,
      segments: [],
    })
    return {
      ...empty,
      out_of_order_segments_reordered: outOfOrderCount,
      post_until_backfills_excluded: postUntilBackfillsExcluded,
    }
  }

  // 检验已归属的唯一制品清单，禁止未锁定摘要时把多版本或同版本多摘要混在一起填空
  const distinctAttributedArtifacts = [
    ...new Set(
      deduped
        .filter((s) => s.runtimeVersion !== null && s.runtimeDigest !== null)
        .map((s) => `${s.runtimeVersion}@${s.runtimeDigest}`),
    ),
  ]
  const matchingVerArtifacts =
    targetVer !== null
      ? distinctAttributedArtifacts.filter((a) => a.startsWith(`${targetVer}@`))
      : distinctAttributedArtifacts
  const resolvedUniqueArtifact =
    targetArtifact ??
    (targetVer !== null
      ? matchingVerArtifacts.length === 1
        ? (matchingVerArtifacts[0] ?? null)
        : null
      : distinctAttributedArtifacts.length === 1
        ? (distinctAttributedArtifacts[0] ?? null)
        : null)
  const resolvedVer =
    targetVer ?? (resolvedUniqueArtifact ? (resolvedUniqueArtifact.split('@')[0] ?? null) : null)
  const resolvedDig =
    targetDig ?? (resolvedUniqueArtifact ? (resolvedUniqueArtifact.split('@')[1] ?? null) : null)

  const gaps: ServiceObservationGapRecord[] = []
  const roleSet = new Set<ObservationRole>(contract.required_roles)
  if (deduped.some((s) => s.role === 'ticket_worker')) {
    roleSet.add('ticket_worker')
  }
  const trackedRoles = [...roleSet]

  let unattributedSegments = 0
  let foreignArtifactSegments = 0
  let heartbeatOnlyGapCount = 0
  let maxSingleOutageMs = 0
  let maxUnobservedGapMs = 0

  const roleSummaries: RoleObservationCoverageSummary[] = []
  const activeRolesAtUntil: ObservationRole[] = []
  const inactiveRolesAtUntil: ObservationRole[] = []
  const downtimeIntervalsAll: IntervalMs[] = []
  const matchingScanIntervalsByRole: IntervalMs[][] = []

  const addGap = (
    kind: ServiceObservationGapKind,
    role: ObservationRole | 'all',
    startMs: number,
    endMs: number,
    detail: string,
  ): void => {
    const s = Math.max(windowStartMs, startMs)
    const e = Math.min(windowEndMs, Math.max(s, endMs))
    gaps.push({
      kind,
      role,
      start_at: new Date(s).toISOString(),
      end_at: new Date(e).toISOString(),
      duration_ms: Math.max(0, e - s),
      detail,
      affected_original_issues: findAffectedIssues(s, e, issueRefs, windowEndMs),
    })
  }

  for (const role of trackedRoles) {
    const roleSegs = deduped.filter((s) => s.role === role)
    const unattributedIntervals: IntervalMs[] = []
    const foreignIntervals: IntervalMs[] = []
    const scanIntervals: IntervalMs[] = []
    const idleScanIntervals: IntervalMs[] = []
    const workScanIntervals: IntervalMs[] = []
    const heartbeatIntervals: IntervalMs[] = []
    const degradedIntervals: IntervalMs[] = []
    const downtimeIntervals: IntervalMs[] = []
    const recoveryWindows: IntervalMs[] = []
    let scanCount = 0
    let consumeCount = 0
    let recoveryCount = 0

    for (const seg of roleSegs) {
      const hasIdentity = seg.runtimeVersion !== null && seg.runtimeDigest !== null
      if (!hasIdentity) {
        unattributedSegments += 1
        unattributedIntervals.push({ start: seg.startMs, end: seg.endMs })
        addGap(
          'UNATTRIBUTED_VERSION',
          role,
          seg.startMs,
          seg.endMs,
          `职责 ${role} 存在缺失版本或制品摘要（runtime_version/runtime_digest）的观测段`,
        )
        continue
      }

      const matchesTarget =
        resolvedVer !== null && resolvedDig !== null
          ? seg.runtimeVersion === resolvedVer && seg.runtimeDigest === resolvedDig
          : targetVer !== null
            ? seg.runtimeVersion === targetVer && matchingVerArtifacts.length === 1
            : distinctAttributedArtifacts.length <= 1
      if (!matchesTarget) {
        foreignArtifactSegments += 1
        foreignIntervals.push({ start: seg.startMs, end: seg.endMs })
        addGap(
          'FOREIGN_ARTIFACT_MIXED',
          role,
          seg.startMs,
          seg.endMs,
          resolvedUniqueArtifact !== null
            ? `职责 ${role} 混入非目标制品 ${seg.runtimeVersion}@${seg.runtimeDigest}（目标 ${resolvedUniqueArtifact}）`
            : `职责 ${role} 混入多制品或跨摘要观测段 ${seg.runtimeVersion}@${seg.runtimeDigest}（存在 ${distinctAttributedArtifacts.length} 个制品：${distinctAttributedArtifacts.join(', ')}）`,
        )
        continue
      }

      // 将单次离散点按其声明的轮询采样周期适度展宽（最高 120s），避免 60s 周期的 ingress 轮询退化为 5s 点事件
      const segSpan = {
        start: seg.startMs,
        end: Math.min(
          windowEndMs,
          Math.max(
            seg.endMs,
            seg.startMs +
              Math.min(
                Math.max(seg.samplingIntervalMs, contract.expected_sampling_interval_ms),
                120_000,
              ),
          ),
        ),
      }

      if (
        seg.observationKind === 'shutdown_downtime' ||
        seg.status === 'STOPPED' ||
        seg.status === 'STOPPING'
      ) {
        downtimeIntervals.push({ start: seg.startMs, end: seg.endMs })
        downtimeIntervalsAll.push({ start: seg.startMs, end: seg.endMs })
        continue
      }

      if (
        seg.observationKind === 'degraded' ||
        seg.status === 'DEGRADED' ||
        seg.status === 'BLOCKED'
      ) {
        degradedIntervals.push(segSpan)
        downtimeIntervals.push(segSpan)
        downtimeIntervalsAll.push(segSpan)
        continue
      }

      if (seg.observationKind === 'recovery_backfill') {
        recoveryCount += 1
        recoveryWindows.push(segSpan)
        if (seg.scanCompleted) {
          scanIntervals.push(segSpan)
          scanCount += Math.max(1, seg.scanCount)
          consumeCount += seg.consumeCount
          if (seg.workPerformed) workScanIntervals.push(segSpan)
          else if (seg.idleScan) idleScanIntervals.push(segSpan)
        }
        continue
      }

      if (seg.observationKind === 'heartbeat_only' || !seg.scanCompleted) {
        heartbeatIntervals.push({ start: seg.startMs, end: seg.endMs })
        continue
      }

      scanIntervals.push(segSpan)
      scanCount += Math.max(1, seg.scanCount)
      consumeCount += seg.consumeCount
      if (seg.workPerformed) {
        workScanIntervals.push(segSpan)
      } else {
        idleScanIntervals.push(segSpan)
      }
    }

    const roleMaxSamplingMs = Math.min(
      120_000,
      roleSegs.reduce((mx, s) => Math.max(mx, s.samplingIntervalMs), 0),
    )
    const roleLagMs = Math.max(
      contract.max_allowed_sample_lag_ms,
      Math.min(180_000, roleMaxSamplingMs + contract.max_allowed_sample_lag_ms),
    )
    const mergedScan = mergeIntervals(scanIntervals, roleLagMs)
    const mergedIdle = mergeIntervals(idleScanIntervals, roleLagMs)
    const mergedWork = mergeIntervals(workScanIntervals, roleLagMs)
    const mergedDegraded = mergeIntervals(degradedIntervals)
    const mergedDowntime = mergeIntervals(downtimeIntervals, contract.expected_sampling_interval_ms)

    // 纯心跳区间：覆盖持续 pureHeartbeats 与 0ms 离散点心跳（若周边无真实扫描即判为仅心跳）
    const heartbeatOnlyUncovered = subtractIntervals(windowStartMs, windowEndMs, mergedScan)
    const pureHeartbeats = intersectIntervals(heartbeatIntervals, heartbeatOnlyUncovered)
    const zeroWidthHeartbeats = heartbeatIntervals.filter((hb) => {
      if (hb.end > hb.start) return false
      return !mergedScan.some(
        (sc) => hb.start >= sc.start - roleLagMs && hb.start <= sc.end + roleLagMs,
      )
    })
    for (const hb of [...pureHeartbeats, ...mergeIntervals(zeroWidthHeartbeats, 1)]) {
      const dur = hb.end - hb.start
      if (
        dur > contract.max_allowed_sample_lag_ms ||
        (mergedScan.length === 0 && roleSegs.length > 0) ||
        hb.end === hb.start
      ) {
        heartbeatOnlyGapCount += 1
        addGap(
          'HEARTBEAT_ONLY_NO_SCAN',
          role,
          hb.start,
          hb.end,
          `职责 ${role} 在此区间仅有存活心跳，无真实扫描或消费记录（首尾心跳不充当业务进展）`,
        )
      }
    }

    // 检查可追溯停机/降级是否超出单次 SLO 或缺少恢复扫
    for (const down of mergedDowntime) {
      const dur = down.end - down.start
      if (dur > maxSingleOutageMs) maxSingleOutageMs = dur
      if (dur > contract.max_single_outage_ms) {
        addGap(
          'DOWNTIME_SLO_EXCEEDED',
          role,
          down.start,
          down.end,
          `职责 ${role} 单次停机/降级 ${Math.round(dur / 1000)}s 超过契约上限 ${Math.round(contract.max_single_outage_ms / 1000)}s`,
        )
      }
      const hasRecoveryAfter =
        mergedScan.some((sc) => sc.start >= down.end || sc.end > down.end) ||
        recoveryWindows.some((rv) => rv.end >= down.end)
      if (!hasRecoveryAfter && down.end >= windowEndMs - contract.max_allowed_sample_lag_ms) {
        addGap(
          'UNRECOVERED_DOWNTIME',
          role,
          down.start,
          down.end,
          `职责 ${role} 停机/降级至窗口截止前尚未观察到恢复与补扫记录`,
        )
      }
    }

    // 计算真正既非有效扫描、又非符合 SLO 停机窗口的盲区
    const withinSloDowntime = mergedDowntime.filter((d) => {
      const dur = d.end - d.start
      const hasRecoveryAfter =
        mergedScan.some((sc) => sc.start >= d.end || sc.end > d.end) ||
        recoveryWindows.some((rv) => rv.end >= d.end)
      return dur <= contract.max_single_outage_ms && hasRecoveryAfter
    })
    const explainedCoverage = mergeIntervals([...mergedScan, ...withinSloDowntime])
    const blindGaps = subtractIntervals(windowStartMs, windowEndMs, explainedCoverage)

    let roleUnobservedMs = 0
    let roleMaxGapMs = 0
    for (const gap of blindGaps) {
      const dur = gap.end - gap.start
      if (dur <= roleLagMs && mergedScan.length > 0) continue
      roleUnobservedMs += dur
      if (dur > roleMaxGapMs) roleMaxGapMs = dur
      if (dur > maxUnobservedGapMs) maxUnobservedGapMs = dur

      const hadNoScanAtAll = mergedScan.length === 0
      const coveredByForeignOrUnattr =
        intersectIntervals([gap], [...foreignIntervals, ...unattributedIntervals]).length > 0
      if (hadNoScanAtAll && !coveredByForeignOrUnattr) {
        addGap(
          'ROLE_NO_CONSUMPTION',
          role,
          gap.start,
          gap.end,
          `职责 ${role} 在窗口内无有效扫描或消费记录（角色失联/未消费）`,
        )
      } else if (!coveredByForeignOrUnattr) {
        addGap(
          'UNOBSERVED_GAP',
          role,
          gap.start,
          gap.end,
          `职责 ${role} 存在连续观测盲区 ${Math.round(dur / 1000)}s（缺失扫描或停机记录）`,
        )
      }
    }

    const activeAsOfUntil = mergedScan.some((sc) => sc.end >= windowEndMs - roleLagMs)
    if (activeAsOfUntil) activeRolesAtUntil.push(role)
    else inactiveRolesAtUntil.push(role)

    const activeScanMs = sumIntervalsMs(mergedScan)
    roleSummaries.push({
      role,
      active_scan_ms: activeScanMs,
      idle_scan_ms: sumIntervalsMs(mergedIdle),
      work_scan_ms: sumIntervalsMs(mergedWork),
      heartbeat_only_ms: sumIntervalsMs(mergeIntervals(heartbeatIntervals)),
      degraded_ms: sumIntervalsMs(mergedDegraded),
      traceable_downtime_ms: sumIntervalsMs(mergedDowntime),
      recovery_backfill_count: recoveryCount,
      unobserved_gap_ms: roleUnobservedMs,
      foreign_artifact_ms: sumIntervalsMs(mergeIntervals(foreignIntervals)),
      unattributed_ms: sumIntervalsMs(mergeIntervals(unattributedIntervals)),
      max_gap_ms: roleMaxGapMs,
      scan_count: scanCount,
      consume_count: consumeCount,
      active_as_of_until: activeAsOfUntil,
      coverage_ratio:
        windowDurationMs > 0 ? Number((activeScanMs / windowDurationMs).toFixed(4)) : 1,
    })
    matchingScanIntervalsByRole.push(mergedScan)
  }

  // 检测所有启用角色同时失去观测的全量采集中断
  const anyMatchingScanAll = mergeIntervals(matchingScanIntervalsByRole.flat())
  const allUnexplained = subtractIntervals(
    windowStartMs,
    windowEndMs,
    mergeIntervals([...anyMatchingScanAll, ...downtimeIntervalsAll]),
  )
  for (const fullGap of allUnexplained) {
    const dur = fullGap.end - fullGap.start
    if (dur > contract.max_allowed_sample_lag_ms) {
      addGap(
        'COLLECTOR_INTERRUPTED',
        'all',
        fullGap.start,
        fullGap.end,
        `采集本身中断：所有服务职责在此时段均无扫描或可追溯停机记录（${Math.round(dur / 1000)}s）`,
      )
    }
  }

  // 全窗口合并覆盖：要求所有必需角色在此时段均有有效扫描覆盖（交集）
  const requiredOnlySummaries = matchingScanIntervalsByRole.slice(0, contract.required_roles.length)
  let jointScanCoverage: IntervalMs[] =
    requiredOnlySummaries.length > 0 ? (requiredOnlySummaries[0] ?? []) : []
  for (let i = 1; i < requiredOnlySummaries.length; i += 1) {
    jointScanCoverage = intersectIntervals(jointScanCoverage, requiredOnlySummaries[i] ?? [])
  }
  const activeCoverageMs = sumIntervalsMs(jointScanCoverage)
  const activeCoverageRatio =
    windowDurationMs > 0 ? Number((activeCoverageMs / windowDurationMs).toFixed(4)) : 1
  const totalIdleScanMs =
    requiredOnlySummaries.length > 0
      ? Math.min(
          ...roleSummaries
            .filter((r) => contract.required_roles.includes(r.role))
            .map((r) => r.idle_scan_ms),
        )
      : 0

  const mergedAllDowntime = mergeIntervals(downtimeIntervalsAll)
  const cumulativeDowntimeMs = sumIntervalsMs(mergedAllDowntime)
  if (cumulativeDowntimeMs > contract.max_cumulative_downtime_ms) {
    addGap(
      'DOWNTIME_SLO_EXCEEDED',
      'all',
      windowStartMs,
      windowEndMs,
      `累计停机/降级 ${Math.round(cumulativeDowntimeMs / 1000)}s 超过契约上限 ${Math.round(contract.max_cumulative_downtime_ms / 1000)}s`,
    )
  }

  const blockingReasons: string[] = []
  if (unattributedSegments > 0) {
    blockingReasons.push(`存在 ${unattributedSegments} 条缺失版本或制品摘要的观测分段`)
  }
  if (foreignArtifactSegments > 0) {
    blockingReasons.push(
      `观测窗口内混入 ${foreignArtifactSegments} 条异版或异摘要制品记录（禁止跨版本填空）`,
    )
  }
  if (heartbeatOnlyGapCount > 0) {
    blockingReasons.push(
      `存在 ${heartbeatOnlyGapCount} 段仅有存活心跳而无真实扫描/消费的区间（首尾心跳不充当业务进展）`,
    )
  }
  const roleNoConsume = gaps.filter((g) => g.kind === 'ROLE_NO_CONSUMPTION')
  if (roleNoConsume.length > 0) {
    blockingReasons.push(
      `存在未启用或未消费的必需服务职责：${[...new Set(roleNoConsume.map((g) => g.role))].join(', ')}`,
    )
  }
  const collectorOrBlind = gaps.filter(
    (g) => g.kind === 'COLLECTOR_INTERRUPTED' || g.kind === 'UNOBSERVED_GAP',
  )
  if (collectorOrBlind.length > 0) {
    blockingReasons.push(
      `存在 ${collectorOrBlind.length} 段连续观测盲区或采集中断（最大中断 ${Math.round(maxUnobservedGapMs / 1000)}s）`,
    )
  }
  const downtimeExceeded = gaps.filter(
    (g) => g.kind === 'DOWNTIME_SLO_EXCEEDED' || g.kind === 'UNRECOVERED_DOWNTIME',
  )
  if (downtimeExceeded.length > 0) {
    blockingReasons.push(
      `可追溯停机/降级超出契约允许界限或未观察到恢复补扫（单次最大 ${Math.round(maxSingleOutageMs / 1000)}s，累计 ${Math.round(cumulativeDowntimeMs / 1000)}s）`,
    )
  }
  if (activeCoverageRatio < contract.min_scan_coverage_ratio && blockingReasons.length === 0) {
    blockingReasons.push(
      `全职责联合运行覆盖率 ${(activeCoverageRatio * 100).toFixed(2)}% 低于契约门槛 ${(contract.min_scan_coverage_ratio * 100).toFixed(2)}%`,
    )
  }

  const affectedIssues = [...new Set(gaps.flatMap((g) => g.affected_original_issues))].sort()

  const status: ContinuousServiceObservationReport['status'] =
    blockingReasons.length === 0
      ? 'CERTIFIED'
      : foreignArtifactSegments > 0 || unattributedSegments > 0
        ? 'CONTAMINATED'
        : 'GAP_OR_STARVATION'

  return {
    status,
    certified: status === 'CERTIFIED',
    contract,
    window_start: new Date(windowStartMs).toISOString(),
    window_end: new Date(windowEndMs).toISOString(),
    window_duration_ms: windowDurationMs,
    target_artifact: targetArtifact,
    segments_total: deduped.length,
    duplicate_segments_collapsed: duplicateCollapsed,
    out_of_order_segments_reordered: outOfOrderCount,
    post_until_backfills_excluded: postUntilBackfillsExcluded,
    active_coverage_ms: activeCoverageMs,
    active_coverage_ratio: activeCoverageRatio,
    idle_scan_ms: Math.max(0, totalIdleScanMs),
    traceable_downtime_ms: cumulativeDowntimeMs,
    max_single_outage_ms: maxSingleOutageMs,
    cumulative_downtime_ms: cumulativeDowntimeMs,
    max_unobserved_gap_ms: maxUnobservedGapMs,
    unattributed_segments: unattributedSegments,
    foreign_artifact_segments: foreignArtifactSegments,
    heartbeat_only_without_scan_gaps: heartbeatOnlyGapCount,
    role_summaries: roleSummaries,
    active_consumers_as_of_until: {
      known: true,
      as_of: new Date(windowEndMs).toISOString(),
      active_roles: activeRolesAtUntil,
      inactive_roles: inactiveRolesAtUntil,
    },
    gaps,
    blocking_reasons: blockingReasons,
    affected_original_issues: affectedIssues,
    downtime_and_lag_summary: `联合运行覆盖 ${(activeCoverageRatio * 100).toFixed(2)}%（空闲正常扫描 ${Math.round(Math.max(0, totalIdleScanMs) / 1000)}s），可追溯停机累计 ${Math.round(cumulativeDowntimeMs / 1000)}s（单次最大 ${Math.round(maxSingleOutageMs / 1000)}s），未解释盲区最大 ${Math.round(maxUnobservedGapMs / 1000)}s`,
  }
}
