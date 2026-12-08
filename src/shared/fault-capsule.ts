import { redactSecretsInText } from './redact.js'

export const DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES = 16_384
const encoder = new TextEncoder()

export interface FaultCapsuleMeta {
  readonly total_bytes: number
  readonly head_bytes: number
  readonly tail_bytes: number
  readonly omitted_bytes: number
  readonly max_utf8_bytes: number
  readonly redacted: true
}

export interface FaultCapsule {
  readonly schema: 'keel-fault-capsule/v1'
  readonly stream?: string
  readonly head: string
  readonly tail: string
  readonly truncated: boolean
  readonly truncation_marker: string | null
  readonly meta: FaultCapsuleMeta
  readonly raw_log_ref: string | null
}

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function adjustHeadIndex(text: string, index: number): number {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  let safe = index
  if (isLowSurrogate(text.charCodeAt(safe))) {
    safe -= 1
  }
  if (safe > 0 && isHighSurrogate(text.charCodeAt(safe - 1))) {
    const pairEnd = safe + 1
    if (pairEnd > text.length || !isLowSurrogate(text.charCodeAt(safe))) {
      safe -= 1
    }
  }
  return Math.max(0, safe)
}

function adjustTailIndex(text: string, index: number): number {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  let safe = index
  if (isLowSurrogate(text.charCodeAt(safe))) {
    safe += 1
  }
  return Math.min(text.length, safe)
}

function fitsLimit(slice: string, maxUtf8Bytes: number, jsonEscaped: boolean): boolean {
  if (jsonEscaped) {
    return utf8ByteLength(JSON.stringify(slice)) - 2 <= maxUtf8Bytes
  }
  return utf8ByteLength(slice) <= maxUtf8Bytes
}

/** 按 UTF-8 字节上限安全截取前缀，不拆分 UTF-16 代理对。 */
export function sliceUtf8Head(text: string, maxUtf8Bytes: number): string {
  if (maxUtf8Bytes <= 0 || text === '') return ''
  if (utf8ByteLength(text) <= maxUtf8Bytes) return text
  let lo = 0
  let hi = text.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const safeMid = adjustHeadIndex(text, mid)
    const candidate = text.slice(0, safeMid)
    if (utf8ByteLength(candidate) <= maxUtf8Bytes) {
      best = candidate
      if (mid === hi) break
      lo = mid + 1
    } else {
      hi = Math.min(mid - 1, safeMid - 1)
    }
  }
  return best
}

/** 按 UTF-8 字节上限安全截取末尾，不拆分 UTF-16 代理对。 */
export function sliceUtf8Tail(text: string, maxUtf8Bytes: number): string {
  if (maxUtf8Bytes <= 0 || text === '') return ''
  if (utf8ByteLength(text) <= maxUtf8Bytes) return text
  let lo = 0
  let hi = text.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const safeMid = adjustTailIndex(text, mid)
    const candidate = text.slice(safeMid)
    if (utf8ByteLength(candidate) <= maxUtf8Bytes) {
      best = candidate
      hi = mid - 1
    } else {
      lo = Math.max(mid + 1, safeMid + 1)
    }
  }
  return best
}

/** 按 JSON 转义后的 UTF-8 字节上限截取首部或尾部，不拆分 UTF-16 代理对。 */
export function sliceJsonEscapedUtf8(
  text: string,
  maxUtf8Bytes: number,
  keep: 'head' | 'tail',
): string {
  if (maxUtf8Bytes <= 0 || text === '') return ''
  if (fitsLimit(text, maxUtf8Bytes, true)) return text
  if (keep === 'head') {
    let lo = 0
    let hi = text.length
    let best = ''
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const safeMid = adjustHeadIndex(text, mid)
      const candidate = text.slice(0, safeMid)
      if (fitsLimit(candidate, maxUtf8Bytes, true)) {
        best = candidate
        if (mid === hi) break
        lo = mid + 1
      } else {
        hi = Math.min(mid - 1, safeMid - 1)
      }
    }
    return best
  }
  let lo = 0
  let hi = text.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const safeMid = adjustTailIndex(text, mid)
    const candidate = text.slice(safeMid)
    if (fitsLimit(candidate, maxUtf8Bytes, true)) {
      best = candidate
      hi = mid - 1
    } else {
      lo = Math.max(mid + 1, safeMid + 1)
    }
  }
  return best
}

