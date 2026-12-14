import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  enqueueManagedTicketWriteback,
  type ManagedPrGovernanceWritebackContext,
} from '../issue-writeback.js'
import { blockPendingActionsInTx } from './action-control.js'
import {
  deriveRepoExplicitMaxAttempts,
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
} from './adaptive-rescue-policy.js'
import {
  readRootWorkflowBudgetUsageInTx,
  readTaskAvailableEvidence,
  readTaskObservedFacts,
} from './budget-evidence.js'
import {
  acceptDecision,
  type DecisionAcceptanceControl,
  type DecisionBudgetUsage,
  evaluateDeterministicDecisionFulfillment,
  recheckDecisionAuthority,
  type VerifiedObservedFact,
} from './decision-acceptor.js'
import {
  decisionRequestDigest,
  validateDecisionRequest,
  validateDecisionResolution,
  validateTianwenProposal,
} from './decision-protocol.js'
import {
  currentPolicies,
  type DecisionOptionControlEffect,
  type DecisionOptionLike,
  decisionContinues,
  decisionsForProject,
  isStopDecisionOption,
  asKeelError as keelError,
  listDelegationPolicies,
  listDelegationPoliciesInTx,
  listProjectDecisions,
  lockDecisionScope,
  optionContinues,
  publishDelegationPolicy,
  recordDelegationPolicy,
  recordProjectDecision,
  recordProjectDecisionInTx,
  revokeDelegationPolicy,
  revokeProjectDecision,
  parseDecisionTimestamp as timestamp,
} from './policy-store.js'
import {
  buildCleanOwnerEscalationSpec,
  type CleanOwnerOptionSpec,
  isInternalSupervisoryMenuOptions,
} from './supervisor-handoff.js'
import { applyApprovedScopeExpansionInTx } from './ticket-scope.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'

export {
  currentPolicies,
  type DecisionOptionControlEffect,
  type DecisionOptionLike,
  decisionContinues,
  decisionsForProject,
  isStopDecisionOption,
  listDelegationPolicies,
  listDelegationPoliciesInTx,
  listProjectDecisions,
  optionContinues,
  publishDelegationPolicy,
  recordDelegationPolicy,
  recordProjectDecision,
  recordProjectDecisionInTx,
  revokeDelegationPolicy,
  revokeProjectDecision,
}

const TIANWEN_ACTOR_ID = 'tianwen-service'
export const CHECK_REOBSERVATION_CATEGORY = 'check_reobservation'

const REQUEST_JSON = `jsonb_strip_nulls(to_jsonb(r)) AS body
  FROM (
    SELECT id, revision, '1.0'::text AS schema_version, idempotency_key,
      project_id, repo_id, task_id,
      managed_ticket_task_id,
      node_id, attempt_id, decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status,
      CASE
        WHEN expires_at IS NULL THEN NULL
        ELSE to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS expires_at,
      created_at
    FROM managed_decision_request
  ) r`

async function requestBody(
  c: PoolClient,
  id: string,
  revision: number,
): Promise<DecisionRequest | null> {
  const row = await c.query<{ body: unknown }>(
    `SELECT ${REQUEST_JSON} WHERE r.id=$1 AND r.revision=$2`,
    [id, revision],
  )
  return (row.rows[0]?.body as DecisionRequest | undefined) ?? null
}

export async function getDecisionRequest(
  id: string,
  revision: number,
  client?: PoolClient,
): Promise<DecisionRequest | null> {
  const run = (c: PoolClient): Promise<DecisionRequest | null> => requestBody(c, id, revision)
  return client === undefined ? asRole('keel_control', run) : run(client)
}

function optionList(
  options: readonly string[],
  optionSpecs?: readonly DecisionOptionLike[],
): DecisionRequest['options'] {
  if (optionSpecs !== undefined) {
    return optionSpecs.map((spec, index) => ({
      id: `option-${index + 1}`,
      text: spec.text,
      ...(spec.control_effect === undefined ? {} : { control_effect: spec.control_effect }),
    })) as unknown as DecisionRequest['options']
  }
  return options.map((text, index) => ({
    id: `option-${index + 1}`,
    text,
  })) as unknown as DecisionRequest['options']
}

export async function submitTianwenProposal(
  requestId: string,
  revision: number,
  proposal: TianwenProposal,
  now: string,
): Promise<Result<string>> {
  return asRole('keel_control', (c) =>
    submitTianwenProposalInTx(c, requestId, revision, proposal, now),
  )
}

export async function submitTianwenProposalInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  proposal: TianwenProposal,
  now: string,
): Promise<Result<string>> {
  const checked = validateTianwenProposal(proposal)
  if (!checked.ok) return checked
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '提交时间不是合法时间'))
  const request = await requestBody(c, requestId, revision)
  if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
  if (request.status !== 'OPEN' && request.status !== 'PROCESSING')
    return err(makeError('CONFLICT', 'decision request 已结束'))
  if (proposal.request_id !== requestId || proposal.request_revision !== revision)
    return err(makeError('CONFLICT', '提案 request revision 不匹配'))
  if (
    proposal.input_digest !== request.input_digest ||
    decisionRequestDigest(request) !== request.input_digest
  )
    return err(makeError('CONFLICT', '提案 input digest 不匹配'))
  const nowMs = timestamp(now)
  if (
    request.expires_at !== undefined &&
    nowMs !== null &&
    nowMs >= (timestamp(request.expires_at) ?? Number.NEGATIVE_INFINITY)
  )
    return err(makeError('CONFLICT', 'decision request 已过期'))
  const id = randomUUID()
  await c.query(
    `INSERT INTO managed_tianwen_proposal(
      id, request_id, request_revision, input_digest, payload, actor_type,
      source, created_at
    ) VALUES($1,$2,$3,$4,$5::jsonb,'tianwen','model_proposal',$6)`,
    [id, requestId, revision, proposal.input_digest, JSON.stringify(proposal), now],
  )
  return ok(id)
}

async function acceptanceEvidenceForRequest(
  c: PoolClient,
  request: DecisionRequest,
  now?: string,
): Promise<{
  readonly observed_facts: readonly VerifiedObservedFact[]
  readonly budget_usage?: DecisionBudgetUsage
  readonly available_evidence?: readonly string[]
}> {
  if (request.managed_ticket_task_id === undefined) return { observed_facts: [] }
  const taskId = request.managed_ticket_task_id
  const [observed_facts, rootUsage, available_evidence] = await Promise.all([
    readTaskObservedFacts(c, taskId, request.project_id),
    readRootWorkflowBudgetUsageInTx(c, { taskId, ...(now === undefined ? {} : { now }) }),
    readTaskAvailableEvidence(c, { taskId }),
  ])
  return {
    observed_facts,
    budget_usage: {
      attempts: rootUsage.knownAttempts,
      tokens: rootUsage.tokens,
      cost_usd: rootUsage.costUsd,
    },
    available_evidence,
  }
}

async function controlForRequest(
  c: PoolClient,
  request: DecisionRequest,
  policies: Awaited<ReturnType<typeof currentPolicies>>,
  now: string,
  options?: { readonly forRecheck?: boolean },
): Promise<DecisionAcceptanceControl> {
  if (request.managed_ticket_task_id !== undefined) {
    const task = (
      await c.query<{
        status: string
        attempts: number
        max_attempts: number
        repo_id: string
      }>(
        'SELECT status, attempts, max_attempts, repo_id FROM managed_ticket_task WHERE id=$1 FOR SHARE',
        [request.managed_ticket_task_id],
      )
    ).rows[0]
    if (task === undefined) throw new Error('decision request 引用的 managed ticket task 不存在')
    const repoRow = (
      await c.query<{ autonomy_preset: string }>('SELECT autonomy_preset FROM repo WHERE id=$1', [
        task.repo_id,
      ])
    ).rows[0]
    const highAutonomy = repoRow?.autonomy_preset === 'high_autonomy'
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
      taskId: request.managed_ticket_task_id,
      now,
    })
    const ownerCaps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
    })
    const gate = evaluateOwnerBudgetGate(
      options?.forRecheck === true &&
        ownerCaps.explicitMaxAttempts !== undefined &&
        ownerCaps.explicitMaxAttempts !== null
        ? { ...ownerCaps, explicitMaxAttempts: ownerCaps.explicitMaxAttempts + 1 }
        : ownerCaps,
      rootUsage,
      now,
    )
    const ownerAllowsBudget = !gate.exhausted
    const sliceOrHighAutonomyAvailable =
      highAutonomy ||
      (options?.forRecheck === true
        ? task.attempts <= task.max_attempts
        : task.attempts < task.max_attempts)
    return {
      state: task.status === 'CANCELLED' ? 'cancelled' : 'active',
      task_active: !['DONE', 'FAILED', 'CANCELLED'].includes(task.status),
      budget_available: ownerAllowsBudget && sliceOrHighAutonomyAvailable,
    }
  }
  return { state: 'paused', task_active: false, budget_available: false }
}

