/** 基础设施退避上限（2 小时），防止解析出异常长时间戳阻塞任务。 */
const MAX_RESET_WAIT_MS = 2 * 3600 * 1000

/** 基础设施退避阶梯（秒）：未解析出显式重置时间时退回 30s → 120s → 300s。 */
export const INFRA_BACKOFF_SECONDS = [30, 120, 300] as const

const FULL_DATETIME_UTC_OFFSET_RE =
  /\b(?:reset at|before)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const TIME_OF_DAY_UTC_OFFSET_RE =
  /\bbefore\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const ISO_RESET_RE =
  /\b(?:reset at|before|retry after)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/gi

function parseOffsetMinutes(hourSignStr: string, minStr?: string): number | null {
  const offsetHours = Number(hourSignStr)
  const offsetMins = minStr === undefined ? 0 : Number(minStr)
  if (
    !Number.isInteger(offsetHours) ||
    !Number.isInteger(offsetMins) ||
    offsetHours < -12 ||
    offsetHours > 14 ||
    offsetMins < 0 ||
    offsetMins >= 60
  ) {
    return null
  }
  const sign = hourSignStr.startsWith('-') ? -1 : 1
  return offsetHours * 60 + sign * offsetMins
}

function nextTimeOfDayMs(
  hour: number,
  minute: number,
  second: number,
  offsetMinutes: number,
  nowMs: number,
): number | null {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null
  const shifted = new Date(nowMs + offsetMinutes * 60_000)
  const baseMs =
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
      hour,
      minute,
      second,
    ) -
    offsetMinutes * 60_000
  if (baseMs > nowMs) return baseMs
  return baseMs + 24 * 3600 * 1000
}

/**
 * 从 `HARNESS_UNAVAILABLE` 错误详情中提取上游模型配额重置时间戳，
 * 在多个回退模型均给出重置时间时取最早解锁者并加 5 秒缓冲；无法解析或超出 2 小时则返回 `null`。
 */
export function parseQuotaResetDelaySeconds(
  detail: string | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (detail === undefined || detail.trim() === '') return null
  const candidates: number[] = []
  const pushIfWindow = (tsMs: number | null) => {
    if (tsMs === null || !Number.isFinite(tsMs)) return
    if (tsMs > nowMs && tsMs <= nowMs + MAX_RESET_WAIT_MS) candidates.push(tsMs)
  }

  for (const match of detail.matchAll(FULL_DATETIME_UTC_OFFSET_RE)) {
    const [, y, m, d, hh, mm, ss, offH, offM] = match
    const offset = offH === undefined ? null : parseOffsetMinutes(offH, offM)
    if (offset === null) continue
    const ts =
      Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss)) -
      offset * 60_000
    pushIfWindow(ts)
  }

  for (const match of detail.matchAll(TIME_OF_DAY_UTC_OFFSET_RE)) {
    const [, hh, mm, ss, offH, offM] = match
    const offset = offH === undefined ? null : parseOffsetMinutes(offH, offM)
    if (offset === null) continue
    const ts = nextTimeOfDayMs(
      Number(hh),
      Number(mm),
      ss === undefined ? 0 : Number(ss),
      offset,
      nowMs,
    )
    pushIfWindow(ts)
  }

  for (const match of detail.matchAll(ISO_RESET_RE)) {
    const isoStr = match[1]
    if (isoStr !== undefined) pushIfWindow(Date.parse(isoStr))
  }

  if (candidates.length === 0) return null
  const earliestMs = Math.min(...candidates)
  return Math.max(1, Math.ceil((earliestMs - nowMs) / 1000) + 5)
}

/**
 * 计算下一次基础设施退避秒数；返回 `undefined` 表示已耗尽退避轮次应暂停。
 * 当上游显式返回配额重置时间且连续次数 <= 6 时，等待到最早解锁点之后再重跑，避免提前暂停。
 */
export function computeInfraBackoffSeconds(
  consecutive: number,
  detail: string | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const ladderSeconds = INFRA_BACKOFF_SECONDS[consecutive - 1]
  const resetDelaySeconds = parseQuotaResetDelaySeconds(detail, nowMs)
  if (resetDelaySeconds !== null && consecutive <= 6) {
    return Math.max(ladderSeconds ?? 60, resetDelaySeconds)
  }
  return ladderSeconds
}
