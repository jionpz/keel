import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type {
  RequiredCheckFailureSummary,
  RequiredCheckGateway,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { computeIntegrationProof } from '../../fact/git-merge-proof.js'
import type { DecisionRequest, DecisionResolution } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { resolveCheckTimeoutMs } from '../../shared/managed-limits.js'
import { enqueueManagedTicketWriteback } from '../issue-writeback.js'
import {
  getActionIntent,
  getRepoBinding,
  rebindCheckTargetPermitIfNeededInTx,
  reissueConsumedCheckPermitForCurrentGenerationInTx,
} from './action-store.js'
import {
  buildCheckGateHandoff,
  evaluateRequiredChecks,
  evidenceDigest,
  failedCheckSummaries,
  isPullRequestConflicting,
  observationDrafts,
  validateCheckWorktree,
} from './check-gateway.js'
import {
  checkAuthorizationAvailable,
  insertCheckObservationsInTx,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import {
  decisionRequestDigest,
  validateDecisionRequest,
  validateDecisionResolution,
} from './decision-protocol.js'
import {
  type RestoreSameHeadEvidenceResult,
  restoreSameHeadStageAndWorkflowEvidenceInTx,
} from './same-head-evidence.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import { moveWorkflowNodeAndSyncInTx, syncWorkflowOnTaskResumeInTx } from './workflow-store.js'

export interface DecisionAuthorityBinding {
  readonly request_id: string
  readonly request_revision: number
  readonly resolution_id: string
  readonly digest: string
}

export async function clampObservedAtToDbClockInTx(
  c: PoolClient,
  requestedObservedAt: string,
): Promise<string> {
  const row = (
    await c.query<{ db_now: Date | string }>('SELECT clock_timestamp()::timestamptz AS db_now')
  ).rows[0]
  if (row === undefined) return requestedObservedAt
  const dbIso = row.db_now instanceof Date ? row.db_now.toISOString() : String(row.db_now)
  const reqMs = Date.parse(requestedObservedAt)
  const dbMs = Date.parse(dbIso)
  if (!Number.isFinite(reqMs)) return dbIso
  if (Number.isFinite(dbMs) && reqMs > dbMs) return dbIso
  return requestedObservedAt
}

async function createRefreshedCheckTargetForExhaustedReobserveInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<
      ManagedTicketTask,
      | 'id'
      | 'repo_id'
      | 'status'
      | 'last_error'
      | 'control_generation'
      | 'package_digest'
      | 'attempts'
    >
    readonly oldTarget: ManagedCheckTargetRecord
    readonly now: string
    readonly nextAttemptAt: string
    readonly decisionBinding?: DecisionAuthorityBinding
    readonly actorId?: string
    readonly reason?: string
  },
): Promise<Result<ManagedCheckTargetRecord>> {
  const { task, oldTarget, now, nextAttemptAt } = input
  const oldIntent = await getActionIntent(oldTarget.action_intent_id, c)
  if (oldIntent === null) {
    return err(makeError('NOT_FOUND', '找不到 check target 关联的 push_and_pr action intent'))
  }
  const repo = await getRepoBinding(oldTarget.repo_id, c)
  if (
    repo === null ||
    repo.remote_url !== oldTarget.remote_url ||
    repo.default_branch !== oldTarget.base_branch
  ) {
    return err(makeError('CONFLICT', '仓库远端或默认分支绑定已变化'))
  }

  let effectiveDecision = input.decisionBinding
  if (effectiveDecision !== undefined) {
    const used = await c.query(
      `SELECT 1 FROM managed_action_intent
       WHERE task_id=$1 AND action='push_and_pr' AND head_sha=$2 AND decision_resolution_id=$3
       LIMIT 1`,
      [task.id, oldTarget.head_sha, effectiveDecision.resolution_id],
    )
    if (used.rowCount !== 0) {
      effectiveDecision = undefined
    }
  }

  if (effectiveDecision === undefined) {
    const reqId = randomUUID()
    const decisionKey = `ci-reobserve-refresh.${oldTarget.id}.${reqId}`
    const request: DecisionRequest = {
      schema_version: '1.0',
      id: reqId,
      revision: 1,
      idempotency_key: `managed-ticket:${task.id}:land:${Math.max(1, Number(task.attempts) || 1)}:${decisionKey}`,
      project_id: task.repo_id,
      repo_id: task.repo_id,
      managed_ticket_task_id: task.id,
      node_id: `${task.id}:land`,
      attempt_id: String(Math.max(1, Number(task.attempts) || 1)),
      decision_key: decisionKey,
      kind: 'recovery',
      question: `PR #${oldTarget.pr_number}（${oldTarget.head_sha.slice(0, 8)}）同提交检查重观测窗口刷新确认`,
      options: [
        {
          id: 'option-1',
          text: '刷新同提交检查观测窗口并继续交付',
          control_effect: 'approve_once',
          action_kind: 'reobserve_checks',
        },
        {
          id: 'option-2',
          text: '停止并等待人工处理',
          control_effect: 'stop_and_wait',
          action_kind: 'stop_and_wait',
        },
      ],
      constraints: [],
      missing_information: [],
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: [`check-target:${oldTarget.id}`],
      },
      action_category: 'ci_check_reobservation',
      workflow_digest: task.package_digest,
      input_digest: '',
      status: 'PROCESSING',
      created_at: now,
    }
    request.input_digest = decisionRequestDigest(request)
    const checkedReq = validateDecisionRequest(request)
    if (!checkedReq.ok) return checkedReq

    const safeActorId = (input.actorId ?? 'local-operator').trim() || 'local-operator'
    const rationale = input.reason ?? '同提交 CI 检查恢复或人工批准刷新重观测窗口'
    const resolutionId = randomUUID()
    const resolution: DecisionResolution = {
      schema_version: '1.0',
      id: resolutionId,
      request_id: request.id,
      request_revision: request.revision,
      input_digest: request.input_digest,
      disposition: 'human_confirmed',
      answer_option_id: 'option-1',
      answer: '刷新同提交检查观测窗口并继续交付',
      rationale,
      evidence_grade: 'E3',
      basis_refs: [],
      actor: { type: 'human', authenticated_id: safeActorId },
      authority_refs: [],
      validity_conditions: ['human or verified same-head CI recovery check window refresh'],
      context_digest: sha256CanonicalJson({
        request_id: request.id,
        request_revision: request.revision,
        input_digest: request.input_digest,
        option_id: 'option-1',
        rationale,
        actor: safeActorId,
        now,
      }),
      resolved_at: now,
    }
    const checkedRes = validateDecisionResolution(resolution)
    if (!checkedRes.ok) return checkedRes

    await c.query(
      `INSERT INTO managed_decision_request(
        id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
        node_id, attempt_id, decision_key, kind, question, options,
        constraints, missing_information, impact, action_category, workflow_digest,
        input_digest, status, expires_at, created_at, updated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,
        $15::jsonb,$16,$17,$18,'PROCESSING',NULL,$19,$19
      )`,
      [
        request.id,
        request.revision,
        request.idempotency_key,
        request.project_id,
        request.repo_id,
        request.managed_ticket_task_id,
        request.node_id,
        request.attempt_id,
        request.decision_key,
        request.kind,
        request.question,
        JSON.stringify(request.options),
        JSON.stringify(request.constraints),
        JSON.stringify(request.missing_information),
        JSON.stringify(request.impact),
        request.action_category,
        request.workflow_digest,
        request.input_digest,
        request.created_at,
      ],
    )
    await c.query(
      `INSERT INTO managed_decision_resolution(
        id, request_id, request_revision, input_digest, disposition,
        answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
        authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
        delegation_policy_version, context_digest, resolved_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,
        $13::jsonb,NULL,NULL,NULL,$14,$15
      )`,
      [
        resolution.id,
        resolution.request_id,
        resolution.request_revision,
        resolution.input_digest,
        resolution.disposition,
        resolution.answer_option_id ?? null,
        resolution.answer ?? null,
        resolution.rationale,
        resolution.evidence_grade,
        JSON.stringify(resolution.basis_refs),
        JSON.stringify(resolution.actor),
        JSON.stringify(resolution.authority_refs),
        JSON.stringify(resolution.validity_conditions),
        resolution.context_digest,
        resolution.resolved_at,
      ],
    )
    await c.query(
      `UPDATE managed_decision_request SET status='RESOLVED', updated_at=$3
       WHERE id=$1 AND revision=$2`,
      [request.id, request.revision, now],
    )
    effectiveDecision = {
      request_id: request.id,
      request_revision: request.revision,
      resolution_id: resolution.id,
      digest: resolution.context_digest,
    }
  }

  const newIntentId = randomUUID()
  const newOutboxId = randomUUID()
  const idempotencyKey = `ticket:${task.id}:push_and_pr:${oldTarget.head_sha}:decision:${effectiveDecision.resolution_id}`
  await c.query(
    `INSERT INTO managed_action_intent(
       id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
       head_sha, base_sha, integration_tree_sha, diff_digest, environment, reversibility,
       affected_resources, pr_title, pr_body,
       decision_request_id, decision_request_revision, decision_resolution_id, decision_digest,
       idempotency_key, created_at, project_required_checks
     ) VALUES(
       $1,$2,$3,$4,'push_and_pr',$5,$6,$7,
       $8,$9,$10,$11,$12,$13,
       $14::jsonb,$15,$16,
       $17,$18,$19,$20,
       $21,$22,$23::jsonb
     )`,
    [
      newIntentId,
      task.id,
      oldTarget.project_id,
      oldTarget.repo_id,
      oldTarget.remote_url,
      oldTarget.base_branch,
      oldTarget.head_branch,
      oldTarget.head_sha,
      oldTarget.base_sha ?? oldIntent.base_sha ?? null,
      oldTarget.integration_tree_sha ?? oldIntent.integration_tree_sha ?? null,
      oldTarget.diff_digest,
      oldIntent.environment,
      oldIntent.reversibility,
      JSON.stringify(oldIntent.affected_resources),
      oldIntent.pr_title,
      oldIntent.pr_body,
      effectiveDecision.request_id,
      effectiveDecision.request_revision,
      effectiveDecision.resolution_id,
      effectiveDecision.digest,
      idempotencyKey,
      now,
      oldIntent.project_required_checks === undefined
        ? null
        : JSON.stringify(oldIntent.project_required_checks),
    ],
  )
  const prReceiptJson = JSON.stringify({
    pull_request: {
      number: oldTarget.pr_number,
      url: oldTarget.pr_url,
      created: false,
    },
    reconciled: true,
  })
  await c.query(
    `INSERT INTO managed_action_outbox(id, action_intent_id, status, created_at, updated_at)
     VALUES($1, $2, 'PENDING', $3, $3)`,
    [newOutboxId, newIntentId, now],
  )
  await c.query(`UPDATE managed_action_outbox SET status='LEASED', updated_at=$2 WHERE id=$1`, [
    newOutboxId,
    now,
  ])
  await c.query(`UPDATE managed_action_outbox SET status='EXECUTING', updated_at=$2 WHERE id=$1`, [
    newOutboxId,
    now,
  ])
  await c.query(
    `UPDATE managed_action_outbox
     SET status='SUCCEEDED',
         remote_kind='pull_request',
         remote_id=$2,
         remote_url=$3,
         result=$4::jsonb,
         updated_at=$5
     WHERE id=$1`,
    [newOutboxId, String(oldTarget.pr_number), oldTarget.pr_url, prReceiptJson, now],
  )

  const newIntent = await getActionIntent(newIntentId, c)
  if (newIntent === null) {
    return err(makeError('NOT_FOUND', '无法回读新建同提交观测 action intent'))
  }
  const newPermit = await reissueConsumedCheckPermitForCurrentGenerationInTx(c, {
    task,
    intent: newIntent,
    expectedControlGeneration: Number(task.control_generation),
    now,
  })
  if (newPermit === null) {
    return err(makeError('PERMISSION_DENIED', '现行委托策略或预算不允许签发同提交检查许可'))
  }

  const oldWindowMs = Date.parse(oldTarget.deadline_at) - Date.parse(oldTarget.created_at)
  const windowMs = Math.max(
    Number.isFinite(oldWindowMs) && oldWindowMs > 0
      ? oldWindowMs
      : resolveCheckTimeoutMs(repo.check_timeout_ms),
    60_000,
  )
  const deadlineAt = new Date(Date.parse(now) + windowMs).toISOString()
  const newTargetId = randomUUID()
  await c.query(
    `INSERT INTO managed_check_target(
       id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
       base_branch, head_branch, head_sha, base_sha, integration_tree_sha,
       diff_digest, authorization_id, authorization_version,
       pr_number, pr_url, required_checks, status, next_attempt_at, deadline_at, created_at, updated_at
     ) VALUES(
       $1,$2,$3,$4,$5,$6,$7,
       $8,$9,$10,$11,$12,
       $13,$14,$15,
       $16,$17,$18::jsonb,'PENDING',$19,$20,$21,$21
     )`,
    [
      newTargetId,
      newIntent.id,
      newPermit.id,
      task.id,
      oldTarget.project_id,
      oldTarget.repo_id,
      oldTarget.remote_url,
      oldTarget.base_branch,
      oldTarget.head_branch,
      oldTarget.head_sha,
      oldTarget.base_sha ?? null,
      oldTarget.integration_tree_sha ?? null,
      oldTarget.diff_digest,
      newPermit.authorization.id,
      newPermit.authorization.version,
      oldTarget.pr_number,
      oldTarget.pr_url,
      JSON.stringify(newPermit.required_checks),
      nextAttemptAt,
      deadlineAt,
      now,
    ],
  )
  await c.query(
    `UPDATE managed_check_target
     SET status='CHECKING', next_attempt_at=$2, updated_at=$3
     WHERE id=$1 AND status='PENDING'`,
    [newTargetId, nextAttemptAt, now],
  )
  const locked = await lockCheckTargetForRecovery(c, newTargetId)
  if (locked === null) {
    return err(makeError('NOT_FOUND', '无法回读刷新后的 check target'))
  }
  return ok(locked)
}

