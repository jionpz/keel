/** managed 单次运行（阶段、路线规划、天问）的缺省墙钟上限。 */
export const MANAGED_STAGE_TIMEOUT_MS = 15 * 60_000
export const MANAGED_STAGE_CLEANUP_MS = 5_000

/** 远端 PR required checks 失败后允许免审批自动回流修复重推的默认上限。 */
export const MANAGED_TICKET_CI_REWORK_LIMIT = 2

/** 远端/本地分支头变更允许免审批自动重验的独立上限与退避阶梯（不占用代码返工次数）。 */
export const MANAGED_TICKET_HEAD_DRIFT_LIMIT = 3
export const MANAGED_HEAD_DRIFT_BACKOFF_SECONDS = [0, 15, 60] as const

/** 纯机械 base 前移同步与真实代码冲突同步的独立预算（不混淆健康主干推进与代码返工）。 */
export const MANAGED_PURE_BASE_SYNC_LIMIT = 8
export const MANAGED_MERGE_CONFLICT_SYNC_LIMIT = 2
export const MANAGED_MERGE_QUEUE_LEASE_SECONDS = 300

/** 批量回查仍未确认的远端动作，下一次普通回查最快等一个默认周期。 */
export const MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS = 60_000

/**
 * 执行租约秒数 = 单次运行的最长墙钟 + 清理等待 + 60 秒余量。
 *
 * 租约必须比运行本身活得久：超时后还要中断 Harness、等它收敛，再用同一个
 * 租约把失败写回。租约先到期的话，这次失败就记不下来。阶段上限可以由部署
 * 配置调大，所以租约从实际上限派生，不能是独立的常量。
 */
export function managedExecutionLeaseSeconds(maxRunMs: number = MANAGED_STAGE_TIMEOUT_MS): number {
  return Math.ceil((maxRunMs + MANAGED_STAGE_CLEANUP_MS) / 1000) + 60
}
