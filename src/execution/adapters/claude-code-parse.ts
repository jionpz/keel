/**
 * Claude Code `--output-format stream-json` 解析 —— 纯函数。
 *
 * 事实来源：`research/claude-code-interface.md` + 归档
 * `harness-interfaces.md` §1.3（官方文档形状）。
 *
 * 本会话**未抓到**本机 stdout。字段以文档为准：缺则 null，不编造
 * session id / 金额 / token。fixture 标了 `.docs.jsonl`，不是 live capture。
 *
 * ⚠️ 调用方必须传入**完整** stdout。提前关管道会 SIGPIPE，
 * 会话文件可能没落盘（OMP 实测课，对 Claude 同样适用）。
 */

import type { ProgressEvent as RunProgressEvent } from '../../contracts/harness-adapter.js'
import type { Usage } from '../../contracts/types.js'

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
  /**
   * 非 result 来源的用量：`assistant` 事件 `message.usage` 按消息 id 去重后累加。
   *
   * 只在 run 被中断（流里没有 `type=result`）时使用 —— 中断前已经花掉的钱。
   * 流里有 result 时必须用 `usage`（result 是聚合值，再累加会重复计数）。
   * 从未上报 → null + `unavailable`，不补 0。
   */
  readonly partialUsage: Usage
  readonly nonJsonLines: readonly string[]
  /** 是否见到过 `type=result` 行 */
  readonly sawResult: boolean
  /** 文档：失败也可能打在 stdout 的 result 上 */
  readonly isError: boolean
  readonly maxTurnsReached: boolean
}

interface ClaudeUsage {
  input_tokens?: number
  output_tokens?: number
}

interface ClaudeAssistantMessage {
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
  /** `type=assistant` 行才有 */
  message?: ClaudeAssistantMessage
}

/** 累加 assistant 消息的用量；没有任何数字时返回 null（不补 0） */
function sumAssistantUsage(byMessage: ReadonlyMap<string, ClaudeUsage>): Usage {
  let tokensIn: number | null = null
  let tokensOut: number | null = null
  for (const u of byMessage.values()) {
    if (typeof u.input_tokens === 'number') tokensIn = (tokensIn ?? 0) + u.input_tokens
    if (typeof u.output_tokens === 'number') tokensOut = (tokensOut ?? 0) + u.output_tokens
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
  private buffer = ''
  private sessionRef: string | null = null
  private readonly sessionRefsObserved: string[] = []
  private sessionRefChanged = false
  private text: string | null = null
  private sawResult = false
  private isError = false
  private maxTurnsReached = false
  private readonly nonJsonLines: string[] = []
  private costUsd: number | null = null
  private tokensIn: number | null = null
  private tokensOut: number | null = null
  private readonly assistantUsage = new Map<string, ClaudeUsage>()
  private assistantSeq = 0

  constructor(private readonly nowMs: () => number = () => performance.now()) {}

  push(chunk: string): ClaudeProgressEvent[] {
    this.buffer += chunk
    const events: ClaudeProgressEvent[] = []
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      const kind = this.consume(line)
      if (kind === null) continue
      events.push({
        kind,
        at: this.nowMs(),
        ...(this.sessionRef === null ? {} : { sessionRef: this.sessionRef }),
      })
    }
    return events
  }

  end(): ParsedClaudeRun {
    if (this.buffer.trim() !== '') this.consume(this.buffer)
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
      maxTurnsReached: this.maxTurnsReached,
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

  private consume(raw: string): ClaudeProgressKind | null {
    const line = raw.trim()
    if (line === '') return null
    if (!line.startsWith('{')) {
      this.nonJsonLines.push(line)
      return null
    }

    let e: ClaudeResultEvent
    try {
      e = JSON.parse(line) as ClaudeResultEvent
    } catch {
      this.nonJsonLines.push(line)
      return null
    }

    this.observeSessionRef(e.session_id)

    if (e.type === 'assistant') {
      const id = typeof e.message?.id === 'string' ? e.message.id : `#${this.assistantSeq++}`
      // 输入是不可信的 CLI 输出：`usage: null` 不是「有 usage」，不能进 Map
      const usage = e.message?.usage
      if (typeof usage === 'object' && usage !== null) this.assistantUsage.set(id, usage)
      return 'assistant'
    }

    if (e.type === 'system') return 'system'
    if (e.type === 'stream_event') return 'message_update'
    if (e.type !== 'result') return null

    this.sawResult = true
    this.isError = e.is_error === true
    this.maxTurnsReached = e.subtype === 'error_max_turns'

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
