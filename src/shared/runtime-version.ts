/**
 * 运行时版本与不可变制品身份共享读取器（#375 / #391 / #388）。
 *
 * 从安装根目录读取 `package.json`、`SOURCE_COMMIT`、`VERSION` 与 `RELEASE_MANIFEST.json`，
 * 验证安装目录内容哈希并缓存结果（支持显式 `bypassCache` 供升级后重检），
 * 防止版本号伪造或篡改制品绕过认证与恢复门禁。
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyInstalledReleaseManifest } from './release-manifest.js'

const FALLBACK_RUNTIME_VERSION = '0.11.6'
const SHA40_RE = /^[a-f0-9]{40}$/

export type RuntimeManifestStatus = 'verified' | 'dev_source' | 'tampered' | 'missing'

export interface RuntimeIdentity {
  readonly version: string
  readonly tag: string | null
  readonly sourceCommit: string | null
  readonly sourceRepo: string | null
  readonly runtimeDigest: string | null
  readonly manifestStatus: RuntimeManifestStatus
  readonly releaseRoot: string
  readonly includedMergeShas: readonly string[]
  readonly manifestError?: string
}

let cachedVersion: string | null = null
const cachedIdentityByRoot = new Map<string, RuntimeIdentity>()

function defaultPackageRoot(): string {
  try {
    return resolve(fileURLToPath(new URL('../..', import.meta.url)))
  } catch {
    return process.cwd()
  }
}

export function resetRuntimeIdentityCacheForTests(): void {
  cachedVersion = null
  cachedIdentityByRoot.clear()
}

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

export function readRuntimeIdentity(
  options: {
    readonly rootDir?: string
    readonly bypassCache?: boolean
    readonly runtimeDigestOverride?: string | null
  } = {},
): RuntimeIdentity {
  const rootDir = resolve(options.rootDir ?? defaultPackageRoot())
  if (
    options.bypassCache !== true &&
    options.runtimeDigestOverride === undefined &&
    cachedIdentityByRoot.has(rootDir)
  ) {
    const existing = cachedIdentityByRoot.get(rootDir)
    if (existing !== undefined) return existing
  }

  let pkgVersion: string | null = null
  const pkgPath = resolve(rootDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        pkgVersion = parsed.version.trim()
      }
    } catch {
      pkgVersion = null
    }
  }

  const versionFilePath = resolve(rootDir, 'VERSION')
  const tagFromFile = existsSync(versionFilePath)
    ? readFileSync(versionFilePath, 'utf8').trim() || null
    : null

  const commitFilePath = resolve(rootDir, 'SOURCE_COMMIT')
  const rawCommit = existsSync(commitFilePath)
    ? readFileSync(commitFilePath, 'utf8').trim().toLowerCase()
    : ''
  const commitFromFile = SHA40_RE.test(rawCommit) ? rawCommit : null

  const verified = verifyInstalledReleaseManifest(rootDir)
  let identity: RuntimeIdentity

  if (verified.status === 'verified') {
    const m = verified.manifest
    identity = {
      version: m.package_version,
      tag: m.tag,
      sourceCommit: m.source_commit,
      sourceRepo: m.source_repo,
      runtimeDigest: m.runtime_digest,
      manifestStatus: 'verified',
      releaseRoot: rootDir,
      includedMergeShas: m.included_merge_shas,
    }
  } else if (verified.status === 'tampered') {
    // 存在清单但完整性校验失败：fail-closed，清空 runtimeDigest 与 sourceCommit
    identity = {
      version: pkgVersion ?? FALLBACK_RUNTIME_VERSION,
      tag: tagFromFile,
      sourceCommit: null,
      sourceRepo: null,
      runtimeDigest: null,
      manifestStatus: 'tampered',
      releaseRoot: rootDir,
      includedMergeShas: [],
      manifestError: verified.reason,
    }
  } else {
    const effectiveDigest =
      options.runtimeDigestOverride !== undefined ? options.runtimeDigestOverride : null
    identity = {
      version: pkgVersion ?? FALLBACK_RUNTIME_VERSION,
      tag: tagFromFile,
      sourceCommit: commitFromFile,
      sourceRepo: null,
      runtimeDigest: effectiveDigest,
      manifestStatus: pkgVersion !== null ? 'dev_source' : 'missing',
      releaseRoot: rootDir,
      includedMergeShas: [],
    }
  }

  if (options.runtimeDigestOverride === undefined) {
    cachedIdentityByRoot.set(rootDir, identity)
  }
  return identity
}
