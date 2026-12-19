/**
 * R4（#249 / #260）：在 Issue 创建工作流之后，持续把受信任维护者评论与 Issue 主正文修订
 * 作为增量规范/需求补充写入只增不改表 `managed_spec_supplement`，并按阶段安全注入执行上下文或触发 PR 返工。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { errorFrom, type KeelError } from '../../contracts/errors.js'
import type { IssueComment, IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { DEFAULT_REVIEW_MAX_ROUNDS } from '../../shared/ids.js'
import { enqueueManagedTicketWriteback } from '../issue-writeback.js'
import {
  isKeelMachineComment,
  isTrustedSpecAuthor,
  loadKnownBotCommentIds,
  normalizeTrustedSpecAuthors,
  sanitizeIssueBodyForSpec,
  sanitizeSupplementBody,
} from '../trusted-comments.js'
import { blockPendingActionsInTx } from './action-control.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import {
  applySourceRevisionToObligationLedgerInTx,
  applyTrustedCommentToObligationLedgerInTx,
  applyTrustedCommentWithImpactToObligationLedgerInTx,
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
}

export interface SpecSupplementSyncResult {
  readonly checkedWorkflows: number
  readonly applied: readonly SpecSupplementApplicationItem[]
  readonly failures?: readonly SpecSupplementFailure[]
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
          item.sanitizedBody,
          sha256Text(item.sanitizedBody),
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

/**
 * 轮询活动中的 `managed_workflow` 关联 Issue 评论与正文变更，吸收新的受信任维护者规范补充：
 *   - PR 尚未产出时：写入 `managed_spec_supplement`（`pre_pr`），同步节点/ticket 上下文，若 ticket 正处于 `verify/review/land` 就绪态则回拨 `execute`；
 *   - 已有开放 PR 阶段（`CHECKING`/`PR_OPENED`/`PR_READY`/`WAITING_HUMAN`/`WAITING_GATEWAY`/`MERGING`）：取消当前 PR 审批/合并待办，令 verify/review/land 证据失效并触发受控返工重新推送；
 *   - 已终态（`DONE`/`FAILED`/`CANCELLED`）的 ticket 或工作流绝不改写。
 */
export async function syncManagedSpecSupplements(
  gateway: Pick<IssueGateway, 'listIssueComments' | 'getIssue'>,
  now: string,
  options: {
    readonly workflowId?: string
    readonly maxPrReworkRounds?: number
    readonly shouldStop?: () => boolean
  } = {},
): Promise<SpecSupplementSyncResult> {
  const explicitMaxRounds = options.maxPrReworkRounds !== undefined
  const maxRounds = options.maxPrReworkRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  const workflows = await asRole('keel_control', async (client) => {
    const res = await client.query<{
      workflow_id: string
      repo_id: string
      autonomy_preset: string
      remote_url: string
      external_issue: string
      intake_issue_body_digest: string | null
      trusted_spec_authors: unknown
    }>(
      `SELECT w.id AS workflow_id, w.repo_id, r.autonomy_preset, r.remote_url, w.external_issue,
              w.intake_issue_body_digest, r.trusted_spec_authors
       FROM managed_workflow w
       JOIN repo r ON r.id = w.repo_id
       WHERE r.provider = 'github'
         AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
         AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
         AND ($1::uuid IS NULL OR w.id = $1)
       ORDER BY w.updated_at ASC, w.id ASC`,
      [options.workflowId ?? null],
    )
    return res.rows
  })

  const applied: SpecSupplementApplicationItem[] = []
  const failures: SpecSupplementFailure[] = []
  for (const wf of workflows) {
    if (options.shouldStop?.()) break
    const issueNumber = parseExternalIssueNumber(wf.external_issue)
    if (issueNumber === null) continue
    try {
      const issue =
        gateway.getIssue === undefined ? null : await gateway.getIssue(wf.remote_url, issueNumber)
      // 已关单的评论是交付记录，不是新需求。远端读失败时等下一轮，不根据旧快照撤销评审。
      if (
        issue !== null &&
        (!issue.ok || issue.value.state !== 'open' || issue.value.number !== issueNumber)
      )
        continue

      const trustedAuthors = normalizeTrustedSpecAuthors(wf.trusted_spec_authors)
      const { knownBotIds, existingCommentIds, latestBodyEdit } = await asRole(
        'keel_control',
        async (client) => {
          const botIds = await loadKnownBotCommentIds(client, wf.remote_url, issueNumber)
          const recorded = await client.query<{ comment_id: string }>(
            `SELECT comment_id::text AS comment_id
             FROM managed_spec_supplement
             WHERE workflow_id = $1 AND source_kind = 'comment' AND comment_id IS NOT NULL`,
            [wf.workflow_id],
          )
          const recordedSet = new Set<number>()
          for (const r of recorded.rows) {
            const parsed = Number(r.comment_id)
            if (Number.isSafeInteger(parsed) && parsed > 0) recordedSet.add(parsed)
          }
          const bodyEdit = await readLatestBodyEditInTx(client, wf.workflow_id)
          return {
            knownBotIds: botIds,
            existingCommentIds: recordedSet,
            latestBodyEdit: bodyEdit,
          }
        },
      )

      const listed = await gateway.listIssueComments(wf.remote_url, issueNumber)
      if (listed.ok && !listed.value.truncated) {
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
          if (item !== null) applied.push(item)
        }
      }

      if (issue?.ok && wf.intake_issue_body_digest !== null) {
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
          const sanitizedBody = sanitizeIssueBodyForSpec(issueSnap.body)
          const bodyDigest = sha256Text(sanitizedBody)
          const prevDigest = latestBodyEdit?.body_digest ?? wf.intake_issue_body_digest
          if (sanitizedBody !== '' && bodyDigest !== prevDigest) {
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
                sanitizedBody,
                bodyDigest,
              },
              maxRounds,
              highAutonomyUnlimited:
                resolveAutonomyRuntimeCapabilities(wf.autonomy_preset).autoReworkAndRootRecovery &&
                !explicitMaxRounds,
              now,
            })
            if (item !== null) applied.push(item)
          }
        }
      }
    } catch (error) {
      failures.push({
        workflowId: wf.workflow_id,
        issueNumber,
        error: errorFrom(error, 'CONFLICT', `同步 Issue #${issueNumber} 规范补充失败`),
      })
    }
  }

  return {
    checkedWorkflows: workflows.length,
    applied,
    ...(failures.length === 0 ? {} : { failures }),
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
            input.candidate.sanitizedBody,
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
          feedback: input.candidate.sanitizedBody,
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
          input.candidate.sanitizedBody,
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
