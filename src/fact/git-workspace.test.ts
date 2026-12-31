/**
 * GitWorkspace 测试 —— managed bare mirror 基线固定、HTTPS 传输认证脱敏与 per-repo 文件锁。
 */

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type GitExec, GitWorkspace, managedBaselineBranch } from './git-workspace.js'

let root: string
let origin: string
const repoId = 'r1'

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'keel-wt-')))
  origin = realpathSync(mkdtempSync(join(tmpdir(), 'keel-origin-')))
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: origin })
  execFileSync('git', ['config', 'user.email', 'o@test'], { cwd: origin })
  execFileSync('git', ['config', 'user.name', 'o'], { cwd: origin })
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: origin })
  writeFileSync(join(origin, 'README.md'), '# base\n')
  execFileSync('git', ['add', '.'], { cwd: origin })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: origin })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(origin, { recursive: true, force: true })
})

function headOf(dir: string): string {
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

const TOKEN = 'ghp_transport_injection_test'
const AUTH_B64 = Buffer.from(`oauth2:${TOKEN}`).toString('base64')

interface ExecCall {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv | undefined
}

async function withToken<T>(fn: () => Promise<T>): Promise<T> {
  const savedKeel = process.env.KEEL_GITHUB_TOKEN
  const savedGithub = process.env.GITHUB_TOKEN
  process.env.KEEL_GITHUB_TOKEN = TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    return await fn()
  } finally {
    if (savedKeel === undefined) delete process.env.KEEL_GITHUB_TOKEN
    else process.env.KEEL_GITHUB_TOKEN = savedKeel
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = savedGithub
  }
}

async function withNoToken<T>(fn: () => Promise<T>): Promise<T> {
  const savedKeel = process.env.KEEL_GITHUB_TOKEN
  const savedGithub = process.env.GITHUB_TOKEN
  delete process.env.KEEL_GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    return await fn()
  } finally {
    if (savedKeel === undefined) delete process.env.KEEL_GITHUB_TOKEN
    else process.env.KEEL_GITHUB_TOKEN = savedKeel
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = savedGithub
  }
}

function expectNoSecretInArgv(args: readonly string[]): void {
  const joined = args.join(' ')
  expect(joined).not.toContain(TOKEN)
  expect(joined).not.toContain(AUTH_B64)
}

