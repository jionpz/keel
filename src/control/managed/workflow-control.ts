import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask, ManagedWorkflow } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { lockIssueOwnership } from '../issue-ownership.js'
import { observeBoundPullRequest } from './check-reconcile.js'
import {
  closeOpenCheckTargetsOnTerminalInTx,
  listCheckEvidence,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import { blockPendingActionsInTx } from './ticket-control.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  finishManagedWorkflowCancellationInTx,
  getManagedWorkflow,
  listWorkflowNodes,
  listWorkflowNodesInTx,
  type ManagedWorkflowCancellation,
  workflowEvent,
} from './workflow-store.js'

export type { ManagedWorkflowCancellation } from './workflow-store.js'

interface ConfirmedMerge {
  readonly kind: 'merged'
  readonly target: ManagedCheckTargetRecord
  readonly mergeSha: string
}

interface ConfirmedClosedUnmerged {
  readonly kind: 'closed_unmerged'
  readonly target: ManagedCheckTargetRecord
}

type ConfirmedRemoteCancellation =
  | { readonly kind: 'merged'; readonly targets: readonly ConfirmedMerge[] }
  | { readonly kind: 'closed_unmerged'; readonly targets: readonly ConfirmedClosedUnmerged[] }

/** 只为操作者点名的暂停单读绑定 PR；不补造本地验收，不发送远端写入。 */
async function confirmMergeForCancellation(
  workflowId: string,
  graph: number,
  targetId: string,
  gateway: PullRequestStateGateway,
): Promise<Result<ConfirmedMerge | null>> {
  const w = await getManagedWorkflow(workflowId)
  if (w?.status === 'CANCELLED' && w.current_graph_version === graph) return ok(null)
  if (
    !w ||
    w.status !== 'PAUSED' ||
    w.current_graph_version !== graph ||
    !w.last_error?.includes('PR_MERGED_EVIDENCE_MISSING')
  )
    return err(makeError('CONFLICT', '只允许核对因远端合并、缺本地验收而暂停的当前图'))
  const [view] = await listCheckEvidence({ targetId })
  const nodes = await listWorkflowNodes(workflowId, graph)
  if (
    !view ||
    w.repo_id !== view.target.repo_id ||
    !nodes.some((n) => n.status !== 'ARCHIVED' && n.ticket_task_id === view.target.task_id)
  )
    return err(makeError('CONFLICT', '检查目标不属于此流程的未归档节点'))
  const remote = await observeBoundPullRequest(view.target, gateway)
  if (!remote.ok) return remote
  if (
    remote.value.disposition !== 'MERGED' ||
    !remote.value.mergeSha ||
    !/^[0-9a-f]{40}$/.test(remote.value.mergeSha)
  )
    return err(makeError('STALE_EVIDENCE', '未取得精确 PR/head 对应的远端合并提交，未取消跟踪'))
  return ok({ kind: 'merged', target: view.target, mergeSha: remote.value.mergeSha })
}

/** 核对绑定 PR 已在远端关闭且未合并，允许在存在已成功 push_and_pr outbox 时安全结案取消。 */
async function confirmClosedForCancellation(
  workflowId: string,
  graph: number,
  targetId: string,
  gateway: PullRequestStateGateway,
): Promise<Result<ConfirmedClosedUnmerged | null>> {
  const w = await getManagedWorkflow(workflowId)
  if (w?.status === 'CANCELLED' && w.current_graph_version === graph) return ok(null)
  if (!w || w.current_graph_version !== graph || ['RUNNING', 'DONE', 'FAILED'].includes(w.status)) {
    return err(makeError('CONFLICT', '只允许核对处于非运行、非终态的当前图'))
  }
  const [view] = await listCheckEvidence({ targetId })
  const nodes = await listWorkflowNodes(workflowId, graph)
  if (
    !view ||
    w.repo_id !== view.target.repo_id ||
    !nodes.some((n) => n.status !== 'ARCHIVED' && n.ticket_task_id === view.target.task_id)
  ) {
    return err(makeError('CONFLICT', '检查目标不属于此流程的未归档节点'))
  }
  const remote = await observeBoundPullRequest(view.target, gateway, {
    allowClosedUnmergedHeadMismatch: true,
  })
  if (!remote.ok) return remote
  if (remote.value.disposition !== 'CLOSED_UNMERGED') {
    return err(makeError('STALE_EVIDENCE', '远端 PR 尚未确认关闭且未合并，未取消跟踪'))
  }
  return ok({ kind: 'closed_unmerged', target: view.target })
}

