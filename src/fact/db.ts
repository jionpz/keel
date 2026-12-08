/**
 * PostgreSQL 16 数据库连接、连接池健康保护、角色切换与基础设施故障识别。
 *
 * 角色模型：
 *   应用以连接用户建池，并在每个 `asRole` 事务内通过 `SET LOCAL ROLE` 降权到
 *   `keel_control` 或 `keel_execution`（`keel_ingress` 仅保留作不变量负例测试）。
 *   这些数据库角色均为 NOLOGIN，无需为它们单独管理口令。
 *
 * ⚠️ SET LOCAL ROLE 会实际切换权限（即便连接用户为 superuser），权限校验基于
 *    `current_user` 而非 `session_user`，并由 `invariants.test.ts` 持续验证。
 */

import { Pool, type PoolClient } from 'pg'
import { redactDatabaseUrl, redactError } from '../shared/redact.js'
import {
  assertKeelDatabaseIdentity,
  type KeelDatabaseIdentityReport,
  resolveKeelDatabaseUrl,
} from './db-identity.js'

export type KeelRole = 'keel_control' | 'keel_execution' | 'keel_ingress'

const PG_INFRA_SQLSTATES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '53000',
  '53100',
  '53200',
  '53300',
  '57P01',
  '57P02',
  '57P03',
])

const NETWORK_INFRA_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNABORTED',
])

function positiveIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (!raw || !/^[1-9]\d*$/.test(raw)) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Math.min(max, Math.max(min, parsed))
}

function optionalStatementTimeoutMs(): number | undefined {
  const raw = process.env.KEEL_DB_STATEMENT_TIMEOUT_MS?.trim()
  if (!raw || !/^[1-9]\d*$/.test(raw)) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * 识别 PostgreSQL 连接/停服/磁盘满/超载与网络中断类基础设施故障，
 * 避免将其误判为业务/代码返工或触发重复交付。
 */
export function isDatabaseInfraError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 3) return false
  if (typeof error === 'object') {
    const obj = error as {
      readonly code?: unknown
      readonly cause?: unknown
      readonly message?: unknown
    }
    if (typeof obj.code === 'string') {
      const code = obj.code.trim().toUpperCase()
      if (PG_INFRA_SQLSTATES.has(code) || NETWORK_INFRA_CODES.has(code)) {
        return true
      }
    }
    if (obj.cause !== undefined && isDatabaseInfraError(obj.cause, depth + 1)) {
      return true
    }
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return (
    /Connection terminated unexpectedly/i.test(message) ||
    /Client has encountered a connection error/i.test(message) ||
    /timeout exceeded when trying to connect/i.test(message)
  )
}

export function connectionString(): string {
  return resolveKeelDatabaseUrl(process.env)
}

/**
 * 返回脱敏后的数据库连接串，用于健康检查、控制台展示与诊断输出，
 * 确保用户名、密码与查询凭据不会暴露在响应或日志中。
 */
export function redactedConnectionString(): string {
  const raw = process.env.KEEL_DATABASE_URL?.trim() ?? ''
  if (raw === '') return '(未配置 KEEL_DATABASE_URL)'
  return redactDatabaseUrl(raw)
}

let pool: Pool | undefined
let verifiedIdentityPromise: Promise<KeelDatabaseIdentityReport> | undefined

export function getPool(): Pool {
  if (pool === undefined) {
    const statementTimeout = optionalStatementTimeoutMs()
    const created = new Pool({
      connectionString: connectionString(),
      max: positiveIntEnv('KEEL_DB_POOL_MAX', 10, 1, 100),
      idleTimeoutMillis: positiveIntEnv('KEEL_DB_IDLE_TIMEOUT_MS', 30_000, 1_000, 600_000),
      connectionTimeoutMillis: positiveIntEnv('KEEL_DB_CONNECT_TIMEOUT_MS', 10_000, 500, 120_000),
      application_name: 'keel',
      ...(statementTimeout === undefined ? {} : { statement_timeout: statementTimeout }),
    })
    // 防止空闲后端断开或 PG 重启时抛出未捕获 'error' 事件拖垮常驻进程
    created.on('error', (err) => {
      console.error('[keel-db] idle pool client error:', redactError(err))
    })
    pool = created
    verifiedIdentityPromise = undefined
  }
  return pool
}

export async function closePool(): Promise<void> {
  verifiedIdentityPromise = undefined
  if (pool !== undefined) {
    await pool.end()
    pool = undefined
  }
}

async function ensurePoolIdentityVerified(activePool: Pool): Promise<KeelDatabaseIdentityReport> {
  if (verifiedIdentityPromise === undefined) {
    verifiedIdentityPromise = (async () => {
      const client = await activePool.connect()
      try {
        return await assertKeelDatabaseIdentity(client, { mode: 'runtime' })
      } finally {
        client.release()
      }
    })().catch((error) => {
      verifiedIdentityPromise = undefined
      throw error
    })
  }
  return verifiedIdentityPromise
}

/** 在首次使用前显式执行当前连接池的只读数据库身份确认。 */
export async function verifyConfiguredKeelDatabase(): Promise<KeelDatabaseIdentityReport> {
  return ensurePoolIdentityVerified(getPool())
}

async function withPoolClient<T>(
  tx: boolean,
  role: KeelRole | null,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const activePool = getPool()
  await ensurePoolIdentityVerified(activePool)
  const client = await activePool.connect()
  let releaseError: Error | undefined
  const onClientError = (err: Error) => {
    releaseError ??= err
  }
  client.on('error', onClientError)
  try {
    if (tx) {
      await client.query('BEGIN')
      if (role !== null) {
        await client.query(`SET LOCAL ROLE ${role}`)
      }
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    }
    return await fn(client)
  } catch (e) {
    if (e instanceof Error && isDatabaseInfraError(e)) {
      releaseError ??= e
    }
    if (tx) {
      await client.query('ROLLBACK').catch(() => undefined)
    }
    throw e
  } finally {
    client.removeListener('error', onClientError)
    client.release(releaseError)
  }
}

/**
 * 以指定角色执行一段操作。
 *
 * 用 SET LOCAL ROLE + 事务，保证角色不会泄漏到连接池中的下一个使用者 ——
 * 事务结束时 SET LOCAL 自动失效。
 */
export async function asRole<T>(
  role: KeelRole,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withPoolClient(true, role, fn)
}

/** 以连接用户（属主）身份执行 —— 仅用于测试装置与迁移，生产代码不应使用 */
export async function asOwner<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withPoolClient(false, null, fn)
}

/**
 * 以属主身份执行一段**单事务**操作。
 *
 * 与 `asRole` 的唯一区别是不降权；与 `asOwner` 的区别是有明确的事务边界。
 * 用于 repo 绑定这类「先查后写，中途失败必须整体回滚」的管理操作。
 */
export async function asOwnerTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withPoolClient(true, null, fn)
}
