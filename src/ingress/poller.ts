/**
 * 常驻 poller 的轮询核心（纯 managed 引擎）。
 *
 * 边界：本模块只做「扫描 + 调度」，是接入层，不参与状态机决策。
 *   - 仅支持 `managed` 仓库：预检通过后经 `deps.managed` 判重并由 `runIssue` 创建 managed workflow；
 *   - 全部依赖可注入，可脱离数据库与 GitHub 单测。
 */

import type { KeelError, Result } from '../contracts/errors.js'
import {
  collectConfiguredGitHubSecrets,
  gitAuthSecrets,
  readTokenFromEnv,
  redactSecrets,
} from '../fact/github-auth.js'
import { type IssueList, issueUrlFor, type ListedIssue } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { redactSecretsInText } from '../shared/redact.js'
import {
  parseIssueNumber,
  type ReconcileDeps,
  type ReconcileStats,
  reconcileClosedIssues,
} from './reconcile.js'

export const DEFAULT_INTERVAL_MS = 60_000
export const DEFAULT_DRIVE_CONCURRENCY = 3
const LIST_WINDOW_MAX_PAGES = 10
const MAX_TRUNCATION_CONTINUATION_WINDOWS = 10

/** 扫描所需的仓库元数据；`issue_label`、`issue_dependency_check` 等均为每仓库各自配置 */
export interface RepoRow {
  readonly id: string
  readonly remote_url: string
  readonly default_branch: string
  readonly issue_label: string
  readonly issue_dependency_check?: 'on' | 'off'
  readonly issue_writeback?: 'off' | 'comment' | 'comment_and_close'
  readonly local_path?: string | null
  readonly route_package_path?: string | null
  readonly default_scope_paths?: readonly string[] | null
}

export interface IntakeVisibilityIssueContext {
  readonly repoId: string
  readonly remoteUrl: string
  readonly externalRef: string
  readonly issueNumber: number
  readonly issueTitle: string
}

export interface PollerIntakeVisibilityHooks {
  readonly onBlockedDependency?: (
    ctx: IntakeVisibilityIssueContext,
    openBlockers: number,
  ) => Promise<void>
  readonly onQueuedCapacity?: (
    ctx: IntakeVisibilityIssueContext,
    activeCount: number,
    concurrencyLimit: number,
  ) => Promise<void>
  readonly onFilteredOut?: (ctx: IntakeVisibilityIssueContext, reason: string) => Promise<void>
  readonly onAcceptedOrExisting?: (ctx: IntakeVisibilityIssueContext) => Promise<void>
  readonly onAcceptedOrExistingBatch?: (
    repoId: string,
    issueNumbers: readonly number[],
  ) => Promise<void>
  readonly onWaitingBaselineLock?: (
    ctx: IntakeVisibilityIssueContext,
    detail: string,
  ) => Promise<void>
  readonly onRepoOpenIssuesScanned?: (
    repoId: string,
    openIssueNumbers: readonly number[],
  ) => Promise<void>
}

/** managed 仓库预检通过后传给轮询核心的只读配置 */
export interface ManagedIngressConfig {
  readonly routePackagePath: string
  readonly scopePaths: readonly string[]
  readonly worktreeRoot?: string
}

/** 绑定 PR 未合并关闭时可触发新 workflow 的重驱动候选 */
export interface InterruptedIssueContinuation {
  readonly previousWorkflowId: string
  readonly prNumber: number
  readonly prUrl: string
}

export interface PollIssueInput {
  readonly issueUrl: string
  readonly repoId: string
  readonly label: string
  readonly managed: {
    readonly externalRef: string
    readonly issueNumber: number
    readonly remoteUrl: string
    readonly routePackagePath: string
    readonly scopePaths: readonly string[]
    readonly worktreeRoot?: string
    readonly continuation?: InterruptedIssueContinuation
    readonly operatorRedrive?: true
    readonly allowDuplicatePr?: true
    readonly firstEligibleAt?: string
    readonly backfill?: boolean
  }
}

export interface PollIssueOutcome {
  readonly created: boolean
  readonly openBlockers?: number
}

export interface PollerListIssuesOptions {
  readonly startPage?: number
  readonly maxPages?: number
}

