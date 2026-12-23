/**
 * Control Plane 统一「有效分支净改动」入口。
 *
 * 汇聚 `baseline_commit`、`handoff.merge_sync.base_sha`、`handoff.merge_sync_conflict.base_sha`、
 * `refs/keel/sync-base`、可选 `livePrBaseSha` 与本地远端跟踪引用，委派 Fact Plane
 * `resolveEffectiveBaseSha` 与 `computeEffectiveBranchDelta` 计算本分支真正引入的改动。
 */

import type { Result } from '../../contracts/errors.js'
import {
  computeEffectiveBranchDelta,
  type EffectiveBranchDelta,
  type EffectiveBranchDeltaOptions,
  resolveEffectiveBaseSha,
} from '../../fact/git-branch-delta.js'
import { objectRecord } from '../../shared/json-record.js'

const VALID_HEX_SHA = /^[a-f0-9]{40}$/

export type { EffectiveBranchDelta, EffectiveBranchDeltaOptions }

export interface EffectiveBranchTaskInput {
  readonly worktree_path: string
  readonly baseline_commit: string
  readonly handoff?: unknown
}

export interface ResolveEffectiveBranchContextOptions {
  /** 实时 PR 基线 SHA（例如 check_target.base_sha 或 livePr.baseSha）。 */
  readonly liveBaseSha?: string | null
  /** 额外的已知候选基线 SHA（如上一轮 expectedInput 或冲突合并前的输入）。 */
  readonly extraCandidateBaseShas?: readonly (string | null | undefined)[]
  /** 目标分支名（默认从 handoff.merge_sync.base_branch / merge_sync_conflict.base_branch 读取）。 */
  readonly baseBranch?: string | null
  /** 额外的目标分支引用。 */
  readonly extraTargetRefs?: readonly (string | null | undefined)[]
}

function readSha(value: unknown): string | null {
  return typeof value === 'string' && VALID_HEX_SHA.test(value) ? value : null
}

function collectTaskBaseHints(
  task: Pick<EffectiveBranchTaskInput, 'baseline_commit' | 'handoff'>,
  opts: ResolveEffectiveBranchContextOptions = {},
): {
  readonly candidateBaseShas: readonly string[]
  readonly targetBranchRefs: readonly string[]
} {
  const handoff = objectRecord(task.handoff)
  const sync = objectRecord(handoff?.merge_sync)
  const syncConflict = objectRecord(handoff?.merge_sync_conflict)
  const checkGate = objectRecord(handoff?.check_gate)
  const mergeIntent = objectRecord(handoff?.merge_intent)
  const livePr = objectRecord(handoff?.live_pr_observation)

  const candidates = new Set<string>()
  const addSha = (raw: unknown): void => {
    const sha = readSha(raw)
    if (sha !== null) candidates.add(sha)
  }

  addSha(opts.liveBaseSha)
  addSha(sync?.base_sha)
  addSha(syncConflict?.base_sha)
  addSha(checkGate?.base_sha)
  addSha(mergeIntent?.base_sha)
  addSha(livePr?.base_sha)
  for (const extra of opts.extraCandidateBaseShas ?? []) {
    addSha(extra)
  }

  const refs = new Set<string>(['refs/keel/sync-base'])
  const baseBranch =
    (typeof opts.baseBranch === 'string' && opts.baseBranch.trim() !== ''
      ? opts.baseBranch.trim()
      : null) ??
    (typeof sync?.base_branch === 'string' && sync.base_branch.trim() !== ''
      ? sync.base_branch.trim()
      : null) ??
    (typeof syncConflict?.base_branch === 'string' && syncConflict.base_branch.trim() !== ''
      ? syncConflict.base_branch.trim()
      : null)
  if (baseBranch !== null) {
    refs.add(`refs/remotes/origin/${baseBranch}`)
    refs.add(`refs/heads/${baseBranch}`)
  }
  for (const extraRef of opts.extraTargetRefs ?? []) {
    if (typeof extraRef === 'string' && extraRef.trim() !== '') {
      refs.add(extraRef.trim())
    }
  }

  return {
    candidateBaseShas: [...candidates],
    targetBranchRefs: [...refs],
  }
}

/**
 * 解析任务在 `headSha` 处的有效基线（拓扑最晚共同祖先）。
 */
export async function resolveTaskEffectiveBaseSha(
  worktreePath: string,
  task: Pick<EffectiveBranchTaskInput, 'baseline_commit' | 'handoff'>,
  headSha: string,
  opts: ResolveEffectiveBranchContextOptions = {},
): Promise<string> {
  const hints = collectTaskBaseHints(task, opts)
  return resolveEffectiveBaseSha({
    worktreePath,
    baselineCommit: task.baseline_commit,
    headSha,
    candidateBaseShas: hints.candidateBaseShas,
    targetBranchRefs: hints.targetBranchRefs,
  })
}

/**
 * 计算任务在 `headSha` 处相对于有效基线的分支自有净改动（自动剔除纯机械合入 main）。
 */
export async function computeTaskEffectiveBranchDelta(
  worktreePath: string,
  task: Pick<EffectiveBranchTaskInput, 'baseline_commit' | 'handoff'>,
  headSha: string,
  opts: ResolveEffectiveBranchContextOptions & EffectiveBranchDeltaOptions = {},
): Promise<Result<EffectiveBranchDelta>> {
  const effectiveBaseSha = await resolveTaskEffectiveBaseSha(worktreePath, task, headSha, opts)
  return computeEffectiveBranchDelta(worktreePath, effectiveBaseSha, headSha, opts)
}
