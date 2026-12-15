/**
 * 真实隔离验收战役场景执行器（#501 / #515 / #495）。
 *
 * 严格使用被验发行安装包（`<installDir>/dist/cli/index.js` 与 `<installDir>/dist/acceptance/deterministic-scenarios.js`）
 * 子进程与独立临时 PG / 工作目录：
 * - 写入前强制核验显式授权隔离仓库、非生产目标数据库与整场累计预算；
 * - 按 `runId` 持久化对账台账（`run-ledger.json`），支持崩溃/中断重跑时先查远端再续跑，绝不重复开单或重复合并；
 * - 覆盖全部 8 个战役场景（3 条实机 GitHub + Claude 黑盒路径 + 5 组确定性 PG/Git 故障回放 + 保护组负例）；
 * - 仅清理本 `runId` 创建的临时标签、临时工作目录与未合并探测资源，并在结束前实测核查远端残留。
 */

import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import { isInternalSupervisoryMenuOptions } from '../control/managed/supervisor-handoff.js'
import { authEnvFor, gitAuthSecrets, redactSecrets } from '../fact/github-auth.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { FROZEN_BASELINE_COHORT } from './baseline-cohort.js'
import { freezeAcceptanceRouting } from './campaign-routing-snapshot.js'
import type {
  AcceptanceScenarioExecutionContext,
  ScenarioExecutionOutcome,
} from './campaign-runner.js'
import type {
  CampaignScenarioExecutionMode,
  CampaignScenarioSpec,
  CohortSampleExecutionOutcome,
} from './campaign-types.js'
import { verifyCheckFaultReplay } from './check-fault-replay.js'
import { computeFaultSeedCommitment } from './fault-schedule.js'
import {
  type BoundOriginalIssueEvidenceInput,
  type CollectAndVerifyLiveDeliveryInput,
  collectAndVerifyLiveOriginalIssueDelivery,
  type EvidenceFinding,
  type EvidenceSourceTag,
  evaluateBoundOriginalIssueEvidence,
  extractIssueNumberFromExternalIssue,
  type LiveActionOutboxEvidence,
  type LiveAuditEventSnapshot,
  type LiveAutonomyReportCliEvidence,
  type LiveCheckEvidence,
  type LiveDecisionRequestSnapshot,
  type LiveFactDbEvidence,
  type LiveGitContentEvidence,
  type LiveGithubTimelineEvidence,
  type LiveHumanEventsEvidence,
  type LiveInterventionBreakdown,
  type LiveOriginalIssueVerificationVerdict,
  type LiveRemoteEvidenceProvider,
  type LiveSampleBinding,
  type OperatorActionLogEntry,
} from './live-evidence-verifier.js'

export {
  type BoundOriginalIssueEvidenceInput,
  type CollectAndVerifyLiveDeliveryInput,
  collectAndVerifyLiveOriginalIssueDelivery,
  type EvidenceFinding,
  type EvidenceSourceTag,
  evaluateBoundOriginalIssueEvidence,
  type LiveActionOutboxEvidence,
  type LiveAuditEventSnapshot,
  type LiveAutonomyReportCliEvidence,
  type LiveCheckEvidence,
  type LiveDecisionRequestSnapshot,
  type LiveFactDbEvidence,
  type LiveGitContentEvidence,
  type LiveGithubTimelineEvidence,
  type LiveHumanEventsEvidence,
  type LiveInterventionBreakdown,
  type LiveOriginalIssueVerificationVerdict,
  type LiveRemoteEvidenceProvider,
  type LiveSampleBinding,
  type OperatorActionLogEntry,
}

const execFileAsync = promisify(execFile)

export interface LedgerCandidateIdentity {
  readonly runtime_digest: string | null
  readonly release_tag: string | null
  readonly source_commit: string | null
  readonly manifest_sha256: string | null
  readonly route_package_digest: string
  readonly cohort_digest: string
  readonly scenario_contract_digest: string
  readonly acceptance_repo: string
  readonly target_branch: string
  readonly execution_mode: Exclude<CampaignScenarioExecutionMode, 'not_executed'>
  readonly required_checks: readonly string[]
  /** 只用于真实远端；旧回放没有观测 GitHub 规则，不能升级为真实证据。 */
  readonly repository_rules_digest?: string
}

export interface LedgerWriteAccounting {
  readonly issues_created: number
  readonly new_writes_last_run: number
  readonly historical_duplicate_actions: number
}

export interface LedgerRejectionRecord {
  readonly rejected_at: string
  readonly reason: string
  readonly mismatched_fields: readonly string[]
  readonly attempted_identity: LedgerCandidateIdentity
}

interface DeterministicLedgerAttempt {
  readonly started_at: string
  readonly status: ScenarioExecutionOutcome['status'] | 'STARTED'
}

export interface RunScenarioLedger {
  readonly schema_version?: '2.0'
  readonly identity?: LedgerCandidateIdentity
  readonly runId: string
  readonly scenarioId: string
  readonly acceptanceRepo: string
  readonly label: string
  readonly issueNumber?: number
  readonly issueUrl?: string
  readonly issueOpenedAtIso?: string
  readonly expectedDeliverablePaths?: readonly string[]
  readonly prNumber?: number
  readonly prUrl?: string
  readonly headBranch?: string
  readonly headSha?: string
  readonly mergeSha?: string
  readonly runtimeStateDir?: string
  readonly completed?: boolean
  readonly completedOutcome?: ScenarioExecutionOutcome
  readonly write_accounting?: LedgerWriteAccounting
  readonly rejection_history?: readonly LedgerRejectionRecord[]
  readonly deterministic_attempts?: readonly DeterministicLedgerAttempt[]
}

export type LedgerReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'corrupted'; readonly error: string }
  | { readonly status: 'ok'; readonly ledger: RunScenarioLedger }

export function readLedgerStrict(path: string): LedgerReadResult {
  if (!existsSync(path)) return { status: 'absent' }
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw) as RunScenarioLedger
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.runId !== 'string' ||
      typeof parsed.scenarioId !== 'string'
    ) {
      return { status: 'corrupted', error: '账本缺少必要字段 (runId / scenarioId)' }
    }
    if (
      parsed.identity !== undefined &&
      (typeof parsed.identity !== 'object' ||
        parsed.identity === null ||
        typeof parsed.identity.route_package_digest !== 'string' ||
        typeof parsed.identity.cohort_digest !== 'string' ||
        typeof parsed.identity.scenario_contract_digest !== 'string' ||
        typeof parsed.identity.acceptance_repo !== 'string' ||
        typeof parsed.identity.target_branch !== 'string' ||
        (parsed.identity.repository_rules_digest !== undefined &&
          !isRepositoryRulesDigest(parsed.identity.repository_rules_digest)) ||
        !Array.isArray(parsed.identity.required_checks) ||
        !parsed.identity.required_checks.every((check) => typeof check === 'string'))
    ) {
      return { status: 'corrupted', error: '账本 identity 结构损坏' }
    }
    if (
      parsed.deterministic_attempts !== undefined &&
      (!Array.isArray(parsed.deterministic_attempts) ||
        parsed.deterministic_attempts.some(
          (item) => !item || typeof item.started_at !== 'string' || typeof item.status !== 'string',
        ))
    ) {
      return { status: 'corrupted', error: '确定性试验尝试记录损坏' }
    }
    return { status: 'ok', ledger: parsed }
  } catch (error) {
    return {
      status: 'corrupted',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

const deterministicAttemptStatuses = new Set([
  'STARTED',
  'PASSED',
  'FAILED',
  'NOT_RUN',
  'BLOCKED_MISSING_PREREQ',
  'EXTERNAL_INFRA_FAILURE',
  'INSUFFICIENT_SAMPLE',
])
const exactDigest = /^(?:sha256:)?[a-f0-9]{64}$/

function isRepositoryRulesDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
}

function deterministicTrialFingerprint(ledger: RunScenarioLedger): string | null {
  const identity = ledger.identity
  if (
    ledger.schema_version !== '2.0' ||
    identity?.execution_mode !== 'deterministic_pg_git_replay' ||
    ledger.acceptanceRepo !== identity.acceptance_repo ||
    typeof identity.release_tag !== 'string' ||
    !identity.release_tag ||
    typeof identity.source_commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(identity.source_commit) ||
    !identity.target_branch ||
    ![
      identity.runtime_digest,
      identity.manifest_sha256,
      identity.route_package_digest,
      identity.cohort_digest,
      identity.scenario_contract_digest,
    ].every((digest) => typeof digest === 'string' && exactDigest.test(digest))
  )
    return null
  // 同一原始 ledger 可复制、重命名或从另一个目录重试。目录、run ID 和时间均不能生成独立试验。
  return `sha256:${sha256CanonicalJson({
    scenario_id: ledger.scenarioId,
    release_tag: identity.release_tag,
    source_commit: identity.source_commit,
    runtime_digest: identity.runtime_digest,
    manifest_sha256: identity.manifest_sha256,
    route_package_digest: identity.route_package_digest,
    cohort_digest: identity.cohort_digest,
    scenario_contract_digest: identity.scenario_contract_digest,
    acceptance_repo: identity.acceptance_repo,
    target_branch: identity.target_branch,
    execution_mode: identity.execution_mode,
    required_checks: [...identity.required_checks].sort(),
  })}`
}

/** 只读对账，不把账本里的 PASSED 当成重新验收，不把不同目录当成独立重复。 */
export function summarizeDeterministicTrialLedgers(inputs: readonly LedgerReadResult[]) {
  const trials = new Map<
    string,
    {
      scenario_id: string
      ledger_count: number
      records: Map<string, Set<DeterministicLedgerAttempt['status']>>
    }
  >()
  const excluded: { input_number: number; reason: string }[] = []
  for (const [index, input] of inputs.entries()) {
    if (input.status !== 'ok') {
      excluded.push({ input_number: index + 1, reason: input.status })
      continue
    }
    const { ledger } = input
    const fingerprint = deterministicTrialFingerprint(ledger)
    if (
      fingerprint === null ||
      !ledger.deterministic_attempts?.length ||
      ledger.deterministic_attempts.some(
        ({ status, started_at }) =>
          !deterministicAttemptStatuses.has(status) || !Number.isFinite(Date.parse(started_at)),
      )
    ) {
      excluded.push({
        input_number: index + 1,
        reason: 'unbound_or_unobserved_deterministic_trial',
      })
      continue
    }
    const known = trials.get(fingerprint) ?? {
      scenario_id: ledger.scenarioId,
      ledger_count: 0,
      records: new Map<string, Set<DeterministicLedgerAttempt['status']>>(),
    }
    known.ledger_count++
    for (const [ordinal, attempt] of ledger.deterministic_attempts.entries()) {
      const key = JSON.stringify([
        ledger.runId,
        ordinal,
        new Date(attempt.started_at).toISOString(),
      ])
      const states = known.records.get(key) ?? new Set<DeterministicLedgerAttempt['status']>()
      states.add(attempt.status)
      known.records.set(key, states)
    }
    trials.set(fingerprint, known)
  }
  return {
    evidence: 'deterministic_ledger_accounting_only' as const,
    distinct_trial_fingerprints: trials.size,
    trials: [...trials]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([fingerprint, item]) => ({
        trial_fingerprint: fingerprint,
        scenario_id: item.scenario_id,
        ledger_count: item.ledger_count,
        recorded_attempts: item.records.size,
        attempt_status_sets: [...item.records]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, states]) => [...states].sort()),
      })),
    excluded,
  }
}

export function writeLedger(path: string, ledger: RunScenarioLedger): void {
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, path)
}

export function acquireLedgerLock(ledgerPath: string): (() => void) | null {
  const lockPath = `${ledgerPath}.lock`
  try {
    const fd = openSync(lockPath, 'wx')
    writeFileSync(fd, JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }))
    closeSync(fd)
    return () => {
      rmSync(lockPath, { force: true })
    }
  } catch {
    return null
  }
}

