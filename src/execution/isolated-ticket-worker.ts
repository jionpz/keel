import { errorFrom, makeError, type ResultWithUsage } from '../contracts/errors.js'
import type { HarnessAdapter, HarnessDescriptor } from '../contracts/harness-adapter.js'
import type {
  ManagedTicketDecisionRouteAttempt,
  ManagedTicketDecisionRouteMeta,
  ManagedTicketDecisionRunInput,
  ManagedTicketDecisionRunner,
  ManagedTicketStageRunner,
  ManagedWorkflowPlanRunner,
} from '../contracts/managed.js'
import type { Context } from '../contracts/types.js'
import { type Usage, ZERO_USAGE } from '../contracts/types.js'
import type { ManagedTicketWorker } from '../control/managed/ticket-runtime.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { CodexAdapter } from './adapters/codex.js'
import { OmpAdapter } from './adapters/omp.js'
import { PiAdapter } from './adapters/pi.js'
import { sanitizeHostExecutorEnv } from './host-env.js'
import {
  configuredStageTimeoutS,
  type ModelHarness,
  type ModelRole,
  type ModelRoutingSettings,
  type ModelStage,
  type ResolvedModelRoute,
  resolveElevatedReviewRoute,
  resolveModelRoute,
  resolveTianwenProfileRoute,
  TIMEOUT_STAGES,
} from './model-routing.js'
import {
  roleForTicketRole,
  type StageTimeoutMs,
  ticketWorkerFromAdapter,
} from './ticket-stage-runner.js'

export type ManagedHarness = ModelHarness

export interface IsolatedTicketWorkerOptions {
  readonly harness: ManagedHarness
  /** 显式 `--model` / `KEEL_MODEL` 覆盖 */
  readonly model?: string
  readonly routing: ModelRoutingSettings
  /** 用宿主环境构造的探针 descriptor，只取 harness 名与工具清单。 */
  readonly descriptor: HarnessDescriptor
}

/**
 * 各阶段的墙钟上限：profile 里写了 `timeout_s` 就用它，否则用 managed 的缺省上限。
 * 部署配置只从这里进入执行面，计时器、交给 Harness 的上限和租约都由它派生。
 */
export function stageTimeoutsFor(
  routing: ModelRoutingSettings,
  harness: ManagedHarness,
): StageTimeoutMs {
  return (stage) => {
    const configured = configuredStageTimeoutS(routing, harness, stage)
    return configured === undefined ? MANAGED_STAGE_TIMEOUT_MS : configured * 1000
  }
}

/**
 * managed 执行 worker：每个 stage attempt、路线规划和每次天问调用
 * 按当前路由创建独立 Adapter，直接复用宿主用户 Harness 配置，
 * 同时通过 `sanitizeHostExecutorEnv` 剥离控制面凭据与父会话变量。
 */
export function createIsolatedTicketWorker(
  options: IsolatedTicketWorkerOptions,
): ManagedTicketWorker & {
  readonly decide: ManagedTicketDecisionRunner
  readonly plan: ManagedWorkflowPlanRunner
} {
  const harness =
    options.descriptor.harness_id === 'claude' ? 'claude-code' : options.descriptor.harness_id
  const routeFor = (stage: ModelStage, role: ModelRole): ReturnType<typeof resolveModelRoute> =>
    resolveModelRoute({
      harness: options.harness,
      stage,
      role,
      ...(options.model === undefined ? {} : { override: options.model }),
      routing: options.routing,
    })
  const stageTimeoutMs = stageTimeoutsFor(options.routing, options.harness)
  const workerFor = (adapter: HarnessAdapter) => ticketWorkerFromAdapter(adapter, stageTimeoutMs)
  const run: ManagedTicketStageRunner = async (input) => {
    try {
      const route =
        input.model_profile_override !== undefined
          ? resolveElevatedReviewRoute({
              harness: options.harness,
              profile: input.model_profile_override,
              routing: options.routing,
            })
          : routeFor(input.stage, roleForTicketRole(input.tool_plan.role))
      if (!route.ok) return { ok: false, error: route.error, usage: ZERO_USAGE }
      const env = sanitizeHostExecutorEnv(
        process.env,
        input.commit_author === undefined ? {} : { commitAuthor: input.commit_author },
      )
      return await runWithModelFallbacks(options.harness, route.value, env, (adapter) =>
        workerFor(adapter).run(input),
      )
    } catch (error) {
      return { ok: false, error: managedEnvError(error), usage: ZERO_USAGE }
    }
  }
  const decide: ManagedTicketDecisionRunner = async (input) => {
    try {
      const route = routeFor('tianwen', 'Tianwen')
      if (!route.ok) return { ok: false, error: route.error, usage: ZERO_USAGE }
      const env = sanitizeHostExecutorEnv(process.env)
      return await runTianwenWithFailover({
        harness: options.harness,
        primaryRoute: route.value,
        routing: options.routing,
        input,
        env,
        invoke: (adapter, ctx) => workerFor(adapter).decide({ ...input, context: ctx }),
      })
    } catch (error) {
      return { ok: false, error: managedEnvError(error), usage: ZERO_USAGE }
    }
  }
  const plan: ManagedWorkflowPlanRunner = async (input) => {
    try {
      const route = routeFor('plan', 'Architect')
      if (!route.ok) return { ok: false, error: route.error, usage: ZERO_USAGE }
      const env = sanitizeHostExecutorEnv(process.env)
      return await runWithModelFallbacks(options.harness, route.value, env, (adapter) =>
        workerFor(adapter).plan(input),
      )
    } catch (error) {
      return { ok: false, error: managedEnvError(error), usage: ZERO_USAGE }
    }
  }

  return {
    harness,
    toolInventory: options.descriptor.tool_inventory ?? [],
    verifyTimeoutMs: stageTimeoutMs('verify'),
    // 天问固定用缺省上限，所以最长的一次运行不会短于它。
    maxRunMs: Math.max(MANAGED_STAGE_TIMEOUT_MS, ...TIMEOUT_STAGES.map(stageTimeoutMs)),
    run,
    decide,
    plan,
  }
}

