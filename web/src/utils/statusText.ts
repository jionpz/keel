import type { ConsoleMeta } from '../types.js'

const MANAGED_STATUS_LABELS: Readonly<Record<string, string>> = {
  ROUTING: '规划中',
  PENDING: '等待依赖',
  READY: '排队等待',
  RUNNING: '进行中',
  WAITING_HUMAN: '待你处理',
  WAITING_GATEWAY: '等待网关',
  PAUSED: '已暂停',
  PR_OPENED: '进行中',
  CHECKING: '进行中',
  PR_READY: '已完成',
  PR_CHECKS_FAILED: '已失败',
  MERGING: '合并中',
  MERGED: '已完成',
  ARCHIVED: '已归档',
  DONE: '已完成',
  FAILED: '已失败',
  CANCELLED: '已取消',
  SUCCEEDED: '已成功',
}

const LEGACY_STATUS_LABELS: Readonly<Record<string, string>> = {
  'S-NEW': '进行中',
  'S-NEED_CLARIFICATION': '待你处理',
  'S-PM_ANALYZING': '进行中',
  'S-BRAINSTORM': '进行中',
  'S-RFC_DRAFT': '进行中',
  'S-RFC_READY': '进行中',
  'S-DEVELOPING': '进行中',
  'S-HUMAN_REVIEW': '待你处理',
  'S-QA': '进行中',
  'S-REVIEW': '进行中',
  'S-REVISING': '进行中',
  'S-PR_OPEN': 'PR 待合并',
  'S-PAUSED': '已暂停',
  'S-DONE': '已完成',
  'S-FAILED': '已失败',
  'S-REJECTED': '已放弃',
  'S-ABANDONED': '已放弃',
}

/**
 * 主界面只展示统一的人话状态；原始状态码只允许出现在「技术详情」。
 * 已知状态优先本地词表，未知状态才回退 meta 文案，最后给中性占位，避免泄漏内部代码。
 */
export function humanStatusLabel(status: string, meta?: ConsoleMeta | null): string {
  const key = status.trim()
  if (!key) return '状态未知'
  const isLegacy = key.startsWith('S-')
  const labels = isLegacy ? LEGACY_STATUS_LABELS : MANAGED_STATUS_LABELS
  return (
    labels[key] ??
    (isLegacy ? meta?.statusLabels?.[key] : meta?.managedStatusLabels?.[key]) ??
    '状态未知'
  )
}

export type StatusTone = 'running' | 'waiting' | 'done' | 'failed' | 'paused' | 'neutral'

/** 统一工作项状态与视觉语义色映射，确保所有视图同一状态同一颜色。 */
export function statusToneOf(
  status: string,
  opts?: {
    readonly needsHuman?: boolean
    readonly decisionStatus?: string | null
    readonly controlMode?: string | null
  },
): StatusTone {
  const key = status.trim()
  if (
    key === 'FAILED' ||
    key === 'PR_CHECKS_FAILED' ||
    key === 'CANCELLED' ||
    key === 'S-FAILED' ||
    key === 'S-REJECTED' ||
    key === 'S-ABANDONED'
  ) {
    return 'failed'
  }
  if (
    key === 'DONE' ||
    key === 'PR_READY' ||
    key === 'MERGED' ||
    key === 'ARCHIVED' ||
    key === 'SUCCEEDED' ||
    key === 'S-DONE'
  ) {
    return 'done'
  }
  if (opts?.needsHuman) return 'waiting'
  if (opts?.controlMode === 'paused') return 'paused'
  if (opts?.decisionStatus === 'PROCESSING' && key === 'WAITING_HUMAN') return 'running'
  if (key === 'PAUSED' || key === 'S-PAUSED') {
    return 'paused'
  }
  if (
    key === 'WAITING_HUMAN' ||
    key === 'S-HUMAN_REVIEW' ||
    key === 'S-NEED_CLARIFICATION' ||
    key === 'S-PR_OPEN'
  ) {
    return 'waiting'
  }
  if (key === 'PENDING' || key === 'READY' || key === 'WAITING_GATEWAY') {
    return 'neutral'
  }
  if (
    key === 'RUNNING' ||
    key === 'CHECKING' ||
    key === 'PR_OPENED' ||
    key === 'ROUTING' ||
    key.startsWith('S-')
  ) {
    return 'running'
  }
  return 'neutral'
}

export function antdTagColor(tone: StatusTone): string {
  switch (tone) {
    case 'waiting':
      return 'warning'
    case 'failed':
      return 'error'
    case 'done':
      return 'success'
    case 'running':
      return 'green'
    default:
      return 'default'
  }
}

/** 把错误文案开头的内部状态码换成人话，原文其余部分保留。 */
export function humanizeStatusPrefix(text: string): string {
  const match = /^([A-Z][A-Z0-9_]*|S-[A-Z_]+):\s*([\s\S]+)$/.exec(text.trim())
  if (!match?.[1] || !match[2]) return text
  const label = humanStatusLabel(match[1])
  if (label === '状态未知') return text
  return `${label}：${match[2]}`
}
