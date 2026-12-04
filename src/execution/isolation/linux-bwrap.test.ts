import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildLinuxBwrapArgs,
  prepareLinuxBwrapSandbox,
  startHostLoopbackBridge,
} from './linux-bwrap.js'
import { prepareManagedOsSandbox, sandboxCommand } from './os-sandbox.js'

const execFileAsync = promisify(execFile)

const dirs: string[] = []
const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  while (disposers.length > 0) {
    const fn = disposers.pop()
    if (fn) await fn().catch(() => undefined)
  }
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('buildLinuxBwrapArgs（跨平台确定性单元测试）', () => {
  it('启用完整命名空间隔离并隔离 /tmp 与宿主 HOME，兼容 usr-merge 布局', () => {
    const args = buildLinuxBwrapArgs({
      root: '/tmp/keel-exec-1/root',
      home: '/tmp/keel-exec-1/root/home',
      tmpdir: '/tmp/keel-exec-1/root/tmp',
      workspace: '/tmp/keel-exec-1/workspace',
      hostHome: '/home/alice',
      runtimePaths: ['/opt/hostedtoolcache/node/24.13.3/x64', '/home/alice/.ssh'],
      socketsDir: '/tmp/keel-exec-1/root/sockets',
      pathKind: (target) => {
        if (target === '/bin' || target === '/lib' || target === '/lib64') return 'symlink'
        if (target === '/sbin' || target === '/opt') return 'dir'
        return 'missing'
      },
      readSymlink: (target) => `usr${target}`,
    })

    for (const flag of [
      '--unshare-user',
      '--unshare-pid',
      '--unshare-net',
      '--unshare-ipc',
      '--unshare-uts',
      '--die-with-parent',
      '--new-session',
    ]) {
      expect(args).toContain(flag)
    }

    // --tmpfs /tmp 必须在 --bind /tmp/keel-exec-1/... 之前，防止覆盖任务目录
    expect(args.indexOf('--tmpfs')).toBeGreaterThan(-1)
    expect(args.indexOf('--tmpfs')).toBeLessThan(args.indexOf('/tmp/keel-exec-1/root'))

    // usr-merge 符号链接与传统目录处理
    expect(args.join(' ')).toContain('--symlink usr/bin /bin')
    expect(args.join(' ')).toContain('--symlink usr/lib /lib')
    expect(args.join(' ')).toContain('--ro-bind /sbin /sbin')

    // 绝不暴露宿主 HOME 或 .ssh/.gitconfig 等敏感路径，也不整盘挂载 /etc
    const joined = args.join(' ')
    expect(joined).not.toContain('/home/alice')
    expect(joined).not.toContain('.ssh')
    expect(joined).not.toContain('/etc/shadow')
    expect(joined).toContain('--ro-bind-try /etc/ssl /etc/ssl')
    expect(joined).toContain('--bind /tmp/keel-exec-1/root/sockets /run/keel-sockets')
    expect(joined).toContain('--bind /tmp/keel-exec-1/workspace /tmp/keel-exec-1/workspace')
    expect(args.at(-3)).toBe('--chdir')
    expect(args.at(-2)).toBe('/tmp/keel-exec-1/workspace')
    expect(args.at(-1)).toBe('--')
  })

  it('readOnlyWorkspace 与 restrictFileAccess 时使用只读绑定并收窄 /opt 挂载', () => {
    const args = buildLinuxBwrapArgs({
      root: '/tmp/keel-ro/root',
      home: '/tmp/keel-ro/home',
      tmpdir: '/tmp/keel-ro/tmp',
      workspace: '/tmp/keel-ro/workspace',
      hostHome: '/home/alice',
      readOnlyWorkspace: true,
      restrictFileAccess: true,
      readOnlyGitDirs: ['/home/alice/repo/.git/worktrees/wt-1'],
      runtimePaths: ['/opt/hostedtoolcache/node/24/x64'],
      pathKind: () => 'missing',
    })

    const joined = args.join(' ')
    expect(joined).toContain('--ro-bind /tmp/keel-ro/workspace /tmp/keel-ro/workspace')
    expect(joined).not.toContain('--bind /tmp/keel-ro/workspace /tmp/keel-ro/workspace')
    expect(joined).toContain(
      '--ro-bind /home/alice/repo/.git/worktrees/wt-1 /home/alice/repo/.git/worktrees/wt-1',
    )
    expect(joined).not.toContain('--ro-bind-try /opt /opt')
    expect(joined).toContain(
      '--ro-bind-try /opt/hostedtoolcache/node/24/x64 /opt/hostedtoolcache/node/24/x64',
    )
  })
})

