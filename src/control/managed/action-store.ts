import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  type ExternalOperationalFact,
  err,
  type KeelError,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type { GitPushResult } from '../../contracts/git-push.js'
import type {
  ManagedActionKind,
  ManagedActionOutboxClaim,
  ManagedActionOutboxRecord,
  ManagedActionOutboxStatus,
  ManagedTicketStatus,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { ManagedActionIntent, ManagedExecutionPermit } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  COMMIT_POLICY_COLUMNS,
  commitPolicyFromRow,
  type RepoCommitPolicy,
} from '../../shared/commit-policy.js'
import {
  MANAGED_MERGE_QUEUE_LEASE_SECONDS,
  managedActionExecutionLeaseMs,
  resolveCheckTimeoutMs,
  resolveGitRemoteTimeoutMs,
} from '../../shared/managed-limits.js'
import type {
  AutonomyPreset,
  ElevatedReviewMode,
  MergeMethod,
} from '../../shared/redline-policy.js'
import { normalizeTrustedSpecAuthors } from '../trusted-comments.js'
import { type ActionAuthorization, authorizeAction } from './action-authorization.js'
import { actionTargetDigest } from './action-protocol.js'
import { readRootWorkflowBudgetUsageInTx, readTaskAvailableEvidence } from './budget-evidence.js'
import {
  checkAuthorizationAvailable,
  insertCheckTarget,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import { isManualPauseError } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import {
  type ActionDispatchMode,
  canStartLegacyDirectMerge,
  canStartNativeMergeQueueAttempt,
  isKnownDirectMergeAttempt,
  legacyDirectAttempt,
  legacyDirectDispatchStartedAttempt,
  legacyDirectPreflightNotDispatchedAttempt,
  nativeMergeQueueAttempt,
  readPriorDirectMergePreflightFailures,
} from './merge-attempt-mode.js'
import { releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { listDelegationPoliciesInTx } from './policy-store.js'
import { isManagedTicketTerminal } from './state-machine.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

const INTENT_JSON = `jsonb_strip_nulls(to_jsonb(i)) AS body
  FROM (
    SELECT id, '1.0'::text AS schema_version, project_id, repo_id, task_id, action,
      remote_url, base_branch, head_branch, head_sha, base_sha, integration_tree_sha,
      diff_digest, environment,
      reversibility, affected_resources, pr_title, pr_body, project_required_checks,
      pr_number, merge_method, delete_branch, review_evidence_digest, check_evidence_digest,
      CASE WHEN decision_request_id IS NULL THEN NULL ELSE jsonb_build_object(
        'request_id', decision_request_id,
        'request_revision', decision_request_revision,
        'resolution_id', decision_resolution_id,
        'digest', decision_digest
      ) END AS decision,
      idempotency_key, created_at
    FROM managed_action_intent
  ) i`

function iso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : value
}

export function outboxRow(row: Record<string, unknown>): ManagedActionOutboxRecord {
  return {
    id: String(row.id),
    action_intent_id: String(row.action_intent_id),
    status: row.status as ManagedActionOutboxStatus,
    lease_token: row.lease_token === null ? null : String(row.lease_token),
    lease_until: iso(row.lease_until as Date | string | null),
    fence: Number(row.fence),
    attempts: Number(row.attempts),
    permit_id: row.permit_id === null ? null : String(row.permit_id),
    remote_kind: (row.remote_kind as 'pull_request' | null) ?? null,
    remote_id: row.remote_id === null ? null : String(row.remote_id),
    remote_url: row.remote_url === null ? null : String(row.remote_url),
    result: row.result,
    last_error: row.last_error === null ? null : String(row.last_error),
    next_attempt_at: iso(row.next_attempt_at as Date | string | null),
    created_at: iso(row.created_at as Date | string) ?? String(row.created_at),
    updated_at: iso(row.updated_at as Date | string) ?? String(row.updated_at),
  }
}

function permitRow(row: Record<string, unknown>): ManagedExecutionPermit {
  const checks = row.required_checks
  if (!Array.isArray(checks) || !checks.every((item): item is string => typeof item === 'string'))
    throw makeError('PROTOCOL_ERROR', 'ExecutionPermit required_checks 不是字符串数组')
  const budget = row.budget
  if (typeof budget !== 'object' || budget === null || Array.isArray(budget))
    throw makeError('PROTOCOL_ERROR', 'ExecutionPermit budget 不是对象')
  const decision =
    row.decision_request_id === null
      ? undefined
      : {
          request_id: String(row.decision_request_id),
          request_revision: Number(row.decision_request_revision),
          resolution_id: String(row.decision_resolution_id),
          digest: String(row.decision_digest),
        }
  return {
    schema_version: '1.0',
    id: String(row.id),
    action_intent_id: String(row.action_intent_id),
    project_id: String(row.project_id),
    repo_id: String(row.repo_id),
    action: row.action as ManagedExecutionPermit['action'],
    authorization: {
      kind: 'delegation_policy',
      id: String(row.authorization_id),
      version: Number(row.authorization_version),
      rule_id: String(row.authorization_rule_id),
      digest: String(row.authorization_digest),
    },
    authorization_epoch: Number(row.authorization_epoch),
    task_control_generation: Number(row.task_control_generation),
    budget: budget as ManagedExecutionPermit['budget'],
    ...(decision === undefined ? {} : { decision }),
    expected_sha: String(row.expected_sha),
    diff_digest: String(row.diff_digest),
    target_digest: String(row.target_digest),
    required_checks: checks,
    environment: row.environment as ManagedExecutionPermit['environment'],
    fencing_token: Number(row.fencing_token),
    idempotency_key: String(row.idempotency_key),
    issued_at: iso(row.issued_at as Date | string) ?? String(row.issued_at),
    expires_at: iso(row.expires_at as Date | string) ?? String(row.expires_at),
    status: row.status as ManagedExecutionPermit['status'],
  }
}

export interface EnqueueActionInput {
  readonly task_id: string
  readonly project_id: string
  readonly repo_id: string
  readonly action?: ManagedActionKind
  readonly remote_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly base_sha?: string
  readonly integration_tree_sha?: string
  readonly diff_digest: string
  readonly environment: ManagedActionIntent['environment']
  readonly reversibility: ManagedActionIntent['reversibility']
  readonly affected_resources: readonly string[]
  readonly pr_title: string
  readonly pr_body: string
  readonly project_required_checks?: readonly string[]
  readonly pr_number?: number
  readonly merge_method?: MergeMethod
  readonly delete_branch?: boolean
  readonly review_evidence_digest?: string
  readonly check_evidence_digest?: string
  readonly merge_slot_lease_token?: string
  readonly merge_slot_generation?: number
  readonly decision?: ManagedActionIntent['decision']
  readonly created_at: string
}

export interface EnqueuedAction {
  readonly intentId: string
  readonly outboxId: string
}

async function replayPushIntentInTx(
  c: PoolClient,
  input: EnqueueActionInput,
  idempotencyKey: string,
): Promise<EnqueuedAction & { readonly alreadyAttached: boolean }> {
  const row = (
    await c.query<{ intent_id: string; outbox_id: string; status: ManagedActionOutboxStatus }>(
      `SELECT i.id AS intent_id,o.id AS outbox_id,o.status
       FROM managed_action_intent i JOIN managed_action_outbox o ON o.action_intent_id=i.id
       WHERE i.idempotency_key=$1`,
      [idempotencyKey],
    )
  ).rows[0]
  if (row === undefined) throw makeError('STALE_EVIDENCE', '已有推送意图但没有可核实的投递记录')
  const original = await getActionIntent(row.intent_id, c)
  const { affected_resources, project_required_checks, ...target } = input
  if (
    original === null ||
    original.action !== 'push_and_pr' ||
    original.task_id !== input.task_id ||
    original.project_id !== input.project_id ||
    original.repo_id !== input.repo_id ||
    original.head_sha !== input.head_sha ||
    original.diff_digest !== input.diff_digest ||
    original.decision?.request_id !== input.decision?.request_id ||
    original.decision?.request_revision !== input.decision?.request_revision ||
    original.decision?.resolution_id !== input.decision?.resolution_id ||
    original.decision?.digest !== input.decision?.digest ||
    actionTargetDigest(original) !==
      actionTargetDigest({
        ...target,
        affected_resources: [...affected_resources],
        ...(project_required_checks === undefined
          ? {}
          : { project_required_checks: [...project_required_checks] }),
      })
  )
    throw makeError(
      'STALE_EVIDENCE',
      '同一提交已有不同的推送意图，保留原动作，不覆盖其目标或授权证据',
    )

  const task = (
    await c.query<{
      status: ManagedTicketStatus
      action_id: string | null
      outbox_id: string | null
    }>(
      `SELECT status, handoff->>'action_intent_id' AS action_id, handoff->>'outbox_id' AS outbox_id
       FROM managed_ticket_task WHERE id=$1`,
      [input.task_id],
    )
  ).rows[0]
  if (
    task?.action_id === row.intent_id &&
    task.outbox_id === row.outbox_id &&
    ['WAITING_GATEWAY', 'PR_OPENED', 'CHECKING', 'PR_READY', 'MERGING', 'MERGED', 'DONE'].includes(
      task.status,
    )
  ) {
    return { intentId: row.intent_id, outboxId: row.outbox_id, alreadyAttached: true }
  }
  // 只把尚未开始的同一动作接回当前合法 land；不把已发送、失败、未知或人工控制的状态重排。
  if (task?.status !== 'RUNNING' || row.status !== 'PENDING')
    throw makeError(
      'STALE_EVIDENCE',
      `同一提交已有推送记录（${row.status}），须先核实原交付结果；未再次推送`,
    )
  return { intentId: row.intent_id, outboxId: row.outbox_id, alreadyAttached: false }
}

export async function enqueueActionIntent(
  c: PoolClient,
  input: EnqueueActionInput,
): Promise<EnqueuedAction> {
  let intentId: string = randomUUID()
  let outboxId: string = randomUUID()
  const action = input.action ?? 'push_and_pr'
  const proofKey =
    action === 'merge_pr' && !input.decision
      ? ':proof:' +
        sha256CanonicalJson([
          input.review_evidence_digest ?? null,
          input.check_evidence_digest ?? null,
        ])
      : ''
  const idempotencyKey =
    input.decision === undefined
      ? `ticket:${input.task_id}:${action}:${input.head_sha}${proofKey}`
      : `ticket:${input.task_id}:${action}:${input.head_sha}:decision:${input.decision.resolution_id}`
  const inserted = await c.query(
    `INSERT INTO managed_action_intent(
      id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
      head_sha,base_sha,integration_tree_sha,diff_digest,environment,reversibility,affected_resources,
      pr_title,pr_body,decision_request_id,decision_request_revision,
      decision_resolution_id,decision_digest,idempotency_key,created_at,project_required_checks,
      pr_number,merge_method,delete_branch,review_evidence_digest,check_evidence_digest
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,
      $18,$19,$20,$21,$22,$23,$24::jsonb,$25,$26,$27,$28,$29
    ) ${action === 'push_and_pr' ? 'ON CONFLICT (idempotency_key) DO NOTHING' : ''}`,
    [
      intentId,
      input.task_id,
      input.project_id,
      input.repo_id,
      action,
      input.remote_url,
      input.base_branch,
      input.head_branch,
      input.head_sha,
      input.base_sha ?? null,
      input.integration_tree_sha ?? null,
      input.diff_digest,
      input.environment,
      input.reversibility,
      JSON.stringify(input.affected_resources),
      input.pr_title,
      input.pr_body,
      input.decision?.request_id ?? null,
      input.decision?.request_revision ?? null,
      input.decision?.resolution_id ?? null,
      input.decision?.digest ?? null,
      idempotencyKey,
      input.created_at,
      input.project_required_checks === undefined
        ? null
        : JSON.stringify(input.project_required_checks),
      input.pr_number ?? null,
      input.merge_method ?? null,
      input.delete_branch ?? null,
      input.review_evidence_digest ?? null,
      input.check_evidence_digest ?? null,
    ],
  )
  const replayed = inserted.rowCount === 0
  if (replayed) {
    const replay = await replayPushIntentInTx(c, input, idempotencyKey)
    intentId = replay.intentId
    outboxId = replay.outboxId
    if (replay.alreadyAttached) return { intentId, outboxId }
  } else {
    await c.query(
      `INSERT INTO managed_action_outbox(
         id,action_intent_id,status,merge_slot_lease_token,merge_slot_generation,created_at,updated_at
       )
       VALUES($1,$2,'PENDING',$3,$4,$5,$5)`,
      [
        outboxId,
        intentId,
        input.merge_slot_lease_token ?? null,
        input.merge_slot_generation ?? null,
        input.created_at,
      ],
    )
  }
  if (action === 'push_and_pr') {
    const taskRow = (
      await c.query<{ status: ManagedTicketStatus; completion_target: string }>(
        'SELECT status,completion_target FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [input.task_id],
      )
    ).rows[0]
    if (taskRow !== undefined) {
      assertManagedTicketStatusTransition(taskRow.status, 'WAITING_GATEWAY', 'QueueAction')
    }
    const completionTarget = taskRow?.completion_target ?? 'pr_ready'
    await c.query(
      `UPDATE managed_ticket_task SET status='WAITING_GATEWAY',
         handoff=((COALESCE(handoff,'{}'::jsonb)
           - 'infra_backoff' - 'rework_envelope' - 'ci_rework' - 'pr_rework'
           - 'merge_sync_conflict' - 'check_gate' - 'merge_intent' - 'merge_gate'
           - 'redline_downgrade' - 'elevated_review_downgrade'
           - 'commit_policy_downgrade' - 'pr_review_limit_downgrade') #- '{supervision,active_systemic_fault}') || $2::jsonb,
         lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=$3
       WHERE id=$1`,
      [
        input.task_id,
        JSON.stringify({
          action_intent_id: intentId,
          outbox_id: outboxId,
          action,
          remote_url: input.remote_url,
          base_branch: input.base_branch,
          head_branch: input.head_branch,
          head_sha: input.head_sha,
          diff_digest: input.diff_digest,
          completion_target: completionTarget,
        }),
        input.created_at,
      ],
    )
  }
  await ticketEvent(
    c,
    input.task_id,
    replayed ? 'ManagedTicketActionReattached' : 'ManagedTicketActionQueued',
    {
      actionIntentId: intentId,
      outboxId,
      action,
      remoteUrl: input.remote_url,
      baseBranch: input.base_branch,
      headBranch: input.head_branch,
      headSha: input.head_sha,
      diffDigest: input.diff_digest,
    },
  )
  return { intentId, outboxId }
}

export interface EnqueueMergeActionInput extends Omit<EnqueueActionInput, 'action'> {
  readonly pr_number: number
  readonly merge_method: MergeMethod
  readonly delete_branch: boolean
  readonly review_evidence_digest: string
  readonly check_evidence_digest: string
  readonly allowedFromStatuses?: readonly ('PR_READY' | 'WAITING_HUMAN')[]
  readonly clearPendingDecision?: boolean
  readonly incrementControlGeneration?: boolean
  readonly extraHandoff?: Readonly<Record<string, unknown>>
}

async function tryRearmBlockedAutonomousMergeInTx(
  c: PoolClient,
  input: EnqueueMergeActionInput,
): Promise<(EnqueuedAction & { readonly originalDeleteBranch: boolean }) | null> {
  const resolutionId = input.decision?.resolution_id ?? null
  const prior = (
    await c.query<{
      intent_id: string
      outbox_id: string
      outbox_status: string
      outbox_permit_id: string | null
      outbox_last_error: string | null
      outbox_result: unknown
      approved: boolean
      target_matches: boolean
      base_sha: string | null
      integration_tree_sha: string | null
      delete_branch: boolean
      issued_permit: boolean
      diff_digest: string
      pr_number: number | null
      review_evidence_digest: string | null
      check_evidence_digest: string | null
    }>(
      `SELECT i.id AS intent_id,
              o.id AS outbox_id,
              o.status AS outbox_status,
              o.permit_id AS outbox_permit_id,
              o.last_error AS outbox_last_error,
              o.result AS outbox_result,
              (i.decision_resolution_id IS NOT NULL) AS approved,
              (i.repo_id=$4 AND i.remote_url=$5 AND i.head_branch=$6 AND i.base_branch=$7
               AND i.merge_method=$8 AND i.diff_digest=$9 AND i.pr_number=$10) AS target_matches,
              i.base_sha, i.integration_tree_sha, i.delete_branch,
              EXISTS (SELECT 1 FROM managed_execution_permit p WHERE p.action_intent_id=i.id) AS issued_permit,
              i.diff_digest,
              i.pr_number,
              i.review_evidence_digest,
              i.check_evidence_digest
       FROM managed_action_intent i
       JOIN managed_action_outbox o ON o.action_intent_id=i.id
       WHERE i.task_id=$1
         AND i.action='merge_pr'
         AND i.head_sha=$2
         AND ($3::uuid IS NULL OR i.decision_resolution_id=$3)
       ORDER BY i.created_at DESC,i.id
       FOR UPDATE OF o`,
      [
        input.task_id,
        input.head_sha,
        resolutionId,
        input.repo_id,
        input.remote_url,
        input.head_branch,
        input.base_branch,
        input.merge_method,
        input.diff_digest,
        input.pr_number,
      ],
    )
  ).rows
  if (resolutionId === null && prior.some((row) => row.approved))
    throw makeError('STALE_EVIDENCE', '具名批准不可换成自动合并，需先复核原决议')
  const existing = prior.find(
    (row) =>
      row.review_evidence_digest === input.review_evidence_digest &&
      row.check_evidence_digest === input.check_evidence_digest,
  )
  if (
    prior.some((row) => {
      if (!row.target_matches) return true
      // Same proof reuses the original immutable action, never the wider proposal. Legacy
      // unbound bases may gain an exact current slot; already-bound targets cannot change.
      if (row === existing)
        return (
          (((row.base_sha === null && input.base_sha != null) ||
            (row.integration_tree_sha === null && input.integration_tree_sha != null)) &&
            (!input.merge_slot_lease_token || input.merge_slot_generation == null)) ||
          (row.base_sha !== null && row.base_sha !== input.base_sha) ||
          (row.integration_tree_sha !== null &&
            row.integration_tree_sha !== input.integration_tree_sha) ||
          (row.delete_branch && !input.delete_branch)
        )
      // A different proof would create a new action: require exactly the same target and effects.
      return (
        row.base_sha !== (input.base_sha ?? null) ||
        row.integration_tree_sha !== (input.integration_tree_sha ?? null) ||
        row.delete_branch !== input.delete_branch
      )
    })
  )
    throw makeError('STALE_EVIDENCE', '原合并意图的仓库、PR、提交或交付目标已变，未再次入队')
  if (
    prior.some((row) => {
      if (row === existing) return false
      // 保留既有的无许可 BLOCKED 换证重入能力（merge-evidence-version）
      if (row.outbox_status === 'BLOCKED' && !row.issued_permit && row.outbox_permit_id === null) {
        return false
      }
      if (row.outbox_status === 'BLOCKED' || row.outbox_status === 'FAILED') {
        const res =
          typeof row.outbox_result === 'object' && row.outbox_result !== null
            ? (row.outbox_result as Record<string, unknown>)
            : null
        const opFact =
          res && typeof res.operational_fact === 'object' && res.operational_fact !== null
            ? (res.operational_fact as Record<string, unknown>)
            : null
        const attempt =
          res && typeof res.merge_attempt === 'object' && res.merge_attempt !== null
            ? (res.merge_attempt as Record<string, unknown>)
            : null
        const queueObs =
          res && typeof res.queue_observation === 'object' && res.queue_observation !== null
            ? (res.queue_observation as Record<string, unknown>)
            : null
        // fail-closed：仅当 outbox_result 明确证明未产生远端合并时才允许安全换证重入（#686-10）
        const explicitlyNoRemoteMerge =
          res?.remoteEffectUnknown === false ||
          opFact?.remoteEffectUnknown === false ||
          attempt?.dispatch_phase === 'not_dispatched' ||
          (attempt?.mode === 'native_merge_queue' && queueObs?.state === 'not_queued')
        return !explicitlyNoRemoteMerge
      }
      return true
    })
  ) {
    throw makeError('STALE_EVIDENCE', '旧合并意图可能已触达远端，须先对账；未换证重送')
  }
  if (!existing) {
    if (prior.length && resolutionId !== null)
      throw makeError('STALE_EVIDENCE', '具名批准绑定原有证据，不用于新的合并意图')
    // 旧动作从未取得执行许可才能用新证据建立独立意图；许可仍须由网关重新签发。
    return null
  }
  const canRearmBlocked =
    ['BLOCKED', 'FAILED'].includes(existing.outbox_status) && resolutionId === null
  const canRearmLostSlot =
    existing.outbox_status === 'BLOCKED' &&
    existing.outbox_permit_id === null &&
    (existing.outbox_last_error ?? '').startsWith('MERGE_SLOT_LOST:')
  if (!canRearmBlocked && !canRearmLostSlot)
    throw makeError('STALE_EVIDENCE', `当前合并意图已有 ${existing.outbox_status} 回执；未重复入队`)
  await c.query(
    `UPDATE managed_action_outbox
     SET status='PENDING',
         lease_token=NULL,
         lease_until=NULL,
         permit_id=NULL,
         last_error=NULL,
         merge_slot_lease_token=$3,
         merge_slot_generation=$4,
         next_attempt_at=$2,
         updated_at=$2
     WHERE id=$1`,
    [
      existing.outbox_id,
      input.created_at,
      input.merge_slot_lease_token ?? null,
      input.merge_slot_generation ?? null,
    ],
  )
  return {
    intentId: existing.intent_id,
    outboxId: existing.outbox_id,
    originalDeleteBranch: existing.delete_branch,
  }
}

/**
 * 在同一控制事务中入队 merge_pr 动作意图与 outbox，并把任务从 PR_READY（或经人批准的 WAITING_HUMAN）推进到 MERGING。
 */
export async function enqueueMergeActionIntent(
  c: PoolClient,
  input: EnqueueMergeActionInput,
): Promise<EnqueuedAction> {
  // 将同一任务的换证请求串行化；不能因为证据不同把两笔可能发送的动作并排放行。
  await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [input.task_id])
  const rearmed = await tryRearmBlockedAutonomousMergeInTx(c, input)
  const enqueued = rearmed ?? (await enqueueActionIntent(c, { ...input, action: 'merge_pr' }))
  const allowedStatuses = input.allowedFromStatuses ?? ['PR_READY']
  const currentTask = (
    await c.query<{ status: ManagedTicketStatus }>(
      'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
      [input.task_id],
    )
  ).rows[0]
  if (
    currentTask !== undefined &&
    (allowedStatuses as readonly ManagedTicketStatus[]).includes(currentTask.status)
  ) {
    assertManagedTicketStatusTransition(
      currentTask.status,
      'MERGING',
      currentTask.status === 'WAITING_HUMAN' ? 'PrDecisionApprove' : 'QueueAutoMerge',
    )
  }
  const effectiveDeleteBranch = rearmed?.originalDeleteBranch ?? input.delete_branch
  const extraHandoff = input.extraHandoff ?? {}
  const setClauses = [
    `status='MERGING'`,
    `handoff=(COALESCE(handoff,'{}'::jsonb) - 'live_pr_observation') || $2::jsonb`,
    ...(input.clearPendingDecision === true
      ? ['pending_decision_id=NULL', 'pending_decision_revision=NULL']
      : []),
    ...(input.incrementControlGeneration === true
      ? ['control_generation=control_generation+1']
      : []),
    'lease_token=NULL',
    'lease_until=NULL',
    'last_error=NULL',
    'updated_at=$3',
  ]
  const updated = await c.query(
    `UPDATE managed_ticket_task
     SET ${setClauses.join(', ')}
     WHERE id=$1 AND status = ANY($4::text[])`,
    [
      input.task_id,
      JSON.stringify({
        ...extraHandoff,
        completion_target: 'merged',
        merge_intent: {
          action_intent_id: enqueued.intentId,
          outbox_id: enqueued.outboxId,
          pr_number: input.pr_number,
          head_sha: input.head_sha,
          diff_digest: input.diff_digest,
          merge_method: input.merge_method,
          delete_branch: effectiveDeleteBranch,
          review_evidence_digest: input.review_evidence_digest,
          check_evidence_digest: input.check_evidence_digest,
          queued_at: input.created_at,
        },
      }),
      input.created_at,
      allowedStatuses,
    ],
  )
  if (updated.rowCount !== 1) {
    throw makeError(
      'CONFLICT',
      `ticket task 已不在 ${allowedStatuses.join('/')} 状态，拒绝入队 merge_pr`,
    )
  }
  await ticketEvent(c, input.task_id, 'ManagedMergeQueued', {
    actionIntentId: enqueued.intentId,
    outboxId: enqueued.outboxId,
    prNumber: input.pr_number,
    headSha: input.head_sha,
    mergeMethod: input.merge_method,
    deleteBranch: effectiveDeleteBranch,
    reviewEvidenceDigest: input.review_evidence_digest,
    checkEvidenceDigest: input.check_evidence_digest,
  })
  return { intentId: enqueued.intentId, outboxId: enqueued.outboxId }
}

