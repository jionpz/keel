/**
 * 天问监督器 handoff 结构、可审批恢复选项与纯分类辅助模块（#393）。
 *
 * 严格保持 100% 纯模块（零 Node I/O、零数据库读取、零隐式时钟或随机数），
 * 仅依赖纯 policy / contracts / generated 类型，防止任何循环依赖。
 */

import { objectRecord as asObjectRecord } from '../../shared/json-record.js'
import type {
  AdaptiveFaultClass,
  AdaptiveRescueAction,
  AdaptiveRescueHistoryEntry,
  ProgressEvidenceSnapshot,
} from './adaptive-rescue-policy.js'
import { isStopDecisionOption, optionContinues } from './decision-applicability.js'
import {
  type HumanEscalationReevalState,
  type NonBusinessExitMetadata,
  readHumanReevalState,
  readNonBusinessExitState,
} from './escalation-policy.js'
import type { LivenessAnomalyKind } from './liveness-policy.js'
import { readTianwenFailoverState, type TianwenFailoverState } from './tianwen-failover-policy.js'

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
  }
  readonly replan_followup?: {
    readonly child_workflow_id: string
    readonly parent_workflow_id: string
    readonly strategy_fingerprint: string
    readonly node_keys: readonly string[]
    readonly outcome?: string
  }
  readonly lease_expiry?: {
    readonly streak: number
    readonly last_expired_at: string
    readonly original_error: string | null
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
  readonly action_kind?: import('./decision-applicability.js').DecisionOptionActionKind
  readonly action_payload?: Record<string, unknown>
}

export interface CleanOwnerEscalationSpec {
  readonly question: string
  readonly options: readonly string[]
  readonly optionSpecs: readonly CleanOwnerOptionSpec[]
  readonly whyOwnerNeeded: string
  readonly kind: 'clarification' | 'preference' | 'recovery' | 'budget'
  readonly actionCategory: string
}

const INTERNAL_SUPERVISORY_ACTION_LABELS: readonly {
  readonly action: SupervisoryOptionAction
  readonly pattern: RegExp
  readonly label: string
}[] = [
  { action: 'reobserve_checks', pattern: /\breobserve_checks\b/i, label: 'reobserve_checks' },
  { action: 'reverify', pattern: /\breverify\b/i, label: 'reverify' },
  { action: 'rework', pattern: /\brework\b/i, label: 'rework' },
  { action: 'adopt_commit', pattern: /\badopt_commit\b/i, label: 'adopt_commit' },
  {
    action: 'reset_worktree',
    pattern: /\breset_worktree\b|重置(?:当前)?工作(?:树|区)/i,
    label: 'reset_worktree',
  },
  { action: 'expand_scope', pattern: /\bexpand_scope\b/i, label: 'expand_scope' },
  {
    action: 'switch_diagnostic_profile',
    pattern: /\bswitch_diagnostic_profile\b/i,
    label: 'switch_diagnostic_profile',
  },
  {
    action: 'targeted_investigate',
    pattern: /\btargeted_investigate\b/i,
    label: 'targeted_investigate',
  },
  {
    action: 'cooldown_reschedule',
    pattern: /\bcooldown_reschedule\b/i,
    label: 'cooldown_reschedule',
  },
  {
    action: 'coordinate_dependency',
    pattern: /\bcoordinate_dependency\b/i,
    label: 'coordinate_dependency',
  },
  { action: 'revise_plan_split', pattern: /\brevise_plan_split\b/i, label: 'revise_plan_split' },
  { action: 'isolate_cancel', pattern: /\bisolate_cancel\b/i, label: 'isolate_cancel' },
  { action: 'terminate_failed', pattern: /\bterminate_failed\b/i, label: 'terminate_failed' },
  { action: 'escalate_human', pattern: /\bescalate_human\b/i, label: 'escalate_human' },
]

const LEGACY_OPTION_ID_REF_REGEX = /\s*[（(]option-\d+[）)]/gi

