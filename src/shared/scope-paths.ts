import { err, makeError, ok, type Result } from '../contracts/errors.js'

/** 判断单个 scope 路径是否为相对规范路径（允许 `*` 通配全仓，拒绝 `.`、`..` 与绝对路径）。 */
export function isRelativeScopePath(value: string): boolean {
  if (value.trim() !== value || value === '' || value.includes('\0') || value.includes('\\'))
    return false
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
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
