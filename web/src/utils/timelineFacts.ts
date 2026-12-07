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
  ManagedTicketAttemptStarted: '启动执行轮次',
  ManagedTicketStageStarted: '阶段开始',
  ManagedTicketStageCompleted: '阶段完成',
  ManagedTicketStageFailed: '阶段失败',
  ManagedTicketReworkRequested: '评审要求返工',
  ManagedPrReworkRequested: 'PR 阶段退回返工',
  ManagedPrDecisionResolved: 'PR 人工拍板已记录',
  ManagedPrReviewReworkLimitReached: '外部评审返工已达上限',
  ManagedMergeRedlineDowngraded: '命中红线转人工拍板',
  ManagedMergeElevatedReviewDowngraded: '高危复核转人工拍板',
  ManagedTicketTimeoutRecovery: '超时自动恢复',
  ManagedTicketLeaseExpired: '执行租约超时（待重试）',
  ManagedTicketBudgetExhausted: '已达重试上限',
  ManagedTicketProgress: '执行进展',
  ManagedTicketCompleted: '工作项完成',
  ManagedTicketPaused: '人工暂停',
  ManagedTicketResumed: '人工恢复',
  ManagedTicketCancelled: '人工取消',
  ManagedTicketTianwenStarted: '天问分析开始',
  ManagedTicketTianwenUnavailable: '天问暂不可用',
  ManagedTicketTianwenMemoryEscalated: '天问记忆升级',
  ManagedTicketDecisionDelegated: '天问自动裁决',
  ManagedTicketDecisionEscalated: '升级人工拍板',
  ManagedTicketDecisionAnswered: '人工已拍板',
  ManagedTicketDecisionOverridden: '人工覆盖裁决',
  ManagedTicketActionQueued: '远端动作排队',
  ManagedActionRequested: '动作请求',
  ManagedActionApplied: '动作完成',
  ManagedActionBlockedByControl: '已暂停待执行远端动作',
  ManagedActionControlBoundary: '远端动作触发安全边界',
  ManagedActionBlocked: '远端动作已拦截',
  ManagedActionSucceeded: 'PR 远端动作成功',
  ManagedActionSucceededWhileControlled: '暂停期间远端动作完成',
  ManagedChecksStarted: '开始检查 CI',
  ManagedChecksPending: 'CI 检查进行中',
  ManagedChecksPassed: 'CI 检查通过',
  ManagedChecksFailed: 'CI 检查未通过',
  ManagedChecksCompleted: 'CI 检查完成',
}

export function eventTypeLabel(rawType: string): string {
  return EVENT_LABELS[rawType] ?? rawType
}
