/**
 * 动态执行槽背压与故障收敛控制器（P2 / 第一批第 5 项）。
 *
 * 原则：
 * - 纯内存状态机，可脱离数据库确定性测试；
 * - 下游待检验/待合并积压持续升高时，平滑收缩新 ticket 执行槽（保留至少 1 槽与全部协调/恢复/对账协程全速运行）；
 * - 短时间内连续基础设施故障集中爆发时，按有界冷却期自动降槽，避免 16–64 并发槽放大错误风暴；
 * - 冷却期满或下游积压回落后，平滑回升至配置的 `maxSlots`（恢复完成前保持 `backpressure_throttled` 可见态）。
 */

export type SlotGovernorMode = 'normal' | 'backpressure_throttled' | 'failure_throttled'

export interface SlotGovernorConfig {
  readonly maxSlots: number
  readonly minSlots?: number
  readonly highBacklogWatermark?: number
  readonly lowBacklogWatermark?: number
  readonly failureBurstThreshold?: number
  readonly failureCooldownMs?: number
  /** 同范围同类故障局部熔断阈值（默认 3 次），仅暂停受影响范围的新派发而不影响健康仓库。 */
  readonly scopedFailureBurstThreshold?: number
  /** 同范围同类故障滑动观测窗口（默认 60s）。 */
  readonly scopedFailureWindowMs?: number
  /** 同范围局部熔断冷却时长（默认 30s）。 */
  readonly scopedFailureCooldownMs?: number
}

export interface PausedScopeSnapshot {
  readonly scope: string
  readonly reason: string
  readonly pausedUntilMs: number
}

export interface SlotGovernorSnapshot {
  readonly mode: SlotGovernorMode
  readonly maxSlots: number
  readonly minSlots: number
  readonly effectiveSlots: number
  readonly downstreamBacklog: number
  readonly consecutiveFailures: number
  readonly cooldownUntilMs: number | null
  readonly pausedScopes: readonly PausedScopeSnapshot[]
}

export interface TicketSlotGovernor {
  canSlotClaim(slotIndex: number, nowMs: number): boolean
  observeBacklog(downstreamBacklog: number, nowMs: number): SlotGovernorSnapshot
  recordSlotSuccess(nowMs: number): SlotGovernorSnapshot
  recordSlotFailure(nowMs: number): SlotGovernorSnapshot
  recordScopedFailure(scope: string, errorKind: string, nowMs: number): SlotGovernorSnapshot
  recordScopedSuccess(scope: string, nowMs: number): SlotGovernorSnapshot
  getPausedScopes(nowMs: number): readonly string[]
  snapshot(nowMs: number): SlotGovernorSnapshot
}

const DEFAULT_FAILURE_BURST_THRESHOLD = 3
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000
const DEFAULT_SCOPED_FAILURE_BURST_THRESHOLD = 3
const DEFAULT_SCOPED_FAILURE_WINDOW_MS = 60_000
const DEFAULT_SCOPED_FAILURE_COOLDOWN_MS = 30_000

