/**
 * 天问主动自治监督闭环主入口（#364 / #393）。
 *
 * 职责与严格单向架构分层（C2）：
 *   - 作为监督器唯一外部入口（`tickTianwenSupervisor` / `resetSupervisorScanCursor`）并保持既有公开导出兼容；
 *   - 仅协调 7 个单向步骤，具体机制委托下层单一职责子模块：
 *     - Step A (`systemic-healing-store.ts`): 系统级修复台账对账；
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
import {
  readRootWorkflowBudgetUsageInTx,
  readTaskGitHubObservationSummaryInTx,
  readTaskObservedFacts,
  settleRootDispatchBudgetInTx,
} from './budget-evidence.js'
import {
  getDecisionRequest,
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
} from './decision-store.js'
import {
  hasFutureNonBusinessRetry,
  type NonBusinessExitMetadata,
  readNonBusinessExitState,
} from './escalation-policy.js'
import { isManualPauseError, normalizedErrorCode } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { retrieveActiveProjectDecisionsInTx } from './project-decision-query.js'
import {
  buildSanitizedDiagnosisContext,
  checkSupervisorRunnableProposalShape,
  executeApprovedSupervisorActionInTx,
} from './supervisor-actions.js'
import { tryDeterministicRecovery } from './supervisor-deterministic.js'
import {
  inferInitialFaultClass,
  mergeSupervisionHandoffJson,
  type RescueHistoryEntry,
  readSupervisionState,
  SUPERVISORY_OPTIONS,
} from './supervisor-handoff.js'
import {
  escalateTaskForHumanInTx,
  prepareCleanOwnerEscalationRequestInTx,
  stampSupervisorEscalationAttributionInTx,
  terminateTaskNonBusinessInTx,
  tryReevaluateWaitingHuman,
} from './supervisor-human-reeval.js'
import {
  computeSqlEpochTagInTx,
  DEFAULT_SUPERVISOR_PAGE_SIZE,
  MAX_SUPERVISOR_PAGE_SIZE,
  MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT,
  recordLastServedFairness,
  resetSupervisorScanCursor as resetScannerCursor,
  SUPERVISOR_ACTION_CATEGORY,
  SUPERVISOR_DECISION_KEY,
  type SupervisorFailoverSummary,
  type SupervisorOutcomeKind,
  type SupervisorScanCursor,
  type SupervisorScanStats,
  selectAnomalyCandidates,
  type TianwenSupervisorDeps,
  type TianwenSupervisorOptions,
  type TianwenSupervisorTickResult,
} from './supervisor-scanner.js'
import {
  aggregateAndLinkSystemicFault,
  reconcileSystemicIncidents,
  resolveLiveComponentVersions,
  sanitizeSystemicText,
} from './systemic-healing-store.js'
import {
  buildHighAutonomyTianwenFailoverPolicy,
  classifyTianwenFailure,
  DEFAULT_TIANWEN_FAILOVER_POLICY,
  decideFailoverAction,
  type TianwenFailoverPolicy,
} from './tianwen-failover-policy.js'
import { runTianwenDecisionWithFailover } from './tianwen-runner.js'
import { validateTicketPackage } from './ticket-protocol.js'
import { workflowNodeForTicketInTx } from './ticket-scope.js'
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

export async function tickTianwenSupervisor(
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions = {},
): Promise<Result<TianwenSupervisorTickResult | null>> {
  const nowFn = deps.now ?? (() => new Date().toISOString())

  // Step A: 系统级修复台账对账（含不确定建单恢复、4 道修复证据验证与有界隔离）
  const pageSize = Math.min(
    MAX_SUPERVISOR_PAGE_SIZE,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_SUPERVISOR_PAGE_SIZE)),
  )
  const systemicOutcome = await reconcileSystemicIncidents({
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
    pageSize,
    ...(deps.issueGateway === undefined ? {} : { issueGateway: deps.issueGateway }),
    ...(deps.pullRequestStates === undefined ? {} : { pullRequestStates: deps.pullRequestStates }),
    ...(deps.requiredChecks === undefined ? {} : { requiredChecks: deps.requiredChecks }),
    ...(deps.componentVersions === undefined ? {} : { componentVersions: deps.componentVersions }),
    ...(deps.runtimeVersion === undefined ? {} : { runtimeVersion: deps.runtimeVersion }),
    ...(deps.systemicFaultProbe === undefined
      ? {}
      : { systemicFaultProbe: deps.systemicFaultProbe }),
    ...(deps.upgradeChannel === undefined ? {} : { upgradeChannel: deps.upgradeChannel }),
    ...(deps.systemicHealing === undefined ? {} : { healingConfig: deps.systemicHealing }),
    now: nowFn(),
  })
  if (systemicOutcome !== null) {
    return ok({
      kind: systemicOutcome.kind,
      ...(systemicOutcome.taskId === undefined ? {} : { taskId: systemicOutcome.taskId }),
      ...(systemicOutcome.issueNumber === null ? {} : { issueNumber: systemicOutcome.issueNumber }),
      action: systemicOutcome.action,
      status: systemicOutcome.status,
      detail: systemicOutcome.detail,
    })
  }

  // Step A2: 自适应冷却调度、跨任务依赖等待与受控重规划子工作流对账（#377）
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
  for (const candidate of candidates) {
    const preSupState = readSupervisionState(candidate.task.handoff)
    const effectiveLastError = preSupState.failover?.original_error ?? candidate.task.last_error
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
    // 由 action gateway 继续有界回查。未消费选中回执时，不把其他动作或等待送入诊断。
    if (candidate.anomaly === 'uncertain_action' && deps.actionDeps !== undefined) continue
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
      if (task.status === 'PAUSED' && hasFutureNonBusinessRetry(task.handoff, nowFn())) {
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
      if (
        prevFailover !== null &&
        prevFailover.next_retry_at !== null &&
        Date.parse(prevFailover.next_retry_at) > Date.parse(prepTime)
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
      const stableFaultFingerprint = computeStableFaultFingerprint({
        anomaly: candidate.anomaly,
        errorCode:
          currentProgress.error_code ??
          normalizedErrorCode(prevFailover?.original_error ?? task.last_error),
        errorSignature:
          currentProgress.error_signature ??
          normalizeErrorSignature(prevFailover?.original_error ?? task.last_error),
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
      const autonomyPreset: 'high_autonomy' | 'conservative' =
        repoBinding?.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative'
      const hasAdoptableCommit = candidate.assessment?.kind === 'adoptable_commit'
      const worktreeNeedsReset =
        candidate.assessment?.kind === 'drifted' ||
        candidate.assessment?.kind === 'adoptable_commit'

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
        canSplitWorkflow: workflowNode !== null,
        autonomyPreset,
        ...(candidate.assessment === null ? {} : { hasAdoptableCommit, worktreeNeedsReset }),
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
          await c.query(
            `UPDATE managed_ticket_stage
             SET status='FAILED', error='owner budget exhausted', ended_at=$2
             WHERE task_id=$1 AND status='RUNNING'`,
            [task.id, prepTime],
          )
          if (task.lease_token !== null) {
            await settleRootDispatchBudgetInTx(c, {
              taskId: task.id,
              leaseToken: task.lease_token,
              outcome: 'lease_expired',
              settledAt: prepTime,
            })
          }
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

      // 超出自适应预算、策略撤销或硬上限：高自治非业务技术故障干净终结为 FAILED（绝不制造伪成功或无效等待）
      if (budgetDecision.kind === 'exhausted') {
        const repoBindingForBudget = await getRepoBinding(task.repo_id, c)
        const isHighAutonomyNonBusiness =
          ownerHardCaps.policyAvailable &&
          repoBindingForBudget?.autonomy_preset === 'high_autonomy' &&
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
            await c.query(
              `UPDATE managed_ticket_stage
               SET status='FAILED', error='supervisor rescue budget exhausted', ended_at=$2
               WHERE task_id=$1 AND status='RUNNING'`,
              [task.id, prepTime],
            )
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
          const detail = sanitizeSystemicText(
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

        const exhaustionReq = await openDecisionRequestForTicket(
          {
            task_id: task.id,
            repo_id: task.repo_id,
            stage: task.current_stage,
            attempt: Math.max(1, task.attempts),
            decision_key: `${SUPERVISOR_DECISION_KEY}.exhausted.${stableFaultFingerprint.slice(0, 12)}`,
            kind: 'recovery',
            question: `${budgetDecision.reason}（原异常：${sanitizeSystemicText(task.last_error ?? candidate.anomaly, 200)}），请人工拍板。`,
            options: ['确认已手工处理现场并继续执行', '停止并取消当前任务'],
            option_specs: [
              { text: '确认已手工处理现场并继续执行', control_effect: 'approve_once' },
              { text: '停止并取消当前任务', control_effect: 'stop_and_wait' },
            ],
            action_category: SUPERVISOR_ACTION_CATEGORY,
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
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED', error='owner lease expired', ended_at=$2
           WHERE task_id=$1 AND status='RUNNING'`,
          [task.id, prepTime],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [task.id, prepTime],
        )
        await ticketEvent(c, task.id, 'ManagedTicketLeaseExpired', {
          previousToken: task.lease_token,
          source: 'tianwen_supervisor',
        })
        currentStatus = 'PAUSED'
      } else if (currentStatus === 'READY') {
        assertManagedTicketStatusTransition(currentStatus, 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [task.id, prepTime],
        )
        currentStatus = 'PAUSED'
      }

      const originalError =
        prevFailoverRaw?.original_error ?? supervision0.failover?.original_error ?? task.last_error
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
          question: sanitizeSystemicText(
            `任务在阶段 ${task.current_stage} 遇到异常（${candidate.anomaly}：${originalError ?? '无明确错误信息'}）。请结合证据、工作区评估与项目委托策略决定最安全的恢复方式。`,
            12000,
          ),
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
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

      const taskForContext: ManagedTicketTask = {
        ...task,
        last_error: originalError,
      }
      const context = buildSanitizedDiagnosisContext({
        task: taskForContext,
        ticketPackage: pkgParsed.value.package,
        anomaly: candidate.anomaly,
        assessment: candidate.assessment,
        stages,
        workflowScopePaths: workflowNode?.workflow_scope_paths ?? null,
        parentAcceptance: workflowNode?.acceptance ?? null,
        policies,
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
      const resolvedFailoverPolicy: TianwenFailoverPolicy =
        autonomyPreset === 'high_autonomy'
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
      enableLeaseRenewal: deps.now === undefined,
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
        await asRole('keel_control', async (c) => {
          const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
          if (!wfLock.ok) {
            await c.query(
              `UPDATE managed_ticket_task
               SET lease_token=NULL, lease_until=NULL, updated_at=$2
               WHERE id=$1 AND lease_token=$3`,
              [prepared.task.id, settleTime, attemptId],
            )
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
            reason: `天问监督语义/授权冲突：${failureError.detail}`,
            operatorSummary: failureError.detail,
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
        if (!settledConflict) {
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

      const settledFailover = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
        if (!wfLock.ok) return null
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
            detail: sanitizeSystemicText(failureError.detail, 400),
            attemptCount: failoverDecision.nextState.attempt_count,
            formatRetryCount: failoverDecision.nextState.format_retry_count,
            nextRetryAt: failoverDecision.nextRetryAt,
            backoffMs: failoverDecision.backoffMs,
            costUsd: failoverDecision.nextState.total_cost_usd,
            switchedFrom: switchedFromSet,
          })
          if (roundCostUsd > 0 || (roundUsage.tokens_in ?? 0) + (roundUsage.tokens_out ?? 0) > 0) {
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
        const isolatedError = sanitizeSystemicText(`${reasonCode}: ${failureError.detail}`, 1000)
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
          detail: sanitizeSystemicText(failureError.detail, 400),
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
    const plan = decision.supervision_plan
    const preSettleNow = nowFn()
    const settlementComponentVersions = await resolveLiveComponentVersions(
      deps.componentVersions,
      deps.runtimeVersion,
      preSettleNow,
    )

    // Step F: Phase 3 Control Plane 校验并执行
    const settled = await asRole('keel_control', (c) =>
      executeApprovedSupervisorActionInTx(c, {
        candidate,
        prepared,
        attemptId,
        decision,
        faultFingerprint,
        allowedProfiles,
        settleTime,
        failoverSummaryBase,
        settlementComponentVersions,
        roundUsage,
      }),
    )

    if (settled === undefined) {
      return err(makeError('PROTOCOL_ERROR', '监督决策结算结果为空'))
    }

    // Step G: 若本次诊断标记 systemic=true，检查是否跨任务/跨仓触发受控聚合建单与关联
    let systemicAggOutcome: Awaited<ReturnType<typeof aggregateAndLinkSystemicFault>> | null = null
    if (
      plan?.systemic === true &&
      plan.fault_class !== 'business_or_redline_stop' &&
      settled.kind === 'rescued' &&
      !['isolate_cancel', 'terminate_failed'].includes(plan.recommended_action)
    ) {
      systemicAggOutcome = await aggregateAndLinkSystemicFault({
        originRepoId: prepared.task.repo_id,
        rootCauseCode: plan.root_cause_code,
        faultClass: plan.fault_class,
        ...(plan.fault_attribution === undefined
          ? {}
          : { proposedAttribution: plan.fault_attribution }),
        diagnosis: plan.diagnosis,
        ...(plan.compatible_fix_hint === undefined
          ? {}
          : { compatibleFixHint: plan.compatible_fix_hint }),
        ...(plan.fix_probe_hint === undefined ? {} : { fixProbeHint: plan.fix_probe_hint }),
        latestTaskId: prepared.task.id,
        componentVersions: settlementComponentVersions,
        ...(deps.systemicHealing === undefined ? {} : { healingConfig: deps.systemicHealing }),
        issueGateway: deps.issueGateway,
        now: settleTime,
      })
    }

    recordLastServedFairness(options, candidate)
    if (systemicAggOutcome !== null && systemicAggOutcome.outcome === 'investigating') {
      return ok({
        kind: 'systemic_investigating',
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        ...(plan?.recommended_action === undefined ? {} : { action: plan.recommended_action }),
        status: settled.status,
        detail:
          systemicAggOutcome.reason ?? '系统性故障归属尚不明确，已登记调查台账且未向任何仓库建单',
        scanStats,
      })
    }
    if (
      systemicAggOutcome !== null &&
      (systemicAggOutcome.outcome === 'linked' || systemicAggOutcome.outcome === 'external_wait')
    ) {
      return ok({
        kind: 'systemic_issue_linked',
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        ...(systemicAggOutcome.issueNumber === null
          ? {}
          : { issueNumber: systemicAggOutcome.issueNumber }),
        ...(plan?.recommended_action === undefined ? {} : { action: plan.recommended_action }),
        status: 'PAUSED',
        detail:
          systemicAggOutcome.issueNumber !== null
            ? `已为同根因任务聚合并挂载授权修复单 #${systemicAggOutcome.issueNumber}，等待修复证据验证通过后恢复`
            : '已为外部依赖不可用创建有界探针等待，等待依赖恢复后继续推进',
        scanStats,
      })
    }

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
