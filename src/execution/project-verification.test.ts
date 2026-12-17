import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ProjectCheckResult,
  ProjectVerificationProgress,
} from '../contracts/project-verification.js'
import { sha256Text } from '../shared/canonical-json.js'
import {
  OUTPUT_TAIL_LIMIT,
  OUTPUT_TRUNCATION_PREFIX,
  runProjectChecks,
} from './project-verification.js'

const dirs: string[] = []

/** 单流摘录的最大长度：尾部窗口加截断前缀。 */
const MAX_STREAM_EXCERPT = OUTPUT_TAIL_LIMIT + OUTPUT_TRUNCATION_PREFIX.length
const OUTPUT_EXCERPT_LIMIT = 16_000

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'keel-proj-verify-test-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  vi.unstubAllEnvs()
})

async function runScripts(
  scripts: readonly string[],
  timeoutMs = 10_000,
): Promise<readonly ProjectCheckResult[]> {
  const res = await runProjectChecks({
    workspace: tempDir(),
    timeoutMs,
    checks: scripts.map((script, index) => ({
      id: `script-${index}`,
      kind: 'local' as const,
      argv: [process.execPath, '-e', script],
    })),
  })
  expect(res.ok).toBe(true)
  if (!res.ok) throw new Error(`${res.error.kind}: ${res.error.detail}`)
  return res.value
}

/** 分块写入指定数量的 64 KiB 数据，最后追加一行失败信息。 */
function chunkedScript(chunks: number): string {
  return (
    "const chunk = 'y'.repeat(65536); let written = 0; " +
    `const total = ${chunks}; ` +
    'function pump() { ' +
    'if (written < total) { process.stdout.write(chunk); written += 1; setImmediate(pump) } ' +
    "else { process.stdout.write('\\nFINAL: disk full at block ' + total + '\\n'); process.exitCode = 1 } } " +
    'pump()'
  )
}

function expectTruncatedTail(excerpt: string, ending: string): void {
  expect(excerpt.startsWith(OUTPUT_TRUNCATION_PREFIX)).toBe(true)
  expect(excerpt.endsWith(ending)).toBe(true)
  expect(excerpt.length).toBe(MAX_STREAM_EXCERPT)
}

