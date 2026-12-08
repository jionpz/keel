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
    window.location.replace('/login')
    throw new Error('登录已过期，正在跳转登录页')
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: string; detail?: string }
      if (body.detail) detail = `${body.error ? `${body.error}：` : ''}${body.detail}`
      else if (body.error) detail = body.error
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new Error(detail)
  }
  return (await res.json()) as T
}

export async function postAction<T extends { ok?: boolean; error?: string }>(
  url: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-keel-console': readConsoleToken(),
    },
    body: JSON.stringify(payload),
  })
  if (res.status === 401) {
    window.location.replace('/login')
    throw new Error('登录已过期，正在跳转登录页')
  }
  const data = (await res.json().catch(() => ({}))) as T
  if (!res.ok || data.ok === false) {
    throw new Error(data.error ?? `操作失败（HTTP ${res.status}）`)
  }
  return data
}
