/** JT-06 内置服务角色：决策、执行、摘要、outbox 与 checks。 */

import type { KeelError, Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedInference } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { interruptibleSleep } from '../../ingress/poller.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import {
  type ManagedActionGatewayDeps,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from '../managed/action-gateway.js'
import { type ManagedCheckGatewayDeps, runCheckGatewayOnce } from '../managed/check-gateway.js'
import { createProjectMemorySummary, publishProjectMemorySummary } from '../managed/memory-store.js'
import { evaluateAndQueueMergeForReadyTicket } from '../managed/merge-controller.js'
import { pollManagedPrReviewReworkOnce } from '../managed/pr-review-poller.js'
import { tickManaged } from '../managed/runtime.js'
import { syncManagedSpecSupplements } from '../managed/spec-supplement-sync.js'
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
  readonly infer: ManagedInference
  readonly taskId?: string
  readonly ticketTaskId?: string
  readonly workflowId?: string
}

export interface ManagedPoolComponentOptions extends ManagedComponentOptions {
  /** 并发 ticket 执行协程数（0 表示仅跑编排协调与收口，由外部 worker 接管 ticket）。 */
  readonly ticketWorkers: number
  readonly intervalMs?: number
}

type ManagedPhase = 'decision' | 'investigation' | 'ticket' | 'workflow'