function finalizeCapsule(input: {
  readonly stream?: string
  readonly totalBytes: number
  readonly safeHeadSource: string
  readonly safeTailSource: string
  readonly truncatedAtCapture: boolean
  readonly maxUtf8Bytes: number
  readonly rawLogRef: string | null
}): FaultCapsule {
  const maxUtf8Bytes = Math.max(512, input.maxUtf8Bytes)
  const buildWith = (head: string, tail: string, truncated: boolean): FaultCapsule => {
    const headBytes = utf8ByteLength(head)
    const tailBytes = utf8ByteLength(tail)
    const omittedBytes = truncated ? Math.max(0, input.totalBytes - headBytes - tailBytes) : 0
    return {
      schema: 'keel-fault-capsule/v1',
      ...(input.stream === undefined ? {} : { stream: input.stream }),
      head,
      tail,
      truncated,
      truncation_marker: truncated ? `\n... [omitted ${omittedBytes} bytes] ...\n` : null,
      meta: {
        total_bytes: Math.max(input.totalBytes, headBytes + tailBytes),
        head_bytes: headBytes,
        tail_bytes: tailBytes,
        omitted_bytes: omittedBytes,
        max_utf8_bytes: maxUtf8Bytes,
        redacted: true,
      },
      raw_log_ref: input.rawLogRef,
    }
  }

  if (!input.truncatedAtCapture) {
    const candidate = buildWith(input.safeHeadSource, '', false)
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxUtf8Bytes) {
      return candidate
    }
  }

  // 预算迭代收敛：即使存在多字节字符与 JSON 转义膨胀，总序列化体积严格 <= maxUtf8Bytes
  const envelopeSample = buildWith('', '', true)
  const envelopeBytes = utf8ByteLength(JSON.stringify(envelopeSample)) + 64
  let contentBudget = Math.max(128, maxUtf8Bytes - envelopeBytes)

  for (let round = 0; round < 8; round += 1) {
    const headBudget = Math.floor(contentBudget * 0.4)
    const tailBudget = Math.max(64, contentBudget - headBudget)
    const head = sliceJsonEscapedUtf8(input.safeHeadSource, headBudget, 'head')
    const tail = sliceJsonEscapedUtf8(input.safeTailSource, tailBudget, 'tail')
    const capsule = buildWith(head, tail, true)
    const serializedBytes = utf8ByteLength(JSON.stringify(capsule))
    if (serializedBytes <= maxUtf8Bytes) {
      return capsule
    }
    const overflow = serializedBytes - maxUtf8Bytes
    contentBudget = Math.max(
      32,
      contentBudget - Math.max(overflow, Math.ceil(contentBudget * 0.15)),
    )
  }

  return buildWith(
    sliceJsonEscapedUtf8(input.safeHeadSource, 64, 'head'),
    sliceJsonEscapedUtf8(input.safeTailSource, 96, 'tail'),
    true,
  )
}

export interface BoundedLogCapture {
  readonly append: (chunk: string | Uint8Array) => void
  readonly totalBytes: () => number
  readonly tailExcerpt: (maxUtf8Bytes?: number) => {
    readonly excerpt: string
    readonly truncated: boolean
  }
  readonly buildCapsule: (options?: {
    readonly maxUtf8Bytes?: number
    readonly secrets?: readonly string[]
    readonly rawLogRef?: string | null
  }) => FaultCapsule
}

/**
 * O(1) 内存有界日志采集器：只保留头部窗口与滚动尾部窗口，适合处理 50MB+ 多字节日志。
 */
