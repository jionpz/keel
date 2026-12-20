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
}

export interface SlotGovernorSnapshot {
  readonly mode: SlotGovernorMode
  readonly maxSlots: number
  readonly minSlots: number
  readonly effectiveSlots: number
  readonly downstreamBacklog: number
  readonly consecutiveFailures: number
  readonly cooldownUntilMs: number | null
}

export interface TicketSlotGovernor {
  canSlotClaim(slotIndex: number, nowMs: number): boolean
  observeBacklog(downstreamBacklog: number, nowMs: number): SlotGovernorSnapshot
  recordSlotSuccess(nowMs: number): SlotGovernorSnapshot
  recordSlotFailure(nowMs: number): SlotGovernorSnapshot
  snapshot(nowMs: number): SlotGovernorSnapshot
}

const DEFAULT_FAILURE_BURST_THRESHOLD = 3
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000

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

  let effectiveSlots = maxSlots
  let downstreamBacklog = 0
  let consecutiveFailures = 0
  let cooldownUntilMs: number | null = null
  let mode: SlotGovernorMode = 'normal'

  const stepUp = (): void => {
    if (effectiveSlots < maxSlots) {
      effectiveSlots = Math.min(
        maxSlots,
        effectiveSlots + Math.max(1, Math.ceil((maxSlots - effectiveSlots) / 2)),
      )
    }
  }

  const refreshState = (nowMs: number): void => {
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
    snapshot: getSnapshot,
  }
}