/**
 * 只在静止边界交接；NOWAIT 锁失败时回滚，避免与决策、gateway 和 archive 的锁序互等。
 * 新流程另行创建，失败可以重试，不改写旧绑定或把旧证据当成新流程通过。
 *
 */
export async function cancelManagedWorkflow(
  workflowId: string,
  graphVersion: number,
  reason: string,
  now: string,
  options: {
    readonly automated?: boolean
    readonly reconcileMerged?: {
      readonly targetId?: string
      readonly targetIds?: readonly string[]
      readonly gateway: PullRequestStateGateway
    }
    readonly reconcileClosed?: {
      readonly targetId?: string
      readonly targetIds?: readonly string[]
      readonly gateway: PullRequestStateGateway
    }
  } = {},
): Promise<Result<ManagedWorkflowCancellation>> {
  if (!Number.isInteger(graphVersion) || graphVersion < 0 || !reason.trim()) {
    return err(makeError('SCHEMA_VIOLATION', '取消流程需要非负图版本与非空理由'))
  }
  if (!Number.isFinite(Date.parse(now))) {
    return err(makeError('SCHEMA_VIOLATION', '控制时间不是合法时间'))
  }
  if (options.reconcileMerged && options.reconcileClosed) {
    return err(makeError('SCHEMA_VIOLATION', '不能同时指定已合并与已关闭未合并核对目标'))
  }
  try {
    let confirmed: ConfirmedRemoteCancellation | null | undefined
    if (options.reconcileMerged) {
      const rawIds = [
        ...(options.reconcileMerged.targetId ? [options.reconcileMerged.targetId] : []),
        ...(options.reconcileMerged.targetIds ?? []),
      ]
      const uniqueIds = [...new Set(rawIds)]
      if (uniqueIds.length === 0) {
        return err(makeError('SCHEMA_VIOLATION', 'reconcileMerged 至少需要一个检查目标 ID'))
      }
      const proofs: ConfirmedMerge[] = []
      let alreadyCancelled = false
      for (const tid of uniqueIds) {
        const proof = await confirmMergeForCancellation(
          workflowId,
          graphVersion,
          tid,
          options.reconcileMerged.gateway,
        )
        if (!proof.ok) return proof
        if (proof.value === null) {
          alreadyCancelled = true
          break
        }
        proofs.push(proof.value)
      }
      confirmed = alreadyCancelled ? null : { kind: 'merged', targets: proofs }
    } else if (options.reconcileClosed) {
      const rawIds = [
        ...(options.reconcileClosed.targetId ? [options.reconcileClosed.targetId] : []),
        ...(options.reconcileClosed.targetIds ?? []),
      ]
      const uniqueIds = [...new Set(rawIds)]
      if (uniqueIds.length === 0) {
        return err(makeError('SCHEMA_VIOLATION', 'reconcileClosed 至少需要一个检查目标 ID'))
      }
      const proofs: ConfirmedClosedUnmerged[] = []
      let alreadyCancelled = false
      for (const tid of uniqueIds) {
        const proof = await confirmClosedForCancellation(
          workflowId,
          graphVersion,
          tid,
          options.reconcileClosed.gateway,
        )
        if (!proof.ok) return proof
        if (proof.value === null) {
          alreadyCancelled = true
          break
        }
        proofs.push(proof.value)
      }
      confirmed = alreadyCancelled ? null : { kind: 'closed_unmerged', targets: proofs }
    }
    return await asRole('keel_control', async (c) => {
      const workflow = (
        await c.query<ManagedWorkflow>(
          'SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE NOWAIT',
          [workflowId],
        )
      ).rows[0]
      if (workflow === undefined) return err(makeError('NOT_FOUND', '找不到 managed workflow'))
      if (workflow.current_graph_version !== graphVersion) {
        return err(makeError('CONFLICT', 'workflow 当前图版本已变化，请重新核对'))
      }
      if (workflow.status === 'CANCELLED') {
        const previous = await c.query<{ payload: ManagedWorkflowCancellation }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowCancelled' ORDER BY seq DESC LIMIT 1`,
          [workflowId],
        )
        const result = previous.rows[0]?.payload
        return result === undefined
          ? err(makeError('CONFLICT', '流程已终止，但没有该控制入口的交接记录'))
          : ok(result)
      }
      if (['RUNNING', 'DONE', 'FAILED'].includes(workflow.status)) {
        return err(makeError('CONFLICT', `workflow 当前是 ${workflow.status}，不可交接`))
      }
      const nodes = await listWorkflowNodesInTx(c, workflowId, graphVersion)
      const taskIds = nodes.flatMap((node) =>
        node.status !== 'ARCHIVED' && node.ticket_task_id !== null ? [node.ticket_task_id] : [],
      )
      const actions = await c.query<{ id: string; status: string }>(
        `SELECT o.id,o.status FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=ANY($1::uuid[]) ORDER BY o.id FOR UPDATE OF o NOWAIT`,
        [taskIds],
      )
      const tasks = await c.query<ManagedTicketTask>(
        `SELECT * FROM managed_ticket_task WHERE id=ANY($1::uuid[])
         ORDER BY id FOR UPDATE NOWAIT`,
        [taskIds],
      )
      if (tasks.rows.some((task) => task.status === 'RUNNING')) {
        return err(makeError('CONFLICT', '仍有 RUNNING ticket，等待执行收尾后再交接'))
      }
      const runningStages = await c.query(
        `SELECT id FROM managed_ticket_stage WHERE task_id=ANY($1::uuid[])
         AND status='RUNNING' FOR UPDATE NOWAIT`,
        [taskIds],
      )
      if (runningStages.rowCount !== 0) {
        return err(makeError('CONFLICT', '仍有 RUNNING stage，须先核对执行状态'))
      }
      // 任务锁到手前，阶段可能刚登记新动作；重新锁定并校验，不能漏掉这个窗口。
      const latestActions = await c.query<{ id: string; status: string }>(
        `SELECT o.id,o.status FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=ANY($1::uuid[]) ORDER BY o.id FOR UPDATE OF o NOWAIT`,
        [taskIds],
      )
      const affected = [...actions.rows, ...latestActions.rows]
      const succeededIds = [
        ...new Set(affected.filter((a) => a.status === 'SUCCEEDED').map((a) => a.id)),
      ]
      if (
        affected.some((a) => a.status === 'EXECUTING' || a.status === 'UNCERTAIN') ||
        (!confirmed && succeededIds.length > 0)
      ) {
        return err(makeError('CONFLICT', '未归档节点已有外部动作开始或完成，须先核对远端'))
      }
      if (confirmed?.kind === 'merged') {
        if (
          workflow.status !== 'PAUSED' ||
          !workflow.last_error?.includes('PR_MERGED_EVIDENCE_MISSING') ||
          confirmed.targets.some((proof) => !taskIds.includes(proof.target.task_id)) ||
          options.automated ||
          affected.some((a) => ['PENDING', 'LEASED'].includes(a.status))
        )
          return err(makeError('CONFLICT', '当前图的状态或未完成外部动作不允许结案'))
        // 按 (task_id, pr_number) 匹配全部已成功外部动作，支持多节点与同 PR 多次返工 push_and_pr（#686-20）。
        const matchedIds = new Set<string>()
        for (const proof of confirmed.targets) {
          const t = proof.target
          const matched = await c.query<{ id: string }>(
            `SELECT o.id FROM managed_action_outbox o
             JOIN managed_action_intent i ON i.id=o.action_intent_id
             JOIN managed_check_target ct ON ct.task_id=i.task_id AND ct.repo_id=i.repo_id
             JOIN repo r ON r.id=ct.repo_id AND r.remote_url=ct.remote_url AND r.default_branch=ct.base_branch
             WHERE ct.id=$1 AND ct.task_id=$2 AND ct.remote_url=$3 AND ct.pr_url=$4 AND ct.pr_number=$5
               AND ct.head_branch=$6 AND ct.base_branch=$7
               AND i.head_branch=ct.head_branch AND i.base_branch=ct.base_branch AND i.remote_url=ct.remote_url
               AND o.status='SUCCEEDED' AND o.remote_kind='pull_request' AND o.remote_id=ct.pr_number::text AND o.remote_url=ct.pr_url
               AND o.id=ANY($8::uuid[]) AND (
                 i.action='push_and_pr'
                 OR (i.action='merge_pr' AND i.pr_number=ct.pr_number AND o.result#>>'{merge,merge_sha}'=$9)
               )
             FOR SHARE OF ct NOWAIT`,
            [
              t.id,
              t.task_id,
              t.remote_url,
              t.pr_url,
              t.pr_number,
              t.head_branch,
              t.base_branch,
              succeededIds,
              proof.mergeSha,
            ],
          )
          for (const row of matched.rows) matchedIds.add(row.id)
        }
        if (!succeededIds.length || matchedIds.size !== succeededIds.length)
          return err(
            makeError('STALE_EVIDENCE', '未能将所有已完成的外部动作绑定到已核对合并 PR；保留现场'),
          )
      } else if (confirmed?.kind === 'closed_unmerged') {
        if (
          confirmed.targets.some((proof) => !taskIds.includes(proof.target.task_id)) ||
          options.automated ||
          affected.some((a) => ['PENDING', 'LEASED'].includes(a.status))
        ) {
          return err(makeError('CONFLICT', '当前图的状态或未完成外部动作不允许结案'))
        }
        if (succeededIds.length > 0) {
          const matchedIds = new Set<string>()
          for (const proof of confirmed.targets) {
            const t = proof.target
            const matched = await c.query<{ id: string }>(
              `SELECT o.id FROM managed_action_outbox o
               JOIN managed_action_intent i ON i.id=o.action_intent_id
               JOIN managed_check_target ct ON ct.task_id=i.task_id AND ct.repo_id=i.repo_id
               JOIN repo r ON r.id=ct.repo_id AND r.remote_url=ct.remote_url AND r.default_branch=ct.base_branch
               WHERE ct.id=$1 AND ct.task_id=$2 AND ct.remote_url=$3 AND ct.pr_url=$4 AND ct.pr_number=$5
                 AND ct.head_branch=$6 AND ct.base_branch=$7
                 AND i.head_branch=ct.head_branch AND i.base_branch=ct.base_branch AND i.remote_url=ct.remote_url
                 AND o.status='SUCCEEDED' AND o.remote_kind='pull_request'
                 AND o.remote_id=ct.pr_number::text AND o.remote_url=ct.pr_url
                 AND i.action='push_and_pr'
                 AND o.id=ANY($8::uuid[])
               FOR SHARE OF ct NOWAIT`,
              [
                t.id,
                t.task_id,
                t.remote_url,
                t.pr_url,
                t.pr_number,
                t.head_branch,
                t.base_branch,
                succeededIds,
              ],
            )
            for (const row of matched.rows) matchedIds.add(row.id)
          }
          if (matchedIds.size !== succeededIds.length) {
            return err(
              makeError('STALE_EVIDENCE', '存在未绑定到已关闭 PR 的外部动作；拒绝取消并保留现场'),
            )
          }
        }
      }
      await c.query(
        `SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=ANY($1::uuid[])
         ORDER BY id,revision FOR UPDATE NOWAIT`,
        [taskIds],
      )
      await c.query(
        `SELECT p.id FROM managed_execution_permit p
         JOIN managed_action_intent i ON i.id=p.action_intent_id
         WHERE i.task_id=ANY($1::uuid[]) AND p.status='VALID'
         ORDER BY p.id FOR UPDATE OF p NOWAIT`,
        [taskIds],
      )
      await c.query(
        `SELECT id FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2
         ORDER BY id FOR UPDATE NOWAIT`,
        [workflowId, graphVersion],
      )
      const claims = await c.query<{ id: string; repo_id: string; issue_ref: string }>(
        `SELECT id,repo_id,issue_ref FROM managed_issue_claim
         WHERE status='ACTIVE' AND (
           (owner_kind='managed_workflow' AND owner_id=$1)
           OR (owner_kind='managed_node' AND owner_id=ANY($2::uuid[])))
         ORDER BY repo_id,issue_ref`,
        [workflowId, nodes.filter((node) => node.status !== 'ARCHIVED').map((node) => node.id)],
      )
      for (const claim of claims.rows) {
        await lockIssueOwnership(c, claim.repo_id, claim.issue_ref)
      }
      const cancelledTaskIds: string[] = []
      const blockedOutboxIds: string[] = []
      for (const task of tasks.rows) {
        const boundary = await blockPendingActionsInTx(c, task.id, reason.trim(), now, {
          skipStatuses: ['DONE', 'FAILED', 'CANCELLED', 'MERGED'],
        })
        blockedOutboxIds.push(...boundary.blockedOutboxIds)
        if (['DONE', 'FAILED', 'CANCELLED', 'MERGED'].includes(task.status)) continue
        assertManagedTicketStatusTransition(task.status, 'CANCELLED', 'CancelTicket')
        await c.query(
          `UPDATE managed_ticket_task SET status='CANCELLED',
             control_generation=control_generation+1,lease_token=NULL,lease_until=NULL,
             pending_decision_id=NULL,pending_decision_revision=NULL,last_error=$2,updated_at=$3
           WHERE id=$1`,
          [task.id, `CANCELLED: ${reason.trim()}`, now],
        )
        await closeOpenCheckTargetsOnTerminalInTx(
          c,
          task.id,
          `TASK_TERMINAL_PRUNED: ${reason.trim()}`,
          now,
        )
        await ticketEvent(c, task.id, 'ManagedTicketCancelled', {
          workflowId,
          graphVersion,
          ...(options.automated ? { automated: true } : {}),
          reason: reason.trim(),
          controlGeneration: task.control_generation + 1,
        })
        cancelledTaskIds.push(task.id)
      }
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED',updated_at=$2
         WHERE managed_ticket_task_id=ANY($1::uuid[])
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [taskIds, now],
      )
      // FAILED 与 ARCHIVED 节点保留原证据/状态；父流程终态使 FAILED 不再可重试。
      await c.query(
        `UPDATE managed_workflow_node SET status='CANCELLED',last_error=$3,updated_at=$4
         WHERE workflow_id=$1 AND graph_version=$2
           AND status NOT IN ('ARCHIVED','FAILED','CANCELLED')`,
        [workflowId, graphVersion, `CANCELLED: ${reason.trim()}`, now],
      )
      const released = await c.query<{ id: string }>(
        `UPDATE managed_issue_claim SET status='RELEASED',released_at=$2
         WHERE id=ANY($1::uuid[]) AND status='ACTIVE' RETURNING id`,
        [claims.rows.map((claim) => claim.id), now],
      )
      if (confirmed?.kind === 'merged') {
        for (const proof of confirmed.targets) {
          await workflowEvent(
            c,
            workflowId,
            'ManagedWorkflowExternalMergeObservedForCancellation',
            {
              checkTargetId: proof.target.id,
              prNumber: proof.target.pr_number,
              headSha: proof.target.head_sha,
              mergeSha: proof.mergeSha,
              outcome: 'cancelled_without_local_acceptance',
              observedAt: now,
            },
          )
        }
      } else if (confirmed?.kind === 'closed_unmerged') {
        for (const proof of confirmed.targets) {
          await workflowEvent(
            c,
            workflowId,
            'ManagedWorkflowExternalCloseObservedForCancellation',
            {
              checkTargetId: proof.target.id,
              prNumber: proof.target.pr_number,
              headSha: proof.target.head_sha,
              outcome: 'cancelled_pr_closed_unmerged',
              observedAt: now,
            },
          )
        }
      }
      return ok(
        await finishManagedWorkflowCancellationInTx(
          c,
          workflow,
          {
            cancelledTaskIds,
            releasedClaimIds: released.rows.map((claim) => claim.id),
            blockedOutboxIds,
          },
          {
            now,
            reason: reason.trim(),
            ...(options.automated === true ? { automated: true } : {}),
          },
        ),
      )
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03') {
      return err(makeError('CONFLICT', '流程正在被其他控制操作推进，请重新核对后重试'))
    }
    if (typeof error === 'object' && error !== null && 'kind' in error) {
      return err(errorFrom(error, 'CONFLICT', 'workflow 取消失败'))
    }
    throw error
  }
}
