/**
 * 天问监督器与决策器自身高可用故障转移纯策略模块（#375）。
 *
 * 严格保持纯函数（零 Node I/O、零数据库依赖），可安全被 Control Plane 与浏览器端投影共用。
 * 职责：
 * - 将模型限额/超时/网络/格式/认证配置/预算/语义越权错误清晰分类；
 * - 区分“可修复格式或模型瞬态故障”与“语义/授权违规”；
 * - 严格按已授权白名单过滤备用诊断 profile 并管理冷却窗口；
 * - 计算受上界约束的指数退避与冷却重排，或明确隔离长期不可用/超预算现场。
 */

import type { Context } from '../../contracts/types.js'
import type { DecisionRequest, TianwenDecision, TianwenProposal } from '../../generated/managed.js'
import { parseQuotaResetDelaySeconds } from './infra-backoff.js'

export type TianwenFailureCategory =
  | 'rate_limit_or_quota'
  | 'transient_network'
  | 'timeout'
  | 'model_unavailable'
  | 'format_or_schema_invalid'
  | 'permanent_config_or_auth'
  | 'budget_or_context_exceeded'
  | 'semantic_or_authority_violation'

export type TianwenIsolationReasonCode =
  | 'TIANWEN_AUTH_OR_CONFIG_ERROR'
  | 'TIANWEN_BUDGET_EXHAUSTED'
  | 'TIANWEN_FAILOVER_EXHAUSTED'

export interface TianwenFailoverPolicy {
  /** 瞬态故障跨冷却轮次的最大累计尝试次数（含首次）；`null` 表示不设固定次数上限，交由根工作流所有者预算控制。 */
  readonly maxTransientAttempts: number | null
  /** 单轮监督/决策内部遇到 JSON/Schema 无效时最多原地纠错重生成次数。 */
  readonly maxFormatRetriesPerTurn: number
  /** 跨冷却轮次的格式/Schema 故障最大累计尝试次数；`null` 表示不因不同格式差异强停，交由连续同错停滞守卫控制。 */
  readonly maxFormatAttempts: number | null
  /** 单次故障转移窗口累计模型成本硬上限（美元）；`null` 表示无内置经验美元上限，沿用根工作流所有者预算。 */
  readonly maxCostUsd: number | null
  /** 指数退避基数（毫秒）。 */
  readonly baseBackoffMs: number
  /** 无显式重置时间时的退避上界（毫秒）。 */
  readonly maxBackoffMs: number
  /** 上游返回显式 Retry-After / 配额重置时间时的最长遵从上限（毫秒，默认 2 小时）。 */
  readonly maxExplicitRetryAfterMs?: number
  /** 连续出现完全相同格式错误指纹且穷尽备选路由时的诚实隔离阈值；`null` 表示不启用。 */
  readonly sameFormatErrorLimit?: number | null
  /** 单条失效路由的冷却窗口（毫秒）。 */
  readonly routeCooldownMs: number
  /** 监督/决策短租约秒数。 */
  readonly leaseSeconds: number
}

export const HIGH_AUTONOMY_EXPLICIT_RETRY_AFTER_CAP_MS = 2 * 3600 * 1000

export const DEFAULT_TIANWEN_FAILOVER_POLICY: TianwenFailoverPolicy = {
  maxTransientAttempts: 4,
  maxFormatRetriesPerTurn: 1,
  maxFormatAttempts: 3,
  maxCostUsd: 0.5,
  baseBackoffMs: 15_000,
  maxBackoffMs: 300_000,
  maxExplicitRetryAfterMs: HIGH_AUTONOMY_EXPLICIT_RETRY_AFTER_CAP_MS,
  sameFormatErrorLimit: null,
  routeCooldownMs: 60_000,
  leaseSeconds: 300,
}

/**
 * 构建 `high_autonomy` 下的天问故障转移策略（#506）：
 * - 移除内置 `$0.50` / 4 次瞬态 / 3 次格式经验隔离阈值，统一对齐 `#505` 所有者显式剩余额度；
 * - 无可靠重置时间时封顶 900s 低频观察并释放租约；有可靠重置时间时遵从至 2 小时；
 * - 连续完全相同的格式错误耗尽换策后诚实隔离，避免无限热循环，不同格式错误可继续换策恢复。
 */
