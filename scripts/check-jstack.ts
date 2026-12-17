import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  buildTicketPackageForNode,
  validateRoutePackage,
} from '../src/control/managed/route-protocol.js'
import { validateTicketPackage } from '../src/control/managed/ticket-protocol.js'
import { BUILTIN_HARNESS_TOOL_MAPPINGS, resolveToolPolicy } from '../src/execution/tool-policy.js'
import { JSTACK_SOURCE } from '../src/generated/managed.js'

const jstackArg = process.argv[2]
if (!jstackArg) {
  throw new Error('用法：pnpm exec tsx scripts/check-jstack.ts <JStack 可执行文件路径>')
}
const jstackBin: string = jstackArg

function exported(...args: string[]): unknown {
  return JSON.parse(execFileSync(jstackBin, args, { encoding: 'utf8' }))
}

const tools = exported('tools', 'export')
assert.deepEqual(tools, JSON.parse(readFileSync('config/jstack-tools.json', 'utf8')))
const ticket = ['--ticket-id', 'JT-KEEL', '--ticket-title', '检查固定包']
assert.equal(validateRoutePackage(exported('managed-export', '--route')).ok, false)
assert.equal(validateTicketPackage(exported('managed-export', ...ticket)).ok, false)
let routes = 0
let tickets = 0
for (const target of ['branch_ready', 'pr_ready', 'merged']) {
  for (const mode of ['strict', 'advisory']) {
    const flags = [
      '--protocol-version',
      '2.0',
      '--planning-contract',
      mode,
      '--completion-target',
      target,
    ]
    if (mode === 'advisory') flags.push('--with-stage-tiers')
    const route = validateRoutePackage(exported('managed-export', '--route', ...flags))
    if (!route.ok) throw new Error(route.error.detail)
    routes++
    const { package: pkg, toolPolicy } = route.value
    assert.deepEqual(pkg.tool_policy, tools)
    for (const [harness, mapping] of Object.entries(BUILTIN_HARNESS_TOOL_MAPPINGS)) {
      const inventory = Object.values(mapping).flatMap((tool) => tool.native)
      for (const stage of ['investigate', 'plan', 'execute', 'verify', 'review']) {
        const result = resolveToolPolicy(toolPolicy, {
          stage,
          harness,
          inventory,
          allowGrantedSearchFallback: true,
        })
        if (!result.ok) throw new Error(result.error.detail)
      }
    }
    for (const size of ['XS', 'S', 'M', 'L', 'XL'] as const) {
      if (mode === 'strict' && (size === 'L' || size === 'XL')) continue
      const direct = validateTicketPackage(
        exported('managed-export', ...ticket, ...flags, '--size', size),
      )
      if (!direct.ok) throw new Error(direct.error.detail)
      const derived = buildTicketPackageForNode(pkg, {
        key: 'keel',
        ticket_id: 'JT-KEEL',
        title: '检查固定包',
        size,
        scope_paths: ['src'],
        acceptance: ['验证新协议'],
        depends_on: [],
      })
      if (!derived.ok) throw new Error(derived.error.detail)
      assert.deepEqual(derived.value.obligations, direct.value.package.obligations)
      assert.deepEqual(derived.value.stage_tiers, direct.value.package.stage_tiers)
      assert.equal(derived.value.completion_target, target)
      tickets++
    }
  }
}
console.log(
  `JStack ${JSTACK_SOURCE.version} @ ${JSTACK_SOURCE.commit}，${routes} 个 route 包、${tickets} 对直接导出与派生 ticket 包通过检查，默认 1.0 包已拒绝。`,
)
