import type { RepeatedProbe, TurnObservation } from '../../contracts/harness-adapter.js'
import {
  buildNormalizedReadSignature,
  ConsecutiveProbeTracker,
  classifyCommandCategory,
  DEFAULT_STALLED_PROBE_TURN_LIMIT,
  extractShellReadTarget,
  isWorkspaceQueryCommand,
  normalizeTurnReadPath,
  type ProbeTurnClassification,
  TurnObservationAccumulator,
} from './turn-observation.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function classifyClaudeToolBlock(
  block: Record<string, unknown>,
  atMs: number,
  workspacePath?: string,
): Exclude<ProbeTurnClassification, { readonly kind: 'progress' }> | 'progress' | null {
  const name = typeof block.name === 'string' ? block.name : ''
  const input = isRecord(block.input) ? block.input : null
  if (input === null) return null

  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    return 'progress'
  }
  if (name === 'Read' && typeof input.file_path === 'string' && input.file_path !== '') {
    const { file_path, offset, limit, pages } = input
    if (offset !== undefined && typeof offset !== 'number') return null
    if (limit !== undefined && typeof limit !== 'number') return null
    if (pages !== undefined && typeof pages !== 'string') return null
    const cleanPath = normalizeTurnReadPath(file_path, workspacePath)
    if (cleanPath === '') return null
    return {
      kind: 'read_or_search',
      signature: buildNormalizedReadSignature('read', [cleanPath, offset, limit, pages]),
      atMs,
    }
  }
  if (name === 'Glob' && typeof input.pattern === 'string') {
    const scope =
      typeof input.path === 'string' && input.path !== ''
        ? normalizeTurnReadPath(input.path, workspacePath)
        : '.'
    return {
      kind: 'read_or_search',
      signature: buildNormalizedReadSignature('glob', [scope, input.pattern]),
      atMs,
    }
  }
  if (name === 'Grep' && typeof input.pattern === 'string') {
    const scope =
      typeof input.path === 'string' && input.path !== ''
        ? normalizeTurnReadPath(input.path, workspacePath)
        : typeof input.glob === 'string' && input.glob !== ''
          ? input.glob
          : '.'
    return {
      kind: 'read_or_search',
      signature: buildNormalizedReadSignature('grep', [
        scope,
        input.pattern,
        input.output_mode,
        input['-n'],
        input.head_limit,
      ]),
      atMs,
    }
  }
  if (name === 'Bash' && typeof input.command === 'string' && input.run_in_background !== true) {
    if (isWorkspaceQueryCommand(input.command)) {
      return { kind: 'workspace_query', atMs }
    }
    const readTarget = extractShellReadTarget(input.command, workspacePath)
    if (readTarget !== null) {
      return {
        kind: 'read_or_search',
        signature: buildNormalizedReadSignature('read', [readTarget.path, readTarget.range]),
        atMs,
      }
    }
    return 'progress'
  }
  return null
}

function stableProbeKey(
  classification:
    | Exclude<ProbeTurnClassification, { readonly kind: 'progress' }>
    | 'progress'
    | null,
): string | null {
  if (classification === null || classification === 'progress') return null
  return classification.kind === 'workspace_query' ? 'workspace' : classification.signature
}

interface ProbeTurn {
  readonly session: string
  readonly call: string
  readonly classification: ReturnType<typeof classifyClaudeToolBlock>
  readonly createdAtMs: number
  invalidated: boolean
  succeeded: boolean
  completedAtMs?: number
}

export class ClaudeProbeHistory {
  private readonly turns = new Map<string | symbol, ProbeTurn>()
  private readonly calls = new Map<string, ProbeTurn>()
  private readonly observation = new TurnObservationAccumulator()

  constructor(
    private readonly workspacePath?: string,
    private readonly nowMs: () => number = () => 0,
  ) {}

  observeAssistantText(text: string): void {
    this.observation.recordAssistantText(text)
  }

