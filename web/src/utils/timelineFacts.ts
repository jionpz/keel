export interface TimelineFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
  readonly tone?: 'success' | 'danger' | 'warning'
}

export interface TimelineCheck {
  readonly command: string
  readonly passed: boolean
  readonly detail: string | null
}

export interface TimelineTechnicalField {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
}

export interface TimelineNarrative {
  readonly summary: string
  readonly facts: readonly TimelineFact[]
  readonly checks: readonly TimelineCheck[]
  readonly findings: readonly string[]
  readonly files: readonly string[]
  readonly techFields: readonly TimelineTechnicalField[]
  readonly techRaw: Record<string, unknown>
}

const EVENT_LABELS: Readonly<Record<string, string>> = {
  ManagedTicketBound: '执行上下文绑定',
  ManagedTicketAttemptStarted: '尝试开始',
  ManagedTicketStageStarted: '阶段开始',
  ManagedTicketStageCompleted: '阶段完成',
  ManagedTicketStageFailed: '阶段失败',
  ManagedTicketReworkRequested: '评审返工',
  ManagedTicketTimeoutRecovery: '超时恢复',
  ManagedTicketProgress: '执行进展',
  ManagedTicketCompleted: '工作项完成',
  ManagedTicketPaused: '执行暂停',
  ManagedTicketResumed: '执行恢复',
  ManagedTicketCancelled: '执行取消',
  ManagedChecksStarted: '检查开始',
  ManagedChecksCompleted: '检查完成',
  ManagedActionRequested: '动作请求',
  ManagedActionApplied: '动作完成',
}

export function eventTypeLabel(rawType: string): string {
  return EVENT_LABELS[rawType] ?? rawType
}
