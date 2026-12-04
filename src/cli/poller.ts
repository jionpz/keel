/**
 * keel poller —— 常驻接入自动化（任务 08-29-ingress-poller，issue #70 §2）。
 *
 * 这一层只做接线：参数校验、真实依赖（数据库 / GitHubProvider / runIssue）、
 * 单行 JSON 日志。轮询逻辑本身在 `src/ingress/poller.ts`，可脱离数据库单测。
 *
 * 刻意不提供 `--label`：label 的唯一事实源是 `repo.issue_label`，
 * 多项目可以用不同 label，全局开关无法表达且会与仓库配置漂移。
 */

import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { DEFAULT_MAX_RUNNING_RUNS } from '../control/concurrency/limits.js'
import {
  clearIssueIntakeStatus,
  pruneClosedOrUnlabeledIntakeStatuses,
  syncIssueIntakeVisibility,
} from '../control/intake-visibility.js'
import { collectIssueClarifications } from '../control/issue-clarification.js'
import { drainIssueWriteback } from '../control/issue-writeback.js'
import { syncManagedSpecSupplements } from '../control/managed/spec-supplement-sync.js'
import { type ModelRoutingSettings, preflightModelRouting } from '../execution/model-routing.js'
import { asRole, closePool } from '../fact/db.js'
import { resolveGitHubToken, type TokenResolver } from '../fact/github-auth.js'
import { GitHubProvider, type IssueList } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { acquireResidentLock, lockErrorMessage, type ResidentLock } from '../fact/resident-lock.js'
import { PR_BINDING_FILTER } from '../fact/task-pull-request.js'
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
  type PrOpenTask,
  type RepoRow,
  runPollerForever,
  type StopToken,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'
import { findRedriveCandidate, type RedriveCandidate } from '../ingress/redrive.js'
import { type TaskStatus, TERMINAL_STATUSES } from '../shared/ids.js'
import { parseReviewReworkConfig, type ReviewReworkConfig } from '../shared/review-config.js'
import { parseArgs } from './argv.js'
import { isBlockedByDependenciesError } from './ingest-issue.js'
import {
  cancelManagedIssueWorkflow,
  findManagedIssueWorkflowStatus,
  findManagedRedriveCandidate,
  loadIngestedManagedWorkflows,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'
import { runIssue } from './run-issue.js'
import {
  type CiMode,
  type HarnessId,
  parseCiMode,
  parseWallClock,
  readLivenessMode,
  readModelRoutingEnv,
  resolveHarness,
  resolveOptionalModel,
  warnWallClockOverride,
} from './run-task.js'
import { cleanupDriverIfNeeded, plainDriver } from './task-driver.js'

/** `--interval <ms>`：只接受正整数，非法值不静默回退缺省 60000 */
export function parseIntervalMs(raw: unknown): Result<number> {
  if (raw === undefined) return ok(DEFAULT_INTERVAL_MS)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return ok(raw)
  return err(
    makeError(
      'CAPABILITY_UNSUPPORTED',
      `--interval 只接受正整数毫秒（例如 60000），收到:${describeArg(raw)}。` +
        '非法值不会静默回退到 60000 —— 那会让人以为轮询间隔已经改过。',
    ),
  )
}

/**
 * `--concurrency <n>`：缺省取全局 RUNNING 上限。
 *
 * 超过上限不会让吞吐变好：claim 的 N4 检查会直接拒绝，只制造可重试 CONFLICT 噪音。
 * 所以这里在启动期就拒绝，而不是让常驻进程每轮刷错误。
 */
export function parseConcurrency(raw: unknown): Result<number> {
  if (raw === undefined) return ok(DEFAULT_MAX_RUNNING_RUNS)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    if (raw <= DEFAULT_MAX_RUNNING_RUNS) return ok(raw)
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `--concurrency 不能超过全局 RUNNING 上限 ${DEFAULT_MAX_RUNNING_RUNS}，收到:${describeArg(raw)}。` +
          `要同时跑更多任务，请先调整 N4 全局上限（${DEFAULT_MAX_RUNNING_RUNS}），` +
          '否则超出部分的 claim 只会得到可重试 CONFLICT。',
      ),
    )
  }
  return err(
    makeError(
      'CAPABILITY_UNSUPPORTED',
      `--concurrency 只接受 1-${DEFAULT_MAX_RUNNING_RUNS} 的整数，收到:${describeArg(raw)}。` +
        '非法值不会静默回退到全局上限 —— 那会让人以为并发已经改过。',
    ),
  )
}

