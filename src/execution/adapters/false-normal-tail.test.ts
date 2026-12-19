import type { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { RunSpec } from '../../contracts/harness-adapter.js'
import { mergeUsage, ZERO_USAGE } from '../../contracts/types.js'
import { detectFalseNormalTurnTail } from './base-cli-adapter.js'
import { ClaudeCodeAdapter } from './claude-code.js'
import { CodexAdapter } from './codex.js'
import { OmpAdapter } from './omp.js'
import { OpenCodeAdapter } from './opencode.js'
import { PiAdapter } from './pi.js'

function fakeSpawn(stdoutText: string, exitCode = 0): typeof spawn {
  return (() => {
    const child = new EventEmitter() as ChildProcess
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    Object.assign(child, { pid: 42424, stdout, stderr, kill: () => true })
    queueMicrotask(() => {
      stdout.end(stdoutText)
      stderr.end()
      child.emit('close', exitCode)
    })
    return child
  }) as unknown as typeof spawn
}

function makeSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    run: {
      run_id: 'run-fn-1',
      task_id: 'task-fn-1',
      role: 'Developer',
      stage: 'develop',
      attempt: 1,
    },
    idempotency_key: 'idem-fn-1',
    workspace: { path: '/tmp', repo_id: 'repo-1', branch: 'main', untrusted: false },
    context: {
      context_id: 'ctx-1',
      recipe_id: 'r-1',
      recipe_version: '1',
      sections: [
        {
          id: 'prompt',
          source_ref: 'fixed:test',
          source_kind: 'fixed',
          priority: 'required',
          content: 'test prompt',
          tokens: 10,
        },
      ],
      total_tokens: 10,
      dropped: [],
    },
    output_contract: { schema_ref: 'test', mode: 'post_validate' },
    permissions: { mode: 'auto', allowed_tools: ['read'] },
    limits: { wall_clock_s: 30, budget_usd: null },
    ...overrides,
  }
}

