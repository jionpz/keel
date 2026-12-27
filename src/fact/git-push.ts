import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  GitPushGateway,
  GitPushInput,
  GitPushInspectInput,
  GitPushInspectResult,
  GitPushResult,
} from '../contracts/git-push.js'
import {
  resolveGitHttpLowSpeedTimeSeconds,
  resolveGitRemoteTimeoutMs,
} from '../shared/managed-limits.js'
import { withTrustedGitDirectory } from '../shared/trusted-git.js'
import { type MechanicalMergeProofVerdict, proveMechanicalMerge } from './git-merge-proof.js'
import { authEnvFor, gitAuthSecrets, redactSecrets, resolveGitHubToken } from './github-auth.js'
import { parseRemoteUrl } from './github-remote.js'

const run = promisify(execFile)
const BRANCH = /^ai\/[A-Za-z0-9._/-]+$/

function validBranch(branch: string): boolean {
  return (
    BRANCH.test(branch) &&
    branch.length <= 300 &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.startsWith('ai//') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock')
  )
}

function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? homedir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ASKPASS: '/usr/bin/false',
    GIT_ASKPASS_REQUIRE: 'never',
    LANG: 'C',
    LC_ALL: 'C',
  }
}

function effectiveRemoteTimeoutMs(explicitTimeoutMs?: number | null): number {
  if (
    typeof explicitTimeoutMs === 'number' &&
    Number.isSafeInteger(explicitTimeoutMs) &&
    explicitTimeoutMs > 0
  ) {
    return explicitTimeoutMs
  }
  return resolveGitRemoteTimeoutMs(explicitTimeoutMs)
}

function gitEnv(
  remoteUrl: string,
  token: string | undefined,
  timeoutMs?: number,
): NodeJS.ProcessEnv {
  const env = baseEnv()
  const lowSpeedEnv =
    timeoutMs === undefined
      ? {}
      : {
          GIT_HTTP_LOW_SPEED_LIMIT: '1024',
          GIT_HTTP_LOW_SPEED_TIME: String(resolveGitHttpLowSpeedTimeSeconds(timeoutMs)),
        }
  return { ...env, ...lowSpeedEnv, ...authEnvFor(remoteUrl, token, env) }
}

async function gitObjectsPath(worktreePath: string): Promise<string> {
  const { stdout } = await run(
    'git',
    ['-C', worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'],
    { encoding: 'utf8', env: baseEnv(), timeout: 15_000 },
  )
  return stdout.trimEnd()
}

async function transport(
  input: GitPushInspectInput,
  token: string | undefined,
  args: readonly string[],
  push = false,
): Promise<string> {
  // rev-parse 只解析对象库路径，不运行源配置中的传输命令。
  const objects = push ? await gitObjectsPath(input.worktreePath) : undefined
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  return withTrustedGitDirectory(async (gitDir) => {
    const result = await run('git', ['--git-dir', gitDir, ...args], {
      encoding: 'utf8',
      env: {
        ...gitEnv(input.remoteUrl, token, timeoutMs),
        ...(objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects }),
      },
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    })
    return result.stdout
  })
}

function failure(error: unknown, token: string | undefined, fallback: string): Result<never> {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
  const text = redactSecrets(raw, gitAuthSecrets(token)).slice(0, 2000)
  if (/authentication failed|could not read username|terminal prompts disabled/i.test(text))
    return err(makeError('AUTH_FAILED', `git 认证失败：${text}`))
  if (/permission denied|not authorized|access denied/i.test(text))
    return err(makeError('PERMISSION_DENIED', `git 推送被拒绝：${text}`))
  return err(makeError('HARNESS_UNAVAILABLE', `git 命令失败：${text}`))
}

function syncBaseRefFailure(
  error: unknown,
  token: string | undefined,
  context: string,
): Result<never> {
  const raw = error instanceof Error ? error.message : String(error)
  const text = redactSecrets(raw, gitAuthSecrets(token)).slice(0, 2000)
  return err(makeError('HARNESS_UNAVAILABLE', `${context}：${text}`))
}

