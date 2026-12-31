import { err, makeError, type Result } from '../../contracts/errors.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  ProjectDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  type ApplicableProjectDecisionResult,
  isDecisionRecordActiveAt as activeAt,
  decisionScopeCovers,
  decisionScopeMatchesRequest,
  evaluateApplicableProjectDecisions,
  decisionFieldMatches as fieldMatches,
  isDelegationPolicyActiveAt,
  resolveProjectDecisionOption,
  decisionResourcesMatch as resourcesMatch,
} from './decision-applicability.js'
import {
  decisionRequestDigest,
  validateDecisionRequest,
  validateDecisionResolution,
  validateDelegationPolicy,
  validateProjectDecision,
  validateTianwenProposal,
} from './decision-protocol.js'

export { type ApplicableProjectDecisionResult, evaluateApplicableProjectDecisions }

export type DecisionControlState = 'active' | 'paused' | 'cancelled'

export interface DecisionAcceptanceControl {
  readonly state: DecisionControlState
  readonly task_active: boolean
  readonly budget_available: boolean
}

export interface AuthenticatedDecisionCaller {
  readonly actor_type: string
  readonly authenticated_id: string
  readonly source: string
}

export interface VerifiedObservedFact {
  readonly ref: string
  readonly commit_sha: string
  readonly path?: string
  readonly digest: string
  readonly project_id: string
  readonly fresh: boolean
}

export interface DecisionBudgetUsage {
  readonly attempts?: number
  readonly tokens?: number | null
  readonly cost_usd?: number | null
}

export interface DecisionAcceptanceInput {
  readonly request: DecisionRequest
  readonly proposal: TianwenProposal
  readonly resolution_id: string
  readonly now: string
  readonly authenticated_caller: AuthenticatedDecisionCaller
  readonly decisions: readonly ProjectDecision[]
  readonly policy?: DelegationPolicyVersion | null
  readonly policies?: readonly DelegationPolicyVersion[]
  readonly observed_facts?: readonly VerifiedObservedFact[]
  readonly budget_usage?: DecisionBudgetUsage
  readonly available_evidence?: readonly string[]
  readonly allow_conservative_unobservable_budget?: boolean
  readonly control: DecisionAcceptanceControl
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const GIT_SHA = /^[a-f0-9]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const POLICY_STRICTNESS = { delegated: 0, owner_required: 1, deny: 2 } as const

function timestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

const REVERSIBILITY_RANK = { reversible: 0, partially_reversible: 1, irreversible: 2 } as const

/** 仓库预检只看已知范围；实际接纳还需覆盖全部资源。 */
function policyRuleMatchesKnownImpact(
  rule: DelegationPolicyVersion['rules'][number],
  request: Pick<DecisionRequest, 'kind' | 'action_category'> & {
    readonly impact: Pick<DecisionRequest['impact'], 'environment' | 'reversibility'>
  },
  resourceCount: number,
): boolean {
  const impact = request.impact
  const limits = rule.impact_limits
  return (
    fieldMatches(rule.decision_kinds, request.kind) &&
    fieldMatches(rule.actions, request.action_category) &&
    fieldMatches(rule.environments, impact.environment) &&
    REVERSIBILITY_RANK[impact.reversibility] <= REVERSIBILITY_RANK[rule.reversibility] &&
    limits.environments.includes(impact.environment) &&
    limits.reversibilities.includes(impact.reversibility) &&
    (limits.max_affected_resources === undefined || resourceCount <= limits.max_affected_resources)
  )
}

function policyRuleMatches(
  rule: DelegationPolicyVersion['rules'][number],
  request: DecisionRequest,
): boolean {
  return (
    policyRuleMatchesKnownImpact(rule, request, request.impact.affected_resources.length) &&
    resourcesMatch(rule.resource_selectors, request.impact.affected_resources)
  )
}

function isExplicitSupervisorRecoveryRule(rule: DelegationPolicyVersion['rules'][number]): boolean {
  return (
    !rule.actions.includes('*') &&
    rule.actions.includes('supervisor_recovery') &&
    REVERSIBILITY_RANK[rule.reversibility] >= REVERSIBILITY_RANK.partially_reversible
  )
}

/** 标准本地监督路径的必要条件，不代表任意任务已获委托。 */
export function hasSupervisorRecoveryPolicyCandidate(
  policies: readonly DelegationPolicyVersion[],
): boolean {
  return policies.some((policy) =>
    policy.rules.some(
      (rule) =>
        rule.mode === 'delegated' &&
        isExplicitSupervisorRecoveryRule(rule) &&
        policyRuleMatchesKnownImpact(
          rule,
          {
            kind: 'recovery',
            action_category: 'supervisor_recovery',
            impact: { environment: 'local', reversibility: 'partially_reversible' },
          },
          1,
        ),
    ),
  )
}

function exactApprovalRule(rule: DelegationPolicyVersion['rules'][number]): boolean {
  const exact = (values: readonly string[]) => values.every((value) => !value.includes('*'))
  return (
    exact(rule.decision_kinds) &&
    exact(rule.actions) &&
    exact(rule.resource_selectors) &&
    exact(rule.environments)
  )
}

function delegatedRuleGateError(
  rule: DelegationPolicyVersion['rules'][number],
  input: Pick<
    DecisionAcceptanceInput,
    'request' | 'budget_usage' | 'allow_conservative_unobservable_budget'
  >,
  effectiveEvidence: ReadonlySet<string>,
): string | null {
  if (rule.mode !== 'delegated') return null
  for (const required of rule.required_evidence) {
    if (!effectiveEvidence.has(required)) {
      return `当前委托策略要求的必要证据缺失：${required}`
    }
  }
  if (
    rule.required_checks.length > 0 &&
    !effectiveEvidence.has('checks') &&
    !effectiveEvidence.has('required_checks') &&
    rule.required_checks.some((check) => !effectiveEvidence.has(check))
  ) {
    return '当前委托策略要求的必需检查尚未通过'
  }
  if (rule.budget_limits.max_attempts !== undefined) {
    const attempts = input.budget_usage?.attempts
    if (typeof attempts !== 'number' || !Number.isFinite(attempts) || attempts < 0)
      return '当前委托策略配置了 max_attempts，但缺少可信尝试计数'
    if (attempts > rule.budget_limits.max_attempts)
      return `任务尝试次数 ${attempts} 超过委托上限 ${rule.budget_limits.max_attempts}`
  }
  const allowConservativeUnobservable =
    input.allow_conservative_unobservable_budget === true &&
    input.request.action_category === 'supervisor_recovery'
  if (rule.budget_limits.max_tokens !== undefined) {
    const tokens = input.budget_usage?.tokens
    const conservativeSkip =
      allowConservativeUnobservable && tokens === null && rule.budget_limits.max_tokens > 0
    if (!conservativeSkip) {
      if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0)
        return '当前委托策略配置了 max_tokens，但缺少可信 token 用量统计'
      if (tokens > rule.budget_limits.max_tokens)
        return `任务 token 用量 ${tokens} 超过委托上限 ${rule.budget_limits.max_tokens}`
    }
  }
  if (rule.budget_limits.max_cost_usd !== undefined) {
    const cost = input.budget_usage?.cost_usd
    const tokens = input.budget_usage?.tokens
    const conservativeSkip =
      allowConservativeUnobservable && cost === null && rule.budget_limits.max_cost_usd > 0
    const tokenFallbackActive =
      cost === null &&
      rule.budget_limits.max_cost_usd > 0 &&
      rule.budget_limits.max_tokens !== undefined &&
      typeof tokens === 'number' &&
      Number.isFinite(tokens) &&
      tokens >= 0
    if (!conservativeSkip && !tokenFallbackActive) {
      if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0)
        return '当前委托策略配置了 max_cost_usd，但缺少可信成本统计'
      if (cost > rule.budget_limits.max_cost_usd)
        return `任务成本 $${cost} 超过委托上限 $${rule.budget_limits.max_cost_usd}`
    }
  }
  return null
}