describe('detectFalseNormalTurnTail 与 Usage 细分累加', () => {
  it('命中尾部的 MALFORMED_FUNCTION_CALL 与 UNEXPECTED_TOOL_CALL（忽略尾随空白）', () => {
    expect(
      detectFalseNormalTurnTail(
        '```call:default_api:grep{x:1}Generation failed with finish reason: MALFORMED_FUNCTION_CALL\n  ',
      ),
    ).toBe('Generation failed with finish reason: MALFORMED_FUNCTION_CALL')
    expect(
      detectFalseNormalTurnTail(
        'partial output\nGeneration failed with finish reason: UNEXPECTED_TOOL_CALL',
      ),
    ).toBe('Generation failed with finish reason: UNEXPECTED_TOOL_CALL')
  })

  it('正文、代码块或 JSON 回执中引用该词但并非尾部收尾时绝不误判', () => {
    expect(detectFalseNormalTurnTail(null)).toBeNull()
    expect(detectFalseNormalTurnTail('   ')).toBeNull()
    expect(
      detectFalseNormalTurnTail(
        '说明：我们修复了 Generation failed with finish reason: MALFORMED_FUNCTION_CALL 的检测。\n{"status":"ok"}',
      ),
    ).toBeNull()
    expect(
      detectFalseNormalTurnTail(
        '示例：\n```\nGeneration failed with finish reason: MALFORMED_FUNCTION_CALL\n```',
      ),
    ).toBeNull()
  })

  it('mergeUsage 精确累加 tokens_cached_in 与 tokens_reasoning_out，缺省时不伪造字段', () => {
    expect(mergeUsage(ZERO_USAGE, ZERO_USAGE)).toEqual(ZERO_USAGE)
    expect(
      mergeUsage(
        {
          tokens_in: 100,
          tokens_cached_in: 40,
          tokens_out: 20,
          tokens_reasoning_out: 5,
          cost_usd: null,
          cost_basis: 'unavailable',
        },
        {
          tokens_in: 50,
          tokens_cached_in: 10,
          tokens_out: 30,
          tokens_reasoning_out: 7,
          cost_usd: null,
          cost_basis: 'unavailable',
        },
      ),
    ).toEqual({
      tokens_in: 150,
      tokens_cached_in: 50,
      tokens_out: 50,
      tokens_reasoning_out: 12,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
  })
})

describe('五类 Harness 适配器统一拦截假正常收尾并保留遥测', () => {
  const malformedTail =
    '尝试调用工具\nGeneration failed with finish reason: MALFORMED_FUNCTION_CALL'

  it('OmpAdapter：拦截假正常收尾为 HARNESS_UNAVAILABLE，且 peekRunTelemetry 保留用量与 session_ref', async () => {
    const stdout = [
      JSON.stringify({ type: 'session', id: 'omp-sess-1' }),
      JSON.stringify({
        type: 'agent_end',
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: malformedTail }],
            usage: { input: 120, output: 18, cost: { total: 0.012 } },
          },
        ],
      }),
    ].join('\n')
    const adapter = new OmpAdapter({ spawnFn: fakeSpawn(stdout, 0), env: { PATH: '/usr/bin' } })
    const started = await adapter.startRun(makeSpec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('HARNESS_UNAVAILABLE')
    expect(res.error.detail).toContain('MALFORMED_FUNCTION_CALL')
    const telemetry = adapter.peekRunTelemetry(started.value)
    expect(telemetry?.session_ref).toBe('omp-sess-1')
    expect(telemetry?.usage.tokens_in).toBe(120)
    expect(telemetry?.usage.tokens_out).toBe(18)
  })

  it('PiAdapter：拦截假正常收尾为 HARNESS_UNAVAILABLE，且保留已观测用量', async () => {
    const stdout = [
      JSON.stringify({ type: 'session', id: 'pi-sess-1' }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: malformedTail }],
          stopReason: 'stop',
          usage: { input: 80, output: 12, cost: { total: 0.004 } },
        },
      }),
      JSON.stringify({ type: 'agent_settled', aborted: false }),
    ].join('\n')
    const adapter = new PiAdapter({ spawnFn: fakeSpawn(stdout, 0), env: { PATH: '/usr/bin' } })
    const started = await adapter.startRun(makeSpec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('HARNESS_UNAVAILABLE')
    expect(adapter.peekRunTelemetry(started.value)?.usage.tokens_in).toBe(80)
  })

  it('CodexAdapter：拦截假正常收尾并保留 cached/reasoning token 细分与 thread_id', async () => {
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-fn-1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: malformedTail },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 200,
          cached_input_tokens: 60,
          output_tokens: 25,
          reasoning_output_tokens: 9,
        },
      }),
    ].join('\n')
    const adapter = new CodexAdapter({ spawnFn: fakeSpawn(stdout, 0), env: { PATH: '/usr/bin' } })
    const started = await adapter.startRun(makeSpec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('HARNESS_UNAVAILABLE')
    const telemetry = adapter.peekRunTelemetry(started.value)
    expect(telemetry?.session_ref).toBe('thr-fn-1')
    expect(telemetry?.usage).toEqual({
      tokens_in: 200,
      tokens_cached_in: 60,
      tokens_out: 25,
      tokens_reasoning_out: 9,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
  })

  it('ClaudeCodeAdapter：拦截假正常收尾，而正文引用该词后正常输出 JSON 时照常成功', async () => {
    const badStdout = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-sess-1' }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'cl-sess-1',
        result: malformedTail,
        total_cost_usd: 0.02,
        usage: { input_tokens: 90, output_tokens: 15 },
      }),
    ].join('\n')
    const badAdapter = new ClaudeCodeAdapter({
      spawnFn: fakeSpawn(badStdout, 0),
      env: { PATH: '/usr/bin' },
    })
    const badStart = await badAdapter.startRun(makeSpec())
    expect(badStart.ok).toBe(true)
    if (!badStart.ok) return
    const badRes = await badAdapter.awaitResult(badStart.value)
    expect(badRes.ok).toBe(false)
    if (badRes.ok) return
    expect(badRes.error.kind).toBe('HARNESS_UNAVAILABLE')
    expect(badAdapter.peekRunTelemetry(badStart.value)?.session_ref).toBe('cl-sess-1')

    const goodStdout = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-sess-2' }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'cl-sess-2',
        result:
          '已处理 Generation failed with finish reason: MALFORMED_FUNCTION_CALL 案例\n{"ok":true}',
        total_cost_usd: 0.02,
        usage: { input_tokens: 90, output_tokens: 15 },
      }),
    ].join('\n')
    const goodAdapter = new ClaudeCodeAdapter({
      spawnFn: fakeSpawn(goodStdout, 0),
      env: { PATH: '/usr/bin' },
    })
    const goodStart = await goodAdapter.startRun(makeSpec())
    expect(goodStart.ok).toBe(true)
    if (!goodStart.ok) return
    const goodRes = await goodAdapter.awaitResult(goodStart.value)
    expect(goodRes.ok).toBe(true)
  })

  it('OpenCodeAdapter：拦截假正常收尾并经 peekRunTelemetry 保留逐步累计用量', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-oc-fn-'))
    try {
      const bin = join(dir, 'opencode')
      const f = (type: string, part: Record<string, unknown>) =>
        `${JSON.stringify({ type, sessionID: 'oc-1', part: { messageID: 'm1', ...part } })}\n`
      const streamPayload =
        f('step_start', {}) +
        f('text', { text: malformedTail }) +
        f('step_finish', { reason: 'stop', tokens: { input: 66, output: 11 } })
      await writeFile(
        bin,
        `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('2.6.4') }
else { process.stdout.write(${JSON.stringify(streamPayload)}) }
`,
      )
      await chmod(bin, 0o755)
      const adapter = new OpenCodeAdapter({ bin, env: { PATH: process.env.PATH ?? '/usr/bin' } })
      const started = await adapter.startRun(
        makeSpec({
          workspace: { path: dir, repo_id: 'repo-1', branch: 'main', untrusted: true },
          permissions: { mode: 'deny_unlisted', allowed_tools: ['read'] },
          model: 'fixture/sample',
        }),
      )
      expect(started.ok).toBe(true)
      if (!started.ok) return
      const res = await adapter.awaitResult(started.value)
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(adapter.peekRunTelemetry(started.value)?.usage).toEqual({
        tokens_in: 66,
        tokens_out: 11,
        cost_usd: null,
        cost_basis: 'unavailable',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