interface TianwenCandidate {
  readonly routeId: string
  readonly profile?: string
  readonly route: ResolvedModelRoute
}

function mergeUsage(a: Usage, b: Usage): Usage {
  const costA = a.cost_usd ?? 0
  const costB = b.cost_usd ?? 0
  const basis =
    a.cost_basis === 'billed' || b.cost_basis === 'billed'
      ? ('billed' as const)
      : ('estimated' as const)
  return {
    tokens_in: (a.tokens_in ?? 0) + (b.tokens_in ?? 0),
    tokens_out: (a.tokens_out ?? 0) + (b.tokens_out ?? 0),
    cost_usd: Number((costA + costB).toFixed(6)),
    cost_basis: basis,
  }
}

function appendFeedbackContext(context: Context, feedback: string | undefined): Context {
  if (feedback === undefined || feedback.trim() === '') return context
  const trimmed = feedback.trim().slice(0, 1500)
  const tokenEstimate = Math.ceil(trimmed.length / 4)
  return {
    ...context,
    total_tokens: context.total_tokens + tokenEstimate,
    sections: [
      ...context.sections.filter((s) => s.id !== 'tianwen_validation_feedback'),
      {
        id: 'tianwen_validation_feedback',
        content: trimmed,
        source_ref: 'execution:isolated-ticket-worker:validation-feedback',
        source_kind: 'fixed',
        priority: 'required',
        tokens: tokenEstimate,
      },
    ],
  }
}

function expandRouteCandidates(
  prefix: string,
  route: ResolvedModelRoute,
  profile?: string,
): TianwenCandidate[] {
  const baseLabel = route.model ?? 'default'
  const list: TianwenCandidate[] = [
    {
      routeId: `${prefix}:${baseLabel}`,
      ...(profile === undefined ? {} : { profile }),
      route,
    },
  ]
  for (const fb of route.fallback_models ?? []) {
    const fbModel = typeof fb === 'string' ? fb : fb.model
    const fbThinking = typeof fb === 'string' ? route.thinking : (fb.thinking ?? route.thinking)
    list.push({
      routeId: `${prefix}:fb:${fbModel}`,
      ...(profile === undefined ? {} : { profile }),
      route: {
        model: fbModel,
        ...(fbThinking === undefined ? {} : { thinking: fbThinking }),
      },
    })
  }
  return list
}

function isTianwenPermanentError(kind: string): boolean {
  return (
    kind === 'AUTH_FAILED' ||
    kind === 'CONFIG_INVALID' ||
    kind === 'CAPABILITY_UNSUPPORTED' ||
    kind === 'BUDGET_EXCEEDED' ||
    kind === 'CONTEXT_BUDGET_EXCEEDED' ||
    kind === 'PERMISSION_DENIED'
  )
}

/**
 * 天问决策专用多模型/多授权 profile 故障转移（#375）。
 * 仅在允许白名单内按顺序切换，并完整汇总切换轨迹、耗时与累计成本。
 */
