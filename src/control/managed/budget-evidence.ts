import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ManagedTicketStageRecord, ManagedTicketTask } from '../../contracts/managed.js'
import type { Usage } from '../../contracts/types.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  hasExplicitOwnerBudgetCap,
  type OwnerBudgetGateResult,
  type RepoOwnerBudgetCaps,
} from './adaptive-rescue-policy.js'
import type { VerifiedObservedFact } from './decision-acceptor.js'
import { verifyStageEvidenceRecord } from './execution-identity.js'

export interface TaskBudgetUsage {
  readonly attempts: number
  readonly tokens: number | null
  readonly cost_usd: number | null
}

export interface RootWorkflowBudgetUsage {
  readonly rootWorkflowId: string | null
  readonly knownCostUsd: number
  readonly hasObservableCost: boolean
  readonly hasUnobservableCost: boolean
  readonly costUsd: number | null
  readonly knownTokens: number
  readonly hasObservableTokens: boolean
  readonly hasUnobservableTokens: boolean
  readonly tokens: number | null
  readonly knownAttempts: number
  readonly activeReservedCostUsd: number
  readonly activeReservedTokens: number
  readonly activeReservationCount: number
  readonly expiredReservationCount: number
  readonly observedSampleCostUsd: number | null
  readonly observedSampleTokens: number | null
  readonly ownerHardDeadlineAt: string | null
}

const SHA256 = /^[a-f0-9]{64}$/
const GIT_SHA = /^[a-f0-9]{40}$/

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function hasOpenFindings(result: unknown): boolean {
  const review = objectRecord(objectRecord(result)?.review)
  const findings = review?.findings
  if (!Array.isArray(findings)) return true
  return findings.some((entry) => {
    const item = objectRecord(entry)
    return item !== null && item.disposition !== 'dismissed' && item.disposition !== 'fixed'
  })
}

export async function readTaskBudgetUsage(c: PoolClient, taskId: string): Promise<TaskBudgetUsage> {
  const taskRow = (
    await c.query<{ attempts: number }>('SELECT attempts FROM managed_ticket_task WHERE id=$1', [
      taskId,
    ])
  ).rows[0]
  if (taskRow === undefined) {
    return { attempts: 0, tokens: null, cost_usd: null }
  }
  const stages = await c.query<{ status: string; error: string | null; usage: unknown }>(
    'SELECT status, error, usage FROM managed_ticket_stage WHERE task_id=$1',
    [taskId],
  )
  let totalTokens = 0
  let totalCostUsd = 0
  let tokensAvailable = true
  let costAvailable = true
  for (const row of stages.rows) {
    const usage = objectRecord(row.usage)
    if (usage === null || Object.keys(usage).length === 0) {
      if (
        row.status === 'RUNNING' ||
        row.status === 'REUSED' ||
        (row.status === 'FAILED' && row.error === 'owner lease expired')
      ) {
        continue
      }
      tokensAvailable = false
      costAvailable = false
      continue
    }
    const typed = usage as Partial<Usage>
    if (
      row.status === 'FAILED' &&
      typeof row.error === 'string' &&
      (row.error === 'HARNESS_UNAVAILABLE' ||
        row.error === 'owner lease expired' ||
        row.error.startsWith('SUPERSEDED_BY_')) &&
      typed.tokens_in === null &&
      typed.tokens_out === null &&
      typed.cost_usd === null
    ) {
      continue
    }
    const hasValidTokenCounts =
      typeof typed.tokens_in === 'number' &&
      Number.isFinite(typed.tokens_in) &&
      typed.tokens_in >= 0 &&
      typeof typed.tokens_out === 'number' &&
      Number.isFinite(typed.tokens_out) &&
      typed.tokens_out >= 0
    if (hasValidTokenCounts) {
      totalTokens += (typed.tokens_in ?? 0) + (typed.tokens_out ?? 0)
    } else {
      tokensAvailable = false
    }
    if (
      typeof typed.cost_usd === 'number' &&
      Number.isFinite(typed.cost_usd) &&
      typed.cost_usd >= 0 &&
      typed.cost_basis !== 'unavailable'
    ) {
      totalCostUsd += typed.cost_usd
    } else {
      costAvailable = false
    }
  }
  return {
    attempts: Number(taskRow.attempts),
    tokens: tokensAvailable ? totalTokens : null,
    cost_usd: costAvailable ? Number(totalCostUsd.toFixed(6)) : null,
  }
}

interface UsageAccumulator {
  knownTokens: number
  hasObservableTokens: boolean
  hasUnobservableTokens: boolean
  knownCostUsd: number
  hasObservableCost: boolean
  hasUnobservableCost: boolean
}

