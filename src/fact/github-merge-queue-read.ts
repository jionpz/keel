import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { PullRequestStateInput } from '../contracts/pull-request-state.js'

export interface PullRequestMergeQueueInput extends PullRequestStateInput {
  /** 仅由调用方的已绑定检查目标提供，不接受模型指定的 SHA 或分支。 */
  readonly expected?: { readonly headSha: string; readonly baseBranch: string }
}

const ENTRY_STATES = ['AWAITING_CHECKS', 'LOCKED', 'MERGEABLE', 'QUEUED', 'UNMERGEABLE'] as const
type EntryState = (typeof ENTRY_STATES)[number]

type BranchCapability = 'enabled' | 'disabled' | 'unknown'
type QueueMembership =
  | { readonly state: 'queued'; readonly entryState: EntryState | 'unknown' }
  | { readonly state: 'not_queued' | 'unknown' }

type UnavailableReason = 'unsupported_endpoint' | 'query_unavailable' | 'incomplete_response'
type Throttled = {
  readonly reason: 'rate_limited'
  readonly retryNotBefore?: string
}

type MergeQueueTarget = {
  readonly repository: string
  readonly number: number
  readonly mergeGroup: {
    readonly state: 'group_unknown'
    readonly reason: 'no_exact_group_binding'
  }
}

export type PullRequestMergeQueueSnapshot = MergeQueueTarget &
  (
    | {
        readonly state: 'observed'
        readonly headSha: string
        readonly baseBranch: string
        readonly branchCapability: BranchCapability
        readonly membership: QueueMembership
      }
    | ({
        readonly state: 'unavailable'
        readonly branchCapability: 'unknown'
        readonly membership: { readonly state: 'unknown' }
      } & ({ readonly reason: UnavailableReason } | Throttled))
  )

// 文档化的 PR 级字段；只取本 PR，不读评论、分组列表、临时 ref 或任意对象。
export const PULL_REQUEST_MERGE_QUEUE_QUERY = /* GraphQL */ `
  query KeelPullRequestMergeQueue($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      pullRequest(number: $number) {
        number
        state
        headRefOid
        baseRefName
        isMergeQueueEnabled
        isInMergeQueue
        mergeQueueEntry { state }
      }
    }
  }
`

function target(repository: string, number: number): MergeQueueTarget {
  return {
    repository,
    number,
    mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
  }
}

export function unavailablePullRequestMergeQueue(
  repository: string,
  number: number,
  reason: UnavailableReason | Throttled,
): PullRequestMergeQueueSnapshot {
  return {
    ...target(repository, number),
    state: 'unavailable',
    ...(typeof reason === 'string' ? { reason } : reason),
    branchCapability: 'unknown',
    membership: { state: 'unknown' },
  }
}

function record(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Readonly<Record<string, unknown>>)
    : undefined
}

function observedMembership(pr: Readonly<Record<string, unknown>>): QueueMembership {
  if (pr.isInMergeQueue === false && pr.mergeQueueEntry === null) return { state: 'not_queued' }
  if (pr.isInMergeQueue !== true) return { state: 'unknown' }
  // Boolean 是成员事实，entry state 不是 group 或 CI 结果。缺失/新枚举保留未知。
  const entryState = ENTRY_STATES.find((state) => state === record(pr.mergeQueueEntry)?.state)
  return { state: 'queued', entryState: entryState ?? 'unknown' }
}

export function parsePullRequestMergeQueue(
  raw: unknown,
  binding: {
    readonly repository: string
    readonly slug: string
    readonly number: number
    readonly expected?: PullRequestMergeQueueInput['expected']
  },
): Result<PullRequestMergeQueueSnapshot> {
  const { repository, slug, number, expected } = binding
  const response = record(raw)
  if (
    response?.errors !== undefined &&
    (!Array.isArray(response.errors) || response.errors.length > 0)
  )
    return ok(unavailablePullRequestMergeQueue(repository, number, 'query_unavailable'))

  const repo = record(record(response?.data)?.repository)
  const pr = record(repo?.pullRequest)
  if (
    typeof repo?.nameWithOwner !== 'string' ||
    pr === undefined ||
    typeof pr.number !== 'number' ||
    (pr.state !== 'OPEN' && pr.state !== 'CLOSED' && pr.state !== 'MERGED')
  )
    return ok(unavailablePullRequestMergeQueue(repository, number, 'incomplete_response'))
  if (repo.nameWithOwner.toLowerCase() !== slug.toLowerCase() || pr.number !== number)
    return err(makeError('PROTOCOL_ERROR', 'GitHub 队列响应不匹配所请求的仓库及 PR'))
  if (pr.state !== 'OPEN') return err(makeError('CONFLICT', 'PR 已关闭或合并，不能观测当前队列'))

  const headSha = pr.headRefOid
  const baseBranch = pr.baseRefName
  if (
    typeof headSha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(headSha) ||
    typeof baseBranch !== 'string' ||
    !baseBranch ||
    baseBranch.length > 1024 ||
    [...baseBranch].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    return ok(unavailablePullRequestMergeQueue(repository, number, 'incomplete_response'))
  if (expected && (headSha !== expected.headSha || baseBranch !== expected.baseBranch))
    return err(makeError('CONFLICT', 'PR 的 head SHA 或目标分支已与检查目标不符'))

  const branchCapability =
    pr.isMergeQueueEnabled === true
      ? 'enabled'
      : pr.isMergeQueueEnabled === false
        ? 'disabled'
        : 'unknown'
  const membership = observedMembership(pr)
  // 网关读取期间状态竞争也可能相互矛盾；不能从它推导排队、禁用或放行。
  if (branchCapability === 'disabled' && membership.state === 'queued')
    return ok(unavailablePullRequestMergeQueue(repository, number, 'incomplete_response'))
  return ok({
    ...target(repository, number),
    state: 'observed',
    headSha,
    baseBranch,
    branchCapability,
    membership,
  })
}
