import { readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { IssueCommentPage } from '../contracts/issue-gateway.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import {
  classifyOpenBlockingIssues,
  clearIssueIntakeStatus,
  clearIssueIntakeStatusesBatch,
  type IntakeVisibilityStatus,
  listActiveManagedWorkflowIssueNumbers,
  pruneClosedOrUnlabeledIntakeStatuses,
  readRepoIssueLabel,
  recordIssueIntakeStatus,
} from '../control/intake-visibility.js'
import { readRepoAutonomyCapabilitiesInTx } from '../control/managed/autonomy-runtime.js'
import { observeBoundPullRequest } from '../control/managed/check-reconcile.js'
import { listCheckEvidence, type ManagedCheckTargetRecord } from '../control/managed/check-store.js'
import { resolveEffectiveRoutePackageSource } from '../control/managed/default-route-package.js'
import { findLiveOpenOrMergedPrsForExternalIssue } from '../control/managed/pr-reality-reconciler.js'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import {
  recordIntakeSpecSupplements,
  recordIntakeSpecSyncState,
  selectTrustedIntakeSupplements,
} from '../control/managed/spec-supplement-sync.js'
import { cancelManagedWorkflow } from '../control/managed/workflow-control.js'
import { createManagedWorkflow } from '../control/managed/workflow-runtime.js'
import {
  loadKnownBotCommentIds,
  normalizeTrustedSpecAuthors,
  sanitizeIssueBodyForSpec,
} from '../control/trusted-comments.js'
import { asRole } from '../fact/db.js'
import type { TokenResolver } from '../fact/github-auth.js'
import {
  GitHubProvider,
  type IssueInfo,
  type IssueLifecycleEventList,
  type IssueList,
  type ListedIssue,
} from '../fact/github-provider.js'
import { resolveKeelHome } from '../fact/project-root.js'
import {
  createSafeDetail,
  type IntakeVisibilityIssueContext,
  type InterruptedIssueContinuation,
  type ManagedIngressConfig,
  type PollerDeps,
  type PollerIntakeVisibilityHooks,
  type PollerListIssuesOptions,
  type PollerSourceReconcileInput,
  type PollerSourceReconcileResult,
  type PollIssueInput,
  type PollIssueOutcome,
  type RepoRow,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'
import { sha256Text } from '../shared/canonical-json.js'

const MAX_ROUTE_PACKAGE_BYTES = 2 * 1024 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 将可能尚未创建的路径按最深已存在祖先做 realpath 归一化，避免符号链接影响包含判断。 */
async function resolvePathForContainment(targetPath: string): Promise<string> {
  const normalized = resolve(targetPath)
  const suffix: string[] = []
  let probe = normalized
  for (;;) {
    try {
      const real = await realpath(probe)
      return suffix.length === 0 ? real : join(real, ...suffix)
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return normalized
      suffix.unshift(basename(probe))
      probe = parent
    }
  }
}

async function isPathInsideRepo(candidatePath: string, repoRealPath: string): Promise<boolean> {
  const resolvedCandidate = await resolvePathForContainment(candidatePath)
  const rel = relative(repoRealPath, resolvedCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 解析并校验 managed workflow 默认 `worktree_root`。
 *
 * 保持「managed 工作区必须位于绑定仓库工作树之外」的隔离约束：
 * - 若显式设置了 `KEEL_HOME` 且推导路径位于绑定仓库内，则立即返回 `WORKSPACE_ERROR`；
 * - 若未设置 `KEEL_HOME`（例如在已注册仓库根目录直接启动 serve/poller），
 *   当默认 `<repo>/.keel` 落入仓库工作树内时，自动回退到仓库外状态目录
 *   （`$XDG_STATE_HOME/keel/workflows/<repoId>` 或 `~/.local/state/keel/workflows/<repoId>`）。
 */
export async function resolveManagedWorktreeRoot(
  repoId: string,
  repoRealPath: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<Result<string>> {
  const explicitHome = env.KEEL_HOME?.trim()
  if (explicitHome !== undefined && explicitHome !== '') {
    const candidate = join(resolveKeelHome(env, cwd), 'workflows', repoId)
    if (await isPathInsideRepo(candidate, repoRealPath)) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `KEEL_HOME (${explicitHome}) 推导的 managed worktree_root (${candidate}) 位于绑定仓库工作树内；请将 KEEL_HOME 设为仓库外的绝对路径（例如 ~/.local/state/keel）后重启服务`,
        ),
      )
    }
    return ok(candidate)
  }

  const defaultCandidate = join(resolveKeelHome(env, cwd), 'workflows', repoId)
  if (!(await isPathInsideRepo(defaultCandidate, repoRealPath))) {
    return ok(defaultCandidate)
  }

  const xdgState = env.XDG_STATE_HOME?.trim()
  const fallbackHome =
    xdgState !== undefined && xdgState !== '' && isAbsolute(xdgState)
      ? join(xdgState, 'keel')
      : join(homedir(), '.local', 'state', 'keel')
  const fallbackCandidate = join(fallbackHome, 'workflows', repoId)
  if (await isPathInsideRepo(fallbackCandidate, repoRealPath)) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `默认与回退 managed worktree_root (${fallbackCandidate}) 均位于绑定仓库工作树内；请显式设置指向仓库外绝对路径的 KEEL_HOME 后重启服务`,
      ),
    )
  }
  return ok(fallbackCandidate)
}