async function proposalBody(
  c: PoolClient,
  proposalId: string,
  requestId: string,
  revision: number,
): Promise<TianwenProposal | null> {
  const row = (
    await c.query<{ payload: unknown; actor_type: string; source: string; input_digest: string }>(
      `SELECT payload, actor_type, source, input_digest
       FROM managed_tianwen_proposal
       WHERE id=$1 AND request_id=$2 AND request_revision=$3`,
      [proposalId, requestId, revision],
    )
  ).rows[0]
  if (row === undefined) return null
  if (row.actor_type !== 'tianwen' || row.source !== 'model_proposal')
    throw makeError('PERMISSION_DENIED', '提案 actor/source 不是可信天问来源')
  return row.payload as TianwenProposal
}

export async function resolveTianwenProposal(
  requestId: string,
  revision: number,
  proposalId: string,
  resolutionId: string,
  now: string,
): Promise<Result<DecisionResolution>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))
  return asRole('keel_control', (c) =>
    resolveTianwenProposalInTx(c, requestId, revision, proposalId, resolutionId, now),
  )
}

async function maybeExtendHighAutonomyAttemptsInTx(
  c: PoolClient,
  taskId: string,
  policies: Awaited<ReturnType<typeof currentPolicies>>,
  now: string,
): Promise<void> {
  const taskSlice = (
    await c.query<{ attempts: number; max_attempts: number; repo_id: string }>(
      'SELECT attempts, max_attempts, repo_id FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
      [taskId],
    )
  ).rows[0]
  if (taskSlice === undefined || taskSlice.attempts < taskSlice.max_attempts) return
  const repoRow = (
    await c.query<{ autonomy_preset: string }>('SELECT autonomy_preset FROM repo WHERE id=$1', [
      taskSlice.repo_id,
    ])
  ).rows[0]
  if (repoRow?.autonomy_preset !== 'high_autonomy') return
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId,
    now,
  })
  const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(policies, now)
  const remainingExplicit =
    explicitMaxAttempts === null ? null : explicitMaxAttempts - rootUsage.knownAttempts
  if (remainingExplicit !== null && remainingExplicit <= 0) return
  const desired = Math.max(taskSlice.max_attempts, taskSlice.attempts + 4)
  const nextMaxAttempts =
    remainingExplicit === null ? desired : Math.min(desired, taskSlice.attempts + remainingExplicit)
  if (nextMaxAttempts > taskSlice.max_attempts) {
    await c.query('UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1', [
      taskId,
      nextMaxAttempts,
    ])
  }
}

