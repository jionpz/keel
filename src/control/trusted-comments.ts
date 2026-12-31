/**
 * R4（#249）：受信任 Issue 评论者鉴权、机器评论识别与规范补充清洗工具。
 *
 * 与 R2 审核标记共用的机器识别边界：
 *   - 绝不通过 `comment.author === issueActor` 排除同一 GitHub 账号下人工评论；
 *   - 通过确定性机器标记 `<!-- keel:` 与持久化评论 ID（`issue_delivery.comment_id`、
 *     `repo_issue_intake_status.comment_id`）精确区分机器自身评论与人类维护者回复。
 */

import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { IssueComment } from '../contracts/issue-gateway.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'
import { sanitizeReviewCommentBody } from './review-marker.js'

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const MAX_TRUSTED_AUTHORS = 50

export const DEFAULT_TRUSTED_AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
])

export function parseTrustedSpecAuthorsFlag(raw: unknown): Result<readonly string[]> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        '--trusted-spec-authors 需要逗号分隔的 GitHub 用户名列表，或传 none 清空显式名单',
      ),
    )
  }
  const trimmed = raw.trim()
  if (trimmed.toLowerCase() === 'none') return ok([])

  const deduped = new Set<string>()
  const result: string[] = []
  for (const part of trimmed.split(',')) {
    const login = part.trim()
    if (!LOGIN_RE.test(login)) {
      return err(
        makeError('SCHEMA_VIOLATION', `--trusted-spec-authors 包含非法 GitHub 用户名：${login}`),
      )
    }
    const lower = login.toLowerCase()
    if (!deduped.has(lower)) {
      deduped.add(lower)
      result.push(login)
    }
  }
  if (result.length === 0 || result.length > MAX_TRUSTED_AUTHORS) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `--trusted-spec-authors 数量须在 1–${MAX_TRUSTED_AUTHORS} 之间（或传 none）`,
      ),
    )
  }
  return ok(result)
}