/**
 * managed 引擎仓库的接入前预检。
 *
 * 依次校验：
 *   1. `local_path` 已绑定且本地目录可用；
 *   2. 按 `repo.route_package_path > KEEL_JSTACK_ROUTE_PACKAGE > 内置默认包` 解析路线包路径；
 *   3. route 包文件 ≤ 2 MiB、为合法 JSON 且通过 `validateRoutePackage`（显式配置损坏时 fail-closed，不回退默认包）；
 *   4. `completion_target` 为 `'pr_ready'` 或 `'merged'`；
 *   5. `worktree_root` 位于绑定仓库工作树之外（在仓内直接启动且未设 `KEEL_HOME` 时自动回退到外部状态目录）。
 */
export async function managedIngressPreflight(
  repo: RepoRow,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<Result<ManagedIngressConfig>> {
  if (
    repo.local_path === undefined ||
    repo.local_path === null ||
    !repo.local_path.startsWith('/')
  ) {
    return err(
      makeError('WORKSPACE_ERROR', 'managed ingress 需要 register-repo --local-path 绑定本地仓库'),
    )
  }
  let repoRealPath: string
  try {
    repoRealPath = await realpath(repo.local_path)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'repo.local_path 不可用'))
  }

  const routePackagePath = resolveEffectiveRoutePackageSource(repo.route_package_path, env).path

  let raw: unknown
  try {
    const bytes = await readFile(routePackagePath)
    if (bytes.length > MAX_ROUTE_PACKAGE_BYTES) {
      return err(makeError('SCHEMA_VIOLATION', 'route 包超过 2MiB'))
    }
    raw = JSON.parse(bytes.toString('utf8'))
  } catch {
    return err(makeError('SCHEMA_VIOLATION', 'route 包不存在或不是合法 JSON'))
  }

  const validated = validateRoutePackage(raw)
  if (!validated.ok) return validated

  const target = validated.value.package.completion_target
  if (target !== 'pr_ready' && target !== 'merged') {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        'managed ingress 需要 completion_target=pr_ready 或 merged 的 route 包',
      ),
    )
  }

  const worktreeRoot = await resolveManagedWorktreeRoot(repo.id, repoRealPath, env, cwd)
  if (!worktreeRoot.ok) return worktreeRoot

  return ok({
    routePackagePath,
    scopePaths: repo.default_scope_paths ?? ['*'],
    worktreeRoot: worktreeRoot.value,
  })
}

/**
 * 查询同一 issue 在 managed 引擎下的既有持有状态。
 *
 * 只要存在任何历史或活跃的 `managed_workflow` 或 `ACTIVE` 的 `managed_issue_claim`，
 * 均返回非空状态字串供 poller 跳过建单。
 */
