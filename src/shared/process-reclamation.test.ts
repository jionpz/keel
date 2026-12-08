import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { confirmWriterProcessExited } from '../control/managed/ticket-workspace.js'
import { runProjectChecks } from '../execution/project-verification.js'
import { findWorkspaceHoldingPids, reclaimProcessTree } from './process-reclamation.js'

const tempDirs: string[] = []
const spawnedPids: number[] = []

afterEach(async () => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('process-reclamation · 逃逸后代回收、身份核对与超时 stdio 清理', () => {
  it('识别并回收 setsid/detached 逃逸后代；父进程退出后 confirmWriterProcessExited 不误判为 confirmed_exited', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-reclaim-ws-'))
    const ws = await realpath(rawDir)
    tempDirs.push(ws)
    await mkdir(ws, { recursive: true })
    const pidFile = join(ws, 'grandchild.pid')

    // 启动子进程，由其以 detached: true（新会话/新 PGID）拉起留在 ws 中的孙进程后立即退出
    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(ws)}, detached: true, stdio: "ignore" });`,
      'child.unref();',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'process.exit(0);',
    ].join('')

    const parent = spawn(process.execPath, ['-e', script], {
      cwd: ws,
      detached: true,
      stdio: 'ignore',
    })
    const parentPid = parent.pid
    if (parentPid === undefined) throw new Error('expected parentPid')
    await new Promise<void>((resolve) => {
      parent.once('exit', () => resolve())
    })

    let grandchildPid = 0
    for (let i = 0; i < 40; i += 1) {
      try {
        const raw = await import('node:fs/promises').then((fs) => fs.readFile(pidFile, 'utf8'))
        const parsed = Number.parseInt(raw.trim(), 10)
        if (Number.isSafeInteger(parsed) && parsed > 1) {
          grandchildPid = parsed
          break
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(grandchildPid).toBeGreaterThan(1)
    spawnedPids.push(grandchildPid)

    // 等极短窗口让工作目录与进程表稳定
    const holdersBefore = await findWorkspaceHoldingPids(ws)
    expect(holdersBefore.supported).toBe(true)
    expect(holdersBefore.pids).toContain(grandchildPid)

    // 父进程与父 PGID 已死，但孙进程仍在 ws 中持有 CWD → 绝不能误报 confirmed_exited
    const writerBefore = await confirmWriterProcessExited({
      pid: parentPid,
      pgid: parentPid,
      workspace_path: ws,
      exited_confirmed: false,
    })
    expect(writerBefore).toBe('still_running')

    // reclaimProcessTree 能追杀逃逸出父进程组的孙进程，并返回实测回收时间
    const report = await reclaimProcessTree({
      pid: parentPid,
      pgid: parentPid,
      workspacePath: ws,
      graceMs: 300,
      sigkillConfirmMs: 800,
    })
    expect(report.confirmed).toBe(true)
    expect(report.quarantineRequired).toBe(false)
    expect(report.remainingPids).toEqual([])
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0)

    const writerAfter = await confirmWriterProcessExited({
      pid: parentPid,
      pgid: parentPid,
      workspace_path: ws,
      exited_confirmed: false,
    })
    expect(writerAfter).toBe('confirmed_exited')
  })

  it('PID 被新进程复用时按 started_at 区分，不把不相关的新进程误判为原写入者仍在运行', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-reclaim-pid-reuse-'))
    const ws = await realpath(rawDir)
    tempDirs.push(ws)

    // 当前启动一个在其他目录运行的小进程，用过去很久的 started_at 模拟原写入者已死后 PID 被 OS 复用
    const otherProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: tmpdir(),
      stdio: 'ignore',
    })
    const reusedPid = otherProc.pid
    if (reusedPid === undefined) throw new Error('expected reusedPid')
    spawnedPids.push(reusedPid)

    const status = await confirmWriterProcessExited({
      pid: reusedPid,
      pgid: reusedPid,
      workspace_path: ws,
      started_at: '2026-01-01T00:00:00.000Z',
      exited_confirmed: false,
    })
    expect(status).toBe('confirmed_exited')

    const quarantined = await confirmWriterProcessExited({
      pid: reusedPid,
      quarantine_required: true,
    })
    expect(quarantined).toBe('uncertain_writer')
  })

  it('runProjectChecks 超时中止时即便子进程把 stdout FD 遗传给 detached 后代也能及时退出回收', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-reclaim-verify-'))
    const ws = await realpath(rawDir)
    tempDirs.push(ws)
    const leakPidFile = join(ws, 'leak.pid')
    await writeFile(join(ws, 'keep.txt'), 'ok')

    const script = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", 1, 2] });',
      'child.unref();',
      `fs.writeFileSync(${JSON.stringify(leakPidFile)}, String(child.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('')

    const t0 = Date.now()
    const res = await runProjectChecks({
      workspace: ws,
      timeoutMs: 250,
      checks: [
        {
          id: 'leak-fd',
          kind: 'local',
          argv: [process.execPath, '-e', script],
        },
      ],
    })
    const elapsed = Date.now() - t0
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.kind).toBe('RUN_TIMEOUT')
    }
    expect(elapsed).toBeLessThan(8000)

    const leakPid = Number.parseInt(
      await import('node:fs/promises').then((fs) => fs.readFile(leakPidFile, 'utf8')),
      10,
    )
    spawnedPids.push(leakPid)
    const holders = await findWorkspaceHoldingPids(ws)
    expect(holders.pids).not.toContain(leakPid)
  })
})