function describeArg(raw: unknown): string {
  if (raw === true) return '（缺少数值）'
  return `「${String(raw)}」`
}

/** 所有已注册的 github repo —— poller 的扫描范围（PRD R3） */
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

/**
 * 按 external_ref 反查 task 状态。
 *
 * 去重的事实来源是 `feedback(source, external_ref)` 唯一键（PRD R6）；
 * 这里沿 feedback → task_feedback → task 读出状态，终态判定交给调用方。
 */
export async function findTaskStatusByExternalRef(
  externalRef: string,
): Promise<TaskStatus | undefined> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<{ status: TaskStatus }>(
      `SELECT t.status
       FROM feedback f
       JOIN task_feedback tf ON tf.feedback_id = f.id
       JOIN task t ON t.id = tf.task_id
       WHERE f.source = 'github' AND f.external_ref = $1
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 1`,
      [externalRef],
    )
    return r.rows[0]?.status
  })
}

/**
 * S-PR_OPEN 与已绑定 PR 的非终态 GitHub 任务。
 *
 * 这些任务不能只靠 open issue 扫描推进：`Closes #n` 生效后 issue 会自动关闭，
 * 而 PR 的 merged 事实仍需要被观察。
 */
export async function loadPrOpenGithubTasks(): Promise<readonly PrOpenTask[]> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<{
      task_id: string
      external_ref: string
      repo_id: string
      remote_url: string
      status: TaskStatus
    }>(
      `SELECT DISTINCT ON (t.id)
              t.id AS task_id, f.external_ref, r.id AS repo_id, r.remote_url, t.status
       FROM task t
       JOIN task_feedback tf ON tf.task_id=t.id
       JOIN feedback f ON f.id=tf.feedback_id
       JOIN repo r ON r.id=t.repo_id
       WHERE NOT (t.status = ANY($1::text[]))
         AND (t.status='S-PR_OPEN' OR EXISTS (
           SELECT 1 FROM event WHERE task_id=t.id AND ${PR_BINDING_FILTER}
         ))
         AND f.source='github'
         AND f.external_ref ~ '^[^#]+#[1-9][0-9]*$'
         AND r.provider='github'
       ORDER BY t.id, f.received_at`,
      [[...TERMINAL_STATUSES]],
    )
    return r.rows.map((row) => ({
      taskId: row.task_id,
      externalRef: row.external_ref,
      repoId: row.repo_id,
      remoteUrl: row.remote_url,
      ...(row.status === 'S-PR_OPEN' || row.status === 'S-REVISING' ? {} : { observeOnly: true }),
    }))
  })
}

export function redriveCandidateFor(externalRef: string): Promise<RedriveCandidate | undefined> {
  return findRedriveCandidate(externalRef)
}

/**
 * 已 ingest、非终态的 GitHub issue 任务 —— issue 关闭对账的输入。
 *
 * 只取注册在案的 github repo（与扫描范围一致）；终态用 `TERMINAL_STATUSES`
 * 而不是 SQL 里再抄一遍状态名，避免两处漂移。
 */