export async function findManagedIssueWorkflowStatus(
  repoId: string,
  externalRef: string,
): Promise<string | undefined> {
  return asRole('keel_control', async (c) => {
    const workflow = await c.query<{ status: string }>(
      `SELECT status FROM managed_workflow
       WHERE repo_id=$1 AND external_issue=$2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [repoId, externalRef],
    )
    if (workflow.rows[0] !== undefined) return workflow.rows[0].status

    const claim = await c.query(
      `SELECT 1 FROM managed_issue_claim
       WHERE repo_id=$1 AND issue_ref=$2 AND status='ACTIVE'
       LIMIT 1`,
      [repoId, externalRef],
    )
    if (claim.rowCount === 1) return 'CLAIMED'
    return undefined
  })
}

/**
 * 按仓库单事务批量查询一批 Issue 的最新工作流或活动占用状态，供 poller 筛选去重；
 * 仅用于快速筛选，实际建单仍由 `createManagedWorkflow` 在事务内复核唯一占用、标签、依赖与授权。
 */
export async function findManagedIssueWorkflowStatuses(
  repoId: string,
  externalRefs: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const uniqueRefs = [...new Set(externalRefs)]
  if (uniqueRefs.length === 0) return new Map()
  return asRole('keel_control', async (c) => {
    const rows = await c.query<{ external_issue: string; status: string }>(
      `WITH latest AS (
         SELECT DISTINCT ON (external_issue) external_issue, status
         FROM managed_workflow
         WHERE repo_id = $1 AND external_issue = ANY($2::text[])
         ORDER BY external_issue, created_at DESC, id DESC
       )
       SELECT external_issue, status FROM latest
       UNION ALL
       SELECT issue_ref AS external_issue, 'CLAIMED' AS status
       FROM managed_issue_claim
       WHERE repo_id = $1
         AND status = 'ACTIVE'
         AND issue_ref = ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM latest WHERE latest.external_issue = managed_issue_claim.issue_ref
         )`,
      [repoId, uniqueRefs],
    )
    return new Map(rows.rows.map((row) => [row.external_issue, row.status]))
  })
}

/**
 * 列出需要参与 issue 关闭对账的非终态 managed workflow。
 *
 * 已绑定 PR（当前已有 `managed_check_target`）会在 `reconcileClosedIssues` 中由
 * `hasBoundPr` 放行跳过，交由 PR 合并/关闭事实收口。
 */
export async function loadIngestedManagedWorkflows(): Promise<readonly IngestedTask[]> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<{
      id: string
      status: ManagedWorkflowStatus
      external_issue: string
      remote_url: string
      has_bound_pr: boolean
    }>(
      `SELECT w.id, w.status, w.external_issue, r.remote_url,
              EXISTS (
                SELECT 1 FROM managed_check_target t
                JOIN managed_workflow_node n ON n.ticket_task_id = t.task_id
                WHERE n.workflow_id = w.id
              ) AS has_bound_pr
       FROM managed_workflow w
       JOIN repo r ON r.id = w.repo_id
       WHERE r.provider = 'github'
         AND w.external_issue ~ '^[^#]+#[1-9][0-9]*$'
         AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
       ORDER BY w.created_at, w.id`,
    )
    return r.rows.map((row) => ({
      taskId: row.id,
      status: row.status,
      externalRef: row.external_issue,
      remoteUrl: row.remote_url,
      hasBoundPr: row.has_bound_pr,
      engine: 'managed' as const,
    }))
  })
}

/** 对外部已关闭且未绑定 PR 的 managed workflow 执行安全取消，冲突时交由下轮重试。 */
export async function cancelManagedIssueWorkflow(
  task: IngestedTask,
  issue: IssueState,
  now: string,
): Promise<Result<CancelOutcome>> {
  const row = await asRole('keel_control', (c) =>
    c.query<{ current_graph_version: number }>(
      'SELECT current_graph_version FROM managed_workflow WHERE id=$1',
      [task.taskId],
    ),
  )
  const gv = row.rows[0]?.current_graph_version
  if (gv === undefined) {
    return err(makeError('NOT_FOUND', '找不到 managed workflow'))
  }
  const cancelled = await cancelManagedWorkflow(
    task.taskId,
    gv,
    `GitHub issue 已关闭（closed_at=${issue.closedAt ?? 'unknown'}）`,
    now,
    { automated: true },
  )
  if (!cancelled.ok) {
    if (cancelled.error.kind === 'CONFLICT') {
      return ok({ advanced: false, transitionId: null, reason: cancelled.error.detail })
    }
    return cancelled
  }
  return ok({ advanced: true, transitionId: 'ManagedWorkflowCancelled', reason: null })
}

/**
 * 判定最新工作流为终态 `DONE` 的 open issue 是否在完结后确系被重新打开（Reopen）（#721-4）：
 * - 普通从未关闭过的 `DONE` open issue（如 `pr_ready` / `comment` 回写完结后原单本就保持 `OPEN`）必须返回 `false` 防止死循环；
 * - 必须无任何非终态工作流且无远端仍处于 `open` 的历史绑定 PR；
 * - 必须满足以下两类零误报证据之一：
 *   1. 证据 A：`issue_delivery` 中存在该最新 `DONE` 工作流 `w.id` 已成功投递的关单记录（`close_reason IS NOT NULL AND delivered_at IS NOT NULL`），而当前该单在 GitHub 为 `open`；
 *   2. 证据 B：`issue.stateReason === 'reopened'`，且按需核查 `listIssueLifecycleEvents` 最新一条 `reopened` 事件发生时间严格晚于 `w.updated_at`。
 */
export async function shouldRedriveReopenedDoneIssue(
  input: {
    readonly repo: RepoRow
    readonly externalRef: string
    readonly issue: ListedIssue
  },
  deps: {
    readonly pullRequestStates: PullRequestStateGateway
    readonly listIssueLifecycleEvents: (
      remoteUrl: string,
      issueNumber: number,
    ) => Promise<Result<IssueLifecycleEventList>>
  },
): Promise<boolean> {
  const dbSnapshot = await asRole('keel_control', async (c) => {
    const hasNonTerminal =
      (
        await c.query(
          `SELECT 1 FROM managed_workflow
           WHERE repo_id = $1
             AND external_issue = $2
             AND status NOT IN ('DONE', 'FAILED', 'CANCELLED')
           LIMIT 1`,
          [input.repo.id, input.externalRef],
        )
      ).rowCount !== 0
    if (hasNonTerminal) return null

    const latest = (
      await c.query<{
        id: string
        status: ManagedWorkflowStatus
        updated_at: string
        had_delivered_close: boolean
      }>(
        `SELECT w.id,
                w.status,
                w.updated_at::text AS updated_at,
                EXISTS (
                  SELECT 1 FROM issue_delivery d
                  WHERE d.managed_workflow_id = w.id
                    AND d.close_reason IS NOT NULL
                    AND d.delivered_at IS NOT NULL
                ) AS had_delivered_close
         FROM managed_workflow w
         WHERE w.repo_id = $1
           AND w.external_issue = $2
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT 1`,
        [input.repo.id, input.externalRef],
      )
    ).rows[0]
    if (latest === undefined || latest.status !== 'DONE') return null
    return latest
  })
  if (dbSnapshot === null) return false

  let verifiedReopenedAfterDone = dbSnapshot.had_delivered_close
  if (!verifiedReopenedAfterDone) {
    if (input.issue.stateReason !== 'reopened') {
      return false
    }
    const wfUpdatedMs = Date.parse(dbSnapshot.updated_at)
    if (!Number.isFinite(wfUpdatedMs)) return false
    const lifecycle = await deps.listIssueLifecycleEvents(input.repo.remote_url, input.issue.number)
    if (!lifecycle.ok) return false
    let latestReopenedMs = Number.NEGATIVE_INFINITY
    for (const ev of lifecycle.value.events) {
      if (ev.event !== 'reopened') continue
      const ts = Date.parse(ev.createdAt)
      if (Number.isFinite(ts) && ts > latestReopenedMs) {
        latestReopenedMs = ts
      }
    }
    if (!Number.isFinite(latestReopenedMs) || !(latestReopenedMs > wfUpdatedMs)) {
      return false
    }
    verifiedReopenedAfterDone = true
  }

  const livePrs = await findLiveOpenOrMergedPrsForExternalIssue({
    repoId: input.repo.id,
    remoteUrl: input.repo.remote_url,
    externalIssue: input.externalRef,
    pullRequestStates: deps.pullRequestStates,
  })
  if (!livePrs.ok) return false
  if (livePrs.value.some((entry) => entry.liveState === 'open')) {
    return false
  }
  return true
}

/** 历史台账已有的接续标记。不会以新发现的 PR 关闭创建重驱动。 */
export const MANAGED_REDRIVE_CANCEL_MARKER = '未合并关闭，重驱动新 workflow'

/** 只补齐确定已开始的接续：必须同时有自动取消事件、同一来源和未合并关闭的 PR。 */
export async function findInterruptedIssueContinuation(
  repoId: string,
  externalRef: string,
  deps: {
    readonly gateway: PullRequestStateGateway
    readonly listBoundTargets?: (
      workflowId: string,
      graphVersion: number,
    ) => Promise<readonly ManagedCheckTargetRecord[]>
  },
): Promise<InterruptedIssueContinuation | undefined> {
  const wf = await asRole('keel_control', async (c) => {
    const r = await c.query<{
      id: string
      status: ManagedWorkflowStatus
      current_graph_version: number
      last_error: string | null
      cancellation: { readonly automated?: boolean; readonly reason?: string } | null
    }>(
      `SELECT w.id, w.status, w.current_graph_version, w.last_error,
              (SELECT event.payload FROM managed_workflow_event event
               WHERE event.workflow_id=w.id AND event.type='ManagedWorkflowCancelled'
               ORDER BY event.seq DESC LIMIT 1) AS cancellation
       FROM managed_workflow w
       WHERE w.repo_id=$1 AND w.external_issue=$2
       ORDER BY w.created_at DESC, w.id DESC
       LIMIT 1`,
      [repoId, externalRef],
    )
    return r.rows[0]
  })
  const reason = wf?.cancellation?.reason
  if (
    wf?.status !== 'CANCELLED' ||
    wf.cancellation?.automated !== true ||
    typeof reason !== 'string' ||
    !reason.endsWith(MANAGED_REDRIVE_CANCEL_MARKER) ||
    wf.last_error !== `CANCELLED: ${reason}`
  ) {
    return undefined
  }

  const listTargets =
    deps.listBoundTargets ??
    (async (workflowId, graphVersion) => {
      const nodes = await asRole('keel_control', (c) =>
        c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node
           WHERE workflow_id=$1 AND graph_version=$2 AND ticket_task_id IS NOT NULL
           ORDER BY node_key`,
          [workflowId, graphVersion],
        ),
      )
      const out: ManagedCheckTargetRecord[] = []
      for (const row of nodes.rows) {
        for (const view of await listCheckEvidence({ taskId: row.ticket_task_id })) {
          out.push(view.target)
        }
      }
      return out
    })

  const targets = await listTargets(wf.id, wf.current_graph_version)
  const first = targets[0]
  if (first === undefined) return undefined

  for (const target of targets) {
    const observed = await observeBoundPullRequest(target, deps.gateway, {
      allowMergedHeadMismatch: true,
    })
    if (!observed.ok || observed.value.disposition !== 'CLOSED_UNMERGED') {
      return undefined
    }
  }

  return {
    previousWorkflowId: wf.id,
    prNumber: first.pr_number,
    prUrl: first.pr_url,
  }
}

