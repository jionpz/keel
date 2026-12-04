/**
 * 常驻 poller 的轮询核心（任务 08-29-ingress-poller，issue #70 §2；
 * 扫描 / 驱动解耦见任务 11-06-poller-nonblocking）。
 *
 * 边界：本模块只做「扫描 + 调度」，是接入层，不参与状态机决策。
 *   - legacy 仓库通过注入的 `runIssue`（ingest + runTask），managed 仓库在预检通过后
 *     经 `deps.managed` 判重并由带 `input.managed` 的 `runIssue` 创建 managed workflow；
 *   - 不引入队列 / 并发框架：排不下的 issue 记为 `deferred`，下一轮重新扫描时再试 ——
 *     幂等来源始终是「每轮重扫 + feedback 唯一键」，内存队列会变成第二份待办状态；
 *   - 并发只做进程内节流；真正的并发事实仍由 claim 的 N3/N4 数据库守卫保证；
 *   - 不处理 wall-clock timer —— 那是 timer-worker 的职责（PRD R10）。
 *
 * 全部依赖可注入，所以轮询逻辑可以脱离数据库与 GitHub 单测。
 */

import type { Result } from '../contracts/errors.js'
import { gitAuthSecrets, readTokenFromEnv, redactSecrets } from '../fact/github-auth.js'
import { type IssueList, issueUrlFor } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { isTerminal, type TaskStatus } from '../shared/ids.js'
import {
  parseIssueNumber,
  type ReconcileDeps,
  type ReconcileStats,
  reconcileClosedIssues,
} from './reconcile.js'
import type { RedriveCandidate } from './redrive.js'

export const DEFAULT_INTERVAL_MS = 60_000

/**
 * 常驻驱动的并发上限缺省值 —— 与 N4 的全局 RUNNING 上限一致
 * （`src/control/concurrency/limits.ts` 的 `DEFAULT_MAX_RUNNING_RUNS`）。
 * 接入层不 import control 平面，所以这里是同一个数值的第二处声明；
 * CLI 接线时必须用全局常量校验 `--concurrency`，两处不得漂移
 * （`src/cli/poller.test.ts` 有一条数值相等的防漂移断言）。
 */
export const DEFAULT_DRIVE_CONCURRENCY = 3

/** 扫描所需的仓库元数据；`issue_label`、`issue_dependency_check` 与接入引擎配置均为每仓库各自配置 */
export interface RepoRow {
  readonly id: string
  readonly remote_url: string
  readonly default_branch: string
  readonly issue_label: string
  readonly issue_dependency_check?: 'on' | 'off'
  readonly issue_writeback?: 'off' | 'comment' | 'comment_and_close'
  readonly ingress_engine?: 'legacy' | 'managed'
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
  readonly issueWriteback?: 'off' | 'comment' | 'comment_and_close'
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
  readonly onRepoOpenIssuesScanned?: (
    repoId: string,
    openIssueNumbers: readonly number[],
  ) => Promise<void>
}

/** managed 仓库预检通过后传给轮询核心的只读配置 */
export interface ManagedIngressConfig {
  readonly routePackagePath: string
  readonly scopePaths: readonly string[]
}

/** 绑定 PR 未合并关闭时可触发新 workflow 的重驱动候选 */
export interface ManagedRedriveCandidate {
  readonly previousWorkflowId: string
  readonly previousStatus: 'PAUSED' | 'DONE'
  readonly prNumber: number
  readonly prUrl: string
}

export interface PollIssueInput {
  readonly issueUrl: string
  readonly repoId: string
  /** 该仓库自己的 label —— 必须透传，ingest 的 label 闸门用它 */
  readonly label: string
  /** 已确认可重驱动的前序候选；只在前序 Task 因 PR 未合并关闭时出现 */
  readonly redrive?: RedriveCandidate
  readonly observePrOnly?: boolean
  /** 非空时走 managed workflow 接入引擎，而不是 legacy task */
  readonly managed?: {
    readonly externalRef: string
    readonly issueNumber: number
    readonly remoteUrl: string
    readonly routePackagePath: string
    readonly scopePaths: readonly string[]
    readonly redrive?: ManagedRedriveCandidate
  }
}

