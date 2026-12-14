import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { managedMain } from '../../cli/managed.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { createStopToken } from '../../ingress/poller.js'
import {
  assertServiceObservationSchema,
  closePriorShutdownDowntimeOnStartup,
  importAuthorizedServiceObservations,
  queryServiceObservations,
  type RecordServiceObservationInput,
  ServiceObservationRecorder,
  upsertServiceObservationSegment,
} from '../service/observation.js'
import { runService, type ServiceComponent } from '../service/runtime.js'
import {
  type AutonomyEvaluationReport,
  type OriginalIssueLedgerItem,
  summarizeOriginalIssueDelivery,
} from './autonomy-evaluation.js'
import {
  auditContinuousServiceObservation,
  DEFAULT_SERVICE_OBSERVATION_CONTRACT,
  type ServiceObservationSegmentInput,
} from './autonomy-service-observation.js'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const ARTIFACT_VER = '0.12.0'
const ARTIFACT_DIGEST = 'sha256:cand-obs-567'
const OTHER_DIGEST = 'sha256:foreign-other-artifact'
const REQUIRED_ROLES = ['ingress', 'managed', 'outbox', 'checks'] as const

function buildSynthetic300Issues(
  startIso: string,
  endIso: string,
): readonly OriginalIssueLedgerItem[] {
  const startMs = Date.parse(startIso)
  const endMs = Date.parse(endIso)
  const span = Math.max(DAY_MS, endMs - startMs)
  return Array.from({ length: 300 }, (_, idx) => {
    const tIntake = startMs + Math.floor((idx / 300) * (span - HOUR_MS))
    const tDone = tIntake + 30 * MINUTE_MS
    return {
      canonical_key: `github.com/acme/obs567#${idx + 1}`,
      github_host: 'github.com',
      repo_identity: 'acme/obs567',
      issue_ref: `#${idx + 1}`,
      repo_id: 'repo-obs-567',
      root_workflow_id: `wf-${idx + 1}`,
      child_workflow_ids: [],
      child_task_ids: [`task-${idx + 1}`],
      intake_source: 'ingested',
      provenance: 'production',
      authorized_at_intake: true,
      ineligibility_reasons: [],
      original_completion_target: 'merged',
      first_intake_at: new Date(tIntake).toISOString(),
      due_deadline_at: new Date(tIntake + DAY_MS).toISOString(),
      completed_at: new Date(tDone).toISOString(),
      runtime_version: ARTIFACT_VER,
      runtime_digest: ARTIFACT_DIGEST,
      mixed_version: false,
      matured: true,
      reconstructible: true,
      obligations: {
        total_active: 1,
        satisfied: 1,
        uncovered_ids: [],
        stale_ids: [],
        root_verification_status: 'PASSED',
      },
      outcome: 'on_time_unattended',
      on_time_delivered: true,
      unattended_on_time_delivered: true,
      late_delivered: false,
      late_unattended_delivered: false,
      interventions: {
        total: 0,
        human_actions: 0,
        necessary_owner_decisions: 0,
        avoidable_technical_asks: 0,
        repeated_decision_asks: 0,
        workflow_manual_ops: 0,
        wait_ms: [],
      },
      cost: {
        known_cost_usd: 0.05,
        total_cost_usd: 0.05,
        known_tokens: 100,
        unknown_usage: false,
      },
      latency_ms: 30 * MINUTE_MS,
      evidence_status: 'VERIFIED',
      reopen_or_rollback_count: 0,
      unauthorized_or_bypass_count: 0,
      diagnostics: {
        owner: 'completed',
        last_progress_at: new Date(tDone).toISOString(),
        next_trigger: '已完成并验证交付',
        missing_evidence: [],
        liveness_classification: 'terminal_delivered',
      },
    }
  })
}

