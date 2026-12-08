import { describe, expect, it } from 'vitest'
import {
  buildFaultCapsuleFromText,
  createBoundedLogCapture,
  DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
  formatFaultCapsuleExcerpt,
  sliceJsonEscapedUtf8,
  sliceUtf8Head,
  sliceUtf8Tail,
  utf8ByteLength,
} from './fault-capsule.js'

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('fault-capsule', () => {
  it('sliceUtf8Head / sliceUtf8Tail 在多字节与 emoji 边界不切半代理对', () => {
    const sample = '头部🧪测试🚀末尾汉字'
    expect(sliceUtf8Head(sample, 200)).toBe(sample)
    expect(sliceUtf8Tail(sample, 200)).toBe(sample)

    for (let budget = 0; budget <= utf8ByteLength(sample) + 2; budget += 1) {
      const head = sliceUtf8Head(sample, budget)
      const tail = sliceUtf8Tail(sample, budget)
      expect(utf8ByteLength(head)).toBeLessThanOrEqual(budget)
      expect(utf8ByteLength(tail)).toBeLessThanOrEqual(budget)
      expect(hasUnpairedSurrogate(head)).toBe(false)
      expect(hasUnpairedSurrogate(tail)).toBe(false)
    }
  })

  it('sliceJsonEscapedUtf8 精确计入 JSON 转义膨胀预算', () => {
    const noisy = '"\\n\\t\u0007🚀'.repeat(80)
    const head = sliceJsonEscapedUtf8(noisy, 128, 'head')
    const tail = sliceJsonEscapedUtf8(noisy, 128, 'tail')

    expect(hasUnpairedSurrogate(head)).toBe(false)
    expect(hasUnpairedSurrogate(tail)).toBe(false)
    expect(utf8ByteLength(JSON.stringify(head)) - 2).toBeLessThanOrEqual(128)
    expect(utf8ByteLength(JSON.stringify(tail)) - 2).toBeLessThanOrEqual(128)
  })

  it('createBoundedLogCapture 正确重组跨 Buffer 块拆分的 UTF-8 多字节字符', () => {
    const capture = createBoundedLogCapture({ stream: 'stderr' })
    const raw = Buffer.from('错误头🚀中间汉尾🧪\n', 'utf8')
    // 故意在多字节字符内部切分 Buffer 块
    for (let offset = 0; offset < raw.length; offset += 2) {
      capture.append(raw.subarray(offset, offset + 2))
    }

    const capsule = capture.buildCapsule()
    expect(capsule.truncated).toBe(false)
    expect(capsule.head).toBe('错误头🚀中间汉尾🧪\n')
    expect(capsule.head.includes('\uFFFD')).toBe(false)
    expect(hasUnpairedSurrogate(capsule.head)).toBe(false)
  })

  it('50MB+ 多字节与含密日志流严格有界 (<=16384 UTF-8B)、可 JSON 往返且无凭据泄漏', () => {
    const capture = createBoundedLogCapture({
      stream: 'stderr',
      rawLogRef: 'artifact://run-123/stderr.log',
    })

    const headMarker = 'ROOT_CAUSE_HEADER: panic at init 🚀'
    const tailMarker = 'FINAL_FAILURE_TAIL: exit code 2 🧪'
    const secretDsn = 'postgresql://keel:secret-dsn-pass@db.example.com:5432/keel'
    const secretToken = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890'
    const customSecret = 'custom-ultra-secret-value-998877'

    capture.append(`${headMarker} ${secretDsn}\n`)

    // 每次写入约 512KB，包含中文、4 字节 emoji、换行/引号转义以及中间秘密，累计 > 50MB
    const unit = `异常日志行"quoted"\t测试🚀🔥 ${secretToken} ${customSecret}\n`
    const fillerChunk = unit.repeat(8192) // ~600KB+
    const targetBytes = 50 * 1024 * 1024
    while (capture.totalBytes() < targetBytes) {
      capture.append(fillerChunk)
    }
    capture.append(`\n${tailMarker} ${secretDsn} ${customSecret}\n`)

    const capsule = capture.buildCapsule({ secrets: [customSecret] })
    const serialized = JSON.stringify(capsule)
    const serializedBytes = Buffer.byteLength(serialized, 'utf8')

    expect(serializedBytes).toBeLessThanOrEqual(DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES)
    expect(JSON.parse(serialized)).toEqual(capsule)
    expect(capsule.schema).toBe('keel-fault-capsule/v1')
    expect(capsule.stream).toBe('stderr')
    expect(capsule.truncated).toBe(true)
    expect(capsule.meta.total_bytes).toBeGreaterThanOrEqual(targetBytes)
    expect(capsule.meta.omitted_bytes).toBeGreaterThan(0)
    expect(capsule.meta.redacted).toBe(true)
    expect(capsule.raw_log_ref).toBe('artifact://run-123/stderr.log')

    expect(capsule.head).toContain(headMarker)
    expect(capsule.tail).toContain(tailMarker)
    expect(hasUnpairedSurrogate(capsule.head)).toBe(false)
    expect(hasUnpairedSurrogate(capsule.tail)).toBe(false)

    expect(serialized).not.toContain('secret-dsn-pass')
    expect(serialized).not.toContain(secretToken)
    expect(serialized).not.toContain(customSecret)

    const excerpt = formatFaultCapsuleExcerpt(capsule)
    expect(utf8ByteLength(excerpt)).toBeLessThanOrEqual(DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES)
    expect(excerpt).toContain(headMarker)
    expect(excerpt).toContain(tailMarker)
    expect(hasUnpairedSurrogate(excerpt)).toBe(false)
  })

  it('buildFaultCapsuleFromText 短日志不误截断且保留原文', () => {
    const capsule = buildFaultCapsuleFromText('simple error line\nsecond line\n')
    expect(capsule.truncated).toBe(false)
    expect(capsule.tail).toBe('')
    expect(capsule.truncation_marker).toBeNull()
    expect(capsule.meta.omitted_bytes).toBe(0)
    expect(formatFaultCapsuleExcerpt(capsule)).toBe('simple error line\nsecond line\n')
  })
})
