/**
 * OmpAdapter —— Oh My Pi 的 HarnessAdapter 实现（L2）。
 *
 * 事实来源：`research/omp-interface.md`（本机实测 omp v17.4.2）。
 * 本文件中每一个 argv 参数都有实测依据，不是从文档推断的。
 */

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
  withTempPromptFile,
} from './base-cli-adapter.js'
import { NativeModelStream } from './model-stream.js'
import { OmpStreamParser, type ProgressEvent } from './omp-parse.js'
import { tierOf } from './tier.js'

/** 实测确认的能力集（research/omp-interface.md §7） */
export const OMP_CAPABILITIES: readonly CapabilityId[] = [
  'CAP-HEADLESS',
  'CAP-STREAM',
  'CAP-RESUME',
  'CAP-COST',
  'CAP-PERMISSION',
  'CAP-MODEL_OVERRIDE',
  'CAP-UNTRUSTED_WORKSPACE',
  // 刻意不含 CAP-STRUCTURED_OUTPUT —— omp --help 中没有 schema 约束类开关。
  // 于是 Proposal 必须走 post_validate 路径。
]

export type OmpOptions = CliAdapterOptions

interface OmpRunState extends CliRunState {
  parser: OmpStreamParser | null
}

export class OmpAdapter extends BaseCliHarnessAdapter<OmpRunState> {
  constructor(private readonly opts: OmpOptions = {}) {
    super(opts, 'omp')
  }

  describe(): HarnessDescriptor {
    return {
      harness_id: 'omp',
      version: 'unknown', // 可由 CAP-PROBE 在运行时校正；v0.1 不探测
      tier: tierOf(OMP_CAPABILITIES),
      capabilities: OMP_CAPABILITIES,
      tool_inventory: [
        'read',
        'bash',
        'edit',
        'write',
        'grep',
        'glob',
        'lsp',
        'python',
        'notebook',
        'browser',
        'task',
        'todo',
        'web_search',
      ],
      // OMP 的 usage.cost.total 存在，但文档未说明口径。
      // 在确认前按 estimated —— 只有 billed 才可用于对外计费。
      cost_basis: 'estimated',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>> {
    if (spec.model !== undefined && spec.model.trim() === '') {
      return err(makeError('CAPABILITY_UNSUPPORTED', 'RunSpec.model 不能为空白；空白不等于未指定'))
    }
    if (spec.thinking !== undefined) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          'OMP adapter 当前没有 thinking 参数；不能用项目默认值替代，也不能静默丢弃。',
        ),
      )
    }
    // 契约要求：untrusted 而未声明该能力 → 拒绝，**不得降级执行**
    if (spec.workspace.untrusted && !OMP_CAPABILITIES.includes('CAP-UNTRUSTED_WORKSPACE')) {
      return err(
        makeError('CAPABILITY_UNSUPPORTED', 'workspace.untrusted 要求 CAP-UNTRUSTED_WORKSPACE'),
      )
    }
    // OMP 无原生结构化输出，native 模式不可用
    if (spec.output_contract.mode === 'native') {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          'OMP 无 CAP-STRUCTURED_OUTPUT，请改用 output_contract.mode = post_validate',
        ),
      )
    }

    return this.registerRun(
      'omp',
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
      (state) => this.exec(spec, state, hooks),
    )
  }

  override peekRunTelemetry(handle: RunHandle): PartialRunTelemetry | null {
    const state = this.find(handle)
    return state?.parser?.peekTelemetry() ?? null
  }

  private async exec(
    spec: RunSpec,
    state: OmpRunState,
    hooks?: RunHooks,
  ): Promise<Result<RunResult>> {
    const argv = buildArgv(spec, this.model)
    const prompt = renderContextPrompt(spec)

    // 增量解析：边读边把进展交给控制面；最终结果仍由 end() 给出，
    // 与整段解析逐字段一致（parseOmpStream 也走同一个 parser）。
    const parser = new OmpStreamParser(
      undefined,
      hooks?.onProgress && new NativeModelStream('omp', hooks.onProgress),
    )
    state.parser = parser
    const progress = createCliProgressTracker<ProgressEvent>(
      hooks,
      'message_update',
      CLI_PROGRESS_THROTTLE_MS,
    )

    const useTempFile = Buffer.byteLength(prompt, 'utf8') > CLI_ARGV_PROMPT_MAX_BYTES
    const runSpawn = (promptArg: string) =>
      spawnCliProcess(
        this.bin,
        [...argv, promptArg],
        spec.workspace.path,
        this.opts.spawnFn,
        // 子进程创建后立即持有引用 —— interrupt 需要 kill 它
        (p) => progress.onSpawn(p, state, true),
        (chunk) => {
          parser.push(chunk, (event) => progress.emit(event))
        },
        this.opts.env,
      )
    const proc = useTempFile
      ? await withTempPromptFile(prompt, (filePath) => runSpawn(`@${filePath}`))
      : await runSpawn(prompt)

    // 进程已结束 —— 引用不再有意义
    state.proc = null

    if (state.aborted) {
      // 方案 B:timeout(R-009,墙钟超时→TIMEOUT→可重试)vs 人工取消(R-010→CANCELLED)
      //
      // usage 取增量解析器**已经见到**的值：中断前流里的 turn_end / message_end
      // 已带真实花费，丢掉会让 C-002 对最烧钱的中断场景失明（issue #74）。
      // 与 SUCCEEDED 路径同一口径（最后一次见到的值）；从未上报 → null + unavailable，
      // 不补 0（docs/08-cross-cutting.md §3.1）。end() 会冲刷残留半行，此处不再复用解析器。
      const parsed = parser.end()
      return ok({
        status: state.timeout ? 'TIMEOUT' : 'CANCELLED',
        ...(state.timeout && state.interruptReason !== undefined
          ? { interrupt_reason: state.interruptReason }
          : {}),
        text: null,
        proposals: [],
        usage: parsed.usage,
        session_ref: parsed.sessionRef,
        session_refs_observed: parsed.sessionRefsObserved,
        session_ref_changed: parsed.sessionRefChanged,
      })
    }

    const parsed = parser.end()

    if (proc.code !== 0) {
      const detail = parsed.nonJsonLines.join(' ') || proc.stderr || `exit ${proc.code}`
      return err(makeError('HARNESS_UNAVAILABLE', `omp 退出码 ${proc.code}：${detail}`))
    }
    if (!parsed.sawAgentEnd) {
      return err(makeError('PROTOCOL_ERROR', 'omp 输出中没有 agent_end 事件'))
    }

    const falseNormal = detectFalseNormalTurnTail(parsed.text)
    if (falseNormal !== null) {
      return err(
        makeError('HARNESS_UNAVAILABLE', `omp 假正常收尾（模型工具调用畸形）：${falseNormal}`),
      )
    }

    return ok({
      status: 'SUCCEEDED',
      // post_validate 模式的输入：Adapter 把文本原样带出，
      // 由调用方提取结构化提案
      text: parsed.text,
      // Proposal 的构造属 SessionManager；Adapter 不做解释
      proposals: [],
      usage: parsed.usage,
      session_ref: parsed.sessionRef,
      session_refs_observed: parsed.sessionRefsObserved,
      session_ref_changed: parsed.sessionRefChanged,
    })
  }
}