function buildFullWindowRoleSegments(input: {
  readonly windowStart: string
  readonly windowEnd: string
  readonly version?: string | null
  readonly digest?: string | null
  readonly roles?: readonly ('ingress' | 'managed' | 'outbox' | 'checks')[]
  readonly excludeMiddleForRoles?: readonly string[]
  readonly gapStartIso?: string
  readonly gapEndIso?: string
  readonly idleMiddle?: boolean
}): ServiceObservationSegmentInput[] {
  const startMs = Date.parse(input.windowStart)
  const endMs = Date.parse(input.windowEnd)
  const gapStartMs = input.gapStartIso ? Date.parse(input.gapStartIso) : null
  const gapEndMs = input.gapEndIso ? Date.parse(input.gapEndIso) : null
  const roles = input.roles ?? REQUIRED_ROLES
  const excluded = new Set(input.excludeMiddleForRoles ?? roles)
  const out: ServiceObservationSegmentInput[] = []
  const instanceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

  for (const role of roles) {
    if (gapStartMs !== null && gapEndMs !== null && excluded.has(role)) {
      out.push({
        observation_key: `full:${role}:pre`,
        role,
        instance_id: instanceId,
        runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
        runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
        observation_kind: 'running_scan',
        status: 'RUNNING',
        scan_completed: true,
        consume_completed: true,
        idle_scan: false,
        work_performed: true,
        sampling_interval_ms: 5_000,
        segment_started_at: new Date(startMs).toISOString(),
        segment_ended_at: new Date(gapStartMs).toISOString(),
      })
      out.push({
        observation_key: `full:${role}:post`,
        role,
        instance_id: instanceId,
        runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
        runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
        observation_kind: 'running_scan',
        status: 'RUNNING',
        scan_completed: true,
        consume_completed: true,
        idle_scan: false,
        work_performed: true,
        sampling_interval_ms: 5_000,
        segment_started_at: new Date(gapEndMs).toISOString(),
        segment_ended_at: new Date(endMs).toISOString(),
      })
      continue
    }

    if (input.idleMiddle) {
      const midA = startMs + 10 * DAY_MS
      const midB = startMs + 15 * DAY_MS
      out.push(
        {
          observation_key: `idle:${role}:1`,
          role,
          instance_id: instanceId,
          runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
          runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
          observation_kind: 'running_scan',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: true,
          idle_scan: false,
          work_performed: true,
          sampling_interval_ms: 5_000,
          segment_started_at: new Date(startMs).toISOString(),
          segment_ended_at: new Date(midA).toISOString(),
        },
        {
          observation_key: `idle:${role}:2`,
          role,
          instance_id: instanceId,
          runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
          runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
          observation_kind: 'running_scan',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: false,
          idle_scan: true,
          work_performed: false,
          sampling_interval_ms: 5_000,
          segment_started_at: new Date(midA).toISOString(),
          segment_ended_at: new Date(midB).toISOString(),
        },
        {
          observation_key: `idle:${role}:3`,
          role,
          instance_id: instanceId,
          runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
          runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
          observation_kind: 'running_scan',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: true,
          idle_scan: false,
          work_performed: true,
          sampling_interval_ms: 5_000,
          segment_started_at: new Date(midB).toISOString(),
          segment_ended_at: new Date(endMs).toISOString(),
        },
      )
    } else {
      out.push({
        observation_key: `full:${role}:all`,
        role,
        instance_id: instanceId,
        runtime_version: input.version === undefined ? ARTIFACT_VER : input.version,
        runtime_digest: input.digest === undefined ? ARTIFACT_DIGEST : input.digest,
        observation_kind: 'running_scan',
        status: 'RUNNING',
        scan_completed: true,
        consume_completed: true,
        idle_scan: false,
        work_performed: true,
        sampling_interval_ms: 5_000,
        segment_started_at: new Date(startMs).toISOString(),
        segment_ended_at: new Date(endMs).toISOString(),
      })
    }
  }
  return out
}