type ObservedFactCheck =
  | { readonly ok: true; readonly facts: readonly VerifiedObservedFact[] }
  | { readonly ok: false; readonly resolution: DecisionResolution }

/**
 * 当天问提案引用的 `observed_fact_ref` 因省略/截断 `@digest`、短 SHA 或引用同类别旧轮次记录而失配时，
 * 仅在当前项目可信事实集中存在**唯一**同前缀类别且 `fresh: true` 的事实时安全对齐自愈；
 * 若无 `fresh: true` 事实或存在歧义则返回 `undefined`，绝不跨项目或跨类别伪造放行。
 */
function tryAlignUniqueFreshObservedFact(
  rawRef: string,
  trusted: readonly VerifiedObservedFact[],
  projectId: string,
  allowLatestCommitGitRebind: boolean,
): VerifiedObservedFact | undefined {
  const freshInProject = trusted.filter(
    (entry) =>
      entry.project_id === projectId &&
      entry.fresh &&
      GIT_SHA.test(entry.commit_sha) &&
      SHA256.test(entry.digest),
  )
  if (freshInProject.length === 0) return undefined

  const trimmed = rawRef.trim()
  const stagePrefixMatch = /^stage:([a-z0-9_-]+)(?::|$)/i.exec(trimmed)
  if (stagePrefixMatch !== null && stagePrefixMatch[1] !== undefined) {
    const stagePrefix = `stage:${stagePrefixMatch[1].toLowerCase()}:`
    const matches = freshInProject.filter((entry) =>
      entry.ref.toLowerCase().startsWith(stagePrefix),
    )
    return matches.length === 1 ? matches[0] : undefined
  }

  const gitPrefixMatch = /^git:(?:([a-f0-9]{7,40})(?::|$))?/i.exec(trimmed)
  if (gitPrefixMatch !== null) {
    const gitCandidates = freshInProject.filter((entry) => entry.ref.startsWith('git:'))
    const shaPrefix = gitPrefixMatch[1]?.toLowerCase()
    if (shaPrefix !== undefined) {
      const sameCommit = gitCandidates.filter((entry) => entry.commit_sha.startsWith(shaPrefix))
      if (sameCommit.length === 1) return sameCommit[0]
      if (allowLatestCommitGitRebind && gitCandidates.length === 1) {
        return gitCandidates[0]
      }
      return undefined
    }
    return gitCandidates.length === 1 ? gitCandidates[0] : undefined
  }

  const withoutDigest = trimmed.split('@')[0]?.trim() ?? ''
  if (withoutDigest.length >= 6) {
    const prefixMatches = freshInProject.filter(
      (entry) => entry.ref === withoutDigest || entry.ref.startsWith(`${withoutDigest}@`),
    )
    if (prefixMatches.length === 1) return prefixMatches[0]
  }
  return undefined
}

function formatObservedFactFailureDetail(
  prefix: string,
  ref: string,
  trusted: readonly VerifiedObservedFact[],
  projectId: string,
): string {
  const freshRefs = trusted
    .filter((entry) => entry.project_id === projectId && entry.fresh)
    .map((entry) => entry.ref)
    .slice(0, 4)
  return freshRefs.length > 0
    ? `${prefix}：${ref}（当前可用 fresh 事实：${freshRefs.join(', ')}）`
    : `${prefix}：${ref}（当前任务暂无 fresh 观测事实）`
}

