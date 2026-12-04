import { availableParallelism } from 'node:os'

export const DEFAULT_MAX_TEST_WORKERS = 4
const MAX_ALLOWED_TEST_WORKERS = 16
export const DEFAULT_TEST_DATABASE_URL = 'postgres://localhost/keel_test'

/**
 * 解析测试并发 worker 数。
 *
 * 默认最多取 4 个 worker（兼顾本地多核与 GitHub Runner 内存/连接预算）；
 * 设置 `KEEL_TEST_WORKERS=1` 可退回单线程串行执行。对非法值 fail-closed，避免静默忽略。
 */
export function resolveTestWorkerCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KEEL_TEST_WORKERS?.trim()
  if (raw !== undefined && raw !== '') {
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new Error(`KEEL_TEST_WORKERS 必须是正整数，当前为：${raw}`)
    }
    return Math.min(Number.parseInt(raw, 10), MAX_ALLOWED_TEST_WORKERS)
  }
  return Math.min(DEFAULT_MAX_TEST_WORKERS, Math.max(1, availableParallelism()))
}

export function baseDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.KEEL_TEST_BASE_DATABASE_URL ?? env.KEEL_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL
}

export function parseDatabaseName(connectionUrl: string): string {
  const parsed = new URL(connectionUrl)
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`不支持的数据库协议：${parsed.protocol}`)
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  if (!dbName) {
    throw new Error('KEEL_DATABASE_URL 缺少数据库名')
  }
  return dbName
}

export function withDatabaseName(connectionUrl: string, databaseName: string): string {
  const parsed = new URL(connectionUrl)
  parsed.pathname = `/${encodeURIComponent(databaseName)}`
  return parsed.toString()
}

export function workerDatabaseName(baseDbName: string, poolId: number | string): string {
  const id = String(poolId).trim()
  if (!/^[1-9]\d*$/.test(id)) {
    throw new Error(`worker poolId 必须是正整数，当前为：${poolId}`)
  }
  return `${baseDbName}_w${id}`
}

export function workerDatabaseUrl(connectionUrl: string, poolId: number | string): string {
  return withDatabaseName(connectionUrl, workerDatabaseName(parseDatabaseName(connectionUrl), poolId))
}

export function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}
