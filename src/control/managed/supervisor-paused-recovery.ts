/**
 * 天问监督器 PAUSED 态技术故障确定性恢复模块（#592）。
 *
 * 职责边界：
 *   - 处理可由当前本地工作区、outbox/check_target 事实、远端只读观察与现行委托授权直接收敛的 PAUSED 场景：
 *     1. `CHECK_TIMEOUT:`（PR_OPENED / CHECKING 检查超时暂停）
 *     2. `MISSING_CHECK_TARGET:`（存在已验证 push_and_pr 成功回执与开放 PR，且现行授权有效）
 *     3. `PR_READY_STALLED:`（合并前只读门槛暂态失败冷却到期重评，保留本地未提交 WIP）
 *     4. `ACTION_BLOCKED:`（仅技术前置阻断在现场与授权均满足时重排）
 *     5. `ACTION_FAILED:`（gateway_same_head_fallback 同一 SHA 有界只读复核与重武装）
 *     6. `HEAD_DRIFT_LIMIT` 到期冷却（先只读当前 PR 状态，仅在持续漂移/不可读时延长或终结）
 *   - 绝不绕过人工暂停、撤销策略、根预算或遗失工作区 WIP 保护。
 */

import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import { syncTicketBranchWithBase } from '../../fact/git-push.js'
import {
  MANAGED_MERGE_CONFLICT_SYNC_LIMIT,
  MANAGED_PURE_BASE_SYNC_LIMIT,
  resolveCheckTimeoutMs,
  resolveGitRemoteTimeoutMs,
} from '../../shared/managed-limits.js'
import { readRuntimeVersion } from '../../shared/runtime-version.js'
import { hasConfiguredMergeGateway, reconcileAction } from './action-gateway.js'
import {
  canReissueCheckPermitForCurrentGenerationInTx,
  getActionIntent,
  getActionOutbox,
  getActionOutboxMergeSlotBinding,
  getRepoBinding,
  hasLiveAuthorityForReconcileInTx,
  rebindCheckTargetPermitIfNeededInTx,
  reissueConsumedCheckPermitForCurrentGenerationInTx,
} from './action-store.js'
import { deriveRepoOwnerBudgetCaps, evaluateOwnerBudgetGate } from './adaptive-rescue-policy.js'
import {
  isAnyPolicyRevocationBlocked,
  resolveAutonomyRuntimeCapabilities,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
} from './budget-evidence.js'
import { recoverFailedPrChecks } from './check-rework.js'
import {
  checkAuthorizationAvailable,
  insertCheckTarget,
  lockCheckTargetForRecovery,
  supersedeStaleCheckTargetsInTx,
} from './check-store.js'
import { getDecisionRequest } from './decision-store.js'
import {
  DEFAULT_NON_BUSINESS_COOLDOWN_MS,
  hasActiveDelegatedMergeAuthority,
  MAX_NON_BUSINESS_COOLDOWN_RETRIES,
  MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS,
  type NonBusinessExitMetadata,
  readNonBusinessExitState,
} from './escalation-policy.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { isManualPauseError } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { classifyMergedObservation } from './merge-observation.js'
import { classifyMergeConflict, releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import { lockGuardedTaskForRecoveryInTx } from './recovery-primitives.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import {
  observeLiveSameHeadChecks,
  settleSameHeadCheckTargetReadyInTx,
} from './same-head-check-settlement.js'
import { restoreSameHeadStageAndWorkflowEvidenceInTx } from './same-head-evidence.js'
import { mergeSupervisionHandoffJson } from './supervisor-handoff.js'
import {
  computeSqlEpochTagInTx,
  type SelectedAnomalyCandidate,
  sanitizeSupervisionText,
  type TianwenSupervisorDeps,
  type TianwenSupervisorTickResult,
} from './supervisor-scanner.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, objectRecord, ticketEvent } from './ticket-store.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

const VALID_SHA = /^[a-f0-9]{40}$/
const PR_READY_STALLED_COOLDOWN_MS = 60_000
const MERGE_SYNC_RECOVERY_COOLDOWN_MS = 60_000
const MAX_GATEWAY_TECHNICAL_RECHECKS = 2

interface IntentCheckTargetLock {
  readonly id: string
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly reobserve_deadline_at: string | null
  readonly pr_number: number
  readonly pr_url: string
}

async function lockIntentCheckTargetInTx(
  c: PoolClient,
  actionIntentId: string,
): Promise<IntentCheckTargetLock | null> {
  const row = (
    await c.query<IntentCheckTargetLock>(
      `SELECT id, status, reobserve_deadline_at::text AS reobserve_deadline_at, pr_number, pr_url
       FROM managed_check_target
       WHERE action_intent_id=$1
       FOR UPDATE`,
      [actionIntentId],
    )
  ).rows[0]
  return row ?? null
}

function targetRecoveryTaskStatus(
  target: IntentCheckTargetLock | null,
): 'PR_OPENED' | 'PR_READY' | null {
  if (target === null) return 'PR_OPENED'
  if (target.status === 'READY') return 'PR_READY'
  if (target.status === 'PENDING' || target.status === 'CHECKING') return 'PR_OPENED'
  return target.reobserve_deadline_at === null ? 'PR_OPENED' : null
}

async function upsertOrRebindIntentCheckTargetInTx(
  c: PoolClient,
  input: {
    readonly existingTarget: IntentCheckTargetLock | null
    readonly newPermit: Awaited<
      ReturnType<typeof reissueConsumedCheckPermitForCurrentGenerationInTx>
    >
    readonly intent: NonNullable<Awaited<ReturnType<typeof getActionIntent>>>
    readonly prReceipt: { readonly number: number; readonly url: string }
    readonly now: string
  },
): Promise<void> {
  const { existingTarget, newPermit, intent, prReceipt, now } = input
  if (newPermit === null) {
    throw new Error('CHECK_TARGET_REBUILD_MISSING_PERMIT')
  }
  if (existingTarget === null) {
    const repo = await getRepoBinding(intent.repo_id, c)
    const timeoutMs = resolveCheckTimeoutMs(repo?.check_timeout_ms)
    await insertCheckTarget(
      c,
      newPermit,
      intent,
      prReceipt,
      new Date(Date.parse(now) + timeoutMs).toISOString(),
      now,
    )
    return
  }
  if (existingTarget.status === 'FAILED') {
    await c.query(
      `UPDATE managed_check_target
       SET status='PENDING',
           failure_kind=NULL,
           last_error=NULL,
           next_attempt_at=$6,
           reobserve_deadline_at=$6::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
           permit_id=$2,
           authorization_id=$3,
           authorization_version=$4,
           required_checks=$5::jsonb,
           updated_at=$6
       WHERE id=$1`,
      [
        existingTarget.id,
        newPermit.id,
        newPermit.authorization.id,
        newPermit.authorization.version,
        JSON.stringify(newPermit.required_checks),
        now,
      ],
    )
    return
  }
  await c.query(
    `UPDATE managed_check_target
     SET permit_id=$2, authorization_id=$3, authorization_version=$4,
         required_checks=$5::jsonb, updated_at=$6
     WHERE id=$1`,
    [
      existingTarget.id,
      newPermit.id,
      newPermit.authorization.id,
      newPermit.authorization.version,
      JSON.stringify(newPermit.required_checks),
      now,
    ],
  )
}

async function settleFailedOutboxMergedInTx(
  c: PoolClient,
  outboxId: string,
  prNumber: number,
  prUrl: string,
  resultJson: Record<string, unknown>,
  now: string,
): Promise<boolean> {
  // managed_action_outbox_guard 允许 FAILED -> PENDING -> LEASED -> EXECUTING -> SUCCEEDED。
  const toPending = await c.query(
    `UPDATE managed_action_outbox
     SET status='PENDING', lease_token=NULL, lease_until=NULL, last_error=NULL,
         next_attempt_at=$2, updated_at=$2
     WHERE id=$1 AND status='FAILED'`,
    [outboxId, now],
  )
  if (toPending.rowCount !== 1) return false
  const toLeased = await c.query(
    `UPDATE managed_action_outbox SET status='LEASED', updated_at=$2 WHERE id=$1 AND status='PENDING'`,
    [outboxId, now],
  )
  if (toLeased.rowCount !== 1) return false
  const toExecuting = await c.query(
    `UPDATE managed_action_outbox SET status='EXECUTING', updated_at=$2 WHERE id=$1 AND status='LEASED'`,
    [outboxId, now],
  )
  if (toExecuting.rowCount !== 1) return false
  const toSucceeded = await c.query(
    `UPDATE managed_action_outbox
     SET status='SUCCEEDED', remote_kind='pull_request', remote_id=$2, remote_url=$3,
         result=$4::jsonb, last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=$5
     WHERE id=$1 AND status='EXECUTING'`,
    [outboxId, String(prNumber), prUrl, JSON.stringify(resultJson), now],
  )
  return toSucceeded.rowCount === 1
}