function verifyObservedFacts(input: DecisionAcceptanceInput): ObservedFactCheck {
  if (input.proposal.observed_fact_refs.length === 0) return { ok: true, facts: [] }
  const trusted = input.observed_facts ?? []
  const allowSupervisoryGitRebind = isSupervisoryRecoveryRequest(input.request)
  const verified: VerifiedObservedFact[] = []
  for (const ref of input.proposal.observed_fact_refs) {
    const exact = trusted.find((entry) => entry.ref === ref)
    if (exact !== undefined && exact.project_id !== input.request.project_id) {
      return {
        ok: false,
        resolution: deniedResolution(input, `observed_fact_ref 不属于当前项目：${ref}`),
      }
    }
    let alignedFromFuzzy = false
    let fact = exact
    if (fact === undefined) {
      const aligned = tryAlignUniqueFreshObservedFact(
        ref,
        trusted,
        input.request.project_id,
        allowSupervisoryGitRebind,
      )
      if (aligned === undefined) {
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            formatObservedFactFailureDetail(
              '无法核验 observed_fact_ref',
              ref,
              trusted,
              input.request.project_id,
            ),
          ),
        }
      }
      fact = aligned
      alignedFromFuzzy = true
    }
    if (!GIT_SHA.test(fact.commit_sha) || !SHA256.test(fact.digest)) {
      return {
        ok: false,
        resolution: ownerRequiredResolution(
          input,
          `observed_fact_ref 缺少有效 commit_sha 或 digest：${ref}`,
        ),
      }
    }
    if (!fact.fresh) {
      const alignedFresh = tryAlignUniqueFreshObservedFact(
        ref,
        trusted,
        input.request.project_id,
        allowSupervisoryGitRebind,
      )
      if (alignedFresh !== undefined) {
        fact = alignedFresh
        alignedFromFuzzy = true
      } else {
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            formatObservedFactFailureDetail(
              'observed_fact_ref 已过期',
              ref,
              trusted,
              input.request.project_id,
            ),
          ),
        }
      }
    }
    if (!alignedFromFuzzy) {
      const digestMatch = /@([a-f0-9]{64})$/.exec(ref)
      if (digestMatch !== null && digestMatch[1] !== fact.digest) {
        return {
          ok: false,
          resolution: ownerRequiredResolution(input, `observed_fact_ref 摘要不匹配：${ref}`),
        }
      }
      const gitMatch = /^git:([a-f0-9]{40}):/.exec(ref)
      if (gitMatch !== null && gitMatch[1] !== fact.commit_sha) {
        return {
          ok: false,
          resolution: ownerRequiredResolution(input, `observed_fact_ref commit_sha 不匹配：${ref}`),
        }
      }
    }
    verified.push(fact)
  }
  return { ok: true, facts: verified }
}

function candidatePolicies(
  input: Pick<DecisionAcceptanceInput, 'policy' | 'policies'>,
): readonly DelegationPolicyVersion[] {
  if (input.policies !== undefined) return input.policies
  return input.policy == null ? [] : [input.policy]
}

function usablePolicy(
  policy: DelegationPolicyVersion | null,
  projectId: string,
  now: number,
): DelegationPolicyVersion | null {
  if (policy === null || !isDelegationPolicyActiveAt(policy, projectId, now)) return null
  return policy
}

function strictestMode(
  rules: readonly DelegationPolicyVersion['rules'][number][],
): 'delegated' | 'owner_required' | 'deny' {
  return rules.reduce<'delegated' | 'owner_required' | 'deny'>(
    (current, rule) =>
      POLICY_STRICTNESS[rule.mode] > POLICY_STRICTNESS[current] ? rule.mode : current,
    'delegated',
  )
}

function authorityRef(
  kind: 'project_decision' | 'delegation_policy',
  id: string,
  version: number,
): DecisionResolution['authority_refs'][number] {
  return { kind, id, version }
}

function makeResolution(
  input: DecisionAcceptanceInput,
  disposition: DecisionResolution['disposition'],
  evidenceGrade: DecisionResolution['evidence_grade'],
  rationale: string,
  authorityRefs: DecisionResolution['authority_refs'],
  extras: {
    readonly answer_option_id?: string
    readonly answer?: string
    readonly policy?: DelegationPolicyVersion
    readonly validity_conditions: readonly string[]
  },
): DecisionResolution {
  const delegated = disposition === 'delegated'
  const actor: DecisionResolution['actor'] = delegated
    ? { type: 'tianwen', authenticated_id: input.authenticated_caller.authenticated_id }
    : { type: 'policy', authenticated_id: 'keel.decision-acceptor' }
  const contextDigest = sha256CanonicalJson({
    request_id: input.request.id,
    request_revision: input.request.revision,
    input_digest: input.request.input_digest,
    proposal: input.proposal,
    authority_refs: authorityRefs,
    policy:
      extras.policy === undefined
        ? null
        : {
            id: extras.policy.id,
            version: extras.policy.version,
            approved_by_owner: extras.policy.approved_by_owner,
          },
    control: input.control,
    now: input.now,
  })
  return {
    schema_version: '1.0',
    id: input.resolution_id,
    request_id: input.request.id,
    request_revision: input.request.revision,
    input_digest: input.request.input_digest,
    disposition,
    ...(extras.answer_option_id === undefined ? {} : { answer_option_id: extras.answer_option_id }),
    ...(extras.answer === undefined ? {} : { answer: extras.answer }),
    rationale,
    evidence_grade: evidenceGrade,
    basis_refs: input.proposal.basis_refs.map((ref) => ({ ...ref })),
    actor,
    authority_refs: authorityRefs.map((ref) => ({ ...ref })),
    validity_conditions: [...extras.validity_conditions],
    ...(input.request.observed_memory_epoch === undefined
      ? {}
      : { memory_epoch: input.request.observed_memory_epoch }),
    ...(extras.policy === undefined
      ? {}
      : {
          delegation_policy_id: extras.policy.id,
          delegation_policy_version: extras.policy.version,
        }),
    context_digest: contextDigest,
    resolved_at: input.now,
  }
}

function finish(resolution: DecisionResolution): Result<DecisionResolution> {
  return validateDecisionResolution(resolution)
}

