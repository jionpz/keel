/**
 * Claude Code Adapter 测试。
 *
 * 分层与 adapters.test.ts 相同：纯函数 / 契约拒绝 / spawn 注入。
 * 真调 claude 二进制只在 `KEEL_REQUIRE_CLAUDE=1` 下注册，不进默认 check。
 *
 * fixture `claude-stream-json-result.docs.jsonl` 是**文档形状**的最小合法样本，
 * 不是本机 live capture（research 标明 stream 样本本会话未抓）。
 */

import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunSpec } from '../../contracts/harness-adapter.js'
import {
  buildClaudeArgv,
  CLAUDE_CAPABILITIES,
  CLAUDE_SHELL_FALLBACK_TOOLS,
  CLAUDE_TOOL_INVENTORY_2_1_314,
  CLAUDE_TOOL_INVENTORY_2_1_337,
  ClaudeCodeAdapter,
  claudeAuthMissingDetail,
  envCredentialName,
  requireClaudeAuth,
  requireClaudeBinary,
  resolveClaudeTools,
  sanitizeClaudeEnv,
} from './claude-code.js'
import { ClaudeStreamParser, parseClaudeStream } from './claude-code-parse.js'
import { tierOf } from './tier.js'

const FIXTURE = fileURLToPath(
  new URL('./__fixtures__/claude-stream-json-result.docs.jsonl', import.meta.url),
)

function spec(over: Partial<RunSpec> = {}): RunSpec {
  return {
    run: { run_id: 'r1', task_id: 't1', stage: 'pm', role: 'PM', attempt: 1 },
    idempotency_key: 't1/pm/1',
    workspace: { path: '/tmp', repo_id: 'repo1', branch: 'main', untrusted: true },
    context: {
      context_id: 'c1',
      recipe_id: 'pm',
      recipe_version: '1',
      sections: [
        {
          id: 's1',
          source_ref: 'fixed:test',
          source_kind: 'fixed',
          priority: 'required',
          content: '回复 ok',
          tokens: 3,
        },
      ],
      total_tokens: 3,
      dropped: [],
    },
    output_contract: { schema_ref: 'stage_outcome', mode: 'post_validate' },
    permissions: { allowed_tools: [], mode: 'manual' },
    limits: { wall_clock_s: 120, budget_usd: null, max_turns: 4 },
    ...over,
  }
}

const OK_STREAM =
  '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","total_cost_usd":0.01}\n'

function recordingSpawn(
  stream = OK_STREAM,
  exitCode = 0,
): { spawnFn: typeof spawn; calls: string[][] } {
  const calls: string[][] = []
  const spawnFn = ((_bin: string, args: readonly string[]) => {
    calls.push([...args])
    const p = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
    }
    p.stdout = Readable.from([stream])
    p.stderr = Readable.from([])
    p.stdout.on('end', () => p.emit('close', exitCode))
    return p
  }) as unknown as typeof spawn
  return { spawnFn, calls }
}

// ───────────────────────── 1. 纯函数 ─────────────────────────

