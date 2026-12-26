import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from 'pg'
import type { GlobalSetupContext } from 'vitest/node'
import { runControlledMigrations } from './src/fact/db-migrate.js'
import {
  baseDatabaseUrl,
  isProcessAlive,
  parseDatabaseName,
  parseRunPid,
  quotePgIdentifier,
  RUN_PID_ENV,
  resolveTestWorkerCount,
  withDatabaseName,
  workerDatabaseName,
  worktreeDatabasePrefix,
} from './vitest.db.js'

const TEMPLATE_BUSY_RETRIES = 40
const TEMPLATE_BUSY_DELAY_MS = 250

/**
 * 测试前置：确保测试库已迁移；默认回归套件为每个 worker 克隆独立测试库并在结束后清理。
 *
 * 不做「数据库不可用就跳过 DB 测试」的处理 —— 那是假绿：
 * 不变量测试全被跳过时，输出和「全部通过」看起来一样。
 * 数据库连不上就让测试失败，把问题暴露出来。
 *
 * 并发安全 (#452)：库名带本进程 PID，同一工作树内并发的两次 vitest 各用各的库；
 * 只终止基线库上的空闲连接，不碰另一次运行的活跃连接；启动时只回收 PID 已退出的残留库。
 */
export default async function setup(project?: GlobalSetupContext): Promise<() => Promise<void>> {
  const baseUrl = baseDatabaseUrl()
  await runControlledMigrations({
    args: ['up'],
    allowEmptyInit: true,
    env: { ...process.env, KEEL_DATABASE_URL: baseUrl },
  })

  // 只有挂了 workerSetup 的配置（默认回归套件）才使用 per-worker 库；验收配置保持原样。
  const setupFiles = project?.config.setupFiles ?? []
  const usesWorkerDbs = setupFiles.some((file) => file.includes('vitest.workerSetup'))
  if (!usesWorkerDbs) {
    return async () => {}
  }

  const configuredMax = project?.config.poolOptions?.forks?.maxForks
  const workerCount =
    typeof configuredMax === 'number' && configuredMax >= 1
      ? configuredMax
      : resolveTestWorkerCount()

  const runPid = process.pid
  // fork worker 在 globalSetup 之后才启动，会继承此环境变量。
  process.env[RUN_PID_ENV] = String(runPid)

  const baseDb = parseDatabaseName(baseUrl)
  const workerDbs = Array.from({ length: workerCount }, (_, index) =>
    workerDatabaseName(baseDb, index + 1, runPid),
  )
  const adminUrl = withDatabaseName(baseUrl, 'postgres')

  const client = new Client({ connectionString: adminUrl })
  await client.connect()
  try {
    await dropStaleRunDatabases(client, baseDb, runPid)
    for (const workerDb of workerDbs) {
      await client.query(`DROP DATABASE IF EXISTS ${quotePgIdentifier(workerDb)} WITH (FORCE)`)
      await createFromTemplate(client, workerDb, baseDb)
      // 仅对测试结束后即销毁的临时 worker 库关闭同步提交，与 CI / check-isolated 对齐，不修改基线库。
      await client.query(`ALTER DATABASE ${quotePgIdentifier(workerDb)} SET synchronous_commit = off`)
    }
  } finally {
    await client.end()
  }

  return async () => {
    const teardownClient = new Client({ connectionString: adminUrl })
    await teardownClient.connect()
    try {
      for (const workerDb of workerDbs) {
        await teardownClient.query(
          `DROP DATABASE IF EXISTS ${quotePgIdentifier(workerDb)} WITH (FORCE)`,
        )
      }
    } finally {
      await teardownClient.end()
    }
  }
}

/** 回收本工作树内 PID 已不存在的运行留下的库（被 kill 的运行来不及 teardown） */
async function dropStaleRunDatabases(client: Client, baseDb: string, runPid: number) {
  const prefix = worktreeDatabasePrefix(baseDb)
  const { rows } = await client.query<{ datname: string }>(
    'SELECT datname FROM pg_database WHERE left(datname, $2) = $1',
    [prefix, prefix.length],
  )
  for (const { datname } of rows) {
    const pid = parseRunPid(datname, baseDb)
    if (pid === null || pid === runPid || isProcessAlive(pid)) continue
    await client.query(`DROP DATABASE IF EXISTS ${quotePgIdentifier(datname)} WITH (FORCE)`)
  }
}

/** 模板库被其他会话占用时（并发运行正在迁移或克隆），只清空闲连接并短暂重试 */
async function createFromTemplate(client: Client, workerDb: string, baseDb: string) {
  for (let attempt = 1; ; attempt++) {
    await client.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid() AND state = 'idle'`,
      [baseDb],
    )
    try {
      await client.query(
        `CREATE DATABASE ${quotePgIdentifier(workerDb)} WITH TEMPLATE ${quotePgIdentifier(baseDb)}`,
      )
      return
    } catch (error) {
      // 55006 object_in_use：source database is being accessed by other users
      const busy = (error as { code?: string }).code === '55006'
      if (!busy || attempt >= TEMPLATE_BUSY_RETRIES) throw error
      await sleep(TEMPLATE_BUSY_DELAY_MS)
    }
  }
}
