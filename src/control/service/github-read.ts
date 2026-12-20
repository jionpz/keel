import { errorFrom } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { GitHubHostQuotaSnapshot } from '../../fact/github-provider.js'
import {
  createStopToken,
  interruptibleSleep,
  observeIssueIntake,
  type PollerDeps,
  type PollerHostCredentials,
} from '../../ingress/poller.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import { type ManagedCheckGatewayDeps, runCheckGatewayOnce } from '../managed/check-gateway.js'
import { pollManagedPrReviewReworkDetailedOnce } from '../managed/pr-review-poller.js'
import { syncManagedSpecSupplements } from '../managed/spec-supplement-sync.js'
import type { ServiceComponent, ServiceComponentContext, ServiceTickResult } from './runtime.js'

export interface GitHubReadOptions {
  readonly checks: ManagedCheckGatewayDeps
  readonly issues: IssueGateway
  readonly pullRequestStates: PullRequestStateGateway
  readonly reviewRework?: ReviewReworkConfig
  readonly checkIntervalMs: number
  readonly issueScanIntervalMs: number
  /** 可选只读主机配额快照（脱敏，不含凭据），用于健康心跳暴露回执对账预留配额状态。 */
  readonly hostQuotaSnapshot?: () => readonly GitHubHostQuotaSnapshot[]
  readonly intake?: {
    readonly deps: PollerDeps
    readonly intervalMs: number
    readonly concurrency: number
    readonly refreshCredential: PollerHostCredentials['refresh']
  }
}

interface ReadLane {
  readonly name: 'checks' | 'pr_review' | 'spec_supplements'
  readonly intervalMs: number
  readonly read: (context: ServiceComponentContext) => Promise<ServiceTickResult>
}

