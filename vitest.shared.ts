import { configDefaults } from 'vitest/config'
import { DEFAULT_TEST_DATABASE_URL } from './vitest.db.js'

export {
  baseDatabaseUrl,
  DEFAULT_MAX_TEST_WORKERS,
  DEFAULT_TEST_DATABASE_URL,
  parseDatabaseName,
  quotePgIdentifier,
  resolveTestWorkerCount,
  withDatabaseName,
  workerDatabaseName,
  workerDatabaseUrl,
} from './vitest.db.js'

/**
 * 两套配置共享的部分。
 *
 * 抽出来是因为验收配置**不能**用 `mergeConfig` 继承默认配置：
 * `mergeConfig` 对数组是**拼接**而非覆盖，于是基础配置里那条
 * 「排除 `*.acceptance.test.ts`」会被一并继承下来，
 * 结果验收命令一个测试都匹配不到 —— 而且是安静地匹配不到。
 *
 * 这个坑是反例验证抓出来的：故意把验收测试改名后，命令的报错
 * 暴露了 `exclude` 里仍有那条规则。
 */
export const SHARED_TEST_CONFIG = {
  globalSetup: ['./vitest.globalSetup.ts'],

  // 默认保持串行（例如验收测试与单 worker 调试）；
  // 默认回归套件在 vitest.config.ts 中为每个 fork worker 克隆独立 Postgres 库后开启并行。
  fileParallelism: false,

  env: {
    KEEL_DATABASE_URL: process.env.KEEL_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL,
  },
} as const

/** 两套配置都要排除的东西（node_modules、dist 等），不含测试分层规则 */
export const BASE_EXCLUDE = [
  ...configDefaults.exclude,
  // 会话 worktree 落在仓库内（.claude/worktrees/<session>，由 .git/info/exclude 忽略）。
  // 不排除的话 `pnpm run check` 会把另一个分支的测试也跑一遍 —— 结果不可信。
  '**/.claude/worktrees/**',
]

/** 验收测试的文件名约定。分层规则只有这一条，两处引用同一个常量 */
export const ACCEPTANCE_GLOB = '**/*.acceptance.test.ts'
