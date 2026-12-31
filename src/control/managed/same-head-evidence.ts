import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ManagedTicketStageName, ManagedTicketTask } from '../../contracts/managed.js'
import { objectRecord } from '../../shared/json-record.js'
import { listManagedTicketStagesInTx } from './ticket-store.js'

const DELIVERY_STAGES: readonly ManagedTicketStageName[] = ['execute', 'verify', 'review', 'land']

/**
 * 清理同一 headSha 上的 CI 返工残留信封与非业务冷却标记，保留其他交付与治理上下文。
 */
export function stripSameHeadCiReworkHandoff(
  handoff: unknown,
  headSha: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(objectRecord(handoff) ?? {}) }
  const ciRework = objectRecord(next.ci_rework)
  if (
    ciRework !== null &&
    (typeof ciRework.head_sha !== 'string' || ciRework.head_sha === headSha)
  ) {
    delete next.ci_rework
  }
  const envelope = objectRecord(next.rework_envelope)
  if (
    envelope !== null &&
    (envelope.kind === 'ci_checks' || envelope.kind === 'ci_rework') &&
    (typeof envelope.head_sha !== 'string' || envelope.head_sha === headSha)
  ) {
    delete next.rework_envelope
  }
  const ciBlocked = objectRecord(next.ci_rework_blocked)
  if (
    ciBlocked !== null &&
    (typeof ciBlocked.head_sha !== 'string' || ciBlocked.head_sha === headSha)
  ) {
    delete next.ci_rework_blocked
  }
  const sup = objectRecord(next.supervision)
  if (sup !== null) {
    const nonExit = objectRecord(sup.non_business_exit)
    if (
      nonExit !== null &&
      (nonExit.code === 'CI_REWORK_LIMIT' ||
        nonExit.code === 'CHECK_REOBSERVE_EXHAUSTED' ||
        nonExit.code === 'ATTEMPT_LIMIT')
    ) {
      const nextSup = { ...sup }
      delete nextSup.non_business_exit
      if (Object.keys(nextSup).length === 0) {
        delete next.supervision
      } else {
        next.supervision = nextSup
      }
    }
  }
  if (/^[a-f0-9]{40}$/.test(headSha)) {
    next.head_sha = headSha
  }
  return next
}

export interface RestoreSameHeadEvidenceInput {
  readonly taskId: string
  readonly headSha: string
  readonly diffDigest: string
  readonly now: string
  readonly syncTaskToLand?: boolean
  readonly extraHandoffPatch?: Record<string, unknown>
}

export interface RestoreSameHeadEvidenceResult {
  readonly hasCompleteDeliveryStages: boolean
  readonly restoredWorkflowStages: readonly ManagedTicketStageName[]
  readonly appendedReusedStages: readonly ManagedTicketStageName[]
  readonly cleanedHandoff: Record<string, unknown>
}

/**
 * 幂等恢复同一 headSha / diffDigest 下的工作流阶段证据与阶段尾记录：
 * 1. 校验 `managed_ticket_stage` 是否存在与当前提交、固定包与基线匹配的 `SUCCEEDED`/`REUSED` 阶段记录；
 * 2. 将同提交曾因返工预作废（`INVALIDATED`）的 `managed_workflow_evidence` 恢复为 `VALID`；
 * 3. 若某阶段后续曾写入未产出新提交的 `FAILED`/`MUST_STOP`/`REWORK` 尝试，追加零计费 `REUSED` 阶段记录以确保 `archiveNode` 尾部校验通过；
 * 4. 可选将 `current_stage` 归位 `'land'` 并清理同提交 `ci_rework` / `ci_checks` `rework_envelope`。
 */
