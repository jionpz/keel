import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask, ManagedWorkflow } from '../../contracts/managed.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import {
  applyHumanConfirmedPrHeadToWorktree,
  fetchRemotePrHeadForAdoption,
  rollbackWorktreeHeadToSha,
} from '../../fact/git-push.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { objectRecord } from '../../shared/json-record.js'
import {
  type LivePrChecksStatus,
  type LivePrObservationSnapshot,
  readLivePrObservation,
} from '../../shared/live-pr-observation.js'
import { resolveGitRemoteTimeoutMs } from '../../shared/managed-limits.js'
import { enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { getManagedActionTask, getRepoBinding, type RepoActionBinding } from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { checkRootBudgetForExplicitResumeInTx } from './budget-evidence.js'
import { closeOpenCheckTargetsOnTerminalInTx, lockCheckTargetForRecovery } from './check-store.js'
import { computeTaskEffectiveBranchDelta } from './effective-branch-diff.js'
import { MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS } from './escalation-policy.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { isManualPauseError } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { releaseMergeQueueSlotInTx } from './merge-queue-store.js'
import {
  resolveExternalMergeNodeOutputCommitInTx,
  settleTaskOutboxesOnExternalMergeInTx,
} from './pr-reality-reconciler.js'
import {
  observeLiveSameHeadChecks,
  settleSameHeadCheckTargetReadyInTx,
} from './same-head-check-settlement.js'
import { isManagedWorkflowTerminal, resolveWorkflowTransition } from './state-machine.js'
import {
  isolationViolations,
  loadTicketPackage,
  recordWorkflowStageEvidence,
} from './ticket-gates.js'
import { stageGateDigest } from './ticket-protocol.js'
import { type WorkflowNodeReference, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  listManagedTicketStagesInTx,
  ticketEvent,
} from './ticket-store.js'
import {
  diffDigest,
  inspectChangedPathsSecurity,
  inspectTicketWorktree,
} from './ticket-workspace.js'
import { summarizeWorkflowNodes } from './workflow-archive.js'
import {
  invalidateNodeEvidence,
  listWorkflowNodesInTx,
  lockWorkflowForTaskResumeInTx,
  moveWorkflowNodeAndSyncInTx,
  releaseSingleNodeIssueClaimsInTx,
  releaseWorkflowAndUnarchivedClaimsInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
  workflowEvent,
} from './workflow-store.js'

const VALID_SHA = /^[a-f0-9]{40}$/
const FAILED_CHECK_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
  'error',
])

interface BoundPrInfo {
  readonly targetId: string | null
  readonly prNumber: number
  readonly prUrl: string
  readonly remoteUrl: string
  readonly headBranch: string
  readonly baseBranch: string
  readonly boundHeadSha: string
  readonly requiredChecks: readonly string[]
}

export interface SyncWaitingHumanPrStateInput {
  readonly taskId: string
  readonly pullRequestStates: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly preObservedPr?: PullRequestState
  readonly allowAutoAdopt?: boolean
  readonly forceRecheck?: boolean
  readonly now: string
}

export type SyncWaitingHumanPrStateResult =
  | {
      readonly kind: 'noop'
      readonly reason:
        | 'not_found'
        | 'not_waiting_human'
        | 'no_bound_pr'
        | 'pr_identity_mismatch'
        | 'workflow_active_lease'
        | 'task_active_lease'
        | 'inflight_outbox'
        | 'running_stage'
        | 'pr_closed_unmerged'
    }
  | {
      readonly kind: 'unchanged'
      readonly prNumber: number
      readonly boundHeadSha: string
      readonly observedHeadSha: string
    }
  | {
      readonly kind: 'settled_external_merge'
      readonly status: 'PR_READY' | 'MERGED' | 'DONE' | 'CANCELLED'
      readonly prNumber: number
      readonly mergeSha: string | null
      readonly detail: string
    }
  | {
      readonly kind: 'settled_same_head_checks_ready'
      readonly status: 'PR_READY'
      readonly prNumber: number
      readonly headSha: string
      readonly detail: string
    }
  | {
      readonly kind: 'auto_adopted'
      readonly status: 'READY'
      readonly nextStage: 'verify' | 'execute'
      readonly prNumber: number
      readonly previousHeadSha: string
      readonly adoptedHeadSha: string
      readonly detail: string
    }
  | {
      readonly kind: 'head_updated_waiting_human'
      readonly prNumber: number
      readonly boundHeadSha: string
      readonly observedHeadSha: string
      readonly checksStatus: LivePrChecksStatus
      readonly checksSummary: string | null
      readonly autoAdoptBlockedReason: string | null
      readonly detail: string
    }

export interface AdoptCurrentPrHeadInput {
  readonly taskId: string
  readonly headSha: string
  readonly expectedRequestId?: string
  readonly actorId?: string
  readonly reason?: string
  readonly pullRequestStates?: PullRequestStateGateway
  readonly now: string
}

export interface AdoptCurrentPrHeadResult {
  readonly taskId: string
  readonly decision: 'adopt_head'
  readonly status: 'READY'
  readonly prNumber: number
  readonly previousHeadSha: string
  readonly headSha: string
  readonly prClosed: false
  readonly controlGeneration: number
  readonly prReworkCount: number
  readonly backupRef: string | null
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value))
}

function isActiveTaskLease(task: ManagedTicketTask, now: string): boolean {
  if (task.lease_token === null) return false
  const nowMs = Date.parse(now)
  const leaseUntilMs = task.lease_until === null ? Number.NaN : Date.parse(String(task.lease_until))
  return !Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs
}

function readHandoffPrFallback(
  handoff: unknown,
): { readonly prNumber: number; readonly prUrl: string; readonly headSha: string | null } | null {
  const root = objectRecord(handoff)
  if (root === null) return null
  const headSha =
    typeof root.head_sha === 'string' && VALID_SHA.test(root.head_sha) ? root.head_sha : null
  for (const key of [
    'redline_downgrade',
    'elevated_review_downgrade',
    'commit_policy_downgrade',
    'pr_review_limit_downgrade',
  ]) {
    const entry = objectRecord(root[key])
    if (
      entry !== null &&
      typeof entry.pr_number === 'number' &&
      Number.isSafeInteger(entry.pr_number) &&
      entry.pr_number > 0
    ) {
      return {
        prNumber: entry.pr_number,
        prUrl: typeof entry.pr_url === 'string' ? entry.pr_url : '',
        headSha:
          typeof entry.head_sha === 'string' && VALID_SHA.test(entry.head_sha)
            ? entry.head_sha
            : headSha,
      }
    }
  }
  const pr = objectRecord(root.pull_request)
  if (
    pr !== null &&
    typeof pr.number === 'number' &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0
  ) {
    return {
      prNumber: pr.number,
      prUrl: typeof pr.url === 'string' ? pr.url : '',
      headSha,
    }
  }
  return null
}

