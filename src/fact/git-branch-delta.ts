/**
 * 有效分支净改动（Effective Branch Delta）计算原语（Fact Plane）。
 *
 * 设计目的（第一性原理）：
 * - 一个 PR 或任务分支真正引入的改动，是相对于当前合并基准（`merge-base`）沿 `--first-parent`
 *   推进的分支自有净差集，而不是相对于创建分支时冻结的 `task.baseline_commit` 的两点 diff；
 * - 当分支合入了更新的 `main`（纯机械合并或冲突解决合并）时：
 *   - 纯机械合并（`proveMechanicalMerge` → `VERIFIED_PURE`）贡献空文件集合与空 unified diff；
 *   - 冲突解决/非纯合并（`VERIFIED_NOT_PURE`）仅贡献 `proof.extraFiles` 及冲突解决块
 *     （相对计算合成树的差集 `computedTreeSha..actualTreeSha`，若缺合成树则取两父提交各自独有改动的交集文件）；
 *   - 证明不可用（`UNKNOWN`）如实返回错误（可重试），绝不伪造空改动也不误判红线。
 * - 全部 Git 调用兼容 Git 2.34.1（Ubuntu 22.04 官方源），不依赖 Git 2.38+ 独有选项。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { proveMechanicalMerge } from './git-merge-proof.js'

const run = promisify(execFile)
const VALID_HEX_SHA = /^[a-f0-9]{40}$/
const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_DIFF_MAX_BYTES = 2 * 1024 * 1024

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

async function gitStdout(
  worktreePath: string,
  args: readonly string[],
  opts?: { readonly preserveOutput?: boolean; readonly maxBuffer?: number },
): Promise<string> {
  const result = await run('git', [...SAFE_GIT_ARGS, '-C', worktreePath, ...args], {
    encoding: 'utf8',
    env: safeGitEnv(),
    maxBuffer: opts?.maxBuffer ?? DEFAULT_MAX_BUFFER,
    timeout: DEFAULT_TIMEOUT_MS,
  })
  return opts?.preserveOutput === true || args.includes('-z') ? result.stdout : result.stdout.trim()
}

async function commitExistsInRepo(worktreePath: string, refOrSha: string): Promise<string | null> {
  const trimmed = refOrSha.trim()
  if (trimmed === '') return null
  try {
    const resolved = await gitStdout(worktreePath, ['rev-parse', '--verify', `${trimmed}^{commit}`])
    return VALID_HEX_SHA.test(resolved) ? resolved : null
  } catch {
    return null
  }
}

async function isAncestorCommit(
  worktreePath: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!VALID_HEX_SHA.test(ancestor) || !VALID_HEX_SHA.test(descendant)) return false
  if (ancestor === descendant) return true
  try {
    await gitStdout(worktreePath, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

async function gitMergeBase(worktreePath: string, a: string, b: string): Promise<string | null> {
  try {
    const out = await gitStdout(worktreePath, ['merge-base', a, b])
    return VALID_HEX_SHA.test(out) ? out : null
  } catch {
    return null
  }
}

/** 批量解析引用到提交 SHA，缺失的引用不会输出且退出码为 0（1 次子进程替代 N 次 rev-parse）。 */
async function resolveRefsInRepo(
  worktreePath: string,
  refs: readonly string[],
): Promise<readonly string[]> {
  if (refs.length === 0) return []
  try {
    const out = await gitStdout(worktreePath, [
      'for-each-ref',
      '--format=%(*objectname) %(objectname)',
      '--',
      ...refs,
    ])
    const shas: string[] = []
    for (const line of out.split('\n')) {
      const sha = line
        .trim()
        .split(/\s+/)
        .find((token) => VALID_HEX_SHA.test(token))
      if (sha !== undefined) shas.push(sha)
    }
    return shas
  } catch {
    return []
  }
}

export interface ResolveEffectiveBaseShaInput {
  readonly worktreePath: string
  /** 任务创建时固定的不可变基线（兜底）。 */
  readonly baselineCommit: string
  /** 目标提交（通常为分支 HEAD）。 */
  readonly headSha: string
  /** 候选基线提交 SHA（如 handoff.merge_sync.base_sha、merge_sync_conflict.base_sha、candidate.base_sha、livePrBaseSha）。 */
  readonly candidateBaseShas?: readonly (string | null | undefined)[]
  /** 候选目标分支引用（如 refs/keel/sync-base、refs/remotes/origin/main）。 */
  readonly targetBranchRefs?: readonly (string | null | undefined)[]
}