export interface PollerSourceReconcileInput {
  readonly repos: readonly RepoRow[]
  readonly scannedOpenRefs: ReadonlySet<string>
  readonly plannedDriveUrls: ReadonlySet<string>
  readonly shouldStop: () => boolean
  readonly canAccessRemote?: (remoteUrl: string) => boolean
}

export interface PollerSourceReconcileResult {
  readonly backfillDrives: readonly DriveRequest[]
  readonly blockedDriveUrls?: ReadonlySet<string>
  readonly enrichByIssueUrl?: ReadonlyMap<
    string,
    { readonly firstEligibleAt: string; readonly backfill: boolean }
  >
}

export interface PollerDeps {
  readonly listRepos: () => Promise<readonly RepoRow[]>
  readonly listIssues: (repo: RepoRow, opts?: PollerListIssuesOptions) => Promise<Result<IssueList>>
  readonly runIssue: (input: PollIssueInput) => Promise<Result<PollIssueOutcome>>
  /** managed 引擎仓库的配置预检、已有 workflow/占用查重及 PR 未合并重驱动判定 */
  readonly managed: {
    readonly preflight: (repo: RepoRow) => Promise<Result<ManagedIngressConfig>>
    readonly workflowStatus: (repoId: string, externalRef: string) => Promise<string | undefined>
    readonly workflowStatuses?: (
      repoId: string,
      externalRefs: readonly string[],
    ) => Promise<ReadonlyMap<string, string>>
    readonly interruptedContinuation?: (
      repoId: string,
      externalRef: string,
    ) => Promise<InterruptedIssueContinuation | undefined>
    /** 判定最新工作流已 DONE 的原单是否在完结后确系被重新打开（Reopen）且无开放 PR，支持开启新世代工作流续接（#721-4） */
    readonly shouldRedriveReopenedDoneIssue?: (input: {
      readonly repo: RepoRow
      readonly externalRef: string
      readonly issue: ListedIssue
    }) => Promise<boolean>
  }
  readonly reconcile: ReconcileDeps
  readonly reconcileSources?: (
    input: PollerSourceReconcileInput,
  ) => Promise<PollerSourceReconcileResult>
  readonly intakeVisibility?: PollerIntakeVisibilityHooks
  readonly now: () => string
  readonly log: (line: Record<string, unknown>) => void
}

export interface ScanStats {
  readonly repos: number
  readonly scanned: number
  readonly skipped: number
  readonly blocked: number
  readonly errors: number
  readonly truncated: boolean
}

export interface PollStats extends ScanStats {
  readonly ingested: number
  readonly driven: number
  readonly reconcile: ReconcileStats
}

export interface PollRoundResult {
  readonly stats: PollStats
  readonly stopped: boolean
}

export type DrivePriority = 'urgent' | 'work' | 'wait'

export function orderDrivesForRound(
  drives: readonly DriveRequest[],
  lastScheduledRound: ReadonlyMap<string, number>,
): DriveRequest[] {
  const rank = (p: DrivePriority | undefined): number => (p === 'urgent' ? 0 : p === 'wait' ? 2 : 1)
  return [...drives].sort((a, b) => {
    const pa = rank(a.priority)
    const pb = rank(b.priority)
    if (pa !== pb) return pa - pb
    const ra = lastScheduledRound.get(a.input.issueUrl) ?? 0
    const rb = lastScheduledRound.get(b.input.issueUrl) ?? 0
    return ra - rb
  })
}

export interface DriveRequest {
  readonly externalRef: string
  readonly input: PollIssueInput
  readonly priority?: DrivePriority
}

const driveVisibilityContext = new WeakMap<DriveRequest, IntakeVisibilityIssueContext>()
const scanRoundRepos = new WeakMap<ScanRoundResult, readonly RepoRow[]>()

export interface ScanRoundResult {
  readonly stats: ScanStats
  readonly drives: readonly DriveRequest[]
  readonly openRefs: ReadonlySet<string>
  readonly stopped: boolean
  readonly canAccessRemote?: (remoteUrl: string) => boolean
}

interface RepoListFailure {
  readonly repoId: string
  readonly kind: KeelError['kind']
}

