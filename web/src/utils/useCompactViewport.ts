import { useEffect, useState } from 'react'

export const MOBILE_TRIAGE_MEDIA_QUERY = '(max-width: 720px)'

function readMediaMatch(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(query).matches
}

/** 响应式监听紧凑视口（默认 <= 720px 手机竖屏），用于拍板中心切换竖屏卡片流。 */
export function useCompactViewport(query: string = MOBILE_TRIAGE_MEDIA_QUERY): boolean {
  const [matches, setMatches] = useState<boolean>(() => readMediaMatch(query))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    setMatches(mql.matches)
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches)
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    }
    mql.addListener(onChange)
    return () => mql.removeListener(onChange)
  }, [query])

  return matches
}
