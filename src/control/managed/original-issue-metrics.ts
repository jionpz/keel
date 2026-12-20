/**
 * 按原始 Issue 维度的只读交付指标与固定清单对账（P0.1 / 第一批第 4 项）。
 *
 * 设计原则：
 * - 100% 只读 PostgreSQL 权威事实表（`repo`、`managed_workflow`、`managed_workflow_node`、
 *   `managed_ticket_task`、`managed_ticket_stage`、`managed_decision_request`、
 *   `managed_decision_resolution`、`managed_ticket_event`、`managed_workflow_event`、
 *   `managed_check_target`、`repo_issue_intake_status`），不写库、不发远端请求；
 * - 一张原始 Issue（按 `repo_id + issue_number` 去重）无论经历多少次重试、续跑或拆分为多少节点/子工作流，
 *   始终只计 1 单，并递归汇总全部重规划子工作流的成本、人工介入、等待状态与已合并 PR；
 * - 分母始终包含全部原单（含未接入、排队、阻塞、人工等待、失败与取消），绝不以成熟任务替代整批口径；
 * - 严格按交付目标（`merged` / `pr_ready` / `branch_ready`）分列，并校验 `spec_sync_status` 与根验收/归档证据缺口。
 */

import type {
  ManagedCompletionTarget,
  ManagedWorkflowSpecSyncStatus,
  ManagedWorkflowStatus,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { normalizeRemoteUrl } from '../../fact/remote-url.js'

export type OriginalIssueQueryRunner = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

export type OriginalIssueDisposition =
  | 'delivered'
  | 'in_progress'
  | 'waiting_human'
  | 'paused'
  | 'failed'
  | 'cancelled'
  | 'queued_capacity'
  | 'blocked_dependency'
  | 'filtered_out'
  | 'not_ingested'

export interface OriginalIssueDeliveredByTarget {
  readonly merged: number
  readonly pr_ready: number
  readonly branch_ready: number
}

export interface OriginalIssueCostAndLatency {
  readonly total_cost_usd: number | null
  readonly avg_cost_per_delivered_usd: number | null
  readonly issues_with_cost: number
  readonly issues_missing_cost: number
  readonly cost_missing_rate: number | null
  readonly median_duration_ms: number | null
  readonly p95_duration_ms: number | null
  readonly p99_duration_ms: number | null
  readonly max_wait_ms: number | null
}

export interface SpecSyncFreshnessSummary {
  readonly active_tracked_workflows: number
  readonly incomplete_or_failed_workflows: number
  readonly oldest_unverified_at: string | null
  readonly oldest_unverified_age_ms: number | null
  readonly spec_changes_applied: number
  readonly spec_change_apply_p50_ms: number | null
  readonly spec_change_apply_p95_ms: number | null
  readonly spec_change_apply_p99_ms: number | null
}

export interface OriginalIssueWindowSummary {
  readonly total: number
  readonly delivered: number
  readonly delivered_by_target: OriginalIssueDeliveredByTarget
  readonly unattended_delivered: number
  readonly delivery_rate: number | null
  readonly unattended_delivery_rate: number | null
  readonly in_progress: number
  readonly waiting_human: number
  readonly paused: number
  readonly failed: number
  readonly cancelled: number
  readonly queued_capacity: number
  readonly blocked_dependency: number
  readonly filtered_out: number
  readonly evidence_gaps: number
  readonly spec_sync_incomplete: number
  readonly cost_and_latency: OriginalIssueCostAndLatency
  readonly spec_sync_freshness: SpecSyncFreshnessSummary
}

export interface OriginalIssueManifestEntry {
  readonly repo_id?: string
  readonly remote_url?: string
  readonly issue_number: number
  readonly external_issue?: string
  readonly expected_completion_target?: ManagedCompletionTarget
  readonly first_eligible_at?: string
}

export interface OriginalIssueManifestInput {
  readonly batch_started_at?: string
  readonly entries: readonly OriginalIssueManifestEntry[]
}

export interface OriginalIssueReconciliationItem {
  readonly canonical_key: string
  readonly repo_id: string | null
  readonly remote_url: string | null
  readonly issue_number: number
  readonly external_issue: string | null
  readonly disposition: OriginalIssueDisposition
  readonly workflow_count: number
  readonly latest_workflow_id: string | null
  readonly latest_workflow_status: ManagedWorkflowStatus | null
  readonly completion_target: ManagedCompletionTarget | null
  readonly expected_completion_target: ManagedCompletionTarget | null
  readonly target_matched: boolean | null
  readonly current_graph_version: number | null
  readonly spec_sync_status: ManagedWorkflowSpecSyncStatus | null
  readonly ledger_revision: number | null
  readonly root_verification_passed: boolean
  readonly merged_pr_numbers: readonly number[]
  readonly evidence_gaps: readonly string[]
  readonly had_human_intervention: boolean
  readonly cost_usd: number | null
  readonly cost_missing: boolean
  readonly duration_ms: number | null
  readonly wait_ms: number | null
}

export interface OriginalIssueManifestReport {
  readonly protocol_version: 'keel-original-issue-delivery-v1'
  readonly generated_at: string
  readonly batch_started_at: string | null
  readonly manifest_total: number
  readonly duplicate_manifest_entries_ignored: number
  readonly summary: {
    readonly delivered: number
    readonly delivered_by_target: OriginalIssueDeliveredByTarget
    readonly unattended_delivered: number
    readonly delivery_rate: number | null
    readonly unattended_delivery_rate: number | null
    readonly not_ingested: number
    readonly queued_capacity: number
    readonly blocked_dependency: number
    readonly filtered_out: number
    readonly in_progress: number
    readonly waiting_human: number
    readonly paused: number
    readonly failed: number
    readonly cancelled: number
    readonly evidence_gaps: number
    readonly spec_sync_incomplete: number
  }
  readonly throughput: {
    readonly wall_clock_hours: number | null
    readonly delivered_per_hour: number | null
    readonly merged_per_hour: number | null
  }
  readonly cost_and_latency: OriginalIssueCostAndLatency
  readonly spec_sync_freshness: SpecSyncFreshnessSummary
  readonly items: readonly OriginalIssueReconciliationItem[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PG_INT4_MAX = 2_147_483_647
const NUMERIC_COST_REGEX = '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$'

function toNumber(raw: unknown): number {
  const n = Number(raw ?? 0)
  return Number.isFinite(n) ? n : 0
}

function toNullableNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function toIsoString(raw: unknown): string | null {
  if (raw instanceof Date) return raw.toISOString()
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null
}

function toNumberArray(raw: unknown): readonly number[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
  }
  return []
}

function parseIssueNumberFromExternal(externalIssue: string | null | undefined): number | null {
  if (typeof externalIssue !== 'string') return null
  const idx = externalIssue.lastIndexOf('#')
  if (idx === -1) return null
  const parsed = Number(externalIssue.slice(idx + 1))
  return Number.isInteger(parsed) && parsed > 0 && parsed <= PG_INT4_MAX ? parsed : null
}

function computePercentile(sortedValues: readonly number[], p: number): number | null {
  if (sortedValues.length === 0) return null
  if (sortedValues.length === 1) return Math.round(sortedValues[0] ?? 0)
  const index = (sortedValues.length - 1) * p
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  const lowerVal = sortedValues[lower] ?? 0
  const upperVal = sortedValues[upper] ?? lowerVal
  if (lower === upper) return Math.round(lowerVal)
  return Math.round(lowerVal + (upperVal - lowerVal) * (index - lower))
}

function summarizeCostAndLatency(
  records: readonly {
    readonly delivered: boolean
    readonly terminalNonWaiting: boolean
    readonly hasCost: boolean
    readonly costMissing: boolean
    readonly costUsd: number | null
    readonly durationMs: number | null
    readonly waitMs: number | null
  }[],
): OriginalIssueCostAndLatency {
  const deliveredDurations: number[] = []
  let maxWaitMs: number | null = null
  let deliveredCount = 0
  let issuesWithCost = 0
  let issuesMissingCost = 0
  let costObservedUnion = 0
  let totalCostAccumulator = 0

  for (const r of records) {
    if (r.delivered) {
      deliveredCount += 1
      if (r.durationMs !== null && Number.isFinite(r.durationMs)) {
        deliveredDurations.push(Math.max(0, r.durationMs))
      }
    } else if (!r.terminalNonWaiting && r.waitMs !== null && Number.isFinite(r.waitMs)) {
      const wait = Math.max(0, r.waitMs)
      if (maxWaitMs === null || wait > maxWaitMs) maxWaitMs = wait
    }
    if (r.hasCost) {
      issuesWithCost += 1
      totalCostAccumulator += r.costUsd ?? 0
    }
    if (r.costMissing) {
      issuesMissingCost += 1
    }
    if (r.hasCost || r.costMissing) {
      costObservedUnion += 1
    }
  }

  deliveredDurations.sort((a, b) => a - b)

  const totalCostUsd = issuesWithCost > 0 ? Number(totalCostAccumulator.toFixed(6)) : null
  const avgCostPerDeliveredUsd =
    totalCostUsd !== null && deliveredCount > 0
      ? Number((totalCostUsd / deliveredCount).toFixed(6))
      : null

  return {
    total_cost_usd: totalCostUsd,
    avg_cost_per_delivered_usd: avgCostPerDeliveredUsd,
    issues_with_cost: issuesWithCost,
    issues_missing_cost: issuesMissingCost,
    cost_missing_rate:
      costObservedUnion > 0 ? Number((issuesMissingCost / costObservedUnion).toFixed(4)) : null,
    median_duration_ms: computePercentile(deliveredDurations, 0.5),
    p95_duration_ms: computePercentile(deliveredDurations, 0.95),
    p99_duration_ms: computePercentile(deliveredDurations, 0.99),
    max_wait_ms: maxWaitMs === null ? null : Math.round(maxWaitMs),
  }
}

interface RawOriginalIssueWorkflowAgg {
  readonly repo_id: string
  readonly issue_number: number
  readonly external_issue: string
  readonly workflow_count: number
  readonly latest_workflow_id: string
  readonly latest_status: ManagedWorkflowStatus
  readonly latest_completion_target: ManagedCompletionTarget
  readonly latest_graph_version: number
  readonly latest_spec_sync_status: ManagedWorkflowSpecSyncStatus
  readonly latest_has_waiting_human: boolean
  readonly latest_node_count: number
  readonly latest_archived_node_count: number
  readonly latest_root_verified: boolean
  readonly latest_ledger_revision: number | null
  readonly earliest_created_at: string
  readonly latest_updated_at: string
  readonly had_human: boolean
  readonly cost_usd: number | null
  readonly has_cost: boolean
  readonly missing_cost: boolean
  readonly merged_pr_numbers: readonly number[]
}

/**
 * 共享 CTE 尾部：从 `root_workflows` 递归展开所有重规划子工作流（`parentWorkflowId`），
 * 汇总每张原始 Issue 的全量成本、人工介入、最新工作流树内的 `WAITING_HUMAN` 与已合并 PR 证据。
 * 使用 `public.` 限定表名，避免与控制台只读单测中的轻量 SQL 路由桩产生子串误匹配。
 */
const ORIGINAL_ISSUE_ROLLUP_TAIL_SQL = `,
  issue_workflows AS (
    SELECT rw.repo_id, rw.issue_number, rw.id AS root_workflow_id, rw.id AS workflow_id, 0 AS depth
    FROM root_workflows rw
    UNION ALL
    SELECT iw.repo_id, iw.issue_number, iw.root_workflow_id, child_ev.workflow_id, iw.depth + 1
    FROM issue_workflows iw
    JOIN public.managed_workflow_event child_ev
      ON child_ev.type = 'ManagedWorkflowBound'
     AND child_ev.payload->>'parentWorkflowId' = iw.workflow_id::text
    WHERE iw.depth < 16
      AND child_ev.workflow_id <> iw.workflow_id
  ),
  wf_tasks AS (
    SELECT DISTINCT iw.repo_id, iw.issue_number, iw.root_workflow_id, iw.workflow_id, mwn.ticket_task_id AS task_id
    FROM issue_workflows iw
    JOIN public.managed_workflow_node mwn ON mwn.workflow_id = iw.workflow_id
    WHERE mwn.ticket_task_id IS NOT NULL
  ),
  human_by_issue AS (
    SELECT wt.repo_id, wt.issue_number, true AS had_human
    FROM wf_tasks wt
    WHERE EXISTS (
      SELECT 1
      FROM public.managed_decision_request mdr
      JOIN public.managed_decision_resolution mdres
        ON mdres.request_id = mdr.id AND mdres.request_revision = mdr.revision
      WHERE mdr.managed_ticket_task_id = wt.task_id
        AND mdres.disposition = 'human_confirmed'
    )
    OR EXISTS (
      SELECT 1
      FROM public.managed_ticket_event mte
      WHERE mte.task_id = wt.task_id
        AND mte.type = 'ManagedTicketPaused'
        AND (mte.payload IS NULL OR NOT (mte.payload ? 'code') OR COALESCE(mte.payload->>'code', '') = '')
    )
    GROUP BY wt.repo_id, wt.issue_number
  ),
  cost_by_issue AS (
    SELECT wt.repo_id,
           wt.issue_number,
           SUM(CASE WHEN mts.usage->>'cost_usd' ~ '${NUMERIC_COST_REGEX}'
                     AND COALESCE(mts.usage->>'cost_basis', '') <> 'unavailable'
                    THEN (mts.usage->>'cost_usd')::numeric ELSE 0 END) AS cost_usd,
           bool_or(mts.usage->>'cost_usd' ~ '${NUMERIC_COST_REGEX}'
                   AND COALESCE(mts.usage->>'cost_basis', '') <> 'unavailable') AS has_cost,
           bool_or(
             mts.status IN ('SUCCEEDED', 'REWORK', 'FAILED', 'MUST_STOP')
             AND (
               mts.usage IS NULL
               OR mts.usage->>'cost_basis' = 'unavailable'
               OR NOT (COALESCE(mts.usage, '{}'::jsonb) ? 'cost_usd'
                       AND mts.usage->>'cost_usd' ~ '${NUMERIC_COST_REGEX}')
             )
           ) AS missing_cost
    FROM wf_tasks wt
    JOIN public.managed_ticket_stage mts ON mts.task_id = wt.task_id
    GROUP BY wt.repo_id, wt.issue_number
  ),
  latest_wf AS (
    SELECT DISTINCT ON (repo_id, issue_number)
           repo_id, issue_number, external_issue, id AS latest_workflow_id,
           status AS latest_status, completion_target AS latest_completion_target,
           current_graph_version AS latest_graph_version,
           spec_sync_status AS latest_spec_sync_status,
           updated_at AS latest_updated_at
    FROM root_workflows
    ORDER BY repo_id, issue_number, created_at DESC, id DESC
  ),
  merged_prs_by_issue AS (
    SELECT lw.repo_id,
           lw.issue_number,
           array_agg(DISTINCT ct.pr_number ORDER BY ct.pr_number) AS merged_pr_numbers
    FROM latest_wf lw
    JOIN wf_tasks wt
      ON wt.repo_id = lw.repo_id
     AND wt.issue_number = lw.issue_number
     AND wt.root_workflow_id = lw.latest_workflow_id
    JOIN public.managed_check_target ct ON ct.task_id = wt.task_id
    WHERE ct.status = 'READY'
      AND EXISTS (
        SELECT 1
        FROM public.managed_action_intent mai
        JOIN public.managed_action_outbox mao ON mao.action_intent_id = mai.id
        WHERE mai.task_id = wt.task_id
          AND mai.action = 'merge_pr'
          AND mai.pr_number = ct.pr_number
          AND mao.status = 'SUCCEEDED'
      )
    GROUP BY lw.repo_id, lw.issue_number
  ),
  issue_rollups AS (
    SELECT repo_id, issue_number,
           count(*)::int AS workflow_count,
           min(created_at) AS earliest_created_at
    FROM root_workflows
    GROUP BY repo_id, issue_number
  ),
  waiting_human_roots AS (
    SELECT DISTINCT iw_wait.root_workflow_id
    FROM issue_workflows iw_wait
    JOIN public.managed_workflow cw ON cw.id = iw_wait.workflow_id
    LEFT JOIN public.managed_workflow_node wn
      ON wn.workflow_id = cw.id
     AND wn.graph_version = cw.current_graph_version
    LEFT JOIN public.managed_ticket_task tt ON tt.id = wn.ticket_task_id
    LEFT JOIN public.managed_decision_request dr
      ON dr.id = tt.pending_decision_id AND dr.revision = tt.pending_decision_revision
    WHERE cw.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
      AND (
        cw.status = 'WAITING_HUMAN'
        OR wn.status = 'WAITING_HUMAN'
        OR tt.status = 'WAITING_HUMAN'
        OR dr.status = 'WAITING_HUMAN'
      )
  ),
  latest_node_counts AS (
    SELECT lw.latest_workflow_id,
           count(*)::int AS node_count,
           count(*) FILTER (WHERE wn.status = 'ARCHIVED')::int AS archived_node_count
    FROM latest_wf lw
    JOIN public.managed_workflow_node wn
      ON wn.workflow_id = lw.latest_workflow_id
     AND wn.graph_version = lw.latest_graph_version
    GROUP BY lw.latest_workflow_id
  ),
  latest_wf_events AS (
    SELECT e.workflow_id,
           bool_or(e.type = 'ManagedWorkflowRootVerificationPassed') AS root_verified,
           (
             array_agg((e.payload->>'ledger_revision')::int ORDER BY e.seq DESC)
             FILTER (
               WHERE e.type = 'ManagedWorkflowObligationLedgerUpdated'
                 AND (e.payload->>'ledger_revision') ~ '^[0-9]+$'
             )
           )[1] AS latest_ledger_revision
    FROM latest_wf lw
    JOIN public.managed_workflow_event e ON e.workflow_id = lw.latest_workflow_id
    WHERE e.type IN ('ManagedWorkflowRootVerificationPassed', 'ManagedWorkflowObligationLedgerUpdated')
    GROUP BY e.workflow_id
  )
  SELECT lw.repo_id,
         lw.issue_number,
         lw.external_issue,
         ir.workflow_count,
         lw.latest_workflow_id,
         lw.latest_status,
         lw.latest_completion_target,
         lw.latest_graph_version,
         lw.latest_spec_sync_status,
         (wh.root_workflow_id IS NOT NULL) AS latest_has_waiting_human,
         COALESCE(nc.node_count, 0) AS latest_node_count,
         COALESCE(nc.archived_node_count, 0) AS latest_archived_node_count,
         COALESCE(we.root_verified, false) AS latest_root_verified,
         we.latest_ledger_revision,
         ir.earliest_created_at,
         lw.latest_updated_at,
         COALESCE(hb.had_human, false) AS had_human,
         cb.cost_usd,
         COALESCE(cb.has_cost, false) AS has_cost,
         COALESCE(cb.missing_cost, false) AS missing_cost,
         COALESCE(mp.merged_pr_numbers, ARRAY[]::int[]) AS merged_pr_numbers
  FROM latest_wf lw
  JOIN issue_rollups ir ON ir.repo_id = lw.repo_id AND ir.issue_number = lw.issue_number
  LEFT JOIN waiting_human_roots wh ON wh.root_workflow_id = lw.latest_workflow_id
  LEFT JOIN latest_node_counts nc ON nc.latest_workflow_id = lw.latest_workflow_id
  LEFT JOIN latest_wf_events we ON we.workflow_id = lw.latest_workflow_id
  LEFT JOIN human_by_issue hb ON hb.repo_id = lw.repo_id AND hb.issue_number = lw.issue_number
  LEFT JOIN cost_by_issue cb ON cb.repo_id = lw.repo_id AND cb.issue_number = lw.issue_number
  LEFT JOIN merged_prs_by_issue mp ON mp.repo_id = lw.repo_id AND mp.issue_number = lw.issue_number`

const WINDOW_ORIGINAL_ISSUE_WORKFLOWS_SQL = `
  WITH RECURSIVE root_workflows AS (
    SELECT mw.id,
           mw.repo_id,
           mw.external_issue,
           substring(mw.external_issue FROM '#([1-9][0-9]{0,8})$')::int AS issue_number,
           mw.status,
           mw.completion_target,
           mw.current_graph_version,
           mw.spec_sync_status,
           mw.created_at,
           mw.updated_at
    FROM public.managed_workflow mw
    WHERE mw.external_issue ~ '^[^#]+#[1-9][0-9]{0,8}$'
      AND mw.created_at >= $1::timestamptz
      AND mw.created_at <= $2::timestamptz
      AND ($3::uuid IS NULL OR mw.repo_id = $3::uuid)
      AND NOT EXISTS (
        SELECT 1 FROM public.managed_workflow_event b
        WHERE b.workflow_id = mw.id
          AND b.type = 'ManagedWorkflowBound'
          AND NULLIF(b.payload->>'parentWorkflowId', '') IS NOT NULL
      )
  )${ORIGINAL_ISSUE_ROLLUP_TAIL_SQL}
  ORDER BY lw.repo_id ASC, lw.issue_number ASC`

const WINDOW_UNINGESTED_INTAKE_SQL = `
  SELECT ris.repo_id, ris.issue_number, ris.status, ris.first_seen_at
  FROM public.repo_issue_intake_status ris
  WHERE ris.first_seen_at >= $1::timestamptz
    AND ris.first_seen_at <= $2::timestamptz
    AND ($3::uuid IS NULL OR ris.repo_id = $3::uuid)`

const MANIFEST_WORKFLOWS_SQL = `
  WITH RECURSIVE manifest_keys AS (
    SELECT repo_id, issue_number
    FROM unnest($1::uuid[], $2::int[]) AS mk(repo_id, issue_number)
  ),
  manifest_repos AS (
    SELECT DISTINCT repo_id FROM manifest_keys
  ),
  repo_workflows AS MATERIALIZED (
    SELECT mw.id,
           mw.repo_id,
           mw.external_issue,
           substring(mw.external_issue FROM '#([1-9][0-9]{0,8})$')::int AS issue_number,
           mw.status,
           mw.completion_target,
           mw.current_graph_version,
           mw.spec_sync_status,
           mw.created_at,
           mw.updated_at
    FROM public.managed_workflow mw
    WHERE mw.repo_id IN (SELECT repo_id FROM manifest_repos)
      AND mw.external_issue ~ '^[^#]+#[1-9][0-9]{0,8}$'
  ),
  root_workflows AS (
    SELECT rw.id,
           rw.repo_id,
           rw.external_issue,
           rw.issue_number,
           rw.status,
           rw.completion_target,
           rw.current_graph_version,
           rw.spec_sync_status,
           rw.created_at,
           rw.updated_at
    FROM manifest_keys mk
    JOIN repo_workflows rw
      ON rw.repo_id = mk.repo_id
     AND rw.issue_number = mk.issue_number
    WHERE NOT EXISTS (
      SELECT 1 FROM public.managed_workflow_event b
      WHERE b.workflow_id = rw.id
        AND b.type = 'ManagedWorkflowBound'
        AND NULLIF(b.payload->>'parentWorkflowId', '') IS NOT NULL
    )
  )${ORIGINAL_ISSUE_ROLLUP_TAIL_SQL}`

const MANIFEST_INTAKE_SQL = `
  WITH manifest_keys AS (
    SELECT repo_id, issue_number
    FROM unnest($1::uuid[], $2::int[]) AS mk(repo_id, issue_number)
  )
  SELECT ris.repo_id, ris.issue_number, ris.status, ris.first_seen_at
  FROM manifest_keys mk
  JOIN public.repo_issue_intake_status ris
    ON ris.repo_id = mk.repo_id AND ris.issue_number = mk.issue_number`

const WINDOW_SPEC_SYNC_FRESHNESS_SQL = `
  SELECT
    count(*)::int AS active_tracked_workflows,
    count(*) FILTER (WHERE w.spec_sync_status IN ('incomplete', 'failed'))::int AS incomplete_or_failed_workflows,
    MIN(
      COALESCE(
        NULLIF(w.spec_sync_state->>'last_complete_synced_at', '')::timestamptz,
        w.created_at
      )
    ) AS oldest_unverified_at
  FROM public.managed_workflow w
  JOIN public.repo r ON r.id = w.repo_id
  WHERE r.provider = 'github'
    AND w.external_issue ~ '^[^#]+#[1-9][0-9]{0,8}$'
    AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
    AND w.spec_sync_status <> 'closed'
    AND ($1::uuid IS NULL OR w.repo_id = $1::uuid)`

const WINDOW_SPEC_CHANGE_LATENCIES_SQL = `
  SELECT GREATEST(0, EXTRACT(EPOCH FROM (s.applied_at - s.comment_created_at)) * 1000)::double precision AS latency_ms
  FROM public.managed_spec_supplement s
  WHERE s.applied_at >= $1::timestamptz
    AND s.applied_at <= $2::timestamptz
    AND ($3::uuid IS NULL OR s.repo_id = $3::uuid)`

const MANIFEST_SPEC_SYNC_FRESHNESS_SQL = `
  WITH manifest_keys AS (
    SELECT repo_id, issue_number
    FROM unnest($1::uuid[], $2::int[]) AS mk(repo_id, issue_number)
  ),
  manifest_repos AS (
    SELECT DISTINCT repo_id FROM manifest_keys
  ),
  active_repo_workflows AS MATERIALIZED (
    SELECT w.repo_id,
           substring(w.external_issue FROM '#([1-9][0-9]{0,8})$')::int AS issue_number,
           w.spec_sync_status,
           w.spec_sync_state,
           w.created_at
    FROM public.managed_workflow w
    JOIN public.repo r ON r.id = w.repo_id
    WHERE w.repo_id IN (SELECT repo_id FROM manifest_repos)
      AND r.provider = 'github'
      AND w.external_issue ~ '^[^#]+#[1-9][0-9]{0,8}$'
      AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
      AND w.spec_sync_status <> 'closed'
  )
  SELECT
    count(*)::int AS active_tracked_workflows,
    count(*) FILTER (WHERE w.spec_sync_status IN ('incomplete', 'failed'))::int AS incomplete_or_failed_workflows,
    MIN(
      COALESCE(
        NULLIF(w.spec_sync_state->>'last_complete_synced_at', '')::timestamptz,
        w.created_at
      )
    ) AS oldest_unverified_at
  FROM manifest_keys mk
  JOIN active_repo_workflows w
    ON w.repo_id = mk.repo_id
   AND w.issue_number = mk.issue_number`

const MANIFEST_SPEC_CHANGE_LATENCIES_SQL = `
  WITH manifest_keys AS (
    SELECT repo_id, issue_number
    FROM unnest($1::uuid[], $2::int[]) AS mk(repo_id, issue_number)
  )
  SELECT GREATEST(0, EXTRACT(EPOCH FROM (s.applied_at - s.comment_created_at)) * 1000)::double precision AS latency_ms
  FROM manifest_keys mk
  JOIN public.managed_spec_supplement s
    ON s.repo_id = mk.repo_id
   AND s.issue_number = mk.issue_number`

function buildSpecSyncFreshness(
  freshnessRow: Record<string, unknown> | undefined,
  latencyRows: readonly Record<string, unknown>[],
  referenceMs: number,
): SpecSyncFreshnessSummary {
  const oldestUnverifiedAt = toIsoString(freshnessRow?.oldest_unverified_at)
  const oldestMs = oldestUnverifiedAt === null ? Number.NaN : Date.parse(oldestUnverifiedAt)
  const oldestAgeMs =
    Number.isFinite(oldestMs) && Number.isFinite(referenceMs)
      ? Math.max(0, Math.round(referenceMs - oldestMs))
      : null
  const latencies = latencyRows
    .map((row) => toNullableNumber(row.latency_ms))
    .filter((v): v is number => v !== null && v >= 0)
  return {
    active_tracked_workflows: toNumber(freshnessRow?.active_tracked_workflows),
    incomplete_or_failed_workflows: toNumber(freshnessRow?.incomplete_or_failed_workflows),
    oldest_unverified_at: oldestUnverifiedAt,
    oldest_unverified_age_ms: oldestAgeMs,
    spec_changes_applied: latencies.length,
    spec_change_apply_p50_ms: computePercentile(latencies, 0.5),
    spec_change_apply_p95_ms: computePercentile(latencies, 0.95),
    spec_change_apply_p99_ms: computePercentile(latencies, 0.99),
  }
}

function parseWorkflowAggRow(row: Record<string, unknown>): RawOriginalIssueWorkflowAgg | null {
  if (
    typeof row.repo_id !== 'string' ||
    typeof row.latest_workflow_id !== 'string' ||
    typeof row.latest_status !== 'string'
  ) {
    return null
  }
  const issueNumber = toNumber(row.issue_number)
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) return null
  const specStatus = row.latest_spec_sync_status
  const normalizedSpecStatus: ManagedWorkflowSpecSyncStatus =
    specStatus === 'complete' ||
    specStatus === 'incomplete' ||
    specStatus === 'closed' ||
    specStatus === 'failed'
      ? specStatus
      : 'pending'
  const target = row.latest_completion_target
  const completionTarget: ManagedCompletionTarget =
    target === 'branch_ready' || target === 'pr_ready' || target === 'merged' ? target : 'pr_ready'
  return {
    repo_id: row.repo_id,
    issue_number: issueNumber,
    external_issue: typeof row.external_issue === 'string' ? row.external_issue : `#${issueNumber}`,
    workflow_count: toNumber(row.workflow_count),
    latest_workflow_id: row.latest_workflow_id,
    latest_status: row.latest_status as ManagedWorkflowStatus,
    latest_completion_target: completionTarget,
    latest_graph_version: toNumber(row.latest_graph_version),
    latest_spec_sync_status: normalizedSpecStatus,
    latest_has_waiting_human: row.latest_has_waiting_human === true,
    latest_node_count: toNumber(row.latest_node_count),
    latest_archived_node_count: toNumber(row.latest_archived_node_count),
    latest_root_verified: row.latest_root_verified === true,
    latest_ledger_revision: toNullableNumber(row.latest_ledger_revision),
    earliest_created_at: toIsoString(row.earliest_created_at) ?? '',
    latest_updated_at: toIsoString(row.latest_updated_at) ?? '',
    had_human: row.had_human === true,
    cost_usd: toNullableNumber(row.cost_usd),
    has_cost: row.has_cost === true,
    missing_cost: row.missing_cost === true,
    merged_pr_numbers: toNumberArray(row.merged_pr_numbers),
  }
}

function classifyWorkflowAgg(
  agg: RawOriginalIssueWorkflowAgg,
  untilMs: number,
  expectedTarget: ManagedCompletionTarget | null = null,
  overrideStartMs: number | null = null,
): {
  readonly disposition: OriginalIssueDisposition
  readonly evidenceGaps: readonly string[]
  readonly specSyncIncomplete: boolean
  readonly durationMs: number | null
  readonly waitMs: number | null
  readonly targetMatched: boolean | null
} {
  const gaps: string[] = []
  const specSyncIncomplete =
    agg.latest_spec_sync_status === 'incomplete' || agg.latest_spec_sync_status === 'failed'
  if (specSyncIncomplete) {
    gaps.push(`spec_sync_${agg.latest_spec_sync_status}`)
  }
  const targetMatched =
    expectedTarget === null ? null : agg.latest_completion_target === expectedTarget
  if (expectedTarget !== null && !targetMatched) {
    gaps.push(`completion_target_mismatch:${agg.latest_completion_target}!=${expectedTarget}`)
  }
  if (agg.latest_status === 'DONE') {
    // MW-009 契约：合法 DONE 必须具备已提交图（graph_version >= 1）、至少 1 个节点且全部节点均已 ARCHIVED。
    if (
      agg.latest_graph_version < 1 ||
      agg.latest_node_count === 0 ||
      agg.latest_archived_node_count < agg.latest_node_count
    ) {
      gaps.push('unarchived_nodes_on_done_workflow')
    }
    if (
      agg.latest_completion_target === 'merged' &&
      !agg.latest_root_verified &&
      agg.merged_pr_numbers.length === 0
    ) {
      gaps.push('missing_merge_or_root_verification_evidence')
    }
  }

  let disposition: OriginalIssueDisposition
  if (agg.latest_status === 'DONE' && gaps.length === 0) {
    disposition = 'delivered'
  } else if (agg.latest_status === 'DONE') {
    // 存在需求未读全、交付目标不符或证据缺口时，绝不计为有效交付。
    disposition = 'in_progress'
  } else if (agg.latest_status === 'WAITING_HUMAN' || agg.latest_has_waiting_human) {
    disposition = 'waiting_human'
  } else if (agg.latest_status === 'PAUSED') {
    disposition = 'paused'
  } else if (agg.latest_status === 'FAILED') {
    disposition = 'failed'
  } else if (agg.latest_status === 'CANCELLED') {
    disposition = 'cancelled'
  } else {
    disposition = 'in_progress'
  }

  const createdMs = Date.parse(agg.earliest_created_at)
  const startMs =
    overrideStartMs !== null && Number.isFinite(overrideStartMs)
      ? Math.min(overrideStartMs, Number.isFinite(createdMs) ? createdMs : overrideStartMs)
      : createdMs
  const updatedMs = Date.parse(agg.latest_updated_at)
  const durationMs =
    disposition === 'delivered' && Number.isFinite(startMs) && Number.isFinite(updatedMs)
      ? Math.max(0, updatedMs - startMs)
      : null
  const waitMs =
    disposition !== 'delivered' &&
    disposition !== 'cancelled' &&
    Number.isFinite(startMs) &&
    Number.isFinite(untilMs)
      ? Math.max(0, untilMs - startMs)
      : null

  return {
    disposition,
    evidenceGaps: gaps,
    specSyncIncomplete,
    durationMs,
    waitMs,
    targetMatched,
  }
}

/** 窗口维度按原始 Issue 去重汇总（供 `autonomy-report` / `keel status` 只读复用）。 */
export async function evaluateOriginalIssueWindowWithQuery(
  query: OriginalIssueQueryRunner,
  opts: {
    readonly since: string
    readonly until: string
    readonly repoId?: string
  },
): Promise<OriginalIssueWindowSummary> {
  const params: readonly unknown[] = [opts.since, opts.until, opts.repoId ?? null]
  const wfRawRows = await query(WINDOW_ORIGINAL_ISSUE_WORKFLOWS_SQL, params)
  const intakeRawRows = await query(WINDOW_UNINGESTED_INTAKE_SQL, params)
  const untilMs = Date.parse(opts.until)
  const seenKeys = new Set<string>()
  const counts = {
    delivered: 0,
    merged: 0,
    pr_ready: 0,
    branch_ready: 0,
    unattended_delivered: 0,
    in_progress: 0,
    waiting_human: 0,
    paused: 0,
    failed: 0,
    cancelled: 0,
    queued_capacity: 0,
    blocked_dependency: 0,
    filtered_out: 0,
    evidence_gaps: 0,
    spec_sync_incomplete: 0,
  }
  const metricRecords: {
    readonly delivered: boolean
    readonly terminalNonWaiting: boolean
    readonly hasCost: boolean
    readonly costMissing: boolean
    readonly costUsd: number | null
    readonly durationMs: number | null
    readonly waitMs: number | null
  }[] = []

  for (const raw of wfRawRows) {
    const agg = parseWorkflowAggRow(raw)
    if (agg === null) continue
    const key = `${agg.repo_id}#${agg.issue_number}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const classified = classifyWorkflowAgg(agg, untilMs)
    if (classified.evidenceGaps.length > 0) counts.evidence_gaps += 1
    if (classified.specSyncIncomplete) counts.spec_sync_incomplete += 1
    if (classified.disposition === 'delivered') {
      counts.delivered += 1
      counts[agg.latest_completion_target] += 1
      if (!agg.had_human) counts.unattended_delivered += 1
    } else if (classified.disposition === 'in_progress') {
      counts.in_progress += 1
    } else if (classified.disposition === 'waiting_human') {
      counts.waiting_human += 1
    } else if (classified.disposition === 'paused') {
      counts.paused += 1
    } else if (classified.disposition === 'failed') {
      counts.failed += 1
    } else if (classified.disposition === 'cancelled') {
      counts.cancelled += 1
    }
    metricRecords.push({
      delivered: classified.disposition === 'delivered',
      terminalNonWaiting: classified.disposition === 'cancelled',
      hasCost: agg.has_cost,
      costMissing: agg.missing_cost,
      costUsd: agg.cost_usd,
      durationMs: classified.durationMs,
      waitMs: classified.waitMs,
    })
  }

  for (const raw of intakeRawRows) {
    if (typeof raw.repo_id !== 'string' || typeof raw.status !== 'string') continue
    if (
      raw.status !== 'queued_capacity' &&
      raw.status !== 'blocked_dependency' &&
      raw.status !== 'filtered_out'
    ) {
      continue
    }
    const issueNumber = toNumber(raw.issue_number)
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue
    const key = `${raw.repo_id}#${issueNumber}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const firstSeenMs = Date.parse(toIsoString(raw.first_seen_at) ?? '')
    const waitMs =
      raw.status !== 'filtered_out' && Number.isFinite(firstSeenMs) && Number.isFinite(untilMs)
        ? Math.max(0, untilMs - firstSeenMs)
        : null
    if (raw.status === 'queued_capacity') counts.queued_capacity += 1
    else if (raw.status === 'blocked_dependency') counts.blocked_dependency += 1
    else counts.filtered_out += 1
    metricRecords.push({
      delivered: false,
      terminalNonWaiting: raw.status === 'filtered_out',
      hasCost: false,
      costMissing: false,
      costUsd: null,
      durationMs: null,
      waitMs,
    })
  }

  const freshnessRows = await query(WINDOW_SPEC_SYNC_FRESHNESS_SQL, [opts.repoId ?? null])
  const latencyRows = await query(WINDOW_SPEC_CHANGE_LATENCIES_SQL, params)
  const specSyncFreshness = buildSpecSyncFreshness(freshnessRows[0], latencyRows, untilMs)

  const total = seenKeys.size
  return {
    total,
    delivered: counts.delivered,
    delivered_by_target: {
      merged: counts.merged,
      pr_ready: counts.pr_ready,
      branch_ready: counts.branch_ready,
    },
    unattended_delivered: counts.unattended_delivered,
    delivery_rate: total > 0 ? Number((counts.delivered / total).toFixed(4)) : null,
    unattended_delivery_rate:
      total > 0 ? Number((counts.unattended_delivered / total).toFixed(4)) : null,
    in_progress: counts.in_progress,
    waiting_human: counts.waiting_human,
    paused: counts.paused,
    failed: counts.failed,
    cancelled: counts.cancelled,
    queued_capacity: counts.queued_capacity,
    blocked_dependency: counts.blocked_dependency,
    filtered_out: counts.filtered_out,
    evidence_gaps: counts.evidence_gaps,
    spec_sync_incomplete: counts.spec_sync_incomplete,
    cost_and_latency: summarizeCostAndLatency(metricRecords),
    spec_sync_freshness: specSyncFreshness,
  }
}

/** 从已登记仓库的 remote_url 提取 host 与 owner/repo（兼容 GitHub.com 与企业自托管宿主）。 */
function extractHostAndSlug(
  remoteUrl: string,
): { readonly host: string; readonly slug: string } | null {
  const trimmed = remoteUrl.trim()
  let host: string
  let path: string
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed)
  if (scp !== null) {
    host = (scp[1] ?? '').toLowerCase()
    path = scp[2] ?? ''
  } else {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      return null
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'ssh:') {
      return null
    }
    host = (url.protocol === 'ssh:' ? url.hostname : url.host).toLowerCase()
    path = url.pathname
  }
  const normalized = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
  const parts = normalized.split('/')
  if (host === '' || parts.length !== 2 || !parts[0] || !parts[1]) return null
  return { host, slug: `${parts[0]}/${parts[1]}`.toLowerCase() }
}

