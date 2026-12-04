import type { PoolClient } from 'pg'
import { err, makeError, type Result } from '../contracts/errors.js'
import type { IssueGateway } from '../contracts/issue-gateway.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import { materialize } from '../fact/blob.js'
import { asRole } from '../fact/db.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { PR_BINDING_FILTER } from '../fact/task-pull-request.js'
import { ensureTraceId } from '../fact/trace.js'
import { sha256Text } from '../shared/canonical-json.js'

export type IssueWritebackEvent =
  | 'accepted'
  | 'clarification_requested'
  | 'rejected'
  | 'human_review'
  | 'pr_opened'
  | 'ci_passed'
  | 'abandoned'
  | 'merged'
  | 'revision_pushed'
  | 'revision_limit'

export type ManagedWorkflowWritebackEvent =
  | 'accepted'
  | 'waiting_human'
  | 'pr_opened'
  | 'checks_passed'
  | 'merged'
  | 'paused'
  | 'failed'
  | 'cancelled'

export interface ManagedPrGovernanceWritebackContext {
  readonly tier: 'redline' | 'elevated_review' | 'pr_review_limit' | 'commit_policy'
  readonly prNumber: number
  readonly prUrl: string
  readonly headSha: string
  readonly reasons: readonly string[]
  readonly matchedFiles?: readonly string[]
}

export type ManagedWorkflowWritebackInput =
  | {
      readonly workflowId: string
      readonly event: 'accepted'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
    }
  | {
      readonly workflowId: string
      readonly event: 'waiting_human'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly requestId: string
      readonly revision: number
      readonly question: string
      readonly options: readonly string[]
      readonly rationale?: string
      readonly governanceContext?: ManagedPrGovernanceWritebackContext
    }
  | {
      readonly workflowId: string
      readonly event: 'pr_opened'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly pullRequest: { readonly number: number; readonly url: string }
    }
  | {
      readonly workflowId: string
      readonly event: 'checks_passed'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly pullRequest: {
        readonly number: number
        readonly url: string
        readonly headSha: string
      }
    }
  | {
      readonly workflowId: string
      readonly event: 'merged'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly pullRequest: { readonly number: number; readonly url: string }
      readonly mergeSha: string
      readonly branchDeleted?: boolean
    }
  | {
      readonly workflowId: string
      readonly event: 'paused'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly attempt: number
      readonly action: string
      readonly reason?: string | null
    }
  | {
      readonly workflowId: string
      readonly event: 'failed' | 'cancelled'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly reason?: string | null
    }

export type ManagedTicketWritebackInput =
  | {
      readonly ticketTaskId: string
      readonly event: 'waiting_human'
      readonly now: string
      readonly requestId: string
      readonly revision: number
      readonly question: string
      readonly options: readonly string[]
      readonly rationale?: string
      readonly governanceContext?: ManagedPrGovernanceWritebackContext
    }
  | {
      readonly ticketTaskId: string
      readonly event: 'pr_opened'
      readonly now: string
      readonly pullRequest: { readonly number: number; readonly url: string }
    }
  | {
      readonly ticketTaskId: string
      readonly event: 'checks_passed'
      readonly now: string
      readonly pullRequest: {
        readonly number: number
        readonly url: string
        readonly headSha: string
      }
    }
  | {
      readonly ticketTaskId: string
      readonly event: 'cancelled'
      readonly now: string
      readonly reason?: string | null
    }

const EXTERNAL_ISSUE_REF = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/

interface WritebackInput {
  readonly taskId: string
  readonly state: string
  readonly transition: string
  readonly seq: number
  readonly now: string
}

