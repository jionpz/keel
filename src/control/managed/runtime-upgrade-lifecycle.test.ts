import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readlinkSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asOwner, closePool } from '../../fact/db.js'
import {
  acquireResidentLock,
  RESIDENT_LOCK_CLASS_ID,
  RESIDENT_LOCK_OBJ_IDS,
} from '../../fact/resident-lock.js'
import type { ReleaseManifest } from '../../generated/managed.js'
import {
  buildReleaseManifest,
  sha256FileHex,
  verifyInstalledReleaseManifest,
} from '../../shared/release-manifest.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { enqueueActionIntent } from './action-store.js'
import { executeRuntimeUpgradeRun, reconcileUncertainUpgrades } from './runtime-upgrade-executor.js'
import { enqueueRuntimeUpgradeInTx, getRuntimeUpgradeById } from './runtime-upgrade-store.js'
import { reconcileSystemicIncidents } from './systemic-healing-store.js'
import { createManagedTicketTask } from './ticket-runtime.js'
import { claimManagedTicketTask } from './ticket-store.js'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const execFileAsync = promisify(execFile)
const REPO_ROOT = process.cwd()
const NOW = '2026-12-08T18:00:00.000Z'

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function waitUntil(
  label: string,
  pred: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await new Promise((r) => setTimeout(r, 60))
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}`)
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string })?.code === 'EPERM'
  }
}

async function serviceLockHolderPids(): Promise<number[]> {
  return asOwner(async (c) => {
    const r = await c.query<{ pids: number[] }>(
      `SELECT ARRAY(
         SELECT pid FROM pg_locks
         WHERE locktype='advisory'
           AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
           AND classid=$1::oid AND objid=$2::oid AND objsubid=2
           AND mode='ExclusiveLock' AND granted
       ) AS pids`,
      [RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS['keel-service']],
    )
    return r.rows[0]?.pids ?? []
  })
}

async function buildSignedBundle(input: {
  readonly baseDir: string
  readonly distDir: string
  readonly tag: string
  readonly version: string
  readonly commit: string
  readonly extraMigrationSql?: { readonly filename: string; readonly sql: string }
  readonly omitLockBackendPidInMarker?: boolean
}): Promise<{
  readonly stageDir: string
  readonly archivePath: string
  readonly archiveSha256: string
  readonly manifest: ReleaseManifest
}> {
  const stageRoot = join(input.baseDir, `stage-${input.tag}`)
  const keelDir = join(stageRoot, 'keel')
  await mkdir(keelDir, { recursive: true })
  const pkgRaw = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >
  await writeFile(
    join(keelDir, 'package.json'),
    JSON.stringify({ ...pkgRaw, version: input.version }, null, 2),
  )
  await cp(join(REPO_ROOT, 'pnpm-lock.yaml'), join(keelDir, 'pnpm-lock.yaml'))
  await cp(join(REPO_ROOT, 'config'), join(keelDir, 'config'), { recursive: true })
  await cp(join(REPO_ROOT, 'migrations'), join(keelDir, 'migrations'), { recursive: true })
  await cp(input.distDir, join(keelDir, 'dist'), { recursive: true })
  if (input.extraMigrationSql !== undefined) {
    await writeFile(
      join(keelDir, 'migrations', input.extraMigrationSql.filename),
      input.extraMigrationSql.sql,
    )
  }
  await writeFile(join(keelDir, 'SOURCE_COMMIT'), `${input.commit}\n`)
  await writeFile(join(keelDir, 'VERSION'), `${input.tag}\n`)
  if (input.omitLockBackendPidInMarker) {
    // 为不同构建产出区分 digest
    await writeFile(join(keelDir, 'config', 'release-flavor.txt'), 'legacy-pre-418\n')
  }

  const built = buildReleaseManifest({
    stageDir: keelDir,
    tag: input.tag,
    packageVersion: input.version,
    releaseChannel: 'candidate',
    sourceRepo: 'github.com/jionpz/keel',
    sourceBranch: 'main',
    sourceCommit: input.commit,
    includedMergeShas: [input.commit],
    builtAt: NOW,
    nodeEngine: process.version,
    packageManager: 'pnpm@10.0.0',
  })
  if (!built.ok) throw new Error(`manifest build failed: ${built.error.detail}`)
  const unsigned = built.value
  await writeFile(join(keelDir, 'RELEASE_MANIFEST.json'), `${JSON.stringify(unsigned, null, 2)}\n`)
  const archivePath = join(input.baseDir, `keel-${input.tag}.tar.gz`)
  await execFileAsync('tar', ['-C', stageRoot, '-czf', archivePath, 'keel'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  const archiveSha256 = sha256FileHex(archivePath)
  const fullBuilt = buildReleaseManifest({
    stageDir: keelDir,
    tag: input.tag,
    packageVersion: input.version,
    releaseChannel: 'candidate',
    sourceRepo: 'github.com/jionpz/keel',
    sourceBranch: 'main',
    sourceCommit: input.commit,
    includedMergeShas: [input.commit],
    builtAt: unsigned.built_at,
    nodeEngine: process.version,
    packageManager: 'pnpm@10.0.0',
    archive: {
      filename: `keel-${input.tag}.tar.gz`,
      sha256: archiveSha256,
      size_bytes: statSync(archivePath).size,
    },
  })
  if (!fullBuilt.ok) throw new Error(`external manifest build failed: ${fullBuilt.error.detail}`)
  const manifest: ReleaseManifest = fullBuilt.value
  await writeFile(
    join(input.baseDir, `keel-${input.tag}.manifest.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  return { stageDir: keelDir, archivePath, archiveSha256, manifest }
}

async function installTarballWithNodeModules(input: {
  readonly archivePath: string
  readonly manifest: ReleaseManifest
  readonly targetDir: string
  readonly currentSymlink: string
}): Promise<void> {
  const stageParent = join(dirname(input.targetDir), `.stage-${randomUUID().slice(0, 8)}`)
  await mkdir(stageParent, { recursive: true })
  try {
    await execFileAsync('tar', ['-xzf', input.archivePath, '-C', stageParent])
    const extracted = join(stageParent, 'keel')
    const check = verifyInstalledReleaseManifest(extracted, input.manifest)
    if (check.status !== 'verified') {
      throw new Error(`解压校验失败: ${JSON.stringify(check)}`)
    }
    rmSync(input.targetDir, { recursive: true, force: true })
    renameSync(extracted, input.targetDir)
    await symlink(join(REPO_ROOT, 'node_modules'), join(input.targetDir, 'node_modules'))
    const tempLink = `${input.currentSymlink}.next-${randomUUID().slice(0, 8)}`
    await symlink(input.targetDir, tempLink)
    renameSync(tempLink, input.currentSymlink)
  } finally {
    rmSync(stageParent, { recursive: true, force: true })
  }
}

