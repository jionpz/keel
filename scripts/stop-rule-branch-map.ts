/** #589 静态分支登记；测试样本的运行结果另记，不能从这个表推导通过。 */
export interface StopBranchRegistration {
  readonly branch_id: string
  readonly disposition: 'mapped' | 'exempt'
  readonly rule_id?: string
  readonly rationale: string
  readonly resume_signal?: string
  readonly fixture?: string
}

type RegistrationGroup = Omit<StopBranchRegistration, 'branch_id'> & {
  readonly branch_ids: readonly string[]
}

const groups: readonly RegistrationGroup[] = [
  {
    disposition: 'mapped',
    rationale: '原生前置未关闭，接单前跳过。',
    rule_id: 'BASE-INGRESS-01',
    resume_signal: '前置计数变零后下一轮扫描。',
    fixture: 'src/ingress/poller.test.ts',
    branch_ids: ['branch-v1:1974d6f23a7a88dcd8bbcca4243ff0436026ed82f2b43c42f888e69be22f0ae1'],
  },
  {
    disposition: 'mapped',
    rationale: '派发过程中才查明原生依赖仍未满足，阻止本轮继续。',
    rule_id: 'BASE-INGRESS-01',
    resume_signal: '前置闭合后重新扫描。',
    branch_ids: [
      'branch-v1:b2490e5d5a7006e7fd8e63e64b912611af691d68b51d3bfadbb2db97d2ef582c',
      'branch-v1:b065f1b6995583b158f725e2f03422a7b7472533ba1a192676e5dce93262d7ef',
    ],
  },
  {
    disposition: 'mapped',
    rationale: 'UNCERTAIN 仅取已到期动作；每轮默认最多 20 条，按就绪时间、更新时间与 ID 排序。',
    rule_id: 'BASE-OUTBOX-01',
    resume_signal: '已观测仍未知则记录下次时点，到期后可被下轮扫描选中；未读项不退避。',
    fixture: 'src/acceptance/uncertain-window.test.ts',
    branch_ids: ['branch-v1:ca4c4b897a501e862c8d27fcd6869c48f612c659e72ffe7c013a0bb07e721d69'],
  },
  {
    disposition: 'mapped',
    rationale: '0050 迁移保留 attempts 正整数检查，移除固定上界。',
    rule_id: 'SR-008',
    resume_signal: '变更切片额度后按根预算重新校验。',
    branch_ids: [
      'branch-v1:5f56ed6f181e5d5672cf84699736c05eabec388839aac061ccd092eeeaabd14b',
      'branch-v1:8a3b51ff970b1b2e881162780f27e197dc7116e24c6fb793fbf56b686cf8cc29',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '0051 迁移允许节点大小 XS/S/M/L/XL；其余输入仍拒绝。',
    rule_id: 'SR-011',
    resume_signal: '新合法计划或更正后的计划。',
    branch_ids: ['branch-v1:0535f1f0e749a0a0b312af2080f489baf7ed9db345f258ec230aaedede3df93c'],
  },
  {
    disposition: 'mapped',
    rationale: 'HEAD 漂移回退路径传回等待人工或退避；不把返回投影自身算作另一次停止。',
    rule_id: 'SR-010',
    resume_signal: '新 HEAD 验证结果、退避重试或本人决策。',
    branch_ids: [
      'branch-v1:6500f2483564d1e9e3cfa43465641ed5964d53c3bc04ab3397c717c75762facb',
      'branch-v1:20a4ac242b7c17f22711dda0094452454f98edef0fb08d98c17c33ac29edbbbf',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '重观测耗尽且仍有授权，高自治保留现场进入可恢复退避。',
    rule_id: 'SR-010',
    resume_signal: '次轮 CI 重观测或远端状态变化。',
    branch_ids: [
      'branch-v1:dfc68691bf694738b518b3f42fb355693c6070ab038448333d30ddb4bed5e399',
      'branch-v1:7adffc101b969cb731b68423f76658d3caded1ff9558eba9360a8b23df97aba6',
      'branch-v1:5a3672985261b52bd54dd70c68e73e321bd7ae27c45205d286525776581a0657',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '无可用自动重观测推进条件时建立人的恢复决策，并同步节点。',
    rule_id: 'SR-010',
    resume_signal: '决策回复或授权/事实变化后重验。',
    branch_ids: [
      'branch-v1:f5572c16ebce374d1f1f83a03918478eefe6921d2ff62982d3ce1e470f94e7de',
      'branch-v1:840d48e738e10a9bcc5b9ec8611f86f3dd840b16eb27f60550e3a32d1b9e51fc',
      'branch-v1:dde67a7842061e6d7273d443d9d06fc7a8727cdbdacc4dfe6be78156e0fcafad',
      'branch-v1:ca9e6a4560b85794be9e9316c65aedd62fa1594e5facce3bd7350c03812fa36a',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '高自治预算、分支实质进展或执行尝试不足时隔离，保留继续条件。',
    rule_id: 'SR-010',
    resume_signal: '新失败事实/等待窗届满；预算上限须仍有效。',
    branch_ids: [
      'branch-v1:69e900ee5136e74a98c78ac07df7ccdd0f2af694fe4552590b14206d4cb95ef6',
      'branch-v1:cf7fbb3b97fa484634df812661977eb8021551838d8cd73badc56dd4315bbb08',
      'branch-v1:73d75ea485e69dad73be8aeaa17f45bbe00f172024e589b31af063af463ee805',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '保守路径自动 CI 返工不能继续时同步恢复决定与节点。',
    rule_id: 'SR-010',
    resume_signal: '授权恢复决定；检查与合并保护仍须重新验证。',
    branch_ids: [
      'branch-v1:64e4831dd8374aa4e67f68b22feaa2b81397b0e4c0ec4576393340c144ff12b2',
      'branch-v1:14b95cb7ae77c46d4907a561a24178afe7e6f4fedd55e2fb4f3c4934500a2dcb',
      'branch-v1:437682ad92ce0ae93cd8a3b7ce775f8d219356ed35f457b7fd549852bb1546b0',
      'branch-v1:77332219b250e7c2418add3b1a83ef929b277bed26fd230ccbc48dd6063bc210',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '受信外部评审触发返工时作废旧 HEAD 的检查目标。',
    rule_id: 'SR-010',
    resume_signal: '新候选交付及当前 HEAD 的检查。',
    branch_ids: ['branch-v1:9f0205ae97ad6298adcfb0c881af3f5a1e23228464a16e483eca9b0d7cac7687'],
  },
  {
    disposition: 'mapped',
    rationale: '受信评审仍有 changes 且上限/无收敛时降级，节点与 ticket 进入等待。',
    rule_id: 'SR-010',
    resume_signal: '明确授权的决定、有效的新 review 或新进展。',
    branch_ids: [
      'branch-v1:2542102d4c966929f0ed306c60412e1fda11dc928b4342960c7614907938f804',
      'branch-v1:cb60ee08a18559491f2faaa12b1d64da72f025f71e47973c260431b34766c86d',
      'branch-v1:89f113e391751f0439b75641fa9e5888b42e739b7f3dc33a3be880a54672ad04',
      'branch-v1:8bde150a8930f5e03fa7e2d9c13e58316692dc5b3beafe9cccdd797d84993142',
      'branch-v1:3d3eea3ac5ed912864faaeddd9c94cce2be941282fc4a0337a62b07decc7c89a',
    ],
  },
  {
    disposition: 'mapped',
    rationale: 'required checks 失败事实使当前候选不能通过；实质收敛后自动返工不等于绕过红灯。',
    rule_id: 'SR-010',
    resume_signal: 'CI 返工后新 HEAD 的当前检查结果。',
    fixture: 'src/acceptance/check-fault-replay.test.ts',
    branch_ids: ['branch-v1:4d658f28a931dce285d63d5fb47bd8e56c2cd001cb457bf701e3a728e7417a7b'],
  },
  {
    disposition: 'mapped',
    rationale: '动作租约失效转 UNCERTAIN；对仍在等待网关的任务记录暂停。',
    rule_id: 'BASE-OUTBOX-02',
    resume_signal: '外部对账核实旧动作和当前授权后恢复。',
    branch_ids: [
      'branch-v1:6fa149b5f81e8c7eaf9865443bffcfc51c727a88a16530a36189c9d6888d9967',
      'branch-v1:420d5c5c5d761309083d5f42fd33e0859e7ff42dfd99f78c4d707a38205ad3cf',
    ],
  },
  {
    disposition: 'mapped',
    rationale: '受控动作无法执行，执行网关尝试暂停等待的任务。',
    rule_id: 'BASE-OUTBOX-02',
    resume_signal: '明确的新事实及仍有效的授权；不能仅凭超时重写。',
    branch_ids: [
      'branch-v1:ef269b67f8e870f51fc4cfeabfd965003352b6a802459fd59481019ca17dad15',
      'branch-v1:ae9a2074b67b0fa6a75a4d96178b27d4f020702b1a5e4ec3e5c149047047f00f',
      'branch-v1:9cc5597ca63402415d7d361f9093c0b844f9af5e4034eb638ae8d392d324a2f6',
    ],
  },
  {
    disposition: 'mapped',
    rationale:
      '按 (repo_id, base_branch) 分区并置 branch_busy 升序与组内 ROW_NUMBER() 防饥饿选窗（20 忙 1 健康不饿死），取最新 READY 检查且排除待决策、租约与同 HEAD 已有合并动作；当前 HEAD 与独立门仍后验。',
    rule_id: 'BASE-MERGE-01',
    resume_signal:
      'slot 释放或队列状态变化后下轮重扫；不同 (repo_id, base_branch) 健康候选直接可见。',
    fixture: 'src/control/managed/merge-queue-ownership.test.ts',
    branch_ids: ['branch-v1:e23eb066a1a715932fa700daae818360aed4c7e41c71561ad7e54e0d6c8b97b8'],
  },
  {
    disposition: 'mapped',
    rationale:
      '撤权或受控后才观测到远端异步合入时，只转入 PAUSED 记录事实，不标记 MERGED 或删分支。',
    rule_id: 'SR-016',
    resume_signal: '人工核实撤权原因并重新授权，不自动恢复合并。',
    fixture: 'src/control/managed/action-gateway.test.ts',
    branch_ids: ['branch-v1:296465619b8a5f067c36bbe74a8226c6e7a9952e0e05c63ad17142f3aa0ee487'],
  },
  {
    disposition: 'mapped',
    rationale: '原生合并队列接受入队后转 UNCERTAIN 并释放本地槽位，交由远端队列对账。',
    rule_id: 'BASE-MERGE-01',
    resume_signal: 'reconcileUncertainActions 在 next_attempt_at 后对账远端队列状态。',
    fixture: 'src/control/managed/merge-queue-ownership.test.ts',
    branch_ids: ['branch-v1:0f100403cb01781fbaf838793b46c056f46b02b502dc811a32d716af2ed65919'],
  },
  {
    disposition: 'mapped',
    rationale:
      '原生合并队列移出时按真实原因结算 UNCERTAIN outbox 为 FAILED，并按当前授权/检查结果路由任务。',
    rule_id: 'BASE-MERGE-01',
    resume_signal: '无（同事务完成去队列、放锁与任务状态路由）。',
    fixture: 'src/control/managed/action-gateway.test.ts',
    branch_ids: ['branch-v1:0d07a1bb9fd502227655c258b474eded9a9644ac14676e9cb26fc3597835660b'],
  },
  {
    disposition: 'mapped',
    rationale: '原生队列移出对账若命中人工受控或授权撤权，停止自动回队并进入 PAUSED。',
    rule_id: 'SR-016',
    resume_signal: '人工恢复与重新授权后再评估。',
    fixture: 'src/control/managed/action-gateway.test.ts',
    branch_ids: [
      'branch-v1:82bafa100fc51ce48c9a6c2c4671bac5643553e75a614ba8d5c5d004d656b124',
      'branch-v1:b5bde3b47b8aedcb7914dd97e84294c1b88ebffdc61cc9b0eb7b5aa06ecbaf74',
    ],
  },
  {
    disposition: 'mapped',
    rationale:
      '原生合并队列组内检查失败或缺触发器时，写入绑定 FAILED check target 并转入 PR_CHECKS_FAILED。',
    rule_id: 'SR-010',
    resume_signal: 'check-rework 针对新检查失败/缺触发器发起返工并产出新 HEAD 证明。',
    fixture: 'src/control/managed/action-gateway.test.ts',
    branch_ids: ['branch-v1:67ebc2eae58f2363c2ff4596f84a0bbde834d56ea6bbd1b60ef03c1a944430a9'],
  },
  {
    disposition: 'mapped',
    rationale:
      'REST PUT 遭远端拒绝并要求 GitHub Merge Queue 时，失败当前尝试、切换策略为 native_merge_queue 并回到 PR_READY。',
    rule_id: 'BASE-MERGE-01',
    resume_signal: '下轮合并扫描按 native_merge_queue 生成新意图入队。',
    fixture: 'src/control/managed/action-gateway.test.ts',
    branch_ids: ['branch-v1:a0a99c4f0b859fe04568753e3c9672d26484bc2aaea67d809f1bc43bb072fc9d'],
  },
  {
    disposition: 'exempt',
    rationale: '只读 as-of 审计合成不可重建快照；不更新任务、决策或派发。',
    branch_ids: [
      'branch-v1:5f71f5506a8b3f40bed4b75e89877f34ab1b74ab8d5d3c7b386da378bf353e87',
      'branch-v1:233012bffbd5a3b3aefb011539d05f9ca954e1b245199f145250ef6701289381',
    ],
  },
]

export const STOP_BRANCHES = groups.flatMap(({ branch_ids, ...registration }) =>
  branch_ids.map((branch_id) => ({ ...registration, branch_id })),
)