export interface ActionOutboxMergeSlotBinding {
  readonly leaseToken: string | null
  readonly leaseGeneration: number | null
}

/** 查询 merge_pr outbox 绑定的队列租约令牌与代次，保持 managed_action_intent 不可变且避免篡改公开 JSON schema。 */
export async function getActionOutboxMergeSlotBinding(
  outboxId: string,
  client?: PoolClient,
): Promise<ActionOutboxMergeSlotBinding> {
  const run = async (c: PoolClient): Promise<ActionOutboxMergeSlotBinding> => {
    const row = (
      await c.query<{
        merge_slot_lease_token: string | null
        merge_slot_generation: string | number | null
      }>(
        `SELECT merge_slot_lease_token, merge_slot_generation
         FROM managed_action_outbox
         WHERE id=$1`,
        [outboxId],
      )
    ).rows[0]
    return {
      leaseToken: row?.merge_slot_lease_token ?? null,
      leaseGeneration:
        row?.merge_slot_generation === null || row?.merge_slot_generation === undefined
          ? null
          : Number(row.merge_slot_generation),
    }
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export async function getActionIntent(
  id: string,
  client?: PoolClient,
): Promise<ManagedActionIntent | null> {
  const run = async (c: PoolClient): Promise<ManagedActionIntent | null> => {
    const row = await c.query<{ body: unknown }>(`SELECT ${INTENT_JSON} WHERE i.id=$1`, [id])
    return (row.rows[0]?.body as ManagedActionIntent | undefined) ?? null
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export async function getActionOutbox(
  id: string,
  client?: PoolClient,
): Promise<ManagedActionOutboxRecord | null> {
  const run = async (c: PoolClient): Promise<ManagedActionOutboxRecord | null> => {
    const row = await c.query<Record<string, unknown>>(
      'SELECT * FROM managed_action_outbox WHERE id=$1',
      [id],
    )
    return row.rows[0] === undefined ? null : outboxRow(row.rows[0])
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export async function getManagedActionTask(
  taskId: string,
  client?: PoolClient,
): Promise<ManagedTicketTask | null> {
  const run = async (c: PoolClient): Promise<ManagedTicketTask | null> => {
    const row = await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
      taskId,
    ])
    return row.rows[0] ?? null
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export interface RepoActionBinding {
  readonly remote_url: string
  readonly default_branch: string
  readonly default_scope_paths: readonly string[] | null
  readonly autonomy_preset: AutonomyPreset
  readonly merge_method: MergeMethod
  readonly delete_branch_on_merge: boolean
  readonly protected_paths: readonly string[] | null
  readonly max_auto_merge_files: number
  readonly elevated_review: ElevatedReviewMode
  readonly elevated_paths: readonly string[] | null
  readonly elevated_review_profile: string | null
  readonly elevated_review_passes: number
  readonly trusted_spec_authors: readonly string[]
  readonly check_timeout_ms?: number | null
  readonly git_remote_timeout_ms?: number | null
  readonly deliverable_path_gate?: 'strict' | 'escalate_human' | 'off'
  readonly commit_policy: RepoCommitPolicy
  readonly commit_policy_error?: string | null
}

async function queryRepoActionExecutionLeaseMs(c: PoolClient, repoId: string): Promise<number> {
  const row = (
    await c.query<{ git_remote_timeout_ms: number | null }>(
      'SELECT git_remote_timeout_ms FROM repo WHERE id=$1',
      [repoId],
    )
  ).rows[0]
  return managedActionExecutionLeaseMs(resolveGitRemoteTimeoutMs(row?.git_remote_timeout_ms))
}

export async function getRepoBinding(
  repoId: string,
  client?: PoolClient,
): Promise<RepoActionBinding | null> {
  const run = async (c: PoolClient): Promise<RepoActionBinding | null> => {
    const row = (
      await c.query<
        Omit<RepoActionBinding, 'commit_policy' | 'commit_policy_error' | 'trusted_spec_authors'> &
          Record<string, unknown>
      >(
        `SELECT remote_url, default_branch, default_scope_paths, autonomy_preset, merge_method, delete_branch_on_merge,
                protected_paths, max_auto_merge_files,
                elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes,
                trusted_spec_authors, check_timeout_ms, git_remote_timeout_ms, deliverable_path_gate,
                ${COMMIT_POLICY_COLUMNS.join(', ')}
         FROM repo WHERE id=$1`,
        [repoId],
      )
    ).rows[0]
    if (row === undefined) return null
    const parsedPolicy = commitPolicyFromRow(row)
    return {
      remote_url: row.remote_url,
      default_branch: row.default_branch,
      default_scope_paths: row.default_scope_paths ?? null,
      autonomy_preset: row.autonomy_preset ?? 'conservative',
      merge_method: row.merge_method,
      delete_branch_on_merge: row.delete_branch_on_merge,
      protected_paths: row.protected_paths ?? null,
      max_auto_merge_files: row.max_auto_merge_files,
      elevated_review: row.elevated_review,
      elevated_paths: row.elevated_paths ?? null,
      elevated_review_profile: row.elevated_review_profile ?? null,
      elevated_review_passes: row.elevated_review_passes,
      trusted_spec_authors: normalizeTrustedSpecAuthors(row.trusted_spec_authors),
      check_timeout_ms: typeof row.check_timeout_ms === 'number' ? row.check_timeout_ms : null,
      git_remote_timeout_ms:
        typeof row.git_remote_timeout_ms === 'number' ? row.git_remote_timeout_ms : null,
      deliverable_path_gate:
        row.deliverable_path_gate === 'escalate_human' || row.deliverable_path_gate === 'off'
          ? row.deliverable_path_gate
          : 'strict',
      commit_policy: parsedPolicy.ok ? parsedPolicy.value : {},
      commit_policy_error: parsedPolicy.ok ? null : parsedPolicy.error.detail,
    }
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export async function getLastSucceededPushHeadSha(
  taskId: string,
  headBranch: string,
  excludeIntentId: string,
  client?: PoolClient,
): Promise<string | null> {
  const run = async (c: PoolClient): Promise<string | null> => {
    const row = await c.query<{ head_sha: string }>(
      `SELECT i.head_sha
       FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id=o.action_intent_id
       WHERE i.task_id=$1 AND i.action='push_and_pr' AND i.head_branch=$2 AND i.id<>$3
         AND o.status='SUCCEEDED'
       ORDER BY o.updated_at DESC, o.created_at DESC
       LIMIT 1`,
      [taskId, headBranch, excludeIntentId],
    )
    return row.rows[0]?.head_sha ?? null
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

const VALID_HEX_SHA40 = /^[a-f0-9]{40}$/

/**
 * 列出同一 `(taskId, headBranch)` 上本工单已知（已完成推送或经安全漂移采纳）的全部合法远端 HEAD SHA，
 * 按最近优先去重返回，供 Git 推送守卫校验单向 fast-forward。
 */
export async function listKnownBranchPushHeadShas(
  taskId: string,
  headBranch: string,
  excludeIntentId: string | null,
  client?: PoolClient,
): Promise<readonly string[]> {
  const run = async (c: PoolClient): Promise<readonly string[]> => {
    const outboxRows = await c.query<{ head_sha: string; ts: string | Date | null }>(
      `SELECT i.head_sha, COALESCE(o.updated_at, o.created_at) AS ts
       FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id=o.action_intent_id
       WHERE i.task_id=$1 AND i.action='push_and_pr' AND i.head_branch=$2
         AND ($3::uuid IS NULL OR i.id<>$3::uuid)
         AND (
           o.status='SUCCEEDED'
           OR o.result->'push'->>'head_sha' = i.head_sha
         )
       ORDER BY o.updated_at DESC, o.created_at DESC`,
      [taskId, headBranch, excludeIntentId],
    )
    const driftRows = await c.query<{ adopted_head: string | null; ts: string | Date | null }>(
      `SELECT payload->>'adoptedHeadSha' AS adopted_head, occurred_at AS ts
       FROM managed_ticket_event
       WHERE task_id=$1 AND type IN ('ManagedHeadDriftAdopted', 'ManagedPrHeadAdopted')
       ORDER BY seq DESC`,
      [taskId],
    )
    const entries: Array<{ readonly sha: string; readonly tsMs: number }> = []
    for (const row of outboxRows.rows) {
      if (VALID_HEX_SHA40.test(row.head_sha)) {
        const ms = row.ts === null ? 0 : Date.parse(String(row.ts))
        entries.push({ sha: row.head_sha, tsMs: Number.isFinite(ms) ? ms : 0 })
      }
    }
    for (const row of driftRows.rows) {
      if (typeof row.adopted_head === 'string' && VALID_HEX_SHA40.test(row.adopted_head)) {
        const ms = row.ts === null ? 0 : Date.parse(String(row.ts))
        entries.push({ sha: row.adopted_head, tsMs: Number.isFinite(ms) ? ms : 0 })
      }
    }
    entries.sort((left, right) => right.tsMs - left.tsMs)
    const seen = new Set<string>()
    for (const entry of entries) {
      seen.add(entry.sha)
    }
    return [...seen]
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

/**
 * 在 `git push` 成功写入远端分支之后、`createPullRequest` 之前持久化本次推送回执，
 * 避免 PR 创建失败/超时后后续返工提交无法识别已推送的远端祖先。
 */
export async function recordActionPushSucceeded(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  pushResult: GitPushResult,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET result = COALESCE(result, '{}'::jsonb) || jsonb_build_object(
             'push',
             jsonb_build_object(
               'head_sha', $2::text,
               'created', $3::boolean,
               'pushed_at', $1::text
             )
           ),
           updated_at = $1::timestamptz
       WHERE id=$4 AND status='EXECUTING' AND permit_id=$5 AND fence=$6
       RETURNING *`,
      [
        now,
        pushResult.headSha,
        pushResult.created,
        claim.outbox.id,
        permit.id,
        permit.fencing_token,
      ],
    )
    if (updated.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝记录推送回执'))
    }
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionPushCompleted', {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      headBranch: claim.intent.head_branch,
      headSha: pushResult.headSha,
      created: pushResult.created,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function claimActionOutbox(now: string): Promise<ManagedActionOutboxClaim | null> {
  return asRole('keel_control', async (c) => {
    const candidates = await c.query<Record<string, unknown>>(
      `SELECT o.* FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id=o.action_intent_id
       JOIN (
         SELECT DISTINCT ON (i2.project_id) o2.id
         FROM managed_action_outbox o2
         JOIN managed_action_intent i2 ON i2.id=o2.action_intent_id
         WHERE (o2.status='PENDING' AND (o2.next_attempt_at IS NULL OR o2.next_attempt_at <= $1))
            OR (o2.status='LEASED' AND o2.lease_until <= $1)
         ORDER BY i2.project_id,o2.created_at,o2.id
       ) fair ON fair.id=o.id
       ORDER BY o.created_at,o.id
       FOR UPDATE OF o SKIP LOCKED LIMIT 1`,
      [now],
    )
    const row = candidates.rows[0]
    if (row === undefined) return null
    const leaseToken = randomUUID()
    const leaseUntil = new Date(Date.parse(now) + 120_000).toISOString()
    await c.query(
      `UPDATE managed_action_outbox SET status='LEASED',lease_token=$2,lease_until=$3,
         attempts=attempts+1,updated_at=$1 WHERE id=$4`,
      [now, leaseToken, leaseUntil, row.id],
    )
    const intent = await getActionIntent(String(row.action_intent_id), c)
    if (intent === null) throw makeError('PROTOCOL_ERROR', 'action outbox 引用的 intent 不存在')
    const outbox = await getActionOutbox(String(row.id), c)
    if (outbox === null) throw makeError('PROTOCOL_ERROR', 'action outbox 刚刚消失')
    return { outbox, intent }
  })
}

async function pauseActionTaskIfInGatewayInTx(
  c: PoolClient,
  taskId: string,
  lastError: string,
  now: string,
): Promise<void> {
  const row = (
    await c.query<{ status: ManagedTicketStatus }>(
      'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
      [taskId],
    )
  ).rows[0]
  if (row === undefined || (row.status !== 'WAITING_GATEWAY' && row.status !== 'MERGING')) return
  assertManagedTicketStatusTransition(
    row.status,
    'PAUSED',
    row.status === 'MERGING' ? 'MergePrBlockedOrUncertain' : 'GatewayBlockedOrFailed',
  )
  await c.query(
    `UPDATE managed_ticket_task SET status='PAUSED',last_error=$2,updated_at=$1 WHERE id=$3`,
    [now, lastError, taskId],
  )
}

export async function expireExecutingActions(now: string): Promise<number> {
  return asRole('keel_control', async (c) => {
    const rows = await c.query<{
      id: string
      permit_id: string | null
      task_id: string
    }>(
      `SELECT o.id,o.permit_id,i.task_id
       FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id
       WHERE o.status='EXECUTING' AND o.lease_until <= $1
       FOR UPDATE OF o SKIP LOCKED`,
      [now],
    )
    for (const row of rows.rows) {
      await c.query(
        `UPDATE managed_action_outbox SET status='UNCERTAIN',
           last_error='gateway lease expired while executing',lease_token=NULL,
           lease_until=NULL,updated_at=$1 WHERE id=$2`,
        [now, row.id],
      )
      if (row.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit SET status='EXPIRED'
           WHERE id=$1 AND status='VALID'`,
          [row.permit_id],
        )
      }
      await pauseActionTaskIfInGatewayInTx(
        c,
        row.task_id,
        'ACTION_UNCERTAIN: gateway lease expired while executing',
        now,
      )
      await ticketEvent(c, row.task_id, 'ManagedActionLeaseExpired', {
        outboxId: row.id,
        permitId: row.permit_id,
      })
    }
    return rows.rowCount ?? 0
  })
}

export async function issuePermit(
  claim: ManagedActionOutboxClaim,
  authorization: Extract<ActionAuthorization, { ok: true }>,
  now: string,
): Promise<ManagedExecutionPermit> {
  return asRole('keel_control', async (c) => {
    const locked = await c.query<{ available: boolean }>(
      `SELECT managed_action_policy_available($1,$2,$3,$4::timestamptz) AS available`,
      [authorization.policy_id, claim.intent.project_id, authorization.policy_version, now],
    )
    if (locked.rows[0]?.available !== true)
      throw makeError('CONFLICT', '授权策略在签发许可前已失效')
    const memory = await c.query<{ epoch: string | number }>(
      'SELECT managed_project_authorization_epoch_lock($1) AS epoch',
      [claim.intent.project_id],
    )
    const authorizationEpoch = Number(memory.rows[0]?.epoch)
    if (!Number.isSafeInteger(authorizationEpoch) || authorizationEpoch < 0)
      throw makeError('CONFLICT', '项目授权 epoch 无效')
    const task = await c.query<{ control_generation: string | number }>(
      'SELECT control_generation FROM managed_ticket_task WHERE id=$1 FOR SHARE',
      [claim.intent.task_id],
    )
    const taskControlGeneration = Number(task.rows[0]?.control_generation)
    if (!Number.isSafeInteger(taskControlGeneration) || taskControlGeneration < 0)
      throw makeError('CONFLICT', 'ticket task 不存在或控制代次无效')
    await c.query(
      `UPDATE managed_execution_permit SET status='REVOKED'
       WHERE action_intent_id=$1 AND status='VALID'`,
      [claim.intent.id],
    )
    const executionLeaseMs = await queryRepoActionExecutionLeaseMs(c, claim.intent.repo_id)
    const expiresAt = new Date(Date.parse(now) + executionLeaseMs).toISOString()
    const permitId = randomUUID()
    const inserted = await c.query<Record<string, unknown>>(
      `INSERT INTO managed_execution_permit(
        id,action_intent_id,project_id,repo_id,action,authorization_kind,
        authorization_id,authorization_version,authorization_rule_id,authorization_digest,
        authorization_epoch,task_control_generation,budget,
        decision_request_id,decision_request_revision,decision_resolution_id,decision_digest,
        expected_sha,diff_digest,target_digest,required_checks,environment,
        idempotency_key,issued_at,expires_at
      ) VALUES(
        $1,$2,$3,$4,$5,'delegation_policy',$6,$7,$8,$9,$10,$11,$12::jsonb,
        $13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22,$23,$24
      )
      RETURNING *`,
      [
        permitId,
        claim.intent.id,
        claim.intent.project_id,
        claim.intent.repo_id,
        claim.intent.action,
        authorization.policy_id,
        authorization.policy_version,
        authorization.rule_id,
        authorization.digest,
        authorizationEpoch,
        taskControlGeneration,
        JSON.stringify(authorization.budget),
        claim.intent.decision?.request_id ?? null,
        claim.intent.decision?.request_revision ?? null,
        claim.intent.decision?.resolution_id ?? null,
        claim.intent.decision?.digest ?? null,
        claim.intent.head_sha,
        claim.intent.diff_digest,
        actionTargetDigest(claim.intent),
        JSON.stringify(authorization.required_checks),
        claim.intent.environment,
        `permit:${claim.intent.id}:${randomUUID()}`,
        now,
        expiresAt,
      ],
    )
    const row = inserted.rows[0]
    if (row === undefined) throw makeError('CONFLICT', '执行许可写入失败')
    const available = await c.query<{ available: boolean }>(
      `SELECT managed_execution_permit_available($1,$2::timestamptz) AS available`,
      [permitId, now],
    )
    if (available.rows[0]?.available !== true)
      throw makeError('CONFLICT', '执行许可的决定、授权或任务控制状态已失效')
    return permitRow(row)
  })
}

export async function executionPermitAvailable(
  permitId: string,
  at: string,
  client?: PoolClient,
): Promise<boolean> {
  const run = async (c: PoolClient): Promise<boolean> => {
    const row = await c.query<{ available: boolean }>(
      'SELECT managed_execution_permit_available($1,$2::timestamptz) AS available',
      [permitId, at],
    )
    return row.rows[0]?.available === true
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

/**
 * 发送外部写入前读取已锁定授权的最早截止时间；事务结束后再取当前时间。
 * 授权谓词始终由 managed_execution_permit_available 执行，本查询只读取同一批边界。
 */
export async function executionPermitCanDispatch(
  permitId: string,
  clock: () => string,
): Promise<boolean> {
  const checkedAt = clock()
  const deadline = await asRole('keel_control', async (c) => {
    if (!(await executionPermitAvailable(permitId, checkedAt, c))) return null
    const result = await c.query<{ deadline: Date | string | null }>(
      `SELECT LEAST(p.expires_at, policy.valid_until, refs.deadline) AS deadline
       FROM managed_execution_permit p
       JOIN managed_delegation_policy policy
         ON policy.id=p.authorization_id AND policy.project_id=p.project_id
        AND policy.version=p.authorization_version
       LEFT JOIN managed_decision_resolution resolution
         ON resolution.id=p.decision_resolution_id
        AND resolution.request_id=p.decision_request_id
        AND resolution.request_revision=p.decision_request_revision
        AND resolution.context_digest=p.decision_digest
       CROSS JOIN LATERAL (
         SELECT MIN(LEAST(decision.valid_until, referenced_policy.valid_until)) AS deadline,
                COUNT(*) FILTER (WHERE decision.id IS NULL AND referenced_policy.id IS NULL) AS missing
         FROM jsonb_array_elements(resolution.authority_refs) AS authority(value)
         LEFT JOIN managed_project_decision decision
           ON authority.value->>'kind'='project_decision'
          AND decision.id=(authority.value->>'id')::uuid
          AND decision.version=(authority.value->>'version')::int AND decision.project_id=p.project_id
         LEFT JOIN managed_delegation_policy referenced_policy
           ON authority.value->>'kind'='delegation_policy'
          AND referenced_policy.id=(authority.value->>'id')::uuid
          AND referenced_policy.version=(authority.value->>'version')::int
          AND referenced_policy.project_id=p.project_id
       ) refs
       WHERE p.id=$1 AND refs.missing=0
         AND (p.decision_request_id IS NULL OR resolution.id IS NOT NULL)`,
      [permitId],
    )
    const [row] = result.rows
    return result.rows.length === 1 && row !== undefined ? iso(row.deadline) : null
  })
  return deadline !== null && Date.parse(clock()) < Date.parse(deadline)
}

export async function getExecutionPermit(
  id: string,
  client?: PoolClient,
): Promise<ManagedExecutionPermit | null> {
  const run = async (c: PoolClient): Promise<ManagedExecutionPermit | null> => {
    const row = (
      await c.query<Record<string, unknown>>('SELECT * FROM managed_execution_permit WHERE id=$1', [
        id,
      ])
    ).rows[0]
    return row === undefined ? null : permitRow(row)
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

export type GatewayBlockAttribution = 'technical_precondition' | 'authority_or_budget'

async function isDecisionAuthorityValidInTx(
  c: PoolClient,
  input: {
    readonly projectId: string
    readonly taskId: string
    readonly decision: NonNullable<ManagedActionIntent['decision']>
    readonly now: string
  },
): Promise<boolean> {
  const validDecision = (
    await c.query<{ valid: boolean }>(
      `SELECT (
         NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(res.authority_refs) AS a(value)
           LEFT JOIN managed_project_decision pd
             ON a.value->>'kind' = 'project_decision'
            AND pd.id = (a.value->>'id')::uuid
            AND pd.project_id = $1
            AND pd.version = (a.value->>'version')::int
            AND pd.revoked_at IS NULL
            AND pd.superseded_by IS NULL
            AND pd.valid_from <= $6::timestamptz
            AND (pd.valid_until IS NULL OR pd.valid_until > $6::timestamptz)
           LEFT JOIN managed_delegation_policy dp
             ON a.value->>'kind' = 'delegation_policy'
            AND dp.id = (a.value->>'id')::uuid
            AND dp.project_id = $1
            AND dp.version = (a.value->>'version')::int
            AND dp.revoked_at IS NULL
            AND dp.superseded_by IS NULL
            AND dp.valid_from <= $6::timestamptz
            AND (dp.valid_until IS NULL OR dp.valid_until > $6::timestamptz)
           WHERE pd.id IS NULL AND dp.id IS NULL
         )
       ) AS valid
       FROM managed_decision_request req
       JOIN managed_decision_resolution res
         ON res.id = $4
        AND res.request_id = req.id
        AND res.request_revision = req.revision
       WHERE req.id = $2
         AND req.revision = $3
         AND req.project_id = $1
         AND req.managed_ticket_task_id = $7
         AND req.status = 'RESOLVED'
         AND res.input_digest = req.input_digest
         AND res.context_digest = $5
         AND res.disposition IN ('delegated', 'human_confirmed')
       LIMIT 1`,
      [
        input.projectId,
        input.decision.request_id,
        input.decision.request_revision,
        input.decision.resolution_id,
        input.decision.digest,
        input.now,
        input.taskId,
      ],
    )
  ).rows[0]?.valid
  return validDecision === true
}

async function authorizeCurrentGenerationActionInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<ManagedTicketTask, 'id' | 'repo_id' | 'status' | 'last_error'>
    readonly intent: ManagedActionIntent
    readonly action: ManagedActionIntent['action']
    readonly attempts: number
    readonly now: string
  },
): Promise<Extract<ActionAuthorization, { ok: true }> | null> {
  const { task, intent, action, attempts, now } = input
  if (
    task.status === 'CANCELLED' ||
    task.status === 'DONE' ||
    task.status === 'FAILED' ||
    isManualPauseError(task.last_error) ||
    (task.status === 'PAUSED' && (await hasManualPauseEventInTx(c, task.id)))
  ) {
    return null
  }
  const repo = await getRepoBinding(intent.repo_id, c)
  if (
    repo === null ||
    repo.remote_url !== intent.remote_url ||
    repo.default_branch !== intent.base_branch
  ) {
    return null
  }
  const policies = await listDelegationPoliciesInTx(c, intent.project_id)
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId: task.id,
    now,
  })
  const availableEvidence = await readTaskAvailableEvidence(c, {
    taskId: task.id,
    headSha: intent.head_sha,
    diffDigest: intent.diff_digest,
  })
  const decision = authorizeAction(
    {
      project_id: intent.project_id,
      action,
      environment: intent.environment,
      reversibility: intent.reversibility,
      affected_resources: intent.affected_resources,
      ...(intent.project_required_checks === undefined
        ? {}
        : { project_required_checks: intent.project_required_checks }),
      attempts,
      usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
      available_evidence: availableEvidence,
      now,
    },
    policies,
  )
  if (!decision.ok) return null

  const policyAvailable = (
    await c.query<{ available: boolean }>(
      'SELECT managed_action_policy_available($1,$2,$3,$4::timestamptz) AS available',
      [decision.policy_id, intent.project_id, decision.policy_version, now],
    )
  ).rows[0]?.available
  if (policyAvailable !== true) return null

  if (
    intent.decision !== undefined &&
    !(await isDecisionAuthorityValidInTx(c, {
      projectId: intent.project_id,
      taskId: task.id,
      decision: intent.decision,
      now,
    }))
  ) {
    return null
  }
  return decision
}

/** 仅执行现行代次与授权的只读校验，不签发或消费 permit（供预检使用）。 */
export async function canReissueCheckPermitForCurrentGenerationInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<ManagedTicketTask, 'id' | 'repo_id' | 'status' | 'last_error'>
    readonly intent: ManagedActionIntent
    readonly now: string
  },
): Promise<boolean> {
  const decision = await authorizeCurrentGenerationActionInTx(c, {
    task: input.task,
    intent: input.intent,
    action: 'push_and_pr',
    attempts: 0,
    now: input.now,
  })
  return decision !== null
}

export async function reissueConsumedCheckPermitForCurrentGenerationInTx(
  c: PoolClient,
  input: {
    readonly task: Pick<
      ManagedTicketTask,
      'id' | 'repo_id' | 'status' | 'last_error' | 'control_generation'
    >
    readonly intent: ManagedActionIntent
    readonly expectedControlGeneration: number
    readonly now: string
  },
): Promise<ManagedExecutionPermit | null> {
  const { task, intent, expectedControlGeneration, now } = input
  const decision = await authorizeCurrentGenerationActionInTx(c, {
    task,
    intent,
    action: 'push_and_pr',
    attempts: 0,
    now,
  })
  if (decision === null) return null

  const epochRow = await c.query<{ epoch: string | number }>(
    'SELECT managed_project_authorization_epoch_lock($1) AS epoch',
    [intent.project_id],
  )
  const authorizationEpoch = Number(epochRow.rows[0]?.epoch)
  if (!Number.isSafeInteger(authorizationEpoch) || authorizationEpoch < 0) return null

  // 若旧决策引用的 delegation_policy 已失效或被新版本替代，而新策略已直接授权本动作，则不强绑陈旧决策避免触发 PG guard 异常（#686-14）。
  let attachDecision = intent.decision !== undefined
  if (intent.decision !== undefined) {
    const stalePolicyRef = await c.query(
      `SELECT 1
       FROM managed_decision_resolution res
       CROSS JOIN LATERAL jsonb_array_elements(res.authority_refs) AS a(value)
       LEFT JOIN managed_delegation_policy dp
         ON a.value->>'kind' = 'delegation_policy'
        AND dp.id = (a.value->>'id')::uuid
        AND dp.project_id = $3
        AND dp.version = (a.value->>'version')::int
       WHERE res.id = $1
         AND res.request_id = $2
         AND a.value->>'kind' = 'delegation_policy'
         AND (
           dp.id IS NULL
           OR dp.revoked_at IS NOT NULL
           OR dp.superseded_by IS NOT NULL
           OR (dp.valid_until IS NOT NULL AND dp.valid_until <= $4::timestamptz)
         )
       LIMIT 1`,
      [intent.decision.resolution_id, intent.decision.request_id, intent.project_id, now],
    )
    if (stalePolicyRef.rowCount !== 0) {
      const hasHumanDisposition = await c.query(
        `SELECT 1 FROM managed_decision_resolution
         WHERE id = $1 AND disposition = 'human_confirmed' LIMIT 1`,
        [intent.decision.resolution_id],
      )
      if (hasHumanDisposition.rowCount === 0) {
        attachDecision = false
      } else {
        return null
      }
    }
  }

  const permitId = randomUUID()
  const executionLeaseMs = await queryRepoActionExecutionLeaseMs(c, intent.repo_id)
  const expiresAt = new Date(Date.parse(now) + executionLeaseMs).toISOString()
  await c.query(
    `INSERT INTO managed_execution_permit(
       id,action_intent_id,project_id,repo_id,action,authorization_kind,
       authorization_id,authorization_version,authorization_rule_id,authorization_digest,
       authorization_epoch,task_control_generation,budget,
       decision_request_id,decision_request_revision,decision_resolution_id,decision_digest,
       expected_sha,diff_digest,target_digest,required_checks,environment,
       idempotency_key,issued_at,expires_at
     ) VALUES(
       $1,$2,$3,$4,$5,'delegation_policy',$6,$7,$8,$9,$10,$11,$12::jsonb,
       $13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22,$23,$24
     )`,
    [
      permitId,
      intent.id,
      intent.project_id,
      intent.repo_id,
      'push_and_pr',
      decision.policy_id,
      decision.policy_version,
      decision.rule_id,
      decision.digest,
      authorizationEpoch,
      expectedControlGeneration,
      JSON.stringify(decision.budget),
      attachDecision ? (intent.decision?.request_id ?? null) : null,
      attachDecision ? (intent.decision?.request_revision ?? null) : null,
      attachDecision ? (intent.decision?.resolution_id ?? null) : null,
      attachDecision ? (intent.decision?.digest ?? null) : null,
      intent.head_sha,
      intent.diff_digest,
      actionTargetDigest(intent),
      JSON.stringify(decision.required_checks),
      intent.environment,
      `permit:rebind:${intent.id}:${randomUUID()}`,
      now,
      expiresAt,
    ],
  )
  const consumed = (
    await c.query<Record<string, unknown>>(
      `UPDATE managed_execution_permit SET status='CONSUMED'
       WHERE id=$1 AND status='VALID'
       RETURNING *`,
      [permitId],
    )
  ).rows[0]
  return consumed === undefined ? null : permitRow(consumed)
}

export async function rebindCheckTargetPermitIfNeededInTx(
  c: PoolClient,
  task: Pick<ManagedTicketTask, 'id' | 'repo_id' | 'status' | 'last_error' | 'control_generation'>,
  target: ManagedCheckTargetRecord,
  now: string,
): Promise<{
  readonly target: ManagedCheckTargetRecord
  readonly rebound: boolean
}> {
  if (await checkAuthorizationAvailable(c, target, task.control_generation, now)) {
    return { target, rebound: false }
  }
  const oldPermit = await getExecutionPermit(target.permit_id, c)
  const intent = await getActionIntent(target.action_intent_id, c)
  if (
    oldPermit === null ||
    intent === null ||
    Number(task.control_generation) < oldPermit.task_control_generation ||
    intent.head_sha !== target.head_sha ||
    intent.diff_digest !== target.diff_digest
  ) {
    return { target, rebound: false }
  }
  await c.query('SAVEPOINT keel_rebind_check_permit')
  try {
    const newPermit = await reissueConsumedCheckPermitForCurrentGenerationInTx(c, {
      task,
      intent,
      expectedControlGeneration: Number(task.control_generation),
      now,
    })
    if (newPermit === null) {
      await c.query('RELEASE SAVEPOINT keel_rebind_check_permit')
      return { target, rebound: false }
    }
    await c.query(
      `UPDATE managed_check_target
       SET permit_id=$2,
           authorization_id=$3,
           authorization_version=$4,
           required_checks=$5::jsonb,
           updated_at=$6
       WHERE id=$1`,
      [
        target.id,
        newPermit.id,
        newPermit.authorization.id,
        newPermit.authorization.version,
        JSON.stringify(newPermit.required_checks),
        now,
      ],
    )
    await c.query('RELEASE SAVEPOINT keel_rebind_check_permit')
    const reloaded = await lockCheckTargetForRecovery(c, target.id)
    return { target: reloaded ?? target, rebound: true }
  } catch {
    await c.query('ROLLBACK TO SAVEPOINT keel_rebind_check_permit')
    await c.query('RELEASE SAVEPOINT keel_rebind_check_permit')
    return { target, rebound: false }
  }
}

export async function markActionExecuting(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  now: string,
  dispatchMode: ActionDispatchMode,
): Promise<Result<ManagedActionOutboxRecord>> {
  const action =
    dispatchMode === 'legacy_direct' || dispatchMode === 'native_merge_queue'
      ? 'merge_pr'
      : 'push_and_pr'
  if (claim.intent.action !== action || permit.action_intent_id !== claim.intent.id) {
    return err(makeError('PROTOCOL_ERROR', '执行通道、意图与许可不匹配'))
  }
  if (dispatchMode === 'legacy_direct' && !canStartLegacyDirectMerge(claim, permit)) {
    return err(makeError('PROTOCOL_ERROR', '同步直合必须保留已知尝试模式并取得新的执行许可'))
  }
  if (dispatchMode === 'native_merge_queue' && !canStartNativeMergeQueueAttempt(claim, permit)) {
    return err(makeError('PROTOCOL_ERROR', '原生合并队列必须绑定当前尝试并取得新的执行许可'))
  }
  const priorPreflightFailures =
    dispatchMode === 'legacy_direct'
      ? readPriorDirectMergePreflightFailures(claim.outbox.result)
      : 0
  const attempt =
    dispatchMode === 'legacy_direct'
      ? JSON.stringify(
          priorPreflightFailures > 0
            ? legacyDirectAttempt(permit, { preflight_failures: priorPreflightFailures })
            : legacyDirectAttempt(permit),
        )
      : dispatchMode === 'native_merge_queue'
        ? JSON.stringify(nativeMergeQueueAttempt(permit))
        : null
  return asRole('keel_control', async (c) => {
    const available = await c.query<{ available: boolean }>(
      `SELECT managed_execution_permit_available($1,$2::timestamptz) AS available`,
      [permit.id, now],
    )
    if (available.rows[0]?.available !== true)
      return err(makeError('CONFLICT', '执行许可在开始动作前已失效'))
    const nowMs = Date.parse(now)
    const permitExpiresMs = Date.parse(permit.expires_at)
    const executionLeaseMs =
      Number.isFinite(nowMs) && Number.isFinite(permitExpiresMs) && permitExpiresMs > nowMs
        ? Math.max(300_000, permitExpiresMs - nowMs)
        : 300_000
    const leaseUntil = new Date(nowMs + executionLeaseMs).toISOString()
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='EXECUTING',permit_id=$2,fence=$3,
         lease_until=$4,updated_at=$1,
         result = CASE WHEN $7::jsonb IS NULL THEN result ELSE COALESCE(result, '{}'::jsonb) || $7::jsonb END
       WHERE id=$5 AND status='LEASED' AND lease_token=$6 AND fence <= $3
       RETURNING *`,
      [
        now,
        permit.id,
        permit.fencing_token,
        leaseUntil,
        claim.outbox.id,
        claim.outbox.lease_token,
        attempt,
      ],
    )
    if (updated.rows[0] === undefined)
      return err(makeError('CONFLICT', 'action outbox lease 已过期或被其他 gateway 替代'))
    return ok(outboxRow(updated.rows[0]))
  })
}

/**
 * 同步直合真正调用远端 `mergePullRequest` 紧前持久化 `dispatch_phase='dispatch_started'` 边界标记。
 * 标记落盘前仍会复核 `managed_execution_permit_available()`；若许可失效、策略撤销或 lease 已变更则阻断派发。
 */
export async function recordDirectMergeDispatchStarted(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const attemptPatch = JSON.stringify(legacyDirectDispatchStartedAttempt(permit, now))
  return asRole('keel_control', async (c) => {
    const available = await c.query<{ available: boolean }>(
      `SELECT managed_execution_permit_available($1,$2::timestamptz) AS available`,
      [permit.id, now],
    )
    if (available.rows[0]?.available !== true) {
      return err(makeError('CONFLICT', '执行许可在派发合并请求前已失效'))
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET result = COALESCE(result, '{}'::jsonb) || $2::jsonb,
           updated_at = $1
       WHERE id=$3 AND status='EXECUTING' AND permit_id=$4 AND fence=$5
       RETURNING *`,
      [now, attemptPatch, claim.outbox.id, permit.id, permit.fencing_token],
    )
    if (updated.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝记录合并派发边界'))
    }
    return ok(outboxRow(updated.rows[0]))
  })
}

/**
 * 同步直合写前只读检查（`getPullRequest`）遭遇暂态错误且可证未发出合并请求时：
 * - 若任务已受控或授权已失效：原子收口为 `FAILED`、撤销许可、释放槽位并暂停任务（绝不误记 UNCERTAIN）；
 * - 若授权仍有效：在同一事务内经 `EXECUTING -> FAILED -> PENDING`（遵守 DB 状态触发器）写入
 *   `dispatch_phase='not_dispatched'` 与 `remoteEffectUnknown=false`，撤销旧未用许可并按退避时间重排，
 *   保持任务在 `MERGING` 且不重跑无关作者阶段，下次到期认领强制重跑完整门禁与更高 fence 许可。
 */
export async function deferPreflightUnsentDirectMerge(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  errorDetail: string,
  now: string,
  options: {
    readonly operationalFact?: ExternalOperationalFact
    readonly nextAttemptAt?: string
  } = {},
): Promise<Result<ManagedActionOutboxRecord>> {
  const preflightFailures = readPriorDirectMergePreflightFailures(claim.outbox.result) + 1
  const attemptPatch = legacyDirectPreflightNotDispatchedAttempt(permit, {
    failed_at: now,
    preflight_failures: preflightFailures,
  })
  const operationalFact: ExternalOperationalFact = {
    ...(options.operationalFact ?? {
      provider: 'github',
      category: 'transient_unavailable',
    }),
    remoteEffectUnknown: false,
  }
  const resultPatch = JSON.stringify({
    ...attemptPatch,
    operational_fact: operationalFact,
  })
  const nowMs = Date.parse(now)
  const defaultBackoffMs = Math.min(300_000, 15_000 * 2 ** Math.min(4, preflightFailures - 1))
  const hintMs =
    options.nextAttemptAt !== undefined && Number.isFinite(Date.parse(options.nextAttemptAt))
      ? Date.parse(options.nextAttemptAt)
      : Number.NEGATIVE_INFINITY
  const nextAttemptMs = Math.max(Number.isFinite(nowMs) ? nowMs + defaultBackoffMs : 0, hintMs)
  const nextAttemptAt = new Date(nextAttemptMs).toISOString()

  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const taskRow = (
      await c.query<{
        status: ManagedTicketStatus
        last_error: string | null
        control_generation: string | number
      }>(
        'SELECT status,last_error,control_generation FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    const boundary =
      taskRow === undefined
        ? { controlled: true, permitStatus: null, policyRevoked: false }
        : await isTaskControlledOrRevokedOnReconcileInTx(
            c,
            claim.intent.task_id,
            taskRow.status,
            taskRow.last_error,
            permit.id,
          )
    const liveAuthority =
      !boundary.controlled && taskRow !== undefined
        ? await hasLiveAuthorityForReconcileInTx(c, claim, now)
        : false

    const failedStep = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='FAILED',
           last_error=$2,
           lease_token=NULL,
           lease_until=NULL,
           result=COALESCE(result, '{}'::jsonb) || $6::jsonb,
           updated_at=$1
       WHERE id=$3 AND status='EXECUTING' AND permit_id=$4 AND fence=$5
       RETURNING *`,
      [now, errorDetail, claim.outbox.id, permit.id, permit.fencing_token, resultPatch],
    )
    if (failedStep.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝退避未派发的合并检查'))
    }
    await c.query(
      `UPDATE managed_execution_permit SET status='REVOKED'
       WHERE id=$1 AND status='VALID'`,
      [permit.id],
    )

    if (boundary.controlled || !liveAuthority) {
      const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
      await releaseMergeQueueSlotInTx(c, {
        repoId: claim.intent.repo_id,
        baseBranch: claim.intent.base_branch,
        holderTaskId: claim.intent.task_id,
        ...(slotBinding.leaseToken !== null
          ? { leaseToken: slotBinding.leaseToken }
          : { holderIntentId: claim.intent.id }),
      })
      await pauseActionTaskIfInGatewayInTx(
        c,
        claim.intent.task_id,
        `ACTION_FAILED: ${errorDetail}`,
        now,
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedActionFAILED', {
        outboxId: claim.outbox.id,
        permitId: permit.id,
        error: errorDetail,
        notDispatched: true,
        operationalFact,
      })
      return ok(outboxRow(failedStep.rows[0]))
    }

    const requeued = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='PENDING',
           lease_token=NULL,
           lease_until=NULL,
           next_attempt_at=$2::timestamptz,
           last_error=$3,
           updated_at=$1
       WHERE id=$4 AND status='FAILED' AND permit_id=$5 AND fence=$6
       RETURNING *`,
      [now, nextAttemptAt, errorDetail, claim.outbox.id, permit.id, permit.fencing_token],
    )
    if (requeued.rows[0] === undefined) {
      return err(makeError('CONFLICT', '写前暂态重排 FAILED -> PENDING 失败'))
    }

    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    const slotBaseMs = Math.max(Number.isFinite(nowMs) ? nowMs : 0, nextAttemptMs)
    const slotLeaseUntil = new Date(
      slotBaseMs + MANAGED_MERGE_QUEUE_LEASE_SECONDS * 1000,
    ).toISOString()
    await c.query(
      `UPDATE managed_merge_queue_slot
       SET lease_until=$4::timestamptz, updated_at=$5::timestamptz
       WHERE repo_id=$1 AND base_branch=$2 AND holder_task_id=$3
         AND ($6::uuid IS NULL OR lease_token=$6::uuid)`,
      [
        claim.intent.repo_id,
        claim.intent.base_branch,
        claim.intent.task_id,
        slotLeaseUntil,
        now,
        slotBinding.leaseToken,
      ],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedMergePreflightDeferred', {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      fence: permit.fencing_token,
      preflightFailures,
      nextAttemptAt,
      notDispatched: true,
      error: errorDetail,
      operationalFact,
    })
    return ok(outboxRow(requeued.rows[0]))
  })
}

export async function blockAction(
  claim: ManagedActionOutboxClaim,
  reason: string,
  now: string,
  attribution?: GatewayBlockAttribution,
): Promise<Result<ManagedActionOutboxRecord>> {
  const effectiveAttribution: GatewayBlockAttribution =
    attribution ??
    (reason.includes('PullRequestMergeGateway') || reason.includes('worktree 不干净')
      ? 'technical_precondition'
      : 'authority_or_budget')
  const resultPatch = JSON.stringify({ block_attribution: effectiveAttribution })
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='BLOCKED',last_error=$2,lease_token=NULL,
         lease_until=NULL,updated_at=$1
       WHERE id=$3 AND status='LEASED' AND lease_token=$4
       RETURNING *`,
      [now, reason, claim.outbox.id, claim.outbox.lease_token],
    )
    if (updated.rows[0] === undefined)
      return err(makeError('CONFLICT', 'action outbox lease 已过期或被其他 gateway 替代'))
    const withAttribution = (
      await c.query<Record<string, unknown>>(
        `UPDATE managed_action_outbox
         SET result=COALESCE(result,'{}'::jsonb) || $2::jsonb
         WHERE id=$1
         RETURNING *`,
        [claim.outbox.id, resultPatch],
      )
    ).rows[0]
    if (claim.intent.action === 'merge_pr') {
      const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
      await releaseMergeQueueSlotInTx(c, {
        repoId: claim.intent.repo_id,
        baseBranch: claim.intent.base_branch,
        holderTaskId: claim.intent.task_id,
        ...(slotBinding.leaseToken !== null
          ? { leaseToken: slotBinding.leaseToken }
          : { holderIntentId: claim.intent.id }),
      })
    }
    await pauseActionTaskIfInGatewayInTx(c, claim.intent.task_id, `ACTION_BLOCKED: ${reason}`, now)
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
       WHERE id=$1 AND status='PAUSED' AND last_error=$3`,
      [
        claim.intent.task_id,
        JSON.stringify({
          gateway_pause: {
            kind: 'blocked',
            attribution: effectiveAttribution,
            reason: reason.slice(0, 500),
            outbox_id: claim.outbox.id,
            intent_id: claim.intent.id,
            action: claim.intent.action,
            head_sha: claim.intent.head_sha,
            recorded_at: now,
          },
        }),
        `ACTION_BLOCKED: ${reason}`,
      ],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionBlocked', {
      outboxId: claim.outbox.id,
      reason,
      attribution: effectiveAttribution,
    })
    return ok(outboxRow(withAttribution ?? updated.rows[0]))
  })
}

