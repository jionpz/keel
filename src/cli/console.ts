/**
 * keel console —— 受口令保护的 Web 控制台。
 *
 * 定位（docs/01-overview.md）：UI 是 Fact Plane 的**消费者**，不是被验证的东西。
 * 因此本文件：
 *   - 读路径只有 SELECT，以 `keel_control` 角色访问；
 *   - 人工闸门与托管驾驶控制走 `POST /api/tickets/:id/decision|control|pr-decision`，
 *     与 CLI 共用决策与控制事务，不在这里复制任何状态机逻辑；
 *   - **鉴权**：除 `/login`、`POST /api/login`、`/healthz` 外，所有路由先过会话闸门。
 *     会话是进程内存态（HttpOnly + SameSite=Strict Cookie），重启即失效；
 *   - **写端点**在会话之外仍要求：Host 合法（绑回环时必须回环）、Origin 与 Host
 *     同源（浏览器带时）、`Content-Type: application/json`、`X-Keel-Console`
 *     等于本次进程随机令牌。这条防线不因登录而取消。
 *
 * 用法：
 *   pnpm run console                                     # 默认 http://127.0.0.1:4321
 *   KEEL_CONSOLE_PASSWORD=… pnpm run console             # 固定口令
 *   KEEL_CONSOLE_HOST=0.0.0.0 KEEL_CONSOLE_PASSWORD=… pnpm run console   # 对外监听
 */

import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { ManagedTicketDecisionRunner } from '../contracts/managed.js'
import { queryRepoQueueStatusWithQuery } from '../control/intake-visibility.js'
import { evaluateAutonomyMetricsWithQuery } from '../control/managed/autonomy-metrics.js'
import { reconcileManagedPullRequest } from '../control/managed/check-reconcile.js'
import {
  answerCheckReobservation,
  reobserveClearedPrConflict,
  requestCheckReobservation,
} from '../control/managed/check-recovery.js'
import {
  type AnswerDecisionScopeOptions,
  answerManagedTicketDecision,
  CHECK_REOBSERVATION_CATEGORY,
  type DecisionAnswerScopeMode,
  overrideManagedTicketDecision,
  revokeProjectDecision,
} from '../control/managed/decision-store.js'
import { queryOwnerDecisionCards } from '../control/managed/owner-decision-card.js'
import {
  type ManagedPrDecisionKind,
  resolveManagedPrDecision,
} from '../control/managed/pr-decision-control.js'
import { reconcileManagedTicketPrReality } from '../control/managed/pr-reality-reconciler.js'
import { syncWaitingHumanPrState } from '../control/managed/pr-waiting-human-sync.js'
import { queryProjectDecisionDetails } from '../control/managed/project-decision-query.js'
import {
  type CollectAutonomyReadinessOptions,
  collectAutonomyReadinessWithQuery,
} from '../control/managed/readiness-preflight.js'
import {
  applyManagedRecovery,
  diagnoseManagedRecovery,
} from '../control/managed/recovery-diagnosis.js'
import {
  MANAGED_TICKET_STAGES,
  MANAGED_TICKET_STATUSES,
  MANAGED_TICKET_TERMINAL_STATUSES,
  MANAGED_TICKET_TRANSITIONS,
  MANAGED_WORKFLOW_STATUSES,
  MANAGED_WORKFLOW_TERMINAL_STATUSES,
  MANAGED_WORKFLOW_TRANSITIONS,
} from '../control/managed/state-machine.js'
import { runningConsoleEvidenceJoin } from '../control/managed/supervisor-scanner.js'
import { tickTianwenSupervisor } from '../control/managed/tianwen-supervisor.js'
import {
  cancelManagedTicket,
  pauseManagedTicket,
  resumeManagedTicket,
} from '../control/managed/ticket-control.js'
import { retryManagedWorkflow } from '../control/managed/workflow-runtime.js'
import {
  asRole,
  closePool,
  redactedConnectionString,
  verifyConfiguredKeelDatabase,
} from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { resolveGitHubToken } from '../fact/github-auth.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { MANAGED_STAGE_LABELS, MANAGED_STATUS_LABELS } from '../shared/human-labels.js'
import {
  createRawLogStore,
  type RawLogStore,
  type RawLogStreamName,
} from '../shared/raw-log-store.js'
import { redactError } from '../shared/redact.js'
import { parseReviewReworkConfig } from '../shared/review-config.js'
import { readRuntimeIdentity, readRuntimeVersion } from '../shared/runtime-version.js'
import { parseArgs } from './argv.js'
import { type AuthOptions, ConsoleAuth, resolveConsoleAuth } from './console-auth.js'
import { readConsoleAsset, renderConsoleIndexHtml, resolveConsoleWebDir } from './console-page.js'
import {
  projectTicketViewModel,
  projectWorkflowFallbackViewModel,
  projectWorkItems,
} from './console-projection.js'
import { EVENT_LABELS } from './console-projection-timeline.js'
import type {
  TicketDetailInput,
  WorkflowDetailInput,
  WorkflowNodeSummary,
  WorkflowRecord,
} from './console-projection-types.js'
import { collectDoctorReport, type DoctorDeps, type DoctorReport } from './doctor.js'
import { resolveHarness } from './harness-options.js'
import { resolveGitHubPrGateways } from './pr-gateways.js'
import { resolveSupervisorRuntimeConfig } from './supervisor-runtime.js'

const DEFAULT_PORT = 4321
const DEFAULT_HOST = '127.0.0.1'
/** 只用来解析相对 URL；与监听地址无关。 */
const URL_BASE = 'http://127.0.0.1'

/** 列表与详情共用节点读模型；ticket、决策、PR 检查与网关状态一次到位。 */
const runningModelEventJoin = `LEFT JOIN LATERAL (
    SELECT e.payload FROM managed_ticket_event e
    JOIN managed_ticket_stage ms ON ms.task_id=t.id AND ms.status='RUNNING' AND e.payload->>'stageId'=ms.id::text
    WHERE t.status='RUNNING' AND e.task_id=t.id AND e.type='ManagedTicketProgress' AND e.payload ? 'modelCall'
    ORDER BY e.seq DESC LIMIT 1
  ) mc ON true`
const WORKFLOW_NODE_SELECT = `
  SELECT n.*, t.status AS ticket_status, t.current_stage,
         t.completion_target AS ticket_completion_target,
         t.attempts AS ticket_attempts, t.max_attempts AS ticket_max_attempts,
         (ct.id IS NOT NULL) AS has_bound_pr,
         ct.id AS check_target_id, ct.head_sha AS check_head_sha,
         ct.pr_number, ct.pr_url, ct.status AS check_status,
         ct.failure_kind AS check_failure_kind,
         ct.reobserve_deadline_at AS check_reobserve_deadline_at,
         ct.last_error AS check_last_error,
         EXISTS (
           SELECT 1 FROM managed_decision_request dr
           WHERE dr.task_id = t.id
             AND dr.action_category = 'check_reobservation'
             AND dr.status IN ('RESOLVED', 'SUPERSEDED', 'CANCELLED')
             AND (
               NOT (dr.impact ? 'affected_resources')
               OR COALESCE(dr.impact->'affected_resources', '[]'::jsonb) @> to_jsonb(ARRAY['check-target:' || ct.id::text])
             )
         ) AS check_reobserve_settled,
         ao.outbox_status, ao.outbox_action,
         t.last_error AS ticket_error, d.status AS decision_status,
         t.pending_decision_id, t.pending_decision_revision,
         d.question AS decision_question, d.action_category AS decision_category,
         COALESCE(s.run_count, 0)::int AS run_count,
         s.stage AS latest_stage, s.status AS stage_status,
         s.attempt AS stage_attempt, s.error AS stage_error,
         s.started_at AS stage_started_at, s.ended_at AS stage_ended_at,
         p.payload->>'observedAt' AS last_progress_at,
         ls.last_progress AS control_last_progress_at, ls.last_heartbeat AS control_heartbeat_at,
         ls.local_verification_deadline_at AS control_local_verification_deadline_at,
         (t.lease_token IS NOT NULL) AS control_has_lease, t.lease_until AS control_lease_until,
         ls.outbox_preempts AS control_outbox_preempts, mc.payload AS control_model_event,
         GREATEST(le.occurred_at, ne.occurred_at) AS status_updated_at,
         s.reported_tokens, COALESCE(s.token_usage_partial, false) AS token_usage_partial,
         CASE WHEN ne.occurred_at IS NOT NULL AND (le.occurred_at IS NULL OR ne.occurred_at > le.occurred_at)
              THEN ne.type ELSE le.type END AS last_status_event,
         GREATEST(n.updated_at, t.updated_at, d.updated_at, ct.updated_at,
                  ao.outbox_updated_at, s.started_at, s.ended_at, p.occurred_at) AS activity_at
  FROM managed_workflow_node n
  LEFT JOIN managed_ticket_task t ON t.id = n.ticket_task_id
  ${runningConsoleEvidenceJoin}
  ${runningModelEventJoin}
  LEFT JOIN managed_decision_request d
    ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision
  LEFT JOIN LATERAL (
    SELECT id, head_sha, pr_number, pr_url, status, failure_kind, reobserve_deadline_at, last_error, updated_at
    FROM managed_check_target
    WHERE task_id = t.id
    ORDER BY updated_at DESC
    LIMIT 1
  ) ct ON true
  LEFT JOIN LATERAL (
    SELECT o.status AS outbox_status, i.action AS outbox_action, o.updated_at AS outbox_updated_at
    FROM managed_action_intent i
    JOIN managed_action_outbox o ON o.action_intent_id = i.id
    WHERE i.task_id = t.id
    ORDER BY i.created_at DESC
    LIMIT 1
  ) ao ON true
  LEFT JOIN LATERAL (
    SELECT count(*) OVER () AS run_count, id, stage, status, attempt, error, started_at, ended_at,
           sum(reported_token_count) OVER () AS reported_tokens,
           bool_or(usage_incomplete AND status <> 'REUSED') OVER () AS token_usage_partial
    FROM (
      SELECT id, stage, status, attempt, error, started_at, ended_at,
             CASE WHEN status <> 'REUSED' AND (tokens_in IS NOT NULL OR tokens_out IS NOT NULL)
                  THEN COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0)
             END AS reported_token_count,
             (tokens_in IS NULL OR tokens_out IS NULL) AS usage_incomplete
      FROM (
        SELECT id, stage, status, attempt, error, started_at, ended_at,
               CASE WHEN jsonb_typeof(usage->'tokens_in') = 'number'
                    THEN CASE WHEN (usage->>'tokens_in')::numeric >= 0 THEN (usage->>'tokens_in')::numeric END
               END AS tokens_in,
               CASE WHEN jsonb_typeof(usage->'tokens_out') = 'number'
                    THEN CASE WHEN (usage->>'tokens_out')::numeric >= 0 THEN (usage->>'tokens_out')::numeric END
               END AS tokens_out
        FROM managed_ticket_stage WHERE task_id = t.id
      ) measured
    ) usage_by_stage
    ORDER BY started_at DESC, attempt DESC, id
    LIMIT 1
  ) s ON true
  LEFT JOIN LATERAL (
    SELECT payload, occurred_at
    FROM managed_ticket_event
    WHERE task_id = t.id AND type = 'ManagedTicketProgress'
      AND t.status = 'RUNNING' AND s.status = 'RUNNING' AND s.stage = t.current_stage
      AND payload->>'stageId' = s.id::text
    ORDER BY seq DESC
    LIMIT 1
  ) p ON true
  LEFT JOIN LATERAL (
    SELECT type, occurred_at
    FROM managed_ticket_event
    WHERE task_id = t.id AND type IN (
      'ManagedTicketBound', 'ManagedTicketAttemptStarted', 'ManagedTicketStageStarted',
      'ManagedTicketDecisionRequested', 'ManagedTicketDecisionAnswered', 'ManagedTicketPaused',
      'ManagedTicketCancelled', 'ManagedTicketResumed', 'ManagedTicketCompleted',
      'ManagedChecksStarted', 'ManagedChecksPassed', 'ManagedChecksFailed',
      'ManagedActionSucceeded', 'ManagedMergeQueued', 'ManagedMergeSucceeded', 'ManagedMergeReconciledSuccess',
      'ManagedTicketExternalMergeSettled', 'ManagedTicketReworkRequested'
    )
    ORDER BY seq DESC
    LIMIT 1
  ) le ON true
  LEFT JOIN LATERAL (
    SELECT type, occurred_at FROM managed_workflow_event
    WHERE workflow_id = n.workflow_id AND payload->>'nodeId' = n.id::text
      AND (type IN ('ManagedWorkflowNodeArchived', 'ManagedWorkflowNodeMaterialized')
        OR (type = 'ManagedWorkflowNodeUpdated' AND payload ? 'to'
          AND payload->>'from' IS DISTINCT FROM payload->>'to'))
    ORDER BY seq DESC LIMIT 1
  ) ne ON true`
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 术语的人话层：托管状态、阶段与事件的短中文名（来自 src/shared/human-labels.ts 单一事实源）。
 * UI 通过 `/api/meta` 消费。
 */
const MANAGED_EVENT_LABELS: Record<string, string> = {
  ...EVENT_LABELS,
  RuntimeUpgradeRequested: '运行时升级已入队',
  RuntimeUpgradePreflightPassed: '运行时升级预检通过',
  RuntimeUpgradePreflightFailed: '运行时升级预检失败',
  RuntimeUpgradeDrained: '运行时旧实例排空完成',
  RuntimeUpgradeApplied: '运行时新发行版已切换',
  RuntimeUpgradeVerified: '运行时新发行版探针与指纹验证通过',
  RuntimeUpgradeRollbackStarted: '运行时升级异常触发自动回滚',
  RuntimeUpgradeRolledBack: '运行时已回滚至上个已验证版本',
  RuntimeUpgradeUncertain: '运行时升级中断进入不确定态待对账',
}

/**
 * 概览统计：近 14 天按天聚合 + 全量累计（managed 口径，只读聚合）。
 *
 *  - 执行轮次 = managed_ticket_stage.started_at 落在当天的阶段执行（SUCCEEDED / REUSED 计成功，FAILED / MUST_STOP 计失败）；
 *  - 独立交付单 = 根工作流（同仓同原单合计一单）或独立 ticket 首次有目标达成证据；
 *  - 旧 ticket 状态统计 = managed_ticket_task.updated_at 落在当天且到达交付终态（DONE / MERGED，或 completion_target = 'pr_ready' 下的 PR_READY）；
 *  - 问题闭环 = managed_workflow 当天完成且挂有 external_issue 的去重数量；
 *  - 成本 = managed_ticket_stage.usage->>'cost_usd' 合法数值之和（unavailable 记 0，不臆造）。
 * 日期边界用数据库会话时区的 00:00，不做二次换算。
 */