async function resolveLatestBoundPrInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  repo: RepoActionBinding,
): Promise<BoundPrInfo | null> {
  const target = (
    await c.query<{
      id: string
      pr_number: number
      pr_url: string
      remote_url: string
      head_branch: string
      base_branch: string
      head_sha: string
      required_checks: readonly string[] | null
    }>(
      `SELECT id, pr_number, pr_url, remote_url, head_branch, base_branch, head_sha, required_checks
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  if (target !== undefined) {
    if (target.remote_url !== repo.remote_url || target.base_branch !== repo.default_branch) {
      return null
    }
    return {
      targetId: target.id,
      prNumber: target.pr_number,
      prUrl: target.pr_url,
      remoteUrl: target.remote_url,
      headBranch: target.head_branch,
      baseBranch: target.base_branch,
      boundHeadSha: target.head_sha,
      requiredChecks: Array.isArray(target.required_checks)
        ? target.required_checks.filter((name): name is string => typeof name === 'string')
        : [],
    }
  }

  const intent = (
    await c.query<{
      remote_url: string
      head_branch: string
      base_branch: string
      head_sha: string
    }>(
      `SELECT remote_url, head_branch, base_branch, head_sha
       FROM managed_action_intent
       WHERE task_id=$1 AND action='push_and_pr'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const fallback = readHandoffPrFallback(task.handoff)
  if (intent !== undefined && fallback !== null) {
    if (intent.remote_url !== repo.remote_url || intent.base_branch !== repo.default_branch) {
      return null
    }
    return {
      targetId: null,
      prNumber: fallback.prNumber,
      prUrl: fallback.prUrl,
      remoteUrl: intent.remote_url,
      headBranch: intent.head_branch,
      baseBranch: intent.base_branch,
      boundHeadSha: fallback.headSha ?? intent.head_sha,
      requiredChecks: [],
    }
  }
  return null
}

/**
 * 严格 fail-closed 校验远端 PR 身份：编号、URL、head 分支与 base 分支均须非空且精确匹配绑定记录。
 * 仅允许本地 `file://` 测试夹具（无远端 PR 元数据）跳过空字段。
 */
function isMatchingBoundPr(bound: BoundPrInfo, pr: PullRequestState): boolean {
  if (pr.number !== bound.prNumber) return false
  if (pr.merged && pr.state !== 'closed') return false
  const isLocalFileFixture = bound.remoteUrl.startsWith('file://') && pr.url.trim() === ''
  if (isLocalFileFixture) {
    return true
  }
  const observedUrl = pr.url.trim()
  const boundUrl = bound.prUrl.trim()
  if (observedUrl === '' || boundUrl === '' || observedUrl !== boundUrl) return false
  const observedHeadBranch = pr.headBranch?.trim() ?? ''
  if (observedHeadBranch === '' || observedHeadBranch !== bound.headBranch) return false
  const observedBaseBranch = pr.baseBranch?.trim() ?? ''
  if (observedBaseBranch === '' || observedBaseBranch !== bound.baseBranch) return false
  return true
}

function sameBoundPr(a: BoundPrInfo, b: BoundPrInfo): boolean {
  return (
    a.targetId === b.targetId &&
    a.prNumber === b.prNumber &&
    a.prUrl === b.prUrl &&
    a.remoteUrl === b.remoteUrl &&
    a.headBranch === b.headBranch &&
    a.baseBranch === b.baseBranch &&
    a.boundHeadSha === b.boundHeadSha
  )
}

async function observeUpdatedPrChecks(input: {
  readonly requiredChecks: RequiredCheckGateway | undefined
  readonly repoId: string
  readonly remoteUrl: string
  readonly checkNames: readonly string[]
  readonly prNumber: number
  readonly expectedHeadSha: string
  readonly now: string
}): Promise<{ readonly checksStatus: LivePrChecksStatus; readonly checksSummary: string | null }> {
  const required = input.checkNames.filter((name) => name.trim() !== '')
  if (input.requiredChecks === undefined || required.length === 0) {
    return { checksStatus: 'unknown', checksSummary: null }
  }
  try {
    const observed = await input.requiredChecks.observeRequiredChecks({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      expectedHeadSha: input.expectedHeadSha,
      requiredChecks: required,
      observedAt: input.now,
    })
    if (!observed.ok) {
      return { checksStatus: 'unknown', checksSummary: null }
    }
    const snap = observed.value
    if (
      snap.prNumber !== input.prNumber ||
      snap.headSha !== input.expectedHeadSha ||
      snap.prState !== 'open' ||
      snap.prMerged === true
    ) {
      return { checksStatus: 'unknown', checksSummary: null }
    }
    let passed = 0
    const failedNames: string[] = []
    for (const reqName of required) {
      const matching = snap.checks.filter((item) => item.name === reqName)
      if (matching.length === 0) continue
      // 严格 fail-closed：同一必需检查若存在任一失败/取消/超时记录，即视为失败，不可被同名旧成功掩盖
      const hasFailure = matching.some((item) => FAILED_CHECK_CONCLUSIONS.has(item.conclusion))
      const hasSuccess = matching.some((item) => item.conclusion === 'success')
      if (hasFailure) {
        failedNames.push(reqName)
      } else if (hasSuccess) {
        passed += 1
      }
    }
    if (failedNames.length > 0) {
      return {
        checksStatus: 'failed',
        checksSummary: `必需检查失败（${failedNames.slice(0, 3).join('、')}）`,
      }
    }
    if (passed === required.length) {
      return {
        checksStatus: 'green',
        checksSummary: `全部必需检查通过（${passed}/${required.length}）`,
      }
    }
    return {
      checksStatus: 'pending',
      checksSummary: `必需检查进行中（已通过 ${passed}/${required.length}）`,
    }
  } catch {
    return { checksStatus: 'unknown', checksSummary: null }
  }
}

async function persistLivePrObservationInTx(
  taskId: string,
  snapshot: LivePrObservationSnapshot,
  emitHeadChangedEvent: boolean,
  now: string,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const locked = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        taskId,
      ])
    ).rows[0]
    if (locked === undefined || locked.status !== 'WAITING_HUMAN') return false
    const previous = readLivePrObservation(locked.handoff)
    const headChangedNow =
      emitHeadChangedEvent &&
      snapshot.head_changed &&
      snapshot.observed_head_sha !== null &&
      previous?.observed_head_sha !== snapshot.observed_head_sha
    const nextHandoff = {
      ...(objectRecord(locked.handoff) ?? {}),
      live_pr_observation: snapshot,
    }
    if (headChangedNow) {
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff=$2::jsonb, updated_at=$3
         WHERE id=$1`,
        [taskId, JSON.stringify(nextHandoff), now],
      )
      await ticketEvent(c, taskId, 'ManagedWaitingHumanPrHeadObserved', {
        prNumber: snapshot.pr_number,
        prUrl: snapshot.pr_url,
        boundHeadSha: snapshot.bound_head_sha,
        observedHeadSha: snapshot.observed_head_sha,
        checksStatus: snapshot.checks_status,
        checksSummary: snapshot.checks_summary,
        autoAdoptBlockedReason: snapshot.auto_adopt_blocked_reason,
      })
    } else {
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff=$2::jsonb
         WHERE id=$1`,
        [taskId, JSON.stringify(nextHandoff)],
      )
    }
    return true
  })
}

