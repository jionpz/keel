import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedWorkflowEvidence, ManagedWorkflowNode } from '../../contracts/managed.js'
import type { ProjectCheckResult } from '../../contracts/project-verification.js'
import type { Context } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import type { JstackRoutePlan, ManagedTicketStageResult } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'

const runExecFile = promisify(execFile)

export const MAX_RAW_REQUEST_CHARS = 256_000
export const WORKFLOW_REQUEST_PREVIEW_MAX_CHARS = 16_000
export const SOURCE_CHUNK_SIZE = 8_000

export type ObligationSourceKind = 'intake' | 'trusted_body_edit' | 'trusted_comment' | 'inherited'
export type ObligationOrigin =
  | 'acceptance_section'
  | 'requirements_checklist'
  | 'prose_clause'
  | 'trusted_supplement'
  | 'fallback_title'
export type ObligationStatus = 'ACTIVE' | 'SUPERSEDED'
export type ObligationCoverageStatus = 'UNCOVERED' | 'ASSIGNED' | 'SATISFIED' | 'STALE_REVISION'

export interface RequirementSourceRef {
  readonly source_revision: number
  readonly source_kind: ObligationSourceKind
  readonly source_digest: string
  readonly section_heading: string | null
  readonly line_start: number
  readonly line_end: number
  readonly char_start: number
  readonly char_end: number
  readonly comment_id?: number | null
  readonly author?: string | null
}

export interface RequirementNonGoal {
  readonly non_goal_id: string
  readonly text: string
  readonly text_digest: string
  readonly source_kind: ObligationSourceKind
  readonly source_revision: number
  readonly source_ref: RequirementSourceRef
}

export interface ObligationEvidenceBinding {
  readonly node_id: string
  readonly node_key: string
  readonly stage: ManagedWorkflowEvidence['stage']
  readonly commit_sha: string
  readonly diff_digest?: string
  readonly evidence_digest: string
  readonly ledger_revision: number
  readonly verified_at: string
  readonly basis?: string
  readonly check_commands?: readonly string[]
  readonly check_ids?: readonly string[]
}

export type ObligationAssignmentMode = 'node' | 'root_only' | 'waived'

export interface RequirementObligationEntry {
  readonly obligation_id: string
  readonly text: string
  readonly text_digest: string
  readonly origin: ObligationOrigin
  readonly status: ObligationStatus
  readonly source_kind: ObligationSourceKind
  readonly source_revision: number
  readonly source_ref: RequirementSourceRef
  readonly checkbox_initially_checked?: boolean
  readonly min_valid_ledger_revision: number
  readonly assigned_node_keys: readonly string[]
  readonly assigned_node_ids: readonly string[]
  readonly assignment_mode?: ObligationAssignmentMode
  readonly reassignment_reason?: string | null
  readonly satisfied_by: ObligationEvidenceBinding | null
}

export interface ManagedWorkflowObligationLedgerSnapshot {
  readonly ledger_revision: number
  readonly source_revision: number
  readonly source_kind: ObligationSourceKind
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly obligations: readonly RequirementObligationEntry[]
  readonly non_goals: readonly RequirementNonGoal[]
  readonly reason: string
  readonly updated_at: string
  readonly inherited_from?: {
    readonly workflow_id: string
    readonly task_id?: string | null
    readonly reason?: string | null
  }
}

export interface RequirementObligationView extends RequirementObligationEntry {
  readonly coverage_status: ObligationCoverageStatus
}

export interface WorkflowObligationLedgerQueryResult {
  readonly workflow_id: string
  readonly ledger_revision: number
  readonly source_revision: number
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly source_chunks_count: number
  readonly total_source_chars: number
  readonly obligations: readonly RequirementObligationView[]
  readonly non_goals: readonly RequirementNonGoal[]
  readonly uncovered_obligation_ids: readonly string[]
  readonly stale_obligation_ids: readonly string[]
  readonly active_count: number
  readonly satisfied_count: number
  readonly superseded_count: number
}

export interface WorkflowObligationProjectionSummary {
  readonly ledger_revision: number
  readonly source_revision: number
  readonly total_active: number
  readonly covered_count: number
  readonly uncovered_obligation_ids: readonly string[]
  readonly stale_obligation_ids: readonly string[]
  readonly non_goals_count: number
  readonly total_source_chars: number
  readonly obligations: readonly RequirementObligationView[]
  readonly non_goals: readonly RequirementNonGoal[]
}

const NON_GOAL_HEADING_RE =
  /^(?:non[-\s]?goals?|out[-\s]+of[-\s]+scope|explicit\s+non[-\s]?goals?|not\s+in\s+scope|excluded|非目标|不在范围(?:内)?|不做什么|排除项|范围外)(?:$|[\s:：·—(-])/i
const ACCEPTANCE_HEADING_RE =
  /^(?:acceptance(?:\s+criteria)?|dod|definition\s+of\s+done|verification(?:\s+criteria)?|完成检查|验收(?:标准|条件)?|交付标准|完成标准|测试与验收)(?:$|[\s:：·—(-])/i
const BACKGROUND_HEADING_RE =
  /^(?:background|context|motivation|history|prior\s+art|problem\s+statement|examples?|references?|背景(?:与历史(?:上下文)?|说明|信息)?|问题背景|现状|历史(?:背景)?|上下文|前置背景|参考(?:资料)?|示例(?:参考|说明|案例)?|相关背景)(?:$|[\s:：·—(-])/i

const CHECKLIST_OR_BULLET_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/
const METADATA_LINE_RE =
  /^(?:GitHub issue\s+[^：:\n]+[：:]|来源[：:]\s*https?:\/\/|(?:Part of|Blocked by|Parent|Depends on|Tracking)\s*[:：]?\s*#?\d+)/i

/** 将原始全文截断为不超过 16000 字符的数据库摘要视图，完整内容另行无损分片保存。 */
export function buildBoundedRequestPreview(rawText: string): Result<string> {
  const trimmed = rawText.trim()
  if (trimmed === '') {
    return err(makeError('SCHEMA_VIOLATION', 'workflow request 不能为空'))
  }
  if (trimmed.length > MAX_RAW_REQUEST_CHARS) {
    return err(
      makeError(
        'CONTEXT_BUDGET_EXCEEDED',
        `workflow request 超过最大容量 ${MAX_RAW_REQUEST_CHARS} 字符（实际 ${trimmed.length} 字符）`,
      ),
    )
  }
  if (trimmed.length <= WORKFLOW_REQUEST_PREVIEW_MAX_CHARS) {
    return ok(trimmed)
  }
  const notice = `\n\n[...完整原文共 ${trimmed.length} 字符，已按分片无损持久化]`
  const head = trimmed.slice(0, WORKFLOW_REQUEST_PREVIEW_MAX_CHARS - notice.length)
  return ok(`${head}${notice}`)
}

export function normalizeObligationText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim()
}

function makeUniqueDigestId(
  prefix: string,
  digest: string,
  seenCounts: Map<string, number>,
): string {
  const base = `${prefix}-${digest.slice(0, 12)}`
  const prev = seenCounts.get(base) ?? 0
  seenCounts.set(base, prev + 1)
  return prev === 0 ? base : `${base}-${prev + 1}`
}

type SectionRole = 'acceptance' | 'non_goal' | 'background' | 'general'

function classifyHeadingRole(heading: string | null): SectionRole {
  if (heading === null) return 'general'
  const clean = heading.trim()
  if (NON_GOAL_HEADING_RE.test(clean)) return 'non_goal'
  if (ACCEPTANCE_HEADING_RE.test(clean)) return 'acceptance'
  if (BACKGROUND_HEADING_RE.test(clean)) return 'background'
  return 'general'
}

interface ParsedSectionLine {
  readonly lineNumber: number
  readonly charStart: number
  readonly charEnd: number
  readonly rawLine: string
  readonly heading: string | null
  readonly role: SectionRole
}

function parseLinesWithSections(text: string): readonly ParsedSectionLine[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n')
  const out: ParsedSectionLine[] = []
  let currentHeading: string | null = null
  let currentRole: SectionRole = 'general'
  let fence: string | null = null
  let offset = 0

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? ''
    const charStart = offset
    const charEnd = offset + rawLine.length
    offset = charEnd + 1

    const trimmed = rawLine.trim()
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
    const markerText = marker?.[1]
    const wasFenced = fence !== null
    if (fence === null && marker !== null) {
      fence = markerText ?? null
    } else if (
      fence !== null &&
      marker !== null &&
      markerText !== undefined &&
      markerText[0] === fence[0] &&
      markerText.length >= fence.length &&
      marker[2]?.trim() === ''
    ) {
      fence = null
    }
    const fenced = wasFenced || marker !== null
    const headingMatch = !fenced ? /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed) : null
    if (headingMatch !== null) {
      currentHeading = (headingMatch[2] ?? '').trim()
      currentRole = classifyHeadingRole(currentHeading)
      continue
    }
    out.push({
      lineNumber: i + 1,
      charStart,
      charEnd,
      // 围栏内的字面示例不进入验收；空行同时保留段落分隔与偏移。
      rawLine: fenced && currentRole === 'acceptance' ? '' : rawLine,
      heading: currentHeading,
      role: currentRole,
    })
  }
  return out
}

interface ExtractedBlock {
  readonly text: string
  readonly heading: string | null
  readonly role: SectionRole
  readonly lineStart: number
  readonly lineEnd: number
  readonly charStart: number
  readonly charEnd: number
  readonly isBulletOrChecklist: boolean
  readonly checkboxInitiallyChecked?: boolean
}

function extractBulletsAndParagraphs(
  lines: readonly ParsedSectionLine[],
): readonly ExtractedBlock[] {
  const blocks: ExtractedBlock[] = []
  let activeBullet: {
    heading: string | null
    role: SectionRole
    lineStart: number
    lineEnd: number
    charStart: number
    charEnd: number
    parts: string[]
    checkboxInitiallyChecked?: boolean
  } | null = null
  let activeParagraph: {
    heading: string | null
    role: SectionRole
    lineStart: number
    lineEnd: number
    charStart: number
    charEnd: number
    parts: string[]
  } | null = null

  const flushBullet = () => {
    if (activeBullet === null) return
    const text = normalizeObligationText(activeBullet.parts.join('\n'))
    if (text !== '') {
      blocks.push({
        text,
        heading: activeBullet.heading,
        role: activeBullet.role,
        lineStart: activeBullet.lineStart,
        lineEnd: activeBullet.lineEnd,
        charStart: activeBullet.charStart,
        charEnd: activeBullet.charEnd,
        isBulletOrChecklist: true,
        ...(activeBullet.checkboxInitiallyChecked === undefined
          ? {}
          : { checkboxInitiallyChecked: activeBullet.checkboxInitiallyChecked }),
      })
    }
    activeBullet = null
  }

  const flushParagraph = () => {
    if (activeParagraph === null) return
    const text = normalizeObligationText(activeParagraph.parts.join(' '))
    if (text !== '' && !METADATA_LINE_RE.test(text)) {
      blocks.push({
        text,
        heading: activeParagraph.heading,
        role: activeParagraph.role,
        lineStart: activeParagraph.lineStart,
        lineEnd: activeParagraph.lineEnd,
        charStart: activeParagraph.charStart,
        charEnd: activeParagraph.charEnd,
        isBulletOrChecklist: false,
      })
    }
    activeParagraph = null
  }

  for (const entry of lines) {
    const trimmed = entry.rawLine.trim()
    if (trimmed === '') {
      flushBullet()
      flushParagraph()
      continue
    }
    if (METADATA_LINE_RE.test(trimmed)) {
      flushBullet()
      flushParagraph()
      continue
    }
    const bulletMatch = CHECKLIST_OR_BULLET_RE.exec(entry.rawLine)
    if (bulletMatch !== null) {
      flushBullet()
      flushParagraph()
      const checkChar = bulletMatch[2]
      const bodyText = (bulletMatch[3] ?? '').trim()
      if (bodyText !== '') {
        activeBullet = {
          heading: entry.heading,
          role: entry.role,
          lineStart: entry.lineNumber,
          lineEnd: entry.lineNumber,
          charStart: entry.charStart,
          charEnd: entry.charEnd,
          parts: [bodyText],
          ...(checkChar === undefined
            ? {}
            : { checkboxInitiallyChecked: checkChar.toLowerCase() === 'x' }),
        }
      }
      continue
    }
    if (activeBullet !== null && entry.heading === activeBullet.heading) {
      activeBullet.parts.push(trimmed)
      activeBullet.lineEnd = entry.lineNumber
      activeBullet.charEnd = entry.charEnd
      continue
    }
    if (activeParagraph !== null && entry.heading === activeParagraph.heading) {
      activeParagraph.parts.push(trimmed)
      activeParagraph.lineEnd = entry.lineNumber
      activeParagraph.charEnd = entry.charEnd
    } else {
      flushParagraph()
      activeParagraph = {
        heading: entry.heading,
        role: entry.role,
        lineStart: entry.lineNumber,
        lineEnd: entry.lineNumber,
        charStart: entry.charStart,
        charEnd: entry.charEnd,
        parts: [trimmed],
      }
    }
  }
  flushBullet()
  flushParagraph()
  return blocks
}

function splitProseIntoClauses(paragraph: ExtractedBlock): readonly ExtractedBlock[] {
  const sentences: string[] = []
  let buffer = ''
  let inBacktick = false
  const src = paragraph.text
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? ''
    if (ch === '`') inBacktick = !inBacktick
    buffer += ch
    if (inBacktick) continue
    const isCjkTerm = ch === '。' || ch === '！' || ch === '？' || ch === '；'
    const isAsciiTerm =
      (ch === '.' || ch === '!' || ch === '?' || ch === ';') &&
      (i + 1 >= src.length || /\s/.test(src[i + 1] ?? ''))
    if (isCjkTerm || isAsciiTerm) {
      const cleaned = normalizeObligationText(buffer)
      if (cleaned.length >= 6) {
        sentences.push(cleaned)
        buffer = ''
      }
    }
  }
  const tail = normalizeObligationText(buffer)
  if (tail.length >= 6) {
    sentences.push(tail)
  } else if (tail !== '' && sentences.length > 0) {
    const last = sentences.pop() ?? ''
    sentences.push(`${last} ${tail}`.trim())
  } else if (tail !== '' && sentences.length === 0) {
    sentences.push(tail)
  }

  return sentences.map((sentence) => ({
    ...paragraph,
    text: sentence,
  }))
}