export async function settleActionSuccess(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  pullRequest: { readonly number: number; readonly url: string; readonly created: boolean },
  now: string,
  deadlineAt = new Date(Date.parse(now) + resolveCheckTimeoutMs(null)).toISOString(),
): Promise<Result<ManagedActionOutboxRecord>> {
  return asRole('keel_control', async (c) => {
    const result = {
      pull_request: {
        number: pullRequest.number,
        url: pullRequest.url,
        created: pullRequest.created,
      },
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='SUCCEEDED',remote_kind='pull_request',
         remote_id=$2,remote_url=$3,result=$4::jsonb,lease_token=NULL,lease_until=NULL,
         last_error=NULL,updated_at=$1
       WHERE id=$5 AND status='EXECUTING' AND permit_id=$6 AND fence=$7
       RETURNING *`,
      [
        now,
        String(pullRequest.number),
        pullRequest.url,
        JSON.stringify(result),
        claim.outbox.id,
        permit.id,
        permit.fencing_token,
      ],
    )
    if (updated.rows[0] === undefined)
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝写入成功结果'))
    await insertCheckTarget(c, permit, claim.intent, pullRequest, deadlineAt, now)
    await c.query(
      `UPDATE managed_execution_permit SET status='CONSUMED' WHERE id=$1 AND status='VALID'`,
      [permit.id],
    )
    const task = (
      await c.query<{ status: ManagedTicketStatus; completion_target: string }>(
        'SELECT status,completion_target FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    if (task.status === 'WAITING_GATEWAY') {
      assertManagedTicketStatusTransition(task.status, 'PR_OPENED', 'PushAndPrSucceeded')
      await c.query(
        `UPDATE managed_ticket_task SET status='PR_OPENED',
           handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,last_error=NULL,updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            pull_request: result.pull_request,
            completion_target: task.completion_target,
          }),
          claim.intent.task_id,
        ],
      )
    } else if (task.status === 'PAUSED' || task.status === 'CANCELLED') {
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            pull_request: result.pull_request,
            completion_target: task.completion_target,
            external_action_completed: true,
            external_action_completed_at: now,
          }),
          claim.intent.task_id,
        ],
      )
      await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
        outboxId: claim.outbox.id,
        permitId: permit.id,
        pullRequest: result.pull_request,
        taskStatus: task.status,
        boundary: 'remote action completed after human control; task remains controlled',
      })
    } else {
      return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不能写入成功结算`))
    }
    await c.query(
      `UPDATE managed_pr_review_revision
       SET outcome='pushed', pushed_sha=$3, updated_at=$4
       WHERE task_id=$1 AND pr_number=$2 AND outcome='revising'`,
      [claim.intent.task_id, pullRequest.number, claim.intent.head_sha, now],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceeded', {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      pullRequest: result.pull_request,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function settleActionFailure(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  status: 'FAILED' | 'UNCERTAIN',
  error: string,
  now: string,
  options: {
    readonly pauseTask?: boolean
    readonly operationalFact?: ExternalOperationalFact
    readonly nextAttemptAt?: string
  } = {},
): Promise<Result<ManagedActionOutboxRecord>> {
  const factPatch =
    options.operationalFact === undefined
      ? null
      : JSON.stringify({ operational_fact: options.operationalFact })
  const nextAttemptAt =
    status === 'UNCERTAIN' &&
    options.nextAttemptAt !== undefined &&
    Number.isFinite(Date.parse(options.nextAttemptAt))
      ? options.nextAttemptAt
      : null
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status=$2,last_error=$3,lease_token=NULL,
         lease_until=NULL,
         next_attempt_at=CASE WHEN $7::timestamptz IS NULL THEN next_attempt_at ELSE $7::timestamptz END,
         result=CASE WHEN $8::jsonb IS NULL THEN result ELSE COALESCE(result, '{}'::jsonb) || $8::jsonb END,
         updated_at=$1
       WHERE id=$4 AND status='EXECUTING' AND permit_id=$5 AND fence=$6
       RETURNING *`,
      [
        now,
        status,
        error,
        claim.outbox.id,
        permit.id,
        permit.fencing_token,
        nextAttemptAt,
        factPatch,
      ],
    )
    if (updated.rows[0] === undefined)
      return err(makeError('CONFLICT', 'action outbox fence 不匹配，拒绝写入失败结果'))
    if (status === 'FAILED') {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED'
         WHERE id=$1 AND status='VALID'`,
        [permit.id],
      )
      if (claim.intent.action === 'merge_pr') {
        const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
        await releaseMergeQueueSlotInTx(c, {
          repoId: claim.intent.repo_id,
          baseBranch: claim.intent.base_branch,
          holderTaskId: claim.intent.task_id,
          ...(slotBinding.leaseToken !== null
            ? { leaseToken: slotBinding.leaseToken }
            : { holderIntentId: claim.intent.id }),
        })
      }
    }
    if (options.pauseTask !== false) {
      await pauseActionTaskIfInGatewayInTx(
        c,
        claim.intent.task_id,
        `ACTION_${status}: ${error}`,
        now,
      )
    }
    await ticketEvent(c, claim.intent.task_id, `ManagedAction${status}`, {
      outboxId: claim.outbox.id,
      permitId: permit.id,
      error,
      ...(options.operationalFact === undefined
        ? {}
        : { operationalFact: options.operationalFact }),
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function listUncertainActions(
  now: string,
  limit = 20,
): Promise<readonly ManagedActionOutboxClaim[]> {
  return asRole('keel_control', async (c) => {
    const rows = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_action_outbox
       WHERE status='UNCERTAIN' AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
       ORDER BY CASE WHEN next_attempt_at > updated_at THEN next_attempt_at ELSE updated_at END,
         updated_at,id LIMIT $2`,
      [now, limit],
    )
    const out: ManagedActionOutboxClaim[] = []
    for (const row of rows.rows) {
      const intent = await getActionIntent(String(row.action_intent_id), c)
      if (intent === null) continue
      out.push({ outbox: outboxRow(row), intent })
    }
    return out
  })
}