/** 模型建议不授予恢复权限，问题与摘要不能指向本次所有者菜单没有的按钮。 */
export function alignOwnerQuestion(question: string, options: readonly string[]): string {
  const missingActions = INTERNAL_SUPERVISORY_ACTION_LABELS.filter(
    (entry) => entry.pattern.test(question) && !options.some((text) => entry.pattern.test(text)),
  )
  const hasOptionRefMismatch = LEGACY_OPTION_ID_REF_REGEX.test(question)
  LEGACY_OPTION_ID_REF_REGEX.lastIndex = 0
  if (missingActions.length === 0 && !hasOptionRefMismatch) return question

  const strippedSentences = question
    .split(/(?<=[。！？；])|\n/)
    .map((s) => s.replace(LEGACY_OPTION_ID_REF_REGEX, '').trim())
    .filter((s) => s !== '' && !missingActions.some((entry) => entry.pattern.test(s)))
  const context = strippedSentences.join(' ').trim()

  const hasMissingReset = missingActions.some((entry) => entry.action === 'reset_worktree')
  const otherMissingLabels = missingActions
    .filter((entry) => entry.action !== 'reset_worktree')
    .map((entry) => entry.label)

  const notices: string[] = []
  if (hasMissingReset) {
    notices.push('本轮没有“备份并重置工作区”这个选项，不会执行重置。')
  }
  if (otherMissingLabels.length > 0) {
    notices.push(
      `本轮未提供内部恢复动作（${otherMissingLabels.join(' / ')}）的可执行选项，不会自动执行。`,
    )
  }
  if (notices.length > 0) {
    notices.push('请选择下面实际可用的处理方式。')
  }
  return [context, notices.join('')].filter(Boolean).join(' ')
}

/**
 * 将存量未 supersede 的 14 项 `SUPERVISORY_OPTIONS` 清洗投影为面向所有者的选项，
 * 同时保留与数据库底层选项控制语义（继续 vs 停止）精确一致的真实 `option.id`，
 * 避免展示层重编 `option-2` 命中 DB 中 `reverify` 导致“点击取消反而继续”的语义反转。
 */
export function projectLegacySupervisoryOwnerOptions(
  dbOptions: readonly { readonly id: string; readonly text?: string; readonly label?: string }[],
  cleanSpec: CleanOwnerEscalationSpec,
): {
  id: string
  text: string
  control_effect: CleanOwnerOptionSpec['control_effect']
}[] {
  const usedIds = new Set<string>()
  const textOfOption = (opt: { readonly text?: string; readonly label?: string }): string =>
    (opt.text ?? opt.label ?? '').trim()
  const pickStopId = (): string => {
    const preferred =
      dbOptions.find(
        (opt) => !usedIds.has(opt.id) && textOfOption(opt).startsWith('isolate_cancel:'),
      ) ??
      dbOptions.find(
        (opt) => !usedIds.has(opt.id) && textOfOption(opt).startsWith('terminate_failed:'),
      ) ??
      dbOptions.find((opt) => !usedIds.has(opt.id) && isStopDecisionOption(textOfOption(opt)))
    if (preferred !== undefined) {
      usedIds.add(preferred.id)
      return preferred.id
    }
    const fallback = dbOptions.find((opt) => !usedIds.has(opt.id))
    const id = fallback?.id ?? 'option-12'
    usedIds.add(id)
    return id
  }
  const pickContinueId = (): string => {
    const isNonStopOption = (opt: {
      readonly id: string
      readonly text?: string
      readonly label?: string
    }) => {
      const txt = textOfOption(opt)
      return (
        !usedIds.has(opt.id) &&
        !txt.startsWith('isolate_cancel:') &&
        !txt.startsWith('terminate_failed:') &&
        !isStopDecisionOption(txt)
      )
    }
    // 优先选择 rework:（绝不选 expand_scope:，避免触发扩圈路径解析误拒），
    // 且 rework: 在 mustStop=true 与 mustStop=false 下双向均判定继续。
    const preferred =
      dbOptions.find((opt) => isNonStopOption(opt) && textOfOption(opt).startsWith('rework:')) ??
      dbOptions.find(
        (opt) =>
          isNonStopOption(opt) &&
          !textOfOption(opt).startsWith('expand_scope:') &&
          optionContinues({ text: textOfOption(opt) }, true),
      ) ??
      dbOptions.find(
        (opt) => isNonStopOption(opt) && !textOfOption(opt).startsWith('expand_scope:'),
      ) ??
      dbOptions.find(isNonStopOption)
    if (preferred !== undefined) {
      usedIds.add(preferred.id)
      return preferred.id
    }
    const fallback = dbOptions.find((opt) => !usedIds.has(opt.id))
    const id = fallback?.id ?? 'option-1'
    usedIds.add(id)
    return id
  }

  return cleanSpec.optionSpecs.map((spec) => ({
    id: spec.control_effect === 'stop_and_wait' ? pickStopId() : pickContinueId(),
    text: spec.text,
    control_effect: spec.control_effect,
    ...(spec.action_kind === undefined ? {} : { action_kind: spec.action_kind }),
    ...(spec.action_payload === undefined ? {} : { action_payload: spec.action_payload }),
  }))
}

