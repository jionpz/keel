import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  GitPushGateway,
  GitPushInput,
  GitPushInspectInput,
  GitPushInspectResult,
  GitPushResult,
} from '../contracts/git-push.js'
import { withTrustedGitDirectory } from '../shared/trusted-git.js'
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

function gitEnv(remoteUrl: string, token: string | undefined): NodeJS.ProcessEnv {
  const env = baseEnv()
  return { ...env, ...authEnvFor(remoteUrl, token, env) }
}

async function transport(
  input: GitPushInspectInput,
  token: string | undefined,
  args: readonly string[],
  push = false,
): Promise<string> {
  // rev-parse 只解析对象库路径，不运行源配置中的传输命令。
  const objects = push
    ? (
        await run(
          'git',
          [
            '-C',
            input.worktreePath,
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'objects',
          ],
          { encoding: 'utf8', env: baseEnv(), timeout: 15_000 },
        )
      ).stdout.trim()
    : undefined
  return withTrustedGitDirectory(async (gitDir) => {
    const result = await run('git', ['--git-dir', gitDir, ...args], {
      encoding: 'utf8',
      env: {
        ...gitEnv(input.remoteUrl, token),
        ...(objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects }),
      },
      maxBuffer: 8 * 1024 * 1024,
      timeout: push ? 120_000 : 60_000,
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
      const expectedParent = input.expectedParentSha
      if (
        expectedParent === undefined ||
        !/^[a-f0-9]{40}$/.test(expectedParent) ||
        before.value.headSha !== expectedParent
      ) {
        return err(
          makeError(
            'CONFLICT',
            `远端分支 ${input.headBranch} 已存在且指向 ${before.value.headSha ?? '未知 SHA'}，拒绝覆盖`,
          ),
        )
      }
      try {
        await run(
          'git',
          ['-C', input.worktreePath, 'merge-base', '--is-ancestor', expectedParent, input.headSha],
          { encoding: 'utf8', env: baseEnv(), timeout: 15_000 },
        )
      } catch {
        return err(
          makeError(
            'CONFLICT',
            `本地提交 ${input.headSha} 不是远端提交 ${expectedParent} 的 fast-forward 后代，拒绝覆盖`,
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
  const env = {
    ...gitEnv(input.remoteUrl, token),
    GIT_AUTHOR_NAME: 'Keel Managed Gateway',
    GIT_AUTHOR_EMAIL: 'keel-managed@invalid',
    GIT_COMMITTER_NAME: 'Keel Managed Gateway',
    GIT_COMMITTER_EMAIL: 'keel-managed@invalid',
  }

  try {
    await run(
      'git',
      [...safeArgs, 'fetch', '--no-tags', input.remoteUrl, `refs/heads/${input.baseBranch}`],
      { encoding: 'utf8', env, maxBuffer: 8 * 1024 * 1024, timeout: 60_000 },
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
  await run('git', [...safeArgs, 'update-ref', 'refs/keel/sync-base', baseSha], {
    encoding: 'utf8',
    env: baseEnv(),
    timeout: 15_000,
  }).catch(() => undefined)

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

  try {
    await run('git', [...safeArgs, 'merge', '--no-edit', '--no-ff', 'FETCH_HEAD'], {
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
