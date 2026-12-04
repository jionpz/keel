import type { Components, UrlTransform } from 'react-markdown'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'

interface MarkdownContentProps {
  readonly content: string
  readonly className?: string
}

const SAFE_LINK_RE = /^(?:https?:\/\/|mailto:)/i
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i

function isSafeLink(href: string | undefined): href is string {
  return typeof href === 'string' && SAFE_LINK_RE.test(href.trim())
}

const markdownUrlTransform: UrlTransform = (value, key, node) => {
  if (key === 'src' && node.tagName === 'img' && SAFE_DATA_IMAGE_RE.test(value.trim())) {
    return value.trim()
  }
  return defaultUrlTransform(value)
}

const MARKDOWN_COMPONENTS: Components = {
  a({ href, children }) {
    if (!isSafeLink(href)) {
      return <span>{children}</span>
    }
    return (
      <a href={href.trim()} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    )
  },
  img({ src, alt }) {
    const trimmed = typeof src === 'string' ? src.trim() : ''
    const label = alt?.trim() || '查看原图'
    // 控制台 CSP 仅允许同源或安全位图 data: 图片（排除 SVG）；外链图片改为安全外链，避免破图
    if (
      SAFE_DATA_IMAGE_RE.test(trimmed) ||
      (trimmed.startsWith('/') && !trimmed.startsWith('//'))
    ) {
      return <img src={trimmed} alt={alt ?? ''} loading="lazy" />
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return (
        <a href={trimmed} target="_blank" rel="noopener noreferrer" className="keel-md-img-link">
          [图片：{label}]
        </a>
      )
    }
    return <span>[图片：{alt?.trim() || ''}]</span>
  },
  table({ children }) {
    return (
      <div className="keel-md-table-wrap">
        <table>{children}</table>
      </div>
    )
  },
  input({ type, checked }) {
    if (type === 'checkbox') {
      return (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          disabled
          readOnly
          className="keel-md-checkbox"
        />
      )
    }
    return <input type={type} readOnly />
  },
}

/** 渲染受控 GFM Markdown（禁用原始 HTML，拦截非 http/https/mailto 链接）。 */
export function MarkdownContent({ content, className }: MarkdownContentProps) {
  return (
    <div className={className ? `keel-markdown ${className}` : 'keel-markdown'}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={markdownUrlTransform}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </Markdown>
    </div>
  )
}