/**
 * RunSpec → omp argv。
 *
 * 纯函数，可单测而无需起进程。每一项的依据见 research/omp-interface.md。
 *
 * 模型优先取 `spec.model`（编排器按 stage 解析出的最终值），没有才用
 * adapter 构造时的 `fallbackModel`。两者都来自模型路由，不会各算一次。
 */
export function buildArgv(spec: RunSpec, fallbackModel?: string): string[] {
  const argv = ['-p', '--mode=json']
  const model = spec.model ?? fallbackModel
  if (model !== undefined && model !== '') {
    argv.push('--model', model)
  }

  argv.push('--cwd', spec.workspace.path)

  if (spec.permissions.allowed_tools.length === 0) {
    argv.push('--no-tools')
  } else {
    argv.push(`--tools=${spec.permissions.allowed_tools.join(',')}`)
  }

  argv.push(`--approval-mode=${approvalMode(spec.permissions.mode)}`)

  if (spec.limits.wall_clock_s > 0) {
    argv.push(`--max-time=${spec.limits.wall_clock_s}`)
  }

  return argv
}

/** Keel 的权限模式 → omp 的 approval-mode（always-ask | write | yolo） */
function approvalMode(mode: RunSpec['permissions']['mode']): string {
  switch (mode) {
    case 'manual':
      return 'always-ask'
    case 'accept_edits':
      return 'write'
    case 'auto':
      return 'yolo'
    case 'deny_unlisted':
      // omp 无完全对应项；用 always-ask 配合 --tools 白名单最接近
      return 'always-ask'
  }
}

/** Context → 提示词。v0.1 简单拼接；富格式属 ContextBuilder 的职责 */
// （已抽取至 base-cli-adapter.ts）