const STATS_DAYS_SQL = `
  WITH days AS (
    SELECT generate_series(date_trunc('day', now()) - interval '13 days',
                           date_trunc('day', now()), interval '1 day') AS day
  ), completed_work AS (
    SELECT min(e.occurred_at) AS completed_at
    FROM managed_workflow w
    JOIN managed_workflow_event e ON e.workflow_id=w.id
      AND e.type='ManagedWorkflowStatusChanged' AND e.payload->>'to'='DONE'
    WHERE NOT EXISTS (
      SELECT 1 FROM managed_workflow_event b WHERE b.workflow_id=w.id
        AND b.type='ManagedWorkflowBound' AND b.payload->>'parentWorkflowId' IS NOT NULL
    )
    GROUP BY w.repo_id, w.external_issue, CASE WHEN w.external_issue IS NULL THEN w.id END
    UNION ALL
    SELECT min(e.occurred_at) AS completed_at
    FROM managed_ticket_task t
    JOIN managed_ticket_event e ON e.task_id=t.id
    WHERE NOT EXISTS (SELECT 1 FROM managed_workflow_node n WHERE n.ticket_task_id=t.id)
      AND (
        (t.completion_target='branch_ready' AND e.type='ManagedTicketCompleted'
          AND e.payload->>'stage'='land')
        OR (t.completion_target='pr_ready' AND e.type='ManagedChecksPassed')
        OR (t.completion_target='merged' AND (
          (e.type IN ('ManagedMergeSucceeded','ManagedMergeReconciledSuccess') AND NOT EXISTS (
            SELECT 1 FROM managed_ticket_event held WHERE held.task_id=e.task_id
              AND held.type='ManagedActionSucceededWhileControlled'
              AND held.payload->>'outboxId'=e.payload->>'outboxId'
          ))
          OR (e.type='ManagedSupervisorDeterministicRecovery'
            AND e.payload->>'action' IN ('settle_same_head_merged','sync_merged'))
        ))
      )
    GROUP BY t.id
  ), completed_days AS (
    SELECT date_trunc('day', completed_at) AS day, count(*) AS done FROM completed_work
    WHERE completed_at >= (SELECT min(day) FROM days) AND completed_at <= now()
    GROUP BY 1
  )
  SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
         current_setting('TimeZone') AS time_zone,
         COALESCE(c.done, 0)::int AS work_completed,
         COALESCE(r.runs, 0)::int AS runs,
         COALESCE(r.ok, 0)::int AS runs_ok,
         COALESCE(r.failed, 0)::int AS runs_failed,
         COALESCE(r.cost, 0)::text AS cost_usd,
         (COALESCE(r.has_unobservable_cost, false) AND NOT COALESCE(r.has_observable_cost, false)) AS cost_unknown,
         COALESCE(r.has_unobservable_cost, false) AS has_unobservable_cost,
         COALESCE(t.done, 0)::int AS tasks_done,
         COALESCE(t.failed, 0)::int AS tasks_failed,
         COALESCE(f.solved, 0)::int AS issues_solved
  FROM days d
  LEFT JOIN completed_days c ON c.day=d.day
  LEFT JOIN LATERAL (
    SELECT count(*) AS runs,
           count(*) FILTER (WHERE status IN ('SUCCEEDED', 'REUSED')) AS ok,
           count(*) FILTER (WHERE status IN ('FAILED', 'MUST_STOP')) AS failed,
           SUM(CASE WHEN usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                     AND COALESCE(usage->>'cost_basis', '') <> 'unavailable'
                    THEN (usage->>'cost_usd')::numeric ELSE 0 END) AS cost,
           bool_or(usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                   AND COALESCE(usage->>'cost_basis', '') <> 'unavailable') AS has_observable_cost,
           bool_or(
             status IN ('SUCCEEDED', 'FAILED', 'MUST_STOP')
             AND (
               usage IS NULL
               OR usage->>'cost_basis' = 'unavailable'
               OR NOT (
                 COALESCE(usage, '{}'::jsonb) ? 'cost_usd'
                 AND usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
               )
             )
             AND NOT (
               status = 'FAILED'
               AND COALESCE(error, '') IN ('HARNESS_UNAVAILABLE', 'owner lease expired')
               AND (usage IS NULL OR usage = '{}'::jsonb OR usage->>'tokens_in' IS NULL)
             )
           ) AS has_unobservable_cost
    FROM managed_ticket_stage
    WHERE started_at >= d.day AND started_at < d.day + interval '1 day'
  ) r ON true
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (
             WHERE status IN ('DONE', 'MERGED')
                OR (status = 'PR_READY' AND completion_target = 'pr_ready')
           ) AS done,
           count(*) FILTER (WHERE status IN ('FAILED', 'CANCELLED')) AS failed
    FROM managed_ticket_task
    WHERE updated_at >= d.day AND updated_at < d.day + interval '1 day'
  ) t ON true
  LEFT JOIN LATERAL (
    SELECT count(DISTINCT external_issue) AS solved
    FROM managed_workflow
    WHERE status = 'DONE' AND external_issue IS NOT NULL
      AND updated_at >= d.day AND updated_at < d.day + interval '1 day'
  ) f ON true
  ORDER BY d.day`

const STATS_TOTALS_SQL = `
  SELECT (SELECT count(*) FROM managed_ticket_task)::int AS tasks,
         (SELECT count(*) FROM managed_ticket_task
           WHERE status IN ('DONE', 'MERGED')
              OR (status = 'PR_READY' AND completion_target = 'pr_ready'))::int AS tasks_done,
         (SELECT count(*) FROM managed_ticket_stage)::int AS runs,
         COALESCE(s.cost, 0)::text AS cost_usd,
         (COALESCE(s.has_unobservable_cost, false) AND NOT COALESCE(s.has_observable_cost, false)) AS cost_unknown,
         COALESCE(s.has_unobservable_cost, false) AS has_unobservable_cost
  FROM (
    SELECT SUM(CASE WHEN usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                     AND COALESCE(usage->>'cost_basis', '') <> 'unavailable'
                    THEN (usage->>'cost_usd')::numeric ELSE 0 END) AS cost,
           bool_or(usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
                   AND COALESCE(usage->>'cost_basis', '') <> 'unavailable') AS has_observable_cost,
           bool_or(
             status IN ('SUCCEEDED', 'FAILED', 'MUST_STOP')
             AND (
               usage IS NULL
               OR usage->>'cost_basis' = 'unavailable'
               OR NOT (
                 COALESCE(usage, '{}'::jsonb) ? 'cost_usd'
                 AND usage->>'cost_usd' ~ '^-?[0-9]+(\\.[0-9]+)?$'
               )
             )
             AND NOT (
               status = 'FAILED'
               AND COALESCE(error, '') IN ('HARNESS_UNAVAILABLE', 'owner lease expired')
               AND (usage IS NULL OR usage = '{}'::jsonb OR usage->>'tokens_in' IS NULL)
             )
           ) AS has_unobservable_cost
    FROM managed_ticket_stage
  ) s`

/** 全量任务实时状态漏斗：支撑千级任务驾驶舱一眼掌握在途分布。 */
const STATS_FUNNEL_SQL = `
  SELECT count(*) FILTER (WHERE t.status IN ('PENDING', 'READY'))::int AS queued,
         count(*) FILTER (
           WHERE t.status IN ('RUNNING', 'WAITING_GATEWAY')
              OR (t.status = 'WAITING_HUMAN' AND d.status IN ('PROCESSING', 'OPEN'))
         )::int AS running,
         count(*) FILTER (
           WHERE t.status = 'WAITING_HUMAN'
             AND COALESCE(d.status, '') NOT IN ('PROCESSING', 'OPEN')
         )::int AS waiting_human,
         count(*) FILTER (
           WHERE t.status IN ('PR_OPENED', 'CHECKING', 'MERGING')
              OR (t.status = 'PR_READY' AND t.completion_target <> 'pr_ready')
         )::int AS pr_checking,
         count(*) FILTER (
           WHERE t.status IN ('DONE', 'MERGED')
              OR (t.status = 'PR_READY' AND t.completion_target = 'pr_ready')
         )::int AS completed,
         count(*) FILTER (WHERE t.status IN ('FAILED', 'PR_CHECKS_FAILED', 'CANCELLED', 'PAUSED'))::int AS failed,
         count(*) FILTER (WHERE t.status IN ('CANCELLED', 'PAUSED'))::int AS stopped
  FROM public.managed_ticket_task t
  LEFT JOIN public.managed_decision_request d
    ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision`

/** 7×24 守护进程心跳快照（超过 30 秒未刷新记为 stale）。 */
const WORKER_HEALTH_SQL = `
  SELECT name, status, reason_code, detail, last_seen_at, last_error,
         started_at, last_success_at, pid,
         (now() - last_seen_at > interval '30 seconds') AS stale
  FROM public.worker_health
  ORDER BY name`

/** 轻量全局水位探针：用于 GET /api/workflows?since=<watermark> O(1) 增量短路（过滤纯心跳避免频繁失效）。 */
const WORKFLOWS_WATERMARK_SQL = `
  SELECT concat_ws(
    '|',
    (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM public.managed_workflow),
    (SELECT COALESCE(max(seq)::text, '0') FROM public.managed_workflow_event),
    (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM public.managed_ticket_task),
    (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtextextended(id::text || ':' || status || ':' || usage::text, 0))::text, '')
     FROM public.managed_ticket_stage WHERE usage IS NOT NULL AND usage <> '{}'::jsonb),
    (SELECT count(*)::text || ':' || COALESCE(max(seq)::text, '0') || ':' || COALESCE(max(occurred_at)::text, '') FROM public.managed_ticket_event WHERE NOT (type = 'ManagedTicketProgress' AND lower(COALESCE(payload->>'kind', '')) IN ('heartbeat', 'ping', 'keepalive', 'lease_renewed', 'spawn', 'model_stream_meta'))),
    (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM public.managed_decision_request),
    (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM public.managed_check_target),
    (SELECT count(*)::text || ':' || COALESCE(max(updated_at)::text, '') FROM public.managed_action_outbox),
    (SELECT count(*)::text || ':' || COALESCE(max(created_at)::text, '') FROM public.managed_tianwen_proposal),
    (SELECT count(*)::text || ':' || COALESCE(max(created_at)::text, '') || ':' || COALESCE(max(revoked_at)::text, '') || ':' || count(superseded_by)::text FROM public.managed_project_decision),
    (SELECT COALESCE(max(seq)::text, '0') FROM public.managed_decision_change),
    (SELECT count(*)::text || ':' || COALESCE(max(delivered_at)::text, '') || ':' || COALESCE(sum(attempts)::text, '0') FROM public.issue_delivery),
    (SELECT count(*)::text FROM public.repo)
  ) AS watermark`

function computeFallbackWatermark(
  workflows: readonly Row[],
  repos: readonly Row[],
  ownerCards: Awaited<ReturnType<typeof queryOwnerDecisionCards>>,
): string {
  return createHash('sha1')
    .update(JSON.stringify({ workflows, repos, ownerCards }))
    .digest('hex')
    .slice(0, 20)
}

export type Row = Record<string, unknown>
export type QueryFn = (sql: string, params: readonly unknown[]) => Promise<readonly Row[]>

/** 写端点的回复。控制台不解释业务语义，只把控制面结果翻译成 HTTP。 */
export interface ActionReply {
  readonly status: number
  readonly body: unknown
}

/**
 * 人工闸门的写入口。
 *
 * 抽成接口只为测试注入 —— 生产实现直接调用 managed 决策与控制事务，
 * 不在这里复制任何状态机逻辑。
 */
export interface ConsoleActions {
  ticketDecision?(
    ticketTaskId: string,
    requestId: string,
    revision: number,
    optionId: string,
    mode: 'answer' | 'override',
    reason: string | undefined,
    scopeOptions?: AnswerDecisionScopeOptions,
  ): Promise<ActionReply>
  ticketControl?(
    ticketTaskId: string,
    action: 'pause' | 'resume' | 'cancel',
    reason: string | undefined,
    options?: {
      readonly resumeMode?: 'default' | 'adopt-commit' | 'reset-worktree' | 'reverify'
    },
  ): Promise<ActionReply>
  prDecision?(
    ticketTaskId: string,
    input: {
      readonly decision: ManagedPrDecisionKind
      readonly headSha: string
      readonly feedback?: string
      readonly reason?: string
    },
  ): Promise<ActionReply>
  reconcilePr?(ticketTaskId: string): Promise<ActionReply>
  reobserveChecks?(
    ticketTaskId: string,
    target?: { readonly targetId?: string; readonly headSha?: string },
  ): Promise<ActionReply>
  ticketRecover?(ticketTaskId: string, input?: { readonly dryRun?: boolean }): Promise<ActionReply>
  superviseTicket?(ticketTaskId: string): Promise<ActionReply>
  workflowRetry?(workflowId: string, nodeKey?: string): Promise<ActionReply>
}

export interface ConsoleDeps {
  readonly query: QueryFn
  /** 省略时用真实 decide / answer（会连库、会建分支） */
  readonly act?: ConsoleActions
  /** 页面令牌。省略时每次进程启动随机生成；测试注入固定值。 */
  readonly token?: string
  /**
   * 登录口令。**必填**：不存在「无鉴权」的默认路径，测试也必须显式给口令。
   * 其余选项（会话时长、限流窗口、时钟）见 `console-auth.ts`。
   */
  readonly auth: AuthOptions
  /** 测试或单 daemon 嵌入时直接注入既有 ConsoleAuth 实例。 */
  readonly authInstance?: ConsoleAuth
  /** 独立分段原始日志存储（用于 `GET /api/logs/stream`）。 */
  readonly rawLogStore?: RawLogStore
  /** `/api/stats` 中 `evaluateAutonomyMetricsWithQuery` 的内存缓存窗口（毫秒，默认 15000；0 关闭）。 */
  readonly autonomyCacheTtlMs?: number
  /** 实际监听地址。决定写端点是否强制 Host 回环；默认 127.0.0.1。 */
  readonly boundHost?: string
  /** 经 HTTPS 反代时给会话 Cookie 加 Secure。 */
  readonly secureCookie?: boolean
  /** Vite 构建产物目录；省略时自动解析 `dist/console-web`。 */
  readonly webDir?: string
  /** Harness 与环境诊断探针；省略时带 15s 内存缓存调用 `collectDoctorReport`。 */
  readonly doctor?: (refresh?: boolean) => Promise<DoctorReport>
  /** `/api/readiness` 可选只读依赖注入（与 CLI 共用同一控制面计算路径）。 */
  readonly readinessOptions?: CollectAutonomyReadinessOptions
}

/** 以 keel_control 角色执行只读查询 —— 与 CLI 共用同一套连接与角色解析。 */
const controlQuery: QueryFn = async (sql, params) =>
  asRole('keel_control', async (c) => (await c.query(sql, params as unknown[])).rows)

/** 错误码 → HTTP 状态。没列出的按 400 处理，绝不把业务失败伪装成 200。 */
const ACTION_STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_EVIDENCE: 409,
  WORKSPACE_ERROR: 409,
  PERMISSION_DENIED: 403,
  SCHEMA_VIOLATION: 400,
  CAPABILITY_UNSUPPORTED: 400,
  CONFIG_INVALID: 400,
}

