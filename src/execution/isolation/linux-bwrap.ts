import { constants, lstatSync, readlinkSync } from 'node:fs'
import { access, chmod, mkdir, rm, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'

export const DEFAULT_BWRAP = '/usr/bin/bwrap'
export const SANDBOX_SOCKETS_DIR = '/run/keel-sockets'

const USR_MERGE_PATHS = ['/bin', '/sbin', '/lib', '/lib64', '/lib32'] as const

const SAFE_ETC_READONLY_ENTRIES = [
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/pki',
  '/etc/alternatives',
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/hosts',
  '/etc/localtime',
  '/etc/timezone',
] as const

const FORBIDDEN_SECRET_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gh',
  '.omp',
  '.pi',
  '.claude',
  '.netrc',
  '.gitconfig',
] as const

export type LinuxPathKind = 'dir' | 'symlink' | 'missing'

export interface LinuxBwrapArgsOptions {
  readonly root: string
  readonly home: string
  readonly tmpdir: string
  readonly workspace: string
  readonly hostHome?: string
  readonly readOnlyWorkspace?: boolean
  readonly restrictFileAccess?: boolean
  readonly readOnlyGitDirs?: readonly string[]
  readonly runtimePaths?: readonly string[]
  readonly socketsDir?: string
  readonly pathKind?: (target: string) => LinuxPathKind
  readonly readSymlink?: (target: string) => string
}

export interface PrepareLinuxBwrapOptions {
  readonly readOnlyWorkspace?: boolean
  readonly restrictFileAccess?: boolean
  readonly readOnlyGitDirs?: readonly string[]
  readonly runtimePaths?: readonly string[]
  readonly workspace: string
  readonly root: string
  readonly home: string
  readonly tmpdir: string
  readonly hostHome?: string
  readonly networkPorts?: readonly number[]
  readonly executable?: string
  readonly startBridge?: boolean
}

export interface PreparedLinuxBwrap {
  readonly backend: 'linux-bwrap'
  readonly executable: string
  readonly profilePath: string
  readonly prefixArgs: readonly string[]
  readonly entryScript?: string
  readonly dispose?: () => Promise<void>
}

function defaultPathKind(target: string): LinuxPathKind {
  try {
    const st = lstatSync(target)
    if (st.isSymbolicLink()) return 'symlink'
    if (st.isDirectory()) return 'dir'
    return 'missing'
  } catch {
    return 'missing'
  }
}

function isSameOrInside(target: string, ancestor: string): boolean {
  const normalizedTarget = resolve(target)
  const normalizedAncestor = resolve(ancestor)
  return (
    normalizedTarget === normalizedAncestor || normalizedTarget.startsWith(`${normalizedAncestor}/`)
  )
}

function defaultRuntimePaths(execPath: string, hostHome: string): string[] {
  const out = new Set<string>()
  const binDir = dirname(execPath)
  const prefix = dirname(binDir)
  // 若 node 装在 /opt/hostedtoolcache 或 nvm 版本目录，按版本根目录只读挂载；绝不挂载整个 hostHome。
  if (prefix !== '/' && prefix !== '/usr' && prefix !== '/usr/local') {
    const blocked = FORBIDDEN_SECRET_DIRS.some((name) =>
      isSameOrInside(prefix, join(hostHome, name)),
    )
    if (!blocked && prefix !== hostHome) out.add(prefix)
  } else if (binDir === '/usr/local/bin') {
    out.add('/usr/local')
  }
  return [...out]
}

