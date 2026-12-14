/**
 * 跨项目系统级自愈持久台账与修复证据验证器（#376，Control Plane 独家所有）。
 *
 * 职责与边界（C2）：
 *   - 读写 `managed_systemic_incident`（`keel_execution` 零权限）；
 *   - 跨仓库/跨任务筛选仍有效的活跃系统故障候选，严格排除健康运行、人工暂停、已恢复或控制代次过期任务；
 *   - 通过 advisory lock + 持久化 `idempotency_key` + 外部建单先查后建 + `UNCERTAIN_ISSUE` 重试对账，
 *     保证并发监督、响应丢失与服务重启下均不重复建单；
 *   - 对账阶段强校验：非取消/重复关闭、已合并修复 PR/commit、必要 CI 通过、实际加载兼容运行版本/能力、
 *     以及原故障定向探针实测通过；支持可选预授权升级通道，否则显式记录待部署依赖并按退避与上限安全隔离。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  IssueBodySnapshot,
  IssueGateway,
  IssueLinkedPullRequestRef,
} from '../../contracts/issue-gateway.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { probeGitMergeProofCapability } from '../../fact/git-merge-proof.js'
import { gitAuthSecrets, readTokenFromEnv } from '../../fact/github-auth.js'
import { RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS } from '../../fact/resident-lock.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { sanitizeCiDiagnosticText } from '../../shared/ci.js'
import { readRuntimeIdentity, readRuntimeVersion } from '../../shared/runtime-version.js'
import { blockPendingActionsInTx } from './action-control.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
} from './budget-evidence.js'
import {
  isManualPauseError,
  isManualPauseEventRow,
  PAUSE_LIFECYCLE_EVENT_TYPES,
} from './liveness-policy.js'
import { hasManualPauseEventInTx } from './liveness-store.js'
import { probeHostGitCapability } from './readiness-preflight.js'
import { findLatestVerifiedAppliedUpgradeForIncident } from './runtime-upgrade-store.js'
import { computeSqlEpochTagInTx } from './supervisor-scanner.js'
import {
  type ActiveSystemicFaultSnapshot,
  attributeSystemicFault,
  buildSystemicIdempotencyKey,
  buildSystemicIssueMarker,
  type ComponentVersionSnapshot,
  computeNextSystemicBackoffIso,
  computeSystemicFingerprint,
  DEFAULT_EXTERNAL_DEPENDENCY_COOLDOWN_MS,
  DEFAULT_MAX_OPEN_SYSTEMIC_ISSUES_PER_TARGET_REPO,
  DEFAULT_SYSTEMIC_MAX_RECOVERY_FAILURES,
  DEFAULT_SYSTEMIC_MAX_WAIT_MS,
  DEFAULT_SYSTEMIC_MIN_AFFECTED_TASKS,
  evaluateSystemicRecoveryEvidence,
  evaluateSystemicRecurrenceEligibility,
  extractComponentVersionFor,
  isCandidateTaskEligibleForSystemicLink,
  parseRequiredFixSpec,
  type RegisteredRepoSnapshot,
  resolveAuthorizedTargetRepo,
  SYSTEMIC_EXTERNAL_WAIT_PREFIX,
  SYSTEMIC_FIX_LABEL,
  SYSTEMIC_ISOLATED_PREFIX,
  SYSTEMIC_ISSUE_WAIT_PREFIX,
  type SystemicFaultAttribution,
  type SystemicFaultProbe,
  type SystemicFaultProbeInput,
  type SystemicFaultProbeResult,
  type SystemicFixEvidence,
  type SystemicFixRequirement,
  type SystemicHealingConfig,
  type SystemicIncidentStatus,
  type SystemicRecoveryDecision,
  type SystemicUpgradeChannel,
  type SystemicUpgradeOutcome,
  type SystemicWaitMetadata,
  selectMergedFixPr,
  shouldIsolateSystemicIncident,
} from './systemic-healing-policy.js'
import { assessTicketResumeWorktree } from './ticket-resume.js'
import { workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  objectRecord,
  ticketEvent,
  toIsoString,
} from './ticket-store.js'
import {
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  syncWorkflowOnTaskResumeInTx,
  workflowEvent,
} from './workflow-store.js'

const ACTIVE_INCIDENT_STATUSES: readonly SystemicIncidentStatus[] = [
  'INVESTIGATING',
  'PENDING_ISSUE',
  'UNCERTAIN_ISSUE',
  'OPEN',
  'FIX_MERGED_PENDING_DEPLOY',
  'EXTERNAL_WAIT',
]

const OPEN_BUDGET_STATUSES: readonly SystemicIncidentStatus[] = [
  'PENDING_ISSUE',
  'UNCERTAIN_ISSUE',
  'OPEN',
  'FIX_MERGED_PENDING_DEPLOY',
]

const MEANINGFUL_OR_PAUSE_SEQ_EVENT_TYPES = [
  'ManagedTicketAttemptStarted',
  'ManagedTicketStageStarted',
  'ManagedTicketStageCompleted',
  'ManagedTicketCompleted',
  'ManagedTicketResumed',
  'ManagedTicketPaused',
  'ManagedSupervisorActionExecuted',
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorSystemicIssueReconciled',
]

const SHA40_RE = /^[a-f0-9]{40}$/i

export interface SystemicIncidentRow {
  readonly id: string
  readonly idempotency_key: string
  readonly fingerprint: string
  readonly attribution: SystemicFaultAttribution
  readonly root_cause_code: string
  readonly origin_repo_id: string
  readonly target_repo_id: string | null
  readonly target_remote_url: string | null
  readonly status: SystemicIncidentStatus
  readonly issue_number: number | null
  readonly issue_title: string | null
  readonly issue_marker: string
  readonly fix_workflow_id: string | null
  readonly component_fingerprint: ComponentVersionSnapshot
  readonly required_fix_spec: SystemicFixRequirement
  readonly fix_evidence: SystemicFixEvidence | null
  readonly affected_task_ids: readonly string[]
  readonly recovery_failures: number
  readonly max_recovery_failures: number
  readonly next_probe_at: string | null
  readonly wait_deadline_at: string | null
  readonly last_error: string | null
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly resolved_at: string | null
}

function mapIncidentRow(row: Record<string, unknown>): SystemicIncidentRow {
  const affectedRaw = row.affected_task_ids
  const affectedTaskIds = Array.isArray(affectedRaw)
    ? affectedRaw.filter((v): v is string => typeof v === 'string')
    : []
  return {
    id: String(row.id),
    idempotency_key: String(row.idempotency_key),
    fingerprint: String(row.fingerprint),
    attribution: row.attribution as SystemicFaultAttribution,
    root_cause_code: String(row.root_cause_code),
    origin_repo_id: String(row.origin_repo_id),
    target_repo_id: row.target_repo_id === null ? null : String(row.target_repo_id),
    target_remote_url: row.target_remote_url === null ? null : String(row.target_remote_url),
    status: row.status as SystemicIncidentStatus,
    issue_number: row.issue_number === null ? null : Number(row.issue_number),
    issue_title: row.issue_title === null ? null : String(row.issue_title),
    issue_marker: String(row.issue_marker),
    fix_workflow_id: row.fix_workflow_id === null ? null : String(row.fix_workflow_id),
    component_fingerprint: (objectRecord(row.component_fingerprint) ??
      {}) as ComponentVersionSnapshot,
    required_fix_spec: (objectRecord(row.required_fix_spec) ??
      {}) as unknown as SystemicFixRequirement,
    fix_evidence: (objectRecord(row.fix_evidence) as unknown as SystemicFixEvidence) ?? null,
    affected_task_ids: affectedTaskIds,
    recovery_failures: Number(row.recovery_failures ?? 0),
    max_recovery_failures: Number(
      row.max_recovery_failures ?? DEFAULT_SYSTEMIC_MAX_RECOVERY_FAILURES,
    ),
    next_probe_at: toIsoString(row.next_probe_at),
    wait_deadline_at: toIsoString(row.wait_deadline_at),
    last_error: row.last_error === null ? null : String(row.last_error),
    lease_token: row.lease_token === null ? null : String(row.lease_token),
    lease_until: toIsoString(row.lease_until),
    created_at: toIsoString(row.created_at) ?? String(row.created_at),
    updated_at: toIsoString(row.updated_at) ?? String(row.updated_at),
    resolved_at: toIsoString(row.resolved_at),
  }
}

export function sanitizeSystemicText(raw: string, maxLen = 1000): string {
  const secrets = gitAuthSecrets(readTokenFromEnv())
  const redacted = sanitizeCiDiagnosticText(raw, secrets, maxLen)
  return redacted
    .replace(/\/Users\/[^\s"'`),;]+/g, '<local-path>')
    .replace(/\/home\/[^\s"'`),;]+/g, '<local-path>')
    .replace(/\/private\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/[A-Za-z]:\\[^\s"'`),;]+/g, '<local-path>')
    .slice(0, maxLen)
}

export async function resolveLiveComponentVersions(
  componentVersions?:
    | ComponentVersionSnapshot
    | (() => Promise<ComponentVersionSnapshot> | ComponentVersionSnapshot),
  runtimeVersion?: string,
  observedAt?: string,
): Promise<ComponentVersionSnapshot> {
  const raw =
    typeof componentVersions === 'function' ? await componentVersions() : (componentVersions ?? {})
  const keelVer =
    raw.keel !== undefined ? raw.keel : runtimeVersion !== undefined ? runtimeVersion : null

  const liveId =
    raw.keelManifestStatus === undefined || raw.keelDigest === undefined
      ? readRuntimeIdentity({ bypassCache: true })
      : null
  const canInheritVerifiedLive =
    liveId !== null &&
    liveId.manifestStatus === 'verified' &&
    (keelVer === null || keelVer === liveId.version)

  return {
    ...(keelVer !== undefined ? { keel: keelVer } : {}),
    ...(raw.keelCommit !== undefined
      ? { keelCommit: raw.keelCommit }
      : canInheritVerifiedLive && liveId !== null
        ? { keelCommit: liveId.sourceCommit }
        : {}),
    ...(raw.keelDigest !== undefined
      ? { keelDigest: raw.keelDigest }
      : canInheritVerifiedLive && liveId !== null
        ? { keelDigest: liveId.runtimeDigest }
        : {}),
    ...(raw.keelSourceRepo !== undefined
      ? { keelSourceRepo: raw.keelSourceRepo }
      : canInheritVerifiedLive && liveId !== null
        ? { keelSourceRepo: liveId.sourceRepo }
        : {}),
    ...(raw.keelIncludedMergeShas !== undefined
      ? { keelIncludedMergeShas: raw.keelIncludedMergeShas }
      : canInheritVerifiedLive && liveId !== null
        ? { keelIncludedMergeShas: liveId.includedMergeShas }
        : {}),
    ...(raw.keelManifestStatus !== undefined
      ? { keelManifestStatus: raw.keelManifestStatus }
      : canInheritVerifiedLive && liveId !== null
        ? { keelManifestStatus: liveId.manifestStatus }
        : {}),
    ...(raw.keelInstalledDigest !== undefined
      ? { keelInstalledDigest: raw.keelInstalledDigest }
      : {}),
    ...(raw.jstack !== undefined ? { jstack: raw.jstack } : {}),
    ...(raw.jstackCommit !== undefined ? { jstackCommit: raw.jstackCommit } : {}),
    ...(raw.jstackPackageDigest !== undefined
      ? { jstackPackageDigest: raw.jstackPackageDigest }
      : {}),
    ...(raw.jstackSourceRepo !== undefined ? { jstackSourceRepo: raw.jstackSourceRepo } : {}),
    ...(raw.jstackIncludedMergeShas !== undefined
      ? { jstackIncludedMergeShas: raw.jstackIncludedMergeShas }
      : {}),
    ...(raw.jstackManifestStatus !== undefined
      ? { jstackManifestStatus: raw.jstackManifestStatus }
      : {}),
    ...(raw.jspace !== undefined ? { jspace: raw.jspace } : {}),
    ...(raw.jspaceCommit !== undefined ? { jspaceCommit: raw.jspaceCommit } : {}),
    ...(raw.jspaceDigest !== undefined ? { jspaceDigest: raw.jspaceDigest } : {}),
    ...(raw.jspaceSourceRepo !== undefined ? { jspaceSourceRepo: raw.jspaceSourceRepo } : {}),
    ...(raw.jspaceIncludedMergeShas !== undefined
      ? { jspaceIncludedMergeShas: raw.jspaceIncludedMergeShas }
      : {}),
    ...(raw.jspaceManifestStatus !== undefined
      ? { jspaceManifestStatus: raw.jspaceManifestStatus }
      : {}),
    ...(raw.harness !== undefined ? { harness: raw.harness } : {}),
    ...(raw.capabilities !== undefined ? { capabilities: raw.capabilities } : {}),
    ...(raw.observedAt !== undefined
      ? { observedAt: raw.observedAt }
      : observedAt !== undefined
        ? { observedAt }
        : {}),
  }
}

export async function listSystemicIncidents(
  options: { readonly limit?: number; readonly activeOnly?: boolean } = {},
): Promise<readonly SystemicIncidentRow[]> {
  return asRole('keel_control', async (c) => {
    const limit = Math.min(200, Math.max(1, options.limit ?? 50))
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_systemic_incident
       WHERE ($1::boolean = false OR status = ANY($2::text[]))
       ORDER BY updated_at DESC, id DESC
       LIMIT $3`,
      [options.activeOnly === true, [...ACTIVE_INCIDENT_STATUSES], limit],
    )
    return res.rows.map(mapIncidentRow)
  })
}

export function readActiveSystemicFaultFromHandoff(
  handoff: unknown,
): ActiveSystemicFaultSnapshot | null {
  const h = objectRecord(handoff)
  const sup = objectRecord(h?.supervision)
  const raw = objectRecord(sup?.active_systemic_fault)
  if (raw === null) return null
  if (
    typeof raw.attribution !== 'string' ||
    typeof raw.root_cause_code !== 'string' ||
    typeof raw.fingerprint !== 'string' ||
    typeof raw.control_generation !== 'number' ||
    typeof raw.diagnosed_event_seq !== 'number' ||
    typeof raw.diagnosed_at !== 'string'
  ) {
    return null
  }
  return raw as unknown as ActiveSystemicFaultSnapshot
}

export function buildActiveSystemicFaultSnapshot(input: {
  readonly attribution: SystemicFaultAttribution
  readonly rootCauseCode: string
  readonly fingerprint: string
  readonly controlGeneration: number
  readonly diagnosedEventSeq: number
  readonly stage: string
  readonly faultError: string | null
  readonly componentFingerprint: ComponentVersionSnapshot
  readonly compatibleFixHint?: string
  readonly fixProbeHint?: string
  readonly diagnosedAt: string
}): ActiveSystemicFaultSnapshot {
  return {
    attribution: input.attribution,
    root_cause_code: input.rootCauseCode,
    fingerprint: input.fingerprint,
    control_generation: input.controlGeneration,
    diagnosed_event_seq: input.diagnosedEventSeq,
    stage: input.stage,
    fault_error_digest: sha256CanonicalJson({
      stage: input.stage,
      err: sanitizeSystemicText(input.faultError ?? '', 400),
    }),
    component_fingerprint: input.componentFingerprint,
    ...(input.compatibleFixHint === undefined
      ? {}
      : { compatible_fix_hint: input.compatibleFixHint }),
    ...(input.fixProbeHint === undefined ? {} : { fix_probe_hint: input.fixProbeHint }),
    diagnosed_at: input.diagnosedAt,
  }
}

interface CandidateTaskQueryRow extends ManagedTicketTask {
  readonly latest_progress_seq: string | number
  readonly latest_pause_type: string | null
  readonly latest_pause_payload: unknown
}

const SYSTEMIC_FIX_WORKFLOW_MATCH_SQL = `EXISTS (
  SELECT 1
  FROM managed_workflow_node n_sys
  JOIN managed_workflow w_sys ON w_sys.id = n_sys.workflow_id
  JOIN managed_systemic_incident si_sys
    ON si_sys.fix_workflow_id = w_sys.id
    OR (
      si_sys.target_repo_id = w_sys.repo_id
      AND si_sys.issue_number IS NOT NULL
      AND (
        w_sys.external_issue = '#' || si_sys.issue_number::text
        OR w_sys.external_issue LIKE '%#' || si_sys.issue_number::text
      )
    )
    OR (
      si_sys.target_repo_id = w_sys.repo_id
      AND COALESCE(si_sys.issue_marker, '') <> ''
      AND w_sys.request LIKE ('%' || si_sys.issue_marker || '%')
    )
  WHERE n_sys.ticket_task_id = t.id
)`

async function isTaskInSystemicFixWorkflowInTx(c: PoolClient, taskId: string): Promise<boolean> {
  const res = await c.query<{ matched: boolean }>(
    `SELECT ${SYSTEMIC_FIX_WORKFLOW_MATCH_SQL} AS matched
     FROM managed_ticket_task t
     WHERE t.id = $1`,
    [taskId],
  )
  return res.rows[0]?.matched === true
}

export async function findActiveSystemicCandidatesInTx(
  c: PoolClient,
  input: {
    readonly fingerprint: string
    readonly scopeRepoId: string | null
    readonly now: string
    readonly maxDiagnosisAgeMs?: number
  },
): Promise<readonly ManagedTicketTask[]> {
  const rows = (
    await c.query<CandidateTaskQueryRow>(
      `SELECT t.*,
              COALESCE(seq_info.latest_progress_seq, 0) AS latest_progress_seq,
              pause_info.type AS latest_pause_type,
              pause_info.payload AS latest_pause_payload
       FROM managed_ticket_task t
       LEFT JOIN LATERAL (
         SELECT MAX(e.seq)::bigint AS latest_progress_seq
         FROM managed_ticket_event e
         WHERE e.task_id = t.id
           AND e.type = ANY($3::text[])
       ) seq_info ON true
       LEFT JOIN LATERAL (
         SELECT e.type, e.payload
         FROM managed_ticket_event e
         WHERE e.task_id = t.id
           AND e.type = ANY($4::text[])
         ORDER BY e.seq DESC LIMIT 1
       ) pause_info ON true
       WHERE t.handoff->'supervision'->'active_systemic_fault'->>'fingerprint' = $1
         AND ($2::uuid IS NULL OR t.repo_id = $2)
         AND t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
         AND NOT (${SYSTEMIC_FIX_WORKFLOW_MATCH_SQL})
       ORDER BY t.id ASC`,
      [
        input.fingerprint,
        input.scopeRepoId,
        MEANINGFUL_OR_PAUSE_SEQ_EVENT_TYPES,
        [...PAUSE_LIFECYCLE_EVENT_TYPES],
      ],
    )
  ).rows

  const nowMs = Date.parse(input.now) || Date.now()
  const eligible: ManagedTicketTask[] = []
  for (const row of rows) {
    const hasManualPauseEvent = isManualPauseEventRow({
      type: row.latest_pause_type,
      payload: row.latest_pause_payload,
    })
    const activeFault = readActiveSystemicFaultFromHandoff(row.handoff)
    const leaseUntilMs = row.lease_until === null ? null : Date.parse(row.lease_until)
    const verdict = isCandidateTaskEligibleForSystemicLink({
      status: row.status,
      lastError: row.last_error,
      leaseToken: row.lease_token,
      leaseUntilMs: Number.isFinite(leaseUntilMs ?? Number.NaN) ? leaseUntilMs : null,
      controlGeneration: Number(row.control_generation),
      activeFault,
      expectedFingerprint: input.fingerprint,
      hasManualPauseEvent,
      latestProgressSeq: Number(row.latest_progress_seq ?? 0),
      nowMs,
      ...(input.maxDiagnosisAgeMs === undefined
        ? {}
        : { maxDiagnosisAgeMs: input.maxDiagnosisAgeMs }),
    })
    if (verdict.eligible) {
      eligible.push(row)
    }
  }
  return eligible
}

async function loadRegisteredReposInTx(c: PoolClient): Promise<readonly RegisteredRepoSnapshot[]> {
  return (
    await c.query<RegisteredRepoSnapshot>(
      'SELECT id, remote_url, default_branch, issue_label FROM repo ORDER BY created_at, id',
    )
  ).rows
}

/**
 * 按 `(workflow_id ASC, task_id ASC)` 规范顺序排列任务（未绑定当前图版本工作流的任务置于末尾），
 * 保证多线程/并发事务锁定 `managed_workflow` 行时的加锁全序一致，消除 AB-BA 死锁。
 */
