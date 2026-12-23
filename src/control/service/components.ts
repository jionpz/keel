/** Keel 常驻运行：任务控制与执行、远端观察和受控外写。 */

import { errorFrom, type KeelError, type Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { interruptibleSleep } from '../../ingress/poller.js'
import { MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS } from '../../shared/managed-limits.js'
import type { ReviewReworkConfig } from '../../shared/review-config.js'
import { drainDependencyDeadlockReminders } from '../intake-visibility.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import {
  type ManagedActionGatewayDeps,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from '../managed/action-gateway.js'
import { evaluateAndQueueMergeForReadyTicket } from '../managed/merge-controller.js'
import { scanPausedTasksForExternalMerge } from '../managed/pr-reality-reconciler.js'
import { type TianwenSupervisorDeps, tickTianwenSupervisor } from '../managed/tianwen-supervisor.js'
import { type TickManagedTicketObservation, tickManagedTicket } from '../managed/ticket-runtime.js'
import { tickPendingTicketTianwen } from '../managed/ticket-tianwen.js'
import { type ManagedWorkflowWorker, tickManagedWorkflow } from '../managed/workflow-runtime.js'
import {
  DEFAULT_WORKTREE_GC_INTERVAL_MS,
  pruneTerminalWorkflowWorktrees,
} from '../managed/worktree-gc.js'
import type { ServiceCheckpoint } from './health.js'
import {
  type ServiceComponent,
  type ServiceComponentContext,
  type ServiceTickResult,
  serviceReasonCode,
} from './runtime.js'
import { createTicketSlotGovernor, type SlotGovernorConfig } from './slot-governor.js'

export interface ManagedPoolBackpressureOptions extends Omit<SlotGovernorConfig, 'maxSlots'> {
  readonly probeBacklog?: () => Promise<number>
  readonly probeIntervalMs?: number
  readonly nowMs?: () => number
}

export interface ManagedPoolComponentOptions {
  readonly worker: ManagedWorkflowWorker
  readonly ticketTaskId?: string
  readonly workflowId?: string
  readonly supervisorDeps?: TianwenSupervisorDeps
  readonly delivery?: {
    readonly pullRequestStates: PullRequestStateGateway
    readonly reviewRework?: ReviewReworkConfig
    readonly now: () => string
    readonly externalMergeScanIntervalMs?: number
  }
  /** 并发 ticket 执行协程数（0 表示仅跑编排协调与收口，由外部 worker 接管 ticket）。 */
  readonly ticketWorkers: number
  readonly intervalMs?: number
  /** 下游积压与连续故障动态执行槽背压策略（仅影响新 ticket 派发，不阻断协调/恢复/对账）。 */
  readonly backpressure?: ManagedPoolBackpressureOptions
}

type ManagedPhase = 'decision' | 'supervise' | 'ticket' | 'workflow' | 'delivery'

const DEFAULT_EXTERNAL_MERGE_SCAN_INTERVAL_MS = 60_000

async function attemptManagedPhase(
  phase: ManagedPhase,
  options: ManagedPoolComponentOptions,
  shouldStop: () => boolean,
  ticketDispatch?: {
    readonly excludeRepoIds?: readonly string[]
    readonly onTickObserved?: (event: TickManagedTicketObservation) => void
  },
  externalMergeScan?: {
    lastScanAt: number
    readonly nowMs: () => number
  },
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
      const excludeRepoIds =
        ticketDispatch?.excludeRepoIds !== undefined && ticketDispatch.excludeRepoIds.length > 0
          ? ticketDispatch.excludeRepoIds
          : undefined
      const onTickObserved = ticketDispatch?.onTickObserved
      const tickOpts = {
        ...(nowIso === undefined ? {} : { now: nowIso }),
        ...(excludeRepoIds === undefined ? {} : { excludeRepoIds }),
        ...(onTickObserved === undefined ? {} : { onTickObserved }),
      }
      const result =
        Object.keys(tickOpts).length === 0
          ? await tickManagedTicket(options.worker, options.ticketTaskId)
          : await tickManagedTicket(options.worker, options.ticketTaskId, tickOpts)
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
    case 'delivery': {
      if (options.delivery === undefined) return { ok: true, value: null }
      const result = await evaluateAndQueueMergeForReadyTicket({ ...options.delivery, shouldStop })
      if (!result.ok) return result
      const processed = result.value.filter((item) => item.outcome !== 'SKIPPED').length
      const failedTasks = result.value.filter((item) => item.error !== undefined).length
      let externalMergesSettled = 0
      if (externalMergeScan !== undefined && !shouldStop()) {
        const scanIntervalMs =
          options.delivery.externalMergeScanIntervalMs ?? DEFAULT_EXTERNAL_MERGE_SCAN_INTERVAL_MS
        const nowMs = externalMergeScan.nowMs()
        if (nowMs - externalMergeScan.lastScanAt >= scanIntervalMs) {
          // 无论成功或失败均按低频周期推进时间戳，避免远端抖动导致每秒轮询风暴。
          externalMergeScan.lastScanAt = nowMs
          try {
            const scanned = await scanPausedTasksForExternalMerge({
              pullRequestStates: options.delivery.pullRequestStates,
              now: options.delivery.now(),
            })
            externalMergesSettled = scanned.filter(
              (item) => item.outcome === 'settled_external_merge',
            ).length
          } catch {
            // 只读外部合并对账为尽力而为操作，不阻断正常 delivery 阶段。
          }
        }
      }
      const worked = processed > 0 || externalMergesSettled > 0
      return {
        ok: true,
        value: !worked
          ? null
          : {
              worked: true,
              checkpoint: {
                phase,
                processed,
                ...(failedTasks === 0 ? {} : { failed_tasks: failedTasks }),
                ...(externalMergesSettled === 0
                  ? {}
                  : { external_merges_settled: externalMergesSettled }),
              },
            },
      }
    }
    case 'workflow': {
      const nowIso = options.supervisorDeps?.now?.()
      const result = await tickManagedWorkflow(options.worker, options.workflowId, {
        inlineTicket: false,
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

/**
 * 解耦式 managed 执行池：
 * - 决策、监督、工作流与已通过检查的交付分别推进；等远端合并事实不占 ticket 槽
 * - N 个并发 ticket worker 协程各自独立调用 tickManagedTicket，互不队头阻塞
 */
export function createManagedPoolComponent(options: ManagedPoolComponentOptions): ServiceComponent {
  const intervalMs = options.intervalMs ?? 1_000
  const ticketWorkers = Math.max(0, options.ticketWorkers)
  const nowMsFn = options.backpressure?.nowMs ?? (() => Date.now())
  const governor = createTicketSlotGovernor({
    maxSlots: ticketWorkers,
    ...(options.backpressure?.minSlots === undefined
      ? {}
      : { minSlots: options.backpressure.minSlots }),
    ...(options.backpressure?.highBacklogWatermark === undefined
      ? {}
      : { highBacklogWatermark: options.backpressure.highBacklogWatermark }),
    ...(options.backpressure?.lowBacklogWatermark === undefined
      ? {}
      : { lowBacklogWatermark: options.backpressure.lowBacklogWatermark }),
    ...(options.backpressure?.failureBurstThreshold === undefined
      ? {}
      : { failureBurstThreshold: options.backpressure.failureBurstThreshold }),
    ...(options.backpressure?.failureCooldownMs === undefined
      ? {}
      : { failureCooldownMs: options.backpressure.failureCooldownMs }),
    ...(options.backpressure?.scopedFailureBurstThreshold === undefined
      ? {}
      : { scopedFailureBurstThreshold: options.backpressure.scopedFailureBurstThreshold }),
    ...(options.backpressure?.scopedFailureWindowMs === undefined
      ? {}
      : { scopedFailureWindowMs: options.backpressure.scopedFailureWindowMs }),
    ...(options.backpressure?.scopedFailureCooldownMs === undefined
      ? {}
      : { scopedFailureCooldownMs: options.backpressure.scopedFailureCooldownMs }),
  })
  const backlogProbeIntervalMs = Math.max(500, options.backpressure?.probeIntervalMs ?? 5_000)
  let lastBacklogProbeAt = 0
  let backlogProbeInFlight: Promise<void> | null = null
  const maybeRefreshBacklog = async (): Promise<void> => {
    const probe = options.backpressure?.probeBacklog
    if (probe === undefined || ticketWorkers <= 1) return
    const nowMs = nowMsFn()
    if (backlogProbeInFlight !== null || nowMs - lastBacklogProbeAt < backlogProbeIntervalMs) {
      return
    }
    lastBacklogProbeAt = nowMs
    backlogProbeInFlight = probe()
      .then((count) => {
        governor.observeBacklog(count, nowMsFn())
      })
      .catch(() => undefined)
      .finally(() => {
        backlogProbeInFlight = null
      })
    await backlogProbeInFlight
  }
  const slotGovernorFields = () => {
    const snap = governor.snapshot(nowMsFn())
    return {
      workers: ticketWorkers,
      effective_workers: snap.effectiveSlots,
      ...(snap.mode === 'normal' ? {} : { backpressure_mode: snap.mode }),
      ...(snap.pausedScopes.length === 0
        ? {}
        : {
            paused_repo_count: snap.pausedScopes.length,
            paused_repos: snap.pausedScopes.map((item) => ({
              repo_id: item.scope,
              reason: item.reason,
              paused_until: new Date(item.pausedUntilMs).toISOString(),
            })),
          }),
    }
  }
  const coordinatorPhases: ManagedPhase[] = ['decision', 'supervise', 'workflow']
  if (options.delivery !== undefined) coordinatorPhases.push('delivery')
  const externalMergeScan = { lastScanAt: 0, nowMs: nowMsFn }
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
          scanCompleted: false,
          consumeCompleted: worked,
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
        scanCompleted: true,
        consumeCompleted: worked,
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
    let lastIdleReportAt = 0
    while (!context.stop.requested) {
      let didWork = false
      try {
        const result = await attemptManagedPhase(
          phase,
          options,
          () => context.stop.requested,
          undefined,
          externalMergeScan,
        )
        if (!result.ok) {
          await recordSourceFailure(context, phase, result.error.kind, result.error.detail, {
            phase,
            workers: ticketWorkers,
          })
        } else {
          const recovered = failures.delete(phase)
          if (result.value !== null) {
            didWork = true
            lastIdleReportAt = Date.now()
            await syncPoolHealth(
              context,
              { ...result.value.checkpoint, workers: ticketWorkers },
              true,
            )
          } else {
            const nowMs = Date.now()
            if (recovered || nowMs - lastIdleReportAt >= 15_000) {
              lastIdleReportAt = nowMs
              await syncPoolHealth(context, { phase, workers: ticketWorkers }, false)
            }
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
    let lastIdleReportAt = 0
    while (!context.stop.requested) {
      let didWork = false
      await maybeRefreshBacklog()
      if (!governor.canSlotClaim(slot, nowMsFn())) {
        if (failures.delete(key)) {
          await syncPoolHealth(context, { phase: 'ticket', slot, ...slotGovernorFields() }, false)
        }
        await interruptibleSleep(intervalMs, context.stop)
        continue
      }
      try {
        const pausedRepos = governor.getPausedScopes(nowMsFn())
        const result = await attemptManagedPhase('ticket', options, () => context.stop.requested, {
          ...(pausedRepos.length === 0 ? {} : { excludeRepoIds: pausedRepos }),
          onTickObserved: (event) => {
            const obsNow = nowMsFn()
            if (event.status === 'ERROR') {
              governor.recordScopedFailure(event.repoId, event.errorKind ?? 'TICKET_ERROR', obsNow)
            } else if (event.status === 'PAUSED') {
              governor.recordScopedFailure(event.repoId, `PAUSED:${event.stage}`, obsNow)
            } else {
              governor.recordScopedSuccess(event.repoId, obsNow)
            }
          },
        })
        if (!result.ok) {
          governor.recordSlotFailure(nowMsFn())
          await recordSourceFailure(context, key, result.error.kind, result.error.detail, {
            phase: 'ticket',
            slot,
            ...slotGovernorFields(),
          })
        } else {
          const recovered = failures.delete(key)
          if (result.value !== null) {
            governor.recordSlotSuccess(nowMsFn())
            didWork = true
            lastIdleReportAt = Date.now()
            await syncPoolHealth(
              context,
              { ...result.value.checkpoint, slot, ...slotGovernorFields() },
              true,
            )
          } else {
            const nowMs = Date.now()
            if (recovered || nowMs - lastIdleReportAt >= 15_000) {
              lastIdleReportAt = nowMs
              await syncPoolHealth(
                context,
                { phase: 'ticket', slot, ...slotGovernorFields() },
                false,
              )
            }
          }
        }
      } catch (error) {
        // 单槽异常只影响当前轮次，等待间隔后继续认领下一个 READY ticket
        governor.recordSlotFailure(nowMsFn())
        await recordSourceFailure(
          context,
          key,
          serviceReasonCode(error),
          error instanceof Error ? error.message : String(error),
          { phase: 'ticket', slot, ...slotGovernorFields() },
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
  readonly intervalMs?: number
  readonly reconcileIntervalMs?: number
  readonly worktreeGc?: {
    readonly retentionMs: number | null
    readonly intervalMs?: number
    readonly limit?: number
  }
}): ServiceComponent {
  let lastReconcileAt = 0
  let lastWorktreeGcAt = 0
  const reconcileIntervalMs = options.reconcileIntervalMs ?? MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS
  const worktreeGcIntervalMs = options.worktreeGc?.intervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS
  return {
    name: 'outbox',
    intervalMs: options.intervalMs ?? 2_000,
    async tick(context): Promise<ServiceTickResult> {
      const nowIso = context.now()
      const now = Date.parse(nowIso)
      const shouldStop = () => context.stop.requested
      const phaseFailures: Array<{
        readonly phase: string
        readonly reasonCode: string
        readonly detail: string
      }> = []
      const recordPhaseFailure = (phase: string, error: unknown) => {
        const errObj =
          typeof error === 'object' && error !== null && 'kind' in error && 'detail' in error
            ? (error as KeelError)
            : errorFrom(error, 'CONFLICT', `${phase} 阶段执行失败`)
        phaseFailures.push({
          phase,
          reasonCode: serviceReasonCode(errObj),
          detail: `${phase}: ${errObj.detail}`,
        })
      }

      let reconciled = 0
      if (now - lastReconcileAt >= reconcileIntervalMs) {
        try {
          const result = await reconcileUncertainActions(options.deps, shouldStop)
          if (!result.ok) {
            recordPhaseFailure('reconcile_uncertain', result.error)
          } else {
            reconciled = result.value.length
            lastReconcileAt = now
          }
        } catch (error) {
          recordPhaseFailure('reconcile_uncertain', error)
        }
      }

      if (context.stop.requested) return { worked: reconciled > 0 }

      let actionValue: {
        readonly outboxId: string
        readonly taskId: string
        readonly status: string
      } | null = null
      try {
        const action = await runActionGatewayOnce(options.deps, shouldStop)
        if (!action.ok) {
          recordPhaseFailure('action_gateway', action.error)
        } else {
          actionValue = action.value
        }
      } catch (error) {
        recordPhaseFailure('action_gateway', error)
      }

      let writebacks = 0
      let deadlockReminders = 0
      if (options.issues !== undefined && !context.stop.requested) {
        try {
          writebacks = await drainIssueWriteback(options.issues, nowIso, {
            shouldStop,
            readNow: () => context.now(),
          })
        } catch (error) {
          recordPhaseFailure('issue_writeback', error)
        }
        if (!context.stop.requested) {
          try {
            deadlockReminders = await drainDependencyDeadlockReminders(options.issues, nowIso, {
              shouldStop,
            })
          } catch (error) {
            recordPhaseFailure('intake_deadlock_reminders', error)
          }
        }
      }

      let worktreesPruned = 0
      const gcRetentionMs = options.worktreeGc?.retentionMs
      if (
        gcRetentionMs !== undefined &&
        gcRetentionMs !== null &&
        !context.stop.requested &&
        now - lastWorktreeGcAt >= worktreeGcIntervalMs
      ) {
        try {
          const pruned = await pruneTerminalWorkflowWorktrees({
            retentionMs: gcRetentionMs,
            ...(options.worktreeGc?.limit === undefined ? {} : { limit: options.worktreeGc.limit }),
            now: nowIso,
          })
          if (!pruned.ok) {
            recordPhaseFailure('worktree_gc', pruned.error)
          } else {
            worktreesPruned = pruned.value.removedPaths
          }
        } catch (error) {
          recordPhaseFailure('worktree_gc', error)
        } finally {
          // 无论成功或失败均按低频周期退避，避免单次 I/O 异常导致 2 秒轮询风暴。
          lastWorktreeGcAt = now
        }
      }

      const worked =
        actionValue !== null ||
        reconciled > 0 ||
        writebacks > 0 ||
        deadlockReminders > 0 ||
        worktreesPruned > 0
      const firstPhaseFailure = phaseFailures[0]
      return {
        worked,
        ...(firstPhaseFailure === undefined
          ? {}
          : {
              reasonCode: firstPhaseFailure.reasonCode,
              detail: phaseFailures.map((item) => item.detail).join('; '),
            }),
        checkpoint: {
          phase: 'outbox',
          reconciled,
          ...(phaseFailures.length === 0
            ? {}
            : { failed_phases: phaseFailures.map((item) => item.phase) }),
          ...(writebacks === 0 ? {} : { writebacks_delivered: writebacks }),
          ...(deadlockReminders === 0 ? {} : { deadlock_reminders_delivered: deadlockReminders }),
          ...(worktreesPruned === 0 ? {} : { worktrees_pruned: worktreesPruned }),
          ...(actionValue === null
            ? {}
            : {
                outbox_id: actionValue.outboxId,
                task_id: actionValue.taskId,
                status: actionValue.status,
              }),
        },
      }
    },
  }
}