/** 仅用于无副作用构造 bwrap 启动参数，方便跨平台（含 macOS）确定性单元测试。 */
export function buildLinuxBwrapArgs(options: LinuxBwrapArgsOptions): string[] {
  const pathKind = options.pathKind ?? defaultPathKind
  const readSymlink = options.readSymlink ?? ((target: string) => readlinkSync(target))
  const hostHome = resolve(options.hostHome ?? homedir())

  const args: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-net',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/run',
    '--ro-bind',
    '/usr',
    '/usr',
  ]

  // 兼容 Ubuntu/Debian 的 usr-merge 符号链接与传统目录布局
  for (const sysPath of USR_MERGE_PATHS) {
    const kind = pathKind(sysPath)
    if (kind === 'symlink') {
      args.push('--symlink', readSymlink(sysPath), sysPath)
    } else if (kind === 'dir') {
      args.push('--ro-bind', sysPath, sysPath)
    }
  }

  args.push('--dir', '/etc')
  for (const entry of SAFE_ETC_READONLY_ENTRIES) {
    args.push('--ro-bind-try', entry, entry)
  }

  const runtimePaths = options.runtimePaths ?? defaultRuntimePaths(process.execPath, hostHome)
  if (!options.restrictFileAccess) {
    if (pathKind('/opt') !== 'missing') {
      args.push('--ro-bind-try', '/opt', '/opt')
    }
  }
  for (const rawRuntimePath of runtimePaths) {
    const runtimePath = resolve(rawRuntimePath)
    if (!isAbsolute(runtimePath)) continue
    if (runtimePath === '/' || runtimePath === hostHome) continue
    if (FORBIDDEN_SECRET_DIRS.some((name) => isSameOrInside(runtimePath, join(hostHome, name)))) {
      continue
    }
    if (
      !runtimePath.startsWith('/usr/') &&
      runtimePath !== '/usr' &&
      (options.restrictFileAccess || !runtimePath.startsWith('/opt/'))
    ) {
      args.push('--ro-bind-try', runtimePath, runtimePath)
    }
  }

  const root = resolve(options.root)
  const home = resolve(options.home)
  const tmpdir = resolve(options.tmpdir)
  const workspace = resolve(options.workspace)

  args.push('--bind', root, root)
  if (!isSameOrInside(home, root)) {
    args.push('--bind', home, home)
  }
  if (!isSameOrInside(tmpdir, root) && !isSameOrInside(tmpdir, home)) {
    args.push('--bind', tmpdir, tmpdir)
  }

  if (options.readOnlyWorkspace) {
    args.push('--ro-bind', workspace, workspace)
  } else {
    args.push('--bind', workspace, workspace)
  }

  for (const gitDir of options.readOnlyGitDirs ?? []) {
    const resolvedGit = resolve(gitDir)
    if (!isSameOrInside(resolvedGit, workspace)) {
      args.push('--ro-bind', resolvedGit, resolvedGit)
    }
  }

  if (options.socketsDir !== undefined) {
    const socketsDir = resolve(options.socketsDir)
    args.push('--bind', socketsDir, SANDBOX_SOCKETS_DIR)
  }

  args.push('--chdir', workspace, '--')
  return args
}

export async function resolveBwrapExecutable(
  explicit?: string,
  pathEnv: string | undefined = process.env.PATH,
): Promise<string | undefined> {
  if (explicit !== undefined) {
    try {
      await access(explicit, constants.X_OK)
      return explicit
    } catch {
      return undefined
    }
  }

  const candidates = [DEFAULT_BWRAP]
  for (const entry of (pathEnv ?? '').split(':')) {
    const dir = entry.trim()
    if (dir !== '') candidates.push(join(dir, 'bwrap'))
  }

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return undefined
}

function buildSandboxEntryScript(ports: readonly number[], mountDir: string): string {
  return `'use strict';
const net = require('node:net');
const { spawn } = require('node:child_process');

const sepIdx = process.argv.indexOf('--');
if (sepIdx < 0 || sepIdx + 1 >= process.argv.length) {
  console.error('sandbox-entry: 缺少目标命令');
  process.exit(125);
}
const cmd = process.argv[sepIdx + 1];
const cmdArgs = process.argv.slice(sepIdx + 2);
const ports = ${JSON.stringify(ports)};
const mountDir = ${JSON.stringify(mountDir)};
const servers = [];
const activeSockets = new Set();

function pipePair(client, upstream) {
  activeSockets.add(client);
  activeSockets.add(upstream);
  const cleanupOnError = () => {
    activeSockets.delete(client);
    activeSockets.delete(upstream);
    if (!client.destroyed) client.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };
  client.on('error', cleanupOnError);
  upstream.on('error', cleanupOnError);
  client.on('close', (hadError) => {
    activeSockets.delete(client);
    if (hadError && !upstream.destroyed) upstream.destroy();
  });
  upstream.on('close', (hadError) => {
    activeSockets.delete(upstream);
    if (hadError && !client.destroyed) client.destroy();
  });
  client.pipe(upstream);
  upstream.pipe(client);
}

function closeBridge() {
  for (const s of activeSockets) s.destroy();
  activeSockets.clear();
  for (const srv of servers) srv.close();
}

(async () => {
  for (const port of ports) {
    const sockPath = mountDir + '/port-' + port + '.sock';
    const srv = net.createServer((client) => {
      const upstream = net.createConnection({ path: sockPath });
      pipePair(client, upstream);
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.unref();
        resolve();
      });
    });
    servers.push(srv);
  }

  const child = spawn(cmd, cmdArgs, { stdio: 'inherit' });
  const forward = (sig) => {
    if (!child.killed) {
      try { child.kill(sig); } catch {}
    }
  };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGHUP', () => forward('SIGHUP'));

  child.once('error', (err) => {
    console.error('sandbox-entry: ' + err.message);
    closeBridge();
    process.exit(127);
  });
  child.once('exit', (code, signal) => {
    closeBridge();
    if (signal !== null) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
})().catch((err) => {
  console.error('sandbox-entry: ' + (err && err.message ? err.message : String(err)));
  closeBridge();
  process.exit(125);
});
`
}

