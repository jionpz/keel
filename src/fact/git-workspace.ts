/**
 * GitWorkspace —— 每个 Task 一个独立 git worktree。
 *
 * 定义处：docs/08-cross-cutting.md §4.1（并发）与 §1.6（隔离）
 *
 * worktree 隔离**同时解决两件事**：
 *   - 并发：多个 Task 改同一仓库时互不可见（N1）
 *   - 安全：Agent 污染工作区后，销毁 worktree 即完全清理（S1）
 *
 * 两种项目绑定（docs/archive/tasks/2026-10/10-27-local-project-binding/design.md §4）：
 *
 * ```
 * managed   <root>/repos/<repo_id>.git        Keel 维护的裸仓库
 * attached  用户已有的本地 git 工作树          只用其对象库，不改其工作树
 *
 * 两种模式的 worktree 都在 <root>/worktrees/<task_id>/。
 * ```
 *
 * **基线锚点是 commit，不是 ref 名**：prepare 解析出 `baseSha` 后，
 * worktree 直接用这个 40 位 SHA 创建。中间即使有另一个进程 fetch 移动了
 * `origin/<base>`，新 worktree 的起点仍是证据里记录的那个 commit。
 *
 * **为什么放在 src/fact/**：git 仓库是崩溃后仍存在的状态，
 * 符合 Fact Plane 的定义性属性（docs/02-glossary.md §1）。
 * 放这里的副作用是 Execution Plane 无法 import 它 —— 这正是想要的：
 * **工作区的生命周期归 Control 管，Execution 只在给定的 path 里干活。**
 */

import { execFile } from 'node:child_process'
import { constants, existsSync, type Stats } from 'node:fs'
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import {
  commitMessageRejection,
  type RepoCommitPolicy,
  validateStoredCommitMessage,
} from '../shared/commit-policy.js'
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
import { resolveKeelHome, validateAttachedDir } from './project-root.js'
import { workspaceError } from './workspace-error.js'

type ExecResult = { readonly stdout: string; readonly stderr: string }

type CommitIdentity = {
  readonly authorName: string
  readonly authorEmail: string
  readonly committerName: string
  readonly committerEmail: string
}

const DEFAULT_COMMIT_IDENTITY: CommitIdentity = {
  authorName: 'Keel',
  authorEmail: 'keel@localhost',
  committerName: 'Keel',
  committerEmail: 'keel@localhost',
}

function commitIdentityFor(commitAuthor: string | undefined): CommitIdentity {
  if (commitAuthor === undefined) return DEFAULT_COMMIT_IDENTITY
  const authorName = commitAuthor.replace(/ <[^<>]+>$/, '')
  const authorEmail = commitAuthor.match(/<([^<>]+)>$/)?.[1] ?? DEFAULT_COMMIT_IDENTITY.authorEmail
  return {
    authorName,
    authorEmail,
    committerName: authorName,
    committerEmail: authorEmail,
  }
}

/**
 * git 子进程执行器。
 *
 * 抽成注入点不是为了「换个假 git 跑测试」，而是为了在真实 git 之上
 * 捕获实际传给它的 argv 与 env —— 认证注入的安全性断言(header 在、token 不在 argv)
 * 只能这样验证，起一个 https git server 既慢又证明不了 argv 干净。
 */
export type GitExec = (
  file: string,
  args: readonly string[],
  opts?: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly nonInteractive?: boolean
  },
) => Promise<ExecResult>

const DEFAULT_REMOTE_GIT_TIMEOUT_MS = 120_000

const execAsync = promisify(execFile)

const defaultExec: GitExec = async (file, args, opts = {}) => {
  const env =
    opts.env === undefined && opts.nonInteractive !== true
      ? undefined
      : {
          ...(opts.env ?? process.env),
          ...(opts.nonInteractive === true
            ? {
                GIT_TERMINAL_PROMPT: '0',
                GIT_HTTP_LOW_SPEED_LIMIT: '1024',
                GIT_HTTP_LOW_SPEED_TIME: '30',
              }
            : {}),
        }
  const { stdout, stderr } = await execAsync(file, [...args], {
    encoding: 'utf8',
    ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
    ...(env === undefined ? {} : { env }),
  })
  return { stdout, stderr }
}

export interface GitWorkspaceOptions {
  /** 根目录。默认从 KEEL_HOME 解析为绝对路径 */
  readonly root?: string
  /** 远端 git 命令（clone / fetch / push）超时毫秒数，默认 120000 */
  readonly remoteTimeoutMs?: number
  /** 测试注入的 git 执行器；缺省用 `promisify(execFile)` */
  readonly exec?: GitExec
  /**
   * token 解析器注入点。缺省 `resolveGitHubToken`（env → `gh auth token`）。
   * 只对 http(s) remote 起作用；ssh / file 不解析、不注入。
   */
  readonly tokenResolver?: TokenResolver
  /** 测试注入的文件锁参数（超时/轮询/存活判定） */
  readonly lockOptions?: Pick<
    FileLockOptions,
    'timeoutMs' | 'pollMs' | 'staleMs' | 'localHostname' | 'isPidAlive'
  >
}

export interface WorktreeInfo {
  readonly path: string
  readonly branch: string
  /** 执行 git 命令的目录：managed 是裸仓库，attached 是用户工作树 */
  readonly gitDir: string
}

export interface WorktreeResult extends WorktreeInfo {
  /** 本次调用是否真的创建了 worktree；false 表示幂等复用 */
  readonly created: boolean
  /**
   * 本次调用是否真的创建了分支。
   *
   * 与 `created` 分开：worktree 被清理后重放时，worktree 是新建的，
   * 但分支早已存在、起点是**当初**那次 prepare 的 commit。
   * 基线证据只能在前者为 true 时取本次 `baseSha`。
   */
  readonly branchCreated: boolean
}

export type ProjectBinding =
  | { readonly mode: 'managed'; readonly repoId: string }
  | { readonly mode: 'attached'; readonly repoId: string; readonly localPath: string }

export interface PreparedProject {
  readonly repoId: string
  readonly gitDir: string
  readonly baseBranch: string
  /** 固定的远端跟踪 ref，例如 refs/remotes/origin/main */
  readonly baseRef: string
  /** 本次基线的唯一锚点 */
  readonly baseSha: string
  readonly fetchedAt: string
}

