import { err, makeError, ok, type Result } from '../contracts/errors.js'

/** 判断单个 scope 路径是否为相对规范路径（允许 `*` 通配全仓，拒绝 `.`、`..` 与绝对路径）。 */
export function isRelativeScopePath(value: string): boolean {
  if (value.trim() !== value || value === '' || value.includes('\0') || value.includes('\\'))
    return false
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

const CLEAN_PATH_SEGMENT_RE = /^(?:[A-Za-z0-9._@+-]|\[[A-Za-z0-9._-]+\])+$/

/**
 * 严格校验候选仓库路径是否为纯净路径（#721-34）：
 * 兼容 `*`、Next.js 动态路由 `[id]`/`[...slug]` 与 `@scope`，
 * 严禁包含空白、冒号 `:line`、引号、反引号、括号、控制字符或任何中日韩散文字符。
 */
export function isCleanRepoPathCandidate(value: string): boolean {
  if (value === '*') return true
  if (!isRelativeScopePath(value)) return false
  const parts = value.split('/')
  return parts.every((seg) => CLEAN_PATH_SEGMENT_RE.test(seg))
}

/** 剥除路径尾部附带的行号/列号后缀（如 `src/a.ts:42`、`src/a.ts:10-25`、`src/a.ts#L12-L30`）。 */
export function stripRepoPathLineRef(value: string): string {
  return value
    .trim()
    .replace(/(?::L?\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?|\(L?\d+(?:-\d+)?\))$/i, '')
}

export function stripScopePathTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '')
}

/** 校验并去重 1..50 项 scope 路径，去除尾部斜杠。 */
export function normalizedScopePaths(paths: readonly string[]): Result<readonly string[]> {
  if (paths.length === 0 || paths.length > 50)
    return err(makeError('SCHEMA_VIOLATION', 'scope_paths 必须为 1..50 项'))
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const normalized = stripScopePathTrailingSlashes(raw)
    if (!isRelativeScopePath(normalized))
      return err(makeError('SCHEMA_VIOLATION', `非法 scope path：${raw}`))
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return ok(out)
}
