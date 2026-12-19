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
