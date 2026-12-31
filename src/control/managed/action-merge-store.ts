import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  type ExternalOperationalFact,
  err,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type { PullRequestMergeQueueEnqueueResult } from '../../contracts/git-provider.js'
import type {
  ManagedActionOutboxClaim,
  ManagedActionOutboxRecord,
  ManagedTicketStatus,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { ManagedExecutionPermit } from '../../generated/managed.js'
import {
  MANAGED_MERGE_CONFLICT_SYNC_LIMIT,
  MANAGED_PURE_BASE_SYNC_LIMIT,
} from '../../shared/managed-limits.js'
import type { MergeMethod } from '../../shared/redline-policy.js'
import {
  getActionOutboxMergeSlotBinding,
  hasLiveAuthorityForReconcileInTx,
  isTaskControlledOrRevokedOnReconcileInTx,
  lockBoundWorkflowRowForUpdateInTx,
  matchUncertainAttempt,
  outboxRow,
  staleUncertainSettlementError,
} from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { classifyMergeConflict, releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import { isManagedTicketTerminal } from './state-machine.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import { invalidateNodeEvidence, moveWorkflowNodeAndSyncInTx } from './workflow-store.js'

export interface MergeSettlementInput {
  readonly prNumber: number
  readonly prUrl: string
  readonly mergeSha: string
  readonly mergeMethod: MergeMethod
  readonly branchDeleted: boolean
}

export type MergeBranchSyncOutcome =
  | { readonly status: 'synced'; readonly baseSha: string; readonly headSha: string }
  | {
      readonly status: 'conflict'
      readonly baseSha: string
      readonly conflictFiles: readonly string[]
    }

async function settleMergeTaskInTx(
  c: PoolClient,
  claim: ManagedActionOutboxClaim,
  permitId: string | null,
  input: MergeSettlementInput,
  reconciled: boolean,
  now: string,
): Promise<Result<void>> {
  const task = (
    await c.query<{ status: ManagedTicketStatus; last_error: string | null }>(
      'SELECT status,last_error FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
      [claim.intent.task_id],
    )
  ).rows[0]
  if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  const boundary = await isTaskControlledOrRevokedOnReconcileInTx(
    c,
    claim.intent.task_id,
    task.status,
    task.last_error,
    permitId,
  )
  const mergeGate = {
    pr_number: input.prNumber,
    pr_url: input.prUrl,
    head_sha: claim.intent.head_sha,
    merge_sha: input.mergeSha,
    merge_method: input.mergeMethod,
    branch_deleted: input.branchDeleted,
    merged_at: now,
    review_evidence_digest: claim.intent.review_evidence_digest ?? null,
    check_evidence_digest: claim.intent.check_evidence_digest ?? null,
    ...(reconciled ? { reconciled: true } : {}),
  }
  const liveAuthority =
    boundary.controlled || !reconciled
      ? !boundary.controlled
      : await hasLiveAuthorityForReconcileInTx(c, claim, now)
  const humanControlled = boundary.controlled || !liveAuthority
  if (isManagedTicketTerminal(task.status)) {
    // 任务已由外部现实对账或显式取消进入终态（DONE / FAILED / CANCELLED）：严守 managed_ticket_task_guard
    // 终态行不可变约束，不再 UPDATE managed_ticket_task，仅落审计事件并释放合并队列槽位（#721-32）。
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
      outboxId: claim.outbox.id,
      permitId,
      mergeGate,
      taskStatus: task.status,
      boundary:
        'remote merge reconciled after task already reached terminal status; task row preserved',
    })
  } else if (
    !humanControlled &&
    (task.status === 'MERGING' ||
      task.status === 'WAITING_GATEWAY' ||
      (reconciled && task.status === 'PAUSED'))
  ) {
    assertManagedTicketStatusTransition(
      task.status,
      'MERGED',
      task.status === 'PAUSED' ? 'ReconcileMerged' : 'MergePrSucceeded',
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET status='MERGED',
           handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
           last_error=NULL,
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$1
       WHERE id=$3`,
      [
        now,
        JSON.stringify({
          completion_target: 'merged',
          merge_gate: mergeGate,
        }),
        claim.intent.task_id,
      ],
    )
    if (reconciled) {
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'PR_READY', null, now)
    }
  } else if (humanControlled) {
    const lateRevokedPause = task.status === 'MERGING' || task.status === 'WAITING_GATEWAY'
    const revokedMerge =
      lateRevokedPause ||
      boundary.policyRevoked ||
      boundary.permitStatus === 'REVOKED' ||
      !liveAuthority
    if (lateRevokedPause) {
      assertManagedTicketStatusTransition(
        task.status,
        'PAUSED',
        task.status === 'MERGING' ? 'MergePrBlockedOrUncertain' : 'GatewayBlockedOrFailed',
      )
    }
    const pauseError =
      'LATE_REMOTE_MERGE_AFTER_REVOCATION: 撤权后观察到远端异步合并已完成，仅记录真实合并事实，不执行未签发的后续清理或回写'
    await c.query(
      `UPDATE managed_ticket_task
       SET status=CASE WHEN $4::boolean THEN 'PAUSED' ELSE status END,
           last_error=CASE WHEN $4::boolean THEN $5 ELSE last_error END,
           lease_token=CASE WHEN $4::boolean THEN NULL ELSE lease_token END,
           lease_until=CASE WHEN $4::boolean THEN NULL ELSE lease_until END,
           handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
           updated_at=$1
       WHERE id=$3`,
      [
        now,
        JSON.stringify({
          completion_target: 'merged',
          merge_gate: mergeGate,
          external_action_completed: true,
          external_action_completed_at: now,
          ...(revokedMerge ? { late_merge_after_revocation: true } : {}),
        }),
        claim.intent.task_id,
        lateRevokedPause,
        pauseError,
      ],
    )
    if (lateRevokedPause) {
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'READY', pauseError, now)
    }
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
      outboxId: claim.outbox.id,
      permitId,
      mergeGate,
      taskStatus: lateRevokedPause ? 'PAUSED' : task.status,
      boundary: revokedMerge
        ? 'remote merge completed after authority revocation; task paused without unissued writebacks'
        : 'remote merge completed after human control; task remains controlled',
    })
  } else {
    return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不能写入合并成功结算`))
  }
  await ticketEvent(
    c,
    claim.intent.task_id,
    reconciled ? 'ManagedMergeReconciledSuccess' : 'ManagedMergeSucceeded',
    {
      outboxId: claim.outbox.id,
      permitId,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      headSha: claim.intent.head_sha,
      mergeSha: input.mergeSha,
      mergeMethod: input.mergeMethod,
      branchDeleted: input.branchDeleted,
    },
  )
  const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
  await releaseMergeQueueSlotInTx(c, {
    repoId: claim.intent.repo_id,
    baseBranch: claim.intent.base_branch,
    holderTaskId: claim.intent.task_id,
    ...(slotBinding.leaseToken !== null
      ? { leaseToken: slotBinding.leaseToken }
      : { holderIntentId: claim.intent.id }),
  })
  return ok(undefined)
}

