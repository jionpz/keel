/**
 * Codex `codex exec --json` 事件流解析 —— 纯函数 + 有状态增量解析器。
 *
 * 事实来源：本机实测 `codex-cli 0.173.0` (`codex exec --json` / `codex exec resume --json`)。
 *
 * 已知实测事件：
 * - `thread.started`: `{ type: 'thread.started', thread_id }`
 * - `turn.started`: `{ type: 'turn.started' }`
 * - `item.started` / `item.updated` / `item.completed`:
 *   - `item.type === 'agent_message'`: `{ text }`
 *   - `item.type === 'error'`: `{ message }` —— 配置迁移或元数据提示常在 `turn.started` 前以 item error 出现，不视为运行失败
 * - `turn.completed`: `{ usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens } }`
 * - `turn.failed` / 顶层 `error`: 真正的运行失败
 */

import type {
  PartialRunTelemetry,
  RepeatedProbe,
  ProgressEvent as RunProgressEvent,
  TurnObservation,
} from '../../contracts/harness-adapter.js'
import type { Usage } from '../../contracts/types.js'
import {
  buildNormalizedReadSignature,
  ConsecutiveProbeTracker,
  classifyCommandCategory,
  DEFAULT_STALLED_PROBE_TURN_LIMIT,
  extractShellReadTarget,
  isWorkspaceQueryCommand,
  TurnObservationAccumulator,
} from './turn-observation.js'

export type CodexProgressKind =
  | 'thread.started'
  | 'turn.started'
  | 'item.started'
  | 'item.updated'
  | 'item.completed'
  | 'turn.completed'
  | 'turn.failed'
  | 'error'

const PROGRESS_KINDS: ReadonlySet<string> = new Set<CodexProgressKind>([
  'thread.started',
  'turn.started',
  'item.started',
  'item.updated',
  'item.completed',
  'turn.completed',
  'turn.failed',
  'error',
])

export interface CodexProgressEvent extends RunProgressEvent {
  readonly kind: CodexProgressKind
}

export interface ParsedCodexRun {
  /** `thread.started` 的 `thread_id` —— resume 句柄 */
  readonly sessionRef: string | null
  /** 流中去重记录的全部原生 thread_id */
  readonly sessionRefsObserved: readonly string[]
  /** 单次执行期间原生 thread_id 是否发生变化 */
  readonly sessionRefChanged: boolean
  /** 最后一个 `agent_message` 的纯文本输出；未产生则 null */
  readonly text: string | null
  readonly usage: Usage
  /** 无法解析为 JSON 的行 —— 通常为 CLI 启动错误 */
  readonly nonJsonLines: readonly string[]
  /** `item.type === 'error'` 的非致命告警（如废弃配置键提示） */
  readonly itemWarnings: readonly string[]
  readonly sawTurnCompleted: boolean
  /** 见到 `turn.failed` 或顶层 `type === 'error'` */
  readonly isError: boolean
  readonly errorMessage: string | null
  readonly repeatedProbe: RepeatedProbe | null
  readonly turnObservation: TurnObservation
}

interface CodexUsage {
  input_tokens?: unknown
  cached_input_tokens?: unknown
  output_tokens?: unknown
  reasoning_output_tokens?: unknown
}

interface CodexItem {
  type?: unknown
  text?: unknown
  message?: unknown
  command?: unknown
  changes?: unknown
}

interface CodexEvent {
  type?: unknown
  thread_id?: unknown
  item?: CodexItem
  usage?: CodexUsage
  message?: unknown
  error?: { message?: unknown }
}

/**
 * 增量解析 Codex `--json` NDJSON 事件流。
 *
 * 与 `parseCodexStream` 共用同一解析逻辑：Adapter 边收 stdout 边发 ProgressEvent，
 * 进程结束后 `end()` 返回与整段解析完全一致的结果。
 */