/** 分支名由 task_id 决定 —— 幂等的前提（docs/04-state-machine.md §5.2） */
export function branchFor(taskId: string): string {
  return `ai/task-${taskId.slice(0, 8)}`
}

/**
 * managed workflow 基线固定引用名（位于 `refs/heads/` 下）。
 *
 * 放在 `refs/heads/` 下是 `git clone --single-branch --branch` 的前提，
 * 同时防止远端分支强推后 bare mirror 的 `git gc` 回收工作流基线；
 * 前缀选用 `keel-baseline/` 避免远端存在名为 `keel` 的分支时触发 ref 冲突。
 */
export function managedBaselineBranch(workflowId: string): string {
  return `keel-baseline/${workflowId}`
}

export class GitWorkspace {
  private readonly root: string
  private readonly remoteTimeoutMs: number
  private readonly exec: GitExec
  private readonly tokenResolver: TokenResolver
  private readonly lockOptions: Pick<
    FileLockOptions,
    'timeoutMs' | 'pollMs' | 'staleMs' | 'localHostname' | 'isPidAlive'
  >
  /**
   * 按 host 缓存的 token —— 供 `authEnvFor` 注入，同时进入 `secrets()`
   * 的脱敏集合。gh 来源的 token 不在环境里，不缓存就脱敏不到。
   */
  private readonly tokenCache = new Map<string, string>()

  constructor(opts: GitWorkspaceOptions = {}) {
    this.root = opts.root ?? resolveKeelHome()
    this.remoteTimeoutMs = opts.remoteTimeoutMs ?? DEFAULT_REMOTE_GIT_TIMEOUT_MS
    this.exec = opts.exec ?? defaultExec
    this.tokenResolver = opts.tokenResolver ?? resolveGitHubToken
    this.lockOptions = opts.lockOptions ?? {}
  }

  private bareRepoPath(repoId: string): string {
    return join(this.root, 'repos', `${repoId}.git`)
  }

  /** 返回复用的 bare mirror 路径（不触发网络操作）。 */
  managedMirrorPath(repoId: string): string {
    return this.bareRepoPath(repoId)
  }

  /**
   * 同步远端默认分支并在 bare mirror 中为指定 workflow 钉住基线引用。
   *
   * 持与 legacy 相同的 per-repo 锁，避免同一 repo 的并发 clone / fetch 竞态，
   * 且全程不触碰任何本地绑定工作树。
   */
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

      if (!/^[a-f0-9]{40}$/.test(synced.value)) {
        return err(
          workspaceError('fetch_failed', {
            git_dir: ensured.value,
            base: baseBranch,
            reason: `非法基线 SHA：${synced.value}`,
          }),
        )
      }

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
        return err(
          workspaceError('fetch_failed', {
            git_dir: ensured.value,
            base: baseBranch,
            reason: this.redact(e),
          }),
        )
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

  /** 尽力删除 bare mirror 中指定 workflow 的基线引用（例如绑定事务失败时回滚）。 */
  async releaseManagedBaseline(repoId: string, workflowId: string): Promise<void> {
    const pinBranch = managedBaselineBranch(workflowId)
    await this.withRepoLock(repoId, 'managed-baseline-release', async () => {
      const bare = this.bareRepoPath(repoId)
      if (!existsSync(bare)) return ok(undefined)
      try {
        await this.execGit(['-C', bare, 'update-ref', '-d', `refs/heads/${pinBranch}`])
      } catch {
        // 清理失败或引用已不存在时不向上抛错
      }
      return ok(undefined)
    }).catch(() => undefined)
  }

  private worktreePath(taskId: string): string {
    return join(this.root, 'worktrees', taskId)
  }

  /**
   * 准备项目：确定 git 目录、同步基线、返回锚点。
   *
   * 全程持 per-repo 锁：clone / fetch 是共享 git 状态，并发执行会互相破坏。
   */
  async prepareProject(
    binding: ProjectBinding,
    remoteUrl: string,
    baseBranch: string,
  ): Promise<Result<PreparedProject>> {
    return this.withRepoLock(binding.repoId, 'prepare', async () => {
      let gitDir: string

      if (binding.mode === 'attached') {
        const validated = await validateAttachedDir(binding.localPath, remoteUrl)
        if (!validated.ok) return err(validated.error)
        gitDir = validated.value.path
      } else {
        const ensured = await this.ensureGitDir(binding.repoId, remoteUrl)
        if (!ensured.ok) return ensured
        gitDir = ensured.value
      }

      const synced = await this.syncBase(gitDir, remoteUrl, baseBranch)
      if (!synced.ok) return synced

      return ok({
        repoId: binding.repoId,
        gitDir,
        baseBranch,
        baseRef: `refs/remotes/origin/${baseBranch}`,
        baseSha: synced.value,
        fetchedAt: new Date().toISOString(),
      })
    })
  }

  /**
   * 幂等创建 worktree 与分支。
   *
   * 重复调用返回已有的（`created=false`）—— 这是 `CreateBranch` 副作用
   * 可以安全重放的原因（docs/04-state-machine.md §5.2）。
   *
   * 创建时锚定 `project.baseSha` 而不是 `baseRef`：ref 会被并发 fetch 移动。
   *
   * 两个容易被「目录存在」骗过的场景在这里收紧：
   *   - 目录存在但不是该分支的 worktree 根（比如被普通目录占用、或 checkout
   *     到了别的分支）→ **fail closed**，不删目录（可能含未提交内容）；
   *   - 目录被外部删除但 git 仍留着 worktree 元数据 → `worktree add` 会失败，
   *     先 `worktree prune` 再重试一次，而不是让 task 永久卡在 worktree_failed。
   */
  async ensureWorktree(project: PreparedProject, taskId: string): Promise<Result<WorktreeResult>> {
    return this.withRepoLock(project.repoId, 'worktree', async () => {
      const branch = branchFor(taskId)
      const wt = this.worktreePath(taskId)
      const info = { path: wt, branch, gitDir: project.gitDir }

      if (existsSync(wt)) {
        const inspected = await this.inspectWorktree(wt, branch)
        if (!inspected.ok) return err(inspected.error)
        return ok({ ...info, created: false, branchCreated: false })
      }

      await mkdir(join(this.root, 'worktrees'), { recursive: true })
      // 分支已存在（worktree 被清理后又被重放）则复用，否则从基线建
      const branchCreated = !(await this.branchExists(project.gitDir, branch))
      const args = branchCreated
        ? ['worktree', 'add', '-b', branch, wt, project.baseSha]
        : ['worktree', 'add', wt, branch]
      try {
        await this.execGit(['-C', project.gitDir, ...args])
        return ok({ ...info, created: true, branchCreated })
      } catch (first) {
        // 陈旧元数据（目录被手工删除）会让 add 失败；prune 后重试一次。
        // 仍然失败才是真的失败，错误里带上两次尝试的原因。
        try {
          await this.execGit(['-C', project.gitDir, 'worktree', 'prune'])
          await this.execGit(['-C', project.gitDir, ...args])
          return ok({ ...info, created: true, branchCreated })
        } catch (second) {
          return err(
            workspaceError('worktree_failed', {
              path: wt,
              branch,
              reason: this.redact(first),
              retry_reason: this.redact(second),
            }),
          )
        }
      }
    })
  }