describe('prepareLinuxBwrapSandbox 与 Unix socket 回环桥接', () => {
  it('不支持的平台（如 win32）在 prepareManagedOsSandbox 明确拒绝，不降级执行', async () => {
    const prepared = await prepareManagedOsSandbox({
      root: '/tmp/keel',
      home: '/tmp/keel/home',
      tmpdir: '/tmp/keel/tmp',
      workspace: '/tmp/keel/workspace',
      platform: 'win32',
    })
    expect(prepared.ok).toBe(false)
    if (prepared.ok) return
    expect(prepared.error.detail).toContain('不支持')
  })

  it('缺失 bwrap 二进制时返回 CAPABILITY_UNSUPPORTED 且不泄漏可执行路径', async () => {
    const dir = await mkdtemp('/tmp/keel-bwrap-missing-')
    dirs.push(dir)
    const prepared = await prepareLinuxBwrapSandbox({
      root: dir,
      home: join(dir, 'home'),
      tmpdir: join(dir, 'tmp'),
      workspace: join(dir, 'workspace'),
      executable: join(dir, 'non-existent-bwrap'),
    })
    expect(prepared.ok).toBe(false)
    if (prepared.ok) return
    expect(prepared.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(prepared.error.detail).toContain('bubblewrap')
  })

  it('真实启动宿主 Unix socket <-> loopback TCP 代理并由 sandbox-entry 透传请求', async () => {
    const dir = await mkdtemp('/tmp/keel-bwrap-bridge-')
    dirs.push(dir)

    // 1. 宿主侧本地服务（模拟本机模型网关，监听 ephemeral loopback 端口）
    const upstreamServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
    disposers.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())))
    const upstreamAddr = upstreamServer.address()
    if (upstreamAddr === null || typeof upstreamAddr === 'string') {
      throw new Error('upstream 端口解析失败')
    }

    // 2. 启动宿主 Unix socket 桥接，并在 sandbox-entry 指向的临时空闲端口上验证端到端请求
    const probeServer = createServer()
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve))
    const localAddr = probeServer.address()
    if (localAddr === null || typeof localAddr === 'string') {
      throw new Error('local 端口解析失败')
    }
    const bridgePort = localAddr.port
    await new Promise<void>((resolve) => probeServer.close(() => resolve()))

    // 将 bridge listen 到 upstreamAddr.port；验证 Unix socket 客户端（模拟沙箱内 sandbox-entry）能拿到 upstream 响应
    const socketsDir = join(dir, 'sockets')
    const bridge = await startHostLoopbackBridge(socketsDir, [upstreamAddr.port])
    disposers.push(bridge.dispose)

    // 同时验证 sandbox-entry.cjs 本身逻辑（用脚本直接加载前先把 /run/keel-sockets 映射替换为本地 socketsDir 副本）
    const prepared = await prepareLinuxBwrapSandbox({
      root: dir,
      home: join(dir, 'home'),
      tmpdir: join(dir, 'tmp'),
      workspace: dir,
      networkPorts: [upstreamAddr.port],
      executable: process.execPath, // 借 node 作为存在的“二进制”跳过 X_OK 校验，只测 entryScript 生成
      startBridge: false,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.value.entryScript).toBe(join(dir, 'sandbox-entry.cjs'))
    const cmd = sandboxCommand(prepared.value, '/bin/echo', ['hi'])
    expect(cmd.command).toBe(process.execPath)
    expect(cmd.args).toContain(prepared.value.entryScript)
    expect(cmd.args.slice(-3)).toEqual(['--', '/bin/echo', 'hi'])

    // 验证宿主 Unix socket -> loopback TCP server 真实请求转发与 dispose 清理
    const http = await import('node:http')
    const responseBody = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: join(socketsDir, `port-${upstreamAddr.port}.sock`),
          path: `/v1/probe?p=${bridgePort}`,
        },
        (res) => {
          let raw = ''
          res.on('data', (c) => {
            raw += String(c)
          })
          res.on('end', () => resolve(raw))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(JSON.parse(responseBody)).toEqual({
      ok: true,
      path: `/v1/probe?p=${bridgePort}`,
    })

    // 也直接验证 sandbox-entry 源码在重写 mountDir 后可真实绑定 loopback TCP 并运行子进程
    const { readFile, writeFile } = await import('node:fs/promises')
    const rawEntry = await readFile(join(dir, 'sandbox-entry.cjs'), 'utf8')
    const rewrittenEntry = join(dir, 'local-entry.cjs')
    await writeFile(
      rewrittenEntry,
      rawEntry
        .replace(JSON.stringify('/run/keel-sockets'), JSON.stringify(socketsDir))
        .replace(`const ports = [${upstreamAddr.port}];`, `const ports = [${bridgePort}];`)
        .replace("'/port-' + port + '.sock'", `'/port-${upstreamAddr.port}.sock'`),
    )
    const entryRun = await execFileAsync(
      process.execPath,
      [
        rewrittenEntry,
        '--',
        process.execPath,
        '-e',
        `fetch('http://127.0.0.1:${bridgePort}/v1/models').then(r => r.text()).then(t => { console.log(t); })`,
      ],
      { encoding: 'utf8', timeout: 5000 },
    )
    expect(JSON.parse(entryRun.stdout.trim())).toEqual({ ok: true, path: '/v1/models' })

    await bridge.dispose()
  })
})
