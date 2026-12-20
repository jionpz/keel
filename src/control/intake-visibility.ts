/** GitHub Issue 的本地接入投影，供 CLI、控制台和 Automation API 读取。 */

import { asRole } from '../fact/db.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'

export type IntakeVisibilityStatus = 'queued_capacity' | 'blocked_dependency' | 'filtered_out'

export interface IntakeStatusInput {
  readonly repoId: string
  readonly issueNumber: number
  readonly issueTitle: string
  readonly status: IntakeVisibilityStatus
  readonly reason: string
  readonly blockerNumbers?: readonly number[]
  readonly activeCount?: number | null
  readonly concurrencyLimit?: number | null
  readonly now: string
}

export interface QueueStatusRepoSummary {
  readonly id: string
  readonly provider: string
  readonly remote_url: string
  readonly default_branch: string
  readonly issue_label: string
  readonly issue_dependency_check: string
}

export interface ActiveQueueItem {
  readonly engine: 'managed'
  readonly id: string
  readonly status: string
  readonly external_ref: string | null
  readonly title: string
  readonly updated_at: string
}

export interface IntakeVisibilityItem {
  readonly issue_number: number
  readonly issue_title: string
  readonly status: IntakeVisibilityStatus
  readonly reason: string
  readonly blocker_numbers: readonly number[]
  readonly active_count: number | null
  readonly concurrency_limit: number | null
  readonly comment_id: number | null
  readonly first_seen_at: string
  readonly updated_at: string
}

export interface GovernanceSamplesSummary {
  readonly completed_workflows: number
  readonly delegated_decisions: number
  readonly human_confirmed_decisions: number
  readonly uncertain_or_failed_actions: number
}

export interface RepoQueueStatus {
  readonly repo: QueueStatusRepoSummary
  readonly counts: {
    readonly running: number
    readonly ready: number
    readonly paused: number
    readonly waiting_external: number
    readonly waiting_human: number
    readonly active_workflows: number
    readonly queued_capacity: number
    readonly blocked_dependency: number
    readonly filtered_out: number
  }
  readonly running: readonly ActiveQueueItem[]
  readonly ready: readonly ActiveQueueItem[]
  readonly paused: readonly ActiveQueueItem[]
  readonly waiting_external: readonly ActiveQueueItem[]
  readonly waiting_human: readonly ActiveQueueItem[]
  readonly queued_capacity: readonly IntakeVisibilityItem[]
  readonly blocked_dependency: readonly IntakeVisibilityItem[]
  readonly filtered_out: readonly IntakeVisibilityItem[]
  readonly governance_samples: GovernanceSamplesSummary
}

export type QueueQueryFn = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function normalizeBlockerNumbers(raw: readonly number[] | undefined): readonly number[] {
  if (raw === undefined || raw.length === 0) return []
  const unique = new Set<number>()
  for (const n of raw) {
    if (Number.isInteger(n) && n > 0) unique.add(n)
  }
  return [...unique].sort((a, b) => a - b)
}

function normalizeNullableInt(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

export async function recordIssueIntakeStatus(input: IntakeStatusInput): Promise<void> {
  await asRole('keel_control', async (client) => {
    await client.query(
      `INSERT INTO repo_issue_intake_status (
         repo_id, issue_number, issue_title, status, reason, blocker_numbers,
         active_count, concurrency_limit, first_seen_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $9)
       ON CONFLICT (repo_id, issue_number) DO UPDATE SET
         issue_title = EXCLUDED.issue_title,
         status = EXCLUDED.status,
         reason = EXCLUDED.reason,
         blocker_numbers = EXCLUDED.blocker_numbers,
         active_count = EXCLUDED.active_count,
         concurrency_limit = EXCLUDED.concurrency_limit,
         updated_at = EXCLUDED.updated_at`,
      [
        input.repoId,
        input.issueNumber,
        input.issueTitle,
        input.status,
        input.reason,
        JSON.stringify(normalizeBlockerNumbers(input.blockerNumbers)),
        normalizeNullableInt(input.activeCount),
        normalizeNullableInt(input.concurrencyLimit),
        input.now,
      ],
    )
  })
}

export async function clearIssueIntakeStatus(
  repoId: string,
  issueNumber: number,
): Promise<boolean> {
  return asRole('keel_control', async (client) => {
    const result = await client.query(
      'DELETE FROM repo_issue_intake_status WHERE repo_id = $1 AND issue_number = $2',
      [repoId, issueNumber],
    )
    return result.rowCount === 1
  })
}

/** 批量清理某仓库内已接单或已存在工作流的 Issue 接入投影，将千单清理事务由 N 次降至 1 次。 */
export async function clearIssueIntakeStatusesBatch(
  repoId: string,
  issueNumbers: readonly number[],
): Promise<number> {
  const unique = normalizeBlockerNumbers(issueNumbers)
  if (unique.length === 0) return 0
  return asRole('keel_control', async (client) => {
    const result = await client.query(
      'DELETE FROM repo_issue_intake_status WHERE repo_id = $1 AND issue_number = ANY($2::int[])',
      [repoId, [...unique]],
    )
    return result.rowCount ?? 0
  })
}

/** 每轮扫描完某仓库后，清掉已关闭或已摘除目标 label 的排队/阻塞记录。 */
export async function pruneClosedOrUnlabeledIntakeStatuses(
  repoId: string,
  openLabeledIssueNumbers: readonly number[],
): Promise<number> {
  return asRole('keel_control', async (client) => {
    const res = await client.query(
      `DELETE FROM repo_issue_intake_status
       WHERE repo_id = $1
         AND status IN ('queued_capacity', 'blocked_dependency')
         AND NOT (issue_number = ANY($2::int[]))`,
      [repoId, [...openLabeledIssueNumbers]],
    )
    return res.rowCount ?? 0
  })
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' ? value : ''
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function asNumberArray(value: unknown): readonly number[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is number => typeof item === 'number' && Number.isInteger(item),
    )
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is number => typeof item === 'number' && Number.isInteger(item),
        )
      }
    } catch {
      return []
    }
  }
  return []
}

