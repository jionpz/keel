import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { buildReleaseManifest } from '../shared/release-manifest.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import { FROZEN_BASELINE_COHORT } from './baseline-cohort.js'
import {
  createInstalledAcceptanceScenarioExecutor,
  type InstalledAcceptanceRemoteClient,
  type RunScenarioLedger,
  writeLedger,
} from './campaign-executor.js'
import type { AcceptanceScenarioExecutionContext } from './campaign-runner.js'
import type { CampaignScenarioSpec } from './campaign-types.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createMockInstallBundle(
  tag: string,
  commitChar: string,
): {
  readonly installDir: string
  readonly runtimeDigest: string
  readonly manifestSha256: string
} {
  const installDir = mkdtempSync(join(tmpdir(), `keel-564-${tag}-`))
  tempDirs.push(installDir)
  mkdirSync(join(installDir, 'dist', 'cli'), { recursive: true })
  mkdirSync(join(installDir, 'dist', 'acceptance'), { recursive: true })
  mkdirSync(join(installDir, 'config'), { recursive: true })
  mkdirSync(join(installDir, 'migrations'), { recursive: true })
  writeFileSync(
    join(installDir, 'package.json'),
    JSON.stringify({ name: 'keel', version: '0.12.0' }),
  )
  writeFileSync(join(installDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeFileSync(join(installDir, 'SOURCE_COMMIT'), `${commitChar.repeat(40)}\n`)
  writeFileSync(join(installDir, 'VERSION'), `${tag}\n`)
  writeFileSync(
    join(installDir, 'dist', 'cli', 'index.js'),
    `export const commit = '${commitChar}'\n`,
  )
  writeFileSync(join(installDir, 'dist', 'acceptance', 'deterministic-scenarios.js'), 'export {}\n')
  writeFileSync(join(installDir, 'config', 'jstack-tools.json'), '{}\n')
  const built = buildReleaseManifest({
    stageDir: installDir,
    tag,
    packageVersion: '0.12.0',
    releaseChannel: '0.x',
    sourceCommit: commitChar.repeat(40),
    sourceRepo: 'github.com/jionpz/keel',
    sourceBranch: 'main',
    includedMergeShas: [commitChar.repeat(40)],
    builtAt: '2026-12-14T00:00:00.000Z',
    nodeEngine: '>=24',
    packageManager: 'pnpm@10.33.0',
  })
  if (!built.ok) throw new Error(built.error.detail)
  writeFileSync(join(installDir, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))
  const manifestSha256 = `sha256:${sha256CanonicalJson(built.value)}`
  return { installDir, runtimeDigest: built.value.runtime_digest, manifestSha256 }
}

function createRoutePackageFile(dir: string, tag: string): string {
  const pkgPath = join(dir, `route-${tag}.json`)
  const body = fixtureRoutePackage({
    protocolVersion: '2.0',
    planningContract: tag === 'v1' ? 'advisory' : 'strict',
    completionTarget: 'merged',
  })
  writeFileSync(pkgPath, JSON.stringify(body, null, 2))
  return pkgPath
}

function makeContext(
  bundle: { readonly installDir: string; readonly runtimeDigest: string },
  routePkgPath: string,
  stateDir: string,
  overrides: Partial<AcceptanceScenarioExecutionContext> = {},
): AcceptanceScenarioExecutionContext {
  return {
    acceptanceRepo: 'github.com/jionpz/keel-demo-app',
    remoteUrl: 'https://github.com/jionpz/keel-demo-app.git',
    authorizedRepo: 'github.com/jionpz/keel-demo-app',
    targetBranch: 'main',
    installDir: bundle.installDir,
    runtimeDigest: bundle.runtimeDigest,
    releaseTag: 'v0.12.0',
    sourceCommit: 'a'.repeat(40),
    cohortDigest: 'sha256:cohort-v1',
    scenarioContractDigest: 'sha256:scenario-v1',
    expectedExecutionMode: 'deterministic_pg_git_replay',
    harness: 'claude',
    runId: 'run-564-test',
    stateDir,
    routePackagePath: routePkgPath,
    requiredChecks: ['test'],
    maxCostUsd: 5,
    maxDurationMs: 60_000,
    maxConcurrency: 1,
    remainingTasks: 5,
    remainingCostUsd: 5,
    remainingDurationMs: 60_000,
    env: { KEEL_GITHUB_TOKEN: 'dummy-token' },
    ...overrides,
  }
}

describe('#564 验收续跑账本绑定制品与清单身份，防止沿用旧候选结论', () => {
  it('相同 runId 切换制品摘要、清单、route 包、样本清单、目标仓库或执行模式均拒绝继承 PASSED 并保留历史原因', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'keel-564-state-'))
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-564-pkg-'))
    tempDirs.push(stateDir, pkgDir)

    const bundleA = createMockInstallBundle('v0.12.0-a', 'a')
    const bundleB = createMockInstallBundle('v0.12.0-b', 'b')
    const routeA = createRoutePackageFile(pkgDir, 'v1')
    const routeB = createRoutePackageFile(pkgDir, 'v2')

    let detExecCount = 0
    const sample = FROZEN_BASELINE_COHORT.samples.find(
      (s) => s.scenario_id === 'required_checks_recovery',
    )
    if (!sample) throw new Error('missing base-02 sample')
    const executor = createInstalledAcceptanceScenarioExecutor({
      runDeterministic: async () => {
        detExecCount += 1
        return {
          status: 'PASSED',
          execution_mode: 'deterministic_pg_git_replay',
          duration_ms: 42,
          recovery_latency_ms: 10,
          duplicate_actions: 1, // 历史出现过 1 次重复动作，重跑绝不能抹除
          evidence_refs: ['det:base-02'],
          failure_reason: null,
          cohort_sample_outcomes: [
            {
              sample_id: sample.sample_id,
              scenario_id: sample.scenario_id,
              group: sample.group,
              execution_mode: sample.required_execution_mode,
              baseline_status: 'NOT_RUN',
              candidate_status: 'PASSED',
              on_time_delivered: true,
              unattended_on_time_delivered: true,
              human_interventions: 0,
              duplicate_actions: 1,
              missed_obligations: 0,
              false_human_asks: 0,
              fake_completions: 0,
              unauthorized_actions: 0,
              dead_end_waits: 0,
              evidence_refs: ['det:base-02'],
            },
          ],
          residual_resources: [],
          tasks_count: 1,
        }
      },
    })

    const spec: CampaignScenarioSpec = {
      id: 'required_checks_recovery',
      title: 'required checks',
    }
    const ctxA = makeContext(bundleA, routeA, stateDir)
    const first = await executor(spec, ctxA)
    expect(first.status).toBe('PASSED')
    expect(first.duplicate_actions).toBe(1)
    expect(first.historical_duplicate_actions).toBe(1)
    expect(detExecCount).toBe(1)

    // 同一制品重复执行同一 runId：复用结果但保留 historical_duplicate_actions === 1，new_run_writes === 0
    const sameReplay = await executor(spec, ctxA)
    expect(sameReplay.status).toBe('PASSED')
    expect(sameReplay.new_run_writes).toBe(0)
    expect(sameReplay.duplicate_actions).toBe(1)
    expect(sameReplay.historical_duplicate_actions).toBe(1)
    expect(detExecCount).toBe(1)

    // 切换制品 B（不同 runtime_digest / manifest_sha256）
    const mismatchArtifact = await executor(spec, makeContext(bundleB, routeA, stateDir))
    expect(mismatchArtifact.status).toBe('FAILED')
    expect(mismatchArtifact.new_run_writes).toBe(0)
    expect(mismatchArtifact.historical_duplicate_actions).toBe(1)
    expect(mismatchArtifact.failure_reason).toContain('runtime_digest')

    // 改变样本清单 digest
    const mismatchCohort = await executor(
      spec,
      makeContext(bundleA, routeA, stateDir, { cohortDigest: 'sha256:cohort-v2' }),
    )
    expect(mismatchCohort.status).toBe('FAILED')
    expect(mismatchCohort.failure_reason).toContain('cohort_digest')

    // 改变 route 包
    const mismatchRoute = await executor(spec, makeContext(bundleA, routeB, stateDir))
    expect(mismatchRoute.status).toBe('FAILED')
    expect(mismatchRoute.failure_reason).toContain('route_package_digest')

    // 改变目标仓库与执行模式
    const mismatchRepoMode = await executor(
      spec,
      makeContext(bundleA, routeA, stateDir, {
        acceptanceRepo: 'github.com/jionpz/keel-demo-api',
        expectedExecutionMode: 'live_github_harness',
      }),
    )
    expect(mismatchRepoMode.status).toBe('FAILED')
    expect(mismatchRepoMode.failure_reason).toContain('acceptance_repo')
    expect(mismatchRepoMode.failure_reason).toContain('execution_mode')
    expect(detExecCount).toBe(1)

    const ledgerJson = JSON.parse(
      readFileSync(join(stateDir, `${ctxA.runId}-${spec.id}.json`), 'utf8'),
    ) as RunScenarioLedger
    expect(ledgerJson.identity?.runtime_digest).toBe(bundleA.runtimeDigest)
    expect(ledgerJson.rejection_history).toHaveLength(4)
  })

  it('旧版无身份账本可读且先对账在途远端动作后再拒绝继承 PASSED；写账中断与并发 runId 均 fail-closed', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'keel-564-legacy-'))
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-564-legacy-pkg-'))
    tempDirs.push(stateDir, pkgDir)

    const bundle = createMockInstallBundle('v0.12.0-leg', 'c')
    const routePath = createRoutePackageFile(pkgDir, 'v1')
    const spec: CampaignScenarioSpec = { id: 'happy_path_merge', title: 'happy' }
    const ctx = makeContext(bundle, routePath, stateDir, {
      expectedExecutionMode: 'live_github_harness',
    })
    const ledgerPath = join(stateDir, `${ctx.runId}-${spec.id}.json`)

    // 写入无 identity 的旧版账本（含在途开放 PR 与 2 条关联 PR）
    writeLedger(ledgerPath, {
      runId: ctx.runId,
      scenarioId: spec.id,
      acceptanceRepo: ctx.acceptanceRepo,
      label: 'legacy-lbl',
      issueNumber: 77,
      issueUrl: 'https://github.com/jionpz/keel-demo-app/issues/77',
      prNumber: 78,
      completed: true,
      completedOutcome: {
        status: 'PASSED',
        execution_mode: 'live_github_harness',
        duration_ms: 100,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['issue#77'],
        failure_reason: null,
      },
    })

    const mockRemote: InstalledAcceptanceRemoteClient = {
      async getIssue() {
        return { ok: true, value: { state: 'open' } }
      },
      async listLinkedPullRequests() {
        return {
          ok: true,
          value: [
            { number: 78, url: 'https://github.com/jionpz/keel-demo-app/pull/78', state: 'open' },
            { number: 79, url: 'https://github.com/jionpz/keel-demo-app/pull/79', state: 'open' },
          ],
        }
      },
      async getPullRequest() {
        return {
          ok: true,
          value: {
            number: 78,
            url: 'https://github.com/jionpz/keel-demo-app/pull/78',
            state: 'open',
            merged: false,
            mergeSha: null,
            headSha: 'abc',
          },
        }
      },
    }

    const executor = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => mockRemote,
    })

    const legacyRes = await executor(spec, ctx)
    expect(legacyRes.status).toBe('FAILED')
    expect(legacyRes.new_run_writes).toBe(0)
    expect(legacyRes.historical_duplicate_actions).toBe(1)
    expect(legacyRes.residual_resources).toEqual(['issue#77', 'pr#78', 'pr#79'])
    expect(legacyRes.failure_reason).toContain('旧版账本缺少候选制品与清单身份绑定')

    // 并发锁冲突测试
    writeFileSync(`${ledgerPath}.lock`, JSON.stringify({ pid: 99999 }), 'utf8')
    const lockedRes = await executor(spec, ctx)
    expect(lockedRes.status).toBe('FAILED')
    expect(lockedRes.failure_reason).toContain('正在并发执行')
    rmSync(`${ledgerPath}.lock`, { force: true })

    // 写账中断（JSON 截断损坏）测试
    writeFileSync(ledgerPath, '{"runId": "broken"', 'utf8')
    const corruptedRes = await executor(spec, ctx)
    expect(corruptedRes.status).toBe('FAILED')
    expect(corruptedRes.new_run_writes).toBe(0)
    expect(corruptedRes.failure_reason).toContain('账本损坏或写入中断')
  })

  it('崩溃续跑遇迟到已合并回执时拒绝无本地证据直接 PASS；同身份撤销授权也拒绝继承', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'keel-564-crash-'))
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-564-crash-pkg-'))
    tempDirs.push(stateDir, pkgDir)

    const bundle = createMockInstallBundle('v0.12.0-crash', 'd')
    const routePath = createRoutePackageFile(pkgDir, 'v1')
    const spec: CampaignScenarioSpec = { id: 'happy_path_merge', title: 'happy' }
    const ctx = makeContext(bundle, routePath, stateDir, {
      expectedExecutionMode: 'live_github_harness',
    })
    let liveRunCount = 0

    const mockRemote: InstalledAcceptanceRemoteClient = {
      async getIssue() {
        return { ok: true, value: { state: 'closed' } }
      },
      async listLinkedPullRequests() {
        return {
          ok: true,
          value: [
            { number: 88, url: 'https://github.com/jionpz/keel-demo-app/pull/88', state: 'closed' },
          ],
        }
      },
      async getPullRequest() {
        return {
          ok: true,
          value: {
            number: 88,
            url: 'https://github.com/jionpz/keel-demo-app/pull/88',
            state: 'closed',
            merged: true,
            mergeSha: 'd'.repeat(40),
            headSha: 'e'.repeat(40),
          },
        }
      },
    }

    // 先写入同身份未完成账本（模拟崩溃中断后远端 PR 已合并关单的迟到回执）
    const firstExec = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => mockRemote,
      runLive: async (input) => {
        liveRunCount += 1
        writeLedger(input.ledgerPath, {
          schema_version: '2.0',
          identity: input.candidateIdentity,
          runId: input.context.runId,
          scenarioId: input.spec.id,
          acceptanceRepo: input.context.acceptanceRepo,
          label: 'live-lbl',
          issueNumber: 87,
          prNumber: 88,
          completed: false,
        })
        return {
          status: 'EXTERNAL_INFRA_FAILURE',
          execution_mode: 'live_github_harness',
          duration_ms: 50,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: ['issue#87'],
          failure_reason: 'simulated crash before final verification',
        }
      },
    })
    const crashed = await firstExec(spec, ctx)
    expect(crashed.status).toBe('EXTERNAL_INFRA_FAILURE')
    expect(liveRunCount).toBe(1)

    // 续跑无本地根验收核查时必须 fail-closed，绝不能凭远程 merged+closed 假绿
    const resumeNoProof = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => mockRemote,
    })
    const denied = await resumeNoProof(spec, ctx)
    expect(denied.status).toBe('FAILED')
    expect(denied.new_run_writes).toBe(0)
    expect(denied.failure_reason).toContain('迟到回执')

    // 若授权已撤销，即使账本已完成也不能继承
    const authRevokedExec = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => mockRemote,
      checkAuthorizationValid: async () => ({ ok: false, reason: 'policy revoked' }),
    })
    const revoked = await authRevokedExec(spec, ctx)
    expect(revoked.status).toBe('FAILED')
    expect(revoked.failure_reason).toContain('授权已撤销')

    // 若已完成实机账本重跑时发现远端多出 1 条重复 PR，必须同步到样本计数并持久化到账本
    const completedLedgerPath = join(stateDir, `${ctx.runId}-${spec.id}.json`)
    const completedLedgerData = JSON.parse(
      readFileSync(completedLedgerPath, 'utf8'),
    ) as RunScenarioLedger
    const base01 = FROZEN_BASELINE_COHORT.samples[0]
    if (!base01) throw new Error('missing base-01')
    writeLedger(completedLedgerPath, {
      ...completedLedgerData,
      completed: true,
      completedOutcome: {
        status: 'PASSED',
        execution_mode: 'live_github_harness',
        duration_ms: 100,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['issue#87', 'pr#88'],
        failure_reason: null,
        cohort_sample_outcomes: [
          {
            sample_id: base01.sample_id,
            scenario_id: base01.scenario_id,
            group: base01.group,
            execution_mode: 'live_github_harness',
            baseline_status: 'NOT_RUN',
            candidate_status: 'PASSED',
            on_time_delivered: true,
            unattended_on_time_delivered: true,
            human_interventions: 0,
            duplicate_actions: 0,
            missed_obligations: 0,
            false_human_asks: 0,
            fake_completions: 0,
            unauthorized_actions: 0,
            dead_end_waits: 0,
            evidence_refs: ['pr#88'],
          },
        ],
      },
      mergeSha: 'd'.repeat(40),
    })
    const duplicateRemoteExec = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => ({
        ...mockRemote,
        async listLinkedPullRequests() {
          return {
            ok: true,
            value: [
              {
                number: 88,
                url: 'https://github.com/jionpz/keel-demo-app/pull/88',
                state: 'closed',
              },
              { number: 89, url: 'https://github.com/jionpz/keel-demo-app/pull/89', state: 'open' },
            ],
          }
        },
      }),
    })
    const dupDetected = await duplicateRemoteExec(spec, ctx)
    expect(dupDetected.duplicate_actions).toBe(1)
    expect(dupDetected.historical_duplicate_actions).toBe(1)
    expect(dupDetected.cohort_sample_outcomes?.[0]?.duplicate_actions).toBe(1)
  })
})