async function lsRemote(
  input: GitPushInspectInput,
  token: string | undefined,
): Promise<Result<GitPushInspectResult>> {
  if (!validBranch(input.headBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 head 分支：${input.headBranch}`))
  let stdout: string
  try {
    stdout = await transport(input, token, [
      'ls-remote',
      '--heads',
      input.remoteUrl,
      `refs/heads/${input.headBranch}`,
    ])
  } catch (error) {
    return failure(error, token, 'git ls-remote 失败')
  }
  const line = stdout
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.endsWith(`refs/heads/${input.headBranch}`))
  if (line === undefined) return ok({ state: 'absent', headSha: null })
  const sha = line.split(/\s+/)[0] ?? ''
  if (!/^[a-f0-9]{40}$/.test(sha))
    return err(makeError('PROTOCOL_ERROR', `远端分支摘要无效：${sha}`))
  return ok({ state: 'present', headSha: sha })
}

/** 仅在 Git 确认祖先关系或完整历史中的非祖先时返回结论；读不到证据时不允许推送。 */
export async function readLocalGitAncestry(
  worktreePath: string,
  ancestor: string,
  descendant: string,
): Promise<Result<boolean>> {
  const git = (...args: string[]) =>
    run(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', worktreePath, ...args],
      {
        encoding: 'utf8',
        env: { ...baseEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
        timeout: 15_000,
      },
    )
  try {
    await git('merge-base', '--is-ancestor', ancestor, descendant)
    return ok(true)
  } catch (error) {
    const failure = error as { readonly code?: number | string; readonly killed?: boolean }
    if (failure.code === 1) {
      const history = await git('rev-parse', '--is-shallow-repository').catch(() => null)
      if (history?.stdout.trim() === 'false') return ok(false)
    }
    return err(
      makeError(
        'HARNESS_UNAVAILABLE',
        failure.killed === true || failure.code === 'ETIMEDOUT'
          ? 'Git 祖先检查超时，暂未确认快进关系'
          : 'Git 祖先证据不可用，暂未确认快进关系',
      ),
    )
  }
}

export class GitCliPushGateway implements GitPushGateway {
  private readonly fixedToken: string | null | undefined

  constructor(token?: string | null) {
    this.fixedToken = token
  }

  private async tokenFor(remoteUrl: string): Promise<string | undefined> {
    if (this.fixedToken !== undefined) return this.fixedToken ?? undefined
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return undefined
    return resolveGitHubToken(parsed.value.host)
  }

  async inspect(input: GitPushInspectInput): Promise<Result<GitPushInspectResult>> {
    return lsRemote(input, await this.tokenFor(input.remoteUrl))
  }

  async push(input: GitPushInput): Promise<Result<GitPushResult>> {
    if (!/^[a-f0-9]{40}$/.test(input.headSha))
      return err(makeError('SCHEMA_VIOLATION', `head SHA 必须是完整 40 位：${input.headSha}`))
    if (!validBranch(input.headBranch))
      return err(makeError('SCHEMA_VIOLATION', `不允许的 head 分支：${input.headBranch}`))
    const token = await this.tokenFor(input.remoteUrl)
    const before = await lsRemote(input, token)
    if (!before.ok) return before
    if (before.value.state === 'present' && before.value.headSha === input.headSha)
      return ok({ headSha: input.headSha, created: false })
    const created = before.value.state === 'absent'
    if (before.value.state === 'present') {
      const allowedParents = new Set<string>()
      if (input.expectedParentSha !== undefined && /^[a-f0-9]{40}$/.test(input.expectedParentSha)) {
        allowedParents.add(input.expectedParentSha)
      }
      for (const candidate of input.expectedParentShas ?? []) {
        if (/^[a-f0-9]{40}$/.test(candidate)) allowedParents.add(candidate)
      }
      const remoteHead = before.value.headSha
      if (remoteHead === null || !allowedParents.has(remoteHead)) {
        return err(
          makeError(
            'CONFLICT',
            `远端分支 ${input.headBranch} 已存在且指向 ${remoteHead ?? '未知 SHA'}，拒绝覆盖`,
          ),
        )
      }
      const ancestry = await readLocalGitAncestry(input.worktreePath, remoteHead, input.headSha)
      if (!ancestry.ok) return ancestry
      if (!ancestry.value) {
        return err(
          makeError(
            'CONFLICT',
            `本地提交 ${input.headSha} 不是远端提交 ${remoteHead} 的 fast-forward 后代，拒绝覆盖`,
          ),
        )
      }
    }
    try {
      await transport(
        input,
        token,
        ['push', input.remoteUrl, `${input.headSha}:refs/heads/${input.headBranch}`],
        true,
      )
    } catch (error) {
      return failure(error, token, 'git push 失败')
    }
    const after = await lsRemote(input, token)
    if (!after.ok) return after
    if (after.value.state !== 'present' || after.value.headSha !== input.headSha)
      return err(
        makeError(
          'HARNESS_UNAVAILABLE',
          `push 后远端分支 ${input.headBranch} 未指向 ${input.headSha}，结果不确定`,
        ),
      )
    return ok({ headSha: input.headSha, created })
  }
}

export interface MergeBranchSyncInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly token?: string | null
  readonly timeoutMs?: number
  /** 仅在有本地合并副作用时，先让调用方固定这次真正读到的输入。 */
  readonly beforeMerge?: (input: {
    readonly headSha: string
    readonly baseSha: string
  }) => Promise<Result<null>>
}

export type MergeBranchSyncResult =
  | { readonly status: 'up_to_date'; readonly baseSha: string; readonly headSha: string }
  | { readonly status: 'synced'; readonly baseSha: string; readonly headSha: string }
  | {
      readonly status: 'conflict'
      readonly baseSha: string
      readonly conflictFiles: readonly string[]
    }

function validBaseBranch(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 300 &&
    !/[\s~^:?*[\]\\]/.test(branch) &&
    !branch.startsWith('-') &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock') &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.includes('@{')
  )
}

/**
 * 将本地 worktree 分支与远端目标基线同步（用于合并前 branch behind 自愈）。
 * 仅在本地 worktree 执行 fetch + merge，不直接推送远端，保持 Control-Gateway 隔离。
 */
export async function syncTicketBranchWithBase(
  input: MergeBranchSyncInput,
): Promise<Result<MergeBranchSyncResult>> {
  if (!validBranch(input.headBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 head 分支：${input.headBranch}`))
  if (!validBaseBranch(input.baseBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 base 分支：${input.baseBranch}`))

  let token: string | undefined
  if (input.token !== undefined) {
    token = input.token ?? undefined
  } else {
    const parsed = parseRemoteUrl(input.remoteUrl)
    token = parsed.ok ? await resolveGitHubToken(parsed.value.host) : undefined
  }

  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  const env = {
    ...gitEnv(input.remoteUrl, token, timeoutMs),
    GIT_AUTHOR_NAME: 'Keel Managed Gateway',
    GIT_AUTHOR_EMAIL: 'keel-managed@invalid',
    GIT_COMMITTER_NAME: 'Keel Managed Gateway',
    GIT_COMMITTER_EMAIL: 'keel-managed@invalid',
  }

  try {
    await run(
      'git',
      [...safeArgs, 'fetch', '--no-tags', input.remoteUrl, `refs/heads/${input.baseBranch}`],
      { encoding: 'utf8', env, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs },
    )
  } catch (error) {
    return failure(error, token, 'git fetch base 分支失败')
  }

  let baseSha: string
  let currentHead: string
  try {
    baseSha = (
      await run('git', [...safeArgs, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
    currentHead = (
      await run('git', [...safeArgs, 'rev-parse', '--verify', 'HEAD^{commit}'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
  } catch (error) {
    return failure(error, token, '解析同步提交 SHA 失败')
  }
  if (!/^[a-f0-9]{40}$/.test(baseSha) || !/^[a-f0-9]{40}$/.test(currentHead)) {
    return err(makeError('PROTOCOL_ERROR', '同步基线或本地 HEAD 不是完整 40 位 SHA'))
  }
  try {
    await run('git', [...safeArgs, 'update-ref', 'refs/keel/sync-base', baseSha], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
  } catch (error) {
    return syncBaseRefFailure(error, token, '记录同步基线 refs/keel/sync-base 失败')
  }

  try {
    await run('git', [...safeArgs, 'merge-base', '--is-ancestor', baseSha, currentHead], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
    return ok({ status: 'up_to_date', baseSha, headSha: currentHead })
  } catch {
    // baseSha 还不是 HEAD 的祖先，继续尝试非破坏式合并
  }

  if (input.beforeMerge !== undefined) {
    const recorded = await input.beforeMerge({ headSha: currentHead, baseSha })
    if (!recorded.ok) return recorded
  }
  try {
    await run('git', [...safeArgs, 'merge', '--no-edit', '--no-ff', baseSha], {
      encoding: 'utf8',
      env,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    })
    const mergedHead = (
      await run('git', [...safeArgs, 'rev-parse', '--verify', 'HEAD^{commit}'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
    if (!/^[a-f0-9]{40}$/.test(mergedHead)) {
      return err(makeError('PROTOCOL_ERROR', '合并后 HEAD 不是完整 40 位 SHA'))
    }
    return ok({ status: 'synced', baseSha, headSha: mergedHead })
  } catch (error) {
    let conflictFiles: string[] = []
    try {
      const diff = await run('git', [...safeArgs, 'diff', '--name-only', '--diff-filter=U', '-z'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
      conflictFiles = [...new Set(diff.stdout.split('\0'))].filter((entry) => entry !== '').sort()
    } catch {
      conflictFiles = []
    }
    await run('git', [...safeArgs, 'merge', '--abort'], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    }).catch(() => undefined)
    if (conflictFiles.length > 0) {
      return ok({ status: 'conflict', baseSha, conflictFiles })
    }
    return failure(error, token, 'git merge base 分支失败')
  }
}

export interface BranchDriftCommitInfo {
  readonly sha: string
  readonly kind:
    | 'pure_base_merge'
    | 'conflict_base_merge'
    | 'non_pure_base_merge'
    | 'external_code_change'
  readonly authorName: string
  readonly authorEmail: string
  readonly committerName: string
  readonly committerEmail: string
  readonly subject: string
  readonly parentShas: readonly string[]
  readonly syncedBaseSha?: string
  readonly changedFiles: readonly string[]
  readonly mergeProof?: MechanicalMergeProofVerdict
}

export type RemoteBranchDriftInspection =
  | { readonly status: 'remote_absent'; readonly remoteBaseSha: string }
  | {
      readonly status: 'up_to_date'
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
    }
  | {
      readonly status: 'local_ahead'
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
    }
  | {
      readonly status: 'non_fast_forward'
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
    }
  | {
      readonly status: 'unsupported_merge'
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
      readonly detail: string
    }
  | {
      readonly status: 'merge_proof_unknown'
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
      readonly detail: string
      readonly proofCode: string
      readonly retryable: boolean
      readonly commitSha?: string
    }
  | {
      readonly status: 'drifted'
      readonly topology: 'fast_forward' | 'concurrent_pure_base_merge'
      readonly anchorSha: string
      readonly remoteHeadSha: string
      readonly remoteBaseSha: string
      readonly pureBaseOnly: boolean
      readonly latestSyncedBaseSha: string | null
      readonly commits: readonly BranchDriftCommitInfo[]
    }

export interface InspectRemoteBranchDriftInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly localHeadSha: string
  readonly previousPushedHeadSha?: string | null
  readonly token?: string | null
  readonly timeoutMs?: number
}

async function resolveGitRefSha(safeArgs: readonly string[], ref: string): Promise<string | null> {
  try {
    const out = (
      await run('git', [...safeArgs, 'rev-parse', '--verify', `${ref}^{commit}`], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
    return /^[a-f0-9]{40}$/.test(out) ? out : null
  } catch {
    return null
  }
}

async function isGitAncestor(
  safeArgs: readonly string[],
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await run('git', [...safeArgs, 'merge-base', '--is-ancestor', ancestor, descendant], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
    return true
  } catch {
    return false
  }
}

async function gitDiffFiles(
  safeArgs: readonly string[],
  fromSha: string,
  toSha: string,
): Promise<readonly string[]> {
  const out = (
    await run(
      'git',
      [...safeArgs, 'diff', '--name-only', '--no-renames', '-z', `${fromSha}..${toSha}`],
      {
        encoding: 'utf8',
        env: baseEnv(),
        maxBuffer: 8 * 1024 * 1024,
        timeout: 15_000,
      },
    )
  ).stdout
  return [...new Set(out.split('\0'))].filter((entry) => entry !== '').sort()
}

type ClassifyCommitRangeResult =
  | { readonly ok: true; readonly commits: readonly BranchDriftCommitInfo[] }
  | { readonly ok: false; readonly kind: 'unsupported_merge'; readonly detail: string }
  | {
      readonly ok: false
      readonly kind: 'proof_unknown'
      readonly detail: string
      readonly proofCode: string
      readonly retryable: boolean
      readonly commitSha?: string
    }

function classifyRangeUnexpectedGitError(
  error: unknown,
  context: string,
): ClassifyCommitRangeResult {
  const errObj = error as {
    readonly message?: string
    readonly killed?: boolean
    readonly code?: string | number
  }
  const msg = errObj?.message ?? String(error)
  if (errObj?.killed === true || errObj?.code === 'ETIMEDOUT') {
    return {
      ok: false,
      kind: 'proof_unknown',
      proofCode: 'GIT_TIMEOUT',
      retryable: true,
      detail: `${context}超时：${msg.slice(0, 400)}`,
    }
  }
  if (/dubious ownership|safe\.directory/i.test(msg)) {
    return {
      ok: false,
      kind: 'proof_unknown',
      proofCode: 'GIT_CONFIG_OR_OWNERSHIP_ERROR',
      retryable: false,
      detail: `${context}存在仓库所有权配置异常：${msg.slice(0, 400)}`,
    }
  }
  if (/bad object|not a valid object|missing|unknown revision/i.test(msg)) {
    return {
      ok: false,
      kind: 'proof_unknown',
      proofCode: 'GIT_OBJECT_MISSING',
      retryable: false,
      detail: `${context}缺少 Git 对象：${msg.slice(0, 400)}`,
    }
  }
  return {
    ok: false,
    kind: 'proof_unknown',
    proofCode: 'GIT_EXEC_ERROR',
    retryable: true,
    detail: `${context}失败：${msg.slice(0, 400)}`,
  }
}

async function classifyCommitRange(
  safeArgs: readonly string[],
  worktreePath: string,
  anchorSha: string,
  targetHeadSha: string,
  baseRefForExclusion: string | null,
): Promise<ClassifyCommitRangeResult> {
  try {
    const revArgs = [
      ...safeArgs,
      'rev-list',
      '--reverse',
      '--topo-order',
      `${anchorSha}..${targetHeadSha}`,
      ...(baseRefForExclusion === null ? [] : [`^${baseRefForExclusion}`]),
    ]
    const rawList = (
      await run('git', revArgs, {
        encoding: 'utf8',
        env: baseEnv(),
        maxBuffer: 4 * 1024 * 1024,
        timeout: 15_000,
      })
    ).stdout.trim()
    const shas =
      rawList === '' ? [] : rawList.split(/\r?\n/).filter((s) => /^[a-f0-9]{40}$/.test(s))
    const commits: BranchDriftCommitInfo[] = []
    for (const sha of shas) {
      const metaRaw = (
        await run(
          'git',
          [...safeArgs, 'show', '-s', '--format=%P%x01%an%x01%ae%x01%cn%x01%ce%x01%s', sha],
          {
            encoding: 'utf8',
            env: baseEnv(),
            timeout: 15_000,
          },
        )
      ).stdout.replace(/\r?\n$/, '')
      const [
        parentsRaw = '',
        authorName = '',
        authorEmail = '',
        committerName = '',
        committerEmail = '',
        subject = '',
      ] = metaRaw.split('\x01')
      const parentShas = parentsRaw
        .split(/\s+/)
        .map((entry) => entry.trim())
        .filter((entry) => /^[a-f0-9]{40}$/.test(entry))
      if (parentShas.length === 1) {
        const p1 = parentShas[0] as string
        const files = await gitDiffFiles(safeArgs, p1, sha)
        commits.push({
          sha,
          kind: 'external_code_change',
          authorName,
          authorEmail,
          committerName,
          committerEmail,
          subject,
          parentShas,
          changedFiles: files,
        })
        continue
      }
      if (parentShas.length === 2) {
        const [p1, p2] = parentShas as [string, string]
        const secondIsBase =
          baseRefForExclusion !== null && (await isGitAncestor(safeArgs, p2, baseRefForExclusion))
        if (secondIsBase) {
          const proof = await proveMechanicalMerge({
            worktreePath,
            commitSha: sha,
            firstParent: p1,
            secondParent: p2,
          })
          if (proof.status === 'VERIFIED_PURE') {
            commits.push({
              sha,
              kind: 'pure_base_merge',
              authorName,
              authorEmail,
              committerName,
              committerEmail,
              subject,
              parentShas,
              syncedBaseSha: p2,
              changedFiles: [],
              mergeProof: proof,
            })
            continue
          }
          if (proof.status === 'UNKNOWN') {
            return {
              ok: false,
              kind: 'proof_unknown',
              detail: proof.detail,
              proofCode: proof.code,
              retryable: proof.retryable,
              commitSha: sha,
            }
          }
          if (proof.reason === 'conflict_merge') {
            const [filesFromP1, filesFromP2] = await Promise.all([
              gitDiffFiles(safeArgs, p1, sha),
              gitDiffFiles(safeArgs, p2, sha),
            ])
            const p2Set = new Set(filesFromP2)
            const conflictChanged = new Set<string>(proof.extraFiles)
            for (const file of filesFromP1) {
              if (p2Set.has(file)) conflictChanged.add(file)
            }
            commits.push({
              sha,
              kind: 'conflict_base_merge',
              authorName,
              authorEmail,
              committerName,
              committerEmail,
              subject,
              parentShas,
              syncedBaseSha: p2,
              changedFiles: [...conflictChanged].sort(),
              mergeProof: proof,
            })
            continue
          }
          commits.push({
            sha,
            kind: 'non_pure_base_merge',
            authorName,
            authorEmail,
            committerName,
            committerEmail,
            subject,
            parentShas,
            syncedBaseSha: p2,
            changedFiles: proof.extraFiles,
            mergeProof: proof,
          })
          continue
        }
        const files = await gitDiffFiles(safeArgs, p1, sha)
        commits.push({
          sha,
          kind: 'external_code_change',
          authorName,
          authorEmail,
          committerName,
          committerEmail,
          subject,
          parentShas,
          changedFiles: files,
        })
        continue
      }
      return {
        ok: false,
        kind: 'unsupported_merge',
        detail: `提交 ${sha.slice(0, 7)} 拥有 ${parentShas.length} 个父提交，不支持自动核验`,
      }
    }
    return { ok: true, commits }
  } catch (error) {
    return classifyRangeUnexpectedGitError(error, '分析提交区间')
  }
}

/**
 * 非破坏式探查远端分支头变更：仅 fetch 到私有临时 refs（不改动本地 HEAD 或工作区），
 * 区分快进纯基线合并、可信外部提交、并发纯基线合并及非快进改写。
 */
export async function inspectRemoteBranchDrift(
  input: InspectRemoteBranchDriftInput,
): Promise<Result<RemoteBranchDriftInspection>> {
  if (!validBranch(input.headBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 head 分支：${input.headBranch}`))
  if (!validBaseBranch(input.baseBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 base 分支：${input.baseBranch}`))
  if (!/^[a-f0-9]{40}$/.test(input.localHeadSha))
    return err(
      makeError('SCHEMA_VIOLATION', `localHeadSha 必须是 40 位 SHA：${input.localHeadSha}`),
    )

  let token: string | undefined
  if (input.token !== undefined) {
    token = input.token ?? undefined
  } else {
    const parsed = parseRemoteUrl(input.remoteUrl)
    token = parsed.ok ? await resolveGitHubToken(parsed.value.host) : undefined
  }

  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  const env = gitEnv(input.remoteUrl, token, timeoutMs)

  const remoteInspect = await lsRemote(
    {
      worktreePath: input.worktreePath,
      remoteUrl: input.remoteUrl,
      headBranch: input.headBranch,
      timeoutMs,
    },
    token,
  )
  if (!remoteInspect.ok) return remoteInspect

  const refSpecs =
    remoteInspect.value.state === 'present'
      ? [
          `+refs/heads/${input.headBranch}:refs/keel/inspect/remote-head`,
          `+refs/heads/${input.baseBranch}:refs/keel/inspect/remote-base`,
        ]
      : [`+refs/heads/${input.baseBranch}:refs/keel/inspect/remote-base`]
  try {
    await run('git', [...safeArgs, 'fetch', '--no-tags', input.remoteUrl, ...refSpecs], {
      encoding: 'utf8',
      env,
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
    })
  } catch (error) {
    return failure(error, token, 'git fetch 远端分支头失败')
  }

  const remoteBaseSha = await resolveGitRefSha(safeArgs, 'refs/keel/inspect/remote-base')
  if (remoteBaseSha === null) {
    return err(makeError('PROTOCOL_ERROR', '无法解析远端 base 分支 SHA'))
  }
  if (remoteInspect.value.state === 'absent') {
    return ok({ status: 'remote_absent', remoteBaseSha })
  }
  const remoteHeadSha = await resolveGitRefSha(safeArgs, 'refs/keel/inspect/remote-head')
  if (remoteHeadSha === null) {
    return err(makeError('PROTOCOL_ERROR', '无法解析远端 head 分支 SHA'))
  }
  if (remoteHeadSha === input.localHeadSha) {
    return ok({ status: 'up_to_date', remoteHeadSha, remoteBaseSha })
  }

  const fastForward = await isGitAncestor(safeArgs, input.localHeadSha, remoteHeadSha)
  if (fastForward) {
    const classified = await classifyCommitRange(
      safeArgs,
      input.worktreePath,
      input.localHeadSha,
      remoteHeadSha,
      remoteBaseSha,
    )
    if (!classified.ok) {
      if (classified.kind === 'proof_unknown') {
        return ok({
          status: 'merge_proof_unknown',
          remoteHeadSha,
          remoteBaseSha,
          detail: classified.detail,
          proofCode: classified.proofCode,
          retryable: classified.retryable,
          ...(classified.commitSha === undefined ? {} : { commitSha: classified.commitSha }),
        })
      }
      return ok({
        status: 'unsupported_merge',
        remoteHeadSha,
        remoteBaseSha,
        detail: classified.detail,
      })
    }
    let commits = classified.commits
    let latestSyncedBaseSha: string | null = null
    for (const commit of commits) {
      if (commit.syncedBaseSha !== undefined) latestSyncedBaseSha = commit.syncedBaseSha
    }
    if (commits.length === 0 && (await isGitAncestor(safeArgs, remoteHeadSha, remoteBaseSha))) {
      commits = [
        {
          sha: remoteHeadSha,
          kind: 'pure_base_merge',
          authorName: 'base',
          authorEmail: 'base@invalid',
          committerName: 'base',
          committerEmail: 'base@invalid',
          subject: 'fast-forward along base branch',
          parentShas: [input.localHeadSha],
          syncedBaseSha: remoteHeadSha,
          changedFiles: [],
        },
      ]
      latestSyncedBaseSha = remoteHeadSha
    }
    return ok({
      status: 'drifted',
      topology: 'fast_forward',
      anchorSha: input.localHeadSha,
      remoteHeadSha,
      remoteBaseSha,
      pureBaseOnly: commits.every((commit) => commit.kind === 'pure_base_merge'),
      latestSyncedBaseSha,
      commits,
    })
  }

  if (await isGitAncestor(safeArgs, remoteHeadSha, input.localHeadSha)) {
    return ok({ status: 'local_ahead', remoteHeadSha, remoteBaseSha })
  }

  const prev = input.previousPushedHeadSha
  if (
    typeof prev === 'string' &&
    /^[a-f0-9]{40}$/.test(prev) &&
    (await isGitAncestor(safeArgs, prev, input.localHeadSha)) &&
    (await isGitAncestor(safeArgs, prev, remoteHeadSha))
  ) {
    const classified = await classifyCommitRange(
      safeArgs,
      input.worktreePath,
      prev,
      remoteHeadSha,
      remoteBaseSha,
    )
    if (!classified.ok) {
      if (classified.kind === 'proof_unknown') {
        return ok({
          status: 'merge_proof_unknown',
          remoteHeadSha,
          remoteBaseSha,
          detail: classified.detail,
          proofCode: classified.proofCode,
          retryable: classified.retryable,
          ...(classified.commitSha === undefined ? {} : { commitSha: classified.commitSha }),
        })
      }
      return ok({
        status: 'unsupported_merge',
        remoteHeadSha,
        remoteBaseSha,
        detail: classified.detail,
      })
    }
    if (
      classified.commits.length > 0 &&
      classified.commits.every((commit) => commit.kind === 'pure_base_merge')
    ) {
      let latestSyncedBaseSha: string | null = null
      for (const commit of classified.commits) {
        if (commit.syncedBaseSha !== undefined) latestSyncedBaseSha = commit.syncedBaseSha
      }
      return ok({
        status: 'drifted',
        topology: 'concurrent_pure_base_merge',
        anchorSha: prev,
        remoteHeadSha,
        remoteBaseSha,
        pureBaseOnly: true,
        latestSyncedBaseSha,
        commits: classified.commits,
      })
    }
  }

  return ok({ status: 'non_fast_forward', remoteHeadSha, remoteBaseSha })
}

export type LocalBranchDriftInspection =
  | { readonly status: 'up_to_date' }
  | { readonly status: 'non_fast_forward' }
  | { readonly status: 'unsupported_merge'; readonly detail: string }
  | {
      readonly status: 'merge_proof_unknown'
      readonly detail: string
      readonly proofCode: string
      readonly retryable: boolean
      readonly commitSha?: string
    }
  | {
      readonly status: 'drifted'
      readonly anchorSha: string
      readonly headSha: string
      readonly pureBaseOnly: boolean
      readonly latestSyncedBaseSha: string | null
      readonly commits: readonly BranchDriftCommitInfo[]
    }

export interface InspectLocalBranchDriftInput {
  readonly worktreePath: string
  readonly expectedInputSha: string
  readonly localHeadSha: string
  readonly baseBranch: string
  readonly remoteUrl: string
  readonly timeoutMs?: number
}

async function classifyAgainstBoundBase(
  input: InspectLocalBranchDriftInput,
  previousBase: string | null,
): Promise<Result<ClassifyCommitRangeResult>> {
  if (!validBaseBranch(input.baseBranch))
    return err(makeError('SCHEMA_VIOLATION', `不允许的 base 分支：${input.baseBranch}`))
  const remote = parseRemoteUrl(input.remoteUrl)
  const token = remote.ok ? await resolveGitHubToken(remote.value.host) : undefined
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  try {
    const objects = await gitObjectsPath(input.worktreePath)
    return await withTrustedGitDirectory(async (gitDir) => {
      const args = ['--git-dir', gitDir]
      const info = join(gitDir, 'objects', 'info')
      await mkdir(info)
      await writeFile(join(info, 'alternates'), `${JSON.stringify(objects)}\n`)
      // 用已有基线参与 fetch 协商，远端对象和引用都写入临时库。
      if (previousBase !== null) {
        await run('git', [...args, 'update-ref', 'refs/keel/previous-base', previousBase], {
          env: baseEnv(),
          timeout: 15_000,
        })
      }
      const baseRef = 'refs/keel/current-base'
      await run(
        'git',
        [
          ...args,
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--',
          input.remoteUrl,
          `refs/heads/${input.baseBranch}:${baseRef}`,
        ],
        {
          env: {
            ...gitEnv(input.remoteUrl, token, timeoutMs),
            GIT_ALLOW_PROTOCOL: 'http:https:ssh:file',
          },
          timeout: timeoutMs,
        },
      )
      return ok(
        await classifyCommitRange(
          args,
          input.worktreePath,
          input.expectedInputSha,
          input.localHeadSha,
          baseRef,
        ),
      )
    })
  } catch (error) {
    return failure(error, token, '核实绑定仓库的当前基线失败')
  }
}

/** 核对工作树本地分支推进；本地证据未识别出合并来源时，从绑定仓库确认基线。 */
export async function inspectLocalBranchDrift(
  input: InspectLocalBranchDriftInput,
): Promise<Result<LocalBranchDriftInspection>> {
  if (input.expectedInputSha === input.localHeadSha) {
    return ok({ status: 'up_to_date' })
  }
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  if (!(await isGitAncestor(safeArgs, input.expectedInputSha, input.localHeadSha))) {
    return ok({ status: 'non_fast_forward' })
  }
  const syncBaseSha =
    (await resolveGitRefSha(safeArgs, 'refs/keel/sync-base')) ??
    (await resolveGitRefSha(safeArgs, `refs/remotes/origin/${input.baseBranch}`))
  let classified = await classifyCommitRange(
    safeArgs,
    input.worktreePath,
    input.expectedInputSha,
    input.localHeadSha,
    syncBaseSha,
  )
  const unrecognizedMerge = classified.ok
    ? classified.commits.some(
        (commit) => commit.kind === 'external_code_change' && commit.parentShas.length > 1,
      )
    : classified.kind === 'unsupported_merge'
  if (unrecognizedMerge) {
    const confirmed = await classifyAgainstBoundBase(input, syncBaseSha)
    if (!confirmed.ok) return confirmed
    classified = confirmed.value
  }
  if (!classified.ok) {
    if (classified.kind === 'proof_unknown') {
      return ok({
        status: 'merge_proof_unknown',
        detail: classified.detail,
        proofCode: classified.proofCode,
        retryable: classified.retryable,
        ...(classified.commitSha === undefined ? {} : { commitSha: classified.commitSha }),
      })
    }
    return ok({ status: 'unsupported_merge', detail: classified.detail })
  }
  let latestSyncedBaseSha: string | null = null
  for (const commit of classified.commits) {
    if (commit.syncedBaseSha !== undefined) latestSyncedBaseSha = commit.syncedBaseSha
  }
  return ok({
    status: 'drifted',
    anchorSha: input.expectedInputSha,
    headSha: input.localHeadSha,
    pureBaseOnly: classified.commits.every((commit) => commit.kind === 'pure_base_merge'),
    latestSyncedBaseSha,
    commits: classified.commits,
  })
}

export type ApplyVerifiedHeadDriftResult =
  | { readonly status: 'applied'; readonly headSha: string; readonly syncedBaseSha?: string }
  | {
      readonly status: 'merged_concurrent_base'
      readonly headSha: string
      readonly syncedBaseSha: string
    }
  | {
      readonly status: 'conflict'
      readonly conflictFiles: readonly string[]
      readonly syncedBaseSha: string
    }

/**
 * 仅在 Control Plane 完成来源、scope、红线与授权校验后，将已 fetch 到私有引用的远端变更落到本地 worktree。
 */
export async function applyVerifiedHeadDriftToWorktree(input: {
  readonly worktreePath: string
  readonly headBranch: string
  readonly localHeadSha: string
  readonly remoteHeadSha: string
  readonly remoteBaseSha: string
  readonly topology: 'fast_forward' | 'concurrent_pure_base_merge'
  readonly latestSyncedBaseSha: string | null
}): Promise<Result<ApplyVerifiedHeadDriftResult>> {
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  const currentHead = await resolveGitRefSha(safeArgs, 'HEAD')
  if (currentHead !== input.localHeadSha) {
    return err(
      makeError(
        'CONFLICT',
        `应用分支头变更前工作树 HEAD ${currentHead ?? '未知'} 与预期 ${input.localHeadSha} 不一致`,
      ),
    )
  }
  const currentBranch = (
    await run('git', [...safeArgs, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
  ).stdout.trim()
  if (currentBranch !== input.headBranch) {
    return err(
      makeError('CONFLICT', `工作树分支 ${currentBranch} 与预期 ${input.headBranch} 不一致`),
    )
  }
  const dirty = (
    await run('git', [...safeArgs, 'status', '--porcelain', '--untracked-files=normal'], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
  ).stdout.trim()
  if (dirty !== '') {
    return err(makeError('WORKSPACE_ERROR', '工作树存在未提交改动，拒绝覆盖'))
  }

  const effectiveBaseSha = input.latestSyncedBaseSha ?? input.remoteBaseSha
  if (input.topology === 'fast_forward') {
    if (!(await isGitAncestor(safeArgs, input.localHeadSha, input.remoteHeadSha))) {
      return err(makeError('CONFLICT', '远端分支不再是本地分支的 fast-forward 后代'))
    }
    // 先记录基线再推进 HEAD：ref 写入失败时 HEAD 未动，下一轮可正常重试；ff 失败时回滚 ref
    const previousFfSyncBase = await resolveGitRefSha(safeArgs, 'refs/keel/sync-base')
    if (input.latestSyncedBaseSha !== null) {
      try {
        await run(
          'git',
          [...safeArgs, 'update-ref', 'refs/keel/sync-base', input.latestSyncedBaseSha],
          {
            encoding: 'utf8',
            env: baseEnv(),
            timeout: 15_000,
          },
        )
      } catch (error) {
        return syncBaseRefFailure(
          error,
          undefined,
          'fast-forward 前记录同步基线 refs/keel/sync-base 失败',
        )
      }
    }
    try {
      await run('git', [...safeArgs, 'merge', '--ff-only', input.remoteHeadSha], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 30_000,
      })
    } catch (error) {
      if (input.latestSyncedBaseSha !== null) {
        try {
          await run(
            'git',
            previousFfSyncBase === null
              ? [...safeArgs, 'update-ref', '-d', 'refs/keel/sync-base']
              : [...safeArgs, 'update-ref', 'refs/keel/sync-base', previousFfSyncBase],
            { encoding: 'utf8', env: baseEnv(), timeout: 15_000 },
          )
        } catch (rollbackError) {
          const ffText = error instanceof Error ? error.message : String(error)
          return syncBaseRefFailure(
            rollbackError,
            undefined,
            `fast-forward 失败（${ffText.slice(0, 500)}）且回滚 refs/keel/sync-base 失败`,
          )
        }
      }
      return failure(error, undefined, 'fast-forward 本地工作树失败')
    }
    return ok({
      status: 'applied',
      headSha: input.remoteHeadSha,
      ...(input.latestSyncedBaseSha === null ? {} : { syncedBaseSha: input.latestSyncedBaseSha }),
    })
  }

  const env = {
    ...baseEnv(),
    GIT_AUTHOR_NAME: 'Keel Managed Gateway',
    GIT_AUTHOR_EMAIL: 'keel-managed@invalid',
    GIT_COMMITTER_NAME: 'Keel Managed Gateway',
    GIT_COMMITTER_EMAIL: 'keel-managed@invalid',
  }
  // 先记录基线再合并：ref 写入失败时 HEAD 未动；非冲突合并失败时回滚 ref
  const previousSyncBase = await resolveGitRefSha(safeArgs, 'refs/keel/sync-base')
  try {
    await run('git', [...safeArgs, 'update-ref', 'refs/keel/sync-base', effectiveBaseSha], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
  } catch (refError) {
    return syncBaseRefFailure(refError, undefined, '合并并发基线前记录 refs/keel/sync-base 失败')
  }
  try {
    await run('git', [...safeArgs, 'merge', '--no-edit', '--no-ff', input.remoteHeadSha], {
      encoding: 'utf8',
      env,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    })
    const mergedHead = await resolveGitRefSha(safeArgs, 'HEAD')
    if (mergedHead === null) {
      return err(makeError('PROTOCOL_ERROR', '并发基线合并后 HEAD 不是完整 40 位 SHA'))
    }
    return ok({
      status: 'merged_concurrent_base',
      headSha: mergedHead,
      syncedBaseSha: effectiveBaseSha,
    })
  } catch (error) {
    let conflictFiles: string[] = []
    try {
      const diff = await run('git', [...safeArgs, 'diff', '--name-only', '--diff-filter=U', '-z'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
      conflictFiles = [...new Set(diff.stdout.split('\0'))].filter((entry) => entry !== '').sort()
    } catch {
      conflictFiles = []
    }
    await run('git', [...safeArgs, 'merge', '--abort'], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    }).catch(() => undefined)
    if (conflictFiles.length > 0) {
      return ok({ status: 'conflict', conflictFiles, syncedBaseSha: effectiveBaseSha })
    }
    try {
      await run(
        'git',
        previousSyncBase === null
          ? [...safeArgs, 'update-ref', '-d', 'refs/keel/sync-base']
          : [...safeArgs, 'update-ref', 'refs/keel/sync-base', previousSyncBase],
        { encoding: 'utf8', env: baseEnv(), timeout: 15_000 },
      )
    } catch (rollbackError) {
      const mergeText = error instanceof Error ? error.message : String(error)
      return syncBaseRefFailure(
        rollbackError,
        undefined,
        `合并并发基线失败（${mergeText.slice(0, 500)}）且回滚 refs/keel/sync-base 失败`,
      )
    }
    return failure(error, undefined, '合并并发远端基线更新失败')
  }
}

export interface FetchMergedBaseInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly expectedSha: string
  readonly token?: string | null
  readonly timeoutMs?: number
}

/**
 * 将上游合入主分支后的真实 `merge_sha` 连同其基线引用安全拉取至隔离工作区的 `refs/heads/keel-merged-base/*`
 * （确保后续 `createTicketRepository` 使用 `--no-local` 克隆该工作区时可传输完整提交图）。
 */
export async function fetchMergedBaseIntoWorktree(input: FetchMergedBaseInput): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/.test(input.expectedSha)) return false
  const branch = input.baseBranch.trim()
  if (
    branch === '' ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    /[\s~^:?*[\\\0]/.test(branch)
  ) {
    return false
  }
  const safeRefSuffix = branch.replace(/[^A-Za-z0-9._/-]/g, '-')
  let token: string | undefined
  if (input.token !== undefined) {
    token = input.token ?? undefined
  } else if (!input.remoteUrl.startsWith('/') && !input.remoteUrl.startsWith('file://')) {
    const parsed = parseRemoteUrl(input.remoteUrl)
    token = parsed.ok ? await resolveGitHubToken(parsed.value.host) : undefined
  }
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  const env = gitEnv(input.remoteUrl, token, timeoutMs)
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  const targetRef = `refs/heads/keel-merged-base/${safeRefSuffix}`
  try {
    await run(
      'git',
      [...safeArgs, 'fetch', '--no-tags', input.remoteUrl, `+refs/heads/${branch}:${targetRef}`],
      {
        encoding: 'utf8',
        env,
        maxBuffer: 8 * 1024 * 1024,
        timeout: timeoutMs,
      },
    )
    const rev = await run(
      'git',
      [...safeArgs, 'rev-parse', '--verify', `${input.expectedSha}^{commit}`],
      {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 5_000,
      },
    ).catch(() => null)
    if (rev === null) {
      await run('git', [...safeArgs, 'fetch', '--no-tags', input.remoteUrl, input.expectedSha], {
        encoding: 'utf8',
        env,
        maxBuffer: 8 * 1024 * 1024,
        timeout: timeoutMs,
      })
      await run('git', [...safeArgs, 'update-ref', targetRef, input.expectedSha], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 5_000,
      })
    }
    return true
  } catch {
    return false
  }
}

export interface FetchRemotePrHeadForAdoptionInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly localHeadSha: string
  readonly expectedRemoteHeadSha: string
  readonly token?: string | null
  readonly timeoutMs?: number
}

