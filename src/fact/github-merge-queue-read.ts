import { err, makeError, ok, type Result } from '../contracts/errors.js'
import {
  MERGE_QUEUE_ENTRY_STATES,
  MERGE_QUEUE_ROLLUP_STATES,
  type MergeGroupCheckSummary,
  type MergeGroupObservation,
  type MergeQueueRemovalEvent,
  type PullRequestMergeQueueInput,
  type PullRequestMergeQueueSnapshot,
} from '../contracts/pull-request-state.js'

export type {
  MergeGroupCheckSummary,
  MergeGroupObservation,
  PullRequestMergeQueueInput,
  PullRequestMergeQueueSnapshot,
}

const ENTRY_STATES = MERGE_QUEUE_ENTRY_STATES
const ROLLUP_STATES = MERGE_QUEUE_ROLLUP_STATES
type QueueMembership = Extract<
  PullRequestMergeQueueSnapshot,
  { readonly state: 'observed' }
>['membership']

type UnavailableReason = 'unsupported_endpoint' | 'query_unavailable' | 'incomplete_response'
type Throttled = {
  readonly reason: 'rate_limited'
  readonly retryNotBefore?: string
}

type MergeQueueTarget = {
  readonly repository: string
  readonly number: number
  readonly mergeGroup: MergeGroupObservation
}

// 文档化的 PR 级基础字段；用于旧版 GraphQL schema 字段不可用时安全回退。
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
        timelineItems(last: 10, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes {
            __typename
            ... on RemovedFromMergeQueueEvent {
              createdAt
              reason
            }
          }
        }
      }
    }
  }
