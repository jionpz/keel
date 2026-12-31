/**
 * GitWorkspace —— managed 远端基线裸仓库镜像与 per-repo 互斥锁。
 * 每个已注册仓库维护独立 bare mirror（`<KEEL_HOME>/repos/<repo_id>.git`），为 workflow 钉住基线 SHA（ADR-0014 / ADR-0017）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { err, ok, type Result } from '../contracts/errors.js'
import {
  resolveGitHttpLowSpeedTimeSeconds,
  resolveGitMirrorLockTimeoutMs,
  resolveGitRemoteTimeoutMs,
} from '../shared/managed-limits.js'
import { type FileLockOptions, withFileLock } from './file-lock.js'
import {
  authEnvFor,
  gitAuthSecrets,
  readTokenFromEnv,
  redactSecrets,
  resolveGitHubToken,
  type TokenResolver,
} from './github-auth.js'
import { parseRemoteUrl } from './github-remote.js'
import { resolveKeelHome } from './project-root.js'
import { workspaceError } from './workspace-error.js'

type ExecResult = { readonly stdout: string; readonly stderr: string }
type LockOpts = Pick<
  FileLockOptions,
  'timeoutMs' | 'pollMs' | 'staleMs' | 'localHostname' | 'isPidAlive'
>

/** git 子进程执行器（测试可注入以捕获传参、环境变量与脱敏行为）。 */
export type GitExec = (
  file: string,
  args: readonly string[],
  opts?: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly nonInteractive?: boolean
  },
) => Promise<ExecResult>

export interface GitWorkspaceOptions {
  readonly root?: string
  readonly remoteTimeoutMs?: number
  readonly repoGitRemoteTimeoutMs?: number | null
  readonly exec?: GitExec
  readonly tokenResolver?: TokenResolver
  readonly lockOptions?: LockOpts
}

const execAsync = promisify(execFile)

function buildNonInteractiveEnv(timeoutMs?: number): Record<string, string> {
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : resolveGitRemoteTimeoutMs(undefined)
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_HTTP_LOW_SPEED_LIMIT: '1024',
    GIT_HTTP_LOW_SPEED_TIME: String(resolveGitHttpLowSpeedTimeSeconds(effectiveTimeoutMs)),
  }
}

const defaultExec: GitExec = async (file, args, opts = {}) => {
  const env =
    opts.env === undefined && opts.nonInteractive !== true
      ? undefined
      : {
          ...(opts.env ?? process.env),
          ...(opts.nonInteractive === true ? buildNonInteractiveEnv(opts.timeoutMs) : {}),
        }
  const { stdout, stderr } = await execAsync(file, [...args], {
    encoding: 'utf8',
    ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
    ...(env === undefined ? {} : { env }),
  })
  return { stdout, stderr }
}

/** managed workflow 基线固定引用名（位于 `refs/heads/` 下）。 */
export function managedBaselineBranch(workflowId: string): string {
  return `keel-baseline/${workflowId}`
}

export class GitWorkspace {
  private readonly root: string
  private readonly remoteTimeoutMs: number
  private readonly exec: GitExec
  private readonly tokenResolver: TokenResolver
  private readonly lockOptions: LockOpts
  private readonly tokenCache = new Map<string, string>()

  constructor(opts: GitWorkspaceOptions = {}) {
    this.root = opts.root ?? resolveKeelHome()
    this.remoteTimeoutMs =
      typeof opts.remoteTimeoutMs === 'number' &&
      Number.isSafeInteger(opts.remoteTimeoutMs) &&
      opts.remoteTimeoutMs > 0
        ? opts.remoteTimeoutMs
        : resolveGitRemoteTimeoutMs(opts.repoGitRemoteTimeoutMs)
    this.exec = opts.exec ?? defaultExec
    this.tokenResolver = opts.tokenResolver ?? resolveGitHubToken
    this.lockOptions = opts.lockOptions ?? {}
  }

  /** 返回复用的 bare mirror 路径（不触发网络操作）。 */
  managedMirrorPath(repoId: string): string {
    return join(this.root, 'repos', `${repoId}.git`)
  }