function createUsageAccumulator(): UsageAccumulator {
  return {
    knownTokens: 0,
    hasObservableTokens: false,
    hasUnobservableTokens: false,
    knownCostUsd: 0,
    hasObservableCost: false,
    hasUnobservableCost: false,
  }
}

function accumulateStageUsage(
  acc: UsageAccumulator,
  row: { readonly status?: string; readonly error?: string | null; readonly usage: unknown },
  options: { readonly isStageRow: boolean },
): void {
  const usage = objectRecord(row.usage)
  if (usage === null || Object.keys(usage).length === 0) {
    if (
      options.isStageRow &&
      (row.status === 'RUNNING' ||
        row.status === 'REUSED' ||
        (row.status === 'FAILED' && row.error === 'owner lease expired'))
    ) {
      return
    }
    acc.hasUnobservableTokens = true
    acc.hasUnobservableCost = true
    return
  }
  const typed = usage as Partial<Usage>
  if (
    options.isStageRow &&
    row.status === 'FAILED' &&
    typeof row.error === 'string' &&
    (row.error === 'HARNESS_UNAVAILABLE' ||
      row.error === 'owner lease expired' ||
      row.error.startsWith('SUPERSEDED_BY_')) &&
    typed.tokens_in === null &&
    typed.tokens_out === null &&
    typed.cost_usd === null
  ) {
    return
  }
  const hasValidTokenCounts =
    typeof typed.tokens_in === 'number' &&
    Number.isFinite(typed.tokens_in) &&
    typed.tokens_in >= 0 &&
    typeof typed.tokens_out === 'number' &&
    Number.isFinite(typed.tokens_out) &&
    typed.tokens_out >= 0
  if (hasValidTokenCounts) {
    acc.knownTokens += (typed.tokens_in ?? 0) + (typed.tokens_out ?? 0)
    acc.hasObservableTokens = true
  } else {
    acc.hasUnobservableTokens = true
  }
  if (
    typeof typed.cost_usd === 'number' &&
    Number.isFinite(typed.cost_usd) &&
    typed.cost_usd >= 0 &&
    typed.cost_basis !== 'unavailable'
  ) {
    acc.knownCostUsd += typed.cost_usd
    acc.hasObservableCost = true
  } else {
    acc.hasUnobservableCost = true
  }
}

/** 从任意任务或工作流向上追溯至原始根工作流 ID；独立任务无所属工作流时返回 `null`。 */
export async function resolveRootWorkflowIdInTx(
  c: PoolClient,
  input: { readonly taskId?: string; readonly workflowId?: string },
): Promise<string | null> {
  let anchorWorkflowId = input.workflowId ?? null
  if (anchorWorkflowId === null && input.taskId !== undefined) {
    const bound = (
      await c.query<{ workflow_id: string }>(
        `SELECT workflow_id
         FROM managed_workflow_node
         WHERE ticket_task_id=$1
         ORDER BY updated_at DESC, graph_version DESC
         LIMIT 1`,
        [input.taskId],
      )
    ).rows[0]
    anchorWorkflowId = bound?.workflow_id ?? null
  }
  if (anchorWorkflowId === null) return null

  const rootRow = (
    await c.query<{ id: string }>(
      `WITH RECURSIVE up(id, depth) AS (
         SELECT $1::uuid, 0
         UNION
         SELECT (b.payload->>'parentWorkflowId')::uuid, u.depth + 1
         FROM up u
         JOIN managed_workflow_event b
           ON b.workflow_id = u.id
          AND b.type = 'ManagedWorkflowBound'
          AND NULLIF(b.payload->>'parentWorkflowId', '') IS NOT NULL
         WHERE u.depth < 32
       )
       SELECT id FROM up ORDER BY depth DESC LIMIT 1`,
      [anchorWorkflowId],
    )
  ).rows[0]
  return rootRow?.id ?? anchorWorkflowId
}