async function resumePausedTaskToPrReadyInTx(
  c: PoolClient,
  input: {
    readonly locked: ManagedTicketTask
    readonly headSha: string
    readonly handoff: Record<string, unknown>
    readonly anomaly: string
    readonly action: string
    readonly now: string
  },
): Promise<boolean> {
  const { locked, headSha, handoff, anomaly, action, now } = input
  const targetRow = (
    await c.query<{ id: string }>(
      `SELECT id FROM managed_check_target
       WHERE task_id=$1 AND head_sha=$2 AND status='READY' AND evidence_digest IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [locked.id, headSha],
    )
  ).rows[0]
  const ct = targetRow === undefined ? null : await lockCheckTargetForRecovery(c, targetRow.id)
  if (ct === null) return false
  const nextGen = Number(locked.control_generation) + 1
  assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'ReconcilePrReady')
  const restored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
    taskId: locked.id,
    headSha: ct.head_sha,
    diffDigest: ct.diff_digest,
    now,
    extraHandoffPatch: handoff,
  })
  const mergedHandoff = mergeSupervisionHandoffJson(restored.cleanedHandoff, {
    clearInfraBackoff: true,
    clearNonBusinessExit: true,
  })
  const taskForRebind = { ...locked, status: 'PR_READY' as const, control_generation: nextGen }
  await c.query(
    `UPDATE managed_ticket_task
     SET status='PR_READY', current_stage='land', control_generation=$2, lease_token=NULL, lease_until=NULL,
         last_error=NULL, handoff=$3::jsonb, updated_at=$4
     WHERE id=$1`,
    [locked.id, nextGen, mergedHandoff, now],
  )
  const rebound = await rebindCheckTargetPermitIfNeededInTx(c, taskForRebind, ct, now)
  if (!rebound.rebound && !(await checkAuthorizationAvailable(c, rebound.target, nextGen, now))) {
    throw new Error('PR_READY_PERMIT_REBIND_FAILED')
  }
  await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
  await moveWorkflowNodeAndSyncInTx(c, locked.id, 'PR_READY', null, now)
  await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
    anomaly,
    action,
    targetId: ct.id,
    controlGeneration: nextGen,
  })
  return true
}

export function pullRequestStatesForDeps(
  deps: TianwenSupervisorDeps,
): PullRequestStateGateway | undefined {
  if (deps.pullRequestStates !== undefined) return deps.pullRequestStates
  if (deps.actionDeps?.pullRequestStates !== undefined) return deps.actionDeps.pullRequestStates
  const candidate = deps.actionDeps?.pullRequests as Partial<PullRequestStateGateway> | undefined
  return candidate !== undefined && typeof candidate.getPullRequest === 'function'
    ? (candidate as PullRequestStateGateway)
    : undefined
}

/** 校验工作区干净且精确停在预期 HEAD 与 diff_digest 上，避免脏 WIP 被覆盖。 */
export async function verifyCleanWorktreeAtHead(input: {
  readonly worktreePath: string
  readonly baselineCommit: string
  readonly expectedHeadSha: string
  readonly expectedDiffDigest?: string
}): Promise<boolean> {
  if (!VALID_SHA.test(input.expectedHeadSha)) return false
  const wt = await inspectTicketWorktree(input.worktreePath)
  if (!wt.ok || !wt.value.clean || wt.value.head !== input.expectedHeadSha) {
    return false
  }
  if (input.expectedDiffDigest !== undefined) {
    const digest = await diffDigest(input.worktreePath, input.baselineCommit, input.expectedHeadSha)
    if (!digest.ok || digest.value !== input.expectedDiffDigest) return false
  }
  return true
}

export function extractPullRequestReceipt(
  resultValue: unknown,
): { readonly number: number; readonly url: string } | null {
  const pr = objectRecord(objectRecord(resultValue)?.pull_request)
  if (
    pr !== null &&
    typeof pr.number === 'number' &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0 &&
    typeof pr.url === 'string' &&
    pr.url.length > 0
  ) {
    return { number: pr.number, url: pr.url }
  }
  return null
}

async function lockPausedTechnicalTaskInTx(
  c: PoolClient,
  taskId: string,
  expectedGeneration: number,
  expectedPrefix: string,
  now: string,
): Promise<ManagedTicketTask | null> {
  const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
  if (!wfLock.ok) return null
  const locked = await lockGuardedTaskForRecoveryInTx(c, {
    taskId,
    expectedStatus: 'PAUSED',
    expectedGeneration,
    rejectManualPause: true,
  })
  if (
    locked === null ||
    locked.lease_token !== null ||
    locked.last_error?.startsWith(expectedPrefix) !== true
  ) {
    return null
  }
  if (locked.pending_decision_id !== null && locked.pending_decision_revision !== null) {
    const req = await getDecisionRequest(
      locked.pending_decision_id,
      locked.pending_decision_revision,
      c,
    )
    if (
      req !== null &&
      ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(req.status) &&
      !(req.expires_at !== undefined && Date.parse(req.expires_at) <= Date.parse(now))
    ) {
      return null
    }
  }
  return locked
}

async function recoverPausedMissingCheckTarget(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined) return null

  const receipt = await asRole('keel_control', async (c) => {
    const ob = (
      await c.query<{ intent_id: string; result: unknown }>(
        `SELECT i.id AS intent_id, o.result
         FROM managed_action_intent i
         JOIN managed_action_outbox o ON o.action_intent_id = i.id
         WHERE i.task_id=$1 AND i.action='push_and_pr' AND o.status='SUCCEEDED'
         ORDER BY o.updated_at DESC, o.created_at DESC
         LIMIT 1`,
        [candidate.task.id],
      )
    ).rows[0]
    if (ob === undefined) return null
    const intent = await getActionIntent(ob.intent_id, c)
    if (intent === null) return null
    let prReceipt = extractPullRequestReceipt(ob.result)
    if (prReceipt === null) {
      const existing = (
        await c.query<{ pr_number: number; pr_url: string }>(
          `SELECT pr_number, pr_url FROM managed_check_target
           WHERE task_id=$1 AND head_sha=$2
           ORDER BY created_at DESC LIMIT 1`,
          [candidate.task.id, intent.head_sha],
        )
      ).rows[0]
      if (existing !== undefined) {
        prReceipt = { number: existing.pr_number, url: existing.pr_url }
      }
    }
    return prReceipt === null ? null : { intent, prReceipt }
  })
  if (receipt === null) return null

  const cleanWorktree = await verifyCleanWorktreeAtHead({
    worktreePath: candidate.task.worktree_path,
    baselineCommit: candidate.task.baseline_commit,
    expectedHeadSha: receipt.intent.head_sha,
    expectedDiffDigest: receipt.intent.diff_digest,
  })
  if (!cleanWorktree) return null

  const livePr = await pullRequestStates.getPullRequest({
    repoId: candidate.task.repo_id,
    remoteUrl: receipt.intent.remote_url,
    number: receipt.prReceipt.number,
  })
  if (
    !livePr.ok ||
    livePr.value.state !== 'open' ||
    livePr.value.merged ||
    livePr.value.headSha !== receipt.intent.head_sha ||
    livePr.value.baseBranch !== receipt.intent.base_branch
  ) {
    return null
  }

  const rebuilt = await asRole(
    'keel_control',
    async (c): Promise<'PR_OPENED' | 'PR_READY' | null> => {
      const locked = await lockPausedTechnicalTaskInTx(
        c,
        candidate.task.id,
        Number(candidate.task.control_generation),
        'MISSING_CHECK_TARGET:',
        now,
      )
      if (locked === null) return null
      const intentTarget = await lockIntentCheckTargetInTx(c, receipt.intent.id)
      const nextTaskStatus = targetRecoveryTaskStatus(intentTarget)
      if (nextTaskStatus === null) return null

      const nextGen = Number(locked.control_generation) + 1
      const newPermit = await reissueConsumedCheckPermitForCurrentGenerationInTx(c, {
        task: locked,
        intent: receipt.intent,
        expectedControlGeneration: nextGen,
        now,
      })
      if (newPermit === null) return null

      assertManagedTicketStatusTransition(
        locked.status,
        nextTaskStatus,
        nextTaskStatus === 'PR_READY' ? 'ReconcilePrReady' : 'ReconcilePrOpened',
      )
      await c.query(
        `UPDATE managed_ticket_task
       SET status=$2, control_generation=$3, lease_token=NULL, lease_until=NULL,
           last_error=NULL, updated_at=$4
       WHERE id=$1`,
        [locked.id, nextTaskStatus, nextGen, now],
      )
      await supersedeStaleCheckTargetsInTx(c, locked.id, receipt.intent.head_sha, now)
      await upsertOrRebindIntentCheckTargetInTx(c, {
        existingTarget: intentTarget,
        newPermit,
        intent: receipt.intent,
        prReceipt: { number: livePr.value.number, url: livePr.value.url },
        now,
      })
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'missing_check_target',
        action: 'rebuild_missing_check_target',
        prNumber: livePr.value.number,
        headSha: receipt.intent.head_sha,
        targetStatus: nextTaskStatus,
        controlGeneration: nextGen,
      })
      return nextTaskStatus
    },
  )

  if (rebuilt === null) return null
  return {
    kind: 'deterministic_recovery',
    taskId: candidate.task.id,
    action: 'rebuild_missing_check_target',
    status: rebuilt,
    detail: `基于已验证 push_and_pr 回执与现行委托授权重建 check target，恢复为 ${rebuilt}`,
  }
}

async function extendPrReadyStalledCooldown(
  taskId: string,
  expectedGeneration: number,
  nextAttempts: number,
  nextRetryAt: string,
  detail: string,
  now: string,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const locked = await lockPausedTechnicalTaskInTx(
      c,
      taskId,
      expectedGeneration,
      'PR_READY_STALLED:',
      now,
    )
    if (locked === null) return false
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
           updated_at=$3
       WHERE id=$1`,
      [
        locked.id,
        JSON.stringify({
          pr_ready_stalled: {
            attempts: nextAttempts,
            next_retry_at: nextRetryAt,
            detail: detail.slice(0, 500),
            recorded_at: now,
          },
        }),
        now,
      ],
    )
    return true
  })
}

