import type { PoolClient } from 'pg'
import { vi } from 'vitest'
import * as db from '../fact/db.js'

/** 对同一固定夹具运行真实控制查询与状态变更，回滚后再跑另一臂。不用于检验并发或事务交错。 */
export async function rollbackControlProbe<T>(
  probe: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const actual = db.asRole
  const rollback = new Error('还原隔离配对输入')
  let observed: { readonly result: T } | undefined
  try {
    await actual('keel_control', async (client) => {
      const scoped = vi.spyOn(db, 'asRole').mockImplementation(async (role, work) => {
        if (role !== 'keel_control') throw new Error('这个配对只允许真实 keel_control 事务')
        return work(client)
      })
      try {
        observed = { result: await probe(client) }
      } finally {
        scoped.mockRestore()
      }
      throw rollback
    })
  } catch (error) {
    if (error === rollback && observed !== undefined) return observed.result
    throw error
  }
  throw new Error('隔离配对未回滚')
}