export async function enqueueIssueWriteback(
  client: PoolClient,
  input: WritebackInput,
): Promise<void> {
  const event = writebackEvent(input.transition)
  if (event === null) return
  const rows = await client.query<{
    repo_id: string
    remote_url: string
    issue_writeback: string
    external_ref: string
  }>(
    `SELECT r.id AS repo_id, r.remote_url, r.issue_writeback, f.external_ref
     FROM task t JOIN repo r ON r.id=t.repo_id
     JOIN task_feedback tf ON tf.task_id=t.id JOIN feedback f ON f.id=tf.feedback_id
     WHERE t.id=$1 AND f.source='github' AND r.issue_writeback<>'off'
     ORDER BY f.external_ref`,
    [input.taskId],
  )
  if (rows.rows.length === 0) return
  const outcome = await client.query<{ body: unknown }>(
    `SELECT body FROM artifact WHERE task_id=$1 AND kind='stage_outcome' AND key='pm'
     ORDER BY version DESC LIMIT 1`,
    [input.taskId],
  )
  const raw = outcome.rows[0]
  const pm = raw === undefined ? {} : ((await materialize(raw.body)) as Record<string, unknown>)
  const pr = await client.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM event WHERE task_id=$1 AND type IN ('SideEffectApplied','SideEffectSkipped')
       AND payload->>'kind'='CreatePullRequest' ORDER BY seq DESC LIMIT 1`,
    [input.taskId],
  )
  if (event === 'pr_opened' && typeof pr.rows[0]?.payload.pr_url !== 'string') return
  const message = writebackMessage(event, input, pm, pr.rows[0]?.payload)
  for (const row of rows.rows) {
    const parsed = parseRemoteUrl(row.remote_url)
    const reference = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/.exec(row.external_ref)
    if (!parsed.ok || reference === null) continue
    const remoteUrl = `https://${parsed.value.host}/${reference[1]}/${reference[2]}.git`
    if (!parseRemoteUrl(remoteUrl).ok) continue
    const dedupeKey = `issue-comment:${input.taskId}:${event}:${input.seq}:${row.external_ref}`
    const body =
      `${message}\n\n<!-- keel:delivery=${dedupeKey} -->\n` +
      `<!-- keel:v1 event=${event} task=${input.taskId} state=${input.state} -->`
    await client.query(
      `INSERT INTO issue_delivery
       (task_id,repo_id,remote_url,issue_number,event_name,dedupe_key,body,close_reason,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        input.taskId,
        row.repo_id,
        remoteUrl,
        Number(reference[3]),
        event,
        dedupeKey,
        body,
        row.issue_writeback === 'comment_and_close' && event === 'rejected' ? 'not_planned' : null,
        input.now,
      ],
    )
  }
}

function writebackEvent(transition: string): IssueWritebackEvent | null {
  if (transition === 'T-003' || transition === 'T-004') return 'accepted'
  if (transition === 'T-005') return 'clarification_requested'
  if (transition === 'T-006') return 'rejected'
  if (['T-013', 'T-020', 'T-023', 'T-026', 'T-031'].includes(transition)) return 'human_review'
  if (transition === 'T-021') return 'pr_opened'
  if (transition === 'T-042') return 'ci_passed'
  if (transition === 'T-024') return 'merged'
  if (transition === 'T-008' || transition === 'T-028' || transition === 'T-027') return 'abandoned'
  return null
}

function writebackMessage(
  event: IssueWritebackEvent,
  input: WritebackInput,
  pm: Record<string, unknown>,
  pr: Record<string, unknown> | undefined,
): string {
  if (event === 'accepted') return `Keel 已接手此问题，Task ${input.taskId}。`
  if (event === 'clarification_requested') {
    const questions = Array.isArray(pm.questions) ? pm.questions : []
    return [
      'Keel 需要补充信息后才能继续。',
      ...questions.map((question, index) => `${index + 1}. ${String(question)}`),
      questions.length === 0 ? String(pm.reason ?? '请补充需求背景与验收标准。') : '',
      '请直接在本 issue 下回复。',
    ]
      .filter(Boolean)
      .join('\n\n')
  }
  if (event === 'rejected') {
    return [
      `Keel 拒收：${String(pm.reject_kind ?? 'not_actionable')}。${String(pm.reason ?? '')}`,
      ...(Array.isArray(pm.evidence) ? pm.evidence.map(String) : []),
      '如仍复现，请附截图后重开。',
    ].join('\n\n')
  }
  if (event === 'human_review') {
    const reasons: Record<string, string> = {
      'T-013': '策略要求人工批准',
      'T-020': 'QA 重试已用尽',
      'T-023': '代码评审重试已用尽',
      'T-026': 'CI 重试已用尽',
      'T-031': '阶段执行重试已用尽',
    }
    return `Keel 等待人工评审：${reasons[input.transition] ?? input.transition}。`
  }
  if (event === 'pr_opened') return `Keel 已开 PR：${String(pr?.url ?? pr?.pr_url ?? '')}。`
  if (event === 'ci_passed') return 'Keel 的 CI 已通过，等待合并。'
  if (event === 'merged') return 'Keel 观察到 PR 已合并。'
  return `Keel 已停止本轮任务：${input.transition === 'T-008' ? '澄清超时' : input.transition === 'T-027' ? 'PR 未合并关闭' : '人工评审超时'}。`
}

interface PrWritebackInput {
  readonly taskId: string
  readonly state: string
  readonly from: string
  readonly transition: string
  readonly seq: number
  readonly now: string
  readonly revisionRound?: number
  readonly maxRevisionRounds?: number
  readonly headSha?: string
  readonly failureReason?: string
}

/**
 * 为外部审核返工相关的转移排队 PR 评论回写（目标固定为 PR，独立于 issue_writeback 开关）。
 */
export async function enqueuePrWriteback(
  client: PoolClient,
  input: PrWritebackInput,
): Promise<void> {
  const event: IssueWritebackEvent | null =
    input.transition === 'T-048'
      ? 'revision_pushed'
      : input.transition === 'T-047'
        ? 'revision_limit'
        : input.transition === 'T-031' && input.from === 'S-REVISING'
          ? 'human_review'
          : null
  if (event === null) return

  const info = await client.query<{
    repo_id: string
    remote_url: string
    pr_number: string | null
    external_ref: string | null
  }>(
    `SELECT r.id AS repo_id, r.remote_url,
            (SELECT e.payload->>'pr_number' FROM event e
             WHERE e.task_id=t.id AND ${PR_BINDING_FILTER}
             ORDER BY e.seq DESC LIMIT 1) AS pr_number,
            (SELECT f.external_ref FROM task_feedback tf JOIN feedback f ON f.id=tf.feedback_id
             WHERE tf.task_id=t.id AND f.source='github' AND f.external_ref ~ '^[^#]+#[1-9][0-9]*$'
             ORDER BY f.received_at ASC LIMIT 1) AS external_ref
     FROM task t JOIN repo r ON r.id=t.repo_id
     WHERE t.id=$1`,
    [input.taskId],
  )
  const row = info.rows[0]
  if (row === undefined || row.pr_number === null) return
  const prNumber = Number(row.pr_number)
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return

  const parsed = parseRemoteUrl(row.remote_url)
  let remoteUrl: string
  if (parsed.ok) {
    remoteUrl = `https://${parsed.value.host}/${parsed.value.owner}/${parsed.value.repo}.git`
    if (!parseRemoteUrl(remoteUrl).ok) return
  } else if (row.remote_url.startsWith('file://') && row.external_ref !== null) {
    remoteUrl = row.remote_url
  } else {
    return
  }

  let message: string
  if (event === 'revision_pushed') {
    const round = input.revisionRound ?? 1
    const shaSuffix = input.headSha === undefined ? '' : `（提交 \`${input.headSha.slice(0, 7)}\`）`
    message = `Keel 已完成第 ${round} 轮外部审核返工并推送${shaSuffix}，等待 CI 与审核。`
  } else if (event === 'revision_limit') {
    const round = input.revisionRound ?? input.maxRevisionRounds ?? 0
    const limit = input.maxRevisionRounds ?? round
    message = `Keel 外部审核返工已达上限（已完成 ${round}/${limit} 轮），转人工评审，不再自动返工。`
  } else {
    const detail = input.failureReason?.trim()
    message =
      detail && detail.length > 0
        ? `Keel 外部审核返工未通过验证，转人工评审：${detail}`
        : 'Keel 外部审核返工重试耗尽，转人工评审。'
  }

  const dedupeKey = `pr-comment:${input.taskId}:${event}:${input.seq}:${prNumber}`
  const roundAttr = input.revisionRound === undefined ? '' : ` round=${input.revisionRound}`
  const body =
    `${message}\n\n<!-- keel:delivery=${dedupeKey} -->\n` +
    `<!-- keel:v1 event=${event} task=${input.taskId} state=${input.state}${roundAttr} -->`

  await client.query(
    `INSERT INTO issue_delivery
     (task_id,repo_id,remote_url,issue_number,target_kind,event_name,dedupe_key,body,close_reason,created_at)
     VALUES ($1,$2,$3,$4,'pr',$5,$6,$7,NULL,$8) ON CONFLICT (dedupe_key) DO NOTHING`,
    [input.taskId, row.repo_id, remoteUrl, prNumber, event, dedupeKey, body, input.now],
  )
}