async function orderTasksByWorkflowLockOrderInTx<T extends { readonly id: string }>(
  c: PoolClient,
  tasks: readonly T[],
): Promise<readonly T[]> {
  if (tasks.length <= 1) return tasks
  const rows = (
    await c.query<{ readonly ticket_task_id: string; readonly workflow_id: string }>(
      `SELECT n.ticket_task_id, w.id AS workflow_id
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = ANY($1::uuid[])`,
      [tasks.map((t) => t.id)],
    )
  ).rows
  const workflowByTaskId = new Map<string, string>()
  for (const row of rows) {
    if (!workflowByTaskId.has(row.ticket_task_id)) {
      workflowByTaskId.set(row.ticket_task_id, row.workflow_id)
    }
  }
  return [...tasks].sort((a, b) => {
    const wfA = workflowByTaskId.get(a.id)
    const wfB = workflowByTaskId.get(b.id)
    if (wfA !== undefined && wfB !== undefined) {
      if (wfA !== wfB) return wfA < wfB ? -1 : 1
    } else if (wfA !== undefined || wfB !== undefined) {
      return wfA !== undefined ? -1 : 1
    }
    if (a.id === b.id) return 0
    return a.id < b.id ? -1 : 1
  })
}

async function stampSystemicWaitInTx(
  c: PoolClient,
  input: {
    readonly incident: SystemicIncidentRow
    readonly tasks: readonly ManagedTicketTask[]
    readonly diagnosis: string
    readonly now: string
    readonly waitDeadlineAt: string
    readonly nextProbeAt: string | null
  },
): Promise<readonly string[]> {
  const linkedTaskIds: string[] = []
  const isExternal = input.incident.attribution === 'external_dependency'
  const statusErrorPrefix = isExternal
    ? `${SYSTEMIC_EXTERNAL_WAIT_PREFIX}${input.incident.id} (${input.incident.root_cause_code})`
    : `${SYSTEMIC_ISSUE_WAIT_PREFIX}${input.incident.issue_number} (${input.incident.root_cause_code})`

  const orderedTasks = await orderTasksByWorkflowLockOrderInTx(c, input.tasks)
  for (const item of orderedTasks) {
    const wfLock = await lockWorkflowForTaskResumeInTx(c, item.id)
    if (!wfLock.ok) continue
    const locked = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [item.id],
      )
    ).rows[0]
    if (locked === undefined) continue

    const latestSeqRow = (
      await c.query<{ seq: string | number }>(
        `SELECT COALESCE(MAX(seq), 0)::bigint AS seq
         FROM managed_ticket_event WHERE task_id=$1 AND type = ANY($2::text[])`,
        [locked.id, MEANINGFUL_OR_PAUSE_SEQ_EVENT_TYPES],
      )
    ).rows[0]
    const hasManualPauseEvent = await hasManualPauseEventInTx(c, locked.id)
    const activeFault = readActiveSystemicFaultFromHandoff(locked.handoff)
    const leaseUntilMs = locked.lease_until === null ? null : Date.parse(locked.lease_until)
    const nowMs = Date.parse(input.now) || Date.now()
    const check = isCandidateTaskEligibleForSystemicLink({
      status: locked.status,
      lastError: locked.last_error,
      leaseToken: locked.lease_token,
      leaseUntilMs: Number.isFinite(leaseUntilMs ?? Number.NaN) ? leaseUntilMs : null,
      controlGeneration: Number(locked.control_generation),
      activeFault,
      expectedFingerprint: input.incident.fingerprint,
      hasManualPauseEvent,
      latestProgressSeq: Number(latestSeqRow?.seq ?? 0),
      nowMs,
    })
    if (!check.eligible) continue

    await blockPendingActionsInTx(
      c,
      locked.id,
      isExternal
        ? `等待外部依赖恢复（${input.incident.root_cause_code}）`
        : `挂载系统级修复单 #${input.incident.issue_number}（${input.incident.root_cause_code}）`,
      input.now,
      { taskAlreadyLocked: true },
    )

    if (locked.status !== 'PAUSED') {
      assertManagedTicketStatusTransition(locked.status, 'PAUSED', 'PauseTicket')
    }
    const nextGen = Number(locked.control_generation) + 1
    const waitMeta: SystemicWaitMetadata = {
      incident_id: input.incident.id,
      attribution: input.incident.attribution,
      ...(input.incident.issue_number === null
        ? {}
        : { issue_number: input.incident.issue_number }),
      ...(input.incident.issue_title === null ? {} : { issue_title: input.incident.issue_title }),
      ...(input.incident.target_repo_id === null
        ? {}
        : { target_repo_id: input.incident.target_repo_id }),
      ...(input.incident.target_remote_url === null
        ? {}
        : { target_remote_url: input.incident.target_remote_url }),
      fingerprint: input.incident.fingerprint,
      root_cause_code: input.incident.root_cause_code,
      ...(input.incident.required_fix_spec.requiredVersion !== null
        ? { compatible_runtime_version: input.incident.required_fix_spec.requiredVersion }
        : {}),
      required_component: input.incident.required_fix_spec.component,
      required_version: input.incident.required_fix_spec.requiredVersion,
      required_capability: input.incident.required_fix_spec.requiredCapability,
      fix_probe_hint: input.incident.required_fix_spec.fixProbeHint,
      baseline_commit: locked.baseline_commit,
      wait_deadline_at: input.waitDeadlineAt,
      next_probe_at: input.nextProbeAt,
      linked_at: input.now,
    }

    const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
    const sup: Record<string, unknown> = { ...(objectRecord(baseHandoff.supervision) ?? {}) }
    sup.systemic_wait = waitMeta
    delete sup.active_systemic_fault
    baseHandoff.supervision = sup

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
      [locked.id, nextGen, statusErrorPrefix, JSON.stringify(baseHandoff), input.now],
    )
    await c.query(
      `UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2
       WHERE managed_ticket_task_id=$1 AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
      [locked.id, input.now],
    )
    await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicIssueLinked', {
      incidentId: input.incident.id,
      idempotencyKey: input.incident.idempotency_key,
      attribution: input.incident.attribution,
      issueNumber: input.incident.issue_number,
      targetRepoId: input.incident.target_repo_id,
      fingerprint: input.incident.fingerprint,
      rootCauseCode: input.incident.root_cause_code,
      affectedTaskCount: input.tasks.length,
      controlGeneration: nextGen,
      diagnosis: sanitizeSystemicText(input.diagnosis, 300),
      ...(input.incident.required_fix_spec.recurrence_lineage === undefined
        ? {}
        : { lineage: input.incident.required_fix_spec.recurrence_lineage }),
    })

    // 隔离故障节点同时放行同工作流独立兄弟节点
    await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, statusErrorPrefix, input.now)
    const node = await workflowNodeForTicketInTx(c, locked.id)
    if (node !== null) {
      await workflowEvent(c, node.workflow_id, 'ManagedWorkflowSystemicIssueLinked', {
        incidentId: input.incident.id,
        issueNumber: input.incident.issue_number,
        targetRepoId: input.incident.target_repo_id,
        rootCauseCode: input.incident.root_cause_code,
        taskId: locked.id,
      })
    }
    linkedTaskIds.push(locked.id)
  }

  return linkedTaskIds
}

export interface SystemicAggregationResult {
  readonly outcome:
    | 'linked'
    | 'external_wait'
    | 'investigating'
    | 'rejected_unauthorized'
    | 'budget_exhausted'
    | 'not_ready'
  readonly incidentId?: string
  readonly issueNumber: number | null
  readonly targetRepoId?: string | null
  readonly linkedTaskIds?: readonly string[]
  readonly reason?: string
}

/**
 * 跨任务、跨仓库系统级故障受控聚合与建单主入口：
 *   1. 验证触发任务的活跃故障诊断；
 *   2. 跨仓（或业务单仓）筛选仍有效故障任务；
 *   3. 按所有者显式配置的目标仓库映射校验权限（unknown 仅记录调查，external_dependency 转退避探针）；
 *   4. Advisory lock + 持久化 `idempotency_key` + 并发/预算检查 + 租约占用；
 *   5. 先查远端 marker 再建单；网络/响应丢失转 `UNCERTAIN_ISSUE` 等待对账，绝不重复建单。
 */
export async function aggregateAndLinkSystemicFault(input: {
  readonly originRepoId: string
  readonly rootCauseCode: string
  readonly faultClass: string
  readonly proposedAttribution?: SystemicFaultAttribution
  readonly diagnosis: string
  readonly compatibleFixHint?: string
  readonly fixProbeHint?: string
  readonly latestTaskId: string
  readonly componentVersions: ComponentVersionSnapshot
  readonly healingConfig?: SystemicHealingConfig
  readonly issueGateway: IssueGateway | undefined
  readonly now: string
}): Promise<SystemicAggregationResult> {
  const cfg = input.healingConfig ?? {}
  const minAffected = Math.max(1, cfg.minAffectedTasks ?? DEFAULT_SYSTEMIC_MIN_AFFECTED_TASKS)
  const maxOpenBudget = Math.max(
    1,
    cfg.maxOpenIssuesPerTargetRepo ?? DEFAULT_MAX_OPEN_SYSTEMIC_ISSUES_PER_TARGET_REPO,
  )
  const maxRecoveryFailures = Math.max(
    1,
    cfg.maxRecoveryFailures ?? DEFAULT_SYSTEMIC_MAX_RECOVERY_FAILURES,
  )
  const maxWaitMs = Math.max(60_000, cfg.maxWaitMs ?? DEFAULT_SYSTEMIC_MAX_WAIT_MS)
  const nowMs = Date.parse(input.now) || Date.now()
  const waitDeadlineAt = new Date(nowMs + maxWaitMs).toISOString()

  // 初步读取触发任务的归属建议，并与已有同类任务做归属交叉验证
  const attributed = attributeSystemicFault({
    rootCauseCode: input.rootCauseCode,
    faultClass: input.faultClass,
    ...(input.proposedAttribution === undefined
      ? {}
      : { proposedAttribution: input.proposedAttribution }),
  })
  const initialFingerprint = computeSystemicFingerprint({
    attribution: attributed.attribution,
    rootCauseCode: input.rootCauseCode,
    originRepoId: input.originRepoId,
  })
  const scopeRepoForQuery =
    attributed.attribution === 'business_project' || attributed.attribution === 'unknown'
      ? input.originRepoId
      : null

  const preflight = await asRole('keel_control', async (c) => {
    const recursion = await isTaskInSystemicFixWorkflowInTx(c, input.latestTaskId)
    if (recursion) {
      const existingRec = await c.query(
        `SELECT 1 FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedSupervisorSystemicRecursionBlocked'
           AND payload->>'fingerprint' = $2
         LIMIT 1`,
        [input.latestTaskId, initialFingerprint],
      )
      if (existingRec.rowCount === 0) {
        await ticketEvent(c, input.latestTaskId, 'ManagedSupervisorSystemicRecursionBlocked', {
          fingerprint: initialFingerprint,
          rootCauseCode: input.rootCauseCode,
          attribution: attributed.attribution,
        })
      }
      return {
        recursionBlocked: true as const,
        candidates: [] as ManagedTicketTask[],
        registeredRepos: [] as RegisteredRepoSnapshot[],
      }
    }
    const candidates = await findActiveSystemicCandidatesInTx(c, {
      fingerprint: initialFingerprint,
      scopeRepoId: scopeRepoForQuery,
      now: input.now,
      ...(cfg.maxDiagnosisAgeMs === undefined ? {} : { maxDiagnosisAgeMs: cfg.maxDiagnosisAgeMs }),
    })
    const registeredRepos = await loadRegisteredReposInTx(c)
    return { recursionBlocked: false as const, candidates, registeredRepos }
  })

  if (preflight.recursionBlocked) {
    return {
      outcome: 'not_ready',
      issueNumber: null,
      reason: '系统修复工作流自身发生故障，禁止递归衍生新的系统修复单',
    }
  }

  if (preflight.candidates.length < minAffected) {
    return { outcome: 'not_ready', issueNumber: null, reason: '受影响活跃任务数尚未达到聚合阈值' }
  }

  const affectedRepoIds = Array.from(new Set(preflight.candidates.map((t) => t.repo_id)))
  const confirmed = attributeSystemicFault({
    rootCauseCode: input.rootCauseCode,
    faultClass: input.faultClass,
    ...(input.proposedAttribution === undefined
      ? {}
      : { proposedAttribution: input.proposedAttribution }),
    affectedRepoIds,
  })
  const fingerprint = computeSystemicFingerprint({
    attribution: confirmed.attribution,
    rootCauseCode: input.rootCauseCode,
    originRepoId: input.originRepoId,
  })

  const resolution = resolveAuthorizedTargetRepo({
    attribution: confirmed.attribution,
    originRepoId: input.originRepoId,
    affectedRepoIds,
    registeredRepos: preflight.registeredRepos,
    config: cfg,
  })

  if (resolution.kind === 'rejected_unauthorized') {
    await asRole('keel_control', (c) =>
      ticketEvent(c, input.latestTaskId, 'ManagedSupervisorSystemicRouteRejected', {
        attribution: confirmed.attribution,
        rootCauseCode: input.rootCauseCode,
        fingerprint,
        reason: resolution.reason,
      }),
    )
    return {
      outcome: 'rejected_unauthorized',
      issueNumber: null,
      reason: resolution.reason,
    }
  }

  if (resolution.kind === 'authorized_repo' && input.issueGateway?.createIssue === undefined) {
    return {
      outcome: 'rejected_unauthorized',
      issueNumber: null,
      reason: '缺少 IssueGateway.createIssue 实现，无法创建授权修复单',
    }
  }

  const requiredSpec = parseRequiredFixSpec(
    confirmed.attribution,
    input.compatibleFixHint,
    input.componentVersions,
    input.fixProbeHint,
  )
  const candidateTaskIds = preflight.candidates.map((t) => t.id)
  const leaseToken = randomUUID()
  const leaseUntilIso = new Date(nowMs + 120_000).toISOString()

  const claimed = await asRole('keel_control', async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`systemic:${fingerprint}`])

    const existingRaw = (
      await c.query<Record<string, unknown>>(
        `SELECT * FROM managed_systemic_incident
         WHERE fingerprint = $1 AND status = ANY($2::text[])
         FOR UPDATE`,
        [fingerprint, ACTIVE_INCIDENT_STATUSES],
      )
    ).rows[0]

    if (existingRaw !== undefined) {
      const existing = mapIncidentRow(existingRaw)
      const mergedTasks = Array.from(new Set([...existing.affected_task_ids, ...candidateTaskIds]))

      if (existing.status === 'OPEN' || existing.status === 'FIX_MERGED_PENDING_DEPLOY') {
        await c.query(
          `UPDATE managed_systemic_incident
           SET affected_task_ids=$2::jsonb, updated_at=$3
           WHERE id=$1`,
          [existing.id, JSON.stringify(mergedTasks), input.now],
        )
        const updatedIncident: SystemicIncidentRow = {
          ...existing,
          affected_task_ids: mergedTasks,
        }
        const linkedTaskIds = await stampSystemicWaitInTx(c, {
          incident: updatedIncident,
          tasks: preflight.candidates,
          diagnosis: input.diagnosis,
          now: input.now,
          waitDeadlineAt: existing.wait_deadline_at ?? waitDeadlineAt,
          nextProbeAt: existing.next_probe_at,
        })
        return {
          mode: 'attached_open' as const,
          incident: updatedIncident,
          linkedTaskIds,
        }
      }

      if (existing.status === 'EXTERNAL_WAIT') {
        await c.query(
          `UPDATE managed_systemic_incident
           SET affected_task_ids=$2::jsonb, updated_at=$3
           WHERE id=$1`,
          [existing.id, JSON.stringify(mergedTasks), input.now],
        )
        const updatedIncident: SystemicIncidentRow = {
          ...existing,
          affected_task_ids: mergedTasks,
        }
        const linkedTaskIds = await stampSystemicWaitInTx(c, {
          incident: updatedIncident,
          tasks: preflight.candidates,
          diagnosis: input.diagnosis,
          now: input.now,
          waitDeadlineAt: existing.wait_deadline_at ?? waitDeadlineAt,
          nextProbeAt: existing.next_probe_at,
        })
        return {
          mode: 'external_wait' as const,
          incident: updatedIncident,
          linkedTaskIds,
        }
      }

      if (existing.status === 'INVESTIGATING') {
        if (resolution.kind === 'authorized_repo') {
          const openCnt =
            (
              await c.query<{ cnt: number }>(
                `SELECT count(*)::int AS cnt FROM managed_systemic_incident
                 WHERE target_repo_id = $1 AND status = ANY($2::text[])`,
                [resolution.targetRepo.id, OPEN_BUDGET_STATUSES],
              )
            ).rows[0]?.cnt ?? 0
          if (openCnt >= maxOpenBudget) {
            return { mode: 'budget_exhausted' as const }
          }
          const updated = (
            await c.query<Record<string, unknown>>(
              `UPDATE managed_systemic_incident
               SET status='PENDING_ISSUE', target_repo_id=$2, target_remote_url=$3,
                   affected_task_ids=$4::jsonb, lease_token=$5, lease_until=$6::timestamptz, updated_at=$7
               WHERE id=$1
               RETURNING *`,
              [
                existing.id,
                resolution.targetRepo.id,
                resolution.targetRepo.remote_url,
                JSON.stringify(mergedTasks),
                leaseToken,
                leaseUntilIso,
                input.now,
              ],
            )
          ).rows[0]
          if (updated === undefined) return { mode: 'in_flight' as const }
          return { mode: 'need_issue' as const, incident: mapIncidentRow(updated) }
        }
        await c.query(
          `UPDATE managed_systemic_incident
           SET affected_task_ids=$2::jsonb, updated_at=$3
           WHERE id=$1`,
          [existing.id, JSON.stringify(mergedTasks), input.now],
        )
        return { mode: 'investigating' as const, incident: existing }
      }

      // UNCERTAIN_ISSUE 或租约已过期的 PENDING_ISSUE：认领租约并由控制面去重对账
      const leaseExpired =
        existing.lease_until === null ||
        Date.parse(existing.lease_until) <= nowMs ||
        Number.isNaN(Date.parse(existing.lease_until))
      if (existing.status === 'UNCERTAIN_ISSUE' || leaseExpired) {
        const reclaimed = (
          await c.query<Record<string, unknown>>(
            `UPDATE managed_systemic_incident
             SET affected_task_ids=$2::jsonb, lease_token=$3, lease_until=$4::timestamptz, updated_at=$5
             WHERE id=$1
             RETURNING *`,
            [existing.id, JSON.stringify(mergedTasks), leaseToken, leaseUntilIso, input.now],
          )
        ).rows[0]
        if (reclaimed !== undefined) {
          return { mode: 'need_issue' as const, incident: mapIncidentRow(reclaimed) }
        }
      }
      return { mode: 'in_flight' as const }
    }

    // 检查目标仓库并发预算
    if (resolution.kind === 'authorized_repo') {
      const openCnt =
        (
          await c.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM managed_systemic_incident
             WHERE target_repo_id = $1 AND status = ANY($2::text[])`,
            [resolution.targetRepo.id, OPEN_BUDGET_STATUSES],
          )
        ).rows[0]?.cnt ?? 0
      if (openCnt >= maxOpenBudget) {
        return { mode: 'budget_exhausted' as const }
      }
    }

    const priorRows = (
      await c.query<{
        id: string
        status: SystemicIncidentStatus
        component_fingerprint: ComponentVersionSnapshot
        attribution: SystemicFaultAttribution
        fix_evidence: SystemicFixEvidence | null
      }>(
        `SELECT id, status, component_fingerprint, attribution, fix_evidence
         FROM managed_systemic_incident
         WHERE fingerprint=$1
         ORDER BY created_at ASC, id ASC`,
        [fingerprint],
      )
    ).rows
    const recurrence = evaluateSystemicRecurrenceEligibility({
      priors: priorRows.map((p) => ({
        id: p.id,
        status: p.status,
        component_fingerprint: (p.component_fingerprint ?? {}) as ComponentVersionSnapshot,
        attribution: p.attribution,
        fix_merge_sha: p.fix_evidence?.mergeSha ?? null,
      })),
      currentComponents: input.componentVersions,
      config: cfg,
    })
    if (!recurrence.allowed) {
      await ticketEvent(c, input.latestTaskId, 'ManagedSupervisorSystemicRecurrenceBlocked', {
        fingerprint,
        rootCauseCode: input.rootCauseCode,
        reasonCode: recurrence.reasonCode,
        detail: recurrence.detail,
        priorEpochs: priorRows.length,
      })
      return {
        mode: 'recurrence_blocked' as const,
        detail: recurrence.detail,
      }
    }
    const specForInsert =
      recurrence.lineage === null
        ? requiredSpec
        : { ...requiredSpec, recurrence_lineage: recurrence.lineage }
    const idempotencyKey = buildSystemicIdempotencyKey({
      fingerprint,
      epoch: recurrence.nextEpoch,
    })
    const issueMarker = buildSystemicIssueMarker(idempotencyKey, fingerprint)
    const incidentId = randomUUID()

    if (resolution.kind === 'hold_investigate') {
      const inserted = (
        await c.query<Record<string, unknown>>(
          `INSERT INTO managed_systemic_incident(
             id, idempotency_key, fingerprint, attribution, root_cause_code, origin_repo_id,
             status, issue_marker, component_fingerprint, required_fix_spec,
             affected_task_ids, max_recovery_failures, wait_deadline_at, last_error,
             created_at, updated_at
           ) VALUES(
             $1, $2, $3, $4, $5, $6,
             'INVESTIGATING', $7, $8::jsonb, $9::jsonb,
             $10::jsonb, $11, $12::timestamptz, $13,
             $14::timestamptz, $14::timestamptz
           ) RETURNING *`,
          [
            incidentId,
            idempotencyKey,
            fingerprint,
            confirmed.attribution,
            input.rootCauseCode,
            input.originRepoId,
            issueMarker,
            JSON.stringify(input.componentVersions),
            JSON.stringify(specForInsert),
            JSON.stringify(candidateTaskIds),
            maxRecoveryFailures,
            waitDeadlineAt,
            confirmed.reason,
            input.now,
          ],
        )
      ).rows[0]
      await ticketEvent(c, input.latestTaskId, 'ManagedSupervisorSystemicInvestigating', {
        incidentId,
        attribution: confirmed.attribution,
        rootCauseCode: input.rootCauseCode,
        fingerprint,
        reason: resolution.reason,
      })
      return {
        mode: 'investigating' as const,
        incident: mapIncidentRow(inserted as Record<string, unknown>),
      }
    }

    if (resolution.kind === 'external_wait') {
      const cooldownMs = Math.max(
        0,
        cfg.externalDependencyRetryCooldownMs ?? DEFAULT_EXTERNAL_DEPENDENCY_COOLDOWN_MS,
      )
      const nextProbeAt = new Date(nowMs + cooldownMs).toISOString()
      const inserted = (
        await c.query<Record<string, unknown>>(
          `INSERT INTO managed_systemic_incident(
             id, idempotency_key, fingerprint, attribution, root_cause_code, origin_repo_id,
             status, issue_marker, component_fingerprint, required_fix_spec,
             affected_task_ids, max_recovery_failures, next_probe_at, wait_deadline_at,
             created_at, updated_at
           ) VALUES(
             $1, $2, $3, 'external_dependency', $4, $5,
             'EXTERNAL_WAIT', $6, $7::jsonb, $8::jsonb,
             $9::jsonb, $10, $11::timestamptz, $12::timestamptz,
             $13::timestamptz, $13::timestamptz
           ) RETURNING *`,
          [
            incidentId,
            idempotencyKey,
            fingerprint,
            input.rootCauseCode,
            input.originRepoId,
            issueMarker,
            JSON.stringify(input.componentVersions),
            JSON.stringify(specForInsert),
            JSON.stringify(candidateTaskIds),
            maxRecoveryFailures,
            nextProbeAt,
            waitDeadlineAt,
            input.now,
          ],
        )
      ).rows[0]
      const incidentRow = mapIncidentRow(inserted as Record<string, unknown>)
      const linkedTaskIds = await stampSystemicWaitInTx(c, {
        incident: incidentRow,
        tasks: preflight.candidates,
        diagnosis: input.diagnosis,
        now: input.now,
        waitDeadlineAt,
        nextProbeAt,
      })
      return {
        mode: 'external_wait' as const,
        incident: incidentRow,
        linkedTaskIds,
      }
    }

    const inserted = (
      await c.query<Record<string, unknown>>(
        `INSERT INTO managed_systemic_incident(
           id, idempotency_key, fingerprint, attribution, root_cause_code, origin_repo_id,
           target_repo_id, target_remote_url, status, issue_marker,
           component_fingerprint, required_fix_spec, affected_task_ids,
           max_recovery_failures, wait_deadline_at, lease_token, lease_until,
           created_at, updated_at
         ) VALUES(
           $1, $2, $3, $4, $5, $6,
           $7, $8, 'PENDING_ISSUE', $9,
           $10::jsonb, $11::jsonb, $12::jsonb,
           $13, $14::timestamptz, $15, $16::timestamptz,
           $17::timestamptz, $17::timestamptz
         ) RETURNING *`,
        [
          incidentId,
          idempotencyKey,
          fingerprint,
          confirmed.attribution,
          input.rootCauseCode,
          input.originRepoId,
          resolution.targetRepo.id,
          resolution.targetRepo.remote_url,
          issueMarker,
          JSON.stringify(input.componentVersions),
          JSON.stringify(specForInsert),
          JSON.stringify(candidateTaskIds),
          maxRecoveryFailures,
          waitDeadlineAt,
          leaseToken,
          leaseUntilIso,
          input.now,
        ],
      )
    ).rows[0]
    return {
      mode: 'need_issue' as const,
      incident: mapIncidentRow(inserted as Record<string, unknown>),
    }
  })

  if (claimed.mode === 'recurrence_blocked') {
    return {
      outcome: 'budget_exhausted',
      issueNumber: null,
      reason: claimed.detail,
    }
  }

  if (claimed.mode === 'budget_exhausted') {
    return {
      outcome: 'budget_exhausted',
      issueNumber: null,
      reason: `目标仓库当前开放系统修复单数已达上限（${maxOpenBudget}）`,
    }
  }
  if (claimed.mode === 'in_flight') {
    return {
      outcome: 'not_ready',
      issueNumber: null,
      reason: '同指纹系统修复单正由另一并发监督者创建中',
    }
  }
  if (claimed.mode === 'investigating') {
    return {
      outcome: 'investigating',
      incidentId: claimed.incident.id,
      issueNumber: null,
      reason: resolution.kind === 'hold_investigate' ? resolution.reason : confirmed.reason,
    }
  }
  if (claimed.mode === 'external_wait') {
    return {
      outcome: 'external_wait',
      incidentId: claimed.incident.id,
      issueNumber: null,
      linkedTaskIds: claimed.linkedTaskIds,
      reason: '外部依赖不可用已聚合为有界探针等待',
    }
  }
  if (claimed.mode === 'attached_open') {
    return {
      outcome: 'linked',
      incidentId: claimed.incident.id,
      issueNumber: claimed.incident.issue_number,
      targetRepoId: claimed.incident.target_repo_id,
      linkedTaskIds: claimed.linkedTaskIds,
    }
  }

  // mode === 'need_issue'：先按 marker 远端判重，必要时创建 Issue，失败或不确定转 UNCERTAIN_ISSUE
  if (input.issueGateway === undefined || resolution.kind !== 'authorized_repo') {
    return { outcome: 'not_ready', issueNumber: null }
  }
  const issueOutcome = await createOrReconcileSystemicIssue({
    incident: claimed.incident,
    leaseToken,
    issueGateway: input.issueGateway,
    targetLabels: resolution.targetLabels,
    affectedTasks: preflight.candidates,
    diagnosis: input.diagnosis,
    now: input.now,
    waitDeadlineAt,
  })
  if (issueOutcome === null) {
    return {
      outcome: 'not_ready',
      incidentId: claimed.incident.id,
      issueNumber: null,
      reason: '远端系统修复单创建结果不确定，已记录 UNCERTAIN_ISSUE 等待下轮对账',
    }
  }

  const latestCandidates = await asRole('keel_control', async (c) => {
    const refreshed = await findActiveSystemicCandidatesInTx(c, {
      fingerprint,
      scopeRepoId: scopeRepoForQuery,
      now: input.now,
      ...(cfg.maxDiagnosisAgeMs === undefined ? {} : { maxDiagnosisAgeMs: cfg.maxDiagnosisAgeMs }),
    })
    const byId = new Map<string, ManagedTicketTask>()
    for (const row of [...preflight.candidates, ...refreshed]) {
      byId.set(row.id, row)
    }
    return [...byId.values()]
  })

  const linkedTaskIds = await asRole('keel_control', async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`systemic:${fingerprint}`])
    return stampSystemicWaitInTx(c, {
      incident: issueOutcome,
      tasks: latestCandidates,
      diagnosis: input.diagnosis,
      now: input.now,
      waitDeadlineAt: issueOutcome.wait_deadline_at ?? waitDeadlineAt,
      nextProbeAt: null,
    })
  })

  return {
    outcome: 'linked',
    incidentId: issueOutcome.id,
    issueNumber: issueOutcome.issue_number,
    targetRepoId: issueOutcome.target_repo_id,
    linkedTaskIds,
  }
}

