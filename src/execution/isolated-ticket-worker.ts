import { errorFrom, makeError, type ResultWithUsage } from '../contracts/errors.js'
import type { HarnessAdapter, HarnessDescriptor } from '../contracts/harness-adapter.js'
import type {
  ManagedInference,
  ManagedTicketDecisionRunner,
  ManagedTicketStageRunner,
  ManagedWorkflowPlanRunner,
} from '../contracts/managed.js'
import { type Usage, ZERO_USAGE } from '../contracts/types.js'
import type { ManagedTicketWorker } from '../control/managed/ticket-runtime.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { CodexAdapter } from './adapters/codex.js'
import { OmpAdapter } from './adapters/omp.js'
import { PiAdapter } from './adapters/pi.js'
import { sanitizeHostExecutorEnv } from './host-env.js'
import { managedInference } from './managed-inference.js'
import {
  configuredStageTimeoutS,
  type ModelHarness,
  type ModelRole,
  type ModelRoutingSettings,
  type ModelStage,
  type ResolvedModelRoute,
  resolveElevatedReviewRoute,
  resolveModelRoute,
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
      return await runWithModelFallbacks(options.harness, route.value, env, (adapter) =>
        workerFor(adapter).decide(input),
      )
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

/** managed 只读调查也走同一环境清理逻辑：剥离控制面凭据并保留用户配置。 */
export interface ManagedInferenceSelection {
  readonly model?: string
  readonly routing: ModelRoutingSettings
}

export function createIsolatedManagedInference(
  harness: ManagedHarness,
  selection: ManagedInferenceSelection,
): ManagedInference {
  return async (input) => {
    try {
      const route = resolveModelRoute({
        harness,
        stage: input.phase === 'tianwen' ? 'tianwen' : 'managed_investigate',
        role: input.phase === 'tianwen' ? 'Tianwen' : 'Investigator',
        ...(selection.model === undefined ? {} : { override: selection.model }),
        routing: selection.routing,
      })
      if (!route.ok) return { ok: false, error: route.error, usage: ZERO_USAGE }
      const env = sanitizeHostExecutorEnv(process.env)
      return await runWithModelFallbacks(harness, route.value, env, (adapter) =>
        managedInference(adapter)(input),
      )
    } catch (error) {
      return { ok: false, error: managedEnvError(error), usage: ZERO_USAGE }
    }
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
