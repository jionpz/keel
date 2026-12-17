import type { ManagedActionKind } from '../../contracts/managed.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { actionAuthorizationDigest } from './action-protocol.js'
import {
  decisionFieldMatches as fieldMatches,
  isDelegationPolicyActiveAt,
  decisionResourcesMatch as resourcesMatch,
} from './decision-applicability.js'

export interface ActionAuthorizationRequest {
  readonly project_id: string
  readonly action: ManagedActionKind
  readonly environment: 'local' | 'test' | 'staging' | 'production'
  readonly reversibility: 'reversible' | 'partially_reversible' | 'irreversible'
  readonly affected_resources: readonly string[]
  readonly project_required_checks?: readonly string[]
  /** 当前 outbox 已认领的尝试次数；用于校验 max_attempts 预算。 */
  readonly attempts?: number
  /** 由控制平面汇总的任务实际用量；用于校验 max_tokens / max_cost_usd。 */
  readonly usage?: {
    readonly tokens?: number | null
    readonly cost_usd?: number | null
  }
  /** 由控制平面核验通过的持久化证据标识，如 diff / verify / review / checks。 */
  readonly available_evidence?: readonly string[]
  readonly now: string
}

export type ActionAuthorization =
  | {
      readonly ok: true
      readonly kind: 'delegation_policy'
      readonly policy_id: string
      readonly policy_version: number
      readonly rule_id: string
      readonly digest: string
      readonly required_checks: readonly string[]
      readonly budget: Readonly<Record<string, number>>
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly restrictive: boolean
    }

const POLICY_STRICTNESS = { delegated: 0, owner_required: 1, deny: 2 } as const
const REVERSIBILITY_RANK = { reversible: 0, partially_reversible: 1, irreversible: 2 } as const

function timestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

type ActionPolicyScope = Pick<
  ActionAuthorizationRequest,
  'project_id' | 'action' | 'environment' | 'reversibility' | 'affected_resources' | 'now'
>
type MatchingRule = {
  readonly policy: DelegationPolicyVersion
  readonly rule: DelegationPolicyVersion['rules'][number]
}

function ruleMatches(
  rule: DelegationPolicyVersion['rules'][number],
  request: ActionPolicyScope,
  affectedResourceCount: number,
): boolean {
  const limits = rule.impact_limits
  return (
    fieldMatches(rule.decision_kinds, 'approval') &&
    fieldMatches(rule.actions, request.action) &&
    fieldMatches(rule.environments, request.environment) &&
    REVERSIBILITY_RANK[request.reversibility] <= REVERSIBILITY_RANK[rule.reversibility] &&
    resourcesMatch(rule.resource_selectors, request.affected_resources) &&
    limits.environments.includes(request.environment) &&
    limits.reversibilities.includes(request.reversibility) &&
    (limits.max_affected_resources === undefined ||
      affectedResourceCount <= limits.max_affected_resources)
  )
}

function missingRequiredEvidence(
  matching: readonly { readonly rule: DelegationPolicyVersion['rules'][number] }[],
  availableEvidence: readonly string[] | undefined,
): string | null {
  const available = new Set(availableEvidence ?? [])
  const missing = [
    ...new Set(
      matching.flatMap(({ rule }) => rule.required_evidence.filter((item) => !available.has(item))),
    ),
  ].sort()
  return missing.length === 0 ? null : `缺少委托规则要求的必要证据：${missing.join(', ')}`
}

function budgetViolation(
  matching: readonly { readonly rule: DelegationPolicyVersion['rules'][number] }[],
  request: ActionAuthorizationRequest,
): string | null {
  for (const { rule } of matching) {
    if (
      rule.budget_limits.max_attempts !== undefined &&
      (request.attempts === undefined || request.attempts > rule.budget_limits.max_attempts)
    ) {
      return '动作尝试次数超过委托预算'
    }
    if (rule.budget_limits.max_tokens !== undefined) {
      const tokens = request.usage?.tokens
      if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0)
        return '委托规则配置了 max_tokens 预算，但缺少可信的 token 用量统计'
      if (tokens > rule.budget_limits.max_tokens)
        return `任务 token 用量 ${tokens} 超过委托预算上限 ${rule.budget_limits.max_tokens}`
    }
    if (rule.budget_limits.max_cost_usd !== undefined) {
      const cost = request.usage?.cost_usd
      const tokens = request.usage?.tokens
      const tokenFallbackActive =
        (cost === null || cost === undefined) &&
        rule.budget_limits.max_cost_usd > 0 &&
        rule.budget_limits.max_tokens !== undefined &&
        typeof tokens === 'number' &&
        Number.isFinite(tokens) &&
        tokens >= 0
      if (!tokenFallbackActive) {
        if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0)
          return '委托规则配置了 max_cost_usd 预算，但缺少可信的成本用量统计'
        if (cost > rule.budget_limits.max_cost_usd)
          return `任务成本 $${cost} 超过委托预算上限 $${rule.budget_limits.max_cost_usd}`
      }
    }
  }
  return null
}

function hasWildcardSelector(values: readonly string[]): boolean {
  return values.some((value) => value.includes('*'))
}

