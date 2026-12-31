import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readlink, realpath, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import {
  isDefaultConventionalCommitSubject,
  type ManagedBranchCommitRecord,
} from '../../shared/commit-policy.js'
import { objectRecord } from '../../shared/json-record.js'
import { resolveGitRemoteTimeoutMs } from '../../shared/managed-limits.js'
import { assertPrivateGitDirectory } from '../../shared/private-git.js'
import { findWorkspaceHoldingPids, probeProcessIdentity } from '../../shared/process-reclamation.js'
import { isRelativeScopePath } from '../../shared/scope-paths.js'
import { withTrustedGitDirectory } from '../../shared/trusted-git.js'
import { resolveTaskEffectiveBaseSha } from './effective-branch-diff.js'

const run = promisify(execFile)

// 宿主只读检查不得执行由不可信工作区配置的监控器、hooks 或 diff 驱动。
const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const
const MAX_REPO_CONFIG_BYTES = 1024 * 1024

export interface TicketWorktreeState {
  readonly path: string
  readonly head: string
  readonly branch: string
  readonly clean: boolean
}

function safeGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
  }
}

async function git(
  path: string,
  args: readonly string[],
  preserveOutput = false,
  timeoutMs = 15000,
): Promise<string> {
  const result = await run('git', [...SAFE_GIT_ARGS, '-C', path, ...args], {
    encoding: 'utf8',
    env: safeGitEnv(),
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs,
  })
  return preserveOutput || args.includes('-z') ? result.stdout : result.stdout.trim()
}

async function gitBuffer(path: string, args: readonly string[]): Promise<Buffer> {
  const result = await run('git', [...SAFE_GIT_ARGS, '-C', path, ...args], {
    encoding: 'buffer',
    env: safeGitEnv(),
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15000,
  })
  return result.stdout
}

export async function committedAgentRules(
  path: string,
  commit: string,
): Promise<Result<readonly { readonly path: string; readonly content: string }[]>> {
  if (!/^[a-f0-9]{40}$/.test(commit))
    return err(makeError('WORKSPACE_ERROR', '项目规则需要完整的 Git 基线 SHA'))
  try {
    const tree = await git(path, ['ls-tree', '-rz', '--full-tree', commit], true)
    const rules = tree
      .split('\0')
      .flatMap((entry) => {
        const tab = entry.indexOf('\t')
        const file = entry.slice(tab + 1)
        return file === 'AGENTS.md' || file.endsWith('/AGENTS.md')
          ? [{ path: file, metadata: entry.slice(0, tab) }]
          : []
      })
      .sort(
        (left, right) =>
          left.path.split('/').length - right.path.split('/').length ||
          (left.path < right.path ? -1 : 1),
      )
    if (rules.length > 64) throw new Error('AGENTS.md 来源超过 64 个')
    const result = []
    let totalBytes = 0
    for (const rule of rules) {
      const blob = /^100[67]44 blob ([a-f0-9]{40})$/.exec(rule.metadata)?.[1]
      if (blob === undefined) throw new Error(`${rule.path} 必须是已提交的普通文件`)
      const length = Number(await git(path, ['cat-file', '-s', blob]))
      totalBytes += length
      if (!Number.isSafeInteger(length) || totalBytes > 65536)
        throw new Error('AGENTS.md 来源合计超过 64 KiB')
      const content = await git(path, ['cat-file', 'blob', blob], true)
      if (content.includes('\uFFFD') || content.includes('\0'))
        throw new Error(`${rule.path} 必须是 UTF-8 文本`)
      result.push({ path: rule.path, content })
    }
    return ok(result)
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `无法发现项目规则：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}

export async function inspectTicketWorktree(path: string): Promise<Result<TicketWorktreeState>> {
  return inspectGitWorktree(path, true)
}

/**
 * 采集工作区当前字节级指纹（HEAD + git status + 已追踪 diff + 未追踪文件内容哈希）。
 * 用于阶段执行前后精确判定某次尝试是否真实触碰了工作区（即使此前已有未提交 WIP 现场）。
 */
export async function worktreeStateFingerprint(path: string): Promise<string | null> {
  const state = await inspectTicketWorktree(path)
  if (!state.ok) return null
  if (state.value.clean) {
    return sha256CanonicalJson({ head: state.value.head, clean: true })
  }
  try {
    const [statusOut, trackedDiff, untrackedList] = await Promise.all([
      git(path, ['status', '--porcelain=v1', '-z'], true),
      gitBuffer(path, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--']),
      git(path, ['ls-files', '--others', '--exclude-standard', '-z'], true),
    ])
    const untrackedFiles = untrackedList
      .split('\0')
      .filter((entry) => entry !== '')
      .sort()
    const untrackedHashes: Array<readonly [string, string]> = []
    for (const rel of untrackedFiles) {
      try {
        const oid = await git(path, ['hash-object', '--', rel])
        untrackedHashes.push([rel, oid])
      } catch {
        untrackedHashes.push([rel, 'unreadable'])
      }
    }
    return sha256CanonicalJson({
      head: state.value.head,
      clean: false,
      status: statusOut,
      trackedDiffSha256: sha256Text(trackedDiff.toString('base64')),
      untrackedHashes,
    })
  } catch {
    return null
  }
}

/** 确定性检查允许正常未跟踪产物，但不得拿改过的候选当成原提交。 */
export async function validateProjectCheckCandidate(
  path: string,
  commit: string,
): Promise<Result<null>> {
  const state = await inspectGitWorktree(path, true, 'no')
  if (!state.ok) return state
  return state.value.head === commit && state.value.clean
    ? ok(null)
    : err(makeError('STALE_EVIDENCE', '本地检查改变了候选提交或受 Git 跟踪的文件，不采纳本次结果'))
}

/** 控制层只读源仓库；它不会成为执行器的可写 workspace。 */
export async function inspectRepositorySource(path: string): Promise<Result<TicketWorktreeState>> {
  return inspectGitWorktree(path, false)
}

const VALID_COMMIT_HEX_PREFIX = /^[a-f0-9]{7,40}$/

async function inspectGitWorktree(
  path: string,
  privateGit: boolean,
  untracked: 'normal' | 'no' = 'normal',
): Promise<Result<TicketWorktreeState>> {
  if (!path.startsWith('/'))
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 必须是绝对路径'))
  const link = await lstat(path).catch(() => null)
  if (link === null) return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不存在'))
  if (link.isSymbolicLink())
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不能是符号链接'))
  let canonical: string
  try {
    canonical = await realpath(path)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 无法解析真实路径'))
  }
  let topLevel: string
  let head: string
  let branch: string
  let status: string
  try {
    if (privateGit) await assertPrivateGitDirectory(canonical)
    const [revOut, entries, statusOut] = await Promise.all([
      git(canonical, ['rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD']),
      privateGit ? git(canonical, ['ls-files', '-v', '-z']) : Promise.resolve(''),
      git(canonical, ['status', '--porcelain', `--untracked-files=${untracked}`]),
    ])
    // --abbrev-ref 必须放在最后，否则会对后续修订参数粘滞生效
    const revLines = revOut.split('\n')
    if (revLines.length < 3) throw new Error('git rev-parse 输出不完整')
    branch = (revLines.at(-1) ?? '').trim()
    head = (revLines.at(-2) ?? '').trim()
    topLevel = revLines.slice(0, -2).join('\n').trim()
    if (privateGit && entries.split('\0').some((entry) => /^[a-zS] /.test(entry)))
      return err(
        makeError('WORKSPACE_ERROR', 'ticket worktree 的 index 不能使用隐藏工作区修改的标记'),
      )
    status = statusOut
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `ticket workspace 必须是私有 git 顶层：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  if (topLevel !== canonical)
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 必须是独立 git 顶层'))
  if (!/^[a-f0-9]{40}$/.test(head))
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree HEAD 不是完整 commit SHA'))
  return ok({ path: canonical, head, branch, clean: status === '' })
}

export async function commitExists(path: string, commit: string): Promise<boolean> {
  return (await resolveCommit(path, commit)) !== null
}

/** 读取已落盘提交的完整消息；只用于从事实生成 PR 标题。 */
export async function commitMessage(path: string, commit: string): Promise<string | null> {
  if (!/^[a-f0-9]{7,40}$/.test(commit)) return null
  try {
    return await git(path, ['show', '-s', '--format=%B', commit])
  } catch {
    return null
  }
}

export async function configureWorktreeCommitAuthor(
  path: string,
  author: { readonly name: string; readonly email: string },
): Promise<Result<null>> {
  try {
    await git(path, ['config', 'user.name', author.name])
    await git(path, ['config', 'user.email', author.email])
    return ok(null)
  } catch {
    return err(makeError('WORKSPACE_ERROR', '无法在 ticket worktree 设置 commit_author'))
  }
}

export async function listCommitsInRange(
  path: string,
  base: string,
  head: string,
): Promise<Result<readonly ManagedBranchCommitRecord[]>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(base) || !VALID_COMMIT_HEX_PREFIX.test(head)) {
    return err(makeError('WORKSPACE_ERROR', '读取提交范围的基线或目标 commit 不存在'))
  }
  if (base === head) {
    if (!(await commitExists(path, base))) {
      return err(makeError('WORKSPACE_ERROR', '读取提交范围的基线或目标 commit 不存在'))
    }
    return ok([])
  }
  try {
    const raw = await git(
      path,
      [
        'log',
        '--first-parent',
        '--no-merges',
        '--format=%H%x01%an%x01%ae%x01%s%x01%b%x02',
        `${base}^{commit}..${head}^{commit}`,
      ],
      true,
    )
    const records: ManagedBranchCommitRecord[] = []
    for (const chunk of raw.split('\x02')) {
      const trimmed = chunk.replace(/^\n+/, '')
      if (trimmed === '') continue
      const [sha = '', authorName = '', authorEmail = '', subject = '', body = ''] =
        trimmed.split('\x01')
      if (!/^[a-f0-9]{40}$/.test(sha)) continue
      records.push({
        sha,
        authorName,
        authorEmail,
        subject,
        body: body.trimEnd(),
      })
    }
    return ok(records)
  } catch {
    if (!(await commitExists(path, base)) || !(await commitExists(path, head))) {
      return err(makeError('WORKSPACE_ERROR', '读取提交范围的基线或目标 commit 不存在'))
    }
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket 提交历史'))
  }
}

