/**
 * GitHub REST 实现 —— PullRequestGateway + CiGateway。
 *
 * 设计来源:design.md §4.2(v0.1 推荐 REST,因为 CI 环境不一定有 gh CLI)。
 *
 * 凭据纪律(docs/08-cross-cutting.md §1.3):
 *   - token 来源优先级:`KEEL_GITHUB_TOKEN` / `GITHUB_TOKEN` / `gh auth login` 的登录态;
 *   - 不进 URL、不进 argv、不进事件 payload、不进错误信息;
 *   - Authorization header 只存在于本进程内存。
 *
 * **诚实边界**:此实现按 GitHub REST API 文档编写,
 * 在拿到真实远程仓库与凭据前属于「未真实验证」——
 * 行为由 stub HTTP server 单测约束(见 github-provider.test.ts),
 * 真实路径由 test:acceptance 验证。不得在验收前标成「已验证」。
 */

import { createHash } from 'node:crypto'
import {
  type CiGateway,
  type CiObservation,
  type CiRerunTarget,
  type CiWaitInput,
  isTransientCiObservation,
} from '../contracts/ci-gateway.js'
import {
  type ExternalFailureCategory,
  type ExternalOperationalFact,
  err,
  type GitHubRateLimitFact,
  makeError,
  ok,
  type Result,
  withOperationalFact,
} from '../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestCloseInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeQueueDequeueInput,
  PullRequestMergeQueueDequeueResult,
  PullRequestMergeQueueEnqueueInput,
  PullRequestMergeQueueEnqueueResult,
  PullRequestMergeResult,
  PullRequestUpdateBranchInput,
  PullRequestUpdateBranchResult,
} from '../contracts/git-provider.js'
import {
  type CreateIssueInput,
  ISSUE_COMMENT_DEADLINE_PASSED,
  type IssueBodySnapshot,
  type IssueComment,
  type IssueCommentPage,
  type IssueCommentSendDeadline,
  type IssueGateway,
  type IssueLinkedPullRequestRef,
  type IssueStateReason,
  type OpenBlockingIssue,
} from '../contracts/issue-gateway.js'
import type {
  MergeIntegrationCapability,
  MergeIntegrationCapabilityInput,
  PullRequestCommitInput,
  PullRequestCommitProvenance,
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../contracts/required-checks.js'
import { canonicalJson, sha256CanonicalJson } from '../shared/canonical-json.js'
import { type CiFailureEvidence, sanitizeCiDiagnosticText } from '../shared/ci.js'
import {
  collectConfiguredGitHubSecrets,
  gitAuthSecrets,
  redactSecrets,
  resolveGitHubToken,
  type TokenResolver,
} from './github-auth.js'
import {
  PULL_REQUEST_MERGE_QUEUE_EXTENDED_QUERY,
  PULL_REQUEST_MERGE_QUEUE_QUERY,
  type PullRequestMergeQueueInput,
  type PullRequestMergeQueueSnapshot,
  parsePullRequestMergeQueue,
  unavailablePullRequestMergeQueue,
} from './github-merge-queue-read.js'
import {
  isGheCloudHost,
  isGitHubHost,
  normalizeAuthority,
  normalizeHostName,
  type ParsedRemote,
  parseRemoteUrl,
  pullRequestUrlFor,
} from './github-remote.js'

/** 公网 GitHub 的 API 根。企业 host 由 apiRootForHost 推导。 */
export const DEFAULT_API_ROOT = 'https://api.github.com'

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/
const REPO_RE = /^[A-Za-z0-9._-]+$/

/**
 * 公网走 api.github.com；GHE Cloud (`*.ghe.com`) 走 `https://api.<host>`；
 * GHES 3.x 的 REST 根在 `/api/v3`。未设 KEEL_GITHUB_API_ROOT(S) 时的缺省推导。
 */
export function apiRootForHost(host: string, scheme: 'https' | 'http' = 'https'): string {
  const authority = normalizeAuthority(host)
  const hostname = normalizeHostName(authority)
  if (hostname === 'github.com') return DEFAULT_API_ROOT
  if (isGheCloudHost(hostname)) {
    const colon = authority.indexOf(':')
    const portSuffix = colon !== -1 && !authority.startsWith('[') ? authority.slice(colon) : ''
    return `${scheme}://api.${hostname}${portSuffix}`
  }
  return `${scheme}://${authority}/api/v3`
}

/** 按归一化后的 remote 对象推导 REST API 根地址（保留协议与自定义端口）。 */
export function apiRootForRemote(parsed: ParsedRemote): string {
  return apiRootForHost(parsed.authority ?? parsed.host, parsed.scheme ?? 'https')
}

type RemoteTarget = string | ParsedRemote

function targetIdentity(target: RemoteTarget): {
  readonly host: string
  readonly authority: string
  readonly scheme: 'https' | 'http'
  readonly tokenKey: string
  readonly parsed?: ParsedRemote
} {
  if (typeof target === 'string') {
    const authority = normalizeAuthority(target)
    const host = normalizeHostName(authority)
    return {
      host,
      authority,
      scheme: 'https',
      tokenKey: authority !== host && authority !== '' ? authority : host,
    }
  }
  const authority = normalizeAuthority(target.authority ?? target.host)
  const host = normalizeHostName(target.host)
  return {
    host,
    authority,
    scheme: target.scheme ?? 'https',
    tokenKey: target.port !== undefined && authority !== '' ? authority : host,
    parsed: target,
  }
}

function parseApiRootsMap(raw: string | undefined): Result<ReadonlyMap<string, string>> {
  const result = new Map<string, string>()
  if (raw === undefined || raw.trim() === '') return ok(result)
  const trimmed = raw.trim()
  const validateUrl = (value: string, key: string): Result<string> => {
    const clean = value.trim()
    if (clean === '' || !/^https?:\/\//i.test(clean)) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `KEEL_GITHUB_API_ROOTS[${key}] 非法:必须是非空的 http(s) 地址`,
        ),
      )
    }
    return ok(clean.replace(/\/+$/, ''))
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return err(makeError('WORKSPACE_ERROR', 'KEEL_GITHUB_API_ROOTS 不是合法 JSON'))
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return err(makeError('WORKSPACE_ERROR', 'KEEL_GITHUB_API_ROOTS 必须是对象映射'))
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') {
        return err(makeError('WORKSPACE_ERROR', `KEEL_GITHUB_API_ROOTS[${key}] 必须是字符串`))
      }
      const checked = validateUrl(value, key)
      if (!checked.ok) return checked
      const hostKey = normalizeAuthority(key)
      if (hostKey !== '') result.set(hostKey, checked.value)
    }
    return ok(result)
  }
  for (const entry of trimmed.split(/[;,]+/)) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const hostKey = normalizeAuthority(entry.slice(0, eq))
    const checked = validateUrl(entry.slice(eq + 1), hostKey)
    if (!checked.ok) return checked
    if (hostKey !== '') result.set(hostKey, checked.value)
  }
  return ok(result)
}

const POLL_INTERVAL_MS = 10_000
const POLL_TIMEOUT_MS = 30 * 60_000
const EMPTY_SETTLE_MS = 90_000
const ISSUE_READ_BACKOFF_MS = 60_000
const DEFAULT_RECONCILE_QUOTA_RESERVE = 200

export interface GitHubHostQuotaSnapshot {
  readonly host: string
  readonly limit: number | null
  readonly remaining: number
  readonly reservedForReconciliation: number
  readonly resetAt: string
  readonly issueReadsDeferred: boolean
  readonly observedAt: string
}

interface HostQuotaRecord {
  readonly host: string
  readonly limit: number | null
  readonly remaining: number
  readonly resetMs: number
  readonly observedAtMs: number
}

function parseNonNegativeHeaderInt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function defaultReconcileQuotaReserveFromEnv(): number {
  const raw = process.env.KEEL_GITHUB_RECONCILE_QUOTA_RESERVE?.trim()
  if (raw === undefined || raw === '') return DEFAULT_RECONCILE_QUOTA_RESERVE
  if (!/^\d+$/.test(raw)) return DEFAULT_RECONCILE_QUOTA_RESERVE
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_RECONCILE_QUOTA_RESERVE
}

type PrCreationDispatchControl = Parameters<PullRequestGateway['createPullRequest']>[1]
type PrCreationDispatchTarget = Parameters<PrCreationDispatchControl['checkCurrentAuthority']>[0]

function githubRateLimitFact(
  status: 403 | 429,
  headers: Headers,
  now: number,
  requireExactRetryAfterDate = false,
): GitHubRateLimitFact | undefined {
  const after = headers.get('retry-after')
  const exhausted = headers.get('x-ratelimit-remaining') === '0'
  if (status === 403 && !exhausted && after === null) return undefined

  const reset = headers.get('x-ratelimit-reset')
  const future = (at: number): number | undefined =>
    at > now && Number.isFinite(new Date(at).getTime()) ? at : undefined
  const retryAfter =
    after === null
      ? undefined
      : /^\d+$/.test(after)
        ? future(now + Number(after) * 1000)
        : after.endsWith(' GMT')
          ? future(Date.parse(after))
          : undefined
  const confirmedRetryAfter =
    requireExactRetryAfterDate &&
    after !== null &&
    !/^\d+$/.test(after) &&
    (after.length !== 29 ||
      retryAfter === undefined ||
      new Date(retryAfter).toUTCString() !== after)
      ? undefined
      : retryAfter
  const quotaReset =
    exhausted && reset !== null && /^\d+$/.test(reset) ? future(Number(reset) * 1000) : undefined
  if (
    quotaReset !== undefined &&
    (confirmedRetryAfter === undefined || quotaReset > confirmedRetryAfter)
  ) {
    return { provider: 'github', status, notBeforeMs: quotaReset, basis: 'quota_reset' }
  }
  if (confirmedRetryAfter !== undefined) {
    return { provider: 'github', status, notBeforeMs: confirmedRetryAfter, basis: 'retry_after' }
  }
  return {
    provider: 'github',
    status,
    notBeforeMs: now + ISSUE_READ_BACKOFF_MS,
    basis: 'fallback',
  }
}

const CI_PAGE_SIZE = 100
const CI_MAX_PAGES = 10

export interface GitHubProviderOptions {
  /** 覆盖 API 根地址 —— 测试用 stub server 注入 */
  readonly apiRoot?: string
  /** 显式 token。未传时按 host 解析(env → gh);传 `null` 强制无 token(测试缺凭据路径) */
  readonly token?: string | null
  /**
   * token 解析器注入点。缺省 `resolveGitHubToken`(env → `gh auth token`)。
   * 显式 `token` 拥有最高优先级:给了(token 或 null)就**绝不**调用 resolver。
   */
  readonly tokenResolver?: TokenResolver
  /** 覆盖轮询间隔/上限 —— 测试用毫秒级 */
  readonly pollIntervalMs?: number
  readonly pollTimeoutMs?: number
  /** 覆盖「无人上报」静默期 —— 测试用毫秒级 */
  readonly emptySettleMs?: number
  /** 为回执对账、CI 观测与外写操作预留的主机剩余配额水位；触及后暂缓低优先级 Issue 读扫描（默认 200 或 KEEL_GITHUB_RECONCILE_QUOTA_RESERVE）。 */
  readonly reconcileQuotaReserve?: number
  readonly fetchFn?: typeof fetch
}

/**
 * 从远程 URL 解析 owner/repo（`owner/repo`）。
 *
 * 支持 https://<host>/owner/repo(.git)、http://、git@<host>:owner/repo.git
 * 与 ssh://git@<host>/owner/repo(.git)，host 限 github.com / github.*。
 * 验收测试的 cleanup 也用它 —— 单一事实源,不写第二份正则(#1-11)。
 */
export function ownerRepo(remoteUrl: string): Result<string> {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) return parsed
  return ok(`${parsed.value.owner}/${parsed.value.repo}`)
}

export interface IssueInfo {
  readonly number: number
  readonly title: string
  readonly body: string
  readonly labels: readonly string[]
  readonly state: 'open' | 'closed'
  readonly stateReason?: IssueStateReason
  /** GitHub 返回的创建时间戳；缺失时不填 */
  readonly createdAt?: string
  /** GitHub 返回的关闭时间；open 时为 null。对账把它写进取消证据，不本地推断 */
  readonly closedAt: string | null
  readonly isPullRequest: boolean
  /** GitHub 原生未关闭前置依赖数；旧版 GHES 缺失该字段时为 null */
  readonly openBlockers: number | null
  readonly author?: string
  readonly authorAssociation?: string
  readonly updatedAt?: string
  readonly commentsCount?: number
}

/**
 * 列表视图 —— 刻意不含 `body`：
 * poller 只需要「去哪儿取」与「是否已处理」，正文由 ingest 侧再读一次。
 */
export interface ListedIssue {
  readonly number: number
  readonly title: string
  readonly state: 'open' | 'closed'
  readonly stateReason?: IssueStateReason
  readonly isPullRequest: boolean
  readonly labels: readonly string[]
  /** GitHub 原生未关闭前置依赖数；字段缺失或测试简写未提供时按无前置处理 */
  readonly openBlockers?: number | null
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly closedAt?: string | null
}

export interface ReconciliationIssueList {
  readonly issues: readonly ListedIssue[]
  readonly pagesScanned: number
  readonly truncated: boolean
}

export interface IssueLifecycleEvent {
  readonly id?: number
  readonly event: string
  readonly createdAt: string
  readonly labelName?: string | null
  readonly sourceUrl?: string | null
}

export interface IssueLifecycleEventList {
  readonly events: readonly IssueLifecycleEvent[]
  readonly pagesScanned: number
  readonly truncated: boolean
}

export interface NativeMergeQueueCapability {
  readonly supported: boolean
  readonly enabled: boolean
  readonly source: 'github_rulesets' | 'unsupported'
  readonly reason: string
}

export interface IssueList {
  readonly issues: readonly ListedIssue[]
  /** 触到 maxPages 上限且最后一页仍是满页 —— 可能还有更多，不静默截断 */
  readonly truncated: boolean
}

/**
 * 把 repo 的 remote 归一化为 Issue URL。
 *
 * 纯函数：SSH / https / SCP-like remote 都走同一个 `ParsedRemote`，
 * 避免 poller 直接拿 `repo.remote_url` 拼出 `git@host:...` 这种非 URL。
 */
export function issueUrlFor(parsed: ParsedRemote, number: number): string {
  const origin = parsed.origin ?? `${parsed.scheme ?? 'https'}://${parsed.authority ?? parsed.host}`
  return `${origin}/${parsed.owner}/${parsed.repo}/issues/${number}`
}

const LIST_PAGE_SIZE = 100
const LIST_MAX_PAGES = 10

export interface ParsedIssueUrl {
  readonly remoteUrl: string
  readonly number: number
}

/** 从 GitHub Issue URL 解析 remoteUrl 与 issue 编号（公网、GHE.com 与 GHES 同一套规则） */
export function parseIssueUrl(url: string): Result<ParsedIssueUrl> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return err(makeError('WORKSPACE_ERROR', `无法解析 Issue URL:${url}`))
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return err(makeError('WORKSPACE_ERROR', `不支持的 Issue URL 协议:${parsedUrl.protocol}`))
  }
  if (!isGitHubHost(parsedUrl.host)) {
    return err(makeError('WORKSPACE_ERROR', `不是 GitHub host:${parsedUrl.hostname}(${url})`))
  }

  const m = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(parsedUrl.pathname)
  if (m === null) {
    return err(makeError('WORKSPACE_ERROR', `无法解析 Issue URL:${url}`))
  }
  const owner = m[1] as string
  const repo = m[2] as string
  const number = Number(m[3])
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    return err(makeError('WORKSPACE_ERROR', `Issue URL 的 owner/repo 非法:${owner}/${repo}`))
  }

  const authority = parsedUrl.host.toLowerCase()
  return ok({ remoteUrl: `${parsedUrl.protocol}//${authority}/${owner}/${repo}.git`, number })
}

interface RawPullRequest {
  readonly number: number
  readonly html_url?: string
  readonly state?: string
  readonly merged?: boolean
  readonly merged_at?: string | null
  readonly merge_commit_sha?: string | null
  readonly mergeable?: boolean | null
  readonly mergeable_state?: string | null
  readonly closed_at?: string | null
  readonly head?: {
    readonly ref?: string
    readonly sha?: string
    readonly repo?: { readonly full_name?: string } | null
  }
  readonly base?: {
    readonly ref?: string
    readonly sha?: string
    readonly repo?: { readonly full_name?: string } | null
  }
}

/** 合并回执不能用别的仓库的同号 PR，也不能从请求重建一个缺失的身份。 */
function mergedPullRequestMatchesRepo(
  pr: RawPullRequest,
  target: ParsedRemote,
  number: number,
): boolean {
  const repo = pr.base?.repo?.full_name
  const url = pr.html_url
  if (repo === undefined && url === undefined) return false
  if (
    repo !== undefined &&
    (typeof repo !== 'string' ||
      repo.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase())
  )
    return false
  if (url === undefined) return true
  if (typeof url !== 'string') return false
  try {
    const reported = new URL(url)
    const expected = new URL(pullRequestUrlFor(target, number))
    return (
      reported.origin === expected.origin &&
      reported.username === '' &&
      reported.password === '' &&
      reported.pathname.toLowerCase().replace(/\/$/, '') === expected.pathname.toLowerCase()
    )
  } catch {
    return false
  }
}

interface RawCheckRun {
  readonly id: number
  readonly name: string
  readonly head_sha?: string
  readonly status: string
  readonly conclusion: string | null
  readonly details_url?: string
  readonly started_at?: string
  readonly completed_at?: string
  readonly check_suite?: { readonly id?: number }
  readonly app?: { readonly id?: number; readonly slug?: string }
  readonly output?: {
    readonly title?: string | null
    readonly summary?: string | null
    readonly text?: string | null
  }
}

interface RawActionsRun {
  readonly id: number
  readonly workflow_id?: number
  readonly path?: string
  readonly name?: string
  readonly head_sha: string
  readonly check_suite_id: number
  readonly run_attempt: number
  readonly status: string
  readonly conclusion: string | null
  readonly event?: string
  readonly pull_requests?: readonly {
    readonly number?: number
    readonly head?: { readonly sha?: string }
  }[]
}

interface RawActionsJob {
  readonly check_run_url?: string
  readonly head_sha?: string
  readonly run_id?: number
  readonly run_attempt?: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
}

function actionsRunMatches(run: RawActionsRun, sha: string): boolean {
  return (
    run.head_sha === sha &&
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0 &&
    run.status === 'completed' &&
    run.conclusion !== null &&
    !['success', 'skipped', 'neutral'].includes(run.conclusion)
  )
}

function actionsWorkflowGroupKey(workflow: RawActionsRun): string {
  if (positiveId(workflow.workflow_id)) return `wf_id:${workflow.workflow_id}`
  if (typeof workflow.path === 'string' && workflow.path.trim() !== '') {
    return `wf_path:${workflow.path.trim()}`
  }
  if (typeof workflow.name === 'string' && workflow.name.trim() !== '') {
    return `wf_name:${workflow.name.trim()}`
  }
  return 'wf_default'
}

function compareActionsRunOrder(a: RawActionsRun, b: RawActionsRun): number {
  if (a.id !== b.id) return a.id - b.id
  return a.run_attempt - b.run_attempt
}

function compareActionsCheckOrder(
  aWorkflow: RawActionsRun | undefined,
  aCheck: RawCheckRun,
  bWorkflow: RawActionsRun | undefined,
  bCheck: RawCheckRun,
): number {
  const aRunId = aWorkflow?.id ?? 0
  const bRunId = bWorkflow?.id ?? 0
  if (aRunId !== bRunId) return aRunId - bRunId
  const aAttempt = aWorkflow?.run_attempt ?? 0
  const bAttempt = bWorkflow?.run_attempt ?? 0
  if (aAttempt !== bAttempt) return aAttempt - bAttempt
  return aCheck.id - bCheck.id
}

function checkFailClosedPriority(conclusion: string): number {
  switch (conclusion) {
    case 'failure':
    case 'startup_failure':
    case 'action_required':
    case 'stale':
    case 'error':
    case 'unknown':
      return 6
    case 'neutral':
    case 'skipped':
      return 5
    case 'timed_out':
    case 'cancelled':
      return 4
    case 'pending':
      return 3
    case 'success':
      return 1
    default:
      return 6
  }
}

function aggregateRequiredCheckRuns(
  checks: readonly RawCheckRun[],
  suiteWorkflows: ReadonlyMap<number, RawActionsRun>,
): readonly RawCheckRun[] {
  const byName = new Map<string, RawCheckRun>()
  for (const check of checks) {
    const existing = byName.get(check.name)
    if (existing === undefined) {
      byName.set(check.name, check)
      continue
    }
    const existRank = checkFailClosedPriority(checkConclusion(existing))
    const candRank = checkFailClosedPriority(checkConclusion(check))
    if (candRank > existRank) {
      byName.set(check.name, check)
      continue
    }
    if (candRank === existRank) {
      const existWf =
        existing.check_suite?.id !== undefined
          ? suiteWorkflows.get(existing.check_suite.id)
          : undefined
      const candWf =
        check.check_suite?.id !== undefined ? suiteWorkflows.get(check.check_suite.id) : undefined
      if (compareActionsCheckOrder(existWf, existing, candWf, check) < 0) {
        byName.set(check.name, check)
      }
    }
  }
  return [...byName.values()]
}

