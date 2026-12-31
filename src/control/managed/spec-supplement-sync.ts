/**
 * R4（#249 / #260）：在 Issue 创建工作流之后，持续把受信任维护者评论与 Issue 主正文修订
 * 作为增量规范/需求补充写入只增不改表 `managed_spec_supplement`，并按阶段安全注入执行上下文或触发 PR 返工。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { errorFrom, type KeelError, makeError } from '../../contracts/errors.js'
import type { IssueComment, IssueGateway } from '../../contracts/issue-gateway.js'
import type {
  ManagedTicketTask,
  ManagedWorkflowSpecSyncState,
  ManagedWorkflowSpecSyncStatus,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { parseRemoteUrl } from '../../fact/github-remote.js'
import { normalizeRemoteUrl } from '../../fact/remote-url.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { DEFAULT_REVIEW_MAX_ROUNDS } from '../../shared/ids.js'
import { enqueueManagedTicketWriteback } from '../issue-writeback.js'
import {
  isKeelMachineComment,
  isTrustedSpecAuthor,
  LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS,
  loadKnownBotCommentIdsBatch,
  normalizeTrustedSpecAuthors,
  sanitizeIssueBodyForSpec,
  sanitizeLegacyTruncatedIssueBodyForSpec,
  sanitizeSupplementBody,
  truncateSpecSupplementRowBody,
} from '../trusted-comments.js'
import { blockPendingActionsInTx } from './action-control.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import {
  applySourceRevisionToObligationLedgerInTx,
  applyTrustedCommentToObligationLedgerInTx,
  applyTrustedCommentWithImpactToObligationLedgerInTx,
  readLatestObligationLedgerInTx,
  readWorkflowSourceInTx,
} from './requirement-obligations.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  invalidateNodeEvidence,
  listWorkflowNodesInTx,
  syncManagedWorkflowStatusInTx,
  workflowEvent,
} from './workflow-store.js'

export type SpecSupplementPhase = 'intake' | 'pre_pr' | 'post_pr_rework'
export type SpecSupplementSourceKind = 'comment' | 'issue_body_edit'

export interface ManagedSpecSupplementRecord {
  readonly id: string
  readonly source_kind: SpecSupplementSourceKind
  readonly comment_id: number | null
  readonly revision: number | null
  readonly author_login: string
  readonly author_association: string | null
  readonly body: string
  readonly body_digest: string
  readonly comment_created_at: string
  readonly phase_applied: SpecSupplementPhase
  readonly applied_at: string
}

export interface SpecSupplementApplicationItem {
  readonly workflowId: string
  readonly issueNumber: number
  readonly sourceKind: SpecSupplementSourceKind
  readonly commentId: number | null
  readonly revision?: number | null
  readonly author: string
  readonly phase: 'pre_pr' | 'post_pr_rework'
  readonly outcome: 'applied' | 'skipped' | 'rework_limit'
}

export interface SpecSupplementFailure {
  readonly workflowId: string
  readonly issueNumber: number
  readonly error: KeelError
  readonly stage?: 'get_issue' | 'list_comments' | 'apply' | 'domain_backoff'
  readonly status?: 'incomplete' | 'failed'
  readonly truncated?: boolean
  readonly retryAt?: string | null
}

export interface SpecSupplementWorkflowOutcome {
  readonly workflowId: string
  readonly issueNumber: number
  readonly status: ManagedWorkflowSpecSyncStatus
  readonly skippedComments?: boolean
  readonly appliedCount: number
  readonly lastCompleteSyncedAt: string | null
  readonly lastSyncedLedgerRevision: number | null
}

export interface SpecSupplementSyncResult {
  readonly checkedWorkflows: number
  readonly applied: readonly SpecSupplementApplicationItem[]
  readonly failures?: readonly SpecSupplementFailure[]
  readonly outcomes?: readonly SpecSupplementWorkflowOutcome[]
  readonly skippedUnchangedComments?: number
  readonly skippedByDomainBackoff?: number
  readonly hasMoreDue?: boolean
  readonly hostRateLimited?: boolean
  readonly oldestUnverifiedAt?: string | null
  /** 本轮已生效规范变更的 P99 生效延迟（毫秒）。 */
  readonly applyLatencyP99Ms?: number | null
}

export interface WorkflowSpecSyncGateStatus {
  readonly workflowId: string
  readonly status: ManagedWorkflowSpecSyncStatus
  readonly blocking: boolean
  readonly detail: string | null
  readonly state: ManagedWorkflowSpecSyncState | null
}

const DEFAULT_SPEC_SYNC_INTERVAL_MS = 60_000
const DEFAULT_SPEC_SYNC_FULL_CHECK_INTERVAL_MS = 60 * 60_000
const DEFAULT_SPEC_SYNC_MAX_IDLE_INTERVAL_MS = 10 * 60_000
const DEFAULT_SPEC_SYNC_MAX_FAILURE_BACKOFF_MS = 15 * 60_000
const COMMENT_SINCE_OVERLAP_MS = 60_000
const CLOSED_SPEC_SYNC_RECHECK_INTERVAL_MS = 30 * 60_000

/** 需求同步处于 `incomplete` 或 `failed` 时，必须阻断自动合并与最终 `DONE` 结案。 */
export function isSpecSyncBlockingDelivery(
  status: ManagedWorkflowSpecSyncStatus | string | null | undefined,
): boolean {
  return status === 'incomplete' || status === 'failed'
}

export function parseSpecSyncState(raw: unknown): ManagedWorkflowSpecSyncState | null {
  const obj = asObject(raw)
  if (obj === null) return null
  const status = obj.status
  if (
    status !== 'pending' &&
    status !== 'complete' &&
    status !== 'incomplete' &&
    status !== 'closed' &&
    status !== 'failed'
  ) {
    return null
  }
  return {
    status,
    last_attempted_at: typeof obj.last_attempted_at === 'string' ? obj.last_attempted_at : null,
    last_synced_at: typeof obj.last_synced_at === 'string' ? obj.last_synced_at : null,
    last_complete_synced_at:
      typeof obj.last_complete_synced_at === 'string' ? obj.last_complete_synced_at : null,
    last_full_check_at: typeof obj.last_full_check_at === 'string' ? obj.last_full_check_at : null,
    last_remote_updated_at:
      typeof obj.last_remote_updated_at === 'string' ? obj.last_remote_updated_at : null,
    last_remote_comments_count:
      typeof obj.last_remote_comments_count === 'number' &&
      Number.isInteger(obj.last_remote_comments_count) &&
      obj.last_remote_comments_count >= 0
        ? obj.last_remote_comments_count
        : null,
    last_comment_synced_at:
      typeof obj.last_comment_synced_at === 'string' ? obj.last_comment_synced_at : null,
    last_synced_ledger_revision:
      typeof obj.last_synced_ledger_revision === 'number' &&
      Number.isInteger(obj.last_synced_ledger_revision)
        ? obj.last_synced_ledger_revision
        : null,
    consecutive_failures:
      typeof obj.consecutive_failures === 'number' && Number.isInteger(obj.consecutive_failures)
        ? obj.consecutive_failures
        : 0,
    unchanged_complete_checks:
      typeof obj.unchanged_complete_checks === 'number' &&
      Number.isInteger(obj.unchanged_complete_checks)
        ? obj.unchanged_complete_checks
        : 0,
    last_error_kind: typeof obj.last_error_kind === 'string' ? obj.last_error_kind : null,
    last_error_detail: typeof obj.last_error_detail === 'string' ? obj.last_error_detail : null,
    incomplete_reason: typeof obj.incomplete_reason === 'string' ? obj.incomplete_reason : null,
    intake_comments_complete:
      typeof obj.intake_comments_complete === 'boolean' ? obj.intake_comments_complete : null,
  }
}

export function describeSpecSyncBlock(
  status: ManagedWorkflowSpecSyncStatus,
  state: ManagedWorkflowSpecSyncState | null,
): string {
  if (status === 'incomplete') {
    const reason = state?.incomplete_reason ?? 'comments_truncated'
    const detail = state?.last_error_detail
    return detail
      ? `工作流需求同步未读全（${reason}）：${detail}`
      : `工作流需求同步未读全（${reason}），补齐前禁止自动合并与最终结案`
  }
  const kind = state?.last_error_kind ?? 'SYNC_FAILED'
  const detail = state?.last_error_detail
  return detail
    ? `工作流需求同步失败（${kind}）：${detail}`
    : `工作流需求同步失败（${kind}），恢复读全前禁止自动合并与最终结案`
}

/**
 * 事务内沿着 `ManagedWorkflowBound.parentWorkflowId` 向上追溯至根工作流，
 * 校验当前工作流或其任意祖先工作流是否处于需求同步阻断态（防止重规划子工作流绕过根工作流未读全拦截）。
 */
export async function readWorkflowSpecSyncGateInTx(
  client: PoolClient,
  workflowId: string,
): Promise<WorkflowSpecSyncGateStatus | null> {
  const rows = (
    await client.query<{
      id: string
      depth: number
      spec_sync_status: ManagedWorkflowSpecSyncStatus
      spec_sync_state: unknown
    }>(
      `WITH RECURSIVE lineage AS (
         SELECT w.id, 0 AS depth, w.spec_sync_status, w.spec_sync_state
         FROM managed_workflow w
         WHERE w.id = $1
         UNION ALL
         SELECT pw.id, l.depth + 1, pw.spec_sync_status, pw.spec_sync_state
         FROM lineage l
         JOIN LATERAL (
           SELECT NULLIF(b.payload->>'parentWorkflowId', '') AS parent_id
           FROM managed_workflow_event b
           WHERE b.workflow_id = l.id AND b.type = 'ManagedWorkflowBound'
           ORDER BY b.seq ASC
           LIMIT 1
         ) bound ON bound.parent_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         JOIN managed_workflow pw ON pw.id = bound.parent_id::uuid
         WHERE l.depth < 16 AND pw.id <> l.id
       )
       SELECT id, depth, spec_sync_status, spec_sync_state
       FROM lineage
       ORDER BY depth ASC`,
      [workflowId],
    )
  ).rows
  const direct = rows[0]
  if (direct === undefined) return null
  const blocked = rows.find((row) => isSpecSyncBlockingDelivery(row.spec_sync_status))
  const effective = blocked ?? direct
  const state = parseSpecSyncState(effective.spec_sync_state)
  const blocking = blocked !== undefined
  return {
    workflowId: effective.id,
    status: effective.spec_sync_status,
    blocking,
    detail: blocking ? describeSpecSyncBlock(effective.spec_sync_status, state) : null,
    state,
  }
}

