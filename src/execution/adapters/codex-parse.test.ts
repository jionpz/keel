import { describe, expect, it } from 'vitest'
import { CodexStreamParser, parseCodexStream } from './codex-parse.js'

describe('parseCodexStream', () => {
  it('提取 thread_id、最后一个 agent_message 文本与 token 用量（cost 为 unavailable）', () => {
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: '01a2447d-f8e8-7ad3-84e7-5b27d97a4ed3' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_1',
          type: 'command_execution',
          command: 'echo hi',
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'command_execution',
          command: 'echo hi',
          aggregated_output: 'hi\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_2', type: 'agent_message', text: '中间说明' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_3', type: 'agent_message', text: '{"status":"ok"}' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 50,
          cached_input_tokens: 10,
          output_tokens: 15,
          reasoning_output_tokens: 4,
        },
      }),
    ].join('\n')

    const parsed = parseCodexStream(stdout)
    expect(parsed.sessionRef).toBe('01a2447d-f8e8-7ad3-84e7-5b27d97a4ed3')
    expect(parsed.text).toBe('{"status":"ok"}')
    expect(parsed.usage).toEqual({
      tokens_in: 50,
      tokens_cached_in: 10,
      tokens_out: 15,
      tokens_reasoning_out: 4,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
    expect(parsed.sawTurnCompleted).toBe(true)
    expect(parsed.isError).toBe(false)
    expect(parsed.nonJsonLines).toEqual([])
  })

  it('turn.started 之前的 item.type=error 只记入 itemWarnings，不误判为失败', () => {
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_warn' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'error',
          message: 'Model metadata for `gpt-5.4` not found',
        },
      }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: 'done' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 20, output_tokens: 5 },
      }),
    ].join('\n')

    const parsed = parseCodexStream(stdout)
    expect(parsed.isError).toBe(false)
    expect(parsed.sawTurnCompleted).toBe(true)
    expect(parsed.text).toBe('done')
    expect(parsed.itemWarnings).toEqual(['Model metadata for `gpt-5.4` not found'])
  })

  it('识别 turn.failed 与顶层 error，并保留错误详情', () => {
    const failed = parseCodexStream(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_fail' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit exceeded' } }),
      ].join('\n'),
    )
    expect(failed.isError).toBe(true)
    expect(failed.sawTurnCompleted).toBe(false)
    expect(failed.errorMessage).toBe('rate limit exceeded')

    const topError = parseCodexStream(
      JSON.stringify({ type: 'error', message: 'authentication failed' }),
    )
    expect(topError.isError).toBe(true)
    expect(topError.errorMessage).toBe('authentication failed')
  })

  it('在 turn.completed 之前被中断时用量保持 null + unavailable，多轮场景累加已完成 turn', () => {
    const interrupted = parseCodexStream(
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_mid' }),
        JSON.stringify({ type: 'turn.started' }),
      ].join('\n'),
    )
    expect(interrupted.usage).toEqual({
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      cost_basis: 'unavailable',
    })

    const multiTurn = parseCodexStream(
      [
        JSON.stringify({
          type: 'turn.completed',
          usage: {
            input_tokens: 10,
            cached_input_tokens: 4,
            output_tokens: 3,
            reasoning_output_tokens: 1,
          },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: {
            input_tokens: 25,
            cached_input_tokens: 6,
            output_tokens: 7,
            reasoning_output_tokens: 2,
          },
        }),
      ].join('\n'),
    )
    expect(multiTurn.usage).toEqual({
      tokens_in: 35,
      tokens_cached_in: 10,
      tokens_out: 10,
      tokens_reasoning_out: 3,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
  })

  it('增量推送按行发射进展事件并收集非 JSON 行', () => {
    let clock = 100
    const parser = new CodexStreamParser(() => ++clock)
    const first = parser.push(
      'warning: non json\n{"type":"thread.started","thread_id":"t1"}\n{"type":"item.updated"',
    )
    expect(first).toEqual([{ kind: 'thread.started', at: 101, sessionRef: 't1' }])
    const second = parser.push(
      ',"item":{"id":"1"}}\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":2}}\n',
    )
    expect(second).toEqual([
      { kind: 'item.updated', at: 102, sessionRef: 't1' },
      { kind: 'turn.completed', at: 103, sessionRef: 't1' },
    ])
    const final = parser.end()
    expect(final.nonJsonLines).toEqual(['warning: non json'])
    expect(final.sawTurnCompleted).toBe(true)
  })
})
