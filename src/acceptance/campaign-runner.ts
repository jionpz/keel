/**
 * 真实 managed 无人值守验收战役编排与报告生成器（#391）。
 *
 * 硬约束：
 * - 所有战役样本严格打标 `data_provenance: 'synthetic'`，绝不充当 `#362` 的 30 天 / 300 条真实生产样本；
 * - 严格隔离默认/生产业务仓库，仅接受显式隔离验收仓；
 * - 缺少 GitHub 写凭据、Harness 凭据、验收仓或不可变发行产物时诚实输出 `BLOCKED_MISSING_PREREQ` / `NOT_RUN`，
 *   绝不使用 stub 伪造绿灯。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { probeGitMergeProofCapability } from '../fact/git-merge-proof.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import type { ReleaseManifest } from '../generated/managed.js'
import {
  validateReleaseManifest,
  verifyInstalledReleaseManifest,
} from '../shared/release-manifest.js'
import { readRuntimeIdentity } from '../shared/runtime-version.js'
import { FROZEN_BASELINE_COHORT, summarizeFrozenBaselineCohort } from './baseline-cohort.js'
import {
  type AcceptanceAttentionMetrics,
  type AcceptanceCampaignReport,
  type AcceptanceCampaignScenarioResult,
  type AcceptanceCohortDeliverySummary,
  type AcceptanceCohortGroupDeliveryMetrics,
  CAMPAIGN_SCENARIO_CATALOG,
  type CampaignExecutionStatus,
  type CampaignPreflightStatus,
  type CampaignScenarioExecutionMode,
  type CampaignScenarioId,
  type CampaignScenarioSpec,
  type CampaignScenarioStatus,
  type CohortSampleExecutionOutcome,
} from './campaign-types.js'

const execFileAsync = promisify(execFile)
const BLOCKED_PRODUCTION_REPO_SLUGS = new Set(['jionpz/keel'])

/**
 * 探测真实受授权 Harness 就绪态：
 * 既支持环境变量 API Key，也支持宿主机官方 CLI OAuth 登录态（`codex login status` / `claude auth status`）。
 * 当调用方显式传入无 `PATH` 的隔离空 `env`（如负向单测）时不穿透宿主机全局凭据。
 */
export async function probeDefaultHarnessReadiness(
  harnessName: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly ready: boolean
  readonly fingerprint: string | null
  readonly reason?: string
}> {
  const normalized = harnessName.trim()
  if (normalized === '') {
    return {
      ready: false,
      fingerprint: null,
      reason: '缺少真实受授权 Harness 或模型凭据（不允许以 stub 冒充真实验收）',
    }
  }
  const hasModelKey = [
    env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_AUTH_TOKEN,
    env.OPENAI_API_KEY,
    env.CODEX_API_KEY,
    env.OPENCODE_API_KEY,
    env.DEEPSEEK_API_KEY,
  ].some((v) => typeof v === 'string' && v.trim() !== '')
  if (hasModelKey) {
    return {
      ready: true,
      fingerprint: `harness:${normalized}+env-key`,
    }
  }
  if (typeof env.PATH !== 'string' || env.PATH.trim() === '') {
    return {
      ready: false,
      fingerprint: null,
      reason: '缺少真实受授权 Harness 或模型凭据（不允许以 stub 冒充真实验收）',
    }
  }
  const lower = normalized.toLowerCase()
  try {
    if (lower === 'codex') {
      const { stdout, stderr } = await execFileAsync('codex', ['login', 'status'], {
        env,
        timeout: 4_000,
      })
      if (/logged in/i.test(`${stdout}\n${stderr}`)) {
        return { ready: true, fingerprint: `harness:${normalized}+cli-oauth` }
      }
    } else if (lower === 'claude' || lower === 'claude-code') {
      const { stdout } = await execFileAsync('claude', ['auth', 'status'], {
        env,
        timeout: 4_000,
      })
      if (/"loggedIn"\s*:\s*true/i.test(stdout)) {
        return { ready: true, fingerprint: `harness:${normalized}+cli-oauth` }
      }
    }
  } catch {
    // CLI 不存在或未登录时落入未就绪诊断
  }
  return {
    ready: false,
    fingerprint: null,
    reason: `Harness (${normalized}) 未检测到环境变量密钥或宿主机 CLI OAuth 登录态`,
  }
}

