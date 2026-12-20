import { asRole } from '../../fact/db.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  ownerRecommendedChoiceLabel,
  ownerRecoveryChoiceCopy,
} from '../../shared/rescue-causality-labels.js'
import type { QueueQueryFn } from '../intake-visibility.js'
import {
  type OwnerRecommendationSource,
  resolveValidatedRecommendedOption,
  type ValidatedOptionRecommendation,
} from './decision-applicability.js'
import {
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
  projectLegacySupervisoryOwnerOptions,
} from './supervisor-handoff.js'

export type { OwnerRecommendationSource, ValidatedOptionRecommendation }
export { resolveValidatedRecommendedOption }

export type OwnerRecommendationStatus = 'none' | 'consensus' | 'partial' | 'divergent'

export interface OwnerRecommendationOpinion {
  readonly option_id: string
  readonly option_text: string
  readonly task_ids: readonly string[]
  readonly request_ids: readonly string[]
  readonly rationales: readonly string[]
  readonly summary: string
}

export interface OwnerDecisionRecommendation {
  readonly status: OwnerRecommendationStatus
  /** 仅当全部成员一致推荐同一有效选项（status === 'consensus'）时非空；无建议、部分覆盖或分歧时均为 null */
  readonly option_id: string | null
  readonly option_text: string | null
  readonly summary: string
  readonly opinions: readonly OwnerRecommendationOpinion[]
  readonly unrecommended_task_ids: readonly string[]
}

export interface StructuredOwnerDecisionCard {
  /** 同仓库同根因聚合去重键 */
  readonly dedup_key: string
  readonly repo_id: string
  readonly root_cause_fingerprint: string
  readonly root_cause: {
    readonly reasons: readonly string[]
    readonly matched_files: readonly string[]
    readonly matched_rules?: readonly string[]
  } | null
  readonly primary_request_id: string
  readonly primary_revision: number
  readonly decision_key: string
  readonly action_category: string
  /** 事实：发生了什么 */
  readonly fact: string
  /** 影响：涉及环境、可逆性与受影响资源 */
  readonly impact: {
    readonly environment: string
    readonly reversibility: string
    readonly affected_resources: readonly string[]
  }
  /** 可选决定 */
  readonly options: ReadonlyArray<{ readonly id: string; readonly text: string }>
  /** 建议与分歧摘要（仅在全体成员一致且选项有效时给出 option_id，绝不回退首项） */
  readonly recommendation: OwnerDecisionRecommendation
  /** 为什么 AI 不能代决 */
  readonly why_ai_cannot_proceed: string
  /** 合并的受影响任务列表（避免同根因重复打扰） */
  readonly affected_tasks: ReadonlyArray<{
    readonly task_id: string
    readonly ticket_id: string
    readonly ticket_title: string
    readonly task_status: string
    readonly request_id: string
    readonly request_revision: number
    readonly decision_key: string
    readonly created_at: string
    readonly question: string
    readonly pr_number: number | null
    readonly pr_url: string | null
    readonly head_sha: string | null
    readonly recommended_option_id: string | null
    readonly recommended_option_text: string | null
    readonly recommendation_source: OwnerRecommendationSource | null
    readonly recommendation_rationale: string | null
    readonly why_ai_cannot_proceed: string
  }>
  readonly suppressed_duplicate_count: number
  readonly created_at: string
}

export interface FyiAutonomousTelemetryItem {
  readonly task_id: string
  readonly event_type: string
  readonly summary: string
  readonly occurred_at: string
}

export interface OwnerAttentionProjection {
  readonly needs_owner: readonly StructuredOwnerDecisionCard[]
  readonly fyi_telemetry: readonly FyiAutonomousTelemetryItem[]
}

type OwnerRequest = Pick<
  DecisionRequest,
  | 'id'
  | 'revision'
  | 'repo_id'
  | 'decision_key'
  | 'kind'
  | 'question'
  | 'options'
  | 'constraints'
  | 'missing_information'
  | 'impact'
  | 'action_category'
  | 'created_at'
> & {
  readonly suggested_option_id?: string | null
  readonly input_digest?: string
}