export interface FetchRemotePrHeadForAdoptionResult {
  readonly remoteHeadSha: string
  readonly remoteBaseSha: string
  readonly fastForward: boolean
}

/**
 * 人工显式采纳当前远端 PR head 前的只读预拉取：仅 fetch 到私有临时 ref，
 * 校验远端分支头精确等于操作员确认的 SHA，不修改工作树 HEAD 或索引。
 */
export async function fetchRemotePrHeadForAdoption(
  input: FetchRemotePrHeadForAdoptionInput,
): Promise<Result<FetchRemotePrHeadForAdoptionResult>> {
  if (!validBranch(input.headBranch)) {
    return err(makeError('SCHEMA_VIOLATION', `不允许的 head 分支：${input.headBranch}`))
  }
  if (!validBaseBranch(input.baseBranch)) {
    return err(makeError('SCHEMA_VIOLATION', `不允许的 base 分支：${input.baseBranch}`))
  }
  if (!/^[a-f0-9]{40}$/.test(input.localHeadSha)) {
    return err(
      makeError('SCHEMA_VIOLATION', `localHeadSha 必须是 40 位 SHA：${input.localHeadSha}`),
    )
  }
  if (!/^[a-f0-9]{40}$/.test(input.expectedRemoteHeadSha)) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `expectedRemoteHeadSha 必须是 40 位 SHA：${input.expectedRemoteHeadSha}`,
      ),
    )
  }

  let token: string | undefined
  if (input.token !== undefined) {
    token = input.token ?? undefined
  } else if (!input.remoteUrl.startsWith('/') && !input.remoteUrl.startsWith('file://')) {
    const parsed = parseRemoteUrl(input.remoteUrl)
    const tokenHostKey = parsed.ok
      ? parsed.value.port !== undefined && parsed.value.authority !== undefined
        ? parsed.value.authority
        : parsed.value.host
      : null
    token = tokenHostKey === null ? undefined : await resolveGitHubToken(tokenHostKey)
  }

  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'submodule.recurse=false',
    '-C',
    input.worktreePath,
  ]
  const timeoutMs = effectiveRemoteTimeoutMs(input.timeoutMs)
  const env = {
    ...gitEnv(input.remoteUrl, token, timeoutMs),
    GIT_ALLOW_PROTOCOL: 'http:https:ssh:file',
  }
  const nonce = randomUUID().slice(0, 12)
  const headTempRef = `refs/keel/inspect/adopt-head-${nonce}`
  const baseTempRef = `refs/keel/inspect/adopt-base-${nonce}`

  try {
    try {
      await run(
        'git',
        [
          ...safeArgs,
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--',
          input.remoteUrl,
          `+refs/heads/${input.headBranch}:${headTempRef}`,
          `+refs/heads/${input.baseBranch}:${baseTempRef}`,
        ],
        {
          encoding: 'utf8',
          env,
          maxBuffer: 8 * 1024 * 1024,
          timeout: timeoutMs,
        },
      )
    } catch (error) {
      return failure(error, token, 'git fetch 远端 PR 分支头失败')
    }

    const remoteBaseSha = await resolveGitRefSha(safeArgs, baseTempRef)
    if (remoteBaseSha === null) {
      return err(makeError('PROTOCOL_ERROR', '无法解析远端 base 分支 SHA'))
    }
    const remoteHeadSha = await resolveGitRefSha(safeArgs, headTempRef)
    if (remoteHeadSha === null) {
      return err(makeError('PROTOCOL_ERROR', '无法解析远端 PR head 分支 SHA'))
    }
    if (remoteHeadSha !== input.expectedRemoteHeadSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `远端分支 ${input.headBranch} 当前提交 (${remoteHeadSha.slice(0, 8)}) 与请求采纳的 (${input.expectedRemoteHeadSha.slice(0, 8)}) 不一致，请刷新后重试`,
        ),
      )
    }
    const fastForward = await isGitAncestor(safeArgs, input.localHeadSha, remoteHeadSha)
    return ok({ remoteHeadSha, remoteBaseSha, fastForward })
  } finally {
    await run('git', [...safeArgs, 'update-ref', '-d', headTempRef], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 5_000,
    }).catch(() => undefined)
    await run('git', [...safeArgs, 'update-ref', '-d', baseTempRef], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 5_000,
    }).catch(() => undefined)
  }
}