async function recoverPausedPrReadyStalled(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined) return null

  const stalledMeta = objectRecord(objectRecord(candidate.task.handoff)?.pr_ready_stalled)

  // 若存在旧的 UNCERTAIN merge_pr outbox，优先直接触发只读对账，避免未确认结果反复卡在 PR_READY_STALLED（#686-10）
  const uncertainMergeOutboxId = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{ outbox_id: string }>(
        `SELECT o.id AS outbox_id
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id = $1 AND i.action = 'merge_pr' AND o.status = 'UNCERTAIN'
         ORDER BY o.updated_at DESC
         LIMIT 1`,
        [candidate.task.id],
      )
    ).rows[0]
    return row?.outbox_id ?? null
  })
  if (uncertainMergeOutboxId !== null) {
    const readOnlyDenied = async <T>(): Promise<Result<T>> =>
      err(makeError('PERMISSION_DENIED', 'supervisor 对账不持有写操作能力'))
    const reconciled = await reconcileAction(uncertainMergeOutboxId, {
      push: {
        inspect: async () => ok({ state: 'absent', headSha: null }),
        push: readOnlyDenied,
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: readOnlyDenied,
      },
      pullRequestStates,
      now: () => now,
    }).catch(() => null)
    if (reconciled?.ok && reconciled.value.status !== 'UNCERTAIN') {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'reconcile_uncertain_merge_pr',
        status: reconciled.value.status,
        detail: `PR_READY_STALLED 先行对账未决 merge_pr（${uncertainMergeOutboxId}）-> ${reconciled.value.status}`,
      }
    }
  }
  const prevAttempts =
    typeof stalledMeta?.attempts === 'number' && Number.isFinite(stalledMeta.attempts)
      ? stalledMeta.attempts
      : 1
  if (prevAttempts >= MAX_NON_BUSINESS_COOLDOWN_RETRIES) return null
  if (
    typeof stalledMeta?.next_retry_at === 'string' &&
    Number.isFinite(Date.parse(stalledMeta.next_retry_at)) &&
    Date.parse(stalledMeta.next_retry_at) > Date.parse(now)
  ) {
    return null
  }

  const readyTarget = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{ id: string }>(
        `SELECT id FROM managed_check_target
         WHERE task_id=$1 AND status='READY' AND evidence_digest IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
        [candidate.task.id],
      )
    ).rows[0]
    return row === undefined ? null : lockCheckTargetForRecovery(c, row.id)
  })
  if (readyTarget === null) return null

  const cleanWorktree = await verifyCleanWorktreeAtHead({
    worktreePath: candidate.task.worktree_path,
    baselineCommit: candidate.task.baseline_commit,
    expectedHeadSha: readyTarget.head_sha,
    expectedDiffDigest: readyTarget.diff_digest,
  })
  if (!cleanWorktree) return null

  const livePr = await pullRequestStates.getPullRequest({
    repoId: candidate.task.repo_id,
    remoteUrl: readyTarget.remote_url,
    number: readyTarget.pr_number,
  })
  const expectedGeneration = Number(candidate.task.control_generation)
  if (!livePr.ok) {
    const nowMs = Date.parse(now)
    const hintMs = livePr.error.rateLimit?.notBeforeMs
    const backoffMs =
      hintMs !== undefined && Number.isFinite(hintMs) && hintMs > nowMs
        ? hintMs
        : nowMs + PR_READY_STALLED_COOLDOWN_MS * 2 ** Math.min(3, prevAttempts - 1)
    const nextRetryAt = new Date(backoffMs).toISOString()
    const extended = await extendPrReadyStalledCooldown(
      candidate.task.id,
      expectedGeneration,
      prevAttempts + 1,
      nextRetryAt,
      livePr.error.detail,
      now,
    )
    if (!extended) return null
    return {
      kind: 'cooldown',
      taskId: candidate.task.id,
      action: 'pr_ready_stalled_backoff',
      status: 'PAUSED',
      detail: `PR #${readyTarget.pr_number} 远端只读仍受阻（${sanitizeSupervisionText(livePr.error.detail, 200)}），延后重评`,
    }
  }

  if (
    livePr.value.state === 'open' &&
    !livePr.value.merged &&
    livePr.value.headSha !== null &&
    livePr.value.headSha !== readyTarget.head_sha
  ) {
    const drifted = await reconcileTicketHeadDrift({
      taskId: candidate.task.id,
      remoteUrl: readyTarget.remote_url,
      baseBranch: readyTarget.base_branch,
      headBranch: readyTarget.head_branch,
      prNumber: readyTarget.pr_number,
      targetId: readyTarget.id,
      trigger: 'merge_controller',
      pullRequestStates,
      now,
    })
    if (!drifted.ok) return null
    if (drifted.value.outcome !== 'unchanged') {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'recheck_stalled_pr_ready_drift',
        status: drifted.value.status,
        detail: `PR_READY_STALLED 远端已推进至新提交，按 head drift 规则收敛至 ${drifted.value.status}`,
      }
    }
  }
  if (livePr.value.state !== 'open' || livePr.value.merged) return null

  // 若存在旧 FAILED/BLOCKED 的 merge_pr outbox 缺失 remoteEffectUnknown=false，先基于刚确认的远端 open && !merged 事实落只读对账标记（#686-10）。
  const staleFailedMergeOutboxes = await asRole('keel_control', async (c) => {
    const updated = await c.query<{ id: string }>(
      `UPDATE managed_action_outbox o
       SET result = COALESCE(o.result, '{}'::jsonb) || $2::jsonb,
           updated_at = $3
       FROM managed_action_intent i
       WHERE i.id = o.action_intent_id
         AND i.task_id = $1
         AND i.action = 'merge_pr'
         AND o.status IN ('FAILED', 'BLOCKED')
         AND COALESCE(o.result->>'remoteEffectUnknown', '') <> 'false'
         AND COALESCE(o.result->'operational_fact'->>'remoteEffectUnknown', '') <> 'false'
         AND COALESCE(o.result->'merge_attempt'->>'dispatch_phase', '') <> 'not_dispatched'
         AND NOT (
           o.result->'merge_attempt'->>'mode' = 'native_merge_queue'
           AND o.result->'queue_observation'->>'state' = 'not_queued'
         )
       RETURNING o.id`,
      [
        candidate.task.id,
        JSON.stringify({
          remoteEffectUnknown: false,
          reconciled_not_merged: true,
          reconciled_at: now,
          pr_state: 'open',
          pr_head_sha: livePr.value.headSha,
        }),
        now,
      ],
    )
    if (updated.rows.length > 0) {
      await ticketEvent(c, candidate.task.id, 'ManagedActionReconciled', {
        source: 'recoverPausedPrReadyStalled',
        outboxIds: updated.rows.map((r) => r.id),
        prNumber: readyTarget.pr_number,
        prState: 'open',
        merged: false,
        headSha: livePr.value.headSha,
      })
    }
    return updated.rows.length
  })
  void staleFailedMergeOutboxes

  const resumed = await asRole('keel_control', async (c) => {
    const locked = await lockPausedTechnicalTaskInTx(
      c,
      candidate.task.id,
      expectedGeneration,
      'PR_READY_STALLED:',
      now,
    )
    if (locked === null) return false
    const ct = await lockCheckTargetForRecovery(c, readyTarget.id)
    if (ct === null || ct.status !== 'READY' || ct.head_sha !== readyTarget.head_sha) return false

    const nextGen = Number(locked.control_generation) + 1
    assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'ReconcilePrReady')
    const baseHandoff = { ...(objectRecord(locked.handoff) ?? {}) }
    delete baseHandoff.pr_ready_stalled
    const taskForRebind = { ...locked, control_generation: nextGen }
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PR_READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
           last_error=NULL, handoff=$3::jsonb, updated_at=$4
       WHERE id=$1`,
      [locked.id, nextGen, JSON.stringify(baseHandoff), now],
    )
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, taskForRebind, ct, now)
    if (!rebound.rebound) {
      throw new Error('PR_READY_STALLED_REBIND_FAILED')
    }
    await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
    await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: 'stalled_pr_ready',
      action: 'resume_stalled_pr_ready',
      targetId: ct.id,
      controlGeneration: nextGen,
    })
    return true
  }).catch(() => false)

  if (!resumed) return null

  const mergeRes = await evaluateAndQueueMergeForReadyTicket({
    taskId: candidate.task.id,
    pullRequestStates,
    ...(deps.reviewRework === undefined ? {} : { reviewRework: deps.reviewRework }),
    now: () => now,
  })
  if (mergeRes.ok) {
    const decision = mergeRes.value[0]
    const outcomeStatus =
      decision === undefined || decision.outcome === 'SKIPPED' ? 'PR_READY' : decision.outcome
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'recheck_stalled_pr_ready',
      status: outcomeStatus,
      detail: `PR_READY_STALLED 技术门槛复核完成 -> ${outcomeStatus}`,
    }
  }

  const safeErr = sanitizeSupervisionText(mergeRes.error.detail, 800)
  await asRole('keel_control', async (c) => {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
    if (!wfLock.ok) return
    const locked = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [candidate.task.id],
      )
    ).rows[0]
    if (locked === undefined || locked.status !== 'PR_READY') return
    assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
    const nextGen = Number(locked.control_generation) + 1
    const nextRetryAt = new Date(
      Date.parse(now) + PR_READY_STALLED_COOLDOWN_MS * 2 ** Math.min(3, prevAttempts - 1),
    ).toISOString()
    const pauseReason = `PR_READY_STALLED: ${safeErr}`.slice(0, 2000)
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
           last_error=$3, handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb, updated_at=$5
       WHERE id=$1`,
      [
        locked.id,
        nextGen,
        pauseReason,
        JSON.stringify({
          pr_ready_stalled: {
            attempts: prevAttempts + 1,
            next_retry_at: nextRetryAt,
            detail: safeErr,
            recorded_at: now,
          },
        }),
        now,
      ],
    )
    await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, pauseReason, now)
    await ticketEvent(c, locked.id, 'ManagedTicketPaused', {
      code: 'PR_READY_STALLED',
      detail: pauseReason,
      attempts: prevAttempts + 1,
      nextRetryAt,
    })
  })
  return {
    kind: 'cooldown',
    taskId: candidate.task.id,
    action: 'pr_ready_stalled_backoff',
    status: 'PAUSED',
    detail: 'PR_READY_STALLED 复核仍遇暂态错误，已记录下次退避时间',
  }
}