export interface PollerHostCredentials {
  refresh(host: string): Promise<boolean>
  report(
    missingHosts: readonly string[],
    deniedRepoIds: readonly string[],
    listFailures: readonly RepoListFailure[],
  ): Promise<void>
}

export interface PollOnceOptions {
  readonly shouldStop?: () => boolean
  readonly hostCredentials?: PollerHostCredentials
}

export async function scanOnce(
  deps: PollerDeps,
  opts: PollOnceOptions = {},
): Promise<ScanRoundResult> {
  const shouldStop = opts.shouldStop ?? (() => false)
  const safeDetail = createSafeDetail()

  const stats = {
    repos: 0,
    scanned: 0,
    skipped: 0,
    blocked: 0,
    errors: 0,
    truncated: false,
  }
  const drives: DriveRequest[] = []
  let stopped = false

  const repos = await deps.listRepos()
  stats.repos = repos.length

  const claimed = new Set<string>()
  const access = new Map<string, boolean>()
  const deniedRepos = new Map<string, string>()
  const listFailures: RepoListFailure[] = []

  for (const repo of repos) {
    if (shouldStop()) {
      stopped = true
      break
    }

    const parsed = parseRemoteUrl(repo.remote_url)
    if (!parsed.ok) {
      stats.errors += 1
      deps.log({
        ts: deps.now(),
        event: 'repo_error',
        repo: safeDetail(repo.remote_url),
        label: repo.issue_label,
        kind: parsed.error.kind,
        detail: safeDetail(parsed.error.detail),
      })
      continue
    }
    const slug = `${parsed.value.owner}/${parsed.value.repo}`
    const host = parsed.value.authority ?? parsed.value.host
    if (opts.hostCredentials !== undefined) {
      if (!access.has(host)) access.set(host, await opts.hostCredentials.refresh(host))
      if (!access.get(host)) {
        stats.skipped += 1
        continue
      }
    }

    const preflight = await deps.managed.preflight(repo)
    if (!preflight.ok) {
      stats.errors += 1
      deps.log({
        ts: deps.now(),
        event: 'repo_error',
        repo: slug,
        label: repo.issue_label,
        kind: preflight.error.kind,
        detail: safeDetail(preflight.error.detail),
      })
      continue
    }
    const managedConfig = preflight.value

    const listed = await deps.listIssues(repo)
    if (!listed.ok) {
      if (opts.hostCredentials !== undefined) {
        if (listed.error.kind === 'AUTH_FAILED') deniedRepos.set(repo.remote_url, repo.id)
        else listFailures.push({ repoId: repo.id, kind: listed.error.kind })
      }
      stats.errors += 1
      deps.log({
        ts: deps.now(),
        event: 'repo_error',
        repo: slug,
        label: repo.issue_label,
        kind: listed.error.kind,
        detail: safeDetail(listed.error.detail),
      })
      continue
    }

    const collectedIssues: ListedIssue[] = []
    const seenIssueNumbers = new Set<number>()
    for (const item of listed.value.issues) {
      if (seenIssueNumbers.has(item.number)) continue
      seenIssueNumbers.add(item.number)
      collectedIssues.push(item)
    }
    let repoTruncated = listed.value.truncated
    let continuationFailed = false
    for (
      let windowIdx = 1;
      repoTruncated && windowIdx <= MAX_TRUNCATION_CONTINUATION_WINDOWS && !shouldStop();
      windowIdx++
    ) {
      const nextListed = await deps.listIssues(repo, {
        startPage: 1 + windowIdx * LIST_WINDOW_MAX_PAGES,
        maxPages: LIST_WINDOW_MAX_PAGES,
      })
      if (!nextListed.ok) {
        continuationFailed = true
        stats.errors += 1
        deps.log({
          ts: deps.now(),
          event: 'repo_error',
          repo: slug,
          label: repo.issue_label,
          kind: nextListed.error.kind,
          detail: safeDetail(nextListed.error.detail),
        })
        break
      }
      let addedInWindow = 0
      for (const item of nextListed.value.issues) {
        if (seenIssueNumbers.has(item.number)) continue
        seenIssueNumbers.add(item.number)
        collectedIssues.push(item)
        addedInWindow += 1
      }
      repoTruncated = nextListed.value.truncated
      // 若调用方桩函数忽略分页参数重复返回同一批 truncated 数据，保持 truncated 并停止续扫避免无效循环。
      if (repoTruncated && addedInWindow === 0) break
    }
    if (shouldStop() && repoTruncated) stopped = true
    if (continuationFailed) repoTruncated = true

    stats.scanned += collectedIssues.length
    if (repoTruncated) stats.truncated = true
    deps.log({
      ts: deps.now(),
      event: 'repo',
      repo: slug,
      label: repo.issue_label,
      scanned: collectedIssues.length,
      truncated: repoTruncated,
    })

    const repoOpenIssueNumbers: number[] = []
    const existingIssueNumbersToClear: number[] = []
    let batchedStatuses: ReadonlyMap<string, string> | undefined
    if (deps.managed.workflowStatuses !== undefined && !shouldStop()) {
      const candidateRefs: string[] = []
      const seenBatchUrls = new Set<string>()
      for (const issue of collectedIssues) {
        const issueUrl = issueUrlFor(parsed.value, issue.number)
        if (claimed.has(issueUrl) || seenBatchUrls.has(issueUrl)) continue
        seenBatchUrls.add(issueUrl)
        candidateRefs.push(`${slug}#${issue.number}`)
      }
      if (candidateRefs.length > 0) {
        batchedStatuses = await deps.managed.workflowStatuses(repo.id, candidateRefs)
      }
    }

    for (const issue of collectedIssues) {
      if (shouldStop()) {
        stopped = true
        break
      }
      repoOpenIssueNumbers.push(issue.number)

      const externalRef = `${slug}#${issue.number}`
      const issueUrl = issueUrlFor(parsed.value, issue.number)
      const visibilityCtx: IntakeVisibilityIssueContext = {
        repoId: repo.id,
        remoteUrl: repo.remote_url,
        externalRef,
        issueNumber: issue.number,
        issueTitle: issue.title,
      }

      if (claimed.has(issueUrl)) continue
      claimed.add(issueUrl)

      let continuation: InterruptedIssueContinuation | undefined
      let reopenedDoneRedrive = false
      const existingStatus =
        batchedStatuses !== undefined
          ? batchedStatuses.get(externalRef)
          : await deps.managed.workflowStatus(repo.id, externalRef)
      if (existingStatus !== undefined) {
        if (existingStatus === 'CANCELLED' && deps.managed.interruptedContinuation !== undefined) {
          continuation = await deps.managed.interruptedContinuation(repo.id, externalRef)
        } else if (
          existingStatus === 'DONE' &&
          deps.managed.shouldRedriveReopenedDoneIssue !== undefined
        ) {
          reopenedDoneRedrive = await deps.managed.shouldRedriveReopenedDoneIssue({
            repo,
            externalRef,
            issue,
          })
        }
        if (continuation === undefined && !reopenedDoneRedrive) {
          stats.skipped += 1
          if (deps.intakeVisibility?.onAcceptedOrExistingBatch !== undefined) {
            existingIssueNumbersToClear.push(issue.number)
          } else {
            await safeVisibility(deps, safeDetail, externalRef, () =>
              deps.intakeVisibility?.onAcceptedOrExisting?.(visibilityCtx),
            )
          }
          continue
        }
      }

      const openBlockers = issue.openBlockers ?? null
      if (
        (repo.issue_dependency_check ?? 'on') === 'on' &&
        openBlockers !== null &&
        openBlockers > 0
      ) {
        stats.blocked += 1
        deps.log({
          ts: deps.now(),
          event: 'issue_blocked',
          ref: externalRef,
          openBlockers,
        })
        await safeVisibility(deps, safeDetail, externalRef, () =>
          deps.intakeVisibility?.onBlockedDependency?.(visibilityCtx, openBlockers),
        )
        continue
      }

      const driveReq: DriveRequest = {
        externalRef,
        priority: 'work',
        input: {
          issueUrl,
          repoId: repo.id,
          label: repo.issue_label,
          managed: {
            externalRef,
            issueNumber: issue.number,
            remoteUrl: repo.remote_url,
            routePackagePath: managedConfig.routePackagePath,
            scopePaths: managedConfig.scopePaths,
            ...(managedConfig.worktreeRoot === undefined
              ? {}
              : { worktreeRoot: managedConfig.worktreeRoot }),
            ...(continuation === undefined ? {} : { continuation }),
            ...(reopenedDoneRedrive ? { operatorRedrive: true as const } : {}),
          },
        },
      }
      driveVisibilityContext.set(driveReq, visibilityCtx)
      drives.push(driveReq)
    }

    if (
      existingIssueNumbersToClear.length > 0 &&
      deps.intakeVisibility?.onAcceptedOrExistingBatch !== undefined
    ) {
      await safeVisibility(deps, safeDetail, slug, () =>
        deps.intakeVisibility?.onAcceptedOrExistingBatch?.(repo.id, existingIssueNumbersToClear),
      )
    }

    if (!stopped && !repoTruncated) {
      await safeVisibility(deps, safeDetail, slug, () =>
        deps.intakeVisibility?.onRepoOpenIssuesScanned?.(repo.id, repoOpenIssueNumbers),
      )
    }

    if (stopped) break
  }

  if (opts.hostCredentials === undefined) {
    const res: ScanRoundResult = { stats, drives, openRefs: claimed, stopped }
    scanRoundRepos.set(res, repos)
    return res
  }
  const canAccessRemote = (url: string): boolean => {
    const target = parseRemoteUrl(url)
    return (
      target.ok &&
      !deniedRepos.has(url) &&
      access.get(target.value.authority ?? target.value.host) === true
    )
  }
  if (!shouldStop())
    await opts.hostCredentials.report(
      [...access].filter(([, ready]) => !ready).map(([host]) => host),
      [...deniedRepos.values()],
      listFailures,
    )
  const res: ScanRoundResult = {
    stats,
    drives: drives.filter((req) => canAccessRemote(req.input.managed.remoteUrl)),
    openRefs: claimed,
    stopped,
    canAccessRemote,
  }
  scanRoundRepos.set(res, repos)
  return res
}

