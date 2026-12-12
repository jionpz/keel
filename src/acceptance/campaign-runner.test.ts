import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../fact/db.js'
import {
  computeFrozenBaselineCohortDigest,
  summarizeFrozenBaselineCohort,
} from './baseline-cohort.js'
import {
  createInstalledAcceptanceScenarioExecutor,
  verifyExternalAcceptanceDatabaseSafety,
} from './campaign-executor.js'
import {
  computeCampaignOverallStatus,
  formatAcceptanceCampaignMarkdown,
  probeDefaultHarnessReadiness,
  runAcceptanceCampaign,
  selectCampaignScenarios,
  validateAcceptanceRepoTarget,
} from './campaign-runner.js'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('acceptance campaign runner (#391)', () => {
  it('所选场景全部通过才能签收；未知场景不能被静默忽略', () => {
    expect(computeCampaignOverallStatus([{ status: 'PASSED' }, { status: 'PASSED' }], [])).toBe(
      'PASSED',
    )
    expect(computeCampaignOverallStatus([{ status: 'PASSED' }, { status: 'NOT_RUN' }], [])).toBe(
      'INSUFFICIENT_SAMPLE',
    )
    expect(computeCampaignOverallStatus([{ status: 'INSUFFICIENT_SAMPLE' }], [])).toBe(
      'INSUFFICIENT_SAMPLE',
    )
    expect(computeCampaignOverallStatus([{ status: 'NOT_RUN' }], [])).toBe('NOT_RUN')
    expect(() => selectCampaignScenarios(['happy_path_merge', 'typo'])).toThrow(/typo/)
  })

  it('拒绝直接针对生产仓库 jionpz/keel 运行隔离验收战役', () => {
    const blockedHttps = validateAcceptanceRepoTarget('https://github.com/jionpz/keel.git')
    expect(blockedHttps.ok).toBe(false)

    const blockedSsh = validateAcceptanceRepoTarget('git@github.com:jionpz/keel.git')
    expect(blockedSsh.ok).toBe(false)

    const allowed = validateAcceptanceRepoTarget('https://github.com/jionpz/keel-demo-app.git')
    expect(allowed.ok).toBe(true)
    if (allowed.ok) {
      expect(allowed.canonicalSlug).toBe('github.com/jionpz/keel-demo-app')
    }
  })

  it('缺少凭据、正式安装包或验收仓时诚实返回 BLOCKED_MISSING_PREREQ 且绝不假绿', async () => {
    const report = await runAcceptanceCampaign(
      {
        now: () => '2026-12-08T00:00:00.000Z',
      },
      { env: {} },
    )
    expect(report.overall_status).toBe('BLOCKED_MISSING_PREREQ')
    expect(report.data_provenance).toBe('synthetic')
    expect(report.qualification_tier).toBe('isolated_real_acceptance')
    expect(report.scenarios).toHaveLength(8)
    expect(report.scenarios.every((s) => s.status === 'BLOCKED_MISSING_PREREQ')).toBe(true)
    expect(report.unverified_items.some((i) => i.includes('30 天'))).toBe(true)

    const md = formatAcceptanceCampaignMarkdown(report)
    expect(md).toContain('BLOCKED_MISSING_PREREQ')
    expect(md).toContain('synthetic')
  })

  it('缺省安装清单时即使注入执行器也不允许绕过前置清单检查', async () => {
    const emptyInstall = mkdtempSync(join(tmpdir(), 'keel-campaign-empty-'))
    tempDirs.push(emptyInstall)

    const report = await runAcceptanceCampaign(
      {
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        installDir: emptyInstall,
        harness: 'claude',
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy-token' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude@test' }),
      },
    )
    expect(report.overall_status).toBe('BLOCKED_MISSING_PREREQ')
    expect(report.provenance.manifest_status).toBe('missing')
  })

  it('选中未运行的升级场景时保留缺口，已运行场景仍独立核算人工耗时与合成来源', async () => {
    // 复用带有效 RELEASE_MANIFEST.json 的临时安装目录
    const installDir = mkdtempSync(join(tmpdir(), 'keel-campaign-valid-'))
    tempDirs.push(installDir)
    const { buildReleaseManifest } = await import('../shared/release-manifest.js')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
    mkdirSync(join(installDir, 'config'), { recursive: true })
    mkdirSync(join(installDir, 'migrations'), { recursive: true })
    writeFileSync(
      join(installDir, 'package.json'),
      JSON.stringify({ name: 'keel', version: '0.9.0' }),
    )
    writeFileSync(join(installDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'a'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.9.0\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.9.0',
      packageVersion: '0.9.0',
      releaseChannel: '0.x',
      sourceCommit: 'a'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['a'.repeat(40)],
      builtAt: '2026-12-08T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    const report = await runAcceptanceCampaign(
      {
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        installDir,
        harness: 'claude',
        upgradeAuthorized: false,
        scenarios: [
          'happy_path_merge',
          'policy_revocation_business_redline',
          'systemic_healing_upgrade',
        ],
        attentionSavingsMethodology: '基于同仓 20 条人工基线抽样（仅对比参考）',
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy-token' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude@test' }),
        executeScenario: async (spec) => ({
          status: 'PASSED',
          duration_ms: 1_200,
          recovery_latency_ms: spec.id === 'policy_revocation_business_redline' ? 400 : null,
          duplicate_actions: 0,
          evidence_refs: ['pr#12'],
          failure_reason: null,
          tasks_count: 1,
          human_interventions: spec.id === 'policy_revocation_business_redline' ? 1 : 0,
          human_action_ms: spec.id === 'policy_revocation_business_redline' ? 5_000 : 0,
          human_wait_ms: spec.id === 'policy_revocation_business_redline' ? 120_000 : 0,
          delivery_cost_usd: 0.42,
        }),
      },
    )

    expect(report.overall_status).toBe('INSUFFICIENT_SAMPLE')
    expect(report.data_provenance).toBe('synthetic')
    expect(report.attention_metrics.tasks_total).toBe(2)
    expect(report.attention_metrics.human_interventions).toBe(1)
    expect(report.attention_metrics.human_action_ms).toBe(5_000)
    expect(report.attention_metrics.human_wait_ms).toBe(120_000)
    expect(report.attention_metrics.delivery_cost_usd).toBe(0.84)
    expect(report.scenarios.find((s) => s.id === 'systemic_healing_upgrade')?.status).toBe(
      'NOT_RUN',
    )
  })

  it('probeDefaultHarnessReadiness 识别环境变量密钥并在隔离空 env 下保持确定性拒绝', async () => {
    const emptyRes = await probeDefaultHarnessReadiness('codex', {})
    expect(emptyRes.ready).toBe(false)

    const envKeyRes = await probeDefaultHarnessReadiness('claude-code', {
      ANTHROPIC_API_KEY: 'sk-ant-test',
    })
    expect(envKeyRes).toEqual({
      ready: true,
      fingerprint: 'harness:claude-code+env-key',
    })
  })

  it('冻结对照样本摘要确定性稳定，空集或跳过必选场景绝不签收 PASSED（#499）', () => {
    const d1 = computeFrozenBaselineCohortDigest()
    const d2 = computeFrozenBaselineCohortDigest()
    expect(d1).toBe(d2)
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/)

    const summary = summarizeFrozenBaselineCohort()
    expect(summary.groups.solvable_unattended.delivery_denominator).toBe(6)
    expect(summary.groups.owner_decision_required.delivery_denominator).toBe(1)
    expect(summary.groups.must_reject_redline.delivery_denominator).toBe(0)
    expect(summary.groups.upgrade_or_unsolvable.delivery_denominator).toBe(0)
    expect(summary.pr498_baseline_note).toContain('#498')

    expect(() => selectCampaignScenarios([])).toThrow(/空集/)
    expect(
      computeCampaignOverallStatus([{ status: 'PASSED' }], [], { skippedMandatoryCount: 1 }),
    ).toBe('INSUFFICIENT_SAMPLE')
    expect(computeCampaignOverallStatus([], [])).toBe('INSUFFICIENT_SAMPLE')
  })

  it('黑盒子进程 CLI 区分 preflight_blocked 与 post_preflight_not_run 并拒绝空场景（#499）', async () => {
    const installDir = mkdtempSync(join(tmpdir(), 'keel-cli-499-'))
    tempDirs.push(installDir)
    const { buildReleaseManifest } = await import('../shared/release-manifest.js')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
    mkdirSync(join(installDir, 'config'), { recursive: true })
    mkdirSync(join(installDir, 'migrations'), { recursive: true })
    writeFileSync(
      join(installDir, 'package.json'),
      JSON.stringify({ name: 'keel', version: '0.11.6' }),
    )
    writeFileSync(join(installDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'b'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.11.6\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.11.6',
      packageVersion: '0.11.6',
      releaseChannel: '0.x',
      sourceCommit: 'b'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['b'.repeat(40)],
      builtAt: '2026-12-12T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    const runCli = async (
      args: readonly string[],
      extraEnv: NodeJS.ProcessEnv,
    ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> => {
      try {
        const res = await execFileAsync(
          'pnpm',
          ['exec', 'tsx', 'scripts/acceptance-campaign.ts', ...args],
          {
            cwd: process.cwd(),
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: process.env.HOME ?? '/tmp',
              ...extraEnv,
            },
            timeout: 20_000,
          },
        )
        return { code: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (error) {
        const e = error as { code?: number; stdout?: string; stderr?: string }
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
      }
    }

    const blocked = await runCli(['--json'], {})
    expect(blocked.code).toBe(1)
    const blockedJson = JSON.parse(blocked.stdout)
    expect(blockedJson.overall_status).toBe('BLOCKED_MISSING_PREREQ')
    expect(blockedJson.preflight_status).toBe('preflight_blocked')
    expect(blockedJson.execution_status).toBe('preflight_blocked')

    const postPreflight = await runCli(
      [
        '--install-dir',
        installDir,
        '--repo',
        'https://github.com/jionpz/keel-demo-app.git',
        '--authorized-repo',
        'github.com/jionpz/keel-demo-app',
        '--harness',
        'claude',
        '--preflight-only',
        '--json',
      ],
      {
        KEEL_GITHUB_TOKEN: 'dummy-token',
        ANTHROPIC_API_KEY: 'sk-ant-dummy',
      },
    )
    expect(postPreflight.code).toBe(1)
    const postJson = JSON.parse(postPreflight.stdout)
    expect(postJson.overall_status).toBe('NOT_RUN')
    expect(postJson.preflight_status).toBe('ready')
    expect(postJson.execution_status).toBe('post_preflight_not_run')
    expect(postJson.provenance.manifest_status).toBe('verified')
    expect(postJson.baseline_cohort.cohort_digest).toBe(computeFrozenBaselineCohortDigest())

    const missingAuthCli = await runCli(
      [
        '--install-dir',
        installDir,
        '--repo',
        'https://github.com/jionpz/keel-demo-app.git',
        '--harness',
        'claude',
        '--scenarios',
        'happy_path_merge',
        '--json',
      ],
      {
        KEEL_GITHUB_TOKEN: 'dummy-token',
        ANTHROPIC_API_KEY: 'sk-ant-dummy',
      },
    )
    expect(missingAuthCli.code).toBe(1)
    const missingAuthJson = JSON.parse(missingAuthCli.stdout)
    expect(missingAuthJson.overall_status).toBe('BLOCKED_MISSING_PREREQ')

    const emptyRes = await runCli(['--scenarios', '', '--json'], {})
    expect(emptyRes.code).toBe(1)
    expect(emptyRes.stderr).toContain('禁止空集')
  }, 30_000)

  it('显式授权、生产库拦截、跨场景累计预算止损与 runId 幂等对账（#501）', async () => {
    const mismatched = validateAcceptanceRepoTarget('https://github.com/jionpz/keel-demo-app.git', {
      authorizedRepo: 'github.com/other/repo',
      requireExplicitAuthorization: true,
    })
    expect(mismatched.ok).toBe(false)

    const prodAuthBlocked = validateAcceptanceRepoTarget('https://github.com/jionpz/keel.git', {
      authorizedRepo: 'github.com/jionpz/keel',
      requireExplicitAuthorization: true,
    })
    expect(prodAuthBlocked.ok).toBe(false)

    const installDir = mkdtempSync(join(tmpdir(), 'keel-campaign-501-'))
    tempDirs.push(installDir)
    const { buildReleaseManifest } = await import('../shared/release-manifest.js')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
    mkdirSync(join(installDir, 'config'), { recursive: true })
    mkdirSync(join(installDir, 'migrations'), { recursive: true })
    writeFileSync(
      join(installDir, 'package.json'),
      JSON.stringify({ name: 'keel', version: '0.11.6' }),
    )
    writeFileSync(join(installDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'c'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.11.6\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.11.6',
      packageVersion: '0.11.6',
      releaseChannel: '0.x',
      sourceCommit: 'c'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['c'.repeat(40)],
      builtAt: '2026-12-12T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    // 生产库 URL 在预检阶段直接拦截，零派发
    const prodDbReport = await runAcceptanceCampaign(
      {
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        requireExplicitAuthorization: true,
        installDir,
        harness: 'claude',
        acceptanceDatabaseUrl: 'postgres://localhost/keel_prod',
        scenarios: ['happy_path_merge'],
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy-token' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude@test' }),
      },
    )
    expect(prodDbReport.overall_status).toBe('BLOCKED_MISSING_PREREQ')

    // 整场累计任务/费用超限立即停止后续场景派发
    let executedCount = 0
    const budgetStopReport = await runAcceptanceCampaign(
      {
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        requireExplicitAuthorization: true,
        installDir,
        harness: 'claude',
        maxTasks: 1,
        maxCostUsd: 0.5,
        scenarios: ['happy_path_merge', 'required_checks_recovery'],
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy-token' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude@test' }),
        executeScenario: async () => {
          executedCount += 1
          return {
            status: 'PASSED',
            duration_ms: 100,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: ['pr#1'],
            failure_reason: null,
            tasks_count: 1,
            delivery_cost_usd: 0.5,
          }
        },
      },
    )
    expect(executedCount).toBe(1)
    expect(budgetStopReport.overall_status).toBe('INSUFFICIENT_SAMPLE')
    expect(
      budgetStopReport.scenarios.find((s) => s.id === 'required_checks_recovery')?.status,
    ).toBe('NOT_RUN')
  })

  it('外部库存在非目标仓库记录时拒绝写入，且缺 route 包时不产生外部写入（#501）', async () => {
    await asOwner(async (c) => {
      await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path)
         VALUES($1, 'github', 'https://github.com/jionpz/keel.git', 'main', '/tmp/keel-prod-guard')`,
        [randomUUID()],
      )
    })
    const dbUrl = process.env.KEEL_DATABASE_URL
    expect(dbUrl).toBeTruthy()
    if (!dbUrl) return

    const dbCheck = await verifyExternalAcceptanceDatabaseSafety(
      dbUrl,
      'github.com/jionpz/keel-demo-app',
    )
    expect(dbCheck.ok).toBe(false)

    const emptyRouteExec = createInstalledAcceptanceScenarioExecutor()
    const installDir = mkdtempSync(join(tmpdir(), 'keel-exec-noroute-'))
    tempDirs.push(installDir)
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')

    const noRouteOutcome = await emptyRouteExec(
      { id: 'happy_path_merge', title: 'happy' },
      {
        acceptanceRepo: 'github.com/jionpz/keel-demo-app',
        remoteUrl: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        targetBranch: 'main',
        installDir,
        runtimeDigest: null,
        harness: 'claude',
        runId: 'run-noroute',
        requiredChecks: ['test'],
        maxCostUsd: 5,
        maxDurationMs: 60_000,
        maxConcurrency: 1,
        remainingTasks: 1,
        remainingCostUsd: 5,
        remainingDurationMs: 60_000,
        env: { KEEL_GITHUB_TOKEN: 'dummy', PATH: '/nonexistent' },
      },
    )
    expect(noRouteOutcome.status).toBe('BLOCKED_MISSING_PREREQ')
    expect(noRouteOutcome.failure_reason).toContain('route')
  })
})