async function recoverPausedGatewayBlock(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const gwPause = objectRecord(objectRecord(candidate.task.handoff)?.gateway_pause)
  if (
    gwPause === null ||
    gwPause.kind !== 'blocked' ||
    gwPause.attribution !== 'technical_precondition' ||
    typeof gwPause.outbox_id !== 'string' ||
    typeof gwPause.intent_id !== 'string' ||
    typeof gwPause.head_sha !== 'string'
  ) {
    return null
  }
  const supObj = objectRecord(objectRecord(candidate.task.handoff)?.supervision)
  const prevRechecks =
    typeof supObj?.gateway_technical_rechecks === 'number' ? supObj.gateway_technical_rechecks : 0
  if (prevRechecks >= MAX_GATEWAY_TECHNICAL_RECHECKS) return null

  const outbox = await getActionOutbox(gwPause.outbox_id)
  const intent = await getActionIntent(gwPause.intent_id)
  if (
    outbox === null ||
    intent === null ||
    outbox.status !== 'BLOCKED' ||
    outbox.action_intent_id !== intent.id ||
    intent.task_id !== candidate.task.id
  ) {
    return null
  }
  if (intent.action === 'merge_pr' && !hasConfiguredMergeGateway(deps.actionDeps)) {
    return null
  }
  const cleanWorktree = await verifyCleanWorktreeAtHead({
    worktreePath: candidate.task.worktree_path,
    baselineCommit: candidate.task.baseline_commit,
    expectedHeadSha: intent.head_sha,
    expectedDiffDigest: intent.diff_digest,
  })
  if (!cleanWorktree) return null

  const retried = await asRole(
    'keel_control',
    async (c): Promise<'WAITING_GATEWAY' | 'PR_READY' | null> => {
      const locked = await lockPausedTechnicalTaskInTx(
        c,
        candidate.task.id,
        Number(candidate.task.control_generation),
        'ACTION_BLOCKED:',
        now,
      )
      if (locked === null) return null
      const liveAuthority = await hasLiveAuthorityForReconcileInTx(c, { outbox, intent }, now)
      if (!liveAuthority) return null

      const baseSup = { ...(objectRecord(objectRecord(locked.handoff)?.supervision) ?? {}) }
      baseSup.gateway_technical_rechecks = prevRechecks + 1
      const nextHandoff = {
        ...(objectRecord(locked.handoff) ?? {}),
        supervision: baseSup,
        gateway_pause: {
          ...gwPause,
          rechecked_at: now,
        },
      }
      if (intent.action === 'merge_pr') {
        const resumed = await resumePausedTaskToPrReadyInTx(c, {
          locked,
          headSha: intent.head_sha,
          handoff: nextHandoff,
          anomaly: 'action_blocked_technical',
          action: 'recheck_gateway_technical_block',
          now,
        })
        return resumed ? 'PR_READY' : null
      }

      const obRes = await c.query(
        `UPDATE managed_action_outbox
       SET status='PENDING', last_error=NULL, lease_token=NULL, lease_until=NULL,
           permit_id=NULL, next_attempt_at=$2, updated_at=$2
       WHERE id=$1 AND status='BLOCKED'`,
        [outbox.id, now],
      )
      if (obRes.rowCount !== 1) return null

      assertManagedTicketStatusTransition(locked.status, 'WAITING_GATEWAY', 'ReconcileRetryGateway')
      const nextGen = Number(locked.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
       SET status='WAITING_GATEWAY', control_generation=$2, lease_token=NULL, lease_until=NULL,
           last_error=NULL, handoff=$3::jsonb, updated_at=$4
       WHERE id=$1`,
        [locked.id, nextGen, JSON.stringify(nextHandoff), now],
      )
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'action_blocked_technical',
        action: 'recheck_gateway_technical_block',
        outboxId: outbox.id,
        targetStatus: 'WAITING_GATEWAY',
        controlGeneration: nextGen,
      })
      return 'WAITING_GATEWAY'
    },
  ).catch(() => null)

  if (retried === null) return null
  if (retried === 'PR_READY') {
    const pullRequestStates = pullRequestStatesForDeps(deps)
    const mergeRes = await evaluateAndQueueMergeForReadyTicket({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
      ...(deps.reviewRework === undefined ? {} : { reviewRework: deps.reviewRework }),
      now: () => now,
    })
    const decision = mergeRes.ok ? mergeRes.value[0] : undefined
    const outcomeStatus =
      decision === undefined || decision.outcome === 'SKIPPED' ? 'PR_READY' : decision.outcome
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'recheck_gateway_technical_block',
      status: outcomeStatus,
      detail: `merge_pr 技术前置阻断已解除且现行授权有效，重新评估后进入 ${outcomeStatus}`,
    }
  }
  return {
    kind: 'deterministic_recovery',
    taskId: candidate.task.id,
    action: 'recheck_gateway_technical_block',
    status: retried,
    detail: `技术前置阻断已解除且现行授权有效，重置动作进入 ${retried}`,
  }
}

async function recoverPausedGatewaySameHeadFallback(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const fallback = objectRecord(objectRecord(candidate.task.handoff)?.gateway_same_head_fallback)
  if (
    fallback === null ||
    fallback.rearmed_at !== undefined ||
    typeof fallback.outbox_id !== 'string' ||
    typeof fallback.intent_id !== 'string' ||
    typeof fallback.head_sha !== 'string'
  ) {
    return null
  }
  const outbox = await getActionOutbox(fallback.outbox_id)
  const intent = await getActionIntent(fallback.intent_id)
  if (
    outbox === null ||
    intent === null ||
    outbox.status !== 'FAILED' ||
    outbox.action_intent_id !== intent.id ||
    intent.task_id !== candidate.task.id ||
    intent.head_sha !== fallback.head_sha
  ) {
    return null
  }
  const cleanWorktree = await verifyCleanWorktreeAtHead({
    worktreePath: candidate.task.worktree_path,
    baselineCommit: candidate.task.baseline_commit,
    expectedHeadSha: intent.head_sha,
    expectedDiffDigest: intent.diff_digest,
  })
  if (!cleanWorktree) return null

  if (intent.action === 'push_and_pr') {
    const actionDeps = deps.actionDeps
    if (
      actionDeps === undefined ||
      typeof actionDeps.pullRequests.findExistingPullRequest !== 'function'
    ) {
      return null
    }
    const existingPr = await actionDeps.pullRequests.findExistingPullRequest({
      repoId: intent.repo_id,
      remoteUrl: intent.remote_url,
      baseBranch: intent.base_branch,
      headBranch: intent.head_branch,
      expectedHeadSha: intent.head_sha,
      title: intent.pr_title,
      body: intent.pr_body,
    })
    if (!existingPr.ok) return null
    let observedHead: string | null = existingPr.value !== null ? intent.head_sha : null
    if (existingPr.value === null) {
      const inspected = await actionDeps.push.inspect({
        worktreePath: candidate.task.worktree_path,
        remoteUrl: intent.remote_url,
        headBranch: intent.head_branch,
      })
      if (!inspected.ok) return null
      if (inspected.value.state !== 'absent' && inspected.value.headSha !== intent.head_sha) {
        return null
      }
      observedHead = inspected.value.headSha === intent.head_sha ? intent.head_sha : null
    }
    const rearmed = await asRole('keel_control', async (c) => {
      const locked = await lockPausedTechnicalTaskInTx(
        c,
        candidate.task.id,
        Number(candidate.task.control_generation),
        'ACTION_FAILED:',
        now,
      )
      if (locked === null) return false
      if (!(await hasLiveAuthorityForReconcileInTx(c, { outbox, intent }, now))) return false
      const resultPatch =
        observedHead === null
          ? null
          : JSON.stringify({
              observed_push: {
                head_sha: observedHead,
                head_branch: intent.head_branch,
                observed_at: now,
              },
            })
      const obRes = await c.query(
        `UPDATE managed_action_outbox
         SET status='PENDING', last_error=NULL, lease_token=NULL, lease_until=NULL,
             permit_id=NULL, next_attempt_at=$2, updated_at=$2,
             result=CASE WHEN $3::jsonb IS NULL THEN result ELSE COALESCE(result,'{}'::jsonb) || $3::jsonb END
         WHERE id=$1 AND status='FAILED'`,
        [outbox.id, now, resultPatch],
      )
      if (obRes.rowCount !== 1) return false
      assertManagedTicketStatusTransition(locked.status, 'WAITING_GATEWAY', 'ReconcileRetryGateway')
      const nextGen = Number(locked.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_GATEWAY', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb, updated_at=$4
         WHERE id=$1`,
        [
          locked.id,
          nextGen,
          JSON.stringify({
            gateway_same_head_fallback: { ...fallback, rearmed_at: now },
          }),
          now,
        ],
      )
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'gateway_same_head_fallback',
        action: 'rearm_same_head_gateway',
        outboxId: outbox.id,
        observedPushHead: observedHead,
        controlGeneration: nextGen,
      })
      return true
    })
    if (!rearmed) return null
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'rearm_same_head_gateway',
      status: 'WAITING_GATEWAY',
      detail: '同头 fallback 在现行授权下有界重武装为 WAITING_GATEWAY（重推与建 PR 须重领许可）',
    }
  }

  // merge_pr 同头 fallback 恢复
  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined || intent.pr_number === undefined) return null
  const livePr = await pullRequestStates.getPullRequest({
    repoId: intent.repo_id,
    remoteUrl: intent.remote_url,
    number: intent.pr_number,
  })
  if (!livePr.ok) return null
  if (
    livePr.value.state === 'open' &&
    !livePr.value.merged &&
    livePr.value.headSha === intent.head_sha
  ) {
    const resumed = await asRole('keel_control', async (c) => {
      const locked = await lockPausedTechnicalTaskInTx(
        c,
        candidate.task.id,
        Number(candidate.task.control_generation),
        'ACTION_FAILED:',
        now,
      )
      if (locked === null) return false
      if (!(await hasLiveAuthorityForReconcileInTx(c, { outbox, intent }, now))) return false
      return resumePausedTaskToPrReadyInTx(c, {
        locked,
        headSha: intent.head_sha,
        handoff: {
          ...(objectRecord(locked.handoff) ?? {}),
          gateway_same_head_fallback: { ...fallback, rearmed_at: now },
        },
        anomaly: 'gateway_same_head_fallback',
        action: 'rearm_same_head_merge',
        now,
      })
    }).catch(() => false)
    if (!resumed) return null
    const mergeRes = await evaluateAndQueueMergeForReadyTicket({
      taskId: candidate.task.id,
      pullRequestStates,
      ...(deps.reviewRework === undefined ? {} : { reviewRework: deps.reviewRework }),
      now: () => now,
    })
    const decision = mergeRes.ok ? mergeRes.value[0] : undefined
    const outcomeStatus =
      decision === undefined || decision.outcome === 'SKIPPED' ? 'PR_READY' : decision.outcome
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'rearm_same_head_merge',
      status: outcomeStatus,
      detail: `merge_pr 同头 fallback 已核验开放 PR 与现行授权，重新评估后进入 ${outcomeStatus}`,
    }
  }
  const mergedEvidence = classifyMergedObservation(livePr.value, {
    prNumber: intent.pr_number,
    headSha: intent.head_sha,
    baseBranch: intent.base_branch,
  })
  if (mergedEvidence.kind === 'exact') {
    const mergeSha = mergedEvidence.mergeSha
    const settledMerged = await asRole('keel_control', async (c) => {
      const locked = await lockPausedTechnicalTaskInTx(
        c,
        candidate.task.id,
        Number(candidate.task.control_generation),
        'ACTION_FAILED:',
        now,
      )
      if (locked === null) return false
      if (!(await hasLiveAuthorityForReconcileInTx(c, { outbox, intent }, now))) return false
      const resultJson = {
        merge: {
          pr_number: livePr.value.number,
          url: livePr.value.url,
          head_sha: intent.head_sha,
          merge_sha: mergeSha,
          merge_method: intent.merge_method ?? 'squash',
          branch_deleted: false,
        },
        reconciled: true,
      }
      const obSettled = await settleFailedOutboxMergedInTx(
        c,
        outbox.id,
        livePr.value.number,
        livePr.value.url,
        resultJson,
        now,
      )
      if (!obSettled) return false
      const slotBinding = await getActionOutboxMergeSlotBinding(outbox.id, c)
      await releaseMergeQueueSlotInTx(c, {
        repoId: intent.repo_id,
        baseBranch: intent.base_branch,
        holderTaskId: intent.task_id,
        ...(slotBinding.leaseToken !== null
          ? { leaseToken: slotBinding.leaseToken }
          : { holderIntentId: intent.id }),
      })
      assertManagedTicketStatusTransition(locked.status, 'MERGED', 'ReconcileMerged')
      const nextGen = Number(locked.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='MERGED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb, updated_at=$4
         WHERE id=$1`,
        [
          locked.id,
          nextGen,
          JSON.stringify({
            merge: resultJson.merge,
            gateway_same_head_fallback: { ...fallback, rearmed_at: now },
          }),
          now,
        ],
      )
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'gateway_same_head_fallback',
        action: 'settle_same_head_merged',
        prNumber: livePr.value.number,
        mergeSha,
        controlGeneration: nextGen,
      })
      return true
    })
    if (settledMerged) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action: 'settle_same_head_merged',
        status: 'MERGED',
        detail: `merge_pr 同头 fallback 只读核实 PR #${livePr.value.number} 已精确合并，收敛为 MERGED`,
      }
    }
  }
  return null
}

/** 锁定停在 PAUSED 且待复核的受管任务，校验工作流锁、代次、租约与人工暂停栅栏。 */
async function lockPausedCiNoPathTaskInTx(
  c: PoolClient,
  taskId: string,
  expectedGeneration: number,
): Promise<ManagedTicketTask | null> {
  const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
  if (!wfLock.ok) return null
  const locked = await lockGuardedTaskForRecoveryInTx(c, {
    taskId,
    expectedStatus: 'PAUSED',
    expectedGeneration: Number(expectedGeneration),
    rejectManualPause: true,
  })
  if (locked === null || locked.lease_token !== null || locked.pending_decision_id !== null) {
    return null
  }
  return locked
}

/**
 * 针对非人工暂停的 PAUSED 任务（含 CI 返工、检查超时或 CI 返工上限冷却），
 * 节流只读探测同一提交远端必需检查：一旦远端同提交已全部通过且无冲突，直接结算 target='READY'、
 * 恢复同提交阶段与工作流证据并经 MT-067 推进至 PR_READY。
 */
