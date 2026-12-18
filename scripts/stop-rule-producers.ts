/** #589：非字面停机条件按生产者登记，状态/数据库回执仍由分支表单独归类。 */
interface StopProducerGuardLocation {
  readonly file: string
  readonly symbol: string
}

export interface StopProducerSqlGuard extends StopProducerGuardLocation {
  readonly kind: 'sql_check_term' | 'ts_query_term'
  readonly guard_id: `sql-guard-v1:${string}`
  readonly term: string
}

export interface StopProducerTsTerm extends StopProducerGuardLocation {
  readonly kind: 'ts_if_term'
  readonly local_const?: string
  readonly guard_id: `guard-term-v1:${string}`
  readonly term: string
}

export type StopProducerGuard =
  | StopProducerSqlGuard
  | StopProducerTsTerm
  | (StopProducerGuardLocation & {
      readonly kind: 'ts_if'
      readonly guard_id: `guard-v1:${string}`
    })
  | (StopProducerGuardLocation & {
      readonly kind: 'ts_return'
      readonly guard_id: `guard-return-v1:${string}`
    })

type FixtureCoverage = 'paired_inputs' | 'directional_control' | 'baseline_characterization'

export interface StopRuleFixture {
  readonly file: `${string}.test.ts`
  readonly selector: string
  readonly coverage: FixtureCoverage
}

interface StopRuleProducer {
  readonly producer_id: string
  readonly rule_id: string
  readonly classification: 'hard' | 'soft'
  readonly owner_ticket: number
  readonly rationale: string
  readonly recheck: string
  readonly guards: readonly [StopProducerGuard, ...StopProducerGuard[]]
  readonly fixtures: readonly [StopRuleFixture, ...StopRuleFixture[]]
}

const shared = 'src/shared/redline-policy.ts'
const merge = 'src/control/managed/merge-controller.ts'
const gateway = 'src/control/managed/action-gateway.ts'
const mergeTest = 'src/control/managed/merge-gateway.test.ts'
const redlineTest = 'src/shared/redline-policy.test.ts'

function guard(file: string, symbol: string, fingerprint: string): StopProducerGuard {
  return { kind: 'ts_if', file, symbol, guard_id: `guard-v1:${fingerprint}` }
}

function returnGuard(file: string, symbol: string, fingerprint: string): StopProducerGuard {
  return { kind: 'ts_return', file, symbol, guard_id: `guard-return-v1:${fingerprint}` }
}

function tsTerm(
  file: string,
  symbol: string,
  term: string,
  fingerprint: string,
  localConst?: string,
): StopProducerGuard {
  return {
    kind: 'ts_if_term',
    file,
    symbol,
    term,
    ...(localConst === undefined ? {} : { local_const: localConst }),
    guard_id: `guard-term-v1:${fingerprint}`,
  }
}

function sqlGuard(
  kind: StopProducerSqlGuard['kind'],
  file: string,
  symbol: string,
  term: string,
  fingerprint: string,
): StopProducerSqlGuard {
  return { kind, file, symbol, term, guard_id: `sql-guard-v1:${fingerprint}` }
}

function fixture(
  file: StopRuleFixture['file'],
  selector: string,
  coverage: FixtureCoverage,
): StopRuleFixture {
  return { file, selector, coverage }
}

export function stopRuleFixtureArgv({ file, selector }: StopRuleFixture) {
  return [
    'pnpm',
    'run',
    'check:isolated',
    '--',
    'pnpm',
    'exec',
    'vitest',
    'run',
    file,
    '-t',
    selector,
  ] as const
}

/** 只绑定当前源码和可执行夹具入口；不记录实际运行通过、消融结论或 CI 状态。 */
const mergeGovernanceProducers = [
  {
    producer_id: 'GOV-PROTECTED-PATH',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 590,
    rationale: '命中现行受保护路径阻止无人工的自动合并。不是数量门禁，也不是一次额外的所有者触达。',
    recheck: '按当前 PR 及 HEAD 核实范围与现行授权，不复用旧决议。',
    guards: [
      guard(
        shared,
        'evaluateRedline',
        '8363d96999253034525108a2ac67aa161dfe304f6645cc1787fd0bfe82026485',
      ),
    ],
    fixtures: [
      fixture(
        redlineTest,
        'evaluateRedline 正确判定默认红线、文件数超限与显式清空场景',
        'paired_inputs',
      ),
      fixture(mergeTest, '命中默认 protected_paths 时降级', 'directional_control'),
    ],
  },
  {
    producer_id: 'GOV-MAX-AUTOMERGE-FILES',
    rule_id: 'SR-012',
    classification: 'soft',
    owner_ticket: 590,
    rationale:
      '改动文件数超过正的配置阈值触发策略；阈值不是授权本身，也不能忽略所有者现行的明确设置。',
    recheck: '新候选或现行配置改变时重算；比较同授权下的拆分及证据，不能越过受保护路径。',
    guards: [
      guard(
        shared,
        'evaluateRedline',
        'f4163c72441d5df39ab2228b7309c96285bc8473480d3afebc2fbfe41bf269e3',
      ),
    ],
    fixtures: [
      fixture(
        redlineTest,
        'evaluateRedline 正确判定默认红线、文件数超限与显式清空场景',
        'paired_inputs',
      ),
      fixture(mergeTest, '改动文件数超过 max_auto_merge_files 上限时降级', 'directional_control'),
    ],
  },
  {
    producer_id: 'GOV-INDEPENDENT-REVIEW',
    rule_id: 'SR-013',
    classification: 'hard',
    owner_ticket: 590,
    rationale:
      '合并网关需要与当前 HEAD、diff、意图摘要绑定的有效独立评审，且不能有未关闭 finding。原样候选的阶段状态不是此证据。',
    recheck: '重新执行独立评审并重绑定当前候选，不接受旧 HEAD 或无效摘要。',
    guards: [
      guard(
        merge,
        'findQualifyingReviewStage',
        'f032bd15bfc27886b6b7906068d220010b2ec3c986b40a984f72d4afb0117af4',
      ),
      guard(
        merge,
        'findQualifyingReviewStage',
        'd7798a0a54d51a75c248b3f9a0d2e4e348dbea11bb588f8cd8f6e6fbee5db4f1',
      ),
      guard(
        merge,
        'findQualifyingReviewStage',
        'ecb77a54f7317eb3155ad0becff36eee3bfac489e9ec8510fbdeaf1f5d7ea801',
      ),
      guard(
        merge,
        'findQualifyingReviewStage',
        'b7b824770b7cc35d7430c01650d1ab4696d7015489697ed0d19d1f727b2bfeba',
      ),
      guard(
        merge,
        'findQualifyingReviewStage',
        '53d463a048c9bc82765a8d0379b7baa2b071e2a49b66c282fcf76823ac0fd397',
      ),
      guard(
        merge,
        'findQualifyingReviewStage',
        '1c53162f55b27f1402f9ed4aeb3f3ab18742e1106868e37681a14ff48c6b2007',
      ),
      guard(
        gateway,
        'validateMergeIntentEvidence',
        'a2fac77976b124781b6e6a7a282d2f564be01199a3911a1f5c5ce6c70da11e78',
      ),
    ],
    fixtures: [
      fixture(mergeTest, '未命中红线且异构独立 review 通过后', 'directional_control'),
      fixture(mergeTest, '独立 review 的当前提交绑定不能沿用至另一提交', 'paired_inputs'),
    ],
  },
  {
    producer_id: 'GOV-ELEVATED-CAPABILITY',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 590,
    rationale:
      '高自治的敏感变更在没有启用加强评审配置时主动降级，即使普通 protected_paths 没有命中。声明 profile 不等同可用或评审通过。',
    recheck: '同一变更有效配置修正后进入加强评审，仍需独立当前证据。',
    guards: [
      guard(
        shared,
        'evaluateMergeGovernance',
        'f1ae81123e3a07914acb2735b9e26dde91de655fcc77ab3e7fb459830adb87a9',
      ),
    ],
    fixtures: [
      fixture(
        redlineTest,
        'resolveHighAutonomySensitiveGovernance 与 evaluateMergeGovernance 强制保护高自治敏感代码路径',
        'paired_inputs',
      ),
      fixture(mergeTest, '同一敏感变更区分未配置、加审不可用与当前加审通过', 'paired_inputs'),
    ],
  },
  {
    producer_id: 'GOV-ELEVATED-EVIDENCE',
    rule_id: 'SR-013',
    classification: 'hard',
    owner_ticket: 590,
    rationale:
      '启用加强评审时核对当前 HEAD、diff、profile、关闭 finding 及遍数；与未配置 profile 的规则不同。',
    recheck: '补齐现行绑定的加强评审证据后重入；现行配置变更后不得沿用旧许可。',
    guards: [
      guard(
        merge,
        'verifyElevatedReviewGate',
        'a458df1da5685f850742eab30ae3ff8a894febad5422e1707f212492da8f0da3',
      ),
      guard(
        merge,
        'verifyElevatedReviewGate',
        '809cac3d234c8e870de3b586a4356d7f980925c494ea6709ce3a5e8c6e37dbfa',
      ),
      guard(
        merge,
        'verifyElevatedReviewGate',
        'd4f6965103ba0e82baebc787f980504f47e8e06105b5db76eb5040c5eff99592',
      ),
      guard(
        gateway,
        'validateMergeIntentEvidence',
        '70b59f1062a5737791557d55977fd73ae13390af6fc1576ab2588bf78e68e9a9',
      ),
    ],
    fixtures: [
      fixture(mergeTest, '同一敏感变更区分未配置、加审不可用与当前加审通过', 'paired_inputs'),
      fixture(mergeTest, '签发 ExecutionPermit 前重读仓库配置', 'directional_control'),
    ],
  },
  {
    producer_id: 'GOV-COMMIT-TEMPLATE-REPAIR',
    rule_id: 'SR-012',
    classification: 'soft',
    owner_ticket: 590,
    rationale:
      '提交模板或规范渲染不合法可改用可信输入重渲染，但现有路径会暂停或失败，且不允许编造身份或来源。',
    recheck: '以合法现行模板、新候选及绑定证据重验；尚未证明自动修复和唤醒。',
    guards: [
      guard(
        gateway,
        'validateMergeIntentEvidence',
        '5d6bcba3c54099af5d425a8dfa0afb3805b997ea450f60ad3e14800fbbfa58f1',
      ),
      guard(
        gateway,
        'executeMergeClaim',
        '376020d25f104736997b2d7781684d7a93c59c4c832c75b8c6e7ac4e7414ef02',
      ),
    ],
    fixtures: [
      fixture(
        'src/control/managed/commit-policy-managed.test.ts',
        'merge_pr 合前模板或 commit_message_check 校验失败',
        'directional_control',
      ),
      fixture(
        'src/control/managed/commit-policy-managed.test.ts',
        '合入时按模板渲染 commitTitle 与 commitMessage',
        'directional_control',
      ),
    ],
  },
] as const satisfies readonly StopRuleProducer[]

