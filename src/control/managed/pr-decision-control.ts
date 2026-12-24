import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { PullRequestMergeGateway } from '../../contracts/git-provider.js'
import type { ManagedTicketTask, ManagedWorkflow } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { DEFAULT_REVIEW_MAX_ROUNDS } from '../../shared/ids.js'
import { objectRecord } from '../../shared/json-record.js'
import {
  enqueueManagedTicketWriteback,
  enqueueManagedWorkflowWriteback,
} from '../issue-writeback.js'
import { sanitizeReviewCommentBody } from '../review-marker.js'
import { authorizeAction } from './action-authorization.js'
import { enqueueMergeActionIntent, getManagedActionTask, getRepoBinding } from './action-store.js'
import { readRootWorkflowBudgetUsageInTx, readTaskAvailableEvidence } from './budget-evidence.js'
import { closeOpenCheckTargetsOnTerminalInTx } from './check-store.js'
import { isStopDecisionOption } from './decision-applicability.js'
import {
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
  resolveDecisionRequestByHumanInTx,
} from './decision-store.js'
import { isManualPauseError } from './liveness-policy.js'
import { findQualifyingReviewStage } from './merge-controller.js'
import { acquireMergeQueueSlotInTx, attachMergeQueueIntentInTx } from './merge-queue-store.js'
import { adoptCurrentPrHeadForWaitingHuman } from './pr-waiting-human-sync.js'
import { isManagedWorkflowTerminal, resolveWorkflowTransition } from './state-machine.js'
import { blockPendingActionsInTx } from './ticket-control.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'
import { summarizeWorkflowNodes } from './workflow-archive.js'
import {
  invalidateNodeEvidence,
  listWorkflowNodesInTx,
  releaseSingleNodeIssueClaimsInTx,
  releaseWorkflowAndUnarchivedClaimsInTx,
  syncManagedWorkflowStatusInTx,
  workflowEvent,
} from './workflow-store.js'

const GIT_SHA = /^[a-f0-9]{40}$/

export type ManagedPrDecisionKind = 'approve' | 'reject' | 'rework' | 'adopt_head'

export interface ResolveManagedPrDecisionInput {
  readonly taskId: string
  readonly decision: ManagedPrDecisionKind
  readonly headSha: string
  readonly expectedRequestId?: string
  readonly feedback?: string
  readonly reason?: string
  readonly actorId?: string
  readonly maxPrReworkRounds?: number
  readonly mergeGateway?: PullRequestMergeGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly now: string
}

export interface ManagedPrDecisionResult {
  readonly taskId: string
  readonly decision: ManagedPrDecisionKind
  readonly status: 'MERGING' | 'CANCELLED' | 'READY'
  readonly prNumber: number
  readonly headSha: string
  readonly prClosed: boolean
  readonly resolutionId?: string
  readonly actionIntentId?: string
  readonly outboxId?: string
  readonly controlGeneration: number
  readonly prReworkCount: number
}

interface BoundPrContext {
  readonly prNumber: number
  readonly prUrl: string
  readonly headSha: string
  readonly headBranch: string
  readonly baseSha?: string | null
  readonly integrationTreeSha?: string | null
  readonly diffDigest: string | null
  readonly checkEvidenceDigest: string | null
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value))
}

function readHandoffPrContext(
  handoff: unknown,
  headSha: string,
): { readonly prNumber: number; readonly prUrl: string } | null {
  const root = objectRecord(handoff)
  if (root === null) return null
  for (const key of [
    'redline_downgrade',
    'elevated_review_downgrade',
    'pr_review_limit_downgrade',
  ]) {
    const entry = objectRecord(root[key])
    if (
      entry !== null &&
      typeof entry.pr_number === 'number' &&
      typeof entry.pr_url === 'string' &&
      entry.head_sha === headSha
    ) {
      return { prNumber: entry.pr_number, prUrl: entry.pr_url }
    }
  }
  const pr = objectRecord(root.pull_request)
  if (pr !== null && typeof pr.number === 'number' && typeof pr.url === 'string') {
    return { prNumber: pr.number, prUrl: pr.url }
  }
  return null
}

