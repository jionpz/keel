import { RightOutlined } from '@ant-design/icons'
import { type ReactNode, useId, useState } from 'react'
import { SmoothCollapse } from './SmoothCollapse.js'

interface DisclosureProps {
  readonly summary: ReactNode
  readonly children: ReactNode
  readonly defaultOpen?: boolean
  readonly className?: string
  readonly buttonClassName?: string
  readonly bodyClassName?: string
}

/** 统一的可折叠披露控件（替代无动画的原生 details/summary） */
export function Disclosure({
  summary,
  children,
  defaultOpen = false,
  className,
  buttonClassName,
  bodyClassName,
}: DisclosureProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  return (
    <div className={`keel-disclosure${className ? ` ${className}` : ''}`} data-open={open}>
      <button
        type="button"
        className={`keel-disclosure-btn${buttonClassName ? ` ${buttonClassName}` : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <RightOutlined className={`keel-disclosure-chevron${open ? ' expanded' : ''}`} />
        <span className="keel-disclosure-summary">{summary}</span>
      </button>
      <div id={panelId}>
        <SmoothCollapse open={open} className={bodyClassName}>
          <div className="keel-disclosure-body">{children}</div>
        </SmoothCollapse>
      </div>
    </div>
  )
}
