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
}

/** 从分片事件无损重装指定（或最新 `intake`/`trusted_body_edit`）原文，兼容历史无分片工作流。 */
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
  const targetRev =
    options.sourceRevision ??
    chunks
      .filter((ch) => ch.source_kind !== 'trusted_comment')
      .reduce((max, ch) => Math.max(max, ch.source_revision), 0)
  if (targetRev > 0) {
    const revChunks = chunks
      .filter((ch) => ch.source_revision === targetRev)
      .sort((a, b) => a.chunk_index - b.chunk_index)
    if (revChunks.length > 0) {
      const text = revChunks.map((ch) => ch.text).join('')
      return {
        text,
        sourceRevision: targetRev,
        chunkCount: revChunks.length,
        totalChars: text.length,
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

  const matchedLists = current.obligations.map((obl) => {
    if (obl.status !== 'ACTIVE')
      return { matchedKeys: [] as string[], matchedNodeIds: [] as string[] }
    const matchedKeys: string[] = []
    const matchedNodeIds: string[] = []
    for (const ticket of input.tickets) {
      if (matchAcceptanceItemCoversObligation(ticket.acceptance, ticket.description, obl)) {
        matchedKeys.push(ticket.key)
        const nid = input.nodesByKey.get(ticket.key)
        if (nid !== undefined) matchedNodeIds.push(nid)
      }
    }
    return { matchedKeys, matchedNodeIds }
  })
  const anyMatched = matchedLists.some((m) => m.matchedKeys.length > 0)

  const nextObligations: RequirementObligationEntry[] = current.obligations.map((obl, idx) => {
    if (obl.status !== 'ACTIVE') return obl
    const matched = matchedLists[idx] ?? { matchedKeys: [], matchedNodeIds: [] }
    // 多节点工作流中未被任何叶子票认领的父级摘要/文档义务标为 root_only，交由根验收兜底而不污染叶子节点上下文
    const markRootOnly =
      obl.assignment_mode !== 'waived' &&
      input.tickets.length > 1 &&
      anyMatched &&
      matched.matchedKeys.length === 0
    return {
      ...obl,
      assigned_node_keys: matched.matchedKeys,
      assigned_node_ids: matched.matchedNodeIds,
      ...(markRootOnly
        ? { assignment_mode: 'root_only' as const }
        : obl.assignment_mode === 'waived'
          ? { assignment_mode: 'waived' as const }
          : matched.matchedKeys.length > 0
            ? { assignment_mode: 'node' as const }
            : {}),
    }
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

  let nextKeys: readonly string[] = []
  let nextIds: readonly string[] = []
  if (input.mode === 'node') {
    const requestedKeys = [...new Set((input.nodeKeys ?? []).map((k) => k.trim()).filter(Boolean))]
    if (requestedKeys.length === 0) {
      return err(makeError('SCHEMA_VIOLATION', 'mode=node 时必须指定至少一个 --nodes 节点键'))
    }
    const nodes = (
      await c.query<{ id: string; node_key: string }>(
        `SELECT n.id, n.node_key
         FROM managed_workflow_node n
         JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.workflow_id = $1 AND n.node_key = ANY($2::text[])`,
        [input.workflowId, requestedKeys],
      )
    ).rows
    const idByKey = new Map(nodes.map((n) => [n.node_key, n.id]))
    const missing = requestedKeys.filter((k) => !idByKey.has(k))
    if (missing.length > 0) {
      return err(makeError('NOT_FOUND', `工作流当前图中找不到节点：${missing.join(', ')}`))
    }
    nextKeys = requestedKeys
    nextIds = requestedKeys.map((k) => idByKey.get(k) as string)
  }

  const now = input.now ?? new Date().toISOString()
  const nextRevision = current.ledger_revision + 1
  const nextObligations: RequirementObligationEntry[] = current.obligations.map((obl) => {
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
  const priorBodyByDigest = new Map<string, RequirementObligationEntry[]>()
  for (const obl of prior) {
    if (obl.status !== 'ACTIVE' || obl.source_kind === 'trusted_comment') continue
    const list = priorBodyByDigest.get(obl.text_digest) ?? []
    list.push(obl)
    priorBodyByDigest.set(obl.text_digest, list)
  }

  const matchedPriorIds = new Set<string>()
  const nextList: RequirementObligationEntry[] = []
  const invalidatedIds: string[] = []
  const affectedNodes = new Set<string>()

  for (const candidate of nextBodyObligations) {
    const queue = priorBodyByDigest.get(candidate.text_digest)
    const reused = queue?.shift()
    if (reused !== undefined) {
      matchedPriorIds.add(reused.obligation_id)
      // 内容未变：保留原有 ID、最小有效修订号及已有节点绑定与证据！
      nextList.push({
        ...reused,
        source_revision: candidate.source_revision,
        source_ref: candidate.source_ref,
      })
    } else {
      // 新增或改写的需求：强制要求 >= nextLedgerRevision 的新验证证据
      nextList.push({
        ...candidate,
        min_valid_ledger_revision: nextLedgerRevision,
      })
      invalidatedIds.push(candidate.obligation_id)
    }
  }

  for (const obl of prior) {
    if (obl.status !== 'ACTIVE' || obl.source_kind === 'trusted_comment') continue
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
] as const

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

/**
 * 从需求/验收条款文本中抽取显式声明的仓库相对文件路径（如 `src/red.txt`、`apps/web3/src/index.ts`），
 * 供执行阶段验收门禁与根验收 Git 内容核查复用。
 */
export function extractExplicitRepoFilePaths(text: string): readonly string[] {
  const sanitized = stripInlineShellCommands(text)
  const paths = new Set<string>()
  for (const match of sanitized.matchAll(EXPLICIT_REPO_FILE_REGEX)) {
    const candidate = match[1]?.trim()
    if (
      candidate !== undefined &&
      candidate !== '' &&
      !candidate.includes('..') &&
      !candidate.endsWith('.')
    ) {
      paths.add(candidate)
    }
  }
  return [...paths]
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

/**
 * 基于工单 `scope_paths`、需求/工单原文中显式提到的子应用路径与本轮变更文件，
 * 推断 monorepo 中合法的子应用根前缀（如 `apps/web3`、`packages/sdk`）。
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
  // 一旦 scope_paths 已明确限定一个或多个有效子应用前缀，严格以之为权威边界，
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
      if (SUBAPP_MANIFEST_FILES.some((manifest) => input.treeFiles.has(`${dir}/${manifest}`))) {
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
 * 从已提交文件树中发现真实存在清单文件的子应用目录前缀（如 `apps/web`、`frontend`）。
 * 仅在 scope_paths 未锁定具体子应用时作兜底匹配，避免误判合法子应用文件缺失（#686-18）。
 */
export function discoverManifestSubappDirs(treeFiles: ReadonlySet<string>): readonly string[] {
  const dirs = new Set<string>()
  for (const filePath of treeFiles) {
    const slash = filePath.lastIndexOf('/')
    if (slash <= 0) continue
    const dir = filePath.slice(0, slash)
    const base = filePath.slice(slash + 1)
    if (SUBAPP_MANIFEST_FILES.includes(base as (typeof SUBAPP_MANIFEST_FILES)[number])) {
      dirs.add(dir)
    }
  }
  return [...dirs].sort()
}

/**
 * 核对条款要求的交付文件是否存在于提交树中：
 * - 若文件处于 `ignoredPaths`（被 `.gitignore` 忽略）中，直接跳过，不逼迫 `git add -f`；
 * - 若文件本身已存在于仓库根（`treeFiles.has(file)`）直接通过；
 * - 若文件已带 monorepo 容器前缀（如 `apps/web3/...`），只做精确匹配，不做二次拼接；
 * - 若文件为裸子应用路径（如 `src/...` / `scripts/...`），优先在 `scopePaths` 确定的唯一子应用前缀下检查；
 *   仅当 `scopePaths` 未限定具体子应用且 `inferMonorepoSubappPrefixes` 为空时，才允许匹配真实含清单文件的子应用目录。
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
  const hasExplicitConcreteScope = (input.scopePaths ?? []).some((s) => {
    const clean = normalizeDirPrefix(s)
    return clean !== '' && clean !== '*'
  })
  const effectivePrefixes =
    subappPrefixes.length > 0
      ? subappPrefixes
      : hasExplicitConcreteScope
        ? []
        : discoverManifestSubappDirs(input.treeFiles)
  const missing: string[] = []
  for (const filePath of input.requiredFiles) {
    if (input.ignoredPaths?.has(filePath)) continue
    if (input.treeFiles.has(filePath)) continue
    const firstSegment = filePath.split('/')[0] ?? ''
    if (MONOREPO_CONTAINER_DIRS.has(firstSegment)) {
      missing.push(filePath)
      continue
    }
    const matchedInSubapp = effectivePrefixes.some((prefix) => {
      const candidate = `${prefix}/${filePath}`
      return input.treeFiles.has(candidate) || input.ignoredPaths?.has(candidate) === true
    })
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
  const sourceRevision = input.bodyRevision + 1
  await storeWorkflowSourceInTx(c, {
    workflowId: input.workflowId,
    sourceRevision,
    sourceKind: 'trusted_body_edit',
    text: input.sanitizedBody,
    author: input.author,
  })
  const current = await readLatestObligationLedgerInTx(c, input.workflowId)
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
  const sourceRevision = (current?.source_revision ?? 1) + 1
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
    if (validEvidenceByNodeId !== undefined) {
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
