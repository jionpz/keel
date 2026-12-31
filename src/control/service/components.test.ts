import { beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { createStopToken } from '../../ingress/poller.js'
import type { drainIssueWriteback } from '../issue-writeback.js'
import type { ManagedActionGatewayDeps } from '../managed/action-gateway.js'
import type { ManagedWorkflowWorker } from '../managed/workflow-runtime.js'
import { createManagedPoolComponent, createOutboxComponent } from './components.js'
import type { ServiceHealthRecord } from './health.js'
import { runService, type ServiceSignalSource } from './runtime.js'

const ticks = vi.hoisted(() => ({
  decision: vi.fn<() => Promise<Result<unknown>>>(),
  supervise: vi.fn<() => Promise<Result<unknown>>>(),
  ticket: vi.fn<() => Promise<Result<unknown>>>(),
  workflow: vi.fn<() => Promise<Result<unknown>>>(),
  reconcileActions: vi.fn<() => Promise<Result<readonly unknown[]>>>(),
  runActionOnce: vi.fn<() => Promise<Result<unknown>>>(),
  drainWriteback: vi.fn<typeof drainIssueWriteback>(),
  evaluateMerge:
    vi.fn<() => Promise<Result<readonly { outcome: string; taskId: string; error?: unknown }[]>>>(),
}))
vi.mock('../managed/ticket-tianwen.js', () => ({ tickPendingTicketTianwen: ticks.decision }))
vi.mock('../managed/tianwen-supervisor.js', () => ({ tickTianwenSupervisor: ticks.supervise }))
vi.mock('../managed/ticket-runtime.js', () => ({ tickManagedTicket: ticks.ticket }))
vi.mock('../managed/workflow-runtime.js', () => ({ tickManagedWorkflow: ticks.workflow }))
vi.mock('../managed/action-gateway.js', () => ({
  reconcileUncertainActions: ticks.reconcileActions,
  runActionGatewayOnce: ticks.runActionOnce,
}))
vi.mock('../issue-writeback.js', () => ({
  drainIssueWriteback: ticks.drainWriteback,
}))
vi.mock('../managed/merge-controller.js', () => ({
  evaluateAndQueueMergeForReadyTicket: ticks.evaluateMerge,
}))

const unavailable = async () => ({
  ...err(makeError('HARNESS_UNAVAILABLE', 'fixture')),
  usage: ZERO_USAGE,
})
const worker = {
  harness: 'pi',
  toolInventory: [],
  run: unavailable,
  decide: unavailable,
} as ManagedWorkflowWorker
const context = {
  stop: createStopToken(),
  now: () => '2026-12-04T10:00:00.000Z',
  instanceId: 'fixture',
  heartbeat: async () => undefined,
}

beforeEach(() => {
  for (const tick of Object.values(ticks)) tick.mockReset()
  ticks.decision.mockResolvedValue(ok(null))
  ticks.supervise.mockResolvedValue(ok(null))
  ticks.ticket.mockResolvedValue(ok(null))
  ticks.workflow.mockResolvedValue(ok(null))
  ticks.reconcileActions.mockResolvedValue(ok([]))
  ticks.runActionOnce.mockResolvedValue(ok(null))
  ticks.drainWriteback.mockResolvedValue(0)
  ticks.evaluateMerge.mockResolvedValue(ok([]))
})

describe('managed 调度', () => {
  it('交付等待远端、决策失败时，仍同时推进工作流和 ticket', async () => {
    const stop = createStopToken()
    let started!: () => void
    let completed!: () => void
    const deliveryStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const deliveryComplete = new Promise<void>((resolve) => {
      completed = resolve
    })
    ticks.decision.mockResolvedValue(err(makeError('CONFLICT', 'wrong decision identity')))
    ticks.evaluateMerge.mockImplementationOnce(async () => {
      started()
      await deliveryComplete
      return ok([])
    })
    const provider = { getPullRequest: vi.fn() }
    const health = vi.fn()
    const component = createManagedPoolComponent({
      worker,
      ticketWorkers: 1,
      intervalMs: 10,
      delivery: { pullRequestStates: provider, now: context.now },
    })
    const running = component.run?.({ ...context, stop, reportHealth: health })
    try {
      await deliveryStarted
      await vi.waitFor(() => {
        expect(ticks.ticket).toHaveBeenCalled()
        expect(ticks.workflow).toHaveBeenCalled()
        expect(health).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'DEGRADED', reasonCode: 'CONFLICT' }),
        )
      })
      expect(ticks.evaluateMerge).toHaveBeenCalledTimes(1)
      ticks.decision.mockResolvedValue(ok(null))
      await vi.waitFor(() => {
        expect(health.mock.lastCall?.[0]).toMatchObject({ status: 'RUNNING', reasonCode: null })
      })
    } finally {
      stop.request()
      completed()
      await running
    }
  })

  it('协调相或执行槽抛出非 Error 的 KeelError 对象时上报可读 detail 而非 [object Object]（#721-17）', async () => {
    const stop = createStopToken()
    ticks.supervise.mockRejectedValueOnce(makeError('CONFLICT', '无法取得工作流行锁，稍后重试'))
    const health = vi.fn()
    const component = createManagedPoolComponent({
      worker,
      ticketWorkers: 1,
      intervalMs: 10,
    })
    const running = component.run?.({ ...context, stop, reportHealth: health })
    try {
      await vi.waitFor(() => {
        expect(health).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 'DEGRADED',
            reasonCode: 'CONFLICT',
            detail: 'supervise: 无法取得工作流行锁，稍后重试',
          }),
        )
      })
      for (const call of health.mock.calls) {
        expect(String(call[0]?.detail ?? '')).not.toContain('[object Object]')
      }
    } finally {
      stop.request()
      await running
    }
  })
})

