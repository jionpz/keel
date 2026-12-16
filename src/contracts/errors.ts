/**
 * 错误语义。
 *
 * 唯一可执行注册表为本文件 ERROR_KINDS / RETRYABLE；
 * `retryable` 作为控制面决定是否允许退避重试或升级人工的信号之一，
 * 不可重试的错误标成可重试会导致无效重跑消耗预算。
 */

import type { Usage } from './types.js'

export const ERROR_KINDS = [
  'HARNESS_UNAVAILABLE',
  'AUTH_FAILED',
  'PROTOCOL_ERROR',
  'SCHEMA_VIOLATION',
  'RUN_TIMEOUT',
  'RUN_TURN_LIMIT',
  'RUN_STALLED',
  'RUN_CANCELLED',
  'WORKSPACE_ERROR',
  'BUDGET_EXCEEDED',
  'PERMISSION_DENIED',
  'PR_DISPATCH_DENIED',
  'CAPABILITY_UNSUPPORTED',
  'CONFIG_INVALID',
  'CONFLICT',
  'CONTEXT_BUDGET_EXCEEDED',
  'STAGE_GATE_FAILED',
  'STALE_EVIDENCE',
  'NOT_FOUND',
] as const

export type ErrorKind = (typeof ERROR_KINDS)[number]

/**
 * 每个 kind 是否可重试。
 *
 * 判断依据是「再试一次有没有可能不同」：
 *   凭据失效、越权、预算耗尽、能力不支持 —— 重试永远是同样结果，直接升人工。
 *   进程启动失败、输出解析失败、超时、工作区冲突 —— 有机会。
 */
export const RETRYABLE: Readonly<Record<ErrorKind, boolean>> = {
  /** 二进制缺失、进程启动失败 */
  HARNESS_UNAVAILABLE: true,
  /** 凭据失效 —— 重试无意义 */
  AUTH_FAILED: false,
  /** Harness 输出无法解析 */
  PROTOCOL_ERROR: true,
  /** Proposal 不符合 schema → 走 R-007 回灌 */
  SCHEMA_VIOLATION: true,
  /** 超过 wall-clock */
  RUN_TIMEOUT: true,
  /** 单次执行用完轮数；后续尝试仍受任务总预算约束 */
  RUN_TURN_LIMIT: true,
  /** 无进展超过 stage 阈值 —— 换个 session 可能继续 */
  RUN_STALLED: true,
  /** 人工取消 / 预算熔断 */
  RUN_CANCELLED: false,
  /** 分支冲突、工作区脏 */
  WORKSPACE_ERROR: true,
  /** 触发 C-002 */
  BUDGET_EXCEEDED: false,
  /** 越权调用被拦 */
  PERMISSION_DENIED: false,
  /** 本地许可未通过，未发送创建 PR 请求；不是远端拒绝。 */
  PR_DISPATCH_DENIED: false,
  /** 调了 Adapter 未声明的能力 —— 这是编程错误，不是运行时故障 */
  CAPABILITY_UNSUPPORTED: false,
  /** 部署配置、环境变量、CLI 参数或 profiles JSON 非法 —— 重试不会改变结果，需修正配置 */
  CONFIG_INVALID: false,
  /** Artifact 并发写入冲突 —— 重读最新版后可重试 */
  CONFLICT: true,
  /** Context required section 摘要后仍超预算 —— 见 context-builder.md §4.3，直接升人工 */
  CONTEXT_BUDGET_EXCEEDED: false,
  /** 阶段门证据缺失或未通过 —— 补齐证据 / 重做后才能继续 */
  STAGE_GATE_FAILED: false,
  /** 证据绑定的 commit / diff 已过期 —— 必须重新执行或重规划 */
  STALE_EVIDENCE: false,
  /** 查询的产物 / 事件不存在。重试不会让它出现 */
  NOT_FOUND: false,
}

/** 外部动作/探针失败的语义分类；保留远端行为事实而不靠错误文案猜测。 */
export type ExternalFailureCategory =
  | 'auth_denied'
  | 'rate_limited'
  | 'resource_not_found_or_hidden'
  | 'conflict_or_rule_change'
  | 'validation_rejected'
  | 'transient_unavailable'
  | 'transport_ambiguous'
  | 'protocol_invalid'
  | 'dispatch_denied_before_send'

/**
 * 外部调用的结构化运行事实（全字段均须已完成脱敏与归一，不含凭据/原始响应正文/请求头）。
 */
export interface ExternalOperationalFact {
  readonly provider: 'github' | 'git'
  readonly category: ExternalFailureCategory
  readonly httpStatus?: number
  readonly method?: string
  readonly targetHost?: string
  readonly targetPath?: string
  readonly retryNotBeforeMs?: number
  readonly remoteEffectUnknown?: boolean
}

/**
 * GitHub 返回的限流事实，不是重放动作、恢复授权或重置预算的凭据。
 * 仅携带归一化的时间与来源，不传播响应头、凭据或响应正文。
 */
export interface GitHubRateLimitFact {
  readonly provider: 'github'
  readonly status: 403 | 429
  readonly notBeforeMs: number
  readonly basis: 'retry_after' | 'quota_reset' | 'fallback'
}

export interface KeelError {
  readonly kind: ErrorKind
  readonly detail: string
  readonly retryable: boolean
  readonly cause?: KeelError
  readonly rateLimit?: GitHubRateLimitFact
  readonly operationalFact?: ExternalOperationalFact
}

export function withOperationalFact(error: KeelError, fact: ExternalOperationalFact): KeelError {
  return {
    ...error,
    operationalFact: fact,
  }
}

export function makeError(kind: ErrorKind, detail: string, cause?: KeelError): KeelError {
  const base = { kind, detail, retryable: RETRYABLE[kind] }
  return cause === undefined ? base : { ...base, cause }
}

export function errorFrom(error: unknown, kind: ErrorKind, fallbackDetail: string): KeelError {
  if (
    error !== null &&
    typeof error === 'object' &&
    'kind' in error &&
    typeof error.kind === 'string' &&
    (ERROR_KINDS as readonly string[]).includes(error.kind) &&
    'detail' in error &&
    typeof error.detail === 'string' &&
    'retryable' in error &&
    typeof error.retryable === 'boolean'
  ) {
    return error as KeelError
  }
  return makeError(kind, error instanceof Error ? error.message : fallbackDetail)
}

/** 契约方法的统一返回：成功值或错误。避免用异常表达可预期的失败。 */
export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: KeelError }

/**
 * 失败也带 usage 的结果。
 *
 * 与 `Result<T>` 的唯一差别：失败分支有位置放**已经花掉的钱**。
 * 用于「失败前可能已经真实调用过 Harness」的方法（如 `advance`）——
 * 失败时丢弃 usage 会让最烧钱的场景（超时重试 × T-030 重跑）
 * 对成本核算（C1）与预算熔断（C-002）完全失明。
 */
export type ResultWithUsage<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: KeelError; readonly usage: Usage }

export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

export function err<T>(error: KeelError): Result<T> {
  return { ok: false, error }
}
