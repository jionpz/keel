import type { PoolClient } from 'pg'
import { err, makeError, type Result } from '../contracts/errors.js'
import type { IssueGateway } from '../contracts/issue-gateway.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import { asRole } from '../fact/db.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'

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
    }
  | {
      readonly ticketTaskId: string
      readonly event: 'cancelled'
      readonly now: string
      readonly reason?: string | null
    }

const EXTERNAL_ISSUE_REF = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/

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
        ...input.options.map((opt, index) => `${index + 1}. ${opt}`),
        ...(rationale ? [`说明：${rationale}`] : []),
        `请前往控制台或通过自动化 API 处理决策请求 \`${input.requestId}\`（revision ${input.revision}）。`,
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
    const existingRows = await client.query<{ dedupe_key: string }>(
      `SELECT dedupe_key
       FROM issue_delivery
       WHERE managed_workflow_id = $1
         AND target_kind = 'issue'
         AND event_name = 'waiting_human'
       ORDER BY id DESC
       LIMIT 20`,
      [input.workflowId],
    )
    const digestSuffix = `:m-${materialDigest}:${row.external_issue}`
    const reqPrefix = `managed-issue:${input.workflowId}:waiting_human:${input.requestId}:`
    const sameReqRows = existingRows.rows.filter((r) => r.dedupe_key.startsWith(reqPrefix))
    if (sameReqRows.some((r) => r.dedupe_key.endsWith(digestSuffix))) {
      return
    }
    if (sameReqRows.length > 0) {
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

  const { state, dedupeKey, message } = managedWritebackDetails(
    input.workflowId,
    row.external_issue,
    input,
    { isMaterialUpdate },
  )
  const body =
    `${message}\n\n<!-- keel:delivery=${dedupeKey} -->\n` +
    `<!-- keel:v1 event=${input.event} workflow=${input.workflowId} state=${state} -->`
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
  } = {},
): Promise<number> {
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

        // 投递前二次核验：若 waiting_human 对应的逻辑决策已在投递前被解决、替代、完成或所属任务/工作流已退出等待，抑制过期通知不再外推
        if (row.event_name === 'waiting_human') {
          const waitingMatch =
            /^managed-issue:[^:]+:waiting_human:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?::[A-Za-z0-9._-]+)?:(?:r(\d+)|m-([0-9a-f]+)):/i.exec(
              row.dedupe_key,
            )
          if (waitingMatch?.[1] !== undefined) {
            const decisionCheck = await client.query<{
              req_status: string
              has_solved: boolean
              wf_status: string | null
              task_status: string | null
            }>(
              `SELECT r.status AS req_status,
                      EXISTS(
                        SELECT 1 FROM managed_decision_resolution res
                        WHERE res.request_id = r.id
                          AND res.disposition IN ('human_confirmed', 'delegated')
                      ) AS has_solved,
                      w.status AS wf_status,
                      t.status AS task_status
               FROM managed_decision_request r
               LEFT JOIN managed_workflow w ON w.id = $2
               LEFT JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
               WHERE r.id=$1
               ORDER BY r.revision DESC
               LIMIT 1`,
              [waitingMatch[1], row.managed_workflow_id],
            )
            const state = decisionCheck.rows[0]
            const staleOrResolved =
              state !== undefined &&
              (state.has_solved ||
                state.req_status === 'RESOLVED' ||
                state.req_status === 'SUPERSEDED' ||
                ['DONE', 'CANCELLED', 'FAILED'].includes(state.wf_status ?? '') ||
                ['DONE', 'CANCELLED', 'FAILED'].includes(state.task_status ?? ''))
            if (staleOrResolved) {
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
                    suppressed_already_resolved: true,
                  }),
                ],
              )
              return 'delivered'
            }
          }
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
          const authoritativeDone =
            wfRow?.status === 'DONE' &&
            wfRow.completion_target === 'merged' &&
            passed?.status === 'PASSED' &&
            passedGraphVer === wfRow.current_graph_version &&
            (latestLedgerRev === null || passedLedgerRev === latestLedgerRev)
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
