/**
 * 面向外部自动化流水线的受限 HTTP 控制通道 `/api/v1/automation/*`。
 *
 * 安全边界：
 *   - 仅认 `Authorization: Bearer keel_at_...`，彻底忽略控制台会话 Cookie；
 *   - 拒绝携带浏览器 `Origin` 头的请求，监听回环时强校验回环 `Host`；
 *   - 所有接受与拒绝请求均写入只增不改 `managed_automation_audit` 表，绝不记录明文令牌。
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import type { PullRequestMergeGateway } from '../../contracts/git-provider.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { queryRepoQueueStatus } from '../intake-visibility.js'
import { getRepoBinding } from './action-store.js'
import {
  type AutomationScope,
  appendAutomationAudit,
  authenticateAutomationToken,
  authorizeAutomationScope,
  verifyAutomationBearer,
} from './automation-token-store.js'
import {
  evaluateAndQueueMergeForReadyTicket,
  evaluateTaskGovernanceForHead,
  findQualifyingReviewStage,
  verifyElevatedReviewGate,
} from './merge-controller.js'
import { type ManagedPrDecisionKind, resolveManagedPrDecision } from './pr-decision-control.js'
import { ticketEvent } from './ticket-store.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEAD_SHA = /^[a-f0-9]{40}$/
const MAX_BODY_BYTES = 32 * 1024

export interface AutomationApiOptions {
  readonly boundHost: string
  readonly now?: () => string
  readonly mergeGateway?: PullRequestMergeGateway
  readonly pullRequestStates?: PullRequestStateGateway
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw[0]
  return undefined
}

function parseHostname(hostHeader: string | undefined): string {
  if (hostHeader === undefined) return ''
  const trimmed = hostHeader.trim()
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']')
    return closing === -1 ? trimmed.toLowerCase() : trimmed.slice(0, closing + 1).toLowerCase()
  }
  const idx = trimmed.indexOf(':')
  return (idx === -1 ? trimmed : trimmed.slice(0, idx)).toLowerCase()
}

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (clean === 'localhost' || clean === '::1') return true
  return isIP(clean) === 4 && clean.startsWith('127.')
}

class PayloadTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new PayloadTooLargeError(`请求体超过 ${MAX_BODY_BYTES} 字节`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function safeOptionalString(value: unknown, maxLen: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return undefined
  const clean = value.trim()
  return clean === '' ? undefined : clean.slice(0, maxLen)
}

function mapErrorStatus(kind: string): number {
  switch (kind) {
    case 'SCHEMA_VIOLATION':
      return 400
    case 'AUTH_FAILED':
      return 401
    case 'PERMISSION_DENIED':
      return 403
    case 'NOT_FOUND':
      return 404
    case 'CONFLICT':
    case 'STALE_EVIDENCE':
      return 409
    default:
      return 422
  }
}

function preflightChannel(
  req: IncomingMessage,
  boundHost: string,
): { readonly status: number; readonly error: string } | null {
  if (headerValue(req, 'origin') !== undefined) {
    return { status: 403, error: '自动化机器通道拒绝浏览器 Origin 请求' }
  }
  if (isLoopbackHost(boundHost)) {
    const hostname = parseHostname(headerValue(req, 'host'))
    if (!isLoopbackHost(hostname)) {
      return { status: 403, error: 'Host 不是本机回环地址' }
    }
  }
  return null
}

async function rejectAndAudit(
  res: ServerResponse,
  status: number,
  detail: string,
  audit: {
    readonly tokenId?: string | null
    readonly repoId?: string | null
    readonly endpoint: string
    readonly method: string
    readonly scopeRequired: string
    readonly targetId?: string | null
    readonly headSha?: string | null
    readonly requestPayload?: unknown
    readonly now: string
  },
): Promise<void> {
  try {
    await appendAutomationAudit({
      ...audit,
      outcome: 'rejected',
      statusCode: status,
      reason: detail,
    })
  } catch {
    // 审计写失败时仍返回拒绝状态，不泄露内部详情。
  }
  sendJson(res, status, { ok: false, error: detail })
}

async function listPendingDecisionsForRepo(repoId: string) {
  return asRole('keel_control', async (c) => {
    const rows = await c.query<{
      request_id: string
      revision: number
      task_id: string
      ticket_id: string
      ticket_title: string
      action_category: string
      kind: string
      question: string
      options: unknown
      handoff: unknown
      pr_rework_count: number
      created_at: Date | string
      pr_number: number | null
      pr_url: string | null
      head_sha: string | null
      head_branch: string | null
      base_branch: string | null
    }>(
      `SELECT r.id AS request_id,
              r.revision,
              t.id AS task_id,
              t.ticket_id,
              t.ticket_title,
              r.action_category,
              r.kind,
              r.question,
              r.options,
              t.handoff,
              t.pr_rework_count,
              r.created_at,
              ct.pr_number,
              ct.pr_url,
              ct.head_sha,
              ct.head_branch,
              ct.base_branch
       FROM managed_decision_request r
       JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
       LEFT JOIN LATERAL (
         SELECT pr_number, pr_url, head_sha, head_branch, base_branch
         FROM managed_check_target ct2
         WHERE ct2.task_id = t.id
         ORDER BY ct2.created_at DESC
         LIMIT 1
       ) ct ON true
       WHERE r.repo_id = $1
         AND r.status = 'WAITING_HUMAN'
         AND t.status = 'WAITING_HUMAN'
         AND t.pending_decision_id = r.id
       ORDER BY r.created_at ASC`,
      [repoId],
    )
    return rows.rows.map((row) => {
      const handoff = objectRecord(row.handoff)
      const downgrade =
        objectRecord(handoff?.redline_downgrade) ??
        objectRecord(handoff?.elevated_review_downgrade) ??
        objectRecord(handoff?.pr_review_limit_downgrade)
      const prMeta = objectRecord(handoff?.pr)
      return {
        request_id: row.request_id,
        revision: row.revision,
        task_id: row.task_id,
        ticket_id: row.ticket_id,
        ticket_title: row.ticket_title,
        action_category: row.action_category,
        kind: row.kind,
        question: row.question,
        options: Array.isArray(row.options) ? row.options : [],
        pr_number: row.pr_number ?? (typeof prMeta?.number === 'number' ? prMeta.number : null),
        pr_url: row.pr_url ?? (typeof prMeta?.url === 'string' ? prMeta.url : null),
        head_sha: row.head_sha ?? (typeof prMeta?.head_sha === 'string' ? prMeta.head_sha : null),
        head_branch:
          row.head_branch ?? (typeof prMeta?.head_branch === 'string' ? prMeta.head_branch : null),
        base_branch:
          row.base_branch ?? (typeof prMeta?.base_branch === 'string' ? prMeta.base_branch : null),
        reasons: Array.isArray(downgrade?.reasons)
          ? downgrade.reasons
          : typeof downgrade?.reason === 'string'
            ? [downgrade.reason]
            : [],
        matched_files: Array.isArray(downgrade?.matched_files) ? downgrade.matched_files : [],
        pr_rework_count: row.pr_rework_count,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      }
    })
  })
}

/**
 * 处理 `/api/v1/automation/*` 机器通道请求。
 */
