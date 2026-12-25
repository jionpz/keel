import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHarnessAdapter, resolveHarness } from '../../cli/harness-options.js'
import type { RunSpec } from '../../contracts/harness-adapter.js'
import { adapterFor } from '../isolated-ticket-worker.js'
import {
  parseToolPolicy,
  resolveTianwenReadOnlyNativeTools,
  resolveToolPolicy,
} from '../tool-policy.js'
import { OpenCodeAdapter, OpenCodeStream, supportedOpenCodeVersion } from './opencode.js'

const f = (type: string, part: Record<string, unknown>, sid = 'one') =>
  `${JSON.stringify({ type, sessionID: sid, part: { messageID: 'm', ...part } })}\n`
const start = f('step_start', {}),
  text = f('text', { text: 'done' }),
  stop = f('step_finish', { reason: 'stop' })
function parse(raw: string) {
  const s = new OpenCodeStream()
  for (let i = 0; i < raw.length; i += 7) s.push(raw.slice(i, i + 7), () => {})
  return s.finish()
}
describe('OpenCode 2', () => {
  it('独立选择，不把 OpenCode Go 当成宿主，不宣称未实现的能力', () => {
    expect(resolveHarness('opencode', undefined)).toEqual({ ok: true, value: 'opencode' })
    expect(resolveHarness('opencode-go', undefined).ok).toBe(false)
    expect(() => adapterFor('opencode', { thinking: 'high' }, {})).toThrow(/不支持 thinking/)
    const d = createHarnessAdapter('opencode', undefined).describe()
    expect(d.harness_id).toBe('opencode')
    expect(d.capabilities).not.toContain('CAP-RESUME')
    expect(d.capabilities).not.toContain('CAP-COST')
  })
  it('只有同会话明确正常完成的最终文本才成功', () => {
    expect(parse(start + text + stop)).toEqual({ ok: true, value: 'done' })
    for (const bad of [
      text + stop,
      start + text,
      start + text + f('step_finish', { reason: 'length' }),
      start + text + f('step_finish', { reason: 'stop' }, 'two'),
      start + text + stop + f('error', {}),
      '{bad}\n',
    ])
      expect(parse(bad).ok).toBe(false)
  })
  it('不把 V1 或预览版本偷偷当作已验证 V2', () => {
    for (const v of ['2.5.0', 'v2.6.4', 'opencode v2.5.0'])
      expect(supportedOpenCodeVersion(v)).toBe(true)
    for (const v of ['1.17.0', '2.4.0', '2.6.0-beta', '3.0.0'])
      expect(supportedOpenCodeVersion(v)).toBe(false)
  })
})

it('实际进程入口拒绝 V1、只传阶段工具、不代替人批准，也不继承控制面密钥', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keel-opencode-test-'))
  try {
    const bin = join(dir, 'opencode'),
      capture = join(dir, 'captured')
    const code = (version: string) => `#!${process.execPath}
const fs=require('node:fs')
if(process.argv[2]==='--version') console.log(${JSON.stringify(version)})
else {
 fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({argv:process.argv.slice(2),config:JSON.parse(process.env.OPENCODE_CONFIG_CONTENT),project:process.env.OPENCODE_CONFIG_PROJECT_DISABLE,control:process.env.KEEL_DATABASE_URL}))
 process.stdout.write(${JSON.stringify(start + text + stop)})
}`
    const adapter = new OpenCodeAdapter({
      bin,
      env: {
        KEEL_DATABASE_URL: 'test-marker',
        OPENCODE_CONFIG_CONTENT:
          '{"policies":[{"action":"tool.use","resource":"edit:*","effect":"deny"}]}',
      },
    })
    const spec: RunSpec = {
      run: { run_id: 'r', task_id: 't', role: 'Developer', stage: 'develop', attempt: 1 },
      idempotency_key: 'one',
      workspace: { path: dir, repo_id: 'p', branch: 'main', untrusted: true },
      context: {
        context_id: 'ctx',
        recipe_id: 'r',
        recipe_version: '1',
        sections: [],
        total_tokens: 0,
        dropped: [],
      },
      output_contract: { schema_ref: 'test', mode: 'post_validate' },
      permissions: { mode: 'deny_unlisted', allowed_tools: ['read'] },
      limits: { wall_clock_s: 10, budget_usd: null, max_turns: 2 },
      model: 'fixture/sample',
    }
    // manual 须逐次由人批准；在版本探测前拒绝，不因宿主默认允许工具而放行。
    const manual = await adapter.startRun({
      ...spec,
      permissions: { mode: 'manual', allowed_tools: ['read'] },
    })
    expect(manual).toMatchObject({ ok: false, error: { kind: 'CAPABILITY_UNSUPPORTED' } })
    await expect(readFile(capture)).rejects.toThrow()
    await writeFile(bin, code('1.17.0'), { mode: 0o700 })
    expect((await adapter.startRun(spec)).ok).toBe(false)
    await expect(readFile(capture)).rejects.toThrow()
    await writeFile(bin, code('opencode v2.5.0'))
    const begun = await adapter.startRun(spec)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    const result = await adapter.awaitResult(begun.value)
    expect(result).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED', text: 'done', session_ref: null },
    })
    const c = JSON.parse(await readFile(capture, 'utf8'))
    expect(c.config.policies).toEqual([{ action: 'tool.use', resource: 'edit:*', effect: 'deny' }])
    expect(c.control).toBeUndefined()
    expect(c.project).toBe('1')
    expect(c.argv).toContain('--standalone')
    expect(c.argv).not.toContain('--auto')
    expect(c.config.plugins[0].options.tools).toEqual(['read'])
    expect(c.argv[c.argv.indexOf('--agent') + 1]).toBe(c.config.plugins[0].options.name)
    expect(
      (await adapter.startRun({ ...spec, permissions: { mode: 'auto', allowed_tools: ['shell'] } }))
        .ok,
    ).toBe(false)
    expect(
      (await adapter.startRun({ ...spec, limits: { ...spec.limits, budget_usd: 1 } })).ok,
    ).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