export async function restoreSameHeadStageAndWorkflowEvidenceInTx(
  c: PoolClient,
  input: RestoreSameHeadEvidenceInput,
): Promise<RestoreSameHeadEvidenceResult> {
  const task = (
    await c.query<
      Pick<
        ManagedTicketTask,
        'id' | 'status' | 'package_digest' | 'baseline_commit' | 'current_stage' | 'handoff'
      >
    >(
      `SELECT id, status, package_digest, baseline_commit, current_stage, handoff
       FROM managed_ticket_task
       WHERE id=$1`,
      [input.taskId],
    )
  ).rows[0]
  const fallbackHandoff = {
    ...stripSameHeadCiReworkHandoff(task?.handoff, input.headSha),
    ...(input.extraHandoffPatch ?? {}),
  }
  if (task === undefined) {
    return {
      hasCompleteDeliveryStages: false,
      restoredWorkflowStages: [],
      appendedReusedStages: [],
      cleanedHandoff: fallbackHandoff,
    }
  }

  const handoffObj = objectRecord(task.handoff)
  const syncObj = objectRecord(handoffObj?.merge_sync)
  const pureBaseSynced =
    syncObj !== null && syncObj.conflict === false && syncObj.synced_head_sha === input.headSha
  const syncedExecuteCommit = pureBaseSynced
    ? typeof syncObj?.execute_commit_sha === 'string' &&
      /^[a-f0-9]{40}$/.test(syncObj.execute_commit_sha)
      ? syncObj.execute_commit_sha
      : typeof syncObj?.previous_head_sha === 'string' &&
          /^[a-f0-9]{40}$/.test(syncObj.previous_head_sha)
        ? syncObj.previous_head_sha
        : null
    : null

  const boundNode = (
    await c.query<{
      node_id: string
      workflow_id: string
      graph_version: number
    }>(
      `SELECT n.id AS node_id, w.id AS workflow_id, w.current_graph_version AS graph_version
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]

  const allStages = await listManagedTicketStagesInTx(c, task.id)
  const restoredWorkflowStages: ManagedTicketStageName[] = []
  const appendedReusedStages: ManagedTicketStageName[] = []
  let matchedStageCount = 0

  for (const stageName of DELIVERY_STAGES) {
    const stageRows = allStages.filter((row) => row.stage === stageName)
    const matchingPassed = [...stageRows].reverse().find((row) => {
      if (row.status !== 'SUCCEEDED' && row.status !== 'REUSED') return false
      if (row.package_digest !== task.package_digest) return false
      if (row.baseline_commit !== task.baseline_commit) return false
      if (row.evidence_digest === null || row.output_commit === null) return false
      const gitObj = objectRecord(objectRecord(row.evidence)?.git)
      const stageDiff = typeof gitObj?.diff_digest === 'string' ? gitObj.diff_digest : null
      if (
        row.output_commit === input.headSha &&
        (stageDiff === null || stageDiff === input.diffDigest)
      ) {
        return true
      }
      if (
        stageName === 'execute' &&
        syncedExecuteCommit !== null &&
        row.output_commit === syncedExecuteCommit
      ) {
        return true
      }
      return false
    })
    if (matchingPassed === undefined || matchingPassed.output_commit === null) {
      continue
    }
    matchedStageCount += 1

    const gitObj = objectRecord(objectRecord(matchingPassed.evidence)?.git)
    const expectedWfDiff =
      typeof gitObj?.diff_digest === 'string' && /^[a-f0-9]{64}$/.test(gitObj.diff_digest)
        ? gitObj.diff_digest
        : input.diffDigest

    let validWfEvidenceId: string | null = matchingPassed.reused_from_evidence_id ?? null
    if (boundNode !== undefined) {
      const existingValid = (
        await c.query<{ id: string }>(
          `SELECT id
           FROM managed_workflow_evidence
           WHERE workflow_id=$1
             AND graph_version=$2
             AND stage=$3
             AND status='VALID'
             AND input_commit=$4
             AND diff_digest=$5
             AND evidence_digest=$6
             AND (node_id=$7 OR id=$8)
           LIMIT 1`,
          [
            boundNode.workflow_id,
            boundNode.graph_version,
            stageName,
            matchingPassed.output_commit,
            expectedWfDiff,
            matchingPassed.evidence_digest,
            boundNode.node_id,
            matchingPassed.reused_from_evidence_id ?? null,
          ],
        )
      ).rows[0]

      if (existingValid !== undefined) {
        validWfEvidenceId = existingValid.id
      } else {
        const candidateInvalidated = (
          await c.query<{ id: string; target_digest: string }>(
            `SELECT id, target_digest
             FROM managed_workflow_evidence
             WHERE workflow_id=$1
               AND graph_version=$2
               AND stage=$3
               AND status='INVALIDATED'
               AND input_commit=$4
               AND diff_digest=$5
               AND evidence_digest=$6
               AND (node_id=$7 OR id=$8)
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [
              boundNode.workflow_id,
              boundNode.graph_version,
              stageName,
              matchingPassed.output_commit,
              expectedWfDiff,
              matchingPassed.evidence_digest,
              boundNode.node_id,
              matchingPassed.reused_from_evidence_id ?? null,
            ],
          )
        ).rows[0]

        if (candidateInvalidated !== undefined) {
          const conflictingValid = await c.query(
            `SELECT 1
             FROM managed_workflow_evidence
             WHERE workflow_id=$1 AND stage=$2 AND target_digest=$3 AND status='VALID'
             LIMIT 1`,
            [boundNode.workflow_id, stageName, candidateInvalidated.target_digest],
          )
          if (conflictingValid.rowCount === 0) {
            await c.query(
              `UPDATE managed_workflow_evidence
               SET status='VALID',
                   invalidated_reason=NULL,
                   invalidated_at=NULL
               WHERE id=$1 AND status='INVALIDATED'`,
              [candidateInvalidated.id],
            )
            validWfEvidenceId = candidateInvalidated.id
            restoredWorkflowStages.push(stageName)
          }
        }
      }
    }

    const latestStageRow = stageRows.at(-1)
    if (
      latestStageRow !== undefined &&
      latestStageRow.id !== matchingPassed.id &&
      latestStageRow.status !== 'RUNNING' &&
      (!['SUCCEEDED', 'REUSED'].includes(latestStageRow.status) ||
        latestStageRow.output_commit !== matchingPassed.output_commit ||
        latestStageRow.package_digest !== task.package_digest ||
        latestStageRow.evidence_digest !== matchingPassed.evidence_digest)
    ) {
      const reusedStageId = randomUUID()
      const nextAttempt = latestStageRow.attempt + 1
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, output_commit, input_digest, output_digest, gate_digest,
           evidence_digest, result, evidence, usage, reused_from_evidence_id,
           started_at, ended_at
         ) VALUES(
           $1, $2, $3, $4, 'REUSED', $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13::jsonb, $14::jsonb, '{}'::jsonb, $15,
           $16, $16
         )`,
        [
          reusedStageId,
          task.id,
          stageName,
          nextAttempt,
          matchingPassed.package_digest,
          matchingPassed.baseline_commit,
          matchingPassed.input_commit,
          matchingPassed.output_commit,
          matchingPassed.input_digest,
          matchingPassed.output_digest,
          matchingPassed.gate_digest ?? null,
          matchingPassed.evidence_digest,
          matchingPassed.result === null ? null : JSON.stringify(matchingPassed.result),
          matchingPassed.evidence === null ? null : JSON.stringify(matchingPassed.evidence),
          validWfEvidenceId,
          input.now,
        ],
      )
      appendedReusedStages.push(stageName)
    }
  }

  if (input.syncTaskToLand === true && !['DONE', 'FAILED', 'CANCELLED'].includes(task.status)) {
    await c.query(
      `UPDATE managed_ticket_task
       SET current_stage='land',
           handoff=$2::jsonb,
           updated_at=$3
       WHERE id=$1`,
      [task.id, JSON.stringify(fallbackHandoff), input.now],
    )
  }

  return {
    hasCompleteDeliveryStages: matchedStageCount === DELIVERY_STAGES.length,
    restoredWorkflowStages,
    appendedReusedStages,
    cleanedHandoff: fallbackHandoff,
  }
}