export async function loadIngestedGithubTasks(): Promise<readonly IngestedTask[]> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<{
      task_id: string
      status: TaskStatus
      external_ref: string
      remote_url: string
      has_bound_pr: boolean
    }>(
      `SELECT DISTINCT ON (t.id)
              t.id AS task_id, t.status, f.external_ref, r.remote_url,
              EXISTS (SELECT 1 FROM event WHERE task_id=t.id AND ${PR_BINDING_FILTER}) AS has_bound_pr
       FROM task t
       JOIN task_feedback tf ON tf.task_id = t.id
       JOIN feedback f ON f.id = tf.feedback_id
       JOIN repo r ON r.id = t.repo_id
       WHERE f.source = 'github'
         AND f.external_ref ~ '^[^#]+#[1-9][0-9]*$'
         AND r.provider = 'github'
         AND NOT (t.status = ANY($1::text[]))
       ORDER BY t.id`,
      [[...TERMINAL_STATUSES]],
    )
    return r.rows.map((row) => ({
      taskId: row.task_id,
      status: row.status,
      externalRef: row.external_ref,
      remoteUrl: row.remote_url,
      hasBoundPr: row.has_bound_pr,
    }))
  })
}

/**
 * 把「issue 已关闭」落成 T-040 的 `Cancelled`。
 *
 * 有工作树时注入真实 workspace —— T-040 的 CleanWorkspace 才会真的移除它；
 * 准备失败（仓库不可达等）**不阻断取消**：issue 关闭是外部事实，
 * 不被网络卡住。此时 CleanWorkspace 会如实记一条 `SideEffectIntent`，
 * 工作树留给运维手工清理。
 *
 * 刻意不解析 `KEEL_HUMAN_REVIEW_TTL_H`：T-040 只取消 timer、不武装 timer，
 * 传 `null`（关闭调度）不会改变任何行为，也不让一个无关的 env 挡住取消。
 */
export async function cancelClosedIssue(
  task: IngestedTask,
  issue: IssueState,
  now: string,
): Promise<Result<CancelOutcome>> {
  const driver = (await cleanupDriverIfNeeded(task.taskId, null)) ?? plainDriver(null)
  const advanced = await driver.advance(
    task.taskId,
    { type: 'Cancelled', reason: 'issue_closed', closed_at: issue.closedAt },
    now,
  )
  if (!advanced.ok) return advanced
  return ok({
    advanced: advanced.value.advanced,
    transitionId: advanced.value.transition_id,
    reason: advanced.value.reason,
  })
}

export interface PollerMainDeps {
  readonly listRepos?: () => Promise<readonly RepoRow[]>
  readonly listIssues?: (repo: RepoRow) => Promise<Result<IssueList>>
  readonly taskStatus?: (externalRef: string) => Promise<TaskStatus | undefined>
  readonly runIssue?: (input: PollIssueInput) => Promise<Result<PollIssueOutcome>>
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
  readonly listPrOpenTasks?: () => Promise<readonly PrOpenTask[]>
  readonly redriveCandidate?: (externalRef: string) => Promise<RedriveCandidate | undefined>
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
  readonly signals?: PollerSignalSource
  readonly sleep?: (ms: number, stop: StopToken) => Promise<void>
  /** 退出前关闭数据库连接池；测试用它断言「进程真的会退出」 */
  readonly closeDb?: () => Promise<void>
  /**
   * 测试注入：GitHub token 解析器。省略则 env → `gh auth token --hostname <host>`。
   * 启动期预检与 provider 都用它 —— 测试绝不依赖开发机的 gh 登录态。
   */
  readonly tokenResolver?: TokenResolver
  /**
   * 单实例锁；测试注入后不碰真实数据库锁。
   * 返回 `null` 表示同库已有 poller 在运行（明确的启动失败，不等待）。
   */
  readonly acquireLock?: () => Promise<ResidentLock | null>
  /** 测试注入：issue 关闭对账的三段依赖。省略则走真实数据库 / provider / driver */
  readonly listIngestedTasks?: () => Promise<readonly IngestedTask[]>
  readonly issueState?: (remoteUrl: string, issueNumber: number) => Promise<Result<IssueState>>
  readonly cancelTask?: (
    task: IngestedTask,
    issue: IssueState,
    now: string,
  ) => Promise<Result<CancelOutcome>>
  /** 注入统一 GitHubProvider（serve / 端到端测试复用同一假实现） */
  readonly provider?: GitHubProvider
  /** 可选覆盖接入可见性回调（省略时默认落库并通过 provider 原地同步评论） */
  readonly intakeVisibility?: PollerIntakeVisibilityHooks
  /** 测试注入：覆盖每轮维护 hook（drainIssueWriteback / clarifications / spec supplements） */
  readonly maintain?: () => Promise<void>
}