interface RawCommitStatus {
  readonly id: number
  readonly context: string
  readonly state: string
  readonly target_url?: string
  readonly description?: string | null
}

interface CommitCheckSnapshot {
  readonly checks: readonly RawCheckRun[]
  readonly statuses: readonly RawCommitStatus[]
  readonly workflows: ReadonlyMap<number, RawActionsRun>
  readonly suiteWorkflows: ReadonlyMap<number, RawActionsRun>
  readonly actionsPending: boolean
  readonly activePullRequestWorkflow: boolean
}

export type CheckEvidenceIssue = 'ambiguous' | 'stale' | 'unavailable'

export interface CheckEvidence {
  readonly source: RequiredCheckFact['source']
  readonly id: string
  readonly conclusion: string
}

type CheckEvidenceList = readonly [CheckEvidence, ...CheckEvidence[]]
type CheckEvidenceIssues = Map<string, CheckEvidenceIssue>

function recordCheckIssue(
  issues: CheckEvidenceIssues | undefined,
  name: string,
  issue: CheckEvidenceIssue,
): boolean {
  if (issues === undefined) return false
  if (!issues.has(name) || issue === 'ambiguous') issues.set(name, issue)
  return true
}

function recordSuiteIssue(
  issues: CheckEvidenceIssues | undefined,
  checks: readonly RawCheckRun[],
  issue: CheckEvidenceIssue,
): boolean {
  if (issues === undefined) return false
  for (const { name } of checks) recordCheckIssue(issues, name, issue)
  return true
}

interface PullRequestObservation {
  readonly number: number
  readonly url: string
  readonly state: 'open' | 'closed'
  readonly merged?: boolean
  readonly mergeCommitSha?: string | null
  readonly mergeable?: boolean | null
  readonly mergeableState?: string | null
  readonly headBranch: string
  readonly baseBranch: string
  readonly headSha: string
  readonly baseSha?: string | null
}

function isOpenState(value: string | undefined): 'open' | 'closed' | null {
  return value === 'open' || value === 'closed' ? value : null
}

export function validHeadSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
}