function highImpactRuleIsExact(
  rule: DelegationPolicyVersion['rules'][number],
  request: ActionPolicyScope,
): boolean {
  if (request.reversibility === 'reversible') return true
  return (
    !hasWildcardSelector(rule.actions) &&
    !hasWildcardSelector(rule.resource_selectors) &&
    !hasWildcardSelector(rule.environments)
  )
}

function budgetFor(
  rule: DelegationPolicyVersion['rules'][number],
): Readonly<Record<string, number>> {
  return {
    ...(rule.budget_limits.max_attempts === undefined
      ? {}
      : { max_attempts: rule.budget_limits.max_attempts }),
    ...(rule.budget_limits.max_tokens === undefined
      ? {}
      : { max_tokens: rule.budget_limits.max_tokens }),
    ...(rule.budget_limits.max_cost_usd === undefined
      ? {}
      : { max_cost_usd: rule.budget_limits.max_cost_usd }),
  }
}

function matchingActionRules(
  request: ActionPolicyScope,
  policies: readonly DelegationPolicyVersion[],
  now: number,
  unobservedResources = 0,
): readonly MatchingRule[] {
  return policies
    .filter((policy) => isDelegationPolicyActiveAt(policy, request.project_id, now))
    .flatMap((policy) =>
      policy.rules
        .filter((rule) =>
          ruleMatches(rule, request, request.affected_resources.length + unobservedResources),
        )
        .map((rule) => ({ policy, rule })),
    )
}

function strictestActionMode(matching: readonly MatchingRule[]) {
  return matching.reduce<'delegated' | 'owner_required' | 'deny'>(
    (current, { rule }) =>
      POLICY_STRICTNESS[rule.mode] > POLICY_STRICTNESS[current] ? rule.mode : current,
    'delegated',
  )
}

// 仅用于预检。只知道部分资源时不能比较最严规则或承诺授权，具体调用仍走 authorizeAction。
export function inspectActionPolicyScope(
  request: ActionPolicyScope,
  policies: readonly DelegationPolicyVersion[],
  /** 已知数量但尚无实际名称的资源（如推送工作分支）。 */
  unobservedResources: number,
): 'not_covered' | 'nonexact' | 'owner_required' | 'deny' | 'candidate' | 'covered' {
  const now = timestamp(request.now)
  if (now === null) return 'not_covered'
  const matching = matchingActionRules(request, policies, now, unobservedResources)
  if (matching.length === 0) return 'not_covered'
  if (unobservedResources > 0)
    return matching.some(({ rule }) => rule.mode === 'delegated') ? 'candidate' : 'not_covered'
  if (matching.some(({ rule }) => !highImpactRuleIsExact(rule, request))) return 'nonexact'
  const mode = strictestActionMode(matching)
  return mode === 'delegated' ? 'covered' : mode
}

export function authorizeAction(
  request: ActionAuthorizationRequest,
  policies: readonly DelegationPolicyVersion[],
): ActionAuthorization {
  const now = timestamp(request.now)
  if (now === null) return { ok: false, reason: '授权时间无效', restrictive: true }

  const matching = matchingActionRules(request, policies, now)
  if (matching.length === 0)
    return { ok: false, reason: '没有覆盖该动作的有效委托规则', restrictive: false }

  if (matching.some(({ rule }) => !highImpactRuleIsExact(rule, request)))
    return {
      ok: false,
      reason: '高影响授权必须精确声明动作、环境与资源，不能使用通配符',
      restrictive: true,
    }
  const missingEvidence = missingRequiredEvidence(matching, request.available_evidence)
  if (missingEvidence !== null) return { ok: false, reason: missingEvidence, restrictive: true }
  const budgetError = budgetViolation(matching, request)
  if (budgetError !== null) return { ok: false, reason: budgetError, restrictive: true }

  const strictest = strictestActionMode(matching)
  if (strictest !== 'delegated')
    return {
      ok: false,
      reason: `匹配的委托规则要求 ${strictest}`,
      restrictive: true,
    }

  const selected = matching
    .filter(({ rule }) => rule.mode === 'delegated')
    .sort(
      (left, right) =>
        right.policy.version - left.policy.version || left.rule.id.localeCompare(right.rule.id),
    )[0]
  if (selected === undefined)
    return { ok: false, reason: '没有可用的 delegated 规则', restrictive: false }

  const requiredChecks = [
    ...new Set([
      ...matching.flatMap(({ rule }) => rule.required_checks),
      ...(request.project_required_checks ?? []),
    ]),
  ].sort()
  if (requiredChecks.length > 16)
    return {
      ok: false,
      reason: `required checks 并集 ${requiredChecks.length} 条超过 16 条上限`,
      restrictive: true,
    }
  const budget = budgetFor(selected.rule)

  return {
    ok: true,
    kind: 'delegation_policy',
    policy_id: selected.policy.id,
    policy_version: selected.policy.version,
    rule_id: selected.rule.id,
    digest: actionAuthorizationDigest({
      project_id: request.project_id,
      action: request.action,
      environment: request.environment,
      reversibility: request.reversibility,
      affected_resources: request.affected_resources,
      policy_id: selected.policy.id,
      policy_version: selected.policy.version,
      rule_id: selected.rule.id,
      required_checks: requiredChecks,
      budget,
    }),
    required_checks: requiredChecks,
    budget,
  }
}
