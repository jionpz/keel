/**
 * ClaudeCodeAdapter —— Claude Code 官方 CLI 的 HarnessAdapter 实现（L2）。
 *
 * 事实来源：`docs/archive/tasks/2026-08/08-29-second-harness/research/claude-code-interface.md`
 * （本机 claude 2.1.222 `--help`）。argv 以 help 为准；事件字段本会话未抓到
 * live stdout，parser 缺字段则 null。
 *
 * 本任务不接线 `--json-schema`，不声明 CAP-STRUCTURED_OUTPUT。
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DisposeReport,
  HarnessAdapter,
  HarnessDescriptor,
  InterruptReason,
  RunHandle,
  RunResult,
  RunSpec,
  WorkspaceDiff,
} from '../../contracts/harness-adapter.js'
import type { CapabilityId } from '../../shared/ids.js'
import { sanitizeHostExecutorEnv } from '../host-env.js'
import { parseClaudeStream } from './claude-code-parse.js'
import { collectGitDiff, gitHeadSha } from './git-diff.js'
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

export interface ClaudeCodeOptions {
  /** 可执行文件，默认 'claude' */
  readonly bin?: string
  /**
   * 仅当调用方显式指定时传入 argv `--model`。
   * 缺省**不传** —— 由 claude 自己的配置决定，不能借用其它 harness 的模型。
   */
  readonly model?: string
  /** 仅当调用方显式指定时传入 argv `--effort`。 */
  readonly thinking?: string
  /** 仅加载显式 --mcp-config，隔离宿主用户全局插件 MCP 子进程（managed 默认开启）。 */
  readonly strictMcpConfig?: boolean
  readonly spawnFn?: typeof spawn
  /**
   * 显式子进程环境。省略时沿用本机普通 CLI 的兼容行为（process.env 经
   * `sanitizeClaudeEnv` 去掉宿主运行时变量）；managed 写执行必须传入 allowlist 环境。
   */
  readonly env?: NodeJS.ProcessEnv
  readonly interruptKillTimeoutMs?: number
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

interface RunState {
  readonly handle: RunHandle
  readonly spec: RunSpec
  readonly effort: ClaudeEffortLevel | undefined
  /** startRun 时的 HEAD —— collectChanges 的基线。null = 非 git 工作区 */
  readonly baseSha: string | null
  promise: Promise<Result<RunResult>>
  aborted: boolean
  timeout: boolean
  proc: ChildProcess | null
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

export class ClaudeCodeAdapter implements HarnessAdapter {
  private readonly bin: string
  private readonly model: string | undefined
  private readonly thinking: string | undefined
  private readonly runs = new Map<string, RunState>()
  /** handle 对象身份 → state：多轮同 run_id 时区分「哪一轮」 */
  private readonly byHandle = new WeakMap<RunHandle, RunState>()

  constructor(private readonly opts: ClaudeCodeOptions = {}) {
    this.bin = opts.bin ?? 'claude'
    this.model = opts.model
    this.thinking = opts.thinking
  }

  describe(): HarnessDescriptor {
    return {
      harness_id: 'claude',
      version: 'unknown',
      tier: tierOf(CLAUDE_CAPABILITIES),
      capabilities: CLAUDE_CAPABILITIES,
      tool_inventory: this.opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_314,
      cost_basis: 'estimated',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec): Promise<Result<RunHandle>> {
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
      this.opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_314,
      this.opts.allowShellFallback ?? false,
    )
    if (!tools.ok) return err(tools.error)

    const existing = this.runs.get(spec.idempotency_key)
    if (existing !== undefined) return ok(existing.handle)

    // 基线必须在**起进程之前**取：起完之后工作区可能已经被改过。
    const head = await gitHeadSha(spec.workspace.path)
    // 取基线期间可能有同键调用抢先登记 —— 幂等语义不能因为一个 await 破掉
    const raced = this.runs.get(spec.idempotency_key)
    if (raced !== undefined) return ok(raced.handle)

    const handle: RunHandle = { run_id: spec.run.run_id, harness_id: 'claude' }
    const state: RunState = {
      handle,
      spec,
      effort: effort.value,
      baseSha: head.ok ? head.value : null,
      aborted: false,
      timeout: false,
      proc: null,
      promise: Promise.resolve(ok({} as RunResult)),
    }
    state.promise = this.exec(spec, state, tools.value)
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
    // 相对 startRun 时的 HEAD —— 模型自己 commit 过也照样看得见（见 git-diff.ts）
    return collectGitDiff(state.spec.workspace.path, { since: state.baseSha })
  }