describe('outbox 回写投递', () => {
  it('在途对账结束时已请求停止，保留对账结果并由接班实例认领下一个出站动作', async () => {
    const stop = createStopToken()
    ticks.reconcileActions.mockImplementationOnce(async () => {
      stop.request()
      return ok([{ status: 'SUCCEEDED' }])
    })
    const outbox = createOutboxComponent({ deps: {} as ManagedActionGatewayDeps })
    const result = await outbox.tick?.({ ...context, stop })
    expect(result?.worked).toBe(true)
    expect(ticks.runActionOnce).not.toHaveBeenCalled()
    expect(ticks.drainWriteback).not.toHaveBeenCalled()
  })

  it('注入 issues 网关时每轮 tick 排出待投递 issue_delivery 并记录 writebacks_delivered', async () => {
    const issues = {
      listIssueComments: vi.fn(async () => ok({ comments: [], truncated: false })),
      getIssue: vi.fn(async () => err(makeError('NOT_FOUND', 'fixture'))),
      issueActor: vi.fn(),
      createIssueComment: vi.fn(),
      closeIssue: vi.fn(),
    } as unknown as IssueGateway
    const deps = {} as ManagedActionGatewayDeps
    let clock = context.now()
    const dispatchTime = '2026-12-04T10:00:01.000Z'
    let sampledAtDispatch: string | undefined
    ticks.drainWriteback.mockImplementationOnce(async (_gateway, _batchTime, options) => {
      clock = dispatchTime
      sampledAtDispatch = options?.readNow?.()
      return 2
    })

    const outbox = createOutboxComponent({ deps, issues })
    const res = await outbox.tick?.({ ...context, now: () => clock })

    expect(ticks.drainWriteback).toHaveBeenCalledWith(issues, '2026-12-04T10:00:00.000Z', {
      shouldStop: expect.any(Function),
      readNow: expect.any(Function),
    })
    expect(sampledAtDispatch).toBe(dispatchTime)
    expect(res).toMatchObject({
      worked: true,
      checkpoint: {
        phase: 'outbox',
        reconciled: 0,
        writebacks_delivered: 2,
      },
    })
  })
})

