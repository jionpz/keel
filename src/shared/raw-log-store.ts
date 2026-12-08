/**
 * 独立分段原始日志存储（Slide E 双轨日志轨）：
 * - 不写入 PostgreSQL 事实库，按 run_id / stream / segment 落盘；
 * - 支持字节偏移量断点续读、strict UTF-8 多字节边界对齐、段轮转、总磁盘配额回收与终态封存；
 * - 对读出文本统一通过 `redactSecretsInText` 脱敏。
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { redactSecretsInText } from './redact.js'

export type RawLogStreamName = 'stdout' | 'stderr' | 'verify'

export interface RawLogStoreOptions {
  readonly rootDir: string
  /** 单段大小上限（默认 256 KiB） */
  readonly maxSegmentBytes?: number
  /** 整个 rootDir 磁盘配额上限（默认 16 MiB） */
  readonly maxTotalBytes?: number
}

export interface RawLogReadOptions {
  readonly runId: string
  readonly stream: RawLogStreamName
  readonly segment?: number
  readonly offset?: number
  readonly maxBytes?: number
}

export interface RawLogChunk {
  readonly run_id: string
  readonly stream: RawLogStreamName
  readonly segment: number
  readonly offset: number
  readonly next_offset: number
  readonly total_bytes: number
  readonly text: string
  readonly eof: boolean
  readonly rotated: boolean
  readonly truncated: boolean
  readonly closed: boolean
  readonly next_segment?: number
}

export interface RawLogStore {
  readonly rootDir: string
  readonly append: (runId: string, stream: RawLogStreamName, chunk: string | Uint8Array) => void
  readonly seal: (runId: string) => void
  readonly isSealed: (runId: string) => boolean
  readonly listSegments: (runId: string, stream: RawLogStreamName) => readonly number[]
  readonly readChunk: (options: RawLogReadOptions) => RawLogChunk
}

const VALID_RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const VALID_STREAMS = new Set<RawLogStreamName>(['stdout', 'stderr', 'verify'])

function assertValidRunId(runId: string): void {
  if (!VALID_RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
    throw new Error(`非法 runId（禁止路径穿越或空值）：${runId}`)
  }
}

function assertValidStream(stream: string): asserts stream is RawLogStreamName {
  if (!VALID_STREAMS.has(stream as RawLogStreamName)) {
    throw new Error(`非法日志流名称：${stream}`)
  }
}

function segmentFileName(stream: RawLogStreamName, segment: number): string {
  return `${stream}.${String(segment).padStart(6, '0')}.log`
}

function parseSegmentFileName(
  fileName: string,
  expectedStream?: RawLogStreamName,
): { readonly stream: RawLogStreamName; readonly segment: number } | null {
  const match = /^(stdout|stderr|verify)\.(\d{6,})\.log$/.exec(fileName)
  if (match === null) return null
  const stream = match[1] as RawLogStreamName
  if (expectedStream !== undefined && stream !== expectedStream) return null
  const segment = Number.parseInt(match[2] ?? '', 10)
  if (!Number.isSafeInteger(segment) || segment < 0) return null
  return { stream, segment }
}

function utf8ExpectedSequenceLength(leadByte: number): number {
  if (leadByte < 0x80) return 1
  if ((leadByte & 0xe0) === 0xc0) return 2
  if ((leadByte & 0xf0) === 0xe0) return 3
  if ((leadByte & 0xf8) === 0xf0) return 4
  return 1
}

/**
 * 裁剪缓冲末尾可能跨读取窗口被拦腰截断的多字节 UTF-8 序列，确保解码无 U+FFFD。
 */
function trimTrailingIncompleteUtf8(buf: Buffer, hasMoreInSegment: boolean): Buffer {
  if (!hasMoreInSegment || buf.length === 0) return buf
  const limit = Math.max(0, buf.length - 4)
  for (let i = buf.length - 1; i >= limit; i -= 1) {
    const b = buf[i] ?? 0
    if ((b & 0xc0) !== 0x80) {
      const expected = utf8ExpectedSequenceLength(b)
      if (i + expected > buf.length && i > 0) {
        return buf.subarray(0, i)
      }
      return buf
    }
  }
  return buf
}

