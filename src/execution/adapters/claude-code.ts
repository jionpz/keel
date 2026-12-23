/**
 * ClaudeCodeAdapter —— Claude Code 官方 CLI 的 HarnessAdapter 实现（L2）。
 *
 * 事实来源：`docs/archive/tasks/2026-08/08-29-second-harness/research/claude-code-interface.md`
 * （本机 claude 2.1.222 `--help`）。argv 以 help 为准；事件字段本会话未抓到
 * live stdout，parser 缺字段则 null。
 *
 * 本任务不接线 `--json-schema`，不声明 CAP-STRUCTURED_OUTPUT。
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
import { sanitizeHostExecutorEnv } from '../host-env.js'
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
import { type ClaudeProgressEvent, ClaudeStreamParser } from './claude-code-parse.js'
import { NativeModelStream } from './model-stream.js'
import { tierOf } from './tier.js'

/**
 * 本任务声明的能力。STRUCTURED_OUTPUT / INTERRUPT / PROBE 刻意不含：
 * json-schema 未接线；中断靠进程组 SIGTERM，不宣称 SDK interrupt；
 * system/init.capabilities[] 本机未验证。
 */
export const CLAUDE_CAPABILITIES: readonly CapabilityId[] = [
  'CAP-HEADLESS',
  'CAP-UNTRUSTED_WORKSPACE',
  'CAP-STREAM',
  'CAP-RESUME',
  'CAP-COST',
  'CAP-PERMISSION',
  'CAP-MODEL_OVERRIDE',
]

export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number]

export interface ClaudeCodeOptions extends CliAdapterOptions {
  /** 仅当调用方显式指定时传入 argv `--effort`。 */
  readonly thinking?: string
  /** 仅加载显式 --mcp-config，隔离宿主用户全局插件 MCP 子进程（managed 默认开启）。 */
  readonly strictMcpConfig?: boolean
  readonly toolInventory?: readonly string[]
  readonly allowShellFallback?: boolean
}

export interface ClaudeArgvOpts {
  readonly model?: string
  readonly effort?: string
  readonly strictMcpConfig?: boolean
  /** 有上一轮 session_ref 时加 `--resume`。RunSpec 无此字段，由调用方传入。 */
  readonly sessionRef?: string
  readonly tools?: readonly string[]
  readonly toolInventory?: readonly string[]
  readonly allowShellFallback?: boolean
  /**
   * prompt 必须**紧跟 `-p`**。2.1.300 起把 prompt 放 argv 末位会报
   * `Input must be provided either through stdin or as a prompt argument`。
   */
  readonly prompt?: string
}

interface ClaudeRunState extends CliRunState {
  readonly effort: ClaudeEffortLevel | undefined
  parser: ClaudeStreamParser | null
}

function resolveClaudeEffort(raw: string | undefined): Result<ClaudeEffortLevel | undefined> {
  if (raw === undefined) return ok(undefined)
  const trimmed = raw.trim()
  if (trimmed === '') {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        'Claude Code thinking 不能为空白；省略它表示不覆盖默认推理强度',
      ),
    )
  }
  if (!(CLAUDE_EFFORT_LEVELS as readonly string[]).includes(trimmed)) {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `Claude Code 不支持 thinking=${trimmed}（支持：${CLAUDE_EFFORT_LEVELS.join(' | ')}）`,
      ),
    )
  }
  return ok(trimmed as ClaudeEffortLevel)
}

export class ClaudeCodeAdapter extends BaseCliHarnessAdapter<ClaudeRunState> {
  private readonly thinking: string | undefined

  constructor(private readonly opts: ClaudeCodeOptions = {}) {
    super(opts, 'claude')
    this.thinking = opts.thinking
  }

