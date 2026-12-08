import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ProcessIdentity {
  readonly alive: boolean
  readonly ppid?: number
  readonly pgid?: number
  readonly startedAtMs?: number
  readonly command?: string
}

export interface WorkspaceHolderProbe {
  readonly supported: boolean
  readonly method: 'proc_fs' | 'lsof' | 'unavailable'
  readonly pids: readonly number[]
}

export interface ReclaimProcessTreeOptions {
  readonly pid: number
  readonly pgid?: number
  readonly workspacePath?: string
  readonly graceMs?: number
  readonly sigkillConfirmMs?: number
  readonly alreadySentSigterm?: boolean
}

export interface ProcessReclamationReport {
  readonly confirmed: boolean
  readonly elapsedMs: number
  readonly remainingPids: readonly number[]
  readonly quarantineRequired: boolean
  readonly method: 'proc_fs' | 'ps_lsof' | 'pgid_only'
  readonly detail: string
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code !== 'ESRCH'
  }
}

function isPgidAlive(pgid: number | undefined): boolean {
  if (pgid === undefined || !Number.isSafeInteger(pgid) || pgid <= 1) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code !== 'ESRCH'
  }
}

function safeSignal(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal)
  } catch {
    // 目标进程或进程组已退出
  }
}

function commandEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
  }
}

function parseLsofPids(stdout: string): number[] {
  const pids = new Set<number>()
  for (const line of stdout.split(/\r?\n/)) {
    const pid = Number.parseInt(line.trim(), 10)
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
      pids.add(pid)
    }
  }
  return [...pids].sort((a, b) => a - b)
}

async function execLsof(canonicalPath: string): Promise<WorkspaceHolderProbe> {
  const candidates = process.env.KEEL_LSOF_BIN
    ? [process.env.KEEL_LSOF_BIN]
    : ['lsof', '/usr/sbin/lsof']
  let lastNotFound = false
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['-w', '-nP', '-t', '+D', canonicalPath], {
        encoding: 'utf8',
        env: commandEnv(),
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      })
      return {
        supported: true,
        method: 'lsof',
        pids: parseLsofPids(stdout),
      }
    } catch (error) {
      const errObj = error as {
        readonly code?: string | number
        readonly killed?: boolean
        readonly stdout?: string
      }
      if (errObj.code === 'ENOENT') {
        lastNotFound = true
        continue
      }
      // lsof 在 `+D` 下只要目录内存在部分未打开条目就可能以退出码 1 返回，同时 stdout 仍包含命中 PID
      if (
        (errObj.code === 1 || errObj.code === '1') &&
        errObj.killed !== true &&
        typeof errObj.stdout === 'string'
      ) {
        return { supported: true, method: 'lsof', pids: parseLsofPids(errObj.stdout) }
      }
      return { supported: false, method: 'unavailable', pids: [] }
    }
  }
  return { supported: !lastNotFound && false, method: 'unavailable', pids: [] }
}

function scanProcFsWorkspaceHolders(canonicalPath: string): WorkspaceHolderProbe | null {
  if (!existsSync('/proc')) return null
  const prefix = canonicalPath.endsWith('/') ? canonicalPath : `${canonicalPath}/`
  const matchesPath = (target: string): boolean =>
    target === canonicalPath || target.startsWith(prefix)

  const pids = new Set<number>()
  let procEntries: string[]
  try {
    procEntries = readdirSync('/proc')
  } catch {
    return null
  }
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number.parseInt(entry, 10)
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue

    try {
      const cwdTarget = readlinkSync(join('/proc', entry, 'cwd'))
      if (matchesPath(cwdTarget)) {
        pids.add(pid)
        continue
      }
    } catch {
      // 忽略已退出或无权限读取的进程
    }

    try {
      const fdDir = join('/proc', entry, 'fd')
      for (const fd of readdirSync(fdDir)) {
        try {
          const linkTarget = readlinkSync(join(fdDir, fd))
          if (matchesPath(linkTarget)) {
            pids.add(pid)
            break
          }
        } catch {
          // 忽略竞态关闭的 FD
        }
      }
    } catch {
      // 忽略无权限读取的 /proc/<pid>/fd
    }
  }
  return {
    supported: true,
    method: 'proc_fs',
    pids: [...pids].sort((a, b) => a - b),
  }
}

/**
 * 探查单个 PID 的存活状态、PPID/PGID、启动时间戳及命令名，用于区分原写入进程与被 OS 复用的新 PID。
 */
