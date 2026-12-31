/**
 * 天问主动自治监督闭环主入口（#364 / #393）。
 *
 * 职责与严格单向架构分层（C2）：
 *   - 作为监督器唯一外部入口（`tickTianwenSupervisor` / `resetSupervisorScanCursor`）并保持既有公开导出兼容；
 *   - 仅协调 7 个单向步骤，具体机制委托下层单一职责子模块：
 *     - Step A (`adaptive-rescue-store.ts`): 冷却/依赖等待与受控重规划对账；
 *     - Step A2 (`adaptive-rescue-store.ts`): 自适应冷却/依赖等待/重规划子工作流对账；
 *     - Step B (`supervisor-scanner.ts`): SQL 下推候选扫描、游标分页与跨仓公平调度；
 *     - Step C (`supervisor-deterministic.ts`): 零 LLM 确定性恢复；
 *     - Step C2 (`supervisor-human-reeval.ts`): 存量 `WAITING_HUMAN` 再评估；
 *     - Step D/E/F/G (`tianwen-runner.ts` + `supervisor-actions.ts`): 预算建单 -> 只读诊断 ->
 *       Control 校验与 14 类恢复原语落盘 -> 跨任务系统根因聚合。
 */

import { randomUUID } from 'node:crypto'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import { blockPendingActionsInTx } from './action-control.js'
import { getRepoBinding } from './action-store.js'
import {
  type AdaptiveRescuePolicyConfig,
  computeStableFaultFingerprint,
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  deriveRepoOwnerBudgetCaps,
  evaluateAdaptiveRescueBudget,
  evaluateEffectiveProgress,
  evaluateOwnerBudgetGate,
  hasExplicitOwnerBudgetCap,
  type IndependentBudgetLedger,
  normalizeErrorSignature,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
  type TaskPriorityLevel,
} from './adaptive-rescue-policy.js'
import {
  computeRichProgressSnapshotInTx,
  loadVerifiedRecoveryExperienceInTx,
  readIndependentBudgetLedgerInTx,
  reconcileProactiveHotspotCoordination,
  reconcileReplanAndAdaptiveWaits,
  resetAdaptiveWaitScanCursor,
} from './adaptive-rescue-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import {
  readRootWorkflowBudgetUsageInTx,
  readTaskGitHubObservationSummaryInTx,
  readTaskObservedFacts,
} from './budget-evidence.js'
import {
  getDecisionRequest,
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
} from './decision-store.js'
import {
  hasFutureTechnicalPauseCooldown,
  type NonBusinessExitMetadata,
  readNonBusinessExitState,
} from './escalation-policy.js'
import { isManualPauseError, normalizedErrorCode } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { retrieveActiveProjectDecisionsInTx } from './project-decision-query.js'
import { settleExpiredRunningLeaseInTx } from './recovery-primitives.js'
import { readLatestObligationLedgerInTx } from './requirement-obligations.js'
import {
  buildSanitizedDiagnosisContext,
  checkSupervisorRunnableProposalShape,
  executeApprovedSupervisorActionInTx,
} from './supervisor-actions.js'
import {
  tryConvergeClosedUnmergedPrBeforeLlm,
  tryDeterministicRecovery,
} from './supervisor-deterministic.js'
import {
  buildDeterministicRecoveryOptionSpecs,
  inferInitialFaultClass,
  mergeSupervisionHandoffJson,
  type RescueHistoryEntry,
  readSupervisionState,
  SUPERVISORY_OPTION_SPECS,
  SUPERVISORY_OPTIONS,
} from './supervisor-handoff.js'
import {
  collectTaskRecoveryMenuFactsInTx,
  escalateTaskForHumanInTx,
  prepareCleanOwnerEscalationRequestInTx,
  stampSupervisorEscalationAttributionInTx,
  terminateTaskNonBusinessInTx,
  tryReevaluateWaitingHuman,
} from './supervisor-human-reeval.js'
import {
  computeSqlEpochTagInTx,
  MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT,
  recordLastServedFairness,
  resetSupervisorScanCursor as resetScannerCursor,
  SUPERVISOR_ACTION_CATEGORY,
  SUPERVISOR_DECISION_KEY,
  type SupervisorFailoverSummary,
  type SupervisorOutcomeKind,
  type SupervisorScanCursor,
  type SupervisorScanStats,
  sanitizeSupervisionText,
  selectAnomalyCandidates,
  type TianwenSupervisorDeps,
  type TianwenSupervisorOptions,
  type TianwenSupervisorTickResult,
} from './supervisor-scanner.js'
import { readTaskExternalDiagnosticStateInTx } from './task-diagnostic-snapshot.js'
import {
  buildHighAutonomyTianwenFailoverPolicy,
  classifyTianwenFailure,
  DEFAULT_TIANWEN_FAILOVER_POLICY,
  decideFailoverAction,
  type TianwenFailoverPolicy,
} from './tianwen-failover-policy.js'
import { runTianwenDecisionWithFailover } from './tianwen-runner.js'
import { validateTicketPackage } from './ticket-protocol.js'
import { assessTicketResumeWorktree } from './ticket-resume.js'
import { findParallelActiveScopeConflictsInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  listManagedTicketStagesInTx,
  ticketEvent,
} from './ticket-store.js'
import { reconcileStalledRootVerificationWithTianwen } from './workflow-root-verification.js'
import {
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  resetWorkflowWaitScanCursor,
} from './workflow-store.js'

export function resetSupervisorScanCursor(): void {
  resetScannerCursor()
  resetAdaptiveWaitScanCursor()
  resetWorkflowWaitScanCursor()
}

export {
  MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT,
  SUPERVISOR_ACTION_CATEGORY,
  SUPERVISOR_DECISION_KEY,
  type SupervisorFailoverSummary,
  type SupervisorOutcomeKind,
  type SupervisorScanCursor,
  type SupervisorScanStats,
  type TianwenSupervisorDeps,
  type TianwenSupervisorOptions,
  type TianwenSupervisorTickResult,
}

const WORKFLOW_LOCK_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200]

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 结算阶段因持续工作流锁冲突或提案格式异常未能常规提交时，在 task 行锁内释放自己仍持有的
 * `PROCESSING` 请求与租约并退回 `PAUSED`（保留原始错误、按退避安排冷却），杜绝遗留孤立
 * `WAITING_HUMAN + PROCESSING` 诱发假性 `SUPERVISOR_LEASE_EXPIRED` 空转。
 */