async function seedIncidentForLifecycle(input: {
  readonly fixMergeSha: string
  readonly rootCauseCode?: string
  readonly requiredCapability?: string | null
  readonly fixProbeHint?: string | null
  readonly issueNumber?: number
}) {
  const targetRepoId = randomUUID()
  const originRepoId = randomUUID()
  const taskId = randomUUID()
  const incidentId = randomUUID()
  const issueNum = input.issueNumber ?? 41801
  const targetUrl = 'https://github.com/jionpz/keel.git'
  const originUrl = `https://github.com/acme/app-${originRepoId.slice(0, 8)}.git`

  const worktreeBase = await mkdtemp(join(tmpdir(), 'keel-418-wt-'))
  await execFileAsync('git', ['init', '-b', 'main', worktreeBase])
  await execFileAsync('git', ['-C', worktreeBase, 'config', 'user.name', 'Keel'])
  await execFileAsync('git', ['-C', worktreeBase, 'config', 'user.email', 'keel@example.test'])
  await writeFile(join(worktreeBase, 'README.md'), 'hi\n')
  await execFileAsync('git', ['-C', worktreeBase, 'add', '.'])
  await execFileAsync('git', ['-C', worktreeBase, 'commit', '-m', 'init'])
  const headSha = (
    await execFileAsync('git', ['-C', worktreeBase, 'rev-parse', 'HEAD'])
  ).stdout.trim()

  const routePkg = fixtureRoutePackage()
  let resolvedTargetRepoId: string = targetRepoId
  await asOwner(async (c) => {
    const existingTarget = await c.query<{ id: string }>(
      'SELECT id FROM repo WHERE remote_url=$1 LIMIT 1',
      [targetUrl],
    )
    if (existingTarget.rows[0]?.id !== undefined) {
      resolvedTargetRepoId = existingTarget.rows[0].id
    } else {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path)
         VALUES ($1,'github',$2,'main',NULL)`,
        [targetRepoId, targetUrl],
      )
    }
    await c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path)
       VALUES ($1,'github',$2,'main',$3)`,
      [originRepoId, originUrl, worktreeBase],
    )
    await c.query(
      `INSERT INTO managed_package(digest, body)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (digest) DO NOTHING`,
      [routePkg.content_digest, JSON.stringify(routePkg)],
    )
    const waitHandoff = JSON.stringify({
      supervision: {
        systemic_wait: {
          incident_id: incidentId,
          issue_number: issueNum,
        },
      },
    })
    await c.query(
      `INSERT INTO managed_ticket_task(
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, handoff, last_error, created_at, updated_at
       ) VALUES ($1,$2,$3,'T-418','wait fix',$4,$5,'execute','PAUSED','branch_ready',$6::jsonb,$7,now(),now())`,
      [
        taskId,
        originRepoId,
        routePkg.content_digest,
        headSha,
        worktreeBase,
        waitHandoff,
        `SYSTEMIC_ISSUE_WAIT:#${issueNum} pending fix`,
      ],
    )
    await c.query(
      `INSERT INTO managed_systemic_incident(
         id, idempotency_key, fingerprint, attribution, root_cause_code,
         origin_repo_id, target_repo_id, target_remote_url, status,
         issue_number, issue_title, issue_marker, component_fingerprint,
         required_fix_spec, affected_task_ids, recovery_failures, max_recovery_failures,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, 'keel', $4,
         $5, $6, $7, 'FIX_MERGED_PENDING_DEPLOY',
         $8, '修复自升级测试故障', $9, '{"keel":"0.10.0"}'::jsonb,
         $10::jsonb, $11::jsonb, 0, 2,
         now(), now()
       )`,
      [
        incidentId,
        `idem-${incidentId}`,
        `fp-${incidentId}`,
        input.rootCauseCode ?? 'TEST_FAULT',
        originRepoId,
        resolvedTargetRepoId,
        targetUrl,
        issueNum,
        `<!-- keel-systemic:${incidentId} -->`,
        JSON.stringify({
          component: 'keel',
          requiredVersion: '0.10.1',
          requiredCapability: input.requiredCapability ?? null,
          observedBrokenVersion: '0.10.0',
          fixProbeHint: input.fixProbeHint ?? null,
        }),
        JSON.stringify([taskId]),
      ],
    )
  })
  return {
    incidentId,
    targetRepoId: resolvedTargetRepoId,
    originRepoId,
    taskId,
    worktreeBase,
    issueNum,
    targetUrl,
  }
}

