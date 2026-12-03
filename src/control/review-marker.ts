import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IssueComment } from '../contracts/issue-gateway.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../shared/review-config.js'

export type ReviewVerdict = 'pass' | 'changes'

export interface ParsedReviewMarker {
  readonly verdict: ReviewVerdict
  readonly sha: string
  readonly sig?: string
}

export interface ReviewSigningInput {
  readonly owner: string
  readonly repo: string
  readonly prNumber: number
  readonly verdict: ReviewVerdict
  readonly sha: string
}

export interface SelectedReviewComment {
  readonly commentId: number
  readonly author: string
  readonly createdAt: string
  readonly verdict: ReviewVerdict
  readonly sha: string
  readonly sanitizedBody: string
}

/**
 * 外部 PR 审核评论末行机器可读标记格式。
 * 严格匹配整行：`<!-- review:v1 verdict=<pass|changes> sha=<40位小写十六进制>[ sig=<64位小写十六进制>] -->`
 */
export const REVIEW_MARKER_LINE =
  /^<!-- review:v1 verdict=(pass|changes) sha=([0-9a-f]{40})(?: sig=([0-9a-f]{64}))? -->$/

const KEEL_PROGRESS_MARKER_LINE = /^<!-- keel:v1\b/

/**
 * 构造 HMAC-SHA256 签名原文：`<owner>/<repo>#<pr_number>:<verdict>:<sha>`。
 */
export function buildReviewSigningPayload(input: ReviewSigningInput): string {
  return `${input.owner}/${input.repo}#${input.prNumber}:${input.verdict}:${input.sha}`
}

/** 计算外部审核标记的 HMAC-SHA256 十六进制签名（小写）。 */
export function signReviewMarker(secret: string, input: ReviewSigningInput): string {
  return createHmac('sha256', secret).update(buildReviewSigningPayload(input)).digest('hex')
}

/** 常量时间校验外部审核标记中的 HMAC-SHA256 签名。 */
export function verifyReviewSignature(
  secret: string,
  input: ReviewSigningInput,
  sig: string | undefined,
): boolean {
  if (sig === undefined || !/^[0-9a-f]{64}$/.test(sig)) return false
  const expected = signReviewMarker(secret, input)
  const expectedBuf = Buffer.from(expected, 'hex')
  const actualBuf = Buffer.from(sig, 'hex')
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeEqual(expectedBuf, actualBuf)
}

/** 仅解析评论末尾最后一个非空行；格式不严格匹配时返回 null。 */
export function parseReviewMarker(body: string): ParsedReviewMarker | null {
  const trimmedEnd = body.replace(/(?:\r?\n)+$/, '')
  if (trimmedEnd === '') return null
  const lines = trimmedEnd.split(/\r?\n/)
  const lastLine = lines[lines.length - 1]
  if (lastLine === undefined) return null
  const match = REVIEW_MARKER_LINE.exec(lastLine)
  if (match === null) return null
  const verdict = match[1] as ReviewVerdict
  const sha = match[2] as string
  const sig = match[3]
  return sig === undefined ? { verdict, sha } : { verdict, sha, sig }
}

/**
 * 清洗审核评论正文：剔除末行标记及所有 HTML 注释，避免机器标记或隐藏注释进入返工上下文。
 */
export function sanitizeReviewCommentBody(rawBody: string): string {
  const trimmedEnd = rawBody.replace(/(?:\r?\n)+$/, '')
  const lines = trimmedEnd.split(/\r?\n/)
  const lastLine = lines[lines.length - 1]
  const withoutMarker =
    lastLine !== undefined && REVIEW_MARKER_LINE.test(lastLine)
      ? lines.slice(0, -1).join('\n')
      : trimmedEnd
  return withoutMarker
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isKeelOwnComment(comment: IssueComment, keelCommentIds: ReadonlySet<number>): boolean {
  if (keelCommentIds.has(comment.id)) return true
  if (comment.body.includes('<!-- keel:delivery=')) return true
  const trimmedEnd = comment.body.replace(/(?:\r?\n)+$/, '')
  const lines = trimmedEnd.split(/\r?\n/)
  const lastLine = lines[lines.length - 1] ?? ''
  return KEEL_PROGRESS_MARKER_LINE.test(lastLine)
}

/**
 * 在 PR 评论中筛选符合全部条件的最新一条外部审核结论：
 * 1. 配置开启（可信审核者名单非空）
 * 2. 不是 Keel 自己发出的评论（按已记录评论 ID 与 Keel 标记排除）
 * 3. 作者在可信审核者名单内
 * 4. 末行严格匹配 `review:v1` 格式，且 `sha` 等于当前 PR head 提交
 * 5. 若配置了共享密钥，则必须带合法 HMAC-SHA256 `sig`
 */
export function selectLatestValidReviewComment(input: {
  readonly comments: readonly IssueComment[]
  readonly headSha: string
  readonly owner: string
  readonly repo: string
  readonly prNumber: number
  readonly keelCommentIds: ReadonlySet<number>
  readonly config: ReviewReworkConfig
}): SelectedReviewComment | null {
  if (!isReviewReworkEnabled(input.config)) return null
  if (!/^[0-9a-f]{40}$/.test(input.headSha)) return null

  const trusted = new Set(input.config.trustedReviewers.map((name) => name.toLowerCase()))
  const valid: SelectedReviewComment[] = []

  for (const comment of input.comments) {
    if (isKeelOwnComment(comment, input.keelCommentIds)) continue
    if (!trusted.has(comment.author.toLowerCase())) continue

    const marker = parseReviewMarker(comment.body)
    if (marker === null) continue
    if (marker.sha !== input.headSha) continue

    if (input.config.hmacSecret !== '') {
      const okSig = verifyReviewSignature(
        input.config.hmacSecret,
        {
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          verdict: marker.verdict,
          sha: marker.sha,
        },
        marker.sig,
      )
      if (!okSig) continue
    }

    valid.push({
      commentId: comment.id,
      author: comment.author,
      createdAt: comment.createdAt,
      verdict: marker.verdict,
      sha: marker.sha,
      sanitizedBody: sanitizeReviewCommentBody(comment.body),
    })
  }

  if (valid.length === 0) return null
  valid.sort((a, b) => {
    const timeA = Date.parse(a.createdAt)
    const timeB = Date.parse(b.createdAt)
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeA - timeB
    }
    return a.commentId - b.commentId
  })
  return valid[valid.length - 1] ?? null
}
