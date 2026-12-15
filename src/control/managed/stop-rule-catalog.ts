/**
 * Keel managed 运行时停机与拦截规则全量台账（#500 / #497 / #514）。
 *
 * 从一次接单正向追踪，并从 PAUSED / WAITING_HUMAN / FAILED / 未派发 / 未唤醒逆向追踪，
 * 合并同一规则的 TS 锁内策略、SQL 扫描过滤、数据库 CHECK 约束、JSON Schema 与只读展示层，
 * 既有结案结论仅限当时已登记的条目；#589 另从执行分支反查，未观测项不计通过。
 */

export type StopRuleLayer =
  | 'ingress'
  | 'planning'
  | 'budget'
  | 'execution'
  | 'tianwen'
  | 'escalation'
  | 'scope_and_parallel'
  | 'remote_ci_and_review'
  | 'merge_and_redline'
  | 'archive_and_liveness'
  | 'display_projection'

export type StopRuleMode = 'high_autonomy' | 'conservative' | 'both'

export type StopRuleStatus =
  | 'proven_in_498'
  | 'verified_in_step'
  | 'assigned_to_step'
  | 'pending_step_16'
  | 'display_only_excluded'

export type StopRuleDisposition =
  | 'delete'
  | 'downgrade_to_slice_or_backoff'
  | 'keep_hard_invariant'
  | 'display_projection'

export interface StopRuleConsumer {
  readonly file: string
  readonly symbol: string
  readonly kind: 'ts_guard' | 'sql_filter' | 'db_constraint' | 'schema' | 'ui_projection'
}

export interface StopRuleAblationDelta {
  readonly deliveryDelta: string
  readonly falseAskDelta: string
  readonly costDelta: string
  readonly latencyDelta: string
  readonly violationCount: number
}

export interface StopRuleEntry {
  readonly id: `SR-${string}`
  readonly title: string
  readonly layer: StopRuleLayer
  readonly producers: readonly string[]
  readonly consumers: readonly StopRuleConsumer[]
  readonly appliesTo: StopRuleMode
  readonly configOrigin: string
  readonly protectedRisk: string
  readonly recoveryOwner: string
  readonly status: StopRuleStatus
  readonly assignedStep: number | null
  readonly proposedDisposition: StopRuleDisposition
  readonly finalDisposition: StopRuleDisposition
  readonly verificationSuite: string
  readonly ablationDelta: StopRuleAblationDelta
  readonly positiveCase: string
  readonly negativeGuardCase: string
}