/** 只移动同一未知动作的观察就绪时间，不修改执行代次、许可、原始故障与进展时间。 */
export async function deferUncertainObservation(
  claim: ManagedActionOutboxClaim,
  nextAt: string,
): Promise<void> {
  await asRole('keel_control', (c) =>
    c.query(
      `UPDATE managed_action_outbox SET next_attempt_at=$1
       WHERE id=$2 AND status='UNCERTAIN' AND fence=$3 AND attempts=$4
         AND (next_attempt_at IS NULL OR next_attempt_at < $1)`,
      [nextAt, claim.outbox.id, claim.outbox.fence, claim.outbox.attempts],
    ),
  )
}

/** 只读对账记录远端分支已推提交或原生队列在队观察；保持 UNCERTAIN 尝试代次与许可边界不变。 */
export async function recordUncertainObservationPatch(
  claim: ManagedActionOutboxClaim,
  patch: Readonly<Record<string, unknown>>,
): Promise<ManagedActionOutboxClaim> {
  const attempt = matchUncertainAttempt(claim, 2)
  const updated = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<Record<string, unknown>>(
        `UPDATE managed_action_outbox
         SET result=COALESCE(result, '{}'::jsonb) || $1::jsonb
         WHERE ${attempt.predicate}
         RETURNING *`,
        [JSON.stringify(patch), ...attempt.values],
      )
    ).rows[0]
    return row === undefined ? null : outboxRow(row)
  })
  return updated === null ? claim : { ...claim, outbox: updated }
}

