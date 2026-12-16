/**
 * 自适应救援账本、有效进展取证、历史经验统计与受控重规划/等待对账持久化（#377，Control Plane）。
 *
 * 严格约束（C2）：
 *   - 仅 Control Plane (`keel_control`) 读写任务台账、事件与子工作流，Execution Plane 零写权限；
 *   - 不直接让天问修改状态机或数据库，所有重规划、并发隔离、依赖等待与冷却恢复均通过 Control 核验；
 *   - 继承成本/token/救援次数写死在 `ManagedWorkflowBound` 与子任务 `handoff.replan_budget_inheritance`，
 *     重启与拆分后均无法洗白或绕过预算上限。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { syncTicketBranchWithBase } from '../../fact/git-push.js'
import type {
  DelegationPolicyVersion,
  JstackRoutePackage,
  JstackRoutePlan,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
} from '../../shared/redline-policy.js'
import { blockPendingActionsInTx } from './action-control.js'
import { getRepoBinding, rebindCheckTargetPermitIfNeededInTx } from './action-store.js'
import {
  ADAPTIVE_COOLDOWN_ERROR_PREFIX,
  type AdaptiveFaultClass,
  type AdaptiveRescueAction,
  type AdaptiveRescueHistoryEntry,
  type AdaptiveRescuePolicyConfig,
  DEPENDENCY_WAIT_ERROR_PREFIX,
  DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX,
  deriveOwnerHardBudgetCaps,
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  type IndependentBudgetLedger,
  normalizeErrorSignature,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
  type OwnerHardBudgetCaps,
  type ProgressEvidenceSnapshot,
  REPLAN_CHILD_ERROR_PREFIX,
  REPLAN_DELIVERED_ERROR_PREFIX,
  REPLAN_FAILED_ERROR_PREFIX,
  type ReplanBudgetInheritance,
  type ReplanSpecInput,
  readReplanBudgetInheritance,
  type VerifiedRecoveryExperienceStat,
  validateControlledReplanSpec,
} from './adaptive-rescue-policy.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
  readTaskBudgetUsage,
} from './budget-evidence.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { checkAuthorizationAvailable, lockCheckTargetForRecovery } from './check-store.js'
import { filterActiveDelegationPolicies, scopePathsOverlap } from './escalation-policy.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { isManualPauseError, normalizedErrorCode } from './liveness-policy.js'
import { hasManualPauseEventInTx, readTicketLivenessInTx } from './liveness-store.js'
import { inheritWorkflowObligationLedgerInTx } from './requirement-obligations.js'
import { buildTicketPackageForNode, routePlanDigest, validateRoutePlan } from './route-protocol.js'
import { isAdvisoryPlanningPackage } from './ticket-protocol.js'
import { findParallelActiveScopeConflictsInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  objectRecord,
  ticketEvent,
  toIsoString,
} from './ticket-store.js'
import { inspectTicketWorktree } from './ticket-workspace.js'
import { reconcilePausedRootVerificationWorkflowsInTx } from './workflow-root-verification.js'
import {
  assertManagedWorkflowStatusTransition,
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  readParentWorkflowCohortInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
  wakeOwnerBudgetExhaustedWorkflowsInTx,
  workflowEvent,
} from './workflow-store.js'

export type { ReplanBudgetInheritance }
export {
  deriveOwnerHardBudgetCaps,
  filterActiveDelegationPolicies as filterActiveSupervisorPolicies,
  readReplanBudgetInheritance,
}

const VALID_ADAPTIVE_ACTIONS = new Set<AdaptiveRescueAction>([
  'reobserve_checks',
  'reverify',
  'rework',
  'adopt_commit',
  'reset_worktree',
  'expand_scope',
  'switch_diagnostic_profile',
  'targeted_investigate',
  'cooldown_reschedule',
  'coordinate_dependency',
  'revise_plan_split',
  'isolate_cancel',
  'terminate_failed',
  'escalate_human',
])

function numOrNull(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

/**
 * 读取任务当前真实、防伪造的进展证据快照（阶段门禁、verify 命令通过集、review findings、required checks 与错误签名）。
 */