export interface RearmSameHeadCheckTargetResult {
  readonly target: ManagedCheckTargetRecord
  readonly evidenceRestored: RestoreSameHeadEvidenceResult
  readonly reboundPermit: boolean
  readonly refreshedTarget: boolean
}

/**
 * 在事务内将同一提交的 `managed_check_target` 重新武装为 `CHECKING`（注意调用前若需递增 `task.control_generation`，
 * 应先落盘新 `control_generation` 或在同代次下调用，以满足 PG `managed_check_target_guard` 对 `task.control_generation` 的实时核验）。
 */
export async function rearmSameHeadCheckTargetCheckingInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<
      ManagedTicketTask,
      | 'id'
      | 'repo_id'
      | 'status'
      | 'last_error'
      | 'control_generation'
      | 'package_digest'
      | 'attempts'
    >
    readonly target: ManagedCheckTargetRecord
    readonly now: string
    readonly nextAttemptAt?: string
    readonly allowRefreshExhaustedWindow: boolean
    readonly decisionBinding?: DecisionAuthorityBinding
    readonly actorId?: string
    readonly reason?: string
    readonly extraHandoffPatch?: Record<string, unknown>
  },
): Promise<Result<RearmSameHeadCheckTargetResult>> {
  const { task, target, now } = input
  const nextAttemptAt = input.nextAttemptAt ?? now
  const evidenceRestored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
    taskId: task.id,
    headSha: target.head_sha,
    diffDigest: target.diff_digest,
    now,
    ...(input.extraHandoffPatch === undefined
      ? {}
      : { extraHandoffPatch: input.extraHandoffPatch }),
  })

  if (target.status === 'PENDING' || target.status === 'CHECKING') {
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, now)
    if (
      !(await checkAuthorizationAvailable(c, rebound.target, Number(task.control_generation), now))
    ) {
      return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
    }
    await c.query(
      `UPDATE managed_check_target
       SET status='CHECKING',
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           next_attempt_at=$2,
           updated_at=$3
       WHERE id=$1`,
      [rebound.target.id, nextAttemptAt, now],
    )
    const updated = await lockCheckTargetForRecovery(c, rebound.target.id)
    if (updated === null) return err(makeError('NOT_FOUND', '找不到 check target'))
    return ok({
      target: updated,
      evidenceRestored,
      reboundPermit: rebound.rebound,
      refreshedTarget: false,
    })
  }

  if (target.status === 'READY') {
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, now)
    if (
      !(await checkAuthorizationAvailable(c, rebound.target, Number(task.control_generation), now))
    ) {
      return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
    }
    return ok({
      target: rebound.target,
      evidenceRestored,
      reboundPermit: rebound.rebound,
      refreshedTarget: false,
    })
  }

  if (target.reobserve_deadline_at === null) {
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, now)
    if (
      !(await checkAuthorizationAvailable(c, rebound.target, Number(task.control_generation), now))
    ) {
      return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
    }
    await c.query(
      `UPDATE managed_check_target
       SET status='CHECKING',
           failure_kind=NULL,
           last_error=NULL,
           lease_token=NULL,
           lease_until=NULL,
           next_attempt_at=$2,
           reobserve_deadline_at=$3::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
           updated_at=$3
       WHERE id=$1 AND status='FAILED' AND reobserve_deadline_at IS NULL`,
      [rebound.target.id, nextAttemptAt, now],
    )
    const updated = await lockCheckTargetForRecovery(c, rebound.target.id)
    if (updated === null || updated.status !== 'CHECKING') {
      return err(makeError('CONFLICT', 'check target 状态已变化，无法进入 CHECKING'))
    }
    return ok({
      target: updated,
      evidenceRestored,
      reboundPermit: rebound.rebound,
      refreshedTarget: false,
    })
  }

  if (!input.allowRefreshExhaustedWindow) {
    return err(makeError('CONFLICT', 'check target 已用过一次性重观测额度'))
  }

  const refreshed = await createRefreshedCheckTargetForExhaustedReobserveInTx(c, {
    task,
    oldTarget: target,
    now,
    nextAttemptAt,
    ...(input.decisionBinding === undefined ? {} : { decisionBinding: input.decisionBinding }),
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  })
  if (!refreshed.ok) return refreshed
  return ok({
    target: refreshed.value,
    evidenceRestored,
    reboundPermit: true,
    refreshedTarget: true,
  })
}

