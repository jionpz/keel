import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedQuestion, ManagedTask, ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  ProjectDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  enqueueManagedTicketWriteback,
  type ManagedPrGovernanceWritebackContext,
} from '../issue-writeback.js'
import { blockPendingActionsInTx } from './action-control.js'
import {
  readTaskAvailableEvidence,
  readTaskBudgetUsage,
  readTaskObservedFacts,
} from './budget-evidence.js'
import {
  acceptDecision,
  type DecisionAcceptanceControl,
  type DecisionBudgetUsage,
  recheckDecisionAuthority,
  type VerifiedObservedFact,
} from './decision-acceptor.js'
import {
  decisionRequestDigest,
  validateDecisionRequest,
  validateDecisionResolution,
  validateDelegationPolicy,
  validateProjectDecision,
  validateTianwenProposal,
} from './decision-protocol.js'
import { applyApprovedScopeExpansionInTx } from './ticket-scope.js'
import { ticketEvent } from './ticket-store.js'

const TIANWEN_ACTOR_ID = 'tianwen-service'
export const CHECK_REOBSERVATION_CATEGORY = 'check_reobservation'

/** 停止类选项必须显式识别；无法识别时按“不继续”处理，避免 must-stop 被默认放行。 */
export function isStopDecisionOption(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  return (
    normalized.startsWith('停止并等待人工处理') ||
    normalized.startsWith('停止') ||
    normalized.startsWith('取消') ||
    normalized.startsWith('放弃') ||
    normalized.startsWith('stop') ||
    normalized.startsWith('cancel') ||
    normalized.startsWith('reject')
  )
}

function isContinueDecisionOption(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  if (/^(不|拒绝|deny|refuse|decline|no\b)/.test(normalized)) return false
  return (
    normalized.includes('批准') ||
    normalized.includes('允许') ||
    normalized.includes('继续') ||
    normalized.includes('approve') ||
    normalized.includes('allow') ||
    normalized.includes('proceed')
  )
}

/** must-stop 只有明确的批准选项才能继续；普通问题则只要不是停止选项即可。 */
export function decisionContinues(text: string, mustStop: boolean): boolean {
  if (isStopDecisionOption(text)) return false
  return mustStop ? isContinueDecisionOption(text) : true
}

const REQUEST_JSON = `jsonb_strip_nulls(to_jsonb(r)) AS body
  FROM (
    SELECT id, revision, '1.0'::text AS schema_version, idempotency_key,
      project_id, repo_id, managed_task_id, managed_question_id, task_id,
      managed_ticket_task_id,
      node_id, attempt_id, decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at
    FROM managed_decision_request
  ) r`

const DECISION_JSON = `jsonb_strip_nulls(to_jsonb(d)) AS body
  FROM (
    SELECT id, '1.0'::text AS schema_version, project_id, decision_key, version,
      statement, selected_option_id, options, scope, source_type, source_ref,
      created_by, valid_from, valid_until, supersedes_id, superseded_by,
      revoked_at, revoked_by, revocation_reason, created_at
    FROM managed_project_decision
  ) d`

const POLICY_JSON = `jsonb_strip_nulls(to_jsonb(p)) AS body, p.policy_id AS policy_key,
  p.version AS policy_version
  FROM (
    SELECT id, '1.0'::text AS schema_version, policy_id, version, project_id,
      approved_by_owner, approved_at, valid_from, valid_until, rules,
      supersedes_id, superseded_by, revoked_at, revoked_by,
      revocation_reason, created_at
    FROM managed_delegation_policy
  ) p`

export interface ManagedDecisionRequestInput {
  readonly decision_key: string
  readonly kind: DecisionRequest['kind']
  readonly action_category: string
  readonly impact: {
    readonly environment: DecisionRequest['impact']['environment']
    readonly reversibility: DecisionRequest['impact']['reversibility']
    readonly affected_resources: readonly string[]
  }
  readonly suggested_option_id?: string
  readonly constraints?: readonly string[]
  readonly missing_information?: readonly string[]
  readonly workflow_digest?: string
  readonly observed_memory_epoch?: number
  readonly attempt_id?: string
  readonly expires_at?: string
}

