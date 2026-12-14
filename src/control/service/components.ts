/** JT-06 内置服务角色：决策、执行、摘要、outbox 与 checks。 */

import type { KeelError, Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { DEFAULT_INTERVAL_MS, interruptibleSleep } from '../../ingress/poller.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import {
  type ManagedActionGatewayDeps,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from '../managed/action-gateway.js'
import { type ManagedCheckGatewayDeps, runCheckGatewayOnce } from '../managed/check-gateway.js'
import { evaluateAndQueueMergeForReadyTicket } from '../managed/merge-controller.js'
import { pollManagedPrReviewReworkOnce } from '../managed/pr-review-poller.js'
import { syncManagedSpecSupplements } from '../managed/spec-supplement-sync.js'
import { type TianwenSupervisorDeps, tickTianwenSupervisor } from '../managed/tianwen-supervisor.js'
import { tickManagedTicket } from '../managed/ticket-runtime.js'
import { tickPendingTicketTianwen } from '../managed/ticket-tianwen.js'
import { type ManagedWorkflowWorker, tickManagedWorkflow } from '../managed/workflow-runtime.js'
import type { ServiceCheckpoint } from './health.js'
import {
  type ServiceComponent,
  type ServiceComponentContext,
  type ServiceTickResult,
  serviceReasonCode,
} from './runtime.js'

export interface ManagedComponentOptions {
  readonly worker: ManagedWorkflowWorker
  readonly ticketTaskId?: string
  readonly workflowId?: string
  readonly supervisorDeps?: TianwenSupervisorDeps
}

export interface ManagedPoolComponentOptions extends ManagedComponentOptions {
  /** 并发 ticket 执行协程数（0 表示仅跑编排协调与收口，由外部 worker 接管 ticket）。 */
  readonly ticketWorkers: number
  readonly intervalMs?: number
}

type ManagedPhase = 'decision' | 'supervise' | 'ticket' | 'workflow'

async function attemptManagedPhase(
  phase: ManagedPhase,
  options: ManagedComponentOptions,
  inlineTicket: boolean,
): Promise<Result<ServiceTickResult | null>> {
  switch (phase) {
    case 'decision': {
      if (options.worker.decide === undefined) return { ok: true, value: null }
      const decisionProfiles =
        options.supervisorDeps?.allowedProfiles ?? options.worker.allowedProfiles
      const result = await tickPendingTicketTianwen(options.worker.decide, options.ticketTaskId, {
        ...(decisionProfiles === undefined ? {} : { allowedProfiles: decisionProfiles }),
      })
      if (!result.ok) return result
      if (result.value === null) return { ok: true, value: null }
      return {
        ok: true,
        value: {
          worked: true,
          checkpoint: {
            phase,
            task_id: result.value.taskId,
            request_id: result.value.requestId,
            status: result.value.status,
          },
        },
      }
    }
    case 'supervise': {
      const result = await tickTianwenSupervisor(
        {
          ...options.supervisorDeps,
          ...(options.worker.decide === undefined ? {} : { decide: options.worker.decide }),
        },
        ...(options.ticketTaskId === undefined ? [] : [{ taskId: options.ticketTaskId }]),
      )
      if (!result.ok) return result
      if (result.value === null) return { ok: true, value: null }
      return {
        ok: true,
        value: {
          worked: true,
          checkpoint: {
            phase,
            kind: result.value.kind,
            status: result.value.status,
            ...(result.value.taskId === undefined ? {} : { task_id: result.value.taskId }),
            ...(result.value.action === undefined ? {} : { action: result.value.action }),
          },
        },
      }
    }
    case 'ticket': {
      const nowIso = options.supervisorDeps?.now?.()
      const result =
        nowIso === undefined
          ? await tickManagedTicket(options.worker, options.ticketTaskId)
          : await tickManagedTicket(options.worker, options.ticketTaskId, { now: nowIso })
      if (!result.ok) return result
      if (result.value === null) return { ok: true, value: null }
      return {
        ok: true,
        value: {
          worked: true,
          checkpoint: {
            phase,
            task_id: result.value.taskId,
            stage: result.value.stage,
            status: result.value.status,
          },
        },
      }
    }
    case 'workflow': {
      const nowIso = options.supervisorDeps?.now?.()
      const result = await tickManagedWorkflow(options.worker, options.workflowId, {
        inlineTicket,
        ...(nowIso === undefined ? {} : { now: nowIso }),
      })
      if (!result.ok) return result
      if (result.value === null) return { ok: true, value: null }
      return {
        ok: true,
        value: {
          worked: true,
          checkpoint: {
            phase,
            workflow_id: result.value.workflowId,
            status: result.value.status,
            action: result.value.action,
          },
        },
      }
    }
  }
}

/** 四类工作轮转；单条业务冲突保留为降级信号，不阻断其他队列。 */
export function createManagedComponent(options: ManagedComponentOptions): ServiceComponent {
  const phases: readonly ManagedPhase[] = ['decision', 'supervise', 'ticket', 'workflow']
  let next = 0
  const failures = new Map<ManagedPhase, KeelError>()
  return {
    name: 'managed',
    intervalMs: 1_000,
    async tick(context): Promise<ServiceTickResult> {
      await context.heartbeat({ phase: 'managed', next: phases[next] ?? 'decision' })
      const start = next
      let worked: ServiceTickResult = { worked: false, checkpoint: { phase: 'idle' } }
      for (let offset = 0; offset < phases.length && !context.stop.requested; offset++) {
        const index = (start + offset) % phases.length
        const phase = phases[index]
        if (phase === undefined) continue
        next = (index + 1) % phases.length
        const result = await attemptManagedPhase(phase, options, true)
        if (!result.ok) {
          failures.set(phase, result.error)
          continue
        }
        failures.delete(phase)
        if (result.value !== null) {
          worked = result.value
          break
        }
      }
      const errors = [...failures.entries()]
      return {
        ...worked,
        reasonCode: errors[0]?.[1].kind ?? null,
        detail:
          errors.length === 0
            ? null
            : errors.map(([phase, error]) => `${phase}: ${error.detail}`).join('; '),
        checkpoint: { ...worked.checkpoint, failed_phases: errors.map(([phase]) => phase) },
      }
    },
  }
}

/**
 * 解耦式 managed 执行池：
 * - 3 个独立并发协调协程分别运行 decision / supervise / workflow（inlineTicket=false），彻底消除长规划或天问推理导致的队头阻塞
 * - N 个并发 ticket worker 协程各自独立调用 tickManagedTicket，互不队头阻塞
 */
export function createManagedPoolComponent(options: ManagedPoolComponentOptions): ServiceComponent {
  const intervalMs = options.intervalMs ?? 1_000
  const ticketWorkers = Math.max(0, options.ticketWorkers)
  const coordinatorPhases: readonly ManagedPhase[] = ['decision', 'supervise', 'workflow']
  const failures = new Map<string, { readonly reasonCode: string; readonly detail: string }>()

  const syncPoolHealth = async (
    context: ServiceComponentContext,
    checkpoint: ServiceCheckpoint,
    worked: boolean,
  ): Promise<void> => {
    if (failures.size > 0) {
      const entries = [...failures.entries()]
      const specificReason = entries.find(([, errItem]) => errItem.reasonCode !== 'COMPONENT_ERROR')
      const reasonCode =
        specificReason?.[1].reasonCode ?? entries[0]?.[1].reasonCode ?? 'COMPONENT_ERROR'
      const detail = entries.map(([src, errItem]) => `${src}: ${errItem.detail}`).join('; ')
      const degradedCheckpoint: ServiceCheckpoint = {
        ...checkpoint,
        failed_sources: entries.map(([src]) => src),
      }
      if (context.reportHealth !== undefined) {
        await context.reportHealth({
          status: 'DEGRADED',
          reasonCode,
          detail,
          checkpoint: degradedCheckpoint,
          worked,
        })
      } else {
        await context.heartbeat(degradedCheckpoint)
      }
      return
    }
    if (context.reportHealth !== undefined) {
      await context.reportHealth({
        status: 'RUNNING',
        reasonCode: null,
        detail: null,
        checkpoint,
        worked,
      })
    } else {
      await context.heartbeat(checkpoint)
    }
  }

  const recordSourceFailure = async (
    context: ServiceComponentContext,
    key: string,
    reasonCode: string,
    detail: string,
    checkpoint: ServiceCheckpoint,
  ): Promise<void> => {
    failures.set(key, { reasonCode, detail })
    await syncPoolHealth(context, checkpoint, false)
  }

  const runCoordinatorPhaseLoop = async (
    context: ServiceComponentContext,
    phase: ManagedPhase,
  ): Promise<void> => {
    while (!context.stop.requested) {
      let didWork = false
      try {
        const result = await attemptManagedPhase(phase, options, false)
        if (!result.ok) {
          await recordSourceFailure(context, phase, result.error.kind, result.error.detail, {
            phase,
            workers: ticketWorkers,
          })
        } else {
          const recovered = failures.delete(phase)
          if (result.value !== null) {
            didWork = true
            await syncPoolHealth(
              context,
              { ...result.value.checkpoint, workers: ticketWorkers },
              true,
            )
          } else if (recovered) {
            await syncPoolHealth(context, { phase, workers: ticketWorkers }, false)
          }
        }
      } catch (error) {
        // 单相协程单轮异常独立降级，不阻塞其他协调相或 ticket worker 池
        await recordSourceFailure(
          context,
          phase,
          serviceReasonCode(error),
          error instanceof Error ? error.message : String(error),
          { phase, workers: ticketWorkers },
        )
      }
      if (!didWork && !context.stop.requested) {
        await interruptibleSleep(intervalMs, context.stop)
      }
    }
  }

  const runTicketSlot = async (context: ServiceComponentContext, slot: number): Promise<void> => {
    const key = `ticket:${slot}`
    while (!context.stop.requested) {
      let didWork = false
      try {
        const result = await attemptManagedPhase('ticket', options, false)
        if (!result.ok) {
          await recordSourceFailure(context, key, result.error.kind, result.error.detail, {
            phase: 'ticket',
            slot,
            workers: ticketWorkers,
          })
        } else {
          const recovered = failures.delete(key)
          if (result.value !== null) {
            didWork = true
            await syncPoolHealth(
              context,
              { ...result.value.checkpoint, slot, workers: ticketWorkers },
              true,
            )
          } else if (recovered) {
            await syncPoolHealth(context, { phase: 'ticket', slot, workers: ticketWorkers }, false)
          }
        }
      } catch (error) {
        // 单槽异常只影响当前轮次，等待间隔后继续认领下一个 READY ticket
        await recordSourceFailure(
          context,
          key,
          serviceReasonCode(error),
          error instanceof Error ? error.message : String(error),
          { phase: 'ticket', slot, workers: ticketWorkers },
        )
      }
      if (!didWork && !context.stop.requested) {
        await interruptibleSleep(intervalMs, context.stop)
      }
    }
  }

  return {
    name: 'managed',
    intervalMs,
    async run(context): Promise<void> {
      await context.heartbeat({ phase: 'pool', workers: ticketWorkers })
      const loops: Promise<void>[] = coordinatorPhases.map((phase) =>
        runCoordinatorPhaseLoop(context, phase),
      )
      for (let slot = 0; slot < ticketWorkers; slot++) {
        loops.push(runTicketSlot(context, slot))
      }
      await Promise.all(loops)
    },
  }
}

export function createOutboxComponent(options: {
  readonly deps: ManagedActionGatewayDeps
  readonly issues?: IssueGateway
  readonly reviewRework?: ReviewReworkConfig
  readonly intervalMs?: number
  readonly reconcileIntervalMs?: number
  readonly supplementPollIntervalMs?: number
}): ServiceComponent {
  let lastReconcileAt = 0
  let nextSupplementPollAt = Number.NEGATIVE_INFINITY
  const supplementPollIntervalMs = options.supplementPollIntervalMs ?? DEFAULT_INTERVAL_MS
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 60_000
  return {
    name: 'outbox',
    intervalMs: options.intervalMs ?? 2_000,
    async tick(context): Promise<ServiceTickResult> {
      const nowIso = context.now()
      const now = Date.parse(nowIso)
      const shouldStop = () => context.stop.requested
      let reconciled = 0
      if (now - lastReconcileAt >= reconcileIntervalMs) {
        const result = await reconcileUncertainActions(options.deps, shouldStop)
        if (!result.ok) throw result.error
        reconciled = result.value.length
        lastReconcileAt = now
      }
      const candidateStateGw = options.deps.pullRequests as unknown as
        | Partial<PullRequestStateGateway>
        | undefined
      const pullRequestStates =
        options.deps.pullRequestStates ??
        (typeof candidateStateGw?.getPullRequest === 'function'
          ? (candidateStateGw as PullRequestStateGateway)
          : undefined)
      let prReviewReworks = 0
      if (
        !context.stop.requested &&
        options.issues !== undefined &&
        options.reviewRework !== undefined &&
        isReviewReworkEnabled(options.reviewRework)
      ) {
        const prReview = await pollManagedPrReviewReworkOnce({
          issues: options.issues,
          shouldStop,
          ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
          reviewRework: options.reviewRework,
          now: () => nowIso,
        })
        if (!prReview.ok) throw prReview.error
        prReviewReworks = prReview.value.length
      }
      if (context.stop.requested) return { worked: reconciled > 0 || prReviewReworks > 0 }
      const queuedMerges = await evaluateAndQueueMergeForReadyTicket({
        shouldStop,
        now: () => nowIso,
        ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
      })
      if (!queuedMerges.ok) throw queuedMerges.error
      const mergeEvaluated = queuedMerges.value.filter((item) => item.outcome !== 'SKIPPED').length
      if (context.stop.requested)
        return { worked: reconciled > 0 || prReviewReworks > 0 || mergeEvaluated > 0 }
      const action = await runActionGatewayOnce(options.deps, shouldStop)
      if (!action.ok) throw action.error
      const writebacks =
        options.issues === undefined || context.stop.requested
          ? 0
          : await drainIssueWriteback(options.issues, nowIso, { shouldStop })
      let specSupplements = 0
      if (options.issues !== undefined && !context.stop.requested && now >= nextSupplementPollAt) {
        const result = await syncManagedSpecSupplements(options.issues, nowIso, {
          shouldStop,
          ...(options.reviewRework?.explicitMaxRounds === true
            ? { maxPrReworkRounds: options.reviewRework.maxRounds }
            : {}),
        })
        nextSupplementPollAt = Date.parse(context.now()) + supplementPollIntervalMs
        specSupplements = result.applied.filter((item) => item.outcome === 'applied').length
      }
      return {
        worked:
          action.value !== null ||
          reconciled > 0 ||
          prReviewReworks > 0 ||
          mergeEvaluated > 0 ||
          writebacks > 0 ||
          specSupplements > 0,
        checkpoint: {
          phase: 'outbox',
          reconciled,
          ...(prReviewReworks === 0 ? {} : { pr_review_reworks: prReviewReworks }),
          ...(mergeEvaluated === 0 ? {} : { merge_evaluated: mergeEvaluated }),
          ...(writebacks === 0 ? {} : { writebacks_delivered: writebacks }),
          ...(specSupplements === 0 ? {} : { spec_supplements_applied: specSupplements }),
          ...(action.value === null
            ? {}
            : {
                outbox_id: action.value.outboxId,
                task_id: action.value.taskId,
                status: action.value.status,
              }),
        },
      }
    },
  }
}

export function createChecksComponent(options: {
  readonly deps: ManagedCheckGatewayDeps
  readonly intervalMs?: number
}): ServiceComponent {
  return {
    name: 'checks',
    intervalMs: options.intervalMs ?? 10_000,
    async tick(): Promise<ServiceTickResult> {
      const result = await runCheckGatewayOnce(options.deps)
      if (!result.ok) throw result.error
      return {
        worked: result.value !== null,
        checkpoint: {
          phase: 'checks',
          ...(result.value === null
            ? {}
            : {
                target_id: result.value.targetId,
                task_id: result.value.taskId,
                status: result.value.status,
              }),
        },
      }
    },
  }
}