async function tryRecoverPausedSameHeadGreenChecks(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
  options?: { readonly bypassThrottle?: boolean },
): Promise<TianwenSupervisorTickResult | null> {
  if (
    deps.requiredChecks === undefined ||
    candidate.task.status !== 'PAUSED' ||
    candidate.task.pending_decision_id !== null ||
    candidate.task.lease_token !== null ||
    isManualPauseError(candidate.task.last_error) ||
    (candidate.task.last_error ?? '').startsWith('MUST_STOP:') ||
    (candidate.task.last_error ?? '').startsWith('UNAUTHORIZED_ACTION:')
  ) {
    return null
  }
  const expectedGen = Number(candidate.task.control_generation)
  const failedTarget = await asRole('keel_control', async (c) => {
    const locked = await lockPausedCiNoPathTaskInTx(c, candidate.task.id, expectedGen)
    if (locked === null) return null
    const targetRow = (
      await c.query<{ id: string }>(
        'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1',
        [locked.id],
      )
    ).rows[0]
    if (targetRow === undefined) return null
    const ct = await lockCheckTargetForRecovery(c, targetRow.id)
    if (ct === null || ct.status !== 'FAILED') return null
    return { task: locked, target: ct }
  })
  if (failedTarget === null) return null

  if (!options?.bypassThrottle) {
    const probeMeta = objectRecord(objectRecord(failedTarget.task.handoff)?.same_head_ci_probe)
    const lastProbedMs =
      probeMeta !== null &&
      probeMeta.head_sha === failedTarget.target.head_sha &&
      typeof probeMeta.last_probed_at === 'string'
        ? Date.parse(probeMeta.last_probed_at)
        : Number.NaN
    const nowMs = Date.parse(now)
    if (
      Number.isFinite(lastProbedMs) &&
      Number.isFinite(nowMs) &&
      nowMs - lastProbedMs < MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS
    ) {
      return null
    }
  }

  const live = await observeLiveSameHeadChecks({
    task: failedTarget.task,
    target: failedTarget.target,
    requiredChecks: deps.requiredChecks,
    now,
  })
  if (live.kind !== 'ready') {
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object(
           'same_head_ci_probe',
           $3::jsonb
         )
         WHERE id=$1 AND status='PAUSED' AND control_generation=$2`,
        [
          candidate.task.id,
          expectedGen,
          JSON.stringify({
            head_sha: failedTarget.target.head_sha,
            last_probed_at: now,
            status: live.kind,
          }),
        ],
      )
    })
    return null
  }

  const settled = await asRole('keel_control', async (c) => {
    const locked = await lockPausedCiNoPathTaskInTx(c, candidate.task.id, expectedGen)
    if (locked === null) return null
    const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
    })
    if (
      isAnyPolicyRevocationBlocked(caps) ||
      evaluateOwnerBudgetGate(caps, rootUsage, now).exhausted
    ) {
      return null
    }
    const target = await lockCheckTargetForRecovery(c, failedTarget.target.id)
    if (
      target === null ||
      target.head_sha !== failedTarget.target.head_sha ||
      (target.status !== 'FAILED' && target.status !== 'READY')
    ) {
      return null
    }

    const nextGen = Number(locked.control_generation) + 1
    assertManagedTicketStatusTransition(locked.status, 'PR_READY', 'ReconcilePrReady')
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PR_READY',
           current_stage='land',
           control_generation=$2,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$3
       WHERE id=$1`,
      [locked.id, nextGen, now],
    )
    const settledTarget = await settleSameHeadCheckTargetReadyInTx(c, {
      task: {
        ...locked,
        status: 'PR_READY',
        control_generation: nextGen,
        last_error: null,
      },
      target,
      snapshot: live.snapshot,
      resolvedIntegrationTreeSha: live.resolvedIntegrationTreeSha,
      now,
      actorId: 'tianwen-supervisor',
      reason: 'PAUSED 后台巡检确认同一提交远端必需检查已全部通过',
    })
    if (!settledTarget.ok) {
      throw new Error('PAUSED_SAME_HEAD_SETTLE_FAILED')
    }
    const baseHandoff = { ...settledTarget.value.cleanedHandoff }
    delete baseHandoff.same_head_ci_probe
    const nextHandoff = mergeSupervisionHandoffJson(baseHandoff, {
      clearInfraBackoff: true,
      clearNonBusinessExit: true,
      clearFailover: true,
      clearActiveWriter: true,
    })
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=$2::jsonb
       WHERE id=$1`,
      [locked.id, nextHandoff],
    )
    await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
    await moveWorkflowNodeAndSyncInTx(c, locked.id, 'PR_READY', null, now)
    await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: 'paused_same_head_checks_green',
      action: 'settle_same_head_green_checks_pr_ready',
      targetId: settledTarget.value.target.id,
      prNumber: settledTarget.value.target.pr_number,
      headSha: settledTarget.value.target.head_sha,
      controlGeneration: nextGen,
    })
    return {
      prNumber: settledTarget.value.target.pr_number,
      headSha: settledTarget.value.target.head_sha,
    }
  }).catch((error: unknown) =>
    error instanceof Error && error.message === 'PAUSED_SAME_HEAD_SETTLE_FAILED'
      ? null
      : Promise.reject(error),
  )

  if (settled === null) return null
  return {
    kind: 'deterministic_recovery',
    taskId: candidate.task.id,
    action: 'settle_same_head_green_checks_pr_ready',
    status: 'PR_READY',
    detail: `发现 PR #${settled.prNumber} 同一提交（${settled.headSha.slice(0, 7)}）远端必需检查已全部通过，已自动恢复证据并推进至 PR_READY`,
  }
}

/** 高自治 CI_REWORK_LIMIT 停在 PAUSED(no_feasible_path) 时，终结前复核是否存在新的 READY/CHECKING 检查或远端稳定新提交。 */
export async function tryRecoverPausedCiNoPathOnNewFacts(
  candidate: SelectedAnomalyCandidate,
  scannedExit: NonBusinessExitMetadata,
  deps: TianwenSupervisorDeps,
  nowFn: () => string,
): Promise<TianwenSupervisorTickResult | null> {
  const sameHeadGreen = await tryRecoverPausedSameHeadGreenChecks(candidate, deps, nowFn(), {
    bypassThrottle: true,
  })
  if (sameHeadGreen !== null) return sameHeadGreen

  const precheck = await asRole('keel_control', async (c) => {
    const locked = await lockPausedCiNoPathTaskInTx(
      c,
      candidate.task.id,
      candidate.task.control_generation,
    )
    if (locked === null) return null
    const now = nowFn()
    const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
    })
    if (
      isAnyPolicyRevocationBlocked(caps) ||
      evaluateOwnerBudgetGate(caps, rootUsage, now).exhausted
    ) {
      return null
    }
    const targetRow = (
      await c.query<{ id: string }>(
        'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1',
        [locked.id],
      )
    ).rows[0]
    if (targetRow === undefined) return null
    const target = await lockCheckTargetForRecovery(c, targetRow.id)
    if (target === null) return null

    const handoffObj = objectRecord(locked.handoff)
    const handoffHead = typeof handoffObj?.head_sha === 'string' ? handoffObj.head_sha : null
    if (
      target.status === 'READY' &&
      target.evidence_digest !== null &&
      (handoffHead === null || handoffHead === target.head_sha)
    ) {
      const nextHandoff = JSON.parse(
        mergeSupervisionHandoffJson(locked.handoff, {
          clearInfraBackoff: true,
          clearNonBusinessExit: true,
        }),
      ) as Record<string, unknown>
      const resumed = await resumePausedTaskToPrReadyInTx(c, {
        locked,
        headSha: target.head_sha,
        handoff: nextHandoff,
        anomaly: 'ci_no_path_new_fact',
        action: 'recover_ci_no_path_pr_ready',
        now,
      })
      if (resumed) {
        return {
          kind: 'done' as const,
          action: 'recover_ci_no_path_pr_ready',
          status: 'PR_READY' as const,
          detail: '发现当前提交已有有效 READY 检查证据，停止 CI 终结并恢复 PR_READY',
        }
      }
      return null
    }

    if (target.status === 'PENDING' || target.status === 'CHECKING') {
      const nextGen = Number(locked.control_generation) + 1
      assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'ReconcilePrOpened')
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearInfraBackoff: true,
        clearNonBusinessExit: true,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_OPENED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, handoff=$3::jsonb, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, nextHandoff, now],
      )
      const rebound = await rebindCheckTargetPermitIfNeededInTx(
        c,
        { ...locked, control_generation: nextGen },
        target,
        now,
      )
      if (!rebound.rebound) throw new Error('PR_READY_PERMIT_REBIND_FAILED')
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'ci_no_path_new_fact',
        action: 'recover_ci_no_path_pr_opened',
        targetId: target.id,
        controlGeneration: nextGen,
        code: scannedExit.code,
      })
      return {
        kind: 'done' as const,
        action: 'recover_ci_no_path_pr_opened',
        status: 'PR_OPENED' as const,
        detail: '发现同一提交存在待观测检查目标，停止 CI 终结并恢复 PR_OPENED 观测',
      }
    }

    return {
      kind: 'probe_remote' as const,
      repoId: locked.repo_id,
      remoteUrl: target.remote_url,
      baseBranch: target.base_branch,
      headBranch: target.head_branch,
      prNumber: target.pr_number,
      headSha: target.head_sha,
      targetId: target.id,
      now,
    }
  }).catch((err: unknown) =>
    err instanceof Error && err.message === 'PR_READY_PERMIT_REBIND_FAILED'
      ? null
      : Promise.reject(err),
  )

  if (precheck === null) return null
  if (precheck.kind === 'done') {
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: precheck.action,
      status: precheck.status,
      detail: precheck.detail,
    }
  }

  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined) return null
  const livePr = await pullRequestStates
    .getPullRequest({
      repoId: precheck.repoId,
      remoteUrl: precheck.remoteUrl,
      number: precheck.prNumber,
    })
    .catch(() => null)
  if (
    livePr === null ||
    !livePr.ok ||
    livePr.value.state !== 'open' ||
    livePr.value.merged ||
    livePr.value.headSha === null ||
    livePr.value.headSha === precheck.headSha
  ) {
    return null
  }
  const targetReadyForDrift = await asRole('keel_control', async (c) => {
    const locked = await lockPausedCiNoPathTaskInTx(
      c,
      candidate.task.id,
      candidate.task.control_generation,
    )
    if (locked === null) return false
    const target = await lockCheckTargetForRecovery(c, precheck.targetId)
    if (target === null) return false
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, locked, target, precheck.now)
    return (
      rebound.rebound ||
      (await checkAuthorizationAvailable(
        c,
        rebound.target,
        locked.control_generation,
        precheck.now,
      ))
    )
  })
  if (!targetReadyForDrift) return null
  const reconciled = await reconcileTicketHeadDrift({
    taskId: candidate.task.id,
    remoteUrl: precheck.remoteUrl,
    baseBranch: precheck.baseBranch,
    headBranch: precheck.headBranch,
    prNumber: precheck.prNumber,
    targetId: precheck.targetId,
    trigger: 'supervisor_cooldown',
    pullRequestStates,
    now: precheck.now,
  })
  if (reconciled.ok && reconciled.value.outcome === 'adopted_reverify') {
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'recover_ci_no_path_new_head',
      status: 'READY',
      detail: `发现远端 PR #${precheck.prNumber} 已推送受信新提交 ${reconciled.value.headSha.slice(0, 7)}，恢复重验`,
    }
  }
  if (reconciled.ok && reconciled.value.outcome === 'rejected_waiting_human') {
    return {
      kind: 'deterministic_recovery',
      taskId: candidate.task.id,
      action: 'recover_ci_no_path_head_escalated',
      status: 'WAITING_HUMAN',
      detail: reconciled.value.detail,
    }
  }
  return null
}

/** 消费 PAUSED 态技术故障（CHECK_TIMEOUT / MISSING_CHECK_TARGET / PR_READY_STALLED / 网关阻断）。 */
export async function tryPausedTechnicalRecovery(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  if (candidate.task.status !== 'PAUSED' || isManualPauseError(candidate.task.last_error)) {
    return null
  }
  const errText = candidate.task.last_error ?? ''
  const pullRequestStates = pullRequestStatesForDeps(deps)

  if (errText.startsWith('CHECK_TIMEOUT:')) {
    const recovered = await recoverFailedPrChecks({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined ? {} : { pullRequestStates }),
      ...(deps.requiredChecks === undefined ? {} : { requiredChecks: deps.requiredChecks }),
      ...(deps.syncBranch === undefined ? {} : { syncBranch: deps.syncBranch }),
      now: () => now,
    })
    if (recovered.ok && recovered.value !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          recovered.value.status === 'PR_READY'
            ? 'sync_ready_check_target'
            : recovered.value.status === 'PR_OPENED' || recovered.value.status === 'CHECKING'
              ? 'auto_reobserve_checks'
              : recovered.value.status === 'READY'
                ? 'auto_ci_rework'
                : 'ci_escalated',
        status: recovered.value.status,
        detail: `PR_OPENED 检查超时暂停已确定性恢复 -> ${recovered.value.status}`,
      }
    }
  }

  const sameHeadGreen = await tryRecoverPausedSameHeadGreenChecks(candidate, deps, now)
  if (sameHeadGreen !== null) return sameHeadGreen

  if (errText.startsWith('MISSING_CHECK_TARGET:')) {
    return recoverPausedMissingCheckTarget(candidate, deps, now)
  }

  if (errText.startsWith('PR_READY_STALLED:')) {
    return recoverPausedPrReadyStalled(candidate, deps, now)
  }

  if (errText.startsWith('ACTION_BLOCKED:')) {
    return recoverPausedGatewayBlock(candidate, deps, now)
  }

  if (errText.startsWith('ACTION_FAILED:')) {
    return recoverPausedGatewaySameHeadFallback(candidate, deps, now)
  }

  if (errText.startsWith('MERGE_SYNC_OSCILLATION:') || errText.startsWith('MERGE_SYNC_LIMIT:')) {
    return recoverPausedMergeSyncNewBase(candidate, deps, now)
  }

  if (errText.startsWith('MERGE_FACTS_UNAVAILABLE:')) {
    return recoverPausedMergeFactsUnavailable(candidate, deps, now)
  }

  return null
}