export async function hasLiveAuthorityForReconcileInTx(
  c: PoolClient,
  claim: ManagedActionOutboxClaim,
  now: string,
): Promise<boolean> {
  const repo = await getRepoBinding(claim.intent.repo_id, c)
  if (
    repo === null ||
    repo.remote_url !== claim.intent.remote_url ||
    repo.default_branch !== claim.intent.base_branch
  ) {
    return false
  }
  const policies = await listDelegationPoliciesInTx(c, claim.intent.project_id)
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId: claim.intent.task_id,
    now,
  })
  const availableEvidence = await readTaskAvailableEvidence(c, {
    taskId: claim.intent.task_id,
    headSha: claim.intent.head_sha,
    diffDigest: claim.intent.diff_digest,
  })
  const decision = authorizeAction(
    {
      project_id: claim.intent.project_id,
      action: claim.intent.action,
      environment: claim.intent.environment,
      reversibility: claim.intent.reversibility,
      affected_resources: claim.intent.affected_resources,
      ...(claim.intent.project_required_checks === undefined
        ? {}
        : { project_required_checks: claim.intent.project_required_checks }),
      attempts: claim.outbox.attempts,
      usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
      available_evidence: availableEvidence,
      now,
    },
    policies,
  )
  if (!decision.ok) return false
  const policyAvailable = (
    await c.query<{ available: boolean }>(
      'SELECT managed_action_policy_available($1,$2,$3,$4::timestamptz) AS available',
      [decision.policy_id, claim.intent.project_id, decision.policy_version, now],
    )
  ).rows[0]?.available
  if (policyAvailable !== true) return false
  if (
    claim.intent.decision !== undefined &&
    !(await isDecisionAuthorityValidInTx(c, {
      projectId: claim.intent.project_id,
      taskId: claim.intent.task_id,
      decision: claim.intent.decision,
      now,
    }))
  ) {
    return false
  }
  return true
}