export interface CommitProvenanceRecord {
  readonly sha: string
  readonly authorName: string
  readonly authorEmail: string
  readonly committerName: string
  readonly committerEmail: string
  readonly authoredAt: string
  readonly committedAt: string
  readonly parentShas: readonly string[]
  readonly subject: string
  readonly body: string
}

export interface ActiveWriterProcessInfo {
  readonly stage_id?: string | null
  readonly attempt?: number | null
  readonly lease_token?: string | null
  readonly control_generation?: number | null
  readonly pid?: number | null
  readonly pgid?: number | null
  readonly host?: string | null
  readonly workspace_path?: string | null
  readonly started_at?: string | null
  readonly exited_confirmed?: boolean | null
  readonly quarantine_required?: boolean | null
}

export type WriterExitConfirmation = 'confirmed_exited' | 'still_running' | 'uncertain_writer'

/**
 * 校验记录的宿主写入进程（PID/PGID/工作区持有者/启动时间戳身份）是否已在本机确认退出，
 * 避免 DB 租约过期或 `setsid()` 逃逸后代仍在写 Git 工作区时误冻结或复用产物。
 */
export async function confirmWriterProcessExited(
  writer: ActiveWriterProcessInfo | null | undefined,
): Promise<WriterExitConfirmation> {
  if (writer === null || writer === undefined) {
    return 'confirmed_exited'
  }
  if (writer.quarantine_required === true) {
    return 'uncertain_writer'
  }
  if (writer.exited_confirmed === true) {
    return 'confirmed_exited'
  }
  const pid =
    typeof writer.pid === 'number' && Number.isSafeInteger(writer.pid) && writer.pid > 0
      ? writer.pid
      : null
  const pgid =
    typeof writer.pgid === 'number' && Number.isSafeInteger(writer.pgid) && writer.pgid > 0
      ? writer.pgid
      : pid
  if (pid === null && pgid === null) {
    return 'uncertain_writer'
  }
  const currentHost = hostname()
  if (typeof writer.host === 'string' && writer.host.trim() !== '' && writer.host !== currentHost) {
    return 'uncertain_writer'
  }
  const probeAlive = (target: number): 'dead' | 'alive' => {
    try {
      process.kill(target, 0)
      return 'alive'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return code === 'ESRCH' ? 'dead' : 'alive'
    }
  }
  const parsedWriterStartMs =
    typeof writer.started_at === 'string' && writer.started_at.trim() !== ''
      ? Date.parse(writer.started_at)
      : Number.NaN
  if (pgid !== null && probeAlive(-pgid) === 'alive') {
    if (Number.isFinite(parsedWriterStartMs) && pid !== null) {
      const id = await probeProcessIdentity(pid)
      const isReusedPid =
        id.alive && id.startedAtMs !== undefined && id.startedAtMs - parsedWriterStartMs > 5_000
      if (!isReusedPid) return 'still_running'
    } else {
      return 'still_running'
    }
  }
  if (pid !== null && probeAlive(pid) === 'alive') {
    if (Number.isFinite(parsedWriterStartMs)) {
      const id = await probeProcessIdentity(pid)
      const isReusedPid =
        id.alive && id.startedAtMs !== undefined && id.startedAtMs - parsedWriterStartMs > 5_000
      if (!isReusedPid) return 'still_running'
    } else {
      return 'still_running'
    }
  }
  if (typeof writer.workspace_path === 'string' && writer.workspace_path.trim() !== '') {
    const holders = await findWorkspaceHoldingPids(writer.workspace_path)
    if (holders.pids.length > 0) {
      return 'still_running'
    }
    if (!holders.supported) {
      return 'uncertain_writer'
    }
  }
  return 'confirmed_exited'
}

export async function getCommitTreeSha(path: string, commit: string): Promise<string | null> {
  if (!/^[a-f0-9]{40}$/.test(commit)) return null
  try {
    const tree = await git(path, ['rev-parse', '--verify', `${commit}^{tree}`])
    return /^[a-f0-9]{40}$/.test(tree) ? tree : null
  } catch {
    return null
  }
}

export async function readWorktreeConfiguredAuthor(
  path: string,
): Promise<{ readonly name: string; readonly email: string } | null> {
  try {
    const [name, email] = await Promise.all([
      git(path, ['config', '--local', '--get', 'user.name']).catch(() => ''),
      git(path, ['config', '--local', '--get', 'user.email']).catch(() => ''),
    ])
    const trimmedName = name.trim()
    const trimmedEmail = email.trim()
    if (trimmedName === '' || trimmedEmail === '') return null
    return { name: trimmedName, email: trimmedEmail }
  } catch {
    return null
  }
}