/** 事务内读取指定 ticket task 所属工作流（含重规划父/根工作流链）的需求同步阻断状态。 */
export async function readTaskWorkflowSpecSyncGateInTx(
  client: PoolClient,
  taskId: string,
): Promise<WorkflowSpecSyncGateStatus | null> {
  const row = (
    await client.query<{ workflow_id: string }>(
      `SELECT n.workflow_id
       FROM managed_workflow_node n
       WHERE n.ticket_task_id = $1
       ORDER BY n.graph_version DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row === undefined) return null
  return readWorkflowSpecSyncGateInTx(client, row.workflow_id)
}

/** 首次接单完成后持久化初始评论同步完整性；未读全或失败时立即置阻断态，禁止在补齐前自动合并或结案。 */
export async function recordIntakeSpecSyncState(input: {
  readonly workflowId: string
  readonly status: 'complete' | 'incomplete' | 'failed'
  readonly now: string
  readonly remoteUpdatedAt?: string | null
  readonly remoteCommentsCount?: number | null
  readonly lastCommentCreatedAt?: string | null
  readonly errorKind?: string | null
  readonly errorDetail?: string | null
  readonly incompleteReason?: string | null
  readonly baseIntervalMs?: number
}): Promise<void> {
  const nowMs = Date.parse(input.now)
  const baseIntervalMs = input.baseIntervalMs ?? DEFAULT_SPEC_SYNC_INTERVAL_MS
  const nextAt =
    input.status === 'complete' && Number.isFinite(nowMs)
      ? new Date(nowMs + baseIntervalMs).toISOString()
      : input.now
  await asRole('keel_control', async (client) => {
    const ledger = await readLatestObligationLedgerInTx(client, input.workflowId)
    const ledgerRevision = ledger?.ledger_revision ?? 1
    const state: ManagedWorkflowSpecSyncState =
      input.status === 'complete'
        ? {
            status: 'complete',
            last_attempted_at: input.now,
            last_synced_at: input.now,
            last_complete_synced_at: input.now,
            last_full_check_at: input.now,
            last_remote_updated_at: input.remoteUpdatedAt ?? null,
            last_remote_comments_count: input.remoteCommentsCount ?? null,
            // 仅使用远端服务器时间戳作为增量游标，绝不混用本地时钟，避免时钟偏差导致漏评论
            last_comment_synced_at: input.lastCommentCreatedAt ?? input.remoteUpdatedAt ?? null,
            last_synced_ledger_revision: ledgerRevision,
            consecutive_failures: 0,
            unchanged_complete_checks: 0,
            last_error_kind: null,
            last_error_detail: null,
            incomplete_reason: null,
            intake_comments_complete: true,
          }
        : {
            status: input.status,
            last_attempted_at: input.now,
            last_synced_at: null,
            last_complete_synced_at: null,
            last_full_check_at: null,
            last_remote_updated_at: input.remoteUpdatedAt ?? null,
            last_remote_comments_count: input.remoteCommentsCount ?? null,
            last_comment_synced_at: null,
            last_synced_ledger_revision: null,
            consecutive_failures: 1,
            unchanged_complete_checks: 0,
            last_error_kind:
              input.errorKind ?? (input.status === 'incomplete' ? 'WORKSPACE_ERROR' : 'CONFLICT'),
            last_error_detail: (
              input.errorDetail ??
              input.incompleteReason ??
              '首次接单评论未读全'
            ).slice(0, 500),
            incomplete_reason:
              input.incompleteReason ??
              (input.status === 'incomplete'
                ? 'intake_comments_truncated'
                : 'intake_list_comments_failed'),
            intake_comments_complete: false,
          }
    const updated = await client.query<{ id: string }>(
      `UPDATE managed_workflow
       SET spec_sync_status = $2,
           spec_sync_next_at = $3::timestamptz,
           spec_sync_state = $4::jsonb
       WHERE id = $1
         AND status NOT IN ('DONE', 'FAILED', 'CANCELLED')
       RETURNING id`,
      [input.workflowId, input.status, nextAt, JSON.stringify(state)],
    )
    if (input.status !== 'complete' && updated.rowCount === 1) {
      await workflowEvent(client, input.workflowId, 'ManagedWorkflowSpecSyncDegraded', {
        phase: 'intake',
        status: input.status,
        reason: state.incomplete_reason,
        errorKind: state.last_error_kind,
        detail: state.last_error_detail,
      })
    }
  })
}

type SupplementCandidate =
  | {
      readonly sourceKind: 'comment'
      readonly commentId: number
      readonly author: string
      readonly authorAssociation?: string
      readonly createdAt: string
      readonly sanitizedBody: string
      readonly bodyDigest: string
    }
  | {
      readonly sourceKind: 'issue_body_edit'
      readonly commentId: null
      readonly author: string
      readonly authorAssociation?: string
      readonly createdAt: string
      readonly sanitizedBody: string
      readonly bodyDigest: string
    }

const POST_PR_STATUSES = new Set([
  'CHECKING',
  'PR_OPENED',
  'PR_READY',
  'PR_CHECKS_FAILED',
  'WAITING_HUMAN',
  'WAITING_GATEWAY',
  'MERGING',
])

const STALE_POST_PR_SNAPSHOT = Symbol('STALE_POST_PR_SNAPSHOT')

const TERMINAL_TICKET_STATUSES = new Set(['DONE', 'MERGED', 'FAILED', 'CANCELLED'])

function parseExternalIssueNumber(externalIssue: string | null): number | null {
  if (externalIssue === null) return null
  const idx = externalIssue.lastIndexOf('#')
  if (idx === -1) return null
  const n = Number(externalIssue.slice(idx + 1))
  return Number.isInteger(n) && n > 0 ? n : null
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readPrFromHandoff(
  handoff: unknown,
): { readonly prNumber: number; readonly prUrl: string; readonly headSha: string | null } | null {
  const root = asObject(handoff)
  if (root === null) return null
  for (const key of [
    'redline_downgrade',
    'elevated_review_downgrade',
    'pr_review_limit_downgrade',
  ]) {
    const entry = asObject(root[key])
    if (
      entry !== null &&
      typeof entry.pr_number === 'number' &&
      typeof entry.pr_url === 'string' &&
      typeof entry.head_sha === 'string'
    ) {
      return { prNumber: entry.pr_number, prUrl: entry.pr_url, headSha: entry.head_sha }
    }
  }
  const pr = asObject(root.pull_request)
  if (pr !== null && typeof pr.number === 'number' && typeof pr.url === 'string') {
    const headSha =
      typeof pr.head_sha === 'string'
        ? pr.head_sha
        : typeof root.head_sha === 'string'
          ? root.head_sha
          : null
    return { prNumber: pr.number, prUrl: pr.url, headSha }
  }
  return null
}

async function readLatestBodyEditInTx(
  client: PoolClient,
  workflowId: string,
): Promise<{ readonly body_digest: string; readonly revision: number } | null> {
  const row = (
    await client.query<{ body_digest: string; revision: number }>(
      `SELECT body_digest, revision
       FROM managed_spec_supplement
       WHERE workflow_id = $1 AND source_kind = 'issue_body_edit'
       ORDER BY revision DESC
       LIMIT 1`,
      [workflowId],
    )
  ).rows[0]
  return row === undefined ? null : { body_digest: row.body_digest, revision: Number(row.revision) }
}

/** 接入建单阶段同步写入首批受信任 Issue 评论，供后续执行阶段与审计查询。 */
export async function recordIntakeSpecSupplements(input: {
  readonly repoId: string
  readonly workflowId: string
  readonly issueNumber: number
  readonly supplements: readonly {
    readonly commentId: number
    readonly author: string
    readonly authorAssociation?: string
    readonly sanitizedBody: string
    readonly createdAt: string
  }[]
  readonly now: string
}): Promise<number> {
  if (input.supplements.length === 0) return 0
  return asRole('keel_control', async (client) => {
    const wfRow = (
      await client.query<{
        request: string
        current_graph_version: number
        completion_target: 'branch_ready' | 'pr_ready' | 'merged'
      }>(
        'SELECT request, current_graph_version, completion_target FROM managed_workflow WHERE id=$1',
        [input.workflowId],
      )
    ).rows[0]
    const nodes =
      wfRow !== undefined && wfRow.current_graph_version > 0
        ? await listWorkflowNodesInTx(client, input.workflowId, wfRow.current_graph_version)
        : []
    let inserted = 0
    for (const item of input.supplements) {
      if (item.sanitizedBody === '') continue
      const rowPreviewBody = truncateSpecSupplementRowBody(item.sanitizedBody)
      const fullDigest = sha256Text(item.sanitizedBody)
      const res = await client.query(
        `INSERT INTO managed_spec_supplement (
           id, repo_id, workflow_id, issue_number, source_kind, comment_id, revision,
           author_login, author_association, body, body_digest, comment_created_at,
           phase_applied, applied_at
         )
         VALUES ($1, $2, $3, $4, 'comment', $5, NULL, $6, $7, $8, $9, $10::timestamptz, 'intake', $11::timestamptz)
         ON CONFLICT (workflow_id, comment_id) DO NOTHING`,
        [
          randomUUID(),
          input.repoId,
          input.workflowId,
          input.issueNumber,
          item.commentId,
          item.author,
          item.authorAssociation ?? null,
          rowPreviewBody,
          fullDigest,
          item.createdAt,
          input.now,
        ],
      )
      if (res.rowCount === 1) {
        inserted += 1
        if (wfRow !== undefined) {
          await applyTrustedCommentToObligationLedgerInTx(client, {
            workflowId: input.workflowId,
            completionTarget: wfRow.completion_target,
            fallbackTitle:
              wfRow.request.split('\n')[0]?.slice(0, 120) ?? `Issue #${input.issueNumber}`,
            commentId: item.commentId,
            sanitizedBody: item.sanitizedBody,
            author: item.author,
            nodes,
            now: input.now,
          })
        }
      }
    }
    return inserted
  })
}

/** 在受控事务内按时间正序读取工作流关联的全部受信任规范补充。 */
export async function listWorkflowSpecSupplementsInTx(
  client: PoolClient,
  workflowId: string,
): Promise<readonly ManagedSpecSupplementRecord[]> {
  const rows = await client.query<{
    id: string
    source_kind: SpecSupplementSourceKind
    comment_id: string | null
    revision: number | null
    author_login: string
    author_association: string | null
    body: string
    body_digest: string
    comment_created_at: Date | string
    phase_applied: SpecSupplementPhase
    applied_at: Date | string
  }>(
    `SELECT id, source_kind, comment_id::text AS comment_id, revision, author_login, author_association,
            body, body_digest, comment_created_at, phase_applied, applied_at
     FROM managed_spec_supplement
     WHERE workflow_id = $1
     ORDER BY comment_created_at ASC, applied_at ASC, comment_id ASC NULLS LAST, revision ASC NULLS LAST, id ASC`,
    [workflowId],
  )
  return rows.rows.map((row) => ({
    id: row.id,
    source_kind: row.source_kind,
    comment_id: row.comment_id === null ? null : Number(row.comment_id),
    revision: row.revision === null ? null : Number(row.revision),
    author_login: row.author_login,
    author_association: row.author_association,
    body: row.body,
    body_digest: row.body_digest,
    comment_created_at:
      row.comment_created_at instanceof Date
        ? row.comment_created_at.toISOString()
        : row.comment_created_at,
    phase_applied: row.phase_applied,
    applied_at: row.applied_at instanceof Date ? row.applied_at.toISOString() : row.applied_at,
  }))
}

/**
 * 筛选注入给模型上下文的规范补充列表：
 *   - 保留全部受信任 `comment` 增量补充；
 *   - 对只增不改的 `issue_body_edit` 历史只保留最新修订版，避免反复编辑正文撑爆上下文。
 */
