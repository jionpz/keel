import { expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { createStopToken } from '../../ingress/poller.js'
import { createGitHubReadComponents } from './github-read.js'
import type { ServiceComponentContext } from './runtime.js'

const reads = vi.hoisted(() => ({
  checks: vi.fn(),
  reviews: vi.fn(),
  supplements: vi.fn(),
}))
vi.mock('../managed/check-gateway.js', () => ({ runCheckGatewayOnce: reads.checks }))
vi.mock('../managed/pr-review-poller.js', () => ({
  pollManagedPrReviewReworkDetailedOnce: reads.reviews,
}))
vi.mock('../managed/spec-supplement-sync.js', () => ({
  syncManagedSpecSupplements: reads.supplements,
}))

it('慢 PR 评论没有占住 CI 通道，评论消费不冒充检查证据，停机时等待在途读取', async () => {
  let finishReviews!: () => void
  reads.reviews
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishReviews = resolve
      })
      return ok({ failures: [], outcomes: [{ outcome: 'revising' }] })
    })
    .mockResolvedValue(ok({ failures: [], outcomes: [] }))
  reads.checks
    .mockResolvedValueOnce(ok({ targetId: 'target', status: 'READY', taskId: 'task' }))
    .mockResolvedValue(ok(null))
  reads.supplements.mockResolvedValue({ applied: [] })

  const stop = createStopToken()
  const reports = vi.fn<NonNullable<ServiceComponentContext['reportHealth']>>(async () => undefined)
  const gateway: PullRequestStateGateway = {
    getPullRequest: async () => err(makeError('NOT_FOUND', 'fixture')),
  }
  const [reader] = createGitHubReadComponents({
    issues: {} as IssueGateway,
    pullRequestStates: gateway,
    checks: {
      checks: { observeRequiredChecks: async () => err(makeError('NOT_FOUND', 'fixture')) },
    },
    checkIntervalMs: 3,
    issueScanIntervalMs: 100,
    reviewRework: { trustedReviewers: ['reviewer'], hmacSecret: '', maxRounds: 2 },
  })
  let stopped = false
  const running = reader
    ?.run?.({
      now: () => '2026-12-18T00:00:00.000Z',
      instanceId: 'reader',
      heartbeat: async () => undefined,
      reportHealth: reports,
      stop,
    })
    .finally(() => {
      stopped = true
    })
  try {
    await vi.waitFor(() => {
      expect(reads.reviews).toHaveBeenCalledTimes(1)
      expect(reads.checks.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(reports).toHaveBeenCalledWith(
        expect.objectContaining({
          checkpoint: expect.objectContaining({ read_phase: 'checks', target_id: 'target' }),
          scanCompleted: true,
          consumeCompleted: true,
        }),
      )
    })
    stop.request()
    expect(stopped).toBe(false)
  } finally {
    stop.request()
    finishReviews?.()
    await running
  }
  expect(stopped).toBe(true)
  expect(reports).toHaveBeenCalledWith(
    expect.objectContaining({
      checkpoint: expect.objectContaining({ read_phase: 'pr_review', pr_review_reworks: 1 }),
      scanCompleted: false,
      consumeCompleted: false,
    }),
  )
})

it('在途 Issue 需求按自己的周期读取，不随更快的 CI 轮询重复读', async () => {
  vi.useFakeTimers()
  reads.checks.mockReset().mockResolvedValue(ok(null))
  reads.supplements.mockReset().mockResolvedValue({ applied: [] })
  const stop = createStopToken()
  const unavailable = async () => err<never>(makeError('NOT_FOUND', 'fixture'))
  const [reader] = createGitHubReadComponents({
    issues: {} as IssueGateway,
    pullRequestStates: { getPullRequest: unavailable },
    checks: { checks: { observeRequiredChecks: unavailable } },
    checkIntervalMs: 2,
    issueScanIntervalMs: 60,
  })
  const running = reader?.run?.({
    now: () => new Date().toISOString(),
    instanceId: 'reader',
    heartbeat: async () => undefined,
    stop,
  })
  try {
    await vi.advanceTimersByTimeAsync(59)
    expect(reads.supplements).toHaveBeenCalledTimes(1)
    expect(reads.checks.mock.calls.length).toBeGreaterThan(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads.supplements).toHaveBeenCalledTimes(2)
  } finally {
    stop.request()
    await running
    vi.useRealTimers()
  }
})