export function extractRequirementObligations(input: {
  readonly text: string
  readonly fallbackTitle: string
  readonly sourceKind: ObligationSourceKind
  readonly sourceRevision: number
  readonly ledgerRevision?: number
  readonly commentId?: number | null
  readonly author?: string | null
}): {
  readonly sourceDigest: string
  readonly obligations: readonly RequirementObligationEntry[]
  readonly nonGoals: readonly RequirementNonGoal[]
} {
  const normalizedInput = input.text.replace(/\r\n?/g, '\n')
  const sourceDigest = sha256Text(normalizedInput)
  const minValidLedgerRevision = input.ledgerRevision ?? 1
  const lines = parseLinesWithSections(normalizedInput)
  const blocks = extractBulletsAndParagraphs(lines)

  const seenNonGoalIds = new Map<string, number>()
  const nonGoalBlocks = blocks.filter((b) => b.role === 'non_goal')
  const nonGoals: RequirementNonGoal[] = nonGoalBlocks.map((block) => {
    const textDigest = sha256Text(block.text)
    return {
      non_goal_id: makeUniqueDigestId('ngo', textDigest, seenNonGoalIds),
      text: block.text,
      text_digest: textDigest,
      source_kind: input.sourceKind,
      source_revision: input.sourceRevision,
      source_ref: {
        source_revision: input.sourceRevision,
        source_kind: input.sourceKind,
        source_digest: sourceDigest,
        section_heading: block.heading,
        line_start: block.lineStart,
        line_end: block.lineEnd,
        char_start: block.charStart,
        char_end: block.charEnd,
        ...(input.commentId === undefined ? {} : { comment_id: input.commentId }),
        ...(input.author === undefined ? {} : { author: input.author }),
      },
    }
  })

  // 按优先级提取真实交付义务（绝不把 background 或 non_goal 清单混为交付义务，绝不在 15 项或 2000 字符处截断）
  const acceptanceBlocks = blocks
    .filter((b) => b.role === 'acceptance')
    .flatMap((block) => (block.isBulletOrChecklist ? [block] : splitProseIntoClauses(block)))
  const generalBullets = blocks.filter((b) => b.role === 'general' && b.isBulletOrChecklist)
  const generalProse = blocks
    .filter((b) => b.role === 'general' && !b.isBulletOrChecklist)
    .flatMap(splitProseIntoClauses)

  let selected: readonly { readonly block: ExtractedBlock; readonly origin: ObligationOrigin }[] =
    []
  if (acceptanceBlocks.length > 0) {
    selected = acceptanceBlocks.map((block) => ({
      block,
      origin: input.sourceKind === 'trusted_comment' ? 'trusted_supplement' : 'acceptance_section',
    }))
  } else if (generalBullets.length > 0) {
    selected = generalBullets.map((block) => ({
      block,
      origin:
        input.sourceKind === 'trusted_comment' ? 'trusted_supplement' : 'requirements_checklist',
    }))
  } else if (generalProse.length > 0) {
    selected = generalProse.map((block) => ({
      block,
      origin: input.sourceKind === 'trusted_comment' ? 'trusted_supplement' : 'prose_clause',
    }))
  } else {
    const fallbackText = normalizeObligationText(
      `完成需求并通过独立验证与独立评审：${input.fallbackTitle}`,
    )
    const fallbackDigest = sha256Text(fallbackText)
    return {
      sourceDigest,
      nonGoals,
      obligations: [
        {
          obligation_id: `obl-${fallbackDigest.slice(0, 12)}`,
          text: fallbackText,
          text_digest: fallbackDigest,
          origin: 'fallback_title',
          status: 'ACTIVE',
          source_kind: input.sourceKind,
          source_revision: input.sourceRevision,
          source_ref: {
            source_revision: input.sourceRevision,
            source_kind: input.sourceKind,
            source_digest: sourceDigest,
            section_heading: null,
            line_start: 1,
            line_end: 1,
            char_start: 0,
            char_end: normalizedInput.length,
            ...(input.commentId === undefined ? {} : { comment_id: input.commentId }),
            ...(input.author === undefined ? {} : { author: input.author }),
          },
          min_valid_ledger_revision: minValidLedgerRevision,
          assigned_node_keys: [],
          assigned_node_ids: [],
          satisfied_by: null,
        },
      ],
    }
  }

  const seenOblIds = new Map<string, number>()
  const obligations: RequirementObligationEntry[] = selected.map(({ block, origin }) => {
    const textDigest = sha256Text(block.text)
    return {
      obligation_id: makeUniqueDigestId('obl', textDigest, seenOblIds),
      text: block.text,
      text_digest: textDigest,
      origin,
      status: 'ACTIVE',
      source_kind: input.sourceKind,
      source_revision: input.sourceRevision,
      source_ref: {
        source_revision: input.sourceRevision,
        source_kind: input.sourceKind,
        source_digest: sourceDigest,
        section_heading: block.heading,
        line_start: block.lineStart,
        line_end: block.lineEnd,
        char_start: block.charStart,
        char_end: block.charEnd,
        ...(input.commentId === undefined ? {} : { comment_id: input.commentId }),
        ...(input.author === undefined ? {} : { author: input.author }),
      },
      ...(block.checkboxInitiallyChecked === undefined
        ? {}
        : { checkbox_initially_checked: block.checkboxInitiallyChecked }),
      min_valid_ledger_revision: minValidLedgerRevision,
      assigned_node_keys: [],
      assigned_node_ids: [],
      satisfied_by: null,
    }
  })

  return { sourceDigest, obligations, nonGoals }
}

/** 将完整需求原文按固定字符分片无损写入 `managed_workflow_event`。 */
export async function storeWorkflowSourceInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly sourceRevision: number
    readonly sourceKind: ObligationSourceKind
    readonly text: string
    readonly commentId?: number | null
    readonly author?: string | null
  },
): Promise<{
  readonly sourceDigest: string
  readonly chunkCount: number
  readonly totalChars: number
}> {
  const normalized = input.text.replace(/\r\n?/g, '\n').trim()
  const sourceDigest = sha256Text(normalized)
  const totalChars = normalized.length
  const chunkCount = Math.max(1, Math.ceil(totalChars / SOURCE_CHUNK_SIZE))
  for (let idx = 0; idx < chunkCount; idx++) {
    const text = normalized.slice(idx * SOURCE_CHUNK_SIZE, (idx + 1) * SOURCE_CHUNK_SIZE)
    await c.query(
      `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,$2,$3::jsonb)`,
      [
        input.workflowId,
        'ManagedWorkflowSourceChunk',
        JSON.stringify({
          source_revision: input.sourceRevision,
          source_kind: input.sourceKind,
          source_digest: sourceDigest,
          total_chars: totalChars,
          chunk_count: chunkCount,
          chunk_index: idx,
          text,
          ...(input.commentId === undefined ? {} : { comment_id: input.commentId }),
          ...(input.author === undefined ? {} : { author: input.author }),
        }),
      ],
    )
  }
  return { sourceDigest, chunkCount, totalChars }
}

interface SourceChunkPayload {
  readonly source_revision: number
  readonly source_kind: ObligationSourceKind
  readonly source_digest: string
  readonly total_chars: number
  readonly chunk_count: number
  readonly chunk_index: number
  readonly text: string
  readonly comment_id?: number | null
  readonly author?: string | null
}

function reassembleLatestDigestChunks(chunks: readonly SourceChunkPayload[]): {
  readonly text: string
  readonly chunkCount: number
} {
  if (chunks.length === 0) return { text: '', chunkCount: 0 }
  const latestDigest = chunks.at(-1)?.source_digest
  const batch =
    latestDigest === undefined ? chunks : chunks.filter((ch) => ch.source_digest === latestDigest)
  const byIndex = new Map<number, SourceChunkPayload>()
  for (const ch of batch) {
    byIndex.set(ch.chunk_index, ch)
  }
  const ordered = [...byIndex.values()].sort((a, b) => a.chunk_index - b.chunk_index)
  return {
    text: ordered.map((ch) => ch.text).join(''),
    chunkCount: ordered.length,
  }
}

/** 计算工作流全局严格单调递增的下一个 `source_revision`，防止评论与正文编辑共享同一修订号（#721-39）。 */
async function nextMonotonicSourceRevisionInTx(
  c: PoolClient,
  workflowId: string,
  currentLedger: ManagedWorkflowObligationLedgerSnapshot | null,
  minFloor = 2,
): Promise<number> {
  const row = (
    await c.query<{ max_rev: number | null }>(
      `SELECT MAX(
         CASE
           WHEN (payload->>'source_revision') ~ '^[0-9]+$'
           THEN (payload->>'source_revision')::int
           ELSE 0
         END
       ) AS max_rev
       FROM managed_workflow_event
       WHERE workflow_id = $1 AND type = 'ManagedWorkflowSourceChunk'`,
      [workflowId],
    )
  ).rows[0]
  const maxChunkRev = row?.max_rev ?? 0
  return Math.max((currentLedger?.source_revision ?? 1) + 1, maxChunkRev + 1, minFloor)
}

/** 从分片事件无损重装指定（或最新 `intake`/`trusted_body_edit`）原文，严格隔离 `trusted_comment` 分片避免混拼（#721-39）。 */
export async function readWorkflowSourceInTx(
  c: PoolClient,
  workflowId: string,
  options: { readonly sourceRevision?: number } = {},
): Promise<{
  readonly text: string
  readonly sourceRevision: number
  readonly chunkCount: number
  readonly totalChars: number
}> {
  const res = await c.query<{ payload: SourceChunkPayload }>(
    `SELECT payload
     FROM managed_workflow_event
     WHERE workflow_id = $1 AND type = 'ManagedWorkflowSourceChunk'
     ORDER BY seq ASC`,
    [workflowId],
  )
  const chunks = res.rows.map((r) => r.payload)
  const bodyChunks = chunks.filter((ch) => ch.source_kind !== 'trusted_comment')
  const targetRev =
    options.sourceRevision ?? bodyChunks.reduce((max, ch) => Math.max(max, ch.source_revision), 0)
  if (targetRev > 0) {
    const revBodyChunks = bodyChunks.filter((ch) => ch.source_revision === targetRev)
    const targetPool =
      revBodyChunks.length > 0
        ? revBodyChunks
        : chunks.filter((ch) => ch.source_revision === targetRev)
    const assembled = reassembleLatestDigestChunks(targetPool)
    if (assembled.chunkCount > 0) {
      return {
        text: assembled.text,
        sourceRevision: targetRev,
        chunkCount: assembled.chunkCount,
        totalChars: assembled.text.length,
      }
    }
  }
  const wf = (
    await c.query<{ request: string }>('SELECT request FROM managed_workflow WHERE id=$1', [
      workflowId,
    ])
  ).rows[0]
  const fallback = wf?.request ?? ''
  return {
    text: fallback,
    sourceRevision: 1,
    chunkCount: 0,
    totalChars: fallback.length,
  }
}

/** 从 `ManagedWorkflowSourceChunk` 按 `comment_id` 无损重装超长受信任评论全文（#721-39）。 */
export async function readTrustedCommentSourcesInTx(
  c: PoolClient,
  workflowId: string,
  commentIds: readonly number[],
): Promise<ReadonlyMap<number, string>> {
  const out = new Map<number, string>()
  if (commentIds.length === 0) return out
  const targetIds = new Set(commentIds)
  const res = await c.query<{ payload: SourceChunkPayload }>(
    `SELECT payload
     FROM managed_workflow_event
     WHERE workflow_id = $1 AND type = 'ManagedWorkflowSourceChunk'
     ORDER BY seq ASC`,
    [workflowId],
  )
  const byComment = new Map<number, SourceChunkPayload[]>()
  for (const row of res.rows) {
    const p = row.payload
    if (p.source_kind !== 'trusted_comment' || typeof p.comment_id !== 'number') continue
    if (!targetIds.has(p.comment_id)) continue
    let list = byComment.get(p.comment_id)
    if (list === undefined) {
      list = []
      byComment.set(p.comment_id, list)
    }
    list.push(p)
  }
  for (const [cid, list] of byComment) {
    const maxRev = list.reduce((max, item) => Math.max(max, item.source_revision), 0)
    const revList = list.filter((item) => item.source_revision === maxRev)
    const assembled = reassembleLatestDigestChunks(revList)
    if (assembled.text !== '') {
      out.set(cid, assembled.text)
    }
  }
  return out
}

export async function readLatestObligationLedgerInTx(
  c: PoolClient,
  workflowId: string,
): Promise<ManagedWorkflowObligationLedgerSnapshot | null> {
  const res = await c.query<{ payload: ManagedWorkflowObligationLedgerSnapshot }>(
    `SELECT payload
     FROM managed_workflow_event
     WHERE workflow_id = $1 AND type = 'ManagedWorkflowObligationLedgerUpdated'
     ORDER BY seq DESC
     LIMIT 1`,
    [workflowId],
  )
  return res.rows[0]?.payload ?? null
}

async function appendLedgerSnapshotInTx(
  c: PoolClient,
  workflowId: string,
  snapshot: ManagedWorkflowObligationLedgerSnapshot,
): Promise<ManagedWorkflowObligationLedgerSnapshot> {
  await c.query(
    `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,$2,$3::jsonb)`,
    [workflowId, 'ManagedWorkflowObligationLedgerUpdated', JSON.stringify(snapshot)],
  )
  return snapshot
}

export async function initializeWorkflowObligationLedgerInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly fullRequest: string
    readonly fallbackTitle: string
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly now?: string
  },
): Promise<ManagedWorkflowObligationLedgerSnapshot> {
  await storeWorkflowSourceInTx(c, {
    workflowId: input.workflowId,
    sourceRevision: 1,
    sourceKind: 'intake',
    text: input.fullRequest,
  })
  const extracted = extractRequirementObligations({
    text: input.fullRequest,
    fallbackTitle: input.fallbackTitle,
    sourceKind: 'intake',
    sourceRevision: 1,
    ledgerRevision: 1,
  })
  const snapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ledger_revision: 1,
    source_revision: 1,
    source_kind: 'intake',
    completion_target: input.completionTarget,
    obligations: extracted.obligations,
    non_goals: extracted.nonGoals,
    reason: 'intake_initialized',
    updated_at: input.now ?? new Date().toISOString(),
  }
  return appendLedgerSnapshotInTx(c, input.workflowId, snapshot)
}

function matchAcceptanceItemCoversObligation(
  acceptanceItems: readonly string[],
  description: string | undefined,
  obligation: RequirementObligationEntry,
): boolean {
  const oblIdLower = obligation.obligation_id.toLowerCase()
  const oblNorm = normalizeObligationText(obligation.text).toLowerCase()
  if (description?.toLowerCase().includes(`[${oblIdLower}]`)) {
    return true
  }
  for (const rawItem of acceptanceItems) {
    const itemNorm = normalizeObligationText(rawItem).toLowerCase()
    if (itemNorm.includes(`[${oblIdLower}]`) || itemNorm === oblIdLower) {
      return true
    }
    if (itemNorm === oblNorm) {
      return true
    }
    if (oblNorm.length >= 16 && itemNorm.includes(oblNorm)) {
      return true
    }
    if (
      itemNorm.length >= 16 &&
      oblNorm.includes(itemNorm) &&
      itemNorm.length >= oblNorm.length * 0.75
    ) {
      return true
    }
  }
  return false
}

function pathMatchesScope(scope: string, filePath: string): boolean {
  const cleanScope = scope
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
  const cleanPath = filePath.trim().replace(/^\.\//, '').replace(/^\/+/, '')
  if (cleanScope === '*') return true
  if (cleanScope === '') return false
  if (cleanPath === cleanScope || cleanPath.startsWith(`${cleanScope}/`)) return true
  return false
}

const PR_METADATA_OBLIGATION_RE =
  /(?:(?:^|[\s，。；、:：（(])(?:PR|Pull\s+Request)\s*(?:正文|描述|说明|标题|模板|摘要|body|description|title|template|summary)|在\s*(?:PR|Pull\s+Request)\s*(?:中|里|内|正文|描述|摘要)?\s*(?:写明|附上|说明|补充|贴出|包含|关联|填写|注明|列出|提供)|提交\s*(?:PR|Pull\s+Request)\s*时[^。；\n]{0,24}(?:附上|写明|关联|填写|遵循|包含)|遵循\s*(?:PR|Pull\s+Request)\s*模板|(?:PR|Pull\s+Request)[^。；\n]{0,24}(?:关联|包含|写明|附上)\s*(?:`?(?:Closes|Fixes|Refs)\s*#\d*`?|Issue|截图|测试截图|原因说明|回滚说明))/i

const CODE_EXECUTION_GATE_IN_OBLIGATION_RE =
  /(?:(?:单元测试|集成测试|单测|unit\s+tests?|integration\s+tests?|typecheck|lint|build|构建)\s*(?:必须|全部|均|100%)?\s*(?:通过|全绿|pass|succeed)|新增[^。；\n]{0,16}(?:单测|单元测试|测试用例))/i

/**
 * 识别仅针对 PR 标题/PR 正文/PR 模板/`Closes #N`/截图说明且不含仓库源码交付路径的元数据类验收义务（#721-30）。
 * 此类条目在 `land` 开 PR 阶段才生成，代码 `verify`/`review` 阶段自动豁免，多节点规划自动归 `root_only`。
 */
export function isPullRequestMetadataOnlyObligation(text: string): boolean {
  const norm = normalizeObligationText(text)
  if (norm === '') return false
  const extractedPaths = extractRequiredAndDeletedRepoFilePaths(norm)
  if (extractedPaths.required.length > 0 || extractedPaths.deleted.length > 0) {
    return false
  }
  if (!PR_METADATA_OBLIGATION_RE.test(norm)) {
    return false
  }
  if (
    CODE_EXECUTION_GATE_IN_OBLIGATION_RE.test(norm) &&
    !/(?:PR|Pull\s+Request)\s*(?:正文|描述|说明|模板|body|description)[^。；\n]{0,24}(?:写明|附上|贴出|记录|填写)/i.test(
      norm,
    )
  ) {
    return false
  }
  return true
}

const ENGLISH_STOP_TOKENS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'must',
  'should',
  'shall',
  'will',
  'need',
  'needs',
  'when',
  'then',
  'into',
  'only',
  'all',
  'any',
  'ensure',
  'support',
  'add',
  'update',
  'fix',
  'implement',
  'create',
  'remove',
  'delete',
  'test',
  'tests',
  'file',
  'files',
  'code',
  'src',
  'docs',
])

