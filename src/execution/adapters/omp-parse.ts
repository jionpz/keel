/**
 * OMP `--mode=json` 事件流解析 —— 纯函数 + 有状态增量解析器。
 *
 * 事实来源：`research/omp-interface.md` §2（本机实测 omp v17.4.2）。
 *
 * 单独成文件是刻意的：解析是纯的（字符串 → 结构），可以用真实抓到的
 * 事件流样本单测，不需要起进程。真实集成测试只验证 argv 与进程交互。
 * 两者分开，各测各的。
 */

import type {
  PartialRunTelemetry,
  ProgressEvent as RunProgressEvent,
} from '../../contracts/harness-adapter.js'
import type { Usage } from '../../contracts/types.js'
import type { NativeModelStream } from './model-stream.js'

/** 实测到的事件类型（顶层） */
export type OmpEventType =
  | 'session'
  | 'agent_start'
  | 'turn_start'
  | 'message_start'
  | 'message_update'
  | 'message_end'
  | 'turn_end'
  | 'agent_end'
  | 'tool_execution_start'
  | 'tool_execution_update'
  | 'tool_execution_end'
  | 'advisor_cost_changed'

/**
 * 算作「Run 还在动」的事件。
 *
 * - `message_update` 的嵌套类型（thinking_* / toolcall_* / text_*）都算；
 * - 工具执行阶段没有文本，也必须算进展，否则长编译会被误判卡死；
 * - `advisor_cost_changed` 是纯成本通知，不证明模型在动。
 */
export type ProgressKind =
  | 'session'
  | 'agent_start'
  | 'turn_start'
  | 'message_update'
  | 'turn_end'
  | 'agent_end'
  | 'tool_execution_start'
  | 'tool_execution_update'
  | 'tool_execution_end'

const PROGRESS_KINDS: ReadonlySet<string> = new Set<ProgressKind>([
  'session',
  'agent_start',
  'turn_start',
  'message_update',
  'turn_end',
  'agent_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
])

export interface ProgressEvent extends RunProgressEvent {
  readonly kind: ProgressKind
}

export interface ParsedRun {
  /** session 事件的 id —— resume 句柄 */
  readonly sessionRef: string | null
  /** 流中去重记录的全部原生 session id */
  readonly sessionRefsObserved: readonly string[]
  /** 单次执行期间原生 session id 是否发生变化 */
  readonly sessionRefChanged: boolean
  /** 助手输出的纯文本：content block 拼接后，多轮之间以一个换行分隔 */
  readonly text: string
  /** 各轮 assistant 消息按消息身份去重后累加的用量 */
  readonly usage: Usage
  /** 被忽略的非文本 content block 计数（thinking 等），用于诊断 */
  readonly nonTextBlocks: number
  /** 无法解析为 JSON 的行 —— 通常是 omp 的错误输出 */
  readonly nonJsonLines: readonly string[]
  readonly sawAgentEnd: boolean
}

interface OmpUsage {
  input?: number
  output?: number
  totalTokens?: number
  cost?: { total?: number }
}

interface ContentBlock {
  type?: string
  text?: string
  thinking?: string
}

interface OmpMessage {
  role?: string
  id?: string
  responseId?: string
  content?: ContentBlock[]
  usage?: OmpUsage
}

/** 一条 assistant 消息在多个事件里出现时只记一次 */
interface MessageAccum {
  text: string
  skipped: number
  usage: OmpUsage | undefined
}

interface OmpEvent {
  type?: string
  id?: string
  message?: OmpMessage
  messages?: OmpMessage[]
}

/**
 * 有状态增量解析器。
 *
 * 只消费完整行；半行留在缓冲区，等下一个 chunk。非 JSON 行继续进
 * `nonJsonLines`，不会因为流式化丢失错误信息。
 */
export class OmpStreamParser {
  private buffer = ''
  private sessionRef: string | null = null
  private readonly sessionRefsObserved: string[] = []
  private sessionRefChanged = false
  private sawAgentEnd = false
  private readonly nonJsonLines: string[] = []
  /** 逐轮消息（message_end / turn_end）：中断时没有 agent_end，用它兜底 */
  private readonly turnMessages = new Map<string, MessageAccum>()
  /** agent_end 的 messages[] 是整轮汇总；出现时以它为准，避免与逐轮事件重复计数 */
  private agentEndMessages: MessageAccum[] = []
  /** turn_start 计数，用于给无 responseId 的消息在同一轮内提供稳定的去重键 */
  private turnIndex = 0