export function buildHighAutonomyTianwenFailoverPolicy(
  input: {
    readonly remainingOwnerCostUsd?: number | null
    readonly remainingOwnerAttempts?: number | null
    readonly allowedProfileCount?: number
  } = {},
): TianwenFailoverPolicy {
  const allowedCount = Math.max(0, Math.trunc(input.allowedProfileCount ?? 0))
  return {
    maxTransientAttempts: input.remainingOwnerAttempts ?? null,
    maxFormatRetriesPerTurn: 1,
    maxFormatAttempts: null,
    maxCostUsd: input.remainingOwnerCostUsd ?? null,
    baseBackoffMs: 15_000,
    maxBackoffMs: 900_000,
    maxExplicitRetryAfterMs: HIGH_AUTONOMY_EXPLICIT_RETRY_AFTER_CAP_MS,
    sameFormatErrorLimit: Math.max(3, allowedCount + 2),
    routeCooldownMs: 60_000,
    leaseSeconds: 300,
  }
}

export interface TianwenFailoverState {
  readonly idempotency_key: string
  readonly attempt_count: number
  readonly format_retry_count: number
  readonly total_cost_usd: number
  readonly last_failure_category: TianwenFailureCategory | null
  readonly last_error: string | null
  readonly last_failed_at: string | null
  readonly next_retry_at: string | null
  readonly cooldown_until_by_route: Readonly<Record<string, string>>
  readonly attempted_routes: readonly string[]
  readonly original_error: string | null
  readonly isolated_reason: TianwenIsolationReasonCode | null
  readonly isolated_at: string | null
  readonly isolated_sql_epoch_tag?: string | null
  readonly request_id?: string | null
  readonly request_revision?: number | null
  readonly last_error_fingerprint?: string | null
  readonly same_error_streak?: number
}

export type TianwenFailoverDecision =
  | {
      readonly decision: 'retry_after_cooldown'
      readonly nextState: TianwenFailoverState
      readonly nextRetryAt: string
      readonly backoffMs: number
    }
  | {
      readonly decision: 'isolate_permanent_or_exhausted'
      readonly nextState: TianwenFailoverState
      readonly reasonCode: TianwenIsolationReasonCode
    }
  | {
      readonly decision: 'escalate_semantic'
      readonly nextState: TianwenFailoverState
      readonly reasonCode: 'SUPERVISOR_SEMANTIC_VIOLATION'
    }

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

const VALID_FAILURE_CATEGORIES = new Set<TianwenFailureCategory>([
  'rate_limit_or_quota',
  'transient_network',
  'timeout',
  'model_unavailable',
  'format_or_schema_invalid',
  'permanent_config_or_auth',
  'budget_or_context_exceeded',
  'semantic_or_authority_violation',
])

const VALID_ISOLATION_CODES = new Set<TianwenIsolationReasonCode>([
  'TIANWEN_AUTH_OR_CONFIG_ERROR',
  'TIANWEN_BUDGET_EXHAUSTED',
  'TIANWEN_FAILOVER_EXHAUSTED',
])