export const checkTimeoutFixture = fixture(
  'src/control/managed/head-drift.test.ts',
  '同一时限到期，监督代次栅栏',
  'paired_inputs',
)

export const requiredChecksShapeFixture = fixture(
  'src/control/managed/action-authorization.test.ts',
  '基线：required checks 的数组契约和并集上限可分别验证',
  'paired_inputs',
)

const checkProducers = [
  {
    producer_id: 'CHECK-SUPERVISOR-TIMEOUT-WINDOW',
    rule_id: 'SR-010',
    classification: 'soft',
    owner_ticket: 592,
    rationale:
      '无活租约且检查窗口实际到期时，监督器结束当前检查。首次观测前和 CHECKING 各有不同后继，均不表示外部检查失败或撤权。',
    recheck: '识别实际后继、当前 HEAD 与代次；重新观测需要当前绑定，不把过期事实当作必然要问人。',
    guards: [
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '71924ed5cab7b641869853264ae521c828a20a0ac4e154fcf2368c742e7ecef3',
      ),
    ],
    fixtures: [checkTimeoutFixture],
  },
  {
    producer_id: 'CHECK-RECOVERY-CURRENT-PERMIT',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 592,
    rationale:
      '仅接受与当前任务代次、目标仓库和基线匹配的已消费许可；授权仍有效不能让旧代次重新有效。',
    recheck: '恢复必须取得当前事实和合法绑定；旧许可维持被拒。',
    guards: [
      sqlGuard(
        'ts_query_term',
        'src/control/managed/check-store.ts',
        'checkAuthorizationAvailable',
        'p.task_control_generation=$3',
        'df8ef3f4dfff7ec575c3359b2e8b7997d1b350ce66162c2cc70c041bc5dc2d67',
      ),
    ],
    fixtures: [checkTimeoutFixture],
  },
  {
    producer_id: 'CHECK-RECOVERY-ACTIVE-POLICY',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 592,
    rationale: '相同代次也必须仍由现行委托授权；撤销、过期或被替代后不据旧许可执行。',
    recheck: '按当前授权条目和有效期限重新判定；不能以技术恢复代替必须的许可。',
    guards: [
      sqlGuard(
        'ts_query_term',
        'src/control/managed/check-store.ts',
        'checkAuthorizationAvailable',
        'managed_action_policy_available(p.authorization_id,p.project_id,p.authorization_version,$2)',
        '2e3930496eb8425c54daf6d718db13e49fa15d25a0c0a547b446928db264c5ca',
      ),
    ],
    fixtures: [checkTimeoutFixture],
  },
  {
    producer_id: 'CHECK-REOBSERVE-ALLOWANCE',
    rule_id: 'SR-010',
    classification: 'soft',
    owner_ticket: 593,
    rationale:
      '授权和绑定仍有效时首轮重观测可自动重启。用尽选择后，保守模式触发当前请求，高自治另行冷却。不是所有者预算或失去授权。',
    recheck: '按现行策略对照同一 HEAD 新证据；尚未证明保守模式下所有技术请求确需本人答复。',
    guards: [
      guard(
        'src/control/managed/check-rework.ts',
        'recoverFailedPrChecks',
        '2d2029465bfaffe7054e71b9c66370b74af87095dc77ffdbfa33fa5dc0086f5d',
      ),
      guard(
        'src/control/managed/check-rework.ts',
        'recoverFailedPrChecks',
        '75104fa040d811b0a1ab84bcc7b21cdfc2be8b81f707309bcca5b7c59b915dfa',
      ),
    ],
    fixtures: [checkTimeoutFixture],
  },
  {
    producer_id: 'CHECK-PERMIT-ARRAY-SHAPE',
    rule_id: 'BASE-CHECK-SHAPE',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '数据库许可的 required_checks 必须是数组；形状约束与条目个数相互独立。',
    recheck: '仅接受符合当前许可契约的输入；不将非数组解释成无必需检查。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000015_required-checks.sql',
        'managed_execution_permit_required_checks_shape',
        "jsonb_typeof(required_checks) = 'array'",
        '70537b1b5ea8265dea2aa05a8dff9d828d154f00fa85daee71fa98e6b579f126',
      ),
    ],
    fixtures: [requiredChecksShapeFixture],
  },
  {
    producer_id: 'CHECK-PERMIT-AGGREGATE-CAP',
    rule_id: 'BASE-CHECK-SHAPE',
    classification: 'soft',
    owner_ticket: 594,
    rationale:
      'TS 行动准入与 SQL 许可限制去重并集不超过 16。它与数组形状、委托策略每条输入上限和真实检查齐备性不同。',
    recheck: '仅在隔离夹具对照界限；第 17 条是合法配置事实时，缺少其成功不能 READY。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000015_required-checks.sql',
        'managed_execution_permit_required_checks_shape',
        'jsonb_array_length(required_checks) <= 16',
        '4160215b875b1bea3e7b6d96335ddbcc0b3da4a1d8fbf1d2047e212841067dd6',
      ),
      guard(
        'src/control/managed/action-authorization.ts',
        'authorizeAction',
        '73a43e7eb31cb634bde79fa87c36f2cc3748c1fc8f824ac726159e9d47ef50aa',
      ),
    ],
    fixtures: [requiredChecksShapeFixture],
  },
] as const satisfies readonly StopRuleProducer[]

export const missingCheckLinkFixture = fixture(
  'src/control/managed/liveness.test.ts',
  '缺少检查目标的宽限期',
  'paired_inputs',
)

export const orphanDecisionFixture = fixture(
  'src/control/managed/liveness.test.ts',
  '孤立决策指针不冒充有效人审',
  'paired_inputs',
)

const livenessProducers = [
  {
    producer_id: 'CHECK-MISSING-LINK-GRACE',
    rule_id: 'BASE-MISSING-CHECK-TARGET',
    classification: 'soft',
    owner_ticket: 592,
    rationale:
      '检查态未关联目标且过宽限才暂停。限时是策略；不把缺证、存在待查目标或后补目标当作已通过检查。',
    recheck: '尝试安全重绑定后必须重新核实当前 HEAD 与真实检查；孤立 PAUSED 没有已证实的专用唤醒。',
    guards: [
      guard(
        'src/control/managed/liveness-policy.ts',
        'evaluateTicketLiveness',
        '210ca48613c198260d6282402ecf8669b5e820c8c44084baf87381a565240354',
      ),
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '366e2600ef64e883d08843aaa07765a410297d8933e3e5b7490177ab2881a031',
      ),
    ],
    fixtures: [missingCheckLinkFixture],
  },
  {
    producer_id: 'DECISION-ORPHAN-NO-RUNNER',
    rule_id: 'BASE-ORPHAN-DECISION',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '执行监督没有诊断入口、WAITING_HUMAN 无可用请求时，转为技术暂停而非假装用户在决定。',
    recheck:
      '证明恢复能力与当前待答绑定，已落库的明确拒绝不返回 READY。真实待答不能由孤立分支清掉。',
    guards: [
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        'ccc8a75bae61708752fc31e869cdbbe4dbe4c8a0a152545551eb33502bda90ee',
      ),
    ],
    fixtures: [orphanDecisionFixture],
  },
] as const satisfies readonly StopRuleProducer[]

