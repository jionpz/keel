export function readConsoleToken(): string {
  const meta = document.querySelector('meta[name="keel-console-token"]')
  return meta?.getAttribute('content') ?? ''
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