export async function computeRichProgressSnapshotInTx(
  c: PoolClient,
  task: ManagedTicketTask,
): Promise<ProgressEvidenceSnapshot> {
  const stageRows = (
    await c.query<{
      stage: string
      status: string
      output_commit: string | null
      result: unknown
    }>(
      `SELECT stage, status, output_commit, result
       FROM managed_ticket_stage
       WHERE task_id=$1
       ORDER BY started_at DESC, attempt DESC`,
      [task.id],
    )
  ).rows

  const latestOutputCommit =
    stageRows.find(
      (r) =>
        (r.status === 'SUCCEEDED' || r.status === 'REUSED') &&
        typeof r.output_commit === 'string' &&
        r.output_commit.length > 0,
    )?.output_commit ?? null
  const stageRunCount = stageRows.length

  const verifiedGates = Array.from(
    new Set(
      stageRows
        .filter(
          (r) =>
            (r.status === 'SUCCEEDED' || r.status === 'REUSED') &&
            (latestOutputCommit === null || r.output_commit === latestOutputCommit),
        )
        .map((r) => r.stage),
    ),
  )

  const latestVerify = stageRows.find((r) => r.stage === 'verify')
  const passedVerify: string[] = []
  const failedVerify: string[] = []
  const verifyResult = objectRecord(latestVerify?.result)
  const verifyChecks = Array.isArray(verifyResult?.checks) ? verifyResult.checks : []
  for (const item of verifyChecks) {
    const rec = objectRecord(item)
    const cmd = typeof rec?.command === 'string' ? rec.command.trim() : ''
    if (!cmd) continue
    if (rec?.passed === true) passedVerify.push(cmd)
    else failedVerify.push(cmd)
  }

  const latestReview = stageRows.find((r) => r.stage === 'review')
  let openFindingsCount: number | null = null
  const reviewObj = objectRecord(objectRecord(latestReview?.result)?.review)
  if (Array.isArray(reviewObj?.findings)) {
    openFindingsCount = reviewObj.findings.filter((entry) => {
      const f = objectRecord(entry)
      return f !== null && f.disposition !== 'dismissed' && f.disposition !== 'fixed'
    }).length
  }

  const checkTarget = (
    await c.query<{
      id: string
      attempts: number | null
      head_sha: string
    }>(
      `SELECT id, attempts, head_sha
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY updated_at DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const checkAttempts = checkTarget?.attempts ?? 0

  const passingChecks: string[] = []
  const failingChecks: string[] = []
  if (checkTarget !== undefined) {
    const obsRows = (
      await c.query<{ check_name: string; conclusion: string }>(
        `SELECT DISTINCT ON (check_name) check_name, conclusion
         FROM managed_check_observation
         WHERE target_id=$1 AND head_sha=$2
         ORDER BY check_name, attempt DESC, observed_at DESC`,
        [checkTarget.id, checkTarget.head_sha],
      )
    ).rows
    for (const obs of obsRows) {
      if (obs.conclusion === 'success') passingChecks.push(obs.check_name)
      else failingChecks.push(obs.check_name)
    }
  }

  const acceptanceProgressCount =
    verifiedGates.length + (failedVerify.length === 0 && passedVerify.length > 0 ? 1 : 0)
  const errorCode = normalizedErrorCode(task.last_error)
  const errorSignature = normalizeErrorSignature(task.last_error)

  const progressFingerprint = sha256CanonicalJson({
    stage: task.current_stage,
    verified_stage_gates: verifiedGates,
    passed_verify_commands: passedVerify.sort(),
    failed_verify_commands: failedVerify.sort(),
    open_review_findings_count: openFindingsCount,
    passing_required_checks: passingChecks.sort(),
    failing_required_checks: failingChecks.sort(),
    error_signature: errorSignature,
  })

  return {
    progress_fingerprint: progressFingerprint,
    stage: task.current_stage,
    status: task.status,
    output_commit: latestOutputCommit,
    stage_run_count: stageRunCount,
    check_attempts: checkAttempts,
    passed_verify_commands: passedVerify,
    failed_verify_commands: failedVerify,
    open_review_findings_count: openFindingsCount,
    passing_required_checks: passingChecks,
    failing_required_checks: failingChecks,
    verified_stage_gates: verifiedGates,
    acceptance_progress_count: acceptanceProgressCount,
    error_code: errorCode,
    error_signature: errorSignature,
  }
}

/**
 * 读取任务独立分类账本（CI 重观测、head_drift、代码返工与监督救援互不混扣）与所有者硬预算上限。
 */
export async function readIndependentBudgetLedgerInTx(
  c: PoolClient,
  task: ManagedTicketTask & { readonly pr_rework_count?: number },
  allPolicies: readonly DelegationPolicyVersion[],
  rescueHistoryCount: number,
  now: string,
  config?: AdaptiveRescuePolicyConfig,
): Promise<{
  readonly ledger: IndependentBudgetLedger
  readonly ownerHardCaps: OwnerHardBudgetCaps
}> {
  const usage = await readTaskBudgetUsage(c, task.id)
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: task.id })
  const countsRow = (
    await c.query<{
      ci_reobserve_count: number
      head_drift_count: number
      ci_rework_count: number
      supervisor_action_count: number
      repo_concurrent_rescues: number
      mechanical_sync_event_count: number
      active_execution_ms: string | number
      human_wait_ms: string | number
    }>(
      `WITH active_spans AS (
         SELECT unnest(range_agg(
           tstzrange(started_at, ended_at) *
           tstzrange($4::timestamptz, GREATEST($4::timestamptz, $3::timestamptz))
         )) AS span
         FROM managed_ticket_stage
         WHERE task_id=$1 AND (ended_at IS NULL OR started_at < ended_at)
       )
       SELECT
         (SELECT count(*)::int FROM managed_ticket_event
          WHERE task_id=$1 AND (type IN ('ManagedCheckAutoReobserved','ManagedCheckReobservationDecided')
            OR (type='ManagedSupervisorActionExecuted' AND payload->>'action'='reobserve_checks'))) AS ci_reobserve_count,
         (SELECT count(*)::int FROM managed_ticket_event
          WHERE task_id=$1 AND type='ManagedHeadDriftAdopted') AS head_drift_count,
         (SELECT count(*)::int FROM managed_ticket_event
          WHERE task_id=$1 AND type='ManagedCiReworkRequested') AS ci_rework_count,
         (SELECT count(*)::int FROM managed_ticket_event
          WHERE task_id=$1 AND type='ManagedSupervisorActionExecuted') AS supervisor_action_count,
         (SELECT count(*)::int FROM managed_ticket_event
          WHERE task_id=$1 AND type='ManagedMergeBranchSynced') AS mechanical_sync_event_count,
         (SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (upper(span) - lower(span)))) * 1000, 0)::bigint
          FROM active_spans) AS active_execution_ms,
         (SELECT COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (
            COALESCE(res.resolved_at, CASE WHEN r.status = 'WAITING_HUMAN' THEN $3::timestamptz ELSE r.updated_at END) - r.created_at
          )) * 1000)), 0)::bigint
          FROM managed_decision_request r
          LEFT JOIN managed_decision_resolution res
            ON res.request_id = r.id AND res.request_revision = r.revision
          WHERE r.managed_ticket_task_id=$1
            AND r.status IN ('WAITING_HUMAN', 'RESOLVED')
            AND (res.disposition IS NULL OR res.disposition IN ('human_confirmed', 'owner_required', 'denied'))) AS human_wait_ms,
         (SELECT count(*)::int FROM managed_ticket_task t2
          JOIN managed_decision_request r ON r.id=t2.pending_decision_id AND r.revision=t2.pending_decision_revision
          WHERE t2.repo_id=$2 AND t2.id<>$1 AND r.action_category='supervisor_recovery' AND r.status='PROCESSING'
            AND t2.lease_until IS NOT NULL AND t2.lease_until > $3::timestamptz) AS repo_concurrent_rescues`,
      [task.id, task.repo_id, now, task.created_at],
    )
  ).rows[0]

  const inheritance = readReplanBudgetInheritance(task.handoff)
  const handoffObj = objectRecord(task.handoff)
  const mergeSyncObj = objectRecord(handoffObj?.merge_sync)
  const intakeCohortObj = objectRecord(handoffObj?.intake_autonomy_cohort)
  const handoffPureSyncCount =
    typeof mergeSyncObj?.pure_base_sync_count === 'number' &&
    Number.isFinite(mergeSyncObj.pure_base_sync_count)
      ? Math.max(0, Math.trunc(mergeSyncObj.pure_base_sync_count))
      : 0
  const mechanicalSyncCount = Math.max(
    handoffPureSyncCount,
    Number(countsRow?.mechanical_sync_event_count ?? 0),
  )
  const intakeDeliverySloMs =
    typeof intakeCohortObj?.delivery_slo_ms === 'number' &&
    Number.isFinite(intakeCohortObj.delivery_slo_ms)
      ? Math.max(0, Math.trunc(intakeCohortObj.delivery_slo_ms))
      : null
  const ownerHardDeadlineAt =
    typeof handoffObj?.owner_hard_deadline_at === 'string' &&
    handoffObj.owner_hard_deadline_at.trim() !== ''
      ? handoffObj.owner_hard_deadline_at.trim()
      : null
  const rawCreatedAt = toIsoString(task.created_at)
  const createdMs =
    Date.parse(rawCreatedAt !== null && rawCreatedAt.trim() !== '' ? rawCreatedAt : now) ||
    Date.now()
  const nowMs = Date.parse(now) || Date.now()
  const elapsedMs = Math.max(0, nowMs - createdMs)
  const activeExecutionMs = Math.min(
    elapsedMs,
    Math.max(0, Number(countsRow?.active_execution_ms ?? 0)),
  )
  const humanWaitMs = Math.min(
    Math.max(0, elapsedMs - activeExecutionMs),
    Math.max(0, Number(countsRow?.human_wait_ms ?? 0)),
  )
  const externalWaitMs = Math.max(0, elapsedMs - activeExecutionMs - humanWaitMs)

  const useRootUsage = rootUsage.rootWorkflowId !== null
  const rootExtraCost = useRootUsage
    ? Number(Math.max(0, rootUsage.knownCostUsd - (usage.cost_usd ?? 0)).toFixed(6))
    : 0
  const rootExtraTokens = useRootUsage
    ? Math.max(0, rootUsage.knownTokens - (usage.tokens ?? 0))
    : 0
  const ledger: IndependentBudgetLedger = {
    attempts: usage.attempts,
    max_attempts: Number(task.max_attempts),
    tokens: useRootUsage && rootUsage.tokens === null ? null : usage.tokens,
    cost_usd: useRootUsage && rootUsage.costUsd === null ? null : usage.cost_usd,
    elapsed_ms: elapsedMs,
    active_execution_ms: activeExecutionMs,
    external_wait_ms: externalWaitMs,
    human_wait_ms: humanWaitMs,
    mechanical_sync_count: mechanicalSyncCount,
    intake_delivery_slo_ms: intakeDeliverySloMs,
    owner_hard_deadline_at: ownerHardDeadlineAt,
    now_iso: now,
    ci_reobserve_count: Number(countsRow?.ci_reobserve_count ?? 0),
    head_drift_count: Number(countsRow?.head_drift_count ?? 0),
    code_rework_count: Number(countsRow?.ci_rework_count ?? 0) + Number(task.pr_rework_count ?? 0),
    supervisory_rescue_count: Math.max(
      rescueHistoryCount,
      Number(countsRow?.supervisor_action_count ?? 0),
    ),
    inherited_cost_usd: Number(
      Math.max(inheritance?.inherited_cost_usd ?? 0, rootExtraCost).toFixed(6),
    ),
    inherited_tokens: Math.max(inheritance?.inherited_tokens ?? 0, rootExtraTokens),
    inherited_rescues: inheritance?.inherited_rescues ?? 0,
    repo_concurrent_rescues: Number(countsRow?.repo_concurrent_rescues ?? 0),
  }

  const ownerHardCaps = deriveOwnerHardBudgetCaps({
    allPolicies,
    now,
    taskMaxAttempts: Number(task.max_attempts),
    ...(config === undefined ? {} : { config }),
  })
  return { ledger, ownerHardCaps }
}

/**
 * 复用同仓经过真实 Control 门禁验证的监督恢复历史经验统计（只读统计，不复制任何模型自由文本）。
 */
export async function loadVerifiedRecoveryExperienceInTx(
  c: PoolClient,
  repoId: string,
  faultFingerprint: string,
  errorCode: string,
): Promise<readonly VerifiedRecoveryExperienceStat[]> {
  const rows = (
    await c.query<{ payload: unknown }>(
      `SELECT e.payload
       FROM managed_ticket_event e
       JOIN managed_ticket_task t ON t.id = e.task_id
       WHERE t.repo_id=$1
         AND e.type='ManagedSupervisorOutcomeTracked'
         AND (e.payload->>'faultFingerprint' = $2 OR e.payload->>'errorCode' = $3)
       ORDER BY e.occurred_at DESC
       LIMIT 200`,
      [repoId, faultFingerprint, errorCode],
    )
  ).rows

  const byAction = new Map<
    AdaptiveRescueAction,
    { succ: number; fail: number; costSum: number; costCount: number }
  >()
  for (const row of rows) {
    const p = objectRecord(row.payload)
    const rawAction = typeof p?.action === 'string' ? p.action : ''
    if (!VALID_ADAPTIVE_ACTIONS.has(rawAction as AdaptiveRescueAction)) continue
    const action = rawAction as AdaptiveRescueAction
    const bucket = byAction.get(action) ?? { succ: 0, fail: 0, costSum: 0, costCount: 0 }
    if (p?.effective === true) bucket.succ += 1
    else if (p?.effective === false) bucket.fail += 1
    const costDelta = numOrNull(p?.costUsdDelta)
    if (costDelta !== null) {
      bucket.costSum += costDelta
      bucket.costCount += 1
    }
    byAction.set(action, bucket)
  }

  const stats: VerifiedRecoveryExperienceStat[] = []
  for (const [action, b] of byAction.entries()) {
    const total = b.succ + b.fail
    if (total === 0) continue
    stats.push({
      action,
      fault_key: faultFingerprint,
      verified_success_count: b.succ,
      failure_count: b.fail,
      verified_success_rate: Number((b.succ / total).toFixed(4)),
      avg_cost_usd_delta: b.costCount > 0 ? Number((b.costSum / b.costCount).toFixed(6)) : null,
    })
  }
  return stats.sort((a, b) => b.verified_success_rate - a.verified_success_rate)
}

/** 检查 dependency_wait 是否形成任务间等待环。 */
export async function detectCircularDependencyWaitInTx(
  c: PoolClient,
  waitingTaskId: string,
  targetTaskId: string,
): Promise<boolean> {
  if (waitingTaskId === targetTaskId) return true
  const visited = new Set<string>([waitingTaskId])
  let cursor: string | null = targetTaskId
  for (let depth = 0; depth < 16 && cursor !== null; depth++) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    const row = (
      await c.query<{ handoff: unknown }>('SELECT handoff FROM managed_ticket_task WHERE id=$1', [
        cursor,
      ])
    ).rows[0]
    if (row === undefined) return false
    const depWait = objectRecord(
      objectRecord(objectRecord(row.handoff)?.supervision)?.dependency_wait,
    )
    cursor = typeof depWait?.target_task_id === 'string' ? depWait.target_task_id : null
  }
  return false
}

function chooseRouteSizeForCount(
  routePackage: JstackRoutePackage,
  count: number,
): JstackRoutePlan['route_size'] | null {
  if (isAdvisoryPlanningPackage(routePackage) && count >= 1 && count <= 20) {
    return count === 1 ? 'S' : count <= 3 ? 'M' : count <= 12 ? 'L' : 'XL'
  }
  const orderedSizes: readonly JstackRoutePlan['route_size'][] = ['XS', 'S', 'M', 'L', 'XL']
  for (const size of orderedSizes) {
    const rule = routePackage.route_rules.find((r) => r.size === size)
    if (rule !== undefined && count >= rule.min_tickets && count <= rule.max_tickets) {
      return size
    }
  }
  return null
}

export interface SpawnControlledReplanResult {
  readonly childWorkflowId: string
  readonly parentWorkflowId: string
  readonly nodeKeys: readonly string[]
  readonly alreadyExisted: boolean
  readonly budgetInheritance: ReplanBudgetInheritance
}

/**
 * Control Plane 严格验证并在同一事务内物化受控重规划 / 拆分子工作流：
 *   - 幂等性校验：同一 `(task_id, strategy_fingerprint)` 重试不重复建单或重复执行；
 *   - 复用 `validateControlledReplanSpec` + `validateRoutePlan` + `findParallelActiveScopeConflictsInTx`；
 *   - 保留父任务全部 acceptance、父 workflow scope、protected/sensitive 隔离，并将已消耗预算写入 `replanBudgetInheritance`。
 */
export async function spawnControlledReplanWorkflowInTx(
  c: PoolClient,
  input: {
    readonly task: ManagedTicketTask
    readonly spec: ReplanSpecInput
    readonly faultClass: AdaptiveFaultClass
    readonly faultFingerprint: string
    readonly strategyFingerprint: string
    readonly ledger: IndependentBudgetLedger
    readonly now: string
  },
): Promise<Result<SpawnControlledReplanResult>> {
  const supObj = objectRecord(objectRecord(input.task.handoff)?.supervision)
  const existingReplan = objectRecord(supObj?.replan_followup)
  if (
    existingReplan !== null &&
    typeof existingReplan.child_workflow_id === 'string' &&
    existingReplan.strategy_fingerprint === input.strategyFingerprint
  ) {
    return ok({
      childWorkflowId: existingReplan.child_workflow_id,
      parentWorkflowId:
        typeof existingReplan.parent_workflow_id === 'string'
          ? existingReplan.parent_workflow_id
          : '',
      nodeKeys: Array.isArray(existingReplan.node_keys)
        ? existingReplan.node_keys.filter((v): v is string => typeof v === 'string')
        : [],
      alreadyExisted: true,
      budgetInheritance: {
        root_task_id: input.task.id,
        root_workflow_id:
          typeof existingReplan.parent_workflow_id === 'string'
            ? existingReplan.parent_workflow_id
            : null,
        inherited_cost_usd: input.ledger.cost_usd ?? 0,
        inherited_tokens: input.ledger.tokens ?? 0,
        inherited_rescues: input.ledger.supervisory_rescue_count,
        strategy_fingerprint: input.strategyFingerprint,
      },
    })
  }

  const node = await workflowNodeForTicketInTx(c, input.task.id)
  if (node === null) {
    return err(makeError('NOT_FOUND', '当前任务未绑定工作流节点，无法进行受控工作流拆分重规划'))
  }

  const [parentWfRes, repoBinding] = await Promise.all([
    c.query<{
      id: string
      package_digest: string
      repo_config_digest: string
      baseline_commit: string
      baseline_source: string
      worktree_root: string
      request: string
      scope_paths: readonly string[]
      completion_target: 'branch_ready' | 'pr_ready' | 'merged'
      verification_contract: unknown
    }>(
      `SELECT id, package_digest, repo_config_digest, baseline_commit, baseline_source,
              worktree_root, request, scope_paths, completion_target, verification_contract
       FROM managed_workflow WHERE id=$1 FOR SHARE`,
      [node.workflow_id],
    ),
    getRepoBinding(input.task.repo_id, c),
  ])
  const parentWf = parentWfRes.rows[0]
  if (parentWf === undefined) {
    return err(makeError('NOT_FOUND', '找不到所属父工作流'))
  }

  const existingSpawnEvent = (
    await c.query<{ payload: unknown }>(
      `SELECT payload FROM managed_workflow_event
       WHERE workflow_id=$1 AND type='ManagedWorkflowReplanSpawned'
         AND payload->>'parentTaskId'=$2 AND payload->>'strategyFingerprint'=$3
       LIMIT 1`,
      [parentWf.id, input.task.id, input.strategyFingerprint],
    )
  ).rows[0]
  const existingEvObj = objectRecord(existingSpawnEvent?.payload)
  if (existingEvObj !== null && typeof existingEvObj.childWorkflowId === 'string') {
    return ok({
      childWorkflowId: existingEvObj.childWorkflowId,
      parentWorkflowId: parentWf.id,
      nodeKeys: Array.isArray(existingEvObj.nodeKeys)
        ? existingEvObj.nodeKeys.filter((v): v is string => typeof v === 'string')
        : [],
      alreadyExisted: true,
      budgetInheritance: {
        root_task_id: input.task.id,
        root_workflow_id: parentWf.id,
        inherited_cost_usd: input.ledger.cost_usd ?? 0,
        inherited_tokens: input.ledger.tokens ?? 0,
        inherited_rescues: input.ledger.supervisory_rescue_count,
        strategy_fingerprint: input.strategyFingerprint,
      },
    })
  }

  const pkgRow = (
    await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [
      parentWf.package_digest,
    ])
  ).rows[0]
  const routePackage = pkgRow?.body as JstackRoutePackage | undefined
  if (routePackage === undefined || routePackage.mode !== 'route') {
    return err(makeError('NOT_FOUND', '找不到父工作流绑定的 route package'))
  }

  const protectedList = [
    ...effectiveProtectedPaths(repoBinding?.protected_paths),
    ...(repoBinding?.autonomy_preset === 'high_autonomy' ? HIGH_AUTONOMY_SENSITIVE_CODE_PATHS : []),
  ]
  const specCheck = validateControlledReplanSpec({
    spec: input.spec,
    parentAcceptance: node.acceptance,
    parentWorkflowScopePaths: parentWf.scope_paths,
    protectedPaths: protectedList,
  })
  if (!specCheck.ok) return specCheck

  const crossConflicts = await findParallelActiveScopeConflictsInTx(
    c,
    input.task.repo_id,
    input.task.id,
    specCheck.value.union_scope_paths,
  )
  if (crossConflicts.length > 0) {
    const preview = crossConflicts
      .slice(0, 4)
      .map((item) => `${item.ticketId}(${item.conflictingScope})`)
      .join(', ')
    return err(
      makeError(
        'CONFLICT',
        `PARALLEL_WRITE_CONFLICT: 重规划子票路径与活跃并行任务 [${preview}] 重叠，禁止平行写冲突`,
      ),
    )
  }

  const routeSize = chooseRouteSizeForCount(routePackage, specCheck.value.sub_tickets.length)
  if (routeSize === null) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `route package 不支持 ${specCheck.value.sub_tickets.length} 张子票拆分`,
      ),
    )
  }

  const childWorkflowId = randomUUID()
  const syntheticPlan: JstackRoutePlan = {
    schema_version: '1.0',
    route_size: routeSize,
    summary: `Controlled adaptive replan for task ${input.task.ticket_id}: ${specCheck.value.reason}`,
    tickets: specCheck.value.sub_tickets.map((sub) => {
      const size: 'XS' | 'S' | 'M' =
        routeSize === 'XS' || routeSize === 'S' ? routeSize : (sub.size ?? 'S')
      return {
        key: sub.key,
        ticket_id: `replan-${childWorkflowId.slice(0, 8)}-${sub.key}`,
        title: sub.title,
        ...(sub.description === undefined ? {} : { description: sub.description }),
        size,
        depends_on: [...sub.depends_on],
        scope_paths: [...sub.scope_paths],
        acceptance: [...sub.acceptance],
      }
    }),
  }

  const planValidated = validateRoutePlan(syntheticPlan, routePackage, parentWf.scope_paths)
  if (!planValidated.ok) return planValidated

  const parentInheritance = readReplanBudgetInheritance(input.task.handoff)
  const budgetInheritance: ReplanBudgetInheritance = {
    root_task_id: parentInheritance?.root_task_id ?? input.task.id,
    root_workflow_id: parentInheritance?.root_workflow_id ?? parentWf.id,
    inherited_cost_usd: Number(
      ((input.ledger.cost_usd ?? 0) + input.ledger.inherited_cost_usd).toFixed(6),
    ),
    inherited_tokens: (input.ledger.tokens ?? 0) + input.ledger.inherited_tokens,
    inherited_rescues: input.ledger.supervisory_rescue_count + input.ledger.inherited_rescues + 1,
    strategy_fingerprint: input.strategyFingerprint,
  }

  const childRequest =
    `[Controlled Adaptive Replan from workflow ${parentWf.id} / task ${input.task.id} (${input.task.ticket_id})]\n` +
    `Reason: ${specCheck.value.reason.slice(0, 800)}\n` +
    `Original request: ${parentWf.request}`.slice(0, 16000)

  await c.query(
    `INSERT INTO managed_workflow(
       id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
       worktree_root, request, scope_paths, external_issue, completion_target, status, verification_contract,
       created_at, updated_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,NULL,$10,'ROUTING',$11::jsonb,$12,$12)`,
    [
      childWorkflowId,
      input.task.repo_id,
      parentWf.package_digest,
      parentWf.repo_config_digest,
      parentWf.baseline_commit,
      parentWf.baseline_source,
      parentWf.worktree_root,
      childRequest,
      JSON.stringify(parentWf.scope_paths),
      parentWf.completion_target,
      JSON.stringify(parentWf.verification_contract ?? null),
      input.now,
    ],
  )
  const inheritedCohort = await readParentWorkflowCohortInTx(c, parentWf.id, input.task.handoff)

  await workflowEvent(c, childWorkflowId, 'ManagedWorkflowBound', {
    repoId: input.task.repo_id,
    packageDigest: parentWf.package_digest,
    baselineCommit: parentWf.baseline_commit,
    baselineSource: parentWf.baseline_source,
    repoConfigDigest: parentWf.repo_config_digest,
    worktreeRoot: parentWf.worktree_root,
    scopePaths: parentWf.scope_paths,
    externalIssue: null,
    completionTarget: parentWf.completion_target,
    parentWorkflowId: parentWf.id,
    parentTaskId: input.task.id,
    replanBudgetInheritance: budgetInheritance,
    ...(inheritedCohort === null ? {} : { intakeAutonomyCohort: inheritedCohort }),
  })

  const digest = routePlanDigest(planValidated.value.plan)
  await c.query(
    `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status,invalidated_reason)
     VALUES($1,1,$2,$3::jsonb,'COMMITTED',NULL)`,
    [childWorkflowId, digest, JSON.stringify(planValidated.value.plan)],
  )
  const nodesByKey = new Map<string, string>()
  for (const ticket of planValidated.value.plan.tickets) {
    const built = buildTicketPackageForNode(routePackage, ticket)
    if (!built.ok) return built
    const nodeId = randomUUID()
    nodesByKey.set(ticket.key, nodeId)
    await c.query(
      `INSERT INTO managed_workflow_node(
         id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
         ticket_size,depends_on,scope_paths,acceptance,status
       ) VALUES($1,$2,1,$3,$4,NULL,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,'PENDING')`,
      [
        nodeId,
        childWorkflowId,
        ticket.key,
        ticket.ticket_id,
        ticket.title,
        ticket.size,
        JSON.stringify(ticket.depends_on),
        JSON.stringify(ticket.scope_paths),
        JSON.stringify(ticket.acceptance),
      ],
    )
  }
  await inheritWorkflowObligationLedgerInTx(c, {
    parentWorkflowId: parentWf.id,
    parentTaskId: input.task.id,
    childWorkflowId,
    childCompletionTarget: parentWf.completion_target,
    fallbackTitle: input.task.ticket_title,
    tickets: planValidated.value.plan.tickets,
    nodesByKey,
    reason: 'controlled_adaptive_replan',
    now: input.now,
  })

  assertManagedWorkflowStatusTransition('ROUTING', 'READY', 'CommitPlan')
  await c.query(
    `UPDATE managed_workflow SET status='READY',current_graph_version=1,updated_at=$2 WHERE id=$1`,
    [childWorkflowId, input.now],
  )
  await workflowEvent(c, childWorkflowId, 'ManagedWorkflowGraphCommitted', {
    version: 1,
    planDigest: digest,
    routeSize: planValidated.value.plan.route_size,
    tickets: planValidated.value.plan.tickets.map((t) => ({
      key: t.key,
      ticketId: t.ticket_id,
      size: t.size,
      dependsOn: t.depends_on,
      scopePaths: t.scope_paths,
    })),
  })
  await workflowEvent(c, parentWf.id, 'ManagedWorkflowReplanSpawned', {
    childWorkflowId,
    parentTaskId: input.task.id,
    nodeId: node.id,
    faultClass: input.faultClass,
    faultFingerprint: input.faultFingerprint,
    strategyFingerprint: input.strategyFingerprint,
    nodeKeys: planValidated.value.plan.tickets.map((t) => t.key),
    budgetInheritance,
  })
  await ticketEvent(c, input.task.id, 'ManagedWorkflowReplanSpawned', {
    childWorkflowId,
    parentWorkflowId: parentWf.id,
    nodeKeys: planValidated.value.plan.tickets.map((t) => t.key),
    budgetInheritance,
  })

  return ok({
    childWorkflowId,
    parentWorkflowId: parentWf.id,
    nodeKeys: planValidated.value.plan.tickets.map((t) => t.key),
    alreadyExisted: false,
    budgetInheritance,
  })
}

export interface AdaptiveWaitReconcileResult {
  readonly kind: 'deterministic_recovery'
  readonly taskId: string
  readonly workflowId?: string
  readonly action: string
  readonly status: string
  readonly detail: string
}

const SCOPE_FOLLOWUP_ERROR_PREFIX = 'SCOPE_FOLLOWUP_WORKFLOW:'
const BROAD_UMBRELLA_SCOPES = new Set([
  '*',
  '.',
  'src',
  'lib',
  'app',
  'packages',
  'test',
  'tests',
  'docs',
])

function isNarrowHotspotScopePath(path: string): boolean {
  const normalized = path.trim().replace(/^\/+|\/+$/g, '')
  if (normalized === '' || BROAD_UMBRELLA_SCOPES.has(normalized)) return false
  const slashIdx = normalized.lastIndexOf('/')
  const basename = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1)
  return basename.includes('.') || normalized.includes('/')
}

const HOTSPOT_OCCUPIED_STATUSES = new Set([
  'RUNNING',
  'WAITING_GATEWAY',
  'PR_OPENED',
  'CHECKING',
  'PR_READY',
  'MERGING',
])
const PROACTIVE_HOTSPOT_REOBSERVE_MS = 15 * 60_000
const STALLED_HOLDER_RECHECK_MS = 60_000
const MIN_DEPENDENCY_REOBSERVE_MS = 60_000
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UUID_IN_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i

function validUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return UUID_EXACT_RE.test(trimmed) ? trimmed : null
}

function computeNextReobserveDeadline(
  nowIso: string,
  intervalMs: number,
  hardDeadlineAt: string | null | undefined,
  holderDeadlineAt?: string | null,
): string {
  const nowMs = Date.parse(nowIso)
  const baseMs = nowMs + Math.max(MIN_DEPENDENCY_REOBSERVE_MS, intervalMs)
  let targetMs = baseMs
  if (typeof holderDeadlineAt === 'string' && holderDeadlineAt.trim().length > 0) {
    const holderMs = Date.parse(holderDeadlineAt)
    if (Number.isFinite(holderMs) && holderMs >= nowMs + MIN_DEPENDENCY_REOBSERVE_MS) {
      targetMs = Math.min(targetMs, holderMs)
    }
  }
  if (typeof hardDeadlineAt === 'string' && hardDeadlineAt.trim().length > 0) {
    const hardMs = Date.parse(hardDeadlineAt)
    if (Number.isFinite(hardMs) && hardMs > nowMs && hardMs < targetMs) {
      targetMs = hardMs
    }
  }
  return new Date(targetMs).toISOString()
}

function buildUpdatedDependencyWaitRecord(input: {
  readonly targetId: string
  readonly reason: string
  readonly overlappingPaths?: readonly string[]
  readonly createdAt?: string
  readonly nextDeadlineAt: string
  readonly now: string
  readonly nextReobserveCount: number
  readonly holderControlGeneration: number
  readonly holderStatus: string
  readonly holderLivenessState: string
  readonly holderAnomaly: string | null
  readonly reconstructed: boolean
}): Record<string, unknown> {
  return {
    target_task_id: input.targetId,
    reason: input.reason,
    ...(input.overlappingPaths === undefined || input.overlappingPaths.length === 0
      ? {}
      : { overlapping_paths: input.overlappingPaths }),
    ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
    wait_deadline_at: input.nextDeadlineAt,
    reobserved_at: input.now,
    reobserve_count: input.nextReobserveCount,
    holder_control_generation: input.holderControlGeneration,
    holder_status: input.holderStatus,
    holder_liveness_state: input.holderLivenessState,
    holder_anomaly: input.holderAnomaly,
    ...(input.reconstructed ? { reconstructed_from_legacy_timeout: true } : {}),
  }
}

type DependencyStopGuardResult =
  | { readonly kind: 'allow'; readonly hardDeadlineAt: string | null }
  | {
      readonly kind: 'stop_silent'
      readonly reason: 'manual_pause' | 'parent_workflow_stopped' | 'policy_revoked'
    }
  | { readonly kind: 'budget_exhausted'; readonly detail: string; readonly dimension?: string }

async function checkDependencyWaiterStopGuardsInTx(
  c: PoolClient,
  locked: ManagedTicketTask,
  now: string,
): Promise<DependencyStopGuardResult> {
  if (isManualPauseError(locked.last_error) || (await hasManualPauseEventInTx(c, locked.id))) {
    return { kind: 'stop_silent', reason: 'manual_pause' }
  }
  const parentWf = (
    await c.query<{ status: string; last_error: string | null }>(
      `SELECT w.status, w.last_error
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1
       LIMIT 1`,
      [locked.id],
    )
  ).rows[0]
  if (
    parentWf !== undefined &&
    (['DONE', 'FAILED', 'CANCELLED'].includes(parentWf.status) ||
      (parentWf.status === 'PAUSED' && isManualPauseError(parentWf.last_error)))
  ) {
    return { kind: 'stop_silent', reason: 'parent_workflow_stopped' }
  }

  const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
  const usage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
  const caps = deriveRepoOwnerBudgetCaps(policies, now, {
    hardDeadlineAt: usage.ownerHardDeadlineAt,
  })
  if (
    caps.policyRevokedWithoutActive === true ||
    caps.budgetedPolicyRevokedWithoutActive === true
  ) {
    return { kind: 'stop_silent', reason: 'policy_revoked' }
  }
  const gate = evaluateOwnerBudgetGate(caps, usage, now)
  if (gate.exhausted) {
    return {
      kind: 'budget_exhausted',
      detail: gate.detail,
      ...(gate.dimension === undefined ? {} : { dimension: gate.dimension }),
    }
  }
  return { kind: 'allow', hardDeadlineAt: caps.hardDeadlineAt ?? null }
}

type LegacyDependencyReconstructionResult =
  | {
      readonly ok: true
      readonly targetId: string
      readonly reason: string
      readonly overlappingPaths?: readonly string[]
      readonly sourceKind: 'hotspot_coordination' | 'ticket_event'
    }
  | { readonly ok: false; readonly missingEvidence: string; readonly detail: string }

async function reconstructLegacyDependencyWaitInTx(
  c: PoolClient,
  locked: ManagedTicketTask,
): Promise<LegacyDependencyReconstructionResult> {
  const lockedSup = objectRecord(objectRecord(locked.handoff)?.supervision)
  const hc = objectRecord(lockedSup?.hotspot_coordination)
  const hcTargetId = validUuid(hc?.target_task_id)
  const overlappingPaths = Array.isArray(hc?.overlapping_paths)
    ? hc.overlapping_paths.filter((v): v is string => typeof v === 'string')
    : undefined

  const evRows = (
    await c.query<{ type: string; payload: unknown }>(
      `SELECT type, payload
       FROM managed_ticket_event
       WHERE task_id=$1
         AND type IN ('ManagedSupervisorHotspotCoordinated', 'ManagedSupervisorActionExecuted')
       ORDER BY seq DESC
       LIMIT 10`,
      [locked.id],
    )
  ).rows
  let evTargetId: string | null = null
  let evKind: 'ManagedSupervisorHotspotCoordinated' | 'ManagedSupervisorActionExecuted' | null =
    null
  for (const row of evRows) {
    const payload = objectRecord(row.payload)
    if (row.type === 'ManagedSupervisorHotspotCoordinated') {
      const candidateId = validUuid(payload?.targetTaskId)
      if (candidateId !== null) {
        evTargetId = candidateId
        evKind = 'ManagedSupervisorHotspotCoordinated'
        break
      }
    } else if (
      row.type === 'ManagedSupervisorActionExecuted' &&
      payload?.action === 'coordinate_dependency'
    ) {
      const candidateId = validUuid(payload?.targetTaskId)
      if (candidateId !== null) {
        evTargetId = candidateId
        evKind = 'ManagedSupervisorActionExecuted'
        break
      }
    }
  }

  if (hcTargetId === null && evTargetId === null) {
    return {
      ok: false,
      missingEvidence: 'missing_structured_dependency_source',
      detail: '旧超时记录缺少 hotspot_coordination 或历史依赖协调事件，保守拒绝自动唤醒',
    }
  }
  if (hcTargetId !== null && evTargetId !== null && hcTargetId !== evTargetId) {
    return {
      ok: false,
      missingEvidence: 'conflicting_structured_sources',
      detail: '旧超时记录中 hotspot_coordination 与历史协调事件目标不一致，需人工确认',
    }
  }
  const resolvedTargetId = hcTargetId ?? evTargetId
  if (resolvedTargetId === null) {
    return {
      ok: false,
      missingEvidence: 'missing_structured_dependency_source',
      detail: '旧超时记录缺少 hotspot_coordination 或历史依赖协调事件，保守拒绝自动唤醒',
    }
  }
  const targetId = resolvedTargetId
  const errMatch = locked.last_error?.match(UUID_IN_TEXT_RE)?.[0]?.toLowerCase() ?? null
  if (errMatch !== null && errMatch !== targetId.toLowerCase()) {
    return {
      ok: false,
      missingEvidence: 'ambiguous_target_id',
      detail: '旧超时记录错误信息中的任务 ID 与结构化来源不一致，保守拒绝自动唤醒',
    }
  }
  const targetRow = (
    await c.query<{ id: string; repo_id: string }>(
      'SELECT id, repo_id FROM managed_ticket_task WHERE id=$1',
      [targetId],
    )
  ).rows[0]
  if (
    targetRow === undefined ||
    targetRow.repo_id !== locked.repo_id ||
    targetRow.id === locked.id
  ) {
    return {
      ok: false,
      missingEvidence: 'target_task_missing_or_cross_repo',
      detail: `旧超时记录引用目标 ${targetId} 不存在或跨仓，保守拒绝自动唤醒`,
    }
  }
  if (await detectCircularDependencyWaitInTx(c, locked.id, targetId)) {
    return {
      ok: false,
      missingEvidence: 'circular_dependency',
      detail: `旧超时记录重连目标 ${targetId} 将形成等待环，保守拒绝自动唤醒`,
    }
  }
  return {
    ok: true,
    targetId,
    reason:
      hcTargetId !== null || evKind === 'ManagedSupervisorHotspotCoordinated'
        ? 'proactive_hotspot_contention'
        : 'reconstructed_dependency_wait',
    ...(overlappingPaths === undefined || overlappingPaths.length === 0
      ? {}
      : { overlappingPaths }),
    sourceKind: hcTargetId !== null ? 'hotspot_coordination' : 'ticket_event',
  }
}

/**
 * 主动跨任务热点协调（#428）：
 * 当同仓库存在已启动活跃任务持有具体热点文件或窄子目录范围，且另一张尚未启动的 READY 任务命中重叠窄热点范围时，
 * 主动将未启动任务置入有界 `DEPENDENCY_WAIT`（0 worker 占用）并提升唤醒调度优先级；
 * 前置任务合并唤醒时自动快进未动过的执行工作树到最新主干，从源头消除热点文件双写冲突重跑。
 */
export async function reconcileProactiveHotspotCoordination(
  now: string,
  options: { readonly taskId?: string; readonly repoId?: string } = {},
): Promise<AdaptiveWaitReconcileResult | null> {
  return asRole('keel_control', async (c) => {
    const activeRows = await c.query<{
      task_id: string
      ticket_id: string
      repo_id: string
      workflow_id: string
      graph_version: number
      node_key: string
      scope_paths: readonly string[]
      handoff: Record<string, unknown> | null
    }>(
      `SELECT t.id AS task_id, t.ticket_id, t.repo_id,
              n.workflow_id, n.graph_version, n.node_key, n.scope_paths, t.handoff
       FROM managed_ticket_task t
       JOIN managed_workflow_node n ON n.ticket_task_id = t.id
       WHERE t.status IN ('RUNNING', 'WAITING_GATEWAY', 'PR_OPENED', 'CHECKING', 'PR_READY', 'MERGING')
         AND ($1::uuid IS NULL OR t.repo_id = $1)
       ORDER BY t.updated_at ASC`,
      [options.repoId ?? null],
    )
    if (activeRows.rows.length === 0) return null

    const readyRows = await c.query<{
      task_id: string
      ticket_id: string
      repo_id: string
      workflow_id: string
      graph_version: number
      node_key: string
      depends_on: readonly string[]
      scope_paths: readonly string[]
      handoff: Record<string, unknown> | null
    }>(
      `SELECT t.id AS task_id, t.ticket_id, t.repo_id,
              n.workflow_id, n.graph_version, n.node_key, n.depends_on, n.scope_paths, t.handoff
       FROM managed_ticket_task t
       JOIN managed_workflow_node n ON n.ticket_task_id = t.id
       WHERE t.status = 'READY'
         AND t.lease_token IS NULL
         AND t.current_stage = 'execute'
         AND t.attempts = 0
         AND NOT COALESCE(t.handoff->'supervision' ? 'hotspot_coordination', false)
         AND ($1::uuid IS NULL OR t.id = $1)
         AND ($2::uuid IS NULL OR t.repo_id = $2)
       ORDER BY t.created_at ASC, t.id ASC
       LIMIT 32`,
      [options.taskId ?? null, options.repoId ?? null],
    )
    if (readyRows.rows.length === 0) return null

    for (const waiter of readyRows.rows) {
      const waiterSup = objectRecord(objectRecord(waiter.handoff)?.supervision)
      if (waiterSup?.hotspot_coordination !== undefined) continue
      const waiterHotspots = waiter.scope_paths.filter(isNarrowHotspotScopePath)
      if (waiterHotspots.length === 0) continue

      for (const holder of activeRows.rows) {
        if (holder.repo_id !== waiter.repo_id || holder.task_id === waiter.task_id) continue
        if (
          holder.workflow_id === waiter.workflow_id &&
          waiter.depends_on.includes(holder.node_key)
        ) {
          continue
        }
        const holderDepWait = objectRecord(
          objectRecord(objectRecord(holder.handoff)?.supervision)?.dependency_wait,
        )
        if (holderDepWait?.target_task_id === waiter.task_id) continue

        const holderHotspots = holder.scope_paths.filter(isNarrowHotspotScopePath)
        if (holderHotspots.length === 0) continue

        const overlaps: string[] = []
        for (const wPath of waiterHotspots) {
          for (const hPath of holderHotspots) {
            if (scopePathsOverlap(wPath, hPath)) {
              const pair = wPath.length >= hPath.length ? wPath : hPath
              if (!overlaps.includes(pair)) overlaps.push(pair)
            }
          }
        }
        if (overlaps.length === 0) continue

        const locked = (
          await c.query<ManagedTicketTask>(
            `SELECT * FROM managed_ticket_task
             WHERE id=$1 AND status='READY' AND lease_token IS NULL
               AND current_stage='execute' AND attempts=0
             FOR UPDATE SKIP LOCKED`,
            [waiter.task_id],
          )
        ).rows[0]
        if (locked === undefined) break

        const holderRow = (
          await c.query<{
            status: string
            lease_token: string | null
            lease_until: unknown
            control_generation: number
          }>(
            `SELECT status, lease_token, lease_until, control_generation
             FROM managed_ticket_task WHERE id=$1`,
            [holder.task_id],
          )
        ).rows[0]
        if (holderRow === undefined || !HOTSPOT_OCCUPIED_STATUSES.has(holderRow.status)) {
          continue
        }
        if (holderRow.status === 'RUNNING') {
          const leaseMs =
            holderRow.lease_until === null
              ? Number.NaN
              : Date.parse(toIsoString(holderRow.lease_until) ?? '')
          if (
            holderRow.lease_token === null ||
            !Number.isFinite(leaseMs) ||
            leaseMs <= Date.parse(now)
          ) {
            continue
          }
        }

        const nextGen = Number(locked.control_generation) + 1
        const waitDeadlineAt = new Date(
          Date.parse(now) + PROACTIVE_HOTSPOT_REOBSERVE_MS,
        ).toISOString()
        const waitError = `${DEPENDENCY_WAIT_ERROR_PREFIX}${holder.task_id}:proactive_hotspot_coordination`
        const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
        const supObj: Record<string, unknown> = { ...(objectRecord(baseHandoff.supervision) ?? {}) }
        supObj.dependency_wait = {
          target_task_id: holder.task_id,
          reason: 'proactive_hotspot_contention',
          overlapping_paths: overlaps,
          wait_deadline_at: waitDeadlineAt,
          created_at: now,
          holder_control_generation: Number(holderRow.control_generation),
          holder_status: holderRow.status,
        }
        supObj.hotspot_coordination = {
          target_task_id: holder.task_id,
          target_ticket_id: holder.ticket_id,
          overlapping_paths: overlaps,
          coordinated_at: now,
        }
        supObj.scheduling_priority = Math.max(
          10,
          typeof supObj.scheduling_priority === 'number' ? supObj.scheduling_priority : 0,
        )
        baseHandoff.supervision = supObj

        assertManagedTicketStatusTransition('READY', 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, last_error=$3,
               handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [locked.id, nextGen, waitError, JSON.stringify(baseHandoff), now],
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorHotspotCoordinated', {
          targetTaskId: holder.task_id,
          targetTicketId: holder.ticket_id,
          overlappingPaths: overlaps,
          waitDeadlineAt,
          schedulingPriority: supObj.scheduling_priority,
          controlGeneration: nextGen,
        })
        return {
          kind: 'deterministic_recovery',
          taskId: locked.id,
          action: 'proactive_hotspot_coordinate',
          status: 'PAUSED',
          detail: `检测到与活跃任务 ${holder.ticket_id} 重叠热点路径 [${overlaps.join(', ')}]，主动错峰等待并提升后续调度优先级`,
        }
      }
    }
    return null
  })
}

interface AdaptiveWaitScanCursor {
  readonly updatedAt: string
  readonly taskId: string
}

type AdaptiveWaitCategory = 'owner_budget' | 'cooldown' | 'dependency_wait' | 'child_workflow'

type DedicatedWaitCandidateRow = ManagedTicketTask & {
  readonly cursor_updated_at: string
  readonly wait_category: AdaptiveWaitCategory
}

const adaptiveWaitCursors = new Map<string, AdaptiveWaitScanCursor>()
const lastServedAdaptiveWait = new Map<
  string,
  { readonly repoId: string; readonly category: string }
>()

export function resetAdaptiveWaitScanCursor(): void {
  adaptiveWaitCursors.clear()
  lastServedAdaptiveWait.clear()
}

function hasActiveTaskLease(task: ManagedTicketTask, nowIso: string): boolean {
  if (task.lease_token === null || task.lease_until === null) return false
  const leaseMs = Date.parse(task.lease_until)
  const nowMs = Date.parse(nowIso)
  return Number.isFinite(leaseMs) && (!Number.isFinite(nowMs) || leaseMs > nowMs)
}

function adaptiveWaitBucketKey(options: {
  readonly taskId?: string
  readonly repoId?: string
}): string {
  return `${options.repoId ?? '*'}:${options.taskId ?? '*'}`
}

async function selectDedicatedWaitCandidatesInTx(
  c: PoolClient,
  now: string,
  options: { readonly taskId?: string; readonly repoId?: string },
): Promise<{
  readonly candidates: readonly DedicatedWaitCandidateRow[]
  readonly seqIds: ReadonlySet<string>
  readonly endCursor: AdaptiveWaitScanCursor | null
}> {
  const pageSize = 32
  const bucketKey = adaptiveWaitBucketKey(options)
  const activeCursor =
    options.taskId === undefined ? (adaptiveWaitCursors.get(bucketKey) ?? null) : null
  const lastServed =
    options.taskId === undefined ? (lastServedAdaptiveWait.get(bucketKey) ?? null) : null

  const cteSql = `WITH base_waits AS (
      SELECT t.*,
             to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
             CASE
               WHEN t.last_error LIKE $7 THEN 'owner_budget'
               WHEN t.last_error LIKE $3 THEN 'cooldown'
               WHEN t.last_error LIKE $5 OR t.last_error LIKE $6 THEN 'child_workflow'
               ELSE 'dependency_wait'
             END AS wait_category,
             NULLIF(t.handoff->'supervision'->'dependency_wait'->>'target_task_id', '') AS dep_target_id,
             NULLIF(t.handoff->'supervision'->'dependency_wait'->>'wait_deadline_at', '') AS dep_deadline_at,
             NULLIF(t.handoff->'supervision'->'adaptive_cooldown'->>'next_retry_at', '') AS cooldown_retry_at,
             CASE
               WHEN t.last_error LIKE $5 THEN split_part(substr(t.last_error, length($9::text) + 1), ':', 1)
               WHEN t.last_error LIKE $6 THEN split_part(substr(t.last_error, length($10::text) + 1), ':', 1)
               ELSE NULL
             END AS child_wf_id
      FROM managed_ticket_task t
      WHERE t.status='PAUSED'
        AND (t.lease_token IS NULL OR t.lease_until IS NULL OR t.lease_until <= $11::timestamptz)
        AND ($1::uuid IS NULL OR t.id=$1)
        AND ($2::uuid IS NULL OR t.repo_id=$2)
        AND (
          t.last_error LIKE $3
          OR (t.last_error LIKE $4 AND NOT COALESCE(t.handoff->'supervision' ? 'dependency_wait_legacy_gap', false))
          OR t.last_error LIKE $5
          OR t.last_error LIKE $6
          OR t.last_error LIKE $7
          OR (t.last_error LIKE $8 AND NOT COALESCE(t.handoff->'supervision' ? 'dependency_wait_legacy_gap', false))
        )
    ),
    eligible_waits AS (
      SELECT b.*
      FROM base_waits b
      LEFT JOIN managed_ticket_task dep_t
        ON b.dep_target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND dep_t.id = b.dep_target_id::uuid
      LEFT JOIN managed_workflow child_wf
        ON b.child_wf_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND child_wf.id = b.child_wf_id::uuid
      WHERE (
        b.wait_category = 'owner_budget'
        OR (
          b.wait_category = 'cooldown'
          AND (b.cooldown_retry_at IS NULL OR b.cooldown_retry_at::timestamptz <= $11::timestamptz)
        )
        OR (
          b.wait_category = 'child_workflow'
          AND (child_wf.id IS NULL OR child_wf.status IN ('DONE', 'FAILED', 'CANCELLED'))
        )
        OR (
          b.wait_category = 'dependency_wait'
          AND (
            b.last_error LIKE $8
            OR b.dep_target_id IS NULL
            OR NOT (b.dep_target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
            OR dep_t.id IS NULL
            OR dep_t.status IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
            OR (
              dep_t.status IN ('PAUSED', 'WAITING_HUMAN')
              AND (dep_t.lease_token IS NULL OR dep_t.lease_until IS NULL OR dep_t.lease_until <= $11::timestamptz)
            )
            OR b.dep_deadline_at IS NULL
            OR b.dep_deadline_at::timestamptz <= $11::timestamptz
          )
        )
      )
    )`

  const baseParams = [
    options.taskId ?? null,
    options.repoId ?? null,
    `${ADAPTIVE_COOLDOWN_ERROR_PREFIX}%`,
    `${DEPENDENCY_WAIT_ERROR_PREFIX}%`,
    `${REPLAN_CHILD_ERROR_PREFIX}%`,
    `${SCOPE_FOLLOWUP_ERROR_PREFIX}%`,
    `${OWNER_BUDGET_EXHAUSTED_PREFIX}%`,
    `${DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX}%`,
    REPLAN_CHILD_ERROR_PREFIX,
    SCOPE_FOLLOWUP_ERROR_PREFIX,
    now,
  ]

  const probeLimit = options.taskId === undefined ? 8 : 0
  const probeRows =
    probeLimit > 0
      ? (
          await c.query<DedicatedWaitCandidateRow>(
            `${cteSql},
             fair_heads AS (
               SELECT DISTINCT ON (repo_id, wait_category) *
               FROM eligible_waits
               ORDER BY repo_id, wait_category, updated_at ASC, id ASC
             )
             SELECT * FROM fair_heads
             ORDER BY
               CASE WHEN $12::uuid IS NOT NULL AND repo_id = $12 THEN 1 ELSE 0 END ASC,
               CASE WHEN $13::text IS NOT NULL AND wait_category = $13 THEN 1 ELSE 0 END ASC,
               updated_at ASC, id ASC
             LIMIT $14`,
            [...baseParams, lastServed?.repoId ?? null, lastServed?.category ?? null, probeLimit],
          )
        ).rows
      : []

  const seqLimit = Math.max(1, pageSize - probeRows.length)
  const seqRows = (
    await c.query<DedicatedWaitCandidateRow>(
      `${cteSql}
       SELECT * FROM eligible_waits
       WHERE ($12::timestamptz IS NULL OR (updated_at, id) > ($12::timestamptz, $13::uuid))
       ORDER BY updated_at ASC, id ASC
       LIMIT $14`,
      [...baseParams, activeCursor?.updatedAt ?? null, activeCursor?.taskId ?? null, seqLimit],
    )
  ).rows

  let wrappedAround = false
  let wrapRows: DedicatedWaitCandidateRow[] = []
  if (activeCursor !== null && seqRows.length < seqLimit) {
    wrappedAround = true
    const remaining = seqLimit - seqRows.length
    if (remaining > 0) {
      wrapRows = (
        await c.query<DedicatedWaitCandidateRow>(
          `${cteSql}
           SELECT * FROM eligible_waits
           WHERE (updated_at, id) <= ($12::timestamptz, $13::uuid)
           ORDER BY updated_at ASC, id ASC
           LIMIT $14`,
          [...baseParams, activeCursor.updatedAt, activeCursor.taskId, remaining],
        )
      ).rows
    }
  } else if (activeCursor === null && seqRows.length < seqLimit) {
    wrappedAround = true
  }

  let endCursor: AdaptiveWaitScanCursor | null = null
  if (activeCursor === null) {
    if (seqRows.length === seqLimit && seqRows.length > 0) {
      const tail = seqRows.at(-1)
      if (tail !== undefined) {
        endCursor = { updatedAt: tail.cursor_updated_at, taskId: tail.id }
      }
    }
  } else if (wrappedAround) {
    if (wrapRows.length > 0 && seqRows.length + wrapRows.length >= seqLimit) {
      const tail = wrapRows.at(-1)
      if (tail !== undefined) {
        endCursor = { updatedAt: tail.cursor_updated_at, taskId: tail.id }
      }
    }
  } else if (seqRows.length > 0) {
    const tail = seqRows.at(-1)
    if (tail !== undefined) {
      endCursor = { updatedAt: tail.cursor_updated_at, taskId: tail.id }
    }
  }

  const seen = new Set<string>()
  const merged: DedicatedWaitCandidateRow[] = []
  const seqIds = new Set<string>()
  for (const r of [...seqRows, ...wrapRows]) seqIds.add(r.id)
  for (const r of [...probeRows, ...seqRows, ...wrapRows]) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    merged.push(r)
  }
  return { candidates: merged, seqIds, endCursor }
}

/**
 * 有界公平对账（按 SQL 就绪下推 + 跨仓公平探针 + 微秒游标续扫）：
 *   1. 到期的 ADAPTIVE_RESCUE_COOLDOWN 自动恢复 READY（含锁内停机/撤销/预算复核）；
 *   2. DEPENDENCY_WAIT 目标已 DONE/MERGED 时恢复 READY，目标 FAILED/CANCELLED 或超时时释放进入重估；
 *   3. REPLAN_CHILD_WORKFLOW 子工作流已 DONE 时将父任务与父节点收敛为受控取代完成（REPLAN_SUPERSEDED_DELIVERED），
 *      子工作流 FAILED/CANCELLED 时将父任务安全退出 FAILED 并释放兄弟节点。
 */
export async function reconcileReplanAndAdaptiveWaits(
  now: string,
  options: {
    readonly taskId?: string
    readonly repoId?: string
    readonly pullRequestStates?: PullRequestStateGateway
  } = {},
): Promise<AdaptiveWaitReconcileResult | null> {
  const bucketKey = adaptiveWaitBucketKey(options)
  const { candidates, seqIds, endCursor } = await asRole('keel_control', (c) =>
    selectDedicatedWaitCandidatesInTx(c, now, options),
  )

  const recordServedAndAdvance = (cand: DedicatedWaitCandidateRow) => {
    if (options.taskId !== undefined) return
    lastServedAdaptiveWait.set(bucketKey, {
      repoId: cand.repo_id,
      category: cand.wait_category,
    })
    if (seqIds.has(cand.id)) {
      adaptiveWaitCursors.set(bucketKey, {
        updatedAt: cand.cursor_updated_at,
        taskId: cand.id,
      })
    } else if (endCursor !== null) {
      adaptiveWaitCursors.set(bucketKey, endCursor)
    } else {
      adaptiveWaitCursors.delete(bucketKey)
    }
  }

  for (const cand of candidates) {
    const errText = cand.last_error ?? ''

    // 0. 所有者调高或移除总预算上限后，自动恢复 OWNER_BUDGET_EXHAUSTED 任务（持锁复核）
    if (errText.startsWith(OWNER_BUDGET_EXHAUSTED_PREFIX)) {
      const wokeBudget = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, cand.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [cand.id],
          )
        ).rows[0]
        if (
          locked === undefined ||
          locked.status !== 'PAUSED' ||
          hasActiveTaskLease(locked, now) ||
          isManualPauseError(locked.last_error) ||
          !(locked.last_error ?? '').startsWith(OWNER_BUDGET_EXHAUSTED_PREFIX) ||
          (await hasManualPauseEventInTx(c, locked.id))
        ) {
          return false
        }
        const parentWf = (
          await c.query<{ status: string; last_error: string | null }>(
            `SELECT w.status, w.last_error
             FROM managed_workflow_node n
             JOIN managed_workflow w
               ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
             WHERE n.ticket_task_id = $1
             LIMIT 1`,
            [locked.id],
          )
        ).rows[0]
        if (
          parentWf !== undefined &&
          (['DONE', 'FAILED', 'CANCELLED'].includes(parentWf.status) ||
            (parentWf.status === 'PAUSED' && isManualPauseError(parentWf.last_error)))
        ) {
          return false
        }
        const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
        const usage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
        const inheritance = readReplanBudgetInheritance(locked.handoff)
        const rescueHist = objectRecord(objectRecord(locked.handoff)?.supervision)?.rescue_history
        const rescueHistoryCount = Array.isArray(rescueHist) ? rescueHist.length : 0
        const effectiveUsage = {
          ...usage,
          knownAttempts: Math.max(
            usage.knownAttempts,
            (inheritance?.inherited_rescues ?? 0) + rescueHistoryCount,
          ),
          knownCostUsd: Math.max(
            usage.knownCostUsd,
            Number(((usage.costUsd ?? 0) + (inheritance?.inherited_cost_usd ?? 0)).toFixed(6)),
          ),
          knownTokens: Math.max(
            usage.knownTokens,
            (usage.tokens ?? 0) + (inheritance?.inherited_tokens ?? 0),
          ),
        }
        const caps = deriveRepoOwnerBudgetCaps(policies, now, {
          hardDeadlineAt: usage.ownerHardDeadlineAt,
        })
        if (
          caps.policyRevokedWithoutActive === true ||
          caps.budgetedPolicyRevokedWithoutActive === true
        ) {
          return false
        }
        if (evaluateOwnerBudgetGate(caps, effectiveUsage, now).exhausted) return false
        const repoRow = (
          await c.query<{ autonomy_preset: string }>(
            'SELECT autonomy_preset FROM repo WHERE id=$1',
            [locked.repo_id],
          )
        ).rows[0]
        const highAutonomy = repoRow?.autonomy_preset === 'high_autonomy'
        let nextMaxAttempts: number | null = null
        if (locked.attempts >= locked.max_attempts) {
          if (!highAutonomy) return false
          const remainingExplicit =
            caps.explicitMaxAttempts === undefined || caps.explicitMaxAttempts === null
              ? null
              : Math.max(0, caps.explicitMaxAttempts - effectiveUsage.knownAttempts)
          if (remainingExplicit !== null && remainingExplicit <= 0) return false
          const step = remainingExplicit === null ? 4 : Math.min(4, remainingExplicit)
          nextMaxAttempts = Math.max(locked.max_attempts, locked.attempts + step)
        }
        const driftRej = objectRecord(objectRecord(locked.handoff)?.head_drift_rejection)
        if (driftRej?.reason === 'OWNER_BUDGET_EXHAUSTED') {
          if (nextMaxAttempts !== null) {
            await c.query(
              `UPDATE managed_ticket_task SET max_attempts=$2, updated_at=$3 WHERE id=$1`,
              [locked.id, nextMaxAttempts, now],
            )
          }
          return 'head_drift_owner_budget' as const
        }
        const ciBlocked = objectRecord(objectRecord(locked.handoff)?.ci_rework_blocked)
        if (ciBlocked?.reason === 'OWNER_BUDGET_EXHAUSTED') {
          const targetId =
            typeof ciBlocked.target_id === 'string' && ciBlocked.target_id.trim() !== ''
              ? ciBlocked.target_id
              : (
                  await c.query<{ id: string }>(
                    `SELECT id FROM managed_check_target
                     WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
                    [locked.id],
                  )
                ).rows[0]?.id
          const target =
            targetId === undefined ? null : await lockCheckTargetForRecovery(c, targetId)
          if (target === null) return false
          assertManagedTicketStatusTransition('PAUSED', 'PR_OPENED', 'ReconcilePrOpened')
          assertManagedTicketStatusTransition('PR_OPENED', 'CHECKING', 'StartCheckPoll')
          assertManagedTicketStatusTransition('CHECKING', 'PR_CHECKS_FAILED', 'ChecksFailed')
          const nextGen = Number(locked.control_generation) + 1
          await c.query('SAVEPOINT keel_ci_owner_budget_wake')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PR_CHECKS_FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 max_attempts=COALESCE($4, max_attempts),
                 handoff=COALESCE(handoff,'{}'::jsonb) - 'ci_rework_blocked',
                 last_error=NULL, updated_at=$3
             WHERE id=$1`,
            [locked.id, nextGen, now, nextMaxAttempts],
          )
          const rebound = await rebindCheckTargetPermitIfNeededInTx(
            c,
            { ...locked, control_generation: nextGen },
            target,
            now,
          )
          const authOk =
            rebound.rebound || (await checkAuthorizationAvailable(c, rebound.target, nextGen, now))
          if (!authOk) {
            await c.query('ROLLBACK TO SAVEPOINT keel_ci_owner_budget_wake')
            return false
          }
          await c.query('RELEASE SAVEPOINT keel_ci_owner_budget_wake')
          await ticketEvent(c, locked.id, 'ManagedTicketResumed', {
            reason: 'owner_budget_available_ci_rework',
            controlGeneration: nextGen,
            ...(nextMaxAttempts === null ? {} : { sliceExtendedTo: nextMaxAttempts }),
          })
          return 'ci_rework_owner_budget' as const
        }
        assertManagedTicketStatusTransition('PAUSED', 'READY', 'ResumeTicket')
        const nextGen = Number(locked.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
               max_attempts=COALESCE($4, max_attempts),
               last_error=NULL, updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now, nextMaxAttempts],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        await ticketEvent(c, locked.id, 'ManagedTicketResumed', {
          reason: 'owner_budget_available',
          controlGeneration: nextGen,
          ...(nextMaxAttempts === null ? {} : { sliceExtendedTo: nextMaxAttempts }),
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'owner_budget_restored',
          action: 'owner_budget_resumed',
          controlGeneration: nextGen,
        })
        return 'resumed' as const
      })
      if (wokeBudget === 'head_drift_owner_budget') {
        const driftRej = objectRecord(objectRecord(cand.handoff)?.head_drift_rejection)
        const prObj = objectRecord(objectRecord(cand.handoff)?.pull_request)
        const gateObj = objectRecord(objectRecord(cand.handoff)?.check_gate)
        const repoBinding = await getRepoBinding(cand.repo_id)
        const remoteUrl =
          typeof driftRej?.remote_url === 'string' ? driftRej.remote_url : repoBinding?.remote_url
        const baseBranch =
          typeof driftRej?.base_branch === 'string'
            ? driftRej.base_branch
            : (repoBinding?.default_branch ?? 'main')
        const headBranch =
          typeof driftRej?.head_branch === 'string'
            ? driftRej.head_branch
            : typeof gateObj?.head_branch === 'string'
              ? gateObj.head_branch
              : undefined
        const prNumber =
          typeof driftRej?.pr_number === 'number'
            ? driftRej.pr_number
            : typeof prObj?.number === 'number'
              ? prObj.number
              : undefined
        if (remoteUrl !== undefined && headBranch !== undefined) {
          const reconciled = await reconcileTicketHeadDrift({
            taskId: cand.id,
            remoteUrl,
            baseBranch,
            headBranch,
            ...(prNumber === undefined ? {} : { prNumber }),
            trigger: 'supervisor_cooldown',
            ...(options.pullRequestStates === undefined
              ? {}
              : { pullRequestStates: options.pullRequestStates }),
            now,
          })
          if (reconciled.ok && reconciled.value.outcome !== 'unchanged') {
            recordServedAndAdvance(cand)
            return {
              kind: 'deterministic_recovery',
              taskId: cand.id,
              action: 'owner_budget_head_drift_reconciled',
              status: reconciled.value.status,
              detail: '所有者总预算已恢复，已重新核验并采纳远端分支头变更',
            }
          }
        }
        continue
      }
      if (wokeBudget === 'ci_rework_owner_budget') {
        const recoveredCi = await recoverFailedPrChecks({
          taskId: cand.id,
          ...(options.pullRequestStates === undefined
            ? {}
            : { pullRequestStates: options.pullRequestStates }),
          now: () => now,
        })
        if (recoveredCi.ok && recoveredCi.value !== null) {
          recordServedAndAdvance(cand)
          return {
            kind: 'deterministic_recovery',
            taskId: cand.id,
            action: 'owner_budget_ci_rework_resumed',
            status: recoveredCi.value.status,
            detail: '所有者总预算已恢复，已重新唤醒受阻的 CI 自动返工链路',
          }
        }
        continue
      }
      if (wokeBudget === 'resumed') {
        recordServedAndAdvance(cand)
        return {
          kind: 'deterministic_recovery',
          taskId: cand.id,
          action: 'owner_budget_resumed',
          status: 'READY',
          detail: '所有者总预算已放宽或足够继续，任务自动恢复 READY 续跑',
        }
      }
      continue
    }

    // 1. 冷却调度到期自动唤醒（持锁复核冷却前缀、到期时间、租约、人工暂停与策略/预算门禁）
    if (errText.startsWith(ADAPTIVE_COOLDOWN_ERROR_PREFIX)) {
      const supObj = objectRecord(objectRecord(cand.handoff)?.supervision)
      const cooldown = objectRecord(supObj?.adaptive_cooldown)
      const nextRetryAt =
        typeof cooldown?.next_retry_at === 'string' ? cooldown.next_retry_at : null
      if (nextRetryAt !== null && Date.parse(nextRetryAt) > Date.parse(now)) continue

      const cooldownOutcome = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, cand.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [cand.id],
          )
        ).rows[0]
        if (
          locked === undefined ||
          locked.status !== 'PAUSED' ||
          hasActiveTaskLease(locked, now) ||
          !(locked.last_error ?? '').startsWith(ADAPTIVE_COOLDOWN_ERROR_PREFIX)
        ) {
          return null
        }
        const lockedSup = { ...(objectRecord(objectRecord(locked.handoff)?.supervision) ?? {}) }
        const lockedCooldown = objectRecord(lockedSup.adaptive_cooldown)
        const lockedNextRetry =
          typeof lockedCooldown?.next_retry_at === 'string' ? lockedCooldown.next_retry_at : null
        if (lockedNextRetry !== null && Date.parse(lockedNextRetry) > Date.parse(now)) return null

        const stopGuard = await checkDependencyWaiterStopGuardsInTx(c, locked, now)
        if (stopGuard.kind === 'stop_silent') return null
        const nextGen = Number(locked.control_generation) + 1
        if (stopGuard.kind === 'budget_exhausted') {
          const budgetErr = `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${stopGuard.detail}`.slice(0, 1000)
          const baseHandoff = { ...(objectRecord(locked.handoff) ?? {}) }
          delete lockedSup.adaptive_cooldown
          baseHandoff.supervision = lockedSup
          await c.query(
            `UPDATE managed_ticket_task
             SET control_generation=$2, last_error=$3, handoff=$4::jsonb, updated_at=$5
             WHERE id=$1`,
            [locked.id, nextGen, budgetErr, JSON.stringify(baseHandoff), now],
          )
          await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
            source: 'adaptive_cooldown_reconcile',
            dimension: stopGuard.dimension ?? null,
            detail: stopGuard.detail,
            controlGeneration: nextGen,
          })
          return {
            action: 'cooldown_budget_exhausted' as const,
            status: 'PAUSED' as const,
            detail: stopGuard.detail,
          }
        }
        assertManagedTicketStatusTransition('PAUSED', 'READY', 'ResumeTicket')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=NULL,
               handoff=COALESCE(handoff,'{}'::jsonb) #- '{supervision,adaptive_cooldown}',
               updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now],
        )
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'adaptive_cooldown_elapsed',
          action: 'cooldown_reschedule_wakeup',
          controlGeneration: nextGen,
        })
        return {
          action: 'cooldown_reschedule_wakeup' as const,
          status: 'READY' as const,
          detail: '自适应冷却窗口到期，任务恢复 READY 重新调度',
        }
      })
      if (cooldownOutcome !== null) {
        recordServedAndAdvance(cand)
        return {
          kind: 'deterministic_recovery',
          taskId: cand.id,
          ...cooldownOutcome,
        }
      }
      continue
    }

    // 2. 依赖/热点等待对账与超时重观测（#377 / #557）
    if (
      errText.startsWith(DEPENDENCY_WAIT_ERROR_PREFIX) ||
      errText.startsWith(DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX)
    ) {
      const depOutcome = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, cand.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [cand.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'PAUSED' || hasActiveTaskLease(locked, now)) {
          return null
        }
        const lockedErr = locked.last_error ?? ''
        if (
          !lockedErr.startsWith(DEPENDENCY_WAIT_ERROR_PREFIX) &&
          !lockedErr.startsWith(DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX)
        ) {
          return null
        }
        const lockedBaseHandoff = { ...(objectRecord(locked.handoff) ?? {}) }
        const lockedSup = { ...(objectRecord(lockedBaseHandoff.supervision) ?? {}) }
        if (objectRecord(lockedSup.dependency_wait_legacy_gap) !== null) return null

        const stopGuard = await checkDependencyWaiterStopGuardsInTx(c, locked, now)
        if (stopGuard.kind === 'stop_silent') return null
        const nextGen = Number(locked.control_generation) + 1
        if (stopGuard.kind === 'budget_exhausted') {
          const budgetErr = `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${stopGuard.detail}`.slice(0, 1000)
          delete lockedSup.dependency_wait
          lockedBaseHandoff.supervision = lockedSup
          await c.query(
            `UPDATE managed_ticket_task
             SET control_generation=$2, last_error=$3, handoff=$4::jsonb, updated_at=$5
             WHERE id=$1`,
            [locked.id, nextGen, budgetErr, JSON.stringify(lockedBaseHandoff), now],
          )
          await ticketEvent(c, locked.id, 'ManagedTicketBudgetExhausted', {
            source: 'dependency_wait_reconcile',
            dimension: stopGuard.dimension ?? null,
            detail: stopGuard.detail,
            controlGeneration: nextGen,
          })
          await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitStopped', {
            reason: 'owner_budget_exhausted',
            dimension: stopGuard.dimension ?? null,
            controlGeneration: nextGen,
          })
          return {
            status: 'PAUSED' as const,
            action: 'coordinate_dependency_budget_exhausted',
            detail: stopGuard.detail,
          }
        }

        const existingDepWait = objectRecord(lockedSup.dependency_wait)
        const existingTargetId = validUuid(existingDepWait?.target_task_id)
        const needsReconstruct =
          lockedErr.startsWith(DEPENDENCY_WAIT_TIMEOUT_ERROR_PREFIX) || existingTargetId === null

        let targetId: string
        let waitReason: string
        let overlappingPaths: readonly string[] | undefined
        let reconstructed = false
        let deadlineAt: string | null = null
        let reconstructSource: 'hotspot_coordination' | 'ticket_event' | undefined
        const prevReobserveCount =
          typeof existingDepWait?.reobserve_count === 'number' ? existingDepWait.reobserve_count : 0
        const createdAt =
          typeof existingDepWait?.created_at === 'string' ? existingDepWait.created_at : undefined

        if (needsReconstruct) {
          const recon = await reconstructLegacyDependencyWaitInTx(c, locked)
          if (!recon.ok) {
            lockedSup.dependency_wait_legacy_gap = {
              detected_at: now,
              missing_evidence: recon.missingEvidence,
              owner: 'human_operator',
              next_trigger: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
            }
            lockedBaseHandoff.supervision = lockedSup
            await c.query(
              `UPDATE managed_ticket_task
               SET control_generation=$2, handoff=$3::jsonb, updated_at=$4
               WHERE id=$1`,
              [locked.id, nextGen, JSON.stringify(lockedBaseHandoff), now],
            )
            await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitEvidenceMissing', {
              missingEvidence: recon.missingEvidence,
              owner: 'human_operator',
              nextTrigger: 'explicit_ticket_resume_or_cancel_after_verifying_dependency',
              controlGeneration: nextGen,
            })
            return {
              status: 'PAUSED' as const,
              action: 'dependency_wait_legacy_evidence_missing',
              detail: recon.detail,
            }
          }
          targetId = recon.targetId
          waitReason = recon.reason
          overlappingPaths = recon.overlappingPaths
          reconstructed = true
          reconstructSource = recon.sourceKind
        } else {
          targetId = existingTargetId
          waitReason =
            typeof existingDepWait?.reason === 'string' && existingDepWait.reason.length > 0
              ? existingDepWait.reason
              : 'dependency_wait'
          overlappingPaths = Array.isArray(existingDepWait?.overlapping_paths)
            ? existingDepWait.overlapping_paths.filter((v): v is string => typeof v === 'string')
            : undefined
          deadlineAt =
            typeof existingDepWait?.wait_deadline_at === 'string' &&
            existingDepWait.wait_deadline_at.length > 0
              ? existingDepWait.wait_deadline_at
              : null
        }

        const hcObj = objectRecord(lockedSup.hotspot_coordination)
        const isProactiveHotspot =
          waitReason === 'proactive_hotspot_contention' ||
          validUuid(hcObj?.target_task_id) === targetId ||
          lockedErr.includes(':proactive_hotspot_coordination')

        const target = (
          await c.query<{
            id: string
            repo_id: string
            status: string
            lease_token: string | null
            lease_until: unknown
            control_generation: number
          }>(
            `SELECT id, repo_id, status, lease_token, lease_until, control_generation
             FROM managed_ticket_task WHERE id=$1`,
            [targetId],
          )
        ).rows[0]

        const nowMs = Date.parse(now)
        const deadlineMs = deadlineAt === null ? Number.NaN : Date.parse(deadlineAt)
        const expired =
          reconstructed ||
          deadlineAt === null ||
          !Number.isFinite(deadlineMs) ||
          (Number.isFinite(nowMs) && deadlineMs <= nowMs)
        const targetReady = target !== undefined && ['DONE', 'MERGED'].includes(target.status)
        const targetDead = target === undefined || ['FAILED', 'CANCELLED'].includes(target.status)
        const targetLeaseMs =
          target === undefined || target.lease_until === null
            ? Number.NaN
            : Date.parse(toIsoString(target.lease_until) ?? '')
        const targetHasLiveLease =
          target !== undefined &&
          target.lease_token !== null &&
          Number.isFinite(targetLeaseMs) &&
          Number.isFinite(nowMs) &&
          targetLeaseMs > nowMs
        const holderReleasedHotspot =
          isProactiveHotspot &&
          target !== undefined &&
          ['PAUSED', 'WAITING_HUMAN'].includes(target.status) &&
          !targetHasLiveLease

        if (
          targetReady ||
          (isProactiveHotspot && target !== undefined && targetDead) ||
          holderReleasedHotspot
        ) {
          let syncedMergePatch: Record<string, unknown> | null = null
          if (
            isProactiveHotspot &&
            locked.current_stage === 'execute' &&
            Number(locked.attempts) === 0
          ) {
            const repo = await getRepoBinding(locked.repo_id)
            const wt = await inspectTicketWorktree(locked.worktree_path)
            if (
              repo !== null &&
              wt.ok &&
              wt.value.clean &&
              wt.value.head === locked.baseline_commit
            ) {
              const synced = await syncTicketBranchWithBase({
                worktreePath: locked.worktree_path,
                remoteUrl: repo.remote_url,
                baseBranch: repo.default_branch,
                headBranch: wt.value.branch,
              })
              if (!synced.ok) {
                await ticketEvent(c, locked.id, 'ManagedSupervisorDependencySyncFailed', {
                  dependencyTaskId: targetId,
                  error: synced.error,
                })
                return null
              }
              if (synced.value.status === 'synced') {
                syncedMergePatch = {
                  base_branch: repo.default_branch,
                  base_sha: synced.value.baseSha,
                  previous_head_sha: locked.baseline_commit,
                  execute_commit_sha: locked.baseline_commit,
                  synced_head_sha: synced.value.headSha,
                  conflict: false,
                  pure_base_sync_count: 1,
                  synced_at: now,
                  reason: 'proactive_hotspot_wakeup_fast_forward',
                }
              }
            }
          }
          assertManagedTicketStatusTransition('PAUSED', 'READY', 'ResumeTicket')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=NULL,
                 handoff=(COALESCE(handoff,'{}'::jsonb) #- '{supervision,dependency_wait}') || $4::jsonb,
                 updated_at=$3
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              now,
              JSON.stringify(syncedMergePatch === null ? {} : { merge_sync: syncedMergePatch }),
            ],
          )
          await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
          if (reconstructed) {
            await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitReconstructed', {
              dependencyTaskId: targetId,
              sourceKind: reconstructSource ?? 'hotspot_coordination',
              outcome: 'immediate_wakeup',
              holderStatus: target?.status ?? null,
              controlGeneration: nextGen,
            })
          }
          const anomaly = targetReady ? 'dependency_satisfied' : 'hotspot_holder_released'
          const detail = targetReady
            ? `前置依赖任务 ${targetId} 已完成，恢复当前任务 READY`
            : `热点持有者 ${targetId} 已退出活跃占用（${target.status}），释放等待并恢复当前任务 READY`
          await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
            anomaly,
            action: 'coordinate_dependency_wakeup',
            dependencyTaskId: targetId,
            holderStatus: target?.status ?? null,
            controlGeneration: nextGen,
            ...(syncedMergePatch === null ? {} : { preExecuteBaseFastForwarded: true }),
          })
          return {
            status: 'READY' as const,
            action: 'coordinate_dependency_wakeup',
            detail,
          }
        }

        if (targetDead) {
          const reasonErr = `DEPENDENCY_FAILED: 目标任务 ${targetId} 已进入终态 ${target?.status ?? 'MISSING'}`
          await c.query(
            `UPDATE managed_ticket_task
             SET control_generation=$2, last_error=$3,
                 handoff=COALESCE(handoff,'{}'::jsonb) #- '{supervision,dependency_wait}',
                 updated_at=$4
             WHERE id=$1`,
            [locked.id, nextGen, reasonErr, now],
          )
          if (reconstructed) {
            await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitReconstructed', {
              dependencyTaskId: targetId,
              sourceKind: reconstructSource ?? 'ticket_event',
              outcome: 'dependency_failed',
              holderStatus: target?.status ?? 'MISSING',
              controlGeneration: nextGen,
            })
          }
          return {
            status: 'PAUSED' as const,
            action: 'coordinate_dependency_unblocked',
            detail: reasonErr,
          }
        }

        if (!expired) return null

        // 等待窗口已到期或旧超时待重建：先核验持有者进展、租约、控制代次与明确期限，绝不盲目销毁等待关系
        const holderLiveness = await readTicketLivenessInTx(c, targetId, now)
        const holderHealthy =
          holderLiveness !== null &&
          (holderLiveness.liveness_state === 'active' ||
            holderLiveness.liveness_state === 'valid_wait')
        const nextWaitErr =
          !reconstructed && lockedErr.startsWith(DEPENDENCY_WAIT_ERROR_PREFIX)
            ? lockedErr
            : `${DEPENDENCY_WAIT_ERROR_PREFIX}${targetId}:${waitReason === 'proactive_hotspot_contention' ? 'proactive_hotspot_coordination' : waitReason}`

        const nextDeadlineAt = holderHealthy
          ? computeNextReobserveDeadline(
              now,
              PROACTIVE_HOTSPOT_REOBSERVE_MS,
              stopGuard.hardDeadlineAt,
              holderLiveness.deadline_at,
            )
          : computeNextReobserveDeadline(now, STALLED_HOLDER_RECHECK_MS, stopGuard.hardDeadlineAt)
        const holderLivenessState = holderHealthy
          ? holderLiveness.liveness_state
          : (holderLiveness?.liveness_state ?? 'anomalous')
        const holderAnomaly = holderHealthy ? null : (holderLiveness?.anomaly ?? 'stalled_holder')
        const carryReconstructedFlag =
          reconstructed || existingDepWait?.reconstructed_from_legacy_timeout === true

        lockedSup.dependency_wait = buildUpdatedDependencyWaitRecord({
          targetId,
          reason: waitReason,
          ...(overlappingPaths === undefined ? {} : { overlappingPaths }),
          ...(createdAt === undefined ? {} : { createdAt }),
          nextDeadlineAt,
          now,
          nextReobserveCount: prevReobserveCount + 1,
          holderControlGeneration: Number(target.control_generation),
          holderStatus: target.status,
          holderLivenessState,
          holderAnomaly,
          reconstructed: carryReconstructedFlag,
        })
        lockedBaseHandoff.supervision = lockedSup
        await c.query(
          `UPDATE managed_ticket_task
           SET control_generation=$2, last_error=$3, handoff=$4::jsonb, updated_at=$5
           WHERE id=$1`,
          [locked.id, nextGen, nextWaitErr, JSON.stringify(lockedBaseHandoff), now],
        )
        if (reconstructed) {
          await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitReconstructed', {
            dependencyTaskId: targetId,
            sourceKind: reconstructSource ?? 'hotspot_coordination',
            outcome: holderHealthy ? 'renewed_wait' : 'handed_off_to_holder_supervision',
            holderStatus: target.status,
            ...(holderHealthy ? {} : { holderAnomaly }),
            nextDeadlineAt,
            controlGeneration: nextGen,
          })
        }
        await ticketEvent(c, locked.id, 'ManagedSupervisorDependencyWaitReobserved', {
          dependencyTaskId: targetId,
          holderStatus: target.status,
          holderLivenessState,
          holderAnomaly,
          holderControlGeneration: Number(target.control_generation),
          holderMeaningfulProgressAt: holderLiveness?.last_meaningful_progress_at ?? null,
          nextDeadlineAt,
          reobserveCount: prevReobserveCount + 1,
          handedOffToHolderSupervision: !holderHealthy,
          reconstructed,
          controlGeneration: nextGen,
        })
        if (!holderHealthy) {
          // 持有者失租或真实停滞：推后 60s 复查并让出 Step A2，使本轮 tickTianwenSupervisor 立即转入持有者既有监督恢复路径
          return null
        }
        return {
          status: 'PAUSED' as const,
          action: reconstructed
            ? 'coordinate_dependency_reconstructed'
            : 'coordinate_dependency_renewed',
          detail: reconstructed
            ? `已保守重建依赖/热点等待 ${targetId}（持有者 ${target.status} / ${holderLivenessState}），延后至 ${nextDeadlineAt} 再重观测`
            : `持有者 ${targetId} 仍健康推进（${target.status} / ${holderLivenessState}），保留等待并延后至 ${nextDeadlineAt} 重观测`,
        }
      })
      if (depOutcome !== null) {
        recordServedAndAdvance(cand)
        return {
          kind: 'deterministic_recovery',
          taskId: cand.id,
          ...depOutcome,
        }
      }
      continue
    }

    // 3. 重规划子工作流或受控扩圈跟进子工作流完成后父任务收口对账
    const childPrefix = errText.startsWith(REPLAN_CHILD_ERROR_PREFIX)
      ? REPLAN_CHILD_ERROR_PREFIX
      : errText.startsWith(SCOPE_FOLLOWUP_ERROR_PREFIX)
        ? SCOPE_FOLLOWUP_ERROR_PREFIX
        : null
    if (childPrefix !== null) {
      const childWfId = errText.slice(childPrefix.length).split(':', 1)[0]?.trim()
      if (!childWfId) continue

      const replanSettled = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, cand.id)
        if (!wfLock.ok) return null
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [cand.id],
          )
        ).rows[0]
        if (
          locked === undefined ||
          locked.status !== 'PAUSED' ||
          hasActiveTaskLease(locked, now) ||
          !(locked.last_error ?? '').startsWith(childPrefix)
        ) {
          return null
        }
        const childWf = (
          await c.query<{ status: string; last_error: string | null }>(
            'SELECT status, last_error FROM managed_workflow WHERE id=$1',
            [childWfId],
          )
        ).rows[0]
        if (childWf === undefined || !['DONE', 'FAILED', 'CANCELLED'].includes(childWf.status)) {
          return null
        }

        const nextGen = Number(locked.control_generation) + 1
        await blockPendingActionsInTx(c, locked.id, `重规划子工作流 ${childWfId} 已终态收敛`, now, {
          taskAlreadyLocked: true,
        })

        if (childWf.status === 'DONE') {
          assertManagedTicketStatusTransition('PAUSED', 'CANCELLED', 'CancelTicket')
          const supObj = objectRecord(objectRecord(locked.handoff)?.supervision)
          const activeRescue = objectRecord(supObj?.active_rescue)
          const historyRaw = Array.isArray(supObj?.rescue_history) ? supObj.rescue_history : []
          const nextEntry: AdaptiveRescueHistoryEntry | null =
            activeRescue === null
              ? null
              : {
                  request_id: String(activeRescue.request_id ?? ''),
                  fault_fingerprint: String(activeRescue.fault_fingerprint ?? ''),
                  ...(typeof activeRescue.strategy_fingerprint === 'string'
                    ? { strategy_fingerprint: activeRescue.strategy_fingerprint }
                    : {}),
                  progress_fingerprint: String(activeRescue.progress_fingerprint ?? ''),
                  action: 'revise_plan_split',
                  effective: true,
                  progress_reason: 'task_delivered',
                  actual_effect: `受控重规划子工作流 ${childWfId} 已全部交付 DONE`,
                  tracked_at: now,
                }
          const nextHistory =
            nextEntry === null ? historyRaw : [...historyRaw, nextEntry].slice(-16)
          const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
          const nextSup: Record<string, unknown> = { ...(supObj ?? {}) }
          delete nextSup.active_rescue
          nextSup.rescue_history = nextHistory
          nextSup.replan_followup = {
            ...(objectRecord(nextSup.replan_followup) ?? {}),
            child_workflow_id: childWfId,
            outcome: 'delivered',
            completed_at: now,
          }
          baseHandoff.supervision = nextSup

          const doneDetail = `${REPLAN_DELIVERED_ERROR_PREFIX}${childWfId}`
          await c.query(
            `UPDATE managed_ticket_task
             SET status='CANCELLED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, handoff=$4::jsonb, updated_at=$5
             WHERE id=$1`,
            [locked.id, nextGen, doneDetail, JSON.stringify(baseHandoff), now],
          )
          const node = await workflowNodeForTicketInTx(c, locked.id)
          if (node !== null) {
            // 满足 managed_workflow_node_guard：FAILED 不得直接改 ARCHIVED，须先回 READY 再归档
            await c.query(
              `UPDATE managed_workflow_node
               SET status='READY', updated_at=$2
               WHERE id=$1 AND status='FAILED'`,
              [node.id, now],
            )
            await c.query(
              `UPDATE managed_workflow_node
               SET status='ARCHIVED', last_error=$2, updated_at=$3
               WHERE id=$1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
              [node.id, doneDetail, now],
            )
            const siblings = (
              await c.query<{ status: string }>(
                'SELECT status FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2',
                [node.workflow_id, node.graph_version],
              )
            ).rows
            const hasRunnable = siblings.some((s) =>
              ['PENDING', 'READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status),
            )
            if (hasRunnable || siblings.every((s) => s.status === 'ARCHIVED')) {
              await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
                expectedFromStatuses: ['PAUSED'],
                lastError: null,
                clearLease: true,
                updatedAt: now,
              })
              await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'ResumeReady', {
                expectedFromStatuses: ['WAITING_HUMAN'],
                lastError: null,
                clearLease: true,
                updatedAt: now,
              })
              await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'GatewaySettled', {
                expectedFromStatuses: ['WAITING_GATEWAY'],
                lastError: null,
                clearLease: true,
                updatedAt: now,
              })
            }
          }

          await ticketEvent(c, locked.id, 'ManagedSupervisorOutcomeTracked', {
            action: 'revise_plan_split',
            faultFingerprint: String(activeRescue?.fault_fingerprint ?? ''),
            effective: true,
            progressReason: 'task_delivered',
            childWorkflowId: childWfId,
          })
          await ticketEvent(c, locked.id, 'ManagedSupervisorReplanCompleted', {
            childWorkflowId: childWfId,
            outcome: 'delivered',
            controlGeneration: nextGen,
          })
          return {
            workflowId: childWfId,
            action: 'replan_child_delivered',
            status: 'CANCELLED',
            detail: `受控拆分重规划子工作流 ${childWfId} 已完成交付，原父任务安全收口为取代完成态`,
          }
        }

        // 子工作流 FAILED 或 CANCELLED -> 父任务清晰失败 FAILED 并隔离释放兄弟节点
        assertManagedTicketStatusTransition('PAUSED', 'FAILED', 'SupervisorFailTicket')
        const failDetail = `${REPLAN_FAILED_ERROR_PREFIX}${childWfId}:${childWf.last_error ?? childWf.status}`
        await c.query(
          `UPDATE managed_ticket_task
           SET status='FAILED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, handoff=COALESCE(handoff,'{}'::jsonb) #- '{supervision,active_rescue}',
               updated_at=$4
           WHERE id=$1`,
          [locked.id, nextGen, failDetail, now],
        )
        await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, failDetail, now)
        await ticketEvent(c, locked.id, 'ManagedSupervisorOutcomeTracked', {
          action: 'revise_plan_split',
          effective: false,
          progressReason: 'no_change',
          childWorkflowId: childWfId,
        })
        await ticketEvent(c, locked.id, 'ManagedSupervisorReplanFailed', {
          childWorkflowId: childWfId,
          childStatus: childWf.status,
          controlGeneration: nextGen,
        })
        return {
          workflowId: childWfId,
          action: 'replan_child_failed',
          status: 'FAILED',
          detail: `重规划子工作流 ${childWfId} 终态 ${childWf.status}，原任务安全退出为 FAILED`,
        }
      })

      if (replanSettled !== null) {
        recordServedAndAdvance(cand)
        return {
          kind: 'deterministic_recovery',
          taskId: cand.id,
          ...replanSettled,
        }
      }
    }
  }

  // 本页扫描均未就绪或被 #557 让步：仍然保存游标到页尾，保证下轮按 (updated_at, id) 继续向后覆盖而不饥饿
  if (options.taskId === undefined && candidates.length > 0) {
    if (endCursor !== null) {
      adaptiveWaitCursors.set(bucketKey, endCursor)
    } else {
      adaptiveWaitCursors.delete(bucketKey)
    }
  }

  // 4. 所有者放宽或移除总预算上限后，自动恢复在 ROUTING / 聚合阶段因 OWNER_BUDGET_EXHAUSTED 暂停的工作流
  const wokeWf = await asRole('keel_control', (c) =>
    wakeOwnerBudgetExhaustedWorkflowsInTx(c, now, {
      ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
    }),
  )
  if (wokeWf !== null) {
    return {
      kind: 'deterministic_recovery',
      taskId: wokeWf.workflowId,
      workflowId: wokeWf.workflowId,
      action: 'owner_budget_resumed',
      status: wokeWf.status,
      detail: `所有者总预算已放宽或足够继续，工作流自动恢复 ${wokeWf.status}`,
    }
  }

  // 5. 根验证基础设施暂障退避到期与旧版 ROOT_DELTA_REPAIR_LIMIT 全归档滞留单确定性唤醒（#547）
  if (options.taskId === undefined) {
    const wokeRootWf = await asRole('keel_control', (c) =>
      reconcilePausedRootVerificationWorkflowsInTx(c, now, {
        ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
      }),
    )
    if (wokeRootWf !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: wokeRootWf.workflowId,
        workflowId: wokeRootWf.workflowId,
        action: wokeRootWf.action,
        status: wokeRootWf.status,
        detail: wokeRootWf.detail,
      }
    }
  }

  return null
}
