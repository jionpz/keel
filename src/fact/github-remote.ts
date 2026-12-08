/**
 * GitHub remote URL / host 解析 —— 唯一事实源。
 *
 * 为什么单独成模块：`github-auth.ts`(git 传输认证)与 `github-provider.ts`(REST)
 * 都要解析 host，但 provider 又从 auth 引入 `readTokenFromEnv`。
 * 若 parse 留在 provider、auth 反向 import provider，就构成循环依赖
 * (`no-circular` 会红)。把纯 URL 解析下沉到这里，两边都只依赖它。
 *
 * 本文件只做字符串解析，不发请求、不读凭据。
 */

import { err, makeError, ok, type Result } from '../contracts/errors.js'

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/
const REPO_RE = /^[A-Za-z0-9._-]+$/
const GHE_CLOUD_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/

/** 从 host 或 authority（如 `ghe.corp.example:8443`）剥离端口并统一小写。 */
export function normalizeHostName(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') return ''
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    return close > 1 ? trimmed.slice(1, close) : trimmed
  }
  const colon = trimmed.indexOf(':')
  return (colon === -1 ? trimmed : trimmed.slice(0, colon)).replace(/\.+$/, '')
}

/** 从 host / authority 提取权威键（保留显式端口，统一小写）。 */
export function normalizeAuthority(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '')
}

/** 是否为 GitHub Enterprise Cloud 数据驻留域名（`<subdomain>.ghe.com`）。 */
export function isGheCloudHost(host: string): boolean {
  const h = normalizeHostName(host)
  return GHE_CLOUD_HOST_RE.test(h)
}

function normalizeEnterpriseHostEntry(entry: string): { host: string; authority: string } | null {
  const trimmed = entry.trim().replace(/\/+$/, '')
  if (trimmed === '') return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
      const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
      const authority = parsed.host.toLowerCase().replace(/\.+$/, '')
      return host === '' ? null : { host, authority }
    } catch {
      return null
    }
  }
  const clean = trimmed.split('/')[0] ?? ''
  const host = normalizeHostName(clean)
  const authority = normalizeAuthority(clean)
  return host === '' || /\s/.test(authority) ? null : { host, authority }
}

/**
 * 解析由 Owner 显式配置的自定义 GHES host 白名单（`KEEL_GITHUB_ENTERPRISE_HOSTS`）。
 * 支持逗号或空白分隔；每一项可写 hostname、host:port 或 http(s)://host[:port]。
 */
export function parseConfiguredEnterpriseHosts(
  raw: string | undefined = process.env.KEEL_GITHUB_ENTERPRISE_HOSTS,
): ReadonlySet<string> {
  const result = new Set<string>()
  if (raw === undefined || raw.trim() === '') return result
  for (const part of raw.split(/[\s,]+/)) {
    const normalized = normalizeEnterpriseHostEntry(part)
    if (normalized === null) continue
    result.add(normalized.host)
    result.add(normalized.authority)
  }
  return result
}

function resolveConfiguredSet(configured?: ReadonlySet<string> | string): ReadonlySet<string> {
  if (configured === undefined) return parseConfiguredEnterpriseHosts()
  if (typeof configured === 'string') return parseConfiguredEnterpriseHosts(configured)
  return configured
}

/**
 * 接受 `github.com`、`<org>.ghe.com`（GHE Cloud 数据驻留域名）、常见 `github.*` GHES 域名，
 * 以及通过 `KEEL_GITHUB_ENTERPRISE_HOSTS` 显式注册的可信 GHES 自定义域名。
 * 刻意不接受未注册的任意 host（如 `gitlab.com` 或未配置的 `ghe.corp.example`）。
 */
export function isGitHubHost(host: string, configured?: ReadonlySet<string> | string): boolean {
  const authority = normalizeAuthority(host)
  const h = normalizeHostName(host)
  if (h === '') return false
  if (h === 'github.com' || isGheCloudHost(h)) return true
  if (h.startsWith('github.') && !h.startsWith('github.com.')) return true
  const extra = resolveConfiguredSet(configured)
  return extra.has(h) || extra.has(authority)
}

export interface ParsedRemote {
  readonly host: string
  /** 包含显式非默认端口（如 `ghe.corp.example:8443`）；默认与 host 相同 */
  readonly authority?: string
  readonly scheme?: 'https' | 'http'
  readonly port?: string
  /** 不含尾斜杠的 origin（如 `https://ghe.corp.example:8443`） */
  readonly origin?: string
  readonly owner: string
  readonly repo: string
  /** 归一化后的 remote，用于事件、repo 查找与 Git 远端身份校验 */
  readonly remoteUrl: string
}

export interface ParseRemoteOptions {
  readonly enterpriseHosts?: ReadonlySet<string> | string
}

/** 推导某 parsed remote 对应的 GitHub PR Web URL。 */
export function pullRequestUrlFor(parsed: ParsedRemote, prNumber: number): string {
  const origin = parsed.origin ?? `${parsed.scheme ?? 'https'}://${parsed.authority ?? parsed.host}`
  return `${origin}/${parsed.owner}/${parsed.repo}/pull/${prNumber}`
}

/**
 * 解析 remote URL —— owner/repo 与 host 的唯一事实源。
 *
 * 支持 https / http / ssh 与 SCP-like（git@host:owner/repo.git）。
 * 不接受 file:// 等本地路径：它们不是 GitHub remote。
 */
export function parseRemoteUrl(
  remoteUrl: string,
  opts: ParseRemoteOptions = {},
): Result<ParsedRemote> {
  const trimmed = remoteUrl.trim()
  let host: string
  let authority: string
  let scheme: 'https' | 'http' = 'https'
  let port: string | undefined
  let path: string

  // SCP-like 语法不会被 new URL() 正确解析，先单独处理
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed)
  if (scp !== null) {
    host = scp[1] as string
    authority = normalizeAuthority(host)
    path = scp[2] as string
  } else {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      return err(makeError('WORKSPACE_ERROR', `无法解析 remote URL:${remoteUrl}`))
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'ssh:') {
      return err(makeError('WORKSPACE_ERROR', `不支持的 remote 协议:${url.protocol}`))
    }
    host = url.hostname
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      scheme = url.protocol === 'http:' ? 'http' : 'https'
      authority = url.host.toLowerCase()
      if (url.port !== '') port = url.port
    } else {
      // ssh:// 的端口是 SSH 端口（如 2222），不应作为 HTTPS Web/REST authority 端口
      authority = host.toLowerCase()
    }
    path = url.pathname
  }

  if (!isGitHubHost(authority, opts.enterpriseHosts)) {
    return err(makeError('WORKSPACE_ERROR', `不是 GitHub host:${host}(${remoteUrl})`))
  }

  const normalized = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
  const parts = normalized.split('/')
  if (parts.length !== 2) {
    return err(makeError('WORKSPACE_ERROR', `无法从 remote URL 解析 owner/repo:${remoteUrl}`))
  }
  const owner = parts[0] as string
  const repo = parts[1] as string
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    return err(makeError('WORKSPACE_ERROR', `owner/repo 非法:${owner}/${repo}`))
  }

  const normalizedHost = normalizeHostName(host)
  const origin = `${scheme}://${authority}`
  return ok({
    host: normalizedHost,
    authority,
    scheme,
    ...(port === undefined ? {} : { port }),
    origin,
    owner,
    repo,
    remoteUrl: `${origin}/${owner}/${repo}.git`,
  })
}
