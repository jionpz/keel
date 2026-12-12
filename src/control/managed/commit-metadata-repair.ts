/** 本地未推送工作区提交元数据的确定性规范化修复（作者/标题格式化，零文件树变更）。 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import {
  type ManagedBranchCommitRecord,
  normalizeCommitSubjectForPolicy,
  parseAuthorIdentity,
  type RepoCommitPolicy,
  validateManagedCommitList,
} from '../../shared/commit-policy.js'
import { changedFiles, getCommitTreeSha, listCommitsInRange } from './ticket-workspace.js'

const run = promisify(execFile)
const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const

function safeGitEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  }
}

async function gitCmd(
  worktreePath: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<string> {
  const result = await run('git', [...SAFE_GIT_ARGS, '-C', worktreePath, ...args], {
    encoding: 'utf8',
    env: safeGitEnv(extraEnv),
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15_000,
  })
  return result.stdout.trim()
}

export type CommitMetadataRepairResult =
  | { readonly repaired: false; readonly reason: string }
  | {
      readonly repaired: true
      readonly previousHeadSha: string
      readonly newHeadSha: string
      readonly treeSha: string
      readonly repairs: readonly string[]
    }

/**
 * 仅在明确启用高自治且每条线性提交的作者与标题都能按仓库规范唯一确定修复时，
 * 通过 `git commit-tree` 保留精确内容树摘要重放提交元数据；若存在 merge 提交、标题无法唯一推断或规则矛盾，原样返回未修复。
 */