/**
 * 合并等待重评因工作树/差异或绑定检查事实持续缺失而停在技术阻塞 `MERGE_FACTS_UNAVAILABLE` 时，
 * 仅在外部 SQL epoch 变化后复查：若事实已齐备且仍具合并委托授权，经 MT-067 恢复 `PR_READY` 或经 MT-025 恢复 `PR_OPENED`；
 * 若仍缺证则刷新 `blocked_sql_epoch_tag` 保持静默阻塞，绝不空转或误归为权限缺失。
 */
async function recoverPausedMergeFactsUnavailable(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const gitCap = await probeGitMergeProofCapability()
  const runtimeCapabilityTag = `${deps.runtimeVersion ?? readRuntimeVersion()}:${gitCap.fingerprint}`
  const outcome = await asRole('keel_control', async (c) => {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
    if (!wfLock.ok) return null
    const locked = await lockGuardedTaskForRecoveryInTx(c, {
      taskId: candidate.task.id,
      expectedStatus: 'PAUSED',
      expectedGeneration: Number(candidate.task.control_generation),
      rejectManualPause: true,
    })
    if (
      locked === null ||
      locked.pending_decision_id !== null ||
      !(locked.last_error ?? '').startsWith('MERGE_FACTS_UNAVAILABLE:')
    ) {
      return null
    }
    const repo = await getRepoBinding(locked.repo_id, c)
    if (repo === null) return null
    const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
    const hasAuthority = hasActiveDelegatedMergeAuthority(
      policies,
      locked.repo_id,
      repo.remote_url,
      repo.default_branch,
      now,
    )
    const refreshBlockedEpoch = async () => {
      const currentExit = readNonBusinessExitState(locked.handoff)
      if (currentExit === null) return
      const freshSqlEpochTag = await computeSqlEpochTagInTx(c, locked.id, runtimeCapabilityTag)
      const stamped = mergeSupervisionHandoffJson(locked.handoff, {
        nonBusinessExit: {
          ...currentExit,
          blocked_sql_epoch_tag: freshSqlEpochTag,
        },
      })
      await c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        locked.id,
        stamped,
      ])
    }
    if (!hasAuthority) {
      await refreshBlockedEpoch()
      return null
    }

    const ctRow = (
      await c.query<{ id: string }>(
        `SELECT id FROM managed_check_target
         WHERE task_id=$1
         ORDER BY (status = 'READY') DESC, created_at DESC
         LIMIT 1`,
        [locked.id],
      )
    ).rows[0]
    const ct = ctRow === undefined ? null : await lockCheckTargetForRecovery(c, ctRow.id)
    if (
      ct === null ||
      ct.remote_url !== repo.remote_url ||
      ct.base_branch !== repo.default_branch
    ) {
      await refreshBlockedEpoch()
      return null
    }

    const wt =
      locked.worktree_path.trim() === '' ? null : await inspectTicketWorktree(locked.worktree_path)
    if (wt === null || !wt.ok || !wt.value.clean || wt.value.head !== ct.head_sha) {
      await refreshBlockedEpoch()
      return null
    }
    const diffRes = await diffDigest(locked.worktree_path, locked.baseline_commit, ct.head_sha)
    if (!diffRes.ok || diffRes.value !== ct.diff_digest) {
      await refreshBlockedEpoch()
      return null
    }

    const handoffObj = { ...(objectRecord(locked.handoff) ?? {}) }
    const supObj = { ...(objectRecord(handoffObj.supervision) ?? {}) }
    delete supObj.non_business_exit
    if (Object.keys(supObj).length === 0) {
      delete handoffObj.supervision
    } else {
      handoffObj.supervision = supObj
    }

    if (ct.status === 'READY' && ct.evidence_digest !== null) {
      const resumed = await resumePausedTaskToPrReadyInTx(c, {
        locked,
        headSha: ct.head_sha,
        handoff: handoffObj,
        anomaly: 'merge_facts_unavailable',
        action: 'resume_merge_facts_recovered_pr_ready',
        now,
      })
      if (!resumed) {
        await refreshBlockedEpoch()
        return null
      }
      return {
        status: 'PR_READY' as const,
        action: 'resume_merge_facts_recovered_pr_ready',
        detail: `合并门禁缺失事实已恢复且当前提交 ${ct.head_sha.slice(0, 7)} READY 检查完整，已恢复至 PR_READY 重走门禁`,
      }
    }

    if (ct.status === 'PENDING' || ct.status === 'CHECKING') {
      const nextGen = Number(locked.control_generation) + 1
      assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'ReconcilePrOpened')
      const rebound = await rebindCheckTargetPermitIfNeededInTx(
        c,
        {
          ...locked,
          status: 'PR_OPENED',
          control_generation: nextGen,
          last_error: null,
        },
        ct,
        now,
      )
      if (!(await checkAuthorizationAvailable(c, rebound.target, nextGen, now))) {
        await refreshBlockedEpoch()
        return null
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_OPENED', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL, handoff=$3::jsonb, updated_at=$4
         WHERE id=$1`,
        [locked.id, nextGen, JSON.stringify(handoffObj), now],
      )
      await c.query(
        `UPDATE managed_check_target
         SET next_attempt_at=LEAST(COALESCE(next_attempt_at, $2::timestamptz), $2::timestamptz),
             updated_at=$2
         WHERE id=$1`,
        [rebound.target.id, now],
      )
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
        anomaly: 'merge_facts_unavailable',
        action: 'resume_merge_facts_recovered_pr_opened',
        controlGeneration: nextGen,
        targetId: rebound.target.id,
      })
      return {
        status: 'PR_OPENED' as const,
        action: 'resume_merge_facts_recovered_pr_opened',
        detail: `合并门禁工作树/差异事实已恢复，转回 PR_OPENED 继续观测提交 ${ct.head_sha.slice(0, 7)} 的 required checks`,
      }
    }

    await refreshBlockedEpoch()
    return null
  })
  if (outcome === null) return null
  return {
    kind: 'deterministic_recovery',
    taskId: candidate.task.id,
    action: outcome.action,
    status: outcome.status,
    detail: outcome.detail,
  }
}

async function persistMergeSyncRecoveryCooldown(
  taskId: string,
  expectedGen: number,
  observedBaseSha: string | null,
  now: string,
): Promise<void> {
  const nextCheckAt = new Date(Date.parse(now) + MERGE_SYNC_RECOVERY_COOLDOWN_MS).toISOString()
  await asRole('keel_control', async (c) => {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
    if (!wfLock.ok) return
    const locked = await lockGuardedTaskForRecoveryInTx(c, {
      taskId,
      expectedStatus: 'PAUSED',
      expectedGeneration: expectedGen,
      rejectManualPause: true,
    })
    if (locked === null) return
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb, updated_at=$3
       WHERE id=$1`,
      [
        locked.id,
        JSON.stringify({
          merge_sync_recovery: {
            last_checked_at: now,
            last_observed_base_sha: observedBaseSha,
            next_check_at: nextCheckAt,
          },
        }),
        now,
      ],
    )
  })
}

/**
 * SR-007 (#590)：MERGE_SYNC_OSCILLATION（及高自治 MERGE_SYNC_LIMIT）处于 PAUSED 时，
 * 若远端实际出现未见过的合法新 base SHA、现行授权仍有效且已有绑定 current READY check 证明，
 * 则确定性重新同步并唤醒至 READY 重验；持续重复同基线（受冷却保护）、撤权、保守超限或无当前检查证明保持 PAUSED。
 */