async function cancelActiveDecisionsForTaskInTx(
  c: PoolClient,
  taskId: string,
  now: string,
): Promise<void> {
  await c.query(
    `UPDATE managed_decision_request
     SET status='CANCELLED', updated_at=$2
     WHERE managed_ticket_task_id=$1
       AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
    [taskId, now],
  )
}

async function hasArchivableStageEvidenceInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  headSha: string,
  workflowNode: WorkflowNodeReference | null,
): Promise<boolean> {
  const stages = await listManagedTicketStagesInTx(c, task.id)
  const mergeSync = objectRecord(objectRecord(task.handoff)?.merge_sync)
  const syncedExecuteSha =
    mergeSync?.synced_head_sha === headSha &&
    typeof mergeSync.execute_commit_sha === 'string' &&
    VALID_SHA.test(mergeSync.execute_commit_sha)
      ? mergeSync.execute_commit_sha
      : null

  const loadedPkg = await loadTicketPackage(c, task.package_digest)
  if (!loadedPkg.ok) return false

  for (const stageDef of loadedPkg.value.package.stages) {
    const passed = stages.filter((entry) => entry.stage === stageDef.stage).at(-1)
    if (
      passed === undefined ||
      !['SUCCEEDED', 'REUSED'].includes(passed.status) ||
      passed.evidence_digest === null ||
      passed.baseline_commit !== task.baseline_commit ||
      passed.package_digest !== task.package_digest ||
      passed.gate_digest !== stageGateDigest(stageDef)
    ) {
      return false
    }
    const expectedCommit =
      stageDef.stage === 'execute' &&
      syncedExecuteSha !== null &&
      passed.output_commit === syncedExecuteSha
        ? syncedExecuteSha
        : headSha
    if (passed.output_commit !== expectedCommit) {
      return false
    }
    if (workflowNode !== null) {
      const validEvidence = await c.query(
        `SELECT id FROM managed_workflow_evidence
         WHERE workflow_id=$1 AND graph_version=$2 AND stage=$3 AND status='VALID'
           AND input_commit=$4 AND stage_digest=$5 AND evidence_digest=$6
           AND (node_id=$7 OR id=$8)
         LIMIT 1`,
        [
          workflowNode.workflow_id,
          workflowNode.graph_version,
          stageDef.stage,
          expectedCommit,
          stageGateDigest(stageDef),
          passed.evidence_digest,
          workflowNode.id,
          passed.reused_from_evidence_id,
        ],
      )
      if (validEvidence.rowCount !== 1) return false
    }
  }
  return true
}

function buildHandoffAfterHumanAdoptHead(
  existingHandoff: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const base = { ...(objectRecord(existingHandoff) ?? {}) }
  delete base.check_gate
  delete base.merge_intent
  delete base.merge_gate
  delete base.redline_downgrade
  delete base.elevated_review_downgrade
  delete base.commit_policy_downgrade
  delete base.pr_review_limit_downgrade
  delete base.rework_envelope
  delete base.ci_rework
  delete base.pr_rework
  // 保留仍为新 HEAD 祖先的 merge_sync 基线（由 EffectiveBranchDelta 自动经 merge-base 复核）
  delete base.infra_backoff
  delete base.head_drift_rejection
  delete base.owner_budget_head_drift
  delete base.live_pr_observation
  const sup = objectRecord(base.supervision)
  if (sup !== null) {
    const nextSup = { ...sup }
    delete nextSup.non_business_exit
    delete nextSup.active_systemic_fault
    delete nextSup.human_reeval
    if (Object.keys(nextSup).length === 0) {
      delete base.supervision
    } else {
      base.supervision = nextSup
    }
  }
  return { ...base, ...patch }
}

async function settleExternalMergeInTx(input: {
  readonly taskId: string
  readonly bound: BoundPrInfo
  readonly pr: PullRequestState
  readonly now: string
}): Promise<Result<SyncWaitingHumanPrStateResult>> {
  const { taskId, bound, pr, now } = input
  return asRole('keel_control', async (c) => {
    // 严格遵守全局锁序：managed_workflow -> managed_action_outbox (ASC) -> managed_check_target (ASC) -> managed_ticket_task
    const boundWfRef = (
      await c.query<{ workflow_id: string; graph_version: number }>(
        `SELECT w.id AS workflow_id, w.current_graph_version AS graph_version
         FROM managed_workflow_node n
         JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.ticket_task_id=$1
         LIMIT 1`,
        [taskId],
      )
    ).rows[0]

    let lockedWf: ManagedWorkflow | null = null
    if (boundWfRef !== undefined) {
      const wfRow = (
        await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE', [
          boundWfRef.workflow_id,
        ])
      ).rows[0]
      if (wfRow !== undefined) {
        const nowMs = Date.parse(now)
        const leaseUntilMs =
          wfRow.lease_until === null ? Number.NaN : Date.parse(String(wfRow.lease_until))
        const hasActiveLease =
          wfRow.lease_token !== null &&
          (!Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs)
        if (wfRow.status === 'RUNNING' || hasActiveLease) {
          return ok({ kind: 'noop' as const, reason: 'workflow_active_lease' as const })
        }
        lockedWf = wfRow
      }
    }

    const outboxes = (
      await c.query<{
        id: string
        status: string
        action: string
        head_sha: string
        pr_number: number | null
        result: unknown
        created_at: string | Date
      }>(
        `SELECT o.id, o.status, i.action, i.head_sha, i.pr_number, o.result, o.created_at
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id=$1
         ORDER BY o.id ASC
         FOR UPDATE OF o`,
        [taskId],
      )
    ).rows
    if (outboxes.some((row) => row.status === 'EXECUTING' || row.status === 'UNCERTAIN')) {
      return ok({ kind: 'noop' as const, reason: 'inflight_outbox' as const })
    }

    const lockedTargets = (
      await c.query<{
        id: string
        status: string
        pr_number: number
        pr_url: string
        remote_url: string
        head_branch: string
        base_branch: string
        head_sha: string
        evidence_digest: string | null
        created_at: string | Date
      }>(
        `SELECT id, status, pr_number, pr_url, remote_url, head_branch, base_branch,
                head_sha, evidence_digest, created_at
         FROM managed_check_target
         WHERE task_id=$1
         ORDER BY id ASC
         FOR UPDATE`,
        [taskId],
      )
    ).rows

    const lockedTask = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        taskId,
      ])
    ).rows[0]
    if (lockedTask === undefined) {
      return ok({ kind: 'noop' as const, reason: 'not_found' as const })
    }
    if (lockedTask.status !== 'WAITING_HUMAN') {
      return ok({ kind: 'noop' as const, reason: 'not_waiting_human' as const })
    }
    if (isActiveTaskLease(lockedTask, now)) {
      return ok({ kind: 'noop' as const, reason: 'task_active_lease' as const })
    }
    const runningStage = await c.query(
      `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
      [taskId],
    )
    if (runningStage.rowCount === 1) {
      return ok({ kind: 'noop' as const, reason: 'running_stage' as const })
    }

    // 在锁内重新校验 repo 绑定与最新 PR 绑定，防止网络读取与写事务之间发生 TOCTOU 漂移
    const lockedRepo = await getRepoBinding(lockedTask.repo_id, c)
    if (lockedRepo === null) {
      return ok({ kind: 'noop' as const, reason: 'not_found' as const })
    }
    const currentBound = await resolveLatestBoundPrInTx(c, lockedTask, lockedRepo)
    if (currentBound === null || !sameBoundPr(bound, currentBound)) {
      return ok({ kind: 'noop' as const, reason: 'pr_identity_mismatch' as const })
    }

    const targetsByNewest = [...lockedTargets].sort((left, right) => {
      const diff = Date.parse(String(right.created_at)) - Date.parse(String(left.created_at))
      return diff !== 0 ? diff : right.id.localeCompare(left.id)
    })
    const latestTarget = targetsByNewest[0] ?? null

    const mergeSha = pr.mergeSha !== null && VALID_SHA.test(pr.mergeSha) ? pr.mergeSha : null
    const observedHead = pr.headSha !== null && VALID_SHA.test(pr.headSha) ? pr.headSha : null
    // 严格 fail-closed：合并收口为 PR_READY / MERGED 时必须精确证实远端 headSha 匹配本地绑定 headSha
    const headMatches = observedHead !== null && observedHead === currentBound.boundHeadSha
    const handoffObj = { ...(objectRecord(lockedTask.handoff) ?? {}) }
    delete handoffObj.live_pr_observation
    delete handoffObj.infra_backoff

    const checkGate = objectRecord(handoffObj.check_gate)
    const workflowNode = await workflowNodeForTicketInTx(c, lockedTask.id)

    const hasMatchingReadyCheckGate =
      headMatches &&
      latestTarget !== null &&
      latestTarget.status === 'READY' &&
      latestTarget.pr_number === currentBound.prNumber &&
      latestTarget.pr_url === currentBound.prUrl &&
      latestTarget.head_sha === currentBound.boundHeadSha &&
      latestTarget.evidence_digest !== null &&
      handoffObj.head_sha === latestTarget.head_sha &&
      checkGate?.target_id === latestTarget.id &&
      checkGate?.evidence_digest === latestTarget.evidence_digest &&
      (checkGate?.head_sha === undefined || checkGate.head_sha === latestTarget.head_sha) &&
      (checkGate?.pr_number === undefined || checkGate.pr_number === latestTarget.pr_number)

    // 情况 1A：completion_target = pr_ready 且本地必检与全部阶段/工作流证据完整匹配，交归档收口 DONE
    if (
      lockedTask.completion_target === 'pr_ready' &&
      hasMatchingReadyCheckGate &&
      (await hasArchivableStageEvidenceInTx(c, lockedTask, currentBound.boundHeadSha, workflowNode))
    ) {
      await cancelActiveDecisionsForTaskInTx(c, lockedTask.id, now)
      assertManagedTicketStatusTransition('WAITING_HUMAN', 'PR_READY', 'ReconcileExternalMerge')
      const nextHandoff = {
        ...handoffObj,
        external_merge_settlement: {
          settled_as: 'PR_READY',
          pr_number: currentBound.prNumber,
          pr_url: currentBound.prUrl,
          head_sha: currentBound.boundHeadSha,
          merge_sha: mergeSha,
          observed_at: now,
        },
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_READY',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$2::jsonb,
             updated_at=$3
         WHERE id=$1`,
        [lockedTask.id, JSON.stringify(nextHandoff), now],
      )
      await ticketEvent(c, lockedTask.id, 'ManagedTicketExternalMergeSettled', {
        settledAs: 'PR_READY',
        prNumber: currentBound.prNumber,
        prUrl: currentBound.prUrl,
        headSha: currentBound.boundHeadSha,
        mergeSha,
      })
      await moveWorkflowNodeAndSyncInTx(c, lockedTask.id, 'PR_READY', null, now)
      return ok({
        kind: 'settled_external_merge' as const,
        status: 'PR_READY' as const,
        prNumber: currentBound.prNumber,
        mergeSha,
        detail: `远端 PR #${currentBound.prNumber} 已合并且本地必检与阶段证据完整匹配，已转 PR_READY 交归档收口。`,
      })
    }

    // 情况 1B：completion_target = merged 且本地必检、全部阶段/工作流证据及精确匹配的 SUCCEEDED merge_pr 回执全部齐全
    const matchedMergeOutbox =
      lockedTask.completion_target === 'merged' && hasMatchingReadyCheckGate && mergeSha !== null
        ? outboxes.find(
            (row) =>
              row.action === 'merge_pr' &&
              row.status === 'SUCCEEDED' &&
              row.head_sha === currentBound.boundHeadSha &&
              row.pr_number === currentBound.prNumber &&
              objectRecord(objectRecord(row.result)?.merge)?.merge_sha === mergeSha,
          )
        : undefined

    if (
      matchedMergeOutbox !== undefined &&
      mergeSha !== null &&
      (await hasArchivableStageEvidenceInTx(c, lockedTask, currentBound.boundHeadSha, workflowNode))
    ) {
      await cancelActiveDecisionsForTaskInTx(c, lockedTask.id, now)
      await releaseMergeQueueSlotInTx(c, { holderTaskId: lockedTask.id })
      assertManagedTicketStatusTransition('WAITING_HUMAN', 'MERGED', 'ReconcileExternalMerge')
      const nextHandoff = {
        ...handoffObj,
        merge_gate: {
          pr_number: currentBound.prNumber,
          pr_url: currentBound.prUrl,
          head_sha: currentBound.boundHeadSha,
          merge_sha: mergeSha,
          merged_at: pr.mergedAt ?? now,
        },
        external_merge_settlement: {
          settled_as: 'MERGED',
          pr_number: currentBound.prNumber,
          pr_url: currentBound.prUrl,
          head_sha: currentBound.boundHeadSha,
          merge_sha: mergeSha,
          outbox_id: matchedMergeOutbox.id,
          observed_at: now,
        },
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='MERGED',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$2::jsonb,
             updated_at=$3
         WHERE id=$1`,
        [lockedTask.id, JSON.stringify(nextHandoff), now],
      )
      await ticketEvent(c, lockedTask.id, 'ManagedTicketExternalMergeSettled', {
        settledAs: 'MERGED',
        prNumber: currentBound.prNumber,
        prUrl: currentBound.prUrl,
        headSha: currentBound.boundHeadSha,
        mergeSha,
        outboxId: matchedMergeOutbox.id,
      })
      await moveWorkflowNodeAndSyncInTx(c, lockedTask.id, 'PR_READY', null, now)
      return ok({
        kind: 'settled_external_merge' as const,
        status: 'MERGED' as const,
        prNumber: currentBound.prNumber,
        mergeSha,
        detail: `远端 PR #${currentBound.prNumber} 已合并并匹配受控 merge_pr 回执（${mergeSha.slice(0, 8)}），已转 MERGED 交归档收口。`,
      })
    }

    // 情况 1C：远端已合并但缺少匹配的本地受控合并/验收证据
    // Option A（#686-26）：若已核验合入默认分支且具合法 40 位 mergeSha，收口 DONE + ManagedExternalMergeSettled 并按仓策略回写/关单；
    // 否则保留 CANCELLED 兜底（不伪造任何验收或合并证据）。
    const canSettleAsDone = mergeSha !== null && pr.baseBranch === lockedRepo.default_branch
    const reasonText = canSettleAsDone
      ? `EXTERNAL_PR_MERGED_SETTLED: PR #${currentBound.prNumber} 已在外部合入默认分支 ${lockedRepo.default_branch}（merge_sha=${mergeSha}）`
      : `EXTERNAL_PR_MERGED_SETTLED: PR #${currentBound.prNumber} 已在远端合并` +
        `（merge_sha=${mergeSha ?? 'unknown'}），因缺少匹配的本地受控合并或验收证据，已结束本地跟踪并释放占用`
    await settleTaskOutboxesOnExternalMergeInTx(c, {
      taskId: lockedTask.id,
      prNumber: currentBound.prNumber,
      prUrl: currentBound.prUrl,
      headSha: observedHead ?? currentBound.boundHeadSha ?? null,
      mergeSha,
      settledAsDone: canSettleAsDone,
      reasonText,
      now,
    })
    const closedCheckTargetIds = await closeOpenCheckTargetsOnTerminalInTx(
      c,
      lockedTask.id,
      reasonText,
      now,
    )
    await cancelActiveDecisionsForTaskInTx(c, lockedTask.id, now)

    const nextGen = Number(lockedTask.control_generation) + 1
    const settledTaskStatus = canSettleAsDone ? 'DONE' : 'CANCELLED'
    assertManagedTicketStatusTransition(
      'WAITING_HUMAN',
      settledTaskStatus,
      canSettleAsDone ? 'ExternalMergeSettled' : 'CancelTicket',
    )
    const nextHandoff = {
      ...handoffObj,
      external_merge_settlement: {
        settled_as: settledTaskStatus,
        pr_number: currentBound.prNumber,
        pr_url: currentBound.prUrl,
        bound_head_sha: currentBound.boundHeadSha,
        observed_head_sha: observedHead,
        merge_sha: mergeSha,
        base_branch: pr.baseBranch,
        external_manual_merge: canSettleAsDone,
        observed_at: now,
      },
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET status=$2,
           control_generation=$3,
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           lease_token=NULL,
           lease_until=NULL,
           last_error=$4,
           handoff=$5::jsonb,
           updated_at=$6
       WHERE id=$1`,
      [
        lockedTask.id,
        settledTaskStatus,
        nextGen,
        canSettleAsDone ? null : reasonText,
        JSON.stringify(nextHandoff),
        now,
      ],
    )
    if (canSettleAsDone) {
      await ticketEvent(c, lockedTask.id, 'ManagedExternalMergeSettled', {
        prNumber: currentBound.prNumber,
        prUrl: currentBound.prUrl,
        mergeSha,
        headSha: observedHead,
        baseBranch: pr.baseBranch,
        headBranch: pr.headBranch,
        mergedAt: pr.mergedAt,
        externalManualMerge: true,
        closedCheckTargetIds,
      })
    }
    await ticketEvent(c, lockedTask.id, 'ManagedTicketExternalMergeSettled', {
      settledAs: settledTaskStatus,
      prNumber: currentBound.prNumber,
      prUrl: currentBound.prUrl,
      boundHeadSha: currentBound.boundHeadSha,
      observedHeadSha: observedHead,
      mergeSha,
      controlGeneration: nextGen,
    })
    if (!canSettleAsDone) {
      await ticketEvent(c, lockedTask.id, 'ManagedTicketCancelled', {
        reason: reasonText,
        controlGeneration: nextGen,
        externalPrMerged: true,
        prNumber: currentBound.prNumber,
        mergeSha,
      })
    }

    if (lockedWf !== null) {
      const boundNode = (
        await c.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM managed_workflow_node
           WHERE workflow_id=$1 AND graph_version=$2 AND ticket_task_id=$3
           FOR UPDATE`,
          [lockedWf.id, lockedWf.current_graph_version, lockedTask.id],
        )
      ).rows[0]
      if (boundNode !== undefined && !['ARCHIVED', 'CANCELLED'].includes(boundNode.status)) {
        const resolvedOutputCommit = canSettleAsDone
          ? await resolveExternalMergeNodeOutputCommitInTx(c, {
              taskId: lockedTask.id,
              taskHandoff: nextHandoff,
              observedHeadSha: observedHead ?? currentBound.boundHeadSha ?? null,
              verifiedMergeSha: mergeSha,
            })
          : null
        if (boundNode.status === 'FAILED') {
          await c.query(
            `UPDATE managed_workflow_node SET status='READY', last_error=NULL, updated_at=$2
             WHERE id=$1 AND status='FAILED'`,
            [boundNode.id, now],
          )
        }
        await c.query(
          `UPDATE managed_workflow_node
           SET status=$2,
               output_commit=CASE WHEN $5::text IS NOT NULL THEN COALESCE(output_commit, $5) ELSE output_commit END,
               last_error=$3,
               updated_at=$4
           WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
          [
            boundNode.id,
            canSettleAsDone ? 'ARCHIVED' : 'CANCELLED',
            canSettleAsDone ? null : reasonText,
            now,
            resolvedOutputCommit,
          ],
        )
        await releaseSingleNodeIssueClaimsInTx(c, boundNode.id, now)
      }

      const isBlockedWorkflowPause =
        lockedWf.status === 'PAUSED' &&
        (isManualPauseError(lockedWf.last_error) ||
          (lockedWf.last_error ?? '').startsWith('OWNER_BUDGET_EXHAUSTED:'))

      if (!isManagedWorkflowTerminal(lockedWf.status)) {
        const nodes = await listWorkflowNodesInTx(c, lockedWf.id, lockedWf.current_graph_version)
        const allArchived = nodes.length > 0 && nodes.every((node) => node.status === 'ARCHIVED')
        if (canSettleAsDone && allArchived) {
          const doneTrigger =
            lockedWf.status === 'RUNNING' ? 'AggregateDone' : 'ExternalMergeSettled'
          const doneCheck = resolveWorkflowTransition(lockedWf.status, 'DONE', doneTrigger)
          if (doneCheck.ok) {
            await releaseWorkflowAndUnarchivedClaimsInTx(c, lockedWf.id, nodes, now)
            await syncManagedWorkflowStatusInTx(c, lockedWf.id, 'DONE', doneTrigger, {
              expectedFromStatuses: [lockedWf.status],
              lastError: null,
              clearLease: true,
              updatedAt: now,
            })
            await workflowEvent(c, lockedWf.id, 'ManagedWorkflowStatusChanged', {
              from: lockedWf.status,
              to: 'DONE',
              action: 'external_merge_settled',
              prNumber: currentBound.prNumber,
              mergeSha,
            })
            await enqueueManagedWorkflowWriteback(c, {
              workflowId: lockedWf.id,
              event: 'merged',
              state: 'DONE',
              now,
              pullRequest: { number: currentBound.prNumber, url: currentBound.prUrl },
              mergeSha,
              externalManualMerge: true,
            })
          }
        } else {
          const summary = summarizeWorkflowNodes(nodes)
          // 若父工作流因人工暂停或预算耗尽被阻断，仅允许在全部节点均已终态收口时收敛 CANCELLED，绝不违规唤醒为 READY
          if (
            summary.status !== lockedWf.status &&
            (!isBlockedWorkflowPause || summary.status === 'CANCELLED')
          ) {
            const wfTrigger =
              summary.status === 'CANCELLED'
                ? 'WorkflowCancel'
                : summary.status === 'READY'
                  ? lockedWf.status === 'WAITING_GATEWAY'
                    ? 'GatewaySettled'
                    : lockedWf.status === 'PAUSED'
                      ? 'WorkflowRetry'
                      : 'ResumeReady'
                  : summary.status === 'WAITING_GATEWAY'
                    ? 'AggregateWaitingGateway'
                    : summary.status === 'WAITING_HUMAN'
                      ? 'AggregateWaitingHuman'
                      : summary.status === 'PAUSED'
                        ? 'AggregatePaused'
                        : null
            if (wfTrigger !== null) {
              const wfCheck = resolveWorkflowTransition(lockedWf.status, summary.status, wfTrigger)
              if (wfCheck.ok) {
                await syncManagedWorkflowStatusInTx(c, lockedWf.id, summary.status, wfTrigger, {
                  expectedFromStatuses: [lockedWf.status],
                  lastError: summary.status === 'CANCELLED' ? reasonText : summary.lastError,
                  clearLease: true,
                  updatedAt: now,
                })
                await workflowEvent(c, lockedWf.id, 'ManagedWorkflowStatusChanged', {
                  from: lockedWf.status,
                  to: summary.status,
                  action: 'external_pr_merged_settled',
                  prNumber: currentBound.prNumber,
                  mergeSha,
                  error: summary.status === 'CANCELLED' ? reasonText : summary.lastError,
                })
                if (summary.status === 'CANCELLED') {
                  await releaseWorkflowAndUnarchivedClaimsInTx(c, lockedWf.id, nodes, now)
                  await enqueueManagedWorkflowWriteback(c, {
                    workflowId: lockedWf.id,
                    event: 'cancelled',
                    state: 'CANCELLED',
                    now,
                    reason: reasonText,
                  })
                }
              }
            }
          }
        }
      }
    }

    return ok({
      kind: 'settled_external_merge' as const,
      status: settledTaskStatus,
      prNumber: currentBound.prNumber,
      mergeSha,
      detail: canSettleAsDone
        ? `远端 PR #${currentBound.prNumber} 已在外部合入默认分支（${mergeSha.slice(0, 7)}），已收口为 DONE 并释放占用。`
        : `远端 PR #${currentBound.prNumber} 已在外部合并，已结束本地跟踪（CANCELLED）并释放占用，未伪造本地验收证据。`,
    })
  })
}