/**
 * 从 GitHub 读取 issue 详情并在受控镜像基线上创建 `remote_mirror` managed workflow。
 *
 * 若前序 workflow 已持久化取消且明确正在接续，补齐下一工作流，不重新取消旧工作；
 * 并发冲突或已被占用（`CONFLICT`）视为已认领，`created: false` 返回而不触发 `issue_error`。
 */
export async function runManagedIssue(
  input: PollIssueInput,
  deps: {
    getIssue(remoteUrl: string, n: number): Promise<Result<IssueInfo>>
    listIssueComments?(remoteUrl: string, n: number): Promise<Result<IssueCommentPage>>
    readonly now?: () => string
  },
): Promise<Result<PollIssueOutcome>> {
  const m = input.managed
  if (m === undefined) {
    return err(makeError('PROTOCOL_ERROR', '缺少 managed ingress 参数'))
  }

  const issue = await deps.getIssue(m.remoteUrl, m.issueNumber)
  if (!issue.ok) return issue
  const now = (deps.now ?? (() => new Date().toISOString()))()
  const trimmedLabel = input.label.trim()
  if (issue.value.state === 'closed') return ok({ created: false })
  if (!m.operatorRedrive && trimmedLabel !== '' && !issue.value.labels.includes(trimmedLabel)) {
    return ok({ created: false })
  }

  if (UUID_RE.test(input.repoId)) {
    const depCheckRow = await asRole('keel_control', async (c) => {
      const r = await c.query<{ issue_dependency_check: string }>(
        'SELECT issue_dependency_check FROM repo WHERE id = $1 LIMIT 1',
        [input.repoId],
      )
      return r.rows[0]
    }).catch(() => undefined)
    if (
      (depCheckRow?.issue_dependency_check ?? 'on') === 'on' &&
      issue.value.openBlockers !== null &&
      issue.value.openBlockers > 0
    ) {
      return ok({ created: false, openBlockers: issue.value.openBlockers })
    }
    let authRevoked: { readonly revoked: boolean; readonly reason: string }
    try {
      authRevoked = await isRepoAuthorizationRevoked(input.repoId, now)
    } catch (error) {
      return err(
        makeError(
          'HARNESS_UNAVAILABLE',
          `校验仓库委托授权策略失败，安全拦截建单：${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
    if (authRevoked.revoked) {
      return err(makeError('PERMISSION_DENIED', authRevoked.reason))
    }
  }
  let intakeSupplements: ReturnType<typeof selectTrustedIntakeSupplements> = []
  let intakeCommentSync:
    | {
        readonly status: 'complete'
        readonly lastCommentCreatedAt: string | null
      }
    | {
        readonly status: 'incomplete'
        readonly incompleteReason: string
      }
    | {
        readonly status: 'failed'
        readonly errorKind: string
        readonly errorDetail: string
      }
    | null = null
  if (deps.listIssueComments !== undefined) {
    const listed = await deps.listIssueComments(m.remoteUrl, m.issueNumber)
    if (!listed.ok) {
      intakeCommentSync = {
        status: 'failed',
        errorKind: listed.error.kind,
        errorDetail: listed.error.detail,
      }
    } else if (listed.value.truncated) {
      intakeCommentSync = {
        status: 'incomplete',
        incompleteReason: 'intake_comments_truncated',
      }
    } else {
      let maxCreatedAt: string | null = null
      let maxMs = Number.NEGATIVE_INFINITY
      for (const c of listed.value.comments) {
        const ms = Date.parse(c.createdAt)
        if (Number.isFinite(ms) && ms >= maxMs) {
          maxMs = ms
          maxCreatedAt = c.createdAt
        }
      }
      intakeCommentSync = {
        status: 'complete',
        lastCommentCreatedAt: maxCreatedAt,
      }
      if (listed.value.comments.length > 0) {
        const { trustedAuthors, knownBotIds } = await asRole('keel_control', async (c) => {
          const repoRow = (
            await c.query<{ trusted_spec_authors: unknown }>(
              'SELECT trusted_spec_authors FROM repo WHERE id = $1 LIMIT 1',
              [input.repoId],
            )
          ).rows[0]
          const botIds = await loadKnownBotCommentIds(c, m.remoteUrl, m.issueNumber)
          return {
            trustedAuthors: normalizeTrustedSpecAuthors(repoRow?.trusted_spec_authors),
            knownBotIds: botIds,
          }
        })
        intakeSupplements = selectTrustedIntakeSupplements(
          listed.value.comments,
          trustedAuthors,
          knownBotIds,
        )
      }
    }
  }

  const continuation = m.continuation
  const redriveNote =
    continuation === undefined
      ? undefined
      : `恢复前序 workflow ${continuation.previousWorkflowId} 已登记的接续；原 PR #${continuation.prNumber}（${continuation.prUrl}）已关闭且未合并。`
  const supplementBlock =
    intakeSupplements.length === 0
      ? undefined
      : `## 受信任维护者补充说明\n${intakeSupplements
          .map((item) => `- @${item.author} (#comment-${item.commentId}): ${item.sanitizedBody}`)
          .join('\n')}`
  const bodyParts = [redriveNote, issue.value.body, supplementBlock].filter(
    (part): part is string => part !== undefined && part !== '',
  )
  const bodyBlock = bodyParts.join('\n\n')
  const headerLine = `GitHub issue ${m.externalRef}：${issue.value.title}`
  const footerLine = `来源：${input.issueUrl}`
  let rawRequest = `${headerLine}\n\n${bodyBlock}\n\n${footerLine}`
  // 若正文 + 多条超长评论总和超过 256k 工作流原文容量上限，优先完整保留原单正文（评论全文另由 recordIntakeSpecSupplements 分片入库）
  if (rawRequest.trim().length > 256_000) {
    const coreOnly = [redriveNote, issue.value.body]
      .filter((part): part is string => part !== undefined && part !== '')
      .join('\n\n')
    const baseReq = `${headerLine}\n\n${coreOnly}`
    const maxBodyBudget = Math.max(1_000, 255_800 - footerLine.length)
    rawRequest = `${baseReq.slice(0, maxBodyBudget)}\n\n${footerLine}`
  }
  const request = rawRequest

  const intakeIssueBodyDigest = sha256Text(sanitizeIssueBodyForSpec(issue.value.body))
  const scopeOrigin =
    m.scopePaths.length === 1 && m.scopePaths[0] === '*'
      ? 'repo_default_unrestricted'
      : 'repo_owner_narrow'
  const created = await createManagedWorkflow(input.repoId, m.routePackagePath, request, {
    baselineSource: 'remote_mirror',
    scopePaths: m.scopePaths,
    scopeOrigin,
    ownerAuthorizedScopePaths: m.scopePaths,
    worktreeRoot: m.worktreeRoot ?? join(resolveKeelHome(), 'workflows', input.repoId),
    externalIssue: m.externalRef,
    ...(m.operatorRedrive || continuation ? {} : { skipExistingIssue: true as const }),
    ...(m.operatorRedrive ? { operatorRedrive: true } : {}),
    ...(m.allowDuplicatePr ? { allowDuplicatePr: true as const } : {}),
    ...(m.firstEligibleAt === undefined ? {} : { firstEligibleAt: m.firstEligibleAt }),
    ...(m.backfill === true ? { backfillOfMissedIntake: true } : {}),
    intakeIssueBodyDigest,
  })
  if (!created.ok) {
    if (created.error.kind === 'CONFLICT') {
      return ok({ created: false })
    }
    return created
  }
  await recordIntakeSpecSupplements({
    repoId: input.repoId,
    workflowId: created.value,
    issueNumber: m.issueNumber,
    supplements: intakeSupplements,
    now,
  })
  if (intakeCommentSync !== null) {
    await recordIntakeSpecSyncState({
      workflowId: created.value,
      now,
      remoteUpdatedAt: issue.value.updatedAt ?? null,
      remoteCommentsCount: issue.value.commentsCount ?? null,
      ...(intakeCommentSync.status === 'complete'
        ? {
            status: 'complete' as const,
            lastCommentCreatedAt: intakeCommentSync.lastCommentCreatedAt,
          }
        : intakeCommentSync.status === 'incomplete'
          ? {
              status: 'incomplete' as const,
              incompleteReason: intakeCommentSync.incompleteReason,
            }
          : {
              status: 'failed' as const,
              errorKind: intakeCommentSync.errorKind,
              errorDetail: intakeCommentSync.errorDetail,
              incompleteReason: 'intake_list_comments_failed',
            }),
    })
  }
  return ok({ created: true })
}

export const MAX_INGRESS_CONCURRENCY = 64

/** 所有已注册的 github repo —— serve ingress 的扫描范围。 */
export async function loadGithubRepos(): Promise<readonly RepoRow[]> {
  return asRole('keel_control', async (c) => {
    const r = await c.query<RepoRow>(
      `SELECT id, remote_url, default_branch, issue_label, issue_dependency_check, issue_writeback,
              local_path, route_package_path, default_scope_paths
       FROM repo
       WHERE provider = 'github'
       ORDER BY created_at, id`,
    )
    return r.rows
  })
}

export interface IntakeReadDeps {
  readonly listRepos?: () => Promise<readonly RepoRow[]>
  readonly listIssues?: (
    repo: RepoRow,
    opts?: PollerListIssuesOptions,
  ) => Promise<Result<IssueList>>
  readonly managedPreflight?: (repo: RepoRow) => Promise<Result<ManagedIngressConfig>>
  readonly managedWorkflowStatus?: (
    repoId: string,
    externalRef: string,
  ) => Promise<string | undefined>
  readonly managedWorkflowStatuses?: (
    repoId: string,
    externalRefs: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>
  readonly interruptedContinuation?: (
    repoId: string,
    externalRef: string,
  ) => Promise<InterruptedIssueContinuation | undefined>
  readonly shouldRedriveReopenedDoneIssue?: (input: {
    readonly repo: RepoRow
    readonly externalRef: string
    readonly issue: ListedIssue
  }) => Promise<boolean>
  readonly runManagedIssue?: (input: PollIssueInput) => Promise<Result<PollIssueOutcome>>
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
  readonly tokenResolver?: TokenResolver
  readonly listIngestedTasks?: () => Promise<readonly IngestedTask[]>
  readonly issueState?: (remoteUrl: string, issueNumber: number) => Promise<Result<IssueState>>
  readonly cancelTask?: (
    task: IngestedTask,
    issue: IssueState,
    now: string,
  ) => Promise<Result<CancelOutcome>>
  readonly provider?: GitHubProvider
  readonly intakeVisibility?: PollerIntakeVisibilityHooks
  readonly reconcileSources?: (
    input: PollerSourceReconcileInput,
  ) => Promise<PollerSourceReconcileResult>
  readonly maxBackfillPerRound?: number
}

export function createIntakeDeps(options: {
  readonly deps?: IntakeReadDeps
  readonly now?: () => string
  readonly log?: (line: Record<string, unknown>) => void
}): PollerDeps {
  const deps = options.deps ?? {}
  const listRepos = deps.listRepos ?? loadGithubRepos
  const provider =
    deps.provider ??
    new GitHubProvider(
      deps.tokenResolver === undefined ? {} : { tokenResolver: deps.tokenResolver },
    )
  const now = options.now ?? deps.now ?? (() => new Date().toISOString())
  const log = options.log ?? deps.log ?? ((line) => console.log(JSON.stringify(line)))
  return {
    listRepos,
    listIssues:
      deps.listIssues ??
      ((repo, scanOpts) => provider.listOpenIssues(repo.remote_url, repo.issue_label, scanOpts)),
    managed: {
      preflight: deps.managedPreflight ?? ((repo) => managedIngressPreflight(repo)),
      workflowStatus: deps.managedWorkflowStatus ?? findManagedIssueWorkflowStatus,
      ...(deps.managedWorkflowStatuses !== undefined
        ? { workflowStatuses: deps.managedWorkflowStatuses }
        : deps.managedWorkflowStatus === undefined
          ? { workflowStatuses: findManagedIssueWorkflowStatuses }
          : {}),
      interruptedContinuation:
        deps.interruptedContinuation ??
        ((repoId, ref) => findInterruptedIssueContinuation(repoId, ref, { gateway: provider })),
      shouldRedriveReopenedDoneIssue:
        deps.shouldRedriveReopenedDoneIssue ??
        ((item) =>
          shouldRedriveReopenedDoneIssue(item, {
            pullRequestStates: provider,
            listIssueLifecycleEvents: (remoteUrl, issueNumber) =>
              provider.listIssueLifecycleEvents(remoteUrl, issueNumber),
          })),
    },
    runIssue:
      deps.runManagedIssue ??
      ((item) =>
        runManagedIssue(item, {
          getIssue: (url, number) => provider.getIssue(url, number),
          listIssueComments: (url, number) => provider.listIssueComments(url, number),
          now,
        })),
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
      cancelTask: deps.cancelTask ?? cancelManagedIssueWorkflow,
      redactDetail: createSafeDetail(),
      now,
      log,
    },
    intakeVisibility: deps.intakeVisibility ?? createDefaultIntakeVisibilityHooks(provider, now),
    ...(deps.reconcileSources === undefined ? {} : { reconcileSources: deps.reconcileSources }),
  }
}

/** 校验指定仓库当前是否因委托策略被撤销而禁止自动接单。 */
async function isRepoAuthorizationRevoked(
  repoId: string,
  nowIso: string,
): Promise<{ readonly revoked: boolean; readonly reason: string }> {
  const { autonomyCaps, policies } = await asRole('keel_control', async (c) => {
    const caps = await readRepoAutonomyCapabilitiesInTx(c, repoId)
    const p = await c.query<{
      id: string
      valid_from: Date | string
      valid_until: Date | string | null
      revoked_at: Date | string | null
      superseded_by: string | null
    }>(
      `SELECT id, greatest(valid_from, approved_at, created_at) AS valid_from,
              valid_until, revoked_at, superseded_by
       FROM managed_delegation_policy
       WHERE project_id = $1
       ORDER BY version DESC`,
      [repoId],
    )
    return {
      autonomyCaps: caps,
      policies: p.rows,
    }
  })
  const atMs = Date.parse(nowIso)
  const supersededAtMap = new Map<string, number>()
  for (const p of policies) {
    const ms = p.valid_from instanceof Date ? p.valid_from.getTime() : Date.parse(p.valid_from)
    if (Number.isFinite(ms)) supersededAtMap.set(p.id, ms)
  }
  const activeCount = Number.isFinite(atMs)
    ? policies.filter((p) => {
        const fromMs =
          p.valid_from instanceof Date ? p.valid_from.getTime() : Date.parse(p.valid_from)
        if (!Number.isFinite(fromMs) || atMs < fromMs) return false
        if (p.valid_until !== null) {
          const untilMs =
            p.valid_until instanceof Date ? p.valid_until.getTime() : Date.parse(p.valid_until)
          if (Number.isFinite(untilMs) && atMs >= untilMs) return false
        }
        if (p.revoked_at !== null) {
          const revMs =
            p.revoked_at instanceof Date ? p.revoked_at.getTime() : Date.parse(p.revoked_at)
          if (Number.isFinite(revMs) && atMs >= revMs) return false
        }
        if (p.superseded_by !== null) {
          const supMs = supersededAtMap.get(p.superseded_by)
          if (supMs !== undefined && atMs >= supMs) return false
        }
        return true
      }).length
    : 0
  const hasRevokedHistory = policies.some((p) => p.revoked_at !== null)
  const revoked =
    policies.length > 0 &&
    activeCount === 0 &&
    (hasRevokedHistory || autonomyCaps.enforceSensitiveCodeElevatedReview)
  return {
    revoked,
    reason: revoked ? '仓库委托授权策略已撤销，当前禁止自动补接与执行' : '允许接单',
  }
}

function createDefaultIntakeVisibilityHooks(
  provider: GitHubProvider,
  now: () => string,
): PollerIntakeVisibilityHooks {
  const observe = async (
    ctx: IntakeVisibilityIssueContext,
    status: IntakeVisibilityStatus,
    reason: string,
    details: {
      readonly openBlockers?: number
      readonly blockerNumbers?: readonly number[]
      readonly activeCount?: number
      readonly concurrencyLimit?: number
    } = {},
  ) => {
    const observedAt = now()
    await recordIssueIntakeStatus({ ...ctx, status, reason, ...details, now: observedAt })
  }

  return {
    onBlockedDependency: async (ctx, openBlockers) => {
      if (!UUID_RE.test(ctx.repoId)) return
      const detailed =
        typeof provider.listOpenBlockingIssues === 'function'
          ? await provider.listOpenBlockingIssues(ctx.remoteUrl, ctx.issueNumber)
          : null
      if (detailed?.ok) {
        const blockerNumbers = detailed.value.map((item) => item.number)
        const [repoLabel, activeWorkflowIssueNumbers] = await Promise.all([
          readRepoIssueLabel(ctx.repoId),
          listActiveManagedWorkflowIssueNumbers(ctx.repoId, blockerNumbers),
        ])
        const repoMatch = /github[^/]*\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(ctx.remoteUrl.trim())
        const currentRepoFullName = repoMatch?.[1] ?? null
        const classified = classifyOpenBlockingIssues({
          repoLabel,
          blockers: detailed.value,
          activeWorkflowIssueNumbers,
          openBlockersFallbackCount: openBlockers,
          currentRepoFullName,
        })
        await observe(ctx, 'blocked_dependency', classified.reason, {
          openBlockers,
          blockerNumbers: classified.blockerNumbers,
        })
        return
      }
      const observed = await provider.listOpenBlockingIssueNumbers(ctx.remoteUrl, ctx.issueNumber)
      await observe(
        ctx,
        'blocked_dependency',
        `blocker_in_flight: 存在 ${openBlockers} 个未关闭的前置依赖`,
        {
          openBlockers,
          blockerNumbers: observed.ok ? observed.value : [],
        },
      )
    },
    onQueuedCapacity: async (ctx, activeCount, concurrencyLimit) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await observe(ctx, 'queued_capacity', '并发槽位已满，等待空闲名额', {
        activeCount,
        concurrencyLimit,
      })
    },
    onFilteredOut: async (ctx, reason) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await observe(ctx, 'filtered_out', reason)
    },
    onAcceptedOrExisting: async (ctx) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await clearIssueIntakeStatus(ctx.repoId, ctx.issueNumber)
    },
    onAcceptedOrExistingBatch: async (repoId, issueNumbers) => {
      if (!UUID_RE.test(repoId) || issueNumbers.length === 0) return
      await clearIssueIntakeStatusesBatch(repoId, issueNumbers)
    },
    onWaitingBaselineLock: async (ctx) => {
      if (!UUID_RE.test(ctx.repoId)) return
      await recordIssueIntakeStatus({
        ...ctx,
        status: 'queued_capacity',
        reason: '等待同仓基线准备完成，下一轮自动重试',
        now: now(),
      })
    },
    onRepoOpenIssuesScanned: async (repoId, openIssueNumbers) => {
      if (!UUID_RE.test(repoId)) return
      await pruneClosedOrUnlabeledIntakeStatuses(repoId, openIssueNumbers)
    },
  }
}