  /**
   * 提交工作树中的全部改动。
   *
   * 无改动时返回 null 而非报错 —— 「这一轮没改东西」是正常情况，
   * 不该被当作故障。
   *
   * 身份与签名都由 `-c` 显式钉死，不继承调用者的全局 git 配置：
   * 提交是机器署名（`Keel <keel@localhost>`），用操作者的密钥签名会把
   * 人的身份加到 Agent 产物上；且签名程序可能交互提示或变慢，
   * 在无人干预的编排循环里等同于挂起。
   */
  async commitAll(
    taskId: string,
    message: string,
    policy: RepoCommitPolicy = {},
  ): Promise<Result<string | null>> {
    const wt = this.worktreePath(taskId)
    if (!existsSync(wt)) {
      return err(makeError('WORKSPACE_ERROR', `worktree 不存在：${wt}`))
    }
    try {
      const { stdout: status } = await this.execGit(['-C', wt, 'status', '--porcelain'])
      // 在产生 commit 之前核对模板，避免先留下坏提交再让下一轮修复历史。
      const formatted = validateStoredCommitMessage(policy, message)
      if (!formatted.ok) return formatted
      // 干净工作树没有待提交内容；历史校验已覆盖现存提交。hook 依赖暂存区，
      // 不能在合规的 no-op 上运行并被误判为 commit_message_rejected；不依赖
      // 暂存区的消息校验保持原语义。
      if (status.trim() === '' && policy.commit_message_check === 'hook') return ok(null)
      // hook 与真正 git commit 一样看到待提交的暂存区；缺省路径的 argv 顺序不变。
      if (policy.commit_message_check === 'hook') {
        await this.execGit(['-C', wt, 'add', '-A'])
      }
      const identity = commitIdentityFor(policy.commit_author)
      const checked = await this.checkCommitMessage(
        taskId,
        message,
        policy.commit_message_check,
        identity,
      )
      if (!checked.ok) return checked
      if (status.trim() === '') return ok(null)

      if (policy.commit_message_check !== 'hook') await this.execGit(['-C', wt, 'add', '-A'])
      const args = [
        '-C',
        wt,
        '-c',
        `user.email=${identity.authorEmail}`,
        '-c',
        `user.name=${identity.authorName}`,
        '-c',
        'commit.gpgsign=false',
        ...(policy.commit_author === undefined
          ? []
          : [
              '-c',
              `author.name=${identity.authorName}`,
              '-c',
              `author.email=${identity.authorEmail}`,
              '-c',
              `committer.name=${identity.committerName}`,
              '-c',
              `committer.email=${identity.committerEmail}`,
            ]),
        'commit',
        ...(policy.commit_message_template === undefined ? [] : ['--cleanup=verbatim']),
        '-m',
        message,
      ]
      await this.exec(
        'git',
        args,
        policy.commit_author === undefined
          ? undefined
          : {
              env: {
                ...process.env,
                GIT_AUTHOR_NAME: identity.authorName,
                GIT_AUTHOR_EMAIL: identity.authorEmail,
                GIT_COMMITTER_NAME: identity.committerName,
                GIT_COMMITTER_EMAIL: identity.committerEmail,
              },
            },
      )
      const { stdout: sha } = await this.execGit(['-C', wt, 'rev-parse', 'HEAD'])
      if (Object.keys(policy).length > 0) {
        const actual = await this.validateCommit(taskId, sha.trim(), policy, message)
        if (!actual.ok) return actual
      }
      return ok(sha.trim())
    } catch (e) {
      return err(
        policy.commit_message_check === undefined
          ? makeError('WORKSPACE_ERROR', `提交失败：${this.redact(e)}`)
          : commitMessageRejection(`提交或 hook 拒绝：${this.redact(e)}`),
      )
    }
  }

  /** 交付前核对分支全部新增提交；拒绝的本地 commit 不会因换 run 而漏检。 */
  async validateCommitHistory(
    taskId: string,
    baseSha: string,
    policy: RepoCommitPolicy,
  ): Promise<Result<void>> {
    try {
      const { stdout } = await this.execGit([
        '-C',
        this.worktreePath(taskId),
        'rev-list',
        `${baseSha}..HEAD`,
      ])
      for (const sha of stdout.trim().split('\n').filter(Boolean)) {
        const checked = await this.validateCommit(taskId, sha, policy)
        if (!checked.ok) return checked
      }
      return ok(undefined)
    } catch (e) {
      return err(makeError('WORKSPACE_ERROR', `读取提交历史失败：${this.redact(e)}`))
    }
  }