export const gatewaySameHeadFixture = fixture(
  'src/control/managed/action-gateway.test.ts',
  'push 冲突后当前远端同头',
  'paired_inputs',
)

export const orphanGatewayReceiptFixture = fixture(
  'src/control/managed/action-gateway.test.ts',
  '孤立网关按真实回执',
  'paired_inputs',
)

export const uncertainSelectionFixture = fixture(
  'src/control/managed/action-gateway.test.ts',
  'UNCERTAIN 选窗配对',
  'paired_inputs',
)

const gatewayProducers = [
  {
    producer_id: 'GATEWAY-FAILED-SAME-HEAD-FALLBACK',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'soft',
    owner_ticket: 592,
    rationale:
      'push 报确定冲突并重读当前头未变，才回退技术暂停；该写入须在锁内证实任务仍等待网关。',
    recheck: '旧失败不是新动作的许可或远端成功。人工暂停优先，合并调用方及新授权下可续入口另验。',
    guards: [
      guard(
        'src/control/managed/action-gateway.ts',
        'executeClaim',
        '1e666e5fc07eef4f9624c01308ca157a4fad1c99e37708c80f2817bb74f10f75',
      ),
      guard(
        'src/control/managed/action-gateway.ts',
        'pauseGatewayTaskFallback',
        '7186b7bb51db6209ca997bda61ed92b7e54bd9328f5b221def6ffa584294246f',
      ),
    ],
    fixtures: [gatewaySameHeadFixture],
  },
  {
    producer_id: 'GATEWAY-ORPHAN-NO-INFLIGHT',
    rule_id: 'BASE-ORPHANED-GATEWAY',
    classification: 'soft',
    owner_ticket: 592,
    rationale:
      '无在途动作过宽限后尝试根据已结算回执补齐投影；不存在成功回执则暂停，不重复外部动作。',
    recheck: '校验当前可用的绑定、许可和实际回执；历史目标不能代表本次 HEAD，合并分支另验。',
    guards: [
      guard(
        'src/control/managed/liveness-policy.ts',
        'evaluateTicketLiveness',
        '1ac0741ef39cf41f9a502dec44a40f23b3661892dbdebe53e5e742593bfbd0e8',
      ),
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '9d897ef9093394c97692ed5b454312448a4bf38bab020255cc22f9fbbe1ce8a8',
      ),
    ],
    fixtures: [orphanGatewayReceiptFixture],
  },
] as const satisfies readonly StopRuleProducer[]

export const supervisorBudgetBoundaryFixture = fixture(
  'src/control/managed/liveness.test.ts',
  '监督结算独立区分局部切片、明确根预算与旧租约',
  'paired_inputs',
)

export const heartbeatFenceFixture = fixture(
  'src/control/managed/liveness.test.ts',
  '心跳策略与当前租约写入栅栏分开',
  'paired_inputs',
)

const supervisorProducers = [
  {
    producer_id: 'SUPERVISOR-SLICE-POSTURE',
    rule_id: 'SR-008',
    classification: 'soft',
    owner_ticket: 594,
    rationale:
      '相同局部尝试切片在保守和高自治适用不同处置；旧 RUNNING 需结算租约，READY 不伪造旧执行。',
    recheck: '先以现行根预算与真实可行策略判断，不能因局部计数把合法替代变成终态。',
    guards: [
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        'f25c34c517ddf68bca6550153cf632848fc744496320a0f86c5c98a27d4821a2',
      ),
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '3120bc8bf5af9790f7ab9cc284d9a1c0530ca9c3648f0b526d518b2128e8d8d3',
      ),
    ],
    fixtures: [supervisorBudgetBoundaryFixture],
  },
  {
    producer_id: 'SUPERVISOR-CURRENT-EXPLICIT-ATTEMPT-CAP',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 594,
    rationale:
      '现行所有者明确尝试上限在实际用完时必须阻止继续派发；截止和终态选择并不是这条权限底线。',
    recheck:
      '新授权要按当前消费重算，不得沿用旧恢复许可；监督器 FAILED 后现有预算提高扫描并不会复活。',
    guards: [
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '80d4e497034bb494a87e6c47d5fcf65615cc67b1191d150db54a1fe5687bb2e4',
      ),
      guard(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        '482eaf3c818ad1ec69d82c4d4b182ae05679c15a2e088d2837cf33913e7b2717',
      ),
    ],
    fixtures: [supervisorBudgetBoundaryFixture],
  },
  {
    producer_id: 'SUPERVISOR-MEANINGFUL-PROGRESS-WINDOW',
    rule_id: 'BASE-LIVENESS-FENCE',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '仅纯心跳不算推进，达到阈值才围栏；当前有可观察实质进展的同类租约不应被抢占。',
    recheck: '用当前事实复核进展时间和值得保留的任务；不能把过期快照直接当作持续失联。',
    guards: [
      guard(
        'src/control/managed/liveness-policy.ts',
        'runningTicketLiveness',
        'dfffadc2c25643c6bb0c1c33ca8ae2118ae7236c645f0bdee83362e11a53f257',
      ),
    ],
    fixtures: [heartbeatFenceFixture],
  },
  {
    producer_id: 'MODEL-CALL-CALIBRATED-SILENCE',
    rule_id: 'BASE-LIVENESS-FENCE',
    classification: 'soft',
    owner_ticket: 626,
    rationale: '仅可信原生流、足量同类样本、过本次静默期限才撤回该调用，不推断厂商挂死。',
    recheck: '当前代次/阶段/租约再确认；新输出、会话切换、撤销或不透明均不得终止其他活跃执行。',
    guards: [
      guard(
        'src/control/managed/model-call-liveness.ts',
        'observedStageWorker',
        'c5dab3b7b2ec89b187031f8d2a61eebf088d927c2bf5fca7b3950d3349029f43',
      ),
    ],
    fixtures: [
      fixture(
        'src/control/managed/model-call-liveness.test.ts',
        '迟到的静默复核、已撤销租约以及冷启动',
        'paired_inputs',
      ),
      fixture(
        'src/control/managed/model-call-liveness.test.ts',
        '并发调用：只收回已校准且仍持本次身份的静默执行',
        'paired_inputs',
      ),
    ],
  },
  {
    producer_id: 'TICKET-WRITE-CURRENT-LEASE-AND-GENERATION',
    rule_id: 'BASE-LIVENESS-FENCE',
    classification: 'hard',
    owner_ticket: 594,
    rationale: 'Worker 落库前必须仍是本任务 RUNNING、同 token/代次且租约未到期；与停机阈值无关。',
    recheck: '新合法 worker 的认领和状态绑定独立验证，旧回调永远不借新状态续写。',
    guards: [
      sqlGuard(
        'ts_query_term',
        'src/control/managed/ticket-store.ts',
        'withManagedTicketClaim',
        'control_generation=$3',
        '57a611e2449a67fcd3b59e0fb8c8384bb1707ffd465d1af0aa7027f1bbb7ea7c',
      ),
    ],
    fixtures: [heartbeatFenceFixture],
  },
] as const satisfies readonly StopRuleProducer[]

export const nonBusinessExitFixture = fixture(
  'src/control/managed/liveness.test.ts',
  '非业务冷却时点不等同有证据的无路可走',
  'paired_inputs',
)

export const upgradeDrainFixture = fixture(
  'src/control/managed/runtime-upgrade-lifecycle.test.ts',
  '排空截止不能代替升级静止事实',
  'paired_inputs',
)