  async interrupt(handle: RunHandle, _reason: InterruptReason): Promise<Result<void>> {
    const state = this.find(handle)
    if (state === undefined) {
      return err(makeError('NOT_FOUND', `未知 run ${handle.run_id}`))
    }
    state.aborted = true
    state.timeout = _reason === 'timeout' || _reason === 'stalled'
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
        // 已退出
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

  /**
   * 定位 handle 对应的 state。
   *
   * RunHandle 只有 `run_id`，而 R-007 的回灌重试发生在**同一个 Run 内**：
   * `HarnessSessionManager.advance` 每轮都用同一 `run.run_id`、只把幂等键加上
   * `#turn<N>`。旧的「命中 run_id 第一个就返回」会让第 2 轮起的 `awaitResult`
   * 拿到第 1 轮那个**已结束**的 promise（实测：第 2 轮 12ms 就"完成"，真实进程
   * 还在后台跑），`interrupt` 也会打到陈旧 state 上打空 —— 墙钟因此形同虚设。
   *
   * 两步：调用方把 `startRun` 返回的 handle 原样传回来时按**对象身份**命中；
   * 传的是同形副本时（`SessionManager.interrupt` 就是这么构造的）退化为
   * 「该 run_id 最近的那个」—— 轮次串行，最近即当前轮。
   */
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
    tools: readonly string[],
  ): Promise<Result<RunResult>> {
    const prompt = renderPrompt(spec)
    const requestedModel = spec.model !== undefined ? spec.model.trim() : this.model?.trim()
    const argvOpts: ClaudeArgvOpts = {
      ...(requestedModel === undefined || requestedModel === '' ? {} : { model: requestedModel }),
      ...(state.effort === undefined ? {} : { effort: state.effort }),
      ...(this.opts.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
      prompt,
      tools,
    }
    const argv = buildClaudeArgv(spec, argvOpts)

    const proc = await run(
      this.bin,
      argv,
      spec.workspace.path,
      this.opts.spawnFn,
      (p) => {
        state.proc = p
      },
      this.opts.env,
    )

    state.proc = null

    if (state.aborted) {
      // 中断前的已花用量（issue #74）：stdout 由 run() 完整收集，中断后仍可解析。
      // 有 result 且带聚合值 → 以它为准（避免与 assistant 求和重复计数）；
      // result 存在但用量全空（畸形 / 被裁剪）→ 回退已见到的 assistant 累加值。
      // 两者都没有 → null + unavailable，不补 0（docs/08-cross-cutting.md §3.1）。
      const parsed = parseClaudeStream(proc.stdout)
      const hasAggregate =
        parsed.usage.tokens_in !== null ||
        parsed.usage.tokens_out !== null ||
        parsed.usage.cost_usd !== null
      return ok({
        status: state.timeout ? 'TIMEOUT' : 'CANCELLED',
        text: null,
        proposals: [],
        usage: hasAggregate ? parsed.usage : parsed.partialUsage,
        session_ref: null,
      })
    }

    const parsed = parseClaudeStream(proc.stdout)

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
 * CLI / run-issue 在副作用之前调用。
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
  const argv = ['-p', opts.prompt ?? '', '--output-format', 'stream-json', '--verbose']

  argv.push('--permission-mode', permissionMode(spec.permissions.mode))

  const tools =
    opts.tools !== undefined
      ? [...opts.tools]
      : requireClaudeTools(
          spec.permissions.allowed_tools,
          opts.toolInventory ?? CLAUDE_TOOL_INVENTORY_2_1_314,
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
 * claude 2.1.314 实测的可用工具清单（`system.init.tools`）。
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
  ls: ['LS'],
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
  inventory: readonly string[] = CLAUDE_TOOL_INVENTORY_2_1_314,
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

function renderPrompt(spec: RunSpec): string {
  return spec.context.sections.map((s) => s.content).join('\n\n')
}

/**
 * 宿主的 Claude Code 运行时变量 —— 只在「Keel 本身跑在某个 Claude Code 会话里」
 * 时才存在。子 claude 继承它们会**冒充**自己是宿主托管的子会话：
 *
 * - `PROVIDER_MANAGED_BY_HOST` + `MODEL_CATALOG=0` → claude 认为 provider 由宿主
 *   托管，拒绝 settings 里配的模型（实测：`[claude-code:unrecognized_model]`，
 *   退出码 1，同一个 argv 在干净环境下退出码 0）；
 * - `MESSAGING_SOCKET` / `MESSAGING_TOKEN` → 子进程可以反向连回父会话的 IPC。
 *
 * 凭据（`ANTHROPIC_*`）与其余环境**原样保留**：它们才是用户真正的配置。
 * 用显式黑名单而不是白名单，避免误删 `CLAUDE_CONFIG_DIR` 这类合法配置与
 * 代理 / 证书 / `PATH` 等运行前提。
 */
export function sanitizeClaudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizeHostExecutorEnv(env)
}

interface ProcResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * 执行子进程并**完整收集 stdout**。
 * 提前关管道会 SIGPIPE，会话可能没落盘（OMP 实测课，Claude 同样适用）。
 * stdin ignore：否则 claude 可能等输入挂起。
 * env 剔除宿主运行时变量，见 `sanitizeClaudeEnv`。
 */
function run(
  bin: string,
  args: readonly string[],
  cwd: string,
  spawnFn: typeof spawn = spawn,
  onSpawn?: (p: ChildProcess) => void,
  env?: NodeJS.ProcessEnv,
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const p = spawnFn(bin, [...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: sanitizeClaudeEnv(env ?? process.env),
    })
    onSpawn?.(p)
    let stdout = ''
    let stderr = ''
    p.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    p.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    p.on('error', (e: Error) => resolve({ code: -1, stdout, stderr: e.message }))
    p.on('close', (code: number | null) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}
