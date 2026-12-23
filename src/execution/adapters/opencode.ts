// OpenCode 2 是执行宿主，不是 Pi 的 opencode-go 模型供应商。
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  HarnessDescriptor,
  PartialRunTelemetry,
  RunHandle,
  RunHooks,
  RunResult,
  RunSpec,
} from '../../contracts/harness-adapter.js'
import { type Usage, ZERO_USAGE } from '../../contracts/types.js'
import type { CapabilityId } from '../../shared/ids.js'
import {
  BaseCliHarnessAdapter,
  CLI_ARGV_PROMPT_MAX_BYTES,
  CLI_PROGRESS_THROTTLE_MS,
  type CliAdapterOptions,
  type CliRunState,
  createCliProgressTracker,
  detectFalseNormalTurnTail,
  renderContextPrompt,
  spawnCliProcess,
  withTempPromptFile,
} from './base-cli-adapter.js'
import { tierOf } from './tier.js'

const tools = [
  'read',
  'glob',
  'grep',
  'edit',
  'write',
  'shell',
  'subagent',
  'webfetch',
  'websearch',
]
export const OPENCODE_CAPABILITIES: CapabilityId[] = [
  'CAP-HEADLESS',
  'CAP-STREAM',
  'CAP-UNTRUSTED_WORKSPACE',
  'CAP-PERMISSION',
  'CAP-MODEL_OVERRIDE',
  'CAP-INTERRUPT',
]
const plugin = fileURLToPath(new URL('../../../config/opencode-stage/', import.meta.url))

export function supportedOpenCodeVersion(value: string): boolean {
  const m = /^(?:opencode )?v?2\.(\d+)\.\d+$/.exec(value)
  return !!m && Number(m[1]) >= 5
}

export function requireOpenCode2(bin = 'opencode'): Result<string> {
  try {
    const version = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (supportedOpenCodeVersion(version)) return ok(version)
  } catch {
    /* 不回退到另一个 harness。 */
  }
  return err(makeError('HARNESS_UNAVAILABLE', '需要 OpenCode 2.5+（2.x 稳定版），未启动任务'))
}

export class OpenCodeStream {
  private pending = ''
  private message = ''
  private text = ''
  private session = ''
  private stop = false
  private failure = false
  private turns = 0
  private counts: [number, number] = [0, 0]
  private knownUsage = true
  constructor(private readonly turnLimit?: number) {}
  get overLimit() {
    return this.turnLimit !== undefined && this.turns > this.turnLimit
  }
  usage(): Usage {
    const [input, output] = this.counts
    return this.knownUsage && input + output > 0
      ? { ...ZERO_USAGE, tokens_in: input, tokens_out: output }
      : ZERO_USAGE
  }
  private static readonly MAX = 2 * 1024 * 1024

  push(chunk: string, progress: () => void): void {
    if (this.failure) return
    this.pending += chunk
    let at = this.pending.indexOf('\n')
    while (at >= 0) {
      if (at > OpenCodeStream.MAX) {
        this.failure = true
        return
      }
      this.line(this.pending.slice(0, at), progress)
      this.pending = this.pending.slice(at + 1)
      at = this.pending.indexOf('\n')
    }
    if (this.pending.length > OpenCodeStream.MAX) this.failure = true
  }

  private line(line: string, progress: () => void): void {
    if (!line.trim() || this.failure) return
    try {
      const f = JSON.parse(line)
      if (
        typeof f.sessionID !== 'string' ||
        !f.sessionID ||
        (this.session && f.sessionID !== this.session)
      ) {
        this.failure = true
        return
      }
      this.session = f.sessionID
      if (f.type === 'error') {
        this.failure = true
        return
      }
      if (f.type === 'step_start') {
        this.turns++
        if (this.stop || typeof f.part?.messageID !== 'string') {
          this.failure = true
          return
        }
        this.message = f.part.messageID
        this.text = ''
        this.stop = false
      } else if (f.type === 'text' || f.type === 'step_finish') {
        if (!this.message || f.part?.messageID !== this.message || this.stop) {
          this.failure = true
          return
        }
        if (f.type === 'text') {
          if (
            typeof f.part.text !== 'string' ||
            this.text.length + f.part.text.length > OpenCodeStream.MAX
          ) {
            this.failure = true
            return
          }
          this.text += f.part.text
        } else {
          this.stop = f.part.reason === 'stop'
          const t = f.part.tokens
          if (
            t &&
            Number.isSafeInteger(t.input) &&
            t.input >= 0 &&
            Number.isSafeInteger(t.output) &&
            t.output >= 0 &&
            t.input + t.output > 0
          ) {
            this.counts[0] += t.input
            this.counts[1] += t.output
          } else this.knownUsage = false
        }
      } else if (f.type !== 'tool_use') return
      progress()
    } catch {
      this.failure = true
    }
  }

  finish(): Result<string> {
    if (this.pending.trim()) this.line(this.pending, () => {})
    return !this.failure && this.stop && this.text.trim()
      ? ok(this.text)
      : err(makeError('PROTOCOL_ERROR', 'OpenCode 未返回同一会话中明确正常结束的文本'))
  }
}

interface OpenCodeRunState extends CliRunState {
  stream: OpenCodeStream | null
}