const terminalPolicyProducers = [
  {
    producer_id: 'NONBUSINESS-RECORDED-NO-PATH',
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '被登记为无可行路径会立即终结；记录本身并非已经证明不可解或无授权的充分事实。',
    recheck: '保存证据日期、原始原因与当前合法替代，过期推断不可凭文字替代当前验证。',
    guards: [
      tsTerm(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        "nonExit.attribution === 'no_feasible_path'",
        '5101c2feceeb58c73821d36d76eafe309f7da774cbe597227a4bf8522cdb787d',
      ),
    ],
    fixtures: [nonBusinessExitFixture],
  },
  {
    producer_id: 'NONBUSINESS-DUE-RETRY-CAP',
    rule_id: 'BASE-NONBUSINESS-TERMINAL',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '冷却截止和次数上限触发技术退出，独立于无可行路径、有效授权和真实远端状态。',
    recheck: '维护当前 due、有效 recheck 与有界重试，单靠时间不能例证真实不可解。',
    guards: [
      tsTerm(
        'src/control/managed/supervisor-deterministic.ts',
        'tryDeterministicRecovery',
        'nonExit.next_retry_at !== null && retryDue && nonExit.cooldown_attempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES',
        'df7adf657639f94ce34054fc23e601f8e0cbcb0a9cb921085664b4443bdc70ae',
      ),
    ],
    fixtures: [nonBusinessExitFixture],
  },
  {
    producer_id: 'UPGRADE-CURRENT-SERVICE-QUIESCENCE',
    rule_id: 'BASE-UPGRADE-QUIESCENCE',
    classification: 'hard',
    owner_ticket: 594,
    rationale:
      '切换前核实服务锁、ticket、workflow、在执行 outbox 与适用单元状态，无一项被超时替代。',
    recheck: '只在当前真实静止时继续；不能盲清 lease 或跳过仍收尾的 systemd 单元。',
    guards: [
      guard(
        'src/control/managed/runtime-upgrade-executor.ts',
        'executeRuntimeUpgradeRun',
        'fda7a79c39e88cabc4729e3db574a1c1bf2aeeaed87089e571bf88acfdcb3b29',
      ),
      guard(
        'src/control/managed/runtime-upgrade-executor.ts',
        'executeRuntimeUpgradeRun',
        'dc6ce66e14991d7d95338e713679aea3e346b3d3eec48c7b8e4233865775d004',
      ),
    ],
    fixtures: [upgradeDrainFixture],
  },
  {
    producer_id: 'UPGRADE-BOUNDED-DRAIN-NO-SWITCH',
    rule_id: 'BASE-UPGRADE-QUIESCENCE',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '等待时间到而未静止时取消这次升级并保留旧版本；等待多久不是授权或静止证明。',
    recheck: '区分后续旧服务自愈和同失败升级重新准入；现行候选与新授权要单独验证。',
    guards: [
      guard(
        'src/control/managed/runtime-upgrade-executor.ts',
        'executeRuntimeUpgradeRun',
        'c099b6675b64cd69527a9209a6429e96c814de7656cc112e5036ad0e5accb6b0',
      ),
    ],
    fixtures: [upgradeDrainFixture],
  },
] as const satisfies readonly StopRuleProducer[]

export const commitConfigBindingFixture = fixture(
  'src/control/managed/commit-policy-managed.test.ts',
  '提交配置的实际 SQL 形状和数目限制分开',
  'paired_inputs',
)

const commitConfigProducers = [
  {
    producer_id: 'COMMIT-INPUT-AUTHOR-SHAPE',
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '作者输入须匹配存储格式；实际提交属于当前允许身份需要独立证据。',
    recheck: '提交与登记身份另比对；不能把输入可保存当身份已验证。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000023_repo-commit-policy.sql',
        'repo_commit_author_valid',
        "commit_author ~ '^[^<>\\r\\n]+ <[^<>[:space:]@]+@[^<>[:space:]@]+>$'",
        '6a1a89e2566dd97a7084c08e27350469be7842017ae8db9d63d221299317889a',
      ),
    ],
    fixtures: [commitConfigBindingFixture],
  },
  {
    producer_id: 'COMMIT-INPUT-AUTHOR-LENGTH',
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '当前作者字段 320 字符上限为配置兼容约束；和身份授权、格式不互换。',
    recheck: '有效完整身份重验，不通过截断或猜测重建。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000023_repo-commit-policy.sql',
        'repo_commit_author_valid',
        'length(commit_author) <= 320',
        'a93772e67c847274195e969f83a2dd29867ac921c3fe02934673cfa2f8873e91',
      ),
    ],
    fixtures: [commitConfigBindingFixture],
  },
  {
    producer_id: 'COMMIT-INPUT-TEMPLATE-LINE',
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '显式 header 模板只能单行；不证明模板语义有效或当前 HEAD 可交付。',
    recheck: '合法单行与当前模板变量按整体重验。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000023_repo-commit-policy.sql',
        'repo_commit_template_valid',
        "commit_message_template !~ '[\\r\\n]'",
        '6ee7fec2c26998143f34097ba061378f4fd4ab47472466574764c5281e306125',
      ),
    ],
    fixtures: [commitConfigBindingFixture],
  },
  {
    producer_id: 'COMMIT-INPUT-TEMPLATE-LENGTH',
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '当前 header 模板长度为 1..100，是兼容约束，不是 trusted author 或当前审核。',
    recheck: '修正配置重新验证，不用截断标题或省略必须的变量。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000023_repo-commit-policy.sql',
        'repo_commit_template_valid',
        'length(commit_message_template) BETWEEN 1 AND 100',
        '7331e19ea9337b1decd3021d8bbcda641235365a1155bf0d7b33f108cb969178',
      ),
    ],
    fixtures: [commitConfigBindingFixture],
  },
  {
    producer_id: 'COMMIT-INPUT-TEMPLATE-SOURCES',
    rule_id: 'BASE-COMMIT-INPUT-CONFIG',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '显式模板要求已定义 types/scopes，两清单的值域正确性和运行证据仍须校验。',
    recheck: '仅存储合法值域和语义有效的当前模板，区分明确退出和无法读懂旧配置。',
    guards: [
      sqlGuard(
        'sql_check_term',
        'migrations/1000000000023_repo-commit-policy.sql',
        'repo_commit_template_valid',
        'commit_types IS NOT NULL AND commit_scopes IS NOT NULL',
        '2c5042393fe8929035822958b66080d8a50ed5d7c8b04fa7fde0af56a00ca325',
      ),
    ],
    fixtures: [commitConfigBindingFixture],
  },
] as const satisfies readonly StopRuleProducer[]

// 同源和写操作目的地属于一个传输绑定边界，不是合并降级的生产者。
const reviewPoller = 'src/control/managed/pr-review-poller.ts'
const reviewSymbol = 'pollManagedPrReviewReworkDetailedOnce'
const supplementSync = 'src/control/managed/spec-supplement-sync.ts'
const supplementSymbol = 'applySingleSpecSupplement'
const reviewCapsFixture = fixture(
  'src/control/managed/pr-review-poller.test.ts',
  '达到 maxRounds 上限与其他外部 review 原因各自归档',
  'paired_inputs',
)
const supplementCapsFixture = fixture(
  'src/control/managed/spec-supplement-sync.test.ts',
  '已有规范限制请求只追加有效提醒',
  'paired_inputs',
)
const reviewBudgetCall = tsTerm(
  reviewPoller,
  reviewSymbol,
  'budgetVerdict.allowed',
  '344d3603057607073c2ea3e9d03081392ab7d78f1654fef1d966e5a65988994d',
  'canRework',
)
const supplementBudgetCall = tsTerm(
  supplementSync,
  supplementSymbol,
  '!budgetVerdict.allowed',
  'd37e31b27e10c60a154961ed456c0839cda85528d4486fadc49eff17c47bb5fe',
)

