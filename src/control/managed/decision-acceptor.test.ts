import { describe, expect, it } from 'vitest'
import type {
  DecisionRequest,
  DelegationPolicyVersion,
  ProjectDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import {
  acceptDecision,
  type DecisionAcceptanceInput,
  evaluateDeterministicDecisionFulfillment,
} from './decision-acceptor.js'
import {
  evaluateApplicableProjectDecisions,
  evaluateOptionPromotionEligibility,
  evaluateRequestPromotionEligibility,
} from './decision-applicability.js'
import {
  decisionRequestDigest,
  validateTianwenDecision,
  validateTianwenProposal,
} from './decision-protocol.js'

const NOW = '2026-11-11T00:00:00.000Z'
const PAST = '2026-11-01T00:00:00.000Z'
const FUTURE = '2026-12-01T00:00:00.000Z'
const PROJECT_A = '11111111-1111-4111-8111-111111111111'
const PROJECT_B = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const RESOLUTION_ID = '99999999-9999-4999-8999-999999999999'
const DECISION_ID = '44444444-4444-4444-8444-444444444444'
const POLICY_ID = '55555555-5555-4555-8555-555555555555'

const OPTIONS: DecisionRequest['options'] = [
  { id: 'zh', text: '中文' },
  { id: 'en', text: '英文' },
]

function request(over: Partial<DecisionRequest> = {}): DecisionRequest {
  const value: DecisionRequest = {
    schema_version: '1.0',
    id: REQUEST_ID,
    revision: 1,
    idempotency_key: 'managed-decision:test',
    project_id: PROJECT_A,
    repo_id: PROJECT_A,
    decision_key: 'report.language',
    kind: 'preference',
    question: '报告使用哪种语言？',
    options: OPTIONS,
    constraints: [],
    missing_information: [],
    impact: {
      environment: 'local',
      reversibility: 'reversible',
      affected_resources: ['docs/report.md'],
    },
    action_category: 'write_file',
    input_digest: '',
    status: 'OPEN',
    created_at: PAST,
    expires_at: FUTURE,
    ...over,
  }
  value.input_digest = over.input_digest ?? decisionRequestDigest(value)
  return value
}

function decision(over: Partial<ProjectDecision> = {}): ProjectDecision {
  return {
    schema_version: '1.0',
    id: DECISION_ID,
    project_id: PROJECT_A,
    decision_key: 'report.language',
    version: 1,
    statement: '项目报告使用中文。',
    selected_option_id: 'zh',
    options: OPTIONS,
    scope: {
      decision_kinds: ['preference'],
      actions: ['write_file'],
      resource_selectors: ['docs/*'],
      environments: ['local'],
      reversibilities: ['reversible'],
    },
    source_type: 'owner_confirmed',
    source_ref: 'owner-message:1',
    created_by: 'owner',
    valid_from: PAST,
    created_at: PAST,
    ...over,
  }
}

function policy(over: Partial<DelegationPolicyVersion> = {}): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: POLICY_ID,
    policy_id: 'defaults.reversible',
    version: 1,
    project_id: PROJECT_A,
    approved_by_owner: 'owner',
    approved_at: PAST,
    valid_from: PAST,
    rules: [
      {
        id: 'report-language',
        decision_kinds: ['preference'],
        actions: ['write_file'],
        resource_selectors: ['docs/*'],
        environments: ['local'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
        default_option_id: 'zh',
      },
    ],
    created_at: PAST,
    ...over,
  }
}

function proposal(req: DecisionRequest, over: Partial<TianwenProposal> = {}): TianwenProposal {
  return {
    schema_version: '1.0',
    request_id: req.id,
    request_revision: req.revision,
    input_digest: req.input_digest,
    recommendation: 'answer',
    answer_option_id: 'zh',
    rationale: '依据项目决定',
    claimed_evidence_grade: 'E3',
    basis_refs: [],
    observed_fact_refs: [],
    assumptions: [],
    alternatives: [],
    unresolved_conflicts: [],
    missing_authority: [],
    ...over,
  }
}

function input(over: Partial<DecisionAcceptanceInput> = {}): DecisionAcceptanceInput {
  const req = over.request ?? request()
  return {
    request: req,
    proposal: proposal(req),
    resolution_id: RESOLUTION_ID,
    now: NOW,
    authenticated_caller: {
      actor_type: 'tianwen',
      authenticated_id: 'tianwen-service',
      source: 'model_proposal',
    },
    decisions: [],
    policy: null,
    control: { state: 'active', task_active: true, budget_available: true },
    ...over,
  }
}

