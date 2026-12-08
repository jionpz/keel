/**
 * 脱敏与凭据清理工具。
 *
 * 统一对 PostgreSQL DSN、GitHub Token、Bearer/Basic 凭据以及常见 Secret 进行脱敏，
 * 避免 CLI、Console、健康检查和错误日志泄露敏感信息。
 */

const INLINE_DSN_PATTERN = /postgres(?:ql)?:\/\/[^\s"'`<>)}\]]+/gi
const HTTP_USERINFO_PATTERN = /(https?:\/\/)([^\s/@"'`<>]+:[^\s/@"'`<>]+)@/gi
const HTTP_PASSWORD_ONLY_PATTERN = /(https?:\/\/[^/\s:@]+):([^\s/@"'`<>]+)@/gi
const AUTH_HEADER_PATTERN = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/-]+=*)/gi
const GITHUB_TOKEN_PATTERN = /\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,})\b/g
const GENERIC_API_KEY_PATTERN = /\b(sk-[A-Za-z0-9_-]{16,})\b/g
const LIBPQ_SECRET_PATTERN =
  /\b(password|sslpassword|PGPASSWORD)\s*=\s*(?:'[^']*'|"[^"]*"|[^\s;,\r\n]+)/gi
const QUERY_SECRET_KEY_PATTERN =
  /^(?:password|pass|pwd|secret|token|apikey|api_key|sslpassword|sslkey|sslcert)$/i

/**
 * 将单个数据库连接串脱敏，保留协议、脱敏占位、主机、端口与库名。
 * 例如 `postgres://user:secret@db.internal:5432/keel?sslpassword=abc` ->
 * `postgres://***@db.internal:5432/keel?sslpassword=***`。
 */
export function redactDatabaseUrl(dsn: string): string {
  const trimmed = dsn.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
    if (scheme !== 'postgres' && scheme !== 'postgresql') {
      return redactSecretsInText(trimmed)
    }
    const hostPort = parsed.host
    const path = parsed.pathname || ''
    const params = new URLSearchParams(parsed.search)
    for (const [key] of params.entries()) {
      if (QUERY_SECRET_KEY_PATTERN.test(key)) {
        params.set(key, '***')
      }
    }
    const query = params.toString()
    const authority = hostPort ? `***@${hostPort}` : '***'
    return `${scheme}://${authority}${path}${query ? `?${query}` : ''}`
  } catch {
    const schemeMatch = /^(postgres(?:ql)?):\/\/(.*)$/i.exec(trimmed)
    if (schemeMatch !== null) {
      const scheme =
        (schemeMatch[1] ?? 'postgres').toLowerCase() === 'postgresql' ? 'postgresql' : 'postgres'
      const rest = schemeMatch[2] ?? ''
      const lastAt = rest.lastIndexOf('@')
      if (lastAt >= 0) {
        const hostPart = rest.slice(lastAt + 1)
        if (hostPart !== '' && !/[\s"'`<>)}\]]/.test(hostPart)) {
          return `${scheme}://***@${redactSecretsInText(hostPart)}`
        }
      }
      return `${scheme}://***`
    }
    return redactSecretsInText(trimmed)
  }
}

export interface RedactTextOptions {
  readonly preserveHttpUser?: boolean
}

/**
 * 清理自由文本中的数据库连接串、URL userinfo、常见 Token、libpq 口令参数以及显式传入的 Secret。
 */
export function redactSecretsInText(
  raw: string,
  secrets: readonly string[] = [],
  options: RedactTextOptions = {},
): string {
  let result = raw
  for (const secret of secrets) {
    const trimmed = secret.trim()
    if (!trimmed) continue
    result = result.split(trimmed).join('***')
  }
  result = result
    .replace(INLINE_DSN_PATTERN, 'postgres://***')
    .replace(LIBPQ_SECRET_PATTERN, '$1=***')
    .replace(
      options.preserveHttpUser ? HTTP_PASSWORD_ONLY_PATTERN : HTTP_USERINFO_PATTERN,
      options.preserveHttpUser ? '$1:***@' : '$1***@',
    )
    .replace(AUTH_HEADER_PATTERN, '$1 ***')
    .replace(GITHUB_TOKEN_PATTERN, '***')
    .replace(GENERIC_API_KEY_PATTERN, '***')
  return result
}

/**
 * 将未知错误对象转换为安全、已脱敏的可展示错误消息。
 */
export function redactError(
  error: unknown,
  secrets: readonly string[] = [],
  maxLength?: number,
): string {
  const raw = error instanceof Error ? error.message : String(error)
  const sanitized = redactSecretsInText(raw, secrets)
  return maxLength !== undefined ? sanitized.slice(0, maxLength) : sanitized
}
