import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketStatus } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  ProjectDecision,
} from '../../generated/managed.js'
import { blockPendingActionsInTx } from './action-control.js'
import {
  decisionFieldMatches,
  decisionResourcesMatch,
  evaluateOptionPromotionEligibility,
  evaluateRequestPromotionEligibility,
  optionContinues,
} from './decision-applicability.js'
import { validateDelegationPolicy, validateProjectDecision } from './decision-protocol.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'

const DECISION_JSON = `jsonb_strip_nulls(to_jsonb(d)) AS body
  FROM (
    SELECT id, '1.0'::text AS schema_version, project_id, decision_key, version,
      statement, selected_option_id, options, scope, source_type, source_ref,
      created_by, valid_from, valid_until, supersedes_id, superseded_by,
      revoked_at, revoked_by, revocation_reason, created_at
    FROM managed_project_decision
  ) d`

export const DELEGATION_POLICY_SELECT = `jsonb_strip_nulls(to_jsonb(p)) AS body, p.policy_id AS policy_key,
  p.version AS policy_version
  FROM (
    SELECT id, '1.0'::text AS schema_version, policy_id, version, project_id,
      approved_by_owner, approved_at, valid_from, valid_until, rules,
      supersedes_id, superseded_by, revoked_at, revoked_by,
      revocation_reason, created_at
    FROM managed_delegation_policy
  ) p`

export function parseDecisionTimestamp(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function pgErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export function asKeelError(error: unknown): KeelError | null {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return null
  return typeof error.kind === 'string' ? (error as KeelError) : null
}

export async function decisionsForProject(
  c: PoolClient,
  projectId: string,
): Promise<ProjectDecision[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT ${DECISION_JSON} WHERE d.project_id=$1 ORDER BY d.decision_key, d.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as ProjectDecision)
}

export async function lockDecisionScope(c: PoolClient, projectId: string): Promise<void> {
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
    `SELECT ${DELEGATION_POLICY_SELECT} WHERE p.project_id=$1 ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

export async function listDelegationPolicies(
  projectId: string,
): Promise<DelegationPolicyVersion[]> {
  return asRole('keel_control', (c) => listDelegationPoliciesInTx(c, projectId))
}

export async function currentPolicies(
  c: PoolClient,
  projectId: string,
): Promise<DelegationPolicyVersion[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT ${DELEGATION_POLICY_SELECT}
     WHERE p.project_id=$1 AND p.revoked_at IS NULL AND p.superseded_by IS NULL
     ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

function validateNewProjectDecision(decision: ProjectDecision): Result<ProjectDecision> {
  const checked = validateProjectDecision(decision)
  if (!checked.ok) return checked
  if (!decision.options.some((option) => option.id === decision.selected_option_id))
    return err(makeError('SCHEMA_VIOLATION', 'selected_option_id 不在 options 内'))
  if (
    parseDecisionTimestamp(decision.valid_from) === null ||
    (decision.valid_until !== undefined && parseDecisionTimestamp(decision.valid_until) === null)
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
    const expected = asKeelError(error)
    if (expected !== null) return err(expected)
    const code = pgErrorCode(error)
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
  if (!revokedBy.trim() || !reason.trim() || parseDecisionTimestamp(now) === null)
    return err(makeError('SCHEMA_VIOLATION', '撤销来源、理由和时间必须有效'))
  try {
    await asRole('keel_control', async (c) => {
      await c.query('SELECT managed_revoke_decision($1,$2,$3,$4)', [id, revokedBy, reason, now])
    })
    return ok(undefined)
  } catch (error) {
    if (pgErrorCode(error) === 'P0001')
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
    parseDecisionTimestamp(policy.approved_at) === null ||
    parseDecisionTimestamp(policy.valid_from) === null ||
    (policy.valid_until !== undefined && parseDecisionTimestamp(policy.valid_until) === null)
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
    const expected = asKeelError(error)
    if (expected !== null) return err(expected)
    const code = pgErrorCode(error)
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
  if (parseDecisionTimestamp(now) === null)
    return err(makeError('SCHEMA_VIOLATION', '发布时间不是合法时间'))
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
  if (!revokedBy.trim() || !reason.trim() || parseDecisionTimestamp(now) === null)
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
        const taskRow = (
          await c.query<{ status: ManagedTicketStatus }>(
            'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
            [row.task_id],
          )
        ).rows[0]
        if (taskRow?.status === 'WAITING_GATEWAY') {
          assertManagedTicketStatusTransition(taskRow.status, 'PAUSED', 'GatewayBlockedOrFailed')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED',control_generation=control_generation+1,
                 lease_token=NULL,lease_until=NULL,
                 last_error=$2,updated_at=$1
             WHERE id=$3`,
            [now, `AUTHORIZATION_REVOKED: ${reason}`, row.task_id],
          )
        }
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
    if (pgErrorCode(error) === 'P0001')
      return err(makeError('CONFLICT', '委托策略已撤销、被替代或不存在'))
    throw error
  }
}