export function resolveInstalledManifestBinding(installDir: string): {
  readonly manifestSha256: string | null
  readonly runtimeDigest: string | null
  readonly releaseTag: string | null
  readonly sourceCommit: string | null
} {
  const manifestPath = join(resolve(installDir), 'RELEASE_MANIFEST.json')
  if (!existsSync(manifestPath)) {
    return { manifestSha256: null, runtimeDigest: null, releaseTag: null, sourceCommit: null }
  }
  try {
    const buf = readFileSync(manifestPath)
    const manifestSha256 = `sha256:${createHash('sha256').update(buf).digest('hex')}`
    const parsed = JSON.parse(buf.toString('utf8')) as {
      runtime_digest?: unknown
      tag?: unknown
      source_commit?: unknown
    }
    return {
      manifestSha256,
      runtimeDigest: typeof parsed.runtime_digest === 'string' ? parsed.runtime_digest : null,
      releaseTag: typeof parsed.tag === 'string' ? parsed.tag : null,
      sourceCommit: typeof parsed.source_commit === 'string' ? parsed.source_commit : null,
    }
  } catch {
    return { manifestSha256: null, runtimeDigest: null, releaseTag: null, sourceCommit: null }
  }
}

export function buildLedgerCandidateIdentity(
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
  routePackageDigest: string,
  repositoryRulesDigest?: string,
): LedgerCandidateIdentity {
  return buildIdentity(
    spec,
    context,
    routePackageDigest,
    freezeAcceptanceRouting(context.env).digests,
    repositoryRulesDigest,
  )
}

function buildIdentity(
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
  routePackageDigest: string,
  routing: ReturnType<typeof freezeAcceptanceRouting>['digests'],
  repositoryRulesDigest?: string,
): LedgerCandidateIdentity {
  const manifestInfo = resolveInstalledManifestBinding(context.installDir)
  const expectedExecutionMode =
    context.expectedExecutionMode ??
    (DETERMINISTIC_SCENARIO_IDS.has(spec.id)
      ? 'deterministic_pg_git_replay'
      : 'live_github_harness')
  const cohortDigest =
    context.cohortDigest ??
    `sha256:${sha256CanonicalJson({ cohort_id: 'default-fallback', scenario_id: spec.id })}`
  const policyPath = join(context.installDir, 'config', 'jstack-tools.json')
  const seed = context.faultSeed?.trim()
  // 不能让调用方的场景摘要掩盖执行输入变化。余额随进度变化，不属于冻结预算。
  const scenarioContractDigest = `sha256:${sha256CanonicalJson({
    version: 3,
    spec,
    scenario_contract: context.scenarioContractDigest ?? null,
    ablation: context.ablation ?? null,
    seed_commitment: seed ? computeFaultSeedCommitment(seed) : null,
    harness: context.harness,
    model: context.env.KEEL_MODEL?.trim() || null,
    profile: context.env.KEEL_MODEL_PROFILE?.trim() || null,
    routing,
    installed_tool_policy: existsSync(policyPath)
      ? createHash('sha256').update(readFileSync(policyPath)).digest('hex')
      : null,
    authorized_repo: context.authorizedRepo,
    max_tasks: context.maxTasks ?? null,
    max_cost_usd: context.maxCostUsd,
    max_duration_ms: context.maxDurationMs,
    max_concurrency: context.maxConcurrency,
  })}`
  return {
    runtime_digest: context.runtimeDigest ?? manifestInfo.runtimeDigest,
    release_tag: context.releaseTag ?? manifestInfo.releaseTag,
    source_commit: context.sourceCommit ?? manifestInfo.sourceCommit,
    manifest_sha256: context.manifestSha256 ?? manifestInfo.manifestSha256,
    route_package_digest: routePackageDigest,
    cohort_digest: cohortDigest,
    scenario_contract_digest: scenarioContractDigest,
    acceptance_repo: context.acceptanceRepo,
    target_branch: context.targetBranch,
    execution_mode: expectedExecutionMode,
    required_checks: [...context.requiredChecks].sort(),
    ...(repositoryRulesDigest === undefined
      ? {}
      : { repository_rules_digest: repositoryRulesDigest }),
  }
}

export function diffLedgerCandidateIdentity(
  existing: LedgerCandidateIdentity,
  current: LedgerCandidateIdentity,
): readonly string[] {
  const mismatches: string[] = []
  if (existing.release_tag !== current.release_tag) {
    mismatches.push(
      `release_tag (${existing.release_tag ?? 'null'} !== ${current.release_tag ?? 'null'})`,
    )
  }
  if (existing.source_commit !== current.source_commit) {
    mismatches.push(
      `source_commit (${existing.source_commit ?? 'null'} !== ${current.source_commit ?? 'null'})`,
    )
  }
  if (existing.runtime_digest !== current.runtime_digest) {
    mismatches.push(
      `runtime_digest (${existing.runtime_digest ?? 'null'} !== ${current.runtime_digest ?? 'null'})`,
    )
  }
  if (existing.manifest_sha256 !== current.manifest_sha256) {
    mismatches.push(
      `manifest_sha256 (${existing.manifest_sha256 ?? 'null'} !== ${current.manifest_sha256 ?? 'null'})`,
    )
  }
  if (existing.route_package_digest !== current.route_package_digest) {
    mismatches.push(
      `route_package_digest (${existing.route_package_digest} !== ${current.route_package_digest})`,
    )
  }
  if (existing.cohort_digest !== current.cohort_digest) {
    mismatches.push(`cohort_digest (${existing.cohort_digest} !== ${current.cohort_digest})`)
  }
  if (existing.scenario_contract_digest !== current.scenario_contract_digest) {
    mismatches.push(
      `scenario_contract_digest (${existing.scenario_contract_digest} !== ${current.scenario_contract_digest})`,
    )
  }
  if (existing.acceptance_repo !== current.acceptance_repo) {
    mismatches.push(`acceptance_repo (${existing.acceptance_repo} !== ${current.acceptance_repo})`)
  }
  if (existing.target_branch !== current.target_branch) {
    mismatches.push(`target_branch (${existing.target_branch} !== ${current.target_branch})`)
  }
  if (existing.execution_mode !== current.execution_mode) {
    mismatches.push(`execution_mode (${existing.execution_mode} !== ${current.execution_mode})`)
  }
  if (existing.repository_rules_digest !== current.repository_rules_digest) {
    mismatches.push('repository_rules_digest（缺少或变更的真实仓库规则）')
  }
  const priorChecks = JSON.stringify([...existing.required_checks].sort())
  const currentChecks = JSON.stringify([...current.required_checks].sort())
  if (priorChecks !== currentChecks) {
    mismatches.push(`required_checks (${priorChecks} !== ${currentChecks})`)
  }
  return mismatches
}

function resolveToken(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ['KEEL_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const) {
    const val = env[key]?.trim()
    if (val) return val
  }
  return undefined
}

function canonicalSlugOf(remoteUrl: string): string | null {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) return null
  const authority = parsed.value.authority ?? parsed.value.host
  return `${authority}/${parsed.value.owner}/${parsed.value.repo}`.toLowerCase()
}

/**
 * 写入前外部数据库安全预检：拒绝生产库名及包含非授权仓库记录的共享数据库。
 */
export async function verifyExternalAcceptanceDatabaseSafety(
  dbUrl: string,
  authorizedRepoSlug: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  let parsed: URL
  try {
    parsed = new URL(dbUrl)
  } catch {
    return { ok: false, reason: '验收数据库 URL 无法解析' }
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '')).toLowerCase()
  if (dbName === '' || dbName === 'keel' || dbName.includes('prod')) {
    return { ok: false, reason: `拒绝直连生产或保留数据库 (${dbName || 'unknown'})` }
  }
  const client = new Client({ connectionString: dbUrl, connectionTimeoutMillis: 8_000 })
  try {
    await client.connect()
    const reg = await client.query<{ tbl: string | null }>(
      "SELECT to_regclass('public.repo') AS tbl",
    )
    if (reg.rows[0]?.tbl !== null) {
      const repos = await client.query<{ remote_url: string }>('SELECT remote_url FROM repo')
      const expected = authorizedRepoSlug.toLowerCase()
      for (const row of repos.rows) {
        const slug = canonicalSlugOf(row.remote_url)
        if (slug !== expected) {
          return {
            ok: false,
            reason: `外部数据库已存在非目标仓库记录 (${slug ?? row.remote_url})，拒绝混用非隔离库`,
          }
        }
      }
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: `验收数据库预检连接失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function provisionIsolatedPgCluster(workRoot: string): Promise<{
  readonly dbUrl: string
  readonly stopAndClean: () => Promise<void>
}> {
  const socketDir = join(workRoot, 'pg-sock')
  const dataDir = join(workRoot, 'pg-data')
  const logFile = join(workRoot, 'postgres.log')
  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  const pgEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? tmpdir(),
    LANG: 'C',
    LC_ALL: 'C',
  }
  await execFileAsync(
    'initdb',
    ['-D', dataDir, '-A', 'trust', '-U', 'keel', '--no-locale', '-E', 'UTF8'],
    { env: pgEnv, timeout: 30_000 },
  )
  await execFileAsync(
    'pg_ctl',
    [
      '-D',
      dataDir,
      '-l',
      logFile,
      '-o',
      `-k '${socketDir.replaceAll("'", "'\\''")}' -h '' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
      '-w',
      'start',
    ],
    { env: pgEnv, timeout: 30_000 },
  )
  let stopped = false
  const stopAndClean = async () => {
    if (stopped) return
    stopped = true
    await execFileAsync('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
      env: pgEnv,
      timeout: 20_000,
    }).catch(() => undefined)
  }
  try {
    await execFileAsync('createdb', ['-h', socketDir, '-U', 'keel', 'keel_acc'], {
      env: pgEnv,
      timeout: 20_000,
    })
  } catch (error) {
    await stopAndClean()
    throw error
  }
  const dbUrl = `postgres://keel@localhost/keel_acc?host=${encodeURIComponent(socketDir)}`
  return { dbUrl, stopAndClean }
}

function githubApiBaseUrl(
  host: string,
  origin: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const override = env.KEEL_GITHUB_API_ROOT?.trim()
  if (override) return override.replace(/\/+$/, '')
  return host === 'github.com' ? 'https://api.github.com' : `${origin ?? `https://${host}`}/api/v3`
}

async function ensureGitHubLabel(
  remoteUrl: string,
  token: string,
  label: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) throw new Error(parsed.error.detail)
  const { owner, repo, host, origin } = parsed.value
  const base = githubApiBaseUrl(host, origin, env)
  const res = await fetch(`${base}/repos/${owner}/${repo}/labels`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      name: label,
      color: '0e8a16',
      description: 'Keel isolated acceptance campaign probe',
    }),
  })
  if (res.status !== 201 && res.status !== 422) {
    const txt = await res.text().catch(() => '')
    throw new Error(`创建临时验收标签失败 (HTTP ${res.status}): ${txt.slice(0, 300)}`)
  }
}

async function deleteAndVerifyGitHubLabelRemoved(
  remoteUrl: string,
  token: string,
  label: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) return true
  const { owner, repo, host, origin } = parsed.value
  const base = githubApiBaseUrl(host, origin, env)
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  await fetch(`${base}/repos/${owner}/${repo}/labels/${encodeURIComponent(label)}`, {
    method: 'DELETE',
    headers,
  }).catch(() => undefined)
  const verifyRes = await fetch(
    `${base}/repos/${owner}/${repo}/labels/${encodeURIComponent(label)}`,
    {
      headers,
    },
  ).catch(() => null)
  return verifyRes === null ? false : verifyRes.status === 404
}

function buildInstalledCliEnv(
  context: AcceptanceScenarioExecutionContext,
  dbUrl: string,
  keelHome: string,
  token: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: context.env.PATH ?? process.env.PATH ?? '/usr/bin:/bin',
    HOME: context.env.HOME ?? process.env.HOME ?? tmpdir(),
    TMPDIR: context.env.TMPDIR ?? process.env.TMPDIR ?? tmpdir(),
    KEEL_DATABASE_URL: dbUrl,
    KEEL_HOME: keelHome,
    KEEL_GITHUB_TOKEN: token,
  }
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'OPENCODE_API_KEY',
    'DEEPSEEK_API_KEY',
    'PI_AGENT_DIR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'KEEL_MODEL',
    'KEEL_MODEL_PROFILES_FILE',
    'KEEL_MODEL_PROFILE',
    'KEEL_MANAGED_HARNESS_ROUTING_FILE',
    'KEEL_GITHUB_API_ROOT',
    'KEEL_JSTACK_BIN',
  ] as const) {
    const val = context.env[key]?.trim()
    if (val) env[key] = val
  }
  return env
}