async function resolveBoundPrForTask(
  c: PoolClient,
  task: ManagedTicketTask & { readonly pr_rework_count?: number },
  expectedHeadSha: string,
): Promise<Result<BoundPrContext>> {
  const readyTarget = (
    await c.query<{
      pr_number: number
      pr_url: string
      head_sha: string
      head_branch: string
      base_sha: string | null
      integration_tree_sha: string | null
      diff_digest: string
      evidence_digest: string | null
      status: string
    }>(
      `SELECT pr_number, pr_url, head_sha, head_branch, base_sha, integration_tree_sha,
              diff_digest, evidence_digest, status
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY created_at DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]

  if (readyTarget !== undefined) {
    if (readyTarget.head_sha !== expectedHeadSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `PR #${readyTarget.pr_number} 当前 head_sha (${readyTarget.head_sha}) 与提交决策的 (${expectedHeadSha}) 不一致`,
        ),
      )
    }
    const reworkedSha = objectRecord(objectRecord(task.handoff)?.pr_rework)?.head_sha
    const checkEvidenceDigest =
      readyTarget.status === 'READY' && reworkedSha !== readyTarget.head_sha
        ? readyTarget.evidence_digest
        : null
    return ok({
      prNumber: readyTarget.pr_number,
      prUrl: readyTarget.pr_url,
      headSha: readyTarget.head_sha,
      headBranch: readyTarget.head_branch,
      baseSha: readyTarget.base_sha,
      integrationTreeSha: readyTarget.integration_tree_sha,
      diffDigest: readyTarget.diff_digest,
      checkEvidenceDigest,
    })
  }

  const intentRow = (
    await c.query<{ head_branch: string; head_sha: string; diff_digest: string }>(
      `SELECT head_branch, head_sha, diff_digest
       FROM managed_action_intent
       WHERE task_id=$1 AND action='push_and_pr'
       ORDER BY created_at DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const handoffPr = readHandoffPrContext(task.handoff, expectedHeadSha)
  if (intentRow !== undefined && intentRow.head_sha !== expectedHeadSha) {
    return err(
      makeError(
        'STALE_EVIDENCE',
        `任务最近 PR head_sha (${intentRow.head_sha}) 与提交决策的 (${expectedHeadSha}) 不一致`,
      ),
    )
  }
  if (handoffPr === null || intentRow === undefined) {
    return err(makeError('NOT_FOUND', '找不到当前任务绑定的 PR 与提交证据'))
  }
  return ok({
    prNumber: handoffPr.prNumber,
    prUrl: handoffPr.prUrl,
    headSha: expectedHeadSha,
    headBranch: intentRow.head_branch,
    diffDigest: intentRow.diff_digest,
    checkEvidenceDigest: null,
  })
}

async function resolveLatestWorkflowNode(
  c: PoolClient,
  taskId: string,
): Promise<{
  readonly id: string
  readonly workflow_id: string
  readonly graph_version: number
  readonly status: string
} | null> {
  const row = (
    await c.query<{
      id: string
      workflow_id: string
      graph_version: number
      status: string
    }>(
      `SELECT id, workflow_id, graph_version, status
       FROM managed_workflow_node
       WHERE ticket_task_id=$1
       ORDER BY graph_version DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  return row ?? null
}

async function hasPrClosedOnRejectEventInTx(
  c: PoolClient,
  taskId: string,
  prNumber: number,
  headSha: string,
): Promise<boolean> {
  const res = await c.query(
    `SELECT 1 FROM managed_ticket_event
     WHERE task_id=$1
       AND type='ManagedPrClosedOnReject'
       AND (payload->>'prNumber')::int=$2
       AND payload->>'headSha'=$3
     LIMIT 1`,
    [taskId, prNumber, headSha],
  )
  return res.rowCount === 1
}

async function recordPrClosedOnRejectInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly prNumber: number
    readonly headSha: string
    readonly actorId: string
    readonly reconciled?: boolean
  },
): Promise<void> {
  if (await hasPrClosedOnRejectEventInTx(c, input.taskId, input.prNumber, input.headSha)) return
  await ticketEvent(c, input.taskId, 'ManagedPrClosedOnReject', {
    prNumber: input.prNumber,
    headSha: input.headSha,
    actorId: input.actorId,
    ...(input.reconciled === true ? { reconciled: true } : {}),
  })
}

async function convergeParentWorkflowOnRejectInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly graphVersion: number
    readonly now: string
    readonly writebackReason?: string | null
  },
): Promise<void> {
  const wf = (
    await c.query<ManagedWorkflow>(
      'SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE SKIP LOCKED',
      [input.workflowId],
    )
  ).rows[0]
  if (wf === undefined) return
  if (wf.current_graph_version !== input.graphVersion) return
  if (isManagedWorkflowTerminal(wf.status) || wf.status === 'RUNNING') return
  const leaseUntilMs = wf.lease_until === null ? Number.NaN : Date.parse(String(wf.lease_until))
  const nowMs = Date.parse(input.now)
  if (
    wf.lease_token !== null &&
    (!Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs)
  ) {
    return
  }
  if (wf.status === 'PAUSED' && isManualPauseError(wf.last_error)) return

  const nodes = await listWorkflowNodesInTx(c, wf.id, wf.current_graph_version)
  const summary = summarizeWorkflowNodes(nodes)
  if (summary.status === wf.status) return

  const trigger =
    summary.status === 'CANCELLED'
      ? 'WorkflowCancel'
      : summary.status === 'READY'
        ? wf.status === 'WAITING_GATEWAY'
          ? 'GatewaySettled'
          : wf.status === 'PAUSED'
            ? 'WorkflowRetry'
            : 'ResumeReady'
        : summary.status === 'WAITING_GATEWAY'
          ? 'AggregateWaitingGateway'
          : summary.status === 'WAITING_HUMAN'
            ? 'AggregateWaitingHuman'
            : null
  if (trigger === null) return
  const check = resolveWorkflowTransition(wf.status, summary.status, trigger)
  if (!check.ok) return

  await syncManagedWorkflowStatusInTx(c, wf.id, summary.status, trigger, {
    expectedFromStatuses: [wf.status],
    lastError: summary.lastError,
    clearLease: true,
    updatedAt: input.now,
  })
  await workflowEvent(c, wf.id, 'ManagedWorkflowStatusChanged', {
    from: wf.status,
    to: summary.status,
    action: 'pr_rejected',
    error: summary.lastError,
  })
  if (summary.status === 'CANCELLED') {
    await releaseWorkflowAndUnarchivedClaimsInTx(c, wf.id, nodes, input.now)
    await enqueueManagedWorkflowWriteback(c, {
      workflowId: wf.id,
      event: 'cancelled',
      state: 'CANCELLED',
      now: input.now,
      reason: input.writebackReason ?? summary.lastError,
    })
  }
}