  /**
   * @param now 单调时钟。控制面注入；默认 `performance.now()`（同进程单调）。
   *            parser 不读系统墙钟 —— 墙钟跳变不得影响 liveness。
   */
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly stream?: NativeModelStream,
  ) {}

  /** 消费一个 chunk，返回其中完整行产生的进展事件 */
  push(chunk: string, emit?: (event: ProgressEvent) => void): ProgressEvent[] {
    this.buffer += chunk
    const events: ProgressEvent[] = []

    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)

      const kind = this.consume(line)
      if (kind === null) continue
      const event: ProgressEvent = {
        kind,
        ...(kind === 'message_update' && this.stream ? { transportOnly: true } : {}),
        at: this.now(),
        ...(this.sessionRef === null ? {} : { sessionRef: this.sessionRef }),
      }
      if (emit) emit(event)
      else events.push(event)
    }

    return events
  }

  /** 非破坏性读取当前已观测到的用量与会话引用，供错误/超时路径保留遥测 */
  peekTelemetry(): PartialRunTelemetry {
    const effective = this.sawAgentEnd ? this.agentEndMessages : [...this.turnMessages.values()]
    return {
      usage: aggregateUsage(effective),
      session_ref: this.sessionRef,
      session_refs_observed: [...this.sessionRefsObserved],
      session_ref_changed: this.sessionRefChanged,
    }
  }

  /** 冲刷残留行，返回与 `parseOmpStream(完整 stdout)` 等价的最终结果 */
  end(): ParsedRun {
    if (this.buffer.trim() !== '') this.consume(this.buffer)
    this.stream?.close()
    this.buffer = ''

    // agent_end 是整轮汇总：有它就不再累加逐轮事件，保证同一消息只计一次。
    const effective = this.sawAgentEnd ? this.agentEndMessages : [...this.turnMessages.values()]
    const texts = effective.map((m) => m.text).filter((t) => t !== '')

    let nonTextBlocks = 0
    for (const m of effective) nonTextBlocks += m.skipped

    return {
      sessionRef: this.sessionRef,
      sessionRefsObserved: [...this.sessionRefsObserved],
      sessionRefChanged: this.sessionRefChanged,
      text: texts.join('\n').trim(),
      usage: aggregateUsage(effective),
      nonTextBlocks,
      nonJsonLines: this.nonJsonLines,
      sawAgentEnd: this.sawAgentEnd,
    }
  }

  /** 解析一行；返回进展类型，或 null（非 JSON / 非进展事件） */
  private consume(raw: string): ProgressKind | null {
    const line = raw.trim()
    if (line === '') return null
    if (!line.startsWith('{')) {
      // omp 的错误信息走这里（如 "Error: Session ... not found."）
      this.stream?.close()
      this.nonJsonLines.push(line)
      return null
    }

    let e: OmpEvent
    try {
      e = JSON.parse(line) as OmpEvent
    } catch {
      this.stream?.close()
      this.nonJsonLines.push(line)
      return null
    }

    this.stream?.observe(e)
    const type = e.type

    if (type === 'session') {
      if (typeof e.id === 'string' && e.id.trim() !== '') {
        if (!this.sessionRefsObserved.includes(e.id)) {
          this.sessionRefsObserved.push(e.id)
        }
        if (this.sessionRef !== null && this.sessionRef !== e.id) {
          this.sessionRefChanged = true
        }
        this.sessionRef = e.id
      }
      return 'session'
    }

    if (type === 'turn_start') {
      this.turnIndex++
    }

    if (type === 'agent_end') {
      this.sawAgentEnd = true
      this.agentEndMessages = (e.messages ?? [])
        .map((m) => accumulate(m))
        .filter((m): m is MessageAccum => m !== null)
      return 'agent_end'
    }

    // message_end 与 turn_end 会重复携带同一轮的 assistant 消息：
    // 用「轮次 + 消息身份」做键，保证逐轮文本与用量只计一次。
    if ((type === 'message_end' || type === 'turn_end') && e.message !== undefined) {
      const accum = accumulate(e.message)
      if (accum !== null) {
        const identity = messageIdentity(e.message) ?? 'anonymous'
        this.turnMessages.set(`${this.turnIndex}:${identity}`, accum)
      }
    }

    if (type !== undefined && PROGRESS_KINDS.has(type)) return type as ProgressKind
    return null
  }
}