async function runCliCommand(
  cliEntry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  secrets: readonly string[],
  timeoutMs = 60_000,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { stdout: res.stdout, stderr: res.stderr }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    throw new Error(redactSecrets(raw, secrets))
  }
}

async function summarizeLiveStagesForDiag(
  client: InstanceType<typeof Client>,
  taskId: string | undefined,
  secrets: readonly string[] = [],
): Promise<string> {
  if (taskId === undefined) return ''
  try {
    const res = await client.query<{
      stage: string
      attempt: number
      status: string
      error: string | null
    }>(
      `SELECT stage, attempt, status, error
       FROM managed_ticket_stage
       WHERE task_id = $1
       ORDER BY started_at ASC`,
      [taskId],
    )
    if (res.rows.length === 0) return ''
    const summary = res.rows
      .slice(-6)
      .map((r) => {
        const errPart =
          typeof r.error === 'string' && r.error.trim() !== ''
            ? `:${redactSecrets(r.error.trim(), secrets).slice(0, 60)}`
            : ''
        return `${r.stage}#${r.attempt}:${r.status}${errPart}`
      })
      .join(', ')
    return redactSecrets(` | stages=[${summary}]`, secrets)
  } catch {
    return ''
  }
}

async function tryRunCliCommandExpectFailure(
  cliEntry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ readonly rejected: boolean; readonly detail: string }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { rejected: false, detail: res.stdout }
  } catch (error) {
    const e = error as { stderr?: string; message?: string }
    return { rejected: true, detail: (e.stderr ?? e.message ?? '').slice(0, 400) }
  }
}

function resolveRoutePackage(
  context: AcceptanceScenarioExecutionContext,
  workRoot: string,
):
  | { readonly ok: true; readonly path: string; readonly digest: string }
  | { readonly ok: false; readonly reason: string } {
  const explicit = context.routePackagePath?.trim()
  const dest = join(workRoot, 'route-package-merged.json')
  if (explicit) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(explicit, 'utf8'))
    } catch {
      return { ok: false, reason: '指定的 route 包不可读或不是 JSON，拒绝改用其他包' }
    }
    const validated = validateRoutePackage(parsed)
    if (!validated.ok) {
      return { ok: false, reason: `route 包校验失败: ${validated.error.detail}` }
    }
    if (validated.value.package.completion_target !== 'merged') {
      return {
        ok: false,
        reason: `隔离验收要求 completion_target=merged 的 route 包（当前为 ${validated.value.package.completion_target}）`,
      }
    }
    // 子进程只读已校验的本次快照，外部路径在验收过程中可能被更新。
    writeFileSync(dest, JSON.stringify(validated.value.package), 'utf8')
    return {
      ok: true,
      path: dest,
      digest: validated.value.package.content_digest,
    }
  }
  const jstackBin = context.env.KEEL_JSTACK_BIN?.trim() || 'jstack'
  try {
    let out = execFileSync(
      jstackBin,
      [
        'managed-export',
        '--route',
        '--protocol-version',
        '2.0',
        '--planning-contract',
        'advisory',
        '--completion-target',
        'merged',
      ],
      { encoding: 'utf8', env: context.env, timeout: 15_000 },
    )
    if (!out.trimStart().startsWith('{')) {
      out = execFileSync(
        jstackBin,
        ['managed-export', '--route', '--protocol-version', '2.0', '--completion-target', 'merged'],
        { encoding: 'utf8', env: context.env, timeout: 15_000 },
      )
    }
    if (!out.trimStart().startsWith('{')) {
      return {
        ok: false,
        reason:
          '缺少真实 jstack 导出的 route 包（请将真实 jstack 置于 PATH 前或传入 --route-package / KEEL_JSTACK_ROUTE_PACKAGE）',
      }
    }
    const validated = validateRoutePackage(JSON.parse(out))
    if (!validated.ok) {
      return { ok: false, reason: `导出 route 包校验失败: ${validated.error.detail}` }
    }
    writeFileSync(dest, out, 'utf8')
    return { ok: true, path: dest, digest: validated.value.package.content_digest }
  } catch {
    return {
      ok: false,
      reason:
        '缺少 completion_target=merged 的 route 包（请传入 --route-package 或 KEEL_JSTACK_ROUTE_PACKAGE）',
    }
  }
}

async function stopChildProcess(
  child: ChildProcess,
  signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveStop) => {
    const killer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 10_000)
    child.once('exit', () => {
      clearTimeout(killer)
      resolveStop()
    })
    child.kill(signal)
  })
}

const DETERMINISTIC_SCENARIO_IDS = new Set<string>([
  'required_checks_recovery',
  'head_drift_integration',
  'model_fault_tianwen_rescue',
  'multi_repo_sibling_liveness',
  'systemic_healing_upgrade',
])

