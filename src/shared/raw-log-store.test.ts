import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRawLogStore } from './raw-log-store.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('raw-log-store 独立分段与字节续读', () => {
  it('严格按 UTF-8 多字节边界切片与断点续读，无 U+FFFD 破坏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-rawlog-utf8-'))
    tempDirs.push(dir)
    const store = createRawLogStore({ rootDir: dir })

    const original = '第一行日志🚀测试汉字🧪结尾OK!\nSecond line 🔐 done.\n'
    store.append('run-utf8-1', 'stdout', original)

    for (const step of [5, 7, 11]) {
      let offset = 0
      let collected = ''
      for (let guard = 0; guard < 100; guard += 1) {
        const chunk = store.readChunk({
          runId: 'run-utf8-1',
          stream: 'stdout',
          segment: 0,
          offset,
          maxBytes: step,
        })
        expect(chunk.text.includes('\uFFFD')).toBe(false)
        collected += chunk.text
        offset = chunk.next_offset
        if (chunk.eof) break
      }
      expect(collected).toBe(original)
    }
  })

  it('支持多段轮转、磁盘配额淘汰标记、脱敏与终态 seal 关闭', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-rawlog-rot-'))
    tempDirs.push(dir)
    const store = createRawLogStore({
      rootDir: dir,
      maxSegmentBytes: 64,
      maxTotalBytes: 180,
    })

    const secretDsn = 'postgresql://keel:secret-pass-42@db.example.com:5432/keel'
    for (let i = 0; i < 6; i += 1) {
      store.append('run-rot-1', 'stderr', `line-${i}: ${secretDsn} 日志消息🚀\n`)
    }
    store.seal('run-rot-1')

    const segments = store.listSegments('run-rot-1', 'stderr')
    expect(segments.length).toBeGreaterThanOrEqual(2)

    // 从 segment=0 重新续读：早期已被配额回收的段会跳至最早可用段并标 truncated=true
    let seg = 0
    let offset = 0
    let combined = ''
    let sawTruncated = false
    let closedAtEnd = false
    for (let guard = 0; guard < 50; guard += 1) {
      const chunk = store.readChunk({
        runId: 'run-rot-1',
        stream: 'stderr',
        segment: seg,
        offset,
        maxBytes: 64,
      })
      if (chunk.truncated) sawTruncated = true
      combined += chunk.text
      if (chunk.next_segment !== undefined) {
        seg = chunk.next_segment
        offset = 0
      } else {
        seg = chunk.segment
        offset = chunk.next_offset
      }
      if (chunk.eof) {
        closedAtEnd = chunk.closed
        break
      }
    }

    expect(sawTruncated).toBe(true)
    expect(closedAtEnd).toBe(true)
    expect(combined).toContain('line-5:')
    expect(combined).not.toContain('secret-pass-42')
  })

  it('拒绝非法 runId 路径穿越', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-rawlog-sec-'))
    tempDirs.push(dir)
    const store = createRawLogStore({ rootDir: dir })

    expect(() => store.append('../escape', 'stdout', 'bad')).toThrow(/非法 runId/)
    expect(() => store.readChunk({ runId: '../../etc', stream: 'stdout' })).toThrow(/非法 runId/)
  })
})
