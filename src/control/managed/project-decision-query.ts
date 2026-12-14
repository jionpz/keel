/**
 * 项目决定（managed_project_decision）直接检索与人工答案规则提升。
 *
 * 替代 JT-05 四表物化摘要状态机（ADR-0022）：直接查询权威原表，
 * 保证强一致、零陈旧窗口与可确定性重放。
 */

import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import type { DecisionRequest, ProjectDecision } from '../../generated/managed.js'
import { evaluateApplicableProjectDecisions } from './decision-applicability.js'
import { autoFulfillWaitingSiblingDecisions, getDecisionRequest } from './decision-store.js'
import { promoteHumanResolutionInTx } from './policy-store.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DEFAULT_BUDGET_ENTRIES = 8
const DEFAULT_BUDGET_TOKENS = 4000
const MAX_BUDGET_ENTRIES = 64
const MAX_BUDGET_TOKENS = 32_000

const DECISION_JSON = `jsonb_strip_nulls(to_jsonb(d)) AS body
  FROM (
    SELECT id, '1.0'::text AS schema_version, project_id, decision_key, version,
      statement, selected_option_id, options, scope, source_type, source_ref,
      created_by, valid_from, valid_until, supersedes_id, superseded_by,
      revoked_at, revoked_by, revocation_reason, created_at
    FROM managed_project_decision
  ) d`

export interface RetrieveProjectDecisionsInput {
  readonly project_id: string
  readonly query: string
  readonly decision_key?: string
  readonly kind?: DecisionRequest['kind']
  readonly action_category?: string
  readonly impact?: DecisionRequest['impact']
  readonly options?: DecisionRequest['options']
  readonly budget_entries?: number
  readonly budget_tokens?: number
}

export interface ProjectDecisionEntry {
  readonly decision_id: string
  readonly decision_key: string
  readonly decision_version: number
  readonly statement: string
  readonly selected_option_id: string
  readonly options: ProjectDecision['options']
  readonly scope: ProjectDecision['scope']
  readonly source_type: ProjectDecision['source_type']
  readonly source_ref: string
  readonly valid_from: string
  readonly valid_until?: string
  readonly applicable: boolean
  readonly match_reason: string
}

export interface ProjectDecisionRetrieval {
  readonly project_id: string
  readonly entries: readonly ProjectDecisionEntry[]
  readonly decision_ids: readonly string[]
  readonly referenced_decision_ids: readonly string[]
  readonly required_decision_ids: readonly string[]
  readonly auxiliary_decision_ids: readonly string[]
  readonly omitted_count: number
  readonly omitted_reasons: readonly string[]
  readonly has_conflict: boolean
  readonly conflicting_decision_ids: readonly string[]
  readonly escalation_reason: string | null
  readonly budget_entries: number
  readonly used_entries: number
  readonly budget_tokens: number
  readonly used_tokens: number
  readonly observed_at: string
}

export interface PromoteHumanAnswerInput {
  readonly request_id: string
  readonly revision: number
  readonly decision_key: string
  readonly actor: string
  readonly now: string
  readonly polarity?: 'select' | 'exclude'
  readonly excluded_option_id?: string
  readonly statement?: string
  readonly valid_from?: string
  readonly valid_until?: string
  readonly supersedes_id?: string
  readonly scope?: ProjectDecision['scope']
  readonly auto_fulfill_siblings?: boolean
}

export interface ProjectDecisionCitation {
  readonly resolution_id: string
  readonly request_id: string
  readonly request_revision: number
  readonly disposition: string
  readonly answer_option_id: string | null
  readonly answer: string | null
  readonly resolved_at: string
  readonly ticket_task_id: string | null
  readonly ticket_id: string | null
  readonly task_status: string | null
}

export interface ProjectDecisionChangeEntry {
  readonly seq: number
  readonly change_type: 'superseded' | 'revoked'
  readonly actor: string
  readonly reason: string | null
  readonly changed_at: string
}

export interface ProjectDecisionSourceTrace {
  readonly request_id: string | null
  readonly request_revision: number | null
  readonly question: string | null
  readonly action_category: string | null
  readonly ticket_task_id: string | null
  readonly ticket_id: string | null
  readonly answered_at: string | null
}

export interface ProjectDecisionDetailRecord {
  readonly decision: ProjectDecision
  readonly status: 'active' | 'revoked' | 'superseded' | 'expired'
  readonly polarity: 'select' | 'exclude'
  readonly target_option_text: string
  readonly source_trace: ProjectDecisionSourceTrace
  readonly citing_resolutions: readonly ProjectDecisionCitation[]
  readonly change_history: readonly ProjectDecisionChangeEntry[]
}

