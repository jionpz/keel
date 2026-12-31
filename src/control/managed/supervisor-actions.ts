/**
 * 天问监督器脱敏诊断上下文构建与 Step F 受控动作结算执行器（#393 / #377）。
 *
 * 职责边界：
 *   - 构建仅含脱敏持久化事实与工作区评估的只读 `Context`（`buildSanitizedDiagnosisContext`）；
 *   - 在 Control Plane 事务内严格复核状态、`control_generation`、`lease_token`、SAVEPOINT
 *     临时预算与策略/红线后执行 `supervision_plan.recommended_action` 全部分支并记录审计事件。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { Context, ContextSection, Usage } from '../../contracts/types.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  JstackTicketPackage,
  TianwenDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE } from '../../shared/jstack-session-directive.js'
import {
  type AutonomyPreset,
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  matchesProtectedPath,
} from '../../shared/redline-policy.js'
import { normalizedScopePaths } from '../../shared/scope-paths.js'
import { blockPendingActionsInTx } from './action-control.js'
import { getRepoBinding, type RepoActionBinding } from './action-store.js'
import {
  ADAPTIVE_COOLDOWN_ERROR_PREFIX,
  type AdaptiveBudgetDecision,
  type AdaptiveRescuePolicyConfig,
  computeStrategyFingerprint,
  DEPENDENCY_WAIT_ERROR_PREFIX,
  deriveRepoExplicitMaxAttempts,
  evaluateAdaptiveRescueBudget,
  type IndependentBudgetLedger,
  type ProgressEvidenceSnapshot,
  REPLAN_CHILD_ERROR_PREFIX,
  type VerifiedRecoveryExperienceStat,
} from './adaptive-rescue-policy.js'
import {
  detectCircularDependencyWaitInTx,
  readIndependentBudgetLedgerInTx,
  spawnControlledReplanWorkflowInTx,
} from './adaptive-rescue-store.js'
import { computeNextAttemptSlice, resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import {
  extractTaskGitHubObservationFromHandoff,
  readRootWorkflowBudgetUsageInTx,
  type readTaskObservedFacts,
  type TaskGitHubObservationSummary,
} from './budget-evidence.js'
import { closeOpenCheckTargetsOnTerminalInTx } from './check-store.js'
import {
  getDecisionRequest,
  listDelegationPoliciesInTx,
  resolveTianwenProposalInTx,
  submitTianwenProposalInTx,
} from './decision-store.js'
import { filterActiveDelegationPolicies, SCOPE_FOLLOWUP_ERROR_PREFIX } from './escalation-policy.js'
import type { LivenessAnomalyKind } from './liveness-policy.js'
import {
  type ActiveRescueSnapshot,
  MAX_TECHNICAL_PROPOSAL_REJECTIONS,
  mergeSupervisionHandoffJson,
  optionForAction,
  type RescueHistoryEntry,
  readSupervisionState,
  type SupervisoryOptionAction,
  TECHNICAL_REJECTION_BASE_BACKOFF_MS,
  TECHNICAL_REJECTION_MAX_BACKOFF_MS,
} from './supervisor-handoff.js'
import {
  escalateTaskForHumanInTx,
  invalidateNodeEvidenceIfBound,
  prepareCleanOwnerEscalationRequestInTx,
  stampSupervisorEscalationAttributionInTx,
  terminateTaskNonBusinessInTx,
} from './supervisor-human-reeval.js'
import {
  type SelectedAnomalyCandidate,
  SUPERVISOR_ACTION_CATEGORY,
  type SupervisorFailoverSummary,
  sanitizeSupervisionText,
} from './supervisor-scanner.js'
import {
  buildRepoGuardrailsSnapshot,
  compactDiagnosticSnapshotJson,
  extractTaskCooldownSnapshot,
  selectActiveDelegationPoliciesForPrompt,
  type TaskExternalDiagnosticState,
} from './task-diagnostic-snapshot.js'
import { buildTianwenProposal } from './tianwen-failover-policy.js'
import {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  type TicketResumeWorktreeAssessment,
} from './ticket-resume.js'
import {
  expandManagedTicketScopeInTx,
  findParallelActiveScopeConflictsInTx,
  spawnControlledScopeFollowupWorkflowInTx,
  workflowNodeForTicketInTx,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  type listManagedTicketStagesInTx,
  ticketEvent,
} from './ticket-store.js'
import { snapshotAndResetWorktree } from './ticket-workspace.js'
import {
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncCancelledNodeAndConvergeWorkflowInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

function supervisorInstruction(): string {
  return (
    `${MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE}\n` +
    '你是天问，本项目的自治监督者与用户代表（仅运行在 Execution Plane，只能提出结构化提案，' +
    '没有数据库与 GitHub 写权限）。你收到了经 Control Plane 脱敏的任务现场、失败历史、工作区评估与项目授权策略。\n' +
    '请诊断根因并仅在项目 DelegationPolicy 授权范围内推荐可逆修复方案（`supervision_plan`），填写：\n' +
    '- `recommendation="answer"` 与匹配所选动作前缀的 `answer_option_id`，并在 `basis_refs` 中引用有效 `DelegationPolicy` id/version；\n' +
    '- 若为工作树漂移可优先选 `adopt_commit`（严格在 scope 内）或带备份 ref 的 `reset_worktree`；\n' +
    '- 若 `github_observations` 显示远端排队等待检查或暂时限流（含 `retry_not_before`），优先选 `cooldown_reschedule` 等待真实事件，不误判为缺少授权；若明确为 `check_gate.failed_checks` 或 `merge_queue_observation` 检查失败，可结合事实选 `rework` 并指出精确失败检查；\n' +
    '- 若为代码/环境问题可逆修复请选 `rework` 并给出明确 `guidance` 与 `rollback_method`；\n' +
    '- 若为模型/Harness 故障且 `allowed_diagnostic_profiles` 非空可切换为授权名单内 `diagnostic_profile`（`switch_diagnostic_profile`）；\n' +
    '- 若扩展 scope 且在 `workflow_scope_paths` 内非红线（绝不可命中 `repo_guardrails.protected_paths` 或敏感代码路径），选 `expand_scope` 并写 `expand_scope_paths`；\n' +
    '- 结合 `external_state` 避免盲目重试：仅在 `external_state.latest_check_target.reobserve_available === true` 时提议 `reobserve_checks`；若存在 `uncertain_outbox_count > 0` 或 `policy_summary.revoked_without_active === true`，不得绕过对账或引用失效策略；\n' +
    '- 若属于真实业务取舍、权限越界或缺乏授权，必须将缺口写入 `missing_authority` 并推荐 `escalate_human`（由人工决定），绝不可越权代答；\n' +
    '- `operator_summary` 必须用 1–3 句简明中文直接告诉人工操作者故障原因与建议动作。\n' +
    '只输出一个符合给定 JSON Schema 的 `TianwenDecision` JSON 对象。'
  )
}

export function buildSanitizedDiagnosisContext(input: {
  readonly task: ManagedTicketTask
  readonly ticketPackage: JstackTicketPackage
  readonly anomaly: LivenessAnomalyKind
  readonly assessment: TicketResumeWorktreeAssessment | null
  readonly stages: Awaited<ReturnType<typeof listManagedTicketStagesInTx>>
  readonly workflowScopePaths: readonly string[] | null
  readonly parentAcceptance?: readonly string[] | null
  readonly policies: readonly DelegationPolicyVersion[]
  readonly now?: string
  readonly repoBinding?: RepoActionBinding | null
  readonly externalState?: TaskExternalDiagnosticState | null
  readonly observedFacts: Awaited<ReturnType<typeof readTaskObservedFacts>>
  readonly githubObservations?: TaskGitHubObservationSummary | null
  readonly memory: unknown
  readonly rescueHistory: readonly RescueHistoryEntry[]
  readonly allowedProfiles: readonly string[]
  readonly adaptiveGuidance?: {
    readonly fault_fingerprint: string
    readonly budget_decision: AdaptiveBudgetDecision
    readonly ledger: IndependentBudgetLedger
    readonly verified_recovery_experience: readonly VerifiedRecoveryExperienceStat[]
  }
  readonly request: DecisionRequest
}): Context {
  const section = (id: string, content: string, sourceRef: string): ContextSection => ({
    id,
    content,
    source_ref: sourceRef,
    source_kind: 'fixed',
    priority: 'required',
    tokens: Math.ceil(content.length / 4),
  })

  const resolvedGithubObservations =
    input.githubObservations === undefined
      ? extractTaskGitHubObservationFromHandoff(input.task.handoff)
      : input.githubObservations
  const policyView = selectActiveDelegationPoliciesForPrompt(input.policies, input.now)
  const snapshot = compactDiagnosticSnapshotJson({
    anomaly: input.anomaly,
    ticket: {
      id: input.task.id,
      ticket_id: input.ticketPackage.ticket.id,
      ticket_title: input.ticketPackage.ticket.title,
      stage: input.task.current_stage,
      status: input.task.status,
      attempts: input.task.attempts,
      max_attempts: input.task.max_attempts,
      completion_target: input.ticketPackage.completion_target,
      last_error:
        input.task.last_error === null ? null : sanitizeSupervisionText(input.task.last_error, 800),
    },
    worktree_assessment: input.assessment
      ? {
          kind: input.assessment.kind,
          expectedInput: input.assessment.expectedInput,
          ...(input.assessment.kind === 'drifted'
            ? { head: input.assessment.head, clean: input.assessment.clean }
            : input.assessment.kind === 'adoptable_commit'
              ? { head: input.assessment.head }
              : input.assessment.kind === 'missing_worktree'
                ? { detail: sanitizeSupervisionText(input.assessment.detail, 400) }
                : {}),
        }
      : null,
    workflow_scope_paths: input.workflowScopePaths,
    ...(input.parentAcceptance === undefined ? {} : { parent_acceptance: input.parentAcceptance }),
    ...(input.repoBinding === undefined
      ? {}
      : { repo_guardrails: buildRepoGuardrailsSnapshot(input.repoBinding) }),
    ...(input.externalState === undefined ? {} : { external_state: input.externalState }),
    cooldown_state: extractTaskCooldownSnapshot(input.task.handoff),
    allowed_diagnostic_profiles: input.allowedProfiles,
    rescue_history: input.rescueHistory.slice(-8).map((entry) => ({
      request_id: entry.request_id,
      fault_fingerprint: entry.fault_fingerprint,
      ...(entry.strategy_fingerprint === undefined
        ? {}
        : { strategy_fingerprint: entry.strategy_fingerprint }),
      ...(entry.fault_class === undefined ? {} : { fault_class: entry.fault_class }),
      action: entry.action,
      effective: entry.effective,
      ...(entry.progress_reason === undefined ? {} : { progress_reason: entry.progress_reason }),
      ...(entry.budget_consumed === undefined ? {} : { budget_consumed: entry.budget_consumed }),
      ...(entry.error_signature === undefined ? {} : { error_signature: entry.error_signature }),
    })),
    ...(input.adaptiveGuidance === undefined
      ? {}
      : {
          adaptive_rescue_guidance: {
            fault_fingerprint: input.adaptiveGuidance.fault_fingerprint,
            remaining_rescues: input.adaptiveGuidance.budget_decision.remaining_rescues,
            effective_cap: input.adaptiveGuidance.budget_decision.effective_cap,
            remaining_cost_usd: input.adaptiveGuidance.budget_decision.remaining_cost_usd,
            remaining_tokens: input.adaptiveGuidance.budget_decision.remaining_tokens,
            remaining_duration_ms: input.adaptiveGuidance.budget_decision.remaining_duration_ms,
            independent_counters: {
              ci_reobserve_count: input.adaptiveGuidance.ledger.ci_reobserve_count,
              head_drift_count: input.adaptiveGuidance.ledger.head_drift_count,
              code_rework_count: input.adaptiveGuidance.ledger.code_rework_count,
              supervisory_rescue_count: input.adaptiveGuidance.ledger.supervisory_rescue_count,
              inherited_rescues: input.adaptiveGuidance.ledger.inherited_rescues,
              inherited_cost_usd: input.adaptiveGuidance.ledger.inherited_cost_usd,
            },
            selection_rationale: input.adaptiveGuidance.budget_decision.selection_rationale,
            exit_condition: input.adaptiveGuidance.budget_decision.exit_condition,
            ...(input.adaptiveGuidance.budget_decision.soft_signals === undefined
              ? {}
              : { soft_signals: input.adaptiveGuidance.budget_decision.soft_signals }),
            exhausted_strategies: input.adaptiveGuidance.budget_decision.ranked_candidates
              .filter((r) => r.already_exhausted)
              .map((r) => r.action),
            recovery_candidates: input.adaptiveGuidance.budget_decision.ranked_candidates,
            verified_recovery_experience: input.adaptiveGuidance.verified_recovery_experience,
          },
        }),
    stage_history: input.stages.slice(-8).map((s) => ({
      stage: s.stage,
      attempt: s.attempt,
      status: s.status,
      error: s.error === null ? null : sanitizeSupervisionText(s.error, 400),
      output_commit: s.output_commit,
    })),
    delegation_policies: policyView.active_policies,
    policy_summary: {
      total_policies_count: policyView.total_policies_count,
      active_policies_count: policyView.active_policies.length,
      revoked_without_active: policyView.revoked_without_active,
    },
    observed_facts: input.observedFacts,
    ...(resolvedGithubObservations === null
      ? {}
      : { github_observations: resolvedGithubObservations }),
    project_memory: input.memory,
    request: {
      id: input.request.id,
      revision: input.request.revision,
      kind: input.request.kind,
      decision_key: input.request.decision_key,
      action_category: input.request.action_category,
      options: input.request.options,
      impact: input.request.impact,
    },
  })

  const sections: ContextSection[] = [
    section('role', supervisorInstruction(), 'fixed:managed/tianwen-supervisor-v1'),
    {
      ...section('facts', snapshot, `managed-supervisor:${input.task.id}/${input.request.id}`),
      source_kind: 'artifact',
    },
    section(
      'output',
      `只输出一个符合此 JSON Schema 的 JSON 对象：\n${JSON.stringify(MANAGED_SCHEMAS.tianwen_decision)}`,
      'fixed:managed/tianwen-output-v1',
    ),
  ]

  return {
    context_id: randomUUID(),
    recipe_id: 'managed-ticket/tianwen-supervisor',
    recipe_version: '1',
    sections,
    total_tokens: sections.reduce((sum, s) => sum + s.tokens, 0),
    dropped: [],
  }
}

type SupervisorPlan = NonNullable<TianwenDecision['supervision_plan']>

function readSupervisorActionPlan(
  request: Pick<DecisionRequest, 'options'>,
  plan: TianwenDecision['supervision_plan'],
  choiceId: string | undefined,
): Result<SupervisorPlan> {
  if (plan === undefined) {
    return err(makeError('SCHEMA_VIOLATION', '可执行监督提案缺少结构化 supervision_plan'))
  }
  const expected = optionForAction(request, plan.recommended_action)
  if (expected === undefined || choiceId !== expected.id) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `监督提案的动作 ${plan.recommended_action} 与当前请求的答案选项不一致`,
      ),
    )
  }
  return ok(plan)
}

/** 只核对当前菜单和结构，不授予权限；真实拒绝/弃权留给控制面。 */
export function checkSupervisorRunnableProposalShape(
  request: Pick<DecisionRequest, 'options'>,
  decision: TianwenDecision,
): Result<void> {
  if (
    decision.recommendation === 'reject' ||
    (decision.recommendation === 'defer' &&
      (decision.supervision_plan === undefined ||
        decision.supervision_plan.recommended_action === 'escalate_human') &&
      decision.answer_option_id === undefined &&
      (decision.missing_authority.length > 0 ||
        decision.unresolved_conflicts.length > 0 ||
        decision.supervision_plan?.recommended_action === 'escalate_human'))
  ) {
    return ok(undefined)
  }
  const shape = readSupervisorActionPlan(
    request,
    decision.supervision_plan,
    decision.answer_option_id,
  )
  return shape.ok ? ok(undefined) : shape
}