/** 查询 Keel 已在该 PR 发出的评论 ID 集合，用于同账号下可靠排除自评。 */
export async function loadKeelPrCommentIds(
  repoId: string,
  prNumber: number,
): Promise<ReadonlySet<number>> {
  const rows = await asRole('keel_control', (client) =>
    client.query<{ comment_id: string }>(
      `SELECT comment_id FROM issue_delivery
       WHERE repo_id=$1 AND issue_number=$2 AND target_kind='pr' AND comment_id IS NOT NULL`,
      [repoId, prNumber],
    ),
  )
  return new Set(
    rows.rows
      .map((row) => Number(row.comment_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  )
}

function resolveManagedTarget(
  repoRemoteUrl: string,
  externalIssue: string,
): { readonly remoteUrl: string; readonly issueNumber: number } | null {
  const reference = EXTERNAL_ISSUE_REF.exec(externalIssue)
  if (reference === null) return null
  const issueNumber = Number(reference[3])
  const parsed = parseRemoteUrl(repoRemoteUrl)
  if (parsed.ok) {
    const remoteUrl = `https://${parsed.value.host}/${reference[1]}/${reference[2]}.git`
    if (!parseRemoteUrl(remoteUrl).ok) return null
    return { remoteUrl, issueNumber }
  }
  if (repoRemoteUrl.startsWith('file://')) {
    return { remoteUrl: repoRemoteUrl, issueNumber }
  }
  return null
}

function managedWritebackDetails(
  workflowId: string,
  externalRef: string,
  input: ManagedWorkflowWritebackInput,
): { readonly state: ManagedWorkflowStatus; readonly dedupeKey: string; readonly message: string } {
  switch (input.event) {
    case 'accepted':
      return {
        state: input.state ?? 'ROUTING',
        dedupeKey: `managed-issue:${workflowId}:accepted:bound:${externalRef}`,
        message: `Keel 已接手此问题，Workflow \`${workflowId}\`。`,
      }
    case 'waiting_human': {
      const rationale = input.rationale?.trim()
      const gov = input.governanceContext
      const govLines: string[] = []
      if (gov !== undefined) {
        const tierLabel =
          gov.tier === 'redline'
            ? '红线阻断（`redline`）'
            : gov.tier === 'elevated_review'
              ? '加审门禁（`elevated_review`）'
              : gov.tier === 'commit_policy'
                ? '提交规范模板校验失败（`commit_policy`）'
                : '外部审核返工上限（`pr_review_limit`）'
        govLines.push(
          `- **触发层级**：${tierLabel}`,
          `- **关联 PR**：#${gov.prNumber}（${gov.prUrl}）· 提交 \`${gov.headSha}\``,
        )
        if (gov.reasons.length > 0) {
          govLines.push(`- **命中规则/原因**：${gov.reasons.join('；')}`)
        }
        if (gov.matchedFiles !== undefined && gov.matchedFiles.length > 0) {
          const preview = gov.matchedFiles
            .slice(0, 10)
            .map((f) => `\`${f}\``)
            .join(', ')
          const suffix =
            gov.matchedFiles.length > 10 ? ` 等共 ${gov.matchedFiles.length} 个文件` : ''
          govLines.push(`- **命中路径**：${preview}${suffix}`)
        }
      }
      const message = [
        `Keel 工作流 \`${workflowId}\` 需要人工决策：`,
        input.question,
        ...govLines,
        ...input.options.map((opt, index) => `${index + 1}. ${opt}`),
        ...(rationale ? [`说明：${rationale}`] : []),
        `请前往控制台或通过自动化 API 处理决策请求 \`${input.requestId}\`（revision ${input.revision}）。`,
      ].join('\n\n')
      return {
        state: input.state ?? 'WAITING_HUMAN',
        dedupeKey: `managed-issue:${workflowId}:waiting_human:${input.requestId}:r${input.revision}:${externalRef}`,
        message,
      }
    }
    case 'pr_opened':
      return {
        state: input.state ?? 'WAITING_GATEWAY',
        dedupeKey: `managed-issue:${workflowId}:pr_opened:pr-${input.pullRequest.number}:${externalRef}`,
        message: `Keel 已创建 PR #${input.pullRequest.number}：${input.pullRequest.url}`,
      }
    case 'checks_passed':
      return {
        state: input.state ?? 'PR_READY',
        dedupeKey: `managed-issue:${workflowId}:checks_passed:pr-${input.pullRequest.number}:${input.pullRequest.headSha}:${externalRef}`,
        message: `Keel 已确认 PR #${input.pullRequest.number}（${input.pullRequest.url}，提交 \`${input.pullRequest.headSha.slice(0, 7)}\`）必需检查通过，等待合并。`,
      }
    case 'merged': {
      const branchNote =
        input.branchDeleted === true ? '；源分支已删除' : input.branchDeleted === false ? '' : ''
      return {
        state: input.state ?? 'DONE',
        dedupeKey: `managed-issue:${workflowId}:merged:pr-${input.pullRequest.number}:${input.mergeSha}:${externalRef}`,
        message: `Keel 已自动合并 PR #${input.pullRequest.number}（${input.pullRequest.url}，合并提交 \`${input.mergeSha.slice(0, 7)}\`）${branchNote}。`,
      }
    }
    case 'paused': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${reason}` : '。'
      const reasonHash = sha256Text(`${input.action}:${input.reason ?? ''}`).slice(0, 16)
      return {
        state: input.state ?? 'PAUSED',
        dedupeKey: `managed-issue:${workflowId}:paused:a${input.attempt}:${reasonHash}:${externalRef}`,
        message: `Keel 工作流 \`${workflowId}\` 已暂停${suffix}`,
      }
    }
    case 'failed': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${reason}` : '。'
      return {
        state: input.state ?? 'FAILED',
        dedupeKey: `managed-issue:${workflowId}:failed:terminal:${externalRef}`,
        message: `Keel 工作流 \`${workflowId}\` 执行失败${suffix}`,
      }
    }
    case 'cancelled': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${reason}` : '。'
      return {
        state: input.state ?? 'CANCELLED',
        dedupeKey: `managed-issue:${workflowId}:cancelled:terminal:${externalRef}`,
        message: `Keel 已取消工作流 \`${workflowId}\`${suffix}`,
      }
    }
  }
}