function validTs(value: string): boolean {
  return Number.isFinite(Date.parse(value))
}

function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}

function keelError(error: unknown): KeelError | null {
  return typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    typeof error.kind === 'string'
    ? (error as KeelError)
    : null
}

function wildcardMatch(pattern: string, target: string): boolean {
  if (pattern === '*') return true
  if (!pattern.endsWith('*')) return pattern === target
  return target.startsWith(pattern.slice(0, -1))
}

function scopeMatches(decision: ProjectDecision, input: RetrieveProjectDecisionsInput): boolean {
  const s = decision.scope
  if (
    input.kind !== undefined &&
    !s.decision_kinds.includes('*') &&
    !s.decision_kinds.includes(input.kind)
  )
    return false
  const actionCategory = input.action_category
  if (actionCategory !== undefined && !s.actions.some((a) => wildcardMatch(a, actionCategory)))
    return false
  if (input.impact !== undefined) {
    if (!s.environments.includes('*') && !s.environments.includes(input.impact.environment))
      return false
    if (!s.reversibilities.includes('*') && !s.reversibilities.includes(input.impact.reversibility))
      return false
    if (
      !input.impact.affected_resources.every((res) =>
        s.resource_selectors.some((sel) => wildcardMatch(sel, res)),
      )
    )
      return false
  }
  return true
}

function searchTerms(text: string): readonly string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[\s,.;:!?()[\]{}"'`/\\|<>]+/)
        .filter((t) => t.length >= 2),
    ),
  ]
}

function detectFallbackConflicts(decisions: readonly ProjectDecision[]): readonly string[] {
  const selectAnswers = new Map<string, ProjectDecision[]>()
  const excludedIds = new Map<string, ProjectDecision[]>()
  for (const d of decisions) {
    const opt = d.options.find((o) => o.id === d.selected_option_id)
    const sig = JSON.stringify([d.selected_option_id, opt?.text ?? ''])
    if ((d.scope.polarity ?? 'select') === 'exclude') {
      const list = excludedIds.get(d.selected_option_id) ?? []
      list.push(d)
      excludedIds.set(d.selected_option_id, list)
    } else {
      const list = selectAnswers.get(sig) ?? []
      list.push(d)
      selectAnswers.set(sig, list)
    }
  }
  const conflictIds = new Set<string>()
  if (selectAnswers.size > 1) {
    for (const group of selectAnswers.values()) {
      for (const d of group) conflictIds.add(d.id)
    }
  }
  for (const [sig, group] of selectAnswers.entries()) {
    const [optionId] = JSON.parse(sig) as [string, string]
    const excluded = excludedIds.get(optionId)
    if (excluded !== undefined && excluded.length > 0) {
      for (const d of group) conflictIds.add(d.id)
      for (const d of excluded) conflictIds.add(d.id)
    }
  }
  return [...conflictIds]
}

function buildEntry(
  d: ProjectDecision,
  applicable: boolean,
  exactKey: boolean,
  matched: number,
): ProjectDecisionEntry {
  return {
    decision_id: d.id,
    decision_key: d.decision_key,
    decision_version: d.version,
    statement: d.statement,
    selected_option_id: d.selected_option_id,
    options: d.options,
    scope: d.scope,
    source_type: d.source_type,
    source_ref: d.source_ref,
    valid_from: d.valid_from,
    ...(d.valid_until === undefined ? {} : { valid_until: d.valid_until }),
    applicable,
    match_reason: exactKey
      ? 'exact_key'
      : applicable
        ? `scope_match(terms=${matched})`
        : `keyword_match(terms=${matched})`,
  }
}

