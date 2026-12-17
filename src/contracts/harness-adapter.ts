/**
 * HarnessAdapter —— 「Harness 是执行层，可替换」这一主张的唯一落点。
 *
 * 定义处：docs/05-contracts/harness-adapter.md
 *
 * 核心设计：**分级 + 显式降级**。
 * 一个扁平接口套所有 Harness 是假的 —— 各家能力并不齐整，
 * 要么退化到最弱者，要么假装弱者有强者的能力。
 *
 * 关键主张：能力缺失只让闭环**更贵**，不让它**失效** ——
 * 因为事实本来就不在会话里，而在 Fact Plane。
 * 唯一没有降级路径的是 CAP-UNTRUSTED_WORKSPACE（见 startRun 的契约要求）。
 *
 * 本文件只声明标注 [v0.1 必须] 的方法。
 * [可延后] 的以注释保留位置 —— 声明了就会有人去实现它。
 */

import type { CapabilityId, HarnessTier } from '../shared/ids.js'
import type { Result } from './errors.js'
import type { Context, Limits, RunRef, Usage, WorkspaceSpec } from './types.js'

/** 不透明句柄，由 Adapter 实现自行定义内部结构 */
export interface RunHandle {
  readonly run_id: string
  readonly harness_id: string
}

export interface HarnessDescriptor {
  readonly harness_id: string
  readonly version: string
  readonly tier: HarnessTier
  readonly capabilities: readonly CapabilityId[]
  readonly tool_inventory?: readonly string[]
  readonly cost_basis: Usage['cost_basis']
  readonly limits: {
    readonly max_input_bytes: number | null
    readonly max_wall_clock_s: number | null
  }
}

export type OutputContractMode = 'native' | 'post_validate'
export type PermissionMode = 'manual' | 'auto' | 'accept_edits' | 'deny_unlisted'

export interface RunSpec {
  readonly run: RunRef
  /** 派生自 (task_id, stage, attempt)。相同 key 的重复调用不得启动第二个进程 */
  readonly idempotency_key: string
  readonly workspace: WorkspaceSpec
  readonly context: Context
  readonly output_contract: {
    readonly schema_ref: string
    /** native 需 CAP-STRUCTURED_OUTPUT；否则调用方应改用 post_validate */
    readonly mode: OutputContractMode
  }
  readonly permissions: {
    readonly allowed_tools: readonly string[]
    readonly mode: PermissionMode
  }
  readonly limits: Limits
  /**
   * 本次 run 请求的模型（最终值）。
   *
   * adapter 用它替换构造时的 fallback；编排器把同一个值写进 `run.requested_model`,
   * 所以落库值与实际 spawn 的 `--model` 必须同源 —— 不允许调用方各算一次。
   *
   * 未设置 = 不覆盖，由 harness 自己的模型配置决定。
   */
  readonly model?: string
  /** 本次 run 请求的思考等级。只有支持的 adapter（当前 Pi）消费；未设置 = 不覆盖，不用项目缺省值。 */
  readonly thinking?: string
  /** 支持 CAP-RESUME 的 adapter 可凭此前会话标识续跑同一角色与工作区会话。 */
  readonly resume_session_ref?: string | undefined
}

export type ExhaustedRunLimit = 'max_turns' | 'budget_usd'

export interface RepeatedProbe {
  readonly kind: 'workspace_query' | 'same_read_range'
  readonly turns: number
  /** 连续无进展探测持续时长（毫秒，来自注入单调时钟）；仅诊断用途。 */
  readonly elapsed_ms?: number
}

export interface TurnReadRange {
  readonly path: string
  readonly range?: string
}

export type TurnCommandCategory =
  | 'workspace_query'
  | 'search'
  | 'read'
  | 'test'
  | 'build'
  | 'git'
  | 'install'
  | 'edit'
  | 'other'

export interface TurnObservation {
  readonly read_files: readonly TurnReadRange[]
  readonly command_categories: readonly TurnCommandCategory[]
  readonly tool_call_count: number
  readonly edit_or_write_count: number
  readonly last_assistant_text: string | null
  readonly repeated_probe: RepeatedProbe | null
}

export interface PartialRunTelemetry {
  readonly usage: Usage
  readonly session_ref: string | null
  readonly session_refs_observed?: readonly string[]
  readonly session_ref_changed?: boolean
  readonly turn_observation?: TurnObservation
}

export type RunResult = (
  | { readonly status: 'SUCCEEDED' | 'CANCELLED' }
  | {
      readonly status: 'TIMEOUT'
      readonly repeated_probe?: RepeatedProbe
      readonly interrupt_reason?: InterruptReason
    }
  | {
      readonly status: 'FAILED'
      readonly exhausted_limit?: ExhaustedRunLimit
      readonly repeated_probe?: RepeatedProbe
    }
) & {
  /**
   * Harness 产出的原始文本。
   *
   * `post_validate` 模式下**必须非空** —— 调用方要从中提取结构化提案。
   * 无 CAP-STRUCTURED_OUTPUT 的 Harness 只能走这条路，
   * 若 Adapter 不带出文本，降级路径就断了。
   */
  readonly text: string | null
  readonly proposals: readonly Record<string, unknown>[]
  readonly usage: Usage
  /** 仅 CAP-RESUME 时非空 */
  readonly session_ref: string | null
  /** 流中实际观测到的去重原生 session ID 列表（按首次出现顺序）；无则为空 */
  readonly session_refs_observed?: readonly string[]
  /** 同一执行过程中是否发生过原生 session ID 变更 */
  readonly session_ref_changed?: boolean
  /** 本轮观测到的读取范围、命令类别、编辑计数与末段助手文本（仅作交接事实，不替代结构化产物）。 */
  readonly turn_observation?: TurnObservation
}

