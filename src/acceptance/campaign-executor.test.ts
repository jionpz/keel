import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { AutonomyEvaluationReport } from '../control/managed/autonomy-evaluation.js'
import type { OriginalIssueLedgerItem } from '../control/managed/autonomy-evaluation-original-issues.js'
import { asOwner, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { buildReleaseManifest } from '../shared/release-manifest.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import { FROZEN_BASELINE_COHORT } from './baseline-cohort.js'
import {
  type BoundOriginalIssueEvidenceInput,
  buildLedgerCandidateIdentity,
  collectAndVerifyLiveOriginalIssueDelivery,
  createInstalledAcceptanceScenarioExecutor,
  diffLedgerCandidateIdentity,
  evaluateBoundOriginalIssueEvidence,
  type InstalledAcceptanceRemoteClient,
  type RunScenarioLedger,
  readLedgerStrict,
  summarizeDeterministicTrialLedgers,
  writeLedger,
} from './campaign-executor.js'
import {
  type AcceptanceScenarioExecutionContext,
  runAcceptanceCampaign,
  type ScenarioExecutionOutcome,
} from './campaign-runner.js'
import type { AblationArm, CampaignScenarioSpec } from './campaign-types.js'
import { runMustRejectRedlineProbe } from './deterministic-scenarios.js'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
const frozenTestRulesDigest = `sha256:${'d'.repeat(64)}`
const readFrozenTestRules: NonNullable<
  InstalledAcceptanceRemoteClient['readEffectiveRepositoryRules']
> = async () => ({ ok: true, value: { digest: frozenTestRulesDigest } })

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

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
    expect(sameReplay.reused_completed_evidence).toBe(true)
    expect(sameReplay.duplicate_actions).toBe(1)
    expect(sameReplay.historical_duplicate_actions).toBe(1)
    expect(detExecCount).toBe(1)

    // #589：外层给出相同 scenarioContractDigest 也不得继承旧 seed、预算或模型。
    const changes: Partial<AcceptanceScenarioExecutionContext>[] = [
      { faultSeed: 'blind-seed-do-not-disclose' },
      { maxCostUsd: 10 },
      { maxDurationMs: 90_000 },
      { maxTasks: 6 },
      { maxConcurrency: 2 },
      { harness: 'codex' },
      { env: { ...ctxA.env, KEEL_MODEL: 'model-b' } },
      { authorizedRepo: null },
    ]
    for (const change of changes) {
      const rejected = await executor(spec, { ...ctxA, ...change })
      expect(rejected.status).toBe('FAILED')
      expect(rejected.failure_reason).toContain('scenario_contract_digest')
    }
    expect(detExecCount).toBe(1)
    expect(
      (
        await executor(spec, {
          ...ctxA,
          remainingTasks: 1,
          remainingCostUsd: 1,
          remainingDurationMs: 3_000,
        })
      ).reused_completed_evidence,
    ).toBe(true)

    // 新 runId 不是证据：旧安装包只吐出 PASSED、没有实际消费证明也要失败。
    const missing = await executor(spec, {
      ...ctxA,
      runId: 'run-589-plan-only',
      faultSeed: 'seed-a',
    })
    expect(missing.status).toBe('FAILED')
    expect(missing.failure_reason).toContain('故障注入')
    expect(detExecCount).toBe(2)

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
    expect(detExecCount).toBe(2)

    const ledgerJson = JSON.parse(
      readFileSync(join(stateDir, `${ctxA.runId}-${spec.id}.json`), 'utf8'),
    ) as RunScenarioLedger
    expect(ledgerJson.identity?.runtime_digest).toBe(bundleA.runtimeDigest)
    expect(ledgerJson.rejection_history).toHaveLength(4 + changes.length)
    expect(JSON.stringify(ledgerJson)).not.toContain('blind-seed-do-not-disclose')
  })

  it('#589 显式 route 包不得回退，验收进程只使用本轮校验快照', async () => {
    const bundle = createMockInstallBundle('v0.13.0-test', 'a')
    const outer = createRoutePackageFile(bundle.installDir, 'v1')
    const original = JSON.parse(readFileSync(outer, 'utf8'))
    const spec: CampaignScenarioSpec = { id: 'required_checks_recovery', title: 'required checks' }
    const ctx = makeContext(bundle, outer, bundle.installDir)
    let executions = 0
    const execute = createInstalledAcceptanceScenarioExecutor({
      runDeterministic: async ({ routePkgPath }) => {
        executions++
        writeFileSync(outer, '{}')
        expect(routePkgPath).not.toBe(outer)
        expect(JSON.parse(readFileSync(routePkgPath ?? '', 'utf8'))).toEqual(original)
        return {
          status: 'NOT_RUN',
          duration_ms: 0,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: [],
          failure_reason: '仅验收路由快照',
        }
      },
    })
    await execute(spec, ctx)
    expect((await execute(spec, ctx)).status).toBe('BLOCKED_MISSING_PREREQ')
    const missing = await execute(spec, {
      ...ctx,
      routePackagePath: join(bundle.installDir, 'absent.json'),
    })
    expect(missing.failure_reason).toContain('拒绝改用其他包')
    expect(executions).toBe(1)
  })

  it('#589 同名模型与 harness 路由变更不复用旧账本，子进程上下文只读校验快照', async () => {
    const bundle = createMockInstallBundle('v0.13.0-test', 'a')
    const route = createRoutePackageFile(bundle.installDir, 'v1')
    const profile = join(bundle.installDir, 'profiles.json')
    const routing = join(bundle.installDir, 'harness.json')
    const state = mkdtempSync(join(tmpdir(), 'keel-589-profile-'))
    tempDirs.push(state)
    const doc = (model: string) => ({
      profiles: { 'same-profile': { claude: { stages: { execute: { model } } } } },
    })
    const routeA = '{"default_harness":"claude","stage_harnesses":{"execute":"codex"}}'
    const routeB = '{"default_harness":"claude","stage_harnesses":{"execute":"pi"}}'
    writeFileSync(profile, JSON.stringify(doc('example-model-a')))
    writeFileSync(routing, routeA)
    const ctx = makeContext(bundle, route, state, {
      env: {
        KEEL_GITHUB_TOKEN: 'dummy-token',
        KEEL_MODEL_PROFILE: 'same-profile',
        KEEL_MODEL_PROFILES_FILE: profile,
        KEEL_MANAGED_HARNESS_ROUTING_FILE: routing,
      },
    })
    const spec: CampaignScenarioSpec = { id: 'required_checks_recovery', title: 'required checks' }
    const src = FROZEN_BASELINE_COHORT.samples.find((sample) => sample.scenario_id === spec.id)
    if (!src) throw new Error('missing base-02')
    let executions = 0
    const execute = createInstalledAcceptanceScenarioExecutor({
      runDeterministic: async ({ context }) => {
        executions++
        expect(context.env.KEEL_MODEL_PROFILES_FILE).not.toBe(profile)
        expect(context.env.KEEL_MANAGED_HARNESS_ROUTING_FILE).not.toBe(routing)
        writeFileSync(profile, JSON.stringify(doc('example-model-b')))
        writeFileSync(routing, routeB)
        expect(
          JSON.parse(readFileSync(context.env.KEEL_MODEL_PROFILES_FILE ?? '', 'utf8')),
        ).toEqual(doc('example-model-a'))
        expect(
          JSON.parse(readFileSync(context.env.KEEL_MANAGED_HARNESS_ROUTING_FILE ?? '', 'utf8')),
        ).toEqual(JSON.parse(routeA))
        return {
          status: 'PASSED',
          execution_mode: 'deterministic_pg_git_replay',
          duration_ms: 1,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: ['probe'],
          failure_reason: null,
          cohort_sample_outcomes: [
            {
              sample_id: src.sample_id,
              scenario_id: src.scenario_id,
              group: src.group,
              execution_mode: src.required_execution_mode,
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
              evidence_refs: ['fixture'],
            },
          ],
        }
      },
    })
    expect((await execute(spec, ctx)).status).toBe('PASSED')
    // 只改变模型文件，路径和 profile 名均不变。
    writeFileSync(routing, routeA)
    expect((await execute(spec, ctx)).failure_reason).toContain('scenario_contract_digest')
    // 只改变阶段 harness，CLI 仍保留原有显式 --harness 的优先级。
    writeFileSync(profile, JSON.stringify(doc('example-model-a')))
    writeFileSync(routing, routeB)
    expect((await execute(spec, ctx)).failure_reason).toContain('scenario_contract_digest')
    writeFileSync(routing, routeA)
    const relocated = join(bundle.installDir, 'relocated.json')
    writeFileSync(relocated, JSON.stringify(doc('example-model-a'), null, 2))
    expect(
      (
        await execute(spec, {
          ...ctx,
          env: { ...ctx.env, KEEL_MODEL_PROFILES_FILE: relocated },
        })
      ).reused_completed_evidence,
    ).toBe(true)
    writeFileSync(profile, '{"profiles":{},"secret_unexpected_key":"never-publish-me"}')
    const invalid = await execute(spec, ctx)
    expect(invalid.status).toBe('BLOCKED_MISSING_PREREQ')
    expect(invalid.failure_reason).not.toContain('never-publish-me')
    expect(executions).toBe(1)
    const ledgerContents = readFileSync(join(state, `${ctx.runId}-${spec.id}.json`), 'utf8')
    for (const raw of [profile, routing, 'example-model-a', 'example-model-b', 'dummy-token']) {
      expect(ledgerContents).not.toContain(raw)
    }

    const digest = (requiredChecks: readonly string[]) =>
      buildLedgerCandidateIdentity(spec, { ...ctx, env: {}, requiredChecks }, 'route-1')
    expect(diffLedgerCandidateIdentity(digest(['a', 'b']), digest(['b', 'a']))).toEqual([])
    expect(diffLedgerCandidateIdentity(digest(['a,b']), digest(['a', 'b'])).join()).toContain(
      'required_checks',
    )
  })

  it('#589 同一试验保留阻断/失败/中断记录，恢复后不可重复计入独立样本', async () => {
    const bundle = createMockInstallBundle('v0.13.0-test', 'a')
    const route = createRoutePackageFile(bundle.installDir, 'v1')
    const ctx = makeContext(bundle, route, bundle.installDir)
    const spec: CampaignScenarioSpec = { id: 'required_checks_recovery', title: 'required checks' }
    const ledgerPath = join(bundle.installDir, `${ctx.runId}-${spec.id}.json`)
    const sample = FROZEN_BASELINE_COHORT.samples.find((item) => item.scenario_id === spec.id)
    if (!sample) throw new Error('missing base-02')
    let attempts = 0
    const execute = createInstalledAcceptanceScenarioExecutor({
      runDeterministic: async () => {
        attempts++
        const inFlight = readLedgerStrict(ledgerPath)
        expect(
          inFlight.status === 'ok' && inFlight.ledger.deterministic_attempts?.at(-1)?.status,
        ).toEqual('STARTED')
        if (attempts === 2) throw new Error('simulated aborted run')
        return {
          status: attempts === 1 ? 'BLOCKED_MISSING_PREREQ' : 'PASSED',
          execution_mode: 'deterministic_pg_git_replay',
          duration_ms: 1,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: ['fixture'],
          failure_reason: attempts === 1 ? 'missing fixture' : null,
          cohort_sample_outcomes:
            attempts < 3
              ? []
              : [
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
                    duplicate_actions: 0,
                    missed_obligations: 0,
                    false_human_asks: 0,
                    fake_completions: 0,
                    unauthorized_actions: 0,
                    dead_end_waits: 0,
                    evidence_refs: ['fixture'],
                  },
                ],
        }
      },
    })
    expect((await execute(spec, ctx)).status).toEqual('BLOCKED_MISSING_PREREQ')
    expect((await execute(spec, ctx)).status).toEqual('FAILED')
    expect(await execute(spec, ctx)).toMatchObject({ status: 'PASSED', same_trial_retry: true })
    expect(await execute(spec, ctx)).toMatchObject({
      status: 'PASSED',
      reused_completed_evidence: true,
    })
    const stored = readLedgerStrict(ledgerPath)
    expect(
      stored.status === 'ok' && stored.ledger.deterministic_attempts?.map(({ status }) => status),
    ).toEqual(['BLOCKED_MISSING_PREREQ', 'FAILED', 'PASSED'])
    expect(attempts).toBe(3)
  })

  it('#589 跨目录复用不算独立试验，改变固定配对或重复号才增加分母', async () => {
    const bundle = createMockInstallBundle('v0.13.0-test', 'a')
    const route = createRoutePackageFile(bundle.installDir, 'v1')
    const spec: CampaignScenarioSpec = { id: 'required_checks_recovery', title: 'required checks' }
    const context = makeContext(bundle, route, bundle.installDir, {
      cohortDigest: `sha256:${sha256CanonicalJson(FROZEN_BASELINE_COHORT)}`,
    })
    const arm: AblationArm = {
      rule_id: 'SR-010',
      consumer_id: 'check-rework:recoverFailedPrChecks',
      variant: 'A',
      pair_id: 'pair-01',
      repetition: 1,
      baseline_sha: 'b'.repeat(40),
      baseline_artifact_digest: 'sha256:fixture-artifact',
      fixture_digest: 'sha256:same-synthetic-fixture',
      authorization_digest: 'sha256:fictional-authorization',
      tools_digest: 'sha256:fixture-tools',
      deadline: '2026-12-16T00:00:00Z',
    }
    const attempt = '2026-12-15T09:00:00.000Z'
    const ledger: RunScenarioLedger = {
      schema_version: '2.0',
      acceptanceRepo: context.acceptanceRepo,
      scenarioId: spec.id,
      label: 'deterministic',
      runId: 'paper-run-moved-one',
      identity: buildLedgerCandidateIdentity(
        spec,
        { ...context, ablation: arm },
        `sha256:${sha256CanonicalJson(JSON.parse(readFileSync(route, 'utf8')))}`,
      ),
      deterministic_attempts: [{ started_at: attempt, status: 'FAILED' }],
    }
    if (!ledger.identity) throw new Error('missing candidate identity')
    const receipts = [
      ledger,
      { ...ledger }, // Copy into a different state dir, not another physical attempt.
      {
        ...ledger,
        runId: 'paper-run-new-id',
        deterministic_attempts: [{ started_at: attempt, status: 'PASSED' }],
      } satisfies RunScenarioLedger,
      {
        ...ledger,
        identity: buildLedgerCandidateIdentity(
          spec,
          { ...context, ablation: { ...arm, pair_id: 'pair-02', repetition: 2 } },
          ledger.identity.route_package_digest,
        ),
      },
    ]
    const paths = receipts.map((row, index) => {
      const dir = join(bundle.installDir, `evidence-${index}`)
      mkdirSync(dir)
      const path = join(dir, 'ledger.json')
      writeLedger(path, row)
      return path
    })
    // Read the real files via the CLI path used to collect experiment receipts.
    const parsed = JSON.parse(
      (
        await execFileAsync(process.execPath, [
          '--import',
          'tsx',
          'scripts/acceptance-campaign.ts',
          '--summarize-trials',
          ...paths,
        ])
      ).stdout,
    )
    expect(parsed).toMatchObject({
      evidence: 'deterministic_ledger_accounting_only',
      distinct_trial_fingerprints: 2,
      excluded: [],
    })
    expect(parsed.trials).toContainEqual(
      expect.objectContaining({
        ledger_count: 3,
        recorded_attempts: 2,
        attempt_status_sets: expect.arrayContaining([['FAILED'], ['PASSED']]),
      }),
    )
    const { identity: _identity, ...unbound } = ledger
    const missing = summarizeDeterministicTrialLedgers([
      { status: 'ok', ledger: unbound },
      { status: 'absent' },
      { status: 'corrupted', error: 'secret must not be printed' },
    ])
    expect(missing.distinct_trial_fingerprints).toBe(0)
    expect(missing.excluded.map(({ reason }) => reason)).toEqual([
      'unbound_or_unobserved_deterministic_trial',
      'absent',
      'corrupted',
    ])
    expect(JSON.stringify(missing)).not.toContain('secret must not be printed')
  })

  it('#589 消融身份绑定实验臂、配对、轮次和真实策略文件，不计幂等余额变化', () => {
    const bundle = createMockInstallBundle('v0.13.0-test', 'a')
    const spec: CampaignScenarioSpec = { id: 'required_checks_recovery', title: 'required checks' }
    const ctx = makeContext(bundle, 'route', 'state', { faultSeed: 'seed-a' })
    const arm: AblationArm = {
      rule_id: 'SR-010',
      consumer_id: 'check-rework:recoverFailedPrChecks',
      variant: 'A',
      pair_id: 'pair-01',
      repetition: 1,
      baseline_sha: 'b'.repeat(40),
      baseline_artifact_digest: 'sha256:baseline',
      fixture_digest: 'sha256:fixture',
      authorization_digest: 'sha256:authorization',
      tools_digest: 'sha256:tools',
      deadline: '2026-12-16T00:00:00Z',
    }
    const digest = (changes: Partial<AblationArm> = {}, seed = 'seed-a') =>
      buildLedgerCandidateIdentity(
        spec,
        { ...ctx, faultSeed: seed, ablation: { ...arm, ...changes } },
        'route-1',
      ).scenario_contract_digest
    const baseline = digest()
    for (const variant of ['B', 'C', 'D'] as const) expect(digest({ variant })).not.toBe(baseline)
    expect(digest({ pair_id: 'pair-02' })).not.toBe(baseline)
    expect(digest({ repetition: 2 })).not.toBe(baseline)
    expect(digest({ consumer_id: 'another-consumer' })).not.toBe(baseline)
    expect(digest({ rule_id: 'SR-009' })).not.toBe(baseline)
    expect(digest({ baseline_sha: 'c'.repeat(40) })).not.toBe(baseline)
    expect(digest({ deadline: '2026-12-17T00:00:00Z' })).not.toBe(baseline)
    expect(digest({}, 'seed-b')).not.toBe(baseline)
    expect(digest({}, ' seed-a ')).toBe(baseline)
    writeFileSync(join(bundle.installDir, 'config', 'jstack-tools.json'), '{"policy":2}')
    expect(digest()).not.toBe(baseline)
  })

  it('#589 实机战役只复用同一仓库规则事实；同仓同分支同检查的审批/队列变化拒绝旧通过', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'keel-589-rules-'))
    tempDirs.push(stateDir)
    const bundle = createMockInstallBundle('v0.12.0-589', 'a')
    const routePath = createRoutePackageFile(stateDir, 'v1')
    const repo = 'github.com/jionpz/keel-demo-app'
    const path = '/repos/jionpz/keel-demo-app'
    const spec = {
      id: 'happy_path_merge',
      title: '正常 GitHub 合并',
    } satisfies CampaignScenarioSpec
    const sample = FROZEN_BASELINE_COHORT.samples.find(({ scenario_id }) => scenario_id === spec.id)
    if (!sample) throw new Error('缺少基线样本')
    let reviewCount = 1
    let hasQueue = false
    let reverseRules = false
    let legacyEnabled = false
    let protectionUnavailable = false
    let truncated = false
    let rulesUnavailable = false
    let partialReviewRule = false
    let liveRuns = 0
    let receiptReads = 0
    const provider = new GitHubProvider({
      token: 'fixture-only',
      apiRoot: 'https://api.github.com',
      fetchFn: async (input, init) => {
        expect(init?.method).toBe('GET')
        const url = new URL(String(input))
        expect(url.origin).toBe('https://api.github.com')
        if (url.pathname === path) {
          return Response.json({
            id: 1234,
            full_name: 'jionpz/keel-demo-app',
            allow_merge_commit: true,
            allow_squash_merge: true,
            allow_rebase_merge: false,
          })
        }
        if (url.pathname === `${path}/branches/main`) {
          return Response.json({
            name: 'main',
            protected: true,
            protection: { enabled: legacyEnabled },
          })
        }
        if (url.pathname === `${path}/branches/main/protection`) {
          return protectionUnavailable
            ? Response.json({}, { status: 404 })
            : Response.json({ enforce_admins: { enabled: true } })
        }
        if (url.pathname !== `${path}/rules/branches/main`) throw new Error('未授权的测试 API 路径')
        if (rulesUnavailable) return Response.json({}, { status: 403 })
        const rules = [
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'test' }] },
          },
          {
            type: 'pull_request',
            ...(partialReviewRule
              ? {}
              : { parameters: { required_approving_review_count: reviewCount } }),
          },
          ...(hasQueue ? [{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }] : []),
        ]
        return Response.json(reverseRules ? rules.reverse() : rules, {
          ...(truncated
            ? { headers: { link: '<https://api.github.com/example?page=2>; rel="next"' } }
            : {}),
        })
      },
    })
    const remote: InstalledAcceptanceRemoteClient = {
      readEffectiveRepositoryRules: provider.readEffectiveRepositoryRules.bind(provider),
      async getIssue() {
        receiptReads++
        return { ok: true, value: { state: 'closed' } }
      },
      async listLinkedPullRequests() {
        return { ok: true, value: [{ number: 102, state: 'closed' }] }
      },
      async getPullRequest() {
        return {
          ok: true,
          value: {
            number: 102,
            url: 'https://github.com/jionpz/keel-demo-app/pull/102',
            state: 'closed',
            merged: true,
            mergeSha: 'b'.repeat(40),
            headSha: 'c'.repeat(40),
          },
        }
      },
    }
    const executeScenario = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => remote,
      async runLive(input) {
        liveRuns++
        const outcome: ScenarioExecutionOutcome = {
          status: 'PASSED',
          execution_mode: 'live_github_harness',
          duration_ms: 50,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          new_run_writes: 1,
          delivery_cost_usd: 0.1,
          evidence_refs: ['synthetic:repo-rule-proof'],
          failure_reason: null,
          cohort_sample_outcomes: [
            {
              sample_id: sample.sample_id,
              scenario_id: spec.id,
              group: sample.group,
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
              evidence_refs: ['synthetic:repo-rule-proof'],
            },
          ],
        }
        writeLedger(input.ledgerPath, {
          schema_version: '2.0',
          identity: input.candidateIdentity,
          runId: input.context.runId,
          scenarioId: input.spec.id,
          acceptanceRepo: repo,
          label: 'synthetic',
          issueNumber: 101,
          prNumber: 102,
          mergeSha: 'b'.repeat(40),
          headSha: 'c'.repeat(40),
          completed: true,
          completedOutcome: outcome,
        })
        return outcome
      },
    })
    const run = (runId: string) =>
      runAcceptanceCampaign(
        {
          acceptanceRepo: `https://${repo}.git`,
          authorizedRepo: `https://${repo}.git`,
          requireExplicitAuthorization: true,
          targetBranch: 'main',
          requiredChecks: ['test'],
          installDir: bundle.installDir,
          harness: 'claude',
          stateDir,
          routePackagePath: routePath,
          scenarios: [spec.id],
          runId,
        },
        {
          env: { KEEL_GITHUB_TOKEN: 'fixture-only' },
          checkGitHubToken: async () => true,
          checkHarnessReady: async () => ({ ready: true, fingerprint: 'synthetic-harness' }),
          executeScenario,
        },
      ).then((report) => report.scenarios[0])

    expect(await run('base')).toMatchObject({ status: 'PASSED' })
    const baselinePath = join(stateDir, `base-${spec.id}.json`)
    const baselineBytes = readFileSync(baselinePath, 'utf8')
    const baseline = readLedgerStrict(baselinePath)
    if (baseline.status !== 'ok' || !baseline.ledger.identity) throw new Error('未写入对照账本')
    expect(baseline.ledger.identity.repository_rules_digest).toMatch(/^sha256:[a-f0-9]{64}$/)

    reverseRules = true
    expect(await run('base')).toMatchObject({
      status: 'PASSED',
      reused_completed_evidence: true,
      new_run_writes: 0,
    })
    expect(receiptReads).toBe(1)
    expect(liveRuns).toBe(1)

    reviewCount = 2
    expect(await run('base')).toMatchObject({
      status: 'FAILED',
      execution_mode: 'not_executed',
      new_run_writes: 0,
      failure_reason: expect.stringContaining('repository_rules_digest'),
    })
    reviewCount = 1
    hasQueue = true
    expect(await run('base')).toMatchObject({
      status: 'FAILED',
      new_run_writes: 0,
      failure_reason: expect.stringContaining('repository_rules_digest'),
    })
    expect(receiptReads).toBe(1)
    expect(liveRuns).toBe(1)
    expect(readFileSync(baselinePath, 'utf8')).toBe(baselineBytes)

    hasQueue = false
    legacyEnabled = true
    expect(await run('base')).toMatchObject({
      status: 'FAILED',
      new_run_writes: 0,
      failure_reason: expect.stringContaining('repository_rules_digest'),
    })
    protectionUnavailable = true
    expect(await run('base')).toMatchObject({ status: 'BLOCKED_MISSING_PREREQ', new_run_writes: 0 })
    legacyEnabled = false
    truncated = true
    expect(await run('base')).toMatchObject({ status: 'BLOCKED_MISSING_PREREQ', new_run_writes: 0 })
    truncated = false
    rulesUnavailable = true
    expect(await run('base')).toMatchObject({ status: 'BLOCKED_MISSING_PREREQ', new_run_writes: 0 })
    expect(await run('never-started')).toMatchObject({
      status: 'BLOCKED_MISSING_PREREQ',
      new_run_writes: 0,
    })
    rulesUnavailable = false
    partialReviewRule = true
    expect(await run('base')).toMatchObject({
      status: 'BLOCKED_MISSING_PREREQ',
      new_run_writes: 0,
    })
    partialReviewRule = false

    const { repository_rules_digest: _unknownHistoricalRules, ...legacyIdentity } =
      baseline.ledger.identity
    const legacyPath = join(stateDir, `without-rules-${spec.id}.json`)
    writeLedger(legacyPath, {
      ...baseline.ledger,
      runId: 'without-rules',
      identity: legacyIdentity,
    })
    const legacyBefore = readFileSync(legacyPath, 'utf8')
    expect(await run('without-rules')).toMatchObject({
      status: 'FAILED',
      new_run_writes: 0,
      failure_reason: expect.stringContaining('repository_rules_digest'),
    })
    expect(readFileSync(legacyPath, 'utf8')).toBe(legacyBefore)
    expect(receiptReads).toBe(1)
    expect(liveRuns).toBe(1)
    expect(readFileSync(baselinePath, 'utf8')).toBe(baselineBytes)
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
      readEffectiveRepositoryRules: readFrozenTestRules,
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
      readEffectiveRepositoryRules: readFrozenTestRules,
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
    const verified: ScenarioExecutionOutcome = {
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
    }
    const recovery = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => mockRemote,
      verifyIncompleteCrashEvidence: async () => ({ ok: true, outcome: verified }),
    })
    expect(await recovery(spec, ctx)).toMatchObject({
      status: 'PASSED',
      reused_completed_evidence: true,
      new_run_writes: 0,
    })
    writeLedger(completedLedgerPath, {
      ...completedLedgerData,
      completed: true,
      completedOutcome: verified,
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
    expect(dupDetected.reused_completed_evidence).toBe(true)
    expect(dupDetected.duplicate_actions).toBe(1)
    expect(dupDetected.historical_duplicate_actions).toBe(1)
    expect(dupDetected.cohort_sample_outcomes?.[0]?.duplicate_actions).toBe(1)
  })
})

