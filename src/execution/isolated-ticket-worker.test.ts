import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import type { HarnessDescriptor, RunHandle } from '../contracts/harness-adapter.js'
import type { Context } from '../contracts/types.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { fixtureStageInput } from '../test-support/ticket-test-utils.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { OmpAdapter } from './adapters/omp.js'
import { sanitizeHostExecutorEnv } from './host-env.js'
import {
  adapterFor,
  createIsolatedTicketWorker,
  stageTimeoutsFor,
} from './isolated-ticket-worker.js'
import { type ModelRouteTable, type ModelRoutingSettings, TIMEOUT_STAGES } from './model-routing.js'
import { ticketWorkerFromAdapter } from './ticket-stage-runner.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

const DESCRIPTOR: HarnessDescriptor = {
  harness_id: 'omp',
  version: 'fixture',
  tier: 'L0',
  capabilities: [],
  tool_inventory: ['read'],
  cost_basis: 'unavailable',
  limits: { max_input_bytes: null, max_wall_clock_s: null },
}

function routing(omp: ModelRouteTable, pi?: ModelRouteTable): ModelRoutingSettings {
  return {
    profile: 'team-a',
    profiles: { profiles: { 'team-a': { omp, ...(pi === undefined ? {} : { pi }) } } },
    allowlist: [],
  }
}

function maxRunMs(settings: ModelRoutingSettings): number | undefined {
  return createIsolatedTicketWorker({ harness: 'omp', routing: settings, descriptor: DESCRIPTOR })
    .maxRunMs
}