/**
 * 把一条消息折算成待聚合的记录。usage 无论 role 都记（中断路径的
 * turn_end 可能不带 role），文本只取 assistant。两者都没有时返回 null。
 */
function accumulate(m: OmpMessage): MessageAccum | null {
  const hasUsage = m.usage !== undefined
  const isAssistantText = m.role === 'assistant' && Array.isArray(m.content)
  if (!hasUsage && !isAssistantText) return null

  const r =
    isAssistantText && m.content !== undefined ? collectText(m.content) : { text: '', skipped: 0 }
  return { text: r.text, skipped: r.skipped, usage: m.usage }
}

/**
 * 解析完整的 NDJSON 输出。
 *
 * ⚠️ 调用方必须传入**完整**的 stdout。
 * 提前关闭管道会让 omp 收到 SIGPIPE 而在写会话文件前死掉 ——
 * 于是后续 --resume 报 not found。见 research/omp-interface.md §1。
 */
export function parseOmpStream(stdout: string): ParsedRun {
  const parser = new OmpStreamParser(() => 0)
  parser.push(stdout)
  return parser.end()
}

/**
 * 遍历全部 content block 并按 type 分派。
 *
 * ⚠️ **不能假设 `content[0].type === 'text'`** ——
 * 实测 deepseek 返回 `[{type:'thinking'}, {type:'text'}]`。
 * 第一版解析脚本正是因为这个假设而崩溃。
 */
function collectText(blocks: readonly ContentBlock[]): { text: string; skipped: number } {
  let text = ''
  let skipped = 0
  for (const b of blocks) {
    if (b.type === 'text' && typeof b.text === 'string') {
      text += b.text
    } else {
      skipped++
    }
  }
  return { text, skipped }
}

/**
 * 消息身份 —— 同一轮的 message_end 与 turn_end 会重复携带同一条消息，
 * 逐轮聚合时据此去重。
 *
 * OMP 的 assistant 消息带 `responseId`；真实抓包中同一轮的
 * message_end / turn_end 共用同一个值。没有它时退回 content 签名：
 * 同一条消息的 content block 在两个事件间一致，不同轮的消息内容通常不同。
 * usage 不参与签名 —— 它可能只出现在其中某个事件里。
 */
function messageIdentity(m: OmpMessage): string | null {
  if (typeof m.responseId === 'string' && m.responseId !== '') return `r:${m.responseId}`
  if (typeof m.id === 'string' && m.id !== '') return `i:${m.id}`
  if (Array.isArray(m.content) && m.content.length > 0) {
    return `c:${m.role ?? ''}:${contentSignature(m.content)}`
  }
  return null
}

/** content 的稳定签名：只看 type 与文本/思考内容，不受对象键顺序影响 */
function contentSignature(blocks: readonly ContentBlock[]): string {
  return blocks
    .map((b) => `${b.type ?? ''}\u0000${b.text ?? ''}\u0000${b.thinking ?? ''}`)
    .join('\u0001')
}

/** 累加各消息的用量；从未上报的字段保持 null（不补 0） */
function aggregateUsage(messages: Iterable<MessageAccum>): Usage {
  let tokensIn: number | null = null
  let tokensOut: number | null = null
  let costUsd: number | null = null

  for (const { usage } of messages) {
    if (usage === undefined) continue
    if (typeof usage.input === 'number') tokensIn = (tokensIn ?? 0) + usage.input
    if (typeof usage.output === 'number') tokensOut = (tokensOut ?? 0) + usage.output
    if (typeof usage.cost?.total === 'number') costUsd = (costUsd ?? 0) + usage.cost.total
  }

  return {
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cost_usd: costUsd,
    // OMP 的文档未说明 cost 是 billed 还是 estimated。
    // 在确认前按 estimated 上报 —— 与 Claude Code 一致，宁可保守。
    // docs/08-cross-cutting.md §3.1：只有 billed 才可用于对外计费。
    cost_basis: costUsd === null ? 'unavailable' : 'estimated',
  }
}
