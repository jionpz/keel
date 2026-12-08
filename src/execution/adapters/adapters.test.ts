/**
 * Harness Adapter 测试。
 *
 * 分三层，各测各的：
 *   1. 纯函数（解析、tier、argv）—— 用真实抓到的样本，不起进程
 *   2. 契约拒绝 —— 不起进程
 *   3. 真实集成 —— 真调 omp（模型由 omp 自身配置决定）
 *
 * 第 3 层慢且花钱，但**不做 mock**：
 * mock 一个 harness 等于验证「我以为它会怎样」，而不是「它实际怎样」。
 * 本项目此前已经因为「未经反例验证的检查」吃过亏。
 *
 * 第 3 层的运行条件（2026-08-23 分层门控）：
 * 需要 `KEEL_REQUIRE_OMP=1` 显式开启。它同时要求 omp 二进制与推理网关可达，
 * 因此只在本机与验收环境跑；GitHub Actions runner 没有 omp，
 * 不门控则 CI 永远红。这不是「不可用就跳过」——
 * 未开启时该层整体不注册，`pnpm run test:acceptance` 是它的显式入口
 * （vitest.acceptance.config.ts 已含 `*.test.ts` 之外的真实集成）。
 */

import { execFileSync, type spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { ProgressEvent, RunSpec } from '../../contracts/harness-adapter.js'
import { TIER_REQUIREMENTS } from '../../shared/ids.js'
import { CLAUDE_CAPABILITIES } from './claude-code.js'
import { buildArgv, OMP_CAPABILITIES, OmpAdapter } from './omp.js'
import { OmpStreamParser, parseOmpStream } from './omp-parse.js'
import { tierOf } from './tier.js'

const FIXTURE = fileURLToPath(
  new URL('./__fixtures__/omp-resume-with-thinking.jsonl', import.meta.url),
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

// ───────────────────────── 1. 纯函数 ─────────────────────────

describe('parseOmpStream —— 用真实抓到的事件流', () => {
  it('从首个 session 事件取出 resume 句柄', async () => {
    const parsed = parseOmpStream(await readFile(FIXTURE, 'utf8'))
    expect(parsed.sessionRef).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('正确处理 thinking block —— 不假设 content[0] 是 text', async () => {
    const parsed = parseOmpStream(await readFile(FIXTURE, 'utf8'))
    // 这条样本是 omp 返回的 [{type:'thinking'}, {type:'text'}]
    expect(parsed.nonTextBlocks).toBeGreaterThan(0)
    expect(parsed.text).toBe('4271')
  })

  it('抽出 usage 与成本，口径报 estimated', async () => {
    const parsed = parseOmpStream(await readFile(FIXTURE, 'utf8'))
    expect(parsed.usage.tokens_in).toBeGreaterThan(0)
    expect(parsed.usage.cost_usd).toBeGreaterThan(0)
    // 文档未说明 OMP 的 cost 是 billed 还是 estimated —— 保守起见按 estimated
    expect(parsed.usage.cost_basis).toBe('estimated')
  })

  it('非 JSON 行被收集而非丢弃（omp 的错误信息走这里）', () => {
    const parsed = parseOmpStream('Error: Session "x" not found.\n')
    expect(parsed.nonJsonLines).toHaveLength(1)
    expect(parsed.sawAgentEnd).toBe(false)
  })

  it('无 cost 时报 unavailable，不用 0 冒充', () => {
    const parsed = parseOmpStream('{"type":"agent_end","messages":[]}\n')
    expect(parsed.usage.cost_usd).toBeNull()
    expect(parsed.usage.cost_basis).toBe('unavailable')
  })
})

describe('OmpStreamParser —— 增量解析与进展事件', () => {
  it('任意 chunk 切分下，最终 ParsedRun 与整段解析逐字段一致', async () => {
    const full = await readFile(FIXTURE, 'utf8')
    const expected = parseOmpStream(full)

    for (const size of [1, 3, 11, 97, full.length]) {
      const parser = new OmpStreamParser(() => 0)
      for (let i = 0; i < full.length; i += size) parser.push(full.slice(i, i + size))
      expect(parser.end()).toEqual(expected)
    }
  })

  it('半行不解析；跨 chunk 拼接后只产出一个事件', () => {
    const parser = new OmpStreamParser(() => 7)
    expect(parser.push('{"type":"turn_')).toEqual([])
    expect(parser.push('start"}\n')).toEqual([{ kind: 'turn_start', at: 7 }])
  })

  it('一个 chunk 含多行时逐行产出；空 chunk / 纯换行不产生事件', () => {
    const parser = new OmpStreamParser(() => 1)
    const events = parser.push(
      '{"type":"session","id":"s1"}\n{"type":"agent_start"}\n\n{"type":"turn_start"}\n',
    )
    expect(events.map((e) => e.kind)).toEqual(['session', 'agent_start', 'turn_start'])
    expect(events[0]).toMatchObject({ kind: 'session', sessionRef: 's1' })
    expect(parser.push('')).toEqual([])
    expect(parser.push('\n')).toEqual([])
  })

  it('尾部无换行：push 不出事件，end() 仍能解析', () => {
    const parser = new OmpStreamParser(() => 2)
    expect(parser.push('{"type":"agent_end","messages":[]}')).toEqual([])
    const parsed = parser.end()
    expect(parsed.sawAgentEnd).toBe(true)
  })

  it('进展事件覆盖工具执行；advisor_cost_changed 不算', () => {
    const parser = new OmpStreamParser(() => 3)
    const events = parser.push(
      [
        '{"type":"turn_start"}',
        '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta"}}',
        '{"type":"tool_execution_start"}',
        '{"type":"tool_execution_update"}',
        '{"type":"tool_execution_end"}',
        '{"type":"advisor_cost_changed"}',
        '{"type":"turn_end"}',
        '{"type":"agent_end","messages":[]}',
      ].join('\n') + '\n',
    )
    expect(events.map((e) => e.kind)).toEqual([
      'turn_start',
      'message_update',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'turn_end',
      'agent_end',
    ])
  })

  it('非 JSON 错误行仍进 nonJsonLines；进程异常结束时已产出的进展不丢', () => {
    const parser = new OmpStreamParser(() => 4)
    const events = parser.push('{"type":"turn_start"}\nError: boom\n')
    expect(events.map((e) => e.kind)).toEqual(['turn_start'])
    const parsed = parser.end()
    expect(parsed.nonJsonLines).toEqual(['Error: boom'])
    expect(parsed.sawAgentEnd).toBe(false)
  })
})

describe('OmpStreamParser —— 多轮文本与用量', () => {
  const USAGE = { input: 10, output: 3, cost: { total: 0.125 } }

  function assistant(text: string) {
    return { role: 'assistant', content: [{ type: 'text', text }], usage: USAGE }
  }

  function event(type: string, payload: Record<string, unknown>): string {
    return `${JSON.stringify({ type, ...payload })}\n`
  }

  it('多轮 assistant 文本以单个换行分隔，而不是直接拼接', () => {
    const parsed = parseOmpStream(
      event('agent_end', { messages: [assistant('A'), assistant('B')] }),
    )
    expect(parsed.text).toBe('A\nB')
  })

  it('分别经 agent_end / message_end / turn_end 输入时都累计两轮用量', () => {
    const sources: Record<string, string> = {
      agent_end: event('agent_end', { messages: [assistant('A'), assistant('B')] }),
      message_end:
        event('message_end', { message: assistant('A') }) +
        event('message_end', { message: assistant('B') }),
      turn_end:
        event('turn_end', { message: assistant('A') }) +
        event('turn_end', { message: assistant('B') }),
    }

    for (const [source, stdout] of Object.entries(sources)) {
      const { usage } = parseOmpStream(stdout)
      expect(usage.tokens_in, source).toBe(20)
      expect(usage.tokens_out, source).toBe(6)
      expect(usage.cost_usd, source).toBeCloseTo(0.25)
    }
  })

  it('同一批消息先逐轮 message_end / turn_end 再由 agent_end 汇总：文本与用量只计一次', () => {
    const stdout =
      event('message_end', { message: assistant('A') }) +
      event('turn_end', { message: assistant('A') }) +
      event('message_end', { message: assistant('B') }) +
      event('turn_end', { message: assistant('B') }) +
      event('agent_end', { messages: [assistant('A'), assistant('B')] })

    const parsed = parseOmpStream(stdout)
    expect(parsed.text).toBe('A\nB')
    expect(parsed.usage.tokens_in).toBe(20)
    expect(parsed.usage.tokens_out).toBe(6)
    expect(parsed.usage.cost_usd).toBeCloseTo(0.25)
  })

  it('单轮样例的文本、用量、非文本块、错误行与 sessionRef 保持不变', async () => {
    const parsed = parseOmpStream(await readFile(FIXTURE, 'utf8'))
    expect(parsed.text).toBe('4271')
    expect(parsed.usage.tokens_in).toBe(208)
    expect(parsed.usage.tokens_out).toBe(27)
    expect(parsed.usage.cost_usd).toBeCloseTo(0.0001485008)
    expect(parsed.usage.cost_basis).toBe('estimated')
    expect(parsed.nonTextBlocks).toBe(1)
    expect(parsed.nonJsonLines).toEqual([])
    expect(parsed.sessionRef).toBe('01a02c8d-a91d-7000-8d73-c6bfe22ee1e6')
  })
})

describe('OmpAdapter · onProgress 进展通道', () => {
  function streamingSpawn(chunks: readonly string[], pid = 4321): typeof spawn {
    return ((_bin: string, _args: readonly string[]) => {
      const p = new EventEmitter() as EventEmitter & {
        pid: number
        stdout: Readable
        stderr: Readable
      }
      p.pid = pid
      p.stdout = Readable.from([...chunks])
      p.stderr = Readable.from([])
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn
  }

  it('运行期间逐 chunk 回调；首个事件带 pid / pgid / startedAt', async () => {
    const chunks = [
      '{"type":"session","id":"s1"}\n{"type":"agent_start"}\n',
      '{"type":"turn_start"}\n{"type":"tool_execution_start"}\n',
      '{"type":"agent_end","messages":[]}\n',
    ]
    const seen: ProgressEvent[] = []
    const adapter = new OmpAdapter({ spawnFn: streamingSpawn(chunks) })
    const started = await adapter.startRun(spec(), {
      onProgress: (event) => seen.push(event),
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await adapter.awaitResult(started.value)

    expect(seen.map((e) => e.kind)).toEqual([
      'spawn',
      'session',
      'agent_start',
      'turn_start',
      'tool_execution_start',
      'agent_end',
    ])
    expect(seen[0]).toMatchObject({ pid: 4321, pgid: 4321 })
    expect(seen[0]?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    // 进程信息只随首个事件携带，避免每条心跳重复写
    expect(seen[1]?.pid).toBeUndefined()
  })

  it('message_update 在 adapter 层合并（250ms 窗口）', async () => {
    const many = Array.from(
      { length: 5 },
      () => '{"type":"message_update","assistantMessageEvent":{"type":"text_delta"}}',
    ).join('\n')
    const chunks = [`${many}\n{"type":"agent_end","messages":[]}\n`]
    const seen: ProgressEvent[] = []
    const adapter = new OmpAdapter({ spawnFn: streamingSpawn(chunks) })
    const started = await adapter.startRun(spec(), {
      onProgress: (event) => seen.push(event),
    })
    if (!started.ok) return
    await adapter.awaitResult(started.value)

    expect(seen.filter((e) => e.kind === 'message_update')).toHaveLength(1)
  })

  it('不传 onProgress 时行为不变', async () => {
    const adapter = new OmpAdapter({
      spawnFn: streamingSpawn(['{"type":"agent_end","messages":[]}\n']),
    })
    const started = await adapter.startRun(spec())
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(true)
    expect(res.ok && res.value.status).toBe('SUCCEEDED')
  })
})

describe('tier 由 capability 推导，不硬编码', () => {
  it('OMP 是 L2', () => {
    expect(tierOf(OMP_CAPABILITIES)).toBe('L2')
  })

  it('Claude Code 是 L2（本任务接入的第二个 AI harness）', () => {
    expect(tierOf(CLAUDE_CAPABILITIES)).toBe('L2')
    expect(CLAUDE_CAPABILITIES).not.toContain('CAP-STRUCTURED_OUTPUT')
  })

  it('去掉 CAP-COST 就降到 L1 —— tier 随能力集合变', () => {
    const without = OMP_CAPABILITIES.filter((c) => c !== 'CAP-COST')
    expect(tierOf(without)).toBe('L1')
  })

  it('缺 CAP-STRUCTURED_OUTPUT 不影响档次（ADR-0005 修订后能力正交）', () => {
    expect(OMP_CAPABILITIES).not.toContain('CAP-STRUCTURED_OUTPUT')
    expect(tierOf(OMP_CAPABILITIES)).toBe('L2')
  })

  it('缺 CAP-HEADLESS 直接拒绝', () => {
    expect(() => tierOf(['CAP-RESUME'])).toThrow()
  })

  it('TIER_REQUIREMENTS 与 tierOf 互证 —— 各级别要求恰好推出该级别(#1-07)', () => {
    for (const tier of ['L0', 'L1', 'L2'] as const) {
      expect(tierOf(TIER_REQUIREMENTS[tier]), `${tier} 的要求应推出 ${tier}`).toBe(tier)
      // 级别是嵌套的：L2 ⊇ L1 ⊇ L0
      const lower = TIER_REQUIREMENTS.L0.every((c) => TIER_REQUIREMENTS[tier].includes(c))
      expect(lower, `${tier} 应含 L0 的全部能力`).toBe(true)
    }
  })

  it('STRUCTURED_OUTPUT 不在阶梯内(ADR-0005)—— L1 不含它', () => {
    expect(TIER_REQUIREMENTS.L1).not.toContain('CAP-STRUCTURED_OUTPUT')
    expect(TIER_REQUIREMENTS.L2).not.toContain('CAP-STRUCTURED_OUTPUT')
  })

  it('L1 要求去掉 CAP-RESUME → 降 L0(表与推导互证反方向,R10)', () => {
    const l1WithoutResume = TIER_REQUIREMENTS.L1.filter((c) => c !== 'CAP-RESUME')
    expect(tierOf(l1WithoutResume)).toBe('L0')
  })
})

describe('buildArgv', () => {
  it('保留用户环境的扩展 / skills / rules（不加屏蔽开关）', () => {
    const argv = buildArgv(spec(), 'fallback-model')
    expect(argv).not.toContain('--no-extensions')
    expect(argv).not.toContain('--no-skills')
    expect(argv).not.toContain('--no-rules')
    const trustedArgv = buildArgv(
      spec({ workspace: { path: '/tmp', repo_id: 'r', branch: 'main', untrusted: false } }),
      'm',
    )
    expect(trustedArgv).not.toContain('--no-extensions')
  })

  it('空工具列表 → --no-tools；非空 → 白名单', () => {
    expect(buildArgv(spec(), 'm')).toContain('--no-tools')
    const withTools = buildArgv(
      spec({ permissions: { allowed_tools: ['read', 'grep'], mode: 'manual' } }),
      'm',
    )
    expect(withTools).toContain('--tools=read,grep')
  })

  it('权限模式映射到 omp 的 approval-mode', () => {
    expect(buildArgv(spec({ permissions: { allowed_tools: [], mode: 'auto' } }), 'm')).toContain(
      '--approval-mode=yolo',
    )
    expect(
      buildArgv(spec({ permissions: { allowed_tools: [], mode: 'accept_edits' } }), 'm'),
    ).toContain('--approval-mode=write')
  })

  it('固定使用 -p --mode=json', () => {
    const argv = buildArgv(spec(), 'm')
    expect(argv.slice(0, 2)).toEqual(['-p', '--mode=json'])
  })

  it('未指定模型时 argv 不含 --model（项目不预设模型）', () => {
    const argv = buildArgv(spec())
    expect(argv).not.toContain('--model')
  })

  it('adapter 级 fallback model 原样透传', () => {
    const argv = buildArgv(spec(), 'deployment/default-model')
    const i = argv.indexOf('--model')
    expect(argv[i + 1]).toBe('deployment/default-model')
  })

  it('spec.model 覆盖 adapter fallback —— 编排器按 stage 路由出的最终值', () => {
    const argv = buildArgv(spec({ model: 'deployment/stage-model' }), 'fallback-model')
    const i = argv.indexOf('--model')
    expect(argv[i + 1]).toBe('deployment/stage-model')
    expect(argv).not.toContain('fallback-model')
  })

  it('没有 spec.model 时仍用 fallback（adapter 级配置，不是项目缺省）', () => {
    const argv = buildArgv(spec(), 'fallback-model')
    const i = argv.indexOf('--model')
    expect(argv[i + 1]).toBe('fallback-model')
  })
})

/**
 * 提示词渲染 —— **模型实际收到的字节**，不是我们以为它收到的。
 *
 * 这一层此前是空的，于是 Session Manager 把 ContextBuilder 造好的
 * role / feedback / rfc 全部丢掉、只留阶段指令这件事，
 * 一路穿过所有确定性测试，直到真实运行里 PM 回答
 * 「本次对话中不存在任何用户反馈原文」才暴露。
 *
 * 用注入的 spawnFn 抓 argv 末位（真实的提示词），不起进程、不花钱。
 */
describe('renderPrompt —— context 的每个 section 都要真的进提示词', () => {
  /** 最小可解析的 omp 输出：一条 agent_end 即可让 exec 走成功路径 */
  const OK_STREAM = `{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"ok"}]}]}\n`

  function recordingSpawn(): { spawnFn: typeof spawn; calls: string[][] } {
    const calls: string[][] = []
    const spawnFn = ((_bin: string, args: readonly string[]) => {
      calls.push([...args])
      const p = new EventEmitter() as EventEmitter & {
        stdout: Readable
        stderr: Readable
      }
      p.stdout = Readable.from([OK_STREAM])
      p.stderr = Readable.from([])
      // 等 stdout 读完再报 close —— 否则会丢输出，正是真实实现刻意避开的坑
      p.stdout.on('end', () => p.emit('close', 0))
      return p
    }) as unknown as typeof spawn
    return { spawnFn, calls }
  }

  /** 多个 section 的 spec：模拟 ContextBuilder 的真实产出 */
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
    const a = new OmpAdapter({ spawnFn })

    const started = await a.startRun(multiSectionSpec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect((await a.awaitResult(started.value)).ok).toBe(true)

    const prompt = calls[0]?.at(-1) ?? ''
    // 只断言「含阶段指令」是不够的 —— 那正是缺陷发生时仍然成立的部分
    expect(prompt).toContain('你是 PM。')
    expect(prompt).toContain('KEEL_MARKER_FEEDBACK')
    // 「上面的」是语义的一部分：指令必须在被引用的内容之后
    expect(prompt.indexOf('KEEL_MARKER_FEEDBACK')).toBeLessThan(prompt.indexOf('判断上面的'))
  })

  it('反例：只渲染首个 section 时，反馈就消失了', async () => {
    const s = multiSectionSpec()
    const onlyFirst = s.context.sections
      .slice(0, 1)
      .map((x) => x.content)
      .join('\n\n')
    // 这就是缺陷当时的形态 —— 它「看起来在工作」，因为指令还在
    expect(onlyFirst).not.toContain('KEEL_MARKER_FEEDBACK')
  })
})

// ───────────────────────── 2. 契约拒绝 ─────────────────────────

describe('契约拒绝 —— 不得降级执行', () => {
  it('native 输出模式被拒绝（OMP 无 CAP-STRUCTURED_OUTPUT）', async () => {
    const a = new OmpAdapter()
    const r = await a.startRun(spec({ output_contract: { schema_ref: 'x', mode: 'native' } }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    // 编程错误而非运行时故障，重试无意义
    expect(r.error.retryable).toBe(false)
  })
})

// ───────────────────── 3. 真实集成（会花钱） ─────────────────────

function haveOmp(): boolean {
  try {
    execFileSync('omp', ['--version'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

const REQUIRE_OMP = process.env.KEEL_REQUIRE_OMP === '1'

describe.skipIf(!REQUIRE_OMP)('真实集成：omp（使用 omp 自身配置）', () => {
  it('omp 可执行 —— 它是 v0.1 首批 harness，开启门控后缺失即失败而非跳过', () => {
    expect(
      haveOmp(),
      'omp 不在 PATH 中。它是 v0.1 首批 harness，KEEL_REQUIRE_OMP=1 下不可跳过',
    ).toBe(true)
  })

  it('startRun → awaitResult 跑通，带回 session_ref 与成本', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'keel-omp-'))
    execFileSync('git', ['init', '-q', '.'], { cwd: ws })
    writeFileSync(join(ws, 'README.md'), 'hello\n')

    const a = new OmpAdapter()
    const s = spec({
      workspace: { path: ws, repo_id: 'r', branch: 'main', untrusted: true },
    })
    const started = await a.startRun(s)
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const res = await a.awaitResult(started.value)
    expect(res.ok, `omp 应成功：${res.ok ? '' : res.error.detail}`).toBe(true)
    if (!res.ok) return

    expect(res.value.status).toBe('SUCCEEDED')
    // resume 句柄 —— 实测确认 OMP 在首行 session 事件里给出
    expect(res.value.session_ref).toMatch(/^[0-9a-f-]{36}$/)
    // 成本上报，口径为估算
    expect(res.value.usage.cost_usd).not.toBeNull()
    expect(res.value.usage.cost_basis).toBe('estimated')

    rmSync(ws, { recursive: true, force: true })
  }, 180_000)

  it('相同 idempotency_key 的重复 startRun 不启动第二个进程', async () => {
    const a = new OmpAdapter({ bin: '/bin/echo' })
    const s = spec()
    const first = await a.startRun(s)
    const second = await a.startRun(s)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.value.run_id).toBe(first.value.run_id)
  })
})

// ────────────── #1-05 · interrupt 持有并杀子进程 ──────────────

/**
 * 旧实现只置 state.aborted,已 spawn 的 omp 继续跑完 —— 白耗 token 与时间。
 * 现在 interrupt 必须 kill 子进程。
 *
 * 注入 fake spawnFn:记录的 kill 调用即证据,不需要真起 omp。
 */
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
      const pid = 40000 + procs.length
      const proc: FakeProc = {
        pid,
        killed: [],
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (ev, cb) => {
          if (ev === 'close') closeHandlers.push(cb)
          else if (ev === 'error') {
            /* 测试里不触发 error */
          }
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
    // 捕获 process.kill(-pid, signal) —— R7 用组终止
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new OmpAdapter({ spawnFn, interruptKillTimeoutMs: 5 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return

      expect(procs.length, '应 spawn 了子进程').toBe(1)
      const pid = procs[0]?.pid

      const intr = await adapter.interrupt(started.value, 'cancelled')
      expect(intr.ok).toBe(true)
      expect(killSpy).toHaveBeenCalledWith(-(pid as number), 'SIGTERM')

      // 被杀的进程退出 → 挂起的 awaitResult 返回 CANCELLED
      procs[0]?.emitClose(143)
      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.status).toBe('CANCELLED')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('SIGTERM 后进程不退 → 兜底 SIGKILL(R7)', async () => {
    const { spawnFn, procs } = hangingSpawn()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    vi.useFakeTimers()
    try {
      const adapter = new OmpAdapter({ spawnFn, interruptKillTimeoutMs: 1000 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return
      const pid = procs[0]?.pid

      await adapter.interrupt(started.value, 'cancelled')
      expect(killSpy).toHaveBeenCalledWith(-(pid as number), 'SIGTERM')
      // 未到兜底:不应有 SIGKILL
      expect(killSpy).not.toHaveBeenCalledWith(-(pid as number), 'SIGKILL')
      // 推进 1s+ → 兜底 SIGKILL 触发
      vi.advanceTimersByTime(1001)
      expect(killSpy).toHaveBeenCalledWith(-(pid as number), 'SIGKILL')
    } finally {
      vi.useRealTimers()
      killSpy.mockRestore()
    }
  })

  it('中断发生在子进程已结束时不再 kill(引用已清空)', async () => {
    const { spawnFn, procs } = hangingSpawn()
    const adapter = new OmpAdapter({ spawnFn })
    const started = await adapter.startRun(spec())
    expect(started.ok).toBe(true)
    if (!started.ok) return

    // 进程先自行结束
    procs[0]?.emitClose(0)
    await adapter.awaitResult(started.value)

    const intr = await adapter.interrupt(started.value, 'cancelled')
    expect(intr.ok).toBe(true)
    expect(procs[0]?.killed).toEqual([])
  })

  it('interrupt reason=timeout → awaitResult 返 TIMEOUT(B1,方案 B);cancelled → CANCELLED', async () => {
    async function runWith(reason: 'cancelled' | 'timeout') {
      const { spawnFn, procs } = hangingSpawn()
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        const adapter = new OmpAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
        const started = await adapter.startRun(spec())
        expect(started.ok).toBe(true)
        if (!started.ok) return null
        const intr = await adapter.interrupt(started.value, reason)
        expect(intr.ok).toBe(true)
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

/**
 * 旧实现：abort 分支硬编码全 null 的 usage —— 中断前流里的
 * turn_end / message_end 已经带着真实花费，被直接丢掉。
 * 后果：六次 TIMEOUT 的 tokens 全空，C-002 对最烧钱的重试失明。
 */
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
      const pid = 42000 + procs.length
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

  const TURN_END =
    '{"type":"turn_end","message":{"usage":{"input":208,"output":27,"cost":{"total":0.0001485008}}}}\n'

  it('中断前流里出现过 usage → TIMEOUT 也把它带出来', async () => {
    const { spawnFn, procs } = spawnWithStdout()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new OmpAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return

      procs[0]?.emitData(TURN_END)
      await adapter.interrupt(started.value, 'timeout')
      procs[0]?.emitClose(143)

      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.status).toBe('TIMEOUT')
      expect(res.value.usage.tokens_in).toBe(208)
      expect(res.value.usage.tokens_out).toBe(27)
      expect(res.value.usage.cost_usd).toBeCloseTo(0.0001485008)
      expect(res.value.usage.cost_basis).toBe('estimated')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('从未上报 usage → 保持 null + unavailable（不补 0）', async () => {
    const { spawnFn, procs } = spawnWithStdout()
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const adapter = new OmpAdapter({ spawnFn, interruptKillTimeoutMs: 1 })
      const started = await adapter.startRun(spec())
      expect(started.ok).toBe(true)
      if (!started.ok) return

      await adapter.interrupt(started.value, 'cancelled')
      procs[0]?.emitClose(143)

      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.usage).toEqual({
        tokens_in: null,
        tokens_out: null,
        cost_usd: null,
        cost_basis: 'unavailable',
      })
    } finally {
      killSpy.mockRestore()
    }
  })
})
