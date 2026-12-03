/**
 * Task 级转移表。
 *
 * ⚠️ 本表与 docs/04-state-machine.md §2 的 markdown 表格必须保持一致。
 *    一致性由 scripts/check-transition-table.ts（约束 C4）在 CI 中检查。
 *    改动任一侧后，另一侧必须同步 —— 否则 CI 会红。
 *
 * 表中不含 control_mode 转移（C-*）与 Run 级转移（R-*），它们各有自己的表。
 */

import { DEFAULT_REVIEW_MAX_ROUNDS, type Stage } from '../../shared/ids.js'
import type { SideEffect, TransitionEvent, TransitionFacts, TransitionRule } from './types.js'

/**
 * 便捷构造：创建某阶段的首个 Run（attempt 恒为 1）。
 *
 * ⚠️ **只在该阶段的一次 Task 生命周期内至多派发一次时才可用。**
 * 否则第二次进入会算出重键 → `ON CONFLICT DO NOTHING` → 只有一条
 * `SideEffectSkipped`、没有 `RunCreated` → 驱动无事可做，Task 静默停在原状态
 * （2026-10-26 修的就是这一类：T-010/T-012/T-017/T-018 漏了 next）。
 *
 * 允许的站点见 `transition.test.ts` 的 ALLOWED_FIRST_RUN（双向断言，新增会被拦下）。
 */
const firstRun = (stage: Stage): SideEffect => ({ kind: 'CreateRun', stage, attempt: 'first' })

/** 便捷构造：创建某阶段的下一次 Run */
const nextRun = (stage: Stage | 'SAME'): SideEffect => ({
  kind: 'CreateRun',
  stage,
  attempt: 'next',
})

const devUnderLimit = (f: TransitionFacts) => f.dev_attempts < f.max_dev_attempts
const devAtLimit = (f: TransitionFacts) => f.dev_attempts >= f.max_dev_attempts

export function blockedCiRepair(facts: TransitionFacts, event: TransitionEvent): boolean {
  return (
    facts.has_bound_pr === true &&
    facts.awaiting_ci_review === true &&
    event.type === 'RunFailed' &&
    event.stage === 'develop' &&
    (event.reason === 'empty_develop_diff' || event.reason === 'ci_repair_target_changed')
  )
}

