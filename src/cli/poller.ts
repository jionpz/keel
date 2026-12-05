/**
 * keel poller —— 常驻 managed 接入自动化（只做扫描与接入调度）。
 */

import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { DEFAULT_MAX_RUNNING_RUNS } from '../control/concurrency/limits.js'
import {
  clearIssueIntakeStatus,
  pruneClosedOrUnlabeledIntakeStatuses,
  syncIssueIntakeVisibility,
} from '../control/intake-visibility.js'
import { drainIssueWriteback } from '../control/issue-writeback.js'
import { syncManagedSpecSupplements } from '../control/managed/spec-supplement-sync.js'
import { type ModelRoutingSettings, preflightModelRouting } from '../execution/model-routing.js'
import { asRole, closePool } from '../fact/db.js'
import { resolveGitHubToken, type TokenResolver } from '../fact/github-auth.js'
import { GitHubProvider, type IssueList } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { acquireResidentLock, lockErrorMessage, type ResidentLock } from '../fact/resident-lock.js'
import {
  createSafeDetail,
  DEFAULT_INTERVAL_MS,
  type ManagedIngressConfig,
  type ManagedRedriveCandidate,
  type PollerDeps,
  type PollerIntakeVisibilityHooks,
  type PollerSignalSource,
  type PollIssueInput,
  type PollIssueOutcome,
  type RepoRow,
  runPollerForever,
  type StopToken,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'
import { parseReviewReworkConfig, type ReviewReworkConfig } from '../shared/review-config.js'
import { parseArgs } from './argv.js'
import {
  type HarnessId,
  readModelRoutingEnv,
  resolveHarness,
  resolveOptionalModel,
} from './harness-options.js'
import {
  cancelManagedIssueWorkflow,
  findManagedIssueWorkflowStatus,
  findManagedRedriveCandidate,
  loadIngestedManagedWorkflows,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'

/** `--interval <ms>`：只接受正整数，非法值不静默回退缺省 60000 */
export function parseIntervalMs(raw: unknown): Result<number> {
  if (raw === undefined) return ok(DEFAULT_INTERVAL_MS)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return ok(raw)
  return err(
    makeError(
      'CONFIG_INVALID',
      `--interval 只接受正整数毫秒（例如 60000），收到:${describeArg(raw)}。` +
        '非法值不会静默回退到 60000 —— 那会让人以为轮询间隔已经改过。',
    ),
  )
}

export const MAX_INGRESS_CONCURRENCY = 64

/** `--concurrency <n>`：缺省取 3，允许范围 1-64。 */
export function parseConcurrency(raw: unknown): Result<number> {
  if (raw === undefined) return ok(DEFAULT_MAX_RUNNING_RUNS)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    if (raw <= MAX_INGRESS_CONCURRENCY) return ok(raw)
    return err(
      makeError(
        'CONFIG_INVALID',
        `--concurrency 不能超过 ${MAX_INGRESS_CONCURRENCY}，收到:${describeArg(raw)}。`,
      ),
    )
  }
  return err(
    makeError(
      'CONFIG_INVALID',
      `--concurrency 只接受 1-${MAX_INGRESS_CONCURRENCY} 的整数，收到:${describeArg(raw)}。`,
    ),
  )
}

function describeArg(raw: unknown): string {
  if (raw === true) return '（缺少数值）'
  return `「${String(raw)}」`
}

/** 所有已注册的 github repo —— poller 的扫描范围 */
export async function loadGithubRepos(): Promise<readonly RepoRow[]> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<RepoRow>(
      `SELECT id, remote_url, default_branch, issue_label, issue_dependency_check, issue_writeback,
              ingress_engine, local_path, route_package_path, default_scope_paths
       FROM repo
       WHERE provider = 'github'
       ORDER BY created_at, id`,
    )
    return r.rows
  })
}

export interface PollerMainDeps {
  readonly listRepos?: () => Promise<readonly RepoRow[]>
  readonly listIssues?: (repo: RepoRow) => Promise<Result<IssueList>>
  readonly managedPreflight?: (repo: RepoRow) => Promise<Result<ManagedIngressConfig>>
  readonly managedWorkflowStatus?: (
    repoId: string,
    externalRef: string,
  ) => Promise<string | undefined>
  readonly managedRedriveCandidate?: (
    repoId: string,
    externalRef: string,
  ) => Promise<ManagedRedriveCandidate | undefined>
  readonly runManagedIssue?: (input: PollIssueInput) => Promise<Result<PollIssueOutcome>>
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
  readonly signals?: PollerSignalSource
  readonly sleep?: (ms: number, stop: StopToken) => Promise<void>
  readonly closeDb?: () => Promise<void>
  readonly tokenResolver?: TokenResolver
  readonly acquireLock?: () => Promise<ResidentLock | null>
  readonly listIngestedTasks?: () => Promise<readonly IngestedTask[]>
  readonly issueState?: (remoteUrl: string, issueNumber: number) => Promise<Result<IssueState>>
  readonly cancelTask?: (
    task: IngestedTask,
    issue: IssueState,
    now: string,
  ) => Promise<Result<CancelOutcome>>
  readonly provider?: GitHubProvider
  readonly intakeVisibility?: PollerIntakeVisibilityHooks
  readonly maintain?: () => Promise<void>
}