function buildSanitizedSystemicIssueBody(input: {
  readonly incident: SystemicIncidentRow
  readonly affectedTasks: readonly ManagedTicketTask[]
  readonly diagnosis: string
}): string {
  const spec = input.incident.required_fix_spec
  const comp = input.incident.component_fingerprint
  const taskLines = input.affectedTasks
    .slice(0, 12)
    .map(
      (t) =>
        `- 仓库 \`${t.repo_id}\` · 任务 \`${t.id}\`（阶段 \`${t.current_stage}\` / 状态 \`${t.status}\`）：${sanitizeSystemicText(t.last_error ?? '无摘要', 160)}`,
    )
    .join('\n')
  const affectedRepoCount = new Set(input.affectedTasks.map((t) => t.repo_id)).size
  const versionLine = [
    comp.keel ? `keel=${comp.keel}` : null,
    comp.jstack ? `jstack=${comp.jstack}` : null,
    comp.jspace ? `jspace=${comp.jspace}` : null,
  ]
    .filter((s): s is string => s !== null)
    .join(', ')

  return [
    '## 系统性故障汇总（由天问自治监督器受控跨仓聚合生成）',
    '',
    `- 责任归属：\`${input.incident.attribution}\``,
    `- 根因标识：\`${input.incident.root_cause_code}\``,
    `- 幂等键：\`${input.incident.idempotency_key}\``,
    `- 影响任务/仓库：${input.affectedTasks.length} 个任务 / ${affectedRepoCount} 个仓库`,
    ...(versionLine !== '' ? [`- 组件版本指纹：\`${versionLine}\``] : []),
    ...(spec.requiredVersion ? [`- 兼容修复目标版本：\`>= ${spec.requiredVersion}\``] : []),
    ...(spec.requiredCapability ? [`- 所需运行能力：\`${spec.requiredCapability}\``] : []),
    ...(spec.fixProbeHint
      ? [`- 定向验证提示：${sanitizeSystemicText(spec.fixProbeHint, 240)}`]
      : []),
    ...(spec.recurrence_lineage === undefined
      ? []
      : [
          `- 历史复发渊源：epoch ${spec.recurrence_lineage.priorEpochs + 1}（前序台账 \`${spec.recurrence_lineage.previousIncidentId}\`，前态 \`${spec.recurrence_lineage.previousStatus}\`）`,
        ]),
    `- 诊断摘要：${sanitizeSystemicText(input.diagnosis, 800)}`,
    '',
    '### 受影响任务（已脱敏）',
    ...(taskLines !== ''
      ? [taskLines]
      : [`- 影响任务数：${input.incident.affected_task_ids.length}`]),
    '',
    '### 恢复门禁（以修复证据而非仅关闭 Issue 驱动）',
    '控制面恢复原任务前将依次核验：1) 非取消/重复关闭且关联修复 PR 已合入目标分支；2) 修复 PR 必要 CI 全绿；3) 当前运行组件兼容版本/能力已实际加载生效；4) 原故障定向探针实测通过。',
    '',
    input.incident.issue_marker,
  ].join('\n')
}

