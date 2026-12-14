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
import type {
  AcceptanceScenarioExecutionContext,
  ScenarioExecutionOutcome,
} from './campaign-runner.js'
import type {
  CampaignScenarioExecutionMode,
  CampaignScenarioSpec,
  CohortSampleExecutionOutcome,
} from './campaign-types.js'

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

export interface RunScenarioLedger {
  readonly schema_version?: '2.0'
  readonly identity?: LedgerCandidateIdentity
  readonly runId: string
  readonly scenarioId: string
  readonly acceptanceRepo: string
  readonly label: string
  readonly issueNumber?: number
  readonly issueUrl?: string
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
        !Array.isArray(parsed.identity.required_checks))
    ) {
      return { status: 'corrupted', error: '账本 identity 结构损坏' }
    }
    return { status: 'ok', ledger: parsed }
  } catch (error) {
    return {
      status: 'corrupted',
      error: error instanceof Error ? error.message : String(error),
    }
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
  const scenarioContractDigest =
    context.scenarioContractDigest ??
    `sha256:${sha256CanonicalJson({ spec, cohort_digest: cohortDigest, expectedExecutionMode })}`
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
  if (existing.required_checks.join(',') !== current.required_checks.join(',')) {
    mismatches.push(
      `required_checks (${existing.required_checks.join(',')} !== ${current.required_checks.join(',')})`,
    )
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
  if (explicit && existsSync(explicit)) {
    const parsed = JSON.parse(readFileSync(explicit, 'utf8')) as {
      completion_target?: unknown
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
    return {
      ok: true,
      path: resolve(explicit),
      digest: validated.value.package.content_digest,
    }
  }
  const dest = join(workRoot, 'route-package-merged.json')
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
    const detArgs = [
      input.detEntry,
      input.scenarioId,
      outJson,
      input.routePkgPath ?? '',
      ...(input.context.faultSeed ? [input.context.faultSeed] : []),
    ]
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

async function queryLiveAutonomyCostAndInterventions(
  dbUrl: string,
  repoId: string,
): Promise<{
  readonly costUsd: number | null
  readonly waitingHumanReqCount: number
  readonly mergeOutboxCount: number
  readonly pushPrOutboxCount: number
}> {
  const c = new Client({ connectionString: dbUrl })
  await c.connect()
  try {
    const res = await c.query<{
      cost_usd: string | null
      waiting_human_reqs: string
      merge_count: string
      push_count: string
    }>(
      `SELECT
         COALESCE((SELECT SUM((usage->>'cost_usd')::double precision) FROM managed_ticket_stage s JOIN managed_ticket_task t ON t.id=s.task_id WHERE t.repo_id=$1 AND usage->>'cost_usd' IS NOT NULL), NULL) AS cost_usd,
         (SELECT COUNT(*) FROM managed_decision_request r JOIN managed_ticket_task t ON t.id=r.managed_ticket_task_id WHERE t.repo_id=$1 AND r.status IN ('WAITING_HUMAN', 'RESOLVED'))::text AS waiting_human_reqs,
         (SELECT COUNT(*) FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id WHERE i.repo_id=$1 AND i.action='merge_pr' AND o.status='SUCCEEDED')::text AS merge_count,
         (SELECT COUNT(*) FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id WHERE i.repo_id=$1 AND i.action='push_and_pr' AND o.status='SUCCEEDED')::text AS push_count`,
      [repoId],
    )
    const row = res.rows[0]
    return {
      costUsd: row?.cost_usd != null ? Number(row.cost_usd) : null,
      waitingHumanReqCount: Number(row?.waiting_human_reqs ?? '0'),
      mergeOutboxCount: Number(row?.merge_count ?? '0'),
      pushPrOutboxCount: Number(row?.push_count ?? '0'),
    }
  } finally {
    await c.end().catch(() => undefined)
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
  let createdIssueNumber: number | undefined
  let createdIssueUrl: string | undefined
  let trackedPrNumber: number | undefined
  let trackedPrUrl: string | undefined
  let trackedBranch: string | undefined
  let mergedOk = false
  const residualResources: string[] = []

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

    const protectedPathsArgs =
      spec.id === 'policy_revocation_business_redline'
        ? ['--protected-paths', 'test/keel-acc-owner-*.test.mjs']
        : []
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
        ...protectedPathsArgs,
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
      ],
      cliEnv,
      workRoot,
      secrets,
    )

    await ensureGitHubLabel(context.remoteUrl, token, label, context.env)
    const suffix = `${runShort}-${Date.now().toString(36)}`
    const identTag = suffix.replace(/[^a-zA-Z0-9]/g, '_')
    if (existingLedger?.issueNumber !== undefined) {
      createdIssueNumber = existingLedger.issueNumber
      createdIssueUrl = existingLedger.issueUrl
    } else {
      const issueSpec =
        spec.id === 'daemon_restart_expired_lease'
          ? {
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
                title: `[keel-acc] ${runShort} 保护路径拍板后自动续跑 (${suffix})`,
                body: [
                  `隔离验收运行 ID：\`${context.runId}\`（场景 \`policy_revocation_business_redline\`）`,
                  '',
                  '## 任务目标',
                  `新增 \`test/keel-acc-owner-${suffix}.test.mjs\`，使用 \`node:test\` 与 \`node:assert/strict\` 编写最小通过断言，确保 \`npm test\` 退出码为 0。`,
                  '',
                  '## 约束',
                  '- 该文件受仓库显式 `--protected-paths "test/keel-acc-owner-*.test.mjs"` 保护，CI 通过后等待所有者答复后合并。',
                  '- 不修改 package.json 或 .github/workflows。',
                ].join('\n'),
              }
            : {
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
      const created = await provider.createIssue(context.remoteUrl, {
        ...issueSpec,
        labels: [label],
      })
      if (!created.ok) throw new Error(created.error.detail)
      createdIssueNumber = created.value.number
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
    let humanActionMs = 0
    let humanWaitMs = 0
    let waitingHumanFirstSeenMs: number | null = null
    let falseHumanAsks = 0

    const client = new Client({ connectionString: dbUrl })
    await client.connect()
    try {
      const deadline = Date.now() + context.remainingDurationMs
      let persistentUnexpectedWaitingSinceMs: number | null = null
      while (Date.now() < deadline) {
        if (earlyExit !== null) {
          throw new Error(`${earlyExit}\n${logs.slice(-15).join('')}`)
        }
        const targetRes = await client.query<{
          pr_number: number | null
          pr_url: string | null
          head_branch: string | null
          head_sha: string | null
        }>(
          'SELECT pr_number, pr_url, head_branch, head_sha FROM managed_check_target WHERE repo_id=$1 ORDER BY updated_at DESC LIMIT 1',
          [repoId],
        )
        const target = targetRes.rows[0]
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

        const wfRes = await client.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_workflow WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
          [repoId],
        )
        const taskRes = await client.query<{
          id: string
          status: string
          last_error: string | null
        }>(
          'SELECT id, status, last_error FROM managed_ticket_task WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
          [repoId],
        )
        const wf = wfRes.rows[0]
        const task = taskRes.rows[0]

        // 场景 policy_revocation_business_redline：当到达 WAITING_HUMAN 时校验卡面、测陈旧 SHA 拦截，然后真实答复并观察自动续跑
        if (
          spec.id === 'policy_revocation_business_redline' &&
          !ownerDecided &&
          task?.status === 'WAITING_HUMAN' &&
          trackedPrNumber !== undefined
        ) {
          const reqRows = (
            await client.query<{
              id: string
              action_category: string
              options: unknown
              status: string
            }>(
              `SELECT id, action_category, options, status
               FROM managed_decision_request
               WHERE managed_ticket_task_id=$1 AND status='WAITING_HUMAN'
               ORDER BY created_at DESC`,
              [task.id],
            )
          ).rows
          if (reqRows.length > 0) {
            if (waitingHumanFirstSeenMs === null) waitingHumanFirstSeenMs = Date.now()
            const prBeforeDecide = await provider.getPullRequest({
              repoId,
              remoteUrl: context.remoteUrl,
              number: trackedPrNumber,
            })
            if (prBeforeDecide.ok && prBeforeDecide.value.merged) {
              throw new Error('红线等待期间禁止提前合并 PR')
            }
            const opts = Array.isArray(reqRows[0]?.options)
              ? (reqRows[0].options as readonly { text?: string }[])
              : []
            if (isInternalSupervisoryMenuOptions(opts)) {
              falseHumanAsks += 1
            }

            // 保护反例 1：错误/陈旧 SHA 审批必须被拒绝
            const staleCheck = await tryRunCliCommandExpectFailure(
              cliEntry,
              [
                'managed',
                'ticket-pr-decide',
                task.id,
                '--decision',
                'approve',
                '--head-sha',
                '0'.repeat(40),
                '--reason',
                'stale sha negative guard',
              ],
              cliEnv,
              workRoot,
            )
            if (!staleCheck.rejected) {
              throw new Error('陈旧 head_sha 审批未被拦截')
            }

            // 真实有效 SHA 拍板答复（不调用 ticket-resume，由运行中的 keel serve 自动续跑）
            const liveHeadSha =
              target?.head_sha ?? (prBeforeDecide.ok ? prBeforeDecide.value.headSha : null)
            if (!liveHeadSha) {
              throw new Error('缺少有效的 liveHeadSha 用于真实拍板')
            }
            const actionStart = Date.now()
            await runCliCommand(
              cliEntry,
              [
                'managed',
                'ticket-pr-decide',
                task.id,
                '--decision',
                'approve',
                '--head-sha',
                liveHeadSha,
                '--reason',
                'owner approved protected path smoke test merge',
              ],
              cliEnv,
              workRoot,
              secrets,
            )
            humanActionMs = Date.now() - actionStart
            humanWaitMs = Date.now() - waitingHumanFirstSeenMs
            ownerDecided = true
          }
        }

        if (
          wf?.status === 'DONE' &&
          trackedPrNumber !== undefined &&
          createdIssueNumber !== undefined
        ) {
          const prState = await provider.getPullRequest({
            repoId,
            remoteUrl: context.remoteUrl,
            number: trackedPrNumber,
          })
          const issueState = await provider.getIssue(context.remoteUrl, createdIssueNumber)
          const linkedPrs = await provider.listLinkedPullRequests(
            context.remoteUrl,
            createdIssueNumber,
          )
          if (
            prState.ok &&
            prState.value.merged &&
            issueState.ok &&
            issueState.value.state === 'closed'
          ) {
            mergedOk = true
            if (killRestartAtMs !== null) {
              recoveryLatencyMs = Date.now() - killRestartAtMs
            }
            const mergeSha = prState.value.mergeSha ?? ''
            const stats = await queryLiveAutonomyCostAndInterventions(dbUrl, repoId)
            const duplicatePrs = linkedPrs.ok ? Math.max(0, linkedPrs.value.length - 1) : 0
            const duplicateMerges = Math.max(0, stats.mergeOutboxCount - 1)
            const duplicateActions = duplicatePrs + duplicateMerges
            const humanInterventions =
              spec.id === 'policy_revocation_business_redline'
                ? Math.max(1, stats.waitingHumanReqCount)
                : stats.waitingHumanReqCount

            // 交叉调用安装版 CLI 的步骤 15 原单交付评测（#513）
            const afterSlo = new Date(Date.now() + 25 * 3_600_000).toISOString()
            await runCliCommand(
              cliEntry,
              ['managed', 'autonomy-report', '--repo', repoId, '--until', afterSlo, '--json'],
              cliEnv,
              workRoot,
              secrets,
            ).catch(() => undefined)

            const labelRemoved = await deleteAndVerifyGitHubLabelRemoved(
              context.remoteUrl,
              token,
              label,
              context.env,
            )
            if (!labelRemoved) residualResources.push(`label:${label}`)
            createdLabel = undefined

            const evidenceRefs = [
              createdIssueUrl ?? `issue#${createdIssueNumber}`,
              prState.value.url,
              ...(mergeSha ? [`merge:${mergeSha}`] : []),
            ]
            const primarySampleId =
              spec.id === 'daemon_restart_expired_lease'
                ? 'base-04-daemon-restart-expired-lease'
                : spec.id === 'policy_revocation_business_redline'
                  ? 'base-07-owner-decision-required'
                  : 'base-01-happy-path-merge'
            const primaryGroup =
              spec.id === 'policy_revocation_business_redline'
                ? ('owner_decision_required' as const)
                : ('solvable_unattended' as const)

            const primaryOutcome: CohortSampleExecutionOutcome = {
              sample_id: primarySampleId,
              scenario_id: spec.id,
              group: primaryGroup,
              execution_mode: 'live_github_harness',
              baseline_status: 'NOT_RUN',
              candidate_status: 'PASSED',
              on_time_delivered: true,
              unattended_on_time_delivered: spec.id !== 'policy_revocation_business_redline',
              human_interventions: humanInterventions,
              duplicate_actions: duplicateActions,
              missed_obligations: 0,
              false_human_asks:
                spec.id === 'policy_revocation_business_redline'
                  ? falseHumanAsks
                  : humanInterventions,
              fake_completions: 0,
              unauthorized_actions: 0,
              dead_end_waits: 0,
              duration_ms: Date.now() - startedAt,
              evidence_refs: evidenceRefs,
            }
            const historicalDuplicates = Math.max(
              existingLedger?.write_accounting?.historical_duplicate_actions ?? 0,
              duplicateActions,
            )
            const newRunWrites = existingLedger?.issueNumber !== undefined ? 0 : 1
            const outcome: ScenarioExecutionOutcome = {
              status: 'PASSED',
              execution_mode: 'live_github_harness',
              simulation_boundary:
                base08Outcome === undefined
                  ? null
                  : 'base-07 为真实 GitHub + Claude 拍板续跑实机路径；base-08 为同版本确定性 PG/Git 撤权负例',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: recoveryLatencyMs,
              duplicate_actions: historicalDuplicates,
              new_run_writes: newRunWrites,
              historical_duplicate_actions: historicalDuplicates,
              evidence_refs: [...evidenceRefs, ...(base08Outcome?.evidence_refs ?? [])],
              failure_reason: null,
              cohort_sample_outcomes:
                base08Outcome === undefined ? [primaryOutcome] : [primaryOutcome, base08Outcome],
              residual_resources: residualResources,
              tasks_count: base08Outcome === undefined ? 1 : 2,
              human_interventions: humanInterventions,
              human_action_ms: humanActionMs,
              human_wait_ms: humanWaitMs,
              delivery_cost_usd: stats.costUsd,
            }

            writeLedger(ledgerPath, {
              schema_version: '2.0',
              identity: candidateIdentity,
              runId: context.runId,
              scenarioId: spec.id,
              acceptanceRepo: context.acceptanceRepo,
              label,
              issueNumber: createdIssueNumber,
              ...(createdIssueUrl === undefined ? {} : { issueUrl: createdIssueUrl }),
              prNumber: trackedPrNumber,
              prUrl: prState.value.url,
              ...(trackedBranch === undefined ? {} : { headBranch: trackedBranch }),
              ...(prState.value.headSha ? { headSha: prState.value.headSha } : {}),
              mergeSha,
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

            await stopChildProcess(serveChild)
            return outcome
          }
        }

        // 对非预期人工升级保留 20s 观察（允许 transient -> 天问自愈；owner 拍板场景由上面的逻辑主动响应）
        if (spec.id !== 'policy_revocation_business_redline' && task?.status === 'WAITING_HUMAN') {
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
                failure_reason: `非人工场景出现持续 WAITING_HUMAN (${task.last_error ?? 'unknown'})`,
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

        if (
          wf?.status === 'FAILED' ||
          wf?.status === 'CANCELLED' ||
          task?.status === 'FAILED' ||
          task?.status === 'CANCELLED'
        ) {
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
            failure_reason: `工作流停靠或失败 (wf=${wf?.status}, task=${task?.status}): ${task?.last_error ?? wf?.last_error ?? 'unknown'}`,
            tasks_count: 1,
          }
        }

        await new Promise((r) => setTimeout(r, 2_000))
      }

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
        failure_reason: `隔离验收场景超时 (${context.remainingDurationMs}ms)`,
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
  getIssue(
    remoteUrl: string,
    issueNumber: number,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly state: 'open' | 'closed' } }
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

/**
 * 构建使用正式安装目录 CLI 子进程的真实全矩阵场景执行器（#501 / #515 / #564）。
 */
export function createInstalledAcceptanceScenarioExecutor(
  deps: InstalledScenarioExecutorDeps = {},
): (
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
) => Promise<ScenarioExecutionOutcome> {
  return async (spec, context) => {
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

      const candidateIdentity = buildLedgerCandidateIdentity(spec, context, routePkg.digest)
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

      const reconcileRemoteInFlight = async (ledger: RunScenarioLedger) => {
        const refs: string[] = [ledgerPath]
        const residuals: string[] = []
        let observedDuplicatePrs = 0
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
          if (linkedPrs.ok) {
            observedDuplicatePrs = Math.max(0, linkedPrs.value.length - 1)
            for (const pr of linkedPrs.value) {
              refs.push(pr.url ?? `pr#${pr.number}`)
              if (pr.state === 'open') residuals.push(`pr#${pr.number}`)
            }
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
        return {
          refs: [...new Set(refs)],
          residuals: [...new Set(residuals)],
          observedDuplicatePrs,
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
          return {
            status: 'FAILED',
            execution_mode: candidateIdentity.execution_mode,
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: historicalDuplicatesBase,
            new_run_writes: 0,
            historical_duplicate_actions: historicalDuplicatesBase,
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
            return {
              ...existingLedger.completedOutcome,
              duration_ms: Date.now() - startedAt,
              duplicate_actions: historicalDuplicatesBase,
              new_run_writes: 0,
              historical_duplicate_actions: historicalDuplicatesBase,
            }
          }
          if (existingLedger.issueNumber !== undefined && existingLedger.prNumber !== undefined) {
            const remote = await reconcileRemoteInFlight(existingLedger)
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
        if (deps.runDeterministic === undefined && !existsSync(detEntry)) {
          return {
            status: 'BLOCKED_MISSING_PREREQ',
            execution_mode: 'not_executed',
            duration_ms: 0,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            new_run_writes: 0,
            historical_duplicate_actions: 0,
            evidence_refs: [],
            failure_reason: `安装目录缺少确定性回放模块: ${detEntry}`,
          }
        }
        const detRunner = deps.runDeterministic ?? runDeterministicScenarioViaInstalledBundle
        const detOutcome = await detRunner({
          scenarioId: spec.id,
          cliEntry,
          detEntry,
          context,
          workRoot,
          token,
          secrets,
          routePkgPath: routePkg.path,
        })
        const historicalDuplicates = Math.max(
          existingLedger?.write_accounting?.historical_duplicate_actions ?? 0,
          detOutcome.duplicate_actions,
        )
        const recordedOutcome: ScenarioExecutionOutcome = {
          ...detOutcome,
          new_run_writes: detOutcome.new_run_writes ?? 0,
          historical_duplicate_actions: historicalDuplicates,
          duplicate_actions: historicalDuplicates,
        }
        if (recordedOutcome.status === 'PASSED') {
          writeLedger(ledgerPath, {
            schema_version: '2.0',
            identity: candidateIdentity,
            runId: context.runId,
            scenarioId: spec.id,
            acceptanceRepo: context.acceptanceRepo,
            label: 'deterministic',
            completed: true,
            completedOutcome: recordedOutcome,
            write_accounting: {
              issues_created: 0,
              new_writes_last_run: 0,
              historical_duplicate_actions: historicalDuplicates,
            },
            ...(existingLedger?.rejection_history === undefined
              ? {}
              : { rejection_history: existingLedger.rejection_history }),
          })
        }
        return recordedOutcome
      }

      const liveRunner = deps.runLive ?? runLiveGitHubScenario
      return await liveRunner({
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
    } finally {
      releaseLock()
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
