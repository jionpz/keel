import { useCallback, useEffect, useRef, useState } from 'react'

/** 判断当前运行平台是否为 Apple macOS / iOS */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return true
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    ''
  return /mac|iphone|ipad|ipod/i.test(platform)
}

/** 响应式监听系统「减少动态效果」偏好 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  })

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(mq.matches)
    update()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update)
      return () => mq.removeEventListener('change', update)
    }
    mq.addListener(update)
    return () => mq.removeListener(update)
  }, [])

  return reduced
}

/** 复制文本到剪贴板，优先 Clipboard API，不支持时降级到 execCommand 并确保清理节点与恢复焦点 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 某些非安全上下文或权限受限场景降级处理
    }
  }
  if (typeof document === 'undefined') return false
  const prevFocus = document.activeElement as HTMLElement | null
  const area = document.createElement('textarea')
  try {
    area.value = text
    area.setAttribute('readonly', 'true')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    area.style.pointerEvents = 'none'
    document.body.appendChild(area)
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
    if (prevFocus && typeof prevFocus.focus === 'function') {
      prevFocus.focus({ preventScroll: true })
    }
  }
}

/** 为按钮/胶囊提供原地「复制 → 已复制对勾 / 失败提示」反馈并自动收回 */
export function useCopyFeedback(resetMs = 1600) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const copy = useCallback(
    async (key: string, text: string) => {
      const ok = await copyToClipboard(text)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      if (!ok) {
        setCopiedKey(null)
        setFailedKey(key)
        timerRef.current = window.setTimeout(() => {
          setFailedKey((curr) => (curr === key ? null : curr))
        }, resetMs)
        return false
      }
      setFailedKey(null)
      setCopiedKey(key)
      timerRef.current = window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr))
      }, resetMs)
      return true
    },
    [resetMs],
  )

  return { copiedKey, failedKey, copy }
}
