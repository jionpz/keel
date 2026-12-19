import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { detectFalseNormalTurnTail } from './base-cli-adapter.js'
import { ClaudeStreamParser, parseClaudeStream } from './claude-code-parse.js'
import { CodexStreamParser, parseCodexStream } from './codex-parse.js'
import { OmpStreamParser, parseOmpStream } from './omp-parse.js'
import { OpenCodeStream } from './opencode.js'
import { PiStreamParser, parsePiStream } from './pi-parse.js'

const FIXTURE_DIR = resolve(fileURLToPath(new URL('./__fixtures__', import.meta.url)))

function readFixture(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8')
}

function feedChunked(raw: string, push: (chunk: string) => void, chunkSize = 11): void {
  for (let i = 0; i < raw.length; i += chunkSize) {
    push(raw.slice(i, i + chunkSize))
  }
}

const PRIVACY_LEAK_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'macOS 用户绝对路径', re: /\/Users\/[A-Za-z0-9._-]+/ },
  { label: 'Linux 用户绝对路径', re: /\/home\/[A-Za-z0-9._-]+/ },
  { label: 'Windows 用户绝对路径', re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/ },
  {
    label: '常见 API/GitHub 凭据前缀',
    re: /\b(?:sk-[A-Za-z0-9]{12,}|gh[opsu]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
]

describe('五类 Harness 脱敏回放夹具矩阵', () => {
  it('全部夹具文件非空且不含本机用户绝对路径或真实凭据特征', () => {
    const files = readdirSync(FIXTURE_DIR)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
    expect(files.length).toBeGreaterThanOrEqual(9)
    for (const file of files) {
      const content = readFixture(file)
      expect(content.trim().length, `${file} 不能为空`).toBeGreaterThan(0)
      for (const { label, re } of PRIVACY_LEAK_PATTERNS) {
        expect(re.test(content), `${file} 命中脱敏红线（${label}）`).toBe(false)
      }
    }
  })

  it('Codex 多轮夹具：流式分片与整段解析逐字段一致，并正确累计 cached 与 reasoning token', () => {
    const raw = readFixture('codex-exec-multi-turn.jsonl')
    const full = parseCodexStream(raw)
    const parser = new CodexStreamParser(() => 0, '/workspace')
    feedChunked(raw, (c) => parser.push(c))
    const streamed = parser.end()

    expect(streamed.sessionRef).toBe('00000000-0000-4000-8000-000000000101')
    expect(streamed.text).toBe('{"summary":"verified","ok":true}')
    expect(streamed.sawTurnCompleted).toBe(true)
    expect(streamed.isError).toBe(false)
    expect(streamed.itemWarnings).toEqual(['Model metadata for `fixture-model` not found'])
    expect(streamed.usage).toEqual({
      tokens_in: 1600,
      tokens_cached_in: 1000,
      tokens_out: 200,
      tokens_reasoning_out: 60,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
    expect(streamed.turnObservation.edit_or_write_count).toBe(1)
    expect(streamed.turnObservation.read_files).toEqual([
      { path: 'src/app.ts', range: 'sed:1,40p' },
      { path: 'src/app.ts', range: 'edit' },
    ])
    expect(streamed.usage).toEqual(full.usage)
    expect(streamed.text).toEqual(full.text)
    expect(streamed.sessionRef).toEqual(full.sessionRef)
  })

  it('Codex 限流错误夹具：准确识别 isError 与上游重置时间戳细节', () => {
    const raw = readFixture('codex-rate-limit-error.jsonl')
    const parsed = parseCodexStream(raw)
    expect(parsed.isError).toBe(true)
    expect(parsed.sawTurnCompleted).toBe(false)
    expect(parsed.errorMessage).toContain('429')
    expect(parsed.errorMessage).toContain('2026-12-20T01:00:00Z')
  })

  it('Pi 夹具：覆盖自动重试恢复与假正常收尾识别，分片与整段一致', () => {
    const settledRaw = readFixture('pi-settled-with-retry.jsonl')
    const full = parsePiStream(settledRaw)
    const parser = new PiStreamParser(() => 0)
    feedChunked(settledRaw, (c) => parser.push(c))
    const streamed = parser.end()

    expect(streamed).toEqual(full)
    expect(streamed.sawAgentSettled).toBe(true)
    expect(streamed.aborted).toBe(false)
    expect(streamed.autoRetryPending).toBe(false)
    expect(streamed.autoRetryFailed).toBe(false)
    expect(streamed.pendingToolCalls).toBe(0)
    expect(streamed.stopReason).toBe('stop')
    expect(streamed.text).toBe('{"status":"ok"}')
    expect(streamed.usage).toEqual({
      tokens_in: 320,
      tokens_out: 48,
      cost_usd: 0.0085,
      cost_basis: 'estimated',
    })

    const malformed = parsePiStream(readFixture('pi-malformed-tail.jsonl'))
    expect(malformed.sawAgentSettled).toBe(true)
    expect(malformed.stopReason).toBe('stop')
    expect(detectFalseNormalTurnTail(malformed.text)).toBe(
      'Generation failed with finish reason: MALFORMED_FUNCTION_CALL',
    )
  })

  it('OpenCode 2 多步夹具：分片增量解析与用量累计准确且只认 stop 终态文本', () => {
    const raw = readFixture('opencode-v2-multi-step.jsonl')
    const stream = new OpenCodeStream()
    let progressCount = 0
    feedChunked(raw, (c) =>
      stream.push(c, () => {
        progressCount += 1
      }),
    )
    const finished = stream.finish()
    expect(finished).toEqual({ ok: true, value: '{"done":true}' })
    expect(progressCount).toBeGreaterThanOrEqual(6)
    expect(stream.usage()).toEqual({
      tokens_in: 350,
      tokens_out: 48,
      cost_usd: null,
      cost_basis: 'unavailable',
    })
  })

  it('Claude Code 流式夹具：同时覆盖 stream_event / assistant / result，分片与整段完全一致', () => {
    const raw = readFixture('claude-stream-resume-and-usage.jsonl')
    const full = parseClaudeStream(raw)
    const parser = new ClaudeStreamParser(() => 0, '/workspace')
    feedChunked(raw, (c) => parser.push(c))
    const streamed = parser.end()

    expect(streamed).toEqual(full)
    expect(streamed.sawResult).toBe(true)
    expect(streamed.isError).toBe(false)
    expect(streamed.sessionRef).toBe('00000000-0000-4000-8000-000000000301')
    expect(streamed.text).toBe('{"ok":true}')
    expect(streamed.usage).toEqual({
      tokens_in: 180,
      tokens_out: 36,
      cost_usd: 0.0156,
      cost_basis: 'estimated',
    })
  })

  it('OMP 假正常收尾夹具：分片解析后保留会话与用量，并命中尾部异常检测', () => {
    const raw = readFixture('omp-false-normal-tail.jsonl')
    const full = parseOmpStream(raw)
    const parser = new OmpStreamParser(() => 0)
    feedChunked(raw, (c) => parser.push(c))
    const peeked = parser.peekTelemetry()
    const streamed = parser.end()

    expect(streamed).toEqual(full)
    expect(streamed.sawAgentEnd).toBe(true)
    expect(peeked.session_ref).toBe('00000000-0000-4000-8000-000000000401')
    expect(peeked.usage).toEqual(streamed.usage)
    expect(detectFalseNormalTurnTail(streamed.text)).toBe(
      'Generation failed with finish reason: UNEXPECTED_TOOL_CALL',
    )
  })
})