async function runTianwenWithFailover<T>(params: {
  readonly harness: ManagedHarness
  readonly primaryRoute: ResolvedModelRoute
  readonly routing: ModelRoutingSettings
  readonly input: ManagedTicketDecisionRunInput
  readonly env: NodeJS.ProcessEnv
  readonly invoke: (adapter: HarnessAdapter, ctx: Context) => Promise<ResultWithUsage<T>>
}): Promise<
  | {
      readonly ok: true
      readonly value: T & { readonly route_meta?: ManagedTicketDecisionRouteMeta }
    }
  | {
      readonly ok: false
      readonly error: ReturnType<typeof makeError>
      readonly usage: Usage
      readonly route_meta?: ManagedTicketDecisionRouteMeta
    }
> {
  const primaryProfile = params.routing.profile
  const candidates: TianwenCandidate[] = [
    ...expandRouteCandidates(primaryProfile ?? 'primary', params.primaryRoute, primaryProfile),
  ]

  for (const profile of params.input.failover?.preferred_profiles ?? []) {
    const trimmed = profile.trim()
    if (trimmed === '' || trimmed === primaryProfile) continue
    const profileExists = params.routing.profiles?.profiles[trimmed] !== undefined
    if (!profileExists) {
      return {
        ok: false,
        error: makeError(
          'CONFIG_INVALID',
          `天问故障转移目标 profile '${trimmed}' 未在已授权配置中定义`,
        ),
        usage: ZERO_USAGE,
      }
    }
    const resolved = resolveTianwenProfileRoute({
      harness: params.harness,
      profile: trimmed,
      routing: params.routing,
    })
    if (!resolved.ok) {
      // 多 harness 部署配置文件可能仅配置了其他 harness 的表：未配本 harness 时跳过，否则按配置违例 fail-closed
      if (resolved.error.detail.includes(`缺少 harness=${params.harness}`)) continue
      return {
        ok: false,
        error: resolved.error,
        usage: ZERO_USAGE,
      }
    }
    candidates.push(...expandRouteCandidates(`profile:${trimmed}`, resolved.value, trimmed))
  }

  const cooldownSet = new Set(params.input.failover?.cooldown_routes ?? [])
  const eligible = candidates.filter(
    (c) =>
      !cooldownSet.has(c.routeId) &&
      (c.profile === undefined ||
        (!cooldownSet.has(c.profile) && !cooldownSet.has(`profile:${c.profile}`))),
  )
  if (eligible.length === 0) {
    return {
      ok: false,
      error: makeError(
        'HARNESS_UNAVAILABLE',
        '当前所有已授权天问模型路由均在冷却期内，等待冷却窗口恢复',
      ),
      usage: ZERO_USAGE,
      route_meta: {
        selected_route: 'none',
        switched_from: [],
        attempts: [],
      },
    }
  }

  const attempts: ManagedTicketDecisionRouteAttempt[] = []
  const switchedFrom: string[] = []
  let totalUsage: Usage = ZERO_USAGE
  let lastError = makeError('HARNESS_UNAVAILABLE', '未执行任何天问候选路由')
  let formatFeedback = params.input.failover?.validation_feedback
  let usedLocalFormatRetry = false

  for (let i = 0; i < eligible.length; i++) {
    const candidate = eligible[i]
    if (candidate === undefined) continue
    const ctx = appendFeedbackContext(params.input.context, formatFeedback)
    const startMs = Date.now()
    const res = await params.invoke(adapterFor(params.harness, candidate.route, params.env), ctx)
    const latencyMs = Math.max(0, Date.now() - startMs)
    const stepUsage = res.ok
      ? ((res.value as { readonly usage?: Usage }).usage ?? ZERO_USAGE)
      : res.usage
    totalUsage = mergeUsage(totalUsage, stepUsage)
    const stepCost = stepUsage.cost_usd ?? 0

    if (res.ok) {
      attempts.push({
        route: candidate.routeId,
        ...(candidate.profile === undefined ? {} : { profile: candidate.profile }),
        ...(candidate.route.model === undefined ? {} : { model: candidate.route.model }),
        ok: true,
        latency_ms: latencyMs,
        cost_usd: stepCost,
      })
      return {
        ok: true,
        value: {
          ...res.value,
          usage: totalUsage,
          route_meta: {
            selected_route: candidate.routeId,
            ...(candidate.profile === undefined ? {} : { selected_profile: candidate.profile }),
            switched_from: switchedFrom,
            attempts,
          },
        },
      }
    }

    lastError = res.error
    attempts.push({
      route: candidate.routeId,
      ...(candidate.profile === undefined ? {} : { profile: candidate.profile }),
      ...(candidate.route.model === undefined ? {} : { model: candidate.route.model }),
      ok: false,
      error_kind: res.error.kind,
      error_detail: res.error.detail,
      latency_ms: latencyMs,
      cost_usd: stepCost,
    })

    if (isTianwenPermanentError(res.error.kind)) {
      return {
        ok: false,
        error: res.error,
        usage: totalUsage,
        route_meta: {
          selected_route: candidate.routeId,
          ...(candidate.profile === undefined ? {} : { selected_profile: candidate.profile }),
          switched_from: switchedFrom,
          attempts,
        },
      }
    }

    if (res.error.kind === 'PROTOCOL_ERROR' && !usedLocalFormatRetry) {
      usedLocalFormatRetry = true
      formatFeedback = `输出未通过 JSON 提取或协议解析（${res.error.detail}），请严格仅输出符合 schema 的单一 JSON 对象。`
      switchedFrom.push(`${candidate.routeId}(protocol_retry)`)
      i--
      continue
    }

    switchedFrom.push(candidate.routeId)
  }

  return {
    ok: false,
    error: makeError(
      lastError.kind,
      attempts.map((a) => `${a.route}:${a.error_detail ?? a.error_kind ?? 'failed'}`).join(' | '),
    ),
    usage: totalUsage,
    route_meta: {
      selected_route: eligible[eligible.length - 1]?.routeId ?? 'none',
      switched_from: switchedFrom,
      attempts,
    },
  }
}