export function createBoundedLogCapture(options?: {
  readonly maxHeadBytes?: number
  readonly maxTailBytes?: number
  readonly maxUtf8Bytes?: number
  readonly stream?: string
  readonly rawLogRef?: string | null
}): BoundedLogCapture {
  const defaultMaxUtf8Bytes = Math.max(
    512,
    options?.maxUtf8Bytes ?? DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
  )
  // 头部与尾部均保持严格 O(1) 内存上限；默认头部允许容纳到接近单胶囊上限，使中等大小日志不必误标截断
  const maxHeadBytes = Math.max(256, options?.maxHeadBytes ?? defaultMaxUtf8Bytes)
  const maxTailBytes = Math.max(256, options?.maxTailBytes ?? Math.ceil(defaultMaxUtf8Bytes * 0.65))

  const streamDecoder = new TextDecoder()
  let bytesSeen = 0
  let headBuffer = ''
  let headBytesSeen = 0
  let tailBuffer = ''
  let overflowed = false

  const pushText = (text: string): void => {
    const clean = text.replaceAll('\0', '')
    const chunkBytes = utf8ByteLength(clean)
    if (chunkBytes === 0) return
    bytesSeen += chunkBytes

    if (headBytesSeen < maxHeadBytes) {
      const remaining = maxHeadBytes - headBytesSeen
      const headSlice = sliceUtf8Head(clean, remaining)
      headBuffer += headSlice
      headBytesSeen += utf8ByteLength(headSlice)
    }

    if (utf8ByteLength(tailBuffer) + chunkBytes > maxTailBytes) {
      overflowed = true
    }
    if (chunkBytes >= maxTailBytes) {
      tailBuffer = sliceUtf8Tail(clean, maxTailBytes)
    } else {
      tailBuffer = sliceUtf8Tail(tailBuffer + clean, maxTailBytes)
    }
  }

  const flushStream = (): void => {
    const remaining = streamDecoder.decode()
    if (remaining.length > 0) {
      pushText(remaining)
    }
  }

  return {
    append(chunk: string | Uint8Array): void {
      if (typeof chunk === 'string') {
        flushStream()
        pushText(chunk)
        return
      }
      pushText(streamDecoder.decode(chunk, { stream: true }))
    },

    totalBytes(): number {
      return bytesSeen
    },

    tailExcerpt(maxUtf8Bytes = 7_900): { readonly excerpt: string; readonly truncated: boolean } {
      flushStream()
      const safe = redactSecretsInText(tailBuffer)
      const truncated = overflowed || utf8ByteLength(safe) > maxUtf8Bytes
      return {
        excerpt: sliceUtf8Tail(safe, maxUtf8Bytes),
        truncated,
      }
    },

    buildCapsule(buildOpts?: {
      readonly maxUtf8Bytes?: number
      readonly secrets?: readonly string[]
      readonly rawLogRef?: string | null
    }): FaultCapsule {
      flushStream()
      const secrets = buildOpts?.secrets ?? []
      const safeHead = redactSecretsInText(headBuffer, secrets)
      const safeTail = redactSecretsInText(tailBuffer, secrets)
      const truncatedAtCapture = overflowed || bytesSeen > utf8ByteLength(headBuffer)
      return finalizeCapsule({
        ...(options?.stream === undefined ? {} : { stream: options.stream }),
        totalBytes: bytesSeen,
        safeHeadSource: safeHead,
        safeTailSource: safeTail,
        truncatedAtCapture,
        maxUtf8Bytes: buildOpts?.maxUtf8Bytes ?? defaultMaxUtf8Bytes,
        rawLogRef:
          buildOpts?.rawLogRef !== undefined ? buildOpts.rawLogRef : (options?.rawLogRef ?? null),
      })
    },
  }
}

export function buildFaultCapsuleFromText(
  rawText: string,
  options?: {
    readonly stream?: string
    readonly maxUtf8Bytes?: number
    readonly secrets?: readonly string[]
    readonly rawLogRef?: string | null
  },
): FaultCapsule {
  const clean = rawText.replaceAll('\0', '')
  const capture = createBoundedLogCapture({
    ...(options?.stream === undefined ? {} : { stream: options.stream }),
    ...(options?.maxUtf8Bytes === undefined ? {} : { maxUtf8Bytes: options.maxUtf8Bytes }),
    ...(options?.rawLogRef === undefined ? {} : { rawLogRef: options.rawLogRef }),
  })
  capture.append(clean)
  return capture.buildCapsule({
    ...(options?.maxUtf8Bytes === undefined ? {} : { maxUtf8Bytes: options.maxUtf8Bytes }),
    ...(options?.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options?.rawLogRef === undefined ? {} : { rawLogRef: options.rawLogRef }),
  })
}

export function formatFaultCapsuleExcerpt(
  capsule: FaultCapsule,
  maxUtf8Bytes = DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
): string {
  if (!capsule.truncated) {
    return sliceUtf8Head(capsule.head, maxUtf8Bytes)
  }
  const marker = capsule.truncation_marker ?? '\n... [truncated] ...\n'
  const markerBytes = utf8ByteLength(marker)
  const budget = Math.max(64, maxUtf8Bytes - markerBytes)
  const headBudget = Math.floor(budget * 0.4)
  const tailBudget = budget - headBudget
  const head = sliceUtf8Head(capsule.head, headBudget)
  const tail = sliceUtf8Tail(capsule.tail, tailBudget)
  return `${head}${marker}${tail}`
}
