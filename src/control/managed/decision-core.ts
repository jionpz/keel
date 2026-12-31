import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  ProjectDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  enqueueManagedTicketWriteback,
  enqueueManagedWorkflowWriteback,
  type ManagedPrGovernanceWritebackContext,
} from '../issue-writeback.js'
import { blockPendingActionsInTx } from './action-control.js'
import {
  deriveRepoExplicitMaxAttempts,
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
} from './adaptive-rescue-policy.js'
import { computeNextAttemptSlice, readRepoAutonomyCapabilitiesInTx } from './autonomy-runtime.js'
import {
  readRootWorkflowBudgetUsageInTx,
  readTaskAvailableEvidence,
  readTaskObservedFacts,
  settleRootDispatchBudgetInTx,
} from './budget-evidence.js'
import { closeOpenCheckTargetsOnTerminalInTx } from './check-store.js'
import {
  acceptDecision,
  type DecisionAcceptanceControl,
  type DecisionBudgetUsage,
  evaluateDeterministicDecisionFulfillment,
  recheckDecisionAuthority,
  type VerifiedObservedFact,
} from './decision-acceptor.js'
import {
  evaluateOptionPromotionEligibility,
  evaluateRequestPromotionEligibility,
} from './decision-applicability.js'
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
  listDelegationPolicies,
  listDelegationPoliciesInTx,
  listProjectDecisions,
  lockDecisionScope,
  NON_HUMAN_RULE_ACTORS,
  optionContinues,
  promoteHumanResolutionInTx,
  publishDelegationPolicy,
  recordDelegationPolicy,
  recordProjectDecision,
  recordProjectDecisionInTx,
  revokeDelegationPolicy,
  revokeProjectDecision,
  parseDecisionTimestamp as timestamp,
} from './policy-store.js'
import { fulfillDecisionReobserveChecksInTx } from './same-head-check-settlement.js'

export { asKeelError, parseDecisionTimestamp } from './policy-store.js'

import {
  buildCleanOwnerEscalationSpec,
  type CleanOwnerOptionSpec,
  isInternalSupervisoryMenuOptions,
} from './supervisor-handoff.js'
import { applyApprovedScopeExpansionInTx } from './ticket-scope.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  moveWorkflowNodeAndSyncInTx,
  syncCancelledNodeAndConvergeWorkflowInTx,
} from './workflow-store.js'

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