/** 从持久化 JSON 节点安全读取 `TianwenFailoverState`。 */
export function readTianwenFailoverState(raw: unknown): TianwenFailoverState | null {
  const obj = asObject(raw)
  if (obj === null) return null
  const key = optionalString(obj.idempotency_key)
  if (key === null) return null
  const rawCategory = optionalString(obj.last_failure_category) as TianwenFailureCategory | null
  const rawIso = optionalString(obj.isolated_reason) as TianwenIsolationReasonCode | null
  const rawCooldown = asObject(obj.cooldown_until_by_route) ?? {}
  const cooldown: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawCooldown)) {
    if (typeof v === 'string' && parseIsoMs(v) !== null) cooldown[k] = v
  }
  const attempted = Array.isArray(obj.attempted_routes)
    ? obj.attempted_routes.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  return {
    idempotency_key: key,
    attempt_count: Math.max(0, Math.trunc(finiteNumber(obj.attempt_count))),
    format_retry_count: Math.max(0, Math.trunc(finiteNumber(obj.format_retry_count))),
    total_cost_usd: Math.max(0, finiteNumber(obj.total_cost_usd)),
    last_failure_category:
      rawCategory !== null && VALID_FAILURE_CATEGORIES.has(rawCategory) ? rawCategory : null,
    last_error: optionalString(obj.last_error),
    last_failed_at: optionalString(obj.last_failed_at),
    next_retry_at: optionalString(obj.next_retry_at),
    cooldown_until_by_route: cooldown,
    attempted_routes: attempted,
    original_error: optionalString(obj.original_error),
    isolated_reason: rawIso !== null && VALID_ISOLATION_CODES.has(rawIso) ? rawIso : null,
    isolated_at: optionalString(obj.isolated_at),
    ...(optionalString(obj.isolated_sql_epoch_tag) === null
      ? {}
      : { isolated_sql_epoch_tag: optionalString(obj.isolated_sql_epoch_tag) }),
    ...(optionalString(obj.request_id) === null
      ? {}
      : { request_id: optionalString(obj.request_id) }),
    ...(typeof obj.request_revision === 'number' && Number.isFinite(obj.request_revision)
      ? { request_revision: Math.max(0, Math.trunc(obj.request_revision)) }
      : {}),
    ...(optionalString(obj.last_error_fingerprint) === null
      ? {}
      : { last_error_fingerprint: optionalString(obj.last_error_fingerprint) }),
    ...(typeof obj.same_error_streak === 'number' && Number.isFinite(obj.same_error_streak)
      ? { same_error_streak: Math.max(0, Math.trunc(obj.same_error_streak)) }
      : {}),
  }
}

function formatErrorFingerprint(detail: string): string {
  return detail
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:\d{2})?/gi, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

/**
 * 分类天问执行/校验过程中的失败类型，严格区分可转移恢复的故障与语义/越权/永久认证配置错误。
 */
export function classifyTianwenFailure(
  error: { readonly kind?: string; readonly detail?: string } | string,
): TianwenFailureCategory {
  const kind = typeof error === 'string' ? '' : (error.kind ?? '').trim().toUpperCase()
  const detail = (typeof error === 'string' ? error : (error.detail ?? '')).toLowerCase()

  // 1. 语义 / 授权越界（绝不自动纠错或绕过）
  if (
    kind === 'PERMISSION_DENIED' &&
    !/api[_ -]?key|token|unauthorized|401|403|auth/.test(detail)
  ) {
    return 'semantic_or_authority_violation'
  }
  if (
    /missing_authority|不在已授权白名单|越权|delegation[_ ]policy|protected[_ ]path|control_generation|input_digest|expand_scope/.test(
      detail,
    )
  ) {
    return 'semantic_or_authority_violation'
  }

  // 2. 成本 / 上下文预算超限
  if (
    kind === 'BUDGET_EXCEEDED' ||
    kind === 'CONTEXT_BUDGET_EXCEEDED' ||
    /budget[_ ]exceeded|cost limit|token limit|context length|maximum context|超预算/.test(detail)
  ) {
    return 'budget_or_context_exceeded'
  }

  // 3. 永久认证 / 部署配置 / 能力缺失错误（重试或切换同认证不会自动恢复）
  if (
    kind === 'AUTH_FAILED' ||
    kind === 'CONFIG_INVALID' ||
    kind === 'CAPABILITY_UNSUPPORTED' ||
    /\b(401|403)\b|unauthorized|invalid[_ -]?api[_ -]?key|authentication failed|未登录|missing[_ ]credentials|keel_model_profile/.test(
      detail,
    )
  ) {
    return 'permanent_config_or_auth'
  }

  // 4. 结构化 JSON / Schema 校验错误（可在单轮或有限次内附带纠错提示重生成）
  if (
    kind === 'SCHEMA_VIOLATION' ||
    kind === 'PROTOCOL_ERROR' ||
    /schema|post_validate|invalid json|unexpected token|输出为空|未通过结构化校验/.test(detail)
  ) {
    return 'format_or_schema_invalid'
  }

  // 5. 超时 / 失联停滞
  if (
    kind === 'RUN_TIMEOUT' ||
    kind === 'RUN_STALLED' ||
    /timeout|timed out|wall clock|etimedout/.test(detail)
  ) {
    return 'timeout'
  }

  // 6. 限流 / 429 / 额度耗尽
  if (
    /\b429\b|rate[_ -]?limit|too many requests|quota|insufficient_quota|resource_exhausted|overloaded|capacity|限流|额度/.test(
      detail,
    )
  ) {
    return 'rate_limit_or_quota'
  }

  // 7. 暂时性网络 / 5xx 通道错误
  if (
    /econnreset|econnrefused|enotfound|ehostunreach|socket hang up|fetch failed|network|\b(502|503|504|529)\b|bad gateway|service unavailable/.test(
      detail,
    )
  ) {
    return 'transient_network'
  }

  // 8. 其余 Harness / 模型不可用（包括 HARNESS_UNAVAILABLE 或未知传输异常）
  return 'model_unavailable'
}

