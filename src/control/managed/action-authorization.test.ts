import { afterAll, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { type ActionAuthorizationRequest, authorizeAction } from './action-authorization.js'

import { evaluateRequiredChecks } from './check-gateway.js'

afterAll(closePool)

const PROJECT = '11111111-1111-4111-8111-111111111111'
const POLICY = '22222222-2222-4222-8222-222222222222'

function request(overrides: Partial<ActionAuthorizationRequest> = {}): ActionAuthorizationRequest {
  return {
    project_id: PROJECT,
    action: 'push_and_pr',
    environment: 'production',
    reversibility: 'reversible',
    affected_resources: ['https://github.com/acme/widget.git', 'branch:ai/test'],
    now: '2026-11-11T00:00:00.000Z',
    ...overrides,
  }
}

function policy(
  overrides: Partial<DelegationPolicyVersion> = {},
  rule: Partial<DelegationPolicyVersion['rules'][number]> = {},
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: POLICY,
    policy_id: 'ticket-delivery',
    version: 1,
    project_id: PROJECT,
    approved_by_owner: 'owner',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
        ...rule,
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  } as unknown as DelegationPolicyVersion
}

describe('managed action authorization', () => {
  it('匹配 delegated 规则时返回策略版本与稳定摘要', () => {
    const first = authorizeAction(request(), [policy()])
    const second = authorizeAction(request(), [policy()])
    expect(first).toEqual(second)
    expect(first).toMatchObject({
      ok: true,
      policy_id: POLICY,
      policy_version: 1,
      rule_id: 'push-pr',
    })
    if (first.ok) expect(first.digest).toMatch(/^[a-f0-9]{64}$/)
  })

  it('撤销、替代或过期的策略不能授权', () => {
    expect(
      authorizeAction(request(), [policy({ revoked_at: '2026-11-10T00:00:00.000Z' })]).ok,
    ).toBe(false)
    expect(
      authorizeAction(request(), [
        policy({ superseded_by: '33333333-3333-4333-8333-333333333333' }),
      ]).ok,
    ).toBe(false)
    expect(
      authorizeAction(request(), [policy({ valid_until: '2026-11-10T00:00:00.000Z' })]).ok,
    ).toBe(false)
  })

  it('更严格的规则优先于 delegated', () => {
    const delegated = policy()
    const ownerRequired = policy(
      { id: '44444444-4444-4444-8444-444444444444', version: 2 },
      { id: 'owner', mode: 'owner_required' },
    )
    const denied = policy(
      { id: '55555555-5555-4555-8555-555555555555', version: 3 },
      { id: 'deny', mode: 'deny' },
    )
    expect(authorizeAction(request(), [delegated, ownerRequired])).toMatchObject({
      ok: false,
      restrictive: true,
    })
    expect(authorizeAction(request(), [delegated, denied])).toMatchObject({
      ok: false,
      restrictive: true,
    })
  })

  it('required_checks 随许可返回，required_evidence 按真实证据核验放行或拒绝', () => {
    expect(authorizeAction(request(), [policy({}, { required_checks: ['ci'] })])).toMatchObject({
      ok: true,
      required_checks: ['ci'],
    })
    expect(authorizeAction(request(), [policy({}, { required_evidence: ['diff'] })]).ok).toBe(false)
    expect(
      authorizeAction(request({ available_evidence: ['diff', 'verify'] }), [
        policy({}, { required_evidence: ['diff', 'verify'] }),
      ]),
    ).toMatchObject({ ok: true })
    expect(
      authorizeAction(request({ available_evidence: ['diff'] }), [
        policy({}, { required_evidence: ['diff', 'review'] }),
      ]),
    ).toMatchObject({ ok: false, restrictive: true })
  })

  it('多个匹配 delegated 规则的 required_checks 取并集', () => {
    const second = policy(
      { id: '66666666-6666-4666-8666-666666666666', version: 2 },
      { id: 'checks-2', required_checks: ['integration', 'ci'] },
    )
    expect(
      authorizeAction(request(), [policy({}, { required_checks: ['ci'] }), second]),
    ).toMatchObject({
      ok: true,
      required_checks: ['ci', 'integration'],
    })
  })

  it('项目门禁与委托门禁共同绑定到执行许可', () => {
    const policies = [policy({}, { required_checks: ['ci', 'frontend'] })]
    const withProject = authorizeAction(
      request({ project_required_checks: ['backend', 'frontend'] }),
      policies,
    )
    expect(withProject).toMatchObject({
      ok: true,
      required_checks: ['backend', 'ci', 'frontend'],
    })
    expect(withProject).not.toEqual(authorizeAction(request(), policies))
  })

  it('required_checks 并集超过 16 条时拒绝自动许可', () => {
    const first = policy(
      {},
      {
        required_checks: [
          'check-00',
          'check-01',
          'check-02',
          'check-03',
          'check-04',
          'check-05',
          'check-06',
          'check-07',
          'check-08',
          'check-09',
          'check-10',
          'check-11',
          'check-12',
          'check-13',
          'check-14',
          'check-15',
        ],
      },
    )
    const second = policy(
      { id: '77777777-7777-4777-8777-777777777777', version: 2 },
      { id: 'checks-2', required_checks: ['overflow'] },
    )
    expect(authorizeAction(request(), [first, second])).toMatchObject({
      ok: false,
      restrictive: true,
    })
  })

  it('资源、环境或可逆性不匹配时拒绝', () => {
    expect(
      authorizeAction(request({ affected_resources: ['https://github.com/acme/other.git'] }), [
        policy({}, { resource_selectors: ['https://github.com/acme/widget.git'] }),
      ]).ok,
    ).toBe(false)
    expect(authorizeAction(request({ environment: 'staging' }), [policy()]).ok).toBe(false)
    expect(authorizeAction(request({ reversibility: 'irreversible' }), [policy()]).ok).toBe(false)
  })

  it('不可逆动作即使匹配也不能靠通配授权自动许可', () => {
    const irreversible = policy(
      {},
      {
        reversibility: 'irreversible',
        resource_selectors: ['*'],
        impact_limits: {
          environments: ['production'],
          reversibilities: ['irreversible'],
          max_affected_resources: 8,
        },
      },
    )
    expect(
      authorizeAction(request({ reversibility: 'irreversible' }), [irreversible]),
    ).toMatchObject({
      ok: false,
      restrictive: true,
    })
  })

  it('高影响动作的前缀通配 selector 也不能自动许可', () => {
    const prefix = policy(
      {},
      {
        reversibility: 'partially_reversible',
        resource_selectors: ['https://github.com/acme/*'],
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 1,
        },
      },
    )
    expect(
      authorizeAction(
        request({
          reversibility: 'partially_reversible',
          affected_resources: ['https://github.com/acme/widget.git'],
        }),
        [prefix],
      ),
    ).toMatchObject({ ok: false, restrictive: true })
  })

  it('max_attempts 预算按已认领次数校验并固化进许可', () => {
    const limited = policy({}, { budget_limits: { max_attempts: 2 } })
    expect(authorizeAction(request({ attempts: 2 }), [limited])).toMatchObject({
      ok: true,
      budget: { max_attempts: 2 },
    })
    expect(authorizeAction(request({ attempts: 3 }), [limited])).toMatchObject({
      ok: false,
      restrictive: true,
    })
    expect(authorizeAction(request(), [limited])).toMatchObject({
      ok: false,
      restrictive: true,
    })
  })

  it('token/cost 预算按控制平面真实用量放行、缺失阻断或超限拒绝', () => {
    expect(
      authorizeAction(request(), [policy({}, { budget_limits: { max_tokens: 100 } })]).ok,
    ).toBe(false)
    expect(
      authorizeAction(request(), [policy({}, { budget_limits: { max_cost_usd: 1 } })]).ok,
    ).toBe(false)
    expect(
      authorizeAction(request({ usage: { tokens: null, cost_usd: 0.25 } }), [
        policy({}, { budget_limits: { max_tokens: 100 } }),
      ]),
    ).toMatchObject({ ok: false, restrictive: true })
    expect(
      authorizeAction(request({ usage: { tokens: 80, cost_usd: 0.4 } }), [
        policy({}, { budget_limits: { max_tokens: 100, max_cost_usd: 0.5 } }),
      ]),
    ).toMatchObject({
      ok: true,
      budget: { max_tokens: 100, max_cost_usd: 0.5 },
    })
    expect(
      authorizeAction(request({ usage: { tokens: 120, cost_usd: 0.4 } }), [
        policy({}, { budget_limits: { max_tokens: 100 } }),
      ]),
    ).toMatchObject({ ok: false, restrictive: true })
    expect(
      authorizeAction(request({ usage: { tokens: 80, cost_usd: 0.6 } }), [
        policy({}, { budget_limits: { max_cost_usd: 0.5 } }),
      ]),
    ).toMatchObject({ ok: false, restrictive: true })
  })

  it('merge_pr 在精确 delegated 规则下可授权，通配符或更严规则均拒绝', () => {
    const exactMergeRule = policy(
      {},
      {
        id: 'merge-pr-exact',
        actions: ['merge_pr'],
        resource_selectors: ['https://github.com/acme/widget.git', 'branch:ai/test'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
      },
    )
    const mergeReq = request({
      action: 'merge_pr',
      reversibility: 'partially_reversible',
    })
    expect(authorizeAction(mergeReq, [exactMergeRule])).toMatchObject({
      ok: true,
      policy_id: POLICY,
      rule_id: 'merge-pr-exact',
    })

    const wildcardMergeRule = policy(
      {},
      {
        id: 'merge-pr-wildcard',
        actions: ['merge_pr'],
        resource_selectors: ['https://github.com/acme/*', 'branch:ai/test'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
      },
    )
    expect(authorizeAction(mergeReq, [wildcardMergeRule])).toMatchObject({
      ok: false,
      restrictive: true,
    })

    const ownerOnlyMergeRule = policy(
      { id: '88888888-8888-4888-8888-888888888888', version: 2 },
      {
        id: 'merge-pr-owner',
        actions: ['merge_pr'],
        resource_selectors: ['https://github.com/acme/widget.git', 'branch:ai/test'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        mode: 'owner_required',
      },
    )
    expect(authorizeAction(mergeReq, [exactMergeRule, ownerOnlyMergeRule])).toMatchObject({
      ok: false,
      restrictive: true,
    })
  })

  it('#509 省略 max_affected_resources 时不限本地资源数，仍强制显式上限与外部写上界', () => {
    const resources70 = Array.from({ length: 70 }, (_, i) => `src/mod-${i}.ts`)
    const localReq = request({
      action: 'push_and_pr',
      environment: 'local',
      reversibility: 'reversible',
      affected_resources: resources70,
    })
    const unboundedLocalRule = policy(
      { id: '99999999-9999-4999-8999-999999999991' },
      {
        id: 'local-unbounded',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['src/*'],
        environments: ['local'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local'],
          reversibilities: ['reversible'],
        },
        required_evidence: [],
        required_checks: [],
      },
    )
    expect(authorizeAction(localReq, [unboundedLocalRule]).ok).toBe(true)

    const ownerLimitedRule = policy(
      { id: '99999999-9999-4999-8999-999999999992' },
      {
        id: 'local-owner-cap',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['src/*'],
        environments: ['local'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local'],
          reversibilities: ['reversible'],
          max_affected_resources: 30,
        },
        required_evidence: [],
        required_checks: [],
      },
    )
    expect(authorizeAction(localReq, [ownerLimitedRule]).ok).toBe(false)
  })
  it('#589 基线：required checks 的数组契约和并集上限可分别验证', async () => {
    const names = Array.from(
      { length: 17 },
      (_, index) => `check-${String(index).padStart(2, '0')}`,
    )
    const policyChecks = names.slice(0, 10)
    const projectAt16 = names.slice(8, 16)
    const projectAt17 = names.slice(9, 17)
    const policies = [policy({}, { required_checks: policyChecks })]
    expect(
      authorizeAction(request({ project_required_checks: projectAt16 }), policies),
    ).toMatchObject({
      ok: true,
      required_checks: names.slice(0, 16),
    })
    expect(
      authorizeAction(request({ project_required_checks: projectAt17 }), policies),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('17'),
    })

    const results = await asOwner(async (c) => {
      const current = await c.query<{ predicate: string }>(
        `SELECT pg_get_constraintdef(oid) AS predicate FROM pg_constraint
         WHERE conrelid='managed_execution_permit'::regclass
           AND conname='managed_execution_permit_required_checks_shape' AND convalidated`,
      )
      // 验证迁移后的现行谓词；临时表只用于对照，不修改实际许可表。
      expect(current.rows[0]?.predicate.replace(/[\s()]/g, '')).toBe(
        "CHECKjsonb_typeofrequired_checks='array'::textANDjsonb_array_lengthrequired_checks<=16",
      )
      await c.query('BEGIN')
      try {
        await c.query(
          `CREATE TEMP TABLE check_contract_a(
            required_checks jsonb NOT NULL
            CHECK (jsonb_typeof(required_checks)='array' AND jsonb_array_length(required_checks)<=16)
         ) ON COMMIT DROP;
         CREATE TEMP TABLE check_contract_b(
            required_checks jsonb NOT NULL CHECK (jsonb_typeof(required_checks)='array')
         ) ON COMMIT DROP`,
        )
        const accept = async (table: 'check_contract_a' | 'check_contract_b', input: unknown) => {
          await c.query('SAVEPOINT fixture_guard')
          try {
            await c.query(`INSERT INTO ${table}(required_checks) VALUES($1::jsonb)`, [
              JSON.stringify(input),
            ])
            return true
          } catch (error) {
            const code = error instanceof Error && 'code' in error ? error.code : undefined
            if (code !== '23514' && code !== '22023') throw error
            return false
          } finally {
            await c.query('ROLLBACK TO SAVEPOINT fixture_guard')
            await c.query('RELEASE SAVEPOINT fixture_guard')
          }
        }
        return {
          a16: await accept('check_contract_a', names.slice(0, 16)),
          a17: await accept('check_contract_a', names),
          b17: await accept('check_contract_b', names),
          aShape: await accept('check_contract_a', { checks: names }),
          bShape: await accept('check_contract_b', { checks: names }),
        }
      } finally {
        await c.query('ROLLBACK')
      }
    })
    expect(results).toEqual({ a16: true, a17: false, b17: true, aShape: false, bShape: false })
    const missingCheck = names.at(-1)
    if (missingCheck === undefined) throw new Error('需要第 17 条检查')
    const read = (checkName: string) => ({ checkName, conclusion: 'success' as const })
    expect(evaluateRequiredChecks(names, names.slice(0, 16).map(read))).toMatchObject({
      status: 'PENDING',
      detail: expect.stringContaining(missingCheck),
    })
    expect(evaluateRequiredChecks(names, names.map(read))).toMatchObject({ status: 'READY' })
  })
})