  describe(): HarnessDescriptor {
    return {
      harness_id: 'claude',
      version: 'unknown',
      tier: tierOf(CLAUDE_CAPABILITIES),
      capabilities: CLAUDE_CAPABILITIES,
      tool_inventory: this.opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_337,
      cost_basis: 'estimated',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>> {
    if (
      spec.limits.max_turns !== undefined &&
      (!Number.isSafeInteger(spec.limits.max_turns) || spec.limits.max_turns < 1)
    )
      return err(makeError('CONFIG_INVALID', 'Claude Code max_turns 必须是正整数'))
    if (spec.model !== undefined && spec.model.trim() === '') {
      return err(makeError('CAPABILITY_UNSUPPORTED', 'RunSpec.model 不能为空白；空白不等于未指定'))
    }
    const effort = resolveClaudeEffort(spec.thinking ?? this.thinking)
    if (!effort.ok) return effort
    if (spec.workspace.untrusted && !CLAUDE_CAPABILITIES.includes('CAP-UNTRUSTED_WORKSPACE')) {
      return err(
        makeError('CAPABILITY_UNSUPPORTED', 'workspace.untrusted 要求 CAP-UNTRUSTED_WORKSPACE'),
      )
    }
    if (spec.output_contract.mode === 'native') {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          'Claude Code Adapter 本任务未接线 --json-schema，请改用 output_contract.mode = post_validate',
        ),
      )
    }

    const tools = resolveClaudeTools(
      spec.permissions.allowed_tools,
      this.opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_337,
      this.opts.allowShellFallback ?? false,
    )
    if (!tools.ok) return err(tools.error)

    return this.registerRun(
      'claude',
      spec,
      (handle, baseSha) => ({
        handle,
        spec,
        effort: effort.value,
        parser: null,
        baseSha,
        aborted: false,
        timeout: false,
        proc: null,
        promise: Promise.resolve(ok({} as RunResult)),
      }),
      (state) => this.exec(spec, state, tools.value, hooks),
    )
  }

  override peekRunTelemetry(handle: RunHandle): PartialRunTelemetry | null {
    const state = this.find(handle)
    return state?.parser?.peekTelemetry() ?? null
  }

  private async exec(
    spec: RunSpec,
    state: ClaudeRunState,
    tools: readonly string[],
    hooks?: RunHooks,
  ): Promise<Result<RunResult>> {
    const prompt = renderContextPrompt(spec)
    const useStdin = Buffer.byteLength(prompt, 'utf8') > CLI_ARGV_PROMPT_MAX_BYTES
    const requestedModel = spec.model !== undefined ? spec.model.trim() : this.model?.trim()
    const resumeSessionRef = spec.resume_session_ref?.trim()
    const argvOpts: ClaudeArgvOpts = {
      ...(requestedModel === undefined || requestedModel === '' ? {} : { model: requestedModel }),
      ...(state.effort === undefined ? {} : { effort: state.effort }),
      ...(this.opts.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
      ...(resumeSessionRef === undefined || resumeSessionRef === ''
        ? {}
        : { sessionRef: resumeSessionRef }),
      ...(useStdin ? {} : { prompt }),
      tools,
    }
    const argv = buildClaudeArgv(spec, argvOpts)
    const parser = new ClaudeStreamParser(
      undefined,
      spec.workspace.path,
      hooks?.onProgress && new NativeModelStream('claude', hooks.onProgress),
    )
    state.parser = parser
    const progress = createCliProgressTracker<ClaudeProgressEvent>(
      hooks,
      'message_update',
      CLI_PROGRESS_THROTTLE_MS,
    )

    const proc = await spawnCliProcess(
      this.bin,
      argv,
      spec.workspace.path,
      this.opts.spawnFn,
      (p) => progress.onSpawn(p, state, true),
      (chunk) => {
        parser.push(chunk, (event) => progress.emit(event))
        if (!state.aborted && parser.shouldInterruptStalledProbe()) {
          void this.interrupt(state.handle, 'stalled')
        }
      },
      this.opts.env,
      useStdin ? prompt : undefined,
    )

    state.proc = null
    const parsed = parser.end()

    const receipt = {
      text: null,
      proposals: [],
      usage: {
        ...parsed.usage,
        tokens_in: parsed.usage.tokens_in ?? parsed.partialUsage.tokens_in,
        tokens_out: parsed.usage.tokens_out ?? parsed.partialUsage.tokens_out,
      },
      session_ref: parsed.sessionRef,
      session_refs_observed: parsed.sessionRefsObserved,
      session_ref_changed: parsed.sessionRefChanged,
      turn_observation: parsed.turnObservation,
    }
    const probe = parsed.repeatedProbe === null ? {} : { repeated_probe: parsed.repeatedProbe }
    if (state.aborted)
      return state.timeout
        ? ok({
            ...receipt,
            ...probe,
            status: 'TIMEOUT',
            ...(state.interruptReason === undefined
              ? {}
              : { interrupt_reason: state.interruptReason }),
          })
        : ok({ ...receipt, status: 'CANCELLED' })
    if (parsed.exhaustedLimit !== null)
      return ok({ ...receipt, ...probe, status: 'FAILED', exhausted_limit: parsed.exhaustedLimit })

    if (proc.code !== 0) {
      const stdoutDetail =
        (parsed.isError && parsed.text !== null ? parsed.text : null) ??
        (parsed.nonJsonLines.join(' ').trim() || null) ??
        parsed.text
      const stderrDetail = proc.stderr.trim() || null
      const parts = [stdoutDetail, stderrDetail].filter((part): part is string => part !== null)
      const detail = parts.length > 0 ? parts.join(' | ') : `exit ${proc.code}`
      return err(makeError('HARNESS_UNAVAILABLE', `claude 退出码 ${proc.code}：${detail}`))
    }
    if (parsed.isError) {
      return err(
        makeError(
          'PROTOCOL_ERROR',
          `claude result.is_error：${parsed.text ?? (parsed.nonJsonLines.join(' ') || '无文本')}`,
        ),
      )
    }
    if (!parsed.sawResult || parsed.text === null) {
      return err(
        makeError(
          'PROTOCOL_ERROR',
          'claude 输出中没有 type=result 或文本为空（post_validate 需要非空 text）',
        ),
      )
    }

    const falseNormal = detectFalseNormalTurnTail(parsed.text)
    if (falseNormal !== null) {
      return err(
        makeError('HARNESS_UNAVAILABLE', `claude 假正常收尾（模型工具调用畸形）：${falseNormal}`),
      )
    }

    return ok({ ...receipt, status: 'SUCCEEDED', text: parsed.text })
  }
}

/**
 * 认证探测结果：true=已登录，false=未登录，null=无法判定（缺二进制 / 超时 /
 * 输出不可解析）。null 必须**不**当作未登录 —— 否则缺 claude 时会误报 AUTH_FAILED，
 * 把「装没装」和「登没登」两个问题混成一个。
 */
export type ClaudeAuthProbe = (bin: string) => boolean | null

/** 已就绪的环境变量凭据名（只判断存在，不读取/转发值）。 */
export function envCredentialName(): 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' | undefined {
  const key = process.env.ANTHROPIC_API_KEY
  if (key !== undefined && key.trim() !== '') return 'ANTHROPIC_API_KEY'
  const token = process.env.ANTHROPIC_AUTH_TOKEN
  if (token !== undefined && token.trim() !== '') return 'ANTHROPIC_AUTH_TOKEN'
  return undefined
}