export function selectActiveSpecSupplementsForContext(
  records: readonly ManagedSpecSupplementRecord[],
): readonly ManagedSpecSupplementRecord[] {
  let latestBodyEdit: ManagedSpecSupplementRecord | null = null
  for (const record of records) {
    if (record.source_kind !== 'issue_body_edit') continue
    if (latestBodyEdit === null || (record.revision ?? 0) >= (latestBodyEdit.revision ?? 0)) {
      latestBodyEdit = record
    }
  }
  return records.filter(
    (record) =>
      record.source_kind !== 'issue_body_edit' ||
      (latestBodyEdit !== null && record.id === latestBodyEdit.id),
  )
}

/** 从入单候选评论中过滤并清洗来自受信任作者、非机器生成的评论。 */
export function selectTrustedIntakeSupplements(
  comments: readonly IssueComment[],
  repoTrustedAuthors: readonly string[],
  knownBotCommentIds: ReadonlySet<number>,
): readonly {
  readonly commentId: number
  readonly author: string
  readonly authorAssociation?: string
  readonly sanitizedBody: string
  readonly createdAt: string
}[] {
  const out: {
    readonly commentId: number
    readonly author: string
    readonly authorAssociation?: string
    readonly sanitizedBody: string
    readonly createdAt: string
  }[] = []
  for (const comment of comments) {
    if (isKeelMachineComment(comment, knownBotCommentIds)) continue
    if (!isTrustedSpecAuthor(comment, repoTrustedAuthors)) continue
    const sanitized = sanitizeSupplementBody(comment.body)
    if (sanitized === '') continue
    out.push({
      commentId: comment.id,
      author: comment.author,
      ...(comment.authorAssociation === undefined
        ? {}
        : { authorAssociation: comment.authorAssociation }),
      sanitizedBody: sanitized,
      createdAt: comment.createdAt,
    })
  }
  return out
}

function resolveHostKey(remoteUrl: string): string {
  const parsed = parseRemoteUrl(remoteUrl)
  if (parsed.ok) return parsed.value.authority ?? parsed.value.host
  return normalizeRemoteUrl(remoteUrl)
}

function isHostRateLimitError(error: KeelError): boolean {
  return error.rateLimit !== undefined || error.operationalFact?.category === 'rate_limited'
}

function computeFailureRetryAt(
  nowIso: string,
  error: KeelError,
  consecutiveFailures: number,
  baseIntervalMs: number,
): string {
  const nowMs = Date.parse(nowIso)
  const hintMs = error.rateLimit?.notBeforeMs ?? error.operationalFact?.retryNotBeforeMs
  if (
    hintMs !== undefined &&
    Number.isSafeInteger(hintMs) &&
    Number.isFinite(nowMs) &&
    hintMs > nowMs &&
    hintMs - nowMs <= 24 * 60 * 60_000
  ) {
    return new Date(hintMs).toISOString()
  }
  const backoffMs = Math.min(
    DEFAULT_SPEC_SYNC_MAX_FAILURE_BACKOFF_MS,
    baseIntervalMs * 2 ** Math.min(4, Math.max(0, consecutiveFailures - 1)),
  )
  return Number.isFinite(nowMs) ? new Date(nowMs + backoffMs).toISOString() : nowIso
}

function computeNextCompleteSyncAt(input: {
  readonly nowIso: string
  readonly baseIntervalMs: number
  readonly idleMaxIntervalMs: number
  readonly nearDelivery: boolean
  readonly unchangedCompleteChecks: number
}): string {
  const nowMs = Date.parse(input.nowIso)
  if (!Number.isFinite(nowMs)) return input.nowIso
  if (input.nearDelivery || input.unchangedCompleteChecks <= 0) {
    return new Date(nowMs + input.baseIntervalMs).toISOString()
  }
  const factor = 2 ** Math.min(4, input.unchangedCompleteChecks)
  const delayMs = Math.min(input.idleMaxIntervalMs, input.baseIntervalMs * factor)
  return new Date(nowMs + delayMs).toISOString()
}

function maxIsoTimestamp(timestamps: readonly (string | null | undefined)[]): string | null {
  let bestMs = Number.NEGATIVE_INFINITY
  let bestIso: string | null = null
  for (const ts of timestamps) {
    if (typeof ts !== 'string' || ts === '') continue
    const ms = Date.parse(ts)
    if (Number.isFinite(ms) && ms >= bestMs) {
      bestMs = ms
      bestIso = ts
    }
  }
  return bestIso
}

function buildIncrementalSinceCursor(
  prevStatus: ManagedWorkflowSpecSyncStatus,
  prevState: ManagedWorkflowSpecSyncState | null,
  forceFullCheck: boolean,
  fullCheckDue: boolean,
): string | undefined {
  if (forceFullCheck || fullCheckDue) return undefined
  if (prevStatus !== 'complete') return undefined
  if (prevState === null || prevState.intake_comments_complete === false) return undefined
  const cursor = prevState.last_comment_synced_at
  if (cursor === null || cursor === undefined) return undefined
  const cursorMs = Date.parse(cursor)
  if (!Number.isFinite(cursorMs)) return undefined
  return new Date(Math.max(0, cursorMs - COMMENT_SINCE_OVERLAP_MS)).toISOString()
}

interface PendingSpecSyncStateUpdate {
  readonly workflowId: string
  readonly issueNumber: number
  readonly prevStatus: ManagedWorkflowSpecSyncStatus
  readonly prevErrorKind: string | null
  readonly prevReason: string | null
  readonly nextStatus: ManagedWorkflowSpecSyncStatus
  readonly nextSyncAt: string
  readonly nextState: ManagedWorkflowSpecSyncState
}

/**
 * 轮询活动中的 `managed_workflow` 关联 Issue 评论与正文变更，吸收新的受信任维护者规范补充：
 *   - 逐单持久化完整（`complete`）、未读全（`incomplete`）、已关闭（`closed`）、失败（`failed`）状态与上次完整版本；
 *   - 正文读取失败、评论读取失败或评论分页截断均精确归因到 `failures` 并保留旧证据，同时阻断对应工作流自动合并与最终结案；
 *   - 支持 `respectSchedule` 到期调度、即将交付优先、跨仓轮转、按变化跳过无变更评论读取、`since` 增量拉取与低频全量核对；
 *   - PR 尚未产出时写入 `pre_pr` 并在需要时回拨 `execute`；已有开放 PR 时触发受控返工；已终态绝不改写。
 */