export interface ApplyHumanConfirmedPrHeadInput {
  readonly worktreePath: string
  readonly headBranch: string
  readonly localHeadSha: string
  readonly targetHeadSha: string
  readonly fastForward: boolean
  readonly backupTag: string
}

export interface ApplyHumanConfirmedPrHeadResult {
  readonly headSha: string
  readonly backupRef: string
  readonly fastForward: boolean
}

/**
 * 人工显式确认「采纳当前 PR head 继续」并通过路径安全校验后，
 * 先写入唯一本地备份 ref 保留原提交历史，再将干净工作树推进或切换至已核实的远端 PR head。
 */
export async function applyHumanConfirmedPrHeadToWorktree(
  input: ApplyHumanConfirmedPrHeadInput,
): Promise<Result<ApplyHumanConfirmedPrHeadResult>> {
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'submodule.recurse=false',
    '-C',
    input.worktreePath,
  ]
  const currentHead = await resolveGitRefSha(safeArgs, 'HEAD')
  if (currentHead !== input.localHeadSha) {
    return err(
      makeError(
        'CONFLICT',
        `采纳远端 PR head 前工作树 HEAD (${currentHead ?? '未知'}) 与预期 (${input.localHeadSha}) 不一致`,
      ),
    )
  }
  let currentBranch: string
  let dirty: string
  try {
    currentBranch = (
      await run('git', [...safeArgs, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
    dirty = (
      await run('git', [...safeArgs, 'status', '--porcelain', '--untracked-files=normal'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
  } catch (error) {
    return failure(error, undefined, '检查本地工作树状态失败')
  }
  if (currentBranch !== input.headBranch) {
    return err(
      makeError('CONFLICT', `工作树分支 ${currentBranch} 与预期 ${input.headBranch} 不一致`),
    )
  }
  if (dirty !== '') {
    return err(makeError('WORKSPACE_ERROR', '本地工作树存在未提交改动，拒绝覆盖以采纳远端 PR head'))
  }

  const safeTag = input.backupTag.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48) || 'head'
  const uniqueSuffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const backupRef = `refs/keel-backup/adopt-head-${safeTag}-${uniqueSuffix}`
  try {
    await run('git', [...safeArgs, 'update-ref', backupRef, input.localHeadSha], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 15_000,
    })
  } catch (error) {
    return failure(error, undefined, '采纳远端 PR head 前写入本地备份引用失败')
  }

  if (input.localHeadSha === input.targetHeadSha) {
    return ok({ headSha: input.targetHeadSha, backupRef, fastForward: true })
  }

  try {
    if (input.fastForward) {
      await run('git', [...safeArgs, 'merge', '--ff-only', input.targetHeadSha], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 30_000,
      })
    } else {
      await run('git', [...safeArgs, 'reset', '--hard', input.targetHeadSha], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 30_000,
      })
    }
  } catch (error) {
    return failure(error, undefined, '将本地工作树同步至远端 PR head 失败')
  }

  const updatedHead = await resolveGitRefSha(safeArgs, 'HEAD')
  if (updatedHead !== input.targetHeadSha) {
    return err(
      makeError(
        'PROTOCOL_ERROR',
        `同步后工作树 HEAD (${updatedHead ?? '未知'}) 与目标 ${input.targetHeadSha} 不一致`,
      ),
    )
  }
  return ok({ headSha: updatedHead, backupRef, fastForward: input.fastForward })
}

/**
 * 数据库事务落盘失败或回滚时，尽力将已移动的工作树 HEAD 恢复至变更前提交，避免磁盘与数据库分裂。
 */
export async function rollbackWorktreeHeadToSha(input: {
  readonly worktreePath: string
  readonly headBranch: string
  readonly rollbackSha: string
}): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/.test(input.rollbackSha)) return false
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'submodule.recurse=false',
    '-C',
    input.worktreePath,
  ]
  try {
    const branch = (
      await run('git', [...safeArgs, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
        env: baseEnv(),
        timeout: 15_000,
      })
    ).stdout.trim()
    if (branch !== input.headBranch) return false
    await run('git', [...safeArgs, 'reset', '--hard', input.rollbackSha], {
      encoding: 'utf8',
      env: baseEnv(),
      timeout: 30_000,
    })
    return (await resolveGitRefSha(safeArgs, 'HEAD')) === input.rollbackSha
  } catch {
    return false
  }
}