function requestHeadline(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return firstLine.slice(0, 200)
}

/**
 * 共享只读队列视图查询：接受任意 `QueueQueryFn`，使 Console 既可复用 `deps.query`
 * （兼容注入假查询的单元测试），也可由 CLI 经 `keel_control` 只读查询。
 */
export async function queryRepoQueueStatusWithQuery(
  queryFn: QueueQueryFn,
  repoIdOrRemoteUrl: string,
): Promise<RepoQueueStatus | null> {
  const key = repoIdOrRemoteUrl.trim()
  if (key === '') return null

  const repoRows = UUID_RE.test(key)
    ? await queryFn(
        `SELECT id, provider, remote_url, default_branch, issue_label, issue_dependency_check
         FROM repo WHERE id = $1 LIMIT 1`,
        [key],
      )
    : await queryFn(
        `SELECT id, provider, remote_url, default_branch, issue_label, issue_dependency_check
         FROM repo
         WHERE remote_url = $1 OR regexp_replace(regexp_replace(remote_url, '/+$', ''), '\\.git$', '', 'i') = $2
         ORDER BY created_at, id
         LIMIT 1`,
        [key, normalizeRemoteUrl(key)],
      )

  const repoRow = repoRows[0]
  if (repoRow === undefined) return null

  const repo: QueueStatusRepoSummary = {
    id: asString(repoRow.id),
    provider: asString(repoRow.provider),
    remote_url: asString(repoRow.remote_url),
    default_branch: asString(repoRow.default_branch, 'main'),
    issue_label: asString(repoRow.issue_label, 'keel'),
    issue_dependency_check: asString(repoRow.issue_dependency_check, 'on'),
  }

  const managedRows = await queryFn(
    `SELECT w.id, w.status, w.external_issue, w.request, w.updated_at,
            EXISTS (
              SELECT 1
              FROM managed_workflow_node n
              LEFT JOIN managed_ticket_task t ON t.id = n.ticket_task_id
              LEFT JOIN managed_decision_request d
                ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision
              WHERE n.workflow_id = w.id
                AND n.graph_version = w.current_graph_version
                AND (
                  n.status = 'WAITING_HUMAN'
                  OR t.status = 'WAITING_HUMAN'
                  OR d.status = 'WAITING_HUMAN'
                )
            ) AS has_waiting_human
     FROM managed_workflow w
     WHERE w.repo_id = $1
       AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
     ORDER BY w.updated_at DESC, w.id ASC`,
    [repo.id],
  )
  const intakeRows = await queryFn(
    `SELECT issue_number, issue_title, status, reason, blocker_numbers,
            active_count, concurrency_limit, comment_id::text AS comment_id,
            first_seen_at, updated_at
     FROM repo_issue_intake_status
     WHERE repo_id = $1
     ORDER BY issue_number ASC`,
    [repo.id],
  )
  const sampleRows = await queryFn(
    `SELECT
       (SELECT count(*)::int FROM public.managed_workflow
        WHERE repo_id = $1 AND status = 'DONE') AS completed_workflows,
       (SELECT count(*)::int FROM public.managed_decision_resolution dr
        JOIN public.managed_decision_request dq
          ON dq.id = dr.request_id AND dq.revision = dr.request_revision
        WHERE dq.repo_id = $1 AND dr.disposition = 'delegated') AS delegated_decisions,
       (SELECT count(*)::int FROM public.managed_decision_resolution dr
        JOIN public.managed_decision_request dq
          ON dq.id = dr.request_id AND dq.revision = dr.request_revision
        WHERE dq.repo_id = $1 AND dr.disposition = 'human_confirmed') AS human_confirmed_decisions,
       (SELECT count(*)::int FROM public.managed_action_outbox ao
        JOIN public.managed_action_intent ai ON ai.id = ao.action_intent_id
        WHERE ai.repo_id = $1 AND ao.status IN ('UNCERTAIN', 'FAILED')) AS uncertain_or_failed_actions`,
    [repo.id],
  )
  const sampleRow = sampleRows[0]

  const running: ActiveQueueItem[] = []
  const ready: ActiveQueueItem[] = []
  const paused: ActiveQueueItem[] = []
  const waitingExternal: ActiveQueueItem[] = []
  const waitingHuman: ActiveQueueItem[] = []

  for (const row of managedRows) {
    const status = asString(row.status)
    const isWaitingHuman = status === 'WAITING_HUMAN' || row.has_waiting_human === true
    const item: ActiveQueueItem = {
      engine: 'managed',
      id: asString(row.id),
      status: isWaitingHuman ? 'WAITING_HUMAN' : status,
      external_ref: row.external_issue === null ? null : asString(row.external_issue) || null,
      title: requestHeadline(row.request),
      updated_at: asIsoString(row.updated_at),
    }
    if (isWaitingHuman) {
      waitingHuman.push(item)
    } else if (status === 'RUNNING' || status === 'ROUTING') {
      running.push(item)
    } else if (status === 'READY') {
      ready.push(item)
    } else if (status === 'PAUSED') {
      paused.push(item)
    } else {
      waitingExternal.push(item)
    }
  }

  const queuedCapacity: IntakeVisibilityItem[] = []
  const blockedDependency: IntakeVisibilityItem[] = []
  const filteredOut: IntakeVisibilityItem[] = []

  for (const row of intakeRows) {
    const status = asString(row.status) as IntakeVisibilityStatus
    const item: IntakeVisibilityItem = {
      issue_number: asNullableNumber(row.issue_number) ?? 0,
      issue_title: asString(row.issue_title),
      status,
      reason: asString(row.reason),
      blocker_numbers: asNumberArray(row.blocker_numbers),
      active_count: asNullableNumber(row.active_count),
      concurrency_limit: asNullableNumber(row.concurrency_limit),
      comment_id: asNullableNumber(row.comment_id),
      first_seen_at: asIsoString(row.first_seen_at),
      updated_at: asIsoString(row.updated_at),
    }
    if (status === 'queued_capacity') queuedCapacity.push(item)
    else if (status === 'blocked_dependency') blockedDependency.push(item)
    else if (status === 'filtered_out') filteredOut.push(item)
  }

  const activeWorkflows =
    running.length + ready.length + paused.length + waitingExternal.length + waitingHuman.length

  return {
    repo,
    counts: {
      running: running.length,
      ready: ready.length,
      paused: paused.length,
      waiting_external: waitingExternal.length,
      waiting_human: waitingHuman.length,
      active_workflows: activeWorkflows,
      queued_capacity: queuedCapacity.length,
      blocked_dependency: blockedDependency.length,
      filtered_out: filteredOut.length,
    },
    running,
    ready,
    paused,
    waiting_external: waitingExternal,
    waiting_human: waitingHuman,
    queued_capacity: queuedCapacity,
    blocked_dependency: blockedDependency,
    filtered_out: filteredOut,
    governance_samples: {
      completed_workflows: asNullableNumber(sampleRow?.completed_workflows) ?? 0,
      delegated_decisions: asNullableNumber(sampleRow?.delegated_decisions) ?? 0,
      human_confirmed_decisions: asNullableNumber(sampleRow?.human_confirmed_decisions) ?? 0,
      uncertain_or_failed_actions: asNullableNumber(sampleRow?.uncertain_or_failed_actions) ?? 0,
    },
  }
}

export async function queryRepoQueueStatus(
  repoIdOrRemoteUrl: string,
): Promise<RepoQueueStatus | null> {
  return asRole('keel_control', (client) =>
    queryRepoQueueStatusWithQuery(
      (sql, params) => client.query(sql, [...params]).then((r) => r.rows),
      repoIdOrRemoteUrl,
    ),
  )
}
