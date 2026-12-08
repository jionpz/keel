/**
 * PostgreSQL 16 权威事实表与可重建派生投影的边界契约及一致性核验（#394 切片 D）。
 *
 * - 严格在 `keel_control` 事务下只读校验或清理可重建派生投影；
 * - 绝不删除权威任务/阶段/事件/决策/授权/证据历史，也不触发任何 GitHub 或模型外部副作用。
 */

import type { PoolClient } from 'pg'
import { asRole } from '../../fact/db.js'

export const AUTHORITATIVE_VS_DERIVED_CONTRACT = {
  authoritativeFactTables: [
    'repo',
    'managed_package',
    'managed_workflow',
    'managed_workflow_graph',
    'managed_workflow_node',
    'managed_workflow_event',
    'managed_workflow_evidence',
    'managed_ticket_task',
    'managed_ticket_stage',
    'managed_ticket_event',
    'managed_decision_request',
    'managed_decision_resolution',
    'managed_decision_change',
    'managed_delegation_policy',
    'managed_project_decision',
    'managed_action_intent',
    'managed_action_outbox',
    'managed_execution_permit',
    'managed_check_target',
    'managed_check_observation',
    'managed_pr_review_revision',
    'managed_spec_supplement',
    'managed_issue_claim',
    'issue_delivery',
    'managed_tianwen_proposal',
    'managed_systemic_incident',
    'managed_runtime_upgrade',
    'managed_runtime_upgrade_event',
  ],
  derivedProjections: [
    'managed_merge_queue_slot',
    'repo_issue_intake_status',
    'worker_health',
    'managed_workflow.status',
  ],
} as const

export type DerivedProjectionAnomalyKind =
  | 'stale_merge_queue_slot'
  | 'stale_intake_status'
  | 'stale_workflow_summary'

export interface DerivedProjectionAnomaly {
  readonly kind: DerivedProjectionAnomalyKind
  readonly table: string
  readonly id: string
  readonly detail: string
}

export interface DerivedProjectionReport {
  readonly ok: boolean
  readonly checkedAt: string
  readonly anomalies: readonly DerivedProjectionAnomaly[]
}

export interface DerivedProjectionReconcileResult {
  readonly dryRun: boolean
  readonly before: DerivedProjectionReport
  readonly cleanedMergeQueueSlots: number
  readonly cleanedIntakeStatuses: number
  readonly after: DerivedProjectionReport
}

async function scanAnomalies(c: PoolClient): Promise<readonly DerivedProjectionAnomaly[]> {
  const anomalies: DerivedProjectionAnomaly[] = []

  const staleSlots = await c.query<{
    repo_id: string
    base_branch: string
    holder_task_id: string
    task_status: string
  }>(
    `SELECT s.repo_id, s.base_branch, s.holder_task_id, t.status AS task_status
     FROM managed_merge_queue_slot s
     JOIN managed_ticket_task t ON t.id = s.holder_task_id
     WHERE t.status IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED', 'ARCHIVED')
     ORDER BY s.repo_id, s.base_branch`,
  )
  for (const row of staleSlots.rows) {
    anomalies.push({
      kind: 'stale_merge_queue_slot',
      table: 'managed_merge_queue_slot',
      id: `${row.repo_id}:${row.base_branch}`,
      detail: `合并队列槽位仍由终态任务 ${row.holder_task_id}（${row.task_status}）占用`,
    })
  }

  const staleIntake = await c.query<{
    repo_id: string
    issue_number: number
    intake_status: string
    workflow_id: string
  }>(
    `SELECT s.repo_id, s.issue_number, s.status AS intake_status, w.id AS workflow_id
     FROM repo_issue_intake_status s
     JOIN managed_workflow w ON w.repo_id = s.repo_id
     WHERE w.external_issue = '#' || s.issue_number::text
        OR w.external_issue ~ ('(/issues/|#)' || s.issue_number::text || '$')
     ORDER BY s.repo_id, s.issue_number`,
  )
  for (const row of staleIntake.rows) {
    anomalies.push({
      kind: 'stale_intake_status',
      table: 'repo_issue_intake_status',
      id: `${row.repo_id}#${row.issue_number}`,
      detail: `Issue #${row.issue_number} 已建单（workflow=${row.workflow_id}），但排队视图仍残留 ${row.intake_status}`,
    })
  }

  const staleWorkflows = await c.query<{
    id: string
    status: string
    current_graph_version: number
  }>(
    `SELECT w.id, w.status, w.current_graph_version
     FROM managed_workflow w
     WHERE w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
       AND EXISTS (
         SELECT 1 FROM managed_workflow_node n
         WHERE n.workflow_id = w.id AND n.graph_version = w.current_graph_version
       )
       AND NOT EXISTS (
         SELECT 1 FROM managed_workflow_node n
         WHERE n.workflow_id = w.id
           AND n.graph_version = w.current_graph_version
           AND n.status NOT IN ('ARCHIVED', 'DONE', 'FAILED', 'CANCELLED')
       )
     ORDER BY w.updated_at DESC, w.id`,
  )
  for (const row of staleWorkflows.rows) {
    anomalies.push({
      kind: 'stale_workflow_summary',
      table: 'managed_workflow',
      id: row.id,
      detail: `工作流当前图版本（v${row.current_graph_version}）节点已全部终态，但主状态仍为 ${row.status}`,
    })
  }

  return anomalies
}

/** 只读核验可重建派生投影与权威事实表的一致性。 */
export async function verifyDerivedProjections(
  client?: PoolClient,
): Promise<DerivedProjectionReport> {
  const anomalies =
    client !== undefined ? await scanAnomalies(client) : await asRole('keel_control', scanAnomalies)
  return {
    ok: anomalies.length === 0,
    checkedAt: new Date().toISOString(),
    anomalies,
  }
}

/**
 * 清理可验证已过时的派生视图残留行（终态任务占用的 merge slot、已建单 Issue 残留排队态）。
 * 严禁修改权威历史或发起任何外部动作；`dryRun: true` 仅检查不写入。
 */
export async function reconcileDerivedProjections(
  options: { readonly dryRun?: boolean } = {},
): Promise<DerivedProjectionReconcileResult> {
  const dryRun = options.dryRun === true
  return asRole('keel_control', async (c) => {
    const before = await verifyDerivedProjections(c)
    if (dryRun || before.anomalies.length === 0) {
      return {
        dryRun,
        before,
        cleanedMergeQueueSlots: 0,
        cleanedIntakeStatuses: 0,
        after: before,
      }
    }

    const delSlots = await c.query(
      `DELETE FROM managed_merge_queue_slot s
       USING managed_ticket_task t
       WHERE t.id = s.holder_task_id
         AND t.status IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED', 'ARCHIVED')`,
    )
    const delIntake = await c.query(
      `DELETE FROM repo_issue_intake_status s
       USING managed_workflow w
       WHERE w.repo_id = s.repo_id
         AND (
           w.external_issue = '#' || s.issue_number::text
           OR w.external_issue ~ ('(/issues/|#)' || s.issue_number::text || '$')
         )`,
    )
    const after = await verifyDerivedProjections(c)
    return {
      dryRun: false,
      before,
      cleanedMergeQueueSlots: delSlots.rowCount ?? 0,
      cleanedIntakeStatuses: delIntake.rowCount ?? 0,
      after,
    }
  })
}