const MANUAL_GATE_DOWNGRADE_KEYS = [
  'redline_downgrade',
  'elevated_review_downgrade',
  'commit_policy_downgrade',
  'pr_review_limit_downgrade',
] as const

async function isWaitingHumanSameHeadCiEligibleInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  boundTargetId: string,
  boundHeadSha: string,
): Promise<boolean> {
  if (
    task.status !== 'WAITING_HUMAN' ||
    isManualPauseError(task.last_error) ||
    (task.last_error ?? '').startsWith('MUST_STOP:') ||
    (task.last_error ?? '').startsWith('UNAUTHORIZED_ACTION:')
  ) {
    return false
  }
  if (await hasManualPauseEventInTx(c, task.id)) {
    return false
  }
  const handoffObj = objectRecord(task.handoff)
  if (
    handoffObj !== null &&
    MANUAL_GATE_DOWNGRADE_KEYS.some((key) => objectRecord(handoffObj[key]) !== null)
  ) {
    return false
  }
  const targetRow = (
    await c.query<{ status: string; head_sha: string }>(
      'SELECT status, head_sha FROM managed_check_target WHERE id=$1 AND task_id=$2',
      [boundTargetId, task.id],
    )
  ).rows[0]
  if (
    targetRow === undefined ||
    targetRow.status !== 'FAILED' ||
    targetRow.head_sha !== boundHeadSha
  ) {
    return false
  }
  if (task.pending_decision_id !== null) {
    const reqRow = (
      await c.query<{
        id: string
        revision: number
        kind: string
        action_category: string
        decision_key: string
      }>(
        `SELECT id, revision, kind, action_category, decision_key
         FROM managed_decision_request
         WHERE id=$1
         ORDER BY revision DESC
         LIMIT 1`,
        [task.pending_decision_id],
      )
    ).rows[0]
    if (reqRow !== undefined) {
      if (
        reqRow.kind === 'business_tradeoff' ||
        reqRow.kind === 'approval' ||
        reqRow.action_category === 'merge_pr' ||
        reqRow.action_category === 'merge_pr.redline' ||
        reqRow.action_category === 'business_tradeoff' ||
        reqRow.decision_key.startsWith('ticket.must_stop') ||
        reqRow.decision_key.startsWith('merge_pr.')
      ) {
        return false
      }
      const humanConfirmed = await c.query(
        `SELECT 1 FROM managed_decision_resolution
         WHERE request_id=$1 AND disposition='human_confirmed'
         LIMIT 1`,
        [reqRow.id],
      )
      if (humanConfirmed.rowCount !== 0) {
        return false
      }
    }
  }
  return true
}

