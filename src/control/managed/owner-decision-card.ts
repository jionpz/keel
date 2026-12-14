import { asRole } from '../../fact/db.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import type { QueueQueryFn } from '../intake-visibility.js'
import {
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
} from './supervisor-handoff.js'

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
  /** 建议默认（来自天问提案或首个安全选项） */
  readonly recommendation: {
    readonly option_id: string | null
    readonly summary: string
  }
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
>

export interface RawOwnerEscalationInput {
  readonly request: OwnerRequest
  readonly downgrade?: Record<string, unknown> | null
  readonly taskId: string
  readonly ticketId: string
  readonly ticketTitle: string
  readonly taskStatus?: string
  readonly operatorSummary?: string | null
  readonly recommendedOptionId?: string | null
  readonly whyAiCannotProceed?: string | null
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === 'string' && s.trim() !== '')
}

function projectEscalation(item: RawOwnerEscalationInput) {
  const { request, downgrade } = item
  // 旧版降级证据只写 request id，来自首次打开的 revision 1。
  const bound =
    downgrade?.decision_request_id === request.id &&
    (downgrade.decision_request_revision ?? 1) === request.revision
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
  const projectedOptions =
    sanitizedLegacy !== null
      ? sanitizedLegacy.options.map((text, index) => ({ id: `option-${index + 1}`, text }))
      : request.options
  const projectedQuestion = sanitizedLegacy?.question ?? request.question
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
    ].slice(0, 16)
    const preferredOpt =
      (primary.recommendedOptionId !== undefined && primary.recommendedOptionId !== null
        ? primary.request.options.find((o) => o.id === primary.recommendedOptionId)
        : undefined) ?? primary.request.options[0]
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
      options: primary.request.options.map((o) => ({ id: o.id, text: o.text })),
      recommendation: {
        option_id: preferredOpt?.id ?? null,
        summary:
          preferredOpt === undefined
            ? '请根据项目目标选择处置项'
            : `建议优先评估选项 [${preferredOpt.id}]：${preferredOpt.text}`,
      },
      why_ai_cannot_proceed: inferWhyAiCannotProceed(primary),
      affected_tasks: members.map((m) => m.member),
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
            prop.payload->>'answer_option_id' AS answer_option_id
     FROM managed_decision_request r
     JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
       AND t.pending_decision_id = r.id AND t.pending_decision_revision = r.revision
     LEFT JOIN managed_decision_resolution res ON res.request_id = r.id AND res.request_revision = r.revision
     LEFT JOIN LATERAL (
       SELECT payload FROM managed_tianwen_proposal tp
       WHERE tp.request_id = r.id AND tp.request_revision = r.revision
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