/** 观测任务各自到期、各自退避；评论或 Issue 变化不占 CI 观察通道。 */
function createActiveWorkObserver(options: GitHubReadOptions): ServiceComponent {
  const review = options.reviewRework
  const lanes: ReadLane[] = [
    {
      name: 'checks',
      intervalMs: options.checkIntervalMs,
      async read() {
        const result = await runCheckGatewayOnce(options.checks)
        if (!result.ok)
          return { worked: false, reasonCode: result.error.kind, detail: result.error.detail }
        const observed = result.value
        return observed === null
          ? { worked: false }
          : {
              worked: true,
              checkpoint: {
                target_id: observed.targetId,
                task_id: observed.taskId,
                status: observed.status,
              },
            }
      },
    },
    {
      name: 'spec_supplements',
      intervalMs: options.issueScanIntervalMs,
      async read(context) {
        const progress = await syncManagedSpecSupplements(options.issues, context.now(), {
          shouldStop: () => context.stop.requested,
          respectSchedule: true,
          baseIntervalMs: options.issueScanIntervalMs,
          batchSize: 128,
          ...(review?.explicitMaxRounds === true ? { maxPrReworkRounds: review.maxRounds } : {}),
        })
        const applied = progress.applied.filter((item) => item.outcome === 'applied').length
        const firstFailure = progress.failures?.[0]
        const incompleteCount = (progress.failures ?? []).filter(
          (item) => item.status === 'incomplete' || item.truncated === true,
        ).length
        const allFailedOrRateLimited =
          progress.hostRateLimited === true ||
          (progress.failures !== undefined &&
            progress.failures.length > 0 &&
            progress.checkedWorkflows > 0 &&
            progress.failures.length >= progress.checkedWorkflows)
        return {
          worked: applied > 0 || (progress.hasMoreDue === true && !allFailedOrRateLimited),
          ...(firstFailure === undefined
            ? {}
            : { reasonCode: firstFailure.error.kind, detail: firstFailure.error.detail }),
          checkpoint: {
            spec_supplements_checked: progress.checkedWorkflows ?? 0,
            spec_supplements_applied: applied,
            ...(progress.hasMoreDue === true ? { spec_supplements_has_more_due: true } : {}),
            ...(progress.hostRateLimited === true
              ? { spec_supplements_host_rate_limited: true }
              : {}),
            ...(progress.skippedUnchangedComments === undefined
              ? {}
              : { spec_supplements_skipped_unchanged: progress.skippedUnchangedComments }),
            ...(progress.skippedByDomainBackoff === undefined ||
            progress.skippedByDomainBackoff === 0
              ? {}
              : { spec_supplements_domain_backoff: progress.skippedByDomainBackoff }),
            ...(progress.oldestUnverifiedAt === undefined
              ? {}
              : { spec_supplements_oldest_unverified_at: progress.oldestUnverifiedAt }),
            ...(progress.applyLatencyP99Ms === undefined || progress.applyLatencyP99Ms === null
              ? {}
              : { spec_supplements_apply_latency_p99_ms: progress.applyLatencyP99Ms }),
            ...(progress.failures === undefined
              ? {}
              : {
                  spec_supplements_failed_count: progress.failures.length,
                  ...(incompleteCount === 0
                    ? {}
                    : { spec_supplements_incomplete_count: incompleteCount }),
                }),
          },
        }
      },
    },
  ]
  if (review !== undefined && isReviewReworkEnabled(review)) {
    lanes.push({
      name: 'pr_review',
      intervalMs: options.checkIntervalMs,
      async read(context) {
        const result = await pollManagedPrReviewReworkDetailedOnce({
          issues: options.issues,
          pullRequestStates: options.pullRequestStates,
          requiredChecks: options.checks.checks,
          reviewRework: review,
          shouldStop: () => context.stop.requested,
          now: context.now,
        })
        if (!result.ok)
          return { worked: false, reasonCode: result.error.kind, detail: result.error.detail }
        const { failures, outcomes } = result.value
        const first = failures[0]
        const retry = failures.find((failure) => failure.retryAt !== null)?.retryAt
        return {
          worked: outcomes.length > 0,
          ...(first === undefined
            ? {}
            : { reasonCode: first.error.kind, detail: first.error.detail }),
          checkpoint: {
            pr_review_reworks: outcomes.length,
            pr_review_failed_count: failures.length,
            pr_review_failed_repos: Array.from(new Set(failures.map((failure) => failure.repoId))),
            ...(retry === undefined ? {} : { pr_review_retry_at: retry }),
          },
        }
      },
    })
  }
  return {
    name: 'checks',
    intervalMs: options.checkIntervalMs,
    async run(context) {
      const results = new Map<ReadLane['name'], ServiceTickResult>()
      let reports = Promise.resolve()
      const publish = (name: ReadLane['name'], outcome: ServiceTickResult): Promise<void> => {
        results.set(name, outcome)
        const failures = [...results].filter(([, result]) => result.reasonCode)
        const quotaHosts = options.hostQuotaSnapshot?.() ?? []
        const checkpoint = {
          phase: 'github_read',
          read_phase: name,
          ...Object.assign({}, ...[...results.values()].map((result) => result.checkpoint ?? {})),
          ...(quotaHosts.length === 0
            ? {}
            : {
                github_quota_hosts: quotaHosts.map((q) => ({
                  host: q.host,
                  remaining: q.remaining,
                  limit: q.limit,
                  reserved: q.reservedForReconciliation,
                  issue_reads_deferred: q.issueReadsDeferred,
                  reset_at: q.resetAt,
                })),
              }),
          failed_phases: failures.map(([phase]) => phase),
        }
        // 旧观测键区分 CI 和接单：仅 CI 本身采到的结果能作为 checks 消费证据。
        const checked = name === 'checks'
        const worked = checked && outcome.worked
        const status = failures.length === 0 ? 'RUNNING' : 'DEGRADED'
        const reasonCode = outcome.reasonCode ?? failures[0]?.[1].reasonCode ?? null
        const detail =
          failures.length === 0
            ? null
            : failures
                .map(([phase, result]) => phase + ': ' + (result.detail ?? result.reasonCode))
                .join('; ')
        reports = reports
          .catch(() => undefined)
          .then(
            () =>
              context.reportHealth?.({
                status,
                reasonCode,
                detail,
                checkpoint,
                worked,
                scanCompleted: checked && !outcome.reasonCode,
                consumeCompleted: checked && worked,
              }) ?? context.heartbeat(checkpoint),
          )
        return reports
      }

      await Promise.all(
        lanes.map(async (lane) => {
          let consecutiveFailures = 0
          while (!context.stop.requested) {
            let outcome: ServiceTickResult
            try {
              outcome = await lane.read(context)
            } catch (error) {
              const failure = errorFrom(error, 'CONFLICT', 'GitHub 观察失败')
              outcome = { worked: false, reasonCode: failure.kind, detail: failure.detail }
            }
            await publish(lane.name, outcome)
            if (context.stop.requested) break
            const laneSevereFailure =
              outcome.reasonCode !== undefined &&
              (lane.name !== 'spec_supplements' ||
                outcome.checkpoint?.spec_supplements_host_rate_limited === true ||
                (typeof outcome.checkpoint?.spec_supplements_checked === 'number' &&
                  outcome.checkpoint.spec_supplements_checked > 0 &&
                  outcome.checkpoint.spec_supplements_failed_count ===
                    outcome.checkpoint.spec_supplements_checked))
            consecutiveFailures = laneSevereFailure ? consecutiveFailures + 1 : 0
            if (lane.name === 'checks' && outcome.worked && !outcome.reasonCode) continue
            if (
              lane.name === 'spec_supplements' &&
              outcome.checkpoint?.spec_supplements_has_more_due === true &&
              !laneSevereFailure
            ) {
              await interruptibleSleep(Math.min(1_000, lane.intervalMs), context.stop)
              continue
            }
            const delay = lane.intervalMs * 2 ** Math.min(3, Math.max(0, consecutiveFailures - 1))
            await interruptibleSleep(delay, context.stop)
          }
        }),
      )
    },
  }
}