export interface PromoteHumanResolutionInTxInput {
  readonly request: DecisionRequest
  readonly decisionKey: string
  readonly actor: string
  readonly now: string
  readonly polarity?: 'select' | 'exclude'
  readonly excludedOptionId?: string
  readonly statement?: string
  readonly validFrom?: string
  readonly validUntil?: string
  readonly supersedesId?: string
  readonly scope?: ProjectDecision['scope']
  readonly wasMustStop?: boolean
}

export const NON_HUMAN_RULE_ACTORS: ReadonlySet<string> = new Set([
  'tianwen',
  'policy',
  'system',
  'model_proposal',
  'keel.decision-acceptor',
])

const DECISION_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/

function validateNoScopeWidening(
  customScope: ProjectDecision['scope'],
  request: DecisionRequest,
  expectedPolarity: 'select' | 'exclude',
): Result<ProjectDecision['scope']> {
  if (
    !Array.isArray(customScope.decision_kinds) ||
    !Array.isArray(customScope.actions) ||
    !Array.isArray(customScope.environments) ||
    !Array.isArray(customScope.reversibilities) ||
    !Array.isArray(customScope.resource_selectors)
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        '自定义 scope 必须完整提供 decision_kinds、actions、resource_selectors、environments 与 reversibilities',
      ),
    )
  }
  if (
    customScope.decision_kinds.includes('*') ||
    customScope.decision_kinds.includes('approval') ||
    customScope.decision_kinds.some((k) => k !== request.kind)
  ) {
    return err(
      makeError('PERMISSION_DENIED', '禁止扩宽 decision_kinds 或把跨类型审批规则提升为项目决定'),
    )
  }
  if (
    customScope.actions.some((a) => a.includes('*') || a !== request.action_category) ||
    !decisionFieldMatches(customScope.actions, request.action_category)
  ) {
    return err(makeError('PERMISSION_DENIED', '禁止扩宽 action 作用域或使用通配符提升规则'))
  }
  if (
    customScope.environments.includes('*') ||
    customScope.environments.some((env) => env !== request.impact.environment)
  ) {
    return err(
      makeError('PERMISSION_DENIED', '禁止跨环境扩宽作用域（例如 local 提升至 production）'),
    )
  }
  if (
    customScope.reversibilities.includes('*') ||
    customScope.reversibilities.some((rev) => rev !== request.impact.reversibility)
  ) {
    return err(makeError('PERMISSION_DENIED', '禁止扩宽可逆性作用域'))
  }
  if (
    customScope.resource_selectors.length === 0 ||
    customScope.resource_selectors.some((sel) => sel === '*') ||
    !decisionResourcesMatch(customScope.resource_selectors, request.impact.affected_resources) ||
    !customScope.resource_selectors.every((sel) => {
      if (!sel.includes('*')) {
        return request.impact.affected_resources.includes(sel)
      }
      if (!sel.endsWith('*') || sel.slice(0, -1).includes('*')) return false
      const prefix = sel.slice(0, -1)
      return (
        (prefix.includes('/') ||
          (request.action_category === 'ci_check_reobservation' && prefix === 'check-target:')) &&
        prefix.length >= 2 &&
        request.impact.affected_resources.some((res) => res.startsWith(prefix))
      )
    })
  ) {
    return err(makeError('PERMISSION_DENIED', '禁止扩宽受影响资源作用域或使用通配符'))
  }
  if (customScope.polarity !== undefined && customScope.polarity !== expectedPolarity) {
    return err(makeError('SCHEMA_VIOLATION', '规则 polarity 与指定作用域不一致'))
  }
  return ok({
    ...customScope,
    ...(expectedPolarity === 'exclude' ? { polarity: 'exclude' as const } : {}),
  })
}

/**
 * 在既有控制面事务内把已确认的人工决策提升为同范围、可追溯的 `owner_confirmed` 项目决定。
 * 强制校验真实人工决议、最新版本、非红线/非单次审批、禁止跨环境扩圈，并保证同 `source_ref` 重试幂等。
 */