export async function pinExecuteCheckpointRef(
  path: string,
  taskId: string,
  attempt: number,
  commitSha: string,
): Promise<Result<string>> {
  if (!/^[a-f0-9]{40}$/.test(commitSha)) {
    return err(makeError('WORKSPACE_ERROR', 'checkpoint pin 需要完整的 40 位 SHA'))
  }
  const ref = `refs/keel/checkpoints/${taskId.slice(0, 8)}-a${Math.max(1, Math.trunc(attempt))}`
  try {
    await git(path, ['update-ref', ref, commitSha])
    return ok(ref)
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `无法固定 execute checkpoint ref ${ref}：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}

export async function listCommitsWithProvenance(
  path: string,
  base: string,
  head: string,
): Promise<Result<readonly CommitProvenanceRecord[]>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(base) || !VALID_COMMIT_HEX_PREFIX.test(head)) {
    return err(makeError('WORKSPACE_ERROR', '读取提交来源的基线或目标 commit 不存在'))
  }
  if (base === head) {
    if (!(await commitExists(path, base))) {
      return err(makeError('WORKSPACE_ERROR', '读取提交来源的基线或目标 commit 不存在'))
    }
    return ok([])
  }
  try {
    // 使用 --first-parent 仅遍历本分支主线提交，避免将合入 main 的历史提交误判为本任务产出
    const raw = await git(
      path,
      [
        'log',
        '--first-parent',
        '--reverse',
        '--topo-order',
        '--format=%H%x01%an%x01%ae%x01%cn%x01%ce%x01%aI%x01%cI%x01%P%x01%s%x01%b%x02',
        `${base}^{commit}..${head}^{commit}`,
      ],
      true,
    )
    const records: CommitProvenanceRecord[] = []
    for (const chunk of raw.split('\x02')) {
      const trimmed = chunk.replace(/^\n+/, '')
      if (trimmed === '') continue
      const [
        sha = '',
        authorName = '',
        authorEmail = '',
        committerName = '',
        committerEmail = '',
        authoredAt = '',
        committedAt = '',
        parentsRaw = '',
        subject = '',
        body = '',
      ] = trimmed.split('\x01')
      if (!/^[a-f0-9]{40}$/.test(sha)) continue
      const parentShas = parentsRaw
        .split(/\s+/)
        .map((p) => p.trim())
        .filter((p) => /^[a-f0-9]{40}$/.test(p))
      records.push({
        sha,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
        authoredAt,
        committedAt,
        parentShas,
        subject,
        body: body.trimEnd(),
      })
    }
    return ok(records)
  } catch {
    if (!(await commitExists(path, base)) || !(await commitExists(path, head))) {
      return err(makeError('WORKSPACE_ERROR', '读取提交来源的基线或目标 commit 不存在'))
    }
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket 提交来源历史'))
  }
}

export async function resolveCommit(path: string, commit: string): Promise<string | null> {
  if (!/^[a-f0-9]{7,40}$/.test(commit)) return null
  try {
    const resolved = await git(path, ['rev-parse', '--verify', `${commit}^{commit}`])
    return /^[a-f0-9]{40}$/.test(resolved) ? resolved : null
  } catch {
    return null
  }
}

export async function isAncestor(
  path: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!VALID_COMMIT_HEX_PREFIX.test(ancestor) || !VALID_COMMIT_HEX_PREFIX.test(descendant))
    return false
  try {
    await git(path, [
      'merge-base',
      '--is-ancestor',
      `${ancestor}^{commit}`,
      `${descendant}^{commit}`,
    ])
    return true
  } catch {
    return false
  }
}

/** 从已提交的 commit 对象树读取 `.jstack/config.json` 摘要，避免依赖本地工作树检出状态。 */
export async function committedRepoConfigDigest(path: string, commit: string): Promise<string> {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) return sha256Text('absent')
  try {
    const entry = await git(path, ['ls-tree', commit, '--', '.jstack/config.json'])
    if (entry === '') return sha256Text('absent')
    const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\t\.jstack\/config\.json$/.exec(entry)?.[1]
    if (blob === undefined) return sha256Text('outside-repo-config')
    const length = Number(await git(path, ['cat-file', '-s', blob]))
    if (!Number.isSafeInteger(length) || length > MAX_REPO_CONFIG_BYTES) {
      return sha256Text('oversize-repo-config')
    }
    const bytes = await gitBuffer(path, ['cat-file', 'blob', blob])
    if (bytes.length > MAX_REPO_CONFIG_BYTES) return sha256Text('oversize-repo-config')
    return sha256CanonicalJson({ path: 'jstack/config.json', bytes: bytes.toString('base64') })
  } catch {
    return sha256Text('absent')
  }
}

export function formatWorkflowNodeBranch(workflowId: string, nodeKey: string): string {
  const suffix = nodeKey.replace(/[^A-Za-z0-9._-]/g, '-')
  return `ai/wf-${workflowId.slice(0, 8)}-${suffix}`
}

export async function listLocalAiBranches(worktreePath: string): Promise<readonly string[]> {
  try {
    const out = await git(worktreePath, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads/ai/',
    ])
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('ai/'))
  } catch {
    return []
  }
}

async function localBranchExists(worktreePath: string, branch: string): Promise<boolean> {
  if (!branch.startsWith('ai/')) return false
  try {
    await git(worktreePath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

/**
 * 确定性解析 ticket 绑定的 `ai/*` 分支（#721-35）：
 * 1. 已登记在 `handoff.pull_request.head_branch` / `handoff.head_branch` 的 `ai/*` 分支；
 * 2. 历史阶段记录 `evidence.git.branch` 中最近一次合法的 `ai/*` 分支；
 * 3. 绑定的 workflow 节点分支 `ai/wf-<wf8>-<nodeKey>`（若该本地分支不存在且工作树恰有唯一一条 `refs/heads/ai/*`，优先复用既有唯一分支以兼容独立绑定夹具）；
 * 4. 无 workflow 节点时回查本地唯一 `refs/heads/ai/*` 分支，仍无则回退 `ai/ticket-<task8>`。
 */
export async function resolveExpectedTicketBranchInTx(
  c: {
    query<R = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<{ readonly rows: readonly R[] }>
  },
  task: {
    readonly id: string
    readonly worktree_path: string
    readonly handoff?: unknown
  },
  options: {
    readonly workflowNode?: {
      readonly workflow_id: string
      readonly node_key?: string
    } | null
    readonly stages?: readonly { readonly evidence: unknown }[]
  } = {},
): Promise<string> {
  const handoffObj = objectRecord(task.handoff)
  const prBranch = objectRecord(handoffObj?.pull_request)?.head_branch
  if (typeof prBranch === 'string' && prBranch.startsWith('ai/')) {
    return prBranch
  }
  const handoffBranch = handoffObj?.head_branch
  if (typeof handoffBranch === 'string' && handoffBranch.startsWith('ai/')) {
    return handoffBranch
  }

  if (options.stages !== undefined) {
    for (let idx = options.stages.length - 1; idx >= 0; idx -= 1) {
      const stageBranch = objectRecord(objectRecord(options.stages[idx]?.evidence)?.git)?.branch
      if (typeof stageBranch === 'string' && stageBranch.startsWith('ai/')) {
        return stageBranch
      }
    }
  } else {
    const stageRow = (
      await c.query<{ branch: string | null }>(
        `SELECT evidence->'git'->>'branch' AS branch
         FROM managed_ticket_stage
         WHERE task_id = $1
           AND (evidence->'git'->>'branch') LIKE 'ai/%'
         ORDER BY attempt DESC, started_at DESC
         LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    if (typeof stageRow?.branch === 'string' && stageRow.branch.startsWith('ai/')) {
      return stageRow.branch
    }
  }

  let resolvedWfNode: { readonly workflow_id: string; readonly node_key: string } | null = null
  if (
    options.workflowNode !== undefined &&
    options.workflowNode !== null &&
    typeof options.workflowNode.node_key === 'string' &&
    options.workflowNode.node_key !== ''
  ) {
    resolvedWfNode = {
      workflow_id: options.workflowNode.workflow_id,
      node_key: options.workflowNode.node_key,
    }
  } else if (options.workflowNode !== null) {
    const row = (
      await c.query<{ workflow_id: string; node_key: string }>(
        `SELECT n.workflow_id, n.node_key
         FROM managed_workflow_node n
         LEFT JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.ticket_task_id = $1
         ORDER BY (w.id IS NOT NULL) DESC, n.graph_version DESC
         LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    resolvedWfNode = row ?? null
  }

  const localAiBranches = await listLocalAiBranches(task.worktree_path)
  if (resolvedWfNode !== null) {
    const wfBranch = formatWorkflowNodeBranch(resolvedWfNode.workflow_id, resolvedWfNode.node_key)
    if (await localBranchExists(task.worktree_path, wfBranch)) {
      return wfBranch
    }
    if (localAiBranches.length === 1 && localAiBranches[0] !== undefined) {
      return localAiBranches[0]
    }
    return wfBranch
  }

  if (localAiBranches.length === 1 && localAiBranches[0] !== undefined) {
    return localAiBranches[0]
  }
  return `ai/ticket-${task.id.slice(0, 8)}`
}

/**
 * 当工作树处于 detached `HEAD`（`branch === 'HEAD'`）或偏离绑定 `ai/*` 分支时，
 * 在核验工作树干净度与祖先合法性后无损执行 `git checkout -B <expectedBranch> <targetHeadSha>` 原地归位（#721-35）。
 */
export async function reattachWorktreeToBoundBranch(input: {
  readonly worktreePath: string
  readonly expectedBranch: string
  readonly targetHeadSha: string
  readonly baselineCommit?: string
  readonly expectedInputCommit?: string
  readonly requireClean?: boolean
}): Promise<
  Result<
    TicketWorktreeState & {
      readonly reattached: boolean
      readonly previousBranch: string
    }
  >
> {
  const { worktreePath, expectedBranch, targetHeadSha } = input
  if (!expectedBranch.startsWith('ai/')) {
    return err(makeError('WORKSPACE_ERROR', `绑定分支名 ${expectedBranch} 非法（必须以 ai/ 开头）`))
  }
  if (!VALID_COMMIT_HEX_PREFIX.test(targetHeadSha)) {
    return err(makeError('WORKSPACE_ERROR', `归位目标提交 ${targetHeadSha} 非法`))
  }
  try {
    await git(worktreePath, ['check-ref-format', '--branch', expectedBranch])
  } catch {
    return err(makeError('WORKSPACE_ERROR', `绑定分支名 ${expectedBranch} 不符合 Git 分支格式`))
  }

  const current = await inspectTicketWorktree(worktreePath)
  if (!current.ok) return current
  if (current.value.branch === expectedBranch && current.value.head === targetHeadSha) {
    return ok({
      ...current.value,
      reattached: false,
      previousBranch: current.value.branch,
    })
  }
  if (input.requireClean !== false && !current.value.clean) {
    return ok({
      ...current.value,
      reattached: false,
      previousBranch: current.value.branch,
    })
  }
  if (current.value.head !== targetHeadSha) {
    return ok({
      ...current.value,
      reattached: false,
      previousBranch: current.value.branch,
    })
  }
  if (input.expectedInputCommit !== undefined || input.baselineCommit !== undefined) {
    const matchesExpected =
      input.expectedInputCommit !== undefined && targetHeadSha === input.expectedInputCommit
    const validDescendant =
      input.baselineCommit !== undefined &&
      (await isAncestor(worktreePath, input.baselineCommit, targetHeadSha))
    if (!matchesExpected && !validDescendant) {
      return ok({
        ...current.value,
        reattached: false,
        previousBranch: current.value.branch,
      })
    }
  }

  try {
    await git(worktreePath, ['checkout', '-B', expectedBranch, targetHeadSha])
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `工作树归位分支 ${expectedBranch} 失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  const after = await inspectTicketWorktree(worktreePath)
  if (!after.ok) return after
  return ok({
    ...after.value,
    reattached: after.value.branch === expectedBranch,
    previousBranch: current.value.branch,
  })
}

export async function createTicketRepository(
  repoPath: string,
  path: string,
  branch: string,
  base: string,
  sourceBranch?: string,
  timeoutMs?: number,
): Promise<void> {
  const existedBefore = (await lstat(path).catch(() => null)) !== null
  const effectiveCloneTimeoutMs =
    typeof timeoutMs === 'number' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : resolveGitRemoteTimeoutMs(undefined)
  const localConfigArgs = [
    '-c',
    'user.name=Keel Managed Executor',
    '-c',
    'user.email=keel-managed@invalid',
    '-c',
    'commit.gpgsign=false',
  ]
  const cloneArgs =
    sourceBranch === undefined
      ? ['clone', '--no-local', '--no-checkout', ...localConfigArgs, '--', repoPath, path]
      : [
          'clone',
          '--no-local',
          '--no-checkout',
          '--single-branch',
          '--branch',
          sourceBranch,
          ...localConfigArgs,
          '--',
          repoPath,
          path,
        ]
  // --no-local 走 Git 对象传输，不复制源仓库的硬链接、alternates、配置或 hooks；
  // 指定 sourceBranch 时仅拉取基线引用，避免把同镜像下其他工作流的基线带入副本。
  try {
    await withTrustedGitDirectory((gitDir) =>
      git(gitDir, cloneArgs, false, effectiveCloneTimeoutMs),
    )
    await git(path, ['checkout', '-b', branch, base], false, effectiveCloneTimeoutMs)
  } catch (error) {
    if (!existedBefore) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  }
}

export async function diffDigest(
  path: string,
  baseline: string,
  head: string,
): Promise<Result<string>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(baseline) || !VALID_COMMIT_HEX_PREFIX.test(head))
    return err(makeError('WORKSPACE_ERROR', 'diff 基线或目标 commit 不存在'))
  // 保留历史 utf8 摘要定义；不把整个 diff 堆在内存中，也不对未读完的前缀签发摘要。
  return new Promise((resolve) => {
    const child = spawn(
      'git',
      [
        ...SAFE_GIT_ARGS,
        '-C',
        path,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--binary',
        `${baseline}^{commit}..${head}^{commit}`,
      ],
      {
        env: safeGitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 180_000,
        killSignal: 'SIGKILL',
      },
    )
    const hash = createHash('sha256')
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => hash.update(chunk))
    const failed = () => {
      void Promise.all([commitExists(path, baseline), commitExists(path, head)]).then(
        ([hasBase, hasHead]) =>
          resolve(
            err(
              makeError(
                'WORKSPACE_ERROR',
                !hasBase || !hasHead
                  ? 'diff 基线或目标 commit 不存在'
                  : 'ticket diff 未读完，未生成摘要',
              ),
            ),
          ),
        () => resolve(err(makeError('WORKSPACE_ERROR', 'ticket diff 未读完，未生成摘要'))),
      )
    }
    child.stdout.once('error', () => {
      child.kill('SIGKILL')
      failed()
    })
    child.once('error', failed)
    child.once('close', (code, signal) => {
      if (code === 0 && signal === null) resolve(ok(hash.digest('hex')))
      else failed()
    })
  })
}

export async function changedFiles(
  path: string,
  baseline: string,
  head: string,
): Promise<Result<readonly string[]>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(baseline) || !VALID_COMMIT_HEX_PREFIX.test(head))
    return err(makeError('WORKSPACE_ERROR', 'changed-files 基线或目标 commit 不存在'))
  try {
    const output = await git(path, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--name-only',
      '--no-renames',
      '-z',
      `${baseline}^{commit}..${head}^{commit}`,
    ])
    return ok([...new Set(output.split('\0'))].filter((entry) => entry !== '').sort())
  } catch {
    if (!(await commitExists(path, baseline)) || !(await commitExists(path, head)))
      return err(makeError('WORKSPACE_ERROR', 'changed-files 基线或目标 commit 不存在'))
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket changed files'))
  }
}

/** 列出 `baseline..head` 中新增的文件路径（`--diff-filter=A`），用于拦截 `git add -f` 强行提交被 `.gitignore` 忽略的新文件。 */
export async function addedFilesBetween(
  path: string,
  baseline: string,
  head: string,
): Promise<Result<readonly string[]>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(baseline) || !VALID_COMMIT_HEX_PREFIX.test(head))
    return err(makeError('WORKSPACE_ERROR', 'added-files 基线或目标 commit 不存在'))
  try {
    const output = await git(path, [
      'diff',
      '--diff-filter=A',
      '--no-ext-diff',
      '--no-textconv',
      '--name-only',
      '--no-renames',
      '-z',
      `${baseline}^{commit}..${head}^{commit}`,
    ])
    return ok([...new Set(output.split('\0'))].filter((entry) => entry !== '').sort())
  } catch {
    if (!(await commitExists(path, baseline)) || !(await commitExists(path, head)))
      return err(makeError('WORKSPACE_ERROR', 'added-files 基线或目标 commit 不存在'))
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket 新增文件清单'))
  }
}

/**
 * 读取 baseline 到当前工作树的全部改动路径。
 *
 * `git diff <baseline>` 能看见已提交、已暂存和未暂存的 tracked 文件；
 * 未跟踪文件必须另查 `git ls-files`。超时恢复的 scope 门禁要检查真实现场，
 * 不能只看最后一个 commit，否则新建 WIP 文件会绕过 `scope_paths`。
 */
export async function workingTreeChangedFiles(
  path: string,
  baseline: string,
): Promise<Result<readonly string[]>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(baseline))
    return err(makeError('WORKSPACE_ERROR', 'working-tree changed-files 基线不存在'))
  try {
    const [tracked, untracked] = await Promise.all([
      git(path, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        '--no-renames',
        '-z',
        `${baseline}^{commit}`,
        '--',
      ]),
      git(path, ['ls-files', '--others', '--exclude-standard', '-z']),
    ])
    return ok(
      [...new Set([...tracked.split('\0'), ...untracked.split('\0')])]
        .filter((entry) => entry !== '')
        .sort(),
    )
  } catch {
    if (!(await commitExists(path, baseline)))
      return err(makeError('WORKSPACE_ERROR', 'working-tree changed-files 基线不存在'))
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket working-tree changed files'))
  }
}

function isSensitiveGitControlPath(repoRelPath: string): boolean {
  return repoRelPath === '.git' || repoRelPath.startsWith('.git/')
}

function resolveIntraRepoSymlinkTarget(entryPath: string, rawTarget: string): string | null {
  if (rawTarget === '' || rawTarget.includes('\0') || rawTarget.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(rawTarget) || rawTarget.includes('\\')) return null
  const normalized = posix.normalize(posix.join(posix.dirname(entryPath), rawTarget))
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    isSensitiveGitControlPath(normalized) ||
    !isRelativeScopePath(normalized)
  ) {
    return null
  }
  return normalized
}

/**
 * 校验变更路径的规范性与符号链接安全边界：
 * 1. 拒绝路径穿越（`..`）、绝对路径、空字节及 `.git` 控制目录修改；
 * 2. 检查指定提交树中的 `120000` Git 符号链接及其目标路径，拦截仓外逃逸或指向 `.git` 的链接；
 * 3. 检查工作区磁盘上的实际符号链接组件，并将合法仓内符号链接目标纳入后续 scope / protected_paths 校验集。
 */
export async function inspectChangedPathsSecurity(
  worktreePath: string,
  changedPaths: readonly string[],
  headCommit?: string,
): Promise<
  Result<{
    readonly effectivePaths: readonly string[]
    readonly symlinkTargets: readonly string[]
  }>
> {
  if (changedPaths.length === 0) {
    return ok({ effectivePaths: [], symlinkTargets: [] })
  }
  const effectiveSet = new Set<string>()
  const targetSet = new Set<string>()
  for (const filePath of changedPaths) {
    if (!isRelativeScopePath(filePath) || isSensitiveGitControlPath(filePath)) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `PATH_TRAVERSAL: 检测到非法相对路径或敏感控制目录修改 [${filePath}]`,
        ),
      )
    }
    effectiveSet.add(filePath)
  }

  if (headCommit !== undefined && /^[a-f0-9]{40}$/.test(headCommit)) {
    try {
      const tree = await git(worktreePath, ['ls-tree', '-rz', '--full-tree', headCommit], true)
      const treeSymlinkBlobs = new Map<string, string>()
      const treeSymlinkTargets = new Map<string, string>()
      for (const entry of tree.split('\0')) {
        if (entry === '') continue
        const tab = entry.indexOf('\t')
        if (tab <= 0) continue
        const metadata = entry.slice(0, tab)
        const entryPath = entry.slice(tab + 1)
        const affectsChanged = changedPaths.some(
          (changed) =>
            changed === entryPath ||
            changed.startsWith(`${entryPath}/`) ||
            entryPath.startsWith(`${changed}/`),
        )
        if (/^160000 commit [a-f0-9]{40}$/.test(metadata) && affectsChanged) {
          return err(
            makeError(
              'WORKSPACE_ERROR',
              `SUBMODULE_FORBIDDEN: 检测到非法 Git 子模块（gitlink 160000）改动 [${entryPath}]`,
            ),
          )
        }
        const match = /^120000 blob ([a-f0-9]{40})$/.exec(metadata)
        if (match?.[1] !== undefined) {
          treeSymlinkBlobs.set(entryPath, match[1])
        } else if (
          affectsChanged &&
          changedPaths.includes(entryPath) &&
          !/^100[67]44 blob [a-f0-9]{40}$/.test(metadata)
        ) {
          return err(
            makeError(
              'WORKSPACE_ERROR',
              `UNSUPPORTED_TREE_ENTRY: 提交树包含不受支持的文件模式 [${entryPath}: ${metadata}]`,
            ),
          )
        }
      }
      for (const filePath of changedPaths) {
        if (filePath === '.gitmodules' || filePath.endsWith('/.gitmodules')) {
          return err(
            makeError(
              'WORKSPACE_ERROR',
              `SUBMODULE_FORBIDDEN: 拒绝采纳包含 .gitmodules 的变更 [${filePath}]`,
            ),
          )
        }
      }

      const resolveSymlinkBlob = async (linkPath: string): Promise<string | null> => {
        const cached = treeSymlinkTargets.get(linkPath)
        if (cached !== undefined) return cached
        const blobSha = treeSymlinkBlobs.get(linkPath)
        if (blobSha === undefined) return null
        const rawTarget = await git(worktreePath, ['cat-file', 'blob', blobSha], true)
        const resolved = resolveIntraRepoSymlinkTarget(linkPath, rawTarget)
        if (resolved === null) return null
        treeSymlinkTargets.set(linkPath, resolved)
        return resolved
      }

      // 沿目标提交树内的所有 120000 符号链接做多跳解析，阻断尚未检出前的链式仓外逃逸或循环链接
      for (const filePath of changedPaths) {
        let current = filePath
        const visited = new Set<string>([current])
        for (let hop = 0; hop < 16; hop += 1) {
          const parts = current.split('/')
          let rewritten: string | null = null
          for (let i = 1; i <= parts.length; i += 1) {
            const prefix = parts.slice(0, i).join('/')
            if (!treeSymlinkBlobs.has(prefix)) continue
            const target = await resolveSymlinkBlob(prefix)
            if (target === null) {
              return err(
                makeError(
                  'WORKSPACE_ERROR',
                  `SYMLINK_ESCAPE: 检测到仓外越界或指向 .git 的 Git 符号链接 [${prefix}]`,
                ),
              )
            }
            targetSet.add(target)
            effectiveSet.add(target)
            const suffix = parts.slice(i).join('/')
            rewritten = suffix === '' ? target : `${target}/${suffix}`
            break
          }
          if (rewritten === null) break
          if (visited.has(rewritten)) {
            return err(
              makeError('WORKSPACE_ERROR', `SYMLINK_ESCAPE: 检测到符号链接循环解析 [${filePath}]`),
            )
          }
          if (hop === 15) {
            return err(
              makeError(
                'WORKSPACE_ERROR',
                `SYMLINK_ESCAPE: 符号链接解析超过安全深度上限 [${filePath}]`,
              ),
            )
          }
          visited.add(rewritten)
          effectiveSet.add(rewritten)
          current = rewritten
        }
      }
    } catch (error) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `SYMLINK_ESCAPE: 无法检查提交树符号链接安全性：${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
  }

  let realRoot: string
  try {
    realRoot = await realpath(worktreePath)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'SYMLINK_ESCAPE: 无法解析工作区真实路径'))
  }

  for (const filePath of changedPaths) {
    const parts = filePath.split('/')
    for (let i = 1; i <= parts.length; i += 1) {
      const prefix = parts.slice(0, i).join('/')
      const candidate = join(realRoot, prefix)
      const stat = await lstat(candidate).catch(() => null)
      if (stat === null || !stat.isSymbolicLink()) continue
      const rawTarget = await readlink(candidate).catch(() => null)
      if (rawTarget === null) {
        return err(makeError('WORKSPACE_ERROR', `SYMLINK_ESCAPE: 无法读取符号链接目标 [${prefix}]`))
      }
      const intraPosix = resolveIntraRepoSymlinkTarget(prefix, rawTarget)
      if (intraPosix === null) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `SYMLINK_ESCAPE: 工作区符号链接 [${prefix}] 指向仓外或敏感控制目录`,
          ),
        )
      }
      const resolvedReal = await realpath(candidate).catch(() => null)
      if (resolvedReal !== null) {
        const rel = relative(realRoot, resolvedReal)
        const relPosix = rel.split(sep).join('/')
        if (
          relPosix === '' ||
          relPosix.startsWith('..') ||
          isAbsolute(rel) ||
          isSensitiveGitControlPath(relPosix)
        ) {
          return err(
            makeError(
              'WORKSPACE_ERROR',
              `SYMLINK_ESCAPE: 工作区符号链接 [${prefix}] 真实解析超出工作区根目录`,
            ),
          )
        }
        if (isRelativeScopePath(relPosix)) {
          targetSet.add(relPosix)
          effectiveSet.add(relPosix)
        }
      } else {
        targetSet.add(intraPosix)
        effectiveSet.add(intraPosix)
      }
    }
  }

  return ok({
    effectivePaths: [...effectiveSet].sort(),
    symlinkTargets: [...targetSet].sort(),
  })
}