export class OpenCodeAdapter extends BaseCliHarnessAdapter<OpenCodeRunState> {
  constructor(private readonly opts: CliAdapterOptions = {}) {
    super(opts, 'opencode')
  }
  describe(): HarnessDescriptor {
    return {
      harness_id: 'opencode',
      version: 'unknown',
      tier: tierOf(OPENCODE_CAPABILITIES),
      capabilities: OPENCODE_CAPABILITIES,
      tool_inventory: tools,
      cost_basis: 'unavailable',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>> {
    const allowed = spec.permissions.allowed_tools
    if (
      spec.output_contract.mode !== 'post_validate' ||
      spec.resume_session_ref ||
      spec.limits.budget_usd !== null ||
      (spec.limits.max_turns !== undefined &&
        (!Number.isSafeInteger(spec.limits.max_turns) || spec.limits.max_turns < 1)) ||
      spec.thinking ||
      (spec.model !== undefined && !spec.model.trim()) ||
      spec.permissions.mode !== 'deny_unlisted' ||
      allowed.some((t) => !tools.includes(t))
    ) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          'OpenCode headless 仅支持 deny_unlisted 列出的阶段工具、post_validate 和新会话；无法逐次人工审批',
        ),
      )
    }
    const available = requireOpenCode2(this.bin)
    if (!available.ok) return available
    const name = `keel-${randomUUID()}`
    const env = { ...(this.opts.env ?? process.env) }
    // 仅在子进程原配置末尾加入守卫。保留用户策略，不把有歧义的内容当空配置。
    let prior: Record<string, unknown> = {}
    if (env.OPENCODE_CONFIG_CONTENT?.trim()) {
      try {
        const v = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
        if (
          !v ||
          typeof v !== 'object' ||
          Array.isArray(v) ||
          ('plugins' in v && !Array.isArray(v.plugins))
        )
          throw Error()
        prior = v
      } catch {
        return err(
          makeError(
            'CONFIG_INVALID',
            'OpenCode 的配置覆盖不是可合并的 JSON 对象；未改写、未启动任务',
          ),
        )
      }
    }
    env.OPENCODE_CONFIG_PROJECT_DISABLE = '1'
    env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      ...prior,
      plugins: [
        ...(Array.isArray(prior.plugins) ? prior.plugins : []),
        { package: plugin, options: { name, tools: allowed, maxTurns: spec.limits.max_turns } },
      ],
    })
    const model = spec.model ?? this.model
    const prompt = renderContextPrompt(spec, '任务：\n')
    const baseArgv = [
      'run',
      '--standalone',
      '--format',
      'json',
      '--agent',
      name,
      ...(model ? ['--model', model] : []),
    ]
    const useTempFile = Buffer.byteLength(prompt, 'utf8') > CLI_ARGV_PROMPT_MAX_BYTES
    return this.registerRun(
      'opencode',
      spec,
      (handle, baseSha) => ({
        handle,
        spec,
        stream: null,
        baseSha,
        aborted: false,
        timeout: false,
        proc: null,
        promise: Promise.resolve(ok({} as RunResult)),
      }),
      (state) =>
        useTempFile
          ? withTempPromptFile(prompt, (filePath) =>
              this.exec(
                state,
                [...baseArgv, '-f', filePath, '请按所附提示文件执行任务。'],
                env,
                hooks,
              ),
            )
          : this.exec(state, [...baseArgv, prompt], env, hooks),
    )
  }

  override peekRunTelemetry(handle: RunHandle): PartialRunTelemetry | null {
    const state = this.find(handle)
    if (state?.stream == null) return null
    return {
      usage: state.stream.usage(),
      session_ref: null,
      session_refs_observed: [],
      session_ref_changed: false,
    }
  }

  private async exec(
    state: OpenCodeRunState,
    argv: string[],
    env: NodeJS.ProcessEnv,
    hooks?: RunHooks,
  ): Promise<Result<RunResult>> {
    const stream = new OpenCodeStream(state.spec.limits.max_turns)
    state.stream = stream
    const progress = createCliProgressTracker(hooks, 'message_update', CLI_PROGRESS_THROTTLE_MS)
    const proc = await spawnCliProcess(
      this.bin,
      argv,
      state.spec.workspace.path,
      this.opts.spawnFn,
      (p) => progress.onSpawn(p, state, true),
      (chunk) => {
        stream.push(chunk, () => progress.emit({ kind: 'message_update', at: performance.now() }))
        if (stream.overLimit && !state.aborted) void this.interrupt(state.handle, 'budget')
      },
      env,
    )
    const base = { text: null, proposals: [], usage: ZERO_USAGE, session_ref: null }
    if (stream.overLimit)
      return ok({ ...base, status: 'FAILED', exhausted_limit: 'max_turns', usage: stream.usage() })
    if (state.aborted)
      return ok(
        state.timeout
          ? {
              ...base,
              status: 'TIMEOUT',
              ...(state.interruptReason ? { interrupt_reason: state.interruptReason } : {}),
            }
          : { ...base, status: 'CANCELLED' },
      )
    if (proc.code !== 0)
      return err(makeError('HARNESS_UNAVAILABLE', `OpenCode 退出码 ${proc.code}；未认定任务成功`))
    const result = stream.finish()
    if (!result.ok) return result
    const falseNormal = detectFalseNormalTurnTail(result.value)
    if (falseNormal !== null) {
      return err(
        makeError('HARNESS_UNAVAILABLE', `opencode 假正常收尾（模型工具调用畸形）：${falseNormal}`),
      )
    }
    return ok({ ...base, status: 'SUCCEEDED', text: result.value, usage: stream.usage() })
  }
}
