import { describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import {
  type CancelOutcome,
  cancellationApplies,
  type IngestedTask,
  type IssueState,
  parseIssueNumber,
  type ReconcileDeps,
  reconcileClosedIssues,
} from './reconcile.js'

const NOW = '2026-10-28T00:00:00Z'

function makeTask(over: Partial<IngestedTask> = {}): IngestedTask {
  return {
    taskId: 'wf-1',
    status: 'READY',
    externalRef: 'o/r#1',
    remoteUrl: 'https://github.com/o/r.git',
    engine: 'managed',
    ...over,
  }
}

function harness(
  tasks: readonly IngestedTask[],
  opts: {
    readonly states?: Readonly<Record<string, IssueState>>
    readonly issueError?: ReturnType<typeof makeError>
    readonly cancelResult?: CancelOutcome
    readonly cancelError?: ReturnType<typeof makeError>
  } = {},
) {
  const queries: string[] = []
  const cancels: Array<{ taskId: string; closedAt: string | null; now: string }> = []
  const logs: Array<Record<string, unknown>> = []

  const deps: ReconcileDeps = {
    listIngestedTasks: async () => tasks,
    issueState: async (remoteUrl, n) => {
      queries.push(`${remoteUrl}#${n}`)
      if (opts.issueError !== undefined) return err(opts.issueError)
      const key = `o/r#${n}`
      return ok(opts.states?.[key] ?? { state: 'closed', closedAt: '2026-10-27T12:00:00Z' })
    },
    cancelTask: async (task, issue, now) => {
      cancels.push({ taskId: task.taskId, closedAt: issue.closedAt, now })
      if (opts.cancelError !== undefined) return err(opts.cancelError)
      return ok(
        opts.cancelResult ?? {
          advanced: true,
          transitionId: 'ManagedWorkflowCancelled',
          reason: null,
        },
      )
    },
    redactDetail: (detail) => detail.replace(/secret/g, '***'),
    now: () => NOW,
    log: (line) => logs.push(line),
  }

  return { deps, queries, cancels, logs }
}

describe('reconcileClosedIssues · managed workflow', () => {
  it('issue 已关闭且未绑定 PR → 触发取消并记录 closed_at', async () => {
    const { deps, cancels, logs } = harness([makeTask()], {
      states: { 'o/r#1': { state: 'closed', closedAt: '2026-10-27T09:30:00Z' } },
    })

    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 1, cancelled: 1, skipped: 0, errors: 0 })
    expect(cancels).toEqual([{ taskId: 'wf-1', closedAt: '2026-10-27T09:30:00Z', now: NOW }])
    expect(logs[0]).toMatchObject({
      event: 'reconcile_cancelled',
      engine: 'managed',
      ref: 'o/r#1',
      task: 'wf-1',
      from: 'READY',
      transition: 'ManagedWorkflowCancelled',
      closed_at: '2026-10-27T09:30:00Z',
    })
  })

  it('closed_at 缺失时保持 null —— 不本地编造时间', async () => {
    const { deps, cancels } = harness([makeTask()], {
      states: { 'o/r#1': { state: 'closed', closedAt: null } },
    })
    await reconcileClosedIssues(deps, new Set())
    expect(cancels[0]?.closedAt).toBeNull()
  })

  it('本轮 open 列表里见过 → 零请求、零动作', async () => {
    const { deps, queries, cancels, logs } = harness([makeTask()])
    const stats = await reconcileClosedIssues(deps, new Set(['o/r#1']))
    expect(stats).toEqual({ checked: 0, cancelled: 0, skipped: 0, errors: 0 })
    expect(queries).toEqual([])
    expect(cancels).toEqual([])
    expect(logs).toEqual([])
  })

  it('issue 仍然 open（只是不在 open 列表里）→ 不撤单', async () => {
    const { deps, queries, cancels } = harness([makeTask()], {
      states: { 'o/r#1': { state: 'open', closedAt: null } },
    })
    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 1, cancelled: 0, skipped: 0, errors: 0 })
    expect(queries).toHaveLength(1)
    expect(cancels).toEqual([])
  })

  it('多个工作流：只有不在 open 列表里的才回查', async () => {
    const { deps, queries, cancels } = harness(
      [
        makeTask({ taskId: 'wf-open', externalRef: 'o/r#1' }),
        makeTask({ taskId: 'wf-closed', externalRef: 'o/r#2', status: 'WAITING_HUMAN' }),
      ],
      { states: { 'o/r#2': { state: 'closed', closedAt: '2026-10-27T10:00:00Z' } } },
    )
    const stats = await reconcileClosedIssues(deps, new Set(['o/r#1']))
    expect(stats).toEqual({ checked: 1, cancelled: 1, skipped: 0, errors: 0 })
    expect(queries).toEqual(['https://github.com/o/r.git#2'])
    expect(cancels.map((c) => c.taskId)).toEqual(['wf-closed'])
  })

  it('已绑定 PR → 跳过对账，不查 GitHub，也不取消', async () => {
    const { deps, queries, cancels, logs } = harness([
      makeTask({
        taskId: 'wf-pr',
        status: 'WAITING_GATEWAY',
        externalRef: 'o/r#9',
        hasBoundPr: true,
      }),
    ])
    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 0, cancelled: 0, skipped: 1, errors: 0 })
    expect(queries).toEqual([])
    expect(cancels).toEqual([])
    expect(logs[0]).toMatchObject({
      event: 'reconcile_skipped',
      engine: 'managed',
      reason: 'bound_pr',
      task: 'wf-pr',
    })
  })
})