/** 读取项目全部委托策略版本（与 policy-store 同一列投影，供预算门禁在控制面事务内评估）。 */
export async function readRepoDelegationPoliciesInTx(
  c: PoolClient,
  projectId: string,
): Promise<readonly DelegationPolicyVersion[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT jsonb_strip_nulls(to_jsonb(p)) AS body
     FROM (
       SELECT id, '1.0'::text AS schema_version, policy_id, version, project_id,
              approved_by_owner, approved_at, valid_from, valid_until, rules,
              supersedes_id, superseded_by, revoked_at, revoked_by,
              revocation_reason, created_at
       FROM managed_delegation_policy
     ) p
     WHERE p.project_id=$1
     ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

/** 汇总原始根工作流及其全部拆票/扩圈子工作流、救援与重规划累计消耗（跨重试/重启/换模型不清零）。 */
export async function readRootWorkflowBudgetUsageInTx(
  c: PoolClient,
  input: { readonly taskId?: string; readonly workflowId?: string; readonly now?: string },
): Promise<RootWorkflowBudgetUsage> {
  const nowIso = input.now ?? new Date().toISOString()
  const nowMs = Date.parse(nowIso)
  const rootWorkflowId = await resolveRootWorkflowIdInTx(c, input)
  let workflowIds: string[] = []
  const taskIdSet = new Set<string>()
  if (input.taskId !== undefined) taskIdSet.add(input.taskId)

  if (rootWorkflowId !== null) {
    const wfRows = await c.query<{ id: string }>(
      `WITH RECURSIVE family(id, depth) AS (
         SELECT $1::uuid, 0
         UNION
         SELECT b.workflow_id, f.depth + 1
         FROM family f
         JOIN managed_workflow_event b
           ON b.type = 'ManagedWorkflowBound'
          AND b.payload->>'parentWorkflowId' = f.id::text
         WHERE f.depth < 32
       )
       SELECT DISTINCT id FROM family`,
      [rootWorkflowId],
    )
    workflowIds = wfRows.rows.map((r) => r.id)
    if (workflowIds.length > 0) {
      const nodeTaskRows = await c.query<{ ticket_task_id: string }>(
        `SELECT DISTINCT ticket_task_id
         FROM managed_workflow_node
         WHERE workflow_id = ANY($1::uuid[])
           AND ticket_task_id IS NOT NULL`,
        [workflowIds],
      )
      for (const row of nodeTaskRows.rows) {
        taskIdSet.add(row.ticket_task_id)
      }
    }
  }

  const acc = createUsageAccumulator()
  const taskIds = [...taskIdSet]
  let knownAttempts = 0
  let ownerHardDeadlineAt: string | null = null
  let ownerHardDeadlineMs = Number.POSITIVE_INFINITY
  const liveTaskLeases = new Map<string, string>()

  let maxStageCostSample: number | null = null
  let maxStageTokenSample: number | null = null
  let maxOtherCostSample: number | null = null
  let maxOtherTokenSample: number | null = null

  const trackSample = (usage: unknown, isStage: boolean) => {
    const rec = objectRecord(usage)
    if (rec === null) return
    const typed = rec as Partial<Usage>
    if (
      typeof typed.cost_usd === 'number' &&
      Number.isFinite(typed.cost_usd) &&
      typed.cost_usd > 0 &&
      typed.cost_basis !== 'unavailable'
    ) {
      if (isStage) {
        maxStageCostSample =
          maxStageCostSample === null
            ? typed.cost_usd
            : Math.max(maxStageCostSample, typed.cost_usd)
      } else {
        maxOtherCostSample =
          maxOtherCostSample === null
            ? typed.cost_usd
            : Math.max(maxOtherCostSample, typed.cost_usd)
      }
    }
    if (
      typeof typed.tokens_in === 'number' &&
      Number.isFinite(typed.tokens_in) &&
      typed.tokens_in >= 0 &&
      typeof typed.tokens_out === 'number' &&
      Number.isFinite(typed.tokens_out) &&
      typed.tokens_out >= 0
    ) {
      const total = typed.tokens_in + typed.tokens_out
      if (total > 0) {
        if (isStage) {
          maxStageTokenSample =
            maxStageTokenSample === null ? total : Math.max(maxStageTokenSample, total)
        } else {
          maxOtherTokenSample =
            maxOtherTokenSample === null ? total : Math.max(maxOtherTokenSample, total)
        }
      }
    }
  }

  const reservationEvents: Array<{
    readonly type: string
    readonly payload: Record<string, unknown>
    readonly taskId?: string
    readonly workflowId?: string
  }> = []

  if (taskIds.length > 0) {
    const taskMetaRows = await c.query<{
      id: string
      status: string
      attempts: number
      lease_token: string | null
      lease_until: Date | string | null
      handoff: unknown
    }>(
      `SELECT id, status, attempts, lease_token, lease_until, handoff
       FROM managed_ticket_task
       WHERE id = ANY($1::uuid[])`,
      [taskIds],
    )
    for (const row of taskMetaRows.rows) {
      knownAttempts += Number(row.attempts ?? 0)
      const leaseUntilMs =
        row.lease_until instanceof Date
          ? row.lease_until.getTime()
          : typeof row.lease_until === 'string'
            ? Date.parse(row.lease_until)
            : Number.NaN
      const leaseAlive =
        row.status === 'RUNNING' &&
        typeof row.lease_token === 'string' &&
        (!Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs)
      if (leaseAlive && row.lease_token !== null) {
        liveTaskLeases.set(row.id, row.lease_token)
      }
      const handoffObj = objectRecord(row.handoff)
      const rawDeadline =
        typeof handoffObj?.owner_hard_deadline_at === 'string'
          ? handoffObj.owner_hard_deadline_at.trim()
          : ''
      if (rawDeadline !== '') {
        const ms = Date.parse(rawDeadline)
        if (Number.isFinite(ms) && ms < ownerHardDeadlineMs) {
          ownerHardDeadlineMs = ms
          ownerHardDeadlineAt = rawDeadline
        }
      }
    }

    const stageRows = await c.query<{ status: string; error: string | null; usage: unknown }>(
      `SELECT status, error, usage
       FROM managed_ticket_stage
       WHERE task_id = ANY($1::uuid[])`,
      [taskIds],
    )
    for (const row of stageRows.rows) {
      accumulateStageUsage(acc, row, { isStageRow: true })
      if (row.status === 'SUCCEEDED' || row.status === 'FAILED' || row.status === 'MUST_STOP') {
        trackSample(row.usage, true)
      }
    }
    const decisionUsageRows = await c.query<{ usage: unknown }>(
      `SELECT payload->'usage' AS usage
       FROM managed_ticket_event
       WHERE task_id = ANY($1::uuid[])
         AND (
           type = 'ManagedSupervisorUsageRecorded'
           OR type IN ('ManagedTicketDecisionDelegated', 'ManagedTicketDecisionEscalated', 'ManagedTicketTianwenUnavailable')
         )
         AND payload ? 'usage'`,
      [taskIds],
    )
    for (const row of decisionUsageRows.rows) {
      accumulateStageUsage(acc, { usage: row.usage }, { isStageRow: false })
      trackSample(row.usage, false)
    }

    const ticketBudgetEvRows = await c.query<{
      task_id: string
      type: string
      payload: unknown
    }>(
      `SELECT task_id, type, payload
       FROM managed_ticket_event
       WHERE task_id = ANY($1::uuid[])
         AND type IN ('ManagedBudgetReserved', 'ManagedBudgetSettled')
       ORDER BY seq ASC`,
      [taskIds],
    )
    for (const row of ticketBudgetEvRows.rows) {
      const payload = objectRecord(row.payload)
      if (payload !== null) {
        reservationEvents.push({ type: row.type, payload, taskId: row.task_id })
      }
    }
  }

  const liveWorkflowLeases = new Map<string, string>()
  if (workflowIds.length > 0) {
    const wfMetaRows = await c.query<{
      id: string
      status: string
      lease_token: string | null
      lease_until: Date | string | null
    }>(
      `SELECT id, status, lease_token, lease_until
       FROM managed_workflow
       WHERE id = ANY($1::uuid[])`,
      [workflowIds],
    )
    for (const row of wfMetaRows.rows) {
      const leaseUntilMs =
        row.lease_until instanceof Date
          ? row.lease_until.getTime()
          : typeof row.lease_until === 'string'
            ? Date.parse(row.lease_until)
            : Number.NaN
      if (
        row.status === 'ROUTING' &&
        typeof row.lease_token === 'string' &&
        (!Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs)
      ) {
        liveWorkflowLeases.set(row.id, row.lease_token)
      }
    }

    const planUsageRows = await c.query<{ usage: unknown }>(
      `SELECT payload->'usage' AS usage
       FROM managed_workflow_event
       WHERE workflow_id = ANY($1::uuid[])
         AND (
           type = 'ManagedWorkflowPlanned'
           OR (type = 'ManagedWorkflowStatusChanged' AND payload->>'action' IN ('plan_rejected', 'plan_failed'))
         )
         AND payload ? 'usage'`,
      [workflowIds],
    )
    for (const row of planUsageRows.rows) {
      accumulateStageUsage(acc, { usage: row.usage }, { isStageRow: false })
      trackSample(row.usage, false)
    }

    const wfBudgetEvRows = await c.query<{
      workflow_id: string
      type: string
      payload: unknown
    }>(
      `SELECT workflow_id, type, payload
       FROM managed_workflow_event
       WHERE workflow_id = ANY($1::uuid[])
         AND type IN ('ManagedBudgetReserved', 'ManagedBudgetSettled')
       ORDER BY seq ASC`,
      [workflowIds],
    )
    for (const row of wfBudgetEvRows.rows) {
      const payload = objectRecord(row.payload)
      if (payload !== null) {
        reservationEvents.push({ type: row.type, payload, workflowId: row.workflow_id })
      }
    }
  }

  const settledIds = new Set<string>()
  for (const ev of reservationEvents) {
    if (ev.type === 'ManagedBudgetSettled' && typeof ev.payload.reservationId === 'string') {
      settledIds.add(ev.payload.reservationId)
    }
  }

  let activeReservedCostUsd = 0
  let activeReservedTokens = 0
  let activeReservationCount = 0
  let expiredReservationCount = 0

  for (const ev of reservationEvents) {
    if (ev.type !== 'ManagedBudgetReserved') continue
    const reservationId =
      typeof ev.payload.reservationId === 'string' ? ev.payload.reservationId : null
    if (reservationId === null || settledIds.has(reservationId)) continue

    const expiresAt = typeof ev.payload.expiresAt === 'string' ? ev.payload.expiresAt : ''
    const expiresMs = Date.parse(expiresAt)
    if (Number.isFinite(nowMs) && (!Number.isFinite(expiresMs) || expiresMs <= nowMs)) {
      expiredReservationCount += 1
      continue
    }

    const consumer = typeof ev.payload.consumer === 'string' ? ev.payload.consumer : ''
    const leaseToken = typeof ev.payload.leaseToken === 'string' ? ev.payload.leaseToken : null
    if (consumer === 'ticket_stage' && ev.taskId !== undefined && leaseToken !== null) {
      if (liveTaskLeases.get(ev.taskId) !== leaseToken) {
        expiredReservationCount += 1
        continue
      }
    }
    if (consumer === 'workflow_plan' && ev.workflowId !== undefined && leaseToken !== null) {
      if (liveWorkflowLeases.get(ev.workflowId) !== leaseToken) {
        expiredReservationCount += 1
        continue
      }
    }

    const holdCost =
      typeof ev.payload.holdCostUsd === 'number' &&
      Number.isFinite(ev.payload.holdCostUsd) &&
      ev.payload.holdCostUsd > 0
        ? ev.payload.holdCostUsd
        : 0
    const holdTokens =
      typeof ev.payload.holdTokens === 'number' &&
      Number.isFinite(ev.payload.holdTokens) &&
      ev.payload.holdTokens > 0
        ? Math.trunc(ev.payload.holdTokens)
        : 0
    activeReservedCostUsd = Number((activeReservedCostUsd + holdCost).toFixed(6))
    activeReservedTokens += holdTokens
    activeReservationCount += 1
  }

  const knownCostUsd = Number(acc.knownCostUsd.toFixed(6))
  return {
    rootWorkflowId,
    knownCostUsd,
    hasObservableCost: acc.hasObservableCost,
    hasUnobservableCost: acc.hasUnobservableCost,
    costUsd: acc.hasUnobservableCost ? null : knownCostUsd,
    knownTokens: acc.knownTokens,
    hasObservableTokens: acc.hasObservableTokens,
    hasUnobservableTokens: acc.hasUnobservableTokens,
    tokens: acc.hasUnobservableTokens ? null : acc.knownTokens,
    knownAttempts,
    activeReservedCostUsd,
    activeReservedTokens,
    activeReservationCount,
    expiredReservationCount,
    observedSampleCostUsd: maxStageCostSample ?? maxOtherCostSample,
    observedSampleTokens: maxStageTokenSample ?? maxOtherTokenSample,
    ownerHardDeadlineAt,
  }
}

export type RootBudgetReservationResult =
  | {
      readonly kind: 'unbounded'
      readonly reservationId: null
      readonly usage: RootWorkflowBudgetUsage
      readonly caps: RepoOwnerBudgetCaps
    }
  | {
      readonly kind: 'reserved'
      readonly reservationId: string
      readonly holdCostUsd: number
      readonly holdTokens: number
      readonly expiresAt: string
      readonly usage: RootWorkflowBudgetUsage
      readonly caps: RepoOwnerBudgetCaps
    }
  | {
      readonly kind: 'exhausted'
      readonly gate: Extract<OwnerBudgetGateResult, { exhausted: true }>
      readonly usage: RootWorkflowBudgetUsage
      readonly caps: RepoOwnerBudgetCaps
    }
  | {
      readonly kind: 'deferred_in_flight'
      readonly reason: string
      readonly usage: RootWorkflowBudgetUsage
      readonly caps: RepoOwnerBudgetCaps
    }
  | {
      readonly kind: 'policy_revoked'
      readonly reason: string
      readonly usage: RootWorkflowBudgetUsage
      readonly caps: RepoOwnerBudgetCaps
    }

function computeDispatchHoldAmounts(input: {
  readonly caps: RepoOwnerBudgetCaps
  readonly usage: RootWorkflowBudgetUsage
  readonly defaultCostHoldUsd?: number
  readonly defaultTokensHold?: number
}): { readonly holdCostUsd: number; readonly holdTokens: number } {
  const { caps, usage } = input
  let holdCostUsd = 0
  if (caps.maxCostUsd !== null && caps.maxCostUsd > 0) {
    const baselineCostHold =
      input.defaultCostHoldUsd !== undefined && input.defaultCostHoldUsd > 0
        ? input.defaultCostHoldUsd
        : usage.observedSampleCostUsd !== null
          ? usage.observedSampleCostUsd
          : Number(Math.min(0.25, Math.max(0.01, caps.maxCostUsd / 4)).toFixed(6))
    const remainingCost = Math.max(
      0,
      Number((caps.maxCostUsd - usage.knownCostUsd - usage.activeReservedCostUsd).toFixed(6)),
    )
    // 若无在途竞争且单次样本仅略高于尾款，保留剩余尾款预留以免最后一次串行调用死锁；有并发预留时严格按基准单价扣减防超发
    holdCostUsd =
      usage.activeReservationCount === 0 && remainingCost > 0
        ? Number(Math.min(baselineCostHold, remainingCost).toFixed(6))
        : Number(Math.min(baselineCostHold, caps.maxCostUsd).toFixed(6))
  }

  let holdTokens = 0
  if (caps.maxTokens !== null && caps.maxTokens > 0) {
    const baselineTokenHold =
      input.defaultTokensHold !== undefined && input.defaultTokensHold > 0
        ? Math.trunc(input.defaultTokensHold)
        : usage.observedSampleTokens !== null
          ? usage.observedSampleTokens
          : Math.min(20_000, Math.max(100, Math.ceil(caps.maxTokens / 4)))
    const remainingTokens = Math.max(
      0,
      caps.maxTokens - usage.knownTokens - usage.activeReservedTokens,
    )
    holdTokens =
      usage.activeReservationCount === 0 && remainingTokens > 0
        ? Math.min(baselineTokenHold, remainingTokens)
        : Math.min(baselineTokenHold, caps.maxTokens)
  }

  return { holdCostUsd, holdTokens }
}

/**
 * 派发前在控制面事务内按根工作流串行预留预算（不新增数据表，复用既有事件表记录）：
 * - 先校验已结算消耗、未知用量（禁止记零）、显式 max_attempts 与 owner_hard_deadline_at；
 * - 若有在途并发预留导致叠加当前预留将超限，返回 `deferred_in_flight` 暂缓并发竞争者，绝不误停或超额放行；
 * - 未配置任何所有者硬上限时返回 `unbounded`（零额外预留事件开销）。
 */
export async function reserveRootDispatchBudgetInTx(
  c: PoolClient,
  input: {
    readonly taskId?: string
    readonly workflowId?: string
    readonly repoId: string
    readonly consumer: 'ticket_stage' | 'workflow_plan' | 'tianwen_decision'
    readonly leaseToken: string
    readonly leaseSeconds: number
    readonly now: string
    readonly checkRevocation?: boolean
    readonly defaultCostHoldUsd?: number
    readonly defaultTokensHold?: number
  },
): Promise<RootBudgetReservationResult> {
  const rootWfId = await resolveRootWorkflowIdInTx(c, {
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.workflowId === undefined ? {} : { workflowId: input.workflowId }),
  })
  const lockKey = rootWfId ?? input.workflowId ?? input.taskId ?? input.repoId
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`owner_budget:${lockKey}`])

  const policies = await readRepoDelegationPoliciesInTx(c, input.repoId)
  const usage = await readRootWorkflowBudgetUsageInTx(c, {
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.workflowId === undefined ? {} : { workflowId: input.workflowId }),
    now: input.now,
  })
  const caps = deriveRepoOwnerBudgetCaps(policies, input.now, {
    hardDeadlineAt: usage.ownerHardDeadlineAt,
  })

  if (input.checkRevocation === true && caps.budgetedPolicyRevokedWithoutActive === true) {
    return {
      kind: 'policy_revoked',
      reason: '委托策略已被所有者撤销且无有效替代版本，停止自动派发并等待人工确认',
      usage,
      caps,
    }
  }

  const gate = evaluateOwnerBudgetGate(caps, usage, input.now)
  if (gate.exhausted) {
    return { kind: 'exhausted', gate, usage, caps }
  }

  if (!hasExplicitOwnerBudgetCap(caps)) {
    return { kind: 'unbounded', reservationId: null, usage, caps }
  }

  const { holdCostUsd, holdTokens } = computeDispatchHoldAmounts({
    caps,
    usage,
    ...(input.defaultCostHoldUsd === undefined
      ? {}
      : { defaultCostHoldUsd: input.defaultCostHoldUsd }),
    ...(input.defaultTokensHold === undefined
      ? {}
      : { defaultTokensHold: input.defaultTokensHold }),
  })

  if (usage.activeReservationCount > 0) {
    const projectedCost = Number(
      (usage.knownCostUsd + usage.activeReservedCostUsd + holdCostUsd).toFixed(6),
    )
    if (caps.maxCostUsd !== null && caps.maxCostUsd > 0 && projectedCost > caps.maxCostUsd) {
      return {
        kind: 'deferred_in_flight',
        reason: `根工作流在途预留 $${usage.activeReservedCostUsd.toFixed(4)} + 已知花费 $${usage.knownCostUsd.toFixed(4)} + 本次预留 $${holdCostUsd.toFixed(4)} 将超出上限 $${caps.maxCostUsd.toFixed(4)}，暂缓并发派发`,
        usage,
        caps,
      }
    }
    const projectedTokens = usage.knownTokens + usage.activeReservedTokens + holdTokens
    if (caps.maxTokens !== null && caps.maxTokens > 0 && projectedTokens > caps.maxTokens) {
      return {
        kind: 'deferred_in_flight',
        reason: `根工作流在途预留 token ${usage.activeReservedTokens} + 已知 token ${usage.knownTokens} + 本次预留 ${holdTokens} 将超出上限 ${caps.maxTokens}，暂缓并发派发`,
        usage,
        caps,
      }
    }
  }

  const reservationId = randomUUID()
  const nowMs = Date.parse(input.now)
  const expiresAt = new Date(
    (Number.isFinite(nowMs) ? nowMs : Date.now()) + Math.max(1, input.leaseSeconds) * 1000,
  ).toISOString()
  const eventPayload = {
    reservationId,
    rootWorkflowId: usage.rootWorkflowId,
    consumer: input.consumer,
    leaseToken: input.leaseToken,
    holdCostUsd,
    holdTokens,
    expiresAt,
  }
  if (input.taskId !== undefined) {
    await c.query(
      `INSERT INTO managed_ticket_event(task_id, type, payload) VALUES($1, 'ManagedBudgetReserved', $2::jsonb)`,
      [input.taskId, JSON.stringify(eventPayload)],
    )
  } else if (input.workflowId !== undefined) {
    await c.query(
      `INSERT INTO managed_workflow_event(workflow_id, type, payload) VALUES($1, 'ManagedBudgetReserved', $2::jsonb)`,
      [input.workflowId, JSON.stringify(eventPayload)],
    )
  }

  return {
    kind: 'reserved',
    reservationId,
    holdCostUsd,
    holdTokens,
    expiresAt,
    usage,
    caps,
  }
}

