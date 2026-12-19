/**
 * 跨 Worker 阶段模型路由共享冷却表（纯内存态，仅服务进程内并发避峰）。
 *
 * 当某一并发 worker 的 `(harness, model)` 命中上游 429 / 配额 / 503 过载信号时记录冷却截止时刻，
 * 同进程内其余 worker 在 `runWithModelFallbacks` 派发前跳过已知冷却候选，避免重复启动必败 CLI 子进程。
 * 永久配置错、工作区变脏、协议错或假正常收尾绝不写入共享冷却表。
 */

import {
  isUpstreamTransientAdmissionSignal,
  parseQuotaResetDelaySeconds,
} from '../shared/upstream-admission.js'

const DEFAULT_COOLDOWN_LADDER_SECONDS = [60, 180, 300] as const
const MIN_COOLDOWN_SECONDS = 5
const MAX_COOLDOWN_SECONDS = 2 * 3600

export interface StageRouteCooldownEntry {
  readonly key: string
  readonly harness: string
  readonly model: string | null
  readonly untilMs: number
  readonly consecutive: number
  readonly reason: string
}

/** 生成阶段路由冷却键；未显式指定模型时归并至 `<default>` 槽位。 */
export function stageRouteCooldownKey(harness: string, model: string | undefined): string {
  const normalizedModel = model?.trim()
  return `${harness}:${normalizedModel && normalizedModel !== '' ? normalizedModel : '<default>'}`
}

function summarizeReason(detail: string): string {
  const compact = detail.replace(/\s+/g, ' ').trim()
  return compact.length <= 160 ? compact : `${compact.slice(0, 157)}...`
}

export class StageRouteCooldownTracker {
  private readonly entries = new Map<string, StageRouteCooldownEntry>()

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  now(): number {
    return this.nowMs()
  }

  /** 若该路由当前仍在冷却窗口内则返回条目，否则返回 null。 */
  activeCooldown(harness: string, model: string | undefined): StageRouteCooldownEntry | null {
    const key = stageRouteCooldownKey(harness, model)
    const entry = this.entries.get(key)
    if (entry === undefined) return null
    if (entry.untilMs <= this.nowMs()) return null
    return entry
  }

  /**
   * 仅当错误详情携带明确上游瞬态准入/限流/过载信号时登记或延长冷却窗口。
   * 返回新建/更新后的冷却条目；非准入限流信号返回 null。
   */
  recordTransientFailure(
    harness: string,
    model: string | undefined,
    detail: string | undefined,
  ): StageRouteCooldownEntry | null {
    const now = this.nowMs()
    if (!isUpstreamTransientAdmissionSignal(detail, now)) {
      return null
    }
    const key = stageRouteCooldownKey(harness, model)
    const prev = this.entries.get(key)
    const consecutive = (prev?.consecutive ?? 0) + 1
    const explicitSeconds = parseQuotaResetDelaySeconds(detail, now)
    const ladderIndex = Math.min(consecutive - 1, DEFAULT_COOLDOWN_LADDER_SECONDS.length - 1)
    const fallbackSeconds = DEFAULT_COOLDOWN_LADDER_SECONDS[ladderIndex] ?? 60
    const rawSeconds = explicitSeconds ?? fallbackSeconds
    const clampedSeconds = Math.max(
      MIN_COOLDOWN_SECONDS,
      Math.min(MAX_COOLDOWN_SECONDS, rawSeconds),
    )
    const untilMs = Math.max(prev?.untilMs ?? 0, now + clampedSeconds * 1000)
    const normalizedModel = model?.trim()
    const entry: StageRouteCooldownEntry = {
      key,
      harness,
      model: normalizedModel && normalizedModel !== '' ? normalizedModel : null,
      untilMs,
      consecutive,
      reason: summarizeReason(detail ?? 'upstream transient admission failure'),
    }
    this.entries.set(key, entry)
    return entry
  }

  /** 该路由成功完成后立刻解除冷却并清零连续计数。 */
  recordSuccess(harness: string, model: string | undefined): void {
    this.entries.delete(stageRouteCooldownKey(harness, model))
  }

  /** 返回当前尚未过期的冷却条目（按最早解锁时间升序）。 */
  snapshot(): readonly StageRouteCooldownEntry[] {
    const now = this.nowMs()
    const active: StageRouteCooldownEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.untilMs > now) active.push(entry)
    }
    return active.sort((a, b) => a.untilMs - b.untilMs || a.key.localeCompare(b.key))
  }
}
