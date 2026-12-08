import { sliceUtf8Head, sliceUtf8Tail, utf8ByteLength } from './fault-capsule.js'
import { redactSecretsInText } from './redact.js'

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

/**
 * 清洗远端 CI 失败摘要/日志摘录：去除 NUL 字符，脱敏显式凭据与常见 token/口令/DSN 模式，
 * 并按最大长度截断（超长时保留首尾上下文）。
 */
export function sanitizeCiDiagnosticText(
  text: string,
  secrets: readonly string[] = [],
  maxLength = 2000,
): string {
  let clean = redactSecretsInText(text.split('\0').join(''), secrets, { preserveHttpUser: true })
  clean = clean
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|AUTH_KEY))\s*([=:])\s*['"]?([^\s'",;]{6,})['"]?/gi,
      '$1$2***',
    )
    .replace(/\r\n/g, '\n')
    .trim()
  if (maxLength <= 0 || utf8ByteLength(clean) <= maxLength) return clean
  const separator = '\n...\n'
  if (maxLength <= utf8ByteLength(separator)) return sliceUtf8Head(clean, maxLength)
  const head = Math.ceil((maxLength - utf8ByteLength(separator)) / 2)
  const tail = maxLength - utf8ByteLength(separator) - head
  return `${sliceUtf8Head(clean, head)}${separator}${sliceUtf8Tail(clean, tail)}`
}