function mergeReconciledDrives(
  drives: readonly DriveRequest[],
  reconciled: PollerSourceReconcileResult,
): DriveRequest[] {
  const blocked = reconciled.blockedDriveUrls ?? new Set<string>()
  const enrich = reconciled.enrichByIssueUrl
  const merged: DriveRequest[] = []
  const seenUrls = new Set<string>()

  for (const req of drives) {
    const url = req.input.issueUrl
    if (blocked.has(url) || seenUrls.has(url)) continue
    seenUrls.add(url)
    const patch = enrich?.get(url)
    if (patch === undefined) {
      merged.push(req)
      continue
    }
    const updated: DriveRequest = {
      ...req,
      input: {
        ...req.input,
        managed: {
          ...req.input.managed,
          firstEligibleAt: patch.firstEligibleAt,
          ...(patch.backfill ? { backfill: true } : {}),
        },
      },
    }
    const ctx = driveVisibilityContext.get(req)
    if (ctx !== undefined) driveVisibilityContext.set(updated, ctx)
    merged.push(updated)
  }

  for (const back of reconciled.backfillDrives) {
    const url = back.input.issueUrl
    if (blocked.has(url) || seenUrls.has(url)) continue
    seenUrls.add(url)
    const matchedOrig = drives.find((d) => d.input.issueUrl === url)
    const origCtx = matchedOrig === undefined ? undefined : driveVisibilityContext.get(matchedOrig)
    if (origCtx !== undefined) {
      driveVisibilityContext.set(back, origCtx)
    } else if (back.input.repoId !== undefined) {
      const m = back.input.managed
      driveVisibilityContext.set(back, {
        repoId: back.input.repoId,
        remoteUrl: m.remoteUrl,
        externalRef: back.externalRef,
        issueNumber: m.issueNumber,
        issueTitle: `#${m.issueNumber}`,
      })
    }
    merged.push(back)
  }
  return merged
}

