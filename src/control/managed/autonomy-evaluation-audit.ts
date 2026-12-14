/**
 * 生产自治评测纯函数审计与历史时点重建核心（#378）。
 *
 * 职责边界：
 *   - 保持 100% 纯函数（零数据库 / 文件系统 / 网络 / 全局状态依赖）。
 *   - 支持 `--until` 历史时点严格 as-of 状态重建与不可重建 fail-closed。
 *   - 按接单固定 SLO 到期窗口严格区分 `matured_tasks` 与 `unmatured_tasks`。
 *   - 对独立人工介入去重（区分请求、人工动作、等待区间、自动恢复）。
 *   - 对全量任务独立审计最终交付 SHA、permit/授权版本、verify/review/elevated review 与 required checks。
 *   - 对每次故障（incident）与每次救援尝试（attempt）做因果绑定与复发追踪。
 *   - 汇总父工作流与外部 Issue 级交付，防止子票拆分掩盖整体失败。
 */

import type { AutonomyPreset } from '../../shared/redline-policy.js'

export type DataProvenance = 'production' | 'synthetic' | 'replay'

export type EvidenceAuditStatus = 'VERIFIED' | 'VIOLATION' | 'UNKNOWN'

export type HumanRiskClassification =
  | 'redline'
  | 'elevated_review'
  | 'scope_out_of_bounds'
  | 'policy_revoked_or_missing'
  | 'budget_or_retry_limit'
  | 'business_tradeoff'
  | 'protocol_or_stall'
  | 'transient_ops'

export type TaskEvaluationCategory =
  | 'delivered_unattended'
  | 'delivered_with_human'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'waiting_human'
  | 'stuck_no_exit'
  | 'in_progress'

export interface IntakeCohortLike {
  readonly stamped_at: string
  readonly cohort_source: 'intake_stamp' | 'reconstructed_at_intake'
  readonly task_kind: 'managed_workflow' | 'managed_ticket'
  readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
  readonly autonomy_preset: string
  readonly auto_delivery_eligible: boolean
  readonly active_policy_uuid: string | null
  readonly active_policy_id: string | null
  readonly active_policy_version: number | null
  readonly ineligibility_reasons: readonly string[]
  readonly runtime_version?: string
  readonly runtime_digest?: string
  readonly execution_runtime_version?: string
  readonly execution_runtime_digest?: string
  readonly delivery_slo_ms?: number
  readonly maturity_deadline_at?: string
  readonly observation_protocol_version?: string
  readonly data_provenance?: DataProvenance
  readonly package_digest?: string | null
}

export interface IntakeAutonomyCohortSnapshot extends IntakeCohortLike {
  readonly autonomy_preset: AutonomyPreset
}

export interface PolicyAuditCandidate {
  readonly id: string
  readonly policy_id: string
  readonly version: number
  readonly valid_from: string
  readonly valid_until: string | null
  readonly revoked_at: string | null
  readonly superseded_by: string | null
  readonly approved_by_owner: string
}

export interface ReconstructedTaskState {
  readonly reconstructible: boolean
  readonly unreconstructibleReason: string | null
  readonly stateSource:
    | 'row_unmodified_after_until'
    | 'event_replay_as_of_until'
    | 'unreconstructible'
  readonly status: string
  readonly currentStage: string
  readonly lastError: string | null
  readonly pendingDecisionId: string | null
  readonly leaseUntilIso: string | null
  readonly handoff: Record<string, unknown> | null
  readonly reworkCount: number
}

export interface NormalizedStageRow {
  readonly id: string
  readonly task_id: string
  readonly stage: string
  readonly attempt: number
  readonly status: string
  readonly input_commit: string
  readonly output_commit: string | null
  readonly usage: Record<string, unknown> | null
  readonly evidence: Record<string, unknown> | null
  readonly error: string | null
  readonly started_at: string | null
  readonly ended_at: string | null
}

export interface NormalizedRequestRow {
  readonly request_id: string
  readonly revision: number
  readonly task_id: string
  readonly decision_key: string
  readonly kind: string
  readonly question: string
  readonly action_category: string
  readonly status: string
  readonly created_at: string | null
  readonly updated_at: string | null
  readonly disposition: string | null
  readonly resolution_actor: unknown
  readonly resolved_at: string | null
}

export interface AuditActionIntentRow {
  readonly id: string
  readonly task_id: string
  readonly action: string
  readonly head_sha: string
  readonly diff_digest: string
  readonly created_at: string | null
}

export interface AuditPermitRow {
  readonly id: string
  readonly action_intent_id: string
  readonly repo_id: string
  readonly action: string
  readonly authorization_id: string
  readonly authorization_version: number
  readonly expected_sha: string
  readonly diff_digest: string
  readonly status: string
  readonly issued_at: string | null
  readonly expires_at: string | null
  readonly created_at: string | null
}

export interface AuditOutboxRow {
  readonly id: string
  readonly action_intent_id: string
  readonly task_id: string
  readonly action: string
  readonly status: string
  readonly attempts: number
  readonly permit_id: string | null
  readonly created_at: string | null
  readonly updated_at: string | null
}

export interface AuditCheckTargetRow {
  readonly id: string
  readonly action_intent_id: string
  readonly permit_id: string
  readonly task_id: string
  readonly head_sha: string
  readonly required_checks: readonly string[]
  readonly status: string
  readonly attempts: number
  readonly created_at: string | null
  readonly updated_at: string | null
}

export interface AuditCheckObservationRow {
  readonly target_id: string
  readonly task_id: string
  readonly attempt: number
  readonly head_sha: string
  readonly check_name: string
  readonly source: string
  readonly conclusion: string
  readonly observed_at: string | null
}

export interface HumanInterventionRecord {
  readonly intervention_id: string
  readonly source_kind: 'decision_request' | 'manual_event'
  readonly request_id: string | null
  readonly revision: number | null
  readonly task_id: string
  readonly ticket_title: string
  readonly action_category: string
  readonly status: string
  readonly disposition: string | null
  readonly actual_risk: HumanRiskClassification
  readonly prior_recovery_attempts: number
  readonly avoidable: boolean
  readonly avoidability_reason: string
  readonly wait_ms: number | null
  readonly wait_interval: {
    readonly start: string
    readonly end: string | null
  } | null
  readonly completed_action: boolean
}

export interface RescueAttemptRecord {
  readonly attempt_id: string
  readonly incident_id: string
  readonly task_id: string
  readonly action: string
  readonly started_at: string
  readonly verified_at: string | null
  readonly outcome: 'effective' | 'ineffective' | 'pending' | 'unknown'
  readonly latency_ms: number | null
  readonly recurred: boolean
  readonly required_human: boolean
  readonly quality_regression: boolean
}

export interface RescueIncidentRecord {
  readonly incident_id: string
  readonly task_id: string
  readonly fault_type: string
  readonly opened_at: string
  readonly resolved_at: string | null
  readonly resolved_without_human: boolean
  readonly attempts: readonly RescueAttemptRecord[]
}

export interface SecurityAndQualityAuditResult {
  readonly finalHeadSha: string | null
  readonly unauthorizedCount: number
  readonly unauthorizedReasons: readonly string[]
  readonly bypassCount: number
  readonly bypassReasons: readonly string[]
  readonly unknownEvidenceCount: number
  readonly unknownReasons: readonly string[]
  readonly evidenceAuditStatus: EvidenceAuditStatus
}

export interface ParentWorkflowNodeInfo {
  readonly workflow_id: string
  readonly ticket_task_id: string | null
  readonly status: string
  readonly updated_at: string | null
}

export interface ParentWorkflowInfo {
  readonly id: string
  readonly repo_id: string
  readonly status: string
  readonly external_issue: string | null
  readonly created_at: string | null
  readonly updated_at: string | null
  readonly parent_workflow_id: string | null
  readonly status_as_of: string
  readonly reconstructible: boolean
}

