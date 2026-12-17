import { onTestFinished, vi } from 'vitest'
import * as cycle from '../control/managed/ticket-autonomous-cycle.js'
import {
  listManagedTicketStages,
  type ManagedTicketClaim,
  withManagedTicketClaim,
} from '../control/managed/ticket-store.js'

/** 在已持久化的作者阶段边界放回租约，用于注入中断后的故障。 */
export function interruptAfterAuthorTurn() {
  const spy = vi
    .spyOn(cycle, 'runAutonomousVerifyReviewLandCycle')
    .mockImplementationOnce(({ claim }) => release(claim, 'execute'))
  onTestFinished(() => {
    spy.mockRestore()
  })
}

/** 逐个检验恢复入口。只隔离连续调度，不替换阶段执行、证据校验或交付结算。 */
export function isolateStageRecovery() {
  const author = vi
    .spyOn(cycle, 'runAutonomousVerifyReviewLandCycle')
    .mockImplementation(({ claim }) => release(claim, 'execute'))
  const verify = vi.spyOn(cycle, 'shouldStartParallelGates').mockReturnValue(false)
  const settle = cycle.runDeterministicLandStage
  const review = vi.spyOn(cycle, 'runDeterministicLandStage').mockImplementation(async (input) => {
    const { claim } = input
    const stages = await listManagedTicketStages(claim.task.id)
    if (stages.some((record) => record.attempt === claim.attempt && record.stage === 'review'))
      return release(claim, 'review')
    return settle(input)
  })
  onTestFinished(() => {
    author.mockRestore()
    verify.mockRestore()
    review.mockRestore()
  })
}

async function release(claim: ManagedTicketClaim, stage: 'execute' | 'review') {
  return withManagedTicketClaim(claim, async (c) => {
    await c.query(
      `UPDATE managed_ticket_task SET status='READY',lease_token=NULL,lease_until=NULL WHERE id=$1`,
      [claim.task.id],
    )
    return { stage, taskId: claim.task.id, status: 'READY' as const }
  })
}
