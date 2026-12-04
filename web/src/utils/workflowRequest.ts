export interface ParsedWorkflowRequest {
  readonly title: string
  readonly body: string | null
  readonly sourceUrl: string | null
}

const SOURCE_FOOTER_RE = /(?:^|\n+)来源[：:]\s*(https?:\/\/\S+)\s*$/
const GITHUB_ISSUE_HEADER_RE = /^GitHub\s+issue\s+\S+\s*[：:]\s*(.*)$/i
const HEADING_PREFIX_RE = /^#{1,6}\s+/

/** 从长文本的首句或前 maxLen 个字符中提取可读短标题。 */
function summarizeTitle(text: string, maxLen = 60): string {
  const firstSentence = /[。！？]|\.\s/.exec(text)
  if (firstSentence !== null) {
    const end = firstSentence.index + 1
    if (end >= 12 && end <= 72) {
      return text.slice(0, end).trim()
    }
  }
  const chars = Array.from(text)
  if (chars.length <= maxLen) return text
  return `${chars.slice(0, maxLen).join('').trimEnd()}…`
}

/** 根据非 GitHub 头部文本推导标题与正文（避免短文本被重复展示）。 */
function parsePlainContent(
  content: string,
  fallbackTitle: string,
): { readonly title: string; readonly body: string | null } {
  const trimmed = content.trim()
  if (!trimmed) {
    return { title: fallbackTitle, body: null }
  }

  const lines = trimmed.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  const rest = lines.slice(1).join('\n').trim()

  if (rest.length > 0) {
    const cleanFirst = firstLine.replace(HEADING_PREFIX_RE, '').trim()
    const firstChars = Array.from(cleanFirst)
    if (firstChars.length <= 80) {
      return {
        title: cleanFirst || fallbackTitle,
        body: rest,
      }
    }
    return {
      title: summarizeTitle(cleanFirst),
      body: trimmed,
    }
  }

  const clean = trimmed.replace(HEADING_PREFIX_RE, '').trim()
  if (!clean) {
    return { title: fallbackTitle, body: null }
  }
  if (Array.from(clean).length <= 60) {
    return { title: clean, body: null }
  }
  return {
    title: summarizeTitle(clean),
    body: clean,
  }
}

/**
 * 将 `managed_workflow.request` 拆分为标题、正文与可选来源 URL。
 *
 * 兼容两类输入：
 *   1. `managed-ingress.ts` 接入的 GitHub issue 文本（`GitHub issue owner/repo#N：title\n\nbody\n\n来源：url`）；
 *   2. CLI / 多行 Markdown 或单行自由文本请求。
 */
export function parseWorkflowRequest(
  request: string | null | undefined,
  fallbackTitle = '托管工作流',
): ParsedWorkflowRequest {
  if (typeof request !== 'string' || !request.trim()) {
    return { title: fallbackTitle, body: null, sourceUrl: null }
  }

  const normalized = request.replace(/\r\n?/g, '\n').trim()
  let sourceUrl: string | null = null
  let content = normalized

  const footerMatch = SOURCE_FOOTER_RE.exec(normalized)
  if (footerMatch !== null) {
    sourceUrl = footerMatch[1] ?? null
    content = normalized.slice(0, footerMatch.index).trimEnd()
  }

  if (!content) {
    return { title: fallbackTitle, body: null, sourceUrl }
  }

  const lines = content.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  const rest = lines.slice(1).join('\n').trim()

  const githubMatch = GITHUB_ISSUE_HEADER_RE.exec(firstLine)
  if (githubMatch !== null) {
    const headerTitle = (githubMatch[1] ?? '').trim()
    if (headerTitle) {
      return {
        title: headerTitle,
        body: rest || null,
        sourceUrl,
      }
    }
    if (rest) {
      const derived = parsePlainContent(rest, fallbackTitle)
      return {
        title: derived.title,
        body: derived.body ?? rest,
        sourceUrl,
      }
    }
    return { title: fallbackTitle, body: null, sourceUrl }
  }

  const plain = parsePlainContent(content, fallbackTitle)
  return {
    title: plain.title,
    body: plain.body,
    sourceUrl,
  }
}

/** 返回适合列表、面包屑与下拉框展示的简洁工作流标题。 */
export function workflowDisplayTitle(
  request: string | null | undefined,
  fallbackTitle = '未命名工作流',
): string {
  return parseWorkflowRequest(request, fallbackTitle).title
}
