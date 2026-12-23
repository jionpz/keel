import type { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { RunSpec } from '../../contracts/harness-adapter.js'
import { CLI_ARGV_PROMPT_MAX_BYTES } from './base-cli-adapter.js'
import { ClaudeCodeAdapter } from './claude-code.js'
import { CodexAdapter } from './codex.js'
import { OmpAdapter } from './omp.js'
import { OpenCodeAdapter } from './opencode.js'
import { PiAdapter } from './pi.js'

function largeSpec(harnessId: string): RunSpec {
  const big = 'A'.repeat(200 * 1024)
  return {
    run: {
      run_id: `run-${harnessId}`,
      task_id: `task-${harnessId}`,
      role: 'Reviewer',
      stage: 'review',
      attempt: 1,
    },
    idempotency_key: `idem-${harnessId}`,
    workspace: { path: process.cwd(), repo_id: 'repo-1', branch: 'main', untrusted: false },
    context: {
      context_id: `ctx-${harnessId}`,
      recipe_id: 'ticket',
      recipe_version: '1',
      sections: [
        {
          id: 'big',
          source_ref: 'fixed:big',
          source_kind: 'fixed',
          priority: 'required',
          content: `START:${big}:END`,
          tokens: 50000,
        },
      ],
      total_tokens: 50000,
      dropped: [],
    },
    output_contract: { schema_ref: 'ticket', mode: 'post_validate' },
    permissions: { allowed_tools: ['read'], mode: 'deny_unlisted' },
    limits: { wall_clock_s: 60, budget_usd: null, max_turns: 1 },
  }
}

function makeFakeSpawn(
  stdoutLines: readonly string[],
  capture: {
    argv: string[]
    stdio: unknown
    stdinText: string
    tempFilePath: string | null
    tempFileContent: string | null
  },
): typeof spawn {
  return ((_bin: string, args: readonly string[], opts: { stdio?: unknown }) => {
    capture.argv = [...args]
    capture.stdio = opts?.stdio
    for (const arg of args) {
      if (arg.startsWith('@/')) {
        capture.tempFilePath = arg.slice(1)
        capture.tempFileContent = readFileSync(capture.tempFilePath, 'utf8')
      }
    }
    const fIndex = args.indexOf('-f')
    if (fIndex >= 0 && args[fIndex + 1]) {
      capture.tempFilePath = args[fIndex + 1] ?? null
      if (capture.tempFilePath !== null) {
        capture.tempFileContent = readFileSync(capture.tempFilePath, 'utf8')
      }
    }
    const proc = new EventEmitter() as ChildProcess & {
      stdout: PassThrough
      stderr: PassThrough
      stdin: PassThrough
    }
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.stdin = new PassThrough()
    const chunks: Buffer[] = []
    proc.stdin.on('data', (c: Buffer) => chunks.push(c))
    const emitClose = () => {
      for (const line of stdoutLines) {
        proc.stdout.write(`${line}\n`)
      }
      proc.stdout.end()
      proc.stderr.end()
      proc.emit('close', 0)
    }
    let stdinEnded = false
    proc.stdin.on('end', () => {
      stdinEnded = true
      capture.stdinText = Buffer.concat(chunks).toString('utf8')
      emitClose()
    })
    Object.defineProperty(proc, 'pid', { value: 99999 })
    queueMicrotask(() => {
      if (opts?.stdio && Array.isArray(opts.stdio) && opts.stdio[0] === 'pipe') {
        if (stdinEnded) emitClose()
        return
      }
      emitClose()
    })
    return proc as unknown as ChildProcess
  }) as unknown as typeof spawn
}

function assertAllArgvSmall(argv: readonly string[]): void {
  for (const arg of argv) {
    expect(Buffer.byteLength(arg, 'utf8')).toBeLessThanOrEqual(CLI_ARGV_PROMPT_MAX_BYTES)
  }
}

describe('CLI 长 prompt 防 spawn E2BIG（#686-7）', () => {
  it('ClaudeCodeAdapter 超过 32 KiB 时走 stdin 交付完整 prompt', async () => {
    const cap = { argv: [], stdio: null, stdinText: '', tempFilePath: null, tempFileContent: null }
    const adapter = new ClaudeCodeAdapter({
      bin: process.execPath,
      spawnFn: makeFakeSpawn(
        [JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 's1' })],
        cap,
      ),
    })
    const started = await adapter.startRun(largeSpec('claude'))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(true)
    assertAllArgvSmall(cap.argv)
    expect(cap.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(cap.stdinText).toContain('START:')
    expect(cap.stdinText).toContain(':END')
    expect(cap.stdinText.length).toBeGreaterThan(200 * 1024)
  })

  it('CodexAdapter 超过 32 KiB 时用 "-" 标志经 stdin 交付完整 prompt', async () => {
    const cap = { argv: [], stdio: null, stdinText: '', tempFilePath: null, tempFileContent: null }
    const adapter = new CodexAdapter({
      bin: process.execPath,
      spawnFn: makeFakeSpawn(
        [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
        ],
        cap,
      ),
    })
    const started = await adapter.startRun(largeSpec('codex'))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await adapter.awaitResult(started.value)
    expect(res.ok).toBe(true)
    assertAllArgvSmall(cap.argv)
    expect(cap.argv.at(-1)).toBe('-')
    expect(cap.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(cap.stdinText.length).toBeGreaterThan(200 * 1024)
  })

  it('OmpAdapter 超过 32 KiB 时写 0600 临时 @file 并在退出后清理', async () => {
    const cap = {
      argv: [] as string[],
      stdio: null as unknown,
      stdinText: '',
      tempFilePath: null as string | null,
      tempFileContent: null as string | null,
    }
    const adapter = new OmpAdapter({
      bin: process.execPath,
      spawnFn: makeFakeSpawn(
        [JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: 'ok' }] })],
        cap,
      ),
    })
    const started = await adapter.startRun(largeSpec('omp'))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await adapter.awaitResult(started.value)
    assertAllArgvSmall(cap.argv)
    expect(cap.tempFilePath).not.toBeNull()
    expect(cap.tempFileContent?.length ?? 0).toBeGreaterThan(200 * 1024)
    expect(cap.tempFilePath !== null && existsSync(cap.tempFilePath)).toBe(false)
  })

  it('PiAdapter 超过 32 KiB 时写临时 @file 并在退出后清理', async () => {
    const cap = {
      argv: [] as string[],
      stdio: null as unknown,
      stdinText: '',
      tempFilePath: null as string | null,
      tempFileContent: null as string | null,
    }
    const adapter = new PiAdapter({
      bin: process.execPath,
      spawnFn: makeFakeSpawn(
        [
          JSON.stringify({ type: 'agent_end' }),
          JSON.stringify({ type: 'agent_settled', aborted: false }),
        ],
        cap,
      ),
    })
    const started = await adapter.startRun(largeSpec('pi'))
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await adapter.awaitResult(started.value)
    assertAllArgvSmall(cap.argv)
    expect(cap.tempFilePath).not.toBeNull()
    expect(cap.tempFileContent?.length ?? 0).toBeGreaterThan(200 * 1024)
    expect(cap.tempFilePath !== null && existsSync(cap.tempFilePath)).toBe(false)
  })

  it('OpenCodeAdapter 超过 32 KiB 时使用 -f 临时文件并在退出后清理', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-opencode-ver-'))
    const fakeBin = join(dir, 'opencode')
    writeFileSync(fakeBin, '#!/bin/sh\necho "opencode v2.5.0"\n', 'utf8')
    chmodSync(fakeBin, 0o755)
    try {
      const cap = {
        argv: [] as string[],
        stdio: null as unknown,
        stdinText: '',
        tempFilePath: null as string | null,
        tempFileContent: null as string | null,
      }
      const adapter = new OpenCodeAdapter({
        bin: fakeBin,
        spawnFn: makeFakeSpawn(
          [
            JSON.stringify({ type: 'step_start', sessionID: 's1', part: { messageID: 'm' } }),
            JSON.stringify({ type: 'text', sessionID: 's1', part: { messageID: 'm', text: 'ok' } }),
            JSON.stringify({
              type: 'step_finish',
              sessionID: 's1',
              part: { messageID: 'm', reason: 'stop' },
            }),
          ],
          cap,
        ),
      })
      const spec = largeSpec('opencode')
      const started = await adapter.startRun({
        ...spec,
        permissions: { allowed_tools: ['read'], mode: 'deny_unlisted' },
      })
      expect(started.ok).toBe(true)
      if (!started.ok) return
      await adapter.awaitResult(started.value)
      assertAllArgvSmall(cap.argv)
      expect(cap.tempFilePath).not.toBeNull()
      expect(cap.tempFileContent?.length ?? 0).toBeGreaterThan(200 * 1024)
      expect(cap.tempFilePath !== null && existsSync(cap.tempFilePath)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