/** 幂等结算并释放指定派发预留（无预留 ID 时直接返回）。 */
export async function settleRootDispatchBudgetInTx(
  c: PoolClient,
  input: {
    readonly reservationId?: string | null
    readonly leaseToken?: string | null
    readonly taskId?: string
    readonly workflowId?: string
    readonly outcome: string
    readonly settledAt?: string
  },
): Promise<void> {
  const settledAt = input.settledAt ?? new Date().toISOString()
  if (input.taskId !== undefined) {
    if (input.reservationId !== undefined && input.reservationId !== null) {
      await c.query(
        `INSERT INTO managed_ticket_event(task_id, type, payload)
         SELECT $1, 'ManagedBudgetSettled', $2::jsonb
         WHERE NOT EXISTS (
           SELECT 1 FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedBudgetSettled' AND payload->>'reservationId'=$3
         )`,
        [
          input.taskId,
          JSON.stringify({
            reservationId: input.reservationId,
            outcome: input.outcome,
            settledAt,
          }),
          input.reservationId,
        ],
      )
      return
    }
    if (input.leaseToken !== undefined && input.leaseToken !== null) {
      await c.query(
        `INSERT INTO managed_ticket_event(task_id, type, payload)
         SELECT $1, 'ManagedBudgetSettled',
                jsonb_build_object(
                  'reservationId', r.payload->>'reservationId',
                  'outcome', $3::text,
                  'settledAt', $4::text
                )
         FROM managed_ticket_event r
         WHERE r.task_id=$1
           AND r.type='ManagedBudgetReserved'
           AND r.payload->>'leaseToken'=$2
           AND NOT EXISTS (
             SELECT 1 FROM managed_ticket_event s
             WHERE s.task_id=$1
               AND s.type='ManagedBudgetSettled'
               AND s.payload->>'reservationId' = r.payload->>'reservationId'
           )`,
        [input.taskId, input.leaseToken, input.outcome, settledAt],
      )
    }
    return
  }

  if (input.workflowId !== undefined && input.reservationId) {
    await c.query(
      `INSERT INTO managed_workflow_event(workflow_id, type, payload)
       SELECT $1, 'ManagedBudgetSettled', $2::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedBudgetSettled' AND payload->>'reservationId'=$3
       )`,
      [
        input.workflowId,
        JSON.stringify({
          reservationId: input.reservationId,
          outcome: input.outcome,
          settledAt,
        }),
        input.reservationId,
      ],
    )
  }
}

