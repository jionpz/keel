import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageName,
  ManagedTicketStageRecord,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { RequiredCheckFailureSummary } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { canonicalJson, sha256CanonicalJson } from '../../shared/canonical-json.js'
import type { RecoveryAttempt, RecoveryBinding, RecoveryFailure } from '../recovery-policy.js'
import { selectRecovery } from '../recovery-policy.js'
import { decisionContinues, recheckTicketDecisionAuthority } from './decision-store.js'
import {
  failedChecks,
  formatScopeViolationDetail,
  isVerifyEnvMissingToolsFailure,
  lastDecisionFromHandoff,
  VERIFY_REWORK_ACTION,
  VERIFY_REWORK_DECISION,
} from './ticket-gates.js'
import { scopeAllows, type WorkflowNodeReference } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  eventPayload,
  type ManagedTicketClaim,
  objectRecord,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import {
  diffDigest,
  isAncestor,
  type TicketWorktreeState,
  workingTreeChangedFiles,
} from './ticket-workspace.js'
import { invalidateNodeEvidence } from './workflow-store.js'

export const MANAGED_TICKET_REWORK_LIMIT = 3

export type TicketReworkKind =
  | 'verify_auto'
  | 'verify_targeted'
  | 'commit_policy'
  | 'ci_checks'
  | 'pr_review'
  | 'merge_sync_conflict'

export interface TicketReworkEnvelope {
  readonly kind: TicketReworkKind
  readonly base_sha: string
  readonly head_sha: string
  readonly round: number
  readonly limit: number
  readonly feedback_facts: Readonly<Record<string, unknown>>
  readonly requested_at?: string
}

export interface ExecuteCheckpoint {
  readonly source: 'interrupted_execute' | 'decision_recovery'
  readonly stage_id?: string
  readonly attempt: number
  readonly expected_input: string
  readonly head_commit: string
  readonly clean: boolean
  readonly error?: string | null
}

export interface CiReworkHandoff {
  readonly target_id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_sha: string
  readonly round: number
  readonly limit: number
  readonly failed_checks: readonly RequiredCheckFailureSummary[]
}

export interface PrReworkHandoff {
  readonly pr_number: number
  readonly pr_url: string
  readonly head_sha: string
  readonly round: number
  readonly limit: number
  readonly source: 'human_decision' | 'review_v1' | string
  readonly reviewer: string
  readonly feedback: string
}

export interface CommitPolicyReworkHandoff {
  readonly reset_base: string
  readonly rejected_head: string
  readonly detail: string
}

export interface MergeSyncConflictHandoff {
  readonly count: number
  readonly base_branch: string
  readonly base_sha: string
  readonly head_sha: string
  readonly pr_number?: number
  readonly pr_url?: string
  readonly conflict_files: readonly string[]
}

export interface DecisionRecoveryBinding {
  readonly decisionRequestId?: string
  readonly decisionRequestRevision?: number
  readonly decisionResolutionId?: string
  readonly decisionContextDigest?: string
}

export interface ExecuteRecovery extends DecisionRecoveryBinding {
  readonly previousAttempt: number
  readonly previousInputCommit: string
  readonly inputCommit: string
  readonly worktreeState: 'dirty' | 'committed' | 'committed_and_dirty'
  readonly changedFiles: readonly string[]
  readonly dirtyDigest: string
}

/** 构建带统一 `rework_envelope` 与兼容旧键的 handoff 补丁。 */
export function buildReworkHandoffPatch(
  envelope: TicketReworkEnvelope,
  legacyPatch: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    ...legacyPatch,
    rework_envelope: envelope,
  }
}

export function buildExecuteCheckpoint(input: {
  readonly source: ExecuteCheckpoint['source']
  readonly stageId?: string
  readonly attempt: number
  readonly expectedInput: string
  readonly headCommit: string
  readonly clean: boolean
  readonly error?: string | null
}): ExecuteCheckpoint {
  return {
    source: input.source,
    ...(input.stageId === undefined ? {} : { stage_id: input.stageId }),
    attempt: input.attempt,
    expected_input: input.expectedInput,
    head_commit: input.headCommit,
    clean: input.clean,
    ...(input.error === undefined ? {} : { error: input.error }),
  }
}

/**
 * 语义化校验人工恢复选项：根据请求选项正文或决议记录答案正文判断是否明确批准继续，
 * 不依赖 `'option-2'` 等位置索引 ID。
 */
export function isHumanApprovedRecoveryOption(
  options: unknown,
  answerOptionId: string,
  answerText?: string | null,
): boolean {
  let matchedText: string | undefined
  if (Array.isArray(options)) {
    for (const item of options) {
      const rec = objectRecord(item)
      if (rec !== null && rec.id === answerOptionId && typeof rec.text === 'string') {
        matchedText = rec.text
        break
      }
    }
  }
  const text = matchedText ?? (typeof answerText === 'string' ? answerText : '')
  if (text.trim() === '') return false
  return decisionContinues(text, true)
}

