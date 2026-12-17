/**
 * Claude Code `--output-format stream-json` 解析 —— 纯函数。
 *
 * 事实来源：`research/claude-code-interface.md` + 归档
 * `harness-interfaces.md` §1.3（官方文档形状）。
 *
 * 增量用量依据 CLI 2.1.337 的 stream_event 形状。缺失的会话标识、费用和 token 保持未知。
 *
 * ⚠️ 调用方必须传入**完整** stdout。提前关管道会 SIGPIPE，
 * 会话文件可能没落盘（OMP 实测课，对 Claude 同样适用）。
 */

import type {
  ExhaustedRunLimit,
  PartialRunTelemetry,
  RepeatedProbe,
  ProgressEvent as RunProgressEvent,
  TurnObservation,
} from '../../contracts/harness-adapter.js'
import type { Usage } from '../../contracts/types.js'
import { ClaudeProbeHistory } from './claude-code-probes.js'
import type { NativeModelStream } from './model-stream.js'

export type ClaudeProgressKind = 'system' | 'assistant' | 'message_update' | 'result'

export interface ClaudeProgressEvent extends RunProgressEvent {
  readonly kind: ClaudeProgressKind
}

export interface ParsedClaudeRun {
  /** 从 `system/init` 或 `type=result` 等事件观测到的 `session_id`；缺则 null，不从别处编造 */
  readonly sessionRef: string | null
  /** 流中去重记录的全部原生 `session_id`（按首次出现顺序） */
  readonly sessionRefsObserved: readonly string[]
  /** 单次执行期间原生 `session_id` 是否发生过变更 */
  readonly sessionRefChanged: boolean
  /** `type=result` 的 `result` 文本；缺或非字符串为 null */
  readonly text: string | null
  readonly usage: Usage
  /** 按原生消息去重的中间用量，供终态缺失的维度结算。 */
  readonly partialUsage: Usage
  readonly nonJsonLines: readonly string[]
  /** 是否见到过 `type=result` 行 */
  readonly sawResult: boolean
  /** 文档：失败也可能打在 stdout 的 result 上 */
  readonly isError: boolean
  readonly repeatedProbe: RepeatedProbe | null
  readonly exhaustedLimit: ExhaustedRunLimit | null
  readonly turnObservation: TurnObservation
}

interface ClaudeUsage {
  input_tokens?: number
  output_tokens?: number
}

interface ClaudeAssistantMessage {
  content?: unknown
  id?: unknown
  usage?: ClaudeUsage
}

interface ClaudeResultEvent {
  type?: string
  result?: unknown
  session_id?: unknown
  total_cost_usd?: unknown
  usage?: ClaudeUsage
  is_error?: unknown
  subtype?: unknown
  parent_tool_use_id?: unknown
  event?: { type?: string; message?: ClaudeAssistantMessage; usage?: ClaudeUsage }
  message?: ClaudeAssistantMessage
}

interface MessageUsage {
  reported: ClaudeUsage
  delta: ClaudeUsage
}

function streamScope(e: ClaudeResultEvent): string | undefined {
  if (e.session_id != null && typeof e.session_id !== 'string') return undefined
  if (e.parent_tool_use_id != null && typeof e.parent_tool_use_id !== 'string') return undefined
  return JSON.stringify([e.session_id ?? null, e.parent_tool_use_id ?? null])
}

/** delta 为该消息的累计快照，晚到的 assistant 占位值不能将它覆盖。 */
function sumAssistantUsage(byMessage: ReadonlyMap<string, MessageUsage>): Usage {
  let tokensIn: number | null = null
  let tokensOut: number | null = null
  for (const { reported, delta } of byMessage.values()) {
    const input = delta.input_tokens ?? reported.input_tokens
    const output = delta.output_tokens ?? reported.output_tokens
    if (input !== undefined) tokensIn = (tokensIn ?? 0) + input
    if (output !== undefined) tokensOut = (tokensOut ?? 0) + output
  }
  return {
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    // assistant 事件不带费用 —— 成本未知就如实报 unavailable
    cost_usd: null,
    cost_basis: 'unavailable',
  }
}

