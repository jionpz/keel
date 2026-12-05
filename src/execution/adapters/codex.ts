/**
 * CodexAdapter —— OpenAI Codex CLI 的 HarnessAdapter 实现（L1）。
 *
 * 事实来源：本机实测 `codex-cli 0.173.0`（`codex exec --json` / `codex exec resume --json`）。
 * 宿主直连执行（ADR-0021）：保留用户 ~/.codex/config.toml、skills、hooks、MCP 与登录态，
 * 只在子进程环境通过 `sanitizeHostExecutorEnv` 剔除 Keel 控制面秘密与嵌套会话变量。
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DisposeReport,
  HarnessAdapter,
  HarnessDescriptor,
  InterruptReason,
  RunHandle,
  RunHooks,
  RunResult,
  RunSpec,
  WorkspaceDiff,
} from '../../contracts/harness-adapter.js'
import type { CapabilityId } from '../../shared/ids.js'
import { sanitizeHostExecutorEnv } from '../host-env.js'
import { type CodexProgressEvent, CodexStreamParser } from './codex-parse.js'
import { collectGitDiff, gitHeadSha } from './git-diff.js'
import { tierOf } from './tier.js'

/** 实测确认的能力集（L1：headless + resume + stream + permission + interrupt + model override） */
export const CODEX_CAPABILITIES: readonly CapabilityId[] = [
  'CAP-HEADLESS',
  'CAP-UNTRUSTED_WORKSPACE',
  'CAP-RESUME',
  'CAP-STREAM',
  'CAP-PERMISSION',
  'CAP-INTERRUPT',
  'CAP-MODEL_OVERRIDE',
  // 刻意不含 CAP-COST（Codex CLI --json 仅报 token 用量，不报 billed USD）
  // 刻意不含 CAP-STRUCTURED_OUTPUT（由 post_validate 提取结构化输出）
]

export const CODEX_TOOL_INVENTORY: readonly string[] = [
  'exec_command',
  'apply_patch',
  'spawn_agent',
  'web_search',
  'view_image',
]

const VALID_THINKING_RE = /^[a-z0-9_-]+$/i
const ITEM_UPDATE_THROTTLE_MS = 250

export interface CodexOptions {
  /** 可执行文件，默认 'codex' */
  readonly bin?: string
  /** adapter 级 fallback 模型 */
  readonly model?: string
  /** adapter 级 fallback 推理强度（写入 -c model_reasoning_effort=...） */
  readonly thinking?: string
  /** 覆盖 spawn，供测试注入 */
  readonly spawnFn?: typeof spawn
  /** 显式子进程环境（仍会过 sanitizeHostExecutorEnv） */
  readonly env?: NodeJS.ProcessEnv
  /** interrupt 后 SIGTERM 到 SIGKILL 的兜底毫秒；默认 2000 */
  readonly interruptKillTimeoutMs?: number
}

interface RunState {
  readonly handle: RunHandle
  readonly spec: RunSpec
  readonly baseSha: string | null
  promise: Promise<Result<RunResult>>
  aborted: boolean
  timeout: boolean
  proc: ChildProcess | null
}

export class CodexAdapter implements HarnessAdapter {
  private readonly bin: string
  private readonly model: string | undefined
  private readonly thinking: string | undefined
  private readonly runs = new Map<string, RunState>()
  private readonly byHandle = new WeakMap<RunHandle, RunState>()

  constructor(private readonly opts: CodexOptions = {}) {
    this.bin = opts.bin ?? 'codex'
    this.model = opts.model
    this.thinking = opts.thinking
  }

  describe(): HarnessDescriptor {
    return {
      harness_id: 'codex',
      version: 'unknown',
      tier: tierOf(CODEX_CAPABILITIES),
      capabilities: CODEX_CAPABILITIES,
      tool_inventory: CODEX_TOOL_INVENTORY,
      cost_basis: 'unavailable',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>> {
    if (spec.model !== undefined && spec.model.trim() === '') {
      return err(makeError('CAPABILITY_UNSUPPORTED', 'RunSpec.model 不能为空白；空白不等于未指定'))
    }
    if (spec.workspace.untrusted && !CODEX_CAPABILITIES.includes('CAP-UNTRUSTED_WORKSPACE')) {
      return err(
        makeError('CAPABILITY_UNSUPPORTED', 'workspace.untrusted 要求 CAP-UNTRUSTED_WORKSPACE'),
      )
    }
    if (spec.output_contract.mode === 'native') {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          'Codex 无 CAP-STRUCTURED_OUTPUT，请改用 output_contract.mode = post_validate',
        ),
      )
    }

    const argv = buildCodexArgv(spec, {
      ...(this.model === undefined ? {} : { fallbackModel: this.model }),
      ...(this.thinking === undefined ? {} : { fallbackThinking: this.thinking }),
    })
    if (!argv.ok) return argv

    const existing = this.runs.get(spec.idempotency_key)
    if (existing !== undefined) return ok(existing.handle)

    const head = await gitHeadSha(spec.workspace.path)
    const raced = this.runs.get(spec.idempotency_key)
    if (raced !== undefined) return ok(raced.handle)

    const handle: RunHandle = { run_id: spec.run.run_id, harness_id: 'codex' }
    const state: RunState = {
      handle,
      spec,
      baseSha: head.ok ? head.value : null,
      aborted: false,
      timeout: false,
      proc: null,
      promise: Promise.resolve(ok({} as RunResult)),
    }
    state.promise = this.exec(spec, state, argv.value, hooks)
    this.runs.set(spec.idempotency_key, state)
    this.byHandle.set(handle, state)
    return ok(handle)
  }

