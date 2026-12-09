import { createHash } from 'node:crypto'
import { availableParallelism, totalmem } from 'node:os'

export const DEFAULT_MAX_TEST_WORKERS = 4
const MAX_ALLOWED_TEST_WORKERS = 16
const BYTES_PER_TEST_WORKER = 1024 ** 3
export const DEFAULT_TEST_DATABASE_URL = 'postgres://localhost/keel_test'

/**
 * 解析测试并发 worker 数。
 *
 * 默认最多取 4 个 worker，并按主机物理内存每 GiB 最多 1 个 worker 收敛，
 * 避免 2 GB 左右小内存容器/WSL 并发跑满导致 PG 与 Vitest 争抢超时；
 * 设置 `KEEL_TEST_WORKERS=1` 可退回单线程串行执行。对非法值 fail-closed，避免静默忽略。
 */
export function resolveTestWorkerCount(
  env: NodeJS.ProcessEnv = process.env,
  totalMemoryBytes: number = totalmem(),
): number {
  const raw = env.KEEL_TEST_WORKERS?.trim()
  if (raw !== undefined && raw !== '') {
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new Error(`KEEL_TEST_WORKERS 必须是正整数，当前为：${raw}`)
    }
    return Math.min(Number.parseInt(raw, 10), MAX_ALLOWED_TEST_WORKERS)
  }
  const cpuCap = Math.max(1, availableParallelism())
  const memCap = Math.max(1, Math.floor(totalMemoryBytes / BYTES_PER_TEST_WORKER))
  return Math.min(DEFAULT_MAX_TEST_WORKERS, cpuCap, memCap)
}

/**
 * 测试基准库解析故意不读取环境里的 `DATABASE_URL`，防止回归测试误把开发或生产库当成测试库执行 TRUNCATE。
 */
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

/**
 * 工作树标识：同一台机器上多个工作树并发跑测试时，worker 库名必须互不相同，
 * 否则一方 globalSetup 的 DROP ... WITH (FORCE) 会删掉另一方正在用的库。
 *
 * 已知限制：该标识只区分不同工作树。同一工作树内并发启动两次 vitest 仍会互删库
 * （实测约 461 个用例失败），因此同一工作树内请串行跑测试。按 PID 隔离需配套
 * 残留库清理，暂不实现。
 */
export function worktreeTag(root: string = process.cwd()): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 8)
}

export function workerDatabaseName(
  baseDbName: string,
  poolId: number | string,
  tag: string = worktreeTag(),
): string {
  const id = String(poolId).trim()
  if (!/^[1-9]\d*$/.test(id)) {
    throw new Error(`worker poolId 必须是正整数，当前为：${poolId}`)
  }
  return `${baseDbName}_${tag}_w${id}`
}

export function workerDatabaseUrl(connectionUrl: string, poolId: number | string): string {
  return withDatabaseName(connectionUrl, workerDatabaseName(parseDatabaseName(connectionUrl), poolId))
}

export function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}
