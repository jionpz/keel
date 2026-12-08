/**
 * 托管任务受控批量诊断与分级恢复（#397）。
 *
 * 设计约束（C2）：
 * - 默认严格只读（`dryRun: true`），只做事实诊断与分类，不修改任务或工作树状态；
 * - 显式执行（`dryRun: false`）仅作用于 `safeToAutoApply === true` 且经事务内二次校验通过的任务，
 *   受 `maxApply` 上限与可选批间延时约束，绝不绕过 `human_confirmed`、人工暂停、未退出写入进程、
 *   来源/作用域门禁或真实工程冲突。
 */

import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { getRepoBinding, type RepoActionBinding } from './action-store.js'
import {
  checkAuthorizationAvailable,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import {
  cancelStaleDecisionRequestForReevalInTx,
  getDecisionRequest,
  hasHumanConfirmedResolutionInTx,
} from './decision-store.js'
import { isManualPauseError } from './liveness-policy.js'
import { adoptManagedTicketCommitInTx } from './ticket-resume.js'
import { extractExecuteCheckpoint, verifyWorktreeCommitProvenance } from './ticket-rework.js'
import { workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'
import {
  type ActiveWriterProcessInfo,
  confirmWriterProcessExited,
  inspectTicketWorktree,
} from './ticket-workspace.js'
import { lockWorkflowForTaskResumeInTx, syncWorkflowOnTaskResumeInTx } from './workflow-store.js'

export type ManagedRecoveryCategory =
  | 'receipt_protocol_drift'
  | 'tool_integration_fault'
  | 'real_engineering_conflict'
  | 'owner_only_decision'
  | 'other_blocked'

export type ManagedRecoveryActionKind =
  | 'adopt_verified_checkpoint'
  | 'requeue_technical_recovery'
  | 'manual_engineering_fix'
  | 'keep_waiting_human'
  | 'inspect_manually'

export interface ManagedRecoveryDiagnosticItem {
  readonly taskId: string
  readonly repoId: string
  readonly ticketTitle: string
  readonly status: ManagedTicketTask['status']
  readonly stage: ManagedTicketTask['current_stage']
  readonly category: ManagedRecoveryCategory
  readonly recommendedAction: ManagedRecoveryActionKind
  readonly safeToAutoApply: boolean
  readonly reason: string
  readonly checkpointDigest: string | null
  readonly headCommit: string | null
  readonly activeDecisionId: string | null
  readonly lastError: string | null
}

export interface ManagedRecoveryDiagnosisReport {
  readonly dryRun: true
  readonly evaluatedAt: string
  readonly scannedCount: number
  readonly summary: Readonly<Record<ManagedRecoveryCategory, number>> & {
    readonly safeToAutoApply: number
  }
  readonly items: readonly ManagedRecoveryDiagnosticItem[]
}

export interface ManagedRecoveryApplyItemResult {
  readonly taskId: string
  readonly category: ManagedRecoveryCategory
  readonly action: ManagedRecoveryActionKind
  readonly applied: boolean
  readonly status: string
  readonly stage: string
  readonly detail: string
}

export interface ManagedRecoveryApplyReport {
  readonly dryRun: boolean
  readonly evaluatedAt: string
  readonly scannedCount: number
  readonly eligibleCount: number
  readonly maxApply: number
  readonly appliedCount: number
  readonly skippedCount: number
  readonly diagnosis: ManagedRecoveryDiagnosisReport
  readonly results: readonly ManagedRecoveryApplyItemResult[]
}

const TOOL_INTEGRATION_ERROR_PREFIXES = [
  'HARNESS_UNAVAILABLE',
  'RUN_TIMEOUT',
  'RUN_STALLED',
  'DECISION_EXPIRED',
  'SUPERVISOR_LEASE_EXPIRED',
  'CHECK_TIMEOUT',
  'CHECK_REOBSERVE_EXHAUSTED',
] as const

const RECEIPT_PROTOCOL_ERROR_PREFIXES = [
  'SCHEMA_VIOLATION',
  'PROTOCOL_ERROR',
  'WORKTREE_DRIFT',
  'RUN_TIMEOUT',
  'RUN_STALLED',
] as const

const REAL_ENGINEERING_FAILURE_PREFIXES = [
  'PR_CONFLICT',
  'WORKTREE_DIRTY',
  'SCOPE_VIOLATION',
  'COMMIT_POLICY_VIOLATION',
  'ISOLATION_VIOLATION',
  'REWORK_LIMIT',
  'ATTEMPT_LIMIT',
  'VERIFY_FAILED',
  'REVIEW_REWORK',
  'ACTIVE_WRITER_UNCERTAIN',
] as const

const SECURITY_HEAD_DRIFT_SET = new Set([
  'UNTRUSTED_COMMIT_SOURCE',
  'SCOPE_VIOLATION',
  'PROTECTED_PATH_TOUCHED',
  'EVIL_MERGE',
  'NON_FAST_FORWARD',
  'AUTHORIZATION_CHANGED',
])

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function hasManualPauseEventInTx(c: PoolClient, taskId: string): Promise<boolean> {
  const row = (
    await c.query<{ type: string; payload: unknown }>(
      `SELECT type, payload FROM managed_ticket_event
       WHERE task_id=$1
         AND type IN ('ManagedTicketPaused','ManagedTicketResumed','ManagedTicketDecisionAnswered',
                      'ManagedTicketDecisionOverridden','ManagedTicketDecisionDelegated',
                      'ManagedSupervisorActionExecuted','ManagedSupervisorDeterministicRecovery')
       ORDER BY seq DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row?.type !== 'ManagedTicketPaused') return false
  const payload = objectRecord(row.payload)
  return payload === null || typeof payload.code !== 'string'
}

function startsWithAny(value: string | null, prefixes: readonly string[]): boolean {
  if (value === null) return false
  return prefixes.some((prefix) => value.startsWith(prefix))
}

function emptySummary(): Record<ManagedRecoveryCategory, number> & { safeToAutoApply: number } {
  return {
    receipt_protocol_drift: 0,
    tool_integration_fault: 0,
    real_engineering_conflict: 0,
    owner_only_decision: 0,
    other_blocked: 0,
    safeToAutoApply: 0,
  }
}

async function classifyTaskForRecoveryInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  repoBinding: RepoActionBinding | null,
  gitMergeProofReady: boolean,
  now: string,
): Promise<ManagedRecoveryDiagnosticItem> {
  const stages = await listManagedTicketStagesInTx(c, task.id)
  const rawCheckpoint =
    task.current_stage === 'execute' ? extractExecuteCheckpoint(task, stages) : null
  const activeWriter = objectRecord(
    objectRecord(task.handoff)?.active_writer,
  ) as ActiveWriterProcessInfo | null
  const request: DecisionRequest | null =
    task.pending_decision_id !== null && task.pending_decision_revision !== null
      ? await getDecisionRequest(task.pending_decision_id, task.pending_decision_revision, c)
      : null
  const hasHumanConfirmed =
    request !== null ? await hasHumanConfirmedResolutionInTx(c, request.id) : false
  const hasManualPause =
    isManualPauseError(task.last_error) || (await hasManualPauseEventInTx(c, task.id))

  const ctRow = (
    await c.query<{ id: string }>(
      `SELECT id FROM managed_check_target
       WHERE task_id=$1
       ORDER BY (status = 'READY') DESC, created_at DESC LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const checkTarget: ManagedCheckTargetRecord | null =
    ctRow === undefined ? null : await lockCheckTargetForRecovery(c, ctRow.id)

  const headDriftObj = objectRecord(objectRecord(task.handoff)?.head_drift_rejection)
  const headDriftReason = typeof headDriftObj?.reason === 'string' ? headDriftObj.reason : null

  const baseFields = {
    taskId: task.id,
    repoId: task.repo_id,
    ticketTitle: task.ticket_title,
    status: task.status,
    stage: task.current_stage,
    checkpointDigest: rawCheckpoint?.checkpoint_digest ?? null,
    headCommit: rawCheckpoint?.head_commit ?? null,
    activeDecisionId: request?.id ?? null,
    lastError: task.last_error,
  } as const

  // 1. 人工明确裁决 / 人工暂停 / 硬安全红线 / 业务审批 -> 严格保留等待
  const isOwnerOnlyDecision =
    hasHumanConfirmed ||
    hasManualPause ||
    task.last_error?.startsWith('MUST_STOP') === true ||
    task.last_error?.startsWith('UNAUTHORIZED_ACTION') === true ||
    task.last_error?.startsWith('AUTHORIZATION_UNAVAILABLE') === true ||
    (headDriftReason !== null && SECURITY_HEAD_DRIFT_SET.has(headDriftReason)) ||
    request?.kind === 'approval' ||
    request?.action_category === 'merge_pr.redline' ||
    request?.action_category === 'business_tradeoff' ||
    request?.constraints.includes('authorization_recheck_failed') === true

  if (isOwnerOnlyDecision) {
    return {
      ...baseFields,
      category: 'owner_only_decision',
      recommendedAction: 'keep_waiting_human',
      safeToAutoApply: false,
      reason: hasHumanConfirmed
        ? '操作员已明确裁决（human_confirmed），保留现场不自动覆盖。'
        : hasManualPause
          ? '任务由操作者手动暂停，需人工显式恢复。'
          : '命中业务审批或安全红线边界，仅项目所有者可决定。',
    }
  }

  // 2. 正在写盘的进程未退出或工作树明确存在真实工程冲突
  const writerStatus = await confirmWriterProcessExited(activeWriter)
  if (writerStatus !== 'confirmed_exited') {
    return {
      ...baseFields,
      category: 'real_engineering_conflict',
      recommendedAction: 'manual_engineering_fix',
      safeToAutoApply: false,
      reason:
        writerStatus === 'still_running'
          ? '关联执行写入进程仍在运行，拒绝自动介入。'
          : '无法确认原执行写入进程已退出，保守留待人工核查。',
    }
  }

  // 3. 回执/协议假漂移（优先于错误字符串前缀判定已验证提交成品）
  if (task.current_stage === 'execute' && task.worktree_path.trim() !== '') {
    const wt = await inspectTicketWorktree(task.worktree_path)
    if (wt.ok) {
      const expectedInput = expectedInputCommit(task, stages)
      if (!wt.value.clean) {
        return {
          ...baseFields,
          headCommit: wt.value.head,
          category: 'real_engineering_conflict',
          recommendedAction: 'manual_engineering_fix',
          safeToAutoApply: false,
          reason: 'WORKTREE_DIRTY: 工作区存在未提交改动，属真实工作区脏状态，禁止自动覆盖或跳过。',
        }
      }
      if (
        wt.value.head !== expectedInput &&
        (rawCheckpoint !== null ||
          startsWithAny(task.last_error, RECEIPT_PROTOCOL_ERROR_PREFIXES) ||
          task.last_error?.includes('owner lease expired') === true)
      ) {
        const wfNode = await workflowNodeForTicketInTx(c, task.id)
        const provenance = await verifyWorktreeCommitProvenance({
          task,
          previous: stages,
          workflowNode: wfNode,
          repoBinding,
          expectedInput,
          worktree: wt.value,
          mode: 'autonomous',
          dbClient: c,
          now,
        })
        if (provenance.ok) {
          return {
            ...baseFields,
            checkpointDigest:
              provenance.value.checkpoint?.checkpoint_digest ??
              rawCheckpoint?.checkpoint_digest ??
              null,
            headCommit: wt.value.head,
            category: 'receipt_protocol_drift',
            recommendedAction: 'adopt_verified_checkpoint',
            safeToAutoApply: true,
            reason: `execute 工作树存在已通过来源与作用域校验的提交 ${wt.value.head}（${provenance.value.commits.length} 个提交），可安全采纳并推进至 verify。`,
          }
        }
        return {
          ...baseFields,
          headCommit: wt.value.head,
          category: 'real_engineering_conflict',
          recommendedAction: 'manual_engineering_fix',
          safeToAutoApply: false,
          reason: `worktree 存在未验证提交 ${wt.value.head}（${provenance.reasonCode}）：${provenance.detail}`,
        }
      }
    } else if (rawCheckpoint !== null) {
      return {
        ...baseFields,
        category: 'other_blocked',
        recommendedAction: 'inspect_manually',
        safeToAutoApply: false,
        reason: `worktree 无法检查（${wt.error.detail}），暂不自动恢复。`,
      }
    }
  }

  // 4. 真实工程冲突与预算耗尽（拒绝冒充工具故障恢复）
  if (
    checkTarget?.failure_kind === 'BLOCKED' ||
    checkTarget?.failure_kind === 'CHECK_RED' ||
    startsWithAny(task.last_error, REAL_ENGINEERING_FAILURE_PREFIXES) ||
    request?.action_category === 'ticket.ci.rework-limit'
  ) {
    return {
      ...baseFields,
      category: 'real_engineering_conflict',
      recommendedAction: 'manual_engineering_fix',
      safeToAutoApply: false,
      reason: `存在真实工程冲突、门禁违例或返工预算耗尽（${checkTarget?.failure_kind ?? task.last_error ?? 'unknown'}）。`,
    }
  }

  // 5. 工具/集成/环境瞬态故障（干净工作区超时、harness 不可用、技术请求过期、可重观测检查超时等）
  const isToolFault =
    startsWithAny(task.last_error, TOOL_INTEGRATION_ERROR_PREFIXES) ||
    task.last_error?.includes('owner lease expired') === true ||
    (request?.expires_at !== undefined && Date.parse(request.expires_at) <= Date.parse(now)) ||
    (task.status === 'PR_CHECKS_FAILED' &&
      checkTarget !== null &&
      (checkTarget.failure_kind === 'CHECK_TIMEOUT' ||
        checkTarget.failure_kind === 'CHECK_NOT_TRIGGERED') &&
      (await checkAuthorizationAvailable(c, checkTarget, Number(task.control_generation), now))) ||
    ((request?.action_category === 'ticket.delivery.head-drift-rejected' ||
      request?.action_category === 'ticket.delivery.head-drift-limit') &&
      gitMergeProofReady &&
      headDriftReason !== null &&
      !SECURITY_HEAD_DRIFT_SET.has(headDriftReason))

  if (isToolFault) {
    return {
      ...baseFields,
      category: 'tool_integration_fault',
      recommendedAction: 'requeue_technical_recovery',
      safeToAutoApply: true,
      reason: `识别为工具/集成/环境瞬态阻断（${task.last_error ?? checkTarget?.failure_kind ?? request?.action_category ?? task.status}），工作区干净且授权仍有效，可安全重排恢复。`,
    }
  }

  return {
    ...baseFields,
    category: 'other_blocked',
    recommendedAction: 'inspect_manually',
    safeToAutoApply: false,
    reason: `当前阻断原因未命中自动恢复白名单（status=${task.status}, last_error=${task.last_error ?? 'null'}）。`,
  }
}

async function selectCandidateTasksInTx(
  c: PoolClient,
  options: { readonly repoId?: string; readonly taskIds?: readonly string[] },
): Promise<readonly ManagedTicketTask[]> {
  const validTaskIds =
    options.taskIds === undefined ? null : options.taskIds.filter((id) => UUID_PATTERN.test(id))
  if (validTaskIds !== null && validTaskIds.length === 0) return []
  return (
    await c.query<ManagedTicketTask>(
      `SELECT * FROM managed_ticket_task
       WHERE status IN ('PAUSED', 'WAITING_HUMAN', 'PR_CHECKS_FAILED')
         AND ($1::uuid IS NULL OR repo_id = $1)
         AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
       ORDER BY updated_at ASC, id ASC`,
      [options.repoId ?? null, validTaskIds],
    )
  ).rows
}

/** 只读扫描阻断任务，输出分级诊断与可自动恢复判定（零数据库或工作树写操作）。 */
export async function diagnoseManagedRecovery(
  options: {
    readonly repoId?: string
    readonly taskIds?: readonly string[]
    readonly now?: string
  } = {},
): Promise<Result<ManagedRecoveryDiagnosisReport>> {
  if (options.repoId !== undefined && !UUID_PATTERN.test(options.repoId)) {
    return err(makeError('SCHEMA_VIOLATION', `repoId 不是合法 UUID：${options.repoId}`))
  }
  const now = options.now ?? new Date().toISOString()
  const gitCap = await probeGitMergeProofCapability()
  const items = await asRole('keel_control', async (c) => {
    const tasks = await selectCandidateTasksInTx(c, options)
    const repoCache = new Map<string, RepoActionBinding | null>()
    const out: ManagedRecoveryDiagnosticItem[] = []
    for (const task of tasks) {
      let binding = repoCache.get(task.repo_id)
      if (binding === undefined) {
        binding = await getRepoBinding(task.repo_id, c)
        repoCache.set(task.repo_id, binding)
      }
      out.push(await classifyTaskForRecoveryInTx(c, task, binding, gitCap.ready, now))
    }
    return out
  })
  const summary = emptySummary()
  for (const item of items) {
    summary[item.category] += 1
    if (item.safeToAutoApply) summary.safeToAutoApply += 1
  }
  return ok({
    dryRun: true,
    evaluatedAt: now,
    scannedCount: items.length,
    summary,
    items,
  })
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 受控分级恢复入口：默认 `dryRun: true` 只读诊断；仅当显式传入 `dryRun: false` 时，
 * 按 `maxApply` 上限逐单在事务内二次复核并恢复安全任务。
 */
export async function applyManagedRecovery(
  options: {
    readonly taskIds?: readonly string[]
    readonly repoId?: string
    readonly dryRun?: boolean
    readonly maxApply?: number
    readonly batchDelayMs?: number
    readonly now?: string
  } = {},
): Promise<Result<ManagedRecoveryApplyReport>> {
  const diagnosed = await diagnoseManagedRecovery({
    ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
    ...(options.taskIds === undefined ? {} : { taskIds: options.taskIds }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  if (!diagnosed.ok) return diagnosed

  const dryRun = options.dryRun !== false
  const rawMax = options.maxApply ?? 5
  const maxApply = Number.isFinite(rawMax) ? Math.min(50, Math.max(1, Math.trunc(rawMax))) : 5
  const delayMs =
    typeof options.batchDelayMs === 'number' && Number.isFinite(options.batchDelayMs)
      ? Math.max(0, Math.min(30_000, Math.trunc(options.batchDelayMs)))
      : 0
  const eligible = diagnosed.value.items.filter((item) => item.safeToAutoApply)

  if (dryRun) {
    return ok({
      dryRun: true,
      evaluatedAt: diagnosed.value.evaluatedAt,
      scannedCount: diagnosed.value.scannedCount,
      eligibleCount: eligible.length,
      maxApply,
      appliedCount: 0,
      skippedCount: diagnosed.value.scannedCount,
      diagnosis: diagnosed.value,
      results: diagnosed.value.items.map((item) => ({
        taskId: item.taskId,
        category: item.category,
        action: item.recommendedAction,
        applied: false,
        status: item.status,
        stage: item.stage,
        detail: `dry-run: ${item.reason}`,
      })),
    })
  }

  const now = options.now ?? diagnosed.value.evaluatedAt
  const targets = eligible.slice(0, maxApply)
  const targetSet = new Set(targets.map((item) => item.taskId))
  const results: ManagedRecoveryApplyItemResult[] = []
  let appliedCount = 0

  for (const item of diagnosed.value.items) {
    if (!targetSet.has(item.taskId)) {
      results.push({
        taskId: item.taskId,
        category: item.category,
        action: item.recommendedAction,
        applied: false,
        status: item.status,
        stage: item.stage,
        detail: item.safeToAutoApply ? `超过本次 maxApply=${maxApply} 配额，已跳过` : item.reason,
      })
      continue
    }

    if (appliedCount > 0 && delayMs > 0) {
      await sleepMs(delayMs)
    }

    const txRes = await asRole(
      'keel_control',
      async (c): Promise<ManagedRecoveryApplyItemResult> => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, item.taskId)
        if (!wfLock.ok) {
          return {
            taskId: item.taskId,
            category: item.category,
            action: item.recommendedAction,
            applied: false,
            status: item.status,
            stage: item.stage,
            detail: `工作流锁冲突，已跳过：${wfLock.error.detail}`,
          }
        }
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [item.taskId],
          )
        ).rows[0]
        if (
          locked === undefined ||
          !['PAUSED', 'WAITING_HUMAN', 'PR_CHECKS_FAILED'].includes(locked.status)
        ) {
          return {
            taskId: item.taskId,
            category: item.category,
            action: item.recommendedAction,
            applied: false,
            status: locked?.status ?? item.status,
            stage: locked?.current_stage ?? item.stage,
            detail: '任务状态已并发变化，跳过恢复',
          }
        }
        if (
          isManualPauseError(locked.last_error) ||
          (await hasManualPauseEventInTx(c, locked.id))
        ) {
          return {
            taskId: item.taskId,
            category: 'owner_only_decision',
            action: 'keep_waiting_human',
            applied: false,
            status: locked.status,
            stage: locked.current_stage,
            detail: '复核发现人工暂停标记，拒绝自动恢复',
          }
        }
        const activeWriter = objectRecord(
          objectRecord(locked.handoff)?.active_writer,
        ) as ActiveWriterProcessInfo | null
        if ((await confirmWriterProcessExited(activeWriter)) !== 'confirmed_exited') {
          return {
            taskId: item.taskId,
            category: 'real_engineering_conflict',
            action: 'manual_engineering_fix',
            applied: false,
            status: locked.status,
            stage: locked.current_stage,
            detail: '复核发现关联写入进程状态未确认退出，拒绝自动恢复',
          }
        }
        if (locked.pending_decision_id !== null && locked.pending_decision_revision !== null) {
          if (await hasHumanConfirmedResolutionInTx(c, locked.pending_decision_id)) {
            return {
              taskId: item.taskId,
              category: 'owner_only_decision',
              action: 'keep_waiting_human',
              applied: false,
              status: locked.status,
              stage: locked.current_stage,
              detail: '复核发现操作员已裁决（human_confirmed），拒绝自动覆盖',
            }
          }
          const cancelled = await cancelStaleDecisionRequestForReevalInTx(
            c,
            locked.pending_decision_id,
            locked.pending_decision_revision,
            now,
          )
          if (!cancelled.ok) {
            return {
              taskId: item.taskId,
              category: item.category,
              action: item.recommendedAction,
              applied: false,
              status: locked.status,
              stage: locked.current_stage,
              detail: `取消旧待决请求失败：${cancelled.error.detail}`,
            }
          }
        }

        if (item.recommendedAction === 'adopt_verified_checkpoint') {
          const adopted = await adoptManagedTicketCommitInTx(c, locked, now, { mode: 'autonomous' })
          if (!adopted.ok) {
            throw makeError(adopted.error.kind, adopted.error.detail)
          }
          const trigger = locked.status === 'WAITING_HUMAN' ? 'DecisionAccepted' : 'ResumeTicket'
          assertManagedTicketStatusTransition(locked.status, 'READY', trigger)
          const nextGen = Number(locked.control_generation) + 1
          await c.query(
            `UPDATE managed_ticket_task
           SET status='READY',
               current_stage='verify',
               attempts=GREATEST(attempts, $2),
               pending_decision_id=NULL,
               pending_decision_revision=NULL,
               control_generation=$3,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               handoff=((COALESCE(handoff, '{}'::jsonb)
                 - 'execute_checkpoint' - 'active_writer' - 'infra_backoff' - 'head_drift_rejection')
                 #- '{supervision,human_reeval}'),
               updated_at=$4
           WHERE id=$1`,
            [locked.id, adopted.value.attempt, nextGen, now],
          )
          await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
          await ticketEvent(c, locked.id, 'ManagedBatchRecoveryApplied', {
            category: item.category,
            action: item.recommendedAction,
            adoptedCommit: adopted.value.commit,
            controlGeneration: nextGen,
          })
          return {
            taskId: item.taskId,
            category: item.category,
            action: item.recommendedAction,
            applied: true,
            status: 'READY',
            stage: 'verify',
            detail: `已采纳经验证的 execute 提交 ${adopted.value.commit} 并推进至 verify`,
          }
        }

        if (locked.status === 'PR_CHECKS_FAILED') {
          const ctIdRow = (
            await c.query<{ id: string }>(
              `SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1`,
              [locked.id],
            )
          ).rows[0]
          const target =
            ctIdRow === undefined ? null : await lockCheckTargetForRecovery(c, ctIdRow.id)
          const authOk =
            target !== null &&
            (await checkAuthorizationAvailable(c, target, Number(locked.control_generation), now))
          if (target !== null && target.reobserve_deadline_at === null && authOk) {
            assertManagedTicketStatusTransition(locked.status, 'CHECKING', 'AutoReobserve')
            const currentGen = Number(locked.control_generation)
            await c.query(
              `UPDATE managed_check_target
             SET status='CHECKING', failure_kind=NULL, last_error=NULL,
                 next_attempt_at=$2,
                 reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
                 updated_at=$2
             WHERE id=$1`,
              [target.id, now],
            )
            await c.query(
              `UPDATE managed_ticket_task
             SET status='CHECKING', pending_decision_id=NULL, pending_decision_revision=NULL,
                 lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=((COALESCE(handoff, '{}'::jsonb) - 'infra_backoff' - 'active_writer') #- '{supervision,human_reeval}'),
                 updated_at=$2
             WHERE id=$1`,
              [locked.id, now],
            )
            await ticketEvent(c, locked.id, 'ManagedBatchRecoveryApplied', {
              category: item.category,
              action: item.recommendedAction,
              targetId: target.id,
              toStatus: 'CHECKING',
              controlGeneration: currentGen,
            })
            return {
              taskId: item.taskId,
              category: item.category,
              action: item.recommendedAction,
              applied: true,
              status: 'CHECKING',
              stage: locked.current_stage,
              detail: '已重新激活 checks 观测，状态恢复为 CHECKING',
            }
          }
          assertManagedTicketStatusTransition(locked.status, 'READY', 'AutoRework')
          const nextGen = Number(locked.control_generation) + 1
          await c.query(
            `UPDATE managed_ticket_task
           SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
               handoff=((COALESCE(handoff, '{}'::jsonb) - 'infra_backoff' - 'active_writer') #- '{supervision,human_reeval}'),
               updated_at=$3
           WHERE id=$1`,
            [locked.id, nextGen, now],
          )
          await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
          await ticketEvent(c, locked.id, 'ManagedBatchRecoveryApplied', {
            category: item.category,
            action: item.recommendedAction,
            toStatus: 'READY',
            controlGeneration: nextGen,
          })
          return {
            taskId: item.taskId,
            category: item.category,
            action: item.recommendedAction,
            applied: true,
            status: 'READY',
            stage: locked.current_stage,
            detail: '已重排 PR checks 失败任务为 READY',
          }
        }

        const trigger = locked.status === 'WAITING_HUMAN' ? 'DecisionAccepted' : 'ResumeTicket'
        assertManagedTicketStatusTransition(locked.status, 'READY', trigger)
        const nextGen = Number(locked.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
         SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
             control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
             handoff=((COALESCE(handoff, '{}'::jsonb)
               - 'infra_backoff' - 'active_writer' - 'head_drift_rejection')
               #- '{supervision,human_reeval}'),
             updated_at=$3
         WHERE id=$1`,
          [locked.id, nextGen, now],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        await ticketEvent(c, locked.id, 'ManagedBatchRecoveryApplied', {
          category: item.category,
          action: item.recommendedAction,
          toStatus: 'READY',
          controlGeneration: nextGen,
        })
        return {
          taskId: item.taskId,
          category: item.category,
          action: item.recommendedAction,
          applied: true,
          status: 'READY',
          stage: locked.current_stage,
          detail: '已清理技术阻断并重排为 READY',
        }
      },
    ).catch((cause) => ({
      taskId: item.taskId,
      category: item.category,
      action: item.recommendedAction,
      applied: false,
      status: item.status,
      stage: item.stage,
      detail: `恢复事务回滚：${cause instanceof Error ? cause.message : String(cause)}`,
    }))

    if (txRes.applied) appliedCount += 1
    results.push(txRes)
  }

  return ok({
    dryRun: false,
    evaluatedAt: now,
    scannedCount: diagnosed.value.scannedCount,
    eligibleCount: eligible.length,
    maxApply,
    appliedCount,
    skippedCount: diagnosed.value.scannedCount - appliedCount,
    diagnosis: diagnosed.value,
    results,
  })
}