function extractDistinctiveObligationTokens(text: string): {
  readonly identifiers: readonly string[]
  readonly cjkGrams: readonly string[]
} {
  const clean = normalizeObligationText(text)
    .replace(/\[obl-[a-z0-9-]+\]/gi, ' ')
    .toLowerCase()
  const idSet = new Set<string>()
  for (const m of clean.matchAll(/[a-z_][a-z0-9_.-]{2,}|\b\d{2,}\b/g)) {
    const tok = m[0]?.replace(/^[.-]+|[.-]+$/g, '') ?? ''
    if (tok.length >= 2 && !ENGLISH_STOP_TOKENS.has(tok)) {
      idSet.add(tok)
    }
  }
  const cjkSet = new Set<string>()
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const chunk = m[0] ?? ''
    if (chunk.length <= 4) {
      cjkSet.add(chunk)
    } else {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        cjkSet.add(chunk.slice(i, i + 2))
      }
    }
  }
  return {
    identifiers: [...idSet],
    cjkGrams: [...cjkSet],
  }
}

interface AssignableNodeCandidate {
  readonly key: string
  readonly id?: string
  readonly title: string
  readonly description?: string
  readonly acceptance: readonly string[]
  readonly scope_paths: readonly string[]
  readonly depends_on: readonly string[]
}

/**
 * 5 级柔性需求义务自动归属引擎（#721-2 / #721-30 / #721-37）：
 * 1. 显式 `[obl-id]` 或高比例原文子串匹配；
 * 2. 多票下纯 PR 描述/标题元数据归 `root_only`（带 `auto_pr_metadata_root_only`）；
 * 3. 显式正/删文件路径匹配子票具体 `scope_paths`（优先最窄非 `*` 范围）；
 * 4. 去高频模板共有词后的专属代码标识符与中文实词重合度匹配；
 * 5. 单票保底归唯一节点；多票在 planner 全改写（0 字面匹配）时保底归唯一广域汇聚尾节点或 `root_only`，
 *    杜绝整本台账 `assigned_node_keys: []` 导致全量义务倾倒给每一张无关子票。
 */
function assignObligationsToWorkflowNodes(input: {
  readonly obligations: readonly RequirementObligationEntry[]
  readonly nodes: readonly AssignableNodeCandidate[]
  readonly forceFallbackForUnmatched?: boolean
}): readonly RequirementObligationEntry[] {
  const { obligations, nodes } = input
  if (nodes.length === 0) return obligations

  const activeObls = obligations.filter(
    (o) => o.status === 'ACTIVE' && o.assignment_mode !== 'waived',
  )
  // 第 1 级：字面 [obl-id] 或子串覆盖
  const level1ById = new Map<string, { keys: string[]; ids: string[] }>()
  for (const obl of activeObls) {
    const keys: string[] = []
    const ids: string[] = []
    for (const node of nodes) {
      if (matchAcceptanceItemCoversObligation(node.acceptance, node.description, obl)) {
        keys.push(node.key)
        if (node.id !== undefined) ids.push(node.id)
      }
    }
    level1ById.set(obl.obligation_id, { keys, ids })
  }
  const anyLevel1Matched = [...level1ById.values()].some((m) => m.keys.length > 0)

  // 统计跨义务高频模板共有词（如 16 条清单每条都带“组合验收第/核心交付条目”），避免共有模板前缀造成误绑
  const tokenDocFreq = new Map<string, number>()
  const oblTokensMap = new Map<string, ReturnType<typeof extractDistinctiveObligationTokens>>()
  for (const obl of activeObls) {
    const toks = extractDistinctiveObligationTokens(obl.text)
    oblTokensMap.set(obl.obligation_id, toks)
    const uniqueInObl = new Set([...toks.identifiers, ...toks.cjkGrams])
    for (const t of uniqueInObl) {
      tokenDocFreq.set(t, (tokenDocFreq.get(t) ?? 0) + 1)
    }
  }
  const maxCommonThreshold =
    activeObls.length >= 4 ? Math.ceil(activeObls.length * 0.6) : Number.POSITIVE_INFINITY

  const nodeCorpus = nodes.map((node) => {
    const text = [
      node.key,
      node.title,
      node.description ?? '',
      ...node.acceptance,
      ...node.scope_paths,
    ]
      .join(' ')
      .toLowerCase()
    const toks = extractDistinctiveObligationTokens(text)
    const concreteScopes = node.scope_paths
      .map((s) =>
        s
          .trim()
          .replace(/^\.\//, '')
          .replace(/^\/+|\/+$/g, ''),
      )
      .filter((s) => s !== '' && s !== '*')
    return {
      node,
      rawLower: text,
      idSet: new Set(toks.identifiers),
      cjkSet: new Set(toks.cjkGrams),
      concreteScopes,
      hasWildcardScope: node.scope_paths.some((s) => s.trim() === '*'),
    }
  })

  // 找出拓扑汇聚尾节点（没有任何其他节点 depends_on 它）
  const dependedOnKeys = new Set(nodes.flatMap((n) => n.depends_on))
  const sinkNodes = nodes.filter((n) => !dependedOnKeys.has(n.key))
  const uniqueBroadSink =
    sinkNodes.length === 1 && sinkNodes[0]?.scope_paths.some((s) => s.trim() === '*')
      ? sinkNodes[0]
      : null

  return obligations.map((obl) => {
    if (obl.status !== 'ACTIVE') return obl
    if (obl.assignment_mode === 'waived') {
      return { ...obl, assignment_mode: 'waived' as const }
    }

    const l1 = level1ById.get(obl.obligation_id)
    if (l1 !== undefined && l1.keys.length > 0) {
      return {
        ...obl,
        assigned_node_keys: l1.keys,
        assigned_node_ids: l1.ids,
        assignment_mode: 'node' as const,
      }
    }

    // 单节点工作流：非 waived 的活跃义务直接归属该唯一节点
    const onlyNode = nodes.length === 1 ? nodes[0] : undefined
    if (onlyNode !== undefined) {
      return {
        ...obl,
        assigned_node_keys: [onlyNode.key],
        assigned_node_ids: onlyNode.id === undefined ? [] : [onlyNode.id],
        assignment_mode: 'node' as const,
      }
    }

    // 第 2 级：多票下的纯 PR 描述/标题/模板元数据 -> root_only
    if (isPullRequestMetadataOnlyObligation(obl.text)) {
      return {
        ...obl,
        assigned_node_keys: [],
        assigned_node_ids: [],
        assignment_mode: 'root_only' as const,
        reassignment_reason: obl.reassignment_reason ?? 'auto_pr_metadata_root_only',
      }
    }

    // 第 3 级：显式文件路径匹配子票具体 scope_paths
    const extractedPaths = extractRequiredAndDeletedRepoFilePaths(obl.text)
    const allPaths = [...new Set([...extractedPaths.required, ...extractedPaths.deleted])]
    if (allPaths.length > 0) {
      const pathMatches = nodeCorpus
        .map((entry) => {
          const hitCount = allPaths.filter((p) =>
            entry.concreteScopes.some((sc) => pathMatchesScope(sc, p)),
          ).length
          const maxDepth = entry.concreteScopes.reduce(
            (best, sc) =>
              allPaths.some((p) => pathMatchesScope(sc, p))
                ? Math.max(best, sc.split('/').length)
                : best,
            0,
          )
          return { entry, hitCount, maxDepth }
        })
        .filter((m) => m.hitCount > 0)

      // 仅当具体 scope_paths 能区分出子集（而不是所有子票都绑了完全相同的宽泛目录）或全部路径被唯一子票覆盖时归属
      if (pathMatches.length > 0 && pathMatches.length < nodes.length) {
        const bestHit = Math.max(...pathMatches.map((m) => m.hitCount))
        const topByHit = pathMatches.filter((m) => m.hitCount === bestHit)
        const bestDepth = Math.max(...topByHit.map((m) => m.maxDepth))
        const winners = topByHit.filter((m) => m.maxDepth === bestDepth).map((m) => m.entry.node)
        return {
          ...obl,
          assigned_node_keys: winners.map((w) => w.key),
          assigned_node_ids: winners.flatMap((w) => (w.id === undefined ? [] : [w.id])),
          assignment_mode: 'node' as const,
        }
      }
    }

    // 第 4 级：去高频模板共有词后的专属代码标识符与中文实词重合度匹配
    // 注意：仅在 planner 未采用字面认领（!anyLevel1Matched）或显式请求悬空兜底补绑（forceFallbackForUnmatched）时启用，
    // 防止 planner 已精确按清单字面认领前 N-1 条、故意遗漏第 N 条时误将遗漏项塞进兄弟票。
    if (!anyLevel1Matched || input.forceFallbackForUnmatched === true) {
      const toks =
        oblTokensMap.get(obl.obligation_id) ?? extractDistinctiveObligationTokens(obl.text)
      const distinctiveIds = toks.identifiers.filter(
        (t) => (tokenDocFreq.get(t) ?? 0) < maxCommonThreshold,
      )
      const distinctiveCjk = toks.cjkGrams.filter(
        (t) => (tokenDocFreq.get(t) ?? 0) < maxCommonThreshold,
      )
      const totalPossible = distinctiveIds.length * 3 + distinctiveCjk.length
      if (totalPossible >= 3) {
        const scored = nodeCorpus
          .map((entry) => {
            let idHits = 0
            for (const idTok of distinctiveIds) {
              if (entry.idSet.has(idTok) || entry.rawLower.includes(idTok)) idHits += 1
            }
            let cjkHits = 0
            for (const gram of distinctiveCjk) {
              if (entry.cjkSet.has(gram) || entry.rawLower.includes(gram)) cjkHits += 1
            }
            const score = idHits * 3 + cjkHits
            const ratio = score / totalPossible
            return { node: entry.node, score, idHits, ratio }
          })
          .filter((item) => item.idHits >= 1 || (item.score >= 3 && item.ratio >= 0.34))
          .sort((a, b) => b.score - a.score)

        const top = scored[0]
        const second = scored[1]
        if (top !== undefined && (second === undefined || top.score > second.score)) {
          return {
            ...obl,
            assigned_node_keys: [top.node.key],
            assigned_node_ids: top.node.id === undefined ? [] : [top.node.id],
            assignment_mode: 'node' as const,
          }
        }
      }
    }

    // 第 5 级：多节点兜底
    if (!anyLevel1Matched || input.forceFallbackForUnmatched === true) {
      if (uniqueBroadSink !== null) {
        return {
          ...obl,
          assigned_node_keys: [uniqueBroadSink.key],
          assigned_node_ids: uniqueBroadSink.id === undefined ? [] : [uniqueBroadSink.id],
          assignment_mode: 'node' as const,
        }
      }
      return {
        ...obl,
        assigned_node_keys: [],
        assigned_node_ids: [],
        assignment_mode: 'root_only' as const,
        reassignment_reason: obl.reassignment_reason ?? 'auto_root_fallback_unmatched_plan',
      }
    }

    // anyLevel1Matched === true 且本条未被任何叶子票认领：标为普通 root_only（若属真实漏项仍由根门核查）
    return {
      ...obl,
      assigned_node_keys: [],
      assigned_node_ids: [],
      assignment_mode: 'root_only' as const,
    }
  })
}

export async function bindWorkflowPlanObligationsInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly fallbackTitle: string
    readonly tickets: readonly JstackRoutePlan['tickets'][number][]
    readonly nodesByKey: ReadonlyMap<string, string>
    readonly reason: string
    readonly now?: string
  },
): Promise<ManagedWorkflowObligationLedgerSnapshot> {
  let current = await readLatestObligationLedgerInTx(c, input.workflowId)
  if (current === null) {
    const src = await readWorkflowSourceInTx(c, input.workflowId)
    const extracted = extractRequirementObligations({
      text: src.text,
      fallbackTitle: input.fallbackTitle,
      sourceKind: 'intake',
      sourceRevision: 1,
      ledgerRevision: 1,
    })
    current = {
      ledger_revision: 1,
      source_revision: 1,
      source_kind: 'intake',
      completion_target: input.completionTarget,
      obligations: extracted.obligations,
      non_goals: extracted.nonGoals,
      reason: 'synthesized_from_request',
      updated_at: input.now ?? new Date().toISOString(),
    }
  }

  const nextObligations = assignObligationsToWorkflowNodes({
    obligations: current.obligations,
    nodes: input.tickets.map((ticket) => {
      const mappedId = input.nodesByKey.get(ticket.key)
      return {
        key: ticket.key,
        ...(mappedId === undefined ? {} : { id: mappedId }),
        title: ticket.title,
        ...(ticket.description === undefined ? {} : { description: ticket.description }),
        acceptance: ticket.acceptance,
        scope_paths: ticket.scope_paths,
        depends_on: ticket.depends_on,
      }
    }),
  })

  const nextSnapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ...current,
    ledger_revision: current.ledger_revision + 1,
    obligations: nextObligations,
    reason: input.reason,
    updated_at: input.now ?? new Date().toISOString(),
  }
  return appendLedgerSnapshotInTx(c, input.workflowId, nextSnapshot)
}

export async function inheritWorkflowObligationLedgerInTx(
  c: PoolClient,
  input: {
    readonly parentWorkflowId: string
    readonly parentTaskId?: string | null
    readonly childWorkflowId: string
    readonly childCompletionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly fallbackTitle: string
    readonly tickets: readonly JstackRoutePlan['tickets'][number][]
    readonly nodesByKey: ReadonlyMap<string, string>
    readonly reason: string
    readonly now?: string
  },
): Promise<ManagedWorkflowObligationLedgerSnapshot> {
  const src = await readWorkflowSourceInTx(c, input.parentWorkflowId)
  await storeWorkflowSourceInTx(c, {
    workflowId: input.childWorkflowId,
    sourceRevision: 1,
    sourceKind: 'inherited',
    text: src.text,
  })
  const parentLedger = await readLatestObligationLedgerInTx(c, input.parentWorkflowId)
  const baseObligations =
    parentLedger !== null
      ? parentLedger.obligations.filter(
          (o) => o.status === 'ACTIVE' && o.satisfied_by === null && o.assignment_mode !== 'waived',
        )
      : extractRequirementObligations({
          text: src.text,
          fallbackTitle: input.fallbackTitle,
          sourceKind: 'inherited',
          sourceRevision: 1,
          ledgerRevision: 1,
        }).obligations
  const baseNonGoals = parentLedger?.non_goals ?? []

  const concreteChildScopes = input.tickets.flatMap((ticket) =>
    ticket.scope_paths.filter((s) => s.trim() !== '' && s.trim() !== '*'),
  )
  const allTicketsHaveConcreteScope =
    input.tickets.length > 0 &&
    input.tickets.every((t) => t.scope_paths.some((s) => s.trim() !== '' && s.trim() !== '*'))

  const preliminary = baseObligations.map((obl) => {
    const matchedKeys: string[] = []
    const matchedNodeIds: string[] = []
    for (const ticket of input.tickets) {
      if (matchAcceptanceItemCoversObligation(ticket.acceptance, ticket.description, obl)) {
        matchedKeys.push(ticket.key)
        const nid = input.nodesByKey.get(ticket.key)
        if (nid !== undefined) matchedNodeIds.push(nid)
      }
    }
    const explicitPaths = extractExplicitRepoFilePaths(obl.text)
    const outsideChildScope =
      allTicketsHaveConcreteScope &&
      concreteChildScopes.length > 0 &&
      explicitPaths.length > 0 &&
      explicitPaths.every((p) => !concreteChildScopes.some((scope) => pathMatchesScope(scope, p)))
    return { obl, matchedKeys, matchedNodeIds, outsideChildScope }
  })
  const anyMatched = preliminary.some(
    (item) => item.matchedKeys.length > 0 && !item.outsideChildScope,
  )

  const boundObligations: RequirementObligationEntry[] = preliminary.map(
    ({ obl, matchedKeys, matchedNodeIds, outsideChildScope }) => {
      if (outsideChildScope) {
        return {
          ...obl,
          min_valid_ledger_revision: 1,
          assigned_node_keys: [],
          assigned_node_ids: [],
          assignment_mode: 'waived' as const,
          reassignment_reason: 'outside_child_scope',
          satisfied_by: null,
        }
      }
      const markRootOnly = input.tickets.length > 1 && anyMatched && matchedKeys.length === 0
      return {
        ...obl,
        min_valid_ledger_revision: 1,
        assigned_node_keys: matchedKeys,
        assigned_node_ids: matchedNodeIds,
        ...(markRootOnly
          ? { assignment_mode: 'root_only' as const }
          : matchedKeys.length > 0
            ? { assignment_mode: 'node' as const }
            : {}),
        satisfied_by: null,
      }
    },
  )

  const snapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ledger_revision: 1,
    source_revision: 1,
    source_kind: 'inherited',
    completion_target: input.childCompletionTarget,
    obligations: boundObligations,
    non_goals: baseNonGoals,
    reason: input.reason,
    updated_at: input.now ?? new Date().toISOString(),
    inherited_from: {
      workflow_id: input.parentWorkflowId,
      ...(input.parentTaskId === undefined ? {} : { task_id: input.parentTaskId }),
      reason: input.reason,
    },
  }
  return appendLedgerSnapshotInTx(c, input.childWorkflowId, snapshot)
}