/**
 * 从冻结基线、同步记录、远端基线引用与实时 PR 基线中，经真实 `git merge-base`
 * 选取与 `headSha` 的拓扑最晚（最接近 `headSha`）共同祖先作为有效对比基线。
 */
export async function resolveEffectiveBaseSha(
  input: ResolveEffectiveBaseShaInput,
): Promise<string> {
  const { worktreePath, baselineCommit, headSha } = input
  if (!VALID_HEX_SHA.test(headSha)) return baselineCommit

  const uniqueRefs: string[] = []
  const seenRefs = new Set<string>()
  for (const rawRef of input.targetBranchRefs ?? []) {
    if (typeof rawRef !== 'string') continue
    const ref = rawRef.trim()
    if (ref === '' || ref.startsWith('-') || seenRefs.has(ref)) continue
    seenRefs.add(ref)
    uniqueRefs.push(ref)
  }

  const baselineValid = VALID_HEX_SHA.test(baselineCommit)
  const baselineIsHead = baselineValid && baselineCommit === headSha
  const [resolvedRefShas, baselineProbe] = await Promise.all([
    resolveRefsInRepo(worktreePath, uniqueRefs),
    baselineValid
      ? baselineIsHead
        ? commitExistsInRepo(worktreePath, headSha)
        : gitMergeBase(worktreePath, `${baselineCommit}^{commit}`, `${headSha}^{commit}`)
      : Promise.resolve(null),
  ])

  const ancestors = new Set<string>()
  if (baselineValid) {
    if (baselineIsHead) {
      if (baselineProbe === null) return baselineCommit
      ancestors.add(baselineCommit)
    } else if (baselineProbe !== null) {
      if (baselineProbe === baselineCommit) ancestors.add(baselineCommit)
    } else {
      if ((await commitExistsInRepo(worktreePath, headSha)) === null) return baselineCommit
    }
  } else if ((await commitExistsInRepo(worktreePath, headSha)) === null) {
    return baselineCommit
  }

  const allCandidates = new Set<string>()
  for (const raw of input.candidateBaseShas ?? []) {
    if (typeof raw !== 'string') continue
    const candidate = raw.trim()
    if (VALID_HEX_SHA.test(candidate) && candidate !== headSha) allCandidates.add(candidate)
  }
  for (const refSha of resolvedRefShas) {
    if (VALID_HEX_SHA.test(refSha) && refSha !== headSha) allCandidates.add(refSha)
  }

  const remaining: string[] = []
  for (const candidate of allCandidates) {
    if (baselineValid && candidate === baselineCommit) {
      if (!baselineIsHead && baselineProbe !== null && baselineProbe !== headSha) {
        ancestors.add(baselineProbe)
      }
      continue
    }
    remaining.push(candidate)
  }

  if (remaining.length > 0) {
    const mergeBases = await Promise.all(
      remaining.map((candidate) =>
        gitMergeBase(worktreePath, `${candidate}^{commit}`, `${headSha}^{commit}`),
      ),
    )
    for (const mb of mergeBases) {
      if (mb !== null && mb !== headSha) ancestors.add(mb)
    }
  }

  if (ancestors.size === 0) return baselineCommit
  if (ancestors.size === 1) return [...ancestors][0] ?? baselineCommit

  // 选取拓扑最晚（descendant of others）的共同祖先；
  // 特别保证不得退化到比 baselineCommit 更早的历史祖先。
  let best = ancestors.has(baselineCommit) ? baselineCommit : null
  for (const candidate of ancestors) {
    if (best === null) {
      best = candidate
      continue
    }
    if (candidate === best) continue
    // 只有当 candidate 严格晚于 best（best 是 candidate 的祖先）时才推进
    if (await isAncestorCommit(worktreePath, best, candidate)) {
      best = candidate
    }
  }
  return best ?? baselineCommit
}

export interface EffectiveBranchDeltaOptions {
  /** 是否收集用于测试弱化门禁的 unified=0 diff；默认 false（仅算文件集合时省内存/IO）。 */
  readonly includeUnifiedDiff?: boolean
  /** unified diff 最大字节上限；默认 2 MiB。 */
  readonly maxUnifiedDiffBytes?: number
  /** 当分支合入了未在 base 中记录的普通外部 merge commit 时，排除的非纯差异上限回退。 */
  readonly gitBin?: string
}