describe('parseClaudeStream —— 文档形状 fixture（非 live capture）', () => {
  it('从 type=result 取出 session_id、文本、estimated 成本', async () => {
    const parsed = parseClaudeStream(await readFile(FIXTURE, 'utf8'))
    expect(parsed.sawResult).toBe(true)
    expect(parsed.isError).toBe(false)
    expect(parsed.sessionRef).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
    expect(parsed.text).toBe('hello from docs fixture')
    expect(parsed.usage.cost_usd).toBe(0.0123)
    expect(parsed.usage.cost_basis).toBe('estimated')
    expect(parsed.usage.tokens_in).toBe(100)
    expect(parsed.usage.tokens_out).toBe(20)
  })

  it('终态文本来自 result，不把中间 assistant partial 当终态', async () => {
    const parsed = parseClaudeStream(await readFile(FIXTURE, 'utf8'))
    expect(parsed.text).not.toContain('partial-should-not-win')
  })

  it('无 type=result 时 sawResult=false，文本 null，不用空串冒充成功', () => {
    const parsed = parseClaudeStream('{"type":"system","subtype":"init"}\n')
    expect(parsed.sawResult).toBe(false)
    expect(parsed.text).toBeNull()
    expect(parsed.sessionRef).toBeNull()
  })

  it('无 total_cost_usd 时报 unavailable，不用 0 冒充', () => {
    const parsed = parseClaudeStream('{"type":"result","result":"hi","session_id":"s1"}\n')
    expect(parsed.usage.cost_usd).toBeNull()
    expect(parsed.usage.cost_basis).toBe('unavailable')
    expect(parsed.usage.tokens_in).toBeNull()
  })

  it('非 JSON 行被收集而非丢弃', () => {
    const parsed = parseClaudeStream('Error: not logged in\n')
    expect(parsed.nonJsonLines).toHaveLength(1)
    expect(parsed.sawResult).toBe(false)
  })

  it('result 文本为空 → text null（Adapter 应 PROTOCOL_ERROR）', () => {
    const parsed = parseClaudeStream('{"type":"result","result":"   "}\n')
    expect(parsed.sawResult).toBe(true)
    expect(parsed.text).toBeNull()
  })

  it('is_error true → isError，失败不得当成功', () => {
    const parsed = parseClaudeStream('{"type":"result","is_error":true,"result":"nope"}\n')
    expect(parsed.sawResult).toBe(true)
    expect(parsed.isError).toBe(true)
    expect(parsed.text).toBe('nope')
  })

  it('assistant 事件按 message.id 去重累加 → partialUsage（#74）', () => {
    const stdout = [
      '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":2}}}',
      // 同一消息的后续更新：取最后一次，不重复计数
      '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":5}}}',
      '{"type":"assistant","message":{"id":"m2","usage":{"input_tokens":7,"output_tokens":3}}}',
    ].join('\n')
    const parsed = parseClaudeStream(stdout)
    expect(parsed.sawResult).toBe(false)
    expect(parsed.partialUsage.tokens_in).toBe(17)
    expect(parsed.partialUsage.tokens_out).toBe(8)
    // assistant 事件不带费用 —— 成本未知就如实报 unavailable
    expect(parsed.partialUsage.cost_usd).toBeNull()
    expect(parsed.partialUsage.cost_basis).toBe('unavailable')
  })

  it('交错工具流的累计快照按消息归属，结束后的孤立更新不计入', () => {
    const stream = (event: object, parent: string | null = null, session = 's') => ({
      type: 'stream_event',
      event,
      parent_tool_use_id: parent,
      session_id: session,
    })
    const start = (id: string) => ({ type: 'message_start', message: { id } })
    const delta = (usage: object) => ({ type: 'message_delta', usage })
    const events = [
      stream(start('root')),
      stream(start('child'), 'tool'),
      stream(delta({ input_tokens: 6, output_tokens: 4 }), 'tool'),
      stream(delta({ output_tokens: 7 })),
      stream(delta({ output_tokens: 8 })),
      { type: 'assistant', message: { id: 'root', usage: { input_tokens: 10, output_tokens: 0 } } },
      stream({ type: 'message_stop' }),
      stream(delta({ output_tokens: 1000 })),
      stream(delta({ output_tokens: 1000 }), 'tool', 'other-session'),
      stream(delta({ output_tokens: 5 }), 'tool'),
      stream({ type: 'message_start', message: {} }, 'tool'),
      stream(delta({ output_tokens: 1000 }), 'tool'),
    ]
    const parsed = parseClaudeStream(events.map((e) => JSON.stringify(e)).join('\n'))
    expect(parsed.partialUsage).toEqual({
      tokens_in: 16,
      tokens_out: 13,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
    expect(parsed.text).toBeNull()
  })

  it('无法归属到原生消息的重复用量保持未知', () => {
    const line = '{"type":"assistant","message":{"usage":{"output_tokens":7}}}'
    const parsed = parseClaudeStream(line + '\n' + line)
    expect(parsed.partialUsage.tokens_out).toBeNull()
    expect(parsed.partialUsage.tokens_in).toBeNull()
  })

  it('没有消息 ID 的 assistant 可归属到当前尚未结束的原生消息', () => {
    const parsed = parseClaudeStream(
      [
        '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":6}}}}',
        '{"type":"assistant","message":{"usage":{"input_tokens":6,"output_tokens":0}}}',
        '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":7}}}',
      ].join('\n'),
    )
    expect(parsed.partialUsage).toMatchObject({ tokens_in: 6, tokens_out: 7 })
  })

  it('assistant.usage 为 null 不抛异常（CLI 输出不可信）', () => {
    const parsed = parseClaudeStream('{"type":"assistant","message":{"id":"m1","usage":null}}\n')
    expect(parsed.partialUsage.tokens_in).toBeNull()
    expect(parsed.partialUsage.cost_basis).toBe('unavailable')
  })

  it('没有任何 assistant usage → partialUsage 全 null（不补 0）', () => {
    const parsed = parseClaudeStream('{"type":"assistant","message":{"id":"m1"}}\n')
    expect(parsed.partialUsage).toEqual({
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
  })
})

describe('Claude 执行中的重复只读探测', () => {
  function exchange(id: number, name: string, input: object, failed = false) {
    return [
      {
        type: 'assistant',
        session_id: 'session',
        message: { id: String(id), content: [{ type: 'tool_use', id: `call-${id}`, name, input }] },
      },
      {
        type: 'user',
        session_id: 'session',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: `call-${id}`,
              is_error: failed,
              content: 'private result',
            },
          ],
        },
      },
    ]
  }
  function observation(events: readonly unknown[]) {
    return parseClaudeStream(events.map((e) => JSON.stringify(e)).join('\n')).repeatedProbe
  }
  const read = (id: number, offset = 1) =>
    exchange(id, 'Read', { file_path: '/private/sample', offset })
  const query = (id: number, command = 'pwd && git status --short') =>
    exchange(id, 'Bash', { command })
  it('统计已成功的连续目录查询，后续运行测试仍能看到先前的序列', () => {
    const events = [
      ...query(1),
      ...query(2, 'git status --branch --short; pwd'),
      ...query(3),
      ...query(4, 'pnpm test'),
    ]
    expect(observation(events)).toEqual({ kind: 'workspace_query', turns: 3 })
  })
  it('只记录同一文件范围的计数，重复帧只算一次', () => {
    const result = observation([...read(1), ...read(1), ...read(2), ...read(3)])
    expect(result).toEqual({ kind: 'same_read_range', turns: 3 })
  })
  it('不同范围、并行工具、失败结果、长时间重复运行验证都不算连续探测', () => {
    const batch = exchange(2, 'Read', { file_path: '/private/sample', offset: 1 })
    const mixed = [batch[0], ...exchange(2, 'Bash', { command: 'pnpm test' }), batch[1]]
    expect(observation([...read(1), ...mixed, ...read(3)])).toBeNull()
    expect(observation([...read(1), ...read(2, 2), ...read(3, 3)])).toBeNull()
    expect(
      observation([...query(1), ...exchange(2, 'Bash', { command: 'pwd' }, true), ...query(3)]),
    ).toBeNull()
    expect(observation([1, 2, 3, 4].flatMap((n) => query(n, 'pwd && pnpm run check')))).toBeNull()
    expect(observation([...read(1), ...read(2), read(3)[0]])).toBeNull()
    expect(
      observation(
        [1, 2, 3].flatMap((n) => exchange(n, 'Bash', { command: 'pwd', run_in_background: true })),
      ),
    ).toBeNull()
  })
  it('不同会话的请求和子工具回执不能补足根会话的次数', () => {
    const final = read(3)
    expect(
      observation([...read(1), ...read(2), ...final.map((e) => ({ ...e, session_id: 'other' }))]),
    ).toBeNull()
    expect(
      observation([
        ...read(1),
        ...read(2),
        final[0],
        { ...final[1], parent_tool_use_id: 'nested' },
      ]),
    ).toBeNull()
  })

  it('区分换序与重定向工作区探测、交替重读同一文件，以及持续读取不同文件与正常长验证 (#447)', async () => {
    // 1. 换序 + 尾随重定向/分号 + 相对/绝对路径归一化交替重读同一 .gitignore -> 记录类别、轮次与单调耗时
    let clock = 1000
    const parser = new ClaudeStreamParser(() => {
      clock += 500
      return clock
    }, '/private/ws')
    const replay = [
      ...exchange(1, 'Bash', { command: 'pwd; git rev-parse --show-toplevel 2>/dev/null || true' }),
      ...exchange(2, 'Read', { file_path: '/private/ws/.gitignore' }),
      ...exchange(3, 'Bash', { command: 'git status --short && pwd && ls -la .' }),
      ...exchange(4, 'Read', { file_path: '.gitignore' }),
      ...exchange(5, 'Bash', { command: 'git branch && git symbolic-ref --short HEAD; pwd' }),
    ]
    for (const line of replay) parser.push(`${JSON.stringify(line)}\n`)
    const parsed = parser.end()
    expect(parsed.repeatedProbe).not.toBeNull()
    expect(parsed.repeatedProbe?.kind).toBe('workspace_query')
    expect(parsed.repeatedProbe?.turns).toBe(3)
    expect(parsed.repeatedProbe?.elapsed_ms).toBeGreaterThan(0)

    // 2. 持续读取不同文件（含相似格式的 sed -n 分范围读取不同文件）-> repeatedProbe 为 null 且写入 read_files
    const diffReads = new ClaudeStreamParser(() => 0, '/private/ws')
    const diffEvents = [
      ...exchange(1, 'Read', { file_path: '/private/ws/src/a.ts', offset: 1, limit: 50 }),
      ...exchange(2, 'Read', { file_path: '/private/ws/src/b.ts', offset: 1, limit: 50 }),
      ...exchange(3, 'Bash', { command: "sed -n '1,40p' src/c.ts" }),
      ...exchange(4, 'Bash', { command: "sed -n '41,80p' src/c.ts" }),
      ...exchange(5, 'Bash', { command: "sed -n '1,40p' src/d.ts" }),
    ]
    for (const line of diffEvents) diffReads.push(`${JSON.stringify(line)}\n`)
    const diffParsed = diffReads.end()
    expect(diffParsed.repeatedProbe).toBeNull()
    expect(diffParsed.turnObservation.read_files).toEqual([
      { path: 'src/a.ts', range: 'offset=1,limit=50' },
      { path: 'src/b.ts', range: 'offset=1,limit=50' },
      { path: 'src/c.ts', range: 'sed:1,40p' },
      { path: 'src/c.ts', range: 'sed:41,80p' },
      { path: 'src/d.ts', range: 'sed:1,40p' },
    ])

    // 3. 连续 12 轮未编辑前的无进展探测流式触发 interrupted('stalled')，保留 partial usage 与 repeated_probe
    const events12 = [
      { type: 'system', subtype: 'init', session_id: 'stall-sess' },
      ...Array.from({ length: 12 }, (_, idx) => {
        const id = idx + 1
        return [
          {
            type: 'assistant',
            session_id: 'stall-sess',
            message: {
              id: `m-${id}`,
              usage: { input_tokens: 10, output_tokens: 5 },
              content: [
                {
                  type: 'tool_use',
                  id: `call-${id}`,
                  name: 'Bash',
                  input: { command: id % 2 === 0 ? 'git status && pwd' : 'pwd; ls -la .' },
                },
              ],
            },
          },
          {
            type: 'user',
            session_id: 'stall-sess',
            message: {
              content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content: 'clean' }],
            },
          },
        ]
      }).flat(),
    ]
    let activeChild: (EventEmitter & { pid: number; stdout: Readable; stderr: Readable }) | null =
      null
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const c = activeChild
      if (c !== null) setImmediate(() => c.emit('close', 143))
      return true
    })
    try {
      const stalledSpawn = ((_bin: string, _args: readonly string[], _opts: unknown) => {
        const child = new EventEmitter() as EventEmitter & {
          pid: number
          stdout: Readable
          stderr: Readable
        }
        child.pid = 99123
        child.stdout = new Readable({ read() {} })
        child.stderr = new Readable({ read() {} })
        activeChild = child
        queueMicrotask(() => {
          for (const e of events12) {
            child.stdout.push(`${JSON.stringify(e)}\n`)
          }
        })
        return child
      }) as unknown as typeof spawn
      const adapter = new ClaudeCodeAdapter({ spawnFn: stalledSpawn, interruptKillTimeoutMs: 5 })
      const started = await adapter.startRun(spec())
      if (!started.ok) throw new Error(started.error.detail)
      const res = await adapter.awaitResult(started.value)
      expect(res).toMatchObject({
        ok: true,
        value: {
          status: 'TIMEOUT',
          interrupt_reason: 'stalled',
          session_ref: 'stall-sess',
          repeated_probe: { kind: 'workspace_query', turns: 12 },
          usage: { tokens_in: 120, tokens_out: 60 },
        },
      })
      expect(killSpy).toHaveBeenCalledWith(-99123, 'SIGTERM')
    } finally {
      killSpy.mockRestore()
    }
  })
})