export interface PollIssueOutcome {
  /** runIssue 是否新建了 task（false = 复用了已有 task） */
  readonly created: boolean
  /** 扫描到认领窗口内被新挂上前置依赖时返回未关闭前置数 */
  readonly openBlockers?: number
}

export interface PollerDeps {
  readonly maintain?: () => Promise<void>
  readonly listRepos: () => Promise<readonly RepoRow[]>
  readonly listIssues: (repo: RepoRow) => Promise<Result<IssueList>>
  /**
   * 按 external_ref（`owner/repo#n`）查 task 状态。
   * 返回 undefined = 还没有 task；终态判定由扫描用 TERMINAL_STATUSES 做。
   */
  readonly taskStatus: (externalRef: string) => Promise<TaskStatus | undefined>
  readonly runIssue: (input: PollIssueInput) => Promise<Result<PollIssueOutcome>>
  /** managed 引擎仓库的配置预检、已有 workflow/占用查重及 PR 未合并重驱动判定 */
  readonly managed?: {
    readonly preflight: (repo: RepoRow) => Promise<Result<ManagedIngressConfig>>
    readonly workflowStatus: (repoId: string, externalRef: string) => Promise<string | undefined>
    readonly redriveCandidate?: (
      repoId: string,
      externalRef: string,
    ) => Promise<ManagedRedriveCandidate | undefined>
  }
  /**
   * S-PR_OPEN 任务列表：即使 issue 已因合并关闭、不在 open issue 扫描结果里，
   * 也必须继续观察 PR 的最终状态。
   */
  readonly listPrOpenTasks?: () => Promise<readonly PrOpenTask[]>
  /** 最新 Task 是否满足「PR 未合并关闭」的重驱动条件 */
  readonly redriveCandidate?: (externalRef: string) => Promise<RedriveCandidate | undefined>
  /**
   * issue 关闭对账（issue #82）：每轮把已 ingest、非终态的任务与 issue 现状对齐。
   * issue 已被关闭时发 `Cancelled`（T-040），不让任务停在原状态等 TTL。
   */
  readonly reconcile: ReconcileDeps
  /** 可选接入可见性回调：poller 核心不直接写库/评论，由 CLI 注入控制平面实现 */
  readonly intakeVisibility?: PollerIntakeVisibilityHooks
  readonly now: () => string
  /** 单行结构化日志出口；实现方负责 JSON.stringify */
  readonly log: (line: Record<string, unknown>) => void
}

export interface ScanStats {
  /** 本轮查询的 repo 数 */
  readonly repos: number
  /** 本轮看到的 open issue 数（已排除 PR） */
  readonly scanned: number
  /** 已终态、直接跳过的数 */
  readonly skipped: number
  /** 因仍有未关闭前置依赖而跳过接单的 issue 数 */
  readonly blocked: number
  /** 本轮纳入观察的 S-PR_OPEN 任务数 */
  readonly prOpen: number
  /** repo 级可预期失败数 */
  readonly errors: number
  /** 任一仓库触到分页上限 */
  readonly truncated: boolean
}

export interface PrOpenTask {
  readonly taskId: string
  readonly externalRef: string
  readonly repoId: string
  readonly remoteUrl: string
  readonly observeOnly?: boolean
}

export interface PollStats extends ScanStats {
  /** 新建 task 数 */
  readonly ingested: number
  /** 驱动成功数（含新建 —— 新 issue 也会被驱动到当前可停处） */
  readonly driven: number
  /** 本轮 issue 关闭对账结果 */
  readonly reconcile: ReconcileStats
}

export interface PollRoundResult {
  readonly stats: PollStats
  /** 收到停止信号，本轮没有走完 */
  readonly stopped: boolean
}

