import {
  CI_NO_PATH_PRODUCER_IDS,
  CI_OUTREACH_PRODUCER_IDS,
  checkTimeoutFixture,
  ciCauseFixture,
  commitConfigBindingFixture,
  DECISION_STAGING_PRODUCER_IDS,
  DRIFT_REQUEST_PRODUCER_IDS,
  decisionStagingFixture,
  driftCauseFixture,
  GATEWAY_COMMON_PAUSE_PRODUCER_IDS,
  GOVERNANCE_PRODUCER_IDS,
  gatewayPauseCauseFixture,
  gatewaySameHeadFixture,
  heartbeatFenceFixture,
  INHERITED_RESCUE_PRODUCER_IDS,
  inheritedRescueFixture,
  missingCheckLinkFixture,
  nonBusinessExitFixture,
  orphanDecisionFixture,
  orphanGatewayReceiptFixture,
  POST_PR_REVIEW_PRODUCER_IDS,
  POST_PR_SUPPLEMENT_PRODUCER_IDS,
  requiredChecksShapeFixture,
  type StopRuleFixture,
  type StopRuleProducerId,
  supervisorBudgetBoundaryFixture,
  TECHNICAL_ADMISSION_PRODUCER_IDS,
  technicalAdmissionFixture,
  upgradeDrainFixture,
} from './stop-rule-producers.js'

/** #589 受限静态归类。记录提议的责任票，不是 GitHub 认领，不授予变更或发布权限。 */
export type StaticStopRuleClass = 'hard' | 'soft' | 'result' | 'composite' | 'exempt' | 'pending'

export interface StaticStopRuleAssessment {
  readonly classification: StaticStopRuleClass
  readonly owner_ticket: number | null
  readonly rule_id: string | null
  readonly rationale: string
  readonly wake: {
    readonly kind: 'linked' | 'unknown' | 'none' | 'not_applicable'
    readonly detail: string
  }
  readonly source_refs: readonly string[]
  readonly confidence: 'static_traced' | 'partially_traced' | 'unreviewed'
  readonly candidate_kind?: Exclude<StaticStopRuleClass, 'pending'>
  readonly producer_ids?: readonly StopRuleProducerId[]
  readonly fixture?: StopRuleFixture
}

export interface StaticStopRuleGroup extends StaticStopRuleAssessment {
  readonly branch_ids: readonly string[]
}

/** R2 / R3 审计 JSON 保留冻结来源；有变更的现行绑定另行复核，不回写原始运行证据。 */
export const STOP_REVIEW_SOURCE = {
  base_commit: 'b2d6ed3849722f06f01f51859f566355506a4381',
  audit_sha256: '2590577528600488e895fdca22c94bfd72155452bcdfdf2dee5c966dff831de1',
  continuation_audit_sha256: 'd21fb2c0ea9eb6cd518d3e3d04824058ca055481ab722ee9d603c49870717c23',
  sql_split_audit_sha256: '95844ad0052f95f8f516846bb7eb534420bc049e65f02e70c862217862e72e89',
  producer_input_audit_sha256: '7b39aa3779b137b3b8248b9e298f6eec2414d30df1c80f40345eaddfc3cae293',
  // 仅保留旧分支的来历，不注册为现行规则，也不豁免以后重新出现的分支。
  retired_results: [
    {
      before_commit: '224a6a082fbf385afaa1e37afb08c32d89ac40b3',
      owner_ticket: 593,
      rule_id: 'SR-006',
      branches: [
        {
          branch_id: 'branch-v1:83a16bb22948ab524e6eebb9bbb2cc6b4dffaf375d8f7ee6d62e225ad47c19ba',
          source_ref: 'src/control/managed/supervisor-actions.ts:535',
          cause: 'missing_supervision_plan',
        },
        {
          branch_id: 'branch-v1:e05c6a1aff2f618d250cba6e6ff6d0582031b21c67ec8086df8433cd3dc11ebc',
          source_ref: 'src/control/managed/supervisor-actions.ts:555',
          cause: 'action_option_mismatch',
        },
      ],
      rationale:
        '原本把格式问题投影为 WAITING_HUMAN；现由有界格式纠错处理，锁内形状复验失败也只废弃本轮提案。其他权限及业务升级分支仍独立复核。',
      fixture: {
        file: 'src/control/managed/tianwen-failover.test.ts',
        selector: '#593 技术提案格式异常不打扰本人，安全重试后续跑',
      },
    },
  ],
  root_defer_guard_replacements: {
    before_commit: '0ce9dcb2516f53725a93d5e9445924c0aa0f9170',
    reason:
      '仅在锁定的根验证无进展事实下排除技术重验及无本人事项的重复 CI 误升级；其余人工状态路径仍无实际决策绑定。',
    branches: [
      {
        old_branch_id: 'branch-v1:13c8ab15748def3ae1ec15371046cff51ed7b5a7d08f9684433bbacb30a88c65',
        new_branch_id: 'branch-v1:0c8ec1e37e1b89da5f32b944a4fda21a7e32d090116134320d86798e47c4bcaa',
      },
      {
        old_branch_id: 'branch-v1:03fb6f14f8c0e15170a9617d86db19b928e9de386d787e338b4651ebe0c9ee42',
        new_branch_id: 'branch-v1:e6fe57bfac200b8e66179574546e84a08b89c6c6faa85dfc7c3c5868b8a4843d',
      },
    ],
  },
  sql_split_replacements: [
    {
      old_branch_id: 'branch-v1:d67ca001ae052ea8c8385eb59f7d17d69ca4245fc206c4fdaec001aee803c481',
      new_branch_ids: [
        'branch-v1:43eb674f21be6dc2392b4f4f63cc7c128bf30dd20dd39cfe687828cb5e54aa94',
      ],
    },
    {
      old_branch_id: 'branch-v1:76e3d7c6d7970715d51f860762f1f00d726366c83477f16053a41e9ce3a798c4',
      new_branch_ids: [
        'branch-v1:3e49344ffa1dec4bb9c57561d8ce394ae022b9d45a150b948a8b5b6e61b553ed',
        'branch-v1:068e9f367e26d07ee3d0f13892762d21bbaf21140e25db39da6cd095c18213d5',
      ],
    },
    {
      old_branch_id: 'branch-v1:ae7538bde011ce1e3db01260faf8cccaa8ea078f5048f75350b28473ab09fe01',
      new_branch_ids: [
        'branch-v1:a97a8dde54826c58da89b16e12fcae3708caad91e64ac49a855ab7846635b548',
        'branch-v1:211233cc608f18d62068e8fc882aaf3a959ff32e104e474648e0addb115d021b',
        'branch-v1:7fa145b2f85b1aeaf4710cabfeecec2baa028d5141fede7f277105cf90bc8bb9',
        'branch-v1:966fad3f23b9f5a582365fd5674add745d4b1b50d565b286292886cf129a2a01',
        'branch-v1:2ba34626f0ec13b8a5adfbccf0ec1a7db31741a4ef7b001035df6dce5f6dd5da',
      ],
    },
    {
      old_branch_id: 'branch-v1:fdd61e8d097002eb6a8f25f1ffa0625459131d46c0f82c9d230752a91f9cef68',
      new_branch_ids: [
        'branch-v1:0b0fb06bd1952e9ef64bd0a3d4509be1e6423f7292caacecfb9fdf8b07966a31',
        'branch-v1:7b5241514ee9f0dd8775afad537dff292cb7baf60294d58c5fa709b6dc4c78e3',
      ],
    },
  ],
} as const