function scoreAndSelect(
  decisions: readonly ProjectDecision[],
  input: RetrieveProjectDecisionsInput,
  observedAt: string,
): ProjectDecisionRetrieval {
  const budgetEntries = input.budget_entries ?? DEFAULT_BUDGET_ENTRIES
  const budgetTokens = input.budget_tokens ?? DEFAULT_BUDGET_TOKENS
  const terms = searchTerms(input.query)
  const observedMs = Date.parse(observedAt)

  // 阶段 1：全量识别必须参与裁决的 owner_confirmed 决定，并在预算裁剪前完成冲突检测。
  const evaluated = decisions.map((d) => {
    const exactKey = input.decision_key !== undefined && d.decision_key === input.decision_key
    const applicable = scopeMatches(d, input)
    const haystack =
      `${d.decision_key} ${d.statement} ${d.scope.resource_selectors.join(' ')}`.toLowerCase()
    const matched = terms.filter((t) => haystack.includes(t)).length
    const entry = buildEntry(d, applicable, exactKey, matched)
    const tokens = Math.ceil(JSON.stringify(entry).length / 4)
    const required =
      d.source_type === 'owner_confirmed' &&
      (input.decision_key !== undefined ? exactKey && applicable : applicable)
    const score = (exactKey ? 1000 : 0) + (applicable ? 100 : 0) + matched * 10
    return {
      decision: d,
      entry,
      tokens,
      required,
      exactKey,
      applicable,
      matched,
      score,
      version: d.version,
      id: d.id,
    }
  })

  const requiredCandidates = evaluated
    .filter((c) => c.required)
    .sort((a, b) => b.score - a.score || b.version - a.version || a.id.localeCompare(b.id))

  let hasConflict = false
  let conflictingDecisionIds: readonly string[] = []
  if (
    input.options !== undefined &&
    input.decision_key !== undefined &&
    input.kind !== undefined &&
    input.action_category !== undefined &&
    input.impact !== undefined
  ) {
    const applicableEval = evaluateApplicableProjectDecisions(
      {
        schema_version: '1.0',
        id: '00000000-0000-4000-8000-000000000000',
        revision: 1,
        idempotency_key: 'query-eval',
        project_id: input.project_id,
        repo_id: input.project_id,
        decision_key: input.decision_key,
        kind: input.kind,
        question: input.query || input.decision_key,
        options: input.options,
        constraints: [],
        missing_information: [],
        impact: input.impact,
        action_category: input.action_category,
        input_digest: '0'.repeat(64),
        status: 'OPEN',
        created_at: observedAt,
      },
      decisions,
      Number.isFinite(observedMs) ? observedMs : 0,
    )
    if (applicableEval.status === 'conflict') {
      hasConflict = true
      conflictingDecisionIds = applicableEval.conflictingDecisionIds
    } else if (applicableEval.status === 'drifted') {
      hasConflict = true
      conflictingDecisionIds = applicableEval.driftedDecisionIds
    }
  } else {
    const fallbackConflicts = detectFallbackConflicts(requiredCandidates.map((c) => c.decision))
    if (fallbackConflicts.length > 0) {
      hasConflict = true
      conflictingDecisionIds = fallbackConflicts
    }
  }

  const requiredIds = requiredCandidates.map((c) => c.id)
  const requiredTokens = requiredCandidates.reduce((sum, c) => sum + c.tokens, 0)
  if (requiredCandidates.length > budgetEntries || requiredTokens > budgetTokens) {
    return {
      project_id: input.project_id,
      entries: [],
      decision_ids: [],
      referenced_decision_ids: [],
      required_decision_ids: requiredIds,
      auxiliary_decision_ids: [],
      omitted_count: evaluated.length,
      omitted_reasons: [
        `required_rules_exceed_budget:${requiredCandidates.length}/${budgetEntries},tokens:${requiredTokens}/${budgetTokens}`,
      ],
      has_conflict: hasConflict,
      conflicting_decision_ids: conflictingDecisionIds,
      escalation_reason: `关键项目规则超出预算（需要 ${requiredCandidates.length} 条 / ${requiredTokens} tokens，上限 ${budgetEntries} 条 / ${budgetTokens} tokens）`,
      budget_entries: budgetEntries,
      used_entries: 0,
      budget_tokens: budgetTokens,
      used_tokens: 0,
      observed_at: observedAt,
    }
  }

  // 阶段 2：必要规则不受无关偏好数量干扰，同键但作用域不匹配（如跨环境/跨资源）不混入，剩余预算确定性装填辅助背景。
  const auxiliaryPool = evaluated
    .filter(
      (c) =>
        !c.required &&
        !(c.exactKey && !c.applicable) &&
        (c.matched > 0 ||
          (terms.length === 0 && c.applicable) ||
          evaluated.length <= budgetEntries),
    )
    .sort((a, b) => b.score - a.score || b.version - a.version || a.id.localeCompare(b.id))

  const selectedAuxiliary: typeof auxiliaryPool = []
  const omittedReasons: string[] = []
  let usedEntries = requiredCandidates.length
  let usedTokens = requiredTokens
  let omittedCount = 0

  for (const cand of auxiliaryPool) {
    if (usedEntries >= budgetEntries) {
      omittedCount += 1
      omittedReasons.push(`${cand.id}:entry_budget_reached`)
      continue
    }
    if (usedTokens + cand.tokens > budgetTokens) {
      omittedCount += 1
      omittedReasons.push(`${cand.id}:token_budget_reached`)
      continue
    }
    selectedAuxiliary.push(cand)
    usedEntries += 1
    usedTokens += cand.tokens
  }
  const excludedUnmatchedCount = evaluated.length - requiredCandidates.length - auxiliaryPool.length
  if (excludedUnmatchedCount > 0) {
    omittedCount += excludedUnmatchedCount
    omittedReasons.push(`unmatched_auxiliary:${excludedUnmatchedCount}`)
  }

  const combined = [...requiredCandidates, ...selectedAuxiliary]
  const entries = combined.map((c) => c.entry)
  const decisionIds = entries.map((e) => e.decision_id)
  return {
    project_id: input.project_id,
    entries,
    decision_ids: decisionIds,
    referenced_decision_ids: decisionIds,
    required_decision_ids: requiredIds,
    auxiliary_decision_ids: selectedAuxiliary.map((c) => c.id),
    omitted_count: omittedCount,
    omitted_reasons: omittedReasons,
    has_conflict: hasConflict,
    conflicting_decision_ids: conflictingDecisionIds,
    escalation_reason: null,
    budget_entries: budgetEntries,
    used_entries: entries.length,
    budget_tokens: budgetTokens,
    used_tokens: usedTokens,
    observed_at: observedAt,
  }
}