/**
 * 读本地登录状态（零网络）。`--bare` 跳的是 hooks / LSP / 插件同步与
 * OAuth·钥匙串读取，**不影响** `~/.claude/settings.json` 里的网关 env，
 * 因此本机配置了网关 token 时 `auth status` 会如实报 loggedIn:true。
 */
export function probeClaudeAuth(bin = 'claude'): boolean | null {
  try {
    const out = execFileSync(bin, ['auth', 'status', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      encoding: 'utf8',
    })
    const parsed = JSON.parse(out) as { loggedIn?: unknown }
    return parsed.loggedIn === true
  } catch {
    return null
  }
}

/**
 * `--bare` 不读 OAuth / 钥匙串，但**接受**三种凭据：环境变量 API key、
 * 环境变量 auth token、或 claude 自身配置里的登录态。CLI 与 preflight 共用。
 */
export function claudeAuthMissingDetail(): string {
  return [
    'Claude Code 缺少可用凭据，可通过任一方式提供：',
    '(1) 环境变量 ANTHROPIC_API_KEY；',
    '(2) 环境变量 ANTHROPIC_AUTH_TOKEN（网关场景）；',
    '(3) 运行 `claude auth login`（`claude auth status` 报 loggedIn:true，或在 ~/.claude/settings.json 配置网关）。',
    'Keel 不读取也不转发任何 token 值。',
  ].join(' ')
}

export function requireClaudeAuth(
  bin = 'claude',
  probe: ClaudeAuthProbe = probeClaudeAuth,
): Result<void> {
  if (envCredentialName() !== undefined) return ok(undefined)
  const loggedIn = probe(bin)
  if (loggedIn === false) {
    return err(makeError('AUTH_FAILED', claudeAuthMissingDetail()))
  }
  return ok(undefined)
}

/**
 * `claude --version` 失败 → HARNESS_UNAVAILABLE。
 * 必须在进 loop / ingest **之前**调用：缺二进制若拖到 spawn，错误可重试，
 * 会一路 T-030 落到 T-031，与 Policy 闸门同终态。
 */