async function createOrReconcileSystemicIssue(input: {
  readonly incident: SystemicIncidentRow
  readonly leaseToken: string
  readonly issueGateway: IssueGateway
  readonly targetLabels: readonly string[]
  readonly affectedTasks: readonly ManagedTicketTask[]
  readonly diagnosis: string
  readonly now: string
  readonly waitDeadlineAt: string
}): Promise<SystemicIncidentRow | null> {
  const remoteUrl = input.incident.target_remote_url
  if (remoteUrl === null) return null

  let snapshot: IssueBodySnapshot | null = null
  if (input.issueGateway.findOpenIssueByMarker !== undefined) {
    const found = await input.issueGateway.findOpenIssueByMarker(
      remoteUrl,
      input.incident.issue_marker,
    )
    if (!found.ok) {
      await markIncidentUncertainInTx(
        input.incident.id,
        input.leaseToken,
        `查重远端 Issue 失败：${sanitizeSystemicText(found.error.detail, 300)}`,
        input.now,
      )
      return null
    }
    snapshot = found.value
  }

  if (snapshot === null) {
    if (input.issueGateway.createIssue === undefined) return null
    const repoCount = new Set(input.affectedTasks.map((t) => t.repo_id)).size
    const title = `[${input.affectedTasks.length >= 3 || repoCount >= 2 ? 'P0' : 'P1'}] [${input.incident.attribution}] 系统性根因修复：${sanitizeSystemicText(input.incident.root_cause_code, 72)}`
    const body = buildSanitizedSystemicIssueBody({
      incident: input.incident,
      affectedTasks: input.affectedTasks,
      diagnosis: input.diagnosis,
    })

    let createdResult: Awaited<ReturnType<NonNullable<IssueGateway['createIssue']>>>
    try {
      createdResult = await input.issueGateway.createIssue(remoteUrl, {
        title,
        body,
        labels: input.targetLabels,
      })
    } catch (error) {
      await markIncidentUncertainInTx(
        input.incident.id,
        input.leaseToken,
        `创建 Issue 异常（结果不确定）：${sanitizeSystemicText(error instanceof Error ? error.message : String(error), 300)}`,
        input.now,
      )
      return null
    }

    if (!createdResult.ok) {
      await markIncidentUncertainInTx(
        input.incident.id,
        input.leaseToken,
        `创建 Issue 失败或响应丢失：${sanitizeSystemicText(createdResult.error.detail, 300)}`,
        input.now,
      )
      return null
    }
    snapshot = createdResult.value
  }

  const adopted = snapshot
  const updated = await asRole('keel_control', async (c) => {
    const row = (
      await c.query<Record<string, unknown>>(
        `UPDATE managed_systemic_incident
         SET status='OPEN',
             issue_number=$3,
             issue_title=$4,
             wait_deadline_at=COALESCE(wait_deadline_at, $5::timestamptz),
             last_error=NULL,
             lease_token=NULL,
             lease_until=NULL,
             updated_at=$6
         WHERE id=$1 AND lease_token=$2
         RETURNING *`,
        [
          input.incident.id,
          input.leaseToken,
          adopted.number,
          adopted.title,
          input.waitDeadlineAt,
          input.now,
        ],
      )
    ).rows[0]
    return row === undefined ? null : mapIncidentRow(row)
  })
  return updated
}

async function markIncidentUncertainInTx(
  incidentId: string,
  leaseToken: string,
  reason: string,
  now: string,
): Promise<void> {
  await asRole('keel_control', (c) =>
    c.query(
      `UPDATE managed_systemic_incident
       SET status='UNCERTAIN_ISSUE',
           last_error=$3,
           lease_token=NULL,
           lease_until=NULL,
           updated_at=$4
       WHERE id=$1 AND lease_token=$2`,
      [incidentId, leaseToken, sanitizeSystemicText(reason, 400), now],
    ),
  )
}