export async function tryAutoNormalizeBranchCommitsMetadata(input: {
  readonly worktreePath: string
  readonly baseCommit: string
  readonly headCommit: string
  readonly policy: RepoCommitPolicy
  readonly commits: readonly ManagedBranchCommitRecord[]
  readonly defaultScope?: string | null
}): Promise<Result<CommitMetadataRepairResult>> {
  const { worktreePath, baseCommit, headCommit, policy, commits, defaultScope } = input
  if (commits.length === 0) {
    return ok({ repaired: false, reason: 'no_commits_in_range' })
  }

  const merges = await gitCmd(worktreePath, [
    'rev-list',
    '--merges',
    `${baseCommit}..${headCommit}`,
  ])
  if (merges !== '') {
    return ok({ repaired: false, reason: 'merge_commits_not_rewritable' })
  }
  const orderedRaw = await gitCmd(worktreePath, [
    'rev-list',
    '--reverse',
    `${baseCommit}..${headCommit}`,
  ])
  const orderedShas = orderedRaw.split(/\r?\n/).filter((line) => /^[a-f0-9]{40}$/.test(line))
  if (orderedShas.length === 0 || orderedShas.length !== commits.length) {
    return ok({ repaired: false, reason: 'unexpected_commit_chain_shape' })
  }

  const bySha = new Map(commits.map((c) => [c.sha, c]))
  const expectedAuthor =
    policy.commit_author !== undefined ? parseAuthorIdentity(policy.commit_author) : null
  if (policy.commit_author !== undefined && expectedAuthor === null) {
    return ok({ repaired: false, reason: 'invalid_configured_commit_author' })
  }

  const expectedTreeSha = await getCommitTreeSha(worktreePath, headCommit)
  if (expectedTreeSha === null) {
    return err(makeError('WORKSPACE_ERROR', '无法读取自动修复前的 Git 树摘要'))
  }

  const repairs: string[] = []
  const plannedCommits: {
    readonly sha: string
    readonly treeSha: string
    readonly authorName: string
    readonly authorEmail: string
    readonly authorDate: string
    readonly message: string
  }[] = []

  for (const sha of orderedShas) {
    const record = bySha.get(sha)
    if (record === undefined) {
      return ok({ repaired: false, reason: 'missing_commit_record' })
    }
    const commitFiles = await changedFiles(worktreePath, `${sha}^`, sha).catch(() =>
      changedFiles(worktreePath, baseCommit, sha),
    )
    const normalizedSubject = normalizeCommitSubjectForPolicy(policy, record.subject, {
      ...(defaultScope === undefined ? {} : { defaultScope }),
      ...(commitFiles.ok ? { changedFiles: commitFiles.value } : {}),
    })
    if (!normalizedSubject.ok) {
      return ok({ repaired: false, reason: normalizedSubject.error.detail })
    }

    const nextAuthorName = expectedAuthor?.name ?? record.authorName
    const nextAuthorEmail = expectedAuthor?.email ?? record.authorEmail
    if (nextAuthorName !== record.authorName || nextAuthorEmail !== record.authorEmail) {
      repairs.push(`author(${sha.slice(0, 7)})`)
    }
    if (normalizedSubject.value.changed) {
      repairs.push(`subject(${sha.slice(0, 7)})`)
    }

    const commitTreeSha = await getCommitTreeSha(worktreePath, sha)
    if (commitTreeSha === null) {
      return err(makeError('WORKSPACE_ERROR', `无法读取提交 ${sha.slice(0, 7)} 的树摘要`))
    }
    const authorDate = await gitCmd(worktreePath, ['show', '-s', '--format=%aI', sha])
    const body = record.body.trim()
    const message =
      body === ''
        ? normalizedSubject.value.subject
        : `${normalizedSubject.value.subject}\n\n${body}`

    plannedCommits.push({
      sha,
      treeSha: commitTreeSha,
      authorName: nextAuthorName,
      authorEmail: nextAuthorEmail,
      authorDate: authorDate || new Date().toISOString(),
      message,
    })
  }

  if (repairs.length === 0) {
    return ok({ repaired: false, reason: 'no_deterministic_changes_needed' })
  }

  try {
    let parentSha = baseCommit
    for (const plan of plannedCommits) {
      const created = await run(
        'git',
        [
          ...SAFE_GIT_ARGS,
          '-C',
          worktreePath,
          'commit-tree',
          plan.treeSha,
          '-p',
          parentSha,
          '-m',
          plan.message,
        ],
        {
          encoding: 'utf8',
          env: safeGitEnv({
            GIT_AUTHOR_NAME: plan.authorName,
            GIT_AUTHOR_EMAIL: plan.authorEmail,
            GIT_AUTHOR_DATE: plan.authorDate,
            GIT_COMMITTER_NAME: plan.authorName,
            GIT_COMMITTER_EMAIL: plan.authorEmail,
            GIT_COMMITTER_DATE: plan.authorDate,
          }),
          maxBuffer: 4 * 1024 * 1024,
          timeout: 15_000,
        },
      )
      parentSha = created.stdout.trim()
    }
    const newHeadSha = parentSha
    const afterTreeSha = await getCommitTreeSha(worktreePath, newHeadSha)
    if (afterTreeSha !== expectedTreeSha) {
      return err(makeError('WORKSPACE_ERROR', '提交元数据重放后树摘要发生变化，已中止并保留原提交'))
    }
    await gitCmd(worktreePath, ['reset', '--hard', newHeadSha])
    const reloaded = await listCommitsInRange(worktreePath, baseCommit, newHeadSha)
    if (!reloaded.ok) {
      await gitCmd(worktreePath, ['reset', '--hard', headCommit]).catch(() => '')
      return reloaded
    }
    const verified = validateManagedCommitList(policy, reloaded.value)
    if (!verified.ok) {
      await gitCmd(worktreePath, ['reset', '--hard', headCommit]).catch(() => '')
      return ok({ repaired: false, reason: verified.error.detail })
    }
    return ok({
      repaired: true,
      previousHeadSha: headCommit,
      newHeadSha,
      treeSha: afterTreeSha,
      repairs,
    })
  } catch (error) {
    await gitCmd(worktreePath, ['reset', '--hard', headCommit]).catch(() => '')
    const detail = error instanceof Error ? error.message : String(error)
    return err(makeError('WORKSPACE_ERROR', `提交元数据重放失败，已回滚原提交：${detail}`))
  }
}