const CHECK_TARGET_RESOURCE_RE =
  /^check-target:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

interface ResolvedCheckTargetContext {
  readonly id: string
  readonly headSha: string
  readonly status: string
  readonly taskStatus: string
  readonly failureKind: string | null
  readonly reobserveDeadlineAt: string | null
  readonly remoteUrl: string
}

async function resolveTicketRemoteUrl(ticketTaskId: string): Promise<string | undefined> {
  const res = await asRole('keel_control', (c) =>
    c.query<{ remote_url: string }>(
      `SELECT r.remote_url
       FROM managed_ticket_task t
       JOIN repo r ON r.id = t.repo_id
       WHERE t.id = $1`,
      [ticketTaskId],
    ),
  )
  return res.rows[0]?.remote_url
}

async function resolveTicketCheckTargetContext(
  ticketTaskId: string,
  impact?: unknown,
): Promise<ResolvedCheckTargetContext | undefined> {
  if (typeof impact === 'object' && impact !== null && !Array.isArray(impact)) {
    const resources = (impact as { affected_resources?: unknown }).affected_resources
    if (Array.isArray(resources)) {
      for (const entry of resources) {
        if (typeof entry !== 'string') continue
        const match = CHECK_TARGET_RESOURCE_RE.exec(entry.trim())
        if (match?.[1]) {
          const bound = await asRole('keel_control', (c) =>
            c.query<{
              id: string
              head_sha: string
              status: string
              task_status: string
              failure_kind: string | null
              reobserve_deadline_at: string | null
              remote_url: string
            }>(
              `SELECT ct.id, ct.head_sha, ct.status, t.status AS task_status, ct.failure_kind,
                      ct.reobserve_deadline_at::text, ct.remote_url
               FROM managed_check_target ct
               JOIN managed_ticket_task t ON t.id = ct.task_id
               WHERE ct.id=$1 AND ct.task_id=$2`,
              [match[1], ticketTaskId],
            ),
          )
          const row = bound.rows[0]
          if (row !== undefined) {
            return {
              id: row.id,
              headSha: row.head_sha,
              status: row.status,
              taskStatus: row.task_status,
              failureKind: row.failure_kind,
              reobserveDeadlineAt: row.reobserve_deadline_at,
              remoteUrl: row.remote_url,
            }
          }
        }
      }
    }
  }
  const latest = await asRole('keel_control', (c) =>
    c.query<{
      id: string
      head_sha: string
      status: string
      task_status: string
      failure_kind: string | null
      reobserve_deadline_at: string | null
      remote_url: string
    }>(
      `SELECT ct.id, ct.head_sha, ct.status, t.status AS task_status, ct.failure_kind,
              ct.reobserve_deadline_at::text, ct.remote_url
       FROM managed_check_target ct
       JOIN managed_ticket_task t ON t.id = ct.task_id
       WHERE ct.task_id=$1
       ORDER BY ct.created_at DESC, ct.id DESC
       LIMIT 1`,
      [ticketTaskId],
    ),
  )
  const row = latest.rows[0]
  if (row === undefined) return undefined
  return {
    id: row.id,
    headSha: row.head_sha,
    status: row.status,
    taskStatus: row.task_status,
    failureKind: row.failure_kind,
    reobserveDeadlineAt: row.reobserve_deadline_at,
    remoteUrl: row.remote_url,
  }
}

const defaultActions: ConsoleActions = {
  async ticketDecision(ticketTaskId, requestId, revision, optionId, mode, reason, scopeOptions) {
    const ownerCheck = await asRole('keel_control', async (c) =>
      c.query<{
        managed_ticket_task_id: string | null
        action_category: string
        impact: unknown
      }>(
        `SELECT managed_ticket_task_id, action_category, impact
         FROM managed_decision_request WHERE id=$1 AND revision=$2`,
        [requestId, revision],
      ),
    )
    const row = ownerCheck.rows[0]
    if (row === undefined) {
      return {
        status: 404,
        body: { ok: false, kind: 'NOT_FOUND', error: '找不到 decision request' },
      }
    }
    if (row.managed_ticket_task_id !== ticketTaskId) {
      return {
        status: 409,
        body: { ok: false, kind: 'CONFLICT', error: '该决策请求不属于当前 ticket' },
      }
    }
    const now = new Date().toISOString()
    if (mode === 'answer' && row.action_category === CHECK_REOBSERVATION_CATEGORY) {
      if (optionId !== 'option-1' && optionId !== 'option-2') {
        return {
          status: 400,
          body: { ok: false, kind: 'SCHEMA_VIOLATION', error: 'check 恢复选项不合法' },
        }
      }
      const targetCtx = await resolveTicketCheckTargetContext(ticketTaskId, row.impact)
      if (targetCtx === undefined) {
        return {
          status: 404,
          body: { ok: false, kind: 'NOT_FOUND', error: '找不到关联的 PR 检查目标' },
        }
      }
      const gateways = await resolveGitHubPrGateways(targetCtx.remoteUrl)
      if (optionId === 'option-1' && gateways.pullRequestStates === undefined) {
        return {
          status: 400,
          body: {
            ok: false,
            kind: 'CAPABILITY_UNSUPPORTED',
            error:
              '未检测到 GitHub 凭据（KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login），无法重新观测远端 PR 检查状态',
          },
        }
      }
      const prGateway = gateways.pullRequestStates ?? {
        getPullRequest: () => {
          throw new Error('PR state gateway unavailable')
        },
      }
      const reobserved = await answerCheckReobservation(
        { targetId: targetCtx.id, requestId, revision, optionId },
        prGateway,
      )
      if (!reobserved.ok) {
        return {
          status: ACTION_STATUS[reobserved.error.kind] ?? 400,
          body: { ok: false, kind: reobserved.error.kind, error: reobserved.error.detail },
        }
      }
      return { status: 200, body: { ok: true, ...reobserved.value } }
    }
    const res =
      mode === 'override'
        ? await overrideManagedTicketDecision(
            requestId,
            revision,
            optionId,
            reason ?? '',
            now,
            scopeOptions,
          )
        : await answerManagedTicketDecision(requestId, revision, optionId, now, scopeOptions)
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    const val = res.value
    return {
      status: 200,
      body: {
        ok: true,
        ...val,
        task_status: val.taskStatus,
        applied_scope: val.appliedScope,
        promotion_status: val.promotionStatus,
        ...(val.idempotentReplay === undefined ? {} : { idempotent_replay: val.idempotentReplay }),
        ...(val.promotedDecision === undefined ? {} : { promoted_decision: val.promotedDecision }),
        ...(val.promotionError === undefined ? {} : { promotion_error: val.promotionError }),
        ...(val.recoveryCommand === undefined ? {} : { recovery_command: val.recoveryCommand }),
        ...(val.autoResumedSiblingTaskIds === undefined
          ? {}
          : { auto_resumed_sibling_task_ids: val.autoResumedSiblingTaskIds }),
      },
    }
  },
  async ticketControl(ticketTaskId, action, reason, options) {
    const now = new Date().toISOString()
    const res =
      action === 'pause'
        ? await pauseManagedTicket(ticketTaskId, reason ?? '控制台人工暂停', now)
        : action === 'cancel'
          ? await cancelManagedTicket(ticketTaskId, reason ?? '控制台人工取消', now)
          : await resumeManagedTicket(
              ticketTaskId,
              now,
              options?.resumeMode ? { mode: options.resumeMode } : {},
            )
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    const executingCount =
      'executingOutboxIds' in res.value && Array.isArray(res.value.executingOutboxIds)
        ? res.value.executingOutboxIds.length
        : 0
    const inflightNote =
      executingCount > 0
        ? `（注意：有 ${executingCount} 个远端推送或合并操作已在执行中，无法中途撤回）`
        : ''
    const summary =
      action === 'pause'
        ? `已暂停任务${inflightNote}`
        : action === 'cancel'
          ? `已取消任务${inflightNote}`
          : '已恢复任务，将自动继续执行'
    return { status: 200, body: { ok: true, summary, ...res.value } }
  },
  async prDecision(ticketTaskId, input) {
    const reviewRework = parseReviewReworkConfig(process.env)
    const maxRounds = reviewRework.ok ? reviewRework.value.maxRounds : undefined
    const remoteUrl = await resolveTicketRemoteUrl(ticketTaskId)
    const gateways = await resolveGitHubPrGateways(remoteUrl)
    const res = await resolveManagedPrDecision({
      taskId: ticketTaskId,
      decision: input.decision,
      headSha: input.headSha,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(maxRounds === undefined ? {} : { maxPrReworkRounds: maxRounds }),
      ...gateways,
      now: new Date().toISOString(),
    })
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    const summary =
      res.value.decision === 'adopt_head'
        ? `已采纳 PR #${res.value.prNumber} 最新提交 ${res.value.headSha.slice(0, 8)}，正在重新验证…`
        : undefined
    return {
      status: 200,
      body: { ok: true, ...(summary === undefined ? {} : { summary }), ...res.value },
    }
  },
  async reconcilePr(ticketTaskId) {
    const targetCtx = await resolveTicketCheckTargetContext(ticketTaskId)
    if (targetCtx === undefined) {
      return {
        status: 404,
        body: { ok: false, kind: 'NOT_FOUND', error: '该 ticket 尚未绑定 PR 检查目标' },
      }
    }
    const gateways = await resolveGitHubPrGateways(targetCtx.remoteUrl)
    if (gateways.pullRequestStates === undefined) {
      return {
        status: 400,
        body: {
          ok: false,
          kind: 'CAPABILITY_UNSUPPORTED',
          error:
            '未检测到 GitHub 凭据（KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login），无法核对远端 PR 状态',
        },
      }
    }
    const synced = await syncWaitingHumanPrState({
      taskId: ticketTaskId,
      pullRequestStates: gateways.pullRequestStates,
      ...(gateways.requiredChecks === undefined ? {} : { requiredChecks: gateways.requiredChecks }),
      allowAutoAdopt: false,
      forceRecheck: true,
      now: new Date().toISOString(),
    })
    if (!synced.ok) {
      return {
        status: ACTION_STATUS[synced.error.kind] ?? 400,
        body: { ok: false, kind: synced.error.kind, error: synced.error.detail },
      }
    }
    if (
      synced.value.kind === 'settled_external_merge' ||
      synced.value.kind === 'settled_same_head_checks_ready' ||
      synced.value.kind === 'head_updated_waiting_human'
    ) {
      return {
        status: 200,
        body: { ok: true, summary: synced.value.detail, ...synced.value },
      }
    }
    if (synced.value.kind === 'unchanged') {
      return {
        status: 200,
        body: {
          ok: true,
          summary: `远端 PR #${synced.value.prNumber} 仍开放且 head_sha 未变化（${synced.value.observedHeadSha.slice(0, 8)}）。`,
          ...synced.value,
        },
      }
    }
    if (synced.value.kind === 'noop' && synced.value.reason === 'pr_closed_unmerged') {
      return {
        status: 200,
        body: {
          ok: true,
          summary: '远端 PR 已关闭且未合并。',
          ...synced.value,
        },
      }
    }
    if (synced.value.kind === 'noop' && synced.value.reason === 'not_waiting_human') {
      const reconciledReality = await reconcileManagedTicketPrReality({
        taskId: ticketTaskId,
        pullRequestStates: gateways.pullRequestStates,
        now: new Date().toISOString(),
      })
      if (reconciledReality.ok && reconciledReality.value.outcome === 'settled_external_merge') {
        return {
          status: 200,
          body: {
            ok: true,
            summary: `远端 PR #${reconciledReality.value.prNumber} 已在外部合入默认分支，已收口为 DONE。`,
            ...reconciledReality.value,
          },
        }
      }
    }
    const res = await reconcileManagedPullRequest(targetCtx.id, gateways.pullRequestStates)
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    return { status: 200, body: { ok: true, ...res.value } }
  },
  async reobserveChecks(ticketTaskId, targetInput) {
    const targetCtx = await resolveTicketCheckTargetContext(ticketTaskId)
    if (targetCtx === undefined) {
      return {
        status: 404,
        body: { ok: false, kind: 'NOT_FOUND', error: '该 ticket 尚未绑定 PR 检查目标' },
      }
    }
    if (targetInput?.targetId !== undefined && targetInput.targetId !== targetCtx.id) {
      return {
        status: 409,
        body: {
          ok: false,
          kind: 'CONFLICT',
          error: '页面展示的检查目标已过期（PR 已更新），请刷新后再决定是否复检',
        },
      }
    }
    if (targetInput?.headSha !== undefined && targetInput.headSha !== targetCtx.headSha) {
      return {
        status: 409,
        body: {
          ok: false,
          kind: 'CONFLICT',
          error: 'PR 提交头已变化，请刷新查看最新提交的检查结果',
        },
      }
    }
    if (
      targetCtx.status !== 'FAILED' ||
      (targetCtx.taskStatus === 'PR_CHECKS_FAILED' && targetCtx.reobserveDeadlineAt !== null)
    ) {
      return {
        status: 409,
        body: {
          ok: false,
          kind: 'CONFLICT',
          error: '当前检查目标不处于可复检的失败态，或一次性复检窗口已使用',
        },
      }
    }
    const gateways = await resolveGitHubPrGateways(targetCtx.remoteUrl)
    if (gateways.pullRequestStates === undefined) {
      return {
        status: 400,
        body: {
          ok: false,
          kind: 'CAPABILITY_UNSUPPORTED',
          error:
            '未检测到 GitHub 凭据（KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login），无法重新读取检查状态',
        },
      }
    }
    if (targetCtx.failureKind === 'PR_CONFLICT') {
      const reobserving = await reobserveClearedPrConflict(
        ticketTaskId,
        gateways.pullRequestStates,
        () => new Date().toISOString(),
        { targetId: targetCtx.id, headSha: targetCtx.headSha },
      )
      return reobserving
        ? {
            status: 200,
            body: {
              ok: true,
              status: 'CHECKING',
              targetId: targetCtx.id,
              summary: '已开始重新读取当前提交的 CI 检查结果',
            },
          }
        : {
            status: 409,
            body: {
              ok: false,
              kind: 'CONFLICT',
              error: '尚不能重读必检：需确认同一个 PR 和提交的冲突已解除，且工单与原授权仍有效。',
            },
          }
    }
    const now = new Date().toISOString()
    const requested = await requestCheckReobservation(targetCtx.id, now)
    if (!requested.ok) {
      return {
        status: ACTION_STATUS[requested.error.kind] ?? 400,
        body: { ok: false, kind: requested.error.kind, error: requested.error.detail },
      }
    }
    const answered = await answerCheckReobservation(
      {
        targetId: targetCtx.id,
        requestId: requested.value.id,
        revision: requested.value.revision,
        optionId: 'option-1',
      },
      gateways.pullRequestStates,
    )
    if (!answered.ok) {
      return {
        status: ACTION_STATUS[answered.error.kind] ?? 400,
        body: { ok: false, kind: answered.error.kind, error: answered.error.detail },
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        summary: '已发起重新读取远端 CI 检查状态，请稍候查看最新结果',
        ...answered.value,
      },
    }
  },
  async ticketRecover(ticketTaskId, input) {
    const remoteUrl = await resolveTicketRemoteUrl(ticketTaskId)
    const gateways = await resolveGitHubPrGateways(remoteUrl)
    const res = await applyManagedRecovery({
      taskIds: [ticketTaskId],
      dryRun: input?.dryRun !== false,
      maxApply: 1,
      ...(gateways.requiredChecks === undefined ? {} : { requiredChecks: gateways.requiredChecks }),
    })
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    return { status: 200, body: { ok: true, ...res.value } }
  },
  async workflowRetry(workflowId, nodeKey) {
    const res = await retryManagedWorkflow(workflowId, nodeKey)
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        summary: nodeKey ? '已将子任务重新加入调度队列' : '已重新调度工作流',
        ...res.value,
      },
    }
  },
  async superviseTicket(ticketTaskId) {
    const remoteUrl = await resolveTicketRemoteUrl(ticketTaskId)
    if (remoteUrl === undefined) {
      return {
        status: 404,
        body: { ok: false, kind: 'NOT_FOUND', error: `找不到 ticket ${ticketTaskId}` },
      }
    }
    const gateways = await resolveGitHubPrGateways(remoteUrl)
    let provider: GitHubProvider | undefined
    if (!remoteUrl.trim().startsWith('file://') && remoteUrl.trim() !== '') {
      const parsed = parseRemoteUrl(remoteUrl.trim())
      if (parsed.ok) {
        const tokenHost =
          parsed.value.port !== undefined && parsed.value.authority !== undefined
            ? parsed.value.authority
            : parsed.value.host
        const ghToken = await resolveGitHubToken(tokenHost)
        if (ghToken !== undefined && ghToken.trim() !== '') {
          // 构造按 host 解析凭据的 Provider，避免跨仓/系统自愈把源仓库凭据发往另一 host
          provider = new GitHubProvider()
        }
      }
    }
    let allowedProfiles: readonly string[] = []
    let runtimeVersion = readRuntimeVersion()
    let decide: ManagedTicketDecisionRunner | undefined
    try {
      const runtime = await resolveSupervisorRuntimeConfig({
        allowMissingHarness: true,
      })
      allowedProfiles = runtime.allowedProfiles
      runtimeVersion = runtime.runtimeVersion
      decide = runtime.decide
    } catch {
      // 控制台未配置有效模型路由或 LLM 执行凭据时仍执行确定性监督恢复
    }
    const res = await tickTianwenSupervisor(
      {
        actionDeps: {
          push: new GitCliPushGateway(),
          pullRequests: provider ?? new GitHubProvider({ token: null }),
        },
        ...(gateways.pullRequestStates !== undefined
          ? { pullRequestStates: gateways.pullRequestStates }
          : provider !== undefined
            ? { pullRequestStates: provider }
            : {}),
        ...(gateways.requiredChecks !== undefined
          ? { requiredChecks: gateways.requiredChecks }
          : provider !== undefined
            ? { requiredChecks: provider }
            : {}),
        ...(provider === undefined ? {} : { issueGateway: provider }),
        allowedProfiles,
        runtimeVersion,
        ...(decide === undefined ? {} : { decide }),
      },
      { taskId: ticketTaskId },
    )
    if (!res.ok) {
      return {
        status: ACTION_STATUS[res.error.kind] ?? 400,
        body: { ok: false, kind: res.error.kind, error: res.error.detail },
      }
    }
    if (res.value === null) {
      return {
        status: 200,
        body: {
          ok: true,
          worked: false,
          result: null,
          message: '当前未检测到需要天问救援的停滞或异常状态',
        },
      }
    }
    const kind = res.value.kind
    const outcomeTone: 'success' | 'info' | 'warning' =
      kind === 'deterministic_recovery' || kind === 'rescued'
        ? 'success'
        : kind === 'cooldown'
          ? 'info'
          : 'warning'
    const summaryByKind: Record<string, string> = {
      deterministic_recovery: '天问已完成诊断并触发确定性恢复，正在同步最新状态',
      rescued: '天问已完成诊断并触发自动救援，正在同步最新状态',
      cooldown: '天问已完成检查，当前处于冷却等待期，暂无需人工干预',
      escalated: '天问已完成诊断，已升级为待你拍板处理',
      isolated: '天问已隔离异常任务，需打开详情进一步排查',
      budget_exhausted: '自动救援预算已耗尽，请打开详情或人工恢复',
      rejected: '天问评估暂不适合自动恢复，请打开详情确认下一步',
    }
    return {
      status: 200,
      body: {
        ok: true,
        worked: true,
        outcome_tone: outcomeTone,
        summary: summaryByKind[kind] ?? '天问已完成诊断，正在同步最新状态',
        result: res.value,
      },
    }
  },
}