function denied(
  input: DecisionAcceptanceInput,
  rationale: string,
  authorityRefs: DecisionResolution['authority_refs'] = [],
): Result<DecisionResolution> {
  return finish(deniedResolution(input, rationale, authorityRefs))
}

function deniedResolution(
  input: DecisionAcceptanceInput,
  rationale: string,
  authorityRefs: DecisionResolution['authority_refs'] = [],
): DecisionResolution {
  return makeResolution(input, 'denied', 'E0', rationale, authorityRefs, {
    validity_conditions: ['request remains denied until a new revision is opened'],
  })
}

function ownerRequired(
  input: DecisionAcceptanceInput,
  rationale: string,
  authorityRefs: DecisionResolution['authority_refs'] = [],
): Result<DecisionResolution> {
  return finish(ownerRequiredResolution(input, rationale, authorityRefs))
}

function ownerRequiredResolution(
  input: DecisionAcceptanceInput,
  rationale: string,
  authorityRefs: DecisionResolution['authority_refs'] = [],
): DecisionResolution {
  return makeResolution(input, 'owner_required', 'E0', rationale, authorityRefs, {
    validity_conditions: ['a human decision is required for the current request revision'],
  })
}

interface VerifiedReferences {
  readonly literalDecisions: readonly ProjectDecision[]
  readonly supportingDecisions: readonly ProjectDecision[]
  readonly policies: readonly DelegationPolicyVersion[]
  readonly policyReferenced: boolean
}

type ReferenceCheck =
  | { readonly ok: true; readonly value: VerifiedReferences }
  | { readonly ok: false; readonly resolution: DecisionResolution }

function verifyReferences(
  input: DecisionAcceptanceInput,
  answerOptionId: string,
  hasVerifiedFacts: boolean,
): ReferenceCheck {
  const now = timestamp(input.now)
  if (now === null)
    return {
      ok: false,
      resolution: deniedResolution(input, '接纳时间不是合法时间'),
    }
  const literalDecisions: ProjectDecision[] = []
  const supportingDecisions: ProjectDecision[] = []
  const referencedPolicies: DelegationPolicyVersion[] = []
  const seenPolicyKeys = new Set<string>()
  let policyReferenced = false

  for (const ref of input.proposal.basis_refs) {
    if (ref.kind === 'project_decision') {
      const decision = input.decisions.find(
        (candidate) => candidate.id === ref.id && candidate.version === ref.version,
      )
      if (decision === undefined)
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            `无法解析项目决定引用 ${ref.id}@${ref.version}`,
          ),
        }
      if (decision.project_id !== input.request.project_id)
        return {
          ok: false,
          resolution: deniedResolution(input, `项目决定 ${ref.id} 不属于当前项目`),
        }
      if (
        decision.source_type !== 'owner_confirmed' ||
        !activeAt(
          decision.valid_from,
          decision.valid_until,
          decision.revoked_at,
          decision.superseded_by,
          now,
        )
      )
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            `项目决定 ${ref.id}@${ref.version} 已失效、撤销或被替代`,
          ),
        }
      if (decision.decision_key === input.request.decision_key) {
        if (!decisionScopeMatchesRequest(decision, input.request)) {
          return {
            ok: false,
            resolution: ownerRequiredResolution(
              input,
              `项目决定 ${ref.id}@${ref.version} 的作用域不匹配当前请求`,
            ),
          }
        }
        const resolved = resolveProjectDecisionOption(decision, input.request)
        if (resolved.kind === 'drifted') {
          return {
            ok: false,
            resolution: ownerRequiredResolution(
              input,
              `项目决定 ${ref.id}@${ref.version} 的选项文案漂移或无法匹配当前请求选项`,
            ),
          }
        }
        if (resolved.polarity === 'select') {
          if (resolved.option.id !== answerOptionId) {
            return {
              ok: false,
              resolution: ownerRequiredResolution(
                input,
                `项目决定 ${ref.id}@${ref.version} 选择了 ${resolved.option.id}，不能用来支持相反选项 ${answerOptionId}`,
              ),
            }
          }
          literalDecisions.push(decision)
        } else {
          if (resolved.option.id === answerOptionId) {
            return {
              ok: false,
              resolution: ownerRequiredResolution(
                input,
                `项目决定 ${ref.id}@${ref.version} 已排除选项 ${answerOptionId}`,
              ),
            }
          }
          supportingDecisions.push(decision)
        }
      } else if (hasVerifiedFacts && decisionScopeCovers(decision, input.request)) {
        supportingDecisions.push(decision)
      } else {
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            `项目决定 ${ref.id}@${ref.version} 的作用域或选项不匹配`,
          ),
        }
      }
    } else {
      policyReferenced = true
      const candidates = candidatePolicies(input)
      const referenced = candidates.find(
        (candidate) => candidate.id === ref.id && candidate.version === ref.version,
      )
      if (referenced === undefined)
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            `无法解析委托策略引用 ${ref.id}@${ref.version}`,
          ),
        }
      if (referenced.project_id !== input.request.project_id)
        return {
          ok: false,
          resolution: deniedResolution(input, `委托策略 ${ref.id} 不属于当前项目`),
        }
      if (
        referenced.approved_by_owner.trim().length === 0 ||
        !activeAt(
          referenced.valid_from,
          referenced.valid_until,
          referenced.revoked_at,
          referenced.superseded_by,
          now,
        )
      )
        return {
          ok: false,
          resolution: ownerRequiredResolution(
            input,
            `委托策略 ${ref.id}@${ref.version} 已失效、撤销或被替代`,
          ),
        }
      const policyKey = `${referenced.id}@${referenced.version}`
      if (!seenPolicyKeys.has(policyKey)) {
        seenPolicyKeys.add(policyKey)
        referencedPolicies.push(referenced)
      }
    }
  }

  return {
    ok: true,
    value: {
      literalDecisions,
      supportingDecisions,
      policies: referencedPolicies,
      policyReferenced,
    },
  }
}