export interface SnapshotAndResetResult {
  readonly fromHead: string
  readonly toHead: string
  readonly backupRef: string
  readonly backupCommit: string
  readonly hadDirtyWip: boolean
}

function backupRefSlug(nowIso: string): string {
  const compact = nowIso.replace(/[^0-9A-Za-z]/g, '').slice(0, 15) || 'backup'
  const suffix = randomUUID().slice(0, 8)
  return `${compact}-${suffix}`
}

/**
 * 在重置 worktree 到 `expectedInput` 前，先把当前 HEAD 与未提交 WIP（含 untracked）
 * 原子备份到本地 `refs/keel/backups/...`，确保任意清理操作可追溯且可逆。
 */
export async function snapshotAndResetWorktree(
  path: string,
  expectedInput: string,
  taskId: string,
  nowIso: string,
  expectedBranch?: string | null,
): Promise<Result<SnapshotAndResetResult>> {
  if (!(await commitExists(path, expectedInput))) {
    return err(makeError('WORKSPACE_ERROR', `目标基线 commit ${expectedInput} 不存在，拒绝 reset`))
  }
  const before = await inspectTicketWorktree(path)
  if (!before.ok) return before

  let targetBranch =
    typeof expectedBranch === 'string' && expectedBranch.startsWith('ai/') ? expectedBranch : null
  if (targetBranch === null && before.value.branch === 'HEAD') {
    const localAi = await listLocalAiBranches(path)
    if (localAi.length === 1 && localAi[0] !== undefined) {
      targetBranch = localAi[0]
    }
  }

  const fromHead = before.value.head
  const hadDirtyWip = !before.value.clean
  const backupRef = `refs/keel/backups/${taskId.slice(0, 8)}-${backupRefSlug(nowIso)}`
  let backupCommit = fromHead

  if (hadDirtyWip) {
    const tempDir = await mkdtemp(join(tmpdir(), 'keel-backup-idx-'))
    const tempIndex = join(tempDir, 'index')
    try {
      const env = { ...safeGitEnv(), GIT_INDEX_FILE: tempIndex }
      await run('git', [...SAFE_GIT_ARGS, '-C', path, 'read-tree', fromHead], {
        encoding: 'utf8',
        env,
        timeout: 15000,
      })
      await run('git', [...SAFE_GIT_ARGS, '-C', path, 'add', '-A'], {
        encoding: 'utf8',
        env,
        timeout: 15000,
      })
      const tree = (
        await run('git', [...SAFE_GIT_ARGS, '-C', path, 'write-tree'], {
          encoding: 'utf8',
          env,
          timeout: 15000,
        })
      ).stdout.trim()
      backupCommit = (
        await run(
          'git',
          [
            ...SAFE_GIT_ARGS,
            '-C',
            path,
            'commit-tree',
            tree,
            '-p',
            fromHead,
            '-m',
            `keel backup snapshot before reset (${taskId.slice(0, 8)})`,
          ],
          { encoding: 'utf8', env, timeout: 15000 },
        )
      ).stdout.trim()
    } catch (error) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `无法备份脏工作区现场：${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  try {
    await git(path, ['update-ref', backupRef, backupCommit])
    if (
      targetBranch !== null &&
      (before.value.branch === 'HEAD' || before.value.branch !== targetBranch)
    ) {
      await git(path, ['checkout', '--force', '-B', targetBranch, expectedInput])
    } else {
      await git(path, ['reset', '--hard', expectedInput])
    }
    await git(path, ['clean', '-fd'])
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `工作区重置失败（现场已保存至 ${backupRef}）：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }

  const after = await inspectTicketWorktree(path)
  if (!after.ok) return after
  if (
    !after.value.clean ||
    after.value.head !== expectedInput ||
    (targetBranch !== null && after.value.branch !== targetBranch)
  ) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `工作区重置后核验未通过：clean=${String(after.value.clean)}, head=${after.value.head}, expected=${expectedInput}, branch=${after.value.branch}`,
      ),
    )
  }

  return ok({
    fromHead,
    toHead: expectedInput,
    backupRef,
    backupCommit,
    hadDirtyWip,
  })
}

