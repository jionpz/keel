/**
 * managed ticket 全生命周期活性矩阵与纯判定策略（#373）。
 *
 * 约束：
 *   - 100% 纯模块：禁止引入 Node I/O、数据库或环境读取，供控制面与控制台投影共同复用；
 *   - 严格区分「纯心跳（heartbeat / keepalive / lease_renewed / spawn）」与「有效业务进展」；
 *   - 覆盖全部非终态的合法等待条件、进展期限、责任方与下一步动作，绝不误抢正常推进任务。
 */

import type { ManagedTicketStatus } from '../../contracts/managed.js'
import {
  isManualPauseError,
  parseSystemicExternalWaitIncidentId,
  parseSystemicIsolatedReason,
  SYSTEMIC_ISSUE_WAIT_PREFIX,
} from './systemic-healing-policy.js'

export { isManualPauseError }

import { readTianwenFailoverState } from './tianwen-failover-policy.js'

export type LivenessOwner =
  | 'ticket_worker'
  | 'action_gateway'
  | 'check_gateway'
  | 'merge_controller'
  | 'workflow_archive'
  | 'tianwen_decision'
  | 'tianwen_supervisor'
  | 'systemic_reconciler'
  | 'human_operator'
  | 'none'

export type LivenessState = 'active' | 'valid_wait' | 'expired_wait' | 'anomalous' | 'terminal'

export type LivenessAnomalyKind =
  | 'uncertain_action'
  | 'stale_outbox_wait'
  | 'orphaned_gateway_wait'
  | 'pr_checks_failed'
  | 'missing_check_target'
  | 'stale_check_target'
  | 'desynced_check_ready'
  | 'stalled_pr_ready'
  | 'orphaned_waiting_human'
  | 'recheck_waiting_human'
  | 'expired_decision_wait'
  | 'expired_supervisor_decision'
  | 'expired_lease_stall'
  | 'heartbeat_only_stall'
  | 'ready_repeated_failure'
  | 'ready_budget_exhausted'
  | 'worktree_anomaly'
  | 'model_or_harness_fault'
  | 'repeated_stage_failure'
  | 'stalled_paused'

export interface LivenessThresholds {
  /** RUNNING 状态下仅续约/纯心跳但无有效进展的判定阈值（毫秒）。 */
  readonly runningNoProgressMs: number
  /** outbox PENDING 超期未推进判定阈值（毫秒）。 */
  readonly outboxPendingStaleMs: number
  /** outbox LEASED 租约过期后的宽限期（毫秒），避免抢占正常重领。 */
  readonly outboxLeasedGraceMs: number
  /** WAITING_GATEWAY / MERGING 缺失在途 outbox 的宽限期（毫秒）。 */
  readonly gatewayMissingOutboxGraceMs: number
  /** PR_OPENED / CHECKING 缺少 check target 或与 READY 脱节的宽限期（毫秒）。 */
  readonly checkMissingTargetGraceMs: number
  /** check target 超过截止时间后的宽限期（毫秒），优先留给 check-gateway 正常结算。 */
  readonly checkStaleGraceMs: number
  /** PR_READY（merged 目标）等待 merge_controller 入队的宽限期（毫秒）。 */
  readonly prReadyMergeGraceMs: number
  /** MERGED 等待 workflow-archive 归档的宽限期（毫秒）。 */
  readonly mergedArchiveGraceMs: number
  /** PROCESSING 决策租约过期后的宽限期（毫秒）。 */
  readonly decisionProcessingGraceMs: number
  /** SYSTEMIC_ISSUE_WAIT 系统依赖等待的最大展示期限（毫秒）。 */
  readonly systemicWaitMaxMs: number
}

export const DEFAULT_LIVENESS_THRESHOLDS: LivenessThresholds = {
  runningNoProgressMs: 30 * 60 * 1000,
  outboxPendingStaleMs: 10 * 60 * 1000,
  outboxLeasedGraceMs: 60 * 1000,
  gatewayMissingOutboxGraceMs: 60 * 1000,
  checkMissingTargetGraceMs: 2 * 60 * 1000,
  checkStaleGraceMs: 5 * 60 * 1000,
  prReadyMergeGraceMs: 5 * 60 * 1000,
  mergedArchiveGraceMs: 5 * 60 * 1000,
  decisionProcessingGraceMs: 60 * 1000,
  systemicWaitMaxMs: 7 * 24 * 60 * 60 * 1000,
}

export interface LifecycleLivenessRule {
  readonly status: ManagedTicketStatus
  readonly validWaitCondition: string
  readonly deadlineRule: string
  readonly owner: LivenessOwner
  readonly expiredNextAction: string
}

/**
 * 全生命周期活性清单（状态 × 合法等待条件 × 进展期限 × 责任方 × 下一步）。
 */
