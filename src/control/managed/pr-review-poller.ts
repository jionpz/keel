import {
  err,
  errorFrom,
  type KeelError,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { parseRemoteUrl } from '../../fact/github-remote.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { readLivePrObservation } from '../../shared/live-pr-observation.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import { enqueueManagedTicketWriteback, loadKeelPrCommentIds } from '../issue-writeback.js'
import { selectLatestValidReviewComment } from '../review-marker.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import { MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS } from './escalation-policy.js'
import { syncWaitingHumanPrState } from './pr-waiting-human-sync.js'
import {
  checkHighAutonomyRootBudgetInTx,
  evaluateExternalPrReviewProgress,
} from './rework-progress.js'
import { isInternalSupervisoryMenuOptions } from './supervisor-handoff.js'
import { blockPendingActionsInTx } from './ticket-control.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, objectRecord, ticketEvent } from './ticket-store.js'
import { invalidateNodeEvidence, syncManagedWorkflowStatusInTx } from './workflow-store.js'

export const DEFAULT_PR_REVIEW_POLL_BATCH_SIZE = 32
const PR_REVIEW_PROBE_LIMIT = 8

export interface ManagedPrReviewPollOutcome {
  readonly taskId: string
  readonly prNumber: number
  readonly headSha: string
  readonly commentId: number
  readonly reviewer: string
  readonly outcome: 'revising' | 'limit_reached' | 'skipped'
  readonly round: number
}

export type PrReviewFailureScope = 'domain_rate_limit' | 'repo' | 'pr'

export interface ManagedPrReviewPollFailure {
  readonly taskId: string
  readonly repoId: string
  readonly prNumber: number
  readonly headSha: string
  readonly domain: string
  readonly scope: PrReviewFailureScope
  readonly error: KeelError
  readonly retryAt: string | null
  readonly truncated: boolean
  readonly skippedByBackoff: boolean
}

export interface ManagedPrReviewPollRoundReport {
  readonly scannedCandidates: number
  readonly outcomes: readonly ManagedPrReviewPollOutcome[]
  readonly failures: readonly ManagedPrReviewPollFailure[]
  readonly skippedByDomainBackoff: number
}

export interface ManagedPrReviewPollerDeps {
  readonly shouldStop?: () => boolean
  readonly issues: IssueGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly reviewRework: ReviewReworkConfig
  readonly now?: () => string
  readonly batchSize?: number
}

interface ManagedPrReviewCandidate {
  readonly task_id: string
  readonly repo_id: string
  readonly autonomy_preset: string
  readonly remote_url: string
  readonly default_branch: string
  readonly status: string
  readonly attempts: number
  readonly max_attempts: number
  readonly pr_rework_count: number
  readonly package_digest: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_sha: string
  readonly head_branch: string
  readonly external_issue: string | null
  readonly handoff: unknown
  readonly cursor_updated_at: string
}

interface PrReviewPollCursor {
  readonly updatedAt: string
  readonly taskId: string
}

let prReviewPollCursor: PrReviewPollCursor | null = null
let lastServedPrReviewRepoId: string | null = null
const prReviewDomainRateLimits = new Map<string, number>()

/** 测试或进程重启场景下重置 PR review poller 游标与限流退避状态。 */
export function resetPrReviewPollerState(): void {
  prReviewPollCursor = null
  lastServedPrReviewRepoId = null
  prReviewDomainRateLimits.clear()
}

function resolveRateLimitDomain(remoteUrl: string): string {
  const parsed = parseRemoteUrl(remoteUrl)
  if (parsed.ok) return parsed.value.host.toLowerCase()
  return 'local'
}

function isRateLimitError(error: KeelError): boolean {
  if (error.kind !== 'HARNESS_UNAVAILABLE' && error.kind !== 'CONFLICT') return false
  return /HTTP\s*429|限流|rate[- ]?limit|secondary\s+rate|retry[- ]?after/i.test(error.detail)
}

function extractRetryAtIso(detail: string, nowMs: number): string {
  const isoMatch =
    /(?:重试时间\s*|retry_at\s*[=:]\s*|retry[- ]?after\s*[=:]\s*)(\d{4}-\d{2}-\d{2}T[0-9:.+-]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(
      detail,
    )
  if (isoMatch?.[1] !== undefined) {
    const parsedMs = Date.parse(isoMatch[1])
    if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
      return new Date(parsedMs).toISOString()
    }
  }
  const secMatch = /retry[- ]?after\s*[=:]\s*(\d+)/i.exec(detail)
  if (secMatch?.[1] !== undefined) {
    const sec = Number(secMatch[1])
    if (Number.isFinite(sec) && sec > 0) {
      return new Date(nowMs + sec * 1000).toISOString()
    }
  }
  return new Date(nowMs + 60_000).toISOString()
}

function rotateFairRepoProbes(
  heads: readonly ManagedPrReviewCandidate[],
  lastRepoId: string | null,
  limit: number,
): readonly ManagedPrReviewCandidate[] {
  if (heads.length <= 1 || lastRepoId === null) return heads.slice(0, limit)
  const idx = heads.findIndex((h) => h.repo_id === lastRepoId)
  if (idx < 0) return heads.slice(0, limit)
  return [...heads.slice(idx + 1), ...heads.slice(0, idx + 1)].slice(0, limit)
}

async function selectPrReviewCandidates(
  batchSize: number,
): Promise<readonly ManagedPrReviewCandidate[]> {
  return asRole('keel_control', async (c) => {
    const cteSql = `WITH eligible_candidates AS (
        SELECT DISTINCT ON (t.id)
               t.id AS task_id,
               t.repo_id,
               r.autonomy_preset,
               r.remote_url,
               r.default_branch,
               t.status,
               t.attempts,
               t.max_attempts,
               t.pr_rework_count,
               t.package_digest,
               t.handoff,
               t.updated_at,
               to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
               ct.pr_number,
               ct.pr_url,
               ct.head_sha,
               ct.head_branch,
               w.external_issue
        FROM managed_ticket_task t
        JOIN repo r ON r.id = t.repo_id
        JOIN managed_check_target ct ON ct.task_id = t.id
        LEFT JOIN managed_workflow_node n ON n.ticket_task_id = t.id
        LEFT JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
        WHERE t.status IN ('CHECKING', 'PR_READY', 'WAITING_HUMAN')
          AND NOT EXISTS (
            SELECT 1 FROM managed_pr_review_revision rv
            WHERE rv.task_id = t.id AND rv.pr_number = ct.pr_number AND rv.head_sha = ct.head_sha
          )
        ORDER BY t.id, ct.created_at DESC, n.graph_version DESC NULLS LAST
      )`

    const probeHeads = (
      await c.query<ManagedPrReviewCandidate>(
        `${cteSql}
         SELECT DISTINCT ON (repo_id) *
         FROM eligible_candidates
         ORDER BY repo_id ASC, updated_at ASC, task_id ASC`,
      )
    ).rows
    const probes = rotateFairRepoProbes(
      probeHeads,
      lastServedPrReviewRepoId,
      Math.min(PR_REVIEW_PROBE_LIMIT, batchSize),
    )

    const seqLimit = Math.max(0, batchSize - probes.length)
    const activeCursor = prReviewPollCursor
    let seqRows: ManagedPrReviewCandidate[] = []
    if (seqLimit > 0) {
      if (activeCursor !== null) {
        seqRows = (
          await c.query<ManagedPrReviewCandidate>(
            `${cteSql}
             SELECT * FROM eligible_candidates
             WHERE (updated_at > $1::timestamptz OR (updated_at = $1::timestamptz AND task_id > $2::uuid))
             ORDER BY updated_at ASC, task_id ASC
             LIMIT $3`,
            [activeCursor.updatedAt, activeCursor.taskId, seqLimit],
          )
        ).rows
      } else {
        seqRows = (
          await c.query<ManagedPrReviewCandidate>(
            `${cteSql}
             SELECT * FROM eligible_candidates
             ORDER BY updated_at ASC, task_id ASC
             LIMIT $1`,
            [seqLimit],
          )
        ).rows
      }
    }

    let wrapRows: ManagedPrReviewCandidate[] = []
    let wrappedAround = false
    if (activeCursor !== null && seqRows.length < seqLimit) {
      wrappedAround = true
      const remaining = seqLimit - seqRows.length
      if (remaining > 0) {
        wrapRows = (
          await c.query<ManagedPrReviewCandidate>(
            `${cteSql}
             SELECT * FROM eligible_candidates
             WHERE (updated_at < $1::timestamptz OR (updated_at = $1::timestamptz AND task_id <= $2::uuid))
             ORDER BY updated_at ASC, task_id ASC
             LIMIT $3`,
            [activeCursor.updatedAt, activeCursor.taskId, remaining],
          )
        ).rows
      }
    } else if (activeCursor === null && seqRows.length < seqLimit) {
      wrappedAround = true
    }

    if (activeCursor === null) {
      if (seqLimit > 0 && seqRows.length === seqLimit) {
        const tail = seqRows.at(-1)
        prReviewPollCursor =
          tail === undefined ? null : { updatedAt: tail.cursor_updated_at, taskId: tail.task_id }
      } else {
        prReviewPollCursor = null
      }
    } else if (wrappedAround) {
      if (wrapRows.length > 0 && seqRows.length + wrapRows.length >= seqLimit) {
        const tail = wrapRows.at(-1)
        prReviewPollCursor =
          tail === undefined ? null : { updatedAt: tail.cursor_updated_at, taskId: tail.task_id }
      } else {
        prReviewPollCursor = null
      }
    } else if (seqRows.length > 0) {
      const tail = seqRows.at(-1)
      prReviewPollCursor =
        tail === undefined ? null : { updatedAt: tail.cursor_updated_at, taskId: tail.task_id }
    }

    const lastProbe = probes.at(-1)
    if (lastProbe !== undefined) {
      lastServedPrReviewRepoId = lastProbe.repo_id
    }
    const seen = new Set<string>()
    const merged: ManagedPrReviewCandidate[] = []
    for (const row of [...probes, ...seqRows, ...wrapRows]) {
      if (seen.has(row.task_id)) continue
      seen.add(row.task_id)
      merged.push(row)
    }
    return merged
  })
}

async function persistExternalReviewObservation(input: {
  readonly taskId: string
  readonly prNumber: number
  readonly headSha: string
  readonly now: string
  readonly state:
    | {
        readonly status: 'incomplete'
        readonly truncated: boolean
        readonly errorKind: string
        readonly detail: string
        readonly domain: string
        readonly retryAt: string | null
      }
    | {
        readonly status: 'clean'
        readonly verdict: 'pass' | 'none'
        readonly commentId: number | null
        readonly reviewer: string | null
      }
}): Promise<void> {
  await asRole('keel_control', async (c) => {
    const task = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [input.taskId],
      )
    ).rows[0]
    if (task === undefined || !['CHECKING', 'PR_READY', 'WAITING_HUMAN'].includes(task.status)) {
      return
    }
    const latestCt = (
      await c.query<{ head_sha: string }>(
        `SELECT head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    if (latestCt?.head_sha !== input.headSha) return

    const prev = objectRecord(objectRecord(task.handoff)?.external_pr_review)
    if (input.state.status === 'incomplete') {
      const changed =
        prev?.head_sha !== input.headSha ||
        prev?.status !== 'incomplete' ||
        prev?.error_kind !== input.state.errorKind ||
        prev?.truncated !== input.state.truncated ||
        prev?.retry_at !== input.state.retryAt
      if (!changed) return

      const eventChanged =
        prev?.head_sha !== input.headSha ||
        prev?.status !== 'incomplete' ||
        prev?.error_kind !== input.state.errorKind ||
        prev?.truncated !== input.state.truncated
      const nextExt = {
        pr_number: input.prNumber,
        head_sha: input.headSha,
        status: 'incomplete',
        truncated: input.state.truncated,
        error_kind: input.state.errorKind,
        detail: input.state.detail.slice(0, 500),
        domain: input.state.domain,
        retry_at: input.state.retryAt,
        observed_at: input.now,
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('external_pr_review', $2::jsonb)
         WHERE id=$1`,
        [task.id, JSON.stringify(nextExt)],
      )
      if (eventChanged) {
        await ticketEvent(c, task.id, 'ManagedPrReviewObservationDegraded', {
          prNumber: input.prNumber,
          headSha: input.headSha,
          truncated: input.state.truncated,
          errorKind: input.state.errorKind,
          domain: input.state.domain,
          retryAt: input.state.retryAt,
          detail: input.state.detail.slice(0, 300),
        })
      }
      return
    }

    const cleanChanged =
      prev?.head_sha !== input.headSha ||
      prev?.status !== 'clean' ||
      prev?.verdict !== input.state.verdict ||
      prev?.comment_id !== input.state.commentId ||
      prev?.reviewer !== input.state.reviewer ||
      prev?.truncated !== false
    if (!cleanChanged) return

    const nextClean = {
      pr_number: input.prNumber,
      head_sha: input.headSha,
      status: 'clean',
      verdict: input.state.verdict,
      comment_id: input.state.commentId,
      reviewer: input.state.reviewer,
      truncated: false,
      observed_at: input.now,
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('external_pr_review', $2::jsonb)
       WHERE id=$1`,
      [task.id, JSON.stringify(nextClean)],
    )
  })
}

function resolveOwnerAndRepo(
  remoteUrl: string,
  externalIssue: string | null,
): { readonly owner: string; readonly repo: string } | null {
  const parsed = parseRemoteUrl(remoteUrl)
  if (parsed.ok) {
    return { owner: parsed.value.owner, repo: parsed.value.repo }
  }
  if (remoteUrl.startsWith('file://') && externalIssue !== null) {
    const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/.exec(externalIssue)
    if (match !== null) {
      return { owner: match[1] as string, repo: match[2] as string }
    }
  }
  return null
}

/**
 * 兼容旧返回形态的轮询包装器：仅返回本轮推进/限流升级的 PR 结果，单 PR / 单仓 / 限流故障隔离不阻断其他对象。
 */
export async function pollManagedPrReviewReworkOnce(
  deps: ManagedPrReviewPollerDeps,
): Promise<Result<readonly ManagedPrReviewPollOutcome[]>> {
  const detailed = await pollManagedPrReviewReworkDetailedOnce(deps)
  return detailed.ok ? ok(detailed.value.outcomes) : detailed
}

/**
 * 轮询已开 PR 且处于 CHECKING / PR_READY / WAITING_HUMAN 的 managed 任务，
 * 按跨仓公平探测 + 游标有界推进、故障按 PR/仓库/限流域隔离，并把 head_sha 绑定观测结果落入 handoff.external_pr_review。
 */
export async function pollManagedPrReviewReworkDetailedOnce(
  deps: ManagedPrReviewPollerDeps,
): Promise<Result<ManagedPrReviewPollRoundReport>> {
  if (!isReviewReworkEnabled(deps.reviewRework)) {
    return ok({
      scannedCandidates: 0,
      outcomes: [],
      failures: [],
      skippedByDomainBackoff: 0,
    })
  }
  const nowFn = deps.now ?? (() => new Date().toISOString())
  const batchSize =
    deps.batchSize !== undefined && Number.isSafeInteger(deps.batchSize) && deps.batchSize > 0
      ? Math.min(deps.batchSize, 128)
      : DEFAULT_PR_REVIEW_POLL_BATCH_SIZE

  try {
    const candidates = await selectPrReviewCandidates(batchSize)
    const outcomes: ManagedPrReviewPollOutcome[] = []
    const failures: ManagedPrReviewPollFailure[] = []
    const failedReposInRound = new Map<string, KeelError>()
    let skippedByDomainBackoff = 0

    const recordCandidateFailure = async (params: {
      readonly candidate: ManagedPrReviewCandidate
      readonly domain: string
      readonly scope: PrReviewFailureScope
      readonly error: KeelError
      readonly retryAt: string | null
      readonly truncated: boolean
      readonly skippedByBackoff: boolean
      readonly now: string
    }) => {
      failures.push({
        taskId: params.candidate.task_id,
        repoId: params.candidate.repo_id,
        prNumber: params.candidate.pr_number,
        headSha: params.candidate.head_sha,
        domain: params.domain,
        scope: params.scope,
        error: params.error,
        retryAt: params.retryAt,
        truncated: params.truncated,
        skippedByBackoff: params.skippedByBackoff,
      })
      await persistExternalReviewObservation({
        taskId: params.candidate.task_id,
        prNumber: params.candidate.pr_number,
        headSha: params.candidate.head_sha,
        now: params.now,
        state: {
          status: 'incomplete',
          truncated: params.truncated,
          errorKind: params.error.kind,
          detail: params.error.detail,
          domain: params.domain,
          retryAt: params.retryAt,
        },
      })
    }

    for (const candidate of candidates) {
      if (deps.shouldStop?.()) break
      const now = nowFn()
      const nowMs = Date.parse(now) || Date.now()
      const slug = resolveOwnerAndRepo(candidate.remote_url, candidate.external_issue)
      if (slug === null) continue
      const domain = resolveRateLimitDomain(candidate.remote_url)

      const domainRetryUntil = prReviewDomainRateLimits.get(domain)
      if (domainRetryUntil !== undefined && domainRetryUntil > nowMs) {
        const retryAt = new Date(domainRetryUntil).toISOString()
        skippedByDomainBackoff += 1
        await recordCandidateFailure({
          candidate,
          domain,
          scope: 'domain_rate_limit',
          error: makeError(
            'HARNESS_UNAVAILABLE',
            `PR 评审域名 ${domain} 限流退避中，重试时间 ${retryAt}`,
          ),
          retryAt,
          truncated: false,
          skippedByBackoff: true,
          now,
        })
        continue
      }

      const repoErr = failedReposInRound.get(candidate.repo_id)
      if (repoErr !== undefined) {
        await recordCandidateFailure({
          candidate,
          domain,
          scope: 'repo',
          error: repoErr,
          retryAt: null,
          truncated: false,
          skippedByBackoff: true,
          now,
        })
        continue
      }

      if (deps.pullRequestStates?.getPullRequest !== undefined) {
        let prState: Awaited<ReturnType<NonNullable<PullRequestStateGateway['getPullRequest']>>>
        try {
          prState = await deps.pullRequestStates.getPullRequest({
            repoId: candidate.repo_id,
            remoteUrl: candidate.remote_url,
            number: candidate.pr_number,
          })
        } catch (error) {
          prState = err(errorFrom(error, 'HARNESS_UNAVAILABLE', '查询 PR 状态异常'))
        }
        if (!prState.ok) {
          if (isRateLimitError(prState.error)) {
            const retryAt = extractRetryAtIso(prState.error.detail, nowMs)
            prReviewDomainRateLimits.set(domain, Date.parse(retryAt) || nowMs + 60_000)
            await recordCandidateFailure({
              candidate,
              domain,
              scope: 'domain_rate_limit',
              error: prState.error,
              retryAt,
              truncated: false,
              skippedByBackoff: false,
              now,
            })
          } else {
            await recordCandidateFailure({
              candidate,
              domain,
              scope: prState.error.kind === 'AUTH_FAILED' ? 'repo' : 'pr',
              error: prState.error,
              retryAt: null,
              truncated: false,
              skippedByBackoff: false,
              now,
            })
            if (prState.error.kind === 'AUTH_FAILED') {
              failedReposInRound.set(candidate.repo_id, prState.error)
            }
          }
          continue
        }
        if (
          prState.value.state !== 'open' ||
          (prState.value.headSha !== null && prState.value.headSha !== candidate.head_sha)
        ) {
          if (
            candidate.status === 'WAITING_HUMAN' &&
            (prState.value.merged ||
              (prState.value.state === 'open' &&
                prState.value.headSha !== null &&
                prState.value.headSha !== candidate.head_sha))
          ) {
            try {
              const synced = await syncWaitingHumanPrState({
                taskId: candidate.task_id,
                pullRequestStates: deps.pullRequestStates,
                ...(deps.requiredChecks === undefined
                  ? {}
                  : { requiredChecks: deps.requiredChecks }),
                preObservedPr: prState.value,
                now,
              })
              if (!synced.ok && isRateLimitError(synced.error)) {
                const retryAt = extractRetryAtIso(synced.error.detail, nowMs)
                prReviewDomainRateLimits.set(domain, Date.parse(retryAt) || nowMs + 60_000)
                await recordCandidateFailure({
                  candidate,
                  domain,
                  scope: 'domain_rate_limit',
                  error: synced.error,
                  retryAt,
                  truncated: false,
                  skippedByBackoff: false,
                  now,
                })
              }
            } catch {
              // 等待人工 PR 状态同步为尽力而为，不阻断本轮其他候选 PR 轮询
            }
          }
          continue
        }
        if (
          candidate.status === 'WAITING_HUMAN' &&
          deps.requiredChecks !== undefined &&
          prState.value.state === 'open' &&
          prState.value.headSha === candidate.head_sha
        ) {
          const prevObs = readLivePrObservation(candidate.handoff)
          const prevObservedMs = prevObs === null ? Number.NaN : Date.parse(prevObs.observed_at)
          const obsFresh =
            Number.isFinite(prevObservedMs) &&
            nowMs - prevObservedMs < MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS
          if (!obsFresh) {
            try {
              const synced = await syncWaitingHumanPrState({
                taskId: candidate.task_id,
                pullRequestStates: deps.pullRequestStates,
                requiredChecks: deps.requiredChecks,
                preObservedPr: prState.value,
                now,
              })
              if (!synced.ok && isRateLimitError(synced.error)) {
                const retryAt = extractRetryAtIso(synced.error.detail, nowMs)
                prReviewDomainRateLimits.set(domain, Date.parse(retryAt) || nowMs + 60_000)
                await recordCandidateFailure({
                  candidate,
                  domain,
                  scope: 'domain_rate_limit',
                  error: synced.error,
                  retryAt,
                  truncated: false,
                  skippedByBackoff: false,
                  now,
                })
                continue
              }
              if (synced.ok && synced.value.kind === 'settled_same_head_checks_ready') {
                continue
              }
            } catch {
              // 等待人工同提交检查同步为尽力而为，不阻断评审评论轮询
            }
          }
        }
      }

      let listed: Awaited<ReturnType<IssueGateway['listIssueComments']>>
      try {
        listed = await deps.issues.listIssueComments(candidate.remote_url, candidate.pr_number)
      } catch (error) {
        listed = err(errorFrom(error, 'HARNESS_UNAVAILABLE', '读取 PR 评论异常'))
      }
      if (!listed.ok) {
        if (isRateLimitError(listed.error)) {
          const retryAt = extractRetryAtIso(listed.error.detail, nowMs)
          prReviewDomainRateLimits.set(domain, Date.parse(retryAt) || nowMs + 60_000)
          await recordCandidateFailure({
            candidate,
            domain,
            scope: 'domain_rate_limit',
            error: listed.error,
            retryAt,
            truncated: false,
            skippedByBackoff: false,
            now,
          })
        } else if (listed.error.kind === 'AUTH_FAILED' || listed.error.kind === 'NOT_FOUND') {
          failedReposInRound.set(candidate.repo_id, listed.error)
          await recordCandidateFailure({
            candidate,
            domain,
            scope: 'repo',
            error: listed.error,
            retryAt: null,
            truncated: false,
            skippedByBackoff: false,
            now,
          })
        } else {
          await recordCandidateFailure({
            candidate,
            domain,
            scope: 'pr',
            error: listed.error,
            retryAt: null,
            truncated: false,
            skippedByBackoff: false,
            now,
          })
        }
        continue
      }

      if (listed.value.truncated) {
        await recordCandidateFailure({
          candidate,
          domain,
          scope: 'pr',
          error: makeError('CONFLICT', 'PR 评论分页截断，无法安全识别 managed PR 外部审核结论'),
          retryAt: null,
          truncated: true,
          skippedByBackoff: false,
          now,
        })
        continue
      }

      // 成功读取该域名未受限：清除旧域名退避缓存
      if (domainRetryUntil !== undefined && domainRetryUntil <= nowMs) {
        prReviewDomainRateLimits.delete(domain)
      }

      const keelCommentIds = await loadKeelPrCommentIds(candidate.repo_id, candidate.pr_number)
      const selected = selectLatestValidReviewComment({
        comments: listed.value.comments,
        headSha: candidate.head_sha,
        owner: slug.owner,
        repo: slug.repo,
        prNumber: candidate.pr_number,
        keelCommentIds,
        config: deps.reviewRework,
      })
      if (selected === null || selected.verdict === 'pass') {
        const prevExt = objectRecord(objectRecord(candidate.handoff)?.external_pr_review)
        const nextCommentId = selected?.commentId ?? null
        const nextVerdict = selected === null ? 'none' : 'pass'
        const nextReviewer = selected?.author ?? null
        if (
          prevExt?.head_sha !== candidate.head_sha ||
          prevExt?.status !== 'clean' ||
          prevExt?.verdict !== nextVerdict ||
          prevExt?.comment_id !== nextCommentId ||
          prevExt?.reviewer !== nextReviewer ||
          prevExt?.truncated !== false
        ) {
          await persistExternalReviewObservation({
            taskId: candidate.task_id,
            prNumber: candidate.pr_number,
            headSha: candidate.head_sha,
            now,
            state: {
              status: 'clean',
              verdict: nextVerdict,
              commentId: nextCommentId,
              reviewer: nextReviewer,
            },
          })
        }
        continue
      }

      const applied = await asRole(
        'keel_control',
        async (c): Promise<ManagedPrReviewPollOutcome> => {
          const boundary = await blockPendingActionsInTx(
            c,
            candidate.task_id,
            `收到受信审核方 ${selected.author} review:v1 verdict=changes`,
            now,
          )
          const task = (
            await c.query<ManagedTicketTask & { readonly pr_rework_count: number }>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
              [candidate.task_id],
            )
          ).rows[0]
          if (
            task === undefined ||
            !['CHECKING', 'PR_READY', 'WAITING_HUMAN'].includes(task.status)
          ) {
            return {
              taskId: candidate.task_id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: candidate.pr_rework_count,
            }
          }
          const latestCt = (
            await c.query<{ head_sha: string; diff_digest: string | null }>(
              `SELECT head_sha, diff_digest FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          if (latestCt?.head_sha !== selected.sha) {
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: Number(task.pr_rework_count ?? 0),
            }
          }
          const dup = await c.query(
            `SELECT 1 FROM managed_pr_review_revision
           WHERE (repo_id=$1 AND pr_number=$2 AND comment_id=$3)
              OR (task_id=$4 AND pr_number=$2 AND head_sha=$5)
           LIMIT 1`,
            [task.repo_id, candidate.pr_number, selected.commentId, task.id, selected.sha],
          )
          if (dup.rowCount !== 0) {
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: Number(task.pr_rework_count ?? 0),
            }
          }

          const currentRound = Number(task.pr_rework_count ?? 0)
          const highAutonomyUnlimited =
            resolveAutonomyRuntimeCapabilities(candidate.autonomy_preset)
              .autoReworkAndRootRecovery && deps.reviewRework.explicitMaxRounds !== true
          let budgetVerdict: Awaited<ReturnType<typeof checkHighAutonomyRootBudgetInTx>> = {
            allowed: true,
          }
          let progressVerdict: ReturnType<typeof evaluateExternalPrReviewProgress> | null = null
          if (highAutonomyUnlimited) {
            budgetVerdict = await checkHighAutonomyRootBudgetInTx(c, {
              taskId: task.id,
              repoId: task.repo_id,
              now,
              requireActiveDelegation: true,
            })
            if (budgetVerdict.allowed) {
              const priorRows = (
                await c.query<{ sanitized_body: string; diff_digest: string | null }>(
                  `SELECT rv.sanitized_body,
                          COALESCE(
                            (SELECT ct2.diff_digest FROM managed_check_target ct2
                             WHERE ct2.task_id=rv.task_id AND ct2.pr_number=rv.pr_number AND ct2.head_sha=rv.head_sha
                             ORDER BY ct2.created_at DESC LIMIT 1),
                            (SELECT ai.diff_digest FROM managed_action_intent ai
                             WHERE ai.task_id=rv.task_id AND ai.action='push_and_pr' AND ai.head_sha=rv.head_sha
                             ORDER BY ai.created_at DESC LIMIT 1)
                          ) AS diff_digest
                   FROM managed_pr_review_revision rv
                   WHERE rv.task_id=$1 AND rv.pr_number=$2
                   ORDER BY rv.revision_round ASC, rv.created_at ASC`,
                  [task.id, candidate.pr_number],
                )
              ).rows
              const priorReviewedDiffDigests = new Set(
                priorRows
                  .map((r) => r.diff_digest)
                  .filter((d): d is string => typeof d === 'string' && d.length > 0),
              )
              progressVerdict = evaluateExternalPrReviewProgress({
                priorRevisions: priorRows.map((r) => ({ sanitizedBody: r.sanitized_body })),
                priorReviewedDiffDigests,
                currentDiffDigest: latestCt.diff_digest,
                sanitizedBody: selected.sanitizedBody,
              })
            }
          }
          const canRework = highAutonomyUnlimited
            ? budgetVerdict.allowed && (progressVerdict?.progressed ?? false)
            : currentRound < deps.reviewRework.maxRounds && task.attempts < task.max_attempts
          const effectiveLimit = highAutonomyUnlimited
            ? Math.max(deps.reviewRework.maxRounds, currentRound + 1)
            : deps.reviewRework.maxRounds
          const workflowNode = (
            await c.query<{ id: string; workflow_id: string; status: string }>(
              `SELECT id, workflow_id, status
             FROM managed_workflow_node
             WHERE ticket_task_id=$1
             ORDER BY graph_version DESC
             LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          const nextGeneration = Number(task.control_generation) + 1

          if (canRework) {
            const nextRound = currentRound + 1
            await c.query(
              `INSERT INTO managed_pr_review_revision
             (task_id, repo_id, pr_number, comment_id, head_sha, reviewer, sanitized_body, revision_round, outcome, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'revising',$9::timestamptz,$9::timestamptz)`,
              [
                task.id,
                task.repo_id,
                candidate.pr_number,
                selected.commentId,
                selected.sha,
                selected.author,
                selected.sanitizedBody,
                nextRound,
                now,
              ],
            )
            await c.query(
              `UPDATE managed_check_target
             SET status='FAILED', last_error='SUPERSEDED_BY_PR_REWORK', updated_at=$2
             WHERE task_id=$1 AND status IN ('PENDING','CHECKING')`,
              [task.id, now],
            )
            await c.query(
              `UPDATE managed_decision_request
             SET status='CANCELLED', updated_at=$2
             WHERE managed_ticket_task_id=$1
               AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
              [task.id, now],
            )
            if (workflowNode !== undefined) {
              await invalidateNodeEvidence(
                c,
                workflowNode.workflow_id,
                workflowNode.id,
                'external review:v1 changes requested',
                ['verify', 'review', 'land'],
              )
              await c.query(
                `UPDATE managed_workflow_node
               SET status='READY', last_error=NULL, updated_at=$2
               WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
                [workflowNode.id, now],
              )
              await syncManagedWorkflowStatusInTx(c, workflowNode.workflow_id, 'READY', undefined, {
                expectedFromStatuses: [
                  'READY',
                  'RUNNING',
                  'WAITING_HUMAN',
                  'WAITING_GATEWAY',
                  'PAUSED',
                ],
                allowSameNonTerminal: true,
                lastError: null,
                clearLease: true,
                updatedAt: now,
              })
            }
            assertManagedTicketStatusTransition(task.status, 'READY')
            const prReworkHandoff = {
              pr_number: candidate.pr_number,
              pr_url: candidate.pr_url,
              head_sha: selected.sha,
              round: nextRound,
              limit: effectiveLimit,
              source: 'review_v1',
              comment_id: selected.commentId,
              reviewer: selected.author,
              feedback: selected.sanitizedBody,
              requested_at: now,
            }
            const externalReviewPatch = {
              pr_number: candidate.pr_number,
              head_sha: selected.sha,
              status: 'changes_requested',
              verdict: 'changes',
              comment_id: selected.commentId,
              reviewer: selected.author,
              truncated: false,
              observed_at: now,
            }
            await c.query(
              `UPDATE managed_ticket_task
             SET status='READY',
                 current_stage='execute',
                 control_generation=$2,
                 pr_rework_count=$3,
                 max_attempts=CASE WHEN $6::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
                 pending_decision_id=NULL,
                 pending_decision_revision=NULL,
                 lease_token=NULL,
                 lease_until=NULL,
                 last_error=NULL,
                 handoff=(COALESCE(handoff,'{}'::jsonb) - 'pr_decision_approval') || $4::jsonb,
                 updated_at=$5
             WHERE id=$1`,
              [
                task.id,
                nextGeneration,
                nextRound,
                JSON.stringify(
                  buildReworkHandoffPatch(
                    {
                      kind: 'pr_review',
                      base_sha: task.baseline_commit,
                      head_sha: selected.sha,
                      round: nextRound,
                      limit: effectiveLimit,
                      feedback_facts: prReworkHandoff,
                      requested_at: now,
                    },
                    { pr_rework: prReworkHandoff, external_pr_review: externalReviewPatch },
                  ),
                ),
                now,
                highAutonomyUnlimited,
              ],
            )
            await ticketEvent(c, task.id, 'ManagedPrReworkRequested', {
              ...prReworkHandoff,
              controlGeneration: nextGeneration,
              ...boundary,
            })
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'revising',
              round: nextRound,
            }
          }

          // 达到上限、无实质进展或预算耗尽：登记 limit_reached 并确保停留在 WAITING_HUMAN 等待人工决定
          const limitMessage = !budgetVerdict.allowed
            ? budgetVerdict.detail
            : highAutonomyUnlimited && progressVerdict?.progressed === false
              ? `PR_REWORK_LIMIT: 外部 review:v1 verdict=changes 无实质新进展（${progressVerdict.reason}，当前第 ${currentRound} 轮）`
              : currentRound >= deps.reviewRework.maxRounds
                ? `PR_REWORK_LIMIT: 已达外部 review:v1 自动返工上限（${currentRound}/${deps.reviewRework.maxRounds}）`
                : `ATTEMPT_LIMIT: ticket 尝试预算不足（${task.attempts}/${task.max_attempts}），无法继续外部 review:v1 返工`
          await c.query(
            `INSERT INTO managed_pr_review_revision
           (task_id, repo_id, pr_number, comment_id, head_sha, reviewer, sanitized_body, revision_round, outcome, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'limit_reached',$9::timestamptz,$9::timestamptz)`,
            [
              task.id,
              task.repo_id,
              candidate.pr_number,
              selected.commentId,
              selected.sha,
              selected.author,
              selected.sanitizedBody,
              currentRound,
              now,
            ],
          )

          if (task.pending_decision_id === null) {
            const decisionKey = `merge-review-limit.${sha256CanonicalJson({
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
            })}`
            const opened = await openDecisionRequestForTicket(
              {
                task_id: task.id,
                repo_id: task.repo_id,
                stage: 'land',
                attempt: task.attempts,
                decision_key: decisionKey,
                kind: 'recovery',
                question: `PR #${candidate.pr_number}（${selected.sha.slice(0, 8)}）收到受信审核方 ${selected.author} 的 review:v1 verdict=changes，但${limitMessage}。请人工决定是否放行、返工或否决取消。`,
                options: [
                  '批准合并当前 PR（走受控 merge_pr）',
                  '带修改意见退回 execute 返工',
                  '否决并关闭 PR / 取消任务',
                ],
                action_category: 'merge_pr.review_rework_limit',
                impact: {
                  environment: 'production',
                  reversibility: 'partially_reversible',
                  affected_resources: [
                    candidate.remote_url,
                    `branch:${candidate.head_branch}`,
                    `base:${candidate.default_branch}`,
                  ],
                },
                workflow_digest: task.package_digest,
                initial_status: 'WAITING_HUMAN',
                writeback_governance: {
                  tier: 'pr_review_limit',
                  prNumber: candidate.pr_number,
                  prUrl: candidate.pr_url,
                  headSha: selected.sha,
                  reasons: [limitMessage],
                },
              },
              now,
              c,
            )
            if (!opened.ok) throw opened.error
            assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await c.query(
              `UPDATE managed_ticket_task
             SET status='WAITING_HUMAN',
                 control_generation=$2,
                 pending_decision_id=$3,
                 pending_decision_revision=$4,
                 last_error=$5,
                 lease_token=NULL,
                 lease_until=NULL,
                 handoff=COALESCE(handoff,'{}'::jsonb) || $6::jsonb,
                 updated_at=$7
             WHERE id=$1`,
              [
                task.id,
                nextGeneration,
                opened.value.id,
                opened.value.revision,
                limitMessage,
                JSON.stringify({
                  pr_review_limit_downgrade: {
                    pr_number: candidate.pr_number,
                    pr_url: candidate.pr_url,
                    head_sha: selected.sha,
                    reviewer: selected.author,
                    comment_id: selected.commentId,
                    decision_request_id: opened.value.id,
                    reason: limitMessage,
                  },
                  external_pr_review: {
                    pr_number: candidate.pr_number,
                    head_sha: selected.sha,
                    status: 'changes_requested',
                    verdict: 'changes',
                    comment_id: selected.commentId,
                    reviewer: selected.author,
                    truncated: false,
                    observed_at: now,
                  },
                }),
                now,
              ],
            )
            if (workflowNode !== undefined) {
              await c.query(
                `UPDATE managed_workflow_node
               SET status='WAITING_HUMAN', last_error=$2, updated_at=$3
               WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
                [workflowNode.id, limitMessage, now],
              )
            }
          } else {
            assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await c.query(
              `UPDATE managed_ticket_task
             SET status='WAITING_HUMAN',
                 last_error=$2,
                 handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('external_pr_review', $4::jsonb),
                 updated_at=$3
             WHERE id=$1`,
              [
                task.id,
                limitMessage,
                now,
                JSON.stringify({
                  pr_number: candidate.pr_number,
                  head_sha: selected.sha,
                  status: 'changes_requested',
                  verdict: 'changes',
                  comment_id: selected.commentId,
                  reviewer: selected.author,
                  truncated: false,
                  observed_at: now,
                }),
              ],
            )
            const pendingReq =
              task.pending_decision_id !== null
                ? (
                    await c.query<{ options: ReadonlyArray<{ readonly text?: string }> }>(
                      `SELECT options FROM managed_decision_request
                       WHERE id=$1 AND revision=$2`,
                      [task.pending_decision_id, task.pending_decision_revision ?? 1],
                    )
                  ).rows[0]
                : undefined
            const writebackOptions =
              pendingReq !== undefined &&
              Array.isArray(pendingReq.options) &&
              !isInternalSupervisoryMenuOptions(pendingReq.options)
                ? pendingReq.options
                    .map((opt) => opt.text)
                    .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
                : []
            await enqueueManagedTicketWriteback(c, {
              ticketTaskId: task.id,
              event: 'waiting_human',
              now,
              requestId: `${task.pending_decision_id}:pr-rework-limit-${currentRound}`,
              revision: task.pending_decision_revision ?? 1,
              question: `PR #${candidate.pr_number}（${selected.sha.slice(0, 8)}）再次收到 ${selected.author} 的 review:v1 verdict=changes，${limitMessage}。`,
              options:
                writebackOptions.length > 0
                  ? writebackOptions
                  : [
                      '批准合并当前 PR（走受控 merge_pr）',
                      '继续返工修复（带最新评审意见回 execute）',
                      '否决并关闭 PR / 取消任务',
                    ],
              rationale: limitMessage,
            })
          }
          await ticketEvent(c, task.id, 'ManagedPrReviewReworkLimitReached', {
            prNumber: candidate.pr_number,
            headSha: selected.sha,
            commentId: selected.commentId,
            reviewer: selected.author,
            round: currentRound,
            limit: effectiveLimit,
            reason: limitMessage,
          })
          return {
            taskId: task.id,
            prNumber: candidate.pr_number,
            headSha: selected.sha,
            commentId: selected.commentId,
            reviewer: selected.author,
            outcome: 'limit_reached',
            round: currentRound,
          }
        },
      )

      if (applied.outcome !== 'skipped') {
        outcomes.push(applied)
      }
    }
    return ok({
      scannedCandidates: candidates.length,
      outcomes,
      failures,
      skippedByDomainBackoff,
    })
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '轮询 managed PR review:v1 返工失败'))
  }
}