describe('reconcileClosedIssues · 错误隔离', () => {
  it('issue 状态查询失败 → 记 error，继续处理下一个工作流', async () => {
    const h = harness([makeTask({ taskId: 'wf-1', externalRef: 'o/r#1' })], {
      issueError: makeError('HARNESS_UNAVAILABLE', 'GitHub 502 secret'),
    })
    const cancelSpy = vi.fn(h.deps.cancelTask)
    const issueStateSpy = vi
      .fn(h.deps.issueState)
      .mockResolvedValueOnce(err(makeError('HARNESS_UNAVAILABLE', 'GitHub 502 secret')))
      .mockResolvedValueOnce(ok({ state: 'closed', closedAt: '2026-10-27T11:00:00Z' }))

    const stats = await reconcileClosedIssues(
      {
        ...h.deps,
        listIngestedTasks: async () => [
          makeTask({ taskId: 'wf-1', externalRef: 'o/r#1' }),
          makeTask({ taskId: 'wf-2', externalRef: 'o/r#2' }),
        ],
        issueState: issueStateSpy,
        cancelTask: cancelSpy,
      },
      new Set(),
    )

    expect(stats).toEqual({ checked: 1, cancelled: 1, skipped: 0, errors: 1 })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(h.logs[0]).toMatchObject({
      event: 'reconcile_error',
      detail: 'GitHub 502 ***',
    })
  })

  it('取消失败 → 记 error，不假装取消', async () => {
    const { deps, logs } = harness([makeTask()], {
      cancelError: makeError('WORKSPACE_ERROR', 'db failed'),
    })
    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 1, cancelled: 0, skipped: 0, errors: 1 })
    expect(logs[0]).toMatchObject({ event: 'reconcile_error', kind: 'WORKSPACE_ERROR' })
  })

  it('取消未推进（并发冲突）→ 记 noop，不计入 cancelled', async () => {
    const { deps, logs } = harness([makeTask()], {
      cancelResult: { advanced: false, transitionId: null, reason: 'workflow running' },
    })
    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 1, cancelled: 0, skipped: 0, errors: 0 })
    expect(logs[0]).toMatchObject({ event: 'reconcile_noop', reason: 'workflow running' })
  })

  it('external_ref 形状不对 → 记 error，不发请求、不取消', async () => {
    const { deps, queries, cancels } = harness([makeTask({ externalRef: 'invalid-ref' })])
    const stats = await reconcileClosedIssues(deps, new Set())
    expect(stats).toEqual({ checked: 0, cancelled: 0, skipped: 0, errors: 1 })
    expect(queries).toEqual([])
    expect(cancels).toEqual([])
  })

  it('停止信号 → 不再发起新的对账', async () => {
    const { deps, queries } = harness([makeTask()])
    const stats = await reconcileClosedIssues(deps, new Set(), { shouldStop: () => true })
    expect(stats).toEqual({ checked: 0, cancelled: 0, skipped: 0, errors: 0 })
    expect(queries).toEqual([])
  })
})

describe('cancellationApplies · 关闭≠取消的显式守卫', () => {
  it('未绑定 PR 的非终态关闭即取消，已绑定 PR 一律跳过', () => {
    const statuses: ManagedWorkflowStatus[] = ['ROUTING', 'READY', 'WAITING_HUMAN', 'PAUSED']
    for (const status of statuses) {
      expect(cancellationApplies(status, false)).toBe(true)
      expect(cancellationApplies(status, true)).toBe(false)
    }
  })
})

describe('parseIssueNumber', () => {
  it('从 owner/repo#n 取编号', () => {
    expect(parseIssueNumber('acme/keel#42')).toBe(42)
  })
  it('形状不对 / 编号非法 → undefined', () => {
    expect(parseIssueNumber('acme/keel')).toBeUndefined()
    expect(parseIssueNumber('acme/keel#0')).toBeUndefined()
  })
})