const HELP = `用法: keel poller [--interval <ms>] [--concurrency <n>] [--ci passed|failed|real]
                   [--model <id>] [--harness omp|claude|pi] [--wall-clock <秒>]

常驻扫描所有已注册 github repo 中带各自 issue_label 的 open issue，
按仓库 ingress_engine（legacy | managed）自动建单、执行关闭对账与重驱动，
并将待投递状态回写到 GitHub issue（SIGTERM / SIGINT 后不再认领新 issue）。
扫描节奏与单任务时长无关:一轮只负责扫描与调度,有界并发驱动。

选项:
  --interval <ms>      两轮之间的等待毫秒数(默认 ${DEFAULT_INTERVAL_MS});只接受正整数
  --concurrency <n>    同时在途的驱动数(默认 ${DEFAULT_MAX_RUNNING_RUNS},即全局 RUNNING 上限);
                       排不下的 issue 记为 deferred,下一轮重扫;只接受 1-${DEFAULT_MAX_RUNNING_RUNS} 的整数
  --ci passed|failed|real
                       缺省 real;real 需要 GitHub 凭据(KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login)
  --model <id>         也可设 KEEL_MODEL;未指定时不传 --model,由 harness 自己的配置决定
  --harness omp|claude|pi
                       缺省 omp,也可设 KEEL_HARNESS;非法值拒绝
  --wall-clock <秒>    显式覆盖 legacy-v01 stage 墙钟硬上限;缺省按 stage 策略(develop 12h);只接受正整数

环境变量:
  KEEL_MODEL_PROFILES_FILE 部署方 profile JSON;KEEL_MODEL_PROFILE 选择其中一个 profile
  KEEL_MODEL_ALLOWLIST 逗号分隔的允许模型;配置中出现的模型必须命中,
                      否则启动即失败(不会等每轮 ingest 写库后才在 run 上失败)
  KEEL_JSTACK_ROUTE_PACKAGE managed 仓库未设置 repo.route_package_path 时的全局 pr_ready / merged route 包路径回退
  KEEL_REVIEW_TRUSTED_REVIEWERS 外部 PR 审核可信作者名单（逗号分隔；默认空，为空时关闭外部审核返工）
  KEEL_REVIEW_HMAC_SECRET 外部 PR 审核标记的 HMAC-SHA256 共享密钥（默认空；配置后要求标记带合法 sig）
  KEEL_REVIEW_MAX_ROUNDS 每个 PR 外部审核返工轮数上限（默认 2）

label 从 repo.issue_label 读取,不提供 --label:每个仓库可以不同。
依赖检查开关从 repo.issue_dependency_check 读取,不提供 --issue-dependency-check。
仓库 ingress_engine=managed 时基于 remote_mirror 创建 managed workflow（需 local_path 与 pr_ready 或 merged route 包，并由 keel serve 持续推进至 PR_READY 或自动合并）。
timer-worker 负责 legacy 到期收割,poller 不处理 wall-clock timer。`

/** `--ci` 缺省 real；只写标志（解析成 true）不静默落到 real —— 那会悄悄打真实 GitHub */
function resolveCiFlag(raw: string | number | boolean | undefined): Result<CiMode> {
  if (raw === undefined) return parseCiMode('real')
  if (typeof raw !== 'string') {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        '--ci 需要 passed / failed / real。只写标志等同空白，拒绝静默回退缺省 real。',
      ),
    )
  }
  return parseCiMode(raw)
}