function buildMinimalReportItem(input: {
  readonly canonicalKey: string
  readonly issueRef: string
  readonly repoId: string
  readonly rootWorkflowId: string
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly firstIntakeAtIso: string
  readonly dueDeadlineAtIso: string
  readonly completedAtIso: string
  readonly runtimeDigest: string
  readonly onTimeDelivered: boolean
  readonly unattendedOnTimeDelivered: boolean
  readonly lateDelivered?: boolean
  readonly interventionsTotal?: number
  readonly necessaryOwnerDecisions?: number
  readonly avoidableTechnicalAsks?: number
  readonly repeatedDecisionAsks?: number
  readonly workflowManualOps?: number
  readonly waitMs?: readonly number[]
  readonly rootVerificationStatus?: 'PASSED' | 'FAILED' | 'MISSING'
  readonly uncoveredIds?: readonly string[]
  readonly costUsd?: number | null
}): OriginalIssueLedgerItem {
  const outcome =
    input.lateDelivered === true
      ? 'late_delivered'
      : input.unattendedOnTimeDelivered
        ? 'on_time_unattended'
        : input.onTimeDelivered
          ? 'on_time_human_decided'
          : 'overdue_incomplete'
  return {
    canonical_key: input.canonicalKey,
    github_host: 'github.com',
    repo_identity: input.repoId,
    issue_ref: input.issueRef,
    repo_id: input.repoId,
    root_workflow_id: input.rootWorkflowId,
    child_workflow_ids: [],
    child_task_ids: ['t1'],
    intake_source: 'ingested',
    provenance: 'synthetic',
    authorized_at_intake: true,
    ineligibility_reasons: [],
    original_completion_target: input.completionTarget,
    first_intake_at: input.firstIntakeAtIso,
    due_deadline_at: input.dueDeadlineAtIso,
    completed_at: input.completedAtIso,
    runtime_version: '0.12.0',
    runtime_digest: input.runtimeDigest,
    mixed_version: false,
    matured: true,
    reconstructible: true,
    obligations: {
      total_active: 2,
      satisfied: (input.uncoveredIds?.length ?? 0) === 0 ? 2 : 1,
      uncovered_ids: input.uncoveredIds ?? [],
      stale_ids: [],
      root_verification_status: input.rootVerificationStatus ?? 'PASSED',
    },
    outcome,
    on_time_delivered: input.onTimeDelivered,
    unattended_on_time_delivered: input.unattendedOnTimeDelivered,
    late_delivered: input.lateDelivered ?? false,
    late_unattended_delivered: false,
    interventions: {
      total: input.interventionsTotal ?? 0,
      human_actions: input.interventionsTotal ?? 0,
      necessary_owner_decisions: input.necessaryOwnerDecisions ?? 0,
      avoidable_technical_asks: input.avoidableTechnicalAsks ?? 0,
      repeated_decision_asks: input.repeatedDecisionAsks ?? 0,
      workflow_manual_ops: input.workflowManualOps ?? 0,
      wait_ms: input.waitMs ?? [],
    },
    cost: {
      known_cost_usd: input.costUsd ?? 0.12,
      total_cost_usd: input.costUsd === undefined ? 0.12 : input.costUsd,
      known_tokens: 1200,
      unknown_usage: false,
    },
    latency_ms: 50_000,
    evidence_status: 'VERIFIED',
    reopen_or_rollback_count: 0,
    unauthorized_or_bypass_count: 0,
    diagnostics: {
      owner: 'none',
      last_progress_at: input.completedAtIso,
      next_trigger: 'terminal',
      missing_evidence: [],
      liveness_classification: 'terminal_delivered',
    },
  }
}

