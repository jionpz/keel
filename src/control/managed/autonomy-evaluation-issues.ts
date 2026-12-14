import {
  type DataProvenance,
  detectTaskProvenance,
  type EvidenceAuditStatus,
  evaluateTaskMaturity,
  type IntakeAutonomyCohortSnapshot,
} from './autonomy-evaluation-audit.js'

export type QueryRunner = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

type Target = IntakeAutonomyCohortSnapshot['completion_target']

interface IssueNodeRow {
  readonly first_id: string
  readonly latest_attempt: boolean
  readonly workflow_id: string
  readonly repo_id: string
  readonly autonomy_preset: IntakeAutonomyCohortSnapshot['autonomy_preset']
  readonly remote_url: string
  readonly default_branch: string
  readonly completion_target: Target
  readonly created_at: string
  readonly stamp: IntakeAutonomyCohortSnapshot | null
  readonly done_ms: number | null
  readonly workflow_intervention: boolean
  readonly node_id: string | null
  readonly required_node: boolean | null
  readonly archived: boolean | null
  readonly task_id: string | null
  readonly merged_archive: boolean
  readonly replaced_by_child: boolean
}

/** 原始 Issue 以首次接单入窗；同仓库同引用的后续接单与受控拆分仅提供交付和介入证据。 */
export async function readOriginalIssueNodes(
  query: QueryRunner,
  repoId: string | null,
  since: string,
  until: string,
): Promise<readonly IssueNodeRow[]> {
  return (await query(
    `WITH RECURSIVE attempts AS (
       SELECT w.id, first_value(w.id) OVER issue_order AS first_id,
              first_value(w.created_at) OVER issue_order AS first_at,
              row_number() OVER (PARTITION BY w.repo_id, w.external_issue
                                 ORDER BY w.created_at DESC, w.id DESC) = 1 AS latest_attempt
       FROM managed_workflow w
       WHERE w.external_issue IS NOT NULL AND ($1::uuid IS NULL OR w.repo_id=$1)
         AND w.created_at <= $3::timestamptz
         AND NOT EXISTS (SELECT 1 FROM managed_workflow_event b
                         WHERE b.workflow_id=w.id AND b.type='ManagedWorkflowBound'
                           AND b.occurred_at <= $3 AND b.payload->>'parentWorkflowId' IS NOT NULL)
       WINDOW issue_order AS (PARTITION BY w.repo_id, w.external_issue ORDER BY w.created_at, w.id)
     ), family(first_id, latest_attempt, id) AS (
       SELECT first_id, latest_attempt, id FROM attempts
       WHERE first_at >= $2::timestamptz AND first_at < $3
       UNION
       SELECT f.first_id, f.latest_attempt, b.workflow_id
       FROM family f JOIN managed_workflow_event b ON b.payload->>'parentWorkflowId'=f.id::text
       WHERE b.type='ManagedWorkflowBound' AND b.occurred_at <= $3
     )
     SELECT f.first_id, f.latest_attempt, w.id AS workflow_id, w.repo_id,
            r.autonomy_preset, r.remote_url, r.default_branch, w.completion_target, w.created_at::text,
            (SELECT b.payload->'intakeAutonomyCohort' FROM managed_workflow_event b
             WHERE b.workflow_id=w.id AND b.type='ManagedWorkflowBound' AND b.occurred_at <= $3
             ORDER BY b.seq LIMIT 1) AS stamp,
            CASE WHEN w.status='DONE' AND w.updated_at <= $3
                 AND EXISTS (SELECT 1 FROM managed_workflow_node active
                             WHERE active.workflow_id=w.id AND active.graph_version=w.current_graph_version
                               AND active.created_at <= w.updated_at)
                 THEN ceil(extract(epoch FROM w.updated_at) * 1000)::float8 END AS done_ms,
            EXISTS (SELECT 1 FROM managed_workflow_event e
                    WHERE e.workflow_id=w.id AND e.occurred_at <= $3
                      AND ((e.type IN ('ManagedWorkflowRetryRequested','ManagedWorkflowCancelled')
                            AND e.payload->'automated' IS DISTINCT FROM 'true'::jsonb)
                           OR (e.type='ManagedWorkflowBound' AND e.payload->'operatorRedrive'='true'::jsonb)))
              AS workflow_intervention,
            n.id AS node_id, n.graph_version=w.current_graph_version AS required_node,
            (n.status='ARCHIVED' AND (
              n.updated_at <= w.updated_at OR n_origin.updated_at <= w.updated_at
            )) AS archived,
            COALESCE(n.ticket_task_id, n_origin.ticket_task_id) AS task_id,
            EXISTS (SELECT 1 FROM managed_workflow_evidence a
                    JOIN managed_action_intent i ON i.task_id=t.id AND i.action='merge_pr'
                      AND i.head_sha=a.input_commit AND i.pr_number::text=a.evidence#>>'{remote_pr,number}'
                    JOIN managed_check_target ct ON ct.task_id=t.id AND ct.repo_id=w.repo_id
                      AND ct.status='READY' AND ct.updated_at <= a.created_at
                      AND ct.head_sha=i.head_sha AND ct.pr_number=i.pr_number
                      AND ct.remote_url=i.remote_url AND ct.base_branch=i.base_branch
                      AND ct.pr_url=a.evidence#>>'{remote_pr,url}'
                    JOIN managed_action_outbox o ON o.action_intent_id=i.id AND o.status='SUCCEEDED'
                      AND o.result#>>'{merge,merge_sha}'=a.result->>'merge_sha'
                      AND o.result#>>'{merge,head_sha}'=i.head_sha
                      AND o.result#>>'{merge,pr_number}'=i.pr_number::text
                      AND o.updated_at <= a.created_at
                    JOIN managed_execution_permit p ON p.id=o.permit_id AND p.action_intent_id=i.id
                      AND p.status='CONSUMED' AND p.issued_at <= o.updated_at
                    WHERE t.completion_target='merged' AND t.status='DONE' AND t.updated_at <= w.updated_at
                      AND a.workflow_id=w.id
                      AND (
                        (a.node_id=n.id AND a.graph_version=n.graph_version)
                        OR (n_origin.id IS NOT NULL AND a.node_id=n_origin.id AND a.graph_version=n_origin.graph_version)
                      )
                      AND a.stage='archive' AND a.created_at <= w.updated_at AND a.created_at <= $3
                      AND (a.status='VALID' OR a.invalidated_at > $3)
                      AND a.evidence->>'ticket_task_id'=t.id::text
                      AND a.evidence#>>'{remote_pr,disposition}'='MERGED'
                      AND a.evidence#>'{remote_pr,merged}'='true'::jsonb
                      AND a.evidence#>>'{remote_pr,state}'='closed'
                      AND a.evidence#>>'{remote_pr,url}'=o.result#>>'{merge,url}'
                      AND a.evidence#>>'{remote_pr,headSha}'=a.input_commit
                      AND a.evidence#>>'{remote_pr,mergeSha}'=a.result->>'merge_sha'
                      AND a.result->>'merge_sha' ~ '^[0-9a-f]{40}$'
                    ) AS merged_archive,
            EXISTS (SELECT 1 FROM managed_ticket_event e
                    JOIN managed_workflow_event b ON b.workflow_id::text=e.payload->>'childWorkflowId'
                      AND b.type='ManagedWorkflowBound' AND b.payload->>'parentWorkflowId'=w.id::text
                      AND b.payload->>'parentTaskId'=t.id::text AND b.occurred_at <= $3
                    WHERE t.status='CANCELLED' AND t.updated_at <= w.updated_at
                      AND e.task_id=t.id AND e.type='ManagedSupervisorReplanCompleted'
                      AND e.payload->>'outcome'='delivered' AND e.occurred_at <= w.updated_at AND e.occurred_at <= $3) AS replaced_by_child
     FROM family f JOIN managed_workflow w ON w.id=f.id
     JOIN repo r ON r.id=w.repo_id
     LEFT JOIN managed_workflow_node n ON n.workflow_id=w.id AND n.created_at <= $3
     LEFT JOIN LATERAL (
       SELECT prev.id, prev.graph_version, prev.ticket_task_id, prev.updated_at
       FROM managed_workflow_node prev
       WHERE n.ticket_task_id IS NULL
         AND n.status='ARCHIVED'
         AND prev.workflow_id=n.workflow_id
         AND prev.node_key=n.node_key
         AND prev.graph_version < n.graph_version
         AND prev.ticket_task_id IS NOT NULL
         AND prev.created_at <= $3
       ORDER BY prev.graph_version DESC
       LIMIT 1
     ) n_origin ON TRUE
     LEFT JOIN managed_ticket_task t ON t.id=COALESCE(n.ticket_task_id, n_origin.ticket_task_id) AND t.created_at <= $3
     ORDER BY f.first_id, w.created_at, w.id`,
    [repoId, since, until],
  )) as unknown as readonly IssueNodeRow[]
}

