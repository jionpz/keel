/**
 * 独立、受限、可审计的预授权运行时升级执行器（#388）。
 *
 * 边界保障：
 * - 天问（Execution Plane）绝不执行 shell、修改数据库或自批升级；仅由 Control Plane
 *   在所有者预授权策略、不可变清单、`mergeSha` 溯源与可回滚迁移预检全部通过后调度本执行器；
 * - 独立获取 PostgreSQL `keel-upgrade` 会话级 advisory lock，与常驻服务互斥升级；
 * - 有界排空 -> 原子切换 -> 仅增量迁移 -> 实载 digest/commit 与原故障探针校验 -> 失败自动回滚并隔离坏目标。
 */

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Result } from '../../contracts/errors.js'
import { asRole, verifyConfiguredKeelDatabase } from '../../fact/db.js'
import { runControlledMigrations } from '../../fact/db-migrate.js'
import {
  acquireResidentLock,
  RESIDENT_LOCK_CLASS_ID,
  RESIDENT_LOCK_OBJ_IDS,
  type ResidentLock,
} from '../../fact/resident-lock.js'
import type { ReleaseManifest } from '../../generated/managed.js'
import { redactError, redactSecretsInText } from '../../shared/redact.js'
import {
  analyzeMigrationFiles,
  sha256FileHex,
  validateReleaseManifest,
  verifyInstalledReleaseManifest,
} from '../../shared/release-manifest.js'
import { readRuntimeIdentity } from '../../shared/runtime-version.js'
import {
  evaluateUpgradeAuthorization,
  type ParsedRuntimeUpgradePolicy,
  parseRuntimeUpgradePolicyJson,
} from './runtime-upgrade-policy.js'
import {
  claimUpgradeExecutionLease,
  enqueueRuntimeUpgradeInTx,
  getIncidentUpgradeAttemptSummary,
  getRuntimeUpgradeById,
  isUpgradeTargetQuarantined,
  listUncertainOrPendingUpgrades,
  type RuntimeUpgradeRow,
  transitionRuntimeUpgradeState,
} from './runtime-upgrade-store.js'
import type {
  SystemicUpgradeChannel,
  SystemicUpgradeOutcome,
  SystemicUpgradeRequest,
} from './systemic-healing-policy.js'

const execFileAsync = promisify(execFile)

export interface CandidateReleaseArtifact {
  readonly manifest: ReleaseManifest
  readonly archivePath: string
  readonly archiveSha256: string
}

export interface UpgradeServiceLaunchProfile {
  readonly cwd: string
  readonly args: readonly string[]
  readonly ticket_workers: number
  readonly with_ingress: boolean
  readonly managed_by: 'systemd' | 'cli'
  readonly host: string
}

export interface ActiveDrainState {
  readonly pid: number | null
  readonly serviceLockHeld: boolean
  readonly lockHolderPids?: readonly number[]
  readonly lockBackendPid?: number | null
  readonly instanceId?: string | null
  readonly host?: string | null
  readonly launchProfile?: UpgradeServiceLaunchProfile | null
  readonly activeTickets: number
  readonly activeWorkflows: number
  readonly executingOutbox: number
}

export interface RuntimeHealthProbeResult {
  readonly healthy: boolean
  readonly loadedDigest: string | null
  readonly loadedCommit: string | null
  readonly loadedVersion: string | null
  readonly instanceId?: string | null
  readonly pid?: number | null
  readonly lockBackendPid?: number | null
  readonly startedAt?: string | null
  readonly detail?: string
}

export interface RuntimeUpgradeExecutorDeps {
  readonly policyFilePath?: string
  readonly installRoot?: string
  readonly serviceManager?: 'systemd' | 'cli'
  readonly systemdExec?: (args: readonly string[]) => Promise<string | void>
  readonly readPolicy?: () => Promise<Result<ParsedRuntimeUpgradePolicy> | null>
  readonly findCandidate?: (input: {
    readonly component: 'keel' | 'jstack' | 'jspace'
    readonly fixMergeSha: string
    readonly expectedTargetAuthority: string
    readonly policy: ParsedRuntimeUpgradePolicy['policy']
  }) => Promise<CandidateReleaseArtifact | null>
  readonly inspectCurrentRollbackSnapshot?: (installRoot: string) => Promise<{
    readonly previousTarget: string | null
    readonly previousVersion: string | null
    readonly previousCommit: string | null
    readonly previousDigest: string | null
  }>
  readonly checkActiveDrainState?: () => Promise<ActiveDrainState>
  readonly signalServiceDrain?: (input: {
    readonly pid: number | null
    readonly reason: string
  }) => Promise<void>
  readonly stopService?: (input: {
    readonly pid: number | null
    readonly expectedInstanceId?: string | null
    readonly installRoot: string
    readonly reason: string
  }) => Promise<{ readonly stopped: boolean; readonly detail: string }>
  readonly installArtifact?: (input: {
    readonly archivePath: string
    readonly manifest: ReleaseManifest
    readonly installRoot: string
    readonly targetDir: string
    readonly currentSymlink: string
  }) => Promise<void>
  readonly runMigrations?: (input: { readonly installDir: string }) => Promise<void>
  readonly startService?: (input: {
    readonly installDir: string
    readonly launchProfile?: UpgradeServiceLaunchProfile | null
  }) => Promise<{ readonly pid?: number }>
  readonly probeHealth?: (input: {
    readonly expectedDigest: string
    readonly expectedCommit: string
    readonly excludedInstanceIds?: readonly string[]
    readonly expectedPid?: number | null
    readonly probeMode?: 'upgrade' | 'rollback'
  }) => Promise<RuntimeHealthProbeResult>
  readonly runFaultProbe?: (input: {
    readonly upgrade: RuntimeUpgradeRow
    readonly loadedDigest: string
    readonly loadedCommit: string
  }) => Promise<{ readonly passed: boolean; readonly summary: string }>
  readonly restoreRollback?: (input: {
    readonly installRoot: string
    readonly currentSymlink: string
    readonly previousTarget: string
    readonly previousVersion: string | null
    readonly previousCommit: string | null
    readonly previousDigest: string | null
  }) => Promise<{ readonly restored: boolean; readonly detail: string }>
  readonly acquireLock?: () => Promise<ResidentLock | null>
  readonly drainPollIntervalMs?: number
  readonly healthPollIntervalMs?: number
  readonly now?: () => string
}

/** 每次调用从磁盘重读并校验 C1 预授权升级策略，确保策略撤销实时生效。 */
export function loadRuntimeUpgradePolicyFromFile(
  filePath: string | undefined,
): Result<ParsedRuntimeUpgradePolicy> | null {
  if (filePath === undefined || filePath.trim() === '') return null
  const resolved = resolve(filePath.trim())
  if (!existsSync(resolved)) return null
  const raw = readFileSync(resolved, 'utf8')
  return parseRuntimeUpgradePolicyJson(raw)
}

