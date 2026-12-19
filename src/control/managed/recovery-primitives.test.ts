/** 共享恢复与非业务退出事务原语回归测试（隔离真实 PostgreSQL 16）。 */

import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import {
  computeNonBusinessCooldownRetryAt,
  lockGuardedTaskForRecoveryInTx,
  pauseTaskNonBusinessInTx,
  resumeTaskToReadyInTx,
} from './recovery-primitives.js'

const PKG_DIGEST = 'b'.repeat(64)
const BASE_SHA = 'abcdef1234567890abcdef1234567890abcdef12'

describe('recovery-primitives 共享恢复状态转移原语', () => {
  afterAll(async () => {
    await closePool()
  })

  it('computeNonBusinessCooldownRetryAt 精确累加冷却时长', () => {
    expect(computeNonBusinessCooldownRetryAt('2026-12-10T10:00:00.000Z', 300_000)).toBe(
      '2026-12-10T10:05:00.000Z',
    )
  })

  it('lockGuardedTaskForRecoveryInTx 严格拦停人工暂停前缀与人工暂停事件，并校检控制代次', async () => {
    const repoId = randomUUID()
    const manualPrefixTask = randomUUID()
    const manualEventTask = randomUUID()
    const autoPausedTask = randomUUID()
    const now = '2026-12-10T10:00:00.000Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', $2, 'main', 'keel')`,
        [repoId, `https://github.com/acme/rec-prim-${repoId.slice(0, 8)}.git`],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT (digest) DO NOTHING`,
        [PKG_DIGEST],
      )
      const insertPaused = async (id: string, slug: string, lastError: string) => {
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, control_generation, last_error
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt', 'execute', 'PAUSED', 'branch_ready', 2, $6)`,
          [id, repoId, PKG_DIGEST, slug, BASE_SHA, lastError],
        )
      }
      await insertPaused(manualPrefixTask, 'M-1', 'PAUSED_BY_USER: operator hold')
      await insertPaused(manualEventTask, 'M-2', 'RUN_TIMEOUT: transient')
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketPaused', '{"reason":"manual hold"}'::jsonb, $2)`,
        [manualEventTask, now],
      )
      await insertPaused(autoPausedTask, 'A-1', 'RUN_TIMEOUT: transient')
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketPaused', '{"code":"RUN_TIMEOUT"}'::jsonb, $2)`,
        [autoPausedTask, now],
      )
    })

    await asRole('keel_control', async (c) => {
      expect(await lockGuardedTaskForRecoveryInTx(c, { taskId: manualPrefixTask })).toBeNull()
      expect(await lockGuardedTaskForRecoveryInTx(c, { taskId: manualEventTask })).toBeNull()
      expect(
        await lockGuardedTaskForRecoveryInTx(c, { taskId: autoPausedTask, expectedGeneration: 1 }),
      ).toBeNull()

      const locked = await lockGuardedTaskForRecoveryInTx(c, {
        taskId: autoPausedTask,
        expectedGeneration: 2,
      })
      expect(locked?.id).toBe(autoPausedTask)
      if (locked === null) return

      const resumed = await resumeTaskToReadyInTx(c, locked, {
        now,
        nextMaxAttempts: 34,
        handoff: { recovered: true },
        eventType: 'ManagedTicketResumed',
        eventPayload: { reason: 'unit_test_resume' },
      })
      expect(resumed.controlGeneration).toBe(3)
    })

    const afterResume = (
      await asRole('keel_control', (c) =>
        c.query<{
          status: string
          control_generation: number
          max_attempts: number
          last_error: string | null
          handoff: Record<string, unknown>
        }>(
          'SELECT status, control_generation, max_attempts, last_error, handoff FROM managed_ticket_task WHERE id=$1',
          [autoPausedTask],
        ),
      )
    ).rows[0]
    expect(afterResume).toEqual({
      status: 'READY',
      control_generation: 3,
      max_attempts: 34,
      last_error: null,
      handoff: { recovered: true },
    })

    // 再执行 pauseTaskNonBusinessInTx 验证原子暂停、递增代次与双事件写入
    await asRole('keel_control', async (c) => {
      const readyLocked = await lockGuardedTaskForRecoveryInTx(c, {
        taskId: autoPausedTask,
        expectedStatus: 'READY',
        rejectManualPause: false,
      })
      expect(readyLocked?.status).toBe('READY')
      if (readyLocked === null) return
      const paused = await pauseTaskNonBusinessInTx(c, readyLocked, {
        lastError: 'CHECK_REOBSERVE_EXHAUSTED: timeout',
        handoff: { supervision: { non_business_exit: { code: 'CHECK_REOBSERVE_EXHAUSTED' } } },
        now,
        bumpControlGeneration: true,
        pausedEventPayload: { code: 'CHECK_REOBSERVE_EXHAUSTED' },
        nonBusinessExitEventPayload: { code: 'CHECK_REOBSERVE_EXHAUSTED', ownerOnly: false },
      })
      expect(paused.controlGeneration).toBe(4)
    })

    const events = (
      await asRole('keel_control', (c) =>
        c.query<{ type: string }>(
          'SELECT type FROM managed_ticket_event WHERE task_id=$1 ORDER BY seq ASC',
          [autoPausedTask],
        ),
      )
    ).rows.map((r) => r.type)
    expect(events).toContain('ManagedTicketResumed')
    expect(events).toContain('ManagedNonBusinessExit')
  })
})