export const LIFECYCLE_LIVENESS_MATRIX: readonly LifecycleLivenessRule[] = [
  {
    status: 'READY',
    validWaitCondition: 'attempts < max_attempts 且处于 infra_backoff 冷却期或排队等待 worker 认领',
    deadlineRule: 'handoff.infra_backoff.retry_after（或立即可认领）',
    owner: 'ticket_worker',
    expiredNextAction: 'attempts 耗尽时确定性转 FAILED（MT-033）并同步工作流节点',
  },
  {
    status: 'RUNNING',
    validWaitCondition: 'lease_until > now 且距最近有效进展未超 runningNoProgressMs',
    deadlineRule: 'min(lease_until, last_meaningful_progress_at + runningNoProgressMs)',
    owner: 'ticket_worker',
    expiredNextAction: '租约过期交天问/确定性恢复；纯心跳无进展围栏转 PAUSED 并释放旧租约',
  },
  {
    status: 'WAITING_HUMAN',
    validWaitCondition:
      '存在未过 expires_at 的有效活跃 DecisionRequest（OPEN/PROCESSING/WAITING_HUMAN）',
    deadlineRule: 'decision.expires_at（PROCESSING 监督请求另受 lease_until + grace 约束）',
    owner: 'human_operator',
    expiredNextAction: '孤立/过期决策取消旧请求并转 PAUSED 重新评估，或交天问继续处理',
  },
  {
    status: 'WAITING_GATEWAY',
    validWaitCondition: '存在未超期的 PENDING / LEASED / 未过期 EXECUTING outbox 动作',
    deadlineRule: 'outbox.lease_until 或 outbox(next_attempt_at/created_at) + outboxPendingStaleMs',
    owner: 'action_gateway',
    expiredNextAction:
      '先对账 UNCERTAIN/过期 EXECUTING，重置超期 LEASED/PENDING，孤立缺失转 PAUSED',
  },
  {
    status: 'PAUSED',
    validWaitCondition:
      '人工显式暂停（PAUSED:/无 code 暂停事件）、SYSTEMIC_ISSUE_WAIT:#<N> 或 SYSTEMIC_EXTERNAL_WAIT:<id>',
    deadlineRule:
      '人工暂停无自动截止；系统依赖等待展示 wait_deadline_at 或 linked_at + systemicWaitMaxMs',
    owner: 'human_operator',
    expiredNextAction:
      '非人工/非系统等待的停滞 PAUSED 由确定性恢复或天问诊断推进；SYSTEMIC_ISOLATED 等待根因解除',
  },
  {
    status: 'PR_OPENED',
    validWaitCondition: '存在未超期且状态非 FAILED 的关联 managed_check_target',
    deadlineRule: 'COALESCE(reobserve_deadline_at, deadline_at) + checkStaleGraceMs',
    owner: 'check_gateway',
    expiredNextAction: '缺失或超期未观测时标 PAUSED / 触发确定性检查与对账',
  },
  {
    status: 'CHECKING',
    validWaitCondition: '存在活跃观测中的 managed_check_target（PENDING/CHECKING 且未超截止时间）',
    deadlineRule: 'COALESCE(reobserve_deadline_at, deadline_at) + checkStaleGraceMs',
    owner: 'check_gateway',
    expiredNextAction: '目标已 READY 则同步进 PR_READY；超期未结束转 PR_CHECKS_FAILED（MT-015）',
  },
  {
    status: 'PR_READY',
    validWaitCondition:
      'completion_target=pr_ready 等待归档，或 merged 等待 merge_controller 评估入队',
    deadlineRule: 'updated_at + prReadyMergeGraceMs',
    owner: 'merge_controller',
    expiredNextAction: '超时未入队时触发 evaluateAndQueueMergeForReadyTicket，异常阻断转 PAUSED',
  },
  {
    status: 'PR_CHECKS_FAILED',
    validWaitCondition: '处于检查失败待自动重观测或返工分派的瞬态入口',
    deadlineRule: '立即由确定性恢复 / 天问监督接手',
    owner: 'tianwen_supervisor',
    expiredNextAction: '执行 recoverFailedPrChecks（MT-059/MT-016）或交天问决策',
  },
  {
    status: 'MERGING',
    validWaitCondition: '存在未超期的 merge_pr 在途 outbox（PENDING / LEASED / 未过期 EXECUTING）',
    deadlineRule: 'outbox.lease_until 或 outbox 推进窗口',
    owner: 'action_gateway',
    expiredNextAction: '过期 EXECUTING 转 UNCERTAIN 对账，孤立缺失转 PAUSED',
  },
  {
    status: 'MERGED',
    validWaitCondition: 'PR 已远端合并，等待 workflow_archive 执行最终收口归档',
    deadlineRule: 'updated_at + mergedArchiveGraceMs',
    owner: 'workflow_archive',
    expiredNextAction: '提示/等待 workflow-archive 完成 DONE 归档门禁',
  },
]

export interface TicketLivenessProjection {
  readonly status: ManagedTicketStatus
  readonly liveness_state: LivenessState
  readonly owner: LivenessOwner
  readonly waiting_reason: string
  readonly last_meaningful_progress_at: string | null
  readonly last_heartbeat_at: string | null
  readonly deadline_at: string | null
  readonly next_eligible_action: string
  readonly next_eligible_at: string | null
  readonly anomaly: LivenessAnomalyKind | null
}

export interface TicketLivenessFacts {
  readonly status: ManagedTicketStatus
  readonly currentStage: string
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly attempts: number
  readonly maxAttempts: number
  readonly leaseToken: string | null
  readonly leaseUntil: string | null
  readonly pendingDecisionId: string | null
  readonly lastError: string | null
  readonly handoff: unknown
  readonly createdAt: string
  readonly updatedAt: string
  readonly activeDecisionStatus: string | null
  readonly activeDecisionCategory: string | null
  readonly activeDecisionExpiresAt: string | null
  readonly activeDecisionCreatedAt: string | null
  readonly hasUncertainOutbox: boolean
  readonly hasExpiredExecutingOutbox: boolean
  readonly hasInflightOutbox: boolean
  readonly latestOutboxStatus: string | null
  readonly latestOutboxAction: string | null
  readonly latestOutboxLeaseUntil: string | null
  readonly latestOutboxNextAttemptAt: string | null
  readonly latestOutboxUpdatedAt: string | null
  readonly latestOutboxCreatedAt: string | null
  readonly latestCheckTargetId: string | null
  readonly latestCheckStatus: string | null
  readonly latestCheckDeadlineAt: string | null
  readonly latestCheckReobserveDeadlineAt: string | null
  readonly latestCheckLeaseUntil: string | null
  readonly latestCheckUpdatedAt: string | null
  readonly lastMeaningfulProgressAt: string | null
  readonly lastHeartbeatAt: string | null
  readonly localVerificationDeadlineAt?: string | null
  readonly hasManualPauseEvent: boolean
  readonly worktreeAnomalyKind: 'adoptable_commit' | 'drifted' | 'missing_worktree' | null
  readonly recentFailedStageCount: number
  readonly controlGeneration?: number
  readonly waitingHumanReevalEligible?: boolean
}

export const LOCAL_VERIFICATION_PROGRESS_EVENT = 'ManagedLocalVerificationProgress'

/** 纯心跳遥测 kind 集合：这些信号只证明进程存活，不算有效业务进展。 */
export const PURE_HEARTBEAT_PROGRESS_KINDS = new Set([
  'heartbeat',
  'ping',
  'keepalive',
  'lease_renewed',
  'spawn',
  'model_stream_meta',
])

/** 代表有效业务进展的控制面事件类型。 */
export const MEANINGFUL_PROGRESS_EVENT_TYPES = [
  'ManagedTicketAttemptStarted',
  'ManagedTicketStageStarted',
  'ManagedTicketStageCompleted',
  'ManagedTicketEvidenceReused',
  'ManagedTicketCompleted',
  'ManagedTicketCommitAdopted',
  'ManagedTicketReworkRequested',
  'ManagedTicketScopeExpanded',
  'ManagedTicketDecisionDelegated',
  'ManagedTicketDecisionAnswered',
  'ManagedTicketDecisionOverridden',
  'ManagedTicketDecisionRecovery',
  'ManagedTicketResumed',
  'ManagedTicketActionQueued',
  'ManagedActionSucceeded',
  'ManagedActionReconciledSuccess',
  'ManagedActionReconciledRetry',
  'ManagedMergeQueued',
  'ManagedMergeBranchSynced',
  'ManagedChecksStarted',
  'ManagedChecksPassed',
  'ManagedCheckAutoReobserved',
  'ManagedCiReworkRequested',
  'ManagedPrReworkRequested',
  'ManagedHeadDriftAdopted',
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorActionExecuted',
  'ManagedSupervisorSystemicIssueReconciled',
] as const