export class CodexStreamParser {
  private buffer = ''
  private sessionRef: string | null = null
  private readonly sessionRefsObserved: string[] = []
  private sessionRefChanged = false
  private text: string | null = null
  private tokensIn: number | null = null
  private tokensCachedIn: number | null = null
  private tokensOut: number | null = null
  private tokensReasoningOut: number | null = null
  private readonly nonJsonLines: string[] = []
  private readonly itemWarnings: string[] = []
  private sawTurnCompleted = false
  private isError = false
  private errorMessage: string | null = null
  private readonly observation = new TurnObservationAccumulator()
  private readonly probes = new ConsecutiveProbeTracker()

  constructor(
    private readonly nowMs: () => number = () => performance.now(),
    private readonly workspacePath?: string,
  ) {}

  shouldInterruptStalledProbe(limit = DEFAULT_STALLED_PROBE_TURN_LIMIT): boolean {
    if (this.observation.getEditOrWriteCount() > 0) return false
    return this.probes.activeNoProgressTurns() >= limit
  }

  peekTelemetry(): PartialRunTelemetry {
    return {
      usage: {
        tokens_in: this.tokensIn,
        tokens_out: this.tokensOut,
        ...(this.tokensCachedIn === null ? {} : { tokens_cached_in: this.tokensCachedIn }),
        ...(this.tokensReasoningOut === null
          ? {}
          : { tokens_reasoning_out: this.tokensReasoningOut }),
        cost_usd: null,
        cost_basis: 'unavailable',
      },
      session_ref: this.sessionRef,
      session_refs_observed: [...this.sessionRefsObserved],
      session_ref_changed: this.sessionRefChanged,
      turn_observation: this.observation.snapshot(this.probes.longest()),
    }
  }

  push(chunk: string): CodexProgressEvent[] {
    this.buffer += chunk
    const events: CodexProgressEvent[] = []
    let newlineAt = this.buffer.indexOf('\n')
    while (newlineAt !== -1) {
      const line = this.buffer.slice(0, newlineAt)
      this.buffer = this.buffer.slice(newlineAt + 1)
      const kind = this.consume(line)
      if (kind !== null) {
        events.push({
          kind,
          at: this.nowMs(),
          ...(this.sessionRef === null ? {} : { sessionRef: this.sessionRef }),
        })
      }
      newlineAt = this.buffer.indexOf('\n')
    }
    return events
  }

  end(): ParsedCodexRun {
    if (this.buffer !== '') {
      this.consume(this.buffer)
      this.buffer = ''
    }
    return {
      sessionRef: this.sessionRef,
      sessionRefsObserved: [...this.sessionRefsObserved],
      sessionRefChanged: this.sessionRefChanged,
      text: this.text,
      usage: {
        tokens_in: this.tokensIn,
        tokens_out: this.tokensOut,
        ...(this.tokensCachedIn === null ? {} : { tokens_cached_in: this.tokensCachedIn }),
        ...(this.tokensReasoningOut === null
          ? {}
          : { tokens_reasoning_out: this.tokensReasoningOut }),
        cost_usd: null,
        cost_basis: 'unavailable',
      },
      nonJsonLines: this.nonJsonLines,
      itemWarnings: this.itemWarnings,
      sawTurnCompleted: this.sawTurnCompleted,
      isError: this.isError,
      errorMessage: this.errorMessage,
      repeatedProbe: this.probes.longest(),
      turnObservation: this.observation.snapshot(this.probes.longest()),
    }
  }

