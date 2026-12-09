import { asRole } from '../../fact/db.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'

export interface StructuredOwnerDecisionCard {
  /** 同仓库同根因聚合去重键 */
  readonly dedup_key: string
  readonly repo_id: string
  readonly root_cause_fingerprint: string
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
    readonly request_id: string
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

export interface RawOwnerEscalationInput {
  readonly request: DecisionRequest
  readonly taskId: string
  readonly ticketId: string
  readonly ticketTitle: string
  readonly operatorSummary?: string | null
  readonly recommendedOptionId?: string | null
  readonly whyAiCannotProceed?: string | null
}

function normalizeRootCauseText(question: string): string {
  return question
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
    .replace(/#\d+\b/g, '#<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

export function computeOwnerEscalationDedupKey(input: {
  readonly repoId: string
  readonly decisionKey: string
  readonly actionCategory: string
  readonly question: string
}): { readonly dedupKey: string; readonly rootCauseFingerprint: string } {
  const rootCauseFingerprint = sha256CanonicalJson({
    decision_key: input.decisionKey,
    action_category: input.actionCategory,
    normalized_question: normalizeRootCauseText(input.question),
  }).slice(0, 16)
  return {
    dedupKey: `${input.repoId}:${rootCauseFingerprint}`,
    rootCauseFingerprint,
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
  const sorted = [...items].sort((a, b) => a.request.created_at.localeCompare(b.request.created_at))
  const groups = new Map<
    string,
    {
      readonly rootCauseFingerprint: string
      readonly primary: RawOwnerEscalationInput
      readonly members: RawOwnerEscalationInput[]
    }
  >()

  for (const item of sorted) {
    const { dedupKey, rootCauseFingerprint } = computeOwnerEscalationDedupKey({
      repoId: item.request.repo_id,
      decisionKey: item.request.decision_key,
      actionCategory: item.request.action_category,
      question: item.request.question,
    })
    const existing = groups.get(dedupKey)
    if (existing === undefined) {
      groups.set(dedupKey, {
        rootCauseFingerprint,
        primary: item,
        members: [item],
      })
    } else {
      existing.members.push(item)
    }
  }

  const cards: StructuredOwnerDecisionCard[] = []
  for (const [dedupKey, group] of groups.entries()) {
    const { primary, members, rootCauseFingerprint } = group
    const allResources = [
      ...new Set(members.flatMap((m) => m.request.impact.affected_resources)),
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
      root_cause_fingerprint: rootCauseFingerprint,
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
      affected_tasks: members.map((m) => ({
        task_id: m.taskId,
        ticket_id: m.ticketId,
        ticket_title: m.ticketTitle,
        request_id: m.request.id,
      })),
      suppressed_duplicate_count: Math.max(0, members.length - 1),
      created_at: primary.request.created_at,
    })
  }
  return cards
}

/**
 * 从数据库读取当前活跃的 `WAITING_HUMAN` 请求（聚合为 `needs_owner` 决策卡）
 * 并与自动处置的 `fyi_telemetry` 事件严格分离。
 */
export async function queryOwnerAttentionProjection(options?: {
  readonly repoId?: string
  readonly fyiLimit?: number
}): Promise<OwnerAttentionProjection> {
  const repoId = options?.repoId ?? null
  const fyiLimit = Math.max(1, Math.min(50, options?.fyiLimit ?? 15))
  return asRole('keel_control', async (c) => {
    const reqRows = await c.query<{
      id: string
      revision: number
      idempotency_key: string
      project_id: string
      repo_id: string
      managed_ticket_task_id: string
      decision_key: string
      kind: DecisionRequest['kind']
      question: string
      options: DecisionRequest['options']
      constraints: readonly string[]
      missing_information: readonly string[]
      impact: DecisionRequest['impact']
      action_category: string
      input_digest: string
      status: DecisionRequest['status']
      created_at: Date | string
      expires_at: Date | string | null
      ticket_id: string
      ticket_title: string
      handoff: Record<string, unknown> | null
      latest_rationale: string | null
      latest_operator_summary: string | null
      latest_answer_option_id: string | null
    }>(
      `SELECT r.id, r.revision, r.idempotency_key, r.project_id, r.repo_id,
              r.managed_ticket_task_id, r.decision_key, r.kind, r.question,
              r.options, r.constraints, r.missing_information, r.impact,
              r.action_category, r.input_digest, r.status, r.created_at, r.expires_at,
              t.ticket_id, t.ticket_title, t.handoff,
              res.rationale AS latest_rationale,
              prop.payload->>'operator_summary' AS latest_operator_summary,
              prop.payload->>'answer_option_id' AS latest_answer_option_id
       FROM managed_decision_request r
       JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
       LEFT JOIN LATERAL (
         SELECT rationale FROM managed_decision_resolution dr
         WHERE dr.request_id = r.id AND dr.request_revision = r.revision
         ORDER BY dr.resolved_at DESC LIMIT 1
       ) res ON true
       LEFT JOIN LATERAL (
         SELECT payload FROM managed_tianwen_proposal tp
         WHERE tp.request_id = r.id AND tp.request_revision = r.revision
         ORDER BY tp.created_at DESC LIMIT 1
       ) prop ON true
       WHERE r.status = 'WAITING_HUMAN'
         AND t.status = 'WAITING_HUMAN'
         AND ($1::uuid IS NULL OR r.repo_id = $1)
       ORDER BY r.created_at ASC`,
      [repoId],
    )

    const rawEscalations: RawOwnerEscalationInput[] = reqRows.rows.map((row) => ({
      request: {
        schema_version: '1.0',
        id: row.id,
        revision: row.revision,
        idempotency_key: row.idempotency_key,
        project_id: row.project_id,
        repo_id: row.repo_id,
        decision_key: row.decision_key,
        kind: row.kind,
        question: row.question,
        options: row.options,
        constraints: [...(row.constraints ?? [])],
        missing_information: [...(row.missing_information ?? [])],
        impact: row.impact,
        action_category: row.action_category,
        input_digest: row.input_digest,
        status: row.status,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        ...(row.expires_at === null
          ? {}
          : {
              expires_at:
                row.expires_at instanceof Date
                  ? row.expires_at.toISOString()
                  : String(row.expires_at),
            }),
      },
      taskId: row.managed_ticket_task_id,
      ticketId: row.ticket_id,
      ticketTitle: row.ticket_title,
      operatorSummary: row.latest_operator_summary,
      recommendedOptionId: row.latest_answer_option_id,
      whyAiCannotProceed: row.latest_rationale,
    }))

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
      needs_owner: deduplicateOwnerDecisionCards(rawEscalations),
      fyi_telemetry,
    }
  })
}
