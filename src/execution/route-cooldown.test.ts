import { afterEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import type { HarnessDescriptor, RunHandle } from '../contracts/harness-adapter.js'
import { ZERO_USAGE } from '../contracts/types.js'
import {
  isUpstreamTransientAdmissionSignal,
  parseQuotaResetDelaySeconds,
} from '../control/managed/infra-backoff.js'
import { fixtureStageInput } from '../test-support/ticket-test-utils.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { createIsolatedTicketWorker } from './isolated-ticket-worker.js'
import type { ModelRoutingSettings } from './model-routing.js'
import { StageRouteCooldownTracker, stageRouteCooldownKey } from './route-cooldown.js'

const CLAUDE_DESCRIPTOR: HarnessDescriptor = {
  harness_id: 'claude',
  version: 'fixture',
  tier: 'L2',
  capabilities: [],
  tool_inventory: ['read'],
  cost_basis: 'estimated',
  limits: { max_input_bytes: null, max_wall_clock_s: null },
}

describe('StageRouteCooldownTracker', () => {
  it('按上游 Retry-After / reset at 精确设置冷却窗口，无显式时间时按 60s -> 180s -> 300s 递进', () => {
    let now = Date.parse('2026-12-19T12:00:00Z')
    const tracker = new StageRouteCooldownTracker(() => now)

    const e1 = tracker.recordTransientFailure('claude', 'm-primary', '429 rate limit')
    expect(e1?.key).toBe(stageRouteCooldownKey('claude', 'm-primary'))
    expect(e1?.untilMs).toBe(now + 60_000)
    expect(tracker.activeCooldown('claude', 'm-primary')?.consecutive).toBe(1)

    now += 61_000
    expect(tracker.activeCooldown('claude', 'm-primary')).toBeNull()

    const e2 = tracker.recordTransientFailure('claude', 'm-primary', '503 channel busy')
    expect(e2?.consecutive).toBe(2)
    expect(e2?.untilMs).toBe(now + 180_000)

    const e3 = tracker.recordTransientFailure(
      'codex',
      'm-quota',
      'quota exceeded, retry-after: 45s',
    )
    expect(e3?.untilMs).toBe(now + 45_000)
    expect(tracker.snapshot().map((e) => e.key)).toEqual(['codex:m-quota', 'claude:m-primary'])

    tracker.recordSuccess('claude', 'm-primary')
    expect(tracker.activeCooldown('claude', 'm-primary')).toBeNull()
    const eAfterReset = tracker.recordTransientFailure(
      'claude',
      'm-primary',
      '429 too many requests',
    )
    expect(eAfterReset?.consecutive).toBe(1)
  })

  it('永久配置错、工作区变脏与假正常收尾绝不写入共享冷却表', () => {
    const tracker = new StageRouteCooldownTracker(() => 1_700_000_000_000)
    expect(
      tracker.recordTransientFailure(
        'claude',
        'm-bad',
        '[claude-code:unrecognized_model] unknown model',
      ),
    ).toBeNull()
    expect(
      tracker.recordTransientFailure(
        'claude',
        'm-dirty',
        '429 rate limit | 工作区已被前一次尝试修改或处于不确定状态',
      ),
    ).toBeNull()
    expect(
      tracker.recordTransientFailure(
        'omp',
        'm-malformed',
        'omp 假正常收尾（模型工具调用畸形）：Generation failed with finish reason: MALFORMED_FUNCTION_CALL',
      ),
    ).toBeNull()
    expect(tracker.snapshot()).toEqual([])
  })
})

describe('跨 Worker 共享阶段路由冷却（runWithModelFallbacks）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('Worker 1 主模型撞 429 后，Worker 2 直接跳过冷却主模型走 fallback；全部冷却时零子进程快失败并带可解析 reset at', async () => {
    let now = Date.parse('2026-12-19T12:00:00Z')
    const sharedCooldown = new StageRouteCooldownTracker(() => now)
    const triedModels: (string | undefined)[] = []
    let fallbackShould429 = false

    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
    ) {
      const model = (this as unknown as { model?: string }).model
      triedModels.push(model)
      if (model === 'primary-m') {
        return err(makeError('HARNESS_UNAVAILABLE', 'HTTP 429 rate limit, retry-after: 120s'))
      }
      if (model === 'fallback-m' && fallbackShould429) {
        return err(makeError('HARNESS_UNAVAILABLE', 'HTTP 503 channel busy, retry-after: 90s'))
      }
      const handle: RunHandle = { run_id: `run-${model ?? 'default'}`, harness_id: 'claude' }
      return ok(handle)
    })
    vi.spyOn(ClaudeCodeAdapter.prototype, 'awaitResult').mockImplementation(async () =>
      ok({
        status: 'SUCCEEDED',
        text: `{"schema_version":"1.0","stage":"execute","status":"completed","summary":"ok","worktree_head":"${'a'.repeat(40)}"}`,
        proposals: [],
        session_ref: null,
        usage: ZERO_USAGE,
      }),
    )
    vi.spyOn(ClaudeCodeAdapter.prototype, 'dispose').mockResolvedValue(
      ok({ session_ref_retained: false, workspace_cleaned: true }),
    )

    const routing: ModelRoutingSettings = {
      profile: 'prod',
      profiles: {
        profiles: {
          prod: {
            claude: {
              stages: {
                execute: {
                  model: 'primary-m',
                  fallback_models: ['fallback-m'],
                },
              },
            },
          },
        },
      },
      allowlist: [],
    }

    const worker1 = createIsolatedTicketWorker({
      harness: 'claude',
      routing,
      descriptor: CLAUDE_DESCRIPTOR,
      routeCooldown: sharedCooldown,
    })
    const worker2 = createIsolatedTicketWorker({
      harness: 'claude',
      routing,
      descriptor: CLAUDE_DESCRIPTOR,
      routeCooldown: sharedCooldown,
    })

    // Worker 1 撞 429 后切到 fallback-m 成功，同时将 primary-m 写入共享冷却（120s）
    const r1 = await worker1.run(fixtureStageInput('execute'))
    expect(r1.ok).toBe(true)
    expect(triedModels).toEqual(['primary-m', 'fallback-m'])

    // Worker 2 立即跳过冷却中的 primary-m，直接命中 fallback-m（零无效 CLI 启动）
    triedModels.length = 0
    const r2 = await worker2.run(fixtureStageInput('execute'))
    expect(r2.ok).toBe(true)
    expect(triedModels).toEqual(['fallback-m'])

    // 令 fallback-m 也撞 503（90s），随后 Worker 2 再次派发时所有候选均在冷却 → 零启动快失败
    triedModels.length = 0
    fallbackShould429 = true
    const r3 = await worker1.run(fixtureStageInput('execute'))
    expect(r3.ok).toBe(false)
    expect(triedModels).toEqual(['fallback-m'])

    triedModels.length = 0
    const r4 = await worker2.run(fixtureStageInput('execute'))
    expect(r4.ok).toBe(false)
    expect(triedModels).toEqual([])
    if (!r4.ok) {
      expect(r4.error.kind).toBe('HARNESS_UNAVAILABLE')
      expect(r4.usage).toEqual(ZERO_USAGE)
      expect(isUpstreamTransientAdmissionSignal(r4.error.detail, now)).toBe(true)
      const resetDelay = parseQuotaResetDelaySeconds(r4.error.detail, now)
      expect(resetDelay).not.toBeNull()
      expect(resetDelay).toBeGreaterThanOrEqual(90)
      expect(resetDelay).toBeLessThanOrEqual(100)
    }

    // 时间推进 95 秒后，fallback-m 冷却到期，重新恢复尝试
    now += 95_000
    fallbackShould429 = false
    triedModels.length = 0
    const r5 = await worker2.run(fixtureStageInput('execute'))
    expect(r5.ok).toBe(true)
    expect(triedModels).toEqual(['fallback-m'])
  })
})