it('无可信计数不报零；有逐步计数才累加；超出步骤限制不冒充完成', () => {
  const s = new OpenCodeStream(1)
  s.push(
    start + text + f('step_finish', { reason: 'tool-calls', tokens: { input: 3, output: 2 } }),
    () => {},
  )
  s.push(
    start + text + f('step_finish', { reason: 'stop', tokens: { input: 4, output: 1 } }),
    () => {},
  )
  expect(s.overLimit).toBe(true)
  expect(s.usage()).toMatchObject({ tokens_in: 7, tokens_out: 3, cost_usd: null })
})

it('先安装限制再注册本次 agent；保留宿主规则，只留下任务获准的工具', async () => {
  const plugin = (
    await import(new URL('../../../config/opencode-stage/index.js', import.meta.url).href)
  ).default
  const order: string[] = []
  const id = 'keel-00000000-0000-4000-8000-000000000001'
  let before: ((e: { tool: string }) => void) | undefined
  let context: ((e: { tools: Record<string, unknown> }) => void) | undefined
  const agent: Record<string, unknown> = {}
  const base = {
    id: 'build',
    permissions: [{ action: 'read', resource: 'private/*', effect: 'deny' }],
    steps: 7,
  }
  const edit = {
    get: () => base,
    update: (name: string, f: (a: Record<string, unknown>) => void) => {
      expect(name).toBe(id)
      f(agent)
    },
  }
  await plugin.setup({
    options: { name: id, tools: ['read'], maxTurns: 3 },
    tool: {
      hook: (kind: string, f: typeof before) => {
        order.push(kind)
        before = f
      },
    },
    session: {
      hook: (kind: string, f: typeof context) => {
        order.push(kind)
        context = f
      },
    },
    agent: {
      transform: (f: (e: typeof edit) => void) => {
        order.push('agent')
        f(edit)
      },
    },
  })
  expect(order).toEqual(['execute.before', 'context', 'agent'])
  expect(agent.permissions).toEqual(base.permissions)
  expect(agent.steps).toBe(3)
  const event = { tools: { read: {}, shell: {}, 'mcp.unlisted': {} } }
  context?.(event)
  expect(Object.keys(event.tools)).toEqual(['read'])
  expect(() => before?.({ tool: 'read' })).not.toThrow()
  expect(() => before?.({ tool: 'mcp.unlisted' })).toThrow()
})

it('按已发布的阶段映射选择工具：开发能写、只读天问不继承写和 shell', async () => {
  const d = createHarnessAdapter('opencode', undefined).describe()
  const inventory = d.tool_inventory ?? []
  const defaultRoutePkg = JSON.parse(
    await readFile(new URL('../../../config/default-route-package.json', import.meta.url), 'utf8'),
  ) as { readonly tool_policy: unknown }
  const doc = parseToolPolicy(defaultRoutePkg.tool_policy)
  expect(doc.ok).toBe(true)
  if (!doc.ok) return
  for (const stage of ['execute', 'verify', 'review', 'land']) {
    const plan = resolveToolPolicy(doc.value, { harness: 'opencode', stage, inventory })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.value.permissions.mode).toBe('deny_unlisted')
    if (stage === 'execute') expect(plan.value.native_tools).toContain('edit')
  }
  const readonly = resolveTianwenReadOnlyNativeTools('opencode', inventory)
  expect(readonly).toContain('read')
  expect(readonly).not.toContain('shell')
  expect(readonly).not.toContain('write')
})