function metaPayload() {
  return {
    statuses: {
      workflow: MANAGED_WORKFLOW_STATUSES,
      workflowTerminal: MANAGED_WORKFLOW_TERMINAL_STATUSES,
      ticket: MANAGED_TICKET_STATUSES,
      ticketTerminal: MANAGED_TICKET_TERMINAL_STATUSES,
      stages: MANAGED_TICKET_STAGES,
    },
    managedStatusLabels: MANAGED_STATUS_LABELS,
    managedStageLabels: MANAGED_STAGE_LABELS,
    managedEventLabels: MANAGED_EVENT_LABELS,
    workflowTransitions: MANAGED_WORKFLOW_TRANSITIONS,
    ticketTransitions: MANAGED_TICKET_TRANSITIONS,
  }
}

/**
 * 页面与 API 统一的安全响应头。
 *
 * CSP 只放行本页真正需要的东西：同源构建产物（/assets/*）、Ant Design 运行时 CSS-in-JS
 * 注入样式（style-src 'unsafe-inline'）、首屏防闪烁内联脚本、同源 fetch、内联 SVG；其余一律拒绝。
 */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function sendText(res: ServerResponse, status: number, text: string, type: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': type,
    'cache-control': 'no-store',
  })
  res.end(text)
}

/** 未登录访问页面时统一回登录页；不做 401 空白页。 */
function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, {
    ...SECURITY_HEADERS,
    location,
    'cache-control': 'no-store',
  })
  res.end()
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_BODY = 64 * 1024

function isLoopback(value: string | undefined, withScheme: boolean): boolean {
  if (value === undefined || value === '') return false
  try {
    return LOOPBACK.has(new URL(withScheme ? value : `http://${value}`).hostname)
  } catch {
    return false
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  return Array.isArray(raw) ? raw[0] : raw
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host)
}

function sameOrigin(origin: string, host: string | undefined): boolean {
  if (host === undefined || host === '') return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host === host
  } catch {
    return false
  }
}

/** 校验 Host（绑回环时禁止 DNS rebinding）与 Origin（存在时必须同源），拦截跨源/DNS rebinding。 */
function requestHostOriginRejection(
  req: IncomingMessage,
  boundHost: string,
): { status: number; error: string } | undefined {
  const host = headerValue(req, 'host')
  if (isLoopbackHost(boundHost) && !isLoopback(host, false)) {
    return { status: 403, error: 'Host 不是本机回环地址' }
  }
  const origin = headerValue(req, 'origin')
  if (origin !== undefined && origin !== '' && !sameOrigin(origin, host)) {
    return { status: 403, error: 'Origin 与 Host 不同源' }
  }
  return undefined
}

function hasQueryTokenParam(url: URL): boolean {
  return (
    url.searchParams.has('token') ||
    url.searchParams.has('access_token') ||
    url.searchParams.has('api_key')
  )
}

/**
 * 写端点的 CSRF 校验。会话之外仍要全部通过：
 *
 *  1. 绑定回环时，`Host` 必须是回环地址 —— 挡 DNS rebinding；
 *  2. `Origin`（浏览器一定带）必须与 `Host` 同源 —— 绑非回环时同样成立；
 *  3. `Content-Type: application/json` —— 跨源简单请求发不出这个值；
 *  4. 浏览器会话要求 `X-Keel-Console` 等于会话级轮换 CSRF 令牌；无 Origin 的 CLI/MCP admin Bearer 已通过鉴权则放行。
 */
function writeRejection(
  req: IncomingMessage,
  token: string,
  boundHost: string,
  allowAdminBearerWithoutOrigin = false,
): { status: number; error: string } | undefined {
  const hostOriginErr = requestHostOriginRejection(req, boundHost)
  if (hostOriginErr !== undefined) return hostOriginErr
  const ctype = headerValue(req, 'content-type') ?? ''
  const mediaType = ctype.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mediaType !== 'application/json') {
    return { status: 415, error: '写请求必须是 application/json' }
  }
  if (allowAdminBearerWithoutOrigin && headerValue(req, 'origin') === undefined) {
    return undefined
  }
  if (token === '' || headerValue(req, 'x-keel-console') !== token) {
    return { status: 403, error: '缺少或错误的本机令牌' }
  }
  return undefined
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error(`请求体超过 ${MAX_BODY} 字节`))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseBody(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** 只接受字符串；缺失返回 undefined，给错类型直接判非法，不做隐式转换 */
function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return undefined
  return value.trim().slice(0, max)
}

const DOCTOR_CACHE_TTL_MS = 15_000

/**
 * 构造带 TTL 缓存（默认 15s）的 `GET /api/doctor` 探针，并复用同一进行中探测以避免并发风暴；
 * `refresh === true` 时强制跳过缓存并重新探测。
 */
export function createConsoleDoctorProbe(
  deps: DoctorDeps = {},
  ttlMs = DOCTOR_CACHE_TTL_MS,
  nowMs: () => number = Date.now,
): (refresh?: boolean) => Promise<DoctorReport> {
  const env = deps.env ?? process.env
  const resolved = resolveHarness(undefined, env.KEEL_HARNESS)
  const selected = resolved.ok ? resolved.value : 'omp'
  let cached: { readonly report: DoctorReport; readonly at: number } | null = null
  let inFlight: Promise<DoctorReport> | null = null

  return async (refresh = false): Promise<DoctorReport> => {
    const now = nowMs()
    if (!refresh && cached !== null && now - cached.at < ttlMs) {
      return cached.report
    }
    if (!refresh && inFlight !== null) {
      return inFlight
    }
    const run = collectDoctorReport(selected, deps, 'full').then((report) => {
      cached = { report, at: nowMs() }
      return report
    })
    inFlight = run
    try {
      return await run
    } finally {
      if (inFlight === run) inFlight = null
    }
  }
}

/**
 * 路由 + 处理。抽成纯函数便于测试：注入假的 query，不依赖真实数据库。
 */
