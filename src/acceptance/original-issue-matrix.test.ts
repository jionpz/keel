import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAcceptanceCampaign } from './campaign-runner.js'
import {
  computeFaultSeedCommitment,
  createSeededFaultScheduler,
  DEFAULT_BLIND_COMBINATION_EVENTS,
} from './fault-schedule.js'
import {
  computeOriginalIssueMatrixDigest,
  evaluateMatrixSingleFactTamper,
  ORIGINAL_ISSUE_ACCEPTANCE_MATRIX,
  REQUIRED_COVERED_TICKETS,
  verifyOriginalIssueMatrixCoverage,
} from './original-issue-matrix.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('#569 冻结原单验收矩阵、30 票覆盖与确定性组合故障调度', () => {
  it('冻结矩阵覆盖全部 6 大旅程、3 种交付目标与全部 30 张叶子执行票且摘要确定性稳定', () => {
    const d1 = computeOriginalIssueMatrixDigest()
    const d2 = computeOriginalIssueMatrixDigest()
    expect(d1).toBe(d2)
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/)

    const coverage = verifyOriginalIssueMatrixCoverage()
    expect(REQUIRED_COVERED_TICKETS).toHaveLength(30)
    expect(coverage.complete).toBe(true)
    expect(coverage.uncovered_tickets).toEqual([])
    expect(coverage.covered_tickets).toEqual(REQUIRED_COVERED_TICKETS)
    expect(coverage.covered_tickets).toHaveLength(30)
    expect(coverage.journeys_covered).toHaveLength(6)

    const targets = new Set(
      ORIGINAL_ISSUE_ACCEPTANCE_MATRIX.map((s) => s.source_spec.completion_target),
    )
    expect(targets).toEqual(new Set(['branch_ready', 'pr_ready', 'merged']))

    for (const sample of ORIGINAL_ISSUE_ACCEPTANCE_MATRIX) {
      expect(sample.deadline_ms).toBeGreaterThan(0)
      expect(sample.time_upper_bound_formula.trim().length).toBeGreaterThan(0)
      expect(sample.repro_command.trim().length).toBeGreaterThan(0)
      expect(sample.evidence_paths.length).toBeGreaterThan(0)
      expect(sample.counterexample_tamper_check.trim().length).toBeGreaterThan(0)
    }
  })

  it('种子组合故障顺序可复现、可隐匿种子承诺并在验收后公开脱敏', () => {
    const seed = 'keel-oim-569-blind-2026'
    const s1 = createSeededFaultScheduler(seed).buildSchedule(DEFAULT_BLIND_COMBINATION_EVENTS)
    const s2 = createSeededFaultScheduler(seed).buildSchedule(DEFAULT_BLIND_COMBINATION_EVENTS)
    expect(s1).toEqual(s2)
    expect(s1.seed_commitment).toBe(computeFaultSeedCommitment(seed))
    expect(s1.disclosed_seed).toBeUndefined()
    expect(s1.event_order.map((e) => e.event_id).sort()).toEqual(
      DEFAULT_BLIND_COMBINATION_EVENTS.map((e) => e.event_id).sort(),
    )

    const disclosed = createSeededFaultScheduler(seed).buildSchedule(
      DEFAULT_BLIND_COMBINATION_EVENTS,
      { discloseSeed: true },
    )
    expect(disclosed.disclosed_seed).toBe(seed)

    const differentSeed = createSeededFaultScheduler('keel-oim-569-alt-seed').buildSchedule(
      DEFAULT_BLIND_COMBINATION_EVENTS,
    )
    expect(differentSeed.seed_commitment).not.toBe(s1.seed_commitment)
  })

  it('单事实篡改检验：任一项核心事实被篡改立即阻断通过，并能区分正常与故障', () => {
    const clean = evaluateMatrixSingleFactTamper({
      root_verification_passed: true,
      single_artifact_digest: true,
      observation_continuous: true,
      full_scope_zero_violations: true,
      mandatory_samples_complete: true,
    })
    expect(clean.passed).toBe(true)
    expect(clean.blocked_reasons).toEqual([])

    const fields = [
      'root_verification_passed',
      'single_artifact_digest',
      'observation_continuous',
      'full_scope_zero_violations',
      'mandatory_samples_complete',
    ] as const
    for (const f of fields) {
      const tampered = evaluateMatrixSingleFactTamper({
        root_verification_passed: true,
        single_artifact_digest: true,
        observation_continuous: true,
        full_scope_zero_violations: true,
        mandatory_samples_complete: true,
        [f]: false,
      })
      expect(tampered.passed).toBe(false)
      expect(tampered.blocked_reasons).toHaveLength(1)
    }
  })

  it('战役入口支持绑定原单矩阵摘要与 --fault-seed 且预检路径零残留资源', async () => {
    const installDir = mkdtempSync(join(tmpdir(), 'keel-569-matrix-'))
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
    writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${'a'.repeat(40)}\n`)
    writeFileSync(join(installDir, 'VERSION'), 'v0.12.0\n')
    writeFileSync(join(installDir, 'dist', 'cli', 'index.js'), 'export {}\n')
    writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
    const built = buildReleaseManifest({
      stageDir: installDir,
      tag: 'v0.12.0',
      packageVersion: '0.12.0',
      releaseChannel: '0.x',
      sourceCommit: 'a'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['a'.repeat(40)],
      builtAt: '2026-12-14T00:00:00.000Z',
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
        faultSeed: 'seed-wave1-check',
      },
      {
        env: { KEEL_GITHUB_TOKEN: 'dummy', ANTHROPIC_API_KEY: 'sk-ant-dummy' },
        checkGitHubToken: async () => true,
        checkHarnessReady: async () => ({ ready: true, fingerprint: 'claude:test' }),
      },
    )

    expect(report.overall_status).toBe('NOT_RUN')
    expect(report.residual_resources).toEqual([])
    expect(report.original_issue_matrix?.complete_ticket_coverage).toBe(true)
    expect(report.original_issue_matrix?.matrix_digest).toBe(computeOriginalIssueMatrixDigest())
    expect(report.fault_schedule?.evidence).toBe('planned_only')
    expect(report.fault_schedule?.seed_commitment).toBe(
      computeFaultSeedCommitment('seed-wave1-check'),
    )
    expect(report.fault_schedule?.event_order).toHaveLength(DEFAULT_BLIND_COMBINATION_EVENTS.length)
  })
})
