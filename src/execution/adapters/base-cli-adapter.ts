/**
 * CLI Harness 适配器共享基类与子进程公共原语。
 *
 * 将 OmpAdapter、CodexAdapter、PiAdapter 与 ClaudeCodeAdapter 之间重复的
 * 运行态管理、handle 索引、SIGTERM/SIGKILL 进程组中断、dispose 清理、
 * 受控子进程启动及节流遥测转发收敛到单一抽象层。
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DisposeReport,
  HarnessAdapter,
  HarnessDescriptor,
  InterruptReason,
  PartialRunTelemetry,
  RunHandle,
  RunHooks,
  RunResult,
  RunSpec,
  WorkspaceDiff,
} from '../../contracts/harness-adapter.js'
import {
  createBoundedLogCapture,
  formatFaultCapsuleExcerpt,
  utf8ByteLength,
} from '../../shared/fault-capsule.js'
import { reclaimProcessTree } from '../../shared/process-reclamation.js'
import { sanitizeHostExecutorEnv } from '../host-env.js'
import { collectGitDiff, gitHeadSha } from './git-diff.js'

export interface CliAdapterOptions {
  /** 可执行文件名称或路径 */
  readonly bin?: string
  /** adapter 级 fallback 模型 */
  readonly model?: string
  /** 覆盖 spawn，供测试注入 */
  readonly spawnFn?: typeof spawn
  /** 显式子进程环境（统一经 sanitizeHostExecutorEnv 过滤宿主控制面秘密） */
  readonly env?: NodeJS.ProcessEnv
  /** interrupt 后 SIGTERM 到 SIGKILL 的兜底毫秒；默认 2000 */
  readonly interruptKillTimeoutMs?: number
}

export interface CliRunState {
  readonly handle: RunHandle
  readonly spec: RunSpec
  /** startRun 时的 HEAD —— collectChanges 的基线。null = 非 git 工作区 */
  readonly baseSha: string | null
  promise: Promise<Result<RunResult>>
  aborted: boolean
  /** reason='timeout' 或 'stalled' 时置为 true —— awaitResult 区分 TIMEOUT 与 CANCELLED */
  timeout: boolean
  /** 记录 interrupt 触发原因（例如 'timeout' vs 'stalled'）。 */
  interruptReason?: InterruptReason | undefined
  /** 已 spawn 的子进程 —— interrupt 需要它按进程组整组终止 */
  proc: ChildProcess | null
  /** interrupt 阶段登记的 SIGKILL 兜底定时器，子进程提前退出时立即撤销，防止 PGID 复用误伤。 */
  interruptTimer?: ReturnType<typeof setTimeout> | undefined
}

export interface CliProcResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export interface CliProgressTracker<TEvent extends { readonly kind: string; readonly at: number }> {
  readonly onSpawn: (p: ChildProcess, state: CliRunState, emitSpawnEvent?: boolean) => void
  readonly emit: (event: TEvent) => void
}

/** 通用节流毫秒窗口，避免流式 token 事件淹没控制面。 */
export const CLI_PROGRESS_THROTTLE_MS = 250

const FALSE_NORMAL_TURN_TAIL_RE =
  /Generation failed with finish reason:\s*(MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL)\s*$/i

/**
 * 检测上游 CLI 将模型畸形工具调用异常当普通文本吐出并以正常终态收尾的假绿场景。
 * 仅匹配输出文本尾部终止特征，避免正文或代码块中讨论该错误词时误判。
 */
export function detectFalseNormalTurnTail(text: string | null): string | null {
  if (text === null) return null
  const trimmed = text.trimEnd()
  if (trimmed === '') return null
  const match = FALSE_NORMAL_TURN_TAIL_RE.exec(trimmed)
  if (match === null) return null
  return match[0].trim()
}

/** Context → CLI 文本提示词。 */
export function renderContextPrompt(spec: RunSpec, prefix = ''): string {
  const body = spec.context.sections.map((s) => s.content).join('\n\n')
  return prefix === '' ? body : `${prefix}${body}`
}

/**
 * 构建带进程元信息首帧注入和增量事件节流的进度发射器。
 */
export function createCliProgressTracker<
  TEvent extends { readonly kind: string; readonly at: number },
