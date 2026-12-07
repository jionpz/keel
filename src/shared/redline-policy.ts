/** 仓库自动合并红线策略与确定性判定（ADR-0018）；纯函数无副作用。 */
import { err, makeError, ok, type Result } from '../contracts/errors.js'

export type MergeMethod = 'squash' | 'merge' | 'rebase'
export type AutonomyPreset = 'conservative' | 'high_autonomy'

export const AUTONOMY_PRESETS: readonly AutonomyPreset[] = ['conservative', 'high_autonomy']
export const DEFAULT_AUTONOMY_PRESET: AutonomyPreset = 'conservative'
/** 高自治预设下从静态阻断转为加强评审（elevated_review）的敏感代码路径。 */
export const HIGH_AUTONOMY_SENSITIVE_CODE_PATHS: readonly string[] = [
  '.github/workflows/**',
  'migrations/**',
  'docs/schemas/**',
]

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
export type ElevatedReviewMode = 'off' | 'on'
export const ELEVATED_REVIEW_MODES: readonly ElevatedReviewMode[] = ['off', 'on']
export const DEFAULT_ELEVATED_REVIEW_MODE: ElevatedReviewMode = 'off'
export const DEFAULT_ELEVATED_REVIEW_PASSES = 1
export const MIN_ELEVATED_REVIEW_PASSES = 1
export const MAX_ELEVATED_REVIEW_PASSES = 5
export const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export interface RepoRedlinePolicy {
  readonly mergeMethod: MergeMethod
  readonly deleteBranchOnMerge: boolean
  /** null 表示采用系统默认受保护路径；[] 表示显式清空路径红线。 */
  readonly protectedPaths: readonly string[] | null
  /** 0 表示不限制自动合并文件数。 */
  readonly maxAutoMergeFiles: number
}

export interface RepoElevatedReviewPolicy {
  readonly mode: ElevatedReviewMode
  readonly paths: readonly string[] | null
  readonly profile: string | null
  readonly passes: number
}

export type RedlineEvaluation =
  | { readonly triggered: false; readonly fileCount: number }
  | {
      readonly triggered: true
      readonly reasons: readonly string[]
      readonly matchedFiles: readonly string[]
      readonly fileCount: number
    }

export type MergeGovernanceEvaluation =
  | {
      readonly tier: 'redline'
      readonly redline: Extract<RedlineEvaluation, { readonly triggered: true }>
      readonly fileCount: number
    }
  | {
      readonly tier: 'elevated'
      readonly matchedFiles: readonly string[]
      readonly profile: string
      readonly passes: number
      readonly fileCount: number
    }
  | {
      readonly tier: 'normal'
      readonly fileCount: number
    }

/** 解析实际生效的受保护路径列表：仅 null/undefined 回退默认基线，[] 保留为空。 */
export function effectiveProtectedPaths(
  configured: readonly string[] | null | undefined,
): readonly string[] {
  return configured === null || configured === undefined ? DEFAULT_PROTECTED_PATHS : configured
}

export function parseAutonomyPreset(raw: unknown): Result<AutonomyPreset> {
  if (raw === 'conservative') return ok('conservative')
  if (raw === 'high_autonomy' || raw === 'high-autonomy') return ok('high_autonomy')
  return err(
    makeError(
      'SCHEMA_VIOLATION',
      '--autonomy-preset 只接受 conservative 或 high-autonomy / high_autonomy',
    ),
  )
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

export function validateElevatedReviewMode(raw: unknown): Result<ElevatedReviewMode> {
  if (raw === 'off' || raw === 'on') {
    return ok(raw)
  }
  return err(makeError('SCHEMA_VIOLATION', '--elevated-review 只接受 off / on'))
}

export function validateElevatedPaths(raw: readonly string[]): Result<readonly string[]> {
  if (raw.length > MAX_PROTECTED_PATH_PATTERNS) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `elevated_paths 最多允许 ${MAX_PROTECTED_PATH_PATTERNS} 条规则`,
      ),
    )
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const trimmed = item.trim()
    if (!isValidRelativePattern(trimmed)) {
      return err(makeError('SCHEMA_VIOLATION', `非法加审路径规则：${item}`))
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return ok(out)
}