/**
 * 增量解析 Claude Code `--output-format stream-json` NDJSON 事件流。
 *
 * `push()` 按行增量发出 `ClaudeProgressEvent`（供 `CAP-STREAM` 实时保活与遥测），
 * 并在不丢失前置 `system/init` 会话 ID 的前提下记录会话变更；`end()` 返回终态结果。
 */
export class ClaudeStreamParser {
  private readonly probes: ClaudeProbeHistory
  private buffer = ''
  private sessionRef: string | null = null
  private readonly sessionRefsObserved: string[] = []
  private sessionRefChanged = false
  private text: string | null = null
  private sawResult = false
  private isError = false
  private exhaustedLimit: ExhaustedRunLimit | null = null
  private readonly nonJsonLines: string[] = []
  private costUsd: number | null = null
  private tokensIn: number | null = null
  private tokensOut: number | null = null
  private readonly assistantUsage = new Map<string, MessageUsage>()
  private readonly activeMessages = new Map<string, string>()

  constructor(
    private readonly nowMs: () => number = () => performance.now(),
    workspacePath?: string,
    private readonly stream?: NativeModelStream,
  ) {
    this.probes = new ClaudeProbeHistory(workspacePath, nowMs)
  }

  shouldInterruptStalledProbe(limit?: number): boolean {
    return this.probes.shouldInterruptStalledProbe(limit)
  }