export const TASK_TRANSITIONS: readonly TransitionRule[] = [
  // ── 进入 ──
  {
    id: 'T-001',
    from: null,
    on: ['FeedbackTriaged'],
    guard: null,
    guardText: '—',
    to: 'S-NEW',
    effects: [{ kind: 'CreateTask' }, { kind: 'LinkFeedback' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-002',
    from: 'S-NEW',
    on: ['Dispatch'],
    guard: null,
    guardText: '—',
    to: 'S-PM_ANALYZING',
    effects: [firstRun('pm')],
    ignoresControlMode: false,
  },

  // ── PM 判定 ──
  {
    id: 'T-003',
    from: 'S-PM_ANALYZING',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'actionable' && f.needs_design,
    guardText: 'verdict=actionable ∧ needs_design',
    to: 'S-BRAINSTORM',
    effects: [firstRun('brainstorm')],
    ignoresControlMode: false,
  },
  {
    id: 'T-004',
    from: 'S-PM_ANALYZING',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'actionable' && !f.needs_design,
    guardText: 'verdict=actionable ∧ ¬needs_design',
    to: 'S-RFC_DRAFT',
    effects: [firstRun('rfc_draft')],
    ignoresControlMode: false,
  },
  {
    id: 'T-005',
    from: 'S-PM_ANALYZING',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'unclear',
    guardText: 'verdict=unclear',
    to: 'S-NEED_CLARIFICATION',
    effects: [{ kind: 'AskUser' }, { kind: 'StartTimer', timer: 'clarification_ttl' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-006',
    from: 'S-PM_ANALYZING',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'reject',
    guardText: 'verdict=reject',
    to: 'S-REJECTED',
    effects: [{ kind: 'RecordReason' }],
    ignoresControlMode: false,
  },

  // ── 澄清 ──
  {
    id: 'T-007',
    from: 'S-NEED_CLARIFICATION',
    on: ['ClarificationReceived'],
    guard: null,
    guardText: '—',
    to: 'S-PM_ANALYZING',
    // 回答澄清 → 取消 pending 澄清 timer,否则后续 claim 会误走 T-008(issue #24)
    effects: [
      { kind: 'LinkFeedback' },
      { kind: 'CancelTimer', timer: 'clarification_ttl' },
      nextRun('pm'),
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-008',
    from: 'S-NEED_CLARIFICATION',
    on: ['TimerFired'],
    // 只认澄清 TTL;TimerFired 事件类型已收窄为字面量,guard 防御性再查
    guard: (_f, e) => e.type === 'TimerFired' && e.timer === 'clarification_ttl',
    guardText: 'timer=clarification_ttl',
    to: 'S-ABANDONED',
    // 收割:置 fired 在 T-008 事务内(方案 A:claim 只锁不标,崩溃可重投)
    effects: [{ kind: 'ConsumeTimer', timer: 'clarification_ttl' }],
    ignoresControlMode: false,
  },

  // ── Brainstorm ──
  {
    id: 'T-009',
    from: 'S-BRAINSTORM',
    on: ['CapabilityRequested'],
    guard: (f) => f.capability_allowed,
    guardText: 'policy=allow',
    to: 'SELF',
    // guard 现场求值 Policy 决定放行;通过后仍落一条可重放的裁决记录,
    // 与本轮 guard 的输入一致(同 policy、同 facts、同 now)
    effects: [{ kind: 'EvaluatePolicy', point: 'capability_request' }, nextRun('critic')],
    ignoresControlMode: false,
  },
  {
    id: 'T-010',
    from: 'S-BRAINSTORM',
    on: ['RunSucceeded'],
    // 只有 brainstorm 自身的收敛产物才进 RFC_DRAFT;
    // critic run 的完成走 T-009b(评审回灌,不推进状态)
    guard: (_f, e) => e.type === 'RunSucceeded' && e.stage === 'brainstorm',
    guardText: 'stage=brainstorm',
    to: 'S-RFC_DRAFT',
    // next 而非 first：`S-HUMAN_REVIEW --T-016--> S-BRAINSTORM` 之后会再走一次本转移
    // （人工判定 RFC 方案有问题要回炉）。用 first 会算出重键 → 静默跳过 → 卡住。
    effects: [nextRun('rfc_draft')],
    ignoresControlMode: false,
  },
  {
    // critic run 完成:评审已落库(A-CriticReview),
    // 重新派发 brainstorm(n+1) —— 新 run 的 Context 自带评审(recipe 的 critic section),
    // 下一轮收敛后再走 T-010。
    // 回流 = rematerialize 语义(ADR-0003 仍 Proposed,不实现 session resume)
    id: 'T-009b',
    from: 'S-BRAINSTORM',
    on: ['RunSucceeded'],
    guard: (_f, e) => e.type === 'RunSucceeded' && e.stage === 'critic',
    guardText: 'stage=critic',
    to: 'SELF',
    effects: [nextRun('brainstorm')],
    ignoresControlMode: false,
  },

  // ── RFC ──
  {
    id: 'T-011',
    from: 'S-RFC_DRAFT',
    on: ['ArtifactCommitted'],
    guard: null,
    guardText: '—',
    to: 'S-RFC_READY',
    effects: [{ kind: 'FreezeRfc' }, { kind: 'EvaluatePolicy', point: 'rfc_ready' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-012',
    from: 'S-RFC_READY',
    on: ['PolicyEvaluated'],
    guard: (_f, e) => e.type === 'PolicyEvaluated' && e.decision === 'auto_develop',
    guardText: 'decision=auto_develop',
    to: 'S-DEVELOPING',
    // next：RFC 回炉后会经 T-010 → T-011 再次抵达 S-RFC_READY（见 T-010 的注释）
    effects: [{ kind: 'CreateBranch' }, nextRun('develop')],
    ignoresControlMode: false,
  },
  {
    id: 'T-013',
    from: 'S-RFC_READY',
    on: ['PolicyEvaluated'],
    guard: (_f, e) => e.type === 'PolicyEvaluated' && e.decision !== 'auto_develop',
    guardText: 'decision != auto_develop',
    to: 'S-HUMAN_REVIEW',
    // 进入人工闸门即武装 TTL：人不在 decide 上出现，到期由 T-028 收成 S-ABANDONED。
    // 不自动 approve / rework —— 超时只放弃并留证，不替人做决定。
    effects: [
      { kind: 'NotifyHuman', reason: 'policy_requires_review' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },

  // ── 人工裁决 ──
  {
    id: 'T-014',
    from: 'S-HUMAN_REVIEW',
    on: ['HumanApproved'],
    guard: (f) => f.ci_repair_allowed ?? !f.awaiting_ci_review,
    guardText: '非 CI 等待或当前证据的定向返工获准且有预算',
    to: 'S-DEVELOPING',
    // 离开人工闸门必须取消 TTL，否则 pending 行会在下一次进入时挡住新的 StartTimer
    effects: [
      { kind: 'CancelTimer', timer: 'human_review_ttl' },
      { kind: 'CreateBranch' },
      nextRun('develop'),
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-015',
    from: 'S-HUMAN_REVIEW',
    on: ['HumanRejected'],
    guard: null,
    guardText: '—',
    to: 'S-REJECTED',
    // 驳回即终态：不保留工作树。分支留在 git 目录里，历史不丢。
    effects: [{ kind: 'CancelTimer', timer: 'human_review_ttl' }, { kind: 'CleanWorkspace' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-016',
    from: 'S-HUMAN_REVIEW',
    on: ['HumanRequestedRework'],
    guard: null,
    guardText: '—',
    to: 'S-BRAINSTORM',
    // 回炉后可能经 T-011 → T-013 再次进入人工闸门；旧 pending 行不清掉，
    // 新的 StartTimer 会被部分唯一索引挡成 skipped —— 任务静默失去 TTL。
    effects: [{ kind: 'CancelTimer', timer: 'human_review_ttl' }, nextRun('brainstorm')],
    ignoresControlMode: false,
  },
  {
    // 与 T-008 同构：人工裁决 TTL 到期 → 放弃并留证。不走 CleanWorkspace ——
    // S-ABANDONED 是终态，事件流、分支、提交历史都要完整保留。
    id: 'T-028',
    from: 'S-HUMAN_REVIEW',
    on: ['TimerFired'],
    guard: (f, e) => !f.has_bound_pr && e.type === 'TimerFired' && e.timer === 'human_review_ttl',
    guardText: 'timer=human_review_ttl 且无已绑定 PR',
    to: 'S-ABANDONED',
    // 收割：置 fired 在 T-028 事务内（claim 只锁不标，崩溃可重投）
    effects: [{ kind: 'ConsumeTimer', timer: 'human_review_ttl' }],
    ignoresControlMode: false,
  },

  // ── 开发 → QA → 评审 ──
  {
    id: 'T-017',
    from: 'S-DEVELOPING',
    on: ['RunSucceeded'],
    guard: null,
    guardText: '—',
    to: 'S-QA',
    // next：QA 判 fail 走 T-019 返工后，develop 成功会再次命中本转移。
    // 用 first 恒算 attempt=1 → 撞 run(qa,1) → 只记 SideEffectSkipped → 无 pending run → 卡住。
    effects: [nextRun('qa')],
    ignoresControlMode: false,
  },
  {
    id: 'T-018',
    from: 'S-QA',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'pass',
    guardText: 'qa_verdict=pass',
    to: 'S-REVIEW',
    // next：评审判 fail 走 T-022 返工后，QA 通过会再次命中本转移（理由同 T-017）
    effects: [nextRun('review')],
    ignoresControlMode: false,
  },
  {
    id: 'T-019',
    from: 'S-QA',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'fail' && devUnderLimit(f),
    guardText: 'qa_verdict=fail ∧ dev_attempts < max',
    to: 'S-DEVELOPING',
    effects: [nextRun('develop')],
    ignoresControlMode: false,
  },
  {
    id: 'T-020',
    from: 'S-QA',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'fail' && devAtLimit(f),
    guardText: 'qa_verdict=fail ∧ dev_attempts ≥ max',
    to: 'S-HUMAN_REVIEW',
    effects: [
      { kind: 'NotifyHuman', reason: 'qa_retries_exhausted' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-021',
    from: 'S-REVIEW',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'pass',
    guardText: 'review_verdict=pass',
    to: 'S-PR_OPEN',
    effects: [{ kind: 'CreatePullRequest' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-022',
    from: 'S-REVIEW',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'fail' && devUnderLimit(f),
    guardText: 'review_verdict=fail ∧ dev_attempts < max',
    to: 'S-DEVELOPING',
    effects: [nextRun('develop')],
    ignoresControlMode: false,
  },
  {
    id: 'T-023',
    from: 'S-REVIEW',
    on: ['RunSucceeded'],
    guard: (f) => f.verdict === 'fail' && devAtLimit(f),
    guardText: 'review_verdict=fail ∧ dev_attempts ≥ max',
    to: 'S-HUMAN_REVIEW',
    effects: [
      { kind: 'NotifyHuman', reason: 'review_retries_exhausted' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },

  // ── PR / CI ──
  {
    id: 'T-024',
    from: 'S-PR_OPEN',
    on: ['PRMerged'],
    guard: null,
    guardText: '—',
    to: 'S-DONE',
    // CI 绿只代表可合并；PR 真正 merged 才是交付完成。
    // 分支与提交历史保留 —— 合并记录本身仍在远端。
    effects: [{ kind: 'CleanWorkspace' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-025',
    from: 'S-PR_OPEN',
    on: ['CIFailed'],
    guard: (f, e) =>
      e.type === 'CIFailed' &&
      e.source === 'simulated' &&
      e.evidence === undefined &&
      devUnderLimit(f),
    guardText: '模拟 CI 无结构化证据且 dev_attempts < max',
    to: 'S-DEVELOPING',
    effects: [nextRun('develop')],
    ignoresControlMode: false,
  },
  {
    id: 'T-026',
    from: 'S-PR_OPEN',
    on: ['CIFailed'],
    guard: (f, e) =>
      e.type === 'CIFailed' && (e.source === 'github' || e.evidence !== undefined || devAtLimit(f)),
    guardText: '真实 CI 确认失败、有结构化证据或 dev_attempts ≥ max',
    to: 'S-HUMAN_REVIEW',
    effects: [
      { kind: 'NotifyHuman', reason: 'ci_retries_exhausted' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-027',
    from: 'S-PR_OPEN',
    on: ['PRClosed'],
    guard: null,
    guardText: '—',
    to: 'S-ABANDONED',
    effects: [{ kind: 'CleanWorkspace' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-042',
    from: 'S-PR_OPEN',
    on: ['CIPassed'],
    guard: null,
    guardText: '—',
    to: 'SELF',
    // 只记录「CI 已通过」事实，继续留在 S-PR_OPEN 等 PR 合并/关闭。
    // 不触发 MaybeAutoMerge：自动合并不在 #132 范围。
    effects: [],
    ignoresControlMode: false,
  },
  {
    id: 'T-043',
    from: 'ANY_NON_TERMINAL',
    on: ['PRMerged'],
    guard: (f, e) =>
      f.has_bound_pr === true &&
      !f.has_running_run &&
      e.type === 'PRMerged' &&
      e.source === 'github',
    guardText: '已绑定 GitHub PR 合并且无在跑 Run',
    to: 'S-DONE',
    effects: [
      { kind: 'CancelPendingRuns' },
      { kind: 'CancelTimer', timer: 'human_review_ttl' },
      { kind: 'CancelTimer', timer: 'clarification_ttl' },
      { kind: 'CleanWorkspace' },
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-044',
    from: 'ANY_NON_TERMINAL',
    on: ['PRClosed'],
    guard: (f, e) =>
      f.has_bound_pr === true &&
      !f.has_running_run &&
      e.type === 'PRClosed' &&
      e.source === 'github',
    guardText: '已绑定 GitHub PR 未合并关闭且无在跑 Run',
    to: 'S-ABANDONED',
    effects: [
      { kind: 'CancelPendingRuns' },
      { kind: 'CancelTimer', timer: 'human_review_ttl' },
      { kind: 'CancelTimer', timer: 'clarification_ttl' },
      { kind: 'CleanWorkspace' },
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-045',
    from: 'S-HUMAN_REVIEW',
    on: ['CIPassed'],
    guard: (f, e) =>
      f.has_bound_pr === true &&
      f.awaiting_ci_review === true &&
      e.type === 'CIPassed' &&
      e.source === 'github',
    guardText: '人工等待由 CI 触发且已绑定 GitHub PR 检查通过',
    to: 'S-PR_OPEN',
    effects: [{ kind: 'CancelTimer', timer: 'human_review_ttl' }],
    ignoresControlMode: false,
  },
  {
    id: 'T-046',
    from: 'S-PR_OPEN',
    on: ['ReviewChangesRequested'],
    guard: (f) => (f.revision_rounds ?? 0) < (f.max_revision_rounds ?? DEFAULT_REVIEW_MAX_ROUNDS),
    guardText: 'revision_rounds < max_revision_rounds',
    to: 'S-REVISING',
    effects: [nextRun('revise')],
    ignoresControlMode: false,
  },
  {
    id: 'T-047',
    from: 'S-PR_OPEN',
    on: ['ReviewChangesRequested'],
    guard: (f) => (f.revision_rounds ?? 0) >= (f.max_revision_rounds ?? DEFAULT_REVIEW_MAX_ROUNDS),
    guardText: 'revision_rounds >= max_revision_rounds',
    to: 'S-HUMAN_REVIEW',
    effects: [
      { kind: 'NotifyHuman', reason: 'revision_limit_reached' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },
  {
    id: 'T-048',
    from: 'S-REVISING',
    on: ['RevisionPushed'],
    guard: null,
    guardText: '—',
    to: 'S-PR_OPEN',
    effects: [],
    ignoresControlMode: false,
  },

  // ── 通用规则：全部阶段态 ──
  // 避免为每个阶段重复写六遍失败分支
  {
    id: 'T-030',
    from: 'ANY_STAGE',
    on: ['RunFailed', 'RunTimeout', 'RunStalled'],
    guard: (f, e) => !blockedCiRepair(f, e) && f.stage_attempts < f.max_stage_attempts,
    guardText: '未达阶段重试上限且 CI 返工未因目标过期或零改动受阻',
    to: 'SELF',
    effects: [nextRun('SAME')],
    ignoresControlMode: false,
  },
  {
    id: 'T-031',
    from: 'ANY_STAGE',
    on: ['RunFailed', 'RunTimeout', 'RunStalled'],
    // 提交消息拒绝的 RunFailed 携带闭合 reason；transition() 保留该人工审查理由。
    guard: (f, e) => blockedCiRepair(f, e) || f.stage_attempts >= f.max_stage_attempts,
    guardText: '已达阶段重试上限或 CI 返工目标过期或零改动',
    to: 'S-HUMAN_REVIEW',
    effects: [
      { kind: 'NotifyHuman', reason: 'stage_retries_exhausted' },
      { kind: 'StartTimer', timer: 'human_review_ttl' },
    ],
    ignoresControlMode: false,
  },

  // ── 通用规则：全部非终态。无视 control_mode ──
  {
    id: 'T-040',
    from: 'ANY_NON_TERMINAL',
    on: ['Cancelled'],
    guard: (f, e) => e.type !== 'Cancelled' || e.reason !== 'issue_closed' || !f.has_bound_pr,
    guardText: '显式取消或 issue 关闭且无已绑定 PR',
    to: 'S-ABANDONED',
    // 终态不留 pending timer：两类 TTL 都取消（clarification_ttl 此前会泄漏，
    // 残留行会让 timer_due_idx 每轮扫到、advance 又因状态不匹配无法 Consume）。
    effects: [
      { kind: 'CancelRun' },
      { kind: 'CancelTimer', timer: 'clarification_ttl' },
      { kind: 'CancelTimer', timer: 'human_review_ttl' },
      { kind: 'CleanWorkspace' },
    ],
    ignoresControlMode: true,
  },
  {
    id: 'T-041',
    from: 'ANY_NON_TERMINAL',
    on: ['UnrecoverableError'],
    guard: null,
    guardText: '—',
    to: 'S-FAILED',
    // 终态不留 pending timer（理由同 T-040）；现场仍然保留供诊断。
    effects: [
      { kind: 'CancelTimer', timer: 'clarification_ttl' },
      { kind: 'CancelTimer', timer: 'human_review_ttl' },
      { kind: 'PreserveWorkspace' },
    ],
    ignoresControlMode: true,
  },
]
