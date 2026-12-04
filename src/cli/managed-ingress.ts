import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { IssueCommentPage } from '../contracts/issue-gateway.js'
import type { ManagedWorkflowStatus } from '../contracts/managed.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import { observeBoundPullRequest } from '../control/managed/check-reconcile.js'
import { listCheckEvidence, type ManagedCheckTargetRecord } from '../control/managed/check-store.js'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import {
  recordIntakeSpecSupplements,
  selectTrustedIntakeSupplements,
} from '../control/managed/spec-supplement-sync.js'
import {
  cancelManagedWorkflow,
  releaseDoneWorkflowIssueClaims,
} from '../control/managed/workflow-control.js'
import { createManagedWorkflow } from '../control/managed/workflow-runtime.js'
import { findLegacyIssueConflict } from '../control/managed/workflow-store.js'
import { loadKnownBotCommentIds, normalizeTrustedSpecAuthors } from '../control/trusted-comments.js'
import { asRole } from '../fact/db.js'
import type { IssueInfo } from '../fact/github-provider.js'
import { resolveKeelHome } from '../fact/project-root.js'
import type {
  ManagedIngressConfig,
  ManagedRedriveCandidate,
  PollIssueInput,
  PollIssueOutcome,
  RepoRow,
} from '../ingress/poller.js'
import type { CancelOutcome, IngestedTask, IssueState } from '../ingress/reconcile.js'

const MAX_ROUTE_PACKAGE_BYTES = 2 * 1024 * 1024
const MAX_REQUEST_CHARS = 16000

/**
 * managed 引擎仓库的接入前预检。
 *
 * 依次校验：
 *   1. `local_path` 已绑定且本地目录可用；
 *   2. 存在可用 route 包路径（`repo.route_package_path` 优先，其次 `KEEL_JSTACK_ROUTE_PACKAGE`）；
 *   3. route 包文件 ≤ 2 MiB、为合法 JSON 且通过 `validateRoutePackage`；
 *   4. `completion_target` 为 `'pr_ready'` 或 `'merged'`。
 */
export async function managedIngressPreflight(
  repo: RepoRow,
  env: NodeJS.ProcessEnv = process.env,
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
  try {
    await realpath(repo.local_path)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'repo.local_path 不可用'))
  }

  const envPackage = env.KEEL_JSTACK_ROUTE_PACKAGE?.trim()
  const routePackagePath =
    repo.route_package_path ??
    (envPackage === undefined || envPackage === '' ? undefined : envPackage)
  if (routePackagePath === undefined) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        '缺少 route 包：repo.route_package_path 与 KEEL_JSTACK_ROUTE_PACKAGE 均未配置',
      ),
    )
  }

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

  return ok({
    routePackagePath,
    scopePaths: repo.default_scope_paths ?? ['*'],
  })
}

/**
 * 查询同一 issue 在 managed / legacy 引擎下的既有持有状态。
 *
 * 只要存在任何历史或活跃的 `managed_workflow`、`ACTIVE` 的 `managed_issue_claim`，
 * 或任意 `legacy-v01` task，均返回非空状态字串供 poller 跳过建单（双引擎防双跑）。
 */