export async function resolveTianwenProposalInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  proposalId: string,
  resolutionId: string,
  now: string,
  options?: { readonly allowConservativeUnobservableBudget?: boolean },
): Promise<Result<DecisionResolution>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))
  const lockedRequest = await c.query(
    'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
    [requestId, revision],
  )
  if (lockedRequest.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
  const request = await requestBody(c, requestId, revision)
  if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
  if (request.status !== 'OPEN' && request.status !== 'PROCESSING')
    return err(makeError('CONFLICT', 'decision request 已有终态决议'))
  const proposal = await proposalBody(c, proposalId, requestId, revision)
  if (proposal === null) return err(makeError('NOT_FOUND', '找不到天问提案'))
  const checkedProposal = validateTianwenProposal(proposal)
  if (!checkedProposal.ok) return checkedProposal
  await lockDecisionScope(c, request.project_id)
  const decisions = await decisionsForProject(c, request.project_id)
  const policies = await currentPolicies(c, request.project_id)
  const control = await controlForRequest(c, request, policies, now)
  const evidence = await acceptanceEvidenceForRequest(c, request, now)
  const accepted = acceptDecision({
    request,
    proposal,
    resolution_id: resolutionId,
    now,
    authenticated_caller: {
      actor_type: 'tianwen',
      authenticated_id: TIANWEN_ACTOR_ID,
      source: 'model_proposal',
    },
    decisions,
    policies,
    ...evidence,
    ...(options?.allowConservativeUnobservableBudget === true
      ? { allow_conservative_unobservable_budget: true }
      : {}),
    control,
  })
  if (!accepted.ok) return accepted
  const resolution = accepted.value
  const inserted = await c.query<{ id: string }>(
    `INSERT INTO managed_decision_resolution(
      id, request_id, request_revision, input_digest, disposition,
      answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
      authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
      delegation_policy_version, context_digest, resolved_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,
      $13::jsonb,$14,$15,$16,$17,$18
    ) ON CONFLICT (request_id, request_revision) DO NOTHING
    RETURNING id`,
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
      resolution.memory_epoch ?? null,
      resolution.delegation_policy_id ?? null,
      resolution.delegation_policy_version ?? null,
      resolution.context_digest,
      resolution.resolved_at,
    ],
  )
  if (inserted.rowCount !== 1)
    return err(makeError('CONFLICT', '同一 request revision 已有其他决议'))
  const nextStatus =
    resolution.disposition === 'delegated' || resolution.disposition === 'human_confirmed'
      ? 'RESOLVED'
      : 'WAITING_HUMAN'
  const updated = await c.query(
    `UPDATE managed_decision_request SET status=$3, updated_at=$4
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [requestId, revision, nextStatus, now],
  )
  if (updated.rowCount !== 1) throw new Error('decision request CAS update failed')
  if (
    nextStatus === 'RESOLVED' &&
    resolution.disposition === 'delegated' &&
    request.managed_ticket_task_id !== undefined
  ) {
    await maybeExtendHighAutonomyAttemptsInTx(c, request.managed_ticket_task_id, policies, now)
  }
  if (
    nextStatus === 'WAITING_HUMAN' &&
    request.managed_ticket_task_id !== undefined &&
    !isInternalSupervisoryMenuOptions(request.options)
  ) {
    await enqueueManagedTicketWriteback(c, {
      ticketTaskId: request.managed_ticket_task_id,
      event: 'waiting_human',
      now,
      requestId: request.id,
      revision: request.revision,
      question: request.question,
      options: request.options.map((o) => o.text),
      rationale: resolution.rationale,
    })
  }
  return ok(resolution)
}

export async function readDecisionResolution(
  requestId: string,
  revision: number,
  client?: PoolClient,
): Promise<DecisionResolution | null> {
  const run = (c: PoolClient) =>
    c.query<{ body: unknown }>(
      `SELECT jsonb_strip_nulls(to_jsonb(r)) AS body
       FROM (
         SELECT id, '1.0'::text AS schema_version, request_id, request_revision,
           input_digest, disposition, answer_option_id, answer, rationale,
           evidence_grade, basis_refs, actor, authority_refs, validity_conditions,
           memory_epoch, delegation_policy_id, delegation_policy_version,
           context_digest, resolved_at
         FROM managed_decision_resolution
         WHERE request_id=$1 AND request_revision=$2
       ) r`,
      [requestId, revision],
    )
  const row = await (client === undefined ? asRole('keel_control', run) : run(client))
  const body = row.rows[0]?.body
  if (body === undefined) return null
  const checked = validateDecisionResolution(body)
  if (!checked.ok) throw new Error(checked.error.detail)
  return checked.value
}

export async function recheckTicketDecisionAuthority(
  taskId: string,
  reference: {
    readonly request_id: string
    readonly request_revision: number
    readonly resolution_id: string
    readonly digest: string
  },
  now: string,
  client?: PoolClient,
): Promise<boolean> {
  const resolution = await readDecisionResolution(
    reference.request_id,
    reference.request_revision,
    client,
  )
  if (
    resolution === null ||
    resolution.id !== reference.resolution_id ||
    resolution.context_digest !== reference.digest
  )
    return false
  const run = async (c: PoolClient): Promise<boolean> => {
    const request = await requestBody(c, reference.request_id, reference.request_revision)
    if (request?.status !== 'RESOLVED' || request.managed_ticket_task_id !== taskId) return false
    if (request.expires_at !== undefined && Date.parse(request.expires_at) <= Date.parse(now))
      return false
    if (resolution.disposition === 'human_confirmed') return true
    if (resolution.disposition !== 'delegated') return false
    const recheckPolicies = await currentPolicies(c, request.project_id)
    const evidence = await acceptanceEvidenceForRequest(c, request, now)
    if (resolution.actor.type === 'policy') {
      const deterministic = evaluateDeterministicDecisionFulfillment({
        request,
        resolution_id: resolution.id,
        now,
        decisions: await decisionsForProject(c, request.project_id),
        policies: recheckPolicies,
        ...evidence,
        control: await controlForRequest(c, request, recheckPolicies, now, { forRecheck: true }),
        forRecheck: true,
      })
      return (
        deterministic.ok &&
        deterministic.value !== null &&
        deterministic.value.disposition === 'delegated' &&
        deterministic.value.answer_option_id === resolution.answer_option_id
      )
    }
    const original = await c.query<{ proposal: TianwenProposal }>(
      `SELECT payload->'proposal' AS proposal FROM managed_ticket_event
       WHERE task_id=$1 AND type='ManagedTicketDecisionDelegated'
         AND payload->'resolution'->>'id'=$2`,
      [taskId, resolution.id],
    )
    let proposal = original.rows[0]?.proposal
    if (original.rowCount !== 1 || proposal === undefined) {
      const storedProposal = await c.query<{ payload: TianwenProposal }>(
        `SELECT payload FROM managed_tianwen_proposal
         WHERE request_id=$1 AND request_revision=$2
           AND actor_type='tianwen' AND source='model_proposal'
         ORDER BY created_at DESC LIMIT 1`,
        [request.id, request.revision],
      )
      proposal = storedProposal.rows[0]?.payload
    }
    if (proposal === undefined) return false
    const checked = recheckDecisionAuthority({
      request,
      proposal,
      resolution_id: resolution.id,
      now,
      authenticated_caller: {
        actor_type: resolution.actor.type,
        authenticated_id: resolution.actor.authenticated_id,
        source: 'model_proposal',
      },
      decisions: await decisionsForProject(c, request.project_id),
      policies: recheckPolicies,
      ...evidence,
      control: await controlForRequest(c, request, recheckPolicies, now, { forRecheck: true }),
    })
    return (
      checked.ok &&
      checked.value.disposition === 'delegated' &&
      checked.value.answer_option_id === resolution.answer_option_id
    )
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

async function insertDecisionRequestRevisionInTx(
  c: PoolClient,
  next: DecisionRequest,
): Promise<void> {
  await c.query(
    `INSERT INTO managed_decision_request(
      id, revision, idempotency_key, project_id, repo_id,
      managed_ticket_task_id, node_id, attempt_id,
      decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at, updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,
      $15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$23
    )`,
    [
      next.id,
      next.revision,
      next.idempotency_key,
      next.project_id,
      next.repo_id,
      next.managed_ticket_task_id ?? null,
      next.node_id ?? null,
      next.attempt_id ?? null,
      next.decision_key,
      next.kind,
      next.question,
      JSON.stringify(next.options),
      next.suggested_option_id ?? null,
      JSON.stringify(next.constraints),
      JSON.stringify(next.missing_information),
      JSON.stringify(next.impact),
      next.action_category,
      next.workflow_digest ?? null,
      next.observed_memory_epoch ?? null,
      next.input_digest,
      next.status,
      next.expires_at ?? null,
      next.created_at,
    ],
  )
}

export type StageDecisionRecheckResult =
  | { readonly invalidated: false }
  | {
      readonly invalidated: true
      readonly requestId: string
      readonly revision: number
    }

/**
 * 阶段执行前重验当前阶段关联的已委派决议权限；若期间决定/策略被撤销或出现冲突，
 * 将旧 revision 标为 `SUPERSEDED`，打开 `revision + 1` 并把任务转回 `WAITING_HUMAN`。
 */
export async function recheckAndReopenInvalidatedStageDecisionsInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly stage: string
    readonly claimToken: string
    readonly now: string
  },
): Promise<StageDecisionRecheckResult> {
  const candidates = await c.query<{
    request_id: string
    request_revision: number
    resolution_id: string
    digest: string
  }>(
    `SELECT r.id AS request_id, r.revision AS request_revision,
       res.id AS resolution_id, res.context_digest AS digest
     FROM managed_decision_request r
     JOIN managed_decision_resolution res
       ON res.request_id=r.id AND res.request_revision=r.revision
     WHERE r.managed_ticket_task_id=$1
       AND r.status='RESOLVED'
       AND r.action_category <> 'supervisor_recovery'
       AND res.disposition='delegated'
       AND (r.node_id IS NULL OR r.node_id=$2 OR r.node_id=$3)
     ORDER BY r.created_at DESC, r.revision DESC`,
    [input.taskId, `${input.taskId}:${input.stage}`, input.stage],
  )
  for (const row of candidates.rows) {
    const valid = await recheckTicketDecisionAuthority(input.taskId, row, input.now, c)
    if (valid) continue
    const lockedReq = await c.query(
      `SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 AND status='RESOLVED' FOR UPDATE`,
      [row.request_id, row.request_revision],
    )
    if (lockedReq.rowCount !== 1) return { invalidated: false }
    const current = await requestBody(c, row.request_id, row.request_revision)
    if (current === null || current.status !== 'RESOLVED') return { invalidated: false }
    const lockedTask = (
      await c.query<{ readonly status: 'RUNNING' }>(
        `SELECT status FROM managed_ticket_task
         WHERE id=$1 AND status='RUNNING' AND lease_token=$2 FOR UPDATE`,
        [input.taskId, input.claimToken],
      )
    ).rows[0]
    if (lockedTask === undefined) return { invalidated: false }

    const nextRevision = current.revision + 1
    const nextDraft: DecisionRequest = {
      ...current,
      revision: nextRevision,
      idempotency_key: `managed-decision:${current.id}:r${nextRevision}`,
      status: 'PROCESSING',
      created_at: input.now,
    }
    const next: DecisionRequest = {
      ...nextDraft,
      input_digest: decisionRequestDigest(nextDraft),
    }
    const checked = validateDecisionRequest(next)
    if (!checked.ok) throw checked.error

    await c.query(
      `UPDATE managed_decision_request SET status='SUPERSEDED',updated_at=$3
       WHERE id=$1 AND revision=$2 AND status='RESOLVED'`,
      [current.id, current.revision, input.now],
    )
    await insertDecisionRequestRevisionInTx(c, next)
    assertManagedTicketStatusTransition(lockedTask.status, 'WAITING_HUMAN', 'NeedDecision')
    await c.query(
      `UPDATE managed_ticket_task
       SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
           last_error='DECISION_AUTHORITY_INVALIDATED', lease_token=NULL, lease_until=NULL,
           handoff=COALESCE(handoff, '{}'::jsonb) - 'last_decision', updated_at=$4
       WHERE id=$1`,
      [input.taskId, next.id, next.revision, input.now],
    )
    await ticketEvent(
      c,
      input.taskId,
      'ManagedTicketDecisionAuthorityInvalidated',
      {
        stage: input.stage,
        requestId: current.id,
        priorRevision: current.revision,
        newRevision: next.revision,
        resolutionId: row.resolution_id,
      },
      input.now,
    )
    await ticketEvent(
      c,
      input.taskId,
      'ManagedTicketDecisionRequested',
      {
        stage: input.stage,
        requestId: next.id,
        requestRevision: next.revision,
        code: 'DECISION_AUTHORITY_INVALIDATED',
        question: next.question,
        options: next.options.map((o) => o.text),
      },
      input.now,
    )
    return { invalidated: true, requestId: next.id, revision: next.revision }
  }
  return { invalidated: false }
}

async function resolutionDisposition(
  c: PoolClient,
  requestId: string,
  revision: number,
): Promise<DecisionResolution['disposition'] | null> {
  const row = await c.query<{ disposition: DecisionResolution['disposition'] }>(
    `SELECT disposition FROM managed_decision_resolution
     WHERE request_id=$1 AND request_revision=$2`,
    [requestId, revision],
  )
  return row.rows[0]?.disposition ?? null
}

async function insertHumanResolution(
  c: PoolClient,
  request: DecisionRequest,
  option: DecisionRequest['options'][number],
  answer: string,
  now: string,
  rationale = '本机操作员以精确选项答复并覆盖自动决定',
  authenticatedId = 'local-operator',
): Promise<DecisionResolution> {
  const safeActorId = authenticatedId.trim() || 'local-operator'
  const resolution: DecisionResolution = {
    schema_version: '1.0',
    id: randomUUID(),
    request_id: request.id,
    request_revision: request.revision,
    input_digest: request.input_digest,
    disposition: 'human_confirmed',
    answer_option_id: option.id,
    answer,
    rationale,
    evidence_grade: 'E3',
    basis_refs: [],
    actor: { type: 'human', authenticated_id: safeActorId },
    authority_refs: [],
    validity_conditions: ['human answer recorded through the local operator entrypoint'],
    ...(request.observed_memory_epoch === undefined
      ? {}
      : { memory_epoch: request.observed_memory_epoch }),
    context_digest: sha256CanonicalJson({
      request_id: request.id,
      request_revision: request.revision,
      input_digest: request.input_digest,
      answer_option_id: option.id,
      answer,
      actor: `human:${safeActorId}`,
      now,
    }),
    resolved_at: now,
  }
  const checked = validateDecisionResolution(resolution)
  if (!checked.ok) throw checked.error
  await c.query(
    `INSERT INTO managed_decision_resolution(
      id, request_id, request_revision, input_digest, disposition,
      answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
      authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
      delegation_policy_version, context_digest, resolved_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,
      $13::jsonb,$14,$15,$16,$17,$18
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
      resolution.memory_epoch ?? null,
      null,
      null,
      resolution.context_digest,
      resolution.resolved_at,
    ],
  )
  const updated = await c.query(
    `UPDATE managed_decision_request SET status='RESOLVED',updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
    [request.id, request.revision, now],
  )
  if (updated.rowCount !== 1) throw makeError('CONFLICT', 'decision request 已不是可答复状态')
  return resolution
}

export async function resolveDecisionRequestByHumanInTx(
  c: PoolClient,
  input: {
    readonly requestId: string
    readonly revision: number
    readonly optionIndex?: number
    readonly optionId?: string
    readonly rationale: string
    readonly actorId?: string
    readonly now: string
  },
): Promise<DecisionResolution> {
  const locked = await c.query(
    'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
    [input.requestId, input.revision],
  )
  if (locked.rowCount !== 1) throw makeError('NOT_FOUND', '找不到 decision request')
  const request = await requestBody(c, input.requestId, input.revision)
  if (request === null) throw makeError('NOT_FOUND', '找不到 decision request')
  if (!['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(request.status)) {
    throw makeError('CONFLICT', `decision request 当前是 ${request.status}，不可写入人工裁决`)
  }
  const option =
    input.optionId !== undefined
      ? request.options.find((entry) => entry.id === input.optionId)
      : request.options[input.optionIndex ?? 0]
  if (option === undefined) throw makeError('SCHEMA_VIOLATION', '裁决选项不在请求选项内')
  const existing = await resolutionDisposition(c, request.id, request.revision)
  const target = existing === null ? request : await supersedeRequest(c, request, input.now)
  return insertHumanResolution(
    c,
    target,
    option,
    option.text,
    input.now,
    input.rationale,
    input.actorId,
  )
}

export async function resolveCheckReobservationDecision(
  c: PoolClient,
  input: {
    readonly requestId: string
    readonly revision: number
    readonly taskId: string
    readonly decisionKey: string
    readonly optionId: string
    readonly now: string
  },
): Promise<DecisionResolution> {
  const locked = await c.query(
    'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE NOWAIT',
    [input.requestId, input.revision],
  )
  if (locked.rowCount !== 1) throw makeError('NOT_FOUND', '找不到 check 恢复决定版本')
  const request = await requestBody(c, input.requestId, input.revision)
  if (
    request?.status !== 'WAITING_HUMAN' ||
    request.managed_ticket_task_id !== input.taskId ||
    request.action_category !== CHECK_REOBSERVATION_CATEGORY ||
    request.decision_key !== input.decisionKey ||
    (request.expires_at !== undefined && Date.parse(request.expires_at) <= Date.parse(input.now))
  )
    throw makeError('CONFLICT', 'check 恢复决定与当前失败记录不匹配或已结算')
  const option = request.options.find((entry) => entry.id === input.optionId)
  if (option === undefined) throw makeError('SCHEMA_VIOLATION', '答案不在 check 恢复选项内')
  return insertHumanResolution(c, request, option, option.text, input.now)
}

async function supersedeRequest(
  c: PoolClient,
  current: DecisionRequest,
  now: string,
): Promise<DecisionRequest> {
  const revision = current.revision + 1
  const next: DecisionRequest = {
    ...current,
    revision,
    idempotency_key: `managed-decision:${current.id}:r${revision}`,
    status: 'OPEN',
    created_at: now,
  }
  await c.query(
    `UPDATE managed_decision_request SET status='SUPERSEDED',updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN','RESOLVED')`,
    [current.id, current.revision, now],
  )
  await c.query(
    `INSERT INTO managed_decision_request(
      id, revision, idempotency_key, project_id, repo_id,
      managed_ticket_task_id, node_id, attempt_id,
      decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at, updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,
      $15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$23
    )`,
    [
      next.id,
      next.revision,
      next.idempotency_key,
      next.project_id,
      next.repo_id,
      next.managed_ticket_task_id ?? null,
      next.node_id ?? null,
      next.attempt_id ?? null,
      next.decision_key,
      next.kind,
      next.question,
      JSON.stringify(next.options),
      next.suggested_option_id ?? null,
      JSON.stringify(next.constraints),
      JSON.stringify(next.missing_information),
      JSON.stringify(next.impact),
      next.action_category,
      next.workflow_digest ?? null,
      next.observed_memory_epoch ?? null,
      next.input_digest,
      next.status,
      next.expires_at ?? null,
      next.created_at,
    ],
  )
  return next
}