export async function syncManagedSpecSupplements(
  gateway: Pick<IssueGateway, 'listIssueComments' | 'getIssue'>,
  now: string,
  options: {
    readonly workflowId?: string
    readonly maxPrReworkRounds?: number
    readonly shouldStop?: () => boolean
    readonly respectSchedule?: boolean
    readonly batchSize?: number
    readonly baseIntervalMs?: number
    readonly idleMaxIntervalMs?: number
    readonly fullCheckIntervalMs?: number
    readonly forceFullCheck?: boolean
    readonly skipUnchangedComments?: boolean
  } = {},
): Promise<SpecSupplementSyncResult> {
  const explicitMaxRounds = options.maxPrReworkRounds !== undefined
  const maxRounds = options.maxPrReworkRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  const respectSchedule = options.respectSchedule === true && options.workflowId === undefined
  const skipUnchangedCommentsEnabled = options.skipUnchangedComments ?? respectSchedule
  const batchLimit =
    options.batchSize !== undefined &&
    Number.isSafeInteger(options.batchSize) &&
    options.batchSize > 0
      ? Math.min(options.batchSize, 2000)
      : null
  const baseIntervalMs =
    options.baseIntervalMs !== undefined &&
    Number.isFinite(options.baseIntervalMs) &&
    options.baseIntervalMs > 0
      ? options.baseIntervalMs
      : DEFAULT_SPEC_SYNC_INTERVAL_MS
  const idleMaxIntervalMs =
    options.idleMaxIntervalMs !== undefined &&
    Number.isFinite(options.idleMaxIntervalMs) &&
    options.idleMaxIntervalMs >= baseIntervalMs
      ? options.idleMaxIntervalMs
      : Math.max(baseIntervalMs, DEFAULT_SPEC_SYNC_MAX_IDLE_INTERVAL_MS)
  const fullCheckIntervalMs =
    options.fullCheckIntervalMs !== undefined &&
    Number.isFinite(options.fullCheckIntervalMs) &&
    options.fullCheckIntervalMs > 0
      ? options.fullCheckIntervalMs
      : DEFAULT_SPEC_SYNC_FULL_CHECK_INTERVAL_MS
  const forceFullCheck = options.forceFullCheck === true
  const nowMs = Date.parse(now)

  // 单次受控事务批量筛选到期/活跃工作流并预载所有已有评论、正文修订、账本版本与机器评论 ID，消除千单 N+1 事务。
  const preloaded = await asRole('keel_control', async (client) => {
    const workflowsRes = await client.query<{
      workflow_id: string
      repo_id: string
      autonomy_preset: string
      remote_url: string
      external_issue: string
      intake_issue_body_digest: string | null
      trusted_spec_authors: unknown
      spec_sync_status: ManagedWorkflowSpecSyncStatus
      spec_sync_state: unknown
      near_delivery: boolean
    }>(
      `WITH active AS (
         SELECT w.id AS workflow_id, w.repo_id, r.autonomy_preset, r.remote_url, w.external_issue,
                w.intake_issue_body_digest, r.trusted_spec_authors,
                w.spec_sync_status, w.spec_sync_next_at, w.spec_sync_state, w.updated_at,
                (
                  w.status IN ('PR_READY', 'WAITING_GATEWAY')
                  OR EXISTS (
                    SELECT 1
                    FROM managed_workflow_node n
                    JOIN managed_ticket_task t ON t.id = n.ticket_task_id
                    WHERE n.workflow_id = w.id
                      AND n.graph_version = w.current_graph_version
                      AND t.status IN ('CHECKING', 'PR_OPENED', 'PR_READY', 'MERGING', 'WAITING_GATEWAY')
                  )
                ) AS near_delivery
         FROM managed_workflow w
         JOIN repo r ON r.id = w.repo_id
         WHERE r.provider = 'github'
           AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
           AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
           AND ($1::uuid IS NULL OR w.id = $1)
           AND (
             NOT $2::boolean
             OR w.spec_sync_next_at IS NULL
             OR w.spec_sync_next_at <= $3::timestamptz
           )
       ),
       tiered AS (
         SELECT a.*,
                CASE
                  WHEN a.spec_sync_status IN ('incomplete', 'failed') THEN 0
                  WHEN a.near_delivery THEN 1
                  WHEN a.spec_sync_status = 'pending' THEN 2
                  WHEN a.spec_sync_status = 'complete' THEN 3
                  ELSE 4
                END AS priority_tier
         FROM active a
       ),
       ranked AS (
         SELECT t.*,
                ROW_NUMBER() OVER (
                  PARTITION BY t.priority_tier, t.repo_id
                  ORDER BY
                    COALESCE(t.spec_sync_next_at, '1970-01-01T00:00:00Z'::timestamptz) ASC,
                    t.updated_at ASC,
                    t.workflow_id ASC
                ) AS tier_repo_rank
         FROM tiered t
       )
       SELECT workflow_id, repo_id, autonomy_preset, remote_url, external_issue,
              intake_issue_body_digest, trusted_spec_authors,
              spec_sync_status, spec_sync_state, near_delivery
       FROM ranked
       ORDER BY
         CASE WHEN $2::boolean THEN priority_tier ELSE 0 END ASC,
         CASE WHEN $2::boolean THEN tier_repo_rank ELSE 0 END ASC,
         CASE WHEN $2::boolean THEN COALESCE(spec_sync_next_at, '1970-01-01T00:00:00Z'::timestamptz) ELSE '1970-01-01T00:00:00Z'::timestamptz END ASC,
         updated_at ASC,
         workflow_id ASC
       LIMIT CASE WHEN $4::int IS NULL THEN 2147483647 ELSE $4::int + 1 END`,
      [options.workflowId ?? null, respectSchedule, now, batchLimit],
    )
    const hasMoreDue = batchLimit !== null && workflowsRes.rows.length > batchLimit
    const rows = hasMoreDue ? workflowsRes.rows.slice(0, batchLimit) : workflowsRes.rows
    const wfIds = rows.map((row) => row.workflow_id)
    const existingCommentsByWf = new Map<string, Set<number>>()
    const latestBodyEditByWf = new Map<
      string,
      { readonly body_digest: string; readonly revision: number }
    >()
    const latestLedgerRevByWf = new Map<string, number>()
    let botIdsByTarget: ReadonlyMap<string, ReadonlySet<number>> = new Map()

    if (wfIds.length > 0) {
      const commentRows = await client.query<{ workflow_id: string; comment_id: string }>(
        `SELECT workflow_id, comment_id::text AS comment_id
         FROM managed_spec_supplement
         WHERE workflow_id = ANY($1::uuid[])
           AND source_kind = 'comment'
           AND comment_id IS NOT NULL`,
        [wfIds],
      )
      for (const r of commentRows.rows) {
        const parsed = Number(r.comment_id)
        if (!Number.isSafeInteger(parsed) || parsed <= 0) continue
        let set = existingCommentsByWf.get(r.workflow_id)
        if (set === undefined) {
          set = new Set<number>()
          existingCommentsByWf.set(r.workflow_id, set)
        }
        set.add(parsed)
      }

      const bodyRows = await client.query<{
        workflow_id: string
        body_digest: string
        revision: number
      }>(
        `SELECT DISTINCT ON (workflow_id) workflow_id, body_digest, revision
         FROM managed_spec_supplement
         WHERE workflow_id = ANY($1::uuid[])
           AND source_kind = 'issue_body_edit'
         ORDER BY workflow_id, revision DESC`,
        [wfIds],
      )
      for (const r of bodyRows.rows) {
        latestBodyEditByWf.set(r.workflow_id, {
          body_digest: r.body_digest,
          revision: Number(r.revision),
        })
      }

      const ledgerRows = await client.query<{ workflow_id: string; rev: string | null }>(
        `SELECT DISTINCT ON (workflow_id) workflow_id, payload->>'ledger_revision' AS rev
         FROM managed_workflow_event
         WHERE workflow_id = ANY($1::uuid[])
           AND type = 'ManagedWorkflowObligationLedgerUpdated'
         ORDER BY workflow_id, seq DESC`,
        [wfIds],
      )
      for (const r of ledgerRows.rows) {
        const parsed = Number(r.rev)
        if (Number.isInteger(parsed) && parsed >= 1) {
          latestLedgerRevByWf.set(r.workflow_id, parsed)
        }
      }

      const botTargets: { readonly remoteUrl: string; readonly issueNumber: number }[] = []
      for (const wf of rows) {
        const issueNumber = parseExternalIssueNumber(wf.external_issue)
        if (issueNumber !== null) {
          botTargets.push({ remoteUrl: wf.remote_url, issueNumber })
        }
      }
      botIdsByTarget = await loadKnownBotCommentIdsBatch(client, botTargets)
    }

    const oldestRow = (
      await client.query<{ oldest_complete: string | null }>(
        `SELECT MIN(
                  COALESCE(
                    NULLIF(w.spec_sync_state->>'last_complete_synced_at', '')::timestamptz,
                    w.created_at
                  )
                )::text AS oldest_complete
         FROM managed_workflow w
         JOIN repo r ON r.id = w.repo_id
         WHERE r.provider = 'github'
           AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
           AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
           AND w.spec_sync_status <> 'closed'
           AND ($1::uuid IS NULL OR w.id = $1)`,
        [options.workflowId ?? null],
      )
    ).rows[0]

    return {
      workflows: rows,
      hasMoreDue,
      existingCommentsByWf,
      latestBodyEditByWf,
      latestLedgerRevByWf,
      botIdsByTarget,
      oldestBeforeRound: oldestRow?.oldest_complete ?? null,
    }
  })

  const workflows = preloaded.workflows
  const applied: SpecSupplementApplicationItem[] = []
  const appliedLatenciesMs: number[] = []
  const failures: SpecSupplementFailure[] = []
  const outcomes: SpecSupplementWorkflowOutcome[] = []
  const pendingUpdates: PendingSpecSyncStateUpdate[] = []
  const domainBackoffUntil = new Map<
    string,
    { readonly retryAt: string; readonly error: KeelError }
  >()
  let skippedUnchangedComments = 0
  let skippedByDomainBackoff = 0

  const queueFailureUpdate = (params: {
    readonly wf: (typeof workflows)[number]
    readonly issueNumber: number
    readonly prevState: ManagedWorkflowSpecSyncState | null
    readonly stage: NonNullable<SpecSupplementFailure['stage']>
    readonly nextStatus: 'incomplete' | 'failed'
    readonly error: KeelError
    readonly reason: string
    readonly truncated?: boolean
    readonly retryAtOverride?: string
    readonly recordHostBackoff?: boolean
  }) => {
    const consecutiveFailures = (params.prevState?.consecutive_failures ?? 0) + 1
    const retryAt =
      params.retryAtOverride ??
      computeFailureRetryAt(now, params.error, consecutiveFailures, baseIntervalMs)
    if (params.recordHostBackoff === true && isHostRateLimitError(params.error)) {
      domainBackoffUntil.set(resolveHostKey(params.wf.remote_url), { retryAt, error: params.error })
    }
    failures.push({
      workflowId: params.wf.workflow_id,
      issueNumber: params.issueNumber,
      error: params.error,
      stage: params.stage,
      status: params.nextStatus,
      ...(params.truncated === true ? { truncated: true } : {}),
      retryAt,
    })
    const nextState: ManagedWorkflowSpecSyncState = {
      status: params.nextStatus,
      last_attempted_at: now,
      last_synced_at: params.prevState?.last_synced_at ?? null,
      last_complete_synced_at: params.prevState?.last_complete_synced_at ?? null,
      last_full_check_at: params.prevState?.last_full_check_at ?? null,
      last_remote_updated_at: params.prevState?.last_remote_updated_at ?? null,
      last_remote_comments_count: params.prevState?.last_remote_comments_count ?? null,
      last_comment_synced_at: params.prevState?.last_comment_synced_at ?? null,
      last_synced_ledger_revision: params.prevState?.last_synced_ledger_revision ?? null,
      consecutive_failures: consecutiveFailures,
      unchanged_complete_checks: 0,
      last_error_kind: params.error.kind,
      last_error_detail: params.error.detail.slice(0, 500),
      incomplete_reason: params.reason,
      intake_comments_complete: params.prevState?.intake_comments_complete ?? null,
    }
    pendingUpdates.push({
      workflowId: params.wf.workflow_id,
      issueNumber: params.issueNumber,
      prevStatus: params.wf.spec_sync_status,
      prevErrorKind: params.prevState?.last_error_kind ?? null,
      prevReason: params.prevState?.incomplete_reason ?? null,
      nextStatus: params.nextStatus,
      nextSyncAt: retryAt,
      nextState,
    })
    outcomes.push({
      workflowId: params.wf.workflow_id,
      issueNumber: params.issueNumber,
      status: params.nextStatus,
      appliedCount: 0,
      lastCompleteSyncedAt: nextState.last_complete_synced_at ?? null,
      lastSyncedLedgerRevision: nextState.last_synced_ledger_revision ?? null,
    })
  }

  for (const wf of workflows) {
    if (options.shouldStop?.()) break
    const issueNumber = parseExternalIssueNumber(wf.external_issue)
    if (issueNumber === null) continue
    const prevState = parseSpecSyncState(wf.spec_sync_state)
    const hostKey = resolveHostKey(wf.remote_url)
    const activeBackoff = domainBackoffUntil.get(hostKey)
    if (activeBackoff !== undefined) {
      skippedByDomainBackoff += 1
      // 主机限流退避期间保留原状态与原错误上下文，只顺延重试时间，避免覆盖未读全原因或触发虚假退化事件。
      const deferredStatus: ManagedWorkflowSpecSyncStatus = wf.spec_sync_status
      const deferredState: ManagedWorkflowSpecSyncState = {
        ...(prevState ?? { status: deferredStatus }),
        status: deferredStatus,
        last_attempted_at: now,
      }
      pendingUpdates.push({
        workflowId: wf.workflow_id,
        issueNumber,
        prevStatus: wf.spec_sync_status,
        prevErrorKind: prevState?.last_error_kind ?? null,
        prevReason: prevState?.incomplete_reason ?? null,
        nextStatus: deferredStatus,
        nextSyncAt: activeBackoff.retryAt,
        nextState: deferredState,
      })
      outcomes.push({
        workflowId: wf.workflow_id,
        issueNumber,
        status: deferredStatus,
        skippedComments: true,
        appliedCount: 0,
        lastCompleteSyncedAt: deferredState.last_complete_synced_at ?? null,
        lastSyncedLedgerRevision: deferredState.last_synced_ledger_revision ?? null,
      })
      continue
    }

    try {
      const issue =
        gateway.getIssue === undefined ? null : await gateway.getIssue(wf.remote_url, issueNumber)
      if (issue !== null) {
        if (!issue.ok) {
          queueFailureUpdate({
            wf,
            issueNumber,
            prevState,
            stage: 'get_issue',
            nextStatus: 'failed',
            error: issue.error,
            reason: 'get_issue_failed',
            recordHostBackoff: true,
          })
          continue
        }
        if (issue.value.number !== issueNumber) {
          queueFailureUpdate({
            wf,
            issueNumber,
            prevState,
            stage: 'get_issue',
            nextStatus: 'failed',
            error: makeError(
              'PROTOCOL_ERROR',
              `读取 Issue #${issueNumber} 返回了不匹配的编号 #${issue.value.number}`,
            ),
            reason: 'issue_number_mismatch',
          })
          continue
        }
        // 已关单的评论是交付记录，不是新需求；但若先前已处于 incomplete/failed 未读全阻断态，
        // 绝不能仅因关单就抹除阻断或伪造完整同步时间，必须保留阻断并继续在 failures 中可见。
        if (issue.value.state !== 'open') {
          if (isSpecSyncBlockingDelivery(wf.spec_sync_status)) {
            queueFailureUpdate({
              wf,
              issueNumber,
              prevState,
              stage: 'get_issue',
              nextStatus: wf.spec_sync_status === 'incomplete' ? 'incomplete' : 'failed',
              error: makeError(
                'WORKSPACE_ERROR',
                `Issue #${issueNumber} 在需求同步未读全/失败期间已关闭，保留阻断直至补齐证据`,
              ),
              reason: prevState?.incomplete_reason ?? 'issue_closed_while_sync_incomplete',
              ...(wf.spec_sync_status === 'incomplete' ? { truncated: true } : {}),
            })
            continue
          }
          const closedNextAt = Number.isFinite(nowMs)
            ? new Date(nowMs + CLOSED_SPEC_SYNC_RECHECK_INTERVAL_MS).toISOString()
            : now
          const closedState: ManagedWorkflowSpecSyncState = {
            status: 'closed',
            last_attempted_at: now,
            last_synced_at: now,
            last_complete_synced_at: prevState?.last_complete_synced_at ?? null,
            last_full_check_at: prevState?.last_full_check_at ?? null,
            last_remote_updated_at:
              issue.value.updatedAt ?? prevState?.last_remote_updated_at ?? null,
            last_remote_comments_count:
              issue.value.commentsCount ?? prevState?.last_remote_comments_count ?? null,
            last_comment_synced_at: prevState?.last_comment_synced_at ?? null,
            last_synced_ledger_revision:
              prevState?.last_synced_ledger_revision ??
              preloaded.latestLedgerRevByWf.get(wf.workflow_id) ??
              null,
            consecutive_failures: 0,
            unchanged_complete_checks: 0,
            last_error_kind: null,
            last_error_detail: null,
            incomplete_reason: null,
            intake_comments_complete: prevState?.intake_comments_complete ?? null,
          }
          pendingUpdates.push({
            workflowId: wf.workflow_id,
            issueNumber,
            prevStatus: wf.spec_sync_status,
            prevErrorKind: prevState?.last_error_kind ?? null,
            prevReason: prevState?.incomplete_reason ?? null,
            nextStatus: 'closed',
            nextSyncAt: closedNextAt,
            nextState: closedState,
          })
          outcomes.push({
            workflowId: wf.workflow_id,
            issueNumber,
            status: 'closed',
            skippedComments: true,
            appliedCount: 0,
            lastCompleteSyncedAt: closedState.last_complete_synced_at ?? null,
            lastSyncedLedgerRevision: closedState.last_synced_ledger_revision ?? null,
          })
          continue
        }
      }

      const trustedAuthors = normalizeTrustedSpecAuthors(wf.trusted_spec_authors)
      const existingCommentIds =
        preloaded.existingCommentsByWf.get(wf.workflow_id) ?? new Set<number>()
      const latestBodyEdit = preloaded.latestBodyEditByWf.get(wf.workflow_id) ?? null
      const knownBotIds =
        preloaded.botIdsByTarget.get(`${normalizeRemoteUrl(wf.remote_url)}#${issueNumber}`) ??
        new Set<number>()

      const lastFullCheckMs =
        prevState?.last_full_check_at !== null && prevState?.last_full_check_at !== undefined
          ? Date.parse(prevState.last_full_check_at)
          : Number.NaN
      const fullCheckDue =
        forceFullCheck ||
        !Number.isFinite(lastFullCheckMs) ||
        (Number.isFinite(nowMs) && nowMs - lastFullCheckMs >= fullCheckIntervalMs)

      const sanitizedIssueBody =
        issue?.ok && wf.intake_issue_body_digest !== null
          ? sanitizeIssueBodyForSpec(issue.value.body)
          : null
      const issueBodyDigest = sanitizedIssueBody !== null ? sha256Text(sanitizedIssueBody) : null
      const prevBodyDigest = latestBodyEdit?.body_digest ?? wf.intake_issue_body_digest
      const bodyDigestChanged =
        sanitizedIssueBody !== null &&
        sanitizedIssueBody !== '' &&
        issueBodyDigest !== null &&
        issueBodyDigest !== prevBodyDigest

      const remoteUpdatedAt = issue?.ok ? (issue.value.updatedAt ?? null) : null
      const remoteCommentsCount = issue?.ok ? (issue.value.commentsCount ?? null) : null
      // 同时核对远端 updatedAt 与 commentsCount 均已观测且无变化，防止 1 秒精度同秒评论或缺失计数误跳过
      const commentsCountMatches =
        remoteCommentsCount !== null &&
        prevState?.last_remote_comments_count !== null &&
        prevState?.last_remote_comments_count !== undefined &&
        prevState.last_remote_comments_count === remoteCommentsCount
      const canSkipCommentRead =
        skipUnchangedCommentsEnabled &&
        !forceFullCheck &&
        !fullCheckDue &&
        wf.spec_sync_status === 'complete' &&
        prevState?.intake_comments_complete !== false &&
        remoteUpdatedAt !== null &&
        prevState?.last_remote_updated_at === remoteUpdatedAt &&
        commentsCountMatches &&
        !bodyDigestChanged

      let appliedForWorkflow = 0
      let maxObservedCommentAt = prevState?.last_comment_synced_at ?? null
      let performedFullCommentRead = false
      let recordedCommentsCount: number | null =
        remoteCommentsCount ?? prevState?.last_remote_comments_count ?? null

      if (canSkipCommentRead) {
        skippedUnchangedComments += 1
      } else {
        const sinceCursor = buildIncrementalSinceCursor(
          wf.spec_sync_status,
          prevState,
          forceFullCheck,
          fullCheckDue,
        )
        performedFullCommentRead = sinceCursor === undefined
        let listed =
          sinceCursor === undefined
            ? await gateway.listIssueComments(wf.remote_url, issueNumber)
            : await gateway.listIssueComments(wf.remote_url, issueNumber, sinceCursor)
        // 若远端 commentsCount 增加但增量 since 返回空页（时钟偏差或并发写延迟），立即回退全量读取防止漏评论
        if (
          listed.ok &&
          !listed.value.truncated &&
          sinceCursor !== undefined &&
          listed.value.comments.length === 0 &&
          remoteCommentsCount !== null &&
          prevState?.last_remote_comments_count !== null &&
          prevState?.last_remote_comments_count !== undefined &&
          remoteCommentsCount > prevState.last_remote_comments_count
        ) {
          performedFullCommentRead = true
          listed = await gateway.listIssueComments(wf.remote_url, issueNumber)
        }
        if (!listed.ok) {
          queueFailureUpdate({
            wf,
            issueNumber,
            prevState,
            stage: 'list_comments',
            nextStatus: 'failed',
            error: listed.error,
            reason: 'list_comments_failed',
            recordHostBackoff: true,
          })
          continue
        }
        if (listed.value.truncated) {
          queueFailureUpdate({
            wf,
            issueNumber,
            prevState,
            stage: 'list_comments',
            nextStatus: 'incomplete',
            error: makeError(
              'WORKSPACE_ERROR',
              `Issue #${issueNumber} 评论分页被截断，未能读全维护者规范补充`,
            ),
            reason: 'comments_truncated',
            truncated: true,
          })
          continue
        }

        // 若全量读取到的评论数少于 issue 头部宣称的 commentsCount（远端最终一致性延迟），记录实际已观测数量以便下轮重读
        if (
          performedFullCommentRead &&
          remoteCommentsCount !== null &&
          listed.value.comments.length < remoteCommentsCount
        ) {
          recordedCommentsCount = listed.value.comments.length
        }

        maxObservedCommentAt = maxIsoTimestamp([
          ...listed.value.comments.map((c) => c.createdAt),
          prevState?.last_comment_synced_at,
          remoteUpdatedAt,
        ])
        const freshComments = listed.value.comments
          .filter((comment) => !existingCommentIds.has(comment.id))
          .filter((comment) => !isKeelMachineComment(comment, knownBotIds))
          .filter((comment) => isTrustedSpecAuthor(comment, trustedAuthors))

        for (const comment of freshComments) {
          const sanitized = sanitizeSupplementBody(comment.body)
          if (sanitized === '') continue

          const item = await applySingleSpecSupplement({
            workflowId: wf.workflow_id,
            repoId: wf.repo_id,
            issueNumber,
            candidate: {
              sourceKind: 'comment',
              commentId: comment.id,
              author: comment.author,
              ...(comment.authorAssociation === undefined
                ? {}
                : { authorAssociation: comment.authorAssociation }),
              createdAt: comment.createdAt,
              sanitizedBody: sanitized,
              bodyDigest: sha256Text(sanitized),
            },
            maxRounds,
            highAutonomyUnlimited:
              resolveAutonomyRuntimeCapabilities(wf.autonomy_preset).autoReworkAndRootRecovery &&
              !explicitMaxRounds,
            now,
          })
          if (item !== null) {
            const commentMs = Date.parse(comment.createdAt)
            if (
              item.outcome === 'applied' &&
              Number.isFinite(nowMs) &&
              Number.isFinite(commentMs)
            ) {
              appliedLatenciesMs.push(Math.max(0, Math.round(nowMs - commentMs)))
            }
            applied.push(item)
            appliedForWorkflow += 1
            existingCommentIds.add(comment.id)
          }
        }
      }

      if (
        issue?.ok &&
        wf.intake_issue_body_digest !== null &&
        bodyDigestChanged &&
        sanitizedIssueBody !== null &&
        issueBodyDigest !== null
      ) {
        const issueSnap = issue.value
        if (
          issueSnap.author !== undefined &&
          isTrustedSpecAuthor(
            {
              author: issueSnap.author,
              ...(issueSnap.authorAssociation === undefined
                ? {}
                : { authorAssociation: issueSnap.authorAssociation }),
            },
            trustedAuthors,
          )
        ) {
          const item = await applySingleSpecSupplement({
            workflowId: wf.workflow_id,
            repoId: wf.repo_id,
            issueNumber,
            candidate: {
              sourceKind: 'issue_body_edit',
              commentId: null,
              author: issueSnap.author,
              ...(issueSnap.authorAssociation === undefined
                ? {}
                : { authorAssociation: issueSnap.authorAssociation }),
              createdAt: issueSnap.updatedAt ?? now,
              sanitizedBody: sanitizedIssueBody,
              bodyDigest: issueBodyDigest,
            },
            maxRounds,
            highAutonomyUnlimited:
              resolveAutonomyRuntimeCapabilities(wf.autonomy_preset).autoReworkAndRootRecovery &&
              !explicitMaxRounds,
            now,
          })
          if (item !== null) {
            const editCreatedIso = issueSnap.updatedAt ?? now
            const editMs = Date.parse(editCreatedIso)
            if (item.outcome === 'applied' && Number.isFinite(nowMs) && Number.isFinite(editMs)) {
              appliedLatenciesMs.push(Math.max(0, Math.round(nowMs - editMs)))
            }
            applied.push(item)
            appliedForWorkflow += 1
          }
        }
      }

      const baseLedgerRev = preloaded.latestLedgerRevByWf.get(wf.workflow_id) ?? null
      const syncedLedgerRevision =
        appliedForWorkflow > 0
          ? await asRole('keel_control', async (client) => {
              const latest = await readLatestObligationLedgerInTx(client, wf.workflow_id)
              return latest?.ledger_revision ?? baseLedgerRev
            })
          : (baseLedgerRev ?? prevState?.last_synced_ledger_revision ?? null)

      const nextUnchanged =
        appliedForWorkflow > 0 ? 0 : (prevState?.unchanged_complete_checks ?? 0) + 1
      const nextSyncAt = computeNextCompleteSyncAt({
        nowIso: now,
        baseIntervalMs,
        idleMaxIntervalMs,
        nearDelivery: wf.near_delivery,
        unchangedCompleteChecks: nextUnchanged,
      })
      const completeState: ManagedWorkflowSpecSyncState = {
        status: 'complete',
        last_attempted_at: now,
        last_synced_at: now,
        last_complete_synced_at: now,
        last_full_check_at: performedFullCommentRead ? now : (prevState?.last_full_check_at ?? now),
        last_remote_updated_at: remoteUpdatedAt ?? prevState?.last_remote_updated_at ?? null,
        last_remote_comments_count: recordedCommentsCount,
        last_comment_synced_at: maxObservedCommentAt,
        last_synced_ledger_revision: syncedLedgerRevision,
        consecutive_failures: 0,
        unchanged_complete_checks: nextUnchanged,
        last_error_kind: null,
        last_error_detail: null,
        incomplete_reason: null,
        intake_comments_complete: true,
      }
      pendingUpdates.push({
        workflowId: wf.workflow_id,
        issueNumber,
        prevStatus: wf.spec_sync_status,
        prevErrorKind: prevState?.last_error_kind ?? null,
        prevReason: prevState?.incomplete_reason ?? null,
        nextStatus: 'complete',
        nextSyncAt,
        nextState: completeState,
      })
      outcomes.push({
        workflowId: wf.workflow_id,
        issueNumber,
        status: 'complete',
        ...(canSkipCommentRead ? { skippedComments: true } : {}),
        appliedCount: appliedForWorkflow,
        lastCompleteSyncedAt: now,
        lastSyncedLedgerRevision: syncedLedgerRevision,
      })
    } catch (error) {
      const keelErr = errorFrom(error, 'CONFLICT', `同步 Issue #${issueNumber} 规范补充失败`)
      queueFailureUpdate({
        wf,
        issueNumber,
        prevState,
        stage: 'apply',
        nextStatus: 'failed',
        error: keelErr,
        reason: 'sync_exception',
        recordHostBackoff: true,
      })
    }
  }

  let oldestUnverifiedAt: string | null = preloaded.oldestBeforeRound
  if (pendingUpdates.length > 0) {
    oldestUnverifiedAt = await asRole('keel_control', async (client) => {
      const updatedRows = await client.query<{ id: string }>(
        `UPDATE managed_workflow w
         SET spec_sync_status = u.status,
             spec_sync_next_at = u.next_at,
             spec_sync_state = u.state
         FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::jsonb[])
           AS u(id, status, next_at, state)
         WHERE w.id = u.id
           AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
         RETURNING w.id`,
        [
          pendingUpdates.map((item) => item.workflowId),
          pendingUpdates.map((item) => item.nextStatus),
          pendingUpdates.map((item) => item.nextSyncAt),
          pendingUpdates.map((item) => JSON.stringify(item.nextState)),
        ],
      )
      const updatedIdSet = new Set(updatedRows.rows.map((row) => row.id))
      // 若本轮触发了 GitHub 主机限流，同步顺延同一主机下本批之外其余到期工作流，避免下轮继续盲打限流主机。
      if (domainBackoffUntil.size > 0) {
        const repoRows = (
          await client.query<{ id: string; remote_url: string }>(
            `SELECT id, remote_url FROM repo WHERE provider = 'github'`,
          )
        ).rows
        const deferredRepoIds: string[] = []
        const deferredUntil: string[] = []
        for (const repoRow of repoRows) {
          const backoff = domainBackoffUntil.get(resolveHostKey(repoRow.remote_url))
          if (backoff !== undefined) {
            deferredRepoIds.push(repoRow.id)
            deferredUntil.push(backoff.retryAt)
          }
        }
        if (deferredRepoIds.length > 0) {
          await client.query(
            `UPDATE managed_workflow w
             SET spec_sync_next_at = GREATEST(
               COALESCE(w.spec_sync_next_at, u.retry_at),
               u.retry_at
             )
             FROM unnest($1::uuid[], $2::timestamptz[]) AS u(repo_id, retry_at)
             WHERE w.repo_id = u.repo_id
               AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
               AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
               AND (w.spec_sync_next_at IS NULL OR w.spec_sync_next_at <= $3::timestamptz)`,
            [deferredRepoIds, deferredUntil, now],
          )
        }
      }
      for (const item of pendingUpdates) {
        if (!updatedIdSet.has(item.workflowId)) continue
        const enteredBlocked =
          isSpecSyncBlockingDelivery(item.nextStatus) &&
          (!isSpecSyncBlockingDelivery(item.prevStatus) ||
            item.prevErrorKind !== (item.nextState.last_error_kind ?? null) ||
            item.prevReason !== (item.nextState.incomplete_reason ?? null))
        const recoveredFromBlocked =
          isSpecSyncBlockingDelivery(item.prevStatus) &&
          !isSpecSyncBlockingDelivery(item.nextStatus)
        if (enteredBlocked) {
          await workflowEvent(client, item.workflowId, 'ManagedWorkflowSpecSyncDegraded', {
            issueNumber: item.issueNumber,
            status: item.nextStatus,
            reason: item.nextState.incomplete_reason,
            errorKind: item.nextState.last_error_kind,
            detail: item.nextState.last_error_detail,
            retryAt: item.nextSyncAt,
          })
        } else if (recoveredFromBlocked) {
          await workflowEvent(client, item.workflowId, 'ManagedWorkflowSpecSyncRecovered', {
            issueNumber: item.issueNumber,
            previousStatus: item.prevStatus,
            status: item.nextStatus,
            lastCompleteSyncedAt: item.nextState.last_complete_synced_at,
            lastSyncedLedgerRevision: item.nextState.last_synced_ledger_revision,
          })
        }
      }
      const oldestAfter = (
        await client.query<{ oldest_complete: string | null }>(
          `SELECT MIN(
                    COALESCE(
                      NULLIF(w.spec_sync_state->>'last_complete_synced_at', '')::timestamptz,
                      w.created_at
                    )
                  )::text AS oldest_complete
           FROM managed_workflow w
           JOIN repo r ON r.id = w.repo_id
           WHERE r.provider = 'github'
             AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
             AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
             AND w.spec_sync_status <> 'closed'
             AND ($1::uuid IS NULL OR w.id = $1)`,
          [options.workflowId ?? null],
        )
      ).rows[0]
      return oldestAfter?.oldest_complete ?? null
    })
  }

  const applyLatencies = [...appliedLatenciesMs].sort((a, b) => a - b)
  const applyLatencyP99Ms =
    applyLatencies.length === 0
      ? null
      : (applyLatencies[
          Math.min(
            applyLatencies.length - 1,
            Math.max(0, Math.ceil(applyLatencies.length * 0.99) - 1),
          )
        ] ?? null)

  return {
    checkedWorkflows: workflows.length,
    applied,
    ...(failures.length === 0 ? {} : { failures }),
    outcomes,
    skippedUnchangedComments,
    skippedByDomainBackoff,
    hasMoreDue: preloaded.hasMoreDue,
    hostRateLimited: domainBackoffUntil.size > 0,
    oldestUnverifiedAt,
    ...(applyLatencyP99Ms === null ? {} : { applyLatencyP99Ms }),
  }
}