describe('#418 运行时身份绑定、存活回滚、排空自愈、Gate 4 分类与 systemd 单元', () => {
  let sharedBuildDir = ''
  let sharedDistDir = ''
  const tempDirs: string[] = []
  const trackedPids: number[] = []

  beforeAll(async () => {
    sharedBuildDir = await mkdtemp(join(tmpdir(), 'keel-418-tsc-'))
    sharedDistDir = join(sharedBuildDir, 'dist')
    await execFileAsync(
      join(REPO_ROOT, 'node_modules', '.bin', 'tsc'),
      ['-p', 'tsconfig.build.json', '--outDir', sharedDistDir],
      { cwd: REPO_ROOT },
    )
  }, 120_000)

  beforeEach(async () => {
    await asOwner((c) =>
      c.query(
        'TRUNCATE repo, managed_package, managed_runtime_upgrade, managed_systemic_incident, worker_health RESTART IDENTITY CASCADE',
      ),
    )
  })

  afterEach(async () => {
    for (const pid of trackedPids.splice(0)) {
      if (await isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // 忽略已退出
        }
      }
    }
    // 清理测试中写入服务锁 PID 之外残留
    await asOwner((c) => c.query('DROP TABLE IF EXISTS keel_test_418_additive')).catch(
      () => undefined,
    )
    await asOwner((c) =>
      c.query("DELETE FROM pgmigrations WHERE name = '1000000000999_test-418-additive'"),
    ).catch(() => undefined)
  })

  afterAll(async () => {
    if (sharedBuildDir !== '') {
      await rm(sharedBuildDir, { recursive: true, force: true }).catch(() => undefined)
    }
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await asOwner((c) =>
      c.query(
        'TRUNCATE repo, managed_package, managed_runtime_upgrade, managed_systemic_incident, worker_health RESTART IDENTITY CASCADE',
      ),
    )
    await closePool()
  })

  it('1. 实例身份绑定探针拒绝交错旧实例、锁换主、未来时间戳与死亡 PID，真实绑定放行 APPLIED', async () => {
    const fixSha = sha256('identity-fix').slice(0, 40)
    const digest = `sha256:${sha256('identity-digest')}`
    const seeded = await seedIncidentForLifecycle({ fixMergeSha: fixSha })
    const lockA = await acquireResidentLock('keel-service')
    expect(lockA).not.toBeNull()
    expect(lockA?.backendPid).toBeTypeOf('number')
    if (lockA === null || lockA.backendPid === undefined) throw new Error('missing lockA')

    const prevInstance = randomUUID()
    const newInstance = randomUUID()

    async function enqueueForVerify(key: string): Promise<string> {
      const created = await asOwner((c) =>
        enqueueRuntimeUpgradeInTx(c, {
          idempotencyKey: key,
          incidentId: seeded.incidentId,
          component: 'keel',
          targetRepoId: seeded.targetRepoId,
          targetRepoAuthority: 'github.com/jionpz/keel',
          fixMergeSha: fixSha,
          fromVersion: '0.10.0',
          toVersion: '0.10.1',
          toCommit: fixSha,
          toDigest: digest,
          artifactRef: `/tmp/${key}.tar.gz`,
          artifactSha256: 'a'.repeat(64),
          authorizationPolicyId: 'p1',
          authorizationDigest: `sha256:${'b'.repeat(64)}`,
          rollbackSnapshot: {
            previous_target: '/tmp/prev-target',
            previous_instance_id: prevInstance,
          },
          actor: 'test',
          now: NOW,
        }),
      )
      expect(created.kind).toBe('created')
      const id = created.kind === 'created' ? created.row.id : ''
      await asOwner((c) =>
        c.query(
          `UPDATE managed_runtime_upgrade SET status='VERIFYING', lease_token=NULL, lease_until=NULL WHERE id=$1`,
          [id],
        ),
      )
      return id
    }

    async function writeServiceRow(opts: {
      readonly instanceId: string
      readonly pid: number
      readonly lockBackendPid: number | null
      readonly lastSeenSql: string
      readonly startedAtSql: string
    }): Promise<void> {
      const cp = {
        pid: opts.pid,
        lock_backend_pid: opts.lockBackendPid,
        draining: false,
        runtime: {
          version: '0.10.1',
          tag: 'v0.10.1',
          source_commit: fixSha,
          runtime_digest: digest,
          manifest_status: 'verified',
        },
      }
      await asOwner((c) =>
        c.query(
          `INSERT INTO worker_health(name, last_seen_at, status, instance_id, pid, started_at, checkpoint)
           VALUES ('service', ${opts.lastSeenSql}, 'RUNNING', $1, $2, ${opts.startedAtSql}, $3::jsonb)
           ON CONFLICT (name) DO UPDATE SET
             last_seen_at=EXCLUDED.last_seen_at,
             status=EXCLUDED.status,
             instance_id=EXCLUDED.instance_id,
             pid=EXCLUDED.pid,
             started_at=EXCLUDED.started_at,
             checkpoint=EXCLUDED.checkpoint`,
          [opts.instanceId, opts.pid, JSON.stringify(cp)],
        ),
      )
    }

    try {
      // 反例 A：未来 last_seen_at（+5min）拒绝
      const futureSeenId = await enqueueForVerify(`future-seen-${randomUUID()}`)
      await writeServiceRow({
        instanceId: newInstance,
        pid: process.pid,
        lockBackendPid: lockA.backendPid,
        lastSeenSql: "now() + interval '5 minutes'",
        startedAtSql: 'now()',
      })
      const rFuture = await reconcileUncertainUpgrades({
        installRoot: '/tmp',
        restoreRollback: async () => ({ restored: true, detail: 'rejected future seen' }),
      })
      expect(rFuture.find((r) => r.id === futureSeenId)?.status).toBe('ROLLED_BACK')

      // 反例 B：未来 started_at（+5min）拒绝
      const futureStartId = await enqueueForVerify(`future-start-${randomUUID()}`)
      await writeServiceRow({
        instanceId: newInstance,
        pid: process.pid,
        lockBackendPid: lockA.backendPid,
        lastSeenSql: 'now()',
        startedAtSql: "now() + interval '5 minutes'",
      })
      const rStartFuture = await reconcileUncertainUpgrades({
        installRoot: '/tmp',
        restoreRollback: async () => ({ restored: true, detail: 'rejected future start' }),
      })
      expect(rStartFuture.find((r) => r.id === futureStartId)?.status).toBe('ROLLED_BACK')

      // 反例 C：交错旧实例心跳（instance_id 等于升级前 prevInstance）即使持锁也拒绝
      const oldInstId = await enqueueForVerify(`old-inst-${randomUUID()}`)
      await writeServiceRow({
        instanceId: prevInstance,
        pid: process.pid,
        lockBackendPid: lockA.backendPid,
        lastSeenSql: 'now()',
        startedAtSql: 'now()',
      })
      const rOldInst = await reconcileUncertainUpgrades({
        installRoot: '/tmp',
        restoreRollback: async () => ({ restored: true, detail: 'rejected prev instance' }),
      })
      expect(rOldInst.find((r) => r.id === oldInstId)?.status).toBe('ROLLED_BACK')

      // 反例 D：锁换主（checkpoint.lock_backend_pid !== pg_locks.pid）拒绝
      const wrongLockId = await enqueueForVerify(`wrong-lock-${randomUUID()}`)
      await writeServiceRow({
        instanceId: newInstance,
        pid: process.pid,
        lockBackendPid: lockA.backendPid + 999999,
        lastSeenSql: 'now()',
        startedAtSql: 'now()',
      })
      const rWrongLock = await reconcileUncertainUpgrades({
        installRoot: '/tmp',
        restoreRollback: async () => ({ restored: true, detail: 'rejected stolen lock' }),
      })
      expect(rWrongLock.find((r) => r.id === wrongLockId)?.status).toBe('ROLLED_BACK')

      // 反例 E：不存在的本地 PID 拒绝
      const deadPidId = await enqueueForVerify(`dead-pid-${randomUUID()}`)
      await writeServiceRow({
        instanceId: newInstance,
        pid: 999999,
        lockBackendPid: lockA.backendPid,
        lastSeenSql: 'now()',
        startedAtSql: 'now()',
      })
      const rDeadPid = await reconcileUncertainUpgrades({
        installRoot: '/tmp',
        restoreRollback: async () => ({ restored: true, detail: 'rejected dead pid' }),
      })
      expect(rDeadPid.find((r) => r.id === deadPidId)?.status).toBe('ROLLED_BACK')

      // 正例：真实 instance_id + 匹配的 lock_backend_pid + 存活 PID + 合法时间窗 -> 收敛 APPLIED
      const validId = await enqueueForVerify(`valid-inst-${randomUUID()}`)
      await writeServiceRow({
        instanceId: newInstance,
        pid: process.pid,
        lockBackendPid: lockA.backendPid,
        lastSeenSql: 'now()',
        startedAtSql: 'now()',
      })
      const rValid = await reconcileUncertainUpgrades({ installRoot: '/tmp' })
      expect(rValid.find((r) => r.id === validId)?.status).toBe('APPLIED')
    } finally {
      await lockA.release()
    }
  })

  it('2. Gate 4 诚实探针分类：targeted 定向探针、baseline 仅声明 SHA/工作区、requires_custom_probe 标 not_configured', async () => {
    const fixSha = sha256('gate4-fix').slice(0, 40)
    const dir = await mkdtemp(join(tmpdir(), 'keel-418-gate4-'))
    tempDirs.push(dir)

    const makeGateways = (opts: { readonly issueNumber: number; readonly prNumber: number }) => {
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
            value: { id: 1, body: '', author: 'bot', createdAt: NOW },
          }
        },
        async closeIssue() {
          return { ok: true as const, value: undefined }
        },
        async listIssueComments() {
          return { ok: true as const, value: { comments: [], truncated: false } }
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
                  mergeCommitSha: fixSha,
                  headSha: fixSha,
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
                mergeCommitSha: fixSha,
                headSha: fixSha,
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
              mergedAt: NOW,
              mergeSha: fixSha,
              closedAt: NOW,
              headSha: fixSha,
              baseBranch: 'main',
              headBranch: 'fix/gate4',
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
              headBranch: 'fix/gate4',
              baseBranch: 'main',
              headSha: input.expectedHeadSha ?? fixSha,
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

    const componentVersions = {
      keel: '0.10.1',
      keelCommit: fixSha,
      keelDigest: `sha256:${'f'.repeat(64)}`,
      keelSourceRepo: 'https://github.com/jionpz/keel.git',
      keelIncludedMergeShas: [fixSha],
      keelManifestStatus: 'verified' as const,
      capabilities: {
        db_schema: true,
        service_lock_liveness: true,
      },
    }

    // 2A: targeted DB_SCHEMA 探针实测通过
    const dbInc = await seedIncidentForLifecycle({
      fixMergeSha: fixSha,
      rootCauseCode: 'DB_SCHEMA_MISMATCH',
      requiredCapability: 'db_schema',
      issueNumber: 41811,
    })
    tempDirs.push(dbInc.worktreeBase)
    const resDb = await reconcileSystemicIncidents({
      taskId: dbInc.taskId,
      pageSize: 10,
      ...makeGateways({ issueNumber: 41811, prNumber: 418 }),
      componentVersions,
      now: NOW,
    })
    expect(resDb?.kind).toBe('systemic_reconciled')

    const dbRow = await asOwner((c) =>
      c.query<{ fix_evidence: Record<string, unknown> }>(
        'SELECT fix_evidence FROM managed_systemic_incident WHERE id=$1',
        [dbInc.incidentId],
      ),
    )
    expect(dbRow.rows[0]?.fix_evidence.probeKind).toBe('targeted')
    expect(dbRow.rows[0]?.fix_evidence.faultEliminationVerified).toBe(true)

    // 2B: targeted SERVICE_LOCK_LIVENESS 无活锁时失败阻断
    const lockInc = await seedIncidentForLifecycle({
      fixMergeSha: fixSha,
      rootCauseCode: 'SERVICE_LOCK_EXPIRED',
      requiredCapability: 'service_lock_liveness',
      issueNumber: 41812,
    })
    tempDirs.push(lockInc.worktreeBase)
    const resLock = await reconcileSystemicIncidents({
      taskId: lockInc.taskId,
      pageSize: 10,
      ...makeGateways({ issueNumber: 41812, prNumber: 418 }),
      componentVersions,
      now: NOW,
    })
    expect(resLock?.kind).toBe('systemic_recovery_blocked')

    // 2C: 通用工单无专用探针 -> baseline_workspace_and_sha（faultEliminationVerified=false），不冒充已重放原故障
    const genInc = await seedIncidentForLifecycle({
      fixMergeSha: fixSha,
      rootCauseCode: 'STAGE_DIFF_BUG',
      requiredCapability: null,
      fixProbeHint: null,
      issueNumber: 41813,
    })
    tempDirs.push(genInc.worktreeBase)
    const resGen = await reconcileSystemicIncidents({
      taskId: genInc.taskId,
      pageSize: 10,
      ...makeGateways({ issueNumber: 41813, prNumber: 418 }),
      componentVersions,
      now: NOW,
    })
    expect(resGen?.kind).toBe('systemic_reconciled')
    const genRow = await asOwner((c) =>
      c.query<{ fix_evidence: Record<string, unknown> }>(
        'SELECT fix_evidence FROM managed_systemic_incident WHERE id=$1',
        [genInc.incidentId],
      ),
    )
    expect(genRow.rows[0]?.fix_evidence.probeKind).toBe('baseline_workspace_and_sha')
    expect(genRow.rows[0]?.fix_evidence.faultEliminationVerified).toBe(false)
    expect(genRow.rows[0]?.fix_evidence.provenFacts).toEqual([
      'fix_merge_sha_valid',
      'affected_worktrees_intact',
    ])

    // 2D: requires_custom_probe 未配探针时诚实标记 not_configured 且阻断
    const customInc = await seedIncidentForLifecycle({
      fixMergeSha: fixSha,
      rootCauseCode: 'CUSTOM_PARSER_BUG',
      requiredCapability: null,
      fixProbeHint: 'requires_custom_probe:replay-fixture',
      issueNumber: 41814,
    })
    tempDirs.push(customInc.worktreeBase)
    const resCustom = await reconcileSystemicIncidents({
      taskId: customInc.taskId,
      pageSize: 10,
      ...makeGateways({ issueNumber: 41814, prNumber: 418 }),
      componentVersions,
      now: NOW,
    })
    expect(resCustom?.kind).toBe('systemic_recovery_blocked')
    expect(resCustom?.detail).toContain('not_configured')
  })

  it.each([
    '全静止',
    '仍有服务锁',
    '仍有 ticket',
    '仍有 workflow',
    '仍有 outbox',
    '单元收尾未完',
  ] as const)('#589 排空截止不能代替升级静止事实（%s）', async (blocker) => {
    const exceedDeadline = blocker !== '全静止'
    const dir = await mkdtemp(join(tmpdir(), 'keel-418-systemd-'))
    tempDirs.push(dir)

    // 校验仓内 systemd 单元包含必需协调字段
    const serveUnit = await readFile(join(REPO_ROOT, 'deploy/systemd/keel-serve.service'), 'utf8')
    const upgradeUnit = await readFile(
      join(REPO_ROOT, 'deploy/systemd/keel-upgrade.service'),
      'utf8',
    )
    const upgradeTimer = await readFile(
      join(REPO_ROOT, 'deploy/systemd/keel-upgrade.timer'),
      'utf8',
    )
    expect(serveUnit).toContain('KEEL_SERVICE_MANAGER=systemd')
    expect(serveUnit).toContain('Restart=on-failure')
    expect(upgradeUnit).toContain('upgrade-reconcile')
    expect(upgradeUnit).toContain('upgrade-run-once')
    expect(upgradeTimer).toContain('Unit=keel-upgrade.service')

    const fixSha = sha256('systemd-fix').slice(0, 40)
    const releaseInbox = join(dir, 'releases-inbox')
    const installRoot = join(dir, 'opt-keel')
    await mkdir(releaseInbox, { recursive: true })
    await mkdir(join(installRoot, 'releases'), { recursive: true })

    const b1 = await buildSignedBundle({
      baseDir: releaseInbox,
      distDir: sharedDistDir,
      tag: 'v0.10.0',
      version: '0.10.0',
      commit: sha256('v1').slice(0, 40),
      omitLockBackendPidInMarker: true,
    })
    const b2 = await buildSignedBundle({
      baseDir: releaseInbox,
      distDir: sharedDistDir,
      tag: 'v0.10.1',
      version: '0.10.1',
      commit: fixSha,
    })
    await installTarballWithNodeModules({
      archivePath: b1.archivePath,
      manifest: b1.manifest,
      targetDir: join(installRoot, 'releases', 'v0.10.0'),
      currentSymlink: join(installRoot, 'current'),
    })

    const policyFile = join(dir, 'policy.json')
    await writeFile(
      policyFile,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-systemd',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: [installRoot],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: [releaseInbox],
          },
        ],
        drain_timeout_seconds: exceedDeadline ? 1 : 5,
        health_timeout_seconds: 5,
        max_attempts_per_incident: 2,
        cooldown_seconds: 60,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )
    const inc = await seedIncidentForLifecycle({ fixMergeSha: fixSha, issueNumber: 41821 })
    tempDirs.push(inc.worktreeBase)

    const queued = await asOwner((c) =>
      enqueueRuntimeUpgradeInTx(c, {
        idempotencyKey: `sysd-${randomUUID()}`,
        incidentId: inc.incidentId,
        component: 'keel',
        targetRepoId: inc.targetRepoId,
        targetRepoAuthority: 'github.com/jionpz/keel',
        fixMergeSha: fixSha,
        fromVersion: '0.10.0',
        fromCommit: b1.manifest.source_commit,
        fromDigest: b1.manifest.runtime_digest,
        toVersion: '0.10.1',
        toCommit: fixSha,
        toDigest: b2.manifest.runtime_digest,
        artifactRef: b2.archivePath,
        artifactSha256: b2.archiveSha256,
        authorizationPolicyId: 'owner-systemd',
        authorizationDigest: `sha256:${'a'.repeat(64)}`,
        actor: 'test',
        now: NOW,
      }),
    )
    expect(queued.kind).toBe('created')
    const upgId = queued.kind === 'created' ? queued.row.id : ''

    const systemctlCalls: string[] = []
    let lockHeld = true
    let taskRunning = true
    let taskInterrupted = false
    let drainRequested = false
    let drainObserved = false
    let unitStateReads = 0
    let installs = 0
    let activeDigest = b1.manifest.runtime_digest
    let activeCommit = b1.manifest.source_commit
    let activeInstance = 'inst-v1'
    let failCount = 0

    const row = await executeRuntimeUpgradeRun(upgId, {
      policyFilePath: policyFile,
      installRoot,
      serviceManager: 'systemd',
      systemdExec: async (args) => {
        if (args[0] === 'show') {
          unitStateReads++
          return unitStateReads === 1 || blocker === '单元收尾未完' ? 'deactivating' : 'inactive'
        }
        systemctlCalls.push(args.join(' '))
        if (
          args[0] === 'kill' &&
          args.includes('--kill-who=main') &&
          args.includes('--signal=SIGTERM')
        ) {
          drainRequested = true
        } else if (args[0] === 'stop') {
          taskInterrupted ||= taskRunning
          taskRunning = false
          lockHeld = false
        } else if (args[0] === 'start') {
          const target = readlinkSync(join(installRoot, 'current'))
          lockHeld = true
          if (target.includes('v0.10.1')) {
            activeDigest = b2.manifest.runtime_digest
            activeCommit = fixSha
            activeInstance = `inst-v2-${failCount++}`
          } else {
            activeDigest = b1.manifest.runtime_digest
            activeCommit = b1.manifest.source_commit
            activeInstance = 'inst-v1-rb'
          }
        }
        return ''
      },
      checkActiveDrainState: async () => {
        if (drainRequested && installs === 0) {
          if (drainObserved) {
            taskRunning = blocker === '仍有 ticket'
            lockHeld = blocker === '仍有服务锁'
          }
          drainObserved = true
        }
        return {
          pid: 4242,
          serviceLockHeld: lockHeld,
          lockHolderPids: lockHeld ? [9001] : [],
          lockBackendPid: 9001,
          instanceId: activeInstance,
          activeTickets: Number(taskRunning),
          activeWorkflows: Number(drainObserved && blocker === '仍有 workflow'),
          executingOutbox: Number(drainObserved && blocker === '仍有 outbox'),
        }
      },
      installArtifact: async (inArg) => {
        installs += 1
        expect(unitStateReads).toBeGreaterThanOrEqual(2)
        expect(taskRunning).toBe(false)
        await installTarballWithNodeModules(inArg)
      },
      runMigrations: async () => undefined,
      probeHealth: async () => ({
        healthy: lockHeld,
        loadedDigest: activeDigest,
        loadedCommit: activeCommit,
        loadedVersion: activeDigest === b2.manifest.runtime_digest ? '0.10.1' : '0.10.0',
        instanceId: activeInstance,
      }),
      runFaultProbe: async () => ({
        passed: false,
        summary: 'probe still failing under systemd',
      }),
      drainPollIntervalMs: 10,
      healthPollIntervalMs: 10,
    })

    expect(taskInterrupted).toBe(false)
    expect(drainObserved).toBe(true)
    if (exceedDeadline) {
      expect(row?.status).toBe('FAILED')
      expect(row?.last_error).toContain('有界排空超时')
      expect(taskRunning).toBe(blocker === '仍有 ticket')
      expect(installs).toBe(0)
      const soleFact = {
        全静止: '',
        仍有服务锁: 'lock=true',
        '仍有 ticket': 'tickets=1',
        '仍有 workflow': 'wf=1',
        '仍有 outbox': 'outbox=1',
        单元收尾未完: 'unit=deactivating',
      }[blocker]
      expect(row?.last_error).toContain(soleFact)
      if (blocker === '单元收尾未完') expect(unitStateReads).toBeGreaterThan(0)
      else expect(unitStateReads).toBe(0)
      expect(systemctlCalls).toEqual(['kill --kill-who=main --signal=SIGTERM keel-serve.service'])
      expect(readlinkSync(join(installRoot, 'current'))).toBe(
        join(installRoot, 'releases', 'v0.10.0'),
      )

      // #594 排空超时后的独立恢复验证：
      // 1) 若存在真实未完 lease（如仍有 ticket），该活动任务未被排空强行中断；
      // 2) 当旧服务失锁后，reconcileUncertainUpgrades 识别近期排空超时并拉起当前 v0.10.0 健康服务；
      // 3) 失败的 v0.10.1 制品被隔离（TARGET_QUARANTINED），而新授权的 v0.10.2 候选在全静止后可正常完成升级。
      if (blocker === '仍有 ticket') {
        expect(taskRunning).toBe(true)
        taskRunning = false
        lockHeld = false
        let restartedDir: string | null = null
        await reconcileUncertainUpgrades({
          policyFilePath: policyFile,
          installRoot,
          serviceManager: 'cli',
          checkActiveDrainState: async () => ({
            pid: null,
            serviceLockHeld: lockHeld,
            lockHolderPids: [],
            lockBackendPid: null,
            instanceId: null,
            activeTickets: 0,
            activeWorkflows: 0,
            executingOutbox: 0,
          }),
          startService: async ({ installDir }) => {
            restartedDir = installDir
            lockHeld = true
            return { pid: 5252 }
          },
        })
        expect(restartedDir).toBe(join(installRoot, 'current'))
        expect(lockHeld).toBe(true)

        // 同候选 v0.10.1 再申请准入 -> TARGET_QUARANTINED 拒绝；新候选 v0.10.2 -> 全静止后成功激活。
        const v3Sha = sha256('systemd-fix-v3').slice(0, 40)
        const b3 = await buildSignedBundle({
          baseDir: releaseInbox,
          distDir: sharedDistDir,
          tag: 'v0.10.2',
          version: '0.10.2',
          commit: v3Sha,
        })
        const retryNow = new Date().toISOString()
        const retryQuarantined = await asOwner((c) =>
          enqueueRuntimeUpgradeInTx(c, {
            idempotencyKey: `retry-q-${randomUUID()}`,
            incidentId: inc.incidentId,
            component: 'keel',
            targetRepoId: inc.targetRepoId,
            targetRepoAuthority: 'github.com/jionpz/keel',
            fixMergeSha: fixSha,
            fromVersion: '0.10.0',
            fromCommit: b1.manifest.source_commit,
            fromDigest: b1.manifest.runtime_digest,
            toVersion: '0.10.1',
            toCommit: fixSha,
            toDigest: b2.manifest.runtime_digest,
            artifactRef: b2.archivePath,
            artifactSha256: b2.archiveSha256,
            authorizationPolicyId: 'owner-systemd',
            authorizationDigest: `sha256:${'a'.repeat(64)}`,
            actor: 'test',
            now: retryNow,
          }),
        )
        const qId = retryQuarantined.kind === 'created' ? retryQuarantined.row.id : ''
        const rejectedRow = await executeRuntimeUpgradeRun(qId, {
          policyFilePath: policyFile,
          installRoot,
          now: () => retryNow,
        })
        expect(rejectedRow?.status).toBe('REJECTED')
        expect(rejectedRow?.last_error).toContain('TARGET_QUARANTINED')

        const incFresh = await seedIncidentForLifecycle({ fixMergeSha: v3Sha, issueNumber: 41822 })
        const freshNow = new Date().toISOString()
        const freshQueued = await asOwner((c) =>
          enqueueRuntimeUpgradeInTx(c, {
            idempotencyKey: `fresh-${randomUUID()}`,
            incidentId: incFresh.incidentId,
            component: 'keel',
            targetRepoId: incFresh.targetRepoId,
            targetRepoAuthority: 'github.com/jionpz/keel',
            fixMergeSha: v3Sha,
            fromVersion: '0.10.0',
            fromCommit: b1.manifest.source_commit,
            fromDigest: b1.manifest.runtime_digest,
            toVersion: '0.10.2',
            toCommit: v3Sha,
            toDigest: b3.manifest.runtime_digest,
            artifactRef: b3.archivePath,
            artifactSha256: b3.archiveSha256,
            authorizationPolicyId: 'owner-systemd',
            authorizationDigest: `sha256:${'b'.repeat(64)}`,
            actor: 'test',
            now: freshNow,
          }),
        )
        const freshId = freshQueued.kind === 'created' ? freshQueued.row.id : ''
        let freshActive = b1.manifest.runtime_digest
        let freshCommit = b1.manifest.source_commit
        const promoted = await executeRuntimeUpgradeRun(freshId, {
          policyFilePath: policyFile,
          installRoot,
          serviceManager: 'systemd',
          systemdExec: async (args) => {
            if (args[0] === 'show') return 'inactive'
            if (args[0] === 'kill') lockHeld = false
            if (args[0] === 'start') {
              lockHeld = true
              freshActive = b3.manifest.runtime_digest
              freshCommit = v3Sha
            }
            return ''
          },
          checkActiveDrainState: async () => ({
            pid: 4242,
            serviceLockHeld: lockHeld,
            lockHolderPids: lockHeld ? [9002] : [],
            lockBackendPid: 9002,
            instanceId: 'inst-fresh',
            activeTickets: 0,
            activeWorkflows: 0,
            executingOutbox: 0,
          }),
          installArtifact: installTarballWithNodeModules,
          runMigrations: async () => undefined,
          probeHealth: async () => ({
            healthy: true,
            loadedDigest: freshActive,
            loadedCommit: freshCommit,
            loadedVersion: '0.10.2',
            instanceId: 'inst-fresh',
          }),
          runFaultProbe: async () => ({ passed: true, summary: 'v0.10.2 ok' }),
          drainPollIntervalMs: 10,
          healthPollIntervalMs: 10,
        })
        expect(promoted?.status).toBe('APPLIED')
        expect(readlinkSync(join(installRoot, 'current'))).toBe(
          join(installRoot, 'releases', 'v0.10.2'),
        )
      }
      return
    }
    expect(installs).toBe(1)
    expect(row?.status).toBe('ROLLED_BACK')
    expect(row?.rollback_verified).toBe(true)
    expect(systemctlCalls).toEqual([
      'kill --kill-who=main --signal=SIGTERM keel-serve.service',
      'start keel-serve.service',
      'stop keel-serve.service',
      'start keel-serve.service',
    ])
    expect(readlinkSync(join(installRoot, 'current'))).toBe(
      join(installRoot, 'releases', 'v0.10.0'),
    )
  })

  it('4. 真实 PG16 + 编译产物 dist/cli/index.js serve 全闭环：存活持锁新版探针失败先停再回滚（保留 --workers/--no-ingress 与迁移兼容），外部 worker 排空止领与迟到退出自愈', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-418-real-cli-'))
    tempDirs.push(dir)

    // 准备独立临时 PATH 内的 hermetic pi shim（不依赖真实网络/模型）
    const binDir = join(dir, 'bin')
    await mkdir(binDir, { recursive: true })
    const piBin = join(binDir, 'pi')
    await writeFile(
      piBin,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('pi 0.0.0-test')
  process.exit(0)
}
process.exit(0)
`,
    )
    await chmod(piBin, 0o755)
    const testPath = `${binDir}:${process.env.PATH ?? ''}`

    const releaseInbox = join(dir, 'releases-inbox')
    const installRoot = join(dir, 'opt-keel')
    const serviceCwd = join(dir, 'service-cwd')
    await mkdir(releaseInbox, { recursive: true })
    await mkdir(join(installRoot, 'releases'), { recursive: true })
    await mkdir(serviceCwd, { recursive: true })

    const v1Sha = sha256('real-v1').slice(0, 40)
    const v2Sha = sha256('real-v2').slice(0, 40)
    const b1 = await buildSignedBundle({
      baseDir: releaseInbox,
      distDir: sharedDistDir,
      tag: 'v0.10.0',
      version: '0.10.0',
      commit: v1Sha,
      omitLockBackendPidInMarker: true,
    })
    const b2 = await buildSignedBundle({
      baseDir: releaseInbox,
      distDir: sharedDistDir,
      tag: 'v0.10.1',
      version: '0.10.1',
      commit: v2Sha,
      extraMigrationSql: {
        filename: '1000000000999_test-418-additive.sql',
        sql: `-- Up Migration\nCREATE TABLE IF NOT EXISTS keel_test_418_additive (id integer PRIMARY KEY);\n`,
      },
    })
    await installTarballWithNodeModules({
      archivePath: b1.archivePath,
      manifest: b1.manifest,
      targetDir: join(installRoot, 'releases', 'v0.10.0'),
      currentSymlink: join(installRoot, 'current'),
    })

    const policyFile = join(dir, 'policy.json')
    await writeFile(
      policyFile,
      JSON.stringify({
        schema_version: '1.0',
        policy_id: 'owner-real-cli',
        enabled: true,
        allowed_components: ['keel'],
        allowed_release_channels: ['candidate'],
        allowed_install_roots: [installRoot],
        trusted_release_sources: [
          {
            component: 'keel',
            repo_authority: 'github.com/jionpz/keel',
            local_release_dirs: [releaseInbox],
          },
        ],
        drain_timeout_seconds: 15,
        health_timeout_seconds: 15,
        max_attempts_per_incident: 2,
        cooldown_seconds: 60,
        rollback_required: true,
        allow_irreversible_migrations: false,
      }),
    )

    const prevEnvPath = process.env.PATH
    const prevHarness = process.env.KEEL_HARNESS
    const prevInstallRoot = process.env.KEEL_INSTALL_ROOT
    const prevManager = process.env.KEEL_SERVICE_MANAGER
    process.env.PATH = testPath
    process.env.KEEL_HARNESS = 'pi'
    process.env.KEEL_INSTALL_ROOT = installRoot
    process.env.KEEL_SERVICE_MANAGER = 'cli'

    try {
      // 4A. 启动真实 v0.10.0 编译产物 serve（带 --workers 1 --no-ingress 与独立 cwd）
      const childV1: ChildProcess = spawn(
        process.execPath,
        [
          join(installRoot, 'current', 'dist', 'cli', 'index.js'),
          'serve',
          '--workers',
          '1',
          '--no-ingress',
          '--harness',
          'pi',
          '--managed-interval',
          '150',
          '--outbox-interval',
          '200',
          '--checks-interval',
          '300',
          '--heartbeat-ms',
          '150',
        ],
        {
          cwd: serviceCwd,
          env: process.env,
          stdio: 'ignore',
        },
      )
      if (childV1.pid !== undefined) trackedPids.push(childV1.pid)

      await waitUntil('真实 v1 serve 启动并写入运行心跳', async () => {
        const res = await asOwner((c) =>
          c.query<{ status: string; checkpoint: Record<string, unknown> }>(
            "SELECT status, checkpoint FROM worker_health WHERE name='service' LIMIT 1",
          ),
        )
        const r = res.rows[0]
        const rt = r?.checkpoint?.runtime as Record<string, unknown> | undefined
        const holders = await serviceLockHolderPids()
        return (
          r?.status === 'RUNNING' &&
          rt?.runtime_digest === b1.manifest.runtime_digest &&
          holders.length === 1
        )
      })

      const inc = await seedIncidentForLifecycle({ fixMergeSha: v2Sha, issueNumber: 41831 })
      tempDirs.push(inc.worktreeBase)

      // 4B. 触发真实升级：v1 排空 -> 安装 v2 tarball -> 真迁移 -> 起真实 v2 serve 持锁 -> 探针失败 -> 先停活 v2 释放锁 -> 切回 v1 并保留 --workers 1 --no-ingress 与 cwd
      const queued = await asOwner((c) =>
        enqueueRuntimeUpgradeInTx(c, {
          idempotencyKey: `real-rb-${randomUUID()}`,
          incidentId: inc.incidentId,
          component: 'keel',
          targetRepoId: inc.targetRepoId,
          targetRepoAuthority: 'github.com/jionpz/keel',
          fixMergeSha: v2Sha,
          fromVersion: '0.10.0',
          fromCommit: b1.manifest.source_commit,
          fromDigest: b1.manifest.runtime_digest,
          toVersion: '0.10.1',
          toCommit: v2Sha,
          toDigest: b2.manifest.runtime_digest,
          artifactRef: b2.archivePath,
          artifactSha256: b2.archiveSha256,
          authorizationPolicyId: 'owner-real-cli',
          authorizationDigest: `sha256:${'c'.repeat(64)}`,
          actor: 'test',
          now: NOW,
        }),
      )
      expect(queued.kind).toBe('created')
      const upgId = queued.kind === 'created' ? queued.row.id : ''

      let observedV2LiveWithLock = false
      const rbRow = await executeRuntimeUpgradeRun(upgId, {
        policyFilePath: policyFile,
        installRoot,
        installArtifact: async (inArg) => {
          await installTarballWithNodeModules(inArg)
        },
        runFaultProbe: async ({ loadedDigest }) => {
          const holders = await serviceLockHolderPids()
          observedV2LiveWithLock =
            loadedDigest === b2.manifest.runtime_digest && holders.length === 1
          return {
            passed: false,
            summary: 'real v2 fault probe failed while alive and holding lock',
          }
        },
        drainPollIntervalMs: 50,
        healthPollIntervalMs: 50,
      })

      expect(observedV2LiveWithLock).toBe(true)
      expect(rbRow?.status).toBe('ROLLED_BACK')
      expect(rbRow?.rollback_verified).toBe(true)
      expect(readlinkSync(join(installRoot, 'current'))).toBe(
        join(installRoot, 'releases', 'v0.10.0'),
      )

      // 验证回滚后的唯一持锁 serve 实载 v1 digest 且保留了原 --workers/--no-ingress 与 cwd
      const afterRbHealth = await asOwner((c) =>
        c.query<{
          status: string
          pid: number | null
          instance_id: string | null
          checkpoint: Record<string, unknown>
        }>(
          "SELECT status, pid, instance_id, checkpoint FROM worker_health WHERE name='service' LIMIT 1",
        ),
      )
      const hRow = afterRbHealth.rows[0]
      expect(hRow?.status).toBe('RUNNING')
      expect(hRow?.pid).toBeTypeOf('number')
      if (hRow?.pid) trackedPids.push(hRow.pid)
      const rbLaunch = hRow?.checkpoint?.launch_profile as Record<string, unknown> | undefined
      expect(realpathSync(String(rbLaunch?.cwd ?? ''))).toBe(realpathSync(serviceCwd))
      expect(rbLaunch?.ticket_workers).toBe(1)
      expect(rbLaunch?.with_ingress).toBe(false)
      expect(
        (hRow?.checkpoint?.runtime as Record<string, unknown> | undefined)?.runtime_digest,
      ).toBe(b1.manifest.runtime_digest)
      expect(await serviceLockHolderPids()).toHaveLength(1)

      // 验证增量测试迁移兼容旧版，且旧版仍可安全收回过期 lease、推进 READY 工单（停止恢复出的 serve 以释放单测隔离控制）
      const additiveTable = await asOwner((c) =>
        c.query<{ exists: boolean }>(
          "SELECT to_regclass('keel_test_418_additive') IS NOT NULL AS exists",
        ),
      )
      expect(additiveTable.rows[0]?.exists).toBe(true)

      if (hRow?.pid) {
        try {
          process.kill(hRow.pid, 'SIGTERM')
        } catch {
          // ignore
        }
        await waitUntil('恢复出的 v1 serve 优雅退出释放锁', async () => {
          return (await serviceLockHolderPids()).length === 0
        })
      }

      // 4C. 验证迁移兼容库上：外部 ticket-worker 在 DRAINING 期间停止认领、回滚后恢复过期任务 lease 与 UNCERTAIN outbox 写入
      const routePkg = fixtureRoutePackage()
      const expiredTaskId = randomUUID()
      const readyTaskId = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
             status, lease_token, lease_until, current_stage, completion_target, handoff
           ) VALUES
             ($1, $2, $3, 'T-EXPIRED', 'expired running', $4, $5, 'RUNNING', gen_random_uuid(), now() - interval '5 minutes', 'execute', 'branch_ready', '{}'::jsonb),
             ($6, $2, $3, 'T-READY', 'ready work', $4, $5, 'READY', NULL, NULL, 'execute', 'branch_ready', '{}'::jsonb)`,
          [
            expiredTaskId,
            inc.originRepoId,
            routePkg.content_digest,
            v1Sha,
            inc.worktreeBase,
            readyTaskId,
          ],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='RUNNING', current_stage='land' WHERE id=$1`,
          [readyTaskId],
        )
        const enqueued = await enqueueActionIntent(c, {
          task_id: readyTaskId,
          project_id: inc.originRepoId,
          repo_id: inc.originRepoId,
          action: 'push_and_pr',
          remote_url: `https://github.com/acme/app-${inc.originRepoId.slice(0, 8)}.git`,
          base_branch: 'main',
          head_branch: 'ai/rdy',
          head_sha: v1Sha,
          diff_digest: '1'.repeat(64),
          environment: 'staging',
          reversibility: 'reversible',
          affected_resources: ['src/x.ts'],
          pr_title: 'test outbox',
          pr_body: 'body',
          created_at: NOW,
        })
        for (const nextStatus of ['LEASED', 'EXECUTING'] as const) {
          await c.query(`UPDATE managed_action_outbox SET status=$2 WHERE id=$1`, [
            enqueued.outboxId,
            nextStatus,
          ])
        }
        await c.query(
          `UPDATE managed_action_outbox SET status='UNCERTAIN', last_error='interrupted during upgrade' WHERE id=$1`,
          [enqueued.outboxId],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL WHERE id=$1`,
          [readyTaskId],
        )
      })
      const drainHoldId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_runtime_upgrade(
             id, idempotency_key, incident_id, component, target_repo_id, target_repo_authority,
             fix_merge_sha, to_version, to_commit, to_digest, artifact_ref, artifact_sha256,
             authorization_policy_id, authorization_digest, status
           ) VALUES (
             $1, $2, $3, 'keel', $4, 'github.com/jionpz/keel', $5, '0.10.2', $5, $6,
             '/tmp/fake.tar.gz', $7, 'owner-real-cli', $6, 'DRAINING'
           )`,
          [
            drainHoldId,
            `hold-${drainHoldId}`,
            inc.incidentId,
            inc.targetRepoId,
            v2Sha,
            b2.manifest.runtime_digest,
            'e'.repeat(64),
          ],
        ),
      )
      const heldClaim = await claimManagedTicketTask(NOW)
      expect(heldClaim).toBeNull()

      // 升级状态转回 ROLLED_BACK 后（非 DRAINING 窗口），claimManagedTicketTask 立即恢复认领过期任务/READY 任务
      await asOwner((c) =>
        c.query(
          "UPDATE managed_runtime_upgrade SET status='ROLLED_BACK', completed_at=now() WHERE id=$1",
          [drainHoldId],
        ),
      )
      const reclaimed = await claimManagedTicketTask(NOW, expiredTaskId)
      expect(reclaimed?.task.id).toBe(expiredTaskId)
      // 释放租约并清理 4C 遗留工单供 4D 使用
      await asOwner((c) =>
        c.query(
          "UPDATE managed_ticket_task SET status='CANCELLED', lease_token=NULL, lease_until=NULL WHERE id IN ($1, $2)",
          [expiredTaskId, readyTaskId],
        ),
      )
      await asOwner((c) => c.query('TRUNCATE managed_runtime_upgrade, worker_health CASCADE'))

      // 4D. 排空超时结算 FAILED 后，旧 serve 在途阶段完成才迟到退出 -> cli 模式下自动拉起唯一替代 serve，不出现无实例黑窗
      // 让 mock pi 在收到真实在途阶段执行时阻塞约 1200ms，精准复现「SIGTERM 触发排空 -> 超时写 FAILED -> 在途阶段完成迟到退出 0」
      await writeFile(
        piBin,
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('pi 0.0.0-test')
  process.exit(0)
}
setTimeout(() => {
  console.log(JSON.stringify({ type: 'agent_settled', aborted: false, usage: { input_tokens: 1, output_tokens: 1 } }))
  process.exit(0)
}, 1200)
`,
      )
      await chmod(piBin, 0o755)

      // 通过 createManagedTicketTask 初始化带合法 ticket package 与工作树绑定的就绪工单，让 serve 真正进入在途执行阶段
      const lateRepoDir = join(dir, 'late-repo')
      await execFileAsync('git', ['init', '-b', 'main', lateRepoDir])
      await execFileAsync('git', ['-C', lateRepoDir, 'config', 'user.name', 'Keel'])
      await execFileAsync('git', ['-C', lateRepoDir, 'config', 'user.email', 'keel@example.test'])
      await execFileAsync('git', ['-C', lateRepoDir, 'config', 'commit.gpgsign', 'false'])
      await writeFile(join(lateRepoDir, 'README.md'), '# late fixture\n')
      await execFileAsync('git', ['-C', lateRepoDir, 'add', '.'])
      await execFileAsync('git', ['-C', lateRepoDir, 'commit', '-m', 'init'])
      await execFileAsync('git', ['-C', lateRepoDir, 'checkout', '-b', 'ai/late-418'])
      const lateRepoId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, local_path)
           VALUES ($1, 'local', $2, 'main', $3)`,
          [lateRepoId, `file://${lateRepoDir}`, lateRepoDir],
        ),
      )
      const latePkgPath = join(dir, 'late-ticket-package.json')
      await writeFile(
        latePkgPath,
        JSON.stringify(
          fixtureTicketPackage({
            ticketId: 'JT-418-LATE',
            completionTarget: 'branch_ready',
          }),
        ),
      )
      const createdLate = await createManagedTicketTask(lateRepoId, latePkgPath, lateRepoDir)
      if (!createdLate.ok) throw new Error(createdLate.error.detail)
      const lateTaskId = createdLate.value

      // 独立 pi shim 同时模拟 JStack developer 要求的 Agent 扩展清单。
      const agentDir = join(dir, 'late-pi-agent')
      const extensionDir = join(
        agentDir,
        'npm',
        'node_modules',
        '@tintinweb',
        'pi-subagents',
        'dist',
      )
      await mkdir(extensionDir, { recursive: true })
      await writeFile(join(extensionDir, 'index.js'), 'export {}\n')
      const v1LateChild: ChildProcess = spawn(
        process.execPath,
        [
          join(installRoot, 'current', 'dist', 'cli', 'index.js'),
          'serve',
          '--workers',
          '1',
          '--no-ingress',
          '--harness',
          'pi',
          '--managed-interval',
          '80',
          '--heartbeat-ms',
          '100',
        ],
        {
          cwd: serviceCwd,
          env: { ...process.env, PI_AGENT_DIR: agentDir },
          stdio: 'ignore',
        },
      )
      if (v1LateChild.pid !== undefined) trackedPids.push(v1LateChild.pid)
      await waitUntil('late-exit test serve 上线并开始执行在途任务', async () => {
        const holders = await serviceLockHolderPids()
        if (holders.length !== 1) return false
        const t = await asOwner((c) =>
          c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
            lateTaskId,
          ]),
        )
        return t.rows[0]?.status === 'RUNNING'
      })

      const lateUpgId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_runtime_upgrade(
             id, idempotency_key, incident_id, component, target_repo_id, target_repo_authority,
             fix_merge_sha, to_version, to_commit, to_digest, artifact_ref, artifact_sha256,
             authorization_policy_id, authorization_digest, status, rollback_snapshot
           ) VALUES (
             $1, $2, $3, 'keel', $4, 'github.com/jionpz/keel', $5, '0.10.2', $5, $6,
             '/tmp/fake.tar.gz', $7, 'owner-real-cli', $6, 'DRAINING', $8::jsonb
           )`,
          [
            lateUpgId,
            `late-${lateUpgId}`,
            inc.incidentId,
            inc.targetRepoId,
            v2Sha,
            b2.manifest.runtime_digest,
            'f'.repeat(64),
            JSON.stringify({ previous_target: join(installRoot, 'releases', 'v0.10.0') }),
          ],
        ),
      )

      // 发送 SIGTERM 后等待 draining=true 写入，并留出短暂窗口确保 onStopSignal 完成 DRAINING id 查询，再模拟排空超时结算为 FAILED
      if (v1LateChild.pid) process.kill(v1LateChild.pid, 'SIGTERM')
      await waitUntil('late-exit test serve 写入 draining=true', async () => {
        const r = await asOwner((c) =>
          c.query<{ checkpoint: Record<string, unknown> }>(
            "SELECT checkpoint FROM worker_health WHERE name='service' LIMIT 1",
          ),
        )
        return r.rows[0]?.checkpoint?.draining === true
      })
      await new Promise((r) => setTimeout(r, 100))
      await asOwner((c) =>
        c.query(
          `UPDATE managed_runtime_upgrade
           SET status='FAILED', last_error='有界排空超时 (1s)：模拟排空超时结算后旧 serve 迟到退出', completed_at=now(), updated_at=now()
           WHERE id=$1`,
          [lateUpgId],
        ),
      )
      await once(v1LateChild, 'exit')

      // 等待旧 serve handleLateDrainExitRecovery 在 cli 模式下自愈拉起唯一替代 serve（保留 --no-ingress 与 cwd）
      await waitUntil(
        '迟到退出后 cli 模式自愈拉起唯一替代 serve',
        async () => {
          const holders = await serviceLockHolderPids()
          if (holders.length !== 1) return false
          const r = await asOwner((c) =>
            c.query<{ pid: number | null; status: string }>(
              "SELECT pid, status FROM worker_health WHERE name='service' LIMIT 1",
            ),
          )
          const newPid = r.rows[0]?.pid
          return (
            r.rows[0]?.status === 'RUNNING' &&
            typeof newPid === 'number' &&
            newPid !== v1LateChild.pid
          )
        },
        15_000,
      )
      const replacement = await asOwner((c) =>
        c.query<{ pid: number | null; checkpoint: Record<string, unknown> }>(
          "SELECT pid, checkpoint FROM worker_health WHERE name='service' LIMIT 1",
        ),
      )
      const replPid = replacement.rows[0]?.pid
      if (typeof replPid === 'number') {
        trackedPids.push(replPid)
        process.kill(replPid, 'SIGTERM')
        await waitUntil(
          '替代 serve 优雅退出释放锁',
          async () => (await serviceLockHolderPids()).length === 0,
        )
      }
      expect(await serviceLockHolderPids()).toEqual([])

      // 4E. ROLLING_BACK 期间执行器中断对账：旧版若已在健康持锁运行，直接收敛为 ROLLED_BACK 不重复 kill/重启
      const rbCrashId = randomUUID()
      const lockHealthy = await acquireResidentLock('keel-service')
      if (lockHealthy === null || lockHealthy.backendPid === undefined) {
        throw new Error('need lockHealthy')
      }
      try {
        await asOwner(async (c) => {
          await c.query(
            `INSERT INTO managed_runtime_upgrade(
               id, idempotency_key, incident_id, component, target_repo_id, target_repo_authority,
               fix_merge_sha, from_version, from_commit, from_digest,
               to_version, to_commit, to_digest, artifact_ref, artifact_sha256,
               authorization_policy_id, authorization_digest, status, rollback_snapshot
             ) VALUES (
               $1, $2, $3, 'keel', $4, 'github.com/jionpz/keel', $5,
               '0.10.0', $6, $7, '0.10.1', $5, $8,
               '/tmp/fake.tar.gz', $9, 'owner-real-cli', $8, 'ROLLING_BACK', $10::jsonb
             )`,
            [
              rbCrashId,
              `rb-crash-${rbCrashId}`,
              inc.incidentId,
              inc.targetRepoId,
              v2Sha,
              v1Sha,
              b1.manifest.runtime_digest,
              b2.manifest.runtime_digest,
              'd'.repeat(64),
              JSON.stringify({ previous_target: join(installRoot, 'releases', 'v0.10.0') }),
            ],
          )
          await c.query(
            `INSERT INTO worker_health(name, last_seen_at, status, instance_id, pid, started_at, checkpoint)
             VALUES ('service', now(), 'RUNNING', $1, $2, now(), $3::jsonb)
             ON CONFLICT (name) DO UPDATE SET
               last_seen_at=EXCLUDED.last_seen_at, status=EXCLUDED.status,
               instance_id=EXCLUDED.instance_id, pid=EXCLUDED.pid, checkpoint=EXCLUDED.checkpoint`,
            [
              randomUUID(),
              process.pid,
              JSON.stringify({
                pid: process.pid,
                lock_backend_pid: lockHealthy.backendPid,
                draining: false,
                runtime: {
                  version: '0.10.0',
                  source_commit: v1Sha,
                  runtime_digest: b1.manifest.runtime_digest,
                  manifest_status: 'verified',
                },
              }),
            ],
          )
        })
        let killedOrRestarted = false
        const rec = await reconcileUncertainUpgrades({
          policyFilePath: policyFile,
          installRoot,
          stopService: async () => {
            killedOrRestarted = true
            return { stopped: true, detail: 'should not stop already healthy rollback' }
          },
          startService: async () => {
            killedOrRestarted = true
            return {}
          },
        })
        expect(killedOrRestarted).toBe(false)
        expect(rec.find((r) => r.id === rbCrashId)?.status).toBe('ROLLED_BACK')
        expect((await getRuntimeUpgradeById(rbCrashId))?.rollback_verified).toBe(true)
      } finally {
        await lockHealthy.release()
      }
    } finally {
      if (prevEnvPath === undefined) delete process.env.PATH
      else process.env.PATH = prevEnvPath
      if (prevHarness === undefined) delete process.env.KEEL_HARNESS
      else process.env.KEEL_HARNESS = prevHarness
      if (prevInstallRoot === undefined) delete process.env.KEEL_INSTALL_ROOT
      else process.env.KEEL_INSTALL_ROOT = prevInstallRoot
      if (prevManager === undefined) delete process.env.KEEL_SERVICE_MANAGER
      else process.env.KEEL_SERVICE_MANAGER = prevManager
      void existsSync
    }
  })
})
