/**
 * 天问主动自治监督闭环（#364）。
 *
 * 定位与安全边界（ADR-0023 / C2）：
 *   - Control Plane 基于持久事实、租约、进展指纹与等待期限识别无 DecisionRequest 的
 *     停滞/重复失败/工作树异常/模型故障；
 *   - 先执行确定性恢复（UNCERTAIN outbox 对账、PR_CHECKS_FAILED 自动重观测/返工、可恢复瞬态现场）；
 *   - 需要智能判断时创建幂等、去重的天问监督决策请求，由 Execution Plane（`decide`）只读分析
 *     脱敏上下文并提交候选提案；
 *   - Control Plane 严格校验 status、control_generation、租约、当前有效 DelegationPolicy
 *     与前置条件后复用既有受控原语执行恢复，并追踪救援后的真实进展；
 *   - 对多任务共同系统级根因聚合脱敏证据并经 IssueGateway 创建去重修复单，等待关闭对账恢复；
 *     绝不误判正常 RUNNING、人工暂停或合法外部等待，绝不直接赋予天问 DB/GitHub 写凭据。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner, ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { type Context, type ContextSection, ZERO_USAGE } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import type { syncTicketBranchWithBase } from '../../fact/git-push.js'
import { gitAuthSecrets, readTokenFromEnv } from '../../fact/github-auth.js'
import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  JstackTicketPackage,
  TianwenProposal,
} from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { sanitizeCiDiagnosticText } from '../../shared/ci.js'
import {
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  matchesProtectedPath,
} from '../../shared/redline-policy.js'
import { normalizedScopePaths } from '../../shared/scope-paths.js'
import { blockPendingActionsInTx } from './action-control.js'
import { type ManagedActionGatewayDeps, reconcileUncertainActions } from './action-gateway.js'
import { getRepoBinding } from './action-store.js'
import { readTaskObservedFacts } from './budget-evidence.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { validateTianwenDecision } from './decision-protocol.js'
import {
  escalateDecisionRequestInTx,
  getDecisionRequest,
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
  resolveDecisionRequestByHumanInTx,
  resolveTianwenProposalInTx,
  submitTianwenProposalInTx,
} from './decision-store.js'
import { retrieveActiveProjectDecisionsInTx } from './project-decision-query.js'
import { validateTicketPackage } from './ticket-protocol.js'
import {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  type TicketResumeWorktreeAssessment,
} from './ticket-resume.js'
import { expandManagedTicketScopeInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  listManagedTicketStages,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'
import { snapshotAndResetWorktree } from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  lockWorkflowForTaskResumeInTx,
  syncManagedWorkflowStatusInTx,
  syncWorkflowOnTaskResumeInTx,
  workflowEvent,
} from './workflow-store.js'

export const MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT = 2
export const MAX_SUPERVISOR_RESCUES_PER_TASK = 3
export const MAX_OPEN_SYSTEMIC_ISSUES_PER_REPO = 3
export const SUPERVISOR_ACTION_CATEGORY = 'supervisor_recovery'
export const SUPERVISOR_DECISION_KEY = 'supervisor.rescue'

const SYSTEMIC_WAIT_PREFIX = 'SYSTEMIC_ISSUE_WAIT:#'

export interface TianwenSupervisorDeps {
  readonly decide?: ManagedTicketDecisionRunner
  readonly actionDeps?: ManagedActionGatewayDeps
  readonly pullRequestStates?: PullRequestStateGateway
  readonly issueGateway?: IssueGateway
  readonly allowedProfiles?: readonly string[]
  readonly runtimeVersion?: string
  readonly syncBranch?: typeof syncTicketBranchWithBase
  readonly now?: () => string
}

export interface TianwenSupervisorOptions {
  readonly taskId?: string
  readonly repoId?: string
}

export type SupervisorOutcomeKind =
  | 'deterministic_recovery'
  | 'systemic_reconciled'
  | 'systemic_issue_linked'
  | 'rescued'
  | 'escalated'
  | 'rejected'
  | 'budget_exhausted'

export interface TianwenSupervisorTickResult {
  readonly kind: SupervisorOutcomeKind
  readonly taskId?: string
  readonly workflowId?: string
  readonly requestId?: string
  readonly revision?: number
  readonly issueNumber?: number
  readonly action?: string
  readonly status: string
  readonly detail: string
}

type AnomalyKind =
  | 'uncertain_action'
  | 'pr_checks_failed'
  | 'orphaned_waiting_human'
  | 'worktree_anomaly'
  | 'model_or_harness_fault'
  | 'repeated_stage_failure'
  | 'expired_lease_stall'
  | 'stalled_paused'

interface RescueHistoryEntry {
  readonly request_id: string
  readonly fault_fingerprint: string
  readonly progress_fingerprint: string
  readonly action: string
  readonly effective: boolean | null
  readonly tracked_at?: string
}

interface ActiveRescueSnapshot {
  readonly request_id: string
  readonly fault_fingerprint: string
  readonly progress_fingerprint: string
  readonly stage: string
  readonly output_commit: string | null
  readonly stage_run_count: number
  readonly check_attempts: number
  readonly action: string
  readonly started_at: string
}

interface SystemicWaitMetadata {
  readonly issue_number: number
  readonly issue_title?: string
  readonly fingerprint: string
  readonly root_cause_code: string
  readonly compatible_runtime_version?: string
  readonly baseline_commit?: string
  readonly linked_at: string
}

interface SupervisionHandoffState {
  readonly active_rescue?: ActiveRescueSnapshot
  readonly rescue_history?: readonly RescueHistoryEntry[]
  readonly deterministic_fingerprints?: readonly string[]
  readonly systemic_wait?: SystemicWaitMetadata
}

type SupervisoryOptionAction =
  | 'reobserve_checks'
  | 'reverify'
  | 'rework'
  | 'adopt_commit'
  | 'reset_worktree'
  | 'expand_scope'
  | 'switch_diagnostic_profile'
  | 'isolate_cancel'
  | 'terminate_failed'
  | 'escalate_human'

const SUPERVISORY_OPTIONS: readonly {
  readonly action: SupervisoryOptionAction
  readonly text: string
}[] = [
  { action: 'reobserve_checks', text: 'reobserve_checks: 重新观测当前绑定 PR 的 required checks' },
  { action: 'reverify', text: 'reverify: 在当前干净提交上重新执行 verify 门禁' },
  { action: 'rework', text: 'rework: 附带诊断指导回到 execute 执行可逆修复' },
  {
    action: 'adopt_commit',
    text: 'adopt_commit: 校验 scope 与规范后采纳已提交成品并进入 verify',
  },
  {
    action: 'reset_worktree',
    text: 'reset_worktree: 备份当前工作区现场到 refs/keel/backups/ 后重置并重跑',
  },
  {
    action: 'expand_scope',
    text: 'expand_scope: 在父工作流总范围与非红线路径内扩展节点 scope 并继续',
  },
  {
    action: 'switch_diagnostic_profile',
    text: 'switch_diagnostic_profile: 切换到已授权的诊断模型 profile 并重试当前阶段',
  },
  {
    action: 'isolate_cancel',
    text: 'isolate_cancel: 停止并隔离当前故障任务以免阻塞工作流其他任务',
  },
  {
    action: 'terminate_failed',
    text: 'terminate_failed: 确认故障不可恢复并安全终结为 FAILED',
  },
  { action: 'escalate_human', text: 'escalate_human: 升级人工操作者确认与处置' },
]

function sanitizeText(raw: string, maxLen = 1000): string {
  const secrets = gitAuthSecrets(readTokenFromEnv())
  const redacted = sanitizeCiDiagnosticText(raw, secrets, maxLen)
  return redacted
    .replace(/\/Users\/[^\s"'`),;]+/g, '<local-path>')
    .replace(/\/private\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/[A-Za-z]:\\[^\s"'`),;]+/g, '<local-path>')
}

function normalizedErrorCode(lastError: string | null): string {
  if (lastError === null || lastError.trim() === '') return 'UNKNOWN'
  const head = lastError.split(/[:\n\s]/, 1)[0]?.trim() ?? 'UNKNOWN'
  return head.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'UNKNOWN'
}

function isManualPauseError(lastError: string | null): boolean {
  if (lastError === null) return false
  return (
    lastError.startsWith('PAUSED:') ||
    lastError.startsWith('PAUSED_BY_USER') ||
    lastError.startsWith('MANUALLY_PAUSED')
  )
}

function parseSystemicWaitIssueNumber(lastError: string | null): number | null {
  if (lastError === null || !lastError.startsWith(SYSTEMIC_WAIT_PREFIX)) return null
  const match = /^SYSTEMIC_ISSUE_WAIT:#([1-9]\d*)/.exec(lastError)
  if (match === null) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function readSupervisionState(handoff: unknown): SupervisionHandoffState {
  const obj = objectRecord(handoff)
  const raw = objectRecord(obj?.supervision)
  if (raw === null) return {}
  return {
    ...(objectRecord(raw.active_rescue) !== null
      ? { active_rescue: raw.active_rescue as unknown as ActiveRescueSnapshot }
      : {}),
    ...(Array.isArray(raw.rescue_history)
      ? { rescue_history: raw.rescue_history as readonly RescueHistoryEntry[] }
      : {}),
    ...(Array.isArray(raw.deterministic_fingerprints)
      ? {
          deterministic_fingerprints: raw.deterministic_fingerprints.filter(
            (v): v is string => typeof v === 'string',
          ),
        }
      : {}),
    ...(objectRecord(raw.systemic_wait) !== null
      ? { systemic_wait: raw.systemic_wait as unknown as SystemicWaitMetadata }
      : {}),
  }
}

function mergeSupervisionHandoffJson(
  currentHandoff: unknown,
  patch: {
    readonly clearInfraBackoff?: boolean
    readonly clearSystemicWait?: boolean
    readonly activeRescue?: ActiveRescueSnapshot
    readonly clearActiveRescue?: boolean
    readonly rescueHistory?: readonly RescueHistoryEntry[]
    readonly deterministicFingerprints?: readonly string[]
    readonly systemicWait?: SystemicWaitMetadata
    readonly supervisorGuidance?: Record<string, unknown>
    readonly diagnosticProfileOverride?: string
  },
): string {
  const base: Record<string, unknown> = { ...(objectRecord(currentHandoff) ?? {}) }
  if (patch.clearInfraBackoff === true) {
    delete base.infra_backoff
  }
  if (patch.supervisorGuidance !== undefined) {
    base.supervisor_guidance = patch.supervisorGuidance
  }
  if (patch.diagnosticProfileOverride !== undefined) {
    base.diagnostic_profile_override = patch.diagnosticProfileOverride
  }
  const sup: Record<string, unknown> = { ...(objectRecord(base.supervision) ?? {}) }
  if (patch.clearSystemicWait === true) delete sup.systemic_wait
  if (patch.clearActiveRescue === true) delete sup.active_rescue
  if (patch.activeRescue !== undefined) sup.active_rescue = patch.activeRescue
  if (patch.rescueHistory !== undefined) sup.rescue_history = patch.rescueHistory
  if (patch.deterministicFingerprints !== undefined) {
    sup.deterministic_fingerprints = patch.deterministicFingerprints
  }
  if (patch.systemicWait !== undefined) sup.systemic_wait = patch.systemicWait
  base.supervision = sup
  return JSON.stringify(base)
}

async function computeProgressSnapshot(
  c: PoolClient,
  task: ManagedTicketTask,
): Promise<{
  readonly progress_fingerprint: string
  readonly stage: string
  readonly output_commit: string | null
  readonly stage_run_count: number
  readonly check_attempts: number
}> {
  const stageRow = (
    await c.query<{
      run_count: number
      latest_output_commit: string | null
    }>(
      `SELECT count(*)::int AS run_count,
              (SELECT output_commit FROM managed_ticket_stage
               WHERE task_id=$1 AND output_commit IS NOT NULL
               ORDER BY started_at DESC, attempt DESC LIMIT 1) AS latest_output_commit
       FROM managed_ticket_stage WHERE task_id=$1`,
      [task.id],
    )
  ).rows[0]
  const checkRow = (
    await c.query<{ attempts: number | null }>(
      `SELECT attempts FROM managed_check_target WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  const stageRunCount = stageRow?.run_count ?? 0
  const outputCommit = stageRow?.latest_output_commit ?? null
  const checkAttempts = checkRow?.attempts ?? 0
  const fingerprint = sha256CanonicalJson({
    stage: task.current_stage,
    output_commit: outputCommit,
    stage_run_count: stageRunCount,
    check_attempts: checkAttempts,
  })
  return {
    progress_fingerprint: fingerprint,
    stage: task.current_stage,
    output_commit: outputCommit,
    stage_run_count: stageRunCount,
    check_attempts: checkAttempts,
  }
}

function hasProgressAdvanced(
  previous: ActiveRescueSnapshot,
  current: {
    readonly progress_fingerprint: string
    readonly stage: string
    readonly output_commit: string | null
    readonly stage_run_count: number
    readonly check_attempts: number
  },
): boolean {
  const stageOrder: Record<string, number> = {
    execute: 0,
    verify: 1,
    review: 2,
    land: 3,
  }
  if ((stageOrder[current.stage] ?? 0) > (stageOrder[previous.stage] ?? 0)) return true
  if (current.output_commit !== null && current.output_commit !== previous.output_commit) {
    return true
  }
  if (current.check_attempts > previous.check_attempts) return true
  return false
}

async function hasManualPauseAsLatestPauseEvent(c: PoolClient, taskId: string): Promise<boolean> {
  const row = (
    await c.query<{ type: string; payload: unknown }>(
      `SELECT type, payload FROM managed_ticket_event
       WHERE task_id=$1
         AND type IN ('ManagedTicketPaused','ManagedTicketResumed','ManagedTicketDecisionAnswered',
                      'ManagedTicketDecisionOverridden','ManagedTicketDecisionDelegated',
                      'ManagedSupervisorActionExecuted','ManagedSupervisorDeterministicRecovery',
                      'ManagedSupervisorSystemicIssueLinked','ManagedSupervisorSystemicIssueReconciled')
       ORDER BY seq DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row?.type !== 'ManagedTicketPaused') return false
  const payload = objectRecord(row.payload)
  return payload === null || typeof payload.code !== 'string'
}

interface CandidateTaskRow extends ManagedTicketTask {
  readonly lease_active: boolean
  readonly active_request_status: string | null
  readonly has_uncertain_outbox: boolean
  readonly has_inflight_outbox: boolean
  readonly check_status: string | null
  readonly check_deadline_at: string | null
}

async function selectAnomalyCandidates(
  c: PoolClient,
  options: TianwenSupervisorOptions,
): Promise<
  readonly {
    readonly task: CandidateTaskRow
    readonly anomaly: AnomalyKind
    readonly assessment: TicketResumeWorktreeAssessment | null
  }[]
> {
  const rows = (
    await c.query<CandidateTaskRow>(
      `SELECT t.*,
              (t.lease_token IS NOT NULL AND t.lease_until > clock_timestamp()) AS lease_active,
              d.status AS active_request_status,
              EXISTS (
                SELECT 1 FROM managed_action_intent i
                JOIN managed_action_outbox o ON o.action_intent_id = i.id
                WHERE i.task_id = t.id AND o.status = 'UNCERTAIN'
              ) AS has_uncertain_outbox,
              EXISTS (
                SELECT 1 FROM managed_action_intent i
                JOIN managed_action_outbox o ON o.action_intent_id = i.id
                WHERE i.task_id = t.id
                  AND (o.status IN ('PENDING', 'LEASED')
                       OR (o.status = 'EXECUTING' AND o.lease_until > clock_timestamp()))
              ) AS has_inflight_outbox,
              ct.status AS check_status,
              ct.reobserve_deadline_at AS check_deadline_at
       FROM managed_ticket_task t
       LEFT JOIN managed_decision_request d
         ON d.id = t.pending_decision_id AND d.revision = t.pending_decision_revision
       LEFT JOIN LATERAL (
         SELECT status, reobserve_deadline_at
         FROM managed_check_target
         WHERE task_id = t.id
         ORDER BY updated_at DESC LIMIT 1
       ) ct ON true
       WHERE t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
         AND ($1::uuid IS NULL OR t.id = $1)
         AND ($2::uuid IS NULL OR t.repo_id = $2)
       ORDER BY t.updated_at ASC, t.id ASC
       LIMIT 32`,
      [options.taskId ?? null, options.repoId ?? null],
    )
  ).rows

  const candidates: {
    readonly task: CandidateTaskRow
    readonly anomaly: AnomalyKind
    readonly assessment: TicketResumeWorktreeAssessment | null
  }[] = []

  for (const row of rows) {
    // 1. 正常运行或持有效租约中：绝不误判或抢占
    if (row.status === 'RUNNING' && row.lease_active) continue
    if (row.status === 'READY' && row.attempts < row.max_attempts) continue
    // 2. 等待系统修复单闭环挂起：交给 Step A 对账，不重复触发天问
    if (parseSystemicWaitIssueNumber(row.last_error) !== null) continue
    // 3. 人工显式暂停：绝不擅自恢复
    if (isManualPauseError(row.last_error)) continue
    if (row.status === 'PAUSED' && (await hasManualPauseAsLatestPauseEvent(c, row.id))) continue
    // 4. 已有活跃 DecisionRequest（OPEN / PROCESSING / WAITING_HUMAN）：尊重既有裁决/人工通道
    if (
      row.pending_decision_id !== null &&
      row.active_request_status !== null &&
      ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(row.active_request_status)
    ) {
      continue
    }
    // 5. 合法外部动作在途 / 检查观测中：不误判为停滞
    if ((row.status === 'WAITING_GATEWAY' || row.status === 'MERGING') && row.has_inflight_outbox) {
      continue
    }
    if (
      (row.status === 'PR_OPENED' || row.status === 'CHECKING' || row.status === 'PR_READY') &&
      !row.has_uncertain_outbox &&
      row.check_status !== 'FAILED'
    ) {
      continue
    }

    if (row.has_uncertain_outbox) {
      candidates.push({ task: row, anomaly: 'uncertain_action', assessment: null })
      continue
    }
    if (row.status === 'PR_CHECKS_FAILED') {
      candidates.push({ task: row, anomaly: 'pr_checks_failed', assessment: null })
      continue
    }
    if (row.status === 'WAITING_HUMAN') {
      // 没有有效 active DecisionRequest 却卡在 WAITING_HUMAN
      candidates.push({ task: row, anomaly: 'orphaned_waiting_human', assessment: null })
      continue
    }
    if (row.status === 'RUNNING' && !row.lease_active) {
      candidates.push({ task: row, anomaly: 'expired_lease_stall', assessment: null })
      continue
    }

    if (row.status === 'PAUSED') {
      const code = normalizedErrorCode(row.last_error)
      const assessment = await assessTicketResumeWorktree(c, row)
      if (
        code.startsWith('WORKTREE') ||
        assessment.kind === 'adoptable_commit' ||
        assessment.kind === 'drifted' ||
        assessment.kind === 'missing_worktree'
      ) {
        candidates.push({ task: row, anomaly: 'worktree_anomaly', assessment })
        continue
      }
      if (
        [
          'HARNESS_UNAVAILABLE',
          'MODEL_ERROR',
          'CONTEXT_BUDGET_EXCEEDED',
          'PROTOCOL_ERROR',
          'SCHEMA_VIOLATION',
          'RUN_TIMEOUT',
        ].includes(code)
      ) {
        candidates.push({ task: row, anomaly: 'model_or_harness_fault', assessment })
        continue
      }
      const stages = await listManagedTicketStagesInTx(c, row.id)
      const recentFailed = stages.slice(-2).filter((s) => s.status === 'FAILED')
      if (recentFailed.length >= 2) {
        candidates.push({ task: row, anomaly: 'repeated_stage_failure', assessment })
        continue
      }
      candidates.push({ task: row, anomaly: 'stalled_paused', assessment })
    }
  }

  return candidates
}

async function reconcileSystemicIssueWaits(
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions,
): Promise<TianwenSupervisorTickResult | null> {
  if (deps.issueGateway?.getIssue === undefined) return null

  const waitingTasks = await asRole('keel_control', async (c) => {
    const res = await c.query<ManagedTicketTask & { readonly remote_url: string }>(
      `SELECT t.*, r.remote_url
       FROM managed_ticket_task t
       JOIN repo r ON r.id = t.repo_id
       WHERE t.status = 'PAUSED'
         AND t.last_error LIKE 'SYSTEMIC_ISSUE_WAIT:#%'
         AND ($1::uuid IS NULL OR t.id = $1)
         AND ($2::uuid IS NULL OR t.repo_id = $2)
       ORDER BY t.updated_at ASC`,
      [options.taskId ?? null, options.repoId ?? null],
    )
    return res.rows
  })

  for (const row of waitingTasks) {
    const issueNumber = parseSystemicWaitIssueNumber(row.last_error)
    if (issueNumber === null) continue
    const issueResult = await deps.issueGateway.getIssue(row.remote_url, issueNumber)
    if (!issueResult.ok || issueResult.value.state !== 'closed') continue

    const supervision = readSupervisionState(row.handoff)
    const waitMeta = supervision.systemic_wait
    const requiredVer = waitMeta?.compatible_runtime_version
    if (
      requiredVer !== undefined &&
      requiredVer.trim() !== '' &&
      deps.runtimeVersion !== undefined &&
      deps.runtimeVersion !== requiredVer
    ) {
      continue
    }

    const now = (deps.now ?? (() => new Date().toISOString()))()
    const resumed = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, row.id)
      if (!wfLock.ok) return null
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [row.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'PAUSED') return null
      if (parseSystemicWaitIssueNumber(locked.last_error) !== issueNumber) return null
      assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
      const nextGen = Number(locked.control_generation) + 1
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        clearInfraBackoff: true,
        clearSystemicWait: true,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
             last_error=NULL,
             handoff=$4::jsonb,
             updated_at=$3
         WHERE id=$1`,
        [locked.id, nextGen, now, nextHandoff],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicIssueReconciled', {
        issueNumber,
        fingerprint: waitMeta?.fingerprint ?? null,
        rootCauseCode: waitMeta?.root_cause_code ?? null,
        controlGeneration: nextGen,
        runtimeVersion: deps.runtimeVersion ?? null,
      })
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      return locked.id
    })

    if (resumed !== null) {
      return {
        kind: 'systemic_reconciled',
        taskId: resumed,
        issueNumber,
        action: 'reconcile_systemic_issue',
        status: 'READY',
        detail: `关联系统修复单 #${issueNumber} 已关闭且兼容条件满足，自动恢复任务就绪`,
      }
    }
  }

  return null
}

async function tryDeterministicRecovery(
  candidate: {
    readonly task: CandidateTaskRow
    readonly anomaly: AnomalyKind
    readonly assessment: TicketResumeWorktreeAssessment | null
  },
  faultFingerprint: string,
  deps: TianwenSupervisorDeps,
): Promise<TianwenSupervisorTickResult | null> {
  const now = (deps.now ?? (() => new Date().toISOString()))()

  if (candidate.anomaly === 'uncertain_action' && deps.actionDeps !== undefined) {
    const outboxRow = await asRole('keel_control', async (c) => {
      const res = await c.query<{ id: string }>(
        `SELECT o.id FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.task_id=$1 AND o.status='UNCERTAIN'
         ORDER BY o.updated_at ASC LIMIT 1`,
        [candidate.task.id],
      )
      return res.rows[0]?.id ?? null
    })
    if (outboxRow !== null) {
      const reconciled = await reconcileUncertainActions(deps.actionDeps)
      if (reconciled.ok && reconciled.value.length > 0) {
        const entry =
          reconciled.value.find((item) => item.outboxId === outboxRow) ?? reconciled.value[0]
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: `reconcile_uncertain:${entry?.status ?? 'checked'}`,
          status: entry?.status ?? candidate.task.status,
          detail: `对账 UNCERTAIN 外部动作 ${outboxRow} 完成（${entry?.status ?? 'reconciled'}）`,
        }
      }
    }
  }

  if (candidate.anomaly === 'pr_checks_failed') {
    const pullRequestStates =
      deps.pullRequestStates ?? deps.actionDeps?.pullRequestStates ?? deps.actionDeps?.pullRequests
    const recovered = await recoverFailedPrChecks({
      taskId: candidate.task.id,
      ...(pullRequestStates === undefined
        ? {}
        : { pullRequestStates: pullRequestStates as PullRequestStateGateway }),
      ...(deps.syncBranch === undefined ? {} : { syncBranch: deps.syncBranch }),
      now: () => now,
    })
    if (recovered.ok && recovered.value !== null) {
      return {
        kind: 'deterministic_recovery',
        taskId: candidate.task.id,
        action:
          recovered.value.status === 'CHECKING'
            ? 'auto_reobserve_checks'
            : recovered.value.status === 'READY'
              ? 'auto_ci_rework'
              : 'ci_escalated',
        status: recovered.value.status,
        detail: `PR 检查失败走确定性恢复流程进入 ${recovered.value.status}`,
      }
    }
  }

  if (
    candidate.task.status === 'PAUSED' &&
    candidate.assessment?.kind === 'recoverable' &&
    (candidate.task.last_error?.startsWith('RUN_TIMEOUT') === true ||
      candidate.task.last_error?.startsWith('HARNESS_UNAVAILABLE') === true)
  ) {
    const supervision = readSupervisionState(candidate.task.handoff)
    const tried = supervision.deterministic_fingerprints ?? []
    if (!tried.includes(faultFingerprint)) {
      const recovered = await asRole('keel_control', async (c) => {
        const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
        if (!wfLock.ok) return false
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
            [candidate.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.status !== 'PAUSED') return false
        assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
        const nextGen = Number(locked.control_generation) + 1
        const nextDeterministic = [...tried, faultFingerprint].slice(-12)
        const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
          clearInfraBackoff: true,
          deterministicFingerprints: nextDeterministic,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=NULL,
               handoff=$4::jsonb,
               updated_at=$3
           WHERE id=$1`,
          [locked.id, nextGen, now, nextHandoff],
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorDeterministicRecovery', {
          faultFingerprint,
          reason:
            candidate.assessment?.kind === 'recoverable'
              ? candidate.assessment.reason
              : 'recoverable',
          controlGeneration: nextGen,
        })
        await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
        return true
      })
      if (recovered) {
        return {
          kind: 'deterministic_recovery',
          taskId: candidate.task.id,
          action: 'deterministic_worktree_resume',
          status: 'READY',
          detail: `可恢复现场直接确定性恢复为 READY（${candidate.assessment.reason}）`,
        }
      }
    }
  }

  return null
}

function supervisorInstruction(): string {
  return (
    '你是天问，本项目的自治监督者与用户代表（仅运行在 Execution Plane，只能提出结构化提案，' +
    '没有数据库与 GitHub 写权限）。你收到了经 Control Plane 脱敏的任务现场、失败历史、工作区评估与项目授权策略。\n' +
    '请诊断根因并仅在项目 DelegationPolicy 授权范围内推荐可逆修复方案（`supervision_plan`），填写：\n' +
    '- `recommendation="answer"` 与匹配所选动作前缀的 `answer_option_id`，并在 `basis_refs` 中引用有效 `DelegationPolicy` id/version；\n' +
    '- 若为工作树漂移可优先选 `adopt_commit`（严格在 scope 内）或带备份 ref 的 `reset_worktree`；\n' +
    '- 若为代码/环境问题可逆修复请选 `rework` 并给出明确 `guidance` 与 `rollback_method`；\n' +
    '- 若为模型/Harness 故障且 `allowed_diagnostic_profiles` 非空可切换为授权名单内 `diagnostic_profile`（`switch_diagnostic_profile`）；\n' +
    '- 若扩展 scope 且在 `workflow_scope_paths` 内非红线，选 `expand_scope` 并写 `expand_scope_paths`；\n' +
    '- 若属于真实业务取舍、权限越界或缺乏授权，必须将缺口写入 `missing_authority` 并推荐 `escalate_human`（由人工决定），绝不可越权代答；\n' +
    '- 涉及多个任务共同系统缺陷时设 `systemic=true` 与稳定的 `root_cause_code`。\n' +
    '- `operator_summary` 必须用 1–3 句简明中文直接告诉人工操作者故障原因与建议动作。\n' +
    '只输出一个符合给定 JSON Schema 的 `TianwenDecision` JSON 对象。'
  )
}

function optionForAction(
  request: DecisionRequest,
  action: SupervisoryOptionAction,
): { readonly id: string; readonly text: string } | undefined {
  return request.options.find((opt) => opt.text.startsWith(`${action}:`))
}

function buildSanitizedDiagnosisContext(input: {
  readonly task: ManagedTicketTask
  readonly ticketPackage: JstackTicketPackage
  readonly anomaly: AnomalyKind
  readonly assessment: TicketResumeWorktreeAssessment | null
  readonly stages: Awaited<ReturnType<typeof listManagedTicketStages>>
  readonly workflowScopePaths: readonly string[] | null
  readonly policies: readonly DelegationPolicyVersion[]
  readonly observedFacts: Awaited<ReturnType<typeof readTaskObservedFacts>>
  readonly memory: unknown
  readonly rescueHistory: readonly RescueHistoryEntry[]
  readonly allowedProfiles: readonly string[]
  readonly request: DecisionRequest
}): Context {
  const section = (id: string, content: string, sourceRef: string): ContextSection => ({
    id,
    content,
    source_ref: sourceRef,
    source_kind: 'fixed',
    priority: 'required',
    tokens: Math.ceil(content.length / 4),
  })

  const snapshot = JSON.stringify({
    anomaly: input.anomaly,
    ticket: {
      id: input.task.id,
      ticket_id: input.ticketPackage.ticket.id,
      ticket_title: input.ticketPackage.ticket.title,
      stage: input.task.current_stage,
      status: input.task.status,
      attempts: input.task.attempts,
      max_attempts: input.task.max_attempts,
      completion_target: input.ticketPackage.completion_target,
      last_error: input.task.last_error === null ? null : sanitizeText(input.task.last_error, 800),
    },
    worktree_assessment: input.assessment
      ? {
          kind: input.assessment.kind,
          expectedInput: input.assessment.expectedInput,
          ...(input.assessment.kind === 'drifted'
            ? { head: input.assessment.head, clean: input.assessment.clean }
            : input.assessment.kind === 'adoptable_commit'
              ? { head: input.assessment.head }
              : input.assessment.kind === 'missing_worktree'
                ? { detail: sanitizeText(input.assessment.detail, 400) }
                : {}),
        }
      : null,
    workflow_scope_paths: input.workflowScopePaths,
    allowed_diagnostic_profiles: input.allowedProfiles,
    rescue_history: input.rescueHistory.slice(-5),
    stage_history: input.stages.slice(-8).map((s) => ({
      stage: s.stage,
      attempt: s.attempt,
      status: s.status,
      error: s.error === null ? null : sanitizeText(s.error, 400),
      output_commit: s.output_commit,
    })),
    delegation_policies: input.policies,
    observed_facts: input.observedFacts,
    project_memory: input.memory,
    request: {
      id: input.request.id,
      revision: input.request.revision,
      kind: input.request.kind,
      decision_key: input.request.decision_key,
      action_category: input.request.action_category,
      options: input.request.options,
      impact: input.request.impact,
    },
  })

  const sections: ContextSection[] = [
    section('role', supervisorInstruction(), 'fixed:managed/tianwen-supervisor-v1'),
    {
      ...section('facts', snapshot, `managed-supervisor:${input.task.id}/${input.request.id}`),
      source_kind: 'artifact',
    },
    section(
      'output',
      `只输出一个符合此 JSON Schema 的 JSON 对象：\n${JSON.stringify(MANAGED_SCHEMAS.tianwen_decision)}`,
      'fixed:managed/tianwen-output-v1',
    ),
  ]

  return {
    context_id: randomUUID(),
    recipe_id: 'managed-ticket/tianwen-supervisor',
    recipe_version: '1',
    sections,
    total_tokens: sections.reduce((sum, s) => sum + s.tokens, 0),
    dropped: [],
  }
}

async function moveWorkflowNodeAndSyncInTx(
  c: PoolClient,
  taskId: string,
  targetNodeStatus: 'READY' | 'WAITING_HUMAN' | 'CANCELLED' | 'FAILED',
  lastError: string | null,
  now: string,
): Promise<void> {
  const node = (
    await c.query<{ id: string; workflow_id: string; graph_version: number; status: string }>(
      `SELECT n.id, n.workflow_id, n.graph_version, n.status
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (node === undefined || ['ARCHIVED', 'CANCELLED'].includes(node.status)) return

  // managed_workflow_node_guard 规定 FAILED 节点只能先回到 READY，再落入目标非终态或终态
  if (node.status === 'FAILED' && targetNodeStatus !== 'READY') {
    await c.query(
      `UPDATE managed_workflow_node SET status='READY', last_error=NULL, updated_at=$2 WHERE id=$1`,
      [node.id, now],
    )
  }
  await c.query(
    `UPDATE managed_workflow_node
     SET status=$2, last_error=$3, updated_at=$4
     WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
    [node.id, targetNodeStatus, lastError, now],
  )

  if (targetNodeStatus === 'READY') {
    await syncWorkflowOnTaskResumeInTx(c, taskId, now)
    return
  }

  // 若当前节点已被安全隔离/终止或升级等人，检查同工作流是否还有独立可推进兄弟节点
  const wf = (
    await c.query<{ status: string; last_error: string | null }>(
      'SELECT status, last_error FROM managed_workflow WHERE id=$1',
      [node.workflow_id],
    )
  ).rows[0]
  if (wf === undefined) return
  if (targetNodeStatus === 'CANCELLED') {
    const siblings = (
      await c.query<{ status: string; ticket_task_id: string | null }>(
        `SELECT status, ticket_task_id FROM managed_workflow_node
         WHERE workflow_id=$1 AND graph_version=$2`,
        [node.workflow_id, node.graph_version],
      )
    ).rows
    const hasRunWork = siblings.some((s) =>
      ['PENDING', 'READY', 'RUNNING', 'WAITING_GATEWAY', 'PR_READY'].includes(s.status),
    )
    if (hasRunWork && wf.status === 'PAUSED' && !isManualPauseError(wf.last_error)) {
      await syncManagedWorkflowStatusInTx(c, node.workflow_id, 'READY', 'WorkflowRetry', {
        expectedFromStatuses: ['PAUSED'],
        lastError: null,
        clearLease: true,
        updatedAt: now,
      })
    }
    return
  }

  if (targetNodeStatus === 'WAITING_HUMAN') {
    await syncManagedWorkflowStatusInTx(
      c,
      node.workflow_id,
      'WAITING_HUMAN',
      'AggregateWaitingHuman',
      {
        expectedFromStatuses: ['READY', 'PAUSED', 'WAITING_GATEWAY'],
        ...(lastError === null ? {} : { lastError }),
        clearLease: true,
        updatedAt: now,
      },
    )
  }
}

async function escalateTaskForHumanInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly request: DecisionRequest
    readonly reason: string
    readonly operatorSummary: string
    readonly now: string
    readonly eventType: 'ManagedSupervisorProposalRejected' | 'ManagedSupervisorBudgetExhausted'
    readonly eventPayload: Record<string, unknown>
  },
): Promise<void> {
  const errSummary = `${input.operatorSummary}`.slice(0, 2000)
  if (task.status === 'PAUSED') {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'SupervisorNeedDecision')
  } else if (task.status === 'PR_CHECKS_FAILED') {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', 'NeedHuman')
  } else {
    assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
      allowSameNonTerminal: true,
    })
  }
  const nextGen = Number(task.control_generation) + 1
  await c.query(
    `UPDATE managed_ticket_task
     SET status='WAITING_HUMAN',
         pending_decision_id=$2,
         pending_decision_revision=$3,
         control_generation=$4,
         lease_token=NULL,
         lease_until=NULL,
         last_error=$5,
         updated_at=$6
     WHERE id=$1`,
    [task.id, input.request.id, input.request.revision, nextGen, errSummary, input.now],
  )
  await c.query(
    `UPDATE managed_decision_request SET status='WAITING_HUMAN', updated_at=$3
     WHERE id=$1 AND revision=$2 AND status IN ('OPEN','PROCESSING')`,
    [input.request.id, input.request.revision, input.now],
  )
  await moveWorkflowNodeAndSyncInTx(c, task.id, 'WAITING_HUMAN', errSummary, input.now)
  await ticketEvent(c, task.id, input.eventType, {
    requestId: input.request.id,
    revision: input.request.revision,
    reason: input.reason,
    operatorSummary: input.operatorSummary,
    controlGeneration: nextGen,
    ...input.eventPayload,
  })
}

async function handleSystemicAggregationIfNeeded(
  input: {
    readonly repoId: string
    readonly rootCauseCode: string
    readonly diagnosis: string
    readonly compatibleFixHint?: string
    readonly latestTaskId: string
    readonly runtimeVersion?: string
    readonly now: string
  },
  issueGateway: IssueGateway | undefined,
): Promise<number | null> {
  if (issueGateway?.createIssue === undefined) return null
  const binding = await getRepoBinding(input.repoId)
  if (binding === null) return null

  const fingerprint = sha256CanonicalJson({
    repo_id: input.repoId,
    root_cause_code: input.rootCauseCode,
  })
  const marker = `<!-- keel:systemic-root-cause:v1 fingerprint=${fingerprint} -->`

  const candidateTasks = await asRole('keel_control', async (c) => {
    const res = await c.query<{
      task_id: string
      ticket_title: string
      current_stage: string
      status: string
      last_error: string | null
      baseline_commit: string
    }>(
      `SELECT DISTINCT t.id AS task_id, t.ticket_title, t.current_stage, t.status, t.last_error, t.baseline_commit
       FROM managed_ticket_task t
       JOIN managed_ticket_event e ON e.task_id = t.id
       WHERE t.repo_id = $1
         AND t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
         AND e.type = 'ManagedSupervisorDiagnosed'
         AND e.payload->>'rootCauseCode' = $2
         AND e.payload->>'systemic' = 'true'
       ORDER BY t.id ASC`,
      [input.repoId, input.rootCauseCode],
    )
    return res.rows
  })

  if (candidateTasks.length < 2) return null

  // 预算与并发限制：每仓库同时等待的开放系统修复单不超过上限
  const existingLocal = await asRole('keel_control', async (c) => {
    const linked = (
      await c.query<{ issue_number: number }>(
        `SELECT (e.payload->>'issueNumber')::int AS issue_number
         FROM managed_ticket_event e
         JOIN managed_ticket_task t ON t.id = e.task_id
         WHERE t.repo_id=$1
           AND e.type='ManagedSupervisorSystemicIssueLinked'
           AND e.payload->>'fingerprint'=$2
         ORDER BY e.seq DESC LIMIT 1`,
        [input.repoId, fingerprint],
      )
    ).rows[0]
    const openCount =
      (
        await c.query<{ cnt: number }>(
          `SELECT count(DISTINCT split_part(last_error, ':', 2))::int AS cnt
         FROM managed_ticket_task
         WHERE repo_id=$1 AND status='PAUSED' AND last_error LIKE 'SYSTEMIC_ISSUE_WAIT:#%'`,
          [input.repoId],
        )
      ).rows[0]?.cnt ?? 0
    return { issueNumber: linked?.issue_number ?? null, openCount }
  })

  let targetIssueNumber = existingLocal.issueNumber

  if (targetIssueNumber !== null && issueGateway.getIssue !== undefined) {
    const currentRemote = await issueGateway.getIssue(binding.remote_url, targetIssueNumber)
    if (currentRemote.ok && currentRemote.value.state === 'closed') {
      targetIssueNumber = null
    }
  }

  if (targetIssueNumber === null && issueGateway.findOpenIssueByMarker !== undefined) {
    const remoteExisting = await issueGateway.findOpenIssueByMarker(binding.remote_url, marker)
    if (remoteExisting.ok && remoteExisting.value !== null) {
      targetIssueNumber = remoteExisting.value.number
    }
  }

  let issueTitle = `[${candidateTasks.length >= 3 ? 'P0' : 'P1'}] 系统性根因修复：${sanitizeText(input.rootCauseCode, 80)}`
  if (targetIssueNumber === null) {
    if (existingLocal.openCount >= MAX_OPEN_SYSTEMIC_ISSUES_PER_REPO) {
      return null
    }
    const taskLines = candidateTasks
      .slice(0, 10)
      .map(
        (t) =>
          `- 任务 \`${t.task_id}\`（阶段 \`${t.current_stage}\` / 状态 \`${t.status}\`）：${sanitizeText(t.last_error ?? '无摘要', 160)}`,
      )
      .join('\n')
    const body = [
      '## 系统性故障汇总（由天问自治监督器受控聚合生成）',
      '',
      `- 根因标识：\`${input.rootCauseCode}\``,
      `- 影响任务数：${candidateTasks.length}`,
      `- 诊断摘要：${sanitizeText(input.diagnosis, 800)}`,
      ...(input.compatibleFixHint
        ? [`- 兼容与验证建议：${sanitizeText(input.compatibleFixHint, 300)}`]
        : []),
      '',
      '### 受影响任务（已脱敏）',
      taskLines,
      '',
      '### 恢复机制',
      '修复按正常研发与 CI 门禁合入后，控制面将自动对账该 Issue 关闭状态及兼容版本，并恢复上述受影响任务继续推进（其余独立任务不受阻塞）。',
      '',
      marker,
    ].join('\n')

    const created = await issueGateway.createIssue(binding.remote_url, {
      title: issueTitle,
      body,
      labels: ['keel-systemic-fix'],
    })
    if (!created.ok) return null
    targetIssueNumber = created.value.number
    issueTitle = created.value.title
  }

  const issueNum = targetIssueNumber
  await asRole('keel_control', async (c) => {
    for (const item of candidateTasks) {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, item.task_id)
      if (!wfLock.ok) continue
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [item.task_id],
        )
      ).rows[0]
      if (locked === undefined) continue
      if (['DONE', 'MERGED', 'FAILED', 'CANCELLED'].includes(locked.status)) continue
      if (parseSystemicWaitIssueNumber(locked.last_error) === issueNum) continue

      await blockPendingActionsInTx(
        c,
        locked.id,
        `挂载系统级修复单 #${issueNum}（${input.rootCauseCode}）`,
        input.now,
      ).catch(() => undefined)

      if (locked.status !== 'PAUSED') {
        assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
      }
      const nextGen = Number(locked.control_generation) + 1
      const waitMeta: SystemicWaitMetadata = {
        issue_number: issueNum,
        issue_title: issueTitle,
        fingerprint,
        root_cause_code: input.rootCauseCode,
        ...(input.compatibleFixHint?.startsWith('runtime:')
          ? { compatible_runtime_version: input.compatibleFixHint.slice('runtime:'.length).trim() }
          : input.runtimeVersion !== undefined
            ? { compatible_runtime_version: input.runtimeVersion }
            : {}),
        baseline_commit: locked.baseline_commit,
        linked_at: input.now,
      }
      const nextHandoff = mergeSupervisionHandoffJson(locked.handoff, {
        systemicWait: waitMeta,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             pending_decision_id=NULL,
             pending_decision_revision=NULL,
             control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=$3,
             handoff=$4::jsonb,
             updated_at=$5
         WHERE id=$1`,
        [
          locked.id,
          nextGen,
          `${SYSTEMIC_WAIT_PREFIX}${issueNum} (${input.rootCauseCode})`,
          nextHandoff,
          input.now,
        ],
      )
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [locked.id, input.now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicIssueLinked', {
        issueNumber: issueNum,
        fingerprint,
        rootCauseCode: input.rootCauseCode,
        affectedTaskCount: candidateTasks.length,
        controlGeneration: nextGen,
      })

      // 确保父工作流在孤立或独立兄弟任务之间不被意外死锁
      const node = await workflowNodeForTicketInTx(c, locked.id)
      if (node !== null) {
        await workflowEvent(c, node.workflow_id, 'ManagedWorkflowSystemicIssueLinked', {
          issueNumber: issueNum,
          rootCauseCode: input.rootCauseCode,
          taskId: locked.id,
        })
      }
    }
  })

  return issueNum
}

export async function tickTianwenSupervisor(
  deps: TianwenSupervisorDeps,
  options: TianwenSupervisorOptions = {},
): Promise<Result<TianwenSupervisorTickResult | null>> {
  const nowFn = deps.now ?? (() => new Date().toISOString())

  // Step A: 系统级修复单已关闭的兼容对账恢复
  const systemicReconciled = await reconcileSystemicIssueWaits(deps, options)
  if (systemicReconciled !== null) return ok(systemicReconciled)

  // Step B: 扫描非正常推进/非人工暂停/无活跃 DecisionRequest 的异常任务
  const candidates = await asRole('keel_control', (c) => selectAnomalyCandidates(c, options))
  if (candidates.length === 0) return ok(null)

  for (const candidate of candidates) {
    const faultFingerprint = sha256CanonicalJson({
      repo_id: candidate.task.repo_id,
      anomaly: candidate.anomaly,
      stage: candidate.task.current_stage,
      error: normalizedErrorCode(candidate.task.last_error),
      worktree_kind: candidate.assessment?.kind ?? null,
    })

    // Step C: 先尝试零 LLM 开销的确定性恢复
    const deterministic = await tryDeterministicRecovery(candidate, faultFingerprint, deps)
    if (deterministic !== null) return ok(deterministic)

    // 没有注入 decide 执行器时，跳过需要 LLM 监督诊断的候选项
    if (deps.decide === undefined) continue

    const prepTime = nowFn()
    const attemptId = randomUUID()
    const allowedProfiles = deps.allowedProfiles ?? []

    // Step D: Phase 1 事务——追踪上次救援结果、检查预算、创建幂等 DecisionRequest 并获取短租约
    const prepared = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, candidate.task.id)
      if (!wfLock.ok) return { kind: 'skip' as const }

      const task = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [candidate.task.id],
        )
      ).rows[0]
      if (task === undefined) return { kind: 'skip' as const }
      if (['DONE', 'MERGED', 'FAILED', 'CANCELLED'].includes(task.status)) {
        return { kind: 'skip' as const }
      }
      if (
        task.lease_token !== null &&
        task.lease_until !== null &&
        Date.parse(task.lease_until) > Date.parse(prepTime)
      ) {
        return { kind: 'skip' as const }
      }
      if (task.pending_decision_id !== null && task.pending_decision_revision !== null) {
        const activeReq = await getDecisionRequest(
          task.pending_decision_id,
          task.pending_decision_revision,
          c,
        )
        if (
          activeReq !== null &&
          ['OPEN', 'PROCESSING', 'WAITING_HUMAN'].includes(activeReq.status)
        ) {
          return { kind: 'skip' as const }
        }
      }

      const currentProgress = await computeProgressSnapshot(c, task)
      const supervision = readSupervisionState(task.handoff)
      let history: RescueHistoryEntry[] = [...(supervision.rescue_history ?? [])]
      let activeRescue = supervision.active_rescue

      if (activeRescue !== undefined) {
        const effective = hasProgressAdvanced(activeRescue, currentProgress)
        const tracked: RescueHistoryEntry = {
          request_id: activeRescue.request_id,
          fault_fingerprint: activeRescue.fault_fingerprint,
          progress_fingerprint: activeRescue.progress_fingerprint,
          action: activeRescue.action,
          effective,
          tracked_at: prepTime,
        }
        history = [...history, tracked].slice(-16)
        activeRescue = undefined
        await ticketEvent(c, task.id, 'ManagedSupervisorOutcomeTracked', {
          requestId: tracked.request_id,
          faultFingerprint: tracked.fault_fingerprint,
          action: tracked.action,
          effective,
          currentProgressFingerprint: currentProgress.progress_fingerprint,
        })
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = $2::jsonb,
           updated_at = $3
           WHERE id = $1`,
          [
            task.id,
            mergeSupervisionHandoffJson(task.handoff, {
              clearActiveRescue: true,
              rescueHistory: history,
            }),
            prepTime,
          ],
        )
      }

      // 清理任何尚未被 task.pending_decision_id 引用的陈旧活跃请求，确保本次诊断可 cleanly 重开新请求
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2
         WHERE managed_ticket_task_id=$1
           AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        [task.id, prepTime],
      )

      const attemptsForFingerprint = history.filter(
        (entry) => entry.fault_fingerprint === faultFingerprint,
      ).length
      const totalAttempts = history.length

      // 超出故障指纹或任务级救援上限：绝不形成循环，明确升级人工等待操作员处置
      if (
        attemptsForFingerprint >= MAX_SUPERVISOR_RESCUES_PER_FINGERPRINT ||
        totalAttempts >= MAX_SUPERVISOR_RESCUES_PER_TASK
      ) {
        const exhaustionReq = await openDecisionRequestForTicket(
          {
            task_id: task.id,
            repo_id: task.repo_id,
            stage: task.current_stage,
            attempt: Math.max(1, task.attempts),
            decision_key: `${SUPERVISOR_DECISION_KEY}.exhausted.${faultFingerprint.slice(0, 12)}`,
            kind: 'recovery',
            question: `天问监督已尝试 ${totalAttempts} 次救援（同故障指纹 ${attemptsForFingerprint} 次）仍未突破当前停滞（${sanitizeText(task.last_error ?? candidate.anomaly, 200)}），请人工拍板。`,
            options: ['确认已手工处理现场并继续执行', '停止并取消当前任务'],
            action_category: SUPERVISOR_ACTION_CATEGORY,
            impact: {
              environment: 'local',
              reversibility: 'partially_reversible',
              affected_resources: [`supervisor:task:${task.id}`],
            },
            workflow_digest: task.package_digest,
            initial_status: 'WAITING_HUMAN',
          },
          prepTime,
          c,
        )
        if (!exhaustionReq.ok) return { kind: 'error' as const, error: exhaustionReq.error }
        await escalateTaskForHumanInTx(c, task, {
          request: exhaustionReq.value,
          reason: 'supervisor_rescue_budget_exhausted',
          operatorSummary: `监督救援次数已达上限（共 ${totalAttempts} 次），请手工检查后决定继续或取消。`,
          now: prepTime,
          eventType: 'ManagedSupervisorBudgetExhausted',
          eventPayload: {
            faultFingerprint,
            attemptsForFingerprint,
            totalAttempts,
          },
        })
        return {
          kind: 'budget_exhausted' as const,
          request: exhaustionReq.value,
        }
      }

      let currentStatus = task.status
      if (currentStatus === 'RUNNING') {
        assertManagedTicketStatusTransition(currentStatus, 'PAUSED', 'PauseTicket')
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [task.id, prepTime],
        )
        await ticketEvent(c, task.id, 'ManagedTicketLeaseExpired', {
          previousToken: task.lease_token,
          source: 'tianwen_supervisor',
        })
        currentStatus = 'PAUSED'
      }

      const opened = await openDecisionRequestForTicket(
        {
          task_id: task.id,
          repo_id: task.repo_id,
          stage: task.current_stage,
          attempt: Number(task.control_generation) * 100 + totalAttempts + 1,
          decision_key: `${SUPERVISOR_DECISION_KEY}.g${task.control_generation}`,
          kind: 'recovery',
          question: sanitizeText(
            `任务在阶段 ${task.current_stage} 遇到异常（${candidate.anomaly}：${task.last_error ?? '无明确错误信息'}）。请结合证据、工作区评估与项目委托策略决定最安全的恢复方式。`,
            12000,
          ),
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          action_category: SUPERVISOR_ACTION_CATEGORY,
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${task.id}`],
          },
          workflow_digest: task.package_digest,
          initial_status: 'PROCESSING',
        },
        prepTime,
        c,
      )
      if (!opened.ok) return { kind: 'error' as const, error: opened.error }

      if (currentStatus !== 'WAITING_HUMAN') {
        assertManagedTicketStatusTransition(
          currentStatus,
          'WAITING_HUMAN',
          currentStatus === 'PAUSED' ? 'SupervisorNeedDecision' : 'NeedHuman',
        )
      }
      const nextGen = Number(task.control_generation) + 1
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN',
             pending_decision_id=$2,
             pending_decision_revision=$3,
             control_generation=$4,
             lease_token=$5,
             lease_until=clock_timestamp() + interval '180 seconds',
             updated_at=$6
         WHERE id=$1`,
        [task.id, opened.value.id, opened.value.revision, nextGen, attemptId, prepTime],
      )

      const pkgRow = (
        await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [
          task.package_digest,
        ])
      ).rows[0]
      const pkgParsed = validateTicketPackage(pkgRow?.body)
      if (!pkgParsed.ok) return { kind: 'error' as const, error: pkgParsed.error }

      const stages = await listManagedTicketStages(task.id)
      const policies = await listDelegationPoliciesInTx(c, task.repo_id)
      const observedFacts = await readTaskObservedFacts(c, task.id, task.repo_id)
      const workflowNode = await workflowNodeForTicketInTx(c, task.id)
      const memory = await retrieveActiveProjectDecisionsInTx(c, {
        project_id: task.repo_id,
        query: [task.last_error ?? candidate.anomaly, task.current_stage, task.ticket_title].join(
          '\n',
        ),
        decision_key: SUPERVISOR_DECISION_KEY,
        kind: 'recovery',
        action_category: SUPERVISOR_ACTION_CATEGORY,
        impact: {
          environment: 'local',
          reversibility: 'partially_reversible',
          affected_resources: [`supervisor:task:${task.id}`],
        },
        budget_entries: 8,
        budget_tokens: 4000,
      })
      if (!memory.ok) return { kind: 'error' as const, error: memory.error }

      const context = buildSanitizedDiagnosisContext({
        task,
        ticketPackage: pkgParsed.value.package,
        anomaly: candidate.anomaly,
        assessment: candidate.assessment,
        stages,
        workflowScopePaths: workflowNode?.workflow_scope_paths ?? null,
        policies,
        observedFacts,
        memory: memory.value,
        rescueHistory: history,
        allowedProfiles,
        request: opened.value,
      })
      if (context.total_tokens > 60000) {
        return {
          kind: 'error' as const,
          error: makeError('CONTEXT_BUDGET_EXCEEDED', '天问监督上下文超预算'),
        }
      }

      await ticketEvent(c, task.id, 'ManagedSupervisorStarted', {
        anomaly: candidate.anomaly,
        faultFingerprint,
        progressFingerprint: currentProgress.progress_fingerprint,
        requestId: opened.value.id,
        revision: opened.value.revision,
        attemptId,
        controlGeneration: nextGen,
      })

      return {
        kind: 'ready' as const,
        task,
        request: opened.value,
        controlGeneration: nextGen,
        currentProgress,
        context,
      }
    })

    if (prepared.kind === 'skip') continue
    if (prepared.kind === 'error') return err(prepared.error)
    if (prepared.kind === 'budget_exhausted') {
      return ok({
        kind: 'budget_exhausted',
        taskId: candidate.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        status: 'WAITING_HUMAN',
        detail: '监督救援次数已达任务/故障指纹上限，已升级人工处理',
      })
    }

    // Step E: Execution Plane 调用天问产出结构化诊断与修复提案（零控制面写权限）
    let decideOutcome: Awaited<ReturnType<ManagedTicketDecisionRunner>>
    try {
      decideOutcome = await deps.decide({
        attempt_id: attemptId,
        task_id: prepared.task.id,
        repo_id: prepared.task.repo_id,
        workspace_path: prepared.task.worktree_path,
        context: prepared.context,
      })
    } catch (error) {
      decideOutcome = {
        ok: false,
        error: makeError(
          'HARNESS_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        ),
        usage: ZERO_USAGE,
      }
    }

    const settleTime = nowFn()

    if (!decideOutcome.ok) {
      await asRole('keel_control', async (c) => {
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
            [prepared.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.lease_token !== attemptId) return
        await escalateDecisionRequestInTx(
          c,
          prepared.request.id,
          prepared.request.revision,
          `天问监督不可用：${decideOutcome.error.detail}`,
          settleTime,
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET lease_token=NULL, lease_until=NULL, updated_at=$2
           WHERE id=$1 AND lease_token=$3`,
          [locked.id, settleTime, attemptId],
        )
        await moveWorkflowNodeAndSyncInTx(
          c,
          locked.id,
          'WAITING_HUMAN',
          decideOutcome.error.detail,
          settleTime,
        )
        await ticketEvent(c, locked.id, 'ManagedTicketTianwenUnavailable', {
          requestId: prepared.request.id,
          requestRevision: prepared.request.revision,
          reason: decideOutcome.error.detail,
          source: 'supervisor',
        })
      })
      return ok({
        kind: 'escalated',
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        status: 'WAITING_HUMAN',
        detail: `天问监督执行不可用，已安全停留在 WAITING_HUMAN：${decideOutcome.error.detail}`,
      })
    }

    const decisionChecked = validateTianwenDecision(decideOutcome.value.output)
    if (!decisionChecked.ok) {
      await asRole('keel_control', async (c) => {
        const locked = (
          await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
            [prepared.task.id],
          )
        ).rows[0]
        if (locked === undefined || locked.lease_token !== attemptId) return
        const resolved = await escalateDecisionRequestInTx(
          c,
          prepared.request.id,
          prepared.request.revision,
          `天问监督提案未通过 schema 校验：${decisionChecked.error.detail}`,
          settleTime,
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET lease_token=NULL, lease_until=NULL, updated_at=$2
           WHERE id=$1 AND lease_token=$3`,
          [locked.id, settleTime, attemptId],
        )
        await moveWorkflowNodeAndSyncInTx(
          c,
          locked.id,
          'WAITING_HUMAN',
          decisionChecked.error.detail,
          settleTime,
        )
        await ticketEvent(c, locked.id, 'ManagedSupervisorProposalRejected', {
          requestId: prepared.request.id,
          revision: prepared.request.revision,
          reason: decisionChecked.error.detail,
          escalated: resolved.ok,
        })
      })
      return ok({
        kind: 'rejected',
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        status: 'WAITING_HUMAN',
        detail: `提案未通过结构化校验，已拒绝并升级人工：${decisionChecked.error.detail}`,
      })
    }

    const decision = decisionChecked.value
    const plan = decision.supervision_plan

    // Step F: Phase 3 Control Plane 校验并执行
    const settled = await asRole('keel_control', async (c) => {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, prepared.task.id)
      if (!wfLock.ok) {
        return {
          kind: 'rejected' as const,
          status: prepared.task.status,
          detail: wfLock.error.detail,
        }
      }
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [prepared.task.id],
        )
      ).rows[0]
      if (
        locked === undefined ||
        locked.status !== 'WAITING_HUMAN' ||
        locked.pending_decision_id !== prepared.request.id ||
        locked.pending_decision_revision !== prepared.request.revision ||
        locked.lease_token !== attemptId ||
        Number(locked.control_generation) !== prepared.controlGeneration
      ) {
        return {
          kind: 'rejected' as const,
          status: locked?.status ?? 'UNKNOWN',
          detail: '陈旧或并发失效提案：任务状态、控制代次或租约已变化，拒绝接纳',
        }
      }

      const currentReq = await getDecisionRequest(prepared.request.id, prepared.request.revision, c)
      if (currentReq === null || currentReq.status !== 'PROCESSING') {
        return {
          kind: 'rejected' as const,
          status: locked.status,
          detail: 'decision request 当前不处于可接纳状态，拒绝陈旧提案',
        }
      }

      // 构建不可伪造的 TianwenProposal（Control Plane 绑定持久化请求 ID 与 digest）
      const proposal: TianwenProposal = {
        schema_version: '1.0',
        request_id: currentReq.id,
        request_revision: currentReq.revision,
        input_digest: currentReq.input_digest,
        recommendation: decision.recommendation,
        ...(decision.answer_option_id === undefined
          ? {}
          : { answer_option_id: decision.answer_option_id }),
        ...(decision.operator_summary === undefined
          ? {}
          : { operator_summary: decision.operator_summary }),
        rationale: decision.rationale,
        claimed_evidence_grade: 'E0',
        basis_refs: decision.basis_refs,
        observed_fact_refs: decision.observed_fact_refs ?? [],
        assumptions: decision.assumptions,
        alternatives: decision.alternatives,
        unresolved_conflicts: decision.unresolved_conflicts,
        missing_authority: decision.missing_authority,
        ...(decision.validation_plan === undefined
          ? {}
          : { validation_plan: decision.validation_plan }),
        ...(decision.rollback_plan === undefined ? {} : { rollback_plan: decision.rollback_plan }),
        ...(decision.supervision_plan === undefined
          ? {}
          : { supervision_plan: decision.supervision_plan }),
      }

      const submitted = await submitTianwenProposalInTx(
        c,
        currentReq.id,
        currentReq.revision,
        proposal,
        settleTime,
      )
      if (!submitted.ok) {
        return {
          kind: 'rejected' as const,
          status: locked.status,
          detail: `天问提案入库被拒：${submitted.error.detail}`,
        }
      }

      // 若 rework 需要且策略上限允许 +1 次阶段额度，在 savepoint 内临时提供 1 次额度，若接纳被拒立即回滚
      let grantedAttemptWithinPolicy = false
      const policies = await listDelegationPoliciesInTx(c, locked.repo_id)
      const supervisorRuleMaxAttempts = policies
        .filter((p) => p.revoked_at === undefined && p.superseded_by === undefined)
        .flatMap((p) => p.rules)
        .filter((r) => r.actions.includes(SUPERVISOR_ACTION_CATEGORY) && r.mode === 'delegated')
        .reduce<number>((max, r) => Math.max(max, r.budget_limits.max_attempts ?? 0), 0)

      await c.query('SAVEPOINT keel_supervisor_before_accept')
      if (
        plan !== undefined &&
        plan.recommended_action === 'rework' &&
        (plan.rescue_budget.max_extra_stage_attempts ?? 0) > 0 &&
        locked.attempts >= locked.max_attempts &&
        supervisorRuleMaxAttempts >= locked.attempts + 1
      ) {
        await c.query(`UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1`, [
          locked.id,
          locked.attempts + 1,
        ])
        grantedAttemptWithinPolicy = true
      }

      const resolved = await resolveTianwenProposalInTx(
        c,
        currentReq.id,
        currentReq.revision,
        submitted.value,
        randomUUID(),
        settleTime,
      )
      if (!resolved.ok || resolved.value.disposition !== 'delegated') {
        if (grantedAttemptWithinPolicy) {
          await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        }
        const reason = !resolved.ok ? resolved.error.detail : resolved.value.rationale
        if (!resolved.ok) {
          await escalateDecisionRequestInTx(
            c,
            currentReq.id,
            currentReq.revision,
            reason,
            settleTime,
          )
        }
        await c.query(
          `UPDATE managed_ticket_task SET lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
          [locked.id, settleTime],
        )
        await moveWorkflowNodeAndSyncInTx(c, locked.id, 'WAITING_HUMAN', reason, settleTime)
        await ticketEvent(c, locked.id, 'ManagedTicketDecisionEscalated', {
          requestId: currentReq.id,
          requestRevision: currentReq.revision,
          proposal,
          resolution: resolved.ok ? resolved.value : null,
          reason,
          source: 'supervisor',
        })
        return {
          kind: (resolved.ok && resolved.value.disposition === 'denied'
            ? 'rejected'
            : 'escalated') as 'rejected' | 'escalated',
          status: 'WAITING_HUMAN',
          detail: reason,
        }
      }

      const resolution: DecisionResolution = resolved.value
      const selectedOption = currentReq.options.find(
        (opt) => opt.id === resolution.answer_option_id,
      )

      if (plan === undefined) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const reason = '监督提案缺少结构化 supervision_plan，拒绝自动执行并升级人工'
        await escalateTaskForHumanInTx(c, locked, {
          request: await (async () => {
            const r = await escalateDecisionRequestInTx(
              c,
              currentReq.id,
              currentReq.revision,
              reason,
              settleTime,
            )
            return (
              (await getDecisionRequest(
                currentReq.id,
                r.ok ? currentReq.revision : currentReq.revision,
                c,
              )) ?? currentReq
            )
          })(),
          reason: 'missing_supervision_plan',
          operatorSummary: decision.operator_summary ?? reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: {},
        })
        return { kind: 'rejected' as const, status: 'WAITING_HUMAN', detail: reason }
      }

      const expectedOption = optionForAction(currentReq, plan.recommended_action)
      if (expectedOption === undefined || selectedOption?.id !== expectedOption.id) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const reason = `supervision_plan.recommended_action=${plan.recommended_action} 与所选答案选项不一致`
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'action_option_mismatch',
          operatorSummary: reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: { recommendedAction: plan.recommended_action },
        })
        return { kind: 'rejected' as const, status: 'WAITING_HUMAN', detail: reason }
      }

      await ticketEvent(c, locked.id, 'ManagedSupervisorDiagnosed', {
        requestId: currentReq.id,
        revision: currentReq.revision,
        faultClass: plan.fault_class,
        rootCauseCode: plan.root_cause_code,
        recommendedAction: plan.recommended_action,
        systemic: plan.systemic === true,
        faultFingerprint,
      })

      if (
        plan.fault_class === 'business_or_redline_stop' ||
        plan.recommended_action === 'escalate_human'
      ) {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        const operatorSummary = decision.operator_summary ?? sanitizeText(plan.diagnosis, 380)
        await escalateDecisionRequestInTx(
          c,
          currentReq.id,
          currentReq.revision,
          operatorSummary,
          settleTime,
        )
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'supervisor_escalated_human',
          operatorSummary,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: { faultClass: plan.fault_class, escalatedByProposal: true },
        })
        return {
          kind: 'escalated' as const,
          status: 'WAITING_HUMAN',
          action: 'escalate_human',
          detail: operatorSummary,
          plan,
        }
      }

      // 执行 Control 侧校验后按推荐动作分发到既有受控恢复原语
      const nextGen = Number(locked.control_generation) + 1
      const activeRescueRecord: ActiveRescueSnapshot = {
        request_id: currentReq.id,
        fault_fingerprint: faultFingerprint,
        progress_fingerprint: prepared.currentProgress.progress_fingerprint,
        stage: prepared.currentProgress.stage,
        output_commit: prepared.currentProgress.output_commit,
        stage_run_count: prepared.currentProgress.stage_run_count,
        check_attempts: prepared.currentProgress.check_attempts,
        action: plan.recommended_action,
        started_at: settleTime,
      }

      const rejectActionWithAudit = async (reason: string) => {
        await c.query('ROLLBACK TO SAVEPOINT keel_supervisor_before_accept')
        await escalateDecisionRequestInTx(c, currentReq.id, currentReq.revision, reason, settleTime)
        await escalateTaskForHumanInTx(c, locked, {
          request: currentReq,
          reason: 'control_precondition_rejected',
          operatorSummary: reason,
          now: settleTime,
          eventType: 'ManagedSupervisorProposalRejected',
          eventPayload: {
            rejectedAction: plan.recommended_action,
            rootCauseCode: plan.root_cause_code,
          },
        })
        return {
          kind: 'rejected' as const,
          status: 'WAITING_HUMAN',
          action: plan.recommended_action,
          detail: reason,
        }
      }

      switch (plan.recommended_action) {
        case 'reobserve_checks': {
          const target = (
            await c.query<{ id: string; deadline_at: string; created_at: string }>(
              `SELECT id, deadline_at, created_at FROM managed_check_target
               WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
              [locked.id],
            )
          ).rows[0]
          if (target === undefined) {
            return rejectActionWithAudit('当前任务没有绑定的 managed_check_target，无法重观测')
          }
          await c.query(
            `UPDATE managed_check_target
             SET status='CHECKING', next_attempt_at=$2,
                 reobserve_deadline_at=($2::timestamptz + ($3::timestamptz - $4::timestamptz)),
                 updated_at=$2
             WHERE id=$1`,
            [target.id, settleTime, target.deadline_at, target.created_at],
          )
          assertManagedTicketStatusTransition(locked.status, 'CHECKING', 'SupervisorReobserve')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='CHECKING', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, { activeRescue: activeRescueRecord }),
              settleTime,
            ],
          )
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'reobserve_checks',
            targetId: target.id,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'CHECKING',
            action: 'reobserve_checks',
            detail: '已授权重新观测 PR required checks',
            plan,
          }
        }

        case 'reverify': {
          await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor reverify', [
            'verify',
            'review',
            'land',
          ])
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='verify', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'reverify',
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'reverify',
            detail: '已授权失效旧门禁证据并回到 verify 重验',
            plan,
          }
        }

        case 'rework': {
          await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor rework', [
            'verify',
            'review',
            'land',
          ])
          const guidance = {
            fault_class: plan.fault_class,
            root_cause_code: plan.root_cause_code,
            diagnosis: sanitizeText(plan.diagnosis, 1500),
            guidance: sanitizeText(plan.guidance ?? plan.expected_effect, 1500),
            rollback_method: sanitizeText(plan.rollback_method, 500),
            recorded_at: settleTime,
          }
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='execute', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                supervisorGuidance: guidance,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'rework',
            requestId: currentReq.id,
            controlGeneration: nextGen,
            grantedExtraAttempt: grantedAttemptWithinPolicy,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'rework',
            detail: '天问诊断指导已写入 handoff，任务恢复 READY/execute 返工修复',
            plan,
          }
        }

        case 'adopt_commit': {
          const adopted = await adoptManagedTicketCommitInTx(c, locked, settleTime)
          if (!adopted.ok) {
            return rejectActionWithAudit(`adopt_commit 前置校验失败：${adopted.error.detail}`)
          }
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='verify', attempts=GREATEST(attempts,$2),
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$3, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$4::jsonb,
                 updated_at=$5
             WHERE id=$1`,
            [
              locked.id,
              adopted.value.attempt,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'adopt_commit',
            adoptedCommit: adopted.value.commit,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'adopt_commit',
            detail: `已校验并采纳成品提交 ${adopted.value.commit}，进入 verify`,
            plan,
          }
        }

        case 'reset_worktree': {
          const assessment = await assessTicketResumeWorktree(c, locked)
          if (assessment.kind === 'missing_worktree') {
            return rejectActionWithAudit(`reset_worktree 失败：${assessment.detail}`)
          }
          let backupRef: string | undefined
          if (assessment.kind !== 'clean') {
            const cleaned = await snapshotAndResetWorktree(
              locked.worktree_path,
              assessment.expectedInput,
              locked.id,
              settleTime,
            )
            if (!cleaned.ok) {
              return rejectActionWithAudit(`reset_worktree 备份重置失败：${cleaned.error.detail}`)
            }
            backupRef = cleaned.value.backupRef
            await ticketEvent(c, locked.id, 'ManagedTicketWorktreeCleaned', {
              ...cleaned.value,
              reason: 'supervisor_reset_worktree',
            })
          }
          await invalidateNodeEvidenceIfBound(c, locked.id, 'supervisor reset_worktree', [
            'execute',
            'verify',
            'review',
            'land',
          ])
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', current_stage='execute',
                 pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'reset_worktree',
            ...(backupRef === undefined ? {} : { backupRef }),
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'reset_worktree',
            detail:
              backupRef === undefined
                ? '工作区已干净并重置为 READY/execute'
                : `已备份漂移现场至 ${backupRef} 并重置恢复为 READY/execute`,
            plan,
          }
        }

        case 'expand_scope': {
          const rawPaths = plan.expand_scope_paths ?? []
          const normalized = normalizedScopePaths(rawPaths)
          if (!normalized.ok || normalized.value.length === 0) {
            return rejectActionWithAudit('expand_scope 缺少合法的 expand_scope_paths')
          }
          const binding = await getRepoBinding(locked.repo_id)
          const protectedList =
            binding === null
              ? []
              : [
                  ...effectiveProtectedPaths(binding.protected_paths),
                  ...(binding.autonomy_preset === 'high_autonomy'
                    ? HIGH_AUTONOMY_SENSITIVE_CODE_PATHS
                    : []),
                ]
          const hitSensitive = normalized.value.filter((p) =>
            protectedList.some((pattern) => matchesProtectedPath(p, pattern)),
          )
          if (hitSensitive.length > 0) {
            return rejectActionWithAudit(
              `expand_scope 路径命中保护/敏感路径 [${hitSensitive.join(', ')}]，禁止自动扩圈`,
            )
          }
          const expanded = await expandManagedTicketScopeInTx(
            c,
            locked,
            normalized.value,
            nextGen,
            { autoExpanded: true, reason: 'supervisor_expand_scope' },
          )
          if (!expanded.ok) {
            return rejectActionWithAudit(`expand_scope 越界被拒：${expanded.error.detail}`)
          }
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'expand_scope',
            expandedPaths: expanded.value.addedPaths,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'expand_scope',
            detail: `已在工作流总 scope 内扩展 [${expanded.value.nextScopePaths.join(', ')}] 并恢复 READY`,
            plan,
          }
        }

        case 'switch_diagnostic_profile': {
          const targetProfile = plan.diagnostic_profile?.trim() ?? ''
          if (targetProfile === '' || !allowedProfiles.includes(targetProfile)) {
            return rejectActionWithAudit(
              `诊断模型 profile '${targetProfile}' 不在已授权白名单 [${allowedProfiles.join(', ')}] 内`,
            )
          }
          assertManagedTicketStatusTransition(locked.status, 'READY', 'DecisionAccepted')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$2, lease_token=NULL, lease_until=NULL, last_error=NULL,
                 handoff=$3::jsonb,
                 updated_at=$4
             WHERE id=$1`,
            [
              locked.id,
              nextGen,
              mergeSupervisionHandoffJson(locked.handoff, {
                clearInfraBackoff: true,
                diagnosticProfileOverride: targetProfile,
                activeRescue: activeRescueRecord,
              }),
              settleTime,
            ],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, 'READY', null, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: 'switch_diagnostic_profile',
            diagnosticProfile: targetProfile,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: 'READY',
            action: 'switch_diagnostic_profile',
            detail: `已切换到授权诊断 profile=${targetProfile} 并恢复 READY`,
            plan,
          }
        }

        case 'isolate_cancel':
        case 'terminate_failed': {
          const targetStatus = plan.recommended_action === 'isolate_cancel' ? 'CANCELLED' : 'FAILED'
          await blockPendingActionsInTx(
            c,
            locked.id,
            `天问监督${targetStatus === 'CANCELLED' ? '隔离取消' : '安全终结'}：${plan.root_cause_code}`,
            settleTime,
          ).catch(() => undefined)
          assertManagedTicketStatusTransition(
            locked.status,
            targetStatus,
            targetStatus === 'CANCELLED' ? 'CancelTicket' : 'SupervisorFailTicket',
          )
          const terminalError = sanitizeText(
            `${targetStatus === 'CANCELLED' ? 'SUPERVISOR_ISOLATED' : 'SUPERVISOR_TERMINATED'}: ${plan.diagnosis}`,
            1500,
          )
          await c.query(
            `UPDATE managed_ticket_task
             SET status=$2, pending_decision_id=NULL, pending_decision_revision=NULL,
                 control_generation=$3, lease_token=NULL, lease_until=NULL, last_error=$4, updated_at=$5
             WHERE id=$1`,
            [locked.id, targetStatus, nextGen, terminalError, settleTime],
          )
          await moveWorkflowNodeAndSyncInTx(c, locked.id, targetStatus, terminalError, settleTime)
          await ticketEvent(c, locked.id, 'ManagedSupervisorActionExecuted', {
            action: plan.recommended_action,
            terminalStatus: targetStatus,
            requestId: currentReq.id,
            controlGeneration: nextGen,
          })
          return {
            kind: 'rescued' as const,
            status: targetStatus,
            action: plan.recommended_action,
            detail: `已安全隔离/终结不可恢复故障任务为 ${targetStatus}`,
            plan,
          }
        }
      }
    })

    // 若本次或历次诊断标记 systemic=true，检查是否跨任务触发去重系统级修复单创建与关联
    let linkedIssueNumber: number | null = null
    if (plan?.systemic === true) {
      linkedIssueNumber = await handleSystemicAggregationIfNeeded(
        {
          repoId: prepared.task.repo_id,
          rootCauseCode: plan.root_cause_code,
          diagnosis: plan.diagnosis,
          ...(plan.compatible_fix_hint === undefined
            ? {}
            : { compatibleFixHint: plan.compatible_fix_hint }),
          latestTaskId: prepared.task.id,
          ...(deps.runtimeVersion === undefined ? {} : { runtimeVersion: deps.runtimeVersion }),
          now: settleTime,
        },
        deps.issueGateway,
      )
    }

    if (linkedIssueNumber !== null) {
      return ok({
        kind: 'systemic_issue_linked',
        taskId: prepared.task.id,
        requestId: prepared.request.id,
        revision: prepared.request.revision,
        issueNumber: linkedIssueNumber,
        ...(plan?.recommended_action === undefined ? {} : { action: plan.recommended_action }),
        status: 'PAUSED',
        detail: `已为同根因任务聚合并挂载去重系统修复单 #${linkedIssueNumber}，等待修复后自动对账恢复`,
      })
    }

    return ok({
      kind: settled.kind,
      taskId: prepared.task.id,
      requestId: prepared.request.id,
      revision: prepared.request.revision,
      ...(settled.action === undefined ? {} : { action: settled.action }),
      status: settled.status,
      detail: settled.detail,
    })
  }

  return ok(null)
}

async function invalidateNodeEvidenceIfBound(
  c: PoolClient,
  taskId: string,
  reason: string,
  stages: readonly ('execute' | 'verify' | 'review' | 'land' | 'archive')[],
): Promise<void> {
  const node = await workflowNodeForTicketInTx(c, taskId)
  if (node !== null) {
    await invalidateNodeEvidence(c, node.workflow_id, node.id, reason, stages)
  }
}

/** 测试或运维按需直写监督请求由人工覆盖（保持兼容决定协议）。 */
export async function resolveSupervisorHumanEscalationInTx(
  c: PoolClient,
  input: {
    readonly requestId: string
    readonly revision: number
    readonly optionIndex?: number
    readonly rationale: string
    readonly now: string
  },
): Promise<DecisionResolution> {
  return resolveDecisionRequestByHumanInTx(c, {
    requestId: input.requestId,
    revision: input.revision,
    optionIndex: input.optionIndex ?? 0,
    rationale: input.rationale,
    now: input.now,
  })
}