export async function probeProcessIdentity(pid: number): Promise<ProcessIdentity> {
  if (!isPidAlive(pid)) {
    return { alive: false }
  }
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-o', 'pid=,ppid=,pgid=,lstart=,comm=', '-p', String(pid)],
      {
        encoding: 'utf8',
        env: commandEnv(),
        timeout: 5000,
      },
    )
    const line = stdout.trim()
    if (line === '') {
      return { alive: isPidAlive(pid) }
    }
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/.exec(
        line,
      )
    if (match === null) {
      return { alive: true }
    }
    const ppid = Number.parseInt(match[2] ?? '', 10)
    const pgid = Number.parseInt(match[3] ?? '', 10)
    const startedMsRaw = Date.parse(match[4] ?? '')
    const command = match[5]?.trim()
    return {
      alive: true,
      ...(Number.isSafeInteger(ppid) ? { ppid } : {}),
      ...(Number.isSafeInteger(pgid) ? { pgid } : {}),
      ...(Number.isFinite(startedMsRaw) ? { startedAtMs: startedMsRaw } : {}),
      ...(command ? { command } : {}),
    }
  } catch {
    return { alive: isPidAlive(pid) }
  }
}

/**
 * 通过 `ps` 枚举 rootPid 的所有传递子孙进程与同进程组成员（即使已脱离父进程组）。
 */
export async function findDescendantPids(
  rootPid: number,
  rootPgid?: number,
): Promise<readonly number[]> {
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      env: commandEnv(),
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const childrenByParent = new Map<number, number[]>()
    const samePgid: number[] = []
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
      if (m === null) continue
      const pid = Number.parseInt(m[1] ?? '', 10)
      const ppid = Number.parseInt(m[2] ?? '', 10)
      const pgid = Number.parseInt(m[3] ?? '', 10)
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
      const list = childrenByParent.get(ppid)
      if (list === undefined) childrenByParent.set(ppid, [pid])
      else list.push(pid)
      if (rootPgid !== undefined && rootPgid > 1 && pgid === rootPgid && pid !== rootPid) {
        samePgid.push(pid)
      }
    }

    const visited = new Set<number>()
    const queue = [rootPid, ...samePgid]
    while (queue.length > 0) {
      const curr = queue.shift() as number
      if (curr !== rootPid && !visited.has(curr)) {
        visited.add(curr)
      }
      const children = childrenByParent.get(curr)
      if (children === undefined) continue
      for (const child of children) {
        if (!visited.has(child) && child !== rootPid) {
          queue.push(child)
        }
      }
    }
    return [...visited].sort((a, b) => a - b)
  } catch {
    return []
  }
}

/**
 * 探测仍在指定工作区目录树内持有 CWD 或打开文件句柄的宿主进程，
 * 用于识别调用 `setsid()` / double-fork 逃逸出进程组的孤儿写入后代。
 */
export async function findWorkspaceHoldingPids(
  workspacePath: string,
): Promise<WorkspaceHolderProbe> {
  const trimmed = workspacePath.trim()
  if (trimmed === '' || !existsSync(trimmed)) {
    return { supported: true, method: process.platform === 'linux' ? 'proc_fs' : 'lsof', pids: [] }
  }
  let canonicalPath: string
  try {
    const stat = lstatSync(trimmed)
    if (!stat.isDirectory()) {
      return { supported: false, method: 'unavailable', pids: [] }
    }
    canonicalPath = realpathSync(trimmed)
  } catch {
    canonicalPath = resolve(trimmed)
  }

  if (process.platform === 'linux') {
    const procRes = scanProcFsWorkspaceHolders(canonicalPath)
    if (procRes !== null) return procRes
  }
  return execLsof(canonicalPath)
}

function sleepShort(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref()
  })
}

async function collectLiveTargets(
  rootPid: number,
  pgid: number | undefined,
  workspacePath: string | undefined,
): Promise<{
  readonly pids: readonly number[]
  readonly holders: WorkspaceHolderProbe
}> {
  const [descendants, holders] = await Promise.all([
    findDescendantPids(rootPid, pgid),
    workspacePath !== undefined
      ? findWorkspaceHoldingPids(workspacePath)
      : Promise.resolve<WorkspaceHolderProbe>({
          supported: true,
          method: process.platform === 'linux' ? 'proc_fs' : 'lsof',
          pids: [],
        }),
  ])
  const live = new Set<number>()
  if (isPidAlive(rootPid)) live.add(rootPid)
  for (const pid of descendants) {
    if (isPidAlive(pid)) live.add(pid)
  }
  for (const pid of holders.pids) {
    if (isPidAlive(pid)) live.add(pid)
  }
  return {
    pids: [...live].sort((a, b) => a - b),
    holders,
  }
}