/** 按固定原单清单对账：逐单核对接入、工作流图、需求版本、同步状态、证据缺口、成本与耗时，绝不遗漏未接入原单。 */
export async function reconcileOriginalIssueManifestWithQuery(
  query: OriginalIssueQueryRunner,
  manifest: OriginalIssueManifestInput,
  options: { readonly now?: () => string } = {},
): Promise<OriginalIssueManifestReport> {
  const generatedAt = (options.now ?? (() => new Date().toISOString()))()
  const generatedMs = Date.parse(generatedAt)
  const batchStartedAt = manifest.batch_started_at ?? null
  const batchStartMs = batchStartedAt !== null ? Date.parse(batchStartedAt) : Number.NaN

  const repoRows = await query('SELECT id, remote_url FROM public.repo', [])
  const repoById = new Map<string, { readonly id: string; readonly remote_url: string }>()
  const repoByNormalizedUrl = new Map<
    string,
    { readonly id: string; readonly remote_url: string }
  >()
  const repoByHostSlug = new Map<string, { readonly id: string; readonly remote_url: string }>()
  const repoBySlug = new Map<
    string,
    { readonly id: string; readonly remote_url: string } | 'ambiguous'
  >()
  for (const row of repoRows) {
    if (typeof row.id !== 'string' || typeof row.remote_url !== 'string') continue
    const rec = { id: row.id, remote_url: row.remote_url }
    repoById.set(rec.id, rec)
    repoByNormalizedUrl.set(normalizeRemoteUrl(rec.remote_url), rec)
    const parsed = extractHostAndSlug(rec.remote_url)
    if (parsed !== null) {
      repoByHostSlug.set(`${parsed.host}/${parsed.slug}`, rec)
      repoBySlug.set(parsed.slug, repoBySlug.has(parsed.slug) ? 'ambiguous' : rec)
    }
  }

  interface NormalizedEntry {
    readonly canonicalKey: string
    readonly repoId: string | null
    readonly remoteUrl: string | null
    readonly issueNumber: number
    readonly externalIssue: string | null
    readonly expectedTarget: ManagedCompletionTarget | null
    readonly firstEligibleMs: number | null
  }

  const deduped: NormalizedEntry[] = []
  const seenCanonical = new Set<string>()
  let duplicatesIgnored = 0

  for (const entry of manifest.entries) {
    const issueNumber =
      typeof entry.issue_number === 'number' &&
      Number.isInteger(entry.issue_number) &&
      entry.issue_number > 0 &&
      entry.issue_number <= PG_INT4_MAX
        ? entry.issue_number
        : parseIssueNumberFromExternal(entry.external_issue)
    if (issueNumber === null) continue
    let resolvedRepo =
      entry.repo_id !== undefined && UUID_RE.test(entry.repo_id)
        ? repoById.get(entry.repo_id)
        : undefined
    if (resolvedRepo === undefined && entry.remote_url !== undefined) {
      resolvedRepo = repoByNormalizedUrl.get(normalizeRemoteUrl(entry.remote_url))
    }
    if (resolvedRepo === undefined && entry.external_issue !== undefined) {
      const prefix = entry.external_issue.split('#')[0]?.trim().toLowerCase()
      if (prefix !== undefined && prefix !== '') {
        const byHostSlug = repoByHostSlug.get(prefix)
        if (byHostSlug !== undefined) {
          resolvedRepo = byHostSlug
        } else {
          const bySlug = repoBySlug.get(prefix)
          if (bySlug !== undefined && bySlug !== 'ambiguous') {
            resolvedRepo = bySlug
          }
        }
      }
    }
    const repoId =
      resolvedRepo?.id ??
      (entry.repo_id !== undefined && UUID_RE.test(entry.repo_id) ? entry.repo_id : null)
    const remoteUrl = resolvedRepo?.remote_url ?? entry.remote_url ?? null
    const canonicalScope =
      repoId ??
      (remoteUrl !== null
        ? normalizeRemoteUrl(remoteUrl)
        : (entry.external_issue?.split('#')[0]?.trim().toLowerCase() ?? 'unknown'))
    const canonicalKey = `${canonicalScope}#${issueNumber}`
    if (seenCanonical.has(canonicalKey)) {
      duplicatesIgnored += 1
      continue
    }
    seenCanonical.add(canonicalKey)
    const firstEligibleMs =
      entry.first_eligible_at !== undefined && Number.isFinite(Date.parse(entry.first_eligible_at))
        ? Date.parse(entry.first_eligible_at)
        : null
    deduped.push({
      canonicalKey,
      repoId,
      remoteUrl,
      issueNumber,
      externalIssue: entry.external_issue ?? null,
      expectedTarget: entry.expected_completion_target ?? null,
      firstEligibleMs,
    })
  }

  const queryableRepoIds: string[] = []
  const queryableIssueNumbers: number[] = []
  for (const item of deduped) {
    if (item.repoId !== null && UUID_RE.test(item.repoId)) {
      queryableRepoIds.push(item.repoId)
      queryableIssueNumbers.push(item.issueNumber)
    }
  }

  const wfByKey = new Map<string, RawOriginalIssueWorkflowAgg>()
  const intakeByKey = new Map<
    string,
    { readonly status: string; readonly firstSeenAt: string | null }
  >()
  let freshnessRow: Record<string, unknown> | undefined
  let latencyRows: readonly Record<string, unknown>[] = []
  if (queryableRepoIds.length > 0) {
    const wfRows = await query(MANIFEST_WORKFLOWS_SQL, [queryableRepoIds, queryableIssueNumbers])
    const intakeRows = await query(MANIFEST_INTAKE_SQL, [queryableRepoIds, queryableIssueNumbers])
    freshnessRow = (
      await query(MANIFEST_SPEC_SYNC_FRESHNESS_SQL, [queryableRepoIds, queryableIssueNumbers])
    )[0]
    latencyRows = await query(MANIFEST_SPEC_CHANGE_LATENCIES_SQL, [
      queryableRepoIds,
      queryableIssueNumbers,
    ])
    for (const row of wfRows) {
      const agg = parseWorkflowAggRow(row)
      if (agg !== null) {
        wfByKey.set(`${agg.repo_id}#${agg.issue_number}`, agg)
      }
    }
    for (const row of intakeRows) {
      if (typeof row.repo_id !== 'string' || typeof row.status !== 'string') continue
      const issueNumber = toNumber(row.issue_number)
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue
      intakeByKey.set(`${row.repo_id}#${issueNumber}`, {
        status: row.status,
        firstSeenAt: toIsoString(row.first_seen_at),
      })
    }
  }

  const summaryCounts = {
    delivered: 0,
    merged: 0,
    pr_ready: 0,
    branch_ready: 0,
    unattended_delivered: 0,
    not_ingested: 0,
    queued_capacity: 0,
    blocked_dependency: 0,
    filtered_out: 0,
    in_progress: 0,
    waiting_human: 0,
    paused: 0,
    failed: 0,
    cancelled: 0,
    evidence_gaps: 0,
    spec_sync_incomplete: 0,
  }
  const items: OriginalIssueReconciliationItem[] = []
  const metricRecords: {
    readonly delivered: boolean
    readonly terminalNonWaiting: boolean
    readonly hasCost: boolean
    readonly costMissing: boolean
    readonly costUsd: number | null
    readonly durationMs: number | null
    readonly waitMs: number | null
  }[] = []

  for (const entry of deduped) {
    const lookupKey = entry.repoId !== null ? `${entry.repoId}#${entry.issueNumber}` : null
    const agg = lookupKey !== null ? wfByKey.get(lookupKey) : undefined
    const effectiveStartMs =
      entry.firstEligibleMs ?? (Number.isFinite(batchStartMs) ? batchStartMs : null)

    if (agg !== undefined) {
      const classified = classifyWorkflowAgg(
        agg,
        generatedMs,
        entry.expectedTarget,
        effectiveStartMs,
      )
      if (classified.evidenceGaps.length > 0) summaryCounts.evidence_gaps += 1
      if (classified.specSyncIncomplete) summaryCounts.spec_sync_incomplete += 1
      if (classified.disposition === 'delivered') {
        summaryCounts.delivered += 1
        summaryCounts[agg.latest_completion_target] += 1
        if (!agg.had_human) summaryCounts.unattended_delivered += 1
      } else if (classified.disposition === 'in_progress') {
        summaryCounts.in_progress += 1
      } else if (classified.disposition === 'waiting_human') {
        summaryCounts.waiting_human += 1
      } else if (classified.disposition === 'paused') {
        summaryCounts.paused += 1
      } else if (classified.disposition === 'failed') {
        summaryCounts.failed += 1
      } else if (classified.disposition === 'cancelled') {
        summaryCounts.cancelled += 1
      }

      items.push({
        canonical_key: entry.canonicalKey,
        repo_id: entry.repoId,
        remote_url: entry.remoteUrl,
        issue_number: entry.issueNumber,
        external_issue: agg.external_issue,
        disposition: classified.disposition,
        workflow_count: agg.workflow_count,
        latest_workflow_id: agg.latest_workflow_id,
        latest_workflow_status: agg.latest_status,
        completion_target: agg.latest_completion_target,
        expected_completion_target: entry.expectedTarget,
        target_matched: classified.targetMatched,
        current_graph_version: agg.latest_graph_version,
        spec_sync_status: agg.latest_spec_sync_status,
        ledger_revision: agg.latest_ledger_revision,
        root_verification_passed: agg.latest_root_verified,
        merged_pr_numbers: agg.merged_pr_numbers,
        evidence_gaps: classified.evidenceGaps,
        had_human_intervention: agg.had_human,
        cost_usd: agg.has_cost ? Number((agg.cost_usd ?? 0).toFixed(6)) : null,
        cost_missing: agg.missing_cost,
        duration_ms: classified.durationMs === null ? null : Math.round(classified.durationMs),
        wait_ms: classified.waitMs === null ? null : Math.round(classified.waitMs),
      })
      metricRecords.push({
        delivered: classified.disposition === 'delivered',
        terminalNonWaiting: classified.disposition === 'cancelled',
        hasCost: agg.has_cost,
        costMissing: agg.missing_cost,
        costUsd: agg.cost_usd,
        durationMs: classified.durationMs,
        waitMs: classified.waitMs,
      })
      continue
    }

    const intake = lookupKey !== null ? intakeByKey.get(lookupKey) : undefined
    let disposition: OriginalIssueDisposition = 'not_ingested'
    if (intake?.status === 'queued_capacity') {
      disposition = 'queued_capacity'
      summaryCounts.queued_capacity += 1
    } else if (intake?.status === 'blocked_dependency') {
      disposition = 'blocked_dependency'
      summaryCounts.blocked_dependency += 1
    } else if (intake?.status === 'filtered_out') {
      disposition = 'filtered_out'
      summaryCounts.filtered_out += 1
    } else {
      summaryCounts.not_ingested += 1
    }
    const intakeStartMs =
      effectiveStartMs ??
      (intake?.firstSeenAt !== null && intake?.firstSeenAt !== undefined
        ? Date.parse(intake.firstSeenAt)
        : Number.NaN)
    const waitMs =
      disposition !== 'filtered_out' &&
      Number.isFinite(intakeStartMs) &&
      Number.isFinite(generatedMs)
        ? Math.max(0, generatedMs - intakeStartMs)
        : null
    items.push({
      canonical_key: entry.canonicalKey,
      repo_id: entry.repoId,
      remote_url: entry.remoteUrl,
      issue_number: entry.issueNumber,
      external_issue: entry.externalIssue,
      disposition,
      workflow_count: 0,
      latest_workflow_id: null,
      latest_workflow_status: null,
      completion_target: null,
      expected_completion_target: entry.expectedTarget,
      target_matched: null,
      current_graph_version: null,
      spec_sync_status: null,
      ledger_revision: null,
      root_verification_passed: false,
      merged_pr_numbers: [],
      evidence_gaps: [],
      had_human_intervention: false,
      cost_usd: null,
      cost_missing: false,
      duration_ms: null,
      wait_ms: waitMs === null ? null : Math.round(waitMs),
    })
    metricRecords.push({
      delivered: false,
      terminalNonWaiting: disposition === 'filtered_out',
      hasCost: false,
      costMissing: false,
      costUsd: null,
      durationMs: null,
      waitMs,
    })
  }

  const manifestTotal = deduped.length
  const wallClockHours =
    Number.isFinite(batchStartMs) && Number.isFinite(generatedMs) && generatedMs > batchStartMs
      ? Number(((generatedMs - batchStartMs) / 3_600_000).toFixed(4))
      : null

  return {
    protocol_version: 'keel-original-issue-delivery-v1',
    generated_at: generatedAt,
    batch_started_at: batchStartedAt,
    manifest_total: manifestTotal,
    duplicate_manifest_entries_ignored: duplicatesIgnored,
    summary: {
      delivered: summaryCounts.delivered,
      delivered_by_target: {
        merged: summaryCounts.merged,
        pr_ready: summaryCounts.pr_ready,
        branch_ready: summaryCounts.branch_ready,
      },
      unattended_delivered: summaryCounts.unattended_delivered,
      delivery_rate:
        manifestTotal > 0 ? Number((summaryCounts.delivered / manifestTotal).toFixed(4)) : null,
      unattended_delivery_rate:
        manifestTotal > 0
          ? Number((summaryCounts.unattended_delivered / manifestTotal).toFixed(4))
          : null,
      not_ingested: summaryCounts.not_ingested,
      queued_capacity: summaryCounts.queued_capacity,
      blocked_dependency: summaryCounts.blocked_dependency,
      filtered_out: summaryCounts.filtered_out,
      in_progress: summaryCounts.in_progress,
      waiting_human: summaryCounts.waiting_human,
      paused: summaryCounts.paused,
      failed: summaryCounts.failed,
      cancelled: summaryCounts.cancelled,
      evidence_gaps: summaryCounts.evidence_gaps,
      spec_sync_incomplete: summaryCounts.spec_sync_incomplete,
    },
    throughput: {
      wall_clock_hours: wallClockHours,
      delivered_per_hour:
        wallClockHours !== null && wallClockHours > 0
          ? Number((summaryCounts.delivered / wallClockHours).toFixed(2))
          : null,
      merged_per_hour:
        wallClockHours !== null && wallClockHours > 0
          ? Number((summaryCounts.merged / wallClockHours).toFixed(2))
          : null,
    },
    cost_and_latency: summarizeCostAndLatency(metricRecords),
    spec_sync_freshness: buildSpecSyncFreshness(freshnessRow, latencyRows, generatedMs),
    items,
  }
}

