/** 基础设施退避上限（2 小时），防止解析出异常长时间戳阻塞任务。 */
const MAX_RESET_WAIT_MS = 2 * 3600 * 1000

/** 基础设施退避阶梯（秒）：保守模式下未解析出显式重置时间时退回 30s → 120s → 300s，第 4 次转 PAUSED。 */
export const INFRA_BACKOFF_SECONDS = [30, 120, 300] as const

/** 高自治模式下无显式重置时间时的低频观察阶梯（秒）：封顶 900s（15 分钟）并释放租约等待，由根预算与截止期封顶。 */
export const HIGH_AUTONOMY_INFRA_BACKOFF_SECONDS = [30, 120, 300, 600, 900] as const

const FULL_DATETIME_UTC_OFFSET_RE =
  /\b(?:reset at|before)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const TIME_OF_DAY_UTC_OFFSET_RE =
  /\bbefore\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const ISO_RESET_RE =
  /\b(?:reset at|before|retry after)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/gi

const EXPLICIT_RETRY_AFTER_RE =
  /\b(?:retry[-_ ]?after\s*[:= ]\s*|wait\s+)(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hr|hours?)?\b/gi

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

  let explicitRelativeSeconds: number | null = null
  for (const match of detail.matchAll(EXPLICIT_RETRY_AFTER_RE)) {
    const rawNum = Number(match[1])
    if (!Number.isFinite(rawNum) || rawNum <= 0) continue
    const unit = (match[2] ?? 's').toLowerCase()
    const delayMs = unit.startsWith('ms')
      ? rawNum
      : unit.startsWith('h')
        ? rawNum * 3600_000
        : unit === 'm' || unit.startsWith('min')
          ? rawNum * 60_000
          : rawNum * 1000
    if (delayMs > 0 && delayMs <= MAX_RESET_WAIT_MS) {
      const secs = Math.max(1, Math.ceil(delayMs / 1000))
      explicitRelativeSeconds =
        explicitRelativeSeconds === null ? secs : Math.min(explicitRelativeSeconds, secs)
    }
  }

  if (candidates.length === 0) return explicitRelativeSeconds
  const earliestMs = Math.min(...candidates)
  const timestampDelaySeconds = Math.max(1, Math.ceil((earliestMs - nowMs) / 1000) + 5)
  return explicitRelativeSeconds === null
    ? timestampDelaySeconds
    : Math.min(timestampDelaySeconds, explicitRelativeSeconds)
}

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