/** 严格按 workflow -> task 顺序加锁，防止 UNCERTAIN 恢复与工作流协调器交叉锁序死锁。 */
export async function lockBoundWorkflowRowForUpdateInTx(
  c: PoolClient,
  taskId: string,
): Promise<void> {
  await c.query(
    `SELECT w.id
     FROM managed_workflow_node n
     JOIN managed_workflow w
       ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
     WHERE n.ticket_task_id=$1
     ORDER BY w.id
     LIMIT 1
     FOR UPDATE OF w`,
    [taskId],
  )
}

/** 对账恢复负向护栏：显式人工暂停/取消或关联许可/授权策略已撤销时禁止自动重排或唤醒。 */
export async function isTaskControlledOrRevokedOnReconcileInTx(
  c: PoolClient,
  taskId: string,
  taskStatus: ManagedTicketStatus,
  taskLastError: string | null,
  permitId: string | null,
): Promise<{
  readonly controlled: boolean
  readonly permitStatus: string | null
  readonly policyRevoked: boolean
}> {
  let permitStatus: string | null = null
  let policyRevoked = false
  if (permitId !== null) {
    const row = (
      await c.query<{
        status: string
        policy_revoked: boolean
      }>(
        `SELECT p.status,
                EXISTS (
                  SELECT 1 FROM managed_delegation_policy dp
                  WHERE dp.id = p.authorization_id AND dp.revoked_at IS NOT NULL
                ) AS policy_revoked
         FROM managed_execution_permit p
         WHERE p.id=$1`,
        [permitId],
      )
    ).rows[0]
    permitStatus = row?.status ?? null
    policyRevoked = row?.policy_revoked === true
  }
  const isManualPause =
    taskStatus === 'PAUSED' &&
    (isManualPauseError(taskLastError) || (await hasManualPauseEventInTx(c, taskId)))
  const controlled =
    taskStatus === 'CANCELLED' || isManualPause || permitStatus === 'REVOKED' || policyRevoked
  return { controlled, permitStatus, policyRevoked }
}