async function settleWaitingHumanSameHeadGreenChecksInTx(input: {
  readonly taskId: string
  readonly bound: BoundPrInfo
  readonly targetId: string
  readonly snapshot: Parameters<typeof settleSameHeadCheckTargetReadyInTx>[1]['snapshot']
  readonly resolvedIntegrationTreeSha: string | null
  readonly now: string
}): Promise<Extract<
  SyncWaitingHumanPrStateResult,
  { readonly kind: 'settled_same_head_checks_ready' }
> | null> {
  const { taskId, bound, targetId, snapshot, resolvedIntegrationTreeSha, now } = input
  return asRole('keel_control', async (c) => {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
    if (!wfLock.ok) return null
    const outboxes = (
      await c.query<{ status: string }>(
        `SELECT o.status
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id=$1
         ORDER BY o.id ASC
         FOR UPDATE OF o`,
        [taskId],
      )
    ).rows
    if (outboxes.some((row) => row.status === 'EXECUTING' || row.status === 'UNCERTAIN')) {
      return null
    }
    const lockedTarget = await lockCheckTargetForRecovery(c, targetId)
    if (lockedTarget === null || lockedTarget.head_sha !== bound.boundHeadSha) {
      return null
    }
    const lockedTask = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        taskId,
      ])
    ).rows[0]
    if (
      lockedTask === undefined ||
      lockedTask.status !== 'WAITING_HUMAN' ||
      isActiveTaskLease(lockedTask, now)
    ) {
      return null
    }
    const runningStage = await c.query(
      `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
      [taskId],
    )
    if (runningStage.rowCount === 1) return null
    const lockedRepo = await getRepoBinding(lockedTask.repo_id, c)
    if (lockedRepo === null) return null
    const currentBound = await resolveLatestBoundPrInTx(c, lockedTask, lockedRepo)
    if (currentBound === null || !sameBoundPr(bound, currentBound)) {
      return null
    }
    if (
      !(await isWaitingHumanSameHeadCiEligibleInTx(c, lockedTask, targetId, bound.boundHeadSha))
    ) {
      return null
    }

    await cancelActiveDecisionsForTaskInTx(c, lockedTask.id, now)
    const nextGen = Number(lockedTask.control_generation) + 1
    assertManagedTicketStatusTransition(lockedTask.status, 'PR_READY', 'PolicyReevalRequeueMerge')
    await c.query(
      `UPDATE managed_ticket_task
       SET status='PR_READY',
           current_stage='land',
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           control_generation=$2,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$3
       WHERE id=$1`,
      [lockedTask.id, nextGen, now],
    )
    const settled = await settleSameHeadCheckTargetReadyInTx(c, {
      task: {
        ...lockedTask,
        status: 'PR_READY',
        control_generation: nextGen,
        last_error: null,
      },
      target: lockedTarget,
      snapshot,
      resolvedIntegrationTreeSha,
      now,
      actorId: 'tianwen-supervisor',
      reason: 'WAITING_HUMAN 巡检发现同一提交远端必需检查已全部通过',
    })
    if (!settled.ok) {
      throw new Error('WAITING_HUMAN_SAME_HEAD_SETTLE_FAILED')
    }

    const cleanedHandoff = { ...settled.value.cleanedHandoff }
    delete cleanedHandoff.live_pr_observation
    delete cleanedHandoff.tianwen_failover
    delete cleanedHandoff.active_writer
    delete cleanedHandoff.infra_backoff
    delete cleanedHandoff.repeated_failure
    delete cleanedHandoff.execute_checkpoint
    const sup = objectRecord(cleanedHandoff.supervision)
    if (sup !== null) {
      const nextSup = { ...sup }
      delete nextSup.human_reeval
      delete nextSup.non_business_exit
      delete nextSup.lease_expiry
      delete nextSup.technical_rejection
      delete nextSup.active_rescue
      if (Object.keys(nextSup).length === 0) {
        delete cleanedHandoff.supervision
      } else {
        cleanedHandoff.supervision = nextSup
      }
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=$2::jsonb
       WHERE id=$1`,
      [lockedTask.id, JSON.stringify(cleanedHandoff)],
    )
    await syncWorkflowOnTaskResumeInTx(c, lockedTask.id, now)
    await moveWorkflowNodeAndSyncInTx(c, lockedTask.id, 'PR_READY', null, now)
    await ticketEvent(c, lockedTask.id, 'ManagedSupervisorDeterministicRecovery', {
      anomaly: 'waiting_human_same_head_checks_green',
      action: 'settle_same_head_checks_ready',
      targetId: settled.value.target.id,
      prNumber: bound.prNumber,
      headSha: bound.boundHeadSha,
      controlGeneration: nextGen,
    })
    return {
      kind: 'settled_same_head_checks_ready' as const,
      status: 'PR_READY' as const,
      prNumber: bound.prNumber,
      headSha: bound.boundHeadSha,
      detail: `远端 PR #${bound.prNumber} 同一提交（${bound.boundHeadSha.slice(0, 8)}）必需检查已在外部全部通过，已恢复证据并收敛至 PR_READY。`,
    }
  }).catch((error: unknown) =>
    error instanceof Error && error.message === 'WAITING_HUMAN_SAME_HEAD_SETTLE_FAILED'
      ? null
      : Promise.reject(error),
  )
}

/**
 * 在 WAITING_HUMAN 期间持续对齐远端 PR 最新状态：
 * - 远端 PR 已合并：本地证据完整时交归档收口，否则干净结束本地跟踪（CANCELLED）并释放占用；
 * - 远端开放 PR head 已更新：观测新提交检查状态，高自治满足 head-drift 安全门禁时自动重验，否则持久化 live_pr_observation 供人工「采纳当前 PR head 继续」。
 */
