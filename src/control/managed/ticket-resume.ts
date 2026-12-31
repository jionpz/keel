import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { type ErrorKind, err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedExecutionProvenance,
  ManagedTicketStageInput,
  ManagedTicketStageName,
  ManagedTicketStageRecord,
  ManagedTicketStageRunner,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { ProjectCheck, ProjectCheckResult } from '../../contracts/project-verification.js'
import { type Context, type Usage, ZERO_USAGE } from '../../contracts/types.js'
import type { ToolPolicyDocument } from '../../execution/tool-policy.js'
import { asRole } from '../../fact/db.js'
import type { JstackTicketPackage, ManagedTicketStageResult } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { COMMIT_POLICY_COLUMNS, commitPolicyFromRow } from '../../shared/commit-policy.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../../shared/managed-limits.js'
import {
  parseProjectVerificationBinding,
  projectVerificationDigest,
} from '../../shared/project-verification.js'
import { normalizeIssueReferenceKey, pullRequestTitle, ticketPrBody } from '../pr-description.js'
import type { RecoveryAttempt, RecoveryBinding, RecoveryFailure } from '../recovery-policy.js'
import { selectRecovery } from '../recovery-policy.js'
import { enqueueActionIntent, getRepoBinding, type RepoActionBinding } from './action-store.js'
import {
  readRepoAutonomyCapabilitiesInTx,
  resolveAutonomyRuntimeCapabilities,
} from './autonomy-runtime.js'
import {
  extractStageObligationSnapshot,
  validateStageObligationVerifications,
} from './requirement-obligations.js'
import { checkHighAutonomyRootBudgetInTx, evaluateVerifyReworkProgress } from './rework-progress.js'
import {
  failedChecks,
  failNonVerifyHarnessUnavailable,
  failStage,
  isVerifiedUnacceptedAttemptFailure,
  isVerifyEnvMissingToolsFailure,
  lastDecisionFromHandoff,
  loadTicketPackage,
  type ManagedTicketStageWorker,
  type ManagedTicketTickResult,
  type ManagedTicketWorker,
  pauseForDecision,
  recordWorkflowStageEvidence,
  type VerifyRecoveryEvidence,
  verifyFailureSummary,
} from './ticket-gates.js'
import {
  stageGateDigest,
  tryNormalizeMalformedCommitRef,
  validateTicketStageResult,
} from './ticket-protocol.js'
import {
  commitPolicyReworkForTask,
  decisionRecoveryForExecute,
  hasExecuteEvidence,
  integrationConflictForTask,
  interruptedExecuteRecovery,
  MANAGED_TICKET_REWORK_LIMIT,
  readActiveReworkEnvelope,
  verifyCheckFailure,
  verifyRecoveryRemaining,
  verifyWorktreeCommitProvenance,
} from './ticket-rework.js'
import {
  expandManagedTicketScopeInTx,
  type WorkflowNodeReference,
  workflowNodeForTicketInTx,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  type ManagedTicketClaim,
  objectRecord,
  readLiveConflictBaselineAnchor,
  ticketEvent,
  watchManagedTicketOwnership,
  withManagedTicketClaim,
} from './ticket-store.js'
import { runVerificationReports, type VerifyExecRun } from './ticket-verification.js'
import {
  inspectTicketWorktree,
  isAncestor,
  reattachWorktreeToBoundBranch,
  resolveCommit,
  resolveExpectedTicketBranchInTx,
  resolveSemanticCommitMessage,
  type TicketWorktreeState,
  worktreeStateFingerprint,
} from './ticket-workspace.js'
import { invalidateNodeEvidence } from './workflow-store.js'

export type TicketResumeWorktreeAssessment =
  | { readonly kind: 'clean'; readonly expectedInput: string }
  | {
      readonly kind: 'recoverable'
      readonly expectedInput: string
      readonly reason: 'decision_recovery' | 'commit_policy_rework' | 'interrupted_execute'
    }
  | {
      readonly kind: 'adoptable_commit'
      readonly expectedInput: string
      readonly head: string
    }
  | {
      readonly kind: 'drifted'
      readonly expectedInput: string
      readonly head: string
      readonly clean: boolean
    }
  | {
      readonly kind: 'missing_worktree'
      readonly expectedInput: string
      readonly detail: string
    }

/** 重复 verify 失败满足自动返工条件时，将 ticket 重置回 execute 并作废后续节点证据。 */
export async function dispatchAutoVerifyRework(
  claim: ManagedTicketClaim,
  stageId: string,
  inputCommit: string,
  result: ManagedTicketStageResult,
  recoveryEvidence: Readonly<Record<string, unknown>> & {
    readonly recovery: VerifyRecoveryEvidence
  },
  usage: Usage,
  verifyRecovery: VerifyRecoveryEvidence,
  workflowNode: WorkflowNodeReference | null,
  highAutonomy = false,
): Promise<Result<ManagedTicketTickResult>> {
  const persisted = await withManagedTicketClaim(claim, async (c) => {
    if (highAutonomy) {
      const budgetCheck = await checkHighAutonomyRootBudgetInTx(c, {
        taskId: claim.task.id,
        repoId: claim.task.repo_id,
        now: new Date().toISOString(),
      })
      if (!budgetCheck.allowed) {
        return { paused: true as const, code: budgetCheck.code, detail: budgetCheck.detail }
      }
    }
    await c.query(
      `UPDATE managed_ticket_stage
       SET status='REWORK',output_commit=$2,output_digest=$3,
           evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,
           usage=$7::jsonb,error='VERIFICATION_FAILED',ended_at=now()
       WHERE id=$1`,
      [
        stageId,
        inputCommit,
        sha256CanonicalJson(result),
        sha256CanonicalJson(recoveryEvidence),
        JSON.stringify(result),
        JSON.stringify(recoveryEvidence),
        JSON.stringify(usage),
      ],
    )
    if (workflowNode !== null) {
      await invalidateNodeEvidence(
        c,
        workflowNode.workflow_id,
        workflowNode.id,
        'auto rework requested after repeated verify failure',
        ['verify', 'review', 'land'],
      )
    }
    assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY',current_stage='execute',
           max_attempts=CASE WHEN $2::boolean AND max_attempts >= 12 THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
           lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now()
       WHERE id=$1`,
      [claim.task.id, highAutonomy],
    )
    await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
      stage: 'verify',
      stageId,
      reason: verifyRecovery.selection.reason,
      binding: verifyRecovery.binding,
      fingerprint: verifyRecovery.failure.fingerprint,
      reworkCount: claim.task.rework_count,
    })
    return { paused: false as const }
  })
  if (!persisted.ok) return persisted
  if (persisted.value.paused) {
    return failStage(claim, stageId, persisted.value.code, usage, true, persisted.value.detail, {
      evidence: recoveryEvidence,
      output: { commit: inputCommit, result },
    })
  }
  return ok({ taskId: claim.task.id, status: 'READY', stage: 'verify' })
}

/** verify runner 执行失败时按恢复策略决策是否重试阶段并记录失败证据。 */
export async function failVerifyRunner(
  claim: ManagedTicketClaim,
  stageId: string,
  error: { readonly kind: ErrorKind; readonly detail: string },
  usage: Usage,
  binding: RecoveryBinding,
  history: readonly RecoveryAttempt[],
  evidence: Record<string, unknown> = {},
  options?: {
    readonly provenance?: ManagedExecutionProvenance
    readonly worktreeUnchangedInAttempt?: boolean
    readonly nowIso?: string
  },
): Promise<Result<ManagedTicketTickResult>> {
  const failure: RecoveryFailure = {
    kind: ['HARNESS_UNAVAILABLE', 'RUN_TIMEOUT', 'RUN_STALLED', 'CONFLICT'].includes(error.kind)
      ? 'infrastructure'
      : 'terminal',
    error: error.kind,
    fingerprint: error.kind,
    evidenceRef: stageId,
  }
  const admissionExempt = isVerifiedUnacceptedAttemptFailure({
    errorKind: error.kind,
    detail: error.detail,
    usage,
    ...(options?.provenance === undefined ? {} : { provenance: options.provenance }),
    ...(options?.worktreeUnchangedInAttempt === undefined
      ? {}
      : { worktreeUnchangedInAttempt: options.worktreeUnchangedInAttempt }),
  })
  if (admissionExempt && binding.commit !== null) {
    const autonomyCaps = await asRole('keel_control', (c) =>
      readRepoAutonomyCapabilitiesInTx(c, claim.task.repo_id),
    )
    if (autonomyCaps.autoExtendAttempts) {
      const previousStages = await asRole('keel_control', (c) =>
        listManagedTicketStagesInTx(c, claim.task.id),
      )
      return failNonVerifyHarnessUnavailable(
        claim,
        'verify',
        stageId,
        binding.commit,
        previousStages,
        usage,
        error.detail,
        {
          admissionExempt: true,
          ...(options?.provenance === undefined ? {} : { provenance: options.provenance }),
          ...(options?.worktreeUnchangedInAttempt === undefined
            ? {}
            : { worktreeUnchangedInAttempt: options.worktreeUnchangedInAttempt }),
          ...(options?.nowIso === undefined ? {} : { nowIso: options.nowIso }),
          extraEvidence: {
            ...evidence,
            recovery: {
              binding,
              failure,
              selection: {
                action: 'retry_stage',
                reason: 'transient_infrastructure',
                evidenceRef: stageId,
                budget: 'infrastructure',
              },
            },
          },
        },
      )
    }
  }
  const selection = selectRecovery({
    stage: 'verify',
    binding,
    failure,
    history,
    remaining: {
      ...verifyRecoveryRemaining(claim),
      infrastructure: history.some((attempt) => attempt.action === 'retry_stage')
        ? 0
        : verifyRecoveryRemaining(claim).infrastructure,
    },
  })
  return failStage(
    claim,
    stageId,
    error.kind,
    usage,
    selection.action !== 'retry_stage',
    error.detail,
    {
      evidence: { ...evidence, recovery: { binding, failure, selection } },
    },
    undefined,
    {
      admissionExempt,
      ...(options?.provenance === undefined ? {} : { provenance: options.provenance }),
      ...(options?.worktreeUnchangedInAttempt === undefined
        ? {}
        : { worktreeUnchangedInAttempt: options.worktreeUnchangedInAttempt }),
      ...(options?.nowIso === undefined ? {} : { nowIso: options.nowIso }),
    },
  )
}

/**
 * 评估 PAUSED ticket 在恢复前的 worktree 状态：区分干净工作区、可自动续跑恢复点、
 * 可通过 `--adopt-commit` 采纳的完整成品提交，以及需要 `--reset-worktree` 备份清理的漂移。
 */
export async function assessTicketResumeWorktree(
  c: PoolClient,
  task: ManagedTicketTask,
  options: { readonly mode?: 'autonomous' | 'operator_explicit' } = {},
): Promise<TicketResumeWorktreeAssessment> {
  const previous = await listManagedTicketStagesInTx(c, task.id)
  const expectedInput = expectedInputCommit(task, previous)
  const worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) {
    return { kind: 'missing_worktree', expectedInput, detail: worktree.error.detail }
  }
  const workflowNode = await workflowNodeForTicketInTx(c, task.id)
  const expectedBranch = await resolveExpectedTicketBranchInTx(c, task, {
    workflowNode,
    stages: previous,
  })
  if (worktree.value.clean && worktree.value.head === expectedInput) {
    if (worktree.value.branch === 'HEAD') {
      return {
        kind: 'drifted',
        expectedInput,
        head: worktree.value.head,
        clean: true,
      }
    }
    return { kind: 'clean', expectedInput }
  }
  if (
    task.current_stage === 'execute' &&
    commitPolicyReworkForTask(
      task.handoff,
      previous,
      worktree.value.head,
      expectedInput,
      worktree.value.clean,
    ) !== null
  ) {
    return { kind: 'recoverable', expectedInput, reason: 'commit_policy_rework' }
  }

  if (task.current_stage === 'execute') {
    const decided = await decisionRecoveryForExecute(
      task,
      previous,
      workflowNode,
      expectedInput,
      worktree.value,
      c,
    )
    if (
      (decided.ok && decided.value !== null) ||
      (!decided.ok && decided.error.kind === 'PERMISSION_DENIED')
    ) {
      return { kind: 'recoverable', expectedInput, reason: 'decision_recovery' }
    }
    const interrupted = await interruptedExecuteRecovery(
      task,
      task.attempts,
      task.current_stage,
      previous,
      workflowNode,
      expectedInput,
      worktree.value,
      undefined,
      c,
    )
    if (interrupted.ok && interrupted.value !== null) {
      return { kind: 'recoverable', expectedInput, reason: 'interrupted_execute' }
    }
  }

  if (
    ['execute', 'verify', 'review', 'land'].includes(task.current_stage) &&
    worktree.value.clean &&
    worktree.value.head !== expectedInput
  ) {
    const candidateWorktree =
      worktree.value.branch === 'HEAD' || !worktree.value.branch.startsWith('ai/')
        ? { ...worktree.value, branch: expectedBranch }
        : worktree.value
    const repoBinding = await getRepoBinding(task.repo_id)
    const provenance = await verifyWorktreeCommitProvenance({
      task,
      previous,
      workflowNode,
      repoBinding,
      expectedInput,
      worktree: candidateWorktree,
      mode: options.mode ?? 'operator_explicit',
      dbClient: c,
    })
    if (provenance.ok) {
      return { kind: 'adoptable_commit', expectedInput, head: worktree.value.head }
    }
  }

  return {
    kind: 'drifted',
    expectedInput,
    head: worktree.value.head,
    clean: worktree.value.clean,
  }
}

/** 确认是已接纳成品的同头重入，不把“没有新提交”当作已完成的证据。 */
export async function reverifyAcceptedExecuteInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  now: string,
  options?: { readonly explicitReverify?: boolean },
): Promise<boolean> {
  const explicitReverify = options?.explicitReverify === true
  if (!explicitReverify) {
    if (
      task.current_stage !== 'execute' ||
      task.pending_decision_id !== null ||
      task.last_error?.startsWith('STAGE_GATE_FAILED: execute 未产生新提交，') !== true
    )
      return false
  } else if (!['execute', 'verify', 'review', 'land'].includes(task.current_stage)) {
    return false
  }
  const previous = await listManagedTicketStagesInTx(c, task.id)
  const head = expectedInputCommit(task, previous)
  const handoff = objectRecord(task.handoff)
  if (!explicitReverify) {
    const last = previous.at(-1)
    if (last?.stage !== 'execute' || last.status !== 'FAILED' || last.error !== 'STAGE_GATE_FAILED')
      return false
    if (
      task.last_error !== `STAGE_GATE_FAILED: execute 未产生新提交，HEAD 仍停留在输入提交 ${head}`
    )
      return false
    if (
      readActiveReworkEnvelope(handoff, head) !== null ||
      integrationConflictForTask(handoff) !== null
    )
      return false
  } else if (integrationConflictForTask(handoff) !== null) {
    return false
  }

  const source = previous.findLast(
    (record) =>
      record.stage === 'execute' && (record.status === 'SUCCEEDED' || record.status === 'REUSED'),
  )
  if (
    source === undefined ||
    source.output_commit !== head ||
    source.input_commit === head ||
    source.package_digest !== task.package_digest ||
    source.baseline_commit !== task.baseline_commit ||
    source.ended_at === null ||
    (!explicitReverify &&
      previous.some(
        (record) =>
          record.attempt > source.attempt &&
          (record.status === 'REWORK' || record.status === 'MUST_STOP'),
      ))
  )
    return false
  if (!explicitReverify) {
    const sourceTime = new Date(source.ended_at).getTime()
    if (
      [
        objectRecord(handoff?.spec_supplement_latest)?.received_at,
        objectRecord(handoff?.supervisor_guidance)?.recorded_at,
      ].some(
        (value) =>
          value !== undefined && (typeof value !== 'string' || !(Date.parse(value) < sourceTime)),
      )
    )
      return false
  }

  const result = validateTicketStageResult(source.result)
  const git = objectRecord(objectRecord(source.evidence)?.git)
  if (
    !result.ok ||
    result.value.stage !== 'execute' ||
    result.value.status !== 'completed' ||
    git?.output_commit !== head ||
    git.input_commit !== source.input_commit ||
    git.baseline_commit !== task.baseline_commit ||
    git.clean !== true ||
    source.output_digest !== sha256CanonicalJson(source.result) ||
    source.evidence_digest !== sha256CanonicalJson(source.evidence)
  )
    return false

  let worktree = await inspectTicketWorktree(task.worktree_path)
  const workflowNode = await workflowNodeForTicketInTx(c, task.id)
  if (
    worktree.ok &&
    worktree.value.clean &&
    worktree.value.head === head &&
    (worktree.value.branch === 'HEAD' || !worktree.value.branch.startsWith('ai/'))
  ) {
    const expectedBranch = await resolveExpectedTicketBranchInTx(c, task, {
      workflowNode,
      stages: previous,
    })
    const reattached = await reattachWorktreeToBoundBranch({
      worktreePath: task.worktree_path,
      expectedBranch,
      targetHeadSha: head,
      baselineCommit: task.baseline_commit,
      expectedInputCommit: head,
    })
    if (reattached.ok && reattached.value.reattached) {
      worktree = {
        ...worktree,
        value: {
          path: reattached.value.path,
          head: reattached.value.head,
          branch: reattached.value.branch,
          clean: reattached.value.clean,
        },
      }
    }
  }
  if (
    !worktree.ok ||
    !worktree.value.clean ||
    worktree.value.head !== head ||
    (worktree.value.branch !== git.branch &&
      !(git.branch === 'HEAD' && worktree.value.branch.startsWith('ai/')))
  )
    return false
  let reusedFromEvidenceId: string | null = source.reused_from_evidence_id
  if (workflowNode !== null) {
    let priorProof = await c.query<{ id: string }>(
      `SELECT id FROM managed_workflow_evidence
       WHERE workflow_id=$1 AND node_id=$2 AND stage='execute' AND status='VALID'
         AND input_commit=$3 AND result_digest=$4 AND evidence_digest=$5
       LIMIT 1`,
      [
        workflowNode.workflow_id,
        workflowNode.id,
        head,
        source.output_digest,
        source.evidence_digest,
      ],
    )
    if (priorProof.rowCount !== 1 && explicitReverify) {
      const invalidatedProof = (
        await c.query<{ id: string; target_digest: string }>(
          `SELECT id, target_digest
           FROM managed_workflow_evidence
           WHERE workflow_id=$1 AND node_id=$2 AND stage='execute' AND status='INVALIDATED'
             AND input_commit=$3 AND result_digest=$4 AND evidence_digest=$5
           ORDER BY created_at DESC
           LIMIT 1`,
          [
            workflowNode.workflow_id,
            workflowNode.id,
            head,
            source.output_digest,
            source.evidence_digest,
          ],
        )
      ).rows[0]
      if (invalidatedProof !== undefined) {
        const conflict = await c.query(
          `SELECT 1 FROM managed_workflow_evidence
           WHERE workflow_id=$1 AND stage='execute' AND target_digest=$2 AND status='VALID' AND id<>$3
           LIMIT 1`,
          [workflowNode.workflow_id, invalidatedProof.target_digest, invalidatedProof.id],
        )
        if (conflict.rowCount === 0) {
          await c.query(
            `UPDATE managed_workflow_evidence
             SET status='VALID', invalidated_at=NULL, invalidated_reason=NULL
             WHERE id=$1 AND status='INVALIDATED'`,
            [invalidatedProof.id],
          )
          priorProof = await c.query<{ id: string }>(
            `SELECT id FROM managed_workflow_evidence
             WHERE id=$1 AND status='VALID'`,
            [invalidatedProof.id],
          )
        }
      }
    }
    if (priorProof.rowCount !== 1) return false
    reusedFromEvidenceId = priorProof.rows[0]?.id ?? reusedFromEvidenceId
  }
  const provenance = await verifyWorktreeCommitProvenance({
    task,
    previous,
    workflowNode,
    repoBinding: await getRepoBinding(task.repo_id, c),
    expectedInput: source.input_commit,
    worktree: worktree.value,
    mode: 'operator_explicit',
    dbClient: c,
    now,
  })
  if (
    !provenance.ok ||
    provenance.value.diffDigestValue !== git.diff_digest ||
    (provenance.value.autoExpandPaths?.length ?? 0) > 0
  )
    return false
  const latestExecute = previous.filter((record) => record.stage === 'execute').at(-1)
  if (explicitReverify && latestExecute !== undefined && latestExecute.id !== source.id) {
    const nextAttempt = latestExecute.attempt + 1
    await c.query(
      `INSERT INTO managed_ticket_stage(
         id, task_id, stage, attempt, status, package_digest, baseline_commit,
         input_commit, output_commit, input_digest, output_digest, gate_digest,
         evidence_digest, result, evidence, usage, reused_from_evidence_id,
         started_at, ended_at
       ) VALUES(
         gen_random_uuid(), $1, 'execute', $2, 'REUSED', $3, $4,
         $5, $6, $7, $8, $9,
         $10, $11::jsonb, $12::jsonb, '{}'::jsonb, $13,
         $14, $14
       )`,
      [
        task.id,
        nextAttempt,
        source.package_digest,
        source.baseline_commit,
        source.input_commit,
        source.output_commit,
        source.input_digest,
        source.output_digest,
        source.gate_digest ?? null,
        source.evidence_digest,
        source.result === null ? null : JSON.stringify(source.result),
        source.evidence === null ? null : JSON.stringify(source.evidence),
        reusedFromEvidenceId,
        now,
      ],
    )
  }
  if (workflowNode !== null)
    await invalidateNodeEvidence(
      c,
      workflowNode.workflow_id,
      workflowNode.id,
      'accepted execute head needs fresh verification',
      ['verify', 'review', 'land'],
    )
  await ticketEvent(c, task.id, 'ManagedTicketAcceptedExecuteReverifyRequested', {
    stageId: source.id,
    headSha: head,
    diffDigest: provenance.value.diffDigestValue,
  })
  return true
}

/**
 * 校验工作区里的已提交成品（支持 `execute | verify | review | land` 阶段，并自动归位游离的 `ai/*` 分支）：
 * 写入合法的 `execute` 阶段与 workflow 证据；若停在 `land` 且当前 `head` 已具备同提交的有效 `verify` + `review` 证据，
 * 保持 `nextStage = 'land'` 直接恢复确定性交付，否则推进到 `READY / verify`（#721-35）。
 */
export async function adoptManagedTicketCommitInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  now: string,
  options: { readonly mode?: 'autonomous' | 'operator_explicit' } = {},
): Promise<
  Result<{
    readonly commit: string
    readonly attempt: number
    readonly nextStage: 'verify' | 'land'
  }>
> {
  if (!['execute', 'verify', 'review', 'land'].includes(task.current_stage)) {
    return err(
      makeError(
        'CONFLICT',
        `只有停在 execute、verify、review 或 land 阶段的 ticket 支持 --adopt-commit，当前阶段为 ${task.current_stage}`,
      ),
    )
  }
  const loaded = await loadTicketPackage(c, task.package_digest)
  if (!loaded.ok) return loaded
  const stageDefinition = loaded.value.package.stages.find((entry) => entry.stage === 'execute')
  if (stageDefinition === undefined) {
    return err(makeError('PROTOCOL_ERROR', '固定包缺少 execute 阶段定义'))
  }

  const previous = await listManagedTicketStagesInTx(c, task.id)
  const expectedInput = expectedInputCommit(task, previous)
  let worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) return err(makeError('WORKSPACE_ERROR', worktree.error.detail))
  const workflowNode = await workflowNodeForTicketInTx(c, task.id)
  const expectedBranch = await resolveExpectedTicketBranchInTx(c, task, {
    workflowNode,
    stages: previous,
  })
  if (
    worktree.value.clean &&
    (worktree.value.branch === 'HEAD' || !worktree.value.branch.startsWith('ai/'))
  ) {
    const reattached = await reattachWorktreeToBoundBranch({
      worktreePath: task.worktree_path,
      expectedBranch,
      targetHeadSha: worktree.value.head,
      baselineCommit: task.baseline_commit,
      expectedInputCommit: expectedInput,
    })
    if (!reattached.ok) return reattached
    if (reattached.value.reattached) {
      worktree = {
        ...worktree,
        value: {
          path: reattached.value.path,
          head: reattached.value.head,
          branch: reattached.value.branch,
          clean: reattached.value.clean,
        },
      }
    }
  }

  const isSameHeadStageAdoption =
    task.current_stage !== 'execute' &&
    worktree.value.clean &&
    worktree.value.head === expectedInput &&
    expectedInput !== task.baseline_commit
  const priorSameHeadExec = isSameHeadStageAdoption
    ? [...previous]
        .reverse()
        .find(
          (record) =>
            record.stage === 'execute' &&
            (record.status === 'SUCCEEDED' || record.status === 'REUSED') &&
            record.output_commit === expectedInput,
        )
    : undefined
  const provenanceBaseInput = isSameHeadStageAdoption
    ? priorSameHeadExec !== undefined && priorSameHeadExec.input_commit !== expectedInput
      ? priorSameHeadExec.input_commit
      : task.baseline_commit
    : expectedInput

  const repoBinding = await getRepoBinding(task.repo_id)
  const provenance = await verifyWorktreeCommitProvenance({
    task,
    previous,
    workflowNode,
    repoBinding,
    expectedInput: provenanceBaseInput,
    worktree: worktree.value,
    mode: options.mode ?? 'operator_explicit',
    dbClient: c,
    now,
  })
  if (!provenance.ok) {
    const errKind: ErrorKind = [
      'NO_NEW_COMMIT',
      'EMPTY_DELTA',
      'SCOPE_VIOLATION',
      'COMMIT_POLICY_VIOLATION',
    ].includes(provenance.reasonCode)
      ? 'STAGE_GATE_FAILED'
      : 'WORKSPACE_ERROR'
    return err(makeError(errKind, provenance.detail))
  }
  const head = worktree.value.head
  const changedDiff = { ok: true as const, value: provenance.value.diffDigestValue }

  const projectBinding = parseProjectVerificationBinding(task.project_verification)
  if (!projectBinding.ok) return projectBinding
  const verificationDigest =
    projectBinding.value === null ? undefined : projectVerificationDigest(projectBinding.value)

  const stageId = randomUUID()
  const attempt = Math.max(task.attempts, ...previous.map((record) => record.attempt), 0) + 1
  const gateDigest = stageGateDigest(stageDefinition)
  let effectiveWorkflowNode = workflowNode
  if (
    effectiveWorkflowNode !== null &&
    provenance.value.autoExpandPaths !== undefined &&
    provenance.value.autoExpandPaths.length > 0
  ) {
    const expanded = await expandManagedTicketScopeInTx(
      c,
      task,
      provenance.value.autoExpandPaths,
      Number(task.control_generation),
      {
        autoExpanded: true,
        reason: provenance.value.autoExpandReason ?? 'commit_adoption_auto_expand',
      },
    )
    if (!expanded.ok) return expanded
    effectiveWorkflowNode = {
      ...effectiveWorkflowNode,
      scope_paths: expanded.value.nextScopePaths,
    }
  }

  let canKeepLandStage = false
  if (
    isSameHeadStageAdoption &&
    task.current_stage === 'land' &&
    (provenance.value.autoExpandPaths?.length ?? 0) === 0
  ) {
    const hasStageProof = (stageName: 'verify' | 'review'): boolean => {
      const latest = previous.filter((rec) => rec.stage === stageName).at(-1)
      if (
        latest === undefined ||
        (latest.status !== 'SUCCEEDED' && latest.status !== 'REUSED') ||
        latest.input_commit !== head ||
        latest.output_commit !== head ||
        latest.package_digest !== task.package_digest
      ) {
        return false
      }
      const gitObj = objectRecord(objectRecord(latest.evidence)?.git)
      return gitObj?.diff_digest === changedDiff.value
    }
    let hasWorkflowProof = true
    if (effectiveWorkflowNode !== null) {
      const validRows = await c.query<{ stage: string }>(
        `SELECT DISTINCT stage
         FROM managed_workflow_evidence
         WHERE workflow_id = $1
           AND graph_version = $2
           AND node_id = $3
           AND status = 'VALID'
           AND stage IN ('verify', 'review')
           AND input_commit = $4
           AND diff_digest = $5`,
        [
          effectiveWorkflowNode.workflow_id,
          effectiveWorkflowNode.graph_version,
          effectiveWorkflowNode.id,
          head,
          changedDiff.value,
        ],
      )
      const stagesSet = new Set(validRows.rows.map((r) => r.stage))
      hasWorkflowProof = stagesSet.has('verify') && stagesSet.has('review')
    }
    canKeepLandStage = hasStageProof('verify') && hasStageProof('review') && hasWorkflowProof
  }
  const nextStage: 'verify' | 'land' = canKeepLandStage ? 'land' : 'verify'

  const inputDigest = sha256CanonicalJson({
    adopted_commit: head,
    expected_input: provenanceBaseInput,
    package_digest: task.package_digest,
  })
  const result: ManagedTicketStageResult = {
    schema_version: '1.0',
    stage: 'execute',
    status: 'completed',
    summary: `控制面校验并采纳已提交成品 ${head}，进入 ${nextStage}`,
    commit: head,
    worktree_head: head,
  }
  const evidence = {
    git: {
      baseline_commit: task.baseline_commit,
      input_commit: provenanceBaseInput,
      output_commit: head,
      branch: worktree.value.branch,
      clean: true,
      diff_digest: changedDiff.value,
    },
    checks: [],
    review: null,
    land: null,
    adopted_commit: {
      source: 'ticket_resume',
      adopted_at: now,
      previous_input_commit: provenanceBaseInput,
    },
  }
  const outputDigest = sha256CanonicalJson(result)
  const evidenceDigest = sha256CanonicalJson(evidence)

  await c.query(
    `INSERT INTO managed_ticket_stage(
       id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
       input_digest,output_digest,evidence_digest,result,evidence,usage,gate_digest,ended_at
     ) VALUES($1,$2,'execute',$3,'SUCCEEDED',$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14,$15)`,
    [
      stageId,
      task.id,
      attempt,
      task.package_digest,
      task.baseline_commit,
      provenanceBaseInput,
      head,
      inputDigest,
      outputDigest,
      evidenceDigest,
      JSON.stringify(result),
      JSON.stringify(evidence),
      JSON.stringify(ZERO_USAGE),
      gateDigest,
      now,
    ],
  )
  if (effectiveWorkflowNode !== null) {
    await invalidateNodeEvidence(
      c,
      effectiveWorkflowNode.workflow_id,
      effectiveWorkflowNode.id,
      'execute commit adopted by ticket-resume',
      nextStage === 'land' ? ['execute', 'land'] : ['execute', 'verify', 'review', 'land'],
    )
  }
  await recordWorkflowStageEvidence(
    c,
    effectiveWorkflowNode,
    'execute',
    stageDefinition,
    head,
    changedDiff.value,
    '',
    result,
    evidence,
    verificationDigest === undefined ? undefined : task.package_digest,
  )
  await ticketEvent(c, task.id, 'ManagedTicketCommitAdopted', {
    stageId,
    attempt,
    expectedInputCommit: provenanceBaseInput,
    adoptedCommit: head,
    diffDigest: changedDiff.value,
    nextStage,
  })
  return ok({ commit: head, attempt, nextStage })
}

/** 只销毁推进资格，不清历史。复用审查与外部授权仍走现有门禁。 */
export async function requeueChangedProjectEnvironment(
  claim: ManagedTicketClaim,
  candidate: string,
): Promise<Result<ManagedTicketTickResult>> {
  return withManagedTicketClaim(claim, async (c) => {
    assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
    await c.query(
      `UPDATE managed_ticket_task SET status='READY', current_stage='verify',
         lease_token=NULL, lease_until=NULL, last_error=NULL, updated_at=clock_timestamp()
         WHERE id=$1`,
      [claim.task.id],
    )
    const boundNode = await workflowNodeForTicketInTx(c, claim.task.id)
    if (boundNode !== null) {
      await invalidateNodeEvidence(
        c,
        boundNode.workflow_id,
        boundNode.id,
        'verification_environment_changed_or_unrecorded',
        ['verify', 'review', 'land'],
      )
    }
    await ticketEvent(c, claim.task.id, 'ManagedProjectVerificationRequeued', {
      reason: 'verification_environment_changed_or_unrecorded',
      candidate,
    })
    return { taskId: claim.task.id, status: 'READY' as const, stage: 'verify' as const }
  })
}

export interface ManagedStageExecutionOutcome {
  readonly reports?: VerifyExecRun['reports']
  readonly projectEnvironmentFingerprint?: string | null
  readonly tickResult?: ManagedTicketTickResult
  readonly outcome?: Awaited<ReturnType<ManagedTicketStageRunner>>
  readonly projectResults: readonly ProjectCheckResult[] | null
  readonly preRunFingerprint?: string | null
}

/** 挂载进度与人工控制轮询，执行隔离 `verify` 检查或调用阶段 worker。 */
export async function runManagedStageExecution(input: {
  readonly worker: ManagedTicketWorker
  readonly stageWorker: ManagedTicketStageWorker
  readonly claim: ManagedTicketClaim
  readonly stage: ManagedTicketStageName
  readonly stageId: string
  readonly stageDefinition: JstackTicketPackage['stages'][number]
  readonly toolPolicy: ToolPolicyDocument
  readonly checks: readonly ProjectCheck[]
  readonly remoteChecks: readonly string[]
  readonly configuredVerification: boolean
  readonly inputCommit: string
  readonly binding: RecoveryBinding
  readonly verifyHistory: readonly RecoveryAttempt[]
  readonly previous: readonly ManagedTicketStageRecord[]
  readonly abort: AbortController
  readonly setProgressClosed: (closed: boolean) => void
  readonly stageInput: ManagedTicketStageInput
}): Promise<Result<ManagedStageExecutionOutcome>> {
  const {
    worker,
    stageWorker,
    claim,
    stage,
    stageId,
    toolPolicy,
    checks,
    remoteChecks,
    configuredVerification,
    inputCommit,
    binding,
    verifyHistory,
    previous,
    abort,
    setProgressClosed,
    stageInput,
  } = input
  // 人工暂停/取消不能只封住迟到结果；还必须及时撤回仍在写工作区的执行器。
  const stopControl = watchManagedTicketOwnership(
    claim,
    abort,
    stage === 'verify' || stage === 'review',
  )
  let outcome: Awaited<ReturnType<ManagedTicketStageRunner>>
  const preRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
  try {
    if (stage === 'verify') {
      const run = await runVerificationReports({
        claim,
        stageId,
        stageInput,
        stageWorker,
        checks,
        remoteChecks,
        configuredVerification,
        toolPolicy,
        timeoutMs: stageWorker.verifyTimeoutMs ?? worker.maxRunMs ?? MANAGED_STAGE_TIMEOUT_MS,
      })
      if (run.stageFailureDetail !== undefined && !run.outcome.ok) {
        const failed = await failStage(
          claim,
          stageId,
          run.stageFailureCode ?? run.outcome.error.kind,
          run.outcome.usage,
          true,
          run.stageFailureDetail,
        )
        return failed.ok ? ok({ tickResult: failed.value, projectResults: null }) : failed
      }
      return ok({ ...run, preRunFingerprint })
    }
    outcome = await stageWorker.run(stageInput)
  } catch (error) {
    const postRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
    const worktreeUnchangedInAttempt =
      preRunFingerprint !== null &&
      postRunFingerprint !== null &&
      preRunFingerprint === postRunFingerprint
    if (stage === 'verify') {
      const failed = await failVerifyRunner(
        claim,
        stageId,
        makeError('HARNESS_UNAVAILABLE', 'verify worker 启动失败'),
        ZERO_USAGE,
        binding,
        verifyHistory,
        {},
        { worktreeUnchangedInAttempt },
      )
      return failed.ok ? ok({ tickResult: failed.value, projectResults: null }) : failed
    }
    const failed = await failNonVerifyHarnessUnavailable(
      claim,
      stage,
      stageId,
      inputCommit,
      previous,
      ZERO_USAGE,
      error instanceof Error ? error.message : String(error),
      { worktreeUnchangedInAttempt },
    )
    return failed.ok ? ok({ tickResult: failed.value, projectResults: null }) : failed
  } finally {
    stopControl()
    setProgressClosed(true)
  }
  return ok({ outcome, projectResults: null, preRunFingerprint })
}

/** 校验并处理 `verify` 阶段输出：头部/分支绑定、失败恢复策略与自动/定向返工分流。 */
export async function validateVerifyStageResult(input: {
  readonly claim: ManagedTicketClaim
  readonly ticketPackage: JstackTicketPackage
  readonly stageId: string
  readonly stageUsage: Usage
  readonly result: ManagedTicketStageResult
  readonly evidence: Record<string, unknown>
  readonly after: TicketWorktreeState
  readonly worktree: TicketWorktreeState
  readonly inputCommit: string
  readonly projectResults: readonly ProjectCheckResult[] | null
  readonly reverifySource: ManagedTicketStageRecord | undefined
  readonly verificationFailed: boolean
  readonly failedVerifyChecks: readonly NonNullable<ManagedTicketStageResult['checks']>[number][]
  readonly previous: readonly ManagedTicketStageRecord[]
  readonly binding: RecoveryBinding
  readonly verifyHistory: readonly ReturnType<
    typeof import('./ticket-rework.js').verifyRecoveryHistory
  >[number][]
  readonly workflowNode: WorkflowNodeReference | null
  readonly changedDiffDigest: string
  readonly repoBinding?: RepoActionBinding | null
  readonly stageContext?: Context
}): Promise<Result<ManagedTicketTickResult | null>> {
  const {
    claim,
    ticketPackage,
    stageId,
    stageUsage,
    result,
    evidence,
    after,
    worktree,
    inputCommit,
    projectResults,
    reverifySource,
    verificationFailed,
    failedVerifyChecks,
    previous,
    binding,
    verifyHistory,
    workflowNode,
    changedDiffDigest,
    repoBinding,
  } = input

  if (
    result.status !== 'completed' ||
    (projectResults === null && (result.checks?.length ?? 0) === 0)
  ) {
    return failStage(
      claim,
      stageId,
      'VERIFICATION_EVIDENCE_MISSING',
      stageUsage,
      true,
      result.status !== 'completed'
        ? `verify 结束状态为 ${result.status}，未达到 completed`
        : 'verify 输出缺少有效的 checks 证据',
    )
  }

  const normalizedWorktreeHead =
    after.clean && after.head === inputCommit && result.worktree_head !== undefined
      ? (tryNormalizeMalformedCommitRef(result.worktree_head, inputCommit)?.normalized ??
        result.worktree_head)
      : result.worktree_head
  const verifiedHead =
    normalizedWorktreeHead === undefined
      ? null
      : await resolveCommit(claim.task.worktree_path, normalizedWorktreeHead)
  const bound = verificationFailed
    ? result.worktree_head === undefined || verifiedHead === after.head
    : verifiedHead === after.head
  if (!bound || after.head !== inputCommit || after.branch !== worktree.branch) {
    return failStage(
      claim,
      stageId,
      'STALE_EVIDENCE',
      stageUsage,
      true,
      !bound
        ? `verify 自报 worktree_head（${result.worktree_head ?? '缺失'}）与工作区 HEAD（${after.head}）不一致`
        : after.head !== inputCommit
          ? `verify 期间工作区 HEAD（${after.head}）偏离输入提交（${inputCommit}）`
          : `verify 期间分支（${after.branch}）偏离绑定分支（${worktree.branch}）`,
    )
  }

  if (reverifySource !== undefined) {
    const originalFailures = failedChecks(reverifySource.result)
    const commands = new Set([
      ...(result.checks ?? []).map(({ command }) => command),
      ...(projectResults ?? []).map(({ argv }) => JSON.stringify(argv)),
    ])
    if (
      originalFailures.length === 0 ||
      originalFailures.some(({ command }) => !commands.has(command))
    ) {
      return failStage(
        claim,
        stageId,
        'VERIFICATION_EVIDENCE_MISSING',
        stageUsage,
        true,
        '同提交重验缺少原失败命令的结果',
      )
    }
  }

  if (!verificationFailed) {
    const verifyIntegrationConflict = integrationConflictForTask(claim.task.handoff)
    if (verifyIntegrationConflict !== null) {
      for (const conflictInput of verifyIntegrationConflict.inputs) {
        if (!(await isAncestor(claim.task.worktree_path, conflictInput.commit_sha, after.head))) {
          return failStage(
            claim,
            stageId,
            'STALE_EVIDENCE',
            stageUsage,
            true,
            `verify 目标提交 ${after.head} 未包含冲突输入节点 ${conflictInput.node_key} 的提交 ${conflictInput.commit_sha}`,
          )
        }
      }
      const baselineAnchor = await readLiveConflictBaselineAnchor(
        claim.task.handoff,
        workflowNode,
        claim.task.id,
      )
      const requiredAnchor =
        baselineAnchor.syncedBaseCommit ?? baselineAnchor.workflowBaselineCommit
      if (
        requiredAnchor !== undefined &&
        !(await isAncestor(claim.task.worktree_path, requiredAnchor, after.head))
      ) {
        return failStage(
          claim,
          stageId,
          'STALE_EVIDENCE',
          stageUsage,
          true,
          `工作流基线已前移至 ${requiredAnchor.slice(0, 7)}，verify 目标提交 ${after.head.slice(0, 7)} 未包含最新基线，禁止复用旧结果`,
        )
      }
    }
    if (result.obligation_verifications !== undefined) {
      const snapshot =
        input.stageContext !== undefined
          ? extractStageObligationSnapshot(input.stageContext)
          : { ledgerRevision: null, obligations: [] }
      const checkedObl = await validateStageObligationVerifications({
        stage: 'verify',
        result,
        afterHead: after.head,
        worktreePath: claim.task.worktree_path,
        projectResults,
        snapshot,
        ...(workflowNode === null ? {} : { scopePaths: workflowNode.scope_paths }),
        ...(repoBinding?.deliverable_path_gate === undefined
          ? {}
          : { deliverablePathGate: repoBinding.deliverable_path_gate }),
      })
      if (!checkedObl.ok) {
        const priorFormatError =
          checkedObl.error.kind === 'PROTOCOL_ERROR' &&
          previous.some(
            (record) =>
              record.stage === 'verify' &&
              record.input_commit === inputCommit &&
              record.status === 'FAILED' &&
              record.error === 'PROTOCOL_ERROR',
          )
        const shouldPause = checkedObl.error.kind === 'PROTOCOL_ERROR' ? priorFormatError : true
        return failStage(
          claim,
          stageId,
          checkedObl.error.kind,
          stageUsage,
          shouldPause,
          checkedObl.error.detail,
        )
      }
      if (checkedObl.value.satisfied.length > 0) {
        evidence.obligation_verifications = {
          ledger_revision: snapshot.ledgerRevision ?? 1,
          items: checkedObl.value.satisfied,
        }
      }
    }
    return ok(null)
  }

  if (isVerifyEnvMissingToolsFailure(failedVerifyChecks)) {
    const failure = verifyCheckFailure(stageId, failedVerifyChecks)
    const verifyRecovery = {
      binding,
      failure,
      selection: {
        action: 'decide',
        reason: 'environment_failure',
        evidenceRef: stageId,
        budget: null,
      } as const,
    }
    const recoveryEvidence = {
      ...evidence,
      code_rework_deferred: true,
      recovery: verifyRecovery,
    }
    return failStage(
      claim,
      stageId,
      'VERIFY_ENV_MISSING_TOOLS',
      stageUsage,
      true,
      `验证尚未开始，运行机缺少项目验证工具（${verifyFailureSummary(failedVerifyChecks)}）；` +
        `补齐工具后请运行 keel managed ticket-resume ${claim.task.id} 在同一提交 ${inputCommit} 上重新验证（无需修改代码）`,
      { evidence: recoveryEvidence, output: { commit: inputCommit, result } },
    )
  }

  if (!hasExecuteEvidence(previous, claim, binding, after.branch, changedDiffDigest)) {
    return failStage(
      claim,
      stageId,
      'VERIFICATION_EVIDENCE_MISSING',
      stageUsage,
      true,
      'verify 失败返工前缺少与当前提交绑定的有效 execute 证据',
    )
  }

  const autonomyCaps = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
  const autoRework = autonomyCaps.autoReworkAndRootRecovery
  const verifyProgress = autoRework
    ? evaluateVerifyReworkProgress({
        previousStages: previous,
        currentDiffDigest: changedDiffDigest,
        failedChecks: failedVerifyChecks,
      })
    : null
  const remaining = verifyRecoveryRemaining(claim)
  const sliceRemaining = Math.max(0, claim.task.max_attempts - claim.attempt)
  const failure = verifyCheckFailure(stageId, failedVerifyChecks)
  const selection = selectRecovery({
    stage: 'verify',
    binding,
    failure,
    history: verifyHistory,
    remaining:
      autoRework && verifyProgress?.progressed === true
        ? { ...remaining, code: Math.max(remaining.code, sliceRemaining) }
        : remaining,
  })
  const verifyRecovery = { binding, failure, selection }
  const recoveryEvidence = {
    ...evidence,
    code_rework_deferred: true,
    recovery: verifyRecovery,
    ...(verifyProgress === null ? {} : { rework_progress: verifyProgress }),
  }
  const reworkAlreadyDispatched = verifyHistory.some((attempt) => attempt.action === 'rework')
  const withinCodeReworkBudget = autoRework
    ? (verifyProgress?.progressed ?? false)
    : claim.task.rework_count < MANAGED_TICKET_REWORK_LIMIT
  const hasSliceAttempt = autoRework
    ? claim.attempt < claim.task.max_attempts
    : claim.attempt + 1 < claim.task.max_attempts
  if (
    selection.action === 'rework' &&
    !reworkAlreadyDispatched &&
    withinCodeReworkBudget &&
    hasSliceAttempt
  ) {
    return dispatchAutoVerifyRework(
      claim,
      stageId,
      inputCommit,
      result,
      recoveryEvidence,
      stageUsage,
      verifyRecovery,
      workflowNode,
      autoRework,
    )
  }
  if (
    selection.action === 'decide' &&
    !reworkAlreadyDispatched &&
    claim.task.rework_count < MANAGED_TICKET_REWORK_LIMIT &&
    claim.attempt + 1 < claim.task.max_attempts
  ) {
    return pauseForDecision(
      claim,
      ticketPackage,
      stageId,
      result,
      recoveryEvidence,
      stageUsage,
      'blocked',
      null,
      verifyRecovery,
    )
  }
  const stopForReworkLimit =
    selection.action !== 'reverify' &&
    (autoRework
      ? verifyProgress?.progressed === false
      : claim.task.rework_count >= MANAGED_TICKET_REWORK_LIMIT)
  return failStage(
    claim,
    stageId,
    stopForReworkLimit ? 'REWORK_LIMIT' : 'VERIFICATION_FAILED',
    stageUsage,
    selection.action !== 'reverify',
    verifyFailureSummary(failedVerifyChecks),
    { evidence: recoveryEvidence, output: { commit: inputCommit, result } },
  )
}

/** 校验 `land` 阶段的提交、分支与远端配置。 */
export async function validateLandStageResult(input: {
  readonly claim: ManagedTicketClaim
  readonly stageId: string
  readonly stageUsage: Usage
  readonly finalResult: ManagedTicketStageResult
  readonly after: TicketWorktreeState
  readonly inputCommit: string
  readonly repoBinding: RepoActionBinding | null
}): Promise<Result<ManagedTicketTickResult | null>> {
  const { claim, stageId, stageUsage, finalResult, after, inputCommit, repoBinding } = input
  if (finalResult.status !== 'completed' || finalResult.land === undefined) {
    return failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      finalResult.status !== 'completed'
        ? `land 结束状态为 ${finalResult.status}，未达到 completed`
        : 'land 输出缺少 land 结构化字段',
    )
  }
  const landedCommit = await resolveCommit(claim.task.worktree_path, finalResult.land.commit)
  if (landedCommit !== after.head || after.head !== inputCommit) {
    return failStage(
      claim,
      stageId,
      'STALE_EVIDENCE',
      stageUsage,
      true,
      `land 提交（${finalResult.land.commit}）与工作区 HEAD（${after.head}）或输入提交（${inputCommit}）不一致`,
    )
  }
  if (finalResult.land.branch !== after.branch) {
    return failStage(
      claim,
      stageId,
      'STALE_EVIDENCE',
      stageUsage,
      true,
      `land 分支（${finalResult.land.branch}）与当前工作区分支（${after.branch}）不一致`,
    )
  }
  if (!finalResult.land.branch.startsWith('ai/')) {
    return failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      `land 分支 ${finalResult.land.branch} 必须以 ai/ 开头`,
    )
  }
  if (repoBinding === null || finalResult.land.branch === repoBinding.default_branch) {
    return failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      repoBinding === null
        ? '缺少仓库绑定配置，无法校验 land 分支'
        : `land 分支不能是仓库默认分支 ${repoBinding.default_branch}`,
    )
  }
  if (finalResult.land.action_intent.remote !== 'origin') {
    return failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      `land action_intent.remote 必须为 origin，实际为 ${finalResult.land.action_intent.remote}`,
    )
  }
  return ok(null)
}