export async function startHostLoopbackBridge(
  socketsDir: string,
  ports: readonly number[],
): Promise<{ readonly dispose: () => Promise<void> }> {
  await mkdir(socketsDir, { recursive: true, mode: 0o700 })
  const servers: Server[] = []
  const sockFiles: string[] = []
  const activeSockets = new Set<Socket>()

  const dispose = async (): Promise<void> => {
    for (const sock of activeSockets) sock.destroy()
    activeSockets.clear()
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve())
          }),
      ),
    )
    await Promise.all(sockFiles.map((file) => unlink(file).catch(() => undefined)))
  }

  try {
    for (const port of ports) {
      const sockPath = join(socketsDir, `port-${port}.sock`)
      await rm(sockPath, { force: true }).catch(() => undefined)
      const server = createServer((client) => {
        const upstream = createConnection({ host: '127.0.0.1', port })
        activeSockets.add(client)
        activeSockets.add(upstream)
        const cleanupOnError = () => {
          activeSockets.delete(client)
          activeSockets.delete(upstream)
          if (!client.destroyed) client.destroy()
          if (!upstream.destroyed) upstream.destroy()
        }
        client.on('error', cleanupOnError)
        upstream.on('error', cleanupOnError)
        client.on('close', (hadError) => {
          activeSockets.delete(client)
          if (hadError && !upstream.destroyed) upstream.destroy()
        })
        upstream.on('close', (hadError) => {
          activeSockets.delete(upstream)
          if (hadError && !client.destroyed) client.destroy()
        })
        client.pipe(upstream)
        upstream.pipe(client)
      })
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(sockPath, () => resolveListen())
      })
      await chmod(sockPath, 0o600)
      servers.push(server)
      sockFiles.push(sockPath)
    }
    return { dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export async function prepareLinuxBwrapSandbox(
  options: PrepareLinuxBwrapOptions,
): Promise<Result<PreparedLinuxBwrap>> {
  const executable = await resolveBwrapExecutable(options.executable)
  if (executable === undefined) {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `找不到可执行的 bubblewrap（${options.executable ?? DEFAULT_BWRAP}）；Linux managed 写执行拒绝在无沙箱状态下运行（请安装：apt install bubblewrap）`,
      ),
    )
  }

  const ports = [...new Set(options.networkPorts ?? [])].filter(
    (p) => Number.isInteger(p) && p > 0 && p <= 65535,
  )

  let socketsDir: string | undefined
  let entryScript: string | undefined
  let disposeBridge: (() => Promise<void>) | undefined

  try {
    if (ports.length > 0) {
      socketsDir = join(options.root, 'sockets')
      entryScript = join(options.root, 'sandbox-entry.cjs')
      await writeFile(entryScript, buildSandboxEntryScript(ports, SANDBOX_SOCKETS_DIR), {
        mode: 0o400,
      })
      if (options.startBridge !== false) {
        const bridge = await startHostLoopbackBridge(socketsDir, ports)
        disposeBridge = bridge.dispose
      }
    }

    const prefixArgs = buildLinuxBwrapArgs({
      root: options.root,
      home: options.home,
      tmpdir: options.tmpdir,
      workspace: options.workspace,
      ...(options.hostHome === undefined ? {} : { hostHome: options.hostHome }),
      ...(options.readOnlyWorkspace === undefined
        ? {}
        : { readOnlyWorkspace: options.readOnlyWorkspace }),
      ...(options.restrictFileAccess === undefined
        ? {}
        : { restrictFileAccess: options.restrictFileAccess }),
      ...(options.readOnlyGitDirs === undefined
        ? {}
        : { readOnlyGitDirs: options.readOnlyGitDirs }),
      ...(options.runtimePaths === undefined ? {} : { runtimePaths: options.runtimePaths }),
      ...(socketsDir === undefined ? {} : { socketsDir }),
    })

    const profilePath = join(options.root, 'bwrap.args.json')
    await writeFile(profilePath, JSON.stringify({ executable, args: prefixArgs }, null, 2), {
      mode: 0o400,
    })

    return ok({
      backend: 'linux-bwrap',
      executable,
      profilePath,
      prefixArgs,
      ...(entryScript === undefined ? {} : { entryScript }),
      ...(disposeBridge === undefined ? {} : { dispose: disposeBridge }),
    })
  } catch (error) {
    if (disposeBridge !== undefined) {
      await disposeBridge().catch(() => undefined)
    }
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `Linux bubblewrap 沙箱初始化失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}