export function validateElevatedReviewProfile(raw: unknown): Result<string> {
  if (typeof raw !== 'string') {
    return err(makeError('SCHEMA_VIOLATION', 'elevated_review_profile 必须是非空字符串'))
  }
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 128 || !PROFILE_NAME_PATTERN.test(trimmed)) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `elevated_review_profile=${raw} 非法：只接受 1..128 个字母、数字、点、下划线和短横线，且必须以字母或数字开头`,
      ),
    )
  }
  return ok(trimmed)
}

export function validateElevatedReviewPasses(raw: unknown): Result<number> {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < MIN_ELEVATED_REVIEW_PASSES ||
    raw > MAX_ELEVATED_REVIEW_PASSES
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `elevated_review_passes 必须是 ${MIN_ELEVATED_REVIEW_PASSES}..${MAX_ELEVATED_REVIEW_PASSES} 的整数`,
      ),
    )
  }
  return ok(raw)
}

export function validateElevatedReviewPolicy(
  policy: RepoElevatedReviewPolicy,
): Result<RepoElevatedReviewPolicy> {
  const mode = validateElevatedReviewMode(policy.mode)
  if (!mode.ok) return mode
  const passes = validateElevatedReviewPasses(policy.passes)
  if (!passes.ok) return passes

  let paths: readonly string[] | null = null
  if (policy.paths !== null) {
    const checkedPaths = validateElevatedPaths(policy.paths)
    if (!checkedPaths.ok) return checkedPaths
    paths = checkedPaths.value
  }

  let profile: string | null = null
  if (policy.profile !== null) {
    const checkedProfile = validateElevatedReviewProfile(policy.profile)
    if (!checkedProfile.ok) return checkedProfile
    profile = checkedProfile.value
  }

  if (mode.value === 'on') {
    if (paths === null || paths.length === 0) {
      return err(
        makeError('SCHEMA_VIOLATION', '开启 elevated_review=on 必须配置至少一条 elevated_paths'),
      )
    }
    if (profile === null) {
      return err(
        makeError('SCHEMA_VIOLATION', '开启 elevated_review=on 必须配置 elevated_review_profile'),
      )
    }
  }

  return ok({
    mode: mode.value,
    paths,
    profile,
    passes: passes.value,
  })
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

/**
 * 确定性三级治理判定（ADR-0019）：优先级 红线 > 加审 > 普通。
 * 加审关闭或未配置有效路径/profile 时按普通改动处理。
 */
export function evaluateMergeGovernance(input: {
  readonly changedFiles: readonly string[]
  readonly redline: {
    readonly protectedPaths: readonly string[] | null | undefined
    readonly maxAutoMergeFiles: number
  }
  readonly elevated: RepoElevatedReviewPolicy
}): MergeGovernanceEvaluation {
  const redline = evaluateRedline({
    changedFiles: input.changedFiles,
    protectedPaths: input.redline.protectedPaths,
    maxAutoMergeFiles: input.redline.maxAutoMergeFiles,
  })
  if (redline.triggered) {
    return {
      tier: 'redline',
      redline,
      fileCount: redline.fileCount,
    }
  }

  if (
    input.elevated.mode === 'on' &&
    input.elevated.paths !== null &&
    input.elevated.paths.length > 0 &&
    input.elevated.profile !== null
  ) {
    const uniqueFiles = [...new Set(input.changedFiles)]
    const matchedFiles = uniqueFiles.filter((file) =>
      input.elevated.paths?.some((pattern) => matchesProtectedPath(file, pattern)),
    )
    if (matchedFiles.length > 0) {
      return {
        tier: 'elevated',
        matchedFiles,
        profile: input.elevated.profile,
        passes: input.elevated.passes,
        fileCount: uniqueFiles.length,
      }
    }
  }

  return {
    tier: 'normal',
    fileCount: redline.fileCount,
  }
}
