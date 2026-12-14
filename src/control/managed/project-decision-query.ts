/**
 * 项目决定（managed_project_decision）直接检索与人工答案规则提升。
 *
 * 替代 JT-05 四表物化摘要状态机（ADR-0022）：直接查询权威原表，
 * 保证强一致、零陈旧窗口与可确定性重放。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  ProjectDecision,
} from '../../generated/managed.js'
import { evaluateApplicableProjectDecisions } from './decision-applicability.js'
import { validateProjectDecision } from './decision-protocol.js'
import { getDecisionRequest, recordProjectDecisionInTx } from './decision-store.js'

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
  readonly statement?: string
  readonly valid_from?: string
  readonly valid_until?: string
  readonly supersedes_id?: string
  readonly scope?: ProjectDecision['scope']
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
    return await asRole('keel_control', async (c) => {
      const request = await getDecisionRequest(input.request_id, input.revision, c)
      if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
      if (request.status !== 'RESOLVED')
        return err(makeError('CONFLICT', '只有已结束的请求可以提升为项目规则'))
      const row = await c.query<{
        disposition: DecisionResolution['disposition']
        actor: unknown
        answer_option_id: string | null
        answer: string | null
      }>(
        `SELECT disposition, actor, answer_option_id, answer FROM managed_decision_resolution WHERE request_id=$1 AND request_revision=$2`,
        [input.request_id, input.revision],
      )
      const res = row.rows[0]
      if (res === undefined) return err(makeError('NOT_FOUND', '找不到该请求的决议'))
      const actorObj =
        typeof res.actor === 'object' && res.actor !== null
          ? (res.actor as { type?: unknown; authenticated_id?: unknown })
          : null
      if (
        res.disposition !== 'human_confirmed' ||
        actorObj?.type !== 'human' ||
        typeof actorObj.authenticated_id !== 'string' ||
        actorObj.authenticated_id.trim() === '' ||
        res.answer_option_id === null ||
        res.answer === null
      ) {
        return err(makeError('PERMISSION_DENIED', '只有真实人工确认的答案才能提升为项目规则'))
      }
      const sourceRef = `managed-decision-resolution:${input.request_id}:${input.revision}`
      const existing = await c.query<{ body: ProjectDecision }>(
        `SELECT ${DECISION_JSON} WHERE d.project_id=$1 AND d.source_ref=$2 ORDER BY d.version DESC LIMIT 1`,
        [request.project_id, sourceRef],
      )
      if (existing.rows[0] !== undefined) {
        if (existing.rows[0].body.decision_key !== input.decision_key)
          return err(makeError('CONFLICT', '该人工答案已提升为另一个 decision_key'))
        return ok(existing.rows[0].body)
      }
      const versionRow = await c.query<{ version: number }>(
        `SELECT COALESCE(MAX(version),0)+1 AS version FROM managed_project_decision WHERE project_id=$1 AND decision_key=$2`,
        [request.project_id, input.decision_key],
      )
      const validFrom = input.valid_from ?? input.now
      if (!validTs(validFrom)) return err(makeError('SCHEMA_VIOLATION', 'valid_from 非法'))
      if (input.valid_until !== undefined && !validTs(input.valid_until))
        return err(makeError('SCHEMA_VIOLATION', 'valid_until 非法'))
      const statement = input.statement?.trim() || res.answer
      if (statement.length > 16000)
        return err(makeError('SCHEMA_VIOLATION', '项目规则 statement 不能超过 16000 字符'))
      const decision: ProjectDecision = {
        schema_version: '1.0',
        id: randomUUID(),
        project_id: request.project_id,
        decision_key: input.decision_key,
        version: versionRow.rows[0]?.version ?? 1,
        statement,
        selected_option_id: res.answer_option_id,
        options: request.options as unknown as ProjectDecision['options'],
        scope:
          input.scope ??
          ({
            decision_kinds: [request.kind],
            actions: [request.action_category],
            resource_selectors: [...request.impact.affected_resources],
            environments: [request.impact.environment],
            reversibilities: [request.impact.reversibility],
          } as ProjectDecision['scope']),
        source_type: 'owner_confirmed',
        source_ref: sourceRef,
        created_by: input.actor.trim(),
        valid_from: validFrom,
        ...(input.valid_until === undefined ? {} : { valid_until: input.valid_until }),
        ...(input.supersedes_id === undefined ? {} : { supersedes_id: input.supersedes_id }),
        created_at: input.now,
      }
      const checked = validateProjectDecision(decision)
      if (!checked.ok) return checked
      if (!decision.options.some((o) => o.id === decision.selected_option_id))
        return err(makeError('SCHEMA_VIOLATION', '人工答案不在请求选项内'))
      await recordProjectDecisionInTx(c, decision)
      return ok(decision)
    })
  } catch (error) {
    const known = keelError(error)
    if (known !== null) return err(known)
    const code = pgCode(error)
    if (code === '23505' || code === '40001' || code === 'P0001')
      return err(makeError('CONFLICT', '项目规则提升发生版本冲突'))
    throw error
  }
}
