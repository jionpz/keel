/**
 * 常驻服务的角色健康与只读状态快照（JT-06）。
 *
 * 健康检查只读 `worker_health` 与队列表，不触发认领、回查、模型调用或外部动作。
 * 写入只发生在服务自己的心跳路径；查询失败必须向上抛出，不能把数据库不可用
 * 说成“没有异常”。
 */

import type { PoolClient } from 'pg'
import { asRole } from '../../fact/db.js'
import { RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS } from '../../fact/resident-lock.js'
import { redactSecretsInText } from '../../shared/redact.js'
import { readRuntimeIdentity } from '../../shared/runtime-version.js'

export const SERVICE_COMPONENT_NAMES = [
  'service',
  'ingress',
  'managed',
  'outbox',
  'checks',
] as const

export type ServiceComponentName = (typeof SERVICE_COMPONENT_NAMES)[number]

export const REQUIRED_SERVICE_COMPONENTS = [
  'service',
  'managed',
  'outbox',
  'checks',
] as const satisfies readonly ServiceComponentName[]

export type ServiceHealthStatus =
  | 'STARTING'
  | 'RUNNING'
  | 'DEGRADED'
  | 'STOPPING'
  | 'STOPPED'
  | 'BLOCKED'

export type EffectiveServiceHealthStatus = ServiceHealthStatus | 'STALE' | 'MISSING'

export interface ServiceCheckpoint {
  readonly [key: string]: unknown
}

export interface ServiceHealthRecord {
  readonly component: ServiceComponentName
  readonly status: ServiceHealthStatus
  readonly now: string
  readonly instanceId?: string
  readonly lockBackendPid?: number | null
  readonly pid?: number
  readonly reasonCode?: string | null
  readonly detail?: string | null
  readonly checkpoint?: ServiceCheckpoint
  readonly startedAt?: string | null
  readonly lastSuccessAt?: string | null
}

export interface ServiceHealthRow {
  readonly name: string
  readonly status: ServiceHealthStatus
  readonly reason_code: string | null
  readonly detail: string | null
  readonly checkpoint: unknown
  readonly last_seen_at: string
  readonly last_error: string | null
  readonly started_at: string | null
  readonly last_success_at: string | null
  readonly instance_id: string | null
  readonly pid: number | null
}

export interface ServiceComponentSnapshot extends ServiceHealthRow {
  readonly age_ms: number
  readonly effective_status: EffectiveServiceHealthStatus
  readonly stale: boolean
}

export type StatusCounts = Readonly<Record<string, number>>

export interface ServiceQueueSnapshot {
  readonly tickets: StatusCounts
  readonly workflows: StatusCounts
  readonly workflow_nodes: StatusCounts
  readonly decisions: StatusCounts
  readonly outbox: StatusCounts
  readonly checks: StatusCounts
}

export interface DeadlockedIssueSummary {
  readonly repo_id: string
  readonly issue_number: number
  readonly issue_title: string
  readonly blocker_numbers: readonly number[]
  readonly reason: string
}

export interface ServiceRecoverySnapshot {
  readonly awaiting_human: number
  readonly awaiting_tianwen: number
  readonly leased_actions: number
  readonly executing_actions: number
  readonly uncertain_actions: number
  readonly blocked_actions: number
  readonly spec_sync_incomplete: number
  readonly dependency_deadlock_count: number
}

export interface ServiceStatusSnapshot {
  readonly format: 'keel-service-status/v1'
  readonly observed_at: string
  readonly stale_after_ms: number
  readonly state: 'healthy' | 'degraded' | 'unhealthy'
  readonly ok: boolean
  readonly components: readonly ServiceComponentSnapshot[]
  readonly missing_components: readonly ServiceComponentName[]
  readonly queues: ServiceQueueSnapshot
  readonly pending: {
    readonly decisions: number
    readonly tickets: number
    readonly workflows: number
    readonly outbox: number
  }
  readonly dead_letter: {
    readonly tickets: number
    readonly workflows: number
    readonly outbox: number
  }
  readonly recovery: ServiceRecoverySnapshot
  readonly deadlocked_issues?: readonly DeadlockedIssueSummary[]
  readonly runtime?: {
    readonly version: string
    readonly tag: string | null
    readonly source_commit: string | null
    readonly runtime_digest: string | null
    readonly manifest_status: string
    readonly draining: boolean
  }
}