describe('runProjectChecks', () => {
  it('保留退出码并剥离控制面凭据', async () => {
    const workspace = tempDir()
    vi.stubEnv('KEEL_DATABASE_URL', 'postgres://secret/db')
    vi.stubEnv('KEEL_GITHUB_TOKEN', 'gho_secret')

    const res = await runProjectChecks({
      workspace,
      timeoutMs: 10_000,
      checks: [
        {
          id: 'pass-env',
          kind: 'local',
          argv: [
            process.execPath,
            '-e',
            'console.log(JSON.stringify({ db: process.env.KEEL_DATABASE_URL ?? null, gh: process.env.KEEL_GITHUB_TOKEN ?? null, home: process.env.HOME ?? null }))',
          ],
        },
        {
          id: 'fail-code',
          kind: 'local',
          argv: [process.execPath, '-e', 'console.error("bad"); process.exit(3)'],
        },
      ],
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toHaveLength(2)
    expect(res.value[0]?.exit_code).toBe(0)
    expect(JSON.parse(res.value[0]?.output_excerpt ?? '{}')).toMatchObject({
      db: null,
      gh: null,
    })
    expect(res.value[1]).toMatchObject({
      id: 'fail-code',
      exit_code: 3,
      output_excerpt: 'bad\n',
    })
  })

  it('fixture 本地检查仅上报真实命令边界，整个检查批次使用一个原墙钟期限', async () => {
    const workspace = tempDir()
    const progress: ProjectVerificationProgress[] = []
    const checks = [
      {
        id: 'blocked',
        kind: 'local' as const,
        argv: [
          process.execPath,
          '-e',
          "const fs=require('node:fs'); process.stdout.write('1/2', () => fs.writeFileSync('ready','')); const t=setInterval(() => { if(fs.existsSync('release')) { clearInterval(t); console.log('2/2') } }, 15)",
        ],
      },
      { id: 'fail', kind: 'local' as const, argv: [process.execPath, '-e', 'process.exitCode=3'] },
    ]
    const pending = runProjectChecks({
      workspace,
      checks,
      timeoutMs: 10_000,
      onProgress: (event) => progress.push(event),
    })
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(workspace, 'ready'))).toBe(true)
        expect(progress).toEqual([{ phase: 'started', step: 0, timeoutAt: expect.any(Number) }])
      })
    } finally {
      writeFileSync(join(workspace, 'release'), '')
    }
    expect(await pending).toMatchObject({
      ok: true,
      value: [{ exit_code: 0, output_excerpt: '1/22/2\n' }, { exit_code: 3 }],
    })
    const timeoutAt = progress[0]?.phase === 'started' ? progress[0].timeoutAt : null
    expect(progress).toEqual([
      { phase: 'started', step: 0, timeoutAt },
      { phase: 'finished', step: 0, exitCode: 0 },
      { phase: 'started', step: 1, timeoutAt },
      { phase: 'finished', step: 1, exitCode: 3 },
    ])
  })

  it('撤回和墙钟中断关闭已启动检查，不生成退出通过证据', async () => {
    for (const turn of ['revoke', 'timeout'] as const) {
      const aborted = new AbortController()
      const progress: ProjectVerificationProgress[] = []
      const outcome = await runProjectChecks({
        workspace: tempDir(),
        checks: [
          {
            id: 'blocked',
            kind: 'local',
            argv: [
              process.execPath,
              '-e',
              "console.log('still running'); setInterval(() => {}, 100)",
            ],
          },
        ],
        signal: aborted.signal,
        timeoutMs: turn === 'timeout' ? 1_000 : 10_000,
        onProgress: (event) => {
          progress.push(event)
          if (turn === 'revoke' && event.phase === 'started') aborted.abort()
        },
      })
      expect(outcome).toMatchObject({
        ok: false,
        error: {
          kind: turn === 'revoke' ? 'RUN_CANCELLED' : 'RUN_TIMEOUT',
        },
      })
      expect(progress).toEqual([
        { phase: 'started', step: 0, timeoutAt: expect.any(Number) },
        { phase: 'finished', step: 0, exitCode: null },
      ])
    }
  })

  it('仅 stdout 超长时保留截断前缀与完整失败行', async () => {
    const [result] = await runScripts([
      "process.stdout.write('x'.repeat(9000) + '\\nFAIL: expected 200 got 500\\n'); process.exitCode = 1",
    ])

    expect(result?.exit_code).toBe(1)
    expectTruncatedTail(result?.output_excerpt ?? '', 'FAIL: expected 200 got 500\n')
  })

  it('仅 stderr 超长时保留截断前缀与完整失败行', async () => {
    const [result] = await runScripts([
      "process.stderr.write('e'.repeat(9000) + '\\nFAIL: connection reset by peer\\n'); process.exitCode = 2",
    ])

    expect(result?.exit_code).toBe(2)
    expectTruncatedTail(result?.output_excerpt ?? '', 'FAIL: connection reset by peer\n')
  })

  it('stdout 与 stderr 同时超长时两段末尾均可见且总长不超过上限', async () => {
    const [result] = await runScripts([
      "process.stdout.write('o'.repeat(9000) + '\\nSTDOUT FAIL: exit 1\\n'); process.stderr.write('e'.repeat(9000) + '\\nSTDERR FAIL: trace 42\\n'); process.exitCode = 3",
    ])
    const excerpt = result?.output_excerpt ?? ''

    expect(result?.exit_code).toBe(3)
    expect(excerpt.split(OUTPUT_TRUNCATION_PREFIX)).toHaveLength(3)
    expect(excerpt).toContain('STDOUT FAIL: exit 1')
    expect(excerpt).toContain('STDERR FAIL: trace 42')
    expect(excerpt.length).toBe(MAX_STREAM_EXCERPT * 2 + 1)
    expect(excerpt.length).toBeLessThanOrEqual(OUTPUT_EXCERPT_LIMIT)
  })

  it('分块写入超过 1 MiB 时仍只缓存有界尾部', async () => {
    const smallChunks = 18
    const largeChunks = 36
    expect(smallChunks * 65536).toBeGreaterThan(1024 * 1024)

    const [small, large] = await runScripts([
      chunkedScript(smallChunks),
      chunkedScript(largeChunks),
    ])

    expect(small?.exit_code).toBe(1)
    expect(large?.exit_code).toBe(1)
    expectTruncatedTail(small?.output_excerpt ?? '', `FINAL: disk full at block ${smallChunks}\n`)
    expectTruncatedTail(large?.output_excerpt ?? '', `FINAL: disk full at block ${largeChunks}\n`)
    // 累计输出翻倍后摘录长度不变：缓存只保留固定上限的尾部。
    expect(small?.output_excerpt.length).toBe(large?.output_excerpt.length)
  })

  it('前序日志相同、仅末尾失败行不同时 output_digest 不同', async () => {
    const script = (failure: string) =>
      `process.stdout.write('x'.repeat(9000) + '\\nFAIL: ${failure}\\n'); process.exitCode = 1`
    const [alpha, beta] = await runScripts([script('alpha'), script('beta')])
    const alphaExcerpt = alpha?.output_excerpt ?? ''
    const betaExcerpt = beta?.output_excerpt ?? ''

    expect(alphaExcerpt).not.toBe(betaExcerpt)
    expect(alphaExcerpt.endsWith('FAIL: alpha\n')).toBe(true)
    expect(betaExcerpt.endsWith('FAIL: beta\n')).toBe(true)
    // output_digest 由摘录计算（ticket-runtime 的 sha256Text），末行不同必须体现为摘要不同。
    expect(sha256Text(alphaExcerpt)).not.toBe(sha256Text(betaExcerpt))
  })

  it('短输出、空输出与 NUL 清洗保持原有行为', async () => {
    const [short, empty, nul] = await runScripts([
      "process.stdout.write('ok\\n')",
      'process.exitCode = 0',
      "process.stdout.write('a\\0b\\n')",
    ])

    expect(short?.output_excerpt).toBe('ok\n')
    expect(empty?.output_excerpt).toBe('（无输出）')
    expect(nul?.output_excerpt).toBe('ab\n')
    for (const result of [short, empty, nul]) {
      expect(result?.output_excerpt.startsWith(OUTPUT_TRUNCATION_PREFIX)).toBe(false)
    }
  })

  it('超时时终止进程组并返回 RUN_TIMEOUT', async () => {
    const workspace = tempDir()
    const res = await runProjectChecks({
      workspace,
      timeoutMs: 80,
      checks: [
        {
          id: 'slow',
          kind: 'local',
          argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
        },
      ],
    })

    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.kind).toBe('RUN_TIMEOUT')
  })
})