function defaultFindCandidate(input: {
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly fixMergeSha: string
  readonly policy: ParsedRuntimeUpgradePolicy['policy']
}): CandidateReleaseArtifact | null {
  const dirs: string[] = []
  for (const src of input.policy.trusted_release_sources) {
    if (src.component === input.component && Array.isArray(src.local_release_dirs)) {
      dirs.push(...src.local_release_dirs)
    }
  }
  const sha = input.fixMergeSha.toLowerCase()
  const candidates: CandidateReleaseArtifact[] = []
  for (const dir of dirs) {
    const absDir = resolve(dir)
    if (!existsSync(absDir)) continue
    const files = readdirSync(absDir)
      .filter((f) => f.endsWith('.manifest.json'))
      .sort()
    for (const file of files) {
      try {
        const parsed = validateReleaseManifest(JSON.parse(readFileSync(join(absDir, file), 'utf8')))
        if (!parsed.ok) continue
        const manifest = parsed.value
        const containsFix =
          manifest.source_commit.toLowerCase() === sha ||
          manifest.included_merge_shas.some((s) => s.toLowerCase() === sha)
        if (!containsFix || manifest.archive === undefined) continue
        const archivePath = join(absDir, manifest.archive.filename)
        if (!existsSync(archivePath)) continue
        const actualSha = sha256FileHex(archivePath)
        if (actualSha !== manifest.archive.sha256.toLowerCase()) continue
        candidates.push({ manifest, archivePath, archiveSha256: actualSha })
      } catch {
        // 忽略损坏的候选清单，等待更严格的预检或其它有效候选
      }
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.manifest.built_at.localeCompare(a.manifest.built_at))
  return candidates[0] ?? null
}

function defaultInspectRollbackSnapshot(installRoot: string): {
  readonly previousTarget: string | null
  readonly previousVersion: string | null
  readonly previousCommit: string | null
  readonly previousDigest: string | null
} {
  const currentLink = join(installRoot, 'current')
  let previousTarget: string | null = null
  if (existsSync(currentLink)) {
    try {
      const stat = lstatSync(currentLink)
      if (stat.isSymbolicLink()) {
        const raw = readlinkSync(currentLink)
        previousTarget = resolve(dirname(currentLink), raw)
      } else {
        previousTarget = resolve(currentLink)
      }
    } catch {
      previousTarget = null
    }
  }
  const identityRoot = previousTarget ?? installRoot
  const id = readRuntimeIdentity({ rootDir: identityRoot, bypassCache: true })
  return {
    previousTarget,
    previousVersion: id.version,
    previousCommit: id.sourceCommit,
    previousDigest: id.runtimeDigest,
  }
}

const SERVICE_LOCK_HOLDER_PIDS_SQL = `ARRAY(
  SELECT pid FROM pg_locks
  WHERE locktype='advisory'
    AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND classid=$1::oid AND objid=$2::oid AND objsubid=2
    AND mode='ExclusiveLock' AND granted
)`
const SERVICE_LOCK_KEY = [RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS['keel-service']]

function parseLaunchProfile(raw: unknown): UpgradeServiceLaunchProfile | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.cwd !== 'string' || !Array.isArray(obj.args)) return null
  const args = obj.args.filter((item): item is string => typeof item === 'string')
  const managedBy = obj.managed_by === 'systemd' ? 'systemd' : 'cli'
  const ticketWorkers =
    typeof obj.ticket_workers === 'number' && Number.isInteger(obj.ticket_workers)
      ? obj.ticket_workers
      : 1
  const withIngress = typeof obj.with_ingress === 'boolean' ? obj.with_ingress : true
  const host = typeof obj.host === 'string' && obj.host.length > 0 ? obj.host : hostname()
  return {
    cwd: obj.cwd,
    args,
    ticket_workers: ticketWorkers,
    with_ingress: withIngress,
    managed_by: managedBy,
    host,
  }
}

function isLocalPidAlive(pid: number | null | undefined): boolean {
  if (pid === null || pid === undefined || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string })?.code === 'EPERM'
  }
}

function resolveServiceManagerMode(
  deps: RuntimeUpgradeExecutorDeps,
  launchProfile: UpgradeServiceLaunchProfile | null,
): 'systemd' | 'cli' {
  if (deps.serviceManager !== undefined) return deps.serviceManager
  if (process.env.KEEL_SERVICE_MANAGER === 'systemd') return 'systemd'
  if (process.env.KEEL_SERVICE_MANAGER === 'cli') return 'cli'
  if (launchProfile !== null) return launchProfile.managed_by
  return 'cli'
}

async function runSystemctl(
  args: readonly string[],
  deps: RuntimeUpgradeExecutorDeps,
  timeout?: number,
): Promise<string> {
  const scopePrefix = process.env.KEEL_SYSTEMD_SCOPE === 'user' ? ['--user'] : []
  const fullArgs = [...scopePrefix, ...args]
  if (deps.systemdExec !== undefined) return (await deps.systemdExec(fullArgs))?.trim() ?? ''
  const { stdout } = await execFileAsync('systemctl', fullArgs, { timeout })
  return stdout.trim()
}

function systemdServeUnit(): string {
  const unit = process.env.KEEL_SYSTEMD_SERVE_UNIT?.trim()
  return unit !== undefined && unit !== '' ? unit : 'keel-serve.service'
}