export interface IssueTaskAudit {
  readonly provenance: DataProvenance
  readonly humanAction: boolean
  readonly evidenceAuditStatus: EvidenceAuditStatus
  readonly reconstructible: boolean
  readonly mixedVersion: boolean
  readonly runtimeVersion: string
  readonly runtimeDigest: string | null
}

export interface MergedIssueCohort {
  readonly total: number
  readonly matured: number
  readonly unmatured: number
  readonly on_time_unattended: number
  readonly eventual_unattended: number
  readonly on_time_rate: number | null
  readonly eventual_rate: number | null
}

export interface MergedOriginalIssueMetrics {
  readonly production_all_issues: MergedIssueCohort
  readonly runtime_filter: { readonly version: string | null; readonly digest: string | null }
  readonly intake_targets: Readonly<Record<Target, number>>
  readonly authorized_cohort: MergedIssueCohort
  readonly all_merged_targets: MergedIssueCohort
  readonly all_issues: MergedIssueCohort
}

interface IssueOutcome {
  readonly production: boolean
  readonly target: Target
  readonly eligible: boolean
  readonly version: string
  readonly digest: string | null
  readonly mixed: boolean
  readonly matured: boolean
  readonly onTime: boolean
  readonly eventual: boolean
}

function intakeLabel(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

export function originalIssueOutcomes(
  nodes: readonly IssueNodeRow[],
  audits: ReadonlyMap<string, IssueTaskAudit>,
  intake: (row: IssueNodeRow) => IntakeAutonomyCohortSnapshot,
  endMs: number,
  defaultDeliverySloMs: number,
): IssueOutcome[] {
  const groups = new Map<string, IssueNodeRow[]>()
  for (const node of nodes) {
    const rows = groups.get(node.first_id)
    if (rows === undefined) groups.set(node.first_id, [node])
    else rows.push(node)
  }
  const issues: IssueOutcome[] = []
  for (const rows of groups.values()) {
    const first = rows.find((r) => r.workflow_id === r.first_id)
    if (first === undefined) throw new Error('原始 Issue 缺少首次接单 workflow')
    const cohort = intake(first)
    const maturity = evaluateTaskMaturity({
      createdAtIso: first.created_at,
      cohort,
      endMs,
      defaultDeliverySloMs,
    })
    const version = intakeLabel(cohort.runtime_version) ?? 'unknown'
    const digest = intakeLabel(cohort.runtime_digest)
    let mixed = false
    let production = true
    let unattended = first.completion_target === 'merged' && cohort.completion_target === 'merged'
    let mergedLeaf = false
    let finishedAt = 0
    for (const row of rows) {
      const audit = row.task_id === null ? undefined : audits.get(row.task_id)
      if (
        detectTaskProvenance({ cohort: row.stamp ?? cohort, remoteUrl: row.remote_url })
          .provenance !== 'production' ||
        (audit !== undefined && audit.provenance !== 'production')
      )
        production = false
      if (
        row.workflow_intervention ||
        (row.task_id !== null &&
          (audit === undefined ||
            audit.humanAction ||
            !audit.reconstructible ||
            audit.evidenceAuditStatus !== 'VERIFIED'))
      )
        unattended = false
      if (
        (intakeLabel(row.stamp?.runtime_version) ?? 'unknown') !== version ||
        intakeLabel(row.stamp?.runtime_digest) !== digest ||
        (audit !== undefined &&
          (audit.mixedVersion ||
            audit.runtimeVersion !== version ||
            audit.runtimeDigest !== digest))
      )
        mixed = true
      if (!row.latest_attempt) continue
      if (row.done_ms === null || row.completion_target !== 'merged' || row.node_id === null)
        unattended = false
      else finishedAt = Math.max(finishedAt, row.done_ms)
      if (!row.required_node) continue
      if (row.task_id === null || !row.archived || (!row.merged_archive && !row.replaced_by_child))
        unattended = false
      if (row.merged_archive) mergedLeaf = true
    }
    const eventual = unattended && mergedLeaf
    issues.push({
      production,
      target: first.completion_target,
      eligible:
        cohort.completion_target === first.completion_target && cohort.auto_delivery_eligible,
      version,
      digest,
      mixed,
      matured: maturity.isMatured,
      eventual,
      onTime: eventual && finishedAt <= Date.parse(maturity.maturityDeadlineAt),
    })
  }
  return issues
}

export function summarizeMergedOriginalIssues(
  issues: readonly IssueOutcome[],
  version?: string,
  digest?: string | null,
): MergedOriginalIssueMetrics {
  const filtered = issues.filter(
    (i) =>
      (version === undefined || i.version === version) &&
      (digest === undefined || i.digest === digest),
  )
  const scoped = version !== undefined || digest !== undefined
  function summarize(group: readonly IssueOutcome[]): MergedIssueCohort {
    const matured = group.filter((i) => i.matured)
    const eligible = matured.filter((i) => !scoped || !i.mixed)
    const onTime = eligible.filter((i) => i.onTime).length
    const eventual = eligible.filter((i) => i.eventual).length
    return {
      total: group.length,
      matured: matured.length,
      unmatured: group.length - matured.length,
      on_time_unattended: onTime,
      eventual_unattended: eventual,
      on_time_rate: matured.length ? onTime / matured.length : null,
      eventual_rate: matured.length ? eventual / matured.length : null,
    }
  }
  const merged = filtered.filter((i) => i.target === 'merged')
  return {
    runtime_filter: { version: version ?? null, digest: digest ?? null },
    intake_targets: {
      branch_ready: filtered.filter((i) => i.target === 'branch_ready').length,
      pr_ready: filtered.filter((i) => i.target === 'pr_ready').length,
      merged: merged.length,
    },
    authorized_cohort: summarize(merged.filter((i) => i.eligible)),
    all_merged_targets: summarize(merged),
    all_issues: summarize(filtered),
    production_all_issues: summarize(filtered.filter((issue) => issue.production)),
  }
}
