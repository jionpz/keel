/**
 * 天问决策执行与多模型故障转移共享运行器（#393）。
 *
 * 统一 `tianwen-supervisor.ts`（Step E）与 `ticket-tianwen.ts` 的 Execution Plane 调用环：
 * - 短租约周期续约（`renewWaitingHumanLease`）；
 * - 主/备授权诊断 profile 故障转移、冷却路由传递；
 * - 单轮有界 JSON / Schema 纠错重试与诊断反馈注入；
 * - 成本、用量与路由轨迹汇总。
 */

import { makeError, type Result } from '../../contracts/errors.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import { type Context, mergeUsage, type Usage, ZERO_USAGE } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import type { TianwenDecision } from '../../generated/managed.js'
import { validateTianwenDecision } from './decision-protocol.js'
import {
  classifyTianwenFailure,
  isTransientTianwenFailure,
  selectAuthorizedFailoverProfiles,
  type TianwenFailoverPolicy,
  withTianwenValidationFeedback,
} from './tianwen-failover-policy.js'

export async function renewWaitingHumanLease(
  taskId: string,
  attemptId: string,
  leaseSeconds: number,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const res = await c.query(
      `UPDATE managed_ticket_task
       SET lease_until = GREATEST(lease_until, clock_timestamp() + $3 * interval '1 second')
       WHERE id=$1 AND status='WAITING_HUMAN' AND lease_token=$2 AND lease_until > clock_timestamp()`,
      [taskId, attemptId, leaseSeconds],
    )
    return res.rowCount === 1
  })
}

export interface TianwenDecisionRunInput {
  readonly decide: ManagedTicketDecisionRunner
  readonly attemptId: string
  readonly taskId: string
  readonly repoId: string
  readonly workspacePath: string
  readonly context: Context
  readonly nowIso: string
  readonly allowedProfiles: readonly string[]
  readonly cooldownUntilByRoute?: Readonly<Record<string, string>>
  readonly priorCostUsd?: number
  readonly failoverPolicy: TianwenFailoverPolicy
  readonly enableLeaseRenewal?: boolean
  readonly feedbackSourceRef?: string
  readonly checkDecisionShape?: (decision: TianwenDecision) => Result<void>
}

export interface TianwenDecisionRunResult {
  readonly outcome: Awaited<ReturnType<ManagedTicketDecisionRunner>>
  readonly decision: TianwenDecision | null
  readonly validationErrorDetail: string | null
  readonly roundUsage: Usage
  readonly roundCostUsd: number
  readonly formatRetriesThisTurn: number
  readonly selectedRoute: string | undefined
  readonly switchedFrom: readonly string[]
  readonly failedRoutes: readonly string[]
  readonly latencyMs: number
}