export function requireClaudeBinary(bin = 'claude'): Result<void> {
  try {
    execFileSync(bin, ['--version'], { stdio: 'pipe' })
    return ok(undefined)
  } catch {
    return err(
      makeError(
        'HARNESS_UNAVAILABLE',
        `找不到可用的 \`${bin}\` CLI。缺它时每个 run 都会失败并重试到 T-031 升人工，` +
          '与 Policy 闸门同终态。补法：安装 Claude Code CLI（`claude` 在 PATH 上）。',
      ),
    )
  }
}

/**
 * 控制面与 CLI 在副作用之前调用的就绪检查。
 * 先认证（AUTH_FAILED）再二进制（HARNESS_UNAVAILABLE）：
 * 探测不可判定时认证放行，由二进制检查给出准确归类。
 */
export function requireClaudeReady(
  bin = 'claude',
  probe: ClaudeAuthProbe = probeClaudeAuth,
): Result<void> {
  const auth = requireClaudeAuth(bin, probe)
  if (!auth.ok) return auth
  return requireClaudeBinary(bin)
}

/**
 * RunSpec → claude argv。纯函数，可单测而无需起进程。
 *
 * 工作目录靠 spawn `cwd`，help 没有 `--cwd`。prompt 由 exec 放 argv 末位。
 */
export function buildClaudeArgv(spec: RunSpec, opts: ClaudeArgvOpts = {}): string[] {
  // prompt 紧跟 -p；`--verbose` 是 2.1.300 起 `--print` + `stream-json` 的硬要求
  // （报错原文：`--output-format=stream-json requires --verbose`）。
  // 不传 --bare，保留用户在宿主环境安装的 skills、MCP、hooks、插件与登录态。
  const argv =
    opts.prompt === undefined
      ? ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
      : [
          '-p',
          opts.prompt,
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
        ]

  argv.push('--permission-mode', permissionMode(spec.permissions.mode))
  if (spec.limits.max_turns !== undefined) {
    argv.push('--max-turns', String(spec.limits.max_turns))
  }

  const tools =
    opts.tools !== undefined
      ? [...opts.tools]
      : requireClaudeTools(
          spec.permissions.allowed_tools,
          opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_337,
          opts.allowShellFallback ?? false,
        )
  if (tools.length === 0) {
    // help：Use "" to disable all tools
    argv.push('--tools', '')
  } else {
    argv.push('--tools', tools.join(','))
    if (authorizesAutomatically(spec.permissions.mode, tools)) {
      argv.push('--allowedTools', tools.join(','))
    }
  }

  if (opts.sessionRef !== undefined && opts.sessionRef !== '') {
    argv.push('--resume', opts.sessionRef)
  }

  if (opts.model !== undefined && opts.model !== '') {
    argv.push('--model', opts.model)
  }

  if (opts.effort !== undefined) {
    const effort = opts.effort.trim()
    if (effort === '') {
      throw new Error('effort 不能为空白；省略它表示不覆盖默认推理强度')
    }
    argv.push('--effort', effort)
  }

  if (opts.strictMcpConfig === true) {
    argv.push('--strict-mcp-config')
  }

  if (spec.limits.budget_usd !== null) {
    argv.push('--max-budget-usd', String(spec.limits.budget_usd))
  }

  return argv
}

/**
 * claude 2.1.337 实测的可用工具清单（`system.init.tools` 含原生 Grep / Glob，无独立 LS）。
 */
export const CLAUDE_TOOL_INVENTORY_2_1_337: readonly string[] = [
  'Task',
  'Bash',
  'CronCreate',
  'CronDelete',
  'CronList',
  'DesignSync',
  'Edit',
  'EnterWorktree',
  'ExitWorktree',
  'Glob',
  'Grep',
  'ListAgents',
  'LSP',
  'Monitor',
  'NotebookEdit',
  'PushNotification',
  'Read',
  'ReportFindings',
  'ScheduleWakeup',
  'SendMessage',
  'Skill',
  'TaskStop',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
]

/**
 * claude 2.1.314 历史可用工具清单（留作兼容回退基线测试用）。
 *
 * 不含 Grep / Glob / Agent：因此 `grep` / `find` / `ls` 回退 `Bash` 并获得 shell，
 * 不是只读；`delegate` 按清单选 `Task` 或 `Agent`。
 */
export const CLAUDE_TOOL_INVENTORY_2_1_314: readonly string[] = [
  'Task',
  'Bash',
  'CronCreate',
  'CronDelete',
  'CronList',
  'DesignSync',
  'Edit',
  'EnterWorktree',
  'ExitWorktree',
  'ListAgents',
  'LSP',
  'Monitor',
  'NotebookEdit',
  'PushNotification',
  'Read',
  'ReportFindings',
  'ScheduleWakeup',
  'SendMessage',
  'Skill',
  'TaskStop',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
]