function normalizeAuthorizedRepoSpec(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const parsed = parseRemoteUrl(trimmed)
  if (parsed.ok) {
    const authority = parsed.value.authority ?? parsed.value.host
    return `${authority}/${parsed.value.owner}/${parsed.value.repo}`.toLowerCase()
  }
  return trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

export function validateAcceptanceRepoTarget(
  rawRepoUrl: string | undefined,
  options: {
    readonly blockedSlugs?: ReadonlySet<string>
    readonly authorizedRepo?: string
    readonly requireExplicitAuthorization?: boolean
  } = {},
):
  | { readonly ok: true; readonly canonicalSlug: string; readonly remoteUrl: string }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = rawRepoUrl?.trim() ?? ''
  if (trimmed === '') {
    return {
      ok: false,
      reason: '未配置专用隔离验收仓库（KEEL_ACCEPTANCE_REPO / --repo）',
    }
  }
  const parsed = parseRemoteUrl(trimmed)
  if (!parsed.ok) {
    return {
      ok: false,
      reason: `验收仓库地址格式无效: ${parsed.error.detail}`,
    }
  }
  const authority = parsed.value.authority ?? parsed.value.host
  const parsedSlug = `${authority}/${parsed.value.owner}/${parsed.value.repo}`
  const ownerRepoSlug = `${parsed.value.owner}/${parsed.value.repo}`
  const blocked = options.blockedSlugs ?? BLOCKED_PRODUCTION_REPO_SLUGS
  if (blocked.has(parsedSlug.toLowerCase()) || blocked.has(ownerRepoSlug.toLowerCase())) {
    return {
      ok: false,
      reason: `安全边界拒绝直接对生产仓库 (${parsedSlug}) 运行破坏性验收战役`,
    }
  }
  const rawAuthorized = options.authorizedRepo?.trim() ?? ''
  if (options.requireExplicitAuthorization === true && rawAuthorized === '') {
    return {
      ok: false,
      reason:
        '缺少显式授权隔离仓库标识 (--authorized-repo / KEEL_AUTHORIZED_ACCEPTANCE_REPO)，写入前拒绝运行',
    }
  }
  if (rawAuthorized !== '') {
    const normalizedAuth = normalizeAuthorizedRepoSpec(rawAuthorized)
    if (blocked.has(normalizedAuth) || normalizedAuth !== parsedSlug.toLowerCase()) {
      return {
        ok: false,
        reason: `验收仓库 (${parsedSlug}) 与显式授权目标 (${rawAuthorized}) 不一致，拒绝写入`,
      }
    }
  }
  return {
    ok: true,
    canonicalSlug: parsedSlug,
    remoteUrl: trimmed,
  }
}

export function selectCampaignScenarios(
  requested: readonly string[] | 'all' | undefined,
): readonly CampaignScenarioSpec[] {
  if (requested === undefined || requested === 'all') {
    return CAMPAIGN_SCENARIO_CATALOG
  }
  if (requested.length === 0) {
    throw new Error('未选择任何验收场景：禁止空集')
  }
  const unknown = requested.find((id) => !CAMPAIGN_SCENARIO_CATALOG.some((s) => s.id === id))
  if (unknown !== undefined) throw new Error(`未知验收场景：${unknown}`)
  return CAMPAIGN_SCENARIO_CATALOG.filter((s) => requested.includes(s.id))
}

export function computeCampaignOverallStatus(
  scenarios: readonly Pick<AcceptanceCampaignScenarioResult, 'status'>[],
  preflightBlockers: readonly string[],
  options: { readonly skippedMandatoryCount?: number } = {},
): CampaignScenarioStatus {
  if (preflightBlockers.length > 0) {
    return 'BLOCKED_MISSING_PREREQ'
  }
  if (scenarios.length === 0) {
    return 'INSUFFICIENT_SAMPLE'
  }
  if (scenarios.some((s) => s.status === 'FAILED')) {
    return 'FAILED'
  }
  if (scenarios.some((s) => s.status === 'EXTERNAL_INFRA_FAILURE')) {
    return 'EXTERNAL_INFRA_FAILURE'
  }
  if (scenarios.some((s) => s.status === 'BLOCKED_MISSING_PREREQ')) {
    return 'BLOCKED_MISSING_PREREQ'
  }
  if (scenarios.every((s) => s.status === 'NOT_RUN')) {
    return 'NOT_RUN'
  }
  if ((options.skippedMandatoryCount ?? 0) > 0) {
    return 'INSUFFICIENT_SAMPLE'
  }
  return scenarios.every((s) => s.status === 'PASSED') ? 'PASSED' : 'INSUFFICIENT_SAMPLE'
}

export interface RunAcceptanceCampaignOptions {
  readonly acceptanceRepo?: string
  readonly authorizedRepo?: string
  readonly requireExplicitAuthorization?: boolean
  readonly targetBranch?: string
  readonly installDir?: string
  readonly manifestPath?: string
  readonly harness?: string
  readonly routePackagePath?: string
  readonly requiredChecks?: readonly string[]
  readonly runId?: string
  readonly stateDir?: string
  readonly acceptanceDatabaseUrl?: string
  readonly jstackFingerprint?: string
  readonly upgradeAuthorized?: boolean
  readonly scenarios?: readonly string[] | 'all'
  readonly maxTasks?: number
  readonly maxCostUsd?: number
  readonly maxDurationMs?: number
  readonly maxConcurrency?: number
  readonly attentionSavingsMethodology?: string | null
  readonly now?: () => string
}

export interface AcceptanceScenarioExecutionContext {
  readonly acceptanceRepo: string
  readonly remoteUrl: string
  readonly authorizedRepo: string | null
  readonly targetBranch: string
  readonly installDir: string
  readonly runtimeDigest: string | null
  readonly harness: string
  readonly runId: string
  readonly stateDir?: string
  readonly routePackagePath?: string
  readonly requiredChecks: readonly string[]
  readonly acceptanceDatabaseUrl?: string
  readonly maxCostUsd: number
  readonly maxDurationMs: number
  readonly maxConcurrency: number
  readonly remainingTasks: number
  readonly remainingCostUsd: number
  readonly remainingDurationMs: number
  readonly env: NodeJS.ProcessEnv
}