export interface ReassignWorkflowObligationInput {
  readonly workflowId: string
  readonly obligationId: string
  readonly mode: ObligationAssignmentMode
  readonly nodeKeys?: readonly string[]
  readonly reason: string
  readonly actor?: string
  readonly now?: string
}

/**
 * 显式重分派/豁免工作流需求义务（写入不可变事件 `ManagedWorkflowObligationReassigned` 与新修订台账）。
 * 用于打断子票携带父级无关义务或义务归属错位引发的返工死循环（#686-12）。
 */
export async function reassignWorkflowObligationsInTx(
  c: PoolClient,
  input: ReassignWorkflowObligationInput,
): Promise<Result<ManagedWorkflowObligationLedgerSnapshot>> {
  const reason = input.reason.trim()
  if (reason === '') {
    return err(makeError('SCHEMA_VIOLATION', '重分派需求义务必须填写 reason'))
  }
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
  if (current === null) {
    return err(makeError('NOT_FOUND', `找不到 workflow ${input.workflowId} 的需求义务台账`))
  }
  const target = current.obligations.find(
    (o) => o.obligation_id === input.obligationId && o.status === 'ACTIVE',
  )
  if (target === undefined) {
    return err(makeError('NOT_FOUND', `找不到 ACTIVE 需求义务：${input.obligationId}`))
  }

  const allGraphNodes = (
    await c.query<{
      id: string
      node_key: string
      ticket_title: string
      depends_on: readonly string[]
      scope_paths: readonly string[]
      acceptance: readonly string[]
      status: string
    }>(
      `SELECT n.id, n.node_key, n.ticket_title, n.depends_on, n.scope_paths, n.acceptance, n.status
       FROM managed_workflow_node n
       JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.workflow_id = $1
       ORDER BY n.created_at ASC, n.node_key ASC`,
      [input.workflowId],
    )
  ).rows

  let nextKeys: readonly string[] = []
  let nextIds: readonly string[] = []
  if (input.mode === 'node') {
    const requestedKeys = [...new Set((input.nodeKeys ?? []).map((k) => k.trim()).filter(Boolean))]
    if (requestedKeys.length === 0) {
      return err(makeError('SCHEMA_VIOLATION', 'mode=node 时必须指定至少一个 --nodes 节点键'))
    }
    const idByKey = new Map(allGraphNodes.map((n) => [n.node_key, n.id]))
    const missing = requestedKeys.filter((k) => !idByKey.has(k))
    if (missing.length > 0) {
      return err(makeError('NOT_FOUND', `工作流当前图中找不到节点：${missing.join(', ')}`))
    }
    nextKeys = requestedKeys
    nextIds = requestedKeys.map((k) => idByKey.get(k) as string)
  }

  const now = input.now ?? new Date().toISOString()
  const nextRevision = current.ledger_revision + 1
  let nextObligations: RequirementObligationEntry[] = current.obligations.map((obl) => {
    if (obl.obligation_id !== input.obligationId || obl.status !== 'ACTIVE') return obl
    const keepSatisfied =
      input.mode === 'node' &&
      obl.satisfied_by !== null &&
      nextKeys.includes(obl.satisfied_by.node_key)
    return {
      ...obl,
      assigned_node_keys: nextKeys,
      assigned_node_ids: nextIds,
      assignment_mode: input.mode,
      reassignment_reason: reason,
      satisfied_by: keepSatisfied ? obl.satisfied_by : null,
    }
  })

  // #721-37：人工改派部分义务后，若同账本仍存在悬空 `assigned_node_keys: []` 的未分配义务，
  // 自动在未归档节点上补绑或归入 `root_only`，防止 `anyAssignedInLedger` 翻转后其余义务从所有子票消失。
  if (allGraphNodes.length > 0) {
    const dangling = nextObligations.filter(
      (obl) =>
        obl.obligation_id !== input.obligationId &&
        obl.status === 'ACTIVE' &&
        obl.assignment_mode !== 'waived' &&
        obl.assignment_mode !== 'root_only' &&
        obl.assigned_node_keys.length === 0 &&
        obl.satisfied_by === null,
    )
    if (dangling.length > 0) {
      const unarchived = allGraphNodes.filter(
        (n) => n.status !== 'ARCHIVED' && n.status !== 'CANCELLED',
      )
      if (unarchived.length > 0) {
        const reboundDangling = assignObligationsToWorkflowNodes({
          obligations: dangling,
          nodes: unarchived.map((n) => ({
            key: n.node_key,
            id: n.id,
            title: n.ticket_title,
            acceptance: n.acceptance,
            scope_paths: n.scope_paths,
            depends_on: n.depends_on,
          })),
          forceFallbackForUnmatched: true,
        })
        const reboundById = new Map(reboundDangling.map((o) => [o.obligation_id, o]))
        nextObligations = nextObligations.map((obl) => {
          const r = reboundById.get(obl.obligation_id)
          if (r === undefined) return obl
          return r.assignment_mode === 'root_only'
            ? {
                ...r,
                reassignment_reason:
                  r.reassignment_reason ?? 'auto_root_after_partial_reassignment',
              }
            : r
        })
      } else {
        const danglingIds = new Set(dangling.map((o) => o.obligation_id))
        nextObligations = nextObligations.map((obl) =>
          danglingIds.has(obl.obligation_id)
            ? {
                ...obl,
                assignment_mode: 'root_only' as const,
                reassignment_reason: 'auto_root_after_partial_reassignment',
              }
            : obl,
        )
      }
    }
  }

  await c.query(
    `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,$2,$3::jsonb)`,
    [
      input.workflowId,
      'ManagedWorkflowObligationReassigned',
      JSON.stringify({
        obligation_id: input.obligationId,
        previous_mode:
          target.assignment_mode ?? (target.assigned_node_keys.length > 0 ? 'node' : 'root_only'),
        previous_node_keys: target.assigned_node_keys,
        next_mode: input.mode,
        next_node_keys: nextKeys,
        ledger_revision: nextRevision,
        reason,
        actor: input.actor ?? 'operator',
        reassigned_at: now,
      }),
    ],
  )

  const nextSnapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ...current,
    ledger_revision: nextRevision,
    obligations: nextObligations,
    reason: `reassigned:${input.obligationId}:${input.mode}`,
    updated_at: now,
  }
  const saved = await appendLedgerSnapshotInTx(c, input.workflowId, nextSnapshot)
  return ok(saved)
}

export async function reassignManagedWorkflowObligations(
  input: ReassignWorkflowObligationInput,
): Promise<Result<ManagedWorkflowObligationLedgerSnapshot>> {
  return asRole('keel_control', (c) => reassignWorkflowObligationsInTx(c, input))
}