/** 一个 GitHub 读边界；健康台账仍分别度量有没有接单扫描、有没有核对 CI。 */
export function createGitHubReadComponents(
  options: GitHubReadOptions,
): readonly ServiceComponent[] {
  const reads: ServiceComponent[] = [createActiveWorkObserver(options)]
  const intake = options.intake
  if (intake !== undefined) {
    reads.push({
      name: 'ingress',
      intervalMs: intake.intervalMs,
      async run(context) {
        const stop = createStopToken()
        if (context.stop.requested) return
        const unsubscribe = context.stop.subscribe(() => stop.request())
        try {
          await observeIssueIntake(intake.deps, {
            intervalMs: intake.intervalMs,
            concurrency: intake.concurrency,
            stop,
            hostCredentials: {
              refresh: intake.refreshCredential,
              report: async (missingHosts, deniedRepoIds, listFailures) => {
                const auth = missingHosts.length > 0 || deniedRepoIds.length > 0
                const reasonCode = auth ? 'AUTH_FAILED' : listFailures[0]?.kind
                await context.reportHealth?.({
                  ...(reasonCode === undefined
                    ? { status: 'RUNNING', scanCompleted: true, consumeCompleted: false }
                    : {
                        status: 'DEGRADED',
                        scanCompleted: false,
                        consumeCompleted: false,
                        reasonCode,
                        detail: [
                          ...(missingHosts.length
                            ? ['GitHub 凭据不可用：' + missingHosts.join(', ')]
                            : []),
                          ...(deniedRepoIds.length
                            ? ['GitHub 拒绝访问 ' + deniedRepoIds.length + ' 个仓库']
                            : []),
                          ...(listFailures.length
                            ? ['无法读取 ' + listFailures.length + ' 个仓库的 Issue 列表']
                            : []),
                        ].join('；'),
                      }),
                  checkpoint: {
                    missing_hosts: missingHosts,
                    denied_repo_ids: deniedRepoIds,
                    unavailable_repo_ids: listFailures.map((failure) => failure.repoId),
                  },
                })
              },
            },
          })
        } finally {
          unsubscribe()
        }
      },
    })
  }
  return reads
}