export interface ApprovedSupervisorSettlementResult {
  readonly kind: 'rejected' | 'escalated' | 'rescued'
  readonly status: string
  readonly action?: SupervisoryOptionAction | 'expand_scope_followup_workflow'
  readonly detail: string
  readonly workflowId?: string
  readonly plan?: TianwenDecision['supervision_plan']
  readonly retryableLockConflict?: boolean
  readonly releaseToFailoverReason?: string
}

export async function executeApprovedSupervisorActionInTx(
  c: PoolClient,
  input: {
    readonly candidate: SelectedAnomalyCandidate
    readonly prepared: {
      readonly task: ManagedTicketTask
      readonly autonomyPreset: AutonomyPreset
      readonly request: DecisionRequest
      readonly controlGeneration: number
      readonly currentProgress: ProgressEvidenceSnapshot
      readonly stableFaultFingerprint: string
      readonly verifiedExperience: readonly VerifiedRecoveryExperienceStat[]
      readonly adaptiveCfg: AdaptiveRescuePolicyConfig
      readonly originalError: string | null
    }
    readonly attemptId: string
    readonly decision: TianwenDecision
    readonly faultFingerprint: string
    readonly allowedProfiles: readonly string[]
    readonly settleTime: string
    readonly failoverSummaryBase: SupervisorFailoverSummary
    readonly roundUsage?: Usage
  },
): Promise<ApprovedSupervisorSettlementResult> {
  const { candidate, prepared, attemptId, decision, settleTime } = input
  const offeredPlan = decision.supervision_plan

  const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
  if (!wfLock.ok) {
    return {
      kind: 'rejected',
      status: prepared.task.status,
      detail: wfLock.error.detail,
      retryableLockConflict: true,
    }
  }
  const locked = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      prepared.task.id,
    ])
  ).rows[0]
  if (
    locked === undefined ||
    locked.status !== 'WAITING_HUMAN' ||
    locked.pending_decision_id !== prepared.request.id ||
    locked.pending_decision_revision !== prepared.request.revision ||
    locked.lease_token !== attemptId ||
    Number(locked.control_generation) !== prepared.controlGeneration
  ) {
    return {
      kind: 'rejected',
      status: locked?.status ?? 'UNKNOWN',
      detail: '陈旧或并发失效提案：任务状态、控制代次或租约已变化，拒绝接纳',
    }
  }

  const currentReq = await getDecisionRequest(prepared.request.id, prepared.request.revision, c)
  if (currentReq === null || currentReq.status !== 'PROCESSING') {
    return {
      kind: 'rejected',
      status: locked.status,
      detail: 'decision request 当前不处于可接纳状态，拒绝陈旧提案',
    }
  }

  const proposal: TianwenProposal = buildTianwenProposal(currentReq, decision)
  let usageRecorded = false
  const recordRoundUsageIfNeeded = async () => {
    if (usageRecorded || input.roundUsage === undefined) return
    usageRecorded = true
    await ticketEvent(c, locked.id, 'ManagedSupervisorUsageRecorded', {
      attemptId,
      requestId: currentReq.id,
      usage: input.roundUsage,
    })
  }
  const submitted = await submitTianwenProposalInTx(
    c,
    currentReq.id,
    currentReq.revision,
    proposal,
    settleTime,
  )
  if (!submitted.ok) {
    await recordRoundUsageIfNeeded()
    return {
      kind: 'rejected',
      status: locked.status,
      detail: `天问提案入库被拒：${submitted.error.detail}`,
      releaseToFailoverReason: submitted.error.detail,
    }
  }

  // 若非终结/升级动作需要继续运行而 attempts 已达当前 max_attempts：
  // high_autonomy 无显式 max_attempts 封顶时自动扩展 4 次切片额度；有显式上限或 conservative 时严格受根工作流剩余显式上限约束
  let grantedAttemptWithinPolicy = false
  const policies = await listDelegationPoliciesInTx(c, locked.repo_id)
  const explicitRepoMaxAttempts = deriveRepoExplicitMaxAttempts(policies, settleTime)
  const delegatedSupervisorRules = policies
    .filter((p) => p.revoked_at === undefined && p.superseded_by === undefined)
    .flatMap((p) => p.rules)
    .filter((r) => r.actions.includes(SUPERVISOR_ACTION_CATEGORY) && r.mode === 'delegated')
  const explicitSupervisorMaxAttempts =
    explicitRepoMaxAttempts ??
    delegatedSupervisorRules.reduce<number | null>(
      (max, r) =>
        r.budget_limits.max_attempts === undefined
          ? max
          : Math.max(max ?? 0, r.budget_limits.max_attempts),
      null,
    )
  const rootUsageForAttempts = await readRootWorkflowBudgetUsageInTx(c, {
    taskId: locked.id,
    now: settleTime,
  })
  const remainingExplicitAttempts =
    explicitSupervisorMaxAttempts === null
      ? null
      : explicitSupervisorMaxAttempts - rootUsageForAttempts.knownAttempts
  const classExtraBudget =
    offeredPlan === undefined
      ? 0
      : (prepared.adaptiveCfg.faultClassBudgets[offeredPlan.fault_class]?.maxExtraStageAttempts ??
        0)
  const boundedRequestedExtra =
    offeredPlan === undefined
      ? 0
      : Math.min(offeredPlan.rescue_budget.max_extra_stage_attempts ?? 0, classExtraBudget)
  const isResumableRescueAction =
    offeredPlan !== undefined &&
    !['isolate_cancel', 'terminate_failed', 'escalate_human'].includes(
      offeredPlan.recommended_action,
    )

  await c.query('SAVEPOINT keel_supervisor_before_accept')
  const preparedCaps = resolveAutonomyRuntimeCapabilities(prepared.autonomyPreset)
  if (isResumableRescueAction && locked.attempts >= locked.max_attempts) {
    let nextMaxAttempts = computeNextAttemptSlice({
      attempts: locked.attempts,
      maxAttempts: locked.max_attempts,
      remainingExplicitAttempts,
      allowAutoExtend: preparedCaps.autoExtendAttempts,
    })
    if (
      nextMaxAttempts === null &&
      !preparedCaps.autoExtendAttempts &&
      (offeredPlan.recommended_action === 'rework' ||
        offeredPlan.recommended_action === 'targeted_investigate') &&
      boundedRequestedExtra > 0 &&
      remainingExplicitAttempts !== null &&
      remainingExplicitAttempts >= 1
    ) {
      nextMaxAttempts = locked.attempts + 1
    }
    if (nextMaxAttempts !== null && nextMaxAttempts > locked.max_attempts) {
      await c.query(`UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1`, [
        locked.id,
        nextMaxAttempts,
      ])
      grantedAttemptWithinPolicy = true
    }
  }

  const settleSupervision = readSupervisionState(locked.handoff)
  const settleHistory = settleSupervision.rescue_history ?? []
  const settleBudgetState = await readIndependentBudgetLedgerInTx(
    c,
    locked,
    policies,
    settleHistory.length,
    settleTime,
    prepared.adaptiveCfg,
  )
  const defaultUnobservableCap =
    prepared.autonomyPreset === 'high_autonomy' &&
    settleBudgetState.ownerHardCaps.maxCostUsd === null
      ? 3
      : 1
  const unobservableCap = Math.max(
    0,
    prepared.adaptiveCfg.maxUnobservableBudgetRescues ?? defaultUnobservableCap,
  )
  const effectiveRescuesUsed =
    settleBudgetState.ledger.supervisory_rescue_count + settleBudgetState.ledger.inherited_rescues
  const allowConservativeUnobservableBudget =
    preparedCaps.tokenFallbackForCostBudget || effectiveRescuesUsed < unobservableCap

  const resolved = await resolveTianwenProposalInTx(
    c,
    currentReq.id,
    currentReq.revision,
    submitted.value,
    randomUUID(),
    settleTime,
    { allowConservativeUnobservableBudget },
  )
  if (!resolved.ok || resolved.value.disposition !== 'delegated') {
    if (grantedAttemptWithinPolicy) {
      await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
    }
    const reason = !resolved.ok ? resolved.error.detail : resolved.value.rationale
    const effectiveTaskError = prepared.originalError ?? locked.last_error
    const isTechnicalFactRejection =
      (!resolved.ok && resolved.error.kind === 'STALE_EVIDENCE') ||
      (resolved.ok &&
        resolved.value.disposition === 'owner_required' &&
        (resolved.value.rationale.includes('observed_fact_ref') ||
          resolved.value.rationale.includes('提供可验证假设或验证计划以及回退方式')))
    const hasOwnerBoundary =
      offeredPlan?.fault_class === 'business_or_redline_stop' ||
      offeredPlan?.recommended_action === 'escalate_human' ||
      (decision.unresolved_conflicts.length > 0 && !isTechnicalFactRejection) ||
      decision.missing_authority.some((item) => item.trim().length > 0) ||
      (resolved.ok && resolved.value.disposition === 'denied') ||
      (!resolved.ok &&
        ['PERMISSION_DENIED', 'AUTH_FAILED', 'BUDGET_EXCEEDED'].includes(resolved.error.kind))
    const hasActiveSupervisorDelegation = delegatedSupervisorRules.length > 0
    if (!hasOwnerBoundary && hasActiveSupervisorDelegation) {
      const prevRejection = settleSupervision.technical_rejection
      const consecutiveRejections =
        (prevRejection?.fault_fingerprint === prepared.stableFaultFingerprint
          ? prevRejection.count
          : 0) + 1
      const unverifiedRefs = [...proposal.observed_fact_refs]
      const unresolvedConflicts = [...decision.unresolved_conflicts]

      // 同一故障指纹连续技术拒绝达上限时自动熔断：不再无限调用天问烧 token，直接合成确定性恢复菜单交人工拍板
      if (consecutiveRejections >= MAX_TECHNICAL_PROPOSAL_REJECTIONS) {
        const circuitSummary =
          `天问监督恢复提案连续 ${consecutiveRejections} 次因技术事实核验未通过被拒（${reason}），已自动熔断并提供确定性恢复动作。`.slice(
            0,
            1500,
          )
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          lastErrorOverride: effectiveTaskError,
          reason: 'technical_proposal_rejected_circuit_breaker',
          operatorSummary: circuitSummary,
          missingAuthority: decision.missing_authority,
          alternatives: decision.alternatives,
          ...(offeredPlan?.owner_escalation === undefined
            ? {}
            : { ownerEscalation: offeredPlan.owner_escalation }),
          worktreeKind: candidate.assessment?.kind ?? null,
          recommendedAction: offeredPlan?.recommended_action ?? null,
          recommendedDiagnosticProfile: offeredPlan?.diagnostic_profile ?? null,
          allowedDiagnosticProfiles: input.allowedProfiles,
          clearTechnicalRejection: true,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: {
            detail: reason,
            consecutiveRejections,
            faultFingerprint: prepared.stableFaultFingerprint,
            unverifiedRefs,
            unresolvedConflicts,
            circuitBreakerTripped: true,
            escalated: true,
          },
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution: 'mechanically_recoverable_fault',
        })
        await recordRoundUsageIfNeeded()
        return { kind: 'escalated', status: 'WAITING_HUMAN', detail: circuitSummary }
      }

      // 有效监督授权下遇到结构格式、选项错配或陈旧依据等技术拒绝：撤销临时请求并带指数退避冷却退回 PAUSED
      const backoffMs = Math.min(
        TECHNICAL_REJECTION_MAX_BACKOFF_MS,
        TECHNICAL_REJECTION_BASE_BACKOFF_MS * 2 ** (consecutiveRejections - 1),
      )
      const nextRetryAt = new Date((Date.parse(settleTime) || Date.now()) + backoffMs).toISOString()
      const rejectedHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        technicalRejection: {
          fault_fingerprint: prepared.stableFaultFingerprint,
          count: consecutiveRejections,
          reason: sanitizeSupervisionText(reason, 800),
          unverified_refs: unverifiedRefs,
          unresolved_conflicts: unresolvedConflicts,
          last_rejected_at: settleTime,
          next_retry_at: nextRetryAt,
        },
      })
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
         WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [currentReq.id, currentReq.revision, settleTime],
      )
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGenRejected = Number(locked.control_generation) + 1
      const restoredError = effectiveTaskError
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, handoff=$5::jsonb, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGenRejected, restoredError, settleTime, rejectedHandoff],
      )
      await isolateWorkflowNodeOnNonBusinessExitInTx(
        c,
        locked.id,
        restoredError ?? reason,
        settleTime,
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorProposalRejected', {
        requestId: currentReq.id,
        revision: currentReq.revision,
        reason: 'technical_proposal_rejected_no_owner_escalation',
        detail: reason,
        consecutiveRejections,
        nextRetryAt,
        backoffMs,
        faultFingerprint: prepared.stableFaultFingerprint,
        unverifiedRefs,
        unresolvedConflicts,
        escalated: false,
      })
      await recordRoundUsageIfNeeded()
      return { kind: 'rejected', status: 'PAUSED', detail: reason }
    }
    const cleanEscalation = await prepareCleanOwnerEscalationRequestInTx(c, {
      request: currentReq,
      task: locked,
      lastErrorOverride: effectiveTaskError,
      reason,
      operatorSummary: decision.operator_summary ?? reason,
      missingAuthority: decision.missing_authority,
      alternatives: decision.alternatives,
      ...(offeredPlan?.owner_escalation === undefined
        ? {}
        : { ownerEscalation: offeredPlan.owner_escalation }),
      worktreeKind: candidate.assessment?.kind ?? null,
      recommendedAction: offeredPlan?.recommended_action ?? null,
      recommendedDiagnosticProfile: offeredPlan?.diagnostic_profile ?? null,
      allowedDiagnosticProfiles: input.allowedProfiles,
      now: settleTime,
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET pending_decision_id=$3, pending_decision_revision=$4,
           lease_token=NULL, lease_until=NULL, updated_at=$2
       WHERE id=$1`,
      [locked.id, settleTime, cleanEscalation.request.id, cleanEscalation.request.revision],
    )
    await stampSupervisorEscalationAttributionInTx(c, locked.id, locked.handoff, {
      request: cleanEscalation.request,
      sqlEpochTag: candidate.task.reeval_epoch_tag,
      lastError: effectiveTaskError,
      attribution:
        proposal.supervision_plan?.fault_class === 'business_or_redline_stop'
          ? 'real_business_tradeoff'
          : 'missing_or_denied_authority',
      reasonCode:
        resolved.ok && resolved.value.disposition === 'denied'
          ? 'proposal_denied'
          : 'proposal_not_delegated',
      operatorSummary: decision.operator_summary ?? reason,
      now: settleTime,
    })
    await moveWorkflowNodeAndSyncInTx(c, locked.id, 'WAITING_HUMAN', reason, settleTime)
    await ticketEvent(c, locked.id, 'ManagedTicketDecisionEscalated', {
      requestId: cleanEscalation.request.id,
      requestRevision: cleanEscalation.request.revision,
      proposal,
      resolution: resolved.ok ? resolved.value : null,
      reason,
      source: 'supervisor',
    })
    await recordRoundUsageIfNeeded()
    return {
      kind: resolved.ok && resolved.value.disposition === 'denied' ? 'rejected' : 'escalated',
      status: 'WAITING_HUMAN',
      detail: reason,
    }
  }

  const resolution: DecisionResolution = resolved.value
  // 最后仍按锁内精确请求/已审结答案校验。异常只废弃本次提案，由旧租约回收路径复核，不制造本人卡。
  const checkedPlan = readSupervisorActionPlan(currentReq, offeredPlan, resolution.answer_option_id)
  if (!checkedPlan.ok) {
    await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
    await ticketEvent(c, locked.id, 'ManagedSupervisorProposalRejected', {
      requestId: currentReq.id,
      revision: currentReq.revision,
      reason: 'invalid_supervisor_action_format',
      detail: checkedPlan.error.detail,
      escalated: false,
    })
    await recordRoundUsageIfNeeded()
    return {
      kind: 'rejected',
      status: locked.status,
      detail: checkedPlan.error.detail,
      releaseToFailoverReason: checkedPlan.error.detail,
    }
  }
  const plan = checkedPlan.value

  await ticketEvent(c, locked.id, 'ManagedSupervisorDiagnosed', {
    requestId: currentReq.id,
    revision: currentReq.revision,
    anomaly: candidate.anomaly,
    faultClass: plan.fault_class,
    rootCauseCode: plan.root_cause_code,
    recommendedAction: plan.recommended_action,
    faultFingerprint: input.faultFingerprint,
    failover: input.failoverSummaryBase,
  })

  if (
    plan.fault_class === 'business_or_redline_stop' ||
    plan.recommended_action === 'escalate_human'
  ) {
    await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
    const operatorSummary =
      decision.operator_summary ?? sanitizeSupervisionText(plan.diagnosis, 380)
    await escalateTaskForHumanInTx(c, locked, {
      request: currentReq,
      lastErrorOverride: prepared.originalError ?? locked.last_error,
      reason: 'supervisor_escalated_human',
      operatorSummary,
      missingAuthority: decision.missing_authority,
      alternatives: decision.alternatives,
      ...(plan.owner_escalation === undefined ? {} : { ownerEscalation: plan.owner_escalation }),
      worktreeKind: candidate.assessment?.kind ?? null,
      recommendedAction:
        plan.recommended_action === 'escalate_human' ? null : plan.recommended_action,
      recommendedDiagnosticProfile: plan.diagnostic_profile ?? null,
      allowedDiagnosticProfiles: input.allowedProfiles,
      clearTechnicalRejection: true,
      now: settleTime,
      eventType: 'ManagedSupervisorProposalRejected',
      eventPayload: { faultClass: plan.fault_class, escalatedByProposal: true },
      sqlEpochTag: candidate.task.reeval_epoch_tag,
      attribution:
        plan.fault_class === 'business_or_redline_stop'
          ? 'real_business_tradeoff'
          : 'missing_or_denied_authority',
    })
    await recordRoundUsageIfNeeded()
    return {
      kind: 'escalated',
      status: 'WAITING_HUMAN',
      action: 'escalate_human',
      detail: operatorSummary,
      plan,
    }
  }

  // 执行 Control 侧预算/方案指纹校验后按推荐动作分发到受控恢复原语
  const nextGen = Number(locked.control_generation) + 1
  const strategyFingerprint = computeStrategyFingerprint({
    faultFingerprint: prepared.stableFaultFingerprint,
    action: plan.recommended_action,
    ...(plan.diagnostic_profile === undefined
      ? {}
      : { diagnosticProfile: plan.diagnostic_profile }),
    ...(plan.expand_scope_paths === undefined ? {} : { expandScopePaths: plan.expand_scope_paths }),
    ...(plan.dependency_wait === undefined
      ? {}
      : { dependencyTargetId: plan.dependency_wait.target_task_id }),
    ...(plan.replan_spec === undefined
      ? {}
      : { replanKeys: plan.replan_spec.sub_tickets.map((s) => s.key) }),
  })
  const settleWorkflowNode = await workflowNodeForTicketInTx(c, locked.id)
  const settleAutonomyCaps = resolveAutonomyRuntimeCapabilities(prepared.autonomyPreset)
  const settleCanSplitWorkflow =
    settleWorkflowNode !== null &&
    (settleAutonomyCaps.allowInPlaceScopeExpansion ||
      (
        await findParallelActiveScopeConflictsInTx(
          c,
          locked.repo_id,
          locked.id,
          settleWorkflowNode.scope_paths,
        )
      ).length === 0)
  const hasAdoptableCommit = candidate.assessment?.kind === 'adoptable_commit'
  const worktreeNeedsReset =
    candidate.assessment?.kind === 'drifted' || candidate.assessment?.kind === 'adoptable_commit'
  const settleBudget = evaluateAdaptiveRescueBudget({
    faultClass: plan.fault_class,
    faultFingerprint: prepared.stableFaultFingerprint,
    history: settleHistory,
    ledger: settleBudgetState.ledger,
    ownerHardCaps: settleBudgetState.ownerHardCaps,
    verifiedExperience: prepared.verifiedExperience,
    priority: 'normal',
    allowedProfilesCount: input.allowedProfiles.length,
    canSplitWorkflow: settleCanSplitWorkflow,
    autonomyPreset: prepared.autonomyPreset,
    ...(candidate.assessment === null ? {} : { hasAdoptableCommit, worktreeNeedsReset }),
    proposedAction: plan.recommended_action,
    proposedStrategyFingerprint: strategyFingerprint,
    modelRequestedMaxRescues: plan.rescue_budget.max_rescue_attempts,
    config: prepared.adaptiveCfg,
  })

  const activeRescueRecord: ActiveRescueSnapshot = {
    ...prepared.currentProgress,
    request_id: currentReq.id,
    fault_fingerprint: prepared.stableFaultFingerprint,
    strategy_fingerprint: strategyFingerprint,
    fault_class: plan.fault_class,
    action: plan.recommended_action,
    started_at: settleTime,
    cost_usd_before: settleBudgetState.ledger.cost_usd,
    tokens_before: settleBudgetState.ledger.tokens,
    declared_max_rescue_attempts: plan.rescue_budget.max_rescue_attempts,
  }

  const rejectActionWithAudit = async (reason: string) => {
    await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
    await escalateTaskForHumanInTx(c, locked, {
      request: currentReq,
      lastErrorOverride: prepared.originalError ?? locked.last_error,
      reason: 'control_precondition_rejected',
      operatorSummary: reason,
      missingAuthority: decision.missing_authority,
      alternatives: decision.alternatives,
      ...(plan.owner_escalation === undefined ? {} : { ownerEscalation: plan.owner_escalation }),
      worktreeKind: candidate.assessment?.kind ?? null,
      recommendedAction: null,
      allowedDiagnosticProfiles: input.allowedProfiles,
      clearTechnicalRejection: true,
      now: settleTime,
      eventType: 'ManagedSupervisorProposalRejected',
      eventPayload: {
        rejectedAction: plan.recommended_action,
        rootCauseCode: plan.root_cause_code,
      },
      sqlEpochTag: candidate.task.reeval_epoch_tag,
      attribution: 'missing_or_denied_authority',
    })
    await recordRoundUsageIfNeeded()
    return {
      kind: 'rejected' as const,
      status: 'WAITING_HUMAN',
      action: plan.recommended_action,
      detail: reason,
    }
  }

  if (settleBudget.kind === 'exhausted') {
    return rejectActionWithAudit(`自适应救援预算/重复限制拒绝执行：${settleBudget.reason}`)
  }

  const switchOutcome = await (async (): Promise<ApprovedSupervisorSettlementResult> => {
    switch (plan.recommended_action) {
      case 'reobserve_checks': {
        const target = (
          await c.query<{
            id: string
            status: string
            reobserve_deadline_at: string | null
            deadline_at: string
            created_at: string
          }>(
            `SELECT id, status, reobserve_deadline_at::text, deadline_at::text, created_at::text
             FROM managed_check_target
             WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
            [locked.id],
          )
        ).rows[0]
        if (target === undefined) {
          return rejectActionWithAudit('当前任务没有绑定的 managed_check_target，无法重观测')
        }
        if (
          (target.status === 'FAILED' && target.reobserve_deadline_at !== null) ||
          target.status === 'READY'
        ) {
          return rejectActionWithAudit(
            '该 check target 的一次性重观测配额已耗尽或已就绪，无法再次重观测',
          )
        }
        if (target.status === 'FAILED' && target.reobserve_deadline_at === null) {
          await c.query(
            `UPDATE managed_check_target
             SET status='CHECKING',
                 failure_kind=NULL,
                 next_attempt_at=$2,
                 reobserve_deadline_at=($2::timestamptz + GREATEST($3::timestamptz - $4::timestamptz, interval '60 seconds')),
                 updated_at=$2
             WHERE id=$1`,
            [target.id, settleTime, target.deadline_at, target.created_at],
          )
        } else {
          await c.query(
            `UPDATE managed_check_target
             SET next_attempt_at=$2,
                 updated_at=$2
             WHERE id=$1`,
            [target.id, settleTime],
          )
        }
        assertManagedTicketStatusTransition(locked.status, 'CHECKING', 'SupervisorReobserve')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='CHECKING', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearFailover: true,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) - 'ci_rework' - 'rework_envelope'
           WHERE id = $1`,
          [locked.id],
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'reobserve_checks',
          targetId: target.id,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'CHECKING',
          action: 'reobserve_checks',
          detail: '已授权重新观测 PR required checks',
          plan,
        }
      }

      case 'reverify': {
        await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor reverify', [
          'verify',
          'review',
          'land',
        ])
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', current_stage='verify', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'reverify',
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'reverify',
          detail: '已授权失效旧门禁证据并回到 verify 重验',
          plan,
        }
      }

      case 'rework': {
        await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor rework', [
          'verify',
          'review',
          'land',
        ])
        const guidance = {
          fault_class: plan.fault_class,
          root_cause_code: plan.root_cause_code,
          diagnosis: sanitizeSupervisionText(plan.diagnosis, 1500),
          guidance: sanitizeSupervisionText(plan.guidance ?? plan.expected_effect, 1500),
          rollback_method: sanitizeSupervisionText(plan.rollback_method, 500),
          recorded_at: settleTime,
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', current_stage='execute', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              supervisorGuidance: guidance,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'rework',
          requestId: currentReq.id,
          controlGeneration: nextGen,
          grantedExtraAttempt: grantedAttemptWithinPolicy,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'rework',
          detail: '天问诊断指导已写入 handoff，任务恢复 READY/execute 返工修复',
          plan,
        }
      }

      case 'adopt_commit': {
        const adopted = await adoptManagedTicketCommitInTx(c, locked, settleTime, {
          mode: 'autonomous',
        })
        if (!adopted.ok) {
          return rejectActionWithAudit(`adopt_commit 前置校验失败：${adopted.error.detail}`)
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', current_stage='verify', attempts=GREATEST(attempts,$2),
               pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$3, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$4::jsonb,
               updated_at=$5
           WHERE id=$1`,
          [
            locked.id,
            adopted.value.attempt,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'adopt_commit',
          adoptedCommit: adopted.value.commit,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'adopt_commit',
          detail: `已校验并采纳成品提交 ${adopted.value.commit}，进入 verify`,
          plan,
        }
      }

      case 'reset_worktree': {
        const assessment = await assessTicketResumeWorktree(c, locked)
        if (assessment.kind === 'missing_worktree') {
          return rejectActionWithAudit(`reset_worktree 失败：${assessment.detail}`)
        }
        let backupRef: string | undefined
        if (assessment.kind !== 'clean') {
          const cleaned = await snapshotAndResetWorktree(
            locked.worktree_path,
            assessment.expectedInput,
            locked.id,
            settleTime,
          )
          if (!cleaned.ok) {
            return rejectActionWithAudit(`reset_worktree 备份重置失败：${cleaned.error.detail}`)
          }
          backupRef = cleaned.value.backupRef
          await ticketEvent(c, locked.id, 'ManagedTicketWorktreeCleaned', {
            ...cleaned.value,
            reason: 'supervisor_reset_worktree',
          })
        }
        await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor reset_worktree', [
          'execute',
          'verify',
          'review',
          'land',
        ])
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', current_stage='execute',
               pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'reset_worktree',
          ...(backupRef === undefined ? {} : { backupRef }),
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'reset_worktree',
          detail:
            backupRef === undefined
              ? '工作区已干净并重置为 READY/execute'
              : `已备份漂移现场至 ${backupRef} 并重置恢复为 READY/execute`,
          plan,
        }
      }

      case 'expand_scope': {
        const rawPaths = plan.expand_scope_paths ?? []
        const normalized = normalizedScopePaths(rawPaths)
        if (!normalized.ok || normalized.value.length === 0) {
          return rejectActionWithAudit('expand_scope 缺少合法的 expand_scope_paths')
        }
        const binding = await getRepoBinding(locked.repo_id, c)
        const bindingCaps = resolveAutonomyRuntimeCapabilities(binding?.autonomy_preset)
        const protectedList =
          binding === null
            ? []
            : [
                ...effectiveProtectedPaths(binding.protected_paths),
                ...(bindingCaps.enforceSensitiveCodeElevatedReview
                  ? HIGH_AUTONOMY_SENSITIVE_CODE_PATHS
                  : []),
              ]
        const hitSensitive = normalized.value.filter((p) =>
          protectedList.some((pattern) => matchesProtectedPath(p, pattern)),
        )
        if (hitSensitive.length > 0) {
          return rejectActionWithAudit(
            `expand_scope 路径命中保护/敏感路径 [${hitSensitive.join(', ')}]，禁止自动扩圈`,
          )
        }
        // 开启就地扩圈能力时同仓任务各自运行在隔离私有 worktree 并由 merge queue + 新基线重验串行协调，不在节点扩圈前以静态重叠阻断
        const parallelConflicts = bindingCaps.allowInPlaceScopeExpansion
          ? []
          : await findParallelActiveScopeConflictsInTx(
              c,
              locked.repo_id,
              locked.id,
              normalized.value,
            )
        if (parallelConflicts.length > 0) {
          const preview = parallelConflicts
            .slice(0, 4)
            .map((item) => `${item.ticketId}(${item.conflictingScope})`)
            .join(', ')
          return rejectActionWithAudit(
            `expand_scope 路径与活跃并行任务 [${preview}] 写入范围冲突，拒绝自动扩圈`,
          )
        }
        const expanded = await expandManagedTicketScopeInTx(c, locked, normalized.value, nextGen, {
          autoExpanded: true,
          reason: 'supervisor_expand_scope',
        })
        if (!expanded.ok) {
          const spawned = await spawnControlledScopeFollowupWorkflowInTx(c, {
            task: locked,
            rawPaths: normalized.value,
            activePolicies: filterActiveDelegationPolicies(policies, settleTime),
            now: settleTime,
            rationale: plan.diagnosis,
          })
          if (!spawned.ok) {
            return rejectActionWithAudit(`expand_scope 越界被拒：${spawned.error.detail}`)
          }
          assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
          const followupErr = `${SCOPE_FOLLOWUP_ERROR_PREFIX}${spawned.value.childWorkflowId}`
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=$3,
                 handoff=$4::jsonb,
                 updated_at=$5
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              followupErr,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearFailover: true,
                scopeFollowup: {
                  child_workflow_id: spawned.value.childWorkflowId,
                  parent_workflow_id: spawned.value.parentWorkflowId,
                  requested_paths: spawned.value.requestedPaths,
                  repo_default_scope_paths: spawned.value.repoDefaultScopePaths,
                  created_at: settleTime,
                },
              }),
              settleTime,
            ],
          )
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'expand_scope_followup_workflow',
            childWorkflowId: spawned.value.childWorkflowId,
            expandedPaths: spawned.value.requestedPaths,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued',
            status: 'PAUSED',
            workflowId: spawned.value.childWorkflowId,
            action: 'expand_scope_followup_workflow',
            detail: `扩圈超出当前工作流，已在 repo.default_scope_paths 内创建受控后续子工作流 ${spawned.value.childWorkflowId}`,
            plan,
          }
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'expand_scope',
          expandedPaths: expanded.value.addedPaths,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'expand_scope',
          detail: `已在工作流总 scope 内扩展 [${expanded.value.nextScopePaths.join(', ')}] 并恢复 READY`,
          plan,
        }
      }

      case 'switch_diagnostic_profile': {
        const targetProfile = plan.diagnostic_profile?.trim() ?? ''
        if (targetProfile === '' || !input.allowedProfiles.includes(targetProfile)) {
          return rejectActionWithAudit(
            `诊断模型 profile '${targetProfile}' 不在已授权白名单 [${input.allowedProfiles.join(', ')}] 内`,
          )
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb,
               updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              diagnosticProfileOverride: targetProfile,
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'switch_diagnostic_profile',
          diagnosticProfile: targetProfile,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'switch_diagnostic_profile',
          detail: `已切换到授权诊断 profile=${targetProfile} 并恢复 READY`,
          plan,
        }
      }

      case 'targeted_investigate': {
        const profile = plan.diagnostic_profile?.trim()
        if (profile !== undefined && profile !== '' && !input.allowedProfiles.includes(profile)) {
          return rejectActionWithAudit(
            `targeted_investigate 指定的诊断 profile '${profile}' 不在已授权白名单内`,
          )
        }
        const focusText = sanitizeSupervisionText(
          plan.investigation_focus ?? plan.guidance ?? plan.diagnosis,
          1500,
        )
        const guidance = {
          mode: 'targeted_investigate',
          fault_class: plan.fault_class,
          root_cause_code: plan.root_cause_code,
          diagnosis: sanitizeSupervisionText(plan.diagnosis, 1500),
          guidance: focusText,
          investigation_focus: focusText,
          strategy_rationale: sanitizeSupervisionText(
            plan.strategy_rationale ?? settleBudget.selection_rationale,
            500,
          ),
          rollback_method: sanitizeSupervisionText(plan.rollback_method, 500),
          recorded_at: settleTime,
        }
        assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=$3::jsonb, updated_at=$4
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              clearFailover: true,
              supervisorGuidance: guidance,
              ...(profile ? { diagnosticProfileOverride: profile } : {}),
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'targeted_investigate',
          requestId: currentReq.id,
          controlGeneration: nextGen,
          ...(profile ? { diagnosticProfile: profile } : {}),
        })
        return {
          kind: 'rescued',
          status: 'READY',
          action: 'targeted_investigate',
          detail: '已下发定向根因调查指引并恢复 READY 重跑验证',
          plan,
        }
      }

      case 'cooldown_reschedule': {
        const rawCooldownMs = plan.cooldown_ms ?? prepared.adaptiveCfg.defaultCooldownMs
        const cooldownMs = Math.min(
          prepared.adaptiveCfg.maxCooldownMs,
          Math.max(prepared.adaptiveCfg.minCooldownMs, Math.trunc(rawCooldownMs)),
        )
        if (
          settleBudget.remaining_duration_ms !== null &&
          cooldownMs > settleBudget.remaining_duration_ms
        ) {
          return rejectActionWithAudit(
            `cooldown_reschedule 冷却时长 ${cooldownMs}ms 超出剩余任务时间预算 ${settleBudget.remaining_duration_ms}ms`,
          )
        }
        const nextRetryAt = new Date(
          (Date.parse(settleTime) || Date.now()) + cooldownMs,
        ).toISOString()
        const cooldownReason = sanitizeSupervisionText(
          plan.strategy_rationale ?? plan.diagnosis,
          500,
        )
        const cooldownErr =
          `${ADAPTIVE_COOLDOWN_ERROR_PREFIX}${nextRetryAt}:${cooldownReason}`.slice(0, 1000)
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=$3,
               handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            cooldownErr,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearFailover: true,
              adaptiveCooldown: {
                next_retry_at: nextRetryAt,
                strategy_fingerprint: strategyFingerprint,
                reason: cooldownReason,
              },
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, settleTime).catch(() => undefined)
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'ADAPTIVE_RESCUE_COOLDOWN',
          nextRetryAt,
          reason: cooldownReason,
          source: 'tianwen_supervisor',
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'cooldown_reschedule',
          nextRetryAt,
          cooldownMs,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'PAUSED',
          action: 'cooldown_reschedule',
          detail: `已安排冷却重排至 ${nextRetryAt}，到期后由 Control 自动恢复 READY`,
          plan,
        }
      }

      case 'coordinate_dependency': {
        const depWait = plan.dependency_wait
        if (depWait === undefined) {
          return rejectActionWithAudit('coordinate_dependency 缺少 dependency_wait 目标任务配置')
        }
        const targetTask = (
          await c.query<{ id: string; repo_id: string; status: string }>(
            'SELECT id, repo_id, status FROM managed_ticket_task WHERE id=$1',
            [depWait.target_task_id],
          )
        ).rows[0]
        if (targetTask === undefined || targetTask.repo_id !== locked.repo_id) {
          return rejectActionWithAudit(
            `coordinate_dependency 目标任务 ${depWait.target_task_id} 不存在或跨仓越界`,
          )
        }
        if (['FAILED', 'CANCELLED'].includes(targetTask.status)) {
          return rejectActionWithAudit(
            `coordinate_dependency 目标任务 ${depWait.target_task_id} 已进入终态 ${targetTask.status}`,
          )
        }
        if (['DONE', 'MERGED'].includes(targetTask.status)) {
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb, updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearFailover: true,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'coordinate_dependency',
            targetTaskId: targetTask.id,
            immediatelyReady: true,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued',
            status: 'READY',
            action: 'coordinate_dependency',
            detail: `前置依赖任务 ${targetTask.id} 已完成交付，立即恢复当前任务 READY`,
            plan,
          }
        }
        if (await detectCircularDependencyWaitInTx(c, locked.id, targetTask.id)) {
          return rejectActionWithAudit(
            `coordinate_dependency 在 ${locked.id} -> ${targetTask.id} 之间检测到循环等待，禁止形成死锁`,
          )
        }
        const waitMs = Math.min(
          prepared.adaptiveCfg.maxDependencyWaitMs,
          Math.max(
            prepared.adaptiveCfg.minCooldownMs,
            Math.trunc(depWait.max_wait_ms ?? prepared.adaptiveCfg.defaultDependencyWaitMs),
          ),
        )
        const waitDeadlineAt = new Date(
          (Date.parse(settleTime) || Date.now()) + waitMs,
        ).toISOString()
        const depReason = sanitizeSupervisionText(depWait.reason ?? plan.diagnosis, 500)
        const depErr = `${DEPENDENCY_WAIT_ERROR_PREFIX}${targetTask.id}:${depReason}`.slice(0, 1000)
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=$3,
               handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            depErr,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearFailover: true,
              dependencyWait: {
                target_task_id: targetTask.id,
                wait_deadline_at: waitDeadlineAt,
                reason: depReason,
              },
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, settleTime).catch(() => undefined)
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'DEPENDENCY_WAIT',
          targetTaskId: targetTask.id,
          waitDeadlineAt,
          source: 'tianwen_supervisor',
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'coordinate_dependency',
          targetTaskId: targetTask.id,
          waitDeadlineAt,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'PAUSED',
          action: 'coordinate_dependency',
          detail: `已协调依赖等待前置任务 ${targetTask.id} 完成（期限 ${waitDeadlineAt}）`,
          plan,
        }
      }

      case 'revise_plan_split': {
        if (plan.replan_spec === undefined) {
          return rejectActionWithAudit('revise_plan_split 缺少结构化 replan_spec 拆分计划')
        }
        const spawned = await spawnControlledReplanWorkflowInTx(c, {
          task: locked,
          spec: plan.replan_spec,
          faultClass: plan.fault_class,
          faultFingerprint: prepared.stableFaultFingerprint,
          strategyFingerprint,
          ledger: settleBudgetState.ledger,
          now: settleTime,
        })
        if (!spawned.ok) {
          return rejectActionWithAudit(
            `revise_plan_split 被 Control 校验拒绝：${spawned.error.detail}`,
          )
        }
        await blockPendingActionsInTx(
          c,
          locked.id,
          `受控重规划子工作流 ${spawned.value.childWorkflowId} 已接管执行`,
          settleTime,
          { taskAlreadyLocked: true },
        )
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        const replanErr = `${REPLAN_CHILD_ERROR_PREFIX}${spawned.value.childWorkflowId}`
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=$3,
               handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [
            locked.id,
            nextGen,
            replanErr,
            mergeSupervisionHandoffJson(locked.handoff, {
              clearFailover: true,
              replanFollowup: {
                child_workflow_id: spawned.value.childWorkflowId,
                parent_workflow_id: spawned.value.parentWorkflowId,
                strategy_fingerprint: strategyFingerprint,
                node_keys: spawned.value.nodeKeys,
              },
              activeRescue: activeRescueRecord,
            }),
            settleTime,
          ],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, settleTime).catch(() => undefined)
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'REPLAN_CHILD_WORKFLOW',
          childWorkflowId: spawned.value.childWorkflowId,
          nodeKeys: spawned.value.nodeKeys,
          source: 'tianwen_supervisor',
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: 'revise_plan_split',
          childWorkflowId: spawned.value.childWorkflowId,
          nodeKeys: spawned.value.nodeKeys,
          alreadyExisted: spawned.value.alreadyExisted,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: 'PAUSED',
          workflowId: spawned.value.childWorkflowId,
          action: 'revise_plan_split',
          detail: `已通过 Control 校验并生成受控拆分子工作流 ${spawned.value.childWorkflowId}（子票: ${spawned.value.nodeKeys.join(', ')}）`,
          plan,
        }
      }

      case 'isolate_cancel':
      case 'terminate_failed': {
        const targetStatus = plan.recommended_action === 'isolate_cancel' ? 'CANCELLED' : 'FAILED'
        if (
          preparedCaps.softEmpiricalRescueLimits &&
          plan.recommended_action === 'terminate_failed'
        ) {
          const allApplicableExhausted =
            settleBudget.soft_signals?.includes('all_applicable_strategies_exhausted') === true ||
            (settleBudget.ranked_candidates.length > 0 &&
              settleBudget.ranked_candidates.every((r) => r.already_exhausted))
          const declaredIrrecoverable =
            /impossible|irrecoverable|contradict|external|不可恢复|不可自动恢复|无法解决|矛盾/i.test(
              `${plan.diagnosis} ${plan.root_cause_code}`,
            ) || plan.fault_class === 'business_or_redline_stop'
          if (!allApplicableExhausted && settleHistory.length === 0 && !declaredIrrecoverable) {
            return rejectActionWithAudit(
              '高自治下尚有未尝试恢复策略且未声明不可恢复根因，拒绝首次即终结为 FAILED',
            )
          }
        }
        await blockPendingActionsInTx(
          c,
          locked.id,
          `天问监督${targetStatus === 'CANCELLED' ? '隔离取消' : '安全终结'}：${plan.root_cause_code}`,
          settleTime,
          { taskAlreadyLocked: true },
        )
        assertManagedTicketStatusTransition(
          locked.status,
          targetStatus,
          targetStatus === 'CANCELLED' ? 'CancelTicket' : 'SupervisorFailTicket',
        )
        const terminalError = sanitizeSupervisionText(
          `${targetStatus === 'CANCELLED' ? 'SUPERVISOR_ISOLATED' : 'SUPERVISOR_TERMINATED'}: ${plan.diagnosis}`,
          1500,
        )
        if (targetStatus === 'FAILED') {
          await terminateTaskNonBusinessInTx(c, locked, {
            exitMeta: {
              attribution: 'no_feasible_path',
              code: 'SUPERVISOR_TERMINATED',
              reason: terminalError,
              retry_condition: 'operator_fix_or_new_task_after_root_cause_resolved',
              next_retry_at: null,
              cooldown_attempts: 0,
              exited_at: settleTime,
            },
            lastError: terminalError,
            isolateReason: terminalError,
            now: settleTime,
            nextGeneration: nextGen,
            clearActiveRescue: true,
            clearFailover: true,
            trigger: 'supervisor_terminate_failed',
          })
        } else {
          await c.query(
            `UPDATE managed_ticket_task
             SET status=$2, pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$3, lease_token=NULL, lease_until=NULL, last_error=$4,
                 handoff=$6::jsonb, updated_at=$5
             WHERE id=$1`,
            [
              locked.id,
              targetStatus,
              nextGen,
              terminalError,
              settleTime,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearFailover: true,
                clearRepeatedFailure: true,
              }),
            ],
          )
          await closeOpenCheckTargetsOnTerminalInTx(
            c,
            locked.id,
            `TASK_TERMINAL_PRUNED: ${terminalError}`,
            settleTime,
          )
          await syncCancelledNodeAndConvergeWorkflowInTx(
            c,
            locked.id,
            terminalError,
            terminalError,
            settleTime,
          )
        }
        await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
          action: plan.recommended_action,
          terminalStatus: targetStatus,
          anomaly: candidate.anomaly,
          faultClass: plan.fault_class,
          rootCauseCode: plan.root_cause_code,
          requestId: currentReq.id,
          controlGeneration: nextGen,
        })
        return {
          kind: 'rescued',
          status: targetStatus,
          action: plan.recommended_action,
          detail: `已安全隔离/终结不可恢复故障任务为 ${targetStatus}`,
          plan,
        }
      }

      case 'escalate_human': {
        return rejectActionWithAudit('escalate_human 不应进入执行分支')
      }
    }
  })()

  if (
    switchOutcome.kind === 'rescued' &&
    !['isolate_cancel', 'terminate_failed'].includes(plan.recommended_action)
  ) {
    await ticketEvent(c, locked.id, 'ManagedSupervisorStrategySelected', {
      requestId: currentReq.id,
      faultFingerprint: prepared.stableFaultFingerprint,
      strategyFingerprint,
      faultClass: plan.fault_class,
      action: switchOutcome.action,
      selectionRationale: sanitizeSupervisionText(
        plan.strategy_rationale ?? settleBudget.selection_rationale,
        600,
      ),
      triedStrategies: settleHistory.map((h) => ({
        action: h.action,
        effective: h.effective,
        progressReason: h.progress_reason ?? null,
      })),
      expectedEffect: sanitizeSupervisionText(plan.expected_effect, 600),
      exitCondition: settleBudget.exit_condition,
      remainingRescues: settleBudget.remaining_rescues,
      remainingCostUsd: settleBudget.remaining_cost_usd,
      remainingDurationMs: settleBudget.remaining_duration_ms,
    })
  }

  await recordRoundUsageIfNeeded()

  return switchOutcome
}
