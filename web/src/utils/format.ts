export function shortId(id: string | null | undefined): string {
  if (!id) return '—'
  return id.length > 8 ? id.slice(0, 8) : id
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—'
  return sha.length > 7 ? sha.slice(0, 7) : sha
}

export function shortRepo(url: string | null | undefined): string {
  if (!url) return '未关联仓库'
  const cleaned = url.replace(/\.git$/i, '').replace(/\/+$/, '')
  const ssh = /^[^@]+@[^:]+:(.+)$/.exec(cleaned)
  if (ssh?.[1]) return ssh[1]
  try {
    const parsed = new URL(cleaned)
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    if (parts.length === 1) return parts[0] ?? cleaned
    return parsed.host || cleaned
  } catch {
    const segs = cleaned.split('/').filter(Boolean)
    return segs[segs.length - 1] ?? cleaned
  }
}

export function shortRepoTitle(url: string | null | undefined): string {
  const full = shortRepo(url)
  const parts = full.split('/')
  return parts[parts.length - 1] ?? full
}

export function repoBrowserUrl(
  url: string | null | undefined,
  provider?: string | null,
): string | null {
  if (!url) return null
  if (url.startsWith('https://') || url.startsWith('http://')) {
    return url.replace(/\.git$/i, '')
  }
  if (provider === 'github') {
    const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(url)
    if (scp !== null) {
      const host = scp[1] as string
      const path = (scp[2] as string).replace(/\.git$/i, '').replace(/^\/+/, '')
      return `https://${host}/${path}`
    }
    if (url.startsWith('ssh://')) {
      try {
        const parsed = new URL(url)
        return `https://${parsed.hostname}${parsed.pathname.replace(/\.git$/i, '')}`
      } catch {
        return null
      }
    }
  }
  return null
}

/** 由仓库远端 URL 与 `owner/repo#N` 推导原 GitHub Issue 浏览器链接，供工作台与分诊台一键返回原单。 */
export function deriveExternalIssueUrl(
  repoUrl: string | null | undefined,
  externalIssue: string | null | undefined,
  provider?: string | null,
): string | null {
  const trimmed = externalIssue?.trim() ?? ''
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/.exec(trimmed)
  if (!match) return null
  const extOwner = match[1]
  const extRepo = match[2]
  const num = match[3]
  const baseRepo = repoBrowserUrl(repoUrl, provider ?? 'github')
  if (baseRepo) {
    try {
      const origin = new URL(baseRepo).origin
      return `${origin}/${extOwner}/${extRepo}/issues/${num}`
    } catch {
      // 回退默认拼接
    }
  }
  return `https://github.com/${extOwner}/${extRepo}/issues/${num}`
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return String(iso)
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function fmtListTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function fmtDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const totalSec = Math.floor(sec)
  const mins = Math.floor(totalSec / 60)
  const remSec = totalSec % 60
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMin = mins % 60
  if (hours < 24) return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`
}

export function fmtCost(usd: string | number | null | undefined): string {
  if (usd === null || usd === undefined || usd === '') return '—'
  const n = Number(usd)
  if (!Number.isFinite(n)) return '—'
  return n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`
}

export function fmtRelativeSince(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '暂无信号'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '暂无信号'
  const diff = Math.max(0, nowMs - ms)
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前更新`
  return `${fmtDurationMs(diff)}前更新`
}

export type LivenessTone = 'active' | 'silent' | 'stuck' | 'none'

export function evaluateLiveness(
  lastProgressAt: string | null | undefined,
  silenceThresholdMs: number | null | undefined,
  nowMs = Date.now(),
): { tone: LivenessTone; label: string } {
  if (!lastProgressAt) return { tone: 'none', label: '暂无进展信号' }
  const ms = Date.parse(lastProgressAt)
  if (!Number.isFinite(ms)) return { tone: 'none', label: '暂无进展信号' }
  const age = Math.max(0, nowMs - ms)
  if (
    silenceThresholdMs !== null &&
    silenceThresholdMs !== undefined &&
    age >= silenceThresholdMs
  ) {
    return { tone: 'stuck', label: `可能卡死 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
  }
  if (age > 30_000) {
    return { tone: 'silent', label: `沉默 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
  }
  return { tone: 'active', label: `执行中 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
}

export function extractIssueRefNumber(externalIssue: string | null | undefined): string | null {
  if (!externalIssue) return null
  const match = /#(\d+)/.exec(externalIssue)
  if (match?.[1]) return `#${match[1]}`
  return externalIssue
}

export interface ParsedDiffLine {
  readonly id: string
  readonly text: string
}

export interface ParsedDiffFile {
  readonly file: string
  readonly added: number
  readonly removed: number
  readonly lines: readonly ParsedDiffLine[]
}

export function parseUnifiedDiff(patch: string): ParsedDiffFile[] {
  if (!patch) return []
  const sections = patch.split(/^diff --git /m).filter(Boolean)
  return sections.map((section) => {
    const rawLines = section.split('\n')
    const header = rawLines[0] ?? ''
    const fileMatch = /b\/([^\s]+)/.exec(header)
    const file = fileMatch?.[1] ?? header
    let added = 0
    let removed = 0
    const lines: ParsedDiffLine[] = rawLines.map((text, idx) => {
      if (text.startsWith('+') && !text.startsWith('+++')) added += 1
      else if (text.startsWith('-') && !text.startsWith('---')) removed += 1
      return { id: `${file}:${idx}`, text }
    })
    return {
      file,
      added,
      removed,
      lines,
    }
  })
}