`

// 文档化的 PR 与 MergeQueueEntry 绑定字段；仅取本 PR 的 entry 与 rollup 检查，不读评论、分组列表或临时 ref。
export const PULL_REQUEST_MERGE_QUEUE_EXTENDED_QUERY = /* GraphQL */ `
  query KeelPullRequestMergeQueueExtended($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      pullRequest(number: $number) {
        number
        state
        headRefOid
        baseRefName
        isMergeQueueEnabled
        isInMergeQueue
        mergeQueueEntry {
          state
          position
          baseCommit { oid }
          headCommit {
            oid
            statusCheckRollup {
              state
              contexts(first: 50) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
        timelineItems(last: 5, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes {
            __typename
            ... on RemovedFromMergeQueueEvent {
              createdAt
              reason
            }
          }
        }
      }
    }
  }
`

const SHA_RE = /^[a-f0-9]{40}$/

function unknownGroup(
  reason: 'no_exact_group_binding' | 'query_field_unavailable' = 'no_exact_group_binding',
): MergeGroupObservation {
  return { state: 'group_unknown', reason }
}

function target(
  repository: string,
  number: number,
  mergeGroup: MergeGroupObservation = unknownGroup(),
): MergeQueueTarget {
  return {
    repository,
    number,
    mergeGroup,
  }
}

export function unavailablePullRequestMergeQueue(
  repository: string,
  number: number,
  reason: UnavailableReason | Throttled,
): PullRequestMergeQueueSnapshot {
  return {
    ...target(repository, number, unknownGroup()),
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

function safeShortText(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxLen) return undefined
  if ([...trimmed].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return undefined
  return trimmed
}

function observedMergeGroup(
  pr: Readonly<Record<string, unknown>>,
  membership: QueueMembership,
  fallbackReason: 'no_exact_group_binding' | 'query_field_unavailable',
): MergeGroupObservation {
  if (membership.state !== 'queued') return unknownGroup('no_exact_group_binding')
  const entry = record(pr.mergeQueueEntry)
  if (entry === undefined) return unknownGroup(fallbackReason)
  const headCommit = record(entry.headCommit)
  const headCommitOid = headCommit?.oid
  if (typeof headCommitOid !== 'string' || !SHA_RE.test(headCommitOid)) {
    return unknownGroup(fallbackReason)
  }
  const baseCommitOid = record(entry.baseCommit)?.oid
  const validBaseOid =
    typeof baseCommitOid === 'string' && SHA_RE.test(baseCommitOid) ? baseCommitOid : undefined
  const position =
    typeof entry.position === 'number' &&
    Number.isSafeInteger(entry.position) &&
    entry.position >= 0
      ? entry.position
      : undefined
  const rollup = record(headCommit?.statusCheckRollup)
  const rollupState = ROLLUP_STATES.find((s) => s === rollup?.state)
  const contexts = record(rollup?.contexts)
  const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes.slice(0, 50) : []
  const checks: MergeGroupCheckSummary[] = []
  for (const node of nodes) {
    const item = record(node)
    if (item === undefined) continue
    if (typeof item.context === 'string') {
      const name = safeShortText(item.context)
      const status = safeShortText(item.state, 40)
      if (name !== undefined && status !== undefined) {
        checks.push({ kind: 'status_context', name, status, conclusion: null })
      }
      continue
    }
    if (typeof item.name === 'string') {
      const name = safeShortText(item.name)
      const status = safeShortText(item.status, 40) ?? 'UNKNOWN'
      const conclusion = safeShortText(item.conclusion, 40) ?? null
      if (name !== undefined) {
        checks.push({ kind: 'check_run', name, status, conclusion })
      }
    }
  }
  const hasNextPage = record(contexts?.pageInfo)?.hasNextPage === true
  return {
    state: 'observed',
    headCommitOid,
    ...(validBaseOid === undefined ? {} : { baseCommitOid: validBaseOid }),
    ...(position === undefined ? {} : { position }),
    ...(rollupState === undefined ? {} : { rollupState }),
    checks,
    checksTruncated: hasNextPage,
  }
}

function observedLatestRemoval(
  pr: Readonly<Record<string, unknown>>,
  enqueuedAt?: string,
): MergeQueueRemovalEvent | null {
  const timeline = record(pr.timelineItems)
  const nodes = Array.isArray(timeline?.nodes) ? timeline.nodes : []
  const enqueuedMs = enqueuedAt !== undefined ? Date.parse(enqueuedAt) : Number.NaN
  let best: MergeQueueRemovalEvent | null = null
  let bestMs = Number.NEGATIVE_INFINITY
  for (const rawNode of nodes) {
    const node = record(rawNode)
    if (node === undefined) continue
    if (node.__typename !== undefined && node.__typename !== 'RemovedFromMergeQueueEvent') continue
    const createdAt = safeShortText(node.createdAt, 64)
    if (createdAt === undefined) continue
    const parsedMs = Date.parse(createdAt)
    if (!Number.isFinite(parsedMs)) continue
    if (Number.isFinite(enqueuedMs) && parsedMs < enqueuedMs) continue
    const reason = safeShortText(node.reason, 80) ?? null
    if (parsedMs >= bestMs) {
      bestMs = parsedMs
      best = { createdAt, reason }
    }
  }
  return best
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
    readonly fallbackReason?: 'no_exact_group_binding' | 'query_field_unavailable'
    readonly enqueuedAt?: string
  },
): Result<PullRequestMergeQueueSnapshot> {
  const { repository, slug, number, expected, fallbackReason = 'no_exact_group_binding' } = binding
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
    !SHA_RE.test(headSha) ||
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
  const latestRemoval = observedLatestRemoval(pr, binding.enqueuedAt)
  // 网关读取期间状态竞争也可能相互矛盾；不能从它推导排队、禁用或放行。
  if (branchCapability === 'disabled' && membership.state === 'queued')
    return ok(unavailablePullRequestMergeQueue(repository, number, 'incomplete_response'))
  return ok({
    ...target(repository, number, observedMergeGroup(pr, membership, fallbackReason)),
    state: 'observed',
    headSha,
    baseBranch,
    branchCapability,
    membership,
    ...(latestRemoval === null ? {} : { latestRemoval }),
  })
}