function normalizeObligationSemanticKey(text: string): string {
  return normalizeObligationText(text)
    .replace(/^\[obl-[a-z0-9-]+\]\s*/i, '')
    .replace(/^[-*+]\s*(?:\[[ xX]\]\s*)?/, '')
    .replace(/^\d+[.)、]\s*/, '')
    .replace(/[\s`"'“”‘’.,，。;；:：!！?？()（）[\]【】—–-]+/g, '')
    .toLowerCase()
}

function computeBigramDiceSimilarity(left: string, right: string): number {
  if (left === right) return 1
  if (left.length < 2 || right.length < 2) return 0
  const leftCounts = new Map<string, number>()
  for (let i = 0; i < left.length - 1; i += 1) {
    const bg = left.slice(i, i + 2)
    leftCounts.set(bg, (leftCounts.get(bg) ?? 0) + 1)
  }
  let intersection = 0
  for (let i = 0; i < right.length - 1; i += 1) {
    const bg = right.slice(i, i + 2)
    const count = leftCounts.get(bg) ?? 0
    if (count > 0) {
      intersection += 1
      leftCounts.set(bg, count - 1)
    }
  }
  return (2 * intersection) / (left.length - 1 + (right.length - 1))
}

function obligationPathSignature(text: string): string {
  const { required, deleted } = extractRequiredAndDeletedRepoFilePaths(text)
  return JSON.stringify({
    req: [...required].sort(),
    del: [...deleted].sort(),
  })
}

function preserveOrDiffObligations(
  prior: readonly RequirementObligationEntry[],
  nextBodyObligations: readonly RequirementObligationEntry[],
  nextLedgerRevision: number,
): {
  readonly obligations: readonly RequirementObligationEntry[]
  readonly invalidatedObligationIds: readonly string[]
  readonly affectedNodeIds: readonly string[]
} {
  const commentObligations = prior.filter(
    (o) => o.status === 'ACTIVE' && o.source_kind === 'trusted_comment',
  )
  const priorBodyActive = prior.filter(
    (o) => o.status === 'ACTIVE' && o.source_kind !== 'trusted_comment',
  )
  const priorBodyByDigest = new Map<string, RequirementObligationEntry[]>()
  for (const obl of priorBodyActive) {
    const list = priorBodyByDigest.get(obl.text_digest) ?? []
    list.push(obl)
    priorBodyByDigest.set(obl.text_digest, list)
  }

  const matchedPriorIds = new Set<string>()
  // 第一轮：精确 text_digest 匹配
  const stagedMatches: Array<{
    readonly candidate: RequirementObligationEntry
    reused: RequirementObligationEntry | undefined
  }> = nextBodyObligations.map((candidate) => {
    const queue = priorBodyByDigest.get(candidate.text_digest)
    const reused = queue?.shift()
    if (reused !== undefined) {
      matchedPriorIds.add(reused.obligation_id)
    }
    return { candidate, reused }
  })

  // 第二轮（#721-39）：对未命中精确摘要的条目，按去标点/复选框语义键或高重合度（>=0.88 且显式路径集合一致）匹配，
  // 完整保留原 obligation_id、人工改派（waived/root_only/node）与有效证据，避免微调格式冲掉整单台账。
  const remainingPrior = priorBodyActive.filter((o) => !matchedPriorIds.has(o.obligation_id))
  const remainingMeta = remainingPrior.map((obl) => ({
    obl,
    semKey: normalizeObligationSemanticKey(obl.text),
    pathSig: obligationPathSignature(obl.text),
  }))

  for (const slot of stagedMatches) {
    if (slot.reused !== undefined || remainingMeta.length === 0) continue
    const candSemKey = normalizeObligationSemanticKey(slot.candidate.text)
    if (candSemKey === '') continue
    const candPathSig = obligationPathSignature(slot.candidate.text)

    let bestMatched: RequirementObligationEntry | null = null
    let bestScore = 0
    for (const item of remainingMeta) {
      if (matchedPriorIds.has(item.obl.obligation_id)) continue
      if (item.semKey === candSemKey) {
        bestMatched = item.obl
        bestScore = 1
        break
      }
      if (item.pathSig === candPathSig && candSemKey.length >= 8 && item.semKey.length >= 8) {
        const sim = computeBigramDiceSimilarity(candSemKey, item.semKey)
        if (sim >= 0.88 && sim > bestScore) {
          bestScore = sim
          bestMatched = item.obl
        }
      }
    }
    if (bestMatched !== null) {
      matchedPriorIds.add(bestMatched.obligation_id)
      slot.reused = bestMatched
    }
  }

  const nextList: RequirementObligationEntry[] = []
  const invalidatedIds: string[] = []
  const affectedNodes = new Set<string>()

  for (const { candidate, reused } of stagedMatches) {
    if (reused !== undefined) {
      // 内容未实质变更：保留原有 ID、最小有效修订号、人工改派绑定与既有验证证据！
      nextList.push({
        ...reused,
        text: candidate.text,
        text_digest: candidate.text_digest,
        source_revision: candidate.source_revision,
        source_ref: candidate.source_ref,
      })
    } else {
      // 新增或实质改写的需求：强制要求 >= nextLedgerRevision 的新验证证据
      nextList.push({
        ...candidate,
        min_valid_ledger_revision: nextLedgerRevision,
      })
      invalidatedIds.push(candidate.obligation_id)
    }
  }

  for (const obl of priorBodyActive) {
    if (!matchedPriorIds.has(obl.obligation_id)) {
      nextList.push({
        ...obl,
        status: 'SUPERSEDED',
      })
      invalidatedIds.push(obl.obligation_id)
      for (const nid of obl.assigned_node_ids) affectedNodes.add(nid)
    }
  }
  for (const commentObl of commentObligations) {
    nextList.push(commentObl)
  }

  return {
    obligations: nextList,
    invalidatedObligationIds: invalidatedIds,
    affectedNodeIds: [...affectedNodes],
  }
}

const MONOREPO_CONTAINER_DIRS = new Set([
  'apps',
  'packages',
  'services',
  'libs',
  'modules',
  'crates',
  'clients',
  'workspaces',
  'projects',
  'microapps',
  'subapps',
])

const SUBAPP_MANIFEST_FILES = [
  'package.json',
  'tsconfig.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'manage.py',
  'requirements.txt',
  'setup.py',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'CMakeLists.txt',
  'Gemfile',
  'composer.json',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'deno.json',
  'deno.jsonc',
] as const

function isSubappManifestFileName(baseName: string): boolean {
  return (
    SUBAPP_MANIFEST_FILES.includes(baseName as (typeof SUBAPP_MANIFEST_FILES)[number]) ||
    /\.(?:csproj|fsproj|vbproj)$/i.test(baseName)
  )
}

const EXPLICIT_REPO_FILE_REGEX =
  /(?:^|[\s`"'(（【：:、，。；])((?:src|web|scripts|migrations|docs|tests?|apps?|packages|services|libs|frontend|backend|server|client|clients|modules|shared|crates|cmd|internal|pkg|tools|configs?|workspaces|projects|microapps|subapps|\.github)\/(?:[A-Za-z0-9._/@-]|\[[A-Za-z0-9._-]+\])+\.[A-Za-z0-9]+)(?=$|[\s`"',.;:!?)\]}）】、，。；])/g

const MONOREPO_SUBAPP_PREFIX_REGEX =
  /(?:^|[\s`"'(（【：:、，。；])((?:apps|packages|services|libs|modules|crates|clients|workspaces|projects|microapps|subapps)\/[A-Za-z0-9._-]+)(?=\/|$|[\s`"',.;:!?)\]}）】、，。；])/g

const SHELL_COMMAND_DIR_HINT_RE =
  /(?:(?:cd|pushd)\s+([^\s&&;`'"\n]+)\s*&&|(?:pnpm|npm|yarn)\s+(?:-C|--dir|--prefix)\s+([^\s&&;`'"\n]+))/gi
const SHELL_COMMAND_BACKTICK_RE =
  /`\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:cd|pushd)\s+[^`&&;\n]+&&\s*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:pnpm|npm|yarn|bun|npx|node|tsx|vitest|jest|pytest|python3?|uv|sh|bash|make|cargo|go\s+test|\.\/scripts\/[^\s`]+)\b[^`]*`/gi
const SHELL_COMMAND_INLINE_RE =
  /(?:^|[\s:：(（])(?:(?:cd|pushd)\s+[^\s&&;\n]+\s*&&\s*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:pnpm(?:\s+dlx)?|npm|yarn(?:\s+workspace)?|bun|npx|node|tsx|vitest|jest|pytest|python3?|uv|sh|bash|make|cargo|go\s+test|\.\/scripts\/[^\s`"';，。；、)）]+)\s+(?:-[^\s]+\s+)*(?:run|exec|test|vitest|jest|pytest|dlx|workspace|check|build|-C\s+\S+|--dir\s+\S+|--filter\s+\S+|--prefix\s+\S+|--directory\s+\S+|[^\s`"';，。；、)）]+\.(?:[mc]?js|[mc]?ts|tsx|jsx|py|sh))[^\n;&|`，。；、)）]*/gi

/** 从条款内联 shell 命令（如 `cd frontend && pnpm test` / `pnpm -C apps/web test`）提取子应用目录提示。 */
function extractShellCommandDirHints(text: string): readonly string[] {
  const dirs = new Set<string>()
  for (const match of text.matchAll(SHELL_COMMAND_DIR_HINT_RE)) {
    const raw = match[1] ?? match[2]
    if (raw === undefined) continue
    const normalized = normalizeDirPrefix(raw)
    if (normalized !== '' && !normalized.includes('..') && !normalized.startsWith('$')) {
      dirs.add(normalized)
    }
  }
  return [...dirs]
}

/**
 * 去除条款文本中的内联 shell 命令片段，防止把 `node scripts/ux-guard.mjs --verbose` 或
 * `pnpm vitest run src/pages/xxx/tests/yyy.test.tsx` 等命令参数误提取为仓库根交付文件（#686-18 / #687-2）。
 */
function stripInlineShellCommands(text: string): string {
  return text.replace(SHELL_COMMAND_BACKTICK_RE, ' ').replace(SHELL_COMMAND_INLINE_RE, ' ')
}

const KNOWN_INTERNAL_TOP_DIRS = new Set([
  'src',
  'web',
  'scripts',
  'migrations',
  'docs',
  'test',
  'tests',
  'app',
  'apps',
  'packages',
  'services',
  'libs',
  'frontend',
  'backend',
  'server',
  'client',
  'clients',
  'modules',
  'shared',
  'crates',
  'cmd',
  'internal',
  'pkg',
  'tools',
  'config',
  'configs',
  'workspaces',
  'projects',
  'microapps',
  'subapps',
  '.github',
])

const DELETE_VERB_PREFIX_RE =
  /(?:删除|移除|删掉|清理掉|彻底清理|去掉|废弃并(?:删除|移除)|彻底(?:删除|移除)|不再保留|\b(?:delete|deleted|deleting|remove|removed|removing|git\s+rm|rm|drop|unlink)\b)[^。；;！!？?\n]*$/i
const IN_FILE_PREPOSITION_BEFORE_PATH_RE = /(?:在|于|从|\bin\b|\bfrom\b)\s*[`"'(（【\s]*$/i
const DELETE_PREDICATE_SUFFIX_RE =
  /^[`"')）】\s]*(?:已(?:被)?(?:删除|移除|删掉|清理掉)|需(?:要)?(?:被)?(?:删除|移除|删掉)|应(?:该)?(?:被)?(?:删除|移除|删掉)|必须(?:被)?(?:删除|移除)|已被废弃并(?:删除|移除)|(?:was|is|be|must\s+be|should\s+be)\s+(?:deleted|removed|dropped))\b/i
const DO_NOT_MODIFY_PREFIX_RE =
  /(?:不要(?:修改|改动|触碰)|无需(?:修改|改动)|无须(?:修改|改动)|不得(?:修改|改动)|禁止(?:修改|改动)|切勿(?:修改|改动)|不修改|不改动|不用改|不在本票(?:修改|改动)|\b(?:do\s+not|don't|must\s+not|never)\s+(?:modify|change|touch|edit|alter)\b)[^。；;！!？?\n]*$/i
const KEEP_UNCHANGED_PREFIX_RE = /(?:保持|维持|\bkeep\b|\bleave\b)\s*[`"'(（【\s]*$/i
const KEEP_UNCHANGED_SUFFIX_RE =
  /^[`"')）】\s]*(?:保持不变|维持不变|不变|原样保留|无需修改|不要修改|\bunchanged\b|\bas[- ]is\b|\buntouched\b)/i
const EXTERNAL_REPO_REF_PREFIX_RE =
  /(?:(?:外部|上游|其他|第三方|别仓|跨仓|参考仓库|外部仓库|上游仓库|\b(?:external|upstream|other|third[- ]party)\s+repo(?:sitory)?\b)[^。；;！!？?\n]{0,40})$/i
const OWNER_REPO_POSSESSIVE_PREFIX_RE =
  /\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)`?\s*(?:仓库|仓|\brepo(?:sitory)?\b)?\s*(?:的|中的|里的|中|内|\bin\b|\bof\b|\bat\b)\s*[`"'(（【\s]*$/i

/**
 * 从需求/验收条款文本中区分抽取“必须存在/新增修改的正交付文件路径（`required`）”与“要求删除的文件路径（`deleted`）”，
 * 同时自动排除含省略号 `...`/`…` 的截断路径、外部 `owner/repo` 参考路径与“不修改/保持不变”否定句路径（#721-2 / #721-9）。
 */
export function extractRequiredAndDeletedRepoFilePaths(text: string): {
  readonly required: readonly string[]
  readonly deleted: readonly string[]
} {
  const sanitized = stripInlineShellCommands(text)
  const required = new Set<string>()
  const deleted = new Set<string>()

  for (const match of sanitized.matchAll(EXPLICIT_REPO_FILE_REGEX)) {
    const candidate = match[1]?.trim()
    if (
      candidate === undefined ||
      candidate === '' ||
      candidate.includes('..') ||
      candidate.includes('…') ||
      candidate.endsWith('.')
    ) {
      continue
    }
    const fullMatch = match[0] ?? ''
    const matchStart = (match.index ?? 0) + fullMatch.lastIndexOf(candidate)
    const matchEnd = matchStart + candidate.length

    // 排除紧邻前后带省略号 `...` / `…` 的截断展示路径（如 `.../src/foo.ts` 或 `src/foo.ts...`）
    const immediateBefore = sanitized.slice(Math.max(0, matchStart - 6), matchStart)
    const immediateAfter = sanitized.slice(matchEnd, Math.min(sanitized.length, matchEnd + 6))
    if (
      /(?:\.{2,}|…)[/`"'\s]*$/.test(immediateBefore) ||
      /^[/`"'\s]*(?:\.{2,}|…)/.test(immediateAfter)
    ) {
      continue
    }

    // 定位当前子句边界
    let clauseStart = matchStart
    while (clauseStart > 0 && !/[。；;！!？?\n]/.test(sanitized[clauseStart - 1] ?? '')) {
      clauseStart -= 1
    }
    let clauseEnd = matchEnd
    while (clauseEnd < sanitized.length && !/[。；;！!？?\n]/.test(sanitized[clauseEnd] ?? '')) {
      clauseEnd += 1
    }
    const beforeInClause = sanitized.slice(clauseStart, matchStart)
    const afterInClause = sanitized.slice(matchEnd, clauseEnd)

    // 1. 排除外部仓库引用（如 `参考外部仓库 acme/other 的 src/foo.ts`）
    if (EXTERNAL_REPO_REF_PREFIX_RE.test(beforeInClause)) {
      continue
    }
    const ownerRepoMatch = OWNER_REPO_POSSESSIVE_PREFIX_RE.exec(beforeInClause)
    if (ownerRepoMatch !== null) {
      const ownerPart = ownerRepoMatch[1] ?? ''
      if (!KNOWN_INTERNAL_TOP_DIRS.has(ownerPart)) {
        continue
      }
    }

    // 2. 排除明确否定“不修改 / 保持不变”的路径
    if (
      DO_NOT_MODIFY_PREFIX_RE.test(beforeInClause) ||
      KEEP_UNCHANGED_SUFFIX_RE.test(afterInClause) ||
      (KEEP_UNCHANGED_PREFIX_RE.test(beforeInClause) && /(?:不变|unchanged)/i.test(afterInClause))
    ) {
      continue
    }

    // 3. 识别删除文件语义（排除“在 src/keep.ts 中删除某字段”的介词结构）
    const isDeleteTarget =
      DELETE_PREDICATE_SUFFIX_RE.test(afterInClause) ||
      (DELETE_VERB_PREFIX_RE.test(beforeInClause) &&
        !IN_FILE_PREPOSITION_BEFORE_PATH_RE.test(beforeInClause))
    if (isDeleteTarget) {
      deleted.add(candidate)
      continue
    }

    required.add(candidate)
  }

  for (const delPath of deleted) {
    required.delete(delPath)
  }
  return {
    required: [...required],
    deleted: [...deleted],
  }
}

/**
 * 从需求/验收条款文本中抽取必须存在于提交树中的显式仓库相对文件路径（自动排除要求删除的路径、外部引用与否定路径）。
 */
export function extractExplicitRepoFilePaths(text: string): readonly string[] {
  return extractRequiredAndDeletedRepoFilePaths(text).required
}

function normalizeDirPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
}

function extractMonorepoRootFromPath(rawPath: string): string | null {
  const clean = normalizeDirPrefix(rawPath)
  if (clean === '' || clean === '*') return null
  const parts = clean.split('/')
  const first = parts[0]
  const second = parts[1]
  if (first !== undefined && second !== undefined && MONOREPO_CONTAINER_DIRS.has(first)) {
    return `${first}/${second}`
  }
  return null
}

function treeDirHasSubappManifest(dir: string, treeFiles: ReadonlySet<string>): boolean {
  const prefix = `${dir}/`
  for (const filePath of treeFiles) {
    if (!filePath.startsWith(prefix)) continue
    const rest = filePath.slice(prefix.length)
    if (!rest.includes('/') && isSubappManifestFileName(rest)) {
      return true
    }
  }
  return false
}

/**
 * 基于工单 `scope_paths`、需求/工单原文中显式提到的子应用路径与本轮变更文件，
 * 推断 monorepo 中合法的子应用根前缀（如 `apps/web3`、`packages/sdk`、`frontend`）。
 * 仅返回在提交文件树 `treeFiles` 中真实存在的子应用目录前缀，防止无依据的跨目录假绿。
 */
export function inferMonorepoSubappPrefixes(input: {
  readonly scopePaths?: readonly string[]
  readonly contextTexts?: readonly string[]
  readonly changedFiles?: readonly string[]
  readonly treeFiles: ReadonlySet<string>
}): readonly string[] {
  const candidates = new Set<string>()

  const treeDirs = new Set<string>()
  for (const filePath of input.treeFiles) {
    let idx = filePath.indexOf('/')
    while (idx !== -1) {
      treeDirs.add(filePath.slice(0, idx))
      idx = filePath.indexOf('/', idx + 1)
    }
  }

  const addIfSubappDirExists = (rawPrefix: string) => {
    const prefix = normalizeDirPrefix(rawPrefix)
    if (prefix === '' || prefix === '*' || prefix.includes('..')) return
    if (!treeDirs.has(prefix)) return
    candidates.add(prefix)
  }

  // 1. 最权威来源：节点 / 工作流 scope_paths。
  // 一旦 scope_paths 已明确限定一个或多个有效子应用前缀（且不含全仓通配 `*`），严格以之为权威边界，
  // 不再用 contextTexts / changedFiles 扩宽到其他兄弟子应用，彻底杜绝跨子应用假绿。
  for (const scope of input.scopePaths ?? []) {
    const clean = normalizeDirPrefix(scope)
    if (clean === '' || clean === '*') continue
    const monoRoot = extractMonorepoRootFromPath(clean)
    if (monoRoot !== null) {
      addIfSubappDirExists(monoRoot)
    }
    // 兼顾非标准顶层命名（如 `web3/src/...` 或 `frontend/...`）：向上查找包含子包清单文件的目录前缀
    const parts = clean.split('/')
    for (let i = 1; i <= parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/')
      if (!treeDirs.has(dir)) continue
      if (treeDirHasSubappManifest(dir, input.treeFiles)) {
        candidates.add(dir)
      }
    }
  }
  if (candidates.size > 0) {
    return [...candidates]
  }

  // 2. 仅当 scope_paths 为空、通配 `*` 或未命中具体子应用目录时，才回退到条款/工单原文中显式提及的子应用前缀或 shell 目录提示
  for (const text of input.contextTexts ?? []) {
    for (const hint of extractShellCommandDirHints(text)) {
      addIfSubappDirExists(hint)
    }
    for (const match of text.matchAll(MONOREPO_SUBAPP_PREFIX_REGEX)) {
      const prefix = match[1]
      if (prefix !== undefined) addIfSubappDirExists(prefix)
    }
  }
  if (candidates.size > 0) {
    return [...candidates]
  }

  // 3. 仍无显式子应用前缀时，若本轮全部变更文件都聚焦于同一个 monorepo 子应用目录，补充该唯一子应用前缀
  if (input.changedFiles !== undefined && input.changedFiles.length > 0) {
    const changedRoots = new Set<string>()
    let allInMonorepoSubapp = true
    for (const changed of input.changedFiles) {
      const monoRoot = extractMonorepoRootFromPath(changed)
      if (monoRoot === null) {
        allInMonorepoSubapp = false
        break
      }
      changedRoots.add(monoRoot)
    }
    if (allInMonorepoSubapp && changedRoots.size === 1) {
      for (const onlyRoot of changedRoots) addIfSubappDirExists(onlyRoot)
    }
  }

  return [...candidates]
}

/**
 * 从已提交文件树中发现真实存在清单文件的子应用目录前缀（如 `apps/web`、`frontend`、`backend`）。
 */
export function discoverManifestSubappDirs(treeFiles: ReadonlySet<string>): readonly string[] {
  const dirs = new Set<string>()
  for (const filePath of treeFiles) {
    const slash = filePath.lastIndexOf('/')
    if (slash <= 0) continue
    const dir = filePath.slice(0, slash)
    const base = filePath.slice(slash + 1)
    if (isSubappManifestFileName(base)) {
      dirs.add(dir)
    }
  }
  return [...dirs].sort()
}

/**
 * 核对条款要求的交付文件是否存在于提交树中（#721-3）：
 * - 若文件处于 `ignoredPaths`（被 `.gitignore` 忽略）中，直接跳过，不逼迫 `git add -f`；
 * - 若文件本身已存在于仓库根（`treeFiles.has(file)`）直接通过；
 * - 若文件已带 monorepo 容器前缀（如 `apps/web3/...`），只做精确匹配，不做二次拼接；
 * - 若 `scopePaths` 锁定了具体的排他子应用（`subappPrefixes` 非空且不含 `*`），严格只在该子应用内解析裸路径，防止跨子应用假绿；
 * - 若 `subappPrefixes` 为空（如 `scopePaths` 为 `['*']`、或仅含 `['docs', 'scripts']` 等辅助目录）或含通配 `*`（如根验收汇总范围），
 *   始终启用 `discoverManifestSubappDirs(treeFiles)` 并在无清单时支持唯一的一级/二级子目录后缀匹配，避免误判已存在的子应用文件缺失。
 */
export function findMissingDeliverableFiles(input: {
  readonly requiredFiles: readonly string[]
  readonly treeFiles: ReadonlySet<string>
  readonly scopePaths?: readonly string[]
  readonly contextTexts?: readonly string[]
  readonly changedFiles?: readonly string[]
  readonly ignoredPaths?: ReadonlySet<string>
}): readonly string[] {
  if (input.requiredFiles.length === 0) return []
  const subappPrefixes = inferMonorepoSubappPrefixes({
    treeFiles: input.treeFiles,
    ...(input.scopePaths === undefined ? {} : { scopePaths: input.scopePaths }),
    ...(input.contextTexts === undefined ? {} : { contextTexts: input.contextTexts }),
    ...(input.changedFiles === undefined ? {} : { changedFiles: input.changedFiles }),
  })
  const hasWildcardScope = (input.scopePaths ?? []).some((s) => s.trim() === '*')
  const explicitScopeDirs = (input.scopePaths ?? [])
    .map(normalizeDirPrefix)
    .filter((s) => s !== '' && s !== '*')
  const lockedToSpecificSubapps = subappPrefixes.length > 0 && !hasWildcardScope
  const effectivePrefixes = lockedToSpecificSubapps
    ? subappPrefixes
    : [
        ...new Set([
          ...subappPrefixes,
          ...discoverManifestSubappDirs(input.treeFiles),
          ...explicitScopeDirs,
        ]),
      ]
  const missing: string[] = []
  for (const filePath of input.requiredFiles) {
    if (input.ignoredPaths?.has(filePath)) continue
    if (input.treeFiles.has(filePath)) continue
    const firstSegment = filePath.split('/')[0] ?? ''
    if (MONOREPO_CONTAINER_DIRS.has(firstSegment)) {
      missing.push(filePath)
      continue
    }
    let matchedInSubapp = effectivePrefixes.some((prefix) => {
      const candidate = `${prefix}/${filePath}`
      return input.treeFiles.has(candidate) || input.ignoredPaths?.has(candidate) === true
    })
    // 无标准清单文件的自定义子应用目录兜底：未锁定排他兄弟子应用时，若提交树的一级/二级子目录下存在唯一后缀匹配文件则放行
    if (!matchedInSubapp && !lockedToSpecificSubapps) {
      const suffix = `/${filePath}`
      const suffixHits: string[] = []
      for (const treeFile of input.treeFiles) {
        if (!treeFile.endsWith(suffix)) continue
        const prefixPart = treeFile.slice(0, treeFile.length - suffix.length)
        const depth = prefixPart.split('/').filter(Boolean).length
        if (depth >= 1 && depth <= 2) {
          suffixHits.push(treeFile)
          if (suffixHits.length > 1) break
        }
      }
      if (suffixHits.length === 1) {
        matchedInSubapp = true
      }
    }
    if (!matchedInSubapp) {
      missing.push(filePath)
    }
  }
  return missing
}

/**
 * 使用 `git check-ignore --no-index --stdin -z` 检查给定路径列表中被 `.gitignore` 忽略的路径。
 * 兼容 Git 2.34.1；退出码 1 表示无任何路径被忽略。
 */
export async function findGitIgnoredPaths(
  workspacePath: string,
  paths: readonly string[],
): Promise<Result<ReadonlySet<string>>> {
  const cleanPaths = [
    ...new Set(paths.map((p) => p.trim()).filter((p) => p !== '' && !p.includes('\0'))),
  ]
  if (cleanPaths.length === 0) return ok(new Set())
  return new Promise((resolve) => {
    const proc = spawn(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-C',
        workspacePath,
        'check-ignore',
        '--no-index',
        '--stdin',
        '-z',
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    proc.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    proc.on('error', (error) => {
      resolve(err(makeError('WORKSPACE_ERROR', `无法执行 git check-ignore：${error.message}`)))
    })
    proc.on('close', (code) => {
      if (code === 1) {
        resolve(ok(new Set()))
        return
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(errChunks).toString('utf8').trim()
        resolve(
          err(
            makeError(
              'WORKSPACE_ERROR',
              `git check-ignore 失败（exit=${String(code)}）：${stderrText || '未知错误'}`,
            ),
          ),
        )
        return
      }
      const stdoutText = Buffer.concat(outChunks).toString('utf8')
      const ignored = new Set(
        stdoutText
          .split('\0')
          .map((item) => item.trim())
          .filter(Boolean),
      )
      resolve(ok(ignored))
    })
    proc.stdin.on('error', () => {
      // 忽略子进程提前退出导致的 EPIPE
    })
    proc.stdin.end(`${cleanPaths.join('\0')}\0`, 'utf8')
  })
}

export async function listCommittedTreeFiles(
  workspacePath: string,
  commitSha: string,
): Promise<ReadonlySet<string> | null> {
  if (!/^[a-f0-9]{7,64}$/.test(commitSha)) return null
  try {
    const res = await runExecFile(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-C',
        workspacePath,
        'ls-tree',
        '-rz',
        '--name-only',
        commitSha,
      ],
      {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    )
    return new Set(
      res.stdout
        .split('\0')
        .map((s) => s.trim())
        .filter(Boolean),
    )
  } catch {
    return null
  }
}

export interface StageObligationSnapshot {
  readonly ledgerRevision: number | null
  readonly obligations: readonly {
    readonly obligation_id: string
    readonly text: string
    readonly min_valid_ledger_revision: number
  }[]
  readonly scopePaths?: readonly string[]
  readonly changedFiles?: readonly string[]
  readonly contextTexts?: readonly string[]
}

export function extractStageObligationSnapshot(context: Context): StageObligationSnapshot {
  const factsText = context.sections.find((s) => s.id === 'facts')?.content
  if (factsText === undefined) return { ledgerRevision: null, obligations: [] }
  try {
    const parsed = JSON.parse(factsText) as Record<string, unknown>
    const rev =
      typeof parsed.requirement_ledger_revision === 'number' &&
      Number.isInteger(parsed.requirement_ledger_revision) &&
      parsed.requirement_ledger_revision >= 1
        ? parsed.requirement_ledger_revision
        : null
    const rawObls = Array.isArray(parsed.requirement_obligations)
      ? parsed.requirement_obligations
      : []
    const obligations = rawObls.flatMap((item) => {
      if (typeof item !== 'object' || item === null) return []
      const rec = item as Record<string, unknown>
      if (typeof rec.obligation_id !== 'string' || typeof rec.text !== 'string') return []
      const minRev =
        typeof rec.min_valid_ledger_revision === 'number' &&
        Number.isInteger(rec.min_valid_ledger_revision)
          ? rec.min_valid_ledger_revision
          : 1
      return [
        {
          obligation_id: rec.obligation_id,
          text: rec.text,
          min_valid_ledger_revision: minRev,
        },
      ]
    })
    const wfNode =
      typeof parsed.workflow_node === 'object' && parsed.workflow_node !== null
        ? (parsed.workflow_node as Record<string, unknown>)
        : null
    const scopePaths = Array.isArray(wfNode?.scope_paths)
      ? wfNode.scope_paths.filter((item): item is string => typeof item === 'string')
      : undefined
    const changedFiles = Array.isArray(parsed.isolated_changed_files)
      ? parsed.isolated_changed_files.filter((item): item is string => typeof item === 'string')
      : undefined
    const ticketRec =
      typeof parsed.ticket === 'object' && parsed.ticket !== null
        ? (parsed.ticket as Record<string, unknown>)
        : null
    const ticketTexts = [ticketRec?.title, ticketRec?.description].filter(
      (item): item is string => typeof item === 'string' && item.trim() !== '',
    )
    const contextTexts = [...ticketTexts, ...obligations.map((obl) => obl.text)]
    return {
      ledgerRevision: rev,
      obligations,
      ...(scopePaths === undefined ? {} : { scopePaths }),
      ...(changedFiles === undefined ? {} : { changedFiles }),
      ...(contextTexts.length === 0 ? {} : { contextTexts }),
    }
  } catch {
    return { ledgerRevision: null, obligations: [] }
  }
}

export interface ValidatedObligationVerificationItem {
  readonly obligationId: string
  readonly basis: string
  readonly checkCommands?: readonly string[]
  readonly checkIds?: readonly string[]
}

function normalizeCheckCommand(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/**
 * 仅在命令是纯顶层 `&&` 链（不含未加引号的 `||`、`;`、`|`、单 `&` 或前导取反 `!`）时拆分独立命令段，
 * 防止 `echo ok || pnpm test`、`pnpm test || true`、`pnpm test; echo done`、`pnpm test | tail`
 * 或引号内伪造 `&&` 文本造成假绿。
 */
function splitPureAndChain(command: string): readonly string[] {
  const trimmed = normalizeCheckCommand(command)
  if (trimmed === '') return []
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let parenDepth = 0

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === undefined) continue
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(' || ch === '{') {
      parenDepth += 1
      current += ch
      continue
    }
    if (ch === ')' || ch === '}') {
      parenDepth = Math.max(0, parenDepth - 1)
      current += ch
      continue
    }
    if (parenDepth === 0) {
      const next = trimmed[i + 1]
      if (ch === '&' && next === '&') {
        const seg = normalizeCheckCommand(current)
        if (seg === '' || seg.startsWith('! ')) return []
        segments.push(seg)
        current = ''
        i += 1
        continue
      }
      if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
        return []
      }
    }
    current += ch
  }
  if (quote !== null || parenDepth !== 0) return []
  const last = normalizeCheckCommand(current)
  if (last === '' || last.startsWith('! ')) return []
  segments.push(last)
  return segments.length > 1 ? segments : []
}

export interface SanitizedObligationVerifications {
  readonly entries: NonNullable<ManagedTicketStageResult['obligation_verifications']>
  readonly unknownIds: readonly string[]
  readonly normalizedIds: readonly { readonly from: string; readonly to: string }[]
  readonly droppedExtraIds: readonly string[]
}

/**
 * 规范化模型回执中的 `obligation_verifications`（#686-23）：
 * 1. 自动剥离 `-PLACEHOLDER` 后缀（仅当去掉后的 ID 确实在 `assignedIds` 中）；
 * 2. 若所有 `assignedIds` 已被覆盖，则安全剔除额外的未分派 ID，避免无谓阻塞；
 * 3. 若仍存在未匹配且未覆盖全部必备项的未知 ID，则保留并交由门禁按 `PROTOCOL_ERROR` 处理（允许 1 次格式重试）。
 */
export function sanitizeObligationVerifications(
  entries: NonNullable<ManagedTicketStageResult['obligation_verifications']>,
  assignedIds: ReadonlySet<string>,
): SanitizedObligationVerifications {
  const normalizedIds: { readonly from: string; readonly to: string }[] = []
  const normalizedEntries = entries.map((entry) => {
    if (assignedIds.has(entry.obligation_id)) return entry
    const trimmedPlaceholder = entry.obligation_id.replace(/-PLACEHOLDER$/i, '')
    if (trimmedPlaceholder !== entry.obligation_id && assignedIds.has(trimmedPlaceholder)) {
      normalizedIds.push({ from: entry.obligation_id, to: trimmedPlaceholder })
      return { ...entry, obligation_id: trimmedPlaceholder }
    }
    return entry
  })

  // 若规范化后同时存在同一 ID 的两项，优先保留原本就是精确 ID 的那项
  const deduped: NonNullable<ManagedTicketStageResult['obligation_verifications']>[number][] = []
  const rawWasExact = new Set(
    entries.filter((e) => assignedIds.has(e.obligation_id)).map((e) => e.obligation_id),
  )
  const seenNormalized = new Set<string>()
  for (let i = 0; i < normalizedEntries.length; i += 1) {
    const entry = normalizedEntries[i]
    const raw = entries[i]
    if (entry === undefined || raw === undefined) continue
    const wasRewritten = entry.obligation_id !== raw.obligation_id
    if (wasRewritten && rawWasExact.has(entry.obligation_id)) {
      continue
    }
    if (wasRewritten && seenNormalized.has(entry.obligation_id)) {
      continue
    }
    seenNormalized.add(entry.obligation_id)
    deduped.push(entry)
  }

  const coveredAssigned = new Set(
    deduped.filter((e) => assignedIds.has(e.obligation_id)).map((e) => e.obligation_id),
  )
  const allAssignedCovered = coveredAssigned.size === assignedIds.size
  const droppedExtraIds: string[] = []
  const unknownIds: string[] = []
  const finalEntries: NonNullable<ManagedTicketStageResult['obligation_verifications']>[number][] =
    []

  for (const entry of deduped) {
    if (assignedIds.has(entry.obligation_id)) {
      finalEntries.push(entry)
      continue
    }
    if (allAssignedCovered) {
      droppedExtraIds.push(entry.obligation_id)
      continue
    }
    unknownIds.push(entry.obligation_id)
    finalEntries.push(entry)
  }

  return {
    entries: finalEntries,
    unknownIds,
    normalizedIds,
    droppedExtraIds,
  }
}

export async function validateStageObligationVerifications(input: {
  readonly stage: 'verify' | 'review'
  readonly result: ManagedTicketStageResult
  readonly afterHead: string
  readonly worktreePath: string
  readonly projectResults: readonly ProjectCheckResult[] | null
  readonly snapshot: StageObligationSnapshot
  readonly openReviewFindingsCount?: number
  readonly scopePaths?: readonly string[]
  readonly changedFiles?: readonly string[]
  readonly deliverablePathGate?: 'strict' | 'escalate_human' | 'off'
}): Promise<
  Result<{
    readonly satisfied: readonly ValidatedObligationVerificationItem[]
    readonly unsatisfiedIds: readonly string[]
  }>
> {
  const rawEntries = input.result.obligation_verifications
  if (rawEntries === undefined || rawEntries.length === 0) {
    return ok({ satisfied: [], unsatisfiedIds: [] })
  }

  const assignedMap = new Map(input.snapshot.obligations.map((o) => [o.obligation_id, o]))
  const sanitized = sanitizeObligationVerifications(rawEntries, new Set(assignedMap.keys()))
  const entries = sanitized.entries
  if (sanitized.unknownIds.length > 0) {
    const allowedList = [...assignedMap.keys()]
    return err(
      makeError(
        'PROTOCOL_ERROR',
        `obligation_verifications 包含未知或未分派给当前票据的需求 ID：${sanitized.unknownIds.join(', ')}（允许的 ID：${allowedList.length > 0 ? allowedList.join(', ') : '无'}）`,
      ),
    )
  }
  const seen = new Set<string>()
  const satisfied: ValidatedObligationVerificationItem[] = []
  const unsatisfiedIds: string[] = []

  const passingStageChecks = (input.result.checks ?? []).filter(
    (chk) => chk.passed && chk.exit_code === 0,
  )
  const passingProjectChecks = (input.projectResults ?? []).filter((chk) => chk.exit_code === 0)
  const exactPassingCommands = new Set<string>()
  const projectCheckIdByCommand = new Map<string, string>()
  for (const chk of passingStageChecks) {
    const normalized = normalizeCheckCommand(chk.command)
    if (normalized === '') continue
    exactPassingCommands.add(normalized)
    for (const seg of splitPureAndChain(normalized)) {
      exactPassingCommands.add(seg)
    }
  }
  for (const chk of passingProjectChecks) {
    const idNorm = normalizeCheckCommand(chk.id)
    const argvJoined = normalizeCheckCommand(chk.argv.join(' '))
    const argvJson = normalizeCheckCommand(JSON.stringify(chk.argv))
    if (idNorm !== '') {
      exactPassingCommands.add(idNorm)
      projectCheckIdByCommand.set(idNorm, chk.id)
    }
    if (argvJoined !== '') {
      exactPassingCommands.add(argvJoined)
      projectCheckIdByCommand.set(argvJoined, chk.id)
    }
    exactPassingCommands.add(argvJson)
    projectCheckIdByCommand.set(argvJson, chk.id)
  }

  const treeFiles = await listCommittedTreeFiles(input.worktreePath, input.afterHead)

  for (const entry of entries) {
    if (seen.has(entry.obligation_id)) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `obligation_verifications 存在重复的 obligation_id：${entry.obligation_id}`,
        ),
      )
    }
    seen.add(entry.obligation_id)

    const assigned = assignedMap.get(entry.obligation_id)
    if (assigned === undefined) {
      return err(
        makeError(
          'STAGE_GATE_FAILED',
          `obligation_verifications 包含未知或未分派给当前票据的需求 ID：${entry.obligation_id}`,
        ),
      )
    }

    if (entry.status === 'unsatisfied') {
      // #721-30：纯 PR 正文/标题/模板类义务在尚未创建 PR 的代码 verify/review 阶段被模型标为 unsatisfied 时，
      // 只要不存在真实代码 open finding，自动豁免延迟至确定性 land 阶段满足，避免无解返工死循环。
      if (
        (input.stage === 'verify' || input.stage === 'review') &&
        isPullRequestMetadataOnlyObligation(assigned.text) &&
        (input.openReviewFindingsCount ?? 0) === 0
      ) {
        satisfied.push({
          obligationId: entry.obligation_id,
          basis: 'pr_metadata_deferred_to_land: PR 标题与正文元数据由后续 land 阶段生成',
        })
        continue
      }
      unsatisfiedIds.push(entry.obligation_id)
      if (input.result.status === 'completed') {
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `需求义务 ${entry.obligation_id} 核验状态为 unsatisfied，拒绝完成阶段：${entry.basis}`,
          ),
        )
      }
      continue
    }

    const matchedCheckIds = new Set<string>()
    if (input.stage === 'verify') {
      if (exactPassingCommands.size === 0) {
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `verify 对需求 ${entry.obligation_id} 声明 satisfied，但缺少通过的检查命令证据`,
          ),
        )
      }
      if (entry.check_commands !== undefined && entry.check_commands.length > 0) {
        const allMatched = entry.check_commands.every((cmd) => {
          const normalized = normalizeCheckCommand(cmd)
          if (normalized === '') return false
          if (exactPassingCommands.has(normalized)) {
            const checkId = projectCheckIdByCommand.get(normalized)
            if (checkId !== undefined) matchedCheckIds.add(checkId)
            return true
          }
          return false
        })
        if (!allMatched) {
          return err(
            makeError(
              'STAGE_GATE_FAILED',
              `需求 ${entry.obligation_id} 声称的验证命令未在本轮真实通过的 checks 中精确匹配执行`,
            ),
          )
        }
      } else {
        for (const chk of passingProjectChecks) {
          matchedCheckIds.add(chk.id)
        }
      }
    } else if (input.stage === 'review') {
      if (input.result.review === undefined || (input.openReviewFindingsCount ?? 0) > 0) {
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `review 存在未消除 finding，禁止将需求 ${entry.obligation_id} 标为 satisfied`,
          ),
        )
      }
    }

    const requiredFiles =
      input.deliverablePathGate === 'off' ? [] : extractExplicitRepoFilePaths(assigned.text)
    if (requiredFiles.length > 0) {
      if (treeFiles === null) {
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `无法读取提交 ${input.afterHead.slice(0, 7)} 的 Git 文件树以核对需求 ${entry.obligation_id} 交付文件`,
          ),
        )
      }
      const effectiveScopePaths = input.scopePaths ?? input.snapshot.scopePaths
      const effectiveChangedFiles = input.changedFiles ?? input.snapshot.changedFiles
      const effectiveContextTexts =
        input.snapshot.contextTexts ?? input.snapshot.obligations.map((obl) => obl.text)
      const subappPrefixes = inferMonorepoSubappPrefixes({
        treeFiles,
        ...(effectiveScopePaths === undefined ? {} : { scopePaths: effectiveScopePaths }),
        contextTexts: effectiveContextTexts,
        ...(effectiveChangedFiles === undefined ? {} : { changedFiles: effectiveChangedFiles }),
      })
      const effectiveIgnorePrefixes =
        subappPrefixes.length > 0 ? subappPrefixes : discoverManifestSubappDirs(treeFiles)
      const ignoreCandidates = new Set<string>(requiredFiles)
      for (const filePath of requiredFiles) {
        const firstSeg = filePath.split('/')[0] ?? ''
        if (!MONOREPO_CONTAINER_DIRS.has(firstSeg)) {
          for (const prefix of effectiveIgnorePrefixes) {
            ignoreCandidates.add(`${prefix}/${filePath}`)
          }
        }
      }
      const ignoredRes = await findGitIgnoredPaths(input.worktreePath, [...ignoreCandidates])
      const missing = findMissingDeliverableFiles({
        requiredFiles,
        treeFiles,
        ...(effectiveScopePaths === undefined ? {} : { scopePaths: effectiveScopePaths }),
        ...(effectiveChangedFiles === undefined ? {} : { changedFiles: effectiveChangedFiles }),
        contextTexts: effectiveContextTexts,
        ...(ignoredRes.ok ? { ignoredPaths: ignoredRes.value } : {}),
      })
      if (missing.length > 0) {
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `需求 ${entry.obligation_id} 要求交付文件 [${missing.join(', ')}]，但在提交 ${input.afterHead.slice(0, 7)} 中缺失，拒绝假绿标记 satisfied`,
          ),
        )
      }
    }

    satisfied.push({
      obligationId: entry.obligation_id,
      basis: entry.basis,
      ...(entry.check_commands === undefined ? {} : { checkCommands: entry.check_commands }),
      ...(matchedCheckIds.size === 0 ? {} : { checkIds: [...matchedCheckIds] }),
    })
  }

  return ok({ satisfied, unsatisfiedIds })
}