/**
 * 驱动优先级：活跃工作推进（新建 / 阶段态 / S-NEW / S-RFC_READY / 重驱动）优先于
 * 外部等待关口态（S-PR_OPEN / S-HUMAN_REVIEW / S-NEED_CLARIFICATION），避免只读观察
 * 在同步分发循环里抢占并发槽位、饿死待开发单。
 */
export type DrivePriority = 'work' | 'wait'

const WAIT_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'S-PR_OPEN',
  'S-HUMAN_REVIEW',
  'S-NEED_CLARIFICATION',
])

export function drivePriorityForStatus(status: TaskStatus | undefined): DrivePriority {
  return status !== undefined && WAIT_STATUSES.has(status) ? 'wait' : 'work'
}

/**
 * 按优先级与最近调度轮次排序本轮待驱动列表（稳定排序）：
 *   1. 'work' 严格优先于 'wait'；
 *   2. 同优先级内，从未调度或最久未调度的 ref 优先，防止 >= concurrency 个等待态
 *      （如多张 S-PR_OPEN）或反复快失败的单永久饿死同桶后续任务；
 *   3. 其余保持扫描原顺序（老单优先）。
 */
export function orderDrivesForRound(
  drives: readonly DriveRequest[],
  lastScheduledRound: ReadonlyMap<string, number>,
): DriveRequest[] {
  return [...drives].sort((a, b) => {
    const pa = (a.priority ?? 'work') === 'work' ? 0 : 1
    const pb = (b.priority ?? 'work') === 'work' ? 0 : 1
    if (pa !== pb) return pa - pb
    const ra = lastScheduledRound.get(a.externalRef) ?? 0
    const rb = lastScheduledRound.get(b.externalRef) ?? 0
    return ra - rb
  })
}

/** 一次待驱动：`externalRef` 是调度器的去重键 */
export interface DriveRequest {
  readonly externalRef: string
  readonly input: PollIssueInput
  /** 调度优先级；省略按 'work' 处理，保持既有构造方兼容 */
  readonly priority?: DrivePriority
}

/** 将扫描阶段采集到的 issue 上下文弱绑定到 DriveRequest，不改变 DriveRequest 结构以保持契约与测试断言兼容。 */
const driveVisibilityContext = new WeakMap<DriveRequest, IntakeVisibilityIssueContext>()

export interface ScanRoundResult {
  readonly stats: ScanStats
  readonly drives: readonly DriveRequest[]
  /**
   * 本轮见过的 open issue（`owner/repo#n`）。
   *
   * 对账用它区分「issue 已关闭」与「只是被摘了 label」：没出现在这里的任务
   * 才需要回查 issue 现状，正常一轮零额外请求。
   */
  readonly openRefs: ReadonlySet<string>
  /** 收到停止信号，扫描没有走完 */
  readonly stopped: boolean
}

export interface PollOnceOptions {
  /** SIGTERM/SIGINT 后返回 true：不再收集 / 启动新 issue；已开始的驱动自然收尾 */
  readonly shouldStop?: () => boolean
}

