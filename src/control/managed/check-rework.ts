import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFailureSummary,
  RequiredCheckGateway,
} from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { proveMechanicalMerge } from '../../fact/git-merge-proof.js'
import { type MergeBranchSyncResult, syncTicketBranchWithBase } from '../../fact/git-push.js'
import {
  collectConfiguredGitHubSecrets,
  gitAuthSecrets,
  readTokenFromEnv,
} from '../../fact/github-auth.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { sanitizeCiDiagnosticText } from '../../shared/ci.js'
import { objectRecord as asRecord } from '../../shared/json-record.js'
import {
  MANAGED_TICKET_CI_REWORK_LIMIT,
  resolveGitRemoteTimeoutMs,
} from '../../shared/managed-limits.js'
import { getRepoBinding, rebindCheckTargetPermitIfNeededInTx } from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { validateCheckWorktree } from './check-gateway.js'
import { observeBoundPullRequest } from './check-reconcile.js'
import {
  checkAuthorizationAvailable,
  listCheckEvidenceInTx,
  lockCheckTargetForRecovery,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import {
  defaultTechnicalDecisionExpiresAt,
  openDecisionRequestForTicket,
} from './decision-store.js'
import { type NonBusinessExitMetadata, readNonBusinessExitState } from './escalation-policy.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { isManualPauseError } from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { convergeClosedUnmergedPrTask } from './pr-closed-convergence.js'
import {
  computeNonBusinessCooldownRetryAt,
  pauseTaskNonBusinessInTx,
} from './recovery-primitives.js'
import {
  checkHighAutonomyRootBudgetInTx,
  evaluateCiReworkProgress,
  type PriorCiReworkRecord,
} from './rework-progress.js'
import {
  observeLiveSameHeadChecks,
  rearmSameHeadCheckTargetCheckingInTx,
  settleSameHeadCheckTargetReadyInTx,
} from './same-head-check-settlement.js'
import { buildReworkHandoffPatch, type CiReworkHandoff } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, objectRecord, ticketEvent } from './ticket-store.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  moveWorkflowNodeAndSyncInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
} from './workflow-store.js'

export type { CiReworkHandoff }

export interface RecoverFailedPrChecksResult {
  readonly taskId: string
  readonly status:
    | 'READY'
    | 'WAITING_HUMAN'
    | 'CHECKING'
    | 'PR_READY'
    | 'PAUSED'
    | 'PR_OPENED'
    | 'CANCELLED'
  readonly stage: 'land'
}

export interface RecoverFailedPrChecksOptions {
  readonly taskId?: string
  readonly ciReworkLimit?: number
  readonly headDriftLimit?: number
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly now?: () => string
  readonly syncBranch?: typeof syncTicketBranchWithBase
}

const TRANSIENT_INFRA_CONCLUSIONS = new Set(['startup_failure', 'timed_out', 'cancelled'])

const TRANSIENT_INFRA_DIAGNOSTIC_RE =
  /(?:toomanyrequests|rate[\s_-]*limit(?:ed|s)?|pull access denied|failed to pull image|manifest unknown|ghcr\.io.*(?:429|50[0234]|timeout)|docker.*(?:429|50[0234]|timeout|connection reset|eof)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|TLS handshake timeout|unexpected EOF|remote end hung up unexpectedly|The requested URL returned error:\s*(?:429|50[0234])|\bHTTP[\s/1.2]*(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Timeout|runner.*(?:shut\s*down|lost communication|terminated|offline|disconnected)|lost communication with the server|The hosted runner.*lost communication|No space left on device|failed to set up runner)/i

/**
 * 识别偶发 CI 基础设施/容器拉取/网络/Runner 故障：
 * 真实单测、编译或 Lint 代码失败保持 false 以 0 秒直入 execute 返工。
 */
export function isTransientInfraCiFailure(
  failedChecks: readonly RequiredCheckFailureSummary[],
  lastError?: string | null,
): boolean {
  if (failedChecks.length === 0) {
    return typeof lastError === 'string' && TRANSIENT_INFRA_DIAGNOSTIC_RE.test(lastError)
  }
  return failedChecks.every((check) => {
    const conclusion = check.conclusion.trim().toLowerCase()
    if (TRANSIENT_INFRA_CONCLUSIONS.has(conclusion)) {
      return true
    }
    const combinedText = [
      check.title ?? '',
      check.summary ?? '',
      check.excerpt ?? '',
      ...(check.failedSteps ?? []),
    ]
      .filter((part) => part !== '')
      .join('\n')
    if (combinedText !== '') {
      return TRANSIENT_INFRA_DIAGNOSTIC_RE.test(combinedText)
    }
    return typeof lastError === 'string' && TRANSIENT_INFRA_DIAGNOSTIC_RE.test(lastError)
  })
}

function sanitizeFailureSummary(
  raw: RequiredCheckFailureSummary,
  secrets: readonly string[],
): RequiredCheckFailureSummary {
  const title = raw.title === undefined ? '' : sanitizeCiDiagnosticText(raw.title, secrets, 300)
  const summary =
    raw.summary === undefined ? '' : sanitizeCiDiagnosticText(raw.summary, secrets, 600)
  const excerpt =
    raw.excerpt === undefined ? '' : sanitizeCiDiagnosticText(raw.excerpt, secrets, 2000)
  const failedSteps =
    raw.failedSteps === undefined
      ? []
      : raw.failedSteps
          .map((step) => sanitizeCiDiagnosticText(step, secrets, 160))
          .filter((step) => step !== '')
  return {
    name: sanitizeCiDiagnosticText(raw.name, secrets, 200),
    source: raw.source,
    conclusion: sanitizeCiDiagnosticText(raw.conclusion, secrets, 64),
    detailsUrl: raw.detailsUrl,
    ...(title === '' ? {} : { title }),
    ...(summary === '' ? {} : { summary }),
    ...(excerpt === '' ? {} : { excerpt }),
    ...(failedSteps.length === 0 ? {} : { failedSteps: failedSteps.slice(0, 10) }),
    ...(typeof raw.workflowRunId === 'number' && Number.isSafeInteger(raw.workflowRunId)
      ? { workflowRunId: raw.workflowRunId }
      : {}),
    ...(typeof raw.workflowRunAttempt === 'number' && Number.isSafeInteger(raw.workflowRunAttempt)
      ? { workflowRunAttempt: raw.workflowRunAttempt }
      : {}),
  }
}

async function failedChecksForTarget(
  c: PoolClient,
  task: ManagedTicketTask,
  target: ManagedCheckTargetRecord,
): Promise<readonly RequiredCheckFailureSummary[]> {
  const secrets = [...collectConfiguredGitHubSecrets(), ...gitAuthSecrets(readTokenFromEnv())]
  const checkGate = asRecord(asRecord(task.handoff)?.check_gate)
  const rawFailed = checkGate?.failed_checks
  if (Array.isArray(rawFailed) && rawFailed.length > 0) {
    const parsed: RequiredCheckFailureSummary[] = []
    for (const entry of rawFailed.slice(0, 16)) {
      const item = asRecord(entry)
      if (item === null || typeof item.name !== 'string' || typeof item.conclusion !== 'string')
        continue
      const source =
        item.source === 'check_run' || item.source === 'commit_status' || item.source === 'none'
          ? item.source
          : 'check_run'
      parsed.push(
        sanitizeFailureSummary(
          {
            name: item.name,
            source,
            conclusion: item.conclusion,
            detailsUrl: typeof item.detailsUrl === 'string' ? item.detailsUrl : null,
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
            ...(typeof item.excerpt === 'string' ? { excerpt: item.excerpt } : {}),
            ...(Array.isArray(item.failedSteps)
              ? {
                  failedSteps: item.failedSteps.filter(
                    (step): step is string => typeof step === 'string',
                  ),
                }
              : {}),
            ...(typeof item.workflowRunId === 'number'
              ? { workflowRunId: item.workflowRunId }
              : {}),
            ...(typeof item.workflowRunAttempt === 'number'
              ? { workflowRunAttempt: item.workflowRunAttempt }
              : {}),
          },
          secrets,
        ),
      )
    }
    if (parsed.length > 0) return parsed
  }

  const [evidence] = await listCheckEvidenceInTx(c, { taskId: task.id, targetId: target.id })
  if (evidence === undefined) return []
  const latestAttempt = evidence.observations.reduce((max, item) => Math.max(max, item.attempt), 0)
  return evidence.observations
    .filter(
      (item) =>
        item.attempt === latestAttempt &&
        !['success', 'skipped', 'neutral', 'pending'].includes(item.conclusion),
    )
    .slice(0, 16)
    .map((item) =>
      sanitizeFailureSummary(
        {
          name: item.check_name,
          source: item.source,
          conclusion: item.conclusion,
          detailsUrl: item.details_url,
          ...(target.last_error === null ? {} : { summary: target.last_error }),
        },
        secrets,
      ),
    )
}

function summarizeFailedChecksText(checks: readonly RequiredCheckFailureSummary[]): string {
  if (checks.length === 0) return 'required checks 失败'
  return checks
    .slice(0, 5)
    .map((check) => {
      const detail = check.summary ?? check.title ?? check.excerpt ?? ''
      const suffix = detail === '' ? '' : `（${detail.slice(0, 120)}）`
      return `${check.name}=${check.conclusion}${suffix}`
    })
    .join('; ')
}

function escalationDecisionKey(task: ManagedTicketTask, target: ManagedCheckTargetRecord): string {
  return `ci-rework.${sha256CanonicalJson({
    target: target.id,
    attempt: target.attempts,
    package: task.package_digest,
    generation: task.control_generation,
  })}`
}

async function claimRecoverableTarget(
  c: PoolClient,
  taskId: string | undefined,
  recoveryLeaseToken: string,
): Promise<{
  readonly task: ManagedTicketTask
  readonly targetId: string
  readonly ciReworkCount: number
} | null> {
  const row = (
    await c.query<{
      task_id: string
      target_id: string
    }>(
      `SELECT t.id AS task_id, ct.id AS target_id
       FROM managed_ticket_task t
       JOIN managed_check_target ct ON ct.task_id=t.id
       WHERE ($1::uuid IS NULL OR t.id=$1)
         AND (
           t.status='PR_CHECKS_FAILED'
           OR (t.status='PAUSED' AND t.last_error LIKE 'CHECK_TIMEOUT:%' AND ct.failure_kind='CHECK_TIMEOUT')
         )
         AND t.completion_target IN ('pr_ready', 'merged')
         AND t.pending_decision_id IS NULL
         AND (t.lease_token IS NULL OR t.lease_until <= clock_timestamp())
         AND ct.id = (
           SELECT ct2.id FROM managed_check_target ct2
           WHERE ct2.task_id=t.id
           ORDER BY ct2.created_at DESC
           LIMIT 1
         )
         AND ct.status='FAILED'
         AND ct.failure_kind IN ('CHECK_RED', 'PR_CONFLICT', 'PR_HEAD_DRIFT', 'CHECK_NOT_TRIGGERED', 'CHECK_TIMEOUT')
         AND (ct.lease_token IS NULL OR ct.lease_until <= clock_timestamp())
         AND NOT EXISTS (
           SELECT 1 FROM managed_ticket_event e
           WHERE e.task_id=t.id
             AND e.type IN (
               'ManagedCiReworkRequested',
               'ManagedCiReworkEscalated',
               'ManagedHeadDriftAdopted',
               'ManagedHeadDriftRejected',
               'ManagedBranchSyncReverifyRequested'
             )
             AND e.payload->>'targetId' = ct.id::text
             AND (e.payload->>'budgetPaused' IS DISTINCT FROM 'true')
         )
       ORDER BY t.updated_at, t.id
       LIMIT 1
       FOR UPDATE OF t, ct SKIP LOCKED`,
      [taskId ?? null],
    )
  ).rows[0]
  if (row === undefined) return null
  await c.query(
    `UPDATE managed_check_target
     SET lease_token=$2,
         lease_until=clock_timestamp() + interval '60 seconds'
     WHERE id=$1`,
    [row.target_id, recoveryLeaseToken],
  )
  const countRow = (
    await c.query<{ count: string | number }>(
      `SELECT count(*) AS count FROM managed_ticket_event e
       WHERE e.task_id=$1 AND e.type='ManagedCiReworkRequested'`,
      [row.task_id],
    )
  ).rows[0]
  const taskRow = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [row.task_id])
  ).rows[0]
  if (taskRow === undefined) return null
  return {
    task: taskRow,
    targetId: row.target_id,
    ciReworkCount: Number(countRow?.count ?? 0),
  }
}