async function recoverPausedMergeSyncNewBase(
  candidate: SelectedAnomalyCandidate,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined) return null

  const errText = candidate.task.last_error ?? ''
  const isLimitPause = errText.startsWith('MERGE_SYNC_LIMIT:')
  const nowMs = Date.parse(now)

  const preflight = await asRole('keel_control', async (c) => {
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
        candidate.task.id,
      ])
    ).rows[0]
    if (
      task === undefined ||
      task.status !== 'PAUSED' ||
      Number(task.control_generation) !== Number(candidate.task.control_generation) ||
      task.pending_decision_id !== null ||
      isManualPauseError(task.last_error) ||
      (await hasManualPauseEventInTx(c, task.id))
    ) {
      return null
    }
    const handoffObj = objectRecord(task.handoff) ?? {}
    const recoveryObj = objectRecord(handoffObj.merge_sync_recovery)
    const nextCheckMs =
      typeof recoveryObj?.next_check_at === 'string' ? Date.parse(recoveryObj.next_check_at) : NaN
    if (Number.isFinite(nextCheckMs) && Number.isFinite(nowMs) && nowMs < nextCheckMs) {
      return null
    }
    const repo = await getRepoBinding(task.repo_id, c)
    if (repo === null) return null
    const highAutonomy = resolveAutonomyRuntimeCapabilities(
      repo.autonomy_preset,
    ).autoReworkAndRootRecovery
    if (isLimitPause && !highAutonomy) return null

    const ctRow = (
      await c.query<{ id: string }>(
        `SELECT id FROM managed_check_target
         WHERE task_id=$1 AND status='READY' AND evidence_digest IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    const ct = ctRow === undefined ? null : await lockCheckTargetForRecovery(c, ctRow.id)
    if (
      ct === null ||
      ct.remote_url !== repo.remote_url ||
      ct.base_branch !== repo.default_branch
    ) {
      return null
    }
    const ctIntent = await getActionIntent(ct.action_intent_id, c)
    if (ctIntent === null) return null
    const authOk = await canReissueCheckPermitForCurrentGenerationInTx(c, {
      task,
      intent: ctIntent,
      now,
    })
    const epochMatch = (
      await c.query<{ ok: boolean }>(
        `SELECT (p.authorization_epoch = r.authorization_epoch) AS ok
         FROM managed_execution_permit p
         JOIN repo r ON r.id = p.repo_id
         WHERE p.id=$1`,
        [ct.permit_id],
      )
    ).rows[0]?.ok
    const checkAuthOk = await checkAuthorizationAvailable(c, ct, task.control_generation, now)
    if (!authOk || (!checkAuthOk && epochMatch !== true)) return null
    if (highAutonomy) {
      const budget = await checkHighAutonomyRootBudgetInTx(c, {
        taskId: task.id,
        repoId: task.repo_id,
        now,
        requireActiveDelegation: true,
      })
      if (!budget.allowed) return null
    }

    const syncObj = objectRecord(handoffObj.merge_sync) ?? {}
    const seenBaseShas = Array.isArray(syncObj.seen_base_shas)
      ? syncObj.seen_base_shas.filter(
          (sha): sha is string => typeof sha === 'string' && VALID_SHA.test(sha),
        )
      : []
    const seenConflictBaseShas = Array.isArray(syncObj.seen_conflict_base_shas)
      ? syncObj.seen_conflict_base_shas.filter(
          (sha): sha is string => typeof sha === 'string' && VALID_SHA.test(sha),
        )
      : []
    const prevPureCount = Number(syncObj.pure_base_sync_count ?? 0)
    const prevConflictCount = Number(syncObj.conflict_sync_count ?? 0)
    const prevCount = Number(syncObj.count ?? 0)
    const wasConflict = syncObj.conflict === true
    if (!highAutonomy && prevPureCount >= MANAGED_PURE_BASE_SYNC_LIMIT) {
      return null
    }

    return {
      task,
      ct,
      highAutonomy,
      seenBaseShas,
      seenConflictBaseShas,
      prevPureCount,
      prevConflictCount,
      prevCount,
      wasConflict,
      prevBaseSha: typeof syncObj.base_sha === 'string' ? syncObj.base_sha : null,
      executeCommitSha:
        typeof syncObj.execute_commit_sha === 'string' && VALID_SHA.test(syncObj.execute_commit_sha)
          ? syncObj.execute_commit_sha
          : ct.head_sha,
    }
  })
  if (preflight === null) return null

  const pr = await pullRequestStates.getPullRequest({
    repoId: preflight.task.repo_id,
    remoteUrl: preflight.ct.remote_url,
    number: preflight.ct.pr_number,
    reconciliationObservation: true,
  })
  if (!pr.ok || pr.value.state !== 'open' || pr.value.merged) return null
  if (pr.value.headSha !== preflight.ct.head_sha) return null
  if (pr.value.baseBranch !== undefined && pr.value.baseBranch !== preflight.ct.base_branch) {
    return null
  }
  const remoteBaseSha =
    typeof pr.value.baseSha === 'string' && VALID_SHA.test(pr.value.baseSha)
      ? pr.value.baseSha
      : null
  if (remoteBaseSha === null) {
    await persistMergeSyncRecoveryCooldown(
      preflight.task.id,
      preflight.task.control_generation,
      null,
      now,
    )
    return null
  }
  const seenForMode = preflight.wasConflict
    ? preflight.seenConflictBaseShas
    : preflight.seenBaseShas
  if (seenForMode.includes(remoteBaseSha) || remoteBaseSha === preflight.prevBaseSha) {
    await persistMergeSyncRecoveryCooldown(
      preflight.task.id,
      preflight.task.control_generation,
      remoteBaseSha,
      now,
    )
    return null
  }

  const worktree = await inspectTicketWorktree(preflight.task.worktree_path)
  if (!worktree.ok || !worktree.value.clean || worktree.value.branch !== preflight.ct.head_branch) {
    return null
  }

  const repoForSync = await getRepoBinding(preflight.task.repo_id)
  const syncRunner = deps.syncBranch ?? syncTicketBranchWithBase
  const synced = await syncRunner({
    worktreePath: preflight.task.worktree_path,
    remoteUrl: preflight.ct.remote_url,
    baseBranch: preflight.ct.base_branch,
    headBranch: preflight.ct.head_branch,
    ...(repoForSync?.git_remote_timeout_ms === null ||
    repoForSync?.git_remote_timeout_ms === undefined
      ? {}
      : { timeoutMs: resolveGitRemoteTimeoutMs(repoForSync.git_remote_timeout_ms) }),
  })
  if (!synced.ok) return null
  if (synced.value.status === 'synced' && synced.value.baseSha !== remoteBaseSha) {
    // 若本地 merge 期间远端已包含同一批 seen 基线，则继续按真实 sync.baseSha 去重防振荡。
    if (seenForMode.includes(synced.value.baseSha)) {
      await persistMergeSyncRecoveryCooldown(
        preflight.task.id,
        preflight.task.control_generation,
        synced.value.baseSha,
        now,
      )
      return null
    }
  }
  const effectiveBaseSha =
    synced.value.status === 'up_to_date' ? remoteBaseSha : synced.value.baseSha
  if (
    !preflight.highAutonomy &&
    synced.value.status === 'conflict' &&
    preflight.prevConflictCount + 1 > MANAGED_MERGE_CONFLICT_SYNC_LIMIT
  ) {
    await persistMergeSyncRecoveryCooldown(
      preflight.task.id,
      preflight.task.control_generation,
      effectiveBaseSha,
      now,
    )
    return null
  }

  const woke = await asRole('keel_control', async (c) => {
    await lockWorkflowForTaskResumeInTx(c, preflight.task.id)
    const locked = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        preflight.task.id,
      ])
    ).rows[0]
    if (
      locked === undefined ||
      locked.status !== 'PAUSED' ||
      Number(locked.control_generation) !== Number(preflight.task.control_generation) ||
      locked.pending_decision_id !== null ||
      isManualPauseError(locked.last_error) ||
      (await hasManualPauseEventInTx(c, locked.id))
    ) {
      return null
    }
    const ctIntent = await getActionIntent(preflight.ct.action_intent_id, c)
    const epochMatch = (
      await c.query<{ ok: boolean }>(
        `SELECT (p.authorization_epoch = r.authorization_epoch) AS ok
         FROM managed_execution_permit p
         JOIN repo r ON r.id = p.repo_id
         WHERE p.id=$1`,
        [preflight.ct.permit_id],
      )
    ).rows[0]?.ok
    if (
      ctIntent === null ||
      !(await canReissueCheckPermitForCurrentGenerationInTx(c, {
        task: locked,
        intent: ctIntent,
        now,
      })) ||
      (!(await checkAuthorizationAvailable(c, preflight.ct, locked.control_generation, now)) &&
        epochMatch !== true)
    ) {
      return null
    }
    if (preflight.highAutonomy) {
      const budget = await checkHighAutonomyRootBudgetInTx(c, {
        taskId: locked.id,
        repoId: locked.repo_id,
        now,
        requireActiveDelegation: true,
      })
      if (!budget.allowed) return null
    }

    const nextCount = preflight.prevCount + 1
    const isConflict = synced.value.status === 'conflict'
    const nextPureCount = isConflict ? preflight.prevPureCount : preflight.prevPureCount + 1
    const nextConflictCount = isConflict
      ? preflight.prevConflictCount + 1
      : preflight.prevConflictCount
    const seenBaseShas = isConflict
      ? preflight.seenBaseShas
      : preflight.seenBaseShas.includes(effectiveBaseSha)
        ? preflight.seenBaseShas
        : [...preflight.seenBaseShas, effectiveBaseSha].slice(-16)
    const seenConflictBaseShas = isConflict
      ? preflight.seenConflictBaseShas.includes(effectiveBaseSha)
        ? preflight.seenConflictBaseShas
        : [...preflight.seenConflictBaseShas, effectiveBaseSha].slice(-16)
      : preflight.seenConflictBaseShas
    const conflictClassification = classifyMergeConflict({
      mergeStatus: synced.value.status,
      conflictFiles: synced.value.status === 'conflict' ? synced.value.conflictFiles : [],
    })
    const syncedHeadSha =
      synced.value.status === 'synced' ? synced.value.headSha : worktree.value.head
    const nextGen = Number(locked.control_generation) + 1
    assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')

    const baseHandoff = { ...(objectRecord(locked.handoff) ?? {}) }
    delete baseHandoff.merge_sync_recovery
    const mergeSyncMeta = {
      count: nextCount,
      pure_base_sync_count: nextPureCount,
      conflict_sync_count: nextConflictCount,
      conflict_classification: conflictClassification,
      base_sha: effectiveBaseSha,
      seen_base_shas: seenBaseShas,
      seen_conflict_base_shas: seenConflictBaseShas,
      execute_commit_sha: preflight.executeCommitSha,
      ...(isConflict ? {} : { synced_head_sha: syncedHeadSha }),
      previous_head_sha: preflight.ct.head_sha,
      conflict: isConflict,
      synced_at: now,
    }
    const nextHandoff = isConflict
      ? {
          ...baseHandoff,
          ...buildReworkHandoffPatch(
            {
              kind: 'merge_sync_conflict',
              base_sha: effectiveBaseSha,
              head_sha: preflight.ct.head_sha,
              round: nextConflictCount,
              limit: preflight.highAutonomy
                ? Math.max(MANAGED_MERGE_CONFLICT_SYNC_LIMIT, nextConflictCount)
                : MANAGED_MERGE_CONFLICT_SYNC_LIMIT,
              feedback_facts: {
                base_branch: preflight.ct.base_branch,
                conflict_files:
                  synced.value.status === 'conflict' ? [...synced.value.conflictFiles] : [],
              },
              requested_at: now,
            },
            {
              merge_sync: mergeSyncMeta,
              merge_sync_conflict: {
                count: nextConflictCount,
                base_branch: preflight.ct.base_branch,
                base_sha: effectiveBaseSha,
                head_sha: preflight.ct.head_sha,
                conflict_files:
                  synced.value.status === 'conflict' ? [...synced.value.conflictFiles] : [],
                detected_at: now,
              },
            },
          ),
        }
      : {
          ...baseHandoff,
          merge_sync: mergeSyncMeta,
        }

    const workflowNode = (
      await c.query<{ id: string; workflow_id: string }>(
        `SELECT n.id, n.workflow_id
         FROM managed_workflow_node n
         JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.ticket_task_id=$1
         LIMIT 1`,
        [locked.id],
      )
    ).rows[0]
    if (workflowNode !== undefined) {
      await invalidateNodeEvidence(
        c,
        workflowNode.workflow_id,
        workflowNode.id,
        isConflict
          ? 'merge_sync paused recovery detected new base with conflict'
          : 'merge_sync paused recovery synced with new remote base',
        isConflict ? ['execute', 'verify', 'review', 'land'] : ['verify', 'review', 'land'],
      )
      await c.query(
        `UPDATE managed_workflow_node
         SET status='READY', last_error=NULL, updated_at=$2
         WHERE id=$1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
        [workflowNode.id, now],
      )
    }

    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY',
           current_stage=$2,
           control_generation=$3,
           max_attempts=CASE WHEN $6::boolean THEN GREATEST(max_attempts, attempts + 3) ELSE max_attempts + 1 END,
           handoff=$4::jsonb,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$5
       WHERE id=$1`,
      [
        locked.id,
        isConflict ? 'execute' : 'verify',
        nextGen,
        JSON.stringify(nextHandoff),
        now,
        preflight.highAutonomy || !isConflict,
      ],
    )
    await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
    await ticketEvent(
      c,
      locked.id,
      isConflict ? 'ManagedMergeBranchSyncConflict' : 'ManagedMergeBranchSynced',
      {
        baseSha: effectiveBaseSha,
        previousHeadSha: preflight.ct.head_sha,
        ...(isConflict
          ? {
              headSha: preflight.ct.head_sha,
              conflictFiles:
                synced.value.status === 'conflict' ? [...synced.value.conflictFiles] : [],
            }
          : { syncedHeadSha }),
        resumedFromPaused: true,
      },
    )
    await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: isLimitPause ? 'MERGE_SYNC_LIMIT' : 'MERGE_SYNC_OSCILLATION',
      action: 'resume_merge_sync_new_base',
      baseSha: effectiveBaseSha,
      targetId: preflight.ct.id,
      controlGeneration: nextGen,
    })
    return {
      action: isConflict ? 'resume_merge_sync_conflict' : 'resume_merge_sync_new_base',
      baseSha: effectiveBaseSha,
    }
  })

  if (woke === null) return null
  return {
    kind: 'deterministic_recovery',
    taskId: candidate.task.id,
    action: woke.action,
    status: 'READY',
    detail: `检测到新远端基线 ${woke.baseSha}，已在有效授权下唤醒至 READY 重验`,
  }
}

/** HEAD_DRIFT_LIMIT 冷却到期后先只读真实 PR 状态，稳定则接纳重验，仅持续震荡/不可读时延后或终结。 */
export async function tryReobserveDueHeadDriftCooldown(
  candidate: SelectedAnomalyCandidate,
  exit: NonBusinessExitMetadata,
  deps: TianwenSupervisorDeps,
  now: string,
): Promise<TianwenSupervisorTickResult | null> {
  const pullRequestStates = pullRequestStatesForDeps(deps)
  if (pullRequestStates === undefined) return null

  const binding = await asRole('keel_control', async (c) => {
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
        candidate.task.id,
      ])
    ).rows[0]
    if (
      task === undefined ||
      task.status !== 'PAUSED' ||
      Number(task.control_generation) !== Number(candidate.task.control_generation) ||
      isManualPauseError(task.last_error) ||
      (await hasManualPauseEventInTx(c, task.id))
    ) {
      return null
    }
    const repo = await getRepoBinding(task.repo_id, c)
    if (repo === null) return null
    const handoff = objectRecord(task.handoff)
    const rej = objectRecord(handoff?.head_drift_rejection)
    const prObj = objectRecord(handoff?.pull_request)
    const gateObj = objectRecord(handoff?.check_gate)
    const latestTarget = (
      await c.query<{
        id: string
        remote_url: string
        base_branch: string
        head_branch: string
        pr_number: number
      }>(
        `SELECT id, remote_url, base_branch, head_branch, pr_number
         FROM managed_check_target
         WHERE task_id=$1
         ORDER BY created_at DESC LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    const prNumber =
      typeof rej?.pr_number === 'number'
        ? rej.pr_number
        : typeof prObj?.number === 'number'
          ? prObj.number
          : (latestTarget?.pr_number ?? null)
    const headBranch =
      typeof rej?.head_branch === 'string'
        ? rej.head_branch
        : typeof handoff?.head_branch === 'string'
          ? handoff.head_branch
          : (latestTarget?.head_branch ?? null)
    const targetId =
      typeof rej?.target_id === 'string'
        ? rej.target_id
        : typeof gateObj?.target_id === 'string'
          ? gateObj.target_id
          : latestTarget?.id
    if (prNumber === null || headBranch === null) return null
    return {
      repoId: task.repo_id,
      remoteUrl: latestTarget?.remote_url ?? repo.remote_url,
      baseBranch: latestTarget?.base_branch ?? repo.default_branch,
      headBranch,
      prNumber,
      ...(targetId === undefined ? {} : { targetId }),
      controlGeneration: Number(task.control_generation),
    }
  })
  if (binding === null) return null

  const livePr = await pullRequestStates.getPullRequest({
    repoId: binding.repoId,
    remoteUrl: binding.remoteUrl,
    number: binding.prNumber,
  })
  if (!livePr.ok) {
    const hintMs = livePr.error.rateLimit?.notBeforeMs
    const nowMs = Date.parse(now)
    const defaultNextMs = nowMs + DEFAULT_NON_BUSINESS_COOLDOWN_MS
    if (hintMs !== undefined && Number.isFinite(hintMs) && hintMs > defaultNextMs) {
      const nextAttempts = exit.cooldown_attempts + 1
      if (nextAttempts < MAX_NON_BUSINESS_COOLDOWN_RETRIES) {
        const updated = await asRole('keel_control', async (c) => {
          const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
          if (!wfLock.ok) return false
          const locked = await lockGuardedTaskForRecoveryInTx(c, {
            taskId: candidate.task.id,
            expectedStatus: 'PAUSED',
            expectedGeneration: binding.controlGeneration,
            rejectManualPause: true,
          })
          if (locked === null) return false
          const res = await c.query(
            `UPDATE managed_ticket_task
             SET control_generation=control_generation+1, handoff=$2::jsonb, updated_at=$3
             WHERE id=$1`,
            [
              locked.id,
              mergeSupervisionHandoffJson(locked.handoff, {
                nonBusinessExit: {
                  ...exit,
                  next_retry_at: new Date(hintMs).toISOString(),
                  cooldown_attempts: nextAttempts,
                },
              }),
              now,
            ],
          )
          return res.rowCount === 1
        })
        if (updated) {
          return {
            kind: 'cooldown',
            taskId: candidate.task.id,
            action: 'non_business_cooldown_extend',
            status: 'PAUSED',
            detail: `head drift 到期读取遇限流，按 Retry-After 延后下次只读重观测`,
          }
        }
      }
    }
    return null
  }

  if (livePr.value.state === 'open' && !livePr.value.merged) {
    const reconciled = await reconcileTicketHeadDrift({
      taskId: candidate.task.id,
      remoteUrl: binding.remoteUrl,
      baseBranch: binding.baseBranch,
      headBranch: binding.headBranch,
      prNumber: binding.prNumber,
      trigger: 'supervisor_cooldown',
      pullRequestStates,
      now,
    })
    if (reconciled.ok) {
      if (reconciled.value.outcome === 'adopted_reverify') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'head_drift_cooldown_adopted_reverify',
          status: 'READY',
          detail: `head drift 冷却到期且远端 PR #${binding.prNumber} 已稳定至新提交 ${reconciled.value.headSha.slice(0, 7)}，直接重验`,
        }
      }
      if (reconciled.value.outcome === 'rejected_waiting_human') {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'head_drift_cooldown_escalated',
          status: 'WAITING_HUMAN',
          detail: reconciled.value.detail,
        }
      }
    }
  }

  return null
}