export interface RawOwnerEscalationInput {
  readonly request: OwnerRequest
  readonly downgrade?: Record<string, unknown> | null
  readonly taskId: string
  readonly ticketId: string
  readonly ticketTitle: string
  readonly taskStatus?: string
  readonly operatorSummary?: string | null
  readonly recommendedOptionId?: string | null
  readonly recommendationSource?: OwnerRecommendationSource | null
  readonly proposalRecommendation?: string | null
  readonly proposalRationale?: string | null
  readonly proposalInputDigest?: string | null
  readonly whyAiCannotProceed?: string | null
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === 'string' && s.trim() !== '')
}

function projectEscalation(item: RawOwnerEscalationInput) {
  const { request, downgrade } = item
  const bound =
    downgrade?.decision_request_id === request.id &&
    downgrade.decision_request_revision === request.revision
  const rootCause =
    bound &&
    stringList(downgrade.reasons) &&
    downgrade.reasons.length > 0 &&
    stringList(downgrade.matched_files)
      ? {
          reasons: [...new Set(downgrade.reasons)].sort(),
          matched_files: [...new Set(downgrade.matched_files)].sort(),
          ...(stringList(downgrade.matched_rules)
            ? { matched_rules: [...new Set(downgrade.matched_rules)].sort() }
            : {}),
        }
      : null
  const sanitizedLegacy = isInternalSupervisoryMenuOptions(request.options)
    ? buildCleanOwnerEscalationSpec({
        currentActionCategory: request.action_category,
        currentQuestion: request.question,
        ...(item.operatorSummary === undefined ? {} : { operatorSummary: item.operatorSummary }),
        ...(item.whyAiCannotProceed === undefined ? {} : { rationale: item.whyAiCannotProceed }),
      })
    : null
  const projectedOptions: OwnerRequest['options'] =
    sanitizedLegacy !== null
      ? projectLegacySupervisoryOwnerOptions(request.options, sanitizedLegacy)
      : request.options
  const projectedQuestion = sanitizedLegacy?.question ?? request.question
  const projectedActionCategory = sanitizedLegacy?.actionCategory ?? request.action_category
  const cause =
    rootCause ??
    (request.action_category.startsWith('merge_pr.')
      ? { request_id: request.id, revision: request.revision }
      : { decision_key: request.decision_key, question: projectedQuestion })
  const fingerprint = sha256CanonicalJson({
    cause,
    category: sanitizedLegacy?.actionCategory ?? request.action_category,
    kind: request.kind,
    options: projectedOptions,
    constraints: request.constraints,
    missing_information: request.missing_information,
    impact: {
      ...request.impact,
      affected_resources: (request.impact.affected_resources ?? [])
        .filter((resource) => rootCause === null || !resource.startsWith('branch:'))
        .toSorted(),
    },
  })
  const memberRecommendation = resolveValidatedRecommendedOption({
    sanitizedLegacy: sanitizedLegacy !== null,
    options: projectedOptions,
    requestInputDigest: request.input_digest,
    requestSuggestedOptionId: request.suggested_option_id,
    proposalRecommendation: item.proposalRecommendation,
    proposalOptionId: item.recommendedOptionId,
    proposalRationale: item.proposalRationale,
    proposalInputDigest: item.proposalInputDigest,
    fallbackSummary: item.operatorSummary,
  })
  const memberSource: OwnerRecommendationSource | null = memberRecommendation?.source ?? null
  const memberWhy = inferWhyAiCannotProceed(item)
  return {
    item: {
      ...item,
      request: {
        ...request,
        question: projectedQuestion,
        options: projectedOptions,
        action_category: sanitizedLegacy?.actionCategory ?? request.action_category,
      },
    },
    rootCause,
    fingerprint,
    dedupKey: `${request.repo_id}:${fingerprint}`,
    member: {
      task_id: item.taskId,
      ticket_id: item.ticketId,
      ticket_title: item.ticketTitle,
      task_status: item.taskStatus ?? 'WAITING_HUMAN',
      request_id: request.id,
      request_revision: request.revision,
      decision_key: request.decision_key,
      created_at: request.created_at,
      question: projectedQuestion,
      pr_number: bound && typeof downgrade.pr_number === 'number' ? downgrade.pr_number : null,
      pr_url:
        bound && typeof downgrade.pr_url === 'string' && /^https?:\/\//i.test(downgrade.pr_url)
          ? downgrade.pr_url
          : null,
      head_sha: bound && typeof downgrade.head_sha === 'string' ? downgrade.head_sha : null,
      recommended_option_id: memberRecommendation?.option_id ?? null,
      recommended_option_text: ownerRecommendedChoiceLabel(
        projectedActionCategory,
        projectedOptions,
        memberRecommendation,
      ),
      recommendation_source: memberSource,
      recommendation_rationale: memberRecommendation?.rationale ?? null,
      why_ai_cannot_proceed: memberWhy,
    },
  }
}

