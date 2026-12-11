import type {
  RepeatedProbe,
  TurnCommandCategory,
  TurnObservation,
  TurnReadRange,
} from '../../contracts/harness-adapter.js'

const MAX_RECORDED_READ_FILES = 64
const MAX_ASSISTANT_TEXT_CHARS = 600

const WORKSPACE_QUERY_RE = [
  /^pwd(?:\s+-[LP])?$/,
  /^ls(?:\s+-[al1]+)?$/,
  /^git\s+status(?:\s+(?:-[bsu]+|--short|--branch|--porcelain(?:=v[12])?|--untracked-files(?:=(?:no|normal|all))?))*$/,
  /^git\s+rev-parse\s+(?:--show-toplevel|--show-prefix|--is-inside-work-tree|--abbrev-ref\s+HEAD|HEAD)$/,
  /^git\s+branch\s+--show-current$/,
]

const TEST_CMD_RE =
  /(?:^|\s)(?:vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|pnpm\s+(?:run\s+)?(?:test|check)|npm\s+test|yarn\s+test)(?:\s|$)/i
const BUILD_CMD_RE =
  /(?:^|\s)(?:tsc|vite\s+build|webpack|esbuild|rollup|cargo\s+build|go\s+build|pnpm\s+(?:run\s+)?(?:build|typecheck|lint)|npm\s+run\s+(?:build|typecheck|lint))(?:\s|$)/i
const INSTALL_CMD_RE =
  /(?:^|\s)(?:pnpm\s+(?:install|i|add)|npm\s+(?:install|ci|i)|yarn\s+(?:install|add)|pip\s+install|uv\s+sync|bundle\s+install)(?:\s|$)/i
const SEARCH_CMD_RE = /(?:^|\s)(?:rg|grep|egrep|fgrep|git\s+grep|find|fd|ag|ls|tree)(?:\s|$)/
const READ_CMD_RE = /(?:^|\s)(?:cat|head|tail|sed|awk|bat|less|wc)(?:\s|$)/
const GIT_CMD_RE = /^git\s+/

/** 把 shell 命令归类为结构化命令类别，避免向交接事实写入整段原始命令或敏感参数。 */
export function classifyCommandCategory(command: string): TurnCommandCategory {
  const trimmed = command.trim()
  if (trimmed === '') return 'other'
  const segments = trimmed
    .split(/&&|\|\||;|\n/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
  if (
    segments.length > 0 &&
    segments.every((part) => WORKSPACE_QUERY_RE.some((re) => re.test(part)))
  ) {
    return 'workspace_query'
  }
  if (TEST_CMD_RE.test(trimmed)) return 'test'
  if (BUILD_CMD_RE.test(trimmed)) return 'build'
  if (INSTALL_CMD_RE.test(trimmed)) return 'install'
  if (SEARCH_CMD_RE.test(trimmed)) return 'search'
  if (READ_CMD_RE.test(trimmed)) return 'read'
  if (GIT_CMD_RE.test(trimmed)) return 'git'
  return 'other'
}

/** 剥离可能带有的绝对工作区前缀，统一转为紧凑可读的相对路径标记。 */
export function normalizeTurnReadPath(rawPath: string, workspacePath?: string): string {
  const normalized = rawPath.replaceAll('\\', '/').trim()
  if (normalized === '') return ''
  if (workspacePath !== undefined && workspacePath !== '') {
    const base = workspacePath.replaceAll('\\', '/').replace(/\/+$/, '')
    if (normalized === base) return '.'
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length + 1)
    }
  }
  return normalized
}

export function trimLastAssistantText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.length <= MAX_ASSISTANT_TEXT_CHARS) return trimmed
  return trimmed.slice(trimmed.length - MAX_ASSISTANT_TEXT_CHARS)
}

export class TurnObservationAccumulator {
  private readonly readFiles = new Map<string, TurnReadRange>()
  private readonly commandCategories: TurnCommandCategory[] = []
  private toolCallCount = 0
  private editOrWriteCount = 0
  private lastAssistantText: string | null = null

  recordRead(path: string, range?: string, workspacePath?: string): void {
    const cleanPath = normalizeTurnReadPath(path, workspacePath)
    if (cleanPath === '') return
    const key = `${cleanPath}\0${range ?? ''}`
    if (this.readFiles.has(key) || this.readFiles.size >= MAX_RECORDED_READ_FILES) return
    this.readFiles.set(key, {
      path: cleanPath,
      ...(range === undefined || range === '' ? {} : { range }),
    })
  }

  recordCommandCategory(category: TurnCommandCategory): void {
    if (!this.commandCategories.includes(category)) {
      this.commandCategories.push(category)
    }
  }

  recordToolCall(isEditOrWrite = false): void {
    this.toolCallCount += 1
    if (isEditOrWrite) this.editOrWriteCount += 1
  }

  recordAssistantText(text: string): void {
    const trimmed = trimLastAssistantText(text)
    if (trimmed !== null) {
      this.lastAssistantText = trimmed
    }
  }

  snapshot(repeatedProbe: RepeatedProbe | null): TurnObservation {
    return {
      read_files: [...this.readFiles.values()],
      command_categories: [...this.commandCategories],
      tool_call_count: this.toolCallCount,
      edit_or_write_count: this.editOrWriteCount,
      last_assistant_text: this.lastAssistantText,
      repeated_probe: repeatedProbe,
    }
  }
}
