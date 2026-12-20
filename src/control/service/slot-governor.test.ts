import { describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { createStopToken } from '../../ingress/poller.js'
import type { ManagedWorkflowWorker } from '../managed/workflow-runtime.js'
import { createTicketSlotGovernor } from './slot-governor.js'

describe('createTicketSlotGovernor 动态并发与背压控制', () => {
  it('下游积压达到高水位时逐级减半执行槽，保留至少 1 槽，积压回落后平滑恢复', () => {
    const gov = createTicketSlotGovernor({
      maxSlots: 8,
      minSlots: 1,
      highBacklogWatermark: 20,
      lowBacklogWatermark: 8,
    })

    expect(gov.snapshot(1_000).effectiveSlots).toBe(8)
    expect(gov.canSlotClaim(7, 1_000)).toBe(true)

    // 首次超阈值：8 -> 4
    const s1 = gov.observeBacklog(24, 2_000)
    expect(s1.effectiveSlots).toBe(4)
    expect(s1.mode).toBe('backpressure_throttled')
    expect(gov.canSlotClaim(0, 2_000)).toBe(true)
    expect(gov.canSlotClaim(3, 2_000)).toBe(true)
    expect(gov.canSlotClaim(4, 2_000)).toBe(false)

    // 持续高压：4 -> 2 -> 1，永远保留至少 1 槽避免死锁
    expect(gov.observeBacklog(30, 3_000).effectiveSlots).toBe(2)
    expect(gov.observeBacklog(30, 4_000).effectiveSlots).toBe(1)
    expect(gov.observeBacklog(50, 5_000).effectiveSlots).toBe(1)
    expect(gov.canSlotClaim(0, 5_000)).toBe(true)

    // 积压位于滞回区间（low < backlog < high）：保持当前限流槽位，避免抖动
    expect(gov.observeBacklog(12, 6_000).effectiveSlots).toBe(1)
    expect(gov.snapshot(6_000).mode).toBe('backpressure_throttled')

    // 积压回落至低水位以下：平滑递增回升至 maxSlots；未完全恢复前保持 backpressure_throttled 可见态
    const r1 = gov.observeBacklog(5, 7_000)
    expect(r1.effectiveSlots).toBe(5)
    expect(r1.mode).toBe('backpressure_throttled')
    const r2 = gov.observeBacklog(2, 8_000)
    expect(r2.effectiveSlots).toBe(7)
    expect(r2.mode).toBe('backpressure_throttled')
    const r3 = gov.observeBacklog(0, 9_000)
    expect(r3.effectiveSlots).toBe(8)
    expect(r3.mode).toBe('normal')

    // 非有限数值（NaN/Infinity）被安全忽略，不破坏下游积压水位
    const afterNan = gov.observeBacklog(Number.NaN, 10_000)
    expect(afterNan.downstreamBacklog).toBe(0)
    expect(afterNan.effectiveSlots).toBe(8)
  })

  it('连续故障爆发时自动收缩到最小槽并进入冷却期，冷却后经 observeBacklog 正常恢复至满槽', () => {
    const gov = createTicketSlotGovernor({
      maxSlots: 16,
      minSlots: 1,
      failureBurstThreshold: 3,
      failureCooldownMs: 30_000,
    })

    expect(gov.recordSlotFailure(10_000).effectiveSlots).toBe(16)
    expect(gov.recordSlotFailure(11_000).effectiveSlots).toBe(16)
    const tripped = gov.recordSlotFailure(12_000)
    expect(tripped.effectiveSlots).toBe(1)
    expect(tripped.mode).toBe('failure_throttled')
    expect(tripped.cooldownUntilMs).toBe(42_000)
    expect(gov.canSlotClaim(0, 20_000)).toBe(true)
    expect(gov.canSlotClaim(1, 20_000)).toBe(false)

    // 冷却期内即使 backlog=0 也不立即扩容
    expect(gov.observeBacklog(0, 25_000).effectiveSlots).toBe(1)

    // 模拟真实 components.ts 顺序：冷却到期后先由 observeBacklog(0, 42_000) 探测，必须自动清零连败并升槽
    const firstRecovery = gov.observeBacklog(0, 42_000)
    expect(firstRecovery.effectiveSlots).toBe(9)
    expect(firstRecovery.consecutiveFailures).toBe(0)
    expect(firstRecovery.mode).toBe('backpressure_throttled')

    // 后续低积压探测继续平滑回升至满槽 16，避免卡死在 minSlots
    expect(gov.observeBacklog(0, 47_000).effectiveSlots).toBe(13)
    expect(gov.observeBacklog(0, 52_000).effectiveSlots).toBe(15)
    const fullRecovery = gov.observeBacklog(0, 57_000)
    expect(fullRecovery.effectiveSlots).toBe(16)
    expect(fullRecovery.mode).toBe('normal')
    expect(gov.recordSlotSuccess(58_000).consecutiveFailures).toBe(0)
  })

  it('maxSlots <= 1 时退化为无开销直通模式', () => {
    const zero = createTicketSlotGovernor({ maxSlots: 0 })
    expect(zero.canSlotClaim(0, 1_000)).toBe(false)
    expect(zero.observeBacklog(100, 1_000).effectiveSlots).toBe(0)

    const one = createTicketSlotGovernor({ maxSlots: 1 })
    expect(one.canSlotClaim(0, 1_000)).toBe(true)
    expect(one.observeBacklog(100, 1_000).effectiveSlots).toBe(1)
    expect(one.recordSlotFailure(1_000).effectiveSlots).toBe(1)
  })

  it('createManagedPoolComponent 在背压收缩执行槽时保持协调相与最小执行槽继续推进', async () => {
    // 使用独立模块 mock 验证集成行为，不引入数据库依赖
    vi.resetModules()
    const claimedSlots = new Set<number>()
    let workflowTicks = 0
    vi.doMock('../managed/ticket-runtime.js', () => ({
      tickManagedTicket: vi.fn(async () => ok(null)),
    }))
    vi.doMock('../managed/workflow-runtime.js', () => ({
      tickManagedWorkflow: vi.fn(async () => {
        workflowTicks += 1
        return ok(null)
      }),
    }))
    vi.doMock('../managed/tianwen-supervisor.js', () => ({
      tickTianwenSupervisor: vi.fn(async () => ok(null)),
    }))
    vi.doMock('../managed/ticket-tianwen.js', () => ({
      tickPendingTicketTianwen: vi.fn(async () => ok(null)),
    }))

    const { createManagedPoolComponent } = await import('./components.js')
    const { tickManagedTicket } = await import('../managed/ticket-runtime.js')
    const tickSpy = vi.mocked(tickManagedTicket)
    let callCount = 0
    tickSpy.mockImplementation(async () => {
      callCount += 1
      return callCount <= 3
        ? err(makeError('HARNESS_UNAVAILABLE', 'simulated rate limit storm'))
        : ok(null)
    })

    const stop = createStopToken()
    const reports: { status: string; checkpoint: Record<string, unknown> }[] = []
    const component = createManagedPoolComponent({
      worker: {
        harness: 'pi',
        toolInventory: [],
        run: async () => ({ ...err(makeError('NOT_FOUND', 'unused')), usage: ZERO_USAGE }),
      } as ManagedWorkflowWorker,
      ticketWorkers: 4,
      intervalMs: 5,
      backpressure: {
        highBacklogWatermark: 4,
        lowBacklogWatermark: 1,
        failureBurstThreshold: 3,
        failureCooldownMs: 60_000,
        probeIntervalMs: 500,
        probeBacklog: async () => 10,
      },
    })

    const running = component.run?.({
      instanceId: 'bp-test',
      now: () => '2026-12-20T00:00:00.000Z',
      heartbeat: async () => undefined,
      reportHealth: async (report) => {
        const cp = report.checkpoint as Record<string, unknown>
        if (typeof cp.slot === 'number') claimedSlots.add(cp.slot)
        reports.push({ status: report.status, checkpoint: cp })
      },
      stop,
    })

    try {
      await vi.waitFor(() => {
        expect(workflowTicks).toBeGreaterThanOrEqual(2)
        // 验证收缩到 effective_workers=1，且被停泊槽位的旧故障被清理，池子可恢复 RUNNING 而非永久 DEGRADED
        expect(
          reports.some(
            (r) =>
              r.checkpoint.effective_workers === 1 &&
              (r.checkpoint.backpressure_mode === 'failure_throttled' ||
                r.checkpoint.backpressure_mode === 'backpressure_throttled'),
          ),
        ).toBe(true)
        expect(
          reports.some((r) => r.status === 'RUNNING' && r.checkpoint.effective_workers === 1),
        ).toBe(true)
      })
    } finally {
      stop.request()
      await running
      vi.doUnmock('../managed/ticket-runtime.js')
      vi.doUnmock('../managed/workflow-runtime.js')
      vi.doUnmock('../managed/tianwen-supervisor.js')
      vi.doUnmock('../managed/ticket-tianwen.js')
    }
    expect(claimedSlots.has(0)).toBe(true)
  })

  it('同类故障集中爆发时仅局部熔断暂停受影响仓库，不影响健康仓库并按冷却期自动恢复', () => {
    const gov = createTicketSlotGovernor({
      maxSlots: 8,
      scopedFailureBurstThreshold: 3,
      scopedFailureWindowMs: 60_000,
      scopedFailureCooldownMs: 30_000,
    })

    // 不同故障类型不混算，不会误触发局部熔断
    gov.recordScopedFailure('repo-a', 'HARNESS_UNAVAILABLE', 10_000)
    gov.recordScopedFailure('repo-a', 'WORKSPACE_ERROR', 11_000)
    expect(gov.getPausedScopes(12_000)).toEqual([])

    // 同一仓库同类故障在 60s 窗口内达 3 次 → 仅熔断 repo-a，repo-b 不受影响
    gov.recordScopedFailure('repo-a', 'HARNESS_UNAVAILABLE', 15_000)
    const snapped = gov.recordScopedFailure('repo-a', 'HARNESS_UNAVAILABLE', 20_000)
    expect(gov.getPausedScopes(20_000)).toEqual(['repo-a'])
    expect(snapped.pausedScopes).toEqual([
      { scope: 'repo-a', reason: 'HARNESS_UNAVAILABLE', pausedUntilMs: 50_000 },
    ])
    // 全局执行槽仍保持 8 槽健康，健康仓库 repo-b 照常满速运行
    expect(snapped.effectiveSlots).toBe(8)
    expect(gov.recordScopedSuccess('repo-b', 25_000).pausedScopes).toHaveLength(1)

    // 冷却期未到继续保持暂停，到期（50_000ms）后自动解除恢复派发
    expect(gov.getPausedScopes(49_999)).toEqual(['repo-a'])
    expect(gov.getPausedScopes(50_000)).toEqual([])

    // 超出 60s 滑动窗口的旧故障不累计
    gov.recordScopedFailure('repo-c', 'TIMEOUT', 100_000)
    gov.recordScopedFailure('repo-c', 'TIMEOUT', 101_000)
    gov.recordScopedFailure('repo-c', 'TIMEOUT', 170_000)
    expect(gov.getPausedScopes(170_000)).toEqual([])
  })
})