/** 持久化 `land` 阶段的完成状态（`branch_ready` 直接 `DONE`，`pr_ready` 入队推送与建 PR 意图）。 */
export async function persistLandCompletionInTx(
  c: PoolClient,
  input: {
    readonly claim: ManagedTicketClaim
    readonly stageId: string
    readonly finalResult: ManagedTicketStageResult
    readonly ticketPackage: JstackTicketPackage
    readonly repoBinding: RepoActionBinding
    readonly workflowNode: WorkflowNodeReference | null
    readonly head: string
    readonly changedDiffDigest: string
    readonly remoteChecks: readonly string[]
  },
): Promise<'DONE' | 'WAITING_GATEWAY'> {
  const {
    claim,
    stageId,
    finalResult,
    ticketPackage,
    repoBinding,
    workflowNode,
    head,
    changedDiffDigest,
    remoteChecks,
  } = input
  if (finalResult.land === undefined) {
    throw makeError('STAGE_GATE_FAILED', 'land 输出缺少 land 结构化字段')
  }
  if (ticketPackage.completion_target === 'branch_ready') {
    assertManagedTicketStatusTransition(claim.task.status, 'DONE', 'CompleteBranch')
    const prevHandoff =
      typeof claim.task.handoff === 'object' && claim.task.handoff !== null
        ? (claim.task.handoff as {
            replan_budget_inheritance?: unknown
            supervision?: { active_rescue?: Record<string, unknown> }
          })
        : undefined
    const activeRescue = prevHandoff?.supervision?.active_rescue
    await c.query(
      // 子票归档不能清除根预算仍要读取的所有者截止时间；只保留这一项持续约束。
      `UPDATE managed_ticket_task SET status='DONE',
         handoff=$2::jsonb ||
           CASE WHEN jsonb_typeof(handoff->'owner_hard_deadline_at')='string'
             THEN jsonb_build_object('owner_hard_deadline_at',handoff->'owner_hard_deadline_at')
             ELSE '{}'::jsonb END,
         lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
      [
        claim.task.id,
        JSON.stringify({
          action: 'branch_ready',
          remote_url: repoBinding.remote_url,
          base_branch: repoBinding.default_branch,
          head_branch: finalResult.land.branch,
          head_sha: head,
          baseline_commit: claim.task.baseline_commit,
          diff_digest: changedDiffDigest,
          completion_target: 'branch_ready',
          ...(prevHandoff?.replan_budget_inheritance === undefined
            ? {}
            : { replan_budget_inheritance: prevHandoff.replan_budget_inheritance }),
        }),
      ],
    )
    if (activeRescue !== undefined) {
      await ticketEvent(c, claim.task.id, 'ManagedSupervisorOutcomeTracked', {
        ...(typeof activeRescue.request_id === 'string'
          ? { requestId: activeRescue.request_id }
          : {}),
        ...(typeof activeRescue.fault_fingerprint === 'string'
          ? { faultFingerprint: activeRescue.fault_fingerprint }
          : {}),
        ...(typeof activeRescue.fault_class === 'string'
          ? { faultClass: activeRescue.fault_class }
          : {}),
        ...(typeof activeRescue.action === 'string' ? { action: activeRescue.action } : {}),
        effective: true,
        progressReason: 'task_delivered',
      })
    }
  } else {
    const decision = lastDecisionFromHandoff(claim.task.handoff)
    const stageRecords = (
      await c.query<ManagedTicketStageRecord>(
        'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY started_at, stage, attempt',
        [claim.task.id],
      )
    ).rows
    const policyRow =
      (
        await c.query<Record<string, unknown>>(
          `SELECT ${COMMIT_POLICY_COLUMNS.join(',')} FROM repo WHERE id=$1`,
          [claim.task.repo_id],
        )
      ).rows[0] ?? {}
    const parsedPolicy = commitPolicyFromRow(policyRow)
    const prTitle = pullRequestTitle({
      issueTitle: claim.task.ticket_title,
      ...(parsedPolicy.ok
        ? {
            policy: parsedPolicy.value,
            commitMessage: await resolveSemanticCommitMessage(
              claim.task.worktree_path,
              head,
              claim.task,
            ),
          }
        : {}),
    })
    await enqueueActionIntent(c, {
      task_id: claim.task.id,
      project_id: claim.task.repo_id,
      repo_id: claim.task.repo_id,
      remote_url: repoBinding.remote_url,
      base_branch: repoBinding.default_branch,
      head_branch: finalResult.land.branch,
      head_sha: head,
      diff_digest: changedDiffDigest,
      ...(remoteChecks.length === 0 ? {} : { project_required_checks: remoteChecks }),
      environment: 'production',
      reversibility: 'reversible',
      affected_resources: [
        repoBinding.remote_url,
        `branch:${finalResult.land.branch}`,
        `base:${repoBinding.default_branch}`,
      ],
      pr_title: prTitle,
      pr_body: (() => {
        const nodeIssue = workflowNode?.node_external_issue ?? null
        const workflowIssue = workflowNode?.workflow_external_issue ?? null
        const normNode = normalizeIssueReferenceKey(nodeIssue, repoBinding.remote_url)
        const normWf = normalizeIssueReferenceKey(workflowIssue, repoBinding.remote_url)
        const hasDistinctNodeIssue =
          nodeIssue !== null &&
          (normNode !== null && normWf !== null ? normNode !== normWf : nodeIssue !== workflowIssue)
        const singleTopLevelPrReady =
          ticketPackage.completion_target === 'pr_ready' &&
          (workflowNode?.graph_node_count ?? 1) <= 1 &&
          (workflowNode?.parent_workflow_id ?? null) === null
        if (hasDistinctNodeIssue) {
          return ticketPrBody({
            taskId: claim.task.id,
            ticketId: claim.task.ticket_id,
            ticketTitle: claim.task.ticket_title,
            baselineCommit: claim.task.baseline_commit,
            headCommit: head,
            diffDigest: changedDiffDigest,
            stages: stageRecords,
            remoteUrl: repoBinding.remote_url,
            externalIssue: nodeIssue,
            closingMode: 'closes',
            ...(workflowIssue === null
              ? {}
              : { additionalRefs: [{ ref: workflowIssue, closingMode: 'refs' as const }] }),
          })
        }
        return ticketPrBody({
          taskId: claim.task.id,
          ticketId: claim.task.ticket_id,
          ticketTitle: claim.task.ticket_title,
          baselineCommit: claim.task.baseline_commit,
          headCommit: head,
          diffDigest: changedDiffDigest,
          stages: stageRecords,
          remoteUrl: repoBinding.remote_url,
          externalIssue: workflowNode?.external_issue ?? null,
          closingMode: singleTopLevelPrReady ? 'closes' : 'refs',
        })
      })(),
      ...(decision === undefined ? {} : { decision }),
      created_at: new Date().toISOString(),
    })
  }
  await ticketEvent(c, claim.task.id, 'ManagedTicketCompleted', {
    stageId,
    stage: 'land',
    commit: head,
    handoff: finalResult.land,
    completionTarget: ticketPackage.completion_target,
  })
  return ticketPackage.completion_target === 'branch_ready' ? 'DONE' : 'WAITING_GATEWAY'
}
