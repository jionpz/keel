import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  ProjectCheckResult,
  ProjectVerificationRunner,
} from '../contracts/project-verification.js'
import { reclaimProcessTree } from '../shared/process-reclamation.js'
import { sanitizeHostExecutorEnv } from './host-env.js'

const KILL_GRACE_MS = 2000

/**
 * output_excerpt 上限是 16000 字符；stdout、stderr 各保留固定上限的尾部窗口，
 * 加上截断前缀与流间分隔符后仍低于该上限（2 * (7900 + 19) + 1 = 15839）。
 * 尾部窗口而非整段丢弃，是为了让超长输出里的最终失败行仍然可见。
 */
export const OUTPUT_TAIL_LIMIT = 7900
export const OUTPUT_TRUNCATION_PREFIX = '（输出过长，已截断前部，以下为末尾）\n'

/** 只保留末尾 limit 个字符，且不从一个 UTF-16 代理对的中间切开。 */
function tailOf(value: string, limit: number): string {
  if (value.length <= limit) return value
  let start = value.length - limit
  const first = value.charCodeAt(start)
  if (first >= 0xdc00 && first <= 0xdfff) start += 1
  return value.slice(start)
}

/**
 * 把新分块并入尾部窗口。只拼接「上一次的尾部 + 本次分块」，中间串不超过 2 * limit，
 * 因此缓存大小与累计输出量无关。
 */
function appendTail(previous: string, chunk: string, limit: number): string {
  return tailOf(chunk.length >= limit ? chunk : previous + chunk, limit)
}

export const runProjectChecks: ProjectVerificationRunner = async (input) => {
  const results: ProjectCheckResult[] = []
  const timeout = AbortSignal.timeout(input.timeoutMs)
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout])
  for (const check of input.checks) {
    if (signal.aborted) return err(makeError('RUN_TIMEOUT', '项目验证命令未全部执行'))
    const tmpdirPath = await mkdtemp(join(tmpdir(), 'keel-project-check-tmp-'))
    try {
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
        const streams = [child.stdout, child.stderr].map((stream) => {
          let tail = ''
          let truncated = false
          stream.setEncoding('utf8').on('data', (text: string) => {
            if (!truncated && tail.length + text.length > OUTPUT_TAIL_LIMIT) truncated = true
            tail = appendTail(tail, text, OUTPUT_TAIL_LIMIT)
          })
          return () => {
            const excerpt = tail.replaceAll('\0', '')
            return truncated ? `${OUTPUT_TRUNCATION_PREFIX}${excerpt}` : excerpt
          }
        })
        let settled = false
        let abortInFlight = false
        const settle = (value: Result<ProjectCheckResult>) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', killGroup)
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
            settle(
              ok({
                id: check.id,
                argv: check.argv,
                exit_code: code,
                output_excerpt:
                  streams
                    .map((read) => read())
                    .filter(Boolean)
                    .join('\n') || '（无输出）',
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