export function createRawLogStore(options: RawLogStoreOptions): RawLogStore {
  const rootDir = resolve(options.rootDir)
  const maxSegmentBytes = Math.max(64, options.maxSegmentBytes ?? 256 * 1024)
  const maxTotalBytes = Math.max(maxSegmentBytes, options.maxTotalBytes ?? 16 * 1024 * 1024)

  const runDirFor = (runId: string): string => {
    assertValidRunId(runId)
    return join(rootDir, runId)
  }

  const listSegmentsInternal = (runId: string, stream: RawLogStreamName): number[] => {
    assertValidStream(stream)
    const dir = runDirFor(runId)
    if (!existsSync(dir)) return []
    const nums: number[] = []
    for (const name of readdirSync(dir)) {
      const parsed = parseSegmentFileName(name, stream)
      if (parsed !== null) nums.push(parsed.segment)
    }
    return nums.sort((a, b) => a - b)
  }

  const enforceQuota = (protectedPath: string): void => {
    if (!existsSync(rootDir)) return
    interface SegmentStat {
      readonly path: string
      readonly size: number
      readonly mtimeMs: number
      readonly segment: number
    }
    const all: SegmentStat[] = []
    let total = 0
    for (const runEntry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue
      const rDir = join(rootDir, runEntry.name)
      for (const file of readdirSync(rDir)) {
        const parsed = parseSegmentFileName(file)
        if (parsed === null) continue
        const full = join(rDir, file)
        try {
          const st = statSync(full)
          if (!st.isFile()) continue
          total += st.size
          all.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, segment: parsed.segment })
        } catch {
          // 并发删除时忽略
        }
      }
    }
    if (total <= maxTotalBytes) return
    all.sort((a, b) => a.mtimeMs - b.mtimeMs || a.segment - b.segment)
    for (const item of all) {
      if (total <= maxTotalBytes) break
      if (item.path === protectedPath) continue
      try {
        unlinkSync(item.path)
        total -= item.size
      } catch {
        // 忽略并发清理
      }
    }
  }

  return {
    rootDir,

    append(runId: string, stream: RawLogStreamName, chunk: string | Uint8Array): void {
      assertValidStream(stream)
      const dir = runDirFor(runId)
      mkdirSync(dir, { recursive: true })
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
      if (bytes.length === 0) return

      const segments = listSegmentsInternal(runId, stream)
      let currentSeg = segments.length > 0 ? (segments[segments.length - 1] ?? 0) : 0
      let segPath = join(dir, segmentFileName(stream, currentSeg))
      let currentSize = existsSync(segPath) ? statSync(segPath).size : 0

      let cursor = 0
      while (cursor < bytes.length) {
        let room = maxSegmentBytes - currentSize
        if (room <= 0 || (room < 4 && cursor + room < bytes.length)) {
          currentSeg += 1
          segPath = join(dir, segmentFileName(stream, currentSeg))
          currentSize = existsSync(segPath) ? statSync(segPath).size : 0
          room = Math.max(4, maxSegmentBytes - currentSize)
        }
        const rawSlice = bytes.subarray(cursor, cursor + room)
        const alignedSlice = trimTrailingIncompleteUtf8(
          rawSlice,
          cursor + rawSlice.length < bytes.length,
        )
        const slice = alignedSlice.length > 0 ? alignedSlice : rawSlice
        const fd = openSync(segPath, 'a')
        try {
          writeFileSync(fd, slice)
        } finally {
          closeSync(fd)
        }
        cursor += slice.length
        currentSize += slice.length
      }

      enforceQuota(segPath)
    },

    seal(runId: string): void {
      const dir = runDirFor(runId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.sealed'), `${new Date().toISOString()}\n`, 'utf8')
    },

    isSealed(runId: string): boolean {
      const dir = runDirFor(runId)
      return existsSync(join(dir, '.sealed'))
    },

    listSegments(runId: string, stream: RawLogStreamName): readonly number[] {
      return listSegmentsInternal(runId, stream)
    },

    readChunk(opts: RawLogReadOptions): RawLogChunk {
      assertValidRunId(opts.runId)
      assertValidStream(opts.stream)
      const requestedSeg = Math.max(0, Math.floor(opts.segment ?? 0))
      const requestedOffset = Math.max(0, Math.floor(opts.offset ?? 0))
      const maxBytes = Math.max(1, Math.min(256 * 1024, Math.floor(opts.maxBytes ?? 16 * 1024)))
      const sealed = existsSync(join(runDirFor(opts.runId), '.sealed'))
      const segments = listSegmentsInternal(opts.runId, opts.stream)

      if (segments.length === 0) {
        return {
          run_id: opts.runId,
          stream: opts.stream,
          segment: requestedSeg,
          offset: 0,
          next_offset: 0,
          total_bytes: 0,
          text: '',
          eof: true,
          rotated: false,
          truncated: requestedSeg > 0 || requestedOffset > 0,
          closed: sealed,
        }
      }

      const firstSeg = segments[0] ?? 0
      const lastSeg = segments[segments.length - 1] ?? 0
      let effectiveSeg = requestedSeg
      let effectiveOffset = requestedOffset
      let truncated = false
      let rotated = false

      if (effectiveSeg < firstSeg) {
        effectiveSeg = firstSeg
        effectiveOffset = 0
        truncated = true
        rotated = true
      } else if (!segments.includes(effectiveSeg)) {
        const nextExisting = segments.find((s) => s > effectiveSeg)
        if (nextExisting !== undefined) {
          effectiveSeg = nextExisting
          effectiveOffset = 0
          truncated = true
          rotated = true
        } else {
          return {
            run_id: opts.runId,
            stream: opts.stream,
            segment: effectiveSeg,
            offset: 0,
            next_offset: 0,
            total_bytes: 0,
            text: '',
            eof: true,
            rotated: false,
            truncated: effectiveSeg > lastSeg + 1,
            closed: sealed,
          }
        }
      }

      const segPath = join(runDirFor(opts.runId), segmentFileName(opts.stream, effectiveSeg))
      const totalBytes = statSync(segPath).size
      if (effectiveOffset > totalBytes) {
        effectiveOffset = totalBytes
        truncated = true
      }

      const available = Math.max(0, totalBytes - effectiveOffset)
      const nextExisting = segments.find((s) => s > effectiveSeg)
      if (available === 0) {
        if (nextExisting !== undefined) {
          return {
            run_id: opts.runId,
            stream: opts.stream,
            segment: effectiveSeg,
            offset: effectiveOffset,
            next_offset: effectiveOffset,
            total_bytes: totalBytes,
            text: '',
            eof: false,
            rotated: true,
            truncated,
            closed: false,
            next_segment: nextExisting,
          }
        }
        return {
          run_id: opts.runId,
          stream: opts.stream,
          segment: effectiveSeg,
          offset: effectiveOffset,
          next_offset: effectiveOffset,
          total_bytes: totalBytes,
          text: '',
          eof: true,
          rotated,
          truncated,
          closed: sealed,
        }
      }

      const readSize = Math.min(available, Math.max(maxBytes, 4))
      const rawBuf = Buffer.allocUnsafe(readSize)
      const fd = openSync(segPath, 'r')
      let bytesRead = 0
      try {
        bytesRead = readSync(fd, rawBuf, 0, readSize, effectiveOffset)
      } finally {
        closeSync(fd)
      }

      let windowBuf = rawBuf.subarray(0, bytesRead)
      if (maxBytes < 4 && bytesRead > maxBytes) {
        const firstByte = windowBuf[0] ?? 0
        const firstCharLen = utf8ExpectedSequenceLength(firstByte)
        windowBuf = windowBuf.subarray(0, Math.min(bytesRead, Math.max(maxBytes, firstCharLen)))
      }
      const hasMoreInSegment = effectiveOffset + windowBuf.length < totalBytes
      const aligned = trimTrailingIncompleteUtf8(windowBuf, hasMoreInSegment)
      const nextOffset = effectiveOffset + aligned.length
      const segDone = nextOffset >= totalBytes

      return {
        run_id: opts.runId,
        stream: opts.stream,
        segment: effectiveSeg,
        offset: effectiveOffset,
        next_offset: nextOffset,
        total_bytes: totalBytes,
        text: redactSecretsInText(aligned.toString('utf8')),
        eof: segDone && nextExisting === undefined,
        rotated: rotated || (segDone && nextExisting !== undefined),
        truncated,
        closed: sealed && segDone && nextExisting === undefined,
        ...(segDone && nextExisting !== undefined ? { next_segment: nextExisting } : {}),
      }
    },
  }
}

export function clearRawLogStoreDir(rootDir: string): void {
  if (existsSync(rootDir)) {
    rmSync(rootDir, { recursive: true, force: true })
  }
}