const postPrReworkProducers = [
  {
    producer_id: 'PR-REVIEW-CONFIGURED-ROUNDS',
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '受信当前外审在有界模式下被轮次上限挡住，与切片和所有者硬额度分离。',
    recheck: '保留当前 review/HEAD 门禁，比较安全续推与默认轮次；文案不能充当真实原因。',
    guards: [
      tsTerm(
        reviewPoller,
        reviewSymbol,
        'currentRound < deps.reviewRework.maxRounds',
        'eaf758928390a5d7ce19a763903b2aa7b02f1cacb760915921144b68825288d1',
        'canRework',
      ),
    ],
    fixtures: [reviewCapsFixture],
  },
  {
    producer_id: 'PR-REVIEW-LOCAL-ATTEMPTS',
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    classification: 'soft',
    owner_ticket: 593,
    rationale:
      '有界模式检查本地切片；high_autonomy 无限高自治下按根预算扩展切片，不再把本地尝试错当停机上限。',
    recheck: '验证现行授权下的安全替代策略；不把内部切片冒充所有者的总预算。',
    guards: [
      tsTerm(
        reviewPoller,
        reviewSymbol,
        'currentRound < deps.reviewRework.maxRounds && task.attempts < task.max_attempts',
        '9e4f0781890b57bce225c10db1686ed80ed4c4b9fa3d746e8e417e8348197eab',
        'canRework',
      ),
    ],
    fixtures: [reviewCapsFixture],
  },
  {
    producer_id: 'PR-REVIEW-NO-NEW-PROGRESS',
    rule_id: 'BASE-PR-REVIEW-LIMIT',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '高自治工作流比较外审和现行 diff 的实质进展；不是保护分支或外部审核资格本身。',
    recheck: '消除重复反馈循环，不降低受信外审和当前 diff 绑定要求；真正新进展应重新评估。',
    guards: [
      tsTerm(
        reviewPoller,
        reviewSymbol,
        'progressVerdict?.progressed ?? false',
        '567131d0f7d6d123691c34ebd6870efb842e3998bba1afb75e0aa8b8c42d67d5',
        'canRework',
      ),
    ],
    fixtures: [
      fixture(
        'src/control/managed/pr-review-poller.test.ts',
        '重复同意见或回滚 diff',
        'paired_inputs',
      ),
    ],
  },
  {
    producer_id: 'SPEC-SUPPLEMENT-CONFIGURED-ROUNDS',
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '非无限高自治的轮次属于配置，不同于本地尝试和真实的所有者预算。',
    recheck: '重新评估受信规范账本、有效权限和同一工作版本；不以旧规范完成当期验收。',
    guards: [
      tsTerm(
        supplementSync,
        supplementSymbol,
        '!input.highAutonomyUnlimited && currentRound >= input.maxRounds',
        '4cc2aae85b86186eb3321205ec5920cff6d33db5e4f8e9c1959e3bc389f4679d',
        'exceedsRounds',
      ),
    ],
    fixtures: [supplementCapsFixture],
  },
  {
    producer_id: 'SPEC-SUPPLEMENT-LOCAL-ATTEMPTS',
    rule_id: 'BASE-SPEC-SUPPLEMENT-LIMIT',
    classification: 'soft',
    owner_ticket: 593,
    rationale:
      '仅非无限高自治的保守切片上限触发本地停止；highAutonomyUnlimited 下扩展切片继续返工并令旧检查失效。',
    recheck: '比较独立技法/新切片、当前规范和复验；保留完整原文证据与旧检查失效。',
    guards: [
      tsTerm(
        supplementSync,
        supplementSymbol,
        '!input.highAutonomyUnlimited && lockedTask.attempts >= lockedTask.max_attempts',
        'a8dcd329b622c666ac97d5dec4181a619bf72084038e9c29c320862a20840eda',
        'exceedsAttempts',
      ),
    ],
    fixtures: [supplementCapsFixture],
  },
  {
    producer_id: 'POST-PR-OWNER-BUDGET',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '实际显式根预算由当前主体设置。超限不得继续派发，也不能被软轮次或同名文案替代。',
    recheck: '依真实来源确认当前明确授权额度；不得凭修改本地轮次解除。',
    guards: [
      reviewBudgetCall,
      supplementBudgetCall,
      tsTerm(
        'src/control/managed/rework-progress.ts',
        'checkHighAutonomyRootBudgetInTx',
        'evaluateOwnerBudgetGate(caps, usage, input.now)',
        'fb5231ad003f229fa30dc059c800881a92c35c6de891a890b0b36409262e2529',
        'gate',
      ),
    ],
    fixtures: [reviewCapsFixture, supplementCapsFixture],
  },
  {
    producer_id: 'POST-PR-WITHDRAWN-AUTHORITY',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '旧委托已撤销且无有效替代时禁止自动返工；同样的等待投影不是技术性额度。',
    recheck: '必须取得现行有效的授权；不改写过去的撤权，不复用旧答复或许可。',
    guards: [
      reviewBudgetCall,
      supplementBudgetCall,
      tsTerm(
        'src/control/managed/rework-progress.ts',
        'checkHighAutonomyRootBudgetInTx',
        'caps.policyRevokedWithoutActive === true',
        'c02316c768834ed1aaa2954b951a15d9e6094abc7e4ed9ef1a1c63b282ddf0c7',
      ),
    ],
    fixtures: [reviewCapsFixture, supplementCapsFixture],
  },
] as const satisfies readonly StopRuleProducer[]

const ciRecovery = 'src/control/managed/check-rework.ts'
const ciRecoverySymbol = 'recoverFailedPrChecks'
export const ciCauseFixture = fixture(
  'src/control/managed/check-rework.test.ts',
  '达到 CI 返工上限、切片与真实所有者上限各有独立生产者',
  'paired_inputs',
)
const ciProgressFixture = fixture(
  'src/control/managed/check-rework.test.ts',
  '同指纹重复故障与撤权立即停机',
  'paired_inputs',
)
const ciBudgetCall = tsTerm(
  ciRecovery,
  ciRecoverySymbol,
  'budgetVerdict.allowed',
  'b07e0644a58d744183a1ec1de1074137f796d0907167e7e122f550ed5681d961',
  'canContinueCiRework',
)

const ciRecoveryProducers = [
  {
    producer_id: 'CI-CONFIGURED-REWORK-ROUNDS',
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '当前失败已真实观察时，配置的 CI 代码返工轮次是软政策，与根授权和本地切片分开。',
    recheck:
      '同最新受信失败校验和现行权限下验证安全技术替代或当期有效答复；不能把失败摘要升级为已通过。',
    guards: [
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        'ciReworkCount < limit',
        '8101b6394f3e4c54ff6d4b5a9b1a8e77a59158d82373defe6b94656ba6f1270f',
        'canContinueCiRework',
      ),
    ],
    fixtures: [ciCauseFixture],
  },
  {
    producer_id: 'CI-LOCAL-REWORK-SLICE',
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '保守模式检查实际切片且不能冒充所有者根预算；high_autonomy 仅受根预算与进展约束。',
    recheck: '根据独立可信进展确认新的安全本地切片，保留当前外部检查与授权门禁。',
    guards: [
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        '(ciReworkCount < limit || pureMechanicalSync) && task.attempts < task.max_attempts',
        '51269bcdd8c1b266e5557c671b18166f00e4a623df41612320a5bb17505b605c',
        'canContinueCiRework',
      ),
    ],
    fixtures: [ciCauseFixture],
  },
  {
    producer_id: 'CI-MECHANICAL-SYNC-NOT-CODE-REWORK',
    rule_id: 'BASE-CI-REWORK-OUTREACH',
    classification: 'soft',
    owner_ticket: 593,
    rationale:
      '内层纯机械同步可免代码返工；PR_CONFLICT 即使在 ciReworkLimit = 0 下也会先探测纯基线同步，仅真实文件冲突升级 WAITING_HUMAN。',
    recheck: '从新 HEAD 完成 verify/检查；真实冲突内容不能记为纯同步或无需检查。',
    guards: [
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        'ciReworkCount < limit || pureMechanicalSync',
        'f578d99b938faa6726a714e372c4980f530686bfb40573081f7c8c134775c513',
        'canContinueCiRework',
      ),
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        'preflightHighAutonomy || candidate.task.attempts < candidate.task.max_attempts',
        '8cb245ba469aeb818407a6a99cf6f7042d5f9d6a15942c4c67bc63c1e10d09e7',
        'canProbePureConflictSync',
      ),
    ],
    fixtures: [
      fixture('src/control/managed/check-rework.test.ts', '零 CI 轮次', 'paired_inputs'),
      fixture('src/control/managed/check-rework.test.ts', 'behind 同步', 'paired_inputs'),
    ],
  },
  {
    producer_id: 'CI-REWORK-NO-NEW-PROGRESS',
    rule_id: 'BASE-CI-REWORK-NO-PATH',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '高自治区分真实进展与同一 CI 指纹；重复记录或到次数不证明没有其他合法路线。',
    recheck: '对比当期独立新失败/合法 diff；必须有实际复查消费者，而不是文字中的 retry_condition。',
    guards: [
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        'ciProgress?.progressed ?? false',
        '785e93b859bc8efbc3ec7f49d9ebc3ade3c69d3e7bd1402b4c22b4d11de96a95',
        'canContinueCiRework',
      ),
    ],
    fixtures: [ciProgressFixture],
  },
  {
    producer_id: 'CI-ROOT-OWNER-CAP',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '有效根预算达到明确的所有者边界，不得自动再派发；独立于技术上限。',
    recheck: '仅以仍有效的真实额度及现行授权重新判断，不能接受过期或无关根事实。',
    guards: [
      ciBudgetCall,
      tsTerm(
        'src/control/managed/rework-progress.ts',
        'checkHighAutonomyRootBudgetInTx',
        'evaluateOwnerBudgetGate(caps, usage, input.now)',
        'fb5231ad003f229fa30dc059c800881a92c35c6de891a890b0b36409262e2529',
        'gate',
      ),
    ],
    fixtures: [ciCauseFixture],
  },
  {
    producer_id: 'CI-REWORK-WITHDRAWN-AUTHORITY',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '当前委托撤销且无替代时必须停止；不能将真实撤权混记成可机械重试的 CI 技术失败。',
    recheck: '须当期、授权方明确发出的合法替代授权；新版检查也不能代替写权限。',
    guards: [
      ciBudgetCall,
      tsTerm(
        'src/control/managed/rework-progress.ts',
        'checkHighAutonomyRootBudgetInTx',
        'caps.policyRevokedWithoutActive === true',
        'c02316c768834ed1aaa2954b951a15d9e6094abc7e4ed9ef1a1c63b282ddf0c7',
      ),
    ],
    fixtures: [ciProgressFixture],
  },
  {
    producer_id: 'CI-PRESET-PAUSE-VS-REQUEST',
    rule_id: 'BASE-CI-REWORK-NO-PATH',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '同一技术轮次在保守模式开请求、高自治模式 PAUSED；显式 CI 上限不改变这一后置分流。',
    recheck: '对照实际主体决策、技术重启和正常复验；比较未停的兄弟任务。',
    guards: [
      tsTerm(
        ciRecovery,
        ciRecoverySymbol,
        "repoBinding?.autonomy_preset === 'high_autonomy'",
        '622a920103e668acba34d3a15f4f7130ecda64d2dc9dea112de1a31ab8b225ac',
      ),
    ],
    fixtures: [ciCauseFixture],
  },
] as const satisfies readonly StopRuleProducer[]