export async function retrieveActiveProjectDecisionsInTx(
  c: PoolClient,
  input: RetrieveProjectDecisionsInput,
  now = new Date().toISOString(),
): Promise<Result<ProjectDecisionRetrieval>> {
  if (!UUID.test(input.project_id))
    return err(makeError('SCHEMA_VIOLATION', 'project_id 必须是 UUID'))
  if (!validTs(now)) return err(makeError('SCHEMA_VIOLATION', '检索时间非法'))
  if (
    input.budget_entries !== undefined &&
    (!Number.isInteger(input.budget_entries) ||
      input.budget_entries < 1 ||
      input.budget_entries > MAX_BUDGET_ENTRIES)
  ) {
    return err(makeError('SCHEMA_VIOLATION', `budget_entries 必须为 1..${MAX_BUDGET_ENTRIES}`))
  }
  if (
    input.budget_tokens !== undefined &&
    (!Number.isInteger(input.budget_tokens) ||
      input.budget_tokens < 1 ||
      input.budget_tokens > MAX_BUDGET_TOKENS)
  ) {
    return err(makeError('SCHEMA_VIOLATION', `budget_tokens 必须为 1..${MAX_BUDGET_TOKENS}`))
  }
  const rows = await c.query<{ body: ProjectDecision }>(
    `SELECT ${DECISION_JSON}
     WHERE d.project_id=$1 AND d.revoked_at IS NULL AND d.superseded_by IS NULL
       AND d.valid_from <= $2 AND (d.valid_until IS NULL OR d.valid_until > $2)
     ORDER BY d.decision_key, d.version DESC, d.id`,
    [input.project_id, now],
  )
  return ok(
    scoreAndSelect(
      rows.rows.map((r) => r.body),
      input,
      now,
    ),
  )
}

export async function retrieveActiveProjectDecisions(
  input: RetrieveProjectDecisionsInput,
): Promise<Result<ProjectDecisionRetrieval>> {
  return asRole('keel_control', (c) => retrieveActiveProjectDecisionsInTx(c, input))
}

const SOURCE_REF_RESOLUTION_RE =
  /^managed-decision-resolution:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):(\d+)$/

/**
 * 只读查询项目决定完整台账：包含生效状态、正反极性（select/exclude）、
 * 来源工单/原话追溯、引用该决定的后续决议列表以及替代/撤销审计记录（兼容历史无 source_ref 关联记录）。
 */