function checkConclusion(run: RawCheckRun): string {
  return run.status === 'completed' ? (run.conclusion ?? 'unknown') : 'pending'
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isPullRequestWorkflow(workflow: RawActionsRun): boolean {
  return workflow.event === 'pull_request' || workflow.event === 'pull_request_target'
}

function workflowBelongsToPullRequest(
  workflow: RawActionsRun,
  number: number | undefined,
  sha: string,
): boolean {
  return (
    number === undefined ||
    (isPullRequestWorkflow(workflow) &&
      Array.isArray(workflow.pull_requests) &&
      workflow.pull_requests.some((pull) => pull?.number === number && pull.head?.sha === sha))
  )
}

const CHECK_STATUSES = ['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']
const CHECK_CONCLUSIONS = [
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]

function verdict(conclusion: string): 'pending' | 'passed' | 'failed' {
  if (conclusion === 'pending') return 'pending'
  return ['success', 'skipped', 'neutral'].includes(conclusion) ? 'passed' : 'failed'
}

export class GitHubProvider
  implements
    PullRequestGateway,
    PullRequestMergeGateway,
    PullRequestStateGateway,
    CiGateway,
    RequiredCheckGateway,
    IssueGateway
{
  private readonly apiRootOverride: string | undefined
  private readonly apiRootEnv: string | undefined
  /**
   * 显式 token 的「给了」标记与值。
   *
   * 用包装对象而不是 `string | null | undefined`：`null`(强制无凭据)与
   * 「未传」(走 resolver)必须可区分 —— 测试靠 `token: null` 断言零请求。
   */
  private readonly explicitToken: { readonly value: string | undefined } | undefined
  private readonly tokenResolver: TokenResolver
  private readonly fetchFn: typeof fetch
  private readonly apiRootsEnv: string | undefined
  /** 仅接受部署方逐项批准的企业端点，不把仓库或 Issue 内容当作端点授权。 */
  private readonly enterpriseQueueAuthorities = new Set(
    (process.env.KEEL_GHES_MERGE_QUEUE_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  )

  private apiRootEnvBoundHost: string | undefined
  /** 按 host/authority 缓存成功解析的凭据。 */
  private readonly tokenCache = new Map<string, string>()
  private readonly readLimits = new Map<string, GitHubRateLimitFact>()
  /** 按 API origin + host + credential 共享实时配额状态（键经 SHA-256 隔离，不含明文凭据）。 */
  private readonly hostQuotas = new Map<string, HostQuotaRecord>()
  private readonly explicitReconcileQuotaReserve: number | undefined
  private readonly defaultReconcileQuotaReserve: number

  constructor(opts: GitHubProviderOptions = {}) {
    this.apiRootOverride = opts.apiRoot
    // 环境变量在构造时读一次，与 token 一致：进程生命周期内不变
    this.apiRootEnv = process.env.KEEL_GITHUB_API_ROOT
    this.apiRootsEnv = process.env.KEEL_GITHUB_API_ROOTS
    this.explicitToken = opts.token === undefined ? undefined : { value: opts.token ?? undefined }
    this.tokenResolver = opts.tokenResolver ?? resolveGitHubToken
    this.fetchFn = opts.fetchFn ?? fetch
    this.pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS
    this.pollTimeoutMs = opts.pollTimeoutMs ?? POLL_TIMEOUT_MS
    this.emptySettleMs = opts.emptySettleMs ?? EMPTY_SETTLE_MS
    this.explicitReconcileQuotaReserve =
      opts.reconcileQuotaReserve === undefined
        ? undefined
        : Math.max(0, Math.floor(opts.reconcileQuotaReserve))
    this.defaultReconcileQuotaReserve = defaultReconcileQuotaReserveFromEnv()
  }

  private effectiveQuotaReserve(limit: number | null): number {
    if (this.explicitReconcileQuotaReserve !== undefined) {
      return this.explicitReconcileQuotaReserve
    }
    if (this.defaultReconcileQuotaReserve <= 0) return 0
    if (limit !== null && limit > 0) {
      return Math.min(this.defaultReconcileQuotaReserve, Math.floor(limit * 0.2))
    }
    return this.defaultReconcileQuotaReserve
  }

  private recordQuotaHeaders(
    quotaKey: string,
    host: string,
    headers: Headers,
    nowMs: number,
  ): void {
    const remaining = parseNonNegativeHeaderInt(headers.get('x-ratelimit-remaining'))
    const resetSec = parseNonNegativeHeaderInt(headers.get('x-ratelimit-reset'))
    if (remaining === null || resetSec === null) return
    const resetMs = resetSec * 1000
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return
    const limit = parseNonNegativeHeaderInt(headers.get('x-ratelimit-limit'))
    for (const [key, entry] of this.hostQuotas) {
      if (entry.resetMs <= nowMs) this.hostQuotas.delete(key)
    }
    this.hostQuotas.set(quotaKey, {
      host,
      limit,
      remaining,
      resetMs,
      observedAtMs: nowMs,
    })
  }

  /** 返回按主机共享的脱敏 REST 配额快照（不含任何 token 或凭据摘要），供健康心跳与压测观测。 */
  getHostQuotaSnapshot(nowMs = Date.now()): readonly GitHubHostQuotaSnapshot[] {
    const out: GitHubHostQuotaSnapshot[] = []
    for (const [key, entry] of this.hostQuotas) {
      if (entry.resetMs <= nowMs) {
        this.hostQuotas.delete(key)
        continue
      }
      const reserve = this.effectiveQuotaReserve(entry.limit)
      out.push({
        host: entry.host,
        limit: entry.limit,
        remaining: entry.remaining,
        reservedForReconciliation: reserve,
        resetAt: new Date(entry.resetMs).toISOString(),
        issueReadsDeferred: reserve > 0 && entry.remaining <= reserve,
        observedAt: new Date(entry.observedAtMs).toISOString(),
      })
    }
    return out.sort((a, b) => a.host.localeCompare(b.host))
  }

  /**
   * 按 host/authority 选 API 根：显式注入 > KEEL_GITHUB_API_ROOTS > KEEL_GITHUB_API_ROOT > apiRootForRemote。
   *
   * 空白或非 http(s) 的配置**不是「未设置」**：返回错误而不是静默回退。
   * 企业部署里把内网 remote 静默打到 api.github.com 是数据外流，不是便利。
   */
  private rootFor(target: RemoteTarget): Result<string> {
    const id = targetIdentity(target)
    const explicit = this.apiRootOverride
    if (explicit !== undefined) {
      const trimmed = explicit.trim()
      if (trimmed === '' || !/^https?:\/\//i.test(trimmed)) {
        return err(makeError('WORKSPACE_ERROR', 'apiRoot 非法:必须是非空的 http(s) 地址'))
      }
      return ok(trimmed.replace(/\/+$/, ''))
    }
    const perHostRoots = parseApiRootsMap(this.apiRootsEnv)
    if (!perHostRoots.ok) return perHostRoots
    const mappedRoot = perHostRoots.value.get(id.authority) ?? perHostRoots.value.get(id.host)
    if (mappedRoot !== undefined) return ok(mappedRoot)

    if (this.apiRootEnv !== undefined) {
      const trimmed = this.apiRootEnv.trim()
      if (trimmed === '' || !/^https?:\/\//i.test(trimmed)) {
        return err(
          makeError('WORKSPACE_ERROR', 'KEEL_GITHUB_API_ROOT 非法:必须是非空的 http(s) 地址'),
        )
      }
      if (this.apiRootEnvBoundHost !== undefined && this.apiRootEnvBoundHost !== id.authority) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `KEEL_GITHUB_API_ROOT 仅适用于单主机（已绑定 ${this.apiRootEnvBoundHost}，拒绝用于 ${id.authority}；请改用 KEEL_GITHUB_API_ROOTS）`,
          ),
        )
      }
      this.apiRootEnvBoundHost = id.authority
      return ok(trimmed.replace(/\/+$/, ''))
    }
    return ok(
      id.parsed !== undefined
        ? apiRootForRemote(id.parsed)
        : apiRootForHost(id.authority, id.scheme),
    )
  }

  private readonly pollIntervalMs: number
  private readonly pollTimeoutMs: number
  private readonly emptySettleMs: number

  private nativeQueueGraphql(parsed: ParsedRemote, restRoot: string): string | null {
    const { host, origin } = parsed
    const authority = parsed.authority ?? host
    if (origin !== `https://${authority}`) return null
    if (host === 'github.com' || isGheCloudHost(host)) {
      const canonical = host === 'github.com' ? DEFAULT_API_ROOT : `https://api.${host}`
      return authority === host && restRoot === canonical ? `${canonical}/graphql` : null
    }
    return this.enterpriseQueueAuthorities.has(authority) && restRoot === `${origin}/api/v3`
      ? `${origin}/api/graphql`
      : null
  }

  /**
   * 取某 host/authority 的 token。
   *
   * 显式 `opts.token`(含 `null`)优先级最高且不走 resolver —— 测试用它强制
   * 「无凭据」路径。否则按 host/authority 解析并缓存；resolver 抛错按无 token 处理，
   * 不把异常内容(可能含凭据)带出去。
   */
  private async tokenFor(target: RemoteTarget): Promise<string | undefined> {
    if (this.explicitToken !== undefined) return this.explicitToken.value

    const { tokenKey } = targetIdentity(target)
    const cached = this.tokenCache.get(tokenKey)
    return cached ?? this.resolveHostToken(tokenKey, this.tokenResolver)
  }

  private async resolveHostToken(
    tokenKey: string,
    resolver: TokenResolver,
  ): Promise<string | undefined> {
    let resolved: string | undefined
    try {
      resolved = await resolver(tokenKey)
    } catch {
      resolved = undefined
    }
    const token = resolved?.trim()
    if (!token) {
      this.tokenCache.delete(tokenKey)
      return undefined
    }
    if (this.explicitToken === undefined) this.tokenCache.set(tokenKey, token)
    return token
  }

  /** serve 每轮重读目标 authority 的凭据，使恢复或轮换对共享该 provider 的角色生效。 */
  async refreshHostCredential(host: string, resolver?: TokenResolver): Promise<boolean> {
    if (resolver === undefined && this.explicitToken !== undefined)
      return Boolean(this.explicitToken.value?.trim())
    return (
      (await this.resolveHostToken(
        targetIdentity(host).tokenKey,
        resolver ?? this.tokenResolver,
      )) !== undefined
    )
  }

  /** GitHub API 公共头。Authorization 只在此处出现,不进 URL/argv/日志 */
  private headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
  }
  /**
   * 统一请求入口（含同源重定向保护与受控状态透传）。
   *
   * 错误映射(design.md §7):
   *   401/非限流 403 → AUTH_FAILED;404 → NOT_FOUND;
   *   限流 403/429 → HARNESS_UNAVAILABLE，并保留规范化的限流事实;
   *   5xx 或网络层失败 → HARNESS_UNAVAILABLE，不能据此认定限流。
   *   确认不是限流后，allowStatuses 命中的状态码由调用方自行处理。
   */
  private async request(
    target: RemoteTarget,
    path: string,
    init: {
      method?: string
      body?: unknown
      allowStatuses?: readonly number[]
      reconciliationObservation?: true
      queueInspection?: true
      commentDeadline?: IssueCommentSendDeadline
      prCreationDispatch?: PrCreationDispatchControl & { readonly target: PrCreationDispatchTarget }
    } = {},
  ): Promise<Result<{ status: number; json: unknown; hasNextPage: boolean }>> {
    const id = targetIdentity(target)
    const method = (init.method ?? 'GET').toUpperCase()
    const token = await this.tokenFor(target)
    const targetPath = path.split('?')[0] ?? path
    const opFact = (
      category: ExternalFailureCategory,
      extra: {
        readonly httpStatus?: number
        readonly retryNotBeforeMs?: number
        readonly remoteEffectUnknown?: boolean
      } = {},
    ): ExternalOperationalFact => ({
      provider: 'github',
      category,
      method,
      targetHost: id.tokenKey,
      targetPath,
      ...(extra.httpStatus === undefined ? {} : { httpStatus: extra.httpStatus }),
      ...(extra.retryNotBeforeMs === undefined ? {} : { retryNotBeforeMs: extra.retryNotBeforeMs }),
      ...(extra.remoteEffectUnknown === undefined
        ? {}
        : { remoteEffectUnknown: extra.remoteEffectUnknown }),
    })
    const isReadMethod = method === 'GET' || method === 'HEAD'
    if (token === undefined) {
      return err(
        withOperationalFact(
          makeError(
            'AUTH_FAILED',
            `缺少 GitHub 凭据（${id.tokenKey}）：请配置 host 绑定环境变量（KEEL_GITHUB_TOKENS / KEEL_GITHUB_TOKEN_* / GH_ENTERPRISE_TOKEN` +
              `${id.host === 'github.com' ? ' / KEEL_GITHUB_TOKEN / GITHUB_TOKEN' : ''}），或执行 \`gh auth login --hostname ${id.host}\``,
          ),
          opFact('auth_denied', { remoteEffectUnknown: false }),
        ),
      )
    }
    const root = this.rootFor(target)
    if (!root.ok) return root
    const endpoint =
      path === '/graphql' && id.parsed
        ? this.nativeQueueGraphql(id.parsed, root.value)
        : `${root.value}${path}`
    if (!endpoint)
      return err(
        makeError('CAPABILITY_UNSUPPORTED', '未启用此受信主机的原生合并队列端点，无请求发出'),
      )
    const baseUrl = new URL(endpoint)
    const rootOrigin = new URL(root.value).origin
    const readScope =
      method !== 'GET'
        ? undefined
        : init.reconciliationObservation === true
          ? 'reconcile'
          : /^\/repos\/[^/]+\/[^/]+\/issues(?:[/?]|$)/.test(path)
            ? 'issue'
            : undefined
    // 局部缓存按实际 API origin、仓库主机和当前凭据隔离；键不进入错误、存储或日志。
    const quotaKey = createHash('sha256')
      .update(`quota\0${rootOrigin}\0${id.tokenKey}\0`)
      .update(token)
      .digest('hex')
    const readKey =
      readScope === undefined
        ? undefined
        : createHash('sha256')
            .update(`${readScope}\0${rootOrigin}\0${id.tokenKey}\0`)
            .update(token)
            .digest('hex')
    const nowBeforeFetch = Date.now()
    const readLimit = readKey === undefined ? undefined : this.readLimits.get(readKey)
    if (readLimit !== undefined && readLimit.notBeforeMs > nowBeforeFetch)
      return err({
        ...makeError(
          'HARNESS_UNAVAILABLE',
          `GitHub ${readScope === 'issue' ? 'Issue 读取' : 'PR 对账观察'}限流，重试时间 ${new Date(readLimit.notBeforeMs).toISOString()}`,
        ),
        rateLimit: readLimit,
        operationalFact: opFact('rate_limited', {
          httpStatus: readLimit.status,
          retryNotBeforeMs: readLimit.notBeforeMs,
          remoteEffectUnknown: false,
        }),
      })
    // 按主机共享配额保护：剩余配额跌至回执对账保留水位以下时，暂缓低优先级 Issue 扫描读取，
    // 确保 UNCERTAIN 回执对账、CI 检查观测与合并/回写动作仍保有充足配额。
    if (readScope === 'issue') {
      const hostQuota = this.hostQuotas.get(quotaKey)
      if (hostQuota !== undefined && hostQuota.resetMs > nowBeforeFetch) {
        const reserve = this.effectiveQuotaReserve(hostQuota.limit)
        if (reserve > 0 && hostQuota.remaining <= reserve) {
          const reserveLimit: GitHubRateLimitFact = {
            provider: 'github',
            status: 429,
            notBeforeMs: hostQuota.resetMs,
            basis: 'quota_reset',
          }
          return err({
            ...makeError(
              'HARNESS_UNAVAILABLE',
              `GitHub 主机 ${id.tokenKey} 剩余配额 ${hostQuota.remaining} 已触及回执对账保留水位（${reserve}），暂缓低优先级 Issue 读取至 ${new Date(hostQuota.resetMs).toISOString()}`,
            ),
            rateLimit: reserveLimit,
            operationalFact: opFact('rate_limited', {
              httpStatus: 429,
              retryNotBeforeMs: hostQuota.resetMs,
              remoteEffectUnknown: false,
            }),
          })
        }
      }
    }

    const doFetch = async (url: string): Promise<Result<Response>> => {
      try {
        const headers =
          init.body === undefined
            ? this.headers(token)
            : { ...this.headers(token), 'Content-Type': 'application/json' }
        const body = init.body === undefined ? undefined : JSON.stringify(init.body)
        const dispatch = init.prCreationDispatch
        if (dispatch !== undefined) {
          try {
            const current = await dispatch.checkCurrentAuthority(dispatch.target)
            if (current.ok !== true) {
              return err(
                withOperationalFact(
                  makeError('PR_DISPATCH_DENIED', '当前许可不允许发送创建 PR 请求', current.error),
                  opFact('dispatch_denied_before_send', { remoteEffectUnknown: false }),
                ),
              )
            }
          } catch {
            return err(
              withOperationalFact(
                makeError('PR_DISPATCH_DENIED', '无法确认当前创建 PR 许可，未发送请求'),
                opFact('dispatch_denied_before_send', { remoteEffectUnknown: false }),
              ),
            )
          }
        }
        const requestInit: RequestInit = {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        }
        const sendBeforeMs = init.commentDeadline?.sendBeforeMonotonicMs
        if (
          sendBeforeMs !== undefined &&
          (!Number.isFinite(sendBeforeMs) || performance.now() >= sendBeforeMs)
        ) {
          return err(
            withOperationalFact(
              makeError('STALE_EVIDENCE', ISSUE_COMMENT_DEADLINE_PASSED),
              opFact('dispatch_denied_before_send', { remoteEffectUnknown: false }),
            ),
          )
        }
        const response = await this.fetchFn(url, requestInit)
        return ok(response)
      } catch {
        // 刻意不透传错误对象:其信息可能包含完整 URL(含 query),虽无 token 也避免噪音
        return err(
          withOperationalFact(
            makeError('HARNESS_UNAVAILABLE', `GitHub API 请求失败:${path}`),
            opFact(isReadMethod ? 'transient_unavailable' : 'transport_ambiguous', {
              remoteEffectUnknown: !isReadMethod,
            }),
          ),
        )
      }
    }

    let fetched = await doFetch(baseUrl.toString())
    if (!fetched.ok) return fetched
    let res = fetched.value

    // 严禁把 Authorization 转发到跨源重定向目标（防御企业代理/SSO/外部域名泄露凭据）
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') ?? ''
      let redirectUrl: URL | undefined
      if (location.trim() !== '') {
        try {
          redirectUrl = new URL(location, baseUrl)
        } catch {
          redirectUrl = undefined
        }
      }
      if (
        redirectUrl === undefined ||
        redirectUrl.origin !== rootOrigin ||
        (method !== 'GET' && method !== 'HEAD')
      ) {
        return err(
          makeError('AUTH_FAILED', `GitHub API 重定向被拒绝(HTTP ${res.status})，拒绝跨源转发凭据`),
        )
      }
      fetched = await doFetch(redirectUrl.toString())
      if (!fetched.ok) return fetched
      res = fetched.value
      if (res.status >= 300 && res.status < 400) {
        return err(makeError('AUTH_FAILED', `GitHub API 连续重定向被拒绝(HTTP ${res.status})`))
      }
    }

    if (typeof res.url === 'string' && res.url !== '') {
      let finalOrigin: string | undefined
      try {
        finalOrigin = new URL(res.url).origin
      } catch {
        finalOrigin = undefined
      }
      if (finalOrigin !== rootOrigin) {
        return err(makeError('AUTH_FAILED', 'GitHub API 响应来源与预期 origin 不一致'))
      }
    }

    this.recordQuotaHeaders(quotaKey, id.tokenKey, res.headers, Date.now())

    // 先处理明确限流的响应，不能让临时不可查变成「远端能力不支持」。
    if (res.status === 403 || res.status === 429) {
      const now = Date.now()
      const rateLimit = githubRateLimitFact(res.status, res.headers, now, init.queueInspection)
      if (rateLimit !== undefined) {
        if (readKey !== undefined) {
          for (const [key, current] of this.readLimits) {
            if (current.notBeforeMs <= now) this.readLimits.delete(key)
          }
          const current = this.readLimits.get(readKey)
          if (current === undefined || rateLimit.notBeforeMs > current.notBeforeMs)
            this.readLimits.set(readKey, rateLimit)
        }
        return err({
          ...makeError('HARNESS_UNAVAILABLE', `GitHub API 暂不可用(HTTP ${res.status})`),
          rateLimit,
          operationalFact: opFact('rate_limited', {
            httpStatus: res.status,
            retryNotBeforeMs: rateLimit.notBeforeMs,
            remoteEffectUnknown: false,
          }),
        })
      }
    }

    if (init.allowStatuses?.includes(res.status) === true) {
      let allowedText = ''
      try {
        allowedText = await res.text()
      } catch {
        allowedText = ''
      }
      let allowedJson: unknown = null
      if (allowedText !== '') {
        try {
          allowedJson = JSON.parse(allowedText)
        } catch {
          allowedJson = null
        }
      }
      return ok({
        status: res.status,
        json: allowedJson,
        hasNextPage: false,
      })
    }

    if (res.status === 401 || res.status === 403) {
      return err(
        withOperationalFact(
          makeError('AUTH_FAILED', `GitHub 认证失败(HTTP ${res.status})`),
          opFact('auth_denied', { httpStatus: res.status, remoteEffectUnknown: false }),
        ),
      )
    }
    if (res.status === 404) {
      return err(
        withOperationalFact(
          makeError('NOT_FOUND', `GitHub 资源不存在:${path}`),
          opFact('resource_not_found_or_hidden', { httpStatus: 404, remoteEffectUnknown: false }),
        ),
      )
    }
    if (res.status >= 500) {
      return err(
        withOperationalFact(
          makeError('HARNESS_UNAVAILABLE', `GitHub API 暂不可用(HTTP ${res.status})`),
          opFact('transient_unavailable', {
            httpStatus: res.status,
            remoteEffectUnknown: !isReadMethod,
          }),
        ),
      )
    }

    let text: string
    try {
      text = await res.text()
    } catch {
      return err(
        withOperationalFact(
          makeError('HARNESS_UNAVAILABLE', 'GitHub API 响应读取失败'),
          opFact(isReadMethod ? 'transient_unavailable' : 'transport_ambiguous', {
            httpStatus: res.status,
            remoteEffectUnknown: !isReadMethod,
          }),
        ),
      )
    }
    try {
      const json: unknown = text === '' ? null : JSON.parse(text)
      return ok({
        status: res.status,
        json,
        hasNextPage: /;\s*rel="next"/.test(res.headers.get('link') ?? ''),
      })
    } catch {
      return err(
        withOperationalFact(
          makeError('PROTOCOL_ERROR', 'GitHub API 响应不是 JSON'),
          opFact('protocol_invalid', {
            httpStatus: res.status,
            remoteEffectUnknown: !isReadMethod,
          }),
        ),
      )
    }
  }

  async readJson(
    target: RemoteTarget,
    path: string,
  ): Promise<Result<{ status: number; json: unknown }>> {
    const response = await this.request(target, path)
    return response.ok ? ok({ status: response.value.status, json: response.value.json }) : response
  }

  /**
   * 按 head 分支查已有 PR —— 幂等的前提。
   *
   * head 过滤器必须是 `owner:branch`。实测(2026-08-23 验收):
   * `owner/repo:branch`(无论是否 %2F 编码)GitHub 一律返回空集,
   * 导致幂等查询永远落空、重复调用撞 422。
   */
  private async findExistingPr(
    target: ParsedRemote,
    input: PullRequestInput,
    reconciliationObservation?: true,
  ): Promise<Result<PullRequestInfo | null>> {
    const slug = `${target.owner}/${target.repo}`
    const sha = input.expectedHeadSha
    if (sha !== undefined && !validHeadSha(sha))
      return err(makeError('SCHEMA_VIOLATION', 'PR intent 的 expectedHeadSha 无效'))
    const query = new URLSearchParams({
      head: `${target.owner}:${input.headBranch}`,
      base: input.baseBranch,
      state: sha === undefined ? 'open' : 'all',
      per_page: String(LIST_PAGE_SIZE),
    })
    let open: Result<PullRequestInfo> | null = null
    for (let page = 1; page <= LIST_MAX_PAGES; page++) {
      query.set('page', String(page))
      const r = await this.request(
        target,
        `/repos/${slug}/pulls?${query}`,
        reconciliationObservation ? { reconciliationObservation } : undefined,
      )
      if (!r.ok) return r
      if (r.value.status !== 200 || !Array.isArray(r.value.json))
        return err(makeError('PROTOCOL_ERROR', 'GitHub PR 列表响应异常'))
      const prs: readonly RawPullRequest[] = r.value.json
      for (const pr of prs) {
        if (!positiveId(pr?.number))
          return err(makeError('PROTOCOL_ERROR', 'GitHub PR 列表缺少准确编号'))
        const existing = {
          number: pr.number,
          url: pr.html_url ?? pullRequestUrlFor(target, pr.number),
          created: false,
        }
        if (sha === undefined) return ok(existing)
        if (!isOpenState(pr.state) || !pr.head?.ref || !pr.base?.ref || !validHeadSha(pr.head.sha))
          return err(makeError('PROTOCOL_ERROR', `PR #${pr.number} 缺少状态或分支绑定`))
        if (pr.head.ref !== input.headBranch || pr.base.ref !== input.baseBranch) continue
        if (pr.state === 'closed' && (pr.head.sha !== sha || pr.merged_at === null)) continue
        const sourceRepo = pr.head.repo?.full_name
        if (typeof sourceRepo !== 'string' || !sourceRepo)
          return err(makeError('STALE_EVIDENCE', `PR #${pr.number} 缺少来源仓库`))
        if (sourceRepo.toLowerCase() !== slug.toLowerCase()) continue
        if (pr.state === 'open') {
          open =
            pr.head.sha === sha
              ? ok(existing)
              : err(
                  makeError(
                    'CONFLICT',
                    `开放 PR #${pr.number} 的 head (${pr.head.sha}) 与 intent (${sha}) 不一致`,
                  ),
                )
          continue
        }
        const delivered = await this.mergedDeliveryOnBase(
          target,
          input,
          pr.number,
          reconciliationObservation,
        )
        if (!delivered.ok) return delivered
        if (delivered.value) return ok(existing)
      }
      if (!r.value.hasNextPage && prs.length < LIST_PAGE_SIZE) return open ?? ok(null)
    }
    return err(makeError('STALE_EVIDENCE', 'PR 列表超过分页上限，无法确认是否已经交付'))
  }

  private async mergedDeliveryOnBase(
    target: ParsedRemote,
    input: PullRequestInput,
    number: number,
    reconciliationObservation?: true,
  ): Promise<Result<boolean>> {
    const detail = await this.getPullRequest({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number,
      ...(reconciliationObservation ? { reconciliationObservation } : {}),
    })
    if (!detail.ok) return detail
    const pr = detail.value
    if (
      pr.state !== 'closed' ||
      pr.headSha !== input.expectedHeadSha ||
      pr.headBranch !== input.headBranch ||
      pr.baseBranch !== input.baseBranch
    )
      return err(makeError('STALE_EVIDENCE', `历史 PR #${number} 的交付绑定已变化`))
    if (!pr.merged) return ok(false)
    if (!validHeadSha(pr.mergeSha))
      return err(makeError('STALE_EVIDENCE', `已合并 PR #${number} 缺少合并 SHA`))
    const comparison = await this.request(
      target,
      `/repos/${target.owner}/${target.repo}/compare/${pr.mergeSha}...${encodeURIComponent(input.baseBranch)}?per_page=1`,
      reconciliationObservation ? { reconciliationObservation } : undefined,
    )
    if (!comparison.ok) return comparison
    const body = comparison.value.json
    if (
      comparison.value.status === 200 &&
      typeof body === 'object' &&
      body !== null &&
      'status' in body
    ) {
      if (body.status === 'ahead' || body.status === 'identical') return ok(true)
      if (body.status === 'behind' || body.status === 'diverged') return ok(false)
    }
    return err(makeError('STALE_EVIDENCE', `无法核实目标分支是否包含 PR #${number} 的合并提交`))
  }

  /**
   * 按来源仓库、head 分支、base 分支与可选 `expectedHeadSha` 只读回查远端是否已存在对应 PR
   * （含已合并且目标基线仍包含其合并提交的历史 PR）；不发起 `POST /pulls` 写请求。
   */
  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    if (!input.headBranch.startsWith('ai/')) {
      return err(makeError('PERMISSION_DENIED', `只允许查询 ai/* 分支 PR,收到:${input.headBranch}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    return this.findExistingPr(parsed.value, input, true)
  }

  async createPullRequest(
    input: PullRequestInput,
    dispatch: PrCreationDispatchControl,
  ): Promise<Result<PullRequestInfo>> {
    const write = { ...input }
    if (!write.headBranch.startsWith('ai/')) {
      return err(
        makeError('PERMISSION_DENIED', `只允许为 ai/* 分支创建 PR,收到:${write.headBranch}`),
      )
    }
    const parsed = parseRemoteUrl(write.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const checkCurrentAuthority = dispatch?.checkCurrentAuthority
    if (typeof checkCurrentAuthority !== 'function')
      return err(makeError('PR_DISPATCH_DENIED', '未提供创建 PR 的当前许可检查'))

    const existing = await this.findExistingPr(parsed.value, write)
    if (!existing.ok) return existing
    if (existing.value !== null) return ok(existing.value)

    const created = await this.request(parsed.value, `/repos/${slug}/pulls`, {
      method: 'POST',
      body: {
        title: write.title,
        body: write.body,
        head: write.headBranch,
        base: write.baseBranch,
      },
      prCreationDispatch: {
        checkCurrentAuthority,
        target: {
          repoId: write.repoId,
          remoteUrl: write.remoteUrl,
          baseBranch: write.baseBranch,
          headBranch: write.headBranch,
          ...(write.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: write.expectedHeadSha }),
        },
      },
    })
    if (!created.ok) return created
    const createHost = targetIdentity(parsed.value).tokenKey
    const createPath = `/repos/${slug}/pulls`
    const createBody = created.value.json as { message?: unknown } | null
    const createRawMessage = typeof createBody?.message === 'string' ? createBody.message : ''
    const createSecrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    const createMessage = sanitizeCiDiagnosticText(createRawMessage, createSecrets, 500)
    if (created.value.status === 405 || created.value.status === 409) {
      return err(
        withOperationalFact(
          makeError(
            'CONFLICT',
            createMessage === '' ? `创建 PR 冲突（HTTP ${created.value.status}）` : createMessage,
          ),
          {
            provider: 'github',
            category: 'conflict_or_rule_change',
            httpStatus: created.value.status,
            method: 'POST',
            targetHost: createHost,
            targetPath: createPath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (created.value.status === 422) {
      return err(
        withOperationalFact(
          makeError(
            'SCHEMA_VIOLATION',
            createMessage === '' ? '创建 PR 参数或远端规则校验未通过（HTTP 422）' : createMessage,
          ),
          {
            provider: 'github',
            category: 'validation_rejected',
            httpStatus: 422,
            method: 'POST',
            targetHost: createHost,
            targetPath: createPath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (created.value.status !== 201) {
      return err(
        withOperationalFact(
          makeError('WORKSPACE_ERROR', `创建 PR 返回非预期状态 HTTP ${created.value.status}`),
          {
            provider: 'github',
            category: 'transient_unavailable',
            httpStatus: created.value.status,
            method: 'POST',
            targetHost: createHost,
            targetPath: createPath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    const pr = created.value.json as { number: number; html_url: string }
    return ok({ number: pr.number, url: pr.html_url, created: true })
  }

  /**
   * 受控 PR 合并 —— 精确绑定 expectedHeadSha 与 mergeMethod，拒绝盲合。
   */
  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    }
    if (!validHeadSha(input.expectedHeadSha)) {
      return err(makeError('SCHEMA_VIOLATION', '合并 PR 需要完整的 40 位 head SHA'))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const response = await this.request(
      parsed.value,
      `/repos/${slug}/pulls/${input.prNumber}/merge`,
      {
        method: 'PUT',
        body: {
          sha: input.expectedHeadSha,
          merge_method: input.mergeMethod,
          ...(input.commitTitle === undefined ? {} : { commit_title: input.commitTitle }),
          ...(input.commitMessage === undefined ? {} : { commit_message: input.commitMessage }),
        },
      },
    )
    if (!response.ok) return response
    const body = response.value.json as {
      merged?: unknown
      sha?: unknown
      message?: unknown
    } | null
    const rawMessage = typeof body?.message === 'string' ? body.message : ''
    const secrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    const message = sanitizeCiDiagnosticText(rawMessage, secrets, 500)
    const mergeHost = targetIdentity(parsed.value).tokenKey
    const mergePath = `/repos/${slug}/pulls/${input.prNumber}/merge`
    if (response.value.status === 405 || response.value.status === 409) {
      return err(
        withOperationalFact(
          makeError(
            'CONFLICT',
            message === ''
              ? `合并 PR #${input.prNumber} 冲突（HTTP ${response.value.status}）`
              : message,
          ),
          {
            provider: 'github',
            category: 'conflict_or_rule_change',
            httpStatus: response.value.status,
            method: 'PUT',
            targetHost: mergeHost,
            targetPath: mergePath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (response.value.status === 422) {
      return err(
        withOperationalFact(
          makeError(
            'SCHEMA_VIOLATION',
            message === '' ? `合并 PR #${input.prNumber} 参数被拒绝` : message,
          ),
          {
            provider: 'github',
            category: 'validation_rejected',
            httpStatus: 422,
            method: 'PUT',
            targetHost: mergeHost,
            targetPath: mergePath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (response.value.status !== 200) {
      return err(
        withOperationalFact(
          makeError(
            'WORKSPACE_ERROR',
            `合并 PR #${input.prNumber} 返回非预期状态 HTTP ${response.value.status}`,
          ),
          {
            provider: 'github',
            category: 'transient_unavailable',
            httpStatus: response.value.status,
            method: 'PUT',
            targetHost: mergeHost,
            targetPath: mergePath,
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    const sha = typeof body?.sha === 'string' ? body.sha : undefined
    if (body?.merged !== true || !validHeadSha(sha)) {
      return err(
        withOperationalFact(
          makeError(
            'PROTOCOL_ERROR',
            `GitHub 合并 PR #${input.prNumber} 响应缺少 merged=true 或 merge SHA`,
          ),
          {
            provider: 'github',
            category: 'protocol_invalid',
            httpStatus: response.value.status,
            method: 'PUT',
            targetHost: mergeHost,
            targetPath: mergePath,
            remoteEffectUnknown: true,
          },
        ),
      )
    }
    return ok({
      merged: true,
      sha,
      message: message === '' ? 'Pull Request successfully merged' : message,
    })
  }

  /**
   * 通过 GitHub 原生 GraphQL `enqueuePullRequest` 将精确绑定 repository / PR / base / head 的 PR 入队。
   * 仅在受信的标准 GitHub / GHE GraphQL 端点执行；禁用 jump/bypass；只表示入队受理而非已合并。
   */
  async enqueuePullRequestMergeQueue(
    input: PullRequestMergeQueueEnqueueInput,
  ): Promise<Result<PullRequestMergeQueueEnqueueResult>> {
    if (!positiveId(input.prNumber) || input.prNumber > 2_147_483_647) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    }
    const expectedHeadSha = input.expectedHeadSha.toLowerCase()
    const expectedBaseBranch = input.expectedBaseBranch.trim()
    if (!validHeadSha(expectedHeadSha)) {
      return err(makeError('SCHEMA_VIOLATION', '原生合并队列入队需要完整的 40 位 expectedHeadSha'))
    }
    if (expectedBaseBranch === '') {
      return err(makeError('SCHEMA_VIOLATION', '原生合并队列入队需要非空 expectedBaseBranch'))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { host, owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const root = this.rootFor(parsed.value)
    if (!root.ok) return root
    if (!this.nativeQueueGraphql(parsed.value, root.value)) {
      return err(
        withOperationalFact(
          makeError(
            'CAPABILITY_UNSUPPORTED',
            `目标主机 ${host} 未验证原生 GitHub GraphQL 合并队列端点，未发送入队请求`,
          ),
          {
            provider: 'github',
            category: 'dispatch_denied_before_send',
            remoteEffectUnknown: false,
          },
        ),
      )
    }

    const secrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    const lookupRes = await this.request(parsed.value, '/graphql', {
      method: 'POST',
      body: {
        query: /* GraphQL */ `
          query KeelMergeQueueEnqueueLookup($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              nameWithOwner
              pullRequest(number: $number) {
                id
                number
                state
                merged
                headRefOid
                baseRefName
                isMergeQueueEnabled
                isInMergeQueue
                mergeQueueEntry {
                  id
                  state
                  position
                }
              }
            }
          }
        `,
        variables: { owner, repo, number: input.prNumber },
      },
    })
    if (!lookupRes.ok) return lookupRes
    if (lookupRes.value.status !== 200) {
      return err(
        withOperationalFact(
          makeError(
            'WORKSPACE_ERROR',
            `查询 PR #${input.prNumber} GraphQL 入队前提返回 HTTP ${lookupRes.value.status}`,
          ),
          {
            provider: 'github',
            category: 'transient_unavailable',
            httpStatus: lookupRes.value.status,
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    const lookupJson = lookupRes.value.json as {
      data?: {
        repository?: {
          nameWithOwner?: unknown
          pullRequest?: {
            id?: unknown
            number?: unknown
            state?: unknown
            merged?: unknown
            headRefOid?: unknown
            baseRefName?: unknown
            isMergeQueueEnabled?: unknown
            isInMergeQueue?: unknown
            mergeQueueEntry?: {
              id?: unknown
              state?: unknown
              position?: unknown
            } | null
          } | null
        } | null
      }
      errors?: Array<{ message?: unknown }>
    } | null
    if (Array.isArray(lookupJson?.errors) && lookupJson.errors.length > 0) {
      const msg = sanitizeCiDiagnosticText(
        lookupJson.errors.map((e) => (typeof e?.message === 'string' ? e.message : '')).join('; '),
        secrets,
        500,
      )
      return err(makeError('WORKSPACE_ERROR', msg || 'GraphQL 查询 PR 入队状态失败'))
    }
    const repoNode = lookupJson?.data?.repository
    const prNode = repoNode?.pullRequest
    if (
      repoNode === null ||
      repoNode === undefined ||
      typeof repoNode.nameWithOwner !== 'string' ||
      repoNode.nameWithOwner.toLowerCase() !== slug.toLowerCase() ||
      prNode === null ||
      prNode === undefined ||
      typeof prNode.id !== 'string' ||
      prNode.id.length === 0 ||
      prNode.number !== input.prNumber
    ) {
      return err(makeError('NOT_FOUND', `未找到绑定的 ${slug}#${input.prNumber} GraphQL PR 对象`))
    }
    if (
      typeof prNode.merged !== 'boolean' ||
      typeof prNode.isMergeQueueEnabled !== 'boolean' ||
      typeof prNode.isInMergeQueue !== 'boolean' ||
      prNode.mergeQueueEntry === undefined
    )
      return err(makeError('PROTOCOL_ERROR', 'PR 队列能力或成员关系不完整，未发送入队请求'))
    if (prNode.merged === true || prNode.state !== 'OPEN') {
      return err(
        withOperationalFact(
          makeError(
            'CONFLICT',
            `PR #${input.prNumber} 当前状态为 ${String(prNode.state ?? 'unknown')}${prNode.merged === true ? '（已合并）' : ''}，不能入队`,
          ),
          {
            provider: 'github',
            category: 'conflict_or_rule_change',
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (prNode.baseRefName !== expectedBaseBranch) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `PR #${input.prNumber} 目标分支为 ${String(prNode.baseRefName ?? '未知')}，与期望 ${expectedBaseBranch} 不一致`,
        ),
      )
    }
    const actualHead =
      typeof prNode.headRefOid === 'string' ? prNode.headRefOid.toLowerCase() : null
    if (actualHead !== expectedHeadSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `PR #${input.prNumber} head SHA ${actualHead ?? '未知'} 与期望 ${expectedHeadSha} 不一致`,
        ),
      )
    }
    if (
      prNode.isInMergeQueue === true ||
      (prNode.mergeQueueEntry !== null && prNode.mergeQueueEntry !== undefined)
    ) {
      const entry = prNode.mergeQueueEntry
      return ok({
        state: 'already_queued',
        entryId: typeof entry?.id === 'string' ? entry.id : null,
        entryState: typeof entry?.state === 'string' ? entry.state : 'QUEUED',
        position: typeof entry?.position === 'number' ? entry.position : null,
        headSha: expectedHeadSha,
        baseBranch: expectedBaseBranch,
      })
    }
    if (prNode.isMergeQueueEnabled === false) {
      return err(
        withOperationalFact(
          makeError('CONFLICT', `分支 ${expectedBaseBranch} 未启用 GitHub Merge Queue`),
          {
            provider: 'github',
            category: 'conflict_or_rule_change',
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    if (typeof prNode.id !== 'string' || prNode.id.length === 0) {
      return err(makeError('PROTOCOL_ERROR', `PR #${input.prNumber} 缺少 GraphQL 节点 id`))
    }

    const enqueueRes = await this.request(parsed.value, '/graphql', {
      method: 'POST',
      body: {
        query: /* GraphQL */ `
          mutation KeelEnqueuePullRequest($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
            enqueuePullRequest(
              input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }
            ) {
              mergeQueueEntry {
                id
                state
                position
              }
            }
          }
        `,
        variables: {
          pullRequestId: prNode.id,
          expectedHeadOid: expectedHeadSha,
        },
      },
    })
    if (!enqueueRes.ok) {
      return err({
        ...enqueueRes.error,
        operationalFact: {
          ...(enqueueRes.error.operationalFact ?? {
            provider: 'github',
            category: 'transient_unavailable',
          }),
          method: 'POST',
          targetHost: targetIdentity(parsed.value).tokenKey,
          targetPath: '/graphql',
          remoteEffectUnknown: true,
        },
      })
    }
    if (enqueueRes.value.status !== 200) {
      return err(
        withOperationalFact(
          makeError(
            'HARNESS_UNAVAILABLE',
            `enqueuePullRequest 返回 HTTP ${enqueueRes.value.status}，保持只读对账`,
          ),
          {
            provider: 'github',
            category: 'transient_unavailable',
            httpStatus: enqueueRes.value.status,
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: true,
          },
        ),
      )
    }
    const enqueueJson = enqueueRes.value.json as {
      data?: {
        enqueuePullRequest?: {
          mergeQueueEntry?: {
            id?: unknown
            state?: unknown
            position?: unknown
          } | null
        } | null
      }
      errors?: Array<{ message?: unknown }>
    } | null
    if (Array.isArray(enqueueJson?.errors) && enqueueJson.errors.length > 0) {
      const msg = sanitizeCiDiagnosticText(
        enqueueJson.errors.map((e) => (typeof e?.message === 'string' ? e.message : '')).join('; '),
        secrets,
        500,
      )
      const isConflict =
        /merge queue|already|cannot be (?:en)?queued|expectedhead|not open|protection|ruleset|required status check|status checks?|not mergeable|unmergeable|branch is behind|out-of-date/i.test(
          msg,
        )
      return err(
        withOperationalFact(
          makeError(
            isConflict ? 'CONFLICT' : 'WORKSPACE_ERROR',
            msg || 'GraphQL enqueuePullRequest 被拒绝',
          ),
          {
            provider: 'github',
            category: isConflict ? 'conflict_or_rule_change' : 'validation_rejected',
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: false,
          },
        ),
      )
    }
    const entry = enqueueJson?.data?.enqueuePullRequest?.mergeQueueEntry
    if (entry === undefined || entry === null) {
      return err(
        withOperationalFact(
          makeError(
            'PROTOCOL_ERROR',
            `PR #${input.prNumber} enqueuePullRequest 响应缺少 mergeQueueEntry`,
          ),
          {
            provider: 'github',
            category: 'protocol_invalid',
            httpStatus: enqueueRes.value.status,
            method: 'POST',
            targetHost: targetIdentity(parsed.value).tokenKey,
            targetPath: '/graphql',
            remoteEffectUnknown: true,
          },
        ),
      )
    }
    return ok({
      state: 'enqueued',
      entryId: typeof entry.id === 'string' ? entry.id : null,
      entryState: typeof entry.state === 'string' ? entry.state : 'QUEUED',
      position: typeof entry.position === 'number' ? entry.position : null,
      headSha: expectedHeadSha,
      baseBranch: expectedBaseBranch,
    })
  }

  /**
   * 尝试通过 GraphQL `dequeuePullRequest` 取消仍处于队列中的条目；若已移出或已合并如实返回 `not_queued`。
   */
  async dequeuePullRequestMergeQueue(
    input: PullRequestMergeQueueDequeueInput,
  ): Promise<Result<PullRequestMergeQueueDequeueResult>> {
    if (!positiveId(input.prNumber) || input.prNumber > 2_147_483_647) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { host, owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const root = this.rootFor(parsed.value)
    if (!root.ok) return root
    if (!this.nativeQueueGraphql(parsed.value, root.value)) {
      return err(
        makeError('WORKSPACE_ERROR', `目标主机 ${host} 未验证原生 GitHub GraphQL 合并队列端点`),
      )
    }
    const secrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    let resolvedEntryId =
      typeof input.entryId === 'string' && input.entryId.length > 0 ? input.entryId : null
    const lookupRes = await this.request(parsed.value, '/graphql', {
      method: 'POST',
      body: {
        query: /* GraphQL */ `
          query KeelMergeQueueDequeueLookup($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              nameWithOwner
              pullRequest(number: $number) {
                id
                number
                state
                merged
                headRefOid
                isInMergeQueue
                mergeQueueEntry { id }
              }
            }
          }
        `,
        variables: { owner, repo, number: input.prNumber },
      },
    })
    if (!lookupRes.ok) return lookupRes
    if (lookupRes.value.status !== 200) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `查询 PR #${input.prNumber} 队列条目返回 HTTP ${lookupRes.value.status}`,
        ),
      )
    }
    const lookupJson = lookupRes.value.json as {
      data?: {
        repository?: {
          nameWithOwner?: unknown
          pullRequest?: {
            id?: unknown
            number?: unknown
            state?: unknown
            merged?: unknown
            headRefOid?: unknown
            isInMergeQueue?: unknown
            mergeQueueEntry?: { id?: unknown } | null
          } | null
        } | null
      }
      errors?: Array<{ message?: unknown }>
    } | null
    if (Array.isArray(lookupJson?.errors) && lookupJson.errors.length > 0) {
      const msg = sanitizeCiDiagnosticText(
        lookupJson.errors.map((e) => (typeof e?.message === 'string' ? e.message : '')).join('; '),
        secrets,
        500,
      )
      return err(makeError('WORKSPACE_ERROR', msg || 'GraphQL 查询退队目标失败'))
    }
    const repoNode = lookupJson?.data?.repository
    const prNode = repoNode?.pullRequest
    if (
      repoNode === null ||
      repoNode === undefined ||
      typeof repoNode.nameWithOwner !== 'string' ||
      repoNode.nameWithOwner.toLowerCase() !== slug.toLowerCase() ||
      prNode === null ||
      prNode === undefined ||
      typeof prNode.id !== 'string' ||
      prNode.id.length === 0 ||
      prNode.number !== input.prNumber
    ) {
      return err(makeError('NOT_FOUND', `未找到绑定的 ${slug}#${input.prNumber} GraphQL PR 对象`))
    }
    if (
      typeof prNode.merged !== 'boolean' ||
      typeof prNode.state !== 'string' ||
      typeof prNode.isInMergeQueue !== 'boolean' ||
      prNode.mergeQueueEntry === undefined
    )
      return err(makeError('PROTOCOL_ERROR', 'PR 队列成员关系不完整，未发送退队请求'))
    if (prNode.merged || prNode.state !== 'OPEN') {
      return ok({ state: 'not_queued', entryId: null })
    }
    if (
      input.expectedHeadSha !== undefined &&
      (typeof prNode.headRefOid !== 'string' ||
        prNode.headRefOid.toLowerCase() !== input.expectedHeadSha.toLowerCase())
    ) {
      return err(makeError('STALE_EVIDENCE', `PR #${input.prNumber} head SHA 已变化，拒绝退队`))
    }
    const liveEntryId =
      typeof prNode.mergeQueueEntry?.id === 'string' ? prNode.mergeQueueEntry.id : null
    if (prNode.isInMergeQueue !== true || liveEntryId === null) {
      return ok({ state: 'not_queued', entryId: null })
    }
    resolvedEntryId = liveEntryId
    const dequeueRes = await this.request(parsed.value, '/graphql', {
      method: 'POST',
      body: {
        query: /* GraphQL */ `
          mutation KeelDequeuePullRequest($id: ID!) {
            dequeuePullRequest(input: { id: $id }) {
              mergeQueueEntry { id }
            }
          }
        `,
        variables: { id: prNode.id },
      },
    })
    if (!dequeueRes.ok) return dequeueRes
    if (dequeueRes.value.status !== 200) {
      return err(
        makeError('WORKSPACE_ERROR', `dequeuePullRequest 返回 HTTP ${dequeueRes.value.status}`),
      )
    }
    const dequeueJson = dequeueRes.value.json as {
      data?: { dequeuePullRequest?: { mergeQueueEntry?: { id?: unknown } | null } | null } | null
      errors?: Array<{ message?: unknown }>
    } | null
    if (Array.isArray(dequeueJson?.errors) && dequeueJson.errors.length > 0) {
      const msg = sanitizeCiDiagnosticText(
        dequeueJson.errors.map((e) => (typeof e?.message === 'string' ? e.message : '')).join('; '),
        secrets,
        500,
      )
      return err(makeError('WORKSPACE_ERROR', msg || 'GraphQL dequeuePullRequest 失败'))
    }
    const returnedId = dequeueJson?.data?.dequeuePullRequest?.mergeQueueEntry?.id
    return ok({
      state: 'dequeued',
      entryId:
        typeof returnedId === 'string' && returnedId.length > 0 ? returnedId : resolvedEntryId,
    })
  }

  /**
   * 仅通过 GitHub update-branch API 将 PR 分支按 expectedHeadSha 与基线同步。
   */
  async updatePullRequestBranch(
    input: PullRequestUpdateBranchInput,
  ): Promise<Result<PullRequestUpdateBranchResult>> {
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    }
    if (!validHeadSha(input.expectedHeadSha)) {
      return err(makeError('SCHEMA_VIOLATION', '同步 PR 分支需要完整的 40 位 head SHA'))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const response = await this.request(
      parsed.value,
      `/repos/${slug}/pulls/${input.prNumber}/update-branch`,
      {
        method: 'PUT',
        body: { expected_head_sha: input.expectedHeadSha },
      },
    )
    if (!response.ok) return response
    const body = response.value.json as { message?: unknown } | null
    const secrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    const message = sanitizeCiDiagnosticText(
      typeof body?.message === 'string' ? body.message : '',
      secrets,
      500,
    )
    if (response.value.status === 409 || response.value.status === 422) {
      return err(
        makeError(
          'CONFLICT',
          message === ''
            ? `同步 PR #${input.prNumber} 分支失败（HTTP ${response.value.status}）`
            : message,
        ),
      )
    }
    if (response.value.status !== 202 && response.value.status !== 200) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `同步 PR #${input.prNumber} 分支返回非预期状态 HTTP ${response.value.status}`,
        ),
      )
    }
    return ok({
      updated: true,
      message: message === '' ? 'Updating pull request branch.' : message,
    })
  }

  /**
   * 合并后删除源分支；硬护栏仅允许删除 ai/* 命名空间，且对已删除分支幂等。
   */
  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    const branch = input.branch.trim()
    if (!branch.startsWith('ai/') || branch.includes('..')) {
      return err(makeError('PERMISSION_DENIED', `只允许删除 ai/* 分支，拒绝：${input.branch}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const encodedRef = encodeURIComponent(branch).replaceAll('%2F', '/')

    const response = await this.request(
      parsed.value,
      `/repos/${slug}/git/refs/heads/${encodedRef}`,
      {
        method: 'DELETE',
      },
    )
    if (!response.ok) {
      return response.error.kind === 'NOT_FOUND' ? ok(false) : response
    }
    if (response.value.status === 204 || response.value.status === 200) {
      return ok(true)
    }
    if (response.value.status === 422) {
      return ok(false)
    }
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `删除远端分支 ${branch} 返回非预期状态 HTTP ${response.value.status}`,
      ),
    )
  }

  /**
   * 人工否决 PR 后幂等关闭远端 Pull Request（不触发强制合并或删分支）。
   */
  async closePullRequest(input: PullRequestCloseInput): Promise<Result<boolean>> {
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const response = await this.request(parsed.value, `/repos/${slug}/pulls/${input.prNumber}`, {
      method: 'PATCH',
      body: { state: 'closed' },
    })
    if (!response.ok) return response
    if (response.value.status === 200) {
      return ok(true)
    }
    const body = response.value.json as { message?: unknown } | null
    const secrets = [
      ...gitAuthSecrets(await this.tokenFor(parsed.value)),
      ...collectConfiguredGitHubSecrets(),
    ]
    const message = sanitizeCiDiagnosticText(
      typeof body?.message === 'string' ? body.message : '',
      secrets,
      500,
    )
    if (response.value.status === 409 || response.value.status === 422) {
      return err(
        makeError(
          'CONFLICT',
          message === ''
            ? `关闭 PR #${input.prNumber} 失败（HTTP ${response.value.status}）`
            : message,
        ),
      )
    }
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `关闭 PR #${input.prNumber} 返回非预期状态 HTTP ${response.value.status}`,
      ),
    )
  }

  /**
   * 读取 PR 当前状态 —— 只读外部事实，不推断合并结果。
   *
   * GitHub 的 `merged` 是布尔事实；`merged_at` / `merge_commit_sha`
   * 原样返回，缺失时给 null，不在本地补时间或 SHA。
   */
  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    if (!Number.isSafeInteger(input.number) || input.number <= 0) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.number}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const r = await this.request(
      parsed.value,
      `/repos/${slug}/pulls/${input.number}`,
      input.reconciliationObservation ? { reconciliationObservation: true } : undefined,
    )
    if (!r.ok) return r
    if (r.value.status !== 200) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `读取 PR #${input.number} 返回非预期状态 HTTP ${r.value.status}`,
        ),
      )
    }

    const pr = r.value.json as RawPullRequest | null
    if (pr === null || typeof pr !== 'object' || pr.number !== input.number) {
      return err(makeError('PROTOCOL_ERROR', `GitHub 返回的 PR 响应缺少准确编号 #${input.number}`))
    }
    const state = isOpenState(pr.state)
    if (state === null) {
      return err(
        makeError('PROTOCOL_ERROR', `PR #${input.number} 的 state 非法：${String(pr.state)}`),
      )
    }
    if (pr.merged === true && state !== 'closed') {
      return err(
        makeError('PROTOCOL_ERROR', `PR #${input.number} 声称已合并但 state=${String(pr.state)}`),
      )
    }
    if (typeof pr.merged !== 'boolean') {
      return err(makeError('PROTOCOL_ERROR', `PR #${input.number} 缺少 merged 事实`))
    }
    if (pr.merged && !mergedPullRequestMatchesRepo(pr, parsed.value, input.number)) {
      return err(makeError('PROTOCOL_ERROR', `合并回执未绑定预期仓库及 PR #${input.number}`))
    }

    return ok({
      number: pr.number,
      url: pr.html_url ?? pullRequestUrlFor(parsed.value, input.number),
      state,
      merged: pr.merged === true,
      mergedAt: pr.merged_at ?? null,
      mergeSha: pr.merge_commit_sha ?? null,
      closedAt: pr.closed_at ?? null,
      headSha: pr.head?.sha ?? null,
      ...(typeof pr.head?.ref === 'string' ? { headBranch: pr.head.ref } : {}),
      ...(typeof pr.base?.ref === 'string' ? { baseBranch: pr.base.ref } : {}),
      ...(validHeadSha(pr.base?.sha)
        ? { baseSha: pr.base.sha }
        : pr.base?.sha === null
          ? { baseSha: null }
          : {}),
      ...(typeof pr.mergeable === 'boolean' || pr.mergeable === null
        ? { mergeable: pr.mergeable }
        : {}),
      ...(typeof pr.mergeable_state === 'string' || pr.mergeable_state === null
        ? { mergeableState: pr.mergeable_state }
        : {}),
    })
  }

  /**
   * 固定查询：由已注册仓库和精确 PR 参数绑定，GraphQL POST 不代表写操作。
   * 拒绝代理及未经显式声明的 GHES 端点，不回退到任意 URL，也不采纳临时 ref 推断。
   */
  async readPullRequestMergeQueue(
    input: PullRequestMergeQueueInput,
  ): Promise<Result<PullRequestMergeQueueSnapshot>> {
    if (!positiveId(input.number) || input.number > 2_147_483_647) {
      return err(makeError('SCHEMA_VIOLATION', '读取队列需要准确的 GitHub PR 编号'))
    }
    if (
      input.expected &&
      (!validHeadSha(input.expected.headSha) || !input.expected.baseBranch.trim())
    ) {
      return err(makeError('SCHEMA_VIOLATION', '读取队列需要准确绑定检查目标'))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { host, owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const repository = `${parsed.value.authority ?? host}/${slug}`.toLowerCase()
    const unavailable = (reason: 'unsupported_endpoint' | 'query_unavailable') =>
      ok(unavailablePullRequestMergeQueue(repository, input.number, reason))
    const root = this.rootFor(parsed.value)
    if (!root.ok) return unavailable('unsupported_endpoint')
    if (!this.nativeQueueGraphql(parsed.value, root.value))
      return unavailable('unsupported_endpoint')

    const runQueueQuery = async (query: string) =>
      this.request(parsed.value, '/graphql', {
        method: 'POST',
        queueInspection: true,
        body: {
          query,
          variables: { owner, repo, number: input.number },
        },
      })

    const hasSchemaFieldError = (json: unknown): boolean => {
      if (typeof json !== 'object' || json === null || !('errors' in json)) return false
      const errs = (json as { errors?: unknown }).errors
      if (!Array.isArray(errs) || errs.length === 0) return false
      return errs.some((item) => {
        if (typeof item !== 'object' || item === null) return false
        const rec = item as { message?: unknown; extensions?: { code?: unknown } }
        if (rec.extensions?.code === 'undefinedField') return true
        const msg = typeof rec.message === 'string' ? rec.message : ''
        return /Field '[^']+' doesn't exist on type/i.test(msg) || /Cannot query field/i.test(msg)
      })
    }

    let fallbackReason: 'no_exact_group_binding' | 'query_field_unavailable' =
      'no_exact_group_binding'
    let response = await runQueueQuery(PULL_REQUEST_MERGE_QUEUE_EXTENDED_QUERY)
    if (response.ok && response.value.status === 200 && hasSchemaFieldError(response.value.json)) {
      fallbackReason = 'query_field_unavailable'
      response = await runQueueQuery(PULL_REQUEST_MERGE_QUEUE_QUERY)
    }
    if (!response.ok) {
      if (response.error.operationalFact !== undefined) {
        input.onUnavailableFact?.(response.error.operationalFact)
      }
      const limit = response.error.rateLimit
      if (limit !== undefined && (limit.status === 429 || limit.basis !== 'fallback')) {
        const retryNotBefore =
          limit.basis === 'fallback' ? undefined : new Date(limit.notBeforeMs).toISOString()
        return ok(
          unavailablePullRequestMergeQueue(repository, input.number, {
            reason: 'rate_limited',
            ...(retryNotBefore === undefined ? {} : { retryNotBefore }),
          }),
        )
      }
      return unavailable('query_unavailable')
    }
    if (response.value.status !== 200) {
      input.onUnavailableFact?.({
        provider: 'github',
        category: 'transient_unavailable',
        httpStatus: response.value.status,
        method: 'POST',
        targetHost: targetIdentity(parsed.value).tokenKey,
        targetPath: '/graphql',
        remoteEffectUnknown: false,
      })
      return unavailable('query_unavailable')
    }
    const observed = parsePullRequestMergeQueue(response.value.json, {
      repository,
      slug,
      number: input.number,
      expected: input.expected,
      fallbackReason,
      ...(input.enqueuedAt === undefined ? {} : { enqueuedAt: input.enqueuedAt }),
    })
    if (observed.ok && observed.value.state === 'observed') {
      const secrets = [
        ...gitAuthSecrets(
          this.explicitToken?.value ?? this.tokenCache.get(targetIdentity(parsed.value).tokenKey),
        ),
        ...collectConfiguredGitHubSecrets(),
      ]
      const checkTexts =
        observed.value.mergeGroup.state === 'observed'
          ? [
              observed.value.mergeGroup.headCommitOid,
              observed.value.mergeGroup.baseCommitOid ?? '',
              ...observed.value.mergeGroup.checks.map(
                (c) => `${c.name}\n${c.status}\n${c.conclusion ?? ''}`,
              ),
            ]
          : []
      const externalRefs = [observed.value.headSha, observed.value.baseBranch, ...checkTexts].join(
        '\n',
      )
      if (redactSecrets(externalRefs, secrets) !== externalRefs)
        return ok(unavailablePullRequestMergeQueue(repository, input.number, 'incomplete_response'))
    }
    return observed
  }

  /**
   * 列出 PR 改动文件，显式保留改名前旧路径（previous_filename），供红线/加审档复核。
   */
  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    if (!Number.isSafeInteger(input.number) || input.number <= 0) {
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.number}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const files: PullRequestFile[] = []
    const maxPages = 30
    for (let page = 1; page <= maxPages; page++) {
      const query = new URLSearchParams({ per_page: String(LIST_PAGE_SIZE), page: String(page) })
      const response = await this.request(
        parsed.value,
        `/repos/${slug}/pulls/${input.number}/files?${query}`,
      )
      if (!response.ok) return response
      if (response.value.status !== 200 || !Array.isArray(response.value.json)) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `读取 PR #${input.number} 文件列表返回非预期响应 HTTP ${response.value.status}`,
          ),
        )
      }
      for (const raw of response.value.json) {
        if (raw === null || typeof raw !== 'object') {
          return err(makeError('PROTOCOL_ERROR', `PR #${input.number} 文件列表项无效`))
        }
        const item = raw as { filename?: unknown; previous_filename?: unknown }
        if (typeof item.filename !== 'string' || item.filename === '') {
          return err(makeError('PROTOCOL_ERROR', `PR #${input.number} 文件项缺少 filename`))
        }
        files.push({
          filename: item.filename,
          previousFilename:
            typeof item.previous_filename === 'string' && item.previous_filename !== ''
              ? item.previous_filename
              : null,
        })
      }
      if (response.value.json.length < LIST_PAGE_SIZE && !response.value.hasNextPage) {
        return ok(files)
      }
      if (page === maxPages) {
        return err(makeError('CONFLICT', `PR #${input.number} 文件列表超过分页上限`))
      }
    }
    return ok(files)
  }

  /**
   * 读取单个提交的作者、提交者、父提交与仓库协作者权限，供分支头变更可信性核对。
   */
  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    if (!validHeadSha(input.sha)) {
      return err(makeError('SCHEMA_VIOLATION', `commit SHA 必须是完整 40 位：${input.sha}`))
    }
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    const response = await this.request(parsed.value, `/repos/${slug}/commits/${input.sha}`)
    if (!response.ok) return response
    if (response.value.status !== 200) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `读取提交 ${input.sha.slice(0, 7)} 返回非预期状态 HTTP ${response.value.status}`,
        ),
      )
    }
    const raw = response.value.json as {
      sha?: unknown
      author?: { login?: unknown } | null
      committer?: { login?: unknown } | null
      commit?: {
        author?: { name?: unknown; email?: unknown } | null
        verification?: { verified?: unknown } | null
      } | null
      parents?: readonly { sha?: unknown }[]
    } | null
    if (raw === null || typeof raw !== 'object' || raw.sha !== input.sha) {
      return err(makeError('PROTOCOL_ERROR', `GitHub 提交 ${input.sha} 响应缺少准确 SHA`))
    }
    const authorLogin =
      typeof raw.author?.login === 'string' && raw.author.login.trim() !== ''
        ? raw.author.login.trim()
        : null
    const committerLogin =
      typeof raw.committer?.login === 'string' && raw.committer.login.trim() !== ''
        ? raw.committer.login.trim()
        : null
    const authorName =
      typeof raw.commit?.author?.name === 'string' && raw.commit.author.name.trim() !== ''
        ? raw.commit.author.name.trim()
        : null
    const authorEmail =
      typeof raw.commit?.author?.email === 'string' && raw.commit.author.email.trim() !== ''
        ? raw.commit.author.email.trim()
        : null
    const parentShas = Array.isArray(raw.parents)
      ? raw.parents
          .map((parent) => (typeof parent?.sha === 'string' ? parent.sha : ''))
          .filter((sha) => validHeadSha(sha))
      : []

    let permission: PullRequestCommitProvenance['permission']
    if (authorLogin !== null && authorLogin !== 'web-flow') {
      const permRes = await this.request(
        parsed.value,
        `/repos/${slug}/collaborators/${encodeURIComponent(authorLogin)}/permission`,
      )
      if (permRes.ok) {
        if (permRes.value.status === 200) {
          const permRaw = (permRes.value.json as { permission?: unknown } | null)?.permission
          if (
            permRaw === 'admin' ||
            permRaw === 'maintain' ||
            permRaw === 'write' ||
            permRaw === 'triage' ||
            permRaw === 'read' ||
            permRaw === 'none'
          ) {
            permission = permRaw
          }
        } else if (permRes.value.status === 404 || permRes.value.status === 403) {
          permission = 'none'
        }
      }
    }

    return ok({
      sha: raw.sha,
      authorLogin,
      committerLogin,
      authorName,
      authorEmail,
      ...(permission === undefined ? {} : { permission }),
      ...(typeof raw.commit?.verification?.verified === 'boolean'
        ? { verified: raw.commit.verification.verified }
        : {}),
      parentShas,
    })
  }

  async waitForCi(input: CiWaitInput): Promise<Result<'passed' | 'failed'>> {
    const deadline = Date.now() + this.pollTimeoutMs
    let unreportedSince: number | undefined
    let interval = this.pollIntervalMs
    for (;;) {
      const observation = await this.observeCi(input)
      const now = Date.now()
      if (observation.ok) {
        const { state } = observation.value
        if (state === 'passed' || state === 'failed') return ok(state)
        unreportedSince = state === 'unreported' ? (unreportedSince ?? now) : undefined
        if (
          input.allowUnreported === true &&
          unreportedSince !== undefined &&
          now - unreportedSince >= this.emptySettleMs
        )
          return ok('passed')
      } else {
        if (!isTransientCiObservation(observation.error)) return observation
        unreportedSince = undefined
      }
      if (now >= deadline)
        return err(
          makeError(
            'RUN_TIMEOUT',
            'CI 观测截止时尚无可信终态',
            observation.ok ? undefined : observation.error,
          ),
        )
      await sleep(Math.min(interval, deadline - now))
      interval = Math.min(interval * 2, this.pollIntervalMs * 4)
    }
  }

  async observeCi(input: CiWaitInput): Promise<Result<CiObservation>> {
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    if (!validHeadSha(input.headSha)) return err(makeError('PROTOCOL_ERROR', 'CI head SHA 无效'))

    if (input.prNumber !== undefined) {
      const before = await this.boundCiPullRequest(input, input.prNumber)
      if (!before.ok) return before
    }
    const snapshot = await this.commitCheckSnapshot(
      parsed.value,
      slug,
      input.headSha,
      input.prNumber,
    )
    if (!snapshot.ok) return snapshot
    if (input.prNumber !== undefined) {
      const after = await this.boundCiPullRequest(input, input.prNumber)
      if (!after.ok) return after
    }
    const { checks, statuses, workflows, actionsPending } = snapshot.value
    if (
      actionsPending ||
      checks.some((run) => checkConclusion(run) === 'pending') ||
      statuses.some(({ state }) => state === 'pending')
    )
      return ok({ state: 'pending' })

    const failedChecks = checks.filter(
      (check) => !['success', 'skipped', 'neutral'].includes(checkConclusion(check)),
    )
    const failedStatuses = statuses.filter(({ state }) => state === 'failure' || state === 'error')
    if (failedChecks.length === 0 && failedStatuses.length === 0) {
      const reported = checks.length > 0 || statuses.length > 0
      return ok({ state: reported ? 'passed' : 'unreported' })
    }

    // 仅当所有失败检查都落在同一个 Actions suite 时，才对该轮次请求重跑。
    const suiteId = failedChecks[0]?.check_suite?.id
    const workflow =
      failedStatuses.length === 0 &&
      suiteId !== undefined &&
      failedChecks.every((check) => check.check_suite?.id === suiteId)
        ? workflows.get(suiteId)
        : undefined
    const safe = (value: string) =>
      redactSecrets(value, [
        ...gitAuthSecrets(
          this.tokenCache.get(targetIdentity(parsed.value).tokenKey) ?? this.explicitToken?.value,
        ),
        ...collectConfiguredGitHubSecrets(),
      ])
        .replaceAll(String.fromCharCode(0), '')
        .replace(/\s+/g, ' ')
        .slice(0, 160)
    const jobs =
      workflow === undefined ? [] : await this.failedActionsJobs(parsed.value, slug, workflow, safe)
    const key = createHash('sha256')
      .update(
        JSON.stringify({
          checks: failedChecks.map(({ id, conclusion }) => `${id}:${conclusion}`).sort(),
          statuses: failedStatuses
            .map(({ id, context, state }) => `${id}:${context}:${state}`)
            .sort(),
          ...(workflow === undefined ? {} : { run: workflow.id, attempt: workflow.run_attempt }),
        }),
      )
      .digest('hex')
    const baseWebOrigin = parsed.value.origin ?? `https://${parsed.value.host}`
    return ok({
      state: 'failed',
      evidence: {
        key,
        checks: [
          ...failedChecks.map(({ name, conclusion, output }) => ({
            name: safe(name),
            conclusion: safe(conclusion ?? ''),
            ...(typeof output?.title === 'string' ? { summary: safe(output.title) } : {}),
          })),
          ...failedStatuses.map(({ context, state }) => ({
            name: safe(context),
            conclusion: state ?? '',
          })),
        ].slice(0, 12),
        jobs,
        url: `${baseWebOrigin}/${slug}/${
          workflow === undefined
            ? `commit/${input.headSha}/checks`
            : `actions/runs/${workflow.id}/attempts/${workflow.run_attempt}`
        }`,
      },
      ...(workflow?.run_attempt === 1 ? { rerun: { runId: workflow.id, attempt: 1 } } : {}),
    })
  }

  private async boundCiPullRequest(input: CiWaitInput, number: number): Promise<Result<void>> {
    const pr = await this.getPullRequest({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number,
    })
    if (!pr.ok) return pr
    if (pr.value.number !== number) return err(makeError('PROTOCOL_ERROR', 'PR 编号与 CI 目标不符'))
    if (pr.value.state !== 'open' || pr.value.merged || pr.value.headSha !== input.headSha)
      return err(makeError('CONFLICT', 'PR 状态或 head SHA 已变化'))
    return ok(undefined)
  }

  private async failedActionsJobs(
    target: RemoteTarget,
    slug: string,
    run: RawActionsRun,
    safe: (value: string) => string,
  ): Promise<CiFailureEvidence['jobs']> {
    const response = await this.request(
      target,
      `/repos/${slug}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
    )
    if (!response.ok || response.value.status !== 200) return []
    const raw = response.value.json as {
      jobs?: {
        name: string
        conclusion: string
        steps?: { name: string; conclusion: string }[]
      }[]
    } | null
    if (!Array.isArray(raw?.jobs)) return []
    return raw.jobs
      .filter((job) => job?.conclusion === 'failure' && typeof job.name === 'string')
      .slice(0, 8)
      .map((job) => ({
        name: safe(job.name),
        failedSteps: Array.isArray(job.steps)
          ? job.steps
              .filter((step) => step?.conclusion === 'failure' && typeof step.name === 'string')
              .slice(0, 5)
              .map((step) => safe(step.name))
          : [],
      }))
  }

  async rerunFailedCi(input: CiWaitInput, target: CiRerunTarget): Promise<Result<boolean>> {
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    if (!Number.isSafeInteger(target.runId) || target.runId <= 0 || target.attempt !== 1)
      return ok(false)
    const { owner, repo } = parsed.value
    const path = `/repos/${owner}/${repo}/actions/runs/${target.runId}`
    const latest = await this.request(parsed.value, path)
    if (!latest.ok) return latest
    const run = latest.value.json as RawActionsRun | null
    if (latest.value.status !== 200 || run === null || run.id !== target.runId) return ok(false)
    if (Number.isSafeInteger(run.run_attempt) && run.run_attempt > target.attempt)
      return err(makeError('STALE_EVIDENCE', 'Actions 检查已进入新轮次'))
    if (
      run.run_attempt !== target.attempt ||
      !actionsRunMatches(run, input.headSha) ||
      !workflowBelongsToPullRequest(run, input.prNumber, input.headSha)
    )
      return ok(false)
    if (input.prNumber === undefined) return ok(false)
    const pr = await this.getPullRequest({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number: input.prNumber,
    })
    if (!pr.ok) return pr
    if (pr.value.state !== 'open' || pr.value.merged || pr.value.headSha !== input.headSha)
      return err(makeError('CONFLICT', 'PR 状态或 head SHA 已变化'))
    const result = await this.request(parsed.value, `${path}/rerun-failed-jobs`, { method: 'POST' })
    return result.ok ? ok(result.value.status === 201) : result
  }

  async rerunFailedCheckRun(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly prNumber: number
    readonly headSha: string
    readonly workflowRunId: number
    readonly workflowRunAttempt: number
  }): Promise<Result<boolean>> {
    return this.rerunFailedCi(
      {
        repoId: input.repoId,
        remoteUrl: input.remoteUrl,
        prNumber: input.prNumber,
        headSha: input.headSha,
      },
      {
        runId: input.workflowRunId,
        attempt: input.workflowRunAttempt,
      },
    )
  }

  private async pullRequestObservation(
    target: RemoteTarget,
    slug: string,
    prNumber: number,
  ): Promise<Result<PullRequestObservation>> {
    const response = await this.request(target, `/repos/${slug}/pulls/${prNumber}`)
    if (!response.ok) return response
    if (response.value.status !== 200)
      return err(
        makeError('WORKSPACE_ERROR', `读取 PR 返回非预期状态 HTTP ${response.value.status}`),
      )
    const raw = response.value.json as RawPullRequest | null
    if (raw === null || typeof raw !== 'object' || raw.number !== prNumber)
      return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 响应缺少准确编号`))
    const state = isOpenState(raw.state)
    if (state === null) return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 状态无效`))
    if (raw.merged === true && state !== 'closed')
      return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 的合并与开放状态冲突`))
    if (typeof raw.head?.ref !== 'string' || raw.head.ref.trim() === '')
      return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 缺少 head branch`))
    if (typeof raw.base?.ref !== 'string' || raw.base.ref.trim() === '')
      return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 缺少 base branch`))
    if (!validHeadSha(raw.head.sha))
      return err(makeError('PROTOCOL_ERROR', `PR ${prNumber} 缺少完整 head SHA`))
    const id = targetIdentity(target)
    const url =
      typeof raw.html_url === 'string' && raw.html_url.trim() !== ''
        ? raw.html_url
        : id.parsed !== undefined
          ? pullRequestUrlFor(id.parsed, prNumber)
          : `${id.scheme}://${id.authority}/${slug}/pull/${prNumber}`
    return ok({
      number: raw.number,
      url,
      state,
      ...(typeof raw.merged === 'boolean' ? { merged: raw.merged } : {}),
      ...(validHeadSha(raw.merge_commit_sha ?? undefined)
        ? { mergeCommitSha: raw.merge_commit_sha as string }
        : raw.merge_commit_sha === null
          ? { mergeCommitSha: null }
          : {}),
      ...(typeof raw.mergeable === 'boolean' || raw.mergeable === null
        ? { mergeable: raw.mergeable }
        : {}),
      ...(typeof raw.mergeable_state === 'string' || raw.mergeable_state === null
        ? { mergeableState: raw.mergeable_state }
        : {}),
      headBranch: raw.head.ref,
      baseBranch: raw.base.ref,
      headSha: raw.head.sha,
      ...(validHeadSha(raw.base?.sha)
        ? { baseSha: raw.base.sha }
        : raw.base?.sha === null
          ? { baseSha: null }
          : {}),
    })
  }

  private async ciPages(
    target: RemoteTarget,
    path: string,
    field: 'check_runs' | 'statuses' | 'workflow_runs' | 'jobs',
    expectedSha?: string,
    staleKind: 'CONFLICT' | 'STALE_EVIDENCE' = 'CONFLICT',
  ): Promise<Result<readonly unknown[]>> {
    const entries: unknown[] = []
    let total: number | undefined
    const separator = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= CI_MAX_PAGES; page++) {
      const response = await this.request(
        target,
        `${path}${separator}per_page=${CI_PAGE_SIZE}&page=${page}`,
      )
      if (!response.ok) return response
      if (response.value.status !== 200)
        return err(makeError('PROTOCOL_ERROR', `${field} 返回 HTTP ${response.value.status}`))
      const raw = response.value.json as Record<string, unknown> | null
      const batch = raw?.[field]
      const count = raw?.total_count
      if (!Array.isArray(batch) || (count !== 0 && !positiveId(count)))
        return err(makeError('PROTOCOL_ERROR', `${field} 响应缺少列表或有效总数`))
      if (batch.length > CI_PAGE_SIZE)
        return err(makeError('PROTOCOL_ERROR', `${field} 超过单页大小`))
      if (
        count > CI_PAGE_SIZE * CI_MAX_PAGES ||
        (field === 'workflow_runs' && count === CI_PAGE_SIZE * CI_MAX_PAGES)
      )
        return err(makeError('CONFLICT', `${field} 触及分页上限`))
      if (expectedSha !== undefined) {
        if (typeof raw?.sha !== 'string' || !validHeadSha(raw.sha))
          return err(makeError('PROTOCOL_ERROR', `${field} 响应缺少有效 SHA`))
        if (raw.sha !== expectedSha) return err(makeError(staleKind, `${field} 响应属于其他 SHA`))
      }
      total ??= count
      entries.push(...batch)
      if (count === total && entries.length === total && !response.value.hasNextPage)
        return ok(entries)
      if (
        count !== total ||
        batch.length === 0 ||
        entries.length >= total ||
        (!response.value.hasNextPage && batch.length < CI_PAGE_SIZE)
      )
        break
    }
    return err(makeError('CONFLICT', `${field} 分页截断或观测期间发生变化`))
  }

  private async actionsForChecks(
    target: RemoteTarget,
    slug: string,
    sha: string,
    checks: readonly RawCheckRun[],
    candidates: readonly RawActionsRun[],
    prNumber: number | undefined,
    issues?: CheckEvidenceIssues,
  ): Promise<Result<ReadonlyMap<number, RawActionsRun>>> {
    const suites = new Map<number, RawCheckRun[]>()
    for (const check of checks) {
      if (check.app?.slug !== 'github-actions') continue
      const suite = check.check_suite?.id
      if (!positiveId(suite))
        return err(makeError('PROTOCOL_ERROR', 'Actions 检查缺少有效 check suite'))
      const existing = suites.get(suite) ?? []
      existing.push(check)
      suites.set(suite, existing)
    }
    const current = new Map<number, RawActionsRun>()
    if (suites.size === 0) return ok(current)
    const runsBase = `/repos/${slug}/actions/runs`
    for (const [suite, suiteChecks] of suites) {
      const linked = candidates.filter((workflow) => workflow?.check_suite_id === suite)
      if (linked.length !== 1) {
        if (recordSuiteIssue(issues, suiteChecks, 'ambiguous')) continue
        return err(makeError('CONFLICT', 'Actions check suite 未能绑定唯一工作流'))
      }
      const workflow = linked[0]
      if (
        !workflow ||
        !positiveId(workflow.id) ||
        !positiveId(workflow.run_attempt) ||
        !validHeadSha(workflow.head_sha)
      ) {
        if (recordSuiteIssue(issues, suiteChecks, 'unavailable')) continue
        return err(makeError('PROTOCOL_ERROR', 'Actions 响应缺少有效工作流轮次'))
      }
      if (workflow.head_sha !== sha) {
        if (recordSuiteIssue(issues, suiteChecks, 'stale')) continue
        return err(makeError('CONFLICT', 'Actions 工作流属于其他 SHA'))
      }
      if (suiteChecks.every((check) => check.status !== 'completed')) continue
      const jobs = await this.ciPages(
        target,
        `${runsBase}/${workflow.id}/jobs?filter=latest`,
        'jobs',
      )
      if (!jobs.ok) {
        if (recordSuiteIssue(issues, suiteChecks, 'unavailable')) continue
        return jobs
      }
      const latest = jobs.value as RawActionsJob[]
      for (const check of suiteChecks) {
        const matches = latest.filter(
          (job) =>
            typeof job?.check_run_url === 'string' &&
            job.check_run_url.endsWith(`/check-runs/${check.id}`),
        )
        const job = matches[0]
        if (
          job !== undefined &&
          (!validHeadSha(job.head_sha) || !positiveId(job.run_id) || !positiveId(job.run_attempt))
        ) {
          if (recordCheckIssue(issues, check.name, 'unavailable')) continue
          return err(makeError('PROTOCOL_ERROR', 'Actions job 缺少有效 SHA 或轮次'))
        }
        if (
          matches.length !== 1 ||
          job?.name !== check.name ||
          job.run_id !== workflow.id ||
          job.run_attempt !== workflow.run_attempt ||
          job.head_sha !== sha ||
          job.status !== check.status ||
          job.conclusion !== check.conclusion
        ) {
          if (recordCheckIssue(issues, check.name, matches.length > 1 ? 'ambiguous' : 'stale'))
            continue
          return err(makeError('CONFLICT', 'Actions 检查与当前轮次的 job 不一致'))
        }
      }
      const reread = await this.request(target, `${runsBase}/${workflow.id}`)
      if (!reread.ok) {
        if (recordSuiteIssue(issues, suiteChecks, 'unavailable')) continue
        return reread
      }
      const verified = reread.value.json as RawActionsRun | null
      if (
        reread.value.status !== 200 ||
        verified?.id !== workflow.id ||
        verified.check_suite_id !== suite ||
        verified.head_sha !== sha ||
        verified.run_attempt !== workflow.run_attempt ||
        verified.status !== workflow.status ||
        verified.conclusion !== workflow.conclusion ||
        (issues === undefined && verified.status !== 'completed') ||
        !workflowBelongsToPullRequest(verified, prNumber, sha)
      ) {
        if (recordSuiteIssue(issues, suiteChecks, 'stale')) continue
        return err(makeError('CONFLICT', 'Actions 轮次尚未完成或在观测期间发生变化'))
      }
      if (actionsRunMatches(verified, sha)) current.set(suite, verified)
    }
    return ok(current)
  }

  private async commitCheckSnapshot(
    target: RemoteTarget,
    slug: string,
    sha: string,
    prNumber?: number,
    required?: ReadonlySet<string>,
    issues?: CheckEvidenceIssues,
    observeUnstartedWorkflow = false,
  ): Promise<Result<CommitCheckSnapshot>> {
    const commit = `/repos/${slug}/commits/${sha}`
    const staleKind = issues === undefined ? 'CONFLICT' : 'STALE_EVIDENCE'
    const [checks, statuses] = await Promise.all([
      this.ciPages(target, `${commit}/check-runs?filter=all`, 'check_runs'),
      this.ciPages(target, `${commit}/status`, 'statuses', sha, staleKind),
    ])
    if (!checks.ok && !isTransientCiObservation(checks.error)) return checks
    if (!statuses.ok && !isTransientCiObservation(statuses.error)) return statuses
    if (!checks.ok) {
      // 保留同批查询较晚的限流下界，不改变现有错误优先级和恢复权限。
      const statusLimit = statuses.ok ? undefined : statuses.error.rateLimit
      if (
        statusLimit !== undefined &&
        statusLimit.notBeforeMs > (checks.error.rateLimit?.notBeforeMs ?? Number.NEGATIVE_INFINITY)
      )
        return err({ ...checks.error, rateLimit: statusLimit })
      return checks
    }
    if (!statuses.ok) return statuses

    const candidates = checks.value as RawCheckRun[]
    let actionsUnavailable = false
    let workflows: readonly RawActionsRun[] = []
    let scopedWorkflows: readonly RawActionsRun[] = []
    const needsActionsEvidence =
      (prNumber !== undefined && required === undefined) ||
      candidates.some(
        (check) =>
          check?.app?.slug === 'github-actions' &&
          (issues === undefined || required?.has(check.name)),
      )
    const needsQueuedWorkflowHint =
      observeUnstartedWorkflow &&
      prNumber !== undefined &&
      required !== undefined &&
      !candidates.some((check) => check != null && required.has(check.name)) &&
      !(statuses.value as RawCommitStatus[]).some(
        (status) => status != null && required.has(status.context),
      )
    if (needsActionsEvidence || needsQueuedWorkflowHint) {
      const observed = await this.ciPages(
        target,
        `/repos/${slug}/actions/runs?head_sha=${sha}`,
        'workflow_runs',
      )
      if (observed.ok) {
        workflows = (observed.value as RawActionsRun[]).filter((workflow) => workflow != null)
        scopedWorkflows = workflows.filter((workflow) =>
          workflowBelongsToPullRequest(workflow, prNumber, sha),
        )
      } else if (needsActionsEvidence) {
        if (issues === undefined) return observed
        actionsUnavailable = true
      }
    }
    const scopedSuites = new Set(scopedWorkflows.map(({ check_suite_id }) => check_suite_id))
    const knownSuites = new Map<number, RawActionsRun>()
    const duplicateSuites = new Set<number>()
    for (const workflow of workflows) {
      if (knownSuites.has(workflow.check_suite_id)) duplicateSuites.add(workflow.check_suite_id)
      knownSuites.set(workflow.check_suite_id, workflow)
    }
    const latestScopedWorkflowByGroup = new Map<string, RawActionsRun>()
    for (const workflow of scopedWorkflows) {
      if (!positiveId(workflow.id) || !positiveId(workflow.run_attempt)) continue
      const groupKey = actionsWorkflowGroupKey(workflow)
      const prev = latestScopedWorkflowByGroup.get(groupKey)
      if (prev === undefined || compareActionsRunOrder(prev, workflow) < 0) {
        latestScopedWorkflowByGroup.set(groupKey, workflow)
      }
    }

    const latestChecks = new Map<string, RawCheckRun>()
    const replacedSuites = new Set<number>()
    const checksByName = new Map<string, RawCheckRun[]>()
    const checkIds = new Set<number>()
    for (const check of candidates) {
      if (
        !check ||
        !positiveId(check.id) ||
        typeof check.name !== 'string' ||
        check.name.trim() === '' ||
        !validHeadSha(check.head_sha) ||
        !CHECK_STATUSES.includes(check.status) ||
        (check.status === 'completed' &&
          (check.conclusion === null || !CHECK_CONCLUSIONS.includes(check.conclusion)))
      )
        return err(makeError('PROTOCOL_ERROR', 'check-run 缺少有效身份、SHA 或结论'))
      if (check.head_sha !== sha) return err(makeError(staleKind, 'check-run 属于其他 SHA'))
      if (checkIds.has(check.id)) return err(makeError('CONFLICT', 'check-run 分页返回重复标识'))
      checkIds.add(check.id)
      if (required !== undefined && !required.has(check.name)) continue
      const suiteId = check.check_suite?.id
      const isActions = check.app?.slug === 'github-actions'
      let workflowGroupKey = ''
      let matchedWorkflow: RawActionsRun | undefined
      if (isActions) {
        if (actionsUnavailable && recordCheckIssue(issues, check.name, 'unavailable')) continue
        if (!positiveId(suiteId)) {
          if (recordCheckIssue(issues, check.name, 'unavailable')) continue
          return err(makeError('PROTOCOL_ERROR', 'Actions 检查缺少有效 check suite'))
        }
        if (duplicateSuites.has(suiteId) && recordCheckIssue(issues, check.name, 'ambiguous'))
          continue
        const workflow = knownSuites.get(suiteId)
        if (workflow === undefined) {
          if (recordCheckIssue(issues, check.name, 'ambiguous')) continue
          return err(makeError('CONFLICT', 'Actions 检查没有匹配的工作流'))
        }
        if (
          validHeadSha(workflow.head_sha) &&
          workflow.head_sha !== sha &&
          recordCheckIssue(issues, check.name, 'stale')
        )
          continue
        if (!scopedSuites.has(suiteId)) {
          if (
            workflow.event === undefined ||
            (isPullRequestWorkflow(workflow) &&
              (!Array.isArray(workflow.pull_requests) || workflow.pull_requests.length === 0))
          ) {
            if (recordCheckIssue(issues, check.name, 'ambiguous')) continue
            return err(makeError('CONFLICT', 'Actions 工作流缺少可验证的 PR 关联'))
          }
          continue
        }
        matchedWorkflow = workflow
        workflowGroupKey = actionsWorkflowGroupKey(workflow)
        const latestInGroup = latestScopedWorkflowByGroup.get(workflowGroupKey)
        if (
          latestInGroup !== undefined &&
          positiveId(workflow.id) &&
          positiveId(workflow.run_attempt) &&
          compareActionsRunOrder(workflow, latestInGroup) < 0 &&
          latestInGroup.status !== 'completed'
        ) {
          // 同一工作流已有更新一轮正在运行/排队：旧轮次已完成的静态 check-run 由新轮次接管，不再回放陈旧结论
          replacedSuites.add(suiteId)
          continue
        }
      }
      const key = isActions ? `actions:${workflowGroupKey}:${check.name}` : `check:${check.name}`
      const previous = latestChecks.get(key)
      if (!isActions) {
        if (
          previous !== undefined &&
          (!positiveId(check.check_suite?.id) ||
            !positiveId(check.app?.id) ||
            previous.check_suite?.id !== check.check_suite?.id ||
            previous.app?.id !== check.app?.id)
        ) {
          if (recordCheckIssue(issues, check.name, 'ambiguous')) continue
          return err(makeError('CONFLICT', '同名 check-run 来自不同或未知来源'))
        }
        if (previous === undefined || previous.id < check.id) latestChecks.set(key, check)
      } else {
        if (
          previous !== undefined &&
          positiveId(previous.app?.id) &&
          positiveId(check.app?.id) &&
          previous.app.id !== check.app.id
        ) {
          if (recordCheckIssue(issues, check.name, 'ambiguous')) continue
          return err(makeError('CONFLICT', '同名 check-run 来自不同或未知来源'))
        }
        if (previous === undefined) {
          latestChecks.set(key, check)
        } else {
          const prevSuiteId = previous.check_suite?.id
          const prevWorkflow = prevSuiteId !== undefined ? knownSuites.get(prevSuiteId) : undefined
          if (compareActionsCheckOrder(prevWorkflow, previous, matchedWorkflow, check) < 0) {
            if (positiveId(prevSuiteId) && prevSuiteId !== suiteId) {
              replacedSuites.add(prevSuiteId)
            }
            latestChecks.set(key, check)
          } else if (positiveId(suiteId) && prevSuiteId !== suiteId) {
            replacedSuites.add(suiteId)
          }
        }
      }
    }
    for (const check of latestChecks.values()) {
      const sameName = checksByName.get(check.name) ?? []
      if (
        sameName.length > 0 &&
        (check.app?.slug !== 'github-actions' ||
          sameName.some((previous) => previous.app?.slug !== 'github-actions'))
      ) {
        if (recordCheckIssue(issues, check.name, 'ambiguous')) continue
        return err(makeError('CONFLICT', '同名 check-run 来自不同或未知来源'))
      }
      sameName.push(check)
      checksByName.set(check.name, sameName)
    }

    const currentStatuses = new Map<string, RawCommitStatus>()
    const statusIds = new Set<number>()
    for (const status of statuses.value as RawCommitStatus[]) {
      if (
        !status ||
        !positiveId(status.id) ||
        typeof status.context !== 'string' ||
        status.context.trim() === '' ||
        !['success', 'error', 'failure', 'pending'].includes(status.state)
      )
        return err(makeError('PROTOCOL_ERROR', 'commit status 缺少有效身份或状态'))
      if (statusIds.has(status.id))
        return err(makeError('CONFLICT', 'combined status 分页返回重复标识或上下文'))
      statusIds.add(status.id)
      if (currentStatuses.has(status.context)) {
        if (recordCheckIssue(issues, status.context, 'ambiguous')) continue
        return err(makeError('CONFLICT', 'combined status 分页返回重复标识或上下文'))
      }
      currentStatuses.set(status.context, status)
      if (required !== undefined && !required.has(status.context)) continue
      if (
        checksByName
          .get(status.context)
          ?.some(
            (check) =>
              (issues === undefined || check.conclusion !== 'stale') &&
              verdict(checkConclusion(check)) !== verdict(status.state),
          )
      ) {
        if (recordCheckIssue(issues, status.context, 'ambiguous')) continue
        return err(makeError('CONFLICT', '同名 check-run 和 commit status 的结论不一致'))
      }
    }
    const activePullRequestWorkflow =
      prNumber !== undefined &&
      scopedWorkflows.some(
        (workflow) =>
          workflow.head_sha === sha &&
          positiveId(workflow.id) &&
          positiveId(workflow.run_attempt) &&
          workflow.conclusion === null &&
          workflow.status !== 'completed' &&
          CHECK_STATUSES.includes(workflow.status),
      )
    const currentChecks = [...latestChecks.values()]
    const observedSuites = new Set(currentChecks.map((check) => check.check_suite?.id))
    const actionsPending =
      scopedWorkflows.some(
        ({ status, check_suite_id }) =>
          status !== 'completed' ||
          (!replacedSuites.has(check_suite_id) && !observedSuites.has(check_suite_id)),
      ) ||
      (prNumber !== undefined &&
        scopedWorkflows.length === 0 &&
        candidates.some((check) => check?.app?.slug === 'github-actions'))
    for (const check of currentChecks) {
      if (check.conclusion === 'stale' && !recordCheckIssue(issues, check.name, 'stale'))
        return err(makeError('CONFLICT', 'check-run 已过期'))
    }
    const verifiedWorkflows = await this.actionsForChecks(
      target,
      slug,
      sha,
      currentChecks.filter(({ name }) => !issues?.has(name)),
      scopedWorkflows,
      prNumber,
      issues,
    )
    if (!verifiedWorkflows.ok) return verifiedWorkflows
    return ok({
      checks: currentChecks,
      statuses: [...currentStatuses.values()].filter(
        ({ context }) => required?.has(context) ?? true,
      ),
      workflows: verifiedWorkflows.value,
      suiteWorkflows: knownSuites,
      actionsPending,
      activePullRequestWorkflow,
    })
  }

  /** 调用方前后复核 PR 绑定。本方法仅读取准确 SHA 的检查证据。 */
  async getRequiredCheckEvidence(
    input: Pick<RequiredCheckObservationInput, 'remoteUrl' | 'prNumber' | 'requiredChecks'> & {
      readonly headSha: string
    },
  ): Promise<
    Result<{
      readonly evidence: ReadonlyMap<string, CheckEvidenceList>
      readonly issues: ReadonlyMap<string, CheckEvidenceIssue>
    }>
  > {
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0)
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))
    if (!validHeadSha(input.headSha))
      return err(makeError('PROTOCOL_ERROR', 'PR 缺少完整 head SHA'))
    const issues: CheckEvidenceIssues = new Map()
    const { owner, repo } = parsed.value
    const snapshot = await this.commitCheckSnapshot(
      parsed.value,
      `${owner}/${repo}`,
      input.headSha,
      input.prNumber,
      new Set(input.requiredChecks),
      issues,
    )
    if (!snapshot.ok) return snapshot

    const evidence = new Map<string, [CheckEvidence, ...CheckEvidence[]]>()
    const aggregatedChecks = aggregateRequiredCheckRuns(
      snapshot.value.checks.filter((check) => !issues.has(check.name)),
      snapshot.value.suiteWorkflows,
    )
    for (const check of aggregatedChecks) {
      evidence.set(check.name, [
        { source: 'check_run', id: String(check.id), conclusion: checkConclusion(check) },
      ])
    }
    for (const status of snapshot.value.statuses) {
      if (issues.has(status.context)) continue
      const fact: CheckEvidence = {
        source: 'commit_status',
        id: String(status.id),
        conclusion: status.state,
      }
      const facts = evidence.get(status.context)
      if (facts === undefined) evidence.set(status.context, [fact])
      else facts.push(fact)
    }
    return ok({ evidence, issues })
  }

  private async checkRunAnnotations(
    target: RemoteTarget,
    slug: string,
    checkId: number,
    secrets: readonly string[],
  ): Promise<readonly string[]> {
    const response = await this.request(
      target,
      `/repos/${slug}/check-runs/${checkId}/annotations?per_page=20`,
    )
    if (!response.ok || response.value.status !== 200 || !Array.isArray(response.value.json)) {
      return []
    }
    const entries: string[] = []
    for (const item of response.value.json.slice(0, 20)) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as {
        readonly path?: unknown
        readonly start_line?: unknown
        readonly annotation_level?: unknown
        readonly title?: unknown
        readonly message?: unknown
      }
      if (typeof row.message !== 'string' || row.message.trim() === '') continue
      const location =
        typeof row.path === 'string' && row.path.trim() !== ''
          ? typeof row.start_line === 'number' && Number.isSafeInteger(row.start_line)
            ? `${row.path}:${row.start_line}`
            : row.path
          : ''
      const level =
        typeof row.annotation_level === 'string' && row.annotation_level.trim() !== ''
          ? `[${row.annotation_level}] `
          : ''
      const title =
        typeof row.title === 'string' && row.title.trim() !== '' ? `${row.title.trim()}: ` : ''
      const formatted = sanitizeCiDiagnosticText(
        `${location === '' ? '' : `${location} `}${level}${title}${row.message}`,
        secrets,
        300,
      )
      if (formatted !== '') entries.push(formatted)
    }
    return entries
  }

  private async failedCheckDetails(
    target: RemoteTarget,
    slug: string,
    check: RawCheckRun,
    conclusion: string,
    workflows: ReadonlyMap<number, RawActionsRun>,
  ): Promise<
    Pick<RequiredCheckFact, 'failureTitle' | 'failureSummary' | 'failureExcerpt' | 'failedSteps'>
  > {
    if (['success', 'skipped', 'neutral', 'pending'].includes(conclusion)) return {}
    const { tokenKey } = targetIdentity(target)
    const secrets = [
      ...gitAuthSecrets(this.tokenCache.get(tokenKey) ?? this.explicitToken?.value),
      ...collectConfiguredGitHubSecrets(),
    ]
    const failureTitle =
      typeof check.output?.title === 'string'
        ? sanitizeCiDiagnosticText(check.output.title, secrets, 300)
        : ''
    const failureSummary =
      typeof check.output?.summary === 'string'
        ? sanitizeCiDiagnosticText(check.output.summary, secrets, 600)
        : ''
    const outputText =
      typeof check.output?.text === 'string'
        ? sanitizeCiDiagnosticText(check.output.text, secrets, 1400)
        : ''
    const annotations = await this.checkRunAnnotations(target, slug, check.id, secrets)
    let failedSteps: readonly string[] = []
    const suiteId = check.check_suite?.id
    const workflow =
      check.app?.slug === 'github-actions' && suiteId !== undefined
        ? workflows.get(suiteId)
        : undefined
    if (workflow !== undefined) {
      const jobs = await this.failedActionsJobs(target, slug, workflow, (value) =>
        sanitizeCiDiagnosticText(value, secrets, 160),
      )
      const matchingJobs = jobs.filter((job) => job.name === check.name)
      const selectedJobs = matchingJobs.length > 0 ? matchingJobs : jobs
      failedSteps = selectedJobs.flatMap((job) =>
        job.failedSteps.length > 0
          ? job.failedSteps.map((step) => `${job.name}: ${step}`)
          : [job.name],
      )
    }
    const combined = [failureSummary, ...annotations, outputText]
      .filter((part) => part !== '')
      .join('\n')
    const failureExcerpt = combined === '' ? '' : sanitizeCiDiagnosticText(combined, secrets, 2000)
    return {
      ...(failureTitle === '' ? {} : { failureTitle }),
      ...(failureSummary === '' ? {} : { failureSummary }),
      ...(failureExcerpt === '' ? {} : { failureExcerpt }),
      ...(failedSteps.length === 0 ? {} : { failedSteps: failedSteps.slice(0, 10) }),
    }
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0)
      return err(makeError('SCHEMA_VIOLATION', `PR 编号无效：${input.prNumber}`))

    const before = await this.pullRequestObservation(parsed.value, slug, input.prNumber)
    if (!before.ok) return before
    if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== before.value.headSha)
      return err(
        makeError(
          'CONFLICT',
          `PR_HEAD_DRIFT: PR #${before.value.number} head SHA ${before.value.headSha} 与目标 SHA ${input.expectedHeadSha} 不一致`,
        ),
      )

    const facts: RequiredCheckFact[] = []
    const required = new Set(input.requiredChecks)
    let activePullRequestWorkflow = false
    if (required.size > 0) {
      const snapshot = await this.commitCheckSnapshot(
        parsed.value,
        slug,
        before.value.headSha,
        input.prNumber,
        required,
        undefined,
        input.observeUnstartedWorkflow === true,
      )
      if (!snapshot.ok) return snapshot
      activePullRequestWorkflow = snapshot.value.activePullRequestWorkflow
      const { tokenKey } = targetIdentity(parsed.value)
      const secrets = [
        ...gitAuthSecrets(this.tokenCache.get(tokenKey) ?? this.explicitToken?.value),
        ...collectConfiguredGitHubSecrets(),
      ]
      const aggregatedChecks = aggregateRequiredCheckRuns(
        snapshot.value.checks,
        snapshot.value.suiteWorkflows,
      )
      for (const check of aggregatedChecks) {
        const conclusion = checkConclusion(check)
        const details = await this.failedCheckDetails(
          parsed.value,
          slug,
          check,
          conclusion,
          snapshot.value.workflows,
        )
        const suiteId = check.check_suite?.id
        const failedWorkflow =
          check.app?.slug === 'github-actions' && suiteId !== undefined
            ? snapshot.value.workflows.get(suiteId)
            : undefined
        facts.push({
          name: check.name,
          source: 'check_run',
          conclusion,
          externalId: String(check.id),
          detailsUrl: check.details_url ?? null,
          ...(failedWorkflow !== undefined
            ? {
                workflowRunId: failedWorkflow.id,
                workflowRunAttempt: failedWorkflow.run_attempt,
              }
            : {}),
          ...details,
        })
      }
      for (const status of snapshot.value.statuses) {
        const failed = status.state === 'failure' || status.state === 'error'
        const description =
          failed && typeof status.description === 'string'
            ? sanitizeCiDiagnosticText(status.description, secrets, 300)
            : ''
        facts.push({
          name: status.context,
          source: 'commit_status',
          conclusion: status.state,
          externalId: String(status.id),
          detailsUrl: status.target_url ?? null,
          ...(description === ''
            ? {}
            : { failureSummary: description, failureExcerpt: description }),
        })
      }
    }

    const after = await this.pullRequestObservation(parsed.value, slug, input.prNumber)
    if (!after.ok) return after
    if (
      after.value.headSha !== before.value.headSha ||
      after.value.baseSha !== before.value.baseSha ||
      after.value.headBranch !== before.value.headBranch ||
      after.value.baseBranch !== before.value.baseBranch ||
      after.value.merged !== before.value.merged ||
      after.value.state !== before.value.state
    )
      return err(makeError('CONFLICT', 'PR 在观测期间发生变化；本次 check 证据作废'))

    const prMergeable =
      after.value.mergeable !== undefined ? after.value.mergeable : before.value.mergeable
    const prMergeableState =
      after.value.mergeableState !== undefined
        ? after.value.mergeableState
        : before.value.mergeableState

    return ok({
      repoId: input.repoId,
      repo: slug,
      remoteUrl: input.remoteUrl,
      prNumber: before.value.number,
      prUrl: before.value.url,
      prState: before.value.state,
      ...(before.value.merged === undefined ? {} : { prMerged: before.value.merged }),
      ...(prMergeable === undefined ? {} : { prMergeable }),
      ...(prMergeableState === undefined ? {} : { prMergeableState }),
      headBranch: before.value.headBranch,
      baseBranch: before.value.baseBranch,
      headSha: before.value.headSha,
      ...(before.value.baseSha === undefined ? {} : { baseSha: before.value.baseSha }),
      ...(before.value.mergeCommitSha === undefined
        ? {}
        : { mergeCommitSha: before.value.mergeCommitSha }),
      observedAt: input.observedAt,
      ...(activePullRequestWorkflow ? { activePullRequestWorkflow: true } : {}),
      checks: facts,
    })
  }

  /**
   * 列出某仓库带指定 label 的 open issue（poller 的扫描入口）。
   *
   * 三个刻意的判断：
   *   - **过滤 PR**：issues API 会把 PR 混进结果，`pull_request !== undefined` 一律丢弃；
   *   - **分页**：每页 100 条，读完不足一页即停；触到 `maxPages` 上限时
   *     返回 `truncated: true`，不静默截断（100 条单页上限会漏 issue）；
   *   - **同轮去重**：分页期间 issue 状态变化可能导致跨页重复，按 number 保留首条。
   *
   * label 为空直接拒绝：GitHub 在 `labels=` 为空时会退化成列出全部 open issue，
   * 那等于跨过 label 闸门。
   */
  async listOpenIssues(
    remoteUrl: string,
    label: string,
    opts: { readonly maxPages?: number; readonly startPage?: number } = {},
  ): Promise<Result<IssueList>> {
    const trimmedLabel = label.trim()
    if (trimmedLabel === '') {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          'listOpenIssues 需要非空 label：空 label 会列出全部 open issue，跨过 label 闸门',
        ),
      )
    }
    const maxPages = opts.maxPages ?? LIST_MAX_PAGES
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      return err(makeError('WORKSPACE_ERROR', `maxPages 必须是正整数，收到:${maxPages}`))
    }
    const startPage = opts.startPage ?? 1
    if (!Number.isInteger(startPage) || startPage < 1) {
      return err(makeError('WORKSPACE_ERROR', `startPage 必须是正整数，收到:${startPage}`))
    }

    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    /** 跨页按 number 去重；Map 保留首次出现的顺序 */
    const byNumber = new Map<number, ListedIssue>()
    let truncated = false
    const endPage = startPage + maxPages - 1

    for (let page = startPage; page <= endPage; page++) {
      // URLSearchParams 负责编码 label 里的空格 / 中文 / 斜杠 —— 手拼 query 会在这里出错；
      // 按创建时间升序扫描（老单优先），避免新开 issue 把早期治理单长期压在尾部或挤出分页上限
      const query = new URLSearchParams({
        state: 'open',
        labels: trimmedLabel,
        sort: 'created',
        direction: 'asc',
        per_page: String(LIST_PAGE_SIZE),
        page: String(page),
      })
      const r = await this.request(parsed.value, `/repos/${slug}/issues?${query.toString()}`)
      if (!r.ok) return r
      if (r.value.status !== 200) {
        return err(makeError('WORKSPACE_ERROR', `列出 Issue 返回非预期状态 HTTP ${r.value.status}`))
      }
      if (!Array.isArray(r.value.json)) {
        return err(makeError('PROTOCOL_ERROR', `Issue 列表响应不是数组:${slug} page=${page}`))
      }

      for (const raw of r.value.json) {
        const issue = parseListedIssue(raw)
        if (!issue.ok) return issue
        if (issue.value.isPullRequest) continue
        if (!byNumber.has(issue.value.number)) byNumber.set(issue.value.number, issue.value)
      }

      // 既无 Link rel="next" 又不足一页 = 没有下一页。
      if (!r.value.hasNextPage && r.value.json.length < LIST_PAGE_SIZE) break
      if (page === endPage) {
        truncated = r.value.hasNextPage || r.value.json.length >= LIST_PAGE_SIZE
      }
    }

    return ok({ issues: [...byNumber.values()], truncated })
  }

  /**
   * 为来源独立对账列出全量 Issue（含 open 与 closed、不按 label 预过滤），
   * 自动过滤 PR 并按 number 去重，完整回报扫描页数与是否触发分页截断。
   */
  async listIssuesForReconciliation(
    remoteUrl: string,
    opts: {
      readonly state?: 'all' | 'open' | 'closed'
      readonly sort?: 'created' | 'updated'
      readonly direction?: 'asc' | 'desc'
      readonly since?: string
      readonly startPage?: number
      readonly maxPages?: number
    } = {},
  ): Promise<Result<ReconciliationIssueList>> {
    const maxPages = opts.maxPages ?? LIST_MAX_PAGES
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      return err(makeError('WORKSPACE_ERROR', `maxPages 必须是正整数，收到:${maxPages}`))
    }
    const startPage = opts.startPage ?? 1
    if (!Number.isInteger(startPage) || startPage < 1) {
      return err(makeError('WORKSPACE_ERROR', `startPage 必须是正整数，收到:${startPage}`))
    }

    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const byNumber = new Map<number, ListedIssue>()
    let truncated = false
    let pagesScanned = 0
    const endPage = startPage + maxPages - 1

    for (let page = startPage; page <= endPage; page++) {
      const query = new URLSearchParams({
        state: opts.state ?? 'all',
        sort: opts.sort ?? 'created',
        direction: opts.direction ?? 'asc',
        per_page: String(LIST_PAGE_SIZE),
        page: String(page),
      })
      if (opts.since !== undefined && opts.since.trim() !== '') {
        query.set('since', opts.since.trim())
      }
      const r = await this.request(parsed.value, `/repos/${slug}/issues?${query.toString()}`)
      if (!r.ok) return r
      if (r.value.status !== 200) {
        return err(
          makeError('WORKSPACE_ERROR', `来源对账列出 Issue 返回非预期状态 HTTP ${r.value.status}`),
        )
      }
      if (!Array.isArray(r.value.json)) {
        return err(
          makeError('PROTOCOL_ERROR', `来源对账 Issue 列表响应不是数组:${slug} page=${page}`),
        )
      }
      pagesScanned += 1

      for (const raw of r.value.json) {
        const issue = parseListedIssue(raw)
        if (!issue.ok) return issue
        if (issue.value.isPullRequest) continue
        if (!byNumber.has(issue.value.number)) byNumber.set(issue.value.number, issue.value)
      }

      if (!r.value.hasNextPage && r.value.json.length < LIST_PAGE_SIZE) break
      if (page === endPage) {
        truncated = r.value.hasNextPage || r.value.json.length >= LIST_PAGE_SIZE
      }
    }

    return ok({ issues: [...byNumber.values()], pagesScanned, truncated })
  }

  /** 读取单条 Issue 的生命周期事件（labeled/unlabeled/closed/reopened/transferred 等），用于还原首次合资格时刻。 */
  async listIssueLifecycleEvents(
    remoteUrl: string,
    issueNumber: number,
    opts: { readonly maxPages?: number } = {},
  ): Promise<Result<IssueLifecycleEventList>> {
    const maxPages = opts.maxPages ?? LIST_MAX_PAGES
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      return err(makeError('WORKSPACE_ERROR', `maxPages 必须是正整数，收到:${maxPages}`))
    }
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const events: IssueLifecycleEvent[] = []
    let truncated = false
    let pagesScanned = 0

    for (let page = 1; page <= maxPages; page++) {
      const query = new URLSearchParams({
        per_page: String(LIST_PAGE_SIZE),
        page: String(page),
      })
      const r = await this.request(
        parsed.value,
        `/repos/${slug}/issues/${issueNumber}/events?${query.toString()}`,
      )
      if (!r.ok) return r
      if (r.value.status !== 200) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `读取 Issue 生命周期事件返回非预期状态 HTTP ${r.value.status}`,
          ),
        )
      }
      if (!Array.isArray(r.value.json)) {
        return err(
          makeError('PROTOCOL_ERROR', `Issue 生命周期事件响应不是数组:${slug}#${issueNumber}`),
        )
      }
      pagesScanned += 1

      for (const raw of r.value.json) {
        const parsedEv = parseIssueLifecycleEvent(raw)
        if (!parsedEv.ok) return parsedEv
        events.push(parsedEv.value)
      }

      if (!r.value.hasNextPage && r.value.json.length < LIST_PAGE_SIZE) break
      if (page === maxPages) {
        truncated = r.value.hasNextPage || r.value.json.length >= LIST_PAGE_SIZE
      }
    }

    return ok({ events, pagesScanned, truncated })
  }

  async issueActor(remoteUrl: string): Promise<Result<string>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const response = await this.request(parsed.value, '/user')
    if (!response.ok) return response
    const login = (response.value.json as { login?: unknown } | null)?.login
    return response.value.status === 200 && typeof login === 'string'
      ? ok(login)
      : err(makeError('PROTOCOL_ERROR', 'GitHub 用户响应缺少 login'))
  }

  async listIssueComments(
    remoteUrl: string,
    number: number,
    since?: string,
  ): Promise<Result<IssueCommentPage>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const comments: IssueComment[] = []
    for (let page = 1; page <= 10; page++) {
      const query = new URLSearchParams({ per_page: '100', page: String(page) })
      if (since !== undefined) query.set('since', since)
      const response = await this.request(
        parsed.value,
        `/repos/${owner}/${repo}/issues/${number}/comments?${query}`,
      )
      if (!response.ok) return response
      if (response.value.status !== 200 || !Array.isArray(response.value.json)) {
        return err(makeError('PROTOCOL_ERROR', 'GitHub 评论列表响应无效'))
      }
      for (const raw of response.value.json) {
        const comment = parseIssueComment(raw)
        if (comment === null) return err(makeError('PROTOCOL_ERROR', 'GitHub 评论缺少必需字段'))
        comments.push(comment)
      }
      if (response.value.json.length < 100) return ok({ comments, truncated: false })
    }
    return ok({ comments, truncated: true })
  }

  async createIssue(
    remoteUrl: string,
    input: CreateIssueInput,
  ): Promise<Result<IssueBodySnapshot>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(parsed.value, `/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      body: {
        title: input.title,
        body: input.body,
        ...(input.labels !== undefined && input.labels.length > 0 ? { labels: input.labels } : {}),
      },
    })
    if (!response.ok) return response
    const raw = response.value.json as {
      number?: unknown
      title?: unknown
      body?: unknown
      state?: unknown
      state_reason?: unknown
      closed_at?: unknown
      labels?: unknown
      author_association?: unknown
      updated_at?: unknown
      user?: { login?: unknown } | null
    } | null
    if (
      response.value.status !== 201 ||
      raw === null ||
      typeof raw.number !== 'number' ||
      typeof raw.title !== 'string'
    ) {
      return err(
        makeError('PROTOCOL_ERROR', `创建 Issue 响应无效（HTTP ${response.value.status}）`),
      )
    }
    const labels = labelNames(raw.labels)
    const stateReason = parseIssueStateReason(raw.state_reason)
    return ok({
      number: raw.number,
      title: raw.title,
      body: typeof raw.body === 'string' ? raw.body : '',
      state: raw.state === 'closed' ? 'closed' : 'open',
      ...(stateReason === undefined ? {} : { stateReason }),
      ...(labels.length > 0 ? { labels } : {}),
      ...(typeof raw.closed_at === 'string' || raw.closed_at === null
        ? { closedAt: raw.closed_at }
        : {}),
      ...(typeof raw.user?.login === 'string' ? { author: raw.user.login } : {}),
      ...(typeof raw.author_association === 'string'
        ? { authorAssociation: raw.author_association }
        : {}),
      ...(typeof raw.updated_at === 'string' ? { updatedAt: raw.updated_at } : {}),
    })
  }

  async findOpenIssueByMarker(
    remoteUrl: string,
    marker: string,
  ): Promise<Result<IssueBodySnapshot | null>> {
    const trimmed = marker.trim()
    if (trimmed === '') {
      return err(makeError('SCHEMA_VIOLATION', 'findOpenIssueByMarker 需要非空 marker'))
    }
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    for (let page = 1; page <= LIST_MAX_PAGES; page++) {
      const query = new URLSearchParams({
        state: 'open',
        sort: 'created',
        direction: 'asc',
        per_page: String(LIST_PAGE_SIZE),
        page: String(page),
      })
      const r = await this.request(
        parsed.value,
        `/repos/${owner}/${repo}/issues?${query.toString()}`,
      )
      if (!r.ok) return r
      if (r.value.status !== 200 || !Array.isArray(r.value.json)) {
        return err(
          makeError('PROTOCOL_ERROR', `查询 open issues 响应无效（HTTP ${r.value.status}）`),
        )
      }
      for (const raw of r.value.json) {
        if (typeof raw !== 'object' || raw === null) continue
        const item = raw as {
          number?: unknown
          title?: unknown
          body?: unknown
          state?: unknown
          state_reason?: unknown
          closed_at?: unknown
          labels?: unknown
          pull_request?: unknown
          author_association?: unknown
          updated_at?: unknown
          user?: { login?: unknown } | null
        }
        if (item.pull_request !== undefined) continue
        if (typeof item.number !== 'number' || typeof item.title !== 'string') continue
        const bodyText = typeof item.body === 'string' ? item.body : ''
        if (bodyText.includes(trimmed)) {
          const labels = labelNames(item.labels)
          const stateReason = parseIssueStateReason(item.state_reason)
          return ok({
            number: item.number,
            title: item.title,
            body: bodyText,
            state: item.state === 'closed' ? 'closed' : 'open',
            ...(stateReason === undefined ? {} : { stateReason }),
            ...(labels.length > 0 ? { labels } : {}),
            ...(typeof item.closed_at === 'string' || item.closed_at === null
              ? { closedAt: item.closed_at }
              : {}),
            ...(typeof item.user?.login === 'string' ? { author: item.user.login } : {}),
            ...(typeof item.author_association === 'string'
              ? { authorAssociation: item.author_association }
              : {}),
            ...(typeof item.updated_at === 'string' ? { updatedAt: item.updated_at } : {}),
          })
        }
      }
      if (r.value.json.length < LIST_PAGE_SIZE) break
    }
    return ok(null)
  }

  async createIssueComment(
    remoteUrl: string,
    number: number,
    body: string,
    deadline?: IssueCommentSendDeadline,
  ): Promise<Result<IssueComment>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(
      parsed.value,
      `/repos/${owner}/${repo}/issues/${number}/comments`,
      {
        method: 'POST',
        body: { body },
        ...(deadline === undefined ? {} : { commentDeadline: deadline }),
      },
    )
    if (!response.ok) return response
    const comment = parseIssueComment(response.value.json)
    return response.value.status === 201 && comment !== null
      ? ok(comment)
      : err(makeError('PROTOCOL_ERROR', `创建评论响应无效（HTTP ${response.value.status}）`))
  }

  /** 原地更新既有 Issue/PR 评论，避免每轮轮询重复刷屏。 */
  async updateIssueComment(
    remoteUrl: string,
    commentId: number,
    body: string,
  ): Promise<Result<IssueComment>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(
      parsed.value,
      `/repos/${owner}/${repo}/issues/comments/${commentId}`,
      {
        method: 'PATCH',
        body: { body },
      },
    )
    if (!response.ok) return response
    const comment = parseIssueComment(response.value.json)
    return response.value.status === 200 && comment !== null
      ? ok(comment)
      : err(makeError('PROTOCOL_ERROR', `更新评论响应无效（HTTP ${response.value.status}）`))
  }

  /** 查询与指定 Issue 通过 timeline（cross-referenced/connected/closed）关联的修复 PR 引用。 */
  async listLinkedPullRequests(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly IssueLinkedPullRequestRef[]>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(
      parsed.value,
      `/repos/${owner}/${repo}/issues/${number}/timeline?per_page=100`,
      { allowStatuses: [404, 410, 501] },
    )
    if (!response.ok) return response
    if (
      response.value.status === 404 ||
      response.value.status === 410 ||
      response.value.status === 501
    ) {
      return ok([])
    }
    if (response.value.status !== 200 || !Array.isArray(response.value.json)) {
      return err(
        makeError(
          'PROTOCOL_ERROR',
          `查询 Issue 时间线关联 PR 响应无效（HTTP ${response.value.status}）`,
        ),
      )
    }
    const byNumber = new Map<number, IssueLinkedPullRequestRef>()
    for (const raw of response.value.json) {
      if (typeof raw !== 'object' || raw === null) continue
      const evt = raw as {
        event?: unknown
        commit_id?: unknown
        source?: { issue?: Record<string, unknown> | null } | null
        subject?: Record<string, unknown> | null
        pull_request?: Record<string, unknown> | null
      }
      const candidate =
        evt.source?.issue ?? evt.pull_request ?? evt.subject ?? (raw as Record<string, unknown>)
      const prRaw = candidate.pull_request
      const isPrCandidate =
        evt.event === 'connected' ||
        evt.event === 'cross-referenced' ||
        (prRaw !== undefined && prRaw !== null && typeof prRaw === 'object')
      if (!isPrCandidate || typeof candidate.number !== 'number' || candidate.number <= 0) {
        if (evt.event === 'cross-referenced' && prRaw === undefined) continue
      }
      if (
        typeof candidate.number !== 'number' ||
        !Number.isSafeInteger(candidate.number) ||
        candidate.number <= 0 ||
        prRaw === undefined ||
        prRaw === null ||
        typeof prRaw !== 'object'
      ) {
        continue
      }
      const prMeta = prRaw as {
        merged_at?: unknown
        html_url?: unknown
        url?: unknown
        merge_commit_sha?: unknown
      }
      const merged = typeof prMeta.merged_at === 'string' && prMeta.merged_at.trim() !== ''
      const mergeCommitSha =
        typeof prMeta.merge_commit_sha === 'string'
          ? prMeta.merge_commit_sha
          : typeof evt.commit_id === 'string'
            ? evt.commit_id
            : null
      const url =
        typeof candidate.html_url === 'string'
          ? candidate.html_url
          : typeof prMeta.html_url === 'string'
            ? prMeta.html_url
            : undefined
      const state =
        candidate.state === 'closed' ? 'closed' : candidate.state === 'open' ? 'open' : undefined
      const prev = byNumber.get(candidate.number)
      byNumber.set(candidate.number, {
        number: candidate.number,
        ...(url !== undefined ? { url } : prev?.url !== undefined ? { url: prev.url } : {}),
        ...(state !== undefined
          ? { state }
          : prev?.state !== undefined
            ? { state: prev.state }
            : {}),
        ...(merged || prev?.merged === true ? { merged: true } : {}),
        ...(mergeCommitSha !== null
          ? { mergeCommitSha }
          : prev?.mergeCommitSha !== undefined
            ? { mergeCommitSha: prev.mergeCommitSha }
            : {}),
      })
    }
    return ok([...byNumber.values()])
  }

  /** 查询仍未关闭的前置依赖 issue 详情列表（含标签与链接）；若服务端未启用依赖端点则退回空数组。 */
  async listOpenBlockingIssues(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly OpenBlockingIssue[]>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(
      parsed.value,
      `/repos/${owner}/${repo}/issues/${number}/dependencies/blocked_by?per_page=100`,
      { allowStatuses: [404, 410, 501] },
    )
    if (!response.ok) return response
    if (
      response.value.status === 404 ||
      response.value.status === 410 ||
      response.value.status === 501
    ) {
      return ok([])
    }
    if (response.value.status !== 200 || !Array.isArray(response.value.json)) {
      return err(
        makeError('PROTOCOL_ERROR', `查询前置依赖列表响应无效（HTTP ${response.value.status}）`),
      )
    }
    const byNumber = new Map<number, OpenBlockingIssue>()
    for (const raw of response.value.json) {
      if (typeof raw !== 'object' || raw === null) continue
      const item = raw as {
        number?: unknown
        title?: unknown
        labels?: unknown
        state?: unknown
        html_url?: unknown
        repository_url?: unknown
      }
      if (
        typeof item.number !== 'number' ||
        !Number.isInteger(item.number) ||
        item.number <= 0 ||
        item.state === 'closed'
      ) {
        continue
      }
      const repoFullName = (() => {
        if (typeof item.repository_url === 'string') {
          const m = /\/repos\/([^/]+\/[^/]+)\/?$/i.exec(item.repository_url.trim())
          if (m?.[1] !== undefined) return m[1]
        }
        if (typeof item.html_url === 'string') {
          const m = /https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/\d+/i.exec(item.html_url.trim())
          if (m?.[1] !== undefined) return m[1]
        }
        return null
      })()
      const labels: string[] = []
      if (Array.isArray(item.labels)) {
        for (const rawLabel of item.labels) {
          if (typeof rawLabel === 'string' && rawLabel.trim() !== '') {
            labels.push(rawLabel.trim())
          } else if (
            typeof rawLabel === 'object' &&
            rawLabel !== null &&
            typeof (rawLabel as { name?: unknown }).name === 'string' &&
            (rawLabel as { name: string }).name.trim() !== ''
          ) {
            labels.push((rawLabel as { name: string }).name.trim())
          }
        }
      }
      byNumber.set(item.number, {
        number: item.number,
        title: typeof item.title === 'string' ? item.title : '',
        labels,
        state: typeof item.state === 'string' && item.state !== '' ? item.state : 'open',
        htmlUrl: typeof item.html_url === 'string' && item.html_url !== '' ? item.html_url : null,
        ...(repoFullName === null ? {} : { repoFullName }),
      })
    }
    return ok([...byNumber.values()].sort((a, b) => a.number - b.number))
  }

  /** 查询仍未关闭的前置依赖 issue 编号列表；若服务端未启用依赖端点则退回空数组。 */
  async listOpenBlockingIssueNumbers(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly number[]>> {
    const detailed = await this.listOpenBlockingIssues(remoteUrl, number)
    if (!detailed.ok) return detailed
    return ok(detailed.value.map((item) => item.number))
  }

  async closeIssue(
    remoteUrl: string,
    number: number,
    reason: 'completed' | 'not_planned',
  ): Promise<Result<void>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const response = await this.request(parsed.value, `/repos/${owner}/${repo}/issues/${number}`, {
      method: 'PATCH',
      body: { state: 'closed', state_reason: reason },
    })
    if (!response.ok) return response
    return response.value.status === 200
      ? ok(undefined)
      : err(makeError('PROTOCOL_ERROR', `关闭 Issue 返回 HTTP ${response.value.status}`))
  }

  async getIssue(remoteUrl: string, issueNumber: number): Promise<Result<IssueInfo>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const { owner, repo } = parsed.value
    const slug = `${owner}/${repo}`

    const r = await this.request(parsed.value, `/repos/${slug}/issues/${issueNumber}`)
    if (!r.ok) return r
    if (r.value.status !== 200) {
      return err(makeError('WORKSPACE_ERROR', `读取 Issue 返回非预期状态 HTTP ${r.value.status}`))
    }

    const raw = r.value.json as {
      number?: number
      title?: string
      body?: string | null
      state?: string
      state_reason?: unknown
      created_at?: string | null
      closed_at?: string | null
      updated_at?: string | null
      comments?: number | null
      author_association?: string | null
      user?: { login?: string | null } | null
      labels?: { name: string }[]
      pull_request?: unknown
      issue_dependencies_summary?: unknown
    } | null

    // 200 但形状不对 = 契约被破坏,不是「没有这个 Issue」。
    // 不做乐观解构:labels 缺失时 .map 会以 TypeError 冒泡,吞掉真实原因。
    if (raw === null || typeof raw.number !== 'number' || typeof raw.title !== 'string') {
      return err(makeError('PROTOCOL_ERROR', `Issue 响应缺少 number/title:${slug}`))
    }

    const openBlockers = parseOpenBlockers(raw.issue_dependencies_summary)
    if (!openBlockers.ok) return openBlockers

    const author =
      typeof raw.user?.login === 'string' && raw.user.login.trim() !== ''
        ? raw.user.login
        : undefined
    const authorAssociation =
      typeof raw.author_association === 'string' && raw.author_association.trim() !== ''
        ? raw.author_association
        : undefined
    const updatedAt =
      typeof raw.updated_at === 'string' && raw.updated_at.trim() !== ''
        ? raw.updated_at
        : undefined
    const createdAt =
      typeof raw.created_at === 'string' && raw.created_at.trim() !== ''
        ? raw.created_at
        : undefined
    const stateReason = parseIssueStateReason(raw.state_reason)

    return ok({
      number: raw.number,
      title: raw.title,
      body: raw.body ?? '',
      labels: Array.isArray(raw.labels) ? raw.labels.map((l) => l.name) : [],
      state: raw.state === 'closed' ? 'closed' : 'open',
      ...(stateReason === undefined ? {} : { stateReason }),
      ...(createdAt === undefined ? {} : { createdAt }),
      closedAt: typeof raw.closed_at === 'string' ? raw.closed_at : null,
      isPullRequest: raw.pull_request !== undefined,
      openBlockers: openBlockers.value,
      ...(author === undefined ? {} : { author }),
      ...(authorAssociation === undefined ? {} : { authorAssociation }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(typeof raw.comments === 'number' && Number.isInteger(raw.comments) && raw.comments >= 0
        ? { commentsCount: raw.comments }
        : {}),
    })
  }

  /**
   * 只读采集指定验收分支的有效规则。能力探测可降级，战役证据不能把不可读当无规则。
   * 仅输出规范化摘要，不保存 GitHub 原始配置、凭据、分支尖端或时间。
   */
  async readEffectiveRepositoryRules(
    remoteUrl: string,
    targetBranch: string,
  ): Promise<Result<{ readonly digest: string }>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const branch = targetBranch.trim()
    if (!branch || branch !== targetBranch) {
      return err(makeError('SCHEMA_VIOLATION', '读取验收仓库规则需要准确的 targetBranch'))
    }
    const slug = `${parsed.value.owner}/${parsed.value.repo}`
    const repoPath = `/repos/${slug}`
    const branchPath = `${repoPath}/branches/${encodeURIComponent(branch)}`
    const [repository, branchInfo, rules] = await Promise.all([
      this.request(parsed.value, repoPath),
      this.request(parsed.value, branchPath),
      this.request(
        parsed.value,
        `${repoPath}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
      ),
    ])
    if (!repository.ok) return repository
    if (!branchInfo.ok) return branchInfo
    if (!rules.ok) return rules
    const isRecord = (raw: unknown): raw is Record<string, unknown> =>
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    const record = (raw: unknown) => (isRecord(raw) ? raw : null)
    const repo = record(repository.value.json)
    const ref = record(branchInfo.value.json)
    const protectionSummary = record(ref?.protection)
    if (
      repository.value.status !== 200 ||
      branchInfo.value.status !== 200 ||
      rules.value.status !== 200 ||
      rules.value.hasNextPage ||
      repo === null ||
      typeof repo.id !== 'number' ||
      !Number.isSafeInteger(repo.id) ||
      repo.id <= 0 ||
      typeof repo.full_name !== 'string' ||
      repo.full_name.toLowerCase() !== slug.toLowerCase() ||
      typeof repo.allow_merge_commit !== 'boolean' ||
      typeof repo.allow_squash_merge !== 'boolean' ||
      typeof repo.allow_rebase_merge !== 'boolean' ||
      ref?.name !== branch ||
      typeof ref.protected !== 'boolean' ||
      typeof protectionSummary?.enabled !== 'boolean' ||
      !Array.isArray(rules.value.json)
    ) {
      return err(makeError('SCHEMA_VIOLATION', '验收仓库、分支或有效规则响应不完整'))
    }
    const activeRules: string[] = []
    for (const raw of rules.value.json) {
      const rule = record(raw)
      const parameters = record(rule?.parameters)
      if (
        typeof rule?.type !== 'string' ||
        !rule.type.trim() ||
        (rule.parameters !== undefined && rule.parameters !== null && parameters === null) ||
        (rule.type === 'pull_request' &&
          (typeof parameters?.required_approving_review_count !== 'number' ||
            !Number.isSafeInteger(parameters.required_approving_review_count) ||
            parameters.required_approving_review_count < 0)) ||
        (rule.type === 'merge_queue' && typeof parameters?.merge_method !== 'string') ||
        (rule.type === 'required_status_checks' &&
          !Array.isArray(parameters?.required_status_checks))
      ) {
        return err(makeError('SCHEMA_VIOLATION', '验收仓库有效规则包含无法核验的条目'))
      }
      activeRules.push(
        canonicalJson({
          type: rule.type,
          parameters: rule.parameters ?? null,
          ruleset_id: rule.ruleset_id ?? null,
        }),
      )
    }
    let legacyProtection: Record<string, unknown> | null = null
    if (protectionSummary.enabled) {
      const protection = await this.request(parsed.value, `${branchPath}/protection`)
      if (!protection.ok) return protection
      legacyProtection = record(protection.value.json)
      if (
        protection.value.status !== 200 ||
        legacyProtection === null ||
        !(
          'required_status_checks' in legacyProtection ||
          'required_pull_request_reviews' in legacyProtection ||
          'enforce_admins' in legacyProtection
        )
      ) {
        return err(makeError('SCHEMA_VIOLATION', '验收仓库经典分支保护无法核验'))
      }
    } else if (ref.protected && activeRules.length === 0) {
      return err(makeError('SCHEMA_VIOLATION', '验收仓库已保护分支缺少有效规则证据'))
    }
    return ok({
      digest: `sha256:${sha256CanonicalJson({
        version: 1,
        repository: `${parsed.value.authority ?? parsed.value.host}/${slug}`.toLowerCase(),
        repository_id: repo.id,
        target_branch: branch,
        allow_merge_commit: repo.allow_merge_commit,
        allow_squash_merge: repo.allow_squash_merge,
        allow_rebase_merge: repo.allow_rebase_merge,
        allow_auto_merge: repo.allow_auto_merge ?? null,
        delete_branch_on_merge: repo.delete_branch_on_merge ?? null,
        legacy_protection: legacyProtection,
        active_rules: activeRules.sort(),
      })}`,
    })
  }

  /**
   * 探测远端目标分支是否启用了 GitHub 原生 Merge Queue（Repository Rulesets）。
   * 对不支持 rulesets API 或 403/404 的仓库安全降级为 `supported: false`，不静默失败也不阻断本地队列。
   */
  async probeNativeMergeQueueCapability(
    remoteUrl: string,
    baseBranch: string,
  ): Promise<Result<NativeMergeQueueCapability>> {
    const parsed = parseRemoteUrl(remoteUrl)
    if (!parsed.ok) return parsed
    const branch = baseBranch.trim()
    if (branch === '') {
      return err(makeError('SCHEMA_VIOLATION', '探测原生 Merge Queue 需要非空 baseBranch'))
    }
    const slug = `${parsed.value.owner}/${parsed.value.repo}`
    const response = await this.request(
      parsed.value,
      `/repos/${slug}/rules/branches/${encodeURIComponent(branch)}`,
      { allowStatuses: [403, 404, 501] },
    )
    if (!response.ok) return response

    if (
      response.value.status === 403 ||
      response.value.status === 404 ||
      response.value.status === 501
    ) {
      return ok({
        supported: false,
        enabled: false,
        source: 'unsupported',
        reason: `远端 rulesets 接口返回 HTTP ${response.value.status}，降级使用本地串行合并队列`,
      })
    }
    if (response.value.status !== 200 || !Array.isArray(response.value.json)) {
      return ok({
        supported: false,
        enabled: false,
        source: 'unsupported',
        reason: `远端 rulesets 响应非预期（HTTP ${response.value.status}），降级使用本地串行合并队列`,
      })
    }

    const enabled = response.value.json.some(
      (rule) =>
        typeof rule === 'object' &&
        rule !== null &&
        (rule as { readonly type?: unknown }).type === 'merge_queue',
    )
    return ok({
      supported: true,
      enabled,
      source: 'github_rulesets',
      reason: enabled
        ? `分支 ${branch} 已配置 GitHub 原生 merge_queue 规则`
        : `分支 ${branch} 支持 rulesets API 但未启用 merge_queue 规则`,
    })
  }

  /**
   * 探测远端目标分支的实际集成一致性保证（rulesets merge_queue / 经典分支保护 strict required checks / REST expected_head_sha）。
   * 对 403/404/501 等权限或 GHES 版本受限场景显式返回 `rest_expected_head_unverified` 与残余风险，不伪称原子保证。
   */
  async probeMergeIntegrationCapability(
    input: MergeIntegrationCapabilityInput,
  ): Promise<Result<MergeIntegrationCapability>> {
    const parsed = parseRemoteUrl(input.remoteUrl)
    if (!parsed.ok) return parsed
    const branch = input.baseBranch.trim()
    if (branch === '') {
      return err(makeError('SCHEMA_VIOLATION', '探测集成能力需要非空 baseBranch'))
    }
    const mq = await this.probeNativeMergeQueueCapability(input.remoteUrl, branch)
    if (!mq.ok) return mq
    if (mq.value.supported && mq.value.enabled) {
      return ok({
        mode: 'native_merge_queue',
        atomicBaseBinding: true,
        nativeMergeQueueEnabled: true,
        strictRequiredStatusChecks: true,
        residualRisk: null,
        reason: mq.value.reason,
      })
    }

    const slug = `${parsed.value.owner}/${parsed.value.repo}`
    const protection = await this.request(
      parsed.value,
      `/repos/${slug}/branches/${encodeURIComponent(branch)}/protection`,
      { allowStatuses: [403, 404, 501] },
    )
    if (!protection.ok) return protection

    if (
      protection.value.status === 200 &&
      typeof protection.value.json === 'object' &&
      protection.value.json !== null
    ) {
      const rsc = (
        protection.value.json as {
          required_status_checks?: { strict?: unknown } | null
        }
      ).required_status_checks
      const strict = rsc !== null && rsc !== undefined && rsc.strict === true
      if (strict) {
        return ok({
          mode: 'strict_required_checks',
          atomicBaseBinding: true,
          nativeMergeQueueEnabled: false,
          strictRequiredStatusChecks: true,
          residualRisk: null,
          reason: `分支 ${branch} 已启用 strict required status checks，远端会拒绝落后 base 的合入`,
        })
      }
      return ok({
        mode: 'rest_expected_head',
        atomicBaseBinding: false,
        nativeMergeQueueEnabled: false,
        strictRequiredStatusChecks: false,
        residualRisk: 'external_base_advance_between_precheck_and_put',
        reason: `分支 ${branch} 未启用原生 merge_queue 与 strict required checks，仅支持 expected_head_sha 原子绑定`,
      })
    }

    if (
      protection.value.status === 403 ||
      protection.value.status === 404 ||
      protection.value.status === 501
    ) {
      return ok({
        mode: 'rest_expected_head_unverified',
        atomicBaseBinding: false,
        nativeMergeQueueEnabled: false,
        strictRequiredStatusChecks: null,
        residualRisk: 'external_base_advance_between_precheck_and_put',
        reason: `无法核验 ${branch} 分支保护（HTTP ${protection.value.status}）；${mq.value.reason}`,
      })
    }

    return ok({
      mode: 'rest_expected_head_unverified',
      atomicBaseBinding: false,
      nativeMergeQueueEnabled: false,
      strictRequiredStatusChecks: null,
      residualRisk: 'external_base_advance_between_precheck_and_put',
      reason: `分支 ${branch} 保护状态非预期（HTTP ${protection.value.status}）；降级按 REST expected_head_sha 处理`,
    })
  }
}