export function isTransientTianwenFailure(category: TianwenFailureCategory): boolean {
  return (
    category === 'rate_limit_or_quota' ||
    category === 'transient_network' ||
    category === 'timeout' ||
    category === 'model_unavailable'
  )
}

/** 从错误文本提取显式 Retry-After 或配额重置等待时长（毫秒）。 */
export function parseRetryAfterMs(detail: string, nowMs?: number): number | null {
  const match =
    /retry[-_ ]?after\s*[:= ]\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hr|hours?)?\b/i.exec(
      detail,
    ) ?? /wait\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)\b/i.exec(detail)
  if (match !== null) {
    const num = Number(match[1])
    if (Number.isFinite(num) && num > 0) {
      const unit = (match[2] ?? 's').toLowerCase()
      const ms = unit.startsWith('ms')
        ? num
        : unit.startsWith('h')
          ? num * 3600_000
          : unit === 'm' || unit.startsWith('min')
            ? num * 60_000
            : num * 1000
      return Math.round(ms)
    }
  }
  const resetSecs = parseQuotaResetDelaySeconds(detail, nowMs)
  return resetSecs === null ? null : resetSecs * 1000
}

/** 计算退避毫秒数：无显式重置时间时受 `[baseBackoffMs, maxBackoffMs]` 约束；有可靠重置时间时遵从至 `maxExplicitRetryAfterMs`（2h），不提前冲击服务。 */
export function computeFailoverBackoffMs(
  category: TianwenFailureCategory,
  attemptCount: number,
  detail: string,
  policy: TianwenFailoverPolicy = DEFAULT_TIANWEN_FAILOVER_POLICY,
  nowMs?: number,
): number {
  const base = Math.max(100, policy.baseBackoffMs)
  const cap = Math.max(base, policy.maxBackoffMs)
  const exp = Math.min(cap, base * 2 ** Math.max(0, attemptCount - 1))
  if (
    category === 'rate_limit_or_quota' ||
    category === 'transient_network' ||
    category === 'model_unavailable' ||
    category === 'timeout'
  ) {
    const retryAfter = parseRetryAfterMs(detail, nowMs)
    if (retryAfter !== null) {
      const explicitCap = Math.max(
        cap,
        policy.maxExplicitRetryAfterMs ?? HIGH_AUTONOMY_EXPLICIT_RETRY_AFTER_CAP_MS,
      )
      return Math.min(explicitCap, Math.max(base, retryAfter))
    }
  }
  return exp
}

/** 从已授权白名单中选择当前不在冷却期且未重复主路由的诊断 profile 顺序列表。 */
export function selectAuthorizedFailoverProfiles(input: {
  readonly allowedProfiles: readonly string[]
  readonly cooldownByRoute?: Readonly<Record<string, string>>
  readonly nowIso: string
  readonly primaryProfile?: string
}): readonly string[] {
  const nowMs = parseIsoMs(input.nowIso) ?? 0
  const cooldown = input.cooldownByRoute ?? {}
  const seen = new Set<string>()
  const primary = input.primaryProfile?.trim()
  if (primary !== undefined && primary !== '') seen.add(primary)

  const selected: string[] = []
  for (const raw of input.allowedProfiles) {
    const profile = raw.trim()
    if (profile === '' || seen.has(profile)) continue
    seen.add(profile)
    const directCooldown = parseIsoMs(cooldown[profile])
    const prefixedCooldown = parseIsoMs(cooldown[`profile:${profile}`])
    if (
      (directCooldown !== null && directCooldown > nowMs) ||
      (prefixedCooldown !== null && prefixedCooldown > nowMs)
    ) {
      continue
    }
    selected.push(profile)
  }
  return selected
}