export function prReworkForInput(handoff: unknown, inputCommit: string): PrReworkHandoff | null {
  const entry = objectRecord(objectRecord(handoff)?.pr_rework)
  if (
    entry === null ||
    typeof entry.pr_number !== 'number' ||
    typeof entry.pr_url !== 'string' ||
    entry.head_sha !== inputCommit ||
    typeof entry.round !== 'number' ||
    typeof entry.limit !== 'number' ||
    typeof entry.feedback !== 'string'
  ) {
    return null
  }
  return entry as unknown as PrReworkHandoff
}

export function commitPolicyReworkForTask(
  handoff: unknown,
  previous: readonly ManagedTicketStageRecord[],
  worktreeHead: string,
  expectedInput: string,
  clean: boolean,
): CommitPolicyReworkHandoff | null {
  if (!clean) return null
  const last = previous.at(-1)
  if (
    last === undefined ||
    last.stage !== 'execute' ||
    last.status !== 'REWORK' ||
    last.error !== 'COMMIT_POLICY_VIOLATION'
  ) {
    return null
  }
  const entry = objectRecord(objectRecord(handoff)?.commit_policy_rework)
  if (
    entry === null ||
    entry.reset_base !== expectedInput ||
    entry.rejected_head !== worktreeHead ||
    typeof entry.detail !== 'string'
  ) {
    return null
  }
  return entry as unknown as CommitPolicyReworkHandoff
}

export function ciReworkForInput(handoff: unknown, inputCommit: string): CiReworkHandoff | null {
  const entry = objectRecord(objectRecord(handoff)?.ci_rework)
  if (
    entry === null ||
    typeof entry.target_id !== 'string' ||
    typeof entry.pr_number !== 'number' ||
    typeof entry.pr_url !== 'string' ||
    entry.head_sha !== inputCommit ||
    typeof entry.round !== 'number' ||
    typeof entry.limit !== 'number' ||
    !Array.isArray(entry.failed_checks)
  ) {
    return null
  }
  return entry as unknown as CiReworkHandoff
}

export function mergeSyncConflictForInput(
  handoff: unknown,
  inputCommit: string,
): MergeSyncConflictHandoff | null {
  const entry = objectRecord(objectRecord(handoff)?.merge_sync_conflict)
  if (
    entry === null ||
    typeof entry.base_sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(entry.base_sha) ||
    entry.head_sha !== inputCommit ||
    !Array.isArray(entry.conflict_files)
  ) {
    return null
  }
  return {
    count: typeof entry.count === 'number' ? entry.count : 1,
    base_branch:
      typeof entry.base_branch === 'string' && entry.base_branch !== ''
        ? entry.base_branch
        : 'main',
    base_sha: entry.base_sha,
    head_sha: entry.head_sha,
    ...(typeof entry.pr_number === 'number' ? { pr_number: entry.pr_number } : {}),
    ...(typeof entry.pr_url === 'string' ? { pr_url: entry.pr_url } : {}),
    conflict_files: entry.conflict_files.filter((item): item is string => typeof item === 'string'),
  }
}

export function readActiveReworkEnvelope(
  handoff: unknown,
  inputCommit: string,
): TicketReworkEnvelope | null {
  const envelope = objectRecord(objectRecord(handoff)?.rework_envelope)
  if (
    envelope !== null &&
    typeof envelope.kind === 'string' &&
    typeof envelope.base_sha === 'string' &&
    typeof envelope.head_sha === 'string' &&
    typeof envelope.round === 'number' &&
    typeof envelope.limit === 'number' &&
    objectRecord(envelope.feedback_facts) !== null &&
    envelope.head_sha === inputCommit
  ) {
    return envelope as unknown as TicketReworkEnvelope
  }
  const ci = ciReworkForInput(handoff, inputCommit)
  if (ci !== null) {
    return {
      kind: 'ci_checks',
      base_sha: inputCommit,
      head_sha: ci.head_sha,
      round: ci.round,
      limit: ci.limit,
      feedback_facts: ci as unknown as Readonly<Record<string, unknown>>,
    }
  }
  const pr = prReworkForInput(handoff, inputCommit)
  if (pr !== null) {
    return {
      kind: 'pr_review',
      base_sha: inputCommit,
      head_sha: pr.head_sha,
      round: pr.round,
      limit: pr.limit,
      feedback_facts: pr as unknown as Readonly<Record<string, unknown>>,
    }
  }
  const conflict = mergeSyncConflictForInput(handoff, inputCommit)
  if (conflict !== null) {
    return {
      kind: 'merge_sync_conflict',
      base_sha: conflict.base_sha,
      head_sha: conflict.head_sha,
      round: conflict.count,
      limit: 2,
      feedback_facts: conflict as unknown as Readonly<Record<string, unknown>>,
    }
  }
  return null
}

/**
 * 仍待 execute 回应的 verify 失败：最近一次成功的 execute 之后那条 REWORK 的 verify。
 * execute 成功（交出新提交，或经恢复决定确认原提交）即算回应，之后由 verify 重新判定。
 */