export async function settleMergeActionSuccess(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  input: MergeSettlementInput,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  return asRole('keel_control', async (c) => {
    const result = {
      merge: {
        pr_number: input.prNumber,
        url: input.prUrl,
        head_sha: claim.intent.head_sha,
        merge_sha: input.mergeSha,
        merge_method: input.mergeMethod,
        branch_deleted: input.branchDeleted,
      },
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='SUCCEEDED',remote_kind='pull_request',remote_id=$2,remote_url=$3,
           result=$4::jsonb,lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=$1
       WHERE id=$5 AND status='EXECUTING' AND permit_id=$6 AND fence=$7
       RETURNING *`,
      [
        now,
        String(input.prNumber),
        input.prUrl,
        JSON.stringify(result),
        claim.outbox.id,
        permit.id,
        permit.fencing_token,
      ],
    )
    if (updated.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝写入 merge 成功结果'))
    }
    await c.query(
      `UPDATE managed_execution_permit SET status='CONSUMED' WHERE id=$1 AND status='VALID'`,
      [permit.id],
    )
    const settled = await settleMergeTaskInTx(c, claim, permit.id, input, false, now)
    if (!settled.ok) return settled
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function markReconciledMergeSuccess(
  claim: ManagedActionOutboxClaim,
  input: MergeSettlementInput,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const attempt = matchUncertainAttempt(claim, 5)
  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const result = {
      merge: {
        pr_number: input.prNumber,
        url: input.prUrl,
        head_sha: claim.intent.head_sha,
        merge_sha: input.mergeSha,
        merge_method: input.mergeMethod,
        branch_deleted: input.branchDeleted,
      },
      reconciled: true,
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='SUCCEEDED',remote_kind='pull_request',remote_id=$2,remote_url=$3,
           result=$4::jsonb,lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=$1
       WHERE ${attempt.predicate}
       RETURNING *`,
      [now, String(input.prNumber), input.prUrl, JSON.stringify(result), ...attempt.values],
    )
    if (updated.rows[0] === undefined) {
      return err(staleUncertainSettlementError('合并成功回查选择的尝试已变化，需重新观察当前尝试'))
    }
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='CONSUMED'
         WHERE id=$1 AND status IN ('VALID','EXPIRED')`,
        [claim.outbox.permit_id],
      )
    }
    const settled = await settleMergeTaskInTx(c, claim, claim.outbox.permit_id, input, true, now)
    if (!settled.ok) return settled
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function resetTaskForMergeBranchSync(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit | null,
  sync: MergeBranchSyncOutcome,
  now: string,
): Promise<Result<{ readonly status: 'READY' | 'PAUSED'; readonly syncCount: number }>> {
  return asRole('keel_control', async (c) => {
    const outboxClause =
      permit === null
        ? 'id=$4 AND status IN ($5,$6)'
        : 'id=$4 AND status=$5 AND permit_id=$6 AND fence=$7'
    const outboxParams =
      permit === null
        ? [now, 'FAILED', 'PR 分支落后于基线，转入同步重验', claim.outbox.id, 'LEASED', 'EXECUTING']
        : [
            now,
            'FAILED',
            'PR 分支落后于基线，转入同步重验',
            claim.outbox.id,
            'EXECUTING',
            permit.id,
            permit.fencing_token,
          ]
    const updatedOutbox = await c.query(
      `UPDATE managed_action_outbox
       SET status=$2,last_error=$3,lease_token=NULL,lease_until=NULL,updated_at=$1
       WHERE ${outboxClause}`,
      outboxParams,
    )
    if (updatedOutbox.rowCount !== 1) {
      return err(makeError('CONFLICT', 'action outbox 状态已变化，不能执行分支同步退回'))
    }
    if (permit !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
        [permit.id],
      )
    }
    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    await releaseMergeQueueSlotInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      ...(slotBinding.leaseToken !== null
        ? { leaseToken: slotBinding.leaseToken }
        : { holderIntentId: claim.intent.id }),
    })
    const taskRow = (
      await c.query<{
        status: string
        baseline_commit: string
        handoff: unknown
        autonomy_preset: string
      }>(
        `SELECT t.status, t.baseline_commit, t.handoff, r.autonomy_preset
         FROM managed_ticket_task t
         JOIN repo r ON r.id = t.repo_id
         WHERE t.id=$1
         FOR UPDATE OF t`,
        [claim.intent.task_id],
      )
    ).rows[0]
    if (taskRow === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    const highAutonomy = resolveAutonomyRuntimeCapabilities(
      taskRow.autonomy_preset,
    ).autoReworkAndRootRecovery
    const handoffObj =
      typeof taskRow.handoff === 'object' &&
      taskRow.handoff !== null &&
      !Array.isArray(taskRow.handoff)
        ? (taskRow.handoff as Record<string, unknown>)
        : {}
    const prevSync =
      typeof handoffObj.merge_sync === 'object' &&
      handoffObj.merge_sync !== null &&
      !Array.isArray(handoffObj.merge_sync)
        ? (handoffObj.merge_sync as Record<string, unknown>)
        : null
    const prevCount = typeof prevSync?.count === 'number' ? prevSync.count : 0
    const nextCount = prevCount + 1
    const prevPureBaseCount =
      typeof prevSync?.pure_base_sync_count === 'number'
        ? prevSync.pure_base_sync_count
        : prevSync?.conflict === false && typeof prevSync?.count === 'number'
          ? prevSync.count
          : 0
    const prevConflictCount =
      typeof prevSync?.conflict_sync_count === 'number'
        ? prevSync.conflict_sync_count
        : prevSync?.conflict === true && typeof prevSync?.count === 'number'
          ? prevSync.count
          : 0
    const rawSeenBaseShas = Array.isArray(prevSync?.seen_base_shas)
      ? prevSync.seen_base_shas.filter(
          (item): item is string => typeof item === 'string' && /^[a-f0-9]{40}$/.test(item),
        )
      : typeof prevSync?.base_sha === 'string' &&
          /^[a-f0-9]{40}$/.test(prevSync.base_sha) &&
          prevSync?.conflict !== true
        ? [prevSync.base_sha]
        : []
    const rawSeenConflictBaseShas = Array.isArray(prevSync?.seen_conflict_base_shas)
      ? prevSync.seen_conflict_base_shas.filter(
          (item): item is string => typeof item === 'string' && /^[a-f0-9]{40}$/.test(item),
        )
      : typeof prevSync?.base_sha === 'string' &&
          /^[a-f0-9]{40}$/.test(prevSync.base_sha) &&
          prevSync?.conflict === true
        ? [prevSync.base_sha]
        : []
    const oscillatingOnSameBase =
      (sync.status === 'synced' && rawSeenBaseShas.includes(sync.baseSha)) ||
      (sync.status === 'conflict' && highAutonomy && rawSeenConflictBaseShas.includes(sync.baseSha))
    const seenBaseShas =
      sync.status === 'synced'
        ? rawSeenBaseShas.includes(sync.baseSha)
          ? rawSeenBaseShas
          : [...rawSeenBaseShas, sync.baseSha].slice(-16)
        : rawSeenBaseShas
    const seenConflictBaseShas =
      sync.status === 'conflict'
        ? rawSeenConflictBaseShas.includes(sync.baseSha)
          ? rawSeenConflictBaseShas
          : [...rawSeenConflictBaseShas, sync.baseSha].slice(-16)
        : rawSeenConflictBaseShas
    const nextPureBaseCount = sync.status === 'synced' ? prevPureBaseCount + 1 : prevPureBaseCount
    const nextConflictCount = sync.status === 'conflict' ? prevConflictCount + 1 : prevConflictCount
    const conflictClassification = classifyMergeConflict({
      mergeStatus: sync.status,
      conflictFiles: sync.status === 'conflict' ? sync.conflictFiles : [],
    })
    const execRow = (
      await c.query<{ output_commit: string | null }>(
        `SELECT output_commit FROM managed_ticket_stage
         WHERE task_id=$1 AND stage='execute' AND status IN ('SUCCEEDED','REUSED')
         ORDER BY attempt DESC LIMIT 1`,
        [claim.intent.task_id],
      )
    ).rows[0]
    const executeCommitSha =
      typeof execRow?.output_commit === 'string' && /^[a-f0-9]{40}$/.test(execRow.output_commit)
        ? execRow.output_commit
        : typeof prevSync?.execute_commit_sha === 'string' &&
            /^[a-f0-9]{40}$/.test(prevSync.execute_commit_sha)
          ? prevSync.execute_commit_sha
          : claim.intent.head_sha

    if (oscillatingOnSameBase) {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='MERGE_SYNC_OSCILLATION: PR 分支在同一基线 SHA 上重复触发同步，阻止无进展循环',
             lease_token=NULL,lease_until=NULL,updated_at=$1
         WHERE id=$2`,
        [now, claim.intent.task_id],
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeSyncOscillationBlocked', {
        outboxId: claim.outbox.id,
        baseSha: sync.baseSha,
        seenBaseShas,
        seenConflictBaseShas,
        conflict: sync.status === 'conflict',
      })
      return ok({ status: 'PAUSED', syncCount: prevCount })
    }

    if (highAutonomy) {
      const budgetCheck = await checkHighAutonomyRootBudgetInTx(c, {
        taskId: claim.intent.task_id,
        repoId: claim.intent.repo_id,
        now,
        requireActiveDelegation: true,
      })
      if (!budgetCheck.allowed) {
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED',
               last_error=$3,
               lease_token=NULL,lease_until=NULL,updated_at=$1
           WHERE id=$2`,
          [now, claim.intent.task_id, budgetCheck.detail],
        )
        await ticketEvent(c, claim.intent.task_id, 'ManagedTicketPaused', {
          code: budgetCheck.code,
          reason: budgetCheck.detail,
          outboxId: claim.outbox.id,
          baseSha: sync.baseSha,
        })
        return ok({ status: 'PAUSED', syncCount: prevCount })
      }
    }

    const workflowNode = (
      await c.query<{ id: string; workflow_id: string }>(
        `SELECT id, workflow_id
         FROM managed_workflow_node
         WHERE ticket_task_id=$1
         ORDER BY graph_version DESC
         LIMIT 1`,
        [claim.intent.task_id],
      )
    ).rows[0]

    const budgetExceeded =
      !highAutonomy &&
      (sync.status === 'synced'
        ? nextPureBaseCount > MANAGED_PURE_BASE_SYNC_LIMIT
        : nextConflictCount > MANAGED_MERGE_CONFLICT_SYNC_LIMIT)
    if (budgetExceeded) {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='MERGE_SYNC_LIMIT: PR 分支多次落后或冲突，超出自动同步上限，请人工介入',
             lease_token=NULL,lease_until=NULL,updated_at=$1
         WHERE id=$2`,
        [now, claim.intent.task_id],
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeSyncLimitExceeded', {
        outboxId: claim.outbox.id,
        syncCount: nextCount,
        pureBaseSyncCount: nextPureBaseCount,
        conflictSyncCount: nextConflictCount,
        conflictClassification,
        baseSha: sync.baseSha,
        status: sync.status,
      })
      return ok({ status: 'PAUSED', syncCount: nextCount })
    }

    if (workflowNode !== undefined) {
      await invalidateNodeEvidence(
        c,
        workflowNode.workflow_id,
        workflowNode.id,
        sync.status === 'synced'
          ? 'branch synced with base before merge_pr'
          : 'branch sync hit merge conflict before merge_pr',
        sync.status === 'synced'
          ? ['verify', 'review', 'land']
          : ['execute', 'verify', 'review', 'land'],
      )
      await c.query(
        `UPDATE managed_workflow_node
         SET status='READY',last_error=NULL,updated_at=$2
         WHERE id=$1 AND status IN ('PR_READY','FAILED')`,
        [workflowNode.id, now],
      )
    }

    if (sync.status === 'synced') {
      assertManagedTicketStatusTransition(
        taskRow.status as ManagedTicketStatus,
        'READY',
        taskRow.status === 'MERGING' ? 'BranchSyncOrDriftReverify' : undefined,
        { allowSameNonTerminal: true },
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             current_stage='verify',
             max_attempts=CASE WHEN $4::boolean THEN GREATEST(max_attempts, attempts + 3) ELSE max_attempts + 1 END,
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            merge_sync: {
              count: nextCount,
              pure_base_sync_count: nextPureBaseCount,
              conflict_sync_count: nextConflictCount,
              conflict_classification: conflictClassification,
              base_sha: sync.baseSha,
              seen_base_shas: seenBaseShas,
              seen_conflict_base_shas: seenConflictBaseShas,
              execute_commit_sha: executeCommitSha,
              synced_head_sha: sync.headSha,
              previous_head_sha: claim.intent.head_sha,
              conflict: false,
              synced_at: now,
            },
          }),
          claim.intent.task_id,
          highAutonomy,
        ],
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeBranchSynced', {
        outboxId: claim.outbox.id,
        syncCount: nextCount,
        pureBaseSyncCount: nextPureBaseCount,
        conflictSyncCount: nextConflictCount,
        conflictClassification,
        baseSha: sync.baseSha,
        previousHeadSha: claim.intent.head_sha,
        syncedHeadSha: sync.headSha,
      })
    } else {
      assertManagedTicketStatusTransition(
        taskRow.status as ManagedTicketStatus,
        'READY',
        taskRow.status === 'MERGING' ? 'BranchSyncOrDriftReverify' : undefined,
        { allowSameNonTerminal: true },
      )
      const effectiveConflictLimit = highAutonomy
        ? Math.max(MANAGED_MERGE_CONFLICT_SYNC_LIMIT, nextConflictCount)
        : MANAGED_MERGE_CONFLICT_SYNC_LIMIT
      const conflictPatch = buildReworkHandoffPatch(
        {
          kind: 'merge_sync_conflict',
          base_sha: sync.baseSha,
          head_sha: claim.intent.head_sha,
          round: nextConflictCount,
          limit: effectiveConflictLimit,
          feedback_facts: {
            base_branch: claim.intent.base_branch,
            conflict_files: [...sync.conflictFiles],
          },
          requested_at: now,
        },
        {
          merge_sync: {
            count: nextCount,
            pure_base_sync_count: nextPureBaseCount,
            conflict_sync_count: nextConflictCount,
            conflict_classification: conflictClassification,
            base_sha: sync.baseSha,
            seen_base_shas: seenBaseShas,
            seen_conflict_base_shas: seenConflictBaseShas,
            execute_commit_sha: executeCommitSha,
            previous_head_sha: claim.intent.head_sha,
            conflict: true,
            synced_at: now,
          },
          merge_sync_conflict: {
            count: nextConflictCount,
            base_branch: claim.intent.base_branch,
            base_sha: sync.baseSha,
            head_sha: claim.intent.head_sha,
            conflict_files: [...sync.conflictFiles],
            detected_at: now,
          },
        },
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             current_stage='execute',
             max_attempts=CASE WHEN $4::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             updated_at=$1
         WHERE id=$3`,
        [now, JSON.stringify(conflictPatch), claim.intent.task_id, highAutonomy],
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeBranchSyncConflict', {
        outboxId: claim.outbox.id,
        syncCount: nextCount,
        pureBaseSyncCount: nextPureBaseCount,
        conflictSyncCount: nextConflictCount,
        conflictClassification,
        baseSha: sync.baseSha,
        headSha: claim.intent.head_sha,
        conflictFiles: [...sync.conflictFiles],
      })
    }
    return ok({ status: 'READY', syncCount: nextCount })
  })
}

/**
 * 原生 GitHub Merge Queue 入队受理（异步生命周期起点，绝不视作已合并）：
 * 1) outbox 从 EXECUTING 转为 UNCERTAIN 并预约低频对账；
 * 2) 释放本地 `(repo_id, base_branch)` 串行槽位，避免在漫长 MQ CI 期间阻塞兄弟 PR；
 * 3) 任务保持 MERGING 并清掉 worker lease，等待 GitHub 真实 merge 或出队反馈。
 */
export async function recordNativeMergeQueueEnqueued(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  queue: PullRequestMergeQueueEnqueueResult,
  nextAttemptAt: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const queuePatch = {
    queue_observation: {
      state: 'queued',
      entry_id: queue.entryId,
      entry_state: queue.entryState,
      position: queue.position,
      head_sha: queue.headSha,
      base_branch: queue.baseBranch,
      observed_at: now,
    },
  }
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='UNCERTAIN',
           last_error=$2,
           lease_token=NULL,
           lease_until=NULL,
           next_attempt_at=$3::timestamptz,
           result=COALESCE(result, '{}'::jsonb) || $4::jsonb,
           updated_at=$1::timestamptz
       WHERE id=$5 AND status='EXECUTING' AND permit_id=$6 AND fence=$7
       RETURNING *`,
      [
        now,
        `PR #${claim.intent.pr_number ?? '?'} 已进入 GitHub Native Merge Queue（${queue.entryState}），等待队列检查与真实合并`,
        nextAttemptAt,
        JSON.stringify(queuePatch),
        claim.outbox.id,
        permit.id,
        permit.fencing_token,
      ],
    )
    if (updated.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，无法记录原生合并队列入队'))
    }
    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    await releaseMergeQueueSlotInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      ...(slotBinding.leaseToken !== null
        ? { leaseToken: slotBinding.leaseToken }
        : { holderIntentId: claim.intent.id }),
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$1::timestamptz
       WHERE id=$3`,
      [
        now,
        JSON.stringify({
          merge_queue: {
            state: 'queued',
            entry_id: queue.entryId,
            entry_state: queue.entryState,
            position: queue.position,
            head_sha: queue.headSha,
            base_branch: queue.baseBranch,
            queued_at: now,
          },
        }),
        claim.intent.task_id,
      ],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedMergeQueueEnqueued', {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      prNumber: claim.intent.pr_number ?? null,
      headSha: queue.headSha,
      baseBranch: queue.baseBranch,
      entryId: queue.entryId,
      entryState: queue.entryState,
      position: queue.position,
      enqueueState: queue.state,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export type NativeMergeQueueEvictionAction =
  | {
      readonly kind: 'requeue_pr_ready'
      readonly reason: string
      readonly baseSha: string | null
      readonly backoffSeconds?: number
    }
  | {
      readonly kind: 'pause_requeue_limit'
      readonly reason: string
      readonly baseSha: string | null
    }
  | {
      readonly kind: 'merge_conflict'
      readonly reason: string
      readonly baseSha: string | null
    }
  | {
      readonly kind: 'checks_failed'
      readonly reason: string
      readonly triggerMissing: boolean
      readonly failedChecks: readonly {
        readonly name: string
        readonly source: 'check_run' | 'commit_status' | 'none'
        readonly conclusion: string
        readonly detailsUrl: string | null
        readonly summary?: string
      }[]
    }

/**
 * 原生合并队列移出处理：
 * - `requeue_pr_ready`：组内前序单失败、超时或队列清空等无过错移出；带退避回 PR_READY 重入下一轮合并队列；
 * - `pause_requeue_limit`：24h 内无过错自动重入达上限，暂停交由操作员/天问等待或显式重入，防紧密死循环；
 * - `merge_conflict`：合并冲突移出；标记 `PR_CONFLICT`（不标 `CHECK_RED`、不烧 `CI_REWORK_LIMIT`），转入解冲突返工；
 * - `checks_failed`：merge_group 检查失败（含 `FAILED_CHECKS`）或经本地确认缺失 `merge_group` 触发器；标 `CHECK_RED`/`CHECK_NOT_TRIGGERED`。
 */
export async function handleNativeMergeQueueEviction(
  claim: ManagedActionOutboxClaim,
  action: NativeMergeQueueEvictionAction,
  now: string,
  executing?: {
    readonly permit: ManagedExecutionPermit
    readonly operationalFact?: ExternalOperationalFact
  },
): Promise<Result<ManagedActionOutboxRecord>> {
  const attempt = executing === undefined ? matchUncertainAttempt(claim, 3) : null
  const factPatch =
    executing?.operationalFact === undefined
      ? null
      : JSON.stringify({ operational_fact: executing.operationalFact })
  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const taskRow = (
      await c.query<{
        status: ManagedTicketStatus
        last_error: string | null
        handoff: unknown
        control_generation: string | number
      }>(
        'SELECT status,last_error,handoff,control_generation FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    if (taskRow === undefined) {
      return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    }
    const boundary = await isTaskControlledOrRevokedOnReconcileInTx(
      c,
      claim.intent.task_id,
      taskRow.status,
      taskRow.last_error,
      executing?.permit.id ?? claim.outbox.permit_id,
    )
    const liveAuthority = !boundary.controlled
      ? await hasLiveAuthorityForReconcileInTx(c, claim, now)
      : false

    const updatedOutbox =
      executing !== undefined
        ? await c.query<Record<string, unknown>>(
            `UPDATE managed_action_outbox
             SET status='FAILED',
                 last_error=$2,
                 lease_token=NULL,
                 lease_until=NULL,
                 result=CASE WHEN $6::jsonb IS NULL THEN result ELSE COALESCE(result, '{}'::jsonb) || $6::jsonb END,
                 updated_at=$1
             WHERE id=$3 AND status='EXECUTING' AND permit_id=$4 AND fence=$5
             RETURNING *`,
            [
              now,
              action.reason,
              claim.outbox.id,
              executing.permit.id,
              executing.permit.fencing_token,
              factPatch,
            ],
          )
        : await c.query<Record<string, unknown>>(
            `UPDATE managed_action_outbox
             SET status='FAILED',
                 last_error=$2,
                 lease_token=NULL,
                 lease_until=NULL,
                 updated_at=$1
             WHERE ${attempt!.predicate}
             RETURNING *`,
            [now, action.reason, ...attempt!.values],
          )
    if (updatedOutbox.rows[0] === undefined) {
      return err(
        executing !== undefined
          ? makeError('CONFLICT', 'action outbox fence 不匹配，拒绝写入入队拒绝分流结果')
          : staleUncertainSettlementError('出队对账选择的尝试已变化，需重新观察当前尝试'),
      )
    }
    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    await releaseMergeQueueSlotInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      ...(slotBinding.leaseToken !== null
        ? { leaseToken: slotBinding.leaseToken }
        : { holderIntentId: claim.intent.id }),
    })

    const effectivePermitId = executing?.permit.id ?? claim.outbox.permit_id
    if (isManagedTicketTerminal(taskRow.status)) {
      if (effectivePermitId !== null) {
        await c.query(
          `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
          [effectivePermitId],
        )
      }
      await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledFailure', {
        outboxId: claim.outbox.id,
        error: action.reason,
        terminalTaskPreserved: true,
      })
      return ok(outboxRow(updatedOutbox.rows[0]))
    }

    if (boundary.controlled || !liveAuthority) {
      if (claim.outbox.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
          [claim.outbox.permit_id],
        )
      }
      if (taskRow.status === 'MERGING') {
        assertManagedTicketStatusTransition(taskRow.status, 'PAUSED', 'MergePrBlockedOrUncertain')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED',last_error=$2,lease_token=NULL,lease_until=NULL,updated_at=$1
           WHERE id=$3`,
          [now, `ACTION_UNCERTAIN: ${action.reason}`, claim.intent.task_id],
        )
        await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'READY', action.reason, now)
      }
      await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledFailure', {
        outboxId: claim.outbox.id,
        error: action.reason,
        controlledBoundary: true,
      })
      return ok(outboxRow(updatedOutbox.rows[0]))
    }

    if (action.kind === 'pause_requeue_limit') {
      if (claim.outbox.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
          [claim.outbox.permit_id],
        )
      }
      if (taskRow.status === 'MERGING') {
        assertManagedTicketStatusTransition(taskRow.status, 'PAUSED', 'MergePrBlockedOrUncertain')
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error=$2,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$1
         WHERE id=$3`,
        [now, `MERGE_QUEUE_REQUEUE_LIMIT: ${action.reason}`.slice(0, 2000), claim.intent.task_id],
      )
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'READY', action.reason, now)
      await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledFailure', {
        outboxId: claim.outbox.id,
        error: action.reason,
        requeueLimitReached: true,
      })
      return ok(outboxRow(updatedOutbox.rows[0]))
    }

    if (action.kind === 'requeue_pr_ready') {
      if (claim.outbox.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
          [claim.outbox.permit_id],
        )
      }
      if (taskRow.status === 'MERGING') {
        assertManagedTicketStatusTransition(taskRow.status, 'PR_READY', 'MergeQueueEvictedRequeue')
      } else if (taskRow.status === 'PAUSED') {
        assertManagedTicketStatusTransition(taskRow.status, 'PR_READY', 'ReconcilePrReady')
      } else if (taskRow.status !== 'PR_READY') {
        return err(
          makeError('CONFLICT', `ticket task 当前是 ${taskRow.status}，无法按出队重入 PR_READY`),
        )
      }
      const handoffRec =
        typeof taskRow.handoff === 'object' && taskRow.handoff !== null
          ? (taskRow.handoff as Record<string, unknown>)
          : {}
      const prevEviction =
        typeof handoffRec.merge_queue_eviction === 'object' &&
        handoffRec.merge_queue_eviction !== null
          ? (handoffRec.merge_queue_eviction as Record<string, unknown>)
          : null
      const nowMs = Date.parse(now)
      const windowMs = 24 * 3600_000
      const prevTimestamps = Array.isArray(prevEviction?.recent_evicted_at)
        ? prevEviction.recent_evicted_at.filter(
            (t): t is string =>
              typeof t === 'string' &&
              Number.isFinite(Date.parse(t)) &&
              nowMs - Date.parse(t) <= windowMs,
          )
        : []
      const recentEvictedAt = [...prevTimestamps, now]
      const samePair =
        prevEviction?.head_sha === claim.intent.head_sha &&
        (prevEviction?.base_sha ?? null) === (action.baseSha ?? null)
      const evictionCount =
        samePair && typeof prevEviction?.count === 'number' ? prevEviction.count + 1 : 1
      const backoffMs = (action.backoffSeconds ?? 0) * 1000
      const nextRequeueAt = backoffMs > 0 ? new Date(nowMs + backoffMs).toISOString() : null
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             last_error=NULL,
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            merge_queue_eviction: {
              count: evictionCount,
              head_sha: claim.intent.head_sha,
              base_sha: action.baseSha ?? null,
              reason: action.reason,
              last_evicted_at: now,
              recent_evicted_at: recentEvictedAt,
              ...(nextRequeueAt === null ? {} : { next_requeue_at: nextRequeueAt }),
            },
          }),
          claim.intent.task_id,
        ],
      )
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'PR_READY', null, now)
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeQueueEvictedRequeued', {
        outboxId: claim.outbox.id,
        headSha: claim.intent.head_sha,
        baseSha: action.baseSha,
        evictionCount,
        recentEvictionCount: recentEvictedAt.length,
        ...(nextRequeueAt === null ? {} : { nextRequeueAt }),
        reason: action.reason,
      })
      return ok(outboxRow(updatedOutbox.rows[0]))
    }

    const isConflictAction = action.kind === 'merge_conflict'
    const permitIdForCheck = executing?.permit.id ?? claim.outbox.permit_id
    if (permitIdForCheck !== null) {
      const permitRow = (
        await c.query<{
          id: string
          expected_sha: string
          diff_digest: string
          authorization_id: string
          authorization_version: number
          required_checks: unknown
        }>(
          `SELECT id, expected_sha, diff_digest, authorization_id, authorization_version, required_checks
           FROM managed_execution_permit WHERE id=$1`,
          [permitIdForCheck],
        )
      ).rows[0]
      const latestPrTarget = (
        await c.query<{ pr_number: number; pr_url: string }>(
          `SELECT pr_number, pr_url FROM managed_check_target
           WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
          [claim.intent.task_id],
        )
      ).rows[0]
      const prNumber = claim.intent.pr_number ?? latestPrTarget?.pr_number
      const prUrl = claim.outbox.remote_url ?? latestPrTarget?.pr_url ?? claim.intent.remote_url
      if (permitRow !== undefined && prNumber !== undefined && prUrl.trim() !== '') {
        const existingTarget = (
          await c.query<{ id: string; status: string }>(
            `SELECT id, status FROM managed_check_target WHERE action_intent_id=$1 OR permit_id=$2 LIMIT 1`,
            [claim.intent.id, permitRow.id],
          )
        ).rows[0]
        let checkTargetId = existingTarget?.id
        if (existingTarget === undefined) {
          checkTargetId = randomUUID()
          const deadlineAt = new Date(Date.parse(now) + 1000).toISOString()
          await c.query(
            `INSERT INTO managed_check_target(
               id,action_intent_id,permit_id,task_id,project_id,repo_id,remote_url,
               base_branch,head_branch,head_sha,base_sha,integration_tree_sha,
               diff_digest,authorization_id,authorization_version,
               pr_number,pr_url,required_checks,status,next_attempt_at,deadline_at,created_at,updated_at
             ) VALUES(
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,
               'PENDING',$19::timestamptz,$20::timestamptz,$19::timestamptz,$19::timestamptz
             )`,
            [
              checkTargetId,
              claim.intent.id,
              permitRow.id,
              claim.intent.task_id,
              claim.intent.project_id,
              claim.intent.repo_id,
              claim.intent.remote_url,
              claim.intent.base_branch,
              claim.intent.head_branch,
              permitRow.expected_sha,
              claim.intent.base_sha ?? null,
              claim.intent.integration_tree_sha ?? null,
              permitRow.diff_digest,
              permitRow.authorization_id,
              permitRow.authorization_version,
              prNumber,
              prUrl,
              JSON.stringify(permitRow.required_checks ?? []),
              now,
              deadlineAt,
            ],
          )
        }
        if (
          checkTargetId !== undefined &&
          (existingTarget === undefined || existingTarget.status !== 'READY')
        ) {
          await c.query(
            `UPDATE managed_check_target
             SET status='FAILED',
                 failure_kind=$2,
                 last_error=$3,
                 last_observed_at=$1::timestamptz,
                 updated_at=$1::timestamptz
             WHERE id=$4`,
            [
              now,
              isConflictAction
                ? 'PR_CONFLICT'
                : action.triggerMissing
                  ? 'CHECK_NOT_TRIGGERED'
                  : 'CHECK_RED',
              action.reason,
              checkTargetId,
            ],
          )
        }
      }
      // 单次 merge_pr 许可已因入队/检查判定消耗，将剩余 VALID 标为 CONSUMED 以保持 checkAuthorizationAvailable 契约一致
      await c.query(
        `UPDATE managed_execution_permit SET status='CONSUMED' WHERE id=$1 AND status='VALID'`,
        [permitIdForCheck],
      )
    }

    if (taskRow.status === 'MERGING') {
      assertManagedTicketStatusTransition(
        taskRow.status,
        'PR_CHECKS_FAILED',
        'MergeQueueChecksFailed',
      )
    } else if (taskRow.status !== 'PR_CHECKS_FAILED') {
      return err(
        makeError('CONFLICT', `ticket task 当前是 ${taskRow.status}，无法转入 PR_CHECKS_FAILED`),
      )
    }
    const failPrefix = isConflictAction
      ? 'PR_CONFLICT:'
      : action.triggerMissing
        ? 'CHECK_NOT_TRIGGERED:'
        : 'CHECK_FAILED:'
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PR_CHECKS_FAILED',
           last_error=$2,
           handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb,
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$1
       WHERE id=$4`,
      [
        now,
        `${failPrefix} ${action.reason}`.slice(0, 2000),
        JSON.stringify({
          check_gate: isConflictAction
            ? {
                pr_number: claim.intent.pr_number ?? null,
                head_sha: claim.intent.head_sha,
                merge_queue_evicted: true,
                conflict: true,
                base_sha: action.baseSha,
                updated_at: now,
              }
            : {
                pr_number: claim.intent.pr_number ?? null,
                head_sha: claim.intent.head_sha,
                merge_queue_evicted: true,
                trigger_missing: action.triggerMissing,
                failed_checks: action.failedChecks,
                updated_at: now,
              },
        }),
        claim.intent.task_id,
      ],
    )
    await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'READY', action.reason, now)
    await ticketEvent(c, claim.intent.task_id, 'ManagedMergeQueueChecksFailed', {
      outboxId: claim.outbox.id,
      ...(isConflictAction
        ? { conflict: true, baseSha: action.baseSha }
        : {
            triggerMissing: action.triggerMissing,
            failedChecks: action.failedChecks,
          }),
      reason: action.reason,
    })
    return ok(outboxRow(updatedOutbox.rows[0]))
  })
}