export function createConsoleHandler(
  deps: ConsoleDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const loginToken = deps.token ?? randomBytes(16).toString('hex')
  const webDir = resolveConsoleWebDir(deps.webDir)
  const act = deps.act ?? defaultActions
  const auth = deps.authInstance ?? new ConsoleAuth(deps.auth)
  const boundHost = deps.boundHost ?? DEFAULT_HOST
  const secureCookie = deps.secureCookie ?? false
  const probeDoctor = deps.doctor ?? createConsoleDoctorProbe()
  const rawLogStore =
    deps.rawLogStore ??
    (process.env.KEEL_RAW_LOG_DIR !== undefined && process.env.KEEL_RAW_LOG_DIR.trim() !== ''
      ? createRawLogStore({ rootDir: process.env.KEEL_RAW_LOG_DIR })
      : undefined)
  const autonomyCacheTtlMs = deps.autonomyCacheTtlMs ?? 15_000
  let statsAutonomyCache: {
    readonly at: number
    readonly report: Awaited<ReturnType<typeof evaluateAutonomyMetricsWithQuery>> | null
  } | null = null

  return async (req, res) => {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', URL_BASE)
    const rawPath = url.pathname
    // 收敛版本化 API：/api/v1/* 与 /api/* 共享唯一实现与语义
    const path = rawPath.startsWith('/api/v1/')
      ? `/api/${rawPath.slice('/api/v1/'.length)}`
      : rawPath

    if (hasQueryTokenParam(url)) {
      sendJson(res, 400, { ok: false, error: '禁止通过 URL 查询参数传递访问令牌' })
      return
    }

    const hostOriginRejected = requestHostOriginRejection(req, boundHost)
    if (hostOriginRejected !== undefined) {
      sendJson(res, hostOriginRejected.status, { ok: false, error: hostOriginRejected.error })
      return
    }

    const cookie = headerValue(req, 'cookie')
    const session = auth.validateSession(cookie)
    const origin = headerValue(req, 'origin')
    const bearerHeader = headerValue(req, 'authorization')
    const readBearerOk = origin === undefined && auth.verifyBearerToken(bearerHeader, 'read').ok
    const adminBearerOk = origin === undefined && auth.verifyBearerToken(bearerHeader, 'admin').ok
    const authenticated = session.valid || readBearerOk

    // ── 公开路径 ────────────────────────────────────────────────────────
    // 登录页（由 SPA /login 路由承载）、SPA 静态资源、登录提交、退出、探活。其余一切先过会话闸门。
    if (path === '/login') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: '该端点只接受 GET' })
        return
      }
      if (authenticated) {
        redirect(res, '/')
        return
      }
      sendText(res, 200, renderConsoleIndexHtml(webDir, loginToken), 'text/html; charset=utf-8')
      return
    }

    if (path.startsWith('/assets/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: '该端点只接受 GET' })
        return
      }
      const asset = readConsoleAsset(webDir, path)
      if (asset === undefined) {
        sendJson(res, 404, { error: 'asset not found', detail: `找不到静态资源：${path}` })
        return
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': asset.contentType,
        'cache-control': 'public, max-age=31536000, immutable',
      })
      res.end(method === 'HEAD' ? undefined : asset.content)
      return
    }

    if (path === '/api/login') {
      await handleLogin(auth, loginToken, boundHost, secureCookie, req, res, method)
      return
    }

    // 退出是幂等的：即使会话已过期，也要把浏览器里的旧 Cookie 清掉。
    if (path === '/api/logout') {
      await handleLogout(
        auth,
        session.valid ? session.csrfToken : loginToken,
        session.valid,
        boundHost,
        secureCookie,
        req,
        res,
        method,
      )
      return
    }

    if (path === '/healthz') {
      try {
        await deps.query('SELECT 1', [])
        sendJson(res, 200, { ok: true })
      } catch (e) {
        // 匿名探活只回答「活着吗」；错误详情与脱敏后的连接串仅登录后可见。
        sendJson(
          res,
          503,
          authenticated
            ? { ok: false, error: message(e), connection: redactedConnectionString() }
            : { ok: false },
        )
      }
      return
    }

    // ── 会话闸门 ────────────────────────────────────────────────────────
    if (!authenticated) {
      if (path.startsWith('/api/')) {
        sendJson(res, 401, { ok: false, error: '未登录', detail: '请先登录控制台' })
      } else {
        redirect(res, '/login')
      }
      return
    }

    const ticketAction =
      /^\/api\/tickets\/([^/]+)\/(decision|control|pr-decision|reconcile-pr|reobserve-checks|supervise|recover)$/.exec(
        path,
      )
    if (ticketAction !== null) {
      if (!session.valid && !adminBearerOk) {
        sendJson(res, 403, { ok: false, error: '当前令牌缺少 admin 写权限' })
        return
      }
      await handleTicketAction(
        act,
        session.valid ? session.csrfToken : '',
        boundHost,
        adminBearerOk,
        req,
        res,
        method,
        ticketAction[1] ?? '',
        ticketAction[2] ?? '',
      )
      return
    }

    const workflowRetryMatch = /^\/api\/workflows\/([^/]+)\/retry$/.exec(path)
    if (workflowRetryMatch !== null) {
      if (!session.valid && !adminBearerOk) {
        sendJson(res, 403, { ok: false, error: '当前令牌缺少 admin 写权限' })
        return
      }
      await handleWorkflowRetryAction(
        act,
        session.valid ? session.csrfToken : '',
        boundHost,
        adminBearerOk,
        req,
        res,
        method,
        workflowRetryMatch[1] ?? '',
      )
      return
    }

    const repoDecisionRevokeMatch = /^\/api\/repos\/([^/]+)\/decisions\/([^/]+)\/revoke$/.exec(path)
    if (repoDecisionRevokeMatch !== null) {
      if (!session.valid && !adminBearerOk) {
        sendJson(res, 403, { ok: false, error: '当前令牌缺少 admin 写权限' })
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '该端点只接受 POST' })
        return
      }
      const repoId = decodeURIComponent(repoDecisionRevokeMatch[1] ?? '')
      const decisionId = decodeURIComponent(repoDecisionRevokeMatch[2] ?? '')
      if (!UUID_RE.test(repoId) || !UUID_RE.test(decisionId)) {
        sendJson(res, 404, {
          ok: false,
          error: 'not found',
          detail: 'repo_id 或 decision_id 不是合法 UUID',
        })
        return
      }
      const rejected = writeRejection(
        req,
        session.valid ? session.csrfToken : '',
        boundHost,
        adminBearerOk,
      )
      if (rejected !== undefined) {
        sendJson(res, rejected.status, { ok: false, error: rejected.error })
        return
      }
      let bodyPayload: Record<string, unknown> | undefined
      try {
        bodyPayload = parseBody(await readBody(req))
      } catch (e) {
        if (!res.headersSent) sendJson(res, 413, { ok: false, error: message(e) })
        return
      }
      if (bodyPayload === undefined) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
        return
      }
      const revokeReason = optionalText(bodyPayload.reason, 2000)
      if (revokeReason === undefined || revokeReason === '') {
        sendJson(res, 400, { ok: false, error: '请填写撤销该项目决定的原因' })
        return
      }
      const owner = optionalText(bodyPayload.owner, 200) || 'console-owner'
      try {
        const ownership = await deps.query(
          'SELECT project_id FROM managed_project_decision WHERE id=$1',
          [decisionId],
        )
        const ownedRow = ownership[0]
        if (ownedRow === undefined || ownedRow.project_id !== repoId) {
          sendJson(res, 404, {
            ok: false,
            error: 'decision not found',
            detail: `找不到归属于仓库 ${repoId} 的项目决定 ${decisionId}`,
          })
          return
        }
        const revoked = await revokeProjectDecision(
          decisionId,
          owner,
          revokeReason,
          new Date().toISOString(),
        )
        if (!revoked.ok) {
          sendJson(res, ACTION_STATUS[revoked.error.kind] ?? 400, {
            ok: false,
            kind: revoked.error.kind,
            error: revoked.error.detail,
          })
          return
        }
        sendJson(res, 200, { ok: true, revoked: decisionId })
      } catch (e) {
        sendJson(res, 503, {
          ok: false,
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error:
          '只接受 GET；写操作仅有 /api/tickets/:id/decision|control|pr-decision|reconcile-pr|reobserve-checks|supervise|recover、/api/workflows/:id/retry 与 /api/repos/:id/decisions/:decisionId/revoke',
      })
      return
    }

    if (path === '/' || path === '/index.html') {
      sendText(
        res,
        200,
        renderConsoleIndexHtml(webDir, session.valid ? session.csrfToken : loginToken),
        'text/html; charset=utf-8',
      )
      return
    }

    if (path === '/api/meta') {
      sendJson(res, 200, metaPayload())
      return
    }

    if (path === '/api/doctor') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: '该端点只接受 GET' })
        return
      }
      const refresh = url.searchParams.get('refresh') === '1'
      try {
        const report = await probeDoctor(refresh)
        sendJson(res, 200, report)
      } catch (e) {
        sendJson(res, 500, { ok: false, error: 'doctor_failed', detail: message(e) })
      }
      return
    }

    if (path === '/api/readiness') {
      try {
        const repoParam = url.searchParams.get('repo')?.trim() || undefined
        if (repoParam !== undefined && !UUID_RE.test(repoParam)) {
          sendJson(res, 400, { ok: false, error: 'repo 参数必须是合法 UUID' })
          return
        }
        const report = await collectAutonomyReadinessWithQuery(deps.query, {
          ...deps.readinessOptions,
          ...(repoParam === undefined ? {} : { repoId: repoParam }),
        })
        sendJson(res, 200, report)
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    if (path === '/api/recovery/diagnose') {
      try {
        const repoParam = url.searchParams.get('repo_id')?.trim() || undefined
        if (repoParam !== undefined && !UUID_RE.test(repoParam)) {
          sendJson(res, 400, { ok: false, error: 'repo_id 参数必须是合法 UUID' })
          return
        }
        const diagnosed = await diagnoseManagedRecovery(
          repoParam === undefined ? {} : { repoId: repoParam },
        )
        if (!diagnosed.ok) {
          sendJson(res, 400, {
            ok: false,
            kind: diagnosed.error.kind,
            error: diagnosed.error.detail,
          })
          return
        }
        sendJson(res, 200, { ok: true, ...diagnosed.value })
      } catch (e) {
        sendJson(res, 500, { ok: false, error: 'recovery_diagnose_failed', detail: message(e) })
      }
      return
    }

    if (path === '/api/autonomy') {
      try {
        const repoParam = url.searchParams.get('repo')?.trim() || undefined
        if (repoParam !== undefined && !UUID_RE.test(repoParam)) {
          sendJson(res, 400, { error: 'repo 参数必须是合法 UUID' })
          return
        }
        const sinceParam = url.searchParams.get('since')?.trim() || undefined
        const untilParam = url.searchParams.get('until')?.trim() || undefined
        const windowDaysRaw = url.searchParams.get('windowDays')?.trim()
        let windowDays: number | undefined
        if (windowDaysRaw !== undefined && windowDaysRaw !== '') {
          const parsed = Number(windowDaysRaw)
          if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 365) {
            sendJson(res, 400, { error: 'windowDays 必须是 1..365 的整数' })
            return
          }
          windowDays = parsed
        }
        const report = await evaluateAutonomyMetricsWithQuery(deps.query, {
          ...(repoParam === undefined ? {} : { repoId: repoParam }),
          ...(sinceParam === undefined ? {} : { since: sinceParam }),
          ...(untilParam === undefined ? {} : { until: untilParam }),
          ...(windowDays === undefined ? {} : { windowDays }),
        })
        sendJson(res, 200, report)
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    if (path === '/api/stats') {
      try {
        const refreshAutonomy = url.searchParams.get('refresh') === '1'
        const [days, totals, funnelRows, healthRows] = await Promise.all([
          deps.query(STATS_DAYS_SQL, []),
          deps.query(STATS_TOTALS_SQL, []),
          deps.query(STATS_FUNNEL_SQL, []),
          deps.query(WORKER_HEALTH_SQL, []),
        ])
        const nowMs = Date.now()
        let autonomyReport: Awaited<ReturnType<typeof evaluateAutonomyMetricsWithQuery>> | null
        if (
          !refreshAutonomy &&
          autonomyCacheTtlMs > 0 &&
          statsAutonomyCache !== null &&
          nowMs - statsAutonomyCache.at < autonomyCacheTtlMs
        ) {
          autonomyReport = statsAutonomyCache.report
        } else {
          autonomyReport = await evaluateAutonomyMetricsWithQuery(deps.query, {
            windowDays: 30,
          }).catch(() => null)
          if (autonomyCacheTtlMs > 0) {
            statsAutonomyCache = { at: nowMs, report: autonomyReport }
          }
        }
        const rtIdentity = readRuntimeIdentity()
        sendJson(res, 200, {
          days,
          totals: totals[0] ?? { tasks: 0, tasks_done: 0, runs: 0, cost_usd: '0' },
          funnel: funnelRows[0] ?? {
            queued: 0,
            running: 0,
            waiting_human: 0,
            pr_checking: 0,
            completed: 0,
            failed: 0,
            stopped: 0,
          },
          service_health: healthRows,
          runtime: {
            version: rtIdentity.version,
            tag: rtIdentity.tag,
            source_commit: rtIdentity.sourceCommit,
            runtime_digest: rtIdentity.runtimeDigest,
            manifest_status: rtIdentity.manifestStatus,
          },
          ...(autonomyReport === null ? {} : { autonomy: autonomyReport }),
          generated_at: new Date().toISOString(),
        })
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    if (path === '/api/events/stream') {
      await handleEventStream(deps.query, url, req, res)
      return
    }

    if (path === '/api/logs/stream') {
      await handleLogStream(rawLogStore, url, req, res)
      return
    }

    if (path === '/api/workflows') {
      try {
        const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
        const offsetRaw = Number.parseInt(url.searchParams.get('offset') ?? '', 10)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 200
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0
        const since = url.searchParams.get('since')?.trim() || null
        // 先取水位，列表与待决卡读取期间发生的变化会在下一次轮询重读。
        const wmRows = await deps.query(WORKFLOWS_WATERMARK_SQL, [])
        const dbWatermark = wmRows[0]?.watermark
        if (since !== null && dbWatermark === since) {
          sendJson(res, 200, { projection: 'jstack-managed-v1', unchanged: true, watermark: since })
          return
        }
        const [rows, repos, ownerDecisionCards] = await Promise.all([
          deps.query(
            `SELECT w.id, w.repo_id, r.remote_url AS repo, r.provider AS repo_provider,
                    w.status, w.current_graph_version,
                    w.request, w.scope_paths, w.external_issue, w.completion_target,
                    w.package_digest, w.baseline_commit, w.last_error,
                    w.created_at, w.updated_at,
                    GREATEST(w.updated_at, n.activity_at) AS activity_at,
                    GREATEST(wv.occurred_at, n.status_updated_at) AS status_updated_at,
                    wv.occurred_at AS own_status_updated_at, wv.type AS last_status_event,
                    COALESCE(n.node_count, 0)::int AS node_count,
                    COALESCE(n.archived_count, 0)::int AS archived_count,
                    COALESCE(n.waiting_human, 0)::int AS waiting_human,
                    COALESCE(n.failed_count, 0)::int AS failed_count,
                    COALESCE(n.run_count, 0)::int AS run_count,
                    COALESCE(n.tickets, '[]'::jsonb) AS tickets
             FROM managed_workflow w
             JOIN repo r ON r.id = w.repo_id
             LEFT JOIN LATERAL (
               SELECT count(*) AS node_count,
                      count(*) FILTER (WHERE status = 'ARCHIVED') AS archived_count,
                      count(*) FILTER (WHERE COALESCE(
                        decision_status = 'WAITING_HUMAN',
                        COALESCE(ticket_status, status) = 'WAITING_HUMAN'
                      )) AS waiting_human,
                      count(*) FILTER (WHERE COALESCE(ticket_status, status) = 'FAILED') AS failed_count,
                      sum(run_count) AS run_count,
                      max(activity_at) AS activity_at,
                      max(status_updated_at) AS status_updated_at,
                      jsonb_agg(to_jsonb(nodes) ORDER BY node_key) AS tickets
               FROM (${WORKFLOW_NODE_SELECT}
                 WHERE n.workflow_id = w.id AND n.graph_version = w.current_graph_version
               ) nodes
             ) n ON true
             LEFT JOIN LATERAL (
               SELECT type, occurred_at FROM managed_workflow_event
               WHERE workflow_id = w.id AND (
                 type IN ('ManagedWorkflowBound', 'ManagedWorkflowGraphCommitted',
                   'ManagedWorkflowCancelled', 'ManagedWorkflowResumed',
                   'ManagedWorkflowRootVerificationPassed', 'ManagedWorkflowRootVerificationFailed')
                 OR (type = 'ManagedWorkflowStatusChanged'
                   AND payload->>'from' IS DISTINCT FROM payload->>'to'
                   AND payload ? 'to')
               )
               ORDER BY seq DESC LIMIT 1
             ) wv ON true
             ORDER BY status_updated_at DESC NULLS LAST, w.id
             LIMIT $1 OFFSET $2`,
            [limit, offset],
          ),
          // 项目下拉与项目视图以注册表为全集；workflow 只补记录，不再定义项目是否存在。
          deps.query(
            `SELECT id, provider, remote_url AS repo, default_branch, local_path, created_at
             FROM repo
             ORDER BY remote_url, id`,
            [],
          ),
          queryOwnerDecisionCards(deps.query),
        ])
        const watermark =
          typeof dbWatermark === 'string' && dbWatermark !== ''
            ? dbWatermark
            : computeFallbackWatermark(rows, repos, ownerDecisionCards)
        if (since !== null && watermark === since) {
          sendJson(res, 200, {
            projection: 'jstack-managed-v1',
            unchanged: true,
            watermark,
          })
          return
        }
        sendJson(res, 200, {
          projection: 'jstack-managed-v1',
          watermark,
          workflows: rows,
          repos,
          work_items: projectWorkItems(rows as unknown as readonly WorkflowRecord[]),
          owner_decision_cards: ownerDecisionCards,
          pagination: {
            limit,
            offset,
            returned: rows.length,
            has_more: rows.length === limit,
          },
        })
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    const repoDecisionsMatch = /^\/api\/repos\/([^/]+)\/decisions$/.exec(path)
    if (repoDecisionsMatch !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: '该端点只接受 GET' })
        return
      }
      const id = decodeURIComponent(repoDecisionsMatch[1] ?? '')
      if (!UUID_RE.test(id)) {
        sendJson(res, 404, {
          ok: false,
          error: 'repo not found',
          detail: `不是合法的 repo id：${id}`,
        })
        return
      }
      try {
        const repoRows = await deps.query('SELECT id FROM repo WHERE id=$1', [id])
        if (repoRows[0] === undefined) {
          sendJson(res, 404, { ok: false, error: 'repo not found', detail: `找不到 repo ${id}` })
          return
        }
        const activeOnly = url.searchParams.get('activeOnly') === '1'
        const details = await queryProjectDecisionDetails(id, { includeInactive: !activeOnly })
        if (!details.ok) {
          sendJson(res, ACTION_STATUS[details.error.kind] ?? 400, {
            ok: false,
            kind: details.error.kind,
            error: details.error.detail,
          })
          return
        }
        sendJson(res, 200, { ok: true, repo_id: id, decisions: details.value })
      } catch (e) {
        sendJson(res, 503, {
          ok: false,
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    const repoQueueMatch = /^\/api\/repos\/([^/]+)\/queue-status$/.exec(path)
    if (repoQueueMatch !== null) {
      const id = decodeURIComponent(repoQueueMatch[1] ?? '')
      if (!UUID_RE.test(id)) {
        sendJson(res, 404, { error: 'repo not found', detail: `不是合法的 repo id：${id}` })
        return
      }
      try {
        const status = await queryRepoQueueStatusWithQuery(deps.query, id)
        if (status === null) {
          sendJson(res, 404, { error: 'repo not found', detail: `找不到 repo ${id}` })
          return
        }
        sendJson(res, 200, { ok: true, ...status })
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    const workflowMatch = /^\/api\/workflows\/([^/]+)$/.exec(path)
    if (workflowMatch !== null) {
      const id = decodeURIComponent(workflowMatch[1] ?? '')
      if (!UUID_RE.test(id)) {
        sendJson(res, 404, { error: 'workflow not found', detail: `不是合法的 workflow id：${id}` })
        return
      }
      try {
        const [workflow, nodes, evidence, graph] = await Promise.all([
          deps.query('SELECT * FROM managed_workflow WHERE id = $1', [id]),
          deps.query(
            `SELECT to_jsonb(nodes) AS node FROM (${WORKFLOW_NODE_SELECT}
             WHERE n.workflow_id = $1
               AND n.graph_version = (SELECT current_graph_version FROM managed_workflow WHERE id = $1)
             ORDER BY n.node_key) nodes`,
            [id],
          ),
          deps.query(
            'SELECT * FROM managed_workflow_evidence WHERE workflow_id = $1 ORDER BY created_at DESC',
            [id],
          ),
          deps.query(
            `SELECT * FROM managed_workflow_graph
             WHERE workflow_id = $1
               AND version = (SELECT current_graph_version FROM managed_workflow WHERE id = $1)`,
            [id],
          ),
        ])
        if (workflow[0] === undefined) {
          sendJson(res, 404, { error: 'workflow not found', detail: `找不到 workflow ${id}` })
          return
        }
        const detail: WorkflowDetailInput = {
          workflow: workflow[0] as unknown as WorkflowRecord,
          graph: (graph[0] ?? null) as WorkflowDetailInput['graph'],
          nodes: nodes.map((row) => row.node) as unknown as readonly WorkflowNodeSummary[],
          evidence: evidence as readonly Record<string, unknown>[],
        }
        sendJson(res, 200, {
          projection: 'jstack-managed-v1',
          workflow: detail.workflow,
          graph: detail.graph,
          nodes: detail.nodes,
          evidence: detail.evidence,
          view_model: projectWorkflowFallbackViewModel(detail, metaPayload()),
        })
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    const ticketMatch = /^\/api\/tickets\/([^/]+)$/.exec(path)
    if (ticketMatch !== null) {
      const id = decodeURIComponent(ticketMatch[1] ?? '')
      if (!UUID_RE.test(id)) {
        sendJson(res, 404, { error: 'ticket not found', detail: `不是合法的 ticket id：${id}` })
        return
      }
      try {
        const detail = await loadTicketDetail(deps.query, id)
        if (detail === undefined) {
          sendJson(res, 404, { error: 'ticket not found', detail: `找不到 ticket ${id}` })
          return
        }
        const detailObj = detail as unknown as TicketDetailInput
        sendJson(res, 200, {
          projection: 'jstack-managed-v1',
          ...(detail as Record<string, unknown>),
          view_model: projectTicketViewModel(detailObj, metaPayload()),
        })
      } catch (e) {
        sendJson(res, 503, {
          error: '数据库不可用',
          detail: message(e),
          connection: redactedConnectionString(),
        })
      }
      return
    }

    sendJson(res, 404, { error: 'not found', detail: `没有这个路径：${path}` })
  }
}

/**
 * 登录提交。错误文案刻意统一：不区分「口令错误」和「用户不存在」这类不存在的差异，
 * 也不回显任何口令内容。
 */
async function handleLogin(
  auth: ConsoleAuth,
  token: string,
  boundHost: string,
  secureCookie: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '该端点只接受 POST' })
    return
  }

  const rejected = writeRejection(req, token, boundHost)
  if (rejected !== undefined) {
    sendJson(res, rejected.status, { ok: false, error: rejected.error })
    return
  }

  let payload: Record<string, unknown> | undefined
  try {
    payload = parseBody(await readBody(req))
  } catch (e) {
    if (!res.headersSent) sendJson(res, 413, { ok: false, error: message(e) })
    return
  }
  if (payload === undefined) {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
    return
  }
  if (typeof payload.password !== 'string' || payload.password === '') {
    sendJson(res, 400, { ok: false, error: '请输入访问口令' })
    return
  }
  if (payload.remember !== undefined && typeof payload.remember !== 'boolean') {
    sendJson(res, 400, { ok: false, error: '保持登录选项格式不正确' })
    return
  }

  const ip = req.socket.remoteAddress ?? 'unknown'
  const outcome = auth.login(payload.password, ip, payload.remember === true)
  if (!outcome.ok) {
    if (outcome.reason === 'rate-limited') {
      res.setHeader('retry-after', String(outcome.retryAfterSec))
      sendJson(res, 429, {
        ok: false,
        error: `尝试过于频繁，请 ${outcome.retryAfterSec} 秒后再试`,
        retry_after_sec: outcome.retryAfterSec,
      })
      return
    }
    sendJson(res, 401, { ok: false, error: '口令不正确' })
    return
  }

  res.setHeader('set-cookie', auth.sessionCookie(outcome.token, outcome.maxAgeSec, secureCookie))
  res.setHeader('x-keel-csrf-token', outcome.csrfToken)
  sendJson(res, 200, { ok: true, csrf_token: outcome.csrfToken })
}

/** 退出：删服务端会话 + 清 Cookie。重复调用、会话已过期都返回 200。 */
async function handleLogout(
  auth: ConsoleAuth,
  token: string,
  sessionValid: boolean,
  boundHost: string,
  secureCookie: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '该端点只接受 POST' })
    return
  }

  const rejected = writeRejection(req, token, boundHost)
  if (rejected !== undefined) {
    // 会话已过期时浏览器仍可能持有上一轮会话的 CSRF 令牌：只放行令牌不匹配的情况以清空旧 Cookie，
    // 仍严格拒绝非法 Host / 跨源 Origin / 非 JSON 请求。
    const canClearExpired =
      !sessionValid &&
      rejected.status === 403 &&
      headerValue(req, 'x-keel-console') !== undefined &&
      headerValue(req, 'x-keel-console') !== ''
    if (!canClearExpired) {
      sendJson(res, rejected.status, { ok: false, error: rejected.error })
      return
    }
  }

  auth.logout(headerValue(req, 'cookie'))
  res.setHeader('set-cookie', auth.clearCookie(secureCookie))
  sendJson(res, 200, { ok: true })
}

const TICKET_CONTROL_ACTIONS = ['pause', 'resume', 'cancel'] as const
const PR_DECISION_KINDS = ['approve', 'reject', 'rework', 'adopt_head'] as const
const HEAD_SHA_RE = /^[a-f0-9]{40}$/

async function handleTicketAction(
  act: ConsoleActions,
  token: string,
  boundHost: string,
  adminBearerOk: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  rawId: string,
  verb: string,
): Promise<void> {
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '该端点只接受 POST' })
    return
  }

  const id = decodeURIComponent(rawId)
  if (!UUID_RE.test(id)) {
    sendJson(res, 404, {
      ok: false,
      error: 'ticket not found',
      detail: `不是合法的 ticket id：${id}`,
    })
    return
  }

  const rejected = writeRejection(req, token, boundHost, adminBearerOk)
  if (rejected !== undefined) {
    sendJson(res, rejected.status, { ok: false, error: rejected.error })
    return
  }

  let payload: Record<string, unknown> | undefined
  try {
    payload = parseBody(await readBody(req))
  } catch (e) {
    if (!res.headersSent) sendJson(res, 413, { ok: false, error: message(e) })
    return
  }
  if (payload === undefined) {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
    return
  }

  try {
    if (verb === 'reconcile-pr') {
      const fn = act.reconcilePr ?? defaultActions.reconcilePr
      if (fn === undefined) throw new Error('reconcilePr 未配置')
      const reply = await fn(id)
      sendJson(res, reply.status, reply.body)
      return
    }

    if (verb === 'recover') {
      if (payload.dry_run !== undefined && typeof payload.dry_run !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'dry_run 必须是布尔值' })
        return
      }
      const fn = act.ticketRecover ?? defaultActions.ticketRecover
      if (fn === undefined) throw new Error('ticketRecover 未配置')
      const reply = await fn(id, { dryRun: payload.dry_run !== false })
      sendJson(res, reply.status, reply.body)
      return
    }

    if (verb === 'supervise') {
      const fn = act.superviseTicket ?? defaultActions.superviseTicket
      if (fn === undefined) throw new Error('superviseTicket 未配置')
      const reply = await fn(id)
      sendJson(res, reply.status, reply.body)
      return
    }

    if (verb === 'reobserve-checks') {
      if (
        payload.target_id !== undefined &&
        (typeof payload.target_id !== 'string' || !UUID_RE.test(payload.target_id))
      ) {
        sendJson(res, 400, { ok: false, error: 'target_id 必须是合法的 UUID' })
        return
      }
      if (
        payload.head_sha !== undefined &&
        (typeof payload.head_sha !== 'string' || !HEAD_SHA_RE.test(payload.head_sha))
      ) {
        sendJson(res, 400, { ok: false, error: 'head_sha 必须是 40 位小写十六进制 Git SHA' })
        return
      }
      const fn = act.reobserveChecks ?? defaultActions.reobserveChecks
      if (fn === undefined) throw new Error('reobserveChecks 未配置')
      const reply = await fn(id, {
        ...(typeof payload.target_id === 'string' ? { targetId: payload.target_id } : {}),
        ...(typeof payload.head_sha === 'string' ? { headSha: payload.head_sha } : {}),
      })
      sendJson(res, reply.status, reply.body)
      return
    }

    if (verb === 'control') {
      const action = payload.action
      if (
        typeof action !== 'string' ||
        !(TICKET_CONTROL_ACTIONS as readonly string[]).includes(action)
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `action 必须是 ${TICKET_CONTROL_ACTIONS.join(' / ')}`,
        })
        return
      }
      if (
        payload.reason !== undefined &&
        (typeof payload.reason !== 'string' || payload.reason.length > 8000)
      ) {
        sendJson(res, 400, { ok: false, error: 'reason 必须是最多 8000 字的字符串' })
        return
      }
      const reason = optionalText(payload.reason, 2000)
      const rawResumeMode = payload.resume_mode
      const validResumeModes = ['default', 'adopt-commit', 'reset-worktree', 'reverify'] as const
      if (
        rawResumeMode !== undefined &&
        (typeof rawResumeMode !== 'string' ||
          !(validResumeModes as readonly string[]).includes(rawResumeMode))
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `恢复模式不受支持，可选值：${validResumeModes.join(' / ')}`,
        })
        return
      }
      const fn = act.ticketControl ?? defaultActions.ticketControl
      if (fn === undefined) throw new Error('ticketControl 未配置')
      const reply = await fn(
        id,
        action as 'pause' | 'resume' | 'cancel',
        reason === '' ? undefined : reason,
        typeof rawResumeMode === 'string'
          ? { resumeMode: rawResumeMode as (typeof validResumeModes)[number] }
          : undefined,
      )
      sendJson(res, reply.status, reply.body)
      return
    }

    if (verb === 'pr-decision') {
      const decision = payload.decision
      if (
        typeof decision !== 'string' ||
        !(PR_DECISION_KINDS as readonly string[]).includes(decision)
      ) {
        sendJson(res, 400, {
          ok: false,
          error: `decision 必须是 ${PR_DECISION_KINDS.join(' / ')}`,
        })
        return
      }
      const headSha = payload.head_sha
      if (typeof headSha !== 'string' || !HEAD_SHA_RE.test(headSha)) {
        sendJson(res, 400, { ok: false, error: 'head_sha 必须是 40 位小写十六进制 Git SHA' })
        return
      }
      if (
        payload.feedback !== undefined &&
        (typeof payload.feedback !== 'string' || payload.feedback.length > 8000)
      ) {
        sendJson(res, 400, { ok: false, error: 'feedback 必须是最多 8000 字的字符串' })
        return
      }
      if (
        payload.reason !== undefined &&
        (typeof payload.reason !== 'string' || payload.reason.length > 8000)
      ) {
        sendJson(res, 400, { ok: false, error: 'reason 必须是最多 8000 字的字符串' })
        return
      }
      const feedback = optionalText(payload.feedback, 2000)
      const reason = optionalText(payload.reason, 2000)
      if (decision === 'rework' && (feedback === undefined || feedback === '')) {
        sendJson(res, 400, { ok: false, error: '退回返工必须填写 feedback' })
        return
      }
      if (decision === 'reject' && (reason === undefined || reason === '')) {
        sendJson(res, 400, { ok: false, error: '否决 PR 必须填写 reason' })
        return
      }
      const fn = act.prDecision ?? defaultActions.prDecision
      if (fn === undefined) throw new Error('prDecision 未配置')
      const reply = await fn(id, {
        decision: decision as ManagedPrDecisionKind,
        headSha,
        ...(feedback === undefined || feedback === '' ? {} : { feedback }),
        ...(reason === undefined || reason === '' ? {} : { reason }),
      })
      sendJson(res, reply.status, reply.body)
      return
    }

    const requestId = payload.request_id
    const revision = payload.revision
    const optionId = payload.option_id
    const mode = payload.mode === undefined ? 'answer' : payload.mode
    if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
      sendJson(res, 400, { ok: false, error: 'request_id 必须是合法 UUID' })
      return
    }
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
      sendJson(res, 400, { ok: false, error: 'revision 必须是正整数' })
      return
    }
    if (typeof optionId !== 'string' || optionId.trim() === '') {
      sendJson(res, 400, { ok: false, error: 'option_id 不能为空' })
      return
    }
    if (mode !== 'answer' && mode !== 'override') {
      sendJson(res, 400, { ok: false, error: 'mode 必须是 answer / override' })
      return
    }
    if (
      payload.reason !== undefined &&
      (typeof payload.reason !== 'string' || payload.reason.length > 8000)
    ) {
      sendJson(res, 400, { ok: false, error: 'reason 必须是最多 8000 字的字符串' })
      return
    }
    const reason = optionalText(payload.reason, 2000)
    if (mode === 'override' && (reason === undefined || reason === '')) {
      sendJson(res, 400, { ok: false, error: '覆盖决策必须填写 reason' })
      return
    }
    const rawAnswerScope = payload.answer_scope
    if (
      rawAnswerScope !== undefined &&
      rawAnswerScope !== 'this_time_only' &&
      rawAnswerScope !== 'promote_same_scope'
    ) {
      sendJson(res, 400, {
        ok: false,
        error: 'answer_scope 必须是 this_time_only / promote_same_scope',
      })
      return
    }
    const rawPolarity = payload.rule_polarity
    if (rawPolarity !== undefined && rawPolarity !== 'select' && rawPolarity !== 'exclude') {
      sendJson(res, 400, { ok: false, error: 'rule_polarity 必须是 select / exclude' })
      return
    }
    if (
      payload.excluded_option_id !== undefined &&
      typeof payload.excluded_option_id !== 'string'
    ) {
      sendJson(res, 400, { ok: false, error: 'excluded_option_id 必须是字符串' })
      return
    }
    if (
      payload.statement !== undefined &&
      (typeof payload.statement !== 'string' || payload.statement.length > 16000)
    ) {
      sendJson(res, 400, { ok: false, error: 'statement 必须是最多 16000 字的字符串' })
      return
    }
    if (payload.valid_until !== undefined && typeof payload.valid_until !== 'string') {
      sendJson(res, 400, { ok: false, error: 'valid_until 必须是 ISO 时间字符串' })
      return
    }
    if (
      payload.supersedes_id !== undefined &&
      (typeof payload.supersedes_id !== 'string' || !UUID_RE.test(payload.supersedes_id))
    ) {
      sendJson(res, 400, { ok: false, error: 'supersedes_id 必须是合法 UUID' })
      return
    }
    if (
      payload.client_request_id !== undefined &&
      (typeof payload.client_request_id !== 'string' || payload.client_request_id.length > 128)
    ) {
      sendJson(res, 400, { ok: false, error: 'client_request_id 必须是最多 128 字符的字符串' })
      return
    }
    if (
      payload.retry_scope_promotion !== undefined &&
      typeof payload.retry_scope_promotion !== 'boolean'
    ) {
      sendJson(res, 400, { ok: false, error: 'retry_scope_promotion 必须是布尔值' })
      return
    }
    if (
      payload.takeover_processing !== undefined &&
      typeof payload.takeover_processing !== 'boolean'
    ) {
      sendJson(res, 400, { ok: false, error: 'takeover_processing 必须是布尔值' })
      return
    }
    const statementText =
      optionalText(payload.statement, 16000) ??
      (rawAnswerScope === 'promote_same_scope' && mode === 'answer' ? reason : undefined)
    const clientReqId = optionalText(payload.client_request_id, 128)
    const excludedOptId = optionalText(payload.excluded_option_id, 100)
    const hasScopeOptions =
      rawAnswerScope !== undefined ||
      rawPolarity !== undefined ||
      excludedOptId !== undefined ||
      statementText !== undefined ||
      payload.valid_until !== undefined ||
      payload.supersedes_id !== undefined ||
      clientReqId !== undefined ||
      payload.retry_scope_promotion === true ||
      payload.takeover_processing === true
    const scopeOptions: AnswerDecisionScopeOptions | undefined = hasScopeOptions
      ? {
          answerScope: (rawAnswerScope ?? 'this_time_only') as DecisionAnswerScopeMode,
          ...(rawPolarity === undefined ? {} : { rulePolarity: rawPolarity }),
          ...(excludedOptId === undefined || excludedOptId === ''
            ? {}
            : { excludedOptionId: excludedOptId }),
          ...(statementText === undefined || statementText === ''
            ? {}
            : { statement: statementText }),
          ...(typeof payload.valid_until === 'string' && payload.valid_until.trim() !== ''
            ? { validUntil: payload.valid_until.trim() }
            : {}),
          ...(typeof payload.supersedes_id === 'string'
            ? { supersedesDecisionId: payload.supersedes_id }
            : {}),
          ...(clientReqId === undefined || clientReqId === ''
            ? {}
            : { clientRequestId: clientReqId }),
          ...(payload.retry_scope_promotion === true ? { retryScopePromotion: true } : {}),
          ...(payload.takeover_processing === true ? { takeoverProcessing: true } : {}),
        }
      : undefined
    const fn = act.ticketDecision ?? defaultActions.ticketDecision
    if (fn === undefined) throw new Error('ticketDecision 未配置')
    const reply = await fn(
      id,
      requestId,
      revision,
      optionId.trim(),
      mode,
      reason === '' ? undefined : reason,
      scopeOptions,
    )
    sendJson(res, reply.status, reply.body)
  } catch (e) {
    sendJson(res, 500, { ok: false, error: message(e) })
  }
}

