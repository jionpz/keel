import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type IsolationPolicy, inspectWorkspaceIsolation } from './private-git.js'

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true })
  execFileSync('git', ['init', '-q', path])
}

describe('inspectWorkspaceIsolation', () => {
  let sandbox: string
  let policy: IsolationPolicy

  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'keel-private-git-')))
    policy = {
      hostHome: join(sandbox, 'home'),
      hostGhConfig: join(sandbox, 'home', '.config', 'gh'),
      hostSshDir: join(sandbox, 'home', '.ssh'),
      dockerSocket: join(sandbox, 'run', 'docker.sock'),
    }
    mkdirSync(policy.hostHome, { recursive: true })
    mkdirSync(policy.hostGhConfig, { recursive: true })
    mkdirSync(policy.hostSshDir, { recursive: true })
    mkdirSync(join(sandbox, 'run'), { recursive: true })
  })

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it('接受独立的 git 顶层', async () => {
    const workspace = join(sandbox, 'repo')
    initRepo(workspace)

    expect(await inspectWorkspaceIsolation(workspace, policy)).toEqual([])
  })

  it('接受共享临时根下的真实 git 顶层', async () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), 'keel-private-git-shared-'))
    try {
      const workspace = join(sharedRoot, 'repo')
      initRepo(workspace)

      expect(await inspectWorkspaceIsolation(workspace, policy)).toEqual([])
    } finally {
      rmSync(sharedRoot, { recursive: true, force: true })
    }
  })

  it('拒绝 ~/.ssh/task 与 ~/.config/gh/... 这类受保护路径后代', async () => {
    for (const workspace of [
      join(policy.hostSshDir, 'task'),
      join(policy.hostGhConfig, 'accounts', 'task'),
    ]) {
      mkdirSync(workspace, { recursive: true })
      const violations = await inspectWorkspaceIsolation(workspace, policy)
      expect(violations.some((v) => v.code === 'protected-workspace')).toBe(true)
    }
  })

  it('拒绝指向 SSH 目录的符号链接别名', async () => {
    const alias = join(sandbox, 'ssh-alias')
    symlinkSync(policy.hostSshDir, alias)

    const violations = await inspectWorkspaceIsolation(alias, policy)
    expect(violations.some((v) => v.code === 'workspace-symlink')).toBe(true)
    expect(violations.some((v) => v.code === 'protected-workspace')).toBe(true)
  })

  it('拒绝父 git 仓库中的普通子目录', async () => {
    const parent = join(sandbox, 'parent')
    const workspace = join(parent, 'nested')
    initRepo(parent)
    mkdirSync(workspace)

    const violations = await inspectWorkspaceIsolation(workspace, policy)
    expect(violations.some((v) => v.code === 'git-toplevel')).toBe(true)
  })

  it('拒绝不存在的路径或非 git 目录', async () => {
    const missing = join(sandbox, 'does-not-exist')
    expect(
      (await inspectWorkspaceIsolation(missing, policy)).some(
        (v) => v.code === 'workspace-realpath',
      ),
    ).toBe(true)

    const nonGit = join(sandbox, 'plain-dir')
    mkdirSync(nonGit)
    expect(
      (await inspectWorkspaceIsolation(nonGit, policy)).some((v) => v.code === 'git-toplevel'),
    ).toBe(true)
  })
})