/**
 * 读取基线到目标提交之间的 unified diff（禁止 ext-diff/textconv，超大合法改动触发 buffer 上限时降级空串）。
 */
export async function readUnifiedDiff(
  path: string,
  baseline: string,
  head: string,
  maxBytes = 2 * 1024 * 1024,
): Promise<Result<string>> {
  if (!VALID_COMMIT_HEX_PREFIX.test(baseline) || !VALID_COMMIT_HEX_PREFIX.test(head)) {
    return err(makeError('WORKSPACE_ERROR', 'unified diff 基线或目标 commit 不存在'))
  }
  try {
    const result = await run(
      'git',
      [
        ...SAFE_GIT_ARGS,
        '-C',
        path,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--unified=0',
        `${baseline}^{commit}..${head}^{commit}`,
      ],
      {
        encoding: 'utf8',
        env: safeGitEnv(),
        timeout: 15_000,
        maxBuffer: maxBytes,
      },
    )
    return ok(result.stdout)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ) {
      return ok('')
    }
    if (!(await commitExists(path, baseline)) || !(await commitExists(path, head))) {
      return err(makeError('WORKSPACE_ERROR', 'unified diff 基线或目标 commit 不存在'))
    }
    return err(makeError('WORKSPACE_ERROR', '无法读取 ticket unified diff'))
  }
}

