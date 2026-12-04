/**
 * managed 工作流与 ticket 的纯状态集合与转移表（C3/C4 唯一代码事实源）。
 *
 * 硬约束：
 *   - 本文件必须保持 100% 纯模块（零 Node I/O、零时钟、零随机数、零进程环境读取），
 *     由 `scripts/check-purity.ts` 与 `.dependency-cruiser.cjs` 强制检查（C3）；
 *   - 转移表必须与 `docs/managed-state-machine.md` 中的规范表逐行一致，
 *     由 `scripts/check-transition-table.ts` 双向校验（C4）。
 */

import type {
  ManagedActionOutboxStatus,
  ManagedStatus,
  ManagedTicketStageName,
  ManagedTicketStatus,
  ManagedWorkflowNodeStatus,
  ManagedWorkflowStatus,
} from '../../contracts/managed.js'

export const MANAGED_WORKFLOW_STATUSES = [
  'ROUTING',
  'READY',
  'RUNNING',
  'WAITING_HUMAN',
  'WAITING_GATEWAY',
  'PR_READY',
  'PAUSED',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedWorkflowStatus[]

export const MANAGED_WORKFLOW_TERMINAL_STATUSES = [
  'DONE',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedWorkflowStatus[]

export const MANAGED_WORKFLOW_NODE_STATUSES = [
  'PENDING',
  'READY',
  'RUNNING',
  'WAITING_HUMAN',
  'WAITING_GATEWAY',
  'PR_READY',
  'ARCHIVED',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedWorkflowNodeStatus[]

export const MANAGED_TICKET_STAGES = [
  'execute',
  'verify',
  'review',
  'land',
] as const satisfies readonly ManagedTicketStageName[]

export const MANAGED_TICKET_STATUSES = [
  'READY',
  'RUNNING',
  'WAITING_HUMAN',
  'WAITING_GATEWAY',
  'PAUSED',
  'PR_OPENED',
  'CHECKING',
  'PR_READY',
  'PR_CHECKS_FAILED',
  'MERGING',
  'MERGED',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedTicketStatus[]

export const MANAGED_TICKET_TERMINAL_STATUSES = [
  'DONE',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedTicketStatus[]

export const MANAGED_STAGE_RUN_STATUSES = [
  'RUNNING',
  'SUCCEEDED',
  'REUSED',
  'REWORK',
  'FAILED',
  'MUST_STOP',
] as const

export const MANAGED_DECISION_STATUSES = [
  'OPEN',
  'PROCESSING',
  'WAITING_HUMAN',
  'RESOLVED',
  'CANCELLED',
  'SUPERSEDED',
] as const

export const MANAGED_ACTION_OUTBOX_STATUSES = [
  'PENDING',
  'LEASED',
  'EXECUTING',
  'SUCCEEDED',
  'FAILED',
  'BLOCKED',
  'UNCERTAIN',
] as const satisfies readonly ManagedActionOutboxStatus[]

export const MANAGED_PERMIT_STATUSES = ['VALID', 'CONSUMED', 'REVOKED', 'EXPIRED'] as const

export const MANAGED_CHECK_TARGET_STATUSES = ['PENDING', 'CHECKING', 'READY', 'FAILED'] as const

export const MANAGED_INVESTIGATION_STATUSES = [
  'READY',
  'RUNNING',
  'WAITING_TIANWEN',
  'WAITING_HUMAN',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly ManagedStatus[]

export interface ManagedWorkflowTransitionRule {
  readonly id: `MW-${string}`
  readonly from: ManagedWorkflowStatus
  readonly trigger: string
  readonly to: ManagedWorkflowStatus
  readonly guardText: string | null
}

export interface ManagedTicketTransitionRule {
  readonly id: `MT-${string}`
  readonly from: ManagedTicketStatus
  readonly trigger: string
  readonly to: ManagedTicketStatus
  readonly guardText: string | null
}

export const MANAGED_WORKFLOW_TRANSITIONS: readonly ManagedWorkflowTransitionRule[] = [
  {
    id: 'MW-001',
    from: 'ROUTING',
    trigger: 'ClaimWorkflow',
    to: 'RUNNING',
    guardText: '有效租约认领成功',
  },
  {
    id: 'MW-002',
    from: 'ROUTING',
    trigger: 'CommitPlan',
    to: 'READY',
    guardText: 'route plan 校验通过并写入图',
  },
  {
    id: 'MW-003',
    from: 'READY',
    trigger: 'ClaimWorkflow',
    to: 'RUNNING',
    guardText: '未耗尽 attempts 且持有租约',
  },
  {
    id: 'MW-004',
    from: 'RUNNING',
    trigger: 'CommitPlan',
    to: 'READY',
    guardText: '规划提交完成，等待推进节点',
  },
  {
    id: 'MW-005',
    from: 'RUNNING',
    trigger: 'AggregateReady',
    to: 'READY',
    guardText: '存在可运行或依赖满足的节点',
  },
  {
    id: 'MW-006',
    from: 'RUNNING',
    trigger: 'AggregateWaitingHuman',
    to: 'WAITING_HUMAN',
    guardText: '无就绪节点且存在 WAITING_HUMAN 节点',
  },
  {
    id: 'MW-007',
    from: 'RUNNING',
    trigger: 'AggregateWaitingGateway',
    to: 'WAITING_GATEWAY',
    guardText: '无就绪/等人节点且存在 WAITING_GATEWAY 节点',
  },
  {
    id: 'MW-008',
    from: 'RUNNING',
    trigger: 'AggregatePaused',
    to: 'PAUSED',
    guardText: '存在失败或停滞阻塞节点',
  },
  {
    id: 'MW-009',
    from: 'RUNNING',
    trigger: 'AggregateDone',
    to: 'DONE',
    guardText: '当前图全部节点均已 ARCHIVED',
  },
  {
    id: 'MW-010',
    from: 'RUNNING',
    trigger: 'AggregateCancelled',
    to: 'CANCELLED',
    guardText: '无活跃节点且剩余节点包含 CANCELLED',
  },
  {
    id: 'MW-011',
    from: 'RUNNING',
    trigger: 'WorkflowFailed',
    to: 'FAILED',
    guardText: '规划/预算耗尽或不可恢复协议错误',
  },
  {
    id: 'MW-012',
    from: 'WAITING_HUMAN',
    trigger: 'ResumeReady',
    to: 'READY',
    guardText: '人工决议或恢复已落盘并解锁节点',
  },
  {
    id: 'MW-013',
    from: 'WAITING_GATEWAY',
    trigger: 'GatewaySettled',
    to: 'READY',
    guardText: 'outbox/checks/merge 网关结果推动节点就绪',
  },
  {
    id: 'MW-014',
    from: 'PAUSED',
    trigger: 'WorkflowRetry',
    to: 'READY',
    guardText: '显式 workflow-retry 解锁失败节点或重试 archive',
  },
  {
    id: 'MW-015',
    from: 'PAUSED',
    trigger: 'WorkflowReplan',
    to: 'ROUTING',
    guardText: '尚未物化节点且允许重置规划',
  },
  {
    id: 'MW-016',
    from: 'ROUTING',
    trigger: 'WorkflowCancel',
    to: 'CANCELLED',
    guardText: '静止边界校验通过且 graph_version 匹配',
  },
  {
    id: 'MW-017',
    from: 'READY',
    trigger: 'WorkflowCancel',
    to: 'CANCELLED',
    guardText: '静止边界校验通过且 graph_version 匹配',
  },
  {
    id: 'MW-018',
    from: 'WAITING_HUMAN',
    trigger: 'WorkflowCancel',
    to: 'CANCELLED',
    guardText: '静止边界校验通过且 graph_version 匹配',
  },
  {
    id: 'MW-019',
    from: 'WAITING_GATEWAY',
    trigger: 'WorkflowCancel',
    to: 'CANCELLED',
    guardText: '静止边界校验通过且 graph_version 匹配',
  },
  {
    id: 'MW-020',
    from: 'PAUSED',
    trigger: 'WorkflowCancel',
    to: 'CANCELLED',
    guardText: '静止边界校验通过且 graph_version 匹配',
  },
] as const

export const MANAGED_TICKET_TRANSITIONS: readonly ManagedTicketTransitionRule[] = [
  {
    id: 'MT-001',
    from: 'READY',
    trigger: 'ClaimStage',
    to: 'RUNNING',
    guardText: '持有阶段租约与 control_generation',
  },
  {
    id: 'MT-002',
    from: 'RUNNING',
    trigger: 'AdvanceStage',
    to: 'READY',
    guardText: '阶段通过或自动返工回到可认领态',
  },
  {
    id: 'MT-003',
    from: 'RUNNING',
    trigger: 'NeedDecision',
    to: 'WAITING_HUMAN',
    guardText: '创建版本化 DecisionRequest 等待裁决',
  },
  {
    id: 'MT-004',
    from: 'RUNNING',
    trigger: 'QueueAction',
    to: 'WAITING_GATEWAY',
    guardText: 'land 产出的受控外部动作已入 outbox',
  },
  {
    id: 'MT-005',
    from: 'RUNNING',
    trigger: 'CompleteBranch',
    to: 'DONE',
    guardText: 'completion_target=branch_ready 且 land 完成',
  },
  {
    id: 'MT-006',
    from: 'RUNNING',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停或可重试外部/协议错误',
  },
  {
    id: 'MT-007',
    from: 'RUNNING',
    trigger: 'FailTicket',
    to: 'FAILED',
    guardText: '重试耗尽或不可恢复失败',
  },
  {
    id: 'MT-008',
    from: 'WAITING_HUMAN',
    trigger: 'DecisionAccepted',
    to: 'READY',
    guardText: '天问委托接纳或人工答复恢复执行',
  },
  {
    id: 'MT-009',
    from: 'WAITING_HUMAN',
    trigger: 'PrDecisionApprove',
    to: 'MERGING',
    guardText: 'PR 人工批准且绑定准确 head_sha 入队 merge_pr',
  },
  {
    id: 'MT-010',
    from: 'WAITING_HUMAN',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '人工取消、must-stop 停止或 PR 拒收',
  },
  {
    id: 'MT-011',
    from: 'WAITING_GATEWAY',
    trigger: 'PushAndPrSucceeded',
    to: 'PR_OPENED',
    guardText: 'outbox 受控 push_and_pr 成功',
  },
  {
    id: 'MT-012',
    from: 'WAITING_GATEWAY',
    trigger: 'GatewayBlockedOrFailed',
    to: 'PAUSED',
    guardText: 'permit 阻断、执行失败或失联转 UNCERTAIN',
  },
  {
    id: 'MT-013',
    from: 'PR_OPENED',
    trigger: 'StartCheckPoll',
    to: 'CHECKING',
    guardText: 'check gateway 认领并开始观测 required checks',
  },
  {
    id: 'MT-014',
    from: 'CHECKING',
    trigger: 'ChecksPassed',
    to: 'PR_READY',
    guardText: '准确 head_sha 全部 required checks 显式 success',
  },
  {
    id: 'MT-015',
    from: 'CHECKING',
    trigger: 'ChecksFailed',
    to: 'PR_CHECKS_FAILED',
    guardText: 'required checks 出现失败或观测超时',
  },
  {
    id: 'MT-016',
    from: 'PR_CHECKS_FAILED',
    trigger: 'AutoRework',
    to: 'READY',
    guardText: '返工预算内回 execute 修复',
  },
  {
    id: 'MT-017',
    from: 'PR_CHECKS_FAILED',
    trigger: 'NeedHuman',
    to: 'WAITING_HUMAN',
    guardText: '返工预算耗尽或需人工确认',
  },
  {
    id: 'MT-018',
    from: 'PR_READY',
    trigger: 'QueueAutoMerge',
    to: 'MERGING',
    guardText: 'completion_target=merged 且未命中红线/加审门禁',
  },
  {
    id: 'MT-019',
    from: 'PR_READY',
    trigger: 'DowngradeToHuman',
    to: 'WAITING_HUMAN',
    guardText: '命中红线、缺加审证据或超过合并文件阈值',
  },
  {
    id: 'MT-020',
    from: 'PR_READY',
    trigger: 'PrReviewRework',
    to: 'READY',
    guardText: '收到 review:v1 changes 或维护者补充回拨 execute',
  },
  {
    id: 'MT-021',
    from: 'MERGING',
    trigger: 'MergePrSucceeded',
    to: 'MERGED',
    guardText: '远端 merge_pr 确认 merged=true',
  },
  {
    id: 'MT-022',
    from: 'MERGING',
    trigger: 'MergePrBlockedOrUncertain',
    to: 'PAUSED',
    guardText: '合并冲突、分支落后或失联等待对账',
  },
  {
    id: 'MT-023',
    from: 'MERGING',
    trigger: 'MergeNeedsHuman',
    to: 'WAITING_HUMAN',
    guardText: '合并门禁实时复核降级人工',
  },
  {
    id: 'MT-024',
    from: 'PAUSED',
    trigger: 'ResumeTicket',
    to: 'READY',
    guardText: '人工 resume 或工作流重试恢复执行',
  },
  {
    id: 'MT-025',
    from: 'PAUSED',
    trigger: 'ReconcilePrOpened',
    to: 'PR_OPENED',
    guardText: 'UNCERTAIN push_and_pr 回查确认远端已开 PR',
  },
  {
    id: 'MT-026',
    from: 'PAUSED',
    trigger: 'ReconcileMerged',
    to: 'MERGED',
    guardText: 'UNCERTAIN merge_pr 回查确认远端已合并',
  },
  {
    id: 'MT-027',
    from: 'PAUSED',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '显式取消并释放租约与 permit',
  },
  {
    id: 'MT-028',
    from: 'READY',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '显式取消或所属工作流取消',
  },
  {
    id: 'MT-029',
    from: 'PR_OPENED',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '所属工作流取消或显式关闭',
  },
  {
    id: 'MT-030',
    from: 'PR_READY',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '人工 reject 关 PR 或工作流取消',
  },
  {
    id: 'MT-031',
    from: 'PR_CHECKS_FAILED',
    trigger: 'ManualReobserve',
    to: 'CHECKING',
    guardText: '人工批准重新观测同一提交 required checks',
  },
  {
    id: 'MT-032',
    from: 'MERGED',
    trigger: 'ArchiveMerged',
    to: 'DONE',
    guardText: 'completion_target=merged 节点归档收口',
  },
] as const

export function isManagedWorkflowTerminal(status: ManagedWorkflowStatus): boolean {
  return (MANAGED_WORKFLOW_TERMINAL_STATUSES as readonly string[]).includes(status)
}

export function isManagedTicketTerminal(status: ManagedTicketStatus): boolean {
  return (MANAGED_TICKET_TERMINAL_STATUSES as readonly string[]).includes(status)
}

export function isAllowedManagedWorkflowTransition(
  from: ManagedWorkflowStatus,
  to: ManagedWorkflowStatus,
): boolean {
  return MANAGED_WORKFLOW_TRANSITIONS.some((rule) => rule.from === from && rule.to === to)
}

export function isAllowedManagedTicketTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
): boolean {
  return MANAGED_TICKET_TRANSITIONS.some((rule) => rule.from === from && rule.to === to)
}
