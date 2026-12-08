/**
 * R5（#248）：GitHub Issue 接入排队 / 阻塞 / 过滤原因可见性与原地状态评论同步。
 *
 * 设计约束：
 *   - 单 Issue 只有一条带稳定标记 `<!-- keel:v1 kind=intake_status repo=<uuid> issue=<n> -->` 的评论；
 *   - 渲染内容不包含会每轮漂移的时间戳，通过 `rendered_digest = sha256Text(body)` 判等，
 *     状态与参数未变化时绝不发起 GitHub 写请求；
 *   - 只读队列查询 `queryRepoQueueStatusWithQuery` 共享给 CLI、Console API 与 Automation API。
 */

import type { IssueGateway } from '../contracts/issue-gateway.js'
import { asRole } from '../fact/db.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'
import { sha256Text } from '../shared/canonical-json.js'

export type IntakeVisibilityStatus = 'queued_capacity' | 'blocked_dependency' | 'filtered_out'

export type IssueWritebackMode = 'off' | 'comment' | 'comment_and_close'

export interface SyncIssueIntakeVisibilityInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly issueNumber: number
  readonly issueTitle: string
  readonly status: IntakeVisibilityStatus
  readonly reason: string
  readonly blockerNumbers?: readonly number[]
  readonly activeCount?: number | null
  readonly concurrencyLimit?: number | null
  readonly issueWriteback?: IssueWritebackMode
  readonly gateway?: IssueGateway
  readonly now: string
}

export interface SyncIssueIntakeVisibilityOutcome {
  readonly action: 'unchanged' | 'created' | 'updated' | 'adopted' | 'db_only' | 'comment_error'
  readonly commentId: number | null
  readonly digest: string
  readonly errorDetail?: string
}

export interface ClearIssueIntakeStatusOptions {
  readonly resolution: 'accepted' | 'removed'
  readonly issueWriteback?: IssueWritebackMode
  readonly gateway?: IssueGateway
}