export function collectTransitiveDependentNodeIds(
  nodes: readonly ManagedWorkflowNode[],
  initialNodeIds: ReadonlySet<string>,
): readonly string[] {
  const affected = new Set<string>(initialNodeIds)
  let changed = true
  while (changed) {
    changed = false
    const affectedKeys = new Set(nodes.filter((n) => affected.has(n.id)).map((n) => n.node_key))
    for (const node of nodes) {
      if (affected.has(node.id)) continue
      if (node.depends_on.some((depKey) => affectedKeys.has(depKey))) {
        affected.add(node.id)
        changed = true
      }
    }
  }
  return [...affected]
}

function matchUnarchivedNodesByExplicitPaths(
  nodes: readonly ManagedWorkflowNode[],
  text: string,
): readonly ManagedWorkflowNode[] {
  const unarchived = nodes.filter((n) => n.status !== 'ARCHIVED' && n.status !== 'CANCELLED')
  if (unarchived.length === 0) return []
  const { required, deleted } = extractRequiredAndDeletedRepoFilePaths(text)
  const allPaths = [...new Set([...required, ...deleted])]
  if (allPaths.length === 0) return []
  const candidates = unarchived
    .map((node) => {
      const concrete = node.scope_paths
        .map((s) =>
          s
            .trim()
            .replace(/^\.\//, '')
            .replace(/^\/+|\/+$/g, ''),
        )
        .filter((s) => s !== '' && s !== '*')
      const hits = allPaths.filter((p) => concrete.some((sc) => pathMatchesScope(sc, p))).length
      return { node, hits }
    })
    .filter((item) => item.hits > 0)
  if (candidates.length === 0 || candidates.length === unarchived.length) return []
  const best = Math.max(...candidates.map((c) => c.hits))
  return candidates.filter((c) => c.hits === best).map((c) => c.node)
}

export async function applySourceRevisionToObligationLedgerInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly fallbackTitle: string
    readonly bodyRevision: number
    readonly sanitizedBody: string
    readonly author: string
    readonly nodes: readonly ManagedWorkflowNode[]
    readonly now: string
  },
): Promise<{
  readonly snapshot: ManagedWorkflowObligationLedgerSnapshot
  readonly affectedNodeIds: readonly string[]
}> {
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
  const sourceRevision = await nextMonotonicSourceRevisionInTx(
    c,
    input.workflowId,
    current,
    input.bodyRevision + 1,
  )
  await storeWorkflowSourceInTx(c, {
    workflowId: input.workflowId,
    sourceRevision,
    sourceKind: 'trusted_body_edit',
    text: input.sanitizedBody,
    author: input.author,
  })
  const nextLedgerRevision = (current?.ledger_revision ?? 0) + 1
  const extracted = extractRequirementObligations({
    text: input.sanitizedBody,
    fallbackTitle: input.fallbackTitle,
    sourceKind: 'trusted_body_edit',
    sourceRevision,
    ledgerRevision: nextLedgerRevision,
    author: input.author,
  })
  const diffed =
    current === null
      ? {
          obligations: extracted.obligations,
          invalidatedObligationIds: extracted.obligations.map((o) => o.obligation_id),
          affectedNodeIds: [] as readonly string[],
        }
      : preserveOrDiffObligations(current.obligations, extracted.obligations, nextLedgerRevision)

  // 将新增/保留义务重新映射到当前活动节点，并传播受影响节点及其下游依赖
  const affectedSeedIds = new Set<string>(diffed.affectedNodeIds)
  const rebound = diffed.obligations.map((obl) => {
    if (obl.status !== 'ACTIVE') return obl
    if (obl.assignment_mode === 'waived' || obl.assignment_mode === 'root_only') {
      return obl
    }
    if (obl.assigned_node_keys.length > 0) {
      if (diffed.invalidatedObligationIds.includes(obl.obligation_id)) {
        for (const nid of obl.assigned_node_ids) affectedSeedIds.add(nid)
      }
      return obl
    }
    const matchedKeys: string[] = []
    const matchedIds: string[] = []
    for (const node of input.nodes) {
      if (matchAcceptanceItemCoversObligation(node.acceptance, undefined, obl)) {
        matchedKeys.push(node.node_key)
        matchedIds.push(node.id)
        affectedSeedIds.add(node.id)
      }
    }
    if (matchedKeys.length === 0) {
      for (const node of matchUnarchivedNodesByExplicitPaths(input.nodes, obl.text)) {
        matchedKeys.push(node.node_key)
        matchedIds.push(node.id)
        affectedSeedIds.add(node.id)
      }
    }
    return {
      ...obl,
      assigned_node_keys: matchedKeys,
      assigned_node_ids: matchedIds,
    }
  })

  const commentNonGoals = (current?.non_goals ?? []).filter(
    (ng) => ng.source_kind === 'trusted_comment',
  )
  const nextSnapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ledger_revision: nextLedgerRevision,
    source_revision: sourceRevision,
    source_kind: 'trusted_body_edit',
    completion_target: current?.completion_target ?? input.completionTarget,
    obligations: rebound,
    non_goals: [...extracted.nonGoals, ...commentNonGoals],
    reason: `trusted_body_edit:v${input.bodyRevision}`,
    updated_at: input.now,
  }
  await appendLedgerSnapshotInTx(c, input.workflowId, nextSnapshot)
  return {
    snapshot: nextSnapshot,
    affectedNodeIds: collectTransitiveDependentNodeIds(input.nodes, affectedSeedIds),
  }
}

