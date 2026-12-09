import { baseDatabaseUrl, RUN_PID_ENV, workerDatabaseUrl } from './vitest.db.js'

const poolId = process.env.VITEST_POOL_ID
if (!poolId) {
  throw new Error('测试 worker 缺少 VITEST_POOL_ID，拒绝回退到共享测试库')
}
const runPid = process.env[RUN_PID_ENV]
if (!runPid) {
  throw new Error(`测试 worker 缺少 ${RUN_PID_ENV}，拒绝回退到共享测试库 (#452)`)
}

// 先固化基线连接串，防止同一 fork worker 连续执行多个测试文件时重复拼接后缀。
const baseUrl = baseDatabaseUrl()
process.env.KEEL_TEST_BASE_DATABASE_URL = baseUrl
process.env.KEEL_DATABASE_URL = workerDatabaseUrl(baseUrl, poolId, runPid)