/**
 * 将包含天问内部恢复菜单的请求版本标记为 `SUPERSEDED`，生成面向所有者的干净 AskFirst 新版本。
 */
export async function supersedeForOwnerEscalationInTx(
  c: PoolClient,
  input: {
    readonly current: DecisionRequest
    readonly question: string
    readonly options: readonly string[]
    readonly optionSpecs?: readonly CleanOwnerOptionSpec[]
    readonly kind?: DecisionRequest['kind']
    readonly actionCategory?: string
    readonly whyOwnerNeeded?: string
    readonly now: string
  },
): Promise<DecisionRequest> {
  const revision = input.current.revision + 1
  const cleanOptions = optionList(input.options, input.optionSpecs)
  const nextKind = input.kind ?? input.current.kind
  const nextCategory = input.actionCategory ?? input.current.action_category
  const nextMissing = input.whyOwnerNeeded
    ? [input.whyOwnerNeeded]
    : [...input.current.missing_information]
  const nextDraft: DecisionRequest = {
    ...input.current,
    revision,
    idempotency_key: `managed-decision:${input.current.id}:r${revision}`,
    kind: nextKind,
    question: input.question,
    options: cleanOptions,
    missing_information: nextMissing,
    action_category: nextCategory,
    status: 'PROCESSING',
    created_at: input.now,
  }
  const normalizedDraft = {
    ...nextDraft,
    input_digest: decisionRequestDigest(nextDraft),
  }
  await c.query(
    `UPDATE managed_decision_request SET status='SUPERSEDED',updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN','RESOLVED')`,
    [input.current.id, input.current.revision, input.now],
  )
  await c.query(
    `INSERT INTO managed_decision_request(
      id, revision, idempotency_key, project_id, repo_id,
      managed_ticket_task_id, node_id, attempt_id,
      decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at, updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,
      $15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$23
    )`,
    [
      normalizedDraft.id,
      normalizedDraft.revision,
      normalizedDraft.idempotency_key,
      normalizedDraft.project_id,
      normalizedDraft.repo_id,
      normalizedDraft.managed_ticket_task_id ?? null,
      normalizedDraft.node_id ?? null,
      normalizedDraft.attempt_id ?? null,
      normalizedDraft.decision_key,
      normalizedDraft.kind,
      normalizedDraft.question,
      JSON.stringify(normalizedDraft.options),
      null,
      JSON.stringify(normalizedDraft.constraints),
      JSON.stringify(normalizedDraft.missing_information),
      JSON.stringify(normalizedDraft.impact),
      normalizedDraft.action_category,
      normalizedDraft.workflow_digest ?? null,
      normalizedDraft.observed_memory_epoch ?? null,
      normalizedDraft.input_digest,
      normalizedDraft.status,
      normalizedDraft.expires_at ?? null,
      normalizedDraft.created_at,
    ],
  )
  const persisted = await requestBody(c, normalizedDraft.id, normalizedDraft.revision)
  if (persisted === null) throw makeError('NOT_FOUND', '所有者升级 decision request 无法回读')
  return persisted
}