export async function queryProjectDecisionDetails(
  projectId: string,
  options?: { readonly includeInactive?: boolean; readonly now?: string },
): Promise<Result<readonly ProjectDecisionDetailRecord[]>> {
  if (!UUID.test(projectId)) {
    return err(makeError('SCHEMA_VIOLATION', 'project_id 必须是 UUID'))
  }
  const nowIso = options?.now ?? new Date().toISOString()
  if (!validTs(nowIso)) {
    return err(makeError('SCHEMA_VIOLATION', '查询时间非法'))
  }
  const nowMs = Date.parse(nowIso)
  const includeInactive = options?.includeInactive ?? true

  return asRole('keel_control', async (c) => {
    const decisionRows = await c.query<{ body: ProjectDecision }>(
      `SELECT ${DECISION_JSON}
       WHERE d.project_id=$1
       ORDER BY d.created_at DESC, d.version DESC, d.id ASC`,
      [projectId],
    )
    const decisions = decisionRows.rows.map((r) => r.body)
    if (decisions.length === 0) return ok([])

    const decisionIds = decisions.map((d) => d.id)
    const sourceRefs: Array<{
      readonly decisionId: string
      readonly requestId: string
      readonly revision: number
    }> = []
    for (const d of decisions) {
      const m = SOURCE_REF_RESOLUTION_RE.exec(d.source_ref)
      if (m?.[1] !== undefined && m[2] !== undefined) {
        sourceRefs.push({ decisionId: d.id, requestId: m[1], revision: Number(m[2]) })
      }
    }

    const sourceMap = new Map<string, ProjectDecisionSourceTrace>()
    if (sourceRefs.length > 0) {
      const reqIds = [...new Set(sourceRefs.map((s) => s.requestId))]
      const srcRows = await c.query<{
        req_id: string
        rev: number
        question: string
        action_category: string
        task_id: string | null
        ticket_id: string | null
        resolved_at: string | null
      }>(
        `SELECT r.id::text AS req_id, r.revision AS rev, r.question, r.action_category,
                t.id::text AS task_id, t.ticket_id, res.resolved_at::text AS resolved_at
         FROM managed_decision_request r
         LEFT JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
         LEFT JOIN managed_decision_resolution res
           ON res.request_id = r.id AND res.request_revision = r.revision
         WHERE r.id = ANY($1::uuid[])`,
        [reqIds],
      )
      for (const s of sourceRefs) {
        const matched = srcRows.rows.find(
          (row) => row.req_id === s.requestId && row.rev === s.revision,
        )
        sourceMap.set(s.decisionId, {
          request_id: s.requestId,
          request_revision: s.revision,
          question: matched?.question ?? null,
          action_category: matched?.action_category ?? null,
          ticket_task_id: matched?.task_id ?? null,
          ticket_id: matched?.ticket_id ?? null,
          answered_at: matched?.resolved_at ?? null,
        })
      }
    }

    const changeRows = await c.query<{
      entity_id: string
      seq: string | number
      change_type: 'superseded' | 'revoked'
      actor: string
      reason: string | null
      changed_at: string
    }>(
      `SELECT entity_id::text AS entity_id, seq, change_type, actor, reason, changed_at::text AS changed_at
       FROM managed_decision_change
       WHERE entity_type='project_decision' AND entity_id = ANY($1::uuid[])
       ORDER BY seq ASC`,
      [decisionIds],
    )
    const changeMap = new Map<string, ProjectDecisionChangeEntry[]>()
    for (const ch of changeRows.rows) {
      const list = changeMap.get(ch.entity_id) ?? []
      list.push({
        seq: Number(ch.seq),
        change_type: ch.change_type,
        actor: ch.actor,
        reason: ch.reason,
        changed_at: ch.changed_at,
      })
      changeMap.set(ch.entity_id, list)
    }

    const citationRows = await c.query<{
      resolution_id: string
      request_id: string
      request_revision: number
      disposition: string
      answer_option_id: string | null
      answer: string | null
      resolved_at: string
      ticket_task_id: string | null
      ticket_id: string | null
      task_status: string | null
      authority_refs: unknown
    }>(
      `SELECT res.id::text AS resolution_id,
              res.request_id::text AS request_id,
              res.request_revision,
              res.disposition,
              res.answer_option_id,
              res.answer,
              res.resolved_at::text AS resolved_at,
              t.id::text AS ticket_task_id,
              t.ticket_id,
              t.status AS task_status,
              res.authority_refs
       FROM managed_decision_resolution res
       JOIN managed_decision_request req
         ON req.id = res.request_id AND req.revision = res.request_revision
       LEFT JOIN managed_ticket_task t ON t.id = req.managed_ticket_task_id
       WHERE req.project_id=$1
         AND jsonb_array_length(res.authority_refs) > 0
       ORDER BY res.resolved_at DESC, res.request_revision DESC`,
      [projectId],
    )
    const citationMap = new Map<string, ProjectDecisionCitation[]>()
    for (const row of citationRows.rows) {
      if (!Array.isArray(row.authority_refs)) continue
      const citedIds = new Set<string>()
      for (const ref of row.authority_refs) {
        if (
          typeof ref === 'object' &&
          ref !== null &&
          (ref as { kind?: unknown }).kind === 'project_decision' &&
          typeof (ref as { id?: unknown }).id === 'string'
        ) {
          citedIds.add((ref as { id: string }).id)
        }
      }
      for (const id of citedIds) {
        const list = citationMap.get(id) ?? []
        list.push({
          resolution_id: row.resolution_id,
          request_id: row.request_id,
          request_revision: row.request_revision,
          disposition: row.disposition,
          answer_option_id: row.answer_option_id,
          answer: row.answer,
          resolved_at: row.resolved_at,
          ticket_task_id: row.ticket_task_id,
          ticket_id: row.ticket_id,
          task_status: row.task_status,
        })
        citationMap.set(id, list)
      }
    }

    const details: ProjectDecisionDetailRecord[] = []
    for (const d of decisions) {
      const validFromMs = Date.parse(d.valid_from)
      const validUntilMs =
        d.valid_until === undefined ? Number.POSITIVE_INFINITY : Date.parse(d.valid_until)
      const status: ProjectDecisionDetailRecord['status'] =
        d.revoked_at !== undefined
          ? 'revoked'
          : d.superseded_by !== undefined
            ? 'superseded'
            : (Number.isFinite(validFromMs) && validFromMs > nowMs) ||
                (Number.isFinite(validUntilMs) && nowMs >= validUntilMs)
              ? 'expired'
              : 'active'
      if (!includeInactive && status !== 'active') continue
      const opt = d.options.find((o) => o.id === d.selected_option_id)
      details.push({
        decision: d,
        status,
        polarity: d.scope.polarity ?? 'select',
        target_option_text: opt?.text ?? d.selected_option_id,
        source_trace: sourceMap.get(d.id) ?? {
          request_id: null,
          request_revision: null,
          question: null,
          action_category: null,
          ticket_task_id: null,
          ticket_id: null,
          answered_at: null,
        },
        citing_resolutions: citationMap.get(d.id) ?? [],
        change_history: changeMap.get(d.id) ?? [],
      })
    }
    return ok(details)
  })
}

