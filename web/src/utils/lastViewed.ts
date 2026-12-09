// 记录用户上次打开控制台的时间，用于「自上次查看以来无进展」的卡住判定。
// 单用户单浏览器场景，只存 localStorage，不涉及服务端。
const STORAGE_KEY = 'keel-last-viewed-at'

export function loadLastViewedMs(): number | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const ms = Number(raw)
    return Number.isFinite(ms) && ms > 0 ? ms : null
  } catch {
    return null
  }
}

export function persistLastViewedMs(ms: number = Date.now()): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(STORAGE_KEY, String(ms))
  } catch {
    // 忽略存储配额或隐私模式异常
  }
}
