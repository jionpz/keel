import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ok } from '../contracts/errors.js'
import { evaluateTrial } from '../control/trial.js'
import { DEFAULT_SANDBOX_EXEC } from '../execution/isolation/os-sandbox.js'
import { collectDoctorReport, type DoctorDeps } from './doctor.js'

const NOW = '2026-11-11T00:00:00.000Z'
const MODEL = 'deployment/doctor-model'

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    now: () => NOW,
    env: { KEEL_MODEL: MODEL },
    piModels: () => ({
      providers: {
        magpie: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [{ id: MODEL }],
        },
      },
    }),
    platform: 'linux',
    arch: 'arm64',
    nodeVersion: 'v24.14.1',
    database: async () => ({
      status: 'ready',
      worker_health_ready: true,
      trial_schema_ready: true,
      detail: null,
    }),
    githubToken: async () => 'token-is-not-in-report',
    elevatedReviewRepos: async () => [],
    trial: async () =>
      ok(
        evaluateTrial({
          observed_at: NOW,
          trial: null,
          metrics: {
            delegated_decisions: 0,
            human_confirmed_decisions: 0,
            owner_required_decisions: 0,
            denied_decisions: 0,
            completed_tasks: 0,
            open_questions: 0,
            uncertain_actions: 0,
            dead_letter_actions: 0,
            by_project: [],
          },
        }),
      ),
    run: (bin, args) => {
      if (args[0] === '--version') return { ok: true, output: `${bin} 1.2.3\n` }
      if (bin === 'claude' && args[0] === 'auth') {
        return { ok: true, output: '{"loggedIn":true}' }
      }
      if (bin === 'pi' && args[0] === 'auth') {
        return { ok: true, output: '{"status":"ready"}' }
      }
      if (bin === 'omp' && args[0] === 'models') {
        return {
          ok: true,
          output: JSON.stringify({
            models: [{ selector: MODEL }],
          }),
        }
      }
      return { ok: true, output: 'git version 2.50.0' }
    },
    ...over,
  }
}