describe('managed 解耦执行池', () => {
  it('慢 ticket 执行期间 coordinator 仍非阻塞调度其他 workflow（inlineTicket=false）', async () => {
    const stop = createStopToken()
    let releaseTicket!: () => void
    const ticketStarted = new Promise<void>((resolve) => {
      ticks.ticket.mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>((done) => {
          releaseTicket = done
        })
        return ok({ taskId: 't-slow', stage: 'execute', status: 'READY' })
      })
    })
    let workflowInlineOption: unknown
    const workflowScheduled = new Promise<void>((resolve) => {
      ticks.workflow.mockImplementationOnce((async (
        _worker: unknown,
        _wfId: unknown,
        options?: { readonly inlineTicket?: boolean },
      ) => {
        workflowInlineOption = options
        resolve()
        return ok({ workflowId: 'w-fast', status: 'READY', action: 'materialized' })
      }) as () => Promise<Result<unknown>>)
    })

    const pool = createManagedPoolComponent({ worker, ticketWorkers: 1, intervalMs: 10 })
    const runPromise = pool.run?.({
      stop,
      now: () => '2026-12-04T10:00:00.000Z',
      instanceId: 'pool-fixture',
      heartbeat: async () => undefined,
    })

    await ticketStarted
    await workflowScheduled
    expect(workflowInlineOption).toEqual({ inlineTicket: false })

    stop.request()
    releaseTicket()
    await runPromise
  })

  it('ticketWorkers=2 时并发执行 2 个 ticket', async () => {
    const stop = createStopToken()
    let active = 0
    let maxActive = 0
    let releaseAll!: () => void
    const barrier = new Promise<void>((resolve) => {
      releaseAll = resolve
    })
    const twoRunning = new Promise<void>((resolve) => {
      ticks.ticket.mockImplementation(async () => {
        if (active >= 2 || stop.requested) return ok(null)
        active += 1
        maxActive = Math.max(maxActive, active)
        if (active === 2) resolve()
        await barrier
        active -= 1
        return ok({ taskId: 't', stage: 'execute', status: 'READY' })
      })
    })

    const pool = createManagedPoolComponent({ worker, ticketWorkers: 2, intervalMs: 10 })
    const runPromise = pool.run?.({
      stop,
      now: () => '2026-12-04T10:00:00.000Z',
      instanceId: 'pool-concurrency',
      heartbeat: async () => undefined,
    })

    await twoRunning
    expect(maxActive).toBe(2)

    stop.request()
    releaseAll()
    await runPromise
  })

  it('ticketWorkers=0 时仅运行 coordinator，不启动 ticket worker 槽位', async () => {
    const stop = createStopToken()
    const workflowRan = new Promise<void>((resolve) => {
      ticks.workflow.mockImplementationOnce(async () => {
        resolve()
        return ok({ workflowId: 'w-coord', status: 'READY', action: 'planned' })
      })
    })

    const pool = createManagedPoolComponent({ worker, ticketWorkers: 0, intervalMs: 10 })
    const runPromise = pool.run?.({
      stop,
      now: () => '2026-12-04T10:00:00.000Z',
      instanceId: 'pool-zero-workers',
      heartbeat: async () => undefined,
    })

    await workflowRan
    stop.request()
    await runPromise
    expect(ticks.ticket).not.toHaveBeenCalled()
  })

  it('issue #299: 持续 Result 失败与异常上报 DEGRADED 与原因、去重不刷屏、恢复后清除', async () => {
    const idleStop = createStopToken()
    const idleHealth: ServiceHealthRecord[] = []
    const noopSignals: ServiceSignalSource = { on() {}, off() {} }
    let idleChecks = 0
    ticks.workflow.mockImplementation(async () => {
      idleChecks += 1
      if (idleChecks >= 3) idleStop.request()
      return ok(null)
    })
    await runService({
      components: [createManagedPoolComponent({ worker, ticketWorkers: 1, intervalMs: 2 })],
      externalStop: idleStop,
      signals: noopSignals,
      heartbeatMs: 5_000,
      onLog() {},
      recordHealth: async (r) => {
        if (r.component === 'managed') idleHealth.push(r)
      },
    })
    expect(idleHealth.map((r) => r.status)).toEqual(['STARTING', 'RUNNING', 'STOPPED'])
    expect(idleHealth.every((r) => r.reasonCode === null)).toBe(true)

    const stop = createStopToken()
    const records: ServiceHealthRecord[] = []
    const logs: Record<string, unknown>[] = []
    let ticketCalls = 0
    let workflowCalls = 0
    let decisionOkCalls = 0
    let failMode = true
    let ticketRecovered = false
    let workflowRecovered = false

    ticks.decision.mockImplementation(async () => {
      decisionOkCalls += 1
      if (decisionOkCalls === 1) {
        return ok({ taskId: 'd-1', requestId: 'r-1', status: 'READY' })
      }
      return ok(null)
    })
    ticks.ticket.mockImplementation(async () => {
      ticketCalls += 1
      if (failMode) return err(makeError('CONFLICT', 'ticket lease conflict'))
      if (!ticketRecovered) {
        ticketRecovered = true
        if (workflowRecovered) stop.request()
        return ok({ taskId: 't-ok', stage: 'execute', status: 'READY' })
      }
      if (workflowRecovered) stop.request()
      return ok(null)
    })
    ticks.workflow.mockImplementation(async () => {
      workflowCalls += 1
      if (failMode) throw new Error('workflow coordinator boom')
      workflowRecovered = true
      if (ticketRecovered) stop.request()
      return ok(null)
    })

    const phaseTimer = setTimeout(() => {
      failMode = false
    }, 60)

    try {
      await runService({
        components: [createManagedPoolComponent({ worker, ticketWorkers: 1, intervalMs: 2 })],
        externalStop: stop,
        signals: noopSignals,
        heartbeatMs: 5_000,
        onLog: (line) => {
          logs.push(line)
        },
        recordHealth: async (r) => {
          if (r.component === 'managed') records.push(r)
        },
      })
    } finally {
      clearTimeout(phaseTimer)
    }

    expect(decisionOkCalls).toBeGreaterThanOrEqual(2)
    expect(ticketCalls).toBeGreaterThan(5)
    expect(workflowCalls).toBeGreaterThan(5)

    const degraded = records.filter((r) => r.status === 'DEGRADED')
    expect(degraded.length).toBeGreaterThanOrEqual(1)
    expect(degraded.length).toBeLessThan(Math.min(ticketCalls, workflowCalls))
    expect(
      degraded.some((r) => r.reasonCode === 'CONFLICT' && (r.detail ?? '').includes('ticket:0')),
    ).toBe(true)
    expect(degraded.some((r) => (r.detail ?? '').includes('workflow coordinator boom'))).toBe(true)

    const degradedLogs = logs.filter((l) => l.event === 'component_degraded')
    expect(degradedLogs.length).toBeGreaterThanOrEqual(1)
    expect(degradedLogs.length).toBeLessThanOrEqual(3)

    const lastRunningBeforeStop = [...records]
      .reverse()
      .find((r) => r.status === 'RUNNING' && r.lastSuccessAt !== null)
    expect(lastRunningBeforeStop).toBeDefined()
    expect(lastRunningBeforeStop?.reasonCode).toBeNull()
    expect(lastRunningBeforeStop?.detail).toBeNull()
  })

  it('#544 outbox 对账失败不中止后续 action/writeback，报告 DEGRADED 并随恢复清零', async () => {
    const issues = {
      listIssueComments: vi.fn(async () => ok({ comments: [], truncated: false })),
      getIssue: vi.fn(async () => err(makeError('NOT_FOUND', 'fixture'))),
      issueActor: vi.fn(),
      createIssueComment: vi.fn(),
      closeIssue: vi.fn(),
    } as unknown as IssueGateway
    ticks.reconcileActions.mockResolvedValueOnce(err(makeError('CONFLICT', 'reconcile failed')))
    ticks.drainWriteback.mockResolvedValueOnce(1)

    const outbox = createOutboxComponent({ deps: {} as ManagedActionGatewayDeps, issues })
    const degradedRes = await outbox.tick?.(context)
    expect(degradedRes).toMatchObject({
      worked: true,
      reasonCode: 'CONFLICT',
      checkpoint: {
        phase: 'outbox',
        failed_phases: ['reconcile_uncertain'],
        writebacks_delivered: 1,
      },
    })

    expect(ticks.evaluateMerge).not.toHaveBeenCalled()
    expect(ticks.runActionOnce).toHaveBeenCalledTimes(1)
    ticks.reconcileActions.mockResolvedValueOnce(ok([]))
    const recoveredRes = await outbox.tick?.(context)
    expect(recoveredRes?.reasonCode).toBeUndefined()
  })

  it('delivery 批次部分成功且隔离单候选故障时，在 checkpoint 记录 failed_tasks 并保持推进', async () => {
    const stop = createStopToken()
    ticks.evaluateMerge
      .mockResolvedValueOnce(
        ok([
          {
            taskId: 'bad-task',
            outcome: 'SKIPPED',
            error: makeError('HARNESS_UNAVAILABLE', 'repo A 503'),
          },
          { taskId: 'good-task', outcome: 'MERGING' },
        ]),
      )
      .mockResolvedValue(ok([]))
    const health = vi.fn()
    const component = createManagedPoolComponent({
      worker,
      ticketWorkers: 0,
      intervalMs: 10,
      delivery: { pullRequestStates: { getPullRequest: vi.fn() }, now: context.now },
    })
    const running = component.run?.({ ...context, stop, reportHealth: health })
    try {
      await vi.waitFor(() => {
        expect(health).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 'RUNNING',
            checkpoint: expect.objectContaining({
              phase: 'delivery',
              processed: 1,
              failed_tasks: 1,
            }),
          }),
        )
      })
    } finally {
      stop.request()
      await running
    }
  })
})