async function releaseUnsettledSupervisorProcessing(input: {
  readonly taskId: string
  readonly requestId: string
  readonly revision: number
  readonly attemptId: string
  readonly expectedControlGeneration: number
  readonly originalError: string | null
  readonly failoverIdempotencyKey: string
  readonly prevFailover: import('./tianwen-failover-policy.js').TianwenFailoverState | null
  readonly failoverPolicy: TianwenFailoverPolicy
  readonly runtimeCapabilityTag: string
  readonly category: import('./tianwen-failover-policy.js').TianwenFailureCategory
  readonly detail: string
  readonly now: string
  readonly lockConflictShortCooldownMs?: number
}): Promise<{
  readonly settled: boolean
  readonly kind: 'cooldown' | 'isolated'
  readonly nextRetryAt: string | null
  readonly isolatedReason: string | null
}> {
  return asRole('keel_control', async (c) => {
    // 严格遵守 #393 锁序（workflow -> task）：
    // 若非短冷却单表释放路径（可能触发 isolateWorkflowNodeOnNonBusinessExitInTx 写父 workflow），
    // 必须先以 lockWorkflowForTaskResumeInTx 校验并获取父工作流锁；遇工作流活跃租约/锁冲突时
    // 自动降级为单表短冷却释放，绝不反序加锁或覆盖运行中的工作流租约。
    let effectiveShortCooldownMs = input.lockConflictShortCooldownMs
    if (effectiveShortCooldownMs === undefined) {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, input.taskId)
      if (!wfLock.ok) {
        effectiveShortCooldownMs = 5_000
      }
    }
    const locked = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        input.taskId,
      ])
    ).rows[0]
    if (
      locked === undefined ||
      locked.status !== 'WAITING_HUMAN' ||
      locked.pending_decision_id !== input.requestId ||
      locked.pending_decision_revision !== input.revision ||
      locked.lease_token !== input.attemptId ||
      Number(locked.control_generation) !== input.expectedControlGeneration
    ) {
      return { settled: false, kind: 'cooldown', nextRetryAt: null, isolatedReason: null }
    }

    await c.query(
      `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
       WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
      [input.requestId, input.revision, input.now],
    )
    assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
    const nextGen = Number(locked.control_generation) + 1

    if (effectiveShortCooldownMs !== undefined) {
      const nowMs = Date.parse(input.now) || Date.now()
      const nextRetryAt = new Date(nowMs + effectiveShortCooldownMs).toISOString()
      const baseFailover = input.prevFailover ?? {
        idempotency_key: input.failoverIdempotencyKey,
        attempt_count: 0,
        format_retry_count: 0,
        total_cost_usd: 0,
        last_failure_category: null,
        last_error: null,
        last_failed_at: null,
        next_retry_at: null,
        cooldown_until_by_route: {},
        attempted_routes: [],
        original_error: input.originalError,
        isolated_reason: null,
        isolated_at: null,
      }
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        failover: {
          ...baseFailover,
          last_error: sanitizeSupervisionText(input.detail, 400),
          last_failed_at: input.now,
          next_retry_at: nextRetryAt,
          original_error: baseFailover.original_error ?? input.originalError,
        },
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, handoff=$4::jsonb, updated_at=$5
         WHERE id=$1`,
        [locked.id, nextGen, input.originalError, nextHandoff, input.now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverScheduled', {
        requestId: input.requestId,
        revision: input.revision,
        category: input.category,
        detail: sanitizeSupervisionText(input.detail, 400),
        nextRetryAt,
        backoffMs: effectiveShortCooldownMs,
        source: 'supervisor_workflow_lock_conflict',
      })
      return { settled: true, kind: 'cooldown', nextRetryAt, isolatedReason: null }
    }

    const decision = decideFailoverAction({
      previousState: input.prevFailover,
      idempotencyKey: input.failoverIdempotencyKey,
      category: input.category,
      detail: input.detail,
      roundCostUsd: 0,
      failedRoutes: ['supervisor_settle'],
      originalError: input.originalError,
      nowIso: input.now,
      policy: input.failoverPolicy,
    })
    if (decision.decision === 'retry_after_cooldown') {
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        failover: decision.nextState,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, handoff=$4::jsonb, updated_at=$5
         WHERE id=$1`,
        [locked.id, nextGen, input.originalError, nextHandoff, input.now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverScheduled', {
        requestId: input.requestId,
        revision: input.revision,
        category: input.category,
        detail: sanitizeSupervisionText(input.detail, 400),
        attemptCount: decision.nextState.attempt_count,
        formatRetryCount: decision.nextState.format_retry_count,
        nextRetryAt: decision.nextRetryAt,
        backoffMs: decision.backoffMs,
        source: 'supervisor_unsettled_release',
      })
      return {
        settled: true,
        kind: 'cooldown',
        nextRetryAt: decision.nextRetryAt,
        isolatedReason: null,
      }
    }

    const reasonCode =
      decision.decision === 'isolate_permanent_or_exhausted'
        ? decision.reasonCode
        : 'TIANWEN_FAILOVER_EXHAUSTED'
    const isolatedSqlEpochTag = await computeSqlEpochTagInTx(
      c,
      locked.id,
      input.runtimeCapabilityTag,
    )
    const isolatedError = sanitizeSupervisionText(`${reasonCode}: ${input.detail}`, 1000)
    const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
      failover: { ...decision.nextState, isolated_sql_epoch_tag: isolatedSqlEpochTag },
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
           control_generation=$2, lease_token=NULL, lease_until=NULL,
           last_error=$3, handoff=$4::jsonb, updated_at=$5
       WHERE id=$1`,
      [locked.id, nextGen, isolatedError, nextHandoff, input.now],
    )
    await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, isolatedError, input.now)
    await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverIsolated', {
      requestId: input.requestId,
      revision: input.revision,
      category: input.category,
      reasonCode,
      detail: sanitizeSupervisionText(input.detail, 400),
      source: 'supervisor_unsettled_release',
    })
    return { settled: true, kind: 'isolated', nextRetryAt: null, isolatedReason: reasonCode }
  })
}

