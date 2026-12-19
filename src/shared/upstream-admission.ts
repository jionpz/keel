/**
 * 上游模型准入错误与配额重置窗口纯函数解析（Control Plane 与 Execution Plane 共用单一事实源）。
 */

/** 基础设施退避上限（2 小时），防止解析出异常长时间戳阻塞任务。 */
const MAX_RESET_WAIT_MS = 2 * 3600 * 1000

const PERMANENT_HARNESS_CONFIG_ERROR_RE =
  /\[claude-code:unrecognized_model\]|\bunrecognized[_ -]?model\b|\bmodel[_ -]?not[_ -]?found\b|\binvalid[_ -]?model\b|\bunknown model\b|does not exist or you do not have access|找不到可用的 .* CLI|\bcommand not found\b|\bENOENT\b|\binvalid_api_key\b|authentication_error|permission_denied|\bHTTP 40[13]\b|\bunauthorized\b|invalid_request_error|unsupported_parameter|context_length_exceeded/i

const UPSTREAM_TRANSIENT_ADMISSION_SIGNAL_RE =
  /\b429\b|too many requests|request rejected \(429\)|rate[_ -]?limit|rate limited|\bquota\b|insufficient_quota|resource_exhausted|\b529\b|overloaded|overloaded_error|server_overloaded|\bHTTP 503\b|503 service unavailable|503 channel busy|当前所有(?:已授权.*|候选)模型路由均在冷却期内/i

const FULL_DATETIME_UTC_OFFSET_RE =
  /\b(?:reset at|before)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const TIME_OF_DAY_UTC_OFFSET_RE =
  /\bbefore\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*UTC([+-]\d{1,2})(?::(\d{2}))?/gi

const ISO_RESET_RE =
  /\b(?:reset at|before|retry after)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/gi

const EXPLICIT_RETRY_AFTER_RE =
  /\b(?:retry[-_ ]?after\s*[:= ]\s*|wait\s+)(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hr|hours?)?\b/gi

/**
 * 判断以 `HARNESS_UNAVAILABLE` 上报的错误详情是否属于确定性永久配置/鉴权/模型错误。
 * 命中时不得写入 `infra_backoff` 热循环重试，也不得豁免有效业务尝试预算或写入共享冷却表。
 */
export function isPermanentHarnessConfigError(detail: string | undefined): boolean {
  if (detail === undefined || detail.trim() === '') return false
  return PERMANENT_HARNESS_CONFIG_ERROR_RE.test(detail)
}

/**
 * 判断错误详情是否携带明确的上游准入限流/配额/过载/路由冷却信号。
 * 通用 `HARNESS_UNAVAILABLE`、永久配置错误及工作区已变更失败均返回 `false`。
 */
export function isUpstreamTransientAdmissionSignal(
  detail: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (detail === undefined || detail.trim() === '') return false
  if (isPermanentHarnessConfigError(detail)) return false
  if (detail.includes('工作区已被前一次尝试修改或处于不确定状态')) return false
  if (UPSTREAM_TRANSIENT_ADMISSION_SIGNAL_RE.test(detail)) return true
  return parseQuotaResetDelaySeconds(detail, nowMs) !== null
}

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
    const delayMs =
      unit === 'ms' || unit.startsWith('millisecond')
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
