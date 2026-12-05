import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runProjectChecks } from './project-verification.js'

const dirs: string[] = []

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

describe('runProjectChecks', () => {
  it('保留退出码、截断超长输出，并剥离控制面凭据', async () => {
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
        {
          id: 'long-out',
          kind: 'local',
          argv: [process.execPath, '-e', 'process.stdout.write("x".repeat(9000))'],
        },
      ],
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value).toHaveLength(3)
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
    expect(res.value[2]?.output_excerpt).toBe('（输出超过摘录上限）')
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
