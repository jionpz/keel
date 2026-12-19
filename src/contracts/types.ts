/**
 * 跨契约共用的数据形状。
 *
 * 单独成文件是为了避免契约之间的循环依赖 ——
 * .dependency-cruiser.cjs 的 no-circular 规则会拦住循环，
 * 而循环依赖会让平面边界在事实上失效。
 *
 * 依赖方向：types.ts ← 各契约文件。types.ts 本身只依赖 generated / shared。
 */

import type { CapabilityId, RoleId, Stage } from '../shared/ids.js'

// ─────────────────────────────── 用量与成本 ───────────────────────────────

/**
 * 成本口径。
 *
 * 三态是刻意的：已查证 Claude Code 的 total_cost_usd 是 client-side estimate，
 * 官方文档明确说明可能与实际账单有出入。
 * 把「估算」与「实际计费」混为一谈，会让预算控制看起来比实际更精确。
 * 见 docs/08-cross-cutting.md §3.1。
 */
export type CostBasis = 'billed' | 'estimated' | 'unavailable'

export interface Usage {
  /** null = Harness 未上报（无 CAP-COST）。禁止用 0 冒充 —— 两者在核算里是不同的事实 */
  readonly tokens_in: number | null
  readonly tokens_out: number | null
  /** 可选细分：上游原生上报的缓存命中输入 token 数（未上报时省略） */
  readonly tokens_cached_in?: number | null
  /** 可选细分：上游原生上报的推理输出 token 数（未上报时省略） */
  readonly tokens_reasoning_out?: number | null
  readonly cost_usd: number | null
  readonly cost_basis: CostBasis
}

/**
 * 初始累计值：什么都还没上报。null 而非 0 —— 两者在核算里是不同的事实。
 *
 * 定义在契约层而不是某个调用方：Control（pipeline 累计）与
 * Execution（SessionManager 的失败分支）都要用它，Execution 不得反向依赖 Control。
 */
export const ZERO_USAGE: Usage = {
  tokens_in: null,
  tokens_out: null,
  cost_usd: null,
  cost_basis: 'unavailable',
}

/**
 * 确定性控制面阶段（如本地确定性 verifyProjectCommit 与零 LLM runDeterministicLandStage）的真实零用量：
 * 与未知/未上报的 `ZERO_USAGE` 不同，确定性非 LLM 步骤客观消耗 0 token 与 $0，
 * 不得写 `null` 污染带 `max_tokens` / `max_cost_usd` 委托策略的任务预算观测。
 */
export const DETERMINISTIC_STAGE_ZERO_USAGE: Usage = {
  tokens_in: 0,
  tokens_out: 0,
  cost_usd: 0,
  cost_basis: 'billed',
}

/**
 * 诚实汇总多轮/多候选模型用量：双侧均未上报（null）时不伪造 0 或 estimated；
 * 仅在至少一侧存在有效数值时累加，且 estimated 优先级高于 billed。
 */
export function mergeUsage(a: Usage, b: Usage): Usage {
  const tokensIn =
    a.tokens_in === null && b.tokens_in === null ? null : (a.tokens_in ?? 0) + (b.tokens_in ?? 0)
  const tokensOut =
    a.tokens_out === null && b.tokens_out === null
      ? null
      : (a.tokens_out ?? 0) + (b.tokens_out ?? 0)
  const hasCachedIn =
    typeof a.tokens_cached_in === 'number' || typeof b.tokens_cached_in === 'number'
  const tokensCachedIn = hasCachedIn
    ? (a.tokens_cached_in ?? 0) + (b.tokens_cached_in ?? 0)
    : undefined
  const hasReasoningOut =
    typeof a.tokens_reasoning_out === 'number' || typeof b.tokens_reasoning_out === 'number'
  const tokensReasoningOut = hasReasoningOut
    ? (a.tokens_reasoning_out ?? 0) + (b.tokens_reasoning_out ?? 0)
    : undefined
  const costUsd =
    a.cost_usd === null && b.cost_usd === null
      ? null
      : Number(((a.cost_usd ?? 0) + (b.cost_usd ?? 0)).toFixed(6))
  const aHasCost = a.cost_usd !== null && a.cost_basis !== 'unavailable'
  const bHasCost = b.cost_usd !== null && b.cost_basis !== 'unavailable'
  const costBasis: CostBasis =
    !aHasCost && !bHasCost
      ? 'unavailable'
      : (aHasCost && a.cost_basis === 'estimated') || (bHasCost && b.cost_basis === 'estimated')
        ? 'estimated'
        : 'billed'
  return {
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    ...(tokensCachedIn === undefined ? {} : { tokens_cached_in: tokensCachedIn }),
    ...(tokensReasoningOut === undefined ? {} : { tokens_reasoning_out: tokensReasoningOut }),
    cost_usd: costUsd,
    cost_basis: costBasis,
  }
}

// ─────────────────────────────── 工作区 ───────────────────────────────

export interface WorkspaceSpec {
  readonly path: string
  readonly repo_id: string
  readonly branch: string
  /**
   * 仓库内容是否不可信。
   *
   * **没有默认值是刻意的**（docs/08-cross-cutting.md §1.2 要求 S3）：
   * 设成「默认 true」看似安全，但真正的风险是有人为调试改成 false 然后忘了改回来。
   * 强制显式传参，让每个调用点都必须做一次有意识的声明。
   */
  readonly untrusted: boolean
}

// ─────────────────────────── Context（下行桥）───────────────────────────
// 定义处：docs/05-contracts/context-builder.md

export type SectionPriority = 'required' | 'high' | 'normal' | 'low'

/**
 * 配料来源类型。retrieval 与 derived 是**唯一允许非确定性**的地方，
 * 因此它们的 source_ref 必须包含足以复现的完整参数。
 */
export type SectionSource = 'fixed' | 'artifact' | 'workspace' | 'retrieval' | 'derived'

export interface ContextSection {
  readonly id: string
  /** 溯源，如 artifact:state@3 / file:src/x.ts / retrieval:q=...&k=5 */
  readonly source_ref: string
  readonly source_kind: SectionSource
  readonly priority: SectionPriority
  readonly content: string
  readonly tokens: number
}

export interface DroppedSection {
  readonly id: string
  readonly reason: 'budget' | 'unavailable' | 'policy'
  readonly tokens_would_have_been: number
}

export interface Context {
  /** 可寻址，写入 ContextBuilt 事件供复现 */
  readonly context_id: string
  readonly recipe_id: string
  readonly recipe_version: string
  readonly sections: readonly ContextSection[]
  readonly total_tokens: number
  /**
   * **必填而非可选**：被砍掉的东西必须显式记录，
   * 否则「预算不够所以没给它看 RFC」会静默发生，
   * 复盘时看起来像 Agent 无缘无故做错了判断。
   */
  readonly dropped: readonly DroppedSection[]
}

export interface RunRef {
  readonly run_id: string
  readonly task_id: string
  /** managed 尝试由独立表记录，不冒充旧 PM/Developer run。 */
  readonly stage: Stage | 'managed_investigate' | 'tianwen'
  readonly role: RoleId | 'Investigator' | 'Tianwen'
  readonly attempt: number
}

export interface Limits {
  readonly wall_clock_s: number
  readonly budget_usd: number | null
  readonly max_turns?: number | undefined
}

export type { CapabilityId, RoleId, Stage }