  /** 同步远端默认分支并在 bare mirror 中为指定 workflow 钉住基线引用。 */
  async prepareManagedBaseline(
    repoId: string,
    remoteUrl: string,
    baseBranch: string,
    workflowId: string,
  ): Promise<
    Result<{ readonly gitDir: string; readonly baseSha: string; readonly pinBranch: string }>
  > {
    return this.withRepoLock(repoId, 'managed-baseline', async () => {
      const ensured = await this.ensureGitDir(repoId, remoteUrl)
      if (!ensured.ok) return ensured
      const synced = await this.syncBase(ensured.value, remoteUrl, baseBranch)
      if (!synced.ok) return synced
      const fetchErr = (reason: string): Result<never> =>
        err(workspaceError('fetch_failed', { git_dir: ensured.value, base: baseBranch, reason }))
      if (!/^[a-f0-9]{40}$/.test(synced.value)) return fetchErr(`非法基线 SHA：${synced.value}`)
      const pinBranch = managedBaselineBranch(workflowId)
      try {
        await this.execGit([
          '-C',
          ensured.value,
          'update-ref',
          `refs/heads/${pinBranch}`,
          synced.value,
        ])
      } catch (e) {
        return fetchErr(this.redact(e))
      }
      return ok({ gitDir: ensured.value, baseSha: synced.value, pinBranch })
    })
  }

  /** 在 per-repo 文件锁内执行从 bare mirror 克隆等操作，避免与 fetch / update-ref 并发竞态。 */
  async withManagedMirrorLock<T>(
    repoId: string,
    op: string,
    fn: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    return this.withRepoLock(repoId, op, fn)
  }

  /** 检查 bare mirror 中是否存在指定 workflow 的基线引用。 */
  async hasManagedBaseline(repoId: string, workflowId: string): Promise<boolean> {
    const pinBranch = managedBaselineBranch(workflowId)
    const bare = this.managedMirrorPath(repoId)
    if (!existsSync(bare)) return false
    try {
      await this.execGit(['-C', bare, 'show-ref', '--verify', '--quiet', `refs/heads/${pinBranch}`])
      return true
    } catch {
      return false
    }
  }