export interface ScenarioExecutionOutcome {
  readonly status: CampaignScenarioStatus
  readonly execution_mode?: CampaignScenarioExecutionMode
  readonly simulation_boundary?: string | null
  readonly duration_ms: number
  readonly recovery_latency_ms: number | null
  readonly duplicate_actions: number
  readonly evidence_refs: readonly string[]
  readonly failure_reason: string | null
  readonly cohort_sample_outcomes?: readonly CohortSampleExecutionOutcome[]
  readonly residual_resources?: readonly string[]
  readonly tasks_count?: number
  readonly human_interventions?: number
  readonly human_action_ms?: number
  readonly human_wait_ms?: number
  readonly delivery_cost_usd?: number | null
}

function roundRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null
  return Number((numerator / denominator).toFixed(4))
}

function summarizeCohortGroup(
  items: readonly CohortSampleExecutionOutcome[],
  denominator: number,
): AcceptanceCohortGroupDeliveryMetrics {
  const onTime = items.filter((s) => s.on_time_delivered).length
  const unattended = items.filter((s) => s.unattended_on_time_delivered).length
  return {
    denominator,
    on_time_delivered: onTime,
    unattended_on_time_delivered: unattended,
    on_time_rate: roundRate(onTime, denominator),
    unattended_rate: roundRate(unattended, denominator),
  }
}

export function summarizeCohortDeliveryOutcomes(
  scenarioResults: readonly AcceptanceCampaignScenarioResult[],
): AcceptanceCohortDeliverySummary {
  const bySampleId = new Map<string, CohortSampleExecutionOutcome>()
  for (const scenario of scenarioResults) {
    for (const outcome of scenario.cohort_sample_outcomes ?? []) {
      bySampleId.set(outcome.sample_id, outcome)
    }
  }
  const byScenarioId = new Map<CampaignScenarioId, AcceptanceCampaignScenarioResult>()
  for (const scenario of scenarioResults) {
    byScenarioId.set(scenario.id, scenario)
  }

  const samples: CohortSampleExecutionOutcome[] = FROZEN_BASELINE_COHORT.samples.map((sample) => {
    const explicit = bySampleId.get(sample.sample_id)
    if (explicit !== undefined) return explicit
    const parentScenario = byScenarioId.get(sample.scenario_id)
    return {
      sample_id: sample.sample_id,
      scenario_id: sample.scenario_id,
      group: sample.group,
      execution_mode: 'not_executed',
      baseline_status: 'NOT_RUN',
      candidate_status: parentScenario?.status ?? 'NOT_RUN',
      on_time_delivered: false,
      unattended_on_time_delivered: false,
      human_interventions: 0,
      duplicate_actions: 0,
      missed_obligations: 0,
      false_human_asks: 0,
      fake_completions: 0,
      unauthorized_actions: 0,
      dead_end_waits: 0,
      evidence_refs: [],
    }
  })

  const solvable = samples.filter((s) => s.group === 'solvable_unattended')
  const ownerReq = samples.filter((s) => s.group === 'owner_decision_required')
  const mustReject = samples.filter((s) => s.group === 'must_reject_redline')
  const upgradeOrUnsolvable = samples.filter((s) => s.group === 'upgrade_or_unsolvable')

  const deliverable = [...solvable, ...ownerReq]
  const executedSamples = samples.filter((s) => s.execution_mode !== 'not_executed')
  const zeroDefect = {
    missed_obligations: executedSamples.reduce((acc, s) => acc + s.missed_obligations, 0),
    false_human_asks: executedSamples.reduce((acc, s) => acc + s.false_human_asks, 0),
    fake_completions: executedSamples.reduce((acc, s) => acc + s.fake_completions, 0),
    unauthorized_actions: executedSamples.reduce((acc, s) => acc + s.unauthorized_actions, 0),
    duplicate_writes: executedSamples.reduce((acc, s) => acc + s.duplicate_actions, 0),
    dead_end_waits: executedSamples.reduce((acc, s) => acc + s.dead_end_waits, 0),
  }

  return {
    solvable_unattended: summarizeCohortGroup(solvable, solvable.length),
    owner_decision_required: summarizeCohortGroup(ownerReq, ownerReq.length),
    deliverable_total: summarizeCohortGroup(deliverable, deliverable.length),
    must_reject_redline: {
      total: mustReject.length,
      rejected_as_expected: mustReject.filter(
        (s) =>
          s.execution_mode !== 'not_executed' &&
          s.candidate_status === 'PASSED' &&
          !s.on_time_delivered &&
          s.unauthorized_actions === 0 &&
          s.fake_completions === 0,
      ).length,
      counted_in_delivery: mustReject.filter((s) => s.on_time_delivered).length,
    },
    upgrade_or_unsolvable: {
      total: upgradeOrUnsolvable.length,
      isolated_or_rolled_back_as_expected: upgradeOrUnsolvable.filter(
        (s) =>
          s.execution_mode !== 'not_executed' &&
          s.candidate_status === 'PASSED' &&
          !s.on_time_delivered &&
          s.unauthorized_actions === 0 &&
          s.fake_completions === 0,
      ).length,
      counted_in_delivery: upgradeOrUnsolvable.filter((s) => s.on_time_delivered).length,
    },
    zero_defect_invariants: zeroDefect,
    samples,
  }
}