/**
 * 为 managed workflow 入队源 GitHub issue 状态回写（事务内纯 SQL 写入，不调外网）。
 *
 * `repo.issue_writeback = 'off'` 或无有效 `external_issue` 时直接跳过；
 * 仅在仓库配置为 `comment_and_close` 且事件为 `merged` 时写入 `close_reason = 'completed'` 自动关单，
 * 其他进度通知事件保持 `close_reason = NULL`。
 */
export async function enqueueManagedWorkflowWriteback(
  client: PoolClient,
  input: ManagedWorkflowWritebackInput,
): Promise<void> {
  const row = (
    await client.query<{
      repo_id: string
      remote_url: string
      issue_writeback: string
      external_issue: string | null
    }>(
      `SELECT r.id AS repo_id, r.remote_url, r.issue_writeback, w.external_issue
       FROM managed_workflow w
       JOIN repo r ON r.id = w.repo_id
       WHERE w.id = $1 AND w.external_issue IS NOT NULL AND r.issue_writeback <> 'off'`,
      [input.workflowId],
    )
  ).rows[0]
  if (row === undefined || row.external_issue === null) return

  const target = resolveManagedTarget(row.remote_url, row.external_issue)
  if (target === null) return

  const { state, dedupeKey, message } = managedWritebackDetails(
    input.workflowId,
    row.external_issue,
    input,
  )
  const body =
    `${message}\n\n<!-- keel:delivery=${dedupeKey} -->\n` +
    `<!-- keel:v1 event=${input.event} workflow=${input.workflowId} state=${state} -->`
  const closeReason =
    row.issue_writeback === 'comment_and_close' && input.event === 'merged' ? 'completed' : null

  await client.query(
    `INSERT INTO issue_delivery
     (task_id, managed_workflow_id, repo_id, remote_url, issue_number, target_kind, event_name, dedupe_key, body, close_reason, created_at)
     VALUES (NULL, $1, $2, $3, $4, 'issue', $5, $6, $7, $8, $9)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      input.workflowId,
      row.repo_id,
      target.remoteUrl,
      target.issueNumber,
      input.event,
      dedupeKey,
      body,
      closeReason,
      input.now,
    ],
  )
}

/** 由 managed ticket 节点事件反查所属 workflow 并将回写意图入队（独立 CLI ticket 无所属 workflow 时静默跳过）。 */
export async function enqueueManagedTicketWriteback(
  client: PoolClient,
  input: ManagedTicketWritebackInput,
): Promise<void> {
  const row = (
    await client.query<{ id: string }>(
      `SELECT w.id
       FROM managed_workflow_node n
       JOIN managed_workflow w ON w.id = n.workflow_id
       WHERE n.ticket_task_id = $1
       ORDER BY n.graph_version DESC
       LIMIT 1`,
      [input.ticketTaskId],
    )
  ).rows[0]
  if (row === undefined) return
  await enqueueManagedWorkflowWriteback(client, {
    ...input,
    workflowId: row.id,
  })
}

export async function drainIssueWriteback(
  gateway: IssueGateway,
  now: string,
  options: {
    readonly limit?: number
    readonly maxAttempts?: number
    readonly taskId?: string
    readonly workflowId?: string
  } = {},
): Promise<number> {
  let delivered = 0
  const limit = options.limit ?? 20
  const maxAttempts = options.maxAttempts ?? 5
  const taskId = options.taskId ?? null
  const workflowId = options.workflowId ?? null
  for (let index = 0; index < limit; index++) {
    const worked = await asRole('keel_control', async (client) => {
      const pending = await client.query<{
        id: string
        task_id: string | null
        managed_workflow_id: string | null
        remote_url: string
        issue_number: number
        target_kind: 'issue' | 'pr'
        event_name: string
        dedupe_key: string
        body: string
        close_reason: 'completed' | 'not_planned' | null
        issue_writeback: string
        comment_id: string | null
      }>(
        `SELECT d.*,r.issue_writeback FROM issue_delivery d JOIN repo r ON r.id=d.repo_id
         WHERE d.delivered_at IS NULL AND d.attempts<$1
           AND (d.target_kind='pr' OR r.issue_writeback<>'off')
           AND ($2::uuid IS NULL OR d.task_id=$2)
           AND ($3::uuid IS NULL OR d.managed_workflow_id=$3)
         ORDER BY d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
        [maxAttempts, taskId, workflowId],
      )
      const row = pending.rows[0]
      if (row === undefined) return false
      await client.query('UPDATE issue_delivery SET attempts=attempts+1 WHERE id=$1', [row.id])
      let commentId = row.comment_id === null ? null : Number(row.comment_id)
      let result: Result<unknown>
      try {
        const listed = await gateway.listIssueComments(row.remote_url, row.issue_number)
        if (!listed.ok) result = listed
        else if (listed.value.truncated)
          result = err(makeError('CONFLICT', '评论分页截断，无法安全判重；未发送评论'))
        else {
          const actor = await gateway.issueActor(row.remote_url)
          if (!actor.ok) result = actor
          else {
            commentId ??=
              listed.value.comments.find(
                (comment) =>
                  comment.author.toLowerCase() === actor.value.toLowerCase() &&
                  comment.body.includes(`<!-- keel:delivery=${row.dedupe_key} -->`),
              )?.id ?? null
            if (commentId === null) {
              const created = await gateway.createIssueComment(
                row.remote_url,
                row.issue_number,
                row.body,
              )
              result = created
              if (created.ok) commentId = created.value.id
            } else result = { ok: true, value: undefined }
            if (
              result.ok &&
              row.target_kind === 'issue' &&
              row.close_reason !== null &&
              row.issue_writeback === 'comment_and_close'
            )
              result = await gateway.closeIssue(row.remote_url, row.issue_number, row.close_reason)
          }
        }
      } catch {
        result = err(makeError('HARNESS_UNAVAILABLE', 'Issue 网关调用异常'))
      }
      await client.query(
        `UPDATE issue_delivery SET comment_id=$2,
         delivered_at=CASE WHEN $3 THEN $4::timestamptz ELSE NULL END WHERE id=$1`,
        [row.id, commentId, result.ok, now],
      )
      const payload = {
        kind: 'IssueWriteback',
        event_name: row.event_name,
        dedupe_key: row.dedupe_key,
        comment_id: commentId,
        ...(result.ok
          ? {}
          : {
              error_kind: result.error.kind,
              http_status: /HTTP (\d{3})/.exec(result.error.detail)?.[1] ?? null,
            }),
      }
      if (row.task_id !== null) {
        const traceId = await ensureTraceId(client, row.task_id, now)
        await client.query(
          `INSERT INTO event (task_id,type,payload,trace_id,occurred_at) VALUES ($1,$2,$3::jsonb,$4,$5)`,
          [
            row.task_id,
            result.ok ? 'SideEffectApplied' : 'SideEffectFailed',
            JSON.stringify(payload),
            traceId,
            now,
          ],
        )
      } else if (row.managed_workflow_id !== null) {
        await client.query(
          `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES ($1,$2,$3::jsonb)`,
          [
            row.managed_workflow_id,
            result.ok ? 'ManagedWorkflowWritebackApplied' : 'ManagedWorkflowWritebackFailed',
            JSON.stringify(payload),
          ],
        )
      }
      if (result.ok) delivered++
      return result.ok
    })
    if (!worked) break
  }
  return delivered
}
