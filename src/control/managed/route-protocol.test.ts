import { Ajv2020 } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import type { JstackRoutePlan } from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  buildTicketPackageForNode,
  type RouteSize,
  routePackageDigest,
  routePlanDigest,
  validateRoutePackage,
  validateRoutePlan,
} from './route-protocol.js'
import { validateTicketPackage } from './ticket-protocol.js'

const SCOPE = ['src'] as const

function plan(routeSize: RouteSize, tickets: readonly Record<string, unknown>[]): JstackRoutePlan {
  return {
    schema_version: '1.0',
    route_size: routeSize,
    summary: 'fixture',
    tickets,
  } as unknown as JstackRoutePlan
}

function ticket(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key,
    ticket_id: `JT-${key}`,
    title: `ticket ${key}`,
    size: 'S',
    depends_on: [],
    scope_paths: ['src/control'],
    acceptance: ['tests pass'],
    ...overrides,
  }
}

describe('managed route protocol', () => {
  it('accepts every route size with the declared ticket bounds', () => {
    const routePackage = fixtureRoutePackage()
    const cases: Array<[RouteSize, number]> = [
      ['XS', 1],
      ['S', 1],
      ['M', 3],
      ['L', 12],
      ['XL', 20],
    ]
    for (const [size, count] of cases) {
      const result = validateRoutePlan(fixtureRoutePlan(size, count), routePackage, SCOPE)
      expect(result.ok, `${size}: ${result.ok ? '' : result.error.detail}`).toBe(true)
    }
  })

  it('rejects a ticket count outside the route range', () => {
    const routePackage = fixtureRoutePackage()
    const result = validateRoutePlan(fixtureRoutePlan('M', 4), routePackage, SCOPE)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.detail).toContain('需要 1..3 个 ticket')
  })

  it('rejects a ticket size larger than the route', () => {
    const routePackage = fixtureRoutePackage()
    const result = validateRoutePlan(plan('S', [ticket('a', { size: 'M' })]), routePackage, SCOPE)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.detail).toContain('必须同为 S')
  })

  it('rejects missing and cyclic dependencies', () => {
    const routePackage = fixtureRoutePackage()
    const missing = validateRoutePlan(
      plan('L', [ticket('a', { depends_on: ['ghost'] }), ticket('b')]),
      routePackage,
      SCOPE,
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.detail).toContain('依赖不存在的 ghost')

    const cyclic = validateRoutePlan(
      plan('L', [ticket('a', { depends_on: ['b'] }), ticket('b', { depends_on: ['a'] })]),
      routePackage,
      SCOPE,
    )
    expect(cyclic.ok).toBe(false)
    if (!cyclic.ok) expect(cyclic.error.detail).toContain('循环')
  })

  it('rejects self dependency and duplicate keys, tickets, and issues', () => {
    const routePackage = fixtureRoutePackage()
    const self = validateRoutePlan(
      plan('L', [ticket('a', { depends_on: ['a'] }), ticket('b')]),
      routePackage,
      SCOPE,
    )
    expect(self.ok).toBe(false)
    if (!self.ok) expect(self.error.detail).toContain('不能依赖自身')

    const duplicateKey = validateRoutePlan(
      plan('L', [ticket('a'), ticket('a', { ticket_id: 'JT-other' })]),
      routePackage,
      SCOPE,
    )
    expect(duplicateKey.ok).toBe(false)

    const duplicateTicket = validateRoutePlan(
      plan('L', [ticket('a'), ticket('b', { ticket_id: 'JT-a' })]),
      routePackage,
      SCOPE,
    )
    expect(duplicateTicket.ok).toBe(false)

    const duplicateIssue = validateRoutePlan(
      plan('L', [ticket('a', { external_issue: '#1' }), ticket('b', { external_issue: '#1' })]),
      routePackage,
      SCOPE,
    )
    expect(duplicateIssue.ok).toBe(false)
  })

  it.each([['*'], ['src/control']])('normalizes directory scopes under %s', (scope) => {
    const routePackage = fixtureRoutePackage()
    const rawPlan = plan('S', [
      ticket('a', { scope_paths: ['src/control/', 'src/control//', 'src/control'] }),
    ])
    const expected = plan('S', [ticket('a')])

    expect(validateRoutePlan(rawPlan, routePackage, [scope])).toEqual({
      ok: true,
      value: { plan: expected, digest: routePlanDigest(expected) },
    })
    expect(rawPlan.tickets[0]?.scope_paths).toEqual([
      'src/control/',
      'src/control//',
      'src/control',
    ])
  })

  it('accepts an explicit wildcard scope under a workflow wildcard', () => {
    const input = plan('S', [ticket('a', { scope_paths: ['*'] })])
    expect(validateRoutePlan(input, fixtureRoutePackage(), ['*'])).toMatchObject({
      ok: true,
      value: { plan: input },
    })
  })

  it('rejects scope escapes and relative path tricks', () => {
    const routePackage = fixtureRoutePackage()
    for (const scope of ['../outside', '/etc/passwd', 'src/../outside', 'docs']) {
      const result = validateRoutePlan(
        plan('L', [ticket('a', { scope_paths: [scope] }), ticket('b')]),
        routePackage,
        SCOPE,
      )
      expect(result.ok, scope).toBe(false)
    }
  })

  it.each([
    ['/', '*'],
    ['src//control/', '*'],
    ['*/', '*'],
    ['docs/', 'src'],
  ])('rejects scope %s under %s after checking trailing slashes', (path, scope) => {
    const input = plan('S', [ticket('a', { scope_paths: [path] })])
    expect(validateRoutePlan(input, fixtureRoutePackage(), [scope])).toMatchObject({
      ok: false,
      error: { kind: 'SCHEMA_VIOLATION', detail: expect.stringContaining(path) },
    })
  })

  it('rejects a graph without a root node', () => {
    const routePackage = fixtureRoutePackage()
    const result = validateRoutePlan(
      plan('L', [ticket('a', { depends_on: ['b'] }), ticket('b', { depends_on: ['a'] })]),
      routePackage,
      SCOPE,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.detail).toMatch(/循环|根节点/)
  })

  it('accepts acyclic converging fan-in DAGs alongside linear chains and multi-root graphs', () => {
    const routePackage = fixtureRoutePackage()

    // 合法（扇入汇合）：两个独立根 a、b 汇入 c，物化时确定性集成各依赖分支
    const twoRoots = validateRoutePlan(
      plan('L', [ticket('a'), ticket('b'), ticket('c', { depends_on: ['a', 'b'] })]),
      routePackage,
      SCOPE,
    )
    expect(twoRoots.ok).toBe(true)

    // 合法（菱形扇入汇合）：r -> a, b -> c
    const diamond = validateRoutePlan(
      plan('L', [
        ticket('r'),
        ticket('a', { depends_on: ['r'] }),
        ticket('b', { depends_on: ['r'] }),
        ticket('c', { depends_on: ['a', 'b'] }),
      ]),
      routePackage,
      SCOPE,
    )
    expect(diamond.ok).toBe(true)

    // 合法 1：独立多根/独立叶节点（无汇合）
    expect(validateRoutePlan(plan('L', [ticket('a'), ticket('b')]), routePackage, SCOPE).ok).toBe(
      true,
    )
    expect(
      validateRoutePlan(
        plan('L', [
          ticket('r'),
          ticket('a', { depends_on: ['r'] }),
          ticket('b', { depends_on: ['r'] }),
        ]),
        routePackage,
        SCOPE,
      ).ok,
    ).toBe(true)

    // 合法 2：串行链 a -> b -> c
    expect(
      validateRoutePlan(
        plan('L', [
          ticket('a'),
          ticket('b', { depends_on: ['a'] }),
          ticket('c', { depends_on: ['b'] }),
        ]),
        routePackage,
        SCOPE,
      ).ok,
    ).toBe(true)

    // 合法 3：传递依赖（b 已覆盖 a，c 存在唯一极大覆盖基线 b）
    expect(
      validateRoutePlan(
        plan('L', [
          ticket('a'),
          ticket('b', { depends_on: ['a'] }),
          ticket('c', { depends_on: ['a', 'b'] }),
        ]),
        routePackage,
        SCOPE,
      ).ok,
    ).toBe(true)
  })

  it('rejects forged route or source digests', () => {
    const routePackage = fixtureRoutePackage()
    const forgedRoute = { ...routePackage, archive_gate: 'tampered' }
    const badRoute = validateRoutePackage(forgedRoute)
    expect(badRoute.ok).toBe(false)
    if (!badRoute.ok) expect(badRoute.error.detail).toContain('content_digest')

    const forgedSource = structuredClone(routePackage)
    const firstStage = forgedSource.stage_templates[0]
    if (firstStage === undefined) throw new Error('缺少 stage template')
    firstStage.instructions = 'tampered instructions\n'
    const badSource = validateRoutePackage(forgedSource)
    expect(badSource.ok).toBe(false)

    expect(routePackageDigest(routePackage)).toBe(routePackage.content_digest)
  })

  it('builds a valid fixed ticket package for a graph node', () => {
    const routePackage = fixtureRoutePackage()
    const node = fixtureRoutePlan('M', 2).tickets[0]
    if (node === undefined) throw new Error('缺少 ticket fixture')
    const built = buildTicketPackageForNode(routePackage, node)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.value.ticket.id).toBe(node.ticket_id)
    expect(built.value.route.stages).toEqual(['execute', 'verify', 'review', 'land'])
    expect(validateTicketPackage(built.value).ok).toBe(true)
  })

  it('accepts transitional and needs-only route packages and preserves format when building ticket', () => {
    for (const mode of ['legacy', 'transitional', 'needs-only'] as const) {
      const routePackage = fixtureRoutePackage({ capabilityMode: mode })
      const validatedRoute = validateRoutePackage(routePackage)
      expect(validatedRoute.ok, mode).toBe(true)

      const node = fixtureRoutePlan('M', 2).tickets[0]
      if (node === undefined) throw new Error('缺少 ticket fixture')
      const built = buildTicketPackageForNode(routePackage, node)
      expect(built.ok, mode).toBe(true)
      if (!built.ok) continue
      expect(validateTicketPackage(built.value).ok, mode).toBe(true)
      if (mode === 'needs-only') {
        expect(built.value.tool_policy).toBeUndefined()
        expect(built.value.must_stop).toBeUndefined()
        expect(built.value.instructions.must_stop).toBeUndefined()
      }
      if (mode === 'transitional') {
        expect(built.value.must_stop?.actions).toEqual([])
      }
    }
  })

  it('rejects route stage lacking both tool_profile and needs', () => {
    const routePackage = fixtureRoutePackage({ capabilityMode: 'needs-only' })
    const first = routePackage.stage_templates[0]
    if (first === undefined) throw new Error('缺少 stage template')
    const { needs: ignoredNeeds, tool_profile: ignoredProfile, ...firstRest } = first
    void ignoredNeeds
    void ignoredProfile
    routePackage.stage_templates[0] = firstRest
    routePackage.content_digest = routePackageDigest({
      ...routePackage,
      content_digest: '',
    } as typeof routePackage)
    expect(validateRoutePackage(routePackage).ok).toBe(false)
  })

  it('validates v2.0 autonomous_cycle route package and propagates v2.0 obligations to node tickets', () => {
    const v2Route = fixtureRoutePackage({
      protocolVersion: '2.0',
      completionTarget: 'merged',
    })
    const validated = validateRoutePackage(v2Route)
    expect(validated.ok).toBe(true)

    const node = fixtureRoutePlan('S', 1).tickets[0]
    if (node === undefined) throw new Error('missing node fixture')
    const built = buildTicketPackageForNode(v2Route, node)
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.value.protocol_version).toBe('2.0')
      expect(built.value.execution_model).toBe('autonomous_cycle')
      expect(built.value.obligations?.delivery_settlement.completion_target).toBe('merged')
    }

    const unknownRes = validateRoutePackage({ ...v2Route, protocol_version: '9.9' })
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.error.detail).toContain('不支持的 managed 协议版本：9.9')
    }
  })

  it('enforces the 4-cell advisory planning compatibility matrix and structural/security boundaries', () => {
    const strictV2 = fixtureRoutePackage({ protocolVersion: '2.0', completionTarget: 'merged' })
    const advisoryV2 = fixtureRoutePackage({
      protocolVersion: '2.0',
      planningContract: 'advisory',
      completionTarget: 'merged',
    })

    // 1. new × old: strict 2.0 preserves original route_rules & size constraints
    expect(
      validateRoutePlan(plan('L', [ticket('single', { size: 'L' })]), strictV2, SCOPE).ok,
    ).toBe(false)
    expect(
      validateRoutePlan(plan('S', [ticket('mismatch', { size: 'M' })]), strictV2, SCOPE).ok,
    ).toBe(false)

    // 2. old × new: frozen pre-#508 strict schema rejects new advisory packages fail-closed
    const legacyRouteSchema = structuredClone(MANAGED_SCHEMAS.route_package) as unknown as {
      properties: {
        planning_contract?: unknown
        direct_single_ticket_sizes: { items: { enum: string[] } }
      }
    }
    delete legacyRouteSchema.properties.planning_contract
    legacyRouteSchema.properties.direct_single_ticket_sizes.items.enum = ['XS', 'S', 'M']
    const legacyValidator = new Ajv2020({ allErrors: true }).compile(legacyRouteSchema)
    expect(legacyValidator(strictV2)).toBe(true)
    expect(legacyValidator(advisoryV2)).toBe(false)

    // 3. new × new: advisory accepts single L/XL deliverable, parallel multi-node & XS/S variance
    expect(validateRoutePackage(advisoryV2).ok).toBe(true)
    const singleLarge = validateRoutePlan(
      plan('XL', [ticket('single', { size: 'XL', scope_paths: ['src', 'docs'] })]),
      advisoryV2,
      ['src', 'docs'],
    )
    expect(singleLarge.ok).toBe(true)
    const firstLargeTicket = singleLarge.ok ? singleLarge.value.plan.tickets[0] : undefined
    const builtTicket =
      firstLargeTicket !== undefined
        ? buildTicketPackageForNode(advisoryV2, firstLargeTicket)
        : null
    expect(builtTicket?.ok).toBe(true)
    if (builtTicket?.ok) {
      expect(builtTicket.value.planning_contract).toBe('advisory')
      expect(builtTicket.value.route.size).toBe('XL')
    }
    const xsWithMulti = validateRoutePlan(
      plan('XS', [
        ticket('a', { size: 'M', scope_paths: ['src/a'] }),
        ticket('b', { size: 'L', depends_on: ['a'], scope_paths: ['src/b'] }),
      ]),
      advisoryV2,
      SCOPE,
    )
    expect(xsWithMulti.ok).toBe(true)

    // 4. Negative security/structural invariants still reject under advisory
    const tampered = { ...advisoryV2, content_digest: '0'.repeat(64) }
    expect(validateRoutePackage(tampered).ok).toBe(false)
    expect(validateRoutePlan(plan('L', [ticket('a'), ticket('a')]), advisoryV2, SCOPE).ok).toBe(
      false,
    )
    expect(
      validateRoutePlan(plan('L', [ticket('a', { depends_on: ['missing'] })]), advisoryV2, SCOPE)
        .ok,
    ).toBe(false)
    expect(
      validateRoutePlan(
        plan('L', [ticket('a', { depends_on: ['b'] }), ticket('b', { depends_on: ['a'] })]),
        advisoryV2,
        SCOPE,
      ).ok,
    ).toBe(false)
    expect(
      validateRoutePlan(plan('L', [ticket('a', { scope_paths: ['docs/secret'] })]), advisoryV2, [
        'src/control',
      ]).ok,
    ).toBe(false)
  })
})