const ticketRuntime = 'src/control/managed/ticket-runtime.ts'
const runtimeSymbol = 'runClaimedManagedTicket'
const ticketGates = 'src/control/managed/ticket-gates.ts'
const runtimeTest = 'src/control/managed/ticket-runtime.test.ts'
export const technicalAdmissionFixture = fixture(
  runtimeTest,
  '计划/工具与当前过程证据不是同一暂停条件',
  'paired_inputs',
)
const currentProofFixture = fixture(runtimeTest, '同一真实当前证据可继续', 'paired_inputs')
export const decisionStagingFixture = fixture(
  runtimeTest,
  '相同阶段等待投影可来自真实偏好',
  'paired_inputs',
)
const runtimePauseProducers = [
  {
    producer_id: 'TICKET-IMMUTABLE-PACKAGE-REQUIRED',
    rule_id: 'BASE-TECHNICAL-PAUSE',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '已绑定的稳定内容不能被不兼容载荷替代；记录技术失败不意味着需由人重新决定项目。',
    recheck: '按现行绑定重新取得正确固定内容与完整的可信输入，不接受任意替代包。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        '!loaded.ok',
        '8d0bcf0bc272a956242dbfd881e63604ecc47d656d2d31fa91b9ad71a4192681',
      ),
    ],
    fixtures: [technicalAdmissionFixture],
  },
  {
    producer_id: 'TICKET-ACTUAL-TOOL-PROFILE',
    rule_id: 'BASE-TECHNICAL-PAUSE',
    classification: 'soft',
    owner_ticket: 594,
    rationale: '实际工具清单不足会停；当前适用的 tool profile 与固定包损坏是不同原因。',
    recheck: '补齐实际受限工具；显式恢复后重新校验，原条件未变会再停，自动重检未证明。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        '!plan.ok',
        'c2a93e37dd0dfda203150071fb18a8756b40bbe759cac6d39814e39f3ebd3fe2',
      ),
    ],
    fixtures: [technicalAdmissionFixture],
  },
  {
    producer_id: 'TICKET-CURRENT-VERIFY-PROOF',
    rule_id: 'BASE-TECHNICAL-PAUSE',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '进入当前 review/land 时仍需可信 verify 证据，旧输入或包不算通过。',
    recheck: '产生并校验针对现行提交、固定包、同范围的真实证据；是否自动重新推进另测。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        'verified.package_digest !== claim.task.package_digest',
        '04b713615e3ccf7debd7df602e34010343087e926e3c0cd4988cc2447eea6081',
      ),
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        'verified.input_commit !== inputCommit',
        '2813618b524f881843fd3923ac3f859edca37ecb29bde258e48fe786954fd92f',
      ),
    ],
    fixtures: [currentProofFixture],
  },
  {
    producer_id: 'TICKET-VERIFICATION-CONTRACT-COVERAGE',
    rule_id: 'BASE-TECHNICAL-PAUSE',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '已声明的当前修改范围必须有必要检查；后置检查执行失败不是这条前置准入。',
    recheck: '保留检查契约后重新核实覆盖及执行事实，不以缺失自动放行。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        '!applicable.ok',
        '7259304fe793b986915be339c7e5aa1edc04942f086b6cb7a5b2b7f3b5bb3cf8',
      ),
    ],
    fixtures: [fixture(runtimeTest, 'verify 拒绝缺失的必要检查', 'directional_control')],
  },
  {
    producer_id: 'STAGE-REAL-MUST-STOP',
    rule_id: 'BASE-DECISION-BINDING',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '真实 must_stop 请求不得自行运行，单一人工状态不是授权。',
    recheck: '按当前类型只接受可信、当期且覆盖该意图的授权；保留原始请求原因。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        "result.status === 'must_stop'",
        '3509d0b24acab16042eaec4c6c90b7b5fd0b0003c61c2c0e452c372ed4c1e97b',
      ),
    ],
    fixtures: [
      fixture(runtimeTest, 'must-stop 先经过天问；没有匹配授权时升级人工', 'directional_control'),
    ],
  },
  {
    producer_id: 'STAGE-UNAUTHORIZED-REQUESTED-ACTION',
    rule_id: 'BASE-DECISION-BINDING',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '未授权动作与可正常处理的提前 handoff 分开；不能把普通模型意见当许可。',
    recheck: '保持作用域、当前意图和明确授权绑定；记录真实拒绝，不运行未授权动作。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        'requestedAction !== null && !nonLandPrematureHandoff',
        'b628d88c04ea1c219e041a46ee35a36e283c1c404e6b1d1d5d58fb5d9466a7d9',
      ),
    ],
    fixtures: [fixture(runtimeTest, '真实越权或 blocked 仍拦截', 'paired_inputs')],
  },
  {
    producer_id: 'STAGE-DECISION-CONSUMER-EXACT-BINDING',
    rule_id: 'BASE-DECISION-BINDING',
    classification: 'hard',
    owner_ticket: 593,
    rationale:
      '只能消费当前 PROCESSING 请求与修订，不能把过期请求、同名错键或项目边界外答复作为授权。',
    recheck: '当期项目确切证据匹配才执行已有选择；无此证据留下真实业务决定。',
    guards: [
      tsTerm(
        ticketGates,
        'resumeAfterDecision',
        "request.status !== 'PROCESSING'",
        '2119cf9d498f2936d257817199ff79413a51958640954531821665a10706801c',
      ),
    ],
    fixtures: [decisionStagingFixture],
  },
  {
    producer_id: 'STAGE-TECHNICAL-BLOCKED-VS-PREFERENCE',
    rule_id: 'BASE-DECISION-BINDING',
    classification: 'soft',
    owner_ticket: 593,
    rationale:
      '业务偏好和普通技术阻塞共用请求落库；无模型时先尝试有事实精确匹配，并非看到 WAITING 就一定需人。',
    recheck: '保留真实业务答复；已确认项目偏好可无模型继续；技术替代、复验与真实触达另证。',
    guards: [
      tsTerm(
        ticketRuntime,
        runtimeSymbol,
        "result.status === 'blocked'",
        '5e1188d95fa0d67eba52e16491249ff27bd348d873261816a847c8a77b0df8a6',
      ),
      tsTerm(
        ticketGates,
        'resumeAfterDecision',
        'worker.decide === undefined',
        'e9ca6c0747a763e26442c12d8ee5710c3c5385ac31a4ae34ac94b989f45c44b9',
      ),
    ],
    fixtures: [decisionStagingFixture],
  },
] as const satisfies readonly StopRuleProducer[]

