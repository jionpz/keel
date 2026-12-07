/**
 * 运行时版本号共享读取器（#375）。
 *
 * 从根 package.json 读取并缓存当前运行时版本，供 CLI、`serve`、`console`
 * 及监督器闭环统一使用，避免各入口硬编码或漏传 `runtimeVersion`。
 */

import { readFileSync } from 'node:fs'

const FALLBACK_RUNTIME_VERSION = '0.8.0'

let cachedVersion: string | null = null

export function readRuntimeVersion(): string {
  if (cachedVersion !== null) return cachedVersion
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      cachedVersion = parsed.version.trim()
      return cachedVersion
    }
  } catch {
    // 兜底默认版本号，避免独立打包环境缺少 package.json 时崩溃
  }
  cachedVersion = FALLBACK_RUNTIME_VERSION
  return cachedVersion
}