describe('git 传输认证 · https 注入', () => {
  it('clone 携带 extraheader；token 只在 env 里，不进 argv，错误已脱敏', async () => {
    const calls: ExecCall[] = []
    const fake: GitExec = async (_file, args, opts) => {
      calls.push({ args: [...args], env: opts?.env })
      throw new Error(`fatal: could not read Username for 'https://github.com': ${TOKEN}`)
    }
    const g = new GitWorkspace({ root, exec: fake })

    await withToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.detail).not.toContain(TOKEN)
      expect(r.error.detail).not.toContain(AUTH_B64)
      expect(r.error.detail).toContain('***')
    })

    const clone = calls.find((c) => c.args.includes('clone'))
    expect(clone).toBeDefined()
    if (clone === undefined) return
    expect(clone.env?.GIT_CONFIG_COUNT).toBe('1')
    expect(clone.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader')
    expect(clone.env?.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${AUTH_B64}`)
    expectNoSecretInArgv(clone.args)
  })

  it('fetch 携带 extraheader；ssh remote 不注入', async () => {
    mkdirSync(join(root, 'repos'), { recursive: true })
    const bare = join(root, 'repos', `${repoId}.git`)
    execFileSync('git', ['clone', '-q', '--bare', `file://${origin}`, bare])

    const calls: ExecCall[] = []
    const sha = 'c'.repeat(40)
    const fake: GitExec = async (_file, args, opts) => {
      calls.push({ args: [...args], env: opts?.env })
      if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
      if (args.includes('fetch') || args.includes('update-ref')) return { stdout: '', stderr: '' }
      if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '' }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }
    const g = new GitWorkspace({ root, exec: fake })

    await withToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value.baseSha).toBe(sha)
    })

    const fetch = calls.find((c) => c.args.includes('fetch'))
    expect(fetch).toBeDefined()
    if (fetch === undefined) return
    expect(fetch.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader')
    expect(fetch.env?.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${AUTH_B64}`)
    expectNoSecretInArgv(fetch.args)

    calls.length = 0
    await withToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'ssh://git@github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(true)
    })
    const sshFetch = calls.find((c) => c.args.includes('fetch'))
    expect(sshFetch).toBeDefined()
    expect(sshFetch?.env).toBeUndefined()
  })

  it('无 token 时 https remote 也不传 env —— 调用形态兼容', async () => {
    mkdirSync(join(root, 'repos'), { recursive: true })
    const bare = join(root, 'repos', `${repoId}.git`)
    execFileSync('git', ['clone', '-q', '--bare', `file://${origin}`, bare])

    const calls: ExecCall[] = []
    const sha = 'd'.repeat(40)
    const fake: GitExec = async (_file, args, opts) => {
      calls.push({ args: [...args], env: opts?.env })
      if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
      if (args.includes('fetch') || args.includes('update-ref')) return { stdout: '', stderr: '' }
      if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '' }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }
    const g = new GitWorkspace({
      root,
      exec: fake,
      tokenResolver: async () => undefined,
    })

    await withNoToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(true)
    })

    const fetch = calls.find((c) => c.args.includes('fetch'))
    expect(fetch).toBeDefined()
    expect(fetch?.env).toBeUndefined()
  })

  it('无 env、token 来自 resolver（gh 登录态）时仍注入，且进入 secrets 脱敏集合', async () => {
    const ghToken = 'ghp_from_gh_login'
    const ghB64 = Buffer.from(`oauth2:${ghToken}`).toString('base64')
    const calls: ExecCall[] = []
    const fake: GitExec = async (_file, args, opts) => {
      calls.push({ args: [...args], env: opts?.env })
      throw new Error(
        `fatal: could not read Username for 'https://github.com': ${ghToken} (${ghB64})`,
      )
    }
    const hosts: string[] = []
    const g = new GitWorkspace({
      root,
      exec: fake,
      tokenResolver: async (host) => {
        hosts.push(host)
        return ghToken
      },
    })

    await withNoToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.detail).not.toContain(ghToken)
      expect(r.error.detail).not.toContain(ghB64)
      expect(r.error.detail).toContain('***')
    })

    expect(hosts).toEqual(['github.com'])
    const clone = calls.find((c) => c.args.includes('clone'))
    expect(clone?.env?.GIT_CONFIG_COUNT).toBe('1')
    expect(clone?.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader')
    expect(clone?.env?.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${ghB64}`)
    expect((clone?.args ?? []).join(' ')).not.toContain(ghToken)
    expect((clone?.args ?? []).join(' ')).not.toContain(ghB64)
  })

  it('resolver 按 host 缓存：两次 https 同步只解析一次；ssh remote 不触发解析', async () => {
    mkdirSync(join(root, 'repos'), { recursive: true })
    const bare = join(root, 'repos', `${repoId}.git`)
    execFileSync('git', ['clone', '-q', '--bare', `file://${origin}`, bare])

    const hosts: string[] = []
    const sha = 'e'.repeat(40)
    const fake: GitExec = async (_file, args) => {
      if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
      if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '' }
      return { stdout: '', stderr: '' }
    }
    const g = new GitWorkspace({
      root,
      exec: fake,
      tokenResolver: async (host) => {
        hosts.push(host)
        return 'cached-token'
      },
    })

    await withNoToken(async () => {
      expect(
        (
          await g.prepareManagedBaseline(
            repoId,
            'https://github.com/acme/widget.git',
            'main',
            randomUUID(),
          )
        ).ok,
      ).toBe(true)
      expect(
        (
          await g.prepareManagedBaseline(
            repoId,
            'https://github.com/acme/widget.git',
            'main',
            randomUUID(),
          )
        ).ok,
      ).toBe(true)
      expect(
        (
          await g.prepareManagedBaseline(
            repoId,
            'ssh://git@github.com/acme/widget.git',
            'main',
            randomUUID(),
          )
        ).ok,
      ).toBe(true)
    })

    expect(hosts).toEqual(['github.com'])
  })

  it('resolver 收到 hostname（不含端口），extraheader 的 authority 保留端口', async () => {
    mkdirSync(join(root, 'repos'), { recursive: true })
    execFileSync('git', [
      'clone',
      '-q',
      '--bare',
      `file://${origin}`,
      join(root, 'repos', `${repoId}.git`),
    ])

    const hosts: string[] = []
    const calls: ExecCall[] = []
    const fake: GitExec = async (_file, args, opts) => {
      calls.push({ args: [...args], env: opts?.env })
      if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
      if (args.includes('rev-parse')) return { stdout: `${'f'.repeat(40)}\n`, stderr: '' }
      return { stdout: '', stderr: '' }
    }
    const g = new GitWorkspace({
      root,
      exec: fake,
      tokenResolver: async (host) => {
        hosts.push(host)
        return 'ghes-token'
      },
    })

    await withNoToken(async () => {
      expect(
        (
          await g.prepareManagedBaseline(
            repoId,
            'https://github.example.com:8443/acme/widget.git',
            'main',
            randomUUID(),
          )
        ).ok,
      ).toBe(true)
    })

    expect(hosts).toEqual(['github.example.com'])
    const fetch = calls.find((c) => c.args.includes('fetch'))
    expect(fetch?.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.example.com:8443/.extraheader')
    expect(fetch?.env?.GIT_CONFIG_VALUE_0).toBe(
      `AUTHORIZATION: basic ${Buffer.from('oauth2:ghes-token').toString('base64')}`,
    )
  })

  it('fetch 失败的 stderr 也脱敏 —— fetch_failed 不泄漏明文或 base64', async () => {
    mkdirSync(join(root, 'repos'), { recursive: true })
    const bare = join(root, 'repos', `${repoId}.git`)
    execFileSync('git', ['clone', '-q', '--bare', `file://${origin}`, bare])

    const fake: GitExec = async (_file, args) => {
      if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
      if (args.includes('fetch')) {
        const e = new Error('Command failed') as Error & { stderr?: string }
        e.stderr = `${TOKEN} fatal: Authentication failed for header=AUTHORIZATION: basic ${AUTH_B64}`
        throw e
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }
    const g = new GitWorkspace({ root, exec: fake })

    await withToken(async () => {
      const r = await g.prepareManagedBaseline(
        repoId,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.detail).toMatch(/^\[fetch_failed\]/)
      expect(r.error.detail).not.toContain(TOKEN)
      expect(r.error.detail).not.toContain(AUTH_B64)
      expect(r.error.detail).toContain('***')
    })
  })
})