type CheckSyncClaim = {
  readonly task: ManagedTicketTask
  readonly target: ManagedCheckTargetRecord
  readonly token: string
  readonly now: () => string
}

async function pauseCheckTargetForNonBusinessCooldownInTx(
  c: PoolClient,
  input: {
    readonly task: ManagedTicketTask
    readonly target: ManagedCheckTargetRecord
    readonly summaryText: string
    readonly checkedAt: string
    readonly round: number
    readonly limit: number
    readonly assertTransition: boolean
  },
): Promise<Result<{ readonly taskId: string; readonly status: 'PAUSED'; readonly stage: 'land' }>> {
  const prevExit = readNonBusinessExitState(input.task.handoff)
  const cooldownAttempts =
    prevExit?.code === 'CHECK_REOBSERVE_EXHAUSTED' ? prevExit.cooldown_attempts + 1 : 1
  const nextRetryAt = computeNonBusinessCooldownRetryAt(input.checkedAt)
  const reason =
    `CHECK_REOBSERVE_EXHAUSTED: 自动重观测后 required checks 仍未就绪或超时：${input.summaryText}`.slice(
      0,
      2000,
    )
  const exitMeta: NonBusinessExitMetadata = {
    attribution: 'transient_resource_unavailable',
    code: 'CHECK_REOBSERVE_EXHAUSTED',
    reason,
    retry_condition: 'ci_checks_cooldown_or_remote_state_change',
    next_retry_at: nextRetryAt,
    cooldown_attempts: cooldownAttempts,
    exited_at: input.checkedAt,
  }
  const baseHandoff = objectRecord(input.task.handoff) ?? {}
  const supObj = objectRecord(baseHandoff.supervision) ?? {}
  const nextHandoff = {
    ...baseHandoff,
    supervision: { ...supObj, non_business_exit: exitMeta },
  }
  await pauseTaskNonBusinessInTx(c, input.task, {
    lastError: reason,
    handoff: nextHandoff,
    now: input.checkedAt,
    transitionTrigger: input.assertTransition ? 'PauseTicket' : null,
    isolateReason: reason,
    pausedEventPayload: {
      code: 'CHECK_REOBSERVE_EXHAUSTED',
      detail: reason,
      nonBusinessExit: exitMeta,
    },
    nonBusinessExitEventPayload: {
      targetId: input.target.id,
      prNumber: input.target.pr_number,
      prUrl: input.target.pr_url,
      headSha: input.target.head_sha,
      round: input.round,
      limit: input.limit,
      code: 'CHECK_REOBSERVE_EXHAUSTED',
      attribution: exitMeta.attribution,
      reason,
      retryCondition: exitMeta.retry_condition,
      cooldownAttempts,
      ownerOnly: false,
      nextRetryAt,
    },
  })
  return ok({ taskId: input.task.id, status: 'PAUSED' as const, stage: 'land' as const })
}

function checkSyncBinding(task: ManagedTicketTask, target: ManagedCheckTargetRecord): string {
  return sha256CanonicalJson({
    target: target.id,
    permit: target.permit_id,
    action: target.action_intent_id,
    repo: target.repo_id,
    remote: target.remote_url,
    branch: target.head_branch,
    baseBranch: target.base_branch,
    pr: target.pr_number,
    head: target.head_sha,
    diff: target.diff_digest,
    generation: task.control_generation,
    baseline: task.baseline_commit,
    worktree: task.worktree_path,
  })
}

async function checkSyncPlan(
  c: PoolClient,
  task: ManagedTicketTask,
  target: ManagedCheckTargetRecord,
): Promise<string | null> {
  const plan = (
    await c.query<{ base_sha: string }>(
      `SELECT payload->>'baseSha' AS base_sha FROM managed_ticket_event
       WHERE task_id=$1 AND type='ManagedCheckBranchSyncPlanned'
         AND payload->>'binding'=$2 ORDER BY seq DESC LIMIT 1`,
      [task.id, checkSyncBinding(task, target)],
    )
  ).rows[0]
  return plan?.base_sha ?? null
}

async function syncCheckWorktree(
  claim: CheckSyncClaim,
  syncBranch: typeof syncTicketBranchWithBase,
): Promise<Result<MergeBranchSyncResult>> {
  const { task, target } = claim
  const original = await validateCheckWorktree(task, target)
  if (!original.ok) {
    const worktree = await inspectTicketWorktree(task.worktree_path)
    if (
      !worktree.ok ||
      !worktree.value.clean ||
      worktree.value.branch !== target.head_branch ||
      worktree.value.head === target.head_sha
    )
      return original
    const baseSha = await asRole('keel_control', (c) => checkSyncPlan(c, task, target))
    if (baseSha === null) return original
    const oldDiff = await diffDigest(task.worktree_path, task.baseline_commit, target.head_sha)
    if (!oldDiff.ok) return oldDiff
    if (oldDiff.value !== target.diff_digest) return original
    const proof = await proveMechanicalMerge({
      worktreePath: task.worktree_path,
      commitSha: worktree.value.head,
      firstParent: target.head_sha,
      secondParent: baseSha,
    })
    if (proof.status !== 'VERIFIED_PURE') return original
    return ok({ status: 'synced', baseSha, headSha: worktree.value.head })
  }

  const repoRow = (
    await asRole('keel_control', (c) =>
      c.query<{ git_remote_timeout_ms: number | null }>(
        'SELECT git_remote_timeout_ms FROM repo WHERE id=$1',
        [task.repo_id],
      ),
    )
  ).rows[0]
  const synced = await syncBranch({
    worktreePath: task.worktree_path,
    remoteUrl: target.remote_url,
    baseBranch: target.base_branch,
    headBranch: target.head_branch,
    ...(repoRow?.git_remote_timeout_ms === null || repoRow?.git_remote_timeout_ms === undefined
      ? {}
      : { timeoutMs: resolveGitRemoteTimeoutMs(repoRow.git_remote_timeout_ms) }),
    // Git 可以已完成而数据库未结算；在工作树换头前固定基线与原授权身份。
    beforeMerge: ({ headSha, baseSha }) =>
      asRole('keel_control', async (c) => {
        if (headSha !== target.head_sha)
          return err(makeError('STALE_EVIDENCE', '同步开始前工单提交已变化'))
        const locked = (
          await c.query<{ id: string }>(
            `SELECT ct.id FROM managed_check_target ct
             JOIN managed_ticket_task t ON t.id=ct.task_id
             WHERE ct.id=$1 AND ct.lease_token=$2 AND ct.lease_until > clock_timestamp()
               AND ct.status='FAILED' AND ct.permit_id=$3 AND ct.head_sha=$4
               AND t.id=$5 AND t.status='PR_CHECKS_FAILED' AND t.control_generation=$6
               AND t.worktree_path=$7 AND t.baseline_commit=$8
               AND t.lease_token IS NULL AND t.pending_decision_id IS NULL
             FOR UPDATE OF ct,t NOWAIT`,
            [
              target.id,
              claim.token,
              target.permit_id,
              headSha,
              task.id,
              task.control_generation,
              task.worktree_path,
              task.baseline_commit,
            ],
          )
        ).rows[0]
        if (locked === undefined)
          return err(makeError('STALE_EVIDENCE', '同步开始前检查租约或工单绑定已变化'))
        if (!(await checkAuthorizationAvailable(c, target, task.control_generation, claim.now())))
          return err(makeError('PERMISSION_DENIED', '同步开始前检查授权已失效'))
        if ((await checkSyncPlan(c, task, target)) !== baseSha)
          await ticketEvent(c, task.id, 'ManagedCheckBranchSyncPlanned', {
            targetId: target.id,
            binding: checkSyncBinding(task, target),
            baseSha,
          })
        return ok(null)
      }),
  })
  if (!synced.ok || synced.value.status !== 'synced') return synced
  const proof = await proveMechanicalMerge({
    worktreePath: task.worktree_path,
    commitSha: synced.value.headSha,
    firstParent: target.head_sha,
    secondParent: synced.value.baseSha,
  })
  return proof.status === 'VERIFIED_PURE'
    ? synced
    : err(makeError('STALE_EVIDENCE', '无法确认工作树为本次绑定基线的纯机械同步'))
}