function parseIssueComment(raw: unknown): IssueComment | null {
  if (typeof raw !== 'object' || raw === null) return null
  const item = raw as {
    id?: unknown
    body?: unknown
    created_at?: unknown
    author_association?: unknown
    user?: { login?: unknown }
  }
  if (
    typeof item.id !== 'number' ||
    !Number.isSafeInteger(item.id) ||
    typeof item.body !== 'string' ||
    typeof item.created_at !== 'string' ||
    typeof item.user?.login !== 'string'
  ) {
    return null
  }
  return {
    id: item.id,
    body: item.body,
    author: item.user.login,
    ...(typeof item.author_association === 'string' && item.author_association.trim() !== ''
      ? { authorAssociation: item.author_association }
      : {}),
    createdAt: item.created_at,
  }
}

/**
 * 解析列表元素。形状不对 = 契约被破坏（PROTOCOL_ERROR），不是「跳过这一条」——
 * 静默跳过会让漏掉的 issue 永远不被发现。
 */
function parseListedIssue(raw: unknown): Result<ListedIssue> {
  if (typeof raw !== 'object' || raw === null) {
    return err(makeError('PROTOCOL_ERROR', 'Issue 列表包含非对象元素'))
  }
  const item = raw as {
    number?: unknown
    title?: unknown
    state?: unknown
    state_reason?: unknown
    labels?: unknown
    pull_request?: unknown
    issue_dependencies_summary?: unknown
    created_at?: unknown
    updated_at?: unknown
    closed_at?: unknown
  }
  if (typeof item.number !== 'number' || typeof item.title !== 'string') {
    return err(makeError('PROTOCOL_ERROR', 'Issue 列表元素缺少 number/title'))
  }
  const openBlockers = parseOpenBlockers(item.issue_dependencies_summary)
  if (!openBlockers.ok) return openBlockers
  const stateReason = parseIssueStateReason(item.state_reason)
  const createdAt =
    typeof item.created_at === 'string' && item.created_at.trim() !== ''
      ? item.created_at
      : undefined
  const updatedAt =
    typeof item.updated_at === 'string' && item.updated_at.trim() !== ''
      ? item.updated_at
      : undefined
  const closedAt =
    item.closed_at === null || (typeof item.closed_at === 'string' && item.closed_at.trim() !== '')
      ? item.closed_at
      : undefined
  return ok({
    number: item.number,
    title: item.title,
    state: item.state === 'closed' ? 'closed' : 'open',
    ...(stateReason === undefined ? {} : { stateReason }),
    isPullRequest: item.pull_request !== undefined,
    labels: labelNames(item.labels),
    openBlockers: openBlockers.value,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(closedAt === undefined ? {} : { closedAt }),
  })
}