export interface SettleSameHeadCheckTargetReadyResult {
  readonly target: ManagedCheckTargetRecord
  readonly evidenceDigest: string
  readonly cleanedHandoff: Record<string, unknown>
  readonly evidenceRestored: RestoreSameHeadEvidenceResult
  readonly refreshedTarget: boolean
}

/**
 * 在事务内将已实时验证全绿的同一提交 `managed_check_target` 结算为 `READY`，
 * 自动遵守 PostgreSQL `FAILED -> CHECKING -> READY` 触发器与 `observed_at <= clock_timestamp()` 约束，
 * 并恢复同提交阶段与工作流证据。
 */
export async function settleSameHeadCheckTargetReadyInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<
      ManagedTicketTask,
      | 'id'
      | 'repo_id'
      | 'status'
      | 'last_error'
      | 'control_generation'
      | 'package_digest'
      | 'attempts'
      | 'completion_target'
    >
    readonly target: ManagedCheckTargetRecord
    readonly snapshot: RequiredCheckSnapshot
    readonly resolvedIntegrationTreeSha: string | null
    readonly now: string
    readonly decisionBinding?: DecisionAuthorityBinding
    readonly actorId?: string
    readonly reason?: string
    readonly emitChecksPassedWriteback?: boolean
  },
): Promise<Result<SettleSameHeadCheckTargetReadyResult>> {
  const { task, target, snapshot, resolvedIntegrationTreeSha, now } = input
  if (target.status === 'READY' && target.evidence_digest !== null) {
    const evidenceRestored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
      taskId: task.id,
      headSha: target.head_sha,
      diffDigest: target.diff_digest,
      now,
    })
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, now)
    if (
      !(await checkAuthorizationAvailable(c, rebound.target, Number(task.control_generation), now))
    ) {
      return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
    }
    if (!rebound.rebound) {
      return ok({
        target: rebound.target,
        evidenceDigest: rebound.target.evidence_digest ?? target.evidence_digest,
        cleanedHandoff: evidenceRestored.cleanedHandoff,
        evidenceRestored,
        refreshedTarget: false,
      })
    }
    const clampedObservedAt = await clampObservedAtToDbClockInTx(c, snapshot.observedAt)
    const effectiveSnapshot: RequiredCheckSnapshot = { ...snapshot, observedAt: clampedObservedAt }
    const drafts = observationDrafts(
      effectiveSnapshot,
      rebound.target.required_checks,
      resolvedIntegrationTreeSha,
    )
    const digest = evidenceDigest(rebound.target, effectiveSnapshot, drafts)
    const nextAttempt = rebound.target.attempts + 1
    await insertCheckObservationsInTx(c, rebound.target.id, nextAttempt, drafts)
    await c.query(
      `UPDATE managed_check_target
       SET attempts=$2,
           last_observed_at=$3,
           evidence_digest=$4,
           updated_at=$1
       WHERE id=$5 AND status='READY'`,
      [now, nextAttempt, clampedObservedAt, digest, rebound.target.id],
    )
    const updatedReady = await lockCheckTargetForRecovery(c, rebound.target.id)
    if (updatedReady === null) return err(makeError('NOT_FOUND', '找不到已就绪 check target'))
    const gatePatch = buildCheckGateHandoff(
      { completionTarget: task.completion_target, target: updatedReady },
      effectiveSnapshot,
      drafts,
      'READY',
      digest,
      null,
      [],
      resolvedIntegrationTreeSha,
    )
    return ok({
      target: updatedReady,
      evidenceDigest: digest,
      cleanedHandoff: { ...evidenceRestored.cleanedHandoff, ...gatePatch },
      evidenceRestored,
      refreshedTarget: false,
    })
  }

  const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
    task,
    target,
    now,
    allowRefreshExhaustedWindow: true,
    ...(input.decisionBinding === undefined ? {} : { decisionBinding: input.decisionBinding }),
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  })
  if (!rearmed.ok) return rearmed

  const checkingTarget = rearmed.value.target
  const clampedObservedAt = await clampObservedAtToDbClockInTx(c, snapshot.observedAt)
  const effectiveSnapshot: RequiredCheckSnapshot = { ...snapshot, observedAt: clampedObservedAt }
  const drafts = observationDrafts(
    effectiveSnapshot,
    checkingTarget.required_checks,
    resolvedIntegrationTreeSha,
  )
  const evaluation = evaluateRequiredChecks(checkingTarget.required_checks, drafts)
  if (evaluation.status !== 'READY') {
    return err(
      makeError(
        'CONFLICT',
        `结算时同提交 required checks 未处于全部通过状态（${evaluation.status}）`,
      ),
    )
  }
  const digest = evidenceDigest(checkingTarget, effectiveSnapshot, drafts)
  const nextAttempt = checkingTarget.attempts + 1
  await insertCheckObservationsInTx(c, checkingTarget.id, nextAttempt, drafts)
  await c.query(
    `UPDATE managed_check_target
     SET status='READY',
         attempts=$2,
         last_observed_at=$3,
         evidence_digest=$4,
         last_error=NULL,
         failure_kind=NULL,
         next_attempt_at=NULL,
         lease_token=NULL,
         lease_until=NULL,
         base_sha=COALESCE($5, base_sha),
         integration_tree_sha=COALESCE($6, integration_tree_sha),
         updated_at=$1
     WHERE id=$7 AND status='CHECKING'`,
    [
      now,
      nextAttempt,
      clampedObservedAt,
      digest,
      effectiveSnapshot.baseSha ?? null,
      resolvedIntegrationTreeSha,
      checkingTarget.id,
    ],
  )
  const readyTarget = await lockCheckTargetForRecovery(c, checkingTarget.id)
  if (readyTarget === null || readyTarget.status !== 'READY') {
    return err(makeError('CONFLICT', '无法将同提交 check target 结算为 READY'))
  }
  const gatePatch = buildCheckGateHandoff(
    { completionTarget: task.completion_target, target: readyTarget },
    effectiveSnapshot,
    drafts,
    'READY',
    digest,
    null,
    [],
    resolvedIntegrationTreeSha,
  )
  await ticketEvent(c, task.id, 'ManagedChecksPassed', {
    targetId: readyTarget.id,
    attempt: readyTarget.attempts,
    prNumber: readyTarget.pr_number,
    headSha: readyTarget.head_sha,
    evidenceDigest: digest,
  })
  if (input.emitChecksPassedWriteback !== false) {
    await enqueueManagedTicketWriteback(c, {
      ticketTaskId: task.id,
      event: 'checks_passed',
      now,
      pullRequest: {
        number: readyTarget.pr_number,
        url: readyTarget.pr_url,
        headSha: readyTarget.head_sha,
      },
    })
  }
  return ok({
    target: readyTarget,
    evidenceDigest: digest,
    cleanedHandoff: { ...rearmed.value.evidenceRestored.cleanedHandoff, ...gatePatch },
    evidenceRestored: rearmed.value.evidenceRestored,
    refreshedTarget: rearmed.value.refreshedTarget,
  })
}