export function pendingVerifyFailure(
  stages: readonly ManagedTicketStageRecord[],
  authorizedStageIds: ReadonlySet<string>,
): ManagedTicketStageRecord | null {
  let pending: ManagedTicketStageRecord | null = null
  for (const record of stages) {
    if (record.stage === 'execute' && record.status === 'SUCCEEDED') pending = null
    else if (
      record.stage === 'verify' &&
      (record.status === 'REWORK' || authorizedStageIds.has(record.id))
    )
      pending = record
  }
  return pending
}

export function verifyRecoveryHistory(
  previous: readonly ManagedTicketStageRecord[],
  binding: RecoveryBinding,
  authorizedStageIds: ReadonlySet<string>,
): RecoveryAttempt[] {
  const history: RecoveryAttempt[] = []
  for (const record of previous) {
    if (record.stage !== 'verify') continue
    const recovery = objectRecord(objectRecord(record.evidence)?.recovery)
    const failure = objectRecord(recovery?.failure)
    const selection = objectRecord(recovery?.selection)
    const target = objectRecord(recovery?.binding)
    if (
      record.input_commit !== binding.commit ||
      record.package_digest !== binding.packageDigest ||
      (target !== null && target.workspace !== binding.workspace)
    )
      continue
    const legacyRework = record.status === 'REWORK'
    if (legacyRework || authorizedStageIds.has(record.id))
      history.push({ action: 'rework', stage: 'verify', binding, fingerprint: record.id })
    if (legacyRework || selection?.action === 'reverify' || selection?.action === 'retry_stage')
      history.push({
        action: selection?.action === 'retry_stage' ? 'retry_stage' : 'reverify',
        stage: 'verify',
        binding,
        fingerprint: typeof failure?.fingerprint === 'string' ? failure.fingerprint : record.id,
      })
  }
  return history
}

export function hasExecuteEvidence(
  previous: readonly ManagedTicketStageRecord[],
  claim: ManagedTicketClaim,
  binding: RecoveryBinding,
  branch: string,
  diff: string,
): boolean {
  return previous.some((record) => {
    if (
      record.stage !== 'execute' ||
      record.status !== 'SUCCEEDED' ||
      record.output_commit !== binding.commit ||
      record.package_digest !== binding.packageDigest ||
      record.baseline_commit !== claim.task.baseline_commit
    )
      return false
    const git = objectRecord(objectRecord(record.evidence)?.git)
    return (
      git?.output_commit === binding.commit &&
      git.branch === branch &&
      git.clean === true &&
      git.diff_digest === diff &&
      record.evidence_digest === sha256CanonicalJson(record.evidence)
    )
  })
}

export async function authorizedVerifyFailures(
  c: PoolClient,
  taskId: string,
): Promise<ReadonlySet<string>> {
  const events = await c.query<{ stage_id: string }>(
    `SELECT payload->>'stageId' AS stage_id FROM managed_ticket_event
     WHERE task_id=$1 AND type='ManagedTicketReworkRequested' AND payload->>'reason'='authorized_rework'`,
    [taskId],
  )
  return new Set(events.rows.map((event) => event.stage_id))
}

/**
 * verify 失败后 execute 判断不是代码造成并上报 blocked，恢复决定被接纳且现场没有改动：
 * 这时允许 execute 确认原提交，由 verify 在同一提交上重跑。没有这条路，环境故障
 * 修好后 ticket 仍被“必须产生新 commit”挡在 execute。
 */
export function reverifyApproved(
  recovery: ExecuteRecovery | null,
  verifyFailure: ManagedTicketStageRecord | null,
): boolean {
  return (
    verifyFailure !== null &&
    verifyFailure.status === 'REWORK' &&
    recovery !== null &&
    recovery.decisionRequestId !== undefined &&
    recovery.worktreeState === 'committed' &&
    recovery.changedFiles.length === 0
  )
}

export function verifyRecoveryRemaining(claim: ManagedTicketClaim) {
  return {
    observation: 0,
    infrastructure: claim.task.max_attempts - claim.attempt,
    verification: claim.task.max_attempts - claim.attempt,
    code: MANAGED_TICKET_REWORK_LIMIT - claim.task.rework_count,
  }
}

/**
 * 仅当人工在对应 verify 失败事件之后执行了 ticket-resume（可选限定恢复 mode），
 * 才允许同一提交绕过旧恢复配额再次进入 verify。
 */