export async function findManagedIssueWorkflowStatus(
  repoId: string,
  externalRef: string,
): Promise<string | undefined> {
  const managed = await asRole('keel_control', async (c) => {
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
  if (managed !== undefined) return managed

  if (await findLegacyIssueConflict(repoId, externalRef)) return 'LEGACY_OWNED'
  return undefined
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
 * 判断同一 issue 的最新 workflow 是否满足「绑定 PR 未合并即被关闭」的重驱动条件。
 *
 * 仅针对 `PAUSED` 与 `DONE`，要求图中所有已绑定 PR 均实测为 `CLOSED_UNMERGED`（且至少 1 个）；
 * 任一 PR 仍 `OPEN`、`MERGED` 或观测失败，均不重驱动。
 */
export async function findManagedRedriveCandidate(
  repoId: string,
  externalRef: string,
  deps: {
    readonly gateway: PullRequestStateGateway
    readonly listBoundTargets?: (
      workflowId: string,
      graphVersion: number,
    ) => Promise<readonly ManagedCheckTargetRecord[]>
  },
): Promise<ManagedRedriveCandidate | undefined> {
  const wf = await asRole('keel_control', async (c) => {
    const r = await c.query<{
      id: string
      status: ManagedWorkflowStatus
      current_graph_version: number
    }>(
      `SELECT id, status, current_graph_version
       FROM managed_workflow
       WHERE repo_id=$1 AND external_issue=$2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [repoId, externalRef],
    )
    return r.rows[0]
  })
  if (wf === undefined || (wf.status !== 'PAUSED' && wf.status !== 'DONE')) {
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
    const observed = await observeBoundPullRequest(target, deps.gateway)
    if (!observed.ok || observed.value.disposition !== 'CLOSED_UNMERGED') {
      return undefined
    }
  }

  return {
    previousWorkflowId: wf.id,
    previousStatus: wf.status,
    prNumber: first.pr_number,
    prUrl: first.pr_url,
  }
}

/**
 * 从 GitHub 读取 issue 详情并在受控镜像基线上创建 `remote_mirror` managed workflow。
 *
 * 若携带重驱动上下文，会先安全释放前序 workflow 的占用（`PAUSED` 取消 / `DONE` 释放 claim）；
 * 并发冲突或被 legacy 引擎占用（`CONFLICT`）视为已认领，`created: false` 返回而不触发 `issue_error`。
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
  if (issue.value.state === 'closed') return ok({ created: false })

  const now = (deps.now ?? (() => new Date().toISOString()))()
  let redriveNote: string | undefined
  if (m.redrive !== undefined) {
    const redrive = m.redrive
    const releaseReason = `PR #${redrive.prNumber} 未合并关闭，重驱动新 workflow`
    if (redrive.previousStatus === 'PAUSED') {
      const gvRow = await asRole('keel_control', (c) =>
        c.query<{ current_graph_version: number }>(
          'SELECT current_graph_version FROM managed_workflow WHERE id=$1',
          [redrive.previousWorkflowId],
        ),
      )
      const gv = gvRow.rows[0]?.current_graph_version
      if (gv === undefined) {
        return err(makeError('NOT_FOUND', '找不到待重驱动的前序 managed workflow'))
      }
      const cancelled = await cancelManagedWorkflow(
        redrive.previousWorkflowId,
        gv,
        releaseReason,
        now,
        { allowSucceededActions: true },
      )
      if (!cancelled.ok) {
        if (cancelled.error.kind === 'CONFLICT') return ok({ created: false })
        return cancelled
      }
    } else {
      const released = await releaseDoneWorkflowIssueClaims(
        redrive.previousWorkflowId,
        releaseReason,
        now,
      )
      if (!released.ok) {
        if (released.error.kind === 'CONFLICT') return ok({ created: false })
        return released
      }
    }
    redriveNote = `前序 workflow ${redrive.previousWorkflowId} 的 PR #${redrive.prNumber}（${redrive.prUrl}）已关闭且未合并，本次为重驱动。`
  }

  let intakeSupplements: ReturnType<typeof selectTrustedIntakeSupplements> = []
  if (deps.listIssueComments !== undefined) {
    const listed = await deps.listIssueComments(m.remoteUrl, m.issueNumber)
    if (listed.ok && !listed.value.truncated && listed.value.comments.length > 0) {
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
  const rawRequest = `GitHub issue ${m.externalRef}：${issue.value.title}\n\n${bodyBlock}\n\n来源：${input.issueUrl}`
  const request = Array.from(rawRequest).slice(0, MAX_REQUEST_CHARS).join('')

  const created = await createManagedWorkflow(input.repoId, m.routePackagePath, request, {
    baselineSource: 'remote_mirror',
    scopePaths: m.scopePaths,
    worktreeRoot: join(resolveKeelHome(), 'workflows', input.repoId),
    externalIssue: m.externalRef,
  })
  if (!created.ok) {
    if (created.error.kind === 'CONFLICT') return ok({ created: false })
    return created
  }
  await recordIntakeSpecSupplements({
    repoId: input.repoId,
    workflowId: created.value,
    issueNumber: m.issueNumber,
    supplements: intakeSupplements,
    now,
  })
  return ok({ created: true })
}
