import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask, ManagedWorkflow } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { DecisionRequest, DecisionResolution } from '../../generated/managed.js'
import { blockPendingActionsInTx } from './action-control.js'
import { rebindCheckTargetPermitIfNeededInTx } from './action-store.js'
import { settleRootDispatchBudgetInTx } from './budget-evidence.js'
import {
  checkAuthorizationAvailable,
  closeOpenCheckTargetsOnTerminalInTx,
  lockCheckTargetForRecovery,
} from './check-store.js'
import {
  type AnswerDecisionScopeOptions,
  applyInlineScopePromotionInTx,
  asKeelError,
  autoFulfillWaitingSiblingDecisions,
  CHECK_REOBSERVATION_CATEGORY,
  checkUpfrontPromotionEligibilityInTx,
  extendSliceAttemptsOnResumeInTx,
  insertHumanResolution,
  lockBoundWorkflowRowInTx,
  type ManagedTicketDecisionAnswer,
  parseDecisionTimestamp,
  readDecisionResolution,
  requestBody,
  resolutionDisposition,
  supersedeRequest,
  syncNodeAndCancelWorkflowWritebackInTx,
} from './decision-core.js'
import { type DecisionOptionLike, optionContinues } from './policy-store.js'
import {
  type ObligationAssignmentMode,
  reassignWorkflowObligationsInTx,
} from './requirement-obligations.js'
import {
  inferSupervisoryActionKindFromText,
  isInternalSupervisoryOptionText,
} from './supervisor-handoff.js'
import { adoptManagedTicketCommitInTx } from './ticket-resume.js'
import { applyApprovedScopeExpansionInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'
import { snapshotAndResetWorktree } from './ticket-workspace.js'
import {
  assertManagedWorkflowStatusTransition,
  finishManagedWorkflowCancellationInTx,
  invalidateNodeEvidence,
  listWorkflowNodesInTx,
  moveWorkflowNodeAndSyncInTx,
  releaseWorkflowAndUnarchivedClaimsInTx,
  workflowEvent,
} from './workflow-store.js'

export * from './decision-core.js'

const DECISION_HANDOFF_BASE_CLEANUP_SQL =
  "((((COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover' - 'active_writer' - 'infra_backoff' - 'repeated_failure') #- '{supervision,lease_expiry}') #- '{supervision,technical_rejection}') #- '{supervision,active_rescue}')"

const DECISION_HANDOFF_RECOVERY_CLEANUP_SQL = `(${DECISION_HANDOFF_BASE_CLEANUP_SQL} - 'execute_checkpoint')`

/**
 * 人工接管决策并执行 `adopt_commit` 前：若 `handoff.active_writer` 记录的写入进程 PID 已退出
 * （仅 `PROCESSING` 只读天问进程仍占用 `worktree_path` cwd），剥离陈旧 `active_writer` 避免误报 `ACTIVE_WRITER_UNCERTAIN`；
 * 若原写入进程本身仍存活，则原样保留以由 `adoptManagedTicketCommitInTx` 拒绝并发竞态。
 */
function stripDeadActiveWriterForHumanTakeover(task: ManagedTicketTask): ManagedTicketTask {
  const handoffObj = objectRecord(task.handoff)
  const writerObj = objectRecord(handoffObj?.active_writer)
  if (handoffObj === null || writerObj === null) return task
  if (writerObj.quarantine_required === true) return task
  const pid =
    typeof writerObj.pid === 'number' && Number.isSafeInteger(writerObj.pid) && writerObj.pid > 0
      ? writerObj.pid
      : null
  if (pid === null) return task
  try {
    process.kill(pid, 0)
    // 原写入 PID 仍存活：保持原样以阻断并发写入
    return task
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ESRCH') return task
  }
  const cleanedHandoff: Record<string, unknown> = { ...handoffObj }
  delete cleanedHandoff.active_writer
  return {
    ...task,
    handoff: cleanedHandoff,
  }
}

export async function answerManagedTicketDecision(
  requestId: string,
  revision: number,
  optionId: string,
  now: string,
  options?: AnswerDecisionScopeOptions,
): Promise<Result<ManagedTicketDecisionAnswer>> {
  if (parseDecisionTimestamp(now) === null)
    return err(makeError('SCHEMA_VIOLATION', '答复时间不是合法时间'))
  try {
    const result = await asRole(
      'keel_control',
      async (c): Promise<Result<ManagedTicketDecisionAnswer>> => {
        const locked = await c.query(
          'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
          [requestId, revision],
        )
        if (locked.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
        const request = await requestBody(c, requestId, revision)
        if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
        if (request.managed_ticket_task_id === undefined) {
          if (request.node_id?.startsWith('root:') !== true) {
            return err(makeError('CONFLICT', '该请求不属于 managed ticket task'))
          }
          const workflowId = request.node_id.slice('root:'.length)
          const option = request.options.find((entry) => entry.id === optionId)
          if (option === undefined) return err(makeError('SCHEMA_VIOLATION', '答案不在请求选项内'))
          if (request.status === 'RESOLVED') {
            const prevRes = await readDecisionResolution(requestId, revision, c)
            const wfRow = (
              await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
                workflowId,
              ])
            ).rows[0]
            if (
              prevRes !== null &&
              prevRes.disposition === 'human_confirmed' &&
              prevRes.answer_option_id === optionId &&
              options?.clientRequestId?.trim() &&
              wfRow !== undefined
            ) {
              return ok({
                requestId,
                optionId,
                taskStatus: wfRow.status === 'CANCELLED' ? 'CANCELLED' : 'READY',
                resolution: prevRes,
                appliedScope: 'this_time_only',
                idempotentReplay: true,
                promotionStatus: 'not_requested',
              })
            }
          }
          if (request.status !== 'WAITING_HUMAN') {
            return err(
              makeError('CONFLICT', `decision request 当前是 ${request.status}，不可人工答复`),
            )
          }
          const wfRow = (
            await c.query<
              Pick<
                ManagedWorkflow,
                'id' | 'status' | 'repo_id' | 'current_graph_version' | 'package_digest'
              >
            >(
              `SELECT id,status,repo_id,current_graph_version,package_digest
                 FROM managed_workflow WHERE id=$1 FOR UPDATE`,
              [workflowId],
            )
          ).rows[0]
          if (wfRow === undefined) return err(makeError('NOT_FOUND', '找不到 managed workflow'))
          if (wfRow.status !== 'WAITING_HUMAN') {
            return err(makeError('CONFLICT', `managed workflow 当前是 ${wfRow.status}，不可答复`))
          }
          const latestReq = (
            await c.query<{ id: string; revision: number }>(
              `SELECT id, revision FROM managed_decision_request
               WHERE project_id=$1 AND managed_ticket_task_id IS NULL AND node_id=$2
                 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')
               ORDER BY revision DESC LIMIT 1`,
              [request.project_id, request.node_id],
            )
          ).rows[0]
          if (
            latestReq === undefined ||
            latestReq.id !== requestId ||
            latestReq.revision !== revision
          ) {
            return err(makeError('CONFLICT', 'workflow root 不在等待该决策版本'))
          }
          const shouldContinue = optionContinues(option, false)
          const wfStatus = shouldContinue ? 'READY' : 'CANCELLED'
          const stoppedReason = shouldContinue
            ? null
            : `ROOT_VERIFY_STOPPED_BY_DECISION: ${option.text}`
          let releasedClaimIds: readonly string[] = []
          if (stoppedReason !== null) {
            if (
              request.action_category !== 'workflow.root.verification' ||
              request.repo_id !== wfRow.repo_id ||
              request.attempt_id !== `root-v${wfRow.current_graph_version}` ||
              request.workflow_digest !== wfRow.package_digest
            ) {
              return err(makeError('CONFLICT', 'workflow 根级停止决策已不是当前图和交付包'))
            }
            // 根级停止不接管正在执行的子任务，只结算仍处于全归档边界的当前根。
            const nodes = await listWorkflowNodesInTx(c, workflowId, wfRow.current_graph_version)
            if (nodes.length === 0 || !nodes.every((node) => node.status === 'ARCHIVED')) {
              return err(makeError('CONFLICT', 'workflow 根级停止要求当前图的所有节点已归档'))
            }
            releasedClaimIds = await releaseWorkflowAndUnarchivedClaimsInTx(
              c,
              workflowId,
              nodes,
              now,
            )
          }
          const resolution = await insertHumanResolution(c, request, option, option.text, now)
          if (stoppedReason === null) {
            assertManagedWorkflowStatusTransition(wfRow.status, 'READY', 'ResumeReady')
            await c.query(
              `UPDATE managed_workflow
               SET status='READY', last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=$2
               WHERE id=$1`,
              [workflowId, now],
            )
          } else {
            await finishManagedWorkflowCancellationInTx(
              c,
              wfRow,
              { cancelledTaskIds: [], releasedClaimIds, blockedOutboxIds: [] },
              { now, reason: option.text, lastError: stoppedReason },
            )
          }
          await c.query(
            `UPDATE issue_delivery
             SET delivered_at=COALESCE(delivered_at,$2)
             WHERE managed_workflow_id=$1 AND event_name='waiting_human' AND delivered_at IS NULL`,
            [workflowId, now],
          )
          await workflowEvent(c, workflowId, 'ManagedWorkflowRootDecisionAnswered', {
            requestId,
            revision,
            resolutionId: resolution.id,
            optionId,
            optionText: option.text,
            approvedContinue: shouldContinue,
            workflowStatus: wfStatus,
          })
          await workflowEvent(c, workflowId, 'ManagedWorkflowStatusChanged', {
            from: wfRow.status,
            to: wfStatus,
            action: 'root_decision_answered',
            error: stoppedReason,
          })
          return ok({
            requestId,
            optionId,
            taskStatus: wfStatus,
            resolution,
            appliedScope: 'this_time_only',
            promotionStatus: 'not_requested',
          })
        }
        if (request.action_category === CHECK_REOBSERVATION_CATEGORY)
          return err(makeError('CONFLICT', 'check 恢复需通过 action-check-reobserve 答复'))
        if (request.action_category.startsWith('merge_pr.'))
          return err(
            makeError('CONFLICT', 'PR 阶段决策需通过 ticket-pr-decide 或 /pr-decision 处理'),
          )

        const option = request.options.find((entry) => entry.id === optionId)
        if (option === undefined) return err(makeError('SCHEMA_VIOLATION', '答案不在请求选项内'))

        // 断线重试或部分成功恢复幂等路径：仅当携带匹配提交标识或显式规则提升重试时放行，并发第二客户端仍返回 CONFLICT。
        if (request.status === 'RESOLVED') {
          const prevRes = await readDecisionResolution(requestId, revision, c)
          if (
            prevRes !== null &&
            prevRes.disposition === 'human_confirmed' &&
            prevRes.answer_option_id === optionId
          ) {
            const clientReqId = options?.clientRequestId?.trim() || null
            let allowReplay =
              options?.retryScopePromotion === true && options.answerScope === 'promote_same_scope'
            if (!allowReplay && clientReqId !== null) {
              const evMatch = (
                await c.query<{ matched: boolean }>(
                  `SELECT EXISTS(
                   SELECT 1 FROM managed_ticket_event
                   WHERE task_id=$1
                     AND type='ManagedTicketDecisionAnswered'
                     AND payload->>'requestId'=$2
                     AND payload->>'revision'=$3::text
                     AND payload->>'clientRequestId'=$4
                 ) AS matched`,
                  [request.managed_ticket_task_id, requestId, revision, clientReqId],
                )
              ).rows[0]
              allowReplay = evMatch?.matched === true
            }
            if (allowReplay) {
              const taskRow = (
                await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
                  request.managed_ticket_task_id,
                ])
              ).rows[0]
              if (taskRow === undefined)
                return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
              const replayEligibility = await checkUpfrontPromotionEligibilityInTx(c, {
                request,
                chosenOption: option,
                mustStop: false,
                ...(options === undefined ? {} : { scopeOptions: options }),
              })
              if (!replayEligibility.ok) return replayEligibility
              const promo = await applyInlineScopePromotionInTx(c, {
                target: { ...request, status: 'RESOLVED' },
                now,
                wasMustStop: false,
                ...(options === undefined ? {} : { scopeOptions: options }),
              })
              return ok({
                requestId,
                optionId,
                taskStatus:
                  taskRow.status === 'CANCELLED'
                    ? 'CANCELLED'
                    : taskRow.status === 'CHECKING'
                      ? 'CHECKING'
                      : 'READY',
                resolution: prevRes,
                appliedScope: promo.appliedScope,
                idempotentReplay: true,
                promotionStatus: promo.promotionStatus,
                ...(promo.promotedDecision === undefined
                  ? {}
                  : { promotedDecision: promo.promotedDecision }),
                ...(promo.promotionError === undefined
                  ? {}
                  : { promotionError: promo.promotionError }),
                ...(promo.recoveryCommand === undefined
                  ? {}
                  : { recoveryCommand: promo.recoveryCommand }),
              })
            }
          }
        }

        if (request.status !== 'WAITING_HUMAN' && request.status !== 'PROCESSING')
          return err(
            makeError('CONFLICT', `decision request 当前是 ${request.status}，不可人工答复`),
          )
        await lockBoundWorkflowRowInTx(c, request.managed_ticket_task_id)
        const boundary = await blockPendingActionsInTx(
          c,
          request.managed_ticket_task_id,
          `人工答复 ${request.id}`,
          now,
        )
        const task = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
            [request.managed_ticket_task_id],
          )
        ).rows[0]
        if (task === undefined) throw makeError('NOT_FOUND', '找不到 managed ticket task')
        if (request.status === 'PROCESSING') {
          const leaseUntilMs = task.lease_until === null ? Number.NaN : Date.parse(task.lease_until)
          const nowMs = Date.parse(now)
          const hasLiveLease =
            task.lease_token !== null && Number.isFinite(leaseUntilMs) && leaseUntilMs > nowMs
          if (hasLiveLease && options?.takeoverProcessing !== true) {
            return err(
              makeError(
                'CONFLICT',
                'decision request 正在由活跃 worker PROCESSING；若确认卡死可传入 takeoverProcessing 接管',
              ),
            )
          }
        }
        if (
          task.status !== 'WAITING_HUMAN' &&
          !(request.status === 'PROCESSING' && task.status === 'PAUSED')
        )
          throw makeError('CONFLICT', `ticket task 当前是 ${task.status}，不可答复`)
        if (task.pending_decision_id !== requestId || task.pending_decision_revision !== revision)
          throw makeError('CONFLICT', 'ticket task 不在等待该决策版本')

        const mustStop =
          task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
        const eligCheck = await checkUpfrontPromotionEligibilityInTx(c, {
          request,
          chosenOption: option,
          mustStop,
          ...(options === undefined ? {} : { scopeOptions: options }),
        })
        if (!eligCheck.ok) return eligCheck

        const explicitActionKind = (option as DecisionOptionLike).action_kind
        const optionActionKind =
          explicitActionKind ??
          (request.action_category === 'supervisor_recovery' ||
          isInternalSupervisoryOptionText(option.text)
            ? inferSupervisoryActionKindFromText(option.text)
            : undefined)
        const shouldContinue =
          optionActionKind === 'stop_and_wait'
            ? false
            : optionActionKind !== undefined
              ? true
              : optionContinues(option, mustStop)
        const isReobserveExhaustedCategory =
          request.action_category === 'ticket.check.reobserve-exhausted'
        const wantsHumanRework =
          shouldContinue &&
          (optionActionKind === 'rework_execute' ||
            (isReobserveExhaustedCategory &&
              (/回到\s*execute\s*返工|\brework\b|返工修复/i.test(option.text) ||
                option.control_effect === 'business_choice')))
        const wantsReobserveChecks =
          shouldContinue &&
          !wantsHumanRework &&
          (task.status === 'WAITING_HUMAN' || task.status === 'PAUSED') &&
          (optionActionKind === 'reobserve_checks' ||
            (isReobserveExhaustedCategory && /重新观测|重观测/.test(option.text)))
        const nextGeneration = Number(task.control_generation) + 1

        await c.query('SAVEPOINT keel_decision_answer')
        let target: DecisionRequest
        let resolution: DecisionResolution
        let expandedScopePaths: readonly string[] | null = null
        try {
          await c.query(
            `UPDATE managed_ticket_stage
             SET status='FAILED', error='HUMAN_DECISION_TAKEOVER', ended_at=$2
             WHERE task_id=$1 AND status='RUNNING'`,
            [request.managed_ticket_task_id, now],
          )
          if (task.lease_token !== null) {
            await settleRootDispatchBudgetInTx(c, {
              taskId: request.managed_ticket_task_id,
              leaseToken: task.lease_token,
              outcome: 'human_decision_takeover',
              settledAt: now,
            })
          }
          const existing = await resolutionDisposition(c, request.id, request.revision)
          target = existing === null ? request : await supersedeRequest(c, request, now)
          resolution = await insertHumanResolution(c, target, option, option.text, now)
          if (shouldContinue) {
            const expanded = await applyApprovedScopeExpansionInTx(
              c,
              task,
              target,
              option,
              nextGeneration,
            )
            if (!expanded.ok) {
              await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
              return expanded
            }
            expandedScopePaths = expanded.value
            const rawReassign = (option as DecisionOptionLike).action_payload?.reassign_obligations
            const reassignItems = Array.isArray(rawReassign)
              ? rawReassign
              : rawReassign !== undefined && rawReassign !== null && typeof rawReassign === 'object'
                ? [rawReassign]
                : []
            for (const rawItem of reassignItems) {
              if (typeof rawItem !== 'object' || rawItem === null) continue
              const item = rawItem as Record<string, unknown>
              const workflowId = typeof item.workflow_id === 'string' ? item.workflow_id.trim() : ''
              const obligationId =
                typeof item.obligation_id === 'string' ? item.obligation_id.trim() : ''
              const mode = item.mode
              if (
                workflowId === '' ||
                obligationId === '' ||
                (mode !== 'node' && mode !== 'root_only' && mode !== 'waived')
              ) {
                continue
              }
              const nodeKeys = Array.isArray(item.node_keys)
                ? item.node_keys.filter(
                    (v): v is string => typeof v === 'string' && v.trim() !== '',
                  )
                : undefined
              const reassigned = await reassignWorkflowObligationsInTx(c, {
                workflowId,
                obligationId,
                mode: mode as ObligationAssignmentMode,
                ...(nodeKeys === undefined ? {} : { nodeKeys }),
                reason:
                  typeof item.reason === 'string' && item.reason.trim() !== ''
                    ? item.reason.trim()
                    : `decision_answer:${requestId}:rev${target.revision}`,
                actor: 'human',
                now,
              })
              if (!reassigned.ok) {
                await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
                return reassigned
              }
            }
          }
        } catch (error) {
          await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
          throw error
        }

        let extendedMaxAttempts = shouldContinue
          ? await extendSliceAttemptsOnResumeInTx(c, task, request.project_id, now)
          : null
        if (shouldContinue && optionActionKind === 'extend_attempts') {
          const payload = (option as DecisionOptionLike).action_payload
          const requestedExtra =
            typeof payload?.extra_attempts === 'number' &&
            Number.isSafeInteger(payload.extra_attempts) &&
            payload.extra_attempts >= 1 &&
            payload.extra_attempts <= 20
              ? payload.extra_attempts
              : 4
          extendedMaxAttempts = Math.max(
            extendedMaxAttempts ?? task.max_attempts,
            Math.max(task.max_attempts, task.attempts) + requestedExtra,
          )
        }

        const lastDecisionPatch = {
          last_decision: {
            request_id: resolution.request_id,
            request_revision: resolution.request_revision,
            resolution_id: resolution.id,
            digest: resolution.context_digest,
            control_generation: nextGeneration,
            ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
          },
        }

        let taskStatus: 'READY' | 'CANCELLED' | 'CHECKING' | 'PR_READY' = shouldContinue
          ? 'READY'
          : 'CANCELLED'
        if (shouldContinue && optionActionKind === 'adopt_commit') {
          const taskForAdopt = stripDeadActiveWriterForHumanTakeover(task)
          const adopted = await adoptManagedTicketCommitInTx(c, taskForAdopt, now, {
            mode: 'operator_explicit',
          })
          if (!adopted.ok) {
            await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
            return adopted
          }
          assertManagedTicketStatusTransition(
            task.status,
            'READY',
            task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='verify',
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=control_generation+1,
                 lease_token=NULL, lease_until=NULL, last_error=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                 updated_at=$2
             WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              now,
              JSON.stringify(lastDecisionPatch),
              extendedMaxAttempts,
            ],
          )
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            'READY',
            `所有者决策执行采纳提交（${adopted.value.commit}）`,
            now,
          )
        } else if (shouldContinue && optionActionKind === 'reset_worktree') {
          const stages = await listManagedTicketStagesInTx(c, task.id)
          const resetTarget = expectedInputCommit(task, stages)
          const reset = await snapshotAndResetWorktree(
            task.worktree_path,
            resetTarget,
            task.id,
            now,
          )
          if (!reset.ok) {
            await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
            return reset
          }
          assertManagedTicketStatusTransition(
            task.status,
            'READY',
            task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='execute',
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=control_generation+1,
                 lease_token=NULL, lease_until=NULL, last_error=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                 updated_at=$2
             WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              now,
              JSON.stringify(lastDecisionPatch),
              extendedMaxAttempts,
            ],
          )
          await ticketEvent(c, request.managed_ticket_task_id, 'ManagedWorktreeReset', {
            source: 'decision_answer',
            backupRef: reset.value.backupRef,
            resetToCommit: resetTarget,
            requestId,
            revision: target.revision,
            optionId,
          })
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            'READY',
            `所有者决策执行工作区备份与重置（${option.text}）`,
            now,
          )
        } else if (shouldContinue && optionActionKind === 'reverify') {
          const boundNodeForReverify = await workflowNodeForTicketInTx(
            c,
            request.managed_ticket_task_id,
          )
          if (boundNodeForReverify !== null) {
            await invalidateNodeEvidence(
              c,
              boundNodeForReverify.workflow_id,
              boundNodeForReverify.id,
              'human_decision_reverify',
              ['verify', 'review', 'land'],
            )
          }
          assertManagedTicketStatusTransition(
            task.status,
            'READY',
            task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='verify',
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=control_generation+1,
                 lease_token=NULL, lease_until=NULL, last_error=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                 updated_at=$2
             WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              now,
              JSON.stringify(lastDecisionPatch),
              extendedMaxAttempts,
            ],
          )
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            'READY',
            `所有者决策要求重新验证（${option.text}）`,
            now,
          )
        } else if (shouldContinue && optionActionKind === 'switch_diagnostic_profile') {
          const payload = (option as DecisionOptionLike).action_payload
          const profile =
            typeof payload?.profile === 'string' && payload.profile.trim() !== ''
              ? payload.profile.trim()
              : 'diagnostic'
          assertManagedTicketStatusTransition(
            task.status,
            'READY',
            task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY',
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=control_generation+1,
                 lease_token=NULL, lease_until=NULL, last_error=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} || $3::jsonb,
                 updated_at=$2
             WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              now,
              JSON.stringify({ ...lastDecisionPatch, diagnostic_profile_override: profile }),
              extendedMaxAttempts,
            ],
          )
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            'READY',
            `所有者决策切换诊断模型（${profile}）并继续`,
            now,
          )
        } else if (
          shouldContinue &&
          (optionActionKind === 'reconcile_pr' || optionActionKind === 'wait_merge_queue')
        ) {
          const latestCheck = (
            await c.query<{ status: string }>(
              `SELECT status FROM managed_check_target
               WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1`,
              [request.managed_ticket_task_id],
            )
          ).rows[0]
          if (latestCheck?.status === 'READY') {
            assertManagedTicketStatusTransition(
              task.status,
              'PR_READY',
              task.status === 'PAUSED' ? 'ReconcilePrReady' : 'PolicyReevalRequeueMerge',
            )
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PR_READY',
                   pending_decision_id=NULL, pending_decision_revision=NULL,
                   control_generation=control_generation+1,
                   lease_token=NULL, lease_until=NULL, last_error=NULL,
                   max_attempts=COALESCE($4, max_attempts),
                   handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                   updated_at=$2
               WHERE id=$1`,
              [
                request.managed_ticket_task_id,
                now,
                JSON.stringify(lastDecisionPatch),
                extendedMaxAttempts,
              ],
            )
            taskStatus = 'PR_READY'
            await moveWorkflowNodeAndSyncInTx(
              c,
              request.managed_ticket_task_id,
              'WAITING_GATEWAY',
              null,
              now,
            )
          } else if (latestCheck?.status === 'CHECKING' || latestCheck?.status === 'PENDING') {
            assertManagedTicketStatusTransition(task.status, 'CHECKING', 'SupervisorReobserve')
            await c.query(
              `UPDATE managed_ticket_task
               SET status='CHECKING',
                   pending_decision_id=NULL, pending_decision_revision=NULL,
                   control_generation=control_generation+1,
                   lease_token=NULL, lease_until=NULL, last_error=NULL,
                   max_attempts=COALESCE($4, max_attempts),
                   handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                   updated_at=$2
               WHERE id=$1`,
              [
                request.managed_ticket_task_id,
                now,
                JSON.stringify(lastDecisionPatch),
                extendedMaxAttempts,
              ],
            )
            taskStatus = 'CHECKING'
            await moveWorkflowNodeAndSyncInTx(
              c,
              request.managed_ticket_task_id,
              'WAITING_GATEWAY',
              null,
              now,
            )
          } else {
            assertManagedTicketStatusTransition(
              task.status,
              'READY',
              task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
            )
            await c.query(
              `UPDATE managed_ticket_task
               SET status='READY',
                   pending_decision_id=NULL, pending_decision_revision=NULL,
                   control_generation=control_generation+1,
                   lease_token=NULL, lease_until=NULL, last_error=NULL,
                   max_attempts=COALESCE($4, max_attempts),
                   handoff=${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} || $3::jsonb,
                   updated_at=$2
               WHERE id=$1`,
              [
                request.managed_ticket_task_id,
                now,
                JSON.stringify(lastDecisionPatch),
                extendedMaxAttempts,
              ],
            )
            await syncNodeAndCancelWorkflowWritebackInTx(
              c,
              request.managed_ticket_task_id,
              'READY',
              `所有者决策要求对账/等待队列（${option.text}）`,
              now,
            )
          }
        } else if (wantsHumanRework) {
          const latestTarget = (
            await c.query<{
              id: string
              pr_number: number
              pr_url: string
              head_sha: string
              status: string
              failure_kind: string | null
              last_error: string | null
            }>(
              `SELECT id, pr_number, pr_url, head_sha, status, failure_kind, last_error
               FROM managed_check_target
               WHERE task_id=$1
               ORDER BY updated_at DESC LIMIT 1`,
              [request.managed_ticket_task_id],
            )
          ).rows[0]
          assertManagedTicketStatusTransition(
            task.status,
            'READY',
            task.status === 'PAUSED' ? 'ResumeTicket' : 'DecisionAccepted',
          )
          const isExplicitCiCategory =
            isReobserveExhaustedCategory ||
            request.action_category === 'ticket.ci.rework-limit' ||
            request.action_category === 'check_reobservation'
          const shouldInjectCiRework =
            latestTarget !== undefined &&
            (latestTarget.status === 'FAILED' ||
              (isExplicitCiCategory && latestTarget.status !== 'READY'))
          const reworkReason = isReobserveExhaustedCategory
            ? 'reobserve_exhausted_human_rework'
            : shouldInjectCiRework
              ? 'ci_failed_human_rework'
              : 'human_decision_rework'

          const rawHandoff =
            task.handoff !== null &&
            typeof task.handoff === 'object' &&
            !Array.isArray(task.handoff)
              ? (task.handoff as Record<string, unknown>)
              : null
          const prevCiRework =
            rawHandoff?.ci_rework !== null &&
            typeof rawHandoff?.ci_rework === 'object' &&
            !Array.isArray(rawHandoff?.ci_rework)
              ? (rawHandoff.ci_rework as Record<string, unknown>)
              : null
          const prevCheckGate =
            rawHandoff?.check_gate !== null &&
            typeof rawHandoff?.check_gate === 'object' &&
            !Array.isArray(rawHandoff?.check_gate)
              ? (rawHandoff.check_gate as Record<string, unknown>)
              : null
          const prevRound =
            typeof prevCiRework?.round === 'number' && Number.isInteger(prevCiRework.round)
              ? prevCiRework.round
              : 0
          const prevLimit =
            typeof prevCiRework?.limit === 'number' && Number.isInteger(prevCiRework.limit)
              ? prevCiRework.limit
              : 2
          const nextRound = prevRound + 1
          const nextLimit = Math.max(prevLimit, nextRound)
          const rawFailedChecks = Array.isArray(prevCheckGate?.failed_checks)
            ? prevCheckGate.failed_checks
            : Array.isArray(prevCiRework?.failed_checks)
              ? prevCiRework.failed_checks
              : []
          const summaryText =
            `所有者在决策中选择返工修复（${option.text}）：${latestTarget?.last_error ?? task.last_error ?? request.question}`.slice(
              0,
              2000,
            )
          const reworkHandoffPatch: Record<string, unknown> = {
            ...lastDecisionPatch,
            ...(!shouldInjectCiRework || latestTarget === undefined
              ? {}
              : {
                  ci_rework: {
                    target_id: latestTarget.id,
                    pr_number: latestTarget.pr_number,
                    pr_url: latestTarget.pr_url,
                    head_sha: latestTarget.head_sha,
                    round: nextRound,
                    limit: nextLimit,
                    failed_checks: rawFailedChecks,
                    summary: summaryText,
                    requested_at: now,
                    source: reworkReason,
                  },
                  rework_envelope: {
                    kind: 'ci_checks',
                    base_sha: task.baseline_commit,
                    head_sha: latestTarget.head_sha,
                    round: nextRound,
                    limit: nextLimit,
                    feedback_facts: {
                      target_id: latestTarget.id,
                      pr_number: latestTarget.pr_number,
                      pr_url: latestTarget.pr_url,
                      failed_checks: rawFailedChecks,
                      summary: summaryText,
                    },
                    requested_at: now,
                  },
                }),
          }
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY',
                 current_stage='execute',
                 pending_decision_id=NULL,
                 pending_decision_revision=NULL,
                 control_generation=control_generation+1,
                 lease_token=NULL,
                 lease_until=NULL,
                 last_error=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                 updated_at=$2
             WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              now,
              JSON.stringify(reworkHandoffPatch),
              extendedMaxAttempts,
            ],
          )
          const boundNode = await workflowNodeForTicketInTx(c, request.managed_ticket_task_id)
          if (boundNode !== null) {
            await invalidateNodeEvidence(c, boundNode.workflow_id, boundNode.id, reworkReason, [
              'verify',
              'review',
              'land',
            ])
          }
          await ticketEvent(c, request.managed_ticket_task_id, 'ManagedTicketReworkRequested', {
            reason: reworkReason,
            requestId,
            revision: target.revision,
            optionId,
            ...(shouldInjectCiRework && latestTarget !== undefined
              ? {
                  targetId: latestTarget.id,
                  prNumber: latestTarget.pr_number,
                  headSha: latestTarget.head_sha,
                  round: nextRound,
                  limit: nextLimit,
                }
              : {
                  targetId: null,
                  prNumber: null,
                  headSha: null,
                }),
          })
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            'READY',
            `所有者决策选择了返工修复（${option.text}）`,
            now,
          )
        } else if (wantsReobserveChecks) {
          const checkTargetIdRow = (
            await c.query<{ id: string }>(
              `SELECT id
               FROM managed_check_target
               WHERE task_id=$1
               ORDER BY updated_at DESC LIMIT 1`,
              [request.managed_ticket_task_id],
            )
          ).rows[0]
          const checkTarget =
            checkTargetIdRow === undefined
              ? null
              : await lockCheckTargetForRecovery(c, checkTargetIdRow.id)
          if (checkTarget === null) {
            await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
            return err(
              makeError(
                'CONFLICT',
                '当前任务没有绑定的 PR 检查目标，无法执行重新观测（reobserve_checks）',
              ),
            )
          }
          if (checkTarget.status === 'READY') {
            assertManagedTicketStatusTransition(
              task.status,
              'PR_READY',
              task.status === 'PAUSED' ? 'ReconcilePrReady' : 'PolicyReevalRequeueMerge',
            )
            await c.query(
              `UPDATE managed_ticket_task
               SET status='PR_READY',
                   pending_decision_id=NULL,
                   pending_decision_revision=NULL,
                   control_generation=control_generation+1,
                   lease_token=NULL,
                   lease_until=NULL,
                   last_error=NULL,
                   max_attempts=COALESCE($4, max_attempts),
                   handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                   updated_at=$2
               WHERE id=$1`,
              [
                request.managed_ticket_task_id,
                now,
                JSON.stringify(lastDecisionPatch),
                extendedMaxAttempts,
              ],
            )
            taskStatus = 'PR_READY'
            await moveWorkflowNodeAndSyncInTx(
              c,
              request.managed_ticket_task_id,
              'WAITING_GATEWAY',
              null,
              now,
            )
          } else if (
            checkTarget.status === 'FAILED' &&
            checkTarget.reobserve_deadline_at !== null
          ) {
            await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
            return err(
              makeError(
                'CONFLICT',
                '当前绑定 PR 检查目标的单次重新观测配额已耗尽，请选择返工修复（rework）推送新提交',
              ),
            )
          } else {
            // 人工显式确认重观测：先推进 task 的 control_generation 再按新代次重绑 permit 并复核授权；
            // 若授权仍不可用，整体回滚到 SAVEPOINT，绝不白白消耗窗口或误回 READY/execute。
            assertManagedTicketStatusTransition(task.status, 'CHECKING', 'SupervisorReobserve')
            await c.query(
              `UPDATE managed_ticket_task
               SET status='CHECKING',
                   pending_decision_id=NULL,
                   pending_decision_revision=NULL,
                   control_generation=control_generation+1,
                   lease_token=NULL,
                   lease_until=NULL,
                   last_error=NULL,
                   max_attempts=COALESCE($4, max_attempts),
                   handoff=(${DECISION_HANDOFF_RECOVERY_CLEANUP_SQL} - 'ci_rework' - 'rework_envelope') || $3::jsonb,
                   updated_at=$2
               WHERE id=$1`,
              [
                request.managed_ticket_task_id,
                now,
                JSON.stringify(lastDecisionPatch),
                extendedMaxAttempts,
              ],
            )
            const rebound = await rebindCheckTargetPermitIfNeededInTx(
              c,
              {
                ...task,
                status: 'CHECKING',
                control_generation: nextGeneration,
              },
              checkTarget,
              now,
            )
            const authAvailable = await checkAuthorizationAvailable(
              c,
              rebound.target,
              nextGeneration,
              now,
            )
            if (!authAvailable) {
              await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
              return err(
                makeError(
                  'PERMISSION_DENIED',
                  '当前仓库委托授权仍不可用或已撤销，无法重新观测 PR checks；请先恢复授权策略或选择返工修复',
                ),
              )
            }
            if (rebound.target.status === 'FAILED') {
              await c.query(
                `UPDATE managed_check_target
                 SET status='CHECKING',
                     failure_kind=NULL,
                     last_error=NULL,
                     next_attempt_at=$2,
                     reobserve_deadline_at=($2::timestamptz + GREATEST($3::timestamptz - $4::timestamptz, interval '60 seconds')),
                     updated_at=$2
                 WHERE id=$1`,
                [rebound.target.id, now, rebound.target.deadline_at, rebound.target.created_at],
              )
            } else {
              await c.query(
                `UPDATE managed_check_target
                 SET status='CHECKING',
                     failure_kind=NULL,
                     last_error=NULL,
                     next_attempt_at=$2,
                     updated_at=$2
                 WHERE id=$1`,
                [rebound.target.id, now],
              )
            }
            taskStatus = 'CHECKING'
            await moveWorkflowNodeAndSyncInTx(
              c,
              request.managed_ticket_task_id,
              'WAITING_GATEWAY',
              null,
              now,
            )
          }
        } else {
          assertManagedTicketStatusTransition(
            task.status,
            taskStatus,
            shouldContinue
              ? task.status === 'PAUSED'
                ? 'ResumeTicket'
                : 'DecisionAccepted'
              : 'CancelTicket',
          )
          await c.query(
            `UPDATE managed_ticket_task SET status=$2,pending_decision_id=NULL,pending_decision_revision=NULL,
           control_generation=control_generation+1,lease_token=NULL,lease_until=NULL,
           last_error=$5,max_attempts=COALESCE($6,max_attempts),
           handoff=${DECISION_HANDOFF_BASE_CLEANUP_SQL} || $4::jsonb,updated_at=$3 WHERE id=$1`,
            [
              request.managed_ticket_task_id,
              taskStatus,
              now,
              JSON.stringify(lastDecisionPatch),
              shouldContinue ? null : 'STOPPED_BY_DECISION',
              extendedMaxAttempts,
            ],
          )
          if (taskStatus === 'CANCELLED') {
            await closeOpenCheckTargetsOnTerminalInTx(
              c,
              request.managed_ticket_task_id,
              'TASK_TERMINAL_PRUNED: STOPPED_BY_DECISION',
              now,
            )
          }
          await syncNodeAndCancelWorkflowWritebackInTx(
            c,
            request.managed_ticket_task_id,
            taskStatus,
            `所有者决策选择了停止（${option.text}）`,
            now,
          )
        }
        const promo = await applyInlineScopePromotionInTx(c, {
          target: { ...target, status: 'RESOLVED' },
          now,
          wasMustStop: mustStop,
          ...(options === undefined ? {} : { scopeOptions: options }),
        })
        const optionControlEffect = (option as DecisionOptionLike).control_effect
        await ticketEvent(
          c,
          request.managed_ticket_task_id,
          'ManagedTicketDecisionAnswered',
          {
            requestId,
            revision: target.revision,
            optionId,
            optionText: option.text,
            ...(optionControlEffect === undefined ? {} : { controlEffect: optionControlEffect }),
            approvedContinue: shouldContinue,
            disposition: resolution.disposition,
            taskStatus,
            appliedScope: promo.appliedScope,
            promotionStatus: promo.promotionStatus,
            ...(options?.clientRequestId?.trim()
              ? { clientRequestId: options.clientRequestId.trim() }
              : {}),
            ...(promo.promotedDecision === undefined
              ? {}
              : { promotedDecisionId: promo.promotedDecision.id }),
            ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
            ...boundary,
          },
          now,
        )
        return ok({
          requestId,
          optionId,
          taskStatus,
          resolution,
          ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
          appliedScope: promo.appliedScope,
          promotionStatus: promo.promotionStatus,
          ...(promo.promotedDecision === undefined
            ? {}
            : { promotedDecision: promo.promotedDecision }),
          ...(promo.promotionError === undefined ? {} : { promotionError: promo.promotionError }),
          ...(promo.recoveryCommand === undefined
            ? {}
            : { recoveryCommand: promo.recoveryCommand }),
        })
      },
    )
    if (result.ok && result.value.promotedDecision !== undefined) {
      const siblingIds = await autoFulfillWaitingSiblingDecisions(
        result.value.promotedDecision.project_id,
        result.value.promotedDecision.decision_key,
        now,
      )
      if (siblingIds.length > 0) {
        return ok({ ...result.value, autoResumedSiblingTaskIds: siblingIds })
      }
    }
    return result
  } catch (error) {
    const known = asKeelError(error)
    if (known !== null) return err(known)
    throw error
  }
}

/**
 * 人工覆盖是控制输入，不等待天问。旧 revision 保留并 SUPERSEDED，新 revision
 * 写入 human_confirmed；任何尚未开始的动作先被 BLOCKED，已开始的只记录外部边界。
 */