export async function syncWaitingHumanPrState(
  input: SyncWaitingHumanPrStateInput,
): Promise<Result<SyncWaitingHumanPrStateResult>> {
  if (!validTimestamp(input.now)) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }

  const snapshot = await asRole('keel_control', async (c) => {
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
        input.taskId,
      ])
    ).rows[0]
    if (task === undefined) return { kind: 'not_found' as const }
    if (task.status !== 'WAITING_HUMAN') return { kind: 'not_waiting_human' as const }
    if (isActiveTaskLease(task, input.now)) return { kind: 'task_active_lease' as const }
    const repo = await getRepoBinding(task.repo_id, c)
    if (repo === null) return { kind: 'not_found' as const }
    const bound = await resolveLatestBoundPrInTx(c, task, repo)
    if (bound === null) return { kind: 'no_bound_pr' as const }
    return { kind: 'ready' as const, task, repo, bound }
  })
  if (snapshot.kind !== 'ready') {
    return ok({ kind: 'noop', reason: snapshot.kind })
  }

  const { task, repo, bound } = snapshot
  let pr: PullRequestState
  if (input.preObservedPr !== undefined) {
    pr = input.preObservedPr
  } else {
    if (input.pullRequestStates.getPullRequest === undefined) {
      return ok({ kind: 'noop', reason: 'no_bound_pr' })
    }
    let observed: Result<PullRequestState>
    try {
      observed = await input.pullRequestStates.getPullRequest({
        repoId: task.repo_id,
        remoteUrl: repo.remote_url,
        number: bound.prNumber,
      })
    } catch (error) {
      return err(errorFrom(error, 'HARNESS_UNAVAILABLE', '查询远端 PR 状态异常'))
    }
    if (!observed.ok) return observed
    pr = observed.value
  }

  if (!isMatchingBoundPr(bound, pr)) {
    // 刷新 observed_at 避免身份异常的旧 PR 在扫描器中每轮热循环
    await persistLivePrObservationInTx(
      task.id,
      {
        pr_number: bound.prNumber,
        pr_url: bound.prUrl,
        bound_head_sha: bound.boundHeadSha,
        observed_head_sha: null,
        head_changed: false,
        state: pr.state,
        merged: pr.merged,
        merge_sha: null,
        checks_status: 'unknown',
        checks_summary: null,
        auto_adopt_blocked_reason: null,
        observed_at: input.now,
      },
      false,
      input.now,
    )
    return ok({ kind: 'noop', reason: 'pr_identity_mismatch' })
  }

  // 分支 1：远端 PR 已合并
  if (pr.state === 'closed' && pr.merged) {
    return settleExternalMergeInTx({ taskId: task.id, bound, pr, now: input.now })
  }

  // 分支 2：远端 PR 关闭未合并 —— 仅刷新观察时间戳防空转，避免与关闭未合并收敛通道耦合
  if (pr.state === 'closed' && !pr.merged) {
    await persistLivePrObservationInTx(
      task.id,
      {
        pr_number: bound.prNumber,
        pr_url: bound.prUrl || pr.url,
        bound_head_sha: bound.boundHeadSha,
        observed_head_sha: pr.headSha !== null && VALID_SHA.test(pr.headSha) ? pr.headSha : null,
        head_changed: false,
        state: 'closed',
        merged: false,
        merge_sha: null,
        checks_status: 'unknown',
        checks_summary: null,
        auto_adopt_blocked_reason: null,
        observed_at: input.now,
      },
      false,
      input.now,
    )
    return ok({ kind: 'noop', reason: 'pr_closed_unmerged' })
  }

  const observedHeadSha = pr.headSha !== null && VALID_SHA.test(pr.headSha) ? pr.headSha : null
  if (observedHeadSha === null || observedHeadSha === bound.boundHeadSha) {
    let sameHeadChecksStatus: LivePrChecksStatus = 'unknown'
    if (
      observedHeadSha !== null &&
      observedHeadSha === bound.boundHeadSha &&
      input.requiredChecks !== undefined &&
      bound.targetId !== null
    ) {
      const targetId = bound.targetId
      const candidateTarget = await asRole('keel_control', async (c) => {
        const freshTask = (
          await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
            task.id,
          ])
        ).rows[0]
        if (freshTask === undefined || freshTask.status !== 'WAITING_HUMAN') return null
        if (
          !(await isWaitingHumanSameHeadCiEligibleInTx(c, freshTask, targetId, bound.boundHeadSha))
        ) {
          return null
        }
        return lockCheckTargetForRecovery(c, targetId)
      })

      if (candidateTarget !== null) {
        const live = await observeLiveSameHeadChecks({
          task,
          target: candidateTarget,
          requiredChecks: input.requiredChecks,
          now: input.now,
        })
        if (live.kind === 'pending') {
          sameHeadChecksStatus = 'pending'
        } else if (live.kind === 'failed') {
          sameHeadChecksStatus = 'failed'
        } else if (live.kind === 'ready') {
          sameHeadChecksStatus = 'green'
          const settledSameHead = await settleWaitingHumanSameHeadGreenChecksInTx({
            taskId: task.id,
            bound,
            targetId,
            snapshot: live.snapshot,
            resolvedIntegrationTreeSha: live.resolvedIntegrationTreeSha,
            now: input.now,
          })
          if (settledSameHead !== null) {
            return ok(settledSameHead)
          }
        }
      }
    }

    await persistLivePrObservationInTx(
      task.id,
      {
        pr_number: bound.prNumber,
        pr_url: bound.prUrl || pr.url,
        bound_head_sha: bound.boundHeadSha,
        observed_head_sha: observedHeadSha ?? bound.boundHeadSha,
        head_changed: false,
        state: 'open',
        merged: false,
        merge_sha: null,
        checks_status: sameHeadChecksStatus,
        checks_summary: null,
        auto_adopt_blocked_reason: null,
        observed_at: input.now,
      },
      false,
      input.now,
    )
    return ok({
      kind: 'unchanged',
      prNumber: bound.prNumber,
      boundHeadSha: bound.boundHeadSha,
      observedHeadSha: observedHeadSha ?? bound.boundHeadSha,
    })
  }

  // 分支 3：远端开放 PR head 已推进/更新
  const previousObs = readLivePrObservation(task.handoff)
  const sameObservedHead =
    previousObs !== null &&
    previousObs.bound_head_sha === bound.boundHeadSha &&
    previousObs.observed_head_sha === observedHeadSha
  const prevObservedMs = previousObs === null ? Number.NaN : Date.parse(previousObs.observed_at)
  const nowMs = Date.parse(input.now)
  const checksWithinCooldown =
    sameObservedHead &&
    !input.forceRecheck &&
    Number.isFinite(prevObservedMs) &&
    Number.isFinite(nowMs) &&
    nowMs - prevObservedMs < MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS &&
    (previousObs.checks_status === 'green' || previousObs.checks_status === 'failed')

  const checksInfo = checksWithinCooldown
    ? {
        checksStatus: previousObs.checks_status,
        checksSummary: previousObs.checks_summary,
      }
    : await observeUpdatedPrChecks({
        requiredChecks: input.requiredChecks,
        repoId: task.repo_id,
        remoteUrl: repo.remote_url,
        checkNames: bound.requiredChecks,
        prNumber: bound.prNumber,
        expectedHeadSha: observedHeadSha,
        now: input.now,
      })

  let autoAdoptBlockedReason: string | null = sameObservedHead
    ? previousObs.auto_adopt_blocked_reason
    : null
  const allowAutoAdopt = input.allowAutoAdopt !== false
  const alreadyBlockedForThisHead =
    sameObservedHead && !input.forceRecheck && previousObs.auto_adopt_blocked_reason !== null
  const canAutoAdopt =
    allowAutoAdopt &&
    !alreadyBlockedForThisHead &&
    resolveAutonomyRuntimeCapabilities(repo.autonomy_preset).autoReworkAndRootRecovery

  if (canAutoAdopt) {
    const reconciled = await reconcileTicketHeadDrift({
      taskId: task.id,
      remoteUrl: repo.remote_url,
      baseBranch: bound.baseBranch,
      headBranch: bound.headBranch,
      prNumber: bound.prNumber,
      ...(bound.targetId === null ? {} : { targetId: bound.targetId }),
      trigger: 'waiting_human_pr_sync',
      pullRequestStates: input.pullRequestStates,
      now: input.now,
    })
    if (reconciled.ok && reconciled.value.outcome === 'adopted_reverify') {
      return ok({
        kind: 'auto_adopted',
        status: 'READY',
        nextStage: reconciled.value.nextStage,
        prNumber: bound.prNumber,
        previousHeadSha: bound.boundHeadSha,
        adoptedHeadSha: reconciled.value.headSha,
        detail: `远端 PR #${bound.prNumber} 已安全更新至 ${reconciled.value.headSha.slice(0, 8)}，高自治自动采纳并进入 ${reconciled.value.nextStage} 重验。`,
      })
    }
    if (reconciled.ok && reconciled.value.outcome === 'rejected_waiting_human') {
      autoAdoptBlockedReason = reconciled.value.detail
    } else if (!reconciled.ok) {
      autoAdoptBlockedReason = reconciled.error.detail
    }
  }

  await persistLivePrObservationInTx(
    task.id,
    {
      pr_number: bound.prNumber,
      pr_url: bound.prUrl || pr.url,
      bound_head_sha: bound.boundHeadSha,
      observed_head_sha: observedHeadSha,
      head_changed: true,
      state: 'open',
      merged: false,
      merge_sha: null,
      checks_status: checksInfo.checksStatus,
      checks_summary: checksInfo.checksSummary,
      auto_adopt_blocked_reason: autoAdoptBlockedReason,
      observed_at: input.now,
    },
    true,
    input.now,
  )

  return ok({
    kind: 'head_updated_waiting_human',
    prNumber: bound.prNumber,
    boundHeadSha: bound.boundHeadSha,
    observedHeadSha,
    checksStatus: checksInfo.checksStatus,
    checksSummary: checksInfo.checksSummary,
    autoAdoptBlockedReason,
    detail:
      `远端 PR #${bound.prNumber} head 已从 ${bound.boundHeadSha.slice(0, 8)} 更新至 ${observedHeadSha.slice(0, 8)}` +
      `${checksInfo.checksSummary ? `（${checksInfo.checksSummary}）` : ''}，可通过「采纳当前 PR head 继续」同步工作树并重跑验证。`,
  })
}

function resolveAdoptHeadReadyTrigger(
  status: ManagedTicketTask['status'],
): Parameters<typeof assertManagedTicketStatusTransition>[2] | null {
  switch (status) {
    case 'WAITING_HUMAN':
      return 'DecisionAccepted'
    case 'PR_CHECKS_FAILED':
      return 'AutoRework'
    case 'PR_READY':
      return 'HeadDriftReverify'
    case 'PAUSED':
      return 'ResumeTicket'
    default:
      return null
  }
}

/**
 * 人工显式执行「采纳当前 PR head 继续」：
 * 1. 先只读核验远端开放 PR 精确 head_sha、远端分支提交、改动路径安全（阻断越界符号链接与子模块）与 diff 摘要；
 * 2. 在严格遵守全局锁序的事务内复核控制代次、租约、请求版本、绑定关系与预算后，才留存唯一本地备份 ref 并将工作树切齐；
 * 3. 若事务落盘失败或抛出异常，立即将工作树回滚至原 HEAD，杜绝磁盘与数据库分裂。
 */