export interface FileChange {
  readonly path: string
  readonly change: 'added' | 'modified' | 'deleted'
}

/**
 * 各 Harness 交付结果的方式不同：有的自动 commit，有的留脏工作树。
 * Adapter 的职责是把这种差异吸收掉，向上统一成本类型。
 */
export interface WorkspaceDiff {
  readonly files_changed: readonly FileChange[]
  readonly patch: string | null
  /** Harness 自行提交的 commit SHA */
  readonly commits: readonly string[]
  readonly is_dirty: boolean
}

export type InterruptReason = 'cancelled' | 'budget' | 'takeover' | 'timeout' | 'stalled'

/**
 * 执行层进展遥测 —— **只用于 liveness，不是 Fact**。
 *
 * `kind` 由 adapter 定义（OMP 用 `--mode=json` 的事件类型）；控制面只记录，
 * 不据此判定业务含义，也不把事件重放建立在这些数据上。
 */
/** 仅指当前观测器撤回这次执行，不与人工撤回或墙钟超时混淆。 */
export class ModelSilenceInterruption extends Error {}

export interface ModelCallObservation {
  readonly protocol: 'pi' | 'omp' | 'claude'
  readonly provider: string | null
  readonly callId: string
  readonly model: string | null
  readonly phase: 'open' | 'output' | 'complete' | 'abandoned'
  /** CLI 不暴露 HTTP 发送时刻；严禁把 turn_start/spawn 当作请求发出。 */
  readonly requestSentAt: null
  readonly streamStartedAt: string
  readonly firstOutputAt: string | null
  readonly lastOutputAt: string | null
  readonly outputDeltas: number
  /** 原生累计输出 token 数；无上报为 null，绝不按字符或分片估算。 */
  readonly outputTokens: number | null
  /** 仅测量首输出以后，两次非空输出间的最大间隔。 */
  readonly firstOutputLatencyMs: number | null
  readonly maxInterOutputMs: number | null
}

export interface ProgressEvent {
  readonly kind: string
  readonly modelCall?: ModelCallObservation
  readonly transportOnly?: boolean
  /**
   * 单调时钟读数（毫秒），控制面注入。用于「多久没有新进展」，
   * 不受系统墙钟跳变影响；持久化时间戳另用注入的 `now`。
   */
  readonly at: number
  readonly sessionRef?: string
  /** 首个事件携带；用于孤儿进程清理 */
  readonly pid?: number
  readonly pgid?: number
  /** 进程启动时间（ISO），与 pid 一起防 PID 复用误杀 */
  readonly startedAt?: string
}

/** 执行层钩子：不属于可序列化的 RunSpec，只随调用传递 */
export interface RunHooks {
  readonly onProgress?: (event: ProgressEvent) => void
}

export interface DisposeReport {
  /**
   * 句柄是否仍可用于后续 resume。
   * dispose 销毁的是进程与本地资源，不必然使 session_ref 失效 ——
   * 对会话由 Harness 侧持久化的实现（如 Claude Code），dispose 之后仍可 --resume。
   */
  readonly session_ref_retained: boolean
  readonly workspace_cleaned: boolean
  /** 进程树与逃逸后代是否已确认退出干净。 */
  readonly reclamation_confirmed?: boolean
  /** 实测回收耗时（毫秒）。 */
  readonly reclamation_ms?: number
  /** 无法确认回收干净时要求隔离工作区，防止孤儿写进程继续修改。 */
  readonly quarantine_required?: boolean
  readonly reclamation_detail?: string
}

export interface HarnessAdapter {
  /** [v0.1 必须] 静态身份与能力声明 */
  describe(): HarnessDescriptor

  /**
   * [v0.1 必须] 启动一次执行。
   *
   * 契约要求：
   * - workspace.untrusted = true 而未声明 CAP-UNTRUSTED_WORKSPACE
   *   → 必须返回 CAPABILITY_UNSUPPORTED，**不得降级执行**
   * - output_contract.mode = 'native' 而无 CAP-STRUCTURED_OUTPUT
   *   → 返回 CAPABILITY_UNSUPPORTED
   * - 相同 idempotency_key 的重复调用 → 返回已有句柄，不得启动第二个进程
   */
  startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>>

  /** [v0.1 必须] 等待执行结束 */
  awaitResult(handle: RunHandle): Promise<Result<RunResult>>

  /** [v0.1 必须] 收集工作区变更，吸收各 Harness 的交付方式差异 */
  collectChanges(handle: RunHandle): Promise<Result<WorkspaceDiff>>

  /** [v0.1 必须] 中断。无 CAP-INTERRUPT 时降级为强杀进程 —— 该次 Run 作废（R-010） */
  interrupt(handle: RunHandle, reason: InterruptReason): Promise<Result<void>>

  /** 终止或清理前读取已观测到的增量用量、会话标识与轮次观测。 */
  peekRunTelemetry?(handle: RunHandle): PartialRunTelemetry | null
  /** [v0.1 必须] 销毁进程与本地资源 */
  dispose(handle: RunHandle): Promise<Result<DisposeReport>>
}