/**
 * 有界回收进程树与逃逸后代（`-pgid`、`ps` 后代链、工作区 CWD/FD 持有者）：
 * - 先 `SIGTERM` 并轮询等待；
 * - 宽限到期仍存活则重扫后升级 `SIGKILL` 并再次确认；
 * - 若仍无法确认全部退出，诚实标记 `quarantineRequired: true`。
 */
export async function reclaimProcessTree(
  options: ReclaimProcessTreeOptions,
): Promise<ProcessReclamationReport> {
  const startedAt = Date.now()
  const pgid = options.pgid ?? options.pid
  const graceMs = Math.max(0, options.graceMs ?? 1500)
  const sigkillConfirmMs = Math.max(100, options.sigkillConfirmMs ?? 1000)

  let snapshot = await collectLiveTargets(options.pid, pgid, options.workspacePath)
  const toMethod = (holders: WorkspaceHolderProbe): ProcessReclamationReport['method'] => {
    if (!holders.supported) return 'pgid_only'
    return holders.method === 'proc_fs' ? 'proc_fs' : 'ps_lsof'
  }

  if (snapshot.pids.length === 0 && !isPgidAlive(pgid)) {
    const elapsedMs = Math.max(0, Date.now() - startedAt)
    return {
      confirmed: snapshot.holders.supported || options.workspacePath === undefined,
      elapsedMs,
      remainingPids: [],
      quarantineRequired: false,
      method: toMethod(snapshot.holders),
      detail:
        snapshot.holders.supported || options.workspacePath === undefined
          ? `进程树已清理（${elapsedMs}ms）`
          : `进程组已退出，但当前环境不支持工作区持有者探测（${elapsedMs}ms）`,
    }
  }

  if (pgid > 1) safeSignal(-pgid, 'SIGTERM')
  for (const pid of snapshot.pids) {
    safeSignal(pid, 'SIGTERM')
  }

  const graceDeadline = Date.now() + graceMs
  while (Date.now() < graceDeadline) {
    await sleepShort(50)
    snapshot = await collectLiveTargets(options.pid, pgid, options.workspacePath)
    if (snapshot.pids.length === 0 && !isPgidAlive(pgid)) {
      const elapsedMs = Math.max(0, Date.now() - startedAt)
      return {
        confirmed: true,
        elapsedMs,
        remainingPids: [],
        quarantineRequired: false,
        method: toMethod(snapshot.holders),
        detail: `SIGTERM 后在 ${elapsedMs}ms 内确认进程树与后代全部退出`,
      }
    }
  }

  // 宽限期满仍有残留：重扫逃逸后代并发出 SIGKILL，再短窗口确认清场
  snapshot = await collectLiveTargets(options.pid, pgid, options.workspacePath)
  if (pgid > 1) safeSignal(-pgid, 'SIGKILL')
  for (const pid of snapshot.pids) {
    safeSignal(pid, 'SIGKILL')
  }

  const killDeadline = Date.now() + sigkillConfirmMs
  while (Date.now() < killDeadline) {
    await sleepShort(50)
    snapshot = await collectLiveTargets(options.pid, pgid, options.workspacePath)
    if (snapshot.pids.length === 0 && !isPgidAlive(pgid)) {
      const elapsedMs = Math.max(0, Date.now() - startedAt)
      return {
        confirmed: true,
        elapsedMs,
        remainingPids: [],
        quarantineRequired: false,
        method: toMethod(snapshot.holders),
        detail: `SIGKILL 后在 ${elapsedMs}ms 内确认进程树与后代全部清场`,
      }
    }
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt)
  return {
    confirmed: false,
    elapsedMs,
    remainingPids: snapshot.pids,
    quarantineRequired: true,
    method: toMethod(snapshot.holders),
    detail: `SIGKILL 超时后仍检测到存活进程/工作区持有者（pids=${snapshot.pids.join(',') || 'pgid'}，耗时=${elapsedMs}ms），需隔离工作区`,
  }
}