/**
 * 基于历史状态、失败类别、预算与尝试上限决定监督/决策下一步：
 * 冷却后自动重排、明确隔离或升级语义/授权冲突。
 */
export function decideFailoverAction(input: {
  readonly previousState: TianwenFailoverState | null
  readonly idempotencyKey: string
  readonly category: TianwenFailureCategory
  readonly detail: string
  readonly roundCostUsd: number
  readonly failedRoutes?: readonly string[]
  readonly originalError: string | null
  readonly nowIso: string
  readonly policy?: Partial<TianwenFailoverPolicy>
}): TianwenFailoverDecision {
  const policy: TianwenFailoverPolicy = {
    ...DEFAULT_TIANWEN_FAILOVER_POLICY,
    ...(input.policy ?? {}),
  }
  const nowMs = parseIsoMs(input.nowIso) ?? Date.now()
  const base =
    input.previousState !== null && input.previousState.idempotency_key === input.idempotencyKey
      ? input.previousState
      : null

  const nextAttemptCount = (base?.attempt_count ?? 0) + 1
  const nextFormatCount =
    (base?.format_retry_count ?? 0) + (input.category === 'format_or_schema_invalid' ? 1 : 0)
  const nextTotalCost = Number(
    ((base?.total_cost_usd ?? 0) + Math.max(0, input.roundCostUsd)).toFixed(6),
  )

  // 合并仍有效的旧路由冷却并对本轮失败路由设置冷却期
  const nextCooldown: Record<string, string> = {}
  for (const [route, until] of Object.entries(base?.cooldown_until_by_route ?? {})) {
    const untilMs = parseIsoMs(until)
    if (untilMs !== null && untilMs > nowMs) nextCooldown[route] = until
  }
  const routeCooldownIso = new Date(nowMs + Math.max(1_000, policy.routeCooldownMs)).toISOString()
  for (const route of input.failedRoutes ?? []) {
    if (route.trim() !== '') nextCooldown[route] = routeCooldownIso
  }

  const mergedRoutes = [...(base?.attempted_routes ?? [])]
  for (const route of input.failedRoutes ?? []) {
    if (route.trim() !== '' && !mergedRoutes.includes(route)) mergedRoutes.push(route)
  }

  const originalError = base?.original_error ?? input.originalError
  const errorFingerprint = formatErrorFingerprint(input.detail)
  const nextSameErrorStreak =
    base !== null && base.last_error_fingerprint === errorFingerprint
      ? (base.same_error_streak ?? 1) + 1
      : 1

  if (input.category === 'semantic_or_authority_violation') {
    return {
      decision: 'escalate_semantic',
      reasonCode: 'SUPERVISOR_SEMANTIC_VIOLATION',
      nextState: {
        idempotency_key: input.idempotencyKey,
        attempt_count: nextAttemptCount,
        format_retry_count: nextFormatCount,
        total_cost_usd: nextTotalCost,
        last_failure_category: input.category,
        last_error: input.detail.slice(0, 500),
        last_failed_at: input.nowIso,
        next_retry_at: null,
        cooldown_until_by_route: nextCooldown,
        attempted_routes: mergedRoutes.slice(-16),
        original_error: originalError,
        isolated_reason: null,
        isolated_at: null,
        last_error_fingerprint: errorFingerprint,
        same_error_streak: nextSameErrorStreak,
      },
    }
  }

  let isolationReason: TianwenIsolationReasonCode | null = null
  if (input.category === 'permanent_config_or_auth') {
    isolationReason = 'TIANWEN_AUTH_OR_CONFIG_ERROR'
  } else if (
    input.category === 'budget_or_context_exceeded' ||
    (policy.maxCostUsd !== null && nextTotalCost >= policy.maxCostUsd)
  ) {
    isolationReason = 'TIANWEN_BUDGET_EXHAUSTED'
  } else if (input.category === 'format_or_schema_invalid') {
    const hitLegacyFormatCap =
      policy.maxFormatAttempts !== null && nextFormatCount >= policy.maxFormatAttempts
    const hitTransientCap =
      policy.maxTransientAttempts !== null && nextAttemptCount >= policy.maxTransientAttempts
    const hitSameFormatLoop =
      policy.sameFormatErrorLimit !== undefined &&
      policy.sameFormatErrorLimit !== null &&
      nextSameErrorStreak >= policy.sameFormatErrorLimit
    if (hitLegacyFormatCap || hitTransientCap || hitSameFormatLoop) {
      isolationReason = 'TIANWEN_FAILOVER_EXHAUSTED'
    }
  } else if (
    policy.maxTransientAttempts !== null &&
    nextAttemptCount >= policy.maxTransientAttempts
  ) {
    isolationReason = 'TIANWEN_FAILOVER_EXHAUSTED'
  }

  if (isolationReason !== null) {
    return {
      decision: 'isolate_permanent_or_exhausted',
      reasonCode: isolationReason,
      nextState: {
        idempotency_key: input.idempotencyKey,
        attempt_count: nextAttemptCount,
        format_retry_count: nextFormatCount,
        total_cost_usd: nextTotalCost,
        last_failure_category: input.category,
        last_error: input.detail.slice(0, 500),
        last_failed_at: input.nowIso,
        next_retry_at: null,
        cooldown_until_by_route: nextCooldown,
        attempted_routes: mergedRoutes.slice(-16),
        original_error: originalError,
        isolated_reason: isolationReason,
        isolated_at: input.nowIso,
        last_error_fingerprint: errorFingerprint,
        same_error_streak: nextSameErrorStreak,
      },
    }
  }

  const backoffMs = computeFailoverBackoffMs(
    input.category,
    input.category === 'format_or_schema_invalid' ? nextFormatCount : nextAttemptCount,
    input.detail,
    policy,
    nowMs,
  )
  const nextRetryAt = new Date(nowMs + backoffMs).toISOString()
  return {
    decision: 'retry_after_cooldown',
    backoffMs,
    nextRetryAt,
    nextState: {
      idempotency_key: input.idempotencyKey,
      attempt_count: nextAttemptCount,
      format_retry_count: nextFormatCount,
      total_cost_usd: nextTotalCost,
      last_failure_category: input.category,
      last_error: input.detail.slice(0, 500),
      last_failed_at: input.nowIso,
      next_retry_at: nextRetryAt,
      cooldown_until_by_route: nextCooldown,
      attempted_routes: mergedRoutes.slice(-16),
      original_error: originalError,
      isolated_reason: null,
      isolated_at: null,
      last_error_fingerprint: errorFingerprint,
      same_error_streak: nextSameErrorStreak,
    },
  }
}

