import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILTIN_HARNESS_TOOL_MAPPINGS, resolveToolPolicy } from '../../execution/tool-policy.js'
import {
  DEFAULT_ROUTE_PACKAGE_REL_PATH,
  loadDefaultRoutePackage,
  resolveDefaultRoutePackagePath,
  resolveEffectiveRoutePackageSource,
} from './default-route-package.js'
import { buildTicketPackageForNode } from './route-protocol.js'
import { validateTicketPackage } from './ticket-protocol.js'

describe('default-route-package', () => {
  it('内置默认包通过协议 2.x 校验并固定为 advisory + pr_ready', () => {
    const loaded = loadDefaultRoutePackage()
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    const { package: pkg, toolPolicy } = loaded.value
    expect(pkg.protocol_version).toBe('2.0')
    expect(pkg.execution_model).toBe('autonomous_cycle')
    expect(pkg.planning_contract).toBe('advisory')
    expect(pkg.completion_target).toBe('pr_ready')
    expect(pkg.obligations.delivery_settlement.completion_target).toBe('pr_ready')
    expect(pkg.source_version).toBe('keel-builtin-2.0')
    expect(toolPolicy.harnesses).toEqual({})

    for (const size of ['XS', 'S', 'M', 'L', 'XL'] as const) {
      const derived = buildTicketPackageForNode(pkg, {
        key: `node-${size.toLowerCase()}`,
        ticket_id: `JT-BUILTIN-${size}`,
        title: `builtin ${size}`,
        size,
        scope_paths: ['src'],
        acceptance: ['passes verification'],
        depends_on: [],
      })
      expect(derived.ok, size).toBe(true)
      if (!derived.ok) continue
      expect(derived.value.source_version).toBe('keel-builtin-2.0')
      expect(validateTicketPackage(derived.value).ok, size).toBe(true)
    }
  })

  it('内置默认包在全部 5 个内置 Harness 与 5 个执行阶段下工具解析全绿', () => {
    const loaded = loadDefaultRoutePackage()
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    const { toolPolicy } = loaded.value
    const harnesses = Object.keys(BUILTIN_HARNESS_TOOL_MAPPINGS)
    expect(harnesses.sort()).toEqual(['claude-code', 'codex', 'omp', 'opencode', 'pi'])
    for (const [harness, mapping] of Object.entries(BUILTIN_HARNESS_TOOL_MAPPINGS)) {
      const inventory = Object.values(mapping).flatMap((tool) => tool.native)
      for (const stage of ['plan', 'execute', 'verify', 'review', 'land']) {
        const res = resolveToolPolicy(toolPolicy, {
          stage,
          harness,
          inventory,
          allowGrantedSearchFallback: true,
        })
        expect(res.ok, `${harness}/${stage}: ${res.ok ? '' : res.error.detail}`).toBe(true)
      }
    }
  })

  it('严格按 repo > env > builtin_default 优先级解析路线包路径', () => {
    const defaultPath = resolveDefaultRoutePackagePath()
    expect(defaultPath.endsWith(DEFAULT_ROUTE_PACKAGE_REL_PATH)).toBe(true)

    expect(resolveEffectiveRoutePackageSource(null, {})).toEqual({
      path: defaultPath,
      source: 'builtin_default',
    })
    expect(resolveEffectiveRoutePackageSource('   ', { KEEL_JSTACK_ROUTE_PACKAGE: '  ' })).toEqual({
      path: defaultPath,
      source: 'builtin_default',
    })
    expect(
      resolveEffectiveRoutePackageSource(undefined, {
        KEEL_JSTACK_ROUTE_PACKAGE: '  /opt/env-route.json  ',
      }),
    ).toEqual({
      path: '/opt/env-route.json',
      source: 'env',
    })
    expect(
      resolveEffectiveRoutePackageSource(' /opt/repo-route.json ', {
        KEEL_JSTACK_ROUTE_PACKAGE: '/opt/env-route.json',
      }),
    ).toEqual({
      path: '/opt/repo-route.json',
      source: 'repo',
    })
    expect(resolveDefaultRoutePackagePath('/tmp/custom-keel-root')).toBe(
      join(resolve('/tmp/custom-keel-root'), DEFAULT_ROUTE_PACKAGE_REL_PATH),
    )
  })
})