/**
 * 启动期预检：从已注册仓库的 remote 收集唯一 host，逐个确认有可用 token。
 *
 * - repos 为空 → 返回空集：没有可扫描的仓库，就不该因为缺凭据拒绝启动；
 * - remote 解析失败 → 跳过：它会在每轮扫描时被记为 `repo_error`，
 *   凭据预检不冒充 Git 语法校验；
 * - 空白 token 视为缺（`KEEL_GITHUB_TOKEN=''` 不得遮蔽 gh 登录态）。
 */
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

/** 缺凭据文案：列出 host，并给出两条可执行修复命令（不打印任何 token 片段） */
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
  readonly ci: CiMode
  readonly harness: HarnessId
  readonly model?: string
  readonly modelRouting?: ModelRoutingSettings
  readonly wallClockS?: number
  readonly reviewRework?: ReviewReworkConfig
  readonly deps?: PollerMainDeps
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
}

export interface BuiltPollerRuntime {
  readonly deps: PollerDeps
  readonly missingHosts: readonly string[]
}

/**
 * 构造 poller 的真实依赖，并做启动前凭据预检。
 *
 * `poller` CLI 与统一 `serve` 共用这一入口，避免两套 provider / 对账接线漂移。
 * 预检只解析主机与 token 是否存在，不发起 GitHub 请求。
 */
