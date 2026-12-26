import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import {
  createAndDriveToPrReady,
  setupRepoFixture,
} from '../../test-support/merge-queue-ownership-test-utils.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { acquireMergeQueueSlotInTx } from './merge-queue-store.js'
import { getManagedTicketTask } from './ticket-store.js'

vi.setConfig({ testTimeout: 60_000 })

const tempDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

describe('#590 候选选窗防饥饿', () => {
  it('#590 候选选窗 20 忙 1 健康防饥饿：20 个同仓占锁等待中的 PR_READY 不饿死第 21 个健康仓候选', {
    timeout: 180_000,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-590-window20-'))
    tempDirs.push(dir)
    const busyRepo = await setupRepoFixture(dir, { suffix: 'busy20' })
    const healthyRepo = await setupRepoFixture(dir, { suffix: 'healthy1' })

    // 制造 1 个持有 busyRepo/main 槽位的任务，并清掉其 PENDING check_target 避免被后续 runCheckGatewayOnce 顺带推进
    const holder = await createAndDriveToPrReady(dir, busyRepo, {
      file: 'src/busy-holder.ts',
      content: 'export const holder = 0\n',
      title: 'Busy holder',
      skipChecks: true,
    })
    await asOwner((c) =>
      c.query(`DELETE FROM managed_check_target WHERE task_id=$1`, [holder.taskId]),
    )
    const slotRes = await asOwner((c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: busyRepo.repoId,
        baseBranch: 'main',
        holderTaskId: holder.taskId,
        holderHeadSha: 'a'.repeat(40),
        leaseSeconds: 600,
        now: '2026-11-11T00:00:00.000Z',
      }),
    )
    expect(slotRes.acquired).toBe(true)

    // 先创建 20 个较早 updated_at 且在 busyRepo 上 PR_READY 的候选任务，再创建 1 个较晚 updated_at 的健康仓候选
    const busyTaskIds: string[] = []
    for (let i = 1; i <= 20; i++) {
      const busyItem = await createAndDriveToPrReady(dir, busyRepo, {
        file: `src/busy-item-${i}.ts`,
        content: `export const busyItem = ${i}\n`,
        title: `Busy queued item ${i}`,
      })
      busyTaskIds.push(busyItem.taskId)
    }

    // 临时锁定 healthyRepo/main 槽位，避免 createAndDriveToPrReady 内的 runCheckGatewayOnce 把第 21 个健康候选提前推进到 MERGING
    const tempHealthySlot = await asOwner((c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: healthyRepo.repoId,
        baseBranch: 'main',
        holderTaskId: holder.taskId,
        holderHeadSha: 'b'.repeat(40),
        leaseSeconds: 600,
        now: '2026-11-11T00:00:00.000Z',
      }),
    )
    expect(tempHealthySlot.acquired).toBe(true)

    const healthy = await createAndDriveToPrReady(dir, healthyRepo, {
      file: 'src/healthy-21st.ts',
      content: 'export const healthy21 = true\n',
      title: 'Healthy 21st candidate',
    })
    // 释放 healthyRepo 临时槽位，让 20 个 busy 候选与第 21 个健康候选一起从 PR_READY 参与候选评估
    await asOwner((c) =>
      c.query(`DELETE FROM managed_merge_queue_slot WHERE repo_id=$1`, [healthyRepo.repoId]),
    )
    expect((await getManagedTicketTask(healthy.taskId))?.status).toBe('PR_READY')

    // 刻意让 busy 的 20 个 updated_at 比 healthy 更早，检验选窗不按纯 FIFO 饿死第 21 个健康任务
    await asOwner(async (c) => {
      for (const [idx, tid] of busyTaskIds.entries()) {
        await c.query(`UPDATE managed_ticket_task SET updated_at=$2::timestamptz WHERE id=$1`, [
          tid,
          `2026-11-11T00:00:${String(idx + 1).padStart(2, '0')}.000Z`,
        ])
      }
      await c.query(
        `UPDATE managed_ticket_task SET updated_at='2026-11-11T00:05:00.000Z'::timestamptz WHERE id=$1`,
        [healthy.taskId],
      )
    })

    const evalAll = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: healthyRepo.hub,
      now: () => '2026-11-11T00:06:00.000Z',
    })
    expect(evalAll.ok).toBe(true)
    if (evalAll.ok) {
      expect(evalAll.value).toContainEqual(
        expect.objectContaining({ taskId: healthy.taskId, outcome: 'MERGING' }),
      )
    }
    expect((await getManagedTicketTask(healthy.taskId))?.status).toBe('MERGING')
  })
})