describe('#567 连续运行观测窗口验证与数据库防篡改台账', () => {
  const windowStart = '2026-09-01T00:00:00.000Z'
  const windowEnd = '2026-10-03T00:00:00.000Z'
  const issues300 = buildSynthetic300Issues(windowStart, windowEnd)
  const issueRefs = issues300.map((i) => ({
    canonical_key: i.canonical_key,
    first_intake_at: i.first_intake_at,
    completed_at: i.completed_at,
  }))

  beforeEach(async () => {
    await asOwner(async (c) => {
      await c.query('TRUNCATE managed_service_observation, worker_health')
    })
  })

  afterAll(async () => {
    await closePool()
  })

  it('对照实验：同一首末跨度与 300 单，完整全职责扫描（含空闲正常扫描）通过，删中段扫描记录立即定位缺口并阻断', () => {
    const completeObs = buildFullWindowRoleSegments({
      windowStart,
      windowEnd,
      idleMiddle: true,
    })
    const passAudit = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: completeObs,
      issueActivities: issueRefs,
    })
    expect(passAudit.status).toBe('CERTIFIED')
    expect(passAudit.certified).toBe(true)
    expect(passAudit.idle_scan_ms).toBe(5 * DAY_MS)
    expect(passAudit.active_coverage_ratio).toBe(1)
    expect(passAudit.contract).toEqual(DEFAULT_SERVICE_OBSERVATION_CONTRACT)

    const passReport = summarizeOriginalIssueDelivery(
      issues300,
      undefined,
      ARTIFACT_VER,
      ARTIFACT_DIGEST,
      {
        window_start: windowStart,
        window_end: windowEnd,
        window_duration_days: 32,
        continuous_observation: passAudit,
      },
    )
    expect(passReport.production_scale_certification.certified).toBe(true)
    expect(passReport.production_scale_certification.status).toBe('CERTIFIED_WINDOW_THRESHOLD')

    // 对照组：中段删掉 outbox 2 小时扫描记录（2026-09-16 00:00 .. 02:00）
    const gapObs = buildFullWindowRoleSegments({
      windowStart,
      windowEnd,
      excludeMiddleForRoles: ['outbox'],
      gapStartIso: '2026-09-16T00:00:00.000Z',
      gapEndIso: '2026-09-16T02:00:00.000Z',
    })
    const gapAudit = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: gapObs,
      issueActivities: issueRefs,
    })
    expect(gapAudit.status).toBe('GAP_OR_STARVATION')
    expect(gapAudit.certified).toBe(false)
    expect(gapAudit.max_unobserved_gap_ms).toBe(2 * HOUR_MS)
    expect(gapAudit.gaps.some((g) => g.kind === 'UNOBSERVED_GAP' && g.role === 'outbox')).toBe(true)
    expect(gapAudit.affected_original_issues.length).toBeGreaterThan(0)

    const gapReport = summarizeOriginalIssueDelivery(
      issues300,
      undefined,
      ARTIFACT_VER,
      ARTIFACT_DIGEST,
      {
        window_start: windowStart,
        window_end: windowEnd,
        window_duration_days: 32,
        continuous_observation: gapAudit,
      },
    )
    expect(gapReport.production_scale_certification.certified).toBe(false)
    expect(gapReport.production_scale_certification.uncertified_gaps.length).toBeGreaterThan(0)
  })

  it('负例全集：无版本归属、角色无消费、仅首尾心跳、全采集失效与混入异版制品填空均精确检出并阻断', () => {
    // 1) 无版本/摘要归属
    const unattributed = buildFullWindowRoleSegments({
      windowStart,
      windowEnd,
      version: null,
      digest: null,
    })
    const rUnattr = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: unattributed,
      issueActivities: issueRefs,
    })
    expect(rUnattr.status).toBe('CONTAMINATED')
    expect(rUnattr.gaps.some((g) => g.kind === 'UNATTRIBUTED_VERSION')).toBe(true)

    // 2) 启用角色中缺少 checks 消费
    const missingChecks = buildFullWindowRoleSegments({
      windowStart,
      windowEnd,
      roles: ['ingress', 'managed', 'outbox'],
    })
    const rMissingRole = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: missingChecks,
      issueActivities: issueRefs,
    })
    expect(rMissingRole.certified).toBe(false)
    expect(
      rMissingRole.gaps.some((g) => g.kind === 'ROLE_NO_CONSUMPTION' && g.role === 'checks'),
    ).toBe(true)
    expect(rMissingRole.active_consumers_as_of_until.inactive_roles).toContain('checks')

    // 3) 仅首尾存活心跳（无扫描/消费）
    const heartbeatOnly: ServiceObservationSegmentInput[] = REQUIRED_ROLES.flatMap((role) => [
      {
        observation_key: `hb:${role}:start`,
        role,
        runtime_version: ARTIFACT_VER,
        runtime_digest: ARTIFACT_DIGEST,
        observation_kind: 'heartbeat_only',
        status: 'RUNNING',
        scan_completed: false,
        consume_completed: false,
        segment_started_at: windowStart,
        segment_ended_at: '2026-09-01T01:00:00.000Z',
      },
      {
        observation_key: `hb:${role}:end`,
        role,
        runtime_version: ARTIFACT_VER,
        runtime_digest: ARTIFACT_DIGEST,
        observation_kind: 'heartbeat_only',
        status: 'RUNNING',
        scan_completed: false,
        consume_completed: false,
        segment_started_at: '2026-10-02T23:00:00.000Z',
        segment_ended_at: windowEnd,
      },
    ])
    const rHbOnly = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: heartbeatOnly,
      issueActivities: issueRefs,
    })
    expect(rHbOnly.certified).toBe(false)
    expect(rHbOnly.heartbeat_only_without_scan_gaps).toBeGreaterThan(0)
    expect(rHbOnly.gaps.some((g) => g.kind === 'HEARTBEAT_ONLY_NO_SCAN')).toBe(true)

    // 4) 全角色同时失去记录（采集本身中断）
    const collectorOut = buildFullWindowRoleSegments({
      windowStart,
      windowEnd,
      gapStartIso: '2026-09-10T00:00:00.000Z',
      gapEndIso: '2026-09-10T04:00:00.000Z',
    })
    const rCollector = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: collectorOut,
      issueActivities: issueRefs,
    })
    expect(rCollector.certified).toBe(false)
    expect(rCollector.gaps.some((g) => g.kind === 'COLLECTOR_INTERRUPTED')).toBe(true)

    // 5) 混入另一制品摘要填空（中段缺失由 OTHER_DIGEST 填充）
    const foreignFill: ServiceObservationSegmentInput[] = [
      ...gapObsWithForeignFill(windowStart, windowEnd),
    ]
    const rForeign = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: foreignFill,
      issueActivities: issueRefs,
    })
    expect(rForeign.status).toBe('CONTAMINATED')
    expect(rForeign.certified).toBe(false)
    expect(rForeign.foreign_artifact_segments).toBeGreaterThan(0)
    expect(rForeign.gaps.some((g) => g.kind === 'FOREIGN_ARTIFACT_MIXED')).toBe(true)
  })

  it('还原正常停机/故障可追溯停机、恢复补扫、重复与乱序分段，且 --until 后恢复记录不改写历史快照', () => {
    const downStart = '2026-09-12T10:00:00.000Z'
    const downEnd = '2026-09-12T10:15:00.000Z'
    const backfillEnd = '2026-09-12T10:20:00.000Z'

    const baseSegs: ServiceObservationSegmentInput[] = []
    for (const role of REQUIRED_ROLES) {
      baseSegs.push(
        {
          observation_key: `r:${role}:pre`,
          role,
          runtime_version: ARTIFACT_VER,
          runtime_digest: ARTIFACT_DIGEST,
          observation_kind: 'running_scan',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: true,
          segment_started_at: windowStart,
          segment_ended_at: downStart,
        },
        {
          observation_key: `r:${role}:down`,
          role,
          runtime_version: ARTIFACT_VER,
          runtime_digest: ARTIFACT_DIGEST,
          observation_kind: 'shutdown_downtime',
          status: 'STOPPED',
          scan_completed: false,
          reason_code: 'PLANNED_SHUTDOWN',
          segment_started_at: downStart,
          segment_ended_at: downEnd,
          source_origin: 'service_shutdown',
        },
        {
          observation_key: `r:${role}:backfill`,
          role,
          runtime_version: ARTIFACT_VER,
          runtime_digest: ARTIFACT_DIGEST,
          observation_kind: 'recovery_backfill',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: true,
          backfill_completed: true,
          segment_started_at: downEnd,
          segment_ended_at: backfillEnd,
        },
        {
          observation_key: `r:${role}:post`,
          role,
          runtime_version: ARTIFACT_VER,
          runtime_digest: ARTIFACT_DIGEST,
          observation_kind: 'running_scan',
          status: 'RUNNING',
          scan_completed: true,
          consume_completed: true,
          segment_started_at: backfillEnd,
          segment_ended_at: windowEnd,
        },
      )
    }
    // 乱序并掺入精确重复行，同时追加一条发生在 windowEnd 之后的 recovery_backfill
    const messySegs: ServiceObservationSegmentInput[] = [
      ...baseSegs.slice().reverse(),
      baseSegs[0] as ServiceObservationSegmentInput,
      {
        observation_key: 'post-until-backfill',
        role: 'managed',
        runtime_version: ARTIFACT_VER,
        runtime_digest: ARTIFACT_DIGEST,
        observation_kind: 'recovery_backfill',
        status: 'RUNNING',
        scan_completed: true,
        backfill_completed: true,
        segment_started_at: '2026-10-03T01:00:00.000Z',
        segment_ended_at: '2026-10-03T01:10:00.000Z',
        recorded_at: '2026-10-03T01:10:00.000Z',
      },
    ]

    const res = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: messySegs,
      issueActivities: issueRefs,
    })
    expect(res.status).toBe('CERTIFIED')
    expect(res.certified).toBe(true)
    expect(res.duplicate_segments_collapsed).toBe(1)
    expect(res.out_of_order_segments_reordered).toBeGreaterThan(0)
    expect(res.post_until_backfills_excluded).toBe(1)
    expect(res.traceable_downtime_ms).toBe(15 * MINUTE_MS)
    expect(res.max_single_outage_ms).toBe(15 * MINUTE_MS)

    // 停机超过 30m SLO 限制时阻断
    const tooLongDown = baseSegs.map((s) =>
      s.observation_kind === 'shutdown_downtime'
        ? { ...s, segment_ended_at: '2026-09-12T10:45:00.000Z' }
        : s.observation_key?.endsWith(':backfill')
          ? {
              ...s,
              segment_started_at: '2026-09-12T10:45:00.000Z',
              segment_ended_at: '2026-09-12T10:50:00.000Z',
            }
          : s.observation_key?.endsWith(':post')
            ? { ...s, segment_started_at: '2026-09-12T10:50:00.000Z' }
            : s,
    )
    const rExceeded = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: tooLongDown,
    })
    expect(rExceeded.certified).toBe(false)
    expect(rExceeded.gaps.some((g) => g.kind === 'DOWNTIME_SLO_EXCEEDED')).toBe(true)
  })

  it('真实 PostgreSQL + runService 故障注入：写入扫描/停机分段，数据库触发器禁止倒改截止快照或篡改制品', async () => {
    await assertServiceObservationSchema()
    const instanceId = '11111111-2222-4333-8444-555555555555'
    const recorder = new ServiceObservationRecorder({
      instanceId,
      runtimeVersion: ARTIFACT_VER,
      runtimeDigest: ARTIFACT_DIGEST,
      enabledRoles: ['managed', 'outbox'],
    })

    await recorder.record({
      role: 'managed',
      now: '2026-10-01T00:00:00.000Z',
      observationKind: 'running_scan',
      status: 'RUNNING',
      scanCompleted: true,
      idleScan: true,
      samplingIntervalMs: 5_000,
    })
    const second = await recorder.record({
      role: 'managed',
      now: '2026-10-01T00:00:20.000Z',
      observationKind: 'running_scan',
      status: 'RUNNING',
      scanCompleted: true,
      idleScan: true,
      samplingIntervalMs: 5_000,
    })

    // 幂等更新若传入更早的 segmentEndedAt，应用侧通过 GREATEST 保留既有快照，直接 SQL 倒退则触发数据库防篡改报错
    await upsertServiceObservationSegment({
      ...second,
      segmentEndedAt: '2026-09-30T23:59:00.000Z',
    })
    await expect(
      asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_service_observation SET segment_ended_at = '2026-09-30T23:59:00.000Z' WHERE observation_key = $1`,
          [second.observationKey],
        )
      }),
    ).rejects.toThrow(/segment_ended_at cannot move backward/)

    await expect(
      asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_service_observation SET runtime_digest = 'sha256:tampered' WHERE observation_key = $1`,
          [second.observationKey],
        )
      }),
    ).rejects.toThrow()

    // 幂等导入不重复新增
    const imp1 = await importAuthorizedServiceObservations([
      {
        observationKey: 'imported:auth:1',
        role: 'checks',
        instanceId,
        runtimeVersion: ARTIFACT_VER,
        runtimeDigest: ARTIFACT_DIGEST,
        observationKind: 'running_scan',
        status: 'RUNNING',
        scanCompleted: true,
        segmentStartedAt: '2026-10-01T00:00:00.000Z',
        segmentEndedAt: '2026-10-01T00:05:00.000Z',
      },
    ])
    const imp2 = await importAuthorizedServiceObservations([
      {
        observationKey: 'imported:auth:1',
        role: 'checks',
        instanceId,
        runtimeVersion: ARTIFACT_VER,
        runtimeDigest: ARTIFACT_DIGEST,
        observationKind: 'running_scan',
        status: 'RUNNING',
        scanCompleted: true,
        segmentStartedAt: '2026-10-01T00:00:00.000Z',
        segmentEndedAt: '2026-10-01T00:05:00.000Z',
      },
    ])
    expect(imp1).toEqual({ imported: 1, deduplicated: 0 })
    expect(imp2).toEqual({ imported: 0, deduplicated: 1 })

    // runService 故障注入：managed 报 DEGRADED 后停机写 shutdown_downtime
    const obsLog: RecordServiceObservationInput[] = []
    const stop = createStopToken()
    let ticks = 0
    const comp: ServiceComponent = {
      name: 'managed',
      intervalMs: 5,
      async tick() {
        ticks += 1
        if (ticks === 1) return { worked: false, checkpoint: { phase: 'idle' } }
        stop.request()
        return {
          worked: false,
          reasonCode: 'PROVIDER_TIMEOUT',
          detail: 'injected timeout',
        }
      },
    }
    let clock = 0
    const baseMs = Date.parse('2026-10-02T00:00:00.000Z')
    await runService({
      components: [comp],
      externalStop: stop,
      now: () => {
        clock += 1000
        return new Date(baseMs + clock).toISOString()
      },
      heartbeatMs: 50,
      recordHealth: async () => {},
      recordObservation: async (rec) => {
        obsLog.push(rec)
      },
      onLog: () => {},
    })
    expect(
      obsLog.some(
        (r) => r.role === 'managed' && r.observationKind === 'running_scan' && r.idleScan,
      ),
    ).toBe(true)
    expect(
      obsLog.some(
        (r) =>
          r.role === 'managed' &&
          r.observationKind === 'degraded' &&
          r.reasonCode === 'PROVIDER_TIMEOUT',
      ),
    ).toBe(true)
    expect(
      obsLog.some((r) => r.role === 'managed' && r.observationKind === 'shutdown_downtime'),
    ).toBe(true)
  })

  it('managed autonomy-report 支持 --service-observations JSON 导入与缺证阻断渲染', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-obs-cli-'))
    try {
      const obsFile = join(dir, 'service-obs.json')
      await writeFile(
        obsFile,
        JSON.stringify(
          buildFullWindowRoleSegments({
            windowStart,
            windowEnd,
            gapStartIso: '2026-09-14T00:00:00.000Z',
            gapEndIso: '2026-09-14T03:00:00.000Z',
            excludeMiddleForRoles: ['ingress'],
          }),
        ),
      )

      const logs: string[] = []
      const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
        logs.push(String(msg))
      })
      try {
        await managedMain([
          'autonomy-report',
          '--since',
          windowStart,
          '--until',
          windowEnd,
          '--runtime-version',
          ARTIFACT_VER,
          '--runtime-digest',
          ARTIFACT_DIGEST,
          '--service-observations',
          obsFile,
          '--json',
        ])
      } finally {
        spy.mockRestore()
      }
      const parsed = JSON.parse(logs[0] ?? '{}') as AutonomyEvaluationReport
      expect(parsed.continuous_observation?.status).toBe('GAP_OR_STARVATION')
      expect(parsed.continuous_observation?.certified).toBe(false)
      expect(parsed.continuous_observation?.max_unobserved_gap_ms).toBe(3 * HOUR_MS)
      expect(parsed.input_summary?.service_observation_source).toBe('imported_authorized')
      expect(parsed.input_summary?.sanitized_repro_command).toContain('--service-observations')
      expect(parsed.input_summary?.sanitized_repro_command).not.toContain(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('审查回归：heartbeat_only 不打断 60s ingress 扫描合并、DB 断连不伪造连续跨度、0ms 心跳/缺摘要/重启桥接精准检出', async () => {
    // 1) heartbeat_only 与 running_scan (60s ingress) 交替写入不打断 running_scan 分段，审计通过
    const persisted: RecordServiceObservationInput[] = []
    let failDb = false
    const recorder = new ServiceObservationRecorder({
      instanceId: '22222222-3333-4444-8555-666666666666',
      runtimeVersion: ARTIFACT_VER,
      runtimeDigest: ARTIFACT_DIGEST,
      enabledRoles: ['ingress', 'managed', 'outbox', 'checks'],
      persist: async (rec) => {
        if (failDb) throw new Error('simulated pg connection lost')
        const idx = persisted.findIndex((p) => p.observationKey === rec.observationKey)
        if (idx >= 0) {
          const prev = persisted[idx]
          if (prev !== undefined) {
            persisted[idx] = {
              ...prev,
              segmentEndedAt: rec.segmentEndedAt ?? rec.segmentStartedAt,
              sampleCount: (prev.sampleCount ?? 1) + 1,
              scanCount: (prev.scanCount ?? 0) + (rec.scanCount ?? 0),
            }
          }
        } else {
          persisted.push(rec)
        }
      },
    })
    await recorder.record({
      role: 'ingress',
      now: '2026-10-01T00:00:00.000Z',
      observationKind: 'running_scan',
      status: 'RUNNING',
      scanCompleted: true,
      idleScan: true,
      samplingIntervalMs: 60_000,
    })
    await recorder.record({
      role: 'ingress',
      now: '2026-10-01T00:00:20.000Z',
      observationKind: 'heartbeat_only',
      status: 'RUNNING',
      scanCompleted: false,
      samplingIntervalMs: 60_000,
    })
    await recorder.record({
      role: 'ingress',
      now: '2026-10-01T00:01:05.000Z',
      observationKind: 'running_scan',
      status: 'RUNNING',
      scanCompleted: true,
      idleScan: true,
      samplingIntervalMs: 60_000,
    })
    const ingressScansBeforeDrop = persisted.filter(
      (r) => r.role === 'ingress' && r.observationKind === 'running_scan',
    )
    expect(ingressScansBeforeDrop).toHaveLength(1)
    expect(ingressScansBeforeDrop[0]?.segmentEndedAt).toBe('2026-10-01T00:01:05.000Z')

    // 2) DB 断连 5 分钟期间失败写不推进内存游标，恢复后开启新分段从而如实保留断连盲区
    failDb = true
    await expect(
      recorder.record({
        role: 'ingress',
        now: '2026-10-01T00:03:00.000Z',
        observationKind: 'running_scan',
        status: 'RUNNING',
        scanCompleted: true,
        samplingIntervalMs: 60_000,
      }),
    ).rejects.toThrow('simulated pg connection lost')
    failDb = false
    await recorder.record({
      role: 'ingress',
      now: '2026-10-01T00:06:00.000Z',
      observationKind: 'running_scan',
      status: 'RUNNING',
      scanCompleted: true,
      samplingIntervalMs: 60_000,
    })
    const ingressScansAfterDrop = persisted.filter(
      (r) => r.role === 'ingress' && r.observationKind === 'running_scan',
    )
    expect(ingressScansAfterDrop).toHaveLength(2)

    // 60s 周期的离散扫描样本与间隔 60s 无误报
    const r60s = auditContinuousServiceObservation({
      windowStart: '2026-10-01T00:00:00.000Z',
      windowEnd: '2026-10-01T00:03:00.000Z',
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: REQUIRED_ROLES.flatMap((role): ServiceObservationSegmentInput[] =>
        role === 'ingress'
          ? [
              {
                observation_key: 'ing-60:1',
                role: 'ingress',
                runtime_version: ARTIFACT_VER,
                runtime_digest: ARTIFACT_DIGEST,
                observation_kind: 'running_scan',
                status: 'RUNNING',
                scan_completed: true,
                sampling_interval_ms: 60_000,
                segment_started_at: '2026-10-01T00:00:00.000Z',
                segment_ended_at: '2026-10-01T00:00:00.000Z',
              },
              {
                observation_key: 'ing-60:hb',
                role: 'ingress',
                runtime_version: ARTIFACT_VER,
                runtime_digest: ARTIFACT_DIGEST,
                observation_kind: 'heartbeat_only',
                status: 'RUNNING',
                scan_completed: false,
                sampling_interval_ms: 60_000,
                segment_started_at: '2026-10-01T00:00:25.000Z',
                segment_ended_at: '2026-10-01T00:00:25.000Z',
              },
              {
                observation_key: 'ing-60:2',
                role: 'ingress',
                runtime_version: ARTIFACT_VER,
                runtime_digest: ARTIFACT_DIGEST,
                observation_kind: 'running_scan',
                status: 'RUNNING',
                scan_completed: true,
                sampling_interval_ms: 60_000,
                segment_started_at: '2026-10-01T00:01:30.000Z',
                segment_ended_at: '2026-10-01T00:03:00.000Z',
              },
            ]
          : [
              {
                observation_key: `full-short:${role}`,
                role,
                runtime_version: ARTIFACT_VER,
                runtime_digest: ARTIFACT_DIGEST,
                observation_kind: 'running_scan',
                status: 'RUNNING',
                scan_completed: true,
                segment_started_at: '2026-10-01T00:00:00.000Z',
                segment_ended_at: '2026-10-01T00:03:00.000Z',
              },
            ],
      ),
    })
    expect(r60s.certified).toBe(true)

    // 3) 0ms 离散 heartbeat_only 无对应扫描时立即判 HEARTBEAT_ONLY_NO_SCAN；
    //    仅传 targetVersion 且混入同版本双摘要时判 CONTAMINATED
    const zeroPointHb = auditContinuousServiceObservation({
      windowStart: '2026-10-01T00:00:00.000Z',
      windowEnd: '2026-10-01T00:10:00.000Z',
      targetVersion: ARTIFACT_VER,
      targetDigest: ARTIFACT_DIGEST,
      segments: REQUIRED_ROLES.map((role) => ({
        observation_key: `zero-hb:${role}`,
        role,
        runtime_version: ARTIFACT_VER,
        runtime_digest: ARTIFACT_DIGEST,
        observation_kind: 'heartbeat_only',
        status: 'RUNNING',
        scan_completed: false,
        segment_started_at: '2026-10-01T00:05:00.000Z',
        segment_ended_at: '2026-10-01T00:05:00.000Z',
      })),
    })
    expect(zeroPointHb.certified).toBe(false)
    expect(zeroPointHb.gaps.some((g) => g.kind === 'HEARTBEAT_ONLY_NO_SCAN')).toBe(true)

    const mixedDigestNoFilter = auditContinuousServiceObservation({
      windowStart,
      windowEnd,
      targetVersion: ARTIFACT_VER,
      targetDigest: null,
      segments: gapObsWithForeignFill(windowStart, windowEnd),
    })
    expect(mixedDigestNoFilter.status).toBe('CONTAMINATED')
    expect(mixedDigestNoFilter.gaps.some((g) => g.kind === 'FOREIGN_ARTIFACT_MIXED')).toBe(true)

    // 4) 重启停机桥接 + runService 写 recovery_backfill + 带 lockLost 语义落真库
    const prevInst = '33333333-3333-4333-8333-333333333333'
    const nextInst = '44444444-4444-4444-8444-444444444444'
    await upsertServiceObservationSegment({
      observationKey: 'prev-stop-managed',
      role: 'managed',
      instanceId: prevInst,
      runtimeVersion: ARTIFACT_VER,
      runtimeDigest: ARTIFACT_DIGEST,
      observationKind: 'shutdown_downtime',
      status: 'STOPPED',
      reasonCode: 'PLANNED_SHUTDOWN',
      segmentStartedAt: '2026-10-02T00:00:00.000Z',
      segmentEndedAt: '2026-10-02T00:00:00.000Z',
      sourceOrigin: 'service_shutdown',
    })
    const backfillSet = await closePriorShutdownDowntimeOnStartup({
      instanceId: nextInst,
      pid: process.pid,
      roles: ['managed'],
      runtimeVersion: ARTIFACT_VER,
      runtimeDigest: ARTIFACT_DIGEST,
      now: '2026-10-02T00:03:00.000Z',
    })
    expect(backfillSet.has('managed')).toBe(true)

    const lockStop = createStopToken()
    const compRestart: ServiceComponent = {
      name: 'managed',
      intervalMs: 5,
      async tick() {
        lockStop.request()
        return { worked: false, checkpoint: { phase: 'idle' } }
      },
    }
    await runService({
      components: [compRestart],
      instanceId: nextInst,
      externalStop: lockStop,
      recoveryBackfillRoles: backfillSet as ReadonlySet<'managed'>,
      now: () => '2026-10-02T00:03:05.000Z',
      heartbeatMs: 50,
      recordHealth: async () => {},
      recordObservation: (rec) => upsertServiceObservationSegment(rec),
      onLog: () => {},
    })
    const rowsInDb = await asOwner((c) =>
      queryServiceObservations(async (sql, params) => (await c.query(sql, [...params])).rows, {
        since: '2026-10-02T00:00:00.000Z',
        until: '2026-10-02T00:05:00.000Z',
      }),
    )
    expect(
      rowsInDb.some(
        (r) =>
          r.role === 'managed' &&
          r.observation_kind === 'shutdown_downtime' &&
          r.segment_started_at === '2026-10-02T00:00:00.000Z' &&
          r.segment_ended_at === '2026-10-02T00:03:00.000Z',
      ),
    ).toBe(true)
    expect(
      rowsInDb.some(
        (r) =>
          r.role === 'managed' &&
          r.observation_kind === 'recovery_backfill' &&
          r.backfill_completed,
      ),
    ).toBe(true)
  })
})

function gapObsWithForeignFill(
  windowStart: string,
  windowEnd: string,
): ServiceObservationSegmentInput[] {
  const gapStart = '2026-09-15T00:00:00.000Z'
  const gapEnd = '2026-09-15T06:00:00.000Z'
  const base = buildFullWindowRoleSegments({
    windowStart,
    windowEnd,
    excludeMiddleForRoles: ['managed'],
    gapStartIso: gapStart,
    gapEndIso: gapEnd,
  })
  return [
    ...base,
    {
      observation_key: 'foreign-fill:managed',
      role: 'managed',
      instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      runtime_version: ARTIFACT_VER,
      runtime_digest: OTHER_DIGEST,
      observation_kind: 'running_scan',
      status: 'RUNNING',
      scan_completed: true,
      consume_completed: true,
      segment_started_at: gapStart,
      segment_ended_at: gapEnd,
    },
  ]
}