  push(chunk: string, emit?: (event: ClaudeProgressEvent) => void): ClaudeProgressEvent[] {
    this.buffer += chunk
    const events: ClaudeProgressEvent[] = []
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      const kind = this.consume(line)
      if (kind === null) continue
      const event: ClaudeProgressEvent = {
        kind,
        ...(kind === 'message_update' && this.stream ? { transportOnly: true } : {}),
        at: this.nowMs(),
        ...(this.sessionRef === null ? {} : { sessionRef: this.sessionRef }),
      }
      if (emit) emit(event)
      else events.push(event)
    }
    return events
  }

  peekTelemetry(): PartialRunTelemetry {
    const partial = sumAssistantUsage(this.assistantUsage)
    return {
      usage: {
        tokens_in: this.tokensIn ?? partial.tokens_in,
        tokens_out: this.tokensOut ?? partial.tokens_out,
        cost_usd: this.costUsd,
        cost_basis: this.costUsd === null ? 'unavailable' : 'estimated',
      },
      session_ref: this.sessionRef,
      session_refs_observed: [...this.sessionRefsObserved],
      session_ref_changed: this.sessionRefChanged,
      turn_observation: this.probes.snapshot(),
    }
  }

  end(): ParsedClaudeRun {
    if (this.buffer.trim() !== '') this.consume(this.buffer)
    this.stream?.close()
    this.buffer = ''
    return {
      sessionRef: this.sessionRef,
      sessionRefsObserved: [...this.sessionRefsObserved],
      sessionRefChanged: this.sessionRefChanged,
      text: this.text,
      usage: {
        tokens_in: this.tokensIn,
        tokens_out: this.tokensOut,
        cost_usd: this.costUsd,
        // 文档明确 total_cost_usd 是 client-side estimate。
        // 没有数字时诚实报 unavailable，不用 0 冒充。
        cost_basis: this.costUsd === null ? 'unavailable' : 'estimated',
      },
      partialUsage: sumAssistantUsage(this.assistantUsage),
      nonJsonLines: this.nonJsonLines,
      sawResult: this.sawResult,
      isError: this.isError,
      exhaustedLimit: this.exhaustedLimit,
      repeatedProbe: this.probes.longest(),
      turnObservation: this.probes.snapshot(),
    }
  }

  private observeSessionRef(raw: unknown): void {
    if (typeof raw !== 'string' || raw.trim() === '') return
    if (!this.sessionRefsObserved.includes(raw)) {
      this.sessionRefsObserved.push(raw)
    }
    if (this.sessionRef !== null && this.sessionRef !== raw) {
      this.sessionRefChanged = true
    }
    this.sessionRef = raw
  }

  private recordUsage(id: string, source: keyof MessageUsage, usage?: ClaudeUsage): void {
    if (typeof usage !== 'object' || usage === null) return
    const entry = this.assistantUsage.get(id) ?? { reported: {}, delta: {} }
    for (const field of ['input_tokens', 'output_tokens'] as const) {
      const value = usage[field]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        entry[source][field] = value
    }
    this.assistantUsage.set(id, entry)
  }

  private recordStreamUsage(e: ClaudeResultEvent): void {
    const event = e.event
    if (
      event?.type !== 'message_start' &&
      event?.type !== 'message_stop' &&
      event?.type !== 'message_delta'
    )
      return
    const scope = streamScope(e)
    if (scope === undefined) return
    if (event.type === 'message_start') {
      const id = event.message?.id
      if (typeof id === 'string' && id !== '') {
        this.activeMessages.set(scope, id)
        this.recordUsage(id, 'reported', event.message?.usage)
      } else this.activeMessages.delete(scope)
    } else if (event.type === 'message_stop') {
      this.activeMessages.delete(scope)
    } else {
      const id = this.activeMessages.get(scope)
      if (id !== undefined) this.recordUsage(id, 'delta', event.usage)
    }
  }

  private consume(raw: string): ClaudeProgressKind | null {
    const line = raw.trim()
    if (line === '') return null
    if (!line.startsWith('{')) {
      this.stream?.close()
      this.nonJsonLines.push(line)
      return null
    }

    let e: ClaudeResultEvent
    try {
      e = JSON.parse(line) as ClaudeResultEvent
    } catch {
      this.stream?.close()
      this.nonJsonLines.push(line)
      return null
    }

    this.stream?.observe(e)
    this.observeSessionRef(e.session_id)
    if (e.parent_tool_use_id == null && (e.type === 'assistant' || e.type === 'user'))
      this.probes.observe(e.type, e.session_id, e.message?.id, e.message?.content)

    if (e.type === 'assistant') {
      const scope = streamScope(e)
      const id =
        typeof e.message?.id === 'string' && e.message.id !== ''
          ? e.message.id
          : scope === undefined
            ? undefined
            : this.activeMessages.get(scope)
      if (id !== undefined) this.recordUsage(id, 'reported', e.message?.usage)
      return 'assistant'
    }

    if (e.type === 'system') return 'system'
    if (e.type === 'stream_event') {
      this.recordStreamUsage(e)
      return 'message_update'
    }
    if (e.type !== 'result') return null

    this.sawResult = true
    this.isError = e.is_error === true
    this.exhaustedLimit =
      e.subtype === 'error_max_turns'
        ? 'max_turns'
        : e.subtype === 'error_max_budget_usd'
          ? 'budget_usd'
          : null

    if (typeof e.result === 'string') {
      const trimmed = e.result.trim()
      this.text = trimmed === '' ? null : trimmed
    } else {
      this.text = null
    }

    this.costUsd = typeof e.total_cost_usd === 'number' ? e.total_cost_usd : null
    this.tokensIn = typeof e.usage?.input_tokens === 'number' ? e.usage.input_tokens : null
    this.tokensOut = typeof e.usage?.output_tokens === 'number' ? e.usage.output_tokens : null
    return 'result'
  }
}

/**
 * 解析完整的 stream-json / NDJSON 输出。
 *
 * 文本与费用只认文档所述末行（或流中）`type=result`。
 * 中间 `assistant` / `stream_event` 的增量**不**当作终态文本 ——
 * 否则会把 partial 当成 post_validate 输入。
 */
export function parseClaudeStream(stdout: string): ParsedClaudeRun {
  const parser = new ClaudeStreamParser(() => 0)
  parser.push(stdout)
  return parser.end()
}
