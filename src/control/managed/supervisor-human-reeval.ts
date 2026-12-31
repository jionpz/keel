/**
 * 天问监督器存量人工请求再评估与统一非业务退出/升级事务原语（#393 / #374）。
 *
 * 职责边界：
 *   - 统一封装 `escalateTaskForHumanInTx` 与 `stampSupervisorEscalationAttributionInTx`；
 *   - 统一封装 `terminateTaskNonBusinessInTx`（消除 D10 多处非业务 `FAILED` 终止重复样板）；
 *   - 执行存量 `WAITING_HUMAN` 请求的只读事实采集（`loadEscalationContextInTx`）与有界再评估
 *     （`tryReevaluateWaitingHuman`），仅委托下方 `supervisor-scanner` 与 Control TX 原语。
 */

import type { PoolClient } from 'pg'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import type { DecisionRequest, TianwenProposal } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { readLivePrObservation } from '../../shared/live-pr-observation.js'
import type { RepoElevatedReviewPolicy } from '../../shared/redline-policy.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import {
  getRepoBinding,
  type RepoActionBinding,
  rebindCheckTargetPermitIfNeededInTx,
} from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { reobserveClearedPrConflict } from './check-recovery.js'
import {
  checkAuthorizationAvailable,
  closeOpenCheckTargetsOnTerminalInTx,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import {
  cancelStaleDecisionRequestForReevalInTx,
  type DecisionOptionLike,
  decisionsForProject,
  escalateDecisionRequestInTx,
  getDecisionRequest,
  hasHumanConfirmedResolutionInTx,
  listDelegationPoliciesInTx,
  readDecisionResolution,
  supersedeDecisionRequestForReevalInTx,
  supersedeForOwnerEscalationInTx,
  tryFulfillDecisionDeterministicallyInTx,
} from './decision-store.js'
import { computeTaskEffectiveBranchDelta } from './effective-branch-diff.js'
import {
  attributeEscalation,
  buildHumanReevalStamp,
  computeFactEpochTag,
  computePolicyEpochTag,
  computeRepoConfigTag,
  type EscalationAttributionClass,
  type EscalationAttributionResult,
  evaluateHumanReevalTrigger,
  filterActiveDelegationPolicies,
  hasActiveDelegatedMergeAuthority,
  isDeterministicGeneratedOrLockPath,
  isPlatformGateOrTechnicalFaultContext,
  MAX_HUMAN_REEVALS_PER_REQUEST,
  type MergeGovernanceReevalFacts,
  MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
  type NonBusinessExitMetadata,
  readHumanReevalState,
  readNonBusinessExitState,
  type ScopeExpansionReevalFacts,
} from './escalation-policy.js'
import { normalizedErrorCode } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { findQualifyingReviewStage, verifyElevatedReviewGate } from './merge-controller.js'
import { syncWaitingHumanPrState } from './pr-waiting-human-sync.js'
import { pauseTaskNonBusinessInTx, settleExpiredRunningLeaseInTx } from './recovery-primitives.js'
import {
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
  mergeSupervisionHandoffJson,
  type SupervisoryOptionAction,
  type TaskRecoveryMenuFacts,
} from './supervisor-handoff.js'
import {
  computeSqlEpochTagInTx,
  type SelectedAnomalyCandidate,
  type TianwenSupervisorDeps,
  type TianwenSupervisorTickResult,
} from './supervisor-scanner.js'
import { extractRelativePathsFromText } from './ticket-gates.js'
import { adoptManagedTicketCommitInTx, assessTicketResumeWorktree } from './ticket-resume.js'
import { extractExecuteCheckpoint, verifyWorktreeCommitProvenance } from './ticket-rework.js'
import {
  expandManagedTicketScopeInTx,
  extractCandidateScopePaths,
  findParallelActiveScopeConflictsInTx,
  findSameWorkflowSiblingScopeConflictsInTx,
  isScopeExpansionDecisionMeta,
  parseJsonConstraintPaths,
  prepareScopeExpansionDecisionInTx,
  resolveEffectiveScopeAuthorityInTx,
  scopeAllows,
  workflowNodeForTicketInTx,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'
import { runTicketTianwen } from './ticket-tianwen.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncCancelledNodeAndConvergeWorkflowInTx,
} from './workflow-store.js'

export async function invalidateNodeEvidenceIfBound(
  c: PoolClient,
  taskId: string,
  reason: string,
  stages: readonly ('execute' | 'verify' | 'review' | 'land' | 'archive')[],
): Promise<void> {
  const node = await workflowNodeForTicketInTx(c, taskId)
  if (node !== null) {
    await invalidateNodeEvidence(c, node.workflow_id, node.id, reason, stages)
  }
}

export async function terminateTaskNonBusinessInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly exitMeta: NonBusinessExitMetadata
    readonly lastError: string
    readonly isolateReason: string
    readonly now: string
    readonly nextGeneration: number
    readonly clearActiveRescue?: boolean
    readonly clearFailover?: boolean
    readonly clearHumanReeval?: boolean
    readonly trigger?: string
  },
): Promise<void> {
  const nextHandoff = mergeSupervisionHandoffJson(task.handoff, {
    ...(input.clearActiveRescue === true ? { clearActiveRescue: true } : {}),
    ...(input.clearFailover === true ? { clearFailover: true } : {}),
    ...(input.clearHumanReeval === true ? { clearHumanReeval: true } : {}),
    nonBusinessExit: input.exitMeta,
  })
  await c.query(
    `UPDATE managed_ticket_task
     SET status='FAILED',
         pending_decision_id=NULL,
         pending_decision_revision=NULL,
         control_generation=$2,
         lease_token=NULL,
         lease_until=NULL,
         last_error=$3,
         handoff=$4::jsonb,
         updated_at=$5
     WHERE id=$1`,
    [task.id, input.nextGeneration, input.lastError, nextHandoff, input.now],
  )
  await closeOpenCheckTargetsOnTerminalInTx(
    c,
    task.id,
    `TASK_TERMINAL_PRUNED: ${input.lastError}`,
    input.now,
  )
  await isolateWorkflowNodeOnNonBusinessExitInTx(c, task.id, input.isolateReason, input.now)
  await ticketEvent(c, task.id, 'ManagedNonBusinessExit', {
    code: input.exitMeta.code,
    attribution: input.exitMeta.attribution,
    reason: input.exitMeta.reason,
    retryCondition: input.exitMeta.retry_condition,
    cooldownAttempts: input.exitMeta.cooldown_attempts,
    status: 'FAILED',
    controlGeneration: input.nextGeneration,
    ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
  })
}

