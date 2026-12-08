/**
 * 常驻进程单实例锁 —— PostgreSQL 会话级 advisory lock。
 *
 * 为什么用会话级 advisory lock：
 *   - 不新增外部服务，数据库本来就是常驻进程的必需依赖；
 *   - 锁绑定**后端连接**：进程正常退出显式解锁，`kill -9` / 掉电由服务器
 *     在连接断开时自动释放 —— 不需要 pidfile，也不需要手工清理；
 *   - 锁的键空间属于当前数据库，同库不同机器同样互斥（不是「同一台机器」）。
 *
 * 为什么用**专用连接**而不是连接池：池里的连接会随事务归还、被回收，
 * 锁的存活期就不受进程控制；池化连接还可能被 `pool.end()` 提前收掉。
 *
 * classid 固定为 ASCII `KEEL`（0x4b45454c），objid 按角色区分，
 * poller 与 keel-service 各自一个命名空间。
 */

import { Client } from 'pg'
import { redactError } from '../shared/redact.js'
import { connectionString } from './db.js'
import { assertKeelDatabaseIdentity } from './db-identity.js'

export type ResidentRole = 'poller' | 'keel-service' | 'keel-upgrade'

/** advisory lock 的 classid：ASCII "KEEL" */
export const RESIDENT_LOCK_CLASS_ID = 0x4b45454c

/** 每个常驻角色一个 objid —— 不同的锁互不阻塞 */
export const RESIDENT_LOCK_OBJ_IDS = {
  poller: 1,
  'keel-service': 3,
  'keel-upgrade': 4,
} as const satisfies Record<ResidentRole, number>

export interface AcquireResidentLockOptions {
  /** 锁连接意外断开或丢失会话时触发（至多触发一次）。 */
  readonly onLost?: (reason: string) => void
}

export interface ResidentLock {
  readonly role: ResidentRole
  /** 返回持有本会话锁的 PostgreSQL `pg_backend_pid()`（用于实例与锁归属核验）。 */
  readonly backendPid?: number
  /** 返回当前本地会话是否仍然存活（未释放且底层连接未断开）。 */
  readonly isAlive?: () => boolean
  /** 主动向当前 PG 会话核验 advisory lock 是否仍然由本连接实际持有。 */
  readonly verifyHeld?: () => Promise<boolean>
  /** 幂等：先 unlock 再 end；释放失败不改变调用方退出码 */
  release(): Promise<void>
}

/**
 * 尝试获取某个角色的单实例锁。
 *
 * - 拿到 → 返回 `ResidentLock`；
 * - 同库同角色已被持有 → 返回 `null`（明确的「已有实例」，由调用方决定退出）；
 * - 连接 / 查询失败 → 原样抛出（不能把基础设施故障说成「已有实例」）。
 *
 * 连接失败时尽力关闭客户端，避免半开连接留在事件循环里。
 */
export async function acquireResidentLock(
  role: ResidentRole,
  options: AcquireResidentLockOptions = {},
): Promise<ResidentLock | null> {
  const client = new Client({ connectionString: connectionString() })
  const values = [RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS[role]]
  let alive = false
  let released = false
  let lostNotified = false

  const notifyLost = (reason: string) => {
    alive = false
    if (!released && !lostNotified) {
      lostNotified = true
      options.onLost?.(reason)
    }
  }

  client.on('error', (error) => {
    notifyLost(lockErrorMessage(error))
  })
  client.on('end', () => {
    notifyLost('advisory lock connection ended unexpectedly')
  })

  try {
    await client.connect()
    await assertKeelDatabaseIdentity(client, { mode: 'runtime' })
    const result = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::int, $2::int) AS locked',
      values,
    )
    if (result.rows[0]?.locked !== true) {
      // 已有人持有：这条连接没有锁，直接收掉
      released = true
      await client.end().catch(() => undefined)
      return null
    }
    alive = true
    let backendPid: number | undefined
    const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    if (typeof pidRes.rows[0]?.pid === 'number' && Number.isInteger(pidRes.rows[0].pid)) {
      backendPid = pidRes.rows[0].pid
    }
    return {
      role,
      ...(backendPid === undefined ? {} : { backendPid }),
      isAlive: () => alive && !released,
      async verifyHeld(): Promise<boolean> {
        if (!alive || released) return false
        try {
          const res = await client.query<{ held: boolean }>(
            `SELECT EXISTS (
             SELECT 1 FROM pg_locks
             WHERE locktype = 'advisory'
               AND pid = pg_backend_pid()
               AND classid = $1::oid
               AND objid = $2::oid
               AND granted
           ) AS held`,
            values,
          )
          const held = res.rows[0]?.held === true
          if (!held) notifyLost('advisory lock no longer granted on backend session')
          return held
        } catch (error) {
          notifyLost(lockErrorMessage(error))
          return false
        }
      },
      async release(): Promise<void> {
        if (released) return
        released = true
        alive = false
        // 先显式解锁，让「已释放」早于连接拆除；两步失败都吞掉 ——
        // 进程已经干完活了，释放失败只说明连接被对端提前关掉，不能改变退出码。
        await client
          .query('SELECT pg_advisory_unlock($1::int, $2::int)', values)
          .catch(() => undefined)
        await client.end().catch(() => undefined)
      },
    }
  } catch (error) {
    released = true
    await client.end().catch(() => undefined)
    throw error
  }
}

/**
 * 把获取锁时的错误变成可打印文案。
 *
 * `pg` 的错误消息可能带完整连接串（含用户名 / 密码）；这里只替换
 * `postgres://…` / `postgresql://…`，其余原样返回，便于定位问题。
 */
export function lockErrorMessage(error: unknown): string {
  return redactError(error)
}