const VALID_HEX_SHA = /^[a-f0-9]{40}$/

/**
 * 计算基线同步后不引入上游合入噪声的局部基线（综合 baseline、merge_sync、merge_sync_conflict、
 * sync-base 与远端目标分支引用经 `git merge-base` 取拓扑最晚共同祖先）。
 */
export async function resolveEffectiveDiffBase(
  worktreePath: string,
  task: { readonly baseline_commit: string; readonly handoff?: unknown },
  headSha: string,
): Promise<string> {
  return resolveTaskEffectiveBaseSha(worktreePath, task, headSha)
}

async function readChronologicalBranchCommitMessages(
  worktreePath: string,
  effectiveBase: string,
  headSha: string,
): Promise<readonly { readonly sha: string; readonly message: string }[]> {
  const parseLogOutput = (
    raw: string,
  ): readonly { readonly sha: string; readonly message: string }[] => {
    const items: Array<{ readonly sha: string; readonly message: string }> = []
    for (const chunk of raw.split('\x1e')) {
      const trimmed = chunk.replace(/^\n+/, '')
      if (trimmed === '') continue
      const sepIdx = trimmed.indexOf('\x00')
      if (sepIdx <= 0) continue
      const sha = trimmed.slice(0, sepIdx).trim()
      const message = trimmed.slice(sepIdx + 1).trim()
      if (VALID_HEX_SHA.test(sha) && message !== '') {
        items.push({ sha, message })
      }
    }
    return items
  }
  const firstParentRaw = await git(
    worktreePath,
    [
      'log',
      '--first-parent',
      '--no-merges',
      '--reverse',
      '--format=%H%x00%B%x1e',
      `${effectiveBase}^{commit}..${headSha}^{commit}`,
    ],
    true,
  ).catch(() => '')
  const firstParentItems = parseLogOutput(firstParentRaw)
  if (firstParentItems.length > 0) return firstParentItems

  const fallbackRaw = await git(
    worktreePath,
    [
      'log',
      '--no-merges',
      '--reverse',
      '--format=%H%x00%B%x1e',
      `${effectiveBase}^{commit}..${headSha}^{commit}`,
    ],
    true,
  ).catch(() => '')
  return parseLogOutput(fallbackRaw)
}

