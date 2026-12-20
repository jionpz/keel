import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  buildTicketPackageForNode,
  validateRoutePackage,
} from '../src/control/managed/route-protocol.js'
import {
  managedVerifyPolicy,
  validateTicketPackage,
} from '../src/control/managed/ticket-protocol.js'
import { BUILTIN_HARNESS_TOOL_MAPPINGS, resolveToolPolicy } from '../src/execution/tool-policy.js'
import type { JstackRoutePackage } from '../src/generated/managed.js'
import { JSTACK_SOURCE } from '../src/generated/managed.js'

const jstackArg = process.argv[2]
if (!jstackArg) {
  throw new Error(
    '用法：pnpm exec tsx scripts/check-jstack.ts <JStack 可执行文件路径> [--write-verify-policy]',
  )
}
const jstackBin: string = jstackArg

function exported(...args: string[]): unknown {
  return JSON.parse(execFileSync(jstackBin, args, { encoding: 'utf8' }))
}

const projectionPath = 'config/jstack-managed-verify.json'
const sourceDir = dirname(realpathSync(jstackBin))

function readJstackVersion(dir: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    version: string
  }
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/)
  return pkg.version
}

function exportVerifyPolicy(expectedCommit: string, expectedVersion: string) {
  const route = exported(
    'managed-export',
    '--route',
    '--protocol-version',
    '2.0',
  ) as JstackRoutePackage
  assert.equal(route.source_commit, expectedCommit)
  const gate = route.obligations.independent_gates.find((item) => item.stage === 'verify')
  assert.ok(gate?.required_reports_by_size !== undefined)
  return {
    source_version: expectedVersion,
    source_commit: route.source_commit,
    policy: managedVerifyPolicy(gate),
  }
}

if (process.argv[3] === '--write-verify-policy') {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', sourceDir, ...args], { encoding: 'utf8' }).trim()
  const tools = JSON.parse(readFileSync('config/jstack-tools.json', 'utf8')) as {
    source_commit: string
  }
  assert.match(tools.source_commit, /^[a-f0-9]{40}$/)
  assert.equal(git('rev-parse', 'HEAD'), tools.source_commit)
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '')
  const version = readJstackVersion(sourceDir)
  writeFileSync(
    projectionPath,
    `${JSON.stringify(exportVerifyPolicy(tools.source_commit, version), null, 2)}\n`,
  )
  console.log(`已从锁定 JStack 生成 ${projectionPath}；接着运行 pnpm run generate`)
  process.exit(0)
}
assert.equal(readJstackVersion(sourceDir), JSTACK_SOURCE.version)
assert.deepEqual(
  exportVerifyPolicy(JSTACK_SOURCE.commit, JSTACK_SOURCE.version),
  JSON.parse(readFileSync(projectionPath, 'utf8')),
)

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