  private recordTurnObservation(block: Record<string, unknown>): void {
    const name = typeof block.name === 'string' ? block.name : ''
    const input = isRecord(block.input) ? block.input : null
    if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
      this.observation.recordToolCall(true)
      this.observation.recordCommandCategory('edit')
      if (input !== null && typeof input.file_path === 'string' && input.file_path !== '') {
        this.observation.recordRead(input.file_path, 'edit', this.workspacePath)
      }
      return
    }
    this.observation.recordToolCall(false)
    if (name === 'Read' && input !== null && typeof input.file_path === 'string') {
      this.observation.recordCommandCategory('read')
      const rangeParts: string[] = []
      if (typeof input.offset === 'number') rangeParts.push(`offset=${input.offset}`)
      if (typeof input.limit === 'number') rangeParts.push(`limit=${input.limit}`)
      if (typeof input.pages === 'string' && input.pages !== '')
        rangeParts.push(`pages=${input.pages}`)
      this.observation.recordRead(
        input.file_path,
        rangeParts.length > 0 ? rangeParts.join(',') : undefined,
        this.workspacePath,
      )
      return
    }
    if (name === 'Glob' && input !== null && typeof input.pattern === 'string') {
      this.observation.recordCommandCategory('search')
      const scope = typeof input.path === 'string' && input.path !== '' ? input.path : '.'
      this.observation.recordRead(scope, `glob:${input.pattern}`, this.workspacePath)
      return
    }
    if (name === 'Grep' && input !== null && typeof input.pattern === 'string') {
      this.observation.recordCommandCategory('search')
      const target =
        typeof input.path === 'string' && input.path !== ''
          ? input.path
          : typeof input.glob === 'string' && input.glob !== ''
            ? input.glob
            : '.'
      this.observation.recordRead(target, `grep:${input.pattern}`, this.workspacePath)
      return
    }
    if (name === 'Bash' && input !== null && typeof input.command === 'string') {
      this.observation.recordCommandCategory(classifyCommandCategory(input.command))
      const readTarget = extractShellReadTarget(input.command, this.workspacePath)
      if (readTarget !== null) {
        this.observation.recordRead(readTarget.path, readTarget.range, this.workspacePath)
      }
      return
    }
    if (name !== '') {
      this.observation.recordCommandCategory('other')
    }
  }

  observe(type: string, session: unknown, messageId: unknown, content: unknown): void {
    if (!Array.isArray(content)) return
    const atMs = this.nowMs()
    for (const block of content) {
      if (!isRecord(block)) continue
      if (type === 'user' && block.type === 'tool_result') {
        const turn = this.calls.get(JSON.stringify([session, block.tool_use_id]))
        if (turn !== undefined) {
          if (block.is_error === false || block.is_error === undefined) {
            turn.succeeded = true
            turn.completedAtMs = atMs
          } else {
            turn.invalidated = true
          }
        }
      } else if (type === 'assistant' && block.type === 'text' && typeof block.text === 'string') {
        this.observation.recordAssistantText(block.text)
      } else if (type === 'assistant' && block.type === 'tool_use') {
        this.recordTurnObservation(block)
        const classification = classifyClaudeToolBlock(block, atMs, this.workspacePath)
        const message =
          typeof messageId === 'string' && messageId !== ''
            ? JSON.stringify([session, messageId])
            : Symbol()
        const call = JSON.stringify([session, block.id])
        const existing = this.turns.get(message)
        if (existing !== undefined) {
          if (
            existing.call !== call ||
            stableProbeKey(existing.classification) !== stableProbeKey(classification)
          ) {
            existing.invalidated = true
          }
          continue
        }
        const known =
          typeof session === 'string' &&
          session !== '' &&
          typeof message === 'string' &&
          typeof block.id === 'string' &&
          block.id !== ''
        const turn: ProbeTurn = {
          session: typeof session === 'string' ? session : '',
          call,
          classification: known ? classification : null,
          createdAtMs: atMs,
          invalidated: !known,
          succeeded: false,
        }
        this.turns.set(message, turn)
        if (!turn.invalidated && classification !== null) {
          const previous = this.calls.get(call)
          if (previous !== undefined) {
            previous.invalidated = true
            turn.invalidated = true
          }
          this.calls.set(call, turn)
        }
      }
    }
  }

  private evaluate(): {
    readonly longest: RepeatedProbe | null
    readonly activeNoProgressTurns: number
  } {
    const tracker = new ConsecutiveProbeTracker()
    let lastSession: string | null = null
    for (const turn of this.turns.values()) {
      if (turn.session !== '' && lastSession !== null && turn.session !== lastSession) {
        tracker.record(lastSession, null)
      }
      if (turn.invalidated || !turn.succeeded || turn.classification === null) {
        tracker.record(turn.session, null)
        if (turn.session !== '') lastSession = turn.session
        continue
      }
      const eventAt = turn.completedAtMs ?? turn.createdAtMs
      if (turn.classification === 'progress') {
        tracker.record(turn.session, { kind: 'progress', atMs: eventAt })
      } else {
        tracker.record(turn.session, { ...turn.classification, atMs: eventAt })
      }
      lastSession = turn.session
    }
    return {
      longest: tracker.longest(),
      activeNoProgressTurns: tracker.activeNoProgressTurns(),
    }
  }

  shouldInterruptStalledProbe(limit = DEFAULT_STALLED_PROBE_TURN_LIMIT): boolean {
    if (this.observation.getEditOrWriteCount() > 0) return false
    return this.evaluate().activeNoProgressTurns >= limit
  }

  longest(): RepeatedProbe | null {
    return this.evaluate().longest
  }

  snapshot(): TurnObservation {
    return this.observation.snapshot(this.longest())
  }
}
