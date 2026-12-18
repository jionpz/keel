/**
 * 天问监督器 handoff 结构、可审批恢复选项与纯分类辅助模块（#393）。
 *
 * 严格保持 100% 纯模块（零 Node I/O、零数据库读取、零隐式时钟或随机数），
 * 仅依赖纯 policy / contracts / generated 类型，防止任何循环依赖。
 */

import type {
  AdaptiveFaultClass,
  AdaptiveRescueAction,
  AdaptiveRescueHistoryEntry,
  ProgressEvidenceSnapshot,
} from './adaptive-rescue-policy.js'
import { isStopDecisionOption } from './decision-applicability.js'
import {
  type HumanEscalationReevalState,
  type NonBusinessExitMetadata,
  readHumanReevalState,
  readNonBusinessExitState,
} from './escalation-policy.js'
import type { LivenessAnomalyKind } from './liveness-policy.js'
import type { SystemicWaitMetadata } from './systemic-healing-policy.js'
import { readTianwenFailoverState, type TianwenFailoverState } from './tianwen-failover-policy.js'

export type { SystemicWaitMetadata }

export type RescueHistoryEntry = AdaptiveRescueHistoryEntry

export interface ActiveRescueSnapshot extends ProgressEvidenceSnapshot {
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

export interface SupervisionHandoffState {
  readonly active_rescue?: ActiveRescueSnapshot
  readonly rescue_history?: readonly RescueHistoryEntry[]
  readonly deterministic_fingerprints?: readonly string[]
  readonly systemic_wait?: SystemicWaitMetadata
  readonly systemic_isolated?: {
    readonly isolated_at: string
    readonly sql_epoch_tag: string | null
    readonly incident_id: string
  }
  readonly failover?: TianwenFailoverState
  readonly human_reeval?: HumanEscalationReevalState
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
    readonly overlapping_paths?: readonly string[]
    readonly created_at?: string
    readonly reobserved_at?: string
    readonly reobserve_count?: number
    readonly holder_control_generation?: number
    readonly holder_status?: string
    readonly holder_liveness_state?: string
    readonly holder_anomaly?: string | null
    readonly reconstructed_from_legacy_timeout?: boolean
  }
  readonly dependency_wait_legacy_gap?: {
    readonly detected_at: string
    readonly missing_evidence: string
    readonly owner: 'human_operator'
    readonly next_trigger: string
  }
  readonly replan_followup?: {
    readonly child_workflow_id: string
    readonly parent_workflow_id: string
    readonly strategy_fingerprint: string
    readonly node_keys: readonly string[]
    readonly outcome?: string
  }
}

export type SupervisoryOptionAction = AdaptiveRescueAction

