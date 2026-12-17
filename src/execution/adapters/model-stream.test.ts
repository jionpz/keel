import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ModelCallObservation } from '../../contracts/harness-adapter.js'
import { ClaudeStreamParser } from './claude-code-parse.js'
import { NativeModelStream } from './model-stream.js'
import { OmpStreamParser } from './omp-parse.js'
import { PiStreamParser } from './pi-parse.js'

describe('原生模型流，不解析自由文本或工具输出', () => {
  it('真实 OMP DeepSeek 记录：先建立响应流，分片不是 token，也不保存内容', () => {
    const events: ModelCallObservation[] = []
    let t = 0
    const stream = new NativeModelStream(
      'pi',
      (e) => {
        if (e.modelCall) events.push(e.modelCall)
      },
      () => t,
      () => t,
    )
    const parser = new OmpStreamParser(() => t, stream)
    const raw = readFileSync(
      new URL('./__fixtures__/omp-resume-with-thinking.jsonl', import.meta.url),
      'utf8',
    )
    for (const line of raw.trim().split('\n')) {
      t += 100
      parser.push(line + '\n')
    }
    parser.end()
    expect(events[0]).toMatchObject({
      phase: 'open',
      requestSentAt: null,
      firstOutputAt: null,
      outputTokens: null,
    })
    const end = events.at(-1)
    expect(end?.phase).toBe('complete')
    expect(end?.outputDeltas).toBeGreaterThan(1)
    expect(end?.outputTokens).toBeGreaterThan(0)
    expect(end?.outputTokens).not.toBe(end?.outputDeltas)
    expect(end?.firstOutputAt).not.toBe(end?.lastOutputAt)
    expect(new Set(events.map((e) => e.callId)).size).toBe(1)
    expect(Object.keys(end ?? {}).sort()).toEqual(
      [
        'protocol',
        'provider',
        'callId',
        'model',
        'phase',
        'requestSentAt',
        'streamStartedAt',
        'firstOutputAt',
        'lastOutputAt',
        'outputDeltas',
        'outputTokens',
        'firstOutputLatencyMs',
        'maxInterOutputMs',
      ].sort(),
    )
  })
  it('Claude 忽略 ping、空帧、子 agent，累计数不当增量累加', () => {
    const observations: ModelCallObservation[] = []
    const stream = new NativeModelStream('claude', (e) => {
      if (e.modelCall) observations.push(e.modelCall)
    })
    const parser = new ClaudeStreamParser(undefined, undefined, stream)
    const frame = (v: unknown, parent: string | null = null) =>
      parser.push(
        JSON.stringify({
          type: 'stream_event',
          session_id: 'primary',
          parent_tool_use_id: parent,
          event: v,
        }) + '\n',
      )
    frame({ type: 'message_start', message: { model: 'unit' } })
    frame({ type: 'ping' })
    frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: '' } })
    frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'subagent' } }, 'tool')
    expect(observations).toHaveLength(1)
    frame({
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: 'not logged' },
    })
    frame({ type: 'message_delta', usage: { output_tokens: 34 } })
    frame({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 42 },
    })
    frame({ type: 'message_stop' })
    expect(observations.at(-1)).toMatchObject({
      phase: 'complete',
      outputDeltas: 1,
      outputTokens: 42,
    })
    expect(JSON.stringify(observations)).not.toContain('not logged')
  })
  it('Pi 无可信开始则未知；中断没有伪造完整成功样本', () => {
    const observations: ModelCallObservation[] = []
    const s = new NativeModelStream('pi', (e) => {
      if (e.modelCall) observations.push(e.modelCall)
    })
    const p = new PiStreamParser(undefined, s)
    const line = (o: unknown) => p.push(JSON.stringify(o) + '\n')
    line({ type: 'turn_start' })
    line({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'detached' },
    })
    expect(observations).toHaveLength(0)
    line({ type: 'message_start', message: { role: 'assistant', model: 'unit' } })
    p.end()
    expect(observations.map((x) => x.phase)).toEqual(['open', 'abandoned'])
  })
})
it('未知/error/max_tokens 结束、坏帧、独立 session 和传输中断不产生可学习样本', () => {
  const starts = { type: 'message_start', message: { role: 'assistant', model: 'm' } }
  const good = {
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', usage: { output: 1 } },
  }
  const line = (v: unknown) => JSON.stringify(v) + '\n'
  for (const fail of [
    line({ type: 'message_end', message: { role: 'assistant' } }),
    line({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }),
    line({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop', errorMessage: 'failed' },
    }),
    line({ type: 'error' }) + line(good),
    '{malformed\n' + line(good),
    line({ type: 'session', id: 'other' }) + line(good),
  ]) {
    const calls: ModelCallObservation[] = []
    const p = new OmpStreamParser(
      undefined,
      new NativeModelStream('omp', (e) => {
        if (e.modelCall) calls.push(e.modelCall)
      }),
    )
    p.push(line({ type: 'session', id: 'first' }) + line(starts) + fail)
    p.end()
    expect(calls.map((e) => e.phase)).toEqual(['open', 'abandoned'])
  }
  for (const stop of ['max_tokens', 'refusal', undefined]) {
    const calls: ModelCallObservation[] = []
    const p = new ClaudeStreamParser(
      undefined,
      undefined,
      new NativeModelStream('claude', (e) => {
        if (e.modelCall) calls.push(e.modelCall)
      }),
    )
    for (const event of [
      { type: 'message_start', message: { model: 'm' } },
      { type: 'message_delta', delta: { stop_reason: stop } },
      { type: 'message_stop' },
    ])
      p.push(line({ type: 'stream_event', event, session_id: 'a' }))
    expect(calls.map((e) => e.phase)).toEqual(['open', 'abandoned'])
  }
})