function inferOwnerOptionActionKind(
  text: string,
  isStop: boolean,
): import('./decision-applicability.js').DecisionOptionActionKind | undefined {
  if (isStop) return 'stop_and_wait'
  const lower = text.trim().toLowerCase()
  if (/reobserve_checks|重新观测|重观测/.test(lower)) return 'reobserve_checks'
  if (/adopt_commit|采纳已提交/.test(lower)) return 'adopt_commit'
  if (/reset_worktree|重置工作区|重置并重跑/.test(lower)) return 'reset_worktree'
  if (/reverify|重新验证|重验/.test(lower)) return 'reverify'
  if (/rework|返工修复|回到\s*execute/.test(lower)) return 'rework_execute'
  if (/reconcile_pr|对账\s*pr|核对远端\s*pr/.test(lower)) return 'reconcile_pr'
  if (/expand_scope|扩圈|扩展.*scope/.test(lower)) return 'expand_scope'
  if (/switch_diagnostic_profile|切换诊断模型|切换模型/.test(lower))
    return 'switch_diagnostic_profile'
  if (/wait_merge_queue|等待合并队列|继续排队/.test(lower)) return 'wait_merge_queue'
  if (/extend_attempts|增加尝试|放宽尝试|扩充尝试/.test(lower)) return 'extend_attempts'
  return undefined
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
      const specs: CleanOwnerOptionSpec[] = sanitized.map((text) => {
        const isStop = isStopDecisionOption(text)
        const inferredActionKind = inferOwnerOptionActionKind(text, isStop)
        return {
          text,
          control_effect: isStop
            ? 'stop_and_wait'
            : esc.kind === 'business_tradeoff'
              ? 'business_choice'
              : 'approve_once',
          ...(inferredActionKind === undefined ? {} : { action_kind: inferredActionKind }),
        }
      })
      if (!specs.some((s) => s.control_effect !== 'stop_and_wait')) {
        specs.unshift({
          text:
            esc.kind === 'authorization_or_budget'
              ? '已补充所需授权或预算，继续恢复执行'
              : '确认当前状态并继续执行',
          control_effect: 'approve_once',
          action_kind: 'resume_default',
        })
      }
      return {
        question: alignOwnerQuestion(
          esc.question.trim(),
          specs.map((s) => s.text),
        ),
        options: specs.map((s) => s.text),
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
      const isStop = isStopDecisionOption(alt)
      const inferredActionKind = inferOwnerOptionActionKind(alt, isStop)
      optionSpecs.push({
        text: alt.slice(0, 480),
        control_effect: isStop ? 'stop_and_wait' : 'business_choice',
        ...(inferredActionKind === undefined ? {} : { action_kind: inferredActionKind }),
      })
    }
    if (optionSpecs.length >= 2) break
  }
  if (!optionSpecs.some((opt) => opt.control_effect !== 'stop_and_wait')) {
    optionSpecs.unshift({
      text:
        missingAuth.length > 0
          ? '已补充所需授权或配置，允许继续执行'
          : '确认已按业务目标完成处置，允许继续执行',
      control_effect: 'approve_once',
      action_kind: 'resume_default',
    })
  }
  if (!optionSpecs.some((opt) => opt.control_effect === 'stop_and_wait')) {
    optionSpecs.push({
      text: '取消并停止当前任务（拒绝本次变更）',
      control_effect: 'stop_and_wait',
      action_kind: 'stop_and_wait',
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
  const rawCooldown = asObjectRecord(raw.adaptive_cooldown)
  const rawDepWait = asObjectRecord(raw.dependency_wait)
  const rawReplanFollowup = asObjectRecord(raw.replan_followup)
  const rawLeaseExpiry = asObjectRecord(raw.lease_expiry)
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
    ...(rawLeaseExpiry !== null && typeof rawLeaseExpiry.streak === 'number'
      ? {
          lease_expiry: {
            streak: Math.max(0, Math.trunc(rawLeaseExpiry.streak)),
            last_expired_at: String(rawLeaseExpiry.last_expired_at ?? ''),
            original_error:
              typeof rawLeaseExpiry.original_error === 'string'
                ? rawLeaseExpiry.original_error
                : null,
          },
        }
      : {}),
  }
}

export interface SupervisionHandoffPatch {
  readonly clearInfraBackoff?: boolean
  readonly activeRescue?: ActiveRescueSnapshot
  readonly clearActiveRescue?: boolean
  readonly rescueHistory?: readonly RescueHistoryEntry[]
  readonly deterministicFingerprints?: readonly string[]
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
  readonly leaseExpiry?: {
    readonly streak: number
    readonly last_expired_at: string
    readonly original_error: string | null
  }
  readonly clearLeaseExpiry?: boolean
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
  if (patch.clearActiveRescue === true) delete sup.active_rescue
  if (patch.clearFailover === true) delete sup.failover
  if (patch.clearHumanReeval === true) delete sup.human_reeval
  if (patch.clearNonBusinessExit === true) delete sup.non_business_exit
  if (patch.clearScopeFollowup === true) delete sup.scope_followup
  if (patch.clearAdaptiveCooldown === true) delete sup.adaptive_cooldown
  if (patch.clearDependencyWait === true) delete sup.dependency_wait
  if (
    patch.clearLeaseExpiry === true ||
    patch.activeRescue !== undefined ||
    patch.nonBusinessExit !== undefined
  ) {
    delete sup.lease_expiry
  }
  if (patch.activeRescue !== undefined) sup.active_rescue = patch.activeRescue
  if (patch.rescueHistory !== undefined) sup.rescue_history = patch.rescueHistory
  if (patch.deterministicFingerprints !== undefined) {
    sup.deterministic_fingerprints = patch.deterministicFingerprints
  }
  if (patch.failover !== undefined) sup.failover = patch.failover
  if (patch.humanReeval !== undefined) sup.human_reeval = patch.humanReeval
  if (patch.nonBusinessExit !== undefined) sup.non_business_exit = patch.nonBusinessExit
  if (patch.scopeFollowup !== undefined) sup.scope_followup = patch.scopeFollowup
  if (patch.adaptiveCooldown !== undefined) sup.adaptive_cooldown = patch.adaptiveCooldown
  if (patch.dependencyWait !== undefined) sup.dependency_wait = patch.dependencyWait
  if (patch.replanFollowup !== undefined) sup.replan_followup = patch.replanFollowup
  if (patch.leaseExpiry !== undefined) sup.lease_expiry = patch.leaseExpiry
  base.supervision = sup
  return JSON.stringify(base)
}