export async function promoteHumanAnswerToProjectRule(
  input: PromoteHumanAnswerInput,
): Promise<Result<ProjectDecision>> {
  if (!UUID.test(input.request_id))
    return err(makeError('SCHEMA_VIOLATION', 'request_id 必须是 UUID'))
  if (!Number.isSafeInteger(input.revision) || input.revision < 1)
    return err(makeError('SCHEMA_VIOLATION', 'revision 必须是正整数'))
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(input.decision_key))
    return err(makeError('SCHEMA_VIOLATION', 'decision_key 非法'))
  if (!input.actor.trim() || input.actor.length > 200 || !validTs(input.now))
    return err(makeError('SCHEMA_VIOLATION', 'actor 和时间必须有效'))
  try {
    const result = await asRole<Result<ProjectDecision>>('keel_control', async (c) => {
      const request = await getDecisionRequest(input.request_id, input.revision, c)
      if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
      return promoteHumanResolutionInTx(c, {
        request,
        decisionKey: input.decision_key,
        actor: input.actor,
        now: input.now,
        ...(input.polarity === undefined ? {} : { polarity: input.polarity }),
        ...(input.excluded_option_id === undefined
          ? {}
          : { excludedOptionId: input.excluded_option_id }),
        ...(input.statement === undefined ? {} : { statement: input.statement }),
        ...(input.valid_from === undefined ? {} : { validFrom: input.valid_from }),
        ...(input.valid_until === undefined ? {} : { validUntil: input.valid_until }),
        ...(input.supersedes_id === undefined ? {} : { supersedesId: input.supersedes_id }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
      })
    })
    if (result.ok && input.auto_fulfill_siblings === true) {
      await autoFulfillWaitingSiblingDecisions(
        result.value.project_id,
        result.value.decision_key,
        input.now,
      )
    }
    return result
  } catch (error) {
    const known = keelError(error)
    if (known !== null) return err(known)
    const code = pgCode(error)
    if (code === '23505' || code === '40001' || code === 'P0001')
      return err(makeError('CONFLICT', '项目规则提升发生版本冲突'))
    throw error
  }
}
