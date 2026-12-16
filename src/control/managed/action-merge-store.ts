import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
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
  isTaskControlledOrRevokedOnReconcileInTx,
  lockBoundWorkflowRowForUpdateInTx,
  matchUncertainAttempt,
  outboxRow,
  staleUncertainSettlementError,
} from './action-store.js'
import { classifyMergeConflict, releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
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
  const humanControlled = boundary.controlled
  if (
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
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
           updated_at=$1
       WHERE id=$3`,
      [
        now,
        JSON.stringify({
          completion_target: 'merged',
          merge_gate: mergeGate,
          external_action_completed: true,
          external_action_completed_at: now,
        }),
        claim.intent.task_id,
      ],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
      outboxId: claim.outbox.id,
      permitId,
      mergeGate,
      taskStatus: task.status,
      boundary: 'remote merge completed after human control; task remains controlled',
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
    const highAutonomy = taskRow.autonomy_preset === 'high_autonomy'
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