const MEANINGFUL_EVENT_SET = new Set<string>(MEANINGFUL_PROGRESS_EVENT_TYPES)

export const PAUSE_LIFECYCLE_EVENT_TYPES = [
  'ManagedTicketPaused',
  'ManagedTicketResumed',
  'ManagedTicketDecisionAnswered',
  'ManagedTicketDecisionOverridden',
  'ManagedTicketDecisionDelegated',
  'ManagedSupervisorActionExecuted',
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorSystemicIssueLinked',
  'ManagedSupervisorSystemicIssueReconciled',
] as const

export function isManualPauseEventRow(
  row: { readonly type?: string | null; readonly payload?: unknown } | null | undefined,
): boolean {
  if (row?.type !== 'ManagedTicketPaused') return false
  const payload = asObject(row.payload)
  return payload === null || typeof payload.code !== 'string' || payload.code.trim() === ''
}

export function parseSystemicWaitIssueNumber(lastError: string | null | undefined): number | null {
  if (typeof lastError !== 'string' || !lastError.startsWith(SYSTEMIC_ISSUE_WAIT_PREFIX))
    return null
  const match = /^SYSTEMIC_ISSUE_WAIT:#([1-9]\d*)/.exec(lastError)
  if (match === null) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

export function isPureHeartbeatProgressKind(kind: string | null | undefined): boolean {
  if (kind === null || kind === undefined) return false
  return PURE_HEARTBEAT_PROGRESS_KINDS.has(kind.trim().toLowerCase())
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseMs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function addMsIso(baseMs: number | null, deltaMs: number): string | null {
  if (baseMs === null || !Number.isFinite(baseMs)) return null
  return new Date(baseMs + deltaMs).toISOString()
}

function maxIso(candidates: readonly (string | null | undefined)[]): string | null {
  let bestMs = Number.NEGATIVE_INFINITY
  let bestIso: string | null = null
  for (const item of candidates) {
    const ms = parseMs(item)
    if (ms !== null && ms > bestMs) {
      bestMs = ms
      bestIso = new Date(ms).toISOString()
    }
  }
  return bestIso
}

function extractInfraRetryAfter(handoff: unknown): string | null {
  const root = asObject(handoff)
  const backoff = asObject(root?.infra_backoff)
  const raw = backoff?.retry_after
  return typeof raw === 'string' && parseMs(raw) !== null ? raw : null
}

function extractSystemicWaitInfo(handoff: unknown): {
  readonly linkedAt: string | null
  readonly waitDeadlineAt: string | null
  readonly nextProbeAt: string | null
} {
  const root = asObject(handoff)
  const sup = asObject(root?.supervision)
  const wait = asObject(sup?.systemic_wait)
  const linked = wait?.linked_at
  const deadline = wait?.wait_deadline_at
  const probe = wait?.next_probe_at
  return {
    linkedAt: typeof linked === 'string' && parseMs(linked) !== null ? linked : null,
    waitDeadlineAt: typeof deadline === 'string' && parseMs(deadline) !== null ? deadline : null,
    nextProbeAt: typeof probe === 'string' && parseMs(probe) !== null ? probe : null,
  }
}

export function normalizedErrorCode(lastError: string | null | undefined): string {
  if (typeof lastError !== 'string' || lastError.trim() === '') return 'UNKNOWN'
  const head = lastError.split(/[:\n\s]/, 1)[0]?.trim() ?? 'UNKNOWN'
  return head.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'UNKNOWN'
}

/**
 * 从持久 stage / event / outbox / check 记录中计算：
 * - `lastMeaningfulProgressAt`（忽略纯心跳事件）
 * - `lastHeartbeatAt`（包含所有 ManagedTicketProgress 与活动心跳）
 */
export function computeMeaningfulProgressFromRecords(input: {
  readonly taskCreatedAt: string
  readonly stages: readonly {
    readonly started_at?: string | null
    readonly ended_at?: string | null
  }[]
  readonly events: readonly {
    readonly type: string
    readonly payload?: unknown
    readonly occurred_at?: string | null
  }[]
  readonly outboxes?: readonly {
    readonly status: string
    readonly updated_at?: string | null
  }[]
  readonly checkTargets?: readonly {
    readonly last_observed_at?: string | null
  }[]
}): {
  readonly lastMeaningfulProgressAt: string | null
  readonly lastHeartbeatAt: string | null
} {
  const meaningfulCandidates: (string | null | undefined)[] = [input.taskCreatedAt]
  const heartbeatCandidates: (string | null | undefined)[] = []

  for (const st of input.stages) {
    meaningfulCandidates.push(st.ended_at ?? st.started_at ?? null)
  }
  for (const ev of input.events) {
    if (MEANINGFUL_EVENT_SET.has(ev.type)) {
      meaningfulCandidates.push(ev.occurred_at ?? null)
    } else if (ev.type === LOCAL_VERIFICATION_PROGRESS_EVENT) {
      const payload = asObject(ev.payload)
      if (payload?.phase === 'finished' && typeof payload.exitCode === 'number') {
        meaningfulCandidates.push(ev.occurred_at)
      }
    } else if (ev.type === 'ManagedTicketProgress') {
      const payload = asObject(ev.payload)
      const kind = typeof payload?.kind === 'string' ? payload.kind : null
      const observedAt =
        ev.occurred_at ?? (typeof payload?.observedAt === 'string' ? payload.observedAt : null)
      heartbeatCandidates.push(observedAt)
      if (!isPureHeartbeatProgressKind(kind)) {
        meaningfulCandidates.push(observedAt)
      }
    }
  }
  for (const ob of input.outboxes ?? []) {
    if (ob.status === 'SUCCEEDED') {
      meaningfulCandidates.push(ob.updated_at ?? null)
    }
  }
  for (const ct of input.checkTargets ?? []) {
    meaningfulCandidates.push(ct.last_observed_at ?? null)
  }

  return {
    lastMeaningfulProgressAt: maxIso(meaningfulCandidates),
    lastHeartbeatAt: maxIso(heartbeatCandidates),
  }
}

/**
 * 判断单个 managed ticket 在 `nowIso` 时刻的活性、责任方、等待原因、期限与下一步动作。
 */
export function evaluateTicketLiveness(
  facts: TicketLivenessFacts,
  nowIso: string,
  overrides: Partial<LivenessThresholds> = {},
): TicketLivenessProjection {
  const thresholds: LivenessThresholds = { ...DEFAULT_LIVENESS_THRESHOLDS, ...overrides }
  const nowMs = parseMs(nowIso) ?? 0
  const lastMeaningful = facts.lastMeaningfulProgressAt ?? facts.createdAt
  const updatedMs = parseMs(facts.updatedAt) ?? nowMs

  if (facts.status === 'DONE' || facts.status === 'FAILED' || facts.status === 'CANCELLED') {
    return {
      status: facts.status,
      liveness_state: 'terminal',
      owner: 'none',
      waiting_reason: `任务已到达终态 ${facts.status}`,
      last_meaningful_progress_at: lastMeaningful,
      last_heartbeat_at: facts.lastHeartbeatAt,
      deadline_at: null,
      next_eligible_action: 'none',
      next_eligible_at: null,
      anomaly: null,
    }
  }

  // 显式人工暂停优先级高于一般异常判定（绝不擅自恢复）
  if (
    isManualPauseError(facts.lastError) ||
    (facts.status === 'PAUSED' && facts.hasManualPauseEvent)
  ) {
    return {
      status: facts.status,
      liveness_state: 'valid_wait',
      owner: 'human_operator',
      waiting_reason: '人工显式暂停，等待操作者恢复',
      last_meaningful_progress_at: lastMeaningful,
      last_heartbeat_at: facts.lastHeartbeatAt,
      deadline_at: null,
      next_eligible_action: 'wait_for_human_resume',
      next_eligible_at: null,
      anomaly: null,
    }
  }

  // UNCERTAIN 或已过期 EXECUTING outbox 优先对账
  if (facts.hasUncertainOutbox || facts.hasExpiredExecutingOutbox) {
    return {
      status: facts.status,
      liveness_state: 'anomalous',
      owner: 'tianwen_supervisor',
      waiting_reason: facts.hasUncertainOutbox
        ? '存在 UNCERTAIN 外部动作等待远端对账'
        : '存在 EXECUTING 租约已过期的外部动作待转 UNCERTAIN 对账',
      last_meaningful_progress_at: lastMeaningful,
      last_heartbeat_at: facts.lastHeartbeatAt,
      deadline_at: facts.latestOutboxLeaseUntil,
      next_eligible_action: 'reconcile_uncertain_outbox',
      next_eligible_at: nowIso,
      anomaly: 'uncertain_action',
    }
  }

  switch (facts.status) {
    case 'READY': {
      const rfObj = asObject(asObject(facts.handoff)?.repeated_failure)
      if (
        rfObj !== null &&
        typeof rfObj.detected_at_generation === 'number' &&
        (facts.controlGeneration === undefined ||
          rfObj.detected_at_generation === facts.controlGeneration)
      ) {
        const rfStage = typeof rfObj.stage === 'string' ? rfObj.stage : facts.currentStage
        const rfCount = typeof rfObj.consecutive_count === 'number' ? rfObj.consecutive_count : 2
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: `阶段 ${rfStage} 连续 ${rfCount} 次同指纹失败且无新提交，等待天问切换策略`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'supervisor_recovery',
          next_eligible_at: nowIso,
          anomaly: 'ready_repeated_failure',
        }
      }
      if (facts.attempts >= facts.maxAttempts) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: `阶段尝试次数已耗尽（${facts.attempts}/${facts.maxAttempts}）但仍停留在 READY`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'fail_budget_exhausted_ready',
          next_eligible_at: nowIso,
          anomaly: 'ready_budget_exhausted',
        }
      }
      const retryAfter = extractInfraRetryAfter(facts.handoff)
      const retryAfterMs = parseMs(retryAfter)
      const inBackoff = retryAfterMs !== null && retryAfterMs > nowMs
      return {
        status: facts.status,
        liveness_state: inBackoff ? 'valid_wait' : 'active',
        owner: 'ticket_worker',
        waiting_reason: inBackoff
          ? `基础设施退避冷却中，等待 ${retryAfter} 后重试`
          : `已在 ${facts.currentStage} 阶段就绪，等待 worker 认领执行`,
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: retryAfter,
        next_eligible_action: 'claim_stage',
        next_eligible_at: inBackoff ? retryAfter : nowIso,
        anomaly: null,
      }
    }

    case 'RUNNING':
      return runningTicketLiveness(
        { ...facts, hasLease: facts.leaseToken !== null },
        lastMeaningful,
        nowIso,
        thresholds.runningNoProgressMs,
      )

    case 'WAITING_HUMAN': {
      const hasActiveDecision =
        facts.pendingDecisionId !== null &&
        facts.activeDecisionStatus !== null &&
        ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(facts.activeDecisionStatus)
      if (!hasActiveDecision) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: '处于 WAITING_HUMAN 但缺失有效的活跃 DecisionRequest',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'rescue_orphaned_waiting_human',
          next_eligible_at: nowIso,
          anomaly: 'orphaned_waiting_human',
        }
      }
      const expiresAtMs = parseMs(facts.activeDecisionExpiresAt)
      if (expiresAtMs !== null && expiresAtMs <= nowMs) {
        return {
          status: facts.status,
          liveness_state: 'expired_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '活跃 DecisionRequest 已过 expires_at 截止时间',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.activeDecisionExpiresAt,
          next_eligible_action: 'expire_stale_decision_request',
          next_eligible_at: nowIso,
          anomaly: 'expired_decision_wait',
        }
      }
      if (facts.activeDecisionStatus === 'PROCESSING') {
        const leaseMs = parseMs(facts.leaseUntil)
        const leaseActive = facts.leaseToken !== null && leaseMs !== null && leaseMs > nowMs
        const isSupervisorReq = facts.activeDecisionCategory === 'supervisor_recovery'
        if (
          isSupervisorReq &&
          !leaseActive &&
          updatedMs + thresholds.decisionProcessingGraceMs <= nowMs
        ) {
          return {
            status: facts.status,
            liveness_state: 'expired_wait',
            owner: 'tianwen_supervisor',
            waiting_reason: '天问监督 PROCESSING 租约已过期，可能在上轮诊断中崩溃',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at:
              facts.leaseUntil ?? addMsIso(updatedMs, thresholds.decisionProcessingGraceMs),
            next_eligible_action: 'recover_expired_supervisor_decision',
            next_eligible_at: nowIso,
            anomaly: 'expired_supervisor_decision',
          }
        }
        const ticketFailover = readTianwenFailoverState(asObject(facts.handoff)?.tianwen_failover)
        if (ticketFailover?.isolated_at !== null && ticketFailover?.isolated_at !== undefined) {
          return {
            status: facts.status,
            liveness_state: 'anomalous',
            owner: 'human_operator',
            waiting_reason: '天问决策模型长期不可用或超预算，已隔离等待配置恢复或人工裁决',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: null,
            next_eligible_action: 'fix_model_or_answer_decision',
            next_eligible_at: null,
            anomaly: 'model_or_harness_fault',
          }
        }
        const ticketRetryMs = parseMs(ticketFailover?.next_retry_at)
        if (ticketFailover !== null && ticketRetryMs !== null && ticketRetryMs > nowMs) {
          return {
            status: facts.status,
            liveness_state: 'valid_wait',
            owner: 'tianwen_decision',
            waiting_reason: `天问决策模型冷却等待中（${ticketFailover.last_failure_category ?? 'transient'}），到期后自动重试`,
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: ticketFailover.next_retry_at,
            next_eligible_action: 'retry_tianwen_decision',
            next_eligible_at: ticketFailover.next_retry_at,
            anomaly: null,
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_decision',
          waiting_reason: '天问正在处理待决请求',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.leaseUntil ?? facts.activeDecisionExpiresAt,
          next_eligible_action: 'tick_tianwen_decision',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      if (facts.waitingHumanReevalEligible === true) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: '策略或事实已更新（或到达复查周期），待重新评估既有人工等待请求',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.activeDecisionExpiresAt,
          next_eligible_action: 'reevaluate_waiting_human',
          next_eligible_at: nowIso,
          anomaly: 'recheck_waiting_human',
        }
      }
      return {
        status: facts.status,
        liveness_state: 'valid_wait',
        owner: 'human_operator',
        waiting_reason: '等待人工操作者裁决当前 DecisionRequest',
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: facts.activeDecisionExpiresAt,
        next_eligible_action: 'wait_for_human_decision',
        next_eligible_at: null,
        anomaly: null,
      }
    }

    case 'WAITING_GATEWAY':
    case 'MERGING': {
      if (facts.hasInflightOutbox) {
        const leasedDeadlineMs = parseMs(facts.latestOutboxLeaseUntil)
        if (
          facts.latestOutboxStatus === 'LEASED' &&
          leasedDeadlineMs !== null &&
          leasedDeadlineMs + thresholds.outboxLeasedGraceMs <= nowMs
        ) {
          return {
            status: facts.status,
            liveness_state: 'expired_wait',
            owner: 'tianwen_supervisor',
            waiting_reason: 'outbox LEASED 租约过期且长期未重领推进',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: addMsIso(leasedDeadlineMs, thresholds.outboxLeasedGraceMs),
            next_eligible_action: 'requeue_stale_leased_outbox',
            next_eligible_at: nowIso,
            anomaly: 'stale_outbox_wait',
          }
        }
        if (facts.latestOutboxStatus === 'PENDING') {
          const anchorMs =
            parseMs(facts.latestOutboxNextAttemptAt) ??
            parseMs(facts.latestOutboxCreatedAt) ??
            parseMs(facts.latestOutboxUpdatedAt)
          if (anchorMs !== null && anchorMs + thresholds.outboxPendingStaleMs <= nowMs) {
            return {
              status: facts.status,
              liveness_state: 'expired_wait',
              owner: 'tianwen_supervisor',
              waiting_reason: 'PENDING outbox 动作超过等待期限仍未执行',
              last_meaningful_progress_at: lastMeaningful,
              last_heartbeat_at: facts.lastHeartbeatAt,
              deadline_at: addMsIso(anchorMs, thresholds.outboxPendingStaleMs),
              next_eligible_action: 'requeue_stale_pending_outbox',
              next_eligible_at: nowIso,
              anomaly: 'stale_outbox_wait',
            }
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'action_gateway',
          waiting_reason:
            facts.status === 'MERGING'
              ? '自动合并动作已在 outbox 队列中，等待网关执行'
              : '推送/建 PR 动作已在 outbox 队列中，等待网关执行',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at:
            facts.latestOutboxLeaseUntil ??
            addMsIso(
              parseMs(facts.latestOutboxNextAttemptAt) ?? parseMs(facts.latestOutboxCreatedAt),
              thresholds.outboxPendingStaleMs,
            ),
          next_eligible_action: 'run_action_gateway',
          next_eligible_at: facts.latestOutboxNextAttemptAt,
          anomaly: null,
        }
      }

      const missingDeadlineMs = updatedMs + thresholds.gatewayMissingOutboxGraceMs
      if (nowMs >= missingDeadlineMs) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: `处于 ${facts.status} 但无在途 outbox 动作且超过宽限期`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: new Date(missingDeadlineMs).toISOString(),
          next_eligible_action: 'reconcile_orphaned_gateway_wait',
          next_eligible_at: nowIso,
          anomaly: 'orphaned_gateway_wait',
        }
      }
      return {
        status: facts.status,
        liveness_state: 'valid_wait',
        owner: 'action_gateway',
        waiting_reason: `正在等待 ${facts.status} 动作结算`,
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: new Date(missingDeadlineMs).toISOString(),
        next_eligible_action: 'run_action_gateway',
        next_eligible_at: null,
        anomaly: null,
      }
    }

    case 'PR_OPENED':
    case 'CHECKING': {
      if (facts.latestCheckTargetId === null) {
        const missingDeadlineMs = updatedMs + thresholds.checkMissingTargetGraceMs
        if (nowMs >= missingDeadlineMs) {
          return {
            status: facts.status,
            liveness_state: 'anomalous',
            owner: 'tianwen_supervisor',
            waiting_reason: `处于 ${facts.status} 但缺少关联的 managed_check_target`,
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: new Date(missingDeadlineMs).toISOString(),
            next_eligible_action: 'pause_missing_check_target',
            next_eligible_at: nowIso,
            anomaly: 'missing_check_target',
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'check_gateway',
          waiting_reason: 'PR 已创建，等待初始化 check target',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: new Date(missingDeadlineMs).toISOString(),
          next_eligible_action: 'run_check_gateway',
          next_eligible_at: null,
          anomaly: null,
        }
      }

      if (facts.latestCheckStatus === 'FAILED') {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'tianwen_supervisor',
          waiting_reason: '关联 check target 已标记 FAILED 但任务状态尚未推进',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.latestCheckReobserveDeadlineAt ?? facts.latestCheckDeadlineAt,
          next_eligible_action: 'reconcile_stale_check_target',
          next_eligible_at: nowIso,
          anomaly: 'stale_check_target',
        }
      }

      if (facts.latestCheckStatus === 'READY') {
        const desyncDeadlineMs =
          (parseMs(facts.latestCheckUpdatedAt) ?? updatedMs) + thresholds.checkMissingTargetGraceMs
        if (nowMs >= desyncDeadlineMs) {
          return {
            status: facts.status,
            liveness_state: 'anomalous',
            owner: 'tianwen_supervisor',
            waiting_reason: 'check target 已 READY 但任务仍停留在检查态',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: new Date(desyncDeadlineMs).toISOString(),
            next_eligible_action: 'sync_ready_check_target',
            next_eligible_at: nowIso,
            anomaly: 'desynced_check_ready',
          }
        }
      }

      const effectiveCheckDeadlineMs = parseMs(
        facts.latestCheckReobserveDeadlineAt ?? facts.latestCheckDeadlineAt,
      )
      const checkLeaseMs = parseMs(facts.latestCheckLeaseUntil)
      const checkLeaseActive = checkLeaseMs !== null && checkLeaseMs > nowMs
      if (
        effectiveCheckDeadlineMs !== null &&
        !checkLeaseActive &&
        effectiveCheckDeadlineMs + thresholds.checkStaleGraceMs <= nowMs
      ) {
        return {
          status: facts.status,
          liveness_state: 'expired_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: 'PR required checks 观测已超过截止时间仍未收敛',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: addMsIso(effectiveCheckDeadlineMs, thresholds.checkStaleGraceMs),
          next_eligible_action: 'timeout_stale_check_target',
          next_eligible_at: nowIso,
          anomaly: 'stale_check_target',
        }
      }

      return {
        status: facts.status,
        liveness_state: 'valid_wait',
        owner: 'check_gateway',
        waiting_reason: '正在观测 PR required checks 结果',
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at:
          addMsIso(effectiveCheckDeadlineMs, thresholds.checkStaleGraceMs) ??
          facts.latestCheckDeadlineAt,
        next_eligible_action: 'run_check_gateway',
        next_eligible_at: null,
        anomaly: null,
      }
    }

    case 'PR_READY': {
      if (facts.completionTarget !== 'merged') {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'workflow_archive',
          waiting_reason: 'PR 已就绪（目标 pr_ready），等待工作流归档收口',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: addMsIso(updatedMs, thresholds.mergedArchiveGraceMs),
          next_eligible_action: 'archive_pr_ready_node',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      if (facts.pendingDecisionId !== null || facts.hasInflightOutbox) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: facts.pendingDecisionId !== null ? 'human_operator' : 'action_gateway',
          waiting_reason:
            facts.pendingDecisionId !== null
              ? 'PR_READY 等待红线/加审人工裁决'
              : 'PR_READY 已有合并动作在途',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.activeDecisionExpiresAt,
          next_eligible_action:
            facts.pendingDecisionId !== null ? 'wait_for_human_decision' : 'run_action_gateway',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      const mergeGraceDeadlineMs = updatedMs + thresholds.prReadyMergeGraceMs
      if (nowMs >= mergeGraceDeadlineMs) {
        return {
          status: facts.status,
          liveness_state: 'expired_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: 'PR_READY 长时间未入队自动合并（可能存在现场冲突或门禁阻塞）',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: new Date(mergeGraceDeadlineMs).toISOString(),
          next_eligible_action: 'evaluate_stalled_pr_ready_merge',
          next_eligible_at: nowIso,
          anomaly: 'stalled_pr_ready',
        }
      }
      return {
        status: facts.status,
        liveness_state: 'valid_wait',
        owner: 'merge_controller',
        waiting_reason: 'required checks 已通过，等待评估红线并入队自动合并',
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: new Date(mergeGraceDeadlineMs).toISOString(),
        next_eligible_action: 'evaluate_and_queue_merge',
        next_eligible_at: null,
        anomaly: null,
      }
    }

    case 'PR_CHECKS_FAILED': {
      const hasActiveDecision =
        facts.pendingDecisionId !== null &&
        facts.activeDecisionStatus !== null &&
        ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(facts.activeDecisionStatus)
      if (hasActiveDecision) {
        const expiresAtMs = parseMs(facts.activeDecisionExpiresAt)
        if (expiresAtMs !== null && expiresAtMs <= nowMs) {
          return {
            status: facts.status,
            liveness_state: 'expired_wait',
            owner: 'tianwen_supervisor',
            waiting_reason: 'PR_CHECKS_FAILED 关联决策已过期',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: facts.activeDecisionExpiresAt,
            next_eligible_action: 'expire_stale_decision_request',
            next_eligible_at: nowIso,
            anomaly: 'expired_decision_wait',
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'human_operator',
          waiting_reason: 'PR 检查失败已升级等待人工裁决',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.activeDecisionExpiresAt,
          next_eligible_action: 'wait_for_human_decision',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      return {
        status: facts.status,
        liveness_state: 'anomalous',
        owner: 'tianwen_supervisor',
        waiting_reason: 'PR required checks 失败，待执行确定性重观测/返工或天问诊断',
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: null,
        next_eligible_action: 'recover_failed_pr_checks',
        next_eligible_at: nowIso,
        anomaly: 'pr_checks_failed',
      }
    }

    case 'MERGED': {
      const archiveDeadlineMs = updatedMs + thresholds.mergedArchiveGraceMs
      return {
        status: facts.status,
        liveness_state: nowMs >= archiveDeadlineMs ? 'expired_wait' : 'valid_wait',
        owner: 'workflow_archive',
        waiting_reason: 'PR 已合并，等待 workflow_archive 完成节点归档与闭环',
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: new Date(archiveDeadlineMs).toISOString(),
        next_eligible_action: 'archive_merged_node',
        next_eligible_at: nowMs >= archiveDeadlineMs ? nowIso : null,
        anomaly: null,
      }
    }

    case 'PAUSED': {
      const supObj = asObject(asObject(facts.handoff)?.supervision)
      if (
        typeof facts.lastError === 'string' &&
        facts.lastError.startsWith('OWNER_BUDGET_EXHAUSTED:')
      ) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'human_operator',
          waiting_reason: '所有者总预算已耗尽并安全暂停，调高或移除预算上限后自动恢复',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'wait_for_owner_budget',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      if (
        typeof facts.lastError === 'string' &&
        facts.lastError.startsWith('SCOPE_FOLLOWUP_WORKFLOW:')
      ) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '已生成受控跨工作流技术扩圈子工作流，等待子流程衔接推进',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'wait_for_scope_followup_workflow',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      if (
        typeof facts.lastError === 'string' &&
        facts.lastError.startsWith('REPLAN_CHILD_WORKFLOW:')
      ) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '已生成受控重规划拆分子工作流，等待全部子票交付完成后收口',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'reconcile_replan_child_workflow',
          next_eligible_at: null,
          anomaly: null,
        }
      }
      if (typeof facts.lastError === 'string' && facts.lastError.startsWith('DEPENDENCY_WAIT:')) {
        const depWait = asObject(supObj?.dependency_wait)
        const targetId =
          typeof depWait?.target_task_id === 'string' && depWait.target_task_id.trim().length > 0
            ? depWait.target_task_id
            : null
        if (targetId === null) {
          return {
            status: facts.status,
            liveness_state: 'anomalous',
            owner: 'human_operator',
            waiting_reason: 'DEPENDENCY_WAIT 缺少结构化目标任务引用，无法安全自动重观测或唤醒',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: null,
            next_eligible_action: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
            next_eligible_at: null,
            anomaly: 'stalled_paused',
          }
        }
        const deadlineAt =
          typeof depWait?.wait_deadline_at === 'string' ? depWait.wait_deadline_at : null
        const deadlineMs = parseMs(deadlineAt)
        if (deadlineMs !== null && deadlineMs <= nowMs) {
          return {
            status: facts.status,
            liveness_state: 'expired_wait',
            owner: 'tianwen_supervisor',
            waiting_reason: '依赖/热点等待到达重新观测期限，待复核持有者进展、租约与占用状态',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: deadlineAt,
            next_eligible_action: 'reobserve_dependency_wait',
            next_eligible_at: nowIso,
            anomaly: null,
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '正在等待同仓前置依赖/热点持有任务交付或释放',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: deadlineAt,
          next_eligible_action: 'reconcile_dependency_wait',
          next_eligible_at: deadlineAt,
          anomaly: null,
        }
      }
      if (
        typeof facts.lastError === 'string' &&
        facts.lastError.startsWith('DEPENDENCY_WAIT_TIMEOUT:')
      ) {
        const legacyGap = asObject(supObj?.dependency_wait_legacy_gap)
        if (legacyGap !== null) {
          return {
            status: facts.status,
            liveness_state: 'anomalous',
            owner: 'human_operator',
            waiting_reason: `旧 DEPENDENCY_WAIT_TIMEOUT 缺少可靠结构化依赖证据（${String(legacyGap.missing_evidence ?? 'unknown')}），保守拒绝自动唤醒`,
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: null,
            next_eligible_action: String(
              legacyGap.next_trigger ??
                'explicit_ticket_resume_or_cancel_after_verifying_dependency',
            ),
            next_eligible_at: null,
            anomaly: 'stalled_paused',
          }
        }
        return {
          status: facts.status,
          liveness_state: 'expired_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '旧 DEPENDENCY_WAIT_TIMEOUT 等待记录，待保守核验来源后重建或安全移交',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'reconstruct_legacy_dependency_wait',
          next_eligible_at: nowIso,
          anomaly: 'stalled_paused',
        }
      }
      if (
        typeof facts.lastError === 'string' &&
        facts.lastError.startsWith('ADAPTIVE_RESCUE_COOLDOWN:')
      ) {
        const cool = asObject(supObj?.adaptive_cooldown)
        const retryAt = typeof cool?.next_retry_at === 'string' ? cool.next_retry_at : null
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: '自适应救援冷却调度等待中，到期后由 Control 自动唤醒重排',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: retryAt,
          next_eligible_action: 'cooldown_reschedule_wakeup',
          next_eligible_at: retryAt,
          anomaly: null,
        }
      }

      const nonBiz = asObject(supObj?.non_business_exit)
      const nonBizRetryAt = typeof nonBiz?.next_retry_at === 'string' ? nonBiz.next_retry_at : null
      const nonBizRetryMs = parseMs(nonBizRetryAt)
      if (nonBiz !== null && nonBizRetryMs !== null && nonBizRetryMs > nowMs) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: `非业务故障冷却等待中（${String(nonBiz.code ?? 'transient')}），到期后自动对账或安全退出`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: nonBizRetryAt,
          next_eligible_action: 'reconcile_non_business_cooldown',
          next_eligible_at: nonBizRetryAt,
          anomaly: null,
        }
      }

      const systemicIssue = parseSystemicWaitIssueNumber(facts.lastError)
      const systemicExternalId = parseSystemicExternalWaitIncidentId(facts.lastError)
      if (systemicIssue !== null || systemicExternalId !== null) {
        const waitInfo = extractSystemicWaitInfo(facts.handoff)
        const linkedMs = parseMs(waitInfo.linkedAt) ?? updatedMs
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'systemic_reconciler',
          waiting_reason:
            systemicIssue !== null
              ? `等待系统级修复单 #${systemicIssue} 修复合入、CI、兼容版本与探针验证`
              : `等待外部依赖（${systemicExternalId}）定向健康探针恢复`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: waitInfo.waitDeadlineAt ?? addMsIso(linkedMs, thresholds.systemicWaitMaxMs),
          next_eligible_action:
            systemicIssue !== null
              ? `reconcile_systemic_issue_#${systemicIssue}`
              : `probe_external_dependency_${systemicExternalId}`,
          next_eligible_at: waitInfo.nextProbeAt,
          anomaly: null,
        }
      }

      const isolatedReason = parseSystemicIsolatedReason(facts.lastError)
      if (isolatedReason !== null) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'human_operator',
          waiting_reason: `系统性自愈验证/等待达到有界上限，已安全隔离：${isolatedReason}`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'fix_systemic_root_cause_and_reopen',
          next_eligible_at: null,
          anomaly: 'stalled_paused',
        }
      }

      const hasActiveDecision =
        facts.pendingDecisionId !== null &&
        facts.activeDecisionStatus !== null &&
        ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(facts.activeDecisionStatus)
      if (hasActiveDecision) {
        const expiresAtMs = parseMs(facts.activeDecisionExpiresAt)
        if (expiresAtMs !== null && expiresAtMs <= nowMs) {
          return {
            status: facts.status,
            liveness_state: 'expired_wait',
            owner: 'tianwen_supervisor',
            waiting_reason: 'PAUSED 关联的 DecisionRequest 已过截止时间',
            last_meaningful_progress_at: lastMeaningful,
            last_heartbeat_at: facts.lastHeartbeatAt,
            deadline_at: facts.activeDecisionExpiresAt,
            next_eligible_action: 'expire_stale_decision_request',
            next_eligible_at: nowIso,
            anomaly: 'expired_decision_wait',
          }
        }
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'human_operator',
          waiting_reason: '任务暂停且已有活跃 DecisionRequest 等待处理',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: facts.activeDecisionExpiresAt,
          next_eligible_action: 'wait_for_human_decision',
          next_eligible_at: null,
          anomaly: null,
        }
      }

      const supFailover = readTianwenFailoverState(
        asObject(asObject(facts.handoff)?.supervision)?.failover,
      )
      if (supFailover?.isolated_at !== null && supFailover?.isolated_at !== undefined) {
        return {
          status: facts.status,
          liveness_state: 'anomalous',
          owner: 'human_operator',
          waiting_reason: '天问监督模型长期不可用或超预算，已隔离等待修复配置或恢复',
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: null,
          next_eligible_action: 'fix_model_or_resume_ticket',
          next_eligible_at: null,
          anomaly: 'model_or_harness_fault',
        }
      }
      const supRetryMs = parseMs(supFailover?.next_retry_at)
      if (supFailover !== null && supRetryMs !== null && supRetryMs > nowMs) {
        return {
          status: facts.status,
          liveness_state: 'valid_wait',
          owner: 'tianwen_supervisor',
          waiting_reason: `天问监督模型冷却等待中（${supFailover.last_failure_category ?? 'transient'}），到期后自动重试`,
          last_meaningful_progress_at: lastMeaningful,
          last_heartbeat_at: facts.lastHeartbeatAt,
          deadline_at: supFailover.next_retry_at,
          next_eligible_action: 'retry_supervisor_diagnosis',
          next_eligible_at: supFailover.next_retry_at,
          anomaly: null,
        }
      }

      const code = normalizedErrorCode(supFailover?.original_error ?? facts.lastError)
      let anomaly: LivenessAnomalyKind = 'stalled_paused'
      if (code.startsWith('WORKTREE') || facts.worktreeAnomalyKind !== null) {
        anomaly = 'worktree_anomaly'
      } else if (
        [
          'HARNESS_UNAVAILABLE',
          'MODEL_ERROR',
          'CONTEXT_BUDGET_EXCEEDED',
          'PROTOCOL_ERROR',
          'SCHEMA_VIOLATION',
          'RUN_TIMEOUT',
        ].includes(code)
      ) {
        anomaly = 'model_or_harness_fault'
      } else if (facts.recentFailedStageCount >= 2) {
        anomaly = 'repeated_stage_failure'
      }

      return {
        status: facts.status,
        liveness_state: 'anomalous',
        owner: 'tianwen_supervisor',
        waiting_reason: `非人工暂停停滞（${code}），需要确定性恢复或天问诊断`,
        last_meaningful_progress_at: lastMeaningful,
        last_heartbeat_at: facts.lastHeartbeatAt,
        deadline_at: null,
        next_eligible_action: 'supervise_stalled_paused',
        next_eligible_at: nowIso,
        anomaly,
      }
    }
  }
}

