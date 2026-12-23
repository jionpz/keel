/**
 * CodexAdapter —— OpenAI Codex CLI 的 HarnessAdapter 实现（L1）。
 *
 * 事实来源：本机实测 `codex-cli 0.173.0`（`codex exec --json` / `codex exec resume --json`）。
 * 宿主直连执行（ADR-0021）：保留用户 ~/.codex/config.toml、skills、hooks、MCP 与登录态，
 * 只在子进程环境通过 `sanitizeHostExecutorEnv` 剔除 Keel 控制面秘密与嵌套会话变量。
 */

import { execFileSync } from 'node:child_process'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  HarnessDescriptor,
  PartialRunTelemetry,
  RunHandle,
  RunHooks,
  RunResult,
  RunSpec,
} from '../../contracts/harness-adapter.js'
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
} from './base-cli-adapter.js'
import { type CodexProgressEvent, CodexStreamParser } from './codex-parse.js'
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

export interface CodexOptions extends CliAdapterOptions {
  /** adapter 级 fallback 推理强度（写入 -c model_reasoning_effort=...） */
  readonly thinking?: string
}

interface CodexRunState extends CliRunState {
  parser: CodexStreamParser | null
}

export class CodexAdapter extends BaseCliHarnessAdapter<CodexRunState> {
  private readonly thinking: string | undefined

  constructor(private readonly opts: CodexOptions = {}) {
    super(opts, 'codex')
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

    const resumeSessionRef = spec.resume_session_ref?.trim()
    const argv = buildCodexArgv(spec, {
      ...(this.model === undefined ? {} : { fallbackModel: this.model }),
      ...(this.thinking === undefined ? {} : { fallbackThinking: this.thinking }),
      ...(resumeSessionRef === undefined || resumeSessionRef === ''
        ? {}
        : { sessionRef: resumeSessionRef }),
    })
    if (!argv.ok) return argv

    return this.registerRun(
      'codex',
      spec,
      (handle, baseSha) => ({
        handle,
        spec,
        parser: null,
        baseSha,
        aborted: false,
        timeout: false,
        proc: null,
        promise: Promise.resolve(ok({} as RunResult)),
      }),
      (state) => this.exec(spec, state, argv.value, hooks),
    )
  }

  override peekRunTelemetry(handle: RunHandle): PartialRunTelemetry | null {
    const state = this.find(handle)
    return state?.parser?.peekTelemetry() ?? null
  }

  private async exec(
    spec: RunSpec,
    state: CodexRunState,
    argv: readonly string[],
    hooks?: RunHooks,
  ): Promise<Result<RunResult>> {
    const parser = new CodexStreamParser(undefined, spec.workspace.path)
    state.parser = parser
    const progress = createCliProgressTracker<CodexProgressEvent>(
      hooks,
      'item.updated',
      CLI_PROGRESS_THROTTLE_MS,
    )

    const prompt = renderContextPrompt(spec, '任务上下文如下：\n\n')
    const useStdin = Buffer.byteLength(prompt, 'utf8') > CLI_ARGV_PROMPT_MAX_BYTES
    const runArgv = useStdin ? [...argv.slice(0, -1), '-'] : argv
    const proc = await spawnCliProcess(
      this.bin,
      runArgv,
      spec.workspace.path,
      this.opts.spawnFn,
      (p) => progress.onSpawn(p, state, true),
      (chunk) => {
        for (const event of parser.push(chunk)) progress.emit(event)
        if (!state.aborted && parser.shouldInterruptStalledProbe()) {
          void this.interrupt(state.handle, 'stalled')
        }
      },
      this.opts.env,
      useStdin ? prompt : undefined,
    )

    state.proc = null

    if (state.aborted) {
      const parsed = parser.end()
      const probe = parsed.repeatedProbe === null ? {} : { repeated_probe: parsed.repeatedProbe }
      return ok({
        ...probe,
        ...(state.timeout && state.interruptReason !== undefined
          ? { interrupt_reason: state.interruptReason }
          : {}),
        status: state.timeout ? 'TIMEOUT' : 'CANCELLED',
        text: null,
        proposals: [],
        usage: parsed.usage,
        session_ref: parsed.sessionRef,
        session_refs_observed: parsed.sessionRefsObserved,
        session_ref_changed: parsed.sessionRefChanged,
        turn_observation: parsed.turnObservation,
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
        session_refs_observed: parsed.sessionRefsObserved,
        session_ref_changed: parsed.sessionRefChanged,
        turn_observation: parsed.turnObservation,
      })
    }

    if (!parsed.sawTurnCompleted) {
      return err(makeError('PROTOCOL_ERROR', 'codex 输出中没有 turn.completed 事件'))
    }

    const falseNormal = detectFalseNormalTurnTail(parsed.text)
    if (falseNormal !== null) {
      return err(
        makeError('HARNESS_UNAVAILABLE', `codex 假正常收尾（模型工具调用畸形）：${falseNormal}`),
      )
    }

    return ok({
      status: 'SUCCEEDED',
      text: parsed.text,
      proposals: [],
      usage: parsed.usage,
      session_ref: parsed.sessionRef,
      session_refs_observed: parsed.sessionRefsObserved,
      session_ref_changed: parsed.sessionRefChanged,
      turn_observation: parsed.turnObservation,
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
  const prompt = renderContextPrompt(spec, '任务上下文如下：\n\n')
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
