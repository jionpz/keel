/**
 * R4（#249）：在 Issue 创建工作流之后，持续把受信任维护者评论作为增量规范/需求补充
 * 写入只增不改表 `managed_spec_supplement`，并按阶段安全注入执行上下文或触发 PR 返工。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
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
  sanitizeSupplementBody,
} from '../trusted-comments.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import { blockPendingActionsInTx } from './ticket-control.js'
import { ticketEvent } from './ticket-store.js'
import { invalidateNodeEvidence } from './workflow-store.js'

export type SpecSupplementPhase = 'intake' | 'pre_pr' | 'post_pr_rework'

export interface ManagedSpecSupplementRecord {
  readonly id: string
  readonly comment_id: number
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
  readonly commentId: number
  readonly author: string
  readonly phase: 'pre_pr' | 'post_pr_rework'
  readonly outcome: 'applied' | 'skipped' | 'rework_limit'
}

export interface SpecSupplementSyncResult {
  readonly checkedWorkflows: number
  readonly applied: readonly SpecSupplementApplicationItem[]
}

const POST_PR_STATUSES = new Set([
  'CHECKING',
  'PR_OPENED',
  'PR_READY',
  'WAITING_HUMAN',
  'WAITING_GATEWAY',
  'MERGING',
])

const TERMINAL_TICKET_STATUSES = new Set(['DONE', 'FAILED', 'CANCELLED'])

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
    let inserted = 0
    for (const item of input.supplements) {
      if (item.sanitizedBody === '') continue
      const res = await client.query(
        `INSERT INTO managed_spec_supplement (
           id, repo_id, workflow_id, issue_number, comment_id,
           author_login, author_association, body, body_digest, comment_created_at,
           phase_applied, applied_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, 'intake', $11::timestamptz)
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
      if (res.rowCount === 1) inserted += 1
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
    comment_id: string
    author_login: string
    author_association: string | null
    body: string
    body_digest: string
    comment_created_at: Date | string
    phase_applied: SpecSupplementPhase
    applied_at: Date | string
  }>(
    `SELECT id, comment_id::text AS comment_id, author_login, author_association,
            body, body_digest, comment_created_at, phase_applied, applied_at
     FROM managed_spec_supplement
     WHERE workflow_id = $1
     ORDER BY comment_created_at ASC, comment_id ASC`,
    [workflowId],
  )
  return rows.rows.map((row) => ({
    id: row.id,
    comment_id: Number(row.comment_id),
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
 * 轮询活动中的 `managed_workflow` 关联 Issue 评论，吸收新的受信任维护者规范补充：
 *   - PR 尚未产出时：写入 `managed_spec_supplement`（`pre_pr`），同步节点/ticket 上下文，若 ticket 正处于 `verify/review/land` 就绪态则回拨 `execute`；
 *   - 已有开放 PR 阶段（`CHECKING`/`PR_OPENED`/`PR_READY`/`WAITING_HUMAN`/`WAITING_GATEWAY`/`MERGING`）：取消当前 PR 审批/合并待办，令 verify/review/land 证据失效并触发受控返工重新推送；
 *   - 已终态（`DONE`/`FAILED`/`CANCELLED`）的 ticket 或工作流绝不改写。
 */