export async function buildPollerRuntime(
  options: BuildPollerRuntimeOptions,
): Promise<BuiltPollerRuntime> {
  const reviewRework =
    options.reviewRework !== undefined
      ? options.reviewRework
      : (() => {
          const parsed = parseReviewReworkConfig(process.env)
          if (!parsed.ok) throw new Error(parsed.error.detail)
          return parsed.value
        })()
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
        await collectIssueClarifications(provider, now())
        await syncManagedSpecSupplements(provider, now())
      }),
    listRepos,
    listIssues:
      deps.listIssues ?? ((repo) => provider.listOpenIssues(repo.remote_url, repo.issue_label)),
    taskStatus: deps.taskStatus ?? findTaskStatusByExternalRef,
    managed: {
      preflight: deps.managedPreflight ?? ((repo) => managedIngressPreflight(repo)),
      workflowStatus: deps.managedWorkflowStatus ?? findManagedIssueWorkflowStatus,
      redriveCandidate:
        deps.managedRedriveCandidate ??
        ((repoId, ref) => findManagedRedriveCandidate(repoId, ref, { gateway: provider })),
    },
    runIssue: async (input) => {
      if (input.managed !== undefined) {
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
      }
      if (deps.runIssue !== undefined) return deps.runIssue(input)
      const result = await runIssue({
        issueUrl: input.issueUrl,
        label: input.label,
        repoId: input.repoId,
        ci: options.ci,
        harness: options.harness,
        reviewRework,
        ...(deps.tokenResolver === undefined ? {} : { tokenResolver: deps.tokenResolver }),
        ...(input.redrive === undefined ? {} : { redrive: true }),
        ...(input.observePrOnly === true && options.ci === 'real' ? { observePrOnly: true } : {}),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.modelRouting === undefined ? {} : { modelRouting: options.modelRouting }),
        ...(options.wallClockS === undefined ? {} : { wallClockS: options.wallClockS }),
      })
      // 扫描放行到认领之间刚被挂上前置依赖时，按阻塞跳过而非 issue_error 告警
      if (!result.ok && isBlockedByDependenciesError(result.error)) {
        return ok({ created: false, openBlockers: result.error.openBlockers })
      }
      return result
    },
    listPrOpenTasks: deps.listPrOpenTasks ?? loadPrOpenGithubTasks,
    redriveCandidate: deps.redriveCandidate ?? redriveCandidateFor,
    now,
    log,
    reconcile: {
      listIngestedTasks:
        deps.listIngestedTasks ??
        (async () => [
          ...(await loadIngestedGithubTasks()),
          ...(await loadIngestedManagedWorkflows()),
        ]),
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
          if (task.engine === 'managed') {
            const res = await cancelManagedIssueWorkflow(task, issue, roundNow)
            if (res.ok && res.value.advanced) {
              await drainIssueWriteback(provider, roundNow)
            }
            return res
          }
          return cancelClosedIssue(task, issue, roundNow)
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

  // 从 run-issue 迁移过来的用户很容易顺手带上 --label。静默忽略它，用户会以为
  // 「只扫这个 label」，实际却按各仓库的 issue_label 扫描 —— 这是最坏的失败方式。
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
  // 常驻进程启动时就校验：非法模式不能让它在每轮认领后才失败
  const mode = readLivenessMode('poller')
  if (mode === undefined) return
  // 模型路由的拼写错误同理：常驻期间不能每轮都绕过 profile 静默跑
  const routing = readModelRoutingEnv('poller')
  if (routing === undefined) return

  const ci = resolveCiFlag(flags.ci)
  if (!ci.ok) {
    console.error(`poller: ${ci.error.detail}`)
    process.exitCode = 1
    return
  }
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
  // allowlist 必须覆盖 profile 下所有可能 spawn 的模型：常驻进程不能等每轮
  // runIssue 的 ingest 写完之后才在第一个 run 上失败。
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
  const wallClock = parseWallClock(flags['wall-clock'])
  if (!wallClock.ok) {
    console.error(`poller: ${wallClock.error.detail}`)
    process.exitCode = 1
    return
  }
  if (wallClock.value !== undefined) warnWallClockOverride('poller', wallClock.value, mode)
  const reviewRework = parseReviewReworkConfig(process.env)
  if (!reviewRework.ok) {
    console.error(`poller: ${reviewRework.error.detail}`)
    process.exitCode = 1
    return
  }

  // 单实例约束先于任何数据库读取：第二个 poller 不应该先把 repo 列一遍、
  // 解析一次 token 再退出。拿不到锁是明确的启动失败，不是等待或静默跳过。
  // 锁是会话级的：正常退出显式释放，kill -9 / 掉电由 PostgreSQL 自动释放。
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
      'poller: 已有实例在运行（同一数据库），拒绝启动第二个 poller。' +
        'poller 与 timer-worker 各自独立；崩溃后锁会自动释放，无需手工清理。',
    )
    process.exitCode = 1
    return
  }

  // 取到锁之后的一切都必须在 try/finally 之内：专用锁连接会一直占着事件循环，
  // 一旦这里抛错而没走到 release，进程既不退出也永远占着锁。
  try {
    // 列出 issue 必须有凭据（provider 在无 token 时直接 AUTH_FAILED）。
    // 预检放在第一轮扫描之前：常驻进程不能「每轮每个仓库一条 AUTH_FAILED」地空转。
    // host 从已注册仓库的 remote 推导 —— GHES 部署要按自己的 host 取登录态。
    const runtime = await buildPollerRuntime({
      ci: ci.value,
      harness: harness.value,
      ...(model.value === undefined ? {} : { model: model.value }),
      modelRouting: routing,
      ...(wallClock.value === undefined ? {} : { wallClockS: wallClock.value }),
      reviewRework: reviewRework.value,
      deps,
    })

    // 启动期预检先于第一轮扫描；repos 为空时不需要任何 token。
    // 预检读一次仓库列表，循环内仍走 live `listRepos` —— 新注册的仓库照常生效。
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
    // 释放顺序：先放锁，再关连接池。锁失败不改变退出结果；
    // 用 catch 兜底也保证「锁释放抛错」不会跳过 closeDb。
    await lock.release().catch(() => undefined)
    // 常驻循环结束后**必须**收掉连接池：`pg` 的 idle client 默认保持 socket，
    // 不关池的话 main() 返回后事件循环仍有句柄，进程不会退出 ——
    // 表现就是「SIGTERM 之后不再干活了，但进程还挂着」。
    await (deps.closeDb ?? closePool)().catch(() => undefined)
  }
}