export function acceptDecision(input: DecisionAcceptanceInput): Result<DecisionResolution> {
  const accepted = evaluateDecision(input, false)
  if (
    accepted.ok &&
    accepted.value.disposition === 'delegated' &&
    isSupervisoryRecoveryRequest(input.request) &&
    input.proposal.unresolved_conflicts.length > 0
  ) {
    // 只有实际通过全部授权门禁的监督提案，才能把未核实事实归入技术缺口。
    // 返回失败并附带明确待核实内容，不签发决议或执行动作；禁止用本人批准代替事实。
    const pendingDetails = input.proposal.unresolved_conflicts
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .slice(0, 4)
      .join('；')
    return err(
      makeError(
        'STALE_EVIDENCE',
        pendingDetails === ''
          ? '监督恢复的技术事实仍待核实，未执行动作'
          : `监督恢复的技术事实仍待核实，未执行动作（待核实项：${pendingDetails}）`,
      ),
    )
  }
  return accepted
}

function isSupervisoryRecoveryRequest(request: DecisionRequest): boolean {
  return request.kind === 'recovery' && request.action_category === 'supervisor_recovery'
}

/** 只重新求值已接纳决议的当前授权，不写入新请求或决议。 */
export function recheckDecisionAuthority(
  input: DecisionAcceptanceInput,
): Result<DecisionResolution> {
  return evaluateDecision(input, true)
}

