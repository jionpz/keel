import { execFileSync } from 'node:child_process'

export interface ProcessInfo {
  readonly alive: boolean
  /** `ps -o lstart=` 的解析结果；无法读取时为 null（不杀，不假装已清理） */
  readonly startedAt: Date | null
}

/** 默认探针：`ps -o lstart=` 取启动时间（秒级），`kill(pid, 0)` 判存活 */
export function inspectProcess(pid: number): ProcessInfo {
  let alive = true
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // EPERM = 进程存在但不属于当前用户
    alive = code === 'EPERM'
  }

  let startedAt: Date | null = null
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim()
    if (out !== '') {
      const parsed = new Date(out)
      if (!Number.isNaN(parsed.getTime())) startedAt = parsed
    }
  } catch {
    startedAt = null
  }
  return { alive, startedAt }
}