async function collectReconciledDrives(
  deps: PollerDeps,
  scan: ScanRoundResult,
  shouldStop: () => boolean,
  safeDetail: (detail: string) => string,
): Promise<readonly DriveRequest[]> {
  if (deps.reconcileSources === undefined || shouldStop()) return scan.drives
  try {
    const plannedDriveUrls = new Set(scan.drives.map((req) => req.input.issueUrl))
    const reconciled = await deps.reconcileSources({
      repos: scanRoundRepos.get(scan) ?? [],
      scannedOpenRefs: scan.openRefs,
      plannedDriveUrls,
      shouldStop,
      ...(scan.canAccessRemote === undefined ? {} : { canAccessRemote: scan.canAccessRemote }),
    })
    return mergeReconciledDrives(scan.drives, reconciled)
  } catch (error) {
    deps.log({
      ts: deps.now(),
      event: 'source_reconciliation_error',
      detail: safeDetail(error instanceof Error ? error.message : String(error)),
    })
    return scan.drives
  }
}

function isActiveBaselineLockWait(error: KeelError): boolean {
  return (
    error.kind === 'WORKSPACE_ERROR' &&
    error.detail.includes('lock_timeout') &&
    error.detail.includes('alive=yes')
  )
}

async function handleDriveFailure(
  deps: PollerDeps,
  safeDetail: (detail: string) => string,
  req: DriveRequest,
  visCtx: IntakeVisibilityIssueContext | undefined,
  error: KeelError,
): Promise<{ readonly waitingBaselineLock: boolean }> {
  const detail = safeDetail(error.detail)
  if (isActiveBaselineLockWait(error)) {
    deps.log({
      ts: deps.now(),
      event: 'issue_waiting_baseline_lock',
      ref: req.externalRef,
      kind: error.kind,
      detail,
    })
    if (visCtx !== undefined) {
      await safeVisibility(deps, safeDetail, req.externalRef, () =>
        deps.intakeVisibility?.onWaitingBaselineLock?.(visCtx, detail),
      )
    }
    return { waitingBaselineLock: true }
  }
  deps.log({
    ts: deps.now(),
    event: 'issue_error',
    ref: req.externalRef,
    kind: error.kind,
    detail,
  })
  if (visCtx !== undefined && error.kind === 'PERMISSION_DENIED') {
    await safeVisibility(deps, safeDetail, req.externalRef, () =>
      deps.intakeVisibility?.onFilteredOut?.(visCtx, error.detail),
    )
  }
  return { waitingBaselineLock: false }
}

