import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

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
  })
})
