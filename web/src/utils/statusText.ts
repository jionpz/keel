import type { ConsoleMeta } from '../types.js'

const MANAGED_STATUS_LABELS: Readonly<Record<string, string>> = {
  ROUTING: '规划中',
  PENDING: '等待前置',
  READY: '排队就绪',
  RUNNING: '进行中',
  WAITING_HUMAN: '待你处理',
  WAITING_GATEWAY: '推送交付中',
  PAUSED: '已暂停',
  PR_OPENED: 'PR 已创建',
  CHECKING: 'CI 检查中',
  PR_READY: '已完成',
  PR_CHECKS_FAILED: 'CI 未通过',
  PR_CONFLICT: 'PR 合并冲突',
  CHECK_NOT_TRIGGERED: 'CI 未触发',
  MERGING: '正在合并',
  MERGED: '已合并',
  ARCHIVED: '已完成',
  DONE: '已完成',
  FAILED: '已失败',
  CANCELLED: '已取消',
  SUCCEEDED: '已成功',
}

/**
 * 主界面只展示统一的人话状态；原始状态码只允许出现在「技术详情」。
 * 已知状态优先本地词表，未知状态才回退 meta 文案，最后给中性占位，避免泄漏内部代码。
 */
export function humanStatusLabel(
  status: string,
  meta?: ConsoleMeta | null,
  opts?: {
    readonly completionTarget?: string | null | undefined
    readonly decisionStatus?: string | null | undefined
  },
): string {
  const key = status.trim()
  if (!key) return '状态未知'
  if (key === 'WAITING_HUMAN' && opts?.decisionStatus === 'PROCESSING') {
    return '天问处理中'
  }
  if (key === 'PR_READY' && opts?.completionTarget === 'merged') {
    return '待自动合并'
  }
  return MANAGED_STATUS_LABELS[key] ?? meta?.managedStatusLabels?.[key] ?? '状态未知'
}

export type StatusTone = 'running' | 'waiting' | 'done' | 'failed' | 'paused' | 'neutral'

/** 统一工作项状态与视觉语义色映射，确保所有视图同一状态同一颜色。 */
export function statusToneOf(
  status: string,
  opts?: {
    readonly needsHuman?: boolean
    readonly decisionStatus?: string | null
    readonly controlMode?: string | null
    readonly completionTarget?: string | null | undefined
  },
): StatusTone {
  const key = status.trim()
  if (key === 'FAILED' || key === 'PR_CHECKS_FAILED' || key === 'CANCELLED') {
    return 'failed'
  }
  if (key === 'PR_READY' && opts?.completionTarget === 'merged') {
    return 'running'
  }
  if (
    key === 'DONE' ||
    key === 'PR_READY' ||
    key === 'MERGED' ||
    key === 'ARCHIVED' ||
    key === 'SUCCEEDED'
  ) {
    return 'done'
  }
  if (opts?.needsHuman) return 'waiting'
  if (opts?.controlMode === 'paused') return 'paused'
  if (opts?.decisionStatus === 'PROCESSING' && key === 'WAITING_HUMAN') return 'running'
  if (key === 'PAUSED') {
    return 'paused'
  }
  if (key === 'WAITING_HUMAN') {
    return 'waiting'
  }
  if (key === 'PENDING' || key === 'READY') {
    return 'neutral'
  }
  if (
    key === 'RUNNING' ||
    key === 'CHECKING' ||
    key === 'PR_OPENED' ||
    key === 'ROUTING' ||
    key === 'WAITING_GATEWAY' ||
    key === 'MERGING'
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
