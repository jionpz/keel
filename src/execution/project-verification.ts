import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  ProjectCheckResult,
  ProjectVerificationRunner,
} from '../contracts/project-verification.js'
import { sanitizeHostExecutorEnv } from './host-env.js'

const KILL_GRACE_MS = 2000

export const runProjectChecks: ProjectVerificationRunner = async (input) => {
  const results: ProjectCheckResult[] = []
  const timeout = AbortSignal.timeout(input.timeoutMs)
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout])
  for (const check of input.checks) {
    if (signal.aborted) return err(makeError('RUN_TIMEOUT', '项目验证命令未全部执行'))
    const tmpdir = await mkdtemp('/tmp/keel-project-check-tmp-')
    try {
      const [program, ...args] = check.argv
      const result = await new Promise<Result<ProjectCheckResult>>((resolve) => {
        const child = spawn(program, args, {
          cwd: input.workspace,
          env: { ...sanitizeHostExecutorEnv(process.env), TMPDIR: tmpdir },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const streams = [child.stdout, child.stderr].map((stream) => {
          let output: string | null = ''
          stream.setEncoding('utf8').on('data', (text: string) => {
            if (output !== null) output = output.length + text.length > 7999 ? null : output + text
          })
          return () => output?.replaceAll('\0', '') ?? '（输出超过摘录上限）'
        })
        let killTimer: ReturnType<typeof setTimeout> | undefined
        const killGroup = () => {
          if (child.pid === undefined) return
          try {
            process.kill(-child.pid, 'SIGTERM')
          } catch {
            return
          }
          killTimer = setTimeout(() => {
            if (child.pid === undefined) return
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {
              // 进程组已退出
            }
          }, KILL_GRACE_MS)
        }
        const cleanup = () => {
          signal.removeEventListener('abort', killGroup)
          if (killTimer !== undefined) clearTimeout(killTimer)
        }
        child.once('close', (code) => {
          cleanup()
          if (signal.aborted) {
            resolve(err(makeError('RUN_TIMEOUT', `项目验证未完成：${check.id}`)))
          } else if (code === null) {
            resolve(err(makeError('CAPABILITY_UNSUPPORTED', `项目验证异常终止：${check.id}`)))
          } else {
            resolve(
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
          cleanup()
          resolve(err(makeError('CAPABILITY_UNSUPPORTED', `无法启动项目验证命令：${check.id}`)))
        })
        signal.addEventListener('abort', killGroup, { once: true })
        if (signal.aborted) killGroup()
      })
      if (!result.ok) return result
      results.push(result.value)
    } finally {
      await rm(tmpdir, { recursive: true, force: true })
    }
  }
  return ok(results)
}