async function loadLocalFixWorkflowPrFacts(
  targetRepoId: string,
  issueNumber: number,
): Promise<{
  readonly fixWorkflowId: string | null
  readonly linkedPrs: readonly IssueLinkedPullRequestRef[]
  readonly localChecksByPr: ReadonlyMap<
    number,
    {
      readonly headSha: string
      readonly status: string
      readonly requiredChecks: readonly string[]
      readonly observedPassed: boolean | null
      readonly observedFailedChecks: readonly string[]
    }
  >
}> {
  return asRole('keel_control', async (c) => {
    const wfRow = (
      await c.query<{ id: string }>(
        `SELECT id FROM managed_workflow
         WHERE repo_id=$1
           AND (external_issue LIKE $2 OR external_issue = $3)
           AND status <> 'CANCELLED'
         ORDER BY created_at DESC LIMIT 1`,
        [targetRepoId, `%#${issueNumber}`, `#${issueNumber}`],
      )
    ).rows[0]

    const targetRows = (
      await c.query<{
        pr_number: number
        pr_url: string
        head_sha: string
        status: string
        required_checks: unknown
        evidence_digest: string | null
        failure_kind: string | null
        task_status: string
        obs_failed_checks: readonly string[] | null
        obs_passed_checks: readonly string[] | null
      }>(
        `SELECT ct.pr_number, ct.pr_url, ct.head_sha, ct.status, ct.required_checks,
                ct.evidence_digest, ct.failure_kind, t.status AS task_status,
                obs.failed_checks AS obs_failed_checks,
                obs.passed_checks AS obs_passed_checks
         FROM managed_workflow w
         JOIN managed_workflow_node n
           ON n.workflow_id = w.id AND n.graph_version = w.current_graph_version
         JOIN managed_ticket_task t ON t.id = n.ticket_task_id
         JOIN managed_check_target ct ON ct.task_id = t.id
         LEFT JOIN LATERAL (
           SELECT
             ARRAY_AGG(o.check_name) FILTER (
               WHERE lower(o.conclusion) NOT IN ('success', 'skipped', 'neutral')
             ) AS failed_checks,
             ARRAY_AGG(o.check_name) FILTER (
               WHERE lower(o.conclusion) IN ('success', 'skipped', 'neutral')
             ) AS passed_checks
           FROM managed_check_observation o
           WHERE o.target_id = ct.id
             AND o.head_sha = ct.head_sha
             AND o.attempt = (
               SELECT MAX(o2.attempt)
               FROM managed_check_observation o2
               WHERE o2.target_id = ct.id AND o2.head_sha = ct.head_sha
             )
         ) obs ON true
         WHERE w.repo_id = $1
           AND (w.external_issue LIKE $2 OR w.external_issue = $3)
         ORDER BY ct.updated_at DESC`,
        [targetRepoId, `%#${issueNumber}`, `#${issueNumber}`],
      )
    ).rows

    const linkedPrs: IssueLinkedPullRequestRef[] = []
    const localChecksByPr = new Map<
      number,
      {
        readonly headSha: string
        readonly status: string
        readonly requiredChecks: readonly string[]
        readonly observedPassed: boolean | null
        readonly observedFailedChecks: readonly string[]
      }
    >()

    for (const row of targetRows) {
      const reqChecks = Array.isArray(row.required_checks)
        ? row.required_checks.filter((v): v is string => typeof v === 'string')
        : []
      const failedNames = Array.isArray(row.obs_failed_checks)
        ? row.obs_failed_checks.filter((v): v is string => typeof v === 'string')
        : []
      const passedNames = Array.isArray(row.obs_passed_checks)
        ? row.obs_passed_checks.filter((v): v is string => typeof v === 'string')
        : []
      const obsPassed =
        row.status === 'READY' &&
        row.evidence_digest !== null &&
        row.failure_kind === null &&
        failedNames.length === 0
          ? true
          : failedNames.length > 0
            ? false
            : passedNames.length > 0
              ? true
              : null
      if (!localChecksByPr.has(row.pr_number)) {
        localChecksByPr.set(row.pr_number, {
          headSha: row.head_sha,
          status: row.status,
          requiredChecks: reqChecks,
          observedPassed: obsPassed,
          observedFailedChecks: failedNames,
        })
      }
      linkedPrs.push({
        number: row.pr_number,
        url: row.pr_url,
        headSha: row.head_sha,
        ...(row.task_status === 'MERGED' || row.task_status === 'DONE'
          ? { merged: true, state: 'closed' as const }
          : {}),
      })
    }

    return {
      fixWorkflowId: wfRow?.id ?? null,
      linkedPrs,
      localChecksByPr,
    }
  })
}

export async function defaultSystemicFaultProbe(
  input: SystemicFaultProbeInput,
): Promise<SystemicFaultProbeResult> {
  if (input.attribution === 'external_dependency') {
    return {
      passed: false,
      probeKind: 'not_configured',
      faultEliminationVerified: false,
      summary: 'not_configured: 未配置外部依赖健康探针',
      detail:
        'not_configured: external_dependency 恢复必须提供实测通过的 systemicFaultProbe，拒绝无探针自动恢复',
      checkedAt: input.now,
    }
  }
  const hint = input.requiredSpec.fixProbeHint?.trim() ?? ''
  if (hint.startsWith('requires_custom_probe')) {
    return {
      passed: false,
      probeKind: 'not_configured',
      faultEliminationVerified: false,
      summary: 'not_configured: 需要专用故障回放探针',
      detail: `not_configured: 故障诊断要求执行专用探针 (${hint})，当前未配置`,
      checkedAt: input.now,
    }
  }
  if (input.fixMergeSha === null || !SHA40_RE.test(input.fixMergeSha)) {
    return {
      passed: false,
      probeKind: 'not_configured',
      faultEliminationVerified: false,
      summary: '缺少有效合并提交 SHA，探针拒绝放行',
      checkedAt: input.now,
    }
  }
  // 核验受影响任务的工作区状态仍然健康存在且无遗留漂移（若本地目录已被清理也拒绝盲目恢复）
  const tasks = await asRole('keel_control', (c) =>
    c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id = ANY($1::uuid[])', [
      input.affectedTaskIds,
    ]),
  )
  for (const task of tasks.rows) {
    const assessment = await asRole('keel_control', (c) => assessTicketResumeWorktree(c, task))
    if (assessment.kind === 'missing_worktree') {
      return {
        passed: false,
        probeKind: 'baseline_workspace_and_sha',
        faultEliminationVerified: false,
        summary: '受影响任务工作区缺失',
        detail: assessment.detail,
        checkedAt: input.now,
      }
    }
  }

  const rootCauseUpper = input.rootCauseCode.toUpperCase()
  const reqCap = (input.requiredSpec.requiredCapability ?? '').trim().toLowerCase()
  const loadedVer = extractComponentVersionFor(input.attribution, input.componentVersions)

  if (reqCap === 'git_merge_proof' || /GIT_CAPABILITY|MERGE_TREE|GIT_MERGE/.test(rootCauseUpper)) {
    const gitCap = await probeHostGitCapability()
    if (!gitCap.ready) {
      return {
        passed: false,
        probeKind: 'targeted',
        faultEliminationVerified: false,
        summary: `定向探针失败：宿主 Git 合并证明能力未就绪 (${gitCap.detail})`,
        detail: gitCap.detail,
        checkedAt: input.now,
      }
    }
    return {
      passed: true,
      probeKind: 'targeted',
      faultEliminationVerified: true,
      provenFacts: ['fix_merge_sha_valid', 'affected_worktrees_intact', 'host_git_merge_ready'],
      summary: `定向探针通过（targeted）：Git 合并能力就绪 (${gitCap.versionText ?? 'ok'}) 且 SHA ${input.fixMergeSha.slice(0, 8)} / 工作区有效`,
      checkedAt: input.now,
    }
  }

  if (reqCap === 'db_schema' || /DB_SCHEMA|MIGRATION/.test(rootCauseUpper)) {
    try {
      await asRole('keel_control', (c) =>
        c.query(
          `SELECT status,reason_code,detail,checkpoint,instance_id,pid,started_at,last_success_at
           FROM worker_health LIMIT 0`,
        ),
      )
    } catch (error) {
      return {
        passed: false,
        probeKind: 'targeted',
        faultEliminationVerified: false,
        summary: '定向探针失败：数据库控制面 schema 探测异常',
        detail: error instanceof Error ? error.message : String(error),
        checkedAt: input.now,
      }
    }
    return {
      passed: true,
      probeKind: 'targeted',
      faultEliminationVerified: true,
      provenFacts: ['fix_merge_sha_valid', 'affected_worktrees_intact', 'control_schema_ready'],
      summary: `定向探针通过（targeted）：数据库控制面 schema 可查询且修复提交 ${input.fixMergeSha.slice(0, 8)} 有效`,
      checkedAt: input.now,
    }
  }

  if (reqCap === 'service_lock_liveness' || /SERVICE_LOCK|HEARTBEAT/.test(rootCauseUpper)) {
    const live = await asRole('keel_control', async (c) => {
      const r = await c.query<{ fresh: boolean; lock_held: boolean }>(
        `SELECT
           EXISTS(
             SELECT 1 FROM worker_health
             WHERE name='service' AND status='RUNNING'
               AND last_seen_at BETWEEN statement_timestamp() - interval '30 seconds' AND statement_timestamp()
           ) AS fresh,
           EXISTS(
             SELECT 1 FROM pg_locks
             WHERE locktype='advisory'
               AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
               AND classid=$1::oid AND objid=$2::oid AND objsubid=2
               AND mode='ExclusiveLock' AND granted
           ) AS lock_held`,
        [RESIDENT_LOCK_CLASS_ID, RESIDENT_LOCK_OBJ_IDS['keel-service']],
      )
      return r.rows[0]
    })
    if (live?.fresh !== true || live.lock_held !== true) {
      return {
        passed: false,
        probeKind: 'targeted',
        faultEliminationVerified: false,
        summary: `定向探针失败：service 30s 心跳=${live?.fresh === true}、keel-service 锁=${live?.lock_held === true}`,
        checkedAt: input.now,
      }
    }
    return {
      passed: true,
      probeKind: 'targeted',
      faultEliminationVerified: true,
      provenFacts: [
        'fix_merge_sha_valid',
        'affected_worktrees_intact',
        'service_lock_and_heartbeat_live',
      ],
      summary: `定向探针通过（targeted）：service 心跳与常驻锁活跃（${loadedVer ?? 'repo-fix'}）`,
      checkedAt: input.now,
    }
  }

  const rawReqCap = (input.requiredSpec.requiredCapability ?? '').trim()
  if (
    rawReqCap !== '' &&
    input.componentVersions.capabilities?.[rawReqCap] !== true &&
    input.componentVersions.capabilities?.[reqCap] !== true
  ) {
    return {
      passed: false,
      probeKind: 'not_configured',
      faultEliminationVerified: false,
      summary: `定向探针未通过：所需能力 ${rawReqCap} 未配置专用探针且未在运行时 capabilities 中确认生效`,
      detail: `requiredCapability=${rawReqCap} unverified`,
      checkedAt: input.now,
    }
  }

  // 通用仓库基线校验仅证明合并 SHA 与受影响工作区存在，不伪称已完成专用故障回放验证
  return {
    passed: true,
    probeKind: 'baseline_workspace_and_sha',
    faultEliminationVerified: false,
    provenFacts: ['fix_merge_sha_valid', 'affected_worktrees_intact'],
    summary: `基线探针通过（baseline_workspace_and_sha）：提交 ${input.fixMergeSha.slice(0, 8)} 与工作区现场有效（${loadedVer ?? 'repo-fix'}；未执行专用故障回放）`,
    checkedAt: input.now,
  }
}

export interface ReconcileSystemicResult {
  readonly kind:
    | 'systemic_reconciled'
    | 'systemic_deployment_pending'
    | 'systemic_recovery_blocked'
    | 'systemic_isolated'
  readonly incidentId: string
  readonly issueNumber: number | null
  readonly taskId?: string
  readonly action: string
  readonly status: string
  readonly detail: string
}

async function emitEventOnIncidentTasksInTx(
  c: PoolClient,
  taskIds: readonly string[],
  type: string,
  payload: unknown,
): Promise<void> {
  if (taskIds.length === 0) return
  const existing = (
    await c.query<{ id: string }>(`SELECT id FROM managed_ticket_task WHERE id = ANY($1::uuid[])`, [
      taskIds,
    ])
  ).rows
  for (const row of existing) {
    await ticketEvent(c, row.id, type, payload)
  }
}

