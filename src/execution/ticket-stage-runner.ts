import { makeError, type Result, type ResultWithUsage } from '../contracts/errors.js'
import type {
  HarnessAdapter,
  PartialRunTelemetry,
  RepeatedProbe,
  RunHandle,
  RunHooks,
  RunResult,
  RunSpec,
} from '../contracts/harness-adapter.js'
import { ModelSilenceInterruption } from '../contracts/harness-adapter.js'
import type {
  ManagedExecutionProvenance,
  ManagedTicketDecisionRunner,
  ManagedTicketStageInput,
  ManagedTicketStageOutcome,
  ManagedTicketStageRunner,
  ManagedTicketToolPlan,
  ManagedWorkflowPlanRunner,
} from '../contracts/managed.js'
import { mergeUsage, type Usage, ZERO_USAGE } from '../contracts/types.js'
import type {
  JstackRoutePlan,
  ManagedTicketStageResult,
  TianwenDecision,
} from '../generated/managed.js'
import type { RoleId } from '../shared/ids.js'
import { MANAGED_STAGE_CLEANUP_MS, MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { extractJson } from './extract-json.js'
import type { TimeoutStage } from './model-routing.js'
import {
  parseToolPolicy,
  resolveTianwenReadOnlyNativeTools,
  resolveToolPolicy,
} from './tool-policy.js'

const ROLE_MAP: Readonly<Record<string, RoleId>> = {
  developer: 'Developer',
  verifier: 'QA',
  reviewer: 'Reviewer',
  releaser: 'Developer',
  execute: 'Developer',
  verify: 'QA',
  review: 'Reviewer',
  land: 'Developer',
}

/** managed ticket 的 tool-policy role → RunRef.role；未知值按 Developer 解释。 */
export function roleForTicketRole(role: string): RoleId {
  return ROLE_MAP[role] ?? 'Developer'
}

function formatRepeatedProbeDetail(probe: RepeatedProbe): string {
  const action = probe.kind === 'workspace_query' ? '查询工作区状态' : '读取同一文件范围'
  const elapsed =
    typeof probe.elapsed_ms === 'number' &&
    Number.isFinite(probe.elapsed_ms) &&
    probe.elapsed_ms > 0
      ? `（耗时 ${(probe.elapsed_ms / 1000).toFixed(1)}s）`
      : ''
  return `本次执行曾连续 ${probe.turns} 轮成功${action}${elapsed}。`
}

const STAGE_MAP = {
  execute: 'develop',
  verify: 'qa',
  review: 'review',
  land: 'develop',
} as const

export interface ManagedTicketWorkerAdapter {
  readonly harness: string
  readonly toolInventory: readonly string[]
  readonly run: ManagedTicketStageRunner
  readonly decide: ManagedTicketDecisionRunner
  readonly plan: ManagedWorkflowPlanRunner
}

/** 各 managed 工作流与天问阶段的墙钟上限（毫秒），默认取 MANAGED_STAGE_TIMEOUT_MS。 */
export type StageTimeoutMs = (stage: TimeoutStage) => number

const defaultStageTimeoutMs: StageTimeoutMs = () => MANAGED_STAGE_TIMEOUT_MS

export async function awaitTicketResult(
  adapter: Pick<HarnessAdapter, 'awaitResult' | 'interrupt'>,
  handle: RunHandle,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Result<RunResult> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<null>((resolve) => {
    const interrupt = (reason: 'timeout' | 'cancelled' | 'stalled') => {
      if (cleanupTimer !== undefined) return
      void adapter.interrupt(handle, reason).catch(() => undefined)
      cleanupTimer = setTimeout(() => resolve(null), MANAGED_STAGE_CLEANUP_MS)
    }
    timer = setTimeout(() => interrupt('timeout'), timeoutMs)
    onAbort = () =>
      interrupt(signal?.reason instanceof ModelSilenceInterruption ? 'stalled' : 'cancelled')
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
  try {
    return await Promise.race([adapter.awaitResult(handle), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (cleanupTimer !== undefined) clearTimeout(cleanupTimer)
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 执行、决策和规划共用超时、usage 与释放语义。
 *
 * 计时器从 `spec.limits.wall_clock_s` 派生：交给 Harness 的上限和本进程
 * 强制中断的时刻是同一个数，不各算一次。
 */
async function runStructured<T>(
  adapter: HarnessAdapter,
  spec: RunSpec,
  label: string,
  hooks?: RunHooks,
  signal?: AbortSignal,
): Promise<
  ResultWithUsage<{
    output: T
    usage: Usage
    provenance?: ManagedExecutionProvenance
  }> & { readonly provenance?: ManagedExecutionProvenance }
> {
  const descriptor = adapter.describe()
  const baseProvenance = (
    result?: RunResult | PartialRunTelemetry | null,
  ): ManagedExecutionProvenance => {
    const turnObservation =
      result !== undefined && result !== null ? result.turn_observation : undefined
    return {
      harness_id: descriptor.harness_id === 'claude' ? 'claude-code' : descriptor.harness_id,
      model: spec.model ?? null,
      native_session_ref: result?.session_ref ?? null,
      session_refs_observed:
        result?.session_refs_observed ?? (result?.session_ref ? [result.session_ref] : []),
      session_ref_changed: result?.session_ref_changed ?? false,
      failover_trace: [],
      ...(turnObservation === undefined ? {} : { turn_observation: turnObservation }),
      ...(spec.resume_session_ref === undefined
        ? {}
        : { resumed_from_session_ref: spec.resume_session_ref }),
    }
  }
  const started = await adapter.startRun(spec, hooks)
  if (!started.ok) {
    return {
      ok: false,
      error: started.error,
      usage: ZERO_USAGE,
      provenance: baseProvenance(),
    }
  }
  try {
    const result = await awaitTicketResult(
      adapter,
      started.value,
      spec.limits.wall_clock_s * 1000,
      signal,
    )
    if (result === null) {
      const telemetry = adapter.peekRunTelemetry?.(started.value) ?? null
      const baseDetail = signal?.aborted
        ? `${label} 控制层已撤回执行`
        : `${label} 达到 Keel 设定的单次运行上限（${spec.limits.wall_clock_s} 秒）；如需调整，检查当前阶段的 timeout_s`
      const probe = telemetry?.turn_observation?.repeated_probe ?? null
      const detail =
        !signal?.aborted && probe !== null
          ? `${baseDetail}。${formatRepeatedProbeDetail(probe)}`
          : baseDetail
      return {
        ok: false,
        error: makeError(signal?.aborted ? 'PROTOCOL_ERROR' : 'RUN_TIMEOUT', detail),
        usage: telemetry?.usage ?? ZERO_USAGE,
        provenance: baseProvenance(telemetry),
      }
    }
    if (!result.ok) {
      const telemetry = adapter.peekRunTelemetry?.(started.value) ?? null
      return {
        ok: false,
        error: result.error,
        usage: telemetry?.usage ?? ZERO_USAGE,
        provenance: baseProvenance(telemetry),
      }
    }
    const provenance = baseProvenance(result.value)
    if (result.value.status !== 'SUCCEEDED') {
      const limit = result.value.status === 'FAILED' ? result.value.exhausted_limit : undefined
      const isStalled =
        result.value.status === 'TIMEOUT' && result.value.interrupt_reason === 'stalled'
      let error = makeError(
        isStalled
          ? 'RUN_STALLED'
          : result.value.status === 'TIMEOUT'
            ? 'RUN_TIMEOUT'
            : 'PROTOCOL_ERROR',
        isStalled
          ? signal?.reason instanceof ModelSilenceInterruption
            ? signal.reason.message
            : `${label} 连续无进展只读探测已提前终止`
          : result.value.status === 'TIMEOUT'
            ? `${label} 执行器报告超时（Keel 此阶段配置的单次上限 ${spec.limits.wall_clock_s} 秒）`
            : `${label} harness ${result.value.status}`,
      )
      if (limit === 'max_turns')
        error = makeError(
          'RUN_TURN_LIMIT',
          spec.limits.max_turns !== undefined
            ? `${label} 达到单次执行的 max_turns=${spec.limits.max_turns}`
            : `${label} 达到底层 harness 轮数限制`,
        )
      if (limit === 'budget_usd')
        error = makeError('BUDGET_EXCEEDED', `${label} 达到原生执行费用上限`)
      const probe =
        'repeated_probe' in result.value
          ? result.value.repeated_probe
          : result.value.turn_observation?.repeated_probe
      if ((result.value.status === 'TIMEOUT' || limit === 'max_turns') && probe != null) {
        error = makeError(error.kind, `${error.detail}。${formatRepeatedProbeDetail(probe)}`)
      }
      return {
        ok: false,
        error,
        usage: result.value.usage,
        provenance,
      }
    }
    const rawText = result.value.text ?? ''
    const parsed = extractJson(rawText)
    if (!parsed.ok) {
      return {
        ok: false,
        error: makeError(
          'PROTOCOL_ERROR',
          `post_validate JSON 提取失败：${rawText.trim() === '' ? '输出为空' : parsed.reason}`,
        ),
        usage: result.value.usage,
        provenance,
      }
    }
    return {
      ok: true,
      value: {
        output: parsed.value as T,
        usage: result.value.usage,
        provenance,
      },
    }
  } finally {
    await adapter.dispose(started.value)
  }
}

export function ticketWorkerFromAdapter(
  adapter: HarnessAdapter,
  stageTimeoutMs: StageTimeoutMs = defaultStageTimeoutMs,
): ManagedTicketWorkerAdapter {
  const descriptor = adapter.describe()
  const harness = descriptor.harness_id === 'claude' ? 'claude-code' : descriptor.harness_id
  const toolInventory = descriptor.tool_inventory ?? []
  const run: ManagedTicketStageRunner = async (
    input: ManagedTicketStageInput,
  ): Promise<ManagedTicketStageOutcome> => {
    const runKey = input.execution?.execution_id ?? input.attempt_id
    const canResume = descriptor.capabilities.includes('CAP-RESUME')
    const requestedSessionRef =
      canResume && typeof input.resume_session_ref === 'string' && input.resume_session_ref !== ''
        ? input.resume_session_ref
        : undefined
    const buildRunSpec = (idempotencyKey: string, resumeSessionRef?: string): RunSpec => ({
      run: {
        run_id: runKey,
        task_id: input.task_id,
        stage: STAGE_MAP[input.stage],
        role: roleForTicketRole(input.tool_plan.role),
        attempt: input.execution?.attempt ?? 1,
      },
      idempotency_key: idempotencyKey,
      workspace: {
        path: input.workspace_path,
        repo_id: input.repo_id,
        branch: 'managed-ticket',
        untrusted: true,
      },
      context: input.context,
      output_contract: { schema_ref: 'managed-ticket', mode: 'post_validate' },
      permissions: {
        allowed_tools: input.tool_plan.native_tools,
        mode: 'deny_unlisted',
      },
      limits: {
        wall_clock_s: stageTimeoutMs(input.stage) / 1000,
        budget_usd: null,
      },
      ...(resumeSessionRef === undefined ? {} : { resume_session_ref: resumeSessionRef }),
    })
    const hooks = input.onProgress === undefined ? undefined : { onProgress: input.onProgress }
    const first = await runStructured<ManagedTicketStageResult>(
      adapter,
      buildRunSpec(runKey, requestedSessionRef),
      'managed ticket stage',
      hooks,
      input.signal,
    )
    if (
      !first.ok &&
      requestedSessionRef !== undefined &&
      !input.signal?.aborted &&
      first.error.kind !== 'RUN_TIMEOUT' &&
      first.error.kind !== 'RUN_TURN_LIMIT' &&
      (first.provenance?.turn_observation?.tool_call_count ?? 0) === 0
    ) {
      // 原生会话失效或无法恢复时显式降级为全新会话重跑，保留已观测用量与降级标记
      const fresh = await runStructured<ManagedTicketStageResult>(
        adapter,
        buildRunSpec(`${runKey}:fresh-fallback`),
        'managed ticket stage',
        hooks,
        input.signal,
      )
      const freshUsage = fresh.ok ? fresh.value.usage : fresh.usage
      const combinedUsage = mergeUsage(first.usage, freshUsage)
      const baseFreshProv = fresh.ok ? fresh.value.provenance : fresh.provenance
      const mergedProv: ManagedExecutionProvenance | undefined =
        baseFreshProv === undefined
          ? undefined
          : {
              ...baseFreshProv,
              resumed_from_session_ref: requestedSessionRef,
              session_resume_degraded: true,
            }
      if (fresh.ok) {
        return {
          ok: true,
          value: {
            ...fresh.value,
            usage: combinedUsage,
            ...(mergedProv === undefined ? {} : { provenance: mergedProv }),
          },
        }
      }
      return {
        ...fresh,
        usage: combinedUsage,
        ...(mergedProv === undefined ? {} : { provenance: mergedProv }),
      }
    }
    return first
  }
  const tianwenReadOnlyTools = resolveTianwenReadOnlyNativeTools(harness, toolInventory)
  const decide: ManagedTicketDecisionRunner = (input) =>
    runStructured<TianwenDecision>(
      adapter,
      {
        run: {
          run_id: input.attempt_id,
          task_id: input.task_id,
          stage: 'review',
          role: 'Reviewer',
          attempt: 1,
        },
        idempotency_key: input.attempt_id,
        workspace: {
          path: input.workspace_path,
          repo_id: input.repo_id,
          branch: 'managed-ticket',
          untrusted: true,
        },
        context: input.context,
        output_contract: { schema_ref: 'tianwen-decision', mode: 'post_validate' },
        permissions: {
          allowed_tools: tianwenReadOnlyTools,
          mode: 'deny_unlisted',
        },
        limits: { wall_clock_s: stageTimeoutMs('tianwen') / 1000, budget_usd: null },
      },
      'managed ticket tianwen',
    )
  const plan: ManagedWorkflowPlanRunner = async (input) => {
    const policy = parseToolPolicy(input.package.tool_policy)
    if (!policy.ok) return { ok: false, error: policy.error, usage: ZERO_USAGE }
    const resolved = resolveToolPolicy(policy.value, {
      stage: 'plan',
      harness,
      inventory: toolInventory,
      allowGrantedSearchFallback: true,
    })
    if (!resolved.ok) return { ok: false, error: resolved.error, usage: ZERO_USAGE }
    return runStructured<JstackRoutePlan>(
      adapter,
      {
        run: {
          run_id: input.attempt_id,
          task_id: input.workflow_id,
          stage: 'brainstorm',
          role: 'Architect',
          attempt: 1,
        },
        idempotency_key: input.attempt_id,
        workspace: {
          path: input.workspace_path,
          repo_id: input.repo_id,
          branch: 'managed-route',
          untrusted: true,
        },
        context: input.context,
        output_contract: { schema_ref: 'route-plan', mode: 'post_validate' },
        permissions: {
          allowed_tools: resolved.value.native_tools,
          mode: 'deny_unlisted',
        },
        limits: { wall_clock_s: stageTimeoutMs('plan') / 1000, budget_usd: null },
      },
      'managed route plan',
    )
  }

  return { harness, toolInventory, run, decide, plan }
}

export type { ManagedTicketToolPlan }