  /** 在 per-repo 锁内删除 bare mirror 中存在的指定 workflow 基线引用，区分已删 / 不存在 / 失败。 */
  async releaseManagedBaselineIfPresent(
    repoId: string,
    workflowId: string,
  ): Promise<'released' | 'absent' | 'failed'> {
    const pinBranch = managedBaselineBranch(workflowId)
    const released = await this.withRepoLock(repoId, 'managed-baseline-release', async () => {
      const bare = this.managedMirrorPath(repoId)
      if (!existsSync(bare)) return ok<'released' | 'absent' | 'failed'>('absent')
      try {
        await this.execGit([
          '-C',
          bare,
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${pinBranch}`,
        ])
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined
        // git show-ref --verify 返回退出码 1 表示引用不存在；其余错误（权限/损坏/非裸仓）按失败保留重试。
        return ok<'released' | 'absent' | 'failed'>(code === 1 ? 'absent' : 'failed')
      }
      try {
        await this.execGit(['-C', bare, 'update-ref', '-d', `refs/heads/${pinBranch}`])
        return ok<'released' | 'absent' | 'failed'>('released')
      } catch {
        return ok<'released' | 'absent' | 'failed'>('failed')
      }
    }).catch(() => ok<'released' | 'absent' | 'failed'>('failed'))
    return released.ok ? released.value : 'failed'
  }

  /** 尽力删除 bare mirror 中指定 workflow 的基线引用（例如绑定事务失败时回滚）。 */
  async releaseManagedBaseline(repoId: string, workflowId: string): Promise<void> {
    await this.releaseManagedBaselineIfPresent(repoId, workflowId)
  }

  private async ensureGitDir(repoId: string, remoteUrl: string): Promise<Result<string>> {
    const bare = this.managedMirrorPath(repoId)
    const stat = await lstat(bare).catch(() => null)
    if (stat !== null) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return err(
          workspaceError('git_dir_invalid', {
            path: bare,
            detail: '目标裸仓库缓存路径不是普通目录（拒绝符号链接或普通文件）',
          }),
        )
      }
      const isBare = await this.execGit(['-C', bare, 'rev-parse', '--is-bare-repository'])
        .then((r) => r.stdout.trim() === 'true')
        .catch(() => false)
      if (isBare) return ok(bare)
      if (existsSync(join(bare, '.git'))) {
        return err(
          workspaceError('git_dir_invalid', {
            path: bare,
            detail: '目标裸仓库缓存路径包含非裸工作树 .git，拒绝覆盖',
          }),
        )
      }
      // #721-5：受管裸仓缓存路径残留上次 clone 中断的半成品目录时，在 per-repo 锁内自动清理重建自愈
      await rm(bare, { recursive: true, force: true })
    }
    await mkdir(join(this.root, 'repos'), { recursive: true })
    const tmp = join(this.root, 'repos', `.tmp-${repoId}-${process.pid}-${Date.now()}`)
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    try {
      await this.execGit(['clone', '--bare', remoteUrl, tmp], { auth: remoteUrl })
      await rename(tmp, bare)
      return ok(bare)
    } catch (e) {
      return err(workspaceError('git_dir_invalid', { path: bare, detail: this.redact(e) }))
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async syncBase(
    gitDir: string,
    remoteUrl: string,
    baseBranch: string,
  ): Promise<Result<string>> {
    try {
      await this.execGit(
        [
          '-C',
          gitDir,
          'fetch',
          '--prune',
          'origin',
          `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
        ],
        { auth: remoteUrl },
      )
    } catch (e) {
      const reason = this.redact(e)
      if (/couldn't find remote ref|unknown revision|not our ref/i.test(reason)) {
        return err(workspaceError('base_missing', { remote: 'origin', base: baseBranch }))
      }
      return err(workspaceError('fetch_failed', { git_dir: gitDir, base: baseBranch, reason }))
    }
    try {
      const { stdout } = await this.execGit([
        '-C',
        gitDir,
        'rev-parse',
        `refs/remotes/origin/${baseBranch}`,
      ])
      return ok(stdout.trim())
    } catch {
      return err(workspaceError('base_missing', { remote: 'origin', base: baseBranch }))
    }
  }

  private async execGit(
    args: readonly string[],
    opts: { readonly auth?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ): Promise<ExecResult> {
    if (opts.auth === undefined)
      return opts.env === undefined
        ? this.exec('git', args)
        : this.exec('git', args, { env: opts.env })
    const auth = authEnvFor(opts.auth, await this.tokenForRemoteHost(opts.auth))
    const env = Object.keys(auth).length > 0 ? { ...(opts.env ?? process.env), ...auth } : opts.env
    return this.exec('git', args, {
      ...(env === undefined ? {} : { env }),
      timeoutMs: this.remoteTimeoutMs,
      nonInteractive: true,
    })
  }

  private async tokenForRemoteHost(remoteUrl: string): Promise<string | undefined> {
    const trimmed = remoteUrl.trim()
    if (!/^https?:\/\//i.test(trimmed)) return undefined
    const parsed = parseRemoteUrl(trimmed)
    if (!parsed.ok) return undefined
    const host = parsed.value.host
    const cached = this.tokenCache.get(host)
    if (cached !== undefined) return cached
    const resolved = await this.tokenResolver(host).catch(() => undefined)
    const token = resolved?.trim()
    if (token === undefined || token === '') return undefined
    this.tokenCache.set(host, token)
    return token
  }

  private redact(e: unknown): string {
    const tokens = [readTokenFromEnv(), ...this.tokenCache.values()]
    return redactSecrets(msg(e), [...new Set(tokens.flatMap((token) => gitAuthSecrets(token)))])
  }

  private async withRepoLock<T>(
    repoId: string,
    op: string,
    fn: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const locks = join(this.root, 'locks')
    try {
      await mkdir(locks, { recursive: true })
    } catch (e) {
      return err(workspaceError('lock_failed', { lock: locks, op, detail: this.redact(e) }))
    }
    const lockDir = join(locks, `repo-${repoId}.lock`)
    const defaultLockTimeoutMs = resolveGitMirrorLockTimeoutMs(this.remoteTimeoutMs)
    const defaultStaleMs = Math.max(10 * 60_000, this.remoteTimeoutMs + 60_000)
    return withFileLock(lockDir, op, fn, {
      timeoutMs: defaultLockTimeoutMs,
      staleMs: defaultStaleMs,
      ...this.lockOptions,
      hintResolver: (status) => {
        if (status.liveness === 'alive')
          return `持有者进程仍在运行，将在基线操作完成后自动释放并重试（锁目录：${lockDir}）`
        if (status.liveness === 'dead')
          return `本机持有者进程已退出（pid=${status.owner?.pid ?? 'unknown'}，疑似遗留锁）；确认后可删除锁目录 ${lockDir}`
        return `请先只读检查 ${join(lockDir, 'owner.json')}；确认原持有者已退出后再删除锁目录 ${lockDir}`
      },
    })
  }
}

function msg(e: unknown): string {
  if (e instanceof Error) {
    const withStderr = e as Error & { stderr?: string }
    return withStderr.stderr?.trim() || e.message
  }
  return String(e)
}
