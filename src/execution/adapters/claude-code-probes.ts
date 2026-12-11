import type { RepeatedProbe, TurnObservation } from '../../contracts/harness-adapter.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { classifyCommandCategory, TurnObservationAccumulator } from './turn-observation.js'

const WORKSPACE_QUERIES = [
  /^pwd(?:\s+-[LP])?$/,
  /^ls(?:\s+-[al1]+)?$/,
  /^git\s+status(?:\s+(?:-[bsu]+|--short|--branch|--porcelain(?:=v[12])?|--untracked-files(?:=(?:no|normal|all))?))*$/,
  /^git\s+rev-parse\s+(?:--show-toplevel|--show-prefix|--is-inside-work-tree|--abbrev-ref\s+HEAD|HEAD)$/,
  /^git\s+branch\s+--show-current$/,
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function probeKey(block: Record<string, unknown>): string | null {
  const input = block.input
  if (!isRecord(input)) return null
  if (block.name === 'Read' && typeof input.file_path === 'string' && input.file_path !== '') {
    const { file_path, offset, limit, pages } = input
    if (offset !== undefined && typeof offset !== 'number') return null
    if (limit !== undefined && typeof limit !== 'number') return null
    if (pages !== undefined && typeof pages !== 'string') return null
    return sha256Text(JSON.stringify([file_path, offset, limit, pages]))
  }
  if (
    block.name !== 'Bash' ||
    typeof input.command !== 'string' ||
    input.run_in_background === true
  )
    return null
  const segments = input.command.trim().split(/&&|;|\n/)
  return segments.every((part) => WORKSPACE_QUERIES.some((re) => re.test(part.trim())))
    ? 'workspace'
    : null
}

interface ProbeTurn {
  session: string
  call: string
  key: string | null
  succeeded: boolean
}

export class ClaudeProbeHistory {
  private readonly turns = new Map<string | symbol, ProbeTurn>()
  private readonly calls = new Map<string, ProbeTurn>()
  private readonly observation = new TurnObservationAccumulator()

  constructor(private readonly workspacePath?: string) {}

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
      return
    }
    if (name !== '') {
      this.observation.recordCommandCategory('other')
    }
  }

  observe(type: string, session: unknown, messageId: unknown, content: unknown): void {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!isRecord(block)) continue
      if (type === 'user' && block.type === 'tool_result') {
        const turn = this.calls.get(JSON.stringify([session, block.tool_use_id]))
        if (turn !== undefined) {
          if (block.is_error === false || block.is_error === undefined) turn.succeeded = true
          else turn.key = null
        }
      } else if (type === 'assistant' && block.type === 'text' && typeof block.text === 'string') {
        this.observation.recordAssistantText(block.text)
      } else if (type === 'assistant' && block.type === 'tool_use') {
        this.recordTurnObservation(block)
        const message =
          typeof messageId === 'string' && messageId !== ''
            ? JSON.stringify([session, messageId])
            : Symbol()
        const call = JSON.stringify([session, block.id])
        const existing = this.turns.get(message)
        if (existing !== undefined) {
          if (existing.call !== call || existing.key !== probeKey(block)) existing.key = null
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
          key: known ? probeKey(block) : null,
          succeeded: false,
        }
        this.turns.set(message, turn)
        if (turn.key !== null) {
          const previous = this.calls.get(call)
          if (previous !== undefined) {
            previous.key = null
            turn.key = null
          }
          this.calls.set(call, turn)
        }
      }
    }
  }

  longest(): RepeatedProbe | null {
    let previous: ProbeTurn | undefined
    let length = 0
    let best: RepeatedProbe | null = null
    for (const turn of this.turns.values()) {
      if (turn.key === null || !turn.succeeded) {
        previous = undefined
        continue
      }
      length = previous?.key === turn.key && previous.session === turn.session ? length + 1 : 1
      previous = turn
      if (length >= 3 && length > (best?.turns ?? 0)) {
        best = {
          kind: turn.key === 'workspace' ? 'workspace_query' : 'same_read_range',
          turns: length,
        }
      }
    }
    return best
  }

  snapshot(): TurnObservation {
    return this.observation.snapshot(this.longest())
  }
}
