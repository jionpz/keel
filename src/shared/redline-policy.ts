/** 仓库自动合并红线策略与确定性判定（ADR-0018）；纯函数无副作用。 */
import { err, makeError, ok, type Result } from '../contracts/errors.js'

export type MergeMethod = 'squash' | 'merge' | 'rebase'

export const MERGE_METHODS: readonly MergeMethod[] = ['squash', 'merge', 'rebase']
export const DEFAULT_MERGE_METHOD: MergeMethod = 'squash'
export const DEFAULT_DELETE_BRANCH_ON_MERGE = true
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.github/workflows/**',
  'migrations/**',
  'docs/schemas/**',
]
export const DEFAULT_MAX_AUTO_MERGE_FILES = 30
export const MAX_PROTECTED_PATH_PATTERNS = 64
export const MAX_AUTO_MERGE_FILES_LIMIT = 1000

export interface RepoRedlinePolicy {
  readonly mergeMethod: MergeMethod
  readonly deleteBranchOnMerge: boolean
  /** null 表示采用系统默认受保护路径；[] 表示显式清空路径红线。 */
  readonly protectedPaths: readonly string[] | null
  /** 0 表示不限制自动合并文件数。 */
  readonly maxAutoMergeFiles: number
}

export type RedlineEvaluation =
  | { readonly triggered: false; readonly fileCount: number }
  | {
      readonly triggered: true
      readonly reasons: readonly string[]
      readonly matchedFiles: readonly string[]
      readonly fileCount: number
    }

/** 解析实际生效的受保护路径列表：仅 null/undefined 回退默认基线，[] 保留为空。 */
export function effectiveProtectedPaths(
  configured: readonly string[] | null | undefined,
): readonly string[] {
  return configured === null || configured === undefined ? DEFAULT_PROTECTED_PATHS : configured
}

export function validateMergeMethod(raw: unknown): Result<MergeMethod> {
  if (raw === 'squash' || raw === 'merge' || raw === 'rebase') {
    return ok(raw)
  }
  return err(makeError('SCHEMA_VIOLATION', '--merge-method 只接受 squash / merge / rebase'))
}

function isValidRelativePattern(pattern: string): boolean {
  if (
    pattern.trim() !== pattern ||
    pattern.length === 0 ||
    pattern.length > 256 ||
    pattern.includes('\0') ||
    pattern.includes('\r') ||
    pattern.includes('\n') ||
    pattern.includes('\\')
  ) {
    return false
  }
  if (pattern.startsWith('/') || /^[A-Za-z]:/.test(pattern)) return false
  return pattern
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

export function validateProtectedPaths(raw: readonly string[]): Result<readonly string[]> {
  if (raw.length > MAX_PROTECTED_PATH_PATTERNS) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `protected_paths 最多允许 ${MAX_PROTECTED_PATH_PATTERNS} 条规则`,
      ),
    )
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const trimmed = item.trim()
    if (!isValidRelativePattern(trimmed)) {
      return err(makeError('SCHEMA_VIOLATION', `非法受保护路径规则：${item}`))
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return ok(out)
}

export function validateMaxAutoMergeFiles(raw: unknown): Result<number> {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_AUTO_MERGE_FILES_LIMIT
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `max_auto_merge_files 必须是 0..${MAX_AUTO_MERGE_FILES_LIMIT} 的整数`,
      ),
    )
  }
  return ok(raw)
}

/** 单个路径段内的通配匹配（支持 * 与 ?），线性二维表避免正则回溯。 */
function matchSegment(patternSeg: string, pathSeg: string): boolean {
  const m = patternSeg.length
  const n = pathSeg.length
  let prev = new Array<boolean>(n + 1).fill(false)
  prev[0] = true

  for (let i = 1; i <= m; i++) {
    const curr = new Array<boolean>(n + 1).fill(false)
    const ch = patternSeg[i - 1]
    if (ch === '*') {
      curr[0] = prev[0] === true
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j] === true || curr[j - 1] === true
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (ch === '?' || ch === pathSeg[j - 1]) {
          curr[j] = prev[j - 1] === true
        }
      }
    }
    prev = curr
  }
  return prev[n] === true
}

/** 确定性 POSIX 相对路径 glob 匹配，支持跨目录 `**` 与段内 `*` / `?`。 */
export function matchesProtectedPath(filePath: string, pattern: string): boolean {
  if (!isValidRelativePattern(pattern)) return false
  const cleaned = filePath.startsWith('./') ? filePath.slice(2) : filePath
  if (
    cleaned.length === 0 ||
    cleaned.includes('\0') ||
    cleaned.includes('\\') ||
    cleaned.startsWith('/')
  ) {
    return false
  }
  const pathSegs = cleaned.split('/')
  if (pathSegs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false
  }
  const patSegs = pattern.split('/')
  const m = patSegs.length
  const n = pathSegs.length

  let prev = new Array<boolean>(n + 1).fill(false)
  prev[0] = true

  for (let i = 1; i <= m; i++) {
    const curr = new Array<boolean>(n + 1).fill(false)
    const pat = patSegs[i - 1] as string
    if (pat === '**') {
      curr[0] = prev[0] === true
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j] === true || curr[j - 1] === true
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] === true && matchSegment(pat, pathSegs[j - 1] as string)) {
          curr[j] = true
        }
      }
    }
    prev = curr
  }

  return prev[n] === true
}

export function evaluateRedline(input: {
  readonly changedFiles: readonly string[]
  readonly protectedPaths: readonly string[] | null | undefined
  readonly maxAutoMergeFiles: number
}): RedlineEvaluation {
  const uniqueFiles = [...new Set(input.changedFiles)]
  const fileCount = uniqueFiles.length
  const patterns = effectiveProtectedPaths(input.protectedPaths)
  const matchedFiles = uniqueFiles.filter((file) =>
    patterns.some((pattern) => matchesProtectedPath(file, pattern)),
  )

  const reasons: string[] = []
  if (matchedFiles.length > 0) {
    const preview = matchedFiles.slice(0, 5).join(', ')
    const suffix = matchedFiles.length > 5 ? ` 等 ${matchedFiles.length} 个文件` : ''
    reasons.push(`命中受保护路径（${preview}${suffix}）`)
  }
  if (input.maxAutoMergeFiles > 0 && fileCount > input.maxAutoMergeFiles) {
    reasons.push(`改动文件数 ${fileCount} 超过自动合并上限 ${input.maxAutoMergeFiles}`)
  }

  if (reasons.length === 0) {
    return { triggered: false, fileCount }
  }
  return {
    triggered: true,
    reasons,
    matchedFiles,
    fileCount,
  }
}
