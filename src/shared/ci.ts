export interface CiFailureEvidence {
  readonly key: string
  readonly checks: readonly {
    readonly name: string
    readonly conclusion: string
    readonly summary?: string
  }[]
  readonly jobs: readonly { readonly name: string; readonly failedSteps: readonly string[] }[]
  readonly url?: string
}

export const EMPTY_DEVELOP_DIFF = 'develop 声称 implemented，但工作区在 git 上没有任何改动'

/**
 * 清洗远端 CI 失败摘要/日志摘录：去除 NUL 字符，脱敏显式凭据与常见 token/口令模式，
 * 并按最大长度截断（超长时保留首尾上下文）。
 */
export function sanitizeCiDiagnosticText(
  text: string,
  secrets: readonly string[] = [],
  maxLength = 2000,
): string {
  let clean = text.split('\0').join('')
  for (const secret of secrets) {
    if (secret === '') continue
    clean = clean.split(secret).join('***')
  }
  clean = clean
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/(https?:\/\/[^/\s:@]+):([^/\s@]+)@/gi, '$1:***@')
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|AUTH_KEY))\s*([=:])\s*['"]?([^\s'",;]{6,})['"]?/gi,
      '$1$2***',
    )
    .replace(/\r\n/g, '\n')
    .trim()
  if (maxLength <= 0 || clean.length <= maxLength) return clean
  const separator = '\n...\n'
  if (maxLength <= separator.length) return clean.slice(0, maxLength)
  const head = Math.ceil((maxLength - separator.length) / 2)
  const tail = maxLength - separator.length - head
  return `${clean.slice(0, head)}${separator}${clean.slice(clean.length - tail)}`
}
