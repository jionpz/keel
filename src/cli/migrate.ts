import { parseMigrationCliArgs, runControlledMigrations } from '../fact/db-migrate.js'
import { redactError } from '../shared/redact.js'

export const MIGRATE_HELP = `用法: keel db-migrate [up|down|redo|...] [选项]

说明:
  仅读取显式配置的 KEEL_DATABASE_URL，并忽略环境中的通用 DATABASE_URL。
  执行任何 DDL 前先在目标连接上校验 Keel 数据库身份，防止误写业务库。

选项:
  --allow-empty-init               显式授权初始化全新空数据库（或设 KEEL_DB_INIT_ALLOW_EMPTY=1）
  --expect-db-identity <fp>        校验目标数据库实测身份指纹（仅供受控升级内部校验）
  --help, -h                       显示帮助`

export async function migrateMain(argv: readonly string[]): Promise<void> {
  const parsed = parseMigrationCliArgs(argv)
  if (parsed.help) {
    console.log(MIGRATE_HELP)
    return
  }

  const result = await runControlledMigrations({
    args: argv,
    allowEmptyInit: parsed.allowEmptyInit,
    ...(parsed.expectedFingerprint === undefined
      ? {}
      : { expectedFingerprint: parsed.expectedFingerprint }),
  })
  if (result.stdout.trim() !== '') {
    process.stdout.write(result.stdout)
  }
  if (result.stderr.trim() !== '') {
    process.stderr.write(redactError(result.stderr))
  }
}

const invokedDirectly =
  process.argv[1]?.endsWith('migrate.ts') === true ||
  process.argv[1]?.endsWith('migrate.js') === true

if (invokedDirectly) {
  migrateMain(process.argv.slice(2)).catch((error) => {
    console.error(`keel db-migrate: ${redactError(error)}`)
    process.exitCode = 1
  })
}
