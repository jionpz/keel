import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { collectDoctorReport, type DoctorDeps } from './doctor.js'

const NOW = '2026-11-11T00:00:00.000Z'
const MODEL = 'deployment/doctor-model'
const EMPTY_HOME = mkdtempSync(join(tmpdir(), 'keel-doctor-home-'))

afterAll(() => {
  rmSync(EMPTY_HOME, { recursive: true, force: true })
})

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    now: () => NOW,
    homeDir: EMPTY_HOME,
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
      detail: null,
    }),
    githubToken: async () => 'token-is-not-in-report',
    elevatedReviewRepos: async () => [],
    run: (bin, args) => {
      if (args[0] === '--version') {
        return { ok: true, output: bin === 'git' ? 'git version 2.34.1\n' : `${bin} 1.2.3\n` }
      }
      if (bin === 'claude' && args[0] === 'auth') {
        return { ok: true, output: '{"loggedIn":true}' }
      }
      if (bin === 'codex' && args[0] === 'login') {
        return { ok: true, output: 'Logged in using ChatGPT\n' }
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
  it('Pi 支持本机与外网 provider；未注册模型仍阻断', async () => {
    const base = deps({ platform: 'darwin' })
    const authCalls: string[][] = []
    const report = await collectDoctorReport(
      'pi',
      {
        ...base,
        piModels: () => ({
          providers: {
            external: { baseUrl: 'https://example.invalid', models: [{ id: MODEL }] },
          },
        }),
        run: (bin, args) => {
          if (bin === 'pi' && args[0] === 'auth') {
            authCalls.push([...args])
            return {
              ok: args[3] === 'external',
              output: JSON.stringify({ status: args[3] === 'external' ? 'ready' : 'not_ready' }),
            }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      },
      'ticket',
    )
    expect(report.ok).toBe(true)
    expect(authCalls).toEqual([
      ['auth', 'check', '--provider', 'external', '--model', MODEL, '--json', '--no-refresh'],
    ])
    expect(report.harnesses.find((entry) => entry.id === 'pi')?.credentials.status).toBe('ready')

    const unregistered = await collectDoctorReport(
      'pi',
      deps({ platform: 'darwin', piModels: () => ({ providers: {} }) }),
      'ticket',
    )
    expect(unregistered.ok).toBe(false)
    expect(unregistered.blockers.join('\n')).toContain('Pi 模型配置不可用')
  })

  it('Linux 宿主直连全范围就绪（backend=host）且不泄漏 GitHub token', async () => {
    const report = await collectDoctorReport('omp', deps({ platform: 'linux', arch: 'x64' }))
    expect(report.ok).toBe(true)
    expect(report.scope).toBe('full')
    expect(report.managed_read.supported).toBe(true)
    expect(report.managed_write).toMatchObject({
      supported: true,
      backend: 'host',
      isolation_level: 'trusted_host_same_uid',
    })
    expect(report.blockers).toEqual([])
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

  it('不支持的平台（如 win32）在 full 范围阻断并告警', async () => {
    const report = await collectDoctorReport('omp', deps({ platform: 'win32' }))
    expect(report.ok).toBe(false)
    expect(report.managed_write.supported).toBe(false)
    expect(report.warnings.join('\n')).toContain('macOS 与 Linux 宿主环境')
  })

  it('macOS full 范围与 ticket 范围均报告 backend=host 就绪', async () => {
    for (const scope of ['full', 'ticket'] as const) {
      const report = await collectDoctorReport(
        'omp',
        deps({ platform: 'darwin', arch: 'arm64' }),
        scope,
      )
      expect(report.ok).toBe(true)
      expect(report.scope).toBe(scope)
      expect(report.managed_read.supported).toBe(true)
      expect(report.managed_write).toMatchObject({
        supported: true,
        backend: 'host',
      })
      expect(report.blockers).toEqual([])
    }
  })

  it('git 不可用时 managed_read 与 managed_write 同时标记为不支持并阻断', async () => {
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
    expect(report.managed_write.supported).toBe(false)
    expect(report.blockers.join('\n')).toContain('managed_read')
    expect(report.blockers.join('\n')).toContain('managed_write')
  })

  it('Claude 与 Codex 只有 deterministic-only 时给出 warning 而不是阻塞 doctor', async () => {
    for (const harnessId of ['claude', 'codex'] as const) {
      const report = await collectDoctorReport(harnessId, deps({ platform: 'darwin' }))
      expect(report.ok).toBe(true)
      expect(report.blockers).toEqual([])
      expect(report.warnings.join('\n')).toContain('确定性契约测试证据')
      const entry = report.harnesses.find((h) => h.id === harnessId)
      expect(entry?.verification).toBe('deterministic-only')
      expect(entry?.credentials.status).toBe('ready')
    }
  })

  it('Codex 探测 OPENAI_API_KEY、codex login status 与 ~/.codex 配置告警（不泄漏秘钥）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'keel-codex-home-'))
    try {
      mkdirSync(join(home, '.codex', 'skills', 'my-skill'), { recursive: true })
      mkdirSync(join(home, '.agents', 'skills', 'shared-skill'), { recursive: true })
      writeFileSync(
        join(home, '.codex', 'config.toml'),
        `approval_mode = "auto-edit"\n[features]\nweb_search_request = true\n[mcp_servers.docs]\ncommand = "npx"\n[mcp_servers.docs.env]\nAPI_KEY = "sk-should-never-appear"\n`,
        'utf8',
      )
      writeFileSync(join(home, '.codex', 'hooks.json'), '{}', 'utf8')

      const base = deps({ homeDir: home, env: { KEEL_MODEL: MODEL } })
      const missingAuth = await collectDoctorReport('codex', {
        ...base,
        run: (bin, args) => {
          if (bin === 'codex' && args[0] === 'login') {
            return { ok: false, output: 'Not logged in\n' }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      })
      expect(missingAuth.ok).toBe(false)
      expect(missingAuth.blockers.join('\n')).toContain('Codex')
      const codex = missingAuth.harnesses.find((h) => h.id === 'codex')
      expect(codex?.credentials.status).toBe('missing')
      expect(codex?.config.config_present).toBe(true)
      expect(codex?.config.skills_count).toBe(2)
      expect(codex?.config.mcp_count).toBe(1)
      expect(codex?.config.hooks_configured).toBe(true)
      expect(codex?.config.hints.join('\n')).toContain('旧版配置键')
      expect(codex?.config.hints.join('\n')).toContain('codex login')
      expect(JSON.stringify(missingAuth)).not.toContain('sk-should-never-appear')

      const envAuth = await collectDoctorReport('codex', {
        ...base,
        env: { KEEL_MODEL: MODEL, OPENAI_API_KEY: 'sk-env-secret' },
      })
      expect(envAuth.ok).toBe(true)
      expect(envAuth.harnesses.find((h) => h.id === 'codex')?.credentials).toEqual({
        status: 'ready',
        method: 'OPENAI_API_KEY / CODEX_API_KEY',
      })
      expect(JSON.stringify(envAuth)).not.toContain('sk-env-secret')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('Pi 凭据缺失与 GitHub 凭据缺失都进入明确 blocker', async () => {
    const report = await collectDoctorReport(
      'pi',
      deps({
        env: { KEEL_MODEL: MODEL },
        githubToken: async () => undefined,
        run: (bin, args) => {
          if (args[0] === '--version') {
            return { ok: true, output: bin === 'git' ? 'git version 2.34.1\n' : `${bin} 1.2.3\n` }
          }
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

  it('数据库未就绪时不把空数据解释成健康', async () => {
    const report = await collectDoctorReport(
      'omp',
      deps({
        database: async () => ({
          status: 'unavailable',
          worker_health_ready: false,
          detail: 'postgres://secret@example/db connection refused',
        }),
      }),
    )
    expect(report.ok).toBe(false)
    expect(report.database.detail).toBe('postgres://*** connection refused')
    expect(report.blockers.join('\n')).toContain('KEEL_DATABASE_URL=')
    expect(report.blockers.join('\n')).toContain('keel-migrate up --allow-empty-init')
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

  it('Git 2.34.1（isolated_ort_worktree）判定就绪，低版本或缺失 git 阻断', async () => {
    const ok234 = await collectDoctorReport(
      'omp',
      deps({
        platform: 'linux',
        run: (bin, args) => {
          if (bin === 'git' && args[0] === '--version') {
            return { ok: true, output: 'git version 2.34.1\n' }
          }
          if (bin === 'omp' && args[0] === 'models') {
            return { ok: true, output: JSON.stringify({ models: [{ selector: MODEL }] }) }
          }
          return { ok: true, output: `${bin} 1.0.0\n` }
        },
      }),
    )
    expect(ok234.ok).toBe(true)
    expect(ok234.git_capability?.ready).toBe(true)
    expect(ok234.git_capability?.preferredMethod).toBe('isolated_ort_worktree')
    expect(ok234.blockers).toEqual([])

    const oldGit = await collectDoctorReport(
      'omp',
      deps({
        platform: 'linux',
        run: (bin, args) => {
          if (bin === 'git' && args[0] === '--version') {
            return { ok: true, output: 'git version 2.25.1\n' }
          }
          if (bin === 'omp' && args[0] === 'models') {
            return { ok: true, output: JSON.stringify({ models: [{ selector: MODEL }] }) }
          }
          return { ok: true, output: `${bin} 1.0.0\n` }
        },
      }),
    )
    expect(oldGit.ok).toBe(false)
    expect(oldGit.git_capability?.ready).toBe(false)
    expect(oldGit.blockers.join('\n')).toContain('2.34.1')
  })

  it('unparseable remote 携带凭据时在 blockers 中彻底脱敏', async () => {
    const report = await collectDoctorReport(
      'omp',
      deps({
        platform: 'linux',
        githubRepos: async () => [
          { remote_url: 'https://bot:synthetic_pw_999@not valid host/repo.git' },
        ],
      }),
    )
    expect(report.ok).toBe(false)
    expect(report.blockers.join('\n')).toContain('https://***@not valid host/repo.git')
    expect(report.blockers.join('\n')).not.toContain('synthetic_pw_999')
  })

  it('#487：使用 codex 且委托策略缺少 max_tokens 时给出 budget-observability 提示，已配 max_tokens 则不误报', async () => {
    const warnReport = await collectDoctorReport(
      'codex',
      deps({
        budgetPolicyRepos: async () => [
          { remote_url: 'https://github.com/acme/sub.git', max_cost_usd: null, max_tokens: null },
        ],
      }),
    )
    expect(warnReport.ok).toBe(true)
    expect(warnReport.warnings.join('\n')).toContain('[budget-observability]')

    const okReport = await collectDoctorReport(
      'codex',
      deps({
        budgetPolicyRepos: async () => [
          {
            remote_url: 'https://github.com/acme/sub.git',
            max_cost_usd: null,
            max_tokens: 500_000,
          },
        ],
      }),
    )
    expect(okReport.ok).toBe(true)
    expect(okReport.warnings.join('\n')).not.toContain('[budget-observability]')
  })

  it('识别 JStack v6/v7 各宿主插件与技能目录（过滤 Claude .orphaned_at 墓碑、未登记 v5 缓存与隐藏暂存目录）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'keel-doctor-jstack-v6-'))
    try {
      mkdirSync(join(home, '.config', 'opencode', 'skills', 'route'), { recursive: true })
      mkdirSync(join(home, '.config', 'opencode', 'jstack', 'pstack'), { recursive: true })
      mkdirSync(join(home, '.config', 'opencode', 'jstack', 'matt'), { recursive: true })
      mkdirSync(join(home, '.omp', 'plugins', 'cache', 'plugins', 'jstack___pstack___1.0.0'), {
        recursive: true,
      })
      mkdirSync(join(home, '.omp', 'plugins', 'cache', 'plugins', 'jstack___matt___1.0.0'), {
        recursive: true,
      })
      mkdirSync(join(home, '.omp', 'plugins', 'cache', 'plugins', 'jstack___flow___5.0.2'), {
        recursive: true,
      })
      mkdirSync(join(home, '.pi', 'agent', 'jstack', 'pstack'), { recursive: true })
      mkdirSync(join(home, '.pi', 'agent', 'jstack', 'matt'), { recursive: true })
      mkdirSync(join(home, '.claude', 'plugins', 'marketplaces', 'jstack'), { recursive: true })
      writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), '{}', 'utf8')
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'jstack', 'pstack', '7.5.0'), {
        recursive: true,
      })
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'jstack', 'pstack', '0.15.51'), {
        recursive: true,
      })
      writeFileSync(
        join(home, '.claude', 'plugins', 'cache', 'jstack', 'pstack', '0.15.51', '.orphaned_at'),
        '1798196409921\n',
        'utf8',
      )
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'jstack', 'matt', '7.5.0'), {
        recursive: true,
      })
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'jstack', 'jstack', '7.5.0'), {
        recursive: true,
      })
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'jstack', 'flow', '5.0.2'), {
        recursive: true,
      })
      mkdirSync(join(home, '.claude', 'plugins', 'cache', 'other', 'old-plugin', '1.0.0'), {
        recursive: true,
      })
      writeFileSync(
        join(home, '.claude', 'plugins', 'cache', 'other', 'old-plugin', '1.0.0', '.orphaned_at'),
        '1798196409921\n',
        'utf8',
      )
      mkdirSync(join(home, '.codex', 'plugins', '.jstack-marketplace', 'tmp'), {
        recursive: true,
      })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'jstack', 'pstack'), { recursive: true })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'jstack', 'matt'), { recursive: true })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'jstack', 'jstack'), { recursive: true })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'jstack', 'flow', '5.0.2'), {
        recursive: true,
      })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', 'jstack', 'spec', '1.3.2'), {
        recursive: true,
      })
      mkdirSync(join(home, '.codex', 'plugins', 'cache', '.jstack-marketplace', 'tmp'), {
        recursive: true,
      })

      const base = deps({ homeDir: home })
      const report = await collectDoctorReport('omp', {
        ...base,
        run: (bin, args) => {
          if (bin === 'opencode' && args[0] === '--version') {
            return { ok: true, output: '2.5.0\n' }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      })
      const byId = new Map(report.harnesses.map((entry) => [entry.id, entry]))
      expect(byId.get('opencode')?.config.skills_count).toBe(1)
      expect(byId.get('opencode')?.config.extensions_count).toBe(2)
      expect(byId.get('omp')?.config.extensions_count).toBe(2)
      expect(byId.get('pi')?.config.extensions_count).toBe(2)
      expect(byId.get('claude')?.config.extensions_count).toBe(3)
      expect(byId.get('codex')?.config.extensions_count).toBe(3)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('识别 JStack v7.4+ --harness agents 在 ~/.agents/skills 下建立的平铺相对软链技能', async () => {
    const home = mkdtempSync(join(tmpdir(), 'keel-doctor-jstack-v74-agents-'))
    try {
      mkdirSync(join(home, '.agents', 'jstack', 'route'), { recursive: true })
      mkdirSync(join(home, '.agents', 'jstack', 'pstack', 'skills', 'poteto-mode'), {
        recursive: true,
      })
      mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
      symlinkSync('../jstack/route', join(home, '.agents', 'skills', 'route'))
      symlinkSync(
        '../jstack/pstack/skills/poteto-mode',
        join(home, '.agents', 'skills', 'poteto-mode'),
      )

      const base = deps({ homeDir: home })
      const report = await collectDoctorReport('omp', {
        ...base,
        run: (bin, args) => {
          if (bin === 'opencode' && args[0] === '--version') {
            return { ok: true, output: '2.5.0\n' }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      })
      const byId = new Map(report.harnesses.map((entry) => [entry.id, entry]))
      expect(byId.get('omp')?.config.skills_count).toBe(2)
      expect(byId.get('pi')?.config.skills_count).toBe(2)
      expect(byId.get('codex')?.config.skills_count).toBe(2)
      expect(byId.get('opencode')?.config.skills_count).toBe(2)
      expect(byId.get('claude')?.config.skills_count).toBe(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('按宿主去重技能计数并给出 ~/.agents/skills 断链、here.md 失效路径与 codex/agents 重叠提示', async () => {
    const home = mkdtempSync(join(tmpdir(), 'keel-doctor-jstack-v75-hints-'))
    try {
      mkdirSync(join(home, '.agents', 'jstack', 'route'), { recursive: true })
      mkdirSync(join(home, '.agents', 'jstack', 'pstack', 'skills', 'poteto-mode'), {
        recursive: true,
      })
      mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
      symlinkSync('../jstack/route', join(home, '.agents', 'skills', 'route'))
      symlinkSync(
        '../jstack/pstack/skills/poteto-mode',
        join(home, '.agents', 'skills', 'poteto-mode'),
      )
      symlinkSync('../jstack/missing-skill', join(home, '.agents', 'skills', 'stale-skill'))
      writeFileSync(
        join(home, '.agents', 'jstack', 'route', 'here.md'),
        [
          '- 宿主：agents',
          '- 对照表：harness/agents.md',
          `- \`<pstack>\`：${join(home, '.agents', 'jstack', 'pstack')}`,
          `- \`<matt>\`：${join(home, '.agents', 'jstack', 'missing-matt')}`,
        ].join('\n'),
        'utf8',
      )

      mkdirSync(join(home, '.config', 'opencode', 'skills', 'route'), { recursive: true })

      const codexHereDir = join(
        home,
        '.codex',
        'plugins',
        '.jstack-marketplace',
        'jstack',
        'skills',
        'route',
      )
      mkdirSync(codexHereDir, { recursive: true })
      writeFileSync(
        join(codexHereDir, 'here.md'),
        [
          '- 宿主：codex',
          '- 对照表：harness/codex.md',
          `- \`<pstack>\`：${join(home, '.agents', 'jstack', 'pstack')}`,
          `- \`<matt>\`：${join(home, '.agents', 'jstack', 'missing-matt')}`,
        ].join('\n'),
        'utf8',
      )

      const base = deps({ homeDir: home })
      const report = await collectDoctorReport('omp', {
        ...base,
        run: (bin, args) => {
          if (bin === 'opencode' && args[0] === '--version') {
            return { ok: true, output: '2.5.0\n' }
          }
          return base.run?.(bin, args) ?? { ok: false, output: '' }
        },
      })
      const byId = new Map(report.harnesses.map((entry) => [entry.id, entry]))

      // 同名 route 在 opencode/skills 与 ~/.agents/skills 去重后为 2；失效软链 stale-skill 不计入
      expect(byId.get('opencode')?.config.skills_count).toBe(2)
      expect(byId.get('omp')?.config.skills_count).toBe(2)
      expect(byId.get('pi')?.config.skills_count).toBe(2)
      expect(byId.get('codex')?.config.skills_count).toBe(2)
      expect(byId.get('claude')?.config.skills_count).toBe(0)

      for (const id of ['opencode', 'omp', 'pi', 'codex'] as const) {
        const hintsText = byId.get(id)?.config.hints.join('\n') ?? ''
        expect(hintsText).toContain('~/.agents/skills 存在失效符号链接')
        expect(hintsText).toContain('here.md 指向的上游技能目录缺失')
      }
      expect(byId.get('claude')?.config.hints.join('\n') ?? '').not.toContain(
        '~/.agents/skills 存在失效符号链接',
      )
      expect(byId.get('claude')?.config.hints.join('\n') ?? '').not.toContain(
        'here.md 指向的上游技能目录缺失',
      )
      expect(byId.get('codex')?.config.hints.join('\n') ?? '').toContain(
        '同时启用了 JStack `--harness codex` 与 `--harness agents`',
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
