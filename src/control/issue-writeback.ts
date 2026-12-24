import type { PoolClient } from 'pg'
import { err, makeError, type Result } from '../contracts/errors.js'
import {
  ISSUE_COMMENT_DEADLINE_PASSED,
  type IssueCommentSendDeadline,
  type IssueGateway,
} from '../contracts/issue-gateway.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import { asRole } from '../fact/db.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'
import { humanizeErrorText } from '../shared/human-labels.js'
import { ownerRecoveryChoiceCopy } from '../shared/rescue-causality-labels.js'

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
  readonly tier:
    | 'redline'
    | 'elevated_review'
    | 'pr_review_limit'
    | 'spec_supplement_limit'
    | 'commit_policy'
  readonly prNumber: number
  readonly prUrl: string
  readonly headSha: string
  readonly reasons: readonly string[]
  readonly matchedFiles?: readonly string[]
}

export interface WaitingHumanImpactDigestInput {
  readonly environment: string
  readonly reversibility: string
  readonly affected_resources: readonly string[]
}

/**
 * 计算 `waiting_human` 外部通知的实质内容摘要（忽略 `revision`、`rationale` 与纯表述润色）：
 * 同义换版（如旧菜单清洗或无实质变化的监督重评）与重连重试命中相同 `dedupe_key` 只打扰一次；
 * 新 `headSha`、变更选项集或变更影响范围则生成新摘要以允许显式重授权通知。
 */
export function computeWaitingHumanMaterialDigest(input: {
  readonly decisionKey?: string
  readonly kind?: string
  readonly actionCategory?: string
  readonly question: string
  readonly options: readonly string[]
  readonly impact?: WaitingHumanImpactDigestInput
  readonly governanceContext?: ManagedPrGovernanceWritebackContext
}): string {
  const gov = input.governanceContext
  return sha256CanonicalJson({
    key: input.decisionKey?.trim() || input.question.trim(),
    kind: input.kind ?? null,
    category: input.actionCategory ?? null,
    options: [...input.options].map((opt) => opt.trim()).sort(),
    impact:
      input.impact === undefined
        ? null
        : {
            env: input.impact.environment,
            rev: input.impact.reversibility,
            res: [...input.impact.affected_resources].sort(),
          },
    governance:
      gov === undefined
        ? null
        : {
            tier: gov.tier,
            pr: gov.prNumber,
            head: gov.headSha,
            files: [...(gov.matchedFiles ?? [])].sort(),
          },
  }).slice(0, 16)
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
      readonly decisionKey?: string
      readonly kind?: string
      readonly actionCategory?: string
      readonly impact?: WaitingHumanImpactDigestInput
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
      readonly externalManualMerge?: boolean
    }
  | {
      readonly workflowId: string
      readonly event: 'paused'
      readonly state?: ManagedWorkflowStatus
      readonly now: string
      readonly action: string
      readonly attempt: number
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
      readonly decisionKey?: string
      readonly kind?: string
      readonly actionCategory?: string
      readonly impact?: WaitingHumanImpactDigestInput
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
      readonly event: 'merged'
      readonly now: string
      readonly pullRequest: { readonly number: number; readonly url: string }
      readonly mergeSha: string
      readonly branchDeleted?: boolean
      readonly externalManualMerge?: boolean
    }
  | {
      readonly ticketTaskId: string
      readonly event: 'cancelled'
      readonly now: string
      readonly reason?: string | null
    }

const EXTERNAL_ISSUE_REF = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/

interface WaitingHumanNoticeBinding {
  readonly requestId: string
  readonly revision: number
}