function parseIssueLifecycleEvent(raw: unknown): Result<IssueLifecycleEvent> {
  if (typeof raw !== 'object' || raw === null) {
    return err(makeError('PROTOCOL_ERROR', 'Issue 生命周期事件包含非对象元素'))
  }
  const item = raw as {
    id?: unknown
    event?: unknown
    created_at?: unknown
    label?: { name?: unknown } | null
    source?: { url?: unknown } | null
  }
  if (typeof item.event !== 'string' || typeof item.created_at !== 'string') {
    return err(makeError('PROTOCOL_ERROR', 'Issue 生命周期事件缺少 event/created_at'))
  }
  const labelName =
    typeof item.label?.name === 'string' && item.label.name.trim() !== '' ? item.label.name : null
  const sourceUrl =
    typeof item.source?.url === 'string' && item.source.url.trim() !== '' ? item.source.url : null
  return ok({
    ...(typeof item.id === 'number' && Number.isSafeInteger(item.id) ? { id: item.id } : {}),
    event: item.event,
    createdAt: item.created_at,
    ...(labelName === null ? {} : { labelName }),
    ...(sourceUrl === null ? {} : { sourceUrl }),
  })
}

/** 解析 GitHub `issue_dependencies_summary.blocked_by`；字段缺失返回 null，畸形报 PROTOCOL_ERROR */
function parseOpenBlockers(raw: unknown): Result<number | null> {
  if (raw === undefined || raw === null) return ok(null)
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return err(makeError('PROTOCOL_ERROR', 'Issue 依赖摘要字段不是对象'))
  }
  const blockedBy = (raw as { blocked_by?: unknown }).blocked_by
  if (typeof blockedBy !== 'number' || !Number.isSafeInteger(blockedBy) || blockedBy < 0) {
    return err(makeError('PROTOCOL_ERROR', 'Issue 依赖摘要缺少非负整数 blocked_by'))
  }
  return ok(blockedBy)
}

function parseIssueStateReason(raw: unknown): IssueStateReason | undefined {
  if (raw === null) return null
  if (raw === 'completed' || raw === 'not_planned' || raw === 'reopened' || raw === 'duplicate') {
    return raw
  }
  return undefined
}

function labelNames(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const names: string[] = []
  for (const label of raw) {
    if (typeof label === 'object' && label !== null) {
      const name = (label as { name?: unknown }).name
      if (typeof name === 'string') names.push(name)
    }
  }
  return names
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