export type LiveSameHeadCheckProbeResult =
  | { readonly kind: 'worktree_mismatch'; readonly error: KeelError }
  | { readonly kind: 'observation_error'; readonly error: KeelError }
  | { readonly kind: 'pr_not_open_same_head'; readonly detail: string }
  | { readonly kind: 'pr_conflicting'; readonly detail: string }
  | {
      readonly kind: 'ready'
      readonly snapshot: RequiredCheckSnapshot
      readonly resolvedIntegrationTreeSha: string | null
    }
  | {
      readonly kind: 'pending'
      readonly snapshot: RequiredCheckSnapshot
      readonly detail: string | null
    }
  | {
      readonly kind: 'failed'
      readonly snapshot: RequiredCheckSnapshot
      readonly detail: string | null
      readonly failedChecks: readonly RequiredCheckFailureSummary[]
    }

/**
 * 在锁外只读校验本地工作树与远端同一提交的 required checks 最新事实，
 * 供 `check-rework`、`ticket-runtime`、后台 `WAITING_HUMAN`/`PAUSED` 巡检与 `ticket-recover` 共用。
 */
export async function observeLiveSameHeadChecks(input: {
  readonly task: ManagedTicketTask
  readonly target: ManagedCheckTargetRecord
  readonly requiredChecks: RequiredCheckGateway
  readonly now: string
}): Promise<LiveSameHeadCheckProbeResult> {
  const { task, target, requiredChecks, now } = input
  const wt = await validateCheckWorktree(task, target)
  if (!wt.ok) {
    return { kind: 'worktree_mismatch', error: wt.error }
  }
  let observed: Result<RequiredCheckSnapshot>
  try {
    observed = await requiredChecks.observeRequiredChecks({
      repoId: target.repo_id,
      remoteUrl: target.remote_url,
      prNumber: target.pr_number,
      expectedHeadSha: target.head_sha,
      observeUnstartedWorkflow: true,
      requiredChecks: target.required_checks,
      observedAt: now,
    })
  } catch (cause) {
    return {
      kind: 'observation_error',
      error: makeError(
        'HARNESS_UNAVAILABLE',
        cause instanceof Error ? cause.message : String(cause),
      ),
    }
  }
  if (!observed.ok) {
    return { kind: 'observation_error', error: observed.error }
  }
  const snap = observed.value
  if (
    snap.prNumber !== target.pr_number ||
    snap.repoId !== target.repo_id ||
    snap.remoteUrl !== target.remote_url ||
    snap.prUrl !== target.pr_url ||
    snap.headSha !== target.head_sha ||
    snap.headBranch !== target.head_branch ||
    snap.baseBranch !== target.base_branch ||
    snap.prState !== 'open' ||
    snap.prMerged === true
  ) {
    return {
      kind: 'pr_not_open_same_head',
      detail: `PR #${target.pr_number} 状态或提交绑定已变化（state=${snap.prState}, head=${snap.headSha.slice(0, 8)}）`,
    }
  }
  if (isPullRequestConflicting(snap)) {
    return {
      kind: 'pr_conflicting',
      detail: `PR #${target.pr_number} 与基线 ${target.base_branch} 存在合并冲突`,
    }
  }
  const drafts = observationDrafts(snap, target.required_checks)
  const evaluation = evaluateRequiredChecks(target.required_checks, drafts)
  if (evaluation.status === 'READY') {
    let resolvedIntegrationTreeSha: string | null = snap.integrationTreeSha ?? null
    if (
      resolvedIntegrationTreeSha === null &&
      typeof snap.baseSha === 'string' &&
      /^[a-f0-9]{40}$/.test(snap.baseSha)
    ) {
      const proof = await computeIntegrationProof({
        worktreePath: task.worktree_path,
        baseSha: snap.baseSha,
        headSha: snap.headSha,
      })
      if (proof.status === 'CLEAN') {
        resolvedIntegrationTreeSha = proof.integrationTreeSha
      } else if (proof.status === 'CONFLICT') {
        return {
          kind: 'pr_conflicting',
          detail: `PR #${target.pr_number} 与基线 ${snap.baseSha.slice(0, 7)} 存在机械合并冲突`,
        }
      }
    }
    return {
      kind: 'ready',
      snapshot: snap,
      resolvedIntegrationTreeSha,
    }
  }
  if (evaluation.status === 'PENDING') {
    return {
      kind: 'pending',
      snapshot: snap,
      detail: evaluation.detail,
    }
  }
  return {
    kind: 'failed',
    snapshot: snap,
    detail: evaluation.detail,
    failedChecks: failedCheckSummaries(snap, target.required_checks),
  }
}

