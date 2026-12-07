/**
 * managed ticket 活性事实读库投影（#373）。
 *
 * 仅做只读查询并委托纯函数 `evaluateTicketLiveness` 计算投影，
 * 供 CLI `ticket-status` 与运维诊断复用。
 */

import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import {
  computeMeaningfulProgressFromRecords,
  evaluateTicketLiveness,
  type LivenessThresholds,
  type TicketLivenessProjection,
} from './liveness-policy.js'
import { objectRecord } from './ticket-store.js'

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return String(value)
}

export async function loadTicketLivenessProjection(
  taskId: string,
  nowIso: string = new Date().toISOString(),
  thresholds?: Partial<LivenessThresholds>,
): Promise<TicketLivenessProjection | null> {
  return asRole('keel_control', async (c) => {
    const taskRes = await c.query<ManagedTicketTask>(
      'SELECT * FROM managed_ticket_task WHERE id=$1',
      [taskId],
    )
    const task = taskRes.rows[0]
    if (task === undefined) return null

    const decisionRes =
      task.pending_decision_id !== null && task.pending_decision_revision !== null
        ? await c.query<{
            status: string
            action_category: string
            expires_at: unknown
            created_at: unknown
          }>(
            `SELECT status, action_category, expires_at, created_at
             FROM managed_decision_request
             WHERE id=$1 AND revision=$2`,
            [task.pending_decision_id, task.pending_decision_revision],
          )
        : { rows: [] }
    const outboxRes = await c.query<{
      status: string
      action: string
      lease_until: unknown
      next_attempt_at: unknown
      updated_at: unknown
      created_at: unknown
    }>(
      `SELECT o.status, i.action, o.lease_until, o.next_attempt_at, o.updated_at, o.created_at
       FROM managed_action_intent i
       JOIN managed_action_outbox o ON o.action_intent_id = i.id
       WHERE i.task_id = $1
       ORDER BY o.updated_at DESC, o.created_at DESC`,
      [taskId],
    )
    const checkRes = await c.query<{
      id: string
      status: string
      deadline_at: unknown
      reobserve_deadline_at: unknown
      lease_until: unknown
      last_observed_at: unknown
      updated_at: unknown
    }>(
      `SELECT id, status, deadline_at, reobserve_deadline_at, lease_until, last_observed_at, updated_at
       FROM managed_check_target
       WHERE task_id = $1
       ORDER BY updated_at DESC`,
      [taskId],
    )
    const stageRes = await c.query<{
      status: string
      started_at: unknown
      ended_at: unknown
    }>(
      `SELECT status, started_at, ended_at
       FROM managed_ticket_stage
       WHERE task_id = $1
       ORDER BY started_at ASC, attempt ASC`,
      [taskId],
    )
    const eventRes = await c.query<{
      type: string
      payload: unknown
      occurred_at: unknown
    }>(
      `SELECT type, payload, occurred_at
       FROM managed_ticket_event
       WHERE task_id = $1
       ORDER BY seq ASC`,
      [taskId],
    )

    const activeReq = decisionRes.rows[0]
    const outboxes = outboxRes.rows
    const latestOutbox = outboxes[0]
    const nowMs = Date.parse(nowIso)

    const hasUncertainOutbox = outboxes.some((o) => o.status === 'UNCERTAIN')
    const hasExpiredExecutingOutbox = outboxes.some((o) => {
      if (o.status !== 'EXECUTING') return false
      const leaseMs = Date.parse(toIso(o.lease_until) ?? '')
      return Number.isFinite(leaseMs) && Number.isFinite(nowMs) && leaseMs <= nowMs
    })
    const hasInflightOutbox = outboxes.some((o) => {
      if (o.status === 'PENDING' || o.status === 'LEASED') return true
      if (o.status === 'EXECUTING') {
        const leaseMs = Date.parse(toIso(o.lease_until) ?? '')
        return Number.isFinite(leaseMs) && Number.isFinite(nowMs) && leaseMs > nowMs
      }
      return false
    })

    const latestCheck = checkRes.rows[0]
    const progress = computeMeaningfulProgressFromRecords({
      taskCreatedAt: toIso(task.created_at) ?? nowIso,
      stages: stageRes.rows.map((s) => ({
        started_at: toIso(s.started_at),
        ended_at: toIso(s.ended_at),
      })),
      events: eventRes.rows.map((e) => ({
        type: e.type,
        payload: e.payload,
        occurred_at: toIso(e.occurred_at),
      })),
      outboxes: outboxes.map((o) => ({
        status: o.status,
        updated_at: toIso(o.updated_at),
      })),
      checkTargets: checkRes.rows.map((ct) => ({
        last_observed_at: toIso(ct.last_observed_at),
      })),
    })

    const latestPauseEv = [...eventRes.rows]
      .reverse()
      .find((e) =>
        [
          'ManagedTicketPaused',
          'ManagedTicketResumed',
          'ManagedTicketDecisionAnswered',
          'ManagedTicketDecisionOverridden',
          'ManagedTicketDecisionDelegated',
          'ManagedSupervisorActionExecuted',
          'ManagedSupervisorDeterministicRecovery',
          'ManagedSupervisorSystemicIssueLinked',
          'ManagedSupervisorSystemicIssueReconciled',
        ].includes(e.type),
      )
    const pausePayload = objectRecord(latestPauseEv?.payload)
    const hasManualPauseEvent =
      latestPauseEv?.type === 'ManagedTicketPaused' &&
      (pausePayload === null || typeof pausePayload.code !== 'string')

    const recentFailedStageCount = stageRes.rows
      .slice(-2)
      .filter((s) => s.status === 'FAILED').length

    return evaluateTicketLiveness(
      {
        status: task.status,
        currentStage: task.current_stage,
        completionTarget: task.completion_target,
        attempts: Number(task.attempts),
        maxAttempts: Number(task.max_attempts),
        leaseToken: task.lease_token,
        leaseUntil: toIso(task.lease_until),
        pendingDecisionId: task.pending_decision_id,
        lastError: task.last_error,
        handoff: task.handoff,
        createdAt: toIso(task.created_at) ?? nowIso,
        updatedAt: toIso(task.updated_at) ?? nowIso,
        activeDecisionStatus: activeReq?.status ?? null,
        activeDecisionCategory: activeReq?.action_category ?? null,
        activeDecisionExpiresAt: toIso(activeReq?.expires_at),
        activeDecisionCreatedAt: toIso(activeReq?.created_at),
        hasUncertainOutbox,
        hasExpiredExecutingOutbox,
        hasInflightOutbox,
        latestOutboxStatus: latestOutbox?.status ?? null,
        latestOutboxAction: latestOutbox?.action ?? null,
        latestOutboxLeaseUntil: toIso(latestOutbox?.lease_until),
        latestOutboxNextAttemptAt: toIso(latestOutbox?.next_attempt_at),
        latestOutboxUpdatedAt: toIso(latestOutbox?.updated_at),
        latestOutboxCreatedAt: toIso(latestOutbox?.created_at),
        latestCheckTargetId: latestCheck?.id ?? null,
        latestCheckStatus: latestCheck?.status ?? null,
        latestCheckDeadlineAt: toIso(latestCheck?.deadline_at),
        latestCheckReobserveDeadlineAt: toIso(latestCheck?.reobserve_deadline_at),
        latestCheckLeaseUntil: toIso(latestCheck?.lease_until),
        latestCheckUpdatedAt: toIso(latestCheck?.updated_at),
        lastMeaningfulProgressAt: progress.lastMeaningfulProgressAt,
        lastHeartbeatAt: progress.lastHeartbeatAt,
        hasManualPauseEvent,
        worktreeAnomalyKind: null,
        recentFailedStageCount,
      },
      nowIso,
      thresholds,
    )
  })
}