export async function requestBody(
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
      ...(spec.action_kind === undefined ? {} : { action_kind: spec.action_kind }),
      ...(spec.action_payload === undefined ? {} : { action_payload: spec.action_payload }),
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
  const observed_facts = await readTaskObservedFacts(c, taskId, request.project_id)
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId,
    ...(now === undefined ? {} : { now }),
  })
  const available_evidence = await readTaskAvailableEvidence(c, { taskId })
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
    const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, task.repo_id)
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
    const sliceOrAutoExtendAvailable =
      autonomyCaps.autoExtendAttempts ||
      (options?.forRecheck === true
        ? task.attempts <= task.max_attempts
        : task.attempts < task.max_attempts)
    return {
      state: task.status === 'CANCELLED' ? 'cancelled' : 'active',
      task_active: !['DONE', 'FAILED', 'CANCELLED'].includes(task.status),
      budget_available: ownerAllowsBudget && sliceOrAutoExtendAvailable,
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
  const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, taskSlice.repo_id)
  if (!autonomyCaps.autoExtendAttempts) return
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId,
    now,
  })
  const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(policies, now)
  const remainingExplicit =
    explicitMaxAttempts === null ? null : explicitMaxAttempts - rootUsage.knownAttempts
  const nextMaxAttempts = computeNextAttemptSlice({
    attempts: taskSlice.attempts,
    maxAttempts: taskSlice.max_attempts,
    remainingExplicitAttempts: remainingExplicit,
    allowAutoExtend: autonomyCaps.autoExtendAttempts,
  })
  if (nextMaxAttempts !== null) {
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
      decisionKey: request.decision_key,
      kind: request.kind,
      actionCategory: request.action_category,
      impact: request.impact,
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

export async function resolutionDisposition(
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

export async function insertHumanResolution(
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

export async function supersedeRequest(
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

export const MAX_DECISION_ACTION_CATEGORY_LENGTH = 128

/**
 * 确定性收敛并规范化 `DecisionRequest.action_category` 至 `1..128` 字符：
 * - 折叠换行与连续空白；
 * - 若长度 `<= 128` 原样保留（兼容既有精确动作匹配策略）；
 * - 若超出 128 字符（如阶段输出 500 字符 `requested_action.action` 长命令或中文说明），
 *   优先提取结构化前缀或确定性类别，并将完整原文作为 `overflowText` 拼入 `question`，杜绝 schema >128 抛错。
 */
export function normalizeDecisionActionCategory(
  rawCategory: string | null | undefined,
  options?: {
    readonly fallback?: string
    readonly mustStop?: boolean
  },
): {
  readonly actionCategory: string
  readonly overflowText: string | null
} {
  const fallback = (options?.fallback ?? 'ticket_stage').trim() || 'ticket_stage'
  const singleLine = (rawCategory ?? '').replace(/\s+/g, ' ').trim()
  if (singleLine === '') {
    return {
      actionCategory: fallback.slice(0, MAX_DECISION_ACTION_CATEGORY_LENGTH),
      overflowText: null,
    }
  }
  if (singleLine.length <= MAX_DECISION_ACTION_CATEGORY_LENGTH) {
    return { actionCategory: singleLine, overflowText: null }
  }
  let normalized: string
  if (options?.mustStop === true) {
    normalized = 'ticket.must_stop'
  } else if (/reobserve|重观测|重新观测|rerun.*ci|ci.*rerun|github\s*actions/i.test(singleLine)) {
    normalized = 'ticket.ci.reobserve_request'
  } else {
    const prefixMatch = /^[a-z0-9][a-z0-9._:/-]{0,95}(?=[\s:：—-])/i.exec(singleLine)
    normalized =
      prefixMatch !== null && prefixMatch[0].length > 0 ? prefixMatch[0] : 'ticket.requested_action'
  }
  return {
    actionCategory: normalized.slice(0, MAX_DECISION_ACTION_CATEGORY_LENGTH),
    overflowText: singleLine.slice(0, 500),
  }
}

function appendActionOverflowToQuestion(question: string, overflowText: string | null): string {
  const trimmedQ = question.trim() || '请求执行受管动作确认'
  if (overflowText === null || trimmedQ.includes(overflowText.slice(0, 48))) {
    return trimmedQ.slice(0, 16000)
  }
  const suffix = `\n（请求动作详情：${overflowText}）`
  const maxBaseLen = Math.max(1, 16000 - suffix.length)
  return `${trimmedQ.slice(0, maxBaseLen)}${suffix}`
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
  const normalizedCat = normalizeDecisionActionCategory(
    input.actionCategory ?? input.current.action_category,
    { fallback: 'owner_decision' },
  )
  const nextCategory = normalizedCat.actionCategory
  const nextQuestion = appendActionOverflowToQuestion(input.question, normalizedCat.overflowText)
  const nextMissing = input.whyOwnerNeeded
    ? [input.whyOwnerNeeded]
    : [...input.current.missing_information]
  const nextDraft: DecisionRequest = {
    ...input.current,
    revision,
    idempotency_key: `managed-decision:${input.current.id}:r${revision}`,
    kind: nextKind,
    question: nextQuestion,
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
  readonly suggested_option_id?: string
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
    const normalizedCat = normalizeDecisionActionCategory(input.action_category, {
      fallback: 'ticket_stage',
    })
    const safeQuestion = appendActionOverflowToQuestion(input.question, normalizedCat.overflowText)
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
      question: safeQuestion,
      options,
      ...(input.suggested_option_id === undefined
        ? {}
        : { suggested_option_id: input.suggested_option_id }),
      constraints: [...(input.constraints ?? [])],
      missing_information: [...(input.missing_information ?? [])],
      impact: input.impact as unknown as DecisionRequest['impact'],
      action_category: normalizedCat.actionCategory,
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
        suggested_option_id, constraints, missing_information, impact, action_category, workflow_digest,
        input_digest, status, expires_at, created_at, updated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$22,$13::jsonb,$14::jsonb,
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
        request.suggested_option_id ?? null,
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
        decisionKey: persisted.decision_key,
        kind: persisted.kind,
        actionCategory: persisted.action_category,
        impact: persisted.impact,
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

export interface ManagedWorkflowRootDecisionInput {
  readonly workflowId: string
  readonly repoId: string
  readonly graphVersion: number
  readonly workflowDigest: string
  readonly decisionKey: string
  readonly kind: DecisionRequest['kind']
  readonly question: string
  readonly options: readonly string[]
  readonly option_specs?: readonly DecisionOptionLike[]
  readonly actionCategory: string
  readonly impact: {
    readonly environment: 'local' | 'test' | 'staging' | 'production'
    readonly reversibility: 'reversible' | 'partially_reversible' | 'irreversible'
    readonly affected_resources: readonly [string, ...string[]]
  }
  readonly constraints?: readonly string[]
  readonly rationale?: string
}

/** 为全归档根级升级创建版本化 WAITING_HUMAN DecisionRequest 并入队单次精确修订通知（#593）。 */
export async function openDecisionRequestForWorkflowRootInTx(
  c: PoolClient,
  input: ManagedWorkflowRootDecisionInput,
  now: string,
): Promise<Result<DecisionRequest>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', 'created_at 不是合法时间'))
  const nodeId = `root:${input.workflowId}`
  const existing = await c.query<{ body: unknown }>(
    `SELECT ${REQUEST_JSON} WHERE r.project_id=$1
       AND r.managed_ticket_task_id IS NULL
       AND r.node_id=$2
       AND r.status IN ('OPEN','PROCESSING','WAITING_HUMAN')
     ORDER BY r.revision DESC
     LIMIT 1`,
    [input.repoId, nodeId],
  )
  if (existing.rows[0] !== undefined) {
    return ok(existing.rows[0].body as DecisionRequest)
  }
  const existingNonce = (
    await c.query<{ cnt: string | number }>(
      `SELECT count(*) AS cnt FROM managed_decision_request
       WHERE project_id=$1 AND managed_ticket_task_id IS NULL AND node_id=$2`,
      [input.repoId, nodeId],
    )
  ).rows[0]
  const seq = Number(existingNonce?.cnt ?? 0) + 1
  const idempotencyKey = `managed-root:${input.workflowId}:v${input.graphVersion}:${seq}:${input.decisionKey}`
  const options = optionList(input.options, input.option_specs)
  const normalizedCat = normalizeDecisionActionCategory(input.actionCategory, {
    fallback: 'workflow.root.verification',
  })
  const safeQuestion = appendActionOverflowToQuestion(input.question, normalizedCat.overflowText)
  const request: DecisionRequest = {
    schema_version: '1.0',
    id: randomUUID(),
    revision: 1,
    idempotency_key: idempotencyKey,
    project_id: input.repoId,
    repo_id: input.repoId,
    node_id: nodeId,
    attempt_id: `root-v${input.graphVersion}`,
    decision_key: input.decisionKey,
    kind: input.kind,
    question: safeQuestion,
    options,
    constraints: [...(input.constraints ?? [])],
    missing_information: [],
    impact: input.impact as unknown as DecisionRequest['impact'],
    action_category: normalizedCat.actionCategory,
    workflow_digest: input.workflowDigest,
    input_digest: '',
    status: 'WAITING_HUMAN',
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
      $1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,
      $14::jsonb,$15,$16,$17,$18,NULL,$19,$19
    )`,
    [
      request.id,
      request.revision,
      request.idempotency_key,
      request.project_id,
      request.repo_id,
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
      request.created_at,
    ],
  )
  const persisted = await requestBody(c, request.id, request.revision)
  if (persisted === null)
    throw makeError('NOT_FOUND', '新建 workflow root decision request 无法回读')
  await enqueueManagedWorkflowWriteback(c, {
    workflowId: input.workflowId,
    event: 'waiting_human',
    now,
    requestId: persisted.id,
    revision: persisted.revision,
    decisionKey: persisted.decision_key,
    kind: persisted.kind,
    actionCategory: persisted.action_category,
    impact: persisted.impact,
    question: persisted.question,
    options: persisted.options.map((o) => o.text),
    ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
  })
  return ok(persisted)
}

export type DecisionAnswerScopeMode = 'this_time_only' | 'promote_same_scope'

export interface AnswerDecisionScopeOptions {
  readonly answerScope?: DecisionAnswerScopeMode
  readonly rulePolarity?: 'select' | 'exclude'
  readonly excludedOptionId?: string
  readonly statement?: string
  readonly validUntil?: string
  readonly supersedesDecisionId?: string
  readonly actor?: string
  readonly clientRequestId?: string
  readonly retryScopePromotion?: boolean
  readonly takeoverProcessing?: boolean
}

export interface ManagedTicketDecisionAnswer {
  readonly requestId: string
  readonly optionId: string
  readonly taskStatus: 'READY' | 'CANCELLED' | 'CHECKING' | 'PR_READY'
  readonly resolution: DecisionResolution
  readonly expandedScopePaths?: readonly string[]
  readonly appliedScope: DecisionAnswerScopeMode
  readonly idempotentReplay?: boolean
  readonly promotionStatus: 'not_requested' | 'promoted' | 'partial_failed'
  readonly promotedDecision?: ProjectDecision
  readonly promotionError?: string
  readonly recoveryCommand?: string
  readonly autoResumedSiblingTaskIds?: readonly string[]
}

export async function extendSliceAttemptsOnResumeInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  projectId: string,
  now: string,
): Promise<number | null> {
  const remainingStages =
    task.current_stage === 'execute'
      ? 4
      : task.current_stage === 'verify'
        ? 3
        : task.current_stage === 'review'
          ? 2
          : 1
  const currentAttempts = Number(task.attempts)
  const currentMax = Number(task.max_attempts)
  const desiredMax = currentAttempts + remainingStages
  if (currentMax >= desiredMax && currentAttempts < currentMax) return null
  let nextMax = desiredMax
  const policies = await currentPolicies(c, projectId)
  const explicitMax = deriveRepoExplicitMaxAttempts(policies, now)
  if (explicitMax !== null) {
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
      taskId: task.id,
      now,
    })
    const remainingCap = explicitMax - rootUsage.knownAttempts
    if (remainingCap <= 0) return null
    nextMax = Math.min(desiredMax, currentAttempts + remainingCap)
  }
  return nextMax > currentMax ? nextMax : null
}

/** 遵守全局锁序（managed_workflow -> managed_action_outbox -> managed_ticket_task）：在锁任务前先锁所属当前图工作流。 */
export async function lockBoundWorkflowRowInTx(c: PoolClient, taskId: string): Promise<void> {
  const bound = (
    await c.query<{ workflow_id: string }>(
      `SELECT w.id AS workflow_id
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (bound !== undefined) {
    await c.query('SELECT id FROM managed_workflow WHERE id=$1 FOR UPDATE', [bound.workflow_id])
  }
}

export async function syncNodeAndCancelWorkflowWritebackInTx(
  c: PoolClient,
  taskId: string,
  taskStatus: 'READY' | 'CANCELLED',
  reason: string,
  now: string,
): Promise<void> {
  if (taskStatus === 'READY') {
    await moveWorkflowNodeAndSyncInTx(c, taskId, 'READY', null, now)
    return
  }
  await syncCancelledNodeAndConvergeWorkflowInTx(c, taskId, 'STOPPED_BY_DECISION', reason, now)
}

export async function checkUpfrontPromotionEligibilityInTx(
  c: PoolClient,
  input: {
    readonly request: DecisionRequest
    readonly chosenOption: DecisionRequest['options'][number]
    readonly mustStop: boolean
    readonly scopeOptions?: AnswerDecisionScopeOptions
  },
): Promise<Result<true>> {
  if (input.scopeOptions?.answerScope !== 'promote_same_scope') return ok(true)
  const actorTrimmed = (input.scopeOptions.actor ?? 'local-operator').trim()
  if (
    actorTrimmed === '' ||
    actorTrimmed.length > 200 ||
    NON_HUMAN_RULE_ACTORS.has(actorTrimmed.toLowerCase())
  ) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        '自动提案、天问或系统转述无权生成同范围项目决定，必须由本人操作',
      ),
    )
  }
  const repoRow = (
    await c.query<{ protected_paths: unknown }>('SELECT protected_paths FROM repo WHERE id=$1', [
      input.request.repo_id,
    ])
  ).rows[0]
  const protectedPaths = Array.isArray(repoRow?.protected_paths)
    ? repoRow.protected_paths.filter((p): p is string => typeof p === 'string')
    : null
  const reqElig = evaluateRequestPromotionEligibility({
    kind: input.request.kind,
    decisionKey: input.request.decision_key,
    actionCategory: input.request.action_category,
    constraints: input.request.constraints,
    affectedResources: input.request.impact.affected_resources,
    mustStop: input.mustStop,
    protectedPaths,
  })
  if (!reqElig.promotable) {
    return err(makeError('PERMISSION_DENIED', reqElig.reason ?? '当前请求不允许提升为长期项目决定'))
  }
  const polarity = input.scopeOptions.rulePolarity ?? 'select'
  if (polarity === 'exclude') {
    const excludedId = input.scopeOptions.excludedOptionId?.trim() ?? ''
    if (excludedId === '') {
      return err(makeError('SCHEMA_VIOLATION', '写入排除规则时必须指定被排除的选项 ID'))
    }
    const foundExcluded = input.request.options.find((opt) => opt.id === excludedId)
    if (foundExcluded === undefined) {
      return err(makeError('SCHEMA_VIOLATION', '被排除选项不在当前请求选项内'))
    }
    const optElig = evaluateOptionPromotionEligibility(foundExcluded, false)
    if (!optElig.promotable) {
      return err(
        makeError('PERMISSION_DENIED', optElig.reason ?? '停机或一次性批准选项不能记为排除规则'),
      )
    }
    if (
      optionContinues(input.chosenOption, input.mustStop) &&
      excludedId === input.chosenOption.id
    ) {
      return err(makeError('SCHEMA_VIOLATION', '不能对同一次采纳执行的选项同时建立排除规则'))
    }
  } else {
    const optElig = evaluateOptionPromotionEligibility(input.chosenOption, input.mustStop)
    if (!optElig.promotable) {
      return err(
        makeError(
          'PERMISSION_DENIED',
          optElig.reason ?? '停机或一次性批准选项不能转为长期项目决定',
        ),
      )
    }
  }
  return ok(true)
}

interface InlinePromotionOutcome {
  readonly appliedScope: DecisionAnswerScopeMode
  readonly promotionStatus: 'not_requested' | 'promoted' | 'partial_failed'
  readonly promotedDecision?: ProjectDecision
  readonly promotionError?: string
  readonly recoveryCommand?: string
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export async function applyInlineScopePromotionInTx(
  c: PoolClient,
  input: {
    readonly target: DecisionRequest
    readonly now: string
    readonly wasMustStop: boolean
    readonly scopeOptions?: AnswerDecisionScopeOptions
  },
): Promise<InlinePromotionOutcome> {
  if (input.scopeOptions?.answerScope !== 'promote_same_scope') {
    return { appliedScope: 'this_time_only', promotionStatus: 'not_requested' }
  }
  const polarity = input.scopeOptions.rulePolarity ?? 'select'
  const excludedOptionId = input.scopeOptions.excludedOptionId?.trim()
  const cmdParts = [
    `pnpm keel managed rule-promote ${input.target.id}`,
    `--revision ${input.target.revision}`,
    `--key ${input.target.decision_key}`,
    ...(polarity === 'exclude' && excludedOptionId
      ? [`--polarity exclude`, `--exclude-option ${quoteShellArg(excludedOptionId)}`]
      : []),
    ...(input.scopeOptions.statement?.trim()
      ? [`--statement ${quoteShellArg(input.scopeOptions.statement.trim())}`]
      : []),
    ...(input.scopeOptions.validUntil?.trim()
      ? [`--valid-until ${quoteShellArg(input.scopeOptions.validUntil.trim())}`]
      : []),
    ...(input.scopeOptions.supersedesDecisionId?.trim()
      ? [`--supersedes ${input.scopeOptions.supersedesDecisionId.trim()}`]
      : []),
  ]
  const recoveryCommand = cmdParts.join(' ')

  await c.query('SAVEPOINT keel_inline_promote')
  try {
    const promoted = await promoteHumanResolutionInTx(c, {
      request: input.target,
      decisionKey: input.target.decision_key,
      actor: input.scopeOptions.actor?.trim() || 'local-operator',
      now: input.now,
      polarity,
      ...(excludedOptionId === undefined ? {} : { excludedOptionId }),
      ...(input.scopeOptions.statement === undefined
        ? {}
        : { statement: input.scopeOptions.statement }),
      ...(input.scopeOptions.validUntil === undefined
        ? {}
        : { validUntil: input.scopeOptions.validUntil }),
      ...(input.scopeOptions.supersedesDecisionId === undefined
        ? {}
        : { supersedesId: input.scopeOptions.supersedesDecisionId }),
      wasMustStop: input.wasMustStop,
    })
    if (!promoted.ok) {
      await c.query('ROLLBACK TO SAVEPOINT keel_inline_promote')
      return {
        appliedScope: 'this_time_only',
        promotionStatus: 'partial_failed',
        promotionError: promoted.error.detail,
        recoveryCommand,
      }
    }
    return {
      appliedScope: 'promote_same_scope',
      promotionStatus: 'promoted',
      promotedDecision: promoted.value,
    }
  } catch (error) {
    await c.query('ROLLBACK TO SAVEPOINT keel_inline_promote')
    const detail =
      typeof error === 'object' &&
      error !== null &&
      'detail' in error &&
      typeof (error as { detail?: unknown }).detail === 'string'
        ? (error as { detail: string }).detail
        : error instanceof Error
          ? error.message
          : String(error)
    return {
      appliedScope: 'this_time_only',
      promotionStatus: 'partial_failed',
      promotionError: detail,
      recoveryCommand,
    }
  }
}

/**
 * 项目规则确认提升或替代后，立即重评估同项目、同 decision_key 且仍在 WAITING_HUMAN 的兄弟任务；
 * 若唯一确定（正向匹配或排除后仅剩 1 个业务选项），则无需等待定时扫尾直接 E3 确定性兑现并唤醒执行。
 */
export async function autoFulfillWaitingSiblingDecisions(
  projectId: string,
  decisionKey: string,
  now: string,
): Promise<readonly string[]> {
  if (timestamp(now) === null) return []
  const candidates = await asRole('keel_control', (c) =>
    c.query<{ request_id: string; revision: number; task_id: string }>(
      `SELECT r.id::text AS request_id, r.revision, t.id::text AS task_id
       FROM managed_decision_request r
       JOIN managed_ticket_task t
         ON t.pending_decision_id = r.id
        AND t.pending_decision_revision = r.revision
       WHERE r.project_id=$1
         AND r.decision_key=$2
         AND r.status='WAITING_HUMAN'
         AND t.status='WAITING_HUMAN'
         AND r.kind <> 'approval'
       ORDER BY r.created_at ASC, r.id ASC`,
      [projectId, decisionKey],
    ),
  )
  const resumedTaskIds: string[] = []
  for (const cand of candidates.rows) {
    const resumed = await asRole('keel_control', async (c) => {
      await lockBoundWorkflowRowInTx(c, cand.task_id)
      const taskRow = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [cand.task_id],
        )
      ).rows[0]
      if (
        taskRow === undefined ||
        taskRow.status !== 'WAITING_HUMAN' ||
        (taskRow.last_error ?? '').startsWith('MANUAL')
      ) {
        return false
      }
      if (await hasHumanConfirmedResolutionInTx(c, cand.request_id)) {
        return false
      }
      await c.query('SAVEPOINT keel_sibling_fulfill')
      const superseded = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: cand.request_id,
        revision: cand.revision,
        now,
        nextStatus: 'PROCESSING',
      })
      if (!superseded.ok) {
        await c.query('ROLLBACK TO SAVEPOINT keel_sibling_fulfill')
        return false
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET pending_decision_revision=$2, updated_at=$3
         WHERE id=$1`,
        [cand.task_id, superseded.value.revision, now],
      )
      const fulfilled = await tryFulfillDecisionDeterministicallyInTx(c, {
        requestId: superseded.value.id,
        revision: superseded.value.revision,
        now,
        modelUsed: false,
      })
      if (!fulfilled.ok || fulfilled.value === null) {
        await c.query('ROLLBACK TO SAVEPOINT keel_sibling_fulfill')
        return false
      }
      if (fulfilled.value.taskStatus === 'READY') {
        const extendedMaxAttempts = await extendSliceAttemptsOnResumeInTx(
          c,
          taskRow,
          projectId,
          now,
        )
        if (extendedMaxAttempts !== null) {
          await c.query(
            `UPDATE managed_ticket_task SET max_attempts=$2, updated_at=$3 WHERE id=$1`,
            [cand.task_id, extendedMaxAttempts, now],
          )
        }
      }
      if (fulfilled.value.taskStatus === 'READY' || fulfilled.value.taskStatus === 'CANCELLED') {
        await syncNodeAndCancelWorkflowWritebackInTx(
          c,
          cand.task_id,
          fulfilled.value.taskStatus,
          '同范围项目决定自动兑现停止',
          now,
        )
      }
      return true
    })
    if (resumed) resumedTaskIds.push(cand.task_id)
  }
  return resumedTaskIds
}

export async function overrideManagedTicketDecision(
  requestId: string,
  revision: number,
  optionId: string,
  reason: string,
  now: string,
  options?: AnswerDecisionScopeOptions,
): Promise<Result<ManagedTicketDecisionAnswer>> {
  if (!reason.trim()) return err(makeError('SCHEMA_VIOLATION', '覆盖理由不能为空'))
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '覆盖时间不是合法时间'))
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
      if (request.managed_ticket_task_id === undefined)
        return err(makeError('CONFLICT', '该请求不属于 managed ticket task'))
      if (request.action_category === CHECK_REOBSERVATION_CATEGORY)
        return err(makeError('CONFLICT', 'check 恢复需通过 action-check-reobserve 答复'))
      const option = request.options.find((entry) => entry.id === optionId)
      if (option === undefined) return err(makeError('SCHEMA_VIOLATION', '答案不在请求选项内'))

      // 覆盖重试与部分成功补写路径：同请求重放时直接补写项目规则，避免重复 supersede 或返回 CONFLICT。
      if (request.status === 'RESOLVED' || request.status === 'SUPERSEDED') {
        const clientReqId = options?.clientRequestId?.trim() || null
        let replayTarget: DecisionRequest | null = null
        let replayRes: DecisionResolution | null = null
        if (
          request.status === 'RESOLVED' &&
          options?.retryScopePromotion === true &&
          options.answerScope === 'promote_same_scope'
        ) {
          replayTarget = request
          replayRes = await readDecisionResolution(requestId, revision, c)
        } else if (clientReqId !== null) {
          if (request.status === 'RESOLVED') {
            const evMatch = (
              await c.query<{ matched: boolean }>(
                `SELECT EXISTS(
                 SELECT 1 FROM managed_ticket_event
                 WHERE task_id=$1
                   AND type='ManagedTicketDecisionOverridden'
                   AND payload->>'requestId'=$2
                   AND payload->>'newRevision'=$3::text
                   AND payload->>'clientRequestId'=$4
               ) AS matched`,
                [request.managed_ticket_task_id, requestId, revision, clientReqId],
              )
            ).rows[0]
            if (evMatch?.matched === true) {
              replayTarget = request
              replayRes = await readDecisionResolution(requestId, revision, c)
            }
          } else {
            const evRow = (
              await c.query<{ new_revision: number | null }>(
                `SELECT CASE
                        WHEN payload->>'newRevision' ~ '^[0-9]+$'
                        THEN (payload->>'newRevision')::int
                        ELSE NULL
                      END AS new_revision
               FROM managed_ticket_event
               WHERE task_id=$1
                 AND type='ManagedTicketDecisionOverridden'
                 AND payload->>'requestId'=$2
                 AND payload->>'priorRevision'=$3::text
                 AND payload->>'clientRequestId'=$4
               ORDER BY seq DESC
               LIMIT 1`,
                [request.managed_ticket_task_id, requestId, revision, clientReqId],
              )
            ).rows[0]
            if (evRow?.new_revision !== null && evRow?.new_revision !== undefined) {
              const nextReq = await requestBody(c, requestId, evRow.new_revision)
              if (nextReq !== null && nextReq.status === 'RESOLVED') {
                replayTarget = nextReq
                replayRes = await readDecisionResolution(requestId, evRow.new_revision, c)
              }
            }
          }
        }
        if (
          replayTarget !== null &&
          replayRes !== null &&
          replayRes.disposition === 'human_confirmed' &&
          replayRes.answer_option_id === optionId
        ) {
          const taskRow = (
            await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
              request.managed_ticket_task_id,
            ])
          ).rows[0]
          if (taskRow === undefined)
            return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
          const replayEligibility = await checkUpfrontPromotionEligibilityInTx(c, {
            request: replayTarget,
            chosenOption: option,
            mustStop: false,
            ...(options === undefined ? {} : { scopeOptions: options }),
          })
          if (!replayEligibility.ok) return replayEligibility
          const promo = await applyInlineScopePromotionInTx(c, {
            target: { ...replayTarget, status: 'RESOLVED' },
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
                  : taskRow.status === 'PR_READY'
                    ? 'PR_READY'
                    : 'READY',
            resolution: replayRes,
            appliedScope: promo.appliedScope,
            idempotentReplay: true,
            promotionStatus: promo.promotionStatus,
            ...(promo.promotedDecision === undefined
              ? {}
              : { promotedDecision: promo.promotedDecision }),
            ...(promo.promotionError === undefined ? {} : { promotionError: promo.promotionError }),
            ...(promo.recoveryCommand === undefined
              ? {}
              : { recoveryCommand: promo.recoveryCommand }),
          })
        }
      }

      if (!['OPEN', 'PROCESSING', 'WAITING_HUMAN', 'RESOLVED'].includes(request.status))
        return err(makeError('CONFLICT', `decision request 当前是 ${request.status}，不可覆盖`))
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
        await lockBoundWorkflowRowInTx(c, request.managed_ticket_task_id)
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
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [request.managed_ticket_task_id],
        )
      ).rows[0]
      if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
      if (['DONE', 'FAILED', 'CANCELLED', 'MERGED'].includes(task.status))
        return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不可覆盖`))

      const mustStop = task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
      const eligCheck = await checkUpfrontPromotionEligibilityInTx(c, {
        request,
        chosenOption: option,
        mustStop,
        ...(options === undefined ? {} : { scopeOptions: options }),
      })
      if (!eligCheck.ok) return eligCheck

      const shouldContinue = optionContinues(option, mustStop)
      let taskStatus: ManagedTicketDecisionAnswer['taskStatus'] = shouldContinue
        ? 'READY'
        : 'CANCELLED'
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
        if (task.lease_token !== null) {
          await settleRootDispatchBudgetInTx(c, {
            taskId: request.managed_ticket_task_id,
            leaseToken: task.lease_token,
            outcome: 'human_decision_override',
            settledAt: now,
          })
        }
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

      const extendedMaxAttempts = shouldContinue
        ? await extendSliceAttemptsOnResumeInTx(c, task, request.project_id, now)
        : null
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
      const overrideActionKind = (option as DecisionOptionLike).action_kind
      if (shouldContinue && overrideActionKind === 'reobserve_checks') {
        const fulfilledReobserve = await fulfillDecisionReobserveChecksInTx(c, {
          task,
          nextGeneration,
          extendedMaxAttempts,
          extraHandoffPatch: lastDecisionPatch,
          decisionBinding: {
            request_id: resolution.request_id,
            request_revision: resolution.request_revision,
            resolution_id: resolution.id,
            digest: resolution.context_digest,
          },
          now,
          actorId: 'local-operator',
          reason: `人工覆盖执行同提交检查重观测（${reason.trim()}）`,
        })
        if (!fulfilledReobserve.ok) {
          await c.query('ROLLBACK TO SAVEPOINT keel_decision_override')
          return fulfilledReobserve
        }
        taskStatus = fulfilledReobserve.value.taskStatus
      } else {
        assertManagedTicketStatusTransition(task.status, taskStatus, undefined, {
          allowSameNonTerminal: true,
        })
        await c.query(
          `UPDATE managed_ticket_task
         SET status=$2,control_generation=control_generation+1,
             pending_decision_id=NULL,pending_decision_revision=NULL,
             lease_token=NULL,lease_until=NULL,last_error=$5,
             max_attempts=COALESCE($6,max_attempts),updated_at=$3,
             handoff=((((COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover' - 'active_writer' - 'infra_backoff' - 'repeated_failure') #- '{supervision,lease_expiry}') #- '{supervision,technical_rejection}') #- '{supervision,active_rescue}') || $4::jsonb
         WHERE id=$1`,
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
          `人工覆盖决定了停止（${reason.trim()}）`,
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
        ...(promo.recoveryCommand === undefined ? {} : { recoveryCommand: promo.recoveryCommand }),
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
  if (request.status !== 'OPEN' && request.status !== 'PROCESSING') {
    throw makeError('CONFLICT', 'decision request 已结束')
  }
  let targetRequest = request
  if (
    request.managed_ticket_task_id !== undefined &&
    isInternalSupervisoryMenuOptions(request.options)
  ) {
    // 写路径源头杜绝 14 项内部监督菜单停留在 WAITING_HUMAN：
    // 先 supersede 为干净面向所有者的 revision + 1 并推进 task.pending_decision_revision，
    // 再在新版本上写入 owner_required resolution、置 WAITING_HUMAN 并返回新版本决议，
    // 确保 DB、owner-decision-card、UI 与 GitHub 回写的 revision / options / rationale 严格一致。
    const cleanSpec = buildCleanOwnerEscalationSpec({
      currentActionCategory: request.action_category,
      currentQuestion: request.question,
      operatorSummary: reason,
    })
    targetRequest = await supersedeForOwnerEscalationInTx(c, {
      current: request,
      question: cleanSpec.question,
      options: cleanSpec.options,
      optionSpecs: cleanSpec.optionSpecs,
      kind: cleanSpec.kind,
      actionCategory: cleanSpec.actionCategory,
      whyOwnerNeeded: cleanSpec.whyOwnerNeeded,
      now,
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET pending_decision_revision=$4, updated_at=$5
       WHERE id=$1 AND pending_decision_id=$2 AND pending_decision_revision=$3`,
      [request.managed_ticket_task_id, request.id, request.revision, targetRequest.revision, now],
    )
  }
  const resolution: DecisionResolution = {
    schema_version: '1.0',
    id: randomUUID(),
    request_id: targetRequest.id,
    request_revision: targetRequest.revision,
    input_digest: targetRequest.input_digest,
    disposition: 'owner_required',
    rationale: reason,
    evidence_grade: 'E0',
    basis_refs: [],
    actor: { type: 'policy', authenticated_id: 'keel.decision-acceptor' },
    authority_refs: [],
    validity_conditions: ['a human decision is required for the current request revision'],
    ...(targetRequest.observed_memory_epoch === undefined
      ? {}
      : { memory_epoch: targetRequest.observed_memory_epoch }),
    context_digest: sha256CanonicalJson({
      request_id: targetRequest.id,
      request_revision: targetRequest.revision,
      input_digest: targetRequest.input_digest,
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
    [targetRequest.id, targetRequest.revision, now],
  )
  if (updated.rowCount !== 1) throw makeError('CONFLICT', 'decision request 已结束')
  if (targetRequest.managed_ticket_task_id !== undefined) {
    await enqueueManagedTicketWriteback(c, {
      ticketTaskId: targetRequest.managed_ticket_task_id,
      event: 'waiting_human',
      now,
      requestId: targetRequest.id,
      revision: targetRequest.revision,
      decisionKey: targetRequest.decision_key,
      kind: targetRequest.kind,
      actionCategory: targetRequest.action_category,
      impact: targetRequest.impact,
      question: targetRequest.question,
      options: targetRequest.options.map((o) => o.text),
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
  readonly taskStatus: 'READY' | 'CANCELLED' | 'CHECKING' | 'PR_READY'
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

  const detActionKind = (answerOption as DecisionOptionLike).action_kind
  const detLastDecisionPatch = {
    last_decision: {
      request_id: resolution.request_id,
      request_revision: resolution.request_revision,
      resolution_id: resolution.id,
      digest: resolution.context_digest,
      control_generation: nextGeneration,
      ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
    },
  }
  let taskStatus: DeterministicDecisionFulfillmentResult['taskStatus'] = shouldContinue
    ? 'READY'
    : 'CANCELLED'
  if (shouldContinue && detActionKind === 'reobserve_checks') {
    const fulfilledReobserve = await fulfillDecisionReobserveChecksInTx(c, {
      task,
      nextGeneration,
      extraHandoffPatch: detLastDecisionPatch,
      decisionBinding: {
        request_id: resolution.request_id,
        request_revision: resolution.request_revision,
        resolution_id: resolution.id,
        digest: resolution.context_digest,
      },
      now: input.now,
      actorId: 'keel.decision-acceptor',
      reason: '项目明确决定确定性兑现同提交检查重观测（E3）',
    })
    if (!fulfilledReobserve.ok) {
      await c.query('ROLLBACK TO SAVEPOINT keel_det_fulfill')
      return fulfilledReobserve
    }
    taskStatus = fulfilledReobserve.value.taskStatus
  } else {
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
        JSON.stringify(detLastDecisionPatch),
      ],
    )
    if (taskStatus === 'CANCELLED') {
      await closeOpenCheckTargetsOnTerminalInTx(
        c,
        task.id,
        'TASK_TERMINAL_PRUNED: STOPPED_BY_DECISION',
        input.now,
      )
    }
  }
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
    readonly nextStatus?: 'OPEN' | 'PROCESSING' | 'WAITING_HUMAN'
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
