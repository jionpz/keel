import { CheckOutlined, CopyOutlined, ExportOutlined, PictureOutlined } from '@ant-design/icons'
import { Button } from 'antd'
import { isValidElement, type ReactNode } from 'react'
import type { Components, UrlTransform } from 'react-markdown'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useCopyFeedback } from '../utils/uiHelpers.js'

interface MarkdownContentProps {
  readonly content: string
  readonly className?: string
}

const SAFE_LINK_RE = /^(?:https?:\/\/|mailto:)/i
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i

function isSafeLink(href: string | undefined): href is string {
  return typeof href === 'string' && SAFE_LINK_RE.test(href.trim())
}

function extractTextFromNode(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractTextFromNode).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextFromNode(node.props.children)
  }
  return ''
}

function CopyablePre({ children }: { readonly children?: ReactNode }) {
  const { copiedKey, failedKey, copy } = useCopyFeedback()
  const codeText = extractTextFromNode(children).replace(/\n$/, '')
  return (
    <div style={{ position: 'relative' }}>
      {codeText ? (
        <Button
          size="small"
          type="text"
          icon={
            copiedKey === 'code' ? <CheckOutlined className="keel-check-pop" /> : <CopyOutlined />
          }
          onClick={() => void copy('code', codeText)}
          style={{
            position: 'absolute',
            top: 4,
            right: 4,
            fontSize: 11,
            height: 22,
            paddingInline: 6,
            zIndex: 1,
          }}
        >
          {copiedKey === 'code' ? '已复制' : failedKey === 'code' ? '失败' : '复制'}
        </Button>
      ) : null}
      <pre>{children}</pre>
    </div>
  )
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
          <PictureOutlined style={{ marginRight: 4, fontSize: 11 }} />
          {label}
          <ExportOutlined style={{ marginLeft: 3, fontSize: 9 }} />
        </a>
      )
    }
    return <span>[图片：{alt?.trim() || '未命名图片'}]</span>
  },
  pre({ children }) {
    return <CopyablePre>{children}</CopyablePre>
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
    return <input type={type} disabled readOnly />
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
