/**
 * PostgreSQL 16 连接池生命周期、断连恢复、基础设施故障分类与派生投影一致性测试（#394 切片 D）。
 */

import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  reconcileDerivedProjections,
  verifyDerivedProjections,
} from '../control/managed/projection-integrity.js'
import { serviceReasonCode } from '../control/service/runtime.js'
import {
  asOwner,
  asRole,
  closePool,
  connectionString,
  getPool,
  isDatabaseInfraError,
} from './db.js'
import { acquireResidentLock } from './resident-lock.js'

const PKG_DIGEST_A = 'a'.repeat(64)
const PKG_DIGEST_B = 'b'.repeat(64)
const CONFIG_DIGEST = 'c'.repeat(64)
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('PostgreSQL 16 事实层可靠性与连接池防崩溃', () => {
  it('asRole 抛出异常自动回滚，正常返回提交，且 SET LOCAL ROLE 不泄漏到池复用', async () => {
    const repoId = randomUUID()
    const wfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/keel-db-test.git', 'main', 'keel')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST_A,
      ])
    })

    await expect(
      asRole('keel_control', async (c) => {
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit,
             worktree_root, request, scope_paths, completion_target, status
           ) VALUES ($1, $2, $3, $4, $5, '/tmp/keel-db-wt', 'rollback check', '["src/"]'::jsonb, 'pr_ready', 'ROUTING')`,
          [wfId, repoId, PKG_DIGEST_A, CONFIG_DIGEST, BASE_SHA],
        )
        throw new Error('simulated rollback')
      }),
    ).rejects.toThrow('simulated rollback')

    const countAfterRollback = await asRole('keel_control', async (c) => {
      const r = await c.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM managed_workflow WHERE id=$1',
        [wfId],
      )
      return r.rows[0]?.count
    })
    expect(countAfterRollback).toBe('0')

    // 使用 keel_execution 后再借池跑 keel_control / asOwner，role 绝不泄漏
    const execUser = await asRole('keel_execution', async (c) => {
      const r = await c.query<{ u: string }>('SELECT current_user::text AS u')
      return r.rows[0]?.u
    })
    expect(execUser).toBe('keel_execution')

    const ctrlUser = await asRole('keel_control', async (c) => {
      const r = await c.query<{ u: string }>('SELECT current_user::text AS u')
      return r.rows[0]?.u
    })
    expect(ctrlUser).toBe('keel_control')

    const ownerUser = await asOwner(async (c) => {
      const r = await c.query<{ u: string; su: string }>(
        'SELECT current_user::text AS u, session_user::text AS su',
      )
      return r.rows[0]
    })
    expect(ownerUser?.u).toBe(ownerUser?.su)
  })

  it('空闲池连接被服务端终止（pg_terminate_backend）时 pool.on(error) 护进程不崩溃并自动重连', async () => {
    const idleClient = await getPool().connect()
    const pidRes = await idleClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    const backendPid = pidRes.rows[0]?.pid
    expect(backendPid).toBeGreaterThan(0)
    idleClient.release()

    const unhandled: unknown[] = []
    const onError = (err: unknown) => {
      unhandled.push(err)
    }
    process.on('uncaughtException', onError)
    const admin = new Client({ connectionString: connectionString() })
    await admin.connect()
    try {
      await admin.query('SELECT pg_terminate_backend($1)', [backendPid])
      await new Promise((r) => setTimeout(r, 80))

      const okRes = await asRole('keel_control', async (c) => {
        const r = await c.query<{ n: number }>('SELECT 1 AS n')
        return r.rows[0]?.n
      })
      expect(okRes).toBe(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('uncaughtException', onError)
      await admin.end().catch(() => undefined)
    }
  })

  it('isDatabaseInfraError 与 serviceReasonCode 准确区分 PG 基础设施故障与普通 SQL 错误', () => {
    expect(isDatabaseInfraError({ code: '53100' })).toBe(true) // disk_full
    expect(isDatabaseInfraError({ code: '57P01' })).toBe(true) // admin_shutdown
    expect(isDatabaseInfraError({ code: '08006' })).toBe(true) // connection_failure
    expect(isDatabaseInfraError({ code: 'ECONNRESET' })).toBe(true)
    expect(isDatabaseInfraError(new Error('Connection terminated unexpectedly'))).toBe(true)
    expect(isDatabaseInfraError({ code: '23505' })).toBe(false) // unique_violation
    expect(isDatabaseInfraError({ code: '42P01' })).toBe(false) // undefined_table

    expect(serviceReasonCode({ code: '53100' })).toBe('DB_UNAVAILABLE')
    expect(serviceReasonCode({ code: 'ETIMEDOUT' })).toBe('TIMEOUT')
    expect(serviceReasonCode({ code: '23505' })).toBe('COMPONENT_ERROR')
  })

  it('acquireResidentLock 支持 verifyHeld 与连接中断时 onLost 通知（零未捕获崩溃）', async () => {
    const lostReasons: string[] = []
    const lock = await acquireResidentLock('keel-service', {
      onLost: (reason) => {
        lostReasons.push(reason)
      },
    })
    expect(lock).not.toBeNull()
    if (lock === null) return

    try {
      expect(lock.isAlive?.()).toBe(true)
      expect(await lock.verifyHeld?.()).toBe(true)

      const lockPid = await asOwner(async (c) => {
        const r = await c.query<{ pid: number }>(
          `SELECT pid FROM pg_locks
           WHERE locktype='advisory'
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND objid=3
             AND granted
           LIMIT 1`,
        )
        return r.rows[0]?.pid
      })
      expect(lockPid).toBeGreaterThan(0)

      await asOwner((c) => c.query('SELECT pg_terminate_backend($1)', [lockPid]))
      for (let i = 0; i < 20 && lostReasons.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }

      expect(lostReasons.length).toBeGreaterThanOrEqual(1)
      expect(lock.isAlive?.()).toBe(false)
      expect(await lock.verifyHeld?.()).toBe(false)
    } finally {
      await lock.release()
    }
  })

  it('verifyDerivedProjections 与 reconcileDerivedProjections 准确检测并幂等修复过期派生残留', async () => {
    const clean = await verifyDerivedProjections()
    expect(clean.ok).toBe(true)
    expect(clean.anomalies).toEqual([])

    const repoId = randomUUID()
    const wfId = randomUUID()
    const taskId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/keel-proj.git', 'main', 'keel')`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_package(digest, body)
         VALUES ($1, '{}'::jsonb), ($2, '{}'::jsonb)`,
        [PKG_DIGEST_A, PKG_DIGEST_B],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit,
           worktree_root, request, scope_paths, external_issue, completion_target, status
         ) VALUES ($1, $2, $3, $4, $5, '/tmp/keel-proj-wt', 'proj check', '["src/"]'::jsonb, '#77', 'pr_ready', 'RUNNING')`,
        [wfId, repoId, PKG_DIGEST_A, CONFIG_DIGEST, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, completion_target, status
         ) VALUES ($1, $2, $3, 'T-77', 'proj ticket', $4, '/tmp/keel-proj-wt', 'land', 'pr_ready', 'MERGED')`,
        [taskId, repoId, PKG_DIGEST_B, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_merge_queue_slot(repo_id, base_branch, holder_task_id, holder_head_sha, lease_token, lease_until)
         VALUES ($1, 'main', $2, $3, $4, now() + interval '5 minutes')`,
        [repoId, taskId, BASE_SHA, randomUUID()],
      )
      await c.query(
        `INSERT INTO repo_issue_intake_status(repo_id, issue_number, issue_title, status, reason, first_seen_at, updated_at)
         VALUES ($1, 77, 'already accepted', 'queued_capacity', 'capacity full', now(), now())`,
        [repoId],
      )
    })

    const dryRes = await reconcileDerivedProjections({ dryRun: true })
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.before.ok).toBe(false)
    expect(dryRes.before.anomalies.map((a) => a.kind).sort()).toEqual([
      'stale_intake_status',
      'stale_merge_queue_slot',
    ])
    expect(dryRes.cleanedMergeQueueSlots).toBe(0)
    expect(dryRes.cleanedIntakeStatuses).toBe(0)

    const applied = await reconcileDerivedProjections({ dryRun: false })
    expect(applied.dryRun).toBe(false)
    expect(applied.cleanedMergeQueueSlots).toBe(1)
    expect(applied.cleanedIntakeStatuses).toBe(1)
    expect(applied.after.ok).toBe(true)
    expect(applied.after.anomalies).toEqual([])
  })
})
