/**
 * 转移函数的类型定义。
 *
 * 定义处：docs/04-state-machine.md
 *
 * 本目录受 ADR-0003 的纯函数约束管辖，由两处强制：
 *   - .dependency-cruiser.cjs 的 transition-must-be-pure（import 层面）
 *   - scripts/check-purity.ts（全局层面：Date.now / Math.random / process）
 */

import type { CiFailureEvidence } from '../../shared/ci.js'
import type { ControlMode, Stage, TaskStatus, TransitionId } from '../../shared/ids.js'
import type { TransitionTimerKind } from '../../shared/timers.js'

// ─────────────────────────────── 事件 ───────────────────────────────

export type TransitionEvent =
  | { readonly type: 'FeedbackTriaged' }
  | { readonly type: 'Dispatch' }
  | { readonly type: 'RunSucceeded'; readonly stage: Stage }
  | {
      readonly type: 'RunFailed'
      readonly stage: Stage
      readonly reason?:
        | 'commit_message_rejected'
        | 'empty_develop_diff'
        | 'ci_repair_target_changed'
    }
  | { readonly type: 'RunTimeout'; readonly stage: Stage }
  /** 无进展超过 stage 阈值（supervisor 或 patrol 判定）；行为与 RunTimeout 相同 */
  | { readonly type: 'RunStalled'; readonly stage: Stage }
  /**
   * 澄清答复（T-007）。
   *
   * `feedbackId` 可选：带上时 `LinkFeedback` 真的把该 feedback 关联到 task
   * （人工经 `keel answer` 回答的路径）；不带时维持「记录意图」的历史行为 ——
   * 事件仍可重放，不因为多了一个字段就改变旧语义。
   */
  | { readonly type: 'ClarificationReceived'; readonly feedbackId?: string }
  | { readonly type: 'TimerFired'; readonly timer: TransitionTimerKind }
  | { readonly type: 'CapabilityRequested'; readonly capability: string }
  | { readonly type: 'ArtifactCommitted'; readonly kind: string }
  | { readonly type: 'PolicyEvaluated'; readonly decision: string }
  | { readonly type: 'HumanApproved'; readonly repairCi?: boolean }
  | { readonly type: 'HumanRejected' }
  | { readonly type: 'HumanRequestedRework' }
  /**
   * CI 结果必须带来源：模拟结果与真实 GitHub Actions 在事件流里必须可区分。
   * 用一个必填字段而不是默认值 —— 默认值会让「忘了传」悄悄变成「真 CI」。
   */
  | { readonly type: 'CIPassed'; readonly source: CiSource; readonly headSha?: string }
  | {
      readonly type: 'CIFailed'
      readonly source: CiSource
      readonly headSha?: string
      readonly prNumber?: number
      readonly evidence?: CiFailureEvidence
    }
  /**
   * PR 已合并 —— 这是完成（S-DONE）的唯一入口。
   * `mergedAt` / `mergeSha` 来自 GitHub，响应缺失时 mergeSha 为 null，不本地编造。
   */
  | {
      readonly type: 'PRMerged'
      readonly source: CiSource
      readonly mergedAt: string
      readonly mergeSha: string | null
    }
  /** PR 未合并即关闭：交付物没有落地，任务放弃并留证 */
  | {
      readonly type: 'PRClosed'
      readonly source: CiSource
      readonly closedAt: string | null
      readonly reason: 'pr_closed_unmerged'
    }
  /** 外部 PR 审核要求修改：进入 S-REVISING 或超过上限转 S-HUMAN_REVIEW */
  | {
      readonly type: 'ReviewChangesRequested'
      readonly prNumber: number
      readonly commentId: number
      readonly headSha: string
      readonly reviewer: string
      readonly sanitizedBody?: string
      readonly repoId?: string
    }
  /** 返工验证通过并普通推送到原 PR 分支后，回到 S-PR_OPEN 继续等待 */
  | {
      readonly type: 'RevisionPushed'
      readonly prNumber: number
      readonly headSha: string
      readonly revisionRound: number
      readonly reviewCommentId: number
    }
  /**
   * 取消（T-040）。缺省来源是人工 / 外部命令。
   *
   * 自动对账发现 issue 已被关闭时带 `reason: 'issue_closed'` 与 `closed_at`：
   * 弃单证据必须能区分「人没来决策」与「工作对象已不存在」（issue #82）。
   */
  | {
      readonly type: 'Cancelled'
      readonly reason?: 'issue_closed'
      /** GitHub 返回的 issue 关闭时间；`null` = 响应里没有（不编造） */
      readonly closed_at?: string | null
    }
  | { readonly type: 'UnrecoverableError' }

export type TransitionEventType = TransitionEvent['type']

/** CI 结果来源 —— 事件流据此回答「这次 CI 是真跑的，还是模拟的」 */
export type CiSource = 'simulated' | 'github'

// ─────────────────────────────── Facts ───────────────────────────────

