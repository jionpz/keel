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
  ManagedTicketStageName,
  ManagedTicketStatus,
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
  {
    id: 'MW-021',
    from: 'WAITING_HUMAN',
    trigger: 'ClaimWorkflow',
    to: 'RUNNING',
    guardText: '节点状态更新后由协调认领触发同步',
  },
  {
    id: 'MW-022',
    from: 'WAITING_GATEWAY',
    trigger: 'ClaimWorkflow',
    to: 'RUNNING',
    guardText: '网关结果落盘后由协调认领触发同步',
  },
  {
    id: 'MW-023',
    from: 'PAUSED',
    trigger: 'ClaimWorkflow',
    to: 'RUNNING',
    guardText: '子任务恢复或检查重跑后触发同步认领',
  },
  {
    id: 'MW-024',
    from: 'ROUTING',
    trigger: 'WorkflowFailed',
    to: 'FAILED',
    guardText: '规划尝试预算耗尽且无已归档进度',
  },
  {
    id: 'MW-025',
    from: 'ROUTING',
    trigger: 'AggregatePaused',
    to: 'PAUSED',
    guardText: '规划尝试预算耗尽且保留已归档进度',
  },
  {
    id: 'MW-026',
    from: 'READY',
    trigger: 'WorkflowFailed',
    to: 'FAILED',
    guardText: '认领前确认 attempts 耗尽且无已归档进度',
  },
  {
    id: 'MW-027',
    from: 'READY',
    trigger: 'AggregatePaused',
    to: 'PAUSED',
    guardText: '认领前确认 attempts 耗尽且保留已归档进度',
  },
  {
    id: 'MW-028',
    from: 'READY',
    trigger: 'AggregateWaitingHuman',
    to: 'WAITING_HUMAN',
    guardText: 'CI 返工超限等子事件升级人工确认',
  },
  {
    id: 'MW-029',
    from: 'PAUSED',
    trigger: 'AggregateWaitingHuman',
    to: 'WAITING_HUMAN',
    guardText: 'CI 返工超限等子事件升级人工确认',
  },
  {
    id: 'MW-030',
    from: 'WAITING_GATEWAY',
    trigger: 'AggregateWaitingHuman',
    to: 'WAITING_HUMAN',
    guardText: 'CI 返工超限等子事件升级人工确认',
  },
  {
    id: 'MW-031',
    from: 'WAITING_HUMAN',
    trigger: 'AggregateWaitingGateway',
    to: 'WAITING_GATEWAY',
    guardText: 'PR 人工批准入队 merge_pr 网关执行',
  },
  {
    id: 'MW-032',
    from: 'READY',
    trigger: 'AggregateWaitingGateway',
    to: 'WAITING_GATEWAY',
    guardText: 'PR 批准入队 merge_pr 网关执行',
  },
  {
    id: 'MW-033',
    from: 'PAUSED',
    trigger: 'AggregateWaitingGateway',
    to: 'WAITING_GATEWAY',
    guardText: 'PR 批准入队 merge_pr 网关执行',
  },
  {
    id: 'MW-034',
    from: 'RUNNING',
    trigger: 'RoutingBackoff',
    to: 'ROUTING',
    guardText: 'ROUTING 规划暂时不可用按退避回退重排',
  },
  {
    id: 'MW-035',
    from: 'PAUSED',
    trigger: 'SupervisorWorkflowFailed',
    to: 'FAILED',
    guardText: '自治监督确认工作流规划或系统级故障不可恢复并安全终结',
  },
  {
    id: 'MW-036',
    from: 'READY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口',
  },
  {
    id: 'MW-037',
    from: 'WAITING_HUMAN',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口',
  },
  {
    id: 'MW-038',
    from: 'WAITING_GATEWAY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口',
  },
  {
    id: 'MW-039',
    from: 'PAUSED',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口',
  },
  {
    id: 'MW-040',
    from: 'PR_READY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口',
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
  {
    id: 'MT-033',
    from: 'READY',
    trigger: 'FailTicket',
    to: 'FAILED',
    guardText: '认领前确认 attempts 耗尽且无重试预算',
  },
  {
    id: 'MT-034',
    from: 'READY',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停尚未认领的任务',
  },
  {
    id: 'MT-035',
    from: 'WAITING_HUMAN',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停等待人工决策的任务',
  },
  {
    id: 'MT-036',
    from: 'PR_OPENED',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停已开 PR 待检任务',
  },
  {
    id: 'MT-037',
    from: 'CHECKING',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停 checks 观测中的任务',
  },
  {
    id: 'MT-038',
    from: 'PR_READY',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停已就绪待合并的任务',
  },
  {
    id: 'MT-039',
    from: 'PR_CHECKS_FAILED',
    trigger: 'PauseTicket',
    to: 'PAUSED',
    guardText: '人工暂停 checks 失败待恢复的任务',
  },
  {
    id: 'MT-040',
    from: 'RUNNING',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '停止无活跃阶段与外部动作的执行中任务',
  },
  {
    id: 'MT-041',
    from: 'WAITING_GATEWAY',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '所属工作流或人工取消静止边界网关任务',
  },
  {
    id: 'MT-042',
    from: 'CHECKING',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '所属工作流或人工取消 checks 观测中任务',
  },
  {
    id: 'MT-043',
    from: 'PR_CHECKS_FAILED',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '所属工作流或人工取消 checks 失败任务',
  },
  {
    id: 'MT-044',
    from: 'MERGING',
    trigger: 'CancelTicket',
    to: 'CANCELLED',
    guardText: '所属工作流或人工取消静止边界合并中任务',
  },
  {
    id: 'MT-045',
    from: 'PAUSED',
    trigger: 'ReconcileRetryGateway',
    to: 'WAITING_GATEWAY',
    guardText: 'UNCERTAIN push_and_pr 对账后重新入队执行',
  },
  {
    id: 'MT-046',
    from: 'PAUSED',
    trigger: 'ReconcileRetryMerge',
    to: 'MERGING',
    guardText: 'UNCERTAIN merge_pr 对账后重新入队执行',
  },
  {
    id: 'MT-047',
    from: 'WAITING_GATEWAY',
    trigger: 'MergePrSucceeded',
    to: 'MERGED',
    guardText: '外部合并动作在网关态直接结算成功',
  },
  {
    id: 'MT-048',
    from: 'CHECKING',
    trigger: 'PrReviewRework',
    to: 'READY',
    guardText: 'checks 观测期间收到 review 意见或补充回拨 execute',
  },
  {
    id: 'MT-049',
    from: 'CHECKING',
    trigger: 'NeedHuman',
    to: 'WAITING_HUMAN',
    guardText: 'checks 观测期间返工超限升级人工裁决',
  },
  {
    id: 'MT-050',
    from: 'PR_OPENED',
    trigger: 'PrReviewRework',
    to: 'READY',
    guardText: 'PR 已开期间收到维护者补充回拨 execute',
  },
  {
    id: 'MT-051',
    from: 'PR_OPENED',
    trigger: 'NeedHuman',
    to: 'WAITING_HUMAN',
    guardText: 'PR 已开期间维护者补充超限升级人工裁决',
  },
  {
    id: 'MT-052',
    from: 'WAITING_GATEWAY',
    trigger: 'DecisionOverride',
    to: 'READY',
    guardText: '人工覆盖非终态决策恢复任务执行',
  },
  {
    id: 'MT-053',
    from: 'MERGING',
    trigger: 'DecisionOverride',
    to: 'READY',
    guardText: '人工覆盖合并态决策恢复任务执行',
  },
  {
    id: 'MT-054',
    from: 'WAITING_GATEWAY',
    trigger: 'HeadDriftReverify',
    to: 'READY',
    guardText: '远端分支头安全变更，失效旧证据并重跑验证门禁',
  },
  {
    id: 'MT-055',
    from: 'WAITING_GATEWAY',
    trigger: 'HeadDriftNeedsHuman',
    to: 'WAITING_HUMAN',
    guardText: '远端分支头变更越权或超限，保留现场升级人工',
  },
  {
    id: 'MT-056',
    from: 'PR_READY',
    trigger: 'HeadDriftReverify',
    to: 'READY',
    guardText: 'PR 分支头或基线安全变更，失效旧证据并重跑验证门禁',
  },
  {
    id: 'MT-057',
    from: 'MERGING',
    trigger: 'BranchSyncOrDriftReverify',
    to: 'READY',
    guardText: '合并前分支落后或分支头安全变更，退回重验或解冲突',
  },
  {
    id: 'MT-058',
    from: 'PAUSED',
    trigger: 'HeadDriftNeedsHuman',
    to: 'WAITING_HUMAN',
    guardText: '暂停态对账发现分支头变更越权或超限，升级人工',
  },
  {
    id: 'MT-059',
    from: 'PR_CHECKS_FAILED',
    trigger: 'AutoReobserve',
    to: 'CHECKING',
    guardText: '检查未触发、观测超时或首轮偶发基础设施失败在授权与现场有效时自动重观测一次',
  },
  {
    id: 'MT-060',
    from: 'PAUSED',
    trigger: 'SupervisorNeedDecision',
    to: 'WAITING_HUMAN',
    guardText: '自治监督识别停滞并创建去重诊断决策或升级人工',
  },
  {
    id: 'MT-061',
    from: 'PAUSED',
    trigger: 'SupervisorFailTicket',
    to: 'FAILED',
    guardText: '自治监督确认不可恢复故障并安全终结任务',
  },
  {
    id: 'MT-062',
    from: 'WAITING_HUMAN',
    trigger: 'SupervisorFailTicket',
    to: 'FAILED',
    guardText: '自治监督确认不可恢复故障并从待决状态安全终结任务',
  },
  {
    id: 'MT-063',
    from: 'WAITING_HUMAN',
    trigger: 'SupervisorReobserve',
    to: 'CHECKING',
    guardText: '自治监督授权对绑定开放 PR 重新观测 required checks',
  },
  {
    id: 'MT-064',
    from: 'WAITING_HUMAN',
    trigger: 'PolicyReevalRequeueMerge',
    to: 'PR_READY',
    guardText:
      '策略或事实变化后重新评估原降级合并请求，释放旧待决请求并回到 PR_READY 重走自动合并门禁',
  },
  {
    id: 'MT-065',
    from: 'RUNNING',
    trigger: 'CompleteElevatedReview',
    to: 'PR_READY',
    guardText:
      '补跑加审通过且当前提交已有匹配 head_sha 与 diff_digest 的 READY check 及 land 证据，直接回到 PR_READY 评估合并',
  },
  {
    id: 'MT-066',
    from: 'MERGING',
    trigger: 'RequeueLostMergeSlot',
    to: 'PR_READY',
    guardText:
      '合并队列槽位租约已过期转移给其他任务；不扣减预算，保留已有评审与人工批准证据安全回队',
  },
  {
    id: 'MT-067',
    from: 'PAUSED',
    trigger: 'ReconcilePrReady',
    to: 'PR_READY',
    guardText:
      '暂态远端读取或门禁恢复且当前提交 READY 检查与授权绑定仍有效，恢复 PR_READY 重走合并门禁',
  },
  {
    id: 'MT-068',
    from: 'MERGING',
    trigger: 'MergeQueueEvictedRequeue',
    to: 'PR_READY',
    guardText:
      '原生合并队列组移出但本 PR head_sha 未变、检查与授权仍有效，不重写代码直接回 PR_READY 重新评估入队',
  },
  {
    id: 'MT-069',
    from: 'MERGING',
    trigger: 'MergeQueueChecksFailed',
    to: 'PR_CHECKS_FAILED',
    guardText: '原生合并队列或 merge_group 检查失败/缺失触发器，转入 PR_CHECKS_FAILED 进入受控返工',
  },
  {
    id: 'MT-070',
    from: 'WAITING_HUMAN',
    trigger: 'HeadDriftReverify',
    to: 'READY',
    guardText: '高自治下等待人工期间远端分支头安全变更，取消陈旧决策并失效旧证据后重跑验证门禁',
  },
  {
    id: 'MT-071',
    from: 'WAITING_HUMAN',
    trigger: 'ReconcileExternalMerge',
    to: 'PR_READY',
    guardText:
      'pr_ready 目标下等待人工期间观测到远端 PR 已合并且本地必检与阶段证据完整匹配，交归档完成收口',
  },
  {
    id: 'MT-072',
    from: 'WAITING_HUMAN',
    trigger: 'ReconcileExternalMerge',
    to: 'MERGED',
    guardText:
      'merged 目标下等待人工期间观测到远端 PR 已合并且存在精确匹配的已成功受控 merge_pr 回执，交归档完成收口',
  },
  {
    id: 'MT-073',
    from: 'READY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-074',
    from: 'RUNNING',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-075',
    from: 'WAITING_HUMAN',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-076',
    from: 'WAITING_GATEWAY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-077',
    from: 'PAUSED',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-078',
    from: 'PR_OPENED',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-079',
    from: 'CHECKING',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-080',
    from: 'PR_READY',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-081',
    from: 'PR_CHECKS_FAILED',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-082',
    from: 'MERGING',
    trigger: 'ExternalMergeSettled',
    to: 'DONE',
    guardText: '只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件',
  },
  {
    id: 'MT-083',
    from: 'PAUSED',
    trigger: 'SupervisorReobserve',
    to: 'CHECKING',
    guardText: '人工接管或自治监督授权对暂停任务绑定的开放 PR 重新观测 required checks',
  },
  {
    id: 'MT-084',
    from: 'PR_CHECKS_FAILED',
    trigger: 'ChecksPassed',
    to: 'PR_READY',
    guardText: '只读复核确认同一提交 required checks 已全部显式 success 且绑定与证据有效',
  },
  {
    id: 'MT-085',
    from: 'RUNNING',
    trigger: 'ChecksPassed',
    to: 'PR_READY',
    guardText:
      'CI 返工阶段确认同一提交远端 required checks 已全部显式 success，恢复交付证据直达 PR_READY',
  },
  {
    id: 'MT-086',
    from: 'RUNNING',
    trigger: 'AutoReobserve',
    to: 'CHECKING',
    guardText: 'CI 返工阶段探测到同一提交远端 required checks 仍在运行，恢复交付证据转回 CHECKING',
  },
  {
    id: 'MT-087',
    from: 'READY',
    trigger: 'ManualReobserve',
    to: 'CHECKING',
    guardText:
      '干净同提交 CI 返工态显式重观测或恢复探测确认远端检查运行中，恢复交付证据转回 CHECKING',
  },
  {
    id: 'MT-088',
    from: 'READY',
    trigger: 'ReconcilePrReady',
    to: 'PR_READY',
    guardText:
      '干净同提交 CI 返工态只读探测确认远端 required checks 已全部通过，恢复交付证据直达 PR_READY',
  },
] as const