export interface ManagedTicketDecisionInput {
  readonly task_id: string
  readonly repo_id: string
  readonly stage: string
  readonly attempt: number
  readonly decision_key: string
  readonly kind: DecisionRequest['kind']
  readonly question: string
  readonly options: readonly string[]
  readonly option_specs?: readonly DecisionOptionLike[]
  readonly action_category: string
  readonly impact: {
    readonly environment: DecisionRequest['impact']['environment']
    readonly reversibility: DecisionRequest['impact']['reversibility']
    readonly affected_resources: readonly string[]
  }
  readonly workflow_digest: string
  readonly constraints?: readonly string[]
  readonly missing_information?: readonly string[]
  readonly initial_status?: 'PROCESSING' | 'WAITING_HUMAN'
  readonly expires_at?: string | null | undefined
  readonly writeback_governance?: ManagedPrGovernanceWritebackContext
}

export const DEFAULT_TECHNICAL_DECISION_TTL_MS = 24 * 60 * 60 * 1000

const OWNER_ONLY_TTL_EXEMPT_CATEGORIES = new Set([
  'merge_pr.redline',
  'ticket.redline',
  'business_tradeoff',
  'owner_only',
  'ticket.delivery.head-drift-rejected',
])

/**
 * 为纯技术恢复或检查等待类的决策请求计算默认 24 小时失效时间；
 * owner_only / business_tradeoff / must_stop / approval / redline 永不自动设置过期时间。
 */
export function defaultTechnicalDecisionExpiresAt(input: {
  readonly kind: DecisionRequest['kind']
  readonly actionCategory: string
  readonly decisionKey?: string
  readonly mustStop?: boolean
  readonly requestedAction?: string | null
  readonly nowIso: string
  readonly ttlMs?: number
}): string | undefined {
  if (input.mustStop === true || input.requestedAction === 'merge_pr.redline') {
    return undefined
  }
  if (input.kind === 'approval') {
    return undefined
  }
  const normalizedCategory = input.actionCategory.trim().toLowerCase()
  const normalizedKey = (input.decisionKey ?? '').trim().toLowerCase()
  if (
    OWNER_ONLY_TTL_EXEMPT_CATEGORIES.has(normalizedCategory) ||
    normalizedCategory.includes('redline') ||
    normalizedCategory.includes('owner_only') ||
    normalizedCategory.includes('business_tradeoff') ||
    normalizedCategory.includes('must_stop') ||
    normalizedKey.includes('redline') ||
    normalizedKey.includes('owner_only')
  ) {
    return undefined
  }
  if (
    input.kind !== 'recovery' &&
    input.kind !== 'clarification' &&
    !normalizedCategory.startsWith('ticket.check.') &&
    !normalizedCategory.startsWith('ticket.ci.') &&
    !normalizedCategory.startsWith('ticket.verify.') &&
    !normalizedCategory.startsWith('ticket.worktree.') &&
    normalizedCategory !== 'ticket.delivery.head-drift-limit'
  ) {
    return undefined
  }
  const baseMs = Date.parse(input.nowIso)
  if (!Number.isFinite(baseMs)) return undefined
  return new Date(baseMs + (input.ttlMs ?? DEFAULT_TECHNICAL_DECISION_TTL_MS)).toISOString()
}

export async function openDecisionRequestForTicket(
  input: ManagedTicketDecisionInput,
  now: string,
  client?: PoolClient,
): Promise<Result<DecisionRequest>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', 'created_at 不是合法时间'))
  const effectiveOptionCount = input.option_specs?.length ?? input.options.length
  if (effectiveOptionCount < 2 || effectiveOptionCount > 16)
    return err(makeError('SCHEMA_VIOLATION', 'ticket decision 选项必须是 2..16 个'))
  const run = async (c: PoolClient): Promise<Result<DecisionRequest>> => {
    const idempotencyKey = `managed-ticket:${input.task_id}:${input.stage}:${input.attempt}:${input.decision_key}`
    const existing = await c.query<{ body: unknown }>(
      `SELECT ${REQUEST_JSON} WHERE r.managed_ticket_task_id=$1
       AND r.status IN ('OPEN','PROCESSING','WAITING_HUMAN')
       LIMIT 2`,
      [input.task_id],
    )
    if (existing.rows[0] !== undefined) {
      const request = existing.rows[0].body as DecisionRequest
      if (existing.rows.length !== 1 || request.idempotency_key !== idempotencyKey)
        return err(makeError('CONFLICT', 'ticket 尚有其他待决请求，不能复用为本次决策'))
      return ok(request)
    }
    const options = optionList(input.options, input.option_specs)
    const request: DecisionRequest = {
      schema_version: '1.0',
      id: randomUUID(),
      revision: 1,
      idempotency_key: idempotencyKey,
      project_id: input.repo_id,
      repo_id: input.repo_id,
      managed_ticket_task_id: input.task_id,
      node_id: `${input.task_id}:${input.stage}`,
      attempt_id: String(input.attempt),
      decision_key: input.decision_key,
      kind: input.kind,
      question: input.question,
      options,
      constraints: [...(input.constraints ?? [])],
      missing_information: [...(input.missing_information ?? [])],
      impact: input.impact as unknown as DecisionRequest['impact'],
      action_category: input.action_category,
      workflow_digest: input.workflow_digest,
      input_digest: '',
      status: input.initial_status ?? 'WAITING_HUMAN',
      ...(typeof input.expires_at === 'string' && input.expires_at.length > 0
        ? { expires_at: input.expires_at }
        : {}),
      created_at: now,
    }
    request.input_digest = decisionRequestDigest(request)
    const checked = validateDecisionRequest(request)
    if (!checked.ok) return checked
    await c.query(
      `INSERT INTO managed_decision_request(
        id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
        node_id, attempt_id, decision_key, kind, question, options,
        constraints, missing_information, impact, action_category, workflow_digest,
        input_digest, status, expires_at, created_at, updated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,
        $15::jsonb,$16,$17,$18,$19,$20,$21,$21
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
        request.status,
        request.expires_at ?? null,
        request.created_at,
      ],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff, '{}'::jsonb) - 'tianwen_failover'
       WHERE id=$1 AND handoff ? 'tianwen_failover'`,
      [input.task_id],
    )
    const persisted = await requestBody(c, request.id, request.revision)
    if (persisted === null) throw makeError('NOT_FOUND', '新建 ticket decision request 无法回读')
    if (persisted.status === 'WAITING_HUMAN') {
      await enqueueManagedTicketWriteback(c, {
        ticketTaskId: input.task_id,
        event: 'waiting_human',
        now,
        requestId: persisted.id,
        revision: persisted.revision,
        question: persisted.question,
        options: persisted.options.map((o) => o.text),
        ...(input.writeback_governance === undefined
          ? {}
          : { governanceContext: input.writeback_governance }),
      })
    }
    return ok(persisted)
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export interface ManagedTicketDecisionAnswer {
  readonly requestId: string
  readonly optionId: string
  readonly taskStatus: 'READY' | 'CANCELLED'
  readonly resolution: DecisionResolution
  readonly expandedScopePaths?: readonly string[]
}

export async function answerManagedTicketDecision(
  requestId: string,
  revision: number,
  optionId: string,
  now: string,
): Promise<Result<ManagedTicketDecisionAnswer>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '答复时间不是合法时间'))
  try {
    return await asRole('keel_control', async (c) => {
      const locked = await c.query(
        'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
        [requestId, revision],
      )
      if (locked.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
      const request = await requestBody(c, requestId, revision)
      if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
      if (request.managed_ticket_task_id === undefined)
        return err(makeError('CONFLICT', '该请求不属于 managed ticket task'))
      if (request.action_category === CHECK_REOBSERVATION_CATEGORY)
        return err(makeError('CONFLICT', 'check 恢复需通过 action-check-reobserve 答复'))
      if (request.action_category.startsWith('merge_pr.'))
        return err(makeError('CONFLICT', 'PR 阶段决策需通过 ticket-pr-decide 或 /pr-decision 处理'))
      if (request.status !== 'WAITING_HUMAN')
        return err(makeError('CONFLICT', `decision request 当前是 ${request.status}，不可人工答复`))
      const option = request.options.find((entry) => entry.id === optionId)
      if (option === undefined) return err(makeError('SCHEMA_VIOLATION', '答案不在请求选项内'))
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
      if (task.status !== 'WAITING_HUMAN')
        throw makeError('CONFLICT', `ticket task 当前是 ${task.status}，不可答复`)
      if (task.pending_decision_id !== requestId || task.pending_decision_revision !== revision)
        throw makeError('CONFLICT', 'ticket task 不在等待该决策版本')
      const mustStop = task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
      const shouldContinue = optionContinues(option, mustStop)
      const taskStatus = shouldContinue ? 'READY' : 'CANCELLED'
      const nextGeneration = Number(task.control_generation) + 1

      await c.query('SAVEPOINT keel_decision_answer')
      let target: DecisionRequest
      let resolution: DecisionResolution
      let expandedScopePaths: readonly string[] | null = null
      try {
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
        }
      } catch (error) {
        await c.query('ROLLBACK TO SAVEPOINT keel_decision_answer')
        throw error
      }

      assertManagedTicketStatusTransition(
        task.status,
        taskStatus,
        shouldContinue ? 'DecisionAccepted' : 'CancelTicket',
      )
      await c.query(
        `UPDATE managed_ticket_task SET status=$2,pending_decision_id=NULL,pending_decision_revision=NULL,
         control_generation=control_generation+1,lease_token=NULL,lease_until=NULL,
         handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,updated_at=$3 WHERE id=$1`,
        [
          request.managed_ticket_task_id,
          taskStatus,
          now,
          JSON.stringify({
            last_decision: {
              request_id: resolution.request_id,
              request_revision: resolution.request_revision,
              resolution_id: resolution.id,
              digest: resolution.context_digest,
              control_generation: nextGeneration,
              ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
            },
          }),
        ],
      )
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
      })
    })
  } catch (error) {
    const known = keelError(error)
    if (known !== null) return err(known)
    throw error
  }
}