function actionKindForPrDecision(
  decision: Exclude<ManagedPrDecisionKind, 'adopt_head'>,
): 'approve_merge' | 'rework_pr' | 'reject_pr' {
  switch (decision) {
    case 'approve':
      return 'approve_merge'
    case 'rework':
      return 'rework_pr'
    case 'reject':
      return 'reject_pr'
  }
}

async function resolveOptionIdForPrDecisionInTx(
  c: PoolClient,
  requestId: string,
  revision: number,
  decision: Exclude<ManagedPrDecisionKind, 'adopt_head'>,
): Promise<string | undefined> {
  const row = (
    await c.query<{
      options: readonly {
        readonly id: string
        readonly text: string
        readonly control_effect?: string
        readonly action_kind?: string
      }[]
    }>(`SELECT options FROM managed_decision_request WHERE id=$1 AND revision=$2`, [
      requestId,
      revision,
    ])
  ).rows[0]
  const options = row?.options
  if (!Array.isArray(options) || options.length === 0) return undefined
  const expectedActionKind = actionKindForPrDecision(decision)
  const byActionKind = options.find((opt) => opt.action_kind === expectedActionKind)
  if (byActionKind !== undefined) return byActionKind.id
  // 兼容缺少 action_kind 的历史请求：优先按 control_effect / 明确语义匹配，绝不盲信固定下标
  if (decision === 'approve') {
    return (
      options.find(
        (opt) =>
          opt.control_effect === 'approve_once' || /批准合并|放行合并|approve/i.test(opt.text),
      )?.id ?? options[0]?.id
    )
  }
  if (decision === 'reject') {
    return (
      options.find(
        (opt) =>
          opt.control_effect === 'stop_and_wait' ||
          /否决|关闭\s*pr|取消任务|reject|cancel/i.test(opt.text),
      )?.id ?? options[options.length - 1]?.id
    )
  }
  return (
    options.find(
      (opt) =>
        opt.control_effect !== 'stop_and_wait' &&
        opt.control_effect !== 'approve_once' &&
        !/批准合并|放行合并|approve/i.test(opt.text) &&
        !isStopDecisionOption(opt.text) &&
        /返工|修改|rework|execute/i.test(opt.text),
    )?.id ??
    options.find(
      (opt) =>
        opt.control_effect !== 'stop_and_wait' &&
        opt.control_effect !== 'approve_once' &&
        !/批准合并|放行合并|approve/i.test(opt.text) &&
        !isStopDecisionOption(opt.text),
    )?.id
  )
}

function approvedTierFromActionCategory(
  actionCategory: string | undefined,
): 'redline' | 'elevated' | 'commit_policy' | 'normal' {
  if (actionCategory === 'merge_pr.redline') return 'redline'
  if (actionCategory === 'merge_pr.elevated_review') return 'elevated'
  if (actionCategory === 'merge_pr.commit_policy') return 'commit_policy'
  return 'normal'
}

/**
 * 在 PR_READY / WAITING_HUMAN 阶段执行人工或外部自动化系统发起的受控放行（approve）、
 * 否决关单（reject）或带修改意见退回 execute 返工（rework）。
 */