export type ManagedWorkflowTrigger = (typeof MANAGED_WORKFLOW_TRANSITIONS)[number]['trigger']

export type ManagedTicketTrigger = (typeof MANAGED_TICKET_TRANSITIONS)[number]['trigger']

export interface TransitionResolution<S extends string> {
  readonly ok: boolean
  readonly ruleId?: string
  readonly trigger?: string
  readonly from: S
  readonly to: S
  readonly reason?: string
}

function resolveRule<
  S extends string,
  Rule extends { readonly id: string; readonly from: S; readonly trigger: string; readonly to: S },
>(
  label: string,
  rules: readonly Rule[],
  from: S,
  to: S,
  trigger?: string,
): TransitionResolution<S> {
  const matched =
    trigger === undefined
      ? rules.find((rule) => rule.from === from && rule.to === to)
      : rules.find((rule) => rule.from === from && rule.to === to && rule.trigger === trigger)
  if (matched !== undefined) {
    return {
      ok: true,
      ruleId: matched.id,
      trigger: matched.trigger,
      from,
      to,
    }
  }
  const triggerSuffix = trigger === undefined ? '' : ` (trigger=${trigger})`
  return {
    ok: false,
    from,
    to,
    reason: `非法 ${label} 状态转移：${from} -> ${to}${triggerSuffix}`,
  }
}