describe('JT-07 doctor', () => {
  it('Pi 按注册模型选择本机 provider，模型 ID 中的斜杠不被误拆', async () => {
    const base = deps({ platform: 'darwin' })
    const authCalls: string[][] = []
    const report = await collectDoctorReport(
      'pi',
      {
        ...base,
        run: (bin, args) => {
          if (bin === 'pi' && args[0] === 'auth') {
            authCalls.push([...args])
            return {
              ok: args[3] === 'magpie',
              output: JSON.stringify({ status: args[3] === 'magpie' ? 'ready' : 'not_ready' }),
            }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      },
      'ticket',
    )
    expect(report.ok).toBe(true)
    expect(authCalls).toEqual([
      ['auth', 'check', '--provider', 'magpie', '--model', MODEL, '--json', '--no-refresh'],
    ])
    expect(report.harnesses.find((entry) => entry.id === 'pi')?.credentials.status).toBe('ready')
  })

  it('Pi 未注册模型或只有外网 provider 时阻断，不探测猜测出的凭据', async () => {
    for (const models of [
      { providers: {} },
      { providers: { external: { baseUrl: 'https://example.invalid', models: [{ id: MODEL }] } } },
    ]) {
      const report = await collectDoctorReport(
        'pi',
        deps({ platform: 'darwin', piModels: () => models }),
        'ticket',
      )
      expect(report.ok).toBe(false)
      expect(report.blockers.join('\n')).toContain('Pi managed 模型配置不可用')
    }
  })

  it('Linux 缺少 bwrap 时阻断并给出安装指引，同时保留读取与凭据状态', async () => {
    const base = deps({ platform: 'linux' })
    const report = await collectDoctorReport('omp', {
      ...base,
      run: (bin, args) => {
        if (bin === 'bwrap' || bin === '/usr/bin/bwrap') {
          return { ok: false, output: '', errorCode: 'ENOENT' }
        }
        return base.run?.(bin, args) ?? { ok: false, output: '' }
      },
    })
    expect(report.ok).toBe(false)
    expect(report.scope).toBe('full')
    expect(report.managed_read.supported).toBe(true)
    expect(report.managed_write.supported).toBe(false)
    expect(report.blockers.join('\n')).toContain('bubblewrap')
    expect(report.github.credential).toBe('available')
    const omp = report.harnesses.find((harness) => harness.id === 'omp')
    expect(omp?.verification).toBe('native-live')
    expect(omp?.credentials.status).toBe('unknown')
    expect(report.warnings.join('\n')).toContain('凭据未验证')
    expect(JSON.stringify(report)).not.toContain('token-is-not-in-report')
  })

  it('OMP 的目录探测识别带推理强度的模型引用', async () => {
    const model = `${MODEL}:max`
    const report = await collectDoctorReport('omp', deps({ env: { KEEL_MODEL: model } }))
    expect(report.harnesses.find((harness) => harness.id === 'omp')?.credentials).toEqual({
      status: 'unknown',
      method: `OMP 模型目录含 ${model}；凭据未读取`,
    })
  })

  it('Linux userns/AppArmor 受限时准确诊断阻断原因', async () => {
    const base = deps({ platform: 'linux' })
    const report = await collectDoctorReport('omp', {
      ...base,
      run: (bin, args) => {
        if (bin === 'bwrap') {
          return {
            ok: false,
            output: '',
            stderr: 'bwrap: setting up uid map: Permission denied',
          }
        }
        return base.run?.(bin, args) ?? { ok: false, output: '' }
      },
    })
    expect(report.ok).toBe(false)
    expect(report.managed_write.supported).toBe(false)
    expect(report.blockers.join('\n')).toContain('user namespace')
  })

  it('Linux bwrap 可用时 full 范围就绪，后端为 linux-bwrap', async () => {
    const report = await collectDoctorReport('omp', deps({ platform: 'linux', arch: 'x64' }))
    expect(report.ok).toBe(true)
    expect(report.managed_read.supported).toBe(true)
    expect(report.managed_write).toMatchObject({
      supported: true,
      backend: 'linux-bwrap',
    })
    expect(report.blockers).toEqual([])
  })

  it('不支持的平台（如 win32）在 full 范围阻断并告警', async () => {
    const report = await collectDoctorReport('omp', deps({ platform: 'win32' }))
    expect(report.ok).toBe(false)
    expect(report.managed_write.supported).toBe(false)
    expect(report.warnings.join('\n')).toContain('macOS sandbox-exec 与 Linux bubblewrap')
  })

  it('macOS full 范围同时就绪 managed_read 与 managed_write，无平台互斥警告', async () => {
    const report = await collectDoctorReport('omp', deps({ platform: 'darwin', arch: 'arm64' }))
    expect(report.ok).toBe(true)
    expect(report.scope).toBe('full')
    expect(report.managed_read.supported).toBe(true)
    expect(report.managed_write.supported).toBe(true)
    expect(report.blockers).toEqual([])
    expect(report.warnings.join('\n')).not.toContain('当前没有完整范围就绪的平台')
  })

  it('macOS ticket 范围也报告 Git 快照读取与写沙箱均可用', async () => {
    const report = await collectDoctorReport(
      'omp',
      deps({ platform: 'darwin', arch: 'arm64' }),
      'ticket',
    )
    expect(report.ok).toBe(true)
    expect(report.scope).toBe('ticket')
    expect(report.managed_read.supported).toBe(true)
    expect(report.managed_write).toMatchObject({
      supported: true,
      backend: 'macos-sandbox-exec',
    })
    expect(report.blockers).toEqual([])
  })

  it('git 不可用时 managed_read 标记为不支持且在 full 范围阻断', async () => {
    const base = deps({ platform: 'darwin', arch: 'arm64' })
    const report = await collectDoctorReport('omp', {
      ...base,
      run: (bin, args) => {
        if (bin === 'git') return { ok: false, output: '' }
        return base.run?.(bin, args) ?? { ok: false, output: '' }
      },
    })
    expect(report.ok).toBe(false)
    expect(report.managed_read.supported).toBe(false)
    expect(report.blockers.join('\n')).toContain('managed_read')
  })

  it('sandbox-exec 无法启动时 macOS ticket 范围也阻断', async () => {
    const base = deps({ platform: 'darwin', arch: 'arm64' })
    const report = await collectDoctorReport(
      'omp',
      {
        ...base,
        run: (bin, args) => {
          if (bin === DEFAULT_SANDBOX_EXEC) return { ok: false, output: '' }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      },
      'ticket',
    )
    expect(report.ok).toBe(false)
    expect(report.managed_write.supported).toBe(false)
    expect(report.blockers.join('\n')).toContain('sandbox-exec')
  })

  it('Claude 没有原生 live 证据时保持 blocked', async () => {
    const report = await collectDoctorReport('claude', deps())
    expect(report.ok).toBe(false)
    expect(report.blockers.join('\n')).toContain('原生 live 验收')
    const claude = report.harnesses.find((harness) => harness.id === 'claude')
    expect(claude?.verification).toBe('deterministic-only')
    expect(claude?.credentials.status).toBe('ready')
  })

  it('已停止的试运行明确提示重新开始，不误报为样本不足', async () => {
    const report = await collectDoctorReport(
      'omp',
      deps({
        trial: async () =>
          ok(
            evaluateTrial({
              observed_at: NOW,
              trial: {
                id: 'trial-1',
                started_at: '2026-11-01T00:00:00.000Z',
                ended_at: '2026-11-08T00:00:00.000Z',
                stop_reason: 'owner stopped',
                note: null,
                project_ids: ['p1', 'p2'],
              },
              metrics: {
                delegated_decisions: 30,
                human_confirmed_decisions: 0,
                owner_required_decisions: 0,
                denied_decisions: 0,
                completed_tasks: 5,
                open_questions: 0,
                uncertain_actions: 0,
                dead_letter_actions: 0,
                by_project: [],
              },
            }),
          ),
      }),
    )
    expect(report.warnings.join('\n')).toContain('已停止')
  })

  it('Pi 凭据缺失与 GitHub 凭据缺失都进入明确 blocker', async () => {
    const report = await collectDoctorReport(
      'pi',
      deps({
        env: { KEEL_MODEL: MODEL },
        githubToken: async () => undefined,
        run: (bin, args) => {
          if (args[0] === '--version') return { ok: true, output: `${bin} 1.2.3\n` }
          if (bin === 'pi' && args[0] === 'auth') {
            return { ok: true, output: '{"status":"not_ready"}' }
          }
          if (bin === 'omp' && args[0] === 'models') {
            return { ok: true, output: '{"models":[]}' }
          }
          return { ok: true, output: '' }
        },
      }),
    )
    expect(report.ok).toBe(false)
    expect(report.blockers.join('\n')).toContain('Pi')
    expect(report.blockers.join('\n')).toContain('GitHub 凭据')
  })

  it('数据库未就绪时不读取试运行，也不把空数据解释成健康', async () => {
    const report = await collectDoctorReport(
      'omp',
      deps({
        database: async () => ({
          status: 'unavailable',
          worker_health_ready: false,
          trial_schema_ready: false,
          detail: 'postgres://secret@example/db connection refused',
        }),
        trial: async () => {
          throw new Error('不应读取试运行')
        },
      }),
    )
    expect(report.ok).toBe(false)
    expect(report.trial).toBeNull()
    expect(report.database.detail).toBe('postgres://*** connection refused')
    expect(report.blockers.join('\n')).toContain('createdb keel_dev && keel-migrate')
  })

  it('开启 elevated_review 的仓库加审 profile 缺失时在 doctor 中阻断，配置有效时通过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-doctor-elevated-'))
    try {
      const profilesFile = join(dir, 'profiles.json')
      writeFileSync(
        profilesFile,
        JSON.stringify({
          profiles: {
            'strong-reviewer': {
              omp: {
                roles: { Reviewer: { model: 'openai/gpt-5.4' } },
              },
            },
          },
        }),
        'utf8',
      )

      const blocked = await collectDoctorReport(
        'omp',
        deps({
          platform: 'darwin',
          arch: 'arm64',
          env: { KEEL_MODEL: MODEL, KEEL_MODEL_PROFILES_FILE: profilesFile },
          elevatedReviewRepos: async () => [
            {
              repoId: 'repo-1',
              remoteUrl: 'https://github.com/acme/auth.git',
              profile: 'missing-profile',
            },
          ],
        }),
      )
      expect(blocked.ok).toBe(false)
      expect(blocked.blockers.join('\n')).toContain('https://github.com/acme/auth.git')
      expect(blocked.blockers.join('\n')).toContain('missing-profile')

      const ready = await collectDoctorReport(
        'omp',
        deps({
          platform: 'darwin',
          arch: 'arm64',
          env: { KEEL_MODEL: MODEL, KEEL_MODEL_PROFILES_FILE: profilesFile },
          elevatedReviewRepos: async () => [
            {
              repoId: 'repo-1',
              remoteUrl: 'https://github.com/acme/auth.git',
              profile: 'strong-reviewer',
            },
          ],
        }),
      )
      expect(ready.ok).toBe(true)
      expect(ready.blockers).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