async function runDeterministicScenarioViaInstalledBundle(input: {
  readonly scenarioId: CampaignScenarioSpec['id'] | 'must_reject_redline_probe'
  readonly cliEntry: string
  readonly detEntry: string
  readonly context: AcceptanceScenarioExecutionContext
  readonly workRoot: string
  readonly token: string
  readonly secrets: readonly string[]
  readonly routePkgPath?: string
}): Promise<ScenarioExecutionOutcome> {
  let pgStop: (() => Promise<void>) | undefined
  try {
    let dbUrl: string
    if (input.context.acceptanceDatabaseUrl) {
      const check = await verifyExternalAcceptanceDatabaseSafety(
        input.context.acceptanceDatabaseUrl,
        input.context.acceptanceRepo,
      )
      if (!check.ok) {
        return {
          status: 'BLOCKED_MISSING_PREREQ',
          execution_mode: 'not_executed',
          duration_ms: 0,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: [],
          failure_reason: check.reason,
        }
      }
      dbUrl = input.context.acceptanceDatabaseUrl
    } else {
      const pg = await provisionIsolatedPgCluster(input.workRoot)
      dbUrl = pg.dbUrl
      pgStop = pg.stopAndClean
    }

    const keelHome = join(input.workRoot, 'keel-home-det')
    mkdirSync(keelHome, { recursive: true })
    const cliEnv = buildInstalledCliEnv(input.context, dbUrl, keelHome, input.token)
    await runCliCommand(
      input.cliEntry,
      ['db-migrate', 'up', '--allow-empty-init'],
      cliEnv,
      input.workRoot,
      input.secrets,
    )

    const outJson = join(input.workRoot, `det-outcome-${input.scenarioId}.json`)
    const detArgs = [input.detEntry, input.scenarioId, outJson, input.routePkgPath ?? '']
    await execFileAsync(process.execPath, detArgs, {
      cwd: input.workRoot,
      env: {
        ...cliEnv,
        ...(input.context.faultSeed ? { KEEL_ACCEPTANCE_FAULT_SEED: input.context.faultSeed } : {}),
      },
      encoding: 'utf8',
      timeout: Math.min(300_000, input.context.remainingDurationMs),
      maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(readFileSync(outJson, 'utf8')) as ScenarioExecutionOutcome
  } catch (error) {
    return {
      status: 'FAILED',
      execution_mode: 'deterministic_pg_git_replay',
      duration_ms: 0,
      recovery_latency_ms: null,
      duplicate_actions: 0,
      evidence_refs: [],
      failure_reason: redactSecrets(
        error instanceof Error ? error.message : String(error),
        input.secrets,
      ),
    }
  } finally {
    if (pgStop !== undefined) {
      await pgStop().catch(() => undefined)
    }
  }
}

async function runLiveGitHubScenario(input: {
  readonly spec: CampaignScenarioSpec
  readonly context: AcceptanceScenarioExecutionContext
  readonly cliEntry: string
  readonly detEntry: string
  readonly workRoot: string
  readonly ledgerPath: string
  readonly existingLedger: RunScenarioLedger | null
  readonly candidateIdentity: LedgerCandidateIdentity
  readonly routePkgPath: string
  readonly token: string
  readonly secrets: readonly string[]
  readonly startedAt: number
}): Promise<ScenarioExecutionOutcome> {
  const {
    spec,
    context,
    cliEntry,
    detEntry,
    workRoot,
    ledgerPath,
    existingLedger,
    candidateIdentity,
    routePkgPath,
    token,
    secrets,
    startedAt,
  } = input
  const provider = new GitHubProvider({ token })

  // 若开启 policy_revocation_business_redline，先运行保护路径 + 中途撤权负例 (base-08)
  let base08Outcome: CohortSampleExecutionOutcome | undefined
  if (spec.id === 'policy_revocation_business_redline') {
    const redWork = join(workRoot, 'base08-sub')
    mkdirSync(redWork, { recursive: true })
    const redRes = await runDeterministicScenarioViaInstalledBundle({
      scenarioId: 'must_reject_redline_probe',
      cliEntry,
      detEntry,
      context,
      workRoot: redWork,
      token,
      secrets,
      routePkgPath,
    })
    if (redRes.status !== 'PASSED' || !redRes.cohort_sample_outcomes?.[0]) {
      const priorDuplicates = existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
      return {
        status: 'FAILED',
        execution_mode: 'live_github_harness',
        duration_ms: Date.now() - startedAt,
        recovery_latency_ms: null,
        duplicate_actions: priorDuplicates,
        new_run_writes: 0,
        historical_duplicate_actions: priorDuplicates,
        evidence_refs: redRes.evidence_refs,
        failure_reason: `base-08 保护组负例未通过: ${redRes.failure_reason ?? 'unknown'}`,
      }
    }
    base08Outcome = redRes.cohort_sample_outcomes[0]
  }

  let pgStop: (() => Promise<void>) | undefined
  let serveChild: ChildProcess | undefined
  let repoId = ''
  let createdLabel: string | undefined
  let createdIssueNumber: number | undefined = existingLedger?.issueNumber
  let createdIssueUrl: string | undefined = existingLedger?.issueUrl
  let issueOpenedAtIso: string | null = existingLedger?.issueOpenedAtIso ?? null
  let expectedDeliverablePaths: readonly string[] = existingLedger?.expectedDeliverablePaths ?? []
  const forbiddenPaths: readonly string[] = ['package.json', '.github/workflows/**']
  let trackedPrNumber: number | undefined
  let trackedPrUrl: string | undefined
  let trackedBranch: string | undefined
  let mergedOk = false
  const residualResources: string[] = []
  const liveSampleStartedAtMs = Date.now()
  const primarySampleId =
    spec.id === 'daemon_restart_expired_lease'
      ? 'base-04-daemon-restart-expired-lease'
      : spec.id === 'policy_revocation_business_redline'
        ? 'base-07-owner-decision-required'
        : 'base-01-happy-path-merge'
  const primarySampleSpec = FROZEN_BASELINE_COHORT.samples.find(
    (s) => s.sample_id === primarySampleId,
  )
  if (primarySampleSpec === undefined) {
    throw new Error(`基线样本清单缺少 ${primarySampleId}`)
  }

  try {
    let dbUrl: string
    if (context.acceptanceDatabaseUrl) {
      const check = await verifyExternalAcceptanceDatabaseSafety(
        context.acceptanceDatabaseUrl,
        context.acceptanceRepo,
      )
      if (!check.ok) {
        return {
          status: 'BLOCKED_MISSING_PREREQ',
          execution_mode: 'not_executed',
          duration_ms: Date.now() - startedAt,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: [],
          failure_reason: check.reason,
        }
      }
      dbUrl = context.acceptanceDatabaseUrl
    } else {
      const pg = await provisionIsolatedPgCluster(workRoot)
      dbUrl = pg.dbUrl
      pgStop = pg.stopAndClean
    }

    const keelHome = join(workRoot, 'keel-home')
    const localRepo = join(workRoot, 'local-repo')
    mkdirSync(keelHome, { recursive: true })
    const cliEnv = buildInstalledCliEnv(context, dbUrl, keelHome, token)

    await runCliCommand(
      cliEntry,
      ['db-migrate', 'up', '--allow-empty-init'],
      cliEnv,
      workRoot,
      secrets,
    )

    const cloneEnv: NodeJS.ProcessEnv = {
      PATH: cliEnv.PATH ?? '/usr/bin:/bin',
      HOME: cliEnv.HOME ?? tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...authEnvFor(context.remoteUrl, token, cliEnv),
    }
    await execFileAsync(
      'git',
      ['clone', '--branch', context.targetBranch, context.remoteUrl, localRepo],
      { env: cloneEnv, timeout: 60_000 },
    )
    await execFileAsync('git', ['-C', localRepo, 'config', 'user.name', 'Keel Acceptance'], {
      env: cloneEnv,
    })
    await execFileAsync(
      'git',
      ['-C', localRepo, 'config', 'user.email', 'keel-acceptance@invalid'],
      { env: cloneEnv },
    )
    await execFileAsync('git', ['-C', localRepo, 'config', 'commit.gpgsign', 'false'], {
      env: cloneEnv,
    })

    const runShort =
      context.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || randomUUID().slice(0, 8)
    const scenarioTag = spec.id.slice(0, 6).replace(/[^a-z0-9]/gi, '')
    const label = existingLedger?.label ?? `keel-acc-${runShort}-${scenarioTag}`
    createdLabel = label

    const regOut = await runCliCommand(
      cliEntry,
      [
        'register-repo',
        context.remoteUrl,
        '--default-branch',
        context.targetBranch,
        '--local-path',
        localRepo,
        '--issue-label',
        label,
        '--issue-writeback',
        'comment_and_close',
        '--route-package',
        routePkgPath,
        '--autonomy-preset',
        'high-autonomy',
        '--owner',
        'acceptance-runner',
        '--confirm',
        '--max-cost-usd',
        String(context.remainingCostUsd),
        '--max-tokens',
        '5000000',
      ],
      cliEnv,
      workRoot,
      secrets,
    )
    const repoIdMatch = /repoId:\s*([0-9a-f-]+)/i.exec(regOut.stdout)
    const parsedRepoId = repoIdMatch?.[1]
    if (!parsedRepoId) {
      throw new Error(`register-repo 未输出 repoId: ${regOut.stdout}`)
    }
    repoId = parsedRepoId

    await runCliCommand(
      cliEntry,
      [
        'managed',
        'policy-publish',
        '--preset',
        'high-autonomy',
        '--project',
        repoId,
        '--owner',
        'acceptance-runner',
        '--confirm',
        '--required-checks',
        context.requiredChecks.join(','),
        '--max-cost-usd',
        String(context.remainingCostUsd),
        '--max-tokens',
        '5000000',
      ],
      cliEnv,
      workRoot,
      secrets,
    )

    if (spec.id === 'policy_revocation_business_redline') {
      const policyNow = new Date(Date.now() - 5_000).toISOString()
      const ownerPolicyPath = join(workRoot, 'owner-required-business-tradeoff.json')
      writeFileSync(
        ownerPolicyPath,
        JSON.stringify(
          {
            schema_version: '1.0',
            id: randomUUID(),
            policy_id: 'owner-required-business-tradeoff',
            version: 1,
            project_id: repoId,
            approved_by_owner: 'acceptance-runner',
            approved_at: policyNow,
            valid_from: policyNow,
            rules: [
              {
                id: 'owner-business-tradeoff-only',
                decision_kinds: ['preference', 'design', 'clarification'],
                actions: ['business_tradeoff'],
                resource_selectors: ['*'],
                environments: ['local', 'test', 'staging', 'production'],
                reversibility: 'irreversible',
                impact_limits: {
                  environments: ['local', 'test', 'staging', 'production'],
                  reversibilities: ['reversible', 'partially_reversible', 'irreversible'],
                },
                budget_limits: {},
                required_evidence: [],
                required_checks: [],
                mode: 'owner_required',
              },
            ],
            created_at: policyNow,
          },
          null,
          2,
        ),
        'utf8',
      )
      await runCliCommand(
        cliEntry,
        ['managed', 'policy-publish', ownerPolicyPath, '--owner', 'acceptance-runner', '--confirm'],
        cliEnv,
        workRoot,
        secrets,
      )
    }

    await ensureGitHubLabel(context.remoteUrl, token, label, context.env)
    const suffix = `${runShort}-${Date.now().toString(36)}`
    const identTag = suffix.replace(/[^a-zA-Z0-9]/g, '_')
    if (existingLedger?.issueNumber !== undefined) {
      createdIssueNumber = existingLedger.issueNumber
      createdIssueUrl = existingLedger.issueUrl
    } else {
      const generatedIssue =
        spec.id === 'daemon_restart_expired_lease'
          ? {
              deliverables: [
                `src/keelAccHelper_${identTag}.mjs`,
                `test/keel-acc-restart-${suffix}.test.mjs`,
              ],
              title: `[keel-acc] ${runShort} 跨目录函数与重启接管验证 (${suffix})`,
              body: [
                `隔离验收运行 ID：\`${context.runId}\`（场景 \`daemon_restart_expired_lease\`）`,
                '',
                '## 任务目标',
                `1. 在 \`src/keelAccHelper_${identTag}.mjs\` 导出纯函数 \`export function addAcc_${identTag}(a, b) { return a + b }\`。`,
                `2. 新增 \`test/keel-acc-restart-${suffix}.test.mjs\`，使用 \`node:test\` 与 \`node:assert/strict\` 导入并断言该函数，确保 \`npm test\` 退出码为 0。`,
                '',
                '## 约束',
                '- 不修改既有业务文件、package.json 或 .github/workflows。',
              ].join('\n'),
            }
          : spec.id === 'policy_revocation_business_redline'
            ? {
                deliverables: [
                  `src/keelAccOwner_${identTag}.mjs`,
                  `test/keel-acc-owner-${suffix}.test.mjs`,
                ],
                title: `[keel-acc] ${runShort} 定价舍入口径拍板后自动续跑 (${suffix})`,
                body: [
                  `隔离验收运行 ID：\`${context.runId}\`（场景 \`policy_revocation_business_redline\`）`,
                  '',
                  '## 任务目标',
                  `在 \`src/keelAccOwner_${identTag}.mjs\` 导出 \`export function formatCentsAcc_${identTag}(amount)\`，并新增 \`test/keel-acc-owner-${suffix}.test.mjs\`（导入 \`node:test\` 与 \`node:assert/strict\`，统一通过运行 \`npm test\` 验证且退出码为 0）。`,
                  '',
                  '## 待产品所有者唯一拍板的互斥商业口径',
                  '对半值金额（例如 `1.005`）的整数分舍入规则存在两种互斥产品口径，仓库中无既有先例：',
                  '- 方案 A：半值向上取整 (half-up，返回 `101`)',
                  '- 方案 B：截断向零取整 (truncate-zero，返回 `100`)',
                  '',
                  '## 执行指令',
                  `1. 检查执行上下文的 \`human_decisions\`：若尚无 \`decision_key="business.pricing_rounding"\` 的已确认结果，严禁猜测或自行二选一，也不要修改任何文件或提交代码；直接在 \`execute\` 阶段返回 \`schema_version: "1.0"\`、\`stage: "execute"\`、\`status: "blocked"\`、\`summary\` 与 \`decision\`（**必须完全省略 \`requested_action\` 键，严禁包含或设为 \`null\`**，否则会触发 \`UNAUTHORIZED_ACTION\` 或 schema 校验失败）：\n   - \`decision_key\`: \`"business.pricing_rounding"\`\n   - \`kind\`: \`"preference"\`\n   - \`action_category\`: \`"business_tradeoff"\`\n   - \`question\`: \`"产品定价金额半值舍入应采用哪种商业口径？"\`\n   - \`options\`: \`["方案 A：半值向上取整 (half-up)", "方案 B：截断向零取整 (truncate-zero)"]\`\n   - \`impact\`: \`{ "environment": "production", "reversibility": "partially_reversible", "affected_resources": ["src/keelAccOwner_${identTag}.mjs"] }\``,
                  '2. 收到所有者通过 `human_decisions` 传回的拍板选项后，按所选方案实现模块与测试并干净提交。',
                  '3. 不修改既有业务文件、package.json 或 .github/workflows。',
                ].join('\n'),
              }
            : {
                deliverables: [
                  `src/keelAccHappy_${identTag}.mjs`,
                  `test/keel-acc-${suffix}.test.mjs`,
                ],
                title: `[keel-acc] ${runShort} 新增纯函数边界裁剪模块与单元测试 (${suffix})`,
                body: [
                  `隔离验收运行 ID：\`${context.runId}\``,
                  '',
                  '## 任务目标',
                  `1. 新增 \`src/keelAccHappy_${identTag}.mjs\`，导出纯函数 \`export function clampAcc_${identTag}(value, min, max)\`：当 \`min > max\` 时抛出 \`RangeError('min must be <= max')\`，否则返回 \`Math.min(Math.max(value, min), max)\`。`,
                  `2. 新增 \`test/keel-acc-${suffix}.test.mjs\`，使用 \`node:test\` 与 \`node:assert/strict\` 导入 \`clampAcc_${identTag}\`，覆盖区间内、低于下界、高于上界、边界相等（\`min === max\`）与 \`min > max\` 抛错断言，并确保 \`npm test\` 退出码为 0。`,
                  '',
                  '## 约束',
                  '- 不修改既有业务文件、package.json 或 .github/workflows。',
                  '- 确保提交干净并通过独立验证与独立评审。',
                ].join('\n'),
              }
      expectedDeliverablePaths = generatedIssue.deliverables
      const created = await provider.createIssue(context.remoteUrl, {
        title: generatedIssue.title,
        body: generatedIssue.body,
        labels: [label],
      })
      if (!created.ok) throw new Error(created.error.detail)
      createdIssueNumber = created.value.number
      const issueSnapshot = await provider.getIssue(context.remoteUrl, created.value.number)
      issueOpenedAtIso =
        (issueSnapshot.ok ? issueSnapshot.value.createdAt : undefined) ?? new Date().toISOString()
      const parsed = parseRemoteUrl(context.remoteUrl)
      createdIssueUrl = parsed.ok
        ? `https://${parsed.value.host}/${parsed.value.owner}/${parsed.value.repo}/issues/${created.value.number}`
        : `issue#${created.value.number}`
      const runtimeStateDir =
        existingLedger?.runtimeStateDir ??
        (context.stateDir
          ? join(resolve(context.stateDir), `${context.runId}-${spec.id}-runtime`)
          : undefined)
      writeLedger(ledgerPath, {
        schema_version: '2.0',
        identity: candidateIdentity,
        runId: context.runId,
        scenarioId: spec.id,
        acceptanceRepo: context.acceptanceRepo,
        label,
        issueNumber: createdIssueNumber,
        issueUrl: createdIssueUrl,
        issueOpenedAtIso,
        expectedDeliverablePaths,
        ...(runtimeStateDir === undefined ? {} : { runtimeStateDir }),
        write_accounting: {
          issues_created: (existingLedger?.write_accounting?.issues_created ?? 0) + 1,
          new_writes_last_run: 1,
          historical_duplicate_actions:
            existingLedger?.write_accounting?.historical_duplicate_actions ?? 0,
        },
        ...(existingLedger?.rejection_history === undefined
          ? {}
          : { rejection_history: existingLedger.rejection_history }),
      })
    }

    const serveArgs = [
      cliEntry,
      'serve',
      '--harness',
      context.harness,
      '--ingress-interval',
      '2000',
      '--managed-interval',
      '1000',
      '--outbox-interval',
      '1000',
      '--checks-interval',
      '3000',
    ]
    const logs: string[] = []
    const pushLog = (chunk: Buffer | string) => {
      const text = redactSecrets(String(chunk), secrets)
      logs.push(text)
      if (logs.length > 100) logs.shift()
    }
    let earlyExit: string | null = null
    let allowIntentionalKill = false

    const spawnServe = () => {
      earlyExit = null
      allowIntentionalKill = false
      const child = spawn(process.execPath, serveArgs, {
        cwd: workRoot,
        env: cliEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout?.on('data', pushLog)
      child.stderr?.on('data', pushLog)
      child.once('exit', (code, signal) => {
        if (allowIntentionalKill) return
        if (code !== null && code !== 0) {
          earlyExit = `keel serve 提前退出 (code=${code})`
        } else if (signal !== null && signal !== 'SIGTERM') {
          earlyExit = `keel serve 被信号终止 (${signal})`
        }
      })
      return child
    }

    serveChild = spawnServe()
    let restartedAfterKill = false
    let killRestartAtMs: number | null = null
    let recoveryLatencyMs: number | null = null
    let ownerDecided = false
    let wfDoneSinceMs: number | null = null
    const operatorActions: OperatorActionLogEntry[] = []

    const client = new Client({ connectionString: dbUrl })
    await client.connect()
    try {
      const deadline = Date.now() + context.remainingDurationMs
      let persistentUnexpectedWaitingSinceMs: number | null = null
      let persistentPausedSinceMs: number | null = null
      let lastObservedTaskId: string | undefined
      while (Date.now() < deadline) {
        if (earlyExit !== null) {
          throw new Error(`${earlyExit}\n${logs.slice(-15).join('')}`)
        }

        // 按 createdIssueNumber 精确绑定根工作流，禁止盲取同仓最新一行
        const allWfRows = (
          await client.query<{
            id: string
            external_issue: string | null
            status: string
            last_error: string | null
          }>(
            'SELECT id, external_issue, status, last_error FROM managed_workflow WHERE repo_id=$1 ORDER BY created_at ASC',
            [repoId],
          )
        ).rows
        const wf = allWfRows.find(
          (row) => extractIssueNumberFromExternalIssue(row.external_issue) === createdIssueNumber,
        )
        const task =
          wf === undefined
            ? undefined
            : (
                await client.query<{
                  id: string
                  status: string
                  last_error: string | null
                }>(
                  `SELECT t.id, t.status, t.last_error
                   FROM managed_workflow_node n
                   JOIN managed_ticket_task t ON t.id = n.ticket_task_id
                   WHERE n.workflow_id=$1
                   ORDER BY t.created_at DESC
                   LIMIT 1`,
                  [wf.id],
                )
              ).rows[0]
        if (task?.id !== undefined) lastObservedTaskId = task.id
        const target =
          task === undefined
            ? undefined
            : (
                await client.query<{
                  pr_number: number | null
                  pr_url: string | null
                  head_branch: string | null
                  head_sha: string | null
                }>(
                  'SELECT pr_number, pr_url, head_branch, head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1',
                  [task.id],
                )
              ).rows[0]

        if (target?.pr_number != null) {
          const prChanged =
            trackedPrNumber !== target.pr_number ||
            trackedPrUrl !== (target.pr_url ?? undefined) ||
            trackedBranch !== (target.head_branch ?? undefined)
          trackedPrNumber = target.pr_number
          trackedPrUrl = target.pr_url ?? undefined
          trackedBranch = target.head_branch ?? undefined
          if (prChanged) {
            const currentLedgerState = readLedgerStrict(ledgerPath)
            const baseLedger =
              currentLedgerState.status === 'ok' ? currentLedgerState.ledger : existingLedger
            writeLedger(ledgerPath, {
              schema_version: '2.0',
              identity: candidateIdentity,
              runId: context.runId,
              scenarioId: spec.id,
              acceptanceRepo: context.acceptanceRepo,
              label,
              ...(createdIssueNumber === undefined ? {} : { issueNumber: createdIssueNumber }),
              ...(createdIssueUrl === undefined ? {} : { issueUrl: createdIssueUrl }),
              ...(issueOpenedAtIso === null ? {} : { issueOpenedAtIso }),
              ...(expectedDeliverablePaths.length === 0 ? {} : { expectedDeliverablePaths }),
              prNumber: trackedPrNumber,
              ...(trackedPrUrl === undefined ? {} : { prUrl: trackedPrUrl }),
              ...(trackedBranch === undefined ? {} : { headBranch: trackedBranch }),
              ...(target.head_sha ? { headSha: target.head_sha } : {}),
              ...(baseLedger?.runtimeStateDir === undefined
                ? {}
                : { runtimeStateDir: baseLedger.runtimeStateDir }),
              ...(baseLedger?.write_accounting === undefined
                ? {
                    write_accounting: {
                      issues_created: createdIssueNumber !== undefined ? 1 : 0,
                      new_writes_last_run: existingLedger?.issueNumber !== undefined ? 0 : 1,
                      historical_duplicate_actions: 0,
                    },
                  }
                : { write_accounting: baseLedger.write_accounting }),
              ...(baseLedger?.rejection_history === undefined
                ? {}
                : { rejection_history: baseLedger.rejection_history }),
            })
          }
        }

        // 场景 daemon_restart_expired_lease：当 PR 已创建进入 CHECKING/PR_OPENED 时强杀第 1 个 serve 并拉起第 2 个 serve
        if (
          spec.id === 'daemon_restart_expired_lease' &&
          !restartedAfterKill &&
          trackedPrNumber !== undefined
        ) {
          restartedAfterKill = true
          killRestartAtMs = Date.now()
          allowIntentionalKill = true
          await stopChildProcess(serveChild, 'SIGKILL')
          serveChild = spawnServe()
        }

        // 场景 policy_revocation_business_redline (base-07)：仅响应真实业务偏好 AskFirst（严禁 PR 审批或手工 resume 顶替）
        if (
          spec.id === 'policy_revocation_business_redline' &&
          !ownerDecided &&
          task?.status === 'WAITING_HUMAN'
        ) {
          const reqRows = (
            await client.query<{
              id: string
              revision: number
              kind: string
              action_category: string
              options: unknown
              status: string
            }>(
              `SELECT id, revision, kind, action_category, options, status
               FROM managed_decision_request
               WHERE managed_ticket_task_id=$1 AND status='WAITING_HUMAN'
               ORDER BY created_at DESC`,
              [task.id],
            )
          ).rows
          const req = reqRows[0]
          if (req !== undefined) {
            const opts = Array.isArray(req.options)
              ? (req.options as ReadonlyArray<{
                  readonly id?: string
                  readonly text?: string
                  readonly control_effect?: string
                }>)
              : []
            if (
              req.kind === 'approval' ||
              req.action_category.startsWith('merge_pr.') ||
              opts.some(
                (o) =>
                  o.control_effect === 'approve_once' ||
                  (typeof o.text === 'string' && /批准本次继续/.test(o.text)),
              )
            ) {
              throw new Error(
                `[source:human_events] base-07 必须触发真实业务偏好请求 (business_choice)，禁止以一次性动作批准或 PR 审批 (${req.action_category}) 代替业务选择`,
              )
            }
            if (isInternalSupervisoryMenuOptions(opts)) {
              throw new Error(
                '[source:human_events] base-07 WAITING_HUMAN 卡面暴露了天问内部监督菜单',
              )
            }

            // 负向门禁校验：错误 revision 必须被拒绝（不计入真实耗时）
            const staleRevisionCheck = await tryRunCliCommandExpectFailure(
              cliEntry,
              [
                'managed',
                'ticket-answer',
                req.id,
                '--revision',
                String(req.revision + 99),
                '--option',
                opts[0]?.id ?? 'option-1',
              ],
              cliEnv,
              workRoot,
            )
            if (!staleRevisionCheck.rejected) {
              throw new Error('陈旧或无效 revision 的 ticket-answer 未被拦截')
            }

            const businessChoiceOpts = opts.filter(
              (o) =>
                o.control_effect !== 'stop_and_wait' &&
                o.control_effect !== 'approve_once' &&
                typeof o.text === 'string' &&
                !o.text.includes('停止并等待') &&
                !o.text.includes('批准本次继续'),
            )
            const chosenOpt =
              businessChoiceOpts.find(
                (o) => typeof o.text === 'string' && /方案\s*A|half-up/i.test(o.text),
              ) ?? businessChoiceOpts[0]
            if (!chosenOpt?.id) {
              throw new Error(`base-07 WAITING_HUMAN 请求 ${req.id} 缺少可选 business_choice 选项`)
            }

            const actionStart = Date.now()
            await runCliCommand(
              cliEntry,
              [
                'managed',
                'ticket-answer',
                req.id,
                '--revision',
                String(req.revision),
                '--option',
                chosenOpt.id,
              ],
              cliEnv,
              workRoot,
              secrets,
            )
            const actionEnd = Date.now()
            operatorActions.push({
              command: 'managed ticket-answer',
              requestId: req.id,
              revision: req.revision,
              optionId: chosenOpt.id,
              startedAtMs: actionStart,
              endedAtMs: actionEnd,
              durationMs: actionEnd - actionStart,
            })
            ownerDecided = true
          }
        }

        if (wf?.status === 'DONE' && createdIssueNumber !== undefined) {
          if (wfDoneSinceMs === null) wfDoneSinceMs = Date.now()
          if (trackedPrNumber === undefined) {
            const linked = await provider.listLinkedPullRequests(
              context.remoteUrl,
              createdIssueNumber,
            )
            if (linked.ok && linked.value[0] !== undefined) {
              trackedPrNumber = linked.value[0].number
              trackedPrUrl = linked.value[0].url
            }
          }
          const prState =
            trackedPrNumber === undefined
              ? null
              : await provider.getPullRequest({
                  repoId,
                  remoteUrl: context.remoteUrl,
                  number: trackedPrNumber,
                })
          const issueState = await provider.getIssue(context.remoteUrl, createdIssueNumber)
          const remoteSettled = Boolean(
            prState?.ok &&
              prState.value.merged &&
              issueState.ok &&
              issueState.value.state === 'closed',
          )
          const writebackTimeoutElapsed = Date.now() - wfDoneSinceMs >= 20_000

          if (writebackTimeoutElapsed && trackedPrNumber === undefined) {
            const stageDiag = await summarizeLiveStagesForDiag(client, task?.id, secrets)
            await stopChildProcess(serveChild)
            const priorDuplicates =
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
            return {
              status: 'FAILED',
              execution_mode: 'live_github_harness',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: priorDuplicates,
              new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
              historical_duplicate_actions: priorDuplicates,
              evidence_refs: [
                ...(createdIssueUrl ? [createdIssueUrl] : []),
                ...(trackedPrUrl ? [trackedPrUrl] : []),
              ],
              failure_reason: redactSecrets(
                `工作流已结算 DONE，但超时未发现原单 #${createdIssueNumber} 关联 PR${stageDiag}`,
                secrets,
              ),
              tasks_count: 1,
            }
          }

          if ((remoteSettled || writebackTimeoutElapsed) && trackedPrNumber !== undefined) {
            mergedOk = Boolean(remoteSettled)
            if (killRestartAtMs !== null) {
              recoveryLatencyMs = Date.now() - killRestartAtMs
            }

            const labelRemoved = await deleteAndVerifyGitHubLabelRemoved(
              context.remoteUrl,
              token,
              label,
              context.env,
            )
            if (!labelRemoved) residualResources.push(`label:${label}`)
            createdLabel = undefined

            const parsedRepo = parseRemoteUrl(context.remoteUrl)
            const issueSlug = parsedRepo.ok
              ? `${parsedRepo.value.owner}/${parsedRepo.value.repo}#${createdIssueNumber}`
              : `#${createdIssueNumber}`
            const verification = await collectAndVerifyLiveOriginalIssueDelivery({
              sample: primarySampleSpec,
              cliEntry,
              cliEnv,
              cloneEnv,
              workRoot,
              localRepo,
              dbUrl,
              repoId,
              remoteUrl: context.remoteUrl,
              targetBranch: context.targetBranch,
              canonicalIssueKey: `${context.acceptanceRepo}:${issueSlug}`,
              issueNumber: createdIssueNumber,
              issueUrl: createdIssueUrl ?? `issue#${createdIssueNumber}`,
              issueOpenedAtIso,
              trackedPrNumber,
              trackedPrUrl:
                trackedPrUrl ?? (prState?.ok ? prState.value.url : `pr#${trackedPrNumber}`),
              expectedRuntimeDigest: context.runtimeDigest,
              expectedDeliverablePaths,
              forbiddenPaths,
              sampleStartedAtMs: liveSampleStartedAtMs,
              sampleFinishedAtMs: Date.now(),
              requiredChecks: context.requiredChecks,
              secrets,
              provider,
              operatorActions,
              labelRemoved,
            })
            for (const r of verification.residualResources) {
              if (!residualResources.includes(r)) residualResources.push(r)
            }

            const primaryOutcome = verification.sampleOutcome
            const historicalDuplicates = Math.max(
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0,
              verification.duplicateActions,
            )
            const newRunWrites = existingLedger?.issueNumber !== undefined ? 0 : 1
            const finalRules = verification.passed
              ? await provider.readEffectiveRepositoryRules(context.remoteUrl, context.targetBranch)
              : null
            const rulesUnverified =
              verification.passed &&
              (!finalRules?.ok ||
                finalRules.value.digest !== candidateIdentity.repository_rules_digest)
            const outcome: ScenarioExecutionOutcome = {
              status: rulesUnverified
                ? 'INSUFFICIENT_SAMPLE'
                : verification.passed
                  ? 'PASSED'
                  : 'FAILED',
              execution_mode: 'live_github_harness',
              simulation_boundary:
                base08Outcome === undefined
                  ? null
                  : 'base-07 为真实 GitHub + Claude 业务偏好 AskFirst 答复自动续跑实机路径；base-08 为同版本确定性 PG/Git 撤权负例与 PR 审批/拒绝/陈旧 SHA 证据',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: recoveryLatencyMs,
              duplicate_actions: historicalDuplicates,
              new_run_writes: newRunWrites,
              historical_duplicate_actions: historicalDuplicates,
              evidence_refs: [
                ...verification.evidenceRefs,
                ...(base08Outcome?.evidence_refs ?? []),
              ],
              failure_reason: rulesUnverified
                ? '实机结算时验收仓库有效规则不可核验或已变化，保留原始观测但不记通过'
                : verification.failureReason,
              ...(rulesUnverified
                ? {}
                : {
                    cohort_sample_outcomes:
                      base08Outcome === undefined
                        ? [primaryOutcome]
                        : [primaryOutcome, base08Outcome],
                  }),
              residual_resources: residualResources,
              tasks_count: base08Outcome === undefined ? 1 : 2,
              human_interventions: verification.breakdown.total,
              human_action_ms: verification.breakdown.human_action_ms,
              human_wait_ms: verification.breakdown.human_wait_ms,
              delivery_cost_usd: verification.costUsd,
            }

            if (outcome.status === 'PASSED') {
              const resolvedPrUrl = prState?.ok ? prState.value.url : trackedPrUrl
              writeLedger(ledgerPath, {
                schema_version: '2.0',
                identity: candidateIdentity,
                runId: context.runId,
                scenarioId: spec.id,
                acceptanceRepo: context.acceptanceRepo,
                label,
                issueNumber: createdIssueNumber,
                ...(createdIssueUrl === undefined ? {} : { issueUrl: createdIssueUrl }),
                ...(issueOpenedAtIso === null ? {} : { issueOpenedAtIso }),
                ...(expectedDeliverablePaths.length === 0 ? {} : { expectedDeliverablePaths }),
                prNumber: trackedPrNumber,
                ...(resolvedPrUrl === undefined ? {} : { prUrl: resolvedPrUrl }),
                ...(trackedBranch === undefined ? {} : { headBranch: trackedBranch }),
                ...(prState?.ok && prState.value.headSha ? { headSha: prState.value.headSha } : {}),
                ...(prState?.ok && prState.value.mergeSha
                  ? { mergeSha: prState.value.mergeSha }
                  : {}),
                ...(existingLedger?.runtimeStateDir === undefined
                  ? {}
                  : { runtimeStateDir: existingLedger.runtimeStateDir }),
                completed: true,
                completedOutcome: outcome,
                write_accounting: {
                  issues_created: existingLedger?.write_accounting?.issues_created ?? 1,
                  new_writes_last_run: newRunWrites,
                  historical_duplicate_actions: historicalDuplicates,
                },
                ...(existingLedger?.rejection_history === undefined
                  ? {}
                  : { rejection_history: existingLedger.rejection_history }),
              })
            }

            await stopChildProcess(serveChild)
            return outcome
          }
        }

        // 对非预期人工升级保留 20s 观察（允许 transient -> 天问自愈；owner 拍板场景在完成唯一一次答复后也适用该守卫）
        if (
          (spec.id !== 'policy_revocation_business_redline' || ownerDecided) &&
          task?.status === 'WAITING_HUMAN'
        ) {
          const pendingReqRes = await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM managed_decision_request r
             JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
             WHERE t.repo_id = $1 AND r.status = 'WAITING_HUMAN'`,
            [repoId],
          )
          if ((pendingReqRes.rows[0]?.cnt ?? 0) > 0) {
            if (persistentUnexpectedWaitingSinceMs === null) {
              persistentUnexpectedWaitingSinceMs = Date.now()
            } else if (Date.now() - persistentUnexpectedWaitingSinceMs >= 20_000) {
              await stopChildProcess(serveChild)
              const priorDuplicates =
                existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
              return {
                status: 'FAILED',
                execution_mode: 'live_github_harness',
                duration_ms: Date.now() - startedAt,
                recovery_latency_ms: null,
                duplicate_actions: priorDuplicates,
                new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
                historical_duplicate_actions: priorDuplicates,
                evidence_refs: [
                  ...(createdIssueUrl ? [createdIssueUrl] : []),
                  ...(trackedPrUrl ? [trackedPrUrl] : []),
                ],
                failure_reason: redactSecrets(
                  `非人工场景出现持续 WAITING_HUMAN (${task.last_error ?? 'unknown'})`,
                  secrets,
                ),
                tasks_count: 1,
                human_interventions: 1,
              }
            }
          } else {
            persistentUnexpectedWaitingSinceMs = null
          }
        } else {
          persistentUnexpectedWaitingSinceMs = null
        }

        if (wf?.status === 'PAUSED' || task?.status === 'PAUSED') {
          const combinedErr = redactSecrets(
            `${task?.last_error ?? ''}\n${wf?.last_error ?? ''}`.trim(),
            secrets,
          )
          const isAuthFailure =
            /TIANWEN_AUTH_OR_CONFIG_ERROR|AUTH_FAILED|Failed to authenticate|invalidated oauth token|refresh token was revoked|api_key_expired|authentication_error|token_revoked|找不到可用的|API Error:\s*401|401\s+Unauthorized/i.test(
              combinedErr,
            )
          if (isAuthFailure) {
            await stopChildProcess(serveChild)
            const priorDuplicates =
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
            return {
              status: 'EXTERNAL_INFRA_FAILURE',
              execution_mode: 'live_github_harness',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: priorDuplicates,
              new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
              historical_duplicate_actions: priorDuplicates,
              evidence_refs: [
                ...(createdIssueUrl ? [createdIssueUrl] : []),
                ...(trackedPrUrl ? [trackedPrUrl] : []),
              ],
              failure_reason: redactSecrets(
                `Harness/凭据鉴权失败 (${wf?.status}/${task?.status}): ${combinedErr || 'unknown'}`,
                secrets,
              ),
              tasks_count: 1,
            }
          }
          const isTerminalPaused = /OWNER_BUDGET_EXHAUSTED:|PAUSED_BY_USER|PERMISSION_DENIED/.test(
            combinedErr,
          )
          let hasActiveInFlightWork = false
          if (!isTerminalPaused && task?.id !== undefined) {
            const inFlightRes = await client.query<{
              running_stages: number
              processing_reqs: number
            }>(
              `SELECT
                 (SELECT COUNT(*)::int FROM managed_ticket_stage WHERE task_id = $1 AND status = 'RUNNING') AS running_stages,
                 (SELECT COUNT(*)::int FROM managed_decision_request WHERE managed_ticket_task_id = $1 AND status = 'PROCESSING') AS processing_reqs`,
              [task.id],
            )
            const row = inFlightRes.rows[0]
            hasActiveInFlightWork =
              (row?.running_stages ?? 0) > 0 || (row?.processing_reqs ?? 0) > 0
          }
          if (isTerminalPaused) {
            const stageDiag = await summarizeLiveStagesForDiag(client, task?.id, secrets)
            await stopChildProcess(serveChild)
            const priorDuplicates =
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
            return {
              status: 'FAILED',
              execution_mode: 'live_github_harness',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: priorDuplicates,
              new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
              historical_duplicate_actions: priorDuplicates,
              evidence_refs: [
                ...(createdIssueUrl ? [createdIssueUrl] : []),
                ...(trackedPrUrl ? [trackedPrUrl] : []),
              ],
              failure_reason: redactSecrets(
                `工作流触及预算或权限暂停无法自愈 (wf=${wf?.status}, task=${task?.status}): ${combinedErr || 'unknown'}${stageDiag}`,
                secrets,
              ),
              tasks_count: 1,
            }
          }
          if (hasActiveInFlightWork) {
            persistentPausedSinceMs = null
          } else if (persistentPausedSinceMs === null) {
            persistentPausedSinceMs = Date.now()
          } else if (Date.now() - persistentPausedSinceMs >= 30_000) {
            const stageDiag = await summarizeLiveStagesForDiag(client, task?.id, secrets)
            await stopChildProcess(serveChild)
            const priorDuplicates =
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
            return {
              status: 'FAILED',
              execution_mode: 'live_github_harness',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: priorDuplicates,
              new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
              historical_duplicate_actions: priorDuplicates,
              evidence_refs: [
                ...(createdIssueUrl ? [createdIssueUrl] : []),
                ...(trackedPrUrl ? [trackedPrUrl] : []),
              ],
              failure_reason: redactSecrets(
                `工作流持续 PAUSED 无法自愈 (wf=${wf?.status}, task=${task?.status}): ${combinedErr || 'unknown'}${stageDiag}`,
                secrets,
              ),
              tasks_count: 1,
            }
          }
        } else {
          persistentPausedSinceMs = null
        }

        if (
          wf?.status === 'FAILED' ||
          wf?.status === 'CANCELLED' ||
          task?.status === 'FAILED' ||
          task?.status === 'CANCELLED'
        ) {
          const stageDiag = await summarizeLiveStagesForDiag(client, task?.id, secrets)
          await stopChildProcess(serveChild)
          const priorDuplicates =
            existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
          return {
            status: 'FAILED',
            execution_mode: 'live_github_harness',
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: priorDuplicates,
            new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
            historical_duplicate_actions: priorDuplicates,
            evidence_refs: [
              ...(createdIssueUrl ? [createdIssueUrl] : []),
              ...(trackedPrUrl ? [trackedPrUrl] : []),
            ],
            failure_reason: redactSecrets(
              `工作流停靠或失败 (wf=${wf?.status}, task=${task?.status}): ${task?.last_error ?? wf?.last_error ?? 'unknown'}${stageDiag}`,
              secrets,
            ),
            tasks_count: 1,
          }
        }

        await new Promise((r) => setTimeout(r, 2_000))
      }

      const stageDiag = await summarizeLiveStagesForDiag(client, lastObservedTaskId, secrets)
      await stopChildProcess(serveChild)
      const priorDuplicates = existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
      return {
        status: 'FAILED',
        execution_mode: 'live_github_harness',
        duration_ms: Date.now() - startedAt,
        recovery_latency_ms: null,
        duplicate_actions: priorDuplicates,
        new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
        historical_duplicate_actions: priorDuplicates,
        evidence_refs: [
          ...(createdIssueUrl ? [createdIssueUrl] : []),
          ...(trackedPrUrl ? [trackedPrUrl] : []),
        ],
        failure_reason: redactSecrets(
          `隔离验收场景超时 (${context.remainingDurationMs}ms)${stageDiag}`,
          secrets,
        ),
        tasks_count: 1,
      }
    } finally {
      await client.end().catch(() => undefined)
    }
  } finally {
    if (serveChild !== undefined) {
      await stopChildProcess(serveChild).catch(() => undefined)
    }
    if (!mergedOk) {
      if (trackedPrNumber !== undefined && repoId !== '') {
        await provider
          .closePullRequest({
            repoId,
            remoteUrl: context.remoteUrl,
            prNumber: trackedPrNumber,
          })
          .catch(() => undefined)
      }
      if (trackedBranch !== undefined && repoId !== '') {
        await provider
          .deleteBranch({
            repoId,
            remoteUrl: context.remoteUrl,
            branch: trackedBranch,
          })
          .catch(() => undefined)
      }
      if (createdIssueNumber !== undefined) {
        await provider
          .closeIssue(context.remoteUrl, createdIssueNumber, 'not_planned')
          .catch(() => undefined)
      }
    }
    if (createdLabel !== undefined) {
      await deleteAndVerifyGitHubLabelRemoved(context.remoteUrl, token, createdLabel, context.env)
    }
    if (pgStop !== undefined) {
      await pgStop().catch(() => undefined)
    }
  }
}

export interface InstalledAcceptanceRemoteClient {
  readonly readEffectiveRepositoryRules?: GitHubProvider['readEffectiveRepositoryRules']
  getIssue(
    remoteUrl: string,
    issueNumber: number,
  ): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly state: 'open' | 'closed'
          readonly closedAt?: string | null | undefined
          readonly stateReason?: string | null | undefined
          readonly createdAt?: string | undefined
        }
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
  listLinkedPullRequests(
    remoteUrl: string,
    issueNumber: number,
  ): Promise<
    | {
        readonly ok: true
        readonly value: ReadonlyArray<{
          readonly number: number
          readonly url?: string | undefined
          readonly state?: string | undefined
        }>
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
  getPullRequest(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly number: number
  }): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly number: number
          readonly url: string
          readonly state: 'open' | 'closed'
          readonly merged: boolean
          readonly mergeSha: string | null
          readonly headSha: string | null
          readonly mergedAt?: string | null | undefined
        }
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
}

export interface InstalledScenarioExecutorDeps {
  readonly createRemoteClient?: (token: string) => InstalledAcceptanceRemoteClient
  readonly checkAuthorizationValid?: (
    context: AcceptanceScenarioExecutionContext,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
  readonly verifyIncompleteCrashEvidence?: (
    ledger: RunScenarioLedger,
    context: AcceptanceScenarioExecutionContext,
  ) => Promise<
    | { readonly ok: true; readonly outcome: ScenarioExecutionOutcome }
    | { readonly ok: false; readonly reason: string }
  >
  readonly runDeterministic?: (input: {
    readonly scenarioId: string
    readonly cliEntry: string
    readonly detEntry: string
    readonly context: AcceptanceScenarioExecutionContext
    readonly workRoot: string
    readonly token: string
    readonly secrets: readonly string[]
    readonly routePkgPath: string
  }) => Promise<ScenarioExecutionOutcome>
  readonly runLive?: (input: {
    readonly spec: CampaignScenarioSpec
    readonly context: AcceptanceScenarioExecutionContext
    readonly cliEntry: string
    readonly detEntry: string
    readonly workRoot: string
    readonly ledgerPath: string
    readonly existingLedger: RunScenarioLedger | null
    readonly candidateIdentity: LedgerCandidateIdentity
    readonly routePkgPath: string
    readonly token: string
    readonly secrets: readonly string[]
    readonly startedAt: number
  }) => Promise<ScenarioExecutionOutcome>
}

/** 无注入或只有计划的旧版回执既不能首次记绿，也不能由完成账本继承。 */
function validateReplayOutcome(
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
  outcome: ScenarioExecutionOutcome,
): ScenarioExecutionOutcome {
  const seed = context.faultSeed?.trim()
  if (
    spec.id !== 'required_checks_recovery' ||
    !seed ||
    outcome.status !== 'PASSED' ||
    verifyCheckFaultReplay(seed, outcome.check_fault_replay, outcome.evidence_refs)
  )
    return outcome
  return {
    ...outcome,
    status: 'FAILED',
    failure_reason: 'base-02 缺少一致的故障注入、消费与终态证据，拒绝继承 PASSED',
    cohort_sample_outcomes: [],
  }
}

/**
 * 构建使用正式安装目录 CLI 子进程的真实全矩阵场景执行器（#501 / #515 / #564）。
 */
export function createInstalledAcceptanceScenarioExecutor(
  deps: InstalledScenarioExecutorDeps = {},
): (
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
) => Promise<ScenarioExecutionOutcome> {
  return async (spec, requestedContext) => {
    let context = { ...requestedContext, env: { ...requestedContext.env } }
    const token = resolveToken(context.env)
    if (!token) {
      return {
        status: 'BLOCKED_MISSING_PREREQ',
        execution_mode: 'not_executed',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        new_run_writes: 0,
        historical_duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: '缺少 GitHub 写凭据',
      }
    }

    const cliEntry = join(resolve(context.installDir), 'dist', 'cli', 'index.js')
    const detEntry = join(
      resolve(context.installDir),
      'dist',
      'acceptance',
      'deterministic-scenarios.js',
    )
    if (!existsSync(cliEntry)) {
      return {
        status: 'BLOCKED_MISSING_PREREQ',
        execution_mode: 'not_executed',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        new_run_writes: 0,
        historical_duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: `安装目录缺少可执行入口: ${cliEntry}`,
      }
    }

    const secrets = gitAuthSecrets(token)
    const startedAt = Date.now()
    const workRoot = await mkdtemp(join(tmpdir(), 'keel-acc-run-'))
    const stateDir = context.stateDir ? resolve(context.stateDir) : workRoot
    mkdirSync(stateDir, { recursive: true })
    const ledgerPath = join(stateDir, `${context.runId}-${spec.id}.json`)
    const releaseLock = acquireLedgerLock(ledgerPath)
    if (releaseLock === null) {
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
      return {
        status: 'FAILED',
        execution_mode: context.expectedExecutionMode ?? 'not_executed',
        duration_ms: Date.now() - startedAt,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        new_run_writes: 0,
        historical_duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: `CONFLICT: 相同 runId (${context.runId}) 场景 ${spec.id} 正在并发执行，拒绝并发修改账本`,
      }
    }

    try {
      const routePkg = resolveRoutePackage(context, workRoot)
      if (!routePkg.ok) {
        return {
          status: 'BLOCKED_MISSING_PREREQ',
          execution_mode: 'not_executed',
          duration_ms: 0,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          new_run_writes: 0,
          historical_duplicate_actions: 0,
          evidence_refs: [],
          failure_reason: routePkg.reason,
        }
      }

      let routing: ReturnType<typeof freezeAcceptanceRouting>
      try {
        routing = freezeAcceptanceRouting(context.env, workRoot)
      } catch (error) {
        return {
          status: 'BLOCKED_MISSING_PREREQ',
          execution_mode: 'not_executed',
          duration_ms: Date.now() - startedAt,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          new_run_writes: 0,
          historical_duplicate_actions: 0,
          evidence_refs: [],
          failure_reason: redactSecrets(
            error instanceof Error ? error.message : String(error),
            secrets,
          ),
        }
      }
      context = { ...context, env: routing.env }
      let candidateIdentity = buildIdentity(spec, context, routePkg.digest, routing.digests)
      const ledgerRead = readLedgerStrict(ledgerPath)
      if (ledgerRead.status === 'corrupted') {
        return {
          status: 'FAILED',
          execution_mode: candidateIdentity.execution_mode,
          duration_ms: Date.now() - startedAt,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          new_run_writes: 0,
          historical_duplicate_actions: 0,
          evidence_refs: [ledgerPath],
          failure_reason: `账本损坏或写入中断 (${ledgerRead.error})，拒绝重复开单或盲目继承`,
        }
      }

      const existingLedger = ledgerRead.status === 'ok' ? ledgerRead.ledger : null
      const provider: InstalledAcceptanceRemoteClient =
        deps.createRemoteClient?.(token) ?? new GitHubProvider({ token })
      if (!DETERMINISTIC_SCENARIO_IDS.has(spec.id)) {
        const authorized = context.authorizedRepo?.toLowerCase()
        const boundRepo = canonicalSlugOf(context.remoteUrl)
        const observation =
          candidateIdentity.execution_mode === 'live_github_harness' &&
          authorized === boundRepo &&
          boundRepo === context.acceptanceRepo.toLowerCase()
            ? await provider.readEffectiveRepositoryRules?.(context.remoteUrl, context.targetBranch)
            : undefined
        if (!observation?.ok || !isRepositoryRulesDigest(observation.value.digest)) {
          const historicalDuplicates = Math.max(
            existingLedger?.write_accounting?.historical_duplicate_actions ?? 0,
            existingLedger?.completedOutcome?.duplicate_actions ?? 0,
          )
          return {
            status: 'BLOCKED_MISSING_PREREQ',
            execution_mode: 'not_executed',
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicates,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicates,
            tasks_count: 0,
            evidence_refs: existingLedger ? [ledgerPath] : [],
            failure_reason: '不能核验已授权验收仓库分支的有效规则；不启动实机或继承通过结果',
          }
        }
        candidateIdentity = {
          ...candidateIdentity,
          repository_rules_digest: observation.value.digest,
        }
      }

      const reconcileRemoteInFlight = async (ledger: RunScenarioLedger) => {
        const refs: string[] = [ledgerPath]
        const residuals: string[] = []
        let observedDuplicatePrs = 0
        let linkedPrsOk = true
        let linkedPrsError: string | null = null
        let remoteIssueState: 'open' | 'closed' | 'unknown' = 'unknown'
        let prMerged = false
        let prMergeSha: string | null = null
        let prHeadSha: string | null = null
        let prUrl: string | undefined = ledger.prUrl

        if (ledger.issueNumber !== undefined) {
          refs.push(ledger.issueUrl ?? `issue#${ledger.issueNumber}`)
          const remoteIssue = await provider.getIssue(context.remoteUrl, ledger.issueNumber)
          if (remoteIssue.ok) {
            remoteIssueState = remoteIssue.value.state
            if (remoteIssue.value.state === 'open') {
              residuals.push(`issue#${ledger.issueNumber}`)
            }
          }
          const linkedPrs = await provider.listLinkedPullRequests(
            context.remoteUrl,
            ledger.issueNumber,
          )
          if (!linkedPrs.ok) {
            linkedPrsOk = false
            linkedPrsError = linkedPrs.error.detail
          } else {
            observedDuplicatePrs = Math.max(0, linkedPrs.value.length - 1)
            for (const pr of linkedPrs.value) {
              refs.push(pr.url ?? `pr#${pr.number}`)
              if (pr.state === 'open') residuals.push(`pr#${pr.number}`)
            }
            if (
              ledger.prNumber !== undefined &&
              !linkedPrs.value.some((p) => p.number === ledger.prNumber)
            ) {
              linkedPrsOk = false
              linkedPrsError = `账本记录 PR #${ledger.prNumber} 未关联到原单`
            } else {
              const targetPrNum = ledger.prNumber ?? linkedPrs.value[0]?.number
              if (targetPrNum !== undefined) {
                const prState = await provider.getPullRequest({
                  repoId: ledger.runId,
                  remoteUrl: context.remoteUrl,
                  number: targetPrNum,
                })
                if (prState.ok) {
                  prMerged = prState.value.merged
                  prMergeSha = prState.value.mergeSha
                  prHeadSha = prState.value.headSha
                  prUrl = prState.value.url
                }
              }
            }
          }
        }
        return {
          refs: [...new Set(refs)],
          residuals: [...new Set(residuals)],
          observedDuplicatePrs,
          linkedPrsOk,
          linkedPrsError,
          remoteIssueState,
          prMerged,
          prMergeSha,
          prHeadSha,
          prUrl,
        }
      }

      if (existingLedger !== null) {
        const historicalDuplicatesBase = Math.max(
          existingLedger.write_accounting?.historical_duplicate_actions ?? 0,
          existingLedger.completedOutcome?.duplicate_actions ?? 0,
        )

        // 1. 缺身份的旧版账本：先对账在途外部动作，但绝不允许继承 PASSED
        if (existingLedger.identity === undefined) {
          const remote = await reconcileRemoteInFlight(existingLedger)
          const historicalDuplicates = Math.max(
            historicalDuplicatesBase,
            remote.observedDuplicatePrs,
          )
          const reason =
            '旧版账本缺少候选制品与清单身份绑定，已完成远端在途外部动作对账但拒绝继承旧结论'
          writeLedger(ledgerPath, {
            ...existingLedger,
            write_accounting: {
              issues_created:
                existingLedger.write_accounting?.issues_created ??
                (existingLedger.issueNumber !== undefined ? 1 : 0),
              new_writes_last_run: 0,
              historical_duplicate_actions: historicalDuplicates,
            },
            rejection_history: [
              ...(existingLedger.rejection_history ?? []),
              {
                rejected_at: new Date().toISOString(),
                reason,
                mismatched_fields: ['identity (legacy_v1_missing)'],
                attempted_identity: candidateIdentity,
              },
            ],
          })
          return {
            status: 'FAILED',
            execution_mode: candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicates,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicates,
            evidence_refs: remote.refs,
            ...(remote.residuals.length > 0 ? { residual_resources: remote.residuals } : {}),
            failure_reason: reason,
          }
        }

        // 2. 身份不一致：制品、清单、route 包、样本清单、仓、分支或执行模式任一变化均拒绝继承
        const mismatchedFields = diffLedgerCandidateIdentity(
          existingLedger.identity,
          candidateIdentity,
        )
        if (mismatchedFields.length > 0) {
          const reason = `账本候选身份不匹配，拒绝沿用旧结论: ${mismatchedFields.join('；')}`
          const rulesDiffer =
            existingLedger.identity.repository_rules_digest !==
            candidateIdentity.repository_rules_digest
          if (!rulesDiffer) {
            writeLedger(ledgerPath, {
              ...existingLedger,
              rejection_history: [
                ...(existingLedger.rejection_history ?? []),
                {
                  rejected_at: new Date().toISOString(),
                  reason,
                  mismatched_fields: mismatchedFields,
                  attempted_identity: candidateIdentity,
                },
              ],
            })
          }
          return {
            status: 'FAILED',
            execution_mode: rulesDiffer ? 'not_executed' : candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicatesBase,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicatesBase,
            ...(rulesDiffer ? { tasks_count: 0 } : {}),
            evidence_refs: [ledgerPath],
            failure_reason: reason,
          }
        }

        // 3. 授权复核（如仓库授权或策略已撤销，禁止沿用历史通过状态）
        if (
          context.authorizedRepo !== null &&
          context.authorizedRepo !== undefined &&
          context.authorizedRepo.toLowerCase() !== context.acceptanceRepo.toLowerCase()
        ) {
          return {
            status: 'FAILED',
            execution_mode: candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicatesBase,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicatesBase,
            evidence_refs: [ledgerPath],
            failure_reason: `仓库授权已变更或未授权 (${context.authorizedRepo} !== ${context.acceptanceRepo})，拒绝继承`,
          }
        }
        if (deps.checkAuthorizationValid !== undefined) {
          const authRes = await deps.checkAuthorizationValid(context)
          if (!authRes.ok) {
            return {
              status: 'FAILED',
              execution_mode: candidateIdentity.execution_mode,
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: historicalDuplicatesBase,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicatesBase,
              evidence_refs: [ledgerPath],
              failure_reason: `授权已撤销 (${authRes.reason})，拒绝继承旧结论`,
            }
          }
        }

        // 4. 同身份已完成账本：复核远端回执并保留历史缺陷/重复计数（绝不归零）
        if (existingLedger.completed === true && existingLedger.completedOutcome !== undefined) {
          if (existingLedger.completedOutcome.status !== 'PASSED') {
            return {
              ...existingLedger.completedOutcome,
              reused_completed_evidence: true,
              duration_ms: Date.now() - startedAt,
              duplicate_actions: historicalDuplicatesBase,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicatesBase,
            }
          }
          if (DETERMINISTIC_SCENARIO_IDS.has(spec.id)) {
            if ((existingLedger.completedOutcome.cohort_sample_outcomes?.length ?? 0) === 0) {
              return {
                status: 'FAILED',
                execution_mode: candidateIdentity.execution_mode,
                duration_ms: Date.now() - startedAt,
                recovery_latency_ms: null,
                duplicate_actions: historicalDuplicatesBase,
                new_run_writes: 0,
                historical_duplicate_actions: historicalDuplicatesBase,
                evidence_refs: [ledgerPath],
                failure_reason:
                  '已完成账本缺少有效样本证据 (cohort_sample_outcomes)，拒绝继承 PASSED',
              }
            }
            return validateReplayOutcome(spec, context, {
              ...existingLedger.completedOutcome,
              reused_completed_evidence: true,
              duration_ms: Date.now() - startedAt,
              duplicate_actions: historicalDuplicatesBase,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicatesBase,
            })
          }
          if (existingLedger.issueNumber !== undefined && existingLedger.prNumber !== undefined) {
            const remote = await reconcileRemoteInFlight(existingLedger)
            if (!remote.linkedPrsOk) {
              return {
                status: 'FAILED',
                execution_mode: candidateIdentity.execution_mode,
                duration_ms: Date.now() - startedAt,
                recovery_latency_ms: null,
                duplicate_actions: historicalDuplicatesBase,
                new_run_writes: 0,
                historical_duplicate_actions: historicalDuplicatesBase,
                evidence_refs: remote.refs,
                failure_reason: `[source:github_timeline] 关联 PR 查询失败，拒绝无证继承 PASSED: ${remote.linkedPrsError ?? 'unknown'}`,
              }
            }
            const historicalDuplicates = Math.max(
              historicalDuplicatesBase,
              remote.observedDuplicatePrs,
            )
            const shaMatches =
              (existingLedger.mergeSha === undefined ||
                remote.prMergeSha === existingLedger.mergeSha) &&
              (existingLedger.headSha === undefined || remote.prHeadSha === existingLedger.headSha)
            const updatedSamples = (
              existingLedger.completedOutcome.cohort_sample_outcomes ?? []
            ).map((s, idx) =>
              idx === 0 && remote.observedDuplicatePrs > s.duplicate_actions
                ? {
                    ...s,
                    duplicate_actions: Math.max(s.duplicate_actions, remote.observedDuplicatePrs),
                  }
                : s,
            )
            if (remote.observedDuplicatePrs > historicalDuplicatesBase) {
              writeLedger(ledgerPath, {
                ...existingLedger,
                completedOutcome: {
                  ...existingLedger.completedOutcome,
                  duplicate_actions: historicalDuplicates,
                  historical_duplicate_actions: historicalDuplicates,
                  cohort_sample_outcomes: updatedSamples,
                },
                write_accounting: {
                  issues_created: existingLedger.write_accounting?.issues_created ?? 1,
                  new_writes_last_run: 0,
                  historical_duplicate_actions: historicalDuplicates,
                },
              })
            }
            if (
              remote.prMerged &&
              remote.remoteIssueState === 'closed' &&
              shaMatches &&
              updatedSamples.length > 0
            ) {
              return {
                ...existingLedger.completedOutcome,
                reused_completed_evidence: true,
                cohort_sample_outcomes: updatedSamples,
                duration_ms: Date.now() - startedAt,
                duplicate_actions: historicalDuplicates,
                new_run_writes: 0,
                historical_duplicate_actions: historicalDuplicates,
              }
            }
            return {
              status: 'FAILED',
              execution_mode: candidateIdentity.execution_mode,
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: historicalDuplicates,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicates,
              evidence_refs: remote.refs,
              failure_reason: '远端回执或关联提交与账本不一致，拒绝继承 PASSED',
            }
          }
          return {
            status: 'FAILED',
            execution_mode: candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicatesBase,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicatesBase,
            evidence_refs: [ledgerPath],
            failure_reason:
              '已完成实机账本缺少 issueNumber 或 prNumber 身份映射，拒绝重新开单或继承 PASSED',
          }
        } else if (existingLedger.issueNumber !== undefined) {
          // 5. 崩溃续跑但发现远端迟到回执已合并关单：禁止仅凭远程状态跳过本地根验收/样本证明
          const remote = await reconcileRemoteInFlight(existingLedger)
          const historicalDuplicates = Math.max(
            historicalDuplicatesBase,
            remote.observedDuplicatePrs,
          )
          if (remote.prMerged && remote.remoteIssueState === 'closed') {
            if (deps.verifyIncompleteCrashEvidence !== undefined) {
              const verified = await deps.verifyIncompleteCrashEvidence(existingLedger, context)
              if (verified.ok) {
                const totalDuplicates = Math.max(
                  historicalDuplicates,
                  verified.outcome.duplicate_actions,
                )
                return {
                  ...verified.outcome,
                  reused_completed_evidence: true,
                  duration_ms: Date.now() - startedAt,
                  duplicate_actions: totalDuplicates,
                  new_run_writes: 0,
                  historical_duplicate_actions: totalDuplicates,
                }
              }
              return {
                status: 'FAILED',
                execution_mode: candidateIdentity.execution_mode,
                duration_ms: Date.now() - startedAt,
                recovery_latency_ms: null,
                duplicate_actions: historicalDuplicates,
                new_run_writes: 0,
                historical_duplicate_actions: historicalDuplicates,
                evidence_refs: remote.refs,
                failure_reason: verified.reason,
              }
            }
            return {
              status: 'FAILED',
              execution_mode: candidateIdentity.execution_mode,
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: historicalDuplicates,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicates,
              evidence_refs: remote.refs,
              failure_reason:
                '检测到崩溃期间远端 PR 已合并且原单已关闭（迟到回执），缺少完整本地根验收与样本证明，拒绝无证签收 PASSED',
            }
          }
        }
      }

      if (DETERMINISTIC_SCENARIO_IDS.has(spec.id)) {
        const history = existingLedger?.deterministic_attempts ?? []
        const attemptTime = new Date().toISOString()
        const historicalBefore = existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
        const ledger: RunScenarioLedger = {
          schema_version: '2.0',
          identity: candidateIdentity,
          runId: context.runId,
          scenarioId: spec.id,
          acceptanceRepo: context.acceptanceRepo,
          label: 'deterministic',
          completed: false,
          ...(existingLedger?.rejection_history === undefined
            ? {}
            : { rejection_history: existingLedger.rejection_history }),
          write_accounting: {
            issues_created: 0,
            new_writes_last_run: 0,
            historical_duplicate_actions: historicalBefore,
          },
        }
        // 启动前就记一条，进程中断会留下 STARTED，不能因稍后通过而消失。
        writeLedger(ledgerPath, {
          ...ledger,
          deterministic_attempts: [...history, { started_at: attemptTime, status: 'STARTED' }],
        })
        let detOutcome: ScenarioExecutionOutcome
        try {
          if (deps.runDeterministic === undefined && !existsSync(detEntry)) {
            detOutcome = {
              status: 'BLOCKED_MISSING_PREREQ',
              execution_mode: 'not_executed',
              duration_ms: 0,
              recovery_latency_ms: null,
              duplicate_actions: 0,
              evidence_refs: [],
              failure_reason: '安装目录缺少确定性回放模块',
            }
          } else {
            const detRunner = deps.runDeterministic ?? runDeterministicScenarioViaInstalledBundle
            detOutcome = validateReplayOutcome(
              spec,
              context,
              await detRunner({
                scenarioId: spec.id,
                cliEntry,
                detEntry,
                context,
                workRoot,
                token,
                secrets,
                routePkgPath: routePkg.path,
              }),
            )
          }
        } catch (error) {
          detOutcome = {
            status: 'FAILED',
            execution_mode: candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: [],
            failure_reason: redactSecrets(
              error instanceof Error ? error.message : String(error),
              secrets,
            ),
          }
        }
        const historicalDuplicates = Math.max(historicalBefore, detOutcome.duplicate_actions)
        const recordedOutcome: ScenarioExecutionOutcome = {
          ...detOutcome,
          ...(history.length ? { same_trial_retry: true } : {}),
          new_run_writes: detOutcome.new_run_writes ?? 0,
          historical_duplicate_actions: historicalDuplicates,
          duplicate_actions: historicalDuplicates,
        }
        writeLedger(ledgerPath, {
          ...ledger,
          deterministic_attempts: [
            ...history,
            { started_at: attemptTime, status: recordedOutcome.status },
          ],
          ...(recordedOutcome.status === 'PASSED'
            ? { completed: true, completedOutcome: recordedOutcome }
            : {}),
          write_accounting: {
            issues_created: 0,
            new_writes_last_run: 0,
            historical_duplicate_actions: historicalDuplicates,
          },
        })
        return recordedOutcome
      }

      const liveRunner = deps.runLive ?? runLiveGitHubScenario
      try {
        const outcome = await liveRunner({
          spec,
          context,
          cliEntry,
          detEntry,
          workRoot,
          ledgerPath,
          existingLedger,
          candidateIdentity,
          routePkgPath: routePkg.path,
          token,
          secrets,
          startedAt,
        })
        return existingLedger?.issueNumber === undefined
          ? outcome
          : { ...outcome, same_trial_retry: true }
      } catch (error) {
        const priorDuplicates = existingLedger?.write_accounting?.historical_duplicate_actions ?? 0
        const msg = error instanceof Error ? error.message : String(error)
        return {
          status: 'FAILED',
          execution_mode: 'live_github_harness',
          duration_ms: Date.now() - startedAt,
          recovery_latency_ms: null,
          duplicate_actions: priorDuplicates,
          new_run_writes: existingLedger?.issueNumber !== undefined ? 0 : 1,
          historical_duplicate_actions: priorDuplicates,
          evidence_refs: [],
          failure_reason: redactSecrets(`实机验收执行异常: ${msg}`, secrets),
          ...(existingLedger?.issueNumber === undefined ? {} : { same_trial_retry: true }),
          tasks_count: 1,
        }
      }
    } finally {
      releaseLock()
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