  private async validateCommit(
    taskId: string,
    sha: string,
    policy: RepoCommitPolicy,
    expectedMessage?: string,
  ): Promise<Result<void>> {
    const { stdout } = await this.execGit([
      '-C',
      this.worktreePath(taskId),
      'show',
      '-s',
      '--format=%an%n%ae%n%cn%n%ce%n%B',
      sha,
    ])
    const [authorName, authorEmail, committerName, committerEmail, ...body] = stdout.split('\n')
    if (
      policy.commit_author !== undefined &&
      (`${authorName} <${authorEmail}>` !== policy.commit_author ||
        `${committerName} <${committerEmail}>` !== policy.commit_author)
    ) {
      return err(commitMessageRejection(`提交 ${sha} 的作者/提交者不符合 commit_author`))
    }
    const raw = await this.execGit(['-C', this.worktreePath(taskId), 'cat-file', 'commit', sha])
    if (/^gpgsig(?:-sha256)? /m.test(raw.stdout.split('\n\n')[0] ?? '')) {
      return err(commitMessageRejection(`提交 ${sha} 含签名；Keel 提交不启用签名`))
    }
    const message = body.join('\n').replace(/\n+$/, '')
    const formatted = validateStoredCommitMessage(policy, message)
    if (!formatted.ok) return formatted
    if (policy.commit_message_check === 'hook') {
      if (expectedMessage === undefined) {
        const parent = /^parent ([a-f0-9]+)$/m.exec(raw.stdout.split('\n\n')[0] ?? '')?.[1]
        return this.checkHistoricalCommitHook(
          taskId,
          sha,
          message,
          {
            authorName: authorName ?? '',
            authorEmail: authorEmail ?? '',
            committerName: committerName ?? '',
            committerEmail: committerEmail ?? '',
          },
          parent,
        )
      }
      // 真正的 git commit 还会再次运行 hook；必须比对落盘消息，不能只信预检。
      const storedMessage = raw.stdout.slice(raw.stdout.indexOf('\n\n') + 2)
      if (storedMessage !== `${expectedMessage.replace(/\n*$/, '')}\n`) {
        return err(
          commitMessageRejection('commit-msg hook 修改了消息；请由 Developer 更新提交字段后重试'),
        )
      }
      return ok(undefined)
    }
    return this.checkCommitMessage(taskId, message, policy.commit_message_check)
  }

  /** 独立 Git 快照保留任务分支、历史暂存区及本地工具，不触碰原工作树。 */
  private async checkHistoricalCommitHook(
    taskId: string,
    sha: string,
    message: string,
    identity: CommitIdentity,
    parent?: string,
  ): Promise<Result<void>> {
    const wt = this.worktreePath(taskId)
    const dir = await mkdtemp(join(tmpdir(), 'keel-history-hook-'))
    const snapshot = join(dir, 'worktree')
    try {
      const { stdout: metadata } = await this.execGit([
        '-C',
        wt,
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'hooks',
        '--git-path',
        'objects',
        '--git-path',
        'config',
        '--git-path',
        'config.worktree',
        '--symbolic-full-name',
        'HEAD',
      ])
      const [hooks, objects, config, worktreeConfig, branch] = metadata.trimEnd().split('\n')
      if (
        hooks === undefined ||
        objects === undefined ||
        config === undefined ||
        worktreeConfig === undefined ||
        branch === undefined
      ) {
        throw new Error('历史 hook 缺少仓库路径或分支信息')
      }
      const { stdout: worktreeConfigEnabled } = await this.execGit([
        '-C',
        wt,
        'config',
        '--type=bool',
        '--default=false',
        '--get',
        'extensions.worktreeConfig',
      ])
      const configs = [config]
      if (worktreeConfigEnabled.trim() === 'true' && existsSync(worktreeConfig)) {
        configs.push(worktreeConfig)
      }
      // refs/index 独立，只读复用对象；同名分支指向父提交也不会移动原任务分支。
      await this.execGit([
        'init',
        '--quiet',
        ...(branch === 'HEAD' ? [] : [`--initial-branch=${branch.replace(/^refs\/heads\//, '')}`]),
        snapshot,
      ])
      // 公共配置在前，启用的 worktree 配置在后；最后钉住快照路径与 bare 标记。
      await appendFile(
        join(snapshot, '.git', 'config'),
        configs.map((path) => `\n[include]\n\tpath = ${JSON.stringify(path)}\n`).join('') +
          `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(snapshot)}\n`,
      )
      await writeFile(
        join(snapshot, '.git', 'objects', 'info', 'alternates'),
        `${JSON.stringify(objects.trim())}\n`,
      )
      // 根提交保持未出生的同名分支；普通提交还原提交前的 HEAD。
      if (parent !== undefined) {
        await this.execGit([
          '-C',
          snapshot,
          'update-ref',
          ...(branch === 'HEAD' ? ['--no-deref'] : []),
          'HEAD',
          parent,
        ])
      }
      await this.execGit(['-C', snapshot, 'read-tree', '--reset', '-u', sha])
      const { stdout: ignored } = await this.execGit([
        '-C',
        wt,
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ])
      const snapshotRoot = await realpath(snapshot)
      const worktreeRoot = await realpath(wt)
      // 先本地化 read-tree 还原的历史链接，后续 ignored 复制才不会沿外部链接写出快照。
      const { stdout: tracked } = await this.execGit(['-C', snapshot, 'ls-files', '--stage', '-z'])
      for (const entry of tracked.split('\0').filter((entry) => entry.startsWith('120000 '))) {
        await this.localizeTrackedSnapshotLink(
          snapshotRoot,
          worktreeRoot,
          entry.slice(entry.indexOf('\t') + 1),
        )
      }
      // 保留相对目标仍在被复制子树内的链接；npm 风格的 .bin shim 依赖原链接解析模块。
      // 指向子树外的链接在复制时实体化，历史跟踪内容优先，复制冲突直接失败。
      for (const path of ignored.split('\0').filter(Boolean)) {
        await this.copySnapshotTree(
          join(worktreeRoot, path),
          join(snapshotRoot, path),
          undefined,
          snapshotRoot,
        )
      }
      return await this.runCommitMessageHook(snapshot, message, hooks.trim(), identity)
    } catch (e) {
      return err(commitMessageRejection(`历史 commit-msg hook 复检失败：${this.redact(e)}`))
    } finally {
      await rm(dir, { recursive: true })
    }
  }

  private inside(root: string, path: string): boolean {
    return path === root || path.startsWith(`${root}${sep}`)
  }