async function handleWorkflowRetryAction(
  act: ConsoleActions,
  token: string,
  boundHost: string,
  adminBearerOk: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  rawId: string,
): Promise<void> {
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '该端点只接受 POST' })
    return
  }

  const id = decodeURIComponent(rawId)
  if (!UUID_RE.test(id)) {
    sendJson(res, 404, {
      ok: false,
      error: 'workflow not found',
      detail: `不是合法的 workflow id：${id}`,
    })
    return
  }

  const rejected = writeRejection(req, token, boundHost, adminBearerOk)
  if (rejected !== undefined) {
    sendJson(res, rejected.status, { ok: false, error: rejected.error })
    return
  }

  let payload: Record<string, unknown> | undefined
  try {
    payload = parseBody(await readBody(req))
  } catch (e) {
    if (!res.headersSent) sendJson(res, 413, { ok: false, error: message(e) })
    return
  }
  if (payload === undefined) {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
    return
  }
  if (
    payload.node_key !== undefined &&
    (typeof payload.node_key !== 'string' || payload.node_key.trim() === '')
  ) {
    sendJson(res, 400, { ok: false, error: 'node_key 必须是非空字符串' })
    return
  }
  const nodeKey = optionalText(payload.node_key, 200)

  try {
    const fn = act.workflowRetry ?? defaultActions.workflowRetry
    if (fn === undefined) throw new Error('workflowRetry 未配置')
    const reply = await fn(id, nodeKey === '' ? undefined : nodeKey)
    sendJson(res, reply.status, reply.body)
  } catch (e) {
    sendJson(res, 500, { ok: false, error: message(e) })
  }
}