export async function inspectWorktreeSnapshotForHead(
  worktreePath: string,
  baselineCommit: string,
): Promise<{
  readonly clean: boolean
  readonly headSha: string | null
  readonly diffDigestValue: string | null
}> {
  const wt = await inspectTicketWorktree(worktreePath)
  if (!wt.ok || !wt.value.clean || !VALID_SHA.test(wt.value.head)) {
    return { clean: false, headSha: null, diffDigestValue: null }
  }
  const digest = await diffDigest(worktreePath, baselineCommit, wt.value.head)
  return {
    clean: digest.ok,
    headSha: wt.value.head,
    diffDigestValue: digest.ok ? digest.value : null,
  }
}

/** 校对 orphaned_gateway_wait 中的 SUCCEEDED 回执（push_and_pr 与 merge_pr）；仅当当前 HEAD/工作区/现行授权均核实才允许补齐状态。 */
export async function syncOrphanedGatewayReceiptInTx(input: {
  readonly c: PoolClient
  readonly locked: ManagedTicketTask
  readonly worktreeSnapshot: {
    readonly clean: boolean
    readonly headSha: string | null
    readonly diffDigestValue: string | null
  }
  readonly latestOb: {
    readonly intent_id: string
    readonly action: string
    readonly head_sha: string
    readonly diff_digest: string
    readonly pr_number: number | null
    readonly outbox_id: string
    readonly status: string
    readonly permit_id: string | null
    readonly result: unknown
  }
  readonly nextGen: number
  readonly now: string
}): Promise<
  | { readonly action: 'sync_orphaned_gateway_pr_opened'; readonly status: 'PR_OPENED' }
  | { readonly action: 'sync_orphaned_gateway_pr_ready'; readonly status: 'PR_READY' }
  | { readonly action: 'sync_orphaned_gateway_merged'; readonly status: 'MERGED' }
  | null
> {
  const { c, locked, latestOb, nextGen, now } = input
  const handoffObj = objectRecord(locked.handoff)
  const handoffHead = typeof handoffObj?.head_sha === 'string' ? handoffObj.head_sha : null
  if (handoffHead !== null && handoffHead !== latestOb.head_sha) {
    return null
  }

  if (
    locked.status === 'WAITING_GATEWAY' &&
    latestOb.status === 'SUCCEEDED' &&
    latestOb.action === 'push_and_pr'
  ) {
    if (
      !input.worktreeSnapshot.clean ||
      input.worktreeSnapshot.headSha !== latestOb.head_sha ||
      input.worktreeSnapshot.diffDigestValue !== latestOb.diff_digest
    ) {
      return null
    }
    const intent = await getActionIntent(latestOb.intent_id, c)
    if (
      intent === null ||
      intent.head_sha !== latestOb.head_sha ||
      intent.diff_digest !== latestOb.diff_digest
    ) {
      return null
    }
    const intentTarget = await lockIntentCheckTargetInTx(c, intent.id)
    const targetOutcome = targetRecoveryTaskStatus(intentTarget)
    if (targetOutcome === null) return null

    let prReceipt = extractPullRequestReceipt(latestOb.result)
    if (prReceipt === null && intentTarget !== null) {
      prReceipt = { number: intentTarget.pr_number, url: intentTarget.pr_url }
    }
    if (prReceipt === null) {
      const fallbackTarget = (
        await c.query<{ pr_number: number; pr_url: string }>(
          `SELECT pr_number, pr_url
           FROM managed_check_target
           WHERE task_id=$1 AND head_sha=$2
           ORDER BY created_at DESC LIMIT 1`,
          [locked.id, latestOb.head_sha],
        )
      ).rows[0]
      if (fallbackTarget !== undefined) {
        prReceipt = { number: fallbackTarget.pr_number, url: fallbackTarget.pr_url }
      }
    }
    if (prReceipt === null) return null

    const newPermit = await reissueConsumedCheckPermitForCurrentGenerationInTx(c, {
      task: locked,
      intent,
      expectedControlGeneration: nextGen,
      now,
    })
    if (newPermit === null) return null

    assertManagedTicketStatusTransition(locked.status, 'PR_OPENED', 'PushAndPrSucceeded')
    if (targetOutcome === 'PR_READY') {
      assertManagedTicketStatusTransition('PR_OPENED', 'PR_READY', 'ChecksPassed')
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET status=$2, control_generation=$3, lease_token=NULL, lease_until=NULL,
           last_error=NULL, updated_at=$4
       WHERE id=$1`,
      [locked.id, targetOutcome, nextGen, now],
    )
    await supersedeStaleCheckTargetsInTx(c, locked.id, latestOb.head_sha, now)
    await upsertOrRebindIntentCheckTargetInTx(c, {
      existingTarget: intentTarget,
      newPermit,
      intent,
      prReceipt,
      now,
    })
    const actionName =
      targetOutcome === 'PR_READY'
        ? ('sync_orphaned_gateway_pr_ready' as const)
        : ('sync_orphaned_gateway_pr_opened' as const)
    await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: 'orphaned_gateway_wait',
      action: actionName,
      controlGeneration: nextGen,
      reboundPermit: true,
    })
    return targetOutcome === 'PR_READY'
      ? { action: 'sync_orphaned_gateway_pr_ready', status: 'PR_READY' }
      : { action: 'sync_orphaned_gateway_pr_opened', status: 'PR_OPENED' }
  }

  const mergeGate = objectRecord(handoffObj?.merge_gate)
  const mergeResult = objectRecord(objectRecord(latestOb.result)?.merge)
  if (
    latestOb.status === 'SUCCEEDED' &&
    latestOb.action === 'merge_pr' &&
    mergeGate !== null &&
    mergeGate.head_sha === latestOb.head_sha &&
    mergeResult !== null &&
    typeof mergeResult.merge_sha === 'string' &&
    VALID_SHA.test(mergeResult.merge_sha) &&
    (typeof mergeResult.head_sha !== 'string' || mergeResult.head_sha === latestOb.head_sha)
  ) {
    assertManagedTicketStatusTransition(locked.status, 'MERGED', 'MergePrSucceeded')
    await c.query(
      `UPDATE managed_ticket_task
       SET status='MERGED', control_generation=$2, lease_token=NULL, lease_until=NULL,
           last_error=NULL, updated_at=$3
       WHERE id=$1`,
      [locked.id, nextGen, now],
    )
    await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: 'orphaned_gateway_wait',
      action: 'sync_merged',
      controlGeneration: nextGen,
    })
    return { action: 'sync_orphaned_gateway_merged', status: 'MERGED' }
  }

  return null
}