export async function applyTrustedCommentWithImpactToObligationLedgerInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly fallbackTitle: string
    readonly commentId: number
    readonly sanitizedBody: string
    readonly author: string
    readonly nodes: readonly ManagedWorkflowNode[]
    readonly now: string
  },
): Promise<{
  readonly snapshot: ManagedWorkflowObligationLedgerSnapshot
  readonly affectedNodeIds: readonly string[]
}> {
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
  const nextLedgerRevision = (current?.ledger_revision ?? 0) + 1
  const sourceRevision = await nextMonotonicSourceRevisionInTx(c, input.workflowId, current)
  await storeWorkflowSourceInTx(c, {
    workflowId: input.workflowId,
    sourceRevision,
    sourceKind: 'trusted_comment',
    text: input.sanitizedBody,
    commentId: input.commentId,
    author: input.author,
  })
  const extracted = extractRequirementObligations({
    text: input.sanitizedBody,
    fallbackTitle: input.fallbackTitle,
    sourceKind: 'trusted_comment',
    sourceRevision,
    ledgerRevision: nextLedgerRevision,
    commentId: input.commentId,
    author: input.author,
  })

  let priorObls = [...(current?.obligations ?? [])]
  const priorNonGoals = [...(current?.non_goals ?? [])]
  const affectedSeedIds = new Set<string>()

  // 识别评论中是否点名变更既有需求（如 "[OBL-xxx]" / "替换 ..."），精确使被改项失效并保留其余已完成项
  const referencedIds = new Set<string>()
  for (const idMatch of input.sanitizedBody.matchAll(/\b(OBL-[A-Za-z0-9-]+)\b/gi)) {
    const id = idMatch[1]
    if (id !== undefined) referencedIds.add(id.toUpperCase())
  }
  const supersededAssignments = new Map<string, string>()
  if (referencedIds.size > 0) {
    priorObls = priorObls.map((obl) => {
      if (obl.status !== 'ACTIVE' || !referencedIds.has(obl.obligation_id.toUpperCase())) {
        return obl
      }
      for (const nid of obl.assigned_node_ids) affectedSeedIds.add(nid)
      for (let i = 0; i < obl.assigned_node_ids.length; i += 1) {
        const nid = obl.assigned_node_ids[i]
        const nkey = obl.assigned_node_keys[i]
        if (nid !== undefined && nkey !== undefined) supersededAssignments.set(nkey, nid)
      }
      return {
        ...obl,
        status: 'SUPERSEDED',
      }
    })
  }

  const existingDigests = new Set(
    priorObls.filter((o) => o.status === 'ACTIVE').map((o) => o.text_digest),
  )

  for (const added of extracted.obligations) {
    if (added.origin === 'fallback_title') continue
    if (existingDigests.has(added.text_digest)) continue
    existingDigests.add(added.text_digest)
    const matchedKeys: string[] = []
    const matchedIds: string[] = []
    for (const node of input.nodes) {
      if (matchAcceptanceItemCoversObligation(node.acceptance, undefined, added)) {
        matchedKeys.push(node.node_key)
        matchedIds.push(node.id)
        affectedSeedIds.add(node.id)
      }
    }
    if (matchedKeys.length === 0 && supersededAssignments.size > 0) {
      for (const [nkey, nid] of supersededAssignments) {
        matchedKeys.push(nkey)
        matchedIds.push(nid)
        affectedSeedIds.add(nid)
      }
    }
    if (matchedKeys.length === 0) {
      for (const node of matchUnarchivedNodesByExplicitPaths(input.nodes, added.text)) {
        matchedKeys.push(node.node_key)
        matchedIds.push(node.id)
        affectedSeedIds.add(node.id)
      }
    }
    priorObls.push({
      ...added,
      min_valid_ledger_revision: nextLedgerRevision,
      assigned_node_keys: matchedKeys,
      assigned_node_ids: matchedIds,
    })
  }
  const existingNgDigests = new Set(priorNonGoals.map((ng) => ng.text_digest))
  for (const ng of extracted.nonGoals) {
    if (!existingNgDigests.has(ng.text_digest)) {
      existingNgDigests.add(ng.text_digest)
      priorNonGoals.push(ng)
    }
  }

  const nextSnapshot: ManagedWorkflowObligationLedgerSnapshot = {
    ledger_revision: nextLedgerRevision,
    source_revision: sourceRevision,
    source_kind: 'trusted_comment',
    completion_target: current?.completion_target ?? input.completionTarget,
    obligations: priorObls,
    non_goals: priorNonGoals,
    reason: `trusted_comment:#${input.commentId}`,
    updated_at: input.now,
  }
  const saved = await appendLedgerSnapshotInTx(c, input.workflowId, nextSnapshot)
  return {
    snapshot: saved,
    affectedNodeIds: collectTransitiveDependentNodeIds(input.nodes, affectedSeedIds),
  }
}

export async function applyTrustedCommentToObligationLedgerInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    readonly fallbackTitle: string
    readonly commentId: number
    readonly sanitizedBody: string
    readonly author: string
    readonly nodes: readonly ManagedWorkflowNode[]
    readonly now: string
  },
): Promise<ManagedWorkflowObligationLedgerSnapshot> {
  const { snapshot } = await applyTrustedCommentWithImpactToObligationLedgerInTx(c, input)
  return snapshot
}

/**
 * 在事务内校验并绑定一条验证/评审证据到指定需求义务（必须显式指定逐项 ID，拒绝无 ID 整单放行）。
 * 若证据对应的账本版本低于义务 `min_valid_ledger_revision`，拒绝覆盖新需求（防止旧版迟到回执关闭新版要求）。
 */