describe('managed baseline mirror', () => {
  it('同步远端分支并按 workflowId 独立固定与释放基线引用', async () => {
    const bareOrigin = realpathSync(mkdtempSync(join(tmpdir(), 'keel-bare-origin-')))
    const seedClone = realpathSync(mkdtempSync(join(tmpdir(), 'keel-seed-clone-')))
    try {
      execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bareOrigin])
      execFileSync('git', ['clone', '-q', bareOrigin, seedClone])
      execFileSync('git', ['config', 'user.email', 'o@test'], { cwd: seedClone })
      execFileSync('git', ['config', 'user.name', 'o'], { cwd: seedClone })
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: seedClone })
      writeFileSync(join(seedClone, 'a.txt'), 'c1\n')
      execFileSync('git', ['add', '.'], { cwd: seedClone })
      execFileSync('git', ['commit', '-q', '-m', 'c1'], { cwd: seedClone })
      const c1 = headOf(seedClone)
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seedClone })

      const g = new GitWorkspace({ root })
      const wf1 = randomUUID()
      const first = await g.prepareManagedBaseline(repoId, `file://${bareOrigin}`, 'main', wf1)
      expect(first.ok).toBe(true)
      if (!first.ok) return
      expect(first.value.baseSha).toBe(c1)
      expect(first.value.gitDir).toBe(g.managedMirrorPath(repoId))
      expect(first.value.pinBranch).toBe(managedBaselineBranch(wf1))
      const pin1Ref = `refs/heads/${first.value.pinBranch}`
      expect(
        execFileSync('git', ['-C', first.value.gitDir, 'rev-parse', pin1Ref], {
          encoding: 'utf8',
        }).trim(),
      ).toBe(c1)

      writeFileSync(join(seedClone, 'b.txt'), 'c2\n')
      execFileSync('git', ['add', '.'], { cwd: seedClone })
      execFileSync('git', ['commit', '-q', '-m', 'c2'], { cwd: seedClone })
      const c2 = headOf(seedClone)
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seedClone })

      const wf2 = randomUUID()
      const second = await g.prepareManagedBaseline(repoId, `file://${bareOrigin}`, 'main', wf2)
      expect(second.ok).toBe(true)
      if (!second.ok) return
      expect(second.value.baseSha).toBe(c2)
      const pin2Ref = `refs/heads/${second.value.pinBranch}`
      expect(
        execFileSync('git', ['-C', second.value.gitDir, 'rev-parse', pin2Ref], {
          encoding: 'utf8',
        }).trim(),
      ).toBe(c2)
      expect(
        execFileSync('git', ['-C', second.value.gitDir, 'rev-parse', pin1Ref], {
          encoding: 'utf8',
        }).trim(),
      ).toBe(c1)

      await g.releaseManagedBaseline(repoId, wf1)
      expect(() =>
        execFileSync('git', ['-C', second.value.gitDir, 'show-ref', '--verify', pin1Ref]),
      ).toThrow()
      expect(
        execFileSync('git', ['-C', second.value.gitDir, 'rev-parse', pin2Ref], {
          encoding: 'utf8',
        }).trim(),
      ).toBe(c2)
    } finally {
      rmSync(bareOrigin, { recursive: true, force: true })
      rmSync(seedClone, { recursive: true, force: true })
    }
  })

  it('活跃持锁超时只引导只读查看；原持有者已退出则提示锁目录；释放后自动继续 (#305)', async () => {
    const bareOrigin = mkdtempSync(join(tmpdir(), 'keel-lock-vis-origin-'))
    const seedClone = mkdtempSync(join(tmpdir(), 'keel-lock-vis-seed-'))
    const lockRepoId = 'repo-lock-vis'
    try {
      execFileSync('git', ['init', '--bare', '-b', 'main', bareOrigin])
      execFileSync('git', ['clone', '-q', bareOrigin, seedClone])
      execFileSync('git', ['config', 'user.name', 'Keel Test'], { cwd: seedClone })
      execFileSync('git', ['config', 'user.email', 'keel@example.test'], { cwd: seedClone })
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: seedClone })
      writeFileSync(join(seedClone, 'a.txt'), 'init\n')
      execFileSync('git', ['add', '.'], { cwd: seedClone })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: seedClone })
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: seedClone })

      const locksDir = join(root, 'locks')
      const lockDir = join(locksDir, `repo-${lockRepoId}.lock`)
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        join(lockDir, 'owner.json'),
        JSON.stringify({
          pid: 24680,
          host: 'lock-host',
          started_at: new Date().toISOString(),
          op: 'managed-baseline',
        }),
      )

      const activeWorkspace = new GitWorkspace({
        root,
        lockOptions: {
          timeoutMs: 30,
          pollMs: 5,
          localHostname: () => 'lock-host',
          isPidAlive: (pid) => pid === 24680,
        },
      })
      const waitingRes = await activeWorkspace.prepareManagedBaseline(
        lockRepoId,
        `file://${bareOrigin}`,
        'main',
        randomUUID(),
      )
      expect(waitingRes.ok).toBe(false)
      if (!waitingRes.ok) {
        expect(waitingRes.error.detail).toContain('[lock_timeout]')
        expect(waitingRes.error.detail).toContain('alive=yes')
        expect(waitingRes.error.detail).toContain(lockDir)
        expect(waitingRes.error.detail).not.toContain('删除锁目录')
      }

      const deadWorkspace = new GitWorkspace({
        root,
        lockOptions: {
          timeoutMs: 30,
          pollMs: 5,
          localHostname: () => 'lock-host',
          isPidAlive: () => false,
        },
      })
      const orphanRes = await deadWorkspace.prepareManagedBaseline(
        lockRepoId,
        `file://${bareOrigin}`,
        'main',
        randomUUID(),
      )
      expect(orphanRes.ok).toBe(false)
      if (!orphanRes.ok) {
        expect(orphanRes.error.detail).toContain('[lock_timeout]')
        expect(orphanRes.error.detail).toContain('alive=no')
        expect(orphanRes.error.detail).toContain('pid=24680')
        expect(orphanRes.error.detail).toContain(lockDir)
      }

      rmSync(lockDir, { recursive: true, force: true })
      const resumedRes = await activeWorkspace.prepareManagedBaseline(
        lockRepoId,
        `file://${bareOrigin}`,
        'main',
        randomUUID(),
      )
      expect(resumedRes.ok).toBe(true)
    } finally {
      rmSync(bareOrigin, { recursive: true, force: true })
      rmSync(seedClone, { recursive: true, force: true })
    }
  })

  it('远端 fetch 传出 timeoutMs 与 nonInteractive 标记且保持无 token 时 env 兼容', async () => {
    const bareOrigin = mkdtempSync(join(tmpdir(), 'keel-git-remote-opts-'))
    const seedClone = mkdtempSync(join(tmpdir(), 'keel-git-remote-opts-seed-'))
    try {
      execFileSync('git', ['init', '-q', '--bare', bareOrigin])
      execFileSync('git', ['clone', '-q', bareOrigin, seedClone])
      execFileSync('git', ['-C', seedClone, 'config', 'user.email', 'test@example.com'])
      execFileSync('git', ['-C', seedClone, 'config', 'user.name', 'Test'])
      writeFileSync(join(seedClone, 'README.md'), 'hi\n')
      execFileSync('git', ['-C', seedClone, 'add', '.'])
      execFileSync('git', ['-C', seedClone, 'commit', '-q', '-m', 'init'])
      execFileSync('git', ['-C', seedClone, 'push', '-q', 'origin', 'HEAD:main'])

      mkdirSync(join(root, 'repos'), { recursive: true })
      const rid = randomUUID()
      const bare = join(root, 'repos', `${rid}.git`)
      execFileSync('git', ['clone', '-q', '--bare', `file://${bareOrigin}`, bare])

      const calls: {
        readonly args: readonly string[]
        readonly opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; nonInteractive?: boolean }
      }[] = []
      const sha = 'e'.repeat(40)
      const g = new GitWorkspace({
        root,
        remoteTimeoutMs: 45_000,
        tokenResolver: async () => undefined,
        exec: async (_file, args, opts) => {
          calls.push({ args: [...args], ...(opts === undefined ? {} : { opts }) })
          if (args.includes('--is-bare-repository')) return { stdout: 'true\n', stderr: '' }
          if (args.includes('fetch') || args.includes('update-ref'))
            return { stdout: '', stderr: '' }
          if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '' }
          throw new Error(`unexpected git call: ${args.join(' ')}`)
        },
      })

      const res = await g.prepareManagedBaseline(
        rid,
        'https://github.com/acme/widget.git',
        'main',
        randomUUID(),
      )
      expect(res.ok).toBe(true)
      const fetchCall = calls.find((c) => c.args.includes('fetch'))
      expect(fetchCall?.opts).toEqual({ timeoutMs: 45_000, nonInteractive: true })
      const revParseCall = calls.find((c) => c.args.includes('rev-parse'))
      expect(revParseCall?.opts).toBeUndefined()
    } finally {
      rmSync(bareOrigin, { recursive: true, force: true })
      rmSync(seedClone, { recursive: true, force: true })
    }
  })

  it('默认远端超时为 10 分钟，并支持 repoGitRemoteTimeoutMs > KEEL_GIT_REMOTE_TIMEOUT_MS 覆盖', async () => {
    const prevEnv = process.env.KEEL_GIT_REMOTE_TIMEOUT_MS
    const sha = 'f'.repeat(40)
    const captureFetchTimeout = async (
      wsOpts: ConstructorParameters<typeof GitWorkspace>[0],
    ): Promise<number | undefined> => {
      const rid = randomUUID()
      mkdirSync(join(root, 'repos'), { recursive: true })
      let observedTimeout: number | undefined
      const ws = new GitWorkspace({
        ...wsOpts,
        root,
        tokenResolver: async () => undefined,
        exec: async (_file, args, opts) => {
          if (args.includes('clone')) {
            observedTimeout = opts?.timeoutMs
            mkdirSync(args[args.length - 1] ?? '', { recursive: true })
            return { stdout: '', stderr: '' }
          }
          if (args.includes('fetch') || args.includes('update-ref')) {
            return { stdout: '', stderr: '' }
          }
          if (args.includes('rev-parse')) return { stdout: `${sha}\n`, stderr: '' }
          return { stdout: '', stderr: '' }
        },
      })
      const res = await ws.prepareManagedBaseline(
        rid,
        'https://github.com/acme/large-repo.git',
        'main',
        randomUUID(),
      )
      expect(res.ok).toBe(true)
      return observedTimeout
    }

    try {
      delete process.env.KEEL_GIT_REMOTE_TIMEOUT_MS
      expect(await captureFetchTimeout({})).toBe(600_000)

      process.env.KEEL_GIT_REMOTE_TIMEOUT_MS = '900000'
      expect(await captureFetchTimeout({})).toBe(900_000)
      expect(await captureFetchTimeout({ repoGitRemoteTimeoutMs: 1_200_000 })).toBe(1_200_000)
    } finally {
      if (prevEnv === undefined) delete process.env.KEEL_GIT_REMOTE_TIMEOUT_MS
      else process.env.KEEL_GIT_REMOTE_TIMEOUT_MS = prevEnv
    }
  })

  it('withManagedMirrorLock 串行化共享 bare mirror 操作，半成品裸仓库自动清理自愈且非裸工作树拒绝覆盖 (#721-5)', async () => {
    const badBare = join(root, 'repos', `${repoId}.git`)
    mkdirSync(badBare, { recursive: true })
    writeFileSync(join(badBare, 'partial.tmp'), 'interrupted clone\n')
    const g = new GitWorkspace({ root })
    const healed = await g.prepareManagedBaseline(repoId, `file://${origin}`, 'main', randomUUID())
    expect(healed.ok).toBe(true)

    const nonBareRepoId = `${repoId}-worktree`
    const nonBare = join(root, 'repos', `${nonBareRepoId}.git`)
    mkdirSync(join(nonBare, '.git'), { recursive: true })
    const failed = await g.prepareManagedBaseline(
      nonBareRepoId,
      `file://${origin}`,
      'main',
      randomUUID(),
    )
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.detail).toContain('[git_dir_invalid]')

    const locked = await g.withManagedMirrorLock(repoId, 'test-op', async () => ({
      ok: true,
      value: 'done',
    }))
    expect(locked).toEqual({ ok: true, value: 'done' })
  })
})