export function resolveWorkflowTransition(
  from: ManagedWorkflowStatus,
  to: ManagedWorkflowStatus,
  trigger?: ManagedWorkflowTrigger,
): TransitionResolution<ManagedWorkflowStatus> {
  return resolveRule('workflow', MANAGED_WORKFLOW_TRANSITIONS, from, to, trigger)
}

export function resolveTicketTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
): TransitionResolution<ManagedTicketStatus> {
  return resolveRule('ticket', MANAGED_TICKET_TRANSITIONS, from, to, trigger)
}

export function assertWorkflowTransition(
  from: ManagedWorkflowStatus,
  to: ManagedWorkflowStatus,
  trigger?: ManagedWorkflowTrigger,
): string {
  const resolution = resolveWorkflowTransition(from, to, trigger)
  if (!resolution.ok || resolution.ruleId === undefined) {
    throw new Error(resolution.reason ?? `非法 workflow 状态转移：${from} -> ${to}`)
  }
  return resolution.ruleId
}

export function assertTicketTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
): string {
  const resolution = resolveTicketTransition(from, to, trigger)
  if (!resolution.ok || resolution.ruleId === undefined) {
    throw new Error(resolution.reason ?? `非法 ticket 状态转移：${from} -> ${to}`)
  }
  return resolution.ruleId
}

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

