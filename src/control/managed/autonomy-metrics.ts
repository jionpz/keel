/**
 * 轻量化只读自治运行指标汇总（CLI `keel managed autonomy-report` / `keel status` / Console `/api/stats` 共用）。
 *
 * 原则：
 * - 100% 只读 PostgreSQL 权威表（`managed_ticket_task`、`managed_workflow`、`managed_decision_request`、
 *   `managed_decision_resolution`、`managed_ticket_stage`、`managed_ticket_event`），不发远端请求、不写库；
 * - 诚实暴露明确分母（`matured = done + failed + waiting_human`）与成本缺失计数，不伪造零成本或外推认证结论。
 */

import { asRole } from '../../fact/db.js'
import {
  evaluateOriginalIssueWindowWithQuery,
  type OriginalIssueWindowSummary,
} from './original-issue-metrics.js'

export type QueryRunner = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

export interface EvaluateAutonomyMetricsOptions {
  readonly repoId?: string
  readonly since?: string
  readonly until?: string
  readonly windowDays?: number
  readonly now?: () => string
}

export interface AutonomyWindowMetrics {
  readonly protocol_version: 'keel-autonomy-metrics-v1'
  readonly generated_at: string
  readonly repo_id: string | null
  readonly window: {
    readonly since: string
    readonly until: string
    readonly duration_days: number
  }
  readonly tasks: {
    readonly total: number
    readonly done: number
    readonly failed: number
    readonly cancelled: number
    readonly waiting_human: number
    readonly in_progress: number
    readonly matured: number
    readonly unattended_done: number
    readonly unattended_rate: number | null
  }
  readonly workflows: {
    readonly total: number
    readonly done: number
    readonly failed: number
    readonly cancelled: number
    readonly waiting_human: number
    readonly in_progress: number
  }
  readonly interventions: {
    readonly total_human_decisions: number
    readonly tasks_with_human_intervention: number
    readonly human_interventions_per_100: number | null
  }
  readonly cost_and_latency: {
    readonly total_cost_usd: number | null
    readonly tasks_with_cost: number
    readonly tasks_missing_cost: number
    readonly median_duration_ms: number | null
  }
  readonly original_issues?: OriginalIssueWindowSummary
}

const DEFAULT_WINDOW_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

function toNumber(raw: unknown): number {
  const n = Number(raw ?? 0)
  return Number.isFinite(n) ? n : 0
}

function toNullableNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function resolveWindow(opts: EvaluateAutonomyMetricsOptions): {
  readonly since: string
  readonly until: string
  readonly durationDays: number
  readonly generatedAt: string
} {
  const generatedAt = (opts.now ?? (() => new Date().toISOString()))()
  const untilMs =
    opts.until !== undefined && Number.isFinite(Date.parse(opts.until))
      ? Date.parse(opts.until)
      : Date.parse(generatedAt)
  const days =
    opts.windowDays !== undefined && Number.isFinite(opts.windowDays) && opts.windowDays > 0
      ? opts.windowDays
      : DEFAULT_WINDOW_DAYS
  const sinceMs =
    opts.since !== undefined && Number.isFinite(Date.parse(opts.since))
      ? Date.parse(opts.since)
      : untilMs - days * DAY_MS
  const clampedSinceMs = Math.min(sinceMs, untilMs)
  return {
    since: new Date(clampedSinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    durationDays: Math.max(0, (untilMs - clampedSinceMs) / DAY_MS),
    generatedAt,
  }
}

const TASK_METRICS_SQL = `
  WITH windowed_tasks AS (
    SELECT t.id, t.status, t.completion_target, t.created_at, t.updated_at
    FROM managed_ticket_task t
    WHERE t.created_at >= $1::timestamptz
      AND t.created_at <= $2::timestamptz
      AND ($3::uuid IS NULL OR t.repo_id = $3::uuid)
  ),
  human_resolutions AS (
    SELECT r.managed_ticket_task_id AS task_id, count(*)::int AS human_decision_count
    FROM managed_decision_request r
    JOIN managed_decision_resolution res
      ON res.request_id = r.id AND res.request_revision = r.revision
    WHERE r.managed_ticket_task_id IN (SELECT id FROM windowed_tasks)
      AND res.disposition = 'human_confirmed'
    GROUP BY r.managed_ticket_task_id
  ),
  manual_pauses AS (
    SELECT DISTINCT e.task_id
    FROM managed_ticket_event e
    WHERE e.task_id IN (SELECT id FROM windowed_tasks)
      AND e.type = 'ManagedTicketPaused'
      AND (e.payload IS NULL OR NOT (e.payload ? 'code') OR COALESCE(e.payload->>'code', '') = '')
  ),
  stage_costs AS (
    SELECT s.task_id,
           SUM(CASE WHEN s.usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                     AND COALESCE(s.usage->>'cost_basis', '') <> 'unavailable'
                    THEN (s.usage->>'cost_usd')::numeric ELSE 0 END) AS cost_usd,
           bool_or(s.usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                   AND COALESCE(s.usage->>'cost_basis', '') <> 'unavailable') AS has_cost,
           bool_or(
             s.status IN ('SUCCEEDED', 'REWORK', 'FAILED', 'MUST_STOP')
             AND (
               s.usage IS NULL
               OR s.usage->>'cost_basis' = 'unavailable'
               OR NOT (COALESCE(s.usage, '{}'::jsonb) ? 'cost_usd'
                       AND s.usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$')
             )
           ) AS missing_cost
    FROM managed_ticket_stage s
    WHERE s.task_id IN (SELECT id FROM windowed_tasks)
    GROUP BY s.task_id
  ),
  classified AS (
    SELECT wt.id,
           (wt.status IN ('DONE', 'MERGED')
             OR (wt.status = 'PR_READY' AND wt.completion_target = 'pr_ready')) AS is_done,
           (wt.status = 'FAILED') AS is_failed,
           (wt.status = 'CANCELLED') AS is_cancelled,
           (wt.status = 'WAITING_HUMAN') AS is_waiting_human,
           (COALESCE(hr.human_decision_count, 0) > 0 OR mp.task_id IS NOT NULL) AS had_human,
           COALESCE(hr.human_decision_count, 0) AS human_decision_count,
           sc.cost_usd,
           COALESCE(sc.has_cost, false) AS has_cost,
           COALESCE(sc.missing_cost, false) AS missing_cost,
           GREATEST(0, EXTRACT(EPOCH FROM (wt.updated_at - wt.created_at)) * 1000) AS duration_ms
    FROM windowed_tasks wt
    LEFT JOIN human_resolutions hr ON hr.task_id = wt.id
    LEFT JOIN manual_pauses mp ON mp.task_id = wt.id
    LEFT JOIN stage_costs sc ON sc.task_id = wt.id
  )
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE is_done)::int AS done,
         count(*) FILTER (WHERE is_failed)::int AS failed,
         count(*) FILTER (WHERE is_cancelled)::int AS cancelled,
         count(*) FILTER (WHERE is_waiting_human)::int AS waiting_human,
         count(*) FILTER (WHERE NOT is_done AND NOT is_failed AND NOT is_cancelled AND NOT is_waiting_human)::int AS in_progress,
         count(*) FILTER (WHERE is_done AND NOT had_human)::int AS unattended_done,
         COALESCE(SUM(human_decision_count), 0)::int AS total_human_decisions,
         count(*) FILTER (WHERE had_human)::int AS tasks_with_human_intervention,
         CASE WHEN count(*) FILTER (WHERE has_cost) > 0
              THEN SUM(CASE WHEN has_cost THEN COALESCE(cost_usd, 0) ELSE 0 END)
              ELSE NULL END AS total_cost_usd,
         count(*) FILTER (WHERE has_cost)::int AS tasks_with_cost,
         count(*) FILTER (WHERE missing_cost)::int AS tasks_missing_cost,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)
           FILTER (WHERE is_done) AS median_duration_ms
  FROM classified`

const WORKFLOW_METRICS_SQL = `
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE status = 'DONE')::int AS done,
         count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
         count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
         count(*) FILTER (WHERE status = 'WAITING_HUMAN')::int AS waiting_human,
         count(*) FILTER (WHERE status NOT IN ('DONE', 'FAILED', 'CANCELLED', 'WAITING_HUMAN'))::int AS in_progress
  FROM managed_workflow
  WHERE created_at >= $1::timestamptz
    AND created_at <= $2::timestamptz
    AND ($3::uuid IS NULL OR repo_id = $3::uuid)`

/** 使用指定只读 QueryRunner 汇总窗口内任务、工作流、人工介入与成本/耗时指标。 */
export async function evaluateAutonomyMetricsWithQuery(
  query: QueryRunner,
  opts: EvaluateAutonomyMetricsOptions = {},
): Promise<AutonomyWindowMetrics> {
  const win = resolveWindow(opts)
  const params: readonly unknown[] = [win.since, win.until, opts.repoId ?? null]
  const taskRows = await query(TASK_METRICS_SQL, params)
  const wfRows = await query(WORKFLOW_METRICS_SQL, params)
  const originalIssues = await evaluateOriginalIssueWindowWithQuery(query, {
    since: win.since,
    until: win.until,
    ...(opts.repoId === undefined ? {} : { repoId: opts.repoId }),
  })
  const t = taskRows[0] ?? {}
  const w = wfRows[0] ?? {}

  const done = toNumber(t.done)
  const failed = toNumber(t.failed)
  const cancelled = toNumber(t.cancelled)
  const waitingHuman = toNumber(t.waiting_human)
  const inProgress = toNumber(t.in_progress)
  const total = toNumber(t.total)
  const unattendedDone = toNumber(t.unattended_done)
  const matured = done + failed + waitingHuman
  const unattendedRate = matured > 0 ? unattendedDone / matured : null

  const totalHumanDecisions = toNumber(t.total_human_decisions)
  const tasksWithHuman = toNumber(t.tasks_with_human_intervention)
  const humanPer100 = matured > 0 ? (totalHumanDecisions / matured) * 100 : null

  const totalCostUsd = toNullableNumber(t.total_cost_usd)
  const medianDurationMs = toNullableNumber(t.median_duration_ms)

  return {
    protocol_version: 'keel-autonomy-metrics-v1',
    generated_at: win.generatedAt,
    repo_id: opts.repoId ?? null,
    window: {
      since: win.since,
      until: win.until,
      duration_days: Number(win.durationDays.toFixed(2)),
    },
    tasks: {
      total,
      done,
      failed,
      cancelled,
      waiting_human: waitingHuman,
      in_progress: inProgress,
      matured,
      unattended_done: unattendedDone,
      unattended_rate: unattendedRate === null ? null : Number(unattendedRate.toFixed(4)),
    },
    workflows: {
      total: toNumber(w.total),
      done: toNumber(w.done),
      failed: toNumber(w.failed),
      cancelled: toNumber(w.cancelled),
      waiting_human: toNumber(w.waiting_human),
      in_progress: toNumber(w.in_progress),
    },
    interventions: {
      total_human_decisions: totalHumanDecisions,
      tasks_with_human_intervention: tasksWithHuman,
      human_interventions_per_100: humanPer100 === null ? null : Number(humanPer100.toFixed(2)),
    },
    cost_and_latency: {
      total_cost_usd: totalCostUsd === null ? null : Number(totalCostUsd.toFixed(6)),
      tasks_with_cost: toNumber(t.tasks_with_cost),
      tasks_missing_cost: toNumber(t.tasks_missing_cost),
      median_duration_ms: medianDurationMs === null ? null : Math.round(medianDurationMs),
    },
    ...(originalIssues === undefined ? {} : { original_issues: originalIssues }),
  }
}

/** 在 `keel_control` 只读查询下执行自治运行指标汇总。 */
export async function evaluateAutonomyMetrics(
  opts: EvaluateAutonomyMetricsOptions = {},
): Promise<AutonomyWindowMetrics> {
  return asRole('keel_control', (c) =>
    evaluateAutonomyMetricsWithQuery(
      async (sql, params) => (await c.query<Record<string, unknown>>(sql, [...params])).rows,
      opts,
    ),
  )
}

function pct(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`
}

export function formatAutonomyMetricsText(report: AutonomyWindowMetrics): string {
  const t = report.tasks
  const w = report.workflows
  const i = report.interventions
  const c = report.cost_and_latency
  const lines = [
    `autonomy_metrics (${report.window.since} .. ${report.window.until}, ${report.window.duration_days}d):`,
    `  tasks: total=${t.total} done=${t.done} unattended=${t.unattended_done}/${t.matured} (${pct(t.unattended_rate)}) failed=${t.failed} waiting_human=${t.waiting_human} in_progress=${t.in_progress} cancelled=${t.cancelled}`,
    `  workflows: total=${w.total} done=${w.done} failed=${w.failed} waiting_human=${w.waiting_human} in_progress=${w.in_progress} cancelled=${w.cancelled}`,
    `  human_interventions: decisions=${i.total_human_decisions} tasks=${i.tasks_with_human_intervention} per_100=${i.human_interventions_per_100 ?? 'n/a'}`,
    `  cost_and_latency: total_usd=${c.total_cost_usd === null ? 'unknown' : c.total_cost_usd.toFixed(4)} (observed=${c.tasks_with_cost}, missing=${c.tasks_missing_cost}) median_done_ms=${c.median_duration_ms ?? 'n/a'}`,
  ]
  if (report.original_issues !== undefined) {
    const oi = report.original_issues
    const oc = oi.cost_and_latency
    const sf = oi.spec_sync_freshness
    lines.push(
      `  original_issues: delivered=${oi.delivered}/${oi.total} (${pct(oi.delivery_rate)}) [merged=${oi.delivered_by_target.merged} pr_ready=${oi.delivered_by_target.pr_ready} branch_ready=${oi.delivered_by_target.branch_ready}] unattended=${oi.unattended_delivered}/${oi.total} (${pct(oi.unattended_delivery_rate)}) evidence_gaps=${oi.evidence_gaps} spec_sync_incomplete=${oi.spec_sync_incomplete} oldest_unverified=${sf.oldest_unverified_at ?? 'n/a'} spec_apply_p99_ms=${sf.spec_change_apply_p99_ms ?? 'n/a'} p95_ms=${oc.p95_duration_ms ?? 'n/a'} max_wait_ms=${oc.max_wait_ms ?? 'n/a'} cost_missing_rate=${pct(oc.cost_missing_rate)}`,
    )
  }
  return lines.join('\n')
}

export function formatAutonomyMetricsMarkdown(report: AutonomyWindowMetrics): string {
  const t = report.tasks
  const w = report.workflows
  const i = report.interventions
  const c = report.cost_and_latency
  const lines = [
    '# Keel 自治运行指标摘要',
    '',
    `- 统计窗口：\`${report.window.since}\` ～ \`${report.window.until}\`（${report.window.duration_days} 天）`,
    `- 仓库过滤：\`${report.repo_id ?? '全部'}\``,
    `- 生成时间：\`${report.generated_at}\``,
    '',
    '## 任务交付（分母 = done + failed + waiting_human）',
    '',
    `- 无人介入完成率：**${pct(t.unattended_rate)}**（${t.unattended_done}/${t.matured}）`,
    `- 状态分布：total=${t.total} · done=${t.done} · failed=${t.failed} · waiting_human=${t.waiting_human} · in_progress=${t.in_progress} · cancelled=${t.cancelled}`,
    `- 工作流分布：total=${w.total} · done=${w.done} · failed=${w.failed} · waiting_human=${w.waiting_human} · in_progress=${w.in_progress} · cancelled=${w.cancelled}`,
    '',
    '## 人工介入与成本/耗时',
    '',
    `- 人工确认决议：${i.total_human_decisions} 次（涉及 ${i.tasks_with_human_intervention} 个任务，每百单 ${i.human_interventions_per_100 ?? 'n/a'} 次）`,
    `- 已观测成本：${c.total_cost_usd === null ? '未知' : `$${c.total_cost_usd.toFixed(4)}`}（已观测 ${c.tasks_with_cost} 单 / 缺省 ${c.tasks_missing_cost} 单）`,
    `- 已完成任务中位耗时：${c.median_duration_ms === null ? 'n/a' : `${Math.round(c.median_duration_ms / 1000)}s`}`,
  ]
  if (report.original_issues !== undefined) {
    const oi = report.original_issues
    const oc = oi.cost_and_latency
    const sf = oi.spec_sync_freshness
    lines.push(
      '',
      '## 按原始 Issue 口径（重试与拆单去重，分母含全部原单）',
      '',
      `- 原单交付率：**${pct(oi.delivery_rate)}**（${oi.delivered}/${oi.total}；merged=${oi.delivered_by_target.merged} · pr_ready=${oi.delivered_by_target.pr_ready} · branch_ready=${oi.delivered_by_target.branch_ready}）`,
      `- 原单无人交付率：**${pct(oi.unattended_delivery_rate)}**（${oi.unattended_delivered}/${oi.total}）`,
      `- 在途/阻塞分布：in_progress=${oi.in_progress} · waiting_human=${oi.waiting_human} · paused=${oi.paused} · failed=${oi.failed} · cancelled=${oi.cancelled} · queued=${oi.queued_capacity} · blocked=${oi.blocked_dependency} · filtered=${oi.filtered_out}`,
      `- 证据缺口：evidence_gaps=${oi.evidence_gaps} · spec_sync_incomplete=${oi.spec_sync_incomplete}`,
      `- 需求同步新鲜度：最老未核对 \`${sf.oldest_unverified_at ?? 'n/a'}\`（${sf.oldest_unverified_age_ms ?? 'n/a'}ms）· 变更生效 ${sf.spec_changes_applied} 次（P50=${sf.spec_change_apply_p50_ms ?? 'n/a'}ms · P99=${sf.spec_change_apply_p99_ms ?? 'n/a'}ms）`,
      `- 原单成本与尾部耗时：总计 ${oc.total_cost_usd === null ? '未知' : `$${oc.total_cost_usd.toFixed(4)}`} · 成本缺失率 ${pct(oc.cost_missing_rate)} · P50=${oc.median_duration_ms ?? 'n/a'}ms · P95=${oc.p95_duration_ms ?? 'n/a'}ms · P99=${oc.p99_duration_ms ?? 'n/a'}ms · 最久等待=${oc.max_wait_ms ?? 'n/a'}ms`,
    )
  }
  return lines.join('\n')
}
