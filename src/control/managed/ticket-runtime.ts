import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedExecutionProvenance,
  ManagedTicketStageInput,
  ManagedTicketStageName,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { ProjectCheck } from '../../contracts/project-verification.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { projectCheckEnvironmentMatches } from '../../execution/project-verification.js'
import { asRole } from '../../fact/db.js'
import type { ManagedTicketStageResult } from '../../generated/managed.js'
import { canonicalJson, sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { parseAuthorIdentity } from '../../shared/commit-policy.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import {
  applicableProjectChecks,
  coversLocalProjectChecks,
  parseProjectVerificationBinding,
  projectVerificationDigest,
} from '../../shared/project-verification.js'
import { getRepoBinding, rebindCheckTargetPermitIfNeededInTx } from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { checkAuthorizationAvailable, lockCheckTargetForRecovery } from './check-store.js'
import {
  recheckAndReopenInvalidatedStageDecisionsInTx,
  recheckTicketDecisionAuthority,
} from './decision-store.js'
import { computeTaskEffectiveBranchDelta } from './effective-branch-diff.js'
import {
  buildCanonicalExecutionIdentity,
  buildManagedExecutionBinding,
  computeCanonicalExecutionId,
  computeStagePolicyDigest,
} from './execution-identity.js'
import { reconcileLocalStageHeadDrift } from './head-drift.js'
import { effectiveRedlineBaseline } from './merge-controller.js'
import { observedStageWorker } from './model-call-liveness.js'
import { checkHighAutonomyRootBudgetInTx, evaluateReviewReworkProgress } from './rework-progress.js'
import {
  observeLiveSameHeadChecks,
  rearmSameHeadCheckTargetCheckingInTx,
  settleSameHeadCheckTargetReadyInTx,
} from './same-head-check-settlement.js'
import { restoreSameHeadStageAndWorkflowEvidenceInTx } from './same-head-evidence.js'
import {
  runAutonomousVerifyReviewLandCycle,
  runDeterministicLandStage,
  shouldStartParallelGates,
  trySynthesizeCleanCommitExecuteReceipt,
} from './ticket-autonomous-cycle.js'
import {
  buildTicketContext,
  type CreateManagedTicketOptions,
  createManagedTicketTask,
  createManagedTicketTaskFromPackage,
  elevatedReviewSnapshotFromHandoff,
  getManagedTicket,
  humanDecisions,
  roleInstruction,
  toolPlan,
} from './ticket-context.js'
import {
  collectActiveReworkNotes,
  failNonVerifyHarnessUnavailable,
  failStage,
  isMustStopAction,
  isolationViolations,
  isPushAndPullRequestAction,
  lastDecisionFromHandoff,
  loadTicketPackage,
  type ManagedTicketStageWorker,
  type ManagedTicketTickResult,
  type ManagedTicketWorker,
  openFindings,
  pauseForDecision,
  pauseTicketWithError,
  recordWorkflowStageEvidence,
  resumeAfterDecision,
  STAGE_PREFLIGHT_CLEAN_DETAIL,
  tryReuseStage,
} from './ticket-gates.js'
import {
  normalizeStageResultCommitRefsForCleanHead,
  stageGateDigest,
  TICKET_STAGE_ORDER,
  ticketStageAt,
  ticketStageIndex,
  tryRepairCosmeticStageReceipt,
  validateTicketStageResult,
} from './ticket-protocol.js'
import {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  failVerifyRunner,
  runManagedStageExecution,
  type TicketResumeWorktreeAssessment,
  validateVerifyStageResult,
} from './ticket-resume.js'
import {
  authorizedVerifyFailures,
  buildConflictResolutionProvenance,
  buildExecuteWorktreeCheckpoint,
  type CommitPolicyReworkHandoff,
  ciReworkForInput,
  commitPolicyReworkForTask,
  decisionRecoveryForExecute,
  dispatchApprovedVerifyRework,
  type ExecuteWorktreeCheckpoint,
  extractExecuteCheckpoint,
  hasExecuteEvidence,
  hasManualResumeAfterVerifyFailure,
  interruptedExecuteRecovery,
  MANAGED_TICKET_REWORK_LIMIT,
  mergeSyncConflictForInput,
  type PrReworkHandoff,
  pendingVerifyFailure,
  prReworkForInput,
  readProtocolRecoveryBudget,
  verifyRecoveryHistory,
} from './ticket-rework.js'
import { expandManagedTicketScopeInTx, workflowNodeForTicketInTx } from './ticket-scope.js'
import { validateExecuteStageResult, validateReviewStageResult } from './ticket-stage-gates.js'
import {
  assertManagedTicketStatusTransition,
  claimManagedTicketTask,
  expectedInputCommit,
  listManagedTicketStages,
  listManagedTicketStagesInTx,
  type ManagedTicketClaim,
  objectRecord,
  renewManagedTicketLease,
  ticketEvent,
  watchManagedTicketOwnership,
  withManagedTicketClaim,
} from './ticket-store.js'
import {
  type ActiveWriterProcessInfo,
  configureWorktreeCommitAuthor,
  confirmWriterProcessExited,
  diffDigest,
  inspectTicketWorktree,
  isAncestor,
  reattachWorktreeToBoundBranch,
  resolveExpectedTicketBranchInTx,
  worktreeStateFingerprint,
} from './ticket-workspace.js'
import {
  buildWorkTurnHandoff,
  readWorkTurnHandoffFromHandoff,
  selectSessionRefForResume,
} from './work-turn-handoff.js'
import { invalidateNodeEvidence, moveWorkflowNodeAndSyncInTx } from './workflow-store.js'

export {
  adoptManagedTicketCommitInTx,
  assessTicketResumeWorktree,
  type CommitPolicyReworkHandoff,
  type CreateManagedTicketOptions,
  claimManagedTicketTask,
  createManagedTicketTask,
  createManagedTicketTaskFromPackage,
  expandManagedTicketScopeInTx,
  expectedInputCommit,
  getManagedTicket,
  listManagedTicketStages,
  listManagedTicketStagesInTx,
  type ManagedTicketStageWorker,
  type ManagedTicketTickResult,
  type ManagedTicketWorker,
  type PrReworkHandoff,
  roleInstruction,
  TICKET_STAGE_ORDER,
  type TicketResumeWorktreeAssessment,
}

export interface TickManagedTicketObservation {
  readonly repoId: string
  readonly taskId: string
  readonly status: ManagedTicketTask['status'] | 'ERROR'
  readonly stage: ManagedTicketStageName
  readonly errorKind?: string
}

export interface TickManagedTicketOptions {
  /** 仅用于缩时单元测试覆盖心跳刷新间隔；生产按租约 1/3（封顶 30 秒）自动续约。 */
  readonly heartbeatIntervalMs?: number
  /** 可选确定性时钟，用于固定时钟回放 `infra_backoff.retry_after` 与预算门禁。 */
  readonly now?: string
  /** 即使传入定向 `taskId`（如 workflow 内联推进）仍强制遵守 `infra_backoff.retry_after` 冷却窗口。 */
  readonly respectInfraBackoff?: boolean
  /** 跳过因同类故障局部熔断的仓库列表，避免单仓故障爆发拖累健康仓库。 */
  readonly excludeRepoIds?: readonly string[]
  /** 可选观测回调（不改变返回值形态），向执行池上报本次认领所属仓库与结果。 */
  readonly onTickObserved?: (event: TickManagedTicketObservation) => void
}

export async function tickManagedTicket(
  worker: ManagedTicketWorker,
  taskId?: string,
  options: TickManagedTicketOptions = {},
): Promise<Result<ManagedTicketTickResult | null>> {
  const recovered = await recoverFailedPrChecks({
    ...(taskId === undefined ? {} : { taskId }),
    ...(worker.ciReworkLimit === undefined ? {} : { ciReworkLimit: worker.ciReworkLimit }),
    ...(worker.pullRequests === undefined ? {} : { pullRequestStates: worker.pullRequests }),
    ...(worker.headDriftLimit === undefined ? {} : { headDriftLimit: worker.headDriftLimit }),
  })
  if (!recovered.ok || recovered.value !== null) return recovered

  const leaseSeconds = managedExecutionLeaseSeconds(worker.maxRunMs)
  const claimNow = options.now ?? new Date().toISOString()
  const claim = await claimManagedTicketTask(claimNow, taskId, leaseSeconds, {
    ...(options.respectInfraBackoff === undefined
      ? {}
      : { respectInfraBackoff: options.respectInfraBackoff }),
    ...(options.excludeRepoIds === undefined ? {} : { excludeRepoIds: options.excludeRepoIds }),
  })
  if (claim === null) return ok(null)
  const renewIntervalMs =
    options.heartbeatIntervalMs ??
    Math.min(30_000, Math.max(1_000, Math.floor((leaseSeconds * 1_000) / 3)))
  let renewingLease = false
  const renewTimer = setInterval(() => {
    if (renewingLease) return
    renewingLease = true
    void renewManagedTicketLease(
      claim.task.id,
      claim.token,
      leaseSeconds,
      Number(claim.task.control_generation),
    )
      .catch(() => undefined)
      .finally(() => {
        renewingLease = false
      })
  }, renewIntervalMs)
  renewTimer.unref?.()
  try {
    const res = await runClaimedManagedTicket(worker, claim, options.now)
    if (options.onTickObserved !== undefined) {
      if (!res.ok) {
        options.onTickObserved({
          repoId: claim.task.repo_id,
          taskId: claim.task.id,
          status: 'ERROR',
          stage: claim.task.current_stage,
          errorKind: res.error.kind,
        })
      } else if (res.value !== null) {
        options.onTickObserved({
          repoId: claim.task.repo_id,
          taskId: res.value.taskId,
          status: res.value.status,
          stage: res.value.stage,
        })
      }
    }
    return res
  } finally {
    clearInterval(renewTimer)
  }
}

