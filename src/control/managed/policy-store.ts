import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketStatus } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import type { DelegationPolicyVersion, ProjectDecision } from '../../generated/managed.js'
import { blockPendingActionsInTx } from './action-control.js'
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

const POLICY_JSON = `jsonb_strip_nulls(to_jsonb(p)) AS body, p.policy_id AS policy_key,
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

export async function currentPolicies(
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

export type DecisionOptionControlEffect = 'business_choice' | 'approve_once' | 'stop_and_wait'

export interface DecisionOptionLike {
  readonly text: string
  readonly control_effect?: DecisionOptionControlEffect | undefined
}

const LEGACY_STOP_OPTION_PATTERNS: readonly RegExp[] = [
  /^停止(?:$|并等待|并取消|并隔离|当前(?:工单|任务)|执行|工单|任务|[，,:：])/,
  /^取消(?:$|并停止|当前(?:任务|工单)|任务|工单)/,
  /^拒绝并(?:取消|关闭|停止)/,
  /^放弃并(?:停止|取消)/,
  /^终止(?:$|当前(?:任务|工单)|任务|工单|执行)/,
  /^(?:stop(?:\s+and\s+(?:wait|cancel)|\s+(?:task|ticket|execution))?|cancel(?:\s+(?:task|ticket|execution))?|reject(?:\s+and\s+(?:cancel|stop))?)(?:$|[.,:!(\s])/i,
]

/** 仅匹配明确的任务级停止/取消控制标签；避免误伤“停止支持旧格式/取消默认勾选/放弃旧接口”等业务选择。 */
export function isStopDecisionOption(text: string): boolean {
  const normalized = text.trim()
  if (normalized === '停止并等待人工处理' || normalized.startsWith('停止并等待人工处理（')) {
    return true
  }
  return LEGACY_STOP_OPTION_PATTERNS.some((pattern) => pattern.test(normalized))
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

/** 结合受控绑定的 `control_effect`（优先）与历史兼容回退，精确区分任务控制与普通业务选项。 */
export function optionContinues(option: DecisionOptionLike | string, mustStop: boolean): boolean {
  const text = typeof option === 'string' ? option : option.text
  const effect = typeof option === 'string' ? undefined : option.control_effect
  if (effect === 'stop_and_wait') return false
  if (effect === 'approve_once') return true
  if (effect === 'business_choice') {
    return !mustStop
  }
  if (isStopDecisionOption(text)) return false
  return mustStop ? isContinueDecisionOption(text) : true
}

/** 兼容入口：当仅有选项文本而无受控元数据时判定是否继续执行。 */
export function decisionContinues(text: string, mustStop: boolean): boolean {
  return optionContinues(text, mustStop)
}