/**
 * 顶层生命周期纯投影（ADR-0024 / #428 §3.5）：
 * 在不篡改底层 14 个持久化状态与 C4 转移表的前提下，把运行态收敛为
 * READY / RUNNING / WAITING / NEEDS_OWNER / PAUSED / DONE / FAILED / CANCELLED，
 * 并显式给出当前负责方与下一可执行动作或唤醒条件。
 */
export const MANAGED_TOP_LEVEL_LIFECYCLES = [
  'READY',
  'RUNNING',
  'WAITING',
  'NEEDS_OWNER',
  'PAUSED',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const

export type ManagedTopLevelLifecycle = (typeof MANAGED_TOP_LEVEL_LIFECYCLES)[number]

export interface ManagedTicketLifecycleInput {
  readonly status: ManagedTicketStatus
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly lastError?: string | null
  readonly hasOperatorPause?: boolean
  readonly nextEligibleAt?: string | null
}

export interface ManagedLifecycleProjection {
  readonly lifecycle: ManagedTopLevelLifecycle
  readonly rawStatus: string
  readonly responsibleParty:
    | 'task_agent'
    | 'delivery_gateway'
    | 'tianwen_supervisor'
    | 'owner'
    | 'none'
  readonly nextAction: string
}

function isWakeableTechnicalWaitError(lastError: string | null | undefined): boolean {
  if (typeof lastError !== 'string' || lastError.trim() === '') return false
  return (
    lastError.startsWith('ADAPTIVE_RESCUE_COOLDOWN:') ||
    lastError.startsWith('DEPENDENCY_WAIT:') ||
    lastError.startsWith('REPLAN_CHILD_WORKFLOW:') ||
    lastError.startsWith('SCOPE_FOLLOWUP_WORKFLOW:') ||
    lastError.startsWith('NON_BUSINESS_COOLDOWN:')
  )
}

function isExplicitOperatorPauseError(
  lastError: string | null | undefined,
  hasOperatorPause?: boolean,
): boolean {
  if (hasOperatorPause === true) return true
  if (typeof lastError !== 'string') return false
  return (
    lastError.startsWith('PAUSED:') ||
    lastError.startsWith('PAUSED_BY_USER') ||
    lastError.startsWith('MANUALLY_PAUSED')
  )
}

export function projectManagedTicketLifecycle(
  input: ManagedTicketLifecycleInput,
): ManagedLifecycleProjection {
  const { status, completionTarget } = input
  switch (status) {
    case 'READY':
      if (typeof input.nextEligibleAt === 'string' && input.nextEligibleAt !== '') {
        return {
          lifecycle: 'WAITING',
          rawStatus: status,
          responsibleParty: 'task_agent',
          nextAction: `退避冷却至 ${input.nextEligibleAt} 后自动唤醒执行`,
        }
      }
      return {
        lifecycle: 'READY',
        rawStatus: status,
        responsibleParty: 'task_agent',
        nextAction: '等待执行 Worker 认领推进下一轮工作',
      }
    case 'RUNNING':
      return {
        lifecycle: 'RUNNING',
        rawStatus: status,
        responsibleParty: 'task_agent',
        nextAction: 'Agent 正在自主执行当前轮次或独立交付门禁',
      }
    case 'WAITING_HUMAN':
      return {
        lifecycle: 'NEEDS_OWNER',
        rawStatus: status,
        responsibleParty: 'owner',
        nextAction: '存在需所有者裁决的保留事项或授权缺口，答复后自动唤醒',
      }
    case 'WAITING_GATEWAY':
    case 'PR_OPENED':
    case 'CHECKING':
    case 'MERGING':
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'delivery_gateway',
        nextAction:
          status === 'CHECKING' || status === 'PR_OPENED'
            ? '等待远端 required checks 完成或基线变化唤醒'
            : status === 'MERGING'
              ? '受控合并槽位串行提交远端合并与对账'
              : '受控网关排队推送分支与同步 PR',
      }
    case 'PR_READY':
      if (completionTarget === 'pr_ready') {
        return {
          lifecycle: 'DONE',
          rawStatus: status,
          responsibleParty: 'none',
          nextAction: 'PR 检查已全绿达成 pr_ready 目标，等待/已完成工作流归档',
        }
      }
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'delivery_gateway',
        nextAction: 'PR 检查通过，等待合并门禁评估与入队合并',
      }
    case 'MERGED':
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'delivery_gateway',
        nextAction: '远端 PR 已合并，等待工作流完成门归档收口',
      }
    case 'PR_CHECKS_FAILED':
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'tianwen_supervisor',
        nextAction: '前置恢复/自动返工或天问诊断处理 CI 失败与基线漂移',
      }
    case 'PAUSED':
      if (
        typeof input.lastError === 'string' &&
        input.lastError.startsWith('OWNER_BUDGET_EXHAUSTED:')
      ) {
        return {
          lifecycle: 'NEEDS_OWNER',
          rawStatus: status,
          responsibleParty: 'owner',
          nextAction: '所有者总预算已耗尽，调高或移除预算上限后自动恢复',
        }
      }
      if (isExplicitOperatorPauseError(input.lastError, input.hasOperatorPause)) {
        return {
          lifecycle: 'PAUSED',
          rawStatus: status,
          responsibleParty: 'owner',
          nextAction: '已按人工指令显式暂停，等待操作员恢复或取消',
        }
      }
      if (isWakeableTechnicalWaitError(input.lastError)) {
        return {
          lifecycle: 'WAITING',
          rawStatus: status,
          responsibleParty: 'tianwen_supervisor',
          nextAction: '外部依赖、子工作流、系统修复或冷却条件满足后自动唤醒',
        }
      }
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'tianwen_supervisor',
        nextAction: '天问主动监督巡检并执行确定性对账或授权内恢复',
      }
    case 'DONE':
      return {
        lifecycle: 'DONE',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '原始交付目标已达成并归档',
      }
    case 'FAILED':
      return {
        lifecycle: 'FAILED',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '硬预算耗尽或不可恢复故障已安全终结',
      }
    case 'CANCELLED':
      return {
        lifecycle: 'CANCELLED',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '已按取消指令安全停止并释放未完成资源',
      }
  }
}

