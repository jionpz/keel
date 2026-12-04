import { defineConfig } from 'vitest/config'
import { baseDatabaseUrl, resolveTestWorkerCount } from './vitest.db.js'
import { ACCEPTANCE_GLOB, BASE_EXCLUDE, SHARED_TEST_CONFIG } from './vitest.shared.js'

const workerCount = resolveTestWorkerCount()
const parallel = workerCount > 1

export default defineConfig({
  // web/src 下的 .tsx 用 React 17+ 的自动 JSX 运行时；根 tsconfig 不声明 jsx，
  // 不显式指定时 Vitest 会按 classic 运行时编译，测试里直接报 `React is not defined`。
  esbuild: { jsx: 'automatic', jsxImportSource: 'react' },

  test: {
    ...SHARED_TEST_CONFIG,

    pool: 'forks',
    // 每个 fork worker 绑定各自克隆出的 Postgres 测试库（`<base>_w<poolId>`），
    // 避免 beforeEach 的 TRUNCATE 互相清库，同时让 DB 与纯单测并发执行。
    fileParallelism: parallel,
    poolOptions: {
      forks: {
        maxForks: workerCount,
      },
    },
    setupFiles: parallel ? ['./vitest.workerSetup.ts'] : [],
    env: {
      ...SHARED_TEST_CONFIG.env,
      ...(parallel ? { KEEL_TEST_BASE_DATABASE_URL: baseDatabaseUrl() } : {}),
    },

    include: ['src/**/*.test.ts', 'web/src/**/*.test.ts', 'web/src/**/*.test.tsx'],

    // 验收测试不进默认 check —— 理由见 src/acceptance/README.md。
    //
    // 一句话：它们的断言依赖模型「说了什么」，因此天然有波动；
    // 一个 flaky 测试留在默认 check 里，会侵蚀 check 本身的可信度。
    //
    // 这**不是**「不可用就跳过」：它们没有被静默跳过，而是移到了
    // `pnpm run test:acceptance`，条件不满足时明确失败。
    // 宿主沙箱探针需要在沙箱外证明隔离边界，由 check:isolation 单独执行。
    exclude: [...BASE_EXCLUDE, ACCEPTANCE_GLOB, '**/*.isolation.test.ts'],
  },
})