describe('Claude capability / tier', () => {
  it('声明 L2 所需能力，不声明 STRUCTURED_OUTPUT', () => {
    expect(CLAUDE_CAPABILITIES).toContain('CAP-HEADLESS')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-RESUME')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-STREAM')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-COST')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-UNTRUSTED_WORKSPACE')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-PERMISSION')
    expect(CLAUDE_CAPABILITIES).toContain('CAP-MODEL_OVERRIDE')
    expect(CLAUDE_CAPABILITIES).not.toContain('CAP-STRUCTURED_OUTPUT')
    expect(CLAUDE_CAPABILITIES).not.toContain('CAP-INTERRUPT')
    expect(CLAUDE_CAPABILITIES).not.toContain('CAP-PROBE')
    expect(tierOf(CLAUDE_CAPABILITIES)).toBe('L2')
  })

  it('describe().harness_id 是 claude，cost_basis 是 estimated', () => {
    const d = new ClaudeCodeAdapter().describe()
    expect(d.harness_id).toBe('claude')
    expect(d.tier).toBe('L2')
    expect(d.cost_basis).toBe('estimated')
  })
})

describe('buildClaudeArgv', () => {
  it('传递本次轮数上限，达到原生终态时保留聚合用量和会话', async () => {
    const terminal = {
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      session_id: 'limited-run',
      usage: { input_tokens: 120, output_tokens: 23 },
      total_cost_usd: 0.04,
    }
    const { spawnFn, calls } = recordingSpawn(JSON.stringify(terminal) + '\n', 1)
    const adapter = new ClaudeCodeAdapter({ spawnFn })
    const started = await adapter.startRun(
      spec({ limits: { wall_clock_s: 120, budget_usd: null, max_turns: 7 } }),
    )
    if (!started.ok) throw new Error(started.error.detail)
    const result = await adapter.awaitResult(started.value)
    const argv = calls[0] ?? []
    expect(argv.slice(argv.indexOf('--max-turns'), argv.indexOf('--max-turns') + 2)).toEqual([
      '--max-turns',
      '7',
    ])
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'FAILED',
        exhausted_limit: 'max_turns',
        session_ref: 'limited-run',
        usage: { tokens_in: 120, tokens_out: 23, cost_usd: 0.04 },
      },
    })
  })

  it('原生费用上限以非零退出时保留已报告的终态用量', async () => {
    const terminal = {
      type: 'result',
      subtype: 'error_max_budget_usd',
      is_error: true,
      total_cost_usd: 0.12,
      usage: { input_tokens: 41, output_tokens: 9 },
    }
    const { spawnFn, calls } = recordingSpawn(JSON.stringify(terminal) + '\n', 1)
    const adapter = new ClaudeCodeAdapter({ spawnFn })
    const run = await adapter.startRun(
      spec({ limits: { max_turns: 6, wall_clock_s: 120, budget_usd: 0.1 } }),
    )
    if (!run.ok) throw new Error(run.error.detail)
    expect(await adapter.awaitResult(run.value)).toMatchObject({
      ok: true,
      value: {
        status: 'FAILED',
        exhausted_limit: 'budget_usd',
        usage: { tokens_in: 41, tokens_out: 9, cost_usd: 0.12, cost_basis: 'estimated' },
      },
    })
    expect(calls[0]).toContain('--include-partial-messages')
  })

  it('正常终态优先取每一维聚合值，缺失维度取可核实的消息计数', async () => {
    const stream = [
      '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":6,"output_tokens":4}}}',
      '{"type":"result","result":"done","usage":{"input_tokens":0},"total_cost_usd":0.01}',
    ].join('\n')
    const adapter = new ClaudeCodeAdapter({ spawnFn: recordingSpawn(stream).spawnFn })
    const run = await adapter.startRun(spec())
    if (!run.ok) throw new Error(run.error.detail)
    expect(await adapter.awaitResult(run.value)).toMatchObject({
      ok: true,
      value: {
        status: 'SUCCEEDED',
        usage: { tokens_in: 0, tokens_out: 4, cost_usd: 0.01 },
      },
    })
  })
  it.each([0, -1, 1.5, Number.NaN])('拒绝无效轮数上限 %s，不启动子进程', async (max_turns) => {
    const { spawnFn, calls } = recordingSpawn()
    const result = await new ClaudeCodeAdapter({ spawnFn }).startRun(
      spec({
        limits: { wall_clock_s: 120, budget_usd: null, max_turns },
      }),
    )
    expect(result).toMatchObject({ ok: false, error: { kind: 'CONFIG_INVALID' } })
    expect(calls).toHaveLength(0)
  })

  it('不传 --bare，保留用户环境的 skills / MCP / hooks 与登录态', () => {
    const argv = buildClaudeArgv(spec())
    expect(argv).not.toContain('--bare')
    const trustedArgv = buildClaudeArgv(
      spec({ workspace: { path: '/tmp', repo_id: 'r', branch: 'main', untrusted: false } }),
    )
    expect(trustedArgv).not.toContain('--bare')
  })

  it('#483 limits.max_turns 未设置时不传 --max-turns，超过 40 轮输出仍在墙钟内正常完成', async () => {
    const argv = buildClaudeArgv(spec({ limits: { wall_clock_s: 300, budget_usd: null } }))
    expect(argv).not.toContain('--max-turns')

    // 回放 45 轮（>40 轮）assistant 工具/思考事件并在墙钟内收敛到 result
    const lines = [
      ...Array.from({ length: 45 }, (_, i) =>
        JSON.stringify({
          type: 'assistant',
          message: {
            id: `m-${i + 1}`,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ),
      JSON.stringify({
        type: 'result',
        result: '{"ok":true}',
        usage: { input_tokens: 450, output_tokens: 225 },
        total_cost_usd: 0.05,
      }),
    ].join('\n')
    const { spawnFn, calls } = recordingSpawn(lines)
    const adapter = new ClaudeCodeAdapter({ spawnFn })
    const started = await adapter.startRun(
      spec({ limits: { wall_clock_s: 300, budget_usd: null } }),
    )
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(calls[0]).not.toContain('--max-turns')
    const res = await adapter.awaitResult(started.value)
    expect(res).toMatchObject({
      ok: true,
      value: {
        status: 'SUCCEEDED',
        text: '{"ok":true}',
        usage: { tokens_in: 450, tokens_out: 225, cost_usd: 0.05 },
      },
    })
  })

  it('固定 -p <prompt> --output-format stream-json --verbose', () => {
    const argv = buildClaudeArgv(spec(), { prompt: '做点什么' })
    expect(argv[0]).toBe('-p')
    expect(argv[1]).toBe('做点什么')
    const i = argv.indexOf('--output-format')
    expect(argv[i + 1]).toBe('stream-json')
    // 2.1.300：print + stream-json 缺 --verbose 直接报错
    expect(argv).toContain('--verbose')
  })

  it('Keel 工具名映射到 2.1.314 真实名：write→Write、read→Read、edit→Edit、bash→Bash', () => {
    const argv = buildClaudeArgv(
      spec({ permissions: { allowed_tools: ['read', 'write', 'edit', 'bash'], mode: 'manual' } }),
    )
    const i = argv.indexOf('--tools')
    expect(argv[i + 1]).toBe('Read,Write,Edit,Bash')
  })

  it('缺省不传 --model（项目不预设模型）', () => {
    const argv = buildClaudeArgv(spec())
    expect(argv).not.toContain('--model')
  })

  it('显式 model 才进 argv', () => {
    const argv = buildClaudeArgv(spec(), { model: 'deployment/claude-model' })
    const i = argv.indexOf('--model')
    expect(argv[i + 1]).toBe('deployment/claude-model')
  })

  it('buildClaudeArgv 只消费 opts.model；adapter 负责把 spec.model 解析进来', () => {
    const argv = buildClaudeArgv(spec({ model: 'deployment/spec-model' }))
    expect(argv).not.toContain('--model')
    expect(argv).not.toContain('deployment/spec-model')
  })

  it('空工具列表 → --tools 空串', () => {
    const argv = buildClaudeArgv(spec())
    const i = argv.indexOf('--tools')
    expect(i).toBeGreaterThanOrEqual(0)
    expect(argv[i + 1]).toBe('')
  })

  it('非空工具 → --tools 白名单', () => {
    const argv = buildClaudeArgv(
      spec({ permissions: { allowed_tools: ['Read', 'Edit'], mode: 'manual' } }),
    )
    const i = argv.indexOf('--tools')
    expect(argv[i + 1]).toBe('Read,Edit')
  })

  it('权限模式映射：manual → manual，accept_edits / auto → acceptEdits', () => {
    const mode = (m: 'manual' | 'accept_edits' | 'auto'): string => {
      const argv = buildClaudeArgv(spec({ permissions: { allowed_tools: [], mode: m } }))
      const i = argv.indexOf('--permission-mode')
      return argv[i + 1] ?? ''
    }
    expect(mode('manual')).toBe('manual')
    expect(mode('accept_edits')).toBe('acceptEdits')
    // dontAsk 在 2.1.300 下拒绝 Edit（headless 无人可问），不能映射过去
    expect(mode('auto')).toBe('acceptEdits')
    expect(mode('auto')).not.toBe('dontAsk')
  })

  it('deny_unlisted → --tools 精确清单 + --allowedTools 同清单（预授权，不是可用集）', () => {
    const argv = buildClaudeArgv(
      spec({ permissions: { allowed_tools: ['Read'], mode: 'deny_unlisted' } }),
    )
    const i = argv.indexOf('--permission-mode')
    expect(argv[i + 1]).toBe('manual')
    expect(argv[argv.indexOf('--tools') + 1]).toBe('Read')
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe('Read')
    expect(argv).not.toContain('Bash')
  })

  it('有 sessionRef 才加 --resume；没有则不加（不编造）', () => {
    expect(buildClaudeArgv(spec())).not.toContain('--resume')
    const argv = buildClaudeArgv(spec(), { sessionRef: 'sess-1' })
    const i = argv.indexOf('--resume')
    expect(argv[i + 1]).toBe('sess-1')
  })

  it('budget_usd 有值才加 --max-budget-usd', () => {
    expect(buildClaudeArgv(spec())).not.toContain('--max-budget-usd')
    const argv = buildClaudeArgv(
      spec({ limits: { wall_clock_s: 120, budget_usd: 1.5, max_turns: 4 } }),
    )
    const i = argv.indexOf('--max-budget-usd')
    expect(argv[i + 1]).toBe('1.5')
  })

  it('argv 不含 --json-schema / --no-session-persistence / --dangerously-skip-permissions', () => {
    const argv = buildClaudeArgv(spec())
    expect(argv).not.toContain('--json-schema')
    expect(argv).not.toContain('--no-session-persistence')
    expect(argv).not.toContain('--dangerously-skip-permissions')
  })

  it('argv 不含 --cwd（工作目录靠 spawn cwd）', () => {
    expect(buildClaudeArgv(spec())).not.toContain('--cwd')
  })

  it('缺省不传 --effort 与 --strict-mcp-config，显式开启才进入 argv', () => {
    const plain = buildClaudeArgv(spec())
    expect(plain).not.toContain('--effort')
    expect(plain).not.toContain('--strict-mcp-config')

    const withEffort = buildClaudeArgv(spec(), { effort: 'high', strictMcpConfig: true })
    expect(withEffort[withEffort.indexOf('--effort') + 1]).toBe('high')
    expect(withEffort).toContain('--strict-mcp-config')

    expect(() => buildClaudeArgv(spec(), { effort: '   ' })).toThrow(/effort/)
  })
})

describe('工具清单 toolInventory 与授权边界（2026-11-10 claude 2.1.314 实测）', () => {
  function toolsArgv(
    tools: readonly string[],
    mode: RunSpec['permissions']['mode'],
    allowShellFallback = false,
  ): string[] {
    return buildClaudeArgv(spec({ permissions: { allowed_tools: tools, mode } }), {
      allowShellFallback,
    })
  }

  function toolsOf(argv: string[]): string {
    return argv[argv.indexOf('--tools') + 1] ?? ''
  }

  it('原生名透传；别名与原生名去重并保留首次出现顺序', () => {
    expect(toolsOf(toolsArgv(['read', 'Read', 'bash', 'Bash', 'Write'], 'manual'))).toBe(
      'Read,Bash,Write',
    )
  })

  it('grep / find / ls 在 2.1.337 默认清单下原生直通 Grep / Glob；旧 2.1.314 清单才需 allowShellFallback 回退 Bash', () => {
    expect(CLAUDE_TOOL_INVENTORY_2_1_337).toContain('Grep')
    expect(CLAUDE_TOOL_INVENTORY_2_1_337).toContain('Glob')
    expect(toolsOf(toolsArgv(['grep', 'find', 'ls'], 'manual'))).toBe('Grep,Glob')
    expect(toolsArgv(['grep', 'find', 'ls'], 'manual')).not.toContain('Bash')

    expect(CLAUDE_SHELL_FALLBACK_TOOLS).toEqual(['grep', 'find', 'ls'])
    for (const tool of CLAUDE_SHELL_FALLBACK_TOOLS) {
      expect(() =>
        buildClaudeArgv(spec({ permissions: { allowed_tools: [tool], mode: 'manual' } }), {
          toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
        }),
      ).toThrow(/allowShellFallback/)
      const fallbackArgv = buildClaudeArgv(
        spec({ permissions: { allowed_tools: [tool], mode: 'manual' } }),
        { toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314, allowShellFallback: true },
      )
      expect(fallbackArgv).toContain('Bash')
      expect(fallbackArgv).not.toContain(tool)
    }
  })

  it('未来清单有原生 Grep / Glob / LS 时优先原生，不引入 Bash', () => {
    const r = resolveClaudeTools(['grep', 'find', 'ls'], ['Read', 'Grep', 'Glob', 'LS'])
    expect(r.ok && r.value).toEqual(['Grep', 'Glob', 'LS'])
    for (const tool of CLAUDE_SHELL_FALLBACK_TOOLS) {
      expect(resolveClaudeTools([tool], ['Read', 'Grep', 'Glob', 'LS']).ok).toBe(true)
    }
  })

  it('清单里没有 Bash 时回退被拒绝，不降级成空清单', () => {
    const r = resolveClaudeTools(['grep'], ['Read', 'Edit', 'Write'], true)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.detail).toContain('Bash')
  })

  it('delegate 按清单选 Task 或 Agent，两者都没有则拒绝', () => {
    expect(toolsOf(toolsArgv(['delegate'], 'manual'))).toBe('Task')
    const agent = resolveClaudeTools(['delegate'], ['Read', 'Agent'])
    expect(agent.ok && agent.value).toEqual(['Agent'])
    const none = resolveClaudeTools(['delegate'], ['Read', 'Edit'])
    expect(none.ok).toBe(false)
    if (none.ok) return
    expect(none.error.kind).toBe('CAPABILITY_UNSUPPORTED')
  })

  it('原生名不在清单里也拒绝（Task / Agent 不能互相冒充）', () => {
    expect(resolveClaudeTools(['Task'], ['Read', 'Agent']).ok).toBe(false)
    expect(resolveClaudeTools(['Agent'], CLAUDE_TOOL_INVENTORY_2_1_314).ok).toBe(false)
  })

  it('未知值在 startRun 前拒绝：返回 Result 错误且不启动进程', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const a = new ClaudeCodeAdapter({ spawnFn })
    const r = await a.startRun(
      spec({ permissions: { allowed_tools: ['Read', 'deploy'], mode: 'auto' } }),
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.detail).toContain('deploy')
    expect(calls.length).toBe(0)
  })

  it('构造参数 toolInventory 选择 Task 或 Agent，选不到就拒绝', async () => {
    const calls: string[][] = []
    const spawnFn = ((_bin: string, args: readonly string[]) => {
      calls.push([...args])
      const p = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      p.stdout = Readable.from([OK_STREAM])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn

    const withAgent = new ClaudeCodeAdapter({
      spawnFn,
      toolInventory: ['Read', 'Edit', 'Agent'],
    })
    const started = await withAgent.startRun(
      spec({ permissions: { allowed_tools: ['delegate'], mode: 'manual' } }),
    )
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await withAgent.awaitResult(started.value)
    expect(toolsOf(calls[0] ?? [])).toBe('Agent')

    const noDelegate = new ClaudeCodeAdapter({ spawnFn, toolInventory: ['Read', 'Edit'] })
    const rejected = await noDelegate.startRun(
      spec({
        idempotency_key: 't1/pm/2',
        permissions: { allowed_tools: ['delegate'], mode: 'manual' },
      }),
    )
    expect(rejected.ok).toBe(false)
    expect(calls.length).toBe(1)
  })

  it('auto 用同清单 --allowedTools 预授权（Bash 不是只 prompt 就完）', () => {
    const argv = toolsArgv(['read', 'bash'], 'auto')
    expect(toolsOf(argv)).toBe('Read,Bash')
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe('Read,Bash')
  })

  it('accept_edits 只在清单含 Bash 时预授权，编辑由 permission-mode 自动接受', () => {
    const noBash = toolsArgv(['read', 'write'], 'accept_edits')
    expect(noBash).not.toContain('--allowedTools')
    const withBash = toolsArgv(['read', 'bash'], 'accept_edits')
    expect(withBash[withBash.indexOf('--allowedTools') + 1]).toBe('Read,Bash')
  })

  it('manual 不做自动授权', () => {
    expect(toolsArgv(['read', 'bash'], 'manual')).not.toContain('--allowedTools')
  })

  it('空清单：--tools 空串且不附 --allowedTools（deny_unlisted 也不）', () => {
    const argv = toolsArgv([], 'deny_unlisted')
    expect(toolsOf(argv)).toBe('')
    expect(argv).not.toContain('--allowedTools')
  })

  it('--allowedTools 不会把清单外工具带进来', () => {
    const argv = toolsArgv(['read'], 'deny_unlisted')
    expect(argv.join(',')).not.toContain('Bash')
    expect(argv.join(',')).not.toContain('Write')
  })

  it('Write 在当前清单里是真实工具，新建文件不靠 Edit 冒充', () => {
    expect(CLAUDE_TOOL_INVENTORY_2_1_314).toContain('Write')
    expect(toolsOf(toolsArgv(['write'], 'accept_edits'))).toBe('Write')
    expect(CLAUDE_TOOL_INVENTORY_2_1_314).not.toContain('Grep')
    expect(CLAUDE_TOOL_INVENTORY_2_1_314).not.toContain('Glob')
    expect(CLAUDE_TOOL_INVENTORY_2_1_314).not.toContain('Agent')
  })
})

describe('renderPrompt —— context 的每个 section 都要真的进提示词', () => {
  function multiSectionSpec(): RunSpec {
    return spec({
      context: {
        context_id: 'c1',
        recipe_id: 'PM',
        recipe_version: '1',
        sections: [
          {
            id: 'role',
            source_ref: 'fixed:role/PM',
            source_kind: 'fixed',
            priority: 'required',
            content: '你是 PM。',
            tokens: 3,
          },
          {
            id: 'feedback',
            source_ref: 'artifact:feedback/t1',
            source_kind: 'artifact',
            priority: 'required',
            content: '## 用户反馈\n\nKEEL_MARKER_FEEDBACK',
            tokens: 8,
          },
          {
            id: 'prompt',
            source_ref: 'derived:session-manager',
            source_kind: 'derived',
            priority: 'required',
            content: '判断上面的用户反馈是否值得做。',
            tokens: 6,
          },
        ],
        total_tokens: 17,
        dropped: [],
      },
    })
  }

  it('全部 section 按顺序进入提示词，且阶段指令在最后', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const a = new ClaudeCodeAdapter({ spawnFn })

    const started = await a.startRun(multiSectionSpec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect((await a.awaitResult(started.value)).ok).toBe(true)

    // prompt 必须紧跟 -p（2.1.300：放末位会被当成没有输入）
    const prompt = calls[0]?.[1] ?? ''
    expect(prompt).toContain('你是 PM。')
    expect(prompt).toContain('KEEL_MARKER_FEEDBACK')
    expect(prompt.indexOf('KEEL_MARKER_FEEDBACK')).toBeLessThan(prompt.indexOf('判断上面的'))
  })

  it('spawn cwd 是 workspace.path，prompt 紧跟 -p，env 已剔除宿主运行时变量', async () => {
    const calls: { cwd: string | undefined; args: string[]; env: NodeJS.ProcessEnv }[] = []
    const spawnFn = ((
      _bin: string,
      args: readonly string[],
      opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
    ) => {
      calls.push({ cwd: opts?.cwd, args: [...args], env: opts?.env ?? {} })
      const p = new EventEmitter() as EventEmitter & {
        stdout: Readable
        stderr: Readable
      }
      p.stdout = Readable.from([OK_STREAM])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn

    // 模拟「Keel 跑在 Claude Code 会话里」：宿主变量必须被剔除，
    // 否则子 claude 会误判 provider 由宿主托管并拒绝 settings 里的模型。
    const injected: Record<string, string> = {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc-socks/x.sock',
      KEEL_MARKER_KEEP: 'kept',
    }
    const saved = new Map<string, string | undefined>()
    for (const [k, v] of Object.entries(injected)) {
      saved.set(k, process.env[k])
      process.env[k] = v
    }
    try {
      const a = new ClaudeCodeAdapter({ spawnFn })
      const started = await a.startRun(
        spec({ workspace: { path: '/ws/task-1', repo_id: 'r', branch: 'ai/x', untrusted: true } }),
      )
      expect(started.ok).toBe(true)
      if (!started.ok) return
      await a.awaitResult(started.value)
      expect(calls[0]?.cwd).toBe('/ws/task-1')
      expect(calls[0]?.args).not.toContain('--bare')
      expect(calls[0]?.args[0]).toBe('-p')
      expect(calls[0]?.args[1]).toBe('回复 ok')
      expect(calls[0]?.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined()
      expect(calls[0]?.env.CLAUDE_CODE_MESSAGING_SOCKET).toBeUndefined()
      // 其余环境原样保留（凭据、PATH、用户配置都不能被顺手删掉）
      expect(calls[0]?.env.KEEL_MARKER_KEEP).toBe('kept')
      expect(calls[0]?.env.PATH).toBe(process.env.PATH)
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) {
          delete process.env[k]
        } else {
          process.env[k] = v
        }
      }
    }
  })

  it('未指定 model 时 spawn argv 不含 --model', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const a = new ClaudeCodeAdapter({ spawnFn })
    const started = await a.startRun(spec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await a.awaitResult(started.value)
    expect(calls[0]).not.toContain('--model')
  })

  it('spec.resume_session_ref 透传 --resume，并保留读取范围、命令类别与末段助手文本到 turn_observation (#484)', async () => {
    const stream = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-r1' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'text', text: '正在定位关键模块' },
            {
              type: 'tool_use',
              id: 't1',
              name: 'Read',
              input: { file_path: '/ws/task-1/src/core.ts', offset: 1, limit: 80 },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm2',
          content: [
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm run test' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: false }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        session_id: 'sess-r1',
        is_error: true,
        result: '',
        total_cost_usd: 0.42,
        usage: { input_tokens: 200, output_tokens: 50 },
      }),
    ].join('\n')

    const calls: string[][] = []
    const spawnFn = ((_bin: string, args: readonly string[]) => {
      calls.push([...args])
      const p = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      p.stdout = Readable.from([stream])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn

    const a = new ClaudeCodeAdapter({ spawnFn })
    const started = await a.startRun(
      spec({
        workspace: { path: '/ws/task-1', repo_id: 'r', branch: 'ai/x', untrusted: true },
        resume_session_ref: 'sess-prev',
      }),
    )
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(calls[0]).toContain('--resume')
    expect(calls[0]?.[calls[0].indexOf('--resume') + 1]).toBe('sess-prev')
    const res = await a.awaitResult(started.value)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.status).toBe('FAILED')
    expect(res.value.turn_observation).toEqual({
      read_files: [{ path: 'src/core.ts', range: 'offset=1,limit=80' }],
      command_categories: ['read', 'test'],
      tool_call_count: 2,
      edit_or_write_count: 0,
      last_assistant_text: '正在定位关键模块',
      repeated_probe: null,
    })
  })

  it('spec.model 进入 spawn argv（编排器按 stage / role 解析的最终值）', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const a = new ClaudeCodeAdapter({ spawnFn })
    const started = await a.startRun(spec({ model: 'deployment/claude-model' }))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await a.awaitResult(started.value)
    const args = calls[0] ?? []
    expect(args[args.indexOf('--model') + 1]).toBe('deployment/claude-model')
  })
})

describe('契约拒绝 —— 不得降级执行', () => {
  it('native 输出模式被拒绝（本任务不接线 json-schema）', async () => {
    const a = new ClaudeCodeAdapter()
    const r = await a.startRun(spec({ output_contract: { schema_ref: 'x', mode: 'native' } }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.retryable).toBe(false)
  })

  it('thinking 通过 --effort 传入且 spec.thinking 覆盖 opts.thinking；非法值在 startRun 前拒绝', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const fromOpts = new ClaudeCodeAdapter({ spawnFn, thinking: 'high', strictMcpConfig: true })
    const r1 = await fromOpts.startRun(spec({ idempotency_key: 'effort-1' }))
    expect(r1.ok).toBe(true)
    if (r1.ok) await fromOpts.awaitResult(r1.value)
    expect(calls[0]?.[calls[0].indexOf('--effort') + 1]).toBe('high')
    expect(calls[0]).toContain('--strict-mcp-config')

    const r2 = await fromOpts.startRun(spec({ idempotency_key: 'effort-2', thinking: 'max' }))
    expect(r2.ok).toBe(true)
    if (r2.ok) await fromOpts.awaitResult(r2.value)
    expect(calls[1]?.[calls[1].indexOf('--effort') + 1]).toBe('max')

    for (const bad of ['   ', 'turbo']) {
      const rejected = await fromOpts.startRun(
        spec({ idempotency_key: `effort-bad-${bad}`, thinking: bad }),
      )
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    }
    expect(calls.length).toBe(2)
  })

  it('相同 idempotency_key 不启动第二个进程', async () => {
    const { spawnFn, calls } = recordingSpawn()
    const a = new ClaudeCodeAdapter({ spawnFn })
    const s = spec()
    const first = await a.startRun(s)
    const second = await a.startRun(s)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.value.run_id).toBe(first.value.run_id)
    expect(calls.length).toBe(1)
  })

  it('result 无文本 → PROTOCOL_ERROR（post_validate 不能拿空串冒充成功）', async () => {
    const spawnFn = ((_bin: string, _args: readonly string[]) => {
      const p = new EventEmitter() as EventEmitter & {
        stdout: Readable
        stderr: Readable
      }
      p.stdout = Readable.from(['{"type":"result","result":"","is_error":false}\n'])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn
    const a = new ClaudeCodeAdapter({ spawnFn })
    const started = await a.startRun(spec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await a.awaitResult(started.value)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('PROTOCOL_ERROR')
  })
})

describe('interrupt 杀子进程(注入 spawn fixture)', () => {
  interface FakeProc {
    pid: number
    killed: Array<string | number>
    stdout: { on: () => void }
    stderr: { on: () => void }
    on: (ev: 'error' | 'close', cb: (code?: number | null) => void) => void
    kill: (signal: string | number) => boolean
    emitClose: (code: number) => void
  }

  function hangingSpawn(): { spawnFn: typeof spawn; procs: FakeProc[] } {
    const procs: FakeProc[] = []
    const spawnFn = ((_cmd: string, _args: readonly string[]): unknown => {
      const closeHandlers: Array<(code?: number | null) => void> = []
      const pid = 41000 + procs.length
      const proc: FakeProc = {
        pid,
        killed: [],
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (ev, cb) => {
          if (ev === 'close') closeHandlers.push(cb)
        },
        kill: (signal) => {
          proc.killed.push(signal)
          return true
        },
        emitClose: (code) => {
          for (const cb of closeHandlers) cb(code)
        },
      }
      procs.push(proc)
      return proc
    }) as typeof spawn
    return { spawnFn, procs }
  }

  it('interrupt 对进程组发 SIGTERM,awaitResult 收敛为 CANCELLED', async () => {
    const { spawnFn, procs } = hangingSpawn()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new ClaudeCodeAdapter({ spawnFn, interruptKillTimeoutMs: 5 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return
      const pid = procs[0]?.pid
      const intr = await adapter.interrupt(started.value, 'cancelled')
      expect(intr.ok).toBe(true)
      expect(killSpy).toHaveBeenCalledWith(-(pid as number), 'SIGTERM')
      procs[0]?.emitClose(143)
      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.status).toBe('CANCELLED')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('interrupt reason=timeout → TIMEOUT; cancelled → CANCELLED', async () => {
    async function runWith(reason: 'cancelled' | 'timeout') {
      const { spawnFn, procs } = hangingSpawn()
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        const adapter = new ClaudeCodeAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
        const started = await adapter.startRun(spec())
        expect(started.ok).toBe(true)
        if (!started.ok) return null
        await adapter.interrupt(started.value, reason)
        procs[0]?.emitClose(143)
        const res = await adapter.awaitResult(started.value)
        return res.ok ? res.value.status : null
      } finally {
        killSpy.mockRestore()
      }
    }
    expect(await runWith('timeout')).toBe('TIMEOUT')
    expect(await runWith('cancelled')).toBe('CANCELLED')
  })
})

// ────────────── #74-1 · 中断前已上报的 usage 必须入账 ──────────────

describe('中断前的 usage 入账（#74）', () => {
  interface Proc {
    pid: number
    stdout: { on: (ev: 'data', cb: (chunk: Buffer) => void) => void }
    stderr: { on: () => void }
    on: (ev: 'error' | 'close', cb: (code?: number | null) => void) => void
    kill: (signal: string | number) => boolean
    emitData: (line: string) => void
    emitClose: (code: number) => void
  }

  function spawnWithStdout(): { spawnFn: typeof spawn; procs: Proc[] } {
    const procs: Proc[] = []
    const spawnFn = ((_cmd: string, _args: readonly string[]): unknown => {
      const dataHandlers: Array<(chunk: Buffer) => void> = []
      const closeHandlers: Array<(code?: number | null) => void> = []
      const pid = 43000 + procs.length
      const proc: Proc = {
        pid,
        stdout: { on: (_ev, cb) => dataHandlers.push(cb) },
        stderr: { on: () => {} },
        on: (ev, cb) => {
          if (ev === 'close') closeHandlers.push(cb)
        },
        kill: () => true,
        emitData: (line) => {
          for (const cb of dataHandlers) cb(Buffer.from(line))
        },
        emitClose: (code) => {
          for (const cb of closeHandlers) cb(code)
        },
      }
      procs.push(proc)
      return proc
    }) as unknown as typeof spawn
    return { spawnFn, procs }
  }

  const ASSISTANT =
    '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":2}}}\n'

  it('无 result 时 TIMEOUT 以最后一条可归属的增量结算', async () => {
    const { spawnFn, procs } = spawnWithStdout()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new ClaudeCodeAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return

      procs[0]?.emitData(
        '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}\n',
      )
      procs[0]?.emitData(ASSISTANT)
      procs[0]?.emitData(
        '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":19}}}\n',
      )
      await adapter.interrupt(started.value, 'timeout')
      procs[0]?.emitClose(143)

      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.status).toBe('TIMEOUT')
      expect(res.value.usage.tokens_in).toBe(10)
      expect(res.value.usage.tokens_out).toBe(19)
      expect(res.value.usage.cost_basis).toBe('unavailable')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('已有 result → 用 result 聚合值，不与 assistant 求和重复计数', async () => {
    const { spawnFn, procs } = spawnWithStdout()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new ClaudeCodeAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return

      procs[0]?.emitData(ASSISTANT)
      procs[0]?.emitData(
        '{"type":"result","result":"done","total_cost_usd":0.01,"usage":{"input_tokens":100,"output_tokens":20}}\n',
      )
      await adapter.interrupt(started.value, 'cancelled')
      procs[0]?.emitClose(143)

      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.usage.tokens_in).toBe(100)
      expect(res.value.usage.tokens_out).toBe(20)
      expect(res.value.usage.cost_basis).toBe('estimated')
    } finally {
      killSpy.mockRestore()
    }
  })
})

const REQUIRE_CLAUDE = process.env.KEEL_REQUIRE_CLAUDE === '1'

describe('requireClaudeAuth · 认证门禁', () => {
  const savedKey = process.env.ANTHROPIC_API_KEY
  const savedToken = process.env.ANTHROPIC_AUTH_TOKEN

  afterEach(() => {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = savedKey
    if (savedToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = savedToken
  })

  function noEnv(): void {
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
  }

  it('环境 ANTHROPIC_API_KEY → 放行，且不探测 CLI', () => {
    noEnv()
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    let probed = false
    const r = requireClaudeAuth('claude', () => {
      probed = true
      return false
    })
    expect(r.ok).toBe(true)
    expect(probed).toBe(false)
    expect(envCredentialName()).toBe('ANTHROPIC_API_KEY')
  })

  it('环境 ANTHROPIC_AUTH_TOKEN（网关）→ 放行', () => {
    noEnv()
    process.env.ANTHROPIC_AUTH_TOKEN = 'gateway-token'
    const r = requireClaudeAuth('claude', () => false)
    expect(r.ok).toBe(true)
    expect(envCredentialName()).toBe('ANTHROPIC_AUTH_TOKEN')
  })

  it('无环境凭据 + CLI 报已登录 → 放行（settings 里的网关配置）', () => {
    noEnv()
    const r = requireClaudeAuth('claude', () => true)
    expect(r.ok).toBe(true)
  })

  it('无环境凭据 + CLI 报未登录 → AUTH_FAILED，文案列出三条路径', () => {
    noEnv()
    const r = requireClaudeAuth('claude', () => false)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('AUTH_FAILED')
    expect(r.error.retryable).toBe(false)
    expect(r.error.detail).toMatch(/claude auth login/)
    expect(r.error.detail).toMatch(/ANTHROPIC_API_KEY/)
    expect(r.error.detail).toMatch(/ANTHROPIC_AUTH_TOKEN/)
    expect(r.error.detail).toBe(claudeAuthMissingDetail())
  })

  it('探测不可判定（缺二进制）→ 不误报 AUTH_FAILED，交给二进制闸门', () => {
    noEnv()
    const r = requireClaudeAuth('keel-no-such-claude-bin-xyz', () => null)
    expect(r.ok).toBe(true)
  })

  it('空白环境值不算凭据', () => {
    noEnv()
    process.env.ANTHROPIC_API_KEY = '   '
    expect(envCredentialName()).toBeUndefined()
  })
})

describe('同 run_id 多轮（R-007 回灌）—— 不得串到上一轮', () => {
  function stream(text: string): string {
    return `${JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      total_cost_usd: 0.01,
    })}\n`
  }

  it('第二轮 awaitResult 拿到第二轮自己的输出', async () => {
    let call = 0
    const spawnFn = ((_bin: string, _args: readonly string[]) => {
      call += 1
      const p = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      p.stdout = Readable.from([stream(call === 1 ? '第一轮' : '第二轮')])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn

    const a = new ClaudeCodeAdapter({ spawnFn })
    const t1 = await a.startRun(spec({ idempotency_key: 't1/develop/1#turn1' }))
    const t2 = await a.startRun(spec({ idempotency_key: 't1/develop/1#turn2' }))
    expect(t1.ok && t2.ok).toBe(true)
    if (!t1.ok || !t2.ok) return

    const r1 = await a.awaitResult(t1.value)
    const r2 = await a.awaitResult(t2.value)
    expect(r1.ok && r1.value.text).toBe('第一轮')
    expect(r2.ok && r2.value.text).toBe('第二轮')
  })

  it('interrupt 打到**当前轮**的进程，而不是上一轮的陈旧 state', async () => {
    interface FakeProc {
      pid: number
      stdout: { on: () => void }
      stderr: { on: () => void }
      on: (ev: 'error' | 'close', cb: (code?: number | null) => void) => void
      emitClose: (code: number | null) => void
    }
    const procs: FakeProc[] = []
    const spawnFn = ((_cmd: string, _args: readonly string[]): unknown => {
      const closeHandlers: Array<(code?: number | null) => void> = []
      const index = procs.length
      const proc: FakeProc = {
        pid: 20000 + index,
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (ev, cb) => {
          if (ev === 'close') closeHandlers.push(cb)
        },
        emitClose: (code) => {
          for (const cb of closeHandlers) cb(code)
        },
      }
      procs.push(proc)
      // 第一轮已经结束；第二轮挂住不回（真实进程仍在跑）
      if (index === 0) setImmediate(() => proc.emitClose(0))
      return proc
    }) as typeof spawn

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const a = new ClaudeCodeAdapter({ spawnFn, interruptKillTimeoutMs: 5 })
      const t1 = await a.startRun(spec({ idempotency_key: 't1/develop/1#turn1' }))
      const t2 = await a.startRun(spec({ idempotency_key: 't1/develop/1#turn2' }))
      expect(t1.ok && t2.ok).toBe(true)
      if (!t1.ok || !t2.ok) return
      await a.awaitResult(t1.value)

      await a.interrupt(t2.value, 'timeout')
      // 打中的必须是第二轮的进程组，不是第一轮那个已经结束的
      expect(killSpy).toHaveBeenCalledWith(-(procs[1]?.pid as number), 'SIGTERM')
      expect(killSpy).not.toHaveBeenCalledWith(-(procs[0]?.pid as number), 'SIGTERM')

      procs[1]?.emitClose(null)
      const r2 = await a.awaitResult(t2.value)
      expect(r2.ok && r2.value.status).toBe('TIMEOUT')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('非零退出且 stdout 含 stream-json is_error 文本时，连同 stderr 警告一并保留真实上游报错', async () => {
    const rateLimitLine = `${JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'API Error: Request rejected (429) · rate_limit_error',
    })}\n`
    const spawnFn = ((_bin: string, _args: readonly string[]) => {
      const p = new EventEmitter() as EventEmitter & {
        stdout: Readable
        stderr: Readable
      }
      p.stdout = Readable.from([rateLimitLine])
      p.stderr = Readable.from(['[claude-code:unrecognized_model] {"model":"custom"}\n'])
      p.stdout.on('end', () => setImmediate(() => p.emit('close', 1)))
      return p
    }) as unknown as typeof spawn

    const a = new ClaudeCodeAdapter({ spawnFn })
    const started = await a.startRun(spec({ idempotency_key: 't1/pm/rate-limit' }))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const result = await a.awaitResult(started.value)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.kind).toBe('HARNESS_UNAVAILABLE')
    expect(result.error.detail).toContain('API Error: Request rejected (429)')
    expect(result.error.detail).toContain('[claude-code:unrecognized_model]')
  })
})

describe('sanitizeClaudeEnv · 宿主运行时变量不进子进程', () => {
  it('剔除宿主托管 / 会话身份 / IPC 变量，其余原样保留', () => {
    const out = sanitizeClaudeEnv({
      CLAUDECODE: '1',
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      CLAUDE_CODE_MODEL_CATALOG: '0',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc.sock',
      CLAUDE_CODE_MESSAGING_TOKEN: 't',
      CLAUDE_CODE_SESSION_ID: 's',
      // 真正的配置与运行前提：必须保留
      ANTHROPIC_AUTH_TOKEN: 'token',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      CLAUDE_CONFIG_DIR: '/home/u/.claude-work',
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://proxy:8080',
    })
    expect(out.CLAUDECODE).toBeUndefined()
    expect(out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined()
    expect(out.CLAUDE_CODE_MODEL_CATALOG).toBeUndefined()
    expect(out.CLAUDE_CODE_MESSAGING_SOCKET).toBeUndefined()
    expect(out.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined()
    expect(out.CLAUDE_CODE_SESSION_ID).toBeUndefined()

    expect(out.ANTHROPIC_AUTH_TOKEN).toBe('token')
    expect(out.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3425')
    expect(out.CLAUDE_CONFIG_DIR).toBe('/home/u/.claude-work')
    expect(out.PATH).toBe('/usr/bin')
    expect(out.HTTPS_PROXY).toBe('http://proxy:8080')
  })

  it('不改原 env（纯函数）', () => {
    const src = { CLAUDECODE: '1', PATH: '/usr/bin' }
    sanitizeClaudeEnv(src)
    expect(src.CLAUDECODE).toBe('1')
  })
})

describe('requireClaudeBinary', () => {
  it('找不到二进制 → HARNESS_UNAVAILABLE（可重试 kind，但 CLI 在进 loop 前返回）', () => {
    const r = requireClaudeBinary('keel-no-such-claude-bin-xyz')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('HARNESS_UNAVAILABLE')
    expect(r.error.detail).toMatch(/T-031/)
    expect(r.error.detail).toMatch(/claude/)
  })
})

describe.skipIf(!REQUIRE_CLAUDE)('真实集成：claude CLI（不进默认 check）', () => {
  it('claude 可执行 —— 开启门控后缺失即失败而非跳过', async () => {
    const { execFileSync } = await import('node:child_process')
    expect(() => execFileSync('claude', ['--version'], { stdio: 'pipe' })).not.toThrow()
  })

  it('Write 真实可用：--tools Write 能新建文件（不是靠 Edit 冒充）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-claude-write-'))
    try {
      const base = spec()
      const a = new ClaudeCodeAdapter()
      const started = await a.startRun({
        ...base,
        workspace: { path: dir, repo_id: 'r', branch: 'main', untrusted: false },
        context: {
          ...base.context,
          sections: [
            {
              id: 'write-probe',
              source_ref: 'fixed:test',
              source_kind: 'fixed',
              priority: 'required',
              content:
                '用 Write 工具在当前目录创建 keel-write-probe.txt，内容恰为 HARNESS-WRITE-OK。不要用 Bash。',
              tokens: 20,
            },
          ],
        },
        permissions: { allowed_tools: ['write'], mode: 'auto' },
      })
      expect(started.ok).toBe(true)
      if (!started.ok) return
      const res = await a.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.status).toBe('SUCCEEDED')
      expect((await readFile(join(dir, 'keel-write-probe.txt'), 'utf8')).trim()).toBe(
        'HARNESS-WRITE-OK',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 180000)
})