export async function markReconciledRetry(
  claim: ManagedActionOutboxClaim,
  reason: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const merge = claim.intent.action === 'merge_pr'
  if (merge && !isKnownDirectMergeAttempt(claim))
    return err(makeError('CONFLICT', '合并回查未绑定当前同步直合尝试'))
  // 同一个 outbox 可经历多个远端尝试；远端读结束后只能重新排队观察过的那一次。
  const attemptPredicate = merge
    ? ` AND action_intent_id=$4 AND attempts=$5 AND fence=$6
        AND permit_id IS NOT DISTINCT FROM $7::uuid
        AND result IS NOT DISTINCT FROM $8::jsonb`
    : ''
  const observedAttempt = merge
    ? [
        claim.intent.id,
        claim.outbox.attempts,
        claim.outbox.fence,
        claim.outbox.permit_id,
        claim.outbox.result === null ? null : JSON.stringify(claim.outbox.result),
      ]
    : []
  const changedAttempt = merge
    ? '合并回查选择的尝试已变化，保留新尝试原状态'
    : 'action outbox 已不在 UNCERTAIN 状态'
  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const taskRow = (
      await c.query<{
        status: ManagedTicketStatus
        last_error: string | null
        control_generation: string | number
      }>(
        'SELECT status,last_error,control_generation FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    if (taskRow !== undefined) {
      const boundary = await isTaskControlledOrRevokedOnReconcileInTx(
        c,
        claim.intent.task_id,
        taskRow.status,
        taskRow.last_error,
        claim.outbox.permit_id,
      )
      const activeAuthorityCoversRetry = !boundary.controlled
        ? await hasLiveAuthorityForReconcileInTx(c, claim, now)
        : false
      if (boundary.controlled || !activeAuthorityCoversRetry) {
        const stopReason = boundary.policyRevoked
          ? '授权策略已撤销，停止自动重排 UNCERTAIN 动作'
          : !activeAuthorityCoversRetry
            ? '原执行许可已过期或控制代次已变化，且当前无有效委托授权或预算，停止自动重排 UNCERTAIN 动作'
            : '任务处于人工控制或许可已撤销状态，停止自动重排 UNCERTAIN 动作'
        const halted = await c.query<Record<string, unknown>>(
          `UPDATE managed_action_outbox SET status='FAILED',last_error=$2,lease_token=NULL,
             lease_until=NULL,updated_at=$1
           WHERE id=$3 AND status='UNCERTAIN'${attemptPredicate}
           RETURNING *`,
          [now, stopReason, claim.outbox.id, ...observedAttempt],
        )
        if (halted.rows[0] === undefined) return err(makeError('CONFLICT', changedAttempt))
        if (claim.outbox.permit_id !== null) {
          await c.query(
            `UPDATE managed_execution_permit SET status='REVOKED'
             WHERE id=$1 AND status='VALID'`,
            [claim.outbox.permit_id],
          )
        }
        if (claim.intent.action === 'merge_pr') {
          const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
          await releaseMergeQueueSlotInTx(c, {
            repoId: claim.intent.repo_id,
            baseBranch: claim.intent.base_branch,
            holderTaskId: claim.intent.task_id,
            ...(slotBinding.leaseToken !== null
              ? { leaseToken: slotBinding.leaseToken }
              : { holderIntentId: claim.intent.id }),
          })
        }
        await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledFailure', {
          outboxId: claim.outbox.id,
          error: stopReason,
          controlledBoundary: true,
        })
        return ok(outboxRow(halted.rows[0]))
      }
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='PENDING',last_error=$2,lease_token=NULL,
         lease_until=NULL,next_attempt_at=$1,updated_at=$1
       WHERE id=$3 AND status='UNCERTAIN'${attemptPredicate}
       RETURNING *`,
      [now, reason, claim.outbox.id, ...observedAttempt],
    )
    if (updated.rows[0] === undefined) return err(makeError('CONFLICT', changedAttempt))
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED'
         WHERE id=$1 AND status='VALID'`,
        [claim.outbox.permit_id],
      )
    }
    const resumeStatus = claim.intent.action === 'merge_pr' ? 'MERGING' : 'WAITING_GATEWAY'
    if (taskRow?.status === 'PAUSED') {
      assertManagedTicketStatusTransition(
        taskRow.status,
        resumeStatus,
        resumeStatus === 'MERGING' ? 'ReconcileRetryMerge' : 'ReconcileRetryGateway',
      )
      await c.query(
        `UPDATE managed_ticket_task SET status=$3,last_error=NULL,updated_at=$1
         WHERE id=$2`,
        [now, claim.intent.task_id, resumeStatus],
      )
      await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'WAITING_GATEWAY', null, now)
    }
    if (claim.intent.action === 'merge_pr') {
      const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
      const leaseUntil = new Date(
        Date.parse(now) + MANAGED_MERGE_QUEUE_LEASE_SECONDS * 1000,
      ).toISOString()
      await c.query(
        `UPDATE managed_merge_queue_slot
         SET lease_until=$4::timestamptz, updated_at=$5::timestamptz
         WHERE repo_id=$1 AND base_branch=$2 AND holder_task_id=$3
           AND ($6::uuid IS NULL OR lease_token=$6::uuid)`,
        [
          claim.intent.repo_id,
          claim.intent.base_branch,
          claim.intent.task_id,
          leaseUntil,
          now,
          slotBinding.leaseToken,
        ],
      )
    }
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledRetry', {
      outboxId: claim.outbox.id,
      reason,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

const staleUncertainSettlement = Symbol('staleUncertainSettlement')

/** 仅用于终态结算 CAS 未更新任何行，且尚未触碰许可、任务或观察回执。 */
export function staleUncertainSettlementError(detail: string): KeelError {
  return Object.defineProperty(makeError('CONFLICT', detail), staleUncertainSettlement, {
    value: true,
  })
}

export function isStaleUncertainSettlement(error: KeelError): boolean {
  return staleUncertainSettlement in error
}