export function normalizeTrustedSpecAuthors(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

/**
 * 识别 Keel 自己发出的机器评论，避免与人类共用同一 GitHub PAT 时误把自己当人类或误屏蔽人类。
 */
export function isKeelMachineComment(
  comment: Pick<IssueComment, 'id' | 'body'>,
  knownBotCommentIds: ReadonlySet<number>,
): boolean {
  return comment.body.includes('<!-- keel:') || knownBotCommentIds.has(comment.id)
}

/** 查询某仓库下指定 Issue 已被 Keel 发送/记录过的评论 ID 集合（回写 + 排队状态评论）。 */
export async function loadKnownBotCommentIds(
  client: PoolClient,
  remoteUrl: string,
  issueNumber: number,
): Promise<ReadonlySet<number>> {
  const normalized = normalizeRemoteUrl(remoteUrl)
  const rows = await client.query<{ comment_id: string }>(
    `SELECT d.comment_id::text AS comment_id
     FROM issue_delivery d
     WHERE d.issue_number = $1
       AND d.comment_id IS NOT NULL
       AND (d.remote_url = $2 OR regexp_replace(regexp_replace(d.remote_url, '/+$', ''), '\\.git$', '', 'i') = $3)
     UNION ALL
     SELECT s.comment_id::text AS comment_id
     FROM repo_issue_intake_status s
     JOIN repo r ON r.id = s.repo_id
     WHERE s.issue_number = $1
       AND s.comment_id IS NOT NULL
       AND (r.remote_url = $2 OR regexp_replace(regexp_replace(r.remote_url, '/+$', ''), '\\.git$', '', 'i') = $3)`,
    [issueNumber, remoteUrl, normalized],
  )
  const ids = new Set<number>()
  for (const row of rows.rows) {
    const id = Number(row.comment_id)
    if (Number.isSafeInteger(id) && id > 0) ids.add(id)
  }
  return ids
}

/** 批量查询多个 `(remoteUrl, issueNumber)` 的已知机器评论 ID，避免千单同步产生 N+1 事务。 */
export async function loadKnownBotCommentIdsBatch(
  client: PoolClient,
  targets: readonly { readonly remoteUrl: string; readonly issueNumber: number }[],
): Promise<ReadonlyMap<string, ReadonlySet<number>>> {
  const result = new Map<string, Set<number>>()
  if (targets.length === 0) return result
  const uniqueKeys = new Map<
    string,
    { readonly normalized: string; readonly issueNumber: number }
  >()
  for (const target of targets) {
    const normalized = normalizeRemoteUrl(target.remoteUrl)
    const key = `${normalized}#${target.issueNumber}`
    if (!uniqueKeys.has(key)) {
      uniqueKeys.set(key, { normalized, issueNumber: target.issueNumber })
    }
  }
  const normalizedUrls: string[] = []
  const issueNumbers: number[] = []
  for (const entry of uniqueKeys.values()) {
    normalizedUrls.push(entry.normalized)
    issueNumbers.push(entry.issueNumber)
  }
  const rows = await client.query<{
    normalized_url: string
    issue_number: number
    comment_id: string
  }>(
    `WITH targets AS (
       SELECT normalized_url, issue_number
       FROM unnest($1::text[], $2::int[]) AS t(normalized_url, issue_number)
     )
     SELECT t.normalized_url, t.issue_number, d.comment_id::text AS comment_id
     FROM targets t
     JOIN issue_delivery d
       ON d.issue_number = t.issue_number
      AND d.comment_id IS NOT NULL
      AND regexp_replace(regexp_replace(d.remote_url, '/+$', ''), '\\.git$', '', 'i') = t.normalized_url
     UNION ALL
     SELECT t.normalized_url, t.issue_number, s.comment_id::text AS comment_id
     FROM targets t
     JOIN repo_issue_intake_status s
       ON s.issue_number = t.issue_number
      AND s.comment_id IS NOT NULL
     JOIN repo r
       ON r.id = s.repo_id
      AND regexp_replace(regexp_replace(r.remote_url, '/+$', ''), '\\.git$', '', 'i') = t.normalized_url`,
    [normalizedUrls, issueNumbers],
  )
  for (const row of rows.rows) {
    const id = Number(row.comment_id)
    if (!Number.isSafeInteger(id) || id <= 0) continue
    const key = `${row.normalized_url}#${row.issue_number}`
    let set = result.get(key)
    if (set === undefined) {
      set = new Set<number>()
      result.set(key, set)
    }
    set.add(id)
  }
  return result
}

/**
 * 判断一条 Issue 评论作者是否有权补充/变更任务规范：
 *   - 若仓库配置了非空 `trusted_spec_authors`，按不区分大小写的用户名白名单精确校验；
 *   - 若未配置显式名单，默认信任 GitHub `author_association` 为 `OWNER` / `MEMBER` / `COLLABORATOR`。
 */
export function isTrustedSpecAuthor(
  comment: Pick<IssueComment, 'author' | 'authorAssociation'>,
  repoTrustedAuthors: readonly string[],
): boolean {
  if (repoTrustedAuthors.length > 0) {
    const allowed = new Set(repoTrustedAuthors.map((entry) => entry.toLowerCase()))
    return allowed.has(comment.author.trim().toLowerCase())
  }
  if (comment.authorAssociation === undefined) return false
  return DEFAULT_TRUSTED_AUTHOR_ASSOCIATIONS.has(comment.authorAssociation.trim().toUpperCase())
}

export const MAX_LOSSLESS_SPEC_BODY_CHARS = 256_000
export const MAX_SPEC_SUPPLEMENT_ROW_BODY_CHARS = 15_500
export const LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS = 8000
export const MAX_ISSUE_BODY_SUPPLEMENT_CHARS = MAX_LOSSLESS_SPEC_BODY_CHARS

/** 剥离 HTML 注释与 Keel 隐藏标记并做长度收口（默认对齐 256k 无损容量上限），防止不可信控制标记穿透进模型上下文。 */
export function sanitizeSupplementBody(
  body: string,
  maxChars = MAX_LOSSLESS_SPEC_BODY_CHARS,
): string {
  return sanitizeReviewCommentBody(body).slice(0, maxChars).trim()
}

/** 接单基线与在途正文变更共用同一套 256k 无损清洗规则，确保长文尾部的验收标准与代码块不丢失（#721-39）。 */
export function sanitizeIssueBodyForSpec(body: string): string {
  return sanitizeSupplementBody(body, MAX_LOSSLESS_SPEC_BODY_CHARS)
}

/** 兼容升级前存量 `revision === 0` 老工作流的 8000 字截断摘要计算，避免升级后无改动老工作流误触发假编辑返工。 */
export function sanitizeLegacyTruncatedIssueBodyForSpec(body: string): string {
  return sanitizeSupplementBody(body, LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS)
}

/**
 * 将无损清洗后的长正文/长评论压缩为写入 `managed_spec_supplement.body` 表列的预览文本。
 * 严格遵守数据库 `CHECK (length(body) BETWEEN 1 AND 16000)` 约束（默认上限 15500），
 * 超长时优先保留首部背景、中间代码块与尾部验收标准；完整原文已无损存入 `ManagedWorkflowSourceChunk`。
 */
export function truncateSpecSupplementRowBody(
  sanitizedBody: string,
  maxChars = MAX_SPEC_SUPPLEMENT_ROW_BODY_CHARS,
): string {
  const trimmed = sanitizedBody.trim()
  if (trimmed === '') return '(empty)'
  if (trimmed.length <= maxChars) return trimmed

  const notice = `\n\n[...中间省略部分背景；完整无损原文共 ${trimmed.length} 字符已持久化至 ManagedWorkflowSourceChunk...]\n\n`
  const available = Math.max(200, maxChars - notice.length)
  // 尾部往往包含 `## 验收标准` 与补充用例，分配更多预算给尾部
  const headBudget = Math.floor(available * 0.4)
  const tailBudget = available - headBudget
  const head = trimmed.slice(0, headBudget)
  const tail = trimmed.slice(trimmed.length - tailBudget)
  return `${head}${notice}${tail}`.slice(0, maxChars)
}