export function createTicketSlotGovernor(config: SlotGovernorConfig): TicketSlotGovernor {
  const maxSlots = Math.max(0, Math.floor(config.maxSlots))
  const minSlots =
    maxSlots === 0 ? 0 : Math.max(1, Math.min(maxSlots, Math.floor(config.minSlots ?? 1)))
  const highWatermark = Math.max(
    1,
    Math.floor(config.highBacklogWatermark ?? Math.max(16, maxSlots * 4)),
  )
  const lowWatermark = Math.max(
    0,
    Math.min(
      highWatermark - 1,
      Math.floor(config.lowBacklogWatermark ?? Math.max(8, maxSlots * 2)),
    ),
  )
  const failureBurstThreshold = Math.max(
    1,
    Math.floor(config.failureBurstThreshold ?? DEFAULT_FAILURE_BURST_THRESHOLD),
  )
  const failureCooldownMs = Math.max(
    1_000,
    Math.floor(config.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS),
  )
  const scopedBurstThreshold = Math.max(
    1,
    Math.floor(config.scopedFailureBurstThreshold ?? DEFAULT_SCOPED_FAILURE_BURST_THRESHOLD),
  )
  const scopedWindowMs = Math.max(
    1_000,
    Math.floor(config.scopedFailureWindowMs ?? DEFAULT_SCOPED_FAILURE_WINDOW_MS),
  )
  const scopedCooldownMs = Math.max(
    1_000,
    Math.floor(config.scopedFailureCooldownMs ?? DEFAULT_SCOPED_FAILURE_COOLDOWN_MS),
  )

  let effectiveSlots = maxSlots
  let downstreamBacklog = 0
  let consecutiveFailures = 0
  let cooldownUntilMs: number | null = null
  let mode: SlotGovernorMode = 'normal'
  /** 同范围同类故障时间戳滑动窗口（键：`scope\0errorKind`）。 */
  const scopedFailures = new Map<string, number[]>()
  /** 当前被局部熔断暂停派发的范围（如单个异常仓库 `repo_id`）。 */
  const pausedScopes = new Map<
    string,
    { readonly reason: string; readonly pausedUntilMs: number }
  >()

  const pruneScopes = (nowMs: number): void => {
    for (const [scope, entry] of pausedScopes) {
      if (nowMs >= entry.pausedUntilMs) pausedScopes.delete(scope)
    }
    const cutoff = nowMs - scopedWindowMs
    for (const [key, stamps] of scopedFailures) {
      const kept = stamps.filter((ts) => ts > cutoff)
      if (kept.length === 0) scopedFailures.delete(key)
      else if (kept.length !== stamps.length) scopedFailures.set(key, kept)
    }
  }

  const stepUp = (): void => {
    if (effectiveSlots < maxSlots) {
      effectiveSlots = Math.min(
        maxSlots,
        effectiveSlots + Math.max(1, Math.ceil((maxSlots - effectiveSlots) / 2)),
      )
    }
  }

  const refreshState = (nowMs: number): void => {
    pruneScopes(nowMs)
    if (cooldownUntilMs !== null && nowMs < cooldownUntilMs) {
      mode = 'failure_throttled'
      return
    }
    if (cooldownUntilMs !== null && nowMs >= cooldownUntilMs) {
      cooldownUntilMs = null
      // 冷却窗口已完整走完：重置连败计数，并在下游无高积压时平滑恢复第一档槽位。
      consecutiveFailures = 0
      if (downstreamBacklog < highWatermark) {
        stepUp()
      }
    }
    mode = effectiveSlots < maxSlots ? 'backpressure_throttled' : 'normal'
  }

  const getSnapshot = (nowMs: number): SlotGovernorSnapshot => {
    refreshState(nowMs)
    return {
      mode,
      maxSlots,
      minSlots,
      effectiveSlots,
      downstreamBacklog,
      consecutiveFailures,
      cooldownUntilMs,
      pausedScopes: [...pausedScopes.entries()]
        .map(([scope, entry]) => ({
          scope,
          reason: entry.reason,
          pausedUntilMs: entry.pausedUntilMs,
        }))
        .sort((a, b) => a.scope.localeCompare(b.scope)),
    }
  }

  return {
    canSlotClaim(slotIndex: number, nowMs: number): boolean {
      if (maxSlots === 0) return false
      refreshState(nowMs)
      return slotIndex >= 0 && slotIndex < effectiveSlots
    },
    observeBacklog(backlog: number, nowMs: number): SlotGovernorSnapshot {
      if (Number.isFinite(backlog)) {
        downstreamBacklog = Math.max(0, Math.floor(backlog))
      }
      if (maxSlots <= 1) return getSnapshot(nowMs)

      const wasCoolingAndExpired = cooldownUntilMs !== null && nowMs >= cooldownUntilMs
      refreshState(nowMs)
      if (cooldownUntilMs !== null && nowMs < cooldownUntilMs) {
        return getSnapshot(nowMs)
      }

      if (downstreamBacklog >= highWatermark) {
        effectiveSlots = Math.max(minSlots, Math.floor(effectiveSlots / 2))
      } else if (
        !wasCoolingAndExpired &&
        downstreamBacklog <= lowWatermark &&
        consecutiveFailures === 0
      ) {
        stepUp()
      }
      return getSnapshot(nowMs)
    },
    recordSlotSuccess(nowMs: number): SlotGovernorSnapshot {
      consecutiveFailures = 0
      refreshState(nowMs)
      if (
        maxSlots > 1 &&
        cooldownUntilMs === null &&
        downstreamBacklog <= lowWatermark &&
        effectiveSlots < maxSlots
      ) {
        effectiveSlots = Math.min(maxSlots, effectiveSlots + 1)
      }
      return getSnapshot(nowMs)
    },
    recordSlotFailure(nowMs: number): SlotGovernorSnapshot {
      refreshState(nowMs)
      consecutiveFailures += 1
      if (maxSlots > 1 && consecutiveFailures >= failureBurstThreshold) {
        effectiveSlots = minSlots
        cooldownUntilMs = nowMs + failureCooldownMs
        mode = 'failure_throttled'
      }
      return getSnapshot(nowMs)
    },
    recordScopedFailure(scope: string, errorKind: string, nowMs: number): SlotGovernorSnapshot {
      refreshState(nowMs)
      const normalizedScope = scope.trim()
      const normalizedKind = errorKind.trim() || 'UNKNOWN'
      if (normalizedScope === '') return getSnapshot(nowMs)
      const key = `${normalizedScope}\0${normalizedKind}`
      const cutoff = nowMs - scopedWindowMs
      const stamps = (scopedFailures.get(key) ?? []).filter((ts) => ts > cutoff)
      stamps.push(nowMs)
      scopedFailures.set(key, stamps)
      if (stamps.length >= scopedBurstThreshold) {
        const pausedUntilMs = nowMs + scopedCooldownMs
        const existing = pausedScopes.get(normalizedScope)
        if (existing === undefined || pausedUntilMs > existing.pausedUntilMs) {
          pausedScopes.set(normalizedScope, { reason: normalizedKind, pausedUntilMs })
        }
        scopedFailures.delete(key)
      }
      return getSnapshot(nowMs)
    },
    recordScopedSuccess(scope: string, nowMs: number): SlotGovernorSnapshot {
      const normalizedScope = scope.trim()
      if (normalizedScope !== '') {
        const prefix = `${normalizedScope}\0`
        for (const key of scopedFailures.keys()) {
          if (key.startsWith(prefix)) scopedFailures.delete(key)
        }
        pausedScopes.delete(normalizedScope)
      }
      return getSnapshot(nowMs)
    },
    getPausedScopes(nowMs: number): readonly string[] {
      pruneScopes(nowMs)
      return [...pausedScopes.keys()].sort()
    },
    snapshot: getSnapshot,
  }
}
