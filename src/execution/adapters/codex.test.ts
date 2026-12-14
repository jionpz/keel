import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ProgressEvent, RunSpec } from '../../contracts/harness-adapter.js'
import { buildCodexArgv, CodexAdapter } from './codex.js'
import { parseCodexStream } from './codex-parse.js'

function spec(over: Partial<RunSpec> = {}): RunSpec {
  return {
    idempotency_key: 'run-1',
    run: {
      run_id: 'run-1',
      task_id: 'task-1',
      role: 'Developer',
      stage: 'develop',
      attempt: 1,
    },
    workspace: { path: '/tmp/ws', repo_id: 'repo-1', branch: 'main', untrusted: true },
    context: {
      context_id: 'c1',
      recipe_id: 'ticket',
      recipe_version: '1',
      sections: [
        {
          id: 's1',
          source_ref: 'fixed:test',
          source_kind: 'fixed',
          priority: 'required',
          content: '--help 样式文本',
          tokens: 10,
        },
      ],
      total_tokens: 10,
      dropped: [],
    },
    output_contract: { schema_ref: 'ticket', mode: 'post_validate' },
    permissions: { allowed_tools: ['exec_command', 'apply_patch'], mode: 'auto' },
    limits: { wall_clock_s: 60, budget_usd: null, max_turns: 1 },
    ...over,
  }
}

const VALID_CODEX_STREAM = `${[
  JSON.stringify({ type: 'thread.started', thread_id: 'thr_123' }),
  JSON.stringify({ type: 'turn.started' }),
  JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'ok' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }),
].join('\n')}\n`

function fakeSpawn(stdout: string, exitCode = 0, stderr = '') {
  const calls: Array<{
    bin: string
    argv: string[]
    stdio: unknown
    cwd: unknown
    env: NodeJS.ProcessEnv | undefined
  }> = []
  const spawnFn = ((bin: string, argv: string[], opts: Record<string, unknown>) => {
    calls.push({
      bin,
      argv,
      stdio: opts.stdio,
      cwd: opts.cwd,
      env: opts.env as NodeJS.ProcessEnv | undefined,
    })
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
      pid: number
    }
    child.pid = 48123
    child.stdout = Readable.from([stdout])
    child.stderr = Readable.from(stderr ? [stderr] : [])
    child.stdout.on('end', () => child.emit('close', exitCode))
    return child
  }) as unknown as typeof spawn
  return { spawnFn, calls }
}

describe('buildCodexArgv', () => {
  it('工具阶段使用 --dangerously-bypass-approvals-and-sandbox 并带 -C 与模型/thinking', () => {
    const res = buildCodexArgv(spec({ model: 'gpt-5.4', thinking: 'high' }))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C',
      '/tmp/ws',
      '--dangerously-bypass-approvals-and-sandbox',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort="high"',
      '任务上下文如下：\n\n--help 样式文本',
    ])
  })

  it('只读阶段（allowed_tools 为空）使用 -s read-only 且不含绕过沙箱参数', () => {
    const res = buildCodexArgv(spec({ permissions: { allowed_tools: [], mode: 'deny_unlisted' } }))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toContain('-s')
    expect(res.value).toContain('read-only')
    expect(res.value).not.toContain('--dangerously-bypass-approvals-and-sandbox')
  })

  it('sessionRef 存在时使用 codex exec resume，不传递 -C 或 -s', () => {
    const res = buildCodexArgv(spec({ model: 'o3' }), { sessionRef: 'thr_prev' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toEqual([
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      '-m',
      'o3',
      'thr_prev',
      '任务上下文如下：\n\n--help 样式文本',
    ])
  })

  it('permissions.mode = manual 明确拒绝 CAPABILITY_UNSUPPORTED', () => {
    const res = buildCodexArgv(
      spec({ permissions: { allowed_tools: ['exec_command'], mode: 'manual' } }),
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.kind).toBe('CAPABILITY_UNSUPPORTED')
  })
})