/**
 * 人工覆盖是控制输入，不等待天问。旧 revision 保留并 SUPERSEDED，新 revision
 * 写入 human_confirmed；任何尚未开始的动作先被 BLOCKED，已开始的只记录外部边界。
 */
export async function overrideManagedTicketDecision(
  requestId: string,
  revision: number,
  optionId: string,
  reason: string,
  now: string,
): Promise<Result<ManagedTicketDecisionAnswer>> {
  if (!reason.trim()) return err(makeError('SCHEMA_VIOLATION', '覆盖理由不能为空'))
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '覆盖时间不是合法时间'))
  return asRole('keel_control', async (c) => {
    const locked = await c.query(
      'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
      [requestId, revision],
    )
    if (locked.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
    const request = await requestBody(c, requestId, revision)
    if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
    if (request.managed_ticket_task_id === undefined)
      return err(makeError('CONFLICT', '该请求不属于 managed ticket task'))
    if (request.action_category === CHECK_REOBSERVATION_CATEGORY)
      return err(makeError('CONFLICT', 'check 恢复需通过 action-check-reobserve 答复'))
    if (!['OPEN', 'PROCESSING', 'WAITING_HUMAN', 'RESOLVED'].includes(request.status))
      return err(makeError('CONFLICT', `decision request 当前是 ${request.status}，不可覆盖`))
    const option = request.options.find((entry) => entry.id === optionId)
    if (option === undefined) return err(makeError('SCHEMA_VIOLATION', '答案不在请求选项内'))
    const preview = (
      await c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
        request.managed_ticket_task_id,
      ])
    ).rows[0]
    if (preview === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    if (['DONE', 'FAILED', 'CANCELLED', 'MERGED'].includes(preview.status))
      return err(makeError('CONFLICT', `ticket task 当前是 ${preview.status}，不可覆盖`))

    let boundary: Awaited<ReturnType<typeof blockPendingActionsInTx>>
    try {
      boundary = await blockPendingActionsInTx(
        c,
        request.managed_ticket_task_id,
        `人工覆盖 ${request.id}@${request.revision}：${reason.trim()}`,
        now,
        { rejectStatuses: ['DONE', 'FAILED', 'CANCELLED', 'MERGED'] },
      )
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'kind' in error && 'detail' in error) {
        return err(error as ReturnType<typeof makeError>)
      }
      throw error
    }
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        request.managed_ticket_task_id,
      ])
    ).rows[0]
    if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    if (['DONE', 'FAILED', 'CANCELLED', 'MERGED'].includes(task.status))
      return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不可覆盖`))
    const mustStop = task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
    const shouldContinue = optionContinues(option, mustStop)
    const taskStatus = shouldContinue ? 'READY' : 'CANCELLED'
    const nextGeneration = Number(task.control_generation) + 1

    await c.query('SAVEPOINT keel_decision_override')
    let target: DecisionRequest
    let resolution: DecisionResolution
    let expandedScopePaths: readonly string[] | null = null
    try {
      await c.query(
        `UPDATE managed_ticket_stage
         SET status='FAILED',error='HUMAN_OVERRIDE',ended_at=$2
         WHERE task_id=$1 AND status='RUNNING'`,
        [request.managed_ticket_task_id, now],
      )
      target = await supersedeRequest(c, request, now)
      resolution = await insertHumanResolution(
        c,
        target,
        option,
        option.text,
        now,
        `本机操作员人工覆盖原决定：${reason.trim()}`,
      )
      if (shouldContinue) {
        const expanded = await applyApprovedScopeExpansionInTx(
          c,
          task,
          target,
          option,
          nextGeneration,
        )
        if (!expanded.ok) {
          await c.query('ROLLBACK TO SAVEPOINT keel_decision_override')
          return expanded
        }
        expandedScopePaths = expanded.value
      }
    } catch (error) {
      await c.query('ROLLBACK TO SAVEPOINT keel_decision_override')
      throw error
    }

    assertManagedTicketStatusTransition(task.status, taskStatus, undefined, {
      allowSameNonTerminal: true,
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET status=$2,control_generation=control_generation+1,
           pending_decision_id=NULL,pending_decision_revision=NULL,
           lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=$3,
           handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb
       WHERE id=$1`,
      [
        request.managed_ticket_task_id,
        taskStatus,
        now,
        JSON.stringify({
          last_decision: {
            request_id: resolution.request_id,
            request_revision: resolution.request_revision,
            resolution_id: resolution.id,
            digest: resolution.context_digest,
            control_generation: nextGeneration,
            ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
          },
        }),
      ],
    )
    const optionControlEffect = (option as DecisionOptionLike).control_effect
    await ticketEvent(
      c,
      request.managed_ticket_task_id,
      'ManagedTicketDecisionOverridden',
      {
        requestId,
        priorRevision: revision,
        newRevision: target.revision,
        optionId,
        optionText: option.text,
        ...(optionControlEffect === undefined ? {} : { controlEffect: optionControlEffect }),
        approvedContinue: shouldContinue,
        reason: reason.trim(),
        disposition: resolution.disposition,
        taskStatus,
        resolutionId: resolution.id,
        contextDigest: resolution.context_digest,
        controlGeneration: nextGeneration,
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
    })
  })
}