/** 在控制面事务内收集任务当前阶段、工作树、已接纳提交与绑定 PR 检查实态，用于合成确定性恢复菜单。 */
export async function collectTaskRecoveryMenuFactsInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  extras?: {
    readonly worktreeKind?: TaskRecoveryMenuFacts['worktreeKind']
    readonly recommendedAction?: SupervisoryOptionAction | null
    readonly recommendedDiagnosticProfile?: string | null
    readonly allowedDiagnosticProfiles?: readonly string[]
  },
): Promise<TaskRecoveryMenuFacts> {
  const resolvedWorktreeKind =
    extras?.worktreeKind !== undefined && extras.worktreeKind !== null
      ? extras.worktreeKind
      : task.worktree_path.trim() === ''
        ? 'missing_worktree'
        : (await assessTicketResumeWorktree(c, task, { mode: 'operator_explicit' })).kind
  const checkRow = (
    await c.query<{ status: string; reobserve_deadline_at: string | null }>(
      `SELECT status, reobserve_deadline_at::text
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const execStageRow = (
    await c.query<{ output_commit: string | null }>(
      `SELECT output_commit FROM managed_ticket_stage
       WHERE task_id=$1
         AND stage='execute'
         AND status IN ('SUCCEEDED','REUSED')
         AND output_commit IS NOT NULL
         AND output_commit <> $2
       ORDER BY attempt DESC, started_at DESC
       LIMIT 1`,
      [task.id, task.baseline_commit],
    )
  ).rows[0]
  const hasBoundPr = checkRow !== undefined
  const canReobserveChecks =
    checkRow !== undefined &&
    (checkRow.status === 'PENDING' ||
      checkRow.status === 'CHECKING' ||
      (checkRow.status === 'FAILED' && checkRow.reobserve_deadline_at === null))
  const hasAcceptedLocalCommit =
    task.current_stage === 'verify' ||
    task.current_stage === 'review' ||
    (execStageRow?.output_commit !== undefined &&
      execStageRow.output_commit !== null &&
      resolvedWorktreeKind !== 'missing_worktree' &&
      resolvedWorktreeKind !== 'drifted')
  return {
    currentStage: task.current_stage,
    worktreeKind: resolvedWorktreeKind,
    hasAcceptedLocalCommit,
    canReobserveChecks,
    hasBoundPr,
    ...(extras?.recommendedAction === undefined
      ? {}
      : { recommendedAction: extras.recommendedAction }),
    ...(extras?.recommendedDiagnosticProfile === undefined
      ? {}
      : { recommendedDiagnosticProfile: extras.recommendedDiagnosticProfile }),
    ...(extras?.allowedDiagnosticProfiles === undefined
      ? {}
      : { allowedDiagnosticProfiles: extras.allowedDiagnosticProfiles }),
  }
}

/** 若当前请求携带天问内部恢复菜单，先替代为干净 AskFirst 版本再写入 WAITING_HUMAN，避免 14 项菜单泄漏给所有者。 */
export async function prepareCleanOwnerEscalationRequestInTx(
  c: PoolClient,
  input: {
    readonly request: DecisionRequest
    readonly task?: ManagedTicketTask
    readonly lastErrorOverride?: string | null
    readonly reason: string
    readonly operatorSummary?: string | null
    readonly missingAuthority?: readonly string[]
    readonly alternatives?: readonly string[]
    readonly ownerEscalation?: {
      readonly kind: 'business_tradeoff' | 'authorization_or_budget' | 'credential_or_login'
      readonly question: string
      readonly options: readonly string[]
      readonly why_owner_needed: string
    } | null
    readonly worktreeKind?: TaskRecoveryMenuFacts['worktreeKind']
    readonly recommendedAction?: SupervisoryOptionAction | null
    readonly recommendedDiagnosticProfile?: string | null
    readonly allowedDiagnosticProfiles?: readonly string[]
    readonly now: string
  },
): Promise<{ readonly request: DecisionRequest; readonly escalated: boolean }> {
  let targetReq = input.request
  if (isInternalSupervisoryMenuOptions(targetReq.options)) {
    const taskRow =
      input.task ??
      (targetReq.managed_ticket_task_id !== undefined
        ? (
            await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
              targetReq.managed_ticket_task_id,
            ])
          ).rows[0]
        : undefined)
    const effectiveLastError =
      input.lastErrorOverride !== undefined
        ? input.lastErrorOverride
        : (taskRow?.last_error ?? null)
    const recoveryFacts =
      taskRow === undefined
        ? null
        : await collectTaskRecoveryMenuFactsInTx(c, taskRow, {
            ...(input.worktreeKind === undefined ? {} : { worktreeKind: input.worktreeKind }),
            ...(input.recommendedAction === undefined
              ? {}
              : { recommendedAction: input.recommendedAction }),
            ...(input.recommendedDiagnosticProfile === undefined
              ? {}
              : { recommendedDiagnosticProfile: input.recommendedDiagnosticProfile }),
            ...(input.allowedDiagnosticProfiles === undefined
              ? {}
              : { allowedDiagnosticProfiles: input.allowedDiagnosticProfiles }),
          })
    const isTechnicalOrGateFault =
      taskRow !== undefined &&
      isPlatformGateOrTechnicalFaultContext({
        lastErrorCode: normalizedErrorCode(effectiveLastError),
        lastError: effectiveLastError,
        actionCategory: targetReq.action_category,
        decisionKey: targetReq.decision_key,
        reversibility: targetReq.impact.reversibility,
      })
    const spec = buildCleanOwnerEscalationSpec({
      currentActionCategory: targetReq.action_category,
      currentQuestion: targetReq.question,
      ...(input.operatorSummary === undefined ? {} : { operatorSummary: input.operatorSummary }),
      rationale: input.reason,
      ...(input.missingAuthority === undefined ? {} : { missingAuthority: input.missingAuthority }),
      ...(input.alternatives === undefined ? {} : { alternatives: input.alternatives }),
      ...(input.ownerEscalation === undefined ? {} : { ownerEscalation: input.ownerEscalation }),
      recoveryFacts,
      isTechnicalOrGateFault,
    })
    targetReq = await supersedeForOwnerEscalationInTx(c, {
      current: targetReq,
      question: spec.question,
      options: spec.options,
      optionSpecs: spec.optionSpecs,
      kind: spec.kind,
      actionCategory: spec.actionCategory,
      whyOwnerNeeded: spec.whyOwnerNeeded,
      now: input.now,
    })
  }
  if (targetReq.status === 'WAITING_HUMAN') {
    const latest = (await getDecisionRequest(targetReq.id, targetReq.revision, c)) ?? targetReq
    return { request: latest, escalated: true }
  }
  const escalated = await escalateDecisionRequestInTx(
    c,
    targetReq.id,
    targetReq.revision,
    input.operatorSummary ?? input.reason,
    input.now,
  )
  const latest = (await getDecisionRequest(targetReq.id, targetReq.revision, c)) ?? targetReq
  return { request: latest, escalated: escalated.ok }
}

export async function escalateTaskForHumanInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly request: DecisionRequest
    readonly lastErrorOverride?: string | null
    readonly reason: string
    readonly operatorSummary: string
    readonly now: string
    readonly eventType: 'ManagedSupervisorProposalRejected' | 'ManagedSupervisorBudgetExhausted'
    readonly eventPayload: Record<string, unknown>
    readonly sqlEpochTag?: string
    readonly attribution?: EscalationAttributionClass
    readonly missingAuthority?: readonly string[]
    readonly alternatives?: readonly string[]
    readonly ownerEscalation?: {
      readonly kind: 'business_tradeoff' | 'authorization_or_budget' | 'credential_or_login'
      readonly question: string
      readonly options: readonly string[]
      readonly why_owner_needed: string
    } | null
    readonly worktreeKind?: TaskRecoveryMenuFacts['worktreeKind']
    readonly recommendedAction?: SupervisoryOptionAction | null
    readonly recommendedDiagnosticProfile?: string | null
    readonly allowedDiagnosticProfiles?: readonly string[]
    readonly clearTechnicalRejection?: boolean
  },
): Promise<void> {
  const effectiveLastError =
    input.lastErrorOverride !== undefined ? input.lastErrorOverride : task.last_error
  const cleaned = await prepareCleanOwnerEscalationRequestInTx(c, {
    request: input.request,
    task,
    lastErrorOverride: effectiveLastError,
    reason: input.reason,
    operatorSummary: input.operatorSummary,
    ...(input.missingAuthority === undefined ? {} : { missingAuthority: input.missingAuthority }),
    ...(input.alternatives === undefined ? {} : { alternatives: input.alternatives }),
    ...(input.ownerEscalation === undefined ? {} : { ownerEscalation: input.ownerEscalation }),
    ...(input.worktreeKind === undefined ? {} : { worktreeKind: input.worktreeKind }),
    ...(input.recommendedAction === undefined
      ? {}
      : { recommendedAction: input.recommendedAction }),
    ...(input.recommendedDiagnosticProfile === undefined
      ? {}
      : { recommendedDiagnosticProfile: input.recommendedDiagnosticProfile }),
    ...(input.allowedDiagnosticProfiles === undefined
      ? {}
      : { allowedDiagnosticProfiles: input.allowedDiagnosticProfiles }),
    now: input.now,
  })
  const cleanRequest = cleaned.request
  const errSummary = `${input.operatorSummary}`.slice(0, 2000)
  if (task.status === 'RUNNING') {
    await settleExpiredRunningLeaseInTx(c, task, input.now, {
      stageError: `escalated to human: ${input.reason}`.slice(0, 500),
      emitLeaseExpiredEvent: false,
    })
  }
  if (task.status === 'PAUSED') {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'SupervisorNeedDecision')
  } else if (task.status === 'PR_CHECKS_FAILED') {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'NeedHuman')
  } else {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
      allowSameNonTerminal: true,
    })
  }
  const nextGen = Number(task.control_generation) + 1
  const isTechnicalOrGateFault = isPlatformGateOrTechnicalFaultContext({
    lastErrorCode: normalizedErrorCode(effectiveLastError),
    lastError: effectiveLastError,
    actionCategory: cleanRequest.action_category,
    decisionKey: cleanRequest.decision_key,
    reversibility: cleanRequest.impact.reversibility,
  })
  const attributionClass: EscalationAttributionClass =
    isTechnicalOrGateFault && input.attribution !== 'no_feasible_path'
      ? 'mechanically_recoverable_fault'
      : (input.attribution ?? 'missing_or_denied_authority')
  const ownerOnly =
    attributionClass !== 'mechanically_recoverable_fault' && attributionClass !== 'no_feasible_path'
  const existingReeval = readHumanReevalState(task.handoff)
  const nextHandoff =
    input.sqlEpochTag === undefined && input.clearTechnicalRejection !== true
      ? null
      : mergeSupervisionHandoffJson(task.handoff, {
          ...(input.clearTechnicalRejection === true ? { clearTechnicalRejection: true } : {}),
          ...(input.sqlEpochTag === undefined
            ? {}
            : {
                humanReeval: buildHumanReevalStamp({
                  existing: existingReeval,
                  requestId: cleanRequest.id,
                  revision: cleanRequest.revision,
                  now: input.now,
                  attribution: attributionClass,
                  ownerOnly,
                  lastReason: errSummary,
                  sqlEpochTag: input.sqlEpochTag,
                }),
              }),
        })
  await c.query(
    `UPDATE managed_ticket_task
     SET status='WAITING_HUMAN',
         pending_decision_id=$2,
         pending_decision_revision=$3,
         control_generation=$4,
         lease_token=NULL,
         lease_until=NULL,
         last_error=$5,
         handoff=COALESCE($7::jsonb, handoff),
         updated_at=$6
     WHERE id=$1`,
    [task.id, cleanRequest.id, cleanRequest.revision, nextGen, errSummary, input.now, nextHandoff],
  )
  await c.query(
    `UPDATE managed_decision_request SET status='WAITING_HUMAN', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [cleanRequest.id, cleanRequest.revision, input.now],
  )
  await moveWorkflowNodeAndSyncInTx(c, task.id, 'WAITING_HUMAN', errSummary, input.now)
  await ticketEvent(c, task.id, input.eventType, {
    requestId: cleanRequest.id,
    revision: cleanRequest.revision,
    reason: input.reason,
    operatorSummary: input.operatorSummary,
    controlGeneration: nextGen,
    ...input.eventPayload,
  })
  await ticketEvent(c, task.id, 'ManagedHumanEscalationAttributed', {
    requestId: cleanRequest.id,
    revision: cleanRequest.revision,
    attribution: attributionClass,
    ownerOnly,
    ownerOnlyReason: input.operatorSummary,
    reasonCode: input.reason,
    controlGeneration: nextGen,
  })
}

export async function stampSupervisorEscalationAttributionInTx(
  c: PoolClient,
  taskId: string,
  handoff: unknown,
  input: {
    readonly request: DecisionRequest
    readonly sqlEpochTag: string
    readonly attribution: EscalationAttributionClass
    readonly lastError?: string | null
    readonly reasonCode: string
    readonly operatorSummary: string
    readonly now: string
  },
): Promise<void> {
  const isTechnicalOrGateFault = isPlatformGateOrTechnicalFaultContext({
    lastErrorCode: normalizedErrorCode(input.lastError ?? null),
    lastError: input.lastError ?? null,
    actionCategory: input.request.action_category,
    decisionKey: input.request.decision_key,
    reversibility: input.request.impact.reversibility,
  })
  const attributionClass: EscalationAttributionClass =
    isTechnicalOrGateFault && input.attribution !== 'no_feasible_path'
      ? 'mechanically_recoverable_fault'
      : input.attribution
  const ownerOnly =
    attributionClass !== 'mechanically_recoverable_fault' && attributionClass !== 'no_feasible_path'
  const existingReeval = readHumanReevalState(handoff)
  const nextHandoff = mergeSupervisionHandoffJson(handoff, {
    humanReeval: buildHumanReevalStamp({
      existing: existingReeval,
      requestId: input.request.id,
      revision: input.request.revision,
      now: input.now,
      attribution: attributionClass,
      ownerOnly,
      lastReason: input.operatorSummary,
      sqlEpochTag: input.sqlEpochTag,
    }),
  })
  await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb, updated_at=$3 WHERE id=$1`, [
    taskId,
    nextHandoff,
    input.now,
  ])
  await ticketEvent(c, taskId, 'ManagedHumanEscalationAttributed', {
    requestId: input.request.id,
    revision: input.request.revision,
    attribution: attributionClass,
    ownerOnly,
    ownerOnlyReason: input.operatorSummary,
    reasonCode: input.reasonCode,
  })
}

export async function loadEscalationContextInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  request: DecisionRequest,
  now: string,
  runtimeInfo?: {
    readonly runtimeVersion?: string
    readonly gitCap?: Awaited<ReturnType<typeof probeGitMergeProofCapability>>
  },
): Promise<{
  readonly attribution: EscalationAttributionResult
  readonly repoBinding: RepoActionBinding | null
  readonly repoConfigTag: string
  readonly policyEpochTag: string
  readonly factEpochTag: string
  readonly checkTarget: ManagedCheckTargetRecord | null
  readonly executeCheckpoint: {
    readonly verified: boolean
    readonly commitCount: number
    readonly headCommit: string
    readonly digest: string
  } | null
  readonly runtimeCapabilityTag: string
}> {
  const [
    repoBinding,
    allPolicies,
    activeDecisions,
    hasHumanConfirmed,
    latestResolution,
    hasManualPause,
  ] = await Promise.all([
    getRepoBinding(task.repo_id, c),
    listDelegationPoliciesInTx(c, task.repo_id),
    decisionsForProject(c, task.repo_id),
    hasHumanConfirmedResolutionInTx(c, request.id),
    readDecisionResolution(request.id, request.revision, c),
    hasManualPauseEventInTx(c, task.id),
  ])
  const activePolicies = filterActiveDelegationPolicies(allPolicies, now)

  const latestProposalRow = (
    await c.query<{ payload: TianwenProposal }>(
      `SELECT payload FROM managed_tianwen_proposal
       WHERE request_id=$1 AND request_revision=$2
       ORDER BY created_at DESC LIMIT 1`,
      [request.id, request.revision],
    )
  ).rows[0]
  const latestProposal = latestProposalRow?.payload ?? null

  const ctIdRow = (
    await c.query<{ id: string }>(
      `SELECT id FROM managed_check_target
       WHERE task_id=$1
       ORDER BY (status = 'READY') DESC, created_at DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const checkTarget = ctIdRow === undefined ? null : await lockCheckTargetForRecovery(c, ctIdRow.id)

  const latestReviewRow = (
    await c.query<{ output_commit: string | null }>(
      `SELECT output_commit FROM managed_ticket_stage
       WHERE task_id=$1 AND stage='review' AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC LIMIT 1`,
      [task.id],
    )
  ).rows[0]

  const handoffObj = objectRecord(task.handoff)
  const headDriftObj = objectRecord(handoffObj?.head_drift_rejection)
  const elevatedUnavailableObj = objectRecord(handoffObj?.elevated_review_unavailable)
  const nonBusinessState = readNonBusinessExitState(task.handoff)

  let headDriftReason = typeof headDriftObj?.reason === 'string' ? headDriftObj.reason : null
  if (
    headDriftReason === null &&
    request.action_category === 'ticket.delivery.head-drift-rejected'
  ) {
    for (const reasonCode of [
      'UNTRUSTED_COMMIT_SOURCE',
      'SCOPE_VIOLATION',
      'PROTECTED_PATH_TOUCHED',
      'EVIL_MERGE',
      'NON_FAST_FORWARD',
      'AUTHORIZATION_CHANGED',
    ]) {
      if (
        request.constraints.includes(reasonCode) ||
        (task.last_error?.includes(reasonCode) ?? false)
      ) {
        headDriftReason = reasonCode
        break
      }
    }
  }

  let mergeGovernance: MergeGovernanceReevalFacts | null = null
  if (
    repoBinding !== null &&
    (request.action_category === 'merge_pr.redline' ||
      request.action_category === 'merge_pr.elevated_review')
  ) {
    const priorReevalForMerge = readHumanReevalState(task.handoff)
    const missingFactRecheckCount =
      priorReevalForMerge !== null &&
      priorReevalForMerge.request_id === request.id &&
      priorReevalForMerge.last_attribution === 'transient_resource_unavailable' &&
      priorReevalForMerge.last_owner_only === false
        ? priorReevalForMerge.reeval_count
        : 0
    const hasMergePolicyAuthority = hasActiveDelegatedMergeAuthority(
      allPolicies,
      task.repo_id,
      repoBinding.remote_url,
      repoBinding.default_branch,
      now,
    )
    const downgradeObj =
      objectRecord(handoffObj?.redline_downgrade) ??
      objectRecord(handoffObj?.elevated_review_downgrade)
    const downgradeHead = typeof downgradeObj?.head_sha === 'string' ? downgradeObj.head_sha : null
    const expectedHeadSha = downgradeHead ?? checkTarget?.head_sha ?? null
    const liveObs = readLivePrObservation(task.handoff)
    const observedHeadChanged =
      expectedHeadSha !== null &&
      liveObs !== null &&
      liveObs.observed_head_sha !== null &&
      /^[a-f0-9]{40}$/.test(liveObs.observed_head_sha) &&
      liveObs.observed_head_sha !== expectedHeadSha
    if (expectedHeadSha === null) {
      mergeGovernance = {
        changedFiles: [],
        hasReadyChecks: false,
        hasQualifyingElevatedReview: false,
        hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
        hasMergePolicyAuthority,
        factsComplete: false,
        missingFacts: ['bound_head_sha'],
        missingFactRecheckCount,
      }
    } else if (observedHeadChanged) {
      mergeGovernance = {
        changedFiles: [],
        hasReadyChecks: false,
        hasQualifyingElevatedReview: false,
        hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
        hasMergePolicyAuthority,
        factsComplete: true,
        headChangedDuringWait: true,
      }
    } else {
      const wt =
        task.worktree_path.trim() === '' ? null : await inspectTicketWorktree(task.worktree_path)
      if (wt?.ok && wt.value.head !== expectedHeadSha) {
        mergeGovernance = {
          changedFiles: [],
          hasReadyChecks: false,
          hasQualifyingElevatedReview: false,
          hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
          hasMergePolicyAuthority,
          factsComplete: true,
          headChangedDuringWait: true,
        }
      } else if (wt === null || !wt.ok || !wt.value.clean) {
        mergeGovernance = {
          changedFiles: [],
          hasReadyChecks: false,
          hasQualifyingElevatedReview: false,
          hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
          hasMergePolicyAuthority,
          factsComplete: false,
          missingFacts: ['worktree_or_diff'],
          missingFactRecheckCount,
        }
      } else {
        const delta = await computeTaskEffectiveBranchDelta(
          task.worktree_path,
          task,
          expectedHeadSha,
          {
            liveBaseSha: checkTarget?.base_sha ?? null,
            baseBranch: repoBinding.default_branch,
          },
        )
        const diffRes = await diffDigest(task.worktree_path, task.baseline_commit, expectedHeadSha)
        if (!delta.ok || !diffRes.ok) {
          mergeGovernance = {
            changedFiles: [],
            hasReadyChecks: false,
            hasQualifyingElevatedReview: false,
            hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
            hasMergePolicyAuthority,
            factsComplete: false,
            missingFacts: ['worktree_or_diff'],
            missingFactRecheckCount,
          }
        } else {
          // 仅在无合并提交时保留历史 matched_files（兼容 PR rename / 旧降级单测）；
          // 含合并提交时以实时有效分支净改动为准，避免陈旧 main 污染路径锁死重评
          const extraMatched =
            !delta.value.hasMergeCommits &&
            downgradeHead === expectedHeadSha &&
            Array.isArray(downgradeObj?.matched_files)
              ? downgradeObj.matched_files.filter(
                  (item): item is string => typeof item === 'string',
                )
              : []
          const allChanged = [...new Set([...delta.value.changedFiles, ...extraMatched])].sort()
          const targetMatchesHeadAndRepo =
            checkTarget !== null &&
            checkTarget.head_sha === expectedHeadSha &&
            checkTarget.remote_url === repoBinding.remote_url &&
            checkTarget.base_branch === repoBinding.default_branch
          const hasReadyChecks =
            targetMatchesHeadAndRepo &&
            checkTarget.status === 'READY' &&
            checkTarget.evidence_digest !== null
          const canObserveCurrentHeadChecks =
            !hasReadyChecks &&
            targetMatchesHeadAndRepo &&
            (checkTarget.status === 'PENDING' ||
              checkTarget.status === 'CHECKING' ||
              (checkTarget.status === 'FAILED' &&
                checkTarget.failure_kind !== 'CHECK_RED' &&
                checkTarget.reobserve_deadline_at === null))
          let hasQualifyingElevatedReview = false
          if (
            repoBinding.elevated_review === 'on' &&
            repoBinding.elevated_review_profile !== null
          ) {
            const reviewGate = await findQualifyingReviewStage(
              c,
              task.id,
              expectedHeadSha,
              diffRes.value,
            )
            if (reviewGate.ok) {
              const elevatedVerify = verifyElevatedReviewGate(
                reviewGate.value.elevatedReviewGate,
                expectedHeadSha,
                diffRes.value,
                repoBinding,
                task.handoff,
              )
              hasQualifyingElevatedReview = elevatedVerify.ok
            }
          }
          mergeGovernance = {
            changedFiles: allChanged,
            hasReadyChecks,
            hasQualifyingElevatedReview,
            hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
            hasMergePolicyAuthority,
            factsComplete: true,
            canObserveCurrentHeadChecks,
            missingFactRecheckCount,
          }
        }
      }
    }
  }

  let scopeExpansion: ScopeExpansionReevalFacts | null = null
  const isScopeReq =
    isScopeExpansionDecisionMeta({
      actionCategory: request.action_category,
      decisionKey: request.decision_key,
      constraints: request.constraints,
      options: request.options.map((o) => o.text),
    }) || task.last_error?.startsWith('SCOPE_VIOLATION:') === true
  if (isScopeReq) {
    const workflowNode = await workflowNodeForTicketInTx(c, task.id)
    const fromConstraints = parseJsonConstraintPaths(request.constraints, [
      'scope_expansion_paths:',
      'outside_workflow_paths:',
      'requested_scope_paths:',
    ])
    const fromResources = extractCandidateScopePaths(
      request.impact.affected_resources,
      task.worktree_path,
    )
    const fromLastError =
      fromConstraints.length === 0 &&
      fromResources.length === 0 &&
      typeof task.last_error === 'string'
        ? (() => {
            const m = /越界文件=\[([^\]]+)\]/.exec(task.last_error)
            return extractRelativePathsFromText(m?.[1] ?? task.last_error).filter(
              (p) =>
                workflowNode === null || !workflowNode.scope_paths.some((sc) => scopeAllows(sc, p)),
            )
          })()
        : []
    const requestedPaths =
      fromConstraints.length > 0
        ? fromConstraints
        : fromResources.length > 0
          ? fromResources
          : fromLastError
    if (requestedPaths.length > 0 || !task.last_error?.startsWith('SCOPE_VIOLATION:')) {
      const parallelConflicts = await findParallelActiveScopeConflictsInTx(
        c,
        task.repo_id,
        task.id,
        requestedPaths,
      )
      const authority =
        workflowNode === null
          ? null
          : await resolveEffectiveScopeAuthorityInTx(c, {
              workflowId: workflowNode.workflow_id,
              workflowScopePaths: workflowNode.workflow_scope_paths,
              nodeScopePaths: workflowNode.scope_paths,
              repoId: task.repo_id,
              repoDefaultScopePaths: repoBinding?.default_scope_paths ?? null,
            })
      const siblingConflicts =
        workflowNode === null || requestedPaths.length === 0
          ? []
          : await findSameWorkflowSiblingScopeConflictsInTx(
              c,
              workflowNode.workflow_id,
              workflowNode.id,
              requestedPaths,
              workflowNode.scope_paths,
            )
      const hasNonGeneratedSiblingConflict = siblingConflicts.some(
        (item) => !isDeterministicGeneratedOrLockPath(item.candidatePath),
      )
      scopeExpansion = {
        isScopeExpansion: true,
        requestedPaths,
        workflowScopePaths: workflowNode?.workflow_scope_paths ?? [],
        ...(authority === null ? {} : { ownerCeilingPaths: authority.ownerCeilingPaths }),
        repoDefaultScopePaths: repoBinding?.default_scope_paths ?? null,
        parallelConflicts,
        hasSiblingNodeScopeConflict: hasNonGeneratedSiblingConflict,
      }
    }
  }

  let authValidForChecks: boolean | null = null
  if (request.action_category === 'ticket.check.reobserve-exhausted') {
    authValidForChecks =
      checkTarget !== null &&
      (await checkAuthorizationAvailable(c, checkTarget, Number(task.control_generation), now))
  }

  const repoElevatedReview: RepoElevatedReviewPolicy =
    repoBinding === null
      ? { mode: 'off', paths: null, profile: null, passes: 1 }
      : {
          mode: repoBinding.elevated_review,
          paths: repoBinding.elevated_paths,
          profile: repoBinding.elevated_review_profile,
          passes: repoBinding.elevated_review_passes,
        }

  const gitCap = runtimeInfo?.gitCap ?? (await probeGitMergeProofCapability())
  const runtimeVersion = runtimeInfo?.runtimeVersion ?? readRuntimeVersion()
  const runtimeCapabilityTag = `${runtimeVersion}:${gitCap.fingerprint}`
  const previousStages = await listManagedTicketStagesInTx(c, task.id)
  const rawExecuteCheckpoint =
    task.current_stage === 'execute' ? extractExecuteCheckpoint(task, previousStages) : null
  let executeCheckpointSummary: {
    readonly verified: boolean
    readonly commitCount: number
    readonly headCommit: string
    readonly digest: string
  } | null = null
  let checkpointProvenanceStatus: string | null = null
  if (
    task.current_stage === 'execute' &&
    !hasHumanConfirmed &&
    !hasManualPause &&
    request.kind !== 'approval' &&
    request.action_category !== 'merge_pr.redline' &&
    task.worktree_path.trim() !== '' &&
    (rawExecuteCheckpoint !== null ||
      task.last_error?.includes('SCHEMA_VIOLATION') === true ||
      task.last_error?.includes('PROTOCOL_ERROR') === true ||
      task.last_error?.includes('RUN_TIMEOUT') === true ||
      task.last_error?.includes('RUN_STALLED') === true)
  ) {
    const wt = await inspectTicketWorktree(task.worktree_path)
    if (wt.ok) {
      const wfNode = await workflowNodeForTicketInTx(c, task.id)
      const prov = await verifyWorktreeCommitProvenance({
        task,
        previous: previousStages,
        workflowNode: wfNode,
        repoBinding,
        expectedInput: expectedInputCommit(task, previousStages),
        worktree: wt.value,
        mode: 'autonomous',
        dbClient: c,
        now,
      })
      if (prov.ok) {
        const digest =
          prov.value.checkpoint?.checkpoint_digest ??
          rawExecuteCheckpoint?.checkpoint_digest ??
          sha256CanonicalJson({ head: wt.value.head, diff: prov.value.diffDigestValue })
        executeCheckpointSummary = {
          verified: true,
          commitCount: prov.value.commits.length,
          headCommit: wt.value.head,
          digest,
        }
        checkpointProvenanceStatus = 'verified'
      } else if (rawExecuteCheckpoint !== null) {
        checkpointProvenanceStatus = prov.reasonCode
      }
    } else if (rawExecuteCheckpoint !== null) {
      checkpointProvenanceStatus = 'WORKTREE_UNAVAILABLE'
    }
  }

  const parallelConflictsSignature =
    scopeExpansion === null
      ? null
      : sha256CanonicalJson(
          scopeExpansion.parallelConflicts.map((item) => ({
            taskId: item.taskId,
            candidatePath: item.candidatePath,
            conflictingScope: item.conflictingScope,
          })),
        )
  const factEpochTag = computeFactEpochTag({
    controlGeneration: Number(task.control_generation),
    prHeadSha: checkTarget?.head_sha ?? null,
    checkTargetStatus: checkTarget?.status ?? null,
    qualifyingReviewHead: latestReviewRow?.output_commit ?? null,
    elevatedReviewProfile: repoBinding?.elevated_review_profile ?? null,
    elevatedReviewUnavailable: elevatedUnavailableObj !== null,
    runtimeVersion,
    gitCapabilityFingerprint: gitCap.fingerprint,
    checkpointDigest:
      executeCheckpointSummary?.digest ?? rawExecuteCheckpoint?.checkpoint_digest ?? null,
    checkpointProvenanceStatus,
    prBaseSha: repoBinding?.default_branch ?? null,
    checkConclusionDigest: checkTarget?.failure_kind ?? null,
    ...(parallelConflictsSignature === null ? {} : { parallelConflictsSignature }),
  })
  const priorReeval = readHumanReevalState(task.handoff)
  const runtimeCapabilityChanged =
    priorReeval !== null &&
    priorReeval.request_id === request.id &&
    priorReeval.fact_epoch_tag !== factEpochTag

  const attribution = attributeEscalation({
    projectId: task.repo_id,
    repoAutonomyPreset: repoBinding?.autonomy_preset ?? 'conservative',
    repoProtectedPaths: repoBinding?.protected_paths ?? null,
    repoMaxAutoMergeFiles: repoBinding?.max_auto_merge_files ?? 30,
    repoElevatedReview,
    lastErrorCode: normalizedErrorCode(task.last_error),
    lastError: task.last_error,
    hasManualPauseEvent: hasManualPause,
    hasHumanConfirmedResolution: hasHumanConfirmed,
    request,
    latestResolution,
    latestProposal,
    activePolicies,
    allPolicies,
    activeDecisions,
    mergeGovernance,
    scopeExpansion,
    authValidForChecks,
    headDriftReason,
    nowIso: now,
    ...(nonBusinessState === null
      ? {}
      : { nonBusinessCooldownAttempts: nonBusinessState.cooldown_attempts }),
    ...(executeCheckpointSummary === null ? {} : { executeCheckpoint: executeCheckpointSummary }),
    gitMergeProofReady: gitCap.ready,
    runtimeCapabilityChanged,
  })

  const repoConfigTag =
    repoBinding === null
      ? ''
      : computeRepoConfigTag({
          autonomy_preset: repoBinding.autonomy_preset,
          protected_paths: repoBinding.protected_paths,
          max_auto_merge_files: repoBinding.max_auto_merge_files,
          elevated_review: repoBinding.elevated_review,
          elevated_paths: repoBinding.elevated_paths,
          elevated_review_profile: repoBinding.elevated_review_profile,
          elevated_review_passes: repoBinding.elevated_review_passes,
          default_scope_paths: repoBinding.default_scope_paths,
        })
  const policyEpochTag = computePolicyEpochTag(allPolicies, activeDecisions)

  return {
    attribution,
    repoBinding,
    repoConfigTag,
    policyEpochTag,
    factEpochTag,
    checkTarget,
    executeCheckpoint: executeCheckpointSummary,
    runtimeCapabilityTag,
  }
}