  async awaitResult(handle: RunHandle): Promise<Result<RunResult>> {
    const state = this.find(handle)
    if (state === undefined) {
      return err(makeError('NOT_FOUND', `未知 run ${handle.run_id}`))
    }
    return state.promise
  }

  async collectChanges(handle: RunHandle): Promise<Result<WorkspaceDiff>> {
    const state = this.find(handle)
    if (state === undefined) {
      return err(makeError('NOT_FOUND', `未知 run ${handle.run_id}`))
    }
    return collectGitDiff(state.spec.workspace.path, { since: state.baseSha })
  }

  async interrupt(handle: RunHandle, reason: InterruptReason): Promise<Result<void>> {
    const state = this.find(handle)
    if (state === undefined) {
      return err(makeError('NOT_FOUND', `未知 run ${handle.run_id}`))
    }
    state.aborted = true
    state.timeout = reason === 'timeout' || reason === 'stalled'
    const proc = state.proc
    if (proc === null || proc.pid === undefined) return ok(undefined)
    const group = -proc.pid
    try {
      process.kill(group, 'SIGTERM')
    } catch {
      return ok(undefined)
    }
    const killTimeout = this.opts.interruptKillTimeoutMs ?? 2000
    const timer = setTimeout(() => {
      try {
        process.kill(group, 'SIGKILL')
      } catch {
        // 进程已退出
      }
    }, killTimeout)
    timer.unref()
    return ok(undefined)
  }

  async dispose(handle: RunHandle): Promise<Result<DisposeReport>> {
    const state = this.find(handle)
    if (state !== undefined) {
      for (const [k, v] of this.runs) if (v === state) this.runs.delete(k)
    }
    return ok({
      session_ref_retained: true,
      workspace_cleaned: false,
    })
  }

  private find(handle: RunHandle): RunState | undefined {
    const exact = this.byHandle.get(handle)
    if (exact !== undefined) return exact
    let latest: RunState | undefined
    for (const v of this.runs.values()) if (v.handle.run_id === handle.run_id) latest = v
    return latest
  }

  private async exec(
    spec: RunSpec,
    state: RunState,
    argv: readonly string[],
    hooks?: RunHooks,
  ): Promise<Result<RunResult>> {
    const parser = new CodexStreamParser()
    let lastItemUpdateAt = Number.NEGATIVE_INFINITY
    let firstProgress = true
    let childPid: number | undefined
    let childStartedAt: string | null = null

    const emitProgress = (event: CodexProgressEvent): void => {
      const sink = hooks?.onProgress
      if (sink === undefined) return
      if (event.kind === 'item.updated') {
        if (event.at - lastItemUpdateAt < ITEM_UPDATE_THROTTLE_MS) return
        lastItemUpdateAt = event.at
      }
      const withProcess =
        firstProgress && childPid !== undefined
          ? {
              ...event,
              pid: childPid,
              pgid: childPid,
              ...(childStartedAt === null ? {} : { startedAt: childStartedAt }),
            }
          : event
      firstProgress = false
      try {
        sink(withProcess)
      } catch {
        // liveness 遥测失败不得影响 Run 结果
      }
    }

    const proc = await run(
      this.bin,
      argv,
      spec.workspace.path,
      this.opts.spawnFn,
      (p) => {
        state.proc = p
        childPid = p.pid
        childStartedAt = new Date().toISOString()
        const sink = hooks?.onProgress
        if (sink !== undefined && childPid !== undefined) {
          firstProgress = false
          try {
            sink({
              kind: 'spawn',
              at: performance.now(),
              pid: childPid,
              pgid: childPid,
              startedAt: childStartedAt,
            })
          } catch {
            // 忽略遥测回调异常
          }
        }
      },
      (chunk) => {
        for (const event of parser.push(chunk)) emitProgress(event)
      },
      this.opts.env,
    )

    state.proc = null

    if (state.aborted) {
      const parsed = parser.end()
      return ok({
        status: state.timeout ? 'TIMEOUT' : 'CANCELLED',
        text: null,
        proposals: [],
        usage: parsed.usage,
        session_ref: null,
      })
    }

    const parsed = parser.end()

    if (proc.code !== 0) {
      const detail =
        parsed.errorMessage ||
        parsed.itemWarnings.join('; ') ||
        parsed.nonJsonLines.join(' ') ||
        proc.stderr ||
        `exit ${proc.code}`
      return err(makeError('HARNESS_UNAVAILABLE', `codex 退出码 ${proc.code}：${detail}`))
    }

    if (parsed.isError) {
      return ok({
        status: 'FAILED',
        text: parsed.errorMessage ?? parsed.text,
        proposals: [],
        usage: parsed.usage,
        session_ref: parsed.sessionRef,
      })
    }

    if (!parsed.sawTurnCompleted) {
      return err(makeError('PROTOCOL_ERROR', 'codex 输出中没有 turn.completed 事件'))
    }

    return ok({
      status: 'SUCCEEDED',
      text: parsed.text,
      proposals: [],
      usage: parsed.usage,
      session_ref: parsed.sessionRef,
    })
  }
}