async function defaultCheckActiveDrainState(): Promise<ActiveDrainState> {
  return asRole('keel_control', async (c) => {
    const health = await c.query<{
      status: string
      instance_id: string | null
      pid: number | null
      checkpoint: Record<string, unknown> | null
    }>(
      `SELECT status, instance_id, pid, checkpoint FROM worker_health WHERE name='service' LIMIT 1`,
    )
    const row = health.rows[0]
    const cp = row?.checkpoint ?? null
    const pidRaw = row?.pid ?? cp?.pid
    const pid = typeof pidRaw === 'number' && Number.isFinite(pidRaw) ? pidRaw : null
    const lockBackendRaw = cp?.lock_backend_pid
    const lockBackendPid =
      typeof lockBackendRaw === 'number' && Number.isInteger(lockBackendRaw) ? lockBackendRaw : null
    const launchProfile = parseLaunchProfile(cp?.launch_profile)

    const lockRes = await c.query<{ lock_holder_pids: number[] }>(
      `SELECT ${SERVICE_LOCK_HOLDER_PIDS_SQL} AS lock_holder_pids`,
      SERVICE_LOCK_KEY,
    )
    const lockHolderPids = (lockRes.rows[0]?.lock_holder_pids ?? []).filter((n) =>
      Number.isInteger(n),
    )
    const ticketRes = await c.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM managed_ticket_task WHERE lease_token IS NOT NULL`,
    )
    const wfRes = await c.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM managed_workflow WHERE lease_token IS NOT NULL`,
    )
    const outboxRes = await c.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM managed_action_outbox WHERE status='EXECUTING'`,
    )
    return {
      pid,
      serviceLockHeld: lockHolderPids.length > 0,
      lockHolderPids,
      lockBackendPid,
      instanceId: row?.instance_id ?? null,
      host: launchProfile?.host ?? null,
      launchProfile,
      activeTickets: Number(ticketRes.rows[0]?.cnt ?? '0'),
      activeWorkflows: Number(wfRes.rows[0]?.cnt ?? '0'),
      executingOutbox: Number(outboxRes.rows[0]?.cnt ?? '0'),
    }
  })
}

async function defaultProbeHealth(input: {
  readonly expectedDigest: string
  readonly expectedCommit: string
  readonly excludedInstanceIds?: readonly string[]
  readonly expectedPid?: number | null
  readonly probeMode?: 'upgrade' | 'rollback'
}): Promise<RuntimeHealthProbeResult> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{
      status: string
      instance_id: string | null
      pid: number | null
      started_at: string | null
      checkpoint: Record<string, unknown> | null
      recent_heartbeat: boolean
      valid_started_at: boolean
      lock_holder_pids: number[]
    }>(
      `SELECT status, instance_id, pid, started_at, checkpoint,
         last_seen_at BETWEEN statement_timestamp() - interval '30 seconds'
           AND statement_timestamp() + interval '5 seconds' AS recent_heartbeat,
         (started_at IS NULL OR started_at <= statement_timestamp() + interval '5 seconds') AS valid_started_at,
         ${SERVICE_LOCK_HOLDER_PIDS_SQL} AS lock_holder_pids
       FROM worker_health WHERE name='service' LIMIT 1`,
      SERVICE_LOCK_KEY,
    )
    const row = res.rows[0]
    if (row === undefined) {
      return {
        healthy: false,
        loadedDigest: null,
        loadedCommit: null,
        loadedVersion: null,
        instanceId: null,
        pid: null,
        lockBackendPid: null,
        startedAt: null,
        detail: 'worker_health 中缺少 service 记录',
      }
    }
    const cp = row.checkpoint ?? {}
    const rt =
      cp.runtime !== null && typeof cp.runtime === 'object'
        ? (cp.runtime as Record<string, unknown>)
        : {}
    const draining = cp.draining === true
    const loadedDigest = typeof rt.runtime_digest === 'string' ? rt.runtime_digest : null
    const loadedCommit = typeof rt.source_commit === 'string' ? rt.source_commit : null
    const loadedVersion = typeof rt.version === 'string' ? rt.version : null
    const manifestStatus = typeof rt.manifest_status === 'string' ? rt.manifest_status : null
    const lockHolderPids = (row.lock_holder_pids ?? []).filter((n) => Number.isInteger(n))
    const serviceLockHeld = lockHolderPids.length === 1
    const lockHolderPid = serviceLockHeld ? (lockHolderPids[0] ?? null) : null
    const lockBackendPid =
      typeof cp.lock_backend_pid === 'number' && Number.isInteger(cp.lock_backend_pid)
        ? cp.lock_backend_pid
        : null
    const excluded = new Set((input.excludedInstanceIds ?? []).filter((id) => id.length > 0))
    const instanceIdentityOk =
      typeof row.instance_id === 'string' &&
      row.instance_id.length > 0 &&
      !excluded.has(row.instance_id)
    const backendBindingOk =
      lockBackendPid !== null ? lockBackendPid === lockHolderPid : input.probeMode === 'rollback'
    const expectedPidOk =
      input.expectedPid === undefined || input.expectedPid === null || row.pid === input.expectedPid
    const launchProfile = parseLaunchProfile(cp.launch_profile)
    const isLocalHost = launchProfile === null || launchProfile.host === hostname()
    const pidAliveOk = !isLocalHost || isLocalPidAlive(row.pid)
    const healthy =
      row.status === 'RUNNING' &&
      !draining &&
      row.recent_heartbeat &&
      row.valid_started_at &&
      serviceLockHeld &&
      instanceIdentityOk &&
      backendBindingOk &&
      expectedPidOk &&
      pidAliveOk &&
      manifestStatus === 'verified' &&
      loadedDigest !== null &&
      loadedCommit !== null
    return {
      healthy,
      loadedDigest,
      loadedCommit,
      loadedVersion,
      instanceId: row.instance_id,
      pid: row.pid,
      lockBackendPid,
      startedAt: row.started_at,
      detail: `status=${row.status} draining=${draining} manifest=${manifestStatus ?? 'missing'} recent_heartbeat=${row.recent_heartbeat} valid_started_at=${row.valid_started_at} lock_holders=${lockHolderPids.length} instance_ok=${instanceIdentityOk} backend_ok=${backendBindingOk} expected_pid_ok=${expectedPidOk} pid_alive=${pidAliveOk}`,
    }
  })
}

async function defaultInstallArtifact(input: {
  readonly archivePath: string
  readonly manifest: ReleaseManifest
  readonly installRoot: string
  readonly targetDir: string
  readonly currentSymlink: string
}): Promise<void> {
  mkdirSync(join(input.installRoot, 'releases'), { recursive: true })
  const stageParent = mkdtempSync(join(input.installRoot, 'releases', '.stage-'))
  try {
    await execFileAsync('tar', ['-xzf', input.archivePath, '-C', stageParent])
    const extractedDir = join(stageParent, 'keel')
    const verified = verifyInstalledReleaseManifest(extractedDir, input.manifest)
    if (verified.status !== 'verified') {
      throw new Error(
        `解压载荷校验失败: ${verified.status === 'missing' ? '缺少 RELEASE_MANIFEST.json' : verified.reason}`,
      )
    }
    if (existsSync(input.targetDir)) {
      const existingCheck = verifyInstalledReleaseManifest(input.targetDir, input.manifest)
      if (existingCheck.status !== 'verified') {
        throw new Error(`拒绝覆盖同版本目录 ${input.targetDir}（既有 digest 不一致）`)
      }
    } else {
      renameSync(extractedDir, input.targetDir)
    }
    const tempLink = `${input.currentSymlink}.next-${randomUUID().slice(0, 8)}`
    symlinkSync(input.targetDir, tempLink)
    renameSync(tempLink, input.currentSymlink)
  } finally {
    rmSync(stageParent, { recursive: true, force: true })
  }
}

async function defaultRunMigrations(input: { readonly installDir: string }): Promise<void> {
  const activeIdentity = await verifyConfiguredKeelDatabase()
  await runControlledMigrations({
    cwd: input.installDir,
    args: ['up'],
    expectedFingerprint: activeIdentity.fingerprint,
  })
}

async function defaultStartService(
  input: {
    readonly installDir: string
    readonly launchProfile?: UpgradeServiceLaunchProfile | null
  },
  deps: RuntimeUpgradeExecutorDeps,
): Promise<{ readonly pid?: number }> {
  const manager = resolveServiceManagerMode(deps, input.launchProfile ?? null)
  if (manager === 'systemd') {
    await runSystemctl(['start', systemdServeUnit()], deps)
    return {}
  }
  const entry = join(input.installDir, 'dist', 'cli', 'index.js')
  const savedArgs = input.launchProfile?.args ?? []
  const cwd =
    input.launchProfile?.cwd !== undefined && existsSync(input.launchProfile.cwd)
      ? input.launchProfile.cwd
      : input.installDir
  const child = spawn(process.execPath, [entry, 'serve', ...savedArgs], {
    cwd,
    env: process.env,
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  return child.pid === undefined ? {} : { pid: child.pid }
}

async function stopActiveServiceAndWaitLockRelease(input: {
  readonly deps: RuntimeUpgradeExecutorDeps
  readonly launchProfile: UpgradeServiceLaunchProfile | null
  readonly spawnedPid?: number | null
  readonly expectedInstanceId?: string | null
  readonly installRoot: string
  readonly drainPollMs: number
  readonly stopTimeoutMs: number
  readonly reason: string
}): Promise<{ readonly stopped: boolean; readonly detail: string }> {
  const drainStateFn = input.deps.checkActiveDrainState ?? defaultCheckActiveDrainState
  const initial = await drainStateFn()
  if (!initial.serviceLockHeld && !isLocalPidAlive(input.spawnedPid)) {
    return { stopped: true, detail: '无活跃持锁服务' }
  }

  if (input.deps.stopService !== undefined) {
    const custom = await input.deps.stopService({
      pid: input.spawnedPid ?? initial.pid,
      expectedInstanceId: input.expectedInstanceId ?? initial.instanceId ?? null,
      installRoot: input.installRoot,
      reason: input.reason,
    })
    if (!custom.stopped) return custom
  } else {
    const manager = resolveServiceManagerMode(input.deps, input.launchProfile)
    if (manager === 'systemd') {
      await runSystemctl(['stop', systemdServeUnit()], input.deps).catch(() => undefined)
    } else {
      let targetPid: number | null = null
      if (isLocalPidAlive(input.spawnedPid)) {
        targetPid = input.spawnedPid ?? null
      } else if (
        initial.pid !== null &&
        initial.pid > 0 &&
        (initial.host === null || initial.host === hostname()) &&
        initial.lockBackendPid !== null &&
        initial.lockBackendPid !== undefined &&
        (initial.lockHolderPids ?? []).includes(initial.lockBackendPid) &&
        (input.expectedInstanceId == null || initial.instanceId === input.expectedInstanceId) &&
        isLocalPidAlive(initial.pid)
      ) {
        targetPid = initial.pid
      }
      if (targetPid !== null) {
        try {
          process.kill(targetPid, 'SIGTERM')
        } catch {
          // 忽略已退出进程
        }
        const termDeadline = Date.now() + Math.floor(input.stopTimeoutMs * 0.7)
        while (Date.now() <= termDeadline) {
          const cur = await drainStateFn()
          if (!cur.serviceLockHeld && !isLocalPidAlive(targetPid)) {
            return { stopped: true, detail: `已优雅停止存活服务 pid=${targetPid} 并释放锁` }
          }
          await sleepMs(input.drainPollMs)
        }
        if (isLocalPidAlive(targetPid)) {
          try {
            process.kill(targetPid, 'SIGKILL')
          } catch {
            // 忽略已退出进程
          }
        }
      } else if (initial.serviceLockHeld) {
        return {
          stopped: false,
          detail: '检测到 keel-service 锁被未绑定本机实例或外部主机持有，拒绝盲杀未知 PID',
        }
      }
    }
  }

  const deadline = Date.now() + input.stopTimeoutMs
  while (Date.now() <= deadline) {
    const cur = await drainStateFn()
    if (!cur.serviceLockHeld && !isLocalPidAlive(input.spawnedPid)) {
      return { stopped: true, detail: '已确认旧版/失效新版退出并释放 keel-service 常驻锁' }
    }
    await sleepMs(input.drainPollMs)
  }
  const last = await drainStateFn()
  return {
    stopped: !last.serviceLockHeld && !isLocalPidAlive(input.spawnedPid),
    detail: `停止持锁服务超时（serviceLockHeld=${last.serviceLockHeld}, pid=${last.pid ?? 'null'}）`,
  }
}

function loadCurrentMigrations(installRoot: string, previousTarget: string | null) {
  const candidates = [
    previousTarget === null ? null : join(previousTarget, 'migrations'),
    join(installRoot, 'current', 'migrations'),
    join(installRoot, 'migrations'),
  ]
  for (const dir of candidates) {
    if (dir !== null && existsSync(dir)) {
      return analyzeMigrationFiles(dir).files
    }
  }
  return []
}

function addSecondsIso(nowIso: string, seconds: number): string {
  const ms = Date.parse(nowIso)
  const base = Number.isFinite(ms) ? ms : Date.now()
  return new Date(base + seconds * 1000).toISOString()
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

type FaultProbeEvidence =
  | { readonly status: 'not_configured' }
  | { readonly status: 'passed' | 'failed'; readonly summary: string }

async function observeFaultProbe(
  probe: RuntimeUpgradeExecutorDeps['runFaultProbe'],
  input: Parameters<NonNullable<RuntimeUpgradeExecutorDeps['runFaultProbe']>>[0],
): Promise<FaultProbeEvidence> {
  if (probe === undefined) return { status: 'not_configured' }
  try {
    const result = await probe(input)
    return {
      status: result.passed ? 'passed' : 'failed',
      summary: redactSecretsInText(result.summary),
    }
  } catch (error) {
    return { status: 'failed', summary: redactError(error) }
  }
}

async function executeVerifiedRollback(input: {
  readonly upgrade: RuntimeUpgradeRow
  readonly leaseToken: string
  readonly reason: string
  readonly faultProbe?: FaultProbeEvidence
  readonly installRoot: string
  readonly currentSymlink: string
  readonly previousTarget: string | null
  readonly launchProfile?: UpgradeServiceLaunchProfile | null
  readonly previousInstanceId?: string | null
  readonly failedNewInstanceId?: string | null
  readonly spawnedNewPid?: number | null
  readonly drainTimeoutSeconds?: number
  readonly drainPollIntervalMs?: number
  readonly healthTimeoutSeconds: number
  readonly healthPollIntervalMs: number
  readonly cooldownSeconds: number
  readonly now: () => string
  readonly deps: RuntimeUpgradeExecutorDeps
}): Promise<RuntimeUpgradeRow | null> {
  const rbNow = input.now()
  await transitionRuntimeUpgradeState({
    upgradeId: input.upgrade.id,
    leaseToken: input.leaseToken,
    status: 'ROLLING_BACK',
    actor: 'keel-upgrade-executor',
    eventType: 'RuntimeUpgradeRollingBack',
    lastError: input.reason,
    ...(input.faultProbe === undefined
      ? {}
      : { verificationEvidence: { fault_probe: input.faultProbe } }),
    eventPayload: { reason: input.reason },
    now: rbNow,
  })

  let restored = false
  let restoreDetail = '未配置回滚目标'
  if (input.previousTarget !== null) {
    if (input.deps.restoreRollback !== undefined) {
      const rb = await input.deps.restoreRollback({
        installRoot: input.installRoot,
        currentSymlink: input.currentSymlink,
        previousTarget: input.previousTarget,
        previousVersion: input.upgrade.from_version,
        previousCommit: input.upgrade.from_commit,
        previousDigest: input.upgrade.from_digest,
      })
      restored = rb.restored
      restoreDetail = rb.detail
    } else {
      try {
        const stopRes = await stopActiveServiceAndWaitLockRelease({
          deps: input.deps,
          launchProfile: input.launchProfile ?? null,
          ...(input.spawnedNewPid === undefined ? {} : { spawnedPid: input.spawnedNewPid }),
          ...(input.failedNewInstanceId === undefined
            ? {}
            : { expectedInstanceId: input.failedNewInstanceId }),
          installRoot: input.installRoot,
          drainPollMs: input.drainPollIntervalMs ?? 50,
          stopTimeoutMs: Math.min(Math.max(input.drainTimeoutSeconds ?? 10, 5), 15) * 1000,
          reason: `回滚前停止失效新版本：${input.reason}`,
        })
        if (!stopRes.stopped) {
          restored = false
          restoreDetail = `拒绝双实例启动：${stopRes.detail}`
        } else {
          const tempLink = `${input.currentSymlink}.rb-${randomUUID().slice(0, 8)}`
          symlinkSync(input.previousTarget, tempLink)
          renameSync(tempLink, input.currentSymlink)
          const starter =
            input.deps.startService ??
            ((startInput: {
              readonly installDir: string
              readonly launchProfile?: UpgradeServiceLaunchProfile | null
            }) => defaultStartService(startInput, input.deps))
          const rbStarted = await starter({
            installDir: input.previousTarget,
            ...(input.launchProfile === undefined ? {} : { launchProfile: input.launchProfile }),
          })
          const prober = input.deps.probeHealth ?? defaultProbeHealth
          const excludedInstanceIds = [
            ...(input.previousInstanceId ? [input.previousInstanceId] : []),
            ...(input.failedNewInstanceId ? [input.failedNewInstanceId] : []),
          ]
          const deadline = Date.now() + input.healthTimeoutSeconds * 1000
          let lastDetail = '等待旧版健康探测'
          while (Date.now() <= deadline) {
            const hp = await prober({
              expectedDigest: input.upgrade.from_digest ?? '',
              expectedCommit: input.upgrade.from_commit ?? '',
              probeMode: 'rollback',
              ...(excludedInstanceIds.length > 0 ? { excludedInstanceIds } : {}),
              ...(rbStarted?.pid === undefined ? {} : { expectedPid: rbStarted.pid }),
            })
            lastDetail = hp.detail ?? `loaded_digest=${hp.loadedDigest ?? 'null'}`
            if (
              hp.healthy &&
              (input.upgrade.from_digest === null || hp.loadedDigest === input.upgrade.from_digest)
            ) {
              restored = true
              restoreDetail = `已停止新版释放锁、回滚并验证恢复旧版 ${hp.loadedVersion ?? input.upgrade.from_version ?? 'unknown'}`
              break
            }
            await sleepMs(input.healthPollIntervalMs)
          }
          if (!restored) {
            restoreDetail = `回滚后健康探测超时未确认旧版本恢复（${lastDetail}）`
          }
        }
      } catch (error) {
        restoreDetail = `回滚异常: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  const endNow = input.now()
  return transitionRuntimeUpgradeState({
    upgradeId: input.upgrade.id,
    leaseToken: input.leaseToken,
    status: restored ? 'ROLLED_BACK' : 'FAILED',
    actor: 'keel-upgrade-executor',
    eventType: restored ? 'RuntimeUpgradeRolledBack' : 'RuntimeUpgradeRollbackFailed',
    rollbackRef: input.previousTarget,
    rollbackVerified: restored,
    cooldownUntil: addSecondsIso(endNow, input.cooldownSeconds),
    lastError: `${input.reason} | ${restoreDetail}`,
    completed: true,
    eventPayload: {
      reason: input.reason,
      rollback_verified: restored,
      restore_detail: restoreDetail,
    },
    now: endNow,
  })
}

/** 执行或对账单条持久化升级记录（带租约保护、排空、迁移预检、探针与自动回滚）。 */
export async function executeRuntimeUpgradeRun(
  upgradeId: string,
  deps: RuntimeUpgradeExecutorDeps = {},
): Promise<RuntimeUpgradeRow | null> {
  const now = deps.now ?? (() => new Date().toISOString())
  const lock = deps.acquireLock
    ? await deps.acquireLock()
    : await acquireResidentLock('keel-upgrade')
  if (deps.acquireLock !== undefined && lock === null) {
    return getRuntimeUpgradeById(upgradeId)
  }
  if (deps.acquireLock === undefined && lock === null) {
    return getRuntimeUpgradeById(upgradeId)
  }

  const leaseToken = randomUUID()
  try {
    const claimed = await claimUpgradeExecutionLease({
      upgradeId,
      leaseToken,
      leaseSeconds: 300,
      now: now(),
    })
    if (claimed === null) {
      return getRuntimeUpgradeById(upgradeId)
    }

    const policyRes = deps.readPolicy
      ? await deps.readPolicy()
      : loadRuntimeUpgradePolicyFromFile(deps.policyFilePath)
    const policy = policyRes !== null && policyRes.ok ? policyRes.value.policy : null
    const installRoot = resolve(
      deps.installRoot ?? policy?.allowed_install_roots[0] ?? process.cwd(),
    )
    const currentSymlink = join(installRoot, 'current')
    const drainTimeoutSec = policy?.drain_timeout_seconds ?? 30
    const healthTimeoutSec = policy?.health_timeout_seconds ?? 30
    const cooldownSec = policy?.cooldown_seconds ?? 300
    const drainPollMs = deps.drainPollIntervalMs ?? 50
    const healthPollMs = deps.healthPollIntervalMs ?? 50
    const rbSnap = claimed.rollback_snapshot ?? {}
    const previousTarget =
      typeof rbSnap.previous_target === 'string' ? rbSnap.previous_target : null
    const snapLaunchProfile = parseLaunchProfile(rbSnap.launch_profile)
    const snapPrevInstanceId =
      typeof rbSnap.previous_instance_id === 'string' ? rbSnap.previous_instance_id : null

    // 1. 重启/中断后对账：针对 UNCERTAIN / DRAINING / ROLLING_BACK / VERIFYING / APPLYING / MIGRATING 状态，绝不重复升级或重复迁移
    if (
      claimed.status === 'UNCERTAIN' ||
      claimed.status === 'DRAINING' ||
      claimed.status === 'VERIFYING' ||
      claimed.status === 'APPLYING' ||
      claimed.status === 'MIGRATING' ||
      claimed.status === 'ROLLING_BACK'
    ) {
      const prober = deps.probeHealth ?? defaultProbeHealth
      if (claimed.status === 'ROLLING_BACK') {
        const rbCheck = await prober({
          expectedDigest: claimed.from_digest ?? '',
          expectedCommit: claimed.from_commit ?? '',
          probeMode: 'rollback',
          ...(snapPrevInstanceId === null ? {} : { excludedInstanceIds: [snapPrevInstanceId] }),
        })
        if (
          rbCheck.healthy &&
          (claimed.from_digest === null || rbCheck.loadedDigest === claimed.from_digest)
        ) {
          const endNow = now()
          return transitionRuntimeUpgradeState({
            upgradeId: claimed.id,
            leaseToken,
            status: 'ROLLED_BACK',
            actor: 'keel-upgrade-reconciler',
            eventType: 'RuntimeUpgradeRolledBack',
            rollbackRef: previousTarget,
            rollbackVerified: true,
            cooldownUntil: addSecondsIso(endNow, cooldownSec),
            lastError: claimed.last_error ?? '回滚期间中断对账：旧版已健康持锁运行',
            completed: true,
            eventPayload: {
              reconciled_from: claimed.status,
              rollback_verified: true,
              loaded_digest: rbCheck.loadedDigest,
            },
            now: endNow,
          })
        }
      }
      let faultProbe: FaultProbeEvidence | undefined
      if (claimed.status !== 'ROLLING_BACK' && claimed.status !== 'DRAINING') {
        const hp = await prober({
          expectedDigest: claimed.to_digest,
          expectedCommit: claimed.to_commit,
          ...(snapPrevInstanceId === null ? {} : { excludedInstanceIds: [snapPrevInstanceId] }),
        })
        if (
          hp.healthy &&
          hp.loadedDigest === claimed.to_digest &&
          hp.loadedCommit === claimed.to_commit
        ) {
          faultProbe = await observeFaultProbe(deps.runFaultProbe, {
            upgrade: claimed,
            loadedDigest: hp.loadedDigest,
            loadedCommit: hp.loadedCommit,
          })
          if (faultProbe.status !== 'failed') {
            return transitionRuntimeUpgradeState({
              upgradeId: claimed.id,
              leaseToken,
              status: 'APPLIED',
              actor: 'keel-upgrade-reconciler',
              eventType: 'RuntimeUpgradeReconciledApplied',
              verificationEvidence: {
                reconciled_from: claimed.status,
                loaded_digest: hp.loadedDigest,
                loaded_commit: hp.loadedCommit,
                fault_probe: faultProbe,
                ...(faultProbe.status === 'passed' ? { probe_summary: faultProbe.summary } : {}),
                verified_at: now(),
              },
              completed: true,
              now: now(),
            })
          }
        }
      }
      return executeVerifiedRollback({
        upgrade: claimed,
        leaseToken,
        reason:
          faultProbe?.status === 'failed'
            ? `重启对账发现原故障探针失败：${faultProbe.summary}`
            : `服务重启后对账发现未完成状态 (${claimed.status}) 且目标制品未健康生效`,
        ...(faultProbe === undefined ? {} : { faultProbe }),
        installRoot,
        currentSymlink,
        previousTarget,
        launchProfile: snapLaunchProfile,
        previousInstanceId: snapPrevInstanceId,
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    if (claimed.status !== 'REQUESTED' && claimed.status !== 'PREFLIGHT') {
      return claimed
    }

    // 2. PREFLIGHT：重读权限与清单摘要，防止策略撤销或制品被篡改
    await transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'PREFLIGHT',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradePreflightStarted',
      now: now(),
    })

    if (policy === null || !policy.enabled) {
      return transitionRuntimeUpgradeState({
        upgradeId: claimed.id,
        leaseToken,
        status: 'REJECTED',
        actor: 'keel-upgrade-executor',
        eventType: 'RuntimeUpgradeRejected',
        lastError: '预授权升级策略缺失、无效或已撤销',
        cooldownUntil: addSecondsIso(now(), cooldownSec),
        completed: true,
        now: now(),
      })
    }

    const candidate = deps.findCandidate
      ? await deps.findCandidate({
          component: claimed.component,
          fixMergeSha: claimed.fix_merge_sha,
          expectedTargetAuthority: claimed.target_repo_authority,
          policy,
        })
      : defaultFindCandidate({
          component: claimed.component,
          fixMergeSha: claimed.fix_merge_sha,
          policy,
        })
    if (
      candidate === null ||
      candidate.manifest.runtime_digest !== claimed.to_digest ||
      candidate.archiveSha256.toLowerCase() !== claimed.artifact_sha256.toLowerCase()
    ) {
      return transitionRuntimeUpgradeState({
        upgradeId: claimed.id,
        leaseToken,
        status: 'REJECTED',
        actor: 'keel-upgrade-executor',
        eventType: 'RuntimeUpgradeRejected',
        lastError: '候选制品不存在或 SHA-256 / runtime_digest 与入队请求不匹配',
        cooldownUntil: addSecondsIso(now(), cooldownSec),
        completed: true,
        now: now(),
      })
    }

    const rollbackInfo = deps.inspectCurrentRollbackSnapshot
      ? await deps.inspectCurrentRollbackSnapshot(installRoot)
      : defaultInspectRollbackSnapshot(installRoot)
    const currentMigrations = loadCurrentMigrations(installRoot, rollbackInfo.previousTarget)
    const quarantinedTarget = await isUpgradeTargetQuarantined({
      component: claimed.component,
      fixMergeSha: claimed.fix_merge_sha,
      toDigest: candidate.manifest.runtime_digest,
    })

    const authDecision = evaluateUpgradeAuthorization({
      policy,
      component: claimed.component,
      installRoot,
      expectedTargetRepoAuthority: claimed.target_repo_authority,
      fixMergeSha: claimed.fix_merge_sha,
      candidateManifest: candidate.manifest,
      candidateArchiveSha256: candidate.archiveSha256,
      currentVersion: rollbackInfo.previousVersion,
      currentMigrations,
      hasRollbackTarget: rollbackInfo.previousTarget !== null,
      quarantinedTarget,
      attemptsForIncident: Math.max(0, claimed.attempt - 1),
      cooldownUntilIso: claimed.cooldown_until,
      nowIso: now(),
    })
    if (!authDecision.authorized) {
      return transitionRuntimeUpgradeState({
        upgradeId: claimed.id,
        leaseToken,
        status: 'REJECTED',
        actor: 'keel-upgrade-executor',
        eventType: 'RuntimeUpgradeRejected',
        lastError: `${authDecision.code}: ${authDecision.reason}`,
        cooldownUntil: addSecondsIso(now(), cooldownSec),
        completed: true,
        now: now(),
      })
    }

    const drainStateFn = deps.checkActiveDrainState ?? defaultCheckActiveDrainState
    const initialDrain = await drainStateFn()
    const previousInstanceId = initialDrain.instanceId ?? null
    const launchProfile = initialDrain.launchProfile ?? null

    const rollbackSnapshot = {
      previous_target: rollbackInfo.previousTarget,
      previous_version: rollbackInfo.previousVersion,
      previous_commit: rollbackInfo.previousCommit,
      previous_digest: rollbackInfo.previousDigest,
      previous_instance_id: previousInstanceId,
      previous_pid: initialDrain.pid,
      previous_lock_backend_pid: initialDrain.lockBackendPid ?? null,
      launch_profile: launchProfile,
    }

    // 3. DRAINING：有界排空正在运行的 service，保留租约与 outbox，超时安全中止不切换
    await transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'DRAINING',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradeDraining',
      rollbackSnapshot,
      now: now(),
    })

    const drainDeadline = Date.now() + drainTimeoutSec * 1000
    const remainingDrainMs = () => Math.max(1, drainDeadline - Date.now())
    const drainUnit =
      deps.signalServiceDrain === undefined &&
      resolveServiceManagerMode(deps, launchProfile) === 'systemd'
        ? systemdServeUnit()
        : undefined
    if (deps.signalServiceDrain !== undefined) {
      await deps.signalServiceDrain({
        pid: initialDrain.pid,
        reason: `pre-authorized runtime upgrade ${claimed.id}`,
      })
    } else if (drainUnit !== undefined) {
      await runSystemctl(
        ['kill', '--kill-who=main', '--signal=SIGTERM', drainUnit],
        deps,
        remainingDrainMs(),
      ).catch(() => undefined)
    } else if (
      initialDrain.pid !== null &&
      initialDrain.pid > 0 &&
      (initialDrain.host === null || initialDrain.host === hostname())
    ) {
      try {
        process.kill(initialDrain.pid, 'SIGTERM')
      } catch {
        // 进程已退出时直接检查锁/租约排空状态
      }
    }

    let drained = false
    let lastDrain = initialDrain
    let unitState: string | undefined
    while (Date.now() <= drainDeadline) {
      lastDrain = await drainStateFn()
      if (
        !lastDrain.serviceLockHeld &&
        lastDrain.activeTickets === 0 &&
        lastDrain.activeWorkflows === 0 &&
        lastDrain.executingOutbox === 0
      ) {
        if (drainUnit !== undefined) {
          // 旧进程释放数据库锁后仍可能在收尾，此时 start 可能只复用旧单元。
          unitState = await runSystemctl(
            ['show', '--property=ActiveState', '--value', drainUnit],
            deps,
            remainingDrainMs(),
          ).catch(() => 'unknown')
        }
        if (drainUnit === undefined || unitState === 'inactive' || unitState === 'failed') {
          drained = true
          break
        }
      }
      await sleepMs(Math.min(drainPollMs, remainingDrainMs()))
    }
    if (!drained) {
      return transitionRuntimeUpgradeState({
        upgradeId: claimed.id,
        leaseToken,
        status: 'FAILED',
        actor: 'keel-upgrade-executor',
        eventType: 'RuntimeUpgradeDrainTimeout',
        lastError: `有界排空超时 (${drainTimeoutSec}s)：lock=${lastDrain.serviceLockHeld}, tickets=${lastDrain.activeTickets}, wf=${lastDrain.activeWorkflows}, outbox=${lastDrain.executingOutbox}${unitState === undefined ? '' : `, unit=${unitState}`}（保留现场租约未强杀）`,
        cooldownUntil: addSecondsIso(now(), cooldownSec),
        completed: true,
        now: now(),
      })
    }

    // 4. APPLYING：原子切换安装目录与 current 软链
    const targetDir = join(installRoot, 'releases', candidate.manifest.tag)
    await transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'APPLYING',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradeApplying',
      now: now(),
    })
    try {
      const installer = deps.installArtifact ?? defaultInstallArtifact
      await installer({
        archivePath: candidate.archivePath,
        manifest: candidate.manifest,
        installRoot,
        targetDir,
        currentSymlink,
      })
    } catch (error) {
      return executeVerifiedRollback({
        upgrade: { ...claimed, rollback_snapshot: rollbackSnapshot },
        leaseToken,
        reason: `安装切换失败: ${error instanceof Error ? error.message : String(error)}`,
        installRoot,
        currentSymlink,
        previousTarget: rollbackInfo.previousTarget,
        launchProfile,
        previousInstanceId,
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    // 5. MIGRATING：仅执行经过 additive_only 校验的迁移
    await transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'MIGRATING',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradeMigrating',
      now: now(),
    })
    try {
      const migrator = deps.runMigrations ?? defaultRunMigrations
      await migrator({ installDir: currentSymlink })
    } catch (error) {
      return executeVerifiedRollback({
        upgrade: { ...claimed, rollback_snapshot: rollbackSnapshot },
        leaseToken,
        reason: `增量迁移执行失败: ${error instanceof Error ? error.message : String(error)}`,
        installRoot,
        currentSymlink,
        previousTarget: rollbackInfo.previousTarget,
        launchProfile,
        previousInstanceId,
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    // 6. VERIFYING：启动新进程、等待真实 digest/commit 健康上线并执行原故障定向探针
    await transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'VERIFYING',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradeVerifying',
      now: now(),
    })

    let spawnedNewPid: number | undefined
    try {
      const starter =
        deps.startService ??
        ((startInput: {
          readonly installDir: string
          readonly launchProfile?: UpgradeServiceLaunchProfile | null
        }) => defaultStartService(startInput, deps))
      const started = await starter({ installDir: currentSymlink, launchProfile })
      spawnedNewPid = started?.pid
    } catch (error) {
      return executeVerifiedRollback({
        upgrade: { ...claimed, rollback_snapshot: rollbackSnapshot },
        leaseToken,
        reason: `新版启动失败: ${error instanceof Error ? error.message : String(error)}`,
        installRoot,
        currentSymlink,
        previousTarget: rollbackInfo.previousTarget,
        launchProfile,
        previousInstanceId,
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    const prober = deps.probeHealth ?? defaultProbeHealth
    const healthDeadline = Date.now() + healthTimeoutSec * 1000
    let matchedHealth: RuntimeHealthProbeResult | null = null
    let lastHealthObserved: RuntimeHealthProbeResult | null = null
    let lastHealthDetail = '超时未观测到健康心跳'
    while (Date.now() <= healthDeadline) {
      const hp = await prober({
        expectedDigest: candidate.manifest.runtime_digest,
        expectedCommit: candidate.manifest.source_commit,
        probeMode: 'upgrade',
        ...(previousInstanceId === null ? {} : { excludedInstanceIds: [previousInstanceId] }),
        ...(spawnedNewPid === undefined ? {} : { expectedPid: spawnedNewPid }),
      })
      lastHealthObserved = hp
      lastHealthDetail = hp.detail ?? `loaded_digest=${hp.loadedDigest ?? 'null'}`
      if (
        hp.healthy &&
        hp.loadedDigest === candidate.manifest.runtime_digest &&
        hp.loadedCommit?.toLowerCase() === candidate.manifest.source_commit.toLowerCase()
      ) {
        matchedHealth = hp
        break
      }
      await sleepMs(healthPollMs)
    }

    if (matchedHealth === null) {
      return executeVerifiedRollback({
        upgrade: { ...claimed, rollback_snapshot: rollbackSnapshot },
        leaseToken,
        reason: `新版未能在 ${healthTimeoutSec}s 内实载目标制品 ${candidate.manifest.runtime_digest}（${lastHealthDetail}）`,
        installRoot,
        currentSymlink,
        previousTarget: rollbackInfo.previousTarget,
        launchProfile,
        previousInstanceId,
        failedNewInstanceId: lastHealthObserved?.instanceId ?? null,
        ...(spawnedNewPid === undefined ? {} : { spawnedNewPid }),
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    const faultProbe = await observeFaultProbe(deps.runFaultProbe, {
      upgrade: claimed,
      loadedDigest: matchedHealth.loadedDigest ?? candidate.manifest.runtime_digest,
      loadedCommit: matchedHealth.loadedCommit ?? candidate.manifest.source_commit,
    })
    if (faultProbe.status === 'failed') {
      return executeVerifiedRollback({
        upgrade: { ...claimed, rollback_snapshot: rollbackSnapshot },
        leaseToken,
        reason: `新版本实载后原故障探针仍失败：${faultProbe.summary}`,
        faultProbe,
        installRoot,
        currentSymlink,
        previousTarget: rollbackInfo.previousTarget,
        launchProfile,
        previousInstanceId,
        failedNewInstanceId: matchedHealth.instanceId ?? lastHealthObserved?.instanceId ?? null,
        ...(spawnedNewPid === undefined ? {} : { spawnedNewPid }),
        drainTimeoutSeconds: drainTimeoutSec,
        drainPollIntervalMs: drainPollMs,
        healthTimeoutSeconds: healthTimeoutSec,
        healthPollIntervalMs: healthPollMs,
        cooldownSeconds: cooldownSec,
        now,
        deps,
      })
    }

    return transitionRuntimeUpgradeState({
      upgradeId: claimed.id,
      leaseToken,
      status: 'APPLIED',
      actor: 'keel-upgrade-executor',
      eventType: 'RuntimeUpgradeApplied',
      verificationEvidence: {
        loaded_version: matchedHealth.loadedVersion ?? candidate.manifest.package_version,
        loaded_commit: matchedHealth.loadedCommit ?? candidate.manifest.source_commit,
        loaded_digest: matchedHealth.loadedDigest ?? candidate.manifest.runtime_digest,
        ...(matchedHealth.instanceId == null ? {} : { instance_id: matchedHealth.instanceId }),
        ...(matchedHealth.lockBackendPid == null
          ? {}
          : { lock_backend_pid: matchedHealth.lockBackendPid }),
        artifact_sha256: candidate.archiveSha256,
        fault_probe: faultProbe,
        verified_at: now(),
      },
      completed: true,
      now: now(),
    })
  } finally {
    await lock?.release().catch(() => undefined)
  }
}

export async function reconcileUncertainUpgrades(
  deps: RuntimeUpgradeExecutorDeps = {},
): Promise<readonly RuntimeUpgradeRow[]> {
  const now = deps.now ?? (() => new Date().toISOString())
  const pending = await listUncertainOrPendingUpgrades(now())
  const results: RuntimeUpgradeRow[] = []
  for (const row of pending) {
    const out = await executeRuntimeUpgradeRun(row.id, deps)
    if (out !== null) results.push(out)
  }
  if (deps.restoreRollback === undefined) {
    const recovery = await recoverServiceAfterAbortedDrain(deps).catch(() => null)
    if (recovery !== null) results.push(recovery)
  }
  return results
}

async function recoverServiceAfterAbortedDrain(
  deps: RuntimeUpgradeExecutorDeps,
): Promise<RuntimeUpgradeRow | null> {
  const candidateRow = await asRole('keel_control', async (c) => {
    const active = await c.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM managed_runtime_upgrade
         WHERE component='keel'
           AND status IN ('DRAINING','APPLYING','MIGRATING','VERIFYING','ROLLING_BACK','UNCERTAIN')
       ) AS exists`,
    )
    if (active.rows[0]?.exists === true) return null
    const res = await c.query<RuntimeUpgradeRow>(
      `SELECT * FROM managed_runtime_upgrade
       WHERE component='keel' AND status='FAILED'
         AND last_error LIKE '%排空超时%'
         AND updated_at >= now() - interval '15 minutes'
       ORDER BY updated_at DESC LIMIT 1`,
    )
    return res.rows[0] ?? null
  })
  if (candidateRow === null) return null

  const lock = deps.acquireLock
    ? await deps.acquireLock()
    : await acquireResidentLock('keel-upgrade')
  if (lock === null) return null
  try {
    const drainStateFn = deps.checkActiveDrainState ?? defaultCheckActiveDrainState
    const curDrain = await drainStateFn()
    if (curDrain.serviceLockHeld) return null

    const policyRes = deps.readPolicy
      ? await deps.readPolicy()
      : loadRuntimeUpgradePolicyFromFile(deps.policyFilePath)
    const policy = policyRes?.ok ? policyRes.value.policy : null
    const installRoot = resolve(
      deps.installRoot ?? policy?.allowed_install_roots[0] ?? process.cwd(),
    )
    const currentSymlink = join(installRoot, 'current')
    const rbSnap = candidateRow.rollback_snapshot ?? {}
    const snapTarget = typeof rbSnap.previous_target === 'string' ? rbSnap.previous_target : null
    const installDir = existsSync(currentSymlink)
      ? currentSymlink
      : snapTarget !== null && existsSync(snapTarget)
        ? snapTarget
        : null
    if (installDir === null) return null
    const launchProfile = parseLaunchProfile(rbSnap.launch_profile)
    const entryExists = existsSync(join(installDir, 'dist', 'cli', 'index.js'))
    if (
      deps.startService === undefined &&
      resolveServiceManagerMode(deps, launchProfile) === 'cli' &&
      !entryExists
    ) {
      return null
    }
    const starter =
      deps.startService ??
      ((startInput: {
        readonly installDir: string
        readonly launchProfile?: UpgradeServiceLaunchProfile | null
      }) => defaultStartService(startInput, deps))
    await starter({ installDir, launchProfile })
    return null
  } finally {
    await lock.release().catch(() => undefined)
  }
}

export async function runRuntimeUpgradeOnce(
  deps: RuntimeUpgradeExecutorDeps = {},
): Promise<RuntimeUpgradeRow | null> {
  const now = deps.now ?? (() => new Date().toISOString())
  const pending = await listUncertainOrPendingUpgrades(now())
  const next = pending[0]
  if (next === undefined) return null
  return executeRuntimeUpgradeRun(next.id, deps)
}

/** 将独立的预授权升级执行器接成 `SystemicUpgradeChannel`，仅当所有者配置有效策略时返回通道。 */
export function createAuthorizedUpgradeChannel(
  deps: RuntimeUpgradeExecutorDeps & { readonly autoExecute?: boolean },
): SystemicUpgradeChannel {
  return {
    channelId: 'keel-authorized-runtime-upgrade',
    async requestUpgrade(req: SystemicUpgradeRequest): Promise<SystemicUpgradeOutcome> {
      const policyRes = deps.readPolicy
        ? await deps.readPolicy()
        : loadRuntimeUpgradePolicyFromFile(deps.policyFilePath)
      if (policyRes === null) {
        return {
          status: 'deferred',
          channelId: 'keel-authorized-runtime-upgrade',
          auditRef: `policy-absent:${req.incidentId}`,
          detail: '未配置 KEEL_UPGRADE_POLICY_FILE，保持待所有者部署状态',
        }
      }
      if (!policyRes.ok) {
        return {
          status: 'rejected',
          channelId: 'keel-authorized-runtime-upgrade',
          auditRef: `policy-invalid:${req.incidentId}`,
          detail: policyRes.error.detail,
        }
      }
      const { policy, policyDigest } = policyRes.value
      const installRoot = resolve(
        deps.installRoot ?? policy.allowed_install_roots[0] ?? process.cwd(),
      )
      const targetAuthority = req.targetRemoteUrl ?? ''
      const candidate = deps.findCandidate
        ? await deps.findCandidate({
            component: req.component,
            fixMergeSha: req.mergeSha,
            expectedTargetAuthority: targetAuthority,
            policy,
          })
        : defaultFindCandidate({
            component: req.component,
            fixMergeSha: req.mergeSha,
            policy,
          })

      if (candidate === null) {
        return {
          status: 'deferred',
          channelId: 'keel-authorized-runtime-upgrade',
          auditRef: `candidate-missing:${req.mergeSha.slice(0, 8)}`,
          detail: `尚未发现包含 ${req.mergeSha.slice(0, 8)} 的可信离线/本地发布清单与归档`,
        }
      }

      const rollbackInfo = deps.inspectCurrentRollbackSnapshot
        ? await deps.inspectCurrentRollbackSnapshot(installRoot)
        : defaultInspectRollbackSnapshot(installRoot)
      const quarantined = await isUpgradeTargetQuarantined({
        component: req.component,
        fixMergeSha: req.mergeSha,
        toDigest: candidate.manifest.runtime_digest,
      })
      const attempts = await getIncidentUpgradeAttemptSummary({
        incidentId: req.incidentId,
        component: req.component,
        fixMergeSha: req.mergeSha,
      })
      const currentMigrations = loadCurrentMigrations(installRoot, rollbackInfo.previousTarget)

      const auth = evaluateUpgradeAuthorization({
        policy,
        component: req.component,
        installRoot,
        expectedTargetRepoAuthority: targetAuthority,
        fixMergeSha: req.mergeSha,
        candidateManifest: candidate.manifest,
        candidateArchiveSha256: candidate.archiveSha256,
        currentVersion: req.currentVersion ?? rollbackInfo.previousVersion,
        currentMigrations,
        hasRollbackTarget: rollbackInfo.previousTarget !== null,
        quarantinedTarget: quarantined,
        attemptsForIncident: attempts.attempts,
        cooldownUntilIso: attempts.cooldownUntil,
        nowIso: req.now,
      })
      if (!auth.authorized) {
        return {
          status:
            auth.code === 'UPGRADE_NOT_PREAUTHORIZED' || auth.code === 'UPGRADE_COOLDOWN_ACTIVE'
              ? 'deferred'
              : 'rejected',
          channelId: 'keel-authorized-runtime-upgrade',
          auditRef: `auth:${auth.code}`,
          detail: auth.reason,
        }
      }

      const idemp =
        req.idempotencyKey ??
        `upgrade:${req.incidentId}:${req.component}:${req.mergeSha}:${candidate.manifest.runtime_digest}`
      const enqueued = await asRole('keel_control', (c) =>
        enqueueRuntimeUpgradeInTx(c, {
          idempotencyKey: idemp,
          incidentId: req.incidentId,
          component: req.component,
          targetRepoId: req.targetRepoId ?? null,
          targetRepoAuthority: candidate.manifest.source_repo,
          fixPrNumber: req.fixPrNumber,
          fixMergeSha: req.mergeSha,
          fromVersion: rollbackInfo.previousVersion ?? req.currentVersion,
          fromCommit: rollbackInfo.previousCommit ?? req.currentCommit ?? null,
          fromDigest: rollbackInfo.previousDigest ?? req.currentDigest ?? null,
          toVersion: candidate.manifest.package_version,
          toCommit: candidate.manifest.source_commit,
          toDigest: candidate.manifest.runtime_digest,
          artifactRef: candidate.archivePath,
          artifactSha256: candidate.archiveSha256,
          authorizationPolicyId: policy.policy_id,
          authorizationDigest: policyDigest,
          maxAttempts: policy.max_attempts_per_incident,
          rollbackSnapshot: {
            previous_target: rollbackInfo.previousTarget,
            previous_version: rollbackInfo.previousVersion,
            previous_commit: rollbackInfo.previousCommit,
            previous_digest: rollbackInfo.previousDigest,
          },
          actor: 'systemic-healing-channel',
          now: req.now,
        }),
      )

      const targetRow = enqueued.kind === 'active_conflict' ? enqueued.activeRow : enqueued.row
      if (enqueued.kind === 'active_conflict') {
        return {
          status: 'deferred',
          channelId: 'keel-authorized-runtime-upgrade',
          upgradeId: targetRow.id,
          auditRef: `active-conflict:${targetRow.id}`,
          detail: `已有进行中的 ${targetRow.component} 升级 (${targetRow.id})，等待其完成`,
        }
      }

      if (deps.autoExecute === false) {
        return {
          status: 'deferred',
          channelId: 'keel-authorized-runtime-upgrade',
          upgradeId: targetRow.id,
          auditRef: `enqueued:${targetRow.id}`,
          detail: `已持久化受控升级请求 (${targetRow.id})，等待独立执行器履行`,
        }
      }

      const executed = await executeRuntimeUpgradeRun(targetRow.id, deps)
      const finalRow = executed ?? targetRow
      if (finalRow.status === 'APPLIED') {
        return {
          status: 'applied',
          channelId: 'keel-authorized-runtime-upgrade',
          upgradeId: finalRow.id,
          newVersion: finalRow.to_version,
          appliedCommit: finalRow.to_commit,
          appliedDigest: finalRow.to_digest,
          artifactSha256: finalRow.artifact_sha256,
          rollbackRef: finalRow.rollback_ref,
          auditRef: `upgrade:${finalRow.id}`,
          detail: `已验证升级并加载 ${finalRow.to_version} (${finalRow.to_digest})`,
        }
      }
      if (finalRow.status === 'ROLLED_BACK') {
        return {
          status: 'rolled_back',
          channelId: 'keel-authorized-runtime-upgrade',
          upgradeId: finalRow.id,
          rollbackRef: finalRow.rollback_ref,
          rollbackVerified: finalRow.rollback_verified,
          auditRef: `upgrade:${finalRow.id}`,
          detail: finalRow.last_error ?? '升级校验失败，已执行自动回滚',
        }
      }
      if (finalRow.status === 'REJECTED' || finalRow.status === 'FAILED') {
        return {
          status: 'rejected',
          channelId: 'keel-authorized-runtime-upgrade',
          upgradeId: finalRow.id,
          auditRef: `upgrade:${finalRow.id}`,
          detail: finalRow.last_error ?? `升级未通过 (${finalRow.status})`,
        }
      }
      return {
        status: 'deferred',
        channelId: 'keel-authorized-runtime-upgrade',
        upgradeId: finalRow.id,
        auditRef: `upgrade:${finalRow.id}`,
        detail: `升级状态 ${finalRow.status}`,
      }
    },
  }
}