export interface EffectiveBranchDelta {
  /** 实际使用的对比基线 SHA（merge-base）。 */
  readonly effectiveBaseSha: string
  /** 本分支自有净改动文件路径（已排序去重，不含纯机械合入 main 的文件）。 */
  readonly changedFiles: readonly string[]
  /** 本分支主线自有非合并提交 SHA（按时间正序，不含 main 第二父链提交）。 */
  readonly ownCommitShas: readonly string[]
  /** 沿主线遇到的全部提交 SHA（含合并提交，按时间正序）。 */
  readonly firstParentCommitShas: readonly string[]
  /** 沿主线遇到的合并提交 SHA（按时间正序）。 */
  readonly mergeCommitShas: readonly string[]
  /** 是否包含任意多父合并提交。 */
  readonly hasMergeCommits: boolean
  /** 仅包含本分支自有改动与冲突解决块的 unified=0 diff（当 includeUnifiedDiff=true 时填充）。 */
  readonly unifiedDiffForTestGate: string
}

interface FirstParentCommit {
  readonly sha: string
  readonly parents: readonly string[]
}

async function listFirstParentCommits(
  worktreePath: string,
  baseSha: string,
  headSha: string,
): Promise<Result<readonly FirstParentCommit[]>> {
  try {
    const raw = await gitStdout(
      worktreePath,
      ['log', '--first-parent', '--reverse', '--format=%H%x1f%P%x1e', `${baseSha}..${headSha}`],
      { preserveOutput: true },
    )
    const commits: FirstParentCommit[] = []
    for (const chunk of raw.split('\x1e')) {
      const line = chunk.trim()
      if (line === '') continue
      const [sha = '', parentsRaw = ''] = line.split('\x1f')
      if (!VALID_HEX_SHA.test(sha)) continue
      const parents = parentsRaw
        .split(/\s+/)
        .map((p) => p.trim())
        .filter((p) => VALID_HEX_SHA.test(p))
      commits.push({ sha, parents })
    }
    return ok(commits)
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `无法遍历分支主线提交：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}

async function diffNamesBetween(
  worktreePath: string,
  fromRef: string,
  toRef: string,
  pathspecs?: readonly string[],
): Promise<Result<readonly string[]>> {
  try {
    const args = [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--name-only',
      '--no-renames',
      '-z',
      fromRef,
      toRef,
    ]
    if (pathspecs !== undefined && pathspecs.length > 0) {
      args.push('--', ...pathspecs)
    }
    const output = await gitStdout(worktreePath, args)
    return ok([...new Set(output.split('\0'))].filter((entry) => entry !== '').sort())
  } catch {
    return err(makeError('WORKSPACE_ERROR', '无法读取分支提交差异文件清单'))
  }
}

async function diffUnifiedBetween(
  worktreePath: string,
  fromRef: string,
  toRef: string,
  maxBytes: number,
  pathspecs?: readonly string[],
): Promise<Result<string>> {
  try {
    const args = [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--unified=0',
      fromRef,
      toRef,
    ]
    if (pathspecs !== undefined && pathspecs.length > 0) {
      args.push('--', ...pathspecs)
    }
    const out = await gitStdout(worktreePath, args, {
      preserveOutput: true,
      maxBuffer: maxBytes,
    })
    return ok(out)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ) {
      return ok('')
    }
    return err(makeError('WORKSPACE_ERROR', '无法读取分支提交 unified diff'))
  }
}

/**
 * 提取冲突合并提交中仅属于人工/Agent 解决冲突或手工追加的改动块（避免带入 `main` 原有代码）：
 * - 当 `proveMechanicalMerge` 返回了 `computedTreeSha` 时，直接 `diff computedTreeSha actualTreeSha`；
 * - 若因 `conflict_merge` 未产出 `computedTreeSha`，对每个 `extraFiles` 文件，计算相对 `p1` 的 unified diff
 *   与相对 `p2` 的 unified diff，并仅保留在 `p2` 中并未原样新增的 `+` 行（即冲突解决时真实写下的行）。
 */
async function extractConflictMergeOwnUnifiedDiff(
  worktreePath: string,
  commitSha: string,
  firstParent: string,
  secondParent: string,
  extraFiles: readonly string[],
  computedTreeSha: string | undefined,
  maxBytes: number,
): Promise<Result<string>> {
  if (extraFiles.length === 0) return ok('')
  if (computedTreeSha !== undefined && VALID_HEX_SHA.test(computedTreeSha)) {
    const actualTree = await gitStdout(worktreePath, [
      'show',
      '-s',
      '--format=%T',
      commitSha,
    ]).catch(() => '')
    if (VALID_HEX_SHA.test(actualTree)) {
      const treeExists = await gitStdout(worktreePath, ['cat-file', '-t', computedTreeSha]).catch(
        () => '',
      )
      if (treeExists.trim() === 'tree') {
        return diffUnifiedBetween(worktreePath, computedTreeSha, actualTree, maxBytes, extraFiles)
      }
    }
  }
  // 无合成树（conflict_merge）：取相对第一父提交的变更行，但过滤掉与第二父提交相对共同祖先完全一致的新增行
  const [fromP1, mainIntroduced] = await Promise.all([
    diffUnifiedBetween(worktreePath, firstParent, commitSha, maxBytes, extraFiles),
    gitMergeBase(worktreePath, firstParent, secondParent).then((mb) =>
      mb === null
        ? ok('')
        : diffUnifiedBetween(worktreePath, mb, secondParent, maxBytes, extraFiles),
    ),
  ])
  if (!fromP1.ok) return fromP1
  if (!mainIntroduced.ok || mainIntroduced.value === '') return fromP1

  // 按文件收集 main 侧引入的新增行，过滤掉原样来自 main 的行
  const mainAddedByFile = new Map<string, Set<string>>()
  let curFile = ''
  for (const line of mainIntroduced.value.split('\n')) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice('+++ b/'.length)
      if (!mainAddedByFile.has(curFile)) mainAddedByFile.set(curFile, new Set())
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++') && curFile !== '') {
      mainAddedByFile.get(curFile)?.add(line)
    }
  }
  const filteredLines: string[] = []
  curFile = ''
  for (const line of fromP1.value.split('\n')) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice('+++ b/'.length)
      filteredLines.push(line)
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++') && curFile !== '') {
      if (mainAddedByFile.get(curFile)?.has(line) === true) continue
    }
    filteredLines.push(line)
  }
  return ok(filteredLines.join('\n'))
}

/**
 * 计算相对于 `effectiveBaseSha` 的有效分支净改动：
 * - 无合并提交时直接走高效单次两点 `diff`（零额外开销，与旧路径等价）；
 * - 含合并提交时沿 `--first-parent` 逐个计算，并用 `proveMechanicalMerge` 精确剔除 `main` 纯合入污染。
 */
export async function computeEffectiveBranchDelta(
  worktreePath: string,
  effectiveBaseSha: string,
  headSha: string,
  options: EffectiveBranchDeltaOptions = {},
): Promise<Result<EffectiveBranchDelta>> {
  const includeUnifiedDiff = options.includeUnifiedDiff === true
  const maxUnifiedDiffBytes = options.maxUnifiedDiffBytes ?? DEFAULT_DIFF_MAX_BYTES

  if (!VALID_HEX_SHA.test(effectiveBaseSha) || !VALID_HEX_SHA.test(headSha)) {
    return err(makeError('WORKSPACE_ERROR', '有效分支净改动计算需要完整的 40 位基线与目标 SHA'))
  }
  if (effectiveBaseSha === headSha) {
    if ((await commitExistsInRepo(worktreePath, headSha)) === null) {
      return err(makeError('WORKSPACE_ERROR', '有效分支净改动的基线或目标 commit 不存在'))
    }
    return ok({
      effectiveBaseSha,
      changedFiles: [],
      ownCommitShas: [],
      firstParentCommitShas: [],
      mergeCommitShas: [],
      hasMergeCommits: false,
      unifiedDiffForTestGate: '',
    })
  }

  const baseRef = `${effectiveBaseSha}^{commit}`
  const headRef = `${headSha}^{commit}`
  const [commitsRes, filesRes, unifiedRes] = await Promise.all([
    listFirstParentCommits(worktreePath, baseRef, headRef),
    diffNamesBetween(worktreePath, baseRef, headRef),
    includeUnifiedDiff
      ? diffUnifiedBetween(worktreePath, baseRef, headRef, maxUnifiedDiffBytes)
      : Promise.resolve(ok('')),
  ])
  if (!commitsRes.ok) {
    if (
      (await commitExistsInRepo(worktreePath, effectiveBaseSha)) === null ||
      (await commitExistsInRepo(worktreePath, headSha)) === null
    ) {
      return err(makeError('WORKSPACE_ERROR', '有效分支净改动的基线或目标 commit 不存在'))
    }
    return commitsRes
  }
  const firstParentCommits = commitsRes.value
  const mergeCommits = firstParentCommits.filter((c) => c.parents.length >= 2)
  const ownCommits = firstParentCommits.filter((c) => c.parents.length < 2)

  // 快速路径：主线上没有任何合并提交时直接复用已并发计算的 effectiveBaseSha..headSha
  if (mergeCommits.length === 0) {
    if (!filesRes.ok) return filesRes
    if (!unifiedRes.ok) return unifiedRes
    return ok({
      effectiveBaseSha,
      changedFiles: filesRes.value,
      ownCommitShas: ownCommits.map((c) => c.sha),
      firstParentCommitShas: firstParentCommits.map((c) => c.sha),
      mergeCommitShas: [],
      hasMergeCommits: false,
      unifiedDiffForTestGate: unifiedRes.value,
    })
  }

  // 合并提交路径：逐提交计算分支自有改动，纯机械合入 main 的部分贡献空集
  const changedSet = new Set<string>()
  const unifiedChunks: string[] = []
  let unifiedBytesUsed = 0

  const appendUnified = (chunk: string): void => {
    if (!includeUnifiedDiff || chunk === '') return
    const nextBytes = Buffer.byteLength(chunk, 'utf8')
    if (unifiedBytesUsed + nextBytes > maxUnifiedDiffBytes) return
    unifiedChunks.push(chunk)
    unifiedBytesUsed += nextBytes
  }

  for (const commit of firstParentCommits) {
    if (commit.parents.length === 0) continue
    const firstParent = commit.parents[0]
    if (firstParent === undefined) continue

    if (commit.parents.length === 1) {
      const filesRes = await diffNamesBetween(worktreePath, firstParent, commit.sha)
      if (!filesRes.ok) return filesRes
      for (const file of filesRes.value) changedSet.add(file)
      if (includeUnifiedDiff) {
        const diffRes = await diffUnifiedBetween(
          worktreePath,
          firstParent,
          commit.sha,
          maxUnifiedDiffBytes,
        )
        if (!diffRes.ok) return diffRes
        appendUnified(diffRes.value)
      }
      continue
    }

    if (commit.parents.length > 2) {
      // octopus merge：保守退回相对第一父提交的全部差异，不盲目忽略
      const filesRes = await diffNamesBetween(worktreePath, firstParent, commit.sha)
      if (!filesRes.ok) return filesRes
      for (const file of filesRes.value) changedSet.add(file)
      if (includeUnifiedDiff) {
        const diffRes = await diffUnifiedBetween(
          worktreePath,
          firstParent,
          commit.sha,
          maxUnifiedDiffBytes,
        )
        if (!diffRes.ok) return diffRes
        appendUnified(diffRes.value)
      }
      continue
    }

    const secondParent = commit.parents[1]
    if (secondParent === undefined) continue

    const proof = await proveMechanicalMerge({
      worktreePath,
      commitSha: commit.sha,
      firstParent,
      secondParent,
      ...(options.gitBin === undefined ? {} : { gitBin: options.gitBin }),
    })
    if (proof.status === 'UNKNOWN') {
      return err(
        makeError(
          proof.retryable ? 'HARNESS_UNAVAILABLE' : 'WORKSPACE_ERROR',
          `无法证明合并提交 ${commit.sha.slice(0, 7)} 是否纯机械合并（${proof.code}）：${proof.detail}`,
        ),
      )
    }
    if (proof.status === 'VERIFIED_PURE') {
      // 纯机械合并：不把第二父链（main）带入本分支净改动与测试弱化检查
      continue
    }

    // VERIFIED_NOT_PURE（conflict_merge 或 tree_mismatch）：仅纳入 extraFiles 及冲突解决块
    for (const file of proof.extraFiles) {
      if (file !== '') changedSet.add(file)
    }
    if (includeUnifiedDiff && proof.extraFiles.length > 0) {
      const conflictDiff = await extractConflictMergeOwnUnifiedDiff(
        worktreePath,
        commit.sha,
        firstParent,
        secondParent,
        proof.extraFiles,
        proof.computedTreeSha,
        maxUnifiedDiffBytes,
      )
      if (!conflictDiff.ok) return conflictDiff
      appendUnified(conflictDiff.value)
    }
  }

  return ok({
    effectiveBaseSha,
    changedFiles: [...changedSet].sort(),
    ownCommitShas: ownCommits.map((c) => c.sha),
    firstParentCommitShas: firstParentCommits.map((c) => c.sha),
    mergeCommitShas: mergeCommits.map((c) => c.sha),
    hasMergeCommits: true,
    unifiedDiffForTestGate: unifiedChunks.join('\n'),
  })
}