export async function pollOnce(
  deps: PollerDeps,
  opts: PollOnceOptions = {},
): Promise<PollRoundResult> {
  const shouldStop = opts.shouldStop ?? (() => false)
  const safeDetail = createSafeDetail()

  const scan = await scanOnce(deps, opts)
  const reconcile: ReconcileStats = scan.stopped
    ? { checked: 0, cancelled: 0, skipped: 0, errors: 0 }
    : await reconcileClosedIssues(deps.reconcile, scan.openRefs, {
        shouldStop,
        canAccessRemote: scan.canAccessRemote,
      })
  const stats = {
    ...scan.stats,
    ingested: 0,
    driven: 0,
    reconcile,
  }
  let stopped = scan.stopped
  const effectiveDrives = await collectReconciledDrives(deps, scan, shouldStop, safeDetail)

  for (const req of orderDrivesForRound(effectiveDrives, new Map())) {
    if (shouldStop()) {
      stopped = true
      break
    }

    const driven = await deps.runIssue(req.input)
    const visCtx = driveVisibilityContext.get(req)
    if (!driven.ok) {
      const outcome = await handleDriveFailure(deps, safeDetail, req, visCtx, driven.error)
      if (!outcome.waitingBaselineLock) stats.errors += 1
      continue
    }

    if (driven.value.openBlockers !== undefined && driven.value.openBlockers > 0) {
      stats.blocked += 1
      const openBlockers = driven.value.openBlockers
      deps.log({
        ts: deps.now(),
        event: 'issue_blocked',
        ref: req.externalRef,
        openBlockers,
      })
      if (visCtx !== undefined) {
        await safeVisibility(deps, safeDetail, req.externalRef, () =>
          deps.intakeVisibility?.onBlockedDependency?.(visCtx, openBlockers),
        )
      }
      continue
    }

    stats.driven += 1
    if (driven.value.created) stats.ingested += 1
    if (visCtx !== undefined) {
      await safeVisibility(deps, safeDetail, req.externalRef, () =>
        deps.intakeVisibility?.onAcceptedOrExisting?.(visCtx),
      )
    }
  }

  deps.log({ ts: deps.now(), event: 'poll', ...stats, stopped })
  return { stats, stopped }
}

