import type {
  RepeatedProbe,
  TurnCommandCategory,
  TurnObservation,
  TurnReadRange,
} from '../../contracts/harness-adapter.js'
import { sha256Text } from '../../shared/canonical-json.js'

const MAX_RECORDED_READ_FILES = 64
const MAX_ASSISTANT_TEXT_CHARS = 600
export const DEFAULT_STALLED_PROBE_TURN_LIMIT = 12

const WORKSPACE_QUERY_RE = [
  /^pwd(?:\s+-[LP])?$/,
  /^ls(?:\s+-[al1FChR]+)*(?:\s+(?:\.|\.\/))?$/,
  /^git\s+status(?:\s+(?:-[bsu]+|--short|--branch|--no-ahead-behind|--porcelain(?:=v[12])?|--untracked-files(?:=(?:no|normal|all))?))*$/,
  /^git\s+rev-parse(?:\s+(?:--show-toplevel|--show-prefix|--show-cdup|--is-inside-work-tree|--git-dir|--git-common-dir|--verify|--short|--abbrev-ref))*?(?:\s+HEAD)?$/,
  /^git\s+branch(?:\s+(?:--show-current|-[avr]+|--all|--remotes))*$/,
  /^git\s+symbolic-ref(?:\s+--short)?\s+HEAD$/,
  /^git\s+log\s+(?:-1|-n\s*1)(?:\s+--oneline)?(?:\s+HEAD)?$/,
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

function stripTrailingRedirections(segment: string): string {
  let out = segment.trim()
  for (;;) {
    const next = out.replace(/\s+(?:\d*>&\d+|\d*>\s*\/dev\/null|&>\s*\/dev\/null)$/i, '').trim()
    if (next === out) break
    out = next
  }
  return out
}

/** 拆解并归一化复合 shell 命令段（忽略空段、尾部重定向与 `|| true`）。 */
function splitNormalizedShellSegments(command: string): string[] {
  const rawSegments = command
    .trim()
    .split(/&&|\|\||;|\n/)
    .map((part) => stripTrailingRedirections(part))
    .filter((part) => part !== '' && part !== 'true' && part !== ':')
  return rawSegments
}

/** 判断一条 shell 命令是否仅由工作区/Git 只读方向探测构成（不依赖命令段顺序）。 */
export function isWorkspaceQueryCommand(command: string): boolean {
  const segments = splitNormalizedShellSegments(command)
  return (
    segments.length > 0 && segments.every((part) => WORKSPACE_QUERY_RE.some((re) => re.test(part)))
  )
}

function unquoteShellArg(token: string): string {
  if (
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2) ||
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2)
  ) {
    return token.slice(1, -1)
  }
  return token
}