export async function adoptCurrentPrHeadForWaitingHuman(
  input: AdoptCurrentPrHeadInput,
): Promise<Result<AdoptCurrentPrHeadResult>> {
  if (!VALID_SHA.test(input.headSha)) {
    return err(makeError('SCHEMA_VIOLATION', 'headSha 必须是 40 位小写十六进制 Git SHA'))
  }
  if (!validTimestamp(input.now)) {
    return err(makeError('SCHEMA_VIOLATION', 'now 不是合法时间戳'))
  }
  const actorId = input.actorId?.trim() || 'local-operator'
  const reasonText = input.reason?.trim() || '人工确认采纳远端 PR 最新 head 继续验证'

  const task = await getManagedActionTask(input.taskId)
  if (task === null) {
    return err(makeError('NOT_FOUND', `找不到 ticket task ${input.taskId}`))
  }
  if (resolveAdoptHeadReadyTrigger(task.status) === null) {
    return err(makeError('CONFLICT', `ticket task 当前状态 ${task.status} 不允许采纳远端 PR head`))
  }
  if (isActiveTaskLease(task, input.now)) {
    return err(makeError('CONFLICT', 'ticket task 当前持有活跃执行租约，请稍后再采纳远端 PR head'))
  }
  if (
    input.expectedRequestId !== undefined &&
    task.pending_decision_id !== input.expectedRequestId
  ) {
    return err(makeError('STALE_EVIDENCE', '待决请求版本已变化，请刷新后再采纳远端 PR head'))
  }
  const repo = await getRepoBinding(task.repo_id)
  if (repo === null) {
    return err(makeError('NOT_FOUND', '找不到仓库绑定'))
  }

  const preflight = await asRole('keel_control', async (c) => {
    const bound = await resolveLatestBoundPrInTx(c, task, repo)
    if (bound === null) return { kind: 'no_pr' as const }
    const inflight = await c.query(
      `SELECT 1 FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id = o.action_intent_id
       WHERE i.task_id=$1 AND o.status IN ('EXECUTING','UNCERTAIN')
       LIMIT 1`,
      [task.id],
    )
    if (inflight.rowCount === 1) return { kind: 'inflight' as const }
    const running = await c.query(
      `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
      [task.id],
    )
    if (running.rowCount === 1) return { kind: 'running' as const }
    return { kind: 'ok' as const, bound }
  })
  if (preflight.kind === 'no_pr') {
    return err(makeError('NOT_FOUND', '找不到当前任务绑定的 PR 信息'))
  }
  if (preflight.kind === 'inflight') {
    return err(makeError('CONFLICT', '存在执行中或待对账的外部动作，不能采纳远端 PR head'))
  }
  if (preflight.kind === 'running') {
    return err(makeError('CONFLICT', '存在运行中的执行阶段，不能采纳远端 PR head'))
  }
  const { bound } = preflight

  const isLocalFileRemote = repo.remote_url.startsWith('file://')
  if (input.pullRequestStates?.getPullRequest === undefined) {
    if (!isLocalFileRemote) {
      return err(
        makeError(
          'CAPABILITY_UNSUPPORTED',
          '缺少 GitHub PR 只读状态网关凭据（KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login），拒绝在未核实远端 PR 开放状态与 head_sha 前采纳提交',
        ),
      )
    }
  } else {
    let remotePr: Result<PullRequestState>
    try {
      remotePr = await input.pullRequestStates.getPullRequest({
        repoId: task.repo_id,
        remoteUrl: repo.remote_url,
        number: bound.prNumber,
      })
    } catch (error) {
      return err(errorFrom(error, 'HARNESS_UNAVAILABLE', '查询远端 PR 状态异常'))
    }
    if (!remotePr.ok) return remotePr
    if (!isMatchingBoundPr(bound, remotePr.value)) {
      return err(makeError('CONFLICT', `远端 PR #${bound.prNumber} 与任务绑定分支或仓库不匹配`))
    }
    if (remotePr.value.state === 'closed') {
      return err(
        makeError(
          'CONFLICT',
          remotePr.value.merged
            ? `远端 PR #${bound.prNumber} 已合并，请核对远端 PR 状态以自动收口`
            : `远端 PR #${bound.prNumber} 已关闭（未合并），不能继续采纳 head`,
        ),
      )
    }
    const skipNullShaOnFileFixture =
      isLocalFileRemote && remotePr.value.url.trim() === '' && remotePr.value.headSha === null
    if (!skipNullShaOnFileFixture && remotePr.value.headSha !== input.headSha) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `远端 PR #${bound.prNumber} 当前 head_sha (${remotePr.value.headSha ?? '未知'}) 与提交采纳的 (${input.headSha}) 不一致，请刷新后重试`,
        ),
      )
    }
  }

  const worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) return worktree
  if (!worktree.value.clean) {
    return err(
      makeError('WORKSPACE_ERROR', '本地 worktree 存在未提交改动，拒绝覆盖以采纳远端 PR head'),
    )
  }
  if (worktree.value.branch !== bound.headBranch) {
    return err(
      makeError(
        'CONFLICT',
        `本地 worktree 分支 (${worktree.value.branch}) 与绑定 PR 分支 (${bound.headBranch}) 不一致`,
      ),
    )
  }

  const localHeadSha = worktree.value.head
  // 始终从远端只读拉取并核验远端分支精确等于 input.headSha（即使本地恰好已在该 SHA，也不允许跳过远端核实）
  const fetched = await fetchRemotePrHeadForAdoption({
    worktreePath: task.worktree_path,
    remoteUrl: repo.remote_url,
    baseBranch: bound.baseBranch,
    headBranch: bound.headBranch,
    localHeadSha,
    expectedRemoteHeadSha: input.headSha,
    ...(repo.git_remote_timeout_ms === null || repo.git_remote_timeout_ms === undefined
      ? {}
      : { timeoutMs: resolveGitRemoteTimeoutMs(repo.git_remote_timeout_ms) }),
  })
  if (!fetched.ok) return fetched

  const files = await computeTaskEffectiveBranchDelta(task.worktree_path, task, input.headSha, {
    baseBranch: repo.default_branch,
  })
  if (!files.ok) return files
  const sec = await inspectChangedPathsSecurity(
    task.worktree_path,
    files.value.changedFiles,
    input.headSha,
  )
  if (!sec.ok) return sec

  const computedDiff = await diffDigest(task.worktree_path, task.baseline_commit, input.headSha)
  if (!computedDiff.ok) return computedDiff

  let worktreeHeadMoved = false
  const rollbackIfMoved = async () => {
    if (worktreeHeadMoved && localHeadSha !== input.headSha) {
      await rollbackWorktreeHeadToSha({
        worktreePath: task.worktree_path,
        headBranch: bound.headBranch,
        rollbackSha: localHeadSha,
      })
      worktreeHeadMoved = false
    }
  }

  try {
    const txResult = await asRole<Result<AdoptCurrentPrHeadResult>>('keel_control', async (c) => {
      // 严格遵守全局锁序：managed_workflow -> managed_action_outbox (ASC) -> managed_check_target (ASC) -> managed_ticket_task
      const wfLock = await lockWorkflowForTaskResumeInTx(c, task.id)
      if (!wfLock.ok) return wfLock

      const outboxes = (
        await c.query<{ id: string; status: string }>(
          `SELECT o.id, o.status
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id=$1
           ORDER BY o.id ASC
           FOR UPDATE OF o`,
          [task.id],
        )
      ).rows
      if (outboxes.some((row) => row.status === 'EXECUTING' || row.status === 'UNCERTAIN')) {
        return err(makeError('CONFLICT', '存在执行中或待对账的外部动作，不能采纳远端 PR head'))
      }

      await c.query(
        'SELECT id FROM managed_check_target WHERE task_id=$1 ORDER BY id ASC FOR UPDATE',
        [task.id],
      )

      const lockedTask = (
        await c.query<ManagedTicketTask & { readonly pr_rework_count?: number }>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [task.id],
        )
      ).rows[0]
      if (lockedTask === undefined) {
        return err(makeError('NOT_FOUND', `找不到 ticket task ${task.id}`))
      }
      if (lockedTask.control_generation !== task.control_generation) {
        return err(makeError('CONFLICT', 'ticket task 控制代次已变化，请刷新后再采纳远端 PR head'))
      }
      if (isActiveTaskLease(lockedTask, input.now)) {
        return err(
          makeError('CONFLICT', 'ticket task 当前持有活跃执行租约，请稍后再采纳远端 PR head'),
        )
      }
      if (
        input.expectedRequestId !== undefined &&
        lockedTask.pending_decision_id !== input.expectedRequestId
      ) {
        return err(makeError('STALE_EVIDENCE', '待决请求版本已变化，请刷新后再采纳远端 PR head'))
      }
      const readyTrigger = resolveAdoptHeadReadyTrigger(lockedTask.status)
      if (readyTrigger === null) {
        return err(
          makeError('CONFLICT', `ticket task 当前状态 ${lockedTask.status} 不允许采纳远端 PR head`),
        )
      }
      const runningStage = await c.query(
        `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
        [lockedTask.id],
      )
      if (runningStage.rowCount === 1) {
        return err(makeError('CONFLICT', '存在运行中的执行阶段，不能采纳远端 PR head'))
      }

      const lockedRepo = await getRepoBinding(lockedTask.repo_id, c)
      if (lockedRepo === null) {
        return err(makeError('NOT_FOUND', '找不到仓库绑定'))
      }
      const currentBound = await resolveLatestBoundPrInTx(c, lockedTask, lockedRepo)
      if (currentBound === null || !sameBoundPr(bound, currentBound)) {
        return err(makeError('STALE_EVIDENCE', '任务绑定的 PR 已变化，请刷新后重试'))
      }

      // PAUSED 态显式采纳仍须遵守所有者预算与策略撤销门禁
      let remainingExplicitAttempts: number | null = null
      if (lockedTask.status === 'PAUSED') {
        const budgetCheck = await checkRootBudgetForExplicitResumeInTx(c, {
          taskId: lockedTask.id,
          repoId: lockedTask.repo_id,
          now: input.now,
        })
        if (!budgetCheck.ok) {
          return err(makeError('CONFLICT', budgetCheck.reason))
        }
        remainingExplicitAttempts = budgetCheck.remainingExplicitAttempts
        if (remainingExplicitAttempts !== null && remainingExplicitAttempts <= 0) {
          return err(
            makeError(
              'CONFLICT',
              `ticket ${lockedTask.ticket_id} 已达所有者显式尝试上限，无法恢复执行`,
            ),
          )
        }
      }

      const loadedPkg = await loadTicketPackage(c, lockedTask.package_digest)
      if (!loadedPkg.ok) return loadedPkg
      const executeDef = loadedPkg.value.package.stages.find((entry) => entry.stage === 'execute')
      if (executeDef === undefined) {
        return err(makeError('PROTOCOL_ERROR', '固定包缺少 execute 阶段定义'))
      }

      const maxAttemptRow = (
        await c.query<{ max_attempt: number }>(
          'SELECT COALESCE(MAX(attempt), 0)::int AS max_attempt FROM managed_ticket_stage WHERE task_id=$1',
          [lockedTask.id],
        )
      ).rows[0]
      const nextAttempt =
        Math.max(Number(lockedTask.attempts), Number(maxAttemptRow?.max_attempt ?? 0)) + 1
      const extraAttemptSlice =
        remainingExplicitAttempts === null ? 4 : Math.min(4, Math.max(1, remainingExplicitAttempts))
      const nextMaxAttempts = Math.max(
        Number(lockedTask.max_attempts),
        nextAttempt + extraAttemptSlice,
      )

      // 所有数据库前置锁与门禁均已通过，此时才在锁内推进干净工作树并做隔离校验
      const applied = await applyHumanConfirmedPrHeadToWorktree({
        worktreePath: lockedTask.worktree_path,
        headBranch: currentBound.headBranch,
        localHeadSha,
        targetHeadSha: input.headSha,
        fastForward: fetched.value.fastForward,
        backupTag: `${lockedTask.id.slice(0, 8)}-g${Number(lockedTask.control_generation)}`,
      })
      if (!applied.ok) return applied
      worktreeHeadMoved = localHeadSha !== input.headSha
      const backupRef = applied.value.backupRef

      const isolated = await isolationViolations(lockedTask.worktree_path)
      if (!isolated.ok) return isolated

      const invalidateMsg = `PR_HEAD_ADOPTED: 人工已采纳 PR #${currentBound.prNumber} 最新提交 ${input.headSha}，旧交付动作与检查证据已失效`
      const pendingOutboxIds = outboxes
        .filter((row) => row.status === 'PENDING' || row.status === 'LEASED')
        .map((row) => row.id)
      if (pendingOutboxIds.length > 0) {
        await c.query(
          `UPDATE managed_action_outbox
           SET status='BLOCKED', lease_token=NULL, lease_until=NULL, last_error=$2, updated_at=$3
           WHERE id = ANY($1::uuid[]) AND status IN ('PENDING','LEASED')`,
          [pendingOutboxIds, invalidateMsg, input.now],
        )
      }
      await c.query(
        `UPDATE managed_execution_permit p
         SET status='REVOKED'
         FROM managed_action_intent i
         WHERE p.action_intent_id=i.id
           AND i.task_id=$1
           AND p.status='VALID'`,
        [lockedTask.id],
      )
      await releaseMergeQueueSlotInTx(c, { holderTaskId: lockedTask.id })
      await c.query(
        `UPDATE managed_check_target
         SET status='FAILED', failure_kind='PR_HEAD_DRIFT', lease_token=NULL, lease_until=NULL,
             next_attempt_at=NULL, last_error=$2, updated_at=$3
         WHERE task_id=$1 AND status IN ('PENDING','CHECKING')`,
        [lockedTask.id, invalidateMsg, input.now],
      )
      await cancelActiveDecisionsForTaskInTx(c, lockedTask.id, input.now)

      const workflowNode = await workflowNodeForTicketInTx(c, lockedTask.id)
      if (workflowNode !== null) {
        await invalidateNodeEvidence(
          c,
          workflowNode.workflow_id,
          workflowNode.id,
          'HUMAN_ADOPTED_PR_HEAD',
          ['execute', 'verify', 'review', 'land'],
        )
      }

      const stageId = randomUUID()
      const syntheticInputDigest = sha256CanonicalJson({
        human_adopted_pr_head: true,
        pr_number: currentBound.prNumber,
        previous_head_sha: currentBound.boundHeadSha,
        adopted_head_sha: input.headSha,
        actor_id: actorId,
      })
      const syntheticResult = {
        schema_version: '1.0',
        stage: 'execute',
        status: 'completed',
        summary: `人工确认采纳 PR #${currentBound.prNumber} 最新提交 ${input.headSha}，进入全量 verify → review → land 重验。`,
        commit: input.headSha,
        worktree_head: input.headSha,
      }
      const syntheticEvidence = {
        adopted_pr_head: {
          pr_number: currentBound.prNumber,
          pr_url: currentBound.prUrl,
          previous_head_sha: currentBound.boundHeadSha,
          adopted_head_sha: input.headSha,
          remote_base_sha: fetched.value.remoteBaseSha,
          actor_id: actorId,
          reason: reasonText,
          backup_ref: backupRef,
        },
        git: {
          diff_digest: computedDiff.value,
        },
      }
      await c.query(
        `INSERT INTO managed_ticket_stage(
          id, task_id, stage, attempt, status, package_digest, baseline_commit,
          input_commit, input_digest, gate_digest
        ) VALUES($1,$2,'execute',$3,'RUNNING',$4,$5,$6,$7,$8)`,
        [
          stageId,
          lockedTask.id,
          nextAttempt,
          lockedTask.package_digest,
          lockedTask.baseline_commit,
          currentBound.boundHeadSha,
          syntheticInputDigest,
          stageGateDigest(executeDef),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_stage
         SET status='SUCCEEDED',
             output_commit=$2,
             output_digest=$3,
             evidence_digest=$4,
             result=$5::jsonb,
             evidence=$6::jsonb,
             usage='{"tokens_in":0,"tokens_out":0,"cost_usd":0,"cost_basis":"billed"}'::jsonb,
             ended_at=$7
         WHERE id=$1`,
        [
          stageId,
          input.headSha,
          sha256CanonicalJson(syntheticResult),
          sha256CanonicalJson(syntheticEvidence),
          JSON.stringify(syntheticResult),
          JSON.stringify(syntheticEvidence),
          input.now,
        ],
      )
      await recordWorkflowStageEvidence(
        c,
        workflowNode,
        'execute',
        executeDef,
        input.headSha,
        computedDiff.value,
        currentBound.headBranch,
        syntheticResult,
        syntheticEvidence,
        lockedTask.package_digest,
      )

      const nextGeneration = Number(lockedTask.control_generation) + 1
      const nextHandoff = buildHandoffAfterHumanAdoptHead(lockedTask.handoff, {
        head_sha: input.headSha,
        diff_digest: computedDiff.value,
        adopted_pr_head: {
          pr_number: currentBound.prNumber,
          pr_url: currentBound.prUrl,
          previous_head_sha: currentBound.boundHeadSha,
          adopted_head_sha: input.headSha,
          remote_base_sha: fetched.value.remoteBaseSha,
          actor_id: actorId,
          reason: reasonText,
          backup_ref: backupRef,
          adopted_at: input.now,
        },
      })

      assertManagedTicketStatusTransition(lockedTask.status, 'READY', readyTrigger)
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             current_stage='verify',
             attempts=GREATEST(attempts, $5),
             control_generation=$2,
             max_attempts=$6,
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$3::jsonb,
             updated_at=$4
         WHERE id=$1`,
        [
          lockedTask.id,
          nextGeneration,
          JSON.stringify(nextHandoff),
          input.now,
          nextAttempt,
          nextMaxAttempts,
        ],
      )
      await ticketEvent(c, lockedTask.id, 'ManagedPrHeadAdopted', {
        prNumber: currentBound.prNumber,
        prUrl: currentBound.prUrl,
        previousHeadSha: currentBound.boundHeadSha,
        adoptedHeadSha: input.headSha,
        remoteBaseSha: fetched.value.remoteBaseSha,
        diffDigest: computedDiff.value,
        actorId,
        reason: reasonText,
        backupRef,
        controlGeneration: nextGeneration,
      })

      if (workflowNode !== null) {
        await c.query(
          `UPDATE managed_workflow_node
           SET status='READY', last_error=NULL, updated_at=$2
           WHERE id=$1 AND status IN ('PR_READY','WAITING_GATEWAY')`,
          [workflowNode.id, input.now],
        )
        const wfStatusRow = (
          await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
            workflowNode.workflow_id,
          ])
        ).rows[0]
        if (wfStatusRow?.status === 'WAITING_GATEWAY') {
          await syncManagedWorkflowStatusInTx(
            c,
            workflowNode.workflow_id,
            'READY',
            'GatewaySettled',
            {
              expectedFromStatuses: ['WAITING_GATEWAY'],
              lastError: null,
              clearLease: true,
              updatedAt: input.now,
            },
          )
        }
      }
      await syncWorkflowOnTaskResumeInTx(c, lockedTask.id, input.now)

      return ok({
        taskId: lockedTask.id,
        decision: 'adopt_head' as const,
        status: 'READY' as const,
        prNumber: currentBound.prNumber,
        previousHeadSha: currentBound.boundHeadSha,
        headSha: input.headSha,
        prClosed: false as const,
        controlGeneration: nextGeneration,
        prReworkCount: Number(lockedTask.pr_rework_count ?? 0),
        backupRef,
      })
    })
    if (!txResult.ok) {
      await rollbackIfMoved()
    }
    return txResult
  } catch (error) {
    await rollbackIfMoved()
    throw error
  }
}