export type ScheduleOutcome = 'scheduled' | 'in_flight' | 'at_capacity' | 'stopped'

export interface DriveScheduler {
  schedule(req: DriveRequest): ScheduleOutcome
  readonly inFlight: number
  drain(): Promise<void>
  takeFatal(): DriveFatal | undefined
}

export interface DriveFatal {
  readonly value: unknown
}

export interface DriveSchedulerOptions {
  readonly concurrency: number
  readonly shouldStop?: () => boolean
  readonly onFatal?: () => void
}

export function createDriveScheduler(
  deps: PollerDeps,
  opts: DriveSchedulerOptions,
): DriveScheduler {
  const shouldStop = opts.shouldStop ?? (() => false)
  const safeDetail = createSafeDetail()

  const inFlightRefs = new Set<string>()
  const running = new Set<Promise<void>>()
  let fatal: unknown
  let hasFatal = false

  const start = (req: DriveRequest): void => {
    inFlightRefs.add(req.input.issueUrl)
    const run = async (): Promise<void> => {
      try {
        const driven = await deps.runIssue(req.input)
        const visCtx = driveVisibilityContext.get(req)
        if (!driven.ok) {
          await handleDriveFailure(deps, safeDetail, req, visCtx, driven.error)
          return
        }
        if (driven.value.openBlockers !== undefined && driven.value.openBlockers > 0) {
          const openBlockers = driven.value.openBlockers
          deps.log({
            ts: deps.now(),
            event: 'issue_blocked',
            ref: req.externalRef,
            openBlockers,
          })
          if (visCtx !== undefined) {
            await safeVisibility(deps, safeDetail, req.externalRef, () =>
              deps.intakeVisibility?.onBlockedDependency?.(visCtx, openBlockers),
            )
          }
          return
        }
        deps.log({
          ts: deps.now(),
          event: 'issue_driven',
          ref: req.externalRef,
          created: driven.value.created,
        })
        if (visCtx !== undefined) {
          await safeVisibility(deps, safeDetail, req.externalRef, () =>
            deps.intakeVisibility?.onAcceptedOrExisting?.(visCtx),
          )
        }
      } catch (e) {
        if (!hasFatal) {
          hasFatal = true
          fatal = e
          opts.onFatal?.()
        }
      }
    }

    const task = run()
    running.add(task)
    void task.finally(() => {
      inFlightRefs.delete(req.input.issueUrl)
      running.delete(task)
    })
  }

  return {
    schedule(req) {
      if (shouldStop()) return 'stopped'
      if (inFlightRefs.has(req.input.issueUrl)) return 'in_flight'
      if (inFlightRefs.size >= opts.concurrency) return 'at_capacity'
      start(req)
      return 'scheduled'
    },
    get inFlight() {
      return inFlightRefs.size
    },
    async drain() {
      while (running.size > 0) {
        await Promise.all([...running])
      }
    },
    takeFatal() {
      if (!hasFatal) return undefined
      const value = fatal
      fatal = undefined
      hasFatal = false
      return { value }
    },
  }
}

export interface StopToken {
  readonly requested: boolean
  readonly listenerCount: number
  subscribe(listener: () => void): () => void
  request(): void
}