/** 从简单只读 shell 文件查看命令中提取脱敏文件路径与范围（如 `sed -n '1,80p' src/a.ts`、`cat file`）。 */
export function extractShellReadTarget(
  command: string,
  workspacePath?: string,
): TurnReadRange | null {
  const trimmed = command.trim()
  if (trimmed === '' || /[|><`]|\$\(/.test(trimmed)) return null
  const segments = splitNormalizedShellSegments(trimmed)
  if (segments.length !== 1) return null
  const single = segments[0]
  if (single === undefined) return null

  // sed -n '<range>p' <file>
  const sedMatch = /^sed\s+-n\s+(['"]?[^'"\s]+['"]?)\s+(['"]?[^'"\s]+['"]?)$/.exec(single)
  if (sedMatch !== null) {
    const rawRange = unquoteShellArg(sedMatch[1] ?? '')
    const rawPath = unquoteShellArg(sedMatch[2] ?? '')
    const path = normalizeTurnReadPath(rawPath, workspacePath)
    if (path !== '' && !path.startsWith('-') && !path.startsWith('/dev/')) {
      return { path, range: `sed:${rawRange}` }
    }
  }

  // cat / head / tail（可选简短标志后跟单文件路径）
  const tokens = single.match(/'[^']*'|"[^"]*"|\S+/g)
  if (tokens === null || tokens.length < 2) return null
  const cmd = unquoteShellArg(tokens[0] ?? '')
  if (!['cat', 'head', 'tail', 'bat', 'nl'].includes(cmd)) return null
  let lineFlag: string | undefined
  const paths: string[] = []
  let skipNext = false
  for (let i = 1; i < tokens.length; i++) {
    if (skipNext) {
      skipNext = false
      continue
    }
    const tok = unquoteShellArg(tokens[i] ?? '')
    if (tok === '-n' || tok === '-c') {
      const next = unquoteShellArg(tokens[i + 1] ?? '')
      if (next !== '') lineFlag = `${cmd}:${tok}=${next}`
      skipNext = true
      continue
    }
    if (tok.startsWith('-')) {
      if (/^-\d+$/.test(tok)) lineFlag = `${cmd}:${tok}`
      continue
    }
    paths.push(tok)
  }
  if (paths.length !== 1) return null
  const clean = normalizeTurnReadPath(paths[0] ?? '', workspacePath)
  if (clean === '' || clean.startsWith('/dev/')) return null
  return lineFlag === undefined ? { path: clean } : { path: clean, range: lineFlag }
}

/** 把 shell 命令归类为结构化命令类别，避免向交接事实写入整段原始命令或敏感参数。 */
export function classifyCommandCategory(command: string): TurnCommandCategory {
  const trimmed = command.trim()
  if (trimmed === '') return 'other'
  if (isWorkspaceQueryCommand(trimmed)) {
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
  const normalized = rawPath.replaceAll('\\', '/').trim().replace(/^\.\//, '')
  if (normalized === '') return ''
  if (workspacePath !== undefined && workspacePath !== '') {
    const base = workspacePath.replaceAll('\\', '/').replace(/\/+$/, '')
    if (normalized === base) return '.'
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length + 1).replace(/^\.\//, '')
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

export type ProbeTurnClassification =
  | { readonly kind: 'workspace_query'; readonly atMs: number }
  | { readonly kind: 'read_or_search'; readonly signature: string; readonly atMs: number }
  | { readonly kind: 'progress'; readonly atMs: number }

interface ProbeStreakState {
  turns: number
  workspaceQueries: number
  sameReads: number
  anchorSignature: string | null
  firstAtMs: number
  lastAtMs: number
}

function toRepeatedProbe(streak: ProbeStreakState): RepeatedProbe {
  const elapsed = Math.max(0, Math.round(streak.lastAtMs - streak.firstAtMs))
  return {
    kind: streak.workspaceQueries >= streak.sameReads ? 'workspace_query' : 'same_read_range',
    turns: streak.turns,
    ...(elapsed > 0 ? { elapsed_ms: elapsed } : {}),
  }
}

/**
 * 跨适配器复用的无进展只读探测追踪器（#447）：
 * - 区分：连续重复/换序工作区查询或交替重读同一范围（累计无进展）、持续读取不同新文件（每次新读重置无进展计数）、
 *   以及编辑/验证测试行为（立即重置）；
 * - 同时维护当前在途连续无进展轮次，供流式适配器提前识别并中断空转。
 */
export class ConsecutiveProbeTracker {
  private readonly seenSignaturesBySession = new Map<string, Set<string>>()
  private readonly activeBySession = new Map<string, ProbeStreakState | null>()
  private best: RepeatedProbe | null = null
  private currentTurns = 0

  record(session: string, item: ProbeTurnClassification | null): void {
    if (item === null) {
      this.activeBySession.set(session, null)
      this.currentTurns = 0
      return
    }
    if (item.kind === 'progress') {
      this.activeBySession.set(session, null)
      this.currentTurns = 0
      return
    }

    const active = this.activeBySession.get(session) ?? null
    if (item.kind === 'workspace_query') {
      // 若此前仅为首次未重复的单文件锚点，不应把 1 次新文件读取误算为无进展；重新以工作区查询起算
      const next: ProbeStreakState =
        active !== null && (active.anchorSignature === null || active.turns >= 2)
          ? {
              turns: active.turns + 1,
              workspaceQueries: active.workspaceQueries + 1,
              sameReads: active.sameReads,
              anchorSignature: null,
              firstAtMs: active.firstAtMs,
              lastAtMs: item.atMs,
            }
          : {
              turns: 1,
              workspaceQueries: 1,
              sameReads: 0,
              anchorSignature: null,
              firstAtMs: item.atMs,
              lastAtMs: item.atMs,
            }
      this.activeBySession.set(session, next)
      this.currentTurns = next.turns
      this.updateBest(next)
      return
    }

    let seen = this.seenSignaturesBySession.get(session)
    if (seen === undefined) {
      seen = new Set<string>()
      this.seenSignaturesBySession.set(session, seen)
    }
    const alreadySeen = seen.has(item.signature)
    if (!alreadySeen) {
      seen.add(item.signature)
      // 首次读取新文件/范围：打破之前的无进展连续段，并设立 1 轮单读锚点（后续紧跟同一读取才算连续同范围读）
      const anchor: ProbeStreakState = {
        turns: 1,
        workspaceQueries: 0,
        sameReads: 1,
        anchorSignature: item.signature,
        firstAtMs: item.atMs,
        lastAtMs: item.atMs,
      }
      this.activeBySession.set(session, anchor)
      this.currentTurns = 0
      return
    }

    // 已经读过同一范围/检索：若处于工作区探测或同读段内则累计；否则仅延续与自身相同的锚点
    if (
      active !== null &&
      (active.anchorSignature === null || active.anchorSignature === item.signature)
    ) {
      const next: ProbeStreakState = {
        turns: active.turns + 1,
        workspaceQueries: active.workspaceQueries,
        sameReads: active.sameReads + 1,
        anchorSignature: active.anchorSignature,
        firstAtMs: active.firstAtMs,
        lastAtMs: item.atMs,
      }
      this.activeBySession.set(session, next)
      this.currentTurns = next.turns
      this.updateBest(next)
      return
    }

    const fresh: ProbeStreakState = {
      turns: 1,
      workspaceQueries: 0,
      sameReads: 1,
      anchorSignature: item.signature,
      firstAtMs: item.atMs,
      lastAtMs: item.atMs,
    }
    this.activeBySession.set(session, fresh)
    this.currentTurns = 1
  }

  private updateBest(streak: ProbeStreakState): void {
    if (streak.turns >= 3 && streak.turns > (this.best?.turns ?? 0)) {
      this.best = toRepeatedProbe(streak)
    }
  }

  longest(): RepeatedProbe | null {
    return this.best
  }

  activeNoProgressTurns(): number {
    return this.currentTurns
  }
}

export function buildNormalizedReadSignature(
  kind: 'read' | 'grep' | 'glob',
  parts: readonly unknown[],
): string {
  return sha256Text(JSON.stringify([kind, ...parts]))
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

  getEditOrWriteCount(): number {
    return this.editOrWriteCount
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
