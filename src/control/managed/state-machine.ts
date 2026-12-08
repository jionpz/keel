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
    guardText: '检查未触发或观测超时在授权与现场有效时自动重观测一次',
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