export async function hasManualResumeAfterVerifyFailure(
  taskId: string,
  stageId: string,
  requiredMode?: 'reverify',
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM managed_ticket_event failed
         JOIN managed_ticket_event resumed
           ON resumed.task_id = failed.task_id
          AND resumed.type = 'ManagedTicketResumed'
          AND resumed.seq > failed.seq
         WHERE failed.task_id = $1
           AND failed.type = 'ManagedTicketStageFailed'
           AND failed.payload->>'stageId' = $2
           AND ($3::text IS NULL OR resumed.payload->>'mode' = $3)
       ) AS ok`,
      [taskId, stageId, requiredMode ?? null],
    )
    return res.rows[0]?.ok === true
  })
}

export function verifyCheckFailure(
  recordId: string,
  checks: readonly {
    readonly command: string
    readonly exit_code: number
    readonly output_digest: string
    readonly output_excerpt: string
  }[],
): RecoveryFailure {
  return {
    kind: isVerifyEnvMissingToolsFailure(checks) ? 'environment' : 'unknown',
    evidenceRef: recordId,
    fingerprint: sha256CanonicalJson(
      checks
        .map((check) => canonicalJson([check.command, check.exit_code, check.output_digest]))
        .sort(),
    ),
  }
}

const INTERRUPTED_EXECUTE_ERRORS = new Set(['RUN_TIMEOUT', 'owner lease expired'])

export async function interruptedExecuteRecovery(
  task: ManagedTicketTask,
  maxAllowedAttempt: number,
  stage: ManagedTicketStageName,
  previous: readonly ManagedTicketStageRecord[],
  workflowNode: WorkflowNodeReference | null,
  expectedInput: string,
  worktree: TicketWorktreeState,
  decisionBinding?: DecisionRecoveryBinding,
  dbClient?: PoolClient,
): Promise<Result<ExecuteRecovery | null>> {
  if (stage !== 'execute') return ok(null)
  const executeHistory = previous
    .filter((record) => record.stage === 'execute')
    .slice()
    .sort((left, right) => left.attempt - right.attempt)
  const skippedInfraStageIds = new Set<string>()
  let interruptedIndex = executeHistory.length - 1
  while (
    interruptedIndex >= 0 &&
    executeHistory[interruptedIndex]?.status === 'FAILED' &&
    executeHistory[interruptedIndex]?.error === 'HARNESS_UNAVAILABLE'
  ) {
    const skipped = executeHistory[interruptedIndex]
    if (skipped !== undefined) skippedInfraStageIds.add(skipped.id)
    interruptedIndex -= 1
  }
  const interrupted = executeHistory[interruptedIndex]
  if (
    interrupted === undefined ||
    interrupted.status !== 'FAILED' ||
    interrupted.error === null ||
    !INTERRUPTED_EXECUTE_ERRORS.has(interrupted.error)
  )
    return ok(null)
  const errorLabel = interrupted.error
  if (workflowNode === null || workflowNode.scope_paths.length === 0)
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `SCOPE_VIOLATION: ${errorLabel} 后保留的 WIP 需要 ticket 声明 scope_paths，无法证明边界时拒绝续跑`,
      ),
    )

  const queryDb = <T>(fn: (c: PoolClient) => Promise<T>) =>
    dbClient === undefined ? asRole('keel_control', fn) : fn(dbClient)

  let anchorSeq: string | undefined
  if (errorLabel === 'RUN_TIMEOUT') {
    const failedEvent = await queryDb((c) =>
      c.query<{ seq: string }>(
        `SELECT seq::text AS seq FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedTicketStageFailed'
           AND payload->>'stageId'=$2
         ORDER BY seq DESC LIMIT 1`,
        [task.id, interrupted.id],
      ),
    )
    anchorSeq = failedEvent.rows[0]?.seq
  } else {
    const attemptEvent = await queryDb((c) =>
      c.query<{ seq: string }>(
        `SELECT seq::text AS seq FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedTicketAttemptStarted'
           AND (payload->>'attempt')::int=$2
         ORDER BY seq DESC LIMIT 1`,
        [task.id, interrupted.attempt],
      ),
    )
    const attemptSeq = attemptEvent.rows[0]?.seq
    if (attemptSeq !== undefined) {
      const expiredEvent = await queryDb((c) =>
        c.query<{ seq: string }>(
          `SELECT seq::text AS seq FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedTicketLeaseExpired'
             AND seq > $2::bigint
           ORDER BY seq ASC LIMIT 1`,
          [task.id, attemptSeq],
        ),
      )
      anchorSeq = expiredEvent.rows[0]?.seq
    }
  }
  if (anchorSeq === undefined)
    return err(makeError('WORKSPACE_ERROR', `无法证明脏工作区来自紧接的 ${errorLabel}，拒绝续跑`))

  const laterEvents = await queryDb((c) =>
    c.query<{ type: string; payload: unknown }>(
      `SELECT type,payload FROM managed_ticket_event
       WHERE task_id=$1 AND seq > $2::bigint ORDER BY seq`,
      [task.id, anchorSeq],
    ),
  )
  for (const event of laterEvents.rows) {
    if (event.type === 'ManagedTicketResumed') continue
    if (errorLabel === 'owner lease expired' && event.type === 'ManagedTicketLeaseExpired') continue
    const payload = eventPayload(event.payload)
    if (event.type === 'ManagedTicketAttemptStarted') {
      if (
        payload.stage === 'execute' &&
        Number.isSafeInteger(payload.attempt) &&
        Number(payload.attempt) > interrupted.attempt &&
        Number(payload.attempt) <= maxAllowedAttempt
      )
        continue
      return err(makeError('WORKSPACE_ERROR', `${errorLabel} 后出现不连续的执行尝试，拒绝续跑`))
    }
    if (event.type === 'ManagedTicketDecisionOverridden') {
      let semanticApproved = false
      if (
        decisionBinding?.decisionRequestId !== undefined &&
        decisionBinding.decisionRequestRevision !== undefined &&
        decisionBinding.decisionResolutionId !== undefined &&
        decisionBinding.decisionContextDigest !== undefined &&
        payload.requestId === decisionBinding.decisionRequestId &&
        payload.priorRevision === decisionBinding.decisionRequestRevision - 1 &&
        payload.newRevision === decisionBinding.decisionRequestRevision &&
        payload.resolutionId === decisionBinding.decisionResolutionId &&
        payload.contextDigest === decisionBinding.decisionContextDigest &&
        payload.controlGeneration === Number(task.control_generation) &&
        payload.disposition === 'human_confirmed'
      ) {
        if (typeof payload.optionText === 'string') {
          semanticApproved = decisionContinues(payload.optionText, true)
        } else if (typeof payload.approvedContinue === 'boolean') {
          semanticApproved = payload.approvedContinue
        } else if (typeof payload.optionId === 'string') {
          const optId = payload.optionId
          const resolutionRow = (
            await queryDb((c) =>
              c.query<{ options: unknown; answer_text: string | null }>(
                `SELECT r.options, res.answer AS answer_text
                 FROM managed_decision_request r
                 JOIN managed_decision_resolution res
                   ON res.request_id=r.id AND res.request_revision=r.revision
                 WHERE r.id=$1 AND r.revision=$2 AND res.id=$3`,
                [
                  decisionBinding.decisionRequestId,
                  decisionBinding.decisionRequestRevision,
                  decisionBinding.decisionResolutionId,
                ],
              ),
            )
          ).rows[0]
          semanticApproved =
            resolutionRow !== undefined &&
            isHumanApprovedRecoveryOption(resolutionRow.options, optId, resolutionRow.answer_text)
        }
      }
      if (semanticApproved) continue
      return err(
        makeError('WORKSPACE_ERROR', `${errorLabel} 后出现无关的决策覆盖，不能确认恢复授权`),
      )
    }
    if (event.type === 'ManagedTicketPaused' || event.type === 'ManagedTicketScopeExpanded') {
      continue
    }
    if (
      event.type === 'ManagedTicketTimeoutRecovery' &&
      payload.stage === 'execute' &&
      Number(payload.previousAttempt) === interrupted.attempt
    ) {
      continue
    }
    if (
      (event.type === 'ManagedTicketStageStarted' ||
        event.type === 'ManagedTicketProgress' ||
        event.type === 'ManagedTicketStageFailed') &&
      typeof payload.stageId === 'string' &&
      skippedInfraStageIds.has(payload.stageId)
    ) {
      continue
    }
    return err(
      makeError('WORKSPACE_ERROR', `${errorLabel} 后出现 ${event.type}，不能确认是紧接的中断恢复`),
    )
  }

  if (
    worktree.head !== expectedInput &&
    !(await isAncestor(worktree.path, expectedInput, worktree.head))
  )
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `WORKTREE_DRIFT: worktree HEAD ${worktree.head} 不是绑定输入 ${expectedInput} 的后代，拒绝恢复`,
      ),
    )

  const changed = await workingTreeChangedFiles(worktree.path, expectedInput)
  if (!changed.ok) return changed
  if (changed.value.length === 0)
    return err(makeError('WORKSPACE_ERROR', `${errorLabel} 后没有识别到 ticket 改动`))
  const outside = changed.value.filter(
    (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
  )
  if (outside.length > 0)
    return err(
      makeError(
        'WORKSPACE_ERROR',
        formatScopeViolationDetail({
          context: `${errorLabel} 后保留的 WIP`,
          taskId: task.id,
          allowedScopes: workflowNode.scope_paths,
          workflowScopes: workflowNode.workflow_scope_paths,
          outside,
          suggestAdoptCommit: false,
        }),
      ),
    )
  return ok({
    previousAttempt: interrupted.attempt,
    previousInputCommit: expectedInput,
    inputCommit: worktree.head,
    worktreeState:
      worktree.head === expectedInput
        ? 'dirty'
        : worktree.clean
          ? 'committed'
          : 'committed_and_dirty',
    changedFiles: changed.value,
    dirtyDigest: sha256CanonicalJson({
      head: worktree.head,
      changed_files: changed.value,
    }),
  })
}

export async function decisionRecoveryForExecute(
  task: ManagedTicketTask,
  previous: readonly ManagedTicketStageRecord[],
  node: WorkflowNodeReference | null,
  expectedInput: string,
  worktree: TicketWorktreeState,
  dbClient?: PoolClient,
): Promise<Result<ExecuteRecovery | null>> {
  let blockedIndex = previous.length - 1
  while (
    previous[blockedIndex]?.stage === 'execute' &&
    previous[blockedIndex]?.status === 'FAILED' &&
    ['HARNESS_UNAVAILABLE', 'PROTOCOL_ERROR', 'RUN_TIMEOUT', 'owner lease expired'].includes(
      previous[blockedIndex]?.error ?? '',
    )
  )
    blockedIndex--
  const blocked = previous[blockedIndex]
  const decision = lastDecisionFromHandoff(task.handoff)
  if (
    task.current_stage !== 'execute' ||
    blocked?.stage !== 'execute' ||
    blocked.status !== 'MUST_STOP' ||
    !['DECISION_REQUIRED', 'UNAUTHORIZED_ACTION'].includes(blocked.error ?? '') ||
    decision === undefined
  )
    return ok(null)
  const result = eventPayload(blocked.result)
  if (result.status !== 'blocked' || eventPayload(result.decision).kind !== 'recovery')
    return ok(null)
  const recordedGit = eventPayload(eventPayload(blocked.evidence).git)
  const queryDb = <T>(fn: (c: PoolClient) => Promise<T>) =>
    dbClient === undefined ? asRole('keel_control', fn) : fn(dbClient)
  if (
    eventPayload(eventPayload(task.handoff).last_decision).control_generation !==
      Number(task.control_generation) ||
    !(await recheckTicketDecisionAuthority(task.id, decision, new Date().toISOString(), dbClient))
  )
    return err(makeError('PERMISSION_DENIED', '恢复决定的控制代次或授权依据已失效'))
  const accepted = await queryDb((c) =>
    c.query<{
      seq: string
      options: unknown
      answer_option_id: string
      answer_text: string | null
      disposition: string
    }>(
      `SELECT e.seq::text AS seq, r.options, res.answer_option_id, res.answer AS answer_text, res.disposition
       FROM managed_ticket_event e
       JOIN managed_decision_request r ON r.id::text=e.payload->>'requestId'
       JOIN managed_decision_resolution res ON res.request_id=r.id
         AND res.request_revision=r.revision
       WHERE e.task_id=$1 AND e.type='ManagedTicketDecisionRequested'
         AND e.payload->>'stageId'=$2
         AND r.id=$3 AND r.revision=$4 AND r.status='RESOLVED'
         AND r.managed_ticket_task_id=$1 AND r.workflow_digest=$5
         AND res.id=$6 AND res.context_digest=$7
         AND res.disposition IN ('human_confirmed','delegated')`,
      [
        task.id,
        blocked.id,
        decision.request_id,
        decision.request_revision,
        task.package_digest,
        decision.resolution_id,
        decision.digest,
      ],
    ),
  )
  const acceptedDecision = accepted.rows[0]
  const acceptedValid =
    accepted.rowCount === 1 &&
    acceptedDecision !== undefined &&
    (blocked.error !== 'UNAUTHORIZED_ACTION' ||
      (acceptedDecision.disposition === 'human_confirmed' &&
        isHumanApprovedRecoveryOption(
          acceptedDecision.options,
          acceptedDecision.answer_option_id,
          acceptedDecision.answer_text,
        )))
  if (!acceptedValid) return err(makeError('WORKSPACE_ERROR', '恢复点缺少对应阶段已接纳的恢复决定'))
  if (blocked.error === 'UNAUTHORIZED_ACTION' && blockedIndex !== previous.length - 1) {
    const latestFailure = previous.at(-1)
    if (latestFailure === undefined)
      return err(makeError('WORKSPACE_ERROR', '后续失败后缺少可绑定的最新执行尝试'))
    const failureEvent = await queryDb((c) =>
      c.query<{ seq: string }>(
        `SELECT seq::text AS seq FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedTicketStageFailed'
           AND payload->>'stageId'=$2
         ORDER BY seq DESC LIMIT 1`,
        [task.id, latestFailure.id],
      ),
    )
    const failureSeq = failureEvent.rows[0]?.seq
    const approval = await queryDb((c) =>
      c.query<{
        seq: string
        options: unknown
        answer_option_id: string
        answer_text: string | null
      }>(
        `SELECT e.seq::text AS seq, r.options, res.answer_option_id, res.answer AS answer_text
         FROM managed_ticket_event e
         JOIN managed_decision_request r ON r.id::text=e.payload->>'requestId'
         JOIN managed_decision_resolution res ON res.request_id=r.id
           AND res.request_revision=r.revision
         WHERE e.task_id=$1 AND e.type='ManagedTicketDecisionOverridden'
           AND r.id=$2 AND r.revision::text=e.payload->>'newRevision'
           AND r.revision=$3 AND r.status='RESOLVED'
           AND r.managed_ticket_task_id=$1 AND r.workflow_digest=$4
           AND res.id=$5 AND res.context_digest=$6
           AND res.disposition='human_confirmed'
           AND e.payload->>'priorRevision'=$7
           AND e.payload->>'resolutionId'=res.id::text
           AND e.payload->>'contextDigest'=$6
           AND e.payload->>'controlGeneration'=$8
         ORDER BY e.seq`,
        [
          task.id,
          decision.request_id,
          decision.request_revision,
          task.package_digest,
          decision.resolution_id,
          decision.digest,
          String(decision.request_revision - 1),
          String(task.control_generation),
        ],
      ),
    )
    const approvalRow = approval.rows[0]
    const approvalSeq = approvalRow?.seq
    const approvalAuthorized =
      approval.rowCount === 1 &&
      approvalRow !== undefined &&
      isHumanApprovedRecoveryOption(
        approvalRow.options,
        approvalRow.answer_option_id,
        approvalRow.answer_text,
      )
    if (
      failureEvent.rowCount !== 1 ||
      failureSeq === undefined ||
      !approvalAuthorized ||
      approvalSeq === undefined ||
      BigInt(approvalSeq) <= BigInt(failureSeq)
    )
      return err(
        makeError('PERMISSION_DENIED', '请求动作的一次批准已使用，后续失败后必须重新人工确认'),
      )
  }
  const decisionBinding = {
    decisionRequestId: decision.request_id,
    decisionRequestRevision: decision.request_revision,
    decisionResolutionId: decision.resolution_id,
    decisionContextDigest: decision.digest,
  } as const
  const checkpointHead = recordedGit.output_commit
  if (typeof checkpointHead !== 'string')
    return err(makeError('WORKSPACE_ERROR', '恢复决定缺少已记录的 HEAD'))
  const diff = await diffDigest(worktree.path, task.baseline_commit, checkpointHead)
  if (
    recordedGit.clean !== true ||
    recordedGit.input_commit !== blocked.input_commit ||
    recordedGit.baseline_commit !== task.baseline_commit ||
    recordedGit.branch !== worktree.branch ||
    blocked.evidence_digest !== sha256CanonicalJson(blocked.evidence) ||
    blocked.output_digest !== sha256CanonicalJson(blocked.result) ||
    !diff.ok ||
    diff.value !== recordedGit.diff_digest ||
    !(await isAncestor(worktree.path, expectedInput, checkpointHead))
  )
    return err(makeError('WORKSPACE_ERROR', '恢复决定的原始 HEAD/diff 证据不一致'))
  if (
    previous.at(-1)?.error === 'RUN_TIMEOUT' ||
    previous.at(-1)?.error === 'owner lease expired'
  ) {
    if (!(await isAncestor(worktree.path, checkpointHead, worktree.head)))
      return err(makeError('WORKSPACE_ERROR', '超时恢复不能丢弃已批准的恢复提交'))
    const timeout = await interruptedExecuteRecovery(
      task,
      task.attempts,
      'execute',
      previous,
      node,
      expectedInput,
      worktree,
      decisionBinding,
      dbClient,
    )
    if (!timeout.ok) return timeout
    if (timeout.value === null)
      return err(makeError('WORKSPACE_ERROR', '重新批准后仍找不到可续跑的执行恢复点'))
    return ok({ ...timeout.value, ...decisionBinding })
  }
  if (recordedGit.clean === true && checkpointHead === expectedInput) {
    const liveChanged = await workingTreeChangedFiles(worktree.path, expectedInput)
    if (!liveChanged.ok) return liveChanged
    if (!worktree.clean || worktree.head !== expectedInput || liveChanged.value.length > 0)
      return err(
        makeError(
          'WORKSPACE_ERROR',
          'RECOVERY_DRIFT: 无改动恢复批准后出现了未获批准的工作区或提交变化',
        ),
      )
    return ok({
      previousAttempt: blocked.attempt,
      previousInputCommit: expectedInput,
      inputCommit: expectedInput,
      worktreeState: 'committed',
      changedFiles: [],
      dirtyDigest: sha256CanonicalJson({ head: expectedInput, changed_files: [] }),
      ...decisionBinding,
    })
  }
  if (
    !worktree.clean ||
    checkpointHead !== worktree.head ||
    previous.slice(blockedIndex + 1).some((record) => record.input_commit !== checkpointHead)
  )
    return err(makeError('WORKSPACE_ERROR', '恢复决定后的现场与已记录 HEAD/diff 不一致'))
  const changed = await workingTreeChangedFiles(worktree.path, expectedInput)
  if (!changed.ok) return changed
  if (
    node === null ||
    node.scope_paths.length === 0 ||
    changed.value.length === 0 ||
    changed.value.some((path) => !node.scope_paths.some((scope) => scopeAllows(scope, path)))
  )
    return err(makeError('WORKSPACE_ERROR', 'SCOPE_VIOLATION: 决策恢复点无法证明 scope 边界'))
  return ok({
    previousAttempt: blocked.attempt,
    previousInputCommit: expectedInput,
    inputCommit: worktree.head,
    worktreeState: 'committed',
    changedFiles: changed.value,
    dirtyDigest: sha256CanonicalJson({ head: worktree.head, changed_files: changed.value }),
    ...decisionBinding,
  })
}

export async function dispatchApprovedVerifyRework(
  claim: ManagedTicketClaim,
  failed: ManagedTicketStageRecord,
  binding: RecoveryBinding,
  history: readonly RecoveryAttempt[],
  worktree: TicketWorktreeState,
  workflowNode: WorkflowNodeReference | null,
  recheckAuthority: (
    taskId: string,
    decision: {
      readonly request_id: string
      readonly request_revision: number
      readonly resolution_id: string
      readonly digest: string
    },
    now: string,
    client?: PoolClient,
  ) => Promise<boolean>,
): Promise<Result<boolean>> {
  const decision = lastDecisionFromHandoff(claim.task.handoff)
  if (
    decision === undefined ||
    eventPayload(eventPayload(claim.task.handoff).last_decision).control_generation !==
      Number(claim.task.control_generation)
  )
    return ok(false)
  const checks = failedChecks(failed.result)
  const failure = verifyCheckFailure(failed.id, checks)
  const recorded = objectRecord(objectRecord(failed.evidence)?.recovery)
  const diff = await diffDigest(worktree.path, claim.task.baseline_commit, worktree.head)
  const git = objectRecord(objectRecord(failed.evidence)?.git)
  if (
    checks.length === 0 ||
    !diff.ok ||
    git?.diff_digest !== diff.value ||
    git.clean !== true ||
    git.branch !== worktree.branch ||
    failed.output_commit !== worktree.head ||
    failed.output_digest !== sha256CanonicalJson(failed.result) ||
    failed.evidence_digest !== sha256CanonicalJson(failed.evidence) ||
    recorded?.binding === undefined ||
    sha256CanonicalJson(recorded.binding) !== sha256CanonicalJson(binding) ||
    objectRecord(recorded?.failure)?.fingerprint !== failure.fingerprint
  )
    return ok(false)
  const selection = selectRecovery({
    stage: 'verify',
    binding,
    failure,
    history,
    remaining: verifyRecoveryRemaining(claim),
    authorization: { action: 'rework', stage: 'verify', binding, ...failure },
  })
  if (selection.action !== 'rework') return ok(false)
  return withManagedTicketClaim(claim, async (c) => {
    const accepted = await c.query<{
      options: unknown
      answer_option_id: string
      answer_text: string | null
    }>(
      `SELECT r.options, res.answer_option_id, res.answer AS answer_text
       FROM managed_ticket_event e
       JOIN managed_decision_request r ON r.id::text=e.payload->>'requestId'
       JOIN managed_decision_resolution res ON res.request_id=r.id
         AND res.request_revision=r.revision
       WHERE e.task_id=$1 AND e.type='ManagedTicketDecisionRequested' AND e.payload->>'stageId'=$2
         AND r.id=$3 AND r.revision=$4 AND r.status='RESOLVED'
         AND r.managed_ticket_task_id=$1 AND r.workflow_digest=$5 AND r.attempt_id=$6
         AND r.kind='recovery' AND r.action_category=$7 AND r.decision_key=$8
         AND res.id=$9 AND res.context_digest=$10
         AND res.disposition IN ('human_confirmed', 'delegated')
         AND r.constraints @> $11::jsonb`,
      [
        claim.task.id,
        failed.id,
        decision.request_id,
        decision.request_revision,
        binding.packageDigest,
        String(failed.attempt),
        VERIFY_REWORK_ACTION,
        VERIFY_REWORK_DECISION.decision_key,
        decision.resolution_id,
        decision.digest,
        JSON.stringify([
          `stage:${failed.id}`,
          `binding:${sha256CanonicalJson(binding)}`,
          `evidence:${failed.evidence_digest}`,
        ]),
      ],
    )
    const row = accepted.rows[0]
    if (
      accepted.rowCount !== 1 ||
      row === undefined ||
      !isHumanApprovedRecoveryOption(row.options, row.answer_option_id, row.answer_text) ||
      !(await recheckAuthority(claim.task.id, decision, new Date().toISOString(), c))
    )
      return false
    if (workflowNode !== null)
      await invalidateNodeEvidence(
        c,
        workflowNode.workflow_id,
        workflowNode.id,
        'targeted rework approved for a failed verification',
        ['verify', 'review', 'land'],
      )
    assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
    await c.query(
      `UPDATE managed_ticket_task SET status='READY',current_stage='execute',
       lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
      [claim.task.id],
    )
    await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
      stage: 'verify',
      stageId: failed.id,
      reason: selection.reason,
      binding,
      fingerprint: failure.fingerprint,
      reworkCount: claim.task.rework_count,
      requestId: decision.request_id,
      requestRevision: decision.request_revision,
      resolutionId: decision.resolution_id,
      controlGeneration: Number(claim.task.control_generation),
    })
    return true
  })
}

export { recheckTicketDecisionAuthority } from './decision-store.js'
export { openFindingEntries } from './ticket-gates.js'