export async function escalateDecisionRequest(
  requestId: string,
  revision: number,
  reason: string,
  now: string,
): Promise<Result<DecisionResolution>> {
  return asRole('keel_control', (c) =>
    escalateDecisionRequestInTx(c, requestId, revision, reason, now),
  )
}

export async function escalateDecisionRequestInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  reason: string,
  now: string,
): Promise<Result<DecisionResolution>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))
  const request = await requestBody(c, requestId, revision)
  if (request === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
  const existing = await c.query<{ body: unknown }>(
    `SELECT jsonb_strip_nulls(to_jsonb(r)) AS body
     FROM (
       SELECT id, '1.0'::text AS schema_version, request_id, request_revision,
         input_digest, disposition, answer_option_id, answer, rationale,
         evidence_grade, basis_refs, actor, authority_refs, validity_conditions,
         memory_epoch, delegation_policy_id, delegation_policy_version,
         context_digest, resolved_at
       FROM managed_decision_resolution
       WHERE request_id=$1 AND request_revision=$2
     ) r`,
    [requestId, revision],
  )
  const prior = existing.rows[0]?.body
  if (prior !== undefined) return ok(prior as DecisionResolution)
  const resolution: DecisionResolution = {
    schema_version: '1.0',
    id: randomUUID(),
    request_id: request.id,
    request_revision: request.revision,
    input_digest: request.input_digest,
    disposition: 'owner_required',
    rationale: reason,
    evidence_grade: 'E0',
    basis_refs: [],
    actor: { type: 'policy', authenticated_id: 'keel.decision-acceptor' },
    authority_refs: [],
    validity_conditions: ['a human decision is required for the current request revision'],
    ...(request.observed_memory_epoch === undefined
      ? {}
      : { memory_epoch: request.observed_memory_epoch }),
    context_digest: sha256CanonicalJson({
      request_id: request.id,
      request_revision: request.revision,
      input_digest: request.input_digest,
      reason,
      now,
    }),
    resolved_at: now,
  }
  const checked = validateDecisionResolution(resolution)
  if (!checked.ok) return checked
  await c.query(
    `INSERT INTO managed_decision_resolution(
        id, request_id, request_revision, input_digest, disposition,
        answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
        authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
        delegation_policy_version, context_digest, resolved_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,
        $13::jsonb,$14,$15,$16,$17,$18
      )`,
    [
      resolution.id,
      resolution.request_id,
      resolution.request_revision,
      resolution.input_digest,
      resolution.disposition,
      null,
      null,
      resolution.rationale,
      resolution.evidence_grade,
      JSON.stringify(resolution.basis_refs),
      JSON.stringify(resolution.actor),
      JSON.stringify(resolution.authority_refs),
      JSON.stringify(resolution.validity_conditions),
      resolution.memory_epoch ?? null,
      null,
      null,
      resolution.context_digest,
      resolution.resolved_at,
    ],
  )
  const updated = await c.query(
    `UPDATE managed_decision_request SET status='WAITING_HUMAN',updated_at=$3
       WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [requestId, revision, now],
  )
  if (updated.rowCount !== 1) throw makeError('CONFLICT', 'decision request 已结束')
  if (request.managed_ticket_task_id !== undefined) {
    const cleanSpec = isInternalSupervisoryMenuOptions(request.options)
      ? buildCleanOwnerEscalationSpec({
          currentActionCategory: request.action_category,
          currentQuestion: request.question,
          operatorSummary: reason,
        })
      : null
    await enqueueManagedTicketWriteback(c, {
      ticketTaskId: request.managed_ticket_task_id,
      event: 'waiting_human',
      now,
      requestId: request.id,
      revision: request.revision,
      question: cleanSpec?.question ?? request.question,
      options: cleanSpec?.options ?? request.options.map((o) => o.text),
      rationale: reason,
    })
  }
  return ok(resolution)
}

/** 查询给定 decision request 任意历史或当前版本是否已有显式人工确认（human_confirmed）。 */
export async function hasHumanConfirmedResolutionInTx(
  c: PoolClient,
  requestId: string,
): Promise<boolean> {
  const row = (
    await c.query<{ exists: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM managed_decision_resolution
         WHERE request_id=$1 AND disposition='human_confirmed'
       ) AS exists`,
      [requestId],
    )
  ).rows[0]
  return row?.exists === true
}

/**
 * 为策略/事实变化触发的既有人工请求再评估生成新 revision（SUPERSEDED -> revision + 1）。
 * 严格守卫：绝不抢占 PROCESSING 租约，绝不覆写已有 human_confirmed 裁决。
 */
export interface DeterministicDecisionFulfillmentResult {
  readonly request: DecisionRequest
  readonly resolution: DecisionResolution
  readonly taskStatus: 'READY' | 'CANCELLED'
  readonly expandedScopePaths: readonly string[] | null
}

/**
 * 尝试基于唯一有效且作用域精确匹配的 `owner_confirmed` 项目决定确定性兑现 `DecisionRequest`：
 * 满足门禁时写入 `delegated / E3 / actor.type='policy'` 决议并将关联任务原子推进到 `READY` 或 `CANCELLED`；
 * 不满足条件时无副作用返回 `ok(null)`。
 */
export async function tryFulfillDecisionDeterministicallyInTx(
  c: PoolClient,
  input: {
    readonly requestId: string
    readonly revision: number
    readonly now: string
    readonly modelUsed?: boolean
    readonly rejectedProposal?: TianwenProposal
    readonly usage?: unknown
  },
): Promise<Result<DeterministicDecisionFulfillmentResult | null>> {
  if (timestamp(input.now) === null)
    return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))
  const lockedReq = await c.query(
    'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
    [input.requestId, input.revision],
  )
  if (lockedReq.rowCount !== 1) return ok(null)
  const request = await requestBody(c, input.requestId, input.revision)
  if (
    request === null ||
    (request.status !== 'OPEN' && request.status !== 'PROCESSING') ||
    request.managed_ticket_task_id === undefined
  ) {
    return ok(null)
  }
  const task = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      request.managed_ticket_task_id,
    ])
  ).rows[0]
  if (
    task === undefined ||
    task.status !== 'WAITING_HUMAN' ||
    task.pending_decision_id !== request.id ||
    task.pending_decision_revision !== request.revision
  ) {
    return ok(null)
  }
  await lockDecisionScope(c, request.project_id)
  const decisions = await decisionsForProject(c, request.project_id)
  const policies = await currentPolicies(c, request.project_id)
  const control = await controlForRequest(c, request, policies, input.now)
  const evidence = await acceptanceEvidenceForRequest(c, request, input.now)
  const evaluated = evaluateDeterministicDecisionFulfillment({
    request,
    resolution_id: randomUUID(),
    now: input.now,
    decisions,
    policies,
    ...evidence,
    control,
  })
  if (!evaluated.ok) return evaluated
  if (evaluated.value === null) return ok(null)
  const resolution = evaluated.value

  const answerOption = request.options.find((option) => option.id === resolution.answer_option_id)
  if (answerOption === undefined) return ok(null)
  const mustStop = task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
  const shouldContinue = optionContinues(answerOption, mustStop)
  const nextGeneration = Number(task.control_generation) + 1

  await c.query('SAVEPOINT keel_det_fulfill')
  const inserted = await c.query<{ id: string }>(
    `INSERT INTO managed_decision_resolution(
      id, request_id, request_revision, input_digest, disposition,
      answer_option_id, answer, rationale, evidence_grade, basis_refs, actor,
      authority_refs, validity_conditions, memory_epoch, delegation_policy_id,
      delegation_policy_version, context_digest, resolved_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,
      $13::jsonb,$14,$15,$16,$17,$18
    ) ON CONFLICT (request_id, request_revision) DO NOTHING
    RETURNING id`,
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
      resolution.memory_epoch ?? null,
      resolution.delegation_policy_id ?? null,
      resolution.delegation_policy_version ?? null,
      resolution.context_digest,
      resolution.resolved_at,
    ],
  )
  if (inserted.rowCount !== 1) {
    await c.query('ROLLBACK TO SAVEPOINT keel_det_fulfill')
    return err(makeError('CONFLICT', '同一 request revision 已有其他决议'))
  }
  const updated = await c.query(
    `UPDATE managed_decision_request SET status='RESOLVED', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [request.id, request.revision, input.now],
  )
  if (updated.rowCount !== 1) throw new Error('decision request CAS update failed')

  let expandedScopePaths: readonly string[] | null = null
  if (shouldContinue) {
    const expanded = await applyApprovedScopeExpansionInTx(
      c,
      task,
      request,
      answerOption,
      nextGeneration,
    )
    if (!expanded.ok) {
      await c.query('ROLLBACK TO SAVEPOINT keel_det_fulfill')
      return expanded
    }
    expandedScopePaths = expanded.value
    await maybeExtendHighAutonomyAttemptsInTx(c, task.id, policies, input.now)
  }

  const taskStatus: 'READY' | 'CANCELLED' = shouldContinue ? 'READY' : 'CANCELLED'
  assertManagedTicketStatusTransition(
    task.status,
    taskStatus,
    shouldContinue ? 'DecisionAccepted' : 'CancelTicket',
  )
  await c.query(
    `UPDATE managed_ticket_task SET status=$2,pending_decision_id=NULL,
       pending_decision_revision=NULL,control_generation=control_generation+1,
       lease_token=NULL,lease_until=NULL,last_error=$4,updated_at=$3,
       handoff=(COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover') || $5::jsonb WHERE id=$1`,
    [
      task.id,
      taskStatus,
      input.now,
      shouldContinue ? null : 'STOPPED_BY_DECISION',
      JSON.stringify({
        last_decision: {
          request_id: resolution.request_id,
          request_revision: resolution.request_revision,
          resolution_id: resolution.id,
          digest: resolution.context_digest,
          control_generation: nextGeneration,
          ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
        },
      }),
    ],
  )
  await ticketEvent(
    c,
    task.id,
    'ManagedTicketDecisionDelegated',
    {
      requestId: request.id,
      requestRevision: request.revision,
      resolution,
      taskStatus,
      deterministicFulfillment: true,
      modelUsed: input.modelUsed ?? false,
      modelNecessary: false,
      ...(input.usage === undefined ? {} : { usage: input.usage }),
      ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
      ...(input.rejectedProposal === undefined
        ? {}
        : { proposal: input.rejectedProposal, deterministicOverride: true }),
    },
    input.now,
  )
  return ok({ request, resolution, taskStatus, expandedScopePaths })
}

