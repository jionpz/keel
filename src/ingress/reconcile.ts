/**
 * issue 关闭对账 —— poller 每轮把非终态的 managed workflow 与 GitHub issue 现状对齐。
 *
 * 已绑定 PR 的 workflow 由 PR 事实收口，issue 关闭不触发取消。
 */

import type { Result } from '../contracts/errors.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import { issueUrlFor } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'

/** 已接入、非终态的 GitHub issue 工作流 —— 对账输入 */
export interface IngestedTask {
  readonly taskId: string
  readonly status: ManagedWorkflowStatus
  /** `owner/repo#n` —— 与 `managed_workflow.external_issue` 同源 */
  readonly externalRef: string
  readonly remoteUrl: string
  readonly hasBoundPr?: boolean
  readonly engine?: 'managed'
}

/** issue 现状。`closed_at` 原样来自 GitHub，缺失时是 null，不本地补时间 */
export interface IssueState {
  readonly state: 'open' | 'closed'
  readonly closedAt: string | null
}

export interface CancelOutcome {
  readonly advanced: boolean
  readonly transitionId: string | null
  readonly reason: string | null
}

export interface ReconcileDeps {
  readonly listIngestedTasks: () => Promise<readonly IngestedTask[]>
  readonly issueState: (remoteUrl: string, issueNumber: number) => Promise<Result<IssueState>>
  readonly cancelTask: (
    task: IngestedTask,
    issue: IssueState,
    now: string,
  ) => Promise<Result<CancelOutcome>>
  /** 错误 detail 的脱敏入口（remote URL 可能含 userinfo） */
  readonly redactDetail: (detail: string) => string
  readonly now: () => string
  readonly log: (line: Record<string, unknown>) => void
}

export interface ReconcileStats {
  readonly checked: number
  readonly cancelled: number
  readonly skipped: number
  readonly errors: number
}

export interface ReconcileOptions {
  /** SIGTERM / SIGINT 后返回 true：不再发起新的对账请求 */
  readonly shouldStop?: () => boolean
  readonly canAccessRemote?: ((remoteUrl: string) => boolean) | undefined
}

const EXTERNAL_REF_NUMBER = /^[^#]+#(\d+)$/

/**
 * 关闭是否等于取消。
 * PR 开出后交付物在 PR 上继续收口，issue 关闭不触发取消。
 */
export function cancellationApplies(_status: ManagedWorkflowStatus, hasBoundPr = false): boolean {
  return !hasBoundPr
}

/**
 * 跑一轮对账。
 * `openRefs` 是本轮扫描里见过的 open issue；见过的直接跳过，零额外请求。
 */
export async function reconcileClosedIssues(
  deps: ReconcileDeps,
  openRefs: ReadonlySet<string>,
  opts: ReconcileOptions = {},
): Promise<ReconcileStats> {
  const shouldStop = opts.shouldStop ?? (() => false)

  let checked = 0
  let cancelled = 0
  let skipped = 0
  let errors = 0

  for (const task of await deps.listIngestedTasks()) {
    if (shouldStop()) break
    if (opts.canAccessRemote !== undefined && !opts.canAccessRemote(task.remoteUrl)) {
      skipped += 1
      continue
    }

    if (openRefs.has(task.externalRef)) continue
    const issueNumber = parseIssueNumber(task.externalRef)
    const parsed = parseRemoteUrl(task.remoteUrl)
    if (
      issueNumber !== undefined &&
      parsed.ok &&
      openRefs.has(issueUrlFor(parsed.value, issueNumber))
    )
      continue

    if (!cancellationApplies(task.status, task.hasBoundPr)) {
      skipped += 1
      deps.log({
        ts: deps.now(),
        event: 'reconcile_skipped',
        engine: task.engine ?? 'managed',
        ref: task.externalRef,
        task: task.taskId,
        status: task.status,
        reason: 'bound_pr',
      })
      continue
    }

    if (issueNumber === undefined) {
      errors += 1
      deps.log({
        ts: deps.now(),
        event: 'reconcile_error',
        ref: task.externalRef,
        kind: 'PROTOCOL_ERROR',
        detail: 'external_ref 缺少 issue 编号',
      })
      continue
    }

    const issue = await deps.issueState(task.remoteUrl, issueNumber)
    if (!issue.ok) {
      errors += 1
      deps.log({
        ts: deps.now(),
        event: 'reconcile_error',
        ref: task.externalRef,
        kind: issue.error.kind,
        detail: deps.redactDetail(issue.error.detail),
      })
      continue
    }
    checked += 1

    if (issue.value.state !== 'closed') continue
    if (shouldStop()) break

    const result = await deps.cancelTask(task, issue.value, deps.now())
    if (!result.ok) {
      errors += 1
      deps.log({
        ts: deps.now(),
        event: 'reconcile_error',
        ref: task.externalRef,
        kind: result.error.kind,
        detail: deps.redactDetail(result.error.detail),
      })
      continue
    }
    if (!result.value.advanced) {
      deps.log({
        ts: deps.now(),
        event: 'reconcile_noop',
        ref: task.externalRef,
        task: task.taskId,
        reason: result.value.reason,
      })
      continue
    }

    cancelled += 1
    deps.log({
      ts: deps.now(),
      event: 'reconcile_cancelled',
      engine: task.engine ?? 'managed',
      ref: task.externalRef,
      task: task.taskId,
      from: task.status,
      transition: result.value.transitionId,
      closed_at: issue.value.closedAt,
    })
  }

  return { checked, cancelled, skipped, errors }
}

/** 从 `owner/repo#n` 取 issue 编号；形状不对返回 undefined（由调用方记 error） */
export function parseIssueNumber(externalRef: string): number | undefined {
  const m = EXTERNAL_REF_NUMBER.exec(externalRef)
  if (m === null) return undefined
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