async function attemptManagedPhase(
  phase: ManagedPhase,
  options: ManagedComponentOptions,
  inlineTicket: boolean,
): Promise<Result<ServiceTickResult | null>> {
  switch (phase) {
    case 'decision': {
      if (options.worker.decide === undefined) return { ok: true, value: null }
      const result = await tickPendingTicketTianwen(options.worker.decide, options.ticketTaskId)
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
    case 'investigation': {
      const result = await tickManaged(options.infer, options.taskId)
      if (!result.ok) return result
      if (result.value === null) return { ok: true, value: null }
      return {
        ok: true,
        value: {
          worked: true,
          checkpoint: {
            phase,
            task_id: result.value.taskId,
            status: result.value.status,
          },
        },
      }
    }
    case 'ticket': {
      const result = await tickManagedTicket(options.worker, options.ticketTaskId)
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
      const result = await tickManagedWorkflow(options.worker, options.workflowId, {
        inlineTicket,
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
  const phases: readonly ManagedPhase[] = ['decision', 'investigation', 'ticket', 'workflow']
  let next = 0
  const failures = new Map<ManagedPhase, KeelError>()
  return {
    name: 'managed',
    intervalMs: 1_000,
    async tick(context): Promise<ServiceTickResult> {
      await context.heartbeat({ phase: 'managed', next: phases[next] ?? 'decision' })
      const start = next
      let worked: ServiceTickResult = { worked: false, checkpoint: { phase: 'idle' } }
      for (let offset = 0; offset < phases.length; offset++) {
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
 * - 1 个编排协调协程循环跑 decision / investigation / workflow（inlineTicket=false，不阻塞排队图）
 * - N 个并发 ticket worker 协程各自独立调用 tickManagedTicket，互不队头阻塞
 */
export function createManagedPoolComponent(options: ManagedPoolComponentOptions): ServiceComponent {
  const intervalMs = options.intervalMs ?? 1_000
  const ticketWorkers = Math.max(0, options.ticketWorkers)
  const coordinatorPhases: readonly ManagedPhase[] = ['decision', 'investigation', 'workflow']
  const failures = new Map<string, { readonly reasonCode: string; readonly detail: string }>()

  const syncPoolHealth = async (
    context: ServiceComponentContext,
    checkpoint: ServiceCheckpoint,
    worked: boolean,
  ): Promise<void> => {
    if (failures.size > 0) {
      const entries = [...failures.entries()]
      const reasonCode = entries[0]?.[1].reasonCode ?? 'COMPONENT_ERROR'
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

  const runCoordinator = async (context: ServiceComponentContext): Promise<void> => {
    let next = 0
    while (!context.stop.requested) {
      const start = next
      let didWork = false
      for (let offset = 0; offset < coordinatorPhases.length; offset++) {
        if (context.stop.requested) break
        const index = (start + offset) % coordinatorPhases.length
        const phase = coordinatorPhases[index]
        if (phase === undefined) continue
        next = (index + 1) % coordinatorPhases.length
        try {
          const result = await attemptManagedPhase(phase, options, false)
          if (!result.ok) {
            await recordSourceFailure(context, phase, result.error.kind, result.error.detail, {
              phase,
              workers: ticketWorkers,
            })
            continue
          }
          const recovered = failures.delete(phase)
          if (result.value !== null) {
            didWork = true
            await syncPoolHealth(
              context,
              { ...result.value.checkpoint, workers: ticketWorkers },
              true,
            )
            break
          }
          if (recovered) {
            await syncPoolHealth(context, { phase, workers: ticketWorkers }, false)
          }
        } catch (error) {
          // 单轮异常降级跳过并上报原因，等待下一轮退避重试而不影响 ticket worker 池
          await recordSourceFailure(
            context,
            phase,
            serviceReasonCode(error),
            error instanceof Error ? error.message : String(error),
            { phase, workers: ticketWorkers },
          )
        }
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
      const loops: Promise<void>[] = [runCoordinator(context)]
      for (let slot = 0; slot < ticketWorkers; slot++) {
        loops.push(runTicketSlot(context, slot))
      }
      await Promise.all(loops)
    },
  }
}

interface StaleMemoryProject {
  readonly project_id: string
  readonly latest_seq: string | number
  readonly epoch: string | number
  readonly draft_id: string | null
}

async function listStaleMemoryProjects(
  limit: number,
  includeExistingDrafts: boolean,
): Promise<readonly StaleMemoryProject[]> {
  return asRole('keel_control', async (c) => {
    const result = await c.query<StaleMemoryProject>(
      `WITH project_heads AS (
         SELECT r.id AS project_id,
                COALESCE(s.epoch,0) AS epoch,
                s.active_summary_id,
                COALESCE((
                  SELECT max(c.seq) FROM managed_decision_change c
                  WHERE c.project_id=r.id
                ),0) AS latest_seq
         FROM repo r
         LEFT JOIN managed_project_memory_state s ON s.project_id=r.id
         WHERE EXISTS (
           SELECT 1 FROM managed_project_decision d WHERE d.project_id=r.id
         )
       ), stale AS (
         SELECT p.*, a.covered_change_seq, a.memory_epoch
         FROM project_heads p
         LEFT JOIN managed_project_memory_summary a ON a.id=p.active_summary_id
         WHERE p.active_summary_id IS NULL
            OR a.covered_change_seq < p.latest_seq
            OR a.memory_epoch < p.epoch
       )
       SELECT st.project_id,
              st.latest_seq,
              st.epoch,
              (
                SELECT d.id FROM managed_project_memory_summary d
                WHERE d.project_id=st.project_id
                  AND d.status='DRAFT'
                  AND d.memory_epoch=st.epoch
                  AND d.covered_change_seq >= st.latest_seq
                ORDER BY d.version DESC
                LIMIT 1
              ) AS draft_id
       FROM stale st
       WHERE (
         $2::boolean = true
         OR NOT EXISTS (
           SELECT 1 FROM managed_project_memory_summary d
           WHERE d.project_id=st.project_id
             AND d.status='DRAFT'
             AND d.memory_epoch=st.epoch
             AND d.covered_change_seq >= st.latest_seq
         )
       )
       ORDER BY st.latest_seq DESC,st.project_id
       LIMIT $1`,
      [limit, includeExistingDrafts],
    )
    return result.rows
  })
}

/**
 * 摘要组件生成 DRAFT 后默认通过确定性校验与自回归自动发布为 ACTIVE；
 * 保留人工即时回滚（rollback）与 epoch 实时失效边界。
 * 校验或发布冲突时保留既有 ACTIVE 摘要与增量检索，不污染运行态。
 */
export function createMemoryComponent(
  options: {
    readonly generatedBy?: string
    readonly batchSize?: number
    readonly autoPublish?: boolean
  } = {},
): ServiceComponent {
  const generatedBy = options.generatedBy ?? 'keel-service'
  const batchSize = options.batchSize ?? 2
  const autoPublish = options.autoPublish ?? true
  return {
    name: 'memory',
    intervalMs: 30_000,
    async tick(context): Promise<ServiceTickResult> {
      const now = context.now()
      const stale = await listStaleMemoryProjects(batchSize, autoPublish)
      const created: string[] = []
      const published: string[] = []
      let publishRejected = 0
      for (const project of stale) {
        let draftId = project.draft_id
        let expectedEpoch = Number(project.epoch)
        if (draftId === null) {
          const summary = await createProjectMemorySummary({
            project_id: project.project_id,
            generated_by: generatedBy,
            now,
          })
          if (!summary.ok) throw summary.error
          draftId = summary.value.id
          expectedEpoch = summary.value.memory_epoch
          created.push(draftId)
        }
        if (autoPublish && draftId !== null) {
          const pub = await publishProjectMemorySummary({
            project_id: project.project_id,
            summary_id: draftId,
            expected_epoch: expectedEpoch,
            actor: generatedBy,
            now,
          })
          if (pub.ok) published.push(pub.value.id)
          else publishRejected++
        }
      }
      return {
        worked: created.length > 0 || published.length > 0,
        checkpoint: {
          phase: 'summary',
          stale_projects: stale.length,
          drafts_created: created.length,
          drafts_published: published.length,
          publish_rejected: publishRejected,
          ...(created.length === 0 ? {} : { draft_ids: created }),
          ...(published.length === 0 ? {} : { published_ids: published }),
        },
      }
    },
  }
}

export function createOutboxComponent(options: {
  readonly deps: ManagedActionGatewayDeps
  readonly issues?: IssueGateway
  readonly reviewRework?: ReviewReworkConfig
  readonly intervalMs?: number
  readonly reconcileIntervalMs?: number
}): ServiceComponent {
  let lastReconcileAt = 0
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 60_000
  return {
    name: 'outbox',
    intervalMs: options.intervalMs ?? 2_000,
    async tick(context): Promise<ServiceTickResult> {
      const nowIso = context.now()
      const now = Date.parse(nowIso)
      let reconciled = 0
      if (now - lastReconcileAt >= reconcileIntervalMs) {
        const result = await reconcileUncertainActions(options.deps)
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
        options.issues !== undefined &&
        options.reviewRework !== undefined &&
        isReviewReworkEnabled(options.reviewRework)
      ) {
        const prReview = await pollManagedPrReviewReworkOnce({
          issues: options.issues,
          ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
          reviewRework: options.reviewRework,
          now: () => nowIso,
        })
        if (!prReview.ok) throw prReview.error
        prReviewReworks = prReview.value.length
      }
      const queuedMerges = await evaluateAndQueueMergeForReadyTicket({
        now: () => nowIso,
        ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
      })
      if (!queuedMerges.ok) throw queuedMerges.error
      const mergeEvaluated = queuedMerges.value.filter((item) => item.outcome !== 'SKIPPED').length
      const action = await runActionGatewayOnce(options.deps)
      if (!action.ok) throw action.error
      const writebacks =
        options.issues === undefined ? 0 : await drainIssueWriteback(options.issues, nowIso)
      const specSupplements =
        options.issues === undefined
          ? 0
          : (
              await syncManagedSpecSupplements(options.issues, nowIso, {
                ...(options.reviewRework === undefined
                  ? {}
                  : { maxPrReworkRounds: options.reviewRework.maxRounds }),
              })
            ).applied.filter((item) => item.outcome === 'applied').length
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

export async function tickServiceComponent(
  component: ServiceComponent,
  context: ServiceComponentContext,
): Promise<ServiceTickResult> {
  if (component.tick === undefined) throw new Error(`组件 ${component.name} 不是 tick 模式`)
  return component.tick(context)
}