const supervisor = 'src/control/managed/tianwen-supervisor.ts'
const rescuePolicy = 'src/control/managed/adaptive-rescue-policy.ts'
const driftSource = 'src/control/managed/head-drift.ts'
const driftSymbol = 'reconcileTicketHeadDrift'
const driftTest = 'src/control/managed/head-drift.test.ts'
export const inheritedRescueFixture = fixture(
  'src/control/managed/tianwen-supervisor.test.ts',
  '监督继承次数与根实际次数分别控制终止、预算停放或可续推',
  'paired_inputs',
)
export const driftCauseFixture = fixture(
  driftTest,
  '脏现场、撤权、所有者根预算与技术轮次分别举证',
  'paired_inputs',
)
const recoveryIdentityProducers = [
  {
    producer_id: 'SUPERVISOR-INHERITED-ATTEMPT-GATE',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '当前显式所有者次数仍是边界，监督继承账本与根实际尝试不是同一数。',
    recheck: '核对有效显式授权和继承出处；技术过程不能提高边界。',
    guards: [
      tsTerm(
        rescuePolicy,
        'evaluateAdaptiveRescueBudget',
        'effectiveRescuesUsed >= hardCaps.explicitMaxAttempts',
        '3eca901733af9eb80d84c529771e5fa68f1b8c45df6b8eb52cd151cd5412c233',
      ),
      tsTerm(
        supervisor,
        'tickTianwenSupervisor',
        "budgetDecision.kind === 'exhausted'",
        '0965e7b7717cdc2eec420e64eca382d6e848b3d86f8537991b8e5fb3f66d2914',
      ),
    ],
    fixtures: [inheritedRescueFixture],
  },
  {
    producer_id: 'SUPERVISOR-CURRENT-ROOT-GATE',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 594,
    rationale: '独立根实际账本达到当期显式所有者上限走可复验的预算暂停，不等于继承计数直接终结。',
    recheck: '当期有效修改后按真实根账本另行评估；不绕过当前撤权。',
    guards: [
      tsTerm(
        supervisor,
        'tickTianwenSupervisor',
        'ownerBudgetGate.exhausted',
        'e9c38b9ff3abf44b34a51c3d53a844aa49ef26044075507c8097937674aae76c',
      ),
    ],
    fixtures: [inheritedRescueFixture],
  },
  {
    producer_id: 'SUPERVISOR-EXHAUSTION-TERMINAL-ROUTING',
    rule_id: 'BASE-TIANWEN-ADAPTIVE-EXHAUSTION',
    classification: 'soft',
    owner_ticket: 594,
    rationale:
      '继承监督计数已达上限但根账本仍有空间时，当前高自治分流可终态；不是证明所有合法候选不可行，也不是隐式硬权限。',
    recheck:
      '保持真实权限和无陈旧结果约束，比较按真实根预算可复验停放、仍有合法替代、明确终态三类，不让兄弟任务一起卡住。',
    guards: [
      tsTerm(
        supervisor,
        'tickTianwenSupervisor',
        'ownerHardCaps.policyAvailable',
        '7079f6542102c8c8bd6ccec0f381bb04f48485ba007763ea63429a92118e776a',
        'isHighAutonomyNonBusiness',
      ),
    ],
    fixtures: [inheritedRescueFixture],
  },
  {
    producer_id: 'DRIFT-AUTHORITY-CURRENT',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '远端输入和当前委托/执行授权必须仍有效；合法 HEAD 也不授予自动变更许可。',
    recheck: '重新验证当前授权与精确来源；真实撤权仍必须阻止当前变更。',
    guards: [
      tsTerm(
        driftSource,
        driftSymbol,
        '!authCheck.ok',
        'bbd6172e25f2e8fb6434c45f3588412ff93d8447ce07e668dab3427887dc1500',
      ),
      tsTerm(
        driftSource,
        driftSymbol,
        'repoBinding.remote_url !== input.remoteUrl',
        '8f1043066f7cbe7beed61ff56a0b2bcfac0428c01e67b5fade1d6b26b48488ec',
      ),
    ],
    fixtures: [driftCauseFixture],
  },
  {
    producer_id: 'DRIFT-LOCAL-WORKTREE-PRESERVATION',
    rule_id: 'SR-010',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '不能覆盖本地未提交现场；是否必需问人是另一个软选择，技术状态不等于撤权。',
    recheck: '获得安全干净/可采纳的当前工作树，重新校验来源；未验证技术卡自动重试。',
    guards: [
      tsTerm(
        driftSource,
        driftSymbol,
        '!worktree.value.clean',
        'fc38bb2175a9ebd187063df74fda7866dc219f9bc72a51c10bf948e70e71cc0b',
      ),
    ],
    fixtures: [driftCauseFixture],
  },
  {
    producer_id: 'DRIFT-CONFIGURED-HEAD-ROUNDS',
    rule_id: 'SR-010',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '明确漂移次数软限制与真实撤权/范围保护不同；调为零会令合法远端换头进入技术请求。',
    recheck: '以新 HEAD 验证真实事实与限额，不把放宽技术轮次当作授权。',
    guards: [
      tsTerm(
        driftSource,
        driftSymbol,
        'driftStats.count >= limit',
        '4a7f2e600fd040ae1273f6de1b028aca98ee27e3f96d46e4e0491b90bfa17fc9',
      ),
    ],
    fixtures: [driftCauseFixture],
  },
  {
    producer_id: 'DRIFT-REPEATED-NET-PROGRESS',
    rule_id: 'SR-010',
    classification: 'soft',
    owner_ticket: 593,
    rationale: '已见合并基线、已见提交与重复净差异是真实无进展信号，不等于协议或权限。',
    recheck: '用变化后的真实同仓同分支读取和技术证据复评，不从冷却 UI 文字推断加载过。',
    guards: [
      tsTerm(
        driftSource,
        driftSymbol,
        'diffOscillating',
        '2496ec762e7630aa523fd96599106e5f26f58d916a8cb719ecccefa286f464ca',
      ),
    ],
    fixtures: [fixture(driftTest, 'diff 回滚震荡与撤权立即拒绝', 'paired_inputs')],
  },
  {
    producer_id: 'DRIFT-OWNER-ROOT-BUDGET-FLOW',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 593,
    rationale: '高自治漂移前评估实际根预算与撤权，显示代码和睡眠时间不改变当前限额。',
    recheck: '按仍有效的真实根配置恢复／等待，技术冷却不能突破显式额度。',
    guards: [
      tsTerm(
        driftSource,
        driftSymbol,
        '!budgetCheck.allowed',
        '4836f49ff5f5de7e660c530cefde8659494ca6238ee8bf3117ed97c20b96e9a2',
      ),
    ],
    fixtures: [driftCauseFixture],
  },
] as const satisfies readonly StopRuleProducer[]

const gatewayStore = 'src/control/managed/action-store.ts'
const gatewayTest = 'src/control/managed/action-gateway.test.ts'
export const gatewayPauseCauseFixture = fixture(
  gatewayTest,
  '共用 PAUSED 不等同许可拒绝',
  'paired_inputs',
)
const missingMergeAdapterFixture = fixture(mergeTest, '合并适配器缺失属于', 'directional_control')
const gatewayPauseProducers = [
  {
    producer_id: 'GATEWAY-PRECHECK-CURRENT-BINDING',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'hard',
    owner_ticket: 592,
    rationale: '当前仓、HEAD/分支和作用摘要必须与待发意图一致；旧快照不能自动继续。',
    recheck: '独立当前读验证并以现行授权重建绑定，不可凭 PAUSED 文本或旧许可。',
    guards: [
      tsTerm(
        gateway,
        'revalidate',
        'repo.remote_url !== claim.intent.remote_url',
        '2a82f4d3a2a4f2fa89052ee8f5a6b0a6563c4c34577a3a81761693e30fdc259d',
      ),
      tsTerm(
        gateway,
        'revalidate',
        'worktree.value.head !== claim.intent.head_sha',
        '49771202911950220f8f84c428cd4159945a0f5fe8845df1cb55bc690670055f',
      ),
      tsTerm(
        gateway,
        'revalidate',
        'diff.value !== claim.intent.diff_digest',
        '0db3ddcfff2e9958ab524e2da0860de3dfef890a491f070ee5c6a71097ff4f1b',
      ),
    ],
    fixtures: [gatewayPauseCauseFixture],
  },
  {
    producer_id: 'GATEWAY-PRECHECK-WORKTREE',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'soft',
    owner_ticket: 592,
    rationale: '当前工作树不可用或不干净是一条技术停止，禁止覆盖，不能当成所有者撤权。',
    recheck:
      '安全保持原现场，恢复干净且绑定的工作树；新意图/真实显式重试，原动作没有自动回队证据。',
    guards: [
      tsTerm(
        gateway,
        'revalidate',
        '!worktree.value.clean',
        '15e531a565ebab2cbd8fa31609486ba0878c58ec82c6cf84826a366f97458f13',
      ),
    ],
    fixtures: [gatewayPauseCauseFixture],
  },
  {
    producer_id: 'GATEWAY-PRECHECK-AUTHENTIC-PERMIT',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 592,
    rationale: '当前实时授权及持有许可仍需成立；失效后不会因其他技术前置正确而允许写。',
    recheck: '只有真实现行权限才能重建绑定，区分旧租约、撤权与可修复配置。',
    guards: [
      tsTerm(
        gateway,
        'revalidate',
        '!(await executionPermitAvailable(permit.id, permitClock()))',
        'aea13e0fa61dce47d8be92acb3b645c169f08873ff7c684c0a466dff91e29cf3',
      ),
      tsTerm(
        gateway,
        'acquireExecutingPermit',
        '!authorization.ok',
        '560d06f368fa2fb25d250a17f1e3ecc1b172b4cb8013907fe33108627e91a0c1',
      ),
    ],
    fixtures: [
      gatewayPauseCauseFixture,
      fixture(gatewayTest, '签发许可后撤销授权', 'directional_control'),
    ],
  },
  {
    producer_id: 'GATEWAY-MERGE-ADAPTER-AVAILABLE',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'soft',
    owner_ticket: 592,
    rationale: '缺少能力适配器时没有对外调用；不是所有者决议或外部确认。',
    recheck: '找到实际匹配能力和现行绑定后重新校验；不以重试把暂缺升级为已完成。',
    guards: [
      tsTerm(
        gateway,
        'executeMergeClaim',
        'mergeGw === undefined',
        '6f0ae1d36f5aab8bafc52d8a9a4a6703ac5213276c677da30c2423754c595e1e',
      ),
    ],
    fixtures: [missingMergeAdapterFixture],
  },
  {
    producer_id: 'GATEWAY-DEFINITE-OUTCOME-CLASSIFIER',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'soft',
    owner_ticket: 592,
    rationale: '请求已明确被拒绝 vs 应答丢失仍可能已生效必须区分；当前通用分类仍丢失部分源证据。',
    recheck: '已知失败保持真实失败，无确认的效果执行独立事实对账；不因错误字样再发或宣称成功。',
    guards: [
      returnGuard(
        gateway,
        'definiteFailure',
        'd054d9fe962a244d61628568f5ff6a2feef74796e3748c98e74ed5e19897b697',
      ),
      tsTerm(
        gateway,
        'executeClaim',
        '!push.ok',
        '89e61130e76f6c40b100ca10d181484ff28bff199a5c8ca3061ee2031dfaaa77',
      ),
    ],
    fixtures: [gatewayPauseCauseFixture],
  },
  {
    producer_id: 'GATEWAY-PAUSE-ONLY-EXACT-CURRENT-STATE',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'hard',
    owner_ticket: 592,
    rationale: '共用写回仅能作用于当前正在等待网关或合并的任务，旧执行结果不得改写其他控制态。',
    recheck: '按当期状态、动作许可与版本记录可用事实；不回退新旧任务。',
    guards: [
      tsTerm(
        gatewayStore,
        'pauseActionTaskIfInGatewayInTx',
        "row.status !== 'WAITING_GATEWAY' && row.status !== 'MERGING'",
        '93f7e7b8b05472455a8a80ece1ba4c075e376633acb9dcd6067a3275cd41b386',
      ),
    ],
    fixtures: [gatewayPauseCauseFixture, missingMergeAdapterFixture],
  },
  {
    producer_id: 'GATEWAY-DEFER-PAUSE-FOR-HEAD-FACT',
    rule_id: 'BASE-OUTBOX-02',
    classification: 'soft',
    owner_ticket: 592,
    rationale:
      '可识别的分支头变化保存失败回执但交给具体对账分支处置，不能把默认任务 PAUSED 当作权限本体。',
    recheck: '同有效请求、绑定事实和当前授权后显式续推；未变事实仅支撑真实结果。',
    guards: [
      tsTerm(
        gatewayStore,
        'settleActionFailure',
        'options.pauseTask !== false',
        'c99d9ba1acf50c4e6732e46a080293daa2137c503062539c74ed3e31464f833a',
      ),
    ],
    fixtures: [
      fixture(gatewayTest, 'push 冲突后当前远端同头只暂停对应任务', 'directional_control'),
    ],
  },
] as const satisfies readonly StopRuleProducer[]