/**
 * 提取分支主业务提交消息（#721-26）：
 * - 当 `effectiveBase..headSha` 区间包含多条非 merge 提交（例如 `execute` 主提交后经历多轮 `verify`/`review` 返工补丁）时，
 *   按时间正序（`--reverse`）优先选取该分支最早符合 Conventional Commits 的主提交，若均非 Conventional Commits 则回退首条非 merge 提交；
 * - 若 `headSha` 为 `merge_sync` 合并提交且区间为空，再回溯 `handoff.merge_sync.execute_commit_sha` 或 `headSha`。
 */
export async function resolveSemanticCommitMessage(
  worktreePath: string,
  headSha: string,
  task: { readonly baseline_commit: string; readonly handoff?: unknown },
): Promise<string | null> {
  if (!VALID_HEX_SHA.test(headSha)) return commitMessage(worktreePath, headSha)
  try {
    const effectiveBase = await resolveEffectiveDiffBase(worktreePath, task, headSha)
    if (VALID_HEX_SHA.test(effectiveBase) && effectiveBase !== headSha) {
      const branchCommits = await readChronologicalBranchCommitMessages(
        worktreePath,
        effectiveBase,
        headSha,
      )
      if (branchCommits.length > 0) {
        const earliestConventional = branchCommits.find((entry) => {
          const subject = (entry.message.split('\n', 1)[0] ?? '').trim()
          return isDefaultConventionalCommitSubject(subject)
        })
        return (earliestConventional ?? branchCommits[0])?.message ?? null
      }
    }
    const revListLine = await git(worktreePath, ['rev-list', '--parents', '-n', '1', headSha])
    const parts = revListLine.trim().split(/\s+/).filter(Boolean)
    const parentCount = Math.max(0, parts.length - 1)
    if (parentCount <= 1) {
      return commitMessage(worktreePath, headSha)
    }
    const sync = objectRecord(objectRecord(task.handoff)?.merge_sync)
    const execSha = typeof sync?.execute_commit_sha === 'string' ? sync.execute_commit_sha : null
    if (
      execSha !== null &&
      VALID_HEX_SHA.test(execSha) &&
      execSha !== headSha &&
      (await isAncestor(worktreePath, execSha, headSha))
    ) {
      const execParents = await git(worktreePath, ['rev-list', '--parents', '-n', '1', execSha])
      if (execParents.trim().split(/\s+/).filter(Boolean).length <= 2) {
        return commitMessage(worktreePath, execSha)
      }
    }
  } catch {
    // 回退到读取 headSha 提交消息
  }
  return commitMessage(worktreePath, headSha)
}

export interface DependencyCommitInput {
  readonly key: string
  readonly commit: string
  readonly sourcePath: string
}

export type ProbeDependencyIntegrationOutcome =
  | {
      readonly kind: 'integrated'
      readonly commit: string
      readonly integrated: readonly { readonly key: string; readonly commit: string }[]
    }
  | {
      readonly kind: 'conflict'
      readonly prefixCommit: string
      readonly firstConflictDepKey: string
      readonly conflictFiles: readonly string[]
      readonly integratedPrefix: readonly { readonly key: string; readonly commit: string }[]
    }

function sanitizeConflictRefSegment(key: string): string {
  return (
    key
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/^\.+|\.+$/g, '')
      .replace(/\.lock$/i, '-lock') || 'dep'
  )
}

export function conflictInputRefName(nodeKey: string): string {
  return `refs/keel/conflict-inputs/${sanitizeConflictRefSegment(nodeKey)}`
}

async function fetchAndVerifyDependencyCommit(
  targetPath: string,
  dep: DependencyCommitInput,
  remoteSlot: number,
): Promise<Result<void>> {
  if (!VALID_HEX_SHA.test(dep.commit)) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `DEPENDENCY_OBJECT_MISSING: 依赖 ${dep.key} 输出 commit 无效：${dep.commit}`,
      ),
    )
  }
  let branchFetchError: string | null = null
  // 先拉取引用分支以确保 Git 2.34 在关闭 allowTipSHA1InWant 时仍可完整获取上游对象
  try {
    await git(targetPath, [
      'fetch',
      '--no-tags',
      dep.sourcePath,
      `+refs/heads/*:refs/remotes/keel-dep-${remoteSlot}/*`,
    ])
  } catch (error) {
    branchFetchError = error instanceof Error ? error.message : String(error)
  }
  if (!(await commitExists(targetPath, dep.commit))) {
    try {
      await git(targetPath, ['fetch', '--no-tags', dep.sourcePath, dep.commit])
    } catch {
      // 若分支引用已成功拉取而指定 SHA 仍无法取回，则属于源仓缺少该提交对象
    }
  }
  if (!(await commitExists(targetPath, dep.commit))) {
    if (branchFetchError !== null) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `DEPENDENCY_FETCH_FAILED: 无法从源工作区获取依赖 ${dep.key} 提交 ${dep.commit}：${branchFetchError}`,
        ),
      )
    }
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `DEPENDENCY_OBJECT_MISSING: 依赖 ${dep.key} 提交 ${dep.commit} 在源仓库不可达`,
      ),
    )
  }
  return ok(undefined)
}