const CHECKPOINT_LIMIT = 64 * 1024
const DETAIL_LIMIT = 2_000

function clipped(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 20)}…[truncated]`
}

function redacted(value: string): string {
  return redactSecretsInText(value)
}

function normalizedDetail(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') return null
  return clipped(redacted(value), DETAIL_LIMIT)
}

function normalizedCheckpoint(value: ServiceCheckpoint | undefined): ServiceCheckpoint {
  if (value === undefined) return {}
  let encoded: string
  try {
    encoded = JSON.stringify(value)
  } catch {
    return { serialization_error: true }
  }
  if (Buffer.byteLength(encoded) > CHECKPOINT_LIMIT)
    return { checkpoint_truncated: true, bytes: Buffer.byteLength(encoded) }
  return value
}

/** 写一次角色心跳；旧的三参数 worker_health 路径不受影响。 */
export async function recordServiceHealth(record: ServiceHealthRecord): Promise<void> {
  const checkpoint = normalizedCheckpoint(record.checkpoint)
  const detail = normalizedDetail(record.detail)
  const lastError =
    record.status === 'DEGRADED' || record.status === 'BLOCKED'
      ? (detail ?? record.reasonCode)
      : null
  await asRole('keel_control', async (c) => {
    await c.query(
      `INSERT INTO worker_health(
         name,last_seen_at,last_error,instance_id,pid,status,reason_code,detail,
         checkpoint,started_at,last_success_at
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
       ON CONFLICT (name) DO UPDATE SET
         last_seen_at=EXCLUDED.last_seen_at,
         last_error=EXCLUDED.last_error,
         instance_id=EXCLUDED.instance_id,
         pid=EXCLUDED.pid,
         status=EXCLUDED.status,
         reason_code=EXCLUDED.reason_code,
         detail=EXCLUDED.detail,
         checkpoint=EXCLUDED.checkpoint,
         started_at=COALESCE(EXCLUDED.started_at,worker_health.started_at),
         last_success_at=COALESCE(EXCLUDED.last_success_at,worker_health.last_success_at)
       WHERE CASE WHEN worker_health.instance_id = EXCLUDED.instance_id
         THEN worker_health.reason_code IS DISTINCT FROM 'RESIDENT_LOCK_LOST'
         ELSE EXCLUDED.reason_code IS DISTINCT FROM 'RESIDENT_LOCK_LOST'
           AND ($12::int IS NULL OR EXISTS (
             SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=$12
               AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
               AND classid=$13::oid AND objid=$14::oid AND objsubid=2 AND granted
           ))
       END`,
      [
        record.component,
        record.now,
        lastError,
        record.instanceId ?? null,
        record.pid ?? null,
        record.status,
        record.reasonCode ?? null,
        detail,
        JSON.stringify(checkpoint),
        record.startedAt ?? null,
        record.lastSuccessAt ?? null,
        record.lockBackendPid ?? null,
        RESIDENT_LOCK_CLASS_ID,
        RESIDENT_LOCK_OBJ_IDS['keel-service'],
      ],
    )
  })
}

/** 启动前置检查：只读确认 JT-06 增量迁移已应用。 */
export async function assertServiceSchema(): Promise<void> {
  await asRole('keel_control', async (c) => {
    await c.query(
      `SELECT status,reason_code,detail,checkpoint,instance_id,pid,started_at,last_success_at
       FROM worker_health LIMIT 0`,
    )
  })
}

type QueueBucket = keyof ServiceQueueSnapshot | 'spec_sync_incomplete' | 'dependency_deadlock'

/** 单次 UNION ALL 批量聚合 6 张队列表状态计数、未读全需求工作流数与外部依赖死锁数，避免千单规模下多次顺序扫表往返。 */
async function readAllQueueStatusCounts(client: PoolClient): Promise<{
  readonly queues: ServiceQueueSnapshot
  readonly specSyncIncomplete: number
  readonly dependencyDeadlockCount: number
}> {
  const result = await client.query<{ bucket: QueueBucket; status: string; count: number }>(
    `SELECT 'tickets'::text AS bucket, status::text AS status, count(*)::int AS count
       FROM managed_ticket_task GROUP BY status
     UNION ALL
     SELECT 'workflows'::text, status::text, count(*)::int
       FROM managed_workflow GROUP BY status
     UNION ALL
     SELECT 'workflow_nodes'::text, status::text, count(*)::int
       FROM managed_workflow_node GROUP BY status
     UNION ALL
     SELECT 'decisions'::text, status::text, count(*)::int
       FROM managed_decision_request GROUP BY status
     UNION ALL
     SELECT 'outbox'::text, status::text, count(*)::int
       FROM managed_action_outbox GROUP BY status
     UNION ALL
     SELECT 'checks'::text, ct.status::text, count(*)::int
       FROM managed_check_target ct
       JOIN managed_ticket_task t ON t.id = ct.task_id
      WHERE t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
      GROUP BY ct.status
     UNION ALL
     SELECT 'spec_sync_incomplete'::text, 'blocked'::text, count(*)::int
       FROM managed_workflow
      WHERE status NOT IN ('DONE', 'FAILED', 'CANCELLED')
        AND spec_sync_status IN ('incomplete', 'failed')
     UNION ALL
     SELECT 'dependency_deadlock'::text, 'blocked'::text, count(*)::int
       FROM repo_issue_intake_status
      WHERE status = 'blocked_dependency'
        AND reason LIKE 'blocker_unmanaged_deadlock:%'`,
  )
  const maps: Record<keyof ServiceQueueSnapshot, Record<string, number>> = {
    tickets: {},
    workflows: {},
    workflow_nodes: {},
    decisions: {},
    outbox: {},
    checks: {},
  }
  let specSyncIncomplete = 0
  let dependencyDeadlockCount = 0
  for (const row of result.rows) {
    const count = Number(row.count)
    if (row.bucket === 'spec_sync_incomplete') {
      specSyncIncomplete = count
      continue
    }
    if (row.bucket === 'dependency_deadlock') {
      dependencyDeadlockCount = count
      continue
    }
    const target = maps[row.bucket]
    if (target !== undefined) {
      target[String(row.status)] = count
    }
  }
  return {
    queues: maps,
    specSyncIncomplete,
    dependencyDeadlockCount,
  }
}

async function scalar(client: PoolClient, sql: string, params: unknown[] = []): Promise<number> {
  const result = await client.query<{ count: number }>(sql, params)
  return Number(result.rows[0]?.count ?? 0)
}

function sumStatuses(counts: StatusCounts, statuses: readonly string[]): number {
  return statuses.reduce((total, status) => total + (counts[status] ?? 0), 0)
}

function expectedComponents(rows: readonly ServiceHealthRow[]): Set<ServiceComponentName> {
  const expected = new Set<ServiceComponentName>(REQUIRED_SERVICE_COMPONENTS)
  const service = rows.find((row) => row.name === 'service')
  const checkpoint = service?.checkpoint
  if (typeof checkpoint !== 'object' || checkpoint === null || !('components' in checkpoint))
    return expected
  const declared = (checkpoint as { components?: unknown }).components
  if (!Array.isArray(declared)) return expected
  for (const name of declared) {
    if (typeof name === 'string' && (SERVICE_COMPONENT_NAMES as readonly string[]).includes(name)) {
      expected.add(name as ServiceComponentName)
    }
  }
  return expected
}

function effectiveComponent(
  row: ServiceHealthRow,
  nowMs: number,
  staleAfterMs: number,
): ServiceComponentSnapshot {
  const seen = Date.parse(row.last_seen_at)
  const age = Number.isFinite(seen) ? Math.max(0, nowMs - seen) : Number.MAX_SAFE_INTEGER
  const stale = age > staleAfterMs
  const effective =
    stale && ['STARTING', 'RUNNING', 'STOPPING'].includes(row.status) ? 'STALE' : row.status
  return {
    ...row,
    age_ms: age,
    stale,
    effective_status: effective,
  }
}

/**
 * 读取一份无副作用状态快照。
 *
 * `staleAfterMs` 是显示阈值，不是“超过就安全重启”的许可：服务重启仍必须先
 * 获取 `keel-service` 会话锁，队列恢复仍依赖数据库租约。
 */
export async function readServiceStatus(
  options: { readonly now?: string; readonly staleAfterMs?: number } = {},
): Promise<ServiceStatusSnapshot> {
  const now = options.now ?? new Date().toISOString()
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) throw new Error('service status 的 now 不是合法时间')
  const staleAfterMs = options.staleAfterMs ?? 30_000
  if (!Number.isSafeInteger(staleAfterMs) || staleAfterMs <= 0)
    throw new Error('staleAfterMs 必须是正整数')

  return asRole('keel_control', async (c) => {
    const healthRows = await c.query<ServiceHealthRow>(
      `SELECT name,status,reason_code,detail,checkpoint,last_seen_at,last_error,
              started_at,last_success_at,instance_id,pid
       FROM worker_health
       WHERE name = ANY($1::text[])
       ORDER BY name`,
      [[...SERVICE_COMPONENT_NAMES]],
    )
    const components = healthRows.rows.map((row) => effectiveComponent(row, nowMs, staleAfterMs))
    const present = new Set(components.map((component) => component.name))
    const missing = REQUIRED_SERVICE_COMPONENTS.filter((name) => !present.has(name))
    const expected = expectedComponents(healthRows.rows)

    const { queues, specSyncIncomplete, dependencyDeadlockCount } =
      await readAllQueueStatusCounts(c)
    const deadlockedIssues: DeadlockedIssueSummary[] =
      dependencyDeadlockCount > 0
        ? (
            await c.query<{
              repo_id: string
              issue_number: number
              issue_title: string
              blocker_numbers: unknown
              reason: string
            }>(
              `SELECT repo_id, issue_number, issue_title, blocker_numbers, reason
               FROM repo_issue_intake_status
               WHERE status = 'blocked_dependency'
                 AND reason LIKE 'blocker_unmanaged_deadlock:%'
               ORDER BY updated_at ASC
               LIMIT 20`,
            )
          ).rows.map((row) => ({
            repo_id: row.repo_id,
            issue_number: Number(row.issue_number),
            issue_title: row.issue_title,
            blocker_numbers: Array.isArray(row.blocker_numbers)
              ? row.blocker_numbers.filter(
                  (n): n is number => typeof n === 'number' && Number.isInteger(n),
                )
              : [],
            reason: row.reason,
          }))
        : []
    const serviceRow = healthRows.rows.find((row) => row.name === 'service')
    const serviceCp =
      serviceRow?.checkpoint !== null && typeof serviceRow?.checkpoint === 'object'
        ? (serviceRow.checkpoint as Record<string, unknown>)
        : null
    const serviceRt =
      serviceCp?.runtime !== null && typeof serviceCp?.runtime === 'object'
        ? (serviceCp.runtime as Record<string, unknown>)
        : null
    const fallbackRt = readRuntimeIdentity()
    const runtimeSnapshot = {
      version: typeof serviceRt?.version === 'string' ? serviceRt.version : fallbackRt.version,
      tag: typeof serviceRt?.tag === 'string' ? serviceRt.tag : fallbackRt.tag,
      source_commit:
        typeof serviceRt?.source_commit === 'string'
          ? serviceRt.source_commit
          : fallbackRt.sourceCommit,
      runtime_digest:
        typeof serviceRt?.runtime_digest === 'string'
          ? serviceRt.runtime_digest
          : fallbackRt.runtimeDigest,
      manifest_status:
        typeof serviceRt?.manifest_status === 'string'
          ? serviceRt.manifest_status
          : fallbackRt.manifestStatus,
      draining: serviceCp?.draining === true,
    }

    // 队列原表是历史账本；已结案的失败/阻塞动作不等于当前需要恢复。
    // UNCERTAIN/EXECUTING 的远端效果未定，即使旧单关闭也必须保留告警。
    const activeOutboxProblems = (
      await c.query<{ failed: number; blocked: number }>(
        `SELECT count(*) FILTER (WHERE o.status='FAILED')::int AS failed,
              count(*) FILTER (WHERE o.status='BLOCKED')::int AS blocked
       FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id=o.action_intent_id
       JOIN managed_ticket_task t ON t.id=i.task_id
       WHERE o.status IN ('FAILED','BLOCKED') AND t.status NOT IN ('CANCELLED','DONE','MERGED')
         AND NOT EXISTS (SELECT 1 FROM managed_workflow_node n
             JOIN managed_workflow w ON w.id=n.workflow_id AND w.current_graph_version=n.graph_version
             WHERE n.ticket_task_id=t.id AND w.status IN ('CANCELLED','DONE'))`,
      )
    ).rows[0]!
    const pending = {
      decisions: sumStatuses(queues.decisions, ['OPEN', 'PROCESSING', 'WAITING_HUMAN']),
      tickets: sumStatuses(queues.tickets, [
        'READY',
        'RUNNING',
        'WAITING_HUMAN',
        'WAITING_GATEWAY',
        'PAUSED',
      ]),
      workflows: Object.entries(queues.workflows)
        .filter(([status]) => !['DONE', 'FAILED', 'CANCELLED'].includes(status))
        .reduce((total, [, count]) => total + count, 0),
      outbox:
        sumStatuses(queues.outbox, ['PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN']) +
        activeOutboxProblems.blocked,
    }

    // 已被 workflow-cancel 显式关闭的失败工单属于历史记录，不应继续把服务标为 degraded
    const activeFailedTickets = await scalar(
      c,
      `SELECT count(*)::int AS count
       FROM managed_ticket_task t
       WHERE t.status = 'FAILED'
         AND NOT EXISTS (
           SELECT 1
           FROM managed_workflow_node n
           JOIN managed_workflow w ON w.id = n.workflow_id
           WHERE n.ticket_task_id = t.id
             AND n.graph_version = w.current_graph_version
             AND w.status = 'CANCELLED'
         )`,
    )
    const deadLetter = {
      tickets: activeFailedTickets,
      workflows: queues.workflows.FAILED ?? 0,
      outbox: activeOutboxProblems.failed,
    }

    const recovery: ServiceRecoverySnapshot = {
      awaiting_human: (queues.decisions.WAITING_HUMAN ?? 0) + (queues.tickets.WAITING_HUMAN ?? 0),
      awaiting_tianwen: queues.decisions.PROCESSING ?? 0,
      leased_actions: queues.outbox.LEASED ?? 0,
      executing_actions: queues.outbox.EXECUTING ?? 0,
      uncertain_actions: queues.outbox.UNCERTAIN ?? 0,
      blocked_actions: activeOutboxProblems.blocked,
      spec_sync_incomplete: specSyncIncomplete,
      dependency_deadlock_count: dependencyDeadlockCount,
    }

    const unhealthy =
      missing.length > 0 ||
      components.some(
        (component) =>
          expected.has(component.name as ServiceComponentName) &&
          ['STALE', 'MISSING', 'DEGRADED', 'BLOCKED', 'STOPPED'].includes(
            component.effective_status,
          ),
      )
    const degraded =
      !unhealthy &&
      (recovery.uncertain_actions > 0 ||
        recovery.blocked_actions > 0 ||
        deadLetter.tickets + deadLetter.workflows + deadLetter.outbox > 0)
    const state = unhealthy ? 'unhealthy' : degraded ? 'degraded' : 'healthy'

    return {
      format: 'keel-service-status/v1',
      observed_at: now,
      stale_after_ms: staleAfterMs,
      state,
      ok: state === 'healthy',
      components,
      missing_components: missing,
      queues,
      pending,
      dead_letter: {
        tickets: deadLetter.tickets,
        workflows: deadLetter.workflows,
        outbox: deadLetter.outbox,
      },
      recovery,
      deadlocked_issues: deadlockedIssues,
      runtime: runtimeSnapshot,
    }
  })
}

/** 给运行时使用：健康写入失败不能拖垮已开始的业务 tick，但必须留下日志。 */
export async function tryRecordServiceHealth(
  record: ServiceHealthRecord,
  onError: (error: unknown) => void = (error) =>
    console.warn('[service] health write failed', error),
): Promise<boolean> {
  try {
    await recordServiceHealth(record)
    return true
  } catch (error) {
    onError(error)
    return false
  }
}