export async function tickTianwenSupervisor(
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions = {},
): Promise<Result<TianwenSupervisorTickResult | null>> {
  const nowFn = deps.now ?? (() => new Date().toISOString())

  // Step A: 自适应冷却调度、跨任务依赖等待与受控重规划子工作流对账（#377）
  const pullRequestStates =
    deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
  const adaptiveWaitOutcome = await reconcileReplanAndAdaptiveWaits(nowFn(), {
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
    ...(pullRequestStates === undefined
      ? {}
      : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
  })
  if (adaptiveWaitOutcome !== null) {
    return ok({
      kind: adaptiveWaitOutcome.kind,
      taskId: adaptiveWaitOutcome.taskId,
      ...(adaptiveWaitOutcome.workflowId === undefined
        ? {}
        : { workflowId: adaptiveWaitOutcome.workflowId }),
      action: adaptiveWaitOutcome.action,
      status: adaptiveWaitOutcome.status,
      detail: adaptiveWaitOutcome.detail,
    })
  }

  // Step A3: 主动跨任务热点协调（#428）— 未启动 READY 任务与活跃热点任务重叠时主动错峰并在唤醒时快进基线
  const hotspotOutcome = await reconcileProactiveHotspotCoordination(nowFn(), {
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
  })
  if (hotspotOutcome !== null) {
    return ok({
      kind: hotspotOutcome.kind,
      taskId: hotspotOutcome.taskId,
      action: hotspotOutcome.action,
      status: hotspotOutcome.status,
      detail: hotspotOutcome.detail,
    })
  }

  // Step A4: high_autonomy 下对重复无进展/暂障耗尽的全归档根门暂停单由天问切换策略（#547）
  if (options.taskId === undefined && deps.decide !== undefined) {
    const rootStallOutcome = await reconcileStalledRootVerificationWithTianwen(
      {
        decide: deps.decide,
        ...(deps.allowedProfiles === undefined ? {} : { allowedProfiles: deps.allowedProfiles }),
      },
      nowFn,
      {
        ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
      },
    )
    if (rootStallOutcome !== null) {
      return ok({
        kind: rootStallOutcome.kind,
        workflowId: rootStallOutcome.workflowId,
        action: rootStallOutcome.action,
        status: rootStallOutcome.status,
        detail: rootStallOutcome.detail,
      })
    }
  }

  // Step B: 扫描非正常推进/非人工暂停/无活跃 DecisionRequest 的异常任务（SQL 下推 + 公平有界可续扫）
  const gitCap = await probeGitMergeProofCapability()
  const runtimeCapabilityTag = `${deps.runtimeVersion ?? readRuntimeVersion()}:${gitCap.fingerprint}`
  const { candidates, scanStats } = await asRole('keel_control', (c) =>
    selectAnomalyCandidates(c, deps, options),
  )
  if (candidates.length === 0) return ok(null)

  let deferredPrepError: KeelError | null = null
  let prSyncProbesInTick = 0
  const MAX_PR_SYNC_PROBES_PER_TICK = 4
  for (const candidate of candidates) {
    if (candidate.task.anomaly_bucket === 'waiting_human_pr_sync') {
      if (prSyncProbesInTick >= MAX_PR_SYNC_PROBES_PER_TICK) continue
      prSyncProbesInTick += 1
    }
    const preSupState = readSupervisionState(candidate.task.handoff)
    const candidateNonExpiryError =
      candidate.task.last_error !== null &&
      !candidate.task.last_error.startsWith('SUPERVISOR_LEASE_EXPIRED:')
        ? candidate.task.last_error
        : null
    const effectiveLastError =
      preSupState.failover?.original_error ??
      candidateNonExpiryError ??
      preSupState.lease_expiry?.original_error ??
      candidate.task.last_error
    const faultFingerprint = sha256CanonicalJson({
      repo_id: candidate.task.repo_id,
      anomaly: candidate.anomaly,
      stage: candidate.task.current_stage,
      error: normalizedErrorCode(effectiveLastError),
      worktree_kind: candidate.assessment?.kind ?? null,
    })

    // Step C: 先尝试零 LLM 开销的确定性恢复
    const deterministic = await tryDeterministicRecovery(candidate, faultFingerprint, deps)
    if (deterministic !== null) {
      recordLastServedFairness(options, candidate)
      return ok({ ...deterministic, scanStats })
    }
    // 锁内不能证实旧心跳候选仍异常时，留给下次扫描，不据旧标签诊断。
    if (candidate.anomaly === 'heartbeat_only_stall') continue

    // Step C2: 对存量 WAITING_HUMAN 进行策略/事实变更或定期重检查
    if (candidate.anomaly === 'recheck_waiting_human') {
      const reevaluated = await tryReevaluateWaitingHuman(candidate, deps)
      if (reevaluated !== null) {
        recordLastServedFairness(options, candidate)
        return ok({ ...reevaluated, scanStats })
      }
      continue
    }

    // 没有注入 decide 执行器时，跳过需要 LLM 监督诊断的候选项
    if (deps.decide === undefined) continue
    const closedPrBeforeLlm = await tryConvergeClosedUnmergedPrBeforeLlm(candidate, deps, nowFn())
    if (closedPrBeforeLlm !== null) {
      recordLastServedFairness(options, candidate)
      return ok({ ...closedPrBeforeLlm, scanStats })
    }
    const decideFn = deps.decide

    const prepTime = nowFn()
    const attemptId = randomUUID()
    const allowedProfiles = deps.allowedProfiles ?? []
    const failoverPolicy: TianwenFailoverPolicy = {
      ...DEFAULT_TIANWEN_FAILOVER_POLICY,
      ...(deps.failoverPolicy ?? {}),
    }
    const failoverIdempotencyKey = sha256CanonicalJson({
      task_id: candidate.task.id,
      fault_fingerprint: faultFingerprint,
      stage: candidate.task.current_stage,
    })

    // Step D: Phase 1 事务——追踪上次救援结果、检查预算与冷却窗口、创建幂等 DecisionRequest 并获取短租约
    const prepared = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return { kind: 'skip' as const }

      const task = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (task === undefined) return { kind: 'skip' as const }
      if (['DONE', 'MERGED', 'FAILED', 'CANCELLED'].includes(task.status)) {
        return { kind: 'skip' as const }
      }
      if (isManualPauseError(task.last_error)) {
        return { kind: 'skip' as const }
      }
      if (task.status === 'PAUSED' && (await hasManualPauseEventInTx(c, task.id))) {
        return { kind: 'skip' as const }
      }
      if (
        task.status === 'PAUSED' &&
        hasFutureTechnicalPauseCooldown(task.handoff, task.last_error, nowFn())
      ) {
        return { kind: 'skip' as const }
      }
      if (
        task.lease_token !== null &&
        task.lease_until !== null &&
        Date.parse(task.lease_until) > Date.parse(prepTime)
      ) {
        return { kind: 'skip' as const }
      }
      const supervision0 = readSupervisionState(task.handoff)
      const prevFailoverRaw =
        supervision0.failover?.idempotency_key === failoverIdempotencyKey
          ? supervision0.failover
          : null
      let isolatedEpochChanged = false
      if (supervision0.failover?.isolated_at) {
        const savedIsoEpoch = supervision0.failover.isolated_sql_epoch_tag ?? null
        if (savedIsoEpoch === null) {
          return { kind: 'skip' as const }
        }
        const currentIsoEpoch = await computeSqlEpochTagInTx(c, task.id, runtimeCapabilityTag)
        if (currentIsoEpoch === null || currentIsoEpoch === savedIsoEpoch) {
          return { kind: 'skip' as const }
        }
        isolatedEpochChanged = true
      }
      const prevFailover = isolatedEpochChanged ? null : prevFailoverRaw
      const activeFailoverCooldownAt = isolatedEpochChanged
        ? null
        : (supervision0.failover?.next_retry_at ?? null)
      if (
        activeFailoverCooldownAt !== null &&
        Date.parse(activeFailoverCooldownAt) > Date.parse(prepTime)
      ) {
        return { kind: 'skip' as const }
      }
      if (task.pending_decision_id !== null && task.pending_decision_revision !== null) {
        const activeReq = await getDecisionRequest(
          task.pending_decision_id,
          task.pending_decision_revision,
          c,
        )
        if (
          activeReq !== null &&
          ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(activeReq.status)
        ) {
          return { kind: 'skip' as const }
        }
      }

      const adaptiveCfg: AdaptiveRescuePolicyConfig = {
        ...DEFAULT_ADAPTIVE_RESCUE_POLICY,
        ...(deps.adaptiveRescuePolicy ?? {}),
      }
      const currentProgress = await computeRichProgressSnapshotInTx(c, task)
      const currentNonExpiryErr =
        task.last_error !== null && !task.last_error.startsWith('SUPERVISOR_LEASE_EXPIRED:')
          ? task.last_error
          : null
      const effectiveErrorForFingerprint =
        prevFailover?.original_error ??
        currentNonExpiryErr ??
        supervision0.lease_expiry?.original_error ??
        task.last_error
      const stableFaultFingerprint = computeStableFaultFingerprint({
        anomaly: candidate.anomaly,
        errorCode: currentProgress.error_code ?? normalizedErrorCode(effectiveErrorForFingerprint),
        errorSignature:
          currentProgress.error_signature ?? normalizeErrorSignature(effectiveErrorForFingerprint),
        stage: task.current_stage,
      })
      const supervision = readSupervisionState(task.handoff)
      let history: RescueHistoryEntry[] = [...(supervision.rescue_history ?? [])]
      const activeRescue = supervision.active_rescue
      const policies = await listDelegationPoliciesInTx(c, task.repo_id)
      const initialBudgetState = await readIndependentBudgetLedgerInTx(
        c,
        task,
        policies,
        history.length,
        prepTime,
        adaptiveCfg,
      )

      if (activeRescue !== undefined) {
        const progressEval = evaluateEffectiveProgress(activeRescue, currentProgress, history)
        const costDelta =
          initialBudgetState.ledger.cost_usd !== null &&
          typeof activeRescue.cost_usd_before === 'number'
            ? Number(
                Math.max(
                  0,
                  initialBudgetState.ledger.cost_usd - activeRescue.cost_usd_before,
                ).toFixed(6),
              )
            : null
        const tokensDelta =
          initialBudgetState.ledger.tokens !== null &&
          typeof activeRescue.tokens_before === 'number'
            ? Math.max(0, initialBudgetState.ledger.tokens - activeRescue.tokens_before)
            : null
        const ciPollsDelta = Math.max(
          0,
          currentProgress.check_attempts - activeRescue.check_attempts,
        )
        const tracked: RescueHistoryEntry = {
          request_id: activeRescue.request_id,
          fault_fingerprint: activeRescue.fault_fingerprint,
          ...(activeRescue.strategy_fingerprint === undefined
            ? {}
            : { strategy_fingerprint: activeRescue.strategy_fingerprint }),
          ...(activeRescue.fault_class === undefined
            ? {}
            : { fault_class: activeRescue.fault_class }),
          progress_fingerprint: activeRescue.progress_fingerprint,
          action: activeRescue.action,
          effective: progressEval.effective,
          progress_reason: progressEval.reason,
          actual_effect: progressEval.detail,
          budget_consumed: {
            cost_usd: costDelta,
            tokens: tokensDelta,
            ci_polls_delta: ciPollsDelta,
          },
          cost_usd_delta: costDelta,
          tokens_delta: tokensDelta,
          ci_polls_delta: ciPollsDelta,
          ...(currentProgress.error_signature === undefined
            ? {}
            : { error_signature: currentProgress.error_signature }),
          ...(activeRescue.declared_max_rescue_attempts === undefined
            ? {}
            : { declared_max_rescue_attempts: activeRescue.declared_max_rescue_attempts }),
          tracked_at: prepTime,
        }
        history = [...history, tracked].slice(-16)
        await ticketEvent(c, task.id, 'ManagedSupervisorOutcomeTracked', {
          requestId: tracked.request_id,
          faultFingerprint: tracked.fault_fingerprint,
          ...(tracked.strategy_fingerprint === undefined
            ? {}
            : { strategyFingerprint: tracked.strategy_fingerprint }),
          ...(tracked.fault_class === undefined ? {} : { faultClass: tracked.fault_class }),
          errorCode: currentProgress.error_code ?? 'UNKNOWN',
          action: tracked.action,
          effective: progressEval.effective,
          progressReason: progressEval.reason,
          detail: progressEval.detail,
          costUsdDelta: costDelta,
          tokensDelta,
          ciPollsDelta,
          currentProgressFingerprint: currentProgress.progress_fingerprint,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = $2::jsonb,
           updated_at = $3
           WHERE id = $1`,
          [
            task.id,
            mergeSupervisionHandoffJson(task.handoff, {
              clearActiveRescue: true,
              rescueHistory: history,
            }),
            prepTime,
          ],
        )
      }

      // 清理任何尚未被 task.pending_decision_id 引用的陈旧活跃请求，确保本次诊断可 cleanly 重开新请求
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [task.id, prepTime],
      )

      const ledger: IndependentBudgetLedger = {
        ...initialBudgetState.ledger,
        supervisory_rescue_count: Math.max(
          history.length,
          initialBudgetState.ledger.supervisory_rescue_count,
        ),
      }
      const ownerHardCaps = initialBudgetState.ownerHardCaps
      const workflowNode = await workflowNodeForTicketInTx(c, task.id)
      const verifiedExperience = await loadVerifiedRecoveryExperienceInTx(
        c,
        task.repo_id,
        stableFaultFingerprint,
        currentProgress.error_code ?? 'UNKNOWN',
      )
      const priority: TaskPriorityLevel = 'normal'
      const ownerBudgetCaps = deriveRepoOwnerBudgetCaps(policies, prepTime, {
        hardDeadlineAt: ledger.owner_hard_deadline_at ?? null,
      })
      const ownerRootUsage = hasExplicitOwnerBudgetCap(ownerBudgetCaps)
        ? await readRootWorkflowBudgetUsageInTx(c, { taskId: task.id, now: prepTime })
        : null
      const ownerBudgetGate =
        ownerRootUsage === null
          ? { exhausted: false as const }
          : evaluateOwnerBudgetGate(ownerBudgetCaps, ownerRootUsage, prepTime)

      const repoBinding = await getRepoBinding(task.repo_id, c)
      const autonomyCaps = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
      const autonomyPreset = autonomyCaps.preset
      const effectiveAssessment =
        candidate.assessment ??
        (task.current_stage === 'execute' ? await assessTicketResumeWorktree(c, task) : null)
      const hasAdoptableCommit = effectiveAssessment?.kind === 'adoptable_commit'
      const worktreeNeedsReset =
        effectiveAssessment?.kind === 'drifted' || effectiveAssessment?.kind === 'adoptable_commit'

      const canSplitWorkflow =
        workflowNode !== null &&
        (autonomyCaps.allowInPlaceScopeExpansion ||
          (
            await findParallelActiveScopeConflictsInTx(
              c,
              task.repo_id,
              task.id,
              workflowNode.scope_paths,
            )
          ).length === 0)

      const budgetDecision = evaluateAdaptiveRescueBudget({
        faultClass: inferInitialFaultClass(
          candidate.anomaly,
          currentProgress.error_code ?? 'UNKNOWN',
        ),
        faultFingerprint: stableFaultFingerprint,
        history,
        ledger,
        ownerHardCaps,
        verifiedExperience,
        priority,
        allowedProfilesCount: allowedProfiles.length,
        canSplitWorkflow,
        autonomyPreset,
        ...(effectiveAssessment === null ? {} : { hasAdoptableCommit, worktreeNeedsReset }),
        config: adaptiveCfg,
      })

      if (budgetDecision.kind === 'defer_concurrency' && !ownerBudgetGate.exhausted) {
        return { kind: 'skip' as const }
      }

      const attemptsForFingerprint = history.filter(
        (entry) => entry.fault_fingerprint === stableFaultFingerprint,
      ).length
      const totalAttempts = history.length

      // 所有者总预算或期限达到上限 -> 暂停为可恢复的 OWNER_BUDGET_EXHAUSTED，调高或取消上限后自动续跑
      const isOwnerCapDecision =
        budgetDecision.kind === 'exhausted' &&
        (budgetDecision.exit_condition === 'owner_cost_cap_exceeded' ||
          budgetDecision.exit_condition === 'owner_token_cap_exceeded' ||
          budgetDecision.exit_condition === 'owner_attempt_cap_exceeded' ||
          budgetDecision.exit_condition === 'owner_hard_deadline_exceeded' ||
          budgetDecision.exit_condition === 'owner_duration_cap_exceeded')
      if (ownerBudgetGate.exhausted || isOwnerCapDecision) {
        const pauseReason = ownerBudgetGate.exhausted
          ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${ownerBudgetGate.detail}`
          : `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${budgetDecision.reason}`
        if (task.status === 'RUNNING') {
          await settleExpiredRunningLeaseInTx(c, task, prepTime, {
            stageError: 'owner budget exhausted',
            emitLeaseExpiredEvent: false,
          })
        }
        if (task.status !== 'PAUSED') {
          assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
        }
        const nextGen = Number(task.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3,
               handoff=(COALESCE(handoff,'{}'::jsonb) #- '{supervision,active_rescue}') - 'tianwen_failover'::text,
               updated_at=$4
           WHERE id=$1`,
          [task.id, nextGen, pauseReason, prepTime],
        )
        await ticketEvent(c, task.id, 'ManagedTicketPaused', {
          reason: pauseReason,
          code: 'OWNER_BUDGET_EXHAUSTED',
          controlGeneration: nextGen,
        })
        await ticketEvent(c, task.id, 'ManagedSupervisorBudgetExhausted', {
          faultFingerprint: stableFaultFingerprint,
          attemptsForFingerprint,
          totalAttempts,
          exitCondition: ownerBudgetGate.exhausted
            ? ownerBudgetGate.dimension === 'tokens' ||
              ownerBudgetGate.dimension === 'unobservable_tokens'
              ? 'owner_token_cap_exceeded'
              : ownerBudgetGate.dimension === 'deadline'
                ? 'owner_hard_deadline_exceeded'
                : ownerBudgetGate.dimension === 'attempts'
                  ? 'owner_max_attempts_exceeded'
                  : 'owner_cost_cap_exceeded'
            : budgetDecision.exit_condition,
          exhaustionReason: pauseReason,
          budgetConsumed: ledger,
          status: 'PAUSED',
          recoverable: true,
          controlGeneration: nextGen,
        })
        return {
          kind: 'budget_exhausted' as const,
          status: 'PAUSED' as const,
          detail: pauseReason,
        }
      }

      // 超出自适应预算、策略撤销或硬上限：开启非业务退出能力时干净终结为 FAILED（绝不制造伪成功或无效等待）
      if (budgetDecision.kind === 'exhausted') {
        const isHighAutonomyNonBusiness =
          ownerHardCaps.policyAvailable &&
          autonomyCaps.autoCooldownNonBusiness &&
          !isManualPauseError(task.last_error) &&
          !(task.last_error?.startsWith('MUST_STOP') === true) &&
          !(task.last_error?.startsWith('UNAUTHORIZED_ACTION') === true)

        if (isHighAutonomyNonBusiness) {
          await blockPendingActionsInTx(
            c,
            task.id,
            `自适应监督救援达到停机条件：${budgetDecision.exit_condition}`,
            prepTime,
            { taskAlreadyLocked: true },
          )
          if (task.status === 'RUNNING') {
            await settleExpiredRunningLeaseInTx(c, task, prepTime, {
              stageError: 'supervisor rescue budget exhausted',
              emitLeaseExpiredEvent: false,
            })
            assertManagedTicketStatusTransition(task.status, 'FAILED', 'FailTicket')
          } else if (task.status === 'READY') {
            assertManagedTicketStatusTransition(task.status, 'FAILED', 'FailTicket')
          } else if (task.status === 'PAUSED' || task.status === 'WAITING_HUMAN') {
            assertManagedTicketStatusTransition(task.status, 'FAILED', 'SupervisorFailTicket')
          } else {
            const pauseTrig =
              task.status === 'MERGING'
                ? 'MergePrBlockedOrUncertain'
                : task.status === 'WAITING_GATEWAY'
                  ? 'GatewayBlockedOrFailed'
                  : 'PauseTicket'
            assertManagedTicketStatusTransition(task.status, 'PAUSED', pauseTrig)
            assertManagedTicketStatusTransition('PAUSED', 'FAILED', 'SupervisorFailTicket')
          }
          const nextGen = Number(task.control_generation) + 1
          const detail = sanitizeSupervisionText(
            `SUPERVISOR_RESCUE_BUDGET_EXHAUSTED: ${budgetDecision.reason}（原错误=${task.last_error ?? candidate.anomaly}），高自治下安全终结为 FAILED 并保留现场（计入自治分母）`,
            1500,
          )
          const exitMeta: NonBusinessExitMetadata = {
            attribution: 'no_feasible_path',
            code: 'SUPERVISOR_RESCUE_BUDGET_EXHAUSTED',
            reason: detail,
            retry_condition: 'operator_fix_or_new_task_after_root_cause_resolved',
            next_retry_at: null,
            cooldown_attempts: readNonBusinessExitState(task.handoff)?.cooldown_attempts ?? 0,
            exited_at: prepTime,
          }
          await terminateTaskNonBusinessInTx(c, task, {
            exitMeta,
            lastError: detail,
            isolateReason: detail,
            now: prepTime,
            nextGeneration: nextGen,
            clearActiveRescue: true,
            clearFailover: true,
          })
          await ticketEvent(c, task.id, 'ManagedSupervisorBudgetExhausted', {
            faultFingerprint: stableFaultFingerprint,
            attemptsForFingerprint,
            totalAttempts,
            exitCondition: budgetDecision.exit_condition,
            exhaustionReason: budgetDecision.reason,
            budgetConsumed: ledger,
            status: 'FAILED',
            nonBusinessExit: true,
            attribution: 'no_feasible_path',
            ownerOnly: false,
            controlGeneration: nextGen,
          })
          return {
            kind: 'budget_exhausted' as const,
            status: 'FAILED' as const,
            detail,
          }
        }

        const exhaustionMenuFacts = await collectTaskRecoveryMenuFactsInTx(c, task, {
          ...(effectiveAssessment?.kind ? { worktreeKind: effectiveAssessment.kind } : {}),
          allowedDiagnosticProfiles: allowedProfiles,
        })
        const exhaustionOptionSpecs = buildDeterministicRecoveryOptionSpecs(exhaustionMenuFacts)
        const exhaustionReq = await openDecisionRequestForTicket(
          {
            task_id: task.id,
            repo_id: task.repo_id,
            stage: task.current_stage,
            attempt: Math.max(1, task.attempts),
            decision_key: `${SUPERVISOR_DECISION_KEY}.exhausted.${stableFaultFingerprint.slice(0, 12)}`,
            kind: 'recovery',
            question: `${budgetDecision.reason}（原异常：${sanitizeSupervisionText(task.last_error ?? candidate.anomaly, 200)}），请选择下一步恢复动作。`,
            options: exhaustionOptionSpecs.map((s) => s.text),
            option_specs: exhaustionOptionSpecs,
            action_category: 'ticket.gate.technical_recovery',
            impact: {
              environment: 'local',
              reversibility: 'partially_reversible',
              affected_resources: [`supervisor:task:${task.id}`],
            },
            workflow_digest: task.package_digest,
            initial_status: 'WAITING_HUMAN',
          },
          prepTime,
          c,
        )
        if (!exhaustionReq.ok) return { kind: 'error' as const, error: exhaustionReq.error }
        await escalateTaskForHumanInTx(c, task, {
          request: exhaustionReq.value,
          reason: budgetDecision.exit_condition,
          operatorSummary: budgetDecision.reason,
          clearTechnicalRejection: true,
          now: prepTime,
          eventType: 'ManagedSupervisorBudgetExhausted',
          eventPayload: {
            faultFingerprint: stableFaultFingerprint,
            attemptsForFingerprint,
            totalAttempts,
            exitCondition: budgetDecision.exit_condition,
            budgetConsumed: ledger,
          },
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution: ownerHardCaps.policyAvailable
            ? 'no_feasible_path'
            : 'missing_or_denied_authority',
        })
        return {
          kind: 'budget_exhausted' as const,
          status: 'WAITING_HUMAN' as const,
          request: exhaustionReq.value,
        }
      }

      // 已结算的旧救援事实应保留；尚未开始的本轮诊断不可遗留请求、代次和租约。
      await c.query('SAVEPOINT keel_supervisor_prepare_diagnosis')
      const rejectPreparation = async (error: KeelError) => {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_prepare_diagnosis')
        await c.query('RELEASE SAVEPOINT keel_supervisor_prepare_diagnosis')
        return { kind: 'error' as const, error }
      }

      let currentStatus = task.status
      if (currentStatus === 'RUNNING') {
        assertManagedTicketStatusTransition(currentStatus, 'PAUSED', 'PauseTicket')
        await settleExpiredRunningLeaseInTx(c, task, prepTime, {
          stageError: 'owner lease expired',
          emitLeaseExpiredEvent: true,
        })
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [task.id, prepTime],
        )
        currentStatus = 'PAUSED'
      } else if (currentStatus === 'READY') {
        assertManagedTicketStatusTransition(currentStatus, 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [task.id, prepTime],
        )
        currentStatus = 'PAUSED'
      }

      const nonLeaseExpiryTaskError =
        task.last_error !== null && !task.last_error.startsWith('SUPERVISOR_LEASE_EXPIRED:')
          ? task.last_error
          : null
      const originalError =
        prevFailoverRaw?.original_error ??
        supervision0.failover?.original_error ??
        nonLeaseExpiryTaskError ??
        supervision0.lease_expiry?.original_error ??
        task.last_error
      const leaseUntil = new Date(
        (Date.parse(prepTime) || Date.now()) + failoverPolicy.leaseSeconds * 1000,
      ).toISOString()

      const opened = await openDecisionRequestForTicket(
        {
          task_id: task.id,
          repo_id: task.repo_id,
          stage: task.current_stage,
          attempt: Number(task.control_generation) * 100 + totalAttempts + 1,
          decision_key: `${SUPERVISOR_DECISION_KEY}.g${task.control_generation}`,
          kind: 'recovery',
          question: sanitizeSupervisionText(
            `任务在阶段 ${task.current_stage} 遇到异常（${candidate.anomaly}：${originalError ?? '无明确错误信息'}）。请结合证据、工作区评估与项目委托策略决定最安全的恢复方式。`,
            12000,
          ),
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          option_specs: SUPERVISORY_OPTION_SPECS,
          action_category: SUPERVISOR_ACTION_CATEGORY,
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${task.id}`],
          },
          workflow_digest: task.package_digest,
          initial_status: 'PROCESSING',
        },
        prepTime,
        c,
      )
      if (!opened.ok) return rejectPreparation(opened.error)

      if (currentStatus !== 'WAITING_HUMAN') {
        assertManagedTicketStatusTransition(
          currentStatus,
          'WAITING_HUMAN',
          currentStatus === 'PAUSED' ? 'SupervisorNeedDecision' : 'NeedHuman',
        )
      }
      const nextGen = Number(task.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN',
             pending_decision_id=$2,
             pending_decision_revision=$3,
             control_generation=$4,
             lease_token=$5,
             lease_until=$7::timestamptz,
             updated_at=$6
         WHERE id=$1`,
        [task.id, opened.value.id, opened.value.revision, nextGen, attemptId, prepTime, leaseUntil],
      )

      const pkgRow = (
        await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [
          task.package_digest,
        ])
      ).rows[0]
      const pkgParsed = validateTicketPackage(pkgRow?.body)
      if (!pkgParsed.ok) return rejectPreparation(pkgParsed.error)

      const stages = await listManagedTicketStagesInTx(c, task.id)
      const observedFacts = await readTaskObservedFacts(c, task.id, task.repo_id)
      const githubObservations = await readTaskGitHubObservationSummaryInTx(c, task.id)
      const externalState = await readTaskExternalDiagnosticStateInTx(c, task.id)
      const memory = await retrieveActiveProjectDecisionsInTx(c, {
        project_id: task.repo_id,
        query: [originalError ?? candidate.anomaly, task.current_stage, task.ticket_title].join(
          '\n',
        ),
        decision_key: SUPERVISOR_DECISION_KEY,
        kind: 'recovery',
        action_category: SUPERVISOR_ACTION_CATEGORY,
        impact: {
          environment: 'local',
          reversibility: 'partially_reversible',
          affected_resources: [`supervisor:task:${task.id}`],
        },
        budget_entries: 8,
        budget_tokens: 4000,
      })
      if (!memory.ok) return rejectPreparation(memory.error)

      const latestObligationLedger =
        workflowNode === null
          ? null
          : await readLatestObligationLedgerInTx(c, workflowNode.workflow_id)
      const obligationScope =
        latestObligationLedger === null || workflowNode === null
          ? undefined
          : (() => {
              const nodeKey = workflowNode.node_key ?? workflowNode.ticket_id
              const anyAssigned = latestObligationLedger.obligations.some(
                (o) =>
                  o.status === 'ACTIVE' &&
                  o.assignment_mode !== 'waived' &&
                  (o.assigned_node_keys.length > 0 || o.assigned_node_ids.length > 0),
              )
              const assigned: Array<{ readonly obligation_id: string; readonly text: string }> = []
              const excluded: Array<{
                readonly obligation_id: string
                readonly reason: string
                readonly assigned_node_keys: readonly string[]
                readonly text: string
              }> = []
              for (const obl of latestObligationLedger.obligations) {
                const previewText =
                  obl.text.length <= 240 ? obl.text : `${obl.text.slice(0, 237)}...`
                if (obl.status !== 'ACTIVE') {
                  excluded.push({
                    obligation_id: obl.obligation_id,
                    reason: 'superseded',
                    assigned_node_keys: obl.assigned_node_keys,
                    text: previewText,
                  })
                  continue
                }
                if (obl.assignment_mode === 'waived') {
                  excluded.push({
                    obligation_id: obl.obligation_id,
                    reason: 'waived',
                    assigned_node_keys: obl.assigned_node_keys,
                    text: previewText,
                  })
                  continue
                }
                if (obl.assignment_mode === 'root_only') {
                  excluded.push({
                    obligation_id: obl.obligation_id,
                    reason: 'root_only',
                    assigned_node_keys: [],
                    text: previewText,
                  })
                  continue
                }
                const explicitlyMine =
                  obl.assigned_node_keys.includes(nodeKey) ||
                  obl.assigned_node_ids.includes(workflowNode.id)
                const implicitlyMine =
                  obl.assigned_node_keys.length === 0 &&
                  obl.assigned_node_ids.length === 0 &&
                  (!anyAssigned ||
                    obl.source_kind !== 'intake' ||
                    obl.min_valid_ledger_revision > 1)
                if (explicitlyMine || implicitlyMine) {
                  assigned.push({ obligation_id: obl.obligation_id, text: previewText })
                } else {
                  excluded.push({
                    obligation_id: obl.obligation_id,
                    reason: 'reassigned_to_sibling_node',
                    assigned_node_keys: obl.assigned_node_keys,
                    text: previewText,
                  })
                }
              }
              return {
                ledger_revision: latestObligationLedger.ledger_revision,
                assigned_obligations: assigned,
                excluded_obligations: excluded,
              }
            })()

      const taskForContext: ManagedTicketTask = {
        ...task,
        last_error: originalError,
      }
      const context = buildSanitizedDiagnosisContext({
        task: taskForContext,
        ticketPackage: pkgParsed.value.package,
        anomaly: candidate.anomaly,
        assessment: effectiveAssessment,
        stages,
        workflowScopePaths: workflowNode?.workflow_scope_paths ?? null,
        parentAcceptance: workflowNode?.acceptance ?? null,
        ...(obligationScope === undefined ? {} : { obligationScope }),
        policies,
        now: prepTime,
        repoBinding,
        externalState,
        observedFacts,
        githubObservations,
        memory: memory.value,
        rescueHistory: history,
        allowedProfiles,
        adaptiveGuidance: {
          fault_fingerprint: stableFaultFingerprint,
          budget_decision: budgetDecision,
          ledger,
          verified_recovery_experience: verifiedExperience,
        },
        request: opened.value,
      })
      if (context.total_tokens > 60000) {
        return rejectPreparation(makeError('CONTEXT_BUDGET_EXCEEDED', '天问监督上下文超预算'))
      }
      await c.query('RELEASE SAVEPOINT keel_supervisor_prepare_diagnosis')

      await ticketEvent(c, task.id, 'ManagedSupervisorStarted', {
        anomaly: candidate.anomaly,
        faultFingerprint: stableFaultFingerprint,
        progressFingerprint: currentProgress.progress_fingerprint,
        requestId: opened.value.id,
        revision: opened.value.revision,
        attemptId,
        controlGeneration: nextGen,
      })

      const priorFailoverCost = prevFailover?.total_cost_usd ?? 0
      const knownRootCost = ownerRootUsage?.knownCostUsd ?? initialBudgetState.ledger.cost_usd ?? 0
      const otherRootCost = Math.max(0, Number((knownRootCost - priorFailoverCost).toFixed(6)))
      const remainingOwnerCostUsd =
        ownerBudgetCaps.maxCostUsd === null
          ? null
          : Math.max(0, Number((ownerBudgetCaps.maxCostUsd - otherRootCost).toFixed(6)))
      const remainingOwnerAttempts =
        ownerBudgetCaps.explicitMaxAttempts === undefined ||
        ownerBudgetCaps.explicitMaxAttempts === null
          ? null
          : Math.max(
              0,
              ownerBudgetCaps.explicitMaxAttempts -
                (ownerRootUsage?.knownAttempts ?? initialBudgetState.ledger.attempts),
            )
      const resolvedFailoverPolicy: TianwenFailoverPolicy = autonomyCaps.adaptiveFailoverPolicy
        ? {
            ...buildHighAutonomyTianwenFailoverPolicy({
              remainingOwnerCostUsd,
              remainingOwnerAttempts,
              allowedProfileCount: allowedProfiles.length,
            }),
            ...(deps.failoverPolicy ?? {}),
          }
        : failoverPolicy

      return {
        kind: 'ready' as const,
        task,
        autonomyPreset,
        failoverPolicy: resolvedFailoverPolicy,
        request: opened.value,
        controlGeneration: nextGen,
        currentProgress,
        stableFaultFingerprint,
        verifiedExperience,
        adaptiveCfg,
        context,
        prevFailover,
        originalError,
      }
    })

    if (prepared.kind === 'skip') continue
    if (prepared.kind === 'error') {
      recordLastServedFairness(options, candidate)
      if (options.taskId !== undefined) return err(prepared.error)
      deferredPrepError ??= prepared.error
      continue
    }
    if (prepared.kind === 'budget_exhausted') {
      recordLastServedFairness(options, candidate)
      if (prepared.status === 'PAUSED') {
        return ok({
          kind: 'budget_exhausted',
          taskId: candidate.task.id,
          status: 'PAUSED',
          action: 'owner_budget_paused',
          detail: prepared.detail,
          scanStats,
        })
      }
      if (prepared.status === 'FAILED') {
        return ok({
          kind: 'budget_exhausted',
          taskId: candidate.task.id,
          status: 'FAILED',
          action: 'non_business_budget_exhausted_failed',
          detail: prepared.detail,
          scanStats,
        })
      }
      return ok({
        kind: 'budget_exhausted',
        taskId: candidate.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        status: 'WAITING_HUMAN',
        detail: '监督救援次数已达任务/故障指纹上限，已升级人工处理',
        scanStats,
      })
    }

    // Step E: Execution Plane 调用天问产出结构化诊断与修复提案（含多模型故障转移与有界格式纠错）
    const runResult = await runTianwenDecisionWithFailover({
      decide: decideFn,
      attemptId,
      taskId: prepared.task.id,
      repoId: prepared.task.repo_id,
      workspacePath: prepared.task.worktree_path,
      context: prepared.context,
      nowIso: prepTime,
      allowedProfiles,
      ...(prepared.prevFailover === null
        ? {}
        : { cooldownUntilByRoute: prepared.prevFailover.cooldown_until_by_route }),
      ...(prepared.prevFailover === null
        ? {}
        : { priorCostUsd: prepared.prevFailover.total_cost_usd }),
      failoverPolicy: prepared.failoverPolicy,
      enableLeaseRenewal: deps.enableLeaseRenewal ?? true,
      feedbackSourceRef: 'control:tianwen-supervisor:validation-feedback',
      checkDecisionShape: (decision) =>
        checkSupervisorRunnableProposalShape(prepared.request, decision),
    })

    const {
      outcome: decideOutcome,
      decision: validDecision,
      validationErrorDetail,
      roundUsage,
      roundCostUsd,
      selectedRoute: finalSelectedRoute,
      switchedFrom: switchedFromSet,
      failedRoutes: failedRoutesSet,
      latencyMs: totalLatencyMs,
    } = runResult

    const settleTime = nowFn()
    const cumulativeAttempts = (prepared.prevFailover?.attempt_count ?? 0) + 1
    const failoverSummaryBase: SupervisorFailoverSummary = {
      ...(finalSelectedRoute === undefined ? {} : { selectedRoute: finalSelectedRoute }),
      ...(switchedFromSet.length === 0 ? {} : { switchedFrom: [...switchedFromSet] }),
      attemptCount: cumulativeAttempts,
      costUsd: Number(((prepared.prevFailover?.total_cost_usd ?? 0) + roundCostUsd).toFixed(6)),
      latencyMs: totalLatencyMs,
    }

    if (!decideOutcome.ok || validDecision === null) {
      const failureError = !decideOutcome.ok
        ? decideOutcome.error
        : makeError('SCHEMA_VIOLATION', validationErrorDetail ?? '未知天问结构化校验失败')
      // 解析/结构校验失败来自本地控制器，不按正文关键词判作权限缺口。
      const failureCategory = decideOutcome.ok
        ? 'format_or_schema_invalid'
        : classifyTianwenFailure(failureError)

      if (failureCategory === 'semantic_or_authority_violation') {
        let settledConflict = false
        let semanticLockConflict = false
        for (let attempt = 0; attempt <= WORKFLOW_LOCK_RETRY_DELAYS_MS.length; attempt++) {
          semanticLockConflict = false
          await asRole('keel_control', async (c) => {
            const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
            if (!wfLock.ok) {
              semanticLockConflict = true
              return
            }
            const locked = (
              await c.query<ManagedTicketTask>(
                'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
                [prepared.task.id],
              )
            ).rows[0]
            if (
              locked === undefined ||
              locked.lease_token !== attemptId ||
              Number(locked.control_generation) !== prepared.controlGeneration
            ) {
              return
            }
            settledConflict = true
            const cleanEscalation = await prepareCleanOwnerEscalationRequestInTx(c, {
              request: prepared.request,
              task: locked,
              lastErrorOverride: prepared.originalError ?? locked.last_error,
              reason: `天问监督语义/授权冲突：${failureError.detail}`,
              operatorSummary: failureError.detail,
              worktreeKind: candidate.assessment?.kind ?? null,
              allowedDiagnosticProfiles: allowedProfiles,
              now: settleTime,
            })
            await c.query(
              `UPDATE managed_ticket_task
               SET pending_decision_id=$4, pending_decision_revision=$5,
                   lease_token=NULL, lease_until=NULL, updated_at=$2
               WHERE id=$1 AND lease_token=$3`,
              [
                locked.id,
                settleTime,
                attemptId,
                cleanEscalation.request.id,
                cleanEscalation.request.revision,
              ],
            )
            await stampSupervisorEscalationAttributionInTx(c, locked.id, locked.handoff, {
              request: cleanEscalation.request,
              sqlEpochTag: candidate.task.reeval_epoch_tag,
              lastError: prepared.originalError ?? locked.last_error,
              attribution: 'missing_or_denied_authority',
              reasonCode: 'semantic_or_authority_violation',
              operatorSummary: failureError.detail,
              now: settleTime,
            })
            await moveWorkflowNodeAndSyncInTx(
              c,
              locked.id,
              'WAITING_HUMAN',
              failureError.detail,
              settleTime,
            )
            await ticketEvent(c, locked.id, 'ManagedSupervisorUsageRecorded', {
              attemptId,
              requestId: cleanEscalation.request.id,
              usage: roundUsage,
            })
            await ticketEvent(c, locked.id, 'ManagedSupervisorProposalRejected', {
              requestId: cleanEscalation.request.id,
              revision: cleanEscalation.request.revision,
              reason: failureError.detail,
              escalated: cleanEscalation.escalated,
            })
          })
          if (!semanticLockConflict) break
          const delayMs = WORKFLOW_LOCK_RETRY_DELAYS_MS[attempt]
          if (delayMs !== undefined) await sleepMs(delayMs)
        }
        if (!settledConflict) {
          if (semanticLockConflict) {
            await releaseUnsettledSupervisorProcessing({
              taskId: prepared.task.id,
              requestId: prepared.request.id,
              revision: prepared.request.revision,
              attemptId,
              expectedControlGeneration: prepared.controlGeneration,
              originalError: prepared.originalError,
              failoverIdempotencyKey,
              prevFailover: prepared.prevFailover,
              failoverPolicy: prepared.failoverPolicy,
              runtimeCapabilityTag,
              category: 'transient_network',
              detail: '监督语义冲突结算时工作流持锁繁忙，已释放 PROCESSING 请求等待重排',
              now: settleTime,
              lockConflictShortCooldownMs: 5_000,
            })
          }
          return ok(null)
        }
        recordLastServedFairness(options, candidate)
        return ok({
          kind: 'rejected',
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision + 1,
          status: 'WAITING_HUMAN',
          detail: `提案存在语义或授权冲突，已拒绝并升级人工：${failureError.detail}`,
          scanStats,
          failover: { ...failoverSummaryBase, failureCategory },
        })
      }

      const failoverDecision = decideFailoverAction({
        previousState: prepared.prevFailover,
        idempotencyKey: failoverIdempotencyKey,
        category: failureCategory,
        detail: failureError.detail,
        roundCostUsd,
        failedRoutes:
          failedRoutesSet.length > 0 ? [...failedRoutesSet] : [finalSelectedRoute ?? 'primary'],
        originalError: prepared.originalError,
        nowIso: settleTime,
        policy: prepared.failoverPolicy,
      })

      let failoverLockConflict = false
      let settledFailover: {
        readonly kind: 'cooldown' | 'isolated'
        readonly action: string
        readonly nextRetryAt: string | null
        readonly isolatedReason: string | null
      } | null = null
      for (let attempt = 0; attempt <= WORKFLOW_LOCK_RETRY_DELAYS_MS.length; attempt++) {
        failoverLockConflict = false
        settledFailover = await asRole('keel_control', async (c) => {
          const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
          if (!wfLock.ok) {
            failoverLockConflict = true
            return null
          }
          const locked = (
            await c.query<ManagedTicketTask>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
              [prepared.task.id],
            )
          ).rows[0]
          if (
            locked === undefined ||
            locked.lease_token !== attemptId ||
            Number(locked.control_generation) !== prepared.controlGeneration
          ) {
            return null
          }

          await c.query(
            `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
             WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
            [prepared.request.id, prepared.request.revision, settleTime],
          )
          assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
          const nextGen = Number(locked.control_generation) + 1
          const isolatedSqlEpochTag =
            failoverDecision.decision === 'retry_after_cooldown'
              ? null
              : await computeSqlEpochTagInTx(c, locked.id, runtimeCapabilityTag)
          const settledFailoverState =
            failoverDecision.decision === 'retry_after_cooldown'
              ? failoverDecision.nextState
              : {
                  ...failoverDecision.nextState,
                  isolated_sql_epoch_tag: isolatedSqlEpochTag,
                }
          const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
            failover: settledFailoverState,
          })

          if (failoverDecision.decision === 'retry_after_cooldown') {
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
                   control_generation=$2, lease_token=NULL, lease_until=NULL,
                   last_error=$3, handoff=$4::jsonb, updated_at=$5
               WHERE id=$1`,
              [locked.id, nextGen, prepared.originalError, nextHandoff, settleTime],
            )
            await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverScheduled', {
              requestId: prepared.request.id,
              revision: prepared.request.revision,
              category: failureCategory,
              detail: sanitizeSupervisionText(failureError.detail, 400),
              attemptCount: failoverDecision.nextState.attempt_count,
              formatRetryCount: failoverDecision.nextState.format_retry_count,
              nextRetryAt: failoverDecision.nextRetryAt,
              backoffMs: failoverDecision.backoffMs,
              costUsd: failoverDecision.nextState.total_cost_usd,
              switchedFrom: switchedFromSet,
            })
            if (
              roundCostUsd > 0 ||
              (roundUsage.tokens_in ?? 0) + (roundUsage.tokens_out ?? 0) > 0
            ) {
              await ticketEvent(c, locked.id, 'ManagedSupervisorUsageRecorded', {
                attemptId,
                requestId: prepared.request.id,
                usage: roundUsage,
                source: 'supervisor_failover_cooldown',
              })
            }
            return {
              kind: 'cooldown' as const,
              action: 'supervisor_failover_cooldown',
              nextRetryAt: failoverDecision.nextRetryAt,
              isolatedReason: null,
            }
          }

          const reasonCode =
            failoverDecision.decision === 'isolate_permanent_or_exhausted'
              ? failoverDecision.reasonCode
              : 'TIANWEN_FAILOVER_EXHAUSTED'
          const isolatedError = sanitizeSupervisionText(
            `${reasonCode}: ${failureError.detail}`,
            1000,
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, handoff=$4::jsonb, updated_at=$5
             WHERE id=$1`,
            [locked.id, nextGen, isolatedError, nextHandoff, settleTime],
          )
          await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, isolatedError, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverIsolated', {
            requestId: prepared.request.id,
            revision: prepared.request.revision,
            category: failureCategory,
            reasonCode,
            detail: sanitizeSupervisionText(failureError.detail, 400),
            attemptCount: failoverDecision.nextState.attempt_count,
            costUsd: failoverDecision.nextState.total_cost_usd,
          })
          await ticketEvent(c, locked.id, 'ManagedSupervisorUsageRecorded', {
            attemptId,
            requestId: prepared.request.id,
            usage: roundUsage,
          })
          await ticketEvent(c, locked.id, 'ManagedTicketTianwenUnavailable', {
            requestId: prepared.request.id,
            requestRevision: prepared.request.revision,
            reason: isolatedError,
            source: 'supervisor_failover_isolated',
          })
          return {
            kind: 'isolated' as const,
            action: reasonCode.toLowerCase(),
            nextRetryAt: null,
            isolatedReason: reasonCode,
          }
        })
        if (!failoverLockConflict) break
        const delayMs = WORKFLOW_LOCK_RETRY_DELAYS_MS[attempt]
        if (delayMs !== undefined) await sleepMs(delayMs)
      }

      if (settledFailover === null && failoverLockConflict) {
        const released = await releaseUnsettledSupervisorProcessing({
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          attemptId,
          expectedControlGeneration: prepared.controlGeneration,
          originalError: prepared.originalError,
          failoverIdempotencyKey,
          prevFailover: prepared.prevFailover,
          failoverPolicy: prepared.failoverPolicy,
          runtimeCapabilityTag,
          category: failureCategory,
          detail: failureError.detail,
          now: settleTime,
          lockConflictShortCooldownMs: 5_000,
        })
        if (released.settled) {
          settledFailover = {
            kind: released.kind,
            action: 'supervisor_failover_cooldown',
            nextRetryAt: released.nextRetryAt,
            isolatedReason: released.isolatedReason,
          }
        }
      }

      recordLastServedFairness(options, candidate)
      if (settledFailover === null) {
        return ok({
          kind: 'rejected',
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          status: 'PAUSED',
          detail: '监督租约或控制代次已失效，放弃写回陈旧失败状态',
          scanStats,
          failover: { ...failoverSummaryBase, failureCategory },
        })
      }
      return ok({
        kind: settledFailover.kind,
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        action: settledFailover.action,
        status: 'PAUSED',
        detail:
          settledFailover.kind === 'cooldown'
            ? `天问监督遇可恢复模型/格式故障（${failureCategory}），已安排冷却至 ${settledFailover.nextRetryAt} 后自动重排`
            : `天问监督因 ${settledFailover.isolatedReason} 明确隔离等待修复，不阻塞其余队列`,
        scanStats,
        failover: {
          ...failoverSummaryBase,
          failureCategory,
          nextRetryAt: settledFailover.nextRetryAt,
          isolatedReason: settledFailover.isolatedReason,
        },
      })
    }

    const decision = validDecision

    // Step F: Phase 3 Control Plane 校验并执行（遇工作流瞬时锁冲突先短暂重试，避免丢弃有效诊断并遗留孤立 PROCESSING）
    let settled = await asRole('keel_control', (c) =>
      executeApprovedSupervisorActionInTx(c, {
        candidate,
        prepared,
        attemptId,
        decision,
        faultFingerprint,
        allowedProfiles,
        settleTime,
        failoverSummaryBase,
        roundUsage,
      }),
    )
    for (
      let attempt = 0;
      settled?.retryableLockConflict === true && attempt < WORKFLOW_LOCK_RETRY_DELAYS_MS.length;
      attempt++
    ) {
      const delayMs = WORKFLOW_LOCK_RETRY_DELAYS_MS[attempt]
      if (delayMs !== undefined) await sleepMs(delayMs)
      settled = await asRole('keel_control', (c) =>
        executeApprovedSupervisorActionInTx(c, {
          candidate,
          prepared,
          attemptId,
          decision,
          faultFingerprint,
          allowedProfiles,
          settleTime,
          failoverSummaryBase,
          roundUsage,
        }),
      )
    }

    if (settled === undefined) {
      return err(makeError('PROTOCOL_ERROR', '监督决策结算结果为空'))
    }

    if (settled.retryableLockConflict === true) {
      const released = await releaseUnsettledSupervisorProcessing({
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        attemptId,
        expectedControlGeneration: prepared.controlGeneration,
        originalError: prepared.originalError,
        failoverIdempotencyKey,
        prevFailover: prepared.prevFailover,
        failoverPolicy: prepared.failoverPolicy,
        runtimeCapabilityTag,
        category: 'transient_network',
        detail: `监督动作结算遇工作流锁冲突（${settled.detail}），已释放 PROCESSING 请求等待重排`,
        now: settleTime,
        lockConflictShortCooldownMs: 5_000,
      })
      if (released.settled) {
        recordLastServedFairness(options, candidate)
        return ok({
          kind: released.kind,
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          action: 'supervisor_lock_conflict_cooldown',
          status: 'PAUSED',
          detail: `工作流持锁繁忙，已释放监督 PROCESSING 请求并安排冷却至 ${released.nextRetryAt} 后重试`,
          scanStats,
          failover: { ...failoverSummaryBase, nextRetryAt: released.nextRetryAt },
        })
      }
    } else if (settled.releaseToFailoverReason !== undefined) {
      const released = await releaseUnsettledSupervisorProcessing({
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        attemptId,
        expectedControlGeneration: prepared.controlGeneration,
        originalError: prepared.originalError,
        failoverIdempotencyKey,
        prevFailover: prepared.prevFailover,
        failoverPolicy: prepared.failoverPolicy,
        runtimeCapabilityTag,
        category: 'format_or_schema_invalid',
        detail: settled.releaseToFailoverReason,
        now: settleTime,
      })
      if (released.settled) {
        recordLastServedFairness(options, candidate)
        return ok({
          kind: released.kind,
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          action:
            released.kind === 'isolated'
              ? (released.isolatedReason ?? 'TIANWEN_FAILOVER_EXHAUSTED').toLowerCase()
              : 'supervisor_failover_cooldown',
          status: 'PAUSED',
          detail:
            released.kind === 'cooldown'
              ? `监督提案校验失败（${settled.detail}），已释放 PROCESSING 请求并安排冷却至 ${released.nextRetryAt} 后重排`
              : `监督提案反复校验失败，已按 ${released.isolatedReason} 隔离等待检查`,
          scanStats,
          failover: {
            ...failoverSummaryBase,
            failureCategory: 'format_or_schema_invalid',
            nextRetryAt: released.nextRetryAt,
            isolatedReason: released.isolatedReason,
          },
        })
      }
    }

    recordLastServedFairness(options, candidate)

    return ok({
      kind: settled.kind,
      taskId: prepared.task.id,
      ...(settled.workflowId === undefined ? {} : { workflowId: settled.workflowId }),
      requestId: prepared.request.id,
      revision: prepared.request.revision,
      ...(settled.action === undefined ? {} : { action: settled.action }),
      status: settled.status,
      detail: settled.detail,
      scanStats,
      failover: failoverSummaryBase,
    })
  }

  if (deferredPrepError !== null) return err(deferredPrepError)
  return ok(null)
}