function inferWhyAiCannotProceed(item: RawOwnerEscalationInput): string {
  if (
    item.whyAiCannotProceed !== undefined &&
    item.whyAiCannotProceed !== null &&
    item.whyAiCannotProceed.trim() !== ''
  ) {
    return item.whyAiCannotProceed.trim()
  }
  if (item.request.action_category.includes('redline')) {
    return '命中仓库红线或受保护路径，未经仓库所有者显式批准禁止自动越权合并或修改。'
  }
  if (item.request.action_category.includes('scope')) {
    return '变更超出当前工作流或委托策略授权的 scope_paths 边界，需维护者确认范围扩展。'
  }
  if (item.request.impact.reversibility === 'irreversible') {
    return '动作具有不可逆外部副作用，超出可逆自主委托权限边界。'
  }
  return '缺少覆盖当前问题范围的有效 ProjectDecision 或 DelegationPolicy 授权，需人工裁决。'
}

function aggregateGroupRecommendation(
  members: ReadonlyArray<ReturnType<typeof projectEscalation>['member']>,
): OwnerDecisionRecommendation {
  const byOption = new Map<
    string,
    {
      readonly optionId: string
      readonly optionText: string
      readonly taskIds: Set<string>
      readonly requestIds: Set<string>
      readonly rationales: Set<string>
    }
  >()
  const unrecommendedTaskIds: string[] = []

  for (const m of members) {
    if (m.recommended_option_id === null || m.recommended_option_text === null) {
      unrecommendedTaskIds.push(m.task_id)
      continue
    }
    const bucket = byOption.get(m.recommended_option_id) ?? {
      optionId: m.recommended_option_id,
      optionText: m.recommended_option_text,
      taskIds: new Set<string>(),
      requestIds: new Set<string>(),
      rationales: new Set<string>(),
    }
    bucket.taskIds.add(m.task_id)
    bucket.requestIds.add(`${m.request_id}@${m.request_revision}`)
    if (m.recommendation_rationale !== null && m.recommendation_rationale.trim() !== '') {
      bucket.rationales.add(m.recommendation_rationale.trim())
    }
    byOption.set(m.recommended_option_id, bucket)
  }

  const opinions: OwnerRecommendationOpinion[] = [...byOption.values()]
    .sort(
      (a, b) => a.optionId.localeCompare(b.optionId) || a.optionText.localeCompare(b.optionText),
    )
    .map((bucket) => {
      const taskIds = [...bucket.taskIds].sort()
      const requestIds = [...bucket.requestIds].sort()
      const rationales = [...bucket.rationales].sort()
      const rationaleSuffix = rationales.length > 0 ? `（依据：${rationales.join('；')}）` : ''
      return {
        option_id: bucket.optionId,
        option_text: bucket.optionText,
        task_ids: taskIds,
        request_ids: requestIds,
        rationales,
        summary: `[${bucket.optionId}] ${bucket.optionText}（${taskIds.length} 项）${rationaleSuffix}`,
      }
    })

  const sortedUnrecommended = [...new Set(unrecommendedTaskIds)].sort()

  if (opinions.length === 0) {
    return {
      status: 'none',
      option_id: null,
      option_text: null,
      summary: '暂无建议，请根据项目目标选择处置项',
      opinions: [],
      unrecommended_task_ids: sortedUnrecommended,
    }
  }
  const [only] = opinions
  if (opinions.length === 1 && only !== undefined && sortedUnrecommended.length === 0) {
    return {
      status: 'consensus',
      option_id: only.option_id,
      option_text: only.option_text,
      summary: `建议优先评估选项 [${only.option_id}]：${only.option_text}`,
      opinions,
      unrecommended_task_ids: [],
    }
  }
  if (opinions.length === 1 && only !== undefined) {
    return {
      status: 'partial',
      option_id: null,
      option_text: null,
      summary: `仅部分请求（${only.task_ids.length}/${members.length}）建议选项 [${only.option_id}]：${only.option_text}；其余 ${sortedUnrecommended.length} 项暂无建议`,
      opinions,
      unrecommended_task_ids: sortedUnrecommended,
    }
  }
  return {
    status: 'divergent',
    option_id: null,
    option_text: null,
    summary: `存在建议分歧：${opinions.map((op) => `[${op.option_id}] ${op.option_text}（${op.task_ids.length} 项）`).join(' vs ')}，请结合各自依据裁决`,
    opinions,
    unrecommended_task_ids: sortedUnrecommended,
  }
}