const HELP = `用法: keel poller [--interval <ms>] [--concurrency <n>]
                   [--model <id>] [--harness omp|claude|pi|codex]

常驻扫描所有已注册 github repo 中带各自 issue_label 的 open issue，
基于 remote_mirror 创建 managed workflow（需 local_path 与 pr_ready 或 merged route 包），
执行关闭对账与 PR 未合并重驱动，并由 keel serve 持续推进至 PR_READY 或自动合并
（SIGTERM / SIGINT 后不再认领新 issue）。

选项:
  --interval <ms>      两轮之间的等待毫秒数(默认 ${DEFAULT_INTERVAL_MS});只接受正整数
  --concurrency <n>    同时在途的驱动数(默认 ${DEFAULT_MAX_RUNNING_RUNS});只接受 1-${MAX_INGRESS_CONCURRENCY} 的整数
  --model <id>         也可设 KEEL_MODEL;未指定时不传 --model,由 harness 自己的配置决定
  --harness omp|claude|pi|codex
                       缺省 omp,也可设 KEEL_HARNESS;非法值拒绝

环境变量:
  KEEL_MODEL_PROFILES_FILE 部署方 profile JSON;KEEL_MODEL_PROFILE 选择其中一个 profile
  KEEL_MODEL_ALLOWLIST 逗号分隔的允许模型;配置中出现的模型必须命中
  KEEL_JSTACK_ROUTE_PACKAGE managed 仓库未设置 repo.route_package_path 时的全局 route 包路径回退
  KEEL_REVIEW_TRUSTED_REVIEWERS 外部 PR 审核可信作者名单（逗号分隔）
  KEEL_REVIEW_HMAC_SECRET 外部 PR 审核标记的 HMAC-SHA256 共享密钥
  KEEL_REVIEW_MAX_ROUNDS 每个 PR 外部审核返工轮数上限（默认 2）

label 从 repo.issue_label 读取,不提供 --label:每个仓库可以不同。
依赖检查开关从 repo.issue_dependency_check 读取,不提供 --issue-dependency-check。`

async function missingTokenHosts(
  listRepos: () => Promise<readonly RepoRow[]>,
  tokenResolver: TokenResolver | undefined,
): Promise<readonly string[]> {
  const resolve = tokenResolver ?? resolveGitHubToken

  const hosts = new Set<string>()
  for (const repo of await listRepos()) {
    const parsed = parseRemoteUrl(repo.remote_url)
    if (parsed.ok) hosts.add(parsed.value.host)
  }

  const missing: string[] = []
  for (const host of hosts) {
    let token: string | undefined
    try {
      token = await resolve(host)
    } catch {
      token = undefined
    }
    if ((token ?? '').trim() === '') missing.push(host)
  }
  return missing
}

function authHelpFor(hosts: readonly string[]): string {
  const lines = [
    `poller: 扫描 issue 需要 GitHub 凭据,以下 host 没有可用 token:${hosts.join(', ')}`,
    '修复方式(任选其一):',
  ]
  for (const host of hosts) {
    lines.push(`  export KEEL_GITHUB_TOKEN="$(gh auth token --hostname ${host})"`)
    lines.push(`  gh auth login --hostname ${host}`)
  }
  return lines.join('\n')
}

export interface BuildPollerRuntimeOptions {
  readonly harness: HarnessId
  readonly model?: string
  readonly modelRouting?: ModelRoutingSettings
  readonly reviewRework?: ReviewReworkConfig
  readonly deps?: PollerMainDeps
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
}

export interface BuiltPollerRuntime {
  readonly deps: PollerDeps
  readonly missingHosts: readonly string[]
}