export async function recordObligationEvidenceInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly nodeId: string
    readonly nodeKey: string
    readonly obligationIds?: readonly string[]
    readonly verifications?: readonly ValidatedObligationVerificationItem[]
    readonly stage: ManagedWorkflowEvidence['stage']
    readonly commitSha: string
    readonly diffDigest?: string
    readonly evidenceDigest: string
    readonly evidenceLedgerRevision: number
    readonly verifiedAt: string
  },
): Promise<{
  readonly acceptedIds: readonly string[]
  readonly rejectedStaleIds: readonly string[]
}> {
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
  if (current === null) {
    return { acceptedIds: [], rejectedStaleIds: [] }
  }
  const verificationMap = new Map<string, ValidatedObligationVerificationItem>()
  for (const item of input.verifications ?? []) {
    verificationMap.set(item.obligationId, item)
  }
  for (const id of input.obligationIds ?? []) {
    if (!verificationMap.has(id)) {
      verificationMap.set(id, {
        obligationId: id,
        basis: `verified at ${input.stage}`,
      })
    }
  }
  if (verificationMap.size === 0) {
    return { acceptedIds: [], rejectedStaleIds: [] }
  }
  const isDeltaNode = input.nodeKey.startsWith('delta-repair-r')
  const anyAssignedInLedger = current.obligations.some(
    (o) =>
      o.status === 'ACTIVE' && (o.assigned_node_ids.length > 0 || o.assigned_node_keys.length > 0),
  )
  // #721-37：若历史台账同时存在已分配与悬空未分配条目，允许当前未归档拓扑汇聚尾节点认领并写入满足证据
  let isUnarchivedSinkNode = false
  if (
    !isDeltaNode &&
    anyAssignedInLedger &&
    current.obligations.some(
      (o) =>
        o.status === 'ACTIVE' &&
        o.assignment_mode !== 'waived' &&
        o.assignment_mode !== 'root_only' &&
        o.assigned_node_ids.length === 0 &&
        o.assigned_node_keys.length === 0,
    )
  ) {
    const activeGraphNodes = (
      await c.query<{
        id: string
        node_key: string
        depends_on: readonly string[]
        status: string
      }>(
        `SELECT n.id, n.node_key, n.depends_on, n.status
         FROM managed_workflow_node n
         JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.workflow_id = $1 AND n.status NOT IN ('CANCELLED')`,
        [input.workflowId],
      )
    ).rows
    const unarchived = activeGraphNodes.filter((n) => n.status !== 'ARCHIVED')
    const dependedByUnarchived = new Set(unarchived.flatMap((n) => n.depends_on))
    isUnarchivedSinkNode =
      unarchived.some((n) => n.id === input.nodeId || n.node_key === input.nodeKey) &&
      !dependedByUnarchived.has(input.nodeKey)
  }
  const acceptedIds: string[] = []
  const rejectedStaleIds: string[] = []

  const updatedObligations = current.obligations.map((obl) => {
    if (obl.status !== 'ACTIVE') return obl
    const item = verificationMap.get(obl.obligation_id)
    if (item === undefined) return obl
    const hasExplicitAssignment =
      obl.assigned_node_ids.length > 0 || obl.assigned_node_keys.length > 0
    const assignedToThisNode =
      obl.assigned_node_ids.includes(input.nodeId) || obl.assigned_node_keys.includes(input.nodeKey)
    if (hasExplicitAssignment && !assignedToThisNode && !isDeltaNode) {
      return obl
    }
    if (input.evidenceLedgerRevision < obl.min_valid_ledger_revision) {
      rejectedStaleIds.push(obl.obligation_id)
      return obl
    }
    if (
      !isDeltaNode &&
      !isUnarchivedSinkNode &&
      !hasExplicitAssignment &&
      obl.source_kind === 'intake' &&
      obl.min_valid_ledger_revision === 1 &&
      anyAssignedInLedger
    ) {
      return obl
    }
    acceptedIds.push(obl.obligation_id)
    return {
      ...obl,
      satisfied_by: {
        node_id: input.nodeId,
        node_key: input.nodeKey,
        stage: input.stage,
        commit_sha: input.commitSha,
        ...(input.diffDigest === undefined ? {} : { diff_digest: input.diffDigest }),
        evidence_digest: input.evidenceDigest,
        ledger_revision: input.evidenceLedgerRevision,
        verified_at: input.verifiedAt,
        basis: item.basis,
        ...(item.checkCommands === undefined ? {} : { check_commands: item.checkCommands }),
        ...(item.checkIds === undefined ? {} : { check_ids: item.checkIds }),
      },
    }
  })

  if (acceptedIds.length > 0) {
    await appendLedgerSnapshotInTx(c, input.workflowId, {
      ...current,
      obligations: updatedObligations,
      reason: `evidence_bound:${input.nodeKey}:${input.stage}`,
      updated_at: input.verifiedAt,
    })
  }

  return { acceptedIds, rejectedStaleIds }
}

/**
 * 判断一条 `root_only` 义务是否属于明确交由根验收门自动核验满足的根级义务（#721-30 / #721-37）：
 * 包括操作员显式改绑 `root_only`、纯 PR 描述/标题元数据、以及柔性规划兜底归入根级的总括条目。
 * （区别于 planner 已字面认领前 N-1 项却遗漏的第 N 项无 `reassignment_reason` 条目，后者仍由根门派生 `delta-repair`）。
 */
export function isAutoRootSatisfiableObligation(
  obl: Pick<
    RequirementObligationEntry,
    'status' | 'assignment_mode' | 'reassignment_reason' | 'text'
  >,
): boolean {
  if (obl.status !== 'ACTIVE' || obl.assignment_mode !== 'root_only') return false
  if (typeof obl.reassignment_reason === 'string' && obl.reassignment_reason.trim() !== '') {
    return true
  }
  return isPullRequestMetadataOnlyObligation(obl.text)
}

/**
 * 在全部子票已归档且根级集成检查与交付文件核查均通过后，将由根门负责的 `root_only` 义务自动标记为根级满足（#721-37）。
 */
export async function satisfyRootOnlyObligationsInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly anchorNodeId: string
    readonly anchorNodeKey: string
    readonly stage: ManagedWorkflowEvidence['stage']
    readonly commitSha: string
    readonly evidenceDigest: string
    readonly verifiedAt: string
  },
): Promise<readonly string[]> {
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
  if (current === null) return []
  const satisfiedIds: string[] = []
  const updatedObligations = current.obligations.map((obl) => {
    if (obl.satisfied_by !== null || !isAutoRootSatisfiableObligation(obl)) {
      return obl
    }
    satisfiedIds.push(obl.obligation_id)
    return {
      ...obl,
      satisfied_by: {
        node_id: input.anchorNodeId,
        node_key: input.anchorNodeKey,
        stage: input.stage,
        commit_sha: input.commitSha,
        evidence_digest: input.evidenceDigest,
        ledger_revision: current.ledger_revision,
        verified_at: input.verifiedAt,
        basis: 'satisfied_by_workflow_root_verification',
      },
    }
  })
  if (satisfiedIds.length > 0) {
    await appendLedgerSnapshotInTx(c, input.workflowId, {
      ...current,
      obligations: updatedObligations,
      reason: 'root_only_satisfied_at_root_gate',
      updated_at: input.verifiedAt,
    })
  }
  return satisfiedIds
}

export function projectObligationCoverage(
  obligation: RequirementObligationEntry,
  currentLedgerRevision: number,
  validEvidenceByNodeId?: ReadonlyMap<
    string,
    ReadonlyArray<Pick<ManagedWorkflowEvidence, 'status' | 'evidence_digest'>>
  >,
): RequirementObligationView {
  if (obligation.status === 'SUPERSEDED') {
    return { ...obligation, coverage_status: 'UNCOVERED' }
  }
  if (obligation.assignment_mode === 'waived') {
    return { ...obligation, coverage_status: 'SATISFIED' }
  }
  if (obligation.satisfied_by !== null) {
    if (obligation.satisfied_by.ledger_revision < obligation.min_valid_ledger_revision) {
      return { ...obligation, coverage_status: 'STALE_REVISION' }
    }
    if (
      validEvidenceByNodeId !== undefined &&
      obligation.satisfied_by.basis !== 'satisfied_by_workflow_root_verification'
    ) {
      const nodeEv = validEvidenceByNodeId.get(obligation.satisfied_by.node_id) ?? []
      const stillValid = nodeEv.some(
        (ev) =>
          ev.status === 'VALID' && ev.evidence_digest === obligation.satisfied_by?.evidence_digest,
      )
      if (!stillValid) {
        return { ...obligation, coverage_status: 'STALE_REVISION' }
      }
    }
    return { ...obligation, coverage_status: 'SATISFIED' }
  }
  if (isAutoRootSatisfiableObligation(obligation)) {
    return { ...obligation, coverage_status: 'ASSIGNED' }
  }
  if (obligation.assigned_node_keys.length === 0) {
    return {
      ...obligation,
      coverage_status:
        obligation.min_valid_ledger_revision > 1 &&
        currentLedgerRevision >= obligation.min_valid_ledger_revision
          ? 'UNCOVERED'
          : 'UNCOVERED',
    }
  }
  return { ...obligation, coverage_status: 'ASSIGNED' }
}

export async function queryWorkflowObligationLedgerInTx(
  c: PoolClient,
  workflowId: string,
): Promise<Result<WorkflowObligationLedgerQueryResult>> {
  const wfRow = (
    await c.query<{
      id: string
      request: string
      completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    }>('SELECT id, request, completion_target FROM managed_workflow WHERE id=$1', [workflowId])
  ).rows[0]
  if (wfRow === undefined) {
    return err(makeError('NOT_FOUND', '找不到 managed workflow'))
  }
  const sourceInfo = await readWorkflowSourceInTx(c, workflowId)
  let ledger = await readLatestObligationLedgerInTx(c, workflowId)
  if (ledger === null) {
    const extracted = extractRequirementObligations({
      text: sourceInfo.text,
      fallbackTitle: wfRow.request.split('\n')[0]?.slice(0, 120) ?? 'workflow',
      sourceKind: 'intake',
      sourceRevision: 1,
      ledgerRevision: 1,
    })
    ledger = {
      ledger_revision: 1,
      source_revision: 1,
      source_kind: 'intake',
      completion_target: wfRow.completion_target,
      obligations: extracted.obligations,
      non_goals: extracted.nonGoals,
      reason: 'readonly_fallback',
      updated_at: new Date().toISOString(),
    }
  }

  const evidenceRows = (
    await c.query<ManagedWorkflowEvidence>(
      'SELECT * FROM managed_workflow_evidence WHERE workflow_id=$1 ORDER BY created_at ASC',
      [workflowId],
    )
  ).rows
  const evidenceByNode = new Map<string, ManagedWorkflowEvidence[]>()
  for (const ev of evidenceRows) {
    const list = evidenceByNode.get(ev.node_id) ?? []
    list.push(ev)
    evidenceByNode.set(ev.node_id, list)
  }

  const views = ledger.obligations.map((obl) =>
    projectObligationCoverage(obl, ledger.ledger_revision, evidenceByNode),
  )
  const active = views.filter((o) => o.status === 'ACTIVE' && o.assignment_mode !== 'waived')
  const uncovered = active
    .filter((o) => o.coverage_status === 'UNCOVERED')
    .map((o) => o.obligation_id)
  const stale = active
    .filter((o) => o.coverage_status === 'STALE_REVISION')
    .map((o) => o.obligation_id)
  const satisfiedCount = active.filter((o) => o.coverage_status === 'SATISFIED').length

  return ok({
    workflow_id: workflowId,
    ledger_revision: ledger.ledger_revision,
    source_revision: ledger.source_revision,
    completion_target: ledger.completion_target,
    source_chunks_count: sourceInfo.chunkCount,
    total_source_chars: sourceInfo.totalChars,
    obligations: views,
    non_goals: ledger.non_goals,
    uncovered_obligation_ids: uncovered,
    stale_obligation_ids: stale,
    active_count: active.length,
    satisfied_count: satisfiedCount,
    superseded_count: views.length - active.length,
  })
}

export async function queryWorkflowObligationLedger(
  workflowId: string,
): Promise<Result<WorkflowObligationLedgerQueryResult>> {
  return asRole('keel_control', (c) => queryWorkflowObligationLedgerInTx(c, workflowId))
}

/**
 * 合并许可前（merge-controller / action-gateway）最终核对：
 * 确认当前任务所属节点关联的显式结构化需求义务、任何已绑定证据的需求义务，
 * 以及所有后续修订新增的需求义务（`min_valid_ledger_revision > 1`）
 * 均已被当前 `headSha`、`diffDigest` 与最新有效 `ledger_revision` 的有效证据满足。
 */
export async function verifyTaskObligationsForDeliveryInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly headSha: string
    readonly diffDigest: string
    /** 仅当存在针对同一 `headSha` 的已核实人工确认放行决议（`human_confirmed`）时允许跳过缺失的逐条核验回执；仍严格拦截任何已绑定但与当前提交/diff/版本不匹配的过期证据。 */
    readonly allowHumanApprovedMissingReceipt?: boolean
  },
): Promise<Result<null>> {
  const nodeRow = (
    await c.query<{
      id: string
      workflow_id: string
      graph_version: number
      node_key: string
      graph_node_count: number
    }>(
      `SELECT n.id,
              n.workflow_id,
              n.graph_version,
              n.node_key,
              (
                SELECT count(*)::int
                FROM managed_workflow_node wn
                WHERE wn.workflow_id = n.workflow_id
                  AND wn.graph_version = n.graph_version
              ) AS graph_node_count
       FROM managed_workflow_node n
       WHERE n.ticket_task_id = $1
       ORDER BY n.graph_version DESC
       LIMIT 1`,
      [input.taskId],
    )
  ).rows[0]
  if (nodeRow === undefined) return ok(null)

  const rawLedger = await readLatestObligationLedgerInTx(c, nodeRow.workflow_id)
  if (rawLedger === null) return ok(null)

  const queried = await queryWorkflowObligationLedgerInTx(c, nodeRow.workflow_id)
  if (!queried.ok) return queried

  const validEvidenceRows = (
    await c.query<{ evidence_digest: string; diff_digest: string }>(
      `SELECT evidence_digest, diff_digest
       FROM managed_workflow_evidence
       WHERE workflow_id = $1 AND node_id = $2 AND status = 'VALID'`,
      [nodeRow.workflow_id, nodeRow.id],
    )
  ).rows
  const evidenceDiffByDigest = new Map(
    validEvidenceRows.map((row) => [row.evidence_digest, row.diff_digest]),
  )

  const missing: RequirementObligationView[] = []
  for (const obl of queried.value.obligations) {
    if (obl.status !== 'ACTIVE' || obl.assignment_mode === 'waived') continue
    const assignedToNode =
      obl.assigned_node_ids.includes(nodeRow.id) ||
      obl.assigned_node_keys.includes(nodeRow.node_key)
    const isUnassigned =
      obl.assignment_mode !== 'root_only' &&
      obl.assigned_node_ids.length === 0 &&
      obl.assigned_node_keys.length === 0
    const isRevisionRequirement = obl.min_valid_ledger_revision > 1 || obl.source_kind !== 'intake'
    // 显式结构化验收项（验收章节、需求清单、可信评论补充）在合并许可前必须具备逐项验证绑定；
    // 无章节无清单的纯单句标题（prose_clause / fallback_title）若未修订且无已绑定过期证据，则交由根验收兜底。
    const isExplicitStructuredRequirement =
      obl.origin === 'acceptance_section' ||
      obl.origin === 'requirements_checklist' ||
      obl.origin === 'trusted_supplement'
    const hasBoundEvidenceOnNode =
      obl.satisfied_by !== null &&
      (obl.satisfied_by.node_id === nodeRow.id || obl.satisfied_by.node_key === nodeRow.node_key)

    const mustEnforce =
      hasBoundEvidenceOnNode ||
      (input.allowHumanApprovedMissingReceipt !== true &&
        ((assignedToNode && (isExplicitStructuredRequirement || isRevisionRequirement)) ||
          (isUnassigned &&
            (isRevisionRequirement ||
              (isExplicitStructuredRequirement && nodeRow.graph_node_count === 1)))))
    if (!mustEnforce) continue

    const bound = obl.satisfied_by
    const boundDiffDigest =
      bound === null
        ? undefined
        : (bound.diff_digest ?? evidenceDiffByDigest.get(bound.evidence_digest))
    if (
      obl.coverage_status !== 'SATISFIED' ||
      bound === null ||
      bound.ledger_revision < obl.min_valid_ledger_revision ||
      bound.commit_sha !== input.headSha ||
      (boundDiffDigest !== undefined && boundDiffDigest !== input.diffDigest)
    ) {
      missing.push(obl)
    }
  }
  if (missing.length > 0) {
    const summary = missing
      .slice(0, 4)
      .map((o) => `[${o.obligation_id}] ${o.text}`)
      .join('；')
    return err(
      makeError(
        'STALE_EVIDENCE',
        `节点 ${nodeRow.node_key} 存在 ${missing.length} 条未满足或证据与当前提交/需求版本不匹配的需求义务：${summary}`,
      ),
    )
  }
  return ok(null)
}

export function summarizeObligationQuery(
  query: WorkflowObligationLedgerQueryResult,
): WorkflowObligationProjectionSummary {
  const active = query.obligations.filter((o) => o.status === 'ACTIVE')
  return {
    ledger_revision: query.ledger_revision,
    source_revision: query.source_revision,
    total_active: active.length,
    covered_count: active.length - query.uncovered_obligation_ids.length,
    uncovered_obligation_ids: query.uncovered_obligation_ids,
    stale_obligation_ids: query.stale_obligation_ids,
    non_goals_count: query.non_goals.length,
    total_source_chars: query.total_source_chars,
    obligations: query.obligations,
    non_goals: query.non_goals,
  }
}
