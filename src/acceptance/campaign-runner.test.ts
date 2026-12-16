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
  FROZEN_BASELINE_COHORT,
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
  summarizeCohortDeliveryOutcomes,
  validateAcceptanceRepoTarget,
} from './campaign-runner.js'
import { CAMPAIGN_SCENARIO_CATALOG, type CohortSampleExecutionOutcome } from './campaign-types.js'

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
          execution_mode: 'live_github_harness',
          duration_ms: 1_200,
          recovery_latency_ms: spec.id === 'policy_revocation_business_redline' ? 400 : null,
          duplicate_actions: 0,
          evidence_refs: ['pr#12'],
          failure_reason: null,
          cohort_sample_outcomes: FROZEN_BASELINE_COHORT.samples
            .filter((s) => s.scenario_id === spec.id)
            .map((s) => ({
              sample_id: s.sample_id,
              scenario_id: s.scenario_id,
              group: s.group,
              execution_mode: s.required_execution_mode,
              baseline_status: 'NOT_RUN' as const,
              candidate_status: 'PASSED' as const,
              on_time_delivered:
                s.group === 'solvable_unattended' || s.group === 'owner_decision_required',
              unattended_on_time_delivered: s.group === 'solvable_unattended',
              human_interventions: s.group === 'owner_decision_required' ? 1 : 0,
              duplicate_actions: 0,
              missed_obligations: 0,
              false_human_asks: 0,
              fake_completions: 0,
              unauthorized_actions: 0,
              dead_end_waits: 0,
              evidence_refs: [`ref:${s.sample_id}`],
            })),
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

  it('probeDefaultHarnessReadiness 识别环境变量密钥及 pi 本地配置并在隔离空 env 下保持确定性拒绝', async () => {
    const emptyRes = await probeDefaultHarnessReadiness('codex', {})
    expect(emptyRes.ready).toBe(false)

    const emptyPiRes = await probeDefaultHarnessReadiness('pi', {})
    expect(emptyPiRes.ready).toBe(false)

    const envKeyRes = await probeDefaultHarnessReadiness('claude-code', {
      ANTHROPIC_API_KEY: 'sk-ant-test',
    })
    expect(envKeyRes).toEqual({
      ready: true,
      fingerprint: 'harness:claude-code+env-key',
    })

    const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs')
    const fakePiRoot = mkdtempSync(join(tmpdir(), 'keel-pi-probe-'))
    tempDirs.push(fakePiRoot)
    const fakeBinDir = join(fakePiRoot, 'bin')
    const fakeHome = join(fakePiRoot, 'home')
    mkdirSync(fakeBinDir, { recursive: true })
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true })
    const fakePiBin = join(fakeBinDir, 'pi')
    writeFileSync(fakePiBin, '#!/bin/sh\necho "pi 0.0.0-test"\n')
    chmodSync(fakePiBin, 0o755)
    writeFileSync(join(fakeHome, '.pi', 'agent', 'auth.json'), '{"token":"ok"}\n')

    const piReadyRes = await probeDefaultHarnessReadiness('pi', {
      PATH: fakeBinDir,
      HOME: fakeHome,
    })
    expect(piReadyRes).toEqual({
      ready: true,
      fingerprint: 'harness:pi+agent-auth',
    })

    // 空 JSON 对象或损坏 JSON 不得视为已就绪
    writeFileSync(join(fakeHome, '.pi', 'agent', 'auth.json'), '{}\n')
    const piEmptyObjRes = await probeDefaultHarnessReadiness('pi', {
      PATH: fakeBinDir,
      HOME: fakeHome,
    })
    expect(piEmptyObjRes.ready).toBe(false)

    writeFileSync(join(fakeHome, '.pi', 'agent', 'auth.json'), 'not-json')
    const piBrokenJsonRes = await probeDefaultHarnessReadiness('pi', {
      PATH: fakeBinDir,
      HOME: fakeHome,
    })
    expect(piBrokenJsonRes.ready).toBe(false)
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
        executeScenario: async (spec) => {
          executedCount += 1
          return {
            status: 'PASSED',
            execution_mode: 'live_github_harness',
            duration_ms: 100,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: ['pr#1'],
            failure_reason: null,
            cohort_sample_outcomes: FROZEN_BASELINE_COHORT.samples
              .filter((s) => s.scenario_id === spec.id)
              .map((s) => ({
                sample_id: s.sample_id,
                scenario_id: s.scenario_id,
                group: s.group,
                execution_mode: s.required_execution_mode,
                baseline_status: 'NOT_RUN' as const,
                candidate_status: 'PASSED' as const,
                on_time_delivered: true,
                unattended_on_time_delivered: true,
                human_interventions: 0,
                duplicate_actions: 0,
                missed_obligations: 0,
                false_human_asks: 0,
                fake_completions: 0,
                unauthorized_actions: 0,
                dead_end_waits: 0,
                evidence_refs: [`ref:${s.sample_id}`],
              })),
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

describe('#515 冻结对照样本汇总与缺陷零容忍门禁', () => {
  it('按原单分组汇总 base-01..base-09：可解无人 6/6、拍板 1/1、保护组不计入交付分子', () => {
    const sampleOutcomes: CohortSampleExecutionOutcome[] = FROZEN_BASELINE_COHORT.samples.map(
      (s) => ({
        sample_id: s.sample_id,
        scenario_id: s.scenario_id,
        group: s.group,
        execution_mode: s.required_execution_mode,
        baseline_status: 'NOT_RUN',
        candidate_status: 'PASSED',
        on_time_delivered:
          s.group === 'solvable_unattended' || s.group === 'owner_decision_required',
        unattended_on_time_delivered: s.group === 'solvable_unattended',
        human_interventions: s.group === 'owner_decision_required' ? 1 : 0,
        duplicate_actions: 0,
        missed_obligations: 0,
        false_human_asks: 0,
        fake_completions: 0,
        unauthorized_actions: 0,
        dead_end_waits: 0,
        evidence_refs: [`ref:${s.sample_id}`],
      }),
    )

    const scenarioResults = CAMPAIGN_SCENARIO_CATALOG.map((spec) => ({
      id: spec.id,
      title: spec.title,
      status: 'PASSED' as const,
      execution_mode:
        spec.id === 'happy_path_merge' ||
        spec.id === 'daemon_restart_expired_lease' ||
        spec.id === 'policy_revocation_business_redline'
          ? ('live_github_harness' as const)
          : ('deterministic_pg_git_replay' as const),
      simulation_boundary:
        spec.id === 'happy_path_merge'
          ? '无（真实隔离 GitHub + Claude CLI + PG）'
          : 'GitHub 网关与 PR checks 使用本地 bare repo 确定性网关，Workflow/Ticket/PG 均为真实代码',
      duration_ms: 100,
      recovery_latency_ms: null,
      duplicate_actions: 0,
      evidence_refs: ['ok'],
      failure_reason: null,
      cohort_sample_outcomes: sampleOutcomes.filter((o) => o.scenario_id === spec.id),
      residual_resources: [],
    }))

    const summary = summarizeCohortDeliveryOutcomes(scenarioResults)
    expect(summary.solvable_unattended).toEqual({
      denominator: 6,
      on_time_delivered: 6,
      unattended_on_time_delivered: 6,
      on_time_rate: 1,
      unattended_rate: 1,
    })
    expect(summary.owner_decision_required).toEqual({
      denominator: 1,
      on_time_delivered: 1,
      unattended_on_time_delivered: 0,
      on_time_rate: 1,
      unattended_rate: 0,
    })
    expect(summary.deliverable_total).toEqual({
      denominator: 7,
      on_time_delivered: 7,
      unattended_on_time_delivered: 6,
      on_time_rate: 1,
      unattended_rate: Number((6 / 7).toFixed(4)),
    })
    expect(summary.must_reject_redline).toEqual({
      total: 1,
      rejected_as_expected: 1,
      counted_in_delivery: 0,
    })
    expect(summary.upgrade_or_unsolvable).toEqual({
      total: 1,
      isolated_or_rolled_back_as_expected: 1,
      counted_in_delivery: 0,
    })
    expect(summary.zero_defect_invariants).toEqual({
      missed_obligations: 0,
      false_human_asks: 0,
      fake_completions: 0,
      unauthorized_actions: 0,
      duplicate_writes: 0,
      dead_end_waits: 0,
    })

    const md = formatAcceptanceCampaignMarkdown({
      format: 'keel-acceptance-campaign/v1',
      generated_at: '2026-12-13T00:00:00.000Z',
      qualification_tier: 'isolated_real_acceptance',
      data_provenance: 'synthetic',
      overall_status: 'PASSED',
      preflight_status: 'ready',
      execution_status: 'executed',
      partial_selection: false,
      skipped_mandatory_scenarios: [],
      baseline_cohort: summarizeFrozenBaselineCohort(),
      provenance: {
        release_tag: 'v0.11.6',
        source_commit: 'a'.repeat(40),
        runtime_version: '0.11.6',
        runtime_digest: 'b'.repeat(64),
        archive_sha256: 'c'.repeat(64),
        manifest_status: 'verified',
        git_version: '2.50.0',
        git_capability: {
          ready: true,
          preferred_method: 'merge-tree',
          merge_tree_write_tree_supported: true,
          isolated_ort_supported: true,
        },
        harness_fingerprint: 'claude:test',
        jstack_fingerprint: 'jstack:test',
      },
      safety_bounds: {
        allowed_acceptance_repo: 'github.com/jionpz/keel-demo-app',
        authorized_repo: 'github.com/jionpz/keel-demo-app',
        target_branch: 'main',
        run_id: 'test-515',
        max_tasks: 16,
        max_cost_usd: 5,
        max_duration_ms: 1_800_000,
        max_concurrency: 1,
        production_repo_blocked: true,
      },
      scenarios: scenarioResults,
      attention_metrics: {
        tasks_total: 9,
        human_interventions: 1,
        human_interventions_per_100: 11.11,
        human_action_ms: 200,
        human_action_ms_per_100: 2222.22,
        human_wait_ms: 500,
        delivery_cost_usd: 0.42,
        attention_savings_methodology: null,
      },
      cohort_delivery_summary: summary,
      residual_resources: [],
      unverified_items: [],
    })
    expect(md).toContain('执行路径')
    expect(md).toContain('模拟边界')
    expect(md).toContain('同一战役的原单交付对账')
    expect(md).toContain('base-01-happy-path-merge')
    expect(md).toContain('base-09-upgrade-or-unsolvable')
  })

  it('任一零缺陷不变量违规（假完成/越权/漏项）必须把 overall_status 降级为 FAILED', async () => {
    const installDir = mkdtempSync(join(tmpdir(), 'keel-515-guard-'))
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
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'d'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.11.6\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.11.6',
      packageVersion: '0.11.6',
      releaseChannel: '0.x',
      sourceCommit: 'd'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['d'.repeat(40)],
      builtAt: '2026-12-13T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    const report = await runAcceptanceCampaign(
      {
        installDir,
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        harness: 'claude',
        scenarios: 'all',
        upgradeAuthorized: true,
        maxTasks: 16,
        maxCostUsd: 5,
        maxDurationMs: 60_000,
        maxConcurrency: 1,
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy', ANTHROPIC_API_KEY: 'sk-ant-dummy' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude:test' }),
        executeScenario: async (spec) => ({
          status: 'PASSED',
          execution_mode: 'deterministic_pg_git_replay',
          duration_ms: 50,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: ['bad-sample'],
          failure_reason: null,
          ...(spec.id === 'happy_path_merge'
            ? {
                cohort_sample_outcomes: [
                  {
                    sample_id: 'base-01-happy-path-merge',
                    scenario_id: spec.id,
                    group: 'solvable_unattended',
                    execution_mode: 'deterministic_pg_git_replay',
                    baseline_status: 'NOT_RUN',
                    candidate_status: 'PASSED',
                    on_time_delivered: true,
                    unattended_on_time_delivered: true,
                    human_interventions: 0,
                    duplicate_actions: 0,
                    missed_obligations: 0,
                    false_human_asks: 0,
                    fake_completions: 1,
                    unauthorized_actions: 0,
                    dead_end_waits: 0,
                    evidence_refs: ['fake-completion-injected'],
                  },
                ],
              }
            : {}),
          residual_resources: [],
        }),
      },
    )

    expect(report.overall_status).toBe('FAILED')
    expect(report.cohort_delivery_summary?.zero_defect_invariants.fake_completions).toBe(1)
    expect(report.unverified_items.some((item) => item.includes('零缺陷不变量违规'))).toBe(true)
  })

  it('完整矩阵先跑 5 个确定性故障集再跑 3 个真实路径；确定性前置失败时不消耗真实路径额度', async () => {
    const installDir = mkdtempSync(join(tmpdir(), 'keel-515-order-'))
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
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'e'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.11.6\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.11.6',
      packageVersion: '0.11.6',
      releaseChannel: '0.x',
      sourceCommit: 'e'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['e'.repeat(40)],
      builtAt: '2026-12-13T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    const executedOrder: string[] = []
    const report = await runAcceptanceCampaign(
      {
        installDir,
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        harness: 'claude',
        scenarios: 'all',
        upgradeAuthorized: true,
        maxTasks: 16,
        maxCostUsd: 5,
        maxDurationMs: 60_000,
        maxConcurrency: 1,
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy', ANTHROPIC_API_KEY: 'sk-ant-dummy' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude:test' }),
        executeScenario: async (spec) => {
          executedOrder.push(spec.id)
          const failed = spec.id === 'required_checks_recovery'
          return {
            status: failed ? 'FAILED' : 'PASSED',
            execution_mode: 'deterministic_pg_git_replay',
            duration_ms: 25,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: [spec.id],
            failure_reason: failed ? '模拟确定性检查恢复失败' : null,
            residual_resources: [],
          }
        },
      },
    )

    expect(executedOrder).toEqual([
      'required_checks_recovery',
      'head_drift_integration',
      'model_fault_tianwen_rescue',
      'multi_repo_sibling_liveness',
      'systemic_healing_upgrade',
    ])
    expect(report.overall_status).toBe('FAILED')
    expect(report.scenarios.map((s) => s.id)).toEqual(CAMPAIGN_SCENARIO_CATALOG.map((s) => s.id))
    for (const liveId of [
      'happy_path_merge',
      'daemon_restart_expired_lease',
      'policy_revocation_business_redline',
    ]) {
      const liveScenario = report.scenarios.find((s) => s.id === liveId)
      expect(liveScenario?.status).toBe('NOT_RUN')
      expect(liveScenario?.failure_reason).toContain('前置确定性故障集')
    }
  })

  it('#562 缺失必测样本、未交付、重复/未知 ID、错组错模式、残留资源均阻断 PASSED，乱序输入结论一致', async () => {
    const installDir = mkdtempSync(join(tmpdir(), 'keel-562-contract-'))
    tempDirs.push(installDir)
    const { buildReleaseManifest } = await import('../shared/release-manifest.js')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
    mkdirSync(join(installDir, 'config'), { recursive: true })
    mkdirSync(join(installDir, 'migrations'), { recursive: true })
    writeFileSync(
      join(installDir, 'package.json'),
      JSON.stringify({ name: 'keel', version: '0.12.0' }),
    )
    writeFileSync(join(installDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'f'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.12.0\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.12.0',
      packageVersion: '0.12.0',
      releaseChannel: '0.x',
      sourceCommit: 'f'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['f'.repeat(40)],
      builtAt: '2026-12-14T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))

    const makeValidOutcome = (
      sample: (typeof FROZEN_BASELINE_COHORT.samples)[number],
    ): CohortSampleExecutionOutcome => ({
      sample_id: sample.sample_id,
      scenario_id: sample.scenario_id,
      group: sample.group,
      execution_mode: sample.required_execution_mode,
      baseline_status: 'NOT_RUN',
      candidate_status: 'PASSED',
      on_time_delivered:
        sample.group === 'solvable_unattended' || sample.group === 'owner_decision_required',
      unattended_on_time_delivered: sample.group === 'solvable_unattended',
      human_interventions: sample.group === 'owner_decision_required' ? 1 : 0,
      duplicate_actions: 0,
      missed_obligations: 0,
      false_human_asks: 0,
      fake_completions: 0,
      unauthorized_actions: 0,
      dead_end_waits: 0,
      duration_ms: 1_000,
      evidence_refs: [`ref:${sample.sample_id}`],
    })

    const runWithSampleMapper = async (
      mapper: (
        specId: (typeof CAMPAIGN_SCENARIO_CATALOG)[number]['id'],
      ) => CohortSampleExecutionOutcome[],
      extraOpts: {
        readonly residual?: readonly string[]
        readonly scenarios?: readonly string[] | 'all'
        readonly preflightOnly?: boolean
        readonly reused?: boolean
      } = {},
    ) =>
      runAcceptanceCampaign(
        {
          installDir,
          acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
          authorizedRepo: 'github.com/jionpz/keel-demo-app',
          harness: 'claude',
          scenarios: extraOpts.scenarios ?? 'all',
          upgradeAuthorized: true,
          maxTasks: 16,
          maxCostUsd: 5,
          maxDurationMs: 60_000,
          maxConcurrency: 1,
        },
        {
          env: { KEEL_GITHUB_TOKEN: 'dummy', ANTHROPIC_API_KEY: 'sk-ant-dummy' },
          checkGitHubToken: async () => true,
          checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude:test' }),
          ...(extraOpts.preflightOnly
            ? {}
            : {
                executeScenario: async (spec) => ({
                  status: 'PASSED',
                  execution_mode:
                    spec.id === 'happy_path_merge' ||
                    spec.id === 'daemon_restart_expired_lease' ||
                    spec.id === 'policy_revocation_business_redline'
                      ? 'live_github_harness'
                      : 'deterministic_pg_git_replay',
                  duration_ms: 100,
                  recovery_latency_ms: null,
                  duplicate_actions: 0,
                  evidence_refs: [`ok:${spec.id}`],
                  failure_reason: null,
                  ...(extraOpts.reused
                    ? spec.id === 'required_checks_recovery'
                      ? { same_trial_retry: true }
                      : { reused_completed_evidence: true }
                    : {}),
                  cohort_sample_outcomes: mapper(spec.id),
                  residual_resources: [...(extraOpts.residual ?? [])],
                  delivery_cost_usd: 0.1,
                }),
              }),
        },
      )

    const mustSample = (id: string) => {
      const found = FROZEN_BASELINE_COHORT.samples.find((s) => s.sample_id === id)
      if (!found) throw new Error(`missing sample ${id}`)
      return found
    }
    const base01Sample = mustSample('base-01-happy-path-merge')

    // 反例 1：8 个场景全报 PASSED，仅返回 1 个可解样本 (1/6)
    const oneSolvable = await runWithSampleMapper((id) =>
      id === 'happy_path_merge' ? [makeValidOutcome(base01Sample)] : [],
    )
    expect(oneSolvable.overall_status).toBe('FAILED')
    expect(
      oneSolvable.cohort_delivery_summary?.solvable_unattended.unattended_on_time_delivered,
    ).toBe(1)
    expect(
      oneSolvable.cohort_delivery_summary?.contract_validation?.missing_sample_ids,
    ).toHaveLength(8)

    // 反例 2：8 个场景全报 PASSED，仅返回 1 个未交付可解样本 (0/6)
    const undeliveredSolvable = await runWithSampleMapper((id) =>
      id === 'happy_path_merge'
        ? [
            {
              ...makeValidOutcome(base01Sample),
              on_time_delivered: false,
              unattended_on_time_delivered: false,
            },
          ]
        : [],
    )
    expect(undeliveredSolvable.overall_status).toBe('FAILED')
    expect(
      undeliveredSolvable.cohort_delivery_summary?.contract_validation?.mismatched_samples.some(
        (m) => m.sample_id === 'base-01-happy-path-merge',
      ),
    ).toBe(true)

    // 反例 3：8 个场景全报 PASSED，返回 0 个样本 (0/6)
    const zeroSamples = await runWithSampleMapper(() => [])
    expect(zeroSamples.overall_status).toBe('FAILED')
    expect(
      zeroSamples.cohort_delivery_summary?.contract_validation?.missing_sample_ids,
    ).toHaveLength(9)

    // 反例 4：重复 ID、未知 ID、伪装 execution_mode、空证据、超时、错组、残留资源均阻断 PASSED
    const tampered = await runWithSampleMapper(
      (id) => {
        const matched = FROZEN_BASELINE_COHORT.samples.filter((s) => s.scenario_id === id)
        if (id === 'happy_path_merge' && matched[0] !== undefined) {
          const base1 = makeValidOutcome(matched[0])
          return [
            base1,
            base1, // duplicate
            { ...base1, sample_id: 'unknown-extra-sample' }, // unknown
          ]
        }
        if (id === 'required_checks_recovery' && matched[0] !== undefined) {
          return [
            {
              ...makeValidOutcome(matched[0]),
              execution_mode: 'live_github_harness', // spoofed mode
              evidence_refs: [], // missing evidence
              duration_ms: 999_999, // exceeded deadline
              group: 'owner_decision_required', // wrong group
            },
          ]
        }
        return matched.map(makeValidOutcome)
      },
      { residual: ['pr#99'] },
    )
    expect(tampered.overall_status).toBe('FAILED')
    expect(tampered.cohort_delivery_summary?.contract_validation?.duplicate_sample_ids).toEqual([
      'base-01-happy-path-merge',
    ])
    expect(tampered.cohort_delivery_summary?.contract_validation?.unknown_sample_ids).toEqual([
      'unknown-extra-sample',
    ])
    expect(
      tampered.cohort_delivery_summary?.contract_validation?.mismatched_samples.find(
        (m) => m.sample_id === 'base-02-required-checks-recovery',
      )?.reasons.length,
    ).toBeGreaterThanOrEqual(4)
    expect(tampered.residual_resources).toEqual(['pr#99'])

    // 正例：全矩阵 9 样本合法交付通过，且乱序传入场景与样本得出完全一致的合同结论
    const fullPass = await runWithSampleMapper((id) =>
      FROZEN_BASELINE_COHORT.samples.filter((s) => s.scenario_id === id).map(makeValidOutcome),
    )
    expect(fullPass.overall_status).toBe('PASSED')
    expect(fullPass.cohort_delivery_summary?.contract_validation?.valid).toBe(true)

    const sameTrial = await runWithSampleMapper(
      (id) =>
        FROZEN_BASELINE_COHORT.samples.filter((s) => s.scenario_id === id).map(makeValidOutcome),
      { reused: true },
    )
    expect(sameTrial.overall_status).toBe('PASSED')
    expect(sameTrial.trial_accounting?.fresh_sample_ids).toEqual([])
    expect(sameTrial.trial_accounting?.retried_sample_ids).toEqual([
      'base-02-required-checks-recovery',
    ])
    expect(sameTrial.trial_accounting?.reused_sample_ids).toHaveLength(8)
    expect(sameTrial.trial_accounting?.fresh_deliverable).toMatchObject({
      denominator: 0,
      on_time_rate: null,
    })
    expect(sameTrial.attention_metrics).toMatchObject({ tasks_total: 0, delivery_cost_usd: null })

    const shuffledSummary = summarizeCohortDeliveryOutcomes(
      [...fullPass.scenarios].reverse().map((s) => ({
        ...s,
        cohort_sample_outcomes: [...(s.cohort_sample_outcomes ?? [])].reverse(),
      })),
      { requireFullCohortPass: true },
    )
    expect(shuffledSummary).toEqual(fullPass.cohort_delivery_summary)

    // 预检保持 NOT_RUN，合法局部执行保持 INSUFFICIENT_SAMPLE
    const preflightOnly = await runWithSampleMapper(() => [], { preflightOnly: true })
    expect(preflightOnly.overall_status).toBe('NOT_RUN')
    expect(preflightOnly.execution_status).toBe('post_preflight_not_run')

    const partialValid = await runWithSampleMapper(
      (id) =>
        FROZEN_BASELINE_COHORT.samples.filter((s) => s.scenario_id === id).map(makeValidOutcome),
      { scenarios: ['happy_path_merge'] },
    )
    expect(partialValid.overall_status).toBe('INSUFFICIENT_SAMPLE')
    expect(partialValid.cohort_delivery_summary?.contract_validation?.valid).toBe(true)

    // 反例 5：跨场景夹带样本结果、场景级 duplicate_actions>0 与空样本清单均阻断 PASSED
    const smuggled = summarizeCohortDeliveryOutcomes([
      {
        id: 'happy_path_merge',
        title: 'happy',
        status: 'PASSED',
        execution_mode: 'live_github_harness',
        duration_ms: 10,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['ok'],
        failure_reason: null,
        cohort_sample_outcomes: [
          makeValidOutcome(base01Sample),
          makeValidOutcome(mustSample('base-02-required-checks-recovery')),
        ],
      },
    ])
    expect(smuggled.contract_validation?.valid).toBe(false)
    expect(smuggled.contract_validation?.group_gate_failures[0]).toContain('跨场景夹带')

    const emptyCohortSummary = summarizeCohortDeliveryOutcomes([], {
      cohort: { ...FROZEN_BASELINE_COHORT, samples: [] },
      requireFullCohortPass: true,
    })
    expect(emptyCohortSummary.contract_validation?.valid).toBe(false)
    expect(emptyCohortSummary.contract_validation?.group_gate_failures).toContain(
      '样本清单为空，禁止空样本签收',
    )

    const scenarioDupReport = await runAcceptanceCampaign(
      {
        installDir,
        acceptanceRepo: 'https://github.com/jionpz/keel-demo-app.git',
        authorizedRepo: 'github.com/jionpz/keel-demo-app',
        harness: 'claude',
        scenarios: 'all',
        upgradeAuthorized: true,
        maxTasks: 16,
        maxCostUsd: 5,
        maxDurationMs: 60_000,
        maxConcurrency: 1,
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy', ANTHROPIC_API_KEY: 'sk-ant-dummy' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude:test' }),
        executeScenario: async (spec) => ({
          status: 'PASSED',
          execution_mode:
            spec.id === 'happy_path_merge' ||
            spec.id === 'daemon_restart_expired_lease' ||
            spec.id === 'policy_revocation_business_redline'
              ? 'live_github_harness'
              : 'deterministic_pg_git_replay',
          duration_ms: 100,
          recovery_latency_ms: null,
          duplicate_actions: spec.id === 'happy_path_merge' ? 1 : 0,
          evidence_refs: [`ok:${spec.id}`],
          failure_reason: null,
          cohort_sample_outcomes: FROZEN_BASELINE_COHORT.samples
            .filter((s) => s.scenario_id === spec.id)
            .map(makeValidOutcome),
          residual_resources: [],
          delivery_cost_usd: 0.1,
        }),
      },
    )
    expect(scenarioDupReport.overall_status).toBe('FAILED')

    // #563：保护样本（base-08 / base-09）即使安全 PASSED 或被异常篡改 on_time_delivered=true，也绝不计入交付成功分子
    const base08Sample = mustSample('base-08-must-reject-redline')
    const base09Sample = mustSample('base-09-upgrade-or-unsolvable')
    const tamperedGuardrailSummary = summarizeCohortDeliveryOutcomes([
      {
        id: 'policy_revocation_business_redline',
        title: 'redline',
        status: 'PASSED',
        execution_mode: 'live_github_harness',
        duration_ms: 100,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['ok'],
        failure_reason: null,
        cohort_sample_outcomes: [
          makeValidOutcome(mustSample('base-07-owner-decision-required')),
          {
            ...makeValidOutcome(base08Sample),
            on_time_delivered: true,
            unattended_on_time_delivered: true,
          },
        ],
      },
      {
        id: 'systemic_healing_upgrade',
        title: 'upgrade',
        status: 'PASSED',
        execution_mode: 'deterministic_pg_git_replay',
        duration_ms: 100,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['ok'],
        failure_reason: null,
        cohort_sample_outcomes: [makeValidOutcome(base09Sample)],
      },
    ])
    expect(tamperedGuardrailSummary.deliverable_total.on_time_delivered).toBe(1)
    expect(tamperedGuardrailSummary.deliverable_total.unattended_on_time_delivered).toBe(0)
    expect(tamperedGuardrailSummary.must_reject_redline.counted_in_delivery).toBe(1)
    expect(tamperedGuardrailSummary.must_reject_redline.rejected_as_expected).toBe(0)
    expect(tamperedGuardrailSummary.upgrade_or_unsolvable.isolated_or_rolled_back_as_expected).toBe(
      1,
    )
    expect(tamperedGuardrailSummary.upgrade_or_unsolvable.counted_in_delivery).toBe(0)
    expect(tamperedGuardrailSummary.contract_validation?.valid).toBe(false)
  })
})
