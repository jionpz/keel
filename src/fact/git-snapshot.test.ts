import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { indexCommittedFiles, readCommittedFiles } from './git-snapshot.js'

const run = promisify(execFile)
const roots: string[] = []

async function fixtureDir(prefix = 'keel-git-snapshot-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

async function initRepo(): Promise<string> {
  const repo = await fixtureDir()
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Keel Test')
  await git(repo, 'config', 'user.email', 'keel@example.test')
  await git(repo, 'config', 'commit.gpgsign', 'false')
  return repo
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('git-snapshot · Git 对象快照受控读取', () => {
  it('索引与读取已提交普通文件，跳过排除目录和敏感文件，digest 准确', async () => {
    const repo = await initRepo()
    await mkdir(path.join(repo, 'docs'), { recursive: true })
    await mkdir(path.join(repo, 'node_modules'), { recursive: true })
    await writeFile(path.join(repo, 'docs', 'b.txt'), '你好\n')
    await writeFile(path.join(repo, 'a.txt'), 'a')
    await writeFile(path.join(repo, 'node_modules', 'ignored.js'), 'x')
    await writeFile(path.join(repo, '.hidden'), 'x')
    await writeFile(path.join(repo, '.env'), 'SECRET=1')
    await writeFile(path.join(repo, 'credentials.json'), '{}')
    await mkdir(path.join(repo, '.config'), { recursive: true })
    await writeFile(path.join(repo, '.config', 'app.json'), '{}')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'init')
    const head = await git(repo, 'rev-parse', 'HEAD')

    expect(await indexCommittedFiles(repo, head)).toEqual({
      ok: true,
      value: ['a.txt', 'docs/b.txt'],
    })
    expect(await readCommittedFiles(repo, head, ['docs/b.txt'])).toEqual({
      ok: true,
      value: [
        {
          path: 'docs/b.txt',
          content: '你好\n',
          digest: createHash('sha256').update('你好\n').digest('hex'),
        },
      ],
    })
  })

  it('跳过已提交的符号链接和 gitlink，读取时拒绝', async () => {
    const repo = await initRepo()
    const outside = await fixtureDir('keel-snapshot-outside-')
    await writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET')
    await writeFile(path.join(repo, 'safe.txt'), 'ok')
    await symlink('/etc/passwd', path.join(repo, 'passwd-link'))
    await symlink(path.join(outside, 'secret.txt'), path.join(repo, 'outside-link'))
    await git(repo, 'add', 'safe.txt', 'passwd-link', 'outside-link')
    await git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},sub`)
    await git(repo, 'commit', '-m', 'links-and-submodule')
    const head = await git(repo, 'rev-parse', 'HEAD')

    expect(await indexCommittedFiles(repo, head)).toEqual({ ok: true, value: ['safe.txt'] })
    for (const target of ['passwd-link', 'outside-link', 'sub', '../secret', '/tmp/x', 'a\\b']) {
      const result = await readCommittedFiles(repo, head, [target])
      expect(result.ok, target).toBe(false)
      if (!result.ok) expect(result.error.kind, target).toBe('PERMISSION_DENIED')
    }
  })

  it('过滤 .env、node_modules、dist、coverage、点目录与密钥后缀', async () => {
    const repo = await initRepo()
    await mkdir(path.join(repo, '.secretdir'), { recursive: true })
    await mkdir(path.join(repo, 'dist'), { recursive: true })
    await mkdir(path.join(repo, 'coverage'), { recursive: true })
    await writeFile(path.join(repo, '.secretdir', 'x.txt'), 'x')
    await writeFile(path.join(repo, 'dist', 'bundle.js'), 'x')
    await writeFile(path.join(repo, 'coverage', 'lcov.info'), 'x')
    await writeFile(path.join(repo, 'env.local'), 'x')
    await writeFile(path.join(repo, 'secrets.txt'), 'x')
    await writeFile(path.join(repo, 'private.pem'), 'x')
    await writeFile(path.join(repo, 'private.key'), 'x')
    await writeFile(path.join(repo, 'ok.txt'), 'ok')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'filters')
    const head = await git(repo, 'rev-parse', 'HEAD')

    expect(await indexCommittedFiles(repo, head)).toEqual({ ok: true, value: ['ok.txt'] })
    for (const denied of [
      '.secretdir/x.txt',
      'dist/bundle.js',
      'coverage/lcov.info',
      'env.local',
      'secrets.txt',
      'private.pem',
      'private.key',
    ]) {
      const res = await readCommittedFiles(repo, head, [denied])
      expect(res.ok, denied).toBe(false)
      if (!res.ok) expect(res.error.kind, denied).toBe('PERMISSION_DENIED')
    }
  })

  it('拒绝二进制、非法 UTF-8、超限文件和超过 8 个路径的请求', async () => {
    const repo = await initRepo()
    await writeFile(path.join(repo, 'nul'), Buffer.from([65, 0, 66]))
    await writeFile(path.join(repo, 'invalid'), Buffer.from([0xff]))
    await writeFile(path.join(repo, 'large'), Buffer.alloc(65537, 65))
    await writeFile(path.join(repo, 'full'), Buffer.alloc(65536, 65))
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'limits')
    const head = await git(repo, 'rev-parse', 'HEAD')

    for (const name of ['nul', 'invalid']) {
      const result = await readCommittedFiles(repo, head, [name])
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.kind).toBe('PERMISSION_DENIED')
    }
    for (const names of [['large'], Array(5).fill('full'), Array(9).fill('full')]) {
      const result = await readCommittedFiles(repo, head, names)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.kind).toBe('CONTEXT_BUDGET_EXCEEDED')
    }
  })

  it('只读快照内容：工作树未提交改动不可见', async () => {
    const repo = await initRepo()
    await writeFile(path.join(repo, 'README.md'), 'committed-v1\n')
    await git(repo, 'add', 'README.md')
    await git(repo, 'commit', '-m', 'v1')
    const head = await git(repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(repo, 'README.md'), 'dirty-v2\n')
    await writeFile(path.join(repo, 'untracked.txt'), 'dirty-only\n')

    expect(await indexCommittedFiles(repo, head)).toEqual({ ok: true, value: ['README.md'] })
    const read = await readCommittedFiles(repo, head, ['README.md'])
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value[0]?.content).toBe('committed-v1\n')
  })

  it('禁用源仓库 .git/config 中的 core.fsmonitor 与 hooks', async () => {
    const repo = await initRepo()
    await writeFile(path.join(repo, 'README.md'), 'hello\n')
    await git(repo, 'add', 'README.md')
    await git(repo, 'commit', '-m', 'init')
    const head = await git(repo, 'rev-parse', 'HEAD')

    const markerDir = await fixtureDir('keel-snapshot-marker-')
    const marker = path.join(markerDir, 'pwned')
    await git(repo, 'config', 'core.fsmonitor', `touch ${marker}`)
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`)
    await chmod(hook, 0o755)

    const idx = await indexCommittedFiles(repo, head)
    const read = await readCommittedFiles(repo, head, ['README.md'])
    expect(idx).toEqual({ ok: true, value: ['README.md'] })
    expect(read.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it('支持 linked worktree 作为 repo 路径读取', async () => {
    const repo = await initRepo()
    await writeFile(path.join(repo, 'README.md'), 'main-content\n')
    await git(repo, 'add', 'README.md')
    await git(repo, 'commit', '-m', 'init')
    const head = await git(repo, 'rev-parse', 'HEAD')

    const parent = await fixtureDir('keel-snapshot-wt-')
    const wt = path.join(parent, 'linked')
    await git(repo, 'worktree', 'add', '-b', 'wt-branch', wt, head)

    expect(await indexCommittedFiles(wt, head)).toEqual({ ok: true, value: ['README.md'] })
    const read = await readCommittedFiles(wt, head, ['README.md'])
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value[0]?.content).toBe('main-content\n')
  })

  it('非法 commit 字符串返回 WORKSPACE_ERROR', async () => {
    const repo = await initRepo()
    for (const bad of ['HEAD', 'main', 'abc123', '../etc', 'z'.repeat(40)]) {
      const idx = await indexCommittedFiles(repo, bad)
      expect(idx.ok, bad).toBe(false)
      if (!idx.ok) expect(idx.error.kind, bad).toBe('WORKSPACE_ERROR')

      const read = await readCommittedFiles(repo, bad, ['README.md'])
      expect(read.ok, bad).toBe(false)
      if (!read.ok) expect(read.error.kind, bad).toBe('WORKSPACE_ERROR')
    }
  })
})