/**
 * guard 的输入。
 *
 * 全部来自 Fact Plane —— 这是转移可重放的前提。
 * 若这里混入实时查询外部系统的结果，同一次重放就会得到不同结论。
 */
export interface TransitionFacts {
  readonly has_bound_pr?: boolean
  readonly awaiting_ci_review?: boolean
  readonly ci_repair_allowed?: boolean
  readonly has_running_run?: boolean
  /** A-StageOutcome 的 verdict。守卫读的是枚举，不是自由文本 */
  readonly verdict: string | null
  /** pm 阶段的 details.needs_design，区分 T-003 与 T-004 */
  readonly needs_design: boolean
  /** 已用的 develop 尝试次数 */
  readonly dev_attempts: number
  readonly max_dev_attempts: number
  /** 当前阶段已用的尝试次数（T-030 / T-031 用） */
  readonly stage_attempts: number
  readonly max_stage_attempts: number
  /** capability_request 判定点的 Policy 结论 */
  readonly capability_allowed: boolean
  /** 当前 PR 已触发的外部审核返工轮数（T-046 / T-047 用） */
  readonly revision_rounds?: number
  /** 每个 PR 外部审核返工的轮数上限（T-046 / T-047 用） */
  readonly max_revision_rounds?: number
}

// ─────────────────────────────── 副作用 ───────────────────────────────

/**
 * 副作用只作为**返回值中的描述**，不在转移函数内执行（ADR-0003 硬约束）。
 * 由外层执行器实施，并负责幂等（docs/04-state-machine.md §5.2）。
 */
export type SideEffect =
  | { readonly kind: 'CreateTask' }
  | { readonly kind: 'LinkFeedback' }
  | {
      readonly kind: 'CreateRun'
      /** 'SAME' = 当前阶段（通用重试规则 T-030 用），由外层执行器从 Run 上下文解析 */
      readonly stage: Stage | 'SAME'
      readonly attempt: 'first' | 'next'
    }
  | { readonly kind: 'FreezeRfc' }
  | { readonly kind: 'EvaluatePolicy'; readonly point: string }
  /** 幂等：分支名由 task_id 决定，非随机 */
  | { readonly kind: 'CreateBranch' }
  /** 幂等：先按 head 分支查已有 PR */
  | { readonly kind: 'CreatePullRequest' }
  | { readonly kind: 'NotifyHuman'; readonly reason: string }
  | { readonly kind: 'AskUser' }
  | { readonly kind: 'StartTimer'; readonly timer: TransitionTimerKind }
  | { readonly kind: 'CancelTimer'; readonly timer: TransitionTimerKind }
  /**
   * 收割副作用:把该 task 到期 pending 的 timer 置 fired(T-008 / T-028)。
   * 必须在 advance 同一事务内执行(claim 只锁不标;fired 属于转移原子性)——
   * 见 docs/04-state-machine.md §5.2 / issue #24 方案 A。
   */
  | { readonly kind: 'ConsumeTimer'; readonly timer: TransitionTimerKind }
  | { readonly kind: 'CancelRun' }
  | { readonly kind: 'CancelPendingRuns' }
  | { readonly kind: 'CleanWorkspace' }
  /** S-FAILED 刻意保留现场供诊断 */
  | { readonly kind: 'PreserveWorkspace' }
  | { readonly kind: 'RecordReason' }
  | { readonly kind: 'MaybeAutoMerge' }

// ─────────────────────────────── 规则 ───────────────────────────────

/** from 的特殊取值：null = ∅（初态创建） */
export type TransitionFrom = TaskStatus | 'ANY_STAGE' | 'ANY_NON_TERMINAL' | null
/** to 的特殊取值：SELF = 自环（同状态） */
export type TransitionTo = TaskStatus | 'SELF'

export interface TransitionRule {
  readonly id: TransitionId
  readonly from: TransitionFrom
  readonly on: readonly TransitionEventType[]
  /** null = 无 guard（文档中的「—」） */
  readonly guard: ((facts: TransitionFacts, event: TransitionEvent) => boolean) | null
  /** guard 的文字形式，与文档对照用 */
  readonly guardText: string
  readonly to: TransitionTo
  readonly effects: readonly SideEffect[]
  /** 是否无视 control_mode。仅 T-040 / T-041 —— 取消与不可恢复错误无论谁在驾驶都生效 */
  readonly ignoresControlMode: boolean
}

// ─────────────────────────────── 结果 ───────────────────────────────

export type TransitionResult =
  | {
      readonly matched: true
      readonly id: TransitionId
      readonly from: TaskStatus
      readonly next_status: TaskStatus
      readonly effects: readonly SideEffect[]
    }
  | {
      readonly matched: false
      readonly reason: 'no_rule' | 'control_mode_not_auto' | 'guard_failed'
      readonly detail: string
    }

export type { ControlMode, TaskStatus, TransitionId }