export async function syncManagedSpecSupplements(
  gateway: Pick<IssueGateway, 'listIssueComments'>,
  now: string,
  options: { readonly workflowId?: string; readonly maxPrReworkRounds?: number } = {},
): Promise<SpecSupplementSyncResult> {
  const maxRounds = options.maxPrReworkRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  const workflows = await asRole('keel_control', async (client) => {
    const res = await client.query<{
      workflow_id: string
      repo_id: string
      remote_url: string
      external_issue: string
      trusted_spec_authors: unknown
    }>(
      `SELECT w.id AS workflow_id, w.repo_id, r.remote_url, w.external_issue, r.trusted_spec_authors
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
  for (const wf of workflows) {
    const issueNumber = parseExternalIssueNumber(wf.external_issue)
    if (issueNumber === null) continue

    const trustedAuthors = normalizeTrustedSpecAuthors(wf.trusted_spec_authors)
    const { knownBotIds, existingCommentIds } = await asRole('keel_control', async (client) => {
      const botIds = await loadKnownBotCommentIds(client, wf.remote_url, issueNumber)
      const recorded = await client.query<{ comment_id: string }>(
        'SELECT comment_id::text AS comment_id FROM managed_spec_supplement WHERE workflow_id = $1',
        [wf.workflow_id],
      )
      const recordedSet = new Set<number>()
      for (const r of recorded.rows) {
        const parsed = Number(r.comment_id)
        if (Number.isSafeInteger(parsed) && parsed > 0) recordedSet.add(parsed)
      }
      return { knownBotIds: botIds, existingCommentIds: recordedSet }
    })

    const listed = await gateway.listIssueComments(wf.remote_url, issueNumber)
    if (!listed.ok || listed.value.truncated) continue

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
        comment,
        sanitizedBody: sanitized,
        maxRounds,
        now,
      })
      if (item !== null) applied.push(item)
    }
  }

  return { checkedWorkflows: workflows.length, applied }
}

async function applySingleSpecSupplement(input: {
  readonly workflowId: string
  readonly repoId: string
  readonly issueNumber: number
  readonly comment: IssueComment
  readonly sanitizedBody: string
  readonly maxRounds: number
  readonly now: string
}): Promise<SpecSupplementApplicationItem | null> {
  // 先只读探测候选阶段，保证后续写事务严格按照 outbox -> ticket_task -> managed_workflow 的全局锁序加锁，避免与 pr-review-poller / decision 死锁。
  const snapshot = await asRole('keel_control', async (client) => {
    const wfRow = (
      await client.query<{ id: string; status: string; current_graph_version: number }>(
        'SELECT id, status, current_graph_version FROM managed_workflow WHERE id = $1',
        [input.workflowId],
      )
    ).rows[0]
    if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
      return null
    }
    const dup = await client.query(
      'SELECT 1 FROM managed_spec_supplement WHERE workflow_id = $1 AND comment_id = $2 LIMIT 1',
      [input.workflowId, input.comment.id],
    )
    if (dup.rowCount !== 0) return null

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
    return { wfRow, tickets }
  })

  if (snapshot === null) return null

  const postPrCandidate = snapshot.tickets.find(
    (t) =>
      !TERMINAL_TICKET_STATUSES.has(t.status) &&
      POST_PR_STATUSES.has(t.status) &&
      (t.status === 'CHECKING' ||
        t.status === 'PR_OPENED' ||
        t.status === 'PR_READY' ||
        t.status === 'MERGING' ||
        t.has_check_target ||
        readPrFromHandoff(t.handoff) !== null),
  )

  return asRole('keel_control', async (client) => {
    if (postPrCandidate !== undefined) {
      // 严格按 outbox -> ticket_task -> managed_workflow 加锁
      const boundary = await blockPendingActionsInTx(
        client,
        postPrCandidate.id,
        `Issue #${input.issueNumber} 收到受信任维护者规范补充（comment=${input.comment.id}）`,
        input.now,
      )
      const lockedTask = (
        await client.query<ManagedTicketTask & { readonly pr_rework_count: number }>(
          'SELECT * FROM managed_ticket_task WHERE id = $1 FOR UPDATE',
          [postPrCandidate.id],
        )
      ).rows[0]
      if (lockedTask === undefined || TERMINAL_TICKET_STATUSES.has(lockedTask.status)) {
        return null
      }

      const wfRow = (
        await client.query<{ id: string; status: string; current_graph_version: number }>(
          'SELECT id, status, current_graph_version FROM managed_workflow WHERE id = $1 FOR UPDATE',
          [input.workflowId],
        )
      ).rows[0]
      if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
        return null
      }

      const dup = await client.query(
        'SELECT 1 FROM managed_spec_supplement WHERE workflow_id = $1 AND comment_id = $2 LIMIT 1',
        [input.workflowId, input.comment.id],
      )
      if (dup.rowCount !== 0) return null

      const handoffPr = readPrFromHandoff(lockedTask.handoff)
      const prNumber = postPrCandidate.latest_pr_number ?? handoffPr?.prNumber ?? 0
      const prUrl = postPrCandidate.latest_pr_url ?? handoffPr?.prUrl ?? ''
      const headSha =
        postPrCandidate.latest_head_sha ?? handoffPr?.headSha ?? lockedTask.baseline_commit

      await client.query(
        `INSERT INTO managed_spec_supplement (
           id, repo_id, workflow_id, issue_number, comment_id,
           author_login, author_association, body, body_digest, comment_created_at,
           phase_applied, applied_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, 'post_pr_rework', $11::timestamptz)`,
        [
          randomUUID(),
          input.repoId,
          input.workflowId,
          input.issueNumber,
          input.comment.id,
          input.comment.author,
          input.comment.authorAssociation ?? null,
          input.sanitizedBody,
          sha256Text(input.sanitizedBody),
          input.comment.createdAt,
          input.now,
        ],
      )

      const currentRound = Number(lockedTask.pr_rework_count ?? 0)
      if (currentRound >= input.maxRounds || lockedTask.attempts >= lockedTask.max_attempts) {
        const limitMessage =
          currentRound >= input.maxRounds
            ? `PR_REWORK_LIMIT: 已达 PR 返工上限（${currentRound}/${input.maxRounds}），规范补充已存档等待人工处理`
            : `ATTEMPT_LIMIT: ticket 尝试预算不足（${lockedTask.attempts}/${lockedTask.max_attempts}），规范补充已存档`
        const nextGeneration = Number(lockedTask.control_generation) + 1
        if (lockedTask.pending_decision_id === null) {
          const decisionKey = `merge-spec-supplement-limit.${sha256CanonicalJson({
            taskId: lockedTask.id,
            prNumber,
            headSha,
            commentId: input.comment.id,
          })}`
          const opened = await openDecisionRequestForTicket(
            {
              task_id: lockedTask.id,
              repo_id: lockedTask.repo_id,
              stage: 'land',
              attempt: lockedTask.attempts,
              decision_key: decisionKey,
              kind: 'recovery',
              question: `Issue #${input.issueNumber} 收到维护者 @${input.comment.author} 的规范补充，但${limitMessage}。请人工决定是否放行、返工或否决取消。`,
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
                      tier: 'pr_review_limit' as const,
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
            requestId: `${lockedTask.pending_decision_id}:spec-supplement-limit-${input.comment.id}`,
            revision: lockedTask.pending_decision_revision ?? 1,
            question: `Issue #${input.issueNumber} 收到维护者 @${input.comment.author} 的规范补充，但${limitMessage}。`,
            options: ['手动处理当前 PR 后再决定合并或重开', '否决并关闭 PR / 取消任务'],
            rationale: limitMessage,
          })
        }
        await ticketEvent(client, lockedTask.id, 'ManagedSpecSupplementRecorded', {
          commentId: input.comment.id,
          author: input.comment.author,
          phase: 'post_pr_rework',
          outcome: 'rework_limit',
          reason: limitMessage,
          ...boundary,
        })
        return {
          workflowId: input.workflowId,
          issueNumber: input.issueNumber,
          commentId: input.comment.id,
          author: input.comment.author,
          phase: 'post_pr_rework',
          outcome: 'rework_limit',
        }
      }

      const nextRound = currentRound + 1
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
        `受信任维护者 @${input.comment.author} 在 Issue #${input.issueNumber} 补充规范`,
        ['verify', 'review', 'land'],
      )
      await client.query(
        `UPDATE managed_workflow_node
         SET status = 'READY', last_error = NULL, updated_at = $2
         WHERE id = $1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
        [postPrCandidate.node_id, input.now],
      )
      await client.query(
        `UPDATE managed_workflow
         SET status = 'READY', last_error = NULL, lease_token = NULL, lease_until = NULL, updated_at = $2
         WHERE id = $1 AND status NOT IN ('DONE', 'FAILED', 'CANCELLED')`,
        [input.workflowId, input.now],
      )

      const prReworkHandoff = {
        pr_number: prNumber,
        pr_url: prUrl,
        head_sha: headSha,
        round: nextRound,
        limit: input.maxRounds,
        source: 'spec_supplement',
        comment_id: input.comment.id,
        reviewer: input.comment.author,
        feedback: input.sanitizedBody,
        requested_at: input.now,
      }
      await client.query(
        `UPDATE managed_ticket_task
         SET status = 'READY',
             current_stage = 'execute',
             control_generation = $2,
             pr_rework_count = $3,
             pending_decision_id = NULL,
             pending_decision_revision = NULL,
             lease_token = NULL,
             lease_until = NULL,
             last_error = NULL,
             handoff = COALESCE(handoff, '{}'::jsonb) || $4::jsonb,
             updated_at = $5
         WHERE id = $1`,
        [
          lockedTask.id,
          nextGeneration,
          nextRound,
          JSON.stringify({ pr_rework: prReworkHandoff }),
          input.now,
        ],
      )
      await ticketEvent(client, lockedTask.id, 'ManagedSpecSupplementRecorded', {
        commentId: input.comment.id,
        author: input.comment.author,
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
        commentId: input.comment.id,
        author: input.comment.author,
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

    const wfRow = (
      await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM managed_workflow WHERE id = $1 FOR UPDATE',
        [input.workflowId],
      )
    ).rows[0]
    if (wfRow === undefined || ['DONE', 'FAILED', 'CANCELLED'].includes(wfRow.status)) {
      return null
    }
    const dup = await client.query(
      'SELECT 1 FROM managed_spec_supplement WHERE workflow_id = $1 AND comment_id = $2 LIMIT 1',
      [input.workflowId, input.comment.id],
    )
    if (dup.rowCount !== 0) return null

    await client.query(
      `INSERT INTO managed_spec_supplement (
         id, repo_id, workflow_id, issue_number, comment_id,
         author_login, author_association, body, body_digest, comment_created_at,
         phase_applied, applied_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, 'pre_pr', $11::timestamptz)`,
      [
        randomUUID(),
        input.repoId,
        input.workflowId,
        input.issueNumber,
        input.comment.id,
        input.comment.author,
        input.comment.authorAssociation ?? null,
        input.sanitizedBody,
        sha256Text(input.sanitizedBody),
        input.comment.createdAt,
        input.now,
      ],
    )

    for (const { task: locked, nodeId } of lockedPreTickets) {
      const supplementMeta = {
        spec_supplement_latest: {
          comment_id: input.comment.id,
          author: input.comment.author,
          digest: sha256Text(input.sanitizedBody),
          received_at: input.now,
        },
      }
      if (locked.status === 'READY' && locked.current_stage !== 'execute') {
        const nextGen = Number(locked.control_generation) + 1
        await invalidateNodeEvidence(
          client,
          input.workflowId,
          nodeId,
          `受信任维护者 @${input.comment.author} 在 Issue #${input.issueNumber} 补充规范`,
          ['verify', 'review', 'land'],
        )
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
        await client.query(
          `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) || $2::jsonb,
               updated_at = $3
           WHERE id = $1`,
          [locked.id, JSON.stringify(supplementMeta), input.now],
        )
      }
      await ticketEvent(client, locked.id, 'ManagedSpecSupplementRecorded', {
        commentId: input.comment.id,
        author: input.comment.author,
        phase: 'pre_pr',
        bodyDigest: sha256Text(input.sanitizedBody),
      })
    }

    return {
      workflowId: input.workflowId,
      issueNumber: input.issueNumber,
      commentId: input.comment.id,
      author: input.comment.author,
      phase: 'pre_pr',
      outcome: 'applied',
    }
  })
}