/**
 * 纯函数聚合：把同一 `(repo_id, root_cause_fingerprint)` 的 `WAITING_HUMAN` 请求去重合并为单张 `NEEDS_OWNER` 决策卡，
 * 避免同根因多任务并发失败时重复刷屏通知。
 */
export function deduplicateOwnerDecisionCards(
  items: readonly RawOwnerEscalationInput[],
): readonly StructuredOwnerDecisionCard[] {
  const sorted = items
    .map(projectEscalation)
    .sort(
      (a, b) =>
        a.item.request.created_at.localeCompare(b.item.request.created_at) ||
        a.item.request.id.localeCompare(b.item.request.id),
    )
  const cards: StructuredOwnerDecisionCard[] = []
  const groups = new Map<string, typeof sorted>()
  for (const entry of sorted) {
    const members = groups.get(entry.dedupKey)
    if (members) members.push(entry)
    else groups.set(entry.dedupKey, [entry])
  }
  for (const [dedupKey, members] of groups) {
    const first = members[0]
    if (!first) continue
    const primary = first.item
    const allResources = [
      ...new Set(members.flatMap((m) => m.item.request.impact.affected_resources)),
    ]
      .sort()
      .slice(0, 16)
    const memberRecords = members.map((m) => m.member)
    const recommendation = aggregateGroupRecommendation(memberRecords)
    const combinedWhy = [...new Set(memberRecords.map((m) => m.why_ai_cannot_proceed))]
      .sort()
      .join('；')
    const factText =
      primary.operatorSummary !== undefined &&
      primary.operatorSummary !== null &&
      primary.operatorSummary.trim() !== ''
        ? primary.operatorSummary.trim()
        : primary.request.question
    cards.push({
      dedup_key: dedupKey,
      repo_id: primary.request.repo_id,
      root_cause_fingerprint: first.fingerprint,
      root_cause: first.rootCause,
      primary_request_id: primary.request.id,
      primary_revision: primary.request.revision,
      decision_key: primary.request.decision_key,
      action_category: primary.request.action_category,
      fact: factText,
      impact: {
        environment: primary.request.impact.environment,
        reversibility: primary.request.impact.reversibility,
        affected_resources: allResources,
      },
      options: primary.request.options.map((o) => {
        const copy = ownerRecoveryChoiceCopy(
          primary.request.action_category,
          o.text,
          o.control_effect,
          'reference-only', // 卡片选项文本仍用于精确匹配；交互层单独呈现控制效果。
        )
        return { id: o.id, text: copy ? `${copy.label}。${copy.consequence}` : o.text }
      }),
      recommendation,
      why_ai_cannot_proceed: combinedWhy,
      affected_tasks: memberRecords,
      suppressed_duplicate_count: Math.max(0, members.length - 1),
      created_at: primary.request.created_at,
    })
  }
  return cards
}

