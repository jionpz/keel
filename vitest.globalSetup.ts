import { Client } from 'pg'
import type { GlobalSetupContext } from 'vitest/node'
import { runControlledMigrations } from './src/fact/db-migrate.js'
import {
  baseDatabaseUrl,
  parseDatabaseName,
  quotePgIdentifier,
  resolveTestWorkerCount,
  withDatabaseName,
  workerDatabaseName,
} from './vitest.db.js'

/**
 * 测试前置：确保测试库已迁移；若启用文件并行，为每个 worker 克隆独立测试库并在结束后清理。
 *
 * 不做「数据库不可用就跳过 DB 测试」的处理 —— 那是假绿：
 * 不变量测试全被跳过时，输出和「全部通过」看起来一样。
 * 数据库连不上就让测试失败，把问题暴露出来。
 */
export default async function setup(project?: GlobalSetupContext): Promise<() => Promise<void>> {
  const baseUrl = baseDatabaseUrl()
  await runControlledMigrations({
    args: ['up'],
    allowEmptyInit: true,
    env: { ...process.env, KEEL_DATABASE_URL: baseUrl },
  })

  if (project?.config.fileParallelism !== true) {
    return async () => {}
  }

  const configuredMax = project.config.poolOptions?.forks?.maxForks
  const workerCount =
    typeof configuredMax === 'number' && configuredMax > 1
      ? configuredMax
      : resolveTestWorkerCount()
  if (workerCount <= 1) {
    return async () => {}
  }

  const baseDb = parseDatabaseName(baseUrl)
  const workerDbs = Array.from({ length: workerCount }, (_, index) =>
    workerDatabaseName(baseDb, index + 1),
  )
  const adminUrl = withDatabaseName(baseUrl, 'postgres')

  const client = new Client({ connectionString: adminUrl })
  await client.connect()
  try {
    // 清除基线库上可能残留的空闲连接，确保 CREATE DATABASE ... WITH TEMPLATE 不会报源库被占用。
    await client.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [baseDb],
    )
    for (const workerDb of workerDbs) {
      await client.query(`DROP DATABASE IF EXISTS ${quotePgIdentifier(workerDb)} WITH (FORCE)`)
      await client.query(
        `CREATE DATABASE ${quotePgIdentifier(workerDb)} WITH TEMPLATE ${quotePgIdentifier(baseDb)}`,
      )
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