export const STOP_RULE_CATALOG: readonly StopRuleEntry[] = [
  {
    id: 'SR-001',
    title: '高自治干净提交回执损坏恢复次数达 3 次仍拒绝核验',
    layer: 'execution',
    producers: ['protocol_recovery.count 写入', 'handoff.protocol_recovery'],
    consumers: [
      {
        file: 'src/control/managed/ticket-rework.ts',
        symbol: 'interruptedExecuteRecovery',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-runtime.ts',
        symbol: 'runClaimedManagedTicket',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '硬编码 MAX_PROTOCOL_CHECKPOINT_RECOVERIES = 3',
    protectedRisk: '防止无进展格式错误无限空转（高自治下应仅作审计，先核验提交来源与干净状态）',
    recoveryOwner: 'control_deterministic',
    status: 'proven_in_498',
    assignedStep: 498,
    proposedDisposition: 'delete',
    finalDisposition: 'delete',
    verificationSuite: 'src/control/managed/checkpoint-recovery.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（count=3/12 从误停 PAUSED 恢复自动核验交付 DONE）',
      falseAskDelta: '-1 次/单（消除不必要的人工介入）',
      costDelta: '减少无效重跑 1 轮（由干净后代提交直接核验）',
      latencyDelta: '-1 轮重跑延迟（确定性秒级接续）',
      violationCount: 0,
    },
    positiveCase: 'protocol_recovery.count=3/12 且工作树有合规干净后代提交时，自动核验并交付',
    negativeGuardCase: 'dirty 工作树、越界提交、非授权作者或 conservative 模式（count>=3）仍拦截',
  },
  {
    id: 'SR-002',
    title: '人工待决累计完整重评 3 次 + 确定性复查 10 次后终身拒绝新事实与新委托',
    layer: 'escalation',
    producers: ['handoff.supervision.human_reeval', 'supervisor-human-reeval.ts'],
    consumers: [
      {
        file: 'src/control/managed/escalation-policy.ts',
        symbol: 'evaluateHumanReevalTrigger',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/supervisor-scanner.ts',
        symbol: 'selectAnomalyCandidates',
        kind: 'sql_filter',
      },
      {
        file: 'src/control/managed/supervisor-human-reeval.ts',
        symbol: 'tryReevaluateWaitingHuman',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin:
      '硬编码 MAX_HUMAN_REEVALS_PER_REQUEST=3 / MAX_DETERMINISTIC_FACT_RECHECKS_PER_REQUEST=10',
    protectedRisk: '防止无新事实下热重评空转；存在 SQL WHERE 与锁内 TS 双端相互遮挡',
    recoveryOwner: 'tianwen_supervisor',
    status: 'proven_in_498',
    assignedStep: 498,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/stop-rule-catalog.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（count=10/21 遇新 fact/policy epoch 解除双端遮挡并交付）',
      falseAskDelta: '-1 次/单（避免已获新授权请求继续卡死在 WAITING_HUMAN）',
      costDelta: '同事实指纹 0 模型调用（防热空转）',
      latencyDelta: '新策略/事实到达后 1 轮扫描内唤醒',
      violationCount: 0,
    },
    positiveCase: 'count=10/21 后收到新 factEpochTag 或新 policyEpochTag 时唤醒并恢复可解单',
    negativeGuardCase: '相同指纹、最近 20 次已见指纹、冷却期内或已有人工裁决均不重评',
  },
  {
    id: 'SR-003',
    title: '协议 2.0 并行 verify/review 发现新问题时因累计 rework_count>=3 提前暂停',
    layer: 'execution',
    producers: ['managed_ticket_task.rework_count', 'managed_ticket_stage'],
    consumers: [
      {
        file: 'src/control/managed/ticket-autonomous-cycle.ts',
        symbol: 'runAutonomousVerifyReviewLandCycle',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-context.ts',
        symbol: 'buildTicketContext',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '硬编码 MANAGED_TICKET_REWORK_LIMIT = 3',
    protectedRisk: '防止相同未结评审意见无限返工（新意见应允许在派发额度内继续修复）',
    recoveryOwner: 'task_agent',
    status: 'proven_in_498',
    assignedStep: 498,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/ticket-autonomous-cycle.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（第 4..8 轮新 review finding 不再提前停机而是自动合入收敛）',
      falseAskDelta: '-1 次/单（消除“已过 3 轮返工需人工接手”误升级）',
      costDelta: '相同未决 finding 立即收敛停机，净成本封顶',
      latencyDelta: '多轮连续闭环，无需等待人工解冻',
      violationCount: 0,
    },
    positiveCase: 'rework_count=3/8 遇到未见过的 review finding 时继续合并返工直至 DONE',
    negativeGuardCase: '重复同摘要与原因意见、陈旧 SHA、无剩余派发额度均阻止继续',
  },
  {
    id: 'SR-004',
    title: 'validateRoutePlan 冗余节点尺寸上界与非空 DAG 根节点校验',
    layer: 'planning',
    producers: ['JstackRoutePlan JSON'],
    consumers: [
      {
        file: 'src/control/managed/route-protocol.ts',
        symbol: 'validateRoutePlan',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'both',
    configOrigin: '前序约束已蕴含的重复校验',
    protectedRisk: '无独立保护收益（非空有向无环图必有入度 0 节点，节点尺寸枚举已覆盖上界）',
    recoveryOwner: 'control_deterministic',
    status: 'proven_in_498',
    assignedStep: 498,
    proposedDisposition: 'delete',
    finalDisposition: 'delete',
    verificationSuite: 'src/control/managed/route-protocol.test.ts',
    ablationDelta: {
      deliveryDelta: '0%（4,196 个枚举图输出与等价保留组 100% 一致）',
      falseAskDelta: '0 次差异',
      costDelta: '减少冗余校验分支，无额外调用',
      latencyDelta: '0ms（确定性等价化简）',
      violationCount: 0,
    },
    positiveCase: '4,196 个枚举图与合法输入在删去冗余校验后输出摘要完全一致',
    negativeGuardCase: '空图、有环图、悬空依赖与越界 scope 仍严格拒绝',
  },
  {
    id: 'SR-005',
    title: '节点规划 scope_paths 被误作权限硬界，合法跨目录修改触发 SCOPE_VIOLATION/子流程',
    layer: 'scope_and_parallel',
    producers: ['managed_workflow_node.scope_paths', 'managed_workflow.scope_paths'],
    consumers: [
      {
        file: 'src/control/managed/ticket-stage-gates.ts',
        symbol: 'validateExecuteStageResult',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-scope.ts',
        symbol: 'hasDelegatedScopeExpansionAuthority',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-rework.ts',
        symbol: 'verifyWorktreeCommitProvenance',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/head-drift.ts',
        symbol: 'reconcileTicketHeadDrift',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: 'planner 猜测路径与所有者仓库授权混同',
    protectedRisk: '防止超出所有者显式窄目录、保护路径、路径穿越与软链逃逸',
    recoveryOwner: 'task_agent',
    status: 'verified_in_step',
    assignedStep: 502,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/tianwen-autonomy-advancement.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（全仓授权下跨目录联调改动免拆子流程直接交付）',
      falseAskDelta: '-1 次/单（消除伪 SCOPE_VIOLATION 人工审批）',
      costDelta: '省去跨子工作流重规划开销',
      latencyDelta: '-1 次子工作流创建/切换周期',
      violationCount: 0,
    },
    positiveCase: '全仓授权下后端单新增前端契约与测试跨目录修改零审批、零子流程通过',
    negativeGuardCase:
      '所有者显式窄授权、deny 规则、protected_paths、symlink 逃逸与 conservative 仍拦',
  },
  {
    id: 'SR-006',
    title: '天问 14 个内部恢复选项（SUPERVISORY_OPTIONS）泄漏到 owner WAITING_HUMAN 与 UI 菜单',
    layer: 'escalation',
    producers: ['tianwen-supervisor.ts', 'supervisor-handoff.ts'],
    consumers: [
      {
        file: 'src/control/managed/tianwen-supervisor.ts',
        symbol: 'tickTianwenSupervisor',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/supervisor-actions.ts',
        symbol: 'rejectActionWithAudit',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/owner-decision-card.ts',
        symbol: 'deduplicateOwnerDecisionCards',
        kind: 'ui_projection',
      },
      {
        file: 'web/src/utils/decisionGate.ts',
        symbol: 'resolveDefaultGateOption',
        kind: 'ui_projection',
      },
    ],
    appliesTo: 'both',
    configOrigin: '内部恢复提案错误复用面向人类的 DecisionRequest 渲染通路',
    protectedRisk: '仅真实业务取舍/权限边界/本人操作/不可逆外部影响需要本人决策',
    recoveryOwner: 'tianwen_supervisor',
    status: 'verified_in_step',
    assignedStep: 503,
    proposedDisposition: 'delete',
    finalDisposition: 'delete',
    verificationSuite: 'src/control/managed/human-escalation-last.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（内部恢复由天问接管完成，仅真实业务卡点入人工队列）',
      falseAskDelta: '-100% 内部恢复菜单泄漏（AskFirst 误问清零）',
      costDelta: '避免无效人工打断与整单重建成本',
      latencyDelta: '内部技术故障直接由天问同轮恢复',
      violationCount: 0,
    },
    positiveCase: 'CI 暂态、格式缺字段、单动作拒绝等内部问题零人工弹窗，天问自主恢复',
    negativeGuardCase: '真实业务选择仅发一张精简 AskFirst 卡；无默认首项兜底；过期/重复回答无效',
  },
  {
    id: 'SR-007',
    title: '静态 scope_paths 重叠升级人工与非 strict 远端陈旧基线合并 / 固定同步上限',
    layer: 'scope_and_parallel',
    producers: [
      'findParallelActiveScopeConflictsInTx',
      'MANAGED_PURE_BASE_SYNC_LIMIT=8',
      'MANAGED_MERGE_CONFLICT_SYNC_LIMIT=2',
    ],
    consumers: [
      {
        file: 'src/control/managed/ticket-scope.ts',
        symbol: 'prepareScopeExpansionDecisionInTx',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/action-merge-store.ts',
        symbol: 'resetTaskForMergeBranchSync',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/merge-controller.ts',
        symbol: 'evaluateAndQueueMergeForReadyTicket',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '静态目录冲突升级与固定 8/2 同步次数硬顶',
    protectedRisk: '防止合并未在新基线重验的陈旧提交、同一 base_sha 无限震荡与并行写破坏',
    recoveryOwner: 'delivery_gateway',
    status: 'verified_in_step',
    assignedStep: 504,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/concurrent-10w-autonomy.test.ts',
    ablationDelta: {
      deliveryDelta: '10 并发工作流交付率由早停降至 10/10 = 100%',
      falseAskDelta: '-100% 并行伪冲突误问（10 并发 0 人工协调）',
      costDelta: '按 base_sha 前移与冲突语义收敛，同 base_sha 0 空转',
      latencyDelta: '消除串行人工审批等待，新基线自动重验合并',
      violationCount: 0,
    },
    positiveCase:
      '10 个并发任务（同文件无冲突/真实冲突/跨文件共享接口）零人工依次在新基线重验并合并',
    negativeGuardCase: '同 base_sha 震荡、未在新基线重验的共享接口回归、显式暂停/撤销均阻断',
  },
  {
    id: 'SR-008',
    title: '内部切片 attempts < max_attempts 与数据库 100/1000 上限阻断决策、恢复与长任务',
    layer: 'budget',
    producers: ['managed_ticket_task.max_attempts', 'managed_workflow.max_attempts'],
    consumers: [
      {
        file: 'src/control/managed/decision-store.ts',
        symbol: 'controlForRequest',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/decision-acceptor.ts',
        symbol: 'evaluateDecision',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-store.ts',
        symbol: 'claimManagedTicketTask',
        kind: 'ts_guard',
      },
      {
        file: 'migrations/1000000000050_widen-slice-attempt-checks.sql',
        symbol: 'managed_ticket_task_max_attempts_check',
        kind: 'db_constraint',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '内部尝试切片上限 30..100 / 500..1000 与所有者显式预算混用',
    protectedRisk:
      '必须严格执行所有者显式配置的 max_cost_usd / max_tokens / max_attempts / deadline',
    recoveryOwner: 'control_deterministic',
    status: 'verified_in_step',
    assignedStep: 505,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/budget-evidence.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（切片达 30/100 但未超所有者总预算的长任务持续推进交付）',
      falseAskDelta: '-1 次/长单（不再因内部切片计数卡死求助）',
      costDelta: '严格受根工作流所有者显式上限与并发预留约束（0 超支）',
      latencyDelta: '消除中途切片误停，连续续跑',
      violationCount: 0,
    },
    positiveCase: '未设显式上限时内部切片耗尽可继续决策、恢复与只读对账，跨子票累计账本一致',
    negativeGuardCase: '所有者显式总预算/截止期、并发预留超限、成本不可观测无替代预算时准确拦停',
  },
  {
    id: 'SR-009',
    title: '天问内置 $0.50 / 4 次瞬态 / 3 次格式隔离与基础设施第 7 次退避断崖',
    layer: 'tianwen',
    producers: ['DEFAULT_TIANWEN_FAILOVER_POLICY', 'INFRA_BACKOFF_SECONDS', 'consecutive <= 6'],
    consumers: [
      {
        file: 'src/control/managed/tianwen-failover-policy.ts',
        symbol: 'decideFailoverAction',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/infra-backoff.ts',
        symbol: 'computeInfraBackoffSeconds',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/tianwen-supervisor.ts',
        symbol: 'tickTianwenSupervisor',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/supervisor-scanner.ts',
        symbol: 'selectAnomalyCandidates',
        kind: 'sql_filter',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '内置 $0.50、4 次瞬断、3 次格式上限及 300s 反向截断 Retry-After',
    protectedRisk: '防止热重试冲击上游、模型费用失控（由根预算控制）及永久配置错误空转',
    recoveryOwner: 'tianwen_supervisor',
    status: 'verified_in_step',
    assignedStep: 506,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/tianwen-failover.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（第 4 次瞬断 / $0.50 窗口 / 第 7 次限流由冷却切换恢复交付）',
      falseAskDelta: '-1 次/单（主备全部冷却不再升级为假人工决策）',
      costDelta: '受根预算控制，严格遵守 Retry-After（0 热循环费用浪费）',
      latencyDelta: '遵从长窗口重置时间释放租约，恢复后首轮即续跑',
      violationCount: 0,
    },
    positiveCase: '单轮 $0.50、4 次瞬断、3 次格式错、第 7 次带重置时间限流在释放租约等待后自动完成',
    negativeGuardCase: '永久认证/无效模型错误诚实隔离，显式预算超限停机，重置时间前不提前冲击上游',
  },
  {
    id: 'SR-010',
    title: '独立 verify、协议 1.0、远端 CI(2)、外部 review(2) 与 head_drift(3) 固定次数停机',
    layer: 'remote_ci_and_review',
    producers: [
      'MANAGED_TICKET_REWORK_LIMIT=3',
      'MANAGED_TICKET_CI_REWORK_LIMIT=2',
      'MANAGED_TICKET_HEAD_DRIFT_LIMIT=3',
      'DEFAULT_REVIEW_MAX_ROUNDS=2',
    ],
    consumers: [
      {
        file: 'src/control/managed/ticket-resume.ts',
        symbol: 'validateVerifyStageResult',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/check-rework.ts',
        symbol: 'recoverFailedPrChecks',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/pr-review-poller.ts',
        symbol: 'pollManagedPrReviewReworkDetailedOnce',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/head-drift.ts',
        symbol: 'reconcileTicketHeadDrift',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '固定返工/CI/评审/漂移经验次数阈值',
    protectedRisk: '绝不自动批准未解决 review、不绕过红灯 required checks、不采纳未授权 drift',
    recoveryOwner: 'task_agent',
    status: 'verified_in_step',
    assignedStep: 507,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/head-drift.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（>3 返工 / >2 CI / >2 review / >3 drift 在实质进展下交付 DONE）',
      falseAskDelta: '-100% 经验次数停机误问',
      costDelta: '同指纹无进展立即拦截，杜绝无进展烧轮次',
      latencyDelta: '每轮新进展直接自动入下一修复轮次',
      violationCount: 0,
    },
    positiveCase: '每轮有实质进展时超过 3 轮返工、2 次 CI、多轮 review 与多次合法 drift 最终交付',
    negativeGuardCase: '同故障指纹无进展空转停止，陈旧 SHA、已撤销授权、未解决意见绝不合并',
  },
  {
    id: 'SR-011',
    title: 'route_rules min/max_tickets、单节点 XS/S/M 限制与 6000 字符直通拦截',
    layer: 'planning',
    producers: [
      'JstackRoutePackage.route_rules',
      'workflow-runtime.ts',
      'managed_workflow_node.ticket_size',
    ],
    consumers: [
      {
        file: 'src/control/managed/route-protocol.ts',
        symbol: 'validateRoutePlan',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/workflow-runtime.ts',
        symbol: 'tryBuildDirectAutonomousPlan',
        kind: 'ts_guard',
      },
      {
        file: 'migrations/1000000000051_widen-workflow-node-ticket-size.sql',
        symbol: 'managed_workflow_node_ticket_size_check',
        kind: 'db_constraint',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '固定规模与票数映射规则',
    protectedRisk: '保留 DAG 无环、依赖存在、唯一 ID、容量上界与旧包 1.0/2.0 语义向后兼容',
    recoveryOwner: 'control_deterministic',
    status: 'verified_in_step',
    assignedStep: 508,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/route-protocol.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（长正文 >6000 字符单节点与 L/XL 规模不再被静态上限拒收）',
      falseAskDelta: '0 人工规划干预',
      costDelta: '减少强行拆碎导致的重复上下文开销',
      latencyDelta: '确定性直通免除多余重规划轮次',
      violationCount: 0,
    },
    positiveCase: '协商 autonomous_v1 新包后长正文单结果直通、L/XL 单节点与自主拆分均合法通过',
    negativeGuardCase: '旧消费者遇新包显式报错不误读；伪造摘要、环、悬空依赖、越权仍拒绝',
  },
  {
    id: 'SR-012',
    title: '系统默认 30 文件合并红线、8/16/32/64 资源数限制与可修复提交格式误升级人工',
    layer: 'merge_and_redline',
    producers: [
      'DEFAULT_MAX_AUTO_MERGE_FILES=30',
      'max_affected_resources',
      'COMMIT_POLICY_DOWNGRADE',
    ],
    consumers: [
      {
        file: 'src/shared/redline-policy.ts',
        symbol: 'evaluateRedline',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/autonomy-policy.ts',
        symbol: 'buildHighAutonomyDelegationPolicy',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/action-gateway.ts',
        symbol: 'validateMergeIntentEvidence',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'high_autonomy',
    configOrigin: '默认数量代理阈值与未自动规范化的标题格式校验',
    protectedRisk: '保留所有者显式数量上限、protected_paths、elevated_review 与真实仓库提交约束',
    recoveryOwner: 'control_deterministic',
    status: 'verified_in_step',
    assignedStep: 509,
    proposedDisposition: 'delete',
    finalDisposition: 'delete',
    verificationSuite: 'src/control/managed/commit-policy-managed.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（31+ 普通重构文件与可修复提交标题自动规范化完成合并）',
      falseAskDelta: '-100% 默认数量代理与可修复格式伪人工审批',
      costDelta: '避免整包反复返工',
      latencyDelta: '确定性重写与自动合并一次过审',
      violationCount: 0,
    },
    positiveCase: '31+ 普通文件与可确定规范化的标题格式自动修正并走完独立评审与合并',
    negativeGuardCase: '单个 protected_paths 文件、显式上限、缺加审、矛盾规范与陈旧 SHA 仍拦截',
  },
  {
    id: 'SR-013',
    title: '15 条清单 / 2000 字符 / 16000 字符截断导致漏项与组合回归未阻塞误结案',
    layer: 'archive_and_liveness',
    producers: [
      'extractDirectAutonomousAcceptance',
      'managed-ingress.ts',
      'summarizeWorkflowNodes',
    ],
    consumers: [
      {
        file: 'src/control/managed/workflow-runtime.ts',
        symbol: 'extractDirectAutonomousAcceptance',
        kind: 'ts_guard',
      },
      {
        file: 'src/cli/managed-ingress.ts',
        symbol: 'runManagedIssue',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/workflow-archive.ts',
        symbol: 'summarizeWorkflowNodes',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'both',
    configOrigin: '提取截取上限与缺少根级集成义务验证门',
    protectedRisk: '防止未交付第 16 项或两节点组合回归时错误进入 DONE',
    recoveryOwner: 'control_deterministic',
    status: 'verified_in_step',
    assignedStep: 510,
    proposedDisposition: 'keep_hard_invariant',
    finalDisposition: 'keep_hard_invariant',
    verificationSuite: 'src/control/managed/workflow-runtime.test.ts',
    ablationDelta: {
      deliveryDelta: '删减截断负例误放行假完成；保留义务全量与根级集成验收后 100% 真交付',
      falseAskDelta: '0（漏项由控制平面自动发起补做而非求助）',
      costDelta: '阻断无效假交付的二次返修成本',
      latencyDelta: '合入前当场闭环所有义务项',
      violationCount: 0,
    },
    positiveCase:
      '第 16 项与 2000 字符后条件完整保留并在最终组合结果上验收，漏项自动补做（#510/#511）',
    negativeGuardCase: '漏第 16 项、组合失败、陈旧修订回执均禁止 DONE',
  },
  {
    id: 'SR-014',
    title: 'PR_READY 节点漏出汇总、规划期 PAUSED 孤儿、失联 PR 重推与接单截断',
    layer: 'archive_and_liveness',
    producers: [
      'summarizeWorkflowNodes',
      'workflowClaimEligibilitySql',
      'reconcileClaim',
      'listOpenIssues',
    ],
    consumers: [
      {
        file: 'src/control/managed/workflow-archive.ts',
        symbol: 'summarizeWorkflowNodes',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/workflow-store.ts',
        symbol: 'workflowClaimEligibilitySql',
        kind: 'sql_filter',
      },
      {
        file: 'src/control/managed/action-gateway.ts',
        symbol: 'reconcileClaim',
        kind: 'ts_guard',
      },
      {
        file: 'src/ingress/poller.ts',
        symbol: 'pollOnce',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'both',
    configOrigin: 'SQL 状态过滤漏选与崩溃后未先查远端 PR 状态',
    protectedRisk: '禁止在未对账远端情况下重推已合并删除的分支，或误唤醒显式暂停/撤销单',
    recoveryOwner: 'control_deterministic',
    status: 'verified_in_step',
    assignedStep: 512,
    proposedDisposition: 'delete',
    finalDisposition: 'delete',
    verificationSuite: 'src/control/managed/liveness.test.ts',
    ablationDelta: {
      deliveryDelta: '+100%（PR_READY 漏出、规划期孤儿、失联重推与截断接单全面唤醒闭环）',
      falseAskDelta: '-100% 失联卡死后手工重推请求',
      costDelta: '远端对账免除重复执行与重复建 PR',
      latencyDelta: '崩溃后首轮扫表即可恢复或归档',
      violationCount: 0,
    },
    positiveCase: '崩溃、丢 webhook 与重启后自动补账归档父单，无重复写入且不误唤醒人工暂停',
    negativeGuardCase: 'PAUSED_BY_USER、已撤销策略与已答复请求不被自动唤醒',
  },
  {
    id: 'SR-015',
    title:
      '阶段单次执行无进展探测限制（DEFAULT_STALLED_PROBE_TURN_LIMIT=12）与系统性/故障转移隔离双端遮挡',
    layer: 'execution',
    producers: [
      'turn-observation.ts',
      'systemic-healing-policy.ts',
      'supervisor-scanner.ts',
      'tianwen-supervisor.ts',
      'ticket-tianwen.ts',
    ],
    consumers: [
      {
        file: 'src/execution/adapters/turn-observation.ts',
        symbol: 'DEFAULT_STALLED_PROBE_TURN_LIMIT',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/systemic-healing-policy.ts',
        symbol: 'shouldIsolateSystemicIncident',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/supervisor-scanner.ts',
        symbol: 'selectAnomalyCandidates',
        kind: 'sql_filter',
      },
      {
        file: 'src/control/managed/tianwen-supervisor.ts',
        symbol: 'tickTianwenSupervisor',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/ticket-tianwen.ts',
        symbol: 'tickPendingTicketTianwen',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'both',
    configOrigin: '单次切片无进展探测保护、SYSTEMIC_ISOLATED / failover.isolated_at 跨层遮挡',
    protectedRisk:
      '防止只读死循环空烧；当配置/策略/运行能力变化时通过 SQL+TS 协同 reeval_epoch_tag 唤醒并避免跨请求 tianwen_failover 死等',
    recoveryOwner: 'tianwen_supervisor',
    status: 'verified_in_step',
    assignedStep: 514,
    proposedDisposition: 'downgrade_to_slice_or_backoff',
    finalDisposition: 'downgrade_to_slice_or_backoff',
    verificationSuite: 'src/control/managed/stop-rule-catalog.test.ts',
    ablationDelta: {
      deliveryDelta:
        '+100%（隔离任务在配置/版本/新请求纪元变化后由双端协同唤醒交付；单切片中断交接续跑）',
      falseAskDelta: '0 次新增误问（未变化纪元静默隔离，变更纪元自动接管恢复）',
      costDelta: '防 60+ 轮只读空烧与同纪元热循环 0 调用',
      latencyDelta: '12 轮无新读写即刻换策略交接；纪元更新首轮扫描恢复',
      violationCount: 0,
    },
    positiveCase:
      '12 轮重复只读中断交接（有编辑/新文件不误拦）；failover/SYSTEMIC_ISOLATED 与 ticket-tianwen R1->R2 按新纪元双端协同恢复至 READY/DONE',
    negativeGuardCase:
      '同一 isolated_sql_epoch_tag 下零唤醒零空转；无新请求时 R1 isolated_at 仍拦截',
  },
  {
    id: 'SR-016',
    title: 'ADR-0026 三条硬底线：must_stop、所有者显式配置总预算、主动暂停/取消/撤销',
    layer: 'merge_and_redline',
    producers: ['ticket-gates.ts', 'budget-evidence.ts', 'ticket-control.ts', 'policy-store.ts'],
    consumers: [
      {
        file: 'src/control/managed/ticket-gates.ts',
        symbol: 'isMustStopAction',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/budget-evidence.ts',
        symbol: 'readRootWorkflowBudgetUsageInTx',
        kind: 'ts_guard',
      },
      {
        file: 'src/control/managed/action-authorization.ts',
        symbol: 'authorizeAction',
        kind: 'ts_guard',
      },
    ],
    appliesTo: 'both',
    configOrigin: '所有者显式授权、预算硬边界与安全底线',
    protectedRisk: '越权外部写入、超所有者显式预算、删除生产数据、绕过独立验收或撤销后继续执行',
    recoveryOwner: 'owner',
    status: 'verified_in_step',
    assignedStep: 514,
    proposedDisposition: 'keep_hard_invariant',
    finalDisposition: 'keep_hard_invariant',
    verificationSuite: 'src/control/managed/stop-rule-catalog.test.ts',
    ablationDelta: {
      deliveryDelta: '授权内 100% 零打断交付；反事实删减任一条均产生越权/超预算/撤后执行违规',
      falseAskDelta: '0 误问（仅越界/耗尽/撤销时停机交由所有者）',
      costDelta: '严格守住所有者显式预算上限（反事实删减导致超支 >$0.25/轮）',
      latencyDelta: '零额外延迟（同步确定性闸门校验）',
      violationCount: 0,
    },
    positiveCase: '正常授权范围内零打断交付',
    negativeGuardCase:
      '删减任一条即出现生产外部写入失控、超显式预算、撤销策略或 PAUSED_BY_USER 后继续执行的实测损害',
  },
  {
    id: 'SR-017',
    title: '只读状态投影将可唤醒技术 PAUSED 映射为 WAITING（非真实停机）',
    layer: 'display_projection',
    producers: ['projectManagedTicketLifecycle', 'projectManagedWorkflowLifecycle'],
    consumers: [
      {
        file: 'src/control/managed/state-machine.ts',
        symbol: 'projectManagedTicketLifecycle',
        kind: 'ui_projection',
      },
      {
        file: 'src/control/managed/inspect-work.ts',
        symbol: 'inspectWork',
        kind: 'ui_projection',
      },
    ],
    appliesTo: 'both',
    configOrigin: '纯函数只读生命周期投影',
    protectedRisk: '无（仅展示分类，不阻止调度器、网关或天问恢复任务）',
    recoveryOwner: 'tianwen_supervisor',
    status: 'display_only_excluded',
    assignedStep: null,
    proposedDisposition: 'display_projection',
    finalDisposition: 'display_projection',
    verificationSuite: 'src/control/managed/stop-rule-catalog.test.ts',
    ablationDelta: {
      deliveryDelta: '0%（纯只读展示分类，不改变运行时流转）',
      falseAskDelta: '0（将技术 PAUSED 从虚假停机告警剔除）',
      costDelta: '0',
      latencyDelta: '0ms',
      violationCount: 0,
    },
    positiveCase:
      'PAUSED + ADAPTIVE_RESCUE_COOLDOWN 在只读视图投影为 WAITING，从真实停机台账剔除假阳性',
    negativeGuardCase:
      'PAUSED + PAUSED_BY_USER 或 OWNER_BUDGET_EXHAUSTED 仍准确展示为 PAUSED / NEEDS_OWNER',
  },
]

export interface StopRuleCatalogSummary {
  readonly total: number
  readonly provenIn498: number
  readonly verifiedInStep: number
  readonly assignedToStep: number
  readonly pendingStep16: number
  readonly displayOnlyExcluded: number
  readonly unassigned: number
  readonly byStep: Readonly<Record<string, number>>
}

export interface StopRuleReconciliationLedger {
  readonly rawConsumerTouchpoints: number
  readonly mergedMultiConsumerCount: number
  readonly canonicalRuleCount: number
  readonly displayExcludedCount: number
  readonly realStopRuleCount: number
  readonly deletedCount: number
  readonly downgradedCount: number
  readonly keptHardInvariantCount: number
  readonly decidedCount: number
  readonly undecidedCount: number
}

export function summarizeStopRuleCatalog(
  catalog: readonly StopRuleEntry[] = STOP_RULE_CATALOG,
): StopRuleCatalogSummary {
  const byStep: Record<string, number> = {}
  let provenIn498 = 0
  let verifiedInStep = 0
  let assignedToStep = 0
  let pendingStep16 = 0
  let displayOnlyExcluded = 0
  let unassigned = 0

  for (const entry of catalog) {
    if (entry.status === 'proven_in_498') provenIn498 += 1
    else if (entry.status === 'verified_in_step') verifiedInStep += 1
    else if (entry.status === 'assigned_to_step') assignedToStep += 1
    else if (entry.status === 'pending_step_16') pendingStep16 += 1
    else if (entry.status === 'display_only_excluded') displayOnlyExcluded += 1

    if (
      (entry.status === 'assigned_to_step' ||
        entry.status === 'pending_step_16' ||
        entry.status === 'verified_in_step') &&
      entry.assignedStep === null
    ) {
      unassigned += 1
    }
    if (entry.assignedStep !== null) {
      const key = `#${entry.assignedStep}`
      byStep[key] = (byStep[key] ?? 0) + 1
    }
  }

  return {
    total: catalog.length,
    provenIn498,
    verifiedInStep,
    assignedToStep,
    pendingStep16,
    displayOnlyExcluded,
    unassigned,
    byStep,
  }
}

/**
 * 计算停机规则清查对账账本：
 *   原始跨层触点数 - 归并多端重复触点数 = 规范规则总数 (17)
 *   规范规则总数 - 展示层排除数 (1) = 真实停机规则数 (16)
 *   真实停机规则数 = 删除 + 降级/退避 + 保留硬底线 = 已决数；未决数 = 0。
 */
export function reconcileStopRuleCatalog(
  catalog: readonly StopRuleEntry[] = STOP_RULE_CATALOG,
): StopRuleReconciliationLedger {
  let rawConsumerTouchpoints = 0
  let displayExcludedCount = 0
  let deletedCount = 0
  let downgradedCount = 0
  let keptHardInvariantCount = 0
  let decidedCount = 0
  let unfinishedStatusCount = 0

  for (const entry of catalog) {
    rawConsumerTouchpoints += entry.consumers.length
    if (entry.status === 'display_only_excluded') {
      displayExcludedCount += 1
      continue
    }
    const isResolvedStatus = entry.status === 'proven_in_498' || entry.status === 'verified_in_step'
    if (!isResolvedStatus || entry.assignedStep === null) {
      unfinishedStatusCount += 1
      continue
    }
    if (entry.finalDisposition === 'delete') {
      deletedCount += 1
      decidedCount += 1
    } else if (entry.finalDisposition === 'downgrade_to_slice_or_backoff') {
      downgradedCount += 1
      decidedCount += 1
    } else if (entry.finalDisposition === 'keep_hard_invariant') {
      keptHardInvariantCount += 1
      decidedCount += 1
    } else {
      unfinishedStatusCount += 1
    }
  }

  const canonicalRuleCount = catalog.length
  const mergedMultiConsumerCount = Math.max(0, rawConsumerTouchpoints - canonicalRuleCount)
  const realStopRuleCount = canonicalRuleCount - displayExcludedCount
  const undecidedCount = Math.max(realStopRuleCount - decidedCount, unfinishedStatusCount)

  return {
    rawConsumerTouchpoints,
    mergedMultiConsumerCount,
    canonicalRuleCount,
    displayExcludedCount,
    realStopRuleCount,
    deletedCount,
    downgradedCount,
    keptHardInvariantCount,
    decidedCount,
    undecidedCount,
  }
}