/**
 * 在真实 CI（CHECK_RED）或 PR 合并冲突（PR_CONFLICT）失败且仍有 CI 返工额度时，
 * - PR_CONFLICT 先尝试在隔离 worktree 无冲突合并目标基线（成功则直接回到 verify，冲突则携带冲突文件回到 execute 解决）；
 * - CHECK_RED 将失败摘要写入上下文并免审批退回 `execute`，重新修复、验证、评审并在 `land` 队列生成新一轮 `push_and_pr` 意图；
 * 超过上限后保留诊断现场并开启人工恢复决策请求。
 */
export async function recoverFailedPrChecks(
  options: RecoverFailedPrChecksOptions = {},
): Promise<Result<RecoverFailedPrChecksResult | null>> {
  const explicitCiLimit = options.ciReworkLimit
  const limit = explicitCiLimit ?? MANAGED_TICKET_CI_REWORK_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 0)
    return err(makeError('SCHEMA_VIOLATION', 'ciReworkLimit 必须是非负整数'))
  const recoveryLeaseToken = randomUUID()
  let claimedTargetId: string | null = null
  try {
    const candidate = await asRole('keel_control', (c) =>
      claimRecoverableTarget(c, options.taskId, recoveryLeaseToken),
    )
    if (candidate === null) return ok(null)
    claimedTargetId = candidate.targetId

    const nowFn = options.now ?? (() => new Date().toISOString())
    const preflightRepoBinding = await getRepoBinding(candidate.task.repo_id)
    const preflightHighAutonomy =
      resolveAutonomyRuntimeCapabilities(preflightRepoBinding?.autonomy_preset)
        .autoReworkAndRootRecovery && explicitCiLimit === undefined
    const previewTarget = await asRole('keel_control', (c) =>
      lockCheckTargetForRecovery(c, candidate.targetId),
    )
    if (previewTarget === null) return ok(null)

    if (previewTarget.failure_kind === 'PR_HEAD_DRIFT') {
      const reconciled = await reconcileTicketHeadDrift({
        taskId: candidate.task.id,
        remoteUrl: previewTarget.remote_url,
        baseBranch: previewTarget.base_branch,
        headBranch: previewTarget.head_branch,
        prNumber: previewTarget.pr_number,
        targetId: previewTarget.id,
        trigger: 'check_gateway',
        ...(options.pullRequestStates === undefined
          ? {}
          : { pullRequestStates: options.pullRequestStates }),
        ...(options.headDriftLimit === undefined ? {} : { headDriftLimit: options.headDriftLimit }),
        now: nowFn(),
      })
      if (!reconciled.ok) return reconciled
      if (reconciled.value.outcome === 'adopted_reverify') {
        return ok({ taskId: candidate.task.id, status: 'READY', stage: 'land' })
      }
      if (reconciled.value.outcome === 'rejected_waiting_human') {
        return ok({ taskId: candidate.task.id, status: 'WAITING_HUMAN', stage: 'land' })
      }
      if (reconciled.value.outcome === 'paused_cooldown') {
        return ok({ taskId: candidate.task.id, status: 'PAUSED', stage: 'land' })
      }
      return ok(null)
    }

    if (
      previewTarget.failure_kind === 'CHECK_RED' &&
      candidate.task.status === 'PR_CHECKS_FAILED'
    ) {
      let liveFailedChecks: readonly RequiredCheckFailureSummary[] | null = null
      if (options.requiredChecks !== undefined) {
        const liveProbe = await observeLiveSameHeadChecks({
          task: candidate.task,
          target: previewTarget,
          requiredChecks: options.requiredChecks,
          now: nowFn(),
        })
        if (liveProbe.kind === 'ready') {
          const settledReady = await asRole(
            'keel_control',
            async (c): Promise<Result<RecoverFailedPrChecksResult | null>> => {
              const target = await lockCheckTargetForRecovery(c, candidate.targetId)
              if (
                target === null ||
                target.status !== 'FAILED' ||
                target.lease_token !== recoveryLeaseToken
              ) {
                return ok(null)
              }
              await c.query(
                'UPDATE managed_check_target SET lease_token=NULL, lease_until=NULL WHERE id=$1 AND lease_token=$2',
                [target.id, recoveryLeaseToken],
              )
              const task = (
                await c.query<ManagedTicketTask>(
                  'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
                  [target.task_id],
                )
              ).rows[0]
              if (
                task === undefined ||
                task.status !== 'PR_CHECKS_FAILED' ||
                task.pending_decision_id !== null ||
                task.lease_token !== null ||
                task.control_generation !== candidate.task.control_generation
              ) {
                return ok(null)
              }
              const checkedAt = nowFn()
              const settled = await settleSameHeadCheckTargetReadyInTx(c, {
                task,
                target,
                snapshot: liveProbe.snapshot,
                resolvedIntegrationTreeSha: liveProbe.resolvedIntegrationTreeSha,
                now: checkedAt,
                actorId: 'check-rework-recheck',
                reason: 'CHECK_RED 返工前实时复核确认同一提交 required checks 已全部通过',
              })
              if (!settled.ok) return settled
              assertManagedTicketStatusTransition(task.status, 'PR_READY', 'ChecksPassed')
              await c.query(
                `UPDATE managed_ticket_task
                 SET status='PR_READY',
                     current_stage='land',
                     last_error=NULL,
                     handoff=$2::jsonb,
                     updated_at=$3
                 WHERE id=$1`,
                [task.id, JSON.stringify(settled.value.cleanedHandoff), checkedAt],
              )
              await moveWorkflowNodeAndSyncInTx(c, task.id, 'PR_READY', null, checkedAt)
              return ok({ taskId: task.id, status: 'PR_READY', stage: 'land' })
            },
          )
          if (!settledReady.ok || settledReady.value !== null) return settledReady
        } else if (liveProbe.kind === 'pending') {
          const settledPending = await asRole(
            'keel_control',
            async (c): Promise<Result<RecoverFailedPrChecksResult | null>> => {
              const target = await lockCheckTargetForRecovery(c, candidate.targetId)
              if (
                target === null ||
                target.status !== 'FAILED' ||
                target.lease_token !== recoveryLeaseToken
              ) {
                return ok(null)
              }
              await c.query(
                'UPDATE managed_check_target SET lease_token=NULL, lease_until=NULL WHERE id=$1 AND lease_token=$2',
                [target.id, recoveryLeaseToken],
              )
              const task = (
                await c.query<ManagedTicketTask>(
                  'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
                  [target.task_id],
                )
              ).rows[0]
              if (
                task === undefined ||
                task.status !== 'PR_CHECKS_FAILED' ||
                task.pending_decision_id !== null ||
                task.lease_token !== null ||
                task.control_generation !== candidate.task.control_generation
              ) {
                return ok(null)
              }
              const checkedAt = nowFn()
              const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
                task,
                target,
                now: checkedAt,
                allowRefreshExhaustedWindow: true,
                actorId: 'check-rework-recheck',
                reason: 'CHECK_RED 返工前实时复核发现同一提交 required checks 正在重跑中',
              })
              if (!rearmed.ok) return rearmed
              assertManagedTicketStatusTransition(task.status, 'CHECKING', 'AutoReobserve')
              await c.query(
                `UPDATE managed_ticket_task
                 SET status='CHECKING',
                     current_stage='land',
                     last_error=NULL,
                     handoff=$2::jsonb,
                     updated_at=$3
                 WHERE id=$1`,
                [task.id, JSON.stringify(rearmed.value.evidenceRestored.cleanedHandoff), checkedAt],
              )
              await syncWorkflowOnTaskResumeInTx(c, task.id, checkedAt)
              await ticketEvent(c, task.id, 'ManagedCheckAutoReobserved', {
                targetId: rearmed.value.target.id,
                prNumber: rearmed.value.target.pr_number,
                headSha: rearmed.value.target.head_sha,
                previousFailureKind: target.failure_kind,
                reason: 'same_head_remote_pending',
              })
              return ok({ taskId: task.id, status: 'CHECKING', stage: 'land' })
            },
          )
          if (!settledPending.ok || settledPending.value !== null) return settledPending
        } else if (liveProbe.kind === 'failed') {
          liveFailedChecks = liveProbe.failedChecks
        }
      }

      if (previewTarget.reobserve_deadline_at === null) {
        const previewFailedChecks =
          liveFailedChecks ??
          (await asRole('keel_control', (c) =>
            failedChecksForTarget(c, candidate.task, previewTarget),
          ))
        if (isTransientInfraCiFailure(previewFailedChecks, previewTarget.last_error)) {
          const wtOk = await validateCheckWorktree(candidate.task, previewTarget)
          if (wtOk.ok) {
            const firstAttemptRunIds = [
              ...new Set(
                previewFailedChecks
                  .filter(
                    (item) =>
                      item.workflowRunAttempt === 1 &&
                      typeof item.workflowRunId === 'number' &&
                      Number.isSafeInteger(item.workflowRunId) &&
                      item.workflowRunId > 0,
                  )
                  .map((item) => item.workflowRunId as number),
              ),
            ]
            let rerunTriggered = false
            if (
              options.requiredChecks?.rerunFailedCheckRun !== undefined &&
              firstAttemptRunIds.length > 0
            ) {
              for (const workflowRunId of firstAttemptRunIds) {
                try {
                  const rerunRes = await options.requiredChecks.rerunFailedCheckRun({
                    repoId: previewTarget.repo_id,
                    remoteUrl: previewTarget.remote_url,
                    prNumber: previewTarget.pr_number,
                    headSha: previewTarget.head_sha,
                    workflowRunId,
                    workflowRunAttempt: 1,
                  })
                  if (rerunRes.ok && rerunRes.value) {
                    rerunTriggered = true
                  }
                } catch {
                  // 远端重跑请求为尽力而为，失败时仍进入有界延迟重观测
                }
              }
            }
            const infraReobserved = await asRole(
              'keel_control',
              async (c): Promise<Result<RecoverFailedPrChecksResult | null>> => {
                const target = await lockCheckTargetForRecovery(c, candidate.targetId)
                if (
                  target === null ||
                  target.status !== 'FAILED' ||
                  target.failure_kind !== 'CHECK_RED' ||
                  target.reobserve_deadline_at !== null ||
                  target.lease_token !== recoveryLeaseToken
                ) {
                  return ok(null)
                }
                const task = (
                  await c.query<ManagedTicketTask>(
                    'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
                    [target.task_id],
                  )
                ).rows[0]
                if (
                  task === undefined ||
                  task.status !== 'PR_CHECKS_FAILED' ||
                  task.pending_decision_id !== null ||
                  task.lease_token !== null ||
                  task.control_generation !== candidate.task.control_generation
                ) {
                  return ok(null)
                }
                const checkedAt = nowFn()
                const bufferMs = rerunTriggered ? 15_000 : 30_000
                const nextAttemptAt = new Date(Date.parse(checkedAt) + bufferMs).toISOString()
                const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
                  task,
                  target,
                  now: checkedAt,
                  nextAttemptAt,
                  allowRefreshExhaustedWindow: false,
                })
                if (!rearmed.ok) {
                  return ok(null)
                }
                assertManagedTicketStatusTransition(task.status, 'CHECKING', 'AutoReobserve')
                await c.query(
                  `UPDATE managed_ticket_task
                   SET status='CHECKING',
                       current_stage='land',
                       last_error=NULL,
                       handoff=$2::jsonb,
                       updated_at=$3
                   WHERE id=$1`,
                  [
                    task.id,
                    JSON.stringify(rearmed.value.evidenceRestored.cleanedHandoff),
                    checkedAt,
                  ],
                )
                await syncWorkflowOnTaskResumeInTx(c, task.id, checkedAt)
                await ticketEvent(c, task.id, 'ManagedCheckAutoReobserved', {
                  targetId: rearmed.value.target.id,
                  prNumber: rearmed.value.target.pr_number,
                  headSha: rearmed.value.target.head_sha,
                  previousFailureKind: target.failure_kind,
                  reason: 'transient_infra_failure',
                  rerunTriggered,
                  nextAttemptAt,
                })
                return ok({ taskId: task.id, status: 'CHECKING', stage: 'land' })
              },
            )
            if (!infraReobserved.ok || infraReobserved.value !== null) {
              return infraReobserved
            }
          }
        }
      }
    }

    let behindSyncedOutcome: MergeBranchSyncResult | null = null
    if (
      previewTarget.failure_kind === 'CHECK_NOT_TRIGGERED' ||
      previewTarget.failure_kind === 'CHECK_TIMEOUT'
    ) {
      let remoteMergeableState: string | null | undefined
      if (previewTarget.reobserve_deadline_at === null) {
        if (options.pullRequestStates !== undefined) {
          const remote = await observeBoundPullRequest(previewTarget, options.pullRequestStates, {
            allowClosedUnmergedHeadMismatch: true,
          })
          if (!remote.ok) return remote
          if (remote.value.disposition === 'CLOSED_UNMERGED') {
            const detail = `PR_CLOSED_UNMERGED: PR #${previewTarget.pr_number} 已关闭且未合并`
            const converged = await convergeClosedUnmergedPrTask({
              taskId: candidate.task.id,
              prNumber: previewTarget.pr_number,
              prUrl: previewTarget.pr_url,
              detail,
              source: 'check_rework',
              now: nowFn(),
            })
            if (!converged.ok) return converged
            if (converged.value.converged || converged.value.taskStatus === 'CANCELLED') {
              return ok({
                taskId: candidate.task.id,
                status: 'CANCELLED',
                stage: 'land',
              })
            }
            return err(makeError('STALE_EVIDENCE', detail))
          }
          if (remote.value.disposition !== 'OPEN') {
            return err(
              makeError(
                'STALE_EVIDENCE',
                'PR_MERGED_EVIDENCE_MISSING: PR 已合并，缺少已接纳的检查证据',
              ),
            )
          }
          remoteMergeableState = remote.value.mergeableState
        }
      } else if (options.pullRequestStates !== undefined) {
        const remote = await observeBoundPullRequest(previewTarget, options.pullRequestStates, {
          allowClosedUnmergedHeadMismatch: true,
        })
        if (remote.ok && remote.value.disposition === 'CLOSED_UNMERGED') {
          const detail = `PR_CLOSED_UNMERGED: PR #${previewTarget.pr_number} 已关闭且未合并`
          const converged = await convergeClosedUnmergedPrTask({
            taskId: candidate.task.id,
            prNumber: previewTarget.pr_number,
            prUrl: previewTarget.pr_url,
            detail,
            source: 'check_rework',
            now: nowFn(),
          })
          if (!converged.ok) return converged
          if (converged.value.converged || converged.value.taskStatus === 'CANCELLED') {
            return ok({
              taskId: candidate.task.id,
              status: 'CANCELLED',
              stage: 'land',
            })
          }
          return err(makeError('STALE_EVIDENCE', detail))
        }
        if (remote.ok && remote.value.disposition === 'OPEN') {
          remoteMergeableState = remote.value.mergeableState
        }
      }

      const checkGateHandoff = asRecord(asRecord(candidate.task.handoff)?.check_gate)
      const handoffMergeableState =
        typeof checkGateHandoff?.pr_mergeable_state === 'string'
          ? checkGateHandoff.pr_mergeable_state
          : undefined
      const isBehindPr =
        remoteMergeableState?.toLowerCase() === 'behind' ||
        handoffMergeableState?.toLowerCase() === 'behind' ||
        Boolean(previewTarget.last_error?.toLowerCase().includes('mergeable_state=behind'))

      const shouldSyncBehind =
        isBehindPr &&
        candidate.task.status === 'PR_CHECKS_FAILED' &&
        (preflightHighAutonomy || candidate.task.attempts < candidate.task.max_attempts)
      if (shouldSyncBehind) {
        const authorized = await asRole('keel_control', (c) =>
          checkAuthorizationAvailable(c, previewTarget, candidate.task.control_generation, nowFn()),
        )
        if (authorized) {
          const synced = await syncCheckWorktree(
            { task: candidate.task, target: previewTarget, token: recoveryLeaseToken, now: nowFn },
            options.syncBranch ?? syncTicketBranchWithBase,
          )
          if (!synced.ok) return synced
          if (
            synced.value.status === 'synced' ||
            (synced.value.status === 'conflict' &&
              (preflightHighAutonomy || candidate.ciReworkCount < limit))
          ) {
            behindSyncedOutcome = synced.value
          }
        }
      }
      if (
        behindSyncedOutcome === null &&
        (previewTarget.reobserve_deadline_at === null || shouldSyncBehind)
      ) {
        const worktree = await validateCheckWorktree(candidate.task, previewTarget)
        if (!worktree.ok) return worktree
      }

      if (behindSyncedOutcome === null) {
        return await asRole('keel_control', async (c) => {
          const target = await lockCheckTargetForRecovery(c, candidate.targetId)
          if (
            target === null ||
            target.status !== 'FAILED' ||
            (target.failure_kind !== 'CHECK_NOT_TRIGGERED' &&
              target.failure_kind !== 'CHECK_TIMEOUT') ||
            target.lease_token !== recoveryLeaseToken
          ) {
            return ok(null)
          }
          await c.query(
            'UPDATE managed_check_target SET lease_token=NULL, lease_until=NULL WHERE id=$1 AND lease_token=$2',
            [target.id, recoveryLeaseToken],
          )
          const task = (
            await c.query<ManagedTicketTask>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
              [target.task_id],
            )
          ).rows[0]
          const isPausedCheckTimeout =
            task !== undefined &&
            task.status === 'PAUSED' &&
            (task.last_error?.startsWith('CHECK_TIMEOUT:') ?? false) &&
            !isManualPauseError(task.last_error) &&
            !(await hasManualPauseEventInTx(c, task.id))
          if (
            task === undefined ||
            (task.status !== 'PR_CHECKS_FAILED' && !isPausedCheckTimeout) ||
            task.pending_decision_id !== null ||
            task.lease_token !== null ||
            task.control_generation !== candidate.task.control_generation
          ) {
            return ok(null)
          }
          const alreadyEscalated = await c.query(
            `SELECT 1 FROM managed_ticket_event
           WHERE task_id=$1
             AND type IN ('ManagedCiReworkEscalated', 'ManagedHeadDriftRejected')
             AND payload->>'targetId'=$2
             AND (payload->>'budgetPaused' IS DISTINCT FROM 'true')
           LIMIT 1`,
            [task.id, target.id],
          )
          if (alreadyEscalated.rowCount !== 0) return ok(null)

          const checkedAt = nowFn()
          const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, checkedAt)
          const activeTarget = rebound.target
          const authValid = await checkAuthorizationAvailable(
            c,
            activeTarget,
            task.control_generation,
            checkedAt,
          )
          if (task.status === 'PAUSED') {
            if (activeTarget.reobserve_deadline_at === null && authValid) {
              await c.query(
                `UPDATE managed_check_target
                 SET status='PENDING',
                     failure_kind=NULL,
                     last_error=NULL,
                     next_attempt_at=$2,
                     reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
                     updated_at=$2
                 WHERE id=$1`,
                [activeTarget.id, checkedAt],
              )
              assertManagedTicketStatusTransition(task.status, 'PR_OPENED', 'ReconcilePrOpened')
              await c.query(
                `UPDATE managed_ticket_task
                 SET status='PR_OPENED', last_error=NULL, updated_at=$2
                 WHERE id=$1`,
                [task.id, checkedAt],
              )
              await syncWorkflowOnTaskResumeInTx(c, task.id, checkedAt)
              await ticketEvent(c, task.id, 'ManagedCheckAutoReobserved', {
                targetId: activeTarget.id,
                prNumber: activeTarget.pr_number,
                headSha: activeTarget.head_sha,
                previousFailureKind: activeTarget.failure_kind,
                reboundPermit: rebound.rebound,
              })
              return ok({ taskId: task.id, status: 'PR_OPENED', stage: 'land' })
            }
            const escalatePausedTarget = async (reasonPrefix: string, withExpiry: boolean) => {
              const summaryText = activeTarget.last_error ?? `${activeTarget.failure_kind}`
              const decisionKey = escalationDecisionKey(task, activeTarget)
              const expiresAt = withExpiry
                ? defaultTechnicalDecisionExpiresAt({
                    kind: 'recovery',
                    actionCategory: 'ticket.check.reobserve-exhausted',
                    decisionKey,
                    nowIso: checkedAt,
                  })
                : undefined
              const canStillReobserve = activeTarget.reobserve_deadline_at === null
              const optionSpecs = canStillReobserve
                ? ([
                    {
                      text: '回到 execute 返工修复并生成新提交重跑 CI（rework）',
                      control_effect: 'business_choice',
                      action_kind: 'rework_execute',
                    },
                    {
                      text: '确认授权已恢复后重新观测当前 PR checks',
                      control_effect: 'approve_once',
                      action_kind: 'reobserve_checks',
                    },
                    {
                      text: '停止并保留检查失败现场',
                      control_effect: 'stop_and_wait',
                      action_kind: 'stop_and_wait',
                    },
                  ] as const)
                : ([
                    {
                      text: '回到 execute 返工修复并生成新提交重跑 CI（rework）',
                      control_effect: 'business_choice',
                      action_kind: 'rework_execute',
                    },
                    {
                      text: '核对远端 PR 状态并继续当前交付',
                      control_effect: 'approve_once',
                      action_kind: 'reconcile_pr',
                    },
                    {
                      text: '停止并保留检查失败现场',
                      control_effect: 'stop_and_wait',
                      action_kind: 'stop_and_wait',
                    },
                  ] as const)
              const opened = await openDecisionRequestForTicket(
                {
                  task_id: task.id,
                  repo_id: task.repo_id,
                  stage: 'land',
                  attempt: activeTarget.attempts,
                  decision_key: decisionKey,
                  kind: 'recovery',
                  question:
                    `PR #${activeTarget.pr_number}（${activeTarget.head_sha}）${reasonPrefix}：${summaryText}`.slice(
                      0,
                      15000,
                    ),
                  options: optionSpecs.map((item) => item.text),
                  option_specs: optionSpecs,
                  action_category: 'ticket.check.reobserve-exhausted',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: [`check-target:${activeTarget.id}`],
                  },
                  workflow_digest: task.package_digest,
                  ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
                },
                checkedAt,
                c,
              )
              if (!opened.ok) return opened
              const escalationError = `${reasonPrefix}：${summaryText}`.slice(0, 2000)
              assertManagedTicketStatusTransition(
                task.status,
                'WAITING_HUMAN',
                'SupervisorNeedDecision',
              )
              await c.query(
                `UPDATE managed_ticket_task
                 SET status='WAITING_HUMAN',
                     pending_decision_id=$2,
                     pending_decision_revision=$3,
                     last_error=$4,
                     lease_token=NULL,
                     lease_until=NULL,
                     updated_at=$5
                 WHERE id=$1`,
                [task.id, opened.value.id, opened.value.revision, escalationError, checkedAt],
              )
              await moveWorkflowNodeAndSyncInTx(
                c,
                task.id,
                'WAITING_HUMAN',
                escalationError,
                checkedAt,
              )
              await ticketEvent(c, task.id, 'ManagedCiReworkEscalated', {
                targetId: activeTarget.id,
                prNumber: activeTarget.pr_number,
                reason: escalationError,
                decisionRequestId: opened.value.id,
                decisionRevision: opened.value.revision,
              })
              return ok({
                taskId: task.id,
                status: 'WAITING_HUMAN' as const,
                stage: 'land' as const,
              })
            }
            if (!authValid) {
              return escalatePausedTarget(
                'AUTHORIZATION_UNAVAILABLE: 原 PR 绑定、授权或控制代次已失效，无法自动重观测',
                false,
              )
            }
            const pausedSummaryText = activeTarget.last_error ?? `${activeTarget.failure_kind}`
            const pausedRepoBinding = await getRepoBinding(task.repo_id, c)
            if (
              resolveAutonomyRuntimeCapabilities(pausedRepoBinding?.autonomy_preset)
                .autoCooldownNonBusiness
            ) {
              return pauseCheckTargetForNonBusinessCooldownInTx(c, {
                task,
                target: activeTarget,
                summaryText: pausedSummaryText,
                checkedAt,
                round: candidate.ciReworkCount,
                limit,
                assertTransition: false,
              })
            }
            return escalatePausedTarget(
              'CHECK_REOBSERVE_EXHAUSTED: 自动重观测后 required checks 仍未就绪或超时',
              true,
            )
          }
          if (target.reobserve_deadline_at === null && authValid) {
            await c.query(
              `UPDATE managed_check_target
             SET status='CHECKING',
                 failure_kind=NULL,
                 next_attempt_at=$2,
                 reobserve_deadline_at=$2::timestamptz + GREATEST(deadline_at - created_at, interval '60 seconds'),
                 updated_at=$2
             WHERE id=$1`,
              [target.id, checkedAt],
            )
            assertManagedTicketStatusTransition(task.status, 'CHECKING', 'AutoReobserve')
            await c.query(
              `UPDATE managed_ticket_task
             SET status='CHECKING', last_error=NULL, updated_at=$2
             WHERE id=$1`,
              [task.id, checkedAt],
            )
            await syncWorkflowOnTaskResumeInTx(c, task.id, checkedAt)
            await ticketEvent(c, task.id, 'ManagedCheckAutoReobserved', {
              targetId: target.id,
              prNumber: target.pr_number,
              headSha: target.head_sha,
              previousFailureKind: target.failure_kind,
            })
            return ok({ taskId: task.id, status: 'CHECKING', stage: 'land' })
          }

          const summaryText = target.last_error ?? `${target.failure_kind}`
          const repoBinding = await getRepoBinding(task.repo_id, c)
          if (
            authValid &&
            resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset).autoCooldownNonBusiness
          ) {
            return pauseCheckTargetForNonBusinessCooldownInTx(c, {
              task,
              target,
              summaryText,
              checkedAt,
              round: candidate.ciReworkCount,
              limit,
              assertTransition: true,
            })
          }

          const reasonPrefix = authValid
            ? 'CHECK_REOBSERVE_EXHAUSTED: 自动重观测后 required checks 仍未就绪或超时'
            : 'AUTHORIZATION_UNAVAILABLE: 原 PR 绑定、授权或控制代次已失效，无法自动重观测'
          const expiresAt = defaultTechnicalDecisionExpiresAt({
            kind: 'recovery',
            actionCategory: 'ticket.check.reobserve-exhausted',
            decisionKey: escalationDecisionKey(task, target),
            nowIso: checkedAt,
          })
          const canStillReobserve = target.reobserve_deadline_at === null
          const optionSpecs = canStillReobserve
            ? ([
                {
                  text: '回到 execute 返工修复并生成新提交重跑 CI（rework）',
                  control_effect: 'business_choice',
                },
                {
                  text: '确认授权已恢复后重新观测当前 PR checks',
                  control_effect: 'approve_once',
                },
                { text: '停止并保留检查失败现场', control_effect: 'stop_and_wait' },
              ] as const)
            : ([
                {
                  text: '回到 execute 返工修复并生成新提交重跑 CI（rework）',
                  control_effect: 'business_choice',
                },
                {
                  text: '重新触发 land 校验并继续当前交付',
                  control_effect: 'approve_once',
                },
                { text: '停止并保留检查失败现场', control_effect: 'stop_and_wait' },
              ] as const)
          const opened = await openDecisionRequestForTicket(
            {
              task_id: task.id,
              repo_id: task.repo_id,
              stage: 'land',
              attempt: target.attempts,
              decision_key: escalationDecisionKey(task, target),
              kind: 'recovery',
              question:
                `PR #${target.pr_number}（${target.head_sha}）${reasonPrefix}：${summaryText}`.slice(
                  0,
                  15000,
                ),
              options: optionSpecs.map((item) => item.text),
              option_specs: optionSpecs,
              action_category: 'ticket.check.reobserve-exhausted',
              impact: {
                environment: 'local',
                reversibility: 'reversible',
                affected_resources: [`check-target:${target.id}`],
              },
              workflow_digest: task.package_digest,
              ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
            },
            checkedAt,
            c,
          )
          if (!opened.ok) return opened
          const escalationError = `${reasonPrefix}：${summaryText}`.slice(0, 2000)
          assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'NeedHuman')
          await c.query(
            `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN',
               pending_decision_id=$2,
               pending_decision_revision=$3,
               last_error=$4,
               lease_token=NULL,
               lease_until=NULL,
               updated_at=$5
           WHERE id=$1`,
            [task.id, opened.value.id, opened.value.revision, escalationError, checkedAt],
          )
          const workflowNode = (
            await c.query<{ id: string; workflow_id: string; status: string }>(
              `SELECT id, workflow_id, status
             FROM managed_workflow_node
             WHERE ticket_task_id=$1
             ORDER BY graph_version DESC
             LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          if (
            workflowNode !== undefined &&
            !['ARCHIVED', 'CANCELLED'].includes(workflowNode.status)
          ) {
            if (workflowNode.status === 'FAILED') {
              await c.query(
                `UPDATE managed_workflow_node
               SET status='READY',last_error=NULL,updated_at=$2
               WHERE id=$1`,
                [workflowNode.id, checkedAt],
              )
            }
            await c.query(
              `UPDATE managed_workflow_node
             SET status='WAITING_HUMAN',last_error=$2,updated_at=$3
             WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
              [workflowNode.id, escalationError, checkedAt],
            )
            await syncManagedWorkflowStatusInTx(
              c,
              workflowNode.workflow_id,
              'WAITING_HUMAN',
              'AggregateWaitingHuman',
              {
                expectedFromStatuses: ['READY', 'PAUSED', 'WAITING_GATEWAY'],
                lastError: escalationError,
                clearLease: true,
                updatedAt: checkedAt,
              },
            )
          }
          await ticketEvent(c, task.id, 'ManagedCiReworkEscalated', {
            targetId: target.id,
            prNumber: target.pr_number,
            prUrl: target.pr_url,
            headSha: target.head_sha,
            round: candidate.ciReworkCount,
            limit,
            requestId: opened.value.id,
            revision: opened.value.revision,
            reason: reasonPrefix,
          })
          return ok({ taskId: task.id, status: 'WAITING_HUMAN', stage: 'land' })
        })
      }
    }

    const willRework =
      behindSyncedOutcome === null &&
      (preflightHighAutonomy || candidate.ciReworkCount < limit) &&
      (preflightHighAutonomy || candidate.task.attempts < candidate.task.max_attempts)
    const canProbePureConflictSync =
      behindSyncedOutcome === null &&
      previewTarget.failure_kind === 'PR_CONFLICT' &&
      (preflightHighAutonomy || candidate.task.attempts < candidate.task.max_attempts)
    if (willRework && previewTarget.failure_kind !== 'PR_CONFLICT') {
      const worktree = await validateCheckWorktree(candidate.task, previewTarget)
      if (!worktree.ok) return worktree
    }

    let syncedOutcome: MergeBranchSyncResult | null = behindSyncedOutcome
    if ((willRework || canProbePureConflictSync) && previewTarget.failure_kind === 'PR_CONFLICT') {
      const authorized = await asRole('keel_control', (c) =>
        checkAuthorizationAvailable(c, previewTarget, candidate.task.control_generation, nowFn()),
      )
      if (!authorized)
        return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))
      const synced = await syncCheckWorktree(
        { task: candidate.task, target: previewTarget, token: recoveryLeaseToken, now: nowFn },
        options.syncBranch ?? syncTicketBranchWithBase,
      )
      if (!synced.ok) return synced
      if (synced.value.status === 'synced' || willRework) {
        syncedOutcome = synced.value
      }
    }

    return await asRole('keel_control', async (c) => {
      const target = await lockCheckTargetForRecovery(c, candidate.targetId)
      const isBehindSyncRecovery =
        behindSyncedOutcome !== null &&
        (target?.failure_kind === 'CHECK_NOT_TRIGGERED' || target?.failure_kind === 'CHECK_TIMEOUT')
      if (
        target === null ||
        target.status !== 'FAILED' ||
        (target.failure_kind !== 'CHECK_RED' &&
          target.failure_kind !== 'PR_CONFLICT' &&
          !isBehindSyncRecovery) ||
        target.lease_token !== recoveryLeaseToken
      )
        return ok(null)
      const released = await c.query(
        `UPDATE managed_check_target SET lease_token=NULL, lease_until=NULL
         WHERE id=$1 AND lease_token=$2 AND lease_until > clock_timestamp()`,
        [target.id, recoveryLeaseToken],
      )
      if (released.rowCount !== 1) return ok(null)
      const task = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
          [target.task_id],
        )
      ).rows[0]
      if (
        task === undefined ||
        task.status !== 'PR_CHECKS_FAILED' ||
        task.pending_decision_id !== null ||
        task.lease_token !== null ||
        task.control_generation !== candidate.task.control_generation
      )
        return ok(null)
      if (syncedOutcome?.status === 'synced') {
        if (
          checkSyncBinding(task, target) !== checkSyncBinding(candidate.task, previewTarget) ||
          (await checkSyncPlan(c, task, target)) !== syncedOutcome.baseSha
        )
          return err(makeError('STALE_EVIDENCE', '同步结果与本轮检查计划已不匹配'))
        const synced = await inspectTicketWorktree(task.worktree_path)
        if (!synced.ok) return synced
        if (
          synced.value.head !== syncedOutcome.headSha ||
          synced.value.branch !== target.head_branch ||
          !synced.value.clean
        )
          return err(makeError('STALE_EVIDENCE', '同步后工单提交、分支或工作树已变化'))
      }
      const alreadyHandled = await c.query(
        `SELECT 1 FROM managed_ticket_event
         WHERE task_id=$1
           AND type IN (
             'ManagedCiReworkRequested',
             'ManagedCiReworkEscalated',
             'ManagedHeadDriftAdopted',
             'ManagedHeadDriftRejected',
             'ManagedBranchSyncReverifyRequested'
           )
           AND payload->>'targetId'=$2
           AND (payload->>'budgetPaused' IS DISTINCT FROM 'true')
         LIMIT 1`,
        [task.id, target.id],
      )
      if (alreadyHandled.rowCount !== 0) return ok(null)

      const countRow = (
        await c.query<{ count: string | number }>(
          `SELECT count(*) AS count FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedCiReworkRequested'`,
          [task.id],
        )
      ).rows[0]
      const ciReworkCount = Number(countRow?.count ?? 0)
      const checkedAt = nowFn()
      const failedChecks = await failedChecksForTarget(c, task, target)
      const repoBinding = await getRepoBinding(task.repo_id, c)
      const repoCaps = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
      const highAutonomy = repoCaps.autoReworkAndRootRecovery && explicitCiLimit === undefined

      const pureMechanicalSync =
        syncedOutcome !== null &&
        syncedOutcome.status === 'synced' &&
        (target.failure_kind === 'PR_CONFLICT' || isBehindSyncRecovery)

      let budgetVerdict: Awaited<ReturnType<typeof checkHighAutonomyRootBudgetInTx>> = {
        allowed: true,
      }
      let ciProgress: ReturnType<typeof evaluateCiReworkProgress> | null = null
      if (highAutonomy) {
        budgetVerdict = await checkHighAutonomyRootBudgetInTx(c, {
          taskId: task.id,
          repoId: task.repo_id,
          now: checkedAt,
          requireActiveDelegation: true,
        })
        if (budgetVerdict.allowed && !pureMechanicalSync) {
          const priorEventRows = (
            await c.query<{ payload: unknown }>(
              `SELECT payload FROM managed_ticket_event
               WHERE task_id=$1 AND type='ManagedCiReworkRequested'
               ORDER BY seq ASC`,
              [task.id],
            )
          ).rows
          const priorTargetRows = (
            await c.query<{ diff_digest: string | null }>(
              `SELECT diff_digest FROM managed_check_target
               WHERE task_id=$1 AND id<>$2 AND status='FAILED'`,
              [task.id, target.id],
            )
          ).rows
          const priorFailedDiffDigests = new Set(
            priorTargetRows
              .map((row) => row.diff_digest)
              .filter(
                (digest): digest is string => typeof digest === 'string' && digest.length > 0,
              ),
          )
          const priorCiEvents: PriorCiReworkRecord[] = priorEventRows.map((row) => {
            const payload = asRecord(row.payload)
            return {
              reason: typeof payload?.reason === 'string' ? payload.reason : null,
              baseSha: typeof payload?.baseSha === 'string' ? payload.baseSha : null,
              conflictFiles: Array.isArray(payload?.conflictFiles)
                ? payload.conflictFiles.filter((f): f is string => typeof f === 'string')
                : [],
              failedChecks: Array.isArray(payload?.failedChecks)
                ? (payload.failedChecks as readonly RequiredCheckFailureSummary[])
                : [],
            }
          })
          ciProgress = evaluateCiReworkProgress({
            priorCiEvents,
            priorFailedDiffDigests,
            currentDiffDigest: target.diff_digest,
            failureKind: target.failure_kind ?? 'CHECK_RED',
            baseSha:
              syncedOutcome !== null && syncedOutcome.status === 'conflict'
                ? syncedOutcome.baseSha
                : (target.base_sha ?? null),
            conflictFiles:
              syncedOutcome !== null && syncedOutcome.status === 'conflict'
                ? syncedOutcome.conflictFiles
                : [],
            failedChecks,
            ciReworkCount,
            defaultLimit: limit,
          })
        }
      }

      const canContinueCiRework = highAutonomy
        ? budgetVerdict.allowed && (pureMechanicalSync || (ciProgress?.progressed ?? false))
        : (ciReworkCount < limit || pureMechanicalSync) && task.attempts < task.max_attempts
      const effectiveLimit = highAutonomy ? Math.max(limit, ciReworkCount + 1) : limit

      if (canContinueCiRework) {
        if (!(await checkAuthorizationAvailable(c, target, task.control_generation, checkedAt)))
          return err(makeError('PERMISSION_DENIED', '原 PR 绑定、授权或控制代次已失效'))

        const workflowNode = (
          await c.query<{ id: string; workflow_id: string; status: string }>(
            `SELECT id, workflow_id, status
             FROM managed_workflow_node
             WHERE ticket_task_id=$1
             ORDER BY graph_version DESC
             LIMIT 1`,
            [task.id],
          )
        ).rows[0]

        if (
          (target.failure_kind === 'PR_CONFLICT' || isBehindSyncRecovery) &&
          syncedOutcome !== null &&
          syncedOutcome.status !== 'up_to_date'
        ) {
          const prevSync = asRecord(asRecord(task.handoff)?.merge_sync)
          const execRow = (
            await c.query<{ output_commit: string | null }>(
              `SELECT output_commit FROM managed_ticket_stage
               WHERE task_id=$1 AND stage='execute' AND status IN ('SUCCEEDED','REUSED')
               ORDER BY attempt DESC LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          const executeCommitSha =
            typeof execRow?.output_commit === 'string' &&
            /^[a-f0-9]{40}$/.test(execRow.output_commit)
              ? execRow.output_commit
              : typeof prevSync?.execute_commit_sha === 'string'
                ? prevSync.execute_commit_sha
                : typeof prevSync?.previous_head_sha === 'string'
                  ? prevSync.previous_head_sha
                  : target.head_sha
          const nextSyncCount = (typeof prevSync?.count === 'number' ? prevSync.count : 0) + 1
          const prevPureBaseCount =
            typeof prevSync?.pure_base_sync_count === 'number'
              ? prevSync.pure_base_sync_count
              : prevSync?.conflict === false && typeof prevSync?.count === 'number'
                ? prevSync.count
                : 0
          if (syncedOutcome.status === 'synced') {
            const nextPureBaseCount = prevPureBaseCount + 1
            if (workflowNode !== undefined) {
              await invalidateNodeEvidence(
                c,
                workflowNode.workflow_id,
                workflowNode.id,
                isBehindSyncRecovery
                  ? 'behind PR checks auto synced with base'
                  : 'PR_CONFLICT auto synced with base',
                ['verify', 'review', 'land'],
              )
              if (workflowNode.status === 'FAILED' || workflowNode.status === 'PR_READY') {
                await c.query(
                  `UPDATE managed_workflow_node
                   SET status='READY',last_error=NULL,updated_at=$2
                   WHERE id=$1`,
                  [workflowNode.id, checkedAt],
                )
              }
              await syncManagedWorkflowStatusInTx(
                c,
                workflowNode.workflow_id,
                'READY',
                'WorkflowRetry',
                {
                  expectedFromStatuses: ['PAUSED'],
                  lastErrorStartsWith: 'CHECK_FAILED:',
                  lastError: null,
                  clearLease: true,
                  updatedAt: checkedAt,
                },
              )
            }
            assertManagedTicketStatusTransition(task.status, 'READY', 'AutoRework')
            await c.query(
              `UPDATE managed_ticket_task
               SET status='READY',
                   current_stage='verify',
                   max_attempts=max_attempts + 1,
                   handoff=(COALESCE(handoff,'{}'::jsonb) - 'merge_sync_conflict') || $2::jsonb,
                   lease_token=NULL,
                   lease_until=NULL,
                   last_error=NULL,
                   updated_at=$3
               WHERE id=$1`,
              [
                task.id,
                JSON.stringify({
                  head_sha: syncedOutcome.headSha,
                  merge_sync: {
                    count: nextSyncCount,
                    pure_base_sync_count: nextPureBaseCount,
                    base_sha: syncedOutcome.baseSha,
                    synced_head_sha: syncedOutcome.headSha,
                    previous_head_sha: target.head_sha,
                    execute_commit_sha: executeCommitSha,
                    conflict: false,
                    synced_at: checkedAt,
                  },
                }),
                checkedAt,
              ],
            )
            await ticketEvent(c, task.id, 'ManagedMergeBranchSynced', {
              outboxId: null,
              targetId: target.id,
              syncCount: nextSyncCount,
              pureBaseSyncCount: nextPureBaseCount,
              baseSha: syncedOutcome.baseSha,
              previousHeadSha: target.head_sha,
              syncedHeadSha: syncedOutcome.headSha,
            })
            await ticketEvent(c, task.id, 'ManagedBranchSyncReverifyRequested', {
              targetId: target.id,
              prNumber: target.pr_number,
              prUrl: target.pr_url,
              headSha: target.head_sha,
              reason: isBehindSyncRecovery ? 'behind_checks_synced' : 'pr_conflict_synced',
              baseSha: syncedOutcome.baseSha,
              syncedHeadSha: syncedOutcome.headSha,
              failedChecks,
            })
            return ok({ taskId: task.id, status: 'READY', stage: 'land' })
          }

          if (workflowNode !== undefined) {
            await invalidateNodeEvidence(
              c,
              workflowNode.workflow_id,
              workflowNode.id,
              'PR_CONFLICT requires execute conflict resolution',
              ['execute', 'verify', 'review', 'land'],
            )
            if (workflowNode.status === 'FAILED' || workflowNode.status === 'PR_READY') {
              await c.query(
                `UPDATE managed_workflow_node
                 SET status='READY',last_error=NULL,updated_at=$2
                 WHERE id=$1`,
                [workflowNode.id, checkedAt],
              )
            }
            await syncManagedWorkflowStatusInTx(
              c,
              workflowNode.workflow_id,
              'READY',
              'WorkflowRetry',
              {
                expectedFromStatuses: ['PAUSED'],
                lastErrorStartsWith: 'CHECK_FAILED:',
                lastError: null,
                clearLease: true,
                updatedAt: checkedAt,
              },
            )
          }
          assertManagedTicketStatusTransition(task.status, 'READY', 'AutoRework')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY',
                 current_stage='execute',
                 max_attempts=CASE WHEN $4::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
                 handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
                 lease_token=NULL,
                 lease_until=NULL,
                 last_error=NULL,
                 updated_at=$3
             WHERE id=$1`,
            [
              task.id,
              JSON.stringify(
                buildReworkHandoffPatch(
                  {
                    kind: 'merge_sync_conflict',
                    base_sha: syncedOutcome.baseSha,
                    head_sha: target.head_sha,
                    round: nextSyncCount,
                    limit: effectiveLimit,
                    feedback_facts: {
                      base_branch: target.base_branch,
                      pr_number: target.pr_number,
                      pr_url: target.pr_url,
                      conflict_files: [...syncedOutcome.conflictFiles],
                    },
                    requested_at: checkedAt,
                  },
                  {
                    merge_sync: {
                      count: nextSyncCount,
                      base_sha: syncedOutcome.baseSha,
                      previous_head_sha: target.head_sha,
                      conflict: true,
                      synced_at: checkedAt,
                    },
                    merge_sync_conflict: {
                      count: nextSyncCount,
                      base_branch: target.base_branch,
                      base_sha: syncedOutcome.baseSha,
                      head_sha: target.head_sha,
                      pr_number: target.pr_number,
                      pr_url: target.pr_url,
                      conflict_files: [...syncedOutcome.conflictFiles],
                      detected_at: checkedAt,
                    },
                  },
                ),
              ),
              checkedAt,
              highAutonomy,
            ],
          )
          await ticketEvent(c, task.id, 'ManagedMergeBranchSyncConflict', {
            outboxId: null,
            targetId: target.id,
            syncCount: nextSyncCount,
            baseSha: syncedOutcome.baseSha,
            headSha: target.head_sha,
            conflictFiles: [...syncedOutcome.conflictFiles],
          })
          await ticketEvent(c, task.id, 'ManagedCiReworkRequested', {
            targetId: target.id,
            prNumber: target.pr_number,
            prUrl: target.pr_url,
            headSha: target.head_sha,
            round: ciReworkCount + 1,
            limit: effectiveLimit,
            reason: 'pr_conflict_rework',
            baseSha: syncedOutcome.baseSha,
            conflictFiles: [...syncedOutcome.conflictFiles],
            failedChecks,
          })
          return ok({ taskId: task.id, status: 'READY', stage: 'land' })
        }

        const ciRework: CiReworkHandoff = {
          target_id: target.id,
          pr_number: target.pr_number,
          pr_url: target.pr_url,
          head_sha: target.head_sha,
          round: ciReworkCount + 1,
          limit: effectiveLimit,
          failed_checks: failedChecks,
        }
        if (workflowNode !== undefined) {
          if (workflowNode.status === 'FAILED' || workflowNode.status === 'PR_READY') {
            await c.query(
              `UPDATE managed_workflow_node
               SET status='READY',last_error=NULL,updated_at=$2
               WHERE id=$1`,
              [workflowNode.id, checkedAt],
            )
          }
          await syncManagedWorkflowStatusInTx(
            c,
            workflowNode.workflow_id,
            'READY',
            'WorkflowRetry',
            {
              expectedFromStatuses: ['PAUSED'],
              lastErrorStartsWith: 'CHECK_FAILED:',
              lastError: null,
              clearLease: true,
              updatedAt: checkedAt,
            },
          )
        }
        assertManagedTicketStatusTransition(task.status, 'READY', 'AutoRework')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY',
               current_stage='execute',
               max_attempts=CASE WHEN $4::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
               handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               updated_at=$3
           WHERE id=$1`,
          [
            task.id,
            JSON.stringify(
              buildReworkHandoffPatch(
                {
                  kind: 'ci_checks',
                  base_sha: task.baseline_commit,
                  head_sha: target.head_sha,
                  round: ciReworkCount + 1,
                  limit: effectiveLimit,
                  feedback_facts: {
                    target_id: target.id,
                    pr_number: target.pr_number,
                    pr_url: target.pr_url,
                    failed_checks: failedChecks,
                  },
                  requested_at: checkedAt,
                },
                { ci_rework: ciRework },
              ),
            ),
            checkedAt,
            highAutonomy,
          ],
        )
        await ticketEvent(c, task.id, 'ManagedCiReworkRequested', {
          targetId: target.id,
          prNumber: target.pr_number,
          prUrl: target.pr_url,
          headSha: target.head_sha,
          round: ciReworkCount + 1,
          limit: effectiveLimit,
          failedChecks,
        })
        return ok({ taskId: task.id, status: 'READY', stage: 'land' })
      }

      const summaryText =
        failedChecks.length === 0 && target.failure_kind === 'PR_CONFLICT'
          ? (target.last_error ?? 'PR 与基线存在合并冲突')
          : summarizeFailedChecksText(failedChecks)
      if (repoCaps.autoCooldownNonBusiness) {
        const budgetBlocked = !budgetVerdict.allowed ? budgetVerdict : null
        const code =
          budgetBlocked !== null
            ? budgetBlocked.code
            : ciProgress?.progressed === false || ciReworkCount >= limit
              ? 'CI_REWORK_LIMIT'
              : 'ATTEMPT_LIMIT'
        const reasonPrefix =
          budgetBlocked !== null
            ? budgetBlocked.detail
            : ciProgress?.progressed === false
              ? `CI_REWORK_LIMIT: CI 自动返工无实质新进展（${ciProgress.reason}，已返工 ${ciReworkCount} 轮）`
              : ciReworkCount >= limit
                ? `CI_REWORK_LIMIT: 已达 CI 自动返工上限（${ciReworkCount}/${limit}）`
                : `ATTEMPT_LIMIT: ticket 尝试预算不足，无法继续 CI 自动返工`
        const exitDetail = (
          budgetBlocked !== null ? budgetBlocked.detail : `${reasonPrefix}：${summaryText}`
        ).slice(0, 2000)
        const baseHandoff = objectRecord(task.handoff) ?? {}
        const supObj = objectRecord(baseHandoff.supervision) ?? {}
        const isTechnicalNoPath = budgetBlocked === null
        const exitMeta: NonBusinessExitMetadata = {
          attribution: 'no_feasible_path',
          code,
          reason: exitDetail,
          retry_condition: 'supervisor_alternative_or_fix_applied',
          next_retry_at: null,
          cooldown_attempts: 0,
          exited_at: checkedAt,
        }
        const nextHandoff = isTechnicalNoPath
          ? {
              ...baseHandoff,
              supervision: { ...supObj, non_business_exit: exitMeta },
            }
          : {
              ...baseHandoff,
              ci_rework_blocked: {
                reason: budgetBlocked.code,
                target_id: target.id,
                head_sha: target.head_sha,
                blocked_at: checkedAt,
              },
            }
        await pauseTaskNonBusinessInTx(c, task, {
          lastError: exitDetail,
          handoff: nextHandoff,
          now: checkedAt,
          transitionTrigger: 'PauseTicket',
          bumpControlGeneration: true,
          isolateReason: isTechnicalNoPath ? exitDetail : null,
          pausedEventPayload: {
            code,
            detail: exitDetail,
            ...(isTechnicalNoPath ? { nonBusinessExit: exitMeta } : {}),
          },
        })
        await ticketEvent(c, task.id, 'ManagedCiReworkEscalated', {
          targetId: target.id,
          prNumber: target.pr_number,
          prUrl: target.pr_url,
          headSha: target.head_sha,
          round: ciReworkCount,
          limit,
          reason: reasonPrefix,
          nonBusinessExit: isTechnicalNoPath,
          ...(budgetBlocked?.code === 'OWNER_BUDGET_EXHAUSTED' ? { budgetPaused: true } : {}),
          ...(isTechnicalNoPath ? { attribution: exitMeta.attribution } : {}),
          ownerOnly: false,
        })
        return ok({ taskId: task.id, status: 'PAUSED', stage: 'land' })
      }

      const reasonPrefix =
        ciReworkCount >= limit
          ? `CI_REWORK_LIMIT: 已达 CI 自动返工上限（${ciReworkCount}/${limit}）`
          : `ATTEMPT_LIMIT: ticket 尝试预算不足，无法继续 CI 自动返工`
      const ciExpiresAt = defaultTechnicalDecisionExpiresAt({
        kind: 'recovery',
        actionCategory: 'ticket.ci.rework-limit',
        decisionKey: escalationDecisionKey(task, target),
        nowIso: checkedAt,
      })
      const opened = await openDecisionRequestForTicket(
        {
          task_id: task.id,
          repo_id: task.repo_id,
          stage: 'land',
          attempt: target.attempts,
          decision_key: escalationDecisionKey(task, target),
          kind: 'recovery',
          question:
            `PR #${target.pr_number}（${target.head_sha}）${target.failure_kind === 'PR_CONFLICT' ? '存在合并冲突' : 'required checks 失败'}，${reasonPrefix}。` +
            `失败摘要：${summaryText}`.slice(0, 15000),
          options: [
            '回到 execute 返工修复并重跑 CI',
            '切换诊断模型重新分析后继续',
            '重新观测当前 PR checks',
            '停止并保留 CI 失败现场',
          ],
          option_specs: [
            {
              text: '回到 execute 返工修复并重跑 CI',
              control_effect: 'business_choice',
              action_kind: 'rework_execute',
            },
            {
              text: '切换诊断模型重新分析后继续',
              control_effect: 'business_choice',
              action_kind: 'switch_diagnostic_profile',
            },
            {
              text: '重新观测当前 PR checks',
              control_effect: 'approve_once',
              action_kind: 'reobserve_checks',
            },
            {
              text: '停止并保留 CI 失败现场',
              control_effect: 'stop_and_wait',
              action_kind: 'stop_and_wait',
            },
          ],
          action_category: 'ticket.ci.rework-limit',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`check-target:${target.id}`],
          },
          workflow_digest: task.package_digest,
          ...(ciExpiresAt === undefined ? {} : { expires_at: ciExpiresAt }),
        },
        checkedAt,
        c,
      )
      if (!opened.ok) return opened
      const escalationError = `${reasonPrefix}：${summaryText}`.slice(0, 2000)
      assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'NeedHuman')
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN',
             pending_decision_id=$2,
             pending_decision_revision=$3,
             last_error=$4,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$5
         WHERE id=$1`,
        [task.id, opened.value.id, opened.value.revision, escalationError, checkedAt],
      )
      const workflowNode = (
        await c.query<{ id: string; workflow_id: string; status: string }>(
          `SELECT id, workflow_id, status
           FROM managed_workflow_node
           WHERE ticket_task_id=$1
           ORDER BY graph_version DESC
           LIMIT 1`,
          [task.id],
        )
      ).rows[0]
      if (workflowNode !== undefined && !['ARCHIVED', 'CANCELLED'].includes(workflowNode.status)) {
        // managed_workflow_node_guard 只允许 FAILED -> READY；先过 READY 再进入 WAITING_HUMAN。
        if (workflowNode.status === 'FAILED') {
          await c.query(
            `UPDATE managed_workflow_node
             SET status='READY',last_error=NULL,updated_at=$2
             WHERE id=$1`,
            [workflowNode.id, checkedAt],
          )
        }
        await c.query(
          `UPDATE managed_workflow_node
           SET status='WAITING_HUMAN',last_error=$2,updated_at=$3
           WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
          [workflowNode.id, escalationError, checkedAt],
        )
        await syncManagedWorkflowStatusInTx(
          c,
          workflowNode.workflow_id,
          'WAITING_HUMAN',
          'AggregateWaitingHuman',
          {
            expectedFromStatuses: ['READY', 'PAUSED', 'WAITING_GATEWAY'],
            lastError: escalationError,
            clearLease: true,
            updatedAt: checkedAt,
          },
        )
      }
      await ticketEvent(c, task.id, 'ManagedCiReworkEscalated', {
        targetId: target.id,
        prNumber: target.pr_number,
        prUrl: target.pr_url,
        headSha: target.head_sha,
        round: ciReworkCount,
        limit,
        requestId: opened.value.id,
        revision: opened.value.revision,
        reason: reasonPrefix,
      })
      return ok({ taskId: task.id, status: 'WAITING_HUMAN', stage: 'land' })
    })
  } catch (cause) {
    return err(errorFrom(cause, 'CONFLICT', '无法处理 PR_CHECKS_FAILED 自动返工'))
  } finally {
    if (claimedTargetId !== null) {
      await asRole('keel_control', (c) =>
        c.query(
          'UPDATE managed_check_target SET lease_token=NULL, lease_until=NULL WHERE id=$1 AND lease_token=$2',
          [claimedTargetId, recoveryLeaseToken],
        ),
      ).catch(() => undefined)
    }
  }
}