export async function handleAutomationApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: AutomationApiOptions,
): Promise<void> {
  try {
    await handleAutomationApiRequestInner(req, res, options)
  } catch (error) {
    if (!res.headersSent) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      await rejectAndAudit(res, 500, error instanceof Error ? error.message : String(error), {
        endpoint: url.pathname,
        method: req.method ?? 'GET',
        scopeRequired: 'unknown',
        now: (options.now ?? (() => new Date().toISOString()))(),
      })
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}

async function handleAutomationApiRequestInner(
  req: IncomingMessage,
  res: ServerResponse,
  options: AutomationApiOptions,
): Promise<void> {
  const now = (options.now ?? (() => new Date().toISOString()))()
  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname

  const pendingMatch = /^\/api\/v1\/automation\/repos\/([^/]+)\/pending-decisions$/.exec(path)
  const queueStatusMatch = /^\/api\/v1\/automation\/repos\/([^/]+)\/queue-status$/.exec(path)
  const resolveMatch = /^\/api\/v1\/automation\/repos\/([^/]+)\/decisions\/([^/]+)\/resolve$/.exec(
    path,
  )
  const evidenceMatch =
    /^\/api\/v1\/automation\/repos\/([^/]+)\/tickets\/([^/]+)\/review-evidence$/.exec(path)

  const preflight = preflightChannel(req, options.boundHost)
  if (preflight !== null) {
    const repoCandidate =
      pendingMatch?.[1] ?? queueStatusMatch?.[1] ?? resolveMatch?.[1] ?? evidenceMatch?.[1] ?? null
    await rejectAndAudit(res, preflight.status, preflight.error, {
      repoId: repoCandidate,
      endpoint: path,
      method,
      scopeRequired:
        pendingMatch !== null || queueStatusMatch !== null
          ? 'read_pending'
          : evidenceMatch !== null
            ? 'submit_evidence'
            : 'decide',
      now,
    })
    return
  }

  // ── 1. GET /api/v1/automation/repos/:repoId/pending-decisions ──────────
  if (pendingMatch !== null) {
    const repoId = pendingMatch[1] ?? ''
    if (method !== 'GET') {
      await rejectAndAudit(res, 405, '只接受 GET 请求', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    if (!UUID.test(repoId)) {
      await rejectAndAudit(res, 400, 'repoId 必须是合法 UUID', {
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    const auth = await authenticateAutomationToken(
      headerValue(req, 'authorization'),
      repoId,
      'read_pending',
      now,
    )
    if (!auth.ok) {
      await rejectAndAudit(res, auth.statusCode, auth.detail, {
        tokenId: auth.tokenId,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    const items = await listPendingDecisionsForRepo(repoId)
    await appendAutomationAudit({
      tokenId: auth.token.id,
      repoId,
      endpoint: path,
      method,
      scopeRequired: 'read_pending',
      outcome: 'accepted',
      statusCode: 200,
      now,
    })
    sendJson(res, 200, { ok: true, repo_id: repoId, items })
    return
  }

  // ── 1b. GET /api/v1/automation/repos/:repoId/queue-status ──────────────
  if (queueStatusMatch !== null) {
    const repoId = queueStatusMatch[1] ?? ''
    if (method !== 'GET') {
      await rejectAndAudit(res, 405, '只接受 GET 请求', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    if (!UUID.test(repoId)) {
      await rejectAndAudit(res, 400, 'repoId 必须是合法 UUID', {
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    const auth = await authenticateAutomationToken(
      headerValue(req, 'authorization'),
      repoId,
      'read_pending',
      now,
    )
    if (!auth.ok) {
      await rejectAndAudit(res, auth.statusCode, auth.detail, {
        tokenId: auth.tokenId,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    const status = await queryRepoQueueStatus(repoId)
    if (status === null) {
      await rejectAndAudit(res, 404, `找不到 repo ${repoId}`, {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'read_pending',
        now,
      })
      return
    }
    await appendAutomationAudit({
      tokenId: auth.token.id,
      repoId,
      endpoint: path,
      method,
      scopeRequired: 'read_pending',
      outcome: 'accepted',
      statusCode: 200,
      now,
    })
    sendJson(res, 200, { ok: true, repo_id: repoId, ...status })
    return
  }

  // ── 2. POST /api/v1/automation/repos/:repoId/decisions/:requestId/resolve ─
  if (resolveMatch !== null) {
    const repoId = resolveMatch[1] ?? ''
    const requestId = resolveMatch[2] ?? ''
    if (method !== 'POST') {
      await rejectAndAudit(res, 405, '只接受 POST 请求', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }
    if (!UUID.test(repoId) || !UUID.test(requestId)) {
      await rejectAndAudit(res, 400, 'repoId 与 requestId 必须是合法 UUID', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }

    // 先做令牌有效性与仓库绑定校验，再读取请求体，避免未认证探测响应结构。
    const verified = await verifyAutomationBearer(headerValue(req, 'authorization'), repoId, now)
    if (!verified.ok) {
      await rejectAndAudit(res, verified.statusCode, verified.detail, {
        tokenId: verified.tokenId,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }

    const ctype = headerValue(req, 'content-type') ?? ''
    if (!ctype.toLowerCase().startsWith('application/json')) {
      await rejectAndAudit(res, 415, '写请求必须是 application/json', {
        tokenId: verified.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }

    let rawBody: string
    try {
      rawBody = await readJsonBody(req)
    } catch (error) {
      const status = error instanceof PayloadTooLargeError ? 413 : 400
      await rejectAndAudit(res, status, error instanceof Error ? error.message : String(error), {
        tokenId: verified.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }

    const body = parseJsonObject(rawBody)
    if (body === undefined) {
      await rejectAndAudit(res, 400, '请求体必须是 JSON 对象', {
        tokenId: verified.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        now,
      })
      return
    }

    const decisionRaw = body.decision
    if (
      typeof decisionRaw !== 'string' ||
      !(decisionRaw === 'approve' || decisionRaw === 'reject' || decisionRaw === 'rework')
    ) {
      await rejectAndAudit(res, 400, 'decision 必须是 approve / reject / rework', {
        tokenId: verified.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'decide',
        targetId: requestId,
        requestPayload: { decision: decisionRaw },
        now,
      })
      return
    }
    const decision: ManagedPrDecisionKind = decisionRaw
    const requiredScope: AutomationScope = `decide:${decision}`
    const sanitizedPayload = {
      decision,
      head_sha: typeof body.head_sha === 'string' ? body.head_sha : null,
      evidence_id: typeof body.evidence_id === 'string' ? body.evidence_id : null,
    }

    const scoped = await authorizeAutomationScope(verified.token, requiredScope, now)
    if (!scoped.ok) {
      await rejectAndAudit(res, scoped.statusCode, scoped.detail, {
        tokenId: scoped.tokenId,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha: sanitizedPayload.head_sha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const headSha = body.head_sha
    if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha)) {
      await rejectAndAudit(res, 400, 'head_sha 必须是 40 位小写十六进制 Git SHA', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    const feedback = safeOptionalString(body.feedback, 2000)
    const reason = safeOptionalString(body.reason, 2000)
    if (body.feedback !== undefined && typeof body.feedback !== 'string') {
      await rejectAndAudit(res, 400, 'feedback 必须是字符串', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      await rejectAndAudit(res, 400, 'reason 必须是字符串', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    if (decision === 'rework' && feedback === undefined) {
      await rejectAndAudit(res, 400, 'rework 决定必须填写 feedback', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    if (decision === 'reject' && reason === undefined) {
      await rejectAndAudit(res, 400, 'reject 决定必须填写 reason', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    const evidenceIdRaw = body.evidence_id
    if (
      evidenceIdRaw !== undefined &&
      (typeof evidenceIdRaw !== 'string' || !UUID.test(evidenceIdRaw))
    ) {
      await rejectAndAudit(res, 400, 'evidence_id 必须是合法 UUID', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const requestRow = await asRole('keel_control', async (c) => {
      const row = (
        await c.query<{
          id: string
          repo_id: string
          managed_ticket_task_id: string | null
          status: string
        }>(
          `SELECT id, repo_id, managed_ticket_task_id, status
           FROM managed_decision_request
           WHERE id=$1`,
          [requestId],
        )
      ).rows[0]
      if (row === undefined || row.repo_id !== repoId || row.managed_ticket_task_id === null) {
        return { kind: 'NOT_FOUND' as const }
      }
      if (row.status !== 'WAITING_HUMAN') {
        return { kind: 'NOT_PENDING' as const, status: row.status }
      }
      if (evidenceIdRaw !== undefined) {
        const ev = await c.query(
          `SELECT 1 FROM managed_external_review_evidence
           WHERE id=$1 AND repo_id=$2 AND task_id=$3 AND head_sha=$4
           LIMIT 1`,
          [evidenceIdRaw, repoId, row.managed_ticket_task_id, headSha],
        )
        if (ev.rowCount !== 1) {
          return { kind: 'EVIDENCE_MISMATCH' as const }
        }
      }
      return { kind: 'OK' as const, taskId: row.managed_ticket_task_id }
    })

    if (requestRow.kind === 'NOT_FOUND') {
      await rejectAndAudit(res, 404, `找不到属于当前仓库的待决请求 ${requestId}`, {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    if (requestRow.kind === 'NOT_PENDING') {
      await rejectAndAudit(res, 409, `决策请求状态为 ${requestRow.status}，不再等待裁决`, {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }
    if (requestRow.kind === 'EVIDENCE_MISMATCH') {
      await rejectAndAudit(res, 409, 'evidence_id 不存在或与当前任务和 head_sha 不一致', {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const result = await resolveManagedPrDecision({
      taskId: requestRow.taskId,
      decision,
      headSha,
      expectedRequestId: requestId,
      ...(feedback === undefined ? {} : { feedback }),
      ...(reason === undefined ? {} : { reason }),
      actorId: `automation-token:${scoped.token.id}`,
      now,
      ...(options.mergeGateway === undefined ? {} : { mergeGateway: options.mergeGateway }),
      ...(options.pullRequestStates === undefined
        ? {}
        : { pullRequestStates: options.pullRequestStates }),
    })

    if (!result.ok) {
      const statusCode = mapErrorStatus(result.error.kind)
      await rejectAndAudit(res, statusCode, result.error.detail, {
        tokenId: scoped.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: requiredScope,
        targetId: requestId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    await appendAutomationAudit({
      tokenId: scoped.token.id,
      repoId,
      endpoint: path,
      method,
      scopeRequired: requiredScope,
      targetId: requestId,
      headSha,
      outcome: 'accepted',
      statusCode: 200,
      requestPayload: sanitizedPayload,
      now,
    })
    sendJson(res, 200, { ok: true, result: result.value })
    return
  }

  // ── 3. POST /api/v1/automation/repos/:repoId/tickets/:taskId/review-evidence ─
  if (evidenceMatch !== null) {
    const repoId = evidenceMatch[1] ?? ''
    const taskId = evidenceMatch[2] ?? ''
    if (method !== 'POST') {
      await rejectAndAudit(res, 405, '只接受 POST 请求', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }
    if (!UUID.test(repoId) || !UUID.test(taskId)) {
      await rejectAndAudit(res, 400, 'repoId 与 taskId 必须是合法 UUID', {
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }
    const auth = await authenticateAutomationToken(
      headerValue(req, 'authorization'),
      repoId,
      'submit_evidence',
      now,
    )
    if (!auth.ok) {
      await rejectAndAudit(res, auth.statusCode, auth.detail, {
        tokenId: auth.tokenId,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }

    const ctype = headerValue(req, 'content-type') ?? ''
    if (!ctype.toLowerCase().startsWith('application/json')) {
      await rejectAndAudit(res, 415, '写请求必须是 application/json', {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }

    let rawBody: string
    try {
      rawBody = await readJsonBody(req)
    } catch (error) {
      const status = error instanceof PayloadTooLargeError ? 413 : 400
      await rejectAndAudit(res, status, error instanceof Error ? error.message : String(error), {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }

    const body = parseJsonObject(rawBody)
    if (body === undefined) {
      await rejectAndAudit(res, 400, '请求体必须是 JSON 对象', {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        now,
      })
      return
    }

    const headSha = body.head_sha
    const prNumber = body.pr_number
    const reviewerId = safeOptionalString(body.reviewer_id, 128)
    const profile = safeOptionalString(body.profile, 128)
    const verdict = body.verdict
    const summary = safeOptionalString(body.summary, 4000)
    const findings = body.findings === undefined ? [] : body.findings
    const sanitizedPayload = {
      head_sha: typeof headSha === 'string' ? headSha : null,
      pr_number: typeof prNumber === 'number' ? prNumber : null,
      reviewer_id: reviewerId ?? null,
      profile: profile ?? null,
      verdict: typeof verdict === 'string' ? verdict : null,
    }

    if (
      typeof headSha !== 'string' ||
      !HEAD_SHA.test(headSha) ||
      typeof prNumber !== 'number' ||
      !Number.isInteger(prNumber) ||
      prNumber <= 0 ||
      reviewerId === undefined ||
      profile === undefined ||
      (verdict !== 'pass' && verdict !== 'changes') ||
      summary === undefined ||
      !Array.isArray(findings)
    ) {
      await rejectAndAudit(
        res,
        400,
        'review-evidence 缺少必要字段或格式非法（需 head_sha / pr_number / reviewer_id / profile / verdict / summary）',
        {
          tokenId: auth.token.id,
          repoId,
          endpoint: path,
          method,
          scopeRequired: 'submit_evidence',
          targetId: taskId,
          headSha: sanitizedPayload.head_sha,
          requestPayload: sanitizedPayload,
          now,
        },
      )
      return
    }
    if (verdict === 'pass' && findings.length > 0) {
      await rejectAndAudit(res, 400, 'verdict=pass 时 findings 必须为空数组', {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const taskInfo = await asRole('keel_control', async (c) => {
      const taskRow = (
        await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [taskId])
      ).rows[0]
      if (taskRow === undefined || taskRow.repo_id !== repoId) {
        return { kind: 'NOT_FOUND' as const }
      }
      const targetRow = (
        await c.query<{ pr_number: number; head_sha: string }>(
          `SELECT pr_number, head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
          [taskId],
        )
      ).rows[0]
      const pendingCategory =
        taskRow.pending_decision_id === null
          ? null
          : ((
              await c.query<{ action_category: string }>(
                `SELECT action_category FROM managed_decision_request WHERE id=$1`,
                [taskRow.pending_decision_id],
              )
            ).rows[0]?.action_category ?? null)
      return { kind: 'OK' as const, task: taskRow, targetRow, pendingCategory }
    })

    if (taskInfo.kind === 'NOT_FOUND') {
      await rejectAndAudit(res, 404, `找不到属于当前仓库的任务 ${taskId}`, {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const handoffPr = objectRecord(objectRecord(taskInfo.task.handoff)?.pr)
    const boundPrNumber =
      taskInfo.targetRow?.pr_number ??
      (typeof handoffPr?.number === 'number' ? handoffPr.number : null)
    if (boundPrNumber === null || boundPrNumber !== prNumber) {
      await rejectAndAudit(
        res,
        409,
        `PR 编号不一致：期望 ${boundPrNumber ?? '无绑定 PR'}，收到 #${prNumber}`,
        {
          tokenId: auth.token.id,
          repoId,
          endpoint: path,
          method,
          scopeRequired: 'submit_evidence',
          targetId: taskId,
          headSha,
          requestPayload: sanitizedPayload,
          now,
        },
      )
      return
    }

    const worktree = await inspectTicketWorktree(taskInfo.task.worktree_path)
    if (!worktree.ok || worktree.value.head !== headSha) {
      await rejectAndAudit(
        res,
        409,
        `STALE_EVIDENCE: 当前工作树 HEAD 与提交的 head_sha (${headSha.slice(0, 8)}) 不一致`,
        {
          tokenId: auth.token.id,
          repoId,
          endpoint: path,
          method,
          scopeRequired: 'submit_evidence',
          targetId: taskId,
          headSha,
          requestPayload: sanitizedPayload,
          now,
        },
      )
      return
    }

    const diff = await diffDigest(
      taskInfo.task.worktree_path,
      taskInfo.task.baseline_commit,
      headSha,
    )
    if (!diff.ok) {
      await rejectAndAudit(res, 409, diff.error.detail, {
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        headSha,
        requestPayload: sanitizedPayload,
        now,
      })
      return
    }

    const evidenceId = randomUUID()
    const evidenceDigest = sha256CanonicalJson({
      repo_id: repoId,
      task_id: taskId,
      token_id: auth.token.id,
      pr_number: prNumber,
      head_sha: headSha,
      diff_digest: diff.value,
      reviewer_id: reviewerId,
      profile,
      verdict,
      findings,
      summary,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_external_review_evidence(
           id, repo_id, task_id, token_id, pr_number, head_sha, diff_digest,
           reviewer_id, profile, verdict, findings, summary, evidence_digest, created_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)`,
        [
          evidenceId,
          repoId,
          taskId,
          auth.token.id,
          prNumber,
          headSha,
          diff.value,
          reviewerId,
          profile,
          verdict,
          JSON.stringify(findings),
          summary,
          evidenceDigest,
          now,
        ],
      )
      await ticketEvent(c, taskId, 'ManagedExternalReviewEvidenceRecorded', {
        evidenceId,
        tokenId: auth.token.id,
        reviewerId,
        profile,
        verdict,
        prNumber,
        headSha,
      })
    })

    if (verdict === 'changes') {
      let actionOutcome: string = 'recorded_only'
      if (taskInfo.task.status === 'PR_READY' || taskInfo.task.status === 'WAITING_HUMAN') {
        const reworked = await resolveManagedPrDecision({
          taskId,
          decision: 'rework',
          headSha,
          feedback: `[外部评审 ${reviewerId}] ${summary}`,
          actorId: `automation-reviewer:${reviewerId}`,
          now,
          ...(options.mergeGateway === undefined ? {} : { mergeGateway: options.mergeGateway }),
          ...(options.pullRequestStates === undefined
            ? {}
            : { pullRequestStates: options.pullRequestStates }),
        })
        if (!reworked.ok) {
          await rejectAndAudit(res, mapErrorStatus(reworked.error.kind), reworked.error.detail, {
            tokenId: auth.token.id,
            repoId,
            endpoint: path,
            method,
            scopeRequired: 'submit_evidence',
            targetId: taskId,
            headSha,
            requestPayload: sanitizedPayload,
            now,
          })
          return
        }
        actionOutcome = `REWORK_${reworked.value.status}`
      }
      await appendAutomationAudit({
        tokenId: auth.token.id,
        repoId,
        endpoint: path,
        method,
        scopeRequired: 'submit_evidence',
        targetId: taskId,
        headSha,
        outcome: 'accepted',
        statusCode: 200,
        requestPayload: sanitizedPayload,
        now,
      })
      sendJson(res, 200, {
        ok: true,
        evidence_id: evidenceId,
        diff_digest: diff.value,
        action: actionOutcome,
      })
      return
    }

    // verdict === 'pass'：仅当任务因 merge_pr.elevated_review 停在 WAITING_HUMAN 且未命中红线时才允许自动解除加审阻塞；
    // 绝不绕过 merge_pr.redline 或其他红线人工闸门。
    let gateUnblocked = false
    let mergeOutcome: string | null = null
    let mergeError: string | null = null
    if (
      taskInfo.task.status === 'WAITING_HUMAN' &&
      taskInfo.task.pending_decision_id !== null &&
      taskInfo.pendingCategory === 'merge_pr.elevated_review'
    ) {
      const repo = await getRepoBinding(repoId)
      if (repo !== null) {
        let prFiles: readonly PullRequestFile[] | undefined
        let prFilesCheckOk = true
        if (options.pullRequestStates?.listPullRequestFiles !== undefined) {
          const listed = await options.pullRequestStates.listPullRequestFiles({
            repoId,
            remoteUrl: repo.remote_url,
            number: prNumber,
          })
          if (!listed.ok) {
            prFilesCheckOk = false
            mergeError = listed.error.detail
          } else {
            prFiles = listed.value
          }
        }
        const governance = prFilesCheckOk
          ? await evaluateTaskGovernanceForHead(taskInfo.task, repo, headSha, prFiles)
          : null
        if (governance?.ok && governance.value.tier !== 'redline') {
          const checkElevated = await asRole('keel_control', async (c) => {
            const review = await findQualifyingReviewStage(c, taskId, headSha, diff.value)
            if (!review.ok) return false
            if (governance.value.tier === 'normal') return true
            const verifiedGate = verifyElevatedReviewGate(
              review.value.elevatedReviewGate,
              headSha,
              diff.value,
              repo,
              taskInfo.task.handoff,
              review.value.externalElevatedReviews,
            )
            return verifiedGate.ok
          })
          if (checkElevated) {
            let unblocked = false
            try {
              unblocked = await asRole('keel_control', async (c) => {
                const locked = (
                  await c.query<ManagedTicketTask>(
                    `SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT`,
                    [taskId],
                  )
                ).rows[0]
                if (
                  locked === undefined ||
                  locked.status !== 'WAITING_HUMAN' ||
                  locked.pending_decision_id === null ||
                  locked.pending_decision_id !== taskInfo.task.pending_decision_id
                ) {
                  return false
                }
                const decRow = (
                  await c.query<{ action_category: string; status: string }>(
                    `SELECT action_category, status FROM managed_decision_request WHERE id=$1 FOR UPDATE`,
                    [locked.pending_decision_id],
                  )
                ).rows[0]
                if (
                  decRow === undefined ||
                  decRow.status !== 'WAITING_HUMAN' ||
                  decRow.action_category !== 'merge_pr.elevated_review'
                ) {
                  return false
                }
                await c.query(
                  `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2 WHERE id=$1 AND status='WAITING_HUMAN'`,
                  [locked.pending_decision_id, now],
                )
                await c.query(
                  `UPDATE managed_ticket_task
                   SET status='PR_READY',
                       control_generation=control_generation+1,
                       pending_decision_id=NULL,
                       pending_decision_revision=NULL,
                       last_error=NULL,
                       updated_at=$2
                   WHERE id=$1`,
                  [taskId, now],
                )
                await c.query(
                  `UPDATE managed_workflow_node
                   SET status='PR_READY', last_error=NULL, updated_at=$2
                   WHERE ticket_task_id=$1`,
                  [taskId, now],
                )
                await c.query(
                  `UPDATE managed_workflow
                   SET status='WAITING_GATEWAY', updated_at=$2
                   WHERE id IN (
                     SELECT workflow_id FROM managed_workflow_node WHERE ticket_task_id=$1
                   )
                     AND status NOT IN ('DONE','FAILED','CANCELLED')`,
                  [taskId, now],
                )
                await ticketEvent(c, taskId, 'ManagedExternalReviewEvidenceSatisfied', {
                  evidenceId,
                  reviewerId,
                  profile,
                  headSha,
                })
                return true
              })
            } catch (error) {
              const pgCode =
                typeof error === 'object' && error !== null && 'code' in error
                  ? String((error as { code?: unknown }).code)
                  : ''
              if (pgCode === '55P03') {
                mergeError = '任务正在并发更新，外部评审证据已入库，暂不自动解除阻塞'
              } else {
                throw error
              }
            }
            if (unblocked) {
              gateUnblocked = true
              const mergeEval = await evaluateAndQueueMergeForReadyTicket({
                taskId,
                now: () => now,
                ...(options.pullRequestStates === undefined
                  ? {}
                  : { pullRequestStates: options.pullRequestStates }),
              })
              if (mergeEval.ok) {
                mergeOutcome = mergeEval.value[0]?.outcome ?? null
              } else {
                mergeError = mergeEval.error.detail
              }
            }
          }
        }
      }
    }

    await appendAutomationAudit({
      tokenId: auth.token.id,
      repoId,
      endpoint: path,
      method,
      scopeRequired: 'submit_evidence',
      targetId: taskId,
      headSha,
      outcome: 'accepted',
      statusCode: 200,
      requestPayload: sanitizedPayload,
      now,
    })
    sendJson(res, 200, {
      ok: true,
      evidence_id: evidenceId,
      diff_digest: diff.value,
      gate_unblocked: gateUnblocked,
      merge_outcome: mergeOutcome,
      ...(mergeError === null ? {} : { merge_error: mergeError }),
    })
    return
  }

  await rejectAndAudit(res, 404, `未知自动化接口路径：${path}`, {
    endpoint: path,
    method,
    scopeRequired: 'unknown',
    now,
  })
}
