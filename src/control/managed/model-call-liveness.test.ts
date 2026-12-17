import { afterEach, expect, it, vi } from 'vitest'
import { makeError } from '../../contracts/errors.js'
import type { ModelCallObservation, ProgressEvent } from '../../contracts/harness-adapter.js'
import type { ManagedTicketStageInput } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { callThresholds, observedStageWorker } from './model-call-liveness.js'
import type { ManagedTicketClaim } from './ticket-store.js'

afterEach(() => vi.useRealTimers())
const m = 60_000
const base: ModelCallObservation = {
  callId: 'a',
  model: 'm',
  protocol: 'pi',
  provider: 'local',
  phase: 'open',
  requestSentAt: null,
  streamStartedAt: new Date(0).toISOString(),
  firstOutputAt: null,
  lastOutputAt: null,
  outputDeltas: 0,
  outputTokens: null,
  firstOutputLatencyMs: null,
  maxInterOutputMs: null,
}
it('同类成功样本不足不降阈值；首输出和流内间隔分别校准 P99 ×3', () => {
  const sample = { firstOutputLatencyMs: 10_000, maxInterOutputMs: 2 * m }
  expect(callThresholds(Array(99).fill(sample))).toEqual({ first: null, next: null })
  expect(
    callThresholds([
      ...Array(99).fill(sample),
      { firstOutputLatencyMs: 100 * m, maxInterOutputMs: 100 * m },
    ]),
  ).toEqual({ first: 3 * m, next: 6 * m })
  expect(callThresholds(Array(100).fill({ ...sample, maxInterOutputMs: null })).next).toBeNull()
})
it('并发调用：只收回已校准且仍持本次身份的静默执行；持续输出 90 分钟与不透明执行不被误杀', async () => {
  vi.useFakeTimers()
  const sinks = new Map<string, (e: ProgressEvent) => void>()
  const signals = new Map<string, AbortSignal>()
  const finish = new Map<string, () => void>()
  const writes: Record<string, unknown>[] = []
  const worker = observedStageWorker(
    {
      harness: 'fixture',
      toolInventory: [],
      run: async (input) => {
        if (!input.onProgress || !input.signal) throw new Error('missing instrumentation')
        sinks.set(input.attempt_id, input.onProgress)
        signals.set(input.attempt_id, input.signal)
        await new Promise<void>((resolve) => {
          finish.set(input.attempt_id, resolve)
          input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { ok: false, error: makeError('RUN_CANCELLED', 'fixture'), usage: ZERO_USAGE }
      },
    },
    { task: { id: 'ticket' } } as ManagedTicketClaim,
    'stage',
    {
      now: () => Date.now(),
      intervalMs: m,
      history: async () => ({ first: 3 * m, next: 3 * m }),
      write: async (_c, _s, p) => {
        writes.push(p)
        return true
      },
    },
  )
  const invoke = (id: string) =>
    worker.run({
      attempt_id: id,
      stage: 'verify',
      task_id: 'ticket',
      repo_id: 'repo',
    } as ManagedTicketStageInput)
  const all = ['quiet', 'flow', 'opaque'].map(invoke)
  const ev = (key: string, event: ProgressEvent) => sinks.get(key)?.(event)
  for (const name of ['quiet', 'flow'])
    ev(name, { kind: 'model_call', at: 0, modelCall: { ...base, callId: name } })
  for (let i = 1; i <= 90; i++) {
    ev('flow', {
      kind: 'model_call',
      at: Date.now(),
      modelCall: {
        ...base,
        callId: 'flow',
        phase: 'output',
        firstOutputAt: 'seen',
        outputDeltas: i,
      },
    })
    ev('quiet', { kind: 'heartbeat', at: Date.now() })
    await vi.advanceTimersByTimeAsync(m)
  }
  expect(signals.get('quiet')?.aborted).toBe(true)
  expect(signals.get('flow')?.aborted).toBe(false)
  expect(signals.get('opaque')?.aborted).toBe(false)
  for (const fn of finish.values()) fn()
  const [q] = await Promise.all(all)
  expect(q).toMatchObject({ ok: false, error: { kind: 'RUN_STALLED' } })
  expect(writes.some((p) => p.callId === 'quiet')).toBe(true)
})
it('迟到的静默复核、已撤销租约以及冷启动都不能中断活跃工作', async () => {
  vi.useFakeTimers()
  let sink: ((e: ProgressEvent) => void) | undefined
  let signal: AbortSignal | undefined
  let resume!: () => void
  let allow!: (yes: boolean) => void
  const worker = observedStageWorker(
    {
      harness: 'fixture',
      toolInventory: [],
      run: async (input) => {
        sink = input.onProgress
        signal = input.signal
        await new Promise<void>((r) => {
          resume = r
        })
        return { ok: false, error: makeError('RUN_CANCELLED', 'fixture'), usage: ZERO_USAGE }
      },
    },
    { task: { id: 't' } } as ManagedTicketClaim,
    's',
    {
      now: () => Date.now(),
      intervalMs: m,
      history: async (_r, _s, _h, _p, model) =>
        model === 'cold' ? { first: null, next: null } : { first: 3 * m, next: 3 * m },
      write: async (_c, _s, _p, type) =>
        type === 'ManagedModelCallSilenceObserved'
          ? new Promise<boolean>((r) => {
              allow = r
            })
          : true,
    },
  )
  const result = worker.run({
    stage: 'review',
    repo_id: 'r',
    attempt_id: 'v',
  } as ManagedTicketStageInput)
  const send = (call: ModelCallObservation) =>
    sink?.({ kind: 'model_call', at: Date.now(), modelCall: call })
  send(base)
  await vi.advanceTimersByTimeAsync(3 * m)
  send({ ...base, phase: 'output', outputDeltas: 1, firstOutputAt: new Date().toISOString() })
  allow(true)
  await vi.advanceTimersByTimeAsync(m)
  expect(signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(3 * m)
  allow(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal?.aborted).toBe(false)
  send({ ...base, callId: 'b', model: 'cold' })
  await vi.advanceTimersByTimeAsync(31 * m)
  expect(signal?.aborted).toBe(false)
  resume()
  await result
})
it.each(['history', 'write'])(
  '遥测 %s 永不应答也最多等待 1.5 秒；不发出无限排队写入',
  async (stuck) => {
    vi.useFakeTimers()
    let writes = 0,
      returned = false
    const never = new Promise<never>(() => {})
    const worker = observedStageWorker(
      {
        harness: 'fixture',
        toolInventory: [],
        run: async (input) => {
          for (let i = 0; i < 100; i++) {
            input.onProgress?.({
              kind: 'model_call',
              at: i,
              modelCall: { ...base, callId: String(i) },
            })
            input.onProgress?.({
              kind: 'model_call',
              at: i,
              modelCall: { ...base, callId: String(i), phase: 'abandoned' },
            })
          }
          return {
            ok: false,
            error: makeError('BUDGET_EXCEEDED', 'original cause'),
            usage: ZERO_USAGE,
          }
        },
      },
      { task: { id: 't' } } as ManagedTicketClaim,
      's',
      {
        now: () => Date.now(),
        intervalMs: 100,
        history: async () => (stuck === 'history' ? never : { first: null, next: null }),
        write: async () => {
          writes++
          return stuck === 'write' ? never : true
        },
      },
    )
    const run = worker
      .run({ stage: 'verify', repo_id: 'r', attempt_id: 'v' } as ManagedTicketStageInput)
      .then((v) => {
        returned = true
        return v
      })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1499)
    expect(returned).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await run).toMatchObject({ ok: false, error: { kind: 'BUDGET_EXCEEDED' } })
    expect(writes).toBeLessThanOrEqual(12)
  },
)
