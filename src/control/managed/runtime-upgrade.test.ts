/**
 * #388 受控自升级与可验证回滚闭环完整测试（PostgreSQL 16 + 真实归档 + 真实子进程心跳）。
 *
 * 覆盖：
 *   1. 纯策略与 5 类反旁路负向证明（A->无关B、同版异digest、已安装未重载、错仓/错host、无清单探针通过）；
 *   2. 真实 `.tar.gz` + `RELEASE_MANIFEST.json` + 真实 Node `service` 子进程 SIGTERM 排空 -> 原子切换 ->
 *      增量迁移预检 -> 实载 digest/探针验证 -> `APPLIED` 台账与 `reconcileSystemicIncidents` 自动解封受阻工单；
 *   3. 6 类运维故障注入（包篡改拒升级、不可逆迁移前拒、新版启动超时/探针失败自动回滚+隔离防死循环、
 *      并发去重与 `keel-upgrade` 锁互斥、断电/崩溃 `UNCERTAIN` / `DRAINING` 对账、策略缺失/撤销降级等待且不阻塞兄弟工单）。
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readlinkSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool, connectionString } from '../../fact/db.js'
import { acquireResidentLock } from '../../fact/resident-lock.js'
import type { ReleaseManifest } from '../../generated/managed.js'
import {
  buildReleaseManifest,
  sha256FileHex,
  verifyInstalledReleaseManifest,
} from '../../shared/release-manifest.js'
import {
  createAuthorizedUpgradeChannel,
  executeRuntimeUpgradeRun,
  loadRuntimeUpgradePolicyFromFile,
  reconcileUncertainUpgrades,
  runRuntimeUpgradeOnce,
} from './runtime-upgrade-executor.js'
import {
  checkMigrationsRollbackSafe,
  evaluateUpgradeAuthorization,
  parseRuntimeUpgradePolicyJson,
  verifyLoadedComponentDeployment,
} from './runtime-upgrade-policy.js'
import {
  type EnqueueRuntimeUpgradeResult,
  enqueueRuntimeUpgradeInTx,
  findLatestVerifiedAppliedUpgradeForIncident,
  getRuntimeUpgradeById,
  isUpgradeTargetQuarantined,
  listRuntimeUpgradeEvents,
} from './runtime-upgrade-store.js'
import { evaluateSystemicRecoveryEvidence } from './systemic-healing-policy.js'
import { reconcileSystemicIncidents } from './systemic-healing-store.js'

vi.setConfig({ testTimeout: 45_000 })

const execFileAsync = promisify(execFile)
const REPO_ROOT = process.cwd()
const BASE_TS = new Date().toISOString()

interface StagedBundle {
  readonly stageRoot: string
  readonly keelDir: string
  readonly archivePath: string
  readonly archiveSha256: string
  readonly manifestPath: string
  readonly manifest: ReleaseManifest
}

const WORKER_SCRIPT = `
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { Client, Pool } = require('pg')

const installDir = process.env.KEEL_TEST_INSTALL_DIR
const mode = process.env.KEEL_TEST_WORKER_MODE || 'healthy'
const manifest = JSON.parse(readFileSync(join(installDir, 'RELEASE_MANIFEST.json'), 'utf8'))
const dbUrl = process.env.KEEL_DATABASE_URL
const pool = new Pool({ connectionString: dbUrl })
const lockClient = new Client({ connectionString: dbUrl })
const instanceId = randomUUID()
const startedAt = new Date().toISOString()
let lockBackendPid = null

async function writeHealth(status, draining) {
  const cp = {
    pid: process.pid,
    lock_backend_pid: lockBackendPid,
    started_at: startedAt,
    draining,
    runtime: {
      version: manifest.package_version,
      tag: manifest.tag,
      source_commit: manifest.source_commit,
      runtime_digest: manifest.runtime_digest,
      manifest_status: 'verified',
      release_root: installDir,
    },
  }
  await pool.query(
    \`INSERT INTO worker_health(name, last_seen_at, status, instance_id, pid, started_at, checkpoint)
     VALUES ('service', now(), $1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (name) DO UPDATE SET
       last_seen_at=EXCLUDED.last_seen_at,
       status=EXCLUDED.status,
       instance_id=EXCLUDED.instance_id,
       pid=EXCLUDED.pid,
       started_at=EXCLUDED.started_at,
       checkpoint=EXCLUDED.checkpoint\`,
    [status, instanceId, process.pid, startedAt, JSON.stringify(cp)],
  )
}

async function main() {
  if (mode === 'crash') {
    await pool.end()
    process.exit(17)
  }

  let timer = null
  let exiting = false
  async function shutdown() {
    if (exiting) return
    exiting = true
    if (timer) clearInterval(timer)
    await writeHealth('RUNNING', true).catch(() => {})
    await lockClient.end().catch(() => {})
    await pool.end().catch(() => {})
    process.exit(0)
  }

  await lockClient.connect()
  const lockResult = await lockClient.query(
    'SELECT pg_try_advisory_lock($1::int, $2::int) AS locked, pg_backend_pid() AS pid',
    [0x4b45454c, 3],
  )
  if (lockResult.rows[0]?.locked !== true) throw new Error('无法获取 keel-service 测试锁')
  lockBackendPid = lockResult.rows[0]?.pid ?? null
  process.on('SIGTERM', () => { void shutdown() })
  process.on('SIGINT', () => { void shutdown() })

  await writeHealth('RUNNING', false)
  timer = setInterval(() => {
    if (!exiting) {
      void writeHealth('RUNNING', false).catch(() => {})
    }
  }, 200)
}

main().catch((err) => {
  console.error(err)
  void lockClient.end().catch(() => {})
    .then(() => pool.end().catch(() => {}))
    .finally(() => process.exit(1))
})
`

async function createTarballBundle(input: {
  readonly releasesOutDir: string
  readonly tag: string
  readonly packageVersion: string
  readonly sourceCommit: string
  readonly sourceRepo: string
  readonly includedMergeShas: readonly string[]
  readonly extraMigration?: { readonly filename: string; readonly sql: string }
}): Promise<StagedBundle> {
  const work = await mkdtemp(join(tmpdir(), `keel-upg-stage-${input.tag}-`))
  const keelDir = join(work, 'keel')
  await mkdir(join(keelDir, 'config'), { recursive: true })
  await mkdir(join(keelDir, 'dist'), { recursive: true })
  await mkdir(join(keelDir, 'migrations'), { recursive: true })

  await writeFile(join(keelDir, 'VERSION'), `${input.tag}\n`)
  await writeFile(join(keelDir, 'SOURCE_COMMIT'), `${input.sourceCommit}\n`)
  await writeFile(
    join(keelDir, 'package.json'),
    JSON.stringify({ name: 'keel', version: input.packageVersion, type: 'module' }, null, 2),
  )
  await writeFile(join(keelDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  await writeFile(join(keelDir, 'config', 'jstack-tools.json'), '{"version":"1.0"}\n')
  await writeFile(join(keelDir, 'dist', 'serve-worker.cjs'), WORKER_SCRIPT)
  await writeFile(
    join(keelDir, 'migrations', '1000000000001_base.sql'),
    '-- Up Migration\nCREATE TABLE IF NOT EXISTS _smoke_keep (id int);\n',
  )
  if (input.extraMigration !== undefined) {
    await writeFile(
      join(keelDir, 'migrations', input.extraMigration.filename),
      input.extraMigration.sql,
    )
  }

  const baseManifestRes = buildReleaseManifest({
    stageDir: keelDir,
    tag: input.tag,
    packageVersion: input.packageVersion,
    releaseChannel: 'candidate',
    sourceCommit: input.sourceCommit,
    sourceRepo: input.sourceRepo,
    sourceBranch: 'main',
    includedMergeShas: input.includedMergeShas,
    builtAt: new Date().toISOString(),
    nodeEngine: process.version,
    packageManager: 'pnpm@10.0.0',
  })
  if (!baseManifestRes.ok) {
    throw new Error(`manifest build failed: ${baseManifestRes.error.detail}`)
  }
  await writeFile(
    join(keelDir, 'RELEASE_MANIFEST.json'),
    JSON.stringify(baseManifestRes.value, null, 2),
  )

  await mkdir(input.releasesOutDir, { recursive: true })
  const archiveFilename = `keel-${input.tag}.tar.gz`
  const archivePath = join(input.releasesOutDir, archiveFilename)
  await execFileAsync('tar', ['-C', work, '-czf', archivePath, 'keel'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  const archiveSha256 = sha256FileHex(archivePath)
  const fullManifestRes = buildReleaseManifest({
    stageDir: keelDir,
    tag: input.tag,
    packageVersion: input.packageVersion,
    releaseChannel: 'candidate',
    sourceCommit: input.sourceCommit,
    sourceRepo: input.sourceRepo,
    sourceBranch: 'main',
    includedMergeShas: input.includedMergeShas,
    builtAt: baseManifestRes.value.built_at,
    nodeEngine: process.version,
    packageManager: 'pnpm@10.0.0',
    archive: {
      filename: archiveFilename,
      sha256: archiveSha256,
      size_bytes: statSync(archivePath).size,
    },
  })
  if (!fullManifestRes.ok) {
    throw new Error(`external manifest build failed: ${fullManifestRes.error.detail}`)
  }
  const manifestPath = join(input.releasesOutDir, `keel-${input.tag}.manifest.json`)
  await writeFile(manifestPath, JSON.stringify(fullManifestRes.value, null, 2))
  return {
    stageRoot: work,
    keelDir,
    archivePath,
    archiveSha256,
    manifestPath,
    manifest: fullManifestRes.value,
  }
}

async function seedIncidentAndTicket(opts: {
  readonly fixMergeSha?: string
  readonly targetRepoAuthority?: string
  readonly brokenVersion?: string
  readonly fixPrNumber?: number
  readonly withSiblingReady?: boolean
  readonly fixMergedReady?: boolean
}): Promise<{
  readonly originRepoId: string
  readonly targetRepoId: string
  readonly targetRemoteUrl: string
  readonly brokenTaskId: string
  readonly siblingTaskId: string | null
  readonly incidentId: string
}> {
  const originRepoId = randomUUID()
  const targetRepoId = randomUUID()
  const originUrl = `https://github.com/org/biz-${originRepoId.slice(0, 6)}.git`
  const targetRemoteUrl = opts.targetRepoAuthority ?? 'https://github.com/jionpz/keel.git'
  const pkgDigest = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')
  const brokenTaskId = randomUUID()
  const siblingTaskId = opts.withSiblingReady ? randomUUID() : null
  const incidentId = randomUUID()
  const issueNumber = 388

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
       VALUES ($1, 'github', $3, 'main', 'managed', 'keel'),
              ($2, 'github', $4, 'main', 'managed', 'keel')`,
      [originRepoId, targetRepoId, originUrl, targetRemoteUrl],
    )
    await c.query(
      `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING`,
      [pkgDigest],
    )
    const waitHandoff = JSON.stringify({
      supervision: {
        systemic_wait: {
          incident_id: incidentId,
          issue_number: issueNumber,
        },
      },
    })
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, handoff, last_error, created_at, updated_at
       ) VALUES ($1, $2, $3, 'T-101', '受系统故障影响的业务工单', $4, '/tmp/keel-wt-101', 'execute', 'PAUSED', 'branch_ready', $6::jsonb, $5, now(), now())`,
      [
        brokenTaskId,
        originRepoId,
        pkgDigest,
        '1'.repeat(40),
        `SYSTEMIC_ISSUE_WAIT:#${issueNumber} pending fix`,
        waitHandoff,
      ],
    )
    if (siblingTaskId !== null) {
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, handoff, created_at, updated_at
         ) VALUES ($1, $2, $3, 'T-102', '无关独立兄弟工单', $4, '/tmp/keel-wt-102', 'execute', 'READY', 'branch_ready', '{}'::jsonb, now(), now())`,
        [siblingTaskId, originRepoId, pkgDigest, '1'.repeat(40)],
      )
    }
    const reqSpec = {
      component: 'keel',
      requiredVersion: '0.9.0-rc.2',
      requiredCapability: null,
      observedBrokenVersion: opts.brokenVersion ?? '0.9.0-rc.1',
      fixProbeHint: null,
    }
    await c.query(
      `INSERT INTO managed_systemic_incident (
         id, idempotency_key, fingerprint, attribution, root_cause_code,
         origin_repo_id, target_repo_id, target_remote_url, status,
         issue_number, issue_title, issue_marker, component_fingerprint,
         required_fix_spec, affected_task_ids, recovery_failures, max_recovery_failures,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, 'keel', 'keel.verify.upgrade_test',
         $4, $5, $6, $7,
         $8, '修复自升级测试故障', $9, '{"keel":"0.9.0-rc.1"}'::jsonb,
         $10::jsonb, $11::jsonb, 0, 2,
         now(), now()
       )`,
      [
        incidentId,
        `idemp-${incidentId}`,
        `fp-${incidentId}`,
        originRepoId,
        targetRepoId,
        targetRemoteUrl,
        opts.fixMergedReady ? 'FIX_MERGED_PENDING_DEPLOY' : 'OPEN',
        issueNumber,
        `<!-- keel-systemic:${incidentId} -->`,
        JSON.stringify(reqSpec),
        JSON.stringify([brokenTaskId]),
      ],
    )
  })

  return {
    originRepoId,
    targetRepoId,
    targetRemoteUrl,
    brokenTaskId,
    siblingTaskId,
    incidentId,
  }
}

function makeFakeGitHubGateways(opts: {
  readonly issueNumber: number
  readonly prNumber: number
  readonly mergeSha: string
}): {
  readonly issueGateway: IssueGateway
  readonly pullRequestStates: PullRequestStateGateway
  readonly requiredChecks: RequiredCheckGateway
} {
  const issueGateway: IssueGateway = {
    async createIssue() {
      throw new Error('unexpected createIssue')
    },
    async findOpenIssueByMarker() {
      return { ok: true as const, value: null }
    },
    async createIssueComment() {
      return {
        ok: true as const,
        value: { id: 1, body: '', author: 'bot', createdAt: new Date().toISOString() },
      }
    },
    async closeIssue() {
      return { ok: true as const, value: undefined }
    },
    async listIssueComments() {
      return {
        ok: true as const,
        value: { comments: [], truncated: false },
      }
    },
    async issueActor() {
      return { ok: true as const, value: 'keel-bot' }
    },
    async getIssue(_remoteUrl: string, num: number) {
      return {
        ok: true as const,
        value: {
          number: num,
          title: 'fix',
          body: '',
          state: 'closed' as const,
          stateReason: 'completed' as const,
          labels: ['keel-systemic-fix'],
          linkedPullRequests: [
            {
              number: opts.prNumber,
              state: 'closed' as const,
              merged: true,
              mergeCommitSha: opts.mergeSha,
              headSha: opts.mergeSha,
              baseBranch: 'main',
            },
          ],
        },
      }
    },
    async listLinkedPullRequests() {
      return {
        ok: true as const,
        value: [
          {
            number: opts.prNumber,
            state: 'closed' as const,
            merged: true,
            mergeCommitSha: opts.mergeSha,
            headSha: opts.mergeSha,
            baseBranch: 'main',
          },
        ],
      }
    },
  }
  const pullRequestStates: PullRequestStateGateway = {
    async getPullRequest(input) {
      return {
        ok: true as const,
        value: {
          number: input.number,
          url: `https://github.com/jionpz/keel/pull/${input.number}`,
          state: 'closed' as const,
          merged: true,
          mergedAt: BASE_TS,
          mergeSha: opts.mergeSha,
          closedAt: BASE_TS,
          headSha: opts.mergeSha,
          baseBranch: 'main',
          headBranch: 'ai/fix-388',
        },
      }
    },
  }
  const requiredChecks: RequiredCheckGateway = {
    async observeRequiredChecks(input) {
      return {
        ok: true as const,
        value: {
          repoId: input.repoId,
          repo: 'jionpz/keel',
          remoteUrl: input.remoteUrl,
          prNumber: input.prNumber,
          prUrl: `https://github.com/jionpz/keel/pull/${input.prNumber}`,
          prState: 'closed' as const,
          prMerged: true,
          prMergeable: true,
          prMergeableState: 'clean',
          headBranch: 'ai/fix-388',
          baseBranch: 'main',
          headSha: input.expectedHeadSha ?? opts.mergeSha,
          observedAt: input.observedAt,
          checks: [
            {
              name: 'CI/check',
              source: 'check_run' as const,
              conclusion: 'success' as const,
              externalId: '100',
              detailsUrl: null,
            },
          ],
        },
      }
    },
  }
  return { issueGateway, pullRequestStates, requiredChecks }
}

async function spawnServiceWorker(
  installDir: string,
  mode: 'healthy' | 'crash' = 'healthy',
): Promise<ChildProcess> {
  const workerEntry = join(installDir, 'dist', 'serve-worker.cjs')
  const child = spawn(process.execPath, [workerEntry], {
    cwd: installDir,
    env: {
      ...process.env,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
      KEEL_DATABASE_URL: connectionString(),
      KEEL_TEST_INSTALL_DIR: installDir,
      KEEL_TEST_WORKER_MODE: mode,
    },
    stdio: 'ignore',
  })
  return child
}

async function waitForWorkerHealth(
  expectedDigest: string,
  timeoutMs = 8000,
): Promise<{ pid: number; digest: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await asOwner((c) =>
      c.query<{ pid: number | null; status: string; checkpoint: Record<string, unknown> }>(
        `SELECT pid, status, checkpoint FROM worker_health WHERE name='service' LIMIT 1`,
      ),
    )
    const row = res.rows[0]
    const rt = row?.checkpoint?.runtime as Record<string, unknown> | undefined
    if (
      row !== undefined &&
      row.status === 'RUNNING' &&
      row.pid !== null &&
      rt?.runtime_digest === expectedDigest &&
      row.checkpoint?.draining !== true
    ) {
      return { pid: row.pid, digest: expectedDigest }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`timeout waiting for worker_health digest ${expectedDigest}`)
}

describe('预授权运行时自升级与可验证回滚闭环（#388）', () => {
  const spawnedChildren: ChildProcess[] = []
  const tempDirs: string[] = []

  beforeEach(async () => {
    await asOwner((c) =>
      c.query(
        'TRUNCATE repo, managed_package, managed_runtime_upgrade, worker_health RESTART IDENTITY CASCADE',
      ),
    )
  })

  afterEach(async () => {
    for (const child of spawnedChildren.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  })

  afterAll(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await asOwner((c) =>
      c.query(
        'TRUNCATE repo, managed_package, managed_runtime_upgrade, worker_health RESTART IDENTITY CASCADE',
      ),
    )
    await closePool()
  })

  it('1. 5 类反旁路负向证明 + C1 升级策略解析与迁移回滚安全校验', () => {
    const fixSha = 'a'.repeat(40)
    const otherSha = 'b'.repeat(40)
    const digestOld = `sha256:${'1'.repeat(64)}`
    const digestNew = `sha256:${'2'.repeat(64)}`
    const authority = 'https://github.com/jionpz/keel.git'

    // (1) A -> 无关版本 B（版本号上升且 manifest=verified，但不包含 fixSha）
    const unrelatedB = verifyLoadedComponentDeployment({
      expectedTargetAuthority: authority,
      fixMergeSha: fixSha,
      requiredVersion: '0.9.0-rc.2',
      observedBrokenVersion: '0.9.0-rc.1',
      provenance: {
        component: 'keel',
        loadedVersion: '0.9.2',
        loadedCommit: otherSha,
        loadedDigest: digestNew,
        manifestStatus: 'verified',
        sourceRepoAuthority: authority,
        includedMergeShas: [otherSha],
      },
    })
    expect(unrelatedB.verified).toBe(false)
    expect(unrelatedB.code).toBe('FIX_SHA_NOT_CONTAINED')

    // (2) 同版本号不同制品 digest（receipt APPLIED 为 digestNew，实载仍为 digestOld）
    const sameVerDiffDigest = verifyLoadedComponentDeployment({
      expectedTargetAuthority: authority,
      fixMergeSha: fixSha,
      requiredVersion: '0.9.0-rc.2',
      observedBrokenVersion: '0.9.0-rc.1',
      provenance: {
        component: 'keel',
        loadedVersion: '0.9.0-rc.2',
        loadedCommit: fixSha,
        loadedDigest: digestOld,
        manifestStatus: 'verified',
        sourceRepoAuthority: authority,
        includedMergeShas: [fixSha],
      },
      appliedUpgradeReceipt: {
        upgradeId: randomUUID(),
        component: 'keel',
        targetRepoAuthority: 'github.com/jionpz/keel',
        fixMergeSha: fixSha,
        toVersion: '0.9.0-rc.2',
        toCommit: fixSha,
        toDigest: digestNew,
        status: 'APPLIED',
      },
    })
    expect(sameVerDiffDigest.verified).toBe(false)
    expect(sameVerDiffDigest.code).toBe('ARTIFACT_NOT_LOADED')

    // (3) 仅安装未加载（磁盘 current digest 已变，运行进程 digest 仍旧）
    const installedNotLoaded = verifyLoadedComponentDeployment({
      expectedTargetAuthority: authority,
      fixMergeSha: fixSha,
      requiredVersion: '0.9.0-rc.2',
      observedBrokenVersion: '0.9.0-rc.1',
      provenance: {
        component: 'keel',
        loadedVersion: '0.9.0-rc.2',
        loadedCommit: fixSha,
        loadedDigest: digestOld,
        installedOnDiskDigest: digestNew,
        manifestStatus: 'verified',
        sourceRepoAuthority: authority,
        includedMergeShas: [fixSha],
      },
    })
    expect(installedNotLoaded.verified).toBe(false)
    expect(installedNotLoaded.code).toBe('ARTIFACT_NOT_LOADED')

    // (4) 错仓 / 错 host 同 SHA 标签欺骗
    const wrongRepoHost = verifyLoadedComponentDeployment({
      expectedTargetAuthority: authority,
      fixMergeSha: fixSha,
      requiredVersion: '0.9.0-rc.2',
      observedBrokenVersion: '0.9.0-rc.1',
      provenance: {
        component: 'keel',
        loadedVersion: '0.9.0-rc.2',
        loadedCommit: fixSha,
        loadedDigest: digestNew,
        manifestStatus: 'verified',
        sourceRepoAuthority: 'https://evil.example.com/jionpz/keel.git',
        includedMergeShas: [fixSha],
      },
    })
    expect(wrongRepoHost.verified).toBe(false)
    expect(wrongRepoHost.code).toBe('SOURCE_REPO_MISMATCH')

    // (5) 探针通过但无可信 manifest（tampered / dev_source / missing）
    const probeOnlyNoManifest = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: {
        number: 388,
        title: 'fix',
        body: '',
        state: 'closed',
        stateReason: 'completed',
      },
      linkedPullRequests: [{ number: 406, merged: true, mergeCommitSha: fixSha }],
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.9.0-rc.2',
        requiredCapability: null,
        observedBrokenVersion: '0.9.0-rc.1',
        fixProbeHint: null,
      },
      currentComponents: {
        keel: '0.9.0-rc.2',
        keelCommit: fixSha,
        keelDigest: digestNew,
        keelSourceRepo: authority,
        keelIncludedMergeShas: [fixSha],
        keelManifestStatus: 'dev_source',
      },
      targetRemoteUrl: authority,
      checksVerified: true,
      passedChecks: ['CI/check'],
      failedChecks: [],
      fixMergedToTargetBranch: true,
      probeResult: { passed: true, summary: 'probe passed without manifest', checkedAt: BASE_TS },
      now: BASE_TS,
    })
    expect(probeOnlyNoManifest.verdict).toBe('pending_deploy')

    // C1 升级策略解析与 0.x / 不可逆迁移检查
    const policyParsed = parseRuntimeUpgradePolicyJson(
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-policy-1',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate', '0.x'],
        allowed_install_roots: ['/opt/keel'],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: ['/opt/keel/inbox'],
          },
        ],
        drain_timeout_seconds: 30,
        health_timeout_seconds: 30,
        max_attempts_per_incident: 2,
        cooldown_seconds: 300,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )
    expect(policyParsed.ok).toBe(true)
    if (policyParsed.ok) {
      const v1Reject = evaluateUpgradeAuthorization({
        policy: policyParsed.value.policy,
        component: 'keel',
        installRoot: '/opt/keel',
        expectedTargetRepoAuthority: authority,
        fixMergeSha: fixSha,
        candidateManifest: {
          schema_version: '1.0',
          format: 'keel-release-manifest/v1',
          tag: 'v1.0.0',
          package_version: '1.0.0',
          release_channel: 'candidate',
          production_certified: false,
          source_commit: fixSha,
          source_repo: 'github.com/jionpz/keel',
          source_branch: 'main',
          included_merge_shas: [fixSha],
          built_at: BASE_TS,
          node_engine: process.version,
          package_manager: 'pnpm@10.0.0',
          runtime_digest: digestNew,
          archive: { filename: 'keel-v1.0.0.tar.gz', sha256: 'e'.repeat(64), size_bytes: 10 },
        },
        candidateArchiveSha256: 'e'.repeat(64),
        currentVersion: '0.9.0-rc.1',
        hasRollbackTarget: true,
        quarantinedTarget: false,
        attemptsForIncident: 0,
        cooldownUntilIso: null,
        nowIso: BASE_TS,
      })
      expect(v1Reject.authorized).toBe(false)
      expect(v1Reject.code).toBe('V1_FROZEN_REJECTED')
    }
    const migCheck = checkMigrationsRollbackSafe(
      [{ id: '001_init.sql', additive_only: true }],
      [
        { id: '001_init.sql', additive_only: true },
        { id: '002_drop.sql', additive_only: false },
      ],
    )
    expect(migCheck.safe).toBe(false)
    expect(migCheck.unsafeFiles).toEqual(['002_drop.sql'])
  })

  it('2. 完整端到端自升级闭环：tarball 校验 + 子进程 SIGTERM 排空 + current 软链切换 + 新 digest 探针 + 自动恢复原工单', async () => {
    const installRoot = await mkdtemp(join(tmpdir(), 'keel-install-e2e-'))
    const releasesInbox = join(installRoot, 'inbox')
    const currentSymlink = join(installRoot, 'current')
    tempDirs.push(installRoot)

    const oldSha = '1'.repeat(40)
    const fixSha = '2'.repeat(40)
    const repoUrl = 'https://github.com/jionpz/keel.git'

    const bundle1 = await createTarballBundle({
      releasesOutDir: releasesInbox,
      tag: 'v0.9.0-rc.1',
      packageVersion: '0.9.0-rc.1',
      sourceCommit: oldSha,
      sourceRepo: repoUrl,
      includedMergeShas: [oldSha],
    })
    tempDirs.push(bundle1.stageRoot)

    const bundle2 = await createTarballBundle({
      releasesOutDir: releasesInbox,
      tag: 'v0.9.0-rc.2',
      packageVersion: '0.9.0-rc.2',
      sourceCommit: fixSha,
      sourceRepo: repoUrl,
      includedMergeShas: [fixSha],
      extraMigration: {
        filename: '1000000000049_additive_test.sql',
        sql: '-- Up Migration\nSELECT 1;\n',
      },
    })
    tempDirs.push(bundle2.stageRoot)

    // 先将 v0.9.0-rc.1 安装至 releases/v0.9.0-rc.1 并建立 current 软链
    const v1Dir = join(installRoot, 'releases', 'v0.9.0-rc.1')
    await mkdir(join(installRoot, 'releases'), { recursive: true })
    await execFileAsync('tar', ['-xzf', bundle1.archivePath, '-C', join(installRoot, 'releases')])
    const extracted = join(installRoot, 'releases', 'keel')
    await execFileAsync('mv', [extracted, v1Dir])
    await symlink(v1Dir, currentSymlink)
    expect(verifyInstalledReleaseManifest(currentSymlink).status).toBe('verified')

    // 写预授权策略文件 KEEL_UPGRADE_POLICY_FILE
    const policyPath = join(installRoot, 'upgrade-policy.json')
    await writeFile(
      policyPath,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-rc-auto',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: [installRoot],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: [releasesInbox],
          },
        ],
        drain_timeout_seconds: 10,
        health_timeout_seconds: 10,
        max_attempts_per_incident: 2,
        cooldown_seconds: 60,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )

    // 启动真实 v0.9.0-rc.1 Node service 子进程并等待其写 PG16 worker_health
    const childV1 = await spawnServiceWorker(v1Dir, 'healthy')
    spawnedChildren.push(childV1)
    await waitForWorkerHealth(bundle1.manifest.runtime_digest)

    const seeded = await seedIncidentAndTicket({
      fixMergeSha: fixSha,
      targetRepoAuthority: repoUrl,
      fixMergedReady: true,
    })
    const gw = makeFakeGitHubGateways({ issueNumber: 388, prNumber: 406, mergeSha: fixSha })

    // 通过 SystemicUpgradeChannel 入队升级（autoExecute=false 模拟 supervisor 只入队不原地 exec）
    const channel = createAuthorizedUpgradeChannel({
      policyFilePath: policyPath,
      installRoot,
      autoExecute: false,
    })
    const reqRes = await channel.requestUpgrade({
      incidentId: seeded.incidentId,
      component: 'keel',
      targetRepoId: seeded.targetRepoId,
      targetRemoteUrl: repoUrl,
      rootCauseCode: 'keel.verify.upgrade_test',
      requiredVersion: '0.9.0-rc.2',
      requiredCapability: null,
      mergeSha: fixSha,
      fixPrNumber: 406,
      currentVersion: '0.9.0-rc.1',
      now: new Date().toISOString(),
    })
    expect(reqRes.status).toBe('deferred')
    expect(reqRes.upgradeId).toBeTruthy()
    const upgradeId = reqRes.upgradeId!

    // 独立执行器履行完整闭环（真 SIGTERM 排空 v1 子进程 -> 真 tar 安装并切换 current -> 拉起真实 v2 子进程 -> 真探针确认 APPLIED）
    let migrationsSeen = 0
    const appliedRow = await runRuntimeUpgradeOnce({
      policyFilePath: policyPath,
      installRoot,
      runMigrations: async ({ installDir }) => {
        migrationsSeen++
        const content = await readFile(
          join(installDir, 'migrations', '1000000000049_additive_test.sql'),
          'utf8',
        )
        expect(content).toContain('SELECT 1')
      },
      startService: async ({ installDir }) => {
        const childV2 = await spawnServiceWorker(installDir, 'healthy')
        spawnedChildren.push(childV2)
        return childV2.pid === undefined ? {} : { pid: childV2.pid }
      },
      runFaultProbe: async ({ loadedDigest, loadedCommit }) => ({
        passed: loadedDigest === bundle2.manifest.runtime_digest && loadedCommit === fixSha,
        summary: 'post-upgrade fault probe passed',
      }),
    })

    expect(appliedRow?.id).toBe(upgradeId)
    expect(appliedRow?.status).toBe('APPLIED')
    expect(appliedRow?.to_digest).toBe(bundle2.manifest.runtime_digest)
    expect(appliedRow?.verification_evidence?.fault_probe).toEqual({
      status: 'passed',
      summary: 'post-upgrade fault probe passed',
    })
    expect(migrationsSeen).toBe(1)
    expect(lstatSync(currentSymlink).isSymbolicLink()).toBe(true)
    expect(resolve(readlinkSync(currentSymlink))).toBe(
      resolve(join(installRoot, 'releases', 'v0.9.0-rc.2')),
    )

    // 审计事件完整性 + findLatestVerifiedAppliedUpgradeForIncident 可查
    const events = await listRuntimeUpgradeEvents(upgradeId)
    expect(events.map((e) => e.type)).toEqual([
      'RuntimeUpgradeRequested',
      'RuntimeUpgradePreflightStarted',
      'RuntimeUpgradeDraining',
      'RuntimeUpgradeApplying',
      'RuntimeUpgradeMigrating',
      'RuntimeUpgradeVerifying',
      'RuntimeUpgradeApplied',
    ])
    const receipt = await findLatestVerifiedAppliedUpgradeForIncident({
      incidentId: seeded.incidentId,
      component: 'keel',
      fixMergeSha: fixSha,
    })
    expect(receipt?.toDigest).toBe(bundle2.manifest.runtime_digest)

    // 从 worker_health + 磁盘读取真实实载身份后对账 systemic incident -> 原工单恢复为 READY！
    const liveHealth = await waitForWorkerHealth(bundle2.manifest.runtime_digest)
    expect(liveHealth.pid).toBeGreaterThan(0)

    const reconcileRes = await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: gw.issueGateway,
      pullRequestStates: gw.pullRequestStates,
      requiredChecks: gw.requiredChecks,
      componentVersions: {
        keel: '0.9.0-rc.2',
        keelCommit: fixSha,
        keelDigest: bundle2.manifest.runtime_digest,
        keelSourceRepo: repoUrl,
        keelIncludedMergeShas: [fixSha],
        keelManifestStatus: 'verified',
      },
      healingConfig: {
        targetRepos: {
          keel: { repoId: seeded.targetRepoId, remoteUrl: repoUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      systemicFaultProbe: async (p) => ({
        passed: true,
        summary: 'repro verified after real child reload',
        checkedAt: p.now,
      }),
      now: new Date().toISOString(),
    })
    expect(reconcileRes?.kind).toBe('systemic_reconciled')

    const taskAfter = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
        seeded.brokenTaskId,
      ]),
    )
    expect(taskAfter.rows[0]?.status).toBe('READY')
  })

  it('3. 故障注入 1 & 2：篡改归档 SHA-256 与不可逆迁移在排空前直接 REJECTED（不杀旧服务）', async () => {
    const installRoot = await mkdtemp(join(tmpdir(), 'keel-upg-preflight-reject-'))
    const releasesInbox = join(installRoot, 'inbox')
    const currentSymlink = join(installRoot, 'current')
    tempDirs.push(installRoot)

    const oldSha = '3'.repeat(40)
    const fixSha = '4'.repeat(40)
    const repoUrl = 'https://github.com/jionpz/keel.git'
    const v1Dir = join(installRoot, 'releases', 'v0.9.0-rc.1')
    await mkdir(v1Dir, { recursive: true })
    await writeFile(join(v1Dir, 'VERSION'), 'v0.9.0-rc.1\n')
    await writeFile(
      join(v1Dir, 'package.json'),
      JSON.stringify({ name: 'keel', version: '0.9.0-rc.1' }),
    )
    await symlink(v1Dir, currentSymlink)

    // 故障 1：不可逆迁移（含 DROP COLUMN）
    const unsafeBundle = await createTarballBundle({
      releasesOutDir: releasesInbox,
      tag: 'v0.9.0-rc.2',
      packageVersion: '0.9.0-rc.2',
      sourceCommit: fixSha,
      sourceRepo: repoUrl,
      includedMergeShas: [fixSha],
      extraMigration: {
        filename: '1000000000050_drop_col.sql',
        sql: '-- Up Migration\nALTER TABLE repo DROP COLUMN issue_label;\n',
      },
    })
    tempDirs.push(unsafeBundle.stageRoot)

    const policyPath = join(installRoot, 'policy.json')
    await writeFile(
      policyPath,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-strict',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: [installRoot],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: [releasesInbox],
          },
        ],
        drain_timeout_seconds: 10,
        health_timeout_seconds: 10,
        max_attempts_per_incident: 2,
        cooldown_seconds: 60,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )

    const channel = createAuthorizedUpgradeChannel({
      policyFilePath: policyPath,
      installRoot,
      autoExecute: true,
    })
    const seeded1 = await seedIncidentAndTicket({ fixMergeSha: fixSha })
    const resIrrev = await channel.requestUpgrade({
      incidentId: seeded1.incidentId,
      component: 'keel',
      targetRepoId: seeded1.targetRepoId,
      targetRemoteUrl: repoUrl,
      rootCauseCode: 'keel.verify.upgrade_test',
      requiredVersion: '0.9.0-rc.2',
      requiredCapability: null,
      mergeSha: fixSha,
      fixPrNumber: 407,
      currentVersion: '0.9.0-rc.1',
      now: new Date().toISOString(),
    })
    expect(resIrrev.status).toBe('rejected')
    expect(resIrrev.auditRef).toBe('auth:IRREVERSIBLE_MIGRATION_BLOCKED')
    expect(resIrrev.detail).toContain('不可逆数据库迁移')

    // 故障 2：归档在入队之后、PREFLIGHT 执行前被篡改 -> PREFLIGHT 直接 REJECTED 且绝不触发 drain
    const safeSha = '5'.repeat(40)
    const cleanBundle = await createTarballBundle({
      releasesOutDir: join(installRoot, 'inbox-tamper'),
      tag: 'v0.9.0-rc.3',
      packageVersion: '0.9.0-rc.3',
      sourceCommit: safeSha,
      sourceRepo: repoUrl,
      includedMergeShas: [safeSha],
    })
    tempDirs.push(cleanBundle.stageRoot)

    const tamperedUpgradeId = await asOwner(async (c) => {
      const enq = await enqueueRuntimeUpgradeInTx(c, {
        idempotencyKey: `tamper-${randomUUID()}`,
        incidentId: seeded1.incidentId,
        component: 'keel',
        targetRepoId: seeded1.targetRepoId,
        targetRepoAuthority: 'github.com/jionpz/keel',
        fixPrNumber: 408,
        fixMergeSha: safeSha,
        fromVersion: '0.9.0-rc.1',
        fromCommit: oldSha,
        fromDigest: null,
        toVersion: cleanBundle.manifest.package_version,
        toCommit: cleanBundle.manifest.source_commit,
        toDigest: cleanBundle.manifest.runtime_digest,
        artifactRef: cleanBundle.archivePath,
        artifactSha256: cleanBundle.archiveSha256,
        authorizationPolicyId: 'owner-strict',
        authorizationDigest: 'sha256:' + '9'.repeat(64),
        rollbackSnapshot: { previous_target: v1Dir },
        actor: 'test',
        now: new Date().toISOString(),
      })
      return enq.kind === 'active_conflict' ? enq.activeRow.id : enq.row.id
    })

    // 篡改 .tar.gz 内容
    await writeFile(cleanBundle.archivePath, Buffer.from('corrupted-tarball-bytes'))
    let drainCalled = false
    const tamperRun = await executeRuntimeUpgradeRun(tamperedUpgradeId, {
      policyFilePath: policyPath,
      installRoot,
      findCandidate: async () => ({
        manifest: cleanBundle.manifest,
        archivePath: cleanBundle.archivePath,
        archiveSha256: sha256FileHex(cleanBundle.archivePath),
      }),
      signalServiceDrain: async () => {
        drainCalled = true
      },
    })
    expect(tamperRun?.status).toBe('REJECTED')
    expect(drainCalled).toBe(false)
  })

  it('4. 故障注入 3：新版启动崩溃/超时 -> 自动回滚并验证恢复旧版 + 目标隔离防无限升级死循环', async () => {
    const installRoot = await mkdtemp(join(tmpdir(), 'keel-upg-rollback-'))
    const releasesInbox = join(installRoot, 'inbox')
    const currentSymlink = join(installRoot, 'current')
    tempDirs.push(installRoot)

    const oldSha = '6'.repeat(40)
    const fixSha = '7'.repeat(40)
    const repoUrl = 'https://github.com/jionpz/keel.git'

    const bundle1 = await createTarballBundle({
      releasesOutDir: releasesInbox,
      tag: 'v0.9.0-rc.1',
      packageVersion: '0.9.0-rc.1',
      sourceCommit: oldSha,
      sourceRepo: repoUrl,
      includedMergeShas: [oldSha],
    })
    const bundle2 = await createTarballBundle({
      releasesOutDir: releasesInbox,
      tag: 'v0.9.0-rc.2',
      packageVersion: '0.9.0-rc.2',
      sourceCommit: fixSha,
      sourceRepo: repoUrl,
      includedMergeShas: [fixSha],
    })
    tempDirs.push(bundle1.stageRoot, bundle2.stageRoot)

    const v1Dir = join(installRoot, 'releases', 'v0.9.0-rc.1')
    await mkdir(join(installRoot, 'releases'), { recursive: true })
    await execFileAsync('tar', ['-xzf', bundle1.archivePath, '-C', join(installRoot, 'releases')])
    await execFileAsync('mv', [join(installRoot, 'releases', 'keel'), v1Dir])
    await symlink(v1Dir, currentSymlink)

    const policyPath = join(installRoot, 'policy.json')
    await writeFile(
      policyPath,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-rb',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: [installRoot],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: [releasesInbox],
          },
        ],
        drain_timeout_seconds: 5,
        health_timeout_seconds: 3,
        max_attempts_per_incident: 2,
        cooldown_seconds: 300,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )

    const childV1 = await spawnServiceWorker(v1Dir, 'healthy')
    spawnedChildren.push(childV1)
    await waitForWorkerHealth(bundle1.manifest.runtime_digest)

    const seeded = await seedIncidentAndTicket({
      fixMergeSha: fixSha,
      targetRepoAuthority: repoUrl,
      fixMergedReady: true,
    })

    const channel = createAuthorizedUpgradeChannel({
      policyFilePath: policyPath,
      installRoot,
      autoExecute: true,
      drainPollIntervalMs: 30,
      healthPollIntervalMs: 30,
      runMigrations: async () => undefined,
      // 新版以 crash 模式启动，必然健康超时并触发自动回滚重起 v1 验证恢复！
      startService: async ({ installDir }) => {
        const targetResolved = resolve(readlinkSync(currentSymlink))
        const mode = targetResolved === resolve(v1Dir) ? 'healthy' : 'crash'
        const proc = await spawnServiceWorker(installDir, mode)
        spawnedChildren.push(proc)
        return proc.pid === undefined ? {} : { pid: proc.pid }
      },
    })

    const out1 = await channel.requestUpgrade({
      incidentId: seeded.incidentId,
      component: 'keel',
      targetRepoId: seeded.targetRepoId,
      targetRemoteUrl: repoUrl,
      rootCauseCode: 'keel.verify.upgrade_test',
      requiredVersion: '0.9.0-rc.2',
      requiredCapability: null,
      mergeSha: fixSha,
      fixPrNumber: 409,
      currentVersion: '0.9.0-rc.1',
      now: new Date().toISOString(),
    })
    expect(out1.status).toBe('rolled_back')
    expect(out1.rollbackVerified).toBe(true)
    expect(resolve(readlinkSync(currentSymlink))).toBe(resolve(v1Dir))

    // 验证已隔离坏 digest，第二次同目标不会再触发无限升级循环！
    expect(
      await isUpgradeTargetQuarantined({
        component: 'keel',
        fixMergeSha: fixSha,
        toDigest: bundle2.manifest.runtime_digest,
      }),
    ).toBe(true)
    const out2 = await channel.requestUpgrade({
      idempotencyKey: `retry-same-bad-${randomUUID()}`,
      incidentId: seeded.incidentId,
      component: 'keel',
      targetRepoId: seeded.targetRepoId,
      targetRemoteUrl: repoUrl,
      rootCauseCode: 'keel.verify.upgrade_test',
      requiredVersion: '0.9.0-rc.2',
      requiredCapability: null,
      mergeSha: fixSha,
      fixPrNumber: 409,
      currentVersion: '0.9.0-rc.1',
      now: new Date().toISOString(),
    })
    expect(out2.status).toBe('rejected')
    expect(out2.auditRef).toBe('auth:TARGET_QUARANTINED')

    // 系统级故障协调器累计 failure 达到 max_recovery_failures=2 后隔离退出（无无限死循环）
    const gw = makeFakeGitHubGateways({ issueNumber: 388, prNumber: 409, mergeSha: fixSha })
    const rec1 = await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: gw.issueGateway,
      pullRequestStates: gw.pullRequestStates,
      requiredChecks: gw.requiredChecks,
      componentVersions: { keel: '0.9.0-rc.1' },
      upgradeChannel: channel,
      healingConfig: {
        targetRepos: {
          keel: { repoId: seeded.targetRepoId, remoteUrl: repoUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      now: new Date().toISOString(),
    })
    expect(rec1?.kind).toBe('systemic_deployment_pending')

    const rec2 = await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: gw.issueGateway,
      pullRequestStates: gw.pullRequestStates,
      requiredChecks: gw.requiredChecks,
      componentVersions: { keel: '0.9.0-rc.1' },
      upgradeChannel: channel,
      healingConfig: {
        targetRepos: {
          keel: { repoId: seeded.targetRepoId, remoteUrl: repoUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      now: new Date().toISOString(),
    })
    expect(rec2?.kind).toBe('systemic_isolated')
    const pausedTask = await asOwner((c) =>
      c.query<{ last_error: string | null }>(
        'SELECT last_error FROM managed_ticket_task WHERE id=$1',
        [seeded.brokenTaskId],
      ),
    )
    expect(pausedTask.rows[0]?.last_error).toContain('SYSTEMIC_ISOLATED:')
  })

  it.each([
    {
      name: '未配置',
      probe: undefined,
      status: 'APPLIED',
      evidence: { status: 'not_configured' },
    },
    {
      name: '失败',
      probe: async () => ({ passed: false, summary: '故障仍可复现' }),
      status: 'ROLLED_BACK',
      evidence: { status: 'failed', summary: '故障仍可复现' },
    },
    {
      name: '执行异常',
      probe: async () => {
        throw new Error('故障探针执行中断')
      },
      status: 'ROLLED_BACK',
      evidence: { status: 'failed', summary: '故障探针执行中断' },
    },
  ])('重启对账记录故障探针结果 $name', async ({ probe, status, evidence }) => {
    const fixSha = '9'.repeat(40)
    const digest = `sha256:${'b'.repeat(64)}`
    const seeded = await seedIncidentAndTicket({ fixMergeSha: fixSha, fixMergedReady: true })
    const queued = await asOwner((c) =>
      enqueueRuntimeUpgradeInTx(c, {
        idempotencyKey: `reconcile-probe-${randomUUID()}`,
        incidentId: seeded.incidentId,
        component: 'keel',
        targetRepoId: seeded.targetRepoId,
        targetRepoAuthority: 'github.com/jionpz/keel',
        fixMergeSha: fixSha,
        fromVersion: '0.9.0-rc.1',
        toVersion: '0.9.0-rc.2',
        toCommit: fixSha,
        toDigest: digest,
        artifactRef: 'test-candidate.tar.gz',
        artifactSha256: 'e'.repeat(64),
        authorizationPolicyId: 'p1',
        authorizationDigest: `sha256:${'d'.repeat(64)}`,
        actor: 'test',
        now: BASE_TS,
      }),
    )
    expect(queued.kind).toBe('created')
    const upgradeId = queued.kind === 'created' ? queued.row.id : ''
    await asOwner((c) =>
      c.query(
        `UPDATE managed_runtime_upgrade
         SET status='UNCERTAIN', lease_token=NULL, lease_until=NULL,
             rollback_snapshot='{"previous_target":"test-previous-release"}'::jsonb
         WHERE id=$1`,
        [upgradeId],
      ),
    )

    const reconciled = await reconcileUncertainUpgrades({
      ...(probe === undefined ? {} : { runFaultProbe: probe }),
      restoreRollback: async () => ({ restored: true, detail: 'test rollback' }),
      probeHealth: async () => ({
        healthy: true,
        loadedDigest: digest,
        loadedCommit: fixSha,
        loadedVersion: '0.9.0-rc.2',
      }),
    })

    expect(reconciled.find((row) => row.id === upgradeId)?.status).toBe(status)
    const recorded = (await getRuntimeUpgradeById(upgradeId))?.verification_evidence
    expect(recorded?.fault_probe).toEqual(evidence)
    expect(recorded).not.toHaveProperty('probe_summary')
  })

  it('默认健康探针拒绝陈旧心跳或缺少 keel-service 锁的实载', async () => {
    const fixSha = '7'.repeat(40)
    const digest = `sha256:${'c'.repeat(64)}`
    const seeded = await seedIncidentAndTicket({ fixMergeSha: fixSha, fixMergedReady: true })
    const serviceLock = await acquireResidentLock('keel-service')
    expect(serviceLock).not.toBeNull()
    if (serviceLock === null) throw new Error('测试需要持有 keel-service 锁')

    async function enqueueUncertain(idempotencyKey: string): Promise<string> {
      const queued = await asOwner((c) =>
        enqueueRuntimeUpgradeInTx(c, {
          idempotencyKey,
          incidentId: seeded.incidentId,
          component: 'keel',
          targetRepoId: seeded.targetRepoId,
          targetRepoAuthority: 'github.com/jionpz/keel',
          fixMergeSha: fixSha,
          fromVersion: '0.9.0-rc.1',
          toVersion: '0.9.0-rc.2',
          toCommit: fixSha,
          toDigest: digest,
          artifactRef: `/tmp/${idempotencyKey}.tar.gz`,
          artifactSha256: 'c'.repeat(64),
          authorizationPolicyId: 'p1',
          authorizationDigest: 'sha256:' + 'd'.repeat(64),
          actor: 'test',
          now: BASE_TS,
        }),
      )
      expect(queued.kind).toBe('created')
      const id = queued.kind === 'created' ? queued.row.id : ''
      await asOwner((c) =>
        c.query(
          `UPDATE managed_runtime_upgrade
           SET status='UNCERTAIN', lease_token=NULL, lease_until=NULL,
               rollback_snapshot='{"previous_target":"/tmp/previous-release"}'::jsonb
           WHERE id=$1`,
          [id],
        ),
      )
      return id
    }

    async function writeServiceHealth(lastSeenAt: string): Promise<void> {
      await asOwner((c) =>
        c.query(
          `INSERT INTO worker_health(name,last_seen_at,status,pid,checkpoint)
           VALUES ('service',$1,'RUNNING',12345,$2::jsonb)
           ON CONFLICT (name) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at,
             status=EXCLUDED.status,pid=EXCLUDED.pid,checkpoint=EXCLUDED.checkpoint`,
          [
            lastSeenAt,
            JSON.stringify({
              runtime: {
                version: '0.9.0-rc.2',
                source_commit: fixSha,
                runtime_digest: digest,
                manifest_status: 'verified',
              },
            }),
          ],
        ),
      )
    }

    try {
      const staleId = await enqueueUncertain(`stale-heartbeat-${randomUUID()}`)
      await writeServiceHealth(new Date(Date.now() - 31_000).toISOString())
      const staleResult = await reconcileUncertainUpgrades({
        installRoot: '/opt',
        restoreRollback: async () => ({ restored: true, detail: 'test rollback' }),
      })
      expect(staleResult.find((row) => row.id === staleId)?.status).toBe('ROLLED_BACK')

      await serviceLock.release()
      const noLockId = await enqueueUncertain(`no-service-lock-${randomUUID()}`)
      await writeServiceHealth(new Date().toISOString())
      const noLockResult = await reconcileUncertainUpgrades({
        installRoot: '/opt',
        restoreRollback: async () => ({ restored: true, detail: 'test rollback' }),
      })
      expect(noLockResult.find((row) => row.id === noLockId)?.status).toBe('ROLLED_BACK')
    } finally {
      await serviceLock.release()
    }
  })

  it('5. 故障注入 4, 5, 6：并发升级去重互斥、UNCERTAIN/DRAINING 重启对账、策略缺失/撤销安全等待且不阻塞兄弟工单', async () => {
    const fixSha = '8'.repeat(40)
    const digest = `sha256:${'a'.repeat(64)}`
    const seeded = await seedIncidentAndTicket({
      fixMergeSha: fixSha,
      withSiblingReady: true,
      fixMergedReady: true,
    })

    const upgrade = {
      idempotencyKey: randomUUID(),
      incidentId: seeded.incidentId,
      component: 'keel' as const,
      targetRepoId: seeded.targetRepoId,
      targetRepoAuthority: 'github.com/jionpz/keel',
      fixMergeSha: fixSha,
      fromVersion: '0.9.0-rc.1',
      toVersion: '0.9.0-rc.2',
      toCommit: fixSha,
      toDigest: digest,
      artifactRef: '/tmp/fake-a.tar.gz',
      artifactSha256: 'c'.repeat(64),
      authorizationPolicyId: 'p1',
      authorizationDigest: `sha256:${'d'.repeat(64)}`,
      actor: 'test',
      now: BASE_TS,
    }
    // 保持首个请求未提交，直到数据库确认竞争者已在等待其事务。
    let contenders = Promise.resolve<PromiseSettledResult<EnqueueRuntimeUpgradeResult>[]>([])
    const first = await asRole('keel_control', async (c) => {
      const result = await enqueueRuntimeUpgradeInTx(c, upgrade)
      contenders = Promise.allSettled(
        [upgrade.idempotencyKey, randomUUID()].map((idempotencyKey) =>
          asRole('keel_control', (other) =>
            enqueueRuntimeUpgradeInTx(other, { ...upgrade, idempotencyKey }),
          ),
        ),
      )
      await vi.waitFor(
        async () => {
          const blocked = await c.query(
            `SELECT EXISTS (SELECT 1 FROM pg_locks
           WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`,
          )
          expect(blocked.rows[0]?.waiting).toBe(true)
        },
        { timeout: 10_000 },
      )
      return result
    })
    expect(first.kind).toBe('created')
    if (first.kind !== 'created') throw new Error('首个升级请求应创建记录')
    const firstId = first.row.id
    expect(await contenders).toMatchObject([
      { status: 'fulfilled', value: { kind: 'existing_idempotent', row: { id: firstId } } },
      { status: 'fulfilled', value: { kind: 'active_conflict', activeRow: { id: firstId } } },
    ])
    expect((await listRuntimeUpgradeEvents(firstId)).map((event) => event.type)).toEqual([
      'RuntimeUpgradeRequested',
    ])

    // 故障 5：模拟断电/重启后 UNCERTAIN 记录（新版已在运行且探针通过 -> 直接收敛 APPLIED 不重复安装）
    await asOwner((c) =>
      c.query(
        `UPDATE managed_runtime_upgrade
         SET status='UNCERTAIN', lease_token=NULL, lease_until=NULL, rollback_snapshot='{"previous_target":"/opt/v1"}'::jsonb
         WHERE id=$1`,
        [firstId],
      ),
    )
    let installedAgain = false
    const reconciled = await reconcileUncertainUpgrades({
      installRoot: '/opt',
      installArtifact: async () => {
        installedAgain = true
      },
      probeHealth: async () => ({
        healthy: true,
        loadedDigest: digest,
        loadedCommit: fixSha,
        loadedVersion: '0.9.0-rc.2',
      }),
      runFaultProbe: async () => ({ passed: true, summary: 'reconcile ok' }),
    })
    expect(installedAgain).toBe(false)
    expect(reconciled.find((r) => r.id === firstId)?.status).toBe('APPLIED')
    expect((await getRuntimeUpgradeById(firstId))?.verification_evidence?.fault_probe).toEqual({
      status: 'passed',
      summary: 'reconcile ok',
    })

    // 再测试 DRAINING 中途断电（租约已过期）-> 对账走 verified rollback 并结案为 ROLLED_BACK
    const drainCrashRow = await asOwner((c) =>
      enqueueRuntimeUpgradeInTx(c, {
        idempotencyKey: `drain-crash-${randomUUID()}`,
        incidentId: seeded.incidentId,
        component: 'keel',
        targetRepoId: seeded.targetRepoId,
        targetRepoAuthority: 'github.com/jionpz/keel',
        fixMergeSha: fixSha,
        toVersion: '0.9.0-rc.2',
        toCommit: fixSha,
        toDigest: digest,
        artifactRef: '/tmp/fake.tar.gz',
        artifactSha256: 'c'.repeat(64),
        authorizationPolicyId: 'p1',
        authorizationDigest: 'sha256:' + 'd'.repeat(64),
        rollbackSnapshot: { previous_target: '/opt/keel/releases/v0.9.0-rc.1' },
        actor: 'test',
        now: BASE_TS,
      }),
    )
    expect(drainCrashRow.kind).toBe('created')
    const drainCrashId = drainCrashRow.kind === 'created' ? drainCrashRow.row.id : ''
    await asOwner((c) =>
      c.query(
        `UPDATE managed_runtime_upgrade SET status='DRAINING', lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [drainCrashId],
      ),
    )
    const drainReconciled = await reconcileUncertainUpgrades({
      installRoot: '/opt/keel',
      restoreRollback: async () => ({ restored: true, detail: 'v1 verified after draining crash' }),
    })
    expect(drainReconciled.find((r) => r.id === drainCrashId)?.status).toBe('ROLLED_BACK')
    expect((await getRuntimeUpgradeById(drainCrashId))?.rollback_verified).toBe(true)

    // 故障 6：策略缺失或已撤销（enabled=false）-> 停留在 FIX_MERGED_PENDING_DEPLOY 且无阻塞兄弟工单
    const dir = await mkdtemp(join(tmpdir(), 'keel-upg-policy-revoke-'))
    tempDirs.push(dir)
    const missingFile = join(dir, 'nonexistent-policy.json')
    expect(loadRuntimeUpgradePolicyFromFile(missingFile)).toBeNull()

    const revokedFile = join(dir, 'revoked-policy.json')
    await writeFile(
      revokedFile,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-revoked',
        enabled: false,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: ['/opt/keel'],
        trusted_release_sources: [{ component: 'keel', repo_authority: 'github.com/jionpz/keel' }],
        drain_timeout_seconds: 30,
        health_timeout_seconds: 30,
        max_attempts_per_incident: 2,
        cooldown_seconds: 300,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )
    const revokedChannel = createAuthorizedUpgradeChannel({ policyFilePath: revokedFile })
    const gw = makeFakeGitHubGateways({ issueNumber: 388, prNumber: 410, mergeSha: fixSha })
    // 先测未配置 upgradeChannel（策略文件缺失场景）-> 保持待部署并明确指派给 repository_owner
    const missingPolicyRes = await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: gw.issueGateway,
      pullRequestStates: gw.pullRequestStates,
      requiredChecks: gw.requiredChecks,
      componentVersions: { keel: '0.9.0-rc.1' },
      healingConfig: {
        targetRepos: {
          keel: { repoId: seeded.targetRepoId, remoteUrl: seeded.targetRemoteUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      now: new Date().toISOString(),
    })
    expect(missingPolicyRes?.kind).toBe('systemic_deployment_pending')
    const waitEv = await asOwner((c) =>
      c.query<{ payload: { pending_deploy_guidance?: { owner?: string } } }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedSupervisorSystemicDeploymentPending'
         ORDER BY seq DESC LIMIT 1`,
        [seeded.brokenTaskId],
      ),
    )
    expect(waitEv.rows[0]?.payload?.pending_deploy_guidance?.owner).toBe('repository_owner')

    // 再测显式撤销策略（enabled=false）-> 同样保持 FIX_MERGED_PENDING_DEPLOY 且不阻塞兄弟工单
    const pendingRes = await reconcileSystemicIncidents({
      pageSize: 10,
      issueGateway: gw.issueGateway,
      pullRequestStates: gw.pullRequestStates,
      requiredChecks: gw.requiredChecks,
      componentVersions: { keel: '0.9.0-rc.1' },
      upgradeChannel: revokedChannel,
      healingConfig: {
        targetRepos: {
          keel: { repoId: seeded.targetRepoId, remoteUrl: seeded.targetRemoteUrl, enabled: true },
        },
        probeBackoffBaseMs: 0,
      },
      now: new Date().toISOString(),
    })
    expect(pendingRes?.kind).toBe('systemic_deployment_pending')
    const siblingRow = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
        seeded.siblingTaskId!,
      ]),
    )
    expect(siblingRow.rows[0]?.status).toBe('READY')
  })
})
