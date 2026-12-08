/**
 * PostgreSQL 16 目标数据库身份安全回归测试（#421）。
 *
 * 验证：
 * - 消除 `DATABASE_URL` 与 `localhost/keel_dev` 隐式回退，所有运行/迁移/升级/CLI 入口仅接受显式 `KEEL_DATABASE_URL`；
 * - 仅设置 `DATABASE_URL=B`（业务库）时，全部入口在首个 DDL/DML 前拒绝执行，业务库 B 的表结构、迁移与数据零变化；
 * - 显式设置 `KEEL_DATABASE_URL=A` 与 `DATABASE_URL=B` 时，所有读写、常驻锁与迁移只作用 A 库；
 * - 拦截空库未授权初始化（即便集群已存在 `keel_control` 角色）、非空业务库、混合 schema、非 Keel 迁移表、跨库身份指纹不匹配，并保证向后兼容 `v0.10.0` 旧库与新版 `managed_*` additive 建表回滚；
 * - 所有异常与诊断输出绝不泄露用户名、密码或查询参数凭据。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withDatabaseName } from '../../vitest.db.js'
import { executeRuntimeUpgradeRun } from '../control/managed/runtime-upgrade-executor.js'
import { enqueueRuntimeUpgradeInTx } from '../control/managed/runtime-upgrade-store.js'
import { asOwner, asRole, closePool, connectionString, verifyConfiguredKeelDatabase } from './db.js'
import { assertKeelDatabaseIdentity, resolveKeelDatabaseUrl } from './db-identity.js'
import { runControlledMigrations } from './db-migrate.js'
import { acquireResidentLock } from './resident-lock.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts')

function withSecretCredentials(rawUrl: string, user: string, password: string): string {
  const parsed = new URL(rawUrl)
  parsed.username = user
  parsed.password = password
  parsed.searchParams.set('sslpassword', 'secret_ssl_key_pw')
  return parsed.toString()
}

function stripDbEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...process.env }
  delete next.KEEL_DATABASE_URL
  delete next.DATABASE_URL
  delete next.KEEL_TEST_BASE_DATABASE_URL
  delete next.KEEL_DB_INIT_ALLOW_EMPTY
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete next[k]
    else next[k] = v
  }
  return next
}

async function runCliSubprocess(
  args: readonly string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [TSX_CLI, CLI_ENTRY, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: stripDbEnv(envOverrides),
    })
    return { code: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    }
  }
}

async function runShellMigrate(
  args: readonly string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync('sh', [join(REPO_ROOT, 'scripts', 'db-migrate.sh'), ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: stripDbEnv(envOverrides),
    })
    return { code: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    }
  }
}

describe('PostgreSQL 16 目标数据库身份安全与防隐式回退（#421）', () => {
  const suffix = randomUUID().slice(0, 8)
  const dbAName = `keel_safe_a_${suffix}`
  const dbBName = `biz_safe_b_${suffix}`
  const dbEmptyName = `keel_empty_${suffix}`
  const dbMixedName = `keel_mixed_${suffix}`
  const dbBizMigName = `biz_pgmig_${suffix}`

  let baseUrl = ''
  let adminUrl = ''
  let urlA = ''
  let urlB = ''
  let urlEmpty = ''
  let urlMixed = ''
  let urlBizMig = ''
  const tempDirs: string[] = []

  async function snapshotBusinessDb(): Promise<{
    readonly tables: readonly string[]
    readonly customerRows: readonly { id: number; email: string }[]
    readonly orderCount: number
  }> {
    const client = new Client({ connectionString: urlB })
    await client.connect()
    try {
      const tblRes = await client.query<{ tbl: string }>(
        `SELECT schemaname || '.' || tablename AS tbl
         FROM pg_catalog.pg_tables
         WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY 1`,
      )
      const custRes = await client.query<{ id: number; email: string }>(
        'SELECT id, email FROM public.customers ORDER BY id ASC',
      )
      const ordRes = await client.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM billing.orders',
      )
      return {
        tables: tblRes.rows.map((r) => r.tbl),
        customerRows: custRes.rows,
        orderCount: Number(ordRes.rows[0]?.cnt ?? '0'),
      }
    } finally {
      await client.end()
    }
  }

  beforeAll(async () => {
    baseUrl = connectionString()
    adminUrl = withDatabaseName(baseUrl, 'postgres')
    urlA = withDatabaseName(baseUrl, dbAName)
    urlB = withDatabaseName(baseUrl, dbBName)
    urlEmpty = withDatabaseName(baseUrl, dbEmptyName)
    urlMixed = withDatabaseName(baseUrl, dbMixedName)
    urlBizMig = withDatabaseName(baseUrl, dbBizMigName)

    const admin = new Client({ connectionString: adminUrl })
    await admin.connect()
    try {
      for (const db of [dbAName, dbBName, dbEmptyName, dbMixedName, dbBizMigName]) {
        await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)
        await admin.query(`CREATE DATABASE "${db}"`)
      }
    } finally {
      await admin.end()
    }

    // 1. 初始化真实 Keel 库 A 与混合库基线
    await runControlledMigrations({
      args: ['up'],
      allowEmptyInit: true,
      env: stripDbEnv({ KEEL_DATABASE_URL: urlA }),
    })
    await runControlledMigrations({
      args: ['up'],
      allowEmptyInit: true,
      env: stripDbEnv({ KEEL_DATABASE_URL: urlMixed }),
    })
    const mixedClient = new Client({ connectionString: urlMixed })
    await mixedClient.connect()
    try {
      await mixedClient.query(
        'CREATE TABLE public.customers (id int PRIMARY KEY, name text NOT NULL)',
      )
    } finally {
      await mixedClient.end()
    }

    // 2. 初始化模拟业务库 B（含 public.customers 与 billing.orders 业务数据）
    const bizClient = new Client({ connectionString: urlB })
    await bizClient.connect()
    try {
      await bizClient.query(
        'CREATE TABLE public.customers (id int PRIMARY KEY, email text NOT NULL)',
      )
      await bizClient.query("INSERT INTO public.customers(id, email) VALUES (1, 'alice@acme.test')")
      await bizClient.query('CREATE SCHEMA billing')
      await bizClient.query('CREATE TABLE billing.orders (id int PRIMARY KEY, amount int NOT NULL)')
      await bizClient.query('INSERT INTO billing.orders(id, amount) VALUES (101, 9900)')
    } finally {
      await bizClient.end()
    }

    // 3. 初始化使用 node-pg-migrate 但非 Keel 迁移名的业务库
    const bizMigClient = new Client({ connectionString: urlBizMig })
    await bizMigClient.connect()
    try {
      await bizMigClient.query(
        'CREATE TABLE public.pgmigrations (id serial PRIMARY KEY, name varchar(255) NOT NULL, run_on timestamp NOT NULL DEFAULT now())',
      )
      await bizMigClient.query(
        "INSERT INTO public.pgmigrations(name) VALUES ('1700000000001_create_users')",
      )
      await bizMigClient.query('CREATE TABLE public.users (id int PRIMARY KEY)')
    } finally {
      await bizMigClient.end()
    }
  })

  afterAll(async () => {
    await closePool()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    const admin = new Client({ connectionString: adminUrl })
    await admin.connect()
    try {
      for (const db of [dbAName, dbBName, dbEmptyName, dbMixedName, dbBizMigName]) {
        await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)
      }
    } finally {
      await admin.end()
    }
  })

  it('resolveKeelDatabaseUrl 禁用 DATABASE_URL/localhost 回退并拦截空白与非法协议且脱敏报错', () => {
    expect(() =>
      resolveKeelDatabaseUrl({
        DATABASE_URL: 'postgres://biz_user:biz_secret_pw@pg.internal:5432/biz_db?sslpassword=123',
      }),
    ).toThrow(/缺少显式 KEEL_DATABASE_URL.*已忽略环境中的通用 DATABASE_URL/)

    try {
      resolveKeelDatabaseUrl({
        DATABASE_URL: 'postgres://biz_user:biz_secret_pw@pg.internal:5432/biz_db',
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      expect(msg).not.toContain('biz_secret_pw')
      expect(msg).not.toContain('biz_user')
      expect(msg).not.toContain('biz_db')
    }

    expect(() => resolveKeelDatabaseUrl({ KEEL_DATABASE_URL: '   ' })).toThrow(
      /缺少显式 KEEL_DATABASE_URL/,
    )
    expect(() => resolveKeelDatabaseUrl({ KEEL_DATABASE_URL: 'mysql://u:pw@host/db' })).toThrow(
      /协议/,
    )
    expect(() =>
      resolveKeelDatabaseUrl({ KEEL_DATABASE_URL: 'postgres://u:pw@localhost/' }),
    ).toThrow(/必须明确指定目标数据库名/)

    try {
      resolveKeelDatabaseUrl({ KEEL_DATABASE_URL: 'postgres://admin:super_pw@localhost/' })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      expect(msg).not.toContain('super_pw')
      expect(msg).not.toContain('admin')
      expect(msg).toContain('postgres://***@localhost/')
    }
  })

  it('无 KEEL_DATABASE_URL 时 --help / --version 仍可用，而全部运行时与迁移写入口均拒绝 DATABASE_URL=B 且业务库 B 零变化', async () => {
    const beforeB = await snapshotBusinessDb()
    const secretUrlB = withSecretCredentials(urlB, 'biz_owner', 'biz_top_secret')

    const helpResults = await Promise.all(
      [['--help'], ['--version'], ['db-migrate', '--help'], ['serve', '--help']].map((helpArgs) =>
        runCliSubprocess(helpArgs, { DATABASE_URL: secretUrlB }),
      ),
    )
    for (const res of helpResults) {
      expect(res.code).toBe(0)
    }

    const writeResults = await Promise.all(
      [
        ['serve', '--no-ingress'],
        ['console'],
        ['doctor', '--json'],
        ['register-repo', 'https://github.com/acme/demo.git'],
        ['db-migrate', 'up'],
      ].map((cmdArgs) => runCliSubprocess(cmdArgs, { DATABASE_URL: secretUrlB })),
    )
    for (const res of writeResults) {
      expect(res.code).not.toBe(0)
      const combined = `${res.stdout}\n${res.stderr}`
      expect(combined).not.toContain('biz_top_secret')
      expect(combined).not.toContain('biz_owner')
      expect(combined).not.toContain('secret_ssl_key_pw')
    }

    const shMig = await runShellMigrate(['up'], { DATABASE_URL: secretUrlB })
    expect(shMig.code).not.toBe(0)
    expect(shMig.stderr).toContain('KEEL_DATABASE_URL')
    expect(shMig.stderr).not.toContain('biz_top_secret')

    // install.sh 生成的 keel-migrate 包装器也不再包含 DATABASE_URL 回退
    const installScript = await readFile(join(REPO_ROOT, 'install.sh'), 'utf8')
    expect(installScript).not.toContain('${DATABASE_URL:-')
    expect(installScript).toContain("dist/cli/index.js' db-migrate")

    const afterB = await snapshotBusinessDb()
    expect(afterB).toEqual(beforeB)
  }, 30_000)

  it('同时设置 KEEL_DATABASE_URL=A 与 DATABASE_URL=B 时仅操作 A，B 零写入；误指 B、混合库或非 Keel 迁移库在首个 DDL/DML 前拒绝', async () => {
    const beforeB = await snapshotBusinessDb()
    const savedKeel = process.env.KEEL_DATABASE_URL
    const savedDb = process.env.DATABASE_URL

    try {
      await closePool()
      process.env.KEEL_DATABASE_URL = urlA
      process.env.DATABASE_URL = urlB

      const lock = await acquireResidentLock('keel-service')
      expect(lock).not.toBeNull()
      await lock?.release()

      const repoId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
           VALUES ($1, 'github', 'https://github.com/acme/isolated-a.git', 'main', 'keel')`,
          [repoId],
        ),
      )
      const countA = await asRole('keel_control', async (c) => {
        const res = await c.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM repo WHERE id=$1',
          [repoId],
        )
        return Number(res.rows[0]?.cnt ?? '0')
      })
      expect(countA).toBe(1)

      // 迁移入口同时设 A 和 B 时只作用 A
      const migRes = await runShellMigrate(['up'], {
        KEEL_DATABASE_URL: urlA,
        DATABASE_URL: urlB,
      })
      expect(migRes.code).toBe(0)

      // 误指业务库 B、混合库、非 Keel pgmigrations 库在运行与迁移入口均 fail-closed
      for (const badUrl of [urlB, urlMixed, urlBizMig]) {
        await closePool()
        process.env.KEEL_DATABASE_URL = badUrl
        await expect(verifyConfiguredKeelDatabase()).rejects.toThrow()
        await expect(acquireResidentLock('keel-service')).rejects.toThrow()
        await expect(
          runControlledMigrations({
            args: ['up'],
            allowEmptyInit: true,
            env: stripDbEnv({ KEEL_DATABASE_URL: badUrl }),
          }),
        ).rejects.toThrow()
      }
    } finally {
      await closePool()
      if (savedKeel === undefined) delete process.env.KEEL_DATABASE_URL
      else process.env.KEEL_DATABASE_URL = savedKeel
      if (savedDb === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = savedDb
    }

    const afterB = await snapshotBusinessDb()
    expect(afterB).toEqual(beforeB)
  })

  it('空库即便集群存在 keel_control 角色也拒绝未授权初始化，显式 --allow-empty-init 可初始化并幂等重跑，且兼容高版本 additive 回滚', async () => {
    // 1. 空库未授权初始化与运行时接入必须全部拒绝
    const unauthMig = await runShellMigrate(['up'], { KEEL_DATABASE_URL: urlEmpty })
    expect(unauthMig.code).not.toBe(0)
    expect(unauthMig.stderr).toContain('--allow-empty-init')

    const clientEmpty = new Client({ connectionString: urlEmpty })
    await clientEmpty.connect()
    try {
      await expect(assertKeelDatabaseIdentity(clientEmpty, { mode: 'runtime' })).rejects.toThrow(
        /尚未初始化/,
      )
      await expect(
        assertKeelDatabaseIdentity(clientEmpty, { mode: 'migrate', migrationCommand: 'down' }),
      ).rejects.toThrow(/空库/)
    } finally {
      await clientEmpty.end()
    }

    // 2. 显式授权初始化空库，并幂等重跑（无需再次传 --allow-empty-init）
    const initMig = await runShellMigrate(['up', '--allow-empty-init'], {
      KEEL_DATABASE_URL: urlEmpty,
    })
    expect(initMig.code).toBe(0)

    const rerunMig = await runShellMigrate(['up'], { KEEL_DATABASE_URL: urlEmpty })
    expect(rerunMig.code).toBe(0)

    // 3. 模拟升级到高版本（新增 099 迁移及 managed_future_ledger 表）后回滚旧版二进制仍通过预检
    const futureClient = new Client({ connectionString: urlEmpty })
    await futureClient.connect()
    try {
      await futureClient.query(
        "INSERT INTO public.pgmigrations(name, run_on) VALUES ('1000000000099_future-additive', now())",
      )
      await futureClient.query('CREATE TABLE public.managed_future_ledger (id uuid PRIMARY KEY)')
      const verified = await assertKeelDatabaseIdentity(futureClient, { mode: 'runtime' })
      expect(verified.kind).toBe('initialized_keel_db')
    } finally {
      await futureClient.end()
    }
  }, 30_000)

  it('defaultRunMigrations 与 --expect-db-identity 校验真实目标库身份一致，拒绝跨库迁移', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'keel-upgrade-db-safety-'))
    tempDirs.push(tmpDir)
    const relV1 = join(tmpDir, 'releases', 'v0.10.0')
    const relV2 = join(tmpDir, 'releases', 'v0.10.1-rc1')
    await mkdir(join(relV1, 'migrations'), { recursive: true })
    await mkdir(join(relV2, 'migrations'), { recursive: true })
    await mkdir(join(relV2, 'node_modules', '.bin'), { recursive: true })
    await writeFile(join(relV1, 'VERSION'), 'v0.10.0\n', 'utf8')
    await writeFile(join(relV2, 'VERSION'), 'v0.10.1-rc1\n', 'utf8')
    await symlink(
      join(REPO_ROOT, 'node_modules', '.bin', 'node-pg-migrate'),
      join(relV2, 'node_modules', '.bin', 'node-pg-migrate'),
    )
    await writeFile(
      join(relV2, 'migrations', '1000000000000_initial-schema.sql'),
      await readFile(join(REPO_ROOT, 'migrations', '1000000000000_initial-schema.sql'), 'utf8'),
      'utf8',
    )

    // 1. 跨库指纹拦截：用库 A 指纹去迁移空库 urlEmpty 必须拒绝；同库指纹则正常通过
    const clientA = new Client({ connectionString: urlA })
    await clientA.connect()
    let fpA = ''
    try {
      fpA = (await assertKeelDatabaseIdentity(clientA, { mode: 'runtime' })).fingerprint
    } finally {
      await clientA.end()
    }
    await expect(
      runControlledMigrations({
        cwd: relV2,
        args: ['up'],
        expectedFingerprint: fpA,
        env: stripDbEnv({ KEEL_DATABASE_URL: urlEmpty }),
      }),
    ).rejects.toThrow(/目标数据库身份不匹配/)

    const sameDbMig = await runControlledMigrations({
      args: ['up'],
      expectedFingerprint: fpA,
      env: stripDbEnv({ KEEL_DATABASE_URL: urlA, DATABASE_URL: urlB }),
    })
    expect(sameDbMig.identity.fingerprint).toBe(fpA)

    // 2. 在升级执行器中，若只有 DATABASE_URL=B 且无 KEEL_DATABASE_URL，executeRuntimeUpgradeRun 同样拒绝
    const savedKeel = process.env.KEEL_DATABASE_URL
    const savedDb = process.env.DATABASE_URL
    try {
      await closePool()
      process.env.KEEL_DATABASE_URL = urlA
      delete process.env.DATABASE_URL
      const repoId = randomUUID()
      const incidentId = randomUUID()
      const nowIso = new Date().toISOString()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
             VALUES ($1, 'github', 'https://github.com/acme/upg-db.git', 'main', 'keel')`,
          [repoId],
        )
        await c.query(
          `INSERT INTO managed_systemic_incident(
               id, idempotency_key, fingerprint, attribution, root_cause_code,
               origin_repo_id, target_repo_id, status, issue_marker, created_at, updated_at
             ) VALUES ($1, $2, $3, 'keel', 'keel.db.test', $4, $4, 'OPEN', 'keel-test', $5, $5)`,
          [incidentId, `idem-${incidentId}`, `fp-${incidentId}`, repoId, nowIso],
        )
        await enqueueRuntimeUpgradeInTx(c, {
          idempotencyKey: `db-safe-${randomUUID()}`,
          incidentId,
          component: 'keel',
          targetRepoId: repoId,
          targetRepoAuthority: 'github.com/acme/upg-db',
          fixMergeSha: 'a'.repeat(40),
          fromVersion: '0.10.0',
          toVersion: '0.10.1-rc1',
          toCommit: 'a'.repeat(40),
          toDigest: `sha256:${'b'.repeat(64)}`,
          artifactRef: 'candidate.tar.gz',
          artifactSha256: 'c'.repeat(64),
          authorizationPolicyId: 'p1',
          authorizationDigest: `sha256:${'d'.repeat(64)}`,
          actor: 'test',
          now: nowIso,
        })
      })

      // 清空 KEEL_DATABASE_URL、仅留 DATABASE_URL=B，验证 executeRuntimeUpgradeRun 在建连前即被拦截
      await closePool()
      delete process.env.KEEL_DATABASE_URL
      process.env.DATABASE_URL = urlB
      await expect(
        executeRuntimeUpgradeRun('00000000-0000-4000-8000-000000000001'),
      ).rejects.toThrow(/缺少显式 KEEL_DATABASE_URL/)
    } finally {
      await closePool()
      if (savedKeel === undefined) delete process.env.KEEL_DATABASE_URL
      else process.env.KEEL_DATABASE_URL = savedKeel
      if (savedDb === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = savedDb
    }
  }, 30_000)
})