export function projectManagedWorkflowLifecycle(
  status: ManagedWorkflowStatus,
  lastError?: string | null,
): ManagedLifecycleProjection {
  switch (status) {
    case 'ROUTING':
    case 'READY':
      return {
        lifecycle: 'READY',
        rawStatus: status,
        responsibleParty: 'task_agent',
        nextAction:
          status === 'ROUTING' ? '准备建图或单逻辑节点直通物化' : '按依赖前沿推进就绪任务节点',
      }
    case 'RUNNING':
      return {
        lifecycle: 'RUNNING',
        rawStatus: status,
        responsibleParty: 'task_agent',
        nextAction: '工作流节点或归档协调正在执行',
      }
    case 'WAITING_HUMAN':
      return {
        lifecycle: 'NEEDS_OWNER',
        rawStatus: status,
        responsibleParty: 'owner',
        nextAction: '子任务存在需所有者裁决事项（独立兄弟节点不阻塞）',
      }
    case 'WAITING_GATEWAY':
    case 'PR_READY':
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'delivery_gateway',
        nextAction: '等待受控外部网关、CI 检查与节点归档收敛',
      }
    case 'PAUSED':
      if (isExplicitOperatorPauseError(lastError)) {
        return {
          lifecycle: 'PAUSED',
          rawStatus: status,
          responsibleParty: 'owner',
          nextAction: '工作流已显式暂停，等待操作员处理',
        }
      }
      return {
        lifecycle: 'WAITING',
        rawStatus: status,
        responsibleParty: 'tianwen_supervisor',
        nextAction: '等待阻塞子节点经天问恢复、对账唤醒或重试归档',
      }
    case 'DONE':
      return {
        lifecycle: 'DONE',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '全部图节点均已验证并归档完成',
      }
    case 'FAILED':
      return {
        lifecycle: 'FAILED',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '工作流不可恢复失败已终结',
      }
    case 'CANCELLED':
      return {
        lifecycle: 'CANCELLED',
        rawStatus: status,
        responsibleParty: 'none',
        nextAction: '工作流已在静止边界安全取消',
      }
  }
}
