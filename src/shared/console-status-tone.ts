export type StatusTone =
  | 'running'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'paused'
  | 'cancelled'
  | 'neutral'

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
  if (key === 'CANCELLED') return 'cancelled'
  if (key === 'FAILED' || key === 'PR_CHECKS_FAILED' || key === 'PR_CONFLICT') {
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
  if (
    (opts?.decisionStatus === 'PROCESSING' || opts?.decisionStatus === 'OPEN') &&
    key === 'WAITING_HUMAN'
  )
    return 'running'
  if (opts?.needsHuman) return 'waiting'
  if (opts?.controlMode === 'paused') return 'paused'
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