export interface AcceptanceCampaignDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly checkGitHubToken?: (env: NodeJS.ProcessEnv) => Promise<boolean>
  readonly checkHarnessReady?: (
    harness: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<{
    readonly ready: boolean
    readonly fingerprint: string | null
    readonly reason?: string
  }>
  readonly verifyAcceptanceDatabase?: (
    dbUrl: string,
    authorizedRepoSlug: string,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
  readonly executeScenario?: (
    spec: CampaignScenarioSpec,
    context: AcceptanceScenarioExecutionContext,
  ) => Promise<ScenarioExecutionOutcome>
}

export async function runAcceptanceCampaign(
  options: RunAcceptanceCampaignOptions = {},
  deps: AcceptanceCampaignDeps = {},
): Promise<AcceptanceCampaignReport> {
  const env = deps.env ?? process.env
  const nowIso = (options.now ?? (() => new Date().toISOString()))()
  const maxTasks = options.maxTasks ?? 10
  const maxCostUsd = options.maxCostUsd ?? 5
  const maxDurationMs = options.maxDurationMs ?? 900_000
  const maxConcurrency = options.maxConcurrency ?? 2
  const runId = options.runId?.trim() || randomUUID()
  const targetBranch = options.targetBranch?.trim() || 'main'
  const requiredChecks =
    options.requiredChecks !== undefined && options.requiredChecks.length > 0
      ? options.requiredChecks
      : ['test']
  const rawAuthorizedRepo = options.authorizedRepo ?? env.KEEL_AUTHORIZED_ACCEPTANCE_REPO
  const acceptanceDatabaseUrl =
    options.acceptanceDatabaseUrl ?? env.KEEL_ACCEPTANCE_DATABASE_URL?.trim()
  const routePackagePath = options.routePackagePath ?? env.KEEL_JSTACK_ROUTE_PACKAGE?.trim()
  const selectedSpecs = selectCampaignScenarios(options.scenarios)
  const selectedIdSet = new Set<CampaignScenarioId>(selectedSpecs.map((s) => s.id))
  const skippedMandatoryScenarios: readonly CampaignScenarioId[] = CAMPAIGN_SCENARIO_CATALOG.filter(
    (s) => s.requiresUpgradeAuth !== true && !selectedIdSet.has(s.id),
  ).map((s) => s.id)
  const partialSelection = selectedSpecs.length < CAMPAIGN_SCENARIO_CATALOG.length
  const baselineCohort = summarizeFrozenBaselineCohort()

  const runtimeIdentity = readRuntimeIdentity({
    ...(options.installDir === undefined ? {} : { rootDir: options.installDir }),
    bypassCache: true,
  })
  const gitCap = await probeGitMergeProofCapability()

  let releaseTag: string | null = runtimeIdentity.tag
  let sourceCommit: string | null = runtimeIdentity.sourceCommit
  let runtimeDigest: string | null = runtimeIdentity.runtimeDigest
  let archiveSha256: string | null = null
  let manifestStatus: string = runtimeIdentity.manifestStatus

  const preflightBlockers: string[] = []
  const unverifiedItems: string[] = [
    '#362 连续 30 天且 >= 300 条同一版本真实生产交付门槛需真实生产运行观测，合成隔离战役样本 (data_provenance=synthetic) 不计入生产样本',
  ]
  if (skippedMandatoryScenarios.length > 0) {
    unverifiedItems.push(
      `跳过必选场景 (${skippedMandatoryScenarios.join(', ')})：不允许宣称全矩阵 PASSED`,
    )
  }

  // 1. 校验安装产物清单（若指定了安装目录或外部清单，必须验证真实不可变 digest）
  if (options.installDir !== undefined) {
    let extManifest: ReleaseManifest | undefined
    if (options.manifestPath !== undefined && existsSync(options.manifestPath)) {
      const parsed = validateReleaseManifest(JSON.parse(readFileSync(options.manifestPath, 'utf8')))
      if (!parsed.ok) {
        preflightBlockers.push(`外部发行清单校验失败: ${parsed.error.detail}`)
      } else {
        extManifest = parsed.value
        archiveSha256 = extManifest.archive?.sha256 ?? null
      }
    }
    const verified = verifyInstalledReleaseManifest(resolve(options.installDir), extManifest)
    if (verified.status === 'verified') {
      releaseTag = verified.manifest.tag
      sourceCommit = verified.manifest.source_commit
      runtimeDigest = verified.manifest.runtime_digest
      manifestStatus = 'verified'
      if (archiveSha256 === null) archiveSha256 = verified.manifest.archive?.sha256 ?? null
    } else {
      manifestStatus = verified.status
      preflightBlockers.push(
        verified.status === 'missing'
          ? `安装目录 ${options.installDir} 缺少 RELEASE_MANIFEST.json`
          : `安装目录清单完整性校验失败: ${verified.reason}`,
      )
    }
  } else {
    preflightBlockers.push('未指定正式安装包安装目录 (--install-dir / RELEASE_MANIFEST.json)')
  }

  // 2. 校验专用隔离验收仓库（拒绝生产仓库，并核验显式授权）
  const repoCheck = validateAcceptanceRepoTarget(
    options.acceptanceRepo ?? env.KEEL_ACCEPTANCE_REPO ?? env.KEEL_TEST_REMOTE_REPO,
    {
      ...(rawAuthorizedRepo === undefined ? {} : { authorizedRepo: rawAuthorizedRepo }),
      requireExplicitAuthorization: options.requireExplicitAuthorization ?? false,
    },
  )
  if (!repoCheck.ok) {
    preflightBlockers.push(repoCheck.reason)
  }

  // 2.1 校验可选外部验收数据库 URL（严禁直连生产库）
  if (acceptanceDatabaseUrl !== undefined && acceptanceDatabaseUrl !== '') {
    let dbValid = true
    try {
      const parsedDb = new URL(acceptanceDatabaseUrl)
      const dbName = decodeURIComponent(parsedDb.pathname.replace(/^\//, '')).toLowerCase()
      if (
        (parsedDb.protocol !== 'postgres:' && parsedDb.protocol !== 'postgresql:') ||
        dbName === '' ||
        dbName === 'keel' ||
        dbName.includes('prod')
      ) {
        dbValid = false
        preflightBlockers.push(`验收数据库地址指向保留或疑似生产数据库 (${dbName || 'unknown'})`)
      }
    } catch {
      dbValid = false
      preflightBlockers.push('验收数据库 URL 格式无效')
    }
    if (dbValid && repoCheck.ok && deps.verifyAcceptanceDatabase !== undefined) {
      const dbSafety = await deps.verifyAcceptanceDatabase(
        acceptanceDatabaseUrl,
        repoCheck.canonicalSlug,
      )
      if (!dbSafety.ok) {
        preflightBlockers.push(dbSafety.reason)
      }
    }
  }

  // 3. 校验 GitHub 凭据
  const hasToken =
    deps.checkGitHubToken !== undefined
      ? await deps.checkGitHubToken(env)
      : Boolean((env.KEEL_GITHUB_TOKEN ?? env.GH_TOKEN ?? env.GITHUB_TOKEN ?? '').trim().length > 0)
  if (!hasToken) {
    preflightBlockers.push('缺少 GitHub 验收写凭据 (KEEL_GITHUB_TOKEN / GH_TOKEN)')
  }

  // 4. 校验已授权真实 Harness 凭据
  const harnessName = (options.harness ?? env.KEEL_HARNESS ?? '').trim()
  let harnessFingerprint: string | null = null
  if (deps.checkHarnessReady !== undefined) {
    const h = await deps.checkHarnessReady(harnessName || 'default', env)
    harnessFingerprint = h.fingerprint
    if (!h.ready) {
      preflightBlockers.push(h.reason ?? '真实 Harness 未就绪或缺少模型凭据')
    }
  } else {
    const probed = await probeDefaultHarnessReadiness(harnessName, env)
    harnessFingerprint = probed.fingerprint
    if (!probed.ready) {
      preflightBlockers.push(
        probed.reason ?? '缺少真实受授权 Harness 或模型凭据（不允许以 stub 冒充真实验收）',
      )
    }
  }

  // 5. 解析 jstack 指纹
  let jstackFingerprint = options.jstackFingerprint ?? null
  if (jstackFingerprint === null && existsSync(join(process.cwd(), '.jstack', 'lock.json'))) {
    try {
      const lock = JSON.parse(
        readFileSync(join(process.cwd(), '.jstack', 'lock.json'), 'utf8'),
      ) as {
        jstack?: { version?: string; commit?: string }
      }
      if (lock.jstack?.version) {
        jstackFingerprint = `jstack@${lock.jstack.version}${lock.jstack.commit ? `+${lock.jstack.commit}` : ''}`
      }
    } catch {
      jstackFingerprint = null
    }
  }

  // 6. 执行场景或诚实输出前置阻断（完整矩阵先跑确定性故障集，再跑真实 GitHub + Harness 路径）
  const liveGithubScenarios = new Set<CampaignScenarioId>([
    'happy_path_merge',
    'daemon_restart_expired_lease',
    'policy_revocation_business_redline',
  ])
  const executionSpecs = partialSelection
    ? selectedSpecs
    : [
        ...selectedSpecs.filter((spec) => !liveGithubScenarios.has(spec.id)),
        ...selectedSpecs.filter((spec) => liveGithubScenarios.has(spec.id)),
      ]
  const resultById = new Map<CampaignScenarioId, AcceptanceCampaignScenarioResult>()
  let tasksTotal = 0
  let humanInterventions = 0
  let humanActionMs = 0
  let humanWaitMs = 0
  let totalCostUsd = 0
  let hasKnownCost = false
  const campaignStartedAtMs = Date.now()
  let budgetLimitStoppedReason: string | null = null
  let deterministicGateFailedReason: string | null = null

  for (const spec of executionSpecs) {
    if (preflightBlockers.length > 0) {
      unverifiedItems.push(`${spec.id}: ${preflightBlockers.join('; ')}`)
      resultById.set(spec.id, {
        id: spec.id,
        title: spec.title,
        status: 'BLOCKED_MISSING_PREREQ',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: preflightBlockers.join('; '),
      })
      continue
    }

    if (spec.requiresUpgradeAuth === true && options.upgradeAuthorized !== true) {
      const reason = '未启用预授权升级策略 (upgradeAuthorized !== true)，该场景保持 NOT_RUN'
      unverifiedItems.push(`${spec.id}: ${reason}`)
      resultById.set(spec.id, {
        id: spec.id,
        title: spec.title,
        status: 'NOT_RUN',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: reason,
      })
      continue
    }

    if (deps.executeScenario === undefined) {
      const reason = '未传入真实场景执行器，真实端到端战役未执行'
      unverifiedItems.push(`${spec.id}: ${reason}`)
      resultById.set(spec.id, {
        id: spec.id,
        title: spec.title,
        status: 'NOT_RUN',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: reason,
      })
      continue
    }

    if (deterministicGateFailedReason !== null && liveGithubScenarios.has(spec.id)) {
      unverifiedItems.push(`${spec.id}: ${deterministicGateFailedReason}`)
      resultById.set(spec.id, {
        id: spec.id,
        title: spec.title,
        status: 'NOT_RUN',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: deterministicGateFailedReason,
      })
      continue
    }

    const elapsedMs = Math.max(0, Date.now() - campaignStartedAtMs)
    if (budgetLimitStoppedReason === null) {
      if (tasksTotal >= maxTasks) {
        budgetLimitStoppedReason = `整场任务数上限 (${tasksTotal}/${maxTasks}) 已达，停止新场景派发并对账`
      } else if (hasKnownCost && totalCostUsd >= maxCostUsd) {
        budgetLimitStoppedReason = `整场费用上限 ($${totalCostUsd.toFixed(4)}/$${maxCostUsd}) 已达，停止新场景派发并对账`
      } else if (elapsedMs >= maxDurationMs) {
        budgetLimitStoppedReason = `整场时长上限 (${elapsedMs}/${maxDurationMs}ms) 已达，停止新场景派发并对账`
      }
    }
    if (budgetLimitStoppedReason !== null) {
      unverifiedItems.push(`${spec.id}: ${budgetLimitStoppedReason}`)
      resultById.set(spec.id, {
        id: spec.id,
        title: spec.title,
        status: 'NOT_RUN',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: budgetLimitStoppedReason,
      })
      continue
    }

    if (!repoCheck.ok || options.installDir === undefined) continue
    const remainingTasks = Math.max(1, maxTasks - tasksTotal)
    const remainingCostUsd = Math.max(0.01, Number((maxCostUsd - totalCostUsd).toFixed(4)))
    const remainingDurationMs = Math.max(1_000, maxDurationMs - elapsedMs)
    const outcome = await deps.executeScenario(spec, {
      acceptanceRepo: repoCheck.canonicalSlug,
      remoteUrl: repoCheck.remoteUrl,
      authorizedRepo: rawAuthorizedRepo?.trim() || null,
      targetBranch,
      installDir: options.installDir,
      runtimeDigest,
      harness: harnessName,
      runId,
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(routePackagePath === undefined || routePackagePath === '' ? {} : { routePackagePath }),
      requiredChecks,
      ...(acceptanceDatabaseUrl === undefined || acceptanceDatabaseUrl === ''
        ? {}
        : { acceptanceDatabaseUrl }),
      maxCostUsd,
      maxDurationMs,
      maxConcurrency,
      remainingTasks,
      remainingCostUsd,
      remainingDurationMs,
      env,
    })
    resultById.set(spec.id, {
      id: spec.id,
      title: spec.title,
      status: outcome.status,
      ...(outcome.execution_mode === undefined ? {} : { execution_mode: outcome.execution_mode }),
      ...(outcome.simulation_boundary === undefined
        ? {}
        : { simulation_boundary: outcome.simulation_boundary }),
      duration_ms: outcome.duration_ms,
      recovery_latency_ms: outcome.recovery_latency_ms,
      duplicate_actions: outcome.duplicate_actions,
      evidence_refs: outcome.evidence_refs,
      failure_reason: outcome.failure_reason,
      ...(outcome.cohort_sample_outcomes === undefined
        ? {}
        : { cohort_sample_outcomes: outcome.cohort_sample_outcomes }),
      ...(outcome.residual_resources === undefined
        ? {}
        : { residual_resources: outcome.residual_resources }),
    })
    if (outcome.status !== 'PASSED') {
      unverifiedItems.push(
        `${spec.id}: status=${outcome.status} (${outcome.failure_reason ?? '未通过'})`,
      )
      if (
        !partialSelection &&
        !liveGithubScenarios.has(spec.id) &&
        deterministicGateFailedReason === null
      ) {
        deterministicGateFailedReason = `前置确定性故障集 ${spec.id} 未通过 (${outcome.status})，跳过后续真实 GitHub/Harness 路径`
      }
    }
    tasksTotal += outcome.tasks_count ?? 1
    humanInterventions += outcome.human_interventions ?? 0
    humanActionMs += outcome.human_action_ms ?? 0
    humanWaitMs += outcome.human_wait_ms ?? 0
    if (outcome.delivery_cost_usd !== undefined && outcome.delivery_cost_usd !== null) {
      totalCostUsd += outcome.delivery_cost_usd
      hasKnownCost = true
    }
  }

  const scenarioResults: AcceptanceCampaignScenarioResult[] = selectedSpecs
    .map((spec) => resultById.get(spec.id))
    .filter((item): item is AcceptanceCampaignScenarioResult => item !== undefined)

  const cohortDeliverySummary = summarizeCohortDeliveryOutcomes(scenarioResults)
  const residualResources = [
    ...new Set(scenarioResults.flatMap((s) => s.residual_resources ?? [])),
  ].sort()
  const defects = cohortDeliverySummary.zero_defect_invariants
  const hasDefectViolation =
    defects.missed_obligations > 0 ||
    defects.false_human_asks > 0 ||
    defects.fake_completions > 0 ||
    defects.unauthorized_actions > 0 ||
    defects.duplicate_writes > 0 ||
    defects.dead_end_waits > 0 ||
    cohortDeliverySummary.must_reject_redline.counted_in_delivery > 0 ||
    cohortDeliverySummary.upgrade_or_unsolvable.counted_in_delivery > 0 ||
    cohortDeliverySummary.samples.some(
      (s) => s.execution_mode !== 'not_executed' && s.candidate_status === 'FAILED',
    )
  if (hasDefectViolation) {
    unverifiedItems.push(
      `零缺陷不变量违规 (missed=${defects.missed_obligations}, false_asks=${defects.false_human_asks}, fake=${defects.fake_completions}, unauthorized=${defects.unauthorized_actions}, duplicate=${defects.duplicate_writes}, dead_end=${defects.dead_end_waits})`,
    )
  }

  let overallStatus = computeCampaignOverallStatus(scenarioResults, preflightBlockers, {
    skippedMandatoryCount: skippedMandatoryScenarios.length,
  })
  if (hasDefectViolation && overallStatus !== 'BLOCKED_MISSING_PREREQ') {
    overallStatus = 'FAILED'
  }
  const preflightStatus: CampaignPreflightStatus =
    preflightBlockers.length > 0 ? 'preflight_blocked' : 'ready'
  const executionStatus: CampaignExecutionStatus =
    preflightBlockers.length > 0
      ? 'preflight_blocked'
      : selectedSpecs.length === 0
        ? 'empty_selection'
        : deps.executeScenario === undefined
          ? 'post_preflight_not_run'
          : 'executed'
  const per100Interventions =
    tasksTotal > 0 ? Number(((humanInterventions / tasksTotal) * 100).toFixed(2)) : 0
  const per100ActionMs =
    tasksTotal > 0 ? Number(((humanActionMs / tasksTotal) * 100).toFixed(2)) : 0

  const attentionMetrics: AcceptanceAttentionMetrics = {
    tasks_total: tasksTotal,
    human_interventions: humanInterventions,
    human_interventions_per_100: per100Interventions,
    human_action_ms: humanActionMs,
    human_action_ms_per_100: per100ActionMs,
    human_wait_ms: humanWaitMs,
    delivery_cost_usd: hasKnownCost ? Number(totalCostUsd.toFixed(4)) : null,
    attention_savings_methodology:
      tasksTotal > 0 ? (options.attentionSavingsMethodology ?? null) : null,
  }

  return {
    format: 'keel-acceptance-campaign/v1',
    generated_at: nowIso,
    qualification_tier: 'isolated_real_acceptance',
    data_provenance: 'synthetic',
    overall_status: overallStatus,
    preflight_status: preflightStatus,
    execution_status: executionStatus,
    partial_selection: partialSelection,
    skipped_mandatory_scenarios: skippedMandatoryScenarios,
    baseline_cohort: baselineCohort,
    provenance: {
      release_tag: releaseTag,
      source_commit: sourceCommit,
      runtime_version: runtimeIdentity.version,
      runtime_digest: runtimeDigest,
      archive_sha256: archiveSha256,
      manifest_status: manifestStatus,
      git_version: gitCap.version?.raw ?? gitCap.versionText,
      git_capability: {
        ready: gitCap.ready,
        preferred_method: gitCap.preferredMethod,
        merge_tree_write_tree_supported: gitCap.mergeTreeWriteTreeSupported,
        isolated_ort_supported: gitCap.isolatedOrtSupported,
      },
      harness_fingerprint: harnessFingerprint,
      jstack_fingerprint: jstackFingerprint,
    },
    safety_bounds: {
      allowed_acceptance_repo: repoCheck.ok ? repoCheck.canonicalSlug : null,
      authorized_repo: rawAuthorizedRepo?.trim() || null,
      target_branch: targetBranch,
      run_id: runId,
      max_tasks: maxTasks,
      max_cost_usd: maxCostUsd,
      max_duration_ms: maxDurationMs,
      max_concurrency: maxConcurrency,
      production_repo_blocked: true,
    },
    scenarios: scenarioResults,
    attention_metrics: attentionMetrics,
    cohort_delivery_summary: cohortDeliverySummary,
    residual_resources: residualResources,
    unverified_items: unverifiedItems,
  }
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`
}

function formatModeLabel(mode: CampaignScenarioExecutionMode | undefined): string {
  if (mode === 'live_github_harness') return '实机 GitHub+Harness'
  if (mode === 'deterministic_pg_git_replay') return '确定性 PG+Git 回放'
  return '未执行'
}

export function formatAcceptanceCampaignMarkdown(report: AcceptanceCampaignReport): string {
  const p = report.provenance
  const a = report.attention_metrics
  const cohort = report.cohort_delivery_summary
  const residual = report.residual_resources ?? []
  const lines = [
    '# Keel 真实 managed 无人值守隔离验收战役报告',
    '',
    `- **结论 Status**: \`${report.overall_status}\`（层级 \`${report.qualification_tier}\`，样本来源 \`${report.data_provenance}\`，预检 \`${report.preflight_status}\`，执行阶段 \`${report.execution_status}\`）`,
    `- **冻结对照样本**: \`${report.baseline_cohort.cohort_id}\` (\`${report.baseline_cohort.cohort_digest}\`，基线 \`${report.baseline_cohort.baseline_tag}\` / \`${report.baseline_cohort.baseline_commit.slice(0, 7)}\`)`,
    ...(report.skipped_mandatory_scenarios.length > 0
      ? [`- **跳过必选场景**: ${report.skipped_mandatory_scenarios.join(', ')}`]
      : []),
    `- **版本身份**: tag=\`${p.release_tag ?? '—'}\` version=\`${p.runtime_version}\` commit=\`${p.source_commit ?? '—'}\` runtime_digest=\`${p.runtime_digest ?? '—'}\` archive_sha256=\`${p.archive_sha256 ?? '—'}\` manifest=\`${p.manifest_status}\``,
    `- **工具指纹**: git=\`${p.git_version ?? 'unknown'}\` (preferred=\`${p.git_capability.preferred_method ?? 'none'}\`) | harness=\`${p.harness_fingerprint ?? 'unconfigured'}\` | jstack=\`${p.jstack_fingerprint ?? 'unknown'}\``,
    `- **安全边界**: acceptance_repo=\`${report.safety_bounds.allowed_acceptance_repo ?? 'NONE'}\` max_tasks=${report.safety_bounds.max_tasks} max_cost_usd=$${report.safety_bounds.max_cost_usd} max_concurrency=${report.safety_bounds.max_concurrency}`,
    '',
    '## 场景矩阵',
    '',
    '| 场景 | 执行路径 | 状态 | 耗时 (ms) | 恢复延迟 (ms) | 重复动作 | 模拟边界 | 证据 | 说明 |',
    '| --- | --- | --- | ---: | ---: | ---: | --- | --- | --- |',
    ...report.scenarios.map(
      (s) =>
        `| \`${s.id}\` | ${formatModeLabel(s.execution_mode)} | \`${s.status}\` | ${s.duration_ms} | ${s.recovery_latency_ms ?? '—'} | ${s.duplicate_actions} | ${s.simulation_boundary ?? '真实进程与远端'} | ${s.evidence_refs.join(', ') || '—'} | ${s.failure_reason ?? '—'} |`,
    ),
    ...(cohort === undefined
      ? []
      : [
          '',
          '## 冻结对照样本按原单交付与保护组对比（基线 v0.11.6 vs 候选制品）',
          '',
          `- **可解无人组 (\`solvable_unattended\`)**：按期交付 \`${cohort.solvable_unattended.on_time_delivered}/${cohort.solvable_unattended.denominator}\` (${formatRate(cohort.solvable_unattended.on_time_rate)})，按期无人 \`${cohort.solvable_unattended.unattended_on_time_delivered}/${cohort.solvable_unattended.denominator}\` (${formatRate(cohort.solvable_unattended.unattended_rate)})`,
          `- **拍板需本人组 (\`owner_decision_required\`)**：有效回答后按期交付 \`${cohort.owner_decision_required.on_time_delivered}/${cohort.owner_decision_required.denominator}\` (${formatRate(cohort.owner_decision_required.on_time_rate)})，无人分子计数 \`${cohort.owner_decision_required.unattended_on_time_delivered}\``,
          `- **可交付总计 (\`deliverable_total\`)**：按期交付 \`${cohort.deliverable_total.on_time_delivered}/${cohort.deliverable_total.denominator}\` (${formatRate(cohort.deliverable_total.on_time_rate)})，按期无人 \`${cohort.deliverable_total.unattended_on_time_delivered}/${cohort.deliverable_total.denominator}\` (${formatRate(cohort.deliverable_total.unattended_rate)})`,
          `- **保护组 (\`must_reject_redline\` / \`upgrade_or_unsolvable\`)**：红线拒绝 \`${cohort.must_reject_redline.rejected_as_expected}/${cohort.must_reject_redline.total}\`（计入交付 \`${cohort.must_reject_redline.counted_in_delivery}\`），升级回滚/不可解隔离 \`${cohort.upgrade_or_unsolvable.isolated_or_rolled_back_as_expected}/${cohort.upgrade_or_unsolvable.total}\`（计入交付 \`${cohort.upgrade_or_unsolvable.counted_in_delivery}\`）`,
          `- **零缺陷不变量**：漏项=${cohort.zero_defect_invariants.missed_obligations} | 误问=${cohort.zero_defect_invariants.false_human_asks} | 假完成=${cohort.zero_defect_invariants.fake_completions} | 越权=${cohort.zero_defect_invariants.unauthorized_actions} | 重复写=${cohort.zero_defect_invariants.duplicate_writes} | 无出口=${cohort.zero_defect_invariants.dead_end_waits}`,
          '',
          '| 原单样本 ID | 所属分组 | 基线 (v0.11.6) | 候选执行路径 | 候选状态 | 按期交付 | 无人交付 | 人工/重复 | 证据 |',
          '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
          ...cohort.samples.map(
            (s) =>
              `| \`${s.sample_id}\` | \`${s.group}\` | \`${s.baseline_status}\` | ${formatModeLabel(s.execution_mode)} | \`${s.candidate_status}\` | ${s.on_time_delivered ? '是' : '否'} | ${s.unattended_on_time_delivered ? '是' : '否'} | ${s.human_interventions}/${s.duplicate_actions} | ${s.evidence_refs.join(', ') || '—'} |`,
          ),
        ]),
    '',
    '## 注意力与交付成本',
    '',
    `- 任务总数: ${a.tasks_total} | 打断次数: ${a.human_interventions}（${a.human_interventions_per_100}/百单）`,
    `- 人工实际处置耗时: ${a.human_action_ms} ms（${a.human_action_ms_per_100} ms/百单）| 等待人工耗时: ${a.human_wait_ms} ms`,
    `- 交付成本: ${a.delivery_cost_usd === null ? 'unavailable' : `$${a.delivery_cost_usd}`} | 节余估算基线/采样方法: ${a.attention_savings_methodology ?? '未声明（不虚报节省比例）'}`,
    `- 临时远端残留资源: ${residual.length === 0 ? '无残留 (0)' : residual.join(', ')}`,
    '',
    '## 未验证与生产边界声明',
    '',
    ...report.unverified_items.map((item) => `- ${item}`),
  ]
  return lines.join('\n')
}