/**
 * 同步 REST PUT merge 被远端拒绝且错误明确要求使用 GitHub Merge Queue 时，
 * 将旧 legacy_direct 尝试安全失败并适配任务能力为 native_merge_queue，回到 PR_READY 立即由新意图入队原生队列。
 */
export async function switchDirectMergeToNativeQueue(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  reason: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const taskRow = (
      await c.query<{ status: ManagedTicketStatus }>(
        'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    if (taskRow === undefined) {
      return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    }
    const updatedOutbox = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='FAILED',
           last_error=$2,
           result=COALESCE(result,'{}'::jsonb) || jsonb_build_object('remoteEffectUnknown', false, 'reason', 'switched_to_native_merge_queue'),
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$1
       WHERE id=$3 AND status='EXECUTING' AND permit_id=$4 AND fence=$5
       RETURNING *`,
      [now, reason, claim.outbox.id, permit.id, permit.fencing_token],
    )
    if (updatedOutbox.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，无法切换至原生合并队列'))
    }
    await c.query(
      `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
      [permit.id],
    )
    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    await releaseMergeQueueSlotInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      ...(slotBinding.leaseToken !== null
        ? { leaseToken: slotBinding.leaseToken }
        : { holderIntentId: claim.intent.id }),
    })
    if (taskRow.status === 'MERGING') {
      assertManagedTicketStatusTransition(taskRow.status, 'PR_READY', 'MergeQueueEvictedRequeue')
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             last_error=NULL,
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            integration_assurance: {
              mode: 'native_merge_queue',
              atomic_base_binding: true,
              native_merge_queue_enabled: true,
              strict_required_status_checks: true,
              residual_risk: null,
              reason,
              probed_at: now,
            },
          }),
          claim.intent.task_id,
        ],
      )
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'PR_READY', null, now)
    }
    await ticketEvent(c, claim.intent.task_id, 'ManagedMergeQueueCapabilityAdapted', {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      reason,
    })
    return ok(outboxRow(updatedOutbox.rows[0]))
  })
}