/** 构造 managed poller 的真实依赖，并做启动前凭据预检。 */
export async function buildPollerRuntime(
  options: BuildPollerRuntimeOptions,
): Promise<BuiltPollerRuntime> {
  if (options.reviewRework === undefined) {
    const parsed = parseReviewReworkConfig(process.env)
    if (!parsed.ok) throw new Error(parsed.error.detail)
  }
  const deps = options.deps ?? {}
  const listRepos = deps.listRepos ?? loadGithubRepos
  const provider =
    deps.provider ??
    new GitHubProvider(
      deps.tokenResolver === undefined ? {} : { tokenResolver: deps.tokenResolver },
    )
  const now = options.now ?? deps.now ?? (() => new Date().toISOString())
  const log = options.log ?? deps.log ?? ((line) => console.log(JSON.stringify(line)))
  const pollerDeps: PollerDeps = {
    maintain:
      deps.maintain ??
      (async () => {
        await drainIssueWriteback(provider, now())
        await syncManagedSpecSupplements(provider, now())
      }),
    listRepos,
    listIssues:
      deps.listIssues ?? ((repo) => provider.listOpenIssues(repo.remote_url, repo.issue_label)),
    managed: {
      preflight: deps.managedPreflight ?? ((repo) => managedIngressPreflight(repo)),
      workflowStatus: deps.managedWorkflowStatus ?? findManagedIssueWorkflowStatus,
      redriveCandidate:
        deps.managedRedriveCandidate ??
        ((repoId, ref) => findManagedRedriveCandidate(repoId, ref, { gateway: provider })),
    },
    runIssue: async (input) => {
      const res = await (
        deps.runManagedIssue ??
        ((item) =>
          runManagedIssue(item, {
            getIssue: (u, n) => provider.getIssue(u, n),
            listIssueComments: (u, n) => provider.listIssueComments(u, n),
            now,
          }))
      )(input)
      if (deps.runManagedIssue === undefined && res.ok && res.value.created) {
        await drainIssueWriteback(provider, now())
      }
      return res
    },
    now,
    log,
    reconcile: {
      listIngestedTasks: deps.listIngestedTasks ?? loadIngestedManagedWorkflows,
      issueState:
        deps.issueState ??
        (async (remoteUrl, issueNumber) => {
          const issue = await provider.getIssue(remoteUrl, issueNumber)
          if (!issue.ok) return issue
          return ok({ state: issue.value.state, closedAt: issue.value.closedAt })
        }),
      cancelTask:
        deps.cancelTask ??
        (async (task, issue, roundNow) => {
          const res = await cancelManagedIssueWorkflow(task, issue, roundNow)
          if (res.ok && res.value.advanced) {
            await drainIssueWriteback(provider, roundNow)
          }
          return res
        }),
      redactDetail: createSafeDetail(),
      now,
      log,
    },
    intakeVisibility:
      deps.intakeVisibility ?? createDefaultIntakeVisibilityHooks(provider, now, log),
  }
  return {
    deps: pollerDeps,
    missingHosts: await missingTokenHosts(listRepos, deps.tokenResolver),
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function createDefaultIntakeVisibilityHooks(
  provider: GitHubProvider,
  now: () => string,
  log: (line: Record<string, unknown>) => void,
): PollerIntakeVisibilityHooks {
  return {
    onBlockedDependency: async (ctx, openBlockers) => {
      if (!UUID_RE.test(ctx.repoId)) return
      let blockerNumbers: readonly number[] = []
      if (ctx.issueWriteback !== 'off') {
        const listed = await provider.listOpenBlockingIssueNumbers(ctx.remoteUrl, ctx.issueNumber)
        if (listed.ok) blockerNumbers = listed.value
      }
      const outcome = await syncIssueIntakeVisibility({
        repoId: ctx.repoId,
        remoteUrl: ctx.remoteUrl,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        status: 'blocked_dependency',
        reason: `存在 ${openBlockers} 个未关闭的前置依赖`,
        blockerNumbers,
        ...(ctx.issueWriteback === undefined ? {} : { issueWriteback: ctx.issueWriteback }),
        gateway: provider,
        now: now(),
      })
      if (outcome.action === 'comment_error') {
        log({
          ts: now(),
          event: 'intake_visibility_comment_error',
          ref: ctx.externalRef,
          status: 'blocked_dependency',
          detail: outcome.errorDetail,
        })
      }
    },
    onQueuedCapacity: async (ctx, activeCount, concurrencyLimit) => {
      if (!UUID_RE.test(ctx.repoId)) return
      const outcome = await syncIssueIntakeVisibility({
        repoId: ctx.repoId,
        remoteUrl: ctx.remoteUrl,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        status: 'queued_capacity',
        reason: '并发槽位已满，等待空闲名额',
        activeCount,
        concurrencyLimit,
        ...(ctx.issueWriteback === undefined ? {} : { issueWriteback: ctx.issueWriteback }),
        gateway: provider,
        now: now(),
      })
      if (outcome.action === 'comment_error') {
        log({
          ts: now(),
          event: 'intake_visibility_comment_error',
          ref: ctx.externalRef,
          status: 'queued_capacity',
          detail: outcome.errorDetail,
        })
      }
    },
    onFilteredOut: async (ctx, reason) => {
      if (!UUID_RE.test(ctx.repoId)) return
      const outcome = await syncIssueIntakeVisibility({
        repoId: ctx.repoId,
        remoteUrl: ctx.remoteUrl,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        status: 'filtered_out',
        reason,
        ...(ctx.issueWriteback === undefined ? {} : { issueWriteback: ctx.issueWriteback }),
        gateway: provider,
        now: now(),
      })
      if (outcome.action === 'comment_error') {
        log({
          ts: now(),
          event: 'intake_visibility_comment_error',
          ref: ctx.externalRef,
          status: 'filtered_out',
          detail: outcome.errorDetail,
        })
      }
    },
    onAcceptedOrExisting: async (ctx) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await clearIssueIntakeStatus(ctx.repoId, ctx.remoteUrl, ctx.issueNumber, {
        resolution: 'accepted',
        ...(ctx.issueWriteback === undefined ? {} : { issueWriteback: ctx.issueWriteback }),
        gateway: provider,
      })
    },
    onWaitingBaselineLock: async (ctx) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await syncIssueIntakeVisibility({
        repoId: ctx.repoId,
        remoteUrl: ctx.remoteUrl,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        status: 'queued_capacity',
        reason: '等待同仓基线准备完成，下一轮自动重试',
        activeCount: null,
        concurrencyLimit: null,
        issueWriteback: 'off',
        now: now(),
      })
    },
    onRepoOpenIssuesScanned: async (repoId, openIssueNumbers) => {
      if (!UUID_RE.test(repoId)) return
      await pruneClosedOrUnlabeledIntakeStatuses(repoId, openIssueNumbers)
    },
  }
}