  private consume(raw: string): CodexProgressKind | null {
    const line = raw.trim()
    if (line === '') return null
    if (!line.startsWith('{')) {
      this.nonJsonLines.push(line)
      return null
    }

    let event: CodexEvent
    try {
      event = JSON.parse(line) as CodexEvent
    } catch {
      this.nonJsonLines.push(line)
      return null
    }

    if (typeof event.type !== 'string') return null
    const type = event.type

    if (type === 'thread.started') {
      if (typeof event.thread_id === 'string' && event.thread_id.trim() !== '') {
        if (!this.sessionRefsObserved.includes(event.thread_id)) {
          this.sessionRefsObserved.push(event.thread_id)
        }
        if (this.sessionRef !== null && this.sessionRef !== event.thread_id) {
          this.sessionRefChanged = true
        }
        this.sessionRef = event.thread_id
      }
      return 'thread.started'
    }

    if (type === 'item.completed' && typeof event.item === 'object' && event.item !== null) {
      if (event.item.type === 'agent_message' && typeof event.item.text === 'string') {
        this.text = event.item.text
        this.observation.recordAssistantText(event.item.text)
      } else if (event.item.type === 'error' && typeof event.item.message === 'string') {
        this.itemWarnings.push(event.item.message)
      } else if (event.item.type === 'command_execution') {
        this.observation.recordToolCall(false)
        const sessionKey = this.sessionRef ?? 'default'
        const atMs = this.nowMs()
        if (typeof event.item.command === 'string') {
          const command = event.item.command
          this.observation.recordCommandCategory(classifyCommandCategory(command))
          const readTarget = extractShellReadTarget(command, this.workspacePath)
          if (readTarget !== null) {
            this.observation.recordRead(readTarget.path, readTarget.range, this.workspacePath)
            this.probes.record(sessionKey, {
              kind: 'read_or_search',
              signature: buildNormalizedReadSignature('read', [readTarget.path, readTarget.range]),
              atMs,
            })
          } else if (isWorkspaceQueryCommand(command)) {
            this.probes.record(sessionKey, { kind: 'workspace_query', atMs })
          } else {
            this.probes.record(sessionKey, { kind: 'progress', atMs })
          }
        } else {
          this.observation.recordCommandCategory('other')
          this.probes.record(sessionKey, { kind: 'progress', atMs })
        }
      } else if (event.item.type === 'file_change') {
        this.observation.recordToolCall(true)
        this.observation.recordCommandCategory('edit')
        this.probes.record(this.sessionRef ?? 'default', { kind: 'progress', atMs: this.nowMs() })
        if (Array.isArray(event.item.changes)) {
          for (const ch of event.item.changes) {
            if (
              typeof ch === 'object' &&
              ch !== null &&
              'path' in ch &&
              typeof (ch as { path?: unknown }).path === 'string'
            ) {
              this.observation.recordRead((ch as { path: string }).path, 'edit', this.workspacePath)
            }
          }
        }
      } else if (event.item.type === 'web_search') {
        this.observation.recordToolCall(false)
        this.observation.recordCommandCategory('search')
      } else if (event.item.type === 'mcp_tool_call') {
        this.observation.recordToolCall(false)
        this.observation.recordCommandCategory('other')
      }
      return 'item.completed'
    }

    if (type === 'turn.completed') {
      this.sawTurnCompleted = true
      if (typeof event.usage === 'object' && event.usage !== null) {
        if (typeof event.usage.input_tokens === 'number') {
          this.tokensIn = (this.tokensIn ?? 0) + event.usage.input_tokens
        }
        if (
          typeof event.usage.cached_input_tokens === 'number' &&
          Number.isFinite(event.usage.cached_input_tokens) &&
          event.usage.cached_input_tokens >= 0
        ) {
          this.tokensCachedIn = (this.tokensCachedIn ?? 0) + event.usage.cached_input_tokens
        }
        if (typeof event.usage.output_tokens === 'number') {
          this.tokensOut = (this.tokensOut ?? 0) + event.usage.output_tokens
        }
        if (
          typeof event.usage.reasoning_output_tokens === 'number' &&
          Number.isFinite(event.usage.reasoning_output_tokens) &&
          event.usage.reasoning_output_tokens >= 0
        ) {
          this.tokensReasoningOut =
            (this.tokensReasoningOut ?? 0) + event.usage.reasoning_output_tokens
        }
      }
      return 'turn.completed'
    }

    if (type === 'turn.failed' || type === 'error') {
      this.isError = true
      const detail =
        typeof event.error?.message === 'string'
          ? event.error.message
          : typeof event.message === 'string'
            ? event.message
            : null
      if (detail !== null && detail !== '') {
        this.errorMessage = detail
      }
      return type
    }

    return PROGRESS_KINDS.has(type) ? (type as CodexProgressKind) : null
  }
}

/** 解析完整的 `codex exec --json` NDJSON 输出。 */
export function parseCodexStream(stdout: string): ParsedCodexRun {
  const parser = new CodexStreamParser(() => 0)
  parser.push(stdout)
  return parser.end()
}