function evaluateDecision(
  input: DecisionAcceptanceInput,
  recheck: boolean,
): Result<DecisionResolution> {
  const request = validateDecisionRequest(input.request)
  if (!request.ok) return request
  const proposal = validateTianwenProposal(input.proposal)
  if (!proposal.ok) return proposal
  for (const trustedDecision of input.decisions) {
    const checkedDecision = validateProjectDecision(trustedDecision)
    if (!checkedDecision.ok) return checkedDecision
  }
  for (const candidate of candidatePolicies(input)) {
    const checkedPolicy = validateDelegationPolicy(candidate)
    if (!checkedPolicy.ok) return checkedPolicy
  }
  if (!UUID.test(input.resolution_id))
    return err(makeError('SCHEMA_VIOLATION', 'resolution_id 不是 UUID'))
  const now = timestamp(input.now)
  if (now === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))

  if (
    input.authenticated_caller.actor_type !== 'tianwen' ||
    input.authenticated_caller.source !== 'model_proposal' ||
    input.authenticated_caller.authenticated_id.trim().length === 0
  )
    return denied(input, '调用者身份或来源不是受信天问提案')
  if (
    recheck
      ? input.request.status !== 'RESOLVED'
      : input.request.status !== 'OPEN' && input.request.status !== 'PROCESSING'
  )
    return denied(input, `请求状态 ${input.request.status} 不接受新决议`)
  if (input.request.revision !== input.proposal.request_revision)
    return denied(input, '提案 revision 与请求不匹配')
  if (input.proposal.request_id !== input.request.id)
    return denied(input, '提案 request_id 与请求不匹配')
  if (decisionRequestDigest(input.request) !== input.request.input_digest)
    return denied(input, '请求输入与持久 digest 不匹配')
  if (input.proposal.input_digest !== input.request.input_digest)
    return denied(input, '提案 digest 与请求不匹配')
  if (input.request.expires_at !== undefined) {
    const expiresAt = timestamp(input.request.expires_at)
    if (expiresAt === null) return err(makeError('SCHEMA_VIOLATION', 'expires_at 不是合法时间'))
    if (now >= expiresAt) return denied(input, '请求已过期')
  }
  if (
    input.control.state !== 'active' ||
    !input.control.task_active ||
    !input.control.budget_available
  )
    return denied(input, '任务控制状态或预算不允许自动接纳')
  if (
    input.proposal.recommendation !== 'answer' &&
    input.proposal.recommendation !== 'approve' &&
    input.proposal.recommendation !== 'defer'
  )
    return ownerRequired(input, `当前委托接纳器不自动代决 ${input.proposal.recommendation} 型提案`)
  const isScopeExpansion =
    input.request.constraints.some((item) => item.startsWith('scope_expansion:')) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(input.request.action_category) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(input.request.decision_key)
  const isExpandableScopeExpansion =
    isScopeExpansion &&
    (input.request.constraints.includes('scope_expansion:expandable') ||
      input.request.constraints.includes('scope_expansion:repo_followup_eligible'))
  if (isScopeExpansion && !isExpandableScopeExpansion) {
    return ownerRequired(
      input,
      '受管 scope_paths 扩圈超出工作流边界或命中保护路径，必须由人工显式确认',
    )
  }
  if (
    input.proposal.missing_authority.length > 0 ||
    (input.proposal.unresolved_conflicts.length > 0 &&
      (recheck || !isSupervisoryRecoveryRequest(input.request)))
  )
    return ownerRequired(input, '提案仍有未解决冲突或缺失授权')
  const observed = verifyObservedFacts(input)
  if (!observed.ok) return finish(observed.resolution)
  const verifiedFacts = observed.facts
  const answerOptionId = input.proposal.answer_option_id
  if (answerOptionId === undefined) return ownerRequired(input, '提案没有指向请求选项')
  const answerOption = input.request.options.find((option) => option.id === answerOptionId)
  if (answerOption === undefined) return ownerRequired(input, '提案选项不在请求选项内')
  const applicable = evaluateApplicableProjectDecisions(input.request, input.decisions, now)
  const applicableRefs = applicable.matchingDecisions.map((decision) =>
    authorityRef('project_decision', decision.id, decision.version),
  )
  if (applicable.status === 'drifted' || applicable.status === 'conflict') {
    return ownerRequired(input, applicable.reason, applicableRefs)
  }
  if (applicable.status === 'unique_select' && answerOption.id !== applicable.selectedOptionId) {
    return ownerRequired(
      input,
      `存在仍有效且作用域精确匹配的明确项目决定（要求 ${applicable.selectedOptionId}：${applicable.selectedOptionText}），提案不能违背或绕过`,
      applicableRefs,
    )
  }
  if (applicable.excludedOptionIds.includes(answerOption.id)) {
    return ownerRequired(
      input,
      `选项 ${answerOption.id}（${answerOption.text}）已被仍有效的项目决定排除，必须由人工确认`,
      applicableRefs,
    )
  }

  const refs = verifyReferences(input, answerOptionId, verifiedFacts.length > 0)
  if (!refs.ok) return finish(refs.resolution)
  const seenLiteralKeys = new Set<string>()
  const mergedLiteralDecisions: ProjectDecision[] = []
  for (const decision of [...refs.value.literalDecisions, ...applicable.selectedDecisions]) {
    const key = `${decision.id}@${decision.version}`
    if (seenLiteralKeys.has(key)) continue
    seenLiteralKeys.add(key)
    mergedLiteralDecisions.push(decision)
  }
  const literalDecisionRefs = mergedLiteralDecisions.map((decision) =>
    authorityRef('project_decision', decision.id, decision.version),
  )
  const seenSupportingKeys = new Set<string>(
    literalDecisionRefs.map((ref) => `${ref.id}@${ref.version}`),
  )
  const supportingDecisionRefs: DecisionResolution['authority_refs'][number][] = []
  for (const decision of [...refs.value.supportingDecisions, ...applicable.excludeDecisions]) {
    const key = `${decision.id}@${decision.version}`
    if (seenSupportingKeys.has(key)) continue
    seenSupportingKeys.add(key)
    supportingDecisionRefs.push(authorityRef('project_decision', decision.id, decision.version))
  }
  const allDecisionRefs = [...literalDecisionRefs, ...supportingDecisionRefs]
  const policyRefs = refs.value.policies.map((p) =>
    authorityRef('delegation_policy', p.id, p.version),
  )
  const effectiveEvidence = new Set([
    ...(input.available_evidence ?? []),
    ...(verifiedFacts.length > 0 ? ['observed_facts'] : []),
    ...(allDecisionRefs.length > 0 ? ['project_decision'] : []),
  ])

  const activePolicies = candidatePolicies(input)
    .filter((candidate) => usablePolicy(candidate, input.request.project_id, now) !== null)
    .filter((candidate) => candidate.project_id === input.request.project_id)
  const gateMatches = activePolicies.map((candidate) => ({
    policy: candidate,
    rules: candidate.rules.filter((rule) => policyRuleMatches(rule, input.request)),
  }))
  const gatePolicyRefs = gateMatches
    .filter((entry) => entry.rules.length > 0)
    .map((entry) => authorityRef('delegation_policy', entry.policy.id, entry.policy.version))
  if (gateMatches.some((entry) => strictestMode(entry.rules) === 'deny' && entry.rules.length > 0))
    return denied(input, '当前委托策略明确拒绝该问题', gatePolicyRefs)
  if (
    gateMatches.some(
      (entry) => strictestMode(entry.rules) === 'owner_required' && entry.rules.length > 0,
    )
  )
    return ownerRequired(input, '当前委托策略要求本次人工决定', gatePolicyRefs)
  for (const entry of gateMatches) {
    for (const rule of entry.rules) {
      const gateError = delegatedRuleGateError(rule, input, effectiveEvidence)
      if (gateError !== null) return ownerRequired(input, gateError, gatePolicyRefs)
    }
  }

  const factConditions = verifiedFacts.map((fact) => `observed_fact:${fact.ref}@${fact.commit_sha}`)
  const rollbackPlan = input.proposal.rollback_plan?.trim() ?? ''
  const validationPlan = input.proposal.validation_plan?.trim() ?? ''
  const planConditions = [
    ...(rollbackPlan === '' ? [] : [`rollback_plan:${rollbackPlan.slice(0, 200)}`]),
    ...(validationPlan === '' ? [] : [`validation_plan:${validationPlan.slice(0, 200)}`]),
    ...input.proposal.assumptions.slice(0, 8).map((item) => `assumption:${item.slice(0, 200)}`),
  ]

  if (literalDecisionRefs.length > 0 && !isScopeExpansion && input.request.kind !== 'approval') {
    return finish(
      makeResolution(
        input,
        'delegated',
        'E3',
        '仍有效且作用域匹配的项目明确决定覆盖本问题',
        literalDecisionRefs,
        {
          answer_option_id: answerOption.id,
          answer: answerOption.text,
          validity_conditions: [
            ...literalDecisionRefs.map(
              (ref) => `project_decision:${ref.id}@${ref.version} remains active`,
            ),
            ...factConditions,
          ],
        },
      ),
    )
  }

  const approvalRequest = input.request.kind === 'approval'
  const isSupervisoryRecovery = isSupervisoryRecoveryRequest(input.request)
  if (
    isExpandableScopeExpansion &&
    (!refs.value.policyReferenced || refs.value.policies.length === 0)
  ) {
    return ownerRequired(input, '受管 scope_paths 自动扩圈必须引用有效 DelegationPolicy')
  }
  if (refs.value.policyReferenced && refs.value.policies.length > 0) {
    // 支持多条有效委托策略联合匹配，保持全局 deny > owner_required > delegated 优先级（#686-24-A）
    const matchingEntries = refs.value.policies.flatMap((policy) =>
      policy.rules
        .filter((rule) => policyRuleMatches(rule, input.request))
        .map((rule) => ({ policy, rule })),
    )
    const matching = matchingEntries.map((entry) => entry.rule)
    if (matching.length === 0) return ownerRequired(input, '委托策略没有覆盖当前问题范围')
    const mode = strictestMode(matching)
    if (mode === 'deny') return denied(input, '当前委托策略明确拒绝该问题', policyRefs)
    if (mode === 'owner_required')
      return ownerRequired(input, '当前委托策略要求本次人工决定', policyRefs)
    const delegatedEntries = matchingEntries.filter((entry) => entry.rule.mode === 'delegated')
    const delegated = delegatedEntries.map((entry) => entry.rule)
    const contributingPolicies: DelegationPolicyVersion[] = []
    const contributingKeys = new Set<string>()
    for (const entry of delegatedEntries) {
      const k = `${entry.policy.id}@${entry.policy.version}`
      if (!contributingKeys.has(k)) {
        contributingKeys.add(k)
        contributingPolicies.push(entry.policy)
      }
    }
    const primaryPolicy =
      contributingPolicies.slice().sort((a, b) => {
        const ta = a.valid_until ? Date.parse(a.valid_until) : Number.POSITIVE_INFINITY
        const tb = b.valid_until ? Date.parse(b.valid_until) : Number.POSITIVE_INFINITY
        return ta - tb
      })[0] ?? refs.value.policies[0]
    const matchedPolicyRefs = contributingPolicies.map((p) =>
      authorityRef('delegation_policy', p.id, p.version),
    )
    const policyLabel = contributingPolicies.map((p) => `${p.policy_id}@${p.version}`).join(', ')
    const policyValidityConditions = contributingPolicies.map(
      (p) => `delegation_policy:${p.id}@${p.version} remains active`,
    )
    const explicitSupervisoryRule =
      isSupervisoryRecovery &&
      input.request.impact.reversibility === 'partially_reversible' &&
      delegated.length > 0 &&
      delegated.every(isExplicitSupervisorRecoveryRule)
    if (
      !approvalRequest &&
      !isExpandableScopeExpansion &&
      input.request.impact.reversibility !== 'reversible' &&
      !explicitSupervisoryRule
    ) {
      return ownerRequired(input, 'E1/E2 自动委托只允许可逆影响或显式授权的监督恢复动作')
    }
    if (approvalRequest && delegated.some((rule) => !exactApprovalRule(rule)))
      return ownerRequired(input, '审批类委托必须使用精确的动作、环境与资源范围，不能使用通配符')
    if (
      isExpandableScopeExpansion &&
      delegated.some(
        (rule) =>
          !rule.resource_selectors.every(
            (selector) => selector.startsWith('scope:') && selector.length > 6,
          ),
      )
    )
      return ownerRequired(
        input,
        'scope_paths 自动扩圈委托必须使用精确的 scope: 选择器，不能使用通配符 *',
      )
    const defaults = new Set(
      delegated
        .map((rule) => rule.default_option_id)
        .filter((optionId): optionId is string => optionId !== undefined),
    )
    const grade = verifiedFacts.length > 0 ? 'E2' : 'E1'
    if (defaults.size > 0) {
      if (defaults.size !== 1 || !defaults.has(answerOption.id))
        return ownerRequired(input, '提案没有采用委托规则声明的可逆默认')
      return finish(
        makeResolution(
          input,
          'delegated',
          grade,
          grade === 'E2'
            ? `提案结合实时事实与委托策略 ${policyLabel} 通过 ${grade} 接纳`
            : `提案采用委托策略 ${policyLabel} 的可逆默认`,
          [...matchedPolicyRefs, ...supportingDecisionRefs],
          {
            answer_option_id: answerOption.id,
            answer: answerOption.text,
            ...(primaryPolicy === undefined ? {} : { policy: primaryPolicy }),
            validity_conditions: [
              ...policyValidityConditions,
              'request impact remains reversible',
              ...supportingDecisionRefs.map(
                (ref) => `project_decision:${ref.id}@${ref.version} remains active`,
              ),
              ...factConditions,
            ],
          },
        ),
      )
    }

    if (approvalRequest) return ownerRequired(input, '审批类委托缺少默认选项，须由人工确认')
    if (rollbackPlan === '' || (validationPlan === '' && input.proposal.assumptions.length === 0)) {
      return ownerRequired(
        input,
        '无默认选项的可逆委托提案必须提供可验证假设或验证计划以及回退方式',
        matchedPolicyRefs,
      )
    }
    return finish(
      makeResolution(
        input,
        'delegated',
        grade,
        `提案基于可验证假设与回退方式并通过委托策略 ${policyLabel}（${grade}）放行`,
        [...matchedPolicyRefs, ...supportingDecisionRefs],
        {
          answer_option_id: answerOption.id,
          answer: answerOption.text,
          ...(primaryPolicy === undefined ? {} : { policy: primaryPolicy }),
          validity_conditions: [
            ...policyValidityConditions,
            'request impact remains reversible',
            ...supportingDecisionRefs.map(
              (ref) => `project_decision:${ref.id}@${ref.version} remains active`,
            ),
            ...factConditions,
            ...planConditions,
          ],
        },
      ),
    )
  }

  if (
    !approvalRequest &&
    input.request.impact.reversibility === 'reversible' &&
    verifiedFacts.length > 0 &&
    supportingDecisionRefs.length > 0 &&
    rollbackPlan !== '' &&
    (validationPlan !== '' || input.proposal.assumptions.length > 0)
  ) {
    return finish(
      makeResolution(
        input,
        'delegated',
        'E2',
        '提案绑定精确观测事实与作用域匹配的项目决定，且具备可验证假设与回退方式（E2）',
        supportingDecisionRefs,
        {
          answer_option_id: answerOption.id,
          answer: answerOption.text,
          validity_conditions: [
            ...supportingDecisionRefs.map(
              (ref) => `project_decision:${ref.id}@${ref.version} remains active`,
            ),
            'request impact remains reversible',
            ...factConditions,
            ...planConditions,
          ],
        },
      ),
    )
  }

  return ownerRequired(input, '没有可验证的 E3/E2 决定或 E1 委托策略依据')
}