describe('managed 宿主执行环境构造', () => {
  it('保留宿主 HOME 与用户模型凭据，同时剥离控制面凭据与父会话变量', async () => {
    const calls: (NodeJS.ProcessEnv | undefined)[] = []
    const spawnFn = ((
      _bin: string,
      _args: readonly string[],
      opts?: { env?: NodeJS.ProcessEnv },
    ) => {
      calls.push(opts?.env)
      const child = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      child.stdout = Readable.from([
        '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"{}"}]}]}\n',
      ])
      child.stderr = Readable.from([])
      child.stdout.on('end', () => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn

    expect(adapterFor('omp', {}, { HOME: '/home/alice' })).toBeInstanceOf(OmpAdapter)

    const envFromHelper = sanitizeHostExecutorEnv(
      {
        HOME: '/home/alice',
        ANTHROPIC_API_KEY: 'sk-user-key',
        OPENAI_API_KEY: 'sk-openai-user',
        KEEL_DATABASE_URL: 'postgres://secret',
        KEEL_GITHUB_TOKEN: 'gho_secret',
        CLAUDECODE: '1',
      },
      { commitAuthor: { name: 'Keel Bot', email: 'bot@example.com' } },
    )
    const wired = new OmpAdapter({ spawnFn, env: envFromHelper })
    const res = await ticketWorkerFromAdapter(wired).run(fixtureStageInput('execute'))
    expect(res.ok).toBe(true)
    expect(calls[0]?.HOME).toBe('/home/alice')
    expect(calls[0]?.ANTHROPIC_API_KEY).toBe('sk-user-key')
    expect(calls[0]?.OPENAI_API_KEY).toBe('sk-openai-user')
    expect(calls[0]?.KEEL_DATABASE_URL).toBeUndefined()
    expect(calls[0]?.KEEL_GITHUB_TOKEN).toBeUndefined()
    expect(calls[0]?.CLAUDECODE).toBeUndefined()
    expect(calls[0]?.GIT_AUTHOR_NAME).toBe('Keel Bot')
    expect(calls[0]?.GIT_AUTHOR_EMAIL).toBe('bot@example.com')
  })
})

describe('managed 写执行 worker 的阶段上限', () => {
  it('写了 timeout_s 的阶段用配置值，其余阶段保持 900 秒', () => {
    const timeouts = stageTimeoutsFor(
      routing({ stages: { execute: { timeout_s: 1800 }, review: { model: 'm' } } }),
      'omp',
    )
    expect(TIMEOUT_STAGES.map((stage) => [stage, timeouts(stage)])).toEqual([
      ['plan', 900_000],
      ['execute', 1_800_000],
      ['verify', 900_000],
      ['review', 900_000],
      ['land', 900_000],
      ['tianwen', 900_000],
    ])
  })

  it('没有 profile 时每个阶段都是 900 秒', () => {
    const timeouts = stageTimeoutsFor({ allowlist: [] }, 'omp')
    expect(TIMEOUT_STAGES.map(timeouts)).toEqual([
      900_000, 900_000, 900_000, 900_000, 900_000, 900_000,
    ])
  })

  it('只读所选 harness 的表，不把别的 harness 的上限串过来', () => {
    const settings = routing(
      { stages: { execute: { timeout_s: 1800 } } },
      { stages: { execute: { timeout_s: 7200 } } },
    )
    expect(stageTimeoutsFor(settings, 'omp')('execute')).toBe(1_800_000)
    expect(stageTimeoutsFor(settings, 'pi')('execute')).toBe(7_200_000)
    expect(maxRunMs(settings)).toBe(1_800_000)
  })

  it('maxRunMs 是各阶段上限里最长的那个，租约由它派生', () => {
    expect(maxRunMs({ allowlist: [] })).toBe(900_000)
    expect(
      maxRunMs(routing({ stages: { execute: { timeout_s: 1800 }, verify: { timeout_s: 3600 } } })),
    ).toBe(3_600_000)
  })

  it('五个阶段都调短时 maxRunMs 仍是 900 秒：天问按缺省上限运行，租约要盖住它', () => {
    const short = Object.fromEntries(TIMEOUT_STAGES.map((stage) => [stage, { timeout_s: 60 }]))
    expect(maxRunMs(routing({ stages: short }))).toBe(900_000)
  })

  it('配置的上限出现在真实 OMP 命令行的 --max-time 上', async () => {
    const calls: string[][] = []
    const spawnFn = ((_bin: string, args: readonly string[]) => {
      calls.push([...args])
      const child = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      child.stdout = Readable.from([
        '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"{}"}]}]}\n',
      ])
      child.stderr = Readable.from([])
      child.stdout.on('end', () => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    const worker = ticketWorkerFromAdapter(
      new OmpAdapter({ spawnFn }),
      stageTimeoutsFor(routing({ stages: { execute: { timeout_s: 1800 } } }), 'omp'),
    )
    expect((await worker.run(fixtureStageInput('execute'))).ok).toBe(true)
    expect((await worker.run(fixtureStageInput('verify'))).ok).toBe(true)
    expect(calls.map((argv) => argv.find((arg) => arg.startsWith('--max-time=')))).toEqual([
      '--max-time=1800',
      '--max-time=900',
    ])
  })

  it('#483 tianwen 可通过 stages.tianwen.timeout_s 配置墙钟上限并进入 maxRunMs 与命令行参数', async () => {
    const settings = routing({ stages: { tianwen: { timeout_s: 1800 } } })
    expect(stageTimeoutsFor(settings, 'omp')('tianwen')).toBe(1_800_000)
    expect(maxRunMs(settings)).toBe(1_800_000)

    const calls: string[][] = []
    const spawnFn = ((_bin: string, args: readonly string[]) => {
      calls.push([...args])
      const child = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable }
      child.stdout = Readable.from([
        '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"{}"}]}]}\n',
      ])
      child.stderr = Readable.from([])
      child.stdout.on('end', () => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn
    const worker = ticketWorkerFromAdapter(
      new OmpAdapter({ spawnFn }),
      stageTimeoutsFor(settings, 'omp'),
    )
    const decRes = await worker.decide({
      attempt_id: 'tw-1',
      task_id: 'task-1',
      repo_id: 'repo-1',
      workspace_path: '/tmp/ws',
      context: {
        context_id: 'c1',
        recipe_id: 'r1',
        recipe_version: '1',
        sections: [],
        total_tokens: 0,
        dropped: [],
      },
    })
    expect(decRes.ok).toBe(true)
    expect(calls[0]?.find((a) => a.startsWith('--max-time='))).toBe('--max-time=1800')
  })
})

describe('isolated worker 多模型自动切换（fallback_models）', () => {
  const CLAUDE_DESCRIPTOR: HarnessDescriptor = {
    harness_id: 'claude',
    version: 'fixture',
    tier: 'L2',
    capabilities: [],
    tool_inventory: ['read'],
    cost_basis: 'estimated',
    limits: { max_input_bytes: null, max_wall_clock_s: null },
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('主模型返回 HARNESS_UNAVAILABLE 时顺序切到 fallback_models 并成功返回；PROTOCOL_ERROR 不触发切换', async () => {
    const triedModels: (string | undefined)[] = []
    let failMode: 'unavailable' | 'protocol' = 'unavailable'
    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
    ) {
      const model = (this as unknown as { model?: string }).model
      triedModels.push(model)
      if (model === 'primary-m') {
        return err(
          makeError(
            failMode === 'protocol' ? 'PROTOCOL_ERROR' : 'HARNESS_UNAVAILABLE',
            failMode === 'protocol' ? 'bad output' : '429 rate limit',
          ),
        )
      }
      if (model === 'fallback-1') {
        return err(makeError('HARNESS_UNAVAILABLE', '503 channel busy'))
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
      ok({
        session_ref_retained: false,
        workspace_cleaned: true,
      }),
    )

    const settings: ModelRoutingSettings = {
      profile: 'wsl',
      profiles: {
        profiles: {
          wsl: {
            claude: {
              stages: {
                execute: {
                  model: 'primary-m',
                  fallback_models: ['fallback-1', 'fallback-2'],
                },
              },
            },
          },
        },
      },
      allowlist: [],
    }
    const worker = createIsolatedTicketWorker({
      harness: 'claude',
      routing: settings,
      descriptor: CLAUDE_DESCRIPTOR,
    })

    const okRes = await worker.run(fixtureStageInput('execute'))
    expect(okRes.ok).toBe(true)
    expect(triedModels).toEqual(['primary-m', 'fallback-1', 'fallback-2'])

    triedModels.length = 0
    failMode = 'protocol'
    const protoRes = await worker.run(fixtureStageInput('execute'))
    expect(protoRes.ok).toBe(false)
    if (!protoRes.ok) expect(protoRes.error.kind).toBe('PROTOCOL_ERROR')
    expect(triedModels).toEqual(['primary-m'])
  })

  it('claude adapterFor 携带 per-fallback thinking、strictMcpConfig 与默认 CLAUDE_CODE_MAX_RETRIES=1', async () => {
    const tried: Array<{
      model: string | undefined
      thinking: string | undefined
      strictMcpConfig: boolean | undefined
      maxRetries: string | undefined
    }> = []
    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
    ) {
      const opts = (
        this as unknown as {
          opts: { thinking?: string; strictMcpConfig?: boolean; env?: NodeJS.ProcessEnv }
          model?: string
        }
      ).opts
      const model = (this as unknown as { model?: string }).model
      tried.push({
        model,
        thinking: opts.thinking,
        strictMcpConfig: opts.strictMcpConfig,
        maxRetries: opts.env?.CLAUDE_CODE_MAX_RETRIES,
      })
      if (model === 'gpt-sol') {
        return err(makeError('HARNESS_UNAVAILABLE', '429 rate limit'))
      }
      return ok({ run_id: `run-${model ?? 'default'}`, harness_id: 'claude' })
    })
    vi.spyOn(ClaudeCodeAdapter.prototype, 'awaitResult').mockImplementation(async () =>
      ok({
        status: 'SUCCEEDED',
        text: `{"schema_version":"1.0","stage":"execute","status":"completed","summary":"ok","worktree_head":"${'b'.repeat(40)}"}`,
        proposals: [],
        session_ref: null,
        usage: ZERO_USAGE,
      }),
    )
    vi.spyOn(ClaudeCodeAdapter.prototype, 'dispose').mockResolvedValue(
      ok({ session_ref_retained: false, workspace_cleaned: true }),
    )

    const settings: ModelRoutingSettings = {
      profile: 'wsl',
      profiles: {
        profiles: {
          wsl: {
            claude: {
              stages: {
                execute: {
                  model: 'gpt-sol',
                  thinking: 'high',
                  fallback_models: [{ model: 'ds-flash', thinking: 'max' }],
                },
              },
            },
          },
        },
      },
      allowlist: [],
    }
    const worker = createIsolatedTicketWorker({
      harness: 'claude',
      routing: settings,
      descriptor: CLAUDE_DESCRIPTOR,
    })

    const res = await worker.run(fixtureStageInput('execute'))
    expect(res.ok).toBe(true)
    expect(tried).toEqual([
      { model: 'gpt-sol', thinking: 'high', strictMcpConfig: true, maxRetries: '1' },
      { model: 'ds-flash', thinking: 'max', strictMcpConfig: true, maxRetries: '1' },
    ])

    const explicitRetryAdapter = adapterFor(
      'claude',
      { model: 'gpt-sol', thinking: 'high' },
      { CLAUDE_CODE_MAX_RETRIES: '3' },
    )
    const explicitOpts = (explicitRetryAdapter as unknown as { opts: { env?: NodeJS.ProcessEnv } })
      .opts
    expect(explicitOpts.env?.CLAUDE_CODE_MAX_RETRIES).toBe('3')
  })

  it('worker.decide 主模型 429/超时时顺序切换 fallback_models 与已授权 preferred_profiles 并汇总 route_meta 与用量', async () => {
    const triedModels: (string | undefined)[] = []
    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
    ) {
      const model = (this as unknown as { model?: string }).model
      triedModels.push(model)
      if (model === 'tianwen-primary') {
        return err(makeError('HARNESS_UNAVAILABLE', '429 rate limit exceeded'))
      }
      if (model === 'tianwen-fb-1') {
        return err(makeError('RUN_TIMEOUT', 'upstream timeout'))
      }
      return ok({ run_id: `run-${model ?? 'default'}`, harness_id: 'claude' })
    })
    vi.spyOn(ClaudeCodeAdapter.prototype, 'awaitResult').mockImplementation(async () =>
      ok({
        status: 'SUCCEEDED',
        text: JSON.stringify({
          recommendation: 'answer',
          answer_option_id: 'option-1',
          rationale: '备用已授权诊断模型完成分析',
          basis_refs: [],
          assumptions: [],
          alternatives: [],
          unresolved_conflicts: [],
          missing_authority: [],
        }),
        proposals: [],
        session_ref: null,
        usage: { tokens_in: 120, tokens_out: 40, cost_usd: 0.02, cost_basis: 'billed' },
      }),
    )
    vi.spyOn(ClaudeCodeAdapter.prototype, 'dispose').mockResolvedValue(
      ok({ session_ref_retained: false, workspace_cleaned: true }),
    )

    const settings: ModelRoutingSettings = {
      profile: 'primary-p',
      profiles: {
        profiles: {
          'primary-p': {
            claude: {
              roles: {
                Tianwen: {
                  model: 'tianwen-primary',
                  fallback_models: ['tianwen-fb-1'],
                },
              },
            },
          },
          'backup-p': {
            claude: {
              stages: {
                tianwen: { model: 'tianwen-backup' },
              },
            },
          },
        },
      },
      allowlist: [],
    }
    const worker = createIsolatedTicketWorker({
      harness: 'claude',
      routing: settings,
      descriptor: CLAUDE_DESCRIPTOR,
    })

    const decisionCtx: Context = {
      context_id: 'ctx-1',
      recipe_id: 'recipe-1',
      recipe_version: '1.0',
      sections: [
        {
          id: 'facts',
          content: '{}',
          source_ref: 'test',
          source_kind: 'fixed',
          priority: 'required',
          tokens: 1,
        },
      ],
      total_tokens: 1,
      dropped: [],
    }

    const res = await worker.decide({
      attempt_id: 'att-1',
      task_id: 'task-1',
      repo_id: 'repo-1',
      workspace_path: '/tmp/wt',
      context: decisionCtx,
      failover: { preferred_profiles: ['backup-p'] },
    })
    expect(res.ok).toBe(true)
    expect(triedModels).toEqual(['tianwen-primary', 'tianwen-fb-1', 'tianwen-backup'])
    if (res.ok) {
      expect(res.value.route_meta?.selected_profile).toBe('backup-p')
      expect(res.value.route_meta?.switched_from).toEqual([
        'primary-p:tianwen-primary',
        'primary-p:fb:tianwen-fb-1',
      ])
      expect(res.value.route_meta?.attempts).toHaveLength(3)
      expect(res.value.usage.cost_usd).toBe(0.02)
    }

    // 传入未在 profiles 定义的未授权 profile -> 必须 fail-closed 拒绝，零模型调用
    triedModels.length = 0
    const rogueRes = await worker.decide({
      attempt_id: 'att-2',
      task_id: 'task-1',
      repo_id: 'repo-1',
      workspace_path: '/tmp/wt',
      context: decisionCtx,
      failover: { preferred_profiles: ['rogue-unauthorized'] },
    })
    expect(rogueRes.ok).toBe(false)
    if (!rogueRes.ok) expect(rogueRes.error.kind).toBe('CONFIG_INVALID')
    expect(triedModels).toEqual([])
  })

  it('worker.decide 遇到 AUTH_FAILED 永久错误不触发静默模型切换', async () => {
    const triedModels: (string | undefined)[] = []
    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
    ) {
      const model = (this as unknown as { model?: string }).model
      triedModels.push(model)
      return err(makeError('AUTH_FAILED', 'invalid API key 401'))
    })

    const settings: ModelRoutingSettings = {
      profile: 'p1',
      profiles: {
        profiles: {
          p1: { claude: { stages: { tianwen: { model: 'm1', fallback_models: ['m2'] } } } },
          p2: { claude: { stages: { tianwen: { model: 'm3' } } } },
        },
      },
      allowlist: [],
    }
    const worker = createIsolatedTicketWorker({
      harness: 'claude',
      routing: settings,
      descriptor: CLAUDE_DESCRIPTOR,
    })
    const res = await worker.decide({
      attempt_id: 'att-auth',
      task_id: 'task-1',
      repo_id: 'repo-1',
      workspace_path: '/tmp/wt',
      context: {
        context_id: 'ctx-auth',
        recipe_id: 'recipe-auth',
        recipe_version: '1.0',
        sections: [],
        total_tokens: 0,
        dropped: [],
      },
      failover: { preferred_profiles: ['p2'] },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.kind).toBe('AUTH_FAILED')
    expect(triedModels).toEqual(['m1'])
  })
})