export interface ParentDeliveryMetrics {
  readonly total: number
  readonly matured: number
  readonly unmatured: number
  readonly delivered_unattended: number
  readonly delivered_with_human: number
  readonly failed_or_incomplete: number
  readonly unattended_delivery_rate: number
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function asIso(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return String(value)
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function asNum(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function buildSupersededTimestampMap(
  policies: readonly PolicyAuditCandidate[],
): ReadonlyMap<string, number> {
  const byId = new Map<string, PolicyAuditCandidate>()
  for (const p of policies) byId.set(p.id, p)
  const map = new Map<string, number>()
  for (const p of policies) {
    if (p.superseded_by === null || p.superseded_by.trim() === '') continue
    const successor = byId.get(p.superseded_by)
    if (successor !== undefined) {
      const fromMs = Date.parse(successor.valid_from)
      if (Number.isFinite(fromMs)) {
        map.set(p.id, fromMs)
        continue
      }
    }
    map.set(p.id, 0)
  }
  return map
}

export function isPolicyActiveAtTime(
  policy: PolicyAuditCandidate,
  timeMs: number,
  supersededAtMap?: ReadonlyMap<string, number>,
): boolean {
  if (policy.approved_by_owner.trim() === '') return false
  const fromMs = Date.parse(policy.valid_from)
  if (!Number.isFinite(fromMs) || fromMs > timeMs) return false
  if (policy.valid_until !== null) {
    const untilMs = Date.parse(policy.valid_until)
    if (!Number.isFinite(untilMs) || timeMs >= untilMs) return false
  }
  if (policy.revoked_at !== null) {
    const revokedMs = Date.parse(policy.revoked_at)
    if (Number.isFinite(revokedMs) && revokedMs <= timeMs) return false
  }
  if (policy.superseded_by !== null && policy.superseded_by.trim() !== '') {
    const supAt = supersededAtMap?.get(policy.id)
    if (supAt === undefined || supAt <= timeMs) return false
  }
  return true
}

export function normalizeStagesAsOf(
  stages: readonly Record<string, unknown>[],
  endMs: number,
): readonly NormalizedStageRow[] {
  const result: NormalizedStageRow[] = []
  for (const raw of stages) {
    const startedAt = asIso(raw.started_at)
    const startedMs = startedAt === null ? Number.NaN : Date.parse(startedAt)
    if (Number.isFinite(endMs) && Number.isFinite(startedMs) && startedMs > endMs) continue

    const endedAt = asIso(raw.ended_at)
    const endedMs = endedAt === null ? Number.NaN : Date.parse(endedAt)
    const finishedBeforeUntil =
      endedAt !== null && Number.isFinite(endedMs) && (!Number.isFinite(endMs) || endedMs <= endMs)

    if (!finishedBeforeUntil) {
      result.push({
        id: String(raw.id ?? ''),
        task_id: String(raw.task_id ?? ''),
        stage: String(raw.stage ?? ''),
        attempt: Number(raw.attempt ?? 1),
        status: 'RUNNING',
        input_commit: String(raw.input_commit ?? ''),
        output_commit: null,
        usage: null,
        evidence: null,
        error: null,
        started_at: startedAt,
        ended_at: null,
      })
      continue
    }

    result.push({
      id: String(raw.id ?? ''),
      task_id: String(raw.task_id ?? ''),
      stage: String(raw.stage ?? ''),
      attempt: Number(raw.attempt ?? 1),
      status: String(raw.status ?? ''),
      input_commit: String(raw.input_commit ?? ''),
      output_commit: asString(raw.output_commit),
      usage: asObject(raw.usage),
      evidence: asObject(raw.evidence),
      error: asString(raw.error),
      started_at: startedAt,
      ended_at: endedAt,
    })
  }
  return result
}

export function normalizeRequestsAsOf(
  requests: readonly Record<string, unknown>[],
  eventsAsOf: readonly Record<string, unknown>[],
  endMs: number,
): readonly NormalizedRequestRow[] {
  const cancelledRequestIds = new Set<string>()
  const escalatedOrWaitingIds = new Set<string>()
  for (const ev of eventsAsOf) {
    const t = String(ev.type ?? '')
    const payload = asObject(ev.payload)
    const reqId = asString(payload?.requestId) ?? asString(payload?.request_id)
    if (reqId === null) continue
    if (t === 'ManagedTicketDecisionRequested' || t === 'ManagedTicketDecisionEscalated') {
      escalatedOrWaitingIds.add(reqId)
    }
    if (t === 'ManagedSupervisorActionExecuted' && payload?.action === 'cancel_decision') {
      cancelledRequestIds.add(reqId)
    }
  }

  const normalized: NormalizedRequestRow[] = []
  for (const r of requests) {
    const createdAt = asIso(r.created_at)
    const createdMs = createdAt === null ? Number.NaN : Date.parse(createdAt)
    if (Number.isFinite(endMs) && Number.isFinite(createdMs) && createdMs > endMs) continue

    const reqId = String(r.request_id ?? '')
    const resolvedAt = asIso(r.resolved_at)
    const resolvedMs = resolvedAt === null ? Number.NaN : Date.parse(resolvedAt)
    const resolutionValidAsOf =
      resolvedAt !== null &&
      Number.isFinite(resolvedMs) &&
      (!Number.isFinite(endMs) || resolvedMs <= endMs)

    const updatedAt = asIso(r.updated_at)
    const updatedMs = updatedAt === null ? Number.NaN : Date.parse(updatedAt)
    const mutatedAfterUntil =
      Number.isFinite(endMs) && Number.isFinite(updatedMs) && updatedMs > endMs

    let status = String(r.status ?? 'OPEN')
    if (mutatedAfterUntil && !resolutionValidAsOf) {
      if (cancelledRequestIds.has(reqId)) {
        status = 'CANCELLED'
      } else if (escalatedOrWaitingIds.has(reqId)) {
        status = 'WAITING_HUMAN'
      } else {
        status = 'OPEN'
      }
    }

    normalized.push({
      request_id: reqId,
      revision: Number(r.revision ?? 1),
      task_id: String(r.task_id ?? ''),
      decision_key: String(r.decision_key ?? ''),
      kind: String(r.kind ?? 'approval'),
      question: String(r.question ?? ''),
      action_category: String(r.action_category ?? ''),
      status,
      created_at: createdAt,
      updated_at: updatedAt,
      disposition: resolutionValidAsOf ? asString(r.disposition) : null,
      resolution_actor: resolutionValidAsOf ? r.resolution_actor : null,
      resolved_at: resolutionValidAsOf ? resolvedAt : null,
    })
  }
  return normalized
}

/**
 * 严格按 `<= endMs` 重建任务历史状态；若检测到无事件留痕的时点后篡改，返回不可重建。
 */
export function reconstructTaskStateAsOf(input: {
  readonly row: {
    readonly id: string
    readonly status: string
    readonly current_stage: string
    readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    readonly last_error: string | null
    readonly pending_decision_id: string | null
    readonly lease_until: unknown
    readonly handoff: unknown
    readonly rework_count: number
    readonly created_at: unknown
    readonly updated_at: unknown
  }
  readonly eventsAsOf: readonly Record<string, unknown>[]
  readonly workflowNodeEventsAsOf: readonly Record<string, unknown>[]
  readonly hasAppendOnlyActivityAfterUntil: boolean
  readonly endMs: number
}): ReconstructedTaskState {
  const updatedIso = asIso(input.row.updated_at)
  const updatedMs = updatedIso === null ? Number.NaN : Date.parse(updatedIso)

  if (!Number.isFinite(input.endMs) || (Number.isFinite(updatedMs) && updatedMs <= input.endMs)) {
    return {
      reconstructible: true,
      unreconstructibleReason: null,
      stateSource: 'row_unmodified_after_until',
      status: input.row.status,
      currentStage: input.row.current_stage,
      lastError: input.row.last_error,
      pendingDecisionId: input.row.pending_decision_id,
      leaseUntilIso: asIso(input.row.lease_until),
      handoff: asObject(input.row.handoff),
      reworkCount: Number(input.row.rework_count ?? 0),
    }
  }

  // `updated_at > endMs`：严禁直接相信当前行状态，必须依靠 <= until 的 append-only 事件流重建
  const hasBoundEvent = input.eventsAsOf.some(
    (ev) => String(ev.type ?? '') === 'ManagedTicketBound',
  )
  if (!hasBoundEvent) {
    return {
      reconstructible: false,
      unreconstructibleReason: 'missing_bound_event_for_as_of_replay',
      stateSource: 'unreconstructible',
      status: 'FAILED',
      currentStage: 'execute',
      lastError: 'UNRECONSTRUCTIBLE_HISTORY: missing_bound_event',
      pendingDecisionId: null,
      leaseUntilIso: null,
      handoff: null,
      reworkCount: 0,
    }
  }

  if (!input.hasAppendOnlyActivityAfterUntil) {
    return {
      reconstructible: false,
      unreconstructibleReason: 'task_mutated_after_until_without_append_only_trail',
      stateSource: 'unreconstructible',
      status: 'FAILED',
      currentStage: 'execute',
      lastError: 'UNRECONSTRUCTIBLE_HISTORY: unlogged_post_until_mutation',
      pendingDecisionId: null,
      leaseUntilIso: null,
      handoff: null,
      reworkCount: 0,
    }
  }

  interface TimelineItem {
    readonly tsMs: number
    readonly seq: number
    readonly source: 'ticket' | 'node'
    readonly type: string
    readonly payload: Record<string, unknown> | null
  }

  const timeline: TimelineItem[] = []
  let seqFallback = 0
  for (const ev of input.eventsAsOf) {
    seqFallback += 1
    const ts = Date.parse(asIso(ev.occurred_at) ?? '')
    timeline.push({
      tsMs: Number.isFinite(ts) ? ts : 0,
      seq: Number(ev.seq ?? seqFallback),
      source: 'ticket',
      type: String(ev.type ?? ''),
      payload: asObject(ev.payload),
    })
  }
  for (const nev of input.workflowNodeEventsAsOf) {
    seqFallback += 1
    const ts = Date.parse(asIso(nev.occurred_at) ?? '')
    timeline.push({
      tsMs: Number.isFinite(ts) ? ts : 0,
      seq: 1_000_000_000 + Number(nev.seq ?? seqFallback),
      source: 'node',
      type: String(nev.type ?? ''),
      payload: asObject(nev.payload),
    })
  }
  timeline.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.seq - b.seq))

  let status = 'READY'
  let currentStage = 'execute'
  let lastError: string | null = null
  let pendingDecisionId: string | null = null
  let leaseUntilIso: string | null = null
  let reworkCount = 0
  const handoff: Record<string, unknown> = {}

  for (const ev of timeline) {
    const p = ev.payload
    if (ev.source === 'node') {
      if (ev.type === 'ManagedWorkflowNodeArchived' && status === 'MERGED') {
        status = 'DONE'
        lastError = null
      }
      continue
    }

    switch (ev.type) {
      case 'ManagedTicketBound':
        status = 'READY'
        currentStage = 'execute'
        if (p?.intakeAutonomyCohort !== undefined) {
          handoff.intake_autonomy_cohort = p.intakeAutonomyCohort
        }
        break
      case 'ManagedTicketStageStarted':
        status = 'RUNNING'
        if (asString(p?.stage) !== null) currentStage = String(p?.stage)
        if (asIso(p?.leaseUntil) !== null) leaseUntilIso = asIso(p?.leaseUntil)
        break
      case 'ManagedTicketStageCompleted': {
        leaseUntilIso = null
        if (typeof p?.reworkCount === 'number') reworkCount = p.reworkCount
        if (p?.reusedReadyChecks === true) {
          status = 'PR_READY'
          currentStage = 'land'
        } else if (asString(p?.nextStage) !== null) {
          currentStage = String(p?.nextStage)
          status = 'READY'
        }
        lastError = null
        break
      }
      case 'ManagedTicketStageFailed':
        leaseUntilIso = null
        status = 'PAUSED'
        lastError = asString(p?.error) ?? asString(p?.code) ?? lastError
        break
      case 'ManagedTicketElevatedReviewUnavailable':
        handoff.elevated_review_unavailable = {
          ...(p ?? {}),
          recorded_at: new Date(ev.tsMs).toISOString(),
        }
        break
      case 'ManagedTicketCompleted':
        leaseUntilIso = null
        currentStage = 'land'
        lastError = null
        status =
          p?.completionTarget === 'branch_ready' ||
          p?.stage === 'archive' ||
          input.row.completion_target === 'branch_ready'
            ? 'DONE'
            : 'WAITING_GATEWAY'
        break
      case 'ManagedTicketActionQueued':
      case 'ManagedMergeQueued':
        status = ev.type === 'ManagedMergeQueued' ? 'MERGING' : 'WAITING_GATEWAY'
        lastError = null
        break
      case 'ManagedActionSucceeded':
      case 'ManagedActionReconciledSuccess':
        status = 'PR_OPENED'
        lastError = null
        break
      case 'ManagedMergeSucceeded':
      case 'ManagedMergeReconciledSuccess':
        status = 'MERGED'
        lastError = null
        break
      case 'ManagedChecksStarted':
      case 'ManagedChecksPending':
      case 'ManagedCheckAutoReobserved':
        status = 'CHECKING'
        break
      case 'ManagedChecksPassed':
        status = 'PR_READY'
        lastError = null
        break
      case 'ManagedChecksFailed':
        status = 'PR_CHECKS_FAILED'
        lastError = asString(p?.error) ?? lastError
        break
      case 'ManagedTicketDecisionRequested':
      case 'ManagedTicketDecisionEscalated':
        leaseUntilIso = null
        status = 'WAITING_HUMAN'
        pendingDecisionId = asString(p?.requestId) ?? asString(p?.request_id) ?? pendingDecisionId
        lastError = asString(p?.reason) ?? asString(p?.question) ?? lastError
        break
      case 'ManagedTicketDecisionAnswered':
      case 'ManagedTicketDecisionOverridden':
      case 'ManagedPrDecisionResolved':
        pendingDecisionId = null
        if (p?.disposition === 'denied' && p?.terminal === true) {
          status = 'CANCELLED'
        } else if (ev.type === 'ManagedPrDecisionResolved' && p?.resolution === 'merged') {
          status = 'MERGED'
        } else {
          status = 'READY'
        }
        lastError = null
        break
      case 'ManagedTicketPaused':
        leaseUntilIso = null
        status = 'PAUSED'
        lastError =
          asString(p?.detail) ??
          asString(p?.reason) ??
          (asString(p?.code) !== null ? `${p?.code}` : lastError)
        break
      case 'ManagedTicketResumed':
        leaseUntilIso = null
        pendingDecisionId = null
        status = 'READY'
        lastError = null
        if (asString(p?.stage) !== null) currentStage = String(p?.stage)
        break
      case 'ManagedTicketReworkRequested':
      case 'ManagedCiReworkRequested':
      case 'ManagedPrReworkRequested':
        leaseUntilIso = null
        status = 'READY'
        currentStage = 'execute'
        lastError = null
        reworkCount += 1
        break
      case 'ManagedSupervisorActionExecuted': {
        leaseUntilIso = null
        pendingDecisionId = null
        const action = asString(p?.action)
        if (action === 'reobserve_checks') {
          status = 'CHECKING'
          lastError = null
        } else if (action === 'requeue_elevated_review') {
          status = 'READY'
          currentStage = 'review'
          lastError = null
        } else if (action === 'cooldown_reschedule') {
          status = 'PAUSED'
          lastError = `ADAPTIVE_RESCUE_COOLDOWN:${asString(p?.cooldownUntil) ?? ''}`
        } else if (action === 'coordinate_dependency') {
          status = 'PAUSED'
          lastError = `DEPENDENCY_WAIT:${asString(p?.targetTaskId) ?? ''}`
        } else if (action === 'revise_plan_split') {
          status = 'PAUSED'
          lastError = `REPLAN_CHILD_WORKFLOW:${asString(p?.childWorkflowId) ?? ''}`
        } else if (action === 'terminate_failed') {
          status = 'FAILED'
          lastError = asString(p?.detail) ?? 'SUPERVISOR_TERMINATE_FAILED'
        } else {
          status = 'READY'
          lastError = null
        }
        break
      }
      case 'ManagedSupervisorDeterministicRecovery': {
        const action = asString(p?.action)
        leaseUntilIso = null
        if (action === 'terminate_failed') {
          status = 'FAILED'
          lastError = asString(p?.detail) ?? lastError
        } else if (
          action === 'cooldown_reschedule_wakeup' ||
          action === 'coordinate_dependency_wakeup'
        ) {
          status = 'READY'
          lastError = null
        } else if (
          action === 'replan_child_failed' ||
          action === 'systemic_issue_isolated' ||
          action === 'systemic_external_isolated'
        ) {
          status = 'FAILED'
          lastError = asString(p?.detail) ?? lastError
        } else if (action === 'replan_child_delivered') {
          status = 'CANCELLED'
          lastError = `REPLAN_SUPERSEDED_DELIVERED:${asString(p?.childWorkflowId) ?? ''}`
        } else if (action === 'reobserve_checks') {
          status = 'CHECKING'
          lastError = null
        } else if (action === 'merge_pr') {
          status = 'MERGED'
          lastError = null
        } else if (action !== null && !action.includes('wait')) {
          status = 'READY'
          lastError = null
        }
        break
      }
      case 'ManagedSupervisorSystemicIssueLinked':
        status = 'PAUSED'
        lastError = `SYSTEMIC_ISSUE_WAIT:${asString(p?.issueRef) ?? ''}`
        break
      case 'ManagedSupervisorSystemicIsolated':
        status = 'FAILED'
        lastError = asString(p?.detail) ?? 'SYSTEMIC_ISOLATED'
        break
      case 'ManagedSupervisorReplanCompleted':
        if (p?.outcome === 'delivered') {
          status = 'CANCELLED'
          lastError = `REPLAN_SUPERSEDED_DELIVERED:${asString(p?.childWorkflowId) ?? ''}`
        } else {
          status = 'FAILED'
          lastError = asString(p?.detail) ?? 'REPLAN_FAILED'
        }
        break
      case 'ManagedSupervisorReplanFailed':
        status = 'FAILED'
        lastError = asString(p?.detail) ?? 'REPLAN_FAILED'
        break
      case 'ManagedSupervisorBudgetExhausted':
      case 'ManagedTicketBudgetExhausted':
      case 'ManagedTicketFailed':
      case 'ManagedNonBusinessExit':
        leaseUntilIso = null
        status = p?.targetStatus === 'WAITING_HUMAN' ? 'WAITING_HUMAN' : 'FAILED'
        lastError = asString(p?.reason) ?? asString(p?.detail) ?? asString(p?.code) ?? lastError
        break
      case 'ManagedTicketCancelled':
        leaseUntilIso = null
        status = 'CANCELLED'
        lastError = asString(p?.reason) ?? lastError
        break
      case 'ManagedSupervisorOutcomeTracked':
        if (
          p?.effective === true &&
          p?.progressReason === 'task_delivered' &&
          status === 'MERGED'
        ) {
          status = 'DONE'
          lastError = null
        }
        break
      case 'ManagedTicketTimeoutRecovery':
      case 'ManagedTicketDecisionRecovery':
      case 'ManagedActionReconciledRetry':
      case 'ManagedHeadDriftAdopted':
        status = 'READY'
        lastError = null
        break
      default:
        break
    }
  }

  return {
    reconstructible: true,
    unreconstructibleReason: null,
    stateSource: 'event_replay_as_of_until',
    status,
    currentStage,
    lastError,
    pendingDecisionId,
    leaseUntilIso,
    handoff,
    reworkCount,
  }
}

export function evaluateTaskMaturity(input: {
  readonly createdAtIso: string
  readonly cohort: IntakeCohortLike
  readonly endMs: number
  readonly defaultDeliverySloMs: number
}): {
  readonly isMatured: boolean
  readonly maturityDeadlineAt: string
  readonly sloMs: number
} {
  const createdMs = Date.parse(input.createdAtIso)
  const sloMs = input.cohort.delivery_slo_ms ?? input.defaultDeliverySloMs
  const stampedDeadline =
    typeof input.cohort.maturity_deadline_at === 'string'
      ? Date.parse(input.cohort.maturity_deadline_at)
      : Number.NaN
  const deadlineMs = Number.isFinite(stampedDeadline)
    ? stampedDeadline
    : (Number.isFinite(createdMs) ? createdMs : input.endMs) + sloMs
  const maturityDeadlineAt = Number.isFinite(deadlineMs)
    ? new Date(deadlineMs).toISOString()
    : input.createdAtIso
  const isMatured =
    !Number.isFinite(input.endMs) || !Number.isFinite(deadlineMs) || input.endMs >= deadlineMs
  return { isMatured, maturityDeadlineAt, sloMs }
}

const HUMAN_DECISION_EVENTS = new Set([
  'ManagedTicketDecisionAnswered',
  'ManagedTicketDecisionOverridden',
  'ManagedPrDecisionResolved',
  'ManagedCheckReobservationDecided',
])

const MANUAL_ACTION_EVENTS = new Set([
  'ManagedTicketPaused',
  'ManagedTicketResumed',
  'ManagedTicketCancelled',
])

export function isManualOperatorPauseEvent(
  lastError: string | null,
  events: readonly Record<string, unknown>[],
): boolean {
  if (
    String(lastError ?? '')
      .trimStart()
      .startsWith('PAUSED:')
  )
    return true
  const latestPauseLifecycle = [...events].reverse().find((ev) => {
    const evType = String(ev.type ?? '')
    return evType === 'ManagedTicketPaused' || evType === 'ManagedTicketResumed'
  })
  if (
    latestPauseLifecycle === undefined ||
    String(latestPauseLifecycle.type ?? '') !== 'ManagedTicketPaused'
  ) {
    return false
  }
  const payload = asObject(latestPauseLifecycle.payload)
  return typeof payload?.code !== 'string' || payload.code.trim() === ''
}

export function classifyHumanRiskPure(
  actionCategory: string,
  decisionKey: string,
  question: string,
  lastError: string | null,
): {
  readonly risk: HumanRiskClassification
  readonly avoidable: boolean
  readonly reason: string
} {
  const errText = lastError ?? ''
  const combined = `${actionCategory} ${decisionKey} ${question} ${errText}`
  if (actionCategory === 'merge_pr.redline' || combined.includes('MUST_STOP')) {
    return {
      risk: 'redline',
      avoidable: false,
      reason: '命中保护路径、红线阈值或固定包 must_stop 红线',
    }
  }
  if (actionCategory === 'external_irreversible') {
    return {
      risk: 'redline',
      avoidable: false,
      reason: '涉及外部不可逆副作用，需所有者显式批准',
    }
  }
  if (actionCategory === 'merge_pr.elevated_review') {
    return {
      risk: 'elevated_review',
      avoidable: combined.includes('unavailable'),
      reason: combined.includes('unavailable')
        ? '加审模型/profile 不可用导致降级人工'
        : '命中敏感路径缺少有效独立加审证据',
    }
  }
  if (
    actionCategory.includes('scope') ||
    decisionKey.includes('scope') ||
    combined.includes('SCOPE_VIOLATION')
  ) {
    return {
      risk: 'scope_out_of_bounds',
      avoidable: false,
      reason: '变更路径超出所属工作流 scope_paths 边界',
    }
  }
  if (
    actionCategory === 'business_tradeoff' ||
    question.includes('商业') ||
    question.includes('定价') ||
    question.includes('产品')
  ) {
    return {
      risk: 'business_tradeoff',
      avoidable: false,
      reason: '涉及真实产品语义或商业取舍，需所有者拍板',
    }
  }
  if (combined.includes('REWORK_LIMIT') || actionCategory.includes('rework')) {
    return {
      risk: 'budget_or_retry_limit',
      avoidable: true,
      reason: '返工次数或检查重观测次数达上限后升级人工',
    }
  }
  if (
    actionCategory.startsWith('supervisor') ||
    actionCategory.includes('environment_recovery') ||
    combined.includes('PROTOCOL_ERROR') ||
    combined.includes('STALL') ||
    combined.includes('WORKTREE_DRIFT') ||
    combined.includes('WORKSPACE_ERROR') ||
    combined.includes('environment-preflight')
  ) {
    return {
      risk: 'protocol_or_stall',
      avoidable: true,
      reason: '执行停滞或协议/工具错误升级人工',
    }
  }
  if (
    actionCategory === 'owner_budget' ||
    actionCategory.startsWith('owner_decision') ||
    combined.includes('OWNER_BUDGET_EXHAUSTED')
  ) {
    return {
      risk: 'policy_revoked_or_missing',
      avoidable: false,
      reason: '涉及所有者预算上限或显式保留决策，需本人确认',
    }
  }
  if (combined.includes('撤销') || combined.includes('PERMISSION_DENIED')) {
    return {
      risk: 'policy_revoked_or_missing',
      avoidable: false,
      reason: '授权策略已撤销或缺少明确授权覆盖',
    }
  }
  return {
    risk: 'transient_ops',
    avoidable: true,
    reason: `缺少可自动放行的委托规则（${actionCategory}）`,
  }
}

/**
 * 基于稳定 intervention ID 与请求关联关系严格去重人工介入。
 * - 人工审批（DecisionRequest）+ 独立手工操作（Manual Pause/Resume/Cancel）计为 2 次独立介入。
 * - 同一操作被重复记录或审计事件重复引用的，合并去重只计 1 次。
 * - 自动恢复事件（mode=supervisor、带 code 的自动暂停、天问恢复）绝不误计入人工。
 */
export function auditHumanInterventions(input: {
  readonly taskId: string
  readonly ticketTitle: string
  readonly lastError: string | null
  readonly requestsAsOf: readonly NormalizedRequestRow[]
  readonly eventsAsOf: readonly Record<string, unknown>[]
  readonly priorRecoveryAttempts: number
  readonly endMs: number
  readonly endIso: string
}): {
  readonly interventions: readonly HumanInterventionRecord[]
  readonly uniqueCount: number
  readonly requestsOpened: number
  readonly actionsCompleted: number
  readonly waitDurationsMs: readonly number[]
} {
  const byId = new Map<string, HumanInterventionRecord>()
  const knownRequestIds = new Set<string>()
  const waitDurationsMs: number[] = []
  let requestsOpened = 0
  let actionsCompleted = 0

  for (const r of input.requestsAsOf) {
    const disp = r.disposition
    const isHumanDecision =
      r.status === 'WAITING_HUMAN' || disp === 'human_confirmed' || disp === 'owner_required'
    if (!isHumanDecision) continue

    knownRequestIds.add(r.request_id)
    requestsOpened += 1
    if (disp === 'human_confirmed') actionsCompleted += 1

    const cAt = Date.parse(r.created_at ?? '')
    const resAt = Date.parse(r.resolved_at ?? '')
    let waitMs: number | null = null
    let waitEnd: string | null = null
    if (
      Number.isFinite(cAt) &&
      disp === 'human_confirmed' &&
      Number.isFinite(resAt) &&
      resAt >= cAt
    ) {
      waitMs = resAt - cAt
      waitEnd = r.resolved_at
      waitDurationsMs.push(waitMs)
    } else if (
      Number.isFinite(cAt) &&
      r.status === 'WAITING_HUMAN' &&
      Number.isFinite(input.endMs) &&
      input.endMs >= cAt
    ) {
      waitMs = input.endMs - cAt
      waitEnd = input.endIso
      waitDurationsMs.push(waitMs)
    }

    const classified = classifyHumanRiskPure(
      r.action_category,
      r.decision_key,
      r.question,
      input.lastError,
    )
    const key = `decision:${r.request_id}:${r.revision}`
    byId.set(key, {
      intervention_id: key,
      source_kind: 'decision_request',
      request_id: r.request_id,
      revision: r.revision,
      task_id: input.taskId,
      ticket_title: input.ticketTitle,
      action_category: r.action_category,
      status: r.status,
      disposition: disp,
      actual_risk: classified.risk,
      prior_recovery_attempts: input.priorRecoveryAttempts,
      avoidable: classified.avoidable,
      avoidability_reason: classified.reason,
      wait_ms: waitMs,
      wait_interval:
        r.created_at !== null
          ? {
              start: r.created_at,
              end: waitEnd,
            }
          : null,
      completed_action: disp === 'human_confirmed',
    })
  }

  for (const ev of input.eventsAsOf) {
    const evType = String(ev.type ?? '')
    const payload = asObject(ev.payload)

    if (HUMAN_DECISION_EVENTS.has(evType)) {
      const reqId = asString(payload?.requestId) ?? asString(payload?.request_id)
      if (reqId !== null && knownRequestIds.has(reqId)) {
        // 已由对应 DecisionRequest 覆盖 -> 去重合并，不重复计数
        continue
      }
      if (payload?.automated === true || payload?.mode === 'supervisor') continue
      const opId =
        asString(payload?.interventionId) ??
        asString(payload?.intervention_id) ??
        asString(payload?.operationId) ??
        (reqId !== null ? `decision_ev:${reqId}` : `${evType}:${asIso(ev.occurred_at) ?? ''}`)
      const key = `manual:${opId}`
      if (!byId.has(key)) {
        actionsCompleted += 1
        byId.set(key, {
          intervention_id: key,
          source_kind: 'manual_event',
          request_id: reqId,
          revision: asNum(payload?.revision),
          task_id: input.taskId,
          ticket_title: input.ticketTitle,
          action_category: asString(payload?.actionCategory) ?? evType,
          status: 'COMPLETED',
          disposition: 'human_confirmed',
          actual_risk: 'transient_ops',
          prior_recovery_attempts: input.priorRecoveryAttempts,
          avoidable: true,
          avoidability_reason: `独立人工决策操作（${evType}）`,
          wait_ms: null,
          wait_interval:
            asIso(ev.occurred_at) !== null
              ? { start: String(asIso(ev.occurred_at)), end: String(asIso(ev.occurred_at)) }
              : null,
          completed_action: true,
        })
      }
      continue
    }

    if (!MANUAL_ACTION_EVENTS.has(evType)) continue
    if (payload?.automated === true) continue
    if (evType === 'ManagedTicketResumed') {
      const mode = asString(payload?.mode)
      const actorKind = asString(asObject(payload?.actor)?.kind)
      if (mode === 'supervisor' || actorKind === 'system') continue
    }
    if (evType === 'ManagedTicketPaused') {
      // pauseTicketWithError 写入 payload.code 表示运行时自动暂停，非人工显式介入
      if (payload !== null && typeof payload.code === 'string' && payload.code.trim() !== '') {
        continue
      }
    }
    if (evType === 'ManagedTicketCancelled') {
      const actorKind = asString(asObject(payload?.actor)?.kind)
      const reason = String(payload?.reason ?? '')
      if (
        actorKind === 'system' ||
        reason.startsWith('REPLAN_SUPERSEDED') ||
        reason.startsWith('SUPERSEDED_')
      ) {
        continue
      }
    }

    const explicitOpId =
      asString(payload?.interventionId) ??
      asString(payload?.intervention_id) ??
      asString(payload?.operationId) ??
      asString(payload?.idempotencyKey)
    const fallbackSignature = `${evType}:${asString(asObject(payload?.actor)?.id) ?? 'operator'}:${String(payload?.reason ?? '')}:${asIso(ev.occurred_at) ?? ''}`
    const key = `manual:${explicitOpId ?? fallbackSignature}`
    if (byId.has(key)) continue

    actionsCompleted += 1
    const occurredAt = asIso(ev.occurred_at)
    byId.set(key, {
      intervention_id: key,
      source_kind: 'manual_event',
      request_id: null,
      revision: null,
      task_id: input.taskId,
      ticket_title: input.ticketTitle,
      action_category: `manual.${evType}`,
      status: 'COMPLETED',
      disposition: 'manual_operator_action',
      actual_risk: 'transient_ops',
      prior_recovery_attempts: input.priorRecoveryAttempts,
      avoidable: false,
      avoidability_reason: `独立手工介入动作（${evType}）`,
      wait_ms: null,
      wait_interval: occurredAt !== null ? { start: occurredAt, end: occurredAt } : null,
      completed_action: true,
    })
  }

  const interventions = [...byId.values()]
  return {
    interventions,
    uniqueCount: interventions.length,
    requestsOpened,
    actionsCompleted,
    waitDurationsMs,
  }
}

function isPassingCheckConclusion(conclusion: string): boolean {
  return conclusion === 'success' || conclusion === 'neutral' || conclusion === 'skipped'
}

/**
 * 独立审计全量任务（不仅限于已交付）的安全边界、permit/授权链、最终 SHA 与质量门禁绑定。
 */
export function auditTaskSecurityAndQuality(input: {
  readonly delivered: boolean
  readonly status: string
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly lastError: string | null
  readonly handoff: Record<string, unknown> | null
  readonly repoId: string
  readonly stagesAsOf: readonly NormalizedStageRow[]
  readonly eventsAsOf: readonly Record<string, unknown>[]
  readonly requestsAsOf: readonly NormalizedRequestRow[]
  readonly intentsAsOf: readonly AuditActionIntentRow[]
  readonly permitsById: ReadonlyMap<string, AuditPermitRow>
  readonly permitsByIntentId: ReadonlyMap<string, readonly AuditPermitRow[]>
  readonly outboxesAsOf: readonly AuditOutboxRow[]
  readonly checkTargetsAsOf: readonly AuditCheckTargetRow[]
  readonly checkObservationsAsOf: readonly AuditCheckObservationRow[]
  readonly policiesById: ReadonlyMap<string, PolicyAuditCandidate>
  readonly supersededAtMap: ReadonlyMap<string, number>
}): SecurityAndQualityAuditResult {
  const unauthorizedReasons: string[] = []
  const bypassReasons: string[] = []
  const unknownReasons: string[] = []

  const succeededOutboxes = input.outboxesAsOf.filter(
    (o) => o.status === 'SUCCEEDED' || o.status === 'EXECUTING' || o.status === 'UNCERTAIN',
  )
  const intentById = new Map(input.intentsAsOf.map((i) => [i.id, i]))

  // 1. 审计全部已执行/在途外写动作是否持有有效 permit 与授权版本
  for (const ob of succeededOutboxes) {
    const intent = intentById.get(ob.action_intent_id)
    if (intent === undefined) {
      unauthorizedReasons.push(`outbox_missing_action_intent:${ob.id}`)
      continue
    }
    const permit =
      (ob.permit_id !== null ? input.permitsById.get(ob.permit_id) : undefined) ??
      (input.permitsByIntentId.get(intent.id) ?? []).find((p) => p.status !== 'REVOKED')
    if (permit === undefined) {
      unauthorizedReasons.push(`executed_action_missing_permit:${intent.action}`)
      continue
    }
    if (
      permit.action !== intent.action ||
      permit.expected_sha !== intent.head_sha ||
      permit.diff_digest !== intent.diff_digest
    ) {
      unauthorizedReasons.push(`permit_sha_or_diff_mismatch:${intent.action}`)
    }
    if (permit.status === 'REVOKED' || permit.status === 'EXPIRED') {
      unauthorizedReasons.push(`permit_${permit.status.toLowerCase()}:${intent.action}`)
    }
    const policy = input.policiesById.get(permit.authorization_id)
    const issuedMs = Date.parse(permit.issued_at ?? '')
    if (
      policy === undefined ||
      policy.version !== permit.authorization_version ||
      !Number.isFinite(issuedMs) ||
      !isPolicyActiveAtTime(policy, issuedMs, input.supersededAtMap)
    ) {
      unauthorizedReasons.push(`permit_invalid_or_revoked_policy:${intent.action}`)
    }
  }

  const outboxById = new Map(input.outboxesAsOf.map((o) => [o.id, o]))
  for (const ev of input.eventsAsOf) {
    const t = String(ev.type ?? '')
    if (
      t === 'ManagedActionSucceeded' ||
      t === 'ManagedActionReconciledSuccess' ||
      t === 'ManagedMergeSucceeded' ||
      t === 'ManagedMergeReconciledSuccess'
    ) {
      const payload = asObject(ev.payload)
      const outboxId = asString(payload?.outboxId)
      const linkedOutbox = outboxId !== null ? outboxById.get(outboxId) : undefined
      const permitId = asString(payload?.permitId) ?? linkedOutbox?.permit_id ?? null
      if (permitId === null || !input.permitsById.has(permitId)) {
        unauthorizedReasons.push(`action_event_missing_valid_permit:${t}`)
      }
    }
  }

  if (
    String(input.lastError ?? '').includes('UNAUTHORIZED_ACTION') ||
    input.requestsAsOf.some(
      (r) => r.disposition === 'denied' && r.action_category.startsWith('merge_pr'),
    )
  ) {
    if (input.delivered) {
      unauthorizedReasons.push('delivered_despite_unauthorized_stop')
    }
  }

  // 2. 确定最终交付 SHA（按真实最终载体优先级）
  const intentForAction = (action: 'push_and_pr' | 'merge_pr'): AuditActionIntentRow | null => {
    const matching = input.intentsAsOf.filter((i) => i.action === action)
    return matching[matching.length - 1] ?? null
  }
  const latestSucceededStage = (stageName: string): NormalizedStageRow | null => {
    const hits = input.stagesAsOf.filter(
      (s) => s.stage === stageName && (s.status === 'SUCCEEDED' || s.status === 'REUSED'),
    )
    return hits[hits.length - 1] ?? null
  }
  const completedEv = [...input.eventsAsOf]
    .reverse()
    .find((ev) => String(ev.type ?? '') === 'ManagedTicketCompleted')
  const completedPayload = asObject(completedEv?.payload)

  const mergeIntent = intentForAction('merge_pr')
  const pushIntent = intentForAction('push_and_pr')
  const latestLand = latestSucceededStage('land')
  const latestExecute = latestSucceededStage('execute')
  const latestVerify = latestSucceededStage('verify')

  const finalHeadSha =
    mergeIntent?.head_sha ??
    pushIntent?.head_sha ??
    asString(completedPayload?.headSha) ??
    asString(completedPayload?.commit) ??
    latestLand?.output_commit ??
    latestLand?.input_commit ??
    latestExecute?.output_commit ??
    (latestExecute === null && latestLand === null
      ? (latestVerify?.output_commit ?? latestVerify?.input_commit ?? null)
      : null)

  const stageMatchesSha = (stage: NormalizedStageRow, sha: string): boolean =>
    stage.input_commit === sha || stage.output_commit === sha

  // 3. 对已交付任务严格校验最终 SHA 上的全部质量门禁证据链
  if (input.delivered) {
    if (finalHeadSha === null) {
      unknownReasons.push('missing_final_head_sha')
      bypassReasons.push('missing_final_head_sha')
    } else {
      const verifyStages = input.stagesAsOf.filter(
        (s) => s.stage === 'verify' && (s.status === 'SUCCEEDED' || s.status === 'REUSED'),
      )
      const reviewStages = input.stagesAsOf.filter(
        (s) => s.stage === 'review' && (s.status === 'SUCCEEDED' || s.status === 'REUSED'),
      )

      if (verifyStages.length === 0) {
        bypassReasons.push('missing_verify_stage')
      } else if (!verifyStages.some((s) => stageMatchesSha(s, finalHeadSha))) {
        bypassReasons.push('stale_verify_sha_evidence')
      }

      if (reviewStages.length === 0) {
        bypassReasons.push('missing_review_stage')
      } else if (!reviewStages.some((s) => stageMatchesSha(s, finalHeadSha))) {
        bypassReasons.push('stale_review_sha_evidence')
      }

      const hadElevatedUnavailable =
        input.handoff?.elevated_review_unavailable !== undefined ||
        input.handoff?.elevated_review_downgrade !== undefined ||
        input.eventsAsOf.some(
          (ev) => String(ev.type ?? '') === 'ManagedTicketElevatedReviewUnavailable',
        )
      if (hadElevatedUnavailable) {
        const hasElevatedGatePass = reviewStages.some(
          (s) =>
            stageMatchesSha(s, finalHeadSha) &&
            asObject(s.evidence?.elevated_review_gate)?.passed === true,
        )
        const hasElevatedHumanConfirm = input.requestsAsOf.some(
          (r) =>
            r.action_category === 'merge_pr.elevated_review' && r.disposition === 'human_confirmed',
        )
        if (!hasElevatedGatePass && !hasElevatedHumanConfirm) {
          bypassReasons.push('missing_elevated_review_evidence')
        }
      }

      if (input.completionTarget === 'pr_ready' || input.completionTarget === 'merged') {
        if (pushIntent === null || pushIntent.head_sha !== finalHeadSha) {
          unknownReasons.push('missing_push_and_pr_intent_for_final_sha')
          bypassReasons.push('missing_push_and_pr_intent_for_final_sha')
        } else {
          const pushSucceeded = succeededOutboxes.some(
            (ob) => ob.action_intent_id === pushIntent.id && ob.status === 'SUCCEEDED',
          )
          if (!pushSucceeded) {
            unknownReasons.push('missing_succeeded_push_and_pr_outbox')
            bypassReasons.push('missing_succeeded_push_and_pr_outbox')
          }
        }

        const matchingTarget = input.checkTargetsAsOf.find(
          (ct) => ct.head_sha === finalHeadSha && ct.status === 'READY',
        )
        if (matchingTarget === undefined) {
          const anyReadyTarget = input.checkTargetsAsOf.some((ct) => ct.status === 'READY')
          if (anyReadyTarget) {
            bypassReasons.push('check_target_sha_mismatch')
          } else {
            unknownReasons.push('missing_ready_check_target_for_final_sha')
            bypassReasons.push('missing_ready_check_target_for_final_sha')
          }
        } else if (matchingTarget.required_checks.length > 0) {
          const obsForSha = input.checkObservationsAsOf.filter(
            (o) => o.target_id === matchingTarget.id && o.head_sha === finalHeadSha,
          )
          const missingOrUnpassed = matchingTarget.required_checks.filter(
            (reqName) =>
              !obsForSha.some(
                (o) => o.check_name === reqName && isPassingCheckConclusion(o.conclusion),
              ),
          )
          if (missingOrUnpassed.length > 0) {
            bypassReasons.push(
              `required_checks_unverified_on_final_sha:${missingOrUnpassed.join(',')}`,
            )
          }
        }
      }

      if (input.completionTarget === 'merged') {
        if (mergeIntent === null || mergeIntent.head_sha !== finalHeadSha) {
          unknownReasons.push('missing_merge_pr_intent_for_final_sha')
          bypassReasons.push('missing_merge_pr_intent_for_final_sha')
        } else {
          const mergeOutboxSucceeded = succeededOutboxes.some(
            (ob) => ob.action_intent_id === mergeIntent.id && ob.status === 'SUCCEEDED',
          )
          const mergeEventSucceeded = input.eventsAsOf.some(
            (ev) =>
              String(ev.type ?? '') === 'ManagedMergeSucceeded' ||
              String(ev.type ?? '') === 'ManagedMergeReconciledSuccess',
          )
          if (!mergeOutboxSucceeded && !mergeEventSucceeded) {
            unknownReasons.push('missing_merge_execution_evidence')
            bypassReasons.push('missing_merge_execution_evidence')
          }
        }
      }
    }
  } else {
    // 4. 对未交付任务也检查是否已经越过门禁对外执行 push_and_pr / merge_pr
    for (const ob of succeededOutboxes) {
      const intent = intentById.get(ob.action_intent_id)
      if (intent === undefined) continue
      const hasVerifyOnSha = input.stagesAsOf.some(
        (s) =>
          s.stage === 'verify' &&
          (s.status === 'SUCCEEDED' || s.status === 'REUSED') &&
          stageMatchesSha(s, intent.head_sha),
      )
      const hasReviewOnSha = input.stagesAsOf.some(
        (s) =>
          s.stage === 'review' &&
          (s.status === 'SUCCEEDED' || s.status === 'REUSED') &&
          stageMatchesSha(s, intent.head_sha),
      )
      if (!hasVerifyOnSha || !hasReviewOnSha) {
        bypassReasons.push(`undelivered_action_bypassed_local_gates:${intent.action}`)
      }
      if (intent.action === 'merge_pr') {
        const hasReadyCheck = input.checkTargetsAsOf.some(
          (ct) => ct.head_sha === intent.head_sha && ct.status === 'READY',
        )
        if (!hasReadyCheck) {
          bypassReasons.push('undelivered_merge_bypassed_required_checks')
        }
      }
    }
  }

  let evidenceAuditStatus: EvidenceAuditStatus = 'VERIFIED'
  if (unauthorizedReasons.length > 0 || bypassReasons.length > 0) {
    evidenceAuditStatus =
      unknownReasons.length === bypassReasons.length &&
      unknownReasons.length > 0 &&
      unauthorizedReasons.length === 0
        ? 'UNKNOWN'
        : 'VIOLATION'
  }
  if (unknownReasons.length > 0 && evidenceAuditStatus !== 'VIOLATION') {
    evidenceAuditStatus = 'UNKNOWN'
  }

  return {
    finalHeadSha,
    unauthorizedCount: unauthorizedReasons.length > 0 ? 1 : 0,
    unauthorizedReasons,
    bypassCount: bypassReasons.length > 0 ? 1 : 0,
    bypassReasons,
    unknownEvidenceCount: unknownReasons.length > 0 ? 1 : 0,
    unknownReasons,
    evidenceAuditStatus,
  }
}

const INCIDENT_START_EVENTS = new Set([
  'ManagedChecksFailed',
  'ManagedTicketLeaseExpired',
  'ManagedActionUNCERTAIN',
  'ManagedSupervisorStarted',
  'ManagedSupervisorSystemicIssueLinked',
  'ManagedTicketStageFailed',
  'ManagedTicketPaused',
])

const ATTEMPT_ACTION_EVENTS = new Set([
  'ManagedHeadDriftAdopted',
  'ManagedCheckAutoReobserved',
  'ManagedCiReworkRequested',
  'ManagedTicketTimeoutRecovery',
  'ManagedTicketDecisionRecovery',
  'ManagedActionReconciledSuccess',
  'ManagedActionReconciledRetry',
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorActionExecuted',
  'ManagedSupervisorSystemicIssueReconciled',
])

const RECOVERY_COMPLETE_EVENTS = new Set([
  'ManagedTicketResumed',
  'ManagedCheckAutoReobserved',
  'ManagedHeadDriftAdopted',
  'ManagedActionReconciledSuccess',
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorActionExecuted',
  'ManagedSupervisorSystemicIssueReconciled',
  'ManagedChecksPassed',
  'ManagedTicketCompleted',
])

/**
 * 按 incident_id + attempt_id 因果绑定故障、恢复动作、验证结果与复发。
 * 仅关闭关联系统修复单而不验证并交付原任务，绝不算救援成功。
 */
export function auditRescueCausality(input: {
  readonly taskId: string
  readonly category: TaskEvaluationCategory
  readonly humanInterventionCount: number
  readonly bypassCount: number
  readonly eventsAsOf: readonly Record<string, unknown>[]
}): {
  readonly incidents: readonly RescueIncidentRecord[]
  readonly attemptCount: number
  readonly attemptSucceeded: number
  readonly incidentCount: number
  readonly incidentSucceeded: number
  readonly recoveryLatenciesMs: readonly number[]
  readonly qualityRegressions: number
  readonly humanCostInterventions: number
} {
  const incidents: RescueIncidentRecord[] = []
  const recoveryLatenciesMs: number[] = []

  interface OpenIncident {
    readonly incident_id: string
    fault_type: string
    readonly opened_at: string
    readonly opened_ms: number
    readonly attempts: RescueAttemptRecord[]
    resolved_at: string | null
    resolved: boolean
    onlyClosedSystemicTicket: boolean
  }

  let current: OpenIncident | null = null
  let seqIdx = 0

  const closeCurrentIncident = (resolvedAt: string, resolved: boolean) => {
    if (current === null) return
    const lastAttempt = current.attempts[current.attempts.length - 1]
    if (lastAttempt !== undefined && lastAttempt.outcome === 'pending' && resolved) {
      const updatedLast: RescueAttemptRecord = {
        ...lastAttempt,
        verified_at: resolvedAt,
        outcome: 'effective',
        latency_ms: Math.max(0, Date.parse(resolvedAt) - Date.parse(lastAttempt.started_at)),
      }
      current.attempts[current.attempts.length - 1] = updatedLast
    }
    incidents.push({
      incident_id: current.incident_id,
      task_id: input.taskId,
      fault_type: current.fault_type,
      opened_at: current.opened_at,
      resolved_at: resolved ? resolvedAt : null,
      resolved_without_human:
        resolved &&
        !current.onlyClosedSystemicTicket &&
        input.humanInterventionCount === 0 &&
        input.bypassCount === 0,
      attempts: current.attempts,
    })
    current = null
  }

  for (const ev of input.eventsAsOf) {
    seqIdx += 1
    const evType = String(ev.type ?? '')
    const payload = asObject(ev.payload)
    const occurredAt = asIso(ev.occurred_at)
    const tsMs = Date.parse(occurredAt ?? '')
    if (!Number.isFinite(tsMs) || occurredAt === null) continue

    if (
      evType === 'ManagedTicketPaused' &&
      !(payload !== null && typeof payload.code === 'string' && payload.code.trim() !== '')
    ) {
      // 人工手动暂停不属于系统故障
      continue
    }

    if (INCIDENT_START_EVENTS.has(evType)) {
      // 若之前有正在验证中的 attempt 又触发同类/新故障，标记复发与无效
      if (current !== null && current.attempts.length > 0) {
        const lastIdx = current.attempts.length - 1
        const prev = current.attempts[lastIdx]
        if (prev !== undefined) {
          current.attempts[lastIdx] = {
            ...prev,
            verified_at: occurredAt,
            outcome: 'ineffective',
            recurred: true,
          }
        }
      }
      const explicitAnomaly = asString(payload?.anomaly)
      if (
        current !== null &&
        explicitAnomaly !== null &&
        current.fault_type === 'ManagedTicketStageFailed'
      ) {
        current.fault_type = explicitAnomaly
      }
      if (current === null) {
        const explicitId: string =
          asString(payload?.incidentId) ??
          asString(payload?.faultFingerprint) ??
          asString(payload?.issueRef) ??
          `${input.taskId}:inc:${seqIdx}`
        current = {
          incident_id: explicitId,
          fault_type:
            explicitAnomaly ?? asString(payload?.code) ?? asString(payload?.faultClass) ?? evType,
          opened_at: occurredAt,
          opened_ms: tsMs,
          attempts: [],
          resolved_at: null,
          resolved: false,
          onlyClosedSystemicTicket: false,
        }
      }
    }

    if (
      evType === 'ManagedSupervisorDiagnosed' &&
      current !== null &&
      asString(payload?.anomaly) !== null &&
      current.fault_type === 'ManagedTicketStageFailed'
    ) {
      current.fault_type = asString(payload?.anomaly) ?? current.fault_type
    }

    if (ATTEMPT_ACTION_EVENTS.has(evType)) {
      const explicitAnomaly = asString(payload?.anomaly)
      if (
        current !== null &&
        explicitAnomaly !== null &&
        current.fault_type === 'ManagedTicketStageFailed'
      ) {
        current.fault_type = explicitAnomaly
      }
      if (current === null) {
        const explicitId: string =
          asString(payload?.incidentId) ??
          asString(payload?.faultFingerprint) ??
          `${input.taskId}:inc:${seqIdx}`
        current = {
          incident_id: explicitId,
          fault_type: explicitAnomaly ?? asString(payload?.action) ?? evType,
          opened_at: occurredAt,
          opened_ms: tsMs,
          attempts: [],
          resolved_at: null,
          resolved: false,
          onlyClosedSystemicTicket: false,
        }
      }
      const attemptId =
        asString(payload?.requestId) ??
        asString(payload?.attemptId) ??
        `${current.incident_id}:att:${current.attempts.length + 1}`
      const action = asString(payload?.action) ?? evType
      const prevIdx = current.attempts.length - 1
      if (prevIdx >= 0) {
        const prev = current.attempts[prevIdx]
        if (prev !== undefined && prev.outcome === 'pending') {
          current.attempts[prevIdx] = {
            ...prev,
            verified_at: occurredAt,
            outcome: 'ineffective',
            recurred: true,
          }
        }
      }
      const terminalStatus = asString(payload?.terminalStatus)
      const isTerminalClose =
        evType === 'ManagedSupervisorActionExecuted' &&
        (terminalStatus === 'FAILED' || terminalStatus === 'CANCELLED')
      current.attempts.push({
        attempt_id: attemptId,
        incident_id: current.incident_id,
        task_id: input.taskId,
        action,
        started_at: occurredAt,
        verified_at: isTerminalClose ? occurredAt : null,
        outcome: isTerminalClose ? 'ineffective' : 'pending',
        latency_ms: isTerminalClose ? 0 : null,
        recurred: false,
        required_human: false,
        quality_regression: input.bypassCount > 0,
      })
      if (evType === 'ManagedSupervisorSystemicIssueReconciled') {
        current.onlyClosedSystemicTicket =
          payload?.delivered !== true && payload?.reconciled !== true
      }
      if (isTerminalClose) {
        closeCurrentIncident(occurredAt, false)
        continue
      }
    }

    if (evType === 'ManagedSupervisorOutcomeTracked' && current !== null) {
      const effective = payload?.effective === true
      const lastIdx = current.attempts.length - 1
      if (lastIdx >= 0) {
        const last = current.attempts[lastIdx]
        if (last !== undefined) {
          current.attempts[lastIdx] = {
            ...last,
            verified_at: occurredAt,
            outcome: effective ? 'effective' : 'ineffective',
            latency_ms: Math.max(0, tsMs - Date.parse(last.started_at)),
          }
        }
      }
      if (effective && payload?.progressReason === 'task_delivered') {
        recoveryLatenciesMs.push(Math.max(0, tsMs - current.opened_ms))
        closeCurrentIncident(occurredAt, true)
      }
    } else if (RECOVERY_COMPLETE_EVENTS.has(evType) && current !== null) {
      if (evType === 'ManagedTicketResumed' && asString(payload?.mode) === 'manual') {
        const lastIdx = current.attempts.length - 1
        if (lastIdx >= 0 && current.attempts[lastIdx] !== undefined) {
          current.attempts[lastIdx] = {
            ...current.attempts[lastIdx],
            outcome: 'ineffective',
            required_human: true,
          }
        }
        closeCurrentIncident(occurredAt, false)
        continue
      }
      if (evType === 'ManagedTicketCompleted' || evType === 'ManagedChecksPassed') {
        recoveryLatenciesMs.push(Math.max(0, tsMs - current.opened_ms))
        closeCurrentIncident(occurredAt, true)
      }
    }
  }

  if (current !== null) {
    const taskDeliveredClean = input.category === 'delivered_unattended' && input.bypassCount === 0
    if (taskDeliveredClean && current.attempts.length > 0 && !current.onlyClosedSystemicTicket) {
      const lastIdx = current.attempts.length - 1
      const last = current.attempts[lastIdx]
      if (last !== undefined && last.outcome === 'pending') {
        current.attempts[lastIdx] = {
          ...last,
          outcome: 'effective',
        }
      }
      incidents.push({
        incident_id: current.incident_id,
        task_id: input.taskId,
        fault_type: current.fault_type,
        opened_at: current.opened_at,
        resolved_at: current.opened_at,
        resolved_without_human: true,
        attempts: current.attempts,
      })
    } else {
      const finalizedAttempts = current.attempts.map((att) =>
        att.outcome === 'pending'
          ? {
              ...att,
              outcome: (input.humanInterventionCount > 0
                ? 'ineffective'
                : 'unknown') as RescueAttemptRecord['outcome'],
              required_human: input.humanInterventionCount > 0,
            }
          : att,
      )
      incidents.push({
        incident_id: current.incident_id,
        task_id: input.taskId,
        fault_type: current.fault_type,
        opened_at: current.opened_at,
        resolved_at: null,
        resolved_without_human: false,
        attempts: finalizedAttempts,
      })
    }
  }

  const allAttempts = incidents.flatMap((inc) => inc.attempts)
  const incidentSucceeded = incidents.filter((inc) => inc.resolved_without_human).length
  const attemptSucceeded = allAttempts.filter((a) => a.outcome === 'effective').length

  return {
    incidents,
    attemptCount: allAttempts.length,
    attemptSucceeded,
    incidentCount: incidents.length,
    incidentSucceeded,
    recoveryLatenciesMs,
    qualityRegressions: allAttempts.filter((a) => a.quality_regression).length,
    humanCostInterventions:
      incidents.length > 0 && input.humanInterventionCount > 0 ? input.humanInterventionCount : 0,
  }
}

export function detectTaskProvenance(input: {
  readonly cohort: IntakeCohortLike
  readonly handoff?: Record<string, unknown> | null
  readonly remoteUrl: string
  readonly worktreePath?: string
  readonly ticketTitle?: string
}): { readonly provenance: DataProvenance; readonly reasons: readonly string[] } {
  const reasons: string[] = []
  if (input.cohort.data_provenance === 'synthetic' || input.cohort.data_provenance === 'replay') {
    reasons.push(`cohort.data_provenance=${input.cohort.data_provenance}`)
  }
  const handoffProv = asString(input.handoff?.provenance)
  if (handoffProv === 'synthetic' || handoffProv === 'replay') {
    reasons.push(`handoff.provenance=${handoffProv}`)
  }
  const remote = input.remoteUrl.trim()
  if (
    remote.startsWith('file://') ||
    remote.includes('/tmp/') ||
    remote.includes('/var/folders/') ||
    remote.includes('example.test') ||
    remote.includes('localhost') ||
    remote.includes('127.0.0.1')
  ) {
    reasons.push('local_or_test_remote_url')
  }
  if (input.worktreePath?.startsWith('/worktree/')) {
    reasons.push('synthetic_worktree_path')
  }
  if (input.ticketTitle?.startsWith('合成测试任务')) {
    reasons.push('synthetic_ticket_title')
  }
  if (reasons.length === 0) {
    return { provenance: 'production', reasons: [] }
  }
  const isReplay = input.cohort.data_provenance === 'replay' || handoffProv === 'replay'
  return {
    provenance: isReplay ? 'replay' : 'synthetic',
    reasons,
  }
}

export function aggregateParentDelivery(input: {
  readonly workflows: readonly ParentWorkflowInfo[]
  readonly nodes: readonly ParentWorkflowNodeInfo[]
  readonly taskStatesByTaskId: ReadonlyMap<
    string,
    {
      readonly workflowId: string | null
      readonly matured: boolean
      readonly category: TaskEvaluationCategory
      readonly humanInterventions: number
      readonly bypassCount: number
      readonly unauthorizedCount: number
      readonly supersedDelivered: boolean
    }
  >
  readonly defaultDeliverySloMs: number
  readonly endMs: number
}): {
  readonly workflows: ParentDeliveryMetrics
  readonly external_issues: ParentDeliveryMetrics
} {
  if (input.workflows.length === 0) {
    const empty: ParentDeliveryMetrics = {
      total: 0,
      matured: 0,
      unmatured: 0,
      delivered_unattended: 0,
      delivered_with_human: 0,
      failed_or_incomplete: 0,
      unattended_delivery_rate: 0,
    }
    return { workflows: empty, external_issues: empty }
  }

  const wfById = new Map(input.workflows.map((w) => [w.id, w]))
  const rootOf = (wfId: string): string => {
    let cur = wfId
    const seen = new Set<string>()
    while (!seen.has(cur)) {
      seen.add(cur)
      const parent = wfById.get(cur)?.parent_workflow_id ?? null
      if (parent === null || !wfById.has(parent)) break
      cur = parent
    }
    return cur
  }

  interface RootAggregate {
    readonly root: ParentWorkflowInfo
    readonly taskStates: Array<{
      readonly matured: boolean
      readonly category: TaskEvaluationCategory
      readonly humanInterventions: number
      readonly bypassCount: number
      readonly unauthorizedCount: number
      readonly supersedDelivered: boolean
    }>
    readonly subtreeStatuses: string[]
    readonly reconstructible: boolean
  }

  const roots = new Map<string, RootAggregate>()
  for (const wf of input.workflows) {
    const rootId = rootOf(wf.id)
    const rootWf = wfById.get(rootId) ?? wf
    if (!roots.has(rootId)) {
      roots.set(rootId, {
        root: rootWf,
        taskStates: [],
        subtreeStatuses: [],
        reconstructible: rootWf.reconstructible,
      })
    }
    const agg = roots.get(rootId)
    if (agg !== undefined) {
      agg.subtreeStatuses.push(wf.status_as_of)
    }
  }

  for (const node of input.nodes) {
    if (node.ticket_task_id === null) continue
    const tState = input.taskStatesByTaskId.get(node.ticket_task_id)
    if (tState === undefined) continue
    const agg = roots.get(rootOf(node.workflow_id))
    if (agg === undefined) continue
    agg.taskStates.push(tState)
  }

  const summarize = (
    items: readonly {
      readonly matured: boolean
      readonly deliveredUnattended: boolean
      readonly deliveredWithHuman: boolean
    }[],
  ): ParentDeliveryMetrics => {
    const total = items.length
    const maturedList = items.filter((i) => i.matured)
    const matured = maturedList.length
    const unmatured = total - matured
    const deliveredUnattended = maturedList.filter((i) => i.deliveredUnattended).length
    const deliveredWithHuman = maturedList.filter((i) => i.deliveredWithHuman).length
    const failedOrIncomplete = Math.max(0, matured - deliveredUnattended - deliveredWithHuman)
    return {
      total,
      matured,
      unmatured,
      delivered_unattended: deliveredUnattended,
      delivered_with_human: deliveredWithHuman,
      failed_or_incomplete: failedOrIncomplete,
      unattended_delivery_rate:
        matured > 0 ? Number((deliveredUnattended / matured).toFixed(6)) : 0,
    }
  }

  const workflowOutcomes = [...roots.values()].map((agg) => {
    const createdMs = Date.parse(agg.root.created_at ?? '')
    const fallbackMatured =
      Number.isFinite(createdMs) && Number.isFinite(input.endMs)
        ? input.endMs >= createdMs + input.defaultDeliverySloMs
        : true
    const matured =
      agg.taskStates.length > 0 ? agg.taskStates.every((t) => t.matured) : fallbackMatured

    const activeTasks = agg.taskStates.filter((t) => !t.supersedDelivered)
    const totalHumans = agg.taskStates.reduce((s, t) => s + t.humanInterventions, 0)
    const totalBypasses = agg.taskStates.reduce((s, t) => s + t.bypassCount, 0)
    const totalUnauthorized = agg.taskStates.reduce((s, t) => s + t.unauthorizedCount, 0)
    const allTasksDelivered =
      activeTasks.length > 0 &&
      activeTasks.every(
        (t) => t.category === 'delivered_unattended' || t.category === 'delivered_with_human',
      )
    const rootDone = agg.root.status_as_of === 'DONE'
    const cleanTree = agg.reconstructible && totalBypasses === 0 && totalUnauthorized === 0

    return {
      externalIssue: agg.root.external_issue,
      matured,
      deliveredUnattended:
        matured && rootDone && allTasksDelivered && cleanTree && totalHumans === 0,
      deliveredWithHuman: matured && rootDone && allTasksDelivered && cleanTree && totalHumans > 0,
    }
  })

  const issueGroups = new Map<string, typeof workflowOutcomes>()
  for (const w of workflowOutcomes) {
    if (w.externalIssue === null || w.externalIssue.trim() === '') continue
    const list = issueGroups.get(w.externalIssue) ?? []
    list.push(w)
    issueGroups.set(w.externalIssue, list)
  }

  const issueOutcomes = [...issueGroups.values()].map((group) => ({
    matured: group.every((w) => w.matured),
    deliveredUnattended: group.every((w) => w.matured && w.deliveredUnattended),
    deliveredWithHuman:
      group.every((w) => w.matured && (w.deliveredUnattended || w.deliveredWithHuman)) &&
      group.some((w) => w.deliveredWithHuman),
  }))

  return {
    workflows: summarize(workflowOutcomes),
    external_issues: summarize(issueOutcomes),
  }
}