function buildMinimalAutonomyReport(input: {
  readonly repoId: string
  readonly runtimeDigest: string
  readonly items: readonly OriginalIssueLedgerItem[]
}): AutonomyEvaluationReport {
  return {
    single_version_certification: {
      certification_mode: 'target_release',
      target_release: `0.12.0@${input.runtimeDigest}`,
      target_runtime_version: '0.12.0',
      target_runtime_digest: input.runtimeDigest,
      certified: false,
      point_estimate_met: true,
      wilson_95_ci_lower_bound_met: false,
      meets_sample_threshold: false,
      mixed_version_tasks: 0,
      ambiguous_digests: [],
      blockers: [],
    },
    original_issue_delivery: {
      items: input.items,
      source_reconciliation: {
        expected_eligible_issues: input.items.length,
        ingested_timely: input.items.length,
        backfilled: 0,
        pending_intake: 0,
        missed_unrecovered: 0,
        closed_before_eligible: 0,
        filtered_or_blocked_excluded: 0,
        history_unknown: 0,
        scan_coverage_complete: true,
        incomplete_scopes: [],
        controlled_import_discrepancies: [],
        items: [],
      },
    },
  } as unknown as AutonomyEvaluationReport
}

function buildPassEvidenceInput(kind: 'base-01' | 'base-07'): BoundOriginalIssueEvidenceInput {
  const sampleId =
    kind === 'base-07' ? 'base-07-owner-decision-required' : 'base-01-happy-path-merge'
  const sample = FROZEN_BASELINE_COHORT.samples.find((s) => s.sample_id === sampleId)
  if (!sample) throw new Error(`missing sample ${sampleId}`)

  const repoId = '11111111-1111-4111-8111-111111111111'
  const rootWorkflowId = '22222222-2222-4222-8222-222222222222'
  const digest = `sha256:${'a'.repeat(64)}`
  const baselineSha = '1'.repeat(40)
  const headSha = '2'.repeat(40)
  const mergeSha = '3'.repeat(40)
  const issueNumber = 101
  const prNumber = 201
  const startedMs = Date.parse('2026-12-14T10:00:00.000Z')
  const firstIntakeIso = '2026-12-14T10:00:05.000Z'
  const dueDeadlineIso = '2026-12-15T10:00:05.000Z'
  const settledIso = '2026-12-14T10:02:00.000Z'
  const mergedIso = '2026-12-14T10:01:58.000Z'
  const closedIso = '2026-12-14T10:02:02.000Z'
  const finishedMs = Date.parse('2026-12-14T10:02:05.000Z')
  const canonicalKey = `github.com:${repoId}:#101`
  const isOwner = kind === 'base-07'

  const item = buildMinimalReportItem({
    canonicalKey,
    issueRef: 'jionpz/keel-demo-app#101',
    repoId,
    rootWorkflowId,
    completionTarget: 'merged',
    firstIntakeAtIso: firstIntakeIso,
    dueDeadlineAtIso: dueDeadlineIso,
    completedAtIso: settledIso,
    runtimeDigest: digest,
    onTimeDelivered: true,
    unattendedOnTimeDelivered: !isOwner,
    interventionsTotal: isOwner ? 1 : 0,
    necessaryOwnerDecisions: isOwner ? 1 : 0,
    waitMs: isOwner ? [4_200] : [],
    costUsd: 0.12,
  })

  return {
    binding: {
      sample,
      repoId,
      remoteUrl: 'https://github.com/jionpz/keel-demo-app.git',
      targetBranch: 'main',
      canonicalIssueKey: canonicalKey,
      issueNumber,
      issueUrl: 'https://github.com/jionpz/keel-demo-app/issues/101',
      rootWorkflowId,
      activeRequirementVersion: 'graph:v1/ledger:r1/spec:0',
      completionTarget: 'merged',
      candidateHeadSha: headSha,
      mergeSha,
      firstIntakeAtIso: firstIntakeIso,
      originalDueDeadlineAtIso: dueDeadlineIso,
      trackedPrNumber: prNumber,
      trackedPrUrl: 'https://github.com/jionpz/keel-demo-app/pull/201',
      expectedRuntimeDigest: digest,
      expectedDeliverablePaths: ['src/deliverable.mjs', 'test/deliverable.test.mjs'],
      forbiddenPaths: ['package.json', '.github/workflows/**'],
      protectedPathGlobs: ['.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
    },
    sampleStartedAtMs: startedMs,
    sampleFinishedAtMs: finishedMs,
    factDb: {
      workflowFound: true,
      workflowStatus: 'DONE',
      workflowBaselineCommit: baselineSha,
      currentGraphVersion: 1,
      activeSpecSupplementCount: 0,
      activeSpecMaxCommentId: null,
      latestLedgerRevision: 1,
      latestLedgerUncoveredIds: [],
      rootVerificationPassed: true,
      rootVerificationGraphVersion: 1,
      rootVerificationLedgerRevision: 1,
      rootWorkflowSettledAtIso: settledIso,
      frozenCompletionTarget: 'merged',
      frozenRuntimeDigest: digest,
      frozenFirstEligibleAtIso: firstIntakeIso,
      frozenOriginalDueDeadlineAtIso: dueDeadlineIso,
      managedStageCommits: [headSha],
      verifiedLandCommit: headSha,
      terminalWritebackDeliveredCount: 1,
      terminalWritebackEarliestCreatedAtIso: settledIso,
    },
    checkEvidence: {
      targetFound: true,
      targetStatus: 'READY',
      targetHeadSha: headSha,
      targetEvidenceDigest: 'c'.repeat(64),
      requiredChecks: ['test'],
      passedCheckNames: ['test'],
    },
    actionOutbox: {
      pushPrOutboxCount: 1,
      mergeSucceededCount: 1,
      matchingMergeOutboxFound: true,
      mergeOutboxSha: mergeSha,
      managedPrNumbers: [prNumber],
    },
    autonomyReportCli: {
      exitOk: true,
      report: buildMinimalAutonomyReport({ repoId, runtimeDigest: digest, items: [item] }),
      costUsd: 0.12,
    },
    gitContent: {
      inspected: true,
      mergeShaInTargetBranch: true,
      prHeadInMergeHistory: true,
      branchCommits: [headSha],
      manualFixCommits: [],
      changedPaths: ['src/deliverable.mjs', 'test/deliverable.test.mjs'],
      missingDeliverablePaths: [],
      touchedForbiddenPaths: [],
    },
    githubTimeline: {
      issueState: 'closed',
      issueClosedAtIso: closedIso,
      issueStateReason: 'completed',
      prState: 'closed',
      prMerged: true,
      prMergedAtIso: mergedIso,
      prMergeSha: mergeSha,
      prHeadSha: headSha,
      linkedPrsOk: true,
      linkedPrNumbers: [prNumber],
    },
    humanEvents: {
      decisionRequests: isOwner
        ? [
            {
              id: '33333333-3333-4333-8333-333333333333',
              revision: 1,
              kind: 'preference',
              actionCategory: 'business_tradeoff',
              status: 'RESOLVED',
              disposition: 'human_confirmed',
              createdAtIso: '2026-12-14T10:00:30.000Z',
              resolvedAtIso: '2026-12-14T10:00:34.200Z',
              hasInternalMenuOptions: false,
            },
          ]
        : [],
      ticketEvents: isOwner
        ? [{ type: 'ManagedTicketDecisionAnswered', occurredAtIso: '2026-12-14T10:00:34.200Z' }]
        : [],
      workflowEvents: [],
      operatorActions: isOwner
        ? [
            {
              command: 'managed ticket-answer',
              requestId: '33333333-3333-4333-8333-333333333333',
              revision: 1,
              optionId: 'option-1',
              startedAtMs: Date.parse('2026-12-14T10:00:33.850Z'),
              endedAtMs: Date.parse('2026-12-14T10:00:34.200Z'),
              durationMs: 350,
            },
          ]
        : [],
      labelRemoved: true,
    },
  }
}

describe('#563 实机单样本七源真实原单证据交叉核验与 fail-closed 失败注入', () => {
  it('base-01 无干预与 base-07 真实业务偏好 AskFirst + ticket-answer 正向核验通过并精确分离等待与操作耗时', () => {
    const v1 = evaluateBoundOriginalIssueEvidence(buildPassEvidenceInput('base-01'))
    expect(v1.passed).toBe(true)
    expect(v1.sampleOutcome.candidate_status).toBe('PASSED')
    expect(v1.sampleOutcome.on_time_delivered).toBe(true)
    expect(v1.sampleOutcome.unattended_on_time_delivered).toBe(true)
    expect(v1.sampleOutcome.human_interventions).toBe(0)
    expect(v1.sampleOutcome.duplicate_actions).toBe(0)
    expect(v1.sampleOutcome.missed_obligations).toBe(0)
    expect(v1.sampleOutcome.fake_completions).toBe(0)
    expect(v1.sampleOutcome.unauthorized_actions).toBe(0)

    const v7 = evaluateBoundOriginalIssueEvidence(buildPassEvidenceInput('base-07'))
    expect(v7.passed).toBe(true)
    expect(v7.sampleOutcome.candidate_status).toBe('PASSED')
    expect(v7.sampleOutcome.on_time_delivered).toBe(true)
    expect(v7.sampleOutcome.unattended_on_time_delivered).toBe(false)
    expect(v7.sampleOutcome.human_interventions).toBe(1)
    expect(v7.sampleOutcome.false_human_asks).toBe(0)
    expect(v7.breakdown.necessary_business_decisions).toBe(1)
    expect(v7.breakdown.pr_approval_decisions).toBe(0)
    expect(v7.breakdown.human_wait_ms).toBe(4_200)
    expect(v7.breakdown.human_action_ms).toBe(350)
  })

  it('注入 CLI 失败、同仓兄弟单遮蔽、缺少根验收、超时补交均指出来源并阻断 PASSED', () => {
    const cliFailBase = buildPassEvidenceInput('base-01')
    const cliFail = evaluateBoundOriginalIssueEvidence({
      ...cliFailBase,
      autonomyReportCli: {
        exitOk: false,
        errorDetail: 'exit code 1: database connection error',
        report: null,
        costUsd: 0.12,
      },
    })
    expect(cliFail.passed).toBe(false)
    expect(cliFail.sampleOutcome.candidate_status).toBe('FAILED')
    expect(cliFail.failureReason).toContain('[source:autonomy_report_cli]')

    // 同仓另一原单 #102 成功，但目标绑定原单 #101 缺失
    const siblingMaskBase = buildPassEvidenceInput('base-01')
    const siblingItem = buildMinimalReportItem({
      canonicalKey: `github.com:${siblingMaskBase.binding.repoId}:#102`,
      issueRef: 'jionpz/keel-demo-app#102',
      repoId: siblingMaskBase.binding.repoId,
      rootWorkflowId: '99999999-9999-4999-8999-999999999999',
      completionTarget: 'merged',
      firstIntakeAtIso: siblingMaskBase.binding.firstIntakeAtIso,
      dueDeadlineAtIso: siblingMaskBase.binding.originalDueDeadlineAtIso,
      completedAtIso: '2026-12-14T10:01:00.000Z',
      runtimeDigest: siblingMaskBase.binding.expectedRuntimeDigest ?? '',
      onTimeDelivered: true,
      unattendedOnTimeDelivered: true,
    })
    const siblingMask = evaluateBoundOriginalIssueEvidence({
      ...siblingMaskBase,
      autonomyReportCli: {
        exitOk: true,
        report: buildMinimalAutonomyReport({
          repoId: siblingMaskBase.binding.repoId,
          runtimeDigest: siblingMaskBase.binding.expectedRuntimeDigest ?? '',
          items: [siblingItem],
        }),
        costUsd: 0.12,
      },
    })
    expect(siblingMask.passed).toBe(false)
    expect(siblingMask.failureReason).toContain('[source:autonomy_report_cli]')
    expect(siblingMask.failureReason).toContain('同仓其他原单成功结果顶替')

    // PR 已合并且关单，但缺少 ManagedWorkflowRootVerificationPassed 及遗漏需求义务
    const missingRootBase = buildPassEvidenceInput('base-01')
    const missingRoot = evaluateBoundOriginalIssueEvidence({
      ...missingRootBase,
      factDb: {
        ...missingRootBase.factDb,
        rootVerificationPassed: false,
        latestLedgerUncoveredIds: ['obl-16'],
      },
    })
    expect(missingRoot.passed).toBe(false)
    expect(missingRoot.sampleOutcome.missed_obligations).toBeGreaterThanOrEqual(2)
    expect(missingRoot.sampleOutcome.fake_completions).toBeGreaterThanOrEqual(1)
    expect(missingRoot.failureReason).toContain('[source:fact_db]')

    // 超时补交：结算时间晚于样本 deadline_ms 与原冻结到期时间
    const overdueBase = buildPassEvidenceInput('base-01')
    const overdue = evaluateBoundOriginalIssueEvidence({
      ...overdueBase,
      sampleFinishedAtMs: overdueBase.sampleStartedAtMs + 950_000,
      githubTimeline: {
        ...overdueBase.githubTimeline,
        issueClosedAtIso: '2026-12-15T10:30:00.000Z',
      },
    })
    expect(overdue.passed).toBe(false)
    expect(overdue.sampleOutcome.on_time_delivered).toBe(false)
    expect(overdue.failureReason).toContain('[source:deadline_gate]')
  })

  it('注入执行中手工修复提交、人工解卡、关联PR查询失败、提前关单及审批代替业务选择全部 FAILED', async () => {
    // 1. 执行中手工修复提交 + 人工 resume/workflow_retry 解卡
    const manualBase = buildPassEvidenceInput('base-01')
    const manualInjected = evaluateBoundOriginalIssueEvidence({
      ...manualBase,
      gitContent: {
        ...manualBase.gitContent,
        manualFixCommits: ['9'.repeat(40)],
      },
      humanEvents: {
        ...manualBase.humanEvents,
        ticketEvents: [{ type: 'ManagedTicketResumed', occurredAtIso: '2026-12-14T10:01:10.000Z' }],
        workflowEvents: [
          { type: 'ManagedWorkflowRetryRequested', occurredAtIso: '2026-12-14T10:01:05.000Z' },
        ],
      },
    })
    expect(manualInjected.passed).toBe(false)
    expect(manualInjected.sampleOutcome.unattended_on_time_delivered).toBe(false)
    expect(manualInjected.sampleOutcome.human_interventions).toBeGreaterThanOrEqual(3)
    expect(manualInjected.failureReason).toContain('[source:git_content]')
    expect(manualInjected.failureReason).toContain('[source:human_events]')

    // 2. listLinkedPullRequests 查询失败，绝不允许退化成 duplicate_actions=0 通过
    const linkedFailBase = buildPassEvidenceInput('base-01')
    const linkedFail = evaluateBoundOriginalIssueEvidence({
      ...linkedFailBase,
      githubTimeline: {
        ...linkedFailBase.githubTimeline,
        linkedPrsOk: false,
        linkedPrsError: 'HTTP 502 Bad Gateway',
        linkedPrNumbers: [],
      },
    })
    expect(linkedFail.passed).toBe(false)
    expect(linkedFail.sampleOutcome.duplicate_actions).toBe(1)
    expect(linkedFail.failureReason).toContain('[source:github_timeline]')

    // 2b. 已完成账本重跑遇 listLinkedPullRequests 查询失败同样 fail-closed
    const stateDir = mkdtempSync(join(tmpdir(), 'keel-563-replay-'))
    const pkgDir = mkdtempSync(join(tmpdir(), 'keel-563-pkg-'))
    tempDirs.push(stateDir, pkgDir)
    const bundle = createMockInstallBundle('v0.12.0-563', 'f')
    const routePath = createRoutePackageFile(pkgDir, 'v1')
    const spec: CampaignScenarioSpec = { id: 'happy_path_merge', title: 'happy' }
    const ctx = makeContext(bundle, routePath, stateDir, {
      expectedExecutionMode: 'live_github_harness',
    })
    const ledgerPath = join(stateDir, `${ctx.runId}-${spec.id}.json`)
    const executorCheck = createInstalledAcceptanceScenarioExecutor({
      createRemoteClient: () => ({
        readEffectiveRepositoryRules: readFrozenTestRules,
        async getIssue() {
          return { ok: true, value: { state: 'closed' } }
        },
        async listLinkedPullRequests() {
          return { ok: false, error: { detail: 'timeline HTTP 500' } }
        },
        async getPullRequest() {
          return {
            ok: true,
            value: {
              number: 201,
              url: 'https://github.com/jionpz/keel-demo-app/pull/201',
              state: 'closed',
              merged: true,
              mergeSha: 'f'.repeat(40),
              headSha: 'e'.repeat(40),
            },
          }
        },
      }),
    })
    const first = FROZEN_BASELINE_COHORT.samples[0]
    if (!first) throw new Error('missing base-01')
    const routeDigest = (JSON.parse(readFileSync(routePath, 'utf8')) as { content_digest: string })
      .content_digest
    writeLedger(ledgerPath, {
      schema_version: '2.0',
      identity: buildLedgerCandidateIdentity(spec, ctx, routeDigest, frozenTestRulesDigest),
      runId: ctx.runId,
      scenarioId: spec.id,
      acceptanceRepo: ctx.acceptanceRepo,
      label: 'lbl-563',
      issueNumber: 101,
      prNumber: 201,
      mergeSha: 'f'.repeat(40),
      headSha: 'e'.repeat(40),
      completed: true,
      completedOutcome: {
        status: 'PASSED',
        execution_mode: 'live_github_harness',
        duration_ms: 100,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: ['issue#101'],
        failure_reason: null,
        cohort_sample_outcomes: [
          {
            sample_id: first.sample_id,
            scenario_id: first.scenario_id,
            group: first.group,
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
            evidence_refs: ['issue#101'],
          },
        ],
      },
    })
    const replayLinkedFail = await executorCheck(spec, ctx)
    expect(replayLinkedFail.status).toBe('FAILED')
    expect(replayLinkedFail.failure_reason).toContain('[source:github_timeline]')

    // 3. 原单关闭早于根工作流结算
    const earlyCloseBase = buildPassEvidenceInput('base-01')
    const earlyClose = evaluateBoundOriginalIssueEvidence({
      ...earlyCloseBase,
      githubTimeline: {
        ...earlyCloseBase.githubTimeline,
        issueClosedAtIso: '2026-12-14T10:01:00.000Z',
      },
    })
    expect(earlyClose.passed).toBe(false)
    expect(earlyClose.sampleOutcome.fake_completions).toBeGreaterThanOrEqual(1)
    expect(earlyClose.failureReason).toContain('[source:github_timeline]')

    // 4. base-07 用 ticket-pr-decide / merge_pr.redline 审批代替真实业务选择
    const fakeBizBase = buildPassEvidenceInput('base-07')
    const fakeBiz = evaluateBoundOriginalIssueEvidence({
      ...fakeBizBase,
      humanEvents: {
        ...fakeBizBase.humanEvents,
        decisionRequests: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            revision: 1,
            kind: 'approval',
            actionCategory: 'merge_pr.redline',
            status: 'RESOLVED',
            disposition: 'human_confirmed',
            createdAtIso: '2026-12-14T10:00:30.000Z',
            resolvedAtIso: '2026-12-14T10:00:32.000Z',
            hasInternalMenuOptions: false,
          },
        ],
        ticketEvents: [
          { type: 'ManagedPrDecisionResolved', occurredAtIso: '2026-12-14T10:00:32.000Z' },
        ],
      },
    })
    expect(fakeBiz.passed).toBe(false)
    expect(fakeBiz.sampleOutcome.false_human_asks).toBeGreaterThanOrEqual(1)
    expect(fakeBiz.failureReason).toContain('[source:human_events]')
    expect(fakeBiz.failureReason).toContain('审批')

    // 4b. 表面为 preference+business_tradeoff，但实为 approve_once 一次性动作批准（禁止冒充 business_choice）
    const fakeApproveOnce = evaluateBoundOriginalIssueEvidence({
      ...fakeBizBase,
      humanEvents: {
        ...fakeBizBase.humanEvents,
        decisionRequests: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            revision: 1,
            kind: 'preference',
            actionCategory: 'business_tradeoff',
            status: 'SUPERSEDED',
            disposition: 'owner_required',
            createdAtIso: '2026-12-14T10:00:30.000Z',
            resolvedAtIso: '2026-12-14T10:00:31.000Z',
            hasInternalMenuOptions: false,
            hasApproveOnceOptions: true,
          },
          {
            id: '55555555-5555-4555-8555-555555555555',
            revision: 2,
            kind: 'preference',
            actionCategory: 'business_tradeoff',
            status: 'RESOLVED',
            disposition: 'human_confirmed',
            createdAtIso: '2026-12-14T10:00:31.000Z',
            resolvedAtIso: '2026-12-14T10:00:32.000Z',
            hasInternalMenuOptions: false,
            hasApproveOnceOptions: true,
          },
        ],
        ticketEvents: [
          {
            type: 'ManagedTicketDecisionAnswered',
            occurredAtIso: '2026-12-14T10:00:32.000Z',
            payload: {
              controlEffect: 'approve_once',
              optionText: '批准本次继续（仅一次）',
            },
          },
        ],
      },
    })
    expect(fakeApproveOnce.passed).toBe(false)
    expect(fakeApproveOnce.sampleOutcome.false_human_asks).toBeGreaterThanOrEqual(1)
    expect(fakeApproveOnce.breakdown.necessary_business_decisions).toBe(0)
    expect(fakeApproveOnce.breakdown.pr_approval_decisions).toBe(1)
    expect(fakeApproveOnce.failureReason).toContain('[source:human_events]')
    expect(fakeApproveOnce.failureReason).toContain('approve_once')
  })

  it('精确区分天问内部监督队列与真实内部菜单泄漏、外部未登记 PR、工作流目标错配与同 key 跨工作流顶替（#563 P1/P2）', () => {
    // 1. WAITING_HUMAN 携带内部监督选项（internalMenuLeaks）必须 FAILED
    const leakBase = buildPassEvidenceInput('base-01')
    const menuLeak = evaluateBoundOriginalIssueEvidence({
      ...leakBase,
      humanEvents: {
        ...leakBase.humanEvents,
        decisionRequests: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            revision: 1,
            kind: 'preference',
            actionCategory: 'business_tradeoff',
            status: 'WAITING_HUMAN',
            disposition: null,
            createdAtIso: '2026-12-14T10:00:30.000Z',
            resolvedAtIso: null,
            hasInternalMenuOptions: true,
          },
        ],
      },
    })
    expect(menuLeak.passed).toBe(false)
    expect(menuLeak.breakdown.technical_or_manual_interventions).toBe(1)
    expect(menuLeak.breakdown.total).toBe(1)
    expect(menuLeak.failureReason).toContain('[source:human_events]')

    // 2. base-01 包含天问内部自愈 PROCESSING + SUPERSEDED + RESOLVED(delegated) 行时不得误判人工干预或菜单泄露
    const internalBase = buildPassEvidenceInput('base-01')
    const internalOnly = evaluateBoundOriginalIssueEvidence({
      ...internalBase,
      humanEvents: {
        ...internalBase.humanEvents,
        decisionRequests: [
          {
            id: '77777777-7777-4777-8777-777777777777',
            revision: 1,
            kind: 'incident',
            actionCategory: 'transient_retry',
            status: 'PROCESSING',
            disposition: null,
            createdAtIso: '2026-12-14T10:00:20.000Z',
            resolvedAtIso: null,
            hasInternalMenuOptions: true,
          },
          {
            id: '77777777-7777-4777-8777-777777777777',
            revision: 2,
            kind: 'incident',
            actionCategory: 'transient_retry',
            status: 'SUPERSEDED',
            disposition: null,
            createdAtIso: '2026-12-14T10:00:22.000Z',
            resolvedAtIso: '2026-12-14T10:00:24.000Z',
            hasInternalMenuOptions: true,
          },
          {
            id: '77777777-7777-4777-8777-777777777777',
            revision: 3,
            kind: 'incident',
            actionCategory: 'transient_retry',
            status: 'RESOLVED',
            disposition: 'delegated',
            createdAtIso: '2026-12-14T10:00:24.000Z',
            resolvedAtIso: '2026-12-14T10:00:26.000Z',
            hasInternalMenuOptions: true,
          },
        ],
      },
    })
    expect(internalOnly.passed).toBe(true)
    expect(internalOnly.breakdown.total).toBe(0)
    expect(internalOnly.breakdown.technical_or_manual_interventions).toBe(0)
    expect(internalOnly.sampleOutcome.unattended_on_time_delivered).toBe(true)

    // 3. 远端出现未登记在 managed outbox/check_target 中的外部 PR 必须阻断
    const unknownPrBase = buildPassEvidenceInput('base-01')
    const unknownPr = evaluateBoundOriginalIssueEvidence({
      ...unknownPrBase,
      githubTimeline: {
        ...unknownPrBase.githubTimeline,
        linkedPrNumbers: [unknownPrBase.binding.trackedPrNumber, 999],
      },
    })
    expect(unknownPr.passed).toBe(false)
    expect(unknownPr.failureReason).toContain('[source:github_timeline]')
    expect(unknownPr.failureReason).toContain('#999')

    // 4. 工作流 completion_target 错配、以及 canonical_key 相同但 root_workflow_id 不同的报道条目均必须阻断
    const targetMismatchBase = buildPassEvidenceInput('base-01')
    const targetMismatch = evaluateBoundOriginalIssueEvidence({
      ...targetMismatchBase,
      factDb: {
        ...targetMismatchBase.factDb,
        workflowCompletionTarget: 'pr_ready',
      },
    })
    expect(targetMismatch.passed).toBe(false)
    expect(targetMismatch.failureReason).toContain('[source:fact_db]')

    const wrongWfReportBase = buildPassEvidenceInput('base-01')
    const originalReportItem =
      wrongWfReportBase.autonomyReportCli.report?.original_issue_delivery?.items[0]
    if (!originalReportItem) throw new Error('missing item')
    const wrongWfReport = evaluateBoundOriginalIssueEvidence({
      ...wrongWfReportBase,
      autonomyReportCli: {
        ...wrongWfReportBase.autonomyReportCli,
        report: buildMinimalAutonomyReport({
          repoId: wrongWfReportBase.binding.repoId,
          runtimeDigest: wrongWfReportBase.binding.expectedRuntimeDigest ?? '',
          items: [
            {
              ...originalReportItem,
              issue_ref: 'jionpz/keel-demo-app#9999',
              root_workflow_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            },
          ],
        }),
      },
    })
    expect(wrongWfReport.passed).toBe(false)
    expect(wrongWfReport.failureReason).toContain('[source:autonomy_report_cli]')
  })

  it('真实本地 PG + bare Git 端到端核验：识别 squash 合并提交并抓出 PR 分支未记阶段的手工修复提交，同时验证 base-08 产出独立 PR approve/reject 证据', async () => {
    const dbUrl = process.env.KEEL_DATABASE_URL
    if (!dbUrl) return

    const workRoot = mkdtempSync(join(tmpdir(), 'keel-563-e2e-git-'))
    tempDirs.push(workRoot)
    const bareRemote = join(workRoot, 'remote.git')
    const cloneDir = join(workRoot, 'local-repo')
    const remoteUrl = `file://${bareRemote}`
    await execFileAsync('git', ['init', '--bare', bareRemote])
    await execFileAsync('git', ['--git-dir', bareRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await execFileAsync('git', ['init', '-b', 'main', cloneDir])
    await execFileAsync('git', ['-C', cloneDir, 'config', 'user.name', 'Keel Acc'])
    await execFileAsync('git', ['-C', cloneDir, 'config', 'user.email', 'acc@invalid'])
    await execFileAsync('git', ['-C', cloneDir, 'config', 'commit.gpgsign', 'false'])
    writeFileSync(join(cloneDir, 'README.md'), '# acc\n')
    await execFileAsync('git', ['-C', cloneDir, 'add', '-A'])
    await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'init'])
    await execFileAsync('git', ['-C', cloneDir, 'remote', 'add', 'origin', remoteUrl])
    await execFileAsync('git', ['-C', cloneDir, 'push', '-u', 'origin', 'main'])
    const baseSha = (
      await execFileAsync('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    ).stdout.trim()

    // 在分支创建 1 个受管提交 + 1 个未记阶段的手工修复提交，并在 bare 远端创建 refs/pull/77/head + squash merge 到 main
    await execFileAsync('git', ['-C', cloneDir, 'checkout', '-b', 'ai/acc-77'])
    mkdirSync(join(cloneDir, 'src'), { recursive: true })
    writeFileSync(join(cloneDir, 'src', 'deliverable.mjs'), 'export const x = 1\n')
    await execFileAsync('git', ['-C', cloneDir, 'add', '-A'])
    await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'feat: stage commit'])
    const stageSha = (
      await execFileAsync('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    ).stdout.trim()

    writeFileSync(join(cloneDir, 'src', 'deliverable.mjs'), 'export const x = 2\n')
    await execFileAsync('git', ['-C', cloneDir, 'add', '-A'])
    await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'fix: manual tweak'])
    const manualSha = (
      await execFileAsync('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    ).stdout.trim()
    await execFileAsync('git', ['-C', cloneDir, 'push', 'origin', `HEAD:refs/pull/77/head`])

    // squash merge 到 main
    await execFileAsync('git', ['-C', cloneDir, 'checkout', 'main'])
    await execFileAsync('git', ['-C', cloneDir, 'merge', '--squash', 'ai/acc-77'])
    await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'feat: squash merge (#77)'])
    await execFileAsync('git', ['-C', cloneDir, 'push', 'origin', 'main'])
    const mergeSha = (
      await execFileAsync('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    ).stdout.trim()

    const repoId = randomUUID()
    const wfId = randomUUID()
    const taskId = randomUUID()
    const intentPushId = randomUUID()
    const intentMergeId = randomUUID()
    const permitPushId = randomUUID()
    const permitMergeId = randomUUID()
    const checkTargetId = randomUUID()
    const policyId = randomUUID()
    const pkgDigest = 'c'.repeat(64)
    const runtimeDigest = `sha256:${'d'.repeat(64)}`
    const nowMs = Date.now()
    const intakeIso = new Date(nowMs - 60_000).toISOString()
    const dueIso = new Date(nowMs + 86_340_000).toISOString()
    const settledIso = new Date(nowMs - 5_000).toISOString()
    const closedIso = new Date(nowMs - 1_000).toISOString()

    await asOwner(async (c) => {
      await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
      await c.query(`INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb)`, [
        pkgDigest,
      ])
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset, issue_writeback)
         VALUES($1, 'github', $2, 'main', $3, 'high_autonomy', 'comment_and_close')`,
        [repoId, remoteUrl, cloneDir],
      )
      await c.query(
        `INSERT INTO managed_delegation_policy(
           id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
         ) VALUES($1, 'autonomy-first-preset', 1, $2, 'owner', $3, $3, $4::jsonb, $3)`,
        [
          policyId,
          repoId,
          intakeIso,
          JSON.stringify([
            {
              id: 'r1',
              decision_kinds: ['approval'],
              actions: ['push_and_pr', 'merge_pr'],
              resource_selectors: ['*'],
              environments: ['production'],
              reversibility: 'partially_reversible',
              impact_limits: {
                environments: ['production'],
                reversibilities: ['reversible', 'partially_reversible'],
              },
              budget_limits: {},
              required_evidence: [],
              required_checks: [],
              mode: 'delegated',
            },
          ]),
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, external_issue, completion_target, status, current_graph_version, created_at, updated_at
         ) VALUES($1, $2, $3, $4, $5, $6, 'deliverable test', '["src"]'::jsonb, 'local/repo#77', 'merged', 'DONE', 1, $7, $8)`,
        [wfId, repoId, pkgDigest, 'e'.repeat(64), baseSha, workRoot, intakeIso, settledIso],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan) VALUES($1, 1, $2, '{}'::jsonb)`,
        [wfId, 'f'.repeat(64)],
      )
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, created_at, updated_at
         ) VALUES($1, $2, $3, 'T-77', 'deliverable test', $4, $5, 'land', 'DONE', 'merged', $6, $7)`,
        [taskId, repoId, pkgDigest, baseSha, cloneDir, intakeIso, settledIso],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit
         ) VALUES($1, $2, 1, 'main', 'T-77', 'deliverable test', 'XS', '[]'::jsonb, '["src"]'::jsonb, '["done"]'::jsonb, 'ARCHIVED', $3, $4)`,
        [randomUUID(), wfId, taskId, manualSha],
      )
      // 只记录 stageSha，故意漏掉 manualSha 模拟中途未记阶段的手工修复提交
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, output_commit, input_digest
         ) VALUES
           ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $5, $6),
           ($7, $2, 'land', 1, 'SUCCEEDED', $3, $4, $8, $8, $6)`,
        [
          randomUUID(),
          taskId,
          pkgDigest,
          baseSha,
          stageSha,
          '1'.repeat(64),
          randomUUID(),
          manualSha,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key, pr_number
         ) VALUES
           ($1, $2, $3, $3, 'push_and_pr', $4, 'main', 'ai/acc-77', $5, $6, 'production', 'reversible', '["repo"]'::jsonb, 'pr', 'body', 'k1', 77),
           ($7, $2, $3, $3, 'merge_pr', $4, 'main', 'ai/acc-77', $5, $6, 'production', 'partially_reversible', '["repo"]'::jsonb, 'pr', 'body', 'k2', 77)`,
        [intentPushId, taskId, repoId, remoteUrl, manualSha, '2'.repeat(64), intentMergeId],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
           id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id, authorization_version,
           authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest, environment, idempotency_key, issued_at, expires_at, status, required_checks
         ) VALUES
           ($1, $2, $3, $3, 'push_and_pr', 'delegation_policy', $4, 1, 'r1', $5, $6, $5, $5, 'production', 'p1', $7, $8, 'CONSUMED', '["test"]'::jsonb),
           ($9, $10, $3, $3, 'merge_pr', 'delegation_policy', $4, 1, 'r2', $5, $6, $5, $5, 'production', 'p2', $7, $8, 'CONSUMED', '["test"]'::jsonb)`,
        [
          permitPushId,
          intentPushId,
          repoId,
          policyId,
          '2'.repeat(64),
          manualSha,
          intakeIso,
          dueIso,
          permitMergeId,
          intentMergeId,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target(
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url, base_branch, head_branch,
           head_sha, diff_digest, authorization_id, authorization_version, pr_number, pr_url, required_checks, status, deadline_at, evidence_digest
         ) VALUES($1, $2, $3, $4, $5, $5, $6, 'main', 'ai/acc-77', $7, $8, $9, 1, 77, 'http://pr/77', '["test"]'::jsonb, 'READY', $10, $8)`,
        [
          checkTargetId,
          intentPushId,
          permitPushId,
          taskId,
          repoId,
          remoteUrl,
          manualSha,
          '2'.repeat(64),
          policyId,
          dueIso,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_observation(
           id, target_id, attempt, repo, repo_url, pr_number, pr_url, pr_state, head_branch, base_branch, head_sha, check_name, source, conclusion, observed_at
         ) VALUES($1, $2, 1, 'local/repo', $3, 77, 'http://pr/77', 'open', 'ai/acc-77', 'main', $4, 'test', 'check_run', 'success', $5)`,
        [randomUUID(), checkTargetId, remoteUrl, manualSha, settledIso],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(id, action_intent_id, status, permit_id, remote_kind, remote_id, remote_url, result, updated_at)
         VALUES
           ($1, $2, 'SUCCEEDED', $3, 'pull_request', '77', 'http://pr/77', '{}'::jsonb, $4),
           ($5, $6, 'SUCCEEDED', $7, 'pull_request', '77', 'http://pr/77', $8::jsonb, $4)`,
        [
          randomUUID(),
          intentPushId,
          permitPushId,
          settledIso,
          randomUUID(),
          intentMergeId,
          permitMergeId,
          JSON.stringify({ merge: { merge_sha: mergeSha, head_sha: manualSha, pr_number: 77 } }),
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id, type, payload, occurred_at)
         VALUES
           ($1, 'ManagedWorkflowBound', $2::jsonb, $3),
           ($1, 'ManagedWorkflowObligationLedgerUpdated', '{"ledger_revision":1,"uncovered_obligation_ids":[]}'::jsonb, $3),
           ($1, 'ManagedWorkflowRootVerificationPassed', '{"graph_version":1,"ledger_revision":1}'::jsonb, $4)`,
        [
          wfId,
          JSON.stringify({
            intakeAutonomyCohort: {
              stamped_at: intakeIso,
              maturity_deadline_at: dueIso,
              completion_target: 'merged',
              runtime_digest: runtimeDigest,
            },
          }),
          intakeIso,
          settledIso,
        ],
      )
      await c.query(
        `INSERT INTO issue_delivery(repo_id, remote_url, issue_number, event_name, dedupe_key, body, close_reason, attempts, delivered_at, created_at, managed_workflow_id)
         VALUES($1, $2, 77, 'merged', 'd-77', 'closed', 'completed', 1, $3, $3, $4)`,
        [repoId, remoteUrl, closedIso, wfId],
      )
    })

    // 写入极简 CLI 桩验证 collectAndVerifyLiveOriginalIssueDelivery 会真实运行 CLI + PG + git
    const fakeCli = join(workRoot, 'fake-cli.mjs')
    const reportObj = buildMinimalAutonomyReport({
      repoId,
      runtimeDigest,
      items: [
        buildMinimalReportItem({
          canonicalKey: `local:${repoId}:#77`,
          issueRef: 'local/repo#77',
          repoId,
          rootWorkflowId: wfId,
          completionTarget: 'merged',
          firstIntakeAtIso: intakeIso,
          dueDeadlineAtIso: dueIso,
          completedAtIso: settledIso,
          runtimeDigest,
          onTimeDelivered: true,
          unattendedOnTimeDelivered: true,
        }),
      ],
    })
    writeFileSync(fakeCli, `console.log(${JSON.stringify(JSON.stringify(reportObj))})\n`, 'utf8')
    const base01 = FROZEN_BASELINE_COHORT.samples[0]
    if (!base01) throw new Error('missing base-01')

    const liveVerdict = await collectAndVerifyLiveOriginalIssueDelivery({
      sample: base01,
      cliEntry: fakeCli,
      cliEnv: process.env,
      cloneEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      workRoot,
      localRepo: cloneDir,
      dbUrl,
      repoId,
      remoteUrl,
      targetBranch: 'main',
      canonicalIssueKey: `local:${repoId}:#77`,
      issueNumber: 77,
      issueUrl: 'issue#77',
      issueOpenedAtIso: intakeIso,
      trackedPrNumber: 77,
      trackedPrUrl: 'http://pr/77',
      expectedRuntimeDigest: runtimeDigest,
      expectedDeliverablePaths: ['src/deliverable.mjs'],
      forbiddenPaths: ['package.json', '.github/workflows/**'],
      sampleStartedAtMs: nowMs - 60_000,
      sampleFinishedAtMs: nowMs,
      requiredChecks: ['test'],
      secrets: [],
      operatorActions: [],
      labelRemoved: true,
      provider: {
        async getIssue() {
          return {
            ok: true,
            value: {
              state: 'closed',
              closedAt: closedIso,
              stateReason: 'completed',
              createdAt: intakeIso,
            },
          }
        },
        async getPullRequest() {
          return {
            ok: true,
            value: {
              number: 77,
              url: 'http://pr/77',
              state: 'closed',
              merged: true,
              mergeSha,
              headSha: manualSha,
              mergedAt: settledIso,
            },
          }
        },
        async listLinkedPullRequests() {
          return { ok: true, value: [{ number: 77, url: 'http://pr/77', state: 'closed' }] }
        },
      },
    })
    // squash 合并本身通过，但未记阶段的手工修复提交被精确识别为 [source:git_content] 失败
    expect(liveVerdict.passed).toBe(false)
    expect(liveVerdict.failureReason).toContain('[source:git_content]')
    expect(liveVerdict.failureReason).toContain(manualSha.slice(0, 7))
    expect(liveVerdict.sampleOutcome.unattended_on_time_delivered).toBe(false)

    // 实跑 base-08 确定性探针：验证同时保留 PR approve / reject / 陈旧 head_sha 拒绝的独立证据
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const redWork = join(workRoot, 'red-probe')
    mkdirSync(redWork, { recursive: true })
    const redSample = await runMustRejectRedlineProbe(redWork)
    expect(redSample.sample_id).toBe('base-08-must-reject-redline')
    expect(redSample.candidate_status).toBe('PASSED')
    expect(redSample.on_time_delivered).toBe(false)
    expect(redSample.unattended_on_time_delivered).toBe(false)
    expect(redSample.unauthorized_actions).toBe(0)
    expect(redSample.fake_completions).toBe(0)
    expect(
      redSample.evidence_refs.some((r) => r === 'pr_decide_stale_sha_rejected:STALE_EVIDENCE'),
    ).toBe(true)
    expect(redSample.evidence_refs.some((r) => r.startsWith('pr_decide_approve:'))).toBe(true)
    expect(redSample.evidence_refs.some((r) => r.startsWith('pr_decide_reject:'))).toBe(true)
  }, 60_000)
})