export async function pollerMain(
  argv: readonly string[],
  deps: PollerMainDeps = {},
): Promise<void> {
  const { flags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(HELP)
    return
  }

  if (flags.label !== undefined) {
    console.error(
      'poller: 不支持 --label。label 的唯一事实源是 repo.issue_label：' +
        '用 `keel register-repo <remoteUrl> --issue-label <name>` 按仓库配置。',
    )
    process.exitCode = 1
    return
  }

  if (flags['issue-dependency-check'] !== undefined) {
    console.error(
      'poller: 不支持 --issue-dependency-check。依赖检查策略的唯一事实源是 repo.issue_dependency_check：' +
        '用 `keel register-repo <remoteUrl> --issue-dependency-check on|off` 按仓库配置。',
    )
    process.exitCode = 1
    return
  }

  const interval = parseIntervalMs(flags.interval)
  if (!interval.ok) {
    console.error(`poller: ${interval.error.detail}`)
    process.exitCode = 1
    return
  }
  const concurrency = parseConcurrency(flags.concurrency)
  if (!concurrency.ok) {
    console.error(`poller: ${concurrency.error.detail}`)
    process.exitCode = 1
    return
  }
  const routing = readModelRoutingEnv('poller')
  if (routing === undefined) return

  const harness = resolveHarness(flags.harness, process.env.KEEL_HARNESS)
  if (!harness.ok) {
    console.error(`poller: ${harness.error.detail}`)
    process.exitCode = 1
    return
  }
  const model = resolveOptionalModel(flags.model, process.env.KEEL_MODEL)
  if (!model.ok) {
    console.error(`poller: ${model.error.detail}`)
    process.exitCode = 1
    return
  }
  const preflight = preflightModelRouting({
    harness: harness.value,
    routing,
    ...(model.value === undefined ? {} : { override: model.value }),
  })
  if (!preflight.ok) {
    console.error(`poller: ${preflight.error.detail}`)
    process.exitCode = 1
    return
  }
  const reviewRework = parseReviewReworkConfig(process.env)
  if (!reviewRework.ok) {
    console.error(`poller: ${reviewRework.error.detail}`)
    process.exitCode = 1
    return
  }

  let lock: ResidentLock | null
  try {
    lock = await (deps.acquireLock ?? (() => acquireResidentLock('poller')))()
  } catch (e) {
    console.error(`poller: 无法获取单实例锁：${lockErrorMessage(e)}`)
    process.exitCode = 1
    return
  }
  if (lock === null) {
    console.error(
      'poller: 已有实例在运行（同一数据库），拒绝启动第二个 poller；崩溃后锁会自动释放。',
    )
    process.exitCode = 1
    return
  }

  try {
    const runtime = await buildPollerRuntime({
      harness: harness.value,
      ...(model.value === undefined ? {} : { model: model.value }),
      modelRouting: routing,
      reviewRework: reviewRework.value,
      deps,
    })

    if (runtime.missingHosts.length > 0) {
      console.error(authHelpFor(runtime.missingHosts))
      process.exitCode = 1
      return
    }

    await runPollerForever(runtime.deps, {
      intervalMs: interval.value,
      concurrency: concurrency.value,
      ...(deps.signals === undefined ? {} : { signals: deps.signals }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    })
  } finally {
    await lock.release().catch(() => undefined)
    await (deps.closeDb ?? closePool)().catch(() => undefined)
  }
}