/** 异步观察只能结算被选中的尝试；回查时间或展示错误不构成尝试身份。 */
export function matchUncertainAttempt(claim: ManagedActionOutboxClaim, first: 2 | 3 | 5) {
  const { intent, outbox } = claim
  return {
    predicate: `id=$${first} AND status='UNCERTAIN'
      AND action_intent_id=$${first + 1} AND attempts=$${first + 2} AND fence=$${first + 3}
      AND permit_id IS NOT DISTINCT FROM $${first + 4}::uuid
      AND result IS NOT DISTINCT FROM $${first + 5}::jsonb`,
    values: [
      outbox.id,
      intent.id,
      outbox.attempts,
      outbox.fence,
      outbox.permit_id,
      outbox.result === null ? null : JSON.stringify(outbox.result),
    ],
  }
}

export async function markReconciledFailure(
  claim: ManagedActionOutboxClaim,
  error: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const attempt = matchUncertainAttempt(claim, 3)
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='FAILED',last_error=$2,lease_token=NULL,
         lease_until=NULL,updated_at=$1
       WHERE ${attempt.predicate}
       RETURNING *`,
      [now, error, ...attempt.values],
    )
    if (updated.rows[0] === undefined)
      return err(staleUncertainSettlementError('失败回查选择的尝试已变化，需重新观察当前尝试'))
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED'
         WHERE id=$1 AND status='VALID'`,
        [claim.outbox.permit_id],
      )
    }
    if (claim.intent.action === 'merge_pr') {
      const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
      await releaseMergeQueueSlotInTx(c, {
        repoId: claim.intent.repo_id,
        baseBranch: claim.intent.base_branch,
        holderTaskId: claim.intent.task_id,
        ...(slotBinding.leaseToken !== null
          ? { leaseToken: slotBinding.leaseToken }
          : { holderIntentId: claim.intent.id }),
      })
    }
    await c.query(
      `UPDATE managed_ticket_task SET status='PAUSED',last_error=$2,updated_at=$1
       WHERE id=$3 AND status='PAUSED'`,
      [now, `ACTION_UNCERTAIN: ${error}`, claim.intent.task_id],
    )
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledFailure', {
      outboxId: claim.outbox.id,
      error,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function markReconciledSuccess(
  claim: ManagedActionOutboxClaim,
  pullRequest: { readonly number: number; readonly url: string; readonly created: boolean },
  now: string,
  deadlineAt = new Date(Date.parse(now) + resolveCheckTimeoutMs(null)).toISOString(),
): Promise<Result<ManagedActionOutboxRecord>> {
  const attempt = matchUncertainAttempt(claim, 5)
  return asRole('keel_control', async (c) => {
    await lockBoundWorkflowRowForUpdateInTx(c, claim.intent.task_id)
    const result = {
      pull_request: {
        number: pullRequest.number,
        url: pullRequest.url,
        created: pullRequest.created,
      },
      reconciled: true,
    }
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='SUCCEEDED',remote_kind='pull_request',
         remote_id=$2,remote_url=$3,result=$4::jsonb,lease_token=NULL,lease_until=NULL,
         last_error=NULL,updated_at=$1
       WHERE ${attempt.predicate}
       RETURNING *`,
      [now, String(pullRequest.number), pullRequest.url, JSON.stringify(result), ...attempt.values],
    )
    if (updated.rows[0] === undefined)
      return err(staleUncertainSettlementError('PR 回查选择的尝试已变化，需重新观察当前尝试'))
    if (claim.outbox.permit_id === null)
      throw makeError('CONFLICT', 'UNCERTAIN action 缺少 ExecutionPermit')
    const permit = await getExecutionPermit(claim.outbox.permit_id, c)
    if (permit === null) throw makeError('NOT_FOUND', '找不到 ExecutionPermit')
    const task = (
      await c.query<{
        status: ManagedTicketStatus
        completion_target: string
        last_error: string | null
      }>(
        'SELECT status,completion_target,last_error FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    const taskAlreadyTerminal = task !== undefined && isManagedTicketTerminal(task.status)
    if (!taskAlreadyTerminal) {
      await insertCheckTarget(c, permit, claim.intent, pullRequest, deadlineAt, now)
    }
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='CONSUMED'
         WHERE id=$1 AND status IN ('VALID','EXPIRED')`,
        [claim.outbox.permit_id],
      )
    }
    const completionTarget = task?.completion_target ?? 'pr_ready'
    if (task !== undefined) {
      if (taskAlreadyTerminal) {
        // 任务已处于终态（DONE / FAILED / CANCELLED），不再写入新 check_target 或 UPDATE 终态行（#721-32）。
        await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
          outboxId: claim.outbox.id,
          permitId: claim.outbox.permit_id,
          pullRequest: result.pull_request,
          taskStatus: task.status,
          boundary:
            'remote push_and_pr reconciled after task reached terminal status; task row preserved',
        })
      } else {
        const boundary = await isTaskControlledOrRevokedOnReconcileInTx(
          c,
          claim.intent.task_id,
          task.status,
          task.last_error,
          claim.outbox.permit_id,
        )
        if (boundary.controlled) {
          await c.query(
            `UPDATE managed_ticket_task
             SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,updated_at=$1
             WHERE id=$3`,
            [
              now,
              JSON.stringify({
                pull_request: result.pull_request,
                completion_target: completionTarget,
                external_action_completed: true,
                external_action_completed_at: now,
                reconciled: true,
              }),
              claim.intent.task_id,
            ],
          )
          await ticketEvent(c, claim.intent.task_id, 'ManagedActionSucceededWhileControlled', {
            outboxId: claim.outbox.id,
            permitId: claim.outbox.permit_id,
            pullRequest: result.pull_request,
            taskStatus: task.status,
            boundary: 'remote action completed while controlled or policy revoked; task preserved',
          })
        } else if (task.status === 'WAITING_GATEWAY' || task.status === 'PAUSED') {
          assertManagedTicketStatusTransition(
            task.status,
            'PR_OPENED',
            task.status === 'PAUSED' ? 'ReconcilePrOpened' : 'PushAndPrSucceeded',
          )
          await c.query(
            `UPDATE managed_ticket_task SET status='PR_OPENED',
               handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,last_error=NULL,updated_at=$1
             WHERE id=$3`,
            [
              now,
              JSON.stringify({
                pull_request: result.pull_request,
                completion_target: completionTarget,
                reconciled: true,
              }),
              claim.intent.task_id,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, claim.intent.task_id, 'WAITING_GATEWAY', null, now)
        }
      }
    }
    await ticketEvent(c, claim.intent.task_id, 'ManagedActionReconciledSuccess', {
      outboxId: claim.outbox.id,
      pullRequest: result.pull_request,
    })
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function retryAction(
  outboxId: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  return asRole('keel_control', async (c) => {
    const preflight = (
      await c.query<{ task_id: string }>(
        `SELECT i.task_id
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE o.id = $1`,
        [outboxId],
      )
    ).rows[0]
    if (preflight !== undefined) {
      const workflowLock = await lockWorkflowForTaskResumeInTx(c, preflight.task_id)
      if (!workflowLock.ok) return workflowLock
    }
    const row = await c.query<Record<string, unknown>>(
      'SELECT * FROM managed_action_outbox WHERE id=$1 FOR UPDATE',
      [outboxId],
    )
    const outbox = row.rows[0]
    if (outbox === undefined) return err(makeError('NOT_FOUND', '找不到 action outbox'))
    if (outbox.status !== 'BLOCKED' && outbox.status !== 'FAILED')
      return err(makeError('CONFLICT', `action outbox 当前是 ${String(outbox.status)}，不能重试`))
    const intent = await getActionIntent(String(outbox.action_intent_id), c)
    if (intent === null) return err(makeError('NOT_FOUND', '找不到 action intent'))
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox SET status='PENDING',last_error=NULL,lease_token=NULL,
         lease_until=NULL,permit_id=NULL,next_attempt_at=$1,updated_at=$1
       WHERE id=$2 RETURNING *`,
      [now, outboxId],
    )
    if (outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED'
         WHERE id=$1 AND status='VALID'`,
        [outbox.permit_id],
      )
    }
    const resumeStatus = intent.action === 'merge_pr' ? 'MERGING' : 'WAITING_GATEWAY'
    await c.query(
      `UPDATE managed_decision_request
       SET status='SUPERSEDED'
       WHERE managed_ticket_task_id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
      [intent.task_id],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET status=$3,
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           last_error=NULL,
           updated_at=$1
       WHERE id=$2`,
      [now, intent.task_id, resumeStatus],
    )
    await ticketEvent(c, intent.task_id, 'ManagedActionRetryRequested', { outboxId })
    await syncWorkflowOnTaskResumeInTx(c, intent.task_id, now)
    return ok(outboxRow(updated.rows[0] as Record<string, unknown>))
  })
}

export async function requeueMergeTaskOnLostSlot(
  claim: ManagedActionOutboxClaim,
  reason: string,
  now: string,
): Promise<Result<ManagedActionOutboxRecord>> {
  const formattedReason = reason.startsWith('MERGE_SLOT_LOST:')
    ? reason
    : `MERGE_SLOT_LOST: ${reason}`
  return asRole('keel_control', async (c) => {
    const updated = await c.query<Record<string, unknown>>(
      `UPDATE managed_action_outbox
       SET status='BLOCKED', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$1
       WHERE id=$3 AND status='LEASED' AND lease_token=$4
       RETURNING *`,
      [now, formattedReason, claim.outbox.id, claim.outbox.lease_token],
    )
    if (updated.rows[0] === undefined) {
      return err(makeError('CONFLICT', 'action outbox lease 已变化，拒绝回队过期的 merge_pr 意图'))
    }
    const task = (
      await c.query<{ status: ManagedTicketStatus }>(
        'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [claim.intent.task_id],
      )
    ).rows[0]
    if (task !== undefined && task.status === 'MERGING') {
      assertManagedTicketStatusTransition(task.status, 'PR_READY', 'RequeueLostMergeSlot')
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             handoff=(COALESCE(handoff,'{}'::jsonb) - 'merge_intent') || $2::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             updated_at=$1
         WHERE id=$3`,
        [
          now,
          JSON.stringify({
            merge_slot_requeue: {
              outbox_id: claim.outbox.id,
              intent_id: claim.intent.id,
              reason,
              requeued_at: now,
            },
          }),
          claim.intent.task_id,
        ],
      )
      const workflowNode = (
        await c.query<{ id: string; workflow_id: string }>(
          `SELECT n.id, n.workflow_id
           FROM managed_workflow_node n
           JOIN managed_workflow w
             ON w.id=n.workflow_id AND w.current_graph_version=n.graph_version
           WHERE n.ticket_task_id=$1
           LIMIT 1`,
          [claim.intent.task_id],
        )
      ).rows[0]
      if (workflowNode !== undefined) {
        await c.query(
          `UPDATE managed_workflow_node
           SET status='PR_READY', last_error=NULL, updated_at=$2
           WHERE id=$1 AND status='WAITING_GATEWAY'`,
          [workflowNode.id, now],
        )
        await syncManagedWorkflowStatusInTx(
          c,
          workflowNode.workflow_id,
          'WAITING_GATEWAY',
          'AggregateWaitingGateway',
          {
            expectedFromStatuses: [
              'READY',
              'RUNNING',
              'WAITING_HUMAN',
              'WAITING_GATEWAY',
              'PAUSED',
            ],
            allowSameNonTerminal: true,
            lastError: null,
            clearLease: true,
            updatedAt: now,
          },
        )
      }
      await ticketEvent(c, claim.intent.task_id, 'ManagedMergeSlotLostRequeued', {
        outboxId: claim.outbox.id,
        intentId: claim.intent.id,
        reason,
      })
    }
    return ok(outboxRow(updated.rows[0]))
  })
}

export async function listActions(taskId?: string): Promise<
  readonly (ManagedActionOutboxRecord & {
    readonly action: string
    readonly head_branch: string
    readonly head_sha: string
    readonly pr_title: string
  })[]
> {
  return asRole('keel_control', async (c) => {
    const rows = await c.query<Record<string, unknown>>(
      `SELECT o.*,i.action,i.head_branch,i.head_sha,i.pr_title
       FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id
       WHERE ($1::uuid IS NULL OR i.task_id=$1)
       ORDER BY o.created_at DESC`,
      [taskId ?? null],
    )
    return rows.rows.map((row) => ({
      ...outboxRow(row),
      action: String(row.action),
      head_branch: String(row.head_branch),
      head_sha: String(row.head_sha),
      pr_title: String(row.pr_title),
    }))
  })
}