interface ManagedQuestionRow {
  readonly task_id: string
  readonly repo_id: string
  readonly question: string
  readonly options: unknown
  readonly question_status: string
  readonly task_status: string
  readonly pending_question_id: string | null
}

function timestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function pgCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function keelError(error: unknown): KeelError | null {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return null
  return typeof error.kind === 'string' ? (error as KeelError) : null
}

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

async function decisionsForProject(c: PoolClient, projectId: string): Promise<ProjectDecision[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT ${DECISION_JSON} WHERE d.project_id=$1 ORDER BY d.decision_key, d.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as ProjectDecision)
}

async function lockDecisionScope(c: PoolClient, projectId: string): Promise<void> {
  await c.query('SELECT managed_lock_decision_scope($1)', [projectId])
}

export async function listProjectDecisions(projectId: string): Promise<ProjectDecision[]> {
  return asRole('keel_control', (c) => decisionsForProject(c, projectId))
}

export async function listDelegationPoliciesInTx(
  c: PoolClient,
  projectId: string,
): Promise<DelegationPolicyVersion[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT ${POLICY_JSON} WHERE p.project_id=$1 ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

export async function listDelegationPolicies(
  projectId: string,
): Promise<DelegationPolicyVersion[]> {
  return asRole('keel_control', (c) => listDelegationPoliciesInTx(c, projectId))
}

async function currentPolicies(
  c: PoolClient,
  projectId: string,
): Promise<DelegationPolicyVersion[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT ${POLICY_JSON}
     WHERE p.project_id=$1 AND p.revoked_at IS NULL AND p.superseded_by IS NULL
     ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

function optionList(options: readonly string[]): DecisionRequest['options'] {
  return options.map((text, index) => ({
    id: `option-${index + 1}`,
    text,
  })) as unknown as DecisionRequest['options']
}

export async function openDecisionRequestFromManagedQuestion(
  questionId: string,
  input: ManagedDecisionRequestInput,
  now: string,
  client?: PoolClient,
): Promise<Result<DecisionRequest>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', 'created_at 不是合法时间'))
  const run = async (c: PoolClient): Promise<Result<DecisionRequest>> => {
    const existing = await c.query<{ body: unknown }>(
      `SELECT ${REQUEST_JSON} WHERE r.managed_question_id=$1
       ORDER BY r.revision DESC LIMIT 1`,
      [questionId],
    )
    if (existing.rows[0] !== undefined) return ok(existing.rows[0].body as DecisionRequest)

    const row = (
      await c.query<ManagedQuestionRow>(
        `SELECT q.task_id, t.repo_id, q.question, q.options,
           q.status AS question_status, t.status AS task_status,
           t.pending_question_id
         FROM managed_question q
         JOIN managed_task t ON t.id=q.task_id
         WHERE q.id=$1`,
        [questionId],
      )
    ).rows[0]
    if (row === undefined) return err(makeError('NOT_FOUND', '找不到 managed question'))
    if (
      row.question_status !== 'OPEN' ||
      row.task_status !== 'WAITING_TIANWEN' ||
      row.pending_question_id !== questionId
    )
      return err(makeError('CONFLICT', '该问题不是当前开放的天问请求'))
    if (!Array.isArray(row.options) || row.options.length < 2)
      return err(makeError('SCHEMA_VIOLATION', 'managed question 选项不足两个'))
    if (!row.options.every((option): option is string => typeof option === 'string'))
      return err(makeError('SCHEMA_VIOLATION', 'managed question 选项必须是字符串'))
    const options = optionList(row.options)
    if (
      input.suggested_option_id !== undefined &&
      !options.some((option) => option.id === input.suggested_option_id)
    )
      return err(makeError('SCHEMA_VIOLATION', '建议选项不在 managed question 选项内'))

    const request: DecisionRequest = {
      schema_version: '1.0',
      id: randomUUID(),
      revision: 1,
      idempotency_key: `managed-question:${questionId}`,
      project_id: row.repo_id,
      repo_id: row.repo_id,
      managed_task_id: row.task_id,
      managed_question_id: questionId,
      node_id: questionId,
      ...(input.attempt_id === undefined ? {} : { attempt_id: input.attempt_id }),
      decision_key: input.decision_key,
      kind: input.kind,
      question: row.question,
      options,
      constraints: [...(input.constraints ?? [])],
      missing_information: [...(input.missing_information ?? [])],
      impact: input.impact as unknown as DecisionRequest['impact'],
      action_category: input.action_category,
      input_digest: '',
      status: 'OPEN',
      created_at: now,
      ...(input.suggested_option_id === undefined
        ? {}
        : { suggested_option_id: input.suggested_option_id }),
      ...(input.workflow_digest === undefined ? {} : { workflow_digest: input.workflow_digest }),
      ...(input.observed_memory_epoch === undefined
        ? {}
        : { observed_memory_epoch: input.observed_memory_epoch }),
      ...(input.expires_at === undefined ? {} : { expires_at: input.expires_at }),
    }
    request.input_digest = decisionRequestDigest(request)
    const checked = validateDecisionRequest(request)
    if (!checked.ok) return checked
    await c.query(
      `INSERT INTO managed_decision_request(
        id, revision, idempotency_key, project_id, repo_id, managed_task_id,
        managed_question_id, node_id, attempt_id, decision_key, kind, question, options,
        suggested_option_id, constraints, missing_information, impact,
        action_category, workflow_digest, observed_memory_epoch, input_digest,
        status, expires_at, created_at, updated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15::jsonb,
        $16::jsonb,$17::jsonb,$18,$19,$20,$21,$22,$23,$24,$24
      ) ON CONFLICT DO NOTHING`,
      [
        request.id,
        request.revision,
        request.idempotency_key,
        request.project_id,
        request.repo_id,
        request.managed_task_id,
        request.managed_question_id,
        request.node_id,
        request.attempt_id ?? null,
        request.decision_key,
        request.kind,
        request.question,
        JSON.stringify(request.options),
        request.suggested_option_id ?? null,
        JSON.stringify(request.constraints),
        JSON.stringify(request.missing_information),
        JSON.stringify(request.impact),
        request.action_category,
        request.workflow_digest ?? null,
        request.observed_memory_epoch ?? null,
        request.input_digest,
        request.status,
        request.expires_at ?? null,
        request.created_at,
      ],
    )
    const persisted = await c.query<{ body: unknown }>(
      `SELECT ${REQUEST_JSON} WHERE r.managed_question_id=$1
       ORDER BY r.revision DESC LIMIT 1`,
      [questionId],
    )
    const body = persisted.rows[0]?.body
    if (body === undefined) throw new Error('decision request insert disappeared')
    return ok(body as DecisionRequest)
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

function validateNewProjectDecision(decision: ProjectDecision): Result<ProjectDecision> {
  const checked = validateProjectDecision(decision)
  if (!checked.ok) return checked
  if (!decision.options.some((option) => option.id === decision.selected_option_id))
    return err(makeError('SCHEMA_VIOLATION', 'selected_option_id 不在 options 内'))
  if (
    timestamp(decision.valid_from) === null ||
    (decision.valid_until !== undefined && timestamp(decision.valid_until) === null)
  )
    return err(makeError('SCHEMA_VIOLATION', '项目决定有效期不是合法时间'))
  if (
    decision.superseded_by !== undefined ||
    decision.revoked_at !== undefined ||
    decision.revoked_by !== undefined ||
    decision.revocation_reason !== undefined
  )
    return err(makeError('SCHEMA_VIOLATION', '新项目决定不能预填替代或撤销终态'))
  return ok(decision)
}

/** 在既有事务中校验并写入决定，供需要原子写多条记录的调用方复用。 */
export async function recordProjectDecisionInTx(
  c: PoolClient,
  decision: ProjectDecision,
): Promise<void> {
  const checked = validateNewProjectDecision(decision)
  if (!checked.ok) throw checked.error
  if (decision.supersedes_id !== undefined) {
    const old = (
      await c.query<{
        project_id: string
        decision_key: string
        superseded_by: string | null
        revoked_at: string | null
      }>(
        `SELECT project_id, decision_key, superseded_by, revoked_at
         FROM managed_project_decision WHERE id=$1`,
        [decision.supersedes_id],
      )
    ).rows[0]
    if (old === undefined) throw makeError('NOT_FOUND', '找不到被替代的项目决定')
    if (
      old.project_id !== decision.project_id ||
      old.decision_key !== decision.decision_key ||
      old.superseded_by !== null ||
      old.revoked_at !== null
    )
      throw makeError('CONFLICT', '被替代的项目决定不属于同作用域或已失效')
  }
  await c.query(
    `INSERT INTO managed_project_decision(
      id, project_id, decision_key, version, statement, selected_option_id,
      options, scope, source_type, source_ref, created_by, valid_from,
      valid_until, supersedes_id, superseded_by, revoked_at, revoked_by,
      revocation_reason, created_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,
      $15,$16,$17,$18,$19
    )`,
    [
      decision.id,
      decision.project_id,
      decision.decision_key,
      decision.version,
      decision.statement,
      decision.selected_option_id,
      JSON.stringify(decision.options),
      JSON.stringify(decision.scope),
      decision.source_type,
      decision.source_ref,
      decision.created_by,
      decision.valid_from,
      decision.valid_until ?? null,
      decision.supersedes_id ?? null,
      decision.superseded_by ?? null,
      decision.revoked_at ?? null,
      decision.revoked_by ?? null,
      decision.revocation_reason ?? null,
      decision.created_at,
    ],
  )
  if (decision.supersedes_id !== undefined) {
    await c.query('SELECT managed_supersede_decision($1,$2)', [decision.supersedes_id, decision.id])
  }
}

export async function recordProjectDecision(
  decision: ProjectDecision,
): Promise<Result<ProjectDecision>> {
  const checked = validateNewProjectDecision(decision)
  if (!checked.ok) return checked
  try {
    await asRole('keel_control', (c) => recordProjectDecisionInTx(c, decision))
    return ok(decision)
  } catch (error) {
    const expected = keelError(error)
    if (expected !== null) return err(expected)
    const code = pgCode(error)
    if (code === '23505' || code === '40001' || code === 'P0001')
      return err(makeError('CONFLICT', '项目决定版本冲突'))
    throw error
  }
}

export async function revokeProjectDecision(
  id: string,
  revokedBy: string,
  reason: string,
  now: string,
): Promise<Result<void>> {
  if (!revokedBy.trim() || !reason.trim() || timestamp(now) === null)
    return err(makeError('SCHEMA_VIOLATION', '撤销来源、理由和时间必须有效'))
  try {
    await asRole('keel_control', async (c) => {
      await c.query('SELECT managed_revoke_decision($1,$2,$3,$4)', [id, revokedBy, reason, now])
    })
    return ok(undefined)
  } catch (error) {
    if (pgCode(error) === 'P0001')
      return err(makeError('CONFLICT', '项目决定已撤销、被替代或不存在'))
    throw error
  }
}

export async function recordDelegationPolicy(
  policy: DelegationPolicyVersion,
): Promise<Result<DelegationPolicyVersion>> {
  const checked = validateDelegationPolicy(policy)
  if (!checked.ok) return checked
  if (
    timestamp(policy.approved_at) === null ||
    timestamp(policy.valid_from) === null ||
    (policy.valid_until !== undefined && timestamp(policy.valid_until) === null)
  )
    return err(makeError('SCHEMA_VIOLATION', '委托策略时间无效'))
  if (
    policy.superseded_by !== undefined ||
    policy.revoked_at !== undefined ||
    policy.revoked_by !== undefined ||
    policy.revocation_reason !== undefined
  )
    return err(makeError('SCHEMA_VIOLATION', '新委托策略不能预填替代或撤销终态'))
  try {
    await asRole('keel_control', async (c) => {
      if (policy.supersedes_id !== undefined) {
        const old = (
          await c.query<{
            project_id: string
            policy_id: string
            superseded_by: string | null
            revoked_at: string | null
          }>(
            `SELECT project_id, policy_id, superseded_by, revoked_at
             FROM managed_delegation_policy WHERE id=$1`,
            [policy.supersedes_id],
          )
        ).rows[0]
        if (old === undefined) throw makeError('NOT_FOUND', '找不到被替代的委托策略')
        if (
          old.project_id !== policy.project_id ||
          old.policy_id !== policy.policy_id ||
          old.superseded_by !== null ||
          old.revoked_at !== null
        )
          throw makeError('CONFLICT', '被替代的委托策略不属于同作用域或已失效')
      }
      await c.query(
        `INSERT INTO managed_delegation_policy(
          id, policy_id, version, project_id, approved_by_owner, approved_at,
          valid_from, valid_until, rules, supersedes_id, superseded_by,
          revoked_at, revoked_by, revocation_reason, created_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)`,
        [
          policy.id,
          policy.policy_id,
          policy.version,
          policy.project_id,
          policy.approved_by_owner,
          policy.approved_at,
          policy.valid_from,
          policy.valid_until ?? null,
          JSON.stringify(policy.rules),
          policy.supersedes_id ?? null,
          policy.superseded_by ?? null,
          policy.revoked_at ?? null,
          policy.revoked_by ?? null,
          policy.revocation_reason ?? null,
          policy.created_at,
        ],
      )
      if (policy.supersedes_id !== undefined) {
        await c.query('SELECT managed_supersede_policy($1,$2)', [policy.supersedes_id, policy.id])
      }
    })
    return ok(policy)
  } catch (error) {
    const expected = keelError(error)
    if (expected !== null) return err(expected)
    const code = pgCode(error)
    if (code === '23505' || code === '40001' || code === 'P0001')
      return err(makeError('CONFLICT', '委托策略版本冲突'))
    throw error
  }
}

/**
 * 本机 owner 入口：approval 身份来自 CLI 的显式确认，不接受策略文件自报 owner。
 * Keel 定位为个人单用户工具；该入口只服务本机 owner，不做 HTTP/多租户认证。
 */
export async function publishDelegationPolicy(
  policy: DelegationPolicyVersion,
  owner: string,
  now: string,
): Promise<Result<DelegationPolicyVersion>> {
  const authenticatedOwner = owner.trim()
  if (!authenticatedOwner || authenticatedOwner.length > 200)
    return err(makeError('SCHEMA_VIOLATION', 'owner 身份必须为 1..200 字符'))
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', '发布时间不是合法时间'))
  return recordDelegationPolicy({
    ...policy,
    approved_by_owner: authenticatedOwner,
    approved_at: now,
    created_at: now,
  })
}

export async function revokeDelegationPolicy(
  id: string,
  revokedBy: string,
  reason: string,
  now: string,
): Promise<Result<void>> {
  if (!revokedBy.trim() || !reason.trim() || timestamp(now) === null)
    return err(makeError('SCHEMA_VIOLATION', '撤销来源、理由和时间必须有效'))
  try {
    await asRole('keel_control', async (c) => {
      const affected = await c.query<{ task_id: string }>(
        `SELECT DISTINCT i.task_id
         FROM managed_execution_permit p
         JOIN managed_action_intent i ON i.id=p.action_intent_id
         WHERE p.authorization_id=$1 AND p.status='VALID'
         ORDER BY i.task_id`,
        [id],
      )
      await c.query('SELECT managed_revoke_policy($1,$2,$3,$4)', [id, revokedBy, reason, now])
      for (const row of affected.rows) {
        const boundary = await blockPendingActionsInTx(
          c,
          row.task_id,
          `授权 ${id} 已撤销：${reason}`,
          now,
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED',control_generation=control_generation+1,
               lease_token=NULL,lease_until=NULL,
               last_error=$2,updated_at=$1
           WHERE id=$3 AND status='WAITING_GATEWAY'`,
          [now, `AUTHORIZATION_REVOKED: ${reason}`, row.task_id],
        )
        await ticketEvent(c, row.task_id, 'ManagedAuthorizationRevoked', {
          policyId: id,
          revokedBy,
          reason,
          ...boundary,
        })
      }
    })
    return ok(undefined)
  } catch (error) {
    if (pgCode(error) === 'P0001')
      return err(makeError('CONFLICT', '委托策略已撤销、被替代或不存在'))
    throw error
  }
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
): Promise<{
  readonly observed_facts: readonly VerifiedObservedFact[]
  readonly budget_usage?: DecisionBudgetUsage
  readonly available_evidence?: readonly string[]
}> {
  if (request.managed_ticket_task_id === undefined) return { observed_facts: [] }
  const taskId = request.managed_ticket_task_id
  const [observed_facts, budget_usage, available_evidence] = await Promise.all([
    readTaskObservedFacts(c, taskId, request.project_id),
    readTaskBudgetUsage(c, taskId),
    readTaskAvailableEvidence(c, { taskId }),
  ])
  return { observed_facts, budget_usage, available_evidence }
}

async function controlForRequest(
  c: PoolClient,
  request: DecisionRequest,
): Promise<DecisionAcceptanceControl> {
  if (request.managed_ticket_task_id !== undefined) {
    const task = (
      await c.query<{ status: string; attempts: number; max_attempts: number }>(
        'SELECT status, attempts, max_attempts FROM managed_ticket_task WHERE id=$1 FOR SHARE',
        [request.managed_ticket_task_id],
      )
    ).rows[0]
    if (task === undefined) throw new Error('decision request 引用的 managed ticket task 不存在')
    return {
      state: task.status === 'CANCELLED' ? 'cancelled' : 'active',
      task_active: !['DONE', 'FAILED', 'CANCELLED'].includes(task.status),
      budget_available: task.attempts < task.max_attempts,
    }
  }
  if (request.managed_task_id === undefined)
    return { state: 'paused', task_active: false, budget_available: false }
  const task = (
    await c.query<{ status: string; attempts: number; max_attempts: number }>(
      'SELECT status, attempts, max_attempts FROM managed_task WHERE id=$1 FOR SHARE',
      [request.managed_task_id],
    )
  ).rows[0]
  if (task === undefined) throw new Error('decision request 引用的 managed task 不存在')
  return {
    state: task.status === 'CANCELLED' ? 'cancelled' : 'active',
    task_active: !['DONE', 'FAILED', 'CANCELLED'].includes(task.status),
    budget_available: task.attempts < task.max_attempts,
  }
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

export async function resolveTianwenProposalInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  proposalId: string,
  resolutionId: string,
  now: string,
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
  const control = await controlForRequest(c, request)
  const evidence = await acceptanceEvidenceForRequest(c, request)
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
  if (nextStatus === 'WAITING_HUMAN' && request.managed_ticket_task_id !== undefined) {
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
    const original = await c.query<{ proposal: TianwenProposal }>(
      `SELECT payload->'proposal' AS proposal FROM managed_ticket_event
       WHERE task_id=$1 AND type='ManagedTicketDecisionDelegated'
         AND payload->'resolution'->>'id'=$2`,
      [taskId, resolution.id],
    )
    const proposal = original.rows[0]?.proposal
    if (original.rowCount !== 1 || proposal === undefined) return false
    const evidence = await acceptanceEvidenceForRequest(c, request)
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
      policies: await currentPolicies(c, request.project_id),
      ...evidence,
      control: await controlForRequest(c, request),
    })
    return (
      checked.ok &&
      checked.value.disposition === 'delegated' &&
      checked.value.answer_option_id === resolution.answer_option_id
    )
  }
  return client === undefined ? asRole('keel_control', run) : run(client)
}

async function currentRequestForQuestion(
  c: PoolClient,
  questionId: string,
): Promise<DecisionRequest | null> {
  const row = await c.query<{ body: unknown }>(
    `SELECT ${REQUEST_JSON}
     WHERE r.managed_question_id=$1
     ORDER BY r.revision DESC LIMIT 1`,
    [questionId],
  )
  return (row.rows[0]?.body as DecisionRequest | undefined) ?? null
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
    idempotency_key: `managed-question:${current.managed_question_id ?? current.id}:r${revision}`,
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
      id, revision, idempotency_key, project_id, repo_id, managed_task_id,
      managed_question_id, managed_ticket_task_id, node_id, attempt_id,
      decision_key, kind, question, options,
      suggested_option_id, constraints, missing_information, impact,
      action_category, workflow_digest, observed_memory_epoch, input_digest,
      status, expires_at, created_at, updated_at
    ) VALUES(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,
      $17::jsonb,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$25
    )`,
    [
      next.id,
      next.revision,
      next.idempotency_key,
      next.project_id,
      next.repo_id,
      next.managed_task_id ?? null,
      next.managed_question_id ?? null,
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

async function insertManagedEvent(
  c: PoolClient,
  taskId: string,
  type: string,
  payload: unknown,
): Promise<void> {
  await c.query('INSERT INTO managed_event(task_id,type,payload) VALUES($1,$2,$3::jsonb)', [
    taskId,
    type,
    JSON.stringify(payload),
  ])
}

export async function answerManagedQuestionWithDecision(
  id: string,
  text: string,
): Promise<Result<string>> {
  const answer = text.trim()
  if (!answer || answer.length > 16000)
    return err(makeError('SCHEMA_VIOLATION', '答复必须为 1..16000 字符'))
  const now = new Date().toISOString()
  try {
    return await asRole('keel_control', async (c) => {
      const lookup = await c.query<{ task_id: string }>(
        'SELECT task_id FROM managed_question WHERE id=$1',
        [id],
      )
      const taskId = lookup.rows[0]?.task_id
      if (taskId === undefined) return err(makeError('NOT_FOUND', '找不到 managed question'))
      const task = (
        await c.query<ManagedTask>('SELECT * FROM managed_task WHERE id=$1 FOR UPDATE', [taskId])
      ).rows[0]
      const question = (
        await c.query<ManagedQuestion>('SELECT * FROM managed_question WHERE id=$1 FOR UPDATE', [
          id,
        ])
      ).rows[0]
      if (task === undefined || question === undefined)
        return err(makeError('NOT_FOUND', '找不到 managed task 或 question'))
      if (question.status === 'RESOLVED' && question.answer === answer) return ok(taskId)

      const current = await currentRequestForQuestion(c, id)
      if (current === null) {
        return err(makeError('CONFLICT', '问题缺少 DecisionRequest，不能绕过决策台账答复'))
      }

      const option = current.options.find((candidate) => candidate.text === answer)
      if (option === undefined)
        return err(makeError('SCHEMA_VIOLATION', '人工答复必须精确匹配请求选项'))
      const existing = await resolutionDisposition(c, current.id, current.revision)
      if (question.status === 'RESOLVED') {
        if (task.status !== 'READY')
          return err(makeError('CONFLICT', '任务已继续执行，需先暂停或取消后才能纠正决定'))
        if (existing !== 'delegated')
          return err(makeError('CONFLICT', '该问题没有可纠正的自动决定'))
      } else if (question.status === 'WAITING_HUMAN') {
        if (task.status !== 'WAITING_HUMAN' || task.pending_question_id !== id)
          return err(makeError('CONFLICT', '当前任务已不等待该问题'))
      } else {
        return err(makeError('CONFLICT', '问题尚未经天问处理，或已有不同答复'))
      }

      const target = existing === null ? current : await supersedeRequest(c, current, now)
      await insertHumanResolution(c, target, option, answer, now)
      if (question.status === 'RESOLVED') {
        await c.query(
          `INSERT INTO managed_question_correction(
          id,question_id,request_id,request_revision,answer,actor,created_at
        ) VALUES($1,$2,$3,$4,$5,'local-operator',$6)`,
          [randomUUID(), id, target.id, target.revision, answer, now],
        )
      } else {
        await c.query(
          `UPDATE managed_question SET status='RESOLVED',answer=$2,answered_by='local-operator',answered_at=now() WHERE id=$1`,
          [id, answer],
        )
      }
      await c.query(
        `UPDATE managed_task SET status='READY',phase='investigate',pending_question_id=NULL,
         lease_token=NULL,lease_until=NULL,
         answers=COALESCE((
           SELECT jsonb_agg(entry) FROM jsonb_array_elements(answers) entry
           WHERE entry->>'question' <> $2
         ),'[]'::jsonb) || $3::jsonb,
         updated_at=now()
       WHERE id=$1`,
        [
          taskId,
          question.question,
          JSON.stringify([
            {
              question: question.question,
              answer,
              actor: 'human',
              decisionRequestId: target.id,
              decisionRevision: target.revision,
            },
          ]),
        ],
      )
      await insertManagedEvent(c, taskId, 'ManagedHumanAnswered', {
        questionId: id,
        answer,
        actor: 'local-operator',
        requestId: target.id,
        requestRevision: target.revision,
        replacedDelegatedDecision: existing === 'delegated',
        correction: question.status === 'RESOLVED',
      })
      await insertManagedEvent(c, taskId, 'ManagedTaskReady', {
        source: 'human-answer',
        questionId: id,
        requestId: target.id,
        requestRevision: target.revision,
      })
      return ok(taskId)
    })
  } catch (error) {
    const known = keelError(error)
    if (known !== null) return err(known)
    throw error
  }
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
  readonly writeback_governance?: ManagedPrGovernanceWritebackContext
}

export async function openDecisionRequestForTicket(
  input: ManagedTicketDecisionInput,
  now: string,
  client?: PoolClient,
): Promise<Result<DecisionRequest>> {
  if (timestamp(now) === null) return err(makeError('SCHEMA_VIOLATION', 'created_at 不是合法时间'))
  if (input.options.length < 2 || input.options.length > 12)
    return err(makeError('SCHEMA_VIOLATION', 'ticket decision 选项必须是 2..12 个'))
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
    const options = optionList(input.options)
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
        input_digest, status, created_at, updated_at
      ) VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,
        $15::jsonb,$16,$17,$18,$19,$20,$20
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
        request.created_at,
      ],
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
      const shouldContinue = decisionContinues(option.text, mustStop)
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
      await ticketEvent(c, request.managed_ticket_task_id, 'ManagedTicketDecisionAnswered', {
        requestId,
        revision: target.revision,
        optionId,
        disposition: resolution.disposition,
        taskStatus,
        ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
        ...boundary,
      })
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
    const shouldContinue = decisionContinues(option.text, mustStop)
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
    await ticketEvent(c, request.managed_ticket_task_id, 'ManagedTicketDecisionOverridden', {
      requestId,
      priorRevision: revision,
      newRevision: target.revision,
      optionId,
      reason: reason.trim(),
      disposition: resolution.disposition,
      taskStatus,
      resolutionId: resolution.id,
      contextDigest: resolution.context_digest,
      controlGeneration: nextGeneration,
      ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
      ...boundary,
    })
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
    await enqueueManagedTicketWriteback(c, {
      ticketTaskId: request.managed_ticket_task_id,
      event: 'waiting_human',
      now,
      requestId: request.id,
      revision: request.revision,
      question: request.question,
      options: request.options.map((o) => o.text),
      rationale: reason,
    })
  }
  return ok(resolution)
}

export async function loadDecisionRequestForQuestion(
  questionId: string,
): Promise<DecisionRequest | null> {
  return asRole('keel_control', (c) => currentRequestForQuestion(c, questionId))
}

export async function loadDecisionRequestForQuestionInTx(
  c: PoolClient,
  questionId: string,
): Promise<DecisionRequest | null> {
  return currentRequestForQuestion(c, questionId)
}
