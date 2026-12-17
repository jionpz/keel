import { randomUUID } from 'node:crypto'
import type { ModelCallObservation, ProgressEvent } from '../../contracts/harness-adapter.js'

type Obj = Record<string, unknown>
function obj(v: unknown): Obj {
  return v !== null && typeof v === 'object' ? (v as Obj) : {}
}
function nonempty(v: unknown): boolean {
  return typeof v === 'string' && v.length > 0
}
function tokens(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

/** 单次原生 adapter 调用的流观察器。输出仅时间、身份、计数，无 prompt/内容。 */
export class NativeModelStream {
  private current: ModelCallObservation | null = null
  private session: string | null = null
  private goodStop = false
  private previousTick: number | null = null
  private openedTick = 0
  constructor(
    private readonly protocol: 'pi' | 'omp' | 'claude',
    private readonly sink: (e: ProgressEvent) => void,
    private readonly now: () => number = () => performance.now(),
    private readonly wall: () => number = Date.now,
  ) {}

  private emit(phase: ModelCallObservation['phase']) {
    if (!this.current) return
    this.current = { ...this.current, phase }
    try {
      this.sink({ kind: 'model_call', at: this.now(), modelCall: this.current })
    } catch {
      /* 遥测不能中断执行 */
    }
    if (phase === 'complete' || phase === 'abandoned') this.current = null
  }
  close() {
    this.emit('abandoned')
  }
  private open(message: Obj) {
    this.goodStop = false
    this.emit('abandoned')
    const model = message.model
    this.current = {
      callId: randomUUID(),
      protocol: this.protocol,
      provider:
        typeof message.provider === 'string' && message.provider.length <= 200
          ? message.provider
          : null,
      model: typeof model === 'string' && model.length <= 200 && model.length > 0 ? model : null,
      phase: 'open',
      requestSentAt: null,
      streamStartedAt: new Date(this.wall()).toISOString(),
      firstOutputAt: null,
      lastOutputAt: null,
      outputDeltas: 0,
      outputTokens: null,
      firstOutputLatencyMs: null,
      maxInterOutputMs: null,
    }
    this.openedTick = this.now()
    this.previousTick = null
    this.emit('open')
  }
  private usage(count: unknown) {
    const n = tokens(count)
    if (this.current && n !== null)
      this.current = { ...this.current, outputTokens: Math.max(this.current.outputTokens ?? 0, n) }
  }
  private delta() {
    if (!this.current) return // 无原生 stream_start，不猜调用归属
    const now = this.now()
    const wall = new Date(this.wall()).toISOString()
    this.current = {
      ...this.current,
      lastOutputAt: wall,
      firstOutputAt: this.current.firstOutputAt ?? wall,
      outputDeltas: this.current.outputDeltas + 1,
      firstOutputLatencyMs: this.current.firstOutputLatencyMs ?? Math.max(0, now - this.openedTick),
      maxInterOutputMs:
        this.previousTick === null
          ? null
          : Math.max(this.current.maxInterOutputMs ?? 0, now - this.previousTick),
    }
    this.previousTick = now
    this.emit('output') // 看门狗接收全部，数据库在控制面另行限频
  }
  observe(value: unknown) {
    const e = obj(value)
    if (this.protocol === 'claude' && e.parent_tool_use_id != null) return
    const session = this.protocol === 'claude' ? e.session_id : e.type === 'session' ? e.id : null
    if (typeof session === 'string' && session !== '' && session !== this.session) {
      this.close()
      this.session = session
    }
    if (e.type === 'error' || (e.type === 'result' && e.is_error === true)) {
      this.close()
      return
    }
    if (this.protocol === 'claude') {
      if (e.type !== 'stream_event') return
      const v = obj(e.event)
      const msg = obj(v.message)
      const d = obj(v.delta)
      if (v.type === 'message_start') {
        this.open(msg)
        this.usage(obj(msg.usage).output_tokens)
      }
      if (
        v.type === 'content_block_delta' &&
        ((d.type === 'text_delta' && nonempty(d.text)) ||
          (d.type === 'thinking_delta' && nonempty(d.thinking)) ||
          (d.type === 'input_json_delta' && nonempty(d.partial_json)))
      )
        this.delta()
      if (v.type === 'error') this.close()
      if (v.type === 'message_delta') {
        this.usage(obj(v.usage).output_tokens)
        if (typeof d.stop_reason === 'string')
          this.goodStop = ['end_turn', 'stop_sequence', 'tool_use'].includes(d.stop_reason)
      }
      if (v.type === 'message_stop') this.emit(this.goodStop ? 'complete' : 'abandoned')
      return
    }
    const msg = obj(e.message)
    if (e.type === 'message_start' && msg.role === 'assistant') this.open(msg)
    if (e.type === 'message_update' && (msg.role === undefined || msg.role === 'assistant')) {
      const d = obj(e.assistantMessageEvent)
      if (
        ['thinking_delta', 'text_delta', 'toolcall_delta'].includes(String(d.type)) &&
        nonempty(d.delta)
      )
        this.delta()
    }
    if (e.type === 'message_end' && msg.role === 'assistant') {
      this.usage(obj(msg.usage).output)
      this.emit(
        (msg.stopReason === 'stop' || msg.stopReason === 'toolUse') && !nonempty(msg.errorMessage)
          ? 'complete'
          : 'abandoned',
      )
    }
    if (e.type === 'turn_end' || e.type === 'agent_end') this.emit('abandoned')
  }
}