async function isDuplicateOrStaleInTx(
  client: PoolClient,
  workflowId: string,
  intakeBodyDigest: string | null,
  candidate: SupplementCandidate,
): Promise<{ readonly skip: true } | { readonly skip: false; readonly revision: number | null }> {
  if (candidate.sourceKind === 'comment') {
    const dup = await client.query(
      `SELECT 1 FROM managed_spec_supplement
       WHERE workflow_id = $1 AND source_kind = 'comment' AND comment_id = $2
       LIMIT 1`,
      [workflowId, candidate.commentId],
    )
    return dup.rowCount === 0 ? { skip: false, revision: null } : { skip: true }
  }
  const latest = await readLatestBodyEditInTx(client, workflowId)
  const prevDigest = latest?.body_digest ?? intakeBodyDigest
  if (prevDigest === null || prevDigest === candidate.bodyDigest) {
    return { skip: true }
  }
  if (
    latest === null &&
    candidate.sanitizedBody.length > LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS &&
    sha256Text(sanitizeLegacyTruncatedIssueBodyForSpec(candidate.sanitizedBody)) === prevDigest
  ) {
    const intakeSource = await readWorkflowSourceInTx(client, workflowId)
    if (sanitizeIssueBodyForSpec(intakeSource.text).includes(candidate.sanitizedBody)) {
      return { skip: true }
    }
  }
  return { skip: false, revision: (latest?.revision ?? 0) + 1 }
}