>(
  hooks: RunHooks | undefined,
  throttledKind: string,
  throttleMs: number = CLI_PROGRESS_THROTTLE_MS,
): CliProgressTracker<TEvent> {
  let lastThrottledAt = Number.NEGATIVE_INFINITY
  let firstProgress = true
  let childPid: number | undefined
  let childStartedAt: string | null = null

  return {
    onSpawn: (p, state, emitSpawnEvent = false) => {
      state.proc = p
      childPid = p.pid
      childStartedAt = new Date().toISOString()
      if (!emitSpawnEvent || hooks?.onProgress === undefined || childPid === undefined) return
      firstProgress = false
      try {
        hooks.onProgress({
          kind: 'spawn',
          at: performance.now(),
          pid: childPid,
          pgid: childPid,
          startedAt: childStartedAt,
        } as unknown as Parameters<NonNullable<RunHooks['onProgress']>>[0])
      } catch {
        // liveness 遥测失败不得影响 Run 结果
      }
    },
    emit: (event) => {
      const sink = hooks?.onProgress
      if (sink === undefined) return
      if (event.kind === throttledKind) {
        if (event.at - lastThrottledAt < throttleMs) return
        lastThrottledAt = event.at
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
        sink(withProcess as unknown as Parameters<NonNullable<RunHooks['onProgress']>>[0])
      } catch {
        // liveness 遥测失败不得影响 Run 结果
      }
    },
  }
}

/** 无头 CLI stdout 内存安全上限：常规 JSONL 输出完整保留，超出后退化为 Head+Tail 胶囊防止 OOM */
const MAX_CLI_STDOUT_BYTES = 32 * 1024 * 1024

/**
 * 允许直接通过 CLI `argv` 传递提示词的安全字节上限（32 KiB）。
 * 超过此阈值必须走 `stdin` 或 `0600` 临时提示文件，规避 Linux 128 KiB `MAX_ARG_STRLEN` 与 macOS `ARG_MAX` 的 `spawn E2BIG`。
 */
export const CLI_ARGV_PROMPT_MAX_BYTES = 32 * 1024

/**
 * 将超长 prompt 写入 `0600` 权限临时 `.md` 文件，确保调用结束后 `finally` 清理。
 */