export async function resolveManagedPrDecision(
  input: ResolveManagedPrDecisionInput,
): Promise<Result<ManagedPrDecisionResult>> {
  if (!GIT_SHA.test(input.headSha)) {
    return err(makeError('SCHEMA_VIOLATION', 'headSha 必须是 40 位小写十六进制 Git SHA'))
  }
  if (!validTimestamp(input.now)) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }
  const actorId = input.actorId?.trim() || 'local-operator'
  const reasonText = input.reason?.trim() ?? ''
  const rawFeedback = input.feedback?.trim() ?? ''
  if (input.decision === 'reject' && reasonText === '' && rawFeedback === '') {
    return err(makeError('SCHEMA_VIOLATION', '否决并取消 PR 必须填写 reason'))
  }
  if (input.decision === 'rework' && rawFeedback === '') {
    return err(makeError('SCHEMA_VIOLATION', '退回返工必须填写 feedback 修改意见'))
  }
  if (input.decision === 'adopt_head') {
    const adopted = await adoptCurrentPrHeadForWaitingHuman({
      taskId: input.taskId,
      headSha: input.headSha,
      ...(input.expectedRequestId === undefined
        ? {}
        : { expectedRequestId: input.expectedRequestId }),
      actorId,
      ...(reasonText === '' ? {} : { reason: reasonText }),
      ...(input.pullRequestStates === undefined
        ? {}
        : { pullRequestStates: input.pullRequestStates }),
      now: input.now,
    })
    if (!adopted.ok) return adopted
    return ok({
      taskId: adopted.value.taskId,
      decision: 'adopt_head',
      status: 'READY',
      prNumber: adopted.value.prNumber,
      headSha: adopted.value.headSha,
      prClosed: false,
      controlGeneration: adopted.value.controlGeneration,
      prReworkCount: adopted.value.prReworkCount,
    })
  }

  const prDecisionKind: Exclude<ManagedPrDecisionKind, 'adopt_head'> = input.decision
  const maxRounds = input.maxPrReworkRounds ?? DEFAULT_REVIEW_MAX_ROUNDS
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 0 || maxRounds > 20) {
    return err(makeError('SCHEMA_VIOLATION', 'maxPrReworkRounds 必须是 0..20 的整数'))
  }

  const preflightTask = await getManagedActionTask(input.taskId)
  if (preflightTask === null) {
    return err(makeError('NOT_FOUND', `找不到 ticket task ${input.taskId}`))
  }
  const isIdempotentCancelledReject =
    input.decision === 'reject' && preflightTask.status === 'CANCELLED'
  if (
    !isIdempotentCancelledReject &&
    preflightTask.status !== 'WAITING_HUMAN' &&
    preflightTask.status !== 'PR_READY'
  ) {
    return err(
      makeError('CONFLICT', `ticket task 当前是 ${preflightTask.status}，不允许执行 PR 裁决`),
    )
  }
  const repo = await getRepoBinding(preflightTask.repo_id)
  if (repo === null) {
    return err(makeError('NOT_FOUND', '找不到仓库绑定'))
  }

  let verifiedDiffDigest: string | null = null
  if (input.decision === 'approve') {
    const worktree = await inspectTicketWorktree(preflightTask.worktree_path)
    if (!worktree.ok) return worktree
    if (!worktree.value.clean) {
      return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不干净，不能放行 merge_pr'))
    }
    if (worktree.value.head !== input.headSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `worktree HEAD (${worktree.value.head}) 与提交放行的 (${input.headSha}) 不一致`,
        ),
      )
    }
    const diff = await diffDigest(
      preflightTask.worktree_path,
      preflightTask.baseline_commit,
      input.headSha,
    )
    if (!diff.ok) return diff
    verifiedDiffDigest = diff.value
  }

  const preflightBound = await asRole('keel_control', (c) =>
    resolveBoundPrForTask(c, preflightTask, input.headSha),
  )
  if (!preflightBound.ok) return preflightBound

  let preflightRemotePrClosed = false
  if (input.pullRequestStates?.getPullRequest !== undefined) {
    const remotePr = await input.pullRequestStates.getPullRequest({
      repoId: preflightTask.repo_id,
      remoteUrl: repo.remote_url,
      number: preflightBound.value.prNumber,
    })
    if (!remotePr.ok) return remotePr
    if (remotePr.value.headSha !== null && remotePr.value.headSha !== input.headSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `远端 PR #${preflightBound.value.prNumber} 当前 head_sha (${remotePr.value.headSha}) 已推进，拒绝基于旧 SHA (${input.headSha}) 执行`,
        ),
      )
    }
    if (input.decision === 'approve' && remotePr.value.state === 'closed') {
      return err(
        makeError('CONFLICT', `远端 PR #${preflightBound.value.prNumber} 已关闭，不能放行合并`),
      )
    }
    preflightRemotePrClosed = remotePr.value.state === 'closed'
  }

  if (isIdempotentCancelledReject) {
    const rejection =
      typeof preflightTask.handoff === 'object' &&
      preflightTask.handoff !== null &&
      'pr_decision_rejection' in preflightTask.handoff &&
      typeof preflightTask.handoff.pr_decision_rejection === 'object' &&
      preflightTask.handoff.pr_decision_rejection !== null
        ? (preflightTask.handoff.pr_decision_rejection as {
            readonly pr_number?: number
            readonly head_sha?: string
            readonly pr_closed?: boolean
            readonly resolution_id?: string
          })
        : null
    if (rejection === null || rejection.head_sha !== input.headSha) {
      return err(
        makeError('CONFLICT', `ticket task 当前是 ${preflightTask.status}，不允许执行 PR 裁决`),
      )
    }
    const prNum =
      typeof rejection.pr_number === 'number' ? rejection.pr_number : preflightBound.value.prNumber
    const alreadyClosedInDb = await asRole('keel_control', (c) =>
      hasPrClosedOnRejectEventInTx(c, preflightTask.id, prNum, input.headSha),
    )
    let closedNow = alreadyClosedInDb || rejection.pr_closed === true
    if (!alreadyClosedInDb) {
      if (preflightRemotePrClosed) {
        await asRole('keel_control', (c) =>
          recordPrClosedOnRejectInTx(c, {
            taskId: preflightTask.id,
            prNumber: prNum,
            headSha: input.headSha,
            actorId,
            reconciled: true,
          }),
        )
        closedNow = true
      } else if (input.mergeGateway?.closePullRequest !== undefined) {
        const closed = await input.mergeGateway.closePullRequest({
          repoId: preflightTask.repo_id,
          remoteUrl: repo.remote_url,
          prNumber: prNum,
        })
        if (!closed.ok) return closed
        if (closed.value) {
          await asRole('keel_control', (c) =>
            recordPrClosedOnRejectInTx(c, {
              taskId: preflightTask.id,
              prNumber: prNum,
              headSha: input.headSha,
              actorId,
            }),
          )
          closedNow = true
        }
      }
    }
    await asRole('keel_control', async (c) => {
      const node = await resolveLatestWorkflowNode(c, preflightTask.id)
      if (node !== null) {
        await convergeParentWorkflowOnRejectInTx(c, {
          workflowId: node.workflow_id,
          graphVersion: node.graph_version,
          now: input.now,
        })
      }
    })
    return ok({
      taskId: preflightTask.id,
      decision: 'reject',
      status: 'CANCELLED',
      prNumber: prNum,
      headSha: input.headSha,
      prClosed: closedNow,
      ...(rejection.resolution_id === undefined ? {} : { resolutionId: rejection.resolution_id }),
      controlGeneration: Number(preflightTask.control_generation),
      prReworkCount:
        'pr_rework_count' in preflightTask
          ? Number((preflightTask as { readonly pr_rework_count?: number }).pr_rework_count ?? 0)
          : 0,
    })
  }

  const sanitizedFeedback =
    input.decision === 'rework' ? sanitizeReviewCommentBody(rawFeedback).slice(0, 2000).trim() : ''
  if (input.decision === 'rework' && sanitizedFeedback === '') {
    return err(makeError('SCHEMA_VIOLATION', '退回返工的 feedback 去除标记与注释后不能为空'))
  }

  let prClosed = false
  try {
    const settled = await asRole(
      'keel_control',
      async (c): Promise<Result<ManagedPrDecisionResult>> => {
        const taskRow = (
          await c.query<ManagedTicketTask & { readonly pr_rework_count: number }>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
            [input.taskId],
          )
        ).rows[0]
        if (taskRow === undefined) return err(makeError('NOT_FOUND', '找不到 ticket task'))
        if (taskRow.status !== 'WAITING_HUMAN' && taskRow.status !== 'PR_READY') {
          return err(
            makeError('CONFLICT', `ticket task 当前已变为 ${taskRow.status}，不允许执行 PR 裁决`),
          )
        }
        if (taskRow.status === 'WAITING_HUMAN' && taskRow.pending_decision_id === null) {
          return err(makeError('CONFLICT', 'WAITING_HUMAN 任务缺少待决 decision request'))
        }
        if (
          input.expectedRequestId !== undefined &&
          taskRow.pending_decision_id !== input.expectedRequestId
        ) {
          return err(
            makeError(
              'CONFLICT',
              `待决请求 ${input.expectedRequestId} 已失效或不再是当前任务的活动决策`,
            ),
          )
        }

        const bound = await resolveBoundPrForTask(c, taskRow, input.headSha)
        if (!bound.ok) return bound

        const requestCategoryRow =
          taskRow.pending_decision_id === null
            ? null
            : ((
                await c.query<{ action_category: string }>(
                  `SELECT action_category FROM managed_decision_request
                 WHERE id=$1 AND revision=$2`,
                  [taskRow.pending_decision_id, taskRow.pending_decision_revision ?? 1],
                )
              ).rows[0] ?? null)

        if (input.decision === 'rework') {
          const currentReworkCount = Number(taskRow.pr_rework_count ?? 0)
          if (currentReworkCount >= maxRounds || taskRow.attempts >= taskRow.max_attempts) {
            const limitMessage =
              currentReworkCount >= maxRounds
                ? `PR_REWORK_LIMIT: 已达 PR 返工上限（${currentReworkCount}/${maxRounds}）`
                : `ATTEMPT_LIMIT: ticket 尝试预算不足（${taskRow.attempts}/${taskRow.max_attempts}），无法继续 PR 返工`
            await c.query(
              `UPDATE managed_ticket_task
             SET last_error=$2, updated_at=$3
             WHERE id=$1`,
              [taskRow.id, limitMessage, input.now],
            )
            await enqueueManagedTicketWriteback(c, {
              ticketTaskId: taskRow.id,
              event: 'waiting_human',
              now: input.now,
              requestId: `${taskRow.pending_decision_id ?? taskRow.id}:pr-rework-limit-${currentReworkCount}`,
              revision: taskRow.pending_decision_revision ?? 1,
              decisionKey: 'merge_pr.rework_limit',
              kind: 'approval',
              actionCategory: 'merge_pr.rework_limit',
              question: `PR #${bound.value.prNumber}（${input.headSha.slice(0, 8)}）收到退回返工请求，但${limitMessage}，继续停在 WAITING_HUMAN 等待人工处理。`,
              options: ['批准合并当前 PR（走受控 merge_pr）', '否决并关闭 PR / 取消任务'],
              rationale: limitMessage,
            })
            return err(makeError('CONFLICT', limitMessage))
          }
        }

        // 针对 approve 先完成全部证据、diff、review 与授权校验，再写入决议或阻塞既有动作，防止部分提交。
        let approvedReviewEvidenceDigest: string | null = null
        if (input.decision === 'approve') {
          if (bound.value.checkEvidenceDigest === null) {
            return err(
              makeError(
                'STALE_EVIDENCE',
                `PR #${bound.value.prNumber} 在提交 ${input.headSha} 缺少 READY check 证据，拒绝放行 merge_pr`,
              ),
            )
          }
          const diffValue = verifiedDiffDigest
          if (diffValue === null || bound.value.diffDigest !== diffValue) {
            return err(
              makeError(
                'STALE_EVIDENCE',
                '工作树 diff_digest 与 READY check target 不一致，拒绝放行',
              ),
            )
          }
          const review = await findQualifyingReviewStage(c, taskRow.id, input.headSha, diffValue)
          if (!review.ok) return review
          approvedReviewEvidenceDigest = review.value.evidenceDigest

          const policies = await listDelegationPoliciesInTx(c, taskRow.repo_id)
          const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
            taskId: taskRow.id,
            now: input.now,
          })
          const availableEvidence = await readTaskAvailableEvidence(c, {
            taskId: taskRow.id,
            headSha: input.headSha,
            diffDigest: diffValue,
          })
          const auth = authorizeAction(
            {
              project_id: taskRow.repo_id,
              action: 'merge_pr',
              environment: 'production',
              reversibility: 'partially_reversible',
              affected_resources: [repo.remote_url, `base:${repo.default_branch}`],
              attempts: 0,
              usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
              available_evidence: availableEvidence,
              now: input.now,
            },
            policies,
          )
          if (!auth.ok) {
            return err(makeError('PERMISSION_DENIED', auth.reason))
          }
        }

        const boundary = await blockPendingActionsInTx(
          c,
          input.taskId,
          `PR 裁决 (${input.decision}) by ${actorId}`,
          input.now,
        )

        let targetRequestId = taskRow.pending_decision_id
        let targetRequestRevision = taskRow.pending_decision_revision ?? 1
        if (targetRequestId === null) {
          const opened = await openDecisionRequestForTicket(
            {
              task_id: taskRow.id,
              repo_id: taskRow.repo_id,
              stage: 'land',
              attempt: taskRow.attempts,
              decision_key: `merge-manual.${sha256CanonicalJson({
                taskId: taskRow.id,
                headSha: input.headSha,
                prNumber: bound.value.prNumber,
                controlGeneration: taskRow.control_generation,
              })}`,
              kind: 'approval',
              question: `PR #${bound.value.prNumber}（${input.headSha.slice(0, 8)}）收到人工/受控裁决：${input.decision}`,
              options: [
                '批准合并当前 PR（走受控 merge_pr）',
                '带修改意见退回 execute 返工',
                '否决并关闭 PR / 取消任务',
              ],
              option_specs: [
                {
                  text: '批准合并当前 PR（走受控 merge_pr）',
                  control_effect: 'approve_once',
                  action_kind: 'approve_merge',
                },
                {
                  text: '带修改意见退回 execute 返工',
                  control_effect: 'business_choice',
                  action_kind: 'rework_pr',
                },
                {
                  text: '否决并关闭 PR / 取消任务',
                  control_effect: 'stop_and_wait',
                  action_kind: 'reject_pr',
                },
              ],
              action_category: 'merge_pr.manual_approval',
              impact: {
                environment: 'production',
                reversibility: 'partially_reversible',
                affected_resources: [
                  repo.remote_url,
                  `branch:${bound.value.headBranch}`,
                  `base:${repo.default_branch}`,
                ],
              },
              workflow_digest: taskRow.package_digest,
              initial_status: 'PROCESSING',
            },
            input.now,
            c,
          )
          if (!opened.ok) return opened
          targetRequestId = opened.value.id
          targetRequestRevision = opened.value.revision
        }

        const rationale =
          input.decision === 'approve'
            ? reasonText || '人工确认批准放行受控合并'
            : input.decision === 'reject'
              ? reasonText || rawFeedback
              : sanitizedFeedback
        const matchedOptionId = await resolveOptionIdForPrDecisionInTx(
          c,
          targetRequestId,
          targetRequestRevision,
          prDecisionKind,
        )
        if (matchedOptionId === undefined) {
          return err(
            makeError(
              'CONFLICT',
              `决策请求 ${targetRequestId} rev=${targetRequestRevision} 缺少与 ${prDecisionKind} 匹配的选项，拒绝默认回退首项`,
            ),
          )
        }
        const resolution = await resolveDecisionRequestByHumanInTx(c, {
          requestId: targetRequestId,
          revision: targetRequestRevision,
          optionId: matchedOptionId,
          rationale,
          actorId,
          now: input.now,
        })
        const resolvedDecision = {
          request_id: resolution.request_id,
          request_revision: resolution.request_revision,
          resolution_id: resolution.id,
          digest: resolution.context_digest,
        }

        const workflowNode = await resolveLatestWorkflowNode(c, taskRow.id)
        const nextControlGeneration = Number(taskRow.control_generation) + 1

        if (input.decision === 'approve') {
          const diffValue = verifiedDiffDigest
          const checkEvidenceDigest = bound.value.checkEvidenceDigest
          if (
            diffValue === null ||
            checkEvidenceDigest === null ||
            approvedReviewEvidenceDigest === null
          ) {
            return err(makeError('STALE_EVIDENCE', 'merge_pr 门禁证据不完整，拒绝放行'))
          }

          const approvedTier = approvedTierFromActionCategory(requestCategoryRow?.action_category)
          const slot = await acquireMergeQueueSlotInTx(c, {
            repoId: taskRow.repo_id,
            baseBranch: repo.default_branch,
            holderTaskId: taskRow.id,
            holderHeadSha: input.headSha,
            baseSha: bound.value.baseSha ?? null,
            integrationTreeSha: bound.value.integrationTreeSha ?? null,
            now: input.now,
          })
          if (!slot.acquired) {
            return err(
              makeError(
                'CONFLICT',
                `仓库目标分支 ${repo.default_branch} 合并队列正由任务 ${slot.holderTaskId} 占用，请稍后重试放行`,
              ),
            )
          }
          const enqueued = await enqueueMergeActionIntent(c, {
            task_id: taskRow.id,
            project_id: taskRow.repo_id,
            repo_id: taskRow.repo_id,
            remote_url: repo.remote_url,
            base_branch: repo.default_branch,
            head_branch: bound.value.headBranch,
            head_sha: input.headSha,
            ...(bound.value.baseSha ? { base_sha: bound.value.baseSha } : {}),
            ...(bound.value.integrationTreeSha
              ? { integration_tree_sha: bound.value.integrationTreeSha }
              : {}),
            diff_digest: diffValue,
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [repo.remote_url, `base:${repo.default_branch}`],
            pr_title: `Merge PR #${bound.value.prNumber}: ${taskRow.ticket_title}`,
            pr_body: `Human-approved Merge PR #${bound.value.prNumber} (${bound.value.prUrl}) for ticket ${taskRow.ticket_id} at ${input.headSha}`,
            pr_number: bound.value.prNumber,
            merge_method: repo.merge_method,
            delete_branch: repo.delete_branch_on_merge,
            review_evidence_digest: approvedReviewEvidenceDigest,
            check_evidence_digest: checkEvidenceDigest,
            merge_slot_lease_token: slot.slot.lease_token,
            merge_slot_generation: slot.slot.lease_generation,
            ...(resolvedDecision === undefined ? {} : { decision: resolvedDecision }),
            allowedFromStatuses: ['WAITING_HUMAN', 'PR_READY'],
            clearPendingDecision: true,
            incrementControlGeneration: true,
            extraHandoff: {
              ...(resolvedDecision === undefined
                ? {}
                : {
                    last_decision: {
                      ...resolvedDecision,
                      control_generation: nextControlGeneration,
                    },
                  }),
              pr_decision_approval: {
                ...(resolvedDecision ?? {
                  request_id: null,
                  request_revision: null,
                  resolution_id: null,
                  digest: null,
                }),
                head_sha: input.headSha,
                pr_number: bound.value.prNumber,
                approved_tier: approvedTier,
                review_evidence_digest: approvedReviewEvidenceDigest,
                approved_at: input.now,
                actor_id: actorId,
                ...(reasonText === '' ? {} : { reason: reasonText }),
              },
            },
            created_at: input.now,
          })
          await attachMergeQueueIntentInTx(c, {
            repoId: taskRow.repo_id,
            baseBranch: repo.default_branch,
            holderTaskId: taskRow.id,
            intentId: enqueued.intentId,
            leaseToken: slot.slot.lease_token,
            now: input.now,
          })

          if (workflowNode !== null) {
            await c.query(
              `UPDATE managed_workflow_node
             SET status='WAITING_GATEWAY', last_error=NULL, updated_at=$2
             WHERE id=$1 AND status IN ('WAITING_HUMAN','PR_READY','READY','FAILED')`,
              [workflowNode.id, input.now],
            )
            await syncManagedWorkflowStatusInTx(
              c,
              workflowNode.workflow_id,
              'WAITING_GATEWAY',
              'AggregateWaitingGateway',
              {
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
                updatedAt: input.now,
              },
            )
          }
          await ticketEvent(c, taskRow.id, 'ManagedPrDecisionResolved', {
            decision: 'approve',
            prNumber: bound.value.prNumber,
            headSha: input.headSha,
            actorId,
            approvedTier,
            resolutionId: resolvedDecision?.resolution_id ?? null,
            actionIntentId: enqueued.intentId,
            outboxId: enqueued.outboxId,
            controlGeneration: nextControlGeneration,
            ...boundary,
          })

          return ok({
            taskId: taskRow.id,
            decision: 'approve',
            status: 'MERGING',
            prNumber: bound.value.prNumber,
            headSha: input.headSha,
            prClosed: false,
            ...(resolvedDecision === undefined
              ? {}
              : { resolutionId: resolvedDecision.resolution_id }),
            actionIntentId: enqueued.intentId,
            outboxId: enqueued.outboxId,
            controlGeneration: nextControlGeneration,
            prReworkCount: Number(taskRow.pr_rework_count ?? 0),
          })
        }

        if (input.decision === 'reject') {
          const rejectReason = reasonText || rawFeedback
          const initialPrClosed = preflightRemotePrClosed
          assertManagedTicketStatusTransition(taskRow.status, 'CANCELLED', 'CancelTicket')
          await c.query(
            `UPDATE managed_ticket_task
           SET status='CANCELLED',
               control_generation=$2,
               pending_decision_id=NULL,
               pending_decision_revision=NULL,
               lease_token=NULL,
               lease_until=NULL,
               last_error=$3,
               handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
               updated_at=$5
           WHERE id=$1`,
            [
              taskRow.id,
              nextControlGeneration,
              `PR_REJECTED: ${rejectReason}`,
              JSON.stringify({
                pr_decision_rejection: {
                  pr_number: bound.value.prNumber,
                  head_sha: input.headSha,
                  pr_closed: initialPrClosed,
                  reason: rejectReason,
                  actor_id: actorId,
                  rejected_at: input.now,
                  ...(resolvedDecision === undefined
                    ? {}
                    : { resolution_id: resolvedDecision.resolution_id }),
                },
              }),
              input.now,
            ],
          )
          await closeOpenCheckTargetsOnTerminalInTx(
            c,
            taskRow.id,
            `TASK_TERMINAL_PRUNED: PR_REJECTED: ${rejectReason}`,
            input.now,
          )
          await c.query(
            `UPDATE managed_decision_request
           SET status='CANCELLED', updated_at=$2
           WHERE managed_ticket_task_id=$1
             AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
            [taskRow.id, input.now],
          )
          if (workflowNode !== null) {
            if (workflowNode.status === 'FAILED') {
              await c.query(
                `UPDATE managed_workflow_node
                 SET status='READY', last_error=NULL, updated_at=$2
                 WHERE id=$1 AND status='FAILED'`,
                [workflowNode.id, input.now],
              )
            }
            await c.query(
              `UPDATE managed_workflow_node
               SET status='CANCELLED', last_error=$2, updated_at=$3
               WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
              [workflowNode.id, `PR_REJECTED: ${rejectReason}`, input.now],
            )
            await releaseSingleNodeIssueClaimsInTx(c, workflowNode.id, input.now)
            await convergeParentWorkflowOnRejectInTx(c, {
              workflowId: workflowNode.workflow_id,
              graphVersion: workflowNode.graph_version,
              now: input.now,
              writebackReason: `PR #${bound.value.prNumber}（${input.headSha.slice(0, 8)}）已人工否决并取消：${rejectReason}`,
            })
          }
          if (initialPrClosed) {
            await recordPrClosedOnRejectInTx(c, {
              taskId: taskRow.id,
              prNumber: bound.value.prNumber,
              headSha: input.headSha,
              actorId,
              reconciled: true,
            })
          }
          await ticketEvent(c, taskRow.id, 'ManagedTicketCancelled', {
            reason: `PR_REJECTED: ${rejectReason}`,
            controlGeneration: nextControlGeneration,
            prNumber: bound.value.prNumber,
            headSha: input.headSha,
            prClosed: initialPrClosed,
            ...boundary,
          })
          await ticketEvent(c, taskRow.id, 'ManagedPrDecisionResolved', {
            decision: 'reject',
            prNumber: bound.value.prNumber,
            headSha: input.headSha,
            prClosed: initialPrClosed,
            actorId,
            reason: rejectReason,
            resolutionId: resolvedDecision?.resolution_id ?? null,
            controlGeneration: nextControlGeneration,
            ...boundary,
          })
          return ok({
            taskId: taskRow.id,
            decision: 'reject',
            status: 'CANCELLED',
            prNumber: bound.value.prNumber,
            headSha: input.headSha,
            prClosed: initialPrClosed,
            ...(resolvedDecision === undefined
              ? {}
              : { resolutionId: resolvedDecision.resolution_id }),
            controlGeneration: nextControlGeneration,
            prReworkCount: Number(taskRow.pr_rework_count ?? 0),
          })
        }

        // decision === 'rework'
        const nextReworkCount = Number(taskRow.pr_rework_count ?? 0) + 1
        await c.query(
          `UPDATE managed_check_target
         SET status='FAILED', last_error='SUPERSEDED_BY_PR_REWORK', updated_at=$2
         WHERE task_id=$1 AND status IN ('PENDING','CHECKING')`,
          [taskRow.id, input.now],
        )
        await c.query(
          `UPDATE managed_decision_request
         SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
          [taskRow.id, input.now],
        )
        if (workflowNode !== null) {
          await invalidateNodeEvidence(
            c,
            workflowNode.workflow_id,
            workflowNode.id,
            'human PR rework requested',
            ['verify', 'review', 'land'],
          )
          await c.query(
            `UPDATE managed_workflow_node
           SET status='READY', last_error=NULL, updated_at=$2
           WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
            [workflowNode.id, input.now],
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
            updatedAt: input.now,
          })
        }
        const prReworkHandoff = {
          pr_number: bound.value.prNumber,
          pr_url: bound.value.prUrl,
          head_sha: input.headSha,
          round: nextReworkCount,
          limit: maxRounds,
          source: 'human_decision',
          reviewer: actorId,
          feedback: sanitizedFeedback,
          requested_at: input.now,
        }
        assertManagedTicketStatusTransition(taskRow.status, 'READY')
        await c.query(
          `UPDATE managed_ticket_task
         SET status='READY',
             current_stage='execute',
             control_generation=$2,
             pr_rework_count=$3,
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=(COALESCE(handoff,'{}'::jsonb) - 'pr_decision_approval' - 'external_pr_review' - 'live_pr_observation') || $4::jsonb,
             updated_at=$5
         WHERE id=$1`,
          [
            taskRow.id,
            nextControlGeneration,
            nextReworkCount,
            JSON.stringify(
              buildReworkHandoffPatch(
                {
                  kind: 'pr_review',
                  base_sha: taskRow.baseline_commit,
                  head_sha: input.headSha,
                  round: nextReworkCount,
                  limit: maxRounds,
                  feedback_facts: prReworkHandoff,
                  requested_at: input.now,
                },
                {
                  ...(resolvedDecision === undefined
                    ? {}
                    : {
                        last_decision: {
                          ...resolvedDecision,
                          control_generation: nextControlGeneration,
                        },
                      }),
                  pr_rework: prReworkHandoff,
                },
              ),
            ),
            input.now,
          ],
        )
        await ticketEvent(c, taskRow.id, 'ManagedPrReworkRequested', {
          ...prReworkHandoff,
          controlGeneration: nextControlGeneration,
          ...boundary,
        })
        await ticketEvent(c, taskRow.id, 'ManagedPrDecisionResolved', {
          decision: 'rework',
          prNumber: bound.value.prNumber,
          headSha: input.headSha,
          actorId,
          feedback: sanitizedFeedback,
          round: nextReworkCount,
          limit: maxRounds,
          resolutionId: resolvedDecision?.resolution_id ?? null,
          controlGeneration: nextControlGeneration,
          ...boundary,
        })

        return ok({
          taskId: taskRow.id,
          decision: 'rework',
          status: 'READY',
          prNumber: bound.value.prNumber,
          headSha: input.headSha,
          prClosed: false,
          ...(resolvedDecision === undefined
            ? {}
            : { resolutionId: resolvedDecision.resolution_id }),
          controlGeneration: nextControlGeneration,
          prReworkCount: nextReworkCount,
        })
      },
    )
    if (!settled.ok) return settled

    // 仅在数据库事务已通过锁与 expectedRequestId CAS 提交 CANCELLED 之后再关闭远端 PR，避免竞态误关。
    if (
      settled.value.decision === 'reject' &&
      !settled.value.prClosed &&
      input.mergeGateway?.closePullRequest !== undefined
    ) {
      const closed = await input.mergeGateway.closePullRequest({
        repoId: preflightTask.repo_id,
        remoteUrl: repo.remote_url,
        prNumber: settled.value.prNumber,
      })
      if (!closed.ok) return closed
      prClosed = closed.value
      if (prClosed) {
        await asRole('keel_control', (c) =>
          recordPrClosedOnRejectInTx(c, {
            taskId: settled.value.taskId,
            prNumber: settled.value.prNumber,
            headSha: input.headSha,
            actorId,
          }),
        )
        return ok({ ...settled.value, prClosed: true })
      }
    }
    return settled
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '执行 PR 阶段决策失败'))
  }
}