const waitingHumanPrSyncRetryAfterMs = new Map<string, number>()

export async function tryReevaluateWaitingHuman(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
): Promise<TianwenSupervisorTickResult | null> {
  if (candidate.anomaly !== 'recheck_waiting_human') return null
  const nowFn = deps.now ?? (() => new Date().toISOString())
  const isPrSyncOnly = candidate.task.anomaly_bucket === 'waiting_human_pr_sync'
  if (deps.pullRequestStates?.getPullRequest !== undefined) {
    const syncNowIso = nowFn()
    const syncNowMs = Date.parse(syncNowIso)
    const retryAfter = waitingHumanPrSyncRetryAfterMs.get(candidate.task.id)
    const prevObs = readLivePrObservation(candidate.task.handoff)
    const prevObservedMs = prevObs === null ? Number.NaN : Date.parse(prevObs.observed_at)
    const obsStillFresh =
      !isPrSyncOnly &&
      Number.isFinite(prevObservedMs) &&
      Number.isFinite(syncNowMs) &&
      syncNowMs - prevObservedMs < MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS
    const inErrorCooldown =
      retryAfter !== undefined && Number.isFinite(syncNowMs) && syncNowMs < retryAfter

    if (inErrorCooldown) {
      if (isPrSyncOnly) return null
    } else if (!obsStillFresh) {
      const prevObservedHead = prevObs?.observed_head_sha
      const synced = await syncWaitingHumanPrState({
        taskId: candidate.task.id,
        pullRequestStates: deps.pullRequestStates,
        ...(deps.requiredChecks === undefined ? {} : { requiredChecks: deps.requiredChecks }),
        now: syncNowIso,
      })
      if (synced.ok) {
        waitingHumanPrSyncRetryAfterMs.delete(candidate.task.id)
        if (synced.value.kind === 'settled_external_merge') {
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: 'settle_external_pr_merge',
            status: synced.value.status,
            detail: synced.value.detail,
          }
        }
        if (synced.value.kind === 'settled_same_head_checks_ready') {
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: 'settle_same_head_checks_ready',
            status: 'PR_READY',
            detail: synced.value.detail,
          }
        }
        if (synced.value.kind === 'auto_adopted') {
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: 'auto_adopt_pr_head',
            status: 'READY',
            detail: synced.value.detail,
          }
        }
        if (isPrSyncOnly) {
          if (
            synced.value.kind === 'head_updated_waiting_human' &&
            synced.value.observedHeadSha !== prevObservedHead
          ) {
            return {
              kind: 'deterministic_recovery',
              taskId: candidate.task.id,
              action: 'observe_waiting_human_pr_head',
              status: 'WAITING_HUMAN',
              detail: synced.value.detail,
            }
          }
          return null
        }
      } else {
        if (Number.isFinite(syncNowMs)) {
          waitingHumanPrSyncRetryAfterMs.set(
            candidate.task.id,
            syncNowMs + MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
          )
        }
        if (isPrSyncOnly) return null
      }
    }
  } else if (isPrSyncOnly) {
    return null
  }
  if (
    deps.pullRequestStates !== undefined &&
    candidate.task.last_error?.startsWith('CI_REWORK_LIMIT:') === true &&
    (await reobserveClearedPrConflict(candidate.task.id, deps.pullRequestStates, nowFn))
  )
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'auto_reobserve_checks',
      status: 'CHECKING',
      detail: 'GitHub 确认当前 PR 与原提交的冲突已消失，重新读取必需检查。',
    }
  const now = nowFn()

  const phase1 = await asRole('keel_control', async (c) => {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
    if (!wfLock.ok) return { kind: 'noop' as const }
    const locked = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [candidate.task.id],
      )
    ).rows[0]
    if (
      locked === undefined ||
      locked.status !== 'WAITING_HUMAN' ||
      locked.pending_decision_id === null ||
      locked.pending_decision_revision === null
    ) {
      return { kind: 'noop' as const }
    }
    if (
      locked.lease_token !== null &&
      locked.lease_until !== null &&
      Date.parse(locked.lease_until) > Date.parse(now)
    ) {
      return { kind: 'noop' as const }
    }
    const request = await getDecisionRequest(
      locked.pending_decision_id,
      locked.pending_decision_revision,
      c,
    )
    if (request === null || request.status !== 'WAITING_HUMAN') {
      return { kind: 'noop' as const }
    }
    if (request.expires_at !== undefined && Date.parse(request.expires_at) <= Date.parse(now)) {
      return { kind: 'noop' as const }
    }
    const hasHumanConfirmed = await hasHumanConfirmedResolutionInTx(c, request.id)
    if (hasHumanConfirmed) {
      return { kind: 'noop' as const }
    }

    const ctx = await loadEscalationContextInTx(c, locked, request, now, {
      ...(deps.runtimeVersion === undefined ? {} : { runtimeVersion: deps.runtimeVersion }),
    })
    const priorReeval = readHumanReevalState(locked.handoff)
    const triggerMode = evaluateHumanReevalTrigger({
      prior: priorReeval,
      requestId: request.id,
      repoConfigTag: ctx.repoConfigTag,
      policyEpochTag: ctx.policyEpochTag,
      factEpochTag: ctx.factEpochTag,
      nowIso: now,
      hasHumanConfirmed,
      highAutonomy: resolveAutonomyRuntimeCapabilities(ctx.repoBinding?.autonomy_preset)
        .unboundedDeterministicRecheck,
      hasDeterministicDecision:
        ctx.attribution.recommendedExit === 'fulfill_project_decision' ||
        ctx.attribution.recommendedExit === 'auto_expand_generated_scope' ||
        ctx.attribution.recommendedExit === 'refresh_scope_expansion_options',
    })
    if (triggerMode === 'none') {
      if (priorReeval !== null) {
        const refreshed = mergeSupervisionHandoffJson(locked.handoff, {
          humanReeval: {
            ...priorReeval,
            sql_epoch_tag: candidate.task.reeval_epoch_tag,
          },
        })
        await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
          locked.id,
          refreshed,
        ])
      }
      return { kind: 'noop' as const }
    }

    const priorCount =
      priorReeval !== null && priorReeval.request_id === request.id ? priorReeval.reeval_count : 0
    const nextCount =
      triggerMode === 'deterministic_fact_recheck'
        ? priorCount
        : Math.min(MAX_HUMAN_REEVALS_PER_REQUEST, priorCount + 1)
    let exit = ctx.attribution.recommendedExit
    let reasonDetail = ctx.attribution.ownerOnlyReason
    let scopeOverrides:
      | {
          readonly question?: string
          readonly options?: readonly string[]
          readonly option_specs?: readonly DecisionOptionLike[]
          readonly constraints?: readonly string[]
          readonly impact?: DecisionRequest['impact']
        }
      | undefined

    if (exit === 'auto_expand_generated_scope') {
      const requestedPaths = parseJsonConstraintPaths(request.constraints, [
        'scope_expansion_paths:',
        'outside_workflow_paths:',
        'requested_scope_paths:',
      ])
      const fallbackPaths =
        requestedPaths.length > 0
          ? requestedPaths
          : (() => {
              const fromRes = extractCandidateScopePaths(
                request.impact.affected_resources,
                locked.worktree_path,
              )
              if (fromRes.length > 0) return fromRes
              if (typeof locked.last_error === 'string') {
                const m = /越界文件=\[([^\]]+)\]/.exec(locked.last_error)
                return extractRelativePathsFromText(m?.[1] ?? locked.last_error)
              }
              return []
            })()
      if (fallbackPaths.length > 0) {
        await c.query('SAVEPOINT keel_reeval_auto_expand_generated')
        const nextGen = Number(locked.control_generation) + 1
        const expanded = await expandManagedTicketScopeInTx(c, locked, fallbackPaths, nextGen, {
          autoExpanded: true,
          reason: 'parallel_conflict_cleared_generated_files',
        })
        if (!expanded.ok) {
          await c.query('ROLLBACK TO SAVEPOINT keel_reeval_auto_expand_generated')
          await c.query('RELEASE SAVEPOINT keel_reeval_auto_expand_generated')
          return { kind: 'noop' as const }
        }
        const cancelled = await cancelStaleDecisionRequestForReevalInTx(
          c,
          request.id,
          request.revision,
          now,
        )
        if (!cancelled.ok) {
          await c.query('ROLLBACK TO SAVEPOINT keel_reeval_auto_expand_generated')
          await c.query('RELEASE SAVEPOINT keel_reeval_auto_expand_generated')
          return { kind: 'noop' as const }
        }
        let nextStage = locked.current_stage
        let nextAttempts = Number(locked.attempts)
        if (locked.current_stage === 'execute') {
          const adopted = await adoptManagedTicketCommitInTx(c, locked, now, { mode: 'autonomous' })
          if (adopted.ok) {
            nextStage = adopted.value.nextStage ?? 'verify'
            nextAttempts = Math.max(nextAttempts, adopted.value.attempt)
          }
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
          clearHumanReeval: true,
          clearInfraBackoff: true,
          clearHeadDrift: true,
          clearExecuteCheckpoint: true,
          clearTechnicalRejection: true,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY',
               current_stage=$2,
               attempts=$3,
               pending_decision_id=NULL,
               pending_decision_revision=NULL,
               control_generation=$4,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               handoff=$5::jsonb,
               updated_at=$6
           WHERE id=$1`,
          [locked.id, nextStage, nextAttempts, nextGen, nextHandoff, now],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, now)
        await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
          requestId: request.id,
          revision: request.revision,
          attribution: ctx.attribution.attribution,
          ownerOnly: false,
          ownerOnlyReason: reasonDetail,
          evidenceSummary: ctx.attribution.evidenceSummary,
          recommendedExit: exit,
        })
        await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
          requestId: request.id,
          revision: request.revision,
          exit,
          toStatus: 'READY',
          stage: nextStage,
          expandedPaths: expanded.value.addedPaths,
          controlGeneration: nextGen,
          reevalCount: nextCount,
          deterministicRecheck: triggerMode === 'deterministic_fact_recheck',
        })
        await c.query('RELEASE SAVEPOINT keel_reeval_auto_expand_generated')
        return {
          kind: 'done' as const,
          result: {
            kind: 'deterministic_recovery' as const,
            taskId: locked.id,
            requestId: request.id,
            revision: request.revision,
            action: 'auto_expand_generated_scope',
            status: 'READY',
            detail: reasonDetail,
          },
        }
      }
      exit = 'keep_waiting_human'
    }

    if (exit === 'refresh_scope_expansion_options') {
      const requestedPaths = parseJsonConstraintPaths(request.constraints, [
        'scope_expansion_paths:',
        'outside_workflow_paths:',
        'requested_scope_paths:',
      ])
      const fallbackPaths =
        requestedPaths.length > 0
          ? requestedPaths
          : (() => {
              const fromRes = extractCandidateScopePaths(
                request.impact.affected_resources,
                locked.worktree_path,
              )
              if (fromRes.length > 0) return fromRes
              if (typeof locked.last_error === 'string') {
                const m = /越界文件=\[([^\]]+)\]/.exec(locked.last_error)
                return extractRelativePathsFromText(m?.[1] ?? locked.last_error)
              }
              return []
            })()
      const cleanedQuestion = request.question
        .replace(/\n\n控制面核验：目标路径[\s\S]*?需由人工协调后处理。$/, '')
        .trim()
      const preparedScope = await prepareScopeExpansionDecisionInTx(c, locked, {
        question: cleanedQuestion,
        options: request.options.map((o) => o.text),
        affectedResources:
          fallbackPaths.length > 0 ? fallbackPaths : request.impact.affected_resources,
      })
      if (preparedScope.expandable) {
        const superseded = await supersedeDecisionRequestForReevalInTx(c, {
          requestId: request.id,
          revision: request.revision,
          now,
          nextStatus: 'WAITING_HUMAN',
          overrides: {
            question: preparedScope.question,
            options: preparedScope.options,
            ...(preparedScope.optionSpecs === undefined
              ? {}
              : { option_specs: preparedScope.optionSpecs }),
            constraints: preparedScope.constraints,
            ...(preparedScope.scopedResources === undefined
              ? {}
              : {
                  impact: {
                    ...request.impact,
                    affected_resources: [...preparedScope.scopedResources],
                  },
                }),
          },
        })
        if (superseded.ok) {
          const refreshedTag =
            (await computeSqlEpochTagInTx(c, locked.id, ctx.runtimeCapabilityTag)) ??
            candidate.task.reeval_epoch_tag
          const stamped = mergeSupervisionHandoffJson(locked.handoff, {
            humanReeval: buildHumanReevalStamp({
              existing: priorReeval,
              requestId: superseded.value.id,
              revision: superseded.value.revision,
              now,
              attribution: ctx.attribution.attribution,
              lastReason: reasonDetail,
              ownerOnly: true,
              repoConfigTag: ctx.repoConfigTag,
              policyEpochTag: ctx.policyEpochTag,
              factEpochTag: ctx.factEpochTag,
              sqlEpochTag: refreshedTag,
              reevalCount: nextCount,
            }),
          })
          await c.query(
            `UPDATE managed_ticket_task
             SET pending_decision_revision=$2,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [locked.id, superseded.value.revision, stamped, now],
          )
          await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
            requestId: superseded.value.id,
            revision: superseded.value.revision,
            attribution: ctx.attribution.attribution,
            ownerOnly: true,
            ownerOnlyReason: reasonDetail,
            evidenceSummary: ctx.attribution.evidenceSummary,
            recommendedExit: exit,
            reevalCount: nextCount,
          })
          await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
            requestId: superseded.value.id,
            fromRevision: request.revision,
            toRevision: superseded.value.revision,
            exit,
            toStatus: 'WAITING_HUMAN',
            controlGeneration: Number(locked.control_generation),
            reevalCount: nextCount,
            deterministicRecheck: triggerMode === 'deterministic_fact_recheck',
          })
          return {
            kind: 'done' as const,
            result: {
              kind: 'deterministic_recovery' as const,
              taskId: locked.id,
              requestId: superseded.value.id,
              revision: superseded.value.revision,
              action: 'refresh_scope_expansion_options',
              status: 'WAITING_HUMAN',
              detail: reasonDetail,
            },
          }
        }
      }
      exit = 'keep_waiting_human'
    }

    if (exit === 'resume_technical_recovery') {
      let nextStage = locked.current_stage
      let nextAttempts = Number(locked.attempts)
      if (locked.current_stage === 'execute' && ctx.executeCheckpoint?.verified === true) {
        const adopted = await adoptManagedTicketCommitInTx(c, locked, now, { mode: 'autonomous' })
        if (!adopted.ok) {
          return { kind: 'noop' as const }
        }
        nextStage = adopted.value.nextStage ?? 'verify'
        nextAttempts = Math.max(nextAttempts, adopted.value.attempt)
      }
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) return { kind: 'noop' as const }
      assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
      const nextGen = Number(locked.control_generation) + 1
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearHumanReeval: true,
        clearInfraBackoff: true,
        clearHeadDrift: true,
        clearExecuteCheckpoint: true,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             current_stage=$2,
             attempts=$3,
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$4,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$5::jsonb,
             updated_at=$6
         WHERE id=$1`,
        [locked.id, nextStage, nextAttempts, nextGen, nextHandoff, now],
      )
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, now)
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
        requestId: request.id,
        revision: request.revision,
        exit,
        toStatus: 'READY',
        stage: nextStage,
        controlGeneration: nextGen,
        reevalCount: nextCount,
        deterministicRecheck: triggerMode === 'deterministic_fact_recheck',
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'deterministic_recovery' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'resume_technical_recovery',
          status: 'READY',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'propose_repo_scope_followup') {
      const preparedScope = await prepareScopeExpansionDecisionInTx(c, locked, {
        question: request.question,
        options: request.options.map((o) => o.text),
        affectedResources: request.impact.affected_resources,
      })
      if (!preparedScope.repoFollowupEligible) {
        exit = 'keep_waiting_human'
        reasonDetail =
          '受控跨工作流技术扩圈前置复核未通过（越出 default_scope_paths、命中敏感路径或存在并行写冲突），保守保留人工裁决。'
      } else {
        scopeOverrides = {
          question: preparedScope.question,
          options: preparedScope.options,
          ...(preparedScope.optionSpecs === undefined
            ? {}
            : { option_specs: preparedScope.optionSpecs }),
          constraints: preparedScope.constraints,
          ...(preparedScope.scopedResources === undefined
            ? {}
            : {
                impact: {
                  ...request.impact,
                  reversibility: 'partially_reversible',
                  affected_resources: [...preparedScope.scopedResources],
                },
              }),
        }
      }
    }

    const recordKeepWaitingHuman = async (
      overrideExit: 'keep_waiting_human' = 'keep_waiting_human',
    ) => {
      const seenFingerprints =
        triggerMode === 'deterministic_fact_recheck'
          ? [...(priorReeval?.seen_fact_fingerprints ?? []), ctx.factEpochTag].slice(-20)
          : priorReeval?.seen_fact_fingerprints
      const deterministicCount =
        triggerMode === 'deterministic_fact_recheck'
          ? (priorReeval?.deterministic_recheck_count ?? 0) + 1
          : priorReeval?.deterministic_recheck_count
      const stamped = mergeSupervisionHandoffJson(locked.handoff, {
        humanReeval: buildHumanReevalStamp({
          existing: priorReeval,
          requestId: request.id,
          revision: request.revision,
          now,
          attribution: ctx.attribution.attribution,
          lastReason: reasonDetail,
          ownerOnly: ctx.attribution.ownerOnly,
          recheckAfter: ctx.attribution.recheckAfter,
          repoConfigTag: ctx.repoConfigTag,
          policyEpochTag: ctx.policyEpochTag,
          factEpochTag: ctx.factEpochTag,
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          reevalCount: nextCount,
          deterministicRecheckCount: deterministicCount,
          ...(triggerMode === 'deterministic_fact_recheck'
            ? { lastDeterministicRecheckAt: now }
            : {}),
          seenFactFingerprints: seenFingerprints,
        }),
      })
      await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        locked.id,
        stamped,
      ])
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: ctx.attribution.ownerOnly,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        reevalCount: nextCount,
        ...(deterministicCount === undefined
          ? {}
          : { deterministicRecheckCount: deterministicCount }),
        recommendedExit: overrideExit,
      })
      return { kind: 'noop' as const }
    }

    if (exit === 'keep_waiting_human') {
      return recordKeepWaitingHuman('keep_waiting_human')
    }

    if (exit === 'requeue_merge_gate') {
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) return { kind: 'noop' as const }
      assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'PolicyReevalRequeueMerge')
      const nextGen = Number(locked.control_generation) + 1
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearDowngrades: true,
        clearHumanReeval: true,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$3::jsonb,
             updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, nextHandoff, now],
      )
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'PR_READY', null, now)
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
        requestId: request.id,
        revision: request.revision,
        exit,
        toStatus: 'PR_READY',
        controlGeneration: nextGen,
        reevalCount: nextCount,
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'deterministic_recovery' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'requeue_merge_gate',
          status: 'PR_READY',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'reobserve_merge_checks') {
      if (ctx.checkTarget === null || ctx.repoBinding === null) {
        return recordKeepWaitingHuman('keep_waiting_human')
      }
      await c.query('SAVEPOINT keel_reeval_reobserve_merge_checks')
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) {
        await c.query('ROLLBACK TO SAVEPOINT keel_reeval_reobserve_merge_checks')
        await c.query('RELEASE SAVEPOINT keel_reeval_reobserve_merge_checks')
        return { kind: 'noop' as const }
      }
      assertManagedTicketStatusTransition(locked.status, 'CHECKING', 'SupervisorReobserve')
      const nextGen = Number(locked.control_generation) + 1
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearDowngrades: true,
        clearHumanReeval: true,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='CHECKING',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$3::jsonb,
             updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, nextHandoff, now],
      )
      const rebound = await rebindCheckTargetPermitIfNeededInTx(
        c,
        {
          ...locked,
          status: 'CHECKING',
          control_generation: nextGen,
          last_error: null,
        },
        ctx.checkTarget,
        now,
      )
      const authAvailable = await checkAuthorizationAvailable(c, rebound.target, nextGen, now)
      if (!authAvailable) {
        await c.query('ROLLBACK TO SAVEPOINT keel_reeval_reobserve_merge_checks')
        await c.query('RELEASE SAVEPOINT keel_reeval_reobserve_merge_checks')
        const deniedReason =
          '检查目标关联授权或控制绑定已失效，无法自动重观测 required checks，保留人工裁决。'
        const fallbackStamped = mergeSupervisionHandoffJson(locked.handoff, {
          humanReeval: buildHumanReevalStamp({
            existing: priorReeval,
            requestId: request.id,
            revision: request.revision,
            now,
            attribution: 'missing_or_denied_authority',
            lastReason: deniedReason,
            ownerOnly: true,
            repoConfigTag: ctx.repoConfigTag,
            policyEpochTag: ctx.policyEpochTag,
            factEpochTag: ctx.factEpochTag,
            sqlEpochTag: candidate.task.reeval_epoch_tag,
            reevalCount: nextCount,
          }),
        })
        await c.query(
          `UPDATE managed_ticket_task SET handoff=$2::jsonb, updated_at=$3 WHERE id=$1`,
          [locked.id, fallbackStamped, now],
        )
        await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
          requestId: request.id,
          revision: request.revision,
          attribution: 'missing_or_denied_authority',
          ownerOnly: true,
          ownerOnlyReason: deniedReason,
          evidenceSummary: ctx.attribution.evidenceSummary,
          recommendedExit: 'keep_waiting_human',
          reevalCount: nextCount,
        })
        return { kind: 'noop' as const }
      }
      if (
        rebound.target.status === 'FAILED' &&
        rebound.target.failure_kind !== 'CHECK_RED' &&
        rebound.target.reobserve_deadline_at === null
      ) {
        await c.query(
          `UPDATE managed_check_target
           SET status='CHECKING',
               failure_kind=NULL,
               last_error=NULL,
               next_attempt_at=$2,
               reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
               updated_at=$2
           WHERE id=$1`,
          [rebound.target.id, now],
        )
      } else if (rebound.target.status === 'PENDING' || rebound.target.status === 'CHECKING') {
        await c.query(
          `UPDATE managed_check_target
           SET next_attempt_at=LEAST(COALESCE(next_attempt_at, $2::timestamptz), $2::timestamptz),
               updated_at=$2
           WHERE id=$1`,
          [rebound.target.id, now],
        )
      }
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'WAITING_GATEWAY', null, now)
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
        reevalCount: nextCount,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
        requestId: request.id,
        revision: request.revision,
        exit,
        toStatus: 'CHECKING',
        controlGeneration: nextGen,
        reevalCount: nextCount,
        targetId: rebound.target.id,
      })
      await c.query('RELEASE SAVEPOINT keel_reeval_reobserve_merge_checks')
      return {
        kind: 'done' as const,
        result: {
          kind: 'deterministic_recovery' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'reobserve_merge_checks',
          status: 'CHECKING',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'requeue_elevated_review') {
      if (
        ctx.repoBinding === null ||
        ctx.repoBinding.elevated_review !== 'on' ||
        ctx.repoBinding.elevated_review_profile === null
      ) {
        return { kind: 'noop' as const }
      }
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) return { kind: 'noop' as const }
      assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
      const nextGen = Number(locked.control_generation) + 1
      const elevatedReviewSnapshot: Record<string, unknown> = {
        mode: ctx.repoBinding.elevated_review,
        paths: ctx.repoBinding.elevated_paths,
        profile: ctx.repoBinding.elevated_review_profile,
        passes: ctx.repoBinding.elevated_review_passes,
      }
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearDowngrades: true,
        clearHumanReeval: true,
        clearInfraBackoff: true,
        elevatedReviewSnapshot,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             current_stage='review',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$3::jsonb,
             updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, nextHandoff, now],
      )
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, now)
      await invalidateNodeEvidenceIfBound(c, locked.id, 'requeue_elevated_review', ['review'])
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
        requestId: request.id,
        revision: request.revision,
        exit,
        toStatus: 'READY',
        stage: 'review',
        controlGeneration: nextGen,
        reevalCount: nextCount,
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'deterministic_recovery' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'requeue_elevated_review',
          status: 'READY',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'cooldown_pause') {
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) return { kind: 'noop' as const }
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const prevExit = readNonBusinessExitState(locked.handoff)
      const cooldownAttempts = (prevExit?.cooldown_attempts ?? 0) + 1
      const isMergeFactsMissing =
        request.action_category === 'merge_pr.redline' ||
        request.action_category === 'merge_pr.elevated_review'
      const isReobserve = request.action_category === 'ticket.check.reobserve-exhausted'
      const code = isMergeFactsMissing
        ? 'MERGE_FACTS_UNAVAILABLE'
        : isReobserve
          ? 'CHECK_REOBSERVE_EXHAUSTED'
          : 'HEAD_DRIFT_LIMIT'
      const nextGen = isReobserve
        ? Number(locked.control_generation)
        : Number(locked.control_generation) + 1
      const missingFactsEntry = ctx.attribution.evidenceSummary.find((entry) =>
        entry.startsWith('merge_missing_facts='),
      )
      const missingFacts =
        isMergeFactsMissing && missingFactsEntry !== undefined
          ? missingFactsEntry
              .slice('merge_missing_facts='.length)
              .split(',')
              .filter((item) => item.length > 0)
          : undefined
      const retryCondition = isMergeFactsMissing
        ? 'worktree_diff_and_bound_pr_checks_available_on_epoch_change'
        : isReobserve
          ? 'ci_checks_cooldown_or_remote_state_change'
          : 'remote_branch_stabilized_after_cooldown'
      const exitMeta: NonBusinessExitMetadata = {
        attribution: 'transient_resource_unavailable',
        code,
        reason: reasonDetail,
        retry_condition: retryCondition,
        next_retry_at: ctx.attribution.recheckAfter,
        cooldown_attempts: cooldownAttempts,
        exited_at: now,
        ...(missingFacts === undefined ? {} : { missing_facts: missingFacts }),
      }
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearHumanReeval: true,
        nonBusinessExit: exitMeta,
      })
      await pauseTaskNonBusinessInTx(c, locked, {
        lastError: `${code}: ${reasonDetail}`,
        handoff: nextHandoff,
        now,
        transitionTrigger: null,
        nextControlGeneration: nextGen,
        isolateReason: reasonDetail,
      })
      if (isMergeFactsMissing) {
        const blockedSqlEpochTag = await computeSqlEpochTagInTx(
          c,
          locked.id,
          ctx.runtimeCapabilityTag,
        )
        const stampedHandoff = mergeSupervisionHandoffJson(nextHandoff, {
          nonBusinessExit: {
            ...exitMeta,
            blocked_sql_epoch_tag: blockedSqlEpochTag,
          },
        })
        await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
          locked.id,
          stampedHandoff,
        ])
      }
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      await ticketEvent(c, locked.id, 'ManagedNonBusinessExit', {
        code,
        attribution: exitMeta.attribution,
        reason: reasonDetail,
        retryCondition: exitMeta.retry_condition,
        cooldownAttempts,
        nextRetryAt: ctx.attribution.recheckAfter,
        ...(missingFacts === undefined ? {} : { missingFacts }),
        status: 'PAUSED',
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'cooldown' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: isMergeFactsMissing
            ? 'merge_facts_unavailable_pause'
            : 'non_business_cooldown_pause',
          status: 'PAUSED',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'terminate_failed') {
      const cancelled = await cancelStaleDecisionRequestForReevalInTx(
        c,
        request.id,
        request.revision,
        now,
      )
      if (!cancelled.ok) return { kind: 'noop' as const }
      assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
      const nextGen = Number(locked.control_generation) + 1
      const prevExit = readNonBusinessExitState(locked.handoff)
      const code =
        request.action_category === 'ticket.ci.rework-limit'
          ? 'CI_REWORK_LIMIT'
          : request.action_category === 'ticket.delivery.head-drift-limit'
            ? 'HEAD_DRIFT_LIMIT'
            : request.action_category === 'ticket.check.reobserve-exhausted'
              ? 'CHECK_REOBSERVE_EXHAUSTED'
              : 'SUPERVISOR_RESCUE_BUDGET_EXHAUSTED'
      const exitMeta: NonBusinessExitMetadata = {
        attribution: 'no_feasible_path',
        code,
        reason: reasonDetail,
        retry_condition: 'operator_fix_or_new_task_after_root_cause_resolved',
        next_retry_at: null,
        cooldown_attempts: prevExit?.cooldown_attempts ?? 0,
        exited_at: now,
      }
      await terminateTaskNonBusinessInTx(c, locked, {
        exitMeta,
        lastError: `${code}: ${reasonDetail}`.slice(0, 2000),
        isolateReason: reasonDetail,
        now,
        nextGeneration: nextGen,
        clearHumanReeval: true,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: 'no_feasible_path',
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'budget_exhausted' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'non_business_terminate_failed',
          status: 'FAILED',
          detail: reasonDetail,
        },
      }
    }

    if (exit === 'fulfill_project_decision') {
      await c.query('SAVEPOINT keel_reeval_fulfill_decision')
      const superseded = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: request.id,
        revision: request.revision,
        now,
        nextStatus: 'PROCESSING',
      })
      if (!superseded.ok) {
        await c.query('ROLLBACK TO SAVEPOINT keel_reeval_fulfill_decision')
        return { kind: 'noop' as const }
      }
      const nextGen = Number(locked.control_generation) + 1
      const stamped = mergeSupervisionHandoffJson(locked.handoff, {
        humanReeval: buildHumanReevalStamp({
          existing: priorReeval,
          requestId: superseded.value.id,
          revision: superseded.value.revision,
          now,
          attribution: ctx.attribution.attribution,
          lastReason: reasonDetail,
          ownerOnly: false,
          repoConfigTag: ctx.repoConfigTag,
          policyEpochTag: ctx.policyEpochTag,
          factEpochTag: ctx.factEpochTag,
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          reevalCount: nextCount,
        }),
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET pending_decision_revision=$2,
             handoff=$3::jsonb,
             updated_at=$4
         WHERE id=$1`,
        [locked.id, superseded.value.revision, stamped, now],
      )
      const fulfilled = await tryFulfillDecisionDeterministicallyInTx(c, {
        requestId: superseded.value.id,
        revision: superseded.value.revision,
        now,
        modelUsed: false,
      })
      if (!fulfilled.ok || fulfilled.value === null) {
        await c.query('ROLLBACK TO SAVEPOINT keel_reeval_fulfill_decision')
        const blockedReason =
          '当前存在唯一项目决定但暂不满足策略证据或预算门禁，保留 WAITING_HUMAN。'
        const fallbackStamped = mergeSupervisionHandoffJson(locked.handoff, {
          humanReeval: buildHumanReevalStamp({
            existing: priorReeval,
            requestId: request.id,
            revision: request.revision,
            now,
            attribution: 'missing_or_denied_authority',
            lastReason: blockedReason,
            ownerOnly: true,
            repoConfigTag: ctx.repoConfigTag,
            policyEpochTag: ctx.policyEpochTag,
            factEpochTag: ctx.factEpochTag,
            sqlEpochTag: candidate.task.reeval_epoch_tag,
            reevalCount: nextCount,
          }),
        })
        await c.query(
          `UPDATE managed_ticket_task SET handoff=$2::jsonb,updated_at=$3 WHERE id=$1`,
          [locked.id, fallbackStamped, now],
        )
        await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
          requestId: request.id,
          revision: request.revision,
          attribution: 'missing_or_denied_authority',
          ownerOnly: true,
          ownerOnlyReason: blockedReason,
          evidenceSummary: ctx.attribution.evidenceSummary,
          recommendedExit: 'keep_waiting_human',
          reevalCount: nextCount,
        })
        return { kind: 'noop' as const }
      }
      if (fulfilled.value.taskStatus === 'CANCELLED') {
        await syncCancelledNodeAndConvergeWorkflowInTx(
          c,
          locked.id,
          'STOPPED_BY_DECISION',
          '项目决定自动兑现停止',
          now,
        )
      } else {
        await moveWorkflowNodeAndSyncInTx(
          c,
          locked.id,
          fulfilled.value.taskStatus === 'CHECKING'
            ? 'WAITING_GATEWAY'
            : fulfilled.value.taskStatus,
          null,
          now,
        )
      }
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: ctx.attribution.attribution,
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
        reevalCount: nextCount,
      })
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
        requestId: superseded.value.id,
        fromRevision: request.revision,
        toRevision: superseded.value.revision,
        exit,
        toStatus: fulfilled.value.taskStatus,
        controlGeneration: nextGen,
        reevalCount: nextCount,
        deterministicFulfillment: true,
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'deterministic_recovery' as const,
          taskId: locked.id,
          requestId: superseded.value.id,
          revision: superseded.value.revision,
          action: 'reeval_project_decision_fulfilled',
          status: fulfilled.value.taskStatus,
          detail: fulfilled.value.resolution.rationale,
        },
      }
    }

    // deterministic_fact_recheck 仅阻止进入天问 LLM；上方确定性零 LLM 出口已完成分派
    if (triggerMode === 'deterministic_fact_recheck') {
      return recordKeepWaitingHuman('keep_waiting_human')
    }

    // reevaluate_with_tianwen | propose_repo_scope_followup
    const decideRunner = deps.decide
    if (decideRunner === undefined) return { kind: 'noop' as const }
    const superseded = await supersedeDecisionRequestForReevalInTx(c, {
      requestId: request.id,
      revision: request.revision,
      now,
      nextStatus: 'PROCESSING',
      ...(scopeOverrides === undefined ? {} : { overrides: scopeOverrides }),
    })
    if (!superseded.ok) return { kind: 'noop' as const }

    const nextGen = Number(locked.control_generation) + 1
    const stamped = mergeSupervisionHandoffJson(locked.handoff, {
      humanReeval: buildHumanReevalStamp({
        existing: priorReeval,
        requestId: superseded.value.id,
        revision: superseded.value.revision,
        now,
        attribution: ctx.attribution.attribution,
        lastReason: reasonDetail,
        ownerOnly: false,
        repoConfigTag: ctx.repoConfigTag,
        policyEpochTag: ctx.policyEpochTag,
        factEpochTag: ctx.factEpochTag,
        sqlEpochTag: candidate.task.reeval_epoch_tag,
        reevalCount: nextCount,
      }),
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET pending_decision_revision=$2,
           control_generation=$3,
           lease_token=NULL,
           lease_until=NULL,
           handoff=$4::jsonb,
           updated_at=$5
       WHERE id=$1`,
      [locked.id, superseded.value.revision, nextGen, stamped, now],
    )
    await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
      requestId: request.id,
      revision: request.revision,
      attribution: ctx.attribution.attribution,
      ownerOnly: false,
      ownerOnlyReason: reasonDetail,
      evidenceSummary: ctx.attribution.evidenceSummary,
      recommendedExit: exit,
      reevalCount: nextCount,
    })
    await ticketEvent(c, locked.id, 'ManagedHumanEscalationReevaluated', {
      requestId: superseded.value.id,
      fromRevision: request.revision,
      toRevision: superseded.value.revision,
      exit,
      controlGeneration: nextGen,
      reevalCount: nextCount,
    })
    return {
      kind: 'run_tianwen' as const,
      taskId: locked.id,
      request: superseded.value,
      exit,
      runtimeCapabilityTag: ctx.runtimeCapabilityTag,
      decideRunner,
    }
  })

  if (phase1.kind === 'noop') return null
  if (phase1.kind === 'done') return phase1.result

  const tianwenRes = await runTicketTianwen(
    phase1.decideRunner,
    phase1.request.id,
    phase1.request.revision,
    {
      now: () => now,
      ...(deps.allowedProfiles === undefined ? {} : { allowedProfiles: deps.allowedProfiles }),
      ...(deps.failoverPolicy === undefined ? {} : { failoverPolicy: deps.failoverPolicy }),
    },
  )
  if (!tianwenRes.ok) return null
  if (tianwenRes.value.failover?.deferred === true) {
    return {
      kind: 'cooldown',
      taskId: phase1.taskId,
      requestId: phase1.request.id,
      revision: phase1.request.revision,
      action: 'reeval_tianwen_deferred',
      status: tianwenRes.value.status,
      detail: tianwenRes.value.rationale ?? '再评估调用遇临时故障进入冷却重试',
    }
  }
  if (tianwenRes.value.status === 'WAITING_HUMAN') {
    await asRole('keel_control', async (c) => {
      const tag = await computeSqlEpochTagInTx(c, phase1.taskId, phase1.runtimeCapabilityTag)
      if (tag === null) return
      const cur = (
        await c.query<{
          status: string
          pending_decision_id: string | null
          pending_decision_revision: number | null
          handoff: unknown
        }>(
          `SELECT status, pending_decision_id, pending_decision_revision, handoff
           FROM managed_ticket_task WHERE id=$1 FOR UPDATE`,
          [phase1.taskId],
        )
      ).rows[0]
      if (
        cur === undefined ||
        cur.status !== 'WAITING_HUMAN' ||
        cur.pending_decision_id !== phase1.request.id ||
        cur.pending_decision_revision !== phase1.request.revision
      ) {
        return
      }
      const priorReeval = readHumanReevalState(cur.handoff)
      if (priorReeval === null) return
      await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        phase1.taskId,
        mergeSupervisionHandoffJson(cur.handoff, {
          humanReeval: {
            ...priorReeval,
            sql_epoch_tag: tag,
          },
        }),
      ])
    })
    return {
      kind: 'escalated',
      taskId: phase1.taskId,
      requestId: phase1.request.id,
      revision: phase1.request.revision,
      action: 'reevaluate_waiting_human',
      status: 'WAITING_HUMAN',
      detail: tianwenRes.value.rationale ?? '再评估后仍需项目所有者决定，已保留 WAITING_HUMAN',
    }
  }

  return {
    kind: 'rescued',
    taskId: phase1.taskId,
    requestId: phase1.request.id,
    revision: phase1.request.revision,
    action:
      phase1.exit === 'propose_repo_scope_followup'
        ? 'propose_repo_scope_followup'
        : 'reevaluate_waiting_human',
    status: tianwenRes.value.status,
    detail: tianwenRes.value.rationale ?? `再评估后已自动推进至 ${tianwenRes.value.status}`,
  }
}