async function applySingleSpecSupplement(input: {
  readonly workflowId: string
  readonly repoId: string
  readonly issueNumber: number
  readonly candidate: SupplementCandidate
  readonly maxRounds: number
  readonly highAutonomyUnlimited: boolean
  readonly now: string
}): Promise<SpecSupplementApplicationItem | null> {
  // 先只读探测候选阶段，保证后续写事务严格按照 outbox -> ticket_task -> managed_workflow 的全局锁序加锁，避免与 pr-review-poller / decision 死锁。
  const snapshot = await asRole('keel_control', async (client) => {
    const wfRow = (
      await client.query<{
        id: string
        status: string
        current_graph_version: number
        intake_issue_body_digest: string | null
        request: string
        completion_target: 'branch_ready' | 'pr_ready' | 'merged'
      }>(
        'SELECT id, status, current_graph_version, intake_issue_body_digest, request, completion_target FROM managed_workflow WHERE id = $1',
        [input.workflowId],
      )
    ).rows[0]
    if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
      return null
    }
    const check = await isDuplicateOrStaleInTx(
      client,
      input.workflowId,
      wfRow.intake_issue_body_digest,
      input.candidate,
    )
    if (check.skip) return null

    const unmaterializedRes =
      wfRow.current_graph_version > 0
        ? await client.query(
            `SELECT 1 FROM managed_workflow_node
             WHERE workflow_id=$1 AND graph_version=$2 AND ticket_task_id IS NULL
             LIMIT 1`,
            [input.workflowId, wfRow.current_graph_version],
          )
        : { rowCount: 0 }
    const hasUnmaterializedWork =
      wfRow.current_graph_version === 0 || (unmaterializedRes.rowCount ?? 0) > 0

    const tickets = (
      await client.query<
        ManagedTicketTask & {
          readonly node_id: string
          readonly node_status: string
          readonly pr_rework_count: number
          readonly has_check_target: boolean
          readonly latest_pr_number: number | null
          readonly latest_pr_url: string | null
          readonly latest_head_sha: string | null
        }
      >(
        `SELECT n.id AS node_id, n.status AS node_status, t.*,
                ct.task_id IS NOT NULL AS has_check_target,
                ct.pr_number AS latest_pr_number,
                ct.pr_url AS latest_pr_url,
                ct.head_sha AS latest_head_sha
         FROM managed_workflow_node n
         JOIN managed_ticket_task t ON t.id = n.ticket_task_id
         LEFT JOIN LATERAL (
           SELECT task_id, pr_number, pr_url, head_sha
           FROM managed_check_target
           WHERE task_id = t.id
           ORDER BY created_at DESC
           LIMIT 1
         ) ct ON true
         WHERE n.workflow_id = $1
           AND n.graph_version = $2
         ORDER BY t.id ASC`,
        [input.workflowId, wfRow.current_graph_version],
      )
    ).rows
    return { wfRow, tickets, hasUnmaterializedWork }
  })

  if (snapshot === null) return null

  const postPrCandidate = snapshot.tickets.find(
    (t) =>
      !TERMINAL_TICKET_STATUSES.has(t.status) &&
      POST_PR_STATUSES.has(t.status) &&
      (t.status === 'CHECKING' ||
        t.status === 'PR_OPENED' ||
        t.status === 'PR_READY' ||
        t.status === 'PR_CHECKS_FAILED' ||
        t.status === 'MERGING' ||
        t.has_check_target ||
        readPrFromHandoff(t.handoff) !== null),
  )

  try {
    return await asRole('keel_control', async (client) => {
      if (postPrCandidate !== undefined) {
        const sourceTag =
          input.candidate.sourceKind === 'comment'
            ? `comment=${input.candidate.commentId}`
            : 'issue_body_edit'
        // 严格按 outbox -> ticket_task -> managed_workflow 加锁
        const boundary = await blockPendingActionsInTx(
          client,
          postPrCandidate.id,
          `Issue #${input.issueNumber} 收到受信任维护者规范补充（${sourceTag}）`,
          input.now,
        )
        const lockedTask = (
          await client.query<ManagedTicketTask & { readonly pr_rework_count: number }>(
            'SELECT * FROM managed_ticket_task WHERE id = $1 FOR UPDATE',
            [postPrCandidate.id],
          )
        ).rows[0]
        // 锁内再次校验状态仍属于允许 post-PR 返工的集合：若期间发生人工暂停（PAUSED）、
        // 已被认领执行（RUNNING）或已终态，回滚整个事务，绝不覆盖人工暂停或活跃执行租约。
        if (
          lockedTask === undefined ||
          TERMINAL_TICKET_STATUSES.has(lockedTask.status) ||
          !POST_PR_STATUSES.has(lockedTask.status)
        ) {
          throw STALE_POST_PR_SNAPSHOT
        }

        const wfRow = (
          await client.query<{
            id: string
            status: string
            current_graph_version: number
            intake_issue_body_digest: string | null
            request: string
            completion_target: 'branch_ready' | 'pr_ready' | 'merged'
          }>(
            'SELECT id, status, current_graph_version, intake_issue_body_digest, request, completion_target FROM managed_workflow WHERE id = $1 FOR UPDATE',
            [input.workflowId],
          )
        ).rows[0]
        if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
          throw STALE_POST_PR_SNAPSHOT
        }

        const check = await isDuplicateOrStaleInTx(
          client,
          input.workflowId,
          wfRow.intake_issue_body_digest,
          input.candidate,
        )
        if (check.skip) throw STALE_POST_PR_SNAPSHOT
        const actualRevision = check.revision
        const currentNodes =
          wfRow.current_graph_version > 0
            ? await listWorkflowNodesInTx(client, input.workflowId, wfRow.current_graph_version)
            : []
        const updatedLedger =
          input.candidate.sourceKind === 'issue_body_edit'
            ? (
                await applySourceRevisionToObligationLedgerInTx(client, {
                  workflowId: input.workflowId,
                  completionTarget: wfRow.completion_target,
                  fallbackTitle:
                    wfRow.request.split('\n')[0]?.slice(0, 120) ?? `Issue #${input.issueNumber}`,
                  bodyRevision: actualRevision ?? 1,
                  sanitizedBody: input.candidate.sanitizedBody,
                  author: input.candidate.author,
                  nodes: currentNodes,
                  now: input.now,
                })
              ).snapshot
            : await applyTrustedCommentToObligationLedgerInTx(client, {
                workflowId: input.workflowId,
                completionTarget: wfRow.completion_target,
                fallbackTitle:
                  wfRow.request.split('\n')[0]?.slice(0, 120) ?? `Issue #${input.issueNumber}`,
                commentId: input.candidate.commentId ?? 0,
                sanitizedBody: input.candidate.sanitizedBody,
                author: input.candidate.author,
                nodes: currentNodes,
                now: input.now,
              })

        const handoffPr = readPrFromHandoff(lockedTask.handoff)
        const prNumber = postPrCandidate.latest_pr_number ?? handoffPr?.prNumber ?? 0
        const prUrl = postPrCandidate.latest_pr_url ?? handoffPr?.prUrl ?? ''
        const headSha =
          postPrCandidate.latest_head_sha ?? handoffPr?.headSha ?? lockedTask.baseline_commit

        const rowPreviewBody = truncateSpecSupplementRowBody(input.candidate.sanitizedBody)
        await client.query(
          `INSERT INTO managed_spec_supplement (
           id, repo_id, workflow_id, issue_number, source_kind, comment_id, revision,
           author_login, author_association, body, body_digest, comment_created_at,
           phase_applied, applied_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, 'post_pr_rework', $13::timestamptz)`,
          [
            randomUUID(),
            input.repoId,
            input.workflowId,
            input.issueNumber,
            input.candidate.sourceKind,
            input.candidate.commentId,
            actualRevision,
            input.candidate.author,
            input.candidate.authorAssociation ?? null,
            rowPreviewBody,
            input.candidate.bodyDigest,
            input.candidate.createdAt,
            input.now,
          ],
        )

        const sourceDescription =
          input.candidate.sourceKind === 'comment'
            ? '规范补充'
            : `Issue 正文修订（v${actualRevision}）`
        const currentRound = Number(lockedTask.pr_rework_count ?? 0)
        let budgetVerdict: Awaited<ReturnType<typeof checkHighAutonomyRootBudgetInTx>> = {
          allowed: true,
        }
        if (input.highAutonomyUnlimited) {
          budgetVerdict = await checkHighAutonomyRootBudgetInTx(client, {
            taskId: lockedTask.id,
            repoId: lockedTask.repo_id,
            now: input.now,
            requireActiveDelegation: true,
          })
        }
        const exceedsRounds = !input.highAutonomyUnlimited && currentRound >= input.maxRounds
        const exceedsAttempts =
          !input.highAutonomyUnlimited && lockedTask.attempts >= lockedTask.max_attempts
        if (exceedsRounds || !budgetVerdict.allowed || exceedsAttempts) {
          const limitMessage = !budgetVerdict.allowed
            ? budgetVerdict.detail
            : exceedsRounds
              ? `PR_REWORK_LIMIT: 已达 PR 返工上限（${currentRound}/${input.maxRounds}），${sourceDescription}已存档等待人工处理`
              : `ATTEMPT_LIMIT: ticket 尝试预算不足（${lockedTask.attempts}/${lockedTask.max_attempts}），${sourceDescription}已存档`
          const nextGeneration = Number(lockedTask.control_generation) + 1
          const requestSuffix =
            input.candidate.sourceKind === 'comment'
              ? String(input.candidate.commentId)
              : `body-v${actualRevision}`
          if (lockedTask.pending_decision_id === null) {
            const keyInput =
              input.candidate.sourceKind === 'comment'
                ? {
                    taskId: lockedTask.id,
                    prNumber,
                    headSha,
                    commentId: input.candidate.commentId,
                  }
                : {
                    taskId: lockedTask.id,
                    prNumber,
                    headSha,
                    sourceKind: 'issue_body_edit',
                    revision: actualRevision,
                  }
            const decisionKey = `merge-spec-supplement-limit.${sha256CanonicalJson(keyInput)}`
            const opened = await openDecisionRequestForTicket(
              {
                task_id: lockedTask.id,
                repo_id: lockedTask.repo_id,
                stage: 'land',
                attempt: lockedTask.attempts,
                decision_key: decisionKey,
                kind: 'recovery',
                question: `Issue #${input.issueNumber} 收到维护者 @${input.candidate.author} 的${sourceDescription}，但${limitMessage}。请人工决定是否放行、返工或否决取消。`,
                options: [
                  '批准合并当前 PR（走受控 merge_pr）',
                  '带修改意见退回 execute 返工',
                  '否决并关闭 PR / 取消任务',
                ],
                action_category: 'merge_pr.spec_supplement_limit',
                impact: {
                  environment: 'production',
                  reversibility: 'partially_reversible',
                  affected_resources: [`issue:#${input.issueNumber}`, `pr:#${prNumber}`],
                },
                workflow_digest: lockedTask.package_digest,
                initial_status: 'WAITING_HUMAN',
                ...(prNumber > 0
                  ? {
                      writeback_governance: {
                        tier: 'spec_supplement_limit' as const,
                        prNumber,
                        prUrl,
                        headSha,
                        reasons: [limitMessage],
                      },
                    }
                  : {}),
              },
              input.now,
              client,
            )
            if (!opened.ok) throw opened.error
            assertManagedTicketStatusTransition(lockedTask.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await client.query(
              `UPDATE managed_ticket_task
             SET status = 'WAITING_HUMAN',
                 control_generation = $2,
                 pending_decision_id = $3,
                 pending_decision_revision = $4,
                 last_error = $5,
                 lease_token = NULL,
                 lease_until = NULL,
                 updated_at = $6
             WHERE id = $1`,
              [
                lockedTask.id,
                nextGeneration,
                opened.value.id,
                opened.value.revision,
                limitMessage,
                input.now,
              ],
            )
            await client.query(
              `UPDATE managed_workflow_node
             SET status = 'WAITING_HUMAN', last_error = $2, updated_at = $3
             WHERE id = $1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
              [postPrCandidate.node_id, limitMessage, input.now],
            )
          } else {
            assertManagedTicketStatusTransition(lockedTask.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await client.query(
              `UPDATE managed_ticket_task
             SET status = 'WAITING_HUMAN', last_error = $2, updated_at = $3
             WHERE id = $1`,
              [lockedTask.id, limitMessage, input.now],
            )
            await enqueueManagedTicketWriteback(client, {
              ticketTaskId: lockedTask.id,
              event: 'waiting_human',
              now: input.now,
              requestId: `${lockedTask.pending_decision_id}:spec-supplement-limit-${requestSuffix}`,
              revision: lockedTask.pending_decision_revision ?? 1,
              question: `Issue #${input.issueNumber} 收到维护者 @${input.candidate.author} 的${sourceDescription}，但${limitMessage}。`,
              options: ['手动处理当前 PR 后再决定合并或重开', '否决并关闭 PR / 取消任务'],
              rationale: limitMessage,
            })
          }
          await ticketEvent(client, lockedTask.id, 'ManagedSpecSupplementRecorded', {
            sourceKind: input.candidate.sourceKind,
            commentId: input.candidate.commentId,
            ...(actualRevision === null ? {} : { revision: actualRevision }),
            author: input.candidate.author,
            phase: 'post_pr_rework',
            outcome: 'rework_limit',
            reason: limitMessage,
            ...boundary,
          })
          return {
            workflowId: input.workflowId,
            issueNumber: input.issueNumber,
            sourceKind: input.candidate.sourceKind,
            commentId: input.candidate.commentId,
            ...(actualRevision === null ? {} : { revision: actualRevision }),
            author: input.candidate.author,
            phase: 'post_pr_rework',
            outcome: 'rework_limit',
          }
        }

        const nextRound = currentRound + 1
        const effectiveLimit = input.highAutonomyUnlimited
          ? Math.max(input.maxRounds, nextRound)
          : input.maxRounds
        const nextGeneration = Number(lockedTask.control_generation) + 1
        await client.query(
          `UPDATE managed_check_target
         SET status = 'FAILED', last_error = 'SUPERSEDED_BY_SPEC_SUPPLEMENT', updated_at = $2
         WHERE task_id = $1 AND status IN ('PENDING', 'CHECKING')`,
          [lockedTask.id, input.now],
        )
        await client.query(
          `UPDATE managed_decision_request
         SET status = 'CANCELLED', updated_at = $2
         WHERE managed_ticket_task_id = $1 AND status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')`,
          [lockedTask.id, input.now],
        )
        await invalidateNodeEvidence(
          client,
          input.workflowId,
          postPrCandidate.node_id,
          `受信任维护者 @${input.candidate.author} 在 Issue #${input.issueNumber} 提交${sourceDescription}`,
          ['verify', 'review', 'land'],
        )
        await client.query(
          `UPDATE managed_workflow_node
         SET status = 'READY', last_error = NULL, updated_at = $2
         WHERE id = $1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
          [postPrCandidate.node_id, input.now],
        )
        await syncManagedWorkflowStatusInTx(client, input.workflowId, 'READY', undefined, {
          expectedFromStatuses: ['READY', 'RUNNING', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'PAUSED'],
          allowSameNonTerminal: true,
          lastError: null,
          clearLease: true,
          updatedAt: input.now,
        })

        assertManagedTicketStatusTransition(lockedTask.status, 'READY')

        const prReworkHandoff = {
          pr_number: prNumber,
          pr_url: prUrl,
          head_sha: headSha,
          round: nextRound,
          limit: effectiveLimit,
          source: 'spec_supplement',
          source_kind: input.candidate.sourceKind,
          ...(input.candidate.sourceKind === 'comment'
            ? { comment_id: input.candidate.commentId }
            : { body_revision: actualRevision }),
          ledger_revision: updatedLedger.ledger_revision,
          reviewer: input.candidate.author,
          feedback: rowPreviewBody,
          requested_at: input.now,
        }
        await client.query(
          `UPDATE managed_ticket_task
         SET status = 'READY',
             current_stage = 'execute',
             control_generation = $2,
             pr_rework_count = $3,
             max_attempts = CASE WHEN $6::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
             pending_decision_id = NULL,
             pending_decision_revision = NULL,
             lease_token = NULL,
             lease_until = NULL,
             last_error = NULL,
             handoff = (COALESCE(handoff, '{}'::jsonb) - 'pr_decision_approval' - 'external_pr_review') || $4::jsonb,
             updated_at = $5
         WHERE id = $1`,
          [
            lockedTask.id,
            nextGeneration,
            nextRound,
            JSON.stringify(
              buildReworkHandoffPatch(
                {
                  kind: 'pr_review',
                  base_sha: lockedTask.baseline_commit,
                  head_sha: headSha,
                  round: nextRound,
                  limit: effectiveLimit,
                  feedback_facts: prReworkHandoff,
                  requested_at: input.now,
                },
                { pr_rework: prReworkHandoff },
              ),
            ),
            input.now,
            input.highAutonomyUnlimited,
          ],
        )
        await ticketEvent(client, lockedTask.id, 'ManagedSpecSupplementRecorded', {
          sourceKind: input.candidate.sourceKind,
          commentId: input.candidate.commentId,
          ...(actualRevision === null ? {} : { revision: actualRevision }),
          author: input.candidate.author,
          phase: 'post_pr_rework',
          prNumber,
          headSha,
          controlGeneration: nextGeneration,
          ...boundary,
        })
        await ticketEvent(client, lockedTask.id, 'ManagedPrReworkRequested', {
          ...prReworkHandoff,
          controlGeneration: nextGeneration,
          ...boundary,
        })

        return {
          workflowId: input.workflowId,
          issueNumber: input.issueNumber,
          sourceKind: input.candidate.sourceKind,
          commentId: input.candidate.commentId,
          ...(actualRevision === null ? {} : { revision: actualRevision }),
          author: input.candidate.author,
          phase: 'post_pr_rework',
          outcome: 'applied',
        }
      }

      // pre-PR 阶段：先按稳定 ID 升序锁定活动非终态 ticket_task，再锁定 managed_workflow（与全局锁序一致）
      const lockedPreTickets: Array<{
        readonly task: ManagedTicketTask
        readonly nodeId: string
      }> = []
      for (const t of snapshot.tickets) {
        if (TERMINAL_TICKET_STATUSES.has(t.status)) continue
        const locked = (
          await client.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id = $1 FOR UPDATE',
            [t.id],
          )
        ).rows[0]
        if (locked !== undefined && !TERMINAL_TICKET_STATUSES.has(locked.status)) {
          lockedPreTickets.push({ task: locked, nodeId: t.node_id })
        }
      }
      if (lockedPreTickets.length === 0 && !snapshot.hasUnmaterializedWork) {
        return null
      }

      const wfRow = (
        await client.query<{
          id: string
          status: string
          current_graph_version: number
          intake_issue_body_digest: string | null
          request: string
          completion_target: 'branch_ready' | 'pr_ready' | 'merged'
        }>(
          'SELECT id, status, current_graph_version, intake_issue_body_digest, request, completion_target FROM managed_workflow WHERE id = $1 FOR UPDATE',
          [input.workflowId],
        )
      ).rows[0]
      if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
        return null
      }
      const check = await isDuplicateOrStaleInTx(
        client,
        input.workflowId,
        wfRow.intake_issue_body_digest,
        input.candidate,
      )
      if (check.skip) return null
      const actualRevision = check.revision
      const currentNodes =
        wfRow.current_graph_version > 0
          ? await listWorkflowNodesInTx(client, input.workflowId, wfRow.current_graph_version)
          : []
      let ledgerRevision = 1
      let affectedNodeIds: readonly string[] = []
      if (input.candidate.sourceKind === 'issue_body_edit') {
        const updated = await applySourceRevisionToObligationLedgerInTx(client, {
          workflowId: input.workflowId,
          completionTarget: wfRow.completion_target,
          fallbackTitle:
            wfRow.request.split('\n')[0]?.slice(0, 120) ?? `Issue #${input.issueNumber}`,
          bodyRevision: actualRevision ?? 1,
          sanitizedBody: input.candidate.sanitizedBody,
          author: input.candidate.author,
          nodes: currentNodes,
          now: input.now,
        })
        ledgerRevision = updated.snapshot.ledger_revision
        affectedNodeIds = updated.affectedNodeIds
      } else {
        const updated = await applyTrustedCommentWithImpactToObligationLedgerInTx(client, {
          workflowId: input.workflowId,
          completionTarget: wfRow.completion_target,
          fallbackTitle:
            wfRow.request.split('\n')[0]?.slice(0, 120) ?? `Issue #${input.issueNumber}`,
          commentId: input.candidate.commentId ?? 0,
          sanitizedBody: input.candidate.sanitizedBody,
          author: input.candidate.author,
          nodes: currentNodes,
          now: input.now,
        })
        ledgerRevision = updated.snapshot.ledger_revision
        affectedNodeIds = updated.affectedNodeIds
      }

      const prePrRowPreviewBody = truncateSpecSupplementRowBody(input.candidate.sanitizedBody)
      await client.query(
        `INSERT INTO managed_spec_supplement (
         id, repo_id, workflow_id, issue_number, source_kind, comment_id, revision,
         author_login, author_association, body, body_digest, comment_created_at,
         phase_applied, applied_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, 'pre_pr', $13::timestamptz)`,
        [
          randomUUID(),
          input.repoId,
          input.workflowId,
          input.issueNumber,
          input.candidate.sourceKind,
          input.candidate.commentId,
          actualRevision,
          input.candidate.author,
          input.candidate.authorAssociation ?? null,
          prePrRowPreviewBody,
          input.candidate.bodyDigest,
          input.candidate.createdAt,
          input.now,
        ],
      )

      if (lockedPreTickets.length === 0) {
        await workflowEvent(client, input.workflowId, 'ManagedWorkflowSpecSupplementRecorded', {
          sourceKind: input.candidate.sourceKind,
          commentId: input.candidate.commentId,
          ...(actualRevision === null ? {} : { revision: actualRevision }),
          ledgerRevision,
          author: input.candidate.author,
          phase: 'pre_pr',
          bodyDigest: input.candidate.bodyDigest,
        })
        return {
          workflowId: input.workflowId,
          issueNumber: input.issueNumber,
          sourceKind: input.candidate.sourceKind,
          commentId: input.candidate.commentId,
          ...(actualRevision === null ? {} : { revision: actualRevision }),
          author: input.candidate.author,
          phase: 'pre_pr',
          outcome: 'applied',
        }
      }

      const sourceReason =
        input.candidate.sourceKind === 'comment'
          ? `受信任维护者 @${input.candidate.author} 在 Issue #${input.issueNumber} 补充规范`
          : `受信任维护者 @${input.candidate.author} 修订了 Issue #${input.issueNumber} 正文（v${actualRevision}）`

      const affectedSet = new Set(affectedNodeIds)
      const selectiveRewind = snapshot.tickets.length > 1 && affectedSet.size > 0
      for (const { task: locked, nodeId } of lockedPreTickets) {
        const supplementMeta = {
          requirement_ledger_revision: ledgerRevision,
          spec_supplement_latest: {
            source_kind: input.candidate.sourceKind,
            ...(input.candidate.sourceKind === 'comment'
              ? { comment_id: input.candidate.commentId }
              : { revision: actualRevision }),
            ledger_revision: ledgerRevision,
            author: input.candidate.author,
            digest: input.candidate.bodyDigest,
            received_at: input.now,
          },
        }
        const isAffectedNode = !selectiveRewind || affectedSet.has(nodeId)
        const shouldInvalidateAndRewind =
          locked.status === 'READY' && locked.current_stage !== 'execute' && isAffectedNode
        if (shouldInvalidateAndRewind) {
          const nextGen = Number(locked.control_generation) + 1
          await invalidateNodeEvidence(client, input.workflowId, nodeId, sourceReason, [
            'verify',
            'review',
            'land',
          ])
          await client.query(
            `UPDATE managed_ticket_task
           SET current_stage = 'execute',
               control_generation = $2,
               last_error = NULL,
               handoff = COALESCE(handoff, '{}'::jsonb) || $3::jsonb,
               updated_at = $4
           WHERE id = $1`,
            [locked.id, nextGen, JSON.stringify(supplementMeta), input.now],
          )
        } else {
          if (locked.status === 'RUNNING' && isAffectedNode) {
            await invalidateNodeEvidence(client, input.workflowId, nodeId, sourceReason, [
              'verify',
              'review',
              'land',
            ])
          }
          await client.query(
            `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) || $2::jsonb,
               updated_at = CASE WHEN status = 'READY' AND current_stage = 'execute'
                                 THEN updated_at ELSE $3::timestamptz END
           WHERE id = $1`,
            [locked.id, JSON.stringify(supplementMeta), input.now],
          )
        }
        await ticketEvent(client, locked.id, 'ManagedSpecSupplementRecorded', {
          sourceKind: input.candidate.sourceKind,
          commentId: input.candidate.commentId,
          ...(actualRevision === null ? {} : { revision: actualRevision }),
          ledgerRevision,
          author: input.candidate.author,
          phase: 'pre_pr',
          bodyDigest: input.candidate.bodyDigest,
        })
      }

      return {
        workflowId: input.workflowId,
        issueNumber: input.issueNumber,
        sourceKind: input.candidate.sourceKind,
        commentId: input.candidate.commentId,
        ...(actualRevision === null ? {} : { revision: actualRevision }),
        author: input.candidate.author,
        phase: 'pre_pr',
        outcome: 'applied',
      }
    })
  } catch (error) {
    if (error === STALE_POST_PR_SNAPSHOT) return null
    throw error
  }
}