export const SUPERVISORY_OPTIONS: readonly {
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

export function optionForAction(
  request: { readonly options: readonly { readonly id: string; readonly text: string }[] },
  action: SupervisoryOptionAction,
): { readonly id: string; readonly text: string } | undefined {
  return request.options.find((opt) => opt.text.startsWith(`${action}:`))
}

const SUPERVISORY_ACTION_PREFIX_SET = new Set<string>(
  SUPERVISORY_OPTIONS.map((item) => `${item.action}:`),
)

/** 判断单个选项文本是否属于天问内部 14 个技术恢复菜单项。 */
export function isInternalSupervisoryOptionText(text: string): boolean {
  const trimmed = text.trim()
  for (const prefix of SUPERVISORY_ACTION_PREFIX_SET) {
    if (trimmed === prefix.slice(0, -1) || trimmed.startsWith(prefix)) {
      return true
    }
  }
  return false
}

/** 判断选项列表是否包含天问内部恢复技术菜单，禁止原样暴露给所有者或 UI/写回通道。 */
export function isInternalSupervisoryMenuOptions(
  options: ReadonlyArray<string | { readonly text?: string; readonly label?: string }>,
): boolean {
  if (options.length === 0) return false
  let matched = 0
  for (const item of options) {
    const text = typeof item === 'string' ? item : (item.text ?? item.label ?? '')
    if (text !== '' && isInternalSupervisoryOptionText(text)) {
      matched += 1
    }
  }
  return matched >= 2 || (options.length === 1 && matched === 1)
}

export interface CleanOwnerOptionSpec {
  readonly text: string
  readonly control_effect: 'business_choice' | 'approve_once' | 'stop_and_wait'
}

export interface CleanOwnerEscalationSpec {
  readonly question: string
  readonly options: readonly string[]
  readonly optionSpecs: readonly CleanOwnerOptionSpec[]
  readonly whyOwnerNeeded: string
  readonly kind: 'clarification' | 'preference' | 'recovery' | 'budget'
  readonly actionCategory: string
}

/** 模型建议不授予恢复权限，问题不能指向本次所有者菜单没有的按钮。 */
function alignOwnerQuestion(question: string, options: readonly string[]): string {
  const reset = /\breset_worktree\b|重置(?:当前)?工作(?:树|区)/i
  if (!reset.test(question) || options.some((text) => reset.test(text))) return question
  const context = question
    .split(/(?<=[。！？；])|\n/)
    .filter((s) => !reset.test(s))
    .join('')
    .trim()
  return [
    context,
    '本轮没有“备份并重置工作区”这个选项，不会执行重置。请选择下面实际可用的处理方式。',
  ]
    .filter(Boolean)
    .join(' ')
}

function isNewOwnerOptionText(text: string): boolean {
  if (text === '') return false
  // 模型也会用「动作名 (option-编号)」复述同一技术菜单，不把它当作新的人工作业选项。
  // 不重排持久历史选项：那些已有精确编号、可以按原控件语义显示。
  const action = text.replace(/\s*[（(]option-\d+[）)](?=\s|$|[:：]).*$/i, '')
  return !isInternalSupervisoryOptionText(action)
}

export function buildCleanOwnerEscalationSpec(input: {
  readonly currentActionCategory: string
  readonly currentQuestion: string
  readonly operatorSummary?: string | null
  readonly rationale?: string | null
  readonly missingAuthority?: readonly string[]
  readonly alternatives?: readonly string[]
  readonly ownerEscalation?: {
    readonly kind: 'business_tradeoff' | 'authorization_or_budget' | 'credential_or_login'
    readonly question: string
    readonly options: readonly string[]
    readonly why_owner_needed: string
  } | null
}): CleanOwnerEscalationSpec {
  const esc = input.ownerEscalation
  if (esc !== undefined && esc !== null) {
    const sanitized = esc.options
      .map((item) => item.trim())
      .filter(isNewOwnerOptionText)
      .slice(0, 4)
    if (sanitized.length >= 2) {
      const specs: CleanOwnerOptionSpec[] = sanitized.map((text) => ({
        text,
        control_effect: isStopDecisionOption(text)
          ? 'stop_and_wait'
          : esc.kind === 'business_tradeoff'
            ? 'business_choice'
            : 'approve_once',
      }))
      return {
        question: alignOwnerQuestion(esc.question.trim(), sanitized),
        options: sanitized,
        optionSpecs: specs,
        whyOwnerNeeded: esc.why_owner_needed.trim(),
        kind:
          esc.kind === 'authorization_or_budget'
            ? 'budget'
            : esc.kind === 'business_tradeoff'
              ? 'preference'
              : 'clarification',
        actionCategory: `owner_${esc.kind}`,
      }
    }
  }

  const cleanSummary =
    input.operatorSummary?.trim() ||
    input.rationale?.trim().split('\n')[0]?.slice(0, 360) ||
    input.currentQuestion.trim()
  const missingAuth = (input.missingAuthority ?? []).map((item) => item.trim()).filter(Boolean)
  const cleanAlts = (input.alternatives ?? [])
    .map((item) => item.trim())
    .filter(isNewOwnerOptionText)

  const optionSpecs: CleanOwnerOptionSpec[] = []
  for (const alt of cleanAlts) {
    if (!optionSpecs.some((entry) => entry.text === alt)) {
      optionSpecs.push({
        text: alt.slice(0, 480),
        control_effect: isStopDecisionOption(alt) ? 'stop_and_wait' : 'business_choice',
      })
    }
    if (optionSpecs.length >= 2) break
  }
  if (optionSpecs.length === 0) {
    optionSpecs.push({
      text:
        missingAuth.length > 0
          ? '已补充所需授权或配置，允许继续执行'
          : '确认已按业务目标完成处置，允许继续执行',
      control_effect: 'approve_once',
    })
  }
  if (!optionSpecs.some((opt) => opt.control_effect === 'stop_and_wait')) {
    optionSpecs.push({
      text: '取消并停止当前任务（拒绝本次变更）',
      control_effect: 'stop_and_wait',
    })
  }

  const finalSpecs = optionSpecs.slice(0, 4)
  const whyOwnerNeeded =
    missingAuth[0] ??
    input.operatorSummary?.trim() ??
    '存在需项目所有者明确授权、补充凭据或拍板的业务取舍。'
  const category =
    input.currentActionCategory === 'supervisor_recovery'
      ? missingAuth.length > 0
        ? 'owner_authorization_or_budget'
        : 'owner_decision'
      : input.currentActionCategory

  return {
    question: alignOwnerQuestion(
      cleanSummary.slice(0, 4000),
      finalSpecs.map((s) => s.text),
    ),
    options: finalSpecs.map((entry) => entry.text),
    optionSpecs: finalSpecs,
    whyOwnerNeeded: whyOwnerNeeded.slice(0, 1000),
    kind: missingAuth.length > 0 ? 'budget' : 'clarification',
    actionCategory: category,
  }
}

export function inferInitialFaultClass(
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

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function readSupervisionState(handoff: unknown): SupervisionHandoffState {
  const obj = asObjectRecord(handoff)
  const raw = asObjectRecord(obj?.supervision)
  if (raw === null) return {}
  const failover = readTianwenFailoverState(raw.failover)
  const humanReeval = readHumanReevalState(handoff)
  const rawHumanReeval = asObjectRecord(raw.human_reeval)
  const sqlEpochTag =
    rawHumanReeval !== null && typeof rawHumanReeval.sql_epoch_tag === 'string'
      ? rawHumanReeval.sql_epoch_tag
      : undefined
  const nonBusinessExit = readNonBusinessExitState(handoff)
  const rawScopeFollowup = asObjectRecord(raw.scope_followup)
  const rawSystemicIsolated = asObjectRecord(raw.systemic_isolated)
  const rawCooldown = asObjectRecord(raw.adaptive_cooldown)
  const rawDepWait = asObjectRecord(raw.dependency_wait)
  const rawDepLegacyGap = asObjectRecord(raw.dependency_wait_legacy_gap)
  const rawReplanFollowup = asObjectRecord(raw.replan_followup)
  return {
    ...(asObjectRecord(raw.active_rescue) !== null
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
    ...(asObjectRecord(raw.systemic_wait) !== null
      ? { systemic_wait: raw.systemic_wait as unknown as SystemicWaitMetadata }
      : {}),
    ...(rawSystemicIsolated !== null &&
    typeof rawSystemicIsolated.isolated_at === 'string' &&
    typeof rawSystemicIsolated.incident_id === 'string'
      ? {
          systemic_isolated: {
            isolated_at: rawSystemicIsolated.isolated_at,
            sql_epoch_tag:
              typeof rawSystemicIsolated.sql_epoch_tag === 'string' &&
              rawSystemicIsolated.sql_epoch_tag.trim().length > 0
                ? rawSystemicIsolated.sql_epoch_tag
                : null,
            incident_id: rawSystemicIsolated.incident_id,
          },
        }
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
            ...(Array.isArray(rawDepWait.overlapping_paths)
              ? {
                  overlapping_paths: rawDepWait.overlapping_paths.filter(
                    (v): v is string => typeof v === 'string',
                  ),
                }
              : {}),
            ...(typeof rawDepWait.created_at === 'string'
              ? { created_at: rawDepWait.created_at }
              : {}),
            ...(typeof rawDepWait.reobserved_at === 'string'
              ? { reobserved_at: rawDepWait.reobserved_at }
              : {}),
            ...(typeof rawDepWait.reobserve_count === 'number'
              ? { reobserve_count: rawDepWait.reobserve_count }
              : {}),
            ...(typeof rawDepWait.holder_control_generation === 'number'
              ? { holder_control_generation: rawDepWait.holder_control_generation }
              : {}),
            ...(typeof rawDepWait.holder_status === 'string'
              ? { holder_status: rawDepWait.holder_status }
              : {}),
            ...(typeof rawDepWait.holder_liveness_state === 'string'
              ? { holder_liveness_state: rawDepWait.holder_liveness_state }
              : {}),
            ...('holder_anomaly' in rawDepWait &&
            (rawDepWait.holder_anomaly === null || typeof rawDepWait.holder_anomaly === 'string')
              ? { holder_anomaly: rawDepWait.holder_anomaly }
              : {}),
            ...(typeof rawDepWait.reconstructed_from_legacy_timeout === 'boolean'
              ? {
                  reconstructed_from_legacy_timeout: rawDepWait.reconstructed_from_legacy_timeout,
                }
              : {}),
          },
        }
      : {}),
    ...(rawDepLegacyGap !== null &&
    typeof rawDepLegacyGap.detected_at === 'string' &&
    typeof rawDepLegacyGap.missing_evidence === 'string'
      ? {
          dependency_wait_legacy_gap: {
            detected_at: rawDepLegacyGap.detected_at,
            missing_evidence: rawDepLegacyGap.missing_evidence,
            owner: 'human_operator' as const,
            next_trigger: String(
              rawDepLegacyGap.next_trigger ??
                'explicit_ticket_resume_or_cancel_after_verifying_dependency',
            ),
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

export interface SupervisionHandoffPatch {
  readonly clearInfraBackoff?: boolean
  readonly clearSystemicWait?: boolean
  readonly activeRescue?: ActiveRescueSnapshot
  readonly clearActiveRescue?: boolean
  readonly rescueHistory?: readonly RescueHistoryEntry[]
  readonly deterministicFingerprints?: readonly string[]
  readonly systemicWait?: SystemicWaitMetadata
  readonly systemicIsolated?: {
    readonly isolated_at: string
    readonly sql_epoch_tag: string | null
    readonly incident_id: string
  }
  readonly failover?: TianwenFailoverState
  readonly clearFailover?: boolean
  readonly supervisorGuidance?: Record<string, unknown>
  readonly diagnosticProfileOverride?: string
  readonly humanReeval?: HumanEscalationReevalState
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
  readonly clearActiveWriter?: boolean
  readonly elevatedReviewSnapshot?: Record<string, unknown>
  readonly clearRepeatedFailure?: boolean
}

export function mergeSupervisionHandoffJson(
  currentHandoff: unknown,
  patch: SupervisionHandoffPatch,
): string {
  const base: Record<string, unknown> = { ...(asObjectRecord(currentHandoff) ?? {}) }
  if (
    patch.clearRepeatedFailure === true ||
    patch.activeRescue !== undefined ||
    patch.nonBusinessExit !== undefined
  ) {
    delete base.repeated_failure
  }
  if (patch.clearInfraBackoff === true) {
    delete base.infra_backoff
  }
  if (patch.clearHeadDrift === true) {
    delete base.head_drift_rejection
  }
  if (patch.clearExecuteCheckpoint === true) {
    delete base.execute_checkpoint
    delete base.active_writer
  } else if (patch.clearActiveWriter === true) {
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
  const sup: Record<string, unknown> = { ...(asObjectRecord(base.supervision) ?? {}) }
  if (patch.clearSystemicWait === true) delete sup.systemic_wait
  if (patch.clearActiveRescue === true) delete sup.active_rescue
  if (patch.clearFailover === true) delete sup.failover
  if (patch.clearFailover === true || patch.clearInfraBackoff === true) {
    delete sup.systemic_isolated
  }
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
  if (patch.systemicIsolated !== undefined) sup.systemic_isolated = patch.systemicIsolated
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