export async function promoteHumanResolutionInTx(
  c: PoolClient,
  input: PromoteHumanResolutionInTxInput,
): Promise<Result<ProjectDecision>> {
  const actorTrimmed = input.actor.trim()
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
  if (!DECISION_KEY_RE.test(input.decisionKey)) {
    return err(makeError('SCHEMA_VIOLATION', 'decision_key 非法'))
  }
  if (parseDecisionTimestamp(input.now) === null) {
    return err(makeError('SCHEMA_VIOLATION', '提升时间不是合法时间'))
  }
  const { request } = input
  if (request.status !== 'RESOLVED') {
    return err(makeError('CONFLICT', '只有已解决的请求修订可以提升为项目规则'))
  }

  const latestRevRow = (
    await c.query<{ max_rev: number }>(
      'SELECT MAX(revision)::int AS max_rev FROM managed_decision_request WHERE id=$1',
      [request.id],
    )
  ).rows[0]
  if (latestRevRow === undefined || latestRevRow.max_rev !== request.revision) {
    return err(makeError('CONFLICT', '旧版本或已被替代的请求修订不能提升为项目决定'))
  }

  const resRow = (
    await c.query<{
      disposition: DecisionResolution['disposition']
      actor: unknown
      answer_option_id: string | null
      answer: string | null
    }>(
      `SELECT disposition, actor, answer_option_id, answer
       FROM managed_decision_resolution
       WHERE request_id=$1 AND request_revision=$2`,
      [request.id, request.revision],
    )
  ).rows[0]
  if (resRow === undefined) return err(makeError('NOT_FOUND', '找不到该请求的决议'))
  const actorObj =
    typeof resRow.actor === 'object' && resRow.actor !== null
      ? (resRow.actor as { type?: unknown; authenticated_id?: unknown })
      : null
  if (
    resRow.disposition !== 'human_confirmed' ||
    actorObj?.type !== 'human' ||
    typeof actorObj.authenticated_id !== 'string' ||
    actorObj.authenticated_id.trim() === '' ||
    resRow.answer_option_id === null ||
    resRow.answer === null
  ) {
    return err(makeError('PERMISSION_DENIED', '只有真实人工确认的答案才能提升为项目规则'))
  }

  const answeredOption = request.options.find((opt) => opt.id === resRow.answer_option_id)
  if (answeredOption === undefined) {
    return err(makeError('SCHEMA_VIOLATION', '人工答案不在请求选项内'))
  }

  const repoRow = (
    await c.query<{ protected_paths: unknown }>('SELECT protected_paths FROM repo WHERE id=$1', [
      request.repo_id,
    ])
  ).rows[0]
  const protectedPaths = Array.isArray(repoRow?.protected_paths)
    ? repoRow.protected_paths.filter((p): p is string => typeof p === 'string')
    : null

  let detectedMustStop = input.wasMustStop === true
  if (!detectedMustStop && request.managed_ticket_task_id !== undefined) {
    const taskErrRow = (
      await c.query<{ last_error: string | null }>(
        'SELECT last_error FROM managed_ticket_task WHERE id=$1',
        [request.managed_ticket_task_id],
      )
    ).rows[0]
    if (
      taskErrRow?.last_error === 'MUST_STOP' ||
      taskErrRow?.last_error === 'UNAUTHORIZED_ACTION'
    ) {
      detectedMustStop = true
    } else {
      const stopEvRow = (
        await c.query<{ must_stop: boolean | null }>(
          `SELECT (payload->>'mustStop')::boolean AS must_stop
           FROM managed_ticket_event
           WHERE task_id=$1 AND payload->>'requestId'=$2
             AND type='ManagedTicketDecisionRequested'
           ORDER BY seq DESC LIMIT 1`,
          [request.managed_ticket_task_id, request.id],
        )
      ).rows[0]
      if (stopEvRow?.must_stop === true) detectedMustStop = true
    }
  }

  const reqEligibility = evaluateRequestPromotionEligibility({
    kind: request.kind,
    decisionKey: request.decision_key,
    actionCategory: request.action_category,
    constraints: request.constraints,
    affectedResources: request.impact.affected_resources,
    mustStop: detectedMustStop,
    protectedPaths,
  })
  if (!reqEligibility.promotable) {
    return err(
      makeError('PERMISSION_DENIED', reqEligibility.reason ?? '当前请求不允许提升为项目决定'),
    )
  }

  const polarity: 'select' | 'exclude' = input.polarity ?? 'select'
  let targetOptionId = resRow.answer_option_id
  let targetOption = answeredOption
  if (polarity === 'exclude') {
    const excludedId = input.excludedOptionId?.trim() ?? ''
    if (excludedId === '') {
      return err(makeError('SCHEMA_VIOLATION', '写入排除规则时必须指定被排除的选项 ID'))
    }
    const foundExcluded = request.options.find((opt) => opt.id === excludedId)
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
      optionContinues(answeredOption, detectedMustStop) &&
      excludedId === resRow.answer_option_id
    ) {
      return err(makeError('SCHEMA_VIOLATION', '不能对同一次采纳执行的选项同时建立排除规则'))
    }
    targetOptionId = foundExcluded.id
    targetOption = foundExcluded
  } else {
    const optElig = evaluateOptionPromotionEligibility(answeredOption, false)
    if (!optElig.promotable) {
      return err(
        makeError(
          'PERMISSION_DENIED',
          optElig.reason ?? '停机或一次性批准选项不能转为长期项目决定',
        ),
      )
    }
  }

  const defaultResourceSelectors =
    request.action_category === 'ci_check_reobservation'
      ? [
          ...new Set(
            request.impact.affected_resources.map((res) =>
              res.startsWith('check-target:') ? 'check-target:*' : res,
            ),
          ),
        ]
      : [...request.impact.affected_resources]

  const defaultScope: ProjectDecision['scope'] = {
    decision_kinds: [request.kind],
    actions: [request.action_category],
    resource_selectors: defaultResourceSelectors,
    environments: [request.impact.environment],
    reversibilities: [request.impact.reversibility],
    ...(polarity === 'exclude' ? { polarity: 'exclude' as const } : {}),
  }
  let resolvedScope = defaultScope
  if (input.scope !== undefined) {
    const checkedScope = validateNoScopeWidening(input.scope, request, polarity)
    if (!checkedScope.ok) return checkedScope
    resolvedScope = checkedScope.value
  }

  const validFrom = input.validFrom ?? input.now
  if (parseDecisionTimestamp(validFrom) === null) {
    return err(makeError('SCHEMA_VIOLATION', 'valid_from 非法'))
  }
  if (input.validUntil !== undefined && parseDecisionTimestamp(input.validUntil) === null) {
    return err(makeError('SCHEMA_VIOLATION', 'valid_until 非法'))
  }

  await lockDecisionScope(c, request.project_id)

  const sourceRef = `managed-decision-resolution:${request.id}:${request.revision}`
  const existing = await c.query<{ body: ProjectDecision }>(
    `SELECT ${DECISION_JSON}
     WHERE d.project_id=$1 AND d.source_ref=$2
     ORDER BY d.version DESC LIMIT 1`,
    [request.project_id, sourceRef],
  )
  const existingDecision = existing.rows[0]?.body
  if (existingDecision !== undefined) {
    if (
      existingDecision.decision_key === input.decisionKey &&
      (existingDecision.scope.polarity ?? 'select') === polarity &&
      existingDecision.selected_option_id === targetOptionId
    ) {
      return ok(existingDecision)
    }
    return err(makeError('CONFLICT', '该人工答案已提升为另一条项目决定，如需变更请执行替代或撤销'))
  }

  const versionRow = await c.query<{ version: number }>(
    `SELECT COALESCE(MAX(version),0)+1 AS version
     FROM managed_project_decision
     WHERE project_id=$1 AND decision_key=$2`,
    [request.project_id, input.decisionKey],
  )
  const statement =
    input.statement?.trim() ||
    (polarity === 'exclude' ? `排除选项：${targetOption.text}` : resRow.answer)
  if (statement.length > 16000) {
    return err(makeError('SCHEMA_VIOLATION', '项目规则 statement 不能超过 16000 字符'))
  }
  const normalizedOptions = request.options.slice(0, 12).map((opt) => ({
    id: opt.id,
    text: opt.text,
    ...(opt.control_effect === undefined ? {} : { control_effect: opt.control_effect }),
  }))
  if (!normalizedOptions.some((opt) => opt.id === targetOptionId)) {
    return err(makeError('SCHEMA_VIOLATION', '目标选项超出项目决定允许保存的选项列表'))
  }

  const decision: ProjectDecision = {
    schema_version: '1.0',
    id: randomUUID(),
    project_id: request.project_id,
    decision_key: input.decisionKey,
    version: versionRow.rows[0]?.version ?? 1,
    statement,
    selected_option_id: targetOptionId,
    options: normalizedOptions as unknown as ProjectDecision['options'],
    scope: resolvedScope,
    source_type: 'owner_confirmed',
    source_ref: sourceRef,
    created_by: actorTrimmed,
    valid_from: validFrom,
    ...(input.validUntil === undefined ? {} : { valid_until: input.validUntil }),
    ...(input.supersedesId === undefined ? {} : { supersedes_id: input.supersedesId }),
    created_at: input.now,
  }
  const checked = validateProjectDecision(decision)
  if (!checked.ok) return checked
  await recordProjectDecisionInTx(c, decision)
  return ok(decision)
}

export {
  type DecisionOptionControlEffect,
  type DecisionOptionLike,
  decisionContinues,
  isStopDecisionOption,
  optionContinues,
} from './decision-applicability.js'