  /** 逐级确认复制目标的祖先目录；内部链接可跟随，外部链接必须在写入前拒绝。 */
  private async ensureSnapshotDirectory(directory: string, snapshotRoot: string): Promise<void> {
    const rel = relative(snapshotRoot, directory)
    if (rel.startsWith('..') || isAbsolute(rel))
      throw new Error(`依赖复制目标越过快照边界：${directory}`)
    let current = snapshotRoot
    for (const part of rel.split(sep).filter(Boolean)) {
      current = join(current, part)
      let stat: Stats | undefined
      try {
        stat = await lstat(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await mkdir(current)
        continue
      }
      if (stat.isSymbolicLink()) {
        const target = await realpath(current)
        if (!this.inside(snapshotRoot, target))
          throw new Error(`依赖复制目标经符号链接越过快照边界：${current}`)
        if (!(await lstat(target)).isDirectory())
          throw new Error(`依赖复制目标的祖先不是目录：${current}`)
        continue
      }
      if (!stat.isDirectory()) throw new Error(`依赖复制目标的祖先不是目录：${current}`)
    }
  }

  /**
   * 复制一棵依赖树：相对目标仍在树内的链接原样保留，其余链接（外部/绝对/歧义）实体化。
   * 实体化子树继续递归，因此外部依赖内部的相对链接仍按原结构解析，写入只落在快照内。
   */
  private async copySnapshotTree(
    source: string,
    dest: string,
    subtreeRoot?: string,
    snapshotRoot?: string,
  ): Promise<void> {
    const stat = await lstat(source)
    const root = subtreeRoot ?? (stat.isDirectory() ? await realpath(source) : resolve(source))
    if (snapshotRoot === undefined) await mkdir(dirname(dest), { recursive: true })
    else await this.ensureSnapshotDirectory(dirname(dest), snapshotRoot)
    let existing: Stats | undefined
    try {
      existing = await lstat(dest)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // 历史跟踪条目优先：同名文件、链接或目录都不能被当前 ignored 内容覆盖。
    // 两边都是目录时继续合并，补齐历史提交中不存在、仅当前工作树有的本地文件。
    if (existing !== undefined && (!stat.isDirectory() || !existing.isDirectory())) return
    if (stat.isSymbolicLink()) {
      const text = await readlink(source)
      const lexical = isAbsolute(text) ? text : resolve(dirname(source), text)
      const target = await realpath(source)
      if (!isAbsolute(text) && this.inside(root, lexical) && this.inside(root, target)) {
        await symlink(text, dest)
        return
      }
      await this.copySnapshotTree(target, dest, undefined, snapshotRoot)
      return
    }
    if (stat.isDirectory()) {
      if (existing === undefined) await mkdir(dest)
      for (const entry of await readdir(source)) {
        await this.copySnapshotTree(join(source, entry), join(dest, entry), root, snapshotRoot)
      }
      return
    }
    if (!stat.isFile()) throw new Error(`无法复制依赖：${source}`)
    await cp(source, dest, { force: false, mode: constants.COPYFILE_FICLONE })
  }

  /** 历史跟踪链接优先按被检提交解析；目标在当前工作树删除不应影响历史有效性。 */
  private async localizeTrackedSnapshotLink(
    snapshotRoot: string,
    worktreeRoot: string,
    path: string,
  ): Promise<void> {
    const link = join(snapshotRoot, path)
    const text = await readlink(link)
    const lexical = isAbsolute(text) ? text : resolve(dirname(link), text)
    let snapshotTarget: string | undefined
    try {
      snapshotTarget = await realpath(link)
    } catch {
      snapshotTarget = undefined
    }
    if (
      !isAbsolute(text) &&
      this.inside(snapshotRoot, lexical) &&
      snapshotTarget !== undefined &&
      this.inside(snapshotRoot, snapshotTarget)
    )
      return
    const intended = isAbsolute(text) ? text : resolve(dirname(join(worktreeRoot, path)), text)
    const target = await realpath(intended)
    const dir = await mkdtemp(join(tmpdir(), 'keel-history-link-'))
    try {
      const copy = join(dir, 'copy')
      await this.copySnapshotTree(target, copy)
      await unlink(link)
      await rename(copy, link)
    } finally {
      await rm(dir, { recursive: true })
    }
  }

  async isDirty(taskId: string): Promise<Result<boolean>> {
    try {
      const result = await this.execGit(['-C', this.worktreePath(taskId), 'status', '--porcelain'])
      return ok(result.stdout.trim() !== '')
    } catch (e) {
      return err(makeError('WORKSPACE_ERROR', `读取工作区失败：${this.redact(e)}`))
    }
  }

  /** 显式 hook 在 ticket worktree 运行；失败或修改模板消息均回灌，不容许假绿。 */
  async checkCommitMessage(
    taskId: string,
    message: string,
    check?: string,
    identity?: CommitIdentity,
  ): Promise<Result<void>> {
    if (check === undefined) return ok(undefined)
    if (check !== 'hook') {
      try {
        return new RegExp(check, 'u').test(message.split('\n')[0] ?? '')
          ? ok(undefined)
          : err(commitMessageRejection(`header 不匹配正则 ${check}`))
      } catch (e) {
        return err(commitMessageRejection(`header 正则无效：${this.redact(e)}`))
      }
    }
    return this.runCommitMessageHook(this.worktreePath(taskId), message, undefined, identity)
  }

  private async runCommitMessageHook(
    wt: string,
    message: string,
    hooksPath?: string,
    identity?: CommitIdentity,
  ): Promise<Result<void>> {
    const dir = await mkdtemp(join(tmpdir(), 'keel-commit-msg-'))
    const file = join(dir, 'COMMIT_EDITMSG')
    try {
      await writeFile(file, `${message}\n`)
      const args = [
        '-C',
        wt,
        ...(hooksPath === undefined ? [] : ['-c', `core.hooksPath=${hooksPath}`]),
        ...(identity === undefined
          ? []
          : [
              '-c',
              `user.name=${identity.authorName}`,
              '-c',
              `user.email=${identity.authorEmail}`,
              '-c',
              `author.name=${identity.authorName}`,
              '-c',
              `author.email=${identity.authorEmail}`,
              '-c',
              `committer.name=${identity.committerName}`,
              '-c',
              `committer.email=${identity.committerEmail}`,
            ]),
        'hook',
        'run',
        'commit-msg',
        '--',
        file,
      ]
      await this.execGit(
        args,
        identity === undefined
          ? {}
          : {
              env: {
                ...process.env,
                GIT_AUTHOR_NAME: identity.authorName,
                GIT_AUTHOR_EMAIL: identity.authorEmail,
                GIT_COMMITTER_NAME: identity.committerName,
                GIT_COMMITTER_EMAIL: identity.committerEmail,
              },
            },
      )
      if ((await readFile(file, 'utf8')) !== `${message}\n`) {
        return err(
          commitMessageRejection('commit-msg hook 修改了消息；请由 Developer 更新提交字段后重试'),
        )
      }
      return ok(undefined)
    } catch (e) {
      return err(commitMessageRejection(`commit-msg hook 拒绝：${this.redact(e)}`))
    } finally {
      await rm(file, { force: true })
      await rmdir(dir)
    }
  }

  /** 读该 Task 分支的 HEAD SHA（分支在 git 目录里，与 worktree 是否还在无关） */
  async headSha(project: PreparedProject, taskId: string): Promise<Result<string>> {
    const branch = branchFor(taskId)
    try {
      const { stdout } = await this.execGit([
        '-C',
        project.gitDir,
        'rev-parse',
        `refs/heads/${branch}`,
      ])
      return ok(stdout.trim())
    } catch (e) {
      return err(makeError('WORKSPACE_ERROR', `读取分支 ${branch} HEAD 失败：${this.redact(e)}`))
    }
  }

  /**
   * 外部审核返工前同步原 PR 分支：
   * 1. 从远端 fetch PR 分支与目标分支，核对 PR head SHA 未漂移；
   * 2. 以远端 PR 分支当前 head 为基础（保留他人已推送的提交），不 rebase、不强推；
   * 3. 将目标分支合并进 PR 分支（普通 merge 提交，无冲突时完成）。
   */
  async prepareRevisionBranch(input: {
    readonly project: PreparedProject
    readonly taskId: string
    readonly remoteUrl: string
    readonly headBranch: string
    readonly baseBranch: string
    readonly expectedHeadSha: string
    readonly commitAuthor?: string
  }): Promise<
    Result<{ readonly path: string; readonly branch: string; readonly headSha: string }>
  > {
    const expectedBranch = branchFor(input.taskId)
    if (input.headBranch !== expectedBranch || !input.headBranch.startsWith('ai/')) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `返工只允许在任务原分支 ${expectedBranch} 上工作，收到：${input.headBranch}`,
        ),
      )
    }
    return this.withRepoLock(input.project.repoId, 'revise-prepare', async () => {
      const { gitDir } = input.project
      const remoteHeadRef = `refs/remotes/origin/${input.headBranch}`
      const remoteBaseRef = `refs/remotes/origin/${input.baseBranch}`
      try {
        await this.execGit(
          [
            '-C',
            gitDir,
            'fetch',
            input.remoteUrl,
            `+refs/heads/${input.headBranch}:${remoteHeadRef}`,
            `+refs/heads/${input.baseBranch}:${remoteBaseRef}`,
          ],
          { auth: input.remoteUrl },
        )
      } catch (e) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `拉取 PR 分支 ${input.headBranch} 与目标分支 ${input.baseBranch} 失败：${this.redact(e)}`,
          ),
        )
      }

      let remoteHeadSha = ''
      let remoteBaseSha = ''
      try {
        remoteHeadSha = (
          await this.execGit(['-C', gitDir, 'rev-parse', remoteHeadRef])
        ).stdout.trim()
        remoteBaseSha = (
          await this.execGit(['-C', gitDir, 'rev-parse', remoteBaseRef])
        ).stdout.trim()
      } catch (e) {
        return err(makeError('WORKSPACE_ERROR', `解析远端分支提交失败：${this.redact(e)}`))
      }

      if (remoteHeadSha !== input.expectedHeadSha) {
        return err(
          makeError(
            'STALE_EVIDENCE',
            `PR 分支远端 HEAD(${remoteHeadSha}) 已变化，不再匹配审核提交 ${input.expectedHeadSha}`,
          ),
        )
      }

      const wt = this.worktreePath(input.taskId)
      if (existsSync(wt)) {
        const inspected = await this.inspectWorktree(wt, input.headBranch)
        if (!inspected.ok) return err(inspected.error)
        const dirty = await this.isDirty(input.taskId)
        if (!dirty.ok) return err(dirty.error)
        if (dirty.value) {
          return err(makeError('WORKSPACE_ERROR', `返工工作区 ${wt} 不干净，拒绝覆盖本地改动`))
        }
      } else {
        await mkdir(join(this.root, 'worktrees'), { recursive: true })
        const existsLocal = await this.branchExists(gitDir, input.headBranch)
        const args = existsLocal
          ? ['worktree', 'add', wt, input.headBranch]
          : ['worktree', 'add', '-b', input.headBranch, wt, remoteHeadRef]
        try {
          await this.execGit(['-C', gitDir, ...args])
        } catch (first) {
          try {
            await this.execGit(['-C', gitDir, 'worktree', 'prune'])
            await this.execGit(['-C', gitDir, ...args])
          } catch (second) {
            return err(
              workspaceError('worktree_failed', {
                path: wt,
                branch: input.headBranch,
                reason: this.redact(first),
                retry_reason: this.redact(second),
              }),
            )
          }
        }
      }

      let localHeadSha = ''
      try {
        localHeadSha = (await this.execGit(['-C', wt, 'rev-parse', 'HEAD'])).stdout.trim()
      } catch (e) {
        return err(makeError('WORKSPACE_ERROR', `读取工作树 HEAD 失败：${this.redact(e)}`))
      }

      if (localHeadSha !== remoteHeadSha) {
        if (await this.isAncestor(wt, localHeadSha, remoteHeadSha)) {
          try {
            await this.execGit(['-C', wt, 'merge', '--ff-only', remoteHeadRef])
          } catch (e) {
            return err(makeError('WORKSPACE_ERROR', `快进同步 PR 远端提交失败：${this.redact(e)}`))
          }
        } else if (!(await this.isAncestor(wt, remoteHeadSha, localHeadSha))) {
          return err(
            makeError(
              'CONFLICT',
              `本地分支 ${input.headBranch}(${localHeadSha}) 与远端(${remoteHeadSha})已分叉，拒绝变基或强推`,
            ),
          )
        }
      }

      let currentHeadSha = ''
      try {
        currentHeadSha = (await this.execGit(['-C', wt, 'rev-parse', 'HEAD'])).stdout.trim()
      } catch (e) {
        return err(makeError('WORKSPACE_ERROR', `读取工作树 HEAD 失败：${this.redact(e)}`))
      }

      if (!(await this.isAncestor(wt, remoteBaseSha, currentHeadSha))) {
        const identity = commitIdentityFor(input.commitAuthor)
        try {
          await this.exec(
            'git',
            [
              '-C',
              wt,
              '-c',
              `user.name=${identity.authorName}`,
              '-c',
              `user.email=${identity.authorEmail}`,
              '-c',
              'commit.gpgsign=false',
              'merge',
              '--no-edit',
              remoteBaseRef,
            ],
            {
              env: {
                ...process.env,
                GIT_AUTHOR_NAME: identity.authorName,
                GIT_AUTHOR_EMAIL: identity.authorEmail,
                GIT_COMMITTER_NAME: identity.committerName,
                GIT_COMMITTER_EMAIL: identity.committerEmail,
              },
            },
          )
        } catch (e) {
          await this.execGit(['-C', wt, 'merge', '--abort']).catch(() => undefined)
          return err(
            makeError(
              'WORKSPACE_ERROR',
              `合并目标分支 ${input.baseBranch} 到 ${input.headBranch} 失败：${this.redact(e)}`,
            ),
          )
        }
      }

      try {
        const finalHead = (await this.execGit(['-C', wt, 'rev-parse', 'HEAD'])).stdout.trim()
        return ok({ path: wt, branch: input.headBranch, headSha: finalHead })
      } catch (e) {
        return err(makeError('WORKSPACE_ERROR', `读取合并后 HEAD 失败：${this.redact(e)}`))
      }
    })
  }

  /**
   * 把该 Task 的分支 push 到远程。
   *
   * 只允许 `ai/*` 分支；不使用 `--force`。
   * 幂等由 git 自身保证：远程已是最新时输出 "Everything up-to-date"。
   */
  async push(project: PreparedProject, taskId: string, remoteUrl: string): Promise<Result<string>> {
    const branch = branchFor(taskId)
    if (!branch.startsWith('ai/')) {
      return err(makeError('WORKSPACE_ERROR', `拒绝 push 非 ai/* 分支：${branch}`))
    }
    if (!(await this.branchExists(project.gitDir, branch))) {
      return err(makeError('WORKSPACE_ERROR', `分支不存在：${branch}`))
    }
    try {
      const { stdout } = await this.execGit(
        ['-C', project.gitDir, 'push', remoteUrl, `${branch}:${branch}`],
        { auth: remoteUrl },
      )
      return ok(stdout.trim())
    } catch (e) {
      return err(
        makeError('WORKSPACE_ERROR', `push ${branch} 到 ${remoteUrl} 失败：${this.redact(e)}`),
      )
    }
  }

  /** 读工作树的改动摘要 */
  async status(taskId: string): Promise<Result<string>> {
    const wt = this.worktreePath(taskId)
    try {
      const { stdout } = await this.execGit(['-C', wt, 'status', '--porcelain'])
      return ok(stdout)
    } catch (e) {
      return err(makeError('WORKSPACE_ERROR', this.redact(e)))
    }
  }

  /**
   * 移除 worktree。
   *
   * **分支保留在 git 目录里** —— 移除的是工作树，不是历史。
   * 用于 S-DONE / S-REJECTED / S-ABANDONED。
   *
   * 失败只经 `Result` 返回，不抛异常：调用方（`cleanWorkspace`）要据此
   * 把「没做成」写成 `SideEffectIntent`，而不是让整个转移事务回滚。
   */
  async remove(project: PreparedProject, taskId: string): Promise<Result<void>> {
    return this.withRepoLock(project.repoId, 'remove', async () => {
      const wt = this.worktreePath(taskId)
      if (!existsSync(wt)) return ok(undefined)
      try {
        await this.execGit(['-C', project.gitDir, 'worktree', 'remove', '--force', wt])
        return ok(undefined)
      } catch (removeErr) {
        // worktree 元数据可能已损坏；退回直接删目录。
        // 目录真的删掉了才算清理成功，prune 只是尽力而为（下次 ensure 会再 prune）。
        try {
          await rm(wt, { recursive: true, force: true })
        } catch (rmErr) {
          return err(
            workspaceError('worktree_failed', {
              path: wt,
              reason: this.redact(removeErr),
              fallback_reason: this.redact(rmErr),
            }),
          )
        }
        await this.execGit(['-C', project.gitDir, 'worktree', 'prune']).catch(() => undefined)
        return ok(undefined)
      }
    })
  }

  /**
   * 保留现场。
   *
   * 用于 `S-FAILED`（T-041）：**刻意不清理**，供诊断。
   * 见 docs/04-state-machine.md §2.2 —— 不可恢复失败的判定标准很窄，
   * 一旦触发就说明有需要人看的东西。
   */
  preservePath(taskId: string): string {
    return this.worktreePath(taskId)
  }

  // ─────────────────────────────── 内部 ───────────────────────────────

  /**
   * 确保托管模式的裸仓库可用。
   *
   * 目录存在不等于仓库可用：上次 clone 可能中途崩溃，留下一个没有 refs 的目录。
   * 先 `rev-parse --is-bare-repository` 验证，避免把半成品当成缓存。
   *
   * 新建时先 clone 到 `.tmp-*` 再 rename：崩溃最多留下临时目录，不污染正式路径。
   */
  private async ensureGitDir(repoId: string, remoteUrl: string): Promise<Result<string>> {
    const bare = this.bareRepoPath(repoId)

    if (existsSync(bare)) {
      if (await this.isBareRepo(bare)) return ok(bare)
      return err(
        workspaceError('git_dir_invalid', {
          path: bare,
          detail: '不是有效的裸仓库（可能是上次 clone 中断）；确认后可手动删除',
        }),
      )
    }

    await mkdir(join(this.root, 'repos'), { recursive: true })
    const tmp = join(this.root, 'repos', `.tmp-${repoId}-${process.pid}`)
    await rm(tmp, { recursive: true, force: true })

    try {
      await this.execGit(['clone', '--bare', remoteUrl, tmp], { auth: remoteUrl })
      // 持锁期间不会有两个进程同时 rename；目标已存在说明锁失效，宁可报错
      await rename(tmp, bare)
      return ok(bare)
    } catch (e) {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
      return err(workspaceError('git_dir_invalid', { path: bare, detail: this.redact(e) }))
    }
  }

  /** fetch 基线分支并解析成 commit。只同步 base，不 fetch 全部分支。 */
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
      // 远端没有该分支时 fetch 本身就失败（couldn't find remote ref）。
      // 对用户来说这与「ref 解析不到」是同一件事：base 配错了，改 base 或建分支。
      const reason = this.redact(e)
      if (/couldn't find remote ref|unknown revision|not our ref/i.test(reason)) {
        return err(workspaceError('base_missing', { remote: 'origin', base: baseBranch }))
      }
      return err(
        workspaceError('fetch_failed', {
          git_dir: gitDir,
          base: baseBranch,
          reason,
        }),
      )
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

  private async isBareRepo(path: string): Promise<boolean> {
    try {
      const { stdout } = await this.execGit(['-C', path, 'rev-parse', '--is-bare-repository'])
      return stdout.trim() === 'true'
    } catch {
      return false
    }
  }

  private async branchExists(gitDir: string, branch: string): Promise<boolean> {
    try {
      await this.execGit(['-C', gitDir, 'rev-parse', '--verify', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }

  private async isAncestor(wt: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.execGit(['-C', wt, 'merge-base', '--is-ancestor', ancestor, descendant])
      return true
    } catch {
      return false
    }
  }

  /**
   * 校验「目录存在」确实是「这个 task 的 worktree」。
   *
   * 只读：不 checkout、不删除。目录被普通文件占用、或 checkout 在别的分支时，
   * 继续复用会把 agent 的改动落到错误的地方，所以这里 fail closed。
   */
  private async inspectWorktree(wt: string, branch: string): Promise<Result<void>> {
    if (!existsSync(join(wt, '.git'))) {
      return err(
        workspaceError('worktree_failed', { path: wt, branch, actual: '(not a worktree)' }),
      )
    }
    try {
      const { stdout } = await this.execGit(['-C', wt, 'rev-parse', '--abbrev-ref', 'HEAD'])
      const actual = stdout.trim()
      if (actual !== branch) {
        return err(workspaceError('worktree_failed', { path: wt, branch, actual }))
      }
      return ok(undefined)
    } catch (e) {
      return err(
        workspaceError('worktree_failed', {
          path: wt,
          branch,
          actual: '(unreadable)',
          reason: this.redact(e),
        }),
      )
    }
  }

  /**
   * 统一 git 调用入口。
   *
   * `auth` 存在时先按 remote host 解析 token，再注入 GitHub https 认证（只对本次
   * 子进程生效）；本地操作、无 token、或 ssh/file remote 一律不传 env ——
   * 没有认证可加时保持与改动前完全一致的调用形态。
   */
  private async execGit(
    args: readonly string[],
    opts: { readonly auth?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ): Promise<ExecResult> {
    let env = opts.env
    if (opts.auth !== undefined) {
      const token = await this.tokenForRemoteHost(opts.auth)
      const auth = authEnvFor(opts.auth, token)
      if (Object.keys(auth).length > 0) env = { ...(env ?? process.env), ...auth }
      return this.exec('git', args, {
        ...(env === undefined ? {} : { env }),
        timeoutMs: this.remoteTimeoutMs,
        nonInteractive: true,
      })
    }
    return env === undefined ? this.exec('git', args) : this.exec('git', args, { env })
  }

  /**
   * 按 remote 解析 token。非 http(s) / 解析失败不调 resolver ——
   * ssh 走部署方 key，file 是本地路径，都不该触发 `gh`。
   */
  private async tokenForRemoteHost(remoteUrl: string): Promise<string | undefined> {
    const trimmed = remoteUrl.trim()
    if (!/^https?:\/\//i.test(trimmed)) return undefined

    const parsed = parseRemoteUrl(trimmed)
    if (!parsed.ok) return undefined

    const host = parsed.value.host
    const cached = this.tokenCache.get(host)
    if (cached !== undefined) return cached

    let resolved: string | undefined
    try {
      resolved = await this.tokenResolver(host)
    } catch {
      // 解析失败按无 token 处理；异常内容可能含凭据，不向上带
      resolved = undefined
    }
    if (resolved === undefined) return undefined
    const token = resolved.trim()
    if (token === '') return undefined
    this.tokenCache.set(host, token)
    return token
  }

  /**
   * 可能出现在 git 输出里的凭据形态（明文 token + 它的 base64）。
   *
   * 既包括环境 token，也包括运行期解析出来的（gh 登录态）token ——
   * 后者不在 `process.env` 里，漏掉它就等于 git 错误 detail 未脱敏。
   */
  private secrets(): readonly string[] {
    const tokens = [readTokenFromEnv(), ...this.tokenCache.values()]
    return [...new Set(tokens.flatMap((token) => gitAuthSecrets(token)))]
  }

  /** git 错误统一脱敏：所有 `msg(e)` 出口都必须过这里，避免未来新增调用点漏掉 */
  private redact(e: unknown): string {
    return redactSecrets(msg(e), this.secrets())
  }

  /** per-repo 锁：clone / fetch / worktree 共用一把，避免共享 git 状态被并发写 */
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
    return withFileLock(join(locks, `repo-${repoId}.lock`), op, fn, {
      ...this.lockOptions,
      hintResolver: (status) => {
        if (status.liveness === 'alive') {
          return `持有者进程仍在运行，将在基线操作完成后自动释放并重试；如需只读核对请运行 pnpm keel unlock ${repoId}`
        }
        if (status.liveness === 'dead') {
          return `本机持有者进程已退出（疑似遗留锁）；先运行 pnpm keel unlock ${repoId} 确认，再按需清理 pnpm keel unlock ${repoId} --force --pid ${status.owner?.pid}`
        }
        return `先运行 pnpm keel unlock ${repoId} 只读查看持有者；仅在确认原持有者已退出后执行 pnpm keel unlock ${repoId} --force`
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