export async function tryFulfillDecisionDeterministically(
  requestId: string,
  revision: number,
  now: string,
  options?: { readonly modelUsed?: boolean },
): Promise<Result<DeterministicDecisionFulfillmentResult | null>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '接纳时间不是合法时间'))
  return asRole('keel_control', (c) =>
    tryFulfillDecisionDeterministicallyInTx(c, {
      requestId,
      revision,
      now,
      ...(options?.modelUsed === undefined ? {} : { modelUsed: options.modelUsed }),
    }),
  )
}

export async function supersedeDecisionRequestForReevalInTx(
  c: PoolClient,
  input: {
    readonly requestId: string
    readonly revision: number
    readonly now: string
    readonly nextStatus?: 'OPEN' | 'PROCESSING'
    readonly overrides?: {
      readonly kind?: DecisionRequest['kind']
      readonly question?: string
      readonly options?: readonly string[]
      readonly option_specs?: readonly DecisionOptionLike[]
      readonly constraints?: readonly string[]
      readonly impact?: DecisionRequest['impact']
      readonly action_category?: string
      readonly expires_at?: string | null
    }
  },
): Promise<Result<DecisionRequest>> {
  if (timestamp(input.now) === null) {
    return err(makeError('SCHEMA_VIOLATION', 're-eval 时间不是合法时间'))
  }
  const locked = await c.query(
    'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
    [input.requestId, input.revision],
  )
  if (locked.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
  const current = await requestBody(c, input.requestId, input.revision)
  if (current === null) return err(makeError('NOT_FOUND', '找不到 decision request'))
  if (current.status !== 'WAITING_HUMAN') {
    return err(
      makeError('CONFLICT', `decision request 当前是 ${current.status}，不可发起再评估替换`),
    )
  }
  if (await hasHumanConfirmedResolutionInTx(c, current.id)) {
    return err(makeError('CONFLICT', 'decision request 已有明确人工裁决，禁止再评估覆写'))
  }

  const nextRevision = current.revision + 1
  const nextOptions =
    input.overrides?.options !== undefined
      ? optionList(input.overrides.options, input.overrides.option_specs)
      : current.options
  const { expires_at: currentExpiresAt, ...currentWithoutExpiry } = current
  const resolvedExpiresAt =
    input.overrides?.expires_at === null
      ? undefined
      : (input.overrides?.expires_at ?? currentExpiresAt)
  const candidate: DecisionRequest = {
    ...currentWithoutExpiry,
    revision: nextRevision,
    idempotency_key: `managed-decision:${current.id}:r${nextRevision}`,
    kind: input.overrides?.kind ?? current.kind,
    question: input.overrides?.question ?? current.question,
    options: nextOptions,
    constraints: [...(input.overrides?.constraints ?? current.constraints)],
    impact: input.overrides?.impact ?? current.impact,
    action_category: input.overrides?.action_category ?? current.action_category,
    status: input.nextStatus ?? 'PROCESSING',
    ...(resolvedExpiresAt === undefined ? {} : { expires_at: resolvedExpiresAt }),
    input_digest: '',
    created_at: input.now,
  }
  candidate.input_digest = decisionRequestDigest(candidate)
  const checked = validateDecisionRequest(candidate)
  if (!checked.ok) return checked

  const updated = await c.query(
    `UPDATE managed_decision_request SET status='SUPERSEDED', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status='WAITING_HUMAN'`,
    [current.id, current.revision, input.now],
  )
  if (updated.rowCount !== 1) {
    return err(makeError('CONFLICT', 'decision request 状态并发变化，取消再评估替换'))
  }
  await c.query(
    `INSERT INTO managed_decision_request(
      id, revision, idempotency_key, project_id, repo_id,
      managed_ticket_task_id, node_id, attempt_id,
      decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at, updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,
      $15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$23
    )`,
    [
      candidate.id,
      candidate.revision,
      candidate.idempotency_key,
      candidate.project_id,
      candidate.repo_id,
      candidate.managed_ticket_task_id ?? null,
      candidate.node_id ?? null,
      candidate.attempt_id ?? null,
      candidate.decision_key,
      candidate.kind,
      candidate.question,
      JSON.stringify(candidate.options),
      candidate.suggested_option_id ?? null,
      JSON.stringify(candidate.constraints),
      JSON.stringify(candidate.missing_information),
      JSON.stringify(candidate.impact),
      candidate.action_category,
      candidate.workflow_digest ?? null,
      candidate.observed_memory_epoch ?? null,
      candidate.input_digest,
      candidate.status,
      candidate.expires_at ?? null,
      candidate.created_at,
    ],
  )
  return ok(candidate)
}

/**
 * 在再评估确认陈旧 WAITING_HUMAN 请求不再需要人工拍板时安全取消旧请求。
 */
export async function cancelStaleDecisionRequestForReevalInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  now: string,
): Promise<Result<true>> {
  if (timestamp(now) === null) {
    return err(makeError('SCHEMA_VIOLATION', '取消时间不是合法时间'))
  }
  const locked = await c.query(
    'SELECT status FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE',
    [requestId, revision],
  )
  if (locked.rowCount !== 1) return err(makeError('NOT_FOUND', '找不到 decision request'))
  const status = (locked.rows[0] as { status: string }).status
  if (status !== 'WAITING_HUMAN') {
    return err(makeError('CONFLICT', `decision request 当前是 ${status}，不可撤销释放`))
  }
  if (await hasHumanConfirmedResolutionInTx(c, requestId)) {
    return err(makeError('CONFLICT', 'decision request 已有明确人工裁决，禁止自动取消'))
  }
  const updated = await c.query(
    `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status='WAITING_HUMAN'`,
    [requestId, revision, now],
  )
  if (updated.rowCount !== 1) {
    return err(makeError('CONFLICT', 'decision request 状态已并发变更'))
  }
  return ok(true)
}
