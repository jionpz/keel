import { createHash } from 'node:crypto'
import { availableParallelism, totalmem } from 'node:os'

export const DEFAULT_MAX_TEST_WORKERS = 8
const MAX_ALLOWED_TEST_WORKERS = 16
const BYTES_PER_TEST_WORKER = 1024 ** 3
export const DEFAULT_TEST_DATABASE_URL = 'postgres://localhost/keel_test'

/** globalSetup 写入、worker 读取：本次 vitest 主进程 PID，用来区分同一工作树内的并发运行 (#452) */
export const RUN_PID_ENV = 'KEEL_TEST_RUN_PID'

/**
 * 解析测试并发 worker 数。
 *
 * 默认最多取 8 个 worker（4 核 CI runner 仍受 CPU 上限约束为 4），并按主机物理内存每 GiB 最多 1 个 worker 收敛，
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
 * 工作树标识：不同工作树的 worker 库名互不相同。
 * 同一工作树内的并发运行再由 run PID 区分，见 {@link workerDatabaseName}。
 */
export function worktreeTag(root: string = process.cwd()): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 8)
}

function normalizePositiveInt(value: number | string, label: string): string {
  const id = String(value).trim()
  if (!/^[1-9]\d*$/.test(id)) {
    throw new Error(`${label} 必须是正整数，当前为：${value}`)
  }
  return id
}

/** 本工作树全部 worker 库共享的前缀；用于启动时扫描残留库 */
export function worktreeDatabasePrefix(baseDbName: string, tag: string = worktreeTag()): string {
  return `${baseDbName}_${tag}_p`
}

/**
 * worker 库名：`<base>_<worktreeTag>_p<runPid>_w<poolId>`。
 *
 * runPid 是 vitest 主进程 PID，保证同一工作树内并发启动的两次 vitest 不会互删库 (#452)。
 */
export function workerDatabaseName(
  baseDbName: string,
  poolId: number | string,
  runPid: number | string,
  tag: string = worktreeTag(),
): string {
  const id = normalizePositiveInt(poolId, 'worker poolId')
  const pid = normalizePositiveInt(runPid, 'run PID')
  const name = `${worktreeDatabasePrefix(baseDbName, tag)}${pid}_w${id}`
  if (Buffer.byteLength(name) > 63) {
    throw new Error(`worker 库名超过 Postgres 63 字节限制：${name}`)
  }
  return name
}

export function workerDatabaseUrl(
  connectionUrl: string,
  poolId: number | string,
  runPid: number | string,
): string {
  return withDatabaseName(
    connectionUrl,
    workerDatabaseName(parseDatabaseName(connectionUrl), poolId, runPid),
  )
}

/** 从本工作树的 worker 库名中解析出 run PID；不属于本工作树或格式不符时返回 null */
export function parseRunPid(
  databaseName: string,
  baseDbName: string,
  tag: string = worktreeTag(),
): number | null {
  const prefix = worktreeDatabasePrefix(baseDbName, tag)
  if (!databaseName.startsWith(prefix)) return null
  const match = /^([1-9]\d*)_w[1-9]\d*$/.exec(databaseName.slice(prefix.length))
  return match ? Number.parseInt(match[1] as string, 10) : null
}

/** 进程是否仍存活；EPERM 说明进程存在但属于他人，按存活处理以免误删 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}