/**
 * 按主模型与 `fallback_models` 顺序执行；仅当返回 `HARNESS_UNAVAILABLE`（配额/限流/频道异常）
 * 时切换到下一个候选模型，协议错误或业务失败立即原样返回，避免掩盖真实代码问题。
 */
async function runWithModelFallbacks<T>(
  harness: ManagedHarness,
  route: ResolvedModelRoute,
  env: NodeJS.ProcessEnv,
  invoke: (adapter: HarnessAdapter) => Promise<ResultWithUsage<T>>,
): Promise<ResultWithUsage<T>> {
  const candidates: readonly ResolvedModelRoute[] = [
    route,
    ...(route.fallback_models ?? []).map((fb) => {
      const fbModel = typeof fb === 'string' ? fb : fb.model
      const fbThinking = typeof fb === 'string' ? route.thinking : (fb.thinking ?? route.thinking)
      return {
        model: fbModel,
        ...(fbThinking === undefined ? {} : { thinking: fbThinking }),
      }
    }),
  ]
  const details: string[] = []
  let lastUsage: Usage = ZERO_USAGE
  let lastFailure: ResultWithUsage<T> | undefined
  for (const candidate of candidates) {
    const res = await invoke(adapterFor(harness, candidate, env))
    if (res.ok || res.error.kind !== 'HARNESS_UNAVAILABLE') return res
    lastUsage = res.usage
    lastFailure = res
    details.push(`${candidate.model ?? harness}: ${res.error.detail}`)
  }
  if (candidates.length === 1 && lastFailure !== undefined) return lastFailure
  return {
    ok: false,
    error: makeError('HARNESS_UNAVAILABLE', details.join(' | fallback ')),
    usage: lastUsage,
  }
}

function managedEnvError(error: unknown) {
  const mapped = errorFrom(
    error,
    'CAPABILITY_UNSUPPORTED',
    'managed 执行环境准备失败，未提供错误详情',
  )
  if (mapped === error) return mapped
  return makeError(mapped.kind, `无法建立 managed 执行环境：${mapped.detail}`)
}

export function adapterFor(
  harness: ManagedHarness,
  route: ResolvedModelRoute,
  env: NodeJS.ProcessEnv,
): HarnessAdapter {
  if (
    route.thinking !== undefined &&
    harness !== 'pi' &&
    harness !== 'codex' &&
    harness !== 'claude'
  ) {
    throw new Error(`${harness} 不支持 thinking 覆盖`)
  }
  switch (harness) {
    case 'pi':
      return new PiAdapter({
        ...(route.model === undefined ? {} : { model: route.model }),
        ...(route.thinking === undefined ? {} : { thinking: route.thinking }),
        env,
      })
    case 'claude':
      return new ClaudeCodeAdapter({
        ...(route.model === undefined ? {} : { model: route.model }),
        ...(route.thinking === undefined ? {} : { thinking: route.thinking }),
        strictMcpConfig: true,
        env: {
          CLAUDE_CODE_MAX_RETRIES: '1',
          ...env,
        },
      })
    case 'codex':
      return new CodexAdapter({
        ...(route.model === undefined ? {} : { model: route.model }),
        ...(route.thinking === undefined ? {} : { thinking: route.thinking }),
        env,
      })
    case 'omp':
      return new OmpAdapter({
        ...(route.model === undefined ? {} : { model: route.model }),
        env,
      })
  }
}