/** m-key 故意不带修订；只从系统生成的末尾行动行取号，不信任问题/说明中的任意内容。 */
function waitingHumanNoticeBinding(
  workflowId: string,
  dedupeKey: string,
  body: string,
): WaitingHumanNoticeBinding | null {
  const prefix = `managed-issue:${workflowId}:waiting_human:`
  if (!dedupeKey.startsWith(prefix)) return null
  const key =
    /^(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::[A-Za-z0-9._-]+)?):(?:r([1-9]\d*)|m-[0-9a-f]{16}):/i.exec(
      dedupeKey.slice(prefix.length),
    )
  if (key?.[2] === undefined) return null
  const [instruction, space, delivery, event] = body.trimEnd().split('\n').slice(-4)
  const callToAction =
    space === '' &&
    delivery === `<!-- keel:delivery=${dedupeKey} -->` &&
    event?.startsWith(`<!-- keel:v1 event=waiting_human workflow=${workflowId} state=`)
      ? /^请前往控制台或通过自动化 API 处理决策请求 `([^`]+)`（revision ([1-9]\d*)）。$/.exec(
          instruction ?? '',
        )
      : null
  if (callToAction !== null && callToAction[1] !== key[1] && callToAction[1] !== key[2]) {
    return null
  }
  if (key[3] !== undefined && callToAction !== null && callToAction[2] !== key[3]) return null
  const revision = Number(callToAction?.[2] ?? key[3])
  return Number.isInteger(revision) && revision > 0 && revision <= 2_147_483_647
    ? { requestId: key[2], revision }
    : null
}

type NoticeRejectionReason =
  | 'resolved_or_superseded'
  | 'expired'
  | 'not_current_owner_wait'
  | 'unbound_notice_revision'

interface WaitingHumanNoticeState {
  readonly req_status: string
  readonly expires_at_ms: number | null
  readonly has_solved: boolean
  readonly is_current: boolean
}

async function readWaitingHumanNoticeState(
  c: PoolClient,
  workflowId: string,
  repoId: string,
  binding: WaitingHumanNoticeBinding | null,
): Promise<WaitingHumanNoticeState | undefined> {
  if (binding === null) return undefined
  return (
    await c.query<WaitingHumanNoticeState>(
      `SELECT r.status AS req_status,
              (EXTRACT(EPOCH FROM r.expires_at) * 1000)::double precision AS expires_at_ms,
              EXISTS (
                SELECT 1 FROM managed_decision_resolution res
                WHERE res.request_id=r.id AND res.request_revision=r.revision
                  AND res.disposition IN ('human_confirmed','delegated')
              ) AS has_solved,
              (
                (r.managed_ticket_task_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM managed_ticket_task t
                  JOIN managed_workflow_node n ON n.ticket_task_id=t.id
                  JOIN managed_workflow w ON w.id=n.workflow_id AND w.current_graph_version=n.graph_version
                  WHERE t.id=r.managed_ticket_task_id AND t.repo_id=r.repo_id
                    AND t.status='WAITING_HUMAN'
                    AND t.pending_decision_id=r.id AND t.pending_decision_revision=r.revision
                    AND w.id=$2 AND w.repo_id=$4
                    AND w.status NOT IN ('DONE','CANCELLED','FAILED')
                ))
                OR (r.managed_ticket_task_id IS NULL AND r.node_id = ('root:' || $2::text) AND EXISTS (
                  SELECT 1 FROM managed_workflow w
                  WHERE w.id=$2 AND w.repo_id=$4 AND w.status='WAITING_HUMAN'
                    AND NOT EXISTS (
                      SELECT 1 FROM managed_decision_request r2
                      WHERE r2.id=r.id AND r2.revision > r.revision
                    )
                ))
              ) AS is_current
       FROM managed_decision_request r
       WHERE r.id=$1 AND r.revision=$3`,
      [binding.requestId, workflowId, binding.revision, repoId],
    )
  ).rows[0]
}

function waitingHumanNoticeRejection(
  binding: WaitingHumanNoticeBinding | null,
  state: WaitingHumanNoticeState | undefined,
  nowMs: number,
): NoticeRejectionReason | null {
  if (binding === null) return 'unbound_notice_revision'
  if (
    state?.has_solved ||
    ['RESOLVED', 'SUPERSEDED', 'CANCELLED'].includes(state?.req_status ?? '')
  ) {
    return 'resolved_or_superseded'
  }
  if (state?.expires_at_ms != null && (!Number.isFinite(nowMs) || nowMs >= state.expires_at_ms))
    return 'expired'
  return state?.req_status === 'WAITING_HUMAN' && state.is_current ? null : 'not_current_owner_wait'
}

function managedIssueBody(
  workflowId: string,
  event: ManagedWorkflowWritebackEvent,
  detail: ReturnType<typeof managedWritebackDetails>,
): string {
  return (
    `${detail.message}\n\n<!-- keel:delivery=${detail.dedupeKey} -->\n` +
    `<!-- keel:v1 event=${event} workflow=${workflowId} state=${detail.state} -->`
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
  options?: { readonly isMaterialUpdate?: boolean },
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
            ? '安全红线阻断'
            : gov.tier === 'elevated_review'
              ? '高危文件加审门禁'
              : gov.tier === 'commit_policy'
                ? '提交规范检查未通过'
                : gov.tier === 'spec_supplement_limit'
                  ? '补充需求返工上限'
                  : '外部评审返工上限'
        govLines.push(
          `- **触发原因**：${tierLabel}`,
          `- **关联 PR**：#${gov.prNumber}（${gov.prUrl}）· 提交 \`${gov.headSha.slice(0, 7)}\``,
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
      const materialDigest = computeWaitingHumanMaterialDigest({
        ...(input.decisionKey === undefined ? {} : { decisionKey: input.decisionKey }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.actionCategory === undefined ? {} : { actionCategory: input.actionCategory }),
        question: input.question,
        options: input.options,
        ...(input.impact === undefined ? {} : { impact: input.impact }),
        ...(gov === undefined ? {} : { governanceContext: gov }),
      })
      const headline = options?.isMaterialUpdate
        ? `Keel 工作流 \`${workflowId}\` 决策事项发生实质变更，需要重新确认：`
        : `Keel 工作流 \`${workflowId}\` 需要人工决策：`
      const message = [
        headline,
        input.question,
        ...govLines,
        ...input.options.map((opt, index) => {
          const copy = ownerRecoveryChoiceCopy(input.actionCategory, opt)
          return `${index + 1}. ${copy ? `${copy.label}。${copy.consequence}` : opt}`
        }),
        ...(rationale ? [`说明：${rationale}`] : []),
        `请前往控制台或通过自动化 API 处理决策请求 \`${input.requestId.split(':', 1)[0]}\`（revision ${input.revision}）。`,
      ].join('\n\n')
      return {
        state: input.state ?? 'WAITING_HUMAN',
        dedupeKey: `managed-issue:${workflowId}:waiting_human:${input.requestId}:m-${materialDigest}:${externalRef}`,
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
      const message =
        input.externalManualMerge === true
          ? `Keel 只读对账已确认 PR #${input.pullRequest.number}（${input.pullRequest.url}，合并提交 \`${input.mergeSha.slice(0, 7)}\`）已在外部手动合入默认分支（非 Keel 网关直合）${branchNote}。`
          : `Keel 已自动合并 PR #${input.pullRequest.number}（${input.pullRequest.url}，合并提交 \`${input.mergeSha.slice(0, 7)}\`）${branchNote}。`
      return {
        state: input.state ?? 'DONE',
        dedupeKey: `managed-issue:${workflowId}:merged:pr-${input.pullRequest.number}:${input.mergeSha}:${externalRef}`,
        message,
      }
    }
    case 'paused': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${humanizeErrorText(reason)}` : '。'
      const reasonHash = sha256Text(`${input.action}:${input.reason ?? ''}`).slice(0, 16)
      return {
        state: input.state ?? 'PAUSED',
        dedupeKey: `managed-issue:${workflowId}:paused:a${input.attempt}:${reasonHash}:${externalRef}`,
        message: `Keel 工作流 \`${workflowId}\` 已暂停${suffix}`,
      }
    }
    case 'failed': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${humanizeErrorText(reason)}` : '。'
      return {
        state: input.state ?? 'FAILED',
        dedupeKey: `managed-issue:${workflowId}:failed:terminal:${externalRef}`,
        message: `Keel 工作流 \`${workflowId}\` 执行失败${suffix}`,
      }
    }
    case 'cancelled': {
      const reason = input.reason?.trim()
      const suffix = reason ? `：${humanizeErrorText(reason)}` : '。'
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

  let isMaterialUpdate = false
  if (input.event === 'waiting_human') {
    const materialDigest = computeWaitingHumanMaterialDigest({
      ...(input.decisionKey === undefined ? {} : { decisionKey: input.decisionKey }),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      ...(input.actionCategory === undefined ? {} : { actionCategory: input.actionCategory }),
      question: input.question,
      options: input.options,
      ...(input.impact === undefined ? {} : { impact: input.impact }),
      ...(input.governanceContext === undefined
        ? {}
        : { governanceContext: input.governanceContext }),
    })
    const digestSuffix = `:m-${materialDigest}:${row.external_issue}`
    const reqPrefix = `managed-issue:${input.workflowId}:waiting_human:${input.requestId}:`
    const sameMaterial = (
      await client.query<{
        id: string
        dedupe_key: string
        body: string
        comment_id: string | null
      }>(
        `SELECT id,dedupe_key,body,comment_id FROM issue_delivery
         WHERE dedupe_key=$1 AND managed_workflow_id=$2
           AND target_kind='issue' AND event_name='waiting_human'`,
        [`${reqPrefix}m-${materialDigest}:${row.external_issue}`, input.workflowId],
      )
    ).rows[0]
    if (sameMaterial !== undefined) {
      const previous = waitingHumanNoticeBinding(
        input.workflowId,
        sameMaterial.dedupe_key,
        sameMaterial.body,
      )
      if (
        sameMaterial.comment_id === null &&
        previous !== null &&
        previous.revision < input.revision
      ) {
        // 尚无真实触达的同义换版只更新原 outbox 版本，保留远端查重键。已发或重连找回的评论不再重发。
        const updated = managedWritebackDetails(input.workflowId, row.external_issue, input, {
          isMaterialUpdate: sameMaterial.body.startsWith(
            `Keel 工作流 \`${input.workflowId}\` 决策事项发生实质变更`,
          ),
        })
        await client.query(
          `UPDATE issue_delivery
           SET body=$2,
               attempts=CASE WHEN delivered_at IS NULL THEN attempts ELSE 0 END,
               delivered_at=NULL
           WHERE id=$1 AND body=$3 AND comment_id IS NULL`,
          [
            sameMaterial.id,
            managedIssueBody(input.workflowId, input.event, updated),
            sameMaterial.body,
          ],
        )
      }
      return
    }
    const existingRows = await client.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM issue_delivery
       WHERE managed_workflow_id=$1 AND target_kind='issue' AND event_name='waiting_human'
       ORDER BY id DESC LIMIT 20`,
      [input.workflowId],
    )
    if (existingRows.rows.some((r) => r.dedupe_key.startsWith(reqPrefix))) {
      isMaterialUpdate = true
    } else {
      const siblingRow = existingRows.rows.find((r) => r.dedupe_key.endsWith(digestSuffix))
      if (siblingRow !== undefined) {
        const siblingMatch =
          /^managed-issue:[^:]+:waiting_human:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):/i.exec(
            siblingRow.dedupe_key,
          )
        if (siblingMatch?.[1] !== undefined) {
          const activeSibling = await client.query<{ active: boolean }>(
            `SELECT EXISTS(
               SELECT 1 FROM managed_decision_request
               WHERE id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')
             ) AS active`,
            [siblingMatch[1]],
          )
          if (activeSibling.rows[0]?.active === true) {
            await client.query(
              `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES ($1,$2,$3::jsonb)`,
              [
                input.workflowId,
                'ManagedWorkflowWritebackApplied',
                JSON.stringify({
                  kind: 'IssueWriteback',
                  event_name: 'waiting_human',
                  dedupe_key: siblingRow.dedupe_key,
                  request_id: input.requestId,
                  comment_id: null,
                  suppressed_duplicate_logical_decision: true,
                }),
              ],
            )
            return
          }
        }
      }
    }
  }

  const detail = managedWritebackDetails(input.workflowId, row.external_issue, input, {
    isMaterialUpdate,
  })
  const dedupeKey = detail.dedupeKey
  const body = managedIssueBody(input.workflowId, input.event, detail)
  const closeReason =
    row.issue_writeback === 'comment_and_close' && input.event === 'merged' ? 'completed' : null

  await client.query(
    `INSERT INTO issue_delivery
     (managed_workflow_id, repo_id, remote_url, issue_number, target_kind, event_name, dedupe_key, body, close_reason, created_at)
     VALUES ($1, $2, $3, $4, 'issue', $5, $6, $7, $8, $9)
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
    readonly shouldStop?: () => boolean
    readonly workflowId?: string
    readonly readNow?: () => string
  } = {},
): Promise<number> {
  const readNow = () => options.readNow?.() ?? now
  const readNowMs = () => Date.parse(readNow())
  let delivered = 0
  const limit = options.limit ?? 20
  const maxAttempts = options.maxAttempts ?? 5
  const workflowId = options.workflowId ?? null
  const attemptedIds: string[] = []
  let lastRepoId: string | null = null
  const rateLimitedHosts = new Set<string>()
  for (let index = 0; index < limit; index++) {
    if (options.shouldStop?.()) break
    const stepOutcome = await asRole(
      'keel_control',
      async (client): Promise<'empty' | 'delivered' | 'failed'> => {
        const pending = await client.query<{
          id: string
          repo_id: string
          managed_workflow_id: string
          remote_url: string
          issue_number: number
          target_kind: 'issue' | 'pr'
          event_name: string
          dedupe_key: string
          body: string
          close_reason: 'completed' | 'not_planned' | null
          issue_writeback: string
          attempts: number
          comment_id: string | null
        }>(
          `SELECT d.*, r.issue_writeback
           FROM issue_delivery d
           JOIN repo r ON r.id = d.repo_id
           WHERE d.delivered_at IS NULL
             AND d.attempts < $1
             AND d.managed_workflow_id IS NOT NULL
             AND (d.target_kind = 'pr' OR r.issue_writeback <> 'off')
             AND ($2::uuid IS NULL OR d.managed_workflow_id = $2)
             AND NOT (d.id = ANY($3::bigint[]))
           ORDER BY (d.repo_id = $4::uuid) ASC, d.attempts ASC, d.id ASC
           LIMIT 1
           FOR UPDATE OF d SKIP LOCKED`,
          [maxAttempts, workflowId, attemptedIds, lastRepoId],
        )
        const row = pending.rows[0]
        if (row === undefined) return 'empty'
        attemptedIds.push(row.id)
        lastRepoId = row.repo_id
        const parsedRemote = parseRemoteUrl(row.remote_url)
        const domainHost = parsedRemote.ok ? parsedRemote.value.host.toLowerCase() : 'local'
        if (rateLimitedHosts.has(domainHost)) {
          return 'failed'
        }

        const waitingNotice =
          row.event_name === 'waiting_human'
            ? waitingHumanNoticeBinding(row.managed_workflow_id, row.dedupe_key, row.body)
            : null
        const suppressNotice = async (reason: NoticeRejectionReason) => {
          const checkedAt = readNow()
          await client.query(
            `UPDATE issue_delivery SET attempts=attempts+1,delivered_at=$2::timestamptz WHERE id=$1`,
            [row.id, Number.isFinite(Date.parse(checkedAt)) ? checkedAt : now],
          )
          await client.query(
            `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES ($1,$2,$3::jsonb)`,
            [
              row.managed_workflow_id,
              'ManagedWorkflowWritebackApplied',
              JSON.stringify({
                kind: 'IssueWriteback',
                event_name: row.event_name,
                dedupe_key: row.dedupe_key,
                comment_id: null,
                ...(waitingNotice === null
                  ? {}
                  : {
                      request_id: waitingNotice.requestId,
                      request_revision: waitingNotice.revision,
                    }),
                suppressed_waiting_notice: true,
                ...(reason === 'resolved_or_superseded'
                  ? { suppressed_already_resolved: true }
                  : {}),
                suppression_reason: reason,
              }),
            ],
          )
          return 'delivered' as const
        }
        const readWaitingNoticeState = () =>
          readWaitingHumanNoticeState(client, row.managed_workflow_id, row.repo_id, waitingNotice)
        const initialRejection =
          row.event_name === 'waiting_human'
            ? waitingHumanNoticeRejection(
                waitingNotice,
                await readWaitingNoticeState(),
                readNowMs(),
              )
            : null
        // 先前尝试可能已写入但丢失回执：即使等待失效，也只读对账，不误报未触达或重写。
        if (initialRejection !== null && row.attempts === 0 && row.comment_id === null) {
          return suppressNotice(initialRejection)
        }

        // 投递前二次核验：若 merged / 完成关单在投递时尚未达到权威 DONE 结算（或账本修订已领先于最近 PASSED 结论），抑制提前外写/关单
        if (
          row.target_kind === 'issue' &&
          (row.event_name === 'merged' || row.close_reason === 'completed')
        ) {
          const wfRes = await client.query<{
            status: string
            completion_target: string
            current_graph_version: number
          }>(
            'SELECT status, completion_target, current_graph_version FROM managed_workflow WHERE id=$1',
            [row.managed_workflow_id],
          )
          const wfRow = wfRes.rows[0]
          const passedRes = await client.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
            [row.managed_workflow_id],
          )
          const passed = passedRes.rows[0]?.payload
          const ledgerRes = await client.query<{ payload: Record<string, unknown> }>(
            `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowObligationLedgerUpdated'
           ORDER BY seq DESC LIMIT 1`,
            [row.managed_workflow_id],
          )
          const ledgerPayload = ledgerRes.rows[0]?.payload
          const latestLedgerRev =
            ledgerPayload !== undefined &&
            typeof ledgerPayload.ledger_revision === 'number' &&
            Number.isInteger(ledgerPayload.ledger_revision)
              ? ledgerPayload.ledger_revision
              : null
          const passedGraphVer =
            passed !== undefined && typeof passed.graph_version === 'number'
              ? passed.graph_version
              : null
          const passedLedgerRev =
            passed !== undefined && typeof passed.ledger_revision === 'number'
              ? passed.ledger_revision
              : null
          let authoritativeDone =
            wfRow?.status === 'DONE' &&
            wfRow.completion_target === 'merged' &&
            passed?.status === 'PASSED' &&
            passedGraphVer === wfRow.current_graph_version &&
            (latestLedgerRev === null || passedLedgerRev === latestLedgerRev)
          // Option A（#686-26）：经外部现实对账器严格校验并结算的外部合并工作流允许直接回写与自动关单（文案注明外部手动合入）。
          if (
            !authoritativeDone &&
            wfRow?.status === 'DONE' &&
            wfRow.completion_target === 'merged'
          ) {
            const settledRes = await client.query<{ payload: Record<string, unknown> }>(
              `SELECT payload FROM managed_workflow_event
               WHERE workflow_id=$1 AND type='ManagedWorkflowStatusChanged'
               ORDER BY seq DESC LIMIT 1`,
              [row.managed_workflow_id],
            )
            const settledPayload = settledRes.rows[0]?.payload
            const settledMergeSha =
              typeof settledPayload?.mergeSha === 'string' &&
              /^[a-f0-9]{40}$/.test(settledPayload.mergeSha)
                ? settledPayload.mergeSha
                : null
            if (
              settledPayload?.to === 'DONE' &&
              settledPayload?.action === 'external_merge_settled' &&
              settledMergeSha !== null
            ) {
              const graphNodes = await client.query<{
                status: string
                ticket_task_id: string | null
              }>(
                `SELECT status, ticket_task_id FROM managed_workflow_node
                 WHERE workflow_id=$1 AND graph_version=$2`,
                [row.managed_workflow_id, wfRow.current_graph_version],
              )
              const allArchived =
                graphNodes.rows.length > 0 &&
                graphNodes.rows.every((node) => node.status === 'ARCHIVED')
              const nodeTaskIds = graphNodes.rows.flatMap((node) =>
                node.ticket_task_id !== null ? [node.ticket_task_id] : [],
              )
              if (allArchived && nodeTaskIds.length === graphNodes.rows.length) {
                const verifiedNodes = await client.query<{ task_id: string }>(
                  `SELECT DISTINCT task_id FROM managed_ticket_event
                   WHERE task_id = ANY($1::uuid[])
                     AND (
                       (type='ManagedExternalMergeSettled' AND payload->>'mergeSha' ~ '^[a-f0-9]{40}$')
                       OR (type='ManagedTicketExternalMergeSettled' AND payload->>'settledAs'='DONE' AND payload->>'mergeSha' ~ '^[a-f0-9]{40}$')
                     )`,
                  [nodeTaskIds],
                )
                const verifiedSet = new Set(verifiedNodes.rows.map((item) => item.task_id))
                authoritativeDone = nodeTaskIds.every((id) => verifiedSet.has(id))
              }
            }
          }
          if (!authoritativeDone) {
            await client.query(
              `UPDATE issue_delivery SET attempts=attempts+1, delivered_at=$2::timestamptz WHERE id=$1`,
              [row.id, now],
            )
            await client.query(
              `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES ($1,$2,$3::jsonb)`,
              [
                row.managed_workflow_id,
                'ManagedWorkflowWritebackApplied',
                JSON.stringify({
                  kind: 'IssueWriteback',
                  event_name: row.event_name,
                  dedupe_key: row.dedupe_key,
                  comment_id: null,
                  suppressed_unsettled_root: true,
                }),
              ],
            )
            return 'delivered'
          }
        }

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
                // 判重读取有网络等待；发出新评论前再读一次当前等待，不把旧快照当作仍需本人回答。
                let deadline: IssueCommentSendDeadline | undefined
                if (row.event_name === 'waiting_human') {
                  if (initialRejection !== null) return suppressNotice(initialRejection)
                  const current = await readWaitingNoticeState()
                  const monotonicMs = performance.now()
                  const wallMs = readNowMs()
                  const rejected = waitingHumanNoticeRejection(waitingNotice, current, wallMs)
                  if (rejected !== null) return suppressNotice(rejected)
                  if (current?.expires_at_ms != null) {
                    deadline = {
                      sendBeforeMonotonicMs: monotonicMs + (current.expires_at_ms - wallMs),
                    }
                  }
                }
                const created =
                  deadline === undefined
                    ? await gateway.createIssueComment(row.remote_url, row.issue_number, row.body)
                    : await gateway.createIssueComment(
                        row.remote_url,
                        row.issue_number,
                        row.body,
                        deadline,
                      )
                if (
                  deadline !== undefined &&
                  !created.ok &&
                  created.error.kind === 'STALE_EVIDENCE' &&
                  created.error.detail === ISSUE_COMMENT_DEADLINE_PASSED
                ) {
                  return suppressNotice('expired')
                }
                result = created
                if (created.ok) commentId = created.value.id
              } else result = { ok: true, value: undefined }
              if (
                result.ok &&
                row.target_kind === 'issue' &&
                row.close_reason !== null &&
                row.issue_writeback === 'comment_and_close'
              ) {
                const alreadyClosed =
                  gateway.getIssue !== undefined
                    ? await gateway
                        .getIssue(row.remote_url, row.issue_number)
                        .then((snap) => snap.ok && snap.value.state === 'closed')
                        .catch(() => false)
                    : false
                result = alreadyClosed
                  ? { ok: true, value: undefined }
                  : await gateway.closeIssue(row.remote_url, row.issue_number, row.close_reason)
              }
            }
          }
        } catch {
          result = err(makeError('HARNESS_UNAVAILABLE', 'Issue 网关调用异常'))
        }
        await client.query(
          `UPDATE issue_delivery SET attempts=attempts+1, comment_id=$2,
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
        await client.query(
          `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES ($1,$2,$3::jsonb)`,
          [
            row.managed_workflow_id,
            result.ok ? 'ManagedWorkflowWritebackApplied' : 'ManagedWorkflowWritebackFailed',
            JSON.stringify(payload),
          ],
        )
        if (
          !result.ok &&
          result.error.kind === 'HARNESS_UNAVAILABLE' &&
          /HTTP\s*429|限流|rate[- ]?limit|secondary\s+rate|retry[- ]?after/i.test(
            result.error.detail,
          )
        ) {
          rateLimitedHosts.add(domainHost)
        }
        if (result.ok) delivered++
        return result.ok ? 'delivered' : 'failed'
      },
    )
    if (stepOutcome === 'empty') break
  }
  return delivered
}