export async function readTaskAvailableEvidence(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly headSha?: string
    readonly diffDigest?: string
  },
): Promise<readonly string[]> {
  const tags = new Set<string>()
  if (input.diffDigest !== undefined && SHA256.test(input.diffDigest)) {
    tags.add('diff')
  }
  const taskRow = (
    await c.query<
      Pick<ManagedTicketTask, 'id' | 'package_digest' | 'baseline_commit' | 'control_generation'>
    >(
      `SELECT id, package_digest, baseline_commit, control_generation
       FROM managed_ticket_task
       WHERE id=$1`,
      [input.taskId],
    )
  ).rows[0]
  if (taskRow !== undefined) {
    const stages = await c.query<
      Pick<
        ManagedTicketStageRecord,
        | 'id'
        | 'task_id'
        | 'stage'
        | 'attempt'
        | 'status'
        | 'package_digest'
        | 'baseline_commit'
        | 'input_commit'
        | 'output_commit'
        | 'output_digest'
        | 'evidence_digest'
        | 'result'
        | 'evidence'
      >
    >(
      `SELECT id, task_id, stage, attempt, status, package_digest, baseline_commit,
              input_commit, output_commit, output_digest, evidence_digest, result, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1 AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC`,
      [input.taskId],
    )
    for (const row of stages.rows) {
      if (input.headSha !== undefined && row.output_commit !== input.headSha) continue
      const verified = verifyStageEvidenceRecord({
        record: row,
        task: taskRow,
        ...(input.headSha === undefined ? {} : { expectedOutputCommit: input.headSha }),
        ...(input.diffDigest === undefined ? {} : { expectedDiffDigest: input.diffDigest }),
      })
      if (!verified.ok) continue
      const git = objectRecord(objectRecord(row.evidence)?.git)
      if (typeof git?.diff_digest === 'string' && SHA256.test(git.diff_digest)) {
        tags.add('diff')
      }
      if (row.stage === 'verify') {
        tags.add('verify')
        tags.add('verification')
      } else if (row.stage === 'review' && !hasOpenFindings(row.result)) {
        tags.add('review')
      }
    }
  }
  const checks = await c.query<{
    required_checks: unknown
    evidence_digest: string | null
  }>(
    `SELECT required_checks, evidence_digest
     FROM managed_check_target
     WHERE task_id=$1
       AND ($2::text IS NULL OR head_sha=$2)
       AND status='READY'
       AND evidence_digest IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [input.taskId, input.headSha ?? null],
  )
  const checkTarget = checks.rows[0]
  if (checkTarget !== undefined && checkTarget.evidence_digest !== null) {
    tags.add('checks')
    tags.add('required_checks')
    if (Array.isArray(checkTarget.required_checks)) {
      for (const name of checkTarget.required_checks) {
        if (typeof name === 'string' && name.trim() !== '') tags.add(name)
      }
    }
  }
  return [...tags].sort()
}

export async function readTaskObservedFacts(
  c: PoolClient,
  taskId: string,
  projectId: string,
): Promise<readonly VerifiedObservedFact[]> {
  const rows = (
    await c.query<{
      id: string
      stage: string
      output_commit: string | null
      evidence_digest: string | null
      evidence: unknown
    }>(
      `SELECT id, stage, output_commit, evidence_digest, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1 AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC
       LIMIT 32`,
      [taskId],
    )
  ).rows
  const latestCommit =
    rows.find((row) => row.output_commit !== null && GIT_SHA.test(row.output_commit))
      ?.output_commit ?? null
  const facts: VerifiedObservedFact[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (
      row.output_commit === null ||
      !GIT_SHA.test(row.output_commit) ||
      row.evidence_digest === null ||
      !SHA256.test(row.evidence_digest)
    )
      continue
    const fresh = latestCommit !== null && row.output_commit === latestCommit
    const stageRef = `stage:${row.stage}:${row.id}@${row.evidence_digest}`
    if (!seen.has(stageRef)) {
      seen.add(stageRef)
      facts.push({
        ref: stageRef,
        commit_sha: row.output_commit,
        path: `stage/${row.stage}`,
        digest: row.evidence_digest,
        project_id: projectId,
        fresh,
      })
    }
    const git = objectRecord(objectRecord(row.evidence)?.git)
    const diffDigest = git?.diff_digest
    if (typeof diffDigest === 'string' && SHA256.test(diffDigest)) {
      const diffRef = `git:${row.output_commit}:diff@${diffDigest}`
      if (!seen.has(diffRef)) {
        seen.add(diffRef)
        facts.push({
          ref: diffRef,
          commit_sha: row.output_commit,
          path: 'git/diff',
          digest: diffDigest,
          project_id: projectId,
          fresh,
        })
      }
    }
  }
  return facts
}