export const CLAUDE_SHELL_FALLBACK_TOOLS: readonly string[] = ['grep', 'find', 'ls']

const CLAUDE_TOOL_ALIASES: Readonly<Record<string, string>> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  bash: 'Bash',
}

const CLAUDE_SEARCH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  grep: ['Grep'],
  find: ['Glob'],
  ls: ['LS', 'Glob'],
}

type ClaudeToolResolution =
  | { readonly name: string }
  | { readonly missing: string }
  | { readonly fallback: string }
  | null

function resolveClaudeToolName(
  raw: string,
  inventory: readonly string[],
  allowShellFallback: boolean,
): ClaudeToolResolution {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (inventory.includes(trimmed)) return { name: trimmed }
  const key = trimmed.toLowerCase()
  if (key === 'delegate') {
    if (inventory.includes('Task')) return { name: 'Task' }
    if (inventory.includes('Agent')) return { name: 'Agent' }
    return { missing: 'Task / Agent' }
  }
  const mapped = CLAUDE_TOOL_ALIASES[key]
  if (mapped !== undefined) {
    return inventory.includes(mapped) ? { name: mapped } : { missing: mapped }
  }
  const native = CLAUDE_SEARCH_ALIASES[key]?.find((name) => inventory.includes(name))
  if (native !== undefined) return { name: native }
  if (!CLAUDE_SHELL_FALLBACK_TOOLS.includes(key)) return null
  if (!allowShellFallback) return { fallback: 'Bash' }
  return inventory.includes('Bash') ? { name: 'Bash' } : { missing: 'Bash' }
}

export function resolveClaudeTools(
  tools: readonly string[],
  inventory: readonly string[] = CLAUDE_TOOL_INVENTORY_2_1_337,
  allowShellFallback = false,
): Result<readonly string[]> {
  const out: string[] = []
  for (const raw of tools) {
    const resolved = resolveClaudeToolName(raw, inventory, allowShellFallback)
    if (resolved === null) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          `未知工具名 ${raw}：当前 Claude Code 工具清单是 ${inventory.join(', ')}；` +
            'grep / find / ls 需要原生 Grep / Glob / LS 或显式允许 Bash 回退，delegate 需要 Task 或 Agent。' +
            '未知值不会静默丢弃。',
        ),
      )
    }
    if ('fallback' in resolved) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          `工具名 ${raw} 在当前 Claude Code 清单里没有原生实现；` +
            `回退 ${resolved.fallback} 会获得 shell 权限，必须显式 allowShellFallback。` +
            '不会静默给只读角色加 shell。',
        ),
      )
    }
    if ('missing' in resolved) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          `工具名 ${raw} 需要 ${resolved.missing}，但当前工具清单里没有它：` +
            `${inventory.join(', ')}。不会静默丢弃该工具。`,
        ),
      )
    }
    if (!out.includes(resolved.name)) out.push(resolved.name)
  }
  return ok(out)
}

function requireClaudeTools(
  tools: readonly string[],
  inventory: readonly string[],
  allowShellFallback: boolean,
): string[] {
  const resolved = resolveClaudeTools(tools, inventory, allowShellFallback)
  if (!resolved.ok) throw new Error(resolved.error.detail)
  return [...resolved.value]
}

function authorizesAutomatically(
  mode: RunSpec['permissions']['mode'],
  tools: readonly string[],
): boolean {
  if (mode === 'auto' || mode === 'deny_unlisted') return true
  if (mode === 'accept_edits') return tools.includes('Bash')
  return false
}

function permissionMode(mode: RunSpec['permissions']['mode']): string {
  switch (mode) {
    case 'manual':
      return 'manual'
    case 'accept_edits':
      return 'acceptEdits'
    case 'auto':
      // `dontAsk` 在 2.1.300 下**拒绝** Edit（实测：Permission to use Edit has
      // been denied because Claude Code is running in don't ask mode），而 headless
      // 无人可问。`acceptEdits` 才是「不打断、允许落盘」的正确映射；只读阶段
      // 的 --tools 里没有 Edit，因此不会因此多出写权限。
      return 'acceptEdits'
    case 'deny_unlisted':
      return 'manual'
  }
}

export function sanitizeClaudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizeHostExecutorEnv(env)
}