export interface QueueStatusRepoSummary {
  readonly id: string
  readonly provider: string
  readonly remote_url: string
  readonly default_branch: string
  readonly ingress_engine: string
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

export function intakeStatusMarker(repoId: string, issueNumber: number): string {
  return `<!-- keel:v1 kind=intake_status repo=${repoId} issue=${issueNumber} -->`
}

function normalizeBlockerNumbers(raw: readonly number[] | undefined): readonly number[] {
  if (raw === undefined || raw.length === 0) return []
  const unique = new Set<number>()
  for (const n of raw) {
    if (Number.isInteger(n) && n > 0) unique.add(n)
  }
  return [...unique].sort((a, b) => a - b)
}

/**
 * 渲染 GitHub Issue 接入可见性评论。
 * 正文刻意不包含会每轮变化的时间字段，确保相同状态连续扫描产生完全相同的 SHA-256 摘要。
 */
export function renderIntakeStatusComment(input: {
  readonly repoId: string
  readonly issueNumber: number
  readonly status: IntakeVisibilityStatus
  readonly reason: string
  readonly blockerNumbers?: readonly number[]
  readonly activeCount?: number | null
  readonly concurrencyLimit?: number | null
}): string {
  const marker = intakeStatusMarker(input.repoId, input.issueNumber)
  const blockers = normalizeBlockerNumbers(input.blockerNumbers)
  const lines: string[] = []
  if (input.status === 'queued_capacity') {
    lines.push('**Keel 接单状态：等名额（Queued / 并发槽位已满）**')
    if (
      typeof input.activeCount === 'number' &&
      typeof input.concurrencyLimit === 'number' &&
      input.concurrencyLimit > 0
    ) {
      lines.push(
        `- 当前并发占用：\`${input.activeCount} / ${input.concurrencyLimit}\`，将在空出名额后的下一轮自动接单。`,
      )
    }
    lines.push(`- 说明：${input.reason}`)
  } else if (input.status === 'blocked_dependency') {
    const refs = blockers.map((n) => `#${n}`).join('、')
    lines.push(
      refs.length > 0
        ? `**Keel 接单状态：等前置 ${refs}（Blocked by Dependencies）**`
        : '**Keel 接单状态：等前置（Blocked by Dependencies）**',
    )
    lines.push(`- 阻塞依赖：${refs.length > 0 ? refs : '存在未关闭的前置依赖 Issue'}`)
    lines.push(`- 说明：${input.reason}，全部关闭后将自动解除阻塞并接单。`)
  } else {
    lines.push(`**Keel 接单状态：不接（${input.reason}）**`)
    lines.push('- 说明：满足仓库接单规则后，可在下一轮重新进入调度。')
  }
  lines.push('', marker)
  return lines.join('\n')
}

export function renderAcceptedIntakeComment(repoId: string, issueNumber: number): string {
  return [
    '**Keel 接单状态：已接单开始处理**',
    '- 该 Issue 已离开等待队列，后续进展将通过常规工作流回写评论同步。',
    '',
    intakeStatusMarker(repoId, issueNumber),
  ].join('\n')
}

function normalizeNullableInt(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

/**
 * 同步单个未建单 Issue 的接入可见性记录与 GitHub 状态评论。
 * 同一内容摘要已同步且存在 comment_id 时，只刷新 `updated_at`，零 GitHub 写请求。
 */
export async function syncIssueIntakeVisibility(
  input: SyncIssueIntakeVisibilityInput,
): Promise<SyncIssueIntakeVisibilityOutcome> {
  const blockerNumbers = normalizeBlockerNumbers(input.blockerNumbers)
  const activeCount = normalizeNullableInt(input.activeCount)
  const concurrencyLimit = normalizeNullableInt(input.concurrencyLimit)
  const body = renderIntakeStatusComment({
    repoId: input.repoId,
    issueNumber: input.issueNumber,
    status: input.status,
    reason: input.reason,
    blockerNumbers,
    activeCount,
    concurrencyLimit,
  })
  const digest = sha256Text(body)
  const marker = intakeStatusMarker(input.repoId, input.issueNumber)

  const existing = await asRole('keel_control', async (client) => {
    const res = await client.query<{
      comment_id: string | null
      rendered_digest: string | null
    }>(
      `SELECT comment_id::text AS comment_id, rendered_digest
       FROM repo_issue_intake_status
       WHERE repo_id = $1 AND issue_number = $2`,
      [input.repoId, input.issueNumber],
    )
    return res.rows[0]
  })

  const existingCommentId =
    existing?.comment_id !== null && existing?.comment_id !== undefined
      ? Number(existing.comment_id)
      : null

  const writebackEnabled = input.issueWriteback !== 'off' && input.gateway !== undefined

  if (writebackEnabled && existingCommentId !== null && existing?.rendered_digest === digest) {
    await upsertIntakeStatusRow({
      repoId: input.repoId,
      issueNumber: input.issueNumber,
      issueTitle: input.issueTitle,
      status: input.status,
      reason: input.reason,
      blockerNumbers,
      activeCount,
      concurrencyLimit,
      commentId: existingCommentId,
      renderedDigest: digest,
      now: input.now,
    })
    return { action: 'unchanged', commentId: existingCommentId, digest }
  }

  if (!writebackEnabled || input.gateway === undefined) {
    await upsertIntakeStatusRow({
      repoId: input.repoId,
      issueNumber: input.issueNumber,
      issueTitle: input.issueTitle,
      status: input.status,
      reason: input.reason,
      blockerNumbers,
      activeCount,
      concurrencyLimit,
      commentId: existingCommentId,
      renderedDigest: existing?.rendered_digest ?? null,
      now: input.now,
    })
    return { action: 'db_only', commentId: existingCommentId, digest }
  }

  let targetCommentId = existingCommentId
  let adoptedMatchingDigest = false
  if (targetCommentId === null) {
    const listed = await input.gateway.listIssueComments(input.remoteUrl, input.issueNumber)
    if (listed.ok) {
      const matched = listed.value.comments.filter((c) => c.body.includes(marker))
      const latest = matched.at(-1)
      if (latest !== undefined) {
        targetCommentId = latest.id
        if (sha256Text(latest.body) === digest) {
          adoptedMatchingDigest = true
        }
      }
    }
  }

  if (targetCommentId !== null && adoptedMatchingDigest) {
    await upsertIntakeStatusRow({
      repoId: input.repoId,
      issueNumber: input.issueNumber,
      issueTitle: input.issueTitle,
      status: input.status,
      reason: input.reason,
      blockerNumbers,
      activeCount,
      concurrencyLimit,
      commentId: targetCommentId,
      renderedDigest: digest,
      now: input.now,
    })
    return { action: 'adopted', commentId: targetCommentId, digest }
  }

  if (targetCommentId !== null && input.gateway.updateIssueComment !== undefined) {
    const updated = await input.gateway.updateIssueComment(input.remoteUrl, targetCommentId, body)
    if (updated.ok) {
      await upsertIntakeStatusRow({
        repoId: input.repoId,
        issueNumber: input.issueNumber,
        issueTitle: input.issueTitle,
        status: input.status,
        reason: input.reason,
        blockerNumbers,
        activeCount,
        concurrencyLimit,
        commentId: updated.value.id,
        renderedDigest: digest,
        now: input.now,
      })
      return { action: 'updated', commentId: updated.value.id, digest }
    }
    // 评论若在远端被手工删掉（NOT_FOUND），清掉旧 id 并重新创建一条
    if (updated.error.kind !== 'NOT_FOUND') {
      await upsertIntakeStatusRow({
        repoId: input.repoId,
        issueNumber: input.issueNumber,
        issueTitle: input.issueTitle,
        status: input.status,
        reason: input.reason,
        blockerNumbers,
        activeCount,
        concurrencyLimit,
        commentId: targetCommentId,
        renderedDigest: existing?.rendered_digest ?? null,
        now: input.now,
      })
      return {
        action: 'comment_error',
        commentId: targetCommentId,
        digest,
        errorDetail: updated.error.detail,
      }
    }
    targetCommentId = null
  }

  const created = await input.gateway.createIssueComment(input.remoteUrl, input.issueNumber, body)
  if (!created.ok) {
    await upsertIntakeStatusRow({
      repoId: input.repoId,
      issueNumber: input.issueNumber,
      issueTitle: input.issueTitle,
      status: input.status,
      reason: input.reason,
      blockerNumbers,
      activeCount,
      concurrencyLimit,
      commentId: targetCommentId,
      renderedDigest: existing?.rendered_digest ?? null,
      now: input.now,
    })
    return {
      action: 'comment_error',
      commentId: targetCommentId,
      digest,
      errorDetail: created.error.detail,
    }
  }

  await upsertIntakeStatusRow({
    repoId: input.repoId,
    issueNumber: input.issueNumber,
    issueTitle: input.issueTitle,
    status: input.status,
    reason: input.reason,
    blockerNumbers,
    activeCount,
    concurrencyLimit,
    commentId: created.value.id,
    renderedDigest: digest,
    now: input.now,
  })
  return { action: 'created', commentId: created.value.id, digest }
}

async function upsertIntakeStatusRow(params: {
  readonly repoId: string
  readonly issueNumber: number
  readonly issueTitle: string
  readonly status: IntakeVisibilityStatus
  readonly reason: string
  readonly blockerNumbers: readonly number[]
  readonly activeCount: number | null
  readonly concurrencyLimit: number | null
  readonly commentId: number | null
  readonly renderedDigest: string | null
  readonly now: string
}): Promise<void> {
  await asRole('keel_control', async (client) => {
    await client.query(
      `INSERT INTO repo_issue_intake_status (
         repo_id, issue_number, issue_title, status, reason, blocker_numbers,
         active_count, concurrency_limit, comment_id, rendered_digest, first_seen_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $11)
       ON CONFLICT (repo_id, issue_number) DO UPDATE SET
         issue_title = EXCLUDED.issue_title,
         status = EXCLUDED.status,
         reason = EXCLUDED.reason,
         blocker_numbers = EXCLUDED.blocker_numbers,
         active_count = EXCLUDED.active_count,
         concurrency_limit = EXCLUDED.concurrency_limit,
         comment_id = EXCLUDED.comment_id,
         rendered_digest = EXCLUDED.rendered_digest,
         updated_at = EXCLUDED.updated_at`,
      [
        params.repoId,
        params.issueNumber,
        params.issueTitle,
        params.status,
        params.reason,
        JSON.stringify(params.blockerNumbers),
        params.activeCount,
        params.concurrencyLimit,
        params.commentId,
        params.renderedDigest,
        params.now,
      ],
    )
  })
}

/**
 * Issue 被正式接单或退出等待时清理 `repo_issue_intake_status`；
 * 若此前曾发布过排队/阻塞状态评论且允许原地更新，同步更新为「已接单开始处理」。
 */
export async function clearIssueIntakeStatus(
  repoId: string,
  remoteUrl: string,
  issueNumber: number,
  options: ClearIssueIntakeStatusOptions,
): Promise<boolean> {
  const deleted = await asRole('keel_control', async (client) => {
    const res = await client.query<{ comment_id: string | null }>(
      `DELETE FROM repo_issue_intake_status
       WHERE repo_id = $1 AND issue_number = $2
       RETURNING comment_id::text AS comment_id`,
      [repoId, issueNumber],
    )
    return res.rows[0]
  })
  if (deleted === undefined) return false

  if (
    options.resolution === 'accepted' &&
    options.issueWriteback !== 'off' &&
    deleted.comment_id !== null &&
    options.gateway?.updateIssueComment !== undefined
  ) {
    const cid = Number(deleted.comment_id)
    if (Number.isInteger(cid) && cid > 0) {
      await options.gateway
        .updateIssueComment(remoteUrl, cid, renderAcceptedIntakeComment(repoId, issueNumber))
        .catch(() => undefined)
    }
  }
  return true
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
 * （兼容注入假查询的单元测试），也可由 CLI / Automation API 经 `keel_control` 只读查询。
 */
export async function queryRepoQueueStatusWithQuery(
  queryFn: QueueQueryFn,
  repoIdOrRemoteUrl: string,
): Promise<RepoQueueStatus | null> {
  const key = repoIdOrRemoteUrl.trim()
  if (key === '') return null

  const repoRows = UUID_RE.test(key)
    ? await queryFn(
        `SELECT id, provider, remote_url, default_branch, ingress_engine, issue_label, issue_dependency_check
         FROM repo WHERE id = $1 LIMIT 1`,
        [key],
      )
    : await queryFn(
        `SELECT id, provider, remote_url, default_branch, ingress_engine, issue_label, issue_dependency_check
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
    ingress_engine: asString(repoRow.ingress_engine, 'managed'),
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
