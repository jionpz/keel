import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTestWorkerCount } from '../../vitest.db.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'check-isolated.ts')

describe('check-isolated 前置工具检查 (#306)', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PATH 缺少 PostgreSQL 工具时一次性列出全部缺失工具并提前退出 127', async () => {
    const emptyBin = await mkdtemp(join(tmpdir(), 'keel-empty-path-'))
    tempDirs.push(emptyBin)

    let failed: { readonly code?: number | string; readonly stderr?: string } | undefined
    try {
      await execFileAsync(process.execPath, [TSX_CLI, SCRIPT_PATH], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: emptyBin,
        },
      })
    } catch (e) {
      failed = e as { readonly code?: number | string; readonly stderr?: string }
    }

    expect(failed).toBeDefined()
    expect(failed?.code).toBe(127)
    expect(failed?.stderr).toContain('VERIFY_ENV_MISSING_TOOLS')
    for (const tool of ['initdb', 'pg_ctl', 'createdb', 'pg_dump', 'pg_restore']) {
      expect(failed?.stderr).toContain(tool)
    }
    expect(failed?.stderr).not.toContain('spawn initdb ENOENT')
  }, 30_000)

  it('低内存环境按物理内存收敛默认测试并发，且隔离脚本保留 KEEL_TEST_WORKERS 与异步提交参数', async () => {
    expect(resolveTestWorkerCount({}, 1.5 * 1024 ** 3)).toBe(1)
    expect(resolveTestWorkerCount({}, 2 * 1024 ** 3)).toBe(2)
    expect(resolveTestWorkerCount({ KEEL_TEST_WORKERS: '3' }, 2 * 1024 ** 3)).toBe(3)

    const source = await readFile(SCRIPT_PATH, 'utf8')
    expect(source).toContain("'KEEL_TEST_WORKERS'")
    expect(source).toContain('synchronous_commit=off')
    expect(source).toContain('full_page_writes=off')
  })
})
