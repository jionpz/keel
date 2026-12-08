/**
 * 天问主动自治监督闭环（#364）。
 *
 * 定位与安全边界（ADR-0023 / C2）：
 *   - Control Plane 基于持久事实、租约、进展指纹与等待期限识别无 DecisionRequest 的
 *     停滞/重复失败/工作树异常/模型故障；
 *   - 先执行确定性恢复（UNCERTAIN outbox 对账、PR_CHECKS_FAILED 自动重观测/返工、可恢复瞬态现场）；
 *   - 需要智能判断时创建幂等、去重的天问监督决策请求，由 Execution Plane（`decide`）只读分析
 *     脱敏上下文并提交候选提案；
 *   - Control Plane 严格校验 status、control_generation、租约、当前有效 DelegationPolicy
 *     与前置条件后复用既有受控原语执行恢复，并追踪救援后的真实进展；
 *   - 对多任务共同系统级根因聚合脱敏证据并经 IssueGateway 创建去重修复单，等待关闭对账恢复；
 *     绝不误判正常 RUNNING、人工暂停或合法外部等待，绝不直接赋予天问 DB/GitHub 写凭据。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner, ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { type Context, type ContextSection, type Usage, ZERO_USAGE } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import type { syncTicketBranchWithBase } from '../../fact/git-push.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  JstackTicketPackage,
  TianwenProposal,
} from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  matchesProtectedPath,
  type RepoElevatedReviewPolicy,
} from '../../shared/redline-policy.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import { normalizedScopePaths } from '../../shared/scope-paths.js'
import { blockPendingActionsInTx } from './action-control.js'
import { type ManagedActionGatewayDeps, reconcileUncertainActions } from './action-gateway.js'
import { expireExecutingActions, getRepoBinding, type RepoActionBinding } from './action-store.js'
import {
  ADAPTIVE_COOLDOWN_ERROR_PREFIX,
  type AdaptiveBudgetDecision,
  type AdaptiveFaultClass,
  type AdaptiveRescueAction,
  type AdaptiveRescueHistoryEntry,
  type AdaptiveRescuePolicyConfig,
  computeStableFaultFingerprint,
  computeStrategyFingerprint,
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  DEPENDENCY_WAIT_ERROR_PREFIX,
  evaluateAdaptiveRescueBudget,
  evaluateEffectiveProgress,
  type IndependentBudgetLedger,
  normalizeErrorSignature,
  type ProgressEvidenceSnapshot,
  REPLAN_CHILD_ERROR_PREFIX,
  type TaskPriorityLevel,
  type VerifiedRecoveryExperienceStat,
} from './adaptive-rescue-policy.js'
import {
  computeRichProgressSnapshotInTx,
  detectCircularDependencyWaitInTx,
  loadVerifiedRecoveryExperienceInTx,
  readIndependentBudgetLedgerInTx,
  reconcileReplanAndAdaptiveWaits,
  spawnControlledReplanWorkflowInTx,
} from './adaptive-rescue-store.js'
import { readTaskObservedFacts } from './budget-evidence.js'
import { recoverFailedPrChecks } from './check-rework.js'
import {
  checkAuthorizationAvailable,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import { validateTianwenDecision } from './decision-protocol.js'
import {
  cancelStaleDecisionRequestForReevalInTx,
  decisionsForProject,
  escalateDecisionRequestInTx,
  getDecisionRequest,
  hasHumanConfirmedResolutionInTx,
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
  readDecisionResolution,
  resolveTianwenProposalInTx,
  submitTianwenProposalInTx,
  supersedeDecisionRequestForReevalInTx,
} from './decision-store.js'
import {
  attributeEscalation,
  computeFactEpochTag,
  computePolicyEpochTag,
  computeRepoConfigTag,
  DEFAULT_NON_BUSINESS_COOLDOWN_MS,
  type EscalationAttributionClass,
  type EscalationAttributionResult,
  evaluateHumanReevalTrigger,
  type HumanEscalationReevalState,
  hasActiveDelegatedMergeAuthority,
  MAX_HUMAN_REEVALS_PER_REQUEST,
  MAX_NON_BUSINESS_COOLDOWN_RETRIES,
  type MergeGovernanceReevalFacts,
  type NonBusinessExitMetadata,
  readHumanReevalState,
  readNonBusinessExitState,
  SCOPE_FOLLOWUP_ERROR_PREFIX,
  type ScopeExpansionReevalFacts,
} from './escalation-policy.js'
import {
  DEFAULT_LIVENESS_THRESHOLDS,
  evaluateTicketLiveness,
  isManualPauseError,
  type LivenessAnomalyKind,
  type LivenessThresholds,
  MEANINGFUL_PROGRESS_EVENT_TYPES,
  type TicketLivenessProjection,
} from './liveness-policy.js'
import {
  effectiveRedlineBaseline,
  evaluateAndQueueMergeForReadyTicket,
  findQualifyingReviewStage,
  verifyElevatedReviewGate,
} from './merge-controller.js'
import { retrieveActiveProjectDecisionsInTx } from './project-decision-query.js'
import {
  attributeSystemicFault,
  type ComponentVersionSnapshot,
  computeSystemicFingerprint,
  type SystemicFaultProbe,
  type SystemicHealingConfig,
  type SystemicUpgradeChannel,
} from './systemic-healing-policy.js'
import {
  aggregateAndLinkSystemicFault,
  buildActiveSystemicFaultSnapshot,
  reconcileSystemicIncidents,
  resolveLiveComponentVersions,
  sanitizeSystemicText,
} from './systemic-healing-store.js'
import {
  classifyTianwenFailure,
  DEFAULT_TIANWEN_FAILOVER_POLICY,
  decideFailoverAction,
  isTransientTianwenFailure,
  readTianwenFailoverState,
  selectAuthorizedFailoverProfiles,
  type TianwenFailoverPolicy,
  type TianwenFailoverState,
  type TianwenFailureCategory,
} from './tianwen-failover-policy.js'
import { validateTicketPackage } from './ticket-protocol.js'
import {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  type TicketResumeWorktreeAssessment,
} from './ticket-resume.js'
import { extractExecuteCheckpoint, verifyWorktreeCommitProvenance } from './ticket-rework.js'
import {
  expandManagedTicketScopeInTx,
  extractCandidateScopePaths,
  findParallelActiveScopeConflictsInTx,
  isScopeExpansionDecisionMeta,
  prepareScopeExpansionDecisionInTx,
  spawnControlledScopeFollowupWorkflowInTx,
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
import {
  changedFiles,
  diffDigest,
  inspectTicketWorktree,
  snapshotAndResetWorktree,
} from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

export const MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT = 2
export const SUPERVISOR_ACTION_CATEGORY = 'supervisor_recovery'
export const SUPERVISOR_DECISION_KEY = 'supervisor.rescue'

export interface SupervisorScanCursor {
  readonly updatedAt: string
  readonly taskId: string
}

export interface SupervisorScanStats {
  readonly pageSize: number
  readonly scannedRows: number
  readonly eligibleCandidates: number
  readonly wrappedAround: boolean
  readonly nextCursor: SupervisorScanCursor | null
}

export interface TianwenSupervisorDeps {
  readonly decide?: ManagedTicketDecisionRunner
  readonly actionDeps?: ManagedActionGatewayDeps
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly issueGateway?: IssueGateway
  readonly allowedProfiles?: readonly string[]
  readonly runtimeVersion?: string
  readonly componentVersions?:
    | ComponentVersionSnapshot
    | (() => Promise<ComponentVersionSnapshot> | ComponentVersionSnapshot)
  readonly systemicHealing?: SystemicHealingConfig
  readonly systemicFaultProbe?: SystemicFaultProbe
  readonly upgradeChannel?: SystemicUpgradeChannel
  readonly syncBranch?: typeof syncTicketBranchWithBase
  readonly livenessThresholds?: Partial<LivenessThresholds>
  readonly failoverPolicy?: Partial<TianwenFailoverPolicy>
  readonly adaptiveRescuePolicy?: Partial<AdaptiveRescuePolicyConfig>
  readonly now?: () => string
}

export interface TianwenSupervisorOptions {
  readonly taskId?: string
  readonly repoId?: string
  readonly pageSize?: number
  readonly cursor?: SupervisorScanCursor | null
}

export type SupervisorOutcomeKind =
  | 'deterministic_recovery'
  | 'systemic_reconciled'
  | 'systemic_issue_linked'
  | 'systemic_investigating'
  | 'systemic_deployment_pending'
  | 'systemic_recovery_blocked'
  | 'systemic_isolated'
  | 'rescued'
  | 'cooldown'
  | 'isolated'
  | 'escalated'
  | 'rejected'
  | 'budget_exhausted'

export interface SupervisorFailoverSummary {
  readonly selectedRoute?: string
  readonly switchedFrom?: readonly string[]
  readonly failureCategory?: TianwenFailureCategory
  readonly nextRetryAt?: string | null
  readonly isolatedReason?: string | null
  readonly attemptCount: number
  readonly costUsd: number
  readonly latencyMs: number
}

export interface TianwenSupervisorTickResult {
  readonly kind: SupervisorOutcomeKind
  readonly taskId?: string
  readonly workflowId?: string
  readonly requestId?: string
  readonly revision?: number
  readonly issueNumber?: number
  readonly action?: string
  readonly status: string
  readonly detail: string
  readonly scanStats?: SupervisorScanStats
  readonly failover?: SupervisorFailoverSummary
}

type RescueHistoryEntry = AdaptiveRescueHistoryEntry

interface ActiveRescueSnapshot extends ProgressEvidenceSnapshot {
  readonly request_id: string
  readonly fault_fingerprint: string
  readonly strategy_fingerprint?: string
  readonly fault_class?: AdaptiveFaultClass
  readonly action: string
  readonly started_at: string
  readonly cost_usd_before?: number | null
  readonly tokens_before?: number | null
  readonly declared_max_rescue_attempts?: number
}

interface SystemicWaitMetadata {
  readonly issue_number: number
  readonly issue_title?: string
  readonly fingerprint: string
  readonly root_cause_code: string
  readonly compatible_runtime_version?: string
  readonly baseline_commit?: string
  readonly linked_at: string
}

interface SupervisionHandoffState {
  readonly active_rescue?: ActiveRescueSnapshot
  readonly rescue_history?: readonly RescueHistoryEntry[]
  readonly deterministic_fingerprints?: readonly string[]
  readonly systemic_wait?: SystemicWaitMetadata
  readonly failover?: TianwenFailoverState
  readonly human_reeval?: HumanEscalationReevalState & { readonly sql_epoch_tag?: string }
  readonly non_business_exit?: NonBusinessExitMetadata
  readonly scope_followup?: { readonly child_workflow_id: string }
  readonly adaptive_cooldown?: {
    readonly next_retry_at: string
    readonly strategy_fingerprint: string
    readonly reason: string
  }
  readonly dependency_wait?: {
    readonly target_task_id: string
    readonly wait_deadline_at: string
    readonly reason: string
  }
  readonly replan_followup?: {
    readonly child_workflow_id: string
    readonly parent_workflow_id: string
    readonly strategy_fingerprint: string
    readonly node_keys: readonly string[]
    readonly outcome?: string
  }
}

type SupervisoryOptionAction = AdaptiveRescueAction

const SUPERVISORY_OPTIONS: readonly {
  readonly action: SupervisoryOptionAction
  readonly text: string
}[] = [
  { action: 'reobserve_checks', text: 'reobserve_checks: 重新观测当前绑定 PR 的 required checks' },
  { action: 'reverify', text: 'reverify: 在当前干净提交上重新执行 verify 门禁' },
  { action: 'rework', text: 'rework: 附带诊断指导回到 execute 执行可逆修复' },
  {
    action: 'adopt_commit',
    text: 'adopt_commit: 校验 scope 与规范后采纳已提交成品并进入 verify',
  },
  {
    action: 'reset_worktree',
    text: 'reset_worktree: 备份当前工作区现场到 refs/keel/backups/ 后重置并重跑',
  },
  {
    action: 'expand_scope',
    text: 'expand_scope: 在父工作流总范围与非红线路径内扩展节点 scope 并继续',
  },
  {
    action: 'switch_diagnostic_profile',
    text: 'switch_diagnostic_profile: 切换到已授权的诊断模型 profile 并重试当前阶段',
  },
  {
    action: 'targeted_investigate',
    text: 'targeted_investigate: 在不消耗额外代码修改预算下执行定向根因调查',
  },
  {
    action: 'cooldown_reschedule',
    text: 'cooldown_reschedule: 进入受控退避冷却窗口，到期后由 Control 自动唤醒重排',
  },
  {
    action: 'coordinate_dependency',
    text: 'coordinate_dependency: 显式等待同仓前置依赖任务交付后恢复调度',
  },
  {
    action: 'revise_plan_split',
    text: 'revise_plan_split: 在严格保留全部验收与写隔离下受控拆分/重规划子工作流',
  },
  {
    action: 'isolate_cancel',
    text: 'isolate_cancel: 停止并隔离当前故障任务以免阻塞工作流其他任务',
  },
  {
    action: 'terminate_failed',
    text: 'terminate_failed: 确认故障不可恢复并安全终结为 FAILED',
  },
  { action: 'escalate_human', text: 'escalate_human: 升级人工操作者确认与处置' },
]

function inferInitialFaultClass(
  anomaly: LivenessAnomalyKind,
  errorCode: string,
): AdaptiveFaultClass {
  if (
    anomaly === 'pr_checks_failed' ||
    anomaly === 'stale_check_target' ||
    anomaly === 'missing_check_target' ||
    errorCode.includes('CHECK') ||
    errorCode.includes('CI')
  ) {
    return 'repeated_ci_failure'
  }
  if (anomaly === 'worktree_anomaly' || errorCode.includes('WORKTREE')) return 'worktree_anomaly'
  if (
    anomaly === 'model_or_harness_fault' ||
    errorCode.includes('HARNESS') ||
    errorCode.includes('MODEL')
  ) {
    return 'model_or_harness_fault'
  }
  if (errorCode.includes('SCOPE') || errorCode.includes('EXPAN')) return 'scope_or_plan_adjustment'
  return 'stalled_execution'
}

function sanitizeText(raw: string, maxLen = 1000): string {
  return sanitizeSystemicText(raw, maxLen).replace(/[A-Za-z]:\\[^\s"'`),;]+/g, '<local-path>')
}

function normalizedErrorCode(lastError: string | null): string {
  if (lastError === null || lastError.trim() === '') return 'UNKNOWN'
  const head = lastError.split(/[:\n\s]/, 1)[0]?.trim() ?? 'UNKNOWN'
  return head.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'UNKNOWN'
}

function toIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return String(value)
}

const DEFAULT_SUPERVISOR_PAGE_SIZE = 32
const MAX_SUPERVISOR_PAGE_SIZE = 128

const supervisorScanCursors = new Map<string, SupervisorScanCursor>()
const lastServedFairness = new Map<string, { readonly repoId: string; readonly bucket: string }>()

export function resetSupervisorScanCursor(): void {
  supervisorScanCursors.clear()
  lastServedFairness.clear()
}

function scanBucketKey(options: TianwenSupervisorOptions): string {
  return `${options.repoId ?? '*'}:${options.taskId ?? '*'}`
}

function readSupervisionState(handoff: unknown): SupervisionHandoffState {
  const obj = objectRecord(handoff)
  const raw = objectRecord(obj?.supervision)
  if (raw === null) return {}
  const failover = readTianwenFailoverState(raw.failover)
  const humanReeval = readHumanReevalState(handoff)
  const rawHumanReeval = objectRecord(raw.human_reeval)
  const sqlEpochTag =
    rawHumanReeval !== null && typeof rawHumanReeval.sql_epoch_tag === 'string'
      ? rawHumanReeval.sql_epoch_tag
      : undefined
  const nonBusinessExit = readNonBusinessExitState(handoff)
  const rawScopeFollowup = objectRecord(raw.scope_followup)
  const rawCooldown = objectRecord(raw.adaptive_cooldown)
  const rawDepWait = objectRecord(raw.dependency_wait)
  const rawReplanFollowup = objectRecord(raw.replan_followup)
  return {
    ...(objectRecord(raw.active_rescue) !== null
      ? { active_rescue: raw.active_rescue as unknown as ActiveRescueSnapshot }
      : {}),
    ...(Array.isArray(raw.rescue_history)
      ? { rescue_history: raw.rescue_history as readonly RescueHistoryEntry[] }
      : {}),
    ...(Array.isArray(raw.deterministic_fingerprints)
      ? {
          deterministic_fingerprints: raw.deterministic_fingerprints.filter(
            (v): v is string => typeof v === 'string',
          ),
        }
      : {}),
    ...(objectRecord(raw.systemic_wait) !== null
      ? { systemic_wait: raw.systemic_wait as unknown as SystemicWaitMetadata }
      : {}),
    ...(failover !== null ? { failover } : {}),
    ...(humanReeval !== null
      ? {
          human_reeval: {
            ...humanReeval,
            ...(sqlEpochTag === undefined ? {} : { sql_epoch_tag: sqlEpochTag }),
          },
        }
      : {}),
    ...(nonBusinessExit !== null ? { non_business_exit: nonBusinessExit } : {}),
    ...(rawScopeFollowup !== null && typeof rawScopeFollowup.child_workflow_id === 'string'
      ? { scope_followup: { child_workflow_id: rawScopeFollowup.child_workflow_id } }
      : {}),
    ...(rawCooldown !== null && typeof rawCooldown.next_retry_at === 'string'
      ? {
          adaptive_cooldown: {
            next_retry_at: rawCooldown.next_retry_at,
            strategy_fingerprint: String(rawCooldown.strategy_fingerprint ?? ''),
            reason: String(rawCooldown.reason ?? ''),
          },
        }
      : {}),
    ...(rawDepWait !== null && typeof rawDepWait.target_task_id === 'string'
      ? {
          dependency_wait: {
            target_task_id: rawDepWait.target_task_id,
            wait_deadline_at: String(rawDepWait.wait_deadline_at ?? ''),
            reason: String(rawDepWait.reason ?? ''),
          },
        }
      : {}),
    ...(rawReplanFollowup !== null && typeof rawReplanFollowup.child_workflow_id === 'string'
      ? {
          replan_followup: {
            child_workflow_id: rawReplanFollowup.child_workflow_id,
            parent_workflow_id: String(rawReplanFollowup.parent_workflow_id ?? ''),
            strategy_fingerprint: String(rawReplanFollowup.strategy_fingerprint ?? ''),
            node_keys: Array.isArray(rawReplanFollowup.node_keys)
              ? rawReplanFollowup.node_keys.filter((v): v is string => typeof v === 'string')
              : [],
            ...(typeof rawReplanFollowup.outcome === 'string'
              ? { outcome: rawReplanFollowup.outcome }
              : {}),
          },
        }
      : {}),
  }
}

function mergeSupervisionHandoffJson(
  currentHandoff: unknown,
  patch: {
    readonly clearInfraBackoff?: boolean
    readonly clearSystemicWait?: boolean
    readonly activeRescue?: ActiveRescueSnapshot
    readonly clearActiveRescue?: boolean
    readonly rescueHistory?: readonly RescueHistoryEntry[]
    readonly deterministicFingerprints?: readonly string[]
    readonly systemicWait?: SystemicWaitMetadata
    readonly failover?: TianwenFailoverState
    readonly clearFailover?: boolean
    readonly supervisorGuidance?: Record<string, unknown>
    readonly diagnosticProfileOverride?: string
    readonly humanReeval?: HumanEscalationReevalState & { readonly sql_epoch_tag?: string }
    readonly clearHumanReeval?: boolean
    readonly nonBusinessExit?: NonBusinessExitMetadata
    readonly clearNonBusinessExit?: boolean
    readonly scopeFollowup?: Record<string, unknown>
    readonly clearScopeFollowup?: boolean
    readonly adaptiveCooldown?: Record<string, unknown>
    readonly clearAdaptiveCooldown?: boolean
    readonly dependencyWait?: Record<string, unknown>
    readonly clearDependencyWait?: boolean
    readonly replanFollowup?: Record<string, unknown>
    readonly clearDowngrades?: boolean
    readonly clearHeadDrift?: boolean
    readonly clearExecuteCheckpoint?: boolean
    readonly elevatedReviewSnapshot?: Record<string, unknown>
  },
): string {
  const base: Record<string, unknown> = { ...(objectRecord(currentHandoff) ?? {}) }
  if (patch.clearInfraBackoff === true) {
    delete base.infra_backoff
  }
  if (patch.clearHeadDrift === true) {
    delete base.head_drift_rejection
  }
  if (patch.clearExecuteCheckpoint === true) {
    delete base.execute_checkpoint
    delete base.active_writer
  }
  if (patch.clearDowngrades === true) {
    delete base.redline_downgrade
    delete base.elevated_review_downgrade
    delete base.elevated_review_unavailable
  }
  if (patch.elevatedReviewSnapshot !== undefined) {
    base.elevated_review_snapshot = patch.elevatedReviewSnapshot
  }
  if (patch.supervisorGuidance !== undefined) {
    base.supervisor_guidance = patch.supervisorGuidance
  }
  if (patch.diagnosticProfileOverride !== undefined) {
    base.diagnostic_profile_override = patch.diagnosticProfileOverride
  }
  const sup: Record<string, unknown> = { ...(objectRecord(base.supervision) ?? {}) }
  if (patch.clearSystemicWait === true) delete sup.systemic_wait
  if (patch.clearActiveRescue === true) delete sup.active_rescue
  if (patch.clearFailover === true) delete sup.failover
  if (patch.clearHumanReeval === true) delete sup.human_reeval
  if (patch.clearNonBusinessExit === true) delete sup.non_business_exit
  if (patch.clearScopeFollowup === true) delete sup.scope_followup
  if (patch.clearAdaptiveCooldown === true) delete sup.adaptive_cooldown
  if (patch.clearDependencyWait === true) delete sup.dependency_wait
  if (patch.activeRescue !== undefined) sup.active_rescue = patch.activeRescue
  if (patch.rescueHistory !== undefined) sup.rescue_history = patch.rescueHistory
  if (patch.deterministicFingerprints !== undefined) {
    sup.deterministic_fingerprints = patch.deterministicFingerprints
  }
  if (patch.systemicWait !== undefined) sup.systemic_wait = patch.systemicWait
  if (patch.failover !== undefined) sup.failover = patch.failover
  if (patch.humanReeval !== undefined) sup.human_reeval = patch.humanReeval
  if (patch.nonBusinessExit !== undefined) sup.non_business_exit = patch.nonBusinessExit
  if (patch.scopeFollowup !== undefined) sup.scope_followup = patch.scopeFollowup
  if (patch.adaptiveCooldown !== undefined) sup.adaptive_cooldown = patch.adaptiveCooldown
  if (patch.dependencyWait !== undefined) sup.dependency_wait = patch.dependencyWait
  if (patch.replanFollowup !== undefined) sup.replan_followup = patch.replanFollowup
  base.supervision = sup
  return JSON.stringify(base)
}

async function hasManualPauseAsLatestPauseEvent(c: PoolClient, taskId: string): Promise<boolean> {
  const row = (
    await c.query<{ type: string; payload: unknown }>(
      `SELECT type, payload FROM managed_ticket_event
       WHERE task_id=$1
         AND type IN ('ManagedTicketPaused','ManagedTicketResumed','ManagedTicketDecisionAnswered',
                      'ManagedTicketDecisionOverridden','ManagedTicketDecisionDelegated',
                      'ManagedSupervisorActionExecuted','ManagedSupervisorDeterministicRecovery',
                      'ManagedSupervisorSystemicIssueLinked','ManagedSupervisorSystemicIssueReconciled')
       ORDER BY seq DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row?.type !== 'ManagedTicketPaused') return false
  const payload = objectRecord(row.payload)
  return payload === null || typeof payload.code !== 'string'
}

interface CandidateTaskRow extends ManagedTicketTask {
  readonly lease_active: boolean
  readonly active_request_status: string | null
  readonly active_request_category: string | null
  readonly active_request_expires_at: unknown
  readonly active_request_created_at: unknown
  readonly has_uncertain_outbox: boolean
  readonly has_expired_executing_outbox: boolean
  readonly has_inflight_outbox: boolean
  readonly has_stale_outbox: boolean
  readonly latest_outbox_status: string | null
  readonly latest_outbox_action: string | null
  readonly latest_outbox_lease_until: unknown
  readonly latest_outbox_next_attempt_at: unknown
  readonly latest_outbox_updated_at: unknown
  readonly latest_outbox_created_at: unknown
  readonly latest_check_target_id: string | null
  readonly check_status: string | null
  readonly check_deadline_at: unknown
  readonly check_reobserve_deadline_at: unknown
  readonly check_lease_until: unknown
  readonly check_last_observed_at: unknown
  readonly check_updated_at: unknown
  readonly last_meaningful_progress_at: unknown
  readonly last_heartbeat_at: unknown
  readonly has_manual_pause_event: boolean
  readonly reeval_epoch_tag: string
  readonly anomaly_bucket: string
  readonly cursor_updated_at: string
}

interface SelectedAnomalyCandidate {
  readonly task: CandidateTaskRow
  readonly anomaly: LivenessAnomalyKind
  readonly liveness: TicketLivenessProjection
  readonly assessment: TicketResumeWorktreeAssessment | null
}

async function selectAnomalyCandidates(
  c: PoolClient,
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions,
): Promise<{
  readonly candidates: readonly SelectedAnomalyCandidate[]
  readonly scanStats: SupervisorScanStats
}> {
  const thresholds: LivenessThresholds = {
    ...DEFAULT_LIVENESS_THRESHOLDS,
    ...(deps.livenessThresholds ?? {}),
  }
  const pageSize = Math.min(
    MAX_SUPERVISOR_PAGE_SIZE,
    Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_SUPERVISOR_PAGE_SIZE)),
  )
  const key = scanBucketKey(options)
  const useManagedCursor = options.taskId === undefined && options.cursor === undefined
  const activeCursor =
    options.taskId !== undefined
      ? null
      : options.cursor !== undefined
        ? options.cursor
        : (supervisorScanCursors.get(key) ?? null)
  const explicitNow = deps.now === undefined ? null : deps.now()
  const refNowIso = explicitNow ?? new Date().toISOString()
  const lastServed = options.taskId === undefined ? (lastServedFairness.get(key) ?? null) : null
  const gitCap = await probeGitMergeProofCapability()
  const runtimeCapabilityTag = `${deps.runtimeVersion ?? readRuntimeVersion()}:${gitCap.fingerprint}`

  const ctePrefix = `
    WITH params AS (
      SELECT COALESCE($3::timestamptz, clock_timestamp()) AS ref_now
    ),
    repo_pol AS (
      SELECT
        project_id AS repo_id,
        MAX(created_at) FILTER (WHERE revoked_at IS NULL AND superseded_by IS NULL) AS latest_active_policy_at,
        string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS policy_epoch
      FROM managed_delegation_policy
      WHERE ($2::uuid IS NULL OR project_id = $2)
      GROUP BY project_id
    ),
    repo_pd AS (
      SELECT
        project_id AS repo_id,
        MAX(created_at) FILTER (WHERE revoked_at IS NULL AND superseded_by IS NULL) AS latest_active_decision_at,
        string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS decision_epoch
      FROM managed_project_decision
      WHERE ($2::uuid IS NULL OR project_id = $2)
      GROUP BY project_id
    ),
    repo_ps AS (
      SELECT
        o.repo_id,
        string_agg(o.id::text || ':' || COALESCE(n.scope_paths::text, ''), ';' ORDER BY o.id) AS parallel_scopes
      FROM managed_ticket_task o
      LEFT JOIN managed_workflow_node n ON n.ticket_task_id = o.id
      WHERE o.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
        AND ($2::uuid IS NULL OR o.repo_id = $2)
      GROUP BY o.repo_id
    ),
    base AS (
      SELECT
        t.*,
        (t.lease_token IS NOT NULL AND t.lease_until > p.ref_now) AS lease_active,
        d.status AS active_request_status,
        d.action_category AS active_request_category,
        d.expires_at AS active_request_expires_at,
        d.created_at AS active_request_created_at,
        COALESCE(ob.has_uncertain_outbox, false) AS has_uncertain_outbox,
        COALESCE(ob.has_expired_executing_outbox, false) AS has_expired_executing_outbox,
        COALESCE(ob.has_inflight_outbox, false) AS has_inflight_outbox,
        COALESCE(ob.has_stale_outbox, false) AS has_stale_outbox,
        ob.latest_status AS latest_outbox_status,
        ob.latest_action AS latest_outbox_action,
        ob.latest_lease_until AS latest_outbox_lease_until,
        ob.latest_next_attempt_at AS latest_outbox_next_attempt_at,
        ob.latest_updated_at AS latest_outbox_updated_at,
        ob.latest_created_at AS latest_outbox_created_at,
        ct.id AS latest_check_target_id,
        ct.status AS check_status,
        ct.deadline_at AS check_deadline_at,
        ct.reobserve_deadline_at AS check_reobserve_deadline_at,
        ct.lease_until AS check_lease_until,
        ct.last_observed_at AS check_last_observed_at,
        ct.updated_at AS check_updated_at,
        GREATEST(
          t.created_at,
          st.last_stage_at,
          ev.last_meaningful_event_at,
          ct.last_observed_at,
          ob.last_succeeded_at
        ) AS last_meaningful_progress_at,
        ev.last_heartbeat_at,
        COALESCE(lp.is_manual_pause, false) AS has_manual_pause_event,
        COALESCE(dres.has_human_confirmed, false) AS has_human_confirmed,
        md5(
          COALESCE(r.autonomy_preset, '') || '|' ||
          COALESCE(r.protected_paths::text, 'null') || '|' ||
          r.max_auto_merge_files::text || '|' ||
          r.elevated_review || '|' ||
          COALESCE(r.elevated_paths::text, 'null') || '|' ||
          COALESCE(r.elevated_review_profile, '') || '|' ||
          r.elevated_review_passes::text || '|' ||
          COALESCE(r.default_scope_paths::text, 'null') || '|' ||
          COALESCE(pol.policy_epoch, '') || '|' ||
          COALESCE(pd.decision_epoch, '') || '|' ||
          COALESCE(ct.id::text, '') || ':' || COALESCE(ct.status, '') || ':' || COALESCE(ct.head_sha, '') || ':' || COALESCE(ct.failure_kind, '') || '|' ||
          COALESCE(rv.rev_key, '') || '|' ||
          COALESCE((t.handoff->'elevated_review_unavailable')::text, '') || '|' ||
          COALESCE(t.handoff->'execute_checkpoint'->>'checkpoint_digest', '') || '|' ||
          COALESCE($13::text, '') || '|' ||
          COALESCE(ps.parallel_scopes, '')
        ) AS reeval_epoch_tag,
        pol.latest_active_policy_at,
        pd.latest_active_decision_at,
        r.autonomy_preset AS repo_autonomy_preset,
        r.max_auto_merge_files AS repo_max_auto_merge_files,
        r.elevated_review AS repo_elevated_review,
        to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
        p.ref_now
      FROM managed_ticket_task t
      CROSS JOIN params p
      JOIN repo r ON r.id = t.repo_id
      LEFT JOIN managed_decision_request d
        ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision
      LEFT JOIN LATERAL (
        SELECT EXISTS(
          SELECT 1 FROM managed_decision_resolution dr
          WHERE dr.request_id = d.id AND dr.disposition = 'human_confirmed'
        ) AS has_human_confirmed
      ) dres ON d.id IS NOT NULL
      LEFT JOIN repo_pol pol ON pol.repo_id = t.repo_id
      LEFT JOIN repo_pd pd ON pd.repo_id = t.repo_id
      LEFT JOIN LATERAL (
        SELECT id::text || ':' || status || ':' || COALESCE(output_commit, '') AS rev_key
        FROM managed_ticket_stage
        WHERE task_id = t.id AND stage = 'review'
        ORDER BY attempt DESC, started_at DESC
        LIMIT 1
      ) rv ON true
      LEFT JOIN repo_ps ps ON ps.repo_id = t.repo_id
      LEFT JOIN LATERAL (
        SELECT
          bool_or(o.status = 'UNCERTAIN') AS has_uncertain_outbox,
          bool_or(o.status = 'EXECUTING' AND o.lease_until <= p.ref_now) AS has_expired_executing_outbox,
          bool_or(
            o.status IN ('PENDING', 'LEASED')
            OR (o.status = 'EXECUTING' AND o.lease_until > p.ref_now)
          ) AS has_inflight_outbox,
          bool_or(
            (o.status = 'LEASED' AND o.lease_until <= p.ref_now - ($5::double precision * interval '1 millisecond'))
            OR (o.status = 'PENDING' AND COALESCE(o.next_attempt_at, o.created_at, o.updated_at) <= p.ref_now - ($6::double precision * interval '1 millisecond'))
          ) AS has_stale_outbox,
          MAX(o.updated_at) FILTER (WHERE o.status = 'SUCCEEDED') AS last_succeeded_at,
          (ARRAY_AGG(o.status ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_status,
          (ARRAY_AGG(i.action ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_action,
          (ARRAY_AGG(o.lease_until ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_lease_until,
          (ARRAY_AGG(o.next_attempt_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_next_attempt_at,
          (ARRAY_AGG(o.updated_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_updated_at,
          (ARRAY_AGG(o.created_at ORDER BY o.updated_at DESC, o.created_at DESC))[1] AS latest_created_at
        FROM managed_action_intent i
        JOIN managed_action_outbox o ON o.action_intent_id = i.id
        WHERE i.task_id = t.id
      ) ob ON true
      LEFT JOIN LATERAL (
        SELECT id, status, head_sha, failure_kind, deadline_at, reobserve_deadline_at, lease_until, last_observed_at, updated_at
        FROM managed_check_target
        WHERE task_id = t.id
        ORDER BY updated_at DESC
        LIMIT 1
      ) ct ON true
      LEFT JOIN LATERAL (
        SELECT MAX(COALESCE(ended_at, started_at)) AS last_stage_at
        FROM managed_ticket_stage
        WHERE task_id = t.id
      ) st ON true
      LEFT JOIN LATERAL (
        SELECT
          MAX(occurred_at) FILTER (
            WHERE type = ANY($12::text[])
               OR (type = 'ManagedTicketProgress'
                   AND LOWER(COALESCE(payload->>'kind', '')) NOT IN ('heartbeat', 'ping', 'keepalive', 'lease_renewed', 'spawn'))
          ) AS last_meaningful_event_at,
          MAX(occurred_at) FILTER (WHERE type = 'ManagedTicketProgress') AS last_heartbeat_at
        FROM managed_ticket_event
        WHERE task_id = t.id
      ) ev ON true
      LEFT JOIN LATERAL (
        SELECT (e.type = 'ManagedTicketPaused' AND (e.payload IS NULL OR NOT (e.payload ? 'code') OR COALESCE(e.payload->>'code', '') = '')) AS is_manual_pause
        FROM managed_ticket_event e
        WHERE t.status = 'PAUSED'
          AND e.task_id = t.id
          AND e.type IN (
            'ManagedTicketPaused','ManagedTicketResumed','ManagedTicketDecisionAnswered',
            'ManagedTicketDecisionOverridden','ManagedTicketDecisionDelegated',
            'ManagedSupervisorActionExecuted','ManagedSupervisorDeterministicRecovery',
            'ManagedSupervisorSystemicIssueLinked','ManagedSupervisorSystemicIssueReconciled'
          )
        ORDER BY e.seq DESC
        LIMIT 1
      ) lp ON true
      WHERE t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
        AND ($1::uuid IS NULL OR t.id = $1)
        AND ($2::uuid IS NULL OR t.repo_id = $2)
        AND NOT (COALESCE(t.last_error, '') LIKE 'SYSTEMIC_ISSUE_WAIT:#%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'SYSTEMIC_EXTERNAL_WAIT:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'SYSTEMIC_ISOLATED:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'SCOPE_FOLLOWUP_WORKFLOW:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'REPLAN_CHILD_WORKFLOW:%')
        AND NOT (COALESCE(t.last_error, '') LIKE 'DEPENDENCY_WAIT:%')
        AND NOT (
          t.status = 'PAUSED'
          AND COALESCE(t.last_error, '') LIKE 'ADAPTIVE_RESCUE_COOLDOWN:%'
          AND NULLIF(t.handoff->'supervision'->'adaptive_cooldown'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'adaptive_cooldown'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          COALESCE(t.last_error, '') LIKE 'PAUSED:%'
          OR COALESCE(t.last_error, '') LIKE 'PAUSED_BY_USER%'
          OR COALESCE(t.last_error, '') LIKE 'MANUALLY_PAUSED%'
        )
        AND NOT (t.status = 'PAUSED' AND COALESCE(lp.is_manual_pause, false))
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'failover'->>'isolated_at', '') IS NOT NULL
        )
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'failover'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'failover'->>'next_retry_at')::timestamptz > p.ref_now
        )
        AND NOT (
          t.status = 'PAUSED'
          AND NULLIF(t.handoff->'supervision'->'non_business_exit'->>'next_retry_at', '') IS NOT NULL
          AND (t.handoff->'supervision'->'non_business_exit'->>'next_retry_at')::timestamptz > p.ref_now
        )
    ),
    classified AS (
      SELECT *,
        CASE
          WHEN has_uncertain_outbox OR has_expired_executing_outbox THEN 'uncertain_outbox'
          WHEN status = 'PR_CHECKS_FAILED'
            AND NOT (
              pending_decision_id IS NOT NULL
              AND active_request_status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
              AND (active_request_expires_at IS NULL OR active_request_expires_at > ref_now)
            ) THEN 'pr_checks_failed'
          WHEN status = 'WAITING_HUMAN' AND (
            pending_decision_id IS NULL
            OR active_request_status IS NULL
            OR active_request_status NOT IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
            OR (active_request_expires_at IS NOT NULL AND active_request_expires_at <= ref_now)
            OR (
              active_request_status = 'PROCESSING'
              AND active_request_category = 'supervisor_recovery'
              AND NOT lease_active
              AND updated_at <= ref_now - ($10::double precision * interval '1 millisecond')
            )
          ) THEN 'expired_or_orphaned_decision'
          WHEN status = 'WAITING_HUMAN'
            AND active_request_status = 'WAITING_HUMAN'
            AND NOT has_human_confirmed
            AND (active_request_expires_at IS NULL OR active_request_expires_at > ref_now)
            AND (
              (handoff->'supervision'->'human_reeval'->>'request_id') IS DISTINCT FROM pending_decision_id::text
              OR COALESCE((handoff->'supervision'->'human_reeval'->>'reeval_count')::int, 0) < 3
              OR (
                COALESCE((handoff->'supervision'->'human_reeval'->>'deterministic_recheck_count')::int, 0) < 10
                AND (handoff->'supervision'->'human_reeval'->>'sql_epoch_tag') IS DISTINCT FROM reeval_epoch_tag
                AND (
                  NULLIF(handoff->'supervision'->'human_reeval'->>'last_deterministic_recheck_at', '') IS NULL
                  OR (handoff->'supervision'->'human_reeval'->>'last_deterministic_recheck_at')::timestamptz <= ref_now - interval '60 seconds'
                )
              )
            )
            AND (
              (
                NULLIF(handoff->'supervision'->'human_reeval'->>'recheck_after', '') IS NOT NULL
                AND (handoff->'supervision'->'human_reeval'->>'recheck_after')::timestamptz <= ref_now
              )
              OR (
                (handoff->'supervision'->'human_reeval'->>'request_id') IS DISTINCT FROM pending_decision_id::text
                AND (
                  repo_autonomy_preset = 'high_autonomy'
                  OR (latest_active_policy_at IS NOT NULL AND latest_active_policy_at > active_request_created_at)
                  OR (latest_active_decision_at IS NOT NULL AND latest_active_decision_at > active_request_created_at)
                  OR (
                    active_request_category IN ('merge_pr.redline', 'merge_pr.elevated_review')
                    AND (repo_max_auto_merge_files = 0 OR repo_elevated_review = 'on')
                  )
                )
              )
              OR (
                (handoff->'supervision'->'human_reeval'->>'request_id') = pending_decision_id::text
                AND (handoff->'supervision'->'human_reeval'->>'sql_epoch_tag') IS DISTINCT FROM reeval_epoch_tag
              )
            ) THEN 'waiting_human_reeval'
          WHEN status = 'RUNNING' AND (
            NOT lease_active
            OR last_meaningful_progress_at <= ref_now - ($4::double precision * interval '1 millisecond')
          ) THEN 'running_stall'
          WHEN status IN ('WAITING_GATEWAY', 'MERGING') AND (
            has_stale_outbox
            OR (
              NOT has_inflight_outbox
              AND updated_at <= ref_now - ($7::double precision * interval '1 millisecond')
            )
          ) THEN 'gateway_or_merge_stall'
          WHEN status IN ('PR_OPENED', 'CHECKING') AND (
            (latest_check_target_id IS NULL AND updated_at <= ref_now - ($8::double precision * interval '1 millisecond'))
            OR check_status = 'FAILED'
            OR (check_status = 'READY' AND COALESCE(check_updated_at, updated_at) <= ref_now - ($8::double precision * interval '1 millisecond'))
            OR (
              check_status IN ('PENDING', 'CHECKING')
              AND COALESCE(check_reobserve_deadline_at, check_deadline_at) IS NOT NULL
              AND (check_lease_until IS NULL OR check_lease_until <= ref_now)
              AND COALESCE(check_reobserve_deadline_at, check_deadline_at) <= ref_now - ($9::double precision * interval '1 millisecond')
            )
          ) THEN 'check_stall'
          WHEN status = 'PR_READY'
            AND completion_target = 'merged'
            AND pending_decision_id IS NULL
            AND NOT has_inflight_outbox
            AND updated_at <= ref_now - ($11::double precision * interval '1 millisecond') THEN 'pr_ready_stall'
          WHEN status = 'READY' AND attempts >= max_attempts THEN 'ready_budget_exhausted'
          WHEN status = 'PAUSED' AND (
            pending_decision_id IS NULL
            OR active_request_status IS NULL
            OR active_request_status NOT IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
            OR (active_request_expires_at IS NOT NULL AND active_request_expires_at <= ref_now)
          ) THEN 'paused_anomaly'
          ELSE NULL
        END AS anomaly_bucket
      FROM base
    ),
    anomalies AS (
      SELECT * FROM classified WHERE anomaly_bucket IS NOT NULL
    )
  `

  const baseParams: unknown[] = [
    options.taskId ?? null,
    options.repoId ?? null,
    explicitNow,
    thresholds.runningNoProgressMs,
    thresholds.outboxLeasedGraceMs,
    thresholds.outboxPendingStaleMs,
    thresholds.gatewayMissingOutboxGraceMs,
    thresholds.checkMissingTargetGraceMs,
    thresholds.checkStaleGraceMs,
    thresholds.decisionProcessingGraceMs,
    thresholds.prReadyMergeGraceMs,
    [...MEANINGFUL_PROGRESS_EVENT_TYPES],
    runtimeCapabilityTag,
  ]

  // 1. 跨仓库 × 跨故障类别公平探测（受 pageSize/4 上限约束，按上轮服务对象轮转）
  const probeLimit =
    options.taskId === undefined && pageSize >= 4 ? Math.min(8, Math.floor(pageSize / 4)) : 0
  const probeRows: CandidateTaskRow[] =
    probeLimit > 0
      ? (
          await c.query<CandidateTaskRow>(
            `${ctePrefix},
             fair_heads AS (
               SELECT DISTINCT ON (repo_id, anomaly_bucket) *
               FROM anomalies
               ORDER BY repo_id, anomaly_bucket, updated_at ASC, id ASC
             )
             SELECT * FROM fair_heads
             ORDER BY
               CASE WHEN $14::uuid IS NOT NULL AND repo_id = $14 THEN 1 ELSE 0 END ASC,
               CASE WHEN $15::text IS NOT NULL AND anomaly_bucket = $15 THEN 1 ELSE 0 END ASC,
               updated_at ASC, id ASC
             LIMIT $16`,
            [...baseParams, lastServed?.repoId ?? null, lastServed?.bucket ?? null, probeLimit],
          )
        ).rows
      : []

  // 2. 游标推进的顺序有界扫描（确保在 ceil(N / seqLimit) 轮内覆盖全部异常）
  const seqLimit = Math.max(1, pageSize - probeRows.length)
  const seqRows = (
    await c.query<CandidateTaskRow>(
      `${ctePrefix}
       SELECT * FROM anomalies
       WHERE ($14::timestamptz IS NULL OR (updated_at, id) > ($14::timestamptz, $15::uuid))
       ORDER BY updated_at ASC, id ASC
       LIMIT $16`,
      [...baseParams, activeCursor?.updatedAt ?? null, activeCursor?.taskId ?? null, seqLimit],
    )
  ).rows

  let wrappedAround = false
  let wrapRows: CandidateTaskRow[] = []
  if (activeCursor !== null && seqRows.length < seqLimit) {
    wrappedAround = true
    const remaining = seqLimit - seqRows.length
    if (remaining > 0) {
      wrapRows = (
        await c.query<CandidateTaskRow>(
          `${ctePrefix}
           SELECT * FROM anomalies
           WHERE (updated_at, id) <= ($14::timestamptz, $15::uuid)
           ORDER BY updated_at ASC, id ASC
           LIMIT $16`,
          [...baseParams, activeCursor.updatedAt, activeCursor.taskId, remaining],
        )
      ).rows
    }
  } else if (activeCursor === null && seqRows.length < seqLimit) {
    wrappedAround = true
  }

  let nextCursor: SupervisorScanCursor | null = null
  if (activeCursor === null) {
    if (seqRows.length === seqLimit && seqRows.length > 0) {
      const tail = seqRows[seqRows.length - 1]
      if (tail !== undefined) {
        nextCursor = {
          updatedAt: tail.cursor_updated_at,
          taskId: tail.id,
        }
      }
    }
  } else if (wrappedAround) {
    if (wrapRows.length > 0 && seqRows.length + wrapRows.length >= seqLimit) {
      const tail = wrapRows[wrapRows.length - 1]
      if (tail !== undefined) {
        nextCursor = {
          updatedAt: tail.cursor_updated_at,
          taskId: tail.id,
        }
      }
    }
  } else if (seqRows.length > 0) {
    const tail = seqRows[seqRows.length - 1]
    if (tail !== undefined) {
      nextCursor = {
        updatedAt: tail.cursor_updated_at,
        taskId: tail.id,
      }
    }
  }

  if (useManagedCursor) {
    if (nextCursor !== null) {
      supervisorScanCursors.set(key, nextCursor)
    } else {
      supervisorScanCursors.delete(key)
    }
  }

  const seenIds = new Set<string>()
  const combinedRows: CandidateTaskRow[] = []
  for (const row of [...probeRows, ...seqRows, ...wrapRows]) {
    if (seenIds.has(row.id)) continue
    seenIds.add(row.id)
    combinedRows.push(row)
    if (combinedRows.length >= pageSize) break
  }

  const candidates: SelectedAnomalyCandidate[] = []
  for (const row of combinedRows) {
    let assessment: TicketResumeWorktreeAssessment | null = null
    let worktreeAnomalyKind: 'adoptable_commit' | 'drifted' | 'missing_worktree' | null = null
    let recentFailedStageCount = 0

    if (row.status === 'PAUSED') {
      assessment = await assessTicketResumeWorktree(c, row)
      if (
        assessment.kind === 'adoptable_commit' ||
        assessment.kind === 'drifted' ||
        assessment.kind === 'missing_worktree'
      ) {
        worktreeAnomalyKind = assessment.kind
      }
      const stages = await listManagedTicketStagesInTx(c, row.id)
      recentFailedStageCount = stages.slice(-2).filter((s) => s.status === 'FAILED').length
    }

    const liveness = evaluateTicketLiveness(
      {
        status: row.status,
        currentStage: row.current_stage,
        completionTarget: row.completion_target,
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        leaseToken: row.lease_token,
        leaseUntil: toIsoString(row.lease_until),
        pendingDecisionId: row.pending_decision_id,
        lastError: row.last_error,
        handoff: row.handoff,
        createdAt: toIsoString(row.created_at) ?? refNowIso,
        updatedAt: toIsoString(row.updated_at) ?? refNowIso,
        activeDecisionStatus: row.active_request_status,
        activeDecisionCategory: row.active_request_category,
        activeDecisionExpiresAt: toIsoString(row.active_request_expires_at),
        activeDecisionCreatedAt: toIsoString(row.active_request_created_at),
        hasUncertainOutbox: row.has_uncertain_outbox,
        hasExpiredExecutingOutbox: row.has_expired_executing_outbox,
        hasInflightOutbox: row.has_inflight_outbox,
        latestOutboxStatus: row.latest_outbox_status,
        latestOutboxAction: row.latest_outbox_action,
        latestOutboxLeaseUntil: toIsoString(row.latest_outbox_lease_until),
        latestOutboxNextAttemptAt: toIsoString(row.latest_outbox_next_attempt_at),
        latestOutboxUpdatedAt: toIsoString(row.latest_outbox_updated_at),
        latestOutboxCreatedAt: toIsoString(row.latest_outbox_created_at),
        latestCheckTargetId: row.latest_check_target_id,
        latestCheckStatus: row.check_status,
        latestCheckDeadlineAt: toIsoString(row.check_deadline_at),
        latestCheckReobserveDeadlineAt: toIsoString(row.check_reobserve_deadline_at),
        latestCheckLeaseUntil: toIsoString(row.check_lease_until),
        latestCheckUpdatedAt: toIsoString(row.check_updated_at),
        lastMeaningfulProgressAt: toIsoString(row.last_meaningful_progress_at),
        lastHeartbeatAt: toIsoString(row.last_heartbeat_at),
        hasManualPauseEvent: row.has_manual_pause_event,
        worktreeAnomalyKind,
        recentFailedStageCount,
        waitingHumanReevalEligible: row.anomaly_bucket === 'waiting_human_reeval',
      },
      refNowIso,
      thresholds,
    )

    if (liveness.anomaly !== null) {
      candidates.push({
        task: row,
        anomaly: liveness.anomaly,
        liveness,
        assessment,
      })
    }
  }

  return {
    candidates,
    scanStats: {
      pageSize,
      scannedRows: combinedRows.length,
      eligibleCandidates: candidates.length,
      wrappedAround,
      nextCursor,
    },
  }
}

async function tryDeterministicRecovery(
  candidate: SelectedAnomalyCandidate,
  faultFingerprint: string,
  deps: TianwenSupervisorDeps,
): Promise<TianwenSupervisorTickResult | null> {
  const now = (deps.now ?? (() => new Date().toISOString()))()
  const thresholds: LivenessThresholds = {
    ...DEFAULT_LIVENESS_THRESHOLDS,
    ...(deps.livenessThresholds ?? {}),
  }

  if (candidate.anomaly === 'uncertain_action') {
    const expiredCount = candidate.task.has_expired_executing_outbox
      ? await expireExecutingActions(now)
      : 0
    if (deps.actionDeps !== undefined) {
      const outboxRow = await asRole('keel_control', async (c) => {
        const res = await c.query<{ id: string }>(
          `SELECT o.id FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id=$1 AND o.status='UNCERTAIN'
           ORDER BY o.updated_at ASC LIMIT 1`,
          [candidate.task.id],
        )
        return res.rows[0]?.id ?? null
      })
      if (outboxRow !== null) {
        const reconciled = await reconcileUncertainActions(deps.actionDeps)
        if (reconciled.ok && reconciled.value.length > 0) {
          const entry =
            reconciled.value.find((item) => item.outboxId === outboxRow) ?? reconciled.value[0]
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: `reconcile_uncertain:${entry?.status ?? 'checked'}`,
            status: entry?.status ?? candidate.task.status,
            detail: `对账 UNCERTAIN 外部动作 ${outboxRow} 完成（${entry?.status ?? 'reconciled'}）`,
          }
        }
      }
    }
    if (expiredCount > 0) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'expire_executing_outbox_to_uncertain',
        status: 'PAUSED',
        detail: `已将 ${expiredCount} 条租约过期 EXECUTING outbox 转为 UNCERTAIN 等待对账`,
      }
    }
  }

  if (candidate.anomaly === 'stale_outbox_wait') {
    const requeued = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return 0
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['WAITING_GATEWAY', 'MERGING'].includes(locked.status)) {
        return 0
      }
      const res = await c.query<{ id: string }>(
        `UPDATE managed_action_outbox o
         SET status='PENDING', lease_token=NULL, lease_until=NULL, next_attempt_at=$2, updated_at=$2
         FROM managed_action_intent i
         WHERE o.action_intent_id = i.id
           AND i.task_id = $1
           AND (
             (o.status = 'LEASED' AND o.lease_until <= $2::timestamptz - ($3::double precision * interval '1 millisecond'))
             OR (o.status = 'PENDING' AND COALESCE(o.next_attempt_at, o.created_at, o.updated_at) <= $2::timestamptz - ($4::double precision * interval '1 millisecond'))
           )
         RETURNING o.id`,
        [locked.id, now, thresholds.outboxLeasedGraceMs, thresholds.outboxPendingStaleMs],
      )
      if (res.rowCount === null || res.rowCount === 0) return 0
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'stale_outbox_wait',
        requeuedOutboxIds: res.rows.map((r) => r.id),
      })
      return res.rowCount
    })
    if (requeued > 0) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'requeue_stale_outbox',
        status: candidate.task.status,
        detail: `已将 ${requeued} 条超时滞留的 outbox 动作重置为立即可执行 PENDING`,
      }
    }
  }

  if (candidate.anomaly === 'orphaned_gateway_wait') {
    const settledGateway = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['WAITING_GATEWAY', 'MERGING'].includes(locked.status)) {
        return null
      }
      const inflight = (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt
           FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id = i.id
           WHERE i.task_id=$1
             AND (o.status IN ('PENDING','LEASED','UNCERTAIN')
                  OR (o.status='EXECUTING' AND o.lease_until > $2::timestamptz))`,
          [locked.id, now],
        )
      ).rows[0]?.cnt
      if ((inflight ?? 0) > 0) return null

      const latestOb = (
        await c.query<{ action: string; status: string }>(
          `SELECT i.action, o.status
           FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id = i.id
           WHERE i.task_id=$1
           ORDER BY o.updated_at DESC, o.created_at DESC LIMIT 1`,
          [locked.id],
        )
      ).rows[0]

      const nextGen = Number(locked.control_generation) + 1
      if (
        locked.status === 'WAITING_GATEWAY' &&
        latestOb?.status === 'SUCCEEDED' &&
        latestOb.action === 'push_and_pr'
      ) {
        const hasTarget =
          (
            await c.query<{ id: string }>(
              'SELECT id FROM managed_check_target WHERE task_id=$1 LIMIT 1',
              [locked.id],
            )
          ).rows.length > 0
        if (hasTarget) {
          assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'PushAndPrSucceeded')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PR_OPENED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=NULL, updated_at=$3
             WHERE id=$1`,
            [locked.id, nextGen, now],
          )
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly: 'orphaned_gateway_wait',
            action: 'sync_pr_opened',
            controlGeneration: nextGen,
          })
          return { action: 'sync_orphaned_gateway_pr_opened', status: 'PR_OPENED' as const }
        }
      }

      const mergeGate = objectRecord(objectRecord(locked.handoff)?.merge_gate)
      if (
        latestOb?.status === 'SUCCEEDED' &&
        latestOb.action === 'merge_pr' &&
        mergeGate !== null
      ) {
        assertManagedTicketStatusTransition(locked.status, 'MERGED', 'MergePrSucceeded')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='MERGED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=NULL, updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now],
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'orphaned_gateway_wait',
          action: 'sync_merged',
          controlGeneration: nextGen,
        })
        return { action: 'sync_orphaned_gateway_merged', status: 'MERGED' as const }
      }

      const trigger =
        locked.status === 'MERGING' ? 'MergePrBlockedOrUncertain' : 'GatewayBlockedOrFailed'
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', trigger)
      const detail = '外部动作网关无在途记录，已安全转为 PAUSED 等待对账或重排'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `ORPHANED_GATEWAY_WAIT: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'ORPHANED_GATEWAY_WAIT',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'orphaned_gateway_wait',
        action: 'pause_orphaned_gateway',
        controlGeneration: nextGen,
      })
      return { action: 'pause_orphaned_gateway', status: 'PAUSED' as const }
    })
    if (settledGateway !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: settledGateway.action,
        status: settledGateway.status,
        detail: `孤立网关等待已确定性对账进入 ${settledGateway.status}`,
      }
    }
  }

  if (candidate.anomaly === 'heartbeat_only_stall') {
    const fenced = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'RUNNING' ||
        locked.lease_token !== candidate.task.lease_token
      ) {
        return false
      }
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = '租约持续续约或仅见纯心跳但超过阈值无有效业务进展，已围栏释放租约'
      await c.query(
        `UPDATE managed_ticket_stage
         SET status='FAILED', error=$2, ended_at=$3
         WHERE task_id=$1 AND status='RUNNING'`,
        [locked.id, `HEARTBEAT_ONLY_STALL: ${detail}`, now],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `HEARTBEAT_ONLY_STALL: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'HEARTBEAT_ONLY_STALL',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedTicketHeartbeatStallFenced', {
        previousToken: locked.lease_token,
        controlGeneration: nextGen,
        lastMeaningfulProgressAt: candidate.liveness.last_meaningful_progress_at,
        lastHeartbeatAt: candidate.liveness.last_heartbeat_at,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'heartbeat_only_stall',
        action: 'fence_heartbeat_only_stall',
        controlGeneration: nextGen,
      })
      return true
    })
    if (fenced) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'fence_heartbeat_only_stall',
        status: 'PAUSED',
        detail: '识别到仅有纯心跳无有效进展的失联任务，已围栏释放租约并转为 PAUSED',
      }
    }
  }

  if (candidate.anomaly === 'expired_lease_stall') {
    if (Number(candidate.task.attempts) >= Number(candidate.task.max_attempts)) {
      const failed = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'RUNNING') return false
        if (
          locked.lease_token !== null &&
          locked.lease_until !== null &&
          Date.parse(toIsoString(locked.lease_until) ?? '') > Date.parse(now)
        ) {
          return false
        }
        if (Number(locked.attempts) < Number(locked.max_attempts)) return false
        assertManagedTicketStatusTransition(locked.status, 'FAILED', 'FailTicket')
        const nextGen = Number(locked.control_generation) + 1
        const detail = 'managed ticket attempt budget exhausted'
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED', error='owner lease expired', ended_at=$2
           WHERE task_id=$1 AND status='RUNNING'`,
          [locked.id, now],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, detail, now],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'FAILED', detail, now)
        await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
          previousToken: locked.lease_token,
          source: 'tianwen_supervisor',
        })
        await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
          attempts: locked.attempts,
          maxAttempts: locked.max_attempts,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'expired_lease_stall',
          action: 'fail_budget_exhausted',
          controlGeneration: nextGen,
        })
        return true
      })
      if (failed) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'fail_expired_lease_budget_exhausted',
          status: 'FAILED',
          detail: '租约过期且阶段尝试次数已耗尽，已安全终结为 FAILED',
        }
      }
    } else if (deps.decide === undefined) {
      const recovered = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'RUNNING') return null
        if (
          locked.lease_token !== null &&
          locked.lease_until !== null &&
          Date.parse(toIsoString(locked.lease_until) ?? '') > Date.parse(now)
        ) {
          return null
        }
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED', error='owner lease expired', ended_at=$2
           WHERE task_id=$1 AND status='RUNNING'`,
          [locked.id, now],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketLeaseExpired', {
          previousToken: locked.lease_token,
          source: 'tianwen_supervisor',
        })
        const assessment = await assessTicketResumeWorktree(c, locked)
        const nextGen = Number(locked.control_generation) + 1
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        if (assessment.kind === 'clean' || assessment.kind === 'recoverable') {
          assertManagedTicketStatusTransition('PAUSED', 'READY', 'ResumeTicket')
          const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
            clearInfraBackoff: true,
          })
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=NULL, handoff=$4::jsonb, updated_at=$3
             WHERE id=$1`,
            [locked.id, nextGen, now, nextHandoff],
          )
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly: 'expired_lease_stall',
            action: 'resume_clean_expired_lease',
            controlGeneration: nextGen,
          })
          await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
          return 'READY' as const
        }
        const detail = `租约过期且工作区需要核验（${assessment.kind}）`
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, `LEASE_EXPIRED_WORKTREE_DIRTY: ${detail}`, now],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'LEASE_EXPIRED_WORKTREE_DIRTY',
          detail,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'expired_lease_stall',
          action: 'pause_dirty_expired_lease',
          controlGeneration: nextGen,
        })
        return 'PAUSED' as const
      })
      if (recovered !== null) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action:
            recovered === 'READY' ? 'resume_clean_expired_lease' : 'pause_dirty_expired_lease',
          status: recovered,
          detail:
            recovered === 'READY'
              ? '租约过期且工作区现场干净，已确定性恢复为 READY'
              : '租约过期但工作区未干净，已转为 PAUSED 等待天问或人工处理',
        }
      }
    }
  }

  if (candidate.anomaly === 'ready_budget_exhausted') {
    const failedReady = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'READY' ||
        Number(locked.attempts) < Number(locked.max_attempts)
      ) {
        return false
      }
      assertManagedTicketStatusTransition(locked.status, 'FAILED', 'FailTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = 'managed ticket attempt budget exhausted'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, detail, now],
      )
      await moveWorkflowNodeAndSyncInTx(c, locked.id, 'FAILED', detail, now)
      await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
        attempts: locked.attempts,
        maxAttempts: locked.max_attempts,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'ready_budget_exhausted',
        action: 'fail_budget_exhausted_ready',
        controlGeneration: nextGen,
      })
      return true
    })
    if (failedReady) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'fail_budget_exhausted_ready',
        status: 'FAILED',
        detail: 'READY 任务已耗尽尝试预算，已确定性终结为 FAILED',
      }
    }
  }

  if (candidate.anomaly === 'missing_check_target') {
    const pausedMissing = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['PR_OPENED', 'CHECKING'].includes(locked.status)) return false
      const ctCount =
        (
          await c.query<{ cnt: number }>(
            'SELECT count(*)::int AS cnt FROM managed_check_target WHERE task_id=$1',
            [locked.id],
          )
        ).rows[0]?.cnt ?? 0
      if (ctCount > 0) return false
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = `任务处于 ${locked.status} 但缺少关联 check target，已转为暂停等待对账`
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `MISSING_CHECK_TARGET: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'MISSING_CHECK_TARGET',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'missing_check_target',
        action: 'pause_missing_check_target',
        controlGeneration: nextGen,
      })
      return true
    })
    if (pausedMissing) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_missing_check_target',
        status: 'PAUSED',
        detail: '缺失关联 check target 且超过宽限期，已转为 PAUSED 等待恢复',
      }
    }
  }

  if (candidate.anomaly === 'desynced_check_ready') {
    const syncedReady = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'CHECKING') return false
      const ct = (
        await c.query<{ id: string; status: string }>(
          'SELECT id, status FROM managed_check_target WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE',
          [locked.id],
        )
      ).rows[0]
      if (ct?.status !== 'READY') return false
      assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'ChecksPassed')
      const nextGen = Number(locked.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, updated_at=$3
         WHERE id=$1`,
        [locked.id, nextGen, now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'desynced_check_ready',
        targetId: ct.id,
        controlGeneration: nextGen,
      })
      return true
    })
    if (syncedReady) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'sync_ready_check_target',
        status: 'PR_READY',
        detail: 'check target 已 READY，同步推进任务进入 PR_READY',
      }
    }
  }

  if (candidate.anomaly === 'stale_check_target') {
    const settledStale = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || !['PR_OPENED', 'CHECKING'].includes(locked.status)) return null
      const ct = (
        await c.query<{
          id: string
          status: string
          deadline_at: unknown
          reobserve_deadline_at: unknown
          lease_until: unknown
        }>(
          `SELECT id, status, deadline_at, reobserve_deadline_at, lease_until
           FROM managed_check_target
           WHERE task_id=$1
           ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
          [locked.id],
        )
      ).rows[0]
      if (ct === undefined) return null

      const nowMs = Date.parse(now)
      const leaseMs = Date.parse(toIsoString(ct.lease_until) ?? '')
      if (Number.isFinite(leaseMs) && leaseMs > nowMs) return null

      const effDeadlineMs = Date.parse(
        toIsoString(ct.reobserve_deadline_at) ?? toIsoString(ct.deadline_at) ?? '',
      )
      const isExpired =
        ct.status === 'FAILED' ||
        (Number.isFinite(effDeadlineMs) && effDeadlineMs + thresholds.checkStaleGraceMs <= nowMs)
      if (!isExpired) return null

      if (ct.status === 'PENDING' || ct.status === 'CHECKING') {
        await c.query(
          `UPDATE managed_check_target
           SET status='FAILED', failure_kind='CHECK_TIMEOUT',
               last_error='CHECK_TIMEOUT: check observation deadline expired',
               lease_token=NULL, lease_until=NULL, updated_at=$2
           WHERE id=$1`,
          [ct.id, now],
        )
      }

      const nextGen = Number(locked.control_generation) + 1
      if (locked.status === 'CHECKING') {
        assertManagedTicketStatusTransition(locked.status, 'PR_CHECKS_FAILED', 'ChecksFailed')
        const detail = 'CHECK_TIMEOUT: required checks 观测超期未收敛'
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_CHECKS_FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, detail, now],
        )
        await ticketEvent(c, locked.id, 'ManagedChecksFailed', {
          targetId: ct.id,
          reason: detail,
          source: 'supervisor_liveness',
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'stale_check_target',
          targetId: ct.id,
          status: 'PR_CHECKS_FAILED',
          controlGeneration: nextGen,
        })
        return 'PR_CHECKS_FAILED' as const
      }

      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const detail = 'PR_OPENED 关联 check target 已过期或失败，已转为暂停等待恢复'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `CHECK_TIMEOUT: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'CHECK_TIMEOUT',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'stale_check_target',
        targetId: ct.id,
        status: 'PAUSED',
        controlGeneration: nextGen,
      })
      return 'PAUSED' as const
    })
    if (settledStale !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'timeout_stale_check_target',
        status: settledStale,
        detail: `过期 check target 已确定性收敛至 ${settledStale}`,
      }
    }
  }

  if (candidate.anomaly === 'stalled_pr_ready') {
    const pullRequestStates =
      deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
    const mergeRes = await evaluateAndQueueMergeForReadyTicket({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined
        ? {}
        : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
      now: () => now,
    })
    if (mergeRes.ok) {
      const decision = mergeRes.value[0]
      if (decision !== undefined && decision.outcome !== 'SKIPPED') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'evaluate_stalled_pr_ready',
          status: decision.outcome,
          detail: `滞留 PR_READY 已重新触发合并门禁评估 -> ${decision.outcome}`,
        }
      }
    } else {
      const pausedStalledPr = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'PR_READY') return false
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
        const nextGen = Number(locked.control_generation) + 1
        const safeErr = sanitizeText(mergeRes.error.detail, 800)
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, `PR_READY_STALLED: ${safeErr}`, now],
        )
        await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
          code: 'PR_READY_STALLED',
          detail: safeErr,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'stalled_pr_ready',
          action: 'pause_blocked_pr_ready',
          controlGeneration: nextGen,
        })
        return true
      })
      if (pausedStalledPr) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'pause_blocked_pr_ready',
          status: 'PAUSED',
          detail: 'PR_READY 合并门禁复核受阻，已转为 PAUSED 等待天问恢复',
        }
      }
    }
  }

  if (
    candidate.anomaly === 'expired_decision_wait' ||
    candidate.anomaly === 'expired_supervisor_decision'
  ) {
    const released = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.pending_decision_id === null ||
        locked.pending_decision_revision === null
      ) {
        return null
      }
      if (!['WAITING_HUMAN', 'PAUSED', 'PR_CHECKS_FAILED'].includes(locked.status)) {
        return null
      }
      const req = await getDecisionRequest(
        locked.pending_decision_id,
        locked.pending_decision_revision,
        c,
      )
      if (req === null || !['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(req.status)) {
        return null
      }
      const nowMs = Date.parse(now)
      if (candidate.anomaly === 'expired_decision_wait') {
        const expMs = Date.parse(req.expires_at ?? '')
        if (!Number.isFinite(expMs) || expMs > nowMs) return null
        if (await hasHumanConfirmedResolutionInTx(c, req.id)) return null
      } else {
        if (req.status !== 'PROCESSING' || req.action_category !== SUPERVISOR_ACTION_CATEGORY) {
          return null
        }
        const leaseMs = Date.parse(toIsoString(locked.lease_until) ?? '')
        if (locked.lease_token !== null && Number.isFinite(leaseMs) && leaseMs > nowMs) {
          return null
        }
      }

      if (req.status === 'WAITING_HUMAN') {
        const cancelled = await cancelStaleDecisionRequestForReevalInTx(
          c,
          req.id,
          req.revision,
          now,
        )
        if (!cancelled.ok) return null
      } else {
        await c.query(
          `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
           WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
          [req.id, req.revision, now],
        )
      }
      if (locked.status !== 'PAUSED') {
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      }
      const nextGen = Number(locked.control_generation) + 1
      const code =
        candidate.anomaly === 'expired_decision_wait'
          ? 'DECISION_EXPIRED'
          : 'SUPERVISOR_LEASE_EXPIRED'
      const detail =
        candidate.anomaly === 'expired_decision_wait'
          ? `决策请求 ${req.id}@${req.revision} 已过 expires_at，已释放并等待重新评估`
          : `监督诊断请求 ${req.id}@${req.revision} 短租约过期，已释放等待重排`
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `${code}: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', { code, detail })
      await ticketEvent(c, locked.id, 'ManagedDecisionExpired', {
        requestId: req.id,
        revision: req.revision,
        reason: code,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: candidate.anomaly,
        requestId: req.id,
        controlGeneration: nextGen,
      })
      return code
    })
    if (released !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          released === 'DECISION_EXPIRED'
            ? 'expire_stale_decision_request'
            : 'recover_expired_supervisor_decision',
        status: 'PAUSED',
        detail: `已释放过期决策等待（${released}）并转为 PAUSED 等待重排`,
      }
    }
  }

  if (candidate.anomaly === 'orphaned_waiting_human' && deps.decide === undefined) {
    const pausedOrphan = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return false
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'WAITING_HUMAN') return false
      if (locked.pending_decision_id !== null && locked.pending_decision_revision !== null) {
        const req = await getDecisionRequest(
          locked.pending_decision_id,
          locked.pending_decision_revision,
          c,
        )
        if (req !== null && ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(req.status)) {
          return false
        }
      }
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      const nextGen = Number(locked.control_generation) + 1
      const detail = 'WAITING_HUMAN 缺少活跃决策请求，已转为 PAUSED 等待恢复'
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=$3, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, `ORPHANED_WAITING_HUMAN: ${detail}`, now],
      )
      await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
        code: 'ORPHANED_WAITING_HUMAN',
        detail,
      })
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'orphaned_waiting_human',
        action: 'pause_orphaned_waiting_human',
        controlGeneration: nextGen,
      })
      return true
    })
    if (pausedOrphan) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'pause_orphaned_waiting_human',
        status: 'PAUSED',
        detail: '孤立 WAITING_HUMAN 任务已确定性释放并转为 PAUSED',
      }
    }
  }

  if (candidate.anomaly === 'pr_checks_failed') {
    const pullRequestStates =
      deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
    const recovered = await recoverFailedPrChecks({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined
        ? {}
        : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
      ...(deps.syncBranch === undefined ? {} : { syncBranch: deps.syncBranch }),
      now: () => now,
    })
    if (recovered.ok && recovered.value !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          recovered.value.status === 'CHECKING'
            ? 'auto_reobserve_checks'
            : recovered.value.status === 'READY'
              ? 'auto_ci_rework'
              : 'ci_escalated',
        status: recovered.value.status,
        detail: `PR 检查失败走确定性恢复流程进入 ${recovered.value.status}`,
      }
    }
  }

  if (
    candidate.task.status === 'PAUSED' &&
    candidate.assessment?.kind === 'recoverable' &&
    (candidate.task.last_error?.startsWith('RUN_TIMEOUT') === true ||
      candidate.task.last_error?.startsWith('HARNESS_UNAVAILABLE') === true ||
      candidate.task.last_error?.startsWith('SCHEMA_VIOLATION') === true ||
      candidate.task.last_error?.startsWith('PROTOCOL_ERROR') === true ||
      candidate.task.last_error?.startsWith('WORKTREE_DRIFT') === true ||
      candidate.task.last_error?.includes('owner lease expired') === true)
  ) {
    const supervision = readSupervisionState(candidate.task.handoff)
    const tried = supervision.deterministic_fingerprints ?? []
    if (!tried.includes(faultFingerprint)) {
      const recovered = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'PAUSED') return false
        assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
        const nextGen = Number(locked.control_generation) + 1
        const nextDeterministic = [...tried, faultFingerprint].slice(-12)
        const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
          clearInfraBackoff: true,
          deterministicFingerprints: nextDeterministic,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=NULL,
               handoff=$4::jsonb,
               updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now, nextHandoff],
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          faultFingerprint,
          reason:
            candidate.assessment?.kind === 'recoverable'
              ? candidate.assessment.reason
              : 'recoverable',
          controlGeneration: nextGen,
        })
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        return true
      })
      if (recovered) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'deterministic_worktree_resume',
          status: 'READY',
          detail: `可恢复现场直接确定性恢复为 READY（${candidate.assessment.reason}）`,
        }
      }
    }
  }

  if (candidate.task.status === 'PAUSED') {
    const nonExit = readNonBusinessExitState(candidate.task.handoff)
    if (nonExit !== null) {
      const nowMs = Date.parse(now)
      const retryMs = nonExit.next_retry_at === null ? null : Date.parse(nonExit.next_retry_at)
      const retryDue = retryMs === null || (Number.isFinite(nowMs) && retryMs <= nowMs)

      if (
        nonExit.attribution === 'no_feasible_path' ||
        (nonExit.next_retry_at !== null &&
          retryDue &&
          nonExit.cooldown_attempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES)
      ) {
        const failed = await asRole('keel_control', async (c) => {
          const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
          if (!wfLock.ok) return false
          const locked = (
            await c.query<ManagedTicketTask>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
              [candidate.task.id],
            )
          ).rows[0]
          if (locked === undefined || locked.status !== 'PAUSED') return false
          const lockedExit = readNonBusinessExitState(locked.handoff)
          if (lockedExit === null || lockedExit.code !== nonExit.code) return false
          assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
          const nextGen = Number(locked.control_generation) + 1
          const finalExit: NonBusinessExitMetadata = {
            ...lockedExit,
            next_retry_at: null,
            exited_at: now,
          }
          const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
            clearActiveRescue: true,
            clearFailover: true,
            nonBusinessExit: finalExit,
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
            [locked.id, nextGen, lockedExit.reason, nextHandoff, now],
          )
          await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, lockedExit.reason, now)
          await ticketEvent(c, locked.id, 'ManagedNonBusinessExit', {
            code: lockedExit.code,
            attribution: lockedExit.attribution,
            reason: lockedExit.reason,
            retryCondition: lockedExit.retry_condition,
            cooldownAttempts: lockedExit.cooldown_attempts,
            status: 'FAILED',
            controlGeneration: nextGen,
          })
          return true
        })
        if (failed) {
          return {
            kind: 'deterministic_recovery',
            taskId: candidate.task.id,
            action: 'non_business_exit_failed',
            status: 'FAILED',
            detail: `非业务故障（${nonExit.code}）冷却或预算耗尽，安全终结为 FAILED 并计入自治分母`,
          }
        }
      }

      if (
        nonExit.attribution === 'transient_resource_unavailable' &&
        nonExit.next_retry_at !== null &&
        retryDue
      ) {
        if (nonExit.code === 'CHECK_REOBSERVE_EXHAUSTED') {
          const outcome = await asRole('keel_control', async (c) => {
            const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
            if (!wfLock.ok) return null
            const locked = (
              await c.query<ManagedTicketTask>(
                'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
                [candidate.task.id],
              )
            ).rows[0]
            if (locked === undefined || locked.status !== 'PAUSED') return null
            const lockedExit = readNonBusinessExitState(locked.handoff)
            if (lockedExit === null || lockedExit.code !== 'CHECK_REOBSERVE_EXHAUSTED') return null
            const ctIdRow = (
              await c.query<{ id: string }>(
                `SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
                [locked.id],
              )
            ).rows[0]
            const target =
              ctIdRow === undefined ? null : await lockCheckTargetForRecovery(c, ctIdRow.id)
            const authValid =
              target !== null &&
              (await checkAuthorizationAvailable(c, target, locked.control_generation, now))
            if (!authValid || target === null) {
              const reasonPrefix =
                'AUTHORIZATION_UNAVAILABLE: 冷却到期后原 PR 绑定或委托授权已失效，无法自动重观测'
              const opened = await openDecisionRequestForTicket(
                {
                  task_id: locked.id,
                  repo_id: locked.repo_id,
                  stage: locked.current_stage,
                  attempt: Math.max(1, locked.attempts),
                  decision_key: `check-reobserve-cooldown-auth.${locked.id}.${locked.control_generation}`,
                  kind: 'recovery',
                  question: `${reasonPrefix}：${lockedExit.reason}`.slice(0, 15000),
                  options: ['人工确认授权或重建 PR 后继续', '停止并保留现场'],
                  action_category: 'ticket.check.reobserve-exhausted',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: [
                      target === null ? `task:${locked.id}` : `check-target:${target.id}`,
                    ],
                  },
                  workflow_digest: locked.package_digest,
                  initial_status: 'WAITING_HUMAN',
                },
                now,
                c,
              )
              if (!opened.ok) return null
              await escalateTaskForHumanInTx(c, locked, {
                request: opened.value,
                reason: 'authorization_unavailable',
                operatorSummary: reasonPrefix,
                now,
                eventType: 'ManagedSupervisorProposalRejected',
                eventPayload: { code: 'AUTHORIZATION_UNAVAILABLE' },
                sqlEpochTag: candidate.task.reeval_epoch_tag,
                attribution: 'missing_or_denied_authority',
              })
              return { action: 'escalate_invalid_auth' as const, status: 'WAITING_HUMAN' as const }
            }

            if (target.status === 'FAILED' && target.reobserve_deadline_at === null) {
              await c.query(
                `UPDATE managed_check_target
                 SET status='CHECKING',
                     failure_kind=NULL,
                     last_error=NULL,
                     next_attempt_at=$2,
                     reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
                     updated_at=$2
                 WHERE id=$1`,
                [target.id, now],
              )
            } else if (target.status === 'PENDING' || target.status === 'CHECKING') {
              await c.query(
                `UPDATE managed_check_target
                 SET next_attempt_at=$2,
                     updated_at=$2
                 WHERE id=$1`,
                [target.id, now],
              )
            } else if (target.status === 'FAILED') {
              assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
              const nextGen = Number(locked.control_generation) + 1
              const finalExit: NonBusinessExitMetadata = {
                ...lockedExit,
                next_retry_at: null,
                exited_at: now,
                reason: `${lockedExit.reason}（check target 一次性重观测配额已耗尽）`.slice(
                  0,
                  2000,
                ),
              }
              const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
                clearActiveRescue: true,
                clearFailover: true,
                nonBusinessExit: finalExit,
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
                [locked.id, nextGen, finalExit.reason, nextHandoff, now],
              )
              await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, finalExit.reason, now)
              await ticketEvent(c, locked.id, 'ManagedNonBusinessExit', {
                code: lockedExit.code,
                attribution: lockedExit.attribution,
                reason: finalExit.reason,
                retryCondition: lockedExit.retry_condition,
                cooldownAttempts: lockedExit.cooldown_attempts,
                status: 'FAILED',
                controlGeneration: nextGen,
                trigger: 'reobserve_budget_consumed',
              })
              return { action: 'non_business_exit_failed' as const, status: 'FAILED' as const }
            }
            assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'ReconcilePrOpened')
            const updatedExit: NonBusinessExitMetadata = {
              ...lockedExit,
              next_retry_at: null,
            }
            const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
              clearInfraBackoff: true,
              nonBusinessExit: updatedExit,
            })
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PR_OPENED',
                   lease_token=NULL,
                   lease_until=NULL,
                   last_error=NULL,
                   handoff=$2::jsonb,
                   updated_at=$3
               WHERE id=$1`,
              [locked.id, nextHandoff, now],
            )
            await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
            await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
              anomaly: 'non_business_cooldown_reobserve',
              targetId: target.id,
              cooldownAttempts: lockedExit.cooldown_attempts,
              status: 'PR_OPENED',
            })
            return {
              action: 'non_business_cooldown_reobserve' as const,
              status: 'PR_OPENED' as const,
            }
          })
          if (outcome !== null) {
            return {
              kind: 'deterministic_recovery',
              taskId: candidate.task.id,
              action: outcome.action,
              status: outcome.status,
              detail:
                outcome.status === 'PR_OPENED'
                  ? 'checks 冷却到期且授权有效，已重新入队 PR_OPENED 观测 required checks'
                  : outcome.status === 'FAILED'
                    ? 'checks 重观测一次性配额已耗尽，按非业务退出安全终结为 FAILED'
                    : 'checks 冷却到期但授权已失效，按红线升级 WAITING_HUMAN',
            }
          }
        }

        if (nonExit.code === 'HEAD_DRIFT_LIMIT') {
          const outcome = await asRole('keel_control', async (c) => {
            const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
            if (!wfLock.ok) return null
            const locked = (
              await c.query<ManagedTicketTask>(
                'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
                [candidate.task.id],
              )
            ).rows[0]
            if (locked === undefined || locked.status !== 'PAUSED') return null
            const lockedExit = readNonBusinessExitState(locked.handoff)
            if (lockedExit === null || lockedExit.code !== 'HEAD_DRIFT_LIMIT') return null
            const nextAttempts = lockedExit.cooldown_attempts + 1
            const nextGen = Number(locked.control_generation) + 1
            if (nextAttempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES) {
              assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
              const finalExit: NonBusinessExitMetadata = {
                ...lockedExit,
                attribution: 'no_feasible_path',
                next_retry_at: null,
                cooldown_attempts: nextAttempts,
                exited_at: now,
              }
              const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
                nonBusinessExit: finalExit,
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
                [locked.id, nextGen, lockedExit.reason, nextHandoff, now],
              )
              await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, lockedExit.reason, now)
              await ticketEvent(c, locked.id, 'ManagedNonBusinessExit', {
                code: lockedExit.code,
                attribution: 'no_feasible_path',
                reason: lockedExit.reason,
                retryCondition: lockedExit.retry_condition,
                cooldownAttempts: nextAttempts,
                status: 'FAILED',
                controlGeneration: nextGen,
              })
              return 'FAILED' as const
            }
            const nextRetryAt = new Date(
              (Date.parse(now) || Date.now()) + DEFAULT_NON_BUSINESS_COOLDOWN_MS,
            ).toISOString()
            const nextExit: NonBusinessExitMetadata = {
              ...lockedExit,
              next_retry_at: nextRetryAt,
              cooldown_attempts: nextAttempts,
            }
            const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
              nonBusinessExit: nextExit,
            })
            await c.query(
              `UPDATE managed_ticket_task
               SET control_generation=$2, handoff=$3::jsonb, updated_at=$4
               WHERE id=$1`,
              [locked.id, nextGen, nextHandoff, now],
            )
            return 'COOLDOWN' as const
          })
          if (outcome === 'FAILED') {
            return {
              kind: 'deterministic_recovery',
              taskId: candidate.task.id,
              action: 'non_business_exit_failed',
              status: 'FAILED',
              detail: 'head drift 冷却次数已耗尽且分支仍未收敛，安全终结为 FAILED',
            }
          }
          if (outcome === 'COOLDOWN') {
            return {
              kind: 'cooldown',
              taskId: candidate.task.id,
              action: 'non_business_cooldown_extend',
              status: 'PAUSED',
              detail: 'head drift 进入下一轮受控冷却窗口等待分支稳定',
            }
          }
        }
      }
    }
  }

  return null
}

function supervisorInstruction(): string {
  return (
    '你是天问，本项目的自治监督者与用户代表（仅运行在 Execution Plane，只能提出结构化提案，' +
    '没有数据库与 GitHub 写权限）。你收到了经 Control Plane 脱敏的任务现场、失败历史、工作区评估与项目授权策略。\n' +
    '请诊断根因并仅在项目 DelegationPolicy 授权范围内推荐可逆修复方案（`supervision_plan`），填写：\n' +
    '- `recommendation="answer"` 与匹配所选动作前缀的 `answer_option_id`，并在 `basis_refs` 中引用有效 `DelegationPolicy` id/version；\n' +
    '- 若为工作树漂移可优先选 `adopt_commit`（严格在 scope 内）或带备份 ref 的 `reset_worktree`；\n' +
    '- 若为代码/环境问题可逆修复请选 `rework` 并给出明确 `guidance` 与 `rollback_method`；\n' +
    '- 若为模型/Harness 故障且 `allowed_diagnostic_profiles` 非空可切换为授权名单内 `diagnostic_profile`（`switch_diagnostic_profile`）；\n' +
    '- 若扩展 scope 且在 `workflow_scope_paths` 内非红线，选 `expand_scope` 并写 `expand_scope_paths`；\n' +
    '- 若属于真实业务取舍、权限越界或缺乏授权，必须将缺口写入 `missing_authority` 并推荐 `escalate_human`（由人工决定），绝不可越权代答；\n' +
    '- 涉及多个任务共同系统缺陷时设 `systemic=true` 与稳定的 `root_cause_code`。\n' +
    '- `operator_summary` 必须用 1–3 句简明中文直接告诉人工操作者故障原因与建议动作。\n' +
    '只输出一个符合给定 JSON Schema 的 `TianwenDecision` JSON 对象。'
  )
}

function optionForAction(
  request: DecisionRequest,
  action: SupervisoryOptionAction,
): { readonly id: string; readonly text: string } | undefined {
  return request.options.find((opt) => opt.text.startsWith(`${action}:`))
}

function buildSanitizedDiagnosisContext(input: {
  readonly task: ManagedTicketTask
  readonly ticketPackage: JstackTicketPackage
  readonly anomaly: LivenessAnomalyKind
  readonly assessment: TicketResumeWorktreeAssessment | null
  readonly stages: Awaited<ReturnType<typeof listManagedTicketStagesInTx>>
  readonly workflowScopePaths: readonly string[] | null
  readonly parentAcceptance?: readonly string[] | null
  readonly policies: readonly DelegationPolicyVersion[]
  readonly observedFacts: Awaited<ReturnType<typeof readTaskObservedFacts>>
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

  const snapshot = JSON.stringify({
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
      last_error: input.task.last_error === null ? null : sanitizeText(input.task.last_error, 800),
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
                ? { detail: sanitizeText(input.assessment.detail, 400) }
                : {}),
        }
      : null,
    workflow_scope_paths: input.workflowScopePaths,
    ...(input.parentAcceptance === undefined ? {} : { parent_acceptance: input.parentAcceptance }),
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
            ranked_candidates: input.adaptiveGuidance.budget_decision.ranked_candidates,
            verified_recovery_experience: input.adaptiveGuidance.verified_recovery_experience,
          },
        }),
    stage_history: input.stages.slice(-8).map((s) => ({
      stage: s.stage,
      attempt: s.attempt,
      status: s.status,
      error: s.error === null ? null : sanitizeText(s.error, 400),
      output_commit: s.output_commit,
    })),
    delegation_policies: input.policies,
    observed_facts: input.observedFacts,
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

async function moveWorkflowNodeAndSyncInTx(
  c: PoolClient,
  taskId: string,
  targetNodeStatus: 'READY' | 'PR_READY' | 'WAITING_HUMAN' | 'CANCELLED' | 'FAILED',
  lastError: string | null,
  now: string,
): Promise<void> {
  const node = (
    await c.query<{ id: string; workflow_id: string; graph_version: number; status: string }>(
      `SELECT n.id, n.workflow_id, n.graph_version, n.status
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (node === undefined || ['ARCHIVED', 'CANCELLED'].includes(node.status)) return

  // managed_workflow_node_guard 规定 FAILED 节点只能先回到 READY，再落入目标非终态或终态
  if (node.status === 'FAILED' && targetNodeStatus !== 'READY') {
    await c.query(
      `UPDATE managed_workflow_node SET status='READY', last_error=NULL, updated_at=$2 WHERE id=$1`,
      [node.id, now],
    )
  }
  await c.query(
    `UPDATE managed_workflow_node
     SET status=$2, last_error=$3, updated_at=$4
     WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
    [node.id, targetNodeStatus, lastError, now],
  )

  if (targetNodeStatus === 'READY') {
    await syncWorkflowOnTaskResumeInTx(c, taskId, now)
    return
  }

  // 若当前节点已被安全隔离/终止、就绪或升级等人，检查同工作流状态同步
  const wf = (
    await c.query<{ status: string; last_error: string | null }>(
      'SELECT status, last_error FROM managed_workflow WHERE id=$1',
      [node.workflow_id],
    )
  ).rows[0]
  if (wf === undefined) return
  if (targetNodeStatus === 'PR_READY') {
    if (wf.status === 'WAITING_HUMAN') {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'ResumeReady', {
        expectedFromStatuses: ['WAITING_HUMAN'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    } else if (wf.status === 'PAUSED' && !isManualPauseError(wf.last_error)) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }
  if (targetNodeStatus === 'CANCELLED') {
    const siblings = (
      await c.query<{ status: string; ticket_task_id: string | null }>(
        `SELECT status, ticket_task_id FROM managed_workflow_node
         WHERE workflow_id=$1 AND graph_version=$2`,
        [node.workflow_id, node.graph_version],
      )
    ).rows
    const hasRunWork = siblings.some((s) =>
      ['PENDING', 'READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status),
    )
    if (hasRunWork && wf.status === 'PAUSED' && !isManualPauseError(wf.last_error)) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }

  if (targetNodeStatus === 'WAITING_HUMAN') {
    await syncManagedWorkflowStatusInTx(
      c,
      node.workflow_id,
      'WAITING_HUMAN',
      'AggregateWaitingHuman',
      {
        expectedFromStatuses: ['READY', 'PAUSED', 'WAITING_GATEWAY'],
        ...(lastError === null ? {} : { lastError }),
        clearLease: true,
        updatedAt: now,
      },
    )
  }
}

async function syncWorkflowOnSupervisorIsolationInTx(
  c: PoolClient,
  taskId: string,
  lastError: string,
  now: string,
): Promise<void> {
  await isolateWorkflowNodeOnNonBusinessExitInTx(c, taskId, lastError, now)
}

async function renewSupervisorLease(
  taskId: string,
  attemptId: string,
  leaseSeconds: number,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const res = await c.query(
      `UPDATE managed_ticket_task
       SET lease_until = clock_timestamp() + $3 * interval '1 second'
       WHERE id=$1 AND status='WAITING_HUMAN' AND lease_token=$2 AND lease_until > clock_timestamp()`,
      [taskId, attemptId, leaseSeconds],
    )
    return res.rowCount === 1
  })
}

function withValidationFeedback(context: Context, feedback: string): Context {
  const trimmed = feedback.trim().slice(0, 1200)
  const tokenEstimate = Math.ceil(trimmed.length / 4)
  if (context.total_tokens + tokenEstimate > 60_000) return context
  return {
    ...context,
    total_tokens: context.total_tokens + tokenEstimate,
    sections: [
      ...context.sections.filter((s) => s.id !== 'tianwen_validation_feedback'),
      {
        id: 'tianwen_validation_feedback',
        content: trimmed,
        source_ref: 'control:tianwen-supervisor:validation-feedback',
        source_kind: 'fixed',
        priority: 'required',
        tokens: tokenEstimate,
      },
    ],
  }
}

async function escalateTaskForHumanInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly request: DecisionRequest
    readonly reason: string
    readonly operatorSummary: string
    readonly now: string
    readonly eventType: 'ManagedSupervisorProposalRejected' | 'ManagedSupervisorBudgetExhausted'
    readonly eventPayload: Record<string, unknown>
    readonly sqlEpochTag?: string
    readonly attribution?: EscalationAttributionClass
  },
): Promise<void> {
  const errSummary = `${input.operatorSummary}`.slice(0, 2000)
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
  const attributionClass: EscalationAttributionClass =
    input.attribution ?? 'missing_or_denied_authority'
  const existingReeval = readHumanReevalState(task.handoff)
  const preserveTags = existingReeval?.request_id === input.request.id
  const nextHandoff =
    input.sqlEpochTag === undefined
      ? null
      : mergeSupervisionHandoffJson(task.handoff, {
          humanReeval: {
            request_id: input.request.id,
            last_evaluated_revision: input.request.revision,
            repo_config_tag: preserveTags ? existingReeval.repo_config_tag : '',
            policy_epoch_tag: preserveTags ? existingReeval.policy_epoch_tag : '',
            fact_epoch_tag: preserveTags ? existingReeval.fact_epoch_tag : '',
            sql_epoch_tag: input.sqlEpochTag,
            reeval_count: preserveTags ? existingReeval.reeval_count : 0,
            last_evaluated_at: input.now,
            recheck_after: null,
            last_attribution: attributionClass,
            last_owner_only: true,
            last_reason: errSummary,
            ...(existingReeval?.deterministic_recheck_count === undefined
              ? {}
              : { deterministic_recheck_count: existingReeval.deterministic_recheck_count }),
            ...(existingReeval?.last_deterministic_recheck_at === undefined
              ? {}
              : { last_deterministic_recheck_at: existingReeval.last_deterministic_recheck_at }),
            ...(existingReeval?.seen_fact_fingerprints === undefined
              ? {}
              : { seen_fact_fingerprints: existingReeval.seen_fact_fingerprints }),
          },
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
    [
      task.id,
      input.request.id,
      input.request.revision,
      nextGen,
      errSummary,
      input.now,
      nextHandoff,
    ],
  )
  await c.query(
    `UPDATE managed_decision_request SET status='WAITING_HUMAN', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [input.request.id, input.request.revision, input.now],
  )
  await moveWorkflowNodeAndSyncInTx(c, task.id, 'WAITING_HUMAN', errSummary, input.now)
  await ticketEvent(c, task.id, input.eventType, {
    requestId: input.request.id,
    revision: input.request.revision,
    reason: input.reason,
    operatorSummary: input.operatorSummary,
    controlGeneration: nextGen,
    ...input.eventPayload,
  })
  await ticketEvent(c, task.id, 'ManagedHumanEscalationAttributed', {
    requestId: input.request.id,
    revision: input.request.revision,
    attribution: attributionClass,
    ownerOnly: true,
    ownerOnlyReason: input.operatorSummary,
    reasonCode: input.reason,
    controlGeneration: nextGen,
  })
}

async function computeSqlEpochTagInTx(
  c: PoolClient,
  taskId: string,
  runtimeCapabilityTag = '',
): Promise<string | null> {
  const row = (
    await c.query<{ tag: string }>(
      `SELECT md5(
          COALESCE(r.autonomy_preset, '') || '|' ||
          COALESCE(r.protected_paths::text, 'null') || '|' ||
          r.max_auto_merge_files::text || '|' ||
          r.elevated_review || '|' ||
          COALESCE(r.elevated_paths::text, 'null') || '|' ||
          COALESCE(r.elevated_review_profile, '') || '|' ||
          r.elevated_review_passes::text || '|' ||
          COALESCE(r.default_scope_paths::text, 'null') || '|' ||
          COALESCE(pol.policy_epoch, '') || '|' ||
          COALESCE(pd.decision_epoch, '') || '|' ||
          COALESCE(ct.id::text, '') || ':' || COALESCE(ct.status, '') || ':' || COALESCE(ct.head_sha, '') || ':' || COALESCE(ct.failure_kind, '') || '|' ||
          COALESCE(rv.rev_key, '') || '|' ||
          COALESCE((t.handoff->'elevated_review_unavailable')::text, '') || '|' ||
          COALESCE(t.handoff->'execute_checkpoint'->>'checkpoint_digest', '') || '|' ||
          COALESCE($2::text, '') || '|' ||
          COALESCE(ps.parallel_scopes, '')
        ) AS tag
       FROM managed_ticket_task t
       JOIN repo r ON r.id = t.repo_id
       LEFT JOIN LATERAL (
         SELECT string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS policy_epoch
         FROM managed_delegation_policy
         WHERE project_id = t.repo_id
       ) pol ON true
       LEFT JOIN LATERAL (
         SELECT string_agg(id::text || ':' || version::text || ':' || COALESCE(revoked_at::text, '') || ':' || COALESCE(superseded_by::text, ''), ',' ORDER BY id, version) AS decision_epoch
         FROM managed_project_decision
         WHERE project_id = t.repo_id
       ) pd ON true
       LEFT JOIN LATERAL (
         SELECT id::text || ':' || status || ':' || COALESCE(output_commit, '') AS rev_key
         FROM managed_ticket_stage
         WHERE task_id = t.id AND stage = 'review'
         ORDER BY attempt DESC, started_at DESC
         LIMIT 1
       ) rv ON true
       LEFT JOIN LATERAL (
         SELECT string_agg(o.id::text || ':' || COALESCE(n.scope_paths::text, ''), ';' ORDER BY o.id) AS parallel_scopes
         FROM managed_ticket_task o
         LEFT JOIN managed_workflow_node n ON n.ticket_task_id = o.id
         WHERE o.repo_id = t.repo_id
           AND o.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
       ) ps ON true
       LEFT JOIN LATERAL (
         SELECT id, status, head_sha, failure_kind
         FROM managed_check_target
         WHERE task_id = t.id
         ORDER BY updated_at DESC
         LIMIT 1
       ) ct ON true
       WHERE t.id = $1`,
      [taskId, runtimeCapabilityTag],
    )
  ).rows[0]
  return row?.tag ?? null
}

function parseJsonConstraintPaths(
  constraints: readonly string[],
  prefixes: readonly string[],
): readonly string[] {
  for (const prefix of prefixes) {
    const entry = constraints.find((item) => item.startsWith(prefix))
    if (entry === undefined) continue
    try {
      const parsed = JSON.parse(entry.slice(prefix.length)) as unknown
      if (Array.isArray(parsed)) {
        const paths = parsed.filter((item): item is string => typeof item === 'string')
        if (paths.length > 0) return paths
      }
    } catch {
      // 忽略无法解析的非 JSON 约束前缀，继续尝试下一个候选前缀
    }
  }
  return []
}

async function stampSupervisorEscalationAttributionInTx(
  c: PoolClient,
  taskId: string,
  handoff: unknown,
  input: {
    readonly request: DecisionRequest
    readonly sqlEpochTag: string
    readonly attribution: EscalationAttributionClass
    readonly reasonCode: string
    readonly operatorSummary: string
    readonly now: string
  },
): Promise<void> {
  const existingReeval = readHumanReevalState(handoff)
  const preserveTags = existingReeval?.request_id === input.request.id
  const nextHandoff = mergeSupervisionHandoffJson(handoff, {
    humanReeval: {
      request_id: input.request.id,
      last_evaluated_revision: input.request.revision,
      repo_config_tag: preserveTags ? existingReeval.repo_config_tag : '',
      policy_epoch_tag: preserveTags ? existingReeval.policy_epoch_tag : '',
      fact_epoch_tag: preserveTags ? existingReeval.fact_epoch_tag : '',
      sql_epoch_tag: input.sqlEpochTag,
      reeval_count: preserveTags ? existingReeval.reeval_count : 0,
      last_evaluated_at: input.now,
      recheck_after: null,
      last_attribution: input.attribution,
      last_owner_only: true,
      last_reason: input.operatorSummary.slice(0, 2000),
      ...(existingReeval?.deterministic_recheck_count === undefined
        ? {}
        : { deterministic_recheck_count: existingReeval.deterministic_recheck_count }),
      ...(existingReeval?.last_deterministic_recheck_at === undefined
        ? {}
        : { last_deterministic_recheck_at: existingReeval.last_deterministic_recheck_at }),
      ...(existingReeval?.seen_fact_fingerprints === undefined
        ? {}
        : { seen_fact_fingerprints: existingReeval.seen_fact_fingerprints }),
    },
  })
  await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb, updated_at=$3 WHERE id=$1`, [
    taskId,
    nextHandoff,
    input.now,
  ])
  await ticketEvent(c, taskId, 'ManagedHumanEscalationAttributed', {
    requestId: input.request.id,
    revision: input.request.revision,
    attribution: input.attribution,
    ownerOnly: true,
    ownerOnlyReason: input.operatorSummary,
    reasonCode: input.reasonCode,
  })
}

function filterActiveDelegationPolicies(
  allPolicies: readonly DelegationPolicyVersion[],
  nowIso: string,
): readonly DelegationPolicyVersion[] {
  const nowMs = Date.parse(nowIso) || Date.now()
  return allPolicies.filter((policy) => {
    if (
      policy.approved_by_owner.trim() === '' ||
      policy.revoked_at !== undefined ||
      policy.superseded_by !== undefined
    ) {
      return false
    }
    const validFrom = Date.parse(policy.valid_from)
    if (!Number.isFinite(validFrom) || validFrom > nowMs) return false
    if (policy.valid_until === undefined) return true
    const validUntil = Date.parse(policy.valid_until)
    return Number.isFinite(validUntil) && nowMs < validUntil
  })
}

async function loadEscalationContextInTx(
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
    hasManualPauseAsLatestPauseEvent(c, task.id),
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
    const downgradeObj =
      objectRecord(handoffObj?.redline_downgrade) ??
      objectRecord(handoffObj?.elevated_review_downgrade)
    const downgradeHead = typeof downgradeObj?.head_sha === 'string' ? downgradeObj.head_sha : null
    const headSha = checkTarget?.head_sha ?? downgradeHead
    if (headSha !== null && task.worktree_path.trim() !== '') {
      const base = await effectiveRedlineBaseline(task.worktree_path, task, headSha)
      const files = await changedFiles(task.worktree_path, base, headSha)
      const diffRes = await diffDigest(task.worktree_path, task.baseline_commit, headSha)
      if (files.ok && diffRes.ok) {
        const extraMatched =
          downgradeHead === headSha && Array.isArray(downgradeObj?.matched_files)
            ? downgradeObj.matched_files.filter((item): item is string => typeof item === 'string')
            : []
        const allChanged = [...new Set([...files.value, ...extraMatched])].sort()
        const hasReadyChecks =
          checkTarget !== null &&
          checkTarget.status === 'READY' &&
          checkTarget.head_sha === headSha &&
          checkTarget.evidence_digest !== null
        let hasQualifyingElevatedReview = false
        if (repoBinding.elevated_review === 'on' && repoBinding.elevated_review_profile !== null) {
          const reviewGate = await findQualifyingReviewStage(c, task.id, headSha, diffRes.value)
          if (reviewGate.ok) {
            const elevatedVerify = verifyElevatedReviewGate(
              reviewGate.value.elevatedReviewGate,
              headSha,
              diffRes.value,
              repoBinding,
              task.handoff,
            )
            hasQualifyingElevatedReview = elevatedVerify.ok
          }
        }
        const hasMergePolicyAuthority = hasActiveDelegatedMergeAuthority(
          allPolicies,
          task.repo_id,
          repoBinding.remote_url,
          repoBinding.default_branch,
          now,
        )
        mergeGovernance = {
          changedFiles: allChanged,
          hasReadyChecks,
          hasQualifyingElevatedReview,
          hadTransientElevatedUnavailable: elevatedUnavailableObj !== null,
          hasMergePolicyAuthority,
        }
      }
    }
  }

  let scopeExpansion: ScopeExpansionReevalFacts | null = null
  const isScopeReq = isScopeExpansionDecisionMeta({
    actionCategory: request.action_category,
    decisionKey: request.decision_key,
    constraints: request.constraints,
    options: request.options.map((o) => o.text),
  })
  if (isScopeReq) {
    const workflowNode = await workflowNodeForTicketInTx(c, task.id)
    const fromConstraints = parseJsonConstraintPaths(request.constraints, [
      'scope_expansion_paths:',
      'outside_workflow_paths:',
      'requested_scope_paths:',
    ])
    const requestedPaths =
      fromConstraints.length > 0
        ? fromConstraints
        : extractCandidateScopePaths(request.impact.affected_resources, task.worktree_path)
    const parallelConflicts = await findParallelActiveScopeConflictsInTx(
      c,
      task.repo_id,
      task.id,
      requestedPaths,
    )
    scopeExpansion = {
      isScopeExpansion: true,
      requestedPaths,
      workflowScopePaths: workflowNode?.workflow_scope_paths ?? [],
      repoDefaultScopePaths: repoBinding?.default_scope_paths ?? null,
      parallelConflicts,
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
    systemicIncidentState: readSupervisionState(task.handoff).systemic_wait?.fingerprint ?? null,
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

async function tryReevaluateWaitingHuman(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
): Promise<TianwenSupervisorTickResult | null> {
  if (candidate.anomaly !== 'recheck_waiting_human') return null
  const now = (deps.now ?? (() => new Date().toISOString()))()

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

    const priorCount = priorReeval?.request_id === request.id ? priorReeval.reeval_count : 0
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
          readonly constraints?: readonly string[]
          readonly impact?: DecisionRequest['impact']
        }
      | undefined

    if (exit === 'resume_technical_recovery') {
      let nextStage = locked.current_stage
      let nextAttempts = Number(locked.attempts)
      if (locked.current_stage === 'execute' && ctx.executeCheckpoint?.verified === true) {
        const adopted = await adoptManagedTicketCommitInTx(c, locked, now, { mode: 'autonomous' })
        if (!adopted.ok) {
          return { kind: 'noop' as const }
        }
        nextStage = 'verify'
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

    if (exit === 'keep_waiting_human' || triggerMode === 'deterministic_fact_recheck') {
      const seenFingerprints =
        triggerMode === 'deterministic_fact_recheck'
          ? [...(priorReeval?.seen_fact_fingerprints ?? []), ctx.factEpochTag].slice(-20)
          : priorReeval?.seen_fact_fingerprints
      const deterministicCount =
        triggerMode === 'deterministic_fact_recheck'
          ? (priorReeval?.deterministic_recheck_count ?? 0) + 1
          : priorReeval?.deterministic_recheck_count
      const stamped = mergeSupervisionHandoffJson(locked.handoff, {
        humanReeval: {
          request_id: request.id,
          last_evaluated_revision: request.revision,
          repo_config_tag: ctx.repoConfigTag,
          policy_epoch_tag: ctx.policyEpochTag,
          fact_epoch_tag: ctx.factEpochTag,
          sql_epoch_tag: candidate.task.reeval_epoch_tag,
          reeval_count: nextCount,
          last_evaluated_at: now,
          recheck_after: ctx.attribution.recheckAfter,
          last_attribution: ctx.attribution.attribution,
          last_owner_only: ctx.attribution.ownerOnly,
          last_reason: reasonDetail,
          ...(deterministicCount === undefined
            ? {}
            : { deterministic_recheck_count: deterministicCount }),
          ...(triggerMode === 'deterministic_fact_recheck'
            ? { last_deterministic_recheck_at: now }
            : priorReeval?.last_deterministic_recheck_at === undefined
              ? {}
              : { last_deterministic_recheck_at: priorReeval.last_deterministic_recheck_at }),
          ...(seenFingerprints === undefined ? {} : { seen_fact_fingerprints: seenFingerprints }),
        },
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
        recommendedExit: triggerMode === 'deterministic_fact_recheck' ? 'keep_waiting_human' : exit,
      })
      return { kind: 'noop' as const }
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
      const isReobserve = request.action_category === 'ticket.check.reobserve-exhausted'
      const code = isReobserve ? 'CHECK_REOBSERVE_EXHAUSTED' : 'HEAD_DRIFT_LIMIT'
      const nextGen = isReobserve
        ? Number(locked.control_generation)
        : Number(locked.control_generation) + 1
      const exitMeta: NonBusinessExitMetadata = {
        attribution: 'transient_resource_unavailable',
        code,
        reason: reasonDetail,
        retry_condition: isReobserve
          ? 'ci_checks_cooldown_or_remote_state_change'
          : 'remote_branch_stabilized_after_cooldown',
        next_retry_at: ctx.attribution.recheckAfter,
        cooldown_attempts: cooldownAttempts,
        exited_at: now,
      }
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearHumanReeval: true,
        nonBusinessExit: exitMeta,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=$3,
             handoff=$4::jsonb,
             updated_at=$5
         WHERE id=$1`,
        [locked.id, nextGen, `${code}: ${reasonDetail}`.slice(0, 2000), nextHandoff, now],
      )
      await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, reasonDetail, now)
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
        status: 'PAUSED',
      })
      return {
        kind: 'done' as const,
        result: {
          kind: 'cooldown' as const,
          taskId: locked.id,
          requestId: request.id,
          revision: request.revision,
          action: 'non_business_cooldown_pause',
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
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearHumanReeval: true,
        nonBusinessExit: exitMeta,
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
        [locked.id, nextGen, `${code}: ${reasonDetail}`.slice(0, 2000), nextHandoff, now],
      )
      await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, reasonDetail, now)
      await ticketEvent(c, locked.id, 'ManagedHumanEscalationAttributed', {
        requestId: request.id,
        revision: request.revision,
        attribution: 'no_feasible_path',
        ownerOnly: false,
        ownerOnlyReason: reasonDetail,
        evidenceSummary: ctx.attribution.evidenceSummary,
        recommendedExit: exit,
      })
      await ticketEvent(c, locked.id, 'ManagedNonBusinessExit', {
        code,
        attribution: 'no_feasible_path',
        reason: reasonDetail,
        retryCondition: exitMeta.retry_condition,
        cooldownAttempts: exitMeta.cooldown_attempts,
        status: 'FAILED',
        controlGeneration: nextGen,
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
      humanReeval: {
        request_id: superseded.value.id,
        last_evaluated_revision: superseded.value.revision,
        repo_config_tag: ctx.repoConfigTag,
        policy_epoch_tag: ctx.policyEpochTag,
        fact_epoch_tag: ctx.factEpochTag,
        sql_epoch_tag: candidate.task.reeval_epoch_tag,
        reeval_count: nextCount,
        last_evaluated_at: now,
        recheck_after: null,
        last_attribution: ctx.attribution.attribution,
        last_owner_only: false,
        last_reason: reasonDetail,
      },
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
  const adaptiveWaitOutcome = await reconcileReplanAndAdaptiveWaits(nowFn(), {
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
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

  // Step B: 扫描非正常推进/非人工暂停/无活跃 DecisionRequest 的异常任务（SQL 下推 + 公平有界可续扫）
  const { candidates, scanStats } = await asRole('keel_control', (c) =>
    selectAnomalyCandidates(c, deps, options),
  )
  if (candidates.length === 0) return ok(null)

  const recordServed = (candidate: SelectedAnomalyCandidate) => {
    if (options.taskId === undefined) {
      lastServedFairness.set(scanBucketKey(options), {
        repoId: candidate.task.repo_id,
        bucket: candidate.task.anomaly_bucket,
      })
    }
  }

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
      recordServed(candidate)
      return ok({ ...deterministic, scanStats })
    }

    // Step C2: 对存量 WAITING_HUMAN 进行策略/事实变更或定期重检查
    if (candidate.anomaly === 'recheck_waiting_human') {
      const reevaluated = await tryReevaluateWaitingHuman(candidate, deps)
      if (reevaluated !== null) {
        recordServed(candidate)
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
      if (task.status === 'PAUSED' && (await hasManualPauseAsLatestPauseEvent(c, task.id))) {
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
      const prevFailover =
        supervision0.failover?.idempotency_key === failoverIdempotencyKey
          ? supervision0.failover
          : null
      if (supervision0.failover?.isolated_at) {
        return { kind: 'skip' as const }
      }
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
      let activeRescue = supervision.active_rescue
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
        activeRescue = undefined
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
        config: adaptiveCfg,
      })

      if (budgetDecision.kind === 'defer_concurrency') {
        return { kind: 'skip' as const }
      }

      const attemptsForFingerprint = history.filter(
        (entry) => entry.fault_fingerprint === stableFaultFingerprint,
      ).length
      const totalAttempts = history.length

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
          } else if (task.status === 'PAUSED') {
            assertManagedTicketStatusTransition(task.status, 'FAILED', 'SupervisorFailTicket')
          } else if (task.status === 'WAITING_HUMAN') {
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
          const detail = sanitizeText(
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
          const nextHandoff = mergeSupervisionHandoffJson(task.handoff, {
            clearActiveRescue: true,
            clearFailover: true,
            nonBusinessExit: exitMeta,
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
            [task.id, nextGen, detail, nextHandoff, prepTime],
          )
          await isolateWorkflowNodeOnNonBusinessExitInTx(c, task.id, detail, prepTime)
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
          await ticketEvent(c, task.id, 'ManagedNonBusinessExit', {
            code: 'SUPERVISOR_RESCUE_BUDGET_EXHAUSTED',
            attribution: 'no_feasible_path',
            reason: detail,
            retryCondition: exitMeta.retry_condition,
            cooldownAttempts: exitMeta.cooldown_attempts,
            status: 'FAILED',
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
            question: `${budgetDecision.reason}（原异常：${sanitizeText(task.last_error ?? candidate.anomaly, 200)}），请人工拍板。`,
            options: ['确认已手工处理现场并继续执行', '停止并取消当前任务'],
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
      }

      const originalError = prevFailover?.original_error ?? task.last_error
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
          question: sanitizeText(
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
      if (!opened.ok) return { kind: 'error' as const, error: opened.error }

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
      if (!pkgParsed.ok) return { kind: 'error' as const, error: pkgParsed.error }

      const stages = await listManagedTicketStagesInTx(c, task.id)
      const observedFacts = await readTaskObservedFacts(c, task.id, task.repo_id)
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
      if (!memory.ok) return { kind: 'error' as const, error: memory.error }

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
        return {
          kind: 'error' as const,
          error: makeError('CONTEXT_BUDGET_EXCEEDED', '天问监督上下文超预算'),
        }
      }

      await ticketEvent(c, task.id, 'ManagedSupervisorStarted', {
        anomaly: candidate.anomaly,
        faultFingerprint: stableFaultFingerprint,
        progressFingerprint: currentProgress.progress_fingerprint,
        requestId: opened.value.id,
        revision: opened.value.revision,
        attemptId,
        controlGeneration: nextGen,
      })

      return {
        kind: 'ready' as const,
        task,
        request: opened.value,
        controlGeneration: nextGen,
        currentProgress,
        stableFaultFingerprint,
        ledger,
        verifiedExperience,
        adaptiveCfg,
        context,
        prevFailover,
        originalError,
      }
    })

    if (prepared.kind === 'skip') continue
    if (prepared.kind === 'error') return err(prepared.error)
    if (prepared.kind === 'budget_exhausted') {
      recordServed(candidate)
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
    const roundStartMs = Date.now()
    const authorizedProfiles = selectAuthorizedFailoverProfiles({
      allowedProfiles,
      ...(prepared.prevFailover === null
        ? {}
        : { cooldownByRoute: prepared.prevFailover.cooldown_until_by_route }),
      nowIso: prepTime,
    })
    const cooldownRoutes = Object.entries(prepared.prevFailover?.cooldown_until_by_route ?? {})
      .filter(([, until]) => Date.parse(until) > Date.parse(prepTime))
      .map(([route]) => route)

    const renewIntervalMs = Math.max(1_000, Math.floor((failoverPolicy.leaseSeconds * 1_000) / 3))
    const renewTimer =
      deps.now === undefined
        ? setInterval(() => {
            void renewSupervisorLease(
              prepared.task.id,
              attemptId,
              failoverPolicy.leaseSeconds,
            ).catch(() => undefined)
          }, renewIntervalMs)
        : null
    renewTimer?.unref?.()

    let decideOutcome: Awaited<ReturnType<ManagedTicketDecisionRunner>> = {
      ok: false,
      error: makeError('HARNESS_UNAVAILABLE', '未启动天问诊断'),
      usage: ZERO_USAGE,
    }
    let validatedDecision: ReturnType<typeof validateTianwenDecision> | null = null
    let roundCostUsd = 0
    let roundAttemptCount = 0
    let formatRetriesThisTurn = 0
    const switchedFromSet: string[] = []
    const failedRoutesSet: string[] = []
    let finalSelectedRoute: string | undefined

    const invokeOnce = async (
      ctx: Context,
      opts: {
        readonly preferredProfiles: readonly string[]
        readonly validationFeedback?: string
        readonly formatAttempt?: number
      },
    ): Promise<Awaited<ReturnType<ManagedTicketDecisionRunner>>> => {
      const idx = roundAttemptCount++
      try {
        return await decideFn({
          attempt_id: idx === 0 ? attemptId : `${attemptId}-r${idx}`,
          task_id: prepared.task.id,
          repo_id: prepared.task.repo_id,
          workspace_path: prepared.task.worktree_path,
          context: ctx,
          failover: {
            ...(opts.preferredProfiles.length > 0
              ? { preferred_profiles: opts.preferredProfiles }
              : {}),
            ...(cooldownRoutes.length > 0 ? { cooldown_routes: cooldownRoutes } : {}),
            ...(opts.validationFeedback === undefined
              ? {}
              : { validation_feedback: opts.validationFeedback }),
            ...(opts.formatAttempt === undefined ? {} : { format_attempt: opts.formatAttempt }),
          },
        })
      } catch (error) {
        return {
          ok: false,
          error: makeError(
            'HARNESS_UNAVAILABLE',
            error instanceof Error ? error.message : String(error),
          ),
          usage: ZERO_USAGE,
        }
      }
    }

    const recordAttemptMeta = (outcome: Awaited<ReturnType<ManagedTicketDecisionRunner>>) => {
      const usage: Usage = outcome.ok ? outcome.value.usage : outcome.usage
      roundCostUsd = Number((roundCostUsd + Math.max(0, usage.cost_usd ?? 0)).toFixed(6))
      const meta = outcome.ok ? outcome.value.route_meta : outcome.route_meta
      if (meta !== undefined) {
        finalSelectedRoute = meta.selected_route
        for (const s of meta.switched_from) {
          if (!switchedFromSet.includes(s)) switchedFromSet.push(s)
        }
        for (const att of meta.attempts) {
          if (!att.ok && !failedRoutesSet.includes(att.route)) failedRoutesSet.push(att.route)
        }
      }
    }

    try {
      let currentContext = prepared.context
      let profileCursor = 0
      let remainingProfiles = authorizedProfiles

      for (let guard = 0; guard < 16; guard++) {
        decideOutcome = await invokeOnce(currentContext, {
          preferredProfiles: remainingProfiles,
          ...(formatRetriesThisTurn > 0
            ? {
                formatAttempt: formatRetriesThisTurn,
              }
            : {}),
        })
        recordAttemptMeta(decideOutcome)

        if (decideOutcome.ok) {
          validatedDecision = validateTianwenDecision(decideOutcome.value.output)
          if (validatedDecision.ok) break

          const schemaFeedback = `上轮提案未通过 Schema 校验：${validatedDecision.error.detail}。请严格修正 JSON 字段后重新输出。`
          const projectedCost = (prepared.prevFailover?.total_cost_usd ?? 0) + roundCostUsd
          if (
            formatRetriesThisTurn < failoverPolicy.maxFormatRetriesPerTurn &&
            projectedCost < failoverPolicy.maxCostUsd
          ) {
            formatRetriesThisTurn++
            switchedFromSet.push(finalSelectedRoute ?? 'primary(schema_retry)')
            currentContext = withValidationFeedback(prepared.context, schemaFeedback)
            continue
          }
          break
        }

        const errCategory = classifyTianwenFailure(decideOutcome.error)
        const hasRouteMeta = decideOutcome.route_meta !== undefined
        const projectedCost = (prepared.prevFailover?.total_cost_usd ?? 0) + roundCostUsd

        if (
          !hasRouteMeta &&
          isTransientTianwenFailure(errCategory) &&
          profileCursor < authorizedProfiles.length &&
          projectedCost < failoverPolicy.maxCostUsd
        ) {
          const nextProfile = authorizedProfiles[profileCursor++]
          if (nextProfile !== undefined) {
            switchedFromSet.push(
              profileCursor === 1
                ? 'primary'
                : (authorizedProfiles[profileCursor - 2] ?? 'primary'),
            )
            failedRoutesSet.push(
              profileCursor === 1
                ? 'primary'
                : (authorizedProfiles[profileCursor - 2] ?? 'primary'),
            )
            remainingProfiles = [nextProfile]
            finalSelectedRoute = `profile:${nextProfile}`
            continue
          }
        }

        if (
          !hasRouteMeta &&
          errCategory === 'format_or_schema_invalid' &&
          formatRetriesThisTurn < failoverPolicy.maxFormatRetriesPerTurn &&
          projectedCost < failoverPolicy.maxCostUsd
        ) {
          formatRetriesThisTurn++
          switchedFromSet.push(finalSelectedRoute ?? 'primary(protocol_retry)')
          currentContext = withValidationFeedback(
            prepared.context,
            `上轮输出格式解析失败：${decideOutcome.error.detail}。请仅输出符合 tianwen-decision schema 的有效 JSON。`,
          )
          continue
        }
        break
      }
    } finally {
      if (renewTimer !== null) clearInterval(renewTimer)
    }

    const settleTime = nowFn()
    const totalLatencyMs = Math.max(0, Date.now() - roundStartMs)
    const cumulativeAttempts = (prepared.prevFailover?.attempt_count ?? 0) + 1
    const failoverSummaryBase = {
      ...(finalSelectedRoute === undefined ? {} : { selectedRoute: finalSelectedRoute }),
      ...(switchedFromSet.length === 0 ? {} : { switchedFrom: switchedFromSet }),
      attemptCount: cumulativeAttempts,
      costUsd: Number(((prepared.prevFailover?.total_cost_usd ?? 0) + roundCostUsd).toFixed(6)),
      latencyMs: totalLatencyMs,
    }

    if (!decideOutcome.ok || validatedDecision === null || !validatedDecision.ok) {
      const failureError = !decideOutcome.ok
        ? decideOutcome.error
        : makeError(
            'SCHEMA_VIOLATION',
            validatedDecision?.ok === false
              ? validatedDecision.error.detail
              : '未知天问结构化校验失败',
          )
      const failureCategory = classifyTianwenFailure(failureError)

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
          const resolved = await escalateDecisionRequestInTx(
            c,
            prepared.request.id,
            prepared.request.revision,
            `天问监督语义/授权冲突：${failureError.detail}`,
            settleTime,
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET lease_token=NULL, lease_until=NULL, updated_at=$2
             WHERE id=$1 AND lease_token=$3`,
            [locked.id, settleTime, attemptId],
          )
          await stampSupervisorEscalationAttributionInTx(c, locked.id, locked.handoff, {
            request: prepared.request,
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
          await ticketEvent(c, locked.id, 'ManagedSupervisorProposalRejected', {
            requestId: prepared.request.id,
            revision: prepared.request.revision,
            reason: failureError.detail,
            escalated: resolved.ok,
          })
        })
        if (!settledConflict) {
          return ok(null)
        }
        recordServed(candidate)
        return ok({
          kind: 'rejected',
          taskId: prepared.task.id,
          requestId: prepared.request.id,
          revision: prepared.request.revision,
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
          failedRoutesSet.length > 0 ? failedRoutesSet : [finalSelectedRoute ?? 'primary'],
        originalError: prepared.originalError,
        nowIso: settleTime,
        policy: failoverPolicy,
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
        const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
          failover: failoverDecision.nextState,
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
            detail: sanitizeText(failureError.detail, 400),
            attemptCount: failoverDecision.nextState.attempt_count,
            formatRetryCount: failoverDecision.nextState.format_retry_count,
            nextRetryAt: failoverDecision.nextRetryAt,
            backoffMs: failoverDecision.backoffMs,
            costUsd: failoverDecision.nextState.total_cost_usd,
            switchedFrom: switchedFromSet,
          })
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
        const isolatedError = sanitizeText(`${reasonCode}: ${failureError.detail}`, 1000)
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [locked.id, nextGen, isolatedError, nextHandoff, settleTime],
        )
        await syncWorkflowOnSupervisorIsolationInTx(c, locked.id, isolatedError, settleTime)
        await ticketEvent(c, locked.id, 'ManagedSupervisorFailoverIsolated', {
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          category: failureCategory,
          reasonCode,
          detail: sanitizeText(failureError.detail, 400),
          attemptCount: failoverDecision.nextState.attempt_count,
          costUsd: failoverDecision.nextState.total_cost_usd,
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

      recordServed(candidate)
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

    const decision = validatedDecision.value
    const plan = decision.supervision_plan
    const preSettleNow = nowFn()
    const settlementComponentVersions = await resolveLiveComponentVersions(
      deps.componentVersions,
      deps.runtimeVersion,
      preSettleNow,
    )

    // Step F: Phase 3 Control Plane 校验并执行
    const settled = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
      if (!wfLock.ok) {
        return {
          kind: 'rejected' as const,
          status: prepared.task.status,
          detail: wfLock.error.detail,
        }
      }
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [prepared.task.id],
        )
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
          kind: 'rejected' as const,
          status: locked?.status ?? 'UNKNOWN',
          detail: '陈旧或并发失效提案：任务状态、控制代次或租约已变化，拒绝接纳',
        }
      }

      const currentReq = await getDecisionRequest(prepared.request.id, prepared.request.revision, c)
      if (currentReq === null || currentReq.status !== 'PROCESSING') {
        return {
          kind: 'rejected' as const,
          status: locked.status,
          detail: 'decision request 当前不处于可接纳状态，拒绝陈旧提案',
        }
      }

      // 构建不可伪造的 TianwenProposal（Control Plane 绑定持久化请求 ID 与 digest）
      const proposal: TianwenProposal = {
        schema_version: '1.0',
        request_id: currentReq.id,
        request_revision: currentReq.revision,
        input_digest: currentReq.input_digest,
        recommendation: decision.recommendation,
        ...(decision.answer_option_id === undefined
          ? {}
          : { answer_option_id: decision.answer_option_id }),
        ...(decision.operator_summary === undefined
          ? {}
          : { operator_summary: decision.operator_summary }),
        rationale: decision.rationale,
        claimed_evidence_grade: 'E0',
        basis_refs: decision.basis_refs,
        observed_fact_refs: decision.observed_fact_refs ?? [],
        assumptions: decision.assumptions,
        alternatives: decision.alternatives,
        unresolved_conflicts: decision.unresolved_conflicts,
        missing_authority: decision.missing_authority,
        ...(decision.validation_plan === undefined
          ? {}
          : { validation_plan: decision.validation_plan }),
        ...(decision.rollback_plan === undefined ? {} : { rollback_plan: decision.rollback_plan }),
        ...(decision.supervision_plan === undefined
          ? {}
          : { supervision_plan: decision.supervision_plan }),
      }

      const submitted = await submitTianwenProposalInTx(
        c,
        currentReq.id,
        currentReq.revision,
        proposal,
        settleTime,
      )
      if (!submitted.ok) {
        return {
          kind: 'rejected' as const,
          status: locked.status,
          detail: `天问提案入库被拒：${submitted.error.detail}`,
        }
      }

      // 若 rework/targeted 需要且策略上限允许 +1 次阶段额度，在 savepoint 内临时提供 1 次额度，若接纳被拒立即回滚
      let grantedAttemptWithinPolicy = false
      const policies = await listDelegationPoliciesInTx(c, locked.repo_id)
      const supervisorRuleMaxAttempts = policies
        .filter((p) => p.revoked_at === undefined && p.superseded_by === undefined)
        .flatMap((p) => p.rules)
        .filter((r) => r.actions.includes(SUPERVISOR_ACTION_CATEGORY) && r.mode === 'delegated')
        .reduce<number>((max, r) => Math.max(max, r.budget_limits.max_attempts ?? 0), 0)
      const classExtraBudget =
        plan === undefined
          ? 0
          : (prepared.adaptiveCfg.faultClassBudgets[plan.fault_class]?.maxExtraStageAttempts ?? 0)
      const boundedRequestedExtra =
        plan === undefined
          ? 0
          : Math.min(plan.rescue_budget.max_extra_stage_attempts ?? 0, classExtraBudget)

      await c.query('SAVEPOINT keel_supervisor_before_accept')
      if (
        plan !== undefined &&
        (plan.recommended_action === 'rework' ||
          plan.recommended_action === 'targeted_investigate') &&
        boundedRequestedExtra > 0 &&
        locked.attempts >= locked.max_attempts &&
        supervisorRuleMaxAttempts >= locked.attempts + 1
      ) {
        await c.query(`UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1`, [
          locked.id,
          locked.attempts + 1,
        ])
        grantedAttemptWithinPolicy = true
      }

      const resolved = await resolveTianwenProposalInTx(
        c,
        currentReq.id,
        currentReq.revision,
        submitted.value,
        randomUUID(),
        settleTime,
      )
      if (!resolved.ok || resolved.value.disposition !== 'delegated') {
        if (grantedAttemptWithinPolicy) {
          await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        }
        const reason = !resolved.ok ? resolved.error.detail : resolved.value.rationale
        if (!resolved.ok) {
          await escalateDecisionRequestInTx(
            c,
            currentReq.id,
            currentReq.revision,
            reason,
            settleTime,
          )
        }
        await c.query(
          `UPDATE managed_ticket_task SET lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [locked.id, settleTime],
        )
        await stampSupervisorEscalationAttributionInTx(c, locked.id, locked.handoff, {
          request: currentReq,
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution:
            proposal.supervision_plan?.fault_class === 'business_or_redline_stop'
              ? 'real_business_tradeoff'
              : 'missing_or_denied_authority',
          reasonCode:
            resolved.ok && resolved.value.disposition === 'denied'
              ? 'proposal_denied'
              : 'proposal_not_delegated',
          operatorSummary: reason,
          now: settleTime,
        })
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'WAITING_HUMAN', reason, settleTime)
        await ticketEvent(c, locked.id, 'ManagedTicketDecisionEscalated', {
          requestId: currentReq.id,
          requestRevision: currentReq.revision,
          proposal,
          resolution: resolved.ok ? resolved.value : null,
          reason,
          source: 'supervisor',
        })
        return {
          kind: (resolved.ok && resolved.value.disposition === 'denied'
            ? 'rejected'
            : 'escalated') as 'rejected' | 'escalated',
          status: 'WAITING_HUMAN',
          detail: reason,
        }
      }

      const resolution: DecisionResolution = resolved.value
      const selectedOption = currentReq.options.find(
        (opt) => opt.id === resolution.answer_option_id,
      )

      if (plan === undefined) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const reason = '监督提案缺少结构化 supervision_plan，拒绝自动执行并升级人工'
        await escalateTaskForHumanInTx(c, locked, {
          request: await (async () => {
            const r = await escalateDecisionRequestInTx(
              c,
              currentReq.id,
              currentReq.revision,
              reason,
              settleTime,
            )
            return (
              (await getDecisionRequest(
                currentReq.id,
                r.ok ? currentReq.revision : currentReq.revision,
                c,
              )) ?? currentReq
            )
          })(),
          reason: 'missing_supervision_plan',
          operatorSummary: decision.operator_summary ?? reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: {},
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution: 'missing_or_denied_authority',
        })
        return { kind: 'rejected' as const, status: 'WAITING_HUMAN', detail: reason }
      }

      const expectedOption = optionForAction(currentReq, plan.recommended_action)
      if (expectedOption === undefined || selectedOption?.id !== expectedOption.id) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const reason = `supervision_plan.recommended_action=${plan.recommended_action} 与所选答案选项不一致`
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'action_option_mismatch',
          operatorSummary: reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: { recommendedAction: plan.recommended_action },
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution: 'missing_or_denied_authority',
        })
        return { kind: 'rejected' as const, status: 'WAITING_HUMAN', detail: reason }
      }

      await ticketEvent(c, locked.id, 'ManagedSupervisorDiagnosed', {
        requestId: currentReq.id,
        revision: currentReq.revision,
        faultClass: plan.fault_class,
        rootCauseCode: plan.root_cause_code,
        recommendedAction: plan.recommended_action,
        systemic: plan.systemic === true,
        faultFingerprint,
        failover: failoverSummaryBase,
      })

      if (
        plan.fault_class === 'business_or_redline_stop' ||
        plan.recommended_action === 'escalate_human'
      ) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const operatorSummary = decision.operator_summary ?? sanitizeText(plan.diagnosis, 380)
        await escalateDecisionRequestInTx(
          c,
          currentReq.id,
          currentReq.revision,
          operatorSummary,
          settleTime,
        )
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'supervisor_escalated_human',
          operatorSummary,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: { faultClass: plan.fault_class, escalatedByProposal: true },
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution:
            plan.fault_class === 'business_or_redline_stop'
              ? 'real_business_tradeoff'
              : 'missing_or_denied_authority',
        })
        return {
          kind: 'escalated' as const,
          status: 'WAITING_HUMAN',
          action: 'escalate_human',
          detail: operatorSummary,
          plan,
        }
      }

      // 执行 Control 侧预算/方案指纹校验后按推荐动作分发到受控恢复原语
      const nextGen = Number(locked.control_generation) + 1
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
      const strategyFingerprint = computeStrategyFingerprint({
        faultFingerprint: prepared.stableFaultFingerprint,
        action: plan.recommended_action,
        ...(plan.diagnostic_profile === undefined
          ? {}
          : { diagnosticProfile: plan.diagnostic_profile }),
        ...(plan.expand_scope_paths === undefined
          ? {}
          : { expandScopePaths: plan.expand_scope_paths }),
        ...(plan.dependency_wait === undefined
          ? {}
          : { dependencyTargetId: plan.dependency_wait.target_task_id }),
        ...(plan.replan_spec === undefined
          ? {}
          : { replanKeys: plan.replan_spec.sub_tickets.map((s) => s.key) }),
      })
      const settleWorkflowNode = await workflowNodeForTicketInTx(c, locked.id)
      const settleBudget = evaluateAdaptiveRescueBudget({
        faultClass: plan.fault_class,
        faultFingerprint: prepared.stableFaultFingerprint,
        history: settleHistory,
        ledger: settleBudgetState.ledger,
        ownerHardCaps: settleBudgetState.ownerHardCaps,
        verifiedExperience: prepared.verifiedExperience,
        priority: 'normal',
        allowedProfilesCount: allowedProfiles.length,
        canSplitWorkflow: settleWorkflowNode !== null,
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
        await escalateDecisionRequestInTx(c, currentReq.id, currentReq.revision, reason, settleTime)
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'control_precondition_rejected',
          operatorSummary: reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: {
            rejectedAction: plan.recommended_action,
            rootCauseCode: plan.root_cause_code,
          },
          sqlEpochTag: candidate.task.reeval_epoch_tag,
          attribution: 'missing_or_denied_authority',
        })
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

      const switchOutcome = await (async (): Promise<{
        readonly kind: 'rejected' | 'rescued'
        readonly status: string
        readonly action: SupervisoryOptionAction | 'expand_scope_followup_workflow'
        readonly detail: string
        readonly workflowId?: string
        readonly plan?: typeof plan
      }> => {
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
            await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
              action: 'reobserve_checks',
              targetId: target.id,
              requestId: currentReq.id,
              controlGeneration: nextGen,
            })
            return {
              kind: 'rescued' as const,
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
              kind: 'rescued' as const,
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
              diagnosis: sanitizeText(plan.diagnosis, 1500),
              guidance: sanitizeText(plan.guidance ?? plan.expected_effect, 1500),
              rollback_method: sanitizeText(plan.rollback_method, 500),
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
              kind: 'rescued' as const,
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
              kind: 'rescued' as const,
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
              kind: 'rescued' as const,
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
            const protectedList =
              binding === null
                ? []
                : [
                    ...effectiveProtectedPaths(binding.protected_paths),
                    ...(binding.autonomy_preset === 'high_autonomy'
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
            const parallelConflicts = await findParallelActiveScopeConflictsInTx(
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
            const expanded = await expandManagedTicketScopeInTx(
              c,
              locked,
              normalized.value,
              nextGen,
              { autoExpanded: true, reason: 'supervisor_expand_scope' },
            )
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
                kind: 'rescued' as const,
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
              kind: 'rescued' as const,
              status: 'READY',
              action: 'expand_scope',
              detail: `已在工作流总 scope 内扩展 [${expanded.value.nextScopePaths.join(', ')}] 并恢复 READY`,
              plan,
            }
          }

          case 'switch_diagnostic_profile': {
            const targetProfile = plan.diagnostic_profile?.trim() ?? ''
            if (targetProfile === '' || !allowedProfiles.includes(targetProfile)) {
              return rejectActionWithAudit(
                `诊断模型 profile '${targetProfile}' 不在已授权白名单 [${allowedProfiles.join(', ')}] 内`,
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
              kind: 'rescued' as const,
              status: 'READY',
              action: 'switch_diagnostic_profile',
              detail: `已切换到授权诊断 profile=${targetProfile} 并恢复 READY`,
              plan,
            }
          }

          case 'targeted_investigate': {
            const profile = plan.diagnostic_profile?.trim()
            if (profile !== undefined && profile !== '' && !allowedProfiles.includes(profile)) {
              return rejectActionWithAudit(
                `targeted_investigate 指定的诊断 profile '${profile}' 不在已授权白名单内`,
              )
            }
            const focusText = sanitizeText(
              plan.investigation_focus ?? plan.guidance ?? plan.diagnosis,
              1500,
            )
            const guidance = {
              mode: 'targeted_investigate',
              fault_class: plan.fault_class,
              root_cause_code: plan.root_cause_code,
              diagnosis: sanitizeText(plan.diagnosis, 1500),
              guidance: focusText,
              investigation_focus: focusText,
              strategy_rationale: sanitizeText(
                plan.strategy_rationale ?? settleBudget.selection_rationale,
                500,
              ),
              rollback_method: sanitizeText(plan.rollback_method, 500),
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
              kind: 'rescued' as const,
              status: 'READY',
              action: 'targeted_investigate' as const,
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
            const cooldownReason = sanitizeText(plan.strategy_rationale ?? plan.diagnosis, 500)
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
              kind: 'rescued' as const,
              status: 'PAUSED',
              action: 'cooldown_reschedule' as const,
              detail: `已安排冷却重排至 ${nextRetryAt}，到期后由 Control 自动恢复 READY`,
              plan,
            }
          }

          case 'coordinate_dependency': {
            const depWait = plan.dependency_wait
            if (depWait === undefined) {
              return rejectActionWithAudit(
                'coordinate_dependency 缺少 dependency_wait 目标任务配置',
              )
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
                kind: 'rescued' as const,
                status: 'READY',
                action: 'coordinate_dependency' as const,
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
            const depReason = sanitizeText(depWait.reason ?? plan.diagnosis, 500)
            const depErr = `${DEPENDENCY_WAIT_ERROR_PREFIX}${targetTask.id}:${depReason}`.slice(
              0,
              1000,
            )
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
              kind: 'rescued' as const,
              status: 'PAUSED',
              action: 'coordinate_dependency' as const,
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
              kind: 'rescued' as const,
              status: 'PAUSED',
              workflowId: spawned.value.childWorkflowId,
              action: 'revise_plan_split' as const,
              detail: `已通过 Control 校验并生成受控拆分子工作流 ${spawned.value.childWorkflowId}（子票: ${spawned.value.nodeKeys.join(', ')}）`,
              plan,
            }
          }

          case 'isolate_cancel':
          case 'terminate_failed': {
            const targetStatus =
              plan.recommended_action === 'isolate_cancel' ? 'CANCELLED' : 'FAILED'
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
            const terminalError = sanitizeText(
              `${targetStatus === 'CANCELLED' ? 'SUPERVISOR_ISOLATED' : 'SUPERVISOR_TERMINATED'}: ${plan.diagnosis}`,
              1500,
            )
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
                mergeSupervisionHandoffJson(locked.handoff, { clearFailover: true }),
              ],
            )
            await moveWorkflowNodeAndSyncInTx(c, locked.id, targetStatus, terminalError, settleTime)
            await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
              action: plan.recommended_action,
              terminalStatus: targetStatus,
              requestId: currentReq.id,
              controlGeneration: nextGen,
            })
            return {
              kind: 'rescued' as const,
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
          selectionRationale: sanitizeText(
            plan.strategy_rationale ?? settleBudget.selection_rationale,
            600,
          ),
          triedStrategies: settleHistory.map((h) => ({
            action: h.action,
            effective: h.effective,
            progressReason: h.progress_reason ?? null,
          })),
          expectedEffect: sanitizeText(plan.expected_effect, 600),
          exitCondition: settleBudget.exit_condition,
          remainingRescues: settleBudget.remaining_rescues,
          remainingCostUsd: settleBudget.remaining_cost_usd,
          remainingDurationMs: settleBudget.remaining_duration_ms,
        })
      }

      if (
        switchOutcome.kind === 'rescued' &&
        plan.systemic === true &&
        !['isolate_cancel', 'terminate_failed'].includes(plan.recommended_action)
      ) {
        const seqRow = (
          await c.query<{ max_seq: string | number }>(
            'SELECT COALESCE(MAX(seq), 0)::bigint AS max_seq FROM managed_ticket_event WHERE task_id=$1',
            [locked.id],
          )
        ).rows[0]
        const attribution = attributeSystemicFault({
          rootCauseCode: plan.root_cause_code,
          faultClass: plan.fault_class,
          ...(plan.fault_attribution === undefined
            ? {}
            : { proposedAttribution: plan.fault_attribution }),
        })
        const sysFp = computeSystemicFingerprint({
          attribution: attribution.attribution,
          rootCauseCode: plan.root_cause_code,
          originRepoId: locked.repo_id,
        })
        const faultSnapshot = buildActiveSystemicFaultSnapshot({
          attribution: attribution.attribution,
          rootCauseCode: plan.root_cause_code,
          fingerprint: sysFp,
          controlGeneration: nextGen,
          diagnosedEventSeq: Number(seqRow?.max_seq ?? 0),
          stage: locked.current_stage,
          faultError: prepared.originalError,
          componentFingerprint: settlementComponentVersions,
          ...(plan.compatible_fix_hint === undefined
            ? {}
            : { compatibleFixHint: plan.compatible_fix_hint }),
          ...(plan.fix_probe_hint === undefined ? {} : { fixProbeHint: plan.fix_probe_hint }),
          diagnosedAt: settleTime,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = jsonb_set(
             COALESCE(handoff, '{}'::jsonb),
             '{supervision,active_systemic_fault}',
             $2::jsonb,
             true
           )
           WHERE id=$1`,
          [locked.id, JSON.stringify(faultSnapshot)],
        )
      }

      return switchOutcome
    })

    if (settled === undefined) {
      return err(makeError('PROTOCOL_ERROR', '监督决策结算结果为空'))
    }

    // 若本次诊断标记 systemic=true，检查是否跨任务/跨仓触发受控聚合建单与关联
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

    recordServed(candidate)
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
      ...('workflowId' in settled && settled.workflowId !== undefined
        ? { workflowId: settled.workflowId }
        : {}),
      requestId: prepared.request.id,
      revision: prepared.request.revision,
      ...(settled.action === undefined ? {} : { action: settled.action }),
      status: settled.status,
      detail: settled.detail,
      scanStats,
      failover: failoverSummaryBase,
    })
  }

  return ok(null)
}

async function invalidateNodeEvidenceIfBound(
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