export interface DeterministicFulfillmentInput
  extends Omit<DecisionAcceptanceInput, 'proposal' | 'authenticated_caller'> {
  readonly forRecheck?: boolean
}

/**
 * 纯函数确定性 E3 兑现检查：当且仅当存在唯一有效且作用域精确匹配的 `owner_confirmed`
 * 项目决定、策略门禁不阻塞且满足控制状态与预算时，直接生成 `delegated / E3 / actor.type='policy'`
 * 决议，无需等待或依赖模型提案。
 */
export function evaluateDeterministicDecisionFulfillment(
  input: DeterministicFulfillmentInput,
): Result<DecisionResolution | null> {
  const request = validateDecisionRequest(input.request)
  if (!request.ok) return request
  for (const trustedDecision of input.decisions) {
    const checkedDecision = validateProjectDecision(trustedDecision)
    if (!checkedDecision.ok) return checkedDecision
  }
  for (const candidate of candidatePolicies(input)) {
    const checkedPolicy = validateDelegationPolicy(candidate)
    if (!checkedPolicy.ok) return checkedPolicy
  }
  if (!UUID.test(input.resolution_id))
    return err(makeError('SCHEMA_VIOLATION', 'resolution_id 不是 UUID'))
  const now = timestamp(input.now)
  if (now === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))

  const forRecheck = input.forRecheck === true
  if (
    forRecheck
      ? input.request.status !== 'RESOLVED'
      : input.request.status !== 'OPEN' && input.request.status !== 'PROCESSING'
  )
    return { ok: true, value: null }
  if (decisionRequestDigest(input.request) !== input.request.input_digest)
    return { ok: true, value: null }
  if (!forRecheck && input.request.expires_at !== undefined) {
    const expiresAt = timestamp(input.request.expires_at)
    if (expiresAt === null) return err(makeError('SCHEMA_VIOLATION', 'expires_at 不是合法时间'))
    if (now >= expiresAt) return { ok: true, value: null }
  }
  if (
    input.control.state !== 'active' ||
    !input.control.task_active ||
    !input.control.budget_available
  )
    return { ok: true, value: null }

  if (input.request.kind === 'approval') return { ok: true, value: null }
  const isScopeExpansion =
    input.request.constraints.some((item) => item.startsWith('scope_expansion:')) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(input.request.action_category) ||
    /(?:^|[._:/-])scope[._:/-]?expan/i.test(input.request.decision_key)
  if (isScopeExpansion) return { ok: true, value: null }

  const applicable = evaluateApplicableProjectDecisions(input.request, input.decisions, now)
  if (
    applicable.status !== 'unique_select' ||
    applicable.selectedOptionId === undefined ||
    applicable.selectedOptionText === undefined
  ) {
    return { ok: true, value: null }
  }

  const verifiedFacts = (input.observed_facts ?? []).filter(
    (fact) =>
      fact.fresh &&
      fact.project_id === input.request.project_id &&
      GIT_SHA.test(fact.commit_sha) &&
      SHA256.test(fact.digest),
  )
  const literalDecisionMap = new Map<string, ProjectDecision>()
  for (const decision of [...applicable.selectedDecisions, ...applicable.excludeDecisions]) {
    literalDecisionMap.set(`${decision.id}:${decision.version}`, decision)
  }
  const literalDecisionRefs = [...literalDecisionMap.values()].map((decision) =>
    authorityRef('project_decision', decision.id, decision.version),
  )
  const effectiveEvidence = new Set([
    ...(input.available_evidence ?? []),
    ...(verifiedFacts.length > 0 ? ['observed_facts'] : []),
    'project_decision',
  ])

  const activePolicies = candidatePolicies(input)
    .filter((candidate) => usablePolicy(candidate, input.request.project_id, now) !== null)
    .filter((candidate) => candidate.project_id === input.request.project_id)
  const gateMatches = activePolicies.map((candidate) => ({
    policy: candidate,
    rules: candidate.rules.filter((rule) => policyRuleMatches(rule, input.request)),
  }))
  if (gateMatches.some((entry) => strictestMode(entry.rules) === 'deny' && entry.rules.length > 0))
    return { ok: true, value: null }
  if (
    gateMatches.some(
      (entry) => strictestMode(entry.rules) === 'owner_required' && entry.rules.length > 0,
    )
  )
    return { ok: true, value: null }
  for (const entry of gateMatches) {
    for (const rule of entry.rules) {
      if (delegatedRuleGateError(rule, input, effectiveEvidence) !== null) {
        return { ok: true, value: null }
      }
    }
  }

  const resolution: DecisionResolution = {
    schema_version: '1.0',
    id: input.resolution_id,
    request_id: input.request.id,
    request_revision: input.request.revision,
    input_digest: input.request.input_digest,
    disposition: 'delegated',
    answer_option_id: applicable.selectedOptionId,
    answer: applicable.selectedOptionText,
    rationale: '仍有效且作用域精确匹配的唯一 owner_confirmed 项目决定已由控制面确定性兑现（E3）',
    evidence_grade: 'E3',
    basis_refs: literalDecisionRefs.map((ref) => ({ ...ref })),
    actor: { type: 'policy', authenticated_id: 'keel.decision-acceptor' },
    authority_refs: literalDecisionRefs.map((ref) => ({ ...ref })),
    validity_conditions: literalDecisionRefs.map(
      (ref) => `project_decision:${ref.id}@${ref.version} remains active`,
    ),
    ...(input.request.observed_memory_epoch === undefined
      ? {}
      : { memory_epoch: input.request.observed_memory_epoch }),
    context_digest: sha256CanonicalJson({
      request_id: input.request.id,
      request_revision: input.request.revision,
      input_digest: input.request.input_digest,
      authority_refs: literalDecisionRefs,
      answer_option_id: applicable.selectedOptionId,
      deterministic: true,
      control: input.control,
      now: input.now,
    }),
    resolved_at: input.now,
  }
  return validateDecisionResolution(resolution)
}