export async function withTempPromptFile<T>(
  prompt: string,
  fn: (promptFilePath: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'keel-prompt-'))
  const filePath = join(dir, 'prompt.md')
  await writeFile(filePath, prompt, { encoding: 'utf8', mode: 0o600 })
  try {
    return await fn(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * 执行无头 CLI 子进程并完整收集 stdout/stderr：
 * - 未提供 `stdinPayload` 时 stdin 显式 ignore，防止 CLI 等待标准输入挂起；
 * - 提供 `stdinPayload` 时通过 pipe 写入并立即 end，同时吞掉子进程提前退出导致的 EPIPE；
 * - detached: true 独立进程组，便于 interrupt 使用 kill(-pid) 整组清理；
 * - 完整收集 stdout 后再 resolve，避免提前断管引发 SIGPIPE 丢失会话文件；
 * - stderr 使用 O(1) 内存 Head+Tail+Meta 有界故障胶囊收集，避免巨量报错导致 OOM。
 */
export function spawnCliProcess(
  bin: string,
  args: readonly string[],
  cwd: string,
  spawnFn: typeof spawn = spawn,
  onSpawn?: (p: ChildProcess) => void,
  onChunk?: (chunk: string) => void,
  env?: NodeJS.ProcessEnv,
  stdinPayload?: string,
): Promise<CliProcResult> {
  return new Promise((resolve) => {
    const useStdin = stdinPayload !== undefined
    const p = spawnFn(bin, [...args], {
      cwd,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: true,
      env: sanitizeHostExecutorEnv(env ?? process.env),
    })
    onSpawn?.(p)
    if (useStdin && p.stdin !== null) {
      p.stdin.on('error', () => {
        // 子进程提前退出或拒绝 stdin 时避免未捕获 EPIPE 崩掉宿主
      })
      p.stdin.end(stdinPayload, 'utf8')
    }
    const stdoutDecoder = new TextDecoder()
    const stdoutCapsule = createBoundedLogCapture({ stream: 'stdout' })
    const stderrCapsule = createBoundedLogCapture({ stream: 'stderr' })
    let stdout = ''
    let stdoutBytes = 0
    let stdoutOverflowed = false
    let settled = false

    const finish = (code: number): void => {
      if (settled) return
      settled = true
      const rem = stdoutDecoder.decode()
      if (rem.length > 0) {
        stdoutCapsule.append(rem)
        if (!stdoutOverflowed) {
          const remBytes = utf8ByteLength(rem)
          if (stdoutBytes + remBytes <= MAX_CLI_STDOUT_BYTES) {
            stdout += rem
            stdoutBytes += remBytes
          } else {
            stdoutOverflowed = true
          }
        }
        onChunk?.(rem)
      }
      const boundedStdout = stdoutOverflowed
        ? formatFaultCapsuleExcerpt(stdoutCapsule.buildCapsule())
        : stdout
      const stderrText =
        stderrCapsule.totalBytes() === 0
          ? ''
          : formatFaultCapsuleExcerpt(stderrCapsule.buildCapsule())
      resolve({ code, stdout: boundedStdout, stderr: stderrText })
    }

    p.stdout?.on('data', (d: Buffer | string) => {
      const chunk = typeof d === 'string' ? d : stdoutDecoder.decode(d, { stream: true })
      if (chunk.length === 0) return
      stdoutCapsule.append(chunk)
      if (!stdoutOverflowed) {
        const chunkBytes = utf8ByteLength(chunk)
        if (stdoutBytes + chunkBytes <= MAX_CLI_STDOUT_BYTES) {
          stdout += chunk
          stdoutBytes += chunkBytes
        } else {
          stdoutOverflowed = true
          stdout = ''
        }
      }
      onChunk?.(chunk)
    })
    p.stderr?.on('data', (d: Buffer) => {
      stderrCapsule.append(d)
    })
    p.on('error', (e: Error) => {
      if (stderrCapsule.totalBytes() === 0) {
        stderrCapsule.append(e.message)
      }
      finish(-1)
    })
    p.on('close', (code: number | null) => finish(code ?? -1))
  })
}

export abstract class BaseCliHarnessAdapter<TState extends CliRunState = CliRunState>
  implements HarnessAdapter
{
  protected readonly bin: string
  protected readonly model: string | undefined
  protected readonly runs = new Map<string, TState>()
  /** handle 对象身份 → state：多轮同 run_id 时区分对应轮次 */
  protected readonly byHandle = new WeakMap<RunHandle, TState>()
  protected readonly sessionRefRetained: boolean = true

  constructor(
    protected readonly baseOpts: CliAdapterOptions,
    defaultBin: string,
  ) {
    this.bin = baseOpts.bin ?? defaultBin
    this.model = baseOpts.model
  }

  abstract describe(): HarnessDescriptor

  abstract startRun(spec: RunSpec, hooks?: RunHooks): Promise<Result<RunHandle>>

  peekRunTelemetry(_handle: RunHandle): PartialRunTelemetry | null {
    return null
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
    state.interruptReason = reason
    const proc = state.proc
    if (proc === null || proc.pid === undefined) return ok(undefined)
    const group = -proc.pid
    if (state.interruptTimer !== undefined) {
      clearTimeout(state.interruptTimer)
      state.interruptTimer = undefined
    }
    try {
      process.kill(group, 'SIGTERM')
    } catch {
      return ok(undefined)
    }
    const killTimeout = this.baseOpts.interruptKillTimeoutMs ?? 2000
    const clearInterruptTimer = () => {
      if (state.interruptTimer !== undefined) {
        clearTimeout(state.interruptTimer)
        state.interruptTimer = undefined
      }
      if (typeof proc.removeListener === 'function') {
        proc.removeListener('exit', clearInterruptTimer)
        proc.removeListener('close', clearInterruptTimer)
      }
    }
    const timer = setTimeout(() => {
      clearInterruptTimer()
      try {
        process.kill(group, 'SIGKILL')
      } catch {
        // 进程已退出
      }
    }, killTimeout)
    timer.unref()
    state.interruptTimer = timer
    if (typeof proc.once === 'function') {
      proc.once('exit', clearInterruptTimer)
      proc.once('close', clearInterruptTimer)
    } else if (typeof proc.on === 'function') {
      proc.on('exit', clearInterruptTimer)
      proc.on('close', clearInterruptTimer)
    }
    return ok(undefined)
  }

  async dispose(handle: RunHandle): Promise<Result<DisposeReport>> {
    const state = this.find(handle)
    let report: {
      confirmed?: boolean
      elapsedMs?: number
      quarantineRequired?: boolean
      detail?: string
    } = {}
    if (state !== undefined) {
      if (state.interruptTimer !== undefined) {
        clearTimeout(state.interruptTimer)
        state.interruptTimer = undefined
      }
      const proc = state.proc
      if (this.baseOpts.spawnFn === undefined && proc !== null && proc.pid !== undefined) {
        const stillRunning = proc.exitCode === null && proc.signalCode === null
        const graceMs = stillRunning
          ? Math.min(2000, this.baseOpts.interruptKillTimeoutMs ?? 2000)
          : 200
        const reclaimed = await reclaimProcessTree({
          pid: proc.pid,
          pgid: proc.pid,
          workspacePath: state.spec.workspace.path,
          graceMs,
          sigkillConfirmMs: 1000,
          alreadySentSigterm: state.aborted,
        })
        if (typeof proc.stdout?.destroy === 'function') proc.stdout.destroy()
        if (typeof proc.stderr?.destroy === 'function') proc.stderr.destroy()
        report = {
          confirmed: reclaimed.confirmed,
          elapsedMs: reclaimed.elapsedMs,
          quarantineRequired: reclaimed.quarantineRequired,
          detail: reclaimed.detail,
        }
      } else if (
        proc !== null &&
        proc.exitCode === null &&
        proc.signalCode === null &&
        typeof proc.once === 'function'
      ) {
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(waitTimer)
            resolve()
          }
          const waitMs = Math.min(2500, (this.baseOpts.interruptKillTimeoutMs ?? 2000) + 300)
          const waitTimer = setTimeout(() => {
            if (proc.pid !== undefined) {
              try {
                process.kill(-proc.pid, 'SIGKILL')
              } catch {
                // 进程已退出
              }
            }
            finish()
          }, waitMs)
          proc.once('close', finish)
          proc.once('exit', finish)
          proc.once('error', finish)
        })
      }
      for (const [k, v] of this.runs) if (v === state) this.runs.delete(k)
    }
    return ok({
      session_ref_retained: this.sessionRefRetained,
      workspace_cleaned: false,
      ...(report.confirmed === undefined ? {} : { reclamation_confirmed: report.confirmed }),
      ...(report.elapsedMs === undefined ? {} : { reclamation_ms: report.elapsedMs }),
      ...(report.quarantineRequired === undefined
        ? {}
        : { quarantine_required: report.quarantineRequired }),
      ...(report.detail === undefined ? {} : { reclamation_detail: report.detail }),
    })
  }

  protected find(handle: RunHandle): TState | undefined {
    const exact = this.byHandle.get(handle)
    if (exact !== undefined) return exact
    let latest: TState | undefined
    for (const v of this.runs.values()) if (v.handle.run_id === handle.run_id) latest = v
    return latest
  }

  protected async registerRun(
    harnessId: string,
    spec: RunSpec,
    createState: (handle: RunHandle, baseSha: string | null) => TState,
    execute: (state: TState) => Promise<Result<RunResult>>,
  ): Promise<Result<RunHandle>> {
    const existing = this.runs.get(spec.idempotency_key)
    if (existing !== undefined) return ok(existing.handle)

    const head = await gitHeadSha(spec.workspace.path)
    const raced = this.runs.get(spec.idempotency_key)
    if (raced !== undefined) return ok(raced.handle)

    const handle: RunHandle = { run_id: spec.run.run_id, harness_id: harnessId }
    const state = createState(handle, head.ok ? head.value : null)
    state.promise = execute(state)
    this.runs.set(spec.idempotency_key, state)
    this.byHandle.set(handle, state)
    return ok(handle)
  }
}