async function loadTicketDetail(query: QueryFn, id: string): Promise<unknown | undefined> {
  const tickets = await query(
    `SELECT t.id, t.repo_id, t.package_digest, t.ticket_id, t.ticket_title,
            t.baseline_commit, t.worktree_path, t.current_stage, t.status,
            t.completion_target, t.attempts, t.max_attempts, t.rework_count,
            t.pr_rework_count, t.lease_token, t.lease_until,
            ls.last_progress AS control_last_progress_at, ls.last_heartbeat AS control_heartbeat_at,
         ls.local_verification_deadline_at AS control_local_verification_deadline_at,
            mc.payload AS control_model_event,
            t.pending_decision_id, t.pending_decision_revision,
            t.last_error, t.handoff, t.created_at, t.updated_at,
            r.remote_url AS repo, r.provider AS repo_provider, r.default_branch,
            r.default_scope_paths AS repo_default_scope_paths,
            r.issue_writeback,
            r.merge_method, r.delete_branch_on_merge, r.protected_paths,
            r.max_auto_merge_files, r.elevated_review, r.elevated_paths,
            r.elevated_review_profile, r.elevated_review_passes
     FROM managed_ticket_task t
     ${runningConsoleEvidenceJoin}
     ${runningModelEventJoin}
     JOIN repo r ON r.id = t.repo_id
     WHERE t.id = $1`,
    [id],
  )
  const ticket = tickets[0]
  if (ticket === undefined) return undefined

  const [
    nodes,
    stages,
    events,
    decisions,
    proposals,
    resolutions,
    actions,
    checkTargets,
    checkObservations,
    prReviewRevisions,
  ] = await Promise.all([
    query(
      `SELECT n.*, w.id AS workflow_id, w.status AS workflow_status, w.request AS workflow_request,
              w.scope_paths AS workflow_scope_paths,
              w.current_graph_version, w.completion_target AS workflow_completion_target,
              w.external_issue AS workflow_external_issue, w.baseline_commit AS workflow_baseline_commit
       FROM managed_workflow_node n
       JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1`,
      [id],
    ),
    query(
      `SELECT id, task_id, stage, attempt, status, package_digest, baseline_commit,
              input_commit, output_commit, input_digest, output_digest, evidence_digest,
              result, evidence, usage, error, reused_from_evidence_id, gate_digest,
              started_at, ended_at
       FROM managed_ticket_stage
       WHERE task_id = $1
       ORDER BY started_at ASC, attempt ASC`,
      [id],
    ),
    query(
      `SELECT seq, task_id, type, payload, occurred_at
       FROM (
         (SELECT seq, task_id, type, payload, occurred_at
          FROM managed_ticket_event
          WHERE task_id = $1 AND type <> 'ManagedTicketProgress'
          ORDER BY seq DESC
          LIMIT 200)
         UNION ALL
         (SELECT seq, task_id, type, payload, occurred_at
          FROM managed_ticket_event
          WHERE task_id = $1 AND type = 'ManagedTicketProgress'
          ORDER BY seq DESC
          LIMIT 100)
       ) recent_events
       ORDER BY seq ASC`,
      [id],
    ),
    query(
      `SELECT id, revision, decision_key, kind, question, options, suggested_option_id,
              constraints, missing_information, impact, action_category, input_digest, status,
              expires_at, created_at, updated_at
       FROM managed_decision_request
       WHERE managed_ticket_task_id = $1
       ORDER BY created_at ASC, revision ASC`,
      [id],
    ),
    query(
      `SELECT p.id, p.request_id, p.request_revision, p.input_digest, p.payload, p.created_at
       FROM managed_tianwen_proposal p
       JOIN managed_decision_request d ON d.id = p.request_id AND d.revision = p.request_revision
       WHERE d.managed_ticket_task_id = $1
         AND p.input_digest = d.input_digest AND p.payload->>'input_digest' = d.input_digest
       ORDER BY p.created_at ASC`,
      [id],
    ),
    query(
      `SELECT r.id, r.request_id, r.request_revision, r.disposition, r.answer_option_id,
              r.answer, r.rationale, r.evidence_grade, r.actor, r.resolved_at
       FROM managed_decision_resolution r
       JOIN managed_decision_request d ON d.id = r.request_id AND d.revision = r.request_revision
       WHERE d.managed_ticket_task_id = $1
       ORDER BY r.resolved_at ASC`,
      [id],
    ),
    query(
      `SELECT i.id AS intent_id, i.action, i.remote_url AS target_remote_url,
              i.base_branch, i.head_branch, i.head_sha, i.pr_title,
              i.pr_number, i.merge_method, i.delete_branch,
              i.created_at AS intent_created_at,
              o.id AS outbox_id, o.status AS outbox_status, o.remote_kind, o.remote_id,
              o.remote_url AS pr_url, o.result AS outbox_result, o.last_error AS outbox_error,
              o.lease_until AS outbox_lease_until, o.next_attempt_at AS outbox_next_attempt_at,
              o.created_at AS outbox_created_at, o.updated_at AS outbox_updated_at
       FROM managed_action_intent i
       LEFT JOIN managed_action_outbox o ON o.action_intent_id = i.id
       WHERE i.task_id = $1
       ORDER BY i.created_at DESC`,
      [id],
    ),
    query(
      `SELECT id, pr_number, pr_url, base_branch, head_branch, head_sha,
              required_checks, status, failure_kind, deadline_at, active_deadline_at, reobserve_deadline_at,
              lease_until, attempts, last_observed_at, last_error, created_at, updated_at
       FROM managed_check_target
       WHERE task_id = $1
       ORDER BY updated_at DESC`,
      [id],
    ),
    query(
      `SELECT o.id, o.target_id, o.attempt, o.pr_number, o.head_sha,
              o.check_name, o.source, o.conclusion, o.details_url, o.observed_at
       FROM public.managed_check_observation o
       JOIN public.managed_check_target ct ON ct.id = o.target_id
       WHERE ct.task_id = $1
       ORDER BY o.attempt DESC, o.check_name ASC
       LIMIT 200`,
      [id],
    ),
    query(
      `SELECT id, pr_number, comment_id, head_sha, reviewer, sanitized_body,
              revision_round, outcome, pushed_sha, created_at, updated_at
       FROM public.managed_pr_review_revision
       WHERE task_id = $1
       ORDER BY revision_round ASC, id ASC`,
      [id],
    ),
  ])

  const node = nodes[0] ?? null
  let siblings: readonly Row[] = []
  let evidence: readonly Row[] = []
  let specSupplements: readonly Row[] = []
  let issueDeliveries: readonly Row[] = []
  let writebackEvents: readonly Row[] = []
  if (node !== null && node.workflow_id !== undefined) {
    const [siblingRows, evidenceRows, supplementRows, deliveryRows, wbEventRows] =
      await Promise.all([
        query(
          `SELECT to_jsonb(nodes) AS node FROM (${WORKFLOW_NODE_SELECT}
           WHERE n.workflow_id = $1 AND n.graph_version = $2
           ORDER BY n.node_key) nodes`,
          [node.workflow_id, node.current_graph_version],
        ),
        query(
          `SELECT id, stage, input_commit, target_digest, status, invalidated_reason, created_at
           FROM managed_workflow_evidence
           WHERE node_id = $1
           ORDER BY created_at DESC`,
          [node.id],
        ),
        query(
          `SELECT id, issue_number, comment_id, source_kind, revision,
                  author_login, author_association, body, phase_applied,
                  comment_created_at, applied_at
           FROM public.managed_spec_supplement
           WHERE workflow_id = $1
           ORDER BY applied_at ASC, id ASC`,
          [node.workflow_id],
        ),
        query(
          `SELECT id::text AS id, dedupe_key, attempts, delivered_at::text AS delivered_at,
                  comment_id::text AS comment_id, created_at::text AS created_at
           FROM public.issue_delivery
           WHERE managed_workflow_id = $1 AND target_kind = 'issue' AND event_name = 'waiting_human'
           ORDER BY id DESC LIMIT 20`,
          [node.workflow_id],
        ).catch(() => [] as readonly Row[]),
        query(
          `SELECT type, payload, occurred_at::text AS occurred_at
           FROM public.managed_workflow_event
           WHERE workflow_id = $1
             AND type IN ('ManagedWorkflowWritebackApplied', 'ManagedWorkflowWritebackFailed')
           ORDER BY seq DESC LIMIT 20`,
          [node.workflow_id],
        ).catch(() => [] as readonly Row[]),
      ])
    siblings = siblingRows.map((row) => row.node as Row)
    evidence = evidenceRows
    specSupplements = supplementRows
    issueDeliveries = deliveryRows
    writebackEvents = wbEventRows
  }

  return {
    ticket,
    node,
    siblings,
    stages,
    events,
    decisions,
    proposals,
    resolutions,
    actions,
    checkTargets,
    checkObservations,
    prReviewRevisions,
    specSupplements,
    issueDeliveries,
    writebackEvents,
    evidence,
  }
}