const headDriftFixture = {
  file: 'src/control/managed/head-drift.test.ts',
  selector: '合法 PR 换头禁止旧归档，冷却到期后只读重观测稳定头并重验',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const supervisorPreflightFixture = {
  file: 'src/control/managed/tianwen-supervisor.test.ts',
  selector: '监督准备失败不留下新诊断认领',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const postPrReviewCausesFixture = {
  file: 'src/control/managed/pr-review-poller.test.ts',
  selector: '达到 maxRounds 上限与其他外部 review 原因各自归档',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const postPrSupplementCausesFixture = {
  file: 'src/control/managed/spec-supplement-sync.test.ts',
  selector: '已有规范限制请求只追加有效提醒',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const existingReviewRequestFixture = {
  file: 'src/control/managed/pr-review-poller.test.ts',
  selector: '已有 review 限制请求时，旧 HEAD 与重复受信评论不增发',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const existingSupplementRequestFixture = {
  file: 'src/control/managed/spec-supplement-sync.test.ts',
  selector: '已有规范限制请求只追加有效提醒',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const writebackRevisionFixture = {
  file: 'src/control/managed/managed-issue-writeback.test.ts',
  selector: '真实换版后区分旧通知与当前修订',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const mergeBaseHistoryFixture = {
  file: 'src/control/managed/merge-queue-integration.test.ts',
  selector: '真实 Git 基线变化分离重复、计数和合法续进',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const stalledPrReadyFixture = {
  file: 'src/control/managed/merge-queue-integration.test.ts',
  selector: '滞留 PR_READY 复评区分入队、真实错误和忙碌跳过',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const expiredWorktreeFixture = {
  file: 'src/control/managed/liveness.test.ts',
  selector: '失租恢复只接受干净或合法工作区',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const ownerSliceAdmissionFixture = {
  file: 'src/control/managed/liveness.test.ts',
  selector: '入队时局部切片与所有者总预算分开',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

export const STOP_RULE_REVIEW: readonly StaticStopRuleGroup[] = [
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-SERVICE-LOCK',
    rationale: '驻留单例锁丢失已触发 stop、非零退出和限时 drain；BLOCKED 只是健康回执。',
    wake: {
      kind: 'not_applicable',
      detail: '由 systemd 失败重启或 CLI 明确重启，不等同任务恢复。',
    },
    source_refs: [
      'src/cli/service.ts:417-435',
      'deploy/systemd/keel-serve.service:26-31',
      'src/cli/service.ts:428',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:adad8731c3a1fa5044447884f07d97c29ed1b961f69cad87808b2704e1dd38ba'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-SERVICE-START',
    rationale: 'serve catch 尝试写健康 BLOCKED；非零退出与释放锁由外层处理，不是另一条任务门。',
    wake: {
      kind: 'not_applicable',
      detail: '修复启动前置后重启；此回执自身不派发。',
    },
    source_refs: ['src/cli/service.ts:677-708', 'src/cli/service.ts:682'],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:c167b92861a9b1b0e6ebdb2ce5aa9548046009e18a555c18abb70a6b727b7eb8'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-HARNESS-RESULT',
    rationale:
      'Claude 解析出耗尽回执，保留 usage 与 session/probe 事实；适配器没有创建决定或终止原单。',
    wake: {
      kind: 'not_applicable',
      detail: '控制面后续决定退避或换模型。',
    },
    source_refs: [
      'src/execution/adapters/claude-code.ts:224-268',
      'src/execution/adapters/claude-code.ts:252',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:40c62d94f42c691c72fe8773b51f2fb9c6115d0522edd017c195336335cf1600'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-HARNESS-RESULT',
    rationale: 'Codex 在退出码零但解析器标明 isError 时返回失败回执；不等于控制面终止。',
    wake: {
      kind: 'not_applicable',
      detail: '控制面按现有配额、事实或恢复规则消费。',
    },
    source_refs: ['src/execution/adapters/codex.ts:184-216', 'src/execution/adapters/codex.ts:198'],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:a9eb2e77b3c6a1e40cea61608ef768da2f784b74796e1c45411716c0d0ee65a1'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-HARNESS-RESULT',
    rationale: 'Pi 非零退出且有实际 reported usage 时返回带用量的失败回执；不是门禁本体。',
    wake: {
      kind: 'not_applicable',
      detail: '控制面按用量和失败事实重评。',
    },
    source_refs: ['src/execution/adapters/pi.ts:208-222', 'src/execution/adapters/pi.ts:212'],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:378cc422beb04bfa03170ca26408c2edaf8996e05242931f2ac75e4b9193217a'],
  },
  {
    classification: 'exempt',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-HISTORY',
    rationale:
      '历史 feedback/timer/task/run 表已在 0043 Up 删除；旧 CHECK 仅对历史迁移和回滚有意义。',
    wake: {
      kind: 'not_applicable',
      detail: '当前运行路径不读已退役表；保留迁移回滚复验。',
    },
    source_refs: [
      'migrations/1000000000043_contract-retired-tables.sql:286-294',
      'migrations/1000000000003_github_ingress.sql:8',
      'migrations/1000000000009_human_review_ttl.sql:13',
      'migrations/1000000000026_external_review_rework.sql:6',
      'migrations/1000000000026_external_review_rework.sql:14',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:054974d2bd0bcd658a8eaffcf1b3bb7087c029760f1041cbb271efa6f5c699ba',
      'branch-v1:b3b1b3f44f2e0ad84a76561749b90d1ab1ab0aa36272c0e625707bff13285171',
      'branch-v1:8c27ae4405addd1fa7b2035361a89bdec0f510f421706a92e4282685abbadd10',
      'branch-v1:3330e329ab4e786546f58b31dd63d5926add07e5c7e0bf7f4f37e7f831c49cea',
    ],
  },
  {
    classification: 'exempt',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-HISTORY',
    rationale: '0031 的双 owner XOR 在 0043 Up 被删除，现保留 workflow 单 owner 不变量。',
    wake: {
      kind: 'not_applicable',
      detail: '仅当前版本；不可从历史处置推断回滚行为。',
    },
    source_refs: [
      'migrations/1000000000043_contract-retired-tables.sql:258-264',
      'migrations/1000000000031_managed-issue-writeback.sql:8',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:e09c21b087deff9c510535ed2c58a3de6cb92c3999336dd8ce9686baa28783a9'],
  },
  {
    classification: 'exempt',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-HISTORY',
    rationale: '0014/0015 的状态与目标 CHECK 由 0032 Up 更替，不是当前运行路径的门。',
    wake: {
      kind: 'not_applicable',
      detail: '保留历史迁移兼容审查。',
    },
    source_refs: [
      'migrations/1000000000032_zero-touch-merge-contract.sql:6-20',
      'migrations/1000000000014_action-gateway.sql:7',
      'migrations/1000000000015_required-checks.sql:7',
      'migrations/1000000000015_required-checks.sql:14',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:f6c948772c5990fe0ce568e84f5b362f0d6e13853cc0da33d532d24b67712333',
      'branch-v1:51bac5b85ca847d917c87c482f7e706e16cdc273f8fe3e95faf7af1781a4ea64',
      'branch-v1:253b39514bbdcdc4bb105ee4928b86b0ef81815a5a1bda2f7ccd50695aaf907a',
    ],
  },
  {
    classification: 'exempt',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-HISTORY',
    rationale: '0042 的 check failure kind 定义由 0044 Up 更替。',
    wake: {
      kind: 'not_applicable',
      detail: '仍需对已部署约束 PG introspection。',
    },
    source_refs: [
      'migrations/1000000000044_head-drift-failure-kind.sql:3-6',
      'migrations/1000000000042_check-failure-kinds.sql:5',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:c0fe86203a01aef86bac739b1390789d2a4001ea72d59fc5ef5dbce6f70f518b'],
  },
  {
    classification: 'exempt',
    owner_ticket: 594,
    rule_id: 'BASE-LIVENESS-PROJECTION',
    rationale: 'liveness-policy 模块的状态说明表仅文字映射，此锚点不是选择器或状态写。',
    wake: {
      kind: 'not_applicable',
      detail: '只排除该字段，不排除 evaluateTicketLiveness。',
    },
    source_refs: [
      'src/control/managed/liveness-policy.ts:116-143',
      'src/control/managed/liveness-policy.ts:121',
      'src/control/managed/liveness-policy.ts:137',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:4f4ae5b3972f1e4a6f0554957827db32d5faa964ad387f40881ff46173171427',
      'branch-v1:1d2e1c4d0555388552f4dd24c5694fdf02e35a3a3ec63532368ef71e6d2bb1bd',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-SHAPE',
    rationale:
      '当前 repo 配置形状：local_path 为空或绝对路径，issue_label 非空；是输入完整性而非任务退避。',
    wake: {
      kind: 'not_applicable',
      detail: '拒绝无效数据，由新合法输入纠正；未内省已迁移库。',
    },
    source_refs: [
      'migrations/1000000000005_repo_local_path.sql:15-20',
      'migrations/1000000000006_repo_issue_label.sql:12-20',
      'migrations/1000000000005_repo_local_path.sql:18',
      'migrations/1000000000006_repo_issue_label.sql:17',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:59acb7d3e524672caa9df965cd84704afaf8e6e814897f006e9ac507c8bd8afa',
      'branch-v1:500d2cd0198cc12b78ff5c388dc2637c3396bc4ee74add9d61b2024cf0429b77',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-SHAPE',
    rationale:
      '当前 Up 形状/枚举保护状态机输入、交付目标、规格来源或失败分类；值域规划可以独立变更，形状不可盲过。',
    wake: {
      kind: 'not_applicable',
      detail: '合法新输入或迁移契约；没有 PG 部署回执。',
    },
    source_refs: [
      'migrations/1000000000018_workflow-routing.sql:143-149',
      'migrations/1000000000032_zero-touch-merge-contract.sql:6-20',
      'migrations/1000000000040_governance-polish.sql:17-29',
      'migrations/1000000000044_head-drift-failure-kind.sql:3-6',
      'migrations/1000000000018_workflow-routing.sql:145',
      'migrations/1000000000032_zero-touch-merge-contract.sql:7',
      'migrations/1000000000032_zero-touch-merge-contract.sql:11',
      'migrations/1000000000032_zero-touch-merge-contract.sql:19',
      'migrations/1000000000040_governance-polish.sql:23',
      'migrations/1000000000044_head-drift-failure-kind.sql:5',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:153119169b143b63a33de6cbe00b270623575dd69a8d66b9030ce2ffa3bd439a',
      'branch-v1:9a0567ef531bf55325510bbca6cdad9a9dfc1f31e659940359887f6555d2d714',
      'branch-v1:14c078a0eadb6409da5f7f99f32a0fd21607ff4a9831e27e8106981074f63039',
      'branch-v1:96a96a68145a871c617e6c3fd941fe41b233e8e2969ff40ac9e67c2e592328ec',
      'branch-v1:2f489b297c64f2c7f2ce67e04039e8f0a1caa6ce1f2fb24f8574a04ac7a93985',
      'branch-v1:474957c62287a4e6e41237b33acdb60a88048c385bb56ed0fe5675d87c440e5a',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale:
      '结算旧 attempt 或更新已暂停任务的诊断，监督可能消费原因；FAILED 不在 UNCERTAIN 读窗。',
    wake: {
      kind: 'not_applicable',
      detail: '回执不自动重发，有效的新意图/显式重试另核。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:1330-1370',
      'src/control/managed/action-store.ts:1335',
      'src/control/managed/action-store.ts:1362',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:8e17d8c10cc3ec08a115abcd2fa5aad53e14020f2e06462d5aa14e606973e5d3',
      'branch-v1:5ebd3e80e0665de222b076475f4f1284085061b2365dc027e0ca23cfbfb95488',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale:
      '撤销、暂停与旧 generation 不得自动重派；合并回查失败结果只能写入仍匹配的尝试。共用 fence 也用于受信重验，不独属 owner 决策。',
    wake: {
      kind: 'linked',
      detail: '新一代意图，按当前许可验证后。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:1304-1353',
      'src/control/managed/action-control.ts:57-77',
      'src/control/managed/action-store.ts:1346',
      'src/control/managed/action-control.ts:66',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ac7a4533f8c9a3c765d880660c791959020d4cd5c38b0a63c50956c929ef6595',
      'branch-v1:ea8d8130fb8707ab92bb310e1a986e8598446a060c047642a34d65a98e11f8a7',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 590,
    rule_id: 'SR-007',
    rationale: '失去合并 slot 后旧动作不能执行；block 旧意图并使合法任务回 PR_READY。',
    wake: {
      kind: 'linked',
      detail: '下一轮依当前 slot、授权与相同 HEAD 申请。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:1555-1612',
      'src/control/managed/merge-queue-ownership.test.ts:623-669',
      'src/control/managed/action-store.ts:1560',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:8766e0a1f989de04fae5a0155c44fb6a763973ccfe7e6dd328c4745ba5f450ed'],
  },
  {
    classification: 'result',
    owner_ticket: 590,
    rule_id: 'SR-007',
    rationale: '返回已发生的同-base 退避或次数限制收据，不是第二条规则。',
    wake: {
      kind: 'not_applicable',
      detail: '各自真实 PAUSED 分支仍待唤醒证据。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:399-476',
      'src/control/managed/action-merge-store.ts:413',
      'src/control/managed/action-merge-store.ts:476',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ecab7cf3d8f80a7f0481c71632fb42659493a33e02545e210522d5636ce45f1e',
      'branch-v1:b6cf2f8c33a55050a67cd5bfce2b18b6f9fa6642b219e216a277f9b98dae2b67',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-010',
    rationale: '旧 HEAD 的待执行动作和待检查目标失效；在途未明不等同失败。',
    wake: {
      kind: 'linked',
      detail: '新 HEAD/current generation 重绑验证；在途只读对账。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:560-608',
      'src/control/managed/head-drift.ts:573',
      'src/control/managed/head-drift.ts:582',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:6a18756a4ebc3914b3a219b33749047b085fc58f3413b056670e3e2f740bdce9',
      'branch-v1:b3b83f1acb857c52e571bd70f410f8eebc8f5614666614e2679fca81cb5f2859',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-010',
    rationale: '返回已存在的人工等待状态，未创建第二次请求。',
    wake: {
      kind: 'not_applicable',
      detail: '已有决定路径负责续跑。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:630-647',
      'src/control/managed/head-drift.ts:642',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:8ac31e397562b98fee524b57074619be2e5eafcd6032e0010576436b2ef48141'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale: '返回漂移退避或等待决定收据，不把技术原因推定为需本人。',
    wake: {
      kind: 'not_applicable',
      detail: '实际 gate 条件另查。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:719-731',
      'src/control/managed/head-drift.ts:807-863',
      'src/control/managed/head-drift.ts:729',
      'src/control/managed/head-drift.ts:852',
      'src/control/managed/head-drift.ts:861',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:e0337d49f5a44c5c1484fbe4c7215e319dbdac640dcf8bd5b0ca4e5a2189a9f7',
      'branch-v1:d61d4cfca3275b929f432b47bad645a175cf747270e9023507beb5917e61b084',
      'branch-v1:9cb88455e609951b3f160aa7605a6437f98c96827d9b98bb8e02e7d53cfef021',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '显式撤销委托硬阻止旧授权继续，并暂停受控的在途工作。',
    wake: {
      kind: 'linked',
      detail: '新有效委托与新控制代次，不复用旧批准。',
    },
    source_refs: [
      'src/control/managed/policy-store.ts:341-390',
      'src/control/managed/policy-store.ts:366',
      'src/control/managed/policy-store.ts:368',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:6f9fc59189bd4cbe4dcf07e8dcd47a185e2c76e9f509642441fbb5bd9dd496e4',
      'branch-v1:5869ed9bceb323183536c05f077599b9241f9837eb58b1b6b4d08a5ebead3e08',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '授权或事实变化使旧决定失效，重开 PROCESSING；不是人工询问。',
    wake: {
      kind: 'linked',
      detail: '按新 revision 和当前凭据重评。',
    },
    source_refs: [
      'src/control/managed/decision-store.ts:685-733',
      'src/control/managed/decision-store.ts:725',
      'src/control/managed/decision-store.ts:727',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:c5d537372777b8c9361a69ee6beca8c9545782b4ad689d643325d1373927167a',
      'branch-v1:0cb7ac8e4517a0468858935f016d039485c9f372d1f44d499439b9fa98be3bff',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: 'owner override 使旧阶段收据失效；失败的是旧证据，不是原单终态。',
    wake: {
      kind: 'linked',
      detail: '新决定绑定的新阶段重新验证。',
    },
    source_refs: [
      'src/control/managed/decision-store.ts:2094-2146',
      'src/control/managed/decision-store.ts:2141',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:8f81acf7698de62c0428ee252548664ccc8e0ce903cd8c2a2a8a1c29b5ddd9aa'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'SR-005',
    rationale: '锁内 scope followup 建立待工作节点或交接暂停，授权与范围校验是单独硬条件。',
    wake: {
      kind: 'linked',
      detail: '子任务解决 scope 后更新依赖和当前证据；端到端待测。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1009-1049',
      'src/control/managed/ticket-tianwen.ts:863-897',
      'src/control/managed/supervisor-actions.ts:1024',
      'src/control/managed/supervisor-actions.ts:1027',
      'src/control/managed/ticket-tianwen.ts:863',
      'src/control/managed/ticket-tianwen.ts:866',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ed74de4b0514f00e317d27e47694d735b0527e40f3c277e2a5931fe15502d037',
      'branch-v1:a1b62083ed9d1563ec7a1e8474781aa51fc3de20f8e3dcdde412905bcbc7571b',
      'branch-v1:28184002c2097ff5743b5eadd0b76026fbb2333d3af7bdbf56ce574ecaae5369',
      'branch-v1:f5d7282abb6492335c1bd81e6d10251b8d7dcf440b527300a12b7062b4d41a04',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-005',
    rationale: '停止状态是已建立的 scope followup 等待结果，不另计。',
    wake: {
      kind: 'not_applicable',
      detail: '由原 scope followup 事实消费。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1059-1060',
      'src/control/managed/ticket-tianwen.ts:913-920',
      'src/control/managed/supervisor-actions.ts:1059',
      'src/control/managed/ticket-tianwen.ts:919',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5b7b1ee4ddcb4d6ff8f99bb1a1aa190d06e571cac0fe20afbda7ccafa8bc887a',
      'branch-v1:d0b31ab002aab8850f5b36e458cb727f59ade2e8653ed3ef990ece4953ec27e9',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-COOLDOWN',
    rationale: '写 next_retry_at 的退避与能否继续的 owner 预算独立，不等同固定模型次数。',
    wake: {
      kind: 'linked',
      detail: '指定 next_retry_at 与尚有效授权；实际唤醒轨迹待跑。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1205-1254',
      'src/control/managed/supervisor-actions.ts:1225',
      'src/control/managed/supervisor-actions.ts:1227',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:1d1f4cc6a19d8f76234660515ad3e33d7174c10a251ebfc31cf705d34a1ac321',
      'branch-v1:403857db863f25b8181d6d402bd258e07cc424e80083e03f898e433e6e8de04d',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-COOLDOWN',
    rationale: '返回上一退避结算，不新增退避。',
    wake: {
      kind: 'not_applicable',
      detail: '退避消费者另证。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1254-1266',
      'src/control/managed/supervisor-actions.ts:1264',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:1c6a56da71f7052eba0bd7e210ae89c05c0d19c46ff1acd8f836ccadc23672ed'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-DEPENDENCY',
    rationale: '受控依赖闭环之前按有界窗口暂停本单，不能推断独立任务也停。',
    wake: {
      kind: 'linked',
      detail: '依赖完成或绑定重查条件满足。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1326-1365',
      'src/control/managed/supervisor-actions.ts:1343',
      'src/control/managed/supervisor-actions.ts:1345',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:eb1910a2754cc5cbb7cf8914c86cf275dce2dd03862fe34093af28c86b93d9d0',
      'branch-v1:71f78ade00b350fba2024fe5eab05677c5b310340b2e73131a2850342ee2b223',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-DEPENDENCY',
    rationale: '返回依赖等待收据，不重复计停。',
    wake: {
      kind: 'not_applicable',
      detail: '由实际依赖等待消费。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1372-1383',
      'src/control/managed/supervisor-actions.ts:1382',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:0deca371d53c78cf7c12956bdd1df2086320634ae84b5962862e54396d28d1cb'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-CHILD',
    rationale: '受控拆票后等待绑定的子单，不同于 scope followup。',
    wake: {
      kind: 'linked',
      detail: '子任务结果与完成证据结算。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1407-1438',
      'src/control/managed/supervisor-actions.ts:1414',
      'src/control/managed/supervisor-actions.ts:1417',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:bbf2c8434ceed22a6ed37006041b5fc84d4b570d9defcbdf539c69a9b8e66c67',
      'branch-v1:c97f2505eb45219fe42bc2d7b3a192c26d36ff08a7dd1c2197c75f8606f3dbfc',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-CHILD',
    rationale: '回执传播暂停或孩子终态，不重复计一次根规则。',
    wake: {
      kind: 'not_applicable',
      detail: '不保证该路径会自动重启终态子票。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:1448-1459',
      'src/control/managed/adaptive-rescue-store.ts:2318-2332',
      'src/control/managed/supervisor-actions.ts:1456',
      'src/control/managed/adaptive-rescue-store.ts:2329',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:4c2833af557cfc9041e097b7b354cb2b4a468e85e2ba4280554450f11fbc4c67',
      'branch-v1:dea8bb4d921051ad0989e6fb959dda239d37aa26447e182d8e657677e8893e7e',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-CHILD',
    rationale: '传播已确定的子单 terminal 并隔离节点，不增加超时，保留独立兄弟的调度资格。',
    wake: {
      kind: 'not_applicable',
      detail: '终态不由记录唤醒；独立兄弟各自调度。',
    },
    source_refs: [
      'src/control/managed/adaptive-rescue-store.ts:2303-2325',
      'src/control/managed/workflow-store.ts:1533-1563',
      'src/control/managed/adaptive-rescue-store.ts:2304',
      'src/control/managed/adaptive-rescue-store.ts:2307',
      'src/control/managed/workflow-store.ts:1537',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:f86ef3dd0365923fbecdde2275cf92f6018615cd06f31e20b00920067a5e689c',
      'branch-v1:6e42040ecc48091ba2fd02203009cace0ea862c9f76c7c045f8f016e5138e322',
      'branch-v1:db1f499c9b7d5ca826bf1de3faf3a5f4ebaa3898ee357714ce86b034a0338ba2',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-ROOT-STRATEGY-CAP',
    rationale: '根验收内部换策次数达限而失败，不是 owner 成本上限。',
    wake: {
      kind: 'none',
      detail: '本分支确定终态，非自动等待。',
    },
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:3007-3028',
      'src/control/managed/workflow-root-verification.ts:3009',
      'src/control/managed/workflow-root-verification.ts:3011',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:e1795f6978b97ae6e7c8cfa041b4123583093fc5d4fe3a5fc7966e9c18338863',
      'branch-v1:dd19c793c3d3357b8728659c4dad01534243a3dca3bde6adadb41a9fee73b278',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-ROOT-STRATEGY-CAP',
    rationale: '返回已结算的根策略失败。',
    wake: {
      kind: 'not_applicable',
      detail: '不计独立 gate。',
    },
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:3025-3059',
      'src/control/managed/workflow-root-verification.ts:3057',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:9cace042cd6bf9fcb8cc3812e71437e2a8e7b940b8de6e63efa8034dc9f609bf'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-HOTSPOT',
    rationale: 'READY 未尝试、活跃 holder 且范围冲突才暂停新任务；快照 fence 与可调等待窗不同。',
    wake: {
      kind: 'linked',
      detail: 'holder 释放/范围变化及匹配代次重观察。',
    },
    source_refs: [
      'src/control/managed/adaptive-rescue-store.ts:1213-1295',
      'src/control/managed/tianwen-autonomy-advancement.test.ts:1012-1093',
      'src/control/managed/adaptive-rescue-store.ts:1281',
      'src/control/managed/adaptive-rescue-store.ts:1283',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:aac875e588bd693811dc888eef1e18e550de1506ec5ccda2f4f63be21fcde280',
      'branch-v1:dd2d55c38a03d64519f2004c40902b0b1eaa3cbe595cab98b8068654720efaab',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-WAIT-HOTSPOT',
    rationale: '返回已落库热点等待，不新增并发限制。',
    wake: {
      kind: 'not_applicable',
      detail: '原等待路径消费 holder 事实。',
    },
    source_refs: [
      'src/control/managed/adaptive-rescue-store.ts:1298-1304',
      'src/control/managed/adaptive-rescue-store.ts:1301',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:0ddcee3c9cad810838d24dfc517caa392a669d4028af641a4a60b16b8caf24bb'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'SR-015',
    rationale: '相同 incident fingerprint 暂缓并记录探测/期限；新故障纪元不能共享结果。',
    wake: {
      kind: 'linked',
      detail: '对应修复状态、能力探测或期限重查。',
    },
    source_refs: [
      'src/control/managed/systemic-healing-store.ts:565-638',
      'src/control/managed/systemic-healing-store.ts:590',
      'src/control/managed/systemic-healing-store.ts:628',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:98ed87d1bf4a1f25752e1d22efa122b7964c7ce23e8fecba8676d0759371f29d',
      'branch-v1:474ffd7c5a7c0fc755cb6bfa3befdcae727d7271d78f306ba2561380fcb844b7',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-015',
    rationale: '系统事故终态之后传播到仍在等待的高自治任务，不保证修复后自启。',
    wake: {
      kind: 'not_applicable',
      detail: 'operator_fix_and_reprobe 是线索，不是唤醒。',
    },
    source_refs: [
      'src/control/managed/systemic-healing-store.ts:2609-2633',
      'src/control/managed/systemic-healing-store.ts:2611',
      'src/control/managed/systemic-healing-store.ts:2623',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:fcfb4629330bfbf31aa78e8854936d563ea66d30ec524a51a3810dda0a1e41a9',
      'branch-v1:f4469182755ab2c205bfc2c3ab0c476e21752403b4187e23e9f9e9cedab0d245',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '明确 owner 预算耗尽不同于内部切片、模型配额；不扩大授权。',
    wake: {
      kind: 'linked',
      detail: 'owner 同意的预算/授权变化后重做 admission。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:539-570',
      'src/control/managed/tianwen-supervisor.ts:551',
      'src/control/managed/tianwen-supervisor.ts:558',
      'src/control/managed/tianwen-supervisor.ts:562',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:755fe435a4e00856fa4b7b6755ea54e510efa9beacc72148bfc3239c2b277746',
      'branch-v1:1f3b5be5db8bdc98157e4bb433c5e5ebc56425be63448de96321c20c4f0e86a8',
      'branch-v1:651bdf8e77d4ae3fea2ae5b096303c3bda66351fcf2a5e5cb5605ca992ab22c0',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '预算事件和返回回执，不创造额外停止。',
    wake: {
      kind: 'not_applicable',
      detail: '原预算保护不变。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:539-592',
      'src/control/managed/tianwen-supervisor.ts:592',
      'src/control/managed/tianwen-supervisor.ts:942',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5ca994980919cda3461e57ea31035ce4ff1c03f59a8655ec6bad25826bdeb1c9',
      'branch-v1:7813a0a72b4e4db7b9d51128ada07ab2fe053f1245bc63d0fb950c15356f927b',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 593,
    rule_id: 'SR-009',
    rationale: '可重试 failover 持久化 nextRetryAt，区别临时复试和耗尽隔离。',
    wake: {
      kind: 'linked',
      detail: 'nextRetryAt 与当前授权重新评估。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:1137-1177',
      'src/control/managed/tianwen-supervisor.ts:1142',
      'src/control/managed/tianwen-supervisor.ts:1161',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:11a30bb239775344e1ae63796df7af8bb5e605ead7baf9140a38c74a7ec65691',
      'branch-v1:32a24eda4b5e149753f7edbae85a25198a12b3c68c91268c098529d5827084a3',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 593,
    rule_id: 'SR-015',
    rationale: '永久/耗尽的当前路由会隔离故障，仍须保持授权及独立重验。',
    wake: {
      kind: 'linked',
      detail: '仅在不同能力/策略 epoch 可重评，不能沿用相同失败。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:1144-1153',
      'src/control/managed/tianwen-supervisor.ts:1196-1209',
      'src/control/managed/tianwen-supervisor.ts:1202',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:b9345cdb632e81cf842cd8073ff8c8d013a2ef83f034f47a74105aff310703a8'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-009',
    rationale: '内部 failover 结果，不能凭 WAITING_HUMAN 字面认定有通知。',
    wake: {
      kind: 'not_applicable',
      detail: '真正通知与唤醒由上游决定和持久化状态匹配。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:1128-1220',
      'src/control/managed/ticket-tianwen.ts:587-629',
      'src/control/managed/tianwen-supervisor.ts:1245',
      'src/control/managed/tianwen-supervisor.ts:1257',
      'src/control/managed/tianwen-supervisor.ts:1356',
      'src/control/managed/ticket-tianwen.ts:627',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:cfdd3b3eff4b8ae389ace3818ecb9162e2b4d8b45bf312c0a8cfcd6dad87651a',
      'branch-v1:b852381cabe442bc38fb2609e87533c31d2261e4f1a4d5f0c142706f42f978bc',
      'branch-v1:b20542a8e1db86987419a5f5f7e175ce7dbf5c23adf3919a1772df7bfeac37b4',
      'branch-v1:5ffa0817d59e1e8d63a83fa7827d72a8f4f82b4fe3756c1b71e0908db2ab0455',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-OUTREACH',
    rationale: '返回升级、内部隔离或已解决处置；状态字面不是通知事实。',
    wake: {
      kind: 'not_applicable',
      detail: '查原 helper 请求、授权与通知去重。',
    },
    source_refs: [
      'src/control/managed/ticket-tianwen.ts:288-331',
      'src/control/managed/ticket-tianwen.ts:829-860',
      'src/control/managed/ticket-tianwen.ts:994-1021',
      'src/control/managed/ticket-tianwen.ts:329',
      'src/control/managed/ticket-tianwen.ts:857',
      'src/control/managed/ticket-tianwen.ts:1018',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:87484f28187e7e05a88fc9297449e5def242036ef37ccdfeb157a9ece5e22396',
      'branch-v1:42a003838e674b3ef9e25af658bfa7e468a979fdea9526b06c196c3439222535',
      'branch-v1:c75323a7ba35b3f124a80b5db5f887190de2c1a2e4712c2cb7d1847263db5b31',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'SR-008',
    rationale: '高自治失租/READY 的内部切片耗尽可暂停再评，不表示明确 owner 授权已耗尽。',
    wake: {
      kind: 'linked',
      detail: '现有 cooldown 重评只在预算与 lease 仍有效时进行。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:348-413',
      'src/control/managed/supervisor-deterministic.ts:578-633',
      'src/control/managed/supervisor-deterministic.ts:378',
      'src/control/managed/supervisor-deterministic.ts:394',
      'src/control/managed/supervisor-deterministic.ts:591',
      'src/control/managed/supervisor-deterministic.ts:595',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:1df998385625246894d3eb0c858d69cb7c4f1162ab4947427f9a4366a72eda7a',
      'branch-v1:d54ec052de7c3a74e5c0e00e10c9bfd5b34bce877ee8a7c44b4a72a3954f5fca',
      'branch-v1:a058ba60ed43df1ac6ab63b71539cb2a1399698c58cf9e0dd2148879e480ca66',
      'branch-v1:61cf185b95245c2475bce08d6bfd665b3e0439a92d5fd1d15cb8a792f4b6e6de',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-008',
    rationale: '失租/切片/失败处置后转发结果，不是独立规则。',
    wake: {
      kind: 'not_applicable',
      detail: '由各原处置条件负责。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:331-474',
      'src/control/managed/supervisor-deterministic.ts:636-650',
      'src/control/managed/supervisor-deterministic.ts:342',
      'src/control/managed/supervisor-deterministic.ts:461',
      'src/control/managed/supervisor-deterministic.ts:470',
      'src/control/managed/supervisor-deterministic.ts:640',
      'src/control/managed/supervisor-deterministic.ts:649',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:05ae33efddf45b89e97c0b38e7f828dafafa7afff6854f0f1581a0462bafa261',
      'branch-v1:7c73b8e4b83844103437f775c305b306f8284a21b473a526208c599e2e3fd02e',
      'branch-v1:9919ada046df5e6da15b7bc75090c11683a419e30bf163a4f9c2d6acd7a4d430',
      'branch-v1:1aa6ba5ab445473015823685116891ed4ec4f03c302cb8440d8361f25bce887e',
      'branch-v1:13550510b9a6f788cc0ad1427a5e288bda7437809fae270de7da77d1f474e0aa',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    rationale: '失效决定或监督 lease 要释放，不能按旧请求/过期答复接着写。',
    wake: {
      kind: 'linked',
      detail: '新决定 revision 与当前 lease 可被协调器消费。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:948-1016',
      'src/control/managed/supervisor-deterministic.ts:987',
      'src/control/managed/supervisor-deterministic.ts:999',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:b4e23ef782438f11838a1e39ecdd2cf86ac311d399aef31c11a779982d0beda7',
      'branch-v1:b48830be5618ae390f338d31b45c2b4e5210b099034e1c02cfe77dd3d20032cb',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    rationale: '释放失效或孤儿决定的返回收据，不是新增对人打断。',
    wake: {
      kind: 'not_applicable',
      detail: '当前恢复条件需单独追踪。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1017-1031',
      'src/control/managed/supervisor-deterministic.ts:1227-1237',
      'src/control/managed/supervisor-deterministic.ts:1027',
      'src/control/managed/supervisor-deterministic.ts:1234',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:14fea53a63c369b1c4c9484dfe603cfd34cd4108e4f1efe3d87d3914e74c3908',
      'branch-v1:edc04ebb21e10849bff5ad5f056ae8ab9efde8fec3e083df353b8b9b23b211e5',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '拒绝继续采用已解决但原委托已撤销/过期的答复。',
    wake: {
      kind: 'linked',
      detail: '当前授权重验，不能旧批准复用。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1098-1127',
      'src/control/managed/supervisor-deterministic.ts:1107',
      'src/control/managed/supervisor-deterministic.ts:1110',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:895175ec309938b6d8d04328e7843d682e64ae8651a5593e8b2101c1b99ac6c9',
      'branch-v1:b54adfdb4c4ef145b5d2ec46306e3c043ff1e240beeac37f6372ee4cd18157f8',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-INGRESS-01',
    rationale: '原生前置计数阻挡接单；策略是否启用和依赖事实必须区分，不能把 B 提前接单当改进。',
    wake: {
      kind: 'linked',
      detail: '前置数归零再扫；已通过本地 poller 夹具，真实读取和重启去重仍待测。',
    },
    source_refs: [
      'src/ingress/poller.ts:433-451',
      'src/ingress/poller.ts:669-681',
      'src/ingress/poller.ts:739-752',
      'src/ingress/poller.ts:442',
      'src/ingress/poller.ts:674',
      'src/ingress/poller.ts:744',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:1974d6f23a7a88dcd8bbcca4243ff0436026ed82f2b43c42f888e69be22f0ae1',
      'branch-v1:b2490e5d5a7006e7fd8e63e64b912611af691d68b51d3bfadbb2db97d2ef582c',
      'branch-v1:b065f1b6995583b158f725e2f03422a7b7472533ba1a192676e5dce93262d7ef',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-01',
    rationale: '选窗只看已到期动作并保留每轮上限；调度为软等待，不产生授权，也不证明远端结算。',
    wake: {
      kind: 'linked',
      detail:
        '仍未知的已观测动作持久记录 next_attempt_at；到期后的 outbox 对账再选窗，未观测项不变。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:1132-1165',
      'src/control/managed/action-gateway.ts:1543-1565',
      'src/control/service/components.ts:407-415',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:ca4c4b897a501e862c8d27fcd6869c48f612c659e72ffe7c013a0bb07e721d69'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-SCHEMA-SHAPE',
    rationale:
      '定位 0050/0051 当前具名 CHECK：正整数、合法 route size。不要将旧固定上限或旧规模值域当硬原则。',
    wake: {
      kind: 'not_applicable',
      detail: '用合法的新输入，现行 PostgreSQL introspection 仍待验。',
    },
    source_refs: [
      'migrations/1000000000050_widen-slice-attempt-checks.sql:4-10',
      'migrations/1000000000051_widen-workflow-node-ticket-size.sql:3-7',
      'migrations/1000000000050_widen-slice-attempt-checks.sql:6',
      'migrations/1000000000050_widen-slice-attempt-checks.sql:10',
      'migrations/1000000000051_widen-workflow-node-ticket-size.sql:6',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5f56ed6f181e5d5672cf84699736c05eabec388839aac061ccd092eeeaabd14b',
      'branch-v1:8a3b51ff970b1b2e881162780f27e197dc7116e24c6fb793fbf56b686cf8cc29',
      'branch-v1:0535f1f0e749a0a0b312af2080f489baf7ed9db345f258ec230aaedede3df93c',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale: '真实 required-check 失败判定不能被当作通过；延长等待和返工是独立策略。',
    wake: {
      kind: 'linked',
      detail: '正确的后续 HEAD/check 快照经门禁复验；纯 evaluator 已测，落库链待 PG。',
    },
    source_refs: [
      'src/control/managed/check-gateway.ts:81-128',
      'src/control/managed/check-gateway.ts:109',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:4d658f28a931dce285d63d5fb47bd8e56c2cd001cb457bf701e3a728e7417a7b'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale:
      'expireExecutingActions 的全批次计数映射成所选候选 PAUSED 的返回值，不是该 task 的落库证明。相邻分支在未命中时也能回传别的 outbox 结果。',
    wake: {
      kind: 'not_applicable',
      detail: '只有同 task、同 outbox 的真实读对账结算才是唤醒。需用 20+1 验证结果身份错位。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:79-117',
      'src/control/managed/action-store.ts:760-796',
      'src/control/managed/supervisor-deterministic.ts:114',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:79c417707314a13cee285b2001a1cf406bb02d2be3f625a0c44533dbb4acfa30'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-ORPHANED-GATEWAY',
    rationale:
      '缺少在途或足够结算事实后的同一次 PAUSED 断言和写入，不是两条停止规则。成功回执补齐 PR_OPENED 不等于新检查可以运行。',
    fixture: orphanGatewayReceiptFixture,
    producer_ids: ['GATEWAY-ORPHAN-NO-INFLIGHT'],
    wake: {
      kind: 'not_applicable',
      detail: '只登记实际结果；后续安全唤醒与其他生产者保留手工缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:164-274',
      'src/control/managed/workflow-store.ts:353-375',
      'src/control/managed/workflow-archive.ts:693-715',
      'src/control/managed/supervisor-deterministic.ts:256',
      'src/control/managed/supervisor-deterministic.ts:259',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:b399d0114c5759faad4c07b99c67f35ec60c7fcddf724a775e7d3521d5cc1911',
      'branch-v1:988ab55d4465bafe3d8a567291397e5c190013c826dc00ddec0f57fd8a588e81',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-LIVENESS-FENCE',
    rationale: '停止并更新代次是同一实际执行结果；无进展阈值可复核，旧租约写入栅栏不可绕过。',
    fixture: heartbeatFenceFixture,
    producer_ids: [
      'SUPERVISOR-MEANINGFUL-PROGRESS-WINDOW',
      'TICKET-WRITE-CURRENT-LEASE-AND-GENERATION',
    ],
    wake: {
      kind: 'not_applicable',
      detail: '只记录停止结果；真实恢复或同输入改变策略的后续证据仍保留缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:287-343',
      'src/control/managed/tianwen-autonomy-advancement.test.ts:1280-1310',
      'src/control/managed/supervisor-deterministic.ts:304',
      'src/control/managed/supervisor-deterministic.ts:314',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:1b55ab5fadf35c7b96b688eea7de144e8fcdba2e09421a432eab9008d7638149',
      'branch-v1:fc27f4584f788b3b7a5aba3c35999c31dc80a281469172039ad050add8a61c38',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-LIVENESS-FENCE',
    rationale: '仅把该 RUNNING stage 标成已失效尝试，暂停和释放租约来自上游 stall fence。',
    wake: {
      kind: 'not_applicable',
      detail: '不代表原单终止或持有者自动重领。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:297-319',
      'src/control/managed/supervisor-deterministic.ts:308',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:4159c204eb22d5b2a0e5163b3fc6813e4578f9e0b4820c6cb169830182dc0333'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-008',
    rationale:
      'READY 及已失租 RUNNING 共用终态文案；前者无旧预留，后者必须结算旧租约。保守局部计数和真的显式总预算是不同生产者。',
    fixture: supervisorBudgetBoundaryFixture,
    producer_ids: ['SUPERVISOR-SLICE-POSTURE', 'SUPERVISOR-CURRENT-EXPLICIT-ATTEMPT-CAP'],
    wake: {
      kind: 'not_applicable',
      detail: '只记录停止结果；真实恢复或同输入改变策略的后续证据仍保留缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:348-452',
      'src/control/managed/supervisor-deterministic.ts:578-633',
      'src/control/managed/supervisor-deterministic.ts:416',
      'src/control/managed/supervisor-deterministic.ts:434',
      'src/control/managed/supervisor-deterministic.ts:613',
      'src/control/managed/supervisor-deterministic.ts:617',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5058abdd9953df8a63976376cb354983965810f3828e85df440354fa1cbe3a99',
      'branch-v1:f938ec0d484bc827cabad049120e5cc5a3770263bb9ae1bae5abadf4dc325715',
      'branch-v1:0489ade4b5e28dbbef7810d9263cdb690a69a64cbfb689217fc214b367477f0d',
      'branch-v1:f4faccc09af9c68f38892ecbb0e04837ae473a7a726f2274a69ed2600eb0168b',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    rationale:
      '旧租约已到期，关闭运行中的 stage 并随后结算对应预算；第一个走耗尽终态，第二个仍要按 worktree 分流。',
    wake: {
      kind: 'not_applicable',
      detail: '不是两个新的停止规则或对人询问。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:416-434',
      'src/control/managed/supervisor-deterministic.ts:475-513',
      'src/control/managed/supervisor-deterministic.ts:420',
      'src/control/managed/supervisor-deterministic.ts:493',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:57bde854999cb97598632bc96f6f34108404031f770e22b0a914c807dc3d5858',
      'branch-v1:1935ad9a896a5f7077a2aca712329a1747b640c408446f6ca83b45f54e85b0cc',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    rationale:
      '显式校验 RUNNING→PAUSED 与 PAUSED→READY 的合法状态转移；干净/可恢复 worktree 分支只落 READY。',
    wake: {
      kind: 'linked',
      detail:
        '当前 worktree 与授权充足则写 READY，经 syncWorkflowOnTaskResume 调度；绝不能用旧 lease 写。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:505-531',
      'src/control/managed/supervisor-deterministic.ts:512',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:cb19fdc8f47784ac746cfa76584ff7eec21d23f1996efce2a35294375af41482'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    rationale: '已失租且工作区不可安全续进时的暂停写；保留 WIP，旧代次回调仍须被拒绝。',
    fixture: expiredWorktreeFixture,
    wake: {
      kind: 'not_applicable',
      detail: '只登记实际停止结果，不将相邻硬权限/租约或恢复策略算成它的能力。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:510-549',
      'src/control/managed/supervisor-deterministic.ts:535',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:5549ace5f548777a2544940a2f7d12f82c7cbeaa43cf98742c96ff941d838857'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-MISSING-CHECK-TARGET',
    rationale:
      '过宽限且无关联目标导致的一次 PAUSED 转移与落库，不是两条规则；已存在 PENDING 目标也不等于检查通过。',
    producer_ids: ['CHECK-MISSING-LINK-GRACE'],
    fixture: missingCheckLinkFixture,
    wake: {
      kind: 'not_applicable',
      detail: '转移和落库只是同一结果。未知恢复路径保留为独立缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:654-692',
      'src/control/managed/liveness-policy.ts:839-863',
      'src/control/managed/supervisor-deterministic.ts:674',
      'src/control/managed/supervisor-deterministic.ts:678',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:45f141a852baf6cc83525b1d230e5e90c381fed62e187d562b8b61942d495185',
      'branch-v1:5ac59baa4ff5c683c8defd4e6d426cce51b439b5fae9baf3c155778d817767c4',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-MISSING-CHECK-TARGET',
    rationale: '返回缺失 target 已落 PAUSED 的处置收据。',
    wake: {
      kind: 'not_applicable',
      detail: '没有自动重查、上线成功或 owner 决定的证据。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:684-702',
      'src/control/managed/supervisor-deterministic.ts:700',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:10c39a727816816077ef1c9785f40aa0f73528f6b140e285c6a430fca9edd86d'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      '到期共用 CHECK_TIMEOUT 写入，真实变更 target，但不生出第二条超时准入规则。CHECKING 与 PR_OPENED 的结算不同。',
    wake: {
      kind: 'not_applicable',
      detail: '共享状态/持久结果不新增独立触发条件；可运行基线不证明后续恢复已解决。',
    },
    producer_ids: ['CHECK-SUPERVISOR-TIMEOUT-WINDOW'],
    fixture: checkTimeoutFixture,
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:753-845',
      'src/control/managed/supervisor-deterministic.ts:1240-1263',
      'src/control/managed/supervisor-deterministic.ts:793',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:e525f2000dbf5f1c761e0dc7d50b268109c3cc4f25283f4c8b756cbf5ffa465c'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-PR-OPENED-CHECK-TIMEOUT',
    rationale:
      '首次检查尚未开始的 PR_OPENED 分支校验并持久化 PAUSED；原 CHECKING 的恢复入口不消费此状态。',
    wake: {
      kind: 'not_applicable',
      detail: '共享状态/持久结果不新增独立触发条件；可运行基线不证明后续恢复已解决。',
    },
    producer_ids: ['CHECK-SUPERVISOR-TIMEOUT-WINDOW'],
    fixture: checkTimeoutFixture,
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:802-845',
      'src/control/managed/supervisor-deterministic.ts:827',
      'src/control/managed/supervisor-deterministic.ts:830',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:8a1da23f60c2572397fa62af89ad49dc9c9560163f3cb61177c895b2ca7a6912',
      'branch-v1:47cff5a2ea1a44442609d9ff341b60d1771c02daab0da1e55479022f0112cba5',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-PR-OPENED-CHECK-TIMEOUT',
    rationale: '持久化 stale_check_target PAUSED 审计事件，不新增一次暂停。',
    wake: {
      kind: 'not_applicable',
      detail: '事件仅提供回溯，不是活跃检查。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:827-846',
      'src/control/managed/supervisor-deterministic.ts:843',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:fa811290fef93ceef707bdc222a1b4f7e514bf8d3dd96b33ceac2748bc797fb9'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-PR-READY-STALLED',
    rationale:
      '滞留候选真正复评返回错误才转移并写入暂停；入队、占槽跳过与权限红线独立，不能以状态重复计算。',
    fixture: stalledPrReadyFixture,
    wake: {
      kind: 'not_applicable',
      detail: '当前记录仅保存停止的结果；后续重新进入门禁保留独立缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:859-911',
      'src/control/managed/supervisor-deterministic.ts:892',
      'src/control/managed/supervisor-deterministic.ts:896',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:a9fc889140d81be3138f50cd644d20f66dfc00fc76e5251866e881bed7c6c7e9',
      'branch-v1:b12a4152ecea4864f5d86e0b650bcf0bd76411c29f4ecfd3a787608785374d9e',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-PR-READY-STALLED',
    rationale: '合并复核失败已持久化暂停后的返回收据，不新增一个 gate。',
    wake: {
      kind: 'not_applicable',
      detail: '当前 HEAD/授权/成功写证据仍独立需要。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:892-919',
      'src/control/managed/supervisor-deterministic.ts:918',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:cf980d26be048c29df690a953c2eec4349f1da8d4c8f3a0966a9b591b71632b5'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-ORPHAN-DECISION',
    rationale:
      '没有当前待答请求且没有诊断入口才发生的一次 PAUSED 转移与落库。有效请求保留，明确拒绝有独立终止入口。',
    producer_ids: ['DECISION-ORPHAN-NO-RUNNER'],
    fixture: orphanDecisionFixture,
    wake: {
      kind: 'not_applicable',
      detail: '转移和落库只是同一结果。未知恢复路径保留为独立缺口。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1186-1227',
      'src/control/managed/supervisor-deterministic.ts:1207',
      'src/control/managed/supervisor-deterministic.ts:1211',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ea52d962427ccd0b22b50aaa9f19b216f0c3ddd55678acc46d0e8a594c5c3f8d',
      'branch-v1:1116f448415db42d01cf34db73149d0a5ce3d2e68220907b2ff07958c851a9b1',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    rationale:
      '已登记无可行路径及冷却次数到期共用终结写入，但原因可配对独立地改变，不能把任何一次定时收口当成外部事实。',
    fixture: nonBusinessExitFixture,
    producer_ids: ['NONBUSINESS-RECORDED-NO-PATH', 'NONBUSINESS-DUE-RETRY-CAP'],
    wake: {
      kind: 'not_applicable',
      detail: '运行结果不是新许可、真实观测或重启成功。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1329-1371',
      'src/control/managed/supervisor-deterministic.ts:1354',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:829be1927d07341c47e0a076fbe3b5ae8a04e7b77f2bed8553d69f1d952d8678'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    rationale: '非业务终结后的 FAILED 回执，文案里的预算/计入分母不是此分支的独立证据。',
    wake: {
      kind: 'not_applicable',
      detail: '与已写终态和原单分母关联，不作为预算门。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1336-1379',
      'src/control/managed/supervisor-deterministic.ts:1377',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:073b5d7bda70847ab4ea4cbfac1c194bcfda6ac2b5e5f162a8387a5891b81e1d'],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'BASE-CHECK-REOBSERVE-CAP',
    rationale:
      '定时 check 恢复时先锁当前目标并重验原授权。合法目标处于 FAILED 且已有一次重观察 deadline 则终结。',
    wake: {
      kind: 'none',
      detail:
        '这一分支清掉 retry；一次额度是内部观测策略，不是外部必需 check 保护，也不是 owner 预算。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1383-1499',
      'src/control/managed/supervisor-deterministic.ts:1478',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:e8f85d14981f34d2e4de4035c9f38c923b51f94b18e290ce42e3bfa6547ce28f'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-HEAD-DRIFT-COOLDOWN',
    rationale: '到期计数达到冷却上限时核验 FAILED 转移，不是独立权限门，也未读取最新 PR/HEAD。',
    wake: {
      kind: 'not_applicable',
      detail: '终态没有同任务自动唤醒；到期应真实重观测仍属未结问题。',
    },
    fixture: headDriftFixture,
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1549-1580',
      'src/control/managed/supervisor-deterministic.ts:1565',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:6567fc1a3b3978a5b9830f25fe4464f2f47ecab40d34594114f25197312667ed'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-HEAD-DRIFT-COOLDOWN',
    rationale: '返回已执行终结或更新定时器的回执。即使下一次被扫，也还没有远端头部证据。',
    wake: {
      kind: 'not_applicable',
      detail: '不把回执或计时器误认为分支已重观测；缺少真实读取的独立问题仍待完成。',
    },
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1582-1617',
      'src/control/managed/supervisor-deterministic.ts:1606',
      'src/control/managed/supervisor-deterministic.ts:1615',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:293c11473fcbfb1c4bb3ea1266c8f9909a24c9f22d1853a219a9422278648d29',
      'branch-v1:037eaed3ec1982cb5da950882dcdf9e5f2f76d7e7f5960733593a08fbf62af9a',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale:
      '当前 head 重读后同一真实失败的暂停落库，不是许可、合并证据或另一次执行。覆盖了 push 调用方和人工暂停；合并与重新准入仍待验证。',
    fixture: gatewaySameHeadFixture,
    producer_ids: ['GATEWAY-FAILED-SAME-HEAD-FALLBACK'],
    wake: {
      kind: 'not_applicable',
      detail: '只登记实际结果；后续安全唤醒与其他生产者保留手工缺口。',
    },
    source_refs: [
      'src/control/managed/action-gateway.ts:122-139',
      'src/control/managed/action-gateway.ts:941-960',
      'src/control/managed/action-gateway.ts:1316-1329',
      'src/control/managed/action-gateway.ts:136',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:4d5f5d9a30f0bf6701c11ef0a88b23f3ac06cddcf3f77e3fd1b6e38f68580a3f'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale:
      '任一已知负责执行路径传入后，共用断言和 SQL 只更新当前 gateway/merge 状态。输入既有技术、权限及未知外部结果，不是同一个停止生产者。',
    producer_ids: GATEWAY_COMMON_PAUSE_PRODUCER_IDS,
    fixture: gatewayPauseCauseFixture,
    wake: {
      kind: 'not_applicable',
      detail: '共用写回不安排重试；未知外部事实独立对账，硬权限和已拒绝不能仅凭状态放行。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:736-758',
      'src/control/managed/action-store.ts:749',
      'src/control/managed/action-store.ts:755',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5da9423c2c5a7f00fe60a3e7aed37d39cc5a08b4548107540ffe24585e18c4fb',
      'branch-v1:f457190dc2bbcecb985cf556fc9414fe52da59f7a5a1167d6b13c645f61644a1',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale: 'EXECUTING 失租保留未知事实，失效许可不回到 PENDING；防止在途远端结果重写。',
    wake: {
      kind: 'linked',
      detail: '由跨轮只读 UNCERTAIN 对账，不因查不到立即重试；先证实远端事实与现行许可。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:760-785',
      'src/control/managed/action-gateway.ts:1514-1527',
      'src/control/service/components.ts:379-413',
      'src/control/managed/action-store.ts:775',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:6fa149b5f81e8c7eaf9865443bffcfc51c727a88a16530a36189c9d6888d9967'],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale: '记录未知动作之外还有暂停原单的策略选择；外部许可/栅栏不属于这条软策略。',
    wake: {
      kind: 'linked',
      detail: '仍由只读 outbox 事实结算，独立任务不共享同一停机。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:787-791',
      'src/control/managed/action-gateway.ts:1514-1527',
      'src/control/managed/action-store.ts:787',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:420d5c5c5d761309083d5f42fd33e0859e7ff42dfd99f78c4d707a38205ad3cf'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale: '上游拒绝后结算旧 LEASED 意图为 BLOCKED 并释放合并 slot，不制造新授权判断。',
    wake: {
      kind: 'not_applicable',
      detail: '新有效意图/明确重试另核，不凭 BLOCKED 字段恢复。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:943-974',
      'src/control/managed/action-store.ts:950',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:ef269b67f8e870f51fc4cfeabfd965003352b6a802459fd59481019ca17dad15'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-OUTBOX-02',
    rationale:
      '前置阻止无许可和后置事实已拒/未知出自不同控制分支，随后共用任务暂停。保留当前有效租约与执行围栏，不用 PAUSED 判远端已经执行。',
    producer_ids: GATEWAY_COMMON_PAUSE_PRODUCER_IDS,
    fixture: gatewayPauseCauseFixture,
    wake: {
      kind: 'not_applicable',
      detail: '真实先前效果与结算、技术改进、有效明确授权/新意图区分；UNCERTAIN 不重新盲派。',
    },
    source_refs: [
      'src/control/managed/action-store.ts:943-974',
      'src/control/managed/action-store.ts:1079-1122',
      'src/control/managed/action-store.ts:969',
      'src/control/managed/action-store.ts:1116',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ae9a2074b67b0fa6a75a4d96178b27d4f020702b1a5e4ec3e5c149047047f00f',
      'branch-v1:9cc5597ca63402415d7d361f9093c0b844f9af5e4034eb638ae8d392d324a2f6',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 590,
    rule_id: 'SR-007',
    rationale:
      '相同历史基线与真实新基线的结果已分离。重复同一 SHA 的暂停不证明新的基线自动唤醒，也不授予合并。',
    fixture: mergeBaseHistoryFixture,
    wake: {
      kind: 'not_applicable',
      detail: '当前记录仅保存停止的结果；后续重新进入门禁保留独立缺口。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:360-413',
      'src/control/managed/merge-queue-integration.test.ts:1049-1082',
      'src/control/managed/action-merge-store.ts:399',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:8593d96ab02509ddb97b144df98b54db697996ecd2e9945a8e7cfae7c867b1cd'],
  },
  {
    classification: 'result',
    owner_ticket: 590,
    rule_id: 'SR-007',
    rationale:
      '保守机械同步计数耗尽的暂停，不等于同基线重复或显式所有者总预算；同计数且有活动授权的高自治仍须重验。',
    fixture: mergeBaseHistoryFixture,
    wake: {
      kind: 'not_applicable',
      detail: '当前记录仅保存停止的结果；后续重新进入门禁保留独立缺口。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:453-477',
      'src/control/managed/action-merge-store.ts:460',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:c25ac549d6cf417012862d3da784f89ca9fd9e0df9b9f4c0eca40231b04aab12'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '高自治根 budget/明确授权限制已拒绝当次继续；真假授权和技术失败应区分。',
    wake: {
      kind: 'linked',
      detail: '预算提高/移除有专门扫描；撤销不能沿用该唤醒承诺，须新现行许可及有效意图。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:416-435',
      'src/control/managed/rework-progress.ts:455-472',
      'src/control/managed/ticket-store.ts:171-242',
      'src/control/managed/action-merge-store.ts:425',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:3bb6061b1997098b59a3f9a3629bfbc547e47b3238633d32c9a661f69a253856'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '预算/授权不允许继续后的已暂停回执，不是第二个门。',
    wake: {
      kind: 'not_applicable',
      detail: '具体恢复条件沿用预算或授权各自验证。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:425-439',
      'src/control/managed/action-merge-store.ts:438',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:da7ee532cd7e1f0c3eafecf95db7dcb81deab0e77242cab9a656a224b489744f'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      '失败快照与受 fence 的真实持久化结算，不是展示；红灯本身不能当成通过，观测/重试时钟另行分类。',
    wake: {
      kind: 'linked',
      detail: 'PR_CHECKS_FAILED 进入现有 checks 恢复，当前代次、HEAD、授权仍需核验证据。',
    },
    source_refs: [
      'src/control/managed/check-gateway.ts:437-480',
      'src/control/managed/check-store.ts:550-595',
      'src/control/managed/ticket-runtime.ts:168-186',
      'src/control/managed/supervisor-deterministic.ts:1240-1263',
      'src/control/managed/check-gateway.ts:455',
      'src/control/managed/check-store.ts:554',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:f4f796a68a6866b6f0df0b2a69655b64bd4388daa71953869473e23e2eaa78a7',
      'branch-v1:fa7008b6882596eb84672c1436c7e72b49284ea11eb9aa82677ed526d5f172d7',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      '技术漂移写暂停与 retry_condition，是有期限的恢复策略，不代表撤权或需要真实所有者决定。',
    wake: {
      kind: 'linked',
      detail:
        '到期实际由 supervisor 消费；只延长或终结而不读取当前绑定 PR，完成条件见 head-drift-cooldown-no-reobserve。',
    },
    fixture: headDriftFixture,
    source_refs: [
      'src/control/managed/head-drift.ts:649-719',
      'src/control/managed/supervisor-deterministic.ts:1549-1617',
      'src/control/managed/head-drift.ts:662',
      'src/control/managed/head-drift.ts:695',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:199b517a5abeff9940dc7a46574e99c0a543f53c8303dd5424e9fde22d7a0a55',
      'branch-v1:9265b3c84897ff752a80b345f6f425a7585f0d983918a5e8966b8667194dafc7',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-010',
    rationale:
      '同一等待请求接纳真实撤权、脏现场及保守轮次结果，当前授权和合法新 HEAD 是独立控制。高自治真实所有者根额度当前映射成技术 HEAD_DRIFT_LIMIT 的 PAUSED，不是这张等待卡或已唤醒。',
    producer_ids: DRIFT_REQUEST_PRODUCER_IDS,
    fixture: driftCauseFixture,
    wake: {
      kind: 'linked',
      detail:
        '保留当前合法决定、授权与新证据。现有技术等待需对照工作树修复和真实首次重读，不能简单统计为需要人。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:737-852',
      'src/control/managed/head-drift.ts:807',
      'src/control/managed/head-drift.ts:820',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:3d8078721751116c63237d62b797e1aee69df8e750c0693c4cdf1c1fe69cdb9a',
      'branch-v1:cbc105c4144324732999f7edc203efe669a139a656d311488585d44eb54f35f0',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 590,
    rule_id: 'BASE-MERGE-GOVERNANCE-RECEIPT',
    rationale:
      '同一个降级写入的状态校验和 SQL 持久化：真实绑 DecisionRequest，但不是两条生产者规则，也不证明已触达所有者。',
    wake: {
      kind: 'not_applicable',
      detail: '各独立条件由 producer_ids 定位；现行范围、独立重验或合法新候选不能从此回执推断。',
    },
    source_refs: [
      'src/control/managed/merge-controller.ts:404-520',
      'src/control/managed/merge-controller.ts:504',
      'src/control/managed/merge-controller.ts:511',
    ],
    confidence: 'static_traced',
    producer_ids: GOVERNANCE_PRODUCER_IDS,
    branch_ids: [
      'branch-v1:edfdb79abc939914786356868229385815b9c547f4e55aecbe5d9e1e27f3b311',
      'branch-v1:46a848a10d1aa85691d105382f25637cdba4d14a109cbb5af2c21a4e281f6ef0',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 590,
    rule_id: 'SR-016',
    rationale: '网关降级会 fence 旧 outbox/permit、释放 slot；不能拿旧许可写当前合并。',
    wake: {
      kind: 'linked',
      detail: '用现行 entitlement、新当前 HEAD 和独立证据重入，非 blanket owner approval。',
    },
    source_refs: [
      'src/control/managed/merge-controller.ts:547-603',
      'src/control/managed/merge-gateway.test.ts:896-925',
      'src/control/managed/merge-controller.ts:577',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:3b4988c9884e0555b25e4fc9791e1134caa88ee017a800e0c6a81a10e56fe635'],
  },
  {
    classification: 'soft',
    owner_ticket: 590,
    rule_id: 'BASE-MERGE-01',
    rationale:
      '按 (repo_id, base_branch) 分区先排 branch_busy 升序与组内 ROW_NUMBER() 防饥饿选窗（20 忙 1 健康仍选中健康仓），并按已同步基线优先限 20；当前 HEAD 与独立门仍后验。',
    fixture: {
      file: 'src/control/managed/merge-queue-ownership.test.ts',
      selector: '#590 候选选窗 20 忙 1 健康防饥饿',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail: 'slot 释放或队列状态变化后下轮重扫；跨 (repo_id, base_branch) 健康候选同轮即可推进。',
    },
    source_refs: [
      'src/control/managed/merge-controller.ts:640-743',
      'src/control/managed/merge-controller.ts:646',
      'src/control/managed/merge-queue-ownership.test.ts:1701-1791',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:e23eb066a1a715932fa700daae818360aed4c7e41c71561ad7e54e0d6c8b97b8'],
  },
  {
    classification: 'hard',
    owner_ticket: 590,
    rule_id: 'SR-016',
    rationale:
      '撤权或人工接管期间若观测到远端异步合入已完成，仅按事实写回 PAUSED 与 LATE_REMOTE_MERGE_AFTER_REVOCATION，不标记 MERGED 也不删分支。',
    fixture: {
      file: 'src/control/managed/action-gateway.test.ts',
      selector:
        '#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail: '需人工确认撤权边界并决定后续收口或重新授权，不会自动标记 MERGED。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:119-170',
      'src/control/managed/action-merge-store.ts:127',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:296465619b8a5f067c36bbe74a8226c6e7a9952e0e05c63ad17142f3aa0ee487'],
  },
  {
    classification: 'soft',
    owner_ticket: 590,
    rule_id: 'BASE-MERGE-01',
    rationale:
      '原生合并队列接受入队仅代表排队而非已合入：outbox 进入 UNCERTAIN，同时释放本地 repo 槽位允许同仓兄弟并发入队并交由对账观察真实合并组结果。',
    fixture: {
      file: 'src/control/managed/merge-queue-ownership.test.ts',
      selector:
        '#590 原生合并队列自适应入队释放本地槽位允许兄弟入队，且能力元数据与 GraphQL 入队分离',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail:
        'reconcileUncertainActions 按 next_attempt_at 重查 PR 与 Merge Queue 状态推进或移出。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:670-725',
      'src/control/managed/action-merge-store.ts:687',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:0f100403cb01781fbaf838793b46c056f46b02b502dc811a32d716af2ed65919'],
  },
  {
    classification: 'result',
    owner_ticket: 590,
    rule_id: 'BASE-MERGE-01',
    rationale:
      '原生队列移出对账时以 EXECUTING/UNCERTAIN fence 精确结束当前 outbox 尝试为 FAILED 并释放残留槽位，具体回队/返工/暂停去向由同事务下游分支决定。',
    fixture: {
      file: 'src/control/managed/action-gateway.test.ts',
      selector:
        '#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'not_applicable',
      detail: '同事务结束该 outbox 尝试记录，去向由后续可控/回队/红灯分支决定。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:805-840',
      'src/control/managed/action-merge-store.ts:815',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:0d07a1bb9fd502227655c258b474eded9a9644ac14676e9cb26fc3597835660b'],
  },
  {
    classification: 'hard',
    owner_ticket: 590,
    rule_id: 'SR-016',
    rationale:
      '原生合并队列移出对账命中人工受控或授权撤权时，吊销残留 VALID 许可并将 MERGING 任务停在 PAUSED（ACTION_UNCERTAIN），阻止越权自动重入队。',
    fixture: {
      file: 'src/control/managed/action-gateway.test.ts',
      selector:
        '#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail: '撤权与人工控制仅在所有者重新授权/显式恢复并生成新现行许可后重新评估。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:838-861',
      'src/control/managed/action-merge-store.ts:846',
      'src/control/managed/action-merge-store.ts:848',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:82bafa100fc51ce48c9a6c2c4671bac5643553e75a614ba8d5c5d004d656b124',
      'branch-v1:b5bde3b47b8aedcb7914dd97e84294c1b88ebffdc61cc9b0eb7b5aa06ecbaf74',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 590,
    rule_id: 'SR-010',
    rationale:
      '原生合并组检查红灯或必需触发器缺失导致移出时，生成或更新绑定当前许可的 FAILED check target 并转入 PR_CHECKS_FAILED（MT-069），不绕过检查直接重试合并。',
    fixture: {
      file: 'src/control/managed/action-gateway.test.ts',
      selector:
        '#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail: 'check-rework 消费绑定 FAILED check target 触发受控返工并重验当前 HEAD。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:952-1065',
      'src/control/managed/action-merge-store.ts:1001',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:67ebc2eae58f2363c2ff4596f84a0bbde834d56ea6bbd1b60ef03c1a944430a9'],
  },
  {
    classification: 'soft',
    owner_ticket: 590,
    rule_id: 'BASE-MERGE-01',
    rationale:
      'REST PUT merge 被远端拒绝且错误明确要求 GitHub Merge Queue 时，失败旧 legacy_direct outbox、撤销旧许可并切换 integration_assurance.mode 为 native_merge_queue 回到 PR_READY。',
    fixture: {
      file: 'src/control/managed/action-gateway.test.ts',
      selector:
        '#590 原生合并队列自适应切换、组移出分类（A 失败或缺触发器进 PR_CHECKS_FAILED、B 不重写回 PR_READY）及撤权退队与迟到合并护栏',
      coverage: 'paired_inputs',
    },
    wake: {
      kind: 'linked',
      detail: '下轮合并调度按 native_merge_queue 重新发证并执行 GraphQL 入队。',
    },
    source_refs: [
      'src/control/managed/action-merge-store.ts:1069-1149',
      'src/control/managed/action-merge-store.ts:1087',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:a0a99c4f0b859fe04568753e3c9672d26484bc2aaea67d809f1bc43bb072fc9d'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-010',
    rationale:
      '受控 PR 返工使旧 PENDING/CHECKING 证明及 verify/review/land 失效，同一旧成功迟到也不能通过。',
    wake: {
      kind: 'linked',
      detail: '新 generation、当前 HEAD 的 execute 与独立门重验。',
    },
    source_refs: [
      'src/control/managed/pr-decision-control.ts:1011-1079',
      'src/control/managed/pr-decision-control.ts:1014',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:5f6b9ca92c8579bd3ad1009f31dfb3e9e7a9794a94f9e2c3b1d95306d530c05b'],
  },
  {
    classification: 'composite',
    owner_ticket: 594,
    rule_id: 'BASE-CHECK-SHAPE',
    rationale:
      '同一 SQL CHECK 执行数组形状和 16 项聚合上限两个独立条件；两个子规则必须各自匹配，不能把合取当作一条硬底线。',
    wake: {
      kind: 'not_applicable',
      detail: '形状硬约束与软上限分别对照；源谓词或绑定改变须重新审查。',
    },
    producer_ids: ['CHECK-PERMIT-ARRAY-SHAPE', 'CHECK-PERMIT-AGGREGATE-CAP'],
    fixture: requiredChecksShapeFixture,
    source_refs: [
      'migrations/1000000000015_required-checks.sql:16-23',
      'src/control/managed/action-authorization.ts:235-245',
      'src/control/managed/check-gateway.ts:79-125',
      'migrations/1000000000015_required-checks.sql:20',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:515119ad02e678592851567f2eddee2ee576ca38f2157eeed336c16131004a78'],
  },
  {
    classification: 'hard',
    owner_ticket: 591,
    rule_id: 'BASE-ACTION-ENUM',
    rationale: '意图与许可必须是能按当前精确语义执行和只读对账的动作；2 个是当前兼容界面而非原则。',
    wake: {
      kind: 'not_applicable',
      detail: '扩展须目标、授权与消费路径完整；未知动作不能默认为 push。',
    },
    source_refs: [
      'migrations/1000000000032_zero-touch-merge-contract.sql:22-43',
      'migrations/1000000000043_contract-retired-tables.sql:107-126',
      'src/control/managed/action-gateway.ts:1105-1122',
      'src/control/managed/action-gateway.ts:1353-1365',
      'migrations/1000000000032_zero-touch-merge-contract.sql:23',
      'migrations/1000000000032_zero-touch-merge-contract.sql:42',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:c4b232381a74de1616850ea74533f82f03e073d9cbce540d32157e2652268c50',
      'branch-v1:39b5f49cdf2e89946cc66546a7c79d2eadff6956d3a6bfa83ac02f382a7229c3',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-ELEVATED-CONFIG',
    rationale: '高阶审查开启时需有效 scope/profile，静态设置合法也不等于同 HEAD 有有效独立审查。',
    wake: {
      kind: 'not_applicable',
      detail: '供合法配置，仍要当前 evidence；不把配置形状当运行处置。',
    },
    source_refs: [
      'migrations/1000000000034_repo-elevated-review.sql:25-31',
      'src/shared/redline-policy.ts:230-267',
      'src/control/managed/merge-controller.ts:246-297',
      'migrations/1000000000034_repo-elevated-review.sql:25',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:b730502c9135140d3916e8e9ecd0b108cf2649c77b400697b0e3e0699af9ba25'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-ROOT-COOLDOWN',
    rationale: 'kind=cooldown 返回值是结果；真正的退避来自当前暂停的持久事件及下次重试时刻。',
    wake: {
      kind: 'not_applicable',
      detail: '消费端按持久截止重新排队；不能以 cooldown 状态回执代替此处的因果证据。',
    },
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:3166-3204',
      'src/control/managed/workflow-root-verification.ts:2995-3022',
      'src/control/managed/tianwen-supervisor.ts:213-233',
      'src/control/service/components.ts:76-98',
      'src/control/service/components.ts:254-298',
      'src/control/managed/workflow-root-verification.ts:3196',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:a7a7455238f46cdbe9d4e36e545c8773534ac81d30f76f2fe3fe65eca2bb6559'],
  },
  {
    classification: 'soft',
    owner_ticket: 593,
    rule_id: 'BASE-ROOT-ESCALATION',
    rationale:
      '技术重验暂缓及无本人事项的重复 CI 技术误升级走现行根重验；其他 defer/escalate 仍可写根 WAITING_HUMAN，未创建 DecisionRequest。',
    wake: {
      kind: 'linked',
      detail:
        '全 ARCHIVED 入选条件下没有 WAITING_HUMAN 子结点，实际工作流 claim 可在无回答时再进根 gate；保留真实授权。',
    },
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:2995-3022',
      'src/control/managed/workflow-root-verification.ts:3288-3322',
      'src/control/managed/workflow-store.ts:395-407',
      'src/control/managed/workflow-runtime.ts:1532-1596',
      'src/control/managed/workflow-root-verification.ts:3297',
      'src/control/managed/workflow-root-verification.ts:3299',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:0c8ec1e37e1b89da5f32b944a4fda21a7e32d090116134320d86798e47c4bcaa',
      'branch-v1:e6fe57bfac200b8e66179574546e84a08b89c6c6faa85dfc7c3c5868b8a4843d',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-ROOT-TERMINAL',
    rationale:
      '模型终止计划经当前锁/代次/策略/次数复查后写 FAILED；既不是固定轮数分支，也不是 hard authority。',
    wake: {
      kind: 'none',
      detail:
        '常规 retry 不重开终态；现有 fixture 只证明明确无路，仍需可恢复或新事实不同方案的对照。',
    },
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:3209-3255',
      'src/control/managed/workflow-root-verification.ts:3290-3330',
      'src/control/managed/workflow-runtime.ts:1814-1816',
      'src/control/managed/workflow-runtime.test.ts:7115-7187',
      'src/control/managed/workflow-root-verification.ts:3298',
      'src/control/managed/workflow-root-verification.ts:3300',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:814d54f15c6006aec46dd3572448bf470c9cfd0f43224f12163cb0eefd3f092d',
      'branch-v1:760e79403bc8eb71ff5ecaaf01ce67b150bd2264a1d5466c2995a52005c2c503',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-OUTREACH',
    rationale:
      '真待人问题的持久化入口有当前请求/版本/证据约束，既有 resolution 复用；不能从 raw status 推断合法或实际送达。',
    wake: {
      kind: 'linked',
      detail: '匹配当前请求版本的明确答复才能推动 READY 或 CANCEL；待增加取消前从未送达对照。',
    },
    source_refs: [
      'src/control/managed/decision-store.ts:2292-2403',
      'src/control/managed/decision-store.ts:2376',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:34c5993a344ae92255f37734016691407167cd7a38b19afb041aa85ddd9928b2'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-OUTREACH',
    rationale: '同一次实际 owner 问题的 task/request/workflow 写回，不是五个独立触发谓词。',
    wake: {
      kind: 'not_applicable',
      detail: '当前请求清理、答复和权限另按触发分支；需区分记录与送达。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:234-309',
      'src/control/managed/supervisor-human-reeval.ts:246',
      'src/control/managed/supervisor-human-reeval.ts:248',
      'src/control/managed/supervisor-human-reeval.ts:250',
      'src/control/managed/supervisor-human-reeval.ts:273',
      'src/control/managed/supervisor-human-reeval.ts:287',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:4c0016259ec51861a0baeb06b3aa232a8d69de54bcfe162e0650aeca69e6c419',
      'branch-v1:ab897192c2894c56d4768b3f57b5993ece9849c2fcdbf7fe16a03749d3ed347b',
      'branch-v1:abaa68eb4701c7243f60fc0b8e8e3bb54f468255b7e74621172de5fe6d33fa41',
      'branch-v1:dd064cdc70c74b897f3c284f312954221dad7a6d14244d6b4f431f4ed41b78e4',
      'branch-v1:89f40ca4cc4d90c7031b4cec6549b483d4234431a5818fb91eec25cbe7d871fc',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-006',
    rationale:
      '提案未获授权、主动升级或控制面前置条件失败的结果投影。真实拒绝与其他可恢复技术失败仍可进入共享帮助器，不证明必须问人。',
    wake: {
      kind: 'not_applicable',
      detail: '真实请求修订与输入需要回放：同授权下错误/已撤销/真实业务择一。',
    },
    source_refs: [
      'src/control/managed/supervisor-actions.ts:509-559',
      'src/control/managed/supervisor-actions.ts:597-626',
      'src/control/managed/supervisor-actions.ts:680-709',
      'src/control/managed/supervisor-actions.ts:997-1049',
      'src/control/managed/supervisor-actions.ts:1301-1315',
      'src/control/managed/supervisor-actions.ts:558',
      'src/control/managed/supervisor-actions.ts:622',
      'src/control/managed/supervisor-actions.ts:701',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:f22471ae4bf5b483113fa958cb897e2fddf2b7ce901b1e3fbc0eb20e134c5ad8',
      'branch-v1:7b763236c5cae845c2349229aa9d32a6b066554412d388ae634b67ed310a64da',
      'branch-v1:9e4338862a1f9fcc51118b57d3dc2ffc3f5f341d7ea8308867672a6e2fd45e8f',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-006',
    rationale: '语义或权限问题调用实际 owner 升级帮助器后投影。合并的因包仍不能证明问人必要。',
    wake: {
      kind: 'not_applicable',
      detail: '区分已有授权但坏输出与真实权限拒绝，沿当前 request/revision 验证合法答复。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:1012-1104',
      'src/control/managed/tianwen-supervisor.ts:1100',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:5a16f82cec7fa93f55d1e379a24670ca094f0ca60d723e93250ab60e35f0cdad'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-TERMINAL-SETTLEMENT',
    rationale: '共享终态写回和事件由先选 no_feasible_path 的调用点触发，同一写回不等于新终止策略。',
    wake: {
      kind: 'not_applicable',
      detail: '无正常终态自动唤醒；验证 sibling 不被连带隔离。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:113-158',
      'src/control/managed/supervisor-human-reeval.ts:135',
      'src/control/managed/supervisor-human-reeval.ts:155',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:c7a58840055a4d310fea0d9e24590f58e582802622cd21ee6806be42fb2abd39',
      'branch-v1:cc2c4dfa568c2a4e1832a82e8eb9d8c6a6d900e31bfc8d76e0c55f371183cb21',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-COOLDOWN',
    rationale:
      '确实取消陈旧 owner 请求并存 non_business_exit.next_retry_at；不是 HEAD drift timer。',
    wake: {
      kind: 'linked',
      detail: '下游按 due-time、有效当前授权和事实重查，记录不意味着输入变化已观测。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:1088-1133',
      'src/control/managed/supervisor-deterministic.ts:1329-1340',
      'src/control/managed/supervisor-deterministic.ts:1383-1411',
      'src/control/managed/supervisor-human-reeval.ts:1096',
      'src/control/managed/supervisor-human-reeval.ts:1120',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:4bcc59ad4f4387fea0ea6d8690843082dbe72f68470d229a90265212e29f9885',
      'branch-v1:6987c069f9d00983749ff32ba75885145a270738427377c7053f8407c91a6600',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-COOLDOWN',
    rationale: '该有时限 PAUSED 的回执，不是单独冷却触发。',
    wake: {
      kind: 'not_applicable',
      detail: '实际触发走当前 due-time/权限/事实复查。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:1143-1161',
      'src/control/managed/supervisor-human-reeval.ts:1150',
      'src/control/managed/supervisor-human-reeval.ts:1160',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:592c197ec3ee5781ee028c556b5b9257aec8d80b453f6e01bbd3325fa954aca8',
      'branch-v1:062c5f59156db7793cca65e805226270fe01eb71feac6dc8ffb1a2e0db7aa5af',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    rationale: '当前待决修订下重复失败、复查用尽或无可行路径时终止；不能统称明确 owner cap。',
    wake: {
      kind: 'none',
      detail: '写 FAILED 后无此分支自动唤醒；需对照早于期限/到期/撤权。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:1166-1201',
      'src/control/managed/supervisor-human-reeval.ts:1174',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:e2c262422064d422fad38f2b789a49325f618760ee0c6eaf9ac57effba3ff2dc'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    rationale: '终止回执不再执行额外裁决。',
    wake: {
      kind: 'not_applicable',
      detail: '无同终态自动重派。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:1211-1219',
      'src/control/managed/supervisor-human-reeval.ts:1219',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:565f5ce79666de3579d2073d30dafd5a2a8a86f34a451aecc410e373685506a9'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-002',
    rationale: 'runTicketTianwen 的状态回执；有时更新受控元数据，不等于送出新 owner 请求。',
    wake: {
      kind: 'not_applicable',
      detail: '查具体事实/策略代次或当前决定后才触发裁决。',
    },
    source_refs: [
      'src/control/managed/supervisor-human-reeval.ts:1416-1482',
      'src/control/managed/supervisor-human-reeval.ts:1480',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:c072dc9683f2afbf1442678884103b3ca4016295a612a8a2c5d471330163264b'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-TIANWEN-ADAPTIVE-EXHAUSTION',
    rationale:
      '同一次终态选择的阶段关闭及来源状态迁移校验，不是六条预算策略。真实继承账本触发高自治终结、根实际账本触发可复验暂停；非通用软经验上限。',
    producer_ids: INHERITED_RESCUE_PRODUCER_IDS,
    fixture: inheritedRescueFixture,
    wake: {
      kind: 'not_applicable',
      detail:
        '所观察 PAUSED→FAILED 不由同任务自动恢复；未回放其他起始状态组合，独立任务保持可认领。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:603-684',
      'src/control/managed/tianwen-supervisor.ts:512-570',
      'src/control/managed/adaptive-rescue-policy.ts:1106-1128',
      'src/control/managed/adaptive-rescue-policy.ts:1189-1237',
      'src/control/managed/tianwen-supervisor.ts:623',
      'src/control/managed/tianwen-supervisor.ts:628',
      'src/control/managed/tianwen-supervisor.ts:630',
      'src/control/managed/tianwen-supervisor.ts:632',
      'src/control/managed/tianwen-supervisor.ts:640',
      'src/control/managed/tianwen-supervisor.ts:641',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:13d328287c79a4ae2f654a9fcf5d7f020f17716c7b31f74684b4e2f53ee42c71',
      'branch-v1:ab0d8c1ea608e2be18c4d32f1692e7e8ea41d483e4c98587197cc65dadf1cd1e',
      'branch-v1:5290243114372997c92280a720b0f1dedfad4e544e5f6d39b3b9d3631535aa09',
      'branch-v1:e01002e663758b56fde2d51bb14b8cd04209a4baae624a92df11602cb3d97888',
      'branch-v1:08ea9f325bc591d75621d90fe21a184b087cf9ff9e4aa786881a4c2d27fc58db',
      'branch-v1:735c9f7075851b2ab95a85439d333aff0ae83afd62f8f9c02cfa98f837afa124',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-TIANWEN-ADAPTIVE-EXHAUSTION',
    rationale: '同一 adaptive exhausted settle 的事件/返回；无额外预算策略。',
    wake: {
      kind: 'not_applicable',
      detail: 'terminal 后无本次自动唤醒，可达性另留 pending。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:603-684',
      'src/control/managed/tianwen-supervisor.ts:673',
      'src/control/managed/tianwen-supervisor.ts:952',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:3417fac27879ce2d64a52809d5ca8d6e0e64926ed974044b6decf7c83872d7f9',
      'branch-v1:1f7b2ea84fc7da7c469f3f1c8b6689467f16b01edb4c562ef49095342c950110',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-OUTREACH',
    rationale: '调用清理 owner 问题分支后的返回；不能由回执证明必须问人。',
    wake: {
      kind: 'not_applicable',
      detail: '仅可从持久化的当前请求与实际送达判断。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:686-735',
      'src/control/managed/tianwen-supervisor.ts:963',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:13163d36f2ca2292036022a4a262126f13377c17bb015c078b9a17f8e0ce5575'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-SUPERVISOR-CLAIM',
    rationale:
      '过期旧阶段收尾与同事务短暂 PAUSED，再进入有本地新租约的内部 PROCESSING。不是永久停止或旧阶段用户等待。',
    wake: {
      kind: 'not_applicable',
      detail: '最终 task 绑定和失效预检查需要单独证据。',
    },
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:738-816',
      'src/control/managed/tianwen-supervisor.ts:289-354',
      'src/control/managed/tianwen-supervisor.ts:740',
      'src/control/managed/tianwen-supervisor.ts:742',
      'src/control/managed/tianwen-supervisor.ts:748',
      'src/control/managed/tianwen-supervisor.ts:757',
      'src/control/managed/tianwen-supervisor.ts:759',
      'src/control/managed/tianwen-supervisor.ts:799',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:20dc78b17d4702fccc15b2993c97bbe55abc6bc17761fc89d1cac21751a8eedd',
      'branch-v1:975f19a9ef8d5faa17abe05a20be137f17ba5c239b43d8d1ed6fa807af3cfbaa',
      'branch-v1:a40f6ea6f5a756ad7abfea970329a65d4188781efaddeaaf3279c74ca3dc0199',
      'branch-v1:f0e36cba117d0504e8a7802960c501a1621b7f114e7e953a8e08848fdce49dcf',
      'branch-v1:e4afed2b3411716063adf60dd24d41d495656db520e83f745e12337bebc13346',
      'branch-v1:862688d9054e580042fa72d4916cf94ea687ba19e0c0de94971145d94f5067d3',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-SUPERVISOR-CLAIM',
    rationale:
      '内部认领持久化 WAITING_HUMAN、PROCESSING 与新租约，不是新的外部询问规则。新诊断的准备失败在同一事务内回滚临时认领。',
    wake: {
      kind: 'not_applicable',
      detail: '该写入统一供正常诊断或过期回收；不把过期回收视为任务已修复。',
    },
    fixture: supervisorPreflightFixture,
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:738-876',
      'src/control/managed/tianwen-supervisor.ts:934-971',
      'src/fact/db.ts:176-210',
      'src/control/managed/liveness-policy.ts:655-675',
      'src/control/managed/supervisor-deterministic.ts:948-1016',
      'src/control/managed/tianwen-supervisor.ts:807',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:a5537736e6f92ec10c0e1ff46c353b49366d2f3027dfc98aa4ffad56325bb489'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-STAGE-SUPERSEDED',
    rationale: '仅 settle 被取代旧阶段并保留其用量/证据，不是根任务失败。',
    wake: {
      kind: 'not_applicable',
      detail: '新阶段由独立活 token/generation/lease 核验。',
    },
    source_refs: [
      'src/control/managed/ticket-autonomous-cycle.ts:662-676',
      'src/control/managed/ticket-autonomous-cycle.ts:1458-1470',
      'src/control/managed/ticket-store.ts:606-625',
      'src/control/managed/ticket-autonomous-cycle.ts:670',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:35272c7c51cbcf39ed64deea3f3802b7343c8b4bd83e5e6c9d0f2e666d9a7151'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale:
      '明确 owner 暂停/取消分支使旧阶段、请求和执行代次失效；此锚点只写阶段收尾，不是额外停止策略。',
    wake: {
      kind: 'not_applicable',
      detail: '取消不自动恢复；暂停仅当前明确 resume，有旧远端效果时只读对账。',
    },
    source_refs: [
      'src/control/managed/ticket-control.ts:56-117',
      'src/control/managed/liveness-policy.ts:474-489',
      'src/control/managed/ticket-control.ts:97',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:d06f80e58b759a6da1ab79fd21eb274c01c64822da743282b6b19ae10fa1fe3c'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-TECHNICAL-PAUSE',
    rationale:
      '同一代次有效时只写技术暂停、原始原因与释放租约；固定包、实际工具、证据绑定与检查覆盖是各自当前入口，状态投影不创建人类决议。',
    producer_ids: TECHNICAL_ADMISSION_PRODUCER_IDS,
    fixture: technicalAdmissionFixture,
    wake: {
      kind: 'linked',
      detail:
        '工具补齐后仅证明明确操作性 resume 与当前准入、未修仍拒绝；其他调度唤醒和剩余调用方单独核对。',
    },
    source_refs: [
      'src/control/managed/ticket-gates.ts:774-787',
      'src/control/managed/ticket-runtime.ts:325-347',
      'src/control/managed/ticket-autonomous-cycle.ts:711-714',
      'src/control/managed/ticket-gates.ts:781',
      'src/control/managed/ticket-gates.ts:783',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:8c178e833b15e05967298a720f9b598641d4e3421191cc50904d203fce41671c',
      'branch-v1:517150660d890e62183c8113fd59aef7d962bf8699e36a10ec190273bcbb2160',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-TECHNICAL-PAUSE',
    rationale: '通用 PAUSED writer 结果，不增加门禁。',
    wake: {
      kind: 'not_applicable',
      detail: '触发及唤醒按具体调用判定。',
    },
    source_refs: [
      'src/control/managed/ticket-gates.ts:790-790',
      'src/control/managed/ticket-gates.ts:790',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:d39007dc4a7d88ade254ac7baf070788ca2a0f6e744e90afcec5e0bfbdc500a0'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-STAGE-SETTLEMENT',
    rationale: 'FAILED 写阶段/证据，不等于任务终态。',
    wake: {
      kind: 'not_applicable',
      detail: '同一函数稍后分流 READY+backoff 或 PAUSED；需对照技术暂态/终态/owner cap。',
    },
    source_refs: [
      'src/control/managed/ticket-gates.ts:1054-1157',
      'src/control/managed/ticket-gates.ts:1061',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:696d8338fa76b7c4a70b2a167f284b9d95df820ffe06c5e006af673ada21d5b9'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-BINDING',
    rationale:
      '同一 PROCESSING 请求和任务 WAITING 状态可来自真实偏好、必须停止、未授权动作及普通技术阻塞；后置当期证据可无模型完成，不能从状态判断已触达人。',
    producer_ids: DECISION_STAGING_PRODUCER_IDS,
    fixture: decisionStagingFixture,
    wake: {
      kind: 'linked',
      detail: '真实业务需精确当期决定；项目现行已确认偏好才走确定性匹配，实际后续运行继续校验。',
    },
    source_refs: [
      'src/control/managed/ticket-gates.ts:1267-1271',
      'src/control/managed/ticket-gates.ts:1344-1449',
      'src/control/managed/ticket-gates.ts:1382',
      'src/control/managed/ticket-gates.ts:1384',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:e9ade2575a3df90f492e8e5145b930f6a9395d0b986e6e42c2d205d4428aa21f',
      'branch-v1:4e540555d5ff927353e7299e886b972b5683b555805cd8b6521766a1d003c514',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-BINDING',
    rationale: '内部决定绑定结果，并非人类交互证明。',
    wake: {
      kind: 'not_applicable',
      detail: '相同当前请求版本、合法候选和消费者另复验。',
    },
    source_refs: [
      'src/control/managed/ticket-gates.ts:1344-1449',
      'src/control/managed/ticket-gates.ts:1405',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:82d732bb388cf1fcebb382c53c3f560be2b20f91978f5a0d8381f5e0c9f04621'],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-STAGE-SETTLEMENT',
    rationale: '旧过期阶段的结算与 fencing，不是工作流的终态。',
    wake: {
      kind: 'not_applicable',
      detail: '新工人要拿当前代次/租约，不能旧工人回写。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:409-428',
      'src/control/managed/ticket-store.ts:411',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:87aced187456f772bc77e1668e9472f87238b840d0a6b5e05770600a7ec9c41c'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '显式撤销高自治授权时禁止后继派发，存任务暂停。',
    wake: {
      kind: 'linked',
      detail: '当前明确恢复该范围授权后重新从当前意图提交；不推断单靠计时器可恢复。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:448-466',
      'src/control/managed/ticket-store.ts:191-254',
      'src/control/managed/ticket-store.ts:449',
      'src/control/managed/ticket-store.ts:453',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:d402d2f006b877977e849b295b75a749ba895954279250db548c0b9c8c5c3b94',
      'branch-v1:d359b961d5715ff5697584610928b82440955b05ff7f72b10a81bb4bd6f6844b',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale: '显式 owner 限额前置：用量不可观察也不能按零处理。',
    wake: {
      kind: 'linked',
      detail: '明确于当前授权内提高/移除预算后的扫描，不借静态分类实现绕过。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:470-497',
      'src/control/managed/ticket-store.ts:191-254',
      'src/control/managed/ticket-store.ts:472',
      'src/control/managed/ticket-store.ts:476',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:e0870979d6d37596b38ec9a242f34f61793fd6d4d3e94f33b99539fa3f401dd2',
      'branch-v1:eb543708e1e17f5f0b74f6aa4a3d4b0d04636c65d1a47f9007b00211d681a322',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-016',
    rationale:
      'owner cap 用尽或权利撤销的正式拒绝派发；deferred_in_flight 不等于被拒绝；继续考虑独立任务。',
    wake: {
      kind: 'linked',
      detail: '只有当前有效授权/限额变化才可复验；撤权无自动期限。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:537-574',
      'src/control/managed/ticket-store.ts:191-254',
      'src/control/managed/ticket-store.ts:552',
      'src/control/managed/ticket-store.ts:559',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:806f27d5c9abd13dddec36ac4a926dc03bf407e8402657455c28f44549b92ba0',
      'branch-v1:8c2fa27963c2a3ac758ff274da0d6d7f811c0d63000c20577445d347e79f9226',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'SR-008',
    rationale:
      '当前 slice 限额在有剩余额度时为天问可恢复转交，不是 owner cap；有消费入口不保证具体模型/worker 可用。',
    wake: {
      kind: 'linked',
      detail: '当前匹配 supervisor 接手；剩余额度与备选 worker 缺失做组合回放。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:500-524',
      'src/control/managed/tianwen-supervisor.ts:289-354',
      'src/control/managed/ticket-store.ts:505',
      'src/control/managed/ticket-store.ts:509',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:457b2f643509dd742c300cdbcf69f0580a442cb63d4cdb4c69ea6cf8d7c60aa3',
      'branch-v1:04d97a5d6dbd57c8b8ea7d3ca8fb268573e7e671d09c33a8f6f482c06b61ee5a',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'SR-008',
    rationale:
      '保守派发在局部切片耗尽时的终态结果。同等现行所有者预算有余时，高自治不应被计为真实根预算耗尽。',
    fixture: ownerSliceAdmissionFixture,
    wake: {
      kind: 'not_applicable',
      detail: '只登记实际停止结果，不将相邻硬权限/租约或恢复策略算成它的能力。',
    },
    source_refs: [
      'src/control/managed/ticket-store.ts:527-534',
      'src/control/managed/ticket-store.ts:527',
      'src/control/managed/ticket-store.ts:529',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:c636f1ced957d01063e63d18d02fec261f820054b63a3f5944772b688b1b57ba',
      'branch-v1:6cd4ed792b5806e42c6fcb94d38e9fcf88532788f464c5f81978678e1165702c',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'SR-016',
    rationale:
      '旧委托决定的当前授权 fence 返回；旧 revision 标记无效与新 PROCESSING 分离，不等于问人。',
    wake: {
      kind: 'not_applicable',
      detail: '复用须重新授权并匹配当前 revision/机制，不接受旧回写。',
    },
    source_refs: [
      'src/control/managed/ticket-runtime.ts:625-639',
      'src/control/managed/decision-store.ts:657-761',
      'src/control/managed/ticket-runtime.ts:637',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:6c35550de234ff2e5c88660edb4cbbc1f5a8584cdd9c4d501ec52af4481b7f04'],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      '上层 HEAD drift 分支返回，不再发新 outbox。hard 越权防护与 soft durable cooldown 在执行者各自判定。',
    wake: {
      kind: 'not_applicable',
      detail: '实际 wake 坚持看新 HEAD/正确当前授权，不从调用方返回推测。',
    },
    source_refs: [
      'src/control/managed/ticket-runtime.ts:325-347',
      'src/control/managed/head-drift.ts:639-731',
      'src/control/managed/head-drift.ts:819-855',
      'src/control/managed/ticket-runtime.ts:344',
      'src/control/managed/ticket-runtime.ts:347',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:fdb83f160e385637c686fbd6491e087f2f79f211ce6f2b6c51a38c22d56c0d5b',
      'branch-v1:f981bc23bc2c7dd5cbf7ff7abad61d8197984b62716845554c55df9d900ee5d3',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-UPGRADE-QUIESCENCE',
    rationale:
      '即使截止到达也没有切换旧服务，FAILED 仅是有界退出结果；静止条件和等待时长绝非同一规则。',
    fixture: upgradeDrainFixture,
    producer_ids: ['UPGRADE-CURRENT-SERVICE-QUIESCENCE', 'UPGRADE-BOUNDED-DRAIN-NO-SWITCH'],
    wake: {
      kind: 'not_applicable',
      detail: '运行结果不是新许可、真实观测或重启成功。',
    },
    source_refs: [
      'src/control/managed/runtime-upgrade-executor.ts:1082-1160',
      'src/control/managed/runtime-upgrade-store.ts:254-269',
      'src/control/managed/runtime-upgrade-store.ts:361-405',
      'src/control/managed/runtime-upgrade-policy.ts:493-516',
      'src/cli/service.ts:759-808',
      'src/control/managed/runtime-upgrade-executor.ts:1153',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:cc95775493888067f98c26305d58f7de60f672837d092deddec05111ddd6b370'],
  },
  {
    classification: 'exempt',
    owner_ticket: 595,
    rule_id: 'BASE-EVIDENCE-RECONSTRUCTION',
    rationale:
      '按 until 回放：任务历史不全将结构化输出标为不可重建，FAILED 是读模型哨兵，不修改运行任务；缺历史不能记成已观察失败。',
    wake: {
      kind: 'not_applicable',
      detail: '无运行唤醒。测试需拒绝把无 append-only 轨迹的快照当作完成证据。',
    },
    source_refs: [
      'src/control/managed/autonomy-evaluation-audit.ts:625-687',
      'src/control/managed/autonomy-evaluation-audit.ts:664',
      'src/control/managed/autonomy-evaluation-audit.ts:679',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:5f71f5506a8b3f40bed4b75e89877f34ab1b74ab8d5d3c7b386da378bf353e87',
      'branch-v1:233012bffbd5a3b3aefb011539d05f9ca954e1b245199f145250ef6701289381',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale: '上游 HEAD drift 已按当前 PR/HEAD 执行拒绝或冷却；此处仅返回结果。',
    wake: {
      kind: 'not_applicable',
      detail: '上游精确条件和当前事实观察单算，不能从 PAUSED 标签推出定时重观测。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:294-319',
      'src/control/managed/head-drift.ts:639-731',
      'src/control/managed/head-drift.ts:819-855',
      'src/control/managed/check-rework.ts:314',
      'src/control/managed/check-rework.ts:317',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:6500f2483564d1e9e3cfa43465641ed5964d53c3bc04ab3397c717c75762facb',
      'branch-v1:20a4ac242b7c17f22711dda0094452454f98edef0fb08d98c17c33ac29edbbbf',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-COOLDOWN',
    rationale:
      '已有有效授权、高自治且 checks 自动重观测用尽后隔离节点；真实写 next_retry_at，无 owner 请求。',
    wake: {
      kind: 'linked',
      detail: 'deterministic consumer 按到期/可用授权重观测或有限终止，不得把冷却当完成检查。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:438-530',
      'src/control/managed/supervisor-deterministic.ts:1329-1411',
      'src/control/managed/check-rework.ts:495',
      'src/control/managed/check-rework.ts:497',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:dfc68691bf694738b518b3f42fb355693c6070ab038448333d30ddb4bed5e399',
      'branch-v1:7adffc101b969cb731b68423f76658d3caded1ff9558eba9360a8b23df97aba6',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-COOLDOWN',
    rationale: '有时限 checks 暂停回执，不增加门禁。',
    wake: {
      kind: 'not_applicable',
      detail: '实际 next_retry_at 在同分支元数据。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:466-530',
      'src/control/managed/check-rework.ts:530',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:5a3672985261b52bd54dd70c68e73e321bd7ae27c45205d286525776581a0657'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-CHECK-REOBSERVE-OUTREACH',
    rationale:
      '真实绑定同一 WAITING_HUMAN 请求的转移与写入。旧代次错配、真实撤权、在有效授权下重观测用尽三者不是同一根因，也不证明已触达所有者。',
    wake: {
      kind: 'not_applicable',
      detail: '共享状态/持久结果不新增独立触发条件；可运行基线不证明后续恢复已解决。',
    },
    producer_ids: [
      'CHECK-RECOVERY-CURRENT-PERMIT',
      'CHECK-RECOVERY-ACTIVE-POLICY',
      'CHECK-REOBSERVE-ALLOWANCE',
    ],
    fixture: checkTimeoutFixture,
    source_refs: [
      'src/control/managed/check-rework.ts:533-586',
      'src/control/managed/supervisor-human-reeval.ts:1088-1133',
      'src/control/managed/check-rework.ts:574',
      'src/control/managed/check-rework.ts:576',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:f5572c16ebce374d1f1f83a03918478eefe6921d2ff62982d3ce1e470f94e7de',
      'branch-v1:840d48e738e10a9bcc5b9ec8611f86f3dd840b16eb27f60550e3a32d1b9e51fc',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-CHECK-REOBSERVE-OUTREACH',
    rationale: '把同一真请求投影到 workflow node/root 及接口返回，不再产生独立停止原则。',
    wake: {
      kind: 'not_applicable',
      detail: '区分 request 与通知送达、无效授权与暂缺 checks。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:587-639',
      'src/control/managed/check-rework.ts:610',
      'src/control/managed/check-rework.ts:639',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:dde67a7842061e6d7273d443d9d06fc7a8727cdbdacc4dfe6be78156e0fcafad',
      'branch-v1:ca9e6a4560b85794be9e9316c65aedd62fa1594e5facce3bd7350c03812fa36a',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-CI-REWORK-NO-PATH',
    rationale:
      '已拆开真实根额度与撤权、CI 轮次、切片、重复无进展与纯机械同步；共用 PAUSED 独立列为状态结果，不把 retry_condition 或次数当作运行时可唤醒证明。',
    producer_ids: CI_NO_PATH_PRODUCER_IDS,
    fixture: ciCauseFixture,
    wake: {
      kind: 'unknown',
      detail: '仍需独立证明更新后的授权/技术证据能被消费者实际采用；当前 next_retry_at 为 null。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:1139-1192',
      'src/control/managed/human-escalation-last.test.ts:1463-1510',
      'src/control/managed/check-rework.ts:1177',
      'src/control/managed/check-rework.ts:1179',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:69e900ee5136e74a98c78ac07df7ccdd0f2af694fe4552590b14206d4cb95ef6',
      'branch-v1:cf7fbb3b97fa484634df812661977eb8021551838d8cd73badc56dd4315bbb08',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 594,
    rule_id: 'BASE-CI-REWORK-NO-PATH',
    rationale: '同一高自治 CI brake 的返回，不是超预算证明。',
    wake: {
      kind: 'not_applicable',
      detail: '实际预算和无新进展证据分开。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:1193-1210',
      'src/control/managed/check-rework.ts:1210',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:73d75ea485e69dad73be8aeaa17f45bbe00f172024e589b31af063af463ee805'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    rationale:
      '保守模式中的软轮次和本地切片合用同一张技术卡；已生成纯机械同步时不算代码返工，但零轮次可在外层令该凭证无法生成；高自治另走 PAUSED。',
    producer_ids: CI_OUTREACH_PRODUCER_IDS,
    fixture: ciCauseFixture,
    wake: {
      kind: 'linked',
      detail: '只有当前有效决定可消费，仍需新的可信 HEAD 和检查；技术卡存在不能证明问本人必要。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:1213-1265',
      'src/control/managed/check-rework.ts:1253',
      'src/control/managed/check-rework.ts:1255',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:64e4831dd8374aa4e67f68b22feaa2b81397b0e4c0ec4576393340c144ff12b2',
      'branch-v1:14b95cb7ae77c46d4907a561a24178afe7e6f4fedd55e2fb4f3c4934500a2dcb',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    rationale: '同一技术卡投影到流程节点/根与返回，不增加停止原因。',
    wake: {
      kind: 'not_applicable',
      detail: '必须验证真实请求处理、绝不沿用已失效检查。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:1266-1316',
      'src/control/managed/check-rework.ts:1287',
      'src/control/managed/check-rework.ts:1316',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:437682ad92ce0ae93cd8a3b7ce775f8d219356ed35f457b7fd549852bb1546b0',
      'branch-v1:77332219b250e7c2418add3b1a83ef929b277bed26fd230ccbc48dd6063bc210',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-010',
    rationale:
      '正式接受匹配现有 PR/HEAD 的外审返工时，旧 PENDING/CHECKING 检查证据失效，同时 invalidate node evidence，非任务 FAILED。',
    wake: {
      kind: 'linked',
      detail: '新代次和对应 HEAD 有匹配检查后才能通过；迟来的旧检查不能写入当前事实。',
    },
    source_refs: [
      'src/control/managed/pr-review-poller.ts:821-866',
      'src/control/managed/pr-review-poller.ts:842',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:9f0205ae97ad6298adcfb0c881af3f5a1e23228464a16e483eca9b0d7cac7687'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    rationale:
      '轮次、切片、重复无进展、实际根额度与撤权都投影为创建后绑定同一个等待请求。受信当前 HEAD 的前置证据必须保持；备注不是原因。',
    producer_ids: POST_PR_REVIEW_PRODUCER_IDS,
    fixture: postPrReviewCausesFixture,
    wake: {
      kind: 'linked',
      detail:
        '当前有效决议后仍走独立 rework/merge 校验；没有证明技术等待、轮次重设或最新评审能自动放行。',
    },
    source_refs: [
      'src/control/managed/pr-review-poller.ts:958-1072',
      'src/control/managed/pr-review-poller.ts:1028',
      'src/control/managed/pr-review-poller.ts:1032',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:2542102d4c966929f0ed306c60412e1fda11dc928b4342960c7614907938f804',
      'branch-v1:cb60ee08a18559491f2faaa12b1d64da72f025f71e47973c260431b34766c86d',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    rationale: '刚建的真实 owner request 投影至最新 node，非另一请求。',
    wake: {
      kind: 'not_applicable',
      detail: '不得令 archived/cancelled 复活。',
    },
    source_refs: [
      'src/control/managed/pr-review-poller.ts:1073-1080',
      'src/control/managed/pr-review-poller.ts:1075',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:89f113e391751f0439b75641fa9e5888b42e739b7f3dc33a3be880a54672ad04'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    rationale:
      '保留当前请求 ID 与修订；当期可信评审只登记一次提醒，不为旧 HEAD 或重读相同评论增发。状态转移与落库不是两个原因。',
    fixture: existingReviewRequestFixture,
    wake: {
      kind: 'not_applicable',
      detail: '继续依赖当前有效决定与独立的授权/PR 检查；提醒自身不改变许可。',
    },
    source_refs: [
      'src/control/managed/pr-review-poller.ts:1081-1118',
      'src/control/managed/pr-review-poller.ts:1082',
      'src/control/managed/pr-review-poller.ts:1086',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:8bde150a8930f5e03fa7e2d9c13e58316692dc5b3beafe9cccdd797d84993142',
      'branch-v1:3d3eea3ac5ed912864faaeddd9c94cce2be941282fc4a0337a62b07decc7c89a',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    rationale:
      '同一真实等待请求产生于软轮次、软切片、真实根预算或撤权；状态写入不是第二次人类触达，账本入库不是变更验收。',
    producer_ids: POST_PR_SUPPLEMENT_PRODUCER_IDS,
    fixture: postPrSupplementCausesFixture,
    wake: {
      kind: 'linked',
      detail:
        '当前有效答复与新规范绑定后再进入受控 rework/merge；不能把旧 HEAD 的已有批准当作新规范已实现。',
    },
    source_refs: [
      'src/control/managed/spec-supplement-sync.ts:728-837',
      'src/control/managed/spec-supplement-sync.ts:815',
      'src/control/managed/spec-supplement-sync.ts:819',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:14ed1537eca8152a9f2915702098fc68114b83e4ff3bd3988fd9d70d5c5a0b02',
      'branch-v1:43cf1bdbc49e0548af811dd711f6e6bf646e1d734fa1d7da384cafa965c967e6',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    rationale: '把同一真实请求投影到未归档/未取消节点，非独立规则。',
    wake: {
      kind: 'not_applicable',
      detail: '相同请求的 owner 反事实需独立观察。',
    },
    source_refs: [
      'src/control/managed/spec-supplement-sync.ts:838-843',
      'src/control/managed/spec-supplement-sync.ts:839',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:aca6c83229d67cef15dcd3504790214cedaf52843bb6f8bced71a1b424190ead'],
  },
  {
    classification: 'result',
    owner_ticket: 593,
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    rationale:
      '现有请求 ID 与修订不变；受信的新补充照常写账本，并只登记其对应的一条提醒。它不是新请求或已实施规格的凭证。',
    fixture: existingSupplementRequestFixture,
    wake: {
      kind: 'not_applicable',
      detail: '继续依赖当前有效决定与独立的授权/PR 检查；提醒自身不改变许可。',
    },
    source_refs: [
      'src/control/managed/spec-supplement-sync.ts:844-864',
      'src/control/managed/spec-supplement-sync.ts:845',
      'src/control/managed/spec-supplement-sync.ts:849',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:ce0bc7cd03a5b7c1bfc0f7f1c6332fc70f9392b7347002a1797276f28657b6db',
      'branch-v1:60f13d437abcd9d0710d421ae963672ef91a089c778eb063b04642199db4de0a',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'SR-010',
    rationale:
      '当受信规范修订确实安排新返工时，把先前 PENDING/CHECKING 的检查保护性作废，同时废弃该 node verify/review/land。',
    wake: {
      kind: 'linked',
      detail: '加代次后的当前任务以新规范重新运行，晚旧结果不能提供完成证据。',
    },
    source_refs: [
      'src/control/managed/spec-supplement-sync.ts:887-909',
      'src/control/managed/spec-supplement-sync.ts:893',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:07b2e85b5f12b7d588f8a75672c09421f1c37da45bfb5929dfffa644485bc426'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-AUTHORITY-DECISION-TUPLE',
    rationale:
      '独立约束要求 decision 元组全部为空（无需请求路径）或完整。完整不等于实际授权；同 revision、digest、权限/代次由当前代码/数据库进一步验证。',
    wake: {
      kind: 'not_applicable',
      detail: '只接受当前有效、新绑定的意图。整条 constraint 不包含 FK。',
    },
    source_refs: [
      'migrations/1000000000019_authorization-lifecycle.sql:39',
      'migrations/1000000000019_authorization-lifecycle.sql:70',
      'src/control/managed/action-authorization.ts:19',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:43eb674f21be6dc2392b4f4f63cc7c128bf30dd20dd39cfe687828cb5e54aa94',
      'branch-v1:3e49344ffa1dec4bb9c57561d8ce394ae022b9d45a150b948a8b5b6e61b553ed',
    ],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-AUTHORITY-BUDGET-SHAPE',
    rationale:
      '本约束只要求空预算对象或含有已知赋予额度的键；不证明金额、字段类型或实际限额授权合法。',
    wake: {
      kind: 'not_applicable',
      detail: '数据库拒绝不为运行期定时等待；当前生效额度与关联合规由独立授权机制核查。',
    },
    source_refs: ['migrations/1000000000019_authorization-lifecycle.sql:81'],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:068e9f367e26d07ee3d0f13892762d21bbaf21140e25db39da6cd095c18213d5'],
  },
  {
    classification: 'composite',
    owner_ticket: 594,
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    rationale: '同一已迁移 CHECK 的作者格式和长度条件有独立 PG 对照；身份是否是当前授权作者另判。',
    fixture: commitConfigBindingFixture,
    producer_ids: ['COMMIT-INPUT-AUTHOR-SHAPE', 'COMMIT-INPUT-AUTHOR-LENGTH'],
    wake: {
      kind: 'not_applicable',
      detail: '能保存配置不是运行任务恢复；需合法当前值和独立证据。',
    },
    source_refs: [
      'migrations/1000000000023_repo-commit-policy.sql:9',
      'src/shared/commit-policy.ts:48-81',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:a97a8dde54826c58da89b16e12fcae3708caad91e64ac49a855ab7846635b548'],
  },
  {
    classification: 'composite',
    owner_ticket: 594,
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    rationale:
      '数据库模板限制独立区分单行、字段长度和指定类型/范围清单；有效变量等语义或当前授权不从该 CHECK 推导。',
    fixture: commitConfigBindingFixture,
    producer_ids: [
      'COMMIT-INPUT-TEMPLATE-LINE',
      'COMMIT-INPUT-TEMPLATE-LENGTH',
      'COMMIT-INPUT-TEMPLATE-SOURCES',
    ],
    wake: {
      kind: 'not_applicable',
      detail: '能保存配置不是运行任务恢复；需合法当前值和独立证据。',
    },
    source_refs: [
      'migrations/1000000000023_repo-commit-policy.sql:13',
      'src/shared/commit-policy.ts:497-520',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:211233cc608f18d62068e8fc882aaf3a959ff32e104e474648e0addb115d021b'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    rationale:
      '配置允许缺省，非空检查表达式限定 1–1000 字符；当前谓词不检查正则语义，不是 actor 允许名单。',
    wake: {
      kind: 'not_applicable',
      detail: '有效配置再测，非原任务的定时唤醒。',
    },
    source_refs: ['migrations/1000000000023_repo-commit-policy.sql:18'],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:7fa145b2f85b1aeaf4710cabfeecec2baa028d5141fede7f277105cf90bc8bb9'],
  },
  {
    classification: 'hard',
    owner_ticket: 594,
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    rationale:
      '启用的 type/scope 配置保持非空且不含 NULL；未配置允许 NULL。不是固定列表或集合大小策略。',
    wake: {
      kind: 'not_applicable',
      detail: '配置拒绝不等同于暂停任务，选择有效当前配置。',
    },
    source_refs: [
      'migrations/1000000000023_repo-commit-policy.sql:21',
      'migrations/1000000000023_repo-commit-policy.sql:24',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:966fad3f23b9f5a582365fd5674add745d4b1b50d565b286292886cf129a2a01',
      'branch-v1:2ba34626f0ec13b8a5adfbccf0ec1a7db31741a4ef7b001035df6dce5f6dd5da',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-MERGE-TEMPLATE-CONFIG',
    rationale: '可选合并标题要求单行、trim 后 1–200 字符；格式约束独立于真正 owner/HEAD/合并证据。',
    wake: {
      kind: 'not_applicable',
      detail: '可信模板修正后重渲染，缺 issue 事实不得伪造编号。',
    },
    source_refs: [
      'migrations/1000000000037_merge-commit-templates.sql:7',
      'src/shared/commit-policy.ts:654-699',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:0b0fb06bd1952e9ef64bd0a3d4509be1e6423f7292caacecfb9fdf8b07966a31'],
  },
  {
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-MERGE-TEMPLATE-CONFIG',
    rationale: '可选合并正文独立要求长度 1–4000；这不是标题规则，也不是安全上的永久长度。',
    wake: {
      kind: 'not_applicable',
      detail: '有效现有模板重新渲染后，再沿原验证流程核实。',
    },
    source_refs: [
      'migrations/1000000000037_merge-commit-templates.sql:13',
      'src/shared/commit-policy.ts:654-699',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:7b5241514ee9f0dd8775afad537dff292cb7baf60294d58c5fa709b6dc4c78e3'],
  },
  {
    classification: 'hard',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      'CHECK_TIMEOUT 重签恢复前复核委托策略仍撤销或授权失效，按人工边界升级 WAITING_HUMAN，不复用旧许可。',
    fixture: checkTimeoutFixture,
    wake: {
      kind: 'linked',
      detail: '所有者批准恢复决策或重建有效委托策略并提升控制代次后重观测。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:518-600',
      'src/control/managed/check-rework.ts:562',
      'src/control/managed/check-rework.ts:568',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:b4f922291be71d1b47cc36ecb24f9827069474ce65e3dbc4d34f67c43818363a',
      'branch-v1:9a9deb98f11df99288afb6f1548929c9d5909f7499fe4a054cc34fcca56fb4c0',
    ],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'SR-010',
    rationale:
      '高自治模式下 PAUSED(CHECK_TIMEOUT) 二次重观测耗尽时转入 CHECK_REOBSERVE_EXHAUSTED 冷却等待，不再返回 null 静默卡死。',
    fixture: checkTimeoutFixture,
    wake: {
      kind: 'linked',
      detail:
        '记录 non_business_exit.next_retry_at；到期后监督器按当前授权重观测 checks 或在远端变更时重排。',
    },
    source_refs: [
      'src/control/managed/check-rework.ts:603-665',
      'src/control/managed/check-rework.ts:631',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:2cc17d478aa0fd792bbb740346b2ab0c280fd48e2848835b890d41e414f4ffee'],
  },
  {
    classification: 'hard',
    owner_ticket: 592,
    rule_id: 'BASE-ORPHANED-GATEWAY',
    rationale:
      '按最新 head_sha 补齐或续建检查目标时，将旧 head_sha 仍处于 PENDING/CHECKING 的陈旧目标标记为 PR_HEAD_DRIFT。',
    fixture: orphanGatewayReceiptFixture,
    wake: {
      kind: 'linked',
      detail: '仅淘汰历史 HEAD 的旧目标，不阻塞当前 head_sha 检查目标正常执行与结算。',
    },
    source_refs: [
      'src/control/managed/check-store.ts:606-646',
      'src/control/managed/check-store.ts:619',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:991df11cb53ac4163d7e2115ff4b409687f014bb3ecbeb0e23c535c34d9e6e43'],
  },
  {
    classification: 'hard',
    owner_ticket: 592,
    rule_id: 'SR-016',
    rationale:
      '高自治 PR 换头触发所有者显式根预算上限时以 OWNER_BUDGET_EXHAUSTED 暂停，保留现场且不伪装成技术冷却或私自突破额度。',
    producer_ids: ['DRIFT-OWNER-ROOT-BUDGET-FLOW'],
    fixture: driftCauseFixture,
    wake: {
      kind: 'linked',
      detail:
        '所有者调高总尝试/预算上限后，由 reconcileReplanAndAdaptiveWaits 自动复验并采纳远端稳定 HEAD。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:650-733',
      'src/control/managed/adaptive-rescue-store.ts:1647-1730',
      'src/control/managed/head-drift.ts:671',
      'src/control/managed/head-drift.ts:696',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:1ae526549be334ed6d0e4e34d5958f2e29c0f2c705ef8eed776e52c7131eb433',
      'branch-v1:7f9f49f076d203717f7f2059406126f61f58fd40b4a53219c6a600721caf53b2',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'SR-016',
    rationale: '返回 OWNER_BUDGET_EXHAUSTED 暂停结果收据，不产生独立停止门。',
    fixture: driftCauseFixture,
    wake: {
      kind: 'not_applicable',
      detail: '实际唤醒由所有者上调预算后的确定性恢复消费执行。',
    },
    source_refs: [
      'src/control/managed/head-drift.ts:695-733',
      'src/control/managed/head-drift.ts:729',
    ],
    confidence: 'static_traced',
    branch_ids: ['branch-v1:7ad4e151d5fa1e11d3f0797e5fd8e339d94f6184652a89554debd13fa0a8f056'],
  },
  {
    classification: 'soft',
    owner_ticket: 592,
    rule_id: 'BASE-PR-READY-STALLED',
    rationale:
      'PR_READY_STALLED 在复核入队阶段仍遇到可恢复暂态错误时写入指数退避下次重试时刻，有界暂停而不丢失现场。',
    fixture: stalledPrReadyFixture,
    wake: {
      kind: 'linked',
      detail:
        '写入 handoff.pr_ready_stalled.next_retry_at；到期后 tickTianwenSupervisor 自动重读 PR 与当前授权并重排合并。',
    },
    source_refs: [
      'src/control/managed/supervisor-paused-recovery.ts:660-715',
      'src/control/managed/supervisor-paused-recovery.ts:679',
      'src/control/managed/supervisor-paused-recovery.ts:685',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:e7ebb1192b7324f7fbc98c2510858d45531d5974eca1cf38f50eec6c07de05e1',
      'branch-v1:6bd9b354ec487201b0be0d9aef7702b1441640fa38667d03bff70d4450d568fb',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-PR-READY-STALLED',
    rationale: '返回 PR_READY_STALLED 退避延后或再次退避收据，与退避写入同源。',
    fixture: stalledPrReadyFixture,
    wake: {
      kind: 'not_applicable',
      detail: '由 pr_ready_stalled.next_retry_at 到期重评承接，不新增暂停门。',
    },
    source_refs: [
      'src/control/managed/supervisor-paused-recovery.ts:397-413',
      'src/control/managed/supervisor-paused-recovery.ts:515-548',
      'src/control/managed/supervisor-paused-recovery.ts:410',
      'src/control/managed/supervisor-paused-recovery.ts:545',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:227ffc1170fd41266f618269c49399aacacc1a030081ee70cf99dc0d0164f2dd',
      'branch-v1:13bf4bcb9e0664a2f051c30c0bb4660c14b1a0b1dbb9f5b41987b7e20dd38841',
    ],
  },
  {
    classification: 'result',
    owner_ticket: 592,
    rule_id: 'BASE-HEAD-DRIFT-COOLDOWN',
    rationale:
      'head drift 冷却到期只读重观测遇到 Retry-After 限流延后或授权校验失败转 WAITING_HUMAN 时返回监督回执。',
    fixture: headDriftFixture,
    wake: {
      kind: 'not_applicable',
      detail:
        '状态持久化分别在延后更新和 reconcileTicketHeadDrift 授权升级事务内完成，不新增独立停止门。',
    },
    source_refs: [
      'src/control/managed/supervisor-paused-recovery.ts:1165-1228',
      'src/control/managed/supervisor-paused-recovery.ts:1189',
      'src/control/managed/supervisor-paused-recovery.ts:1224',
    ],
    confidence: 'static_traced',
    branch_ids: [
      'branch-v1:896aafc4f4663427fafa2826a414563869d620914ecb57d23f681e8da287bdcb',
      'branch-v1:a92a085dae30580b76a426836416450d2ac78a3929226e37523b073ccbb80cdd',
    ],
  },
]

interface ManualStopRuleGap {
  readonly id: string
  readonly owner_ticket: number
  readonly rule_id: string
  readonly source_refs: readonly string[]
  readonly rationale: string
  readonly next_fixture: string
  readonly fixture?: StopRuleFixture
}

/** 独立于代码扫描签名。已归为 result 的字面锚点，不能把对应未观测的行为证据带成通过。 */
const rootStopEvidenceFixture = {
  file: 'src/control/managed/workflow-runtime.test.ts',
  selector: '根诊断冷却到期不饿死独立根',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const lateProgressDuringRecoveryFixture = {
  file: 'src/control/managed/liveness.test.ts',
  selector: '扫描后同一租约的有效进展与空转对照',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const newReasonDuringRecoveryFixture = {
  file: 'src/control/managed/liveness.test.ts',
  selector: '扫描后同码的新冷却原因',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const dispatchedReworkAuthorizationFixture = {
  file: 'src/control/managed/ticket-runtime.test.ts',
  selector: '定向返工已派发但开阶段前',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const parallelVerifyOwnerFixture = {
  file: 'src/control/managed/ticket-autonomous-cycle.test.ts',
  selector: '并行 verify 的真实取舍等待保留同头 review',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

const permitExpiryFixture = {
  file: 'src/control/managed/action-gateway.test.ts',
  selector: '同一已签发许可在期限前可用',
  coverage: 'paired_inputs',
} as const satisfies StopRuleFixture

export const STOP_RULE_MANUAL_PENDING: readonly ManualStopRuleGap[] = [
  {
    id: 'root-diagnosis-no-durable-cooldown',
    owner_ticket: 594,
    rule_id: 'BASE-ROOT-COOLDOWN',
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:2995-3022',
      'src/control/managed/workflow-root-verification.ts:3166-3204',
      'src/control/managed/tianwen-supervisor.ts:213-239',
      'src/control/service/components.ts:76-98',
    ],
    rationale:
      '冻结基线存在无持久退避的早退；当前夹具隔离验证当前暂停的持久退避、重启后读取及独立根先推进，不代表剩余调度规则都已消融。',
    fixture: rootStopEvidenceFixture,
    next_fixture:
      '保留冻结基线对照；待绑定同一受控运行矩阵及独立复跑，复核不同根型的持久 wake、诊断次数、预算拒绝和同队列兄弟的进展。',
  },
  {
    id: 'root-escalation-without-owner-request',
    owner_ticket: 593,
    rule_id: 'BASE-ROOT-ESCALATION',
    source_refs: [
      'src/control/managed/workflow-root-verification.ts:3288-3322',
      'src/control/managed/workflow-store.ts:395-407',
      'src/control/managed/workflow-runtime.ts:1532-1596',
    ],
    rationale:
      '同一全归档根的技术重验与无本人事项的重复 CI 技术误升级应走 READY；带 owner-only 的提案等其余升级仍无实际根请求或通知，且可无答重新认领。',
    fixture: rootStopEvidenceFixture,
    next_fixture:
      '同一真实归档图仍缺正向根级待答：须绑定真实请求和当前修订、仅触达一次、无答不得绕开、答后重新验证；不能用子阶段待答充当根证据。',
  },
  {
    id: 'supervisor-preparation-returned-error',
    owner_ticket: 594,
    rule_id: 'BASE-SUPERVISOR-CLAIM',
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:738-879',
      'src/control/managed/tianwen-supervisor.ts:934-971',
      'src/fact/db.ts:176-210',
      'src/control/managed/supervisor-deterministic.ts:948-1016',
    ],
    rationale:
      '冻结基线在准备失败时留存内部 PROCESSING/租约。当前夹具测试新准备原子退出，不等于验证了全部异常类别和公平性。',
    fixture: supervisorPreflightFixture,
    next_fixture:
      '对照冻结基线与原子准备；独立复跑包/记忆错误、正常提交与过期权属，不能以未产出卡片替代权限和公平性验证。',
  },
  {
    id: 'archive-moved-head-reverify',
    owner_ticket: 594,
    rule_id: 'SR-013',
    source_refs: [
      'src/control/managed/check-reconcile.ts:29-54',
      'src/control/managed/workflow-archive.ts:817-863',
      'src/control/managed/workflow-archive.ts:1288-1298',
      'src/control/managed/workflow-store.ts:361-368',
    ],
    rationale:
      '当前 HEAD 是必要边界；归档遇合法新 HEAD 可阻断而不触发重新验证，已有受控核验入口不能冒充归档自动调用。',
    fixture: { ...headDriftFixture, coverage: 'baseline_characterization' },
    next_fixture: '下游使归档也走同绑定受控重验；对照越界/无证变化，旧检查不得冒充完成。',
  },
  {
    id: 'check-reobserve-outreach-necessity',
    owner_ticket: 593,
    rule_id: 'BASE-CHECK-REOBSERVE-OUTREACH',
    source_refs: [
      'src/control/managed/check-rework.ts:390-586',
      'src/control/managed/supervisor-human-reeval.ts:1088-1133',
    ],
    rationale:
      '登记的旧代次、撤权、内部额度用尽使用共用请求，但请求存在不证明每种情况都应打断用户。',
    fixture: checkTimeoutFixture,
    next_fixture:
      '对照已授权技术续推与需要本人决定的撤权/业务路径，保留未观察到的仓/基线/其他许可失效变体；区分请求与实际通知。',
  },
  {
    id: 'orphan-decision-recovery-capability',
    owner_ticket: 593,
    rule_id: 'BASE-ORPHAN-DECISION',
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1040-1227',
      'src/control/managed/tianwen-supervisor.ts:255-275',
    ],
    rationale:
      '同一孤立请求指针、包和权限：无诊断只暂停；有当前授权的受控技术诊断真实产生已委托结算并执行下一本地阶段，没有本人卡。真实当前请求和既有拒绝另有负例。',
    fixture: {
      file: 'src/control/managed/tianwen-supervisor.test.ts',
      selector: '同一孤立人工等待',
      coverage: 'paired_inputs',
    },
    next_fixture:
      '下游保留真实本人请求、精确 revision、拒绝和授权有效性；补诊断不可用或输出过期的安全退路，不能为无合法能力的任务强行续跑。',
  },
  {
    id: 'owner-notice-exact-revision-at-drain',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-OUTREACH',
    source_refs: [
      'src/control/issue-writeback.ts:562-610',
      'src/control/managed/decision-store.ts:657-761',
      'src/control/managed/decision-store.ts:2632-2747',
    ],
    rationale:
      'R1 已替代且 R2 实质变化待答：基线实际模拟传输 [1,1]；隔离 B 让同一投递事务按行绑定精确修订，[0,1] 且重跑为 0。R2 已答控制 [0,0]，记 delivered_at 不等于触达。',
    fixture: writebackRevisionFixture,
    next_fixture:
      '精确修订对照仅覆盖 R1 被替代且 R2 实质变化待答；下游仍须实现持久绑定并区分同义换版、旧委托作废及并发换版，不得将历史答复套用于新请求。',
  },
  {
    id: 'expired-lease-cleaned-worktree-recheck',
    owner_ticket: 594,
    rule_id: 'BASE-LEASE-RECOVERY',
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:475-561',
      'src/control/managed/supervisor-deterministic.ts:1267-1325',
      'src/control/managed/ticket-store.ts:606-623',
    ],
    rationale:
      '失租前工作区已干净可重排；不干净时暂停并保留内容，旧 worker 在两组都无法写。后来变干净未被普通 tick 自动重读。',
    fixture: expiredWorktreeFixture,
    next_fixture:
      '有界新鲜现场重验、许可和工作区仍对齐方可继续，保留改动和旧回调拒绝，不能靠覆盖现场唤醒。',
  },
  {
    id: 'conservative-slice-terminal-vs-authorized-alternative',
    owner_ticket: 594,
    rule_id: 'SR-008',
    source_refs: [
      'src/control/managed/ticket-store.ts:470-534',
      'src/control/managed/tianwen-supervisor.ts:255-274',
    ],
    rationale:
      '相同尚有所有者预算的切片边界，保守派发直接终态、高自治暂停；实际根预算耗尽另有独立原因。孤立的健康任务并非同任务已恢复。',
    fixture: ownerSliceAdmissionFixture,
    next_fixture:
      '证明当前有合法下一策略时如何受控续进，对照真的到达所有者预算、明确撤回与无可行路径。',
  },
  {
    id: 'supervisor-owner-budget-raise-after-terminal',
    owner_ticket: 594,
    rule_id: 'SR-008',
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:348-454',
      'src/control/managed/supervisor-deterministic.ts:568-639',
      'src/control/managed/ticket-store.ts:171-242',
    ],
    rationale:
      '两入态下真正上限和保守局部切片会落同文案 FAILED；上限提升后这个终态不会进入现有根预算唤醒，不能把保留当前授权冒充可恢复执行。',
    fixture: supervisorBudgetBoundaryFixture,
    next_fixture:
      '对照实际、当前、可重验的授权恢复路径与继续被拒分支，保持旧租约与总预算栅栏；真实无可行策略才终结。',
  },
  {
    id: 'heartbeat-late-meaningful-progress-and-retry',
    owner_ticket: 594,
    rule_id: 'BASE-LIVENESS-FENCE',
    source_refs: [
      'src/control/managed/liveness-policy.ts:568-617',
      'src/control/managed/supervisor-deterministic.ts:287-343',
      'src/control/managed/ticket-store.ts:606-628',
    ],
    rationale:
      '扫描捕获纯心跳，当前租约提交真正 tool_use 后新扫描保留 RUNNING；旧快照仍会因为只校验租约而围栏。与无进展配对，两个围栏都拒旧写。',
    fixture: lateProgressDuringRecoveryFixture,
    next_fixture: '用锁内当前实质进展避免误围栏；真正过期仍拒旧 worker，并单独复验其预算预留释放。',
  },
  {
    id: 'terminal-cooldown-and-current-path-proof',
    owner_ticket: 594,
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    source_refs: [
      'src/control/managed/supervisor-deterministic.ts:1329-1379',
      'src/control/managed/supervisor-deterministic.ts:1549-1617',
    ],
    rationale:
      '旧无路判定与同码新原因/未来 due 隔离比较。新扫描保留新等待，旧终止扫描锁内只核原错误码，仍写 FAILED 且抹新截止；两臂均未探测远端。',
    fixture: newReasonDuringRecoveryFixture,
    next_fixture:
      '锁内按当前归因、证据、重试时间和代次重判；真实可行替代或未到期不得终结，确实无路才终结。',
  },
  {
    id: 'upgrade-aborted-drain-current-service-vs-candidate-retry',
    owner_ticket: 594,
    rule_id: 'BASE-UPGRADE-QUIESCENCE',
    source_refs: [
      'src/control/managed/runtime-upgrade-executor.ts:1082-1160',
      'src/control/managed/runtime-upgrade-executor.ts:1376-1457',
      'src/control/managed/runtime-upgrade-store.ts:254-270',
    ],
    rationale:
      '六个隔离模拟证明只有全部静止才可安装；有界中止不切换旧版本。真实旧服务健康与失败候选再次获得准入是两件事。',
    fixture: upgradeDrainFixture,
    next_fixture:
      '在独立测试中核对真正旧服务重新持锁与健康、全部应该保留的未完租约、以及同候选隔离时需要的重新授权。',
  },
  {
    id: 'supervisor-inherited-cap-terminal-recoverability',
    owner_ticket: 594,
    rule_id: 'BASE-TIANWEN-ADAPTIVE-EXHAUSTION',
    source_refs: [
      'src/control/managed/tianwen-supervisor.ts:512-570',
      'src/control/managed/tianwen-supervisor.ts:603-684',
      'src/control/managed/adaptive-rescue-policy.ts:1077-1086',
    ],
    rationale:
      '已观察继承次数达到明确上限且真实根账本仍有余量时走终态。真实根预算达到时是可复验 PAUSED；继承上限或当前政策变化后的安全恢复仍待验证。',
    fixture: inheritedRescueFixture,
    next_fixture:
      '对照真实旧阶段和在途权限、预算提升后的复验以及仍有安全替代路线；不把继承值或所有者期限误认为无路径。独立兄弟必须可运行。',
  },
  {
    id: 'technical-stage-paused-current-facts-consumers',
    owner_ticket: 594,
    rule_id: 'BASE-TECHNICAL-PAUSE',
    source_refs: [
      'src/control/managed/ticket-gates.ts:774-790',
      'src/control/managed/ticket-runtime.ts:228-283',
      'src/control/managed/ticket-runtime.ts:326-415',
      'src/control/managed/ticket-runtime.ts:723-747',
      'src/control/managed/ticket-runtime.ts:810-823',
      'src/control/managed/ticket-autonomous-cycle.ts:710-740',
    ],
    rationale:
      '固定包/工具、当前项目绑定、验证证据、脏工作区和前序 writer 有独立入场。真实批准/派发的定向返工首次阶段还会重校当前代次和决定，两类变化分别拒启动。',
    fixture: dispatchedReworkAuthorizationFixture,
    next_fixture:
      '合适证据与配置补齐、可靠继续及进程回收是不同下游问题；比较到达当前阶段的真实可继续与原权限冻结，不用拒启动代替复验。',
  },
  {
    id: 'stage-decision-real-touch-necessity',
    owner_ticket: 593,
    rule_id: 'BASE-DECISION-BINDING',
    source_refs: [
      'src/control/managed/ticket-gates.ts:1216-1271',
      'src/control/managed/ticket-gates.ts:1344-1449',
      'src/control/managed/ticket-autonomous-cycle.ts:1404-1463',
      'src/control/managed/ticket-autonomous-cycle.ts:1593-1618',
      'src/control/managed/ticket-autonomous-cycle.ts:2047-2073',
    ],
    rationale:
      '通常阶段与并行 verify 各有实际业务输入。并行同 HEAD 技术对照无请求，真正选择保留 review 并按当前请求答复才续推；重复同提交和技术抖动不能仅从 WAITING 推出问人必须。',
    fixture: parallelVerifyOwnerFixture,
    next_fixture:
      '继续分别量化技术回拨、对同提交的重复 verify 和独立业务审批的真实通知；无权限继续拒绝，修订变化仍须重新绑定。',
  },
  {
    id: 'ci-limit-validated-technical-resume',
    owner_ticket: 593,
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    source_refs: [
      'src/control/managed/check-rework.ts:785-814',
      'src/control/managed/check-rework.ts:1213-1258',
      'src/control/managed/escalation-policy.ts:1199-1223',
    ],
    rationale:
      '保守技术卡有明确轮次或切片原因。已验证纯同步可继续，但显式零 CI 轮次在同步前产生技术卡；不因此降低授权或把问人认定必要。',
    fixture: ciCauseFixture,
    next_fixture:
      '保留实际新 HEAD、当前授权与必要检验；对照合法技术推进和确需用户的业务选择，计量真实通知次数。',
  },
  {
    id: 'ci-no-path-new-fact-consumer',
    owner_ticket: 594,
    rule_id: 'BASE-CI-REWORK-NO-PATH',
    source_refs: [
      'src/control/managed/check-rework.ts:1139-1192',
      'src/control/managed/supervisor-deterministic.ts:1329-1379',
    ],
    rationale:
      '高自治多个实际原因使用相同无路径记录。验证有无当前唤醒事实，不把空 next_retry_at、撤权或根预算和技术失败混为一谈。',
    fixture: ciCauseFixture,
    next_fixture:
      '有独立新 CI/可行替代时安全改判；额度恢复符合真实有效来源时重检，撤权仍不得写；没有进展时有界并保持其他任务可续。',
  },
  {
    id: 'review-limit-owner-card-necessity',
    owner_ticket: 593,
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    source_refs: [
      'src/control/managed/pr-review-poller.ts:757-823',
      'src/control/managed/pr-review-poller.ts:959-1035',
      'src/control/managed/escalation-policy.ts:912-930',
    ],
    rationale:
      '技术轮次、内部切片和真实权限边界的等待结果可分别触发；当前统一卡片与部分轮次归因不足以证明必须询问本人。',
    fixture: postPrReviewCausesFixture,
    next_fixture:
      '在合法当前审核与更新 diff 仍绑定的条件下比较有证据技术续推和真正业务/撤权分流，并区分入队卡片与实际通知；不能放宽现行审核。',
  },
  {
    id: 'supplement-limit-current-spec-and-owner-necessity',
    owner_ticket: 593,
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    source_refs: [
      'src/control/managed/spec-supplement-sync.ts:736-834',
      'src/control/managed/pr-decision-control.ts:550-759',
    ],
    rationale:
      '同一受信正文 v5、PR 绑定、授权和初始轮次，只变配置轮次 1→2：A 当前请求等待，B 安全进入 execute 且实际只收到当前正文；当期账本摘要相同。',
    fixture: {
      file: 'src/control/managed/spec-supplement-sync.test.ts',
      selector: 'R4 正文修订跟进',
      coverage: 'paired_inputs',
    },
    next_fixture:
      '下游验证新规范落实以及当前合法复验才能交付；保留独立的真实额度、撤权、本地尝试和旧批准失效用例，不由技术轮次替代。',
  },
  {
    id: 'commit-config-current-semantic-revalidation',
    owner_ticket: 594,
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    source_refs: [
      'migrations/1000000000023_repo-commit-policy.sql:3-26',
      'src/shared/commit-policy.ts:57-106',
      'src/cli/register-repo.ts:567-633',
      'src/control/managed/action-store.ts:546-580',
    ],
    rationale:
      '同一实际仓库行：合法形状的已存无效模板被语义解析拒绝，动作绑定读取却与空配置相同；合法夹具控制读回完整规范。未发起 push/merge。',
    fixture: commitConfigBindingFixture,
    next_fixture:
      '#594 区分未配置、已存错误、合法更正，并在真实动作门保留当前身份和证据；本票只验证现有读取缺口，不实现放行或修复。',
  },
  {
    id: 'nonliteral-sql-guards',
    owner_ticket: 594,
    rule_id: 'BASE-SQL-PARSER',
    source_refs: [
      'migrations/1000000000014_action-gateway.sql:42-52',
      'migrations/1000000000015_required-checks.sql:67-147',
      'migrations/1000000000019_authorization-lifecycle.sql:38-125',
      'migrations/1000000000023_repo-commit-policy.sql:3-26',
      'migrations/1000000000037_merge-commit-templates.sql:7-17',
      'migrations/1000000000041_merged-status-guard.sql:6-29',
      'migrations/1000000000043_contract-retired-tables.sql:16-200',
      'migrations/1000000000047_merge-queue-and-base-sha.sql:8-43',
      'src/control/managed/action-gateway.ts:163-176',
      'src/control/managed/action-store.ts:802-939',
      'src/control/managed/check-store.ts:197-255',
      'src/control/managed/workflow-store.ts:229-245',
      'src/control/managed/workflow-store.ts:745-779',
    ],
    rationale:
      '活跃 SQL 的 INSERT/FK/终态和有限重观察分别绑定现有夹具。真实许可汇合多个子条件，epoch、期限、当前任务代次、决定失效各有单因子对照；模板化全局认领有同截止前后的实际入口和独立健康仓。',
    fixture: permitExpiryFixture,
    next_fixture:
      '保留精确权限和证据边界。所有授权版本与引用组合、其它状态/匿名约束的变体及最终多角色因果不能沿用这组结果；实际已测 INSERT/FK/元组不重复算作未观测。',
  },
]