it('spec_supplements 单工作流故障隔离后诚实上报 DEGRADED 与失败数，不阻断健康应用与 CI 观察', async () => {
  reads.checks.mockReset().mockResolvedValue(ok(null))
  reads.supplements.mockReset().mockResolvedValue({
    checkedWorkflows: 2,
    applied: [{ workflowId: 'wf-ok', issueNumber: 2, phase: 'post_pr_rework', outcome: 'applied' }],
    failures: [
      {
        workflowId: 'wf-bad',
        issueNumber: 1,
        error: makeError('CONFLICT', '单工作流同步失败'),
      },
    ],
  })
  const stop = createStopToken()
  const reports = vi.fn<NonNullable<ServiceComponentContext['reportHealth']>>(async () => undefined)
  const unavailable = async () => err<never>(makeError('NOT_FOUND', 'fixture'))
  const [reader] = createGitHubReadComponents({
    issues: {} as IssueGateway,
    pullRequestStates: { getPullRequest: unavailable },
    checks: { checks: { observeRequiredChecks: unavailable } },
    checkIntervalMs: 5,
    issueScanIntervalMs: 20,
  })
  const running = reader?.run?.({
    now: () => '2026-12-18T00:00:00.000Z',
    instanceId: 'reader',
    heartbeat: async () => undefined,
    reportHealth: reports,
    stop,
  })
  try {
    await vi.waitFor(() => {
      expect(reports).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DEGRADED',
          reasonCode: 'CONFLICT',
          checkpoint: expect.objectContaining({
            read_phase: 'spec_supplements',
            spec_supplements_applied: 1,
            spec_supplements_failed_count: 1,
          }),
        }),
      )
    })
  } finally {
    stop.request()
    await running
  }
})

it('spec_supplements 单个工作流局部失败不触发整条通道 8x 退避，且 hasMoreDue 时按 1s 协作排干', async () => {
  vi.useFakeTimers()
  reads.checks.mockReset().mockResolvedValue(ok(null))
  reads.supplements
    .mockReset()
    // 第 1 次：1/128 失败且 hasMoreDue=true → 必须上报 DEGRADED，但 1s 后继续排干剩余到期批次
    .mockResolvedValueOnce({
      checkedWorkflows: 128,
      applied: [],
      hasMoreDue: true,
      failures: [
        {
          workflowId: 'wf-partial',
          issueNumber: 1,
          stage: 'list_comments',
          status: 'incomplete',
          truncated: true,
          error: makeError('CONFLICT', '单工作流截断'),
        },
      ],
    })
    // 第 2 次：仍局部失败但无更多到期 → 按原定 issueScanIntervalMs(60s) 休眠，绝不指数退避到 120s/480s
    .mockResolvedValueOnce({
      checkedWorkflows: 10,
      applied: [],
      hasMoreDue: false,
      failures: [
        {
          workflowId: 'wf-partial',
          issueNumber: 1,
          stage: 'list_comments',
          status: 'incomplete',
          truncated: true,
          error: makeError('CONFLICT', '单工作流截断'),
        },
      ],
    })
    // 第 3 次：整主机限流 → 禁止 1s 排干，按退避休眠
    .mockResolvedValueOnce({
      checkedWorkflows: 1,
      applied: [],
      hasMoreDue: true,
      hostRateLimited: true,
      failures: [
        {
          workflowId: 'wf-rl',
          issueNumber: 2,
          stage: 'get_issue',
          status: 'failed',
          error: makeError('HARNESS_UNAVAILABLE', 'GitHub rate limit'),
        },
      ],
    })
    .mockResolvedValue({ checkedWorkflows: 0, applied: [], hasMoreDue: false })

  const stop = createStopToken()
  const unavailable = async () => err<never>(makeError('NOT_FOUND', 'fixture'))
  const [reader] = createGitHubReadComponents({
    issues: {} as IssueGateway,
    pullRequestStates: { getPullRequest: unavailable },
    checks: { checks: { observeRequiredChecks: unavailable } },
    checkIntervalMs: 5_000,
    issueScanIntervalMs: 60_000,
  })
  const running = reader?.run?.({
    now: () => new Date().toISOString(),
    instanceId: 'reader',
    heartbeat: async () => undefined,
    stop,
  })
  try {
    // 第 1 次立即执行
    await vi.advanceTimersByTimeAsync(0)
    expect(reads.supplements).toHaveBeenCalledTimes(1)

    // hasMoreDue=true 且非整批/主机故障 → 1_000ms 后快速协作排干第 2 次（无需等待 60s）
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reads.supplements).toHaveBeenCalledTimes(2)

    // 第 2 次局部失败但无更多到期 → 59_999ms 时未触发，60_000ms 时准时触发第 3 次（无 2x/8x 退避）
    await vi.advanceTimersByTimeAsync(59_999)
    expect(reads.supplements).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads.supplements).toHaveBeenCalledTimes(3)

    // 第 3 次 hostRateLimited=true 即使 hasMoreDue=true 也禁止 1s 排干
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reads.supplements).toHaveBeenCalledTimes(3)
  } finally {
    stop.request()
    await running
    vi.useRealTimers()
  }
})
