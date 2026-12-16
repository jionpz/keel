import { type KeelError, makeError } from '../../contracts/errors.js'
import type { PullRequestState } from '../../contracts/pull-request-state.js'

const COMMIT_SHA = /^[a-f0-9]{40}$/

type MergedObservation =
  | { readonly kind: 'exact'; readonly url: string; readonly mergeSha: string }
  | { readonly kind: 'contradictory_head'; readonly detail: string }
  | { readonly kind: 'unknown'; readonly detail: string }

/** 只校验观察到的目标；远端合并接口没有固定 base 的原子前置条件。 */
export function openMergeTargetError(
  observedBase: string | undefined,
  authorizedBase: string,
): KeelError | null {
  if (
    !observedBase ||
    [...observedBase].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    return makeError('PROTOCOL_ERROR', '当前 PR 缺少可核验的目标分支')
  if (observedBase !== authorizedBase)
    return makeError('STALE_EVIDENCE', '当前 PR 目标分支与 merge_pr 意图不一致')
  return null
}

/** 区分精确证据、同一 PR 上的明确反证，以及不足以结算的回执。 */
export function classifyMergedObservation(
  observed: PullRequestState,
  expected: { readonly prNumber: number; readonly headSha: string; readonly baseBranch: string },
): MergedObservation {
  // 仓库来自已绑定请求；合并后的 base SHA 可以继续前移，不参与结算。
  if (
    !observed.merged ||
    observed.state !== 'closed' ||
    observed.number !== expected.prNumber ||
    observed.baseBranch !== expected.baseBranch ||
    typeof observed.mergeSha !== 'string' ||
    !COMMIT_SHA.test(observed.mergeSha) ||
    typeof observed.headSha !== 'string' ||
    !COMMIT_SHA.test(observed.headSha)
  )
    return {
      kind: 'unknown',
      detail: `远端 PR #${expected.prNumber} 的合并回执不能证明本次动作的 PR、目标分支和提交`,
    }
  if (observed.headSha !== expected.headSha)
    return {
      kind: 'contradictory_head',
      detail: `远端 PR #${expected.prNumber} 已按 ${observed.headSha} 合并，与意图 ${expected.headSha} 不一致`,
    }
  return { kind: 'exact', url: observed.url, mergeSha: observed.mergeSha }
}