export function buildTianwenProposal(
  request: DecisionRequest,
  decision: TianwenDecision,
): TianwenProposal {
  return {
    schema_version: '1.0',
    request_id: request.id,
    request_revision: request.revision,
    input_digest: request.input_digest,
    recommendation: decision.recommendation,
    ...(decision.answer_option_id === undefined
      ? {}
      : { answer_option_id: decision.answer_option_id }),
    ...(decision.operator_summary === undefined
      ? {}
      : { operator_summary: decision.operator_summary }),
    rationale: decision.rationale,
    claimed_evidence_grade: 'E0',
    basis_refs: decision.basis_refs,
    observed_fact_refs: decision.observed_fact_refs ?? [],
    assumptions: decision.assumptions,
    alternatives: decision.alternatives,
    unresolved_conflicts: decision.unresolved_conflicts,
    missing_authority: decision.missing_authority,
    ...(decision.validation_plan === undefined
      ? {}
      : { validation_plan: decision.validation_plan }),
    ...(decision.rollback_plan === undefined ? {} : { rollback_plan: decision.rollback_plan }),
    ...(decision.supervision_plan === undefined
      ? {}
      : { supervision_plan: decision.supervision_plan }),
  }
}

export function withTianwenValidationFeedback(
  context: Context,
  feedback: string,
  sourceRef = 'control:tianwen:validation-feedback',
): Context {
  const trimmed = feedback.trim().slice(0, 1200)
  const tokenEstimate = Math.ceil(trimmed.length / 4)
  if (context.total_tokens + tokenEstimate > 60_000) return context
  return {
    ...context,
    total_tokens: context.total_tokens + tokenEstimate,
    sections: [
      ...context.sections.filter((s) => s.id !== 'tianwen_validation_feedback'),
      {
        id: 'tianwen_validation_feedback',
        content: trimmed,
        source_ref: sourceRef,
        source_kind: 'fixed',
        priority: 'required',
        tokens: tokenEstimate,
      },
    ],
  }
}