export function runningTicketLiveness(
  facts: Pick<
    TicketLivenessFacts,
    | 'currentStage'
    | 'leaseUntil'
    | 'lastHeartbeatAt'
    | 'attempts'
    | 'maxAttempts'
    | 'localVerificationDeadlineAt'
  > & { readonly hasLease: boolean },
  lastMeaningful: string,
  nowIso: string,
  runningNoProgressMs = DEFAULT_LIVENESS_THRESHOLDS.runningNoProgressMs,
): TicketLivenessProjection {
  const nowMs = parseMs(nowIso) ?? 0
  const lastMeaningfulMs = parseMs(lastMeaningful) ?? nowMs
  const leaseUntilMs = parseMs(facts.leaseUntil)
  const leaseActive = facts.hasLease && leaseUntilMs !== null && leaseUntilMs > nowMs
  if (!leaseActive) {
    return {
      status: 'RUNNING',
      liveness_state: 'expired_wait',
      owner: 'tianwen_supervisor',
      waiting_reason: 'RUNNING 阶段租约已过期，原执行者可能崩溃或失联',
      last_meaningful_progress_at: lastMeaningful,
      last_heartbeat_at: facts.lastHeartbeatAt,
      deadline_at: facts.leaseUntil,
      next_eligible_action:
        facts.attempts >= facts.maxAttempts
          ? 'fail_expired_lease_budget_exhausted'
          : 'recover_expired_lease',
      next_eligible_at: nowIso,
      anomaly: 'expired_lease_stall',
    }
  }
  const ordinaryDeadline = lastMeaningfulMs + runningNoProgressMs
  const checkDeadline = parseMs(facts.localVerificationDeadlineAt ?? null) ?? 0
  // 有效的受控等待不改变最后业务进展，也不覆盖租约到期。
  const noProgressDeadlineMs = Math.max(ordinaryDeadline, checkDeadline)
  if (nowMs >= noProgressDeadlineMs) {
    return {
      status: 'RUNNING',
      liveness_state: 'anomalous',
      owner: 'tianwen_supervisor',
      waiting_reason: '租约仍在续期或仅见纯心跳，但超过阈值未产生有效业务进展',
      last_meaningful_progress_at: lastMeaningful,
      last_heartbeat_at: facts.lastHeartbeatAt,
      deadline_at: new Date(noProgressDeadlineMs).toISOString(),
      next_eligible_action: 'fence_heartbeat_only_stall',
      next_eligible_at: nowIso,
      anomaly: 'heartbeat_only_stall',
    }
  }
  const nextDeadline =
    leaseUntilMs !== null && leaseUntilMs < noProgressDeadlineMs
      ? facts.leaseUntil
      : new Date(noProgressDeadlineMs).toISOString()
  return {
    status: 'RUNNING',
    liveness_state: 'active',
    owner: 'ticket_worker',
    waiting_reason:
      nowMs >= ordinaryDeadline
        ? '正在等待本地验证命令结束（在原执行期限内）'
        : `正在执行 ${facts.currentStage} 阶段（持有有效租约）`,
    last_meaningful_progress_at: lastMeaningful,
    last_heartbeat_at: facts.lastHeartbeatAt,
    deadline_at: nextDeadline,
    next_eligible_action: 'continue_stage_execution',
    next_eligible_at: null,
    anomaly: null,
  }
}