async function collectAndEvaluateIncident(input: {
  readonly incident: SystemicIncidentRow
  readonly issueGateway?: IssueGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly componentVersions?:
    | ComponentVersionSnapshot
    | (() => Promise<ComponentVersionSnapshot> | ComponentVersionSnapshot)
  readonly runtimeVersion?: string
  readonly systemicFaultProbe?: SystemicFaultProbe
  readonly upgradeChannel?: SystemicUpgradeChannel
  readonly now: string
}): Promise<{
  readonly decision: SystemicRecoveryDecision
  readonly fixWorkflowId: string | null
  readonly components: ComponentVersionSnapshot
  readonly upgradeOutcome?: SystemicUpgradeOutcome
  readonly transientError?: string
}> {
  const { incident } = input
  let components = await resolveLiveComponentVersions(
    input.componentVersions,
    input.runtimeVersion,
    input.now,
  )

  if (incident.attribution === 'external_dependency') {
    const probeInput: SystemicFaultProbeInput = {
      incidentId: incident.id,
      attribution: incident.attribution,
      rootCauseCode: incident.root_cause_code,
      fingerprint: incident.fingerprint,
      targetRepoId: null,
      targetRemoteUrl: null,
      issueNumber: null,
      fixPrNumber: null,
      fixMergeSha: null,
      componentVersions: components,
      requiredSpec: incident.required_fix_spec,
      affectedTaskIds: incident.affected_task_ids,
      now: input.now,
    }
    const probeResult = await (input.systemicFaultProbe ?? defaultSystemicFaultProbe)(probeInput)
    return {
      decision: evaluateSystemicRecoveryEvidence({
        attribution: incident.attribution,
        issue: null,
        linkedPullRequests: [],
        requiredSpec: incident.required_fix_spec,
        currentComponents: components,
        checksVerified: false,
        passedChecks: [],
        failedChecks: [],
        fixMergedToTargetBranch: false,
        probeResult,
        now: input.now,
      }),
      fixWorkflowId: null,
      components,
    }
  }

  if (
    input.issueGateway?.getIssue === undefined ||
    incident.target_remote_url === null ||
    incident.target_repo_id === null ||
    incident.issue_number === null
  ) {
    return {
      decision: evaluateSystemicRecoveryEvidence({
        attribution: incident.attribution,
        issue: null,
        linkedPullRequests: [],
        requiredSpec: incident.required_fix_spec,
        currentComponents: components,
        checksVerified: false,
        passedChecks: [],
        failedChecks: [],
        fixMergedToTargetBranch: false,
        probeResult: null,
        now: input.now,
      }),
      fixWorkflowId: incident.fix_workflow_id,
      components,
      transientError: '缺少 IssueGateway.getIssue 或目标仓库信息',
    }
  }

  const issueRes = await input.issueGateway.getIssue(
    incident.target_remote_url,
    incident.issue_number,
  )
  if (!issueRes.ok) {
    return {
      decision: evaluateSystemicRecoveryEvidence({
        attribution: incident.attribution,
        issue: null,
        linkedPullRequests: [],
        requiredSpec: incident.required_fix_spec,
        currentComponents: components,
        checksVerified: false,
        passedChecks: [],
        failedChecks: [],
        fixMergedToTargetBranch: false,
        probeResult: null,
        now: input.now,
      }),
      fixWorkflowId: incident.fix_workflow_id,
      components,
      transientError: sanitizeSystemicText(issueRes.error.detail, 300),
    }
  }
  const issueSnapshot = issueRes.value

  const localFacts = await loadLocalFixWorkflowPrFacts(
    incident.target_repo_id,
    incident.issue_number,
  )
  let remoteLinkedPrs: readonly IssueLinkedPullRequestRef[] = []
  if (input.issueGateway.listLinkedPullRequests !== undefined) {
    const timelineRes = await input.issueGateway.listLinkedPullRequests(
      incident.target_remote_url,
      incident.issue_number,
    )
    if (timelineRes.ok) remoteLinkedPrs = timelineRes.value
  }

  const prMap = new Map<number, IssueLinkedPullRequestRef>()
  for (const ref of [
    ...localFacts.linkedPrs,
    ...(issueSnapshot.linkedPullRequests ?? []),
    ...remoteLinkedPrs,
  ]) {
    const prev = prMap.get(ref.number)
    prMap.set(ref.number, { ...prev, ...ref })
  }

  const enrichedPrs: IssueLinkedPullRequestRef[] = []
  const targetRepoRow = (
    await asRole('keel_control', (c) =>
      c.query<{ default_branch: string }>('SELECT default_branch FROM repo WHERE id=$1 LIMIT 1', [
        incident.target_repo_id,
      ]),
    )
  ).rows[0]

  for (const ref of prMap.values()) {
    if (input.pullRequestStates !== undefined) {
      const prRes = await input.pullRequestStates.getPullRequest({
        repoId: incident.target_repo_id,
        remoteUrl: incident.target_remote_url,
        number: ref.number,
      })
      if (prRes.ok) {
        enrichedPrs.push({
          number: ref.number,
          url: prRes.value.url,
          state: prRes.value.state,
          merged: prRes.value.merged,
          mergeCommitSha: prRes.value.mergeSha ?? ref.mergeCommitSha ?? null,
          headSha: prRes.value.headSha ?? ref.headSha ?? null,
          ...(prRes.value.baseBranch === undefined ? {} : { baseBranch: prRes.value.baseBranch }),
          ...(prRes.value.headBranch === undefined ? {} : { headBranch: prRes.value.headBranch }),
        })
        continue
      }
    }
    enrichedPrs.push(ref)
  }

  const mergedPr = selectMergedFixPr(enrichedPrs)
  const defaultBranch = targetRepoRow?.default_branch
  const fixMergedToTargetBranch =
    mergedPr !== null &&
    (mergedPr.baseBranch !== undefined
      ? defaultBranch !== undefined && mergedPr.baseBranch === defaultBranch
      : input.pullRequestStates === undefined)

  let checksVerified = false
  const passedChecks: string[] = []
  const failedChecks: string[] = []

  if (mergedPr !== null && fixMergedToTargetBranch) {
    const localTarget = localFacts.localChecksByPr.get(mergedPr.number)
    const headSha = mergedPr.headSha ?? localTarget?.headSha ?? null
    const expectedChecks = localTarget?.requiredChecks ?? []

    if (input.requiredChecks !== undefined && headSha !== null && SHA40_RE.test(headSha)) {
      const obs = await input.requiredChecks.observeRequiredChecks({
        repoId: incident.target_repo_id,
        remoteUrl: incident.target_remote_url,
        prNumber: mergedPr.number,
        expectedHeadSha: headSha,
        requiredChecks: expectedChecks,
        observedAt: input.now,
      })
      if (obs.ok) {
        const checkByName = new Map(obs.value.checks.map((ck) => [ck.name, ck]))
        if (expectedChecks.length > 0) {
          let allOk = true
          for (const reqName of expectedChecks) {
            const fact = checkByName.get(reqName)
            if (fact === undefined) {
              allOk = false
              failedChecks.push(`${reqName}(missing)`)
            } else if (!['success', 'skipped', 'neutral'].includes(fact.conclusion.toLowerCase())) {
              allOk = false
              failedChecks.push(`${reqName}(${fact.conclusion})`)
            } else {
              passedChecks.push(reqName)
            }
          }
          checksVerified = allOk
        } else if (obs.value.checks.length > 0) {
          let allOk = true
          for (const fact of obs.value.checks) {
            if (['success', 'skipped', 'neutral'].includes(fact.conclusion.toLowerCase())) {
              passedChecks.push(fact.name)
            } else {
              allOk = false
              failedChecks.push(`${fact.name}(${fact.conclusion})`)
            }
          }
          checksVerified = allOk
        }
      }
    }

    if (
      !checksVerified &&
      failedChecks.length === 0 &&
      localTarget !== undefined &&
      localTarget.status === 'READY' &&
      (headSha === null || localTarget.headSha === headSha) &&
      localTarget.observedPassed !== false &&
      localTarget.observedFailedChecks.length === 0
    ) {
      checksVerified = true
      passedChecks.push(
        ...(localTarget.requiredChecks.length > 0 ? localTarget.requiredChecks : ['local-gate']),
      )
    }
  }

  const candidateMergeSha = mergedPr?.mergeCommitSha ?? null
  let appliedUpgradeReceipt =
    candidateMergeSha !== null &&
    (incident.attribution === 'keel' ||
      incident.attribution === 'jstack' ||
      incident.attribution === 'jspace')
      ? await findLatestVerifiedAppliedUpgradeForIncident({
          incidentId: incident.id,
          component: incident.attribution,
          fixMergeSha: candidateMergeSha,
        })
      : null

  let preDecision = evaluateSystemicRecoveryEvidence({
    attribution: incident.attribution,
    issue: issueSnapshot,
    linkedPullRequests: enrichedPrs,
    requiredSpec: incident.required_fix_spec,
    currentComponents: components,
    targetRemoteUrl: incident.target_remote_url,
    checksVerified,
    passedChecks,
    failedChecks,
    fixMergedToTargetBranch,
    probeResult: null,
    appliedUpgradeReceipt,
    now: input.now,
  })

  let upgradeOutcome: SystemicUpgradeOutcome | undefined
  if (
    preDecision.verdict === 'pending_deploy' &&
    input.upgradeChannel !== undefined &&
    (incident.attribution === 'keel' ||
      incident.attribution === 'jstack' ||
      incident.attribution === 'jspace') &&
    preDecision.mergeSha !== null &&
    preDecision.fixPrNumber !== null
  ) {
    const idempotencyKey = `upgrade:${incident.id}:${incident.attribution}:${preDecision.mergeSha}`
    const currentCommit =
      incident.attribution === 'keel'
        ? (components.keelCommit ?? null)
        : incident.attribution === 'jstack'
          ? (components.jstackCommit ?? null)
          : (components.jspaceCommit ?? null)
    const currentDigest =
      incident.attribution === 'keel'
        ? (components.keelDigest ?? null)
        : incident.attribution === 'jstack'
          ? (components.jstackPackageDigest ?? null)
          : (components.jspaceDigest ?? null)

    const outcome = await input.upgradeChannel.requestUpgrade({
      idempotencyKey,
      incidentId: incident.id,
      component: incident.attribution,
      targetRepoId: incident.target_repo_id,
      targetRemoteUrl: incident.target_remote_url,
      rootCauseCode: incident.root_cause_code,
      requiredVersion: incident.required_fix_spec.requiredVersion,
      requiredCapability: incident.required_fix_spec.requiredCapability,
      mergeSha: preDecision.mergeSha,
      fixPrNumber: preDecision.fixPrNumber,
      currentVersion: preDecision.loadedVersion,
      currentCommit,
      currentDigest,
      now: input.now,
    })
    upgradeOutcome = outcome
    await asRole('keel_control', (c) =>
      emitEventOnIncidentTasksInTx(
        c,
        incident.affected_task_ids,
        'ManagedSupervisorSystemicUpgradeAttempted',
        {
          incidentId: incident.id,
          channelId: outcome.channelId,
          auditRef: outcome.auditRef,
          status: outcome.status,
          ...(outcome.upgradeId !== undefined ? { upgradeId: outcome.upgradeId } : {}),
          ...(outcome.newVersion !== undefined ? { newVersion: outcome.newVersion } : {}),
          ...(outcome.appliedCommit !== undefined ? { appliedCommit: outcome.appliedCommit } : {}),
          ...(outcome.appliedDigest !== undefined ? { appliedDigest: outcome.appliedDigest } : {}),
          ...(outcome.rollbackRef !== undefined ? { rollbackRef: outcome.rollbackRef } : {}),
          ...(outcome.rollbackVerified !== undefined
            ? { rollbackVerified: outcome.rollbackVerified }
            : {}),
          detail: sanitizeSystemicText(outcome.detail, 300),
        },
      ),
    )
    if (outcome.status === 'applied') {
      components = await resolveLiveComponentVersions(
        input.componentVersions,
        input.runtimeVersion,
        input.now,
      )
      appliedUpgradeReceipt = await findLatestVerifiedAppliedUpgradeForIncident({
        incidentId: incident.id,
        component: incident.attribution,
        fixMergeSha: preDecision.mergeSha,
      })
      preDecision = evaluateSystemicRecoveryEvidence({
        attribution: incident.attribution,
        issue: issueSnapshot,
        linkedPullRequests: enrichedPrs,
        requiredSpec: incident.required_fix_spec,
        currentComponents: components,
        targetRemoteUrl: incident.target_remote_url,
        checksVerified,
        passedChecks,
        failedChecks,
        fixMergedToTargetBranch,
        probeResult: null,
        appliedUpgradeReceipt,
        now: input.now,
      })
    }
  }

  // 只有前 3 道门禁（合入、CI、已验证溯源部署与实载 digest）均满足，才执行原故障定向探针（Gate 4）
  let probeResult: SystemicFaultProbeResult | null = null
  if (preDecision.verdict === 'blocked_probe_failed') {
    probeResult = await (input.systemicFaultProbe ?? defaultSystemicFaultProbe)({
      incidentId: incident.id,
      attribution: incident.attribution,
      rootCauseCode: incident.root_cause_code,
      fingerprint: incident.fingerprint,
      targetRepoId: incident.target_repo_id,
      targetRemoteUrl: incident.target_remote_url,
      issueNumber: incident.issue_number,
      fixPrNumber: preDecision.fixPrNumber,
      fixMergeSha: preDecision.mergeSha,
      componentVersions: components,
      requiredSpec: incident.required_fix_spec,
      affectedTaskIds: incident.affected_task_ids,
      now: input.now,
    })
  }

  const finalDecision = evaluateSystemicRecoveryEvidence({
    attribution: incident.attribution,
    issue: issueSnapshot,
    linkedPullRequests: enrichedPrs,
    requiredSpec: incident.required_fix_spec,
    currentComponents: components,
    targetRemoteUrl: incident.target_remote_url,
    checksVerified,
    passedChecks,
    failedChecks,
    fixMergedToTargetBranch,
    probeResult,
    appliedUpgradeReceipt,
    now: input.now,
  })

  return {
    decision: finalDecision,
    fixWorkflowId: localFacts.fixWorkflowId ?? incident.fix_workflow_id,
    components,
    ...(upgradeOutcome === undefined ? {} : { upgradeOutcome }),
  }
}