describe('确定性决策接纳器', () => {
  it('E3：模型自报 E0 不降级，可信明确决定仍按 E3 接纳', () => {
    const req = request()
    const p = proposal(req, {
      claimed_evidence_grade: 'E0',
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [decision()] }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.disposition).toBe('delegated')
    expect(result.value.evidence_grade).toBe('E3')
    expect(result.value.authority_refs).toEqual([
      { kind: 'project_decision', id: DECISION_ID, version: 1 },
    ])
    expect(result.value.answer).toBe('中文')
  })

  it('E1：模型自报 E3 不升级，只有委托默认时按 E1 接纳', () => {
    const req = request()
    const p = proposal(req, {
      claimed_evidence_grade: 'E3',
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [], policy: policy() }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.disposition).toBe('delegated')
    expect(result.value.evidence_grade).toBe('E1')
    expect(result.value.delegation_policy_id).toBe(POLICY_ID)
  })

  it('同一监督事实缺口不授予权限，也不会遮盖已撤销或显式拒绝的委托', () => {
    const req = request({ kind: 'recovery', action_category: 'supervisor_recovery' })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
      unresolved_conflicts: ['GitHub runner 的结果尚未确认'],
    })
    const base = policy()
    const grant = {
      ...base,
      rules: base.rules.map((rule) => ({
        ...rule,
        actions: ['supervisor_recovery'],
        decision_kinds: ['recovery'] as ['recovery'],
      })),
    }
    const evaluate = (proposalValue = p, projectPolicy = grant) =>
      acceptDecision(input({ request: req, proposal: proposalValue, policy: projectPolicy }))
    expect(evaluate({ ...p, unresolved_conflicts: [] })).toMatchObject({
      ok: true,
      value: { disposition: 'delegated' },
    })
    expect(evaluate()).toMatchObject({ ok: false, error: { kind: 'STALE_EVIDENCE' } })
    expect(evaluate({ ...p, missing_authority: ['缺少明确授权'] })).toMatchObject({
      ok: true,
      value: { disposition: 'owner_required' },
    })
    expect(evaluate(p, { ...grant, revoked_at: PAST })).toMatchObject({
      ok: true,
      value: { disposition: 'owner_required' },
    })
    expect(
      evaluate(p, {
        ...grant,
        rules: grant.rules.map((rule) => ({ ...rule, mode: 'deny' as const })),
      }),
    ).toMatchObject({ ok: true, value: { disposition: 'denied' } })
  })

  it('自称 E3 但没有任何可信引用 → owner_required', () => {
    const result = acceptDecision(input())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.disposition).toBe('owner_required')
    expect(result.value.evidence_grade).toBe('E0')
    expect(result.value.answer).toBeUndefined()
  })

  it('imported_candidate 不能冒充明确决定', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        decisions: [decision({ source_type: 'imported_candidate' })],
      }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('项目决定引用不存在时升级人工', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [] }))
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('同一 decision_key 的有效决定答案冲突时升级人工', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const conflict = decision({
      id: '88888888-8888-4888-8888-888888888888',
      version: 2,
      statement: '项目报告改用英文。',
      selected_option_id: 'en',
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [decision(), conflict] }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('同键多条有效决定答案一致时仍可按 E3 接纳', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const duplicate = decision({
      id: '88888888-8888-4888-8888-888888888888',
      version: 2,
      statement: '项目报告继续使用中文。',
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [decision(), duplicate] }),
    )
    expect(result.ok && result.value.disposition).toBe('delegated')
    expect(result.ok && result.value.evidence_grade).toBe('E3')
  })

  it('跨项目决定被拒绝', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        decisions: [decision({ project_id: PROJECT_B })],
      }),
    )
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it.each([
    ['过期', { valid_until: PAST }],
    ['撤销', { revoked_at: PAST, revoked_by: 'owner', revocation_reason: '不再适用' }],
    ['被替代', { superseded_by: POLICY_ID }],
  ])('项目决定%s时不得代答', (_label, over) => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [decision(over)] }))
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('请求 digest 被改时 fail closed', () => {
    const req = request()
    req.question = '同一个请求被篡改'
    const result = acceptDecision(input({ request: req, decisions: [decision()] }))
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('请求 revision 与提案不一致时 fail closed', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    req.revision = 2
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [decision()] }))
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('请求过期时 fail closed', () => {
    const req = request({ expires_at: PAST })
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [decision()] }))
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('伪造 actor/source 不产生代答', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        decisions: [decision()],
        authenticated_caller: {
          actor_type: 'human',
          authenticated_id: 'forged-owner',
          source: 'policy_default',
        },
      }),
    )
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('候选 payload 自带 actor 字段会被 schema 拒绝', () => {
    const req = request()
    const forged = {
      ...proposal(req),
      actor: { type: 'human', authenticated_id: 'forged-owner' },
    }
    expect(validateTianwenProposal(forged).ok).toBe(false)
  })

  it('策略 deny 即使存在 E3 决定也拒绝', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [
        { kind: 'project_decision', id: DECISION_ID, version: 1 },
        { kind: 'delegation_policy', id: POLICY_ID, version: 1 },
      ],
    })
    const deny = policy({
      rules: [
        {
          id: 'deny-report',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['docs/*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'deny',
        },
      ],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [decision()], policy: deny }),
    )
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('E1 不覆盖不可逆影响', () => {
    const req = request({
      impact: {
        environment: 'local',
        reversibility: 'partially_reversible',
        affected_resources: ['docs/report.md'],
      },
    })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const partial = policy({
      rules: [
        {
          id: 'partial',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['docs/*'],
          environments: ['local'],
          reversibility: 'partially_reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['partially_reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'zh',
        },
      ],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [], policy: partial }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it.each([
    ['过期', { valid_until: PAST }],
    ['撤销', { revoked_at: PAST, revoked_by: 'owner', revocation_reason: '授权结束' }],
  ])('委托策略%s时不得走 E1', (_label, over) => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [], policy: policy(over) }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('跨项目委托策略被拒绝', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        decisions: [],
        policy: policy({ project_id: PROJECT_B }),
      }),
    )
    expect(result.ok && result.value.disposition).toBe('denied')
  })

  it('委托策略引用版本不是当前可信版本时升级人工', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 2 }],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [], policy: policy() }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('相同选项 ID 但文案改变时旧决定不适用', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const changed = decision({
      options: [
        { id: 'zh', text: '简体中文' },
        { id: 'en', text: '英文' },
      ],
    })
    const result = acceptDecision(input({ request: req, proposal: p, decisions: [changed] }))
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('提案未采用策略默认时不静默改写答案', () => {
    const req = request()
    const p = proposal(req, {
      answer_option_id: 'en',
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const result = acceptDecision(
      input({ request: req, proposal: p, decisions: [], policy: policy() }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('未解决冲突或任务控制不允许时 fail closed', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
      unresolved_conflicts: ['两份决定冲突'],
    })
    const conflict = acceptDecision(input({ request: req, proposal: p, decisions: [decision()] }))
    expect(conflict.ok && conflict.value.disposition).toBe('owner_required')
    const pausedReq = request()
    const pausedProposal = proposal(pausedReq, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const paused = acceptDecision(
      input({
        request: pausedReq,
        proposal: pausedProposal,
        decisions: [decision()],
        control: { state: 'paused', task_active: true, budget_available: true },
      }),
    )
    expect(paused.ok && paused.value.disposition).toBe('denied')
  })

  it('同输入重复接纳得到深相等的决议', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const value = input({ request: req, proposal: p, decisions: [decision()] })
    const first = acceptDecision(value)
    const second = acceptDecision(value)
    expect(first).toEqual(second)
    expect(req.input_digest).toBe(decisionRequestDigest(req))
  })

  it('空资源列表和提案 request_id 不匹配都 fail closed', () => {
    const empty = request({
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: [] as unknown as [string, ...string[]],
      },
    })
    const result = acceptDecision(
      input({
        request: empty,
        proposal: proposal(empty, {
          basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
        }),
        policy: policy(),
      }),
    )
    expect(result.ok).toBe(false)

    const req = request()
    const forged = proposal(req, {
      request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
    })
    const denied = acceptDecision(
      input({ request: req, proposal: forged, decisions: [decision()] }),
    )
    expect(denied.ok && denied.value.disposition).toBe('denied')
  })

  it('多份委托策略取最严格处置，required_checks 不会被静默忽略', () => {
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const otherPolicy = policy({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      policy_id: 'other.defaults',
      rules: [
        {
          ...baseRule,
          id: 'other-rule',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          required_checks: ['review:security'],
        },
      ],
    })
    const owner = acceptDecision(
      input({
        request: req,
        proposal: p,
        policies: [policy(), otherPolicy],
      }),
    )
    expect(owner.ok && owner.value.disposition).toBe('owner_required')

    const denyPolicy = policy({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      policy_id: 'deny.defaults',
      rules: [{ ...baseRule, id: 'deny-all', mode: 'deny' }],
    })
    const denied = acceptDecision(
      input({
        request: req,
        proposal: p,
        policies: [policy(), denyPolicy],
      }),
    )
    expect(denied.ok && denied.value.disposition).toBe('denied')
  })

  it('approval 类问题可由精确委托默认代批，实际执行仍交网关复核', () => {
    const req = request({ kind: 'approval' })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy({
          rules: [
            {
              ...baseRule,
              decision_kinds: ['approval'],
              resource_selectors: ['docs/report.md'],
            },
          ],
        }),
      }),
    )
    expect(result.ok && result.value.disposition).toBe('delegated')
    if (result.ok) {
      expect(result.value.evidence_grade).toBe('E1')
      expect(result.value.answer_option_id).toBe('zh')
    }
  })

  it('approval 类问题不能使用通配资源授权', () => {
    const req = request({ kind: 'approval' })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy({
          rules: [
            {
              ...baseRule,
              decision_kinds: ['approval'],
              resource_selectors: ['*'],
            },
          ],
        }),
      }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('approval 类问题连前缀通配资源也不能授权', () => {
    const req = request({ kind: 'approval' })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const result = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy({
          rules: [
            {
              ...baseRule,
              decision_kinds: ['approval'],
            },
          ],
        }),
      }),
    )
    expect(result.ok && result.value.disposition).toBe('owner_required')
  })

  it('E2 核验精确绑定的 observed_fact_refs 并放行，伪造或过期引用被拒绝/升级', () => {
    const commitSha = 'a'.repeat(40)
    const digest = 'b'.repeat(64)
    const ref = `stage:verify:11111111-1111-4111-8111-111111111111@${digest}`
    const req = request()
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
      observed_fact_refs: [ref],
      validation_plan: 'pnpm run check',
      rollback_plan: 'git revert HEAD',
    })
    const accepted = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy(),
        observed_facts: [
          {
            ref,
            commit_sha: commitSha,
            path: 'stage/verify',
            digest,
            project_id: PROJECT_A,
            fresh: true,
          },
        ],
      }),
    )
    expect(accepted.ok && accepted.value.disposition).toBe('delegated')
    if (accepted.ok) {
      expect(accepted.value.evidence_grade).toBe('E2')
      expect(accepted.value.validity_conditions).toContain(`observed_fact:${ref}@${commitSha}`)
    }

    // 未在可信事实集出现的伪造引用 -> owner_required
    const forged = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy(),
        observed_facts: [],
      }),
    )
    expect(forged.ok && forged.value.disposition).toBe('owner_required')

    // 过期事实 -> owner_required
    const stale = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy(),
        observed_facts: [
          {
            ref,
            commit_sha: commitSha,
            digest,
            project_id: PROJECT_A,
            fresh: false,
          },
        ],
      }),
    )
    expect(stale.ok && stale.value.disposition).toBe('owner_required')

    // 跨项目事实 -> denied
    const crossProject = acceptDecision(
      input({
        request: req,
        proposal: p,
        policy: policy(),
        observed_facts: [
          {
            ref,
            commit_sha: commitSha,
            digest,
            project_id: PROJECT_B,
            fresh: true,
          },
        ],
      }),
    )
    expect(crossProject.ok && crossProject.value.disposition).toBe('denied')
  })

  it('无写死 default_option_id 的可逆工程决策在具备假设/验证与回退方式时放行，缺少回退时阻断', () => {
    const req = request()
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const ruleWithoutDefault = {
      ...baseRule,
    }
    delete (ruleWithoutDefault as { default_option_id?: string }).default_option_id
    const flexiblePolicy = policy({ rules: [ruleWithoutDefault] })
    const ref = `git:${'c'.repeat(40)}:diff@${'d'.repeat(64)}`
    const validProposal = proposal(req, {
      answer_option_id: 'en',
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
      observed_fact_refs: [ref],
      assumptions: ['文档面向国际合作者'],
      validation_plan: '检查翻译后结构一致性',
      rollback_plan: '回退本次提交并改用中文模板',
    })
    const okResult = acceptDecision(
      input({
        request: req,
        proposal: validProposal,
        policy: flexiblePolicy,
        observed_facts: [
          {
            ref,
            commit_sha: 'c'.repeat(40),
            digest: 'd'.repeat(64),
            project_id: PROJECT_A,
            fresh: true,
          },
        ],
      }),
    )
    expect(okResult.ok && okResult.value.disposition).toBe('delegated')
    if (okResult.ok) {
      expect(okResult.value.evidence_grade).toBe('E2')
      expect(okResult.value.answer_option_id).toBe('en')
    }

    const noRollback = proposal(req, {
      answer_option_id: 'en',
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
      assumptions: ['仅做假设，无回退计划'],
    })
    const blocked = acceptDecision(
      input({
        request: req,
        proposal: noRollback,
        policy: flexiblePolicy,
      }),
    )
    expect(blocked.ok && blocked.value.disposition).toBe('owner_required')
  })

  it('decision-acceptor 校验真实 max_cost_usd / max_tokens 与 required_evidence', () => {
    const req = request()
    const baseRule = policy().rules[0]
    if (baseRule === undefined) throw new Error('expected base rule')
    const budgeted = policy({
      rules: [
        {
          ...baseRule,
          budget_limits: { max_tokens: 500, max_cost_usd: 0.5 },
          required_evidence: ['verify'],
        },
      ],
    })
    const p = proposal(req, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    expect(
      acceptDecision(
        input({
          request: req,
          proposal: p,
          policy: budgeted,
          budget_usage: { tokens: 200, cost_usd: 0.2 },
          available_evidence: ['verify'],
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'delegated' } })

    expect(
      acceptDecision(
        input({
          request: req,
          proposal: p,
          policy: budgeted,
          budget_usage: { tokens: 900, cost_usd: 0.2 },
          available_evidence: ['verify'],
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })

    expect(
      acceptDecision(
        input({
          request: req,
          proposal: p,
          policy: budgeted,
          budget_usage: { tokens: 200, cost_usd: 0.2 },
          available_evidence: [],
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })

    // 普通决策即使传入 allow_conservative_unobservable_budget 也不得跳过缺失用量校验
    expect(
      acceptDecision(
        input({
          request: req,
          proposal: p,
          policy: budgeted,
          budget_usage: { tokens: null, cost_usd: null },
          available_evidence: ['verify'],
          allow_conservative_unobservable_budget: true,
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })

    const supervisorReq = request({ action_category: 'supervisor_recovery' })
    const supervisorProp = proposal(supervisorReq, {
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const supervisorBudgeted = policy({
      rules: [
        {
          ...baseRule,
          actions: ['supervisor_recovery'],
          budget_limits: { max_tokens: 500, max_cost_usd: 0.5 },
          required_evidence: ['verify'],
        },
      ],
    })

    // 未开启保守兜底标记时，supervisor_recovery 同样拒绝缺失用量
    expect(
      acceptDecision(
        input({
          request: supervisorReq,
          proposal: supervisorProp,
          policy: supervisorBudgeted,
          budget_usage: { tokens: null, cost_usd: null },
          available_evidence: ['verify'],
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })

    // 显式保守兜底且策略上限 > 0 时允许 supervisor_recovery，上限为 0 或超限仍拒绝
    expect(
      acceptDecision(
        input({
          request: supervisorReq,
          proposal: supervisorProp,
          policy: supervisorBudgeted,
          budget_usage: { tokens: null, cost_usd: null },
          available_evidence: ['verify'],
          allow_conservative_unobservable_budget: true,
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'delegated' } })

    expect(
      acceptDecision(
        input({
          request: supervisorReq,
          proposal: supervisorProp,
          policy: supervisorBudgeted,
          budget_usage: { tokens: 900, cost_usd: 0.2 },
          available_evidence: ['verify'],
          allow_conservative_unobservable_budget: true,
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })

    const zeroCostPolicy = policy({
      rules: [
        {
          ...baseRule,
          actions: ['supervisor_recovery'],
          budget_limits: { max_tokens: 500, max_cost_usd: 0 },
          required_evidence: ['verify'],
        },
      ],
    })
    expect(
      acceptDecision(
        input({
          request: supervisorReq,
          proposal: supervisorProp,
          policy: zeroCostPolicy,
          budget_usage: { tokens: null, cost_usd: null },
          available_evidence: ['verify'],
          allow_conservative_unobservable_budget: true,
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })
  })

  it('校验 TianwenDecision / TianwenProposal 的可选 operator_summary 并拒绝自动代批 scope 扩圈', () => {
    const req = request({
      kind: 'design',
      decision_key: 'ticket.execute.scope_expansion',
      action_category: 'workflow_scope_expansion',
      constraints: ['scope_expansion:expandable'],
      options: [
        { id: 'option-1', text: '批准将当前节点 scope_paths 扩展至 [src/app.ts] 并继续执行' },
        { id: 'option-2', text: '停止并等待人工处理' },
      ],
    })
    const validDecision = {
      recommendation: 'answer',
      answer_option_id: 'option-1',
      operator_summary:
        '任务需要修改 src/app.ts，但当前权限仅允许修改 docs/；请决定是否扩大修改范围。',
      rationale: '详细审计：workflow 允许 [docs, src]，节点仅绑定 [docs]。',
      basis_refs: [],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
    }
    expect(validateTianwenDecision(validDecision).ok).toBe(true)
    expect(validateTianwenDecision({ ...validDecision, operator_summary: '' }).ok).toBe(false)
    expect(
      validateTianwenDecision({ ...validDecision, operator_summary: 'x'.repeat(401) }).ok,
    ).toBe(false)

    const p = proposal(req, {
      operator_summary: validDecision.operator_summary,
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    expect(validateTianwenProposal(p).ok).toBe(true)
    const { operator_summary: _omitted, ...legacyProposal } = p
    expect(validateTianwenProposal(legacyProposal).ok).toBe(true)

    const baseRule = policy().rules[0]
    if (!baseRule) throw new Error('missing base rule')
    const matchingPolicy = policy({
      rules: [
        {
          ...baseRule,
          id: 'allow-scope-delegate',
          mode: 'delegated',
          decision_kinds: ['design'],
          actions: ['workflow_scope_expansion'],
          environments: ['local'],
          reversibility: 'reversible',
          resource_selectors: ['*'],
          default_option_id: 'option-1',
        },
      ],
    })
    expect(
      acceptDecision(
        input({
          request: req,
          proposal: p,
          policy: matchingPolicy,
        }),
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })
  })

  it('#551：相反提案即使带同键决定引用与已验证 observed_facts 也必须 owner_required，且未引用决定时同样拦截 E1 覆盖', () => {
    const req = request()
    const factSha = 'a'.repeat(40)
    const factDigest = 'b'.repeat(64)
    const explicitZh = decision({
      id: DECISION_ID,
      selected_option_id: 'zh',
      statement: '使用中文',
    })
    const oppositeWithFacts = proposal(req, {
      answer_option_id: 'en',
      basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
      observed_fact_refs: [`git:${factSha}:verify`],
      validation_plan: '检查文档语言一致性',
      rollback_plan: '回退至中文模板',
    })
    const factRes = acceptDecision(
      input({
        request: req,
        proposal: oppositeWithFacts,
        decisions: [explicitZh],
        observed_facts: [
          {
            ref: `git:${factSha}:verify`,
            commit_sha: factSha,
            digest: factDigest,
            project_id: PROJECT_A,
            fresh: true,
          },
        ],
      }),
    )
    expect(factRes.ok).toBe(true)
    if (factRes.ok) {
      expect(factRes.value.disposition).toBe('owner_required')
      expect(factRes.value.answer).toBeUndefined()
    }

    // 仅引用委托默认 en、故意省略 project_decision 引用，同样被全量 owner_confirmed 决定阻断
    const enDefaultPolicy = policy({
      rules: [
        {
          id: 'default-en',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['docs/*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: { environments: ['local'], reversibilities: ['reversible'] },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'en',
        },
      ],
    })
    const omittedRef = proposal(req, {
      answer_option_id: 'en',
      basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
    })
    const policyRes = acceptDecision(
      input({
        request: req,
        proposal: omittedRef,
        decisions: [explicitZh],
        policy: enDefaultPolicy,
      }),
    )
    expect(policyRes.ok && policyRes.value.disposition).toBe('owner_required')

    // 重排选项后按唯一文本仍可命中，文案漂移则 fail closed
    const reorderedReq = request({
      options: [
        { id: 'opt-first', text: '英文' },
        { id: 'opt-second', text: '中文' },
      ],
    })
    const reorderedMatch = acceptDecision(
      input({
        request: reorderedReq,
        proposal: proposal(reorderedReq, { answer_option_id: 'opt-second', basis_refs: [] }),
        decisions: [
          decision({
            id: DECISION_ID,
            selected_option_id: 'option-1',
            options: [
              { id: 'option-1', text: '中文' },
              { id: 'option-2', text: '英文' },
            ],
          }),
        ],
      }),
    )
    expect(reorderedMatch.ok).toBe(true)
    if (reorderedMatch.ok) {
      expect(reorderedMatch.value.disposition).toBe('delegated')
      expect(reorderedMatch.value.evidence_grade).toBe('E3')
      expect(reorderedMatch.value.answer_option_id).toBe('opt-second')
    }

    const driftedReq = request({
      options: [
        { id: 'zh', text: '简体中文与繁体混排' },
        { id: 'en', text: '英文' },
      ],
    })
    const driftedRes = acceptDecision(
      input({
        request: driftedReq,
        proposal: proposal(driftedReq, { answer_option_id: 'zh', basis_refs: [] }),
        decisions: [explicitZh],
      }),
    )
    expect(driftedRes.ok && driftedRes.value.disposition).toBe('owner_required')
  })

  it('#551/#559：exclude 极性禁止被排除选项并允许剩余合法选择，确定性 E3 兑现遵循所有安全边界', () => {
    const threeReq = request({
      options: [
        { id: 'opt-legacy', text: '旧格式' },
        { id: 'opt-json', text: 'JSON' },
        { id: 'opt-md', text: 'Markdown' },
      ],
    })
    const baseScope = decision().scope
    const excludeLegacy = decision({
      id: DECISION_ID,
      selected_option_id: 'opt-legacy',
      options: threeReq.options,
      statement: '不用旧格式',
      scope: { ...baseScope, polarity: 'exclude' },
    })
    const jsonDefaultPolicy = policy({
      rules: [
        {
          id: 'default-json',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['docs/*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: { environments: ['local'], reversibilities: ['reversible'] },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'opt-json',
        },
      ],
    })
    // 尝试选择被 exclude 的选项必须拦截
    const resurrect = acceptDecision(
      input({
        request: threeReq,
        proposal: proposal(threeReq, {
          answer_option_id: 'opt-legacy',
          basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
        }),
        decisions: [excludeLegacy],
        policy: jsonDefaultPolicy,
      }),
    )
    expect(resurrect.ok && resurrect.value.disposition).toBe('owner_required')

    // 多个剩余选项时，纯 exclude 不得擅自确定性代答；但结合有效委托默认选择未排除项时可通过
    const detOnlyExclude = evaluateDeterministicDecisionFulfillment({
      request: threeReq,
      resolution_id: RESOLUTION_ID,
      now: NOW,
      decisions: [excludeLegacy],
      policies: [jsonDefaultPolicy],
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(detOnlyExclude).toEqual({ ok: true, value: null })

    const pickRemaining = acceptDecision(
      input({
        request: threeReq,
        proposal: proposal(threeReq, {
          answer_option_id: 'opt-json',
          basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
        }),
        decisions: [excludeLegacy],
        policy: jsonDefaultPolicy,
      }),
    )
    expect(pickRemaining.ok && pickRemaining.value.disposition).toBe('delegated')

    // unique_select 满足条件时直接确定性兑现 E3 / actor.type='policy'；approval 与 deny 策略保持阻断
    const req = request()
    const explicitZh = decision({ id: DECISION_ID, selected_option_id: 'zh' })
    const fulfilled = evaluateDeterministicDecisionFulfillment({
      request: req,
      resolution_id: RESOLUTION_ID,
      now: NOW,
      decisions: [explicitZh],
      policies: [],
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(fulfilled.ok).toBe(true)
    if (fulfilled.ok) {
      expect(fulfilled.value).toMatchObject({
        disposition: 'delegated',
        evidence_grade: 'E3',
        answer_option_id: 'zh',
        answer: '中文',
        actor: { type: 'policy' },
      })
    }

    const approvalReq = request({ kind: 'approval', action_category: 'merge_pr' })
    const blockedApproval = evaluateDeterministicDecisionFulfillment({
      request: approvalReq,
      resolution_id: RESOLUTION_ID,
      now: NOW,
      decisions: [
        decision({
          id: DECISION_ID,
          selected_option_id: 'zh',
          scope: {
            ...baseScope,
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
          },
        }),
      ],
      policies: [],
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(blockedApproval).toEqual({ ok: true, value: null })

    const acceptWildcardApproval = acceptDecision(
      input({
        request: approvalReq,
        proposal: proposal(approvalReq, {
          basis_refs: [{ kind: 'project_decision', id: DECISION_ID, version: 1 }],
        }),
        decisions: [
          decision({
            id: DECISION_ID,
            selected_option_id: 'zh',
            scope: {
              ...baseScope,
              decision_kinds: ['approval'],
              actions: ['merge_pr'],
            },
          }),
        ],
      }),
    )
    expect(acceptWildcardApproval.ok && acceptWildcardApproval.value.disposition).toBe(
      'owner_required',
    )

    const scopeFollowupReq = request({
      kind: 'design',
      decision_key: 'ticket.execute.scope_expansion',
      action_category: 'workflow_scope_expansion',
      constraints: ['scope_expansion:expandable', 'scope_expansion:repo_followup_eligible'],
    })
    expect(
      evaluateDeterministicDecisionFulfillment({
        request: scopeFollowupReq,
        resolution_id: RESOLUTION_ID,
        now: NOW,
        decisions: [
          decision({
            id: DECISION_ID,
            decision_key: 'ticket.execute.scope_expansion',
            selected_option_id: 'zh',
            scope: {
              ...baseScope,
              decision_kinds: ['design'],
              actions: ['workflow_scope_expansion'],
            },
          }),
        ],
        policies: [policy()],
        control: { state: 'active', task_active: true, budget_available: true },
      }),
    ).toEqual({ ok: true, value: null })
  })

  it('exclude 排除决定：二选一坍缩为 unique_select 且附 exclude 权威引用，三选一保留 constrained 不擅自推定', () => {
    const excludeCsvDecision = decision({
      id: DECISION_ID,
      decision_key: 'export.format',
      statement: '本项目导出一律不用旧格式 CSV',
      selected_option_id: 'csv',
      options: [
        { id: 'csv', text: '旧格式 CSV' },
        { id: 'parquet', text: '新格式 Parquet' },
      ],
      scope: {
        decision_kinds: ['preference'],
        actions: ['write_file'],
        resource_selectors: ['exports/*'],
        environments: ['local'],
        reversibilities: ['reversible'],
        polarity: 'exclude',
      },
    })

    // 1. 二选一业务项 + 1 项 stop_and_wait 控制项：排除 csv 后仅剩 parquet 一个业务选项，应转为 unique_select
    const binaryReq = request({
      decision_key: 'export.format',
      question: '导出文件使用哪种格式？',
      options: [
        { id: 'csv', text: '旧格式 CSV' },
        { id: 'parquet', text: '新格式 Parquet' },
        { id: 'stop', text: '停止并等待人工处理', control_effect: 'stop_and_wait' },
      ],
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['exports/daily.parquet'],
      },
    })
    const binaryApplicable = evaluateApplicableProjectDecisions(
      binaryReq,
      [excludeCsvDecision],
      Date.parse(NOW),
    )
    expect(binaryApplicable.status).toBe('unique_select')
    expect(binaryApplicable.selectedOptionId).toBe('parquet')
    expect(binaryApplicable.excludeDecisions.map((d) => d.id)).toEqual([DECISION_ID])

    const fulfilled = evaluateDeterministicDecisionFulfillment({
      request: binaryReq,
      resolution_id: RESOLUTION_ID,
      now: NOW,
      decisions: [excludeCsvDecision],
      policies: [policy()],
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(fulfilled.ok).toBe(true)
    if (!fulfilled.ok || fulfilled.value === null) return
    expect(fulfilled.value.answer_option_id).toBe('parquet')
    expect(fulfilled.value.authority_refs).toEqual(
      expect.arrayContaining([{ kind: 'project_decision', id: DECISION_ID, version: 1 }]),
    )

    // 2. 三选一业务项：排除 csv 后仍剩 json 和 parquet，必须保持 constrained，绝不擅自推定唯一答案
    const ternaryReq = request({
      decision_key: 'export.format',
      question: '导出文件使用哪种格式？',
      options: [
        { id: 'csv', text: '旧格式 CSV' },
        { id: 'json', text: 'JSON' },
        { id: 'parquet', text: '新格式 Parquet' },
      ],
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['exports/daily.parquet'],
      },
    })
    const ternaryApplicable = evaluateApplicableProjectDecisions(
      ternaryReq,
      [excludeCsvDecision],
      Date.parse(NOW),
    )
    expect(ternaryApplicable.status).toBe('constrained')
    expect(ternaryApplicable.excludedOptionIds).toEqual(['csv'])

    const exportPolicy = policy({
      rules: [
        {
          id: 'report-language',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['exports/*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'parquet',
        },
      ],
    })
    const rejectExcluded = acceptDecision(
      input({
        request: ternaryReq,
        proposal: proposal(ternaryReq, {
          answer_option_id: 'csv',
          rationale: '历史习惯',
          basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
        }),
        decisions: [excludeCsvDecision],
        policy: exportPolicy,
      }),
    )
    expect(rejectExcluded.ok && rejectExcluded.value.disposition).toBe('owner_required')

    const acceptSurviving = acceptDecision(
      input({
        request: ternaryReq,
        proposal: proposal(ternaryReq, {
          answer_option_id: 'parquet',
          rationale: '避开被排除的 CSV',
          basis_refs: [{ kind: 'delegation_policy', id: POLICY_ID, version: 1 }],
        }),
        decisions: [excludeCsvDecision],
        policy: exportPolicy,
      }),
    )
    expect(acceptSurviving.ok).toBe(true)
    if (!acceptSurviving.ok) return
    expect(acceptSurviving.value.answer_option_id).toBe('parquet')
    expect(acceptSurviving.value.authority_refs).toEqual(
      expect.arrayContaining([{ kind: 'project_decision', id: DECISION_ID, version: 1 }]),
    )

    // 3. approval 请求与 approve_once / stop_and_wait / 红线 / 扩圈不可被提升或折叠为 unique_select
    const approvalReq = request({
      kind: 'approval',
      decision_key: 'release.confirm',
      options: [
        { id: 'deny', text: '拒绝' },
        { id: 'approve', text: '批准合并', control_effect: 'approve_once' },
      ],
    })
    expect(
      evaluateApplicableProjectDecisions(approvalReq, [excludeCsvDecision], Date.parse(NOW)).status,
    ).toBe('none')
    expect(
      evaluateRequestPromotionEligibility({
        kind: 'approval',
        decisionKey: 'release.confirm',
        actionCategory: 'write_file',
        constraints: [],
        affectedResources: ['docs/a.md'],
      }).promotable,
    ).toBe(false)
    expect(
      evaluateRequestPromotionEligibility({
        kind: 'preference',
        decisionKey: 'pr.merge',
        actionCategory: 'merge_pr.approval',
        constraints: [],
        affectedResources: ['docs/a.md'],
      }).promotable,
    ).toBe(false)
    expect(
      evaluateRequestPromotionEligibility({
        kind: 'preference',
        decisionKey: 'ticket.execute.scope_expansion',
        actionCategory: 'workflow_scope_expansion',
        constraints: ['scope_expansion:src/'],
        affectedResources: ['src/index.ts'],
      }).promotable,
    ).toBe(false)
    expect(
      evaluateRequestPromotionEligibility({
        kind: 'preference',
        decisionKey: 'workflow.ci',
        actionCategory: 'write_file',
        constraints: [],
        affectedResources: ['.github/workflows/ci.yml'],
      }).promotable,
    ).toBe(false)
    expect(
      evaluateRequestPromotionEligibility({
        kind: 'preference',
        decisionKey: 'must.stop.gate',
        actionCategory: 'write_file',
        constraints: [],
        affectedResources: ['docs/a.md'],
        mustStop: true,
      }).promotable,
    ).toBe(false)
    expect(
      evaluateOptionPromotionEligibility({ text: '批准合并', control_effect: 'approve_once' })
        .promotable,
    ).toBe(false)
    expect(
      evaluateOptionPromotionEligibility({
        text: '停止并等待人工处理',
        control_effect: 'stop_and_wait',
      }).promotable,
    ).toBe(false)
  })

  it('支持同时引用多条有效委托策略联合匹配，并严格保持 deny > owner_required > delegated（#686-24-A）', () => {
    const req = request()
    const policyBId = '66666666-6666-4666-8666-666666666666'
    const p1 = policy({ id: POLICY_ID, policy_id: 'pol.a', version: 1 })
    const p2 = policy({ id: policyBId, policy_id: 'pol.b', version: 1 })
    const bothAllow = acceptDecision(
      input({
        request: req,
        policies: [p1, p2],
        proposal: proposal(req, {
          basis_refs: [
            { kind: 'delegation_policy', id: p1.id, version: 1 },
            { kind: 'delegation_policy', id: p2.id, version: 1 },
          ],
        }),
      }),
    )
    expect(bothAllow.ok).toBe(true)
    if (!bothAllow.ok) return
    expect(bothAllow.value.disposition).toBe('delegated')
    expect(bothAllow.value.authority_refs).toEqual(
      expect.arrayContaining([
        { kind: 'delegation_policy', id: p1.id, version: 1 },
        { kind: 'delegation_policy', id: p2.id, version: 1 },
      ]),
    )
    expect(bothAllow.value.validity_conditions).toEqual(
      expect.arrayContaining([
        `delegation_policy:${p1.id}@1 remains active`,
        `delegation_policy:${p2.id}@1 remains active`,
      ]),
    )

    const baseRule = p1.rules[0]
    if (!baseRule) throw new Error('missing base rule')
    const p2Owner = policy({
      id: policyBId,
      policy_id: 'pol.b',
      version: 1,
      rules: [{ ...baseRule, mode: 'owner_required' }],
    })
    const ownerWins = acceptDecision(
      input({
        request: req,
        policies: [p1, p2Owner],
        proposal: proposal(req, {
          basis_refs: [
            { kind: 'delegation_policy', id: p1.id, version: 1 },
            { kind: 'delegation_policy', id: p2Owner.id, version: 1 },
          ],
        }),
      }),
    )
    expect(ownerWins.ok && ownerWins.value.disposition).toBe('owner_required')

    const p2Deny = policy({
      id: policyBId,
      policy_id: 'pol.b',
      version: 1,
      rules: [{ ...baseRule, mode: 'deny' }],
    })
    const denyWins = acceptDecision(
      input({
        request: req,
        policies: [p1, p2Deny],
        proposal: proposal(req, {
          basis_refs: [
            { kind: 'delegation_policy', id: p1.id, version: 1 },
            { kind: 'delegation_policy', id: p2Deny.id, version: 1 },
          ],
        }),
      }),
    )
    expect(denyWins.ok && denyWins.value.disposition).toBe('denied')
  })
})
