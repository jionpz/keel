import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalProjectCheck } from '../contracts/project-verification.js'
import { projectCheckEnvironmentMatches } from '../execution/project-verification.js'
import { verifyProjectCommit } from './project-verification.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function fixture() {
  const workspace = mkdtempSync('/tmp/keel-verify-binding-')
  dirs.push(workspace)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', workspace, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()
  git('init', '-q')
  writeFileSync(join(workspace, 'fixture.txt'), 'source\n')
  git('add', 'fixture.txt')
  git(
    '-c',
    'user.name=Keel Test',
    '-c',
    'user.email=keel@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'baseline',
  )
  return { workspace, commit: git('rev-parse', 'HEAD'), timeoutMs: 10000 }
}

function local(id: string, script: string): LocalProjectCheck {
  return { id, kind: 'local', argv: [process.execPath, '-e', script] }
}

describe('绑定的本地项目检查', () => {
  it('记录同一执行环境，环境变化不复用，即使提交和指令没变', async () => {
    const checks = [
      local('configured-mode', "process.exitCode=process.env.KEEL_TEST_MODE==='on'?0:1"),
    ]
    const input = { ...fixture(), checks }
    vi.stubEnv('KEEL_TEST_MODE', 'on')
    const verified = await verifyProjectCommit(input)
    expect(verified).toMatchObject({ ok: true, value: { checks: [{ exit_code: 0 }] } })
    if (!verified.ok) throw verified.error
    expect(projectCheckEnvironmentMatches(checks, verified.value.environmentFingerprint)).toBe(true)
    expect(projectCheckEnvironmentMatches(checks, null)).toBe(false)
    vi.stubEnv('KEEL_TEST_MODE', 'off')
    expect(projectCheckEnvironmentMatches(checks, verified.value.environmentFingerprint)).toBe(
      false,
    )
    expect(await verifyProjectCommit(input)).toMatchObject({
      ok: true,
      value: { checks: [{ exit_code: 1 }] },
    })
  })

  it('正常未跟踪文件不拦截，但检查间不得改变受 Git 跟踪的候选', async () => {
    const input = fixture()
    const progress: number[] = []
    const checked = await verifyProjectCommit({
      ...input,
      checks: [
        local('build-output', "require('node:fs').writeFileSync('generated.tmp','artifact')"),
        local(
          'accidental-formatting',
          "require('node:fs').writeFileSync('fixture.txt','formatted')",
        ),
        local('unit-tests', "console.log('second test stage')"),
      ],
      onProgress: (event) => {
        if (event.phase === 'started') progress.push(event.step)
      },
    })
    expect(checked).toMatchObject({ ok: false, error: { kind: 'STALE_EVIDENCE' } })
    expect(progress).toEqual([0, 1])
  })

  it('无日志失败仍保留可用的非零退出证据', async () => {
    expect(
      await verifyProjectCommit({
        ...fixture(),
        checks: [local('silent-assertion', 'process.exitCode=1')],
      }),
    ).toMatchObject({
      ok: true,
      value: { checks: [{ id: 'silent-assertion', exit_code: 1, output_excerpt: '（无输出）' }] },
    })
  })

  it('长日志进入控制面后保留首因和末尾，且隐藏实际环境凭据', async () => {
    const secret = 'synthetic-credential-only-for-test'
    vi.stubEnv('KEEL_SYNTHETIC_SECRET', secret)
    const result = await verifyProjectCommit({
      ...fixture(),
      checks: [
        local(
          'long-log',
          "process.stdout.write('FIRST_CAUSE '+process.env.KEEL_SYNTHETIC_SECRET+'\\n'+'x'.repeat(18000)+'\\nWRAPPER_SUMMARY'); process.exitCode=1",
        ),
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw result.error
    const check = result.value.checks[0]
    expect(check?.output_excerpt).toContain('FIRST_CAUSE')
    expect(check?.output_excerpt).toContain('WRAPPER_SUMMARY')
    expect(check?.output_excerpt).not.toContain(secret)
    expect(Buffer.byteLength(check?.output_excerpt ?? '')).toBeLessThanOrEqual(16000)
  })
})
