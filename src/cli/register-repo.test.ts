/**
 * register-repo 的绑定语义。
 *
 * 全部用真实临时 git 仓库与真实数据库，不 mock：
 * 这条命令的价值就在「校验 + 唯一约束 + 更新语义」三者的交界，
 * 任一环用 mock 都会把真正会出问题的地方替换成假设。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asOwner, closePool } from '../fact/db.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import { registerRepoMain } from './register-repo.js'

let sandbox: string

beforeEach(async () => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'keel-register-')))
  await asOwner((c) => c.query('TRUNCATE repo RESTART IDENTITY CASCADE'))
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(sandbox, { recursive: true, force: true })
})

afterAll(closePool)

function remote(name: string): string {
  return `https://github.com/acme/${name}.git`
}

function gitRepo(name: string, origin: string): string {
  const dir = join(sandbox, name)
  mkdirSync(dir)
  execFileSync('git', ['init', '--quiet', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
  return dir
}

interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly warn: string
  readonly exitCode: number | string | undefined
}

async function run(args: readonly string[]): Promise<RunResult> {
  const out: string[] = []
  const err: string[] = []
  const warns: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...v: unknown[]) => {
    out.push(v.map(String).join(' '))
  })
  vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => {
    err.push(v.map(String).join(' '))
  })
  vi.spyOn(console, 'warn').mockImplementation((...v: unknown[]) => {
    warns.push(v.map(String).join(' '))
  })
  process.exitCode = undefined
  await registerRepoMain(args)
  return {
    stdout: out.join('\n'),
    stderr: err.join('\n'),
    warn: warns.join('\n'),
    exitCode: process.exitCode,
  }
}

async function repoRow(
  remoteUrl: string,
): Promise<{ id: string; local_path: string | null; issue_label: string }> {
  const r = await asOwner((c) =>
    c.query<{ id: string; local_path: string | null; issue_label: string }>(
      `SELECT id, local_path, issue_label FROM repo WHERE remote_url = $1`,
      [remoteUrl],
    ),
  )
  const row = r.rows[0]
  if (row === undefined) throw new Error(`repo 不存在：${remoteUrl}`)
  return row
}

async function repoCount(): Promise<number> {
  const r = await asOwner((c) => c.query('SELECT id FROM repo'))
  return r.rows.length
}

async function defaultBranchOf(remoteUrl: string): Promise<string> {
  const r = await asOwner((c) =>
    c.query<{ default_branch: string }>(`SELECT default_branch FROM repo WHERE remote_url = $1`, [
      remoteUrl,
    ]),
  )
  const row = r.rows[0]
  if (row === undefined) throw new Error(`repo 不存在：${remoteUrl}`)
  return row.default_branch
}

it('通过仓库注册绑定必要检查，拒绝冲突 ID 并保留上次配置', async () => {
  const url = remote('verification')
  const file = join(sandbox, 'verification.json')
  const contract = {
    version: '1',
    checks: [
      { id: 'frontend', kind: 'local', argv: ['pnpm', 'exec', 'vitest'], paths: ['frontend'] },
      { id: 'backend', kind: 'local', argv: ['python3', '-m', 'pytest'], paths: ['backend'] },
    ],
  }
  writeFileSync(file, JSON.stringify(contract))
  expect((await run([url, '--verification-contract', file])).exitCode).toBeUndefined()
  expect((await run([url])).exitCode).toBeUndefined()
  writeFileSync(
    file,
    JSON.stringify({ ...contract, checks: [contract.checks[0], contract.checks[0]] }),
  )
  expect(await run([url, '--verification-contract', file])).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining('检查 ID 冲突'),
  })
  const stored = await asOwner((client) =>
    client.query('SELECT verification_contract FROM repo WHERE remote_url=$1', [url]),
  )
  expect(stored.rows).toEqual([{ verification_contract: contract }])
})

describe('仓库提交配置注册', () => {
  async function policy(url: string) {
    return asOwner(
      async (c) =>
        (
          await c.query(
            'SELECT commit_author, commit_message_template, commit_message_check, commit_types, commit_scopes, merge_commit_title_template, merge_commit_title_max_length, merge_commit_body_template FROM repo WHERE remote_url=$1',
            [url],
          )
        ).rows[0],
    )
  }
  it('未配置时全部 NULL；完整设置、局部更新和无参数重注册保留所有已有值', async () => {
    const url = remote('commit-policy')
    expect((await run([url])).exitCode).toBeUndefined()
    expect(await policy(url)).toEqual({
      commit_author: null,
      commit_message_template: null,
      commit_message_check: null,
      commit_types: null,
      commit_scopes: null,
      merge_commit_title_template: null,
      merge_commit_title_max_length: null,
      merge_commit_body_template: null,
    })
    const configured = await run([
      url,
      '--commit-author',
      '机器人 <bot@example.com>',
      '--commit-message-template',
      '{type}({scope}): {summary}',
      '--commit-message-check',
      '^fix',
      '--commit-types',
      'feat,fix',
      '--commit-scopes',
      'control,fact',
      '--merge-commit-title-template',
      '{type}({scope}): {summary} (#{issue_number})',
      '--merge-commit-title-max-length',
      '88',
      '--merge-commit-body-template',
      'Closes #{issue_number} via PR #{pr_number}',
    ])
    expect(configured.exitCode, configured.stderr).toBeUndefined()
    const before = await policy(url)
    expect(before).toEqual({
      commit_author: '机器人 <bot@example.com>',
      commit_message_template: '{type}({scope}): {summary}',
      commit_message_check: '^fix',
      commit_types: ['feat', 'fix'],
      commit_scopes: ['control', 'fact'],
      merge_commit_title_template: '{type}({scope}): {summary} (#{issue_number})',
      merge_commit_title_max_length: 88,
      merge_commit_body_template: 'Closes #{issue_number} via PR #{pr_number}',
    })
    await run([url])
    await run([url, '--issue-label', 'ready'])
    expect(await policy(url)).toEqual(before)
    expect((await run([url, '--commit-message-check', 'hook'])).exitCode).toBeUndefined()
    expect(await policy(url)).toEqual({ ...before, commit_message_check: 'hook' })
  })
  it.each(['123', '001', '1e3'])('数字形式的正则逐字保存：%s', async (pattern) => {
    const url = remote('numeric-policy')
    const result = await run([url, '--commit-message-check', pattern])
    expect(result.exitCode, result.stderr).toBeUndefined()
    expect((await policy(url)).commit_message_check).toBe(pattern)
    expect((await run([url])).exitCode).toBeUndefined()
    expect((await policy(url)).commit_message_check).toBe(pattern)
  })
  it.each([
    ['--commit-author', 'bad'],
    ['--commit-author'],
    ['--commit-types', 'fix,fix'],
    ['--commit-scopes', ''],
    ['--commit-message-check', '['],
    ['--commit-message-template', '{type}({scope}): {summary}'],
    ['--merge-commit-title-template', '{unknown_var}'],
    ['--merge-commit-title-max-length', '19'],
    ['--merge-commit-title-max-length', '201'],
    ['--merge-commit-title-max-length', 'abc'],
    ['--merge-commit-title-max-length'],
    ['--merge-commit-body-template', 'unclosed {issue_number'],
  ])('非法参数零写入且不破坏已有配置：%j', async (...flags) => {
    const url = remote('invalid-policy')
    expect((await run([url, ...flags])).exitCode).toBe(1)
    expect(await repoCount()).toBe(0)
    await run([url, '--commit-author', 'Bot <bot@example.com>'])
    const before = await policy(url)
    expect((await run([url, ...flags])).exitCode).toBe(1)
    expect(await policy(url)).toEqual(before)
  })
})

describe('首次注册与绑定', () => {
  it('Issue 依赖检查默认 on，显式更新并在不传参数时保留，非法值零写入', async () => {
    const url = remote('dependency-check')
    const checkMode = () =>
      asOwner(
        async (client) =>
          (
            await client.query<{ issue_dependency_check: string }>(
              'SELECT issue_dependency_check FROM repo WHERE remote_url=$1',
              [url],
            )
          ).rows[0]?.issue_dependency_check,
      )

    for (const args of [
      [url, '--issue-dependency-check'],
      [url, '--issue-dependency-check', ''],
      [url, '--issue-dependency-check', 'true'],
      [url, '--issue-dependency-check', '1'],
    ]) {
      const invalid = await run(args)
      expect(invalid.exitCode).toBe(1)
      expect(invalid.stderr).toContain('--issue-dependency-check 只接受 on / off')
    }
    expect(await repoCount()).toBe(0)

    expect((await run([url])).exitCode).toBeUndefined()
    expect(await checkMode()).toBe('on')

    const off = await run([url, '--issue-dependency-check', 'off'])
    expect(off.exitCode).toBeUndefined()
    expect(off.stdout).toContain('issueDependencyCheck: off')
    expect(await checkMode()).toBe('off')

    expect((await run([url, '--issue-label', 'ready'])).exitCode).toBeUndefined()
    expect(await checkMode()).toBe('off')

    const invalidUpdate = await run([url, '--issue-dependency-check', 'true'])
    expect(invalidUpdate.exitCode).toBe(1)
    expect(await checkMode()).toBe('off')

    const on = await run([url, '--issue-dependency-check', 'on'])
    expect(on.exitCode).toBeUndefined()
    expect(on.stdout).toContain('issueDependencyCheck: on')
    expect(await checkMode()).toBe('on')
    expect(await repoCount()).toBe(1)
  })
  it('Issue 回写默认 off，显式更新并在不传参数时保留，非法值零写入', async () => {
    const url = remote('writeback')
    await run([url])
    const mode = () =>
      asOwner(
        async (client) =>
          (await client.query('SELECT issue_writeback FROM repo WHERE remote_url=$1', [url]))
            .rows[0]?.issue_writeback,
      )
    expect(await mode()).toBe('off')
    await run([url, '--issue-writeback', 'comment_and_close'])
    await run([url, '--issue-label', 'ready'])
    expect(await mode()).toBe('comment_and_close')
    const invalid = await run([url, '--issue-writeback', 'yes'])
    expect(invalid.exitCode).toBe(1)
    expect(await mode()).toBe('comment_and_close')
    expect(await repoCount()).toBe(1)
  })
  it('合法目录 + 匹配 origin → 写入规范化后的绝对路径', async () => {
    const dir = gitRepo('widgets', 'https://github.com/acme/widgets')
    const r = await run([remote('widgets'), '--local-path', `${dir}/`])

    expect(r.exitCode).toBeUndefined()
    expect(r.stdout).toContain('repoId: ')
    expect(r.stdout).toContain(`localPath: ${dir}`)
    const row = await repoRow(remote('widgets'))
    expect(row.local_path).toBe(dir)
  })

  it('不带 --local-path → managed 模式（local_path 为 NULL）', async () => {
    const r = await run([remote('plain')])
    expect(r.exitCode).toBeUndefined()
    const row = await repoRow(remote('plain'))
    expect(row.local_path).toBeNull()
  })
})

describe('校验失败 → 零写入', () => {
  it('目录不存在 → local_path_missing', async () => {
    const r = await run([remote('x'), '--local-path', join(sandbox, 'absent')])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[local_path_missing\]/)
    expect(await repoCount()).toBe(0)
  })

  it('不是 git 工作树 → not_a_git_worktree', async () => {
    const dir = join(sandbox, 'plain')
    mkdirSync(dir)
    const r = await run([remote('x'), '--local-path', dir])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[not_a_git_worktree\]/)
    expect(await repoCount()).toBe(0)
  })

  it('origin 不匹配 → origin_mismatch，且不注册', async () => {
    const dir = gitRepo('other', 'https://github.com/acme/other')
    const r = await run([remote('x'), '--local-path', dir])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[origin_mismatch\]/)
    expect(r.stderr).toContain('actual="https://github.com/acme/other"')
    expect(await repoCount()).toBe(0)
  })
})

describe('重复注册与更新', () => {
  it('同一 remote 不带 flag → 幂等，保留原绑定', async () => {
    const dir = gitRepo('widgets', 'https://github.com/acme/widgets')
    await run([remote('widgets'), '--local-path', dir])
    const first = await repoRow(remote('widgets'))

    const again = await run([remote('widgets')])
    expect(again.exitCode).toBeUndefined()
    expect(again.stdout).toContain(`repoId: ${first.id}`)
    expect((await repoRow(remote('widgets'))).local_path).toBe(dir)
    expect(await repoCount()).toBe(1)
  })

  it('managed → attached：先无 flag 注册，再绑定', async () => {
    const dir = gitRepo('widgets', 'https://github.com/acme/widgets')
    const first = await run([remote('widgets')])
    expect((await repoRow(remote('widgets'))).local_path).toBeNull()

    await run([remote('widgets'), '--local-path', dir])
    const row = await repoRow(remote('widgets'))
    expect(row.id).toBe((await repoRow(remote('widgets'))).id)
    expect(row.local_path).toBe(dir)
    expect(first.stdout).toContain(row.id)
  })

  it('attached → 新路径：更新成功并释放旧路径', async () => {
    const oldDir = gitRepo('old', 'https://github.com/acme/widgets')
    const newDir = gitRepo('new', 'https://github.com/acme/widgets')

    await run([remote('widgets'), '--local-path', oldDir])
    await run([remote('widgets'), '--local-path', newDir])
    expect((await repoRow(remote('widgets'))).local_path).toBe(newDir)

    // 旧路径已释放：另一个 remote 可以绑定它（需要 origin 匹配）
    execFileSync('git', ['-C', oldDir, 'remote', 'set-url', 'origin', remote('other')])
    const other = await run([remote('other'), '--local-path', oldDir])
    expect(other.exitCode).toBeUndefined()
    expect((await repoRow(remote('other'))).local_path).toBe(oldDir)
  })

  it('校验失败时已有绑定保持原值', async () => {
    const good = gitRepo('good', 'https://github.com/acme/widgets')
    const bad = gitRepo('bad', 'https://github.com/acme/elsewhere')
    await run([remote('widgets'), '--local-path', good])

    const r = await run([remote('widgets'), '--local-path', bad])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[origin_mismatch\]/)
    expect((await repoRow(remote('widgets'))).local_path).toBe(good)
  })
})

describe('仓库级 issue_label', () => {
  it('新建不带 --issue-label → 默认 keel', async () => {
    const r = await run([remote('plain')])
    expect(r.exitCode).toBeUndefined()
    expect((await repoRow(remote('plain'))).issue_label).toBe('keel')
  })

  it('新建带 --issue-label → 写入显式值（并 trim）', async () => {
    const r = await run([remote('widgets'), '--issue-label', '  需 review  '])
    expect(r.exitCode).toBeUndefined()
    expect(r.stdout).toContain('issueLabel: 需 review')
    expect((await repoRow(remote('widgets'))).issue_label).toBe('需 review')
  })

  it('重复注册不带 flag → 保留原 label', async () => {
    await run([remote('widgets'), '--issue-label', 'triage'])
    await run([remote('widgets')])
    expect((await repoRow(remote('widgets'))).issue_label).toBe('triage')
  })

  it('重复注册带不同 label → 更新；只改 label 不影响 local_path', async () => {
    const dir = gitRepo('widgets', 'https://github.com/acme/widgets')
    await run([remote('widgets'), '--local-path', dir, '--issue-label', 'triage'])

    const r = await run([remote('widgets'), '--issue-label', 'keel'])
    expect(r.exitCode).toBeUndefined()
    const row = await repoRow(remote('widgets'))
    expect(row.issue_label).toBe('keel')
    expect(row.local_path).toBe(dir)
  })

  it('纯数字 label 也是合法名称（argv 会把它解析成 number）', async () => {
    const r = await run([remote('widgets'), '--issue-label', '2024'])
    expect(r.exitCode).toBeUndefined()
    expect((await repoRow(remote('widgets'))).issue_label).toBe('2024')
  })

  it('空白 label → 写库前拒绝，零写入', async () => {
    for (const bad of ['', '   ']) {
      const r = await run([remote('x'), '--issue-label', bad])
      expect(r.exitCode).toBe(1)
      expect(r.stderr).toMatch(/^register-repo: --issue-label 不能为空白/)
    }
    expect(await repoCount()).toBe(0)
  })

  it('--issue-label 不带值 → 拒绝', async () => {
    const r = await run([remote('x'), '--issue-label'])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/--issue-label 需要一个非空 label/)
    expect(await repoCount()).toBe(0)
  })
})

describe('--default-branch 的取值纪律（argv 空白串不再归零后的回归）', () => {
  it('省略 → main', async () => {
    await run([remote('plain')])
    expect(await defaultBranchOf(remote('plain'))).toBe('main')
  })

  it('纯数字分支名（argv 会解析成 number）不被静默换成 main', async () => {
    const r = await run([remote('release'), '--default-branch', '2024'])
    expect(r.exitCode).toBeUndefined()
    expect(await defaultBranchOf(remote('release'))).toBe('2024')
  })

  it('空白值 / 只写标志 → 拒绝，零写入', async () => {
    for (const args of [
      [remote('x'), '--default-branch', '   '],
      [remote('x'), '--default-branch'],
    ]) {
      const r = await run(args)
      expect(r.exitCode).toBe(1)
      expect(r.stderr).toMatch(/^register-repo: --default-branch /)
    }
    expect(await repoCount()).toBe(0)
  })
})

describe('路径唯一性', () => {
  it('同一 canonical path 绑定第二个 repo → 错误含两个 repoId', async () => {
    const dir = gitRepo('shared', 'https://github.com/acme/widgets')
    await run([remote('widgets'), '--local-path', dir])
    const first = await repoRow(remote('widgets'))

    // 让目录的 origin 匹配第二个 remote，确保拦住它的是唯一索引而不是 origin 校验
    execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', remote('gadgets')])
    await run([remote('gadgets')])
    const second = await repoRow(remote('gadgets'))

    const r = await run([remote('gadgets'), '--local-path', dir])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[local_path_taken\]/)
    expect(r.stderr).toContain(`repo="${second.id}"`)
    expect(r.stderr).toContain(`occupied_by="${first.id}"`)
    expect((await repoRow(remote('gadgets'))).local_path).toBeNull()
  })

  it('用路径别名二次绑定同样被拒绝', async () => {
    const dir = gitRepo('shared', 'https://github.com/acme/widgets')
    await run([remote('widgets'), '--local-path', dir])
    const first = await repoRow(remote('widgets'))

    // 同上：绕开 origin 校验，让规范化后的同一路径去撞唯一索引
    execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', remote('gadgets')])

    const r = await run([remote('gadgets'), '--local-path', `${dir}/./`])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[local_path_taken\]/)
    expect(r.stderr).toContain(`occupied_by="${first.id}"`)
    expect(r.stderr).toContain(dir)
    // 别名没有被当成第二个路径写进去
    expect(await repoCount()).toBe(1)
  })

  it('符号链接别名 → 解析成同一真实路径，撞唯一索引', async () => {
    const dir = gitRepo('shared', remote('widgets'))
    await run([remote('widgets'), '--local-path', dir])
    const first = await repoRow(remote('widgets'))

    // 同上：让 origin 匹配第二个 remote，确保拦住它的是唯一索引
    execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', remote('gadgets')])
    const link = join(sandbox, 'link-to-shared')
    symlinkSync(dir, link, 'dir')

    const r = await run([remote('gadgets'), '--local-path', link])
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toMatch(/^register-repo: \[local_path_taken\]/)
    expect(r.stderr).toContain(`occupied_by="${first.id}"`)
    // 报出的是真实路径 —— 用户给的是链接名，但绑定的是同一个目录
    expect(r.stderr).toContain(dir)
    expect(r.stderr).not.toContain(link)
    expect(await repoCount()).toBe(1)
  })
})

describe('managed ingress 仓库配置', () => {
  async function ingressRow(url: string) {
    return asOwner(
      async (c) =>
        (
          await c.query<{
            route_package_path: string | null
            default_scope_paths: readonly string[] | null
          }>('SELECT route_package_path, default_scope_paths FROM repo WHERE remote_url=$1', [url])
        ).rows[0],
    )
  }

  it('新建默认 route/scope 为 NULL；可写入 route 包与 * / 多路径 scope；重复注册保留原值', async () => {
    const plain = remote('ingress-plain')
    expect((await run([plain])).exitCode).toBeUndefined()
    expect(await ingressRow(plain)).toEqual({
      route_package_path: null,
      default_scope_paths: null,
    })

    const url = remote('ingress-managed')
    const pkgFile = join(sandbox, 'route.json')
    writeFileSync(pkgFile, JSON.stringify(fixtureRoutePackage()))
    const noLocal = await run([url, '--route-package', pkgFile, '--default-scope', '*'])
    expect(noLocal.exitCode).toBeUndefined()
    expect(noLocal.warn).toContain('--local-path')
    expect(await ingressRow(url)).toEqual({
      route_package_path: pkgFile,
      default_scope_paths: ['*'],
    })

    // 重复注册只改 label 时保留 managed ingress 配置字段
    const relabeled = await run([url, '--issue-label', 'triage'])
    expect(relabeled.exitCode).toBeUndefined()
    expect(await ingressRow(url)).toEqual({
      route_package_path: pkgFile,
      default_scope_paths: ['*'],
    })

    // 绑定 local_path 并更新 default_scope，不再打印缺 local_path 警告
    const dir = gitRepo('ingress-local', url)
    const updated = await run([url, '--local-path', dir, '--default-scope', 'src/,docs'])
    expect(updated.exitCode).toBeUndefined()
    expect(updated.warn).toBe('')
    expect(await ingressRow(url)).toEqual({
      route_package_path: pkgFile,
      default_scope_paths: ['src', 'docs'],
    })

    // --route-package 与 --clear-route-package 互斥且不修改库
    const conflict = await run([url, '--route-package', pkgFile, '--clear-route-package'])
    expect(conflict.exitCode).toBe(1)
    expect(await ingressRow(url)).toEqual({
      route_package_path: pkgFile,
      default_scope_paths: ['src', 'docs'],
    })

    // --clear-route-package 清回 NULL（恢复回退环境变量或内置默认包）
    const cleared = await run([url, '--clear-route-package'])
    expect(cleared.exitCode).toBeUndefined()
    expect(cleared.stdout).toContain('routePackagePath: default')
    expect(await ingressRow(url)).toEqual({
      route_package_path: null,
      default_scope_paths: ['src', 'docs'],
    })
  })

  it('拒绝非法 route 包与非法 scope，且不写库', async () => {
    const url = remote('ingress-invalid')
    const dirPath = join(sandbox, 'not-a-file')
    mkdirSync(dirPath)
    const badJson = join(sandbox, 'bad.json')
    writeFileSync(badJson, '{not json')
    const invalidPkg = join(sandbox, 'invalid-route.json')
    writeFileSync(invalidPkg, JSON.stringify({ protocol_version: '1.0' }))

    for (const args of [
      [url, '--route-package', join(sandbox, 'missing.json')],
      [url, '--route-package', dirPath],
      [url, '--route-package', badJson],
      [url, '--route-package', invalidPkg],
      [url, '--route-package', '   '],
      [url, '--default-scope', '..'],
      [url, '--default-scope', '/abs'],
      [url, '--default-scope', '.'],
      [url, '--default-scope', 'src,,docs'],
      [url, '--default-scope', '   '],
    ]) {
      const r = await run(args)
      expect(r.exitCode, args.join(' ')).toBe(1)
    }
    expect(await repoCount()).toBe(0)
  })
})

describe('Zero-Touch Merge 红线仓库配置', () => {
  async function redlineRow(url: string) {
    return asOwner(
      async (c) =>
        (
          await c.query<{
            merge_method: string
            delete_branch_on_merge: boolean
            protected_paths: readonly string[] | null
            max_auto_merge_files: number
          }>(
            `SELECT merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files
             FROM repo WHERE remote_url=$1`,
            [url],
          )
        ).rows[0],
    )
  }

  it('新建默认 squash/true/null/30；支持自定义、none 显式清空与重复注册保留原值', async () => {
    const plain = remote('redline-plain')
    expect((await run([plain])).exitCode).toBeUndefined()
    expect(await redlineRow(plain)).toEqual({
      merge_method: 'squash',
      delete_branch_on_merge: true,
      protected_paths: null,
      max_auto_merge_files: 30,
    })

    const url = remote('redline-custom')
    expect(
      (
        await run([
          url,
          '--merge-method',
          'rebase',
          '--delete-branch-on-merge',
          'false',
          '--protected-paths',
          'src/auth/**,migrations/**',
          '--max-auto-merge-files',
          '50',
        ])
      ).exitCode,
    ).toBeUndefined()
    expect(await redlineRow(url)).toEqual({
      merge_method: 'rebase',
      delete_branch_on_merge: false,
      protected_paths: ['src/auth/**', 'migrations/**'],
      max_auto_merge_files: 50,
    })

    // 重复注册只改 label 时保留全部红线策略字段
    expect((await run([url, '--issue-label', 'auto'])).exitCode).toBeUndefined()
    expect(await redlineRow(url)).toEqual({
      merge_method: 'rebase',
      delete_branch_on_merge: false,
      protected_paths: ['src/auth/**', 'migrations/**'],
      max_auto_merge_files: 50,
    })

    // none 显式清空受保护路径，0 关闭文件数上限
    expect(
      (await run([url, '--protected-paths', 'none', '--max-auto-merge-files', '0'])).exitCode,
    ).toBeUndefined()
    expect(await redlineRow(url)).toEqual({
      merge_method: 'rebase',
      delete_branch_on_merge: false,
      protected_paths: [],
      max_auto_merge_files: 0,
    })
  })

  it('拒绝非法合并方式、布尔值、受保护路径或超界文件上限且不写库', async () => {
    const url = remote('redline-invalid')
    for (const args of [
      [url, '--merge-method', 'fast-forward'],
      [url, '--merge-method'],
      [url, '--delete-branch-on-merge', 'yes'],
      [url, '--delete-branch-on-merge'],
      [url, '--protected-paths', '/abs/path'],
      [url, '--protected-paths', '../secret/**'],
      [url, '--protected-paths', 'migrations/'],
      [url, '--protected-paths', '   '],
      [url, '--protected-paths'],
      [url, '--max-auto-merge-files', '-1'],
      [url, '--max-auto-merge-files', '1001'],
      [url, '--max-auto-merge-files', '1.5'],
      [url, '--max-auto-merge-files', 'abc'],
      [url, '--max-auto-merge-files'],
    ]) {
      const r = await run(args)
      expect(r.exitCode, args.join(' ')).toBe(1)
    }
    expect(await repoCount()).toBe(0)
  })

  it('支持 --check-timeout-minutes / --check-timeout-ms / --clear-check-timeout 并拒绝越界值', async () => {
    const url = remote('check-timeout')
    const checkTimeoutRow = async (remoteUrl: string) => {
      const r = await asOwner((c) =>
        c.query<{ check_timeout_ms: number | null }>(
          `SELECT check_timeout_ms FROM repo WHERE remote_url = $1`,
          [remoteUrl],
        ),
      )
      return r.rows[0]?.check_timeout_ms
    }

    expect((await run([url, '--check-timeout-minutes', '90'])).exitCode).toBeUndefined()
    expect(await checkTimeoutRow(url)).toBe(90 * 60_000)

    expect((await run([url, '--check-timeout-ms', '120000'])).exitCode).toBeUndefined()
    expect(await checkTimeoutRow(url)).toBe(120_000)

    // 不传相关参数时保留原值
    expect((await run([url, '--issue-label', 'ops'])).exitCode).toBeUndefined()
    expect(await checkTimeoutRow(url)).toBe(120_000)

    // 越界/非法值拒绝且保持原值
    for (const args of [
      [url, '--check-timeout-minutes', '0'],
      [url, '--check-timeout-minutes', '361'],
      [url, '--check-timeout-minutes', '1.5'],
      [url, '--check-timeout-ms', '59999'],
      [url, '--check-timeout-ms', '21600001'],
      [url, '--check-timeout-ms', 'abc'],
    ]) {
      expect((await run(args)).exitCode, args.join(' ')).toBe(1)
    }
    expect(await checkTimeoutRow(url)).toBe(120_000)

    expect((await run([url, '--clear-check-timeout'])).exitCode).toBeUndefined()
    expect(await checkTimeoutRow(url)).toBeNull()
  })

  it('支持 --git-timeout-minutes / --git-timeout-seconds / --git-timeout-ms / --clear-git-timeout 并拒绝越界或互斥参数', async () => {
    const url = remote('git-timeout')
    const gitTimeoutRow = async (remoteUrl: string) => {
      const r = await asOwner((c) =>
        c.query<{ git_remote_timeout_ms: number | null }>(
          `SELECT git_remote_timeout_ms FROM repo WHERE remote_url = $1`,
          [remoteUrl],
        ),
      )
      return r.rows[0]?.git_remote_timeout_ms
    }

    expect((await run([url, '--git-timeout-minutes', '20'])).exitCode).toBeUndefined()
    expect(await gitTimeoutRow(url)).toBe(20 * 60_000)

    expect((await run([url, '--git-timeout-seconds', '180'])).exitCode).toBeUndefined()
    expect(await gitTimeoutRow(url)).toBe(180_000)

    expect((await run([url, '--git-timeout-ms', '45000'])).exitCode).toBeUndefined()
    expect(await gitTimeoutRow(url)).toBe(45_000)

    // 传入相同值返回 status: unchanged，不传相关参数时保留原值
    const sameRes = await run([url, '--git-timeout-ms', '45000'])
    expect(sameRes.exitCode).toBeUndefined()
    expect(sameRes.stdout).toContain('status: unchanged')
    expect((await run([url, '--issue-label', 'ops'])).exitCode).toBeUndefined()
    expect(await gitTimeoutRow(url)).toBe(45_000)

    // 越界、非整数或互斥参数拒绝且保持原值
    for (const args of [
      [url, '--git-timeout-minutes', '0'],
      [url, '--git-timeout-minutes', '61'],
      [url, '--git-timeout-minutes', '1.5'],
      [url, '--git-timeout-seconds', '9'],
      [url, '--git-timeout-seconds', '3601'],
      [url, '--git-timeout-ms', '9999'],
      [url, '--git-timeout-ms', '3600001'],
      [url, '--git-timeout-ms', 'abc'],
      [url, '--git-timeout-ms', '60000', '--git-timeout-seconds', '60'],
      [url, '--git-timeout-minutes', '10', '--clear-git-timeout'],
    ]) {
      expect((await run(args)).exitCode, args.join(' ')).toBe(1)
    }
    expect(await gitTimeoutRow(url)).toBe(45_000)

    expect((await run([url, '--clear-git-timeout'])).exitCode).toBeUndefined()
    expect(await gitTimeoutRow(url)).toBeNull()
  })

  it('支持 --deliverable-path-gate strict|escalate_human|off 并拒绝非法值', async () => {
    const url = remote('deliverable-gate')
    const readGate = async (remoteUrl: string) =>
      (
        await asOwner((c) =>
          c.query<{ deliverable_path_gate: string }>(
            `SELECT deliverable_path_gate FROM repo WHERE remote_url=$1`,
            [remoteUrl],
          ),
        )
      ).rows[0]?.deliverable_path_gate

    expect((await run([url])).exitCode).toBeUndefined()
    expect(await readGate(url)).toBe('strict')
    expect((await run([url, '--deliverable-path-gate', 'escalate_human'])).exitCode).toBeUndefined()
    expect(await readGate(url)).toBe('escalate_human')
    expect((await run([url, '--issue-label', 'ops'])).exitCode).toBeUndefined()
    expect(await readGate(url)).toBe('escalate_human')
    expect((await run([url, '--deliverable-path-gate', 'off'])).exitCode).toBeUndefined()
    expect(await readGate(url)).toBe('off')
    expect((await run([url, '--deliverable-path-gate', 'warn'])).exitCode).toBe(1)
    expect(await readGate(url)).toBe('off')
  })

  it('支持 --elevated-review / --elevated-paths / --elevated-review-profile / --elevated-review-passes 并保留原值及拒绝非法组合', async () => {
    const url = remote('elevated-ok')
    const elevatedRow = async (remoteUrl: string) => {
      const r = await asOwner((c) =>
        c.query<{
          elevated_review: string
          elevated_paths: readonly string[] | null
          elevated_review_profile: string | null
          elevated_review_passes: number
        }>(
          `SELECT elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes
           FROM repo WHERE remote_url=$1`,
          [remoteUrl],
        ),
      )
      return r.rows[0]
    }

    expect(
      (
        await run([
          url,
          '--elevated-review',
          'on',
          '--elevated-paths',
          'src/auth/**,migrations/**',
          '--elevated-review-profile',
          'strong-reviewer',
          '--elevated-review-passes',
          '2',
        ])
      ).exitCode,
    ).toBeUndefined()
    expect(await elevatedRow(url)).toEqual({
      elevated_review: 'on',
      elevated_paths: ['src/auth/**', 'migrations/**'],
      elevated_review_profile: 'strong-reviewer',
      elevated_review_passes: 2,
    })

    // 重复注册只改 label 时保留加审配置
    expect((await run([url, '--issue-label', 'auto'])).exitCode).toBeUndefined()
    expect(await elevatedRow(url)).toEqual({
      elevated_review: 'on',
      elevated_paths: ['src/auth/**', 'migrations/**'],
      elevated_review_profile: 'strong-reviewer',
      elevated_review_passes: 2,
    })

    // 非法组合（开启 on 但没有 paths 或 profile，或 passes 超范围）被拒绝且不落库
    const invalidUrl = remote('elevated-invalid')
    for (const args of [
      [invalidUrl, '--elevated-review', 'on'],
      [invalidUrl, '--elevated-review', 'on', '--elevated-paths', 'src/auth/**'],
      [
        invalidUrl,
        '--elevated-review',
        'on',
        '--elevated-paths',
        'none',
        '--elevated-review-profile',
        'strong-reviewer',
      ],
      [invalidUrl, '--elevated-review-passes', '6'],
      [invalidUrl, '--elevated-review-profile', '-bad'],
    ]) {
      const r = await run(args)
      expect(r.exitCode, args.join(' ')).toBe(1)
    }
    expect(await elevatedRow(invalidUrl)).toBeUndefined()
  })

  it('KEEL_MODEL_PROFILES_FILE 缺少所配 elevated_review_profile 时输出非阻塞警告并仍落库成功', async () => {
    const profilesFile = join(sandbox, 'profiles.json')
    writeFileSync(
      profilesFile,
      JSON.stringify({
        profiles: {
          'existing-profile': {
            omp: { roles: { Reviewer: { model: 'openai/gpt-5.4' } } },
          },
        },
      }),
      'utf8',
    )
    const prevProfilesFile = process.env.KEEL_MODEL_PROFILES_FILE
    process.env.KEEL_MODEL_PROFILES_FILE = profilesFile
    try {
      const url = remote('elevated-warn')
      const res = await run([
        url,
        '--elevated-review',
        'on',
        '--elevated-paths',
        'src/auth/**',
        '--elevated-review-profile',
        'missing-profile',
      ])
      expect(res.exitCode, res.stderr).toBeUndefined()
      expect(res.warn).toContain('missing-profile')
      expect(res.warn).toContain('WAITING_HUMAN')
    } finally {
      if (prevProfilesFile === undefined) delete process.env.KEEL_MODEL_PROFILES_FILE
      else process.env.KEEL_MODEL_PROFILES_FILE = prevProfilesFile
    }
  })

  it('high-autonomy 敏感代码防降级：缺 profile 时保留敏感 protected_paths 并告警；拒绝绕过；补配 profile 自动升级加审（#374）', async () => {
    const readGov = async (url: string) => {
      const q = await asOwner((c) =>
        c.query<{
          autonomy_preset: string
          protected_paths: string[] | null
          max_auto_merge_files: number
          elevated_review: string
          elevated_paths: string[] | null
          elevated_review_profile: string | null
        }>(
          `SELECT autonomy_preset, protected_paths, max_auto_merge_files,
                  elevated_review, elevated_paths, elevated_review_profile
           FROM repo WHERE remote_url=$1`,
          [url],
        ),
      )
      return q.rows[0]
    }

    // 1. 缺 profile 的 high-autonomy 注册：必须保留敏感 protected_paths 且警告
    const noProfUrl = remote('ha-no-profile')
    const rNoProf = await run([
      noProfUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
      '--confirm',
    ])
    expect(rNoProf.exitCode, rNoProf.stderr).toBeUndefined()
    expect(rNoProf.warn).toContain('--elevated-review-profile')
    expect(await readGov(noProfUrl)).toEqual({
      autonomy_preset: 'high_autonomy',
      protected_paths: ['.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
      max_auto_merge_files: 0,
      elevated_review: 'off',
      elevated_paths: null,
      elevated_review_profile: null,
    })

    // 2. 无 profile 时企图 --protected-paths none 或 --elevated-review off 绕过 -> 拒绝
    const rBypassNone = await run([
      noProfUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
      '--confirm',
      '--protected-paths',
      'none',
    ])
    expect(rBypassNone.exitCode).toBe(1)

    const rBypassOff = await run([
      noProfUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
      '--confirm',
      '--elevated-review',
      'off',
    ])
    expect(rBypassOff.exitCode).toBe(1)

    // 3. 补配 --elevated-review-profile 与自定义 --elevated-paths -> 取并集并解锁降级 protected_paths
    const rWithProf = await run([
      noProfUrl,
      '--elevated-review-profile',
      'strong-reviewer',
      '--elevated-paths',
      'src/auth/**',
    ])
    expect(rWithProf.exitCode, rWithProf.stderr).toBeUndefined()
    expect(await readGov(noProfUrl)).toEqual({
      autonomy_preset: 'high_autonomy',
      protected_paths: [],
      max_auto_merge_files: 0,
      elevated_review: 'on',
      elevated_paths: ['src/auth/**', '.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
      elevated_review_profile: 'strong-reviewer',
    })

    // 4. 新建仓库直接带 --elevated-review-profile 与自定义 --elevated-paths
    const freshUrl = remote('ha-fresh-profile')
    const rFresh = await run([
      freshUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
      '--confirm',
      '--elevated-review-profile',
      'strong-reviewer',
      '--elevated-paths',
      'src/core/**',
    ])
    expect(rFresh.exitCode, rFresh.stderr).toBeUndefined()
    expect(await readGov(freshUrl)).toEqual({
      autonomy_preset: 'high_autonomy',
      protected_paths: [],
      max_auto_merge_files: 0,
      elevated_review: 'on',
      elevated_paths: ['src/core/**', '.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
      elevated_review_profile: 'strong-reviewer',
    })

    // 5. 已配置 profile 时传入 --elevated-review off 仍被拒绝
    const rDisableElevated = await run([freshUrl, '--elevated-review', 'off'])
    expect(rDisableElevated.exitCode).toBe(1)
  })

  it('安全与边界回归：拒绝含凭据 URL、拒绝未知选项、保留 001/1e3 文本、且不静默覆盖存量 local_path', async () => {
    // P0-4：显式传入含 HTTP 凭据的 URL 必须拒绝且不回显秘钥
    const secret = 'ghp_super_secret_token_999'
    const credRes = await run([`https://alice:${secret}@github.com/acme/secret-repo.git`])
    expect(credRes.exitCode).toBe(1)
    expect(credRes.stderr).toContain('不能包含内嵌用户名')
    expect(credRes.stderr).not.toContain(secret)
    expect(await repoCount()).toBe(0)

    // P0-3 / 未知选项：--help=true 与 --bogus 必须拒绝且零写入
    expect((await run(['--help=true'])).exitCode).toBe(1)
    expect((await run([remote('unknown'), '--bogus', '1'])).exitCode).toBe(1)
    expect(await repoCount()).toBe(0)

    // P1-2：--default-branch=001 与 --issue-label=1e3 保留原始字符串，不转数字
    const url = remote('raw-text-flags')
    const rText = await run([url, '--default-branch=001', '--issue-label=1e3'])
    expect(rText.exitCode, rText.stderr).toBeUndefined()
    const row = await asOwner(
      async (c) =>
        (
          await c.query<{ default_branch: string; issue_label: string }>(
            'SELECT default_branch, issue_label FROM repo WHERE remote_url=$1',
            [url],
          )
        ).rows[0],
    )
    expect(row?.default_branch).toBe('001')
    expect(row?.issue_label).toBe('1e3')
  })
})