/**
 * 决策兑现（人工答复、人工覆盖、E3 项目决定、天问委托与监督救援）统一的 `reobserve_checks` 原子落盘语义：
 * - 先推进 `control_generation` 与 `current_stage='land'`，清理同提交 `ci_rework` / `rework_envelope` 并恢复同提交阶段与工作流证据；
 * - 若绑定 `check_target` 已 `READY`，直接推进至 `PR_READY`；
 * - 若绑定 `check_target` 为 `FAILED`（含已耗尽单次观测窗口），按显式/已授权决议刷新观测目标并推进至 `CHECKING`（绝不退回 `READY/execute`）。
 */
export async function fulfillDecisionReobserveChecksInTx(
  c: PoolClient,
  input: {
    readonly task: ManagedTicketTask
    readonly nextGeneration: number
    readonly extendedMaxAttempts?: number | null
    readonly extraHandoffPatch: Record<string, unknown>
    readonly decisionBinding: DecisionAuthorityBinding
    readonly now: string
    readonly actorId?: string
    readonly reason?: string
  },
): Promise<
  Result<{
    readonly taskStatus: 'CHECKING' | 'PR_READY'
    readonly target: ManagedCheckTargetRecord
  }>
> {
  const { task, nextGeneration, now } = input
  const checkTargetRow = (
    await c.query<{ id: string }>(
      `SELECT id
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const checkTarget =
    checkTargetRow === undefined ? null : await lockCheckTargetForRecovery(c, checkTargetRow.id)
  if (checkTarget === null) {
    return err(
      makeError('CONFLICT', '当前任务没有绑定的 PR 检查目标，无法执行重新观测（reobserve_checks）'),
    )
  }

  if (checkTarget.status === 'READY' && checkTarget.evidence_digest !== null) {
    const trigger =
      task.status === 'PAUSED'
        ? 'ReconcilePrReady'
        : task.status === 'READY'
          ? 'ReconcilePrReady'
          : task.status === 'PR_CHECKS_FAILED'
            ? 'ChecksPassed'
            : 'PolicyReevalRequeueMerge'
    assertManagedTicketStatusTransition(task.status, 'PR_READY', trigger, {
      allowSameNonTerminal: true,
    })
    const restored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
      taskId: task.id,
      headSha: checkTarget.head_sha,
      diffDigest: checkTarget.diff_digest,
      now,
      extraHandoffPatch: input.extraHandoffPatch,
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PR_READY',
           current_stage='land',
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           control_generation=$2,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           max_attempts=COALESCE($5, max_attempts),
           handoff=(($3::jsonb - 'tianwen_failover' - 'active_writer' - 'infra_backoff' - 'repeated_failure' - 'execute_checkpoint')
             #- '{supervision,lease_expiry}' #- '{supervision,technical_rejection}' #- '{supervision,active_rescue}'),
           updated_at=$4
       WHERE id=$1`,
      [
        task.id,
        nextGeneration,
        JSON.stringify(restored.cleanedHandoff),
        now,
        input.extendedMaxAttempts ?? null,
      ],
    )
    const rebound = await rebindCheckTargetPermitIfNeededInTx(
      c,
      {
        ...task,
        status: 'PR_READY',
        control_generation: nextGeneration,
        last_error: null,
      },
      checkTarget,
      now,
    )
    if (!(await checkAuthorizationAvailable(c, rebound.target, nextGeneration, now))) {
      return err(
        makeError(
          'PERMISSION_DENIED',
          '当前仓库委托授权仍不可用或已撤销，无法恢复 PR_READY 检查证据',
        ),
      )
    }
    await moveWorkflowNodeAndSyncInTx(c, task.id, 'PR_READY', null, now)
    return ok({ taskStatus: 'PR_READY', target: rebound.target })
  }

  const checkTrigger =
    task.status === 'PR_CHECKS_FAILED' || task.status === 'READY'
      ? 'ManualReobserve'
      : 'SupervisorReobserve'
  assertManagedTicketStatusTransition(task.status, 'CHECKING', checkTrigger, {
    allowSameNonTerminal: true,
  })
  await c.query(
    `UPDATE managed_ticket_task
     SET status='CHECKING',
         current_stage='land',
         pending_decision_id=NULL,
         pending_decision_revision=NULL,
         control_generation=$2,
         lease_token=NULL,
         lease_until=NULL,
         last_error=NULL,
         max_attempts=COALESCE($4, max_attempts),
         updated_at=$3
     WHERE id=$1`,
    [task.id, nextGeneration, now, input.extendedMaxAttempts ?? null],
  )
  const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
    task: {
      ...task,
      status: 'CHECKING',
      control_generation: nextGeneration,
      last_error: null,
    },
    target: checkTarget,
    now,
    allowRefreshExhaustedWindow: true,
    decisionBinding: input.decisionBinding,
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    extraHandoffPatch: input.extraHandoffPatch,
  })
  if (!rearmed.ok) {
    return err(
      makeError(
        rearmed.error.kind,
        rearmed.error.kind === 'PERMISSION_DENIED'
          ? '当前仓库委托授权仍不可用或已撤销，无法重新观测 PR checks；请先恢复授权策略或选择返工修复'
          : rearmed.error.detail,
      ),
    )
  }
  await c.query(
    `UPDATE managed_ticket_task
     SET handoff=(($2::jsonb - 'tianwen_failover' - 'active_writer' - 'infra_backoff' - 'repeated_failure' - 'execute_checkpoint')
       #- '{supervision,lease_expiry}' #- '{supervision,technical_rejection}' #- '{supervision,active_rescue}')
     WHERE id=$1`,
    [task.id, JSON.stringify(rearmed.value.evidenceRestored.cleanedHandoff)],
  )
  await syncWorkflowOnTaskResumeInTx(c, task.id, now)
  await moveWorkflowNodeAndSyncInTx(c, task.id, 'WAITING_GATEWAY', null, now)
  return ok({ taskStatus: 'CHECKING', target: rearmed.value.target })
}
