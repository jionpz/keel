export function readConsoleToken(): string {
  const meta = document.querySelector('meta[name="keel-console-token"]')
  return meta?.getAttribute('content') ?? ''
}

export function updateConsoleToken(token: string): void {
  if (token === '') return
  let meta = document.querySelector('meta[name="keel-console-token"]')
  if (meta === null) {
    meta = document.createElement('meta')
    meta.setAttribute('name', 'keel-console-token')
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', token)
}

/** 构造带安全站内回调地址的登录跳转 URL，避免会话过期后丢失正在处理的任务上下文。 */
export function buildLoginRedirectUrl(): string {
  if (typeof window === 'undefined') return '/login'
  const { pathname, search, hash } = window.location
  if (pathname === '/login') return '/login'
  const current = `${pathname}${search}${hash}`
  if (!current || current === '/' || !current.startsWith('/') || current.startsWith('//')) {
    return '/login'
  }
  return `/login?next=${encodeURIComponent(current)}`
}

/** 从 /login?next=... 解析安全的站内回调地址，使用 WHATWG URL 解析严格拒绝 Open Redirect 与控制字符绕过。 */
export function resolveSafeNextPath(search: string): string {
  const params = new URLSearchParams(search)
  const raw = params.get('next')
  if (!raw) return '/'
  const next = raw.trim()
  // 显式拒绝反斜杠与 ASCII 控制字符（防止浏览器 URL 规范化为跨源 host）
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) {
    return '/'
  }
  for (let i = 0; i < next.length; i += 1) {
    const code = next.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return '/'
  }
  const baseOrigin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://127.0.0.1'
  try {
    const parsed = new URL(next, baseOrigin)
    if (parsed.origin !== baseOrigin) return '/'
    if (parsed.pathname !== '/' && parsed.pathname !== '/index.html') return '/'
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return '/'
  }
}

export class ConsoleApiError extends Error {
  readonly status: number
  readonly kind?: string
  readonly detail?: string

  constructor(
    message: string,
    opts: { readonly status: number; readonly kind?: string; readonly detail?: string },
  ) {
    super(message)
    this.name = 'ConsoleApiError'
    this.status = opts.status
    if (opts.kind !== undefined) this.kind = opts.kind
    if (opts.detail !== undefined) this.detail = opts.detail
  }
}

const NON_STALE_CONFLICT_KINDS = new Set([
  'WORKSPACE_ERROR',
  'BUDGET_EXHAUSTED',
  'STALE_EVIDENCE',
  'SCOPE_VIOLATION',
  'PERMISSION_DENIED',
  'POLICY_DENIED',
])

/** 仅对「该待决已被其他终端处理 / 版本已替代」类冲突返回 true，避免吞掉工作区异常、预算上限或证据失效等真实错误。 */
export function isConflictApiError(err: unknown): boolean {
  if (err instanceof ConsoleApiError) {
    if (err.kind && NON_STALE_CONFLICT_KINDS.has(err.kind)) return false
    if (err.status === 409) {
      if (err.kind === 'CONFLICT' || err.kind === 'INVALID_TRANSITION') return true
    }
  }
  const text = err instanceof Error ? err.message : ''
  return (
    text.includes('不可人工答复') ||
    text.includes('已被替代') ||
    text.includes('已被处理') ||
    text.includes('版本已更新') ||
    text.includes('已不再处于等待人工')
  )
}

export function isStaleEvidenceApiError(err: unknown): boolean {
  return err instanceof ConsoleApiError && err.kind === 'STALE_EVIDENCE'
}

function formatApiErrorMessage(
  status: number,
  body: { readonly error?: string; readonly detail?: string },
  fallback: string,
): string {
  const rawErr = body.error?.trim() ?? ''
  const rawDetail = body.detail?.trim() ?? ''
  // 若后端返回了英文短码（如 ticket not found）但带中文 detail，优先直接展示清晰中文 detail
  if (rawDetail && (!rawErr || /^[a-z0-9_\s-]+$/i.test(rawErr))) {
    return rawDetail
  }
  if (rawErr && rawDetail && rawErr !== rawDetail) {
    return `${rawErr}：${rawDetail}`
  }
  if (rawErr) return rawErr
  if (rawDetail) return rawDetail
  return `${fallback}（HTTP ${status}）`
}

export interface RawLogChunkResponse {
  readonly ok: boolean
  readonly run_id: string
  readonly stream: 'stdout' | 'stderr' | 'verify'
  readonly segment: number
  readonly offset: number
  readonly next_offset: number
  readonly total_bytes: number
  readonly text: string
  readonly eof: boolean
  readonly rotated: boolean
  readonly truncated: boolean
  readonly closed: boolean
  readonly next_segment?: number
}

export function fetchRawLogChunk(input: {
  readonly runId: string
  readonly stream: 'stdout' | 'stderr' | 'verify'
  readonly segment?: number
  readonly offset?: number
  readonly maxBytes?: number
}): Promise<RawLogChunkResponse> {
  const params = new URLSearchParams({
    run_id: input.runId,
    stream: input.stream,
    segment: String(input.segment ?? 0),
    offset: String(input.offset ?? 0),
    max_bytes: String(input.maxBytes ?? 16384),
  })
  return fetchJSON<RawLogChunkResponse>(`/api/v1/logs/stream?${params.toString()}`)
}

export async function fetchJSON<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' })
  if (res.status === 401) {
    window.location.replace(buildLoginRedirectUrl())
    throw new ConsoleApiError('登录已过期，正在跳转登录页', { status: 401 })
  }
  if (!res.ok) {
    let body: { error?: string; detail?: string; kind?: string } = {}
    try {
      body = (await res.json()) as { error?: string; detail?: string; kind?: string }
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new ConsoleApiError(formatApiErrorMessage(res.status, body, '加载失败'), {
      status: res.status,
      ...(body.kind === undefined ? {} : { kind: body.kind }),
      ...(body.detail === undefined ? {} : { detail: body.detail }),
    })
  }
  return (await res.json()) as T
}

export async function postAction<
  T extends { ok?: boolean; error?: string; detail?: string; summary?: string },
>(url: string, payload: Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-keel-console': readConsoleToken(),
    },
    body: JSON.stringify(payload),
  })
  if (res.status === 401) {
    window.location.replace(buildLoginRedirectUrl())
    throw new ConsoleApiError('登录已过期，正在跳转登录页', { status: 401 })
  }
  const data = (await res.json().catch(() => ({}))) as T & { kind?: string }
  if (!res.ok || data.ok === false) {
    throw new ConsoleApiError(formatApiErrorMessage(res.status, data, '操作失败'), {
      status: res.status,
      ...(data.kind === undefined ? {} : { kind: data.kind }),
      ...(data.detail === undefined ? {} : { detail: data.detail }),
    })
  }
  return data
}