describe('CodexAdapter', () => {
  it('describe 声明 L1 能力且不含 CAP-COST 与 CAP-STRUCTURED_OUTPUT', () => {
    const desc = new CodexAdapter().describe()
    expect(desc.harness_id).toBe('codex')
    expect(desc.tier).toBe('L1')
    expect(desc.cost_basis).toBe('unavailable')
    expect(desc.capabilities).toContain('CAP-UNTRUSTED_WORKSPACE')
    expect(desc.capabilities).toContain('CAP-RESUME')
    expect(desc.capabilities).toContain('CAP-MODEL_OVERRIDE')
    expect(desc.capabilities).not.toContain('CAP-COST')
    expect(desc.capabilities).not.toContain('CAP-STRUCTURED_OUTPUT')
  })

  it('以 stdio ignore stdin spawn，脱敏环境，并发射包含 pid 的进展事件', async () => {
    const { spawnFn, calls } = fakeSpawn(VALID_CODEX_STREAM)
    const adapter = new CodexAdapter({
      spawnFn,
      env: {
        PATH: '/usr/bin',
        HOME: '/Users/alice',
        KEEL_GITHUB_TOKEN: 'ghp_secret',
        CODEX_THREAD_ID: 'parent-thr',
      },
    })
    const events: ProgressEvent[] = []
    const started = await adapter.startRun(spec(), {
      onProgress: (event) => events.push(event),
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const result = await adapter.awaitResult(started.value)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toEqual({
      status: 'SUCCEEDED',
      text: 'ok',
      proposals: [],
      usage: { tokens_in: 12, tokens_out: 4, cost_usd: null, cost_basis: 'unavailable' },
      session_ref: 'thr_123',
      session_refs_observed: ['thr_123'],
      session_ref_changed: false,
      turn_observation: {
        read_files: [],
        command_categories: [],
        tool_call_count: 0,
        edit_or_write_count: 0,
        last_assistant_text: 'ok',
        repeated_probe: null,
      },
    })

    expect(calls[0]?.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(calls[0]?.env?.KEEL_GITHUB_TOKEN).toBeUndefined()
    expect(calls[0]?.env?.CODEX_THREAD_ID).toBeUndefined()
    expect(calls[0]?.env?.HOME).toBe('/Users/alice')
    expect(calls[0]?.env?.GIT_TERMINAL_PROMPT).toBe('0')
    expect(events[0]?.pid).toBe(48123)
    expect(events[0]?.kind).toBe('spawn')
    expect(events.some((e) => e.kind === 'turn.completed' && e.sessionRef === 'thr_123')).toBe(true)
  })

  it('非零退出返回 HARNESS_UNAVAILABLE；缺少 turn.completed 返回 PROTOCOL_ERROR', async () => {
    const failSpawn = fakeSpawn('', 1, 'login required')
    const failAdapter = new CodexAdapter({ spawnFn: failSpawn.spawnFn, env: { PATH: '/usr/bin' } })
    const s1 = await failAdapter.startRun(spec())
    expect(s1.ok).toBe(true)
    if (s1.ok) {
      const r1 = await failAdapter.awaitResult(s1.value)
      expect(r1.ok).toBe(false)
      if (!r1.ok) expect(r1.error.kind).toBe('HARNESS_UNAVAILABLE')
    }

    const protoSpawn = fakeSpawn(JSON.stringify({ type: 'thread.started', thread_id: 'thr_1' }), 0)
    const protoAdapter = new CodexAdapter({
      spawnFn: protoSpawn.spawnFn,
      env: { PATH: '/usr/bin' },
    })
    const s2 = await protoAdapter.startRun(spec({ idempotency_key: 'run-2' }))
    expect(s2.ok).toBe(true)
    if (s2.ok) {
      const r2 = await protoAdapter.awaitResult(s2.value)
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.kind).toBe('PROTOCOL_ERROR')
    }
  })

  it('turn.failed 归类为 FAILED 状态且保留 session_ref 与 usage', async () => {
    const stream = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_err' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'model error' } }),
    ].join('\n')
    const { spawnFn } = fakeSpawn(stream, 0)
    const adapter = new CodexAdapter({ spawnFn, env: { PATH: '/usr/bin' } })
    const started = await adapter.startRun(spec())
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const result = await adapter.awaitResult(started.value)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.status).toBe('FAILED')
    expect(result.value.text).toBe('model error')
    expect(result.value.session_ref).toBe('thr_err')
  })

  it('将 spec.resume_session_ref 传入 codex exec resume，并在 command_execution / file_change 时收集轮次观测', async () => {
    const stream = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_resumed' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'pnpm test' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'file_change', changes: [{ path: '/tmp/ws/src/a.ts' }] },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'partial progress' },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n')
    const { spawnFn, calls } = fakeSpawn(stream, 0)
    const adapter = new CodexAdapter({ spawnFn, env: { PATH: '/usr/bin' } })
    const started = await adapter.startRun(
      spec({
        workspace: { path: '/tmp/ws', repo_id: 'r', branch: 'main', untrusted: false },
        resume_session_ref: 'thr_prev',
      }),
    )
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(calls[0]?.argv.slice(0, 5)).toEqual([
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
    ])
    expect(calls[0]?.argv[5]).toBe('thr_prev')
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.turn_observation).toEqual({
      read_files: [{ path: 'src/a.ts', range: 'edit' }],
      command_categories: ['test', 'edit'],
      tool_call_count: 2,
      edit_or_write_count: 1,
      last_assistant_text: 'partial progress',
      repeated_probe: null,
    })
  })

  it('Codex 解析器提取只读命令文件路径，并在重复工作区查询后写入 repeated_probe (#447)', () => {
    const diffReads = parseCodexStream(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_reads' }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: "sed -n '1,30p' src/a.ts" },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'cat src/b.ts' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'pnpm run check' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
      ].join('\n'),
    )
    expect(diffReads.repeatedProbe).toBeNull()
    expect(diffReads.turnObservation.read_files).toEqual([
      { path: 'src/a.ts', range: 'sed:1,30p' },
      { path: 'src/b.ts' },
    ])

    const probed = parseCodexStream(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_loop' }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'pwd && git status --short' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'git rev-parse --show-toplevel; pwd' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'git branch --show-current' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
      ].join('\n'),
    )
    expect(probed.repeatedProbe).toEqual({ kind: 'workspace_query', turns: 3 })
  })
})