export const STOP_RULE_PRODUCERS = [
  ...mergeGovernanceProducers,
  ...checkProducers,
  ...livenessProducers,
  ...gatewayProducers,
  ...supervisorProducers,
  ...terminalPolicyProducers,
  ...commitConfigProducers,
  ...postPrReworkProducers,
  ...ciRecoveryProducers,
  ...runtimePauseProducers,
  ...recoveryIdentityProducers,
  ...gatewayPauseProducers,
  {
    producer_id: 'PROVIDER-REDIRECT-AUTHORITY',
    rule_id: 'SR-016',
    classification: 'hard',
    owner_ticket: 591,
    rationale: '读取只跟随一次合法同源重定向；写入不跟随重定向；返回的来源也要继续匹配。',
    recheck: '必须取得当前可信远端、确定动作和有效授权；读取路由不授予写权限。',
    guards: [
      guard(
        'src/fact/github-provider.ts',
        'request',
        '70cbae1224cb7ea78a9059c18bd292037f0cb07aa462a5e84897f47b61657a60',
      ),
      guard(
        'src/fact/github-provider.ts',
        'request',
        'f4d626020575ea7d22763c4e5cb02ce90692f20bbe587b46c96bd41462d12b0f',
      ),
      guard(
        'src/fact/github-provider.ts',
        'request',
        'd22dbf74be20e81513f9fd2bb8de608099afc2a8df0e78b7d74acef22d1f45a8',
      ),
    ],
    fixtures: [
      fixture('src/fact/github-multihost.test.ts', '跨源重定向立即拒绝', 'directional_control'),
      fixture(
        'src/fact/github-multihost.test.ts',
        '隔离传输只跟随同源读取，不跟随写入或接受异源响应',
        'paired_inputs',
      ),
    ],
  },
] as const satisfies readonly StopRuleProducer[]

export const GOVERNANCE_PRODUCER_IDS = mergeGovernanceProducers.map(
  (producer) => producer.producer_id,
)

export type StopRuleProducerId = (typeof STOP_RULE_PRODUCERS)[number]['producer_id']

export const POST_PR_REVIEW_PRODUCER_IDS = [
  'PR-REVIEW-CONFIGURED-ROUNDS',
  'PR-REVIEW-LOCAL-ATTEMPTS',
  'PR-REVIEW-NO-NEW-PROGRESS',
  'POST-PR-OWNER-BUDGET',
  'POST-PR-WITHDRAWN-AUTHORITY',
] as const satisfies readonly StopRuleProducerId[]

export const POST_PR_SUPPLEMENT_PRODUCER_IDS = [
  'SPEC-SUPPLEMENT-CONFIGURED-ROUNDS',
  'SPEC-SUPPLEMENT-LOCAL-ATTEMPTS',
  'POST-PR-OWNER-BUDGET',
  'POST-PR-WITHDRAWN-AUTHORITY',
] as const satisfies readonly StopRuleProducerId[]

export const CI_OUTREACH_PRODUCER_IDS = [
  'CI-CONFIGURED-REWORK-ROUNDS',
  'CI-LOCAL-REWORK-SLICE',
  'CI-MECHANICAL-SYNC-NOT-CODE-REWORK',
  'CI-PRESET-PAUSE-VS-REQUEST',
] as const satisfies readonly StopRuleProducerId[]

export const CI_NO_PATH_PRODUCER_IDS = [
  ...CI_OUTREACH_PRODUCER_IDS,
  'CI-REWORK-NO-NEW-PROGRESS',
  'CI-ROOT-OWNER-CAP',
  'CI-REWORK-WITHDRAWN-AUTHORITY',
] as const satisfies readonly StopRuleProducerId[]

export const TECHNICAL_ADMISSION_PRODUCER_IDS = [
  'TICKET-IMMUTABLE-PACKAGE-REQUIRED',
  'TICKET-ACTUAL-TOOL-PROFILE',
  'TICKET-CURRENT-VERIFY-PROOF',
  'TICKET-VERIFICATION-CONTRACT-COVERAGE',
] as const satisfies readonly StopRuleProducerId[]

export const DECISION_STAGING_PRODUCER_IDS = [
  'STAGE-REAL-MUST-STOP',
  'STAGE-UNAUTHORIZED-REQUESTED-ACTION',
  'STAGE-DECISION-CONSUMER-EXACT-BINDING',
  'STAGE-TECHNICAL-BLOCKED-VS-PREFERENCE',
] as const satisfies readonly StopRuleProducerId[]

export const INHERITED_RESCUE_PRODUCER_IDS = [
  'SUPERVISOR-INHERITED-ATTEMPT-GATE',
  'SUPERVISOR-CURRENT-ROOT-GATE',
  'SUPERVISOR-EXHAUSTION-TERMINAL-ROUTING',
] as const satisfies readonly StopRuleProducerId[]

export const DRIFT_REQUEST_PRODUCER_IDS = [
  'DRIFT-AUTHORITY-CURRENT',
  'DRIFT-LOCAL-WORKTREE-PRESERVATION',
  'DRIFT-CONFIGURED-HEAD-ROUNDS',
  'DRIFT-REPEATED-NET-PROGRESS',
  'DRIFT-OWNER-ROOT-BUDGET-FLOW',
] as const satisfies readonly StopRuleProducerId[]

export const GATEWAY_COMMON_PAUSE_PRODUCER_IDS = [
  'GATEWAY-PRECHECK-CURRENT-BINDING',
  'GATEWAY-PRECHECK-WORKTREE',
  'GATEWAY-PRECHECK-AUTHENTIC-PERMIT',
  'GATEWAY-MERGE-ADAPTER-AVAILABLE',
  'GATEWAY-DEFINITE-OUTCOME-CLASSIFIER',
  'GATEWAY-PAUSE-ONLY-EXACT-CURRENT-STATE',
  'GATEWAY-DEFER-PAUSE-FOR-HEAD-FACT',
] as const satisfies readonly StopRuleProducerId[]