function message(e: unknown): string {
  return redactError(e)
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`KEEL_CONSOLE_PORT 不是合法端口：${raw}`)
  }
  return n
}

function parseHost(raw: string | undefined): string {
  if (raw === undefined || raw === '') return DEFAULT_HOST
  const host = raw.trim()
  if (host === '' || host.includes('/') || host.includes('://') || /\s/.test(host)) {
    throw new Error(`KEEL_CONSOLE_HOST 不是合法主机：${raw}`)
  }
  return host
}

function secureCookieFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.KEEL_CONSOLE_SECURE_COOKIE
  return raw === '1' || raw === 'true'
}

interface EventCursor {
  readonly occurredMs: number
  readonly seq: number
}

function parseEventCursor(raw: string | undefined): EventCursor | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const parts = /^(\d+):(\d+)$/.exec(trimmed)
  if (parts !== null) {
    const ms = Number.parseInt(parts[1] ?? '', 10)
    const seq = Number.parseInt(parts[2] ?? '', 10)
    if (Number.isSafeInteger(ms) && Number.isSafeInteger(seq)) {
      return { occurredMs: ms, seq }
    }
  }
  const plainSeq = /^\d+$/.exec(trimmed)
  if (plainSeq !== null) {
    const seq = Number.parseInt(trimmed, 10)
    if (Number.isSafeInteger(seq)) return { occurredMs: 0, seq }
  }
  return null
}

function writeSseFrame(
  res: ServerResponse,
  opts: { readonly event?: string; readonly id?: string; readonly data: unknown },
): boolean {
  if (res.writableEnded || res.destroyed) return false
  const lines: string[] = []
  if (opts.id !== undefined) lines.push(`id: ${opts.id}`)
  if (opts.event !== undefined) lines.push(`event: ${opts.event}`)
  lines.push(`data: ${JSON.stringify(opts.data)}`)
  return res.write(`${lines.join('\n')}\n\n`)
}

/**
 * 轨 1（离散控制事件 SSE）：按已提交可见顺序 `(occurred_at, seq)` 续传，附带 2 秒回看窗口与 seq 去重，
 * 避免 BIGSERIAL seq 并发晚提交漏事件；支持 `?once=1` 单批关闭与背压让步。
 */
async function handleEventStream(
  query: QueryFn,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const taskId = url.searchParams.get('task_id')?.trim() || undefined
  if (taskId !== undefined && !UUID_RE.test(taskId)) {
    sendJson(res, 400, { ok: false, error: 'task_id 必须是合法 UUID' })
    return
  }
  const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50
  const once = url.searchParams.get('once') === '1'
  const rawCursor = headerValue(req, 'last-event-id') ?? url.searchParams.get('cursor') ?? undefined
  let cursor = parseEventCursor(rawCursor) ?? { occurredMs: 0, seq: 0 }
  const seenSeqs = new Set<number>()
  if (cursor.seq > 0 && cursor.occurredMs === 0) {
    seenSeqs.add(cursor.seq)
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  let closed = false
  req.on('close', () => {
    closed = true
  })

  const pump = async (): Promise<void> => {
    const lookbackIso = new Date(Math.max(0, cursor.occurredMs - 2_000)).toISOString()
    const sql =
      taskId !== undefined
        ? `SELECT seq, task_id, type, payload, occurred_at
           FROM public.managed_ticket_event
           WHERE task_id = $1 AND occurred_at >= $2::timestamptz
           ORDER BY occurred_at ASC, seq ASC
           LIMIT $3`
        : `SELECT seq, task_id, type, payload, occurred_at
           FROM public.managed_ticket_event
           WHERE occurred_at >= $1::timestamptz
           ORDER BY occurred_at ASC, seq ASC
           LIMIT $2`
    const params = taskId !== undefined ? [taskId, lookbackIso, limit] : [lookbackIso, limit]
    const rows = await query(sql, params)
    for (const row of rows) {
      if (closed) return
      const seq = Number(row.seq)
      if (!Number.isSafeInteger(seq)) continue
      const occurredRaw = row.occurred_at
      const occurredMs =
        occurredRaw instanceof Date
          ? occurredRaw.getTime()
          : typeof occurredRaw === 'string'
            ? Date.parse(occurredRaw)
            : Number.NaN
      const effMs = Number.isFinite(occurredMs) ? occurredMs : cursor.occurredMs
      if (effMs === cursor.occurredMs && seq <= cursor.seq) continue
      if (seenSeqs.has(seq)) continue
      seenSeqs.add(seq)
      if (seenSeqs.size > 4096) {
        const first = seenSeqs.values().next().value
        if (first !== undefined) seenSeqs.delete(first)
      }
      if (effMs > cursor.occurredMs || (effMs === cursor.occurredMs && seq > cursor.seq)) {
        cursor = { occurredMs: effMs, seq }
      }
      const id = `${effMs}:${seq}`
      const okWrite = writeSseFrame(res, { event: 'ticket_event', id, data: row })
      if (!okWrite && !closed) {
        await new Promise<void>((r) => res.once('drain', r))
      }
    }
  }

  try {
    writeSseFrame(res, {
      event: 'snapshot',
      id: `${cursor.occurredMs}:${cursor.seq}`,
      data: { cursor: `${cursor.occurredMs}:${cursor.seq}`, task_id: taskId ?? null },
    })
    await pump()
    if (once || closed) {
      if (!res.writableEnded) res.end()
      return
    }
    const timer = setInterval(() => {
      if (closed) {
        clearInterval(timer)
        return
      }
      void pump().catch(() => {
        clearInterval(timer)
        if (!res.writableEnded) res.end()
      })
    }, 1500)
    timer.unref?.()
    req.on('close', () => clearInterval(timer))
  } catch (e) {
    if (!res.headersSent) {
      sendJson(res, 503, { ok: false, error: '数据库不可用', detail: message(e) })
      return
    }
    writeSseFrame(res, { event: 'error', data: { error: message(e) } })
    res.end()
  }
}

/**
 * 轨 2（原始日志字节偏移续读）：按 run_id + stream + segment + byte offset 提供 JSON 或 SSE，
 * 严守 UTF-8 边界、段轮转、配额淘汰标记、脱敏与终态关闭。
 */
async function handleLogStream(
  rawLogStore: RawLogStore | undefined,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (rawLogStore === undefined) {
    sendJson(res, 404, { ok: false, error: '未配置原始日志目录' })
    return
  }
  const runId = url.searchParams.get('run_id')?.trim() ?? ''
  const streamRaw = url.searchParams.get('stream')?.trim() ?? 'stdout'
  if (runId === '' || !/^[A-Za-z0-9._-]{1,128}$/.test(runId) || runId === '.' || runId === '..') {
    sendJson(res, 400, { ok: false, error: 'run_id 非法或缺失' })
    return
  }
  if (streamRaw !== 'stdout' && streamRaw !== 'stderr' && streamRaw !== 'verify') {
    sendJson(res, 400, { ok: false, error: 'stream 必须是 stdout / stderr / verify' })
    return
  }
  const stream: RawLogStreamName = streamRaw
  const segRaw = Number.parseInt(url.searchParams.get('segment') ?? '0', 10)
  const offRaw = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
  const maxRaw = Number.parseInt(url.searchParams.get('max_bytes') ?? '16384', 10)
  const segment = Number.isFinite(segRaw) && segRaw >= 0 ? segRaw : 0
  const offset = Number.isFinite(offRaw) && offRaw >= 0 ? offRaw : 0
  const maxBytes = Number.isFinite(maxRaw) ? Math.max(256, Math.min(65536, maxRaw)) : 16384

  const wantsSse =
    url.searchParams.get('format') === 'sse' ||
    (headerValue(req, 'accept') ?? '').includes('text/event-stream')
  if (!wantsSse) {
    const chunk = rawLogStore.readChunk({ runId, stream, segment, offset, maxBytes })
    sendJson(res, 200, { ok: true, ...chunk })
    return
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const once = url.searchParams.get('once') === '1'
  let curSeg = segment
  let curOff = offset
  for (let round = 0; round < 256; round += 1) {
    if (res.writableEnded || res.destroyed) return
    const chunk = rawLogStore.readChunk({
      runId,
      stream,
      segment: curSeg,
      offset: curOff,
      maxBytes,
    })
    const okWrite = writeSseFrame(res, {
      event: 'log',
      id: `${chunk.segment}:${chunk.next_offset}`,
      data: chunk,
    })
    if (!okWrite) {
      await new Promise<void>((r) => res.once('drain', r))
    }
    if (chunk.next_segment !== undefined) {
      curSeg = chunk.next_segment
      curOff = 0
      continue
    }
    if (chunk.eof) {
      if (chunk.closed) {
        writeSseFrame(res, { event: 'close', data: { run_id: runId, stream, closed: true } })
      }
      break
    }
    curSeg = chunk.segment
    curOff = chunk.next_offset
    if (once && round >= 255) break
  }
  if (!res.writableEnded) res.end()
}

export interface StartConsoleOptions {
  readonly port?: number
  readonly host?: string
  readonly query?: QueryFn
  readonly auth?: AuthOptions
  readonly secureCookie?: boolean
  readonly allowRemote?: boolean
  readonly doctor?: (refresh?: boolean) => Promise<DoctorReport>
}

/** 启动控制台。返回 listen 完成后的 Server，便于测试与优雅关闭。 */
export function startConsole(opts: StartConsoleOptions = {}): Promise<Server> {
  const host = opts.host ?? parseHost(process.env.KEEL_CONSOLE_HOST)
  const resolved = resolveConsoleAuth(process.env)
  const secureCookie = opts.secureCookie ?? secureCookieFromEnv(process.env)
  const allowRemote =
    opts.allowRemote === true || process.env.KEEL_CONSOLE_ALLOW_REMOTE === '1' || secureCookie
  if (!isLoopbackHost(host)) {
    if (opts.auth === undefined && resolved.source === 'generated') {
      return Promise.reject(
        new Error('非回环地址监听必须显式配置 KEEL_CONSOLE_PASSWORD，禁止使用随机口令暴露到网络'),
      )
    }
    if (!allowRemote) {
      return Promise.reject(
        new Error(
          '非回环地址监听必须显式启用 KEEL_CONSOLE_SECURE_COOKIE=1（反向代理 TLS）或 KEEL_CONSOLE_ALLOW_REMOTE=1',
        ),
      )
    }
  }
  const deps: ConsoleDeps = {
    query: opts.query ?? controlQuery,
    auth: opts.auth ?? { password: resolved.password },
    boundHost: host,
    secureCookie,
    ...(opts.doctor === undefined ? {} : { doctor: opts.doctor }),
  }
  const handler = createConsoleHandler(deps)
  const server = createServer((req, res) => {
    handler(req, res).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal', detail: message(e) })
      else res.end()
    })
  })

  const port = opts.port ?? parsePort(process.env.KEEL_CONSOLE_PORT)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

export async function consoleMain(argv: readonly string[]): Promise<void> {
  const { positionals, flags, rawFlags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(`用法: keel console [--port <port>] [--host <host>]

Web 控制台，默认 http://${DEFAULT_HOST}:${DEFAULT_PORT}
  --port <port>               监听端口（等价 KEEL_CONSOLE_PORT，默认 ${DEFAULT_PORT}）
  --host <host>               监听地址（等价 KEEL_CONSOLE_HOST，默认 ${DEFAULT_HOST}；0.0.0.0 对外）
  KEEL_CONSOLE_PASSWORD       访问口令；未设置时每次启动随机生成并打印
  KEEL_CONSOLE_SECURE_COOKIE  设为 1 时会话 Cookie 加 Secure（反代 HTTPS）
  KEEL_DATABASE_URL           数据库连接串（与 CLI 共用）

读：全部事实只走 SELECT。
写：POST /api/tickets/:id/decision|control|pr-decision|reconcile-pr|reobserve-checks|supervise|recover，
    POST /api/workflows/:id/retry，POST /api/repos/:id/decisions/:decisionId/revoke。
鉴权：除 /login、POST /api/login、POST /api/logout、/healthz 外都需要登录。`)
    return
  }
  if (positionals.length > 0) {
    throw new Error(`不接受位置参数：${positionals.join(' ')}；运行 keel console --help 查看用法`)
  }
  for (const key of Object.keys(flags)) {
    if (!['port', 'host', 'help'].includes(key)) {
      throw new Error(`未知选项：--${key}；运行 keel console --help 查看可用选项`)
    }
  }
  const rawHost =
    typeof rawFlags.host === 'string'
      ? rawFlags.host
      : rawFlags.host === true
        ? ''
        : process.env.KEEL_CONSOLE_HOST
  const rawPort =
    typeof rawFlags.port === 'string'
      ? rawFlags.port
      : rawFlags.port === true
        ? ''
        : process.env.KEEL_CONSOLE_PORT
  const host = parseHost(rawHost)
  const requestedPort = parsePort(rawPort)
  await verifyConfiguredKeelDatabase()
  const resolved = resolveConsoleAuth(process.env)
  const server = await startConsole({
    host,
    port: requestedPort,
    auth: { password: resolved.password },
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : DEFAULT_PORT

  if (host === '0.0.0.0' || host === '::') {
    console.log(`keel console: http://${DEFAULT_HOST}:${port}（监听 ${host}:${port}）`)
  } else {
    console.log(`keel console: http://${host}:${port}`)
  }
  if (resolved.source === 'generated') {
    console.log(
      `访问口令: ${resolved.password}  （本次进程随机生成；设置 KEEL_CONSOLE_PASSWORD 可固定）`,
    )
  } else {
    console.log('访问口令: 由 KEEL_CONSOLE_PASSWORD 提供')
  }
  if (!isLoopbackHost(host)) {
    console.log(`⚠ 正在监听非回环地址 ${host}；请确认网络边界，建议由反向代理终止 TLS。`)
  }
  console.log(`数据库: ${redactedConnectionString()}`)
  console.log('读取全量事实；人工闸门的批准 / 驳回 / 返工 / 澄清可在页面上直接提交。')
  console.log('Ctrl-C 退出。')

  const shutdown = (signal: string) => {
    console.log(`\n收到 ${signal}，正在关闭…`)
    server.close(() => {
      void closePool()
    })
  }
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
}

const invokedDirectly =
  process.argv[1]?.endsWith('console.ts') === true ||
  process.argv[1]?.endsWith('console.js') === true

if (invokedDirectly) {
  consoleMain(process.argv.slice(2)).catch(async (e) => {
    console.error(`keel console: ${message(e)}`)
    await closePool().catch(() => undefined)
    process.exitCode = 1
  })
}
