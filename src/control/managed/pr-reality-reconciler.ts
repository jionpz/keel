/**
 * 外部现实对账器（#686-1 / #686-6 / #686-19 / #686-20 / #686-25）：
 *   1. 在任意非终态下（旁路预算/尝试耗尽）只读核对任务绑定的远端 PR；
 *   2. 严格核验仓库、PR 编号、源分支、目标默认分支与真实 merge SHA 后，将已在外部手动合并的任务收敛为 DONE，
 *      写入不可变事件 ManagedExternalMergeSettled，关闭遗留 check target / 待决请求，并在全部工作流节点归档后
 *      按 Option A 自动收口原 Issue（comment_and_close 仓注明外部合并确认而非网关直合）；
 *   3. 提供 findOpenPrsForExternalIssueInTx 防止同一原单并发开出重复 PR。
 */

import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketStatus, ManagedWorkflowStatus } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { objectRecord } from '../../shared/json-record.js'
import { enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { closeOpenCheckTargetsOnTerminalInTx } from './check-store.js'
import { releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import {
  assertTicketTransition,
  assertWorkflowTransition,
  isManagedTicketTerminal,
  isManagedWorkflowTerminal,
} from './state-machine.js'
import { ticketEvent } from './ticket-store.js'
import {
  listWorkflowNodesInTx,
  releaseWorkflowAndUnarchivedClaimsInTx,
  workflowEvent,
} from './workflow-store.js'

const VALID_SHA = /^[a-f0-9]{40}$/
const DEFAULT_SCAN_COOLDOWN_MS = 10 * 60_000

export interface BoundPrMetadata {
  readonly prNumber: number
  readonly prUrl: string | null
  readonly headBranch: string | null
  readonly headSha: string | null
}

export type ReconcileTicketPrRealityResult =
  | { readonly outcome: 'already_terminal'; readonly taskId: string; readonly status: string }
  | { readonly outcome: 'no_bound_pr'; readonly taskId: string }
  | {
      readonly outcome: 'still_open'
      readonly taskId: string
      readonly prNumber: number
      readonly headSha: string | null
    }
  | {
      readonly outcome: 'closed_unmerged'
      readonly taskId: string
      readonly prNumber: number
    }
  | {
      readonly outcome: 'identity_mismatch'
      readonly taskId: string
      readonly prNumber: number
      readonly detail: string
    }
  | {
      readonly outcome: 'settled_external_merge'
      readonly taskId: string
      readonly prNumber: number
      readonly prUrl: string
      readonly mergeSha: string
      readonly workflowId: string | null
      readonly workflowStatus: ManagedWorkflowStatus | null
      readonly closedCheckTargetIds: readonly string[]
      readonly writebackEnqueued: boolean
    }

export interface OpenPrForExternalIssue {
  readonly taskId: string
  readonly ticketId: string
  readonly taskStatus: string
  readonly workflowId: string
  readonly workflowStatus: ManagedWorkflowStatus
  readonly prNumber: number
  readonly prUrl: string | null
  readonly headBranch: string | null
}

function readBoundPrFromHandoff(handoff: unknown): BoundPrMetadata | null {
  const root = objectRecord(handoff)
  if (root === null) return null
  const pr = objectRecord(root.pull_request)
  if (
    pr === null ||
    typeof pr.number !== 'number' ||
    !Number.isInteger(pr.number) ||
    pr.number <= 0
  )
    return null
  return {
    prNumber: pr.number,
    prUrl: typeof pr.url === 'string' && pr.url.trim() !== '' ? pr.url : null,
    headBranch:
      typeof pr.head_branch === 'string' && pr.head_branch.trim() !== '' ? pr.head_branch : null,
    headSha: typeof pr.head_sha === 'string' && pr.head_sha.trim() !== '' ? pr.head_sha : null,
  }
}

async function resolveLatestBoundPrInTx(
  c: PoolClient,
  taskId: string,
  handoff: unknown,
): Promise<BoundPrMetadata | null> {
  const ct = (
    await c.query<{
      pr_number: number
      pr_url: string
      head_branch: string
      head_sha: string
    }>(
      `SELECT pr_number, pr_url, head_branch, head_sha
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (ct !== undefined) {
    return {
      prNumber: ct.pr_number,
      prUrl: ct.pr_url,
      headBranch: ct.head_branch,
      headSha: ct.head_sha,
    }
  }
  const intent = (
    await c.query<{ pr_number: number | null; head_branch: string; head_sha: string }>(
      `SELECT pr_number, head_branch, head_sha
       FROM managed_action_intent
       WHERE task_id=$1 AND pr_number IS NOT NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (intent !== undefined && intent.pr_number !== null) {
    const handoffPr = readBoundPrFromHandoff(handoff)
    return {
      prNumber: intent.pr_number,
      prUrl: handoffPr?.prUrl ?? null,
      headBranch: intent.head_branch,
      headSha: intent.head_sha,
    }
  }
  return readBoundPrFromHandoff(handoff)
}

/** 查询同仓库同一外部原单（含根原单链接）下已绑定 PR 的任务；默认仅非终态，`includeTerminal` 为 true 时包含历史 CANCELLED/FAILED 任务（#686-1）。 */
export async function findBoundPrsForExternalIssueInTx(
  c: PoolClient,
  repoId: string,
  externalIssue: string,
  options: { readonly includeTerminal?: boolean; readonly excludeTaskId?: string } = {},
): Promise<readonly OpenPrForExternalIssue[]> {
  const statusFilter = options.includeTerminal
    ? ''
    : `AND w.status NOT IN ('DONE', 'FAILED', 'CANCELLED')
         AND t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')`
  const excludeFilter = options.excludeTaskId === undefined ? '' : `AND t.id <> $3`
  const params =
    options.excludeTaskId === undefined
      ? [repoId, externalIssue]
      : [repoId, externalIssue, options.excludeTaskId]
  const rows = (
    await c.query<{
      task_id: string
      ticket_id: string
      task_status: string
      workflow_id: string
      workflow_status: ManagedWorkflowStatus
      pr_number: number | null
      pr_url: string | null
      head_branch: string | null
    }>(
      `SELECT t.id AS task_id,
              t.ticket_id,
              t.status AS task_status,
              w.id AS workflow_id,
              w.status AS workflow_status,
              COALESCE(ct.pr_number, (t.handoff->'pull_request'->>'number')::int) AS pr_number,
              COALESCE(ct.pr_url, t.handoff->'pull_request'->>'url') AS pr_url,
              COALESCE(ct.head_branch, t.handoff->'pull_request'->>'head_branch') AS head_branch
       FROM managed_workflow w
       JOIN managed_workflow_node n
         ON n.workflow_id = w.id AND n.graph_version = w.current_graph_version
       JOIN managed_ticket_task t
         ON t.id = n.ticket_task_id
       LEFT JOIN LATERAL (
         SELECT pr_number, pr_url, head_branch
         FROM managed_check_target ct2
         WHERE ct2.task_id = t.id
         ORDER BY ct2.created_at DESC, ct2.id DESC
         LIMIT 1
       ) ct ON true
       WHERE w.repo_id = $1
         AND (
           w.external_issue = $2
           OR n.external_issue = $2
           OR t.handoff->>'root_external_issue' = $2
         )
         ${statusFilter}
         ${excludeFilter}
         AND COALESCE(ct.pr_number, (t.handoff->'pull_request'->>'number')::int) IS NOT NULL
       ORDER BY (w.status = 'DONE') ASC, t.created_at DESC`,
      params,
    )
  ).rows
  return rows
    .filter((r): r is typeof r & { pr_number: number } => r.pr_number !== null)
    .map((r) => ({
      taskId: r.task_id,
      ticketId: r.ticket_id,
      taskStatus: r.task_status,
      workflowId: r.workflow_id,
      workflowStatus: r.workflow_status,
      prNumber: r.pr_number,
      prUrl: r.pr_url,
      headBranch: r.head_branch,
    }))
}

/** 查询同仓库同一外部原单（含根原单链接）下是否仍存在非终态且已绑定 PR 的任务（#686-1 / #686-20 / #686-25）。 */
export async function findOpenPrsForExternalIssueInTx(
  c: PoolClient,
  repoId: string,
  externalIssue: string,
  options: { readonly excludeTaskId?: string } = {},
): Promise<readonly OpenPrForExternalIssue[]> {
  return findBoundPrsForExternalIssueInTx(c, repoId, externalIssue, {
    includeTerminal: false,
    ...(options.excludeTaskId === undefined ? {} : { excludeTaskId: options.excludeTaskId }),
  })
}

/** 核对历史（含 CANCELLED/FAILED）绑定 PR 在 GitHub 上是否仍处于 open 或已 merged（#686-1）。 */
export async function findLiveOpenOrMergedPrsForExternalIssue(input: {
  readonly repoId: string
  readonly remoteUrl: string
  readonly externalIssue: string
  readonly pullRequestStates: PullRequestStateGateway
}): Promise<
  Result<readonly (OpenPrForExternalIssue & { readonly liveState: 'open' | 'merged' })[]>
> {
  const historical = await asRole('keel_control', (c) =>
    findBoundPrsForExternalIssueInTx(c, input.repoId, input.externalIssue, {
      includeTerminal: true,
    }),
  )
  const seenPrNumbers = new Set<number>()
  const uniquePrs: OpenPrForExternalIssue[] = []
  for (const item of historical) {
    if (seenPrNumbers.has(item.prNumber)) continue
    seenPrNumbers.add(item.prNumber)
    uniquePrs.push(item)
  }
  const active: Array<OpenPrForExternalIssue & { readonly liveState: 'open' | 'merged' }> = []
  for (const item of uniquePrs) {
    const live = await input.pullRequestStates.getPullRequest({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number: item.prNumber,
      reconciliationObservation: true,
    })
    if (!live.ok) return live
    if (live.value.merged) {
      active.push({ ...item, liveState: 'merged' })
    } else if (live.value.state === 'open') {
      active.push({ ...item, liveState: 'open' })
    }
  }
  return ok(active)
}

/**
 * 解析外部合并收口归档节点时应写入 `managed_workflow_node.output_commit` 的 40-hex 提交号（#721-31）。
 *
 * 下游依赖节点物化基线时从上游本地私有工作树（`dependency.worktree_path`）克隆并核验祖先关系，
 * 因此优先选用上游工作树中已产出的阶段 `output_commit` / `handoff.head_sha` / 绑定 PR `headSha`；
 * 仅当本地分支头均缺失时才回退 `verifiedMergeSha`。
 */
export async function resolveExternalMergeNodeOutputCommitInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly taskHandoff: unknown
    readonly observedHeadSha: string | null
    readonly verifiedMergeSha: string | null
  },
): Promise<string | null> {
  const handoffObj = objectRecord(input.taskHandoff)
  const handoffHead =
    typeof handoffObj?.head_sha === 'string' && VALID_SHA.test(handoffObj.head_sha)
      ? handoffObj.head_sha
      : null
  const stageRow = (
    await c.query<{ output_commit: string | null }>(
      `SELECT output_commit
       FROM managed_ticket_stage
       WHERE task_id = $1
         AND status IN ('SUCCEEDED', 'REUSED')
         AND output_commit ~ '^[a-f0-9]{40}$'
       ORDER BY started_at DESC, attempt DESC
       LIMIT 1`,
      [input.taskId],
    )
  ).rows[0]
  const stageCommit =
    typeof stageRow?.output_commit === 'string' && VALID_SHA.test(stageRow.output_commit)
      ? stageRow.output_commit
      : null
  const observedHead =
    typeof input.observedHeadSha === 'string' && VALID_SHA.test(input.observedHeadSha)
      ? input.observedHeadSha
      : null
  const mergeCommit =
    typeof input.verifiedMergeSha === 'string' && VALID_SHA.test(input.verifiedMergeSha)
      ? input.verifiedMergeSha
      : null
  if (observedHead !== null && (observedHead === handoffHead || observedHead === stageCommit)) {
    return observedHead
  }
  return handoffHead ?? stageCommit ?? observedHead ?? mergeCommit
}

/**
 * 外部合并确认收口时，在同一事务内统一结清该任务的全部在途 Outbox、Permit 与合并队列槽位（#721-32）：
 * - `PENDING` / `LEASED` -> `BLOCKED`；
 * - `EXECUTING` / `UNCERTAIN`：若已按默认分支确认合入且动作绑定同一 PR / headSha，幂等记为 `SUCCEEDED` 并消费关联许可；
 *   否则记为 `FAILED` 并撤销有效许可（严守 `managed_action_outbox_guard` 触发器合法跃迁）；
 * - 无条件释放该任务持有的 `managed_merge_queue_slot`。
 */
export async function settleTaskOutboxesOnExternalMergeInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly prNumber: number
    readonly prUrl: string
    readonly headSha: string | null
    readonly mergeSha: string | null
    readonly settledAsDone: boolean
    readonly reasonText: string
    readonly now: string
  },
): Promise<void> {
  await c.query(
    `UPDATE managed_action_outbox o
     SET status='BLOCKED',
         last_error=$2,
         lease_token=NULL,
         lease_until=NULL,
         updated_at=$3
     FROM managed_action_intent i
     WHERE i.id = o.action_intent_id
       AND i.task_id = $1
       AND o.status IN ('PENDING','LEASED')`,
    [input.taskId, input.reasonText, input.now],
  )

  const inFlight = (
    await c.query<{
      outbox_id: string
      action: string
      intent_head_sha: string
      intent_pr_number: number | null
      merge_method: string | null
      permit_id: string | null
    }>(
      `SELECT o.id AS outbox_id,
              i.action,
              i.head_sha AS intent_head_sha,
              i.pr_number AS intent_pr_number,
              i.merge_method,
              o.permit_id
       FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id = o.action_intent_id
       WHERE i.task_id = $1
         AND o.status IN ('EXECUTING', 'UNCERTAIN')
       FOR UPDATE OF o`,
      [input.taskId],
    )
  ).rows

  for (const row of inFlight) {
    const headMatches = input.headSha === null || row.intent_head_sha === input.headSha
    const prMatches = row.intent_pr_number === null || row.intent_pr_number === input.prNumber
    const canMarkSucceeded =
      input.settledAsDone &&
      input.mergeSha !== null &&
      headMatches &&
      ((row.action === 'merge_pr' && prMatches) || row.action === 'push_and_pr')

    if (canMarkSucceeded) {
      const resultPatch =
        row.action === 'merge_pr'
          ? {
              merge: {
                pr_number: input.prNumber,
                url: input.prUrl,
                head_sha: row.intent_head_sha,
                merge_sha: input.mergeSha,
                merge_method: row.merge_method ?? 'squash',
                branch_deleted: false,
              },
              reconciled: true,
              settled_by: 'external_merge_reconciler',
            }
          : {
              pull_request: {
                number: input.prNumber,
                url: input.prUrl,
                created: false,
              },
              reconciled: true,
              settled_by: 'external_merge_reconciler',
            }
      await c.query(
        `UPDATE managed_action_outbox
         SET status='SUCCEEDED',
             remote_kind='pull_request',
             remote_id=$2,
             remote_url=$3,
             result=COALESCE(result, '{}'::jsonb) || $4::jsonb,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             updated_at=$5
         WHERE id=$1 AND status IN ('EXECUTING', 'UNCERTAIN')`,
        [
          row.outbox_id,
          String(input.prNumber),
          input.prUrl,
          JSON.stringify(resultPatch),
          input.now,
        ],
      )
      if (row.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit
           SET status='CONSUMED'
           WHERE id=$1 AND status IN ('VALID', 'EXPIRED')`,
          [row.permit_id],
        )
      }
    } else {
      await c.query(
        `UPDATE managed_action_outbox
         SET status='FAILED',
             last_error=$2,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$3
         WHERE id=$1 AND status IN ('EXECUTING', 'UNCERTAIN')`,
        [row.outbox_id, input.reasonText, input.now],
      )
      if (row.permit_id !== null) {
        await c.query(
          `UPDATE managed_execution_permit
           SET status='REVOKED'
           WHERE id=$1 AND status='VALID'`,
          [row.permit_id],
        )
      }
    }
  }

  await c.query(
    `UPDATE managed_execution_permit p
     SET status='REVOKED'
     FROM managed_action_intent i
     WHERE p.action_intent_id = i.id
       AND i.task_id = $1
       AND p.status = 'VALID'`,
    [input.taskId],
  )
  await releaseMergeQueueSlotInTx(c, { holderTaskId: input.taskId })
}

/**
 * 外部 PR 现实对账（#686-1 / #686-6 / #686-19）：
 *   - 绕过预算/尝试耗尽检查，适用于任意非终态；
 *   - 严格校验仓库默认分支、PR 编号、源分支与真实 40-hex mergeSha 后才落 DONE 与 ManagedExternalMergeSettled。
 */
export async function reconcileManagedTicketPrReality(input: {
  readonly taskId: string
  readonly pullRequestStates: PullRequestStateGateway
  readonly now: string
}): Promise<Result<ReconcileTicketPrRealityResult>> {
  if (!Number.isFinite(Date.parse(input.now))) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }
  const snapshot = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{
        id: string
        repo_id: string
        status: ManagedTicketStatus
        handoff: unknown
        remote_url: string
        default_branch: string
        node_status: string | null
        has_unsettled_outbox_or_slot: boolean
      }>(
        `SELECT t.id, t.repo_id, t.status, t.handoff, r.remote_url, r.default_branch,
                (
                  SELECT n.status
                  FROM managed_workflow_node n
                  JOIN managed_workflow w
                    ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
                  WHERE n.ticket_task_id = t.id
                  LIMIT 1
                ) AS node_status,
                (
                  EXISTS (
                    SELECT 1
                    FROM managed_action_intent i
                    JOIN managed_action_outbox o ON o.action_intent_id = i.id
                    WHERE i.task_id = t.id
                      AND o.status IN ('PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN')
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM managed_merge_queue_slot s
                    WHERE s.holder_task_id = t.id
                  )
                ) AS has_unsettled_outbox_or_slot
         FROM managed_ticket_task t
         JOIN repo r ON r.id = t.repo_id
         WHERE t.id = $1`,
        [input.taskId],
      )
    ).rows[0]
    if (row === undefined) return null
    const boundPr = await resolveLatestBoundPrInTx(c, row.id, row.handoff)
    return { ...row, boundPr }
  })
  if (snapshot === null) {
    return err(makeError('NOT_FOUND', `找不到 managed ticket task ${input.taskId}`))
  }
  const hasStuckNodeAfterDone =
    snapshot.status === 'DONE' &&
    snapshot.node_status !== null &&
    snapshot.node_status !== 'ARCHIVED' &&
    snapshot.node_status !== 'CANCELLED'
  const hasDoneCleanupPending = snapshot.status === 'DONE' && snapshot.has_unsettled_outbox_or_slot
  if (
    isManagedTicketTerminal(snapshot.status) &&
    !hasStuckNodeAfterDone &&
    !hasDoneCleanupPending
  ) {
    return ok({
      outcome: 'already_terminal',
      taskId: snapshot.id,
      status: snapshot.status,
    })
  }
  if (snapshot.boundPr === null) {
    return ok({ outcome: 'no_bound_pr', taskId: snapshot.id })
  }

  const remote = await input.pullRequestStates.getPullRequest({
    repoId: snapshot.repo_id,
    remoteUrl: snapshot.remote_url,
    number: snapshot.boundPr.prNumber,
    reconciliationObservation: true,
  })
  if (!remote.ok) return remote
  const pr = remote.value

  if (!pr.merged) {
    if (pr.state === 'closed') {
      return ok({
        outcome: 'closed_unmerged',
        taskId: snapshot.id,
        prNumber: snapshot.boundPr.prNumber,
      })
    }
    return ok({
      outcome: 'still_open',
      taskId: snapshot.id,
      prNumber: snapshot.boundPr.prNumber,
      headSha: pr.headSha,
    })
  }

  if (pr.number !== snapshot.boundPr.prNumber) {
    return ok({
      outcome: 'identity_mismatch',
      taskId: snapshot.id,
      prNumber: snapshot.boundPr.prNumber,
      detail: `远端返回 PR #${pr.number} 与绑定 PR #${snapshot.boundPr.prNumber} 不一致`,
    })
  }
  if (pr.baseBranch !== snapshot.default_branch) {
    return ok({
      outcome: 'identity_mismatch',
      taskId: snapshot.id,
      prNumber: pr.number,
      detail: `PR #${pr.number} 合并目标分支 ${pr.baseBranch ?? '未知'} 与仓库默认分支 ${snapshot.default_branch} 不一致`,
    })
  }
  if (
    snapshot.boundPr.headBranch !== null &&
    pr.headBranch !== null &&
    pr.headBranch !== snapshot.boundPr.headBranch
  ) {
    return ok({
      outcome: 'identity_mismatch',
      taskId: snapshot.id,
      prNumber: pr.number,
      detail: `PR #${pr.number} 源分支 ${pr.headBranch} 与绑定分支 ${snapshot.boundPr.headBranch} 不一致`,
    })
  }
  if (pr.mergeSha === null || !VALID_SHA.test(pr.mergeSha)) {
    return ok({
      outcome: 'identity_mismatch',
      taskId: snapshot.id,
      prNumber: pr.number,
      detail: `PR #${pr.number} 缺少合法 40 位 merge commit SHA`,
    })
  }

  const verifiedMergeSha = pr.mergeSha
  const settled = await asRole<Result<ReconcileTicketPrRealityResult>>(
    'keel_control',
    async (c) => {
      const nodeRef = (
        await c.query<{
          id: string
          workflow_id: string
          graph_version: number
          status: string
        }>(
          `SELECT n.id, n.workflow_id, n.graph_version, n.status
         FROM managed_workflow_node n
         JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.ticket_task_id = $1
         LIMIT 1`,
          [snapshot.id],
        )
      ).rows[0]
      if (nodeRef !== undefined) {
        await c.query(`SELECT id FROM managed_workflow WHERE id=$1 FOR UPDATE`, [
          nodeRef.workflow_id,
        ])
      }
      const lockedTask = (
        await c.query<{
          status: ManagedTicketStatus
          control_generation: string | number
          handoff: unknown
        }>(
          `SELECT status, control_generation, handoff FROM managed_ticket_task WHERE id=$1 FOR UPDATE`,
          [snapshot.id],
        )
      ).rows[0]
      if (lockedTask === undefined) {
        return err(makeError('NOT_FOUND', `找不到 managed ticket task ${snapshot.id}`))
      }
      const lockedTaskNeedsDone = !isManagedTicketTerminal(lockedTask.status)
      const lockedNodeStuck =
        lockedTask.status === 'DONE' &&
        nodeRef !== undefined &&
        !['ARCHIVED', 'CANCELLED'].includes(nodeRef.status)
      const lockedHasUnsettledOutboxOrSlot =
        lockedTask.status === 'DONE' &&
        (
          await c.query(
            `SELECT 1
             WHERE EXISTS (
               SELECT 1
               FROM managed_action_intent i
               JOIN managed_action_outbox o ON o.action_intent_id = i.id
               WHERE i.task_id = $1
                 AND o.status IN ('PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN')
             )
             OR EXISTS (
               SELECT 1 FROM managed_merge_queue_slot s WHERE s.holder_task_id = $1
             )`,
            [snapshot.id],
          )
        ).rowCount === 1
      if (!lockedTaskNeedsDone && !lockedNodeStuck && !lockedHasUnsettledOutboxOrSlot) {
        return ok({
          outcome: 'already_terminal' as const,
          taskId: snapshot.id,
          status: lockedTask.status,
        })
      }
      let closedCheckTargetIds: readonly string[] = []
      const externalMergeReason = `外部合并已确认收口（PR #${pr.number} @ ${verifiedMergeSha.slice(0, 7)}）`
      if (lockedTaskNeedsDone) {
        assertTicketTransition(
          lockedTask.status,
          'DONE',
          lockedTask.status === 'MERGED' ? 'ArchiveMerged' : 'ExternalMergeSettled',
        )
        const settlementPatch = {
          external_merge_settlement: {
            pr_number: pr.number,
            pr_url: pr.url,
            merge_sha: verifiedMergeSha,
            head_sha: pr.headSha,
            base_branch: pr.baseBranch,
            head_branch: pr.headBranch,
            merged_at: pr.mergedAt,
            settled_at: input.now,
            external_manual_merge: true,
          },
        }
        await c.query(
          `UPDATE managed_ticket_task
         SET status='DONE',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
             updated_at=$3
         WHERE id=$1`,
          [snapshot.id, JSON.stringify(settlementPatch), input.now],
        )
        await c.query(
          `UPDATE managed_decision_request
         SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
          [snapshot.id, input.now],
        )
      }
      await settleTaskOutboxesOnExternalMergeInTx(c, {
        taskId: snapshot.id,
        prNumber: pr.number,
        prUrl: pr.url,
        headSha: pr.headSha ?? snapshot.boundPr?.headSha ?? null,
        mergeSha: verifiedMergeSha,
        settledAsDone: true,
        reasonText: externalMergeReason,
        now: input.now,
      })
      closedCheckTargetIds = await closeOpenCheckTargetsOnTerminalInTx(
        c,
        snapshot.id,
        `EXTERNAL_MERGE_SETTLED: PR #${pr.number} merged at ${verifiedMergeSha.slice(0, 7)}`,
        input.now,
      )
      await ticketEvent(c, snapshot.id, 'ManagedExternalMergeSettled', {
        prNumber: pr.number,
        prUrl: pr.url,
        mergeSha: verifiedMergeSha,
        headSha: pr.headSha,
        baseBranch: pr.baseBranch,
        headBranch: pr.headBranch,
        mergedAt: pr.mergedAt,
        externalManualMerge: true,
        closedCheckTargetIds,
      })

      let workflowId: string | null = null
      let workflowStatus: ManagedWorkflowStatus | null = null
      let writebackEnqueued = false
      if (nodeRef !== undefined) {
        workflowId = nodeRef.workflow_id
        const resolvedOutputCommit = await resolveExternalMergeNodeOutputCommitInTx(c, {
          taskId: snapshot.id,
          taskHandoff: lockedTask.handoff,
          observedHeadSha: pr.headSha ?? snapshot.boundPr?.headSha ?? null,
          verifiedMergeSha,
        })
        if (nodeRef.status === 'FAILED') {
          await c.query(
            `UPDATE managed_workflow_node
           SET status='READY', last_error=NULL, updated_at=$2
           WHERE id=$1 AND status='FAILED'`,
            [nodeRef.id, input.now],
          )
        }
        await c.query(
          `UPDATE managed_workflow_node
         SET status='ARCHIVED',
             output_commit=COALESCE(output_commit, $2),
             last_error=NULL,
             updated_at=$3
         WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
          [nodeRef.id, resolvedOutputCommit, input.now],
        )
        const wfRow = (
          await c.query<{ status: ManagedWorkflowStatus; current_graph_version: number }>(
            `SELECT status, current_graph_version FROM managed_workflow WHERE id=$1`,
            [nodeRef.workflow_id],
          )
        ).rows[0]
        if (wfRow !== undefined) {
          workflowStatus = wfRow.status
          const nodes = await listWorkflowNodesInTx(
            c,
            nodeRef.workflow_id,
            wfRow.current_graph_version,
          )
          const allDelivered = nodes.length > 0 && nodes.every((n) => n.status === 'ARCHIVED')
          if (allDelivered && !isManagedWorkflowTerminal(wfRow.status)) {
            await releaseWorkflowAndUnarchivedClaimsInTx(c, nodeRef.workflow_id, nodes, input.now)
            assertWorkflowTransition(
              wfRow.status,
              'DONE',
              wfRow.status === 'RUNNING' ? 'AggregateDone' : 'ExternalMergeSettled',
            )
            await c.query(
              `UPDATE managed_workflow
             SET status='DONE', last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=$2
             WHERE id=$1`,
              [nodeRef.workflow_id, input.now],
            )
            await workflowEvent(c, nodeRef.workflow_id, 'ManagedWorkflowStatusChanged', {
              from: wfRow.status,
              to: 'DONE',
              action: 'external_merge_settled',
              prNumber: pr.number,
              mergeSha: verifiedMergeSha,
            })
            await enqueueManagedWorkflowWriteback(c, {
              workflowId: nodeRef.workflow_id,
              event: 'merged',
              state: 'DONE',
              now: input.now,
              pullRequest: { number: pr.number, url: pr.url },
              mergeSha: verifiedMergeSha,
              externalManualMerge: true,
            })
            workflowStatus = 'DONE'
            writebackEnqueued = true
          }
        }
      }

      return ok({
        outcome: 'settled_external_merge' as const,
        taskId: snapshot.id,
        prNumber: pr.number,
        prUrl: pr.url,
        mergeSha: verifiedMergeSha,
        workflowId,
        workflowStatus,
        closedCheckTargetIds,
        writebackEnqueued,
      })
    },
  )
  return settled
}

/** 对工作流当前图中所有绑定 PR 的非终态节点执行外部现实对账。 */
export async function reconcileManagedWorkflowReality(input: {
  readonly workflowId: string
  readonly pullRequestStates: PullRequestStateGateway
  readonly now: string
}): Promise<
  Result<{
    readonly workflowId: string
    readonly workflowStatus: ManagedWorkflowStatus
    readonly nodes: readonly ReconcileTicketPrRealityResult[]
  }>
> {
  const wf = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{ status: ManagedWorkflowStatus; current_graph_version: number }>(
        `SELECT status, current_graph_version FROM managed_workflow WHERE id=$1`,
        [input.workflowId],
      )
    ).rows[0]
    if (row === undefined) return null
    const tasks = (
      await c.query<{ ticket_task_id: string }>(
        `SELECT n.ticket_task_id
         FROM managed_workflow_node n
         WHERE n.workflow_id=$1
           AND n.graph_version=$2
           AND n.ticket_task_id IS NOT NULL
         ORDER BY n.created_at ASC`,
        [input.workflowId, row.current_graph_version],
      )
    ).rows
    return { ...row, taskIds: tasks.map((t) => t.ticket_task_id) }
  })
  if (wf === null) {
    return err(makeError('NOT_FOUND', `找不到 managed workflow ${input.workflowId}`))
  }
  const results: ReconcileTicketPrRealityResult[] = []
  for (const taskId of wf.taskIds) {
    const res = await reconcileManagedTicketPrReality({
      taskId,
      pullRequestStates: input.pullRequestStates,
      now: input.now,
    })
    if (!res.ok) return res
    results.push(res.value)
  }
  const finalStatus = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{ status: ManagedWorkflowStatus }>(
        `SELECT status FROM managed_workflow WHERE id=$1`,
        [input.workflowId],
      )
    ).rows[0]
    return row?.status ?? wf.status
  })
  return ok({
    workflowId: input.workflowId,
    workflowStatus: finalStatus,
    nodes: results,
  })
}

/** 监督器低频扫描已 PAUSED（或所属工作流已 PAUSED 且含归档卡死节点）且绑定 PR 的任务，自动收口已在外部手动合并的 PR。 */
export async function scanPausedTasksForExternalMerge(input: {
  readonly pullRequestStates: PullRequestStateGateway
  readonly now: string
  readonly limit?: number
  readonly cooldownMs?: number
}): Promise<readonly ReconcileTicketPrRealityResult[]> {
  const nowMs = Date.parse(input.now)
  if (!Number.isFinite(nowMs)) return []
  const cooldownMs = input.cooldownMs ?? DEFAULT_SCAN_COOLDOWN_MS
  const cutoffIso = new Date(nowMs - cooldownMs).toISOString()
  const limit = Math.max(1, Math.min(input.limit ?? 10, 50))
  const candidates = await asRole('keel_control', async (c) => {
    return (
      await c.query<{ id: string }>(
        `SELECT t.id
         FROM managed_ticket_task t
         WHERE (
           t.status = 'PAUSED'
           OR (t.status = 'MERGED' AND t.updated_at <= $1::timestamptz)
           OR EXISTS (
             SELECT 1
             FROM managed_workflow_node n
             JOIN managed_workflow w
               ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
             WHERE n.ticket_task_id = t.id
               AND w.status = 'PAUSED'
               AND (
                 t.status IN ('MERGED', 'PR_READY', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'CHECKING', 'PR_CHECKS_FAILED')
                 OR (t.status = 'DONE' AND n.status = 'FAILED')
               )
           )
         )
           AND (
             EXISTS (SELECT 1 FROM managed_check_target ct WHERE ct.task_id = t.id)
             OR (t.handoff->'pull_request'->>'number') IS NOT NULL
           )
           AND (
             t.handoff->'pr_reality_scan'->>'last_checked_at' IS NULL
             OR (t.handoff->'pr_reality_scan'->>'last_checked_at')::timestamptz <= $1::timestamptz
           )
         ORDER BY t.updated_at ASC
         LIMIT $2`,
        [cutoffIso, limit],
      )
    ).rows
  })
  const out: ReconcileTicketPrRealityResult[] = []
  for (const row of candidates) {
    const res = await reconcileManagedTicketPrReality({
      taskId: row.id,
      pullRequestStates: input.pullRequestStates,
      now: input.now,
    })
    if (res.ok) {
      out.push(res.value)
      if (
        res.value.outcome !== 'settled_external_merge' &&
        res.value.outcome !== 'already_terminal'
      ) {
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task
             SET handoff = jsonb_set(COALESCE(handoff,'{}'::jsonb), '{pr_reality_scan}', $2::jsonb)
             WHERE id=$1 AND status NOT IN ('FAILED','CANCELLED')`,
            [
              row.id,
              JSON.stringify({ last_checked_at: input.now, last_outcome: res.value.outcome }),
            ],
          ),
        )
      }
    }
  }
  return out
}