/**
 * RunSpec -> codex CLI argv。
 *
 * 实测注意点：
 * - `codex exec` 支持 `-C` 与 `-s`；`codex exec resume` 不接受 `-C` 或 `-s`，且要求 `<SESSION_ID> <PROMPT>`。
 * - 只读阶段（`allowed_tools.length === 0`）新会话用 `-s read-only`；工具阶段用 `--dangerously-bypass-approvals-and-sandbox`。
 * - `manual` 权限模式在 headless 下无交互通道，显式拒绝（`CAPABILITY_UNSUPPORTED`）。
 */
export function buildCodexArgv(
  spec: RunSpec,
  opts: {
    readonly fallbackModel?: string
    readonly fallbackThinking?: string
    readonly sessionRef?: string
  } = {},
): Result<string[]> {
  if (spec.permissions.mode === 'manual') {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        'Codex headless 模式（codex exec）无交互审批通道，不支持 permissions.mode = manual',
      ),
    )
  }

  const requestedModel = (spec.model ?? opts.fallbackModel)?.trim()
  const requestedThinking = (spec.thinking ?? opts.fallbackThinking)?.trim()
  if (spec.thinking !== undefined && requestedThinking === '') {
    return err(makeError('CAPABILITY_UNSUPPORTED', 'RunSpec.thinking 不能为空白'))
  }
  if (requestedThinking !== undefined && !VALID_THINKING_RE.test(requestedThinking)) {
    return err(
      makeError('CAPABILITY_UNSUPPORTED', `Codex thinking 参数包含非法字符：${requestedThinking}`),
    )
  }

  // 加固定中文前缀，防止 prompt 以 `-` 开头时被 codex 参数解析器误判为 CLI 选项
  const prompt = `任务上下文如下：\n\n${renderPrompt(spec)}`
  const readOnly = spec.permissions.allowed_tools.length === 0

  if (opts.sessionRef !== undefined && opts.sessionRef !== '') {
    const argv = ['exec', 'resume', '--json', '--skip-git-repo-check']
    if (!readOnly) {
      argv.push('--dangerously-bypass-approvals-and-sandbox')
    }
    if (requestedModel !== undefined && requestedModel !== '') {
      argv.push('-m', requestedModel)
    }
    if (requestedThinking !== undefined) {
      argv.push('-c', `model_reasoning_effort="${requestedThinking}"`)
    }
    argv.push(opts.sessionRef, prompt)
    return ok(argv)
  }

  const argv = ['exec', '--json', '--skip-git-repo-check', '-C', spec.workspace.path]
  if (readOnly) {
    argv.push('-s', 'read-only')
  } else {
    argv.push('--dangerously-bypass-approvals-and-sandbox')
  }
  if (requestedModel !== undefined && requestedModel !== '') {
    argv.push('-m', requestedModel)
  }
  if (requestedThinking !== undefined) {
    argv.push('-c', `model_reasoning_effort="${requestedThinking}"`)
  }
  argv.push(prompt)
  return ok(argv)
}

function renderPrompt(spec: RunSpec): string {
  return spec.context.sections.map((s) => s.content).join('\n\n')
}

interface ProcResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * 执行 codex 子进程。
 * ⚠️ 必须显式 `stdio: ['ignore', 'pipe', 'pipe']`：若保持 stdin 打开，
 * `codex exec` 会打印 `Reading additional input from stdin...` 并永久阻塞。
 */
function run(
  bin: string,
  args: readonly string[],
  cwd: string,
  spawnFn: typeof spawn = spawn,
  onSpawn?: (p: ChildProcess) => void,
  onChunk?: (chunk: string) => void,
  env?: NodeJS.ProcessEnv,
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const p = spawnFn(bin, [...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: sanitizeHostExecutorEnv(env ?? process.env),
    })
    onSpawn?.(p)
    let stdout = ''
    let stderr = ''
    p.stdout?.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8')
      stdout += chunk
      onChunk?.(chunk)
    })
    p.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    p.on('error', (e: Error) => resolve({ code: -1, stdout, stderr: e.message }))
    p.on('close', (code: number | null) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

export function requireCodexBinary(bin = 'codex'): Result<void> {
  try {
    execFileSync(bin, ['--version'], { stdio: 'ignore' })
    return ok(undefined)
  } catch {
    return err(
      makeError(
        'HARNESS_UNAVAILABLE',
        `找不到可用的 \`${bin}\` CLI。请确认已安装 Codex CLI 且位于 PATH 上，或运行 \`codex login\` 完成登录。`,
      ),
    )
  }
}