async function resumeWaitingTasksForVerifiedIncident(
  incident: SystemicIncidentRow,
  decision: SystemicRecoveryDecision,
  fixWorkflowId: string | null,
  components: ComponentVersionSnapshot,
  now: string,
): Promise<string | null> {
  return asRole('keel_control', async (c) => {
    const lockedIncident = (
      await c.query<Record<string, unknown>>(
        `SELECT * FROM managed_systemic_incident WHERE id=$1 FOR UPDATE`,
        [incident.id],
      )
    ).rows[0]
    if (
      lockedIncident === undefined ||
      ['VERIFIED_RECOVERED', 'ISOLATED', 'CLOSED_UNFIXED'].includes(String(lockedIncident.status))
    ) {
      return null
    }

    const waitingRows = (
      await c.query<ManagedTicketTask>(
        `SELECT * FROM managed_ticket_task
         WHERE status='PAUSED'
           AND (
             handoff->'supervision'->'systemic_wait'->>'incident_id' = $1
             OR (
               $2::int IS NOT NULL
               AND handoff->'supervision'->'systemic_wait'->>'fingerprint' = $3
               AND last_error LIKE 'SYSTEMIC_ISSUE_WAIT:#%'
             )
             OR id = ANY($4::uuid[])
           )
         ORDER BY updated_at ASC, id ASC`,
        [incident.id, incident.issue_number, incident.fingerprint, incident.affected_task_ids],
      )
    ).rows

    const protectPausedSystemicWaiterInTx = async (
      c: PoolClient,
      locked: ManagedTicketTask,
      guardReason:
        | 'manual_pause'
        | 'workflow_stopped_or_paused'
        | 'policy_revoked'
        | 'owner_budget_exhausted'
        | 'attempt_limit_exhausted',
      detail: string,
      nextLastError: string,
    ) => {
      const nextGen = Number(locked.control_generation) + 1
      const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
      delete baseHandoff.infra_backoff
      const sup: Record<string, unknown> = { ...(objectRecord(baseHandoff.supervision) ?? {}) }
      delete sup.systemic_wait
      delete sup.active_systemic_fault
      sup.systemic_resume_protected = {
        incident_id: incident.id,
        idempotency_key: incident.idempotency_key,
        fingerprint: incident.fingerprint,
        guard_reason: guardReason,
        detail: detail.slice(0, 300),
        protected_at: now,
      }
      baseHandoff.supervision = sup
      await c.query(
        `UPDATE managed_ticket_task
         SET control_generation=$2,
             lease_token=NULL,
             lease_until=NULL,
             last_error=$3,
             handoff=$4::jsonb,
             updated_at=$5
         WHERE id=$1`,
        [locked.id, nextGen, nextLastError.slice(0, 1000), JSON.stringify(baseHandoff), now],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicResumeProtected', {
        incidentId: incident.id,
        idempotencyKey: incident.idempotency_key,
        attribution: incident.attribution,
        issueNumber: incident.issue_number,
        fingerprint: incident.fingerprint,
        rootCauseCode: incident.root_cause_code,
        guardReason,
        detail: detail.slice(0, 300),
        controlGeneration: nextGen,
      })
    }

    let firstResumedTaskId: string | null = null
    const orderedWaitingRows = await orderTasksByWorkflowLockOrderInTx(c, waitingRows)
    for (const row of orderedWaitingRows) {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, row.id)
      if (!wfLock.ok) continue
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [row.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'PAUSED') continue
      const lockedErr = locked.last_error ?? ''
      const manualTaskPaused =
        isManualPauseError(locked.last_error) || (await hasManualPauseEventInTx(c, locked.id))
      if (manualTaskPaused) {
        await protectPausedSystemicWaiterInTx(
          c,
          locked,
          'manual_pause',
          '人工显式暂停，系统自愈恢复守卫保持 PAUSED',
          isManualPauseError(locked.last_error)
            ? lockedErr
            : 'PAUSED_BY_USER: 人工显式暂停，系统自愈恢复守卫拒绝越权唤醒',
        )
        continue
      }
      if (
        !lockedErr.startsWith(SYSTEMIC_ISSUE_WAIT_PREFIX) &&
        !lockedErr.startsWith(SYSTEMIC_EXTERNAL_WAIT_PREFIX)
      ) {
        const lockedSup = objectRecord(objectRecord(locked.handoff)?.supervision)
        const lockedWait = objectRecord(lockedSup?.systemic_wait)
        if (lockedWait?.incident_id === incident.id) {
          const nextGen = Number(locked.control_generation) + 1
          const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
          const nextSup: Record<string, unknown> = { ...(lockedSup ?? {}) }
          delete nextSup.systemic_wait
          delete nextSup.active_systemic_fault
          baseHandoff.supervision = nextSup
          await c.query(
            `UPDATE managed_ticket_task
             SET control_generation=$2, handoff=$3::jsonb, updated_at=$4
             WHERE id=$1`,
            [locked.id, nextGen, JSON.stringify(baseHandoff), now],
          )
        }
        continue
      }

      const parentWf = (
        await c.query<{ id: string; status: string; last_error: string | null }>(
          `SELECT w.id, w.status, w.last_error
           FROM managed_workflow_node n
           JOIN managed_workflow w
             ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
           WHERE n.ticket_task_id=$1
           LIMIT 1`,
          [locked.id],
        )
      ).rows[0]
      const manualWfPaused =
        parentWf !== undefined &&
        parentWf.status === 'PAUSED' &&
        (isManualPauseError(parentWf.last_error) ||
          (
            await c.query<{ is_manual: boolean }>(
              `SELECT (type = 'ManagedWorkflowPaused' AND payload->>'reason' = 'manual') AS is_manual
               FROM managed_workflow_event
               WHERE workflow_id=$1
                 AND type IN ('ManagedWorkflowPaused', 'ManagedWorkflowResumed', 'ManagedWorkflowRunning', 'ManagedWorkflowRetried')
               ORDER BY seq DESC LIMIT 1`,
              [parentWf.id],
            )
          ).rows[0]?.is_manual === true)
      if (
        parentWf !== undefined &&
        (['DONE', 'FAILED', 'CANCELLED'].includes(parentWf.status) || manualWfPaused)
      ) {
        await protectPausedSystemicWaiterInTx(
          c,
          locked,
          'workflow_stopped_or_paused',
          `所属工作流处于 ${parentWf.status}，系统自愈恢复守卫保持 PAUSED`,
          `PAUSED: 所属工作流处于 ${parentWf.status}，系统自愈不再唤醒`,
        )
        continue
      }

      const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
      const usage = await readRootWorkflowBudgetUsageInTx(c, { taskId: locked.id, now })
      const caps = deriveRepoOwnerBudgetCaps(policies, now, {
        hardDeadlineAt: usage.ownerHardDeadlineAt,
      })
      if (
        (policies.length > 0 &&
          policies.every((p) => p.revoked_at !== undefined || p.superseded_by !== undefined)) ||
        caps.policyRevokedWithoutActive === true ||
        caps.budgetedPolicyRevokedWithoutActive === true
      ) {
        await protectPausedSystemicWaiterInTx(
          c,
          locked,
          'policy_revoked',
          '仓库授权委托策略已撤销或缺失，系统自愈禁止唤醒任务',
          'PAUSED_POLICY_REVOKED: 仓库授权委托策略已撤销或缺失，系统自愈禁止唤醒',
        )
        continue
      }
      const gate = evaluateOwnerBudgetGate(caps, usage, now)
      if (gate.exhausted) {
        await protectPausedSystemicWaiterInTx(
          c,
          locked,
          'owner_budget_exhausted',
          gate.detail,
          `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${gate.detail}`,
        )
        continue
      }
      const repoRow = (
        await c.query<{ autonomy_preset: string }>('SELECT autonomy_preset FROM repo WHERE id=$1', [
          locked.repo_id,
        ])
      ).rows[0]
      const highAutonomy = repoRow?.autonomy_preset === 'high_autonomy'
      let nextMaxAttempts: number | null = null
      if (locked.attempts >= locked.max_attempts) {
        if (!highAutonomy) {
          await protectPausedSystemicWaiterInTx(
            c,
            locked,
            'attempt_limit_exhausted',
            `任务尝试额度已达上限（${locked.attempts}/${locked.max_attempts}），保持 PAUSED`,
            `ATTEMPT_LIMIT_REACHED: 任务尝试额度已达上限（${locked.attempts}/${locked.max_attempts}）`,
          )
          continue
        }
        const remainingExplicit =
          caps.explicitMaxAttempts === undefined || caps.explicitMaxAttempts === null
            ? null
            : Math.max(0, caps.explicitMaxAttempts - usage.knownAttempts)
        if (remainingExplicit !== null && remainingExplicit <= 0) {
          await protectPausedSystemicWaiterInTx(
            c,
            locked,
            'owner_budget_exhausted',
            `显式尝试额度已用尽（${usage.knownAttempts}/${caps.explicitMaxAttempts}）`,
            `${OWNER_BUDGET_EXHAUSTED_PREFIX} 显式尝试额度已用尽`,
          )
          continue
        }
        const step = remainingExplicit === null ? 4 : Math.min(4, remainingExplicit)
        nextMaxAttempts = Math.max(locked.max_attempts, locked.attempts + step)
      }

      assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
      const nextGen = Number(locked.control_generation) + 1
      const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
      delete baseHandoff.infra_backoff
      const sup: Record<string, unknown> = { ...(objectRecord(baseHandoff.supervision) ?? {}) }
      delete sup.systemic_wait
      delete sup.active_systemic_fault
      baseHandoff.supervision = sup

      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY',
             control_generation=$2,
             max_attempts=COALESCE($5, max_attempts),
             lease_token=NULL,
             lease_until=NULL,
             last_error=NULL,
             handoff=$4::jsonb,
             updated_at=$3
         WHERE id=$1`,
        [locked.id, nextGen, now, JSON.stringify(baseHandoff), nextMaxAttempts],
      )
      await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicIssueReconciled', {
        incidentId: incident.id,
        idempotencyKey: incident.idempotency_key,
        attribution: incident.attribution,
        issueNumber: incident.issue_number,
        fingerprint: incident.fingerprint,
        rootCauseCode: incident.root_cause_code,
        controlGeneration: nextGen,
        runtimeVersion: components.keel ?? null,
        componentVersions: components,
        fixEvidence: decision.evidence ?? null,
      })
      await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
      if (firstResumedTaskId === null) firstResumedTaskId = locked.id
    }

    // 确认无遗留同 incident 等待任务后再把台账置为 VERIFIED_RECOVERED
    const remainingWaiting =
      (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_ticket_task
           WHERE status='PAUSED'
             AND handoff->'supervision'->'systemic_wait'->>'incident_id' = $1`,
          [incident.id],
        )
      ).rows[0]?.cnt ?? 0

    if (remainingWaiting === 0) {
      await c.query(
        `UPDATE managed_systemic_incident
         SET status='VERIFIED_RECOVERED',
             fix_workflow_id=COALESCE($2, fix_workflow_id),
             fix_evidence=$3::jsonb,
             last_error=NULL,
             next_probe_at=NULL,
             resolved_at=$4::timestamptz,
             updated_at=$4::timestamptz
         WHERE id=$1`,
        [incident.id, fixWorkflowId, JSON.stringify(decision.evidence ?? null), now],
      )
    } else if (fixWorkflowId !== null) {
      await c.query(
        `UPDATE managed_systemic_incident
         SET fix_workflow_id=$2, fix_evidence=$3::jsonb, updated_at=$4::timestamptz
         WHERE id=$1`,
        [incident.id, fixWorkflowId, JSON.stringify(decision.evidence ?? null), now],
      )
    }
    return firstResumedTaskId
  })
}

async function isolateIncidentAndWaitingTasks(
  incident: SystemicIncidentRow,
  reason: string,
  now: string,
  runtimeVersion?: string,
): Promise<{ readonly isolatedTaskId: string | null }> {
  const gitCap = await probeGitMergeProofCapability()
  const runtimeCapabilityTag = `${runtimeVersion ?? readRuntimeVersion()}:${gitCap.fingerprint}`
  return asRole('keel_control', async (c) => {
    const lockedIncident = (
      await c.query<Record<string, unknown>>(
        `SELECT * FROM managed_systemic_incident WHERE id=$1 FOR UPDATE`,
        [incident.id],
      )
    ).rows[0]
    if (
      lockedIncident === undefined ||
      ['VERIFIED_RECOVERED', 'ISOLATED'].includes(String(lockedIncident.status))
    ) {
      return { isolatedTaskId: null }
    }

    await c.query(
      `UPDATE managed_systemic_incident
       SET status='ISOLATED',
           last_error=$2,
           next_probe_at=NULL,
           resolved_at=$3::timestamptz,
           updated_at=$3::timestamptz
       WHERE id=$1`,
      [incident.id, sanitizeSystemicText(reason, 600), now],
    )

    const waitingRows = (
      await c.query<ManagedTicketTask & { readonly autonomy_preset: string }>(
        `SELECT t.*, r.autonomy_preset
         FROM managed_ticket_task t
         JOIN repo r ON r.id = t.repo_id
         WHERE t.status='PAUSED'
           AND t.handoff->'supervision'->'systemic_wait'->>'incident_id' = $1
         ORDER BY t.updated_at ASC, t.id ASC`,
        [incident.id],
      )
    ).rows

    let firstTaskId: string | null = null
    const isolatedError = sanitizeSystemicText(`${SYSTEMIC_ISOLATED_PREFIX} ${reason}`, 1200)

    const orderedWaitingRows = await orderTasksByWorkflowLockOrderInTx(c, waitingRows)
    for (const row of orderedWaitingRows) {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, row.id)
      if (!wfLock.ok) continue
      const locked = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED',
          [row.id],
        )
      ).rows[0]
      if (locked === undefined || locked.status !== 'PAUSED') continue

      const nextGen = Number(locked.control_generation) + 1
      const baseHandoff: Record<string, unknown> = { ...(objectRecord(locked.handoff) ?? {}) }
      const sup: Record<string, unknown> = { ...(objectRecord(baseHandoff.supervision) ?? {}) }
      delete sup.systemic_wait
      delete sup.active_systemic_fault

      const isHighAutonomy = row.autonomy_preset === 'high_autonomy'
      if (isHighAutonomy) {
        assertManagedTicketStatusTransition(locked.status, 'FAILED', 'SupervisorFailTicket')
        sup.non_business_exit = {
          attribution: 'no_feasible_path',
          code: 'SYSTEMIC_RECOVERY_ISOLATED',
          reason: isolatedError,
          retry_condition: 'operator_fix_and_reprobe',
          next_retry_at: null,
          cooldown_attempts: Number(lockedIncident.recovery_failures ?? 0),
          exited_at: now,
        }
        baseHandoff.supervision = sup
        await c.query(
          `UPDATE managed_ticket_task
           SET status='FAILED',
               control_generation=$2,
               lease_token=NULL,
               lease_until=NULL,
               last_error=$3,
               handoff=$4::jsonb,
               updated_at=$5
           WHERE id=$1`,
          [locked.id, nextGen, isolatedError, JSON.stringify(baseHandoff), now],
        )
      } else {
        const isolatedEpochTag = await computeSqlEpochTagInTx(c, locked.id, runtimeCapabilityTag)
        sup.systemic_isolated = {
          isolated_at: now,
          sql_epoch_tag: isolatedEpochTag,
          incident_id: incident.id,
        }
        baseHandoff.supervision = sup
        await c.query(
          `UPDATE managed_ticket_task
           SET control_generation=$2,
               last_error=$3,
               handoff=$4::jsonb,
               updated_at=$5
           WHERE id=$1`,
          [locked.id, nextGen, isolatedError, JSON.stringify(baseHandoff), now],
        )
      }

      await isolateWorkflowNodeOnNonBusinessExitInTx(c, locked.id, isolatedError, now)
      await ticketEvent(c, locked.id, 'ManagedSupervisorSystemicIsolated', {
        incidentId: incident.id,
        attribution: incident.attribution,
        rootCauseCode: incident.root_cause_code,
        reason: isolatedError,
        targetStatus: isHighAutonomy ? 'FAILED' : 'PAUSED',
        controlGeneration: nextGen,
      })
      if (firstTaskId === null) firstTaskId = locked.id
    }

    return { isolatedTaskId: firstTaskId }
  })
}

/**
 * Step A：系统级修复事件台账对账主循环（先处理不确定建单，再基于修复证据验证恢复或有界退避/隔离）。
 */