/**
 * 探测并尝试合入多前置依赖产出：
 * - 若可无冲突汇聚，返回集成后的 `integrated` 提交；
 * - 若对象缺失或拉取失败，返回 `WORKSPACE_ERROR`（`DEPENDENCY_OBJECT_MISSING` / `DEPENDENCY_FETCH_FAILED`）；
 * - 若发生确定性内容合并冲突，中止脏合并保持干净前缀提交并收集全部冲突文件路径与全部依赖对象。
 */
export async function probeAndIntegrateDependencyCommits(
  targetPath: string,
  dependencies: readonly DependencyCommitInput[],
): Promise<Result<ProbeDependencyIntegrationOutcome>> {
  const firstDep = dependencies[0]
  if (firstDep === undefined) {
    return err(makeError('SCHEMA_VIOLATION', '依赖集成缺少上游提交'))
  }
  if (!VALID_HEX_SHA.test(firstDep.commit)) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `DEPENDENCY_OBJECT_MISSING: 依赖 ${firstDep.key} 输出 commit 无效：${firstDep.commit}`,
      ),
    )
  }
  if (!(await commitExists(targetPath, firstDep.commit))) {
    const fetchedFirst = await fetchAndVerifyDependencyCommit(targetPath, firstDep, 0)
    if (!fetchedFirst.ok) return fetchedFirst
  }
  const integrated: { readonly key: string; readonly commit: string }[] = [
    { key: firstDep.key, commit: firstDep.commit },
  ]
  try {
    let prefixCommit = await git(targetPath, ['rev-parse', 'HEAD'])
    const conflictFileSet = new Set<string>()
    let firstConflictDepKey: string | null = null

    for (let i = 1; i < dependencies.length; i++) {
      const dep = dependencies[i]
      if (dep === undefined) continue
      const fetched = await fetchAndVerifyDependencyCommit(targetPath, dep, i)
      if (!fetched.ok) return fetched

      if (firstConflictDepKey !== null) {
        if (!(await isAncestor(targetPath, dep.commit, prefixCommit))) {
          try {
            await git(targetPath, [
              'merge',
              '--no-ff',
              '--no-edit',
              '-m',
              `chore(workflow): probe dependency ${dep.key} (${dep.commit.slice(0, 7)})`,
              dep.commit,
            ])
            await git(targetPath, ['reset', '--hard', prefixCommit])
          } catch {
            const conflictRaw = await git(targetPath, [
              'diff',
              '--name-only',
              '--diff-filter=U',
            ]).catch(() => '')
            for (const file of conflictRaw
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean)) {
              conflictFileSet.add(file)
            }
            await git(targetPath, ['merge', '--abort']).catch(() => undefined)
          }
        }
        continue
      }

      if (await isAncestor(targetPath, dep.commit, prefixCommit)) {
        integrated.push({ key: dep.key, commit: dep.commit })
        continue
      }
      try {
        await git(targetPath, [
          'merge',
          '--no-ff',
          '--no-edit',
          '-m',
          `chore(workflow): integrate dependency ${dep.key} (${dep.commit.slice(0, 7)})`,
          dep.commit,
        ])
        prefixCommit = await git(targetPath, ['rev-parse', 'HEAD'])
        integrated.push({ key: dep.key, commit: dep.commit })
      } catch {
        const conflictRaw = await git(targetPath, ['diff', '--name-only', '--diff-filter=U']).catch(
          () => '',
        )
        for (const file of conflictRaw
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)) {
          conflictFileSet.add(file)
        }
        await git(targetPath, ['merge', '--abort']).catch(() => undefined)
        firstConflictDepKey = dep.key
      }
    }

    if (firstConflictDepKey !== null) {
      return ok({
        kind: 'conflict',
        prefixCommit,
        firstConflictDepKey,
        conflictFiles: [...conflictFileSet].sort(),
        integratedPrefix: integrated,
      })
    }
    return ok({ kind: 'integrated', commit: prefixCommit, integrated })
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `DEPENDENCY_FETCH_FAILED: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}

/**
 * 为私有工作区写入冲突修复输入分支引用并提取摘要（仅做只读本地引用管理）。
 */
export async function populateConflictInputRefsAndSummary(
  targetPath: string,
  workflowBaselineCommit: string,
  dependencies: readonly DependencyCommitInput[],
): Promise<
  Result<
    readonly {
      readonly node_key: string
      readonly commit_sha: string
      readonly ref: string
      readonly changed_files: readonly string[]
      readonly diff_stat: string
    }[]
  >
> {
  const inputs: {
    readonly node_key: string
    readonly commit_sha: string
    readonly ref: string
    readonly changed_files: readonly string[]
    readonly diff_stat: string
  }[] = []
  const hasWorkflowBaseline =
    VALID_HEX_SHA.test(workflowBaselineCommit) &&
    (await commitExists(targetPath, workflowBaselineCommit))
  for (let i = 0; i < dependencies.length; i++) {
    const dep = dependencies[i]
    if (dep === undefined) continue
    const fetched = await fetchAndVerifyDependencyCommit(targetPath, dep, i)
    if (!fetched.ok) return fetched
    const ref = conflictInputRefName(dep.key)
    await git(targetPath, ['update-ref', ref, dep.commit])
    const baseRef = hasWorkflowBaseline ? `${workflowBaselineCommit}..${dep.commit}` : dep.commit
    const changed = hasWorkflowBaseline
      ? await changedFiles(targetPath, workflowBaselineCommit, dep.commit).then((r) =>
          r.ok ? r.value.slice(0, 64) : [],
        )
      : []
    const stat = hasWorkflowBaseline
      ? await git(targetPath, ['diff', '--stat', baseRef])
          .then((s) => s.slice(0, 600))
          .catch(() => '')
      : ''
    inputs.push({
      node_key: dep.key,
      commit_sha: dep.commit,
      ref,
      changed_files: changed,
      diff_stat: stat,
    })
  }
  return ok(inputs)
}

/**
 * 为多前置依赖汇聚节点生成确定性集成基线（按 `depends_on` 顺序在隔离工作区执行 `--no-ff` 合并）；
 * 发生行级文件冲突时立即中止合并并返回带冲突文件列表的 `DEPENDENCY_HANDOFF_CONFLICT`。
 */
export async function integrateDependencyCommits(
  targetPath: string,
  dependencies: readonly DependencyCommitInput[],
): Promise<
  Result<{
    readonly commit: string
    readonly integrated: readonly { readonly key: string; readonly commit: string }[]
  }>
> {
  const probed = await probeAndIntegrateDependencyCommits(targetPath, dependencies)
  if (!probed.ok) return probed
  if (probed.value.kind === 'conflict') {
    const filesNote =
      probed.value.conflictFiles.length > 0 ? probed.value.conflictFiles.join(', ') : '未知冲突文件'
    return err(
      makeError(
        'CONFLICT',
        `DEPENDENCY_HANDOFF_CONFLICT: 依赖节点 ${probed.value.firstConflictDepKey} 与当前汇聚基线存在合并冲突（${filesNote}）`,
      ),
    )
  }
  return ok({ commit: probed.value.commit, integrated: probed.value.integrated })
}