/** 在 `keel_control` 只读事务下按固定原单清单执行交付对账。 */
export async function reconcileOriginalIssueManifest(
  manifest: OriginalIssueManifestInput,
  options: { readonly now?: () => string } = {},
): Promise<OriginalIssueManifestReport> {
  return asRole('keel_control', (c) =>
    reconcileOriginalIssueManifestWithQuery(
      async (sql, params) => (await c.query<Record<string, unknown>>(sql, [...params])).rows,
      manifest,
      options,
    ),
  )
}

function pct(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`
}

export function formatOriginalIssueManifestText(report: OriginalIssueManifestReport): string {
  const s = report.summary
  const c = report.cost_and_latency
  const tp = report.throughput
  const sf = report.spec_sync_freshness
  return [
    `original_issue_manifest (${report.generated_at}, total=${report.manifest_total}, dup_ignored=${report.duplicate_manifest_entries_ignored}):`,
    `  delivered: ${s.delivered}/${report.manifest_total} (${pct(s.delivery_rate)}) [merged=${s.delivered_by_target.merged} pr_ready=${s.delivered_by_target.pr_ready} branch_ready=${s.delivered_by_target.branch_ready}] unattended=${s.unattended_delivered}/${report.manifest_total} (${pct(s.unattended_delivery_rate)})`,
    `  funnel: not_ingested=${s.not_ingested} queued=${s.queued_capacity} blocked=${s.blocked_dependency} filtered=${s.filtered_out} in_progress=${s.in_progress} waiting_human=${s.waiting_human} paused=${s.paused} failed=${s.failed} cancelled=${s.cancelled}`,
    `  integrity: evidence_gaps=${s.evidence_gaps} spec_sync_incomplete=${s.spec_sync_incomplete}`,
    `  spec_freshness: active=${sf.active_tracked_workflows} oldest_unverified=${sf.oldest_unverified_at ?? 'n/a'} oldest_age_ms=${sf.oldest_unverified_age_ms ?? 'n/a'} changes_applied=${sf.spec_changes_applied} apply_p50_ms=${sf.spec_change_apply_p50_ms ?? 'n/a'} apply_p99_ms=${sf.spec_change_apply_p99_ms ?? 'n/a'}`,
    `  throughput: wall_hours=${tp.wall_clock_hours ?? 'n/a'} delivered_per_hour=${tp.delivered_per_hour ?? 'n/a'} merged_per_hour=${tp.merged_per_hour ?? 'n/a'}`,
    `  cost_and_latency: total_usd=${c.total_cost_usd === null ? 'unknown' : c.total_cost_usd.toFixed(4)} avg_delivered_usd=${c.avg_cost_per_delivered_usd === null ? 'unknown' : c.avg_cost_per_delivered_usd.toFixed(4)} missing_rate=${pct(c.cost_missing_rate)} p50_ms=${c.median_duration_ms ?? 'n/a'} p95_ms=${c.p95_duration_ms ?? 'n/a'} p99_ms=${c.p99_duration_ms ?? 'n/a'} max_wait_ms=${c.max_wait_ms ?? 'n/a'}`,
  ].join('\n')
}

export function formatOriginalIssueManifestMarkdown(report: OriginalIssueManifestReport): string {
  const s = report.summary
  const c = report.cost_and_latency
  const tp = report.throughput
  const sf = report.spec_sync_freshness
  return [
    '# Keel 原始 Issue 交付对账报告',
    '',
    `- 清单原单总数（去重后）：**${report.manifest_total}**（忽略重复条目：${report.duplicate_manifest_entries_ignored}）`,
    `- 批次开始时间：\`${report.batch_started_at ?? '未指定'}\``,
    `- 生成时间：\`${report.generated_at}\``,
    '',
    '## 原单交付达成',
    '',
    `- 有效交付：**${s.delivered}/${report.manifest_total}**（${pct(s.delivery_rate)}）`,
    `- 分目标拆解：merged=${s.delivered_by_target.merged} · pr_ready=${s.delivered_by_target.pr_ready} · branch_ready=${s.delivered_by_target.branch_ready}`,
    `- 无人介入交付：**${s.unattended_delivered}/${report.manifest_total}**（${pct(s.unattended_delivery_rate)}）`,
    `- 漏斗状态：not_ingested=${s.not_ingested} · queued=${s.queued_capacity} · blocked=${s.blocked_dependency} · filtered=${s.filtered_out} · in_progress=${s.in_progress} · waiting_human=${s.waiting_human} · paused=${s.paused} · failed=${s.failed} · cancelled=${s.cancelled}`,
    `- 完整性告警：evidence_gaps=${s.evidence_gaps} · spec_sync_incomplete=${s.spec_sync_incomplete}`,
    `- 需求新鲜度：活跃追踪 ${sf.active_tracked_workflows} 单 · 最老未核对 \`${sf.oldest_unverified_at ?? 'n/a'}\`（${sf.oldest_unverified_age_ms ?? 'n/a'}ms）· 变更生效 ${sf.spec_changes_applied} 次（P50=${sf.spec_change_apply_p50_ms ?? 'n/a'}ms · P99=${sf.spec_change_apply_p99_ms ?? 'n/a'}ms）`,
    '',
    '## 吞吐、成本与尾部耗时',
    '',
    `- 墙钟吞吐：${tp.delivered_per_hour ?? 'n/a'} 单/小时（merged=${tp.merged_per_hour ?? 'n/a'} 单/小时，墙钟 ${tp.wall_clock_hours ?? 'n/a'} 小时）`,
    `- 成本：总计 ${c.total_cost_usd === null ? '未知' : `$${c.total_cost_usd.toFixed(4)}`} · 单均 ${c.avg_cost_per_delivered_usd === null ? '未知' : `$${c.avg_cost_per_delivered_usd.toFixed(4)}`} · 成本缺失率 ${pct(c.cost_missing_rate)}（有成本 ${c.issues_with_cost} / 缺成本 ${c.issues_missing_cost}）`,
    `- 耗时（ms）：P50=${c.median_duration_ms ?? 'n/a'} · P95=${c.p95_duration_ms ?? 'n/a'} · P99=${c.p99_duration_ms ?? 'n/a'} · 最久等待=${c.max_wait_ms ?? 'n/a'}`,
  ].join('\n')
}