async function runClaimedManagedTicket(
  worker: ManagedTicketWorker,
  claim: ManagedTicketClaim,
  tickNowIso?: string,
): Promise<Result<ManagedTicketTickResult | null>> {
  const loaded = await asRole('keel_control', (c) =>
    loadTicketPackage(c, claim.task.package_digest),
  )
  if (!loaded.ok) {
    return pauseTicketWithError(claim, loaded.error.kind, loaded.error.detail)
  }
  const ticketPackage = loaded.value.package
  const projectBinding = parseProjectVerificationBinding(claim.task.project_verification)
  if (!projectBinding.ok)
    return pauseTicketWithError(claim, projectBinding.error.kind, projectBinding.error.detail)
  const verification = projectBinding.value
  const verificationDigest =
    verification === null ? undefined : projectVerificationDigest(verification)
  if (ticketPackage.project_verification_digest !== verificationDigest)
    return pauseTicketWithError(claim, 'STALE_EVIDENCE', '项目规则与验证绑定摘要与固定包不一致')
  const stage = claim.task.current_stage
  const stageDefinition = ticketPackage.stages.find((entry) => entry.stage === stage)
  if (stageDefinition === undefined)
    return pauseTicketWithError(claim, 'PROTOCOL_ERROR', `固定包缺少阶段 ${stage}`)
  const deterministicLand = stage === 'land'
  const stageWorker = worker.selectStage?.(stage) ?? worker
  const plan = deterministicLand
    ? ok({
        harness: 'keel-control',
        stage: 'land' as const,
        profile: 'deterministic_control',
        role: 'control',
        native_tools: [] as readonly string[],
        degradations: [] as readonly string[],
        missing_optional: [] as readonly string[],
      })
    : toolPlan(loaded.value.toolPolicy, stageDefinition, stageWorker)
  if (!plan.ok) return pauseTicketWithError(claim, 'TOOL_PROFILE_MISSING', plan.error.detail)

  const repoBinding = await getRepoBinding(claim.task.repo_id)
  const repoCommitPolicy = repoBinding?.commit_policy ?? {}
  const workflowNode = await asRole('keel_control', (c) =>
    workflowNodeForTicketInTx(c, claim.task.id),
  )
  const previous = await asRole('keel_control', (c) =>
    listManagedTicketStagesInTx(c, claim.task.id),
  )
  const expectedInput = expectedInputCommit(claim.task, previous)
  const activeWriter = objectRecord(
    objectRecord(claim.task.handoff)?.active_writer,
  ) as ActiveWriterProcessInfo | null
  const writerExit = await confirmWriterProcessExited(activeWriter)
  if (writerExit !== 'confirmed_exited') {
    return pauseTicketWithError(
      claim,
      'WORKSPACE_ERROR',
      writerExit === 'still_running'
        ? 'ACTIVE_WRITER_RUNNING: 前序执行进程仍在运行，隔离工作区禁止并发启动新 attempt'
        : 'ACTIVE_WRITER_UNCERTAIN: 无法确认前序执行进程已退出，隔离现场并暂停恢复',
    )
  }
  let worktree = await inspectTicketWorktree(claim.task.worktree_path)
  if (!worktree.ok) return pauseTicketWithError(claim, 'WORKSPACE_ERROR', worktree.error.detail)
  const isolated = await isolationViolations(worktree.value.path)
  if (!isolated.ok) return pauseTicketWithError(claim, 'WORKSPACE_ERROR', isolated.error.detail)
  // #721-35：工作树干净且处于 detached HEAD（或非 execute 阶段偏离 ai/* 分支）时，核验基线后代关系后无损自动归位
  if (
    worktree.value.clean &&
    (worktree.value.branch === 'HEAD' ||
      (stage !== 'execute' && !worktree.value.branch.startsWith('ai/')))
  ) {
    const expectedBranch = await asRole('keel_control', (c) =>
      resolveExpectedTicketBranchInTx(c, claim.task, { workflowNode, stages: previous }),
    )
    const reattached = await reattachWorktreeToBoundBranch({
      worktreePath: claim.task.worktree_path,
      expectedBranch,
      targetHeadSha: worktree.value.head,
      baselineCommit: claim.task.baseline_commit,
      expectedInputCommit: expectedInput,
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
  const commitPolicyRework =
    stage === 'execute'
      ? commitPolicyReworkForTask(
          claim.task.handoff,
          previous,
          worktree.value.head,
          expectedInput,
          worktree.value.clean,
        )
      : null
  const needsRecovery =
    commitPolicyRework === null && (!worktree.value.clean || worktree.value.head !== expectedInput)
  const decided = await decisionRecoveryForExecute(
    claim.task,
    previous,
    workflowNode,
    expectedInput,
    worktree.value,
  )
  if (!decided.ok) return pauseTicketWithError(claim, decided.error.kind, decided.error.detail)
  const timeoutRecovery =
    needsRecovery && decided.value === null
      ? await interruptedExecuteRecovery(
          claim.task,
          claim.attempt,
          stage,
          previous,
          workflowNode,
          expectedInput,
          worktree.value,
        )
      : null
  if (timeoutRecovery !== null && !timeoutRecovery.ok)
    return pauseTicketWithError(claim, timeoutRecovery.error.kind, timeoutRecovery.error.detail)
  const recovery = decided.value ?? (timeoutRecovery?.ok ? timeoutRecovery.value : null)
  if (recovery === null && commitPolicyRework === null && worktree.value.head !== expectedInput) {
    if (worktree.value.clean && (stage === 'review' || stage === 'land')) {
      const reconciled = await reconcileLocalStageHeadDrift({
        task: claim.task,
        repoBinding,
        workflowNode,
        stages: previous,
        expectedHeadSha: expectedInput,
        actualHeadSha: worktree.value.head,
        ...(worker.pullRequests === undefined ? {} : { pullRequestStates: worker.pullRequests }),
        ...(worker.headDriftLimit === undefined ? {} : { headDriftLimit: worker.headDriftLimit }),
      })
      if (!reconciled.ok) {
        return pauseTicketWithError(claim, reconciled.error.kind, reconciled.error.detail)
      }
      if (reconciled.value.outcome === 'adopted_reverify') {
        return ok({ taskId: claim.task.id, status: 'READY', stage })
      }
      if (reconciled.value.outcome === 'rejected_waiting_human') {
        return ok({ taskId: claim.task.id, status: 'WAITING_HUMAN', stage })
      }
      if (reconciled.value.outcome === 'paused_cooldown') {
        return ok({ taskId: claim.task.id, status: 'PAUSED', stage })
      }
    }
    return pauseTicketWithError(
      claim,
      'WORKTREE_DRIFT',
      `worktree HEAD ${worktree.value.head} 与绑定输入 ${expectedInput} 不一致`,
    )
  }
  if (!worktree.value.clean && recovery === null)
    return pauseTicketWithError(claim, 'WORKSPACE_ERROR', STAGE_PREFLIGHT_CLEAN_DETAIL)
  const inputCommit = recovery?.inputCommit ?? expectedInput
  const configuredVerification = verification !== null && verification.contract !== null
  let checks: readonly ProjectCheck[] = []
  let paths: readonly string[] = workflowNode?.scope_paths ?? ['.']
  if (verification !== null && stage !== 'execute') {
    const diffBase = await effectiveRedlineBaseline(
      claim.task.worktree_path,
      claim.task,
      inputCommit,
    )
    const delta = await computeTaskEffectiveBranchDelta(
      claim.task.worktree_path,
      claim.task,
      inputCommit,
      { extraCandidateBaseShas: [diffBase] },
    )
    if (!delta.ok) return pauseTicketWithError(claim, delta.error.kind, delta.error.detail)
    paths = delta.value.changedFiles
    const applicable = applicableProjectChecks(verification, paths)
    if (!applicable.ok)
      return pauseTicketWithError(claim, 'VERIFICATION_EVIDENCE_MISSING', applicable.error.detail)
    checks = applicable.value
  }
  const remoteChecks = checks.flatMap((check) => (check.kind === 'remote' ? [check.name] : []))
  if (
    stage === 'verify' &&
    remoteChecks.length > 0 &&
    ticketPackage.completion_target === 'branch_ready'
  )
    return pauseTicketWithError(
      claim,
      'VERIFICATION_EVIDENCE_MISSING',
      '项目声明远端必要检查，完成目标必须为 pr_ready',
    )
  const elevatedSnapshot = elevatedReviewSnapshotFromHandoff(claim.task.handoff)
  const diagnosticProfileRaw = objectRecord(claim.task.handoff)?.diagnostic_profile_override
  const diagnosticProfileOverride =
    typeof diagnosticProfileRaw === 'string' && diagnosticProfileRaw.trim() !== ''
      ? diagnosticProfileRaw.trim()
      : undefined
  const runCurrentCandidateGates = () =>
    runAutonomousVerifyReviewLandCycle({
      worker,
      claim,
      ticketPackage,
      toolPolicy: loaded.value.toolPolicy,
      verification,
      verificationDigest,
      configuredVerification,
      repoBinding,
      repoCommitPolicy,
      elevatedSnapshot,
      inputCommit,
      ...(diagnosticProfileOverride === undefined ? {} : { diagnosticProfileOverride }),
    })
  if (configuredVerification && (stage === 'review' || stage === 'land')) {
    const verified = previous.filter((record) => record.stage === 'verify').at(-1)
    const git = objectRecord(objectRecord(verified?.evidence)?.git)
    const proof = objectRecord(objectRecord(verified?.evidence)?.project_verification)
    if (
      verified === undefined ||
      !['SUCCEEDED', 'REUSED'].includes(verified.status) ||
      verified.package_digest !== claim.task.package_digest ||
      verified.input_commit !== inputCommit ||
      verified.output_commit !== inputCommit ||
      verified.evidence_digest !== sha256CanonicalJson(verified.evidence) ||
      git?.output_commit !== inputCommit ||
      proof === null ||
      proof.contract_digest !== verificationDigest ||
      proof.status !== 'executed' ||
      !coversLocalProjectChecks(checks, proof.local) ||
      proof.local.some((check) => check.exit_code !== 0) ||
      canonicalJson(proof.remote ?? null) !== canonicalJson(remoteChecks) ||
      canonicalJson(proof.required_check_ids ?? null) !==
        canonicalJson(checks.map((check) => check.id))
    )
      return pauseTicketWithError(
        claim,
        'STALE_EVIDENCE',
        '缺少当前提交、固定包与必要检查覆盖的可信 verify 证据',
      )
    if (!projectCheckEnvironmentMatches(checks, proof.environment_fingerprint)) {
      // 在本次认领重验并推进，不令逐次启动的 CLI 在 verify / land 间来回。
      const reverify = await withManagedTicketClaim(claim, (c) =>
        ticketEvent(c, claim.task.id, 'ManagedProjectVerificationRequeued', {
          reason: 'verification_environment_changed_or_unrecorded',
          candidate: inputCommit,
        }),
      )
      return reverify.ok ? runCurrentCandidateGates() : reverify
    }
  }

  const stageId = randomUUID()
  const gateDigest = stageGateDigest(stageDefinition)
  const binding = {
    commit: inputCommit,
    packageDigest: claim.task.package_digest,
    workspace: sha256CanonicalJson({
      path: worktree.value.path,
      branch: worktree.value.branch,
      baseline: claim.task.baseline_commit,
      gate: gateDigest,
    }),
  }
  const authorizedStageIds =
    stage === 'execute' || stage === 'verify'
      ? await asRole('keel_control', (c) => authorizedVerifyFailures(c, claim.task.id))
      : new Set<string>()
  const verifyHistory =
    stage === 'verify' ? verifyRecoveryHistory(previous, binding, authorizedStageIds) : []
  const pendingVerifyRework =
    stage === 'execute' ? pendingVerifyFailure(previous, authorizedStageIds) : null
  const pendingCiRework =
    stage === 'execute' ? ciReworkForInput(claim.task.handoff, inputCommit) : null
  const pendingPrRework =
    stage === 'execute' ? prReworkForInput(claim.task.handoff, inputCommit) : null
  const pendingMergeSyncConflict =
    stage === 'execute' ? mergeSyncConflictForInput(claim.task.handoff, inputCommit) : null

  const tryConvergeCleanSameHeadCiRework = async (options?: {
    readonly activeStageId?: string
  }): Promise<Result<ManagedTicketTickResult> | null> => {
    if (
      stage !== 'execute' ||
      pendingCiRework === null ||
      pendingPrRework !== null ||
      pendingMergeSyncConflict !== null ||
      pendingVerifyRework !== null
    ) {
      return null
    }
    const candidateTarget = await asRole('keel_control', async (c) => {
      const row = (
        await c.query<{ id: string }>(
          `SELECT id FROM managed_check_target
           WHERE id=$1 OR (task_id=$2 AND head_sha=$3)
           ORDER BY (id=$1) DESC, created_at DESC LIMIT 1`,
          [pendingCiRework.target_id, claim.task.id, inputCommit],
        )
      ).rows[0]
      if (row === undefined) return null
      return lockCheckTargetForRecovery(c, row.id)
    }).catch(() => null)
    if (candidateTarget === null || candidateTarget.head_sha !== inputCommit) {
      return null
    }

    const settleActiveRunningExecuteAsReusedInTx = async (
      c: import('pg').PoolClient,
      nowIso: string,
    ): Promise<void> => {
      if (options?.activeStageId === undefined) return
      const priorExec = [...previous]
        .reverse()
        .find(
          (rec) =>
            rec.stage === 'execute' &&
            (rec.status === 'SUCCEEDED' || rec.status === 'REUSED') &&
            rec.output_commit === inputCommit &&
            rec.package_digest === claim.task.package_digest &&
            rec.baseline_commit === claim.task.baseline_commit &&
            rec.evidence_digest !== null,
        )
      if (priorExec !== undefined) {
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='REUSED',
               output_commit=$2,
               output_digest=$3,
               evidence_digest=$4,
               result=$5::jsonb,
               evidence=$6::jsonb,
               usage='{}'::jsonb,
               ended_at=$7
           WHERE id=$1 AND status='RUNNING'`,
          [
            options.activeStageId,
            priorExec.output_commit,
            priorExec.output_digest,
            priorExec.evidence_digest,
            priorExec.result === null ? null : JSON.stringify(priorExec.result),
            priorExec.evidence === null ? null : JSON.stringify(priorExec.evidence),
            nowIso,
          ],
        )
      } else {
        await c.query(
          `UPDATE managed_ticket_stage
           SET status='FAILED',
               error='CI_ALREADY_CONVERGED_SAME_HEAD',
               usage='{}'::jsonb,
               ended_at=$2
           WHERE id=$1 AND status='RUNNING'`,
          [options.activeStageId, nowIso],
        )
      }
    }

    const nowIso = tickNowIso ?? new Date().toISOString()
    if (candidateTarget.status === 'READY' && candidateTarget.evidence_digest !== null) {
      const convergedDbReady = await withManagedTicketClaim(claim, async (c) => {
        const lockedTarget = await lockCheckTargetForRecovery(c, candidateTarget.id)
        if (lockedTarget === null || lockedTarget.status !== 'READY') return null
        await settleActiveRunningExecuteAsReusedInTx(c, nowIso)
        const restored = await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
          taskId: claim.task.id,
          headSha: lockedTarget.head_sha,
          diffDigest: lockedTarget.diff_digest,
          now: nowIso,
        })
        const rebound = await rebindCheckTargetPermitIfNeededInTx(
          c,
          claim.task,
          lockedTarget,
          nowIso,
        )
        if (
          !(await checkAuthorizationAvailable(
            c,
            rebound.target,
            Number(claim.task.control_generation),
            nowIso,
          ))
        ) {
          return null
        }
        assertManagedTicketStatusTransition(claim.task.status, 'PR_READY', 'ChecksPassed')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_READY',
               current_stage='land',
               handoff=$2::jsonb,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               updated_at=$3
           WHERE id=$1`,
          [claim.task.id, JSON.stringify(restored.cleanedHandoff), nowIso],
        )
        await moveWorkflowNodeAndSyncInTx(c, claim.task.id, 'PR_READY', null, nowIso)
        await ticketEvent(c, claim.task.id, 'ManagedSupervisorDeterministicRecovery', {
          anomaly: 'ci_rework_same_head_already_ready',
          targetId: rebound.target.id,
          headSha: inputCommit,
          status: 'PR_READY',
        })
        return 'PR_READY' as const
      })
      if (!convergedDbReady.ok) return convergedDbReady
      if (convergedDbReady.value === 'PR_READY') {
        return ok({ taskId: claim.task.id, status: 'PR_READY', stage: 'land' })
      }
    }

    if (candidateTarget.status === 'CHECKING' || candidateTarget.status === 'PENDING') {
      const convergedDbChecking = await withManagedTicketClaim(claim, async (c) => {
        const lockedTarget = await lockCheckTargetForRecovery(c, candidateTarget.id)
        if (
          lockedTarget === null ||
          (lockedTarget.status !== 'CHECKING' && lockedTarget.status !== 'PENDING')
        ) {
          return null
        }
        await settleActiveRunningExecuteAsReusedInTx(c, nowIso)
        const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
          task: claim.task,
          target: lockedTarget,
          now: nowIso,
          allowRefreshExhaustedWindow: false,
        })
        if (!rearmed.ok) return null
        assertManagedTicketStatusTransition(claim.task.status, 'CHECKING', 'AutoReobserve')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='CHECKING',
               current_stage='land',
               handoff=$2::jsonb,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               updated_at=$3
           WHERE id=$1`,
          [claim.task.id, JSON.stringify(rearmed.value.evidenceRestored.cleanedHandoff), nowIso],
        )
        await moveWorkflowNodeAndSyncInTx(c, claim.task.id, 'WAITING_GATEWAY', null, nowIso)
        return 'CHECKING' as const
      })
      if (!convergedDbChecking.ok) return convergedDbChecking
      if (convergedDbChecking.value === 'CHECKING') {
        return ok({ taskId: claim.task.id, status: 'CHECKING', stage: 'land' })
      }
    }

    if (worker.requiredChecks === undefined) {
      return null
    }
    const liveProbe = await observeLiveSameHeadChecks({
      task: claim.task,
      target: candidateTarget,
      requiredChecks: worker.requiredChecks,
      now: nowIso,
    })
    if (liveProbe.kind === 'ready') {
      const settledReady = await withManagedTicketClaim(claim, async (c) => {
        const lockedTarget = await lockCheckTargetForRecovery(c, candidateTarget.id)
        if (lockedTarget === null) return null
        await settleActiveRunningExecuteAsReusedInTx(c, nowIso)
        const settled = await settleSameHeadCheckTargetReadyInTx(c, {
          task: claim.task,
          target: lockedTarget,
          snapshot: liveProbe.snapshot,
          resolvedIntegrationTreeSha: liveProbe.resolvedIntegrationTreeSha,
          now: nowIso,
          actorId: 'ticket-runtime-ci-preflight',
          reason: 'execute 阶段探测到同一提交远端 required checks 已全部转绿',
        })
        if (!settled.ok) return null
        assertManagedTicketStatusTransition(claim.task.status, 'PR_READY', 'ChecksPassed')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PR_READY',
               current_stage='land',
               handoff=$2::jsonb,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               updated_at=$3
           WHERE id=$1`,
          [claim.task.id, JSON.stringify(settled.value.cleanedHandoff), nowIso],
        )
        await moveWorkflowNodeAndSyncInTx(c, claim.task.id, 'PR_READY', null, nowIso)
        return 'PR_READY' as const
      })
      if (!settledReady.ok) return settledReady
      if (settledReady.value === 'PR_READY') {
        return ok({ taskId: claim.task.id, status: 'PR_READY', stage: 'land' })
      }
    } else if (liveProbe.kind === 'pending') {
      const settledPending = await withManagedTicketClaim(claim, async (c) => {
        const lockedTarget = await lockCheckTargetForRecovery(c, candidateTarget.id)
        if (lockedTarget === null) return null
        await settleActiveRunningExecuteAsReusedInTx(c, nowIso)
        const rearmed = await rearmSameHeadCheckTargetCheckingInTx(c, {
          task: claim.task,
          target: lockedTarget,
          now: nowIso,
          allowRefreshExhaustedWindow: true,
          actorId: 'ticket-runtime-ci-preflight',
          reason: 'execute 阶段探测到同一提交远端 required checks 正在重跑中',
        })
        if (!rearmed.ok) return null
        assertManagedTicketStatusTransition(claim.task.status, 'CHECKING', 'AutoReobserve')
        await c.query(
          `UPDATE managed_ticket_task
           SET status='CHECKING',
               current_stage='land',
               handoff=$2::jsonb,
               lease_token=NULL,
               lease_until=NULL,
               last_error=NULL,
               updated_at=$3
           WHERE id=$1`,
          [claim.task.id, JSON.stringify(rearmed.value.evidenceRestored.cleanedHandoff), nowIso],
        )
        await moveWorkflowNodeAndSyncInTx(c, claim.task.id, 'WAITING_GATEWAY', null, nowIso)
        return 'CHECKING' as const
      })
      if (!settledPending.ok) return settledPending
      if (settledPending.value === 'CHECKING') {
        return ok({ taskId: claim.task.id, status: 'CHECKING', stage: 'land' })
      }
    }
    return null
  }

  if (worktree.value.clean && worktree.value.head === inputCommit) {
    const preflightCiConverged = await tryConvergeCleanSameHeadCiRework()
    if (preflightCiConverged !== null) {
      return preflightCiConverged
    }
  }
  const latestVerify =
    stage === 'verify'
      ? previous.findLast(
          (record) =>
            record.stage === 'verify' &&
            record.input_commit === inputCommit &&
            record.package_digest === binding.packageDigest,
        )
      : undefined
  const latestRecovery = objectRecord(objectRecord(latestVerify?.evidence)?.recovery)
  const latestAction = objectRecord(latestRecovery?.selection)?.action
  const latestFailureKind = objectRecord(latestRecovery?.failure)?.kind
  const isResumableInfraFailure =
    latestVerify?.status === 'FAILED' &&
    (latestFailureKind === 'infrastructure' || latestVerify.error === 'owner lease expired')
  const resumedInfraVerify =
    isResumableInfraFailure && latestVerify !== undefined
      ? await hasManualResumeAfterVerifyFailure(claim.task.id, latestVerify.id)
      : false
  const resumedManualReverify =
    stage === 'verify' && latestVerify !== undefined && latestVerify.status === 'FAILED'
      ? await hasManualResumeAfterVerifyFailure(claim.task.id, latestVerify.id, 'reverify')
      : false
  const retryingVerify =
    !resumedManualReverify && (latestAction === 'reverify' || latestAction === 'retry_stage')
  if (retryingVerify && objectRecord(latestRecovery?.binding)?.workspace !== binding.workspace)
    return pauseTicketWithError(claim, 'STALE_EVIDENCE', 'verify 恢复绑定的工作区或分支已变化')
  const reverifySource =
    !resumedManualReverify && retryingVerify
      ? previous.findLast((record) => {
          const itemRecovery = objectRecord(objectRecord(record.evidence)?.recovery)
          return (
            record.stage === 'verify' &&
            record.input_commit === binding.commit &&
            record.package_digest === binding.packageDigest &&
            objectRecord(itemRecovery?.binding)?.workspace === binding.workspace &&
            objectRecord(itemRecovery?.selection)?.action === 'reverify'
          )
        })
      : undefined
  if (reverifySource !== undefined) {
    const diff = await diffDigest(worktree.value.path, claim.task.baseline_commit, inputCommit)
    if (
      !diff.ok ||
      !hasExecuteEvidence(previous, claim, binding, worktree.value.branch, diff.value)
    )
      return pauseTicketWithError(
        claim,
        'VERIFICATION_EVIDENCE_MISSING',
        '同提交重验缺少匹配的 execute 证据',
      )
  }
  if (latestVerify?.status === 'MUST_STOP' && latestAction === 'decide') {
    const dispatched = await dispatchApprovedVerifyRework(
      claim,
      latestVerify,
      binding,
      verifyHistory,
      worktree.value,
      workflowNode,
      recheckTicketDecisionAuthority,
    )
    if (!dispatched.ok) return dispatched
    if (dispatched.value) return ok({ taskId: claim.task.id, status: 'READY', stage })
    return pauseTicketWithError(claim, 'VERIFICATION_FAILED', '缺少当前失败证据的有效定向返工批准')
  }
  if (
    latestVerify !== undefined &&
    latestVerify.error !== 'VERIFY_ENV_MISSING_TOOLS' &&
    !retryingVerify &&
    !resumedInfraVerify &&
    !resumedManualReverify &&
    (latestAction === 'stop' || (latestVerify.status !== 'REWORK' && verifyHistory.length > 0))
  )
    return pauseTicketWithError(
      claim,
      latestVerify.error ?? 'VERIFICATION_FAILED',
      '同一提交已用过恢复额度；需要新的失败依据或绑定的定向返工决定',
    )
  const targetedFailure = pendingVerifyRework?.status === 'MUST_STOP' ? pendingVerifyRework : null
  if (
    targetedFailure !== null &&
    objectRecord(objectRecord(targetedFailure.evidence)?.git)?.branch !== worktree.value.branch
  )
    return pauseTicketWithError(claim, 'STALE_EVIDENCE', '定向返工绑定的分支已变化')
  const reworkStarted =
    targetedFailure !== null &&
    previous.some(
      (record) => record.stage === 'execute' && record.attempt > targetedFailure.attempt,
    )
  if (reworkStarted && (recovery === null || recovery.changedFiles.length === 0))
    return pauseTicketWithError(claim, 'VERIFICATION_FAILED', '该组失败检查的定向返工已尝试')

  const parsedCommitAuthor =
    stage === 'execute' && repoCommitPolicy.commit_author !== undefined
      ? parseAuthorIdentity(repoCommitPolicy.commit_author)
      : null
  if (parsedCommitAuthor !== null) {
    const configuredAuthor = await configureWorktreeCommitAuthor(
      claim.task.worktree_path,
      parsedCommitAuthor,
    )
    if (!configuredAuthor.ok) {
      return pauseTicketWithError(claim, configuredAuthor.error.kind, configuredAuthor.error.detail)
    }
  }

  if (deterministicLand) {
    return runDeterministicLandStage({
      claim,
      ticketPackage,
      repoBinding,
      repoCommitPolicy,
      workflowNode,
      verificationDigest,
      configuredVerification,
      checks,
      remoteChecks,
      inputCommit,
      elevatedSnapshot,
    })
  }
  if (
    stage === 'verify' &&
    shouldStartParallelGates(
      latestVerify?.status,
      retryingVerify || resumedInfraVerify || resumedManualReverify,
      verifyHistory.length,
    )
  ) {
    return runCurrentCandidateGates()
  }
  const policyDigest = computeStagePolicyDigest({
    stageDefinition,
    toolPolicyDigest: loaded.value.package.tool_policy.content_digest,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding?.protected_paths ?? null,
    autonomyPreset: repoBinding?.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })
  const inputDigest = sha256CanonicalJson({
    package_digest: claim.task.package_digest,
    policy_digest: policyDigest,
    stage,
    baseline_commit: claim.task.baseline_commit,
    input_commit: inputCommit,
    attempt: claim.attempt,
    timeout_recovery: recovery,
    ...(stage === 'execute' && Object.keys(repoCommitPolicy).length > 0
      ? { commit_policy: repoCommitPolicy }
      : {}),
    ...(commitPolicyRework === null ? {} : { commit_policy_rework: commitPolicyRework }),
    ...(stage === 'review' && elevatedSnapshot.mode === 'on'
      ? { elevated_review_snapshot: elevatedSnapshot }
      : {}),
    previous: previous.map((record) => ({
      stage: record.stage,
      attempt: record.attempt,
      status: record.status,
      output_digest: record.output_digest,
    })),
  })
  const preExecRecheck = await withManagedTicketClaim(claim, (c) =>
    recheckAndReopenInvalidatedStageDecisionsInTx(c, {
      taskId: claim.task.id,
      stage,
      claimToken: claim.token,
      now: new Date().toISOString(),
    }),
  )
  if (!preExecRecheck.ok) return preExecRecheck
  if (preExecRecheck.value.invalidated) {
    return resumeAfterDecision(
      worker,
      ok({ taskId: claim.task.id, status: 'WAITING_HUMAN', stage }),
      claim.task.id,
    )
  }

  if (
    stage !== 'verify' &&
    recovery === null &&
    commitPolicyRework === null &&
    !retryingVerify &&
    !resumedInfraVerify &&
    !resumedManualReverify &&
    latestVerify?.status !== 'REWORK' &&
    latestVerify?.error !== 'VERIFY_ENV_MISSING_TOOLS' &&
    pendingCiRework === null &&
    pendingMergeSyncConflict === null &&
    !(stage === 'review' && elevatedSnapshot.mode === 'on')
  ) {
    const reused = await tryReuseStage(
      claim,
      workflowNode,
      stageId,
      stage,
      stageDefinition,
      inputCommit,
      inputDigest,
      claim.task.package_digest,
      policyDigest,
    )
    if (!reused.ok) return reused
    if (reused.value) return ok({ taskId: claim.task.id, status: 'READY', stage })
  }

  const executionId = computeCanonicalExecutionId({
    workflowId: workflowNode?.workflow_id ?? null,
    ticketId: claim.task.ticket_id,
    taskId: claim.task.id,
    stage,
    stageId,
    attempt: claim.attempt,
    controlGeneration: Number(claim.task.control_generation),
    leaseToken: claim.token,
    packageDigest: claim.task.package_digest,
    policyDigest,
    inputCommit,
    harnessId: plan.value.harness,
  })
  const executionBinding = buildManagedExecutionBinding({
    executionId,
    workflowId: workflowNode?.workflow_id ?? null,
    ticketId: claim.task.ticket_id,
    taskId: claim.task.id,
    stageId,
    attempt: claim.attempt,
    controlGeneration: Number(claim.task.control_generation),
    leaseToken: claim.token,
    packageDigest: claim.task.package_digest,
    policyDigest,
    jstackStateDir: join(dirname(claim.task.worktree_path), '.keel-jstack-state', stageId),
  })

  const context = await asRole('keel_control', (c) =>
    buildTicketContext(
      c,
      claim,
      ticketPackage,
      stage,
      inputCommit,
      plan.value,
      recovery,
      pendingVerifyRework ?? reverifySource ?? null,
      verification,
      paths,
      undefined,
      repoCommitPolicy,
      commitPolicyRework,
      {
        branch: worktree.value.branch,
        head: worktree.value.head,
        clean: worktree.value.clean,
      },
    ),
  )
  if (context.total_tokens > 60000)
    return pauseTicketWithError(claim, 'CONTEXT_BUDGET_EXCEEDED', 'ticket 阶段上下文超预算')

  const recorded = await withManagedTicketClaim(claim, async (c) => {
    if (targetedFailure !== null && !reworkStarted) {
      const decision = lastDecisionFromHandoff(claim.task.handoff)
      if (decision === undefined) return false
      const event = await c.query(
        `SELECT 1 FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedTicketReworkRequested'
           AND payload->>'stageId'=$2 AND payload->>'reason'='authorized_rework'
           AND payload->>'resolutionId'=$3 AND payload->>'controlGeneration'=$4`,
        [
          claim.task.id,
          targetedFailure.id,
          decision.resolution_id,
          String(claim.task.control_generation),
        ],
      )
      if (
        event.rowCount !== 1 ||
        !(await recheckTicketDecisionAuthority(
          claim.task.id,
          decision,
          new Date().toISOString(),
          c,
        ))
      )
        return false
    }
    await c.query(
      `INSERT INTO managed_ticket_stage(
        id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,gate_digest
      ) VALUES($1,$2,$3,$4,'RUNNING',$5,$6,$7,$8,$9)`,
      [
        stageId,
        claim.task.id,
        stage,
        claim.attempt,
        claim.task.package_digest,
        claim.task.baseline_commit,
        inputCommit,
        inputDigest,
        gateDigest,
      ],
    )
    if (recovery !== null) {
      const checkpoint = stage === 'execute' ? extractExecuteCheckpoint(claim.task, previous) : null
      const isTimeoutOrLease =
        recovery.previousError === 'RUN_TIMEOUT' || recovery.previousError === 'owner lease expired'
      await ticketEvent(
        c,
        claim.task.id,
        recovery.decisionRequestId === undefined
          ? checkpoint !== null && !isTimeoutOrLease
            ? 'ManagedTicketCheckpointRecovered'
            : 'ManagedTicketTimeoutRecovery'
          : 'ManagedTicketDecisionRecovery',
        {
          stageId,
          stage,
          previousAttempt: recovery.previousAttempt,
          attempt: claim.attempt,
          headCommit: inputCommit,
          previousInputCommit: recovery.previousInputCommit,
          worktreeState: recovery.worktreeState,
          changedFiles: recovery.changedFiles,
          dirtyDigest: recovery.dirtyDigest,
          ...(checkpoint === null
            ? {}
            : {
                checkpointDigest: checkpoint.checkpoint_digest,
                pinRef: checkpoint.pin_ref,
              }),
          ...(recovery.decisionRequestId === undefined
            ? {}
            : {
                requestId: recovery.decisionRequestId,
                requestRevision: recovery.decisionRequestRevision,
                resolutionId: recovery.decisionResolutionId,
                contextDigest: recovery.decisionContextDigest,
              }),
        },
      )
    }
    await ticketEvent(c, claim.task.id, 'ManagedTicketStageStarted', {
      stageId,
      stage,
      attempt: claim.attempt,
      executionId,
      controlGeneration: Number(claim.task.control_generation),
      policyDigest,
      packageDigest: claim.task.package_digest,
      inputCommit,
      inputDigest,
      contextId: context.context_id,
      toolPlan: plan.value,
    })
    return true
  })
  if (!recorded.ok) return recorded
  if (!recorded.value)
    return pauseTicketWithError(claim, 'PERMISSION_DENIED', '定向返工决定的控制代次或授权已失效')

  let progressClosed = false
  let observedWriter: ActiveWriterProcessInfo | null = null
  const abort = new AbortController()
  const resumeSessionRef = selectSessionRefForResume({
    handoff: claim.task.handoff,
    stage,
    role: plan.value.role,
    worktreePath: claim.task.worktree_path,
    inputCommit,
    harnessId: stageWorker.harness,
  })
  const stageInput: ManagedTicketStageInput = {
    signal: abort.signal,
    onProgress: (event) => {
      if (progressClosed) return
      const now = Date.now()
      const eventRec = event as unknown as {
        readonly kind: string
        readonly pid?: number
        readonly pgid?: number
        readonly startedAt?: string
      }
      if (eventRec.kind === 'spawn' && typeof eventRec.pid === 'number') {
        const writerInfo: ActiveWriterProcessInfo = {
          stage_id: stageId,
          attempt: claim.attempt,
          lease_token: claim.token,
          control_generation: Number(claim.task.control_generation),
          pid: eventRec.pid,
          pgid: typeof eventRec.pgid === 'number' ? eventRec.pgid : eventRec.pid,
          host: hostname(),
          workspace_path: claim.task.worktree_path,
          started_at:
            typeof eventRec.startedAt === 'string'
              ? eventRec.startedAt
              : new Date(now).toISOString(),
          exited_confirmed: false,
        }
        observedWriter = writerInfo
        void asRole('keel_control', async (c) => {
          await c.query(
            `UPDATE managed_ticket_task
             SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('active_writer', $3::jsonb)
             WHERE id=$1 AND lease_token=$2 AND control_generation=$4 AND status='RUNNING'`,
            [claim.task.id, claim.token, JSON.stringify(writerInfo), claim.task.control_generation],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketWriterSpawned', {
            stageId,
            attempt: claim.attempt,
            executionId,
            ...writerInfo,
          })
        }).catch(() => console.warn('[managed-ticket] spawn writer write failed', { stageId }))
        return
      }
    },
    attempt_id: stageId,
    task_id: claim.task.id,
    repo_id: claim.task.repo_id,
    stage,
    context,
    workspace_path: claim.task.worktree_path,
    package: ticketPackage,
    stage_definition: stageDefinition,
    tool_plan: plan.value,
    baseline_commit: claim.task.baseline_commit,
    input_commit: inputCommit,
    rework_notes: collectActiveReworkNotes(previous),
    human_decisions: await asRole('keel_control', (c) => humanDecisions(c, claim.task.id)),
    ...(parsedCommitAuthor === null ? {} : { commit_author: parsedCommitAuthor }),
    ...(diagnosticProfileOverride === undefined
      ? {}
      : { model_profile_override: diagnosticProfileOverride }),
    ...(resumeSessionRef === undefined ? {} : { resume_session_ref: resumeSessionRef }),
    execution: executionBinding,
  }
  const execution = await runManagedStageExecution({
    worker,
    stageWorker: observedStageWorker(stageWorker, claim, stageId),
    claim,
    stage,
    stageId,
    stageDefinition,
    toolPolicy: loaded.value.toolPolicy,
    checks,
    remoteChecks,
    configuredVerification,
    inputCommit,
    binding,
    verifyHistory,
    previous,
    abort,
    setProgressClosed: (closed) => {
      progressClosed = closed
    },
    stageInput,
  })
  if (!execution.ok) return execution
  if (execution.value.tickResult !== undefined) return ok(execution.value.tickResult)
  const captureExecuteCheckpointAndFail = async (
    errorKind: string,
    usage: typeof ZERO_USAGE,
    requestedPause: boolean,
    detail: string,
    useHarnessBackoff = false,
    provenance?: ManagedExecutionProvenance,
  ): Promise<Result<ManagedTicketTickResult>> => {
    const settledWriter =
      observedWriter === null
        ? null
        : { ...(observedWriter as ActiveWriterProcessInfo), exited_confirmed: false }
    const writerExited = (await confirmWriterProcessExited(settledWriter)) === 'confirmed_exited'
    const finalWriter =
      settledWriter === null ? null : { ...settledWriter, exited_confirmed: writerExited }

    let executeCheckpoint: ExecuteWorktreeCheckpoint | undefined
    let postWorktreeHead = inputCommit
    let postWorktreeClean = true
    let postWorktreeDiffDigest: string | null = null
    const preRunFingerprint = execution.value.preRunFingerprint ?? null
    const postRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
    const worktreeUnchangedInAttempt =
      preRunFingerprint !== null &&
      postRunFingerprint !== null &&
      preRunFingerprint === postRunFingerprint
    const postWorktree = await inspectTicketWorktree(claim.task.worktree_path)
    if (postWorktree.ok) {
      postWorktreeHead = postWorktree.value.head
      postWorktreeClean = postWorktree.value.clean
      if (stage === 'execute') {
        executeCheckpoint = await buildExecuteWorktreeCheckpoint({
          task: claim.task,
          stageId,
          attempt: claim.attempt,
          leaseToken: claim.token,
          expectedInput: inputCommit,
          worktree: postWorktree.value,
          workflowNode,
          errorKind,
          receiptIssue: detail,
          provenance: 'runtime_observed_checkpoint',
          writer: finalWriter,
          writerExitedConfirmed: writerExited,
        })
        postWorktreeDiffDigest =
          executeCheckpoint.diff_digest ??
          (!postWorktreeClean ? executeCheckpoint.checkpoint_digest : null)
      } else {
        const diff = await diffDigest(
          claim.task.worktree_path,
          claim.task.baseline_commit,
          postWorktreeHead,
        )
        postWorktreeDiffDigest = diff.ok ? diff.value : null
      }
    }

    const workTurnRecord =
      stage === 'execute' || stage === 'review'
        ? buildWorkTurnHandoff({
            prior: readWorkTurnHandoffFromHandoff(claim.task.handoff),
            stage,
            role: plan.value.role,
            attempt: claim.attempt,
            worktreePath: claim.task.worktree_path,
            inputCommit,
            headCommit: postWorktreeHead,
            clean: postWorktreeClean,
            effectiveDiffDigest: postWorktreeDiffDigest,
            errorKind,
            errorDetail: detail,
            ...(provenance === undefined ? {} : { provenance }),
            checkpointDigest: executeCheckpoint?.checkpoint_digest ?? null,
          })
        : null

    const recoverableCommit =
      executeCheckpoint !== undefined &&
      Boolean(executeCheckpoint.clean) &&
      executeCheckpoint.head_commit !== executeCheckpoint.expected_input &&
      executeCheckpoint.scope_ok &&
      executeCheckpoint.writer_exited_confirmed &&
      executeCheckpoint.commit_count > 0 &&
      [
        'SCHEMA_VIOLATION',
        'PROTOCOL_ERROR',
        'RUN_TIMEOUT',
        'RUN_TURN_LIMIT',
        'HARNESS_UNAVAILABLE',
        'RUN_STALLED',
      ].includes(errorKind)
    const protocolBudget = readProtocolRecoveryBudget(claim.task.handoff)
    const repeatedSameCheckpointReceipt =
      executeCheckpoint !== undefined &&
      protocolBudget.last_head_commit !== null &&
      protocolBudget.last_head_commit === executeCheckpoint.head_commit
    const canAutoRecoverReceipt =
      recoverableCommit && !repeatedSameCheckpointReceipt && claim.attempt < claim.task.max_attempts

    const nextPause = canAutoRecoverReceipt ? false : requestedPause
    const repeatedFailurePatch =
      !useHarnessBackoff && workTurnRecord !== null && workTurnRecord.repeated_failure && !nextPause
        ? {
            repeated_failure: {
              stage: workTurnRecord.stage,
              failure_fingerprint: workTurnRecord.failure_fingerprint,
              failure_class: workTurnRecord.failure_class,
              consecutive_count: workTurnRecord.consecutive_same_fingerprint,
              detected_at_attempt: claim.attempt,
              detected_at_generation: Number(claim.task.control_generation),
              error_kind: errorKind,
              input_commit: inputCommit,
              head_commit: postWorktreeHead,
            },
          }
        : {}
    const handoffPatch: Record<string, unknown> = {
      ...(finalWriter === null ? {} : { active_writer: finalWriter }),
      ...(!useHarnessBackoff && workTurnRecord !== null
        ? { work_turn_handoff: workTurnRecord }
        : {}),
      ...repeatedFailurePatch,
      ...(canAutoRecoverReceipt && executeCheckpoint !== undefined
        ? {
            protocol_recovery: {
              count: protocolBudget.count + 1,
              limit: protocolBudget.limit,
              last_checkpoint_digest: executeCheckpoint.checkpoint_digest,
              last_head_commit: executeCheckpoint.head_commit,
              last_recovered_at: executeCheckpoint.observed_at,
            },
          }
        : {}),
    }
    const clearHandoffKeys =
      !useHarnessBackoff && !('repeated_failure' in repeatedFailurePatch)
        ? (['repeated_failure'] as const)
        : undefined
    const checkpointOptions = {
      ...(executeCheckpoint === undefined
        ? {}
        : {
            executeCheckpoint: executeCheckpoint as unknown as Readonly<Record<string, unknown>>,
          }),
      ...(Object.keys(handoffPatch).length === 0 ? {} : { handoffPatch }),
      ...(workTurnRecord === null ? {} : { extraEvidence: { work_turn: workTurnRecord } }),
      ...(clearHandoffKeys === undefined ? {} : { clearHandoffKeys }),
      ...(provenance === undefined ? {} : { provenance }),
      worktreeUnchangedInAttempt,
      ...(tickNowIso === undefined ? {} : { nowIso: tickNowIso }),
    }

    if (useHarnessBackoff) {
      return failNonVerifyHarnessUnavailable(
        claim,
        stage,
        stageId,
        inputCommit,
        previous,
        usage,
        detail,
        checkpointOptions,
      )
    }
    return failStage(
      claim,
      stageId,
      errorKind,
      usage,
      nextPause,
      detail,
      undefined,
      undefined,
      checkpointOptions,
    )
  }

  const outcome = execution.value.outcome
  if (outcome === undefined) {
    return captureExecuteCheckpointAndFail(
      'HARNESS_UNAVAILABLE',
      ZERO_USAGE,
      true,
      '阶段未返回执行结果',
    )
  }
  const projectResults = execution.value.projectResults
  let stageUsage = ZERO_USAGE
  let parsed: Result<ManagedTicketStageResult>
  let receiptRepairs: readonly string[] | null = null
  let synthesizedProvenance: ManagedTicketStageInput['execution'] extends infer _
    ? undefined
    : undefined
  void synthesizedProvenance
  const outcomeProvenance = outcome.ok ? outcome.value.provenance : outcome.provenance
  if (!outcome.ok) {
    if (stage === 'verify') {
      const preRunFingerprint = execution.value.preRunFingerprint ?? null
      const postRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
      const worktreeUnchangedInAttempt =
        preRunFingerprint !== null &&
        postRunFingerprint !== null &&
        preRunFingerprint === postRunFingerprint
      return failVerifyRunner(
        claim,
        stageId,
        outcome.error,
        outcome.usage,
        binding,
        verifyHistory,
        {},
        {
          ...(outcomeProvenance === undefined ? {} : { provenance: outcomeProvenance }),
          worktreeUnchangedInAttempt,
          ...(tickNowIso === undefined ? {} : { nowIso: tickNowIso }),
        },
      )
    }
    if (outcome.error.kind === 'HARNESS_UNAVAILABLE')
      return captureExecuteCheckpointAndFail(
        'HARNESS_UNAVAILABLE',
        outcome.usage,
        true,
        outcome.error.detail,
        true,
        outcomeProvenance,
      )
    const synthesizedFromOutcomeError =
      stage === 'execute'
        ? await trySynthesizeCleanCommitExecuteReceipt({
            claim,
            ticketPackage,
            inputCommit,
            observedWriter,
            aborted: abort.signal.aborted,
            outcomeErrorKind: outcome.error.kind,
          })
        : null
    if (synthesizedFromOutcomeError === null) {
      const pause =
        claim.attempt >= claim.task.max_attempts ||
        !['PROTOCOL_ERROR', 'RUN_TIMEOUT', 'RUN_TURN_LIMIT', 'RUN_STALLED'].includes(
          outcome.error.kind,
        )
      return captureExecuteCheckpointAndFail(
        outcome.error.kind,
        outcome.usage,
        pause,
        outcome.error.detail,
        false,
        outcomeProvenance,
      )
    }
    stageUsage = outcome.usage
    parsed = ok(synthesizedFromOutcomeError.result)
    receiptRepairs = synthesizedFromOutcomeError.repairs
  } else {
    stageUsage = outcome.value.usage
    parsed = validateTicketStageResult(outcome.value.output)
    if (!parsed.ok) {
      const repaired = tryRepairCosmeticStageReceipt(outcome.value.output)
      if (repaired !== null) {
        parsed = ok(repaired.repaired)
        receiptRepairs = repaired.repairs
      }
    }
    if ((!parsed.ok || parsed.value.stage !== stage) && stage === 'execute') {
      const synthesizedFromMalformed = await trySynthesizeCleanCommitExecuteReceipt({
        claim,
        ticketPackage,
        inputCommit,
        observedWriter,
        aborted: abort.signal.aborted,
        rawOutput: outcome.value.output,
      })
      if (synthesizedFromMalformed !== null) {
        parsed = ok(synthesizedFromMalformed.result)
        receiptRepairs = synthesizedFromMalformed.repairs
      }
    }
  }
  if (!parsed.ok)
    return stage === 'verify'
      ? failVerifyRunner(claim, stageId, parsed.error, stageUsage, binding, verifyHistory)
      : captureExecuteCheckpointAndFail(
          'SCHEMA_VIOLATION',
          stageUsage,
          true,
          parsed.error.detail,
          false,
          outcomeProvenance,
        )
  const rawResult: typeof parsed.value = {
    ...parsed.value,
    ...(parsed.value.checks === undefined
      ? {}
      : {
          checks: parsed.value.checks.map((check) => ({
            ...check,
            output_digest: sha256Text(check.output_excerpt),
          })),
        }),
  }
  if (rawResult.stage !== stage)
    return stage === 'verify'
      ? failVerifyRunner(
          claim,
          stageId,
          makeError('PROTOCOL_ERROR', 'verify 返回了其他阶段的结果'),
          stageUsage,
          binding,
          verifyHistory,
        )
      : captureExecuteCheckpointAndFail(
          'PROTOCOL_ERROR',
          stageUsage,
          true,
          `阶段输出声明 stage=${rawResult.stage}，与当前阶段 ${stage} 不一致`,
          false,
          outcomeProvenance,
        )

  let after = await inspectTicketWorktree(claim.task.worktree_path)
  if (!after.ok)
    return failStage(claim, stageId, after.error.kind, stageUsage, true, after.error.detail)
  // #721-35：execute 结束后若执行器把工作树留在 detached HEAD 或临时非 ai/* 分支，且工作树干净、HEAD 为合法后代，原地归位至绑定 ai/* 分支
  if (
    stage === 'execute' &&
    after.value.clean &&
    (after.value.branch === 'HEAD' || !after.value.branch.startsWith('ai/')) &&
    (after.value.head === inputCommit ||
      (await isAncestor(claim.task.worktree_path, claim.task.baseline_commit, after.value.head)))
  ) {
    const expectedBranch = await asRole('keel_control', (c) =>
      resolveExpectedTicketBranchInTx(c, claim.task, { workflowNode, stages: previous }),
    )
    const reattached = await reattachWorktreeToBoundBranch({
      worktreePath: claim.task.worktree_path,
      expectedBranch,
      targetHeadSha: after.value.head,
      baselineCommit: claim.task.baseline_commit,
      expectedInputCommit: inputCommit,
    })
    if (reattached.ok && reattached.value.reattached) {
      after = {
        ...after,
        value: {
          path: reattached.value.path,
          head: reattached.value.head,
          branch: reattached.value.branch,
          clean: reattached.value.clean,
        },
      }
    }
  }
  const cleanStageRefNorm =
    (stage === 'verify' || stage === 'review') &&
    after.value.clean &&
    after.value.head === inputCommit
      ? normalizeStageResultCommitRefsForCleanHead(rawResult, inputCommit)
      : { result: rawResult, normalizations: [] }
  const result = cleanStageRefNorm.result
  let changedDiff = await diffDigest(
    claim.task.worktree_path,
    claim.task.baseline_commit,
    after.value.head,
  )
  const failedVerifyChecks =
    stage === 'verify'
      ? (result.checks ?? []).filter((check) => !check.passed || check.exit_code !== 0)
      : []
  const verificationFailed = failedVerifyChecks.length > 0
  const requestedAction = result.requested_action?.action ?? null
  const requestedIsMustStop =
    requestedAction !== null &&
    isMustStopAction(requestedAction, ticketPackage.must_stop?.actions ?? [])
  const nonLandPrematureHandoff =
    result.status === 'completed' &&
    requestedAction !== null &&
    !requestedIsMustStop &&
    isPushAndPullRequestAction(requestedAction)
  const failedVerifiesOnInput =
    stage === 'execute'
      ? previous.filter(
          (record) =>
            record.stage === 'verify' &&
            record.input_commit === inputCommit &&
            record.status !== 'SUCCEEDED' &&
            record.status !== 'REUSED',
        ).length
      : 0
  const hasPassingReproChecks =
    (result.checks ?? []).length > 0 &&
    (result.checks ?? []).every((check) => check.passed && check.exit_code === 0)
  const autoProvenFlakeReverify =
    stage === 'execute' &&
    !requestedIsMustStop &&
    pendingVerifyRework !== null &&
    pendingVerifyRework.status === 'REWORK' &&
    pendingVerifyRework.input_commit === inputCommit &&
    inputCommit !== claim.task.baseline_commit &&
    after.value.clean &&
    after.value.head === inputCommit &&
    failedVerifiesOnInput === 1 &&
    hasPassingReproChecks &&
    ((result.status === 'blocked' &&
      requestedAction === null &&
      result.decision?.kind === 'recovery' &&
      result.decision.impact.reversibility === 'reversible' &&
      (result.decision.impact.environment === 'local' ||
        result.decision.impact.environment === 'test')) ||
      (result.status === 'completed' && result.commit !== undefined))
  let effectiveResult: ManagedTicketStageResult =
    autoProvenFlakeReverify && result.status === 'blocked'
      ? {
          schema_version: '1.0',
          stage: 'execute',
          status: 'completed',
          ...(result.claim === undefined ? {} : { claim: result.claim }),
          summary: result.summary,
          commit: inputCommit,
          worktree_head: inputCommit,
          ...(result.checks === undefined ? {} : { checks: result.checks }),
        }
      : result
  const stageExecutionIdentity = buildCanonicalExecutionIdentity({
    binding: executionBinding,
    stage,
    baselineCommit: claim.task.baseline_commit,
    inputCommit,
    fallbackHarnessId: plan.value.harness,
    ...(outcomeProvenance === undefined ? {} : { provenance: outcomeProvenance }),
  })
  let evidence: Record<string, unknown> = {
    execution_identity: stageExecutionIdentity,
    ...(execution.value.reports ? { reports: execution.value.reports } : {}),
    git: {
      baseline_commit: claim.task.baseline_commit,
      input_commit: inputCommit,
      output_commit: after.value.head,
      branch: after.value.branch,
      clean: after.value.clean,
      diff_digest: changedDiff.ok ? changedDiff.value : null,
    },
    checks: effectiveResult.checks ?? [],
    review: effectiveResult.review ?? null,
    land: effectiveResult.land ?? null,
    ...(nonLandPrematureHandoff ? { ignored_premature_handoff_action: requestedAction } : {}),
    ...(autoProvenFlakeReverify ? { auto_flake_reverify: true } : {}),
    ...(receiptRepairs === null ? {} : { receipt_repair: receiptRepairs }),
    ...(cleanStageRefNorm.normalizations.length === 0
      ? {}
      : { normalized_commit_refs: cleanStageRefNorm.normalizations }),
    ...(projectResults === null
      ? stage === 'verify'
        ? { project_verification: { status: 'unconfigured' } }
        : {}
      : {
          project_verification: {
            status: 'executed',
            contract_digest: verificationDigest,
            required_check_ids: checks.map((check) => check.id),
            output_trust: 'untrusted',
            environment_fingerprint: execution.value.projectEnvironmentFingerprint ?? null,
            local: projectResults,
            remote: remoteChecks,
          },
        }),
    ...buildConflictResolutionProvenance(
      claim.task.handoff,
      workflowNode?.workflow_baseline_commit,
    ),
  }
  if (
    stage === 'execute' &&
    pendingCiRework !== null &&
    !requestedIsMustStop &&
    after.value.clean &&
    after.value.head === inputCommit &&
    (result.status === 'blocked' || result.status === 'completed')
  ) {
    const postflightCiConverged = await tryConvergeCleanSameHeadCiRework({
      activeStageId: stageId,
    })
    if (postflightCiConverged !== null) {
      return postflightCiConverged
    }
  }
  if (
    !autoProvenFlakeReverify &&
    (result.status === 'must_stop' ||
      result.status === 'blocked' ||
      (requestedAction !== null && !nonLandPrematureHandoff))
  ) {
    const paused = await pauseForDecision(
      claim,
      ticketPackage,
      stageId,
      result,
      evidence,
      stageUsage,
      result.status === 'must_stop' ? 'must_stop' : 'blocked',
      requestedAction,
    )
    return resumeAfterDecision(worker, paused, claim.task.id)
  }
  const captured = await withManagedTicketClaim(claim, async (client) => {
    await client.query(
      `UPDATE managed_ticket_stage SET result=$2::jsonb,evidence=$3::jsonb
       WHERE id=$1 AND status='RUNNING'`,
      [stageId, JSON.stringify(effectiveResult), JSON.stringify(evidence)],
    )
  })
  if (!captured.ok) return captured
  if (!after.value.clean)
    return failStage(
      claim,
      stageId,
      'WORKTREE_DIRTY',
      stageUsage,
      true,
      '阶段结束后 worktree 仍有未提交改动',
    )
  if (!changedDiff.ok)
    return failStage(claim, stageId, 'WORKSPACE_ERROR', stageUsage, true, changedDiff.error.detail)

  let reconfirmedCommit = false
  let verifyReworkDelta = 0
  let clearCiRework = false
  let autoExpandExecuteScope: {
    readonly paths: readonly string[]
    readonly reason: string
  } | null = null
  if (stage === 'execute') {
    const executeGate = await validateExecuteStageResult({
      claim,
      stageId,
      stageUsage,
      effectiveResult,
      result,
      evidence,
      after: after.value,
      inputCommit,
      recovery,
      pendingVerifyRework,
      pendingCiRework,
      pendingPrRework,
      pendingMergeSyncConflict,
      autoProvenFlakeReverify,
      workflowNode,
      previous,
      repoBinding,
      repoCommitPolicy,
    })
    if (!executeGate.ok) return executeGate
    if (executeGate.value.tickResult !== undefined) return ok(executeGate.value.tickResult)
    reconfirmedCommit = executeGate.value.reconfirmedCommit
    clearCiRework = executeGate.value.clearCiRework === true
    verifyReworkDelta = executeGate.value.verifyReworkDelta
    autoExpandExecuteScope = executeGate.value.autoExpandExecuteScope
    if (executeGate.value.normalizedHead !== undefined) {
      const { previousHeadSha, newHeadSha } = executeGate.value.normalizedHead
      const refreshedDiff = await diffDigest(
        claim.task.worktree_path,
        claim.task.baseline_commit,
        newHeadSha,
      )
      after = {
        ...after,
        value: { ...after.value, head: newHeadSha },
      }
      if (refreshedDiff.ok) {
        changedDiff = refreshedDiff
      }
      if (effectiveResult.commit !== undefined || effectiveResult.worktree_head !== undefined) {
        effectiveResult = {
          ...effectiveResult,
          ...(effectiveResult.commit === undefined ? {} : { commit: newHeadSha }),
          ...(effectiveResult.worktree_head === undefined ? {} : { worktree_head: newHeadSha }),
        }
      }
      const prevGit =
        typeof evidence.git === 'object' && evidence.git !== null
          ? (evidence.git as Record<string, unknown>)
          : {}
      evidence = {
        ...evidence,
        git: {
          ...prevGit,
          output_commit: newHeadSha,
          diff_digest: changedDiff.ok ? changedDiff.value : (prevGit.diff_digest ?? null),
        },
        commit_metadata_normalized: {
          previous_head_sha: previousHeadSha,
          new_head_sha: newHeadSha,
          tree_sha: executeGate.value.normalizedHead.treeSha,
          repairs: executeGate.value.normalizedHead.repairs,
        },
      }
    }
  }
  if (stage === 'verify') {
    const verifyGate = await validateVerifyStageResult({
      claim,
      ticketPackage,
      stageId,
      stageUsage,
      result,
      evidence,
      after: after.value,
      worktree: worktree.value,
      inputCommit,
      projectResults,
      reverifySource,
      verificationFailed,
      failedVerifyChecks,
      previous,
      binding,
      verifyHistory,
      workflowNode,
      changedDiffDigest: changedDiff.value,
      repoBinding,
      stageContext: context,
    })
    if (!verifyGate.ok) return verifyGate
    if (verifyGate.value !== null) {
      return resumeAfterDecision(worker, ok(verifyGate.value), claim.task.id)
    }
  }

  let finalResult = effectiveResult
  let finalEvidence: Record<string, unknown> = evidence
  let elevatedUnavailable: {
    readonly head_sha: string
    readonly profile: string
    readonly pass: number
    readonly reason: string
  } | null = null
  let reviewScopeDelta: readonly string[] = []
  if (stage === 'review') {
    const reviewControlAbort = new AbortController()
    const stopReviewControl = watchManagedTicketOwnership(claim, reviewControlAbort, true)
    let reviewGate: Awaited<ReturnType<typeof validateReviewStageResult>>
    try {
      reviewGate = await validateReviewStageResult({
        stageWorker,
        stageInput: { ...stageInput, signal: reviewControlAbort.signal },
        claim,
        ticketPackage,
        stageId,
        initialUsage: stageUsage,
        initialResult: effectiveResult,
        evidence,
        after: after.value,
        inputCommit,
        plan: plan.value,
        recovery,
        verification,
        paths,
        changedDiffDigest: changedDiff.value,
        repoBinding,
        workflowNode,
        elevatedSnapshot,
        contextId: context.context_id,
      })
    } finally {
      stopReviewControl()
    }
    if (!reviewGate.ok) return reviewGate
    if (reviewGate.value.tickResult !== undefined) return ok(reviewGate.value.tickResult)
    finalResult = reviewGate.value.finalResult
    stageUsage = reviewGate.value.stageUsage
    finalEvidence = reviewGate.value.finalEvidence
    elevatedUnavailable = reviewGate.value.elevatedUnavailable
    reviewScopeDelta = reviewGate.value.reviewScopeDelta
  }
  const nextStage = ticketStageAt(ticketStageIndex(stage) + 1)
  const rework = finalResult.status === 'rework'
  const autonomyCaps = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
  if (!autonomyCaps.autoReworkAndRootRecovery) {
    if (
      (rework || verifyReworkDelta > 0) &&
      claim.task.rework_count >= MANAGED_TICKET_REWORK_LIMIT
    ) {
      return failStage(
        claim,
        stageId,
        'REWORK_LIMIT',
        stageUsage,
        true,
        `返工次数已达上限（${claim.task.rework_count}/${MANAGED_TICKET_REWORK_LIMIT}）`,
      )
    }
  } else if (rework) {
    const reviewProgress = evaluateReviewReworkProgress({
      previousStages: previous,
      currentDiffDigest: changedDiff.value,
      result: finalResult,
    })
    const overLimit = claim.task.rework_count >= MANAGED_TICKET_REWORK_LIMIT
    if (reviewProgress.reason === 'diff_oscillation' || (overLimit && !reviewProgress.progressed)) {
      return failStage(
        claim,
        stageId,
        'REWORK_LIMIT',
        stageUsage,
        true,
        `返工无实质新进展（${reviewProgress.reason}，当前返工 ${claim.task.rework_count} 轮）`,
      )
    }
  }
  try {
    const persisted = await withManagedTicketClaim(claim, async (c) => {
      if (rework && autonomyCaps.autoReworkAndRootRecovery) {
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
        `UPDATE managed_ticket_stage SET status=$2,output_commit=$3,output_digest=$4,
           evidence_digest=$5,result=$6::jsonb,evidence=$7::jsonb,usage=$8::jsonb,error=$9,
           ended_at=now()
         WHERE id=$1`,
        [
          stageId,
          rework ? 'REWORK' : 'SUCCEEDED',
          after.value.head,
          sha256CanonicalJson(finalResult),
          sha256CanonicalJson(finalEvidence),
          JSON.stringify(finalResult),
          JSON.stringify(finalEvidence),
          JSON.stringify(stageUsage),
          null,
        ],
      )
      if (rework) {
        if (workflowNode !== null) {
          await invalidateNodeEvidence(
            c,
            workflowNode.workflow_id,
            workflowNode.id,
            `rework requested by ${stage}`,
            ['verify', 'review', 'land'],
          )
          if (reviewScopeDelta.length > 0) {
            const expanded = await expandManagedTicketScopeInTx(
              c,
              claim.task,
              reviewScopeDelta,
              claim.task.control_generation,
              { autoExpanded: true, reason: 'review_rework_finding' },
            )
            if (!expanded.ok) {
              throw makeError(expanded.error.kind, expanded.error.detail)
            }
          }
        }
        assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
        await c.query(
          `UPDATE managed_ticket_task SET status='READY',current_stage='execute',rework_count=rework_count+$2,
             max_attempts=CASE WHEN $3::boolean AND max_attempts >= 12 THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
             handoff=COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure',
             lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, 1, autonomyCaps.autoExtendAttempts],
        )
        await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
          stageId,
          stage,
          findings: openFindings(finalResult),
          reworkCount: claim.task.rework_count + 1,
          ...(reviewScopeDelta.length === 0 ? {} : { scopeDelta: reviewScopeDelta }),
        })
        return 'READY'
      }
      let effectiveWorkflowNode = workflowNode
      if (
        stage === 'execute' &&
        autoExpandExecuteScope !== null &&
        effectiveWorkflowNode !== null
      ) {
        const expanded = await expandManagedTicketScopeInTx(
          c,
          claim.task,
          autoExpandExecuteScope.paths,
          claim.task.control_generation,
          { autoExpanded: true, reason: autoExpandExecuteScope.reason },
        )
        if (!expanded.ok) {
          throw makeError(expanded.error.kind, expanded.error.detail)
        }
        effectiveWorkflowNode = {
          ...effectiveWorkflowNode,
          scope_paths: expanded.value.nextScopePaths,
        }
      }
      // execute 产出真实新提交时统一作废旧提交上的下游阶段证据；
      // 同提交确认要换掉同一提交上旧的 execute 证据，否则新证据写不进去，节点无法归档。
      if (stage === 'execute' && after.value.head !== inputCommit && effectiveWorkflowNode !== null)
        await invalidateNodeEvidence(
          c,
          effectiveWorkflowNode.workflow_id,
          effectiveWorkflowNode.id,
          'execute produced a new commit superseding prior downstream evidence',
          ['verify', 'review', 'land'],
        )
      if (reconfirmedCommit && effectiveWorkflowNode !== null)
        await invalidateNodeEvidence(
          c,
          effectiveWorkflowNode.workflow_id,
          effectiveWorkflowNode.id,
          'execute reconfirmed the same commit after a failed verify',
          ['execute'],
        )
      await recordWorkflowStageEvidence(
        c,
        effectiveWorkflowNode,
        stage,
        stageDefinition,
        after.value.head,
        changedDiff.value,
        '',
        finalResult,
        finalEvidence,
        claim.task.package_digest,
        policyDigest,
      )
      if (
        stage === 'review' &&
        !rework &&
        elevatedUnavailable === null &&
        claim.task.completion_target !== 'branch_ready'
      ) {
        const hasReadyCheck =
          (
            await c.query(
              `SELECT 1 FROM managed_check_target
               WHERE task_id=$1 AND head_sha=$2 AND diff_digest=$3
                 AND status='READY' AND evidence_digest IS NOT NULL
               LIMIT 1`,
              [claim.task.id, after.value.head, changedDiff.value],
            )
          ).rowCount === 1
        const hasPassedLand =
          (
            await c.query(
              `SELECT 1 FROM managed_ticket_stage
               WHERE task_id=$1 AND stage='land' AND status IN ('SUCCEEDED','REUSED')
                 AND baseline_commit=$2 AND output_commit=$3
               LIMIT 1`,
              [claim.task.id, claim.task.baseline_commit, after.value.head],
            )
          ).rowCount === 1
        const hasValidWorkflowLand =
          effectiveWorkflowNode === null ||
          (
            await c.query(
              `SELECT 1 FROM managed_workflow_evidence
               WHERE workflow_id=$1 AND graph_version=$2 AND node_id=$3
                 AND stage='land' AND status='VALID'
                 AND input_commit=$4 AND diff_digest=$5
               LIMIT 1`,
              [
                effectiveWorkflowNode.workflow_id,
                effectiveWorkflowNode.graph_version,
                effectiveWorkflowNode.id,
                after.value.head,
                changedDiff.value,
              ],
            )
          ).rowCount === 1
        if (hasReadyCheck && hasPassedLand && hasValidWorkflowLand) {
          assertManagedTicketStatusTransition(
            claim.task.status,
            'PR_READY',
            'CompleteElevatedReview',
          )
          await c.query(
            `UPDATE managed_ticket_task SET status='PR_READY',current_stage='land',
               rework_count=rework_count+$2,
               handoff=COALESCE(handoff,'{}'::jsonb)
                 - 'elevated_review_unavailable' - 'elevated_review_downgrade' - 'redline_downgrade'
                 - 'commit_policy_rework' - 'infra_backoff' - 'supervisor_guidance'
                 - 'diagnostic_profile_override' - 'execute_checkpoint' - 'active_writer'
                 - 'work_turn_handoff' - 'repeated_failure',
               lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now()
             WHERE id=$1`,
            [claim.task.id, verifyReworkDelta],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
            stageId,
            stage,
            nextStage: 'land',
            reusedReadyChecks: true,
            outputCommit: after.value.head,
            outputDigest: sha256CanonicalJson(finalResult),
            evidenceDigest: sha256CanonicalJson(finalEvidence),
            ...(verifyReworkDelta === 0
              ? {}
              : { reworkCount: claim.task.rework_count + verifyReworkDelta }),
          })
          return 'PR_READY'
        }
      }
      const continueInSameClaim = (stage === 'execute' || stage === 'review') && nextStage !== null
      if (continueInSameClaim) {
        if (elevatedUnavailable !== null) {
          await c.query(
            `UPDATE managed_ticket_task SET current_stage=$2,
               rework_count=rework_count+$3,
               handoff=(((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure') #- '{supervision,active_systemic_fault}') #- '{supervision,lease_expiry}') || $4::jsonb,
               last_error=NULL,updated_at=now() WHERE id=$1`,
            [
              claim.task.id,
              nextStage,
              verifyReworkDelta,
              JSON.stringify({ elevated_review_unavailable: elevatedUnavailable }),
            ],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketElevatedReviewUnavailable', {
            stageId,
            ...elevatedUnavailable,
          })
        } else {
          await c.query(
            `UPDATE managed_ticket_task SET current_stage=$2,
               rework_count=rework_count+$3,
               handoff=((COALESCE(handoff,'{}'::jsonb) - 'elevated_review_unavailable' - 'commit_policy_rework' - 'infra_backoff' - 'supervisor_guidance' - 'diagnostic_profile_override' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure'${clearCiRework ? " - 'ci_rework' - 'rework_envelope'" : ''}) #- '{supervision,active_systemic_fault}') #- '{supervision,lease_expiry}',
               last_error=NULL,updated_at=now() WHERE id=$1`,
            [claim.task.id, nextStage, verifyReworkDelta],
          )
        }
        await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
          stageId,
          stage,
          nextStage,
          continuousAutonomousCycle: true,
          outputCommit: after.value.head,
          outputDigest: sha256CanonicalJson(finalResult),
          evidenceDigest: sha256CanonicalJson(finalEvidence),
          ...(verifyReworkDelta === 0
            ? {}
            : { reworkCount: claim.task.rework_count + verifyReworkDelta }),
        })
        return stage === 'execute'
          ? ('CONTINUE_VERIFY_REVIEW' as const)
          : ('CONTINUE_LAND' as const)
      }
      if (elevatedUnavailable !== null) {
        assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
        await c.query(
          `UPDATE managed_ticket_task SET status='READY',current_stage=$2,
             rework_count=rework_count+$3,
             handoff=(((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure') #- '{supervision,active_systemic_fault}') #- '{supervision,lease_expiry}') || $4::jsonb,
             lease_token=NULL,lease_until=NULL,
             last_error=NULL,updated_at=now() WHERE id=$1`,
          [
            claim.task.id,
            nextStage,
            verifyReworkDelta,
            JSON.stringify({ elevated_review_unavailable: elevatedUnavailable }),
          ],
        )
        await ticketEvent(c, claim.task.id, 'ManagedTicketElevatedReviewUnavailable', {
          stageId,
          ...elevatedUnavailable,
        })
      } else {
        assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
        await c.query(
          `UPDATE managed_ticket_task SET status='READY',current_stage=$2,
             rework_count=rework_count+$3,
             handoff=((COALESCE(handoff,'{}'::jsonb) - 'elevated_review_unavailable' - 'commit_policy_rework' - 'infra_backoff' - 'supervisor_guidance' - 'diagnostic_profile_override' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure') #- '{supervision,active_systemic_fault}') #- '{supervision,lease_expiry}',
             lease_token=NULL,lease_until=NULL,
             last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, nextStage, verifyReworkDelta],
        )
      }
      await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
        stageId,
        stage,
        nextStage,
        outputCommit: after.value.head,
        outputDigest: sha256CanonicalJson(finalResult),
        evidenceDigest: sha256CanonicalJson(finalEvidence),
        ...(verifyReworkDelta === 0
          ? {}
          : { reworkCount: claim.task.rework_count + verifyReworkDelta }),
      })
      return 'READY'
    })
    if (!persisted.ok) return persisted
    if (typeof persisted.value !== 'string') {
      return failStage(
        claim,
        stageId,
        persisted.value.code,
        stageUsage,
        true,
        persisted.value.detail,
      )
    }
    if (persisted.value === 'CONTINUE_VERIFY_REVIEW') {
      const updatedTask = await getManagedTicket(claim.task.id)
      const nextClaim: ManagedTicketClaim = updatedTask.ok
        ? { ...claim, task: updatedTask.value }
        : {
            ...claim,
            task: {
              ...claim.task,
              current_stage: 'verify',
              rework_count: claim.task.rework_count + verifyReworkDelta,
            },
          }
      return runAutonomousVerifyReviewLandCycle({
        worker,
        claim: nextClaim,
        ticketPackage,
        toolPolicy: loaded.value.toolPolicy,
        verification,
        verificationDigest,
        configuredVerification,
        repoBinding,
        repoCommitPolicy,
        elevatedSnapshot: elevatedReviewSnapshotFromHandoff(nextClaim.task.handoff),
        inputCommit: after.value.head,
      })
    }
    if (persisted.value === 'CONTINUE_LAND') {
      const updatedTask = await getManagedTicket(claim.task.id)
      const nextClaim: ManagedTicketClaim = updatedTask.ok
        ? { ...claim, task: updatedTask.value }
        : { ...claim, task: { ...claim.task, current_stage: 'land' } }
      return runDeterministicLandStage({
        claim: nextClaim,
        ticketPackage,
        repoBinding,
        repoCommitPolicy,
        workflowNode,
        verificationDigest,
        configuredVerification,
        checks,
        remoteChecks,
        inputCommit: after.value.head,
        elevatedSnapshot: elevatedReviewSnapshotFromHandoff(nextClaim.task.handoff),
      })
    }
    return ok({ taskId: claim.task.id, status: persisted.value, stage })
  } catch (error) {
    const failure = errorFrom(error, 'WORKSPACE_ERROR', '未能保存阶段结果')
    return failStage(
      claim,
      stageId,
      failure.kind === 'STALE_EVIDENCE' ? failure.kind : 'PERSISTENCE_ERROR',
      stageUsage,
      true,
      failure.detail,
    )
  }
}