export async function queryOwnerDecisionCards(
  query: QueueQueryFn,
  repoId: string | null = null,
): Promise<readonly StructuredOwnerDecisionCard[]> {
  const rows = await query(
    `SELECT to_jsonb(r) AS request, t.id AS task_id, t.ticket_id, t.ticket_title, t.status AS task_status,
            CASE r.action_category
              WHEN 'merge_pr.redline' THEN t.handoff->'redline_downgrade'
              WHEN 'merge_pr.elevated_review' THEN t.handoff->'elevated_review_downgrade'
              WHEN 'merge_pr.commit_policy' THEN t.handoff->'commit_policy_downgrade'
              WHEN 'merge_pr.review_rework_limit' THEN t.handoff->'pr_review_limit_downgrade'
            END AS downgrade,
            res.rationale, prop.payload->>'operator_summary' AS operator_summary,
            COALESCE(prop.payload->>'answer_option_id', prop.payload->>'recommended_option_id') AS answer_option_id,
            prop.payload->>'recommendation' AS proposal_recommendation,
            prop.payload->>'rationale' AS proposal_rationale,
            prop.input_digest AS proposal_input_digest
     FROM managed_decision_request r
     JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
       AND t.pending_decision_id = r.id AND t.pending_decision_revision = r.revision
     LEFT JOIN managed_decision_resolution res ON res.request_id = r.id AND res.request_revision = r.revision
     LEFT JOIN LATERAL (
       SELECT payload, input_digest FROM managed_tianwen_proposal tp
       WHERE tp.request_id = r.id AND tp.request_revision = r.revision
         AND tp.input_digest = r.input_digest AND tp.payload->>'input_digest' = r.input_digest
       ORDER BY tp.created_at DESC LIMIT 1
     ) prop ON true
     WHERE r.status = 'WAITING_HUMAN' AND t.status = 'WAITING_HUMAN'
       AND ($1::uuid IS NULL OR r.repo_id = $1)`,
    [repoId],
  )
  return deduplicateOwnerDecisionCards(
    rows.map((row) => ({
      request: row.request as OwnerRequest,
      taskId: row.task_id as string,
      ticketId: row.ticket_id as string,
      ticketTitle: row.ticket_title as string,
      taskStatus: row.task_status as string,
      downgrade: row.downgrade as Record<string, unknown> | null,
      operatorSummary: row.operator_summary as string | null,
      recommendedOptionId: row.answer_option_id as string | null,
      proposalRecommendation: (row.proposal_recommendation as string | null | undefined) ?? null,
      proposalRationale: (row.proposal_rationale as string | null | undefined) ?? null,
      proposalInputDigest: (row.proposal_input_digest as string | null | undefined) ?? null,
      whyAiCannotProceed: row.rationale as string | null,
    })),
  )
}

export async function queryOwnerAttentionProjection(options?: {
  readonly repoId?: string
  readonly fyiLimit?: number
}): Promise<OwnerAttentionProjection> {
  const repoId = options?.repoId ?? null
  const fyiLimit = Math.max(1, Math.min(50, options?.fyiLimit ?? 15))
  return asRole('keel_control', async (c) => {
    const needs_owner = await queryOwnerDecisionCards(
      async (sql, params) => (await c.query(sql, [...params])).rows,
      repoId,
    )
    const fyiRows = await c.query<{
      task_id: string
      type: string
      payload: Record<string, unknown> | null
      occurred_at: Date | string
    }>(
      `SELECT e.task_id, e.type, e.payload, e.occurred_at
       FROM managed_ticket_event e
       JOIN managed_ticket_task t ON t.id = e.task_id
       WHERE ($1::uuid IS NULL OR t.repo_id = $1)
         AND e.type IN (
           'ManagedTicketScopeExpanded',
           'ManagedSupervisorDeterministicRecovery',
           'ManagedSupervisorActionExecuted',
           'ManagedSupervisorHotspotCoordinated',
           'ManagedTicketCheckpointRecovered'
         )
       ORDER BY e.seq DESC
       LIMIT $2`,
      [repoId, fyiLimit],
    )

    const fyi_telemetry: FyiAutonomousTelemetryItem[] = fyiRows.rows.map((row) => {
      const action =
        typeof row.payload?.action === 'string'
          ? row.payload.action
          : typeof row.payload?.reason === 'string'
            ? row.payload.reason
            : row.type
      return {
        task_id: row.task_id,
        event_type: row.type,
        summary: `${row.type}: ${action}`,
        occurred_at:
          row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
      }
    })

    return {
      needs_owner,
      fyi_telemetry,
    }
  })
}