export async function runTianwenDecisionWithFailover(
  input: TianwenDecisionRunInput,
): Promise<TianwenDecisionRunResult> {
  const roundStartMs = Date.now()
  const authorizedProfiles = selectAuthorizedFailoverProfiles({
    allowedProfiles: input.allowedProfiles,
    ...(input.cooldownUntilByRoute === undefined
      ? {}
      : { cooldownByRoute: input.cooldownUntilByRoute }),
    nowIso: input.nowIso,
  })
  const nowMs = Date.parse(input.nowIso)
  const cooldownRoutes = Object.entries(input.cooldownUntilByRoute ?? {})
    .filter(([, until]) => {
      const untilMs = Date.parse(until)
      return Number.isFinite(untilMs) && (!Number.isFinite(nowMs) || untilMs > nowMs)
    })
    .map(([route]) => route)

  const renewIntervalMs = Math.min(
    30_000,
    Math.max(1_000, Math.floor((input.failoverPolicy.leaseSeconds * 1_000) / 3)),
  )
  const renewTimer =
    input.enableLeaseRenewal === false
      ? null
      : setInterval(() => {
          void renewWaitingHumanLease(
            input.taskId,
            input.attemptId,
            input.failoverPolicy.leaseSeconds,
          ).catch(() => undefined)
        }, renewIntervalMs)
  renewTimer?.unref?.()

  let outcome: Awaited<ReturnType<ManagedTicketDecisionRunner>> = {
    ok: false,
    error: makeError('HARNESS_UNAVAILABLE', '未启动天问诊断'),
    usage: ZERO_USAGE,
  }
  let validatedDecision: ReturnType<typeof validateTianwenDecision> | null = null
  let roundUsage: Usage = ZERO_USAGE
  let roundCostUsd = 0
  let roundAttemptCount = 0
  let formatRetriesThisTurn = 0
  const switchedFromSet: string[] = []
  const failedRoutesSet: string[] = []
  let finalSelectedRoute: string | undefined
  const priorCostUsd = input.priorCostUsd ?? 0

  const invokeOnce = async (
    ctx: Context,
    opts: {
      readonly preferredProfiles: readonly string[]
      readonly formatAttempt?: number
    },
  ): Promise<Awaited<ReturnType<ManagedTicketDecisionRunner>>> => {
    const idx = roundAttemptCount++
    try {
      return await input.decide({
        attempt_id: idx === 0 ? input.attemptId : `${input.attemptId}-r${idx}`,
        task_id: input.taskId,
        repo_id: input.repoId,
        workspace_path: input.workspacePath,
        context: ctx,
        failover: {
          ...(opts.preferredProfiles.length > 0
            ? { preferred_profiles: opts.preferredProfiles }
            : {}),
          ...(cooldownRoutes.length > 0 ? { cooldown_routes: cooldownRoutes } : {}),
          ...(opts.formatAttempt === undefined ? {} : { format_attempt: opts.formatAttempt }),
        },
      })
    } catch (error) {
      return {
        ok: false,
        error: makeError(
          'HARNESS_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        ),
        usage: ZERO_USAGE,
      }
    }
  }

  const recordOutcome = (res: Awaited<ReturnType<ManagedTicketDecisionRunner>>) => {
    const u = res.ok ? res.value.usage : res.usage
    roundUsage = mergeUsage(roundUsage, u)
    roundCostUsd = roundUsage.cost_usd ?? 0
    const meta = res.ok ? res.value.route_meta : res.route_meta
    if (meta !== undefined) {
      finalSelectedRoute = meta.selected_route
      for (const s of meta.switched_from) {
        if (!switchedFromSet.includes(s)) switchedFromSet.push(s)
      }
      for (const att of meta.attempts) {
        if (!att.ok && !failedRoutesSet.includes(att.route)) failedRoutesSet.push(att.route)
      }
    }
  }

  try {
    let currentContext = input.context
    let profileCursor = 0
    let remainingProfiles = authorizedProfiles

    for (let guard = 0; guard < 16; guard++) {
      outcome = await invokeOnce(currentContext, {
        preferredProfiles: remainingProfiles,
        ...(formatRetriesThisTurn > 0 ? { formatAttempt: formatRetriesThisTurn } : {}),
      })
      recordOutcome(outcome)

      const withinCostCap = (costUsd: number): boolean =>
        input.failoverPolicy.maxCostUsd === null || costUsd < input.failoverPolicy.maxCostUsd

      if (outcome.ok) {
        const parsed = validateTianwenDecision(outcome.value.output)
        const shape = parsed.ok ? input.checkDecisionShape?.(parsed.value) : undefined
        validatedDecision = shape?.ok === false ? shape : parsed
        if (validatedDecision.ok) break

        const schemaFeedback = `上轮提案未通过 Schema 校验：${validatedDecision.error.detail}。请严格修正 JSON 字段后重新输出。`
        const projectedCost = priorCostUsd + roundCostUsd
        if (
          formatRetriesThisTurn < input.failoverPolicy.maxFormatRetriesPerTurn &&
          withinCostCap(projectedCost)
        ) {
          formatRetriesThisTurn++
          switchedFromSet.push(finalSelectedRoute ?? 'primary(schema_retry)')
          currentContext = withTianwenValidationFeedback(
            input.context,
            schemaFeedback,
            input.feedbackSourceRef,
          )
          continue
        }
        break
      }

      const category = classifyTianwenFailure(outcome.error)
      const hasRouteMeta = outcome.route_meta !== undefined
      const projectedCost = priorCostUsd + roundCostUsd

      if (
        !hasRouteMeta &&
        isTransientTianwenFailure(category) &&
        profileCursor < authorizedProfiles.length &&
        withinCostCap(projectedCost)
      ) {
        const nextProfile = authorizedProfiles[profileCursor++]
        if (nextProfile !== undefined) {
          const prevRoute =
            profileCursor === 1 ? 'primary' : (authorizedProfiles[profileCursor - 2] ?? 'primary')
          switchedFromSet.push(prevRoute)
          failedRoutesSet.push(prevRoute)
          remainingProfiles = [nextProfile]
          finalSelectedRoute = `profile:${nextProfile}`
          continue
        }
      }

      if (
        !hasRouteMeta &&
        category === 'format_or_schema_invalid' &&
        formatRetriesThisTurn < input.failoverPolicy.maxFormatRetriesPerTurn &&
        withinCostCap(projectedCost)
      ) {
        formatRetriesThisTurn++
        switchedFromSet.push(finalSelectedRoute ?? 'primary(protocol_retry)')
        currentContext = withTianwenValidationFeedback(
          input.context,
          `上轮输出格式解析失败：${outcome.error.detail}。请严格仅输出符合 tianwen-decision schema 的有效 JSON。`,
          input.feedbackSourceRef,
        )
        continue
      }
      break
    }
  } finally {
    if (renewTimer !== null) clearInterval(renewTimer)
  }

  return {
    outcome,
    decision: outcome.ok && validatedDecision?.ok ? validatedDecision.value : null,
    validationErrorDetail:
      validatedDecision !== null && !validatedDecision.ok ? validatedDecision.error.detail : null,
    roundUsage,
    roundCostUsd,
    formatRetriesThisTurn,
    selectedRoute: finalSelectedRoute,
    switchedFrom: switchedFromSet,
    failedRoutes: failedRoutesSet,
    latencyMs: Math.max(0, Date.now() - roundStartMs),
  }
}
