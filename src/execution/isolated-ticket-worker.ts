import { errorFrom, makeError, type ResultWithUsage } from '../contracts/errors.js'
import type { HarnessAdapter, HarnessDescriptor } from '../contracts/harness-adapter.js'
import type {
  ExecutionFailoverHop,
  ManagedExecutionProvenance,
  ManagedTicketDecisionRouteAttempt,
  ManagedTicketDecisionRouteMeta,
  ManagedTicketDecisionRunInput,
  ManagedTicketDecisionRunner,
  ManagedTicketStageOutcome,
  ManagedTicketStageRunner,
  ManagedWorkflowPlanRunner,
} from '../contracts/managed.js'
import type { Context } from '../contracts/types.js'
import { mergeUsage, type Usage, ZERO_USAGE } from '../contracts/types.js'
import type { ManagedTicketWorker } from '../control/managed/ticket-runtime.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { CodexAdapter } from './adapters/codex.js'
import { collectGitDiff, gitHeadSha } from './adapters/git-diff.js'
import { OmpAdapter } from './adapters/omp.js'
import { OpenCodeAdapter } from './adapters/opencode.js'
import { PiAdapter } from './adapters/pi.js'
import { assessHarnessGateCompatibility } from './adapters/tier.js'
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
import type { StageRouteCooldownEntry, StageRouteCooldownTracker } from './route-cooldown.js'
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
  /** 可选跨 worker 共享阶段路由冷却表（由 `createManagedTicketWorker` 注入）。 */
  readonly routeCooldown?: StageRouteCooldownTracker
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
  const run: ManagedTicketStageRunner = async (input): Promise<ManagedTicketStageOutcome> => {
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
      const env = sanitizeHostExecutorEnv(process.env, {
        ...(input.commit_author === undefined ? {} : { commitAuthor: input.commit_author }),
        ...(input.execution?.execution_id === undefined
          ? {}
          : { executionId: input.execution.execution_id }),
        ...(input.execution?.jstack_state_dir === undefined
          ? {}
          : { jstackStateDir: input.execution.jstack_state_dir }),
      })
      const allowWipContinuation = input.stage === 'execute'
      return await runWithModelFallbacks(
        options.harness,
        route.value,
        env,
        (adapter, candidate, continuation) => {
          const nextContext =
            continuation === undefined
              ? input.context
              : appendModelFailoverContinuationContext(input.context, continuation)
          const isFallbackModel = candidate.model !== route.value.model
          return workerFor(adapter).run({
            ...input,
            context: nextContext,
            ...(isFallbackModel ? { resume_session_ref: undefined } : {}),
            ...(input.execution === undefined || !isFallbackModel
              ? {}
              : {
                  execution: {
                    ...input.execution,
                    execution_id: `${input.execution.execution_id}:${candidate.model ?? 'default'}`,
                  },
                }),
          })
        },
        {
          workspacePath: input.workspace_path,
          expectedHead: input.input_commit,
          allowWipContinuation,
        },
        options.routeCooldown,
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
      return await runWithModelFallbacks(
        options.harness,
        route.value,
        env,
        (adapter) => workerFor(adapter).plan(input),
        undefined,
        options.routeCooldown,
      )
    } catch (error) {
      return { ok: false, error: managedEnvError(error), usage: ZERO_USAGE }
    }
  }

  return {
    harness,
    toolInventory: options.descriptor.tool_inventory ?? [],
    verifyTimeoutMs: stageTimeoutMs('verify'),
    // 取所有可配阶段（含 plan / execute / verify / review / land / tianwen）墙钟上限的最大值，保证租约完整覆盖。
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

interface ModelFailoverContinuationInfo {
  readonly baselineHead: string | null
  readonly currentHead: string | null
  readonly worktreeClean: boolean
  readonly previousFailures: readonly string[]
}

function appendModelFailoverContinuationContext(
  context: Context,
  continuation: ModelFailoverContinuationInfo,
): Context {
  const content =
    `模型故障转移续跑提示：前序候选模型因配额/限流或通道不可用（HARNESS_UNAVAILABLE）中断（${continuation.previousFailures.join('; ').slice(0, 500)}）。` +
    `当前隔离工作区已保留既有进展（baseline=${continuation.baselineHead ?? 'unknown'}, head=${continuation.currentHead ?? 'unknown'}, clean=${String(continuation.worktreeClean)}）。` +
    '请先运行 git status / git diff / git log 检查已有改动与提交，在既有进展基础上继续完成剩余实现、验证与干净提交，不要盲目 reset 或丢弃已完成的工作。'
  const tokens = Math.ceil(content.length / 4)
  return {
    ...context,
    total_tokens: context.total_tokens + tokens,
    sections: [
      ...context.sections.filter((s) => s.id !== 'model_failover_continuation'),
      {
        id: 'model_failover_continuation',
        content,
        source_ref: 'execution:isolated-ticket-worker:model-failover-continuation',
        source_kind: 'fixed',
        priority: 'required',
        tokens,
      },
    ],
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
 * 且工作区尚未被前一模型改动/弄脏时才切换到下一个候选模型，同时累加全部尝试的 usage 与切换轨迹。
 */
async function runWithModelFallbacks<
  T extends { readonly usage: Usage; readonly provenance?: ManagedExecutionProvenance },
>(
  harness: ManagedHarness,
  route: ResolvedModelRoute,
  env: NodeJS.ProcessEnv,
  invoke: (
    adapter: HarnessAdapter,
    candidate: ResolvedModelRoute,
    continuation?: ModelFailoverContinuationInfo,
  ) => Promise<ResultWithUsage<T> & { readonly provenance?: ManagedExecutionProvenance }>,
  worktreeGuard?: {
    readonly workspacePath: string
    readonly expectedHead?: string
    readonly allowWipContinuation?: boolean
  },
  routeCooldown?: StageRouteCooldownTracker,
): Promise<ResultWithUsage<T> & { readonly provenance?: ManagedExecutionProvenance }> {
  const allCandidates: readonly ResolvedModelRoute[] = [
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
  const skippedCooling: Array<{
    readonly candidate: ResolvedModelRoute
    readonly entry: StageRouteCooldownEntry
  }> = []
  const candidates: ResolvedModelRoute[] = []
  for (const candidate of allCandidates) {
    const active = routeCooldown?.activeCooldown(harness, candidate.model) ?? null
    if (active !== null) {
      skippedCooling.push({ candidate, entry: active })
    } else {
      candidates.push(candidate)
    }
  }
  if (candidates.length === 0 && skippedCooling.length > 0) {
    const earliestUntilMs = Math.min(...skippedCooling.map((item) => item.entry.untilMs))
    const earliestIso = new Date(earliestUntilMs).toISOString()
    const summary = skippedCooling
      .map(
        ({ candidate, entry }) =>
          `${candidate.model ?? harness}(冷却至 ${new Date(entry.untilMs).toISOString()})`,
      )
      .join(' | ')
    return {
      ok: false,
      error: makeError(
        'HARNESS_UNAVAILABLE',
        `当前所有候选模型路由均在冷却期内（reset at ${earliestIso}）：${summary}`,
      ),
      usage: ZERO_USAGE,
    }
  }
  const details: string[] = skippedCooling.map(
    ({ candidate, entry }) =>
      `${candidate.model ?? harness}: 冷却中跳过（reset at ${new Date(entry.untilMs).toISOString()}）`,
  )
  const hops: ExecutionFailoverHop[] = []
  let totalUsage: Usage = ZERO_USAGE
  let lastFailure:
    | (Extract<ResultWithUsage<T>, { ok: false }> & {
        readonly provenance?: ManagedExecutionProvenance
      })
    | undefined
  let baselineHead: string | null = null
  let enforceGitWorktreeGuard = false
  if (worktreeGuard !== undefined) {
    const headRes = await gitHeadSha(worktreeGuard.workspacePath)
    if (headRes.ok && headRes.value !== null) {
      baselineHead = headRes.value
      enforceGitWorktreeGuard = true
    }
  }

  for (let attemptIndex = 0; attemptIndex < candidates.length; attemptIndex++) {
    const candidate = candidates[attemptIndex]
    if (candidate === undefined) continue
    const adapter = adapterFor(harness, candidate, env)
    const compat = assessHarnessGateCompatibility(adapter.describe())
    if (!compat.compatible) {
      return {
        ok: false,
        error: makeError('CAPABILITY_UNSUPPORTED', compat.reason),
        usage: totalUsage,
      }
    }
    let headBefore = baselineHead
    let cleanBefore: boolean | null = null
    let continuation: ModelFailoverContinuationInfo | undefined
    if (enforceGitWorktreeGuard && worktreeGuard !== undefined) {
      const headRes = await gitHeadSha(worktreeGuard.workspacePath)
      const diffRes = await collectGitDiff(worktreeGuard.workspacePath, { since: baselineHead })
      headBefore = headRes.ok ? headRes.value : null
      cleanBefore = diffRes.ok ? !diffRes.value.is_dirty : null
      const worktreeModified =
        (baselineHead !== null && headBefore !== baselineHead) || cleanBefore !== true
      if (attemptIndex > 0) {
        const canContinueWithWip =
          worktreeGuard.allowWipContinuation === true &&
          headRes.ok &&
          headBefore !== null &&
          diffRes.ok
        if (!headRes.ok || (worktreeModified && !canContinueWithWip)) {
          const blockDetail = `${details.join(' | fallback ')} | 工作区已被前一次尝试修改或处于不确定状态（head=${headBefore ?? 'unknown'}, clean=${String(cleanBefore)}），拒绝切换模型直接重试`
          const lastHop = hops[hops.length - 1]
          const provenance: ManagedExecutionProvenance = {
            harness_id: lastHop?.harness ?? (harness === 'claude' ? 'claude-code' : harness),
            model: candidate.model ?? null,
            native_session_ref: lastHop?.native_session_ref ?? null,
            session_refs_observed: lastHop?.session_refs_observed ?? [],
            session_ref_changed: lastHop?.session_ref_changed ?? false,
            failover_trace: hops,
            usage_accumulated: totalUsage,
          }
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', blockDetail),
            usage: totalUsage,
            provenance,
          }
        }
        if (worktreeModified && canContinueWithWip) {
          continuation = {
            baselineHead,
            currentHead: headBefore,
            worktreeClean: cleanBefore === true,
            previousFailures: [...details],
          }
        }
      }
    }

    const res = await invoke(adapter, candidate, continuation)
    const stepUsage = res.ok ? res.value.usage : res.usage
    totalUsage = mergeUsage(totalUsage, stepUsage)
    const stepProvenance = res.ok ? res.value.provenance : res.provenance
    let headAfter = headBefore
    if (worktreeGuard !== undefined) {
      const headAfterRes = await gitHeadSha(worktreeGuard.workspacePath)
      if (headAfterRes.ok) headAfter = headAfterRes.value
    }
    const hop: ExecutionFailoverHop = {
      harness: stepProvenance?.harness_id ?? (harness === 'claude' ? 'claude-code' : harness),
      model: candidate.model ?? stepProvenance?.model ?? null,
      attempt_index: attemptIndex,
      ok: res.ok,
      ...(!res.ok ? { error_kind: res.error.kind, error_detail: res.error.detail } : {}),
      native_session_ref: stepProvenance?.native_session_ref ?? null,
      session_refs_observed: stepProvenance?.session_refs_observed ?? [],
      session_ref_changed: stepProvenance?.session_ref_changed ?? false,
      worktree_clean_before: cleanBefore,
      worktree_head_before: headBefore,
      worktree_head_after: headAfter,
    }
    hops.push(hop)

    if (res.ok) {
      routeCooldown?.recordSuccess(harness, candidate.model)
      const mergedProvenance: ManagedExecutionProvenance = {
        harness_id: hop.harness,
        model: hop.model,
        native_session_ref: hop.native_session_ref ?? null,
        session_refs_observed: hop.session_refs_observed ?? [],
        session_ref_changed: hop.session_ref_changed ?? false,
        failover_trace: hops,
        usage_accumulated: totalUsage,
        ...(stepProvenance?.turn_observation === undefined
          ? {}
          : { turn_observation: stepProvenance.turn_observation }),
        ...(stepProvenance?.resumed_from_session_ref === undefined
          ? {}
          : { resumed_from_session_ref: stepProvenance.resumed_from_session_ref }),
        ...(stepProvenance?.session_resume_degraded === undefined
          ? {}
          : { session_resume_degraded: stepProvenance.session_resume_degraded }),
      }
      return {
        ok: true,
        value: {
          ...res.value,
          usage: totalUsage,
          provenance: mergedProvenance,
        },
      }
    }

    if (res.error.kind !== 'HARNESS_UNAVAILABLE') {
      const provenance: ManagedExecutionProvenance = {
        harness_id: hop.harness,
        model: hop.model,
        native_session_ref: hop.native_session_ref ?? null,
        session_refs_observed: hop.session_refs_observed ?? [],
        session_ref_changed: hop.session_ref_changed ?? false,
        failover_trace: hops,
        usage_accumulated: totalUsage,
        ...(stepProvenance?.turn_observation === undefined
          ? {}
          : { turn_observation: stepProvenance.turn_observation }),
        ...(stepProvenance?.resumed_from_session_ref === undefined
          ? {}
          : { resumed_from_session_ref: stepProvenance.resumed_from_session_ref }),
        ...(stepProvenance?.session_resume_degraded === undefined
          ? {}
          : { session_resume_degraded: stepProvenance.session_resume_degraded }),
      }
      return {
        ok: false,
        error: res.error,
        usage: totalUsage,
        provenance,
      }
    }
    routeCooldown?.recordTransientFailure(harness, candidate.model, res.error.detail)
    lastFailure = res
    details.push(`${candidate.model ?? harness}: ${res.error.detail}`)
  }

  const lastHop = hops[hops.length - 1]
  const finalProvenance: ManagedExecutionProvenance | undefined =
    lastHop === undefined
      ? undefined
      : {
          harness_id: lastHop.harness,
          model: lastHop.model,
          native_session_ref: lastHop.native_session_ref ?? null,
          session_refs_observed: lastHop.session_refs_observed ?? [],
          session_ref_changed: lastHop.session_ref_changed ?? false,
          failover_trace: hops,
          usage_accumulated: totalUsage,
        }
  if (allCandidates.length === 1 && lastFailure !== undefined) {
    return finalProvenance === undefined
      ? { ok: false, error: lastFailure.error, usage: totalUsage }
      : { ok: false, error: lastFailure.error, usage: totalUsage, provenance: finalProvenance }
  }
  return {
    ok: false,
    error: makeError('HARNESS_UNAVAILABLE', details.join(' | fallback ')),
    usage: totalUsage,
    ...(finalProvenance === undefined ? {} : { provenance: finalProvenance }),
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
    case 'opencode':
      return new OpenCodeAdapter({
        ...(route.model === undefined ? {} : { model: route.model }),
        env,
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
