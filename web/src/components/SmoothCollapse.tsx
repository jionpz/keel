import { type ReactNode, useEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '../utils/uiHelpers.js'

interface SmoothCollapseProps {
  readonly open: boolean
  readonly children: ReactNode
  readonly className?: string | undefined
  readonly id?: string | undefined
}

/** 检测是否处于真实浏览器布局环境（jsdom 无真实过渡动画） */
function canAnimateCollapse(reducedMotion: boolean): boolean {
  if (reducedMotion || typeof window === 'undefined') return false
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false
  return typeof window.requestAnimationFrame === 'function'
}

/**
 * 可打断、无闪烁的平滑折叠容器。
 * - 关闭立即标 `inert` 并释放内部焦点，避免键盘 Tab 落入正在消失的控件；
 * - 中途再次点击会立即反向接上，不跳帧。
 */
export function SmoothCollapse({ open, children, className, id }: SmoothCollapseProps) {
  const reducedMotion = usePrefersReducedMotion()
  const animate = canAnimateCollapse(reducedMotion)
  const [mounted, setMounted] = useState(open)
  const [visualOpen, setVisualOpen] = useState(open)
  const innerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!animate) {
      setMounted(open)
      setVisualOpen(open)
      return undefined
    }

    if (open) {
      setMounted(true)
      const raf = window.requestAnimationFrame(() => {
        setVisualOpen(true)
      })
      return () => window.cancelAnimationFrame(raf)
    }

    const el = innerRef.current
    if (el) {
      el.inert = true
      if (typeof document !== 'undefined') {
        const active = document.activeElement as HTMLElement | null
        if (active && el.contains(active)) {
          active.blur()
        }
      }
    }
    setVisualOpen(false)
    const fallback = window.setTimeout(() => {
      setMounted(false)
    }, 240)
    return () => window.clearTimeout(fallback)
  }, [open, animate])

  useEffect(() => {
    const el = innerRef.current
    if (!el) return
    el.inert = !open
  }, [open])

  useEffect(() => {
    const el = innerRef.current
    if (!el || !animate) return undefined
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target !== el || e.propertyName !== 'grid-template-rows') return
      if (!open) setMounted(false)
    }
    el.addEventListener('transitionend', onTransitionEnd)
    return () => el.removeEventListener('transitionend', onTransitionEnd)
  }, [open, animate])

  if (!mounted) return null

  return (
    <div
      id={id}
      ref={innerRef}
      className={`keel-collapse${className ? ` ${className}` : ''}`}
      data-open={visualOpen ? 'true' : 'false'}
      aria-hidden={!open}
    >
      <div className="keel-collapse-inner">
        <div className="keel-collapse-content">{children}</div>
      </div>
    </div>
  )
}