export async function reconcileSystemicIncidents(input: {
  readonly taskId?: string
  readonly repoId?: string
  readonly pageSize: number
  readonly issueGateway?: IssueGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly componentVersions?:
    | ComponentVersionSnapshot
    | (() => Promise<ComponentVersionSnapshot> | ComponentVersionSnapshot)
  readonly runtimeVersion?: string
  readonly systemicFaultProbe?: SystemicFaultProbe
  readonly upgradeChannel?: SystemicUpgradeChannel
  readonly healingConfig?: SystemicHealingConfig
  readonly now: string
}): Promise<ReconcileSystemicResult | null> {
  const nowMs = Date.parse(input.now) || Date.now()

  // A1: 先恢复重启前或网络超时遗留的 UNCERTAIN_ISSUE / 租约过期 PENDING_ISSUE
  const uncertainRows = await asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_systemic_incident
       WHERE (
         status = 'UNCERTAIN_ISSUE'
         OR (status = 'PENDING_ISSUE' AND (lease_until IS NULL OR lease_until <= $1::timestamptz))
       )
       AND (
         $2::uuid IS NULL
         OR origin_repo_id = $2
         OR target_repo_id = $2
         OR EXISTS (
           SELECT 1 FROM managed_ticket_task mt
           WHERE mt.repo_id = $2
             AND (
               mt.handoff->'supervision'->'systemic_wait'->>'incident_id' = managed_systemic_incident.id::text
               OR managed_systemic_incident.affected_task_ids @> to_jsonb(ARRAY[mt.id::text])
             )
         )
       )
       ORDER BY updated_at ASC, id ASC
       LIMIT 8`,
      [input.now, input.repoId ?? null],
    )
    return res.rows.map(mapIncidentRow)
  })

  for (const row of uncertainRows) {
    if (row.target_remote_url === null || input.issueGateway === undefined) continue
    const leaseToken = randomUUID()
    const leaseUntilIso = new Date(nowMs + 120_000).toISOString()
    const locked = await asRole('keel_control', async (c) => {
      const updated = (
        await c.query<Record<string, unknown>>(
          `UPDATE managed_systemic_incident
           SET lease_token=$2, lease_until=$3::timestamptz, updated_at=$4::timestamptz
           WHERE id=$1
             AND (status='UNCERTAIN_ISSUE' OR (status='PENDING_ISSUE' AND (lease_until IS NULL OR lease_until <= $4::timestamptz)))
           RETURNING *`,
          [row.id, leaseToken, leaseUntilIso, input.now],
        )
      ).rows[0]
      return updated === undefined ? null : mapIncidentRow(updated)
    })
    if (locked === null) continue

    const tasks = await asRole('keel_control', async (c) =>
      locked.affected_task_ids.length === 0
        ? []
        : (
            await c.query<ManagedTicketTask>(
              'SELECT * FROM managed_ticket_task WHERE id = ANY($1::uuid[])',
              [locked.affected_task_ids],
            )
          ).rows,
    )
    const resolution = resolveAuthorizedTargetRepo({
      attribution: locked.attribution,
      originRepoId: locked.origin_repo_id,
      affectedRepoIds: tasks.map((t) => t.repo_id),
      registeredRepos: await asRole('keel_control', loadRegisteredReposInTx),
      ...(input.healingConfig === undefined ? {} : { config: input.healingConfig }),
    })
    const targetLabels =
      resolution.kind === 'authorized_repo' ? resolution.targetLabels : [SYSTEMIC_FIX_LABEL]
    const reconciled = await createOrReconcileSystemicIssue({
      incident: locked,
      leaseToken,
      issueGateway: input.issueGateway,
      targetLabels,
      affectedTasks: tasks,
      diagnosis: locked.last_error ?? locked.root_cause_code,
      now: input.now,
      waitDeadlineAt:
        locked.wait_deadline_at ?? new Date(nowMs + DEFAULT_SYSTEMIC_MAX_WAIT_MS).toISOString(),
    })
    if (reconciled !== null) {
      await asRole('keel_control', async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `systemic:${reconciled.fingerprint}`,
        ])
        return stampSystemicWaitInTx(c, {
          incident: reconciled,
          tasks,
          diagnosis: reconciled.issue_title ?? reconciled.root_cause_code,
          now: input.now,
          waitDeadlineAt:
            reconciled.wait_deadline_at ??
            new Date(nowMs + DEFAULT_SYSTEMIC_MAX_WAIT_MS).toISOString(),
          nextProbeAt: null,
        })
      })
    }
  }

  // A2: 对处于 OPEN / FIX_MERGED_PENDING_DEPLOY / EXTERNAL_WAIT 的系统事件先抢占短期租约再按修复证据对账，防止并发双写/重复升级副作用
  const candidates = await asRole('keel_control', async (c) => {
    const res = await c.query<Record<string, unknown>>(
      `SELECT * FROM managed_systemic_incident
       WHERE status IN ('OPEN', 'FIX_MERGED_PENDING_DEPLOY', 'EXTERNAL_WAIT')
         AND (next_probe_at IS NULL OR next_probe_at <= $1::timestamptz)
         AND (lease_token IS NULL OR lease_until IS NULL OR lease_until <= $1::timestamptz)
         AND (
           $2::uuid IS NULL
           OR origin_repo_id = $2
           OR target_repo_id = $2
           OR EXISTS (
             SELECT 1 FROM managed_ticket_task mt
             WHERE mt.repo_id = $2
               AND (
                 mt.handoff->'supervision'->'systemic_wait'->>'incident_id' = managed_systemic_incident.id::text
                 OR managed_systemic_incident.affected_task_ids @> to_jsonb(ARRAY[mt.id::text])
               )
           )
         )
         AND ($3::uuid IS NULL OR affected_task_ids @> to_jsonb(ARRAY[$3::text]))
       ORDER BY updated_at ASC, id ASC
       LIMIT $4`,
      [input.now, input.repoId ?? null, input.taskId ?? null, input.pageSize],
    )
    return res.rows.map(mapIncidentRow)
  })

  for (const candidateRow of candidates) {
    const a2LeaseToken = randomUUID()
    const a2LeaseUntilIso = new Date(nowMs + 120_000).toISOString()
    const incident = await asRole('keel_control', async (c) => {
      const claimed = (
        await c.query<Record<string, unknown>>(
          `UPDATE managed_systemic_incident
           SET lease_token=$2, lease_until=$3::timestamptz, updated_at=$4::timestamptz
           WHERE id=$1
             AND status IN ('OPEN', 'FIX_MERGED_PENDING_DEPLOY', 'EXTERNAL_WAIT')
             AND (lease_token IS NULL OR lease_until IS NULL OR lease_until <= $4::timestamptz)
           RETURNING *`,
          [candidateRow.id, a2LeaseToken, a2LeaseUntilIso, input.now],
        )
      ).rows[0]
      return claimed === undefined ? null : mapIncidentRow(claimed)
    })
    if (incident === null) continue

    try {
      const evalRes = await collectAndEvaluateIncident({
        incident,
        ...(input.issueGateway === undefined ? {} : { issueGateway: input.issueGateway }),
        ...(input.pullRequestStates === undefined
          ? {}
          : { pullRequestStates: input.pullRequestStates }),
        ...(input.requiredChecks === undefined ? {} : { requiredChecks: input.requiredChecks }),
        ...(input.componentVersions === undefined
          ? {}
          : { componentVersions: input.componentVersions }),
        ...(input.runtimeVersion === undefined ? {} : { runtimeVersion: input.runtimeVersion }),
        ...(input.systemicFaultProbe === undefined
          ? {}
          : { systemicFaultProbe: input.systemicFaultProbe }),
        ...(input.upgradeChannel === undefined ? {} : { upgradeChannel: input.upgradeChannel }),
        now: input.now,
      })

      if (evalRes.transientError !== undefined) {
        continue
      }

      const { decision, fixWorkflowId, components } = evalRes
      if (decision.verdict === 'verified_ready') {
        const resumedTaskId = await resumeWaitingTasksForVerifiedIncident(
          incident,
          decision,
          fixWorkflowId,
          components,
          input.now,
        )
        return {
          kind: 'systemic_reconciled',
          incidentId: incident.id,
          issueNumber: incident.issue_number,
          ...(resumedTaskId === null ? {} : { taskId: resumedTaskId }),
          action: 'reconcile_systemic_issue',
          status: 'READY',
          detail: decision.reason,
        }
      }

      if (decision.verdict === 'pending_open') {
        if (
          shouldIsolateSystemicIncident({
            recoveryFailures: incident.recovery_failures,
            maxRecoveryFailures: incident.max_recovery_failures,
            nowMs,
            waitDeadlineAt: incident.wait_deadline_at,
          })
        ) {
          const isolated = await isolateIncidentAndWaitingTasks(
            incident,
            `等待系统修复单 #${incident.issue_number} 超出最长等待截止期，已隔离退出`,
            input.now,
            input.runtimeVersion,
          )
          return {
            kind: 'systemic_isolated',
            incidentId: incident.id,
            issueNumber: incident.issue_number,
            ...(isolated.isolatedTaskId === null ? {} : { taskId: isolated.isolatedTaskId }),
            action: 'isolate_systemic_timeout',
            status: 'ISOLATED',
            detail: `等待系统修复单 #${incident.issue_number} 超时，已安全隔离`,
          }
        }
        if (fixWorkflowId !== null && fixWorkflowId !== incident.fix_workflow_id) {
          await asRole('keel_control', (c) =>
            c.query(
              'UPDATE managed_systemic_incident SET fix_workflow_id=$2, updated_at=$3 WHERE id=$1',
              [incident.id, fixWorkflowId, input.now],
            ),
          )
        }
        continue
      }

      if (decision.verdict === 'pending_deploy') {
        const upgradeFailedOrRolledBack =
          evalRes.upgradeOutcome?.status === 'rolled_back' ||
          evalRes.upgradeOutcome?.status === 'rejected'
        const nextFailures = upgradeFailedOrRolledBack
          ? incident.recovery_failures + 1
          : incident.recovery_failures

        if (
          shouldIsolateSystemicIncident({
            recoveryFailures: nextFailures,
            maxRecoveryFailures: incident.max_recovery_failures,
            nowMs,
            waitDeadlineAt: incident.wait_deadline_at,
          })
        ) {
          const isolated = await isolateIncidentAndWaitingTasks(
            { ...incident, recovery_failures: nextFailures },
            upgradeFailedOrRolledBack
              ? `预授权升级失败或回滚达到上限 (${nextFailures}/${incident.max_recovery_failures})：${evalRes.upgradeOutcome?.detail ?? decision.reason}`
              : `修复 PR 已合并但等待部署兼容版本超时（${decision.reason}），已隔离退出`,
            input.now,
            input.runtimeVersion,
          )
          return {
            kind: 'systemic_isolated',
            incidentId: incident.id,
            issueNumber: incident.issue_number,
            ...(isolated.isolatedTaskId === null ? {} : { taskId: isolated.isolatedTaskId }),
            action: upgradeFailedOrRolledBack
              ? 'isolate_systemic_upgrade_failed'
              : 'isolate_systemic_deploy_timeout',
            status: 'ISOLATED',
            detail: decision.reason,
          }
        }

        const nextProbeAt = computeNextSystemicBackoffIso(
          Math.max(1, nextFailures),
          nowMs,
          input.healingConfig?.probeBackoffBaseMs,
          input.healingConfig?.probeBackoffMaxMs,
        )
        const pendingDeployGuidance = {
          owner:
            input.upgradeChannel === undefined ? 'repository_owner' : 'runtime_upgrade_executor',
          next_step:
            input.upgradeChannel === undefined
              ? `请在维护窗口由所有者发布/升级 ${incident.attribution} 至包含修复 ${decision.mergeSha?.slice(0, 8) ?? 'fix'} 的可信制品（或配置 KEEL_UPGRADE_POLICY_FILE 开启预授权升级）`
              : `当前升级通道状态=${evalRes.upgradeOutcome?.status ?? 'deferred'}，等待可信制品就绪或冷却后重验`,
          wait_deadline_at: incident.wait_deadline_at,
          required_merge_sha: decision.mergeSha,
          target_remote_url: incident.target_remote_url,
          upgrade_status: evalRes.upgradeOutcome?.status ?? 'unconfigured',
        }
        await asRole('keel_control', async (c) => {
          await c.query(
            `UPDATE managed_systemic_incident
             SET status='FIX_MERGED_PENDING_DEPLOY',
                 recovery_failures=$2,
                 fix_workflow_id=COALESCE($3, fix_workflow_id),
                 next_probe_at=$4::timestamptz,
                 last_error=$5,
                 updated_at=$6::timestamptz
             WHERE id=$1`,
            [incident.id, nextFailures, fixWorkflowId, nextProbeAt, decision.reason, input.now],
          )
          await emitEventOnIncidentTasksInTx(
            c,
            incident.affected_task_ids,
            'ManagedSupervisorSystemicDeploymentPending',
            {
              incidentId: incident.id,
              issueNumber: incident.issue_number,
              fixPrNumber: decision.fixPrNumber,
              mergeSha: decision.mergeSha,
              loadedVersion: decision.loadedVersion,
              requiredVersion: incident.required_fix_spec.requiredVersion,
              nextProbeAt,
              reason: decision.reason,
              pending_deploy_guidance: pendingDeployGuidance,
            },
          )
        })
        return {
          kind: 'systemic_deployment_pending',
          incidentId: incident.id,
          issueNumber: incident.issue_number,
          action: 'wait_systemic_deployment',
          status: 'FIX_MERGED_PENDING_DEPLOY',
          detail: `${decision.reason} | ${pendingDeployGuidance.next_step}`,
        }
      }

      // blocked_closed_unfixed / blocked_ci_unverified / blocked_unknown_version / blocked_probe_failed
      const nextFailures = incident.recovery_failures + 1
      await asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_systemic_incident
           SET recovery_failures=$2, last_error=$3, updated_at=$4::timestamptz
           WHERE id=$1`,
          [incident.id, nextFailures, decision.reason, input.now],
        )
        await emitEventOnIncidentTasksInTx(
          c,
          incident.affected_task_ids,
          'ManagedSupervisorSystemicRecoveryBlocked',
          {
            incidentId: incident.id,
            issueNumber: incident.issue_number,
            verdict: decision.verdict,
            recoveryFailures: nextFailures,
            maxRecoveryFailures: incident.max_recovery_failures,
            reason: decision.reason,
          },
        )
      })

      if (
        shouldIsolateSystemicIncident({
          recoveryFailures: nextFailures,
          maxRecoveryFailures: incident.max_recovery_failures,
          nowMs,
          waitDeadlineAt: incident.wait_deadline_at,
        })
      ) {
        const isolated = await isolateIncidentAndWaitingTasks(
          { ...incident, recovery_failures: nextFailures },
          `${decision.verdict} 连续失败 ${nextFailures}/${incident.max_recovery_failures} 次：${decision.reason}`,
          input.now,
          input.runtimeVersion,
        )
        return {
          kind: 'systemic_isolated',
          incidentId: incident.id,
          issueNumber: incident.issue_number,
          ...(isolated.isolatedTaskId === null ? {} : { taskId: isolated.isolatedTaskId }),
          action: 'isolate_systemic_exhausted',
          status: 'ISOLATED',
          detail: `系统修复验证多次未通过（${nextFailures} 次）或超限，已隔离退出：${decision.reason}`,
        }
      }

      const baseBackoffMs =
        incident.attribution === 'external_dependency'
          ? (input.healingConfig?.externalDependencyRetryCooldownMs ??
            DEFAULT_EXTERNAL_DEPENDENCY_COOLDOWN_MS)
          : input.healingConfig?.probeBackoffBaseMs
      const nextProbeAt = computeNextSystemicBackoffIso(
        nextFailures,
        nowMs,
        baseBackoffMs,
        input.healingConfig?.probeBackoffMaxMs,
      )
      await asRole('keel_control', async (c) => {
        await c.query(
          `UPDATE managed_systemic_incident
           SET next_probe_at=$2::timestamptz, updated_at=$3::timestamptz
           WHERE id=$1`,
          [incident.id, nextProbeAt, input.now],
        )
        await emitEventOnIncidentTasksInTx(
          c,
          incident.affected_task_ids,
          'ManagedSupervisorSystemicRescheduled',
          {
            incidentId: incident.id,
            verdict: decision.verdict,
            recoveryFailures: nextFailures,
            nextProbeAt,
            reason: decision.reason,
          },
        )
      })

      return {
        kind: 'systemic_recovery_blocked',
        incidentId: incident.id,
        issueNumber: incident.issue_number,
        action: 'reschedule_systemic_probe',
        status: incident.status,
        detail: `${decision.reason}（已按有界退避重排下轮验证：${nextProbeAt}）`,
      }
    } finally {
      await asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_systemic_incident
           SET lease_token=NULL, lease_until=NULL
           WHERE id=$1 AND lease_token=$2`,
          [incident.id, a2LeaseToken],
        ),
      ).catch(() => undefined)
    }
  }

  return null
}
