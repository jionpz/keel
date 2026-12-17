import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  ProjectCheckResult,
  ProjectVerificationProgress,
  ProjectVerificationRunner,
} from '../contracts/project-verification.js'
import {
  createBoundedLogCapture,
  DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
} from '../shared/fault-capsule.js'
import { reclaimProcessTree } from '../shared/process-reclamation.js'
import { sanitizeHostExecutorEnv } from './host-env.js'

const KILL_GRACE_MS = 2000

/**
 * output_excerpt 上限是 16384 字节；stdout、stderr 各保留固定上限的尾部窗口，
 * 加上截断前缀与流间分隔符后严格受 UTF-8 字节上限约束。
 * 同时附加 Head+Tail+Meta 结构化 `fault_capsule`（≤16384 UTF-8 字节），保留首因与末尾总结。
 */
export const OUTPUT_TAIL_LIMIT = 7900
export const OUTPUT_TRUNCATION_PREFIX = '（输出过长，已截断前部，以下为末尾）\n'

export const runProjectChecks: ProjectVerificationRunner = async (input) => {
  const results: ProjectCheckResult[] = []
  const timeoutAt = performance.now() + input.timeoutMs
  const timeout = AbortSignal.timeout(input.timeoutMs)
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout])
  const report = (event: ProjectVerificationProgress) => {
    try {
      input.onProgress?.(event)
    } catch {
      // 遥测异常不影响验证结果或清理。
    }
  }
  for (const [step, check] of input.checks.entries()) {
    if (signal.aborted) return err(makeError('RUN_TIMEOUT', '项目验证命令未全部执行'))
    // macOS 默认 tmpdir()（/var/folders/.../T）长达 ~49 字节，叠加长前缀会导致被测项目创建的 Unix Domain Socket 超出 sockaddr_un.sun_path 104 字节硬上限（listen EINVAL）。
    const baseTmpDir =
      process.platform !== 'win32' && tmpdir().length > 24 && existsSync('/tmp') ? '/tmp' : tmpdir()
    const tmpdirPath = await mkdtemp(join(baseTmpDir, 'kpct-'))
    try {
      if (signal.aborted) return err(makeError('RUN_TIMEOUT', '项目验证命令未全部执行'))
      const [program, ...args] = check.argv
      if (program === undefined) {
        return err(makeError('SCHEMA_VIOLATION', `项目验证缺少可执行文件：${check.id}`))
      }
      const result = await new Promise<Result<ProjectCheckResult>>((resolve) => {
        const child = spawn(program, args, {
          cwd: input.workspace,
          env: { ...sanitizeHostExecutorEnv(process.env), TMPDIR: tmpdirPath },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const combinedCapture = createBoundedLogCapture({
          stream: 'combined',
          maxHeadBytes: 4_096,
          maxTailBytes: 8_192,
          maxUtf8Bytes: DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
        })
        const streams = [child.stdout, child.stderr].map((stream, index) => {
          const capture = createBoundedLogCapture({
            stream: index === 0 ? 'stdout' : 'stderr',
            maxHeadBytes: 4_096,
            maxTailBytes: OUTPUT_TAIL_LIMIT,
          })
          stream.setEncoding('utf8').on('data', (text: string) => {
            capture.append(text)
            combinedCapture.append(text)
          })
          return () => {
            const { excerpt, truncated } = capture.tailExcerpt(OUTPUT_TAIL_LIMIT)
            return truncated ? `${OUTPUT_TRUNCATION_PREFIX}${excerpt}` : excerpt
          }
        })
        let started = false
        child.once('spawn', () => {
          if (signal.aborted) return
          started = true
          report({ phase: 'started', step, timeoutAt })
        })
        let settled = false
        let abortInFlight = false
        const settle = (value: Result<ProjectCheckResult>) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', killGroup)
          if (started) {
            report({ phase: 'finished', step, exitCode: value.ok ? value.value.exit_code : null })
          }
          resolve(value)
        }
        const killGroup = () => {
          if (abortInFlight || settled) return
          abortInFlight = true
          const pid = child.pid
          if (pid === undefined) {
            child.stdout?.destroy()
            child.stderr?.destroy()
            settle(err(makeError('RUN_TIMEOUT', `项目验证未完成：${check.id}`)))
            return
          }
          void reclaimProcessTree({
            pid,
            pgid: pid,
            workspacePath: input.workspace,
            graceMs: KILL_GRACE_MS,
            sigkillConfirmMs: 500,
          }).then(() => {
            child.stdout?.destroy()
            child.stderr?.destroy()
            settle(err(makeError('RUN_TIMEOUT', `项目验证未完成：${check.id}`)))
          })
        }
        child.once('close', (code) => {
          if (signal.aborted) {
            settle(err(makeError('RUN_TIMEOUT', `项目验证未完成：${check.id}`)))
          } else if (code === null) {
            settle(err(makeError('CAPABILITY_UNSUPPORTED', `项目验证异常终止：${check.id}`)))
          } else {
            const outputExcerpt =
              streams
                .map((read) => read())
                .filter(Boolean)
                .join('\n') || '（无输出）'
            const capsule =
              code !== 0 || combinedCapture.totalBytes() > OUTPUT_TAIL_LIMIT
                ? combinedCapture.buildCapsule({
                    maxUtf8Bytes: DEFAULT_FAULT_CAPSULE_MAX_UTF8_BYTES,
                  })
                : undefined
            settle(
              ok({
                id: check.id,
                argv: check.argv,
                exit_code: code,
                output_excerpt: outputExcerpt,
                ...(capsule === undefined ? {} : { fault_capsule: capsule }),
              }),
            )
          }
        })
        child.once('error', () => {
          settle(err(makeError('CAPABILITY_UNSUPPORTED', `无法启动项目验证命令：${check.id}`)))
        })
        signal.addEventListener('abort', killGroup, { once: true })
        if (signal.aborted) killGroup()
      })
      if (!result.ok) return result
      results.push(result.value)
    } finally {
      await rm(tmpdirPath, { recursive: true, force: true })
    }
  }
  return ok(results)
}
