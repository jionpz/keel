import {
  isPermanentHarnessConfigError,
  isUpstreamTransientAdmissionSignal,
  parseQuotaResetDelaySeconds,
} from '../../shared/upstream-admission.js'

export {
  isPermanentHarnessConfigError,
  isUpstreamTransientAdmissionSignal,
  parseQuotaResetDelaySeconds,
}

/** 基础设施退避阶梯（秒）：保守模式下未解析出显式重置时间时退回 30s → 120s → 300s，第 4 次转 PAUSED。 */
export const INFRA_BACKOFF_SECONDS = [30, 120, 300] as const

/** 高自治模式下无显式重置时间时的低频观察阶梯（秒）：封顶 900s（15 分钟）并释放租约等待，由根预算与截止期封顶。 */
export const HIGH_AUTONOMY_INFRA_BACKOFF_SECONDS = [30, 120, 300, 600, 900] as const

/**
 * 计算下一次基础设施退避秒数；返回 `undefined` 表示已耗尽退避轮次应暂停。
 * - 当上游显式返回配额重置时间或 Retry-After（2h 窗口内）时，无论第几次（含第 7 次及以后）均等待至解锁点之后再重跑；
 * - 无可靠重置时间时：高自治模式按 `[30, 120, 300, 600, 900]` 低频观察并释放租约，保守模式维持 3 次阶梯并在第 4 次返回 `undefined`。
 */
export function computeInfraBackoffSeconds(
  consecutive: number,
  detail: string | undefined,
  nowMs: number = Date.now(),
  options: { readonly highAutonomy?: boolean } = {},
): number | undefined {
  if (isPermanentHarnessConfigError(detail)) {
    return undefined
  }
  const ladderSeconds = INFRA_BACKOFF_SECONDS[consecutive - 1]
  const resetDelaySeconds = parseQuotaResetDelaySeconds(detail, nowMs)
  if (resetDelaySeconds !== null) {
    return Math.max(ladderSeconds ?? 60, resetDelaySeconds)
  }
  if (options.highAutonomy === true) {
    const idx = Math.min(
      Math.max(0, consecutive - 1),
      HIGH_AUTONOMY_INFRA_BACKOFF_SECONDS.length - 1,
    )
    return HIGH_AUTONOMY_INFRA_BACKOFF_SECONDS[idx]
  }
  return ladderSeconds
}