/**
 * 扫描一轮：逐仓库列出 open issue，筛掉终态与轮内重复，**不驱动**。
 *
 * 单个 repo 的可预期失败只记 errors 并继续（PRD R11）；
 * 不可预期异常（编程错误 / 基础设施故障）照常抛出，不在这里吞掉。
 */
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
    prOpen: 0,
    errors: 0,
    truncated: false,
  }
  const workDrives: DriveRequest[] = []
  const waitDrives: DriveRequest[] = []
  let stopped = false

  if (!shouldStop()) await deps.maintain?.()
  const repos = await deps.listRepos()
  stats.repos = repos.length

  /**
   * 同一轮内已认领过的 external_ref。
   *
   * 仓库注册表的 `remote_url` 没有唯一索引（见 database-guidelines.md 的已知限制），
   * 两条 repo 行指向同一个 remote 时，同一个 issue 会在一轮里被看到两次。
   * R6 要求「不双跑」，所以按 external_ref 在本轮内去重。
   */
  const claimed = new Set<string>()

  for (const repo of repos) {
    if (shouldStop()) {
      stopped = true
      break
    }

    // remote 解析失败算该仓库本轮失败，不影响其它仓库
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

    let managedConfig: ManagedIngressConfig | undefined
    if ((repo.ingress_engine ?? 'legacy') === 'managed') {
      if (deps.managed === undefined) {
        stats.errors += 1
        deps.log({
          ts: deps.now(),
          event: 'repo_error',
          repo: slug,
          label: repo.issue_label,
          kind: 'CAPABILITY_UNSUPPORTED',
          detail: 'managed ingress 未接线',
        })
        continue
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
      managedConfig = preflight.value
    }

    const listed = await deps.listIssues(repo)
    if (!listed.ok) {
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

    stats.scanned += listed.value.issues.length
    if (listed.value.truncated) stats.truncated = true
    deps.log({
      ts: deps.now(),
      event: 'repo',
      repo: slug,
      label: repo.issue_label,
      scanned: listed.value.issues.length,
      truncated: listed.value.truncated,
    })

    const repoOpenIssueNumbers: number[] = []
    for (const issue of listed.value.issues) {
      if (shouldStop()) {
        stopped = true
        break
      }
      repoOpenIssueNumbers.push(issue.number)

      const externalRef = `${slug}#${issue.number}`
      const visibilityCtx: IntakeVisibilityIssueContext = {
        repoId: repo.id,
        remoteUrl: repo.remote_url,
        externalRef,
        issueNumber: issue.number,
        issueTitle: issue.title,
        ...(repo.issue_writeback === undefined ? {} : { issueWriteback: repo.issue_writeback }),
      }

      // 本轮内重复出现（重复 repo 行 / 分页重叠）：只认领一次
      if (claimed.has(externalRef)) continue
      claimed.add(externalRef)

      let status: TaskStatus | undefined
      let redrive: RedriveCandidate | undefined
      let managedRedrive: ManagedRedriveCandidate | undefined
      let isNewTask: boolean
      if (managedConfig !== undefined && deps.managed !== undefined) {
        const existingStatus = await deps.managed.workflowStatus(repo.id, externalRef)
        if (existingStatus !== undefined) {
          if (
            (existingStatus === 'PAUSED' || existingStatus === 'DONE') &&
            deps.managed.redriveCandidate !== undefined
          ) {
            managedRedrive = await deps.managed.redriveCandidate(repo.id, externalRef)
          }
          if (managedRedrive === undefined) {
            stats.skipped += 1
            await safeVisibility(deps, safeDetail, externalRef, () =>
              deps.intakeVisibility?.onAcceptedOrExisting?.(visibilityCtx),
            )
            continue
          }
        }
        isNewTask = true
      } else {
        // 终态 task 跳过；没有 task 或非终态都要驱动（PRD R5）。
        status = await deps.taskStatus(externalRef)
        if (status !== undefined && isTerminal(status)) {
          if (status === 'S-ABANDONED' && deps.redriveCandidate !== undefined) {
            redrive = await deps.redriveCandidate(externalRef)
          }
          if (redrive === undefined) {
            stats.skipped += 1
            await safeVisibility(deps, safeDetail, externalRef, () =>
              deps.intakeVisibility?.onAcceptedOrExisting?.(visibilityCtx),
            )
            continue
          }
        }
        isNewTask = status === undefined || redrive !== undefined
      }

      // 仅对尚未建单（或即将重驱动新建 Task）的 issue 检查前置依赖；已有非终态 Task 照常续驱。
      // 被阻塞的 open issue 仍保留在 claimed/openRefs 中，避免关闭对账额外回查。
      const openBlockers = issue.openBlockers ?? null
      if (
        isNewTask &&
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

      const priority: DrivePriority =
        managedConfig !== undefined || redrive !== undefined
          ? 'work'
          : drivePriorityForStatus(status)
      const driveReq: DriveRequest = {
        externalRef,
        priority,
        input: {
          issueUrl: issueUrlFor(parsed.value, issue.number),
          repoId: repo.id,
          label: repo.issue_label,
          ...(redrive === undefined ? {} : { redrive }),
          ...(managedConfig === undefined
            ? {}
            : {
                managed: {
                  externalRef,
                  issueNumber: issue.number,
                  remoteUrl: repo.remote_url,
                  routePackagePath: managedConfig.routePackagePath,
                  scopePaths: managedConfig.scopePaths,
                  ...(managedRedrive === undefined ? {} : { redrive: managedRedrive }),
                },
              }),
        },
      }
      driveVisibilityContext.set(driveReq, visibilityCtx)
      if (priority === 'wait') {
        waitDrives.push(driveReq)
      } else {
        workDrives.push(driveReq)
      }
    }

    if (!stopped) {
      await safeVisibility(deps, safeDetail, slug, () =>
        deps.intakeVisibility?.onRepoOpenIssuesScanned?.(repo.id, repoOpenIssueNumbers),
      )
    }

    if (stopped) break
  }

  // PR 收口独立于 open issue 扫描；合并触发 `Closes #n` 是正常路径。
  if (!stopped && deps.listPrOpenTasks !== undefined) {
    for (const task of await deps.listPrOpenTasks()) {
      if (shouldStop()) {
        stopped = true
        break
      }
      stats.prOpen += 1
      if (claimed.has(task.externalRef)) continue
      claimed.add(task.externalRef)

      const parsed = parseRemoteUrl(task.remoteUrl)
      const issueNumber = parseIssueNumber(task.externalRef)
      if (!parsed.ok || issueNumber === undefined) {
        stats.errors += 1
        deps.log({
          ts: deps.now(),
          event: 'pr_task_error',
          ref: safeDetail(task.externalRef),
          repo: safeDetail(task.remoteUrl),
          kind: parsed.ok ? 'PROTOCOL_ERROR' : parsed.error.kind,
          detail: parsed.ok ? 'external_ref 缺少 issue 编号' : safeDetail(parsed.error.detail),
        })
        continue
      }

      waitDrives.push({
        externalRef: task.externalRef,
        priority: 'wait',
        input: {
          issueUrl: issueUrlFor(parsed.value, issueNumber),
          repoId: task.repoId,
          label: '',
          ...(task.observeOnly === true ? { observePrOnly: true } : {}),
        },
      })
    }
  }

  return { stats, drives: [...workDrives, ...waitDrives], openRefs: claimed, stopped }
}

/**
 * 跑一轮：扫描后**顺序**驱动到各自可停处，返回聚合结果。
 *
 * 一次性语义保留给测试 / 脚本 / 诊断；常驻路径走 `scanOnce` + `createDriveScheduler`，
 * 不让最慢的 run 决定轮询节奏。
 */
export async function pollOnce(
  deps: PollerDeps,
  opts: PollOnceOptions = {},
): Promise<PollRoundResult> {
  const shouldStop = opts.shouldStop ?? (() => false)
  const safeDetail = createSafeDetail()

  const scan = await scanOnce(deps, opts)
  // 扫描被停止信号打断时不再发起对账请求：正在退出，不该继续打 GitHub
  const reconcile: ReconcileStats = scan.stopped
    ? { checked: 0, cancelled: 0, skipped: 0, errors: 0 }
    : await reconcileClosedIssues(deps.reconcile, scan.openRefs, { shouldStop })
  const stats = {
    ...scan.stats,
    ingested: 0,
    driven: 0,
    reconcile,
  }
  let stopped = scan.stopped

  for (const req of scan.drives) {
    if (shouldStop()) {
      stopped = true
      break
    }

    const driven = await deps.runIssue(req.input)
    const visCtx = driveVisibilityContext.get(req)
    if (!driven.ok) {
      stats.errors += 1
      deps.log({
        ts: deps.now(),
        event: 'issue_error',
        ref: req.externalRef,
        kind: driven.error.kind,
        detail: safeDetail(driven.error.detail),
      })
      if (visCtx !== undefined && driven.error.kind === 'PERMISSION_DENIED') {
        await safeVisibility(deps, safeDetail, req.externalRef, () =>
          deps.intakeVisibility?.onFilteredOut?.(visCtx, driven.error.detail),
        )
      }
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
  /** 尝试启动一次驱动；不排队，排不下就告诉调用方 */
  schedule(req: DriveRequest): ScheduleOutcome
  /** 当前在途驱动数 */
  readonly inFlight: number
  /** 等在途驱动全部收尾；集合为空时立即 resolve */
  drain(): Promise<void>
  /**
   * 取出并清空首个不可预期异常（没有则 undefined）。
   *
   * 用包装对象而不是直接返回 `unknown`：`throw undefined` / `Promise.reject()`
   * 也是合法（虽然糟糕）的抛出值，直接返回会让「没有 fatal」与「fatal 是 undefined」
   * 无法区分，从而被静默吞掉 —— R6 要求不可预期异常不被吞。
   */
  takeFatal(): DriveFatal | undefined
}

export interface DriveFatal {
  readonly value: unknown
}

export interface DriveSchedulerOptions {
  readonly concurrency: number
  /** SIGTERM / fatal 后返回 true：不再启动新驱动 */
  readonly shouldStop?: () => boolean
  /** 记录到首个不可预期异常时回调一次 —— 常驻循环用它立刻唤醒 sleep */
  readonly onFatal?: () => void
}

/**
 * 有界并发调度器：只做**进程内**节流，不读数据库。
 *
 * 真正的并发事实仍是 claim 时的 N3 乐观锁 + N4 全局上限 + 唯一索引；
 * 这里的作用是别把超过 N4 的驱动同时推上去 —— 那些只会在 claim 阶段
 * 变成可重试 CONFLICT 噪音。
 *
 * 不排队：本轮排不下的请求由调用方记为 `deferred`，下一轮重新扫描时再试。
 */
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
    inFlightRefs.add(req.externalRef)
    const run = async (): Promise<void> => {
      try {
        const driven = await deps.runIssue(req.input)
        const visCtx = driveVisibilityContext.get(req)
        if (!driven.ok) {
          // 可预期失败：只影响这一个 issue，不停止调度
          deps.log({
            ts: deps.now(),
            event: 'issue_error',
            ref: req.externalRef,
            kind: driven.error.kind,
            detail: safeDetail(driven.error.detail),
          })
          if (visCtx !== undefined && driven.error.kind === 'PERMISSION_DENIED') {
            await safeVisibility(deps, safeDetail, req.externalRef, () =>
              deps.intakeVisibility?.onFilteredOut?.(visCtx, driven.error.detail),
            )
          }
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
        // 编程错误 / 基础设施故障：只保留第一个，并请求停止调度
        if (!hasFatal) {
          hasFatal = true
          fatal = e
          opts.onFatal?.()
        }
      }
    }

    const task = run()
    running.add(task)
    // 完成后从在途集合摘掉：`externalRef` 决定下一次能否再次调度
    void task.finally(() => {
      inFlightRefs.delete(req.externalRef)
      running.delete(task)
    })
  }

  return {
    schedule(req) {
      if (shouldStop()) return 'stopped'
      if (inFlightRefs.has(req.externalRef)) return 'in_flight'
      if (inFlightRefs.size >= opts.concurrency) return 'at_capacity'
      start(req)
      return 'scheduled'
    },
    get inFlight() {
      return inFlightRefs.size
    },
    async drain() {
      // 正常情况下调用 drain 时已不再 schedule；循环兜住「drain 期间又加入」的边界。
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

/** 信号源抽象 —— 测试注入假实现，生产默认 process */
export interface PollerSignalSource {
  on(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void
  off(signal: 'SIGTERM' | 'SIGINT', handler: () => void): void
}

/**
 * 停止信号令牌 —— **订阅制**，不是「一个永不 resolve 的 promise」。
 *
 * 为什么不用 `const stopped = new Promise(...)` 那种写法：
 * 每轮 sleep 都往同一个 pending promise 上挂 `.then`，而那些 reaction 只有在
 * 该 promise **settle 时**才会被丢弃。本进程按设计 7×24 常驻、只在退出时才 settle，
 * 于是每轮泄漏一个闭包（含 timer 与 resolve），60s 一轮 ≈ 每天 1440 个、
 * 一年 50 万个，回收不了。常驻进程的「每轮挂一个监听」必须能主动反注册。
 *
 * 订阅者由 sleep 自己在结束（超时 / 被叫醒）时反注册，所以
 * `listenerCount` 在任何时刻都 ≤ 1；停止时一次性清空并叫醒所有等待者。
 */
export interface StopToken {
  readonly requested: boolean
  /** 当前未结算的订阅数 —— 用来断言「不随轮次增长」 */
  readonly listenerCount: number
  /** 订阅一次；返回反注册函数。已停止时不注册（调用方应先看 `requested`） */
  subscribe(listener: () => void): () => void
  /** 请求停止：只置位一次并清空订阅者，重复调用幂等 */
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

export interface RunPollerForeverOptions {
  readonly intervalMs?: number
  readonly signals?: PollerSignalSource
  /** 可被停止信号打断的 sleep；测试注入立即返回的实现 */
  readonly sleep?: (ms: number, stop: StopToken) => Promise<void>
  /** 注入停止令牌（测试观测订阅数）；省略则每轮循环自建一个 */
  readonly stopToken?: StopToken
  /** 同时在途的驱动上限；缺省见 DEFAULT_DRIVE_CONCURRENCY */
  readonly concurrency?: number
}

const processSignals: PollerSignalSource = {
  on: (signal, handler) => {
    process.on(signal, handler)
  },
  off: (signal, handler) => {
    process.off(signal, handler)
  },
}

/**
 * 常驻循环：每轮只扫描 + 调度，不等驱动完成 —— 轮询节奏与 run 时长解耦。
 *
 * SIGTERM / SIGINT 只保证：
 *   1. 不再调度新 issue；
 *   2. 所有在途驱动结束后退出（`drain()`）。
 *
 * **已知限制**（PRD Constraints 的 AC 调整）：正在执行的 run 没有外部取消接口，
 * 因此这里不 kill 它 —— 强杀会在库里留下 RUNNING run。硬取消留给后续任务。
 */
export async function runPollerForever(
  deps: PollerDeps,
  opts: RunPollerForeverOptions = {},
): Promise<void> {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const signals = opts.signals ?? processSignals
  const sleep = opts.sleep ?? interruptibleSleep
  const stop = opts.stopToken ?? createStopToken()

  const onSignal = (): void => {
    stop.request()
  }

  const scheduler = createDriveScheduler(deps, {
    concurrency: opts.concurrency ?? DEFAULT_DRIVE_CONCURRENCY,
    shouldStop: () => stop.requested,
    onFatal: onSignal,
  })

  // 进程内易失的调度公平性提示（重启归零，不保存任何待办状态，仍遵守不引入第二份待办状态的边界）：
  // 记录每个 ref 最近一次真正拿到槽位并启动驱动的轮次，用于同优先级桶内轮转。
  let round = 0
  const lastScheduledRound = new Map<string, number>()

  signals.on('SIGTERM', onSignal)
  signals.on('SIGINT', onSignal)
  try {
    while (!stop.requested) {
      round += 1
      const scan = await scanOnce(deps, { shouldStop: () => stop.requested })
      // 对账先于调度：已关闭 issue 的任务不该在本轮再被当作在办工作
      const reconcile: ReconcileStats = stop.requested
        ? { checked: 0, cancelled: 0, skipped: 0, errors: 0 }
        : await reconcileClosedIssues(deps.reconcile, scan.openRefs, {
            shouldStop: () => stop.requested,
          })

      const safeDetail = createSafeDetail()
      const concurrency = opts.concurrency ?? DEFAULT_DRIVE_CONCURRENCY
      let scheduled = 0
      let deferred = 0
      let skipped = scan.stats.skipped
      const orderedDrives = orderDrivesForRound(scan.drives, lastScheduledRound)
      const deferredVisibilities: { ctx: IntakeVisibilityIssueContext; activeCount: number }[] = []
      for (const req of orderedDrives) {
        if (stop.requested) break
        switch (scheduler.schedule(req)) {
          case 'scheduled':
            scheduled += 1
            lastScheduledRound.set(req.externalRef, round)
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
            // in_flight（跨轮去重）/ stopped：本轮没有产生新驱动
            skipped += 1
        }
      }
      for (const item of deferredVisibilities) {
        if (stop.requested) break
        await safeVisibility(deps, safeDetail, item.ctx.externalRef, () =>
          deps.intakeVisibility?.onQueuedCapacity?.(item.ctx, item.activeCount, concurrency),
        )
      }

      // 及时剪枝已离开本轮 drives 的 ref，防止 7×24 常驻下内存单调增长
      const activeRefs = new Set(scan.drives.map((req) => req.externalRef))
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
    signals.off('SIGTERM', onSignal)
    signals.off('SIGINT', onSignal)
    // 即使扫描 / 日志抛错，也不能留下未收尾的驱动 promise
    await scheduler.drain()
  }

  // fatal 要等在途驱动收尾后再抛出，且正常退出才打 stopped 行
  const fatal = scheduler.takeFatal()
  if (fatal !== undefined) throw fatal.value

  deps.log({ ts: deps.now(), event: 'poller', state: 'stopped' })
}

/**
 * 可被停止信号打断的等待。
 *
 * 两条必须成立的约定：
 *   - 必须 clearTimeout：否则收到 SIGTERM 后进程还要挂满一个 interval
 *     （缺省 60s）才退出，看起来像「不响应信号」；
 *   - 必须反注册：结束时（无论超时还是被叫醒）把订阅摘掉，
 *     否则 7×24 常驻进程的订阅数会随轮次线性增长。
 */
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

/**
 * 日志脱敏工厂：环境 token 走 `redactSecrets`，
 * remote URL 里内嵌的 userinfo（`https://user:token@host/...`）单独剥掉 ——
 * redactSecrets 只认「本进程已知的 token」，认不出别人写进 remote 的密码。
 *
 * 导出给 CLI 接线复用：issue 关闭对账的错误 detail 走同一个脱敏入口，
 * 不写第二份。
 */
export function createSafeDetail(): (detail: string) => string {
  const secrets = gitAuthSecrets(readTokenFromEnv())
  return (detail) => redactSecrets(stripUserinfo(detail), secrets)
}

/**
 * 剥掉 URL 里的 userinfo（`scheme://user:pass@host` → `scheme://***@host`）。
 *
 * 日志纪律要求 token 不出现在结构化日志里（PRD R8）。`redactSecrets` 只认识
 * 本进程环境里的 token；`repo.remote_url` 是用户注册时给的，可能自带
 * `https://user:token@host/...` 这种写法，不能指望它被环境 token 匹配到。
 */
/** 剥掉 URL 里的 userinfo（`scheme://user:pass@host` → `scheme://***@host`）。
 *
 * 日志纪律要求 token 不出现在结构化日志里（PRD R8）。`redactSecrets` 只认识
 * 本进程环境里的 token；`repo.remote_url` 是用户注册时给的，可能自带
 * `https://user:token@host/...` 这种写法，不能指望它被环境 token 匹配到。
 */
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
