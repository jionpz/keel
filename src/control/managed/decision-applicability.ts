/**
 * 纯项目决定适用性与冲突求值模块：无运行时或协议循环依赖，供决策接纳器、策略归因与检索共用。
 */

import type {
  DecisionRequest,
  DelegationPolicyVersion,
  ProjectDecision,
} from '../../generated/managed.js'
import { evaluateRedline } from '../../shared/redline-policy.js'

export type DecisionOptionControlEffect = 'business_choice' | 'approve_once' | 'stop_and_wait'

export type DecisionOptionActionKind = NonNullable<
  NonNullable<DecisionRequest['options'][number]>['action_kind']
>

export interface DecisionOptionLike {
  readonly text: string
  readonly control_effect?: DecisionOptionControlEffect | undefined
  readonly action_kind?: DecisionOptionActionKind | undefined
  readonly action_payload?: Record<string, unknown> | undefined
}

const LEGACY_STOP_OPTION_PATTERNS: readonly RegExp[] = [
  /^停止(?:$|并等待|并取消|并隔离|并保留|当前(?:工单|任务)|执行|工单|任务|[，,:：])/,
  /^取消(?:$|并停止|当前(?:任务|工单)|任务|工单)/,
  /^拒绝并(?:取消|关闭|停止)/,
  /^放弃并(?:停止|取消)/,
  /^终止(?:$|当前(?:任务|工单)|任务|工单|执行)/,
  /^(?:isolate_cancel|terminate_failed)\s*[:：]/i,
  /^(?:stop(?:\s+and\s+(?:wait|cancel)|\s+(?:task|ticket|execution))?|cancel(?:\s+(?:task|ticket|execution))?|reject(?:\s+and\s+(?:cancel|stop))?)(?:$|[.,:!(\s])/i,
]

/** 仅匹配明确的任务级停止/取消控制标签；避免误伤“停止支持旧格式/取消默认勾选/放弃旧接口”等业务选择。 */
export function isStopDecisionOption(text: string): boolean {
  const normalized = text.trim()
  if (normalized === '停止并等待人工处理' || normalized.startsWith('停止并等待人工处理（')) {
    return true
  }
  return LEGACY_STOP_OPTION_PATTERNS.some((pattern) => pattern.test(normalized))
}

function isContinueDecisionOption(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  if (/^(不|拒绝|deny|refuse|decline|no\b)/.test(normalized)) return false
  if (/^(?:rework|reverify)\s*[:：]/i.test(normalized)) return true
  return (
    normalized.includes('批准') ||
    normalized.includes('允许') ||
    normalized.includes('继续') ||
    normalized.includes('approve') ||
    normalized.includes('allow') ||
    normalized.includes('proceed')
  )
}

/** 解析决策选项实际生效的控制语义：显式 control_effect 优先，缺省时按保守停机文本规则回退。 */
export function effectiveOptionControlEffect(
  option: DecisionOptionLike,
): DecisionOptionControlEffect {
  if (option.control_effect !== undefined) return option.control_effect
  return isStopDecisionOption(option.text) ? 'stop_and_wait' : 'business_choice'
}

/** 结合受控绑定的 `control_effect`（优先）与历史兼容回退，精确区分任务控制与普通业务选项。 */
export function optionContinues(option: DecisionOptionLike | string, mustStop: boolean): boolean {
  const text = typeof option === 'string' ? option : option.text
  const effect = typeof option === 'string' ? undefined : option.control_effect
  if (effect === 'stop_and_wait') return false
  if (effect === 'approve_once') return true
  if (effect === 'business_choice') {
    return !mustStop
  }
  if (isStopDecisionOption(text)) return false
  return mustStop ? isContinueDecisionOption(text) : true
}

/** 兼容入口：当仅有选项文本而无受控元数据时判定是否继续执行。 */
export function decisionContinues(text: string, mustStop: boolean): boolean {
  return optionContinues(text, mustStop)
}

function parseTimestampMs(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function isDecisionRecordActiveAt(
  validFrom: string,
  validUntil: string | undefined,
  revokedAt: string | undefined,
  supersededBy: string | undefined,
  now: number,
): boolean {
  const from = parseTimestampMs(validFrom)
  if (from === null || from > now || revokedAt !== undefined || supersededBy !== undefined)
    return false
  if (validUntil === undefined) return true
  const until = parseTimestampMs(validUntil)
  return until !== null && now < until
}

export function isDelegationPolicyActiveAt(
  policy: DelegationPolicyVersion,
  projectId: string,
  now: number,
): boolean {
  return (
    Number.isFinite(now) &&
    policy.project_id === projectId &&
    policy.approved_by_owner.trim() !== '' &&
    isDecisionRecordActiveAt(
      policy.valid_from,
      policy.valid_until,
      policy.revoked_at,
      policy.superseded_by,
      now,
    )
  )
}

export function decisionFieldMatches(values: readonly string[], value: string): boolean {
  return values.includes('*') || values.includes(value)
}

function validResourceSelector(selector: string): boolean {
  if (selector === '*') return true
  if (!selector.includes('*')) return selector.length > 0
  return selector.length > 1 && selector.endsWith('*') && !selector.slice(0, -1).includes('*')
}

function selectorMatchesResource(selector: string, resource: string): boolean {
  if (!validResourceSelector(selector)) return false
  if (selector === '*') return true
  return selector.endsWith('*') ? resource.startsWith(selector.slice(0, -1)) : resource === selector
}

export function decisionResourcesMatch(
  selectors: readonly string[],
  resources: readonly string[],
): boolean {
  return (
    resources.length > 0 &&
    resources.every((resource) =>
      selectors.some((selector) => selectorMatchesResource(selector, resource)),
    )
  )
}

export function decisionScopeCovers(decision: ProjectDecision, request: DecisionRequest): boolean {
  return (
    decision.project_id === request.project_id &&
    decisionFieldMatches(decision.scope.decision_kinds, request.kind) &&
    decisionFieldMatches(decision.scope.actions, request.action_category) &&
    decisionFieldMatches(decision.scope.environments, request.impact.environment) &&
    decisionFieldMatches(decision.scope.reversibilities, request.impact.reversibility) &&
    decisionResourcesMatch(decision.scope.resource_selectors, request.impact.affected_resources)
  )
}

export function decisionScopeMatchesRequest(
  decision: ProjectDecision,
  request: DecisionRequest,
): boolean {
  return decision.decision_key === request.decision_key && decisionScopeCovers(decision, request)
}

export type ResolvedDecisionOption =
  | {
      readonly kind: 'matched'
      readonly option: DecisionRequest['options'][number]
      readonly polarity: 'select' | 'exclude'
    }
  | { readonly kind: 'drifted'; readonly decisionId: string }

export function resolveProjectDecisionOption(
  decision: ProjectDecision,
  request: DecisionRequest,
): ResolvedDecisionOption {
  const decisionOption = decision.options.find(
    (option) => option.id === decision.selected_option_id,
  )
  if (decisionOption === undefined) return { kind: 'drifted', decisionId: decision.id }
  const byId = request.options.find((option) => option.id === decision.selected_option_id)
  const polarity = decision.scope.polarity ?? 'select'
  if (byId !== undefined && byId.text === decisionOption.text) {
    return { kind: 'matched', option: byId, polarity }
  }
  const byUniqueText = request.options.filter((option) => option.text === decisionOption.text)
  if (byUniqueText.length === 1 && byUniqueText[0] !== undefined) {
    return { kind: 'matched', option: byUniqueText[0], polarity }
  }
  return { kind: 'drifted', decisionId: decision.id }
}

export interface ApplicableProjectDecisionResult {
  readonly status: 'none' | 'constrained' | 'unique_select' | 'conflict' | 'drifted'
  readonly matchingDecisions: readonly ProjectDecision[]
  readonly selectedOptionId?: string
  readonly selectedOptionText?: string
  readonly selectedDecisions: readonly ProjectDecision[]
  readonly excludeDecisions: readonly ProjectDecision[]
  readonly excludedOptionIds: readonly string[]
  readonly conflictingDecisionIds: readonly string[]
  readonly driftedDecisionIds: readonly string[]
  readonly reason: string
}

/** 从完整项目决定集合中求值对当前请求有效且作用域精确匹配的 `owner_confirmed` 决定。 */
export function evaluateApplicableProjectDecisions(
  request: DecisionRequest,
  decisions: readonly ProjectDecision[],
  nowMs: number,
): ApplicableProjectDecisionResult {
  const matching = decisions.filter(
    (decision) =>
      decision.source_type === 'owner_confirmed' &&
      isDecisionRecordActiveAt(
        decision.valid_from,
        decision.valid_until,
        decision.revoked_at,
        decision.superseded_by,
        nowMs,
      ) &&
      decisionScopeMatchesRequest(decision, request),
  )
  if (matching.length === 0) {
    return {
      status: 'none',
      matchingDecisions: [],
      selectedDecisions: [],
      excludeDecisions: [],
      excludedOptionIds: [],
      conflictingDecisionIds: [],
      driftedDecisionIds: [],
      reason: '没有匹配当前请求的有效项目决定',
    }
  }

  const driftedDecisionIds: string[] = []
  const selectGroups = new Map<
    string,
    { readonly option: DecisionRequest['options'][number]; readonly decisions: ProjectDecision[] }
  >()
  const excludedMap = new Map<string, ProjectDecision[]>()
  const excludeDecisions: ProjectDecision[] = []

  for (const decision of matching) {
    const resolved = resolveProjectDecisionOption(decision, request)
    if (resolved.kind === 'drifted') {
      driftedDecisionIds.push(resolved.decisionId)
      continue
    }
    if (resolved.polarity === 'select') {
      const existing = selectGroups.get(resolved.option.id)
      if (existing === undefined) {
        selectGroups.set(resolved.option.id, { option: resolved.option, decisions: [decision] })
      } else {
        existing.decisions.push(decision)
      }
    } else {
      excludeDecisions.push(decision)
      const list = excludedMap.get(resolved.option.id) ?? []
      list.push(decision)
      excludedMap.set(resolved.option.id, list)
    }
  }

  const excludedOptionIds = [...excludedMap.keys()]
  if (driftedDecisionIds.length > 0) {
    return {
      status: 'drifted',
      matchingDecisions: matching,
      selectedDecisions: [],
      excludeDecisions,
      excludedOptionIds,
      conflictingDecisionIds: [],
      driftedDecisionIds,
      reason: '同一 decision_key 的有效项目决定选项文案发生漂移或无法唯一映射到当前选项',
    }
  }

  if (selectGroups.size > 1) {
    const allSelectIds = [...selectGroups.values()].flatMap((group) =>
      group.decisions.map((item) => item.id),
    )
    return {
      status: 'conflict',
      matchingDecisions: matching,
      selectedDecisions: [],
      excludeDecisions,
      excludedOptionIds,
      conflictingDecisionIds: [...new Set(allSelectIds)],
      driftedDecisionIds: [],
      reason: '同一 decision_key 存在多个仍有效但答案冲突的项目决定',
    }
  }

  if (selectGroups.size === 1) {
    const onlyGroup = [...selectGroups.values()][0]
    if (onlyGroup !== undefined) {
      const excludedSameOption = excludedMap.get(onlyGroup.option.id)
      if (excludedSameOption !== undefined && excludedSameOption.length > 0) {
        return {
          status: 'conflict',
          matchingDecisions: matching,
          selectedDecisions: [],
          excludeDecisions,
          excludedOptionIds,
          conflictingDecisionIds: [
            ...new Set([
              ...onlyGroup.decisions.map((item) => item.id),
              ...excludedSameOption.map((item) => item.id),
            ]),
          ],
          driftedDecisionIds: [],
          reason: '同一 decision_key 同时存在选择与排除同一选项的有效项目决定',
        }
      }
      const surviving = request.options.filter((option) => !excludedMap.has(option.id))
      if (surviving.length === 0) {
        return {
          status: 'conflict',
          matchingDecisions: matching,
          selectedDecisions: [],
          excludeDecisions,
          excludedOptionIds,
          conflictingDecisionIds: [...new Set(matching.map((item) => item.id))],
          driftedDecisionIds: [],
          reason: '同一 decision_key 的排除决定已排除全部可用选项',
        }
      }
      return {
        status: 'unique_select',
        matchingDecisions: matching,
        selectedOptionId: onlyGroup.option.id,
        selectedOptionText: onlyGroup.option.text,
        selectedDecisions: onlyGroup.decisions,
        excludeDecisions,
        excludedOptionIds,
        conflictingDecisionIds: [],
        driftedDecisionIds: [],
        reason: '仍有效且作用域匹配的项目明确决定唯一指定当前选项',
      }
    }
  }

  const surviving = request.options.filter((option) => !excludedMap.has(option.id))
  if (surviving.length === 0) {
    return {
      status: 'conflict',
      matchingDecisions: matching,
      selectedDecisions: [],
      excludeDecisions,
      excludedOptionIds,
      conflictingDecisionIds: [...new Set(excludeDecisions.map((item) => item.id))],
      driftedDecisionIds: [],
      reason: '同一 decision_key 的排除决定已排除全部可用选项',
    }
  }
  const survivingBusiness = surviving.filter(
    (option) => effectiveOptionControlEffect(option) === 'business_choice',
  )
  if (request.kind !== 'approval') {
    if (survivingBusiness.length === 0) {
      return {
        status: 'conflict',
        matchingDecisions: matching,
        selectedDecisions: [],
        excludeDecisions,
        excludedOptionIds,
        conflictingDecisionIds: [...new Set(excludeDecisions.map((item) => item.id))],
        driftedDecisionIds: [],
        reason: '同一 decision_key 的排除决定已排除全部可用业务选项',
      }
    }
    const [onlyBusiness] = survivingBusiness
    if (survivingBusiness.length === 1 && onlyBusiness !== undefined) {
      return {
        status: 'unique_select',
        matchingDecisions: matching,
        selectedOptionId: onlyBusiness.id,
        selectedOptionText: onlyBusiness.text,
        selectedDecisions: excludeDecisions,
        excludeDecisions,
        excludedOptionIds,
        conflictingDecisionIds: [],
        driftedDecisionIds: [],
        reason: '仍有效且作用域匹配的排除决定在排除其余业务选项后唯一确定当前选项',
      }
    }
  }

  return {
    status: 'constrained',
    matchingDecisions: matching,
    selectedDecisions: [],
    excludeDecisions,
    excludedOptionIds,
    conflictingDecisionIds: [],
    driftedDecisionIds: [],
    reason: '同一 decision_key 存在有效的排除型项目决定约束',
  }
}

export interface PromotionEligibilityResult {
  readonly promotable: boolean
  readonly reason: string | null
}

/** 校验请求是否允许提升为长期同范围项目决定（一次性审批、红线/保护路径与扩圈硬阻断）。 */
export function evaluateRequestPromotionEligibility(input: {
  readonly kind: DecisionRequest['kind']
  readonly decisionKey?: string | null | undefined
  readonly actionCategory?: string | null | undefined
  readonly constraints?: readonly string[] | null | undefined
  readonly affectedResources?: readonly string[] | null | undefined
  readonly mustStop?: boolean
  readonly protectedPaths?: readonly string[] | null
}): PromotionEligibilityResult {
  if (input.mustStop === true) {
    return {
      promotable: false,
      reason: '当前请求处于必须人工停机确认门禁，仅限本次批准或停止',
    }
  }
  if (input.kind === 'approval') {
    return {
      promotable: false,
      reason: '审批类请求仅限单次授权，不能转为长期项目决定',
    }
  }
  const cat = (input.actionCategory ?? '').trim().toLowerCase()
  const key = (input.decisionKey ?? '').trim().toLowerCase()
  const constraints = input.constraints ?? []
  const affectedResources = input.affectedResources ?? []
  if (
    cat === 'check_reobservation' ||
    cat === 'supervisor_recovery' ||
    cat.startsWith('merge_pr.')
  ) {
    return {
      promotable: false,
      reason: 'PR 合并、检查重观测与监督恢复操作不能转为长期项目决定',
    }
  }
  const isScopeExpansion =
    constraints.some((item) => item.startsWith('scope_expansion:')) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(cat) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(key)
  if (
    isScopeExpansion ||
    cat.includes('redline') ||
    cat.includes('owner_only') ||
    cat.includes('must_stop') ||
    key.includes('redline') ||
    key.includes('owner_only') ||
    key.includes('must_stop')
  ) {
    return {
      promotable: false,
      reason: '受保护红线或扩圈操作不能转为长期项目决定',
    }
  }
  if (affectedResources.length === 0) {
    return {
      promotable: false,
      reason: '缺少明确受影响资源，不能生成同范围项目决定',
    }
  }
  const redline = evaluateRedline({
    changedFiles: affectedResources,
    protectedPaths: input.protectedPaths,
    maxAutoMergeFiles: 0,
  })
  if (redline.triggered) {
    return {
      promotable: false,
      reason: '受影响资源命中仓库受保护路径红线，不能转为长期项目决定',
    }
  }
  return { promotable: true, reason: null }
}

/** 校验单个选项是否允许转为长期项目规则（一次性批准与终止/停止任务控制项不可提升）。 */
export function evaluateOptionPromotionEligibility(
  option: DecisionOptionLike,
  mustStop = false,
): PromotionEligibilityResult {
  if (
    effectiveOptionControlEffect(option) !== 'business_choice' ||
    !optionContinues(option, mustStop)
  ) {
    return {
      promotable: false,
      reason: '一次性批准或终止/停止任务选项不能转为长期项目规则',
    }
  }
  return { promotable: true, reason: null }
}

export type OwnerRecommendationSource = 'tianwen_proposal' | 'request_suggested'

export interface ValidatedOptionRecommendation {
  readonly option_id: string
  readonly option_text: string
  readonly source: OwnerRecommendationSource
  readonly rationale: string | null
}

function nonEmptyRecText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * 校验单条决策请求/提案的推荐选项：
 * - 旧版内部监督菜单被清洗后，绝不保留原菜单 option ID；
 * - 提案 `input_digest` 与当前请求不匹配或 `recommendation` 为 `reject`/`defer` 时，不视为采纳建议；
 * - 推荐 ID 不在当前有效选项集合中时返回 `null`，严禁回退 `options[0]`。
 */
export function resolveValidatedRecommendedOption(input: {
  readonly sanitizedLegacy: boolean
  readonly options: ReadonlyArray<{
    readonly id: string
    readonly text?: string
    readonly label?: string
  }>
  readonly requestInputDigest?: string | null | undefined
  readonly requestSuggestedOptionId?: string | null | undefined
  readonly proposalRecommendation?: string | null | undefined
  readonly proposalOptionId?: string | null | undefined
  readonly proposalRationale?: string | null | undefined
  readonly proposalInputDigest?: string | null | undefined
  readonly fallbackSummary?: string | null | undefined
}): ValidatedOptionRecommendation | null {
  if (input.sanitizedLegacy) return null

  const digestMismatch =
    typeof input.proposalInputDigest === 'string' &&
    input.proposalInputDigest.trim() !== '' &&
    typeof input.requestInputDigest === 'string' &&
    input.requestInputDigest.trim() !== '' &&
    input.proposalInputDigest !== input.requestInputDigest

  const proposalRec = nonEmptyRecText(input.proposalRecommendation)
  const proposalIsBlocking =
    !digestMismatch && (proposalRec === 'reject' || proposalRec === 'defer')
  if (proposalIsBlocking) return null

  const proposalAllowsSelection =
    !digestMismatch &&
    (proposalRec === null || proposalRec === 'answer' || proposalRec === 'approve')

  const candidates: Array<{
    readonly id: string | null
    readonly source: OwnerRecommendationSource
  }> = []
  if (proposalAllowsSelection) {
    candidates.push({ id: nonEmptyRecText(input.proposalOptionId), source: 'tianwen_proposal' })
  }
  candidates.push({
    id: nonEmptyRecText(input.requestSuggestedOptionId),
    source: 'request_suggested',
  })

  for (const candidate of candidates) {
    if (candidate.id === null) continue
    const matched = input.options.find((opt) => opt.id === candidate.id)
    if (matched === undefined) continue
    const text = nonEmptyRecText(matched.text) ?? nonEmptyRecText(matched.label) ?? matched.id
    return {
      option_id: matched.id,
      option_text: text,
      source: candidate.source,
      rationale:
        candidate.source === 'tianwen_proposal' && !digestMismatch
          ? (nonEmptyRecText(input.proposalRationale) ?? nonEmptyRecText(input.fallbackSummary))
          : null,
    }
  }
  return null
}