export function createStopToken(): StopToken {
  let requested = false
  const listeners = new Set<() => void>()
  return {
    get requested() {
      return requested
    },
    get listenerCount() {
      return listeners.size
    },
    subscribe(listener) {
      if (requested) return () => undefined
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    request() {
      if (requested) return
      requested = true
      const pending = [...listeners]
      listeners.clear()
      for (const listener of pending) listener()
    },
  }
}

export interface IssueIntakeOptions {
  readonly intervalMs?: number
  readonly sleep?: (ms: number, stop: StopToken) => Promise<void>
  readonly stop: StopToken
  readonly concurrency?: number
  readonly hostCredentials?: PollerHostCredentials
}

export async function observeIssueIntake(
  deps: PollerDeps,
  options: IssueIntakeOptions,
): Promise<void> {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const sleep = options.sleep ?? interruptibleSleep
  const stop = options.stop

  const scheduler = createDriveScheduler(deps, {
    concurrency: options.concurrency ?? DEFAULT_DRIVE_CONCURRENCY,
    shouldStop: () => stop.requested,
    onFatal: () => stop.request(),
  })

  let round = 0
  const lastScheduledRound = new Map<string, number>()

  try {
    while (!stop.requested) {
      round += 1
      const scan = await scanOnce(deps, {
        ...(options.hostCredentials === undefined
          ? {}
          : { hostCredentials: options.hostCredentials }),
        shouldStop: () => stop.requested,
      })
      const reconcile: ReconcileStats = stop.requested
        ? { checked: 0, cancelled: 0, skipped: 0, errors: 0 }
        : await reconcileClosedIssues(deps.reconcile, scan.openRefs, {
            shouldStop: () => stop.requested,
            canAccessRemote: scan.canAccessRemote,
          })

      const safeDetail = createSafeDetail()
      const effectiveDrives = await collectReconciledDrives(
        deps,
        scan,
        () => stop.requested,
        safeDetail,
      )
      const concurrency = options.concurrency ?? DEFAULT_DRIVE_CONCURRENCY
      let scheduled = 0
      let deferred = 0
      let skipped = scan.stats.skipped
      const orderedDrives = orderDrivesForRound(effectiveDrives, lastScheduledRound)
      const deferredVisibilities: { ctx: IntakeVisibilityIssueContext; activeCount: number }[] = []
      for (const req of orderedDrives) {
        if (stop.requested) break
        switch (scheduler.schedule(req)) {
          case 'scheduled':
            scheduled += 1
            lastScheduledRound.set(req.input.issueUrl, round)
            break
          case 'at_capacity': {
            deferred += 1
            const visCtx = driveVisibilityContext.get(req)
            if (visCtx !== undefined) {
              deferredVisibilities.push({ ctx: visCtx, activeCount: scheduler.inFlight })
            }
            break
          }
          default:
            skipped += 1
        }
      }
      for (const item of deferredVisibilities) {
        if (stop.requested) break
        await safeVisibility(deps, safeDetail, item.ctx.externalRef, () =>
          deps.intakeVisibility?.onQueuedCapacity?.(item.ctx, item.activeCount, concurrency),
        )
      }

      const activeRefs = new Set(effectiveDrives.map((req) => req.input.issueUrl))
      for (const ref of lastScheduledRound.keys()) {
        if (!activeRefs.has(ref)) lastScheduledRound.delete(ref)
      }

      deps.log({
        ts: deps.now(),
        event: 'poll',
        ...scan.stats,
        skipped,
        scheduled,
        deferred,
        inFlight: scheduler.inFlight,
        reconcile,
        stopped: scan.stopped || stop.requested,
      })

      if (stop.requested) break
      await sleep(intervalMs, stop)
    }
  } finally {
    await scheduler.drain()
  }

  const fatal = scheduler.takeFatal()
  if (fatal !== undefined) throw fatal.value

  deps.log({ ts: deps.now(), event: 'poller', state: 'stopped' })
}

export function interruptibleSleep(ms: number, stop: StopToken): Promise<void> {
  if (stop.requested) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe?.()
      resolve()
    }
    timer = setTimeout(settle, ms)
    unsubscribe = stop.subscribe(settle)
  })
}

export function createSafeDetail(): (detail: string) => string {
  const secrets = [...collectConfiguredGitHubSecrets(), ...gitAuthSecrets(readTokenFromEnv())]
  return (detail) => redactSecretsInText(redactSecrets(stripUserinfo(detail), secrets), secrets)
}

function stripUserinfo(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, '$1***@')
}

async function safeVisibility(
  deps: PollerDeps,
  safeDetail: (detail: string) => string,
  ref: string,
  action: () => Promise<void> | undefined,
): Promise<void> {
  try {
    await action()
  } catch (error) {
    deps.log({
      ts: deps.now(),
      event: 'visibility_error',
      ref,
      detail: safeDetail(error instanceof Error ? error.message : String(error)),
    })
  }
}

export { parseIssueNumber }
