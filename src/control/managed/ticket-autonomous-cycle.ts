import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageInput,
  ManagedTicketStageName,
  ManagedTicketStageRecord,
} from '../../contracts/managed.js'
import type {
  ProjectCheck,
  ProjectCheckResult,
  ProjectVerificationBinding,
} from '../../contracts/project-verification.js'
import { DETERMINISTIC_STAGE_ZERO_USAGE, type Usage, ZERO_USAGE } from '../../contracts/types.js'
import type { ToolPolicyDocument } from '../../execution/tool-policy.js'
import { asRole } from '../../fact/db.js'
import type { JstackTicketPackage, ManagedTicketStageResult } from '../../generated/managed.js'
import { canonicalJson, sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import type { RepoCommitPolicy } from '../../shared/commit-policy.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../../shared/managed-limits.js'
import {
  applicableProjectChecks,
  coversLocalProjectChecks,
} from '../../shared/project-verification.js'
import type { RepoElevatedReviewPolicy } from '../../shared/redline-policy.js'
import { verifyProjectCommit } from '../project-verification.js'
import type { RecoveryBinding } from '../recovery-policy.js'
import { selectRecovery } from '../recovery-policy.js'
import type { RepoActionBinding } from './action-store.js'
import {
  buildCanonicalExecutionIdentity,
  buildManagedExecutionBinding,
  computeCanonicalExecutionId,
  computeStagePolicyDigest,
} from './execution-identity.js'
import { effectiveRedlineBaseline } from './merge-controller.js'
import { checkHighAutonomyRootBudgetInTx, evaluateReviewReworkProgress } from './rework-progress.js'
import { buildTicketContext, humanDecisions, toolPlan } from './ticket-context.js'
import {
  failStage,
  isMustStopAction,
  isPushAndPullRequestAction,
  isVerifyEnvMissingToolsFailure,
  type ManagedTicketStageWorker,
  type ManagedTicketTickResult,
  type ManagedTicketWorker,
  openFindings,
  pauseForDecision,
  pauseTicketWithError,
  recordWorkflowStageEvidence,
  resumeAfterDecision,
  tryReuseStage,
  workflowEvidenceTarget,
} from './ticket-gates.js'
import {
  isAutonomousCyclePackage,
  stageGateDigest,
  stageHasShellCapability,
  tryRepairCosmeticStageReceipt,
  validateTicketStageResult,
} from './ticket-protocol.js'
import {
  failVerifyRunner,
  persistLandCompletionInTx,
  validateLandStageResult,
  validateVerifyStageResult,
} from './ticket-resume.js'
import {
  authorizedVerifyFailures,
  buildConflictResolutionProvenance,
  integrationConflictForTask,
  MANAGED_TICKET_REWORK_LIMIT,
  verifyCheckFailure,
  verifyRecoveryHistory,
  verifyRecoveryRemaining,
} from './ticket-rework.js'
import {
  expandManagedTicketScopeInTx,
  type WorkflowNodeReference,
  workflowNodeForTicketInTx,
} from './ticket-scope.js'
import { validateReviewStageResult } from './ticket-stage-gates.js'
import {
  assertManagedTicketStatusTransition,
  listManagedTicketStagesInTx,
  type ManagedTicketClaim,
  objectRecord,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import {
  type ActiveWriterProcessInfo,
  changedFiles,
  confirmWriterProcessExited,
  createTicketRepository,
  diffDigest,
  inspectTicketWorktree,
  isAncestor,
  resolveCommit,
  resolveSemanticCommitMessage,
  worktreeStateFingerprint,
} from './ticket-workspace.js'
import {
  buildWorkTurnHandoff,
  readWorkTurnHandoffFromHandoff,
  selectSessionRefForResume,
} from './work-turn-handoff.js'
import { findReusableWorkflowEvidence, invalidateNodeEvidence } from './workflow-store.js'

const NON_SYNTHESIZABLE_RECEIPT_STATUSES = new Set(['blocked', 'must_stop', 'rework'])

function extractCommitHeadline(message: string): string {
  const first =
    message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '更新实现代码'
  return (
    first
      .replace(/\b[a-f0-9]{7,40}\b/gi, '')
      .trim()
      .slice(0, 140) || '完成自主实现轮次'
  )
}

function rawOutputSignalsPauseOrDecision(rawOutput: unknown): boolean {
  if (typeof rawOutput !== 'object' || rawOutput === null || Array.isArray(rawOutput)) {
    return false
  }
  const rec = rawOutput as Record<string, unknown>
  if (typeof rec.status === 'string' && NON_SYNTHESIZABLE_RECEIPT_STATUSES.has(rec.status)) {
    return true
  }
  if (rec.decision !== undefined && rec.decision !== null) return true
  if (rec.requested_action !== undefined && rec.requested_action !== null) return true
  return false
}

/**
 * 协议 2.0 `optional_on_clean_commit` 容错收据结算：
 * 当作者工作轮次进程已确认退出、工作区干净且产生了新的后代 Git 提交，
 * 且原始输出未表达 `blocked` / `must_stop` / `decision` / `requested_action` 时，
 * 允许按 Git 权威提交事实合成 `execute` 完成收据并继续进入全部硬门禁（scope / commit_policy / test_weakening / verify / review）。
 */
export async function trySynthesizeCleanCommitExecuteReceipt(input: {
  readonly claim: ManagedTicketClaim
  readonly ticketPackage: JstackTicketPackage
  readonly inputCommit: string
  readonly observedWriter: ActiveWriterProcessInfo | null
  readonly aborted: boolean
  readonly outcomeErrorKind?: string
  readonly rawOutput?: unknown
}): Promise<{
  readonly result: ManagedTicketStageResult
  readonly repairs: readonly string[]
} | null> {
  const {
    claim,
    ticketPackage,
    inputCommit,
    observedWriter,
    aborted,
    outcomeErrorKind,
    rawOutput,
  } = input
  if (!isAutonomousCyclePackage(ticketPackage)) return null
  if (ticketPackage.obligations?.author_turn.receipt_policy !== 'optional_on_clean_commit') {
    return null
  }
  if (aborted) return null
  if (
    outcomeErrorKind !== undefined &&
    outcomeErrorKind !== 'PROTOCOL_ERROR' &&
    outcomeErrorKind !== 'SCHEMA_VIOLATION'
  ) {
    return null
  }
  if (rawOutputSignalsPauseOrDecision(rawOutput)) return null

  const settledWriter =
    observedWriter === null ? null : { ...observedWriter, exited_confirmed: false }
  if ((await confirmWriterProcessExited(settledWriter)) !== 'confirmed_exited') {
    return null
  }
  const after = await inspectTicketWorktree(claim.task.worktree_path)
  if (!after.ok || !after.value.clean || after.value.head === inputCommit) {
    return null
  }
  if (!(await isAncestor(claim.task.worktree_path, inputCommit, after.value.head))) {
    return null
  }
  const commitMessage =
    (await resolveSemanticCommitMessage(claim.task.worktree_path, after.value.head, claim.task)) ??
    claim.task.ticket_title
  const headline = extractCommitHeadline(commitMessage)
  return {
    result: {
      schema_version: '1.0',
      stage: 'execute',
      status: 'completed',
      claim: `按工作区干净提交结算自主实现意图（${headline}）`,
      summary: `协议 2.0 optional_on_clean_commit：工作树干净且存在有效新提交，按 Git 提交事实结算收据。提交说明：${commitMessage.slice(0, 600)}`,
      commit: after.value.head,
      worktree_head: after.value.head,
    },
    repairs: ['optional_on_clean_commit:synthesized_from_git_head'],
  }
}

async function hasValidStageEvidenceForCommit(input: {
  readonly worktreePath: string
  readonly handoff: unknown
  readonly previous: readonly ManagedTicketStageRecord[]
  readonly workflowNode: WorkflowNodeReference | null
  readonly stage: 'verify' | 'review'
  readonly stageDefinition: JstackTicketPackage['stages'][number]
  readonly inputCommit: string
  readonly diffDigestValue: string
  readonly packageDigest: string
  readonly policyDigest: string
  readonly configuredVerification: boolean
  readonly verificationDigest: string | undefined
  readonly checks: readonly ProjectCheck[]
  readonly remoteChecks: readonly string[]
}): Promise<boolean> {
  const {
    worktreePath,
    handoff,
    previous,
    workflowNode,
    stage,
    stageDefinition,
    inputCommit,
    diffDigestValue,
    packageDigest,
    policyDigest,
    configuredVerification,
    verificationDigest,
    checks,
    remoteChecks,
  } = input
  const gateDigest = stageGateDigest(stageDefinition)
  const latest = previous.filter((record) => record.stage === stage).at(-1)
  if (
    latest === undefined ||
    !['SUCCEEDED', 'REUSED'].includes(latest.status) ||
    latest.package_digest !== packageDigest ||
    latest.input_commit !== inputCommit ||
    latest.output_commit !== inputCommit ||
    latest.gate_digest !== gateDigest ||
    latest.evidence_digest === null ||
    latest.evidence_digest !== sha256CanonicalJson(latest.evidence)
  ) {
    return false
  }
  if (stage === 'verify' && configuredVerification) {
    const git = objectRecord(objectRecord(latest.evidence)?.git)
    const proof = objectRecord(objectRecord(latest.evidence)?.project_verification)
    if (
      git?.output_commit !== inputCommit ||
      proof === null ||
      proof.contract_digest !== verificationDigest ||
      proof.status !== 'executed' ||
      !coversLocalProjectChecks(checks, proof.local) ||
      proof.local.some((check) => check.exit_code !== 0) ||
      canonicalJson(proof.remote ?? null) !== canonicalJson(remoteChecks) ||
      canonicalJson(proof.required_check_ids ?? null) !==
        canonicalJson(checks.map((check) => check.id))
    ) {
      return false
    }
  }
  if (workflowNode !== null && integrationConflictForTask(handoff) !== null) {
    const syncObj = objectRecord(objectRecord(handoff)?.merge_sync)
    const syncedBase = typeof syncObj?.base_sha === 'string' ? syncObj.base_sha : undefined
    const expectedAnchor = syncedBase ?? workflowNode.workflow_baseline_commit
    if (
      expectedAnchor !== undefined &&
      !(await isAncestor(worktreePath, expectedAnchor, inputCommit))
    ) {
      return false
    }
    const provenance = objectRecord(objectRecord(latest.evidence)?.conflict_resolution_provenance)
    if (
      (workflowNode.workflow_baseline_commit !== undefined &&
        typeof provenance?.workflow_baseline_commit === 'string' &&
        provenance.workflow_baseline_commit !== workflowNode.workflow_baseline_commit) ||
      (syncedBase !== undefined && provenance?.synced_base_commit !== syncedBase)
    ) {
      return false
    }
  }
  if (workflowNode === null) return true
  const nodeBinding = sha256CanonicalJson({
    ticket_id: workflowNode.ticket_id,
    scope_paths: workflowNode.scope_paths,
    acceptance: workflowNode.acceptance,
  })
  const target = workflowEvidenceTarget({
    stage,
    nodeBinding,
    stageDigest: gateDigest,
    inputCommit,
    diffDigest: diffDigestValue,
    branch: '',
    packageDigest,
    policyDigest,
  })
  const existing = await asRole('keel_control', (c) =>
    findReusableWorkflowEvidence(c, workflowNode.workflow_id, stage, target),
  )
  return existing !== null && existing.evidence_digest === latest.evidence_digest
}

/**
 * 协议 2.0 确定性控制面 `land` 落库：
 * 零 LLM 会话开销，严格核验 `verify` + `review` 客观证据、工作树干净度、`ai/*` 分支与仓库绑定后直接落库。
 */
export async function runDeterministicLandStage(input: {
  readonly claim: ManagedTicketClaim
  readonly ticketPackage: JstackTicketPackage
  readonly repoBinding: RepoActionBinding | null
  readonly repoCommitPolicy: RepoCommitPolicy
  readonly workflowNode: WorkflowNodeReference | null
  readonly verificationDigest: string | undefined
  readonly configuredVerification: boolean
  readonly checks: readonly ProjectCheck[]
  readonly remoteChecks: readonly string[]
  readonly inputCommit: string
  readonly elevatedSnapshot: RepoElevatedReviewPolicy
}): Promise<Result<ManagedTicketTickResult | null>> {
  const {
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
  } = input
  const landDefinition = ticketPackage.stages.find((entry) => entry.stage === 'land')
  if (landDefinition === undefined) {
    return pauseTicketWithError(claim, 'PROTOCOL_ERROR', '固定包缺少阶段 land')
  }
  const verifyDefinition = ticketPackage.stages.find((entry) => entry.stage === 'verify')
  const reviewDefinition = ticketPackage.stages.find((entry) => entry.stage === 'review')
  if (verifyDefinition === undefined || reviewDefinition === undefined) {
    return pauseTicketWithError(claim, 'PROTOCOL_ERROR', '固定包缺少 verify 或 review 阶段定义')
  }
  const after = await inspectTicketWorktree(claim.task.worktree_path)
  if (!after.ok) return pauseTicketWithError(claim, 'WORKSPACE_ERROR', after.error.detail)
  if (!after.value.clean) {
    return pauseTicketWithError(
      claim,
      'WORKTREE_DIRTY',
      'deterministic land 前工作树存在未提交改动',
    )
  }
  if (after.value.head !== inputCommit) {
    return pauseTicketWithError(
      claim,
      'WORKTREE_DRIFT',
      `worktree HEAD ${after.value.head} 与绑定输入 ${inputCommit} 不一致`,
    )
  }
  const changedDiff = await diffDigest(
    claim.task.worktree_path,
    claim.task.baseline_commit,
    after.value.head,
  )
  if (!changedDiff.ok) {
    return pauseTicketWithError(claim, 'WORKSPACE_ERROR', changedDiff.error.detail)
  }
  const previous = await asRole('keel_control', (c) =>
    listManagedTicketStagesInTx(c, claim.task.id),
  )
  const verifyPolicyDigest = computeStagePolicyDigest({
    stageDefinition: verifyDefinition,
    toolPolicyDigest: ticketPackage.tool_policy?.content_digest ?? null,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding?.protected_paths ?? null,
    autonomyPreset: repoBinding?.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })
  const reviewPolicyDigest = computeStagePolicyDigest({
    stageDefinition: reviewDefinition,
    toolPolicyDigest: ticketPackage.tool_policy?.content_digest ?? null,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding?.protected_paths ?? null,
    autonomyPreset: repoBinding?.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })
  const hasVerify = await hasValidStageEvidenceForCommit({
    worktreePath: claim.task.worktree_path,
    handoff: claim.task.handoff,
    previous,
    workflowNode,
    stage: 'verify',
    stageDefinition: verifyDefinition,
    inputCommit,
    diffDigestValue: changedDiff.value,
    packageDigest: claim.task.package_digest,
    policyDigest: verifyPolicyDigest,
    configuredVerification,
    verificationDigest,
    checks,
    remoteChecks,
  })
  if (!hasVerify) {
    return pauseTicketWithError(
      claim,
      'STALE_EVIDENCE',
      'deterministic land 缺少当前提交的可信 verify 证据',
    )
  }
  const hasReview = await hasValidStageEvidenceForCommit({
    worktreePath: claim.task.worktree_path,
    handoff: claim.task.handoff,
    previous,
    workflowNode,
    stage: 'review',
    stageDefinition: reviewDefinition,
    inputCommit,
    diffDigestValue: changedDiff.value,
    packageDigest: claim.task.package_digest,
    policyDigest: reviewPolicyDigest,
    configuredVerification,
    verificationDigest,
    checks,
    remoteChecks,
  })
  if (!hasReview) {
    return pauseTicketWithError(
      claim,
      'STALE_EVIDENCE',
      'deterministic land 缺少当前提交的可信 review 证据',
    )
  }
  if (repoBinding === null) {
    return pauseTicketWithError(claim, 'WORKSPACE_ERROR', '缺少仓库绑定配置，无法完成 land')
  }

  const stageId = randomUUID()
  const gateDigest = stageGateDigest(landDefinition)
  const policyDigest = computeStagePolicyDigest({
    stageDefinition: landDefinition,
    toolPolicyDigest: ticketPackage.tool_policy?.content_digest ?? null,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding.protected_paths ?? null,
    autonomyPreset: repoBinding.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })
  const inputDigest = sha256CanonicalJson({
    package_digest: claim.task.package_digest,
    policy_digest: policyDigest,
    stage: 'land',
    baseline_commit: claim.task.baseline_commit,
    input_commit: inputCommit,
    attempt: claim.attempt,
    deterministic_control: true,
    previous: previous.map((record) => ({
      stage: record.stage,
      attempt: record.attempt,
      status: record.status,
      output_digest: record.output_digest,
    })),
  })
  const executionId = computeCanonicalExecutionId({
    workflowId: workflowNode?.workflow_id ?? null,
    ticketId: claim.task.ticket_id,
    taskId: claim.task.id,
    stage: 'land',
    stageId,
    attempt: claim.attempt,
    controlGeneration: Number(claim.task.control_generation),
    leaseToken: claim.token,
    packageDigest: claim.task.package_digest,
    policyDigest,
    inputCommit,
    harnessId: 'keel-control',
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
  const finalResult: ManagedTicketStageResult = {
    schema_version: '1.0',
    stage: 'land',
    status: 'completed',
    claim: '控制面基于已核实的独立验证与独立评审证据确定性落库交付意图',
    summary: `协议 2.0 deterministic_control：跳过 land LLM 会话，直接为分支 ${after.value.branch} 提交受控交付意图。`,
    worktree_head: inputCommit,
    land: {
      branch: after.value.branch,
      commit: inputCommit,
      action_intent: {
        kind: 'push_and_pr',
        remote: 'origin',
        pr_title: claim.task.ticket_title,
        pr_body: 'deterministic control settlement',
      },
    },
  }
  const finalEvidence: Record<string, unknown> = {
    execution_identity: buildCanonicalExecutionIdentity({
      binding: executionBinding,
      stage: 'land',
      baselineCommit: claim.task.baseline_commit,
      inputCommit,
      fallbackHarnessId: 'keel-control',
    }),
    git: {
      baseline_commit: claim.task.baseline_commit,
      input_commit: inputCommit,
      output_commit: after.value.head,
      branch: after.value.branch,
      clean: after.value.clean,
      diff_digest: changedDiff.value,
    },
    checks: [],
    review: null,
    land: finalResult.land,
    deterministic_control_settlement: true,
  }

  const started = await withManagedTicketClaim(claim, async (c) => {
    await c.query(
      `UPDATE managed_ticket_task SET current_stage='land',updated_at=now() WHERE id=$1`,
      [claim.task.id],
    )
    await c.query(
      `INSERT INTO managed_ticket_stage(
        id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,gate_digest
      ) VALUES($1,$2,'land',$3,'RUNNING',$4,$5,$6,$7,$8)`,
      [
        stageId,
        claim.task.id,
        claim.attempt,
        claim.task.package_digest,
        claim.task.baseline_commit,
        inputCommit,
        inputDigest,
        gateDigest,
      ],
    )
    await ticketEvent(c, claim.task.id, 'ManagedTicketStageStarted', {
      stageId,
      stage: 'land',
      attempt: claim.attempt,
      executionId,
      controlGeneration: Number(claim.task.control_generation),
      policyDigest,
      packageDigest: claim.task.package_digest,
      inputCommit,
      inputDigest,
      deterministicControl: true,
    })
  })
  if (!started.ok) return started

  const landGate = await validateLandStageResult({
    claim,
    stageId,
    stageUsage: DETERMINISTIC_STAGE_ZERO_USAGE,
    finalResult,
    after: after.value,
    inputCommit,
    repoBinding,
  })
  if (!landGate.ok) return landGate
  if (landGate.value !== null) return ok(landGate.value)

  try {
    const persisted = await withManagedTicketClaim(claim, async (c) => {
      await c.query(
        `UPDATE managed_ticket_stage SET status='SUCCEEDED',output_commit=$2,output_digest=$3,
           evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,usage=$7::jsonb,error=NULL,
           ended_at=now()
         WHERE id=$1`,
        [
          stageId,
          after.value.head,
          sha256CanonicalJson(finalResult),
          sha256CanonicalJson(finalEvidence),
          JSON.stringify(finalResult),
          JSON.stringify(finalEvidence),
          JSON.stringify(DETERMINISTIC_STAGE_ZERO_USAGE),
        ],
      )
      await recordWorkflowStageEvidence(
        c,
        workflowNode,
        'land',
        landDefinition,
        after.value.head,
        changedDiff.value,
        after.value.branch,
        finalResult,
        finalEvidence,
        claim.task.package_digest,
        policyDigest,
      )
      return persistLandCompletionInTx(c, {
        claim,
        stageId,
        finalResult,
        ticketPackage,
        repoBinding,
        workflowNode,
        head: after.value.head,
        changedDiffDigest: changedDiff.value,
        remoteChecks,
      })
    })
    if (!persisted.ok) return persisted
    return ok({ taskId: claim.task.id, status: persisted.value, stage: 'land' })
  } catch (error) {
    return failStage(
      claim,
      stageId,
      'PERSISTENCE_ERROR',
      ZERO_USAGE,
      true,
      error instanceof Error ? error.message : String(error),
    )
  }
}

interface PreparedParallelBranch {
  readonly stage: 'verify' | 'review'
  readonly stageId: string
  readonly stageDefinition: JstackTicketPackage['stages'][number]
  readonly stageWorker: ManagedTicketStageWorker
  readonly policyDigest: string
  readonly inputDigest: string
  readonly gateDigest: string
  readonly executionId: string
  readonly executionBinding: NonNullable<ManagedTicketStageInput['execution']>
  readonly plan: Awaited<ReturnType<typeof toolPlan>> extends Result<infer T> ? T : never
  readonly contextId: string
  readonly stageInput: ManagedTicketStageInput
}

async function closeSupersededRunningStage(
  claim: ManagedTicketClaim,
  stageId: string,
  reason: string,
  usage: Usage = DETERMINISTIC_STAGE_ZERO_USAGE,
): Promise<void> {
  await withManagedTicketClaim(claim, async (c) => {
    await c.query(
      `UPDATE managed_ticket_stage
       SET status='FAILED',usage=$2::jsonb,error=$3,ended_at=now()
       WHERE id=$1 AND status='RUNNING'`,
      [stageId, JSON.stringify(usage), reason],
    )
  }).catch(() => undefined)
}

/**
 * 协议 2.0 单租约连续推进：
 * 在同一 `claim` / `attempt` 内并发运行独立 `verify`（隔离检出）与独立 `review`（只读新鲜上下文），
 * 合并失败返工反馈；若双门禁同时通过，紧接执行零 LLM 的 `runDeterministicLandStage`。
 */
export async function runAutonomousVerifyReviewLandCycle(input: {
  readonly worker: ManagedTicketWorker
  readonly claim: ManagedTicketClaim
  readonly ticketPackage: JstackTicketPackage
  readonly toolPolicy: ToolPolicyDocument | null
  readonly verification: ProjectVerificationBinding | null
  readonly verificationDigest: string | undefined
  readonly configuredVerification: boolean
  readonly repoBinding: RepoActionBinding | null
  readonly repoCommitPolicy: RepoCommitPolicy
  readonly elevatedSnapshot: RepoElevatedReviewPolicy
  readonly inputCommit: string
  readonly diagnosticProfileOverride?: string
}): Promise<Result<ManagedTicketTickResult | null>> {
  const {
    worker,
    claim,
    ticketPackage,
    toolPolicy,
    verification,
    verificationDigest,
    configuredVerification,
    repoBinding,
    repoCommitPolicy,
    elevatedSnapshot,
    inputCommit,
    diagnosticProfileOverride,
  } = input
  const verifyDefinition = ticketPackage.stages.find((entry) => entry.stage === 'verify')
  const reviewDefinition = ticketPackage.stages.find((entry) => entry.stage === 'review')
  if (verifyDefinition === undefined || reviewDefinition === undefined) {
    return pauseTicketWithError(claim, 'PROTOCOL_ERROR', '固定包缺少 verify 或 review 阶段定义')
  }

  const workflowNode = await asRole('keel_control', (c) =>
    workflowNodeForTicketInTx(c, claim.task.id),
  )
  let checks: readonly ProjectCheck[] = []
  let paths: readonly string[] = workflowNode?.scope_paths ?? ['.']
  if (verification !== null) {
    const diffBase = await effectiveRedlineBaseline(
      claim.task.worktree_path,
      claim.task,
      inputCommit,
    )
    const files = await changedFiles(claim.task.worktree_path, diffBase, inputCommit)
    if (!files.ok) return pauseTicketWithError(claim, files.error.kind, files.error.detail)
    paths = files.value
    const applicable = applicableProjectChecks(verification, paths)
    if (!applicable.ok) {
      return pauseTicketWithError(claim, 'VERIFICATION_EVIDENCE_MISSING', applicable.error.detail)
    }
    checks = applicable.value
  }
  const remoteChecks = checks.flatMap((check) => (check.kind === 'remote' ? [check.name] : []))
  if (remoteChecks.length > 0 && ticketPackage.completion_target === 'branch_ready') {
    return pauseTicketWithError(
      claim,
      'VERIFICATION_EVIDENCE_MISSING',
      '项目声明远端必要检查，完成目标必须为 pr_ready',
    )
  }

  const worktree = await inspectTicketWorktree(claim.task.worktree_path)
  if (!worktree.ok) return pauseTicketWithError(claim, 'WORKSPACE_ERROR', worktree.error.detail)
  if (!worktree.value.clean || worktree.value.head !== inputCommit) {
    return pauseTicketWithError(
      claim,
      !worktree.value.clean ? 'WORKTREE_DIRTY' : 'WORKTREE_DRIFT',
      !worktree.value.clean
        ? '并发 verify/review 启动前工作区必须干净'
        : `worktree HEAD ${worktree.value.head} 与绑定输入 ${inputCommit} 不一致`,
    )
  }
  const changedDiff = await diffDigest(
    claim.task.worktree_path,
    claim.task.baseline_commit,
    inputCommit,
  )
  if (!changedDiff.ok) {
    return pauseTicketWithError(claim, 'WORKSPACE_ERROR', changedDiff.error.detail)
  }

  const previous = await asRole('keel_control', (c) =>
    listManagedTicketStagesInTx(c, claim.task.id),
  )
  const verifyPolicyDigest = computeStagePolicyDigest({
    stageDefinition: verifyDefinition,
    toolPolicyDigest: ticketPackage.tool_policy?.content_digest ?? null,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding?.protected_paths ?? null,
    autonomyPreset: repoBinding?.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })
  const reviewPolicyDigest = computeStagePolicyDigest({
    stageDefinition: reviewDefinition,
    toolPolicyDigest: ticketPackage.tool_policy?.content_digest ?? null,
    verificationDigest: verificationDigest ?? null,
    repoCommitPolicy,
    protectedPaths: repoBinding?.protected_paths ?? null,
    autonomyPreset: repoBinding?.autonomy_preset ?? null,
    elevatedReview: elevatedSnapshot,
  })

  const buildStageInputDigest = (stageName: 'verify' | 'review', policyDigest: string): string =>
    sha256CanonicalJson({
      package_digest: claim.task.package_digest,
      policy_digest: policyDigest,
      stage: stageName,
      baseline_commit: claim.task.baseline_commit,
      input_commit: inputCommit,
      attempt: claim.attempt,
      timeout_recovery: null,
      ...(stageName === 'review' && elevatedSnapshot.mode === 'on'
        ? { elevated_review_snapshot: elevatedSnapshot }
        : {}),
      previous: previous.map((record) => ({
        stage: record.stage,
        attempt: record.attempt,
        status: record.status,
        output_digest: record.output_digest,
      })),
    })

  let verifySatisfied = await hasValidStageEvidenceForCommit({
    worktreePath: claim.task.worktree_path,
    handoff: claim.task.handoff,
    previous,
    workflowNode,
    stage: 'verify',
    stageDefinition: verifyDefinition,
    inputCommit,
    diffDigestValue: changedDiff.value,
    packageDigest: claim.task.package_digest,
    policyDigest: verifyPolicyDigest,
    configuredVerification,
    verificationDigest,
    checks,
    remoteChecks,
  })
  if (!verifySatisfied && verifyDefinition.provider !== 'flow:verify') {
    const reusedVerify = await tryReuseStage(
      claim,
      workflowNode,
      randomUUID(),
      'verify',
      verifyDefinition,
      inputCommit,
      buildStageInputDigest('verify', verifyPolicyDigest),
      claim.task.package_digest,
      verifyPolicyDigest,
      { keepClaimRunning: true },
    )
    if (!reusedVerify.ok) return reusedVerify
    verifySatisfied = reusedVerify.value
  }

  let reviewSatisfied = await hasValidStageEvidenceForCommit({
    worktreePath: claim.task.worktree_path,
    handoff: claim.task.handoff,
    previous,
    workflowNode,
    stage: 'review',
    stageDefinition: reviewDefinition,
    inputCommit,
    diffDigestValue: changedDiff.value,
    packageDigest: claim.task.package_digest,
    policyDigest: reviewPolicyDigest,
    configuredVerification,
    verificationDigest,
    checks,
    remoteChecks,
  })
  if (!reviewSatisfied && elevatedSnapshot.mode !== 'on') {
    const reusedReview = await tryReuseStage(
      claim,
      workflowNode,
      randomUUID(),
      'review',
      reviewDefinition,
      inputCommit,
      buildStageInputDigest('review', reviewPolicyDigest),
      claim.task.package_digest,
      reviewPolicyDigest,
      { keepClaimRunning: true },
    )
    if (!reusedReview.ok) return reusedReview
    reviewSatisfied = reusedReview.value
  }

  if (verifySatisfied && reviewSatisfied) {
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

  const sharedAbort = new AbortController()
  const decisions = await asRole('keel_control', (c) => humanDecisions(c, claim.task.id))
  const reworkNotes = previous
    .filter((record) => record.status === 'REWORK')
    .flatMap((record) => openFindings(record.result))

  // 高自治下，旧返工计数不能拒绝新发现；已处理过的相同意见与 diff 回滚仍走防循环阻断。
  const highAutonomy = repoBinding?.autonomy_preset === 'high_autonomy'
  const mayRework = (result: unknown, currentDiffDigest: string) => {
    if (!highAutonomy) return claim.task.rework_count < MANAGED_TICKET_REWORK_LIMIT
    const verdict = evaluateReviewReworkProgress({
      previousStages: previous,
      currentDiffDigest,
      result,
    })
    if (verdict.reason === 'diff_oscillation') return false
    return claim.task.rework_count < MANAGED_TICKET_REWORK_LIMIT || verdict.progressed
  }

  const prepareBranch = async (
    stageName: 'verify' | 'review',
    stageDefinition: JstackTicketPackage['stages'][number],
    policyDigest: string,
  ): Promise<Result<PreparedParallelBranch>> => {
    const stageWorker = worker.selectStage?.(stageName) ?? worker
    const planRes = toolPlan(toolPolicy, stageDefinition, stageWorker)
    if (!planRes.ok) return planRes
    const stageId = randomUUID()
    const inputDigest = buildStageInputDigest(stageName, policyDigest)
    const gateDigest = stageGateDigest(stageDefinition)
    const executionId = computeCanonicalExecutionId({
      workflowId: workflowNode?.workflow_id ?? null,
      ticketId: claim.task.ticket_id,
      taskId: claim.task.id,
      stage: stageName,
      stageId,
      attempt: claim.attempt,
      controlGeneration: Number(claim.task.control_generation),
      leaseToken: claim.token,
      packageDigest: claim.task.package_digest,
      policyDigest,
      inputCommit,
      harnessId: planRes.value.harness,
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
        stageName,
        inputCommit,
        planRes.value,
        null,
        null,
        verification,
        paths,
        undefined,
        repoCommitPolicy,
        null,
        {
          branch: worktree.value.branch,
          head: worktree.value.head,
          clean: worktree.value.clean,
        },
      ),
    )
    if (context.total_tokens > 60000) {
      return {
        ok: false,
        error: makeError('CONTEXT_BUDGET_EXCEEDED', `${stageName} 阶段上下文超预算`),
      }
    }
    const resumeSessionRef =
      stageName === 'review'
        ? selectSessionRefForResume({
            handoff: claim.task.handoff,
            stage: 'review',
            role: planRes.value.role,
            worktreePath: claim.task.worktree_path,
            inputCommit,
            harnessId: stageWorker.harness,
          })
        : undefined
    const stageInput: ManagedTicketStageInput = {
      signal: sharedAbort.signal,
      attempt_id: stageId,
      task_id: claim.task.id,
      repo_id: claim.task.repo_id,
      stage: stageName,
      context,
      workspace_path: claim.task.worktree_path,
      package: ticketPackage,
      stage_definition: stageDefinition,
      tool_plan: planRes.value,
      baseline_commit: claim.task.baseline_commit,
      input_commit: inputCommit,
      rework_notes: reworkNotes,
      human_decisions: decisions,
      ...(diagnosticProfileOverride === undefined
        ? {}
        : { model_profile_override: diagnosticProfileOverride }),
      ...(resumeSessionRef === undefined ? {} : { resume_session_ref: resumeSessionRef }),
      execution: executionBinding,
    }
    return ok({
      stage: stageName,
      stageId,
      stageDefinition,
      stageWorker,
      policyDigest,
      inputDigest,
      gateDigest,
      executionId,
      executionBinding,
      plan: planRes.value,
      contextId: context.context_id,
      stageInput,
    })
  }

  let verifyBranch: PreparedParallelBranch | null = null
  if (!verifySatisfied) {
    const prep = await prepareBranch('verify', verifyDefinition, verifyPolicyDigest)
    if (!prep.ok) {
      return pauseTicketWithError(
        claim,
        prep.error.kind === 'CAPABILITY_UNSUPPORTED' ? 'TOOL_PROFILE_MISSING' : prep.error.kind,
        prep.error.detail,
      )
    }
    verifyBranch = prep.value
  }

  let reviewBranch: PreparedParallelBranch | null = null
  if (!reviewSatisfied) {
    const prep = await prepareBranch('review', reviewDefinition, reviewPolicyDigest)
    if (!prep.ok) {
      return pauseTicketWithError(
        claim,
        prep.error.kind === 'CAPABILITY_UNSUPPORTED' ? 'TOOL_PROFILE_MISSING' : prep.error.kind,
        prep.error.detail,
      )
    }
    reviewBranch = prep.value
  }

  const activeBranches = [verifyBranch, reviewBranch].filter(
    (b): b is PreparedParallelBranch => b !== null,
  )
  const started = await withManagedTicketClaim(claim, async (c) => {
    const leadStage: ManagedTicketStageName = verifyBranch !== null ? 'verify' : 'review'
    await c.query(`UPDATE managed_ticket_task SET current_stage=$2,updated_at=now() WHERE id=$1`, [
      claim.task.id,
      leadStage,
    ])
    for (const branch of activeBranches) {
      await c.query(
        `INSERT INTO managed_ticket_stage(
          id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,gate_digest
        ) VALUES($1,$2,$3,$4,'RUNNING',$5,$6,$7,$8,$9)`,
        [
          branch.stageId,
          claim.task.id,
          branch.stage,
          claim.attempt,
          claim.task.package_digest,
          claim.task.baseline_commit,
          inputCommit,
          branch.inputDigest,
          branch.gateDigest,
        ],
      )
      await ticketEvent(c, claim.task.id, 'ManagedTicketStageStarted', {
        stageId: branch.stageId,
        stage: branch.stage,
        attempt: claim.attempt,
        executionId: branch.executionId,
        controlGeneration: Number(claim.task.control_generation),
        policyDigest: branch.policyDigest,
        packageDigest: claim.task.package_digest,
        inputCommit,
        inputDigest: branch.inputDigest,
        contextId: branch.contextId,
        toolPlan: branch.plan,
        parallelAutonomousGate: activeBranches.length > 1,
      })
    }
  })
  if (!started.ok) return started

  const verifyBinding: RecoveryBinding = {
    commit: inputCommit,
    packageDigest: claim.task.package_digest,
    workspace: sha256CanonicalJson({
      path: worktree.value.path,
      branch: worktree.value.branch,
      baseline: claim.task.baseline_commit,
      gate: stageGateDigest(verifyDefinition),
    }),
  }

  let checkingControl = false
  const controlTimer = setInterval(() => {
    if (checkingControl || sharedAbort.signal.aborted) return
    checkingControl = true
    void asRole('keel_control', (c) =>
      c.query(
        `SELECT 1 FROM managed_ticket_task
         WHERE id=$1 AND status='RUNNING' AND lease_token=$2
           AND control_generation=$3 AND lease_until > now()`,
        [claim.task.id, claim.token, claim.task.control_generation],
      ),
    )
      .then((res) => {
        if (res.rowCount !== 1) sharedAbort.abort()
      })
      .catch(() => sharedAbort.abort())
      .finally(() => {
        checkingControl = false
      })
  }, 500)

  interface VerifyExecRun {
    readonly outcome: Awaited<ReturnType<ManagedTicketStageWorker['run']>>
    readonly projectResults: readonly ProjectCheckResult[] | null
    readonly permissionDeniedErrorCode?: string
    readonly permissionDeniedDetail?: string
  }

  const runVerifyExec = async (branch: PreparedParallelBranch): Promise<VerifyExecRun> => {
    const verifyTimeoutMs =
      branch.stageWorker.verifyTimeoutMs ?? worker.maxRunMs ?? MANAGED_STAGE_TIMEOUT_MS
    try {
      if (configuredVerification) {
        const localChecks = checks.filter((check) => check.kind === 'local')
        if (localChecks.length > 0 && !stageHasShellCapability(verifyDefinition, toolPolicy)) {
          return {
            outcome: {
              ok: false,
              error: makeError('PERMISSION_DENIED', 'verify 工具策略没有授予命令执行能力'),
              usage: ZERO_USAGE,
            },
            projectResults: null,
            permissionDeniedErrorCode: 'PERMISSION_DENIED',
            permissionDeniedDetail: 'verify 工具策略没有授予命令执行能力',
          }
        }
        const verified = await verifyProjectCommit(
          {
            workspace: claim.task.worktree_path,
            commit: inputCommit,
            checks: localChecks,
            signal: sharedAbort.signal,
            timeoutMs: verifyTimeoutMs,
          },
          branch.stageWorker.verifyProject,
        )
        if (!verified.ok) {
          return {
            outcome: { ok: false, error: verified.error, usage: ZERO_USAGE },
            projectResults: null,
          }
        }
        if (!coversLocalProjectChecks(checks, verified.value)) {
          return {
            outcome: {
              ok: false,
              error: makeError('PROTOCOL_ERROR', '隔离执行器结果未覆盖已绑定的全部本地检查'),
              usage: ZERO_USAGE,
            },
            projectResults: null,
            permissionDeniedErrorCode: 'VERIFICATION_EVIDENCE_MISSING',
            permissionDeniedDetail: '隔离执行器结果未覆盖已绑定的全部本地检查',
          }
        }
        const projectOutcome: ManagedTicketStageResult = {
          schema_version: '1.0',
          stage: 'verify',
          status: 'completed',
          summary: `隔离执行器已运行 ${localChecks.length} 条本地必要检查，${remoteChecks.length} 条远端检查由 PR 网关核验。`,
          worktree_head: inputCommit,
          checks: verified.value.map((check) => ({
            command: JSON.stringify(check.argv),
            exit_code: check.exit_code,
            passed: check.exit_code === 0,
            output_digest: sha256Text(check.output_excerpt),
            output_excerpt: check.output_excerpt,
          })),
        }
        return {
          outcome: {
            ok: true,
            value: { usage: DETERMINISTIC_STAGE_ZERO_USAGE, output: projectOutcome },
          },
          projectResults: verified.value,
        }
      }

      // flow:verify 与独立 review 并发运行时使用独立临时克隆检出，杜绝构建产物污染只读评审工作树。
      const tempParent = await mkdtemp(join(tmpdir(), 'keel-verify-'))
      const isolatedVerifyPath = join(tempParent, 'repo')
      try {
        await createTicketRepository(
          claim.task.worktree_path,
          isolatedVerifyPath,
          `${worktree.value.branch}-verify`,
          inputCommit,
        )
        const outcome = await branch.stageWorker.run({
          ...branch.stageInput,
          workspace_path: isolatedVerifyPath,
        })
        const isolatedAfter = await inspectTicketWorktree(isolatedVerifyPath)
        if (
          outcome.ok &&
          (!isolatedAfter.ok ||
            !isolatedAfter.value.clean ||
            isolatedAfter.value.head !== inputCommit)
        ) {
          const failureDetail = !isolatedAfter.ok
            ? isolatedAfter.error.detail
            : !isolatedAfter.value.clean
              ? 'verify 隔离工作树在检查后遗留未清理改动'
              : `verify 期间隔离工作区 HEAD（${isolatedAfter.value.head}）偏离输入提交（${inputCommit}）`
          const failureStageCode = !isolatedAfter.ok
            ? isolatedAfter.error.kind
            : !isolatedAfter.value.clean
              ? 'WORKTREE_DIRTY'
              : 'STALE_EVIDENCE'
          return {
            outcome: {
              ok: false,
              error: makeError(
                !isolatedAfter.ok
                  ? isolatedAfter.error.kind
                  : !isolatedAfter.value.clean
                    ? 'WORKSPACE_ERROR'
                    : 'STALE_EVIDENCE',
                failureDetail,
              ),
              usage: outcome.value.usage,
            },
            projectResults: null,
            permissionDeniedErrorCode: failureStageCode,
            permissionDeniedDetail: failureDetail,
          }
        }
        return { outcome, projectResults: null }
      } finally {
        await rm(tempParent, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (error) {
      return {
        outcome: {
          ok: false,
          error: makeError(
            'HARNESS_UNAVAILABLE',
            error instanceof Error ? error.message : 'verify worker 启动失败',
          ),
          usage: ZERO_USAGE,
        },
        projectResults: null,
      }
    }
  }

  const runReviewExec = async (
    branch: PreparedParallelBranch,
  ): Promise<Awaited<ReturnType<ManagedTicketStageWorker['run']>>> => {
    try {
      return await branch.stageWorker.run(branch.stageInput)
    } catch (error) {
      return {
        ok: false,
        error: makeError(
          'HARNESS_UNAVAILABLE',
          error instanceof Error ? error.message : 'review worker 启动失败',
        ),
        usage: ZERO_USAGE,
      }
    }
  }

  const preRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
  let verifyRun: VerifyExecRun | null = null
  let reviewRun: Awaited<ReturnType<ManagedTicketStageWorker['run']>> | null = null
  try {
    ;[verifyRun, reviewRun] = await Promise.all([
      verifyBranch === null ? Promise.resolve(null) : runVerifyExec(verifyBranch),
      reviewBranch === null ? Promise.resolve(null) : runReviewExec(reviewBranch),
    ])
  } finally {
    clearInterval(controlTimer)
  }

  const observedReviewUsage: Usage =
    reviewRun === null
      ? DETERMINISTIC_STAGE_ZERO_USAGE
      : reviewRun.ok
        ? reviewRun.value.usage
        : (reviewRun.usage ?? DETERMINISTIC_STAGE_ZERO_USAGE)

  const postRunFingerprint = await worktreeStateFingerprint(claim.task.worktree_path)
  const worktreeUnchangedInAttempt =
    preRunFingerprint !== null &&
    postRunFingerprint !== null &&
    preRunFingerprint === postRunFingerprint
  const after = await inspectTicketWorktree(claim.task.worktree_path)
  if (!after.ok || !after.value.clean || after.value.head !== inputCommit) {
    const errKind = !after.ok
      ? after.error.kind
      : !after.value.clean
        ? 'WORKTREE_DIRTY'
        : 'STALE_EVIDENCE'
    const errDetail = !after.ok
      ? after.error.detail
      : !after.value.clean
        ? '阶段结束后 worktree 仍有未提交改动'
        : `工作区 HEAD ${after.value.head} 偏离输入提交 ${inputCommit}`
    if (verifyBranch !== null && reviewBranch !== null) {
      await closeSupersededRunningStage(claim, reviewBranch.stageId, errKind, observedReviewUsage)
      return failStage(
        claim,
        verifyBranch.stageId,
        errKind,
        DETERMINISTIC_STAGE_ZERO_USAGE,
        true,
        errDetail,
      )
    }
    const active = verifyBranch ?? reviewBranch
    if (active !== null) {
      return failStage(claim, active.stageId, errKind, ZERO_USAGE, true, errDetail)
    }
    return pauseTicketWithError(claim, errKind, errDetail)
  }

  // 解析 review 初步结果，以便在 verify 失败时仍可保留已通过的 review 证据或合并双侧返工意见。
  const parsedReview = (() => {
    if (reviewBranch === null || reviewRun === null || !reviewRun.ok) return null
    let parsed = validateTicketStageResult(reviewRun.value.output)
    let repairs: readonly string[] | null = null
    if (!parsed.ok) {
      const repaired = tryRepairCosmeticStageReceipt(reviewRun.value.output)
      if (repaired !== null) {
        parsed = ok(repaired.repaired)
        repairs = repaired.repairs
      }
    }
    if (!parsed.ok || parsed.value.stage !== 'review') return null
    const normalized: ManagedTicketStageResult = {
      ...parsed.value,
      ...(parsed.value.checks === undefined
        ? {}
        : {
            checks: parsed.value.checks.map((check) => ({
              ...check,
              output_digest: sha256Text(check.output_excerpt),
            })),
          }),
      ...buildConflictResolutionProvenance(
        claim.task.handoff,
        workflowNode?.workflow_baseline_commit,
      ),
    }
    const evidence: Record<string, unknown> = {
      execution_identity: buildCanonicalExecutionIdentity({
        binding: reviewBranch.executionBinding,
        stage: 'review',
        baselineCommit: claim.task.baseline_commit,
        inputCommit,
        fallbackHarnessId: reviewBranch.plan.harness,
        ...(reviewRun.value.provenance === undefined
          ? {}
          : { provenance: reviewRun.value.provenance }),
      }),
      git: {
        baseline_commit: claim.task.baseline_commit,
        input_commit: inputCommit,
        output_commit: after.value.head,
        branch: after.value.branch,
        clean: after.value.clean,
        diff_digest: changedDiff.value,
      },
      checks: normalized.checks ?? [],
      review: normalized.review ?? null,
      land: null,
      ...(repairs === null ? {} : { receipt_repair: repairs }),
      ...buildConflictResolutionProvenance(
        claim.task.handoff,
        workflowNode?.workflow_baseline_commit,
      ),
    }
    return {
      result: normalized,
      usage: reviewRun.value.usage,
      evidence,
    }
  })()

  // 当 verify 发生基础设施失败或阻塞决策时，如果并发的 review 已完整通过且无需加审，先落盘 review 成功证据以便重试复用。
  const tryPersistCompletedReviewBeforeVerifyExit = async (): Promise<void> => {
    if (reviewBranch === null) return
    if (
      parsedReview !== null &&
      parsedReview.result.status === 'completed' &&
      parsedReview.result.review !== undefined &&
      parsedReview.result.requested_action === undefined &&
      elevatedSnapshot.mode !== 'on'
    ) {
      const reviewedCommit = await resolveCommit(
        claim.task.worktree_path,
        parsedReview.result.review.reviewed_commit,
      )
      const openCount = parsedReview.result.review.findings.filter(
        (f) => f.disposition === 'open',
      ).length
      if (
        reviewedCommit === after.value.head &&
        parsedReview.result.review.diff_digest === changedDiff.value &&
        openCount === 0
      ) {
        const persistedReview = await withManagedTicketClaim(claim, async (c) => {
          await c.query(
            `UPDATE managed_ticket_stage SET status='SUCCEEDED',output_commit=$2,output_digest=$3,
               evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,usage=$7::jsonb,error=NULL,
               ended_at=now()
             WHERE id=$1`,
            [
              reviewBranch.stageId,
              after.value.head,
              sha256CanonicalJson(parsedReview.result),
              sha256CanonicalJson(parsedReview.evidence),
              JSON.stringify(parsedReview.result),
              JSON.stringify(parsedReview.evidence),
              JSON.stringify(parsedReview.usage),
            ],
          )
          await recordWorkflowStageEvidence(
            c,
            workflowNode,
            'review',
            reviewDefinition,
            after.value.head,
            changedDiff.value,
            '',
            parsedReview.result,
            parsedReview.evidence,
            claim.task.package_digest,
            reviewBranch.policyDigest,
          )
        })
        if (persistedReview.ok) return
      }
    }
    await closeSupersededRunningStage(
      claim,
      reviewBranch.stageId,
      'SUPERSEDED_BY_PARALLEL_VERIFY',
      observedReviewUsage,
    )
  }

  // 第一步：结算 verify 分支（若本轮执行了 verify）
  if (verifyBranch !== null && verifyRun !== null) {
    if (verifyRun.permissionDeniedDetail !== undefined && !verifyRun.outcome.ok) {
      if (reviewBranch !== null) {
        await closeSupersededRunningStage(
          claim,
          reviewBranch.stageId,
          'SUPERSEDED_BY_VERIFY_PERMISSION',
          observedReviewUsage,
        )
      }
      return failStage(
        claim,
        verifyBranch.stageId,
        verifyRun.permissionDeniedErrorCode ?? verifyRun.outcome.error.kind,
        verifyRun.outcome.usage,
        true,
        verifyRun.permissionDeniedDetail,
      )
    }
    if (!verifyRun.outcome.ok) {
      await tryPersistCompletedReviewBeforeVerifyExit()
      const verifyProvenance = verifyRun.outcome.provenance
      return failVerifyRunner(
        claim,
        verifyBranch.stageId,
        verifyRun.outcome.error,
        verifyRun.outcome.usage,
        verifyBinding,
        [],
        {},
        {
          ...(verifyProvenance === undefined ? {} : { provenance: verifyProvenance }),
          worktreeUnchangedInAttempt,
        },
      )
    }
    let parsedVerify = validateTicketStageResult(verifyRun.outcome.value.output)
    let verifyRepairs: readonly string[] | null = null
    if (!parsedVerify.ok) {
      const repaired = tryRepairCosmeticStageReceipt(verifyRun.outcome.value.output)
      if (repaired !== null) {
        parsedVerify = ok(repaired.repaired)
        verifyRepairs = repaired.repairs
      }
    }
    if (!parsedVerify.ok) {
      await tryPersistCompletedReviewBeforeVerifyExit()
      return failVerifyRunner(
        claim,
        verifyBranch.stageId,
        parsedVerify.error,
        verifyRun.outcome.value.usage,
        verifyBinding,
        [],
      )
    }
    if (parsedVerify.value.stage !== 'verify') {
      await tryPersistCompletedReviewBeforeVerifyExit()
      return failVerifyRunner(
        claim,
        verifyBranch.stageId,
        makeError('PROTOCOL_ERROR', 'verify 返回了其他阶段的结果'),
        verifyRun.outcome.value.usage,
        verifyBinding,
        [],
      )
    }
    const verifyResult: ManagedTicketStageResult = {
      ...parsedVerify.value,
      ...(parsedVerify.value.checks === undefined
        ? {}
        : {
            checks: parsedVerify.value.checks.map((check) => ({
              ...check,
              output_digest: sha256Text(check.output_excerpt),
            })),
          }),
      ...buildConflictResolutionProvenance(
        claim.task.handoff,
        workflowNode?.workflow_baseline_commit,
      ),
    }
    const verifyUsage: Usage = verifyRun.outcome.value.usage
    const verifyEvidence: Record<string, unknown> = {
      execution_identity: buildCanonicalExecutionIdentity({
        binding: verifyBranch.executionBinding,
        stage: 'verify',
        baselineCommit: claim.task.baseline_commit,
        inputCommit,
        fallbackHarnessId: verifyBranch.plan.harness,
        ...(verifyRun.outcome.value.provenance === undefined
          ? {}
          : { provenance: verifyRun.outcome.value.provenance }),
      }),
      git: {
        baseline_commit: claim.task.baseline_commit,
        input_commit: inputCommit,
        output_commit: after.value.head,
        branch: after.value.branch,
        clean: after.value.clean,
        diff_digest: changedDiff.value,
      },
      checks: verifyResult.checks ?? [],
      review: null,
      land: null,
      ...(verifyRepairs === null ? {} : { receipt_repair: verifyRepairs }),
      ...(verifyRun.projectResults === null
        ? { project_verification: { status: 'unconfigured' } }
        : {
            project_verification: {
              status: 'executed',
              contract_digest: verificationDigest,
              required_check_ids: checks.map((check) => check.id),
              output_trust: 'untrusted',
              local: verifyRun.projectResults,
              remote: remoteChecks,
            },
          }),
      ...buildConflictResolutionProvenance(
        claim.task.handoff,
        workflowNode?.workflow_baseline_commit,
      ),
    }

    const verifyReqAction = verifyResult.requested_action?.action ?? null
    const verifyMustStop =
      verifyReqAction !== null &&
      isMustStopAction(verifyReqAction, ticketPackage.must_stop?.actions ?? [])
    const verifyNonLandPremature =
      verifyResult.status === 'completed' &&
      verifyReqAction !== null &&
      !verifyMustStop &&
      isPushAndPullRequestAction(verifyReqAction)
    if (
      verifyResult.status === 'must_stop' ||
      verifyResult.status === 'blocked' ||
      (verifyReqAction !== null && !verifyNonLandPremature)
    ) {
      await tryPersistCompletedReviewBeforeVerifyExit()
      const paused = await pauseForDecision(
        claim,
        ticketPackage,
        verifyBranch.stageId,
        verifyResult,
        verifyEvidence,
        verifyUsage,
        verifyResult.status === 'must_stop' ? 'must_stop' : 'blocked',
        verifyReqAction,
      )
      return resumeAfterDecision(worker, paused, claim.task.id)
    }

    const failedVerifyChecks = (verifyResult.checks ?? []).filter(
      (check) => !check.passed || check.exit_code !== 0,
    )
    const verificationFailed = failedVerifyChecks.length > 0

    // 双侧同时发现问题（verify 检查失败 + review 返回 rework 且含 open findings）：单轮合并回流 execute！
    const reviewForCombinedRework = parsedReview?.result.review
    const hasCombinedReviewOpenFindings =
      reviewForCombinedRework?.findings.some((f) => f.disposition === 'open') === true
    if (
      verificationFailed &&
      verifyResult.status === 'completed' &&
      after.value.head === inputCommit &&
      after.value.branch === worktree.value.branch &&
      (verifyResult.worktree_head === undefined ||
        (await resolveCommit(claim.task.worktree_path, verifyResult.worktree_head)) ===
          after.value.head) &&
      !isVerifyEnvMissingToolsFailure(failedVerifyChecks) &&
      reviewBranch !== null &&
      parsedReview !== null &&
      parsedReview.result.status === 'rework' &&
      parsedReview.result.requested_action === undefined &&
      reviewForCombinedRework !== undefined &&
      hasCombinedReviewOpenFindings &&
      (await resolveCommit(claim.task.worktree_path, reviewForCombinedRework.reviewed_commit)) ===
        after.value.head &&
      reviewForCombinedRework.diff_digest === changedDiff.value &&
      mayRework(parsedReview.result, changedDiff.value) &&
      (highAutonomy ? claim.attempt : claim.attempt + 1) < claim.task.max_attempts
    ) {
      const reviewGate = await validateReviewStageResult({
        stageWorker: reviewBranch.stageWorker,
        stageInput: reviewBranch.stageInput,
        claim,
        ticketPackage,
        stageId: reviewBranch.stageId,
        initialUsage: parsedReview.usage,
        initialResult: parsedReview.result,
        evidence: parsedReview.evidence,
        after: after.value,
        inputCommit,
        plan: reviewBranch.plan,
        recovery: null,
        verification,
        paths,
        changedDiffDigest: changedDiff.value,
        repoBinding,
        workflowNode,
        elevatedSnapshot,
        contextId: reviewBranch.contextId,
      })
      if (reviewGate.ok && reviewGate.value.tickResult === undefined) {
        const failure = verifyCheckFailure(verifyBranch.stageId, failedVerifyChecks)
        const selection = selectRecovery({
          stage: 'verify',
          binding: verifyBinding,
          failure,
          history: [],
          // 已由实际发现确认需要返工，仍受本次派发剩余额度约束。
          remaining: {
            ...verifyRecoveryRemaining(claim),
            code: claim.task.max_attempts - claim.attempt,
          },
        })
        const verifyRecovery = { binding: verifyBinding, failure, selection }
        const verifyReworkEvidence = {
          ...verifyEvidence,
          code_rework_deferred: false,
          recovery: verifyRecovery,
        }
        const combined = await withManagedTicketClaim(claim, async (c) => {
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
              verifyBranch.stageId,
              inputCommit,
              sha256CanonicalJson(verifyResult),
              sha256CanonicalJson(verifyReworkEvidence),
              JSON.stringify(verifyResult),
              JSON.stringify(verifyReworkEvidence),
              JSON.stringify(verifyUsage),
            ],
          )
          await c.query(
            `UPDATE managed_ticket_stage
             SET status='REWORK',output_commit=$2,output_digest=$3,
                 evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,
                 usage=$7::jsonb,error=NULL,ended_at=now()
             WHERE id=$1`,
            [
              reviewBranch.stageId,
              after.value.head,
              sha256CanonicalJson(reviewGate.value.finalResult),
              sha256CanonicalJson(reviewGate.value.finalEvidence),
              JSON.stringify(reviewGate.value.finalResult),
              JSON.stringify(reviewGate.value.finalEvidence),
              JSON.stringify(reviewGate.value.stageUsage),
            ],
          )
          if (workflowNode !== null) {
            await invalidateNodeEvidence(
              c,
              workflowNode.workflow_id,
              workflowNode.id,
              'combined parallel verify + review rework requested',
              ['verify', 'review', 'land'],
            )
            if (reviewGate.value.reviewScopeDelta.length > 0) {
              const expanded = await expandManagedTicketScopeInTx(
                c,
                claim.task,
                reviewGate.value.reviewScopeDelta,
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
            `UPDATE managed_ticket_task SET status='READY',current_stage='execute',rework_count=rework_count+1,
               max_attempts=CASE WHEN $2::boolean AND max_attempts >= 12 THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
               handoff=COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure',
               lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
            [claim.task.id, highAutonomy],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
            stageId: reviewBranch.stageId,
            verifyStageId: verifyBranch.stageId,
            stage: 'review',
            combinedVerifyFailure: true,
            findings: openFindings(reviewGate.value.finalResult),
            reworkCount: claim.task.rework_count + 1,
            ...(reviewGate.value.reviewScopeDelta.length === 0
              ? {}
              : { scopeDelta: reviewGate.value.reviewScopeDelta }),
          })
          return { paused: false as const }
        })
        if (!combined.ok) return combined
        if (combined.value.paused) {
          return failStage(
            claim,
            reviewBranch.stageId,
            combined.value.code,
            reviewGate.value.stageUsage,
            true,
            combined.value.detail,
          )
        }
        return ok({ taskId: claim.task.id, status: 'READY', stage: 'review' })
      }
    }

    if (
      verificationFailed ||
      (verifyRun.projectResults === null && (verifyResult.checks?.length ?? 0) === 0)
    ) {
      if (reviewBranch !== null) {
        await closeSupersededRunningStage(
          claim,
          reviewBranch.stageId,
          'SUPERSEDED_BY_VERIFY_FAILURE',
          observedReviewUsage,
        )
      }
      const authorizedVerifyStages = await asRole('keel_control', (c) =>
        authorizedVerifyFailures(c, claim.task.id),
      )
      const verifyHistory = verifyRecoveryHistory(previous, verifyBinding, authorizedVerifyStages)
      const verifyGate = await validateVerifyStageResult({
        claim,
        ticketPackage,
        stageId: verifyBranch.stageId,
        stageUsage: verifyUsage,
        result: verifyResult,
        evidence: verifyEvidence,
        after: after.value,
        worktree: worktree.value,
        inputCommit,
        projectResults: verifyRun.projectResults,
        reverifySource: undefined,
        verificationFailed,
        failedVerifyChecks,
        previous,
        binding: verifyBinding,
        verifyHistory,
        workflowNode,
        changedDiffDigest: changedDiff.value,
        repoBinding,
        stageContext: verifyBranch.stageInput.context,
      })
      if (!verifyGate.ok) return verifyGate
      if (verifyGate.value !== null) {
        return resumeAfterDecision(worker, ok(verifyGate.value), claim.task.id)
      }
    }

    const authorizedVerifyStages = await asRole('keel_control', (c) =>
      authorizedVerifyFailures(c, claim.task.id),
    )
    const verifyHistory = verifyRecoveryHistory(previous, verifyBinding, authorizedVerifyStages)
    const verifyGate = await validateVerifyStageResult({
      claim,
      ticketPackage,
      stageId: verifyBranch.stageId,
      stageUsage: verifyUsage,
      result: verifyResult,
      evidence: verifyEvidence,
      after: after.value,
      worktree: worktree.value,
      inputCommit,
      projectResults: verifyRun.projectResults,
      reverifySource: undefined,
      verificationFailed: false,
      failedVerifyChecks: [],
      previous,
      binding: verifyBinding,
      verifyHistory,
      workflowNode,
      changedDiffDigest: changedDiff.value,
      repoBinding,
      stageContext: verifyBranch.stageInput.context,
    })
    if (!verifyGate.ok) {
      if (reviewBranch !== null) {
        await closeSupersededRunningStage(
          claim,
          reviewBranch.stageId,
          'SUPERSEDED_BY_VERIFY_GATE',
          observedReviewUsage,
        )
      }
      return verifyGate
    }
    if (verifyGate.value !== null) {
      if (reviewBranch !== null) {
        await closeSupersededRunningStage(
          claim,
          reviewBranch.stageId,
          'SUPERSEDED_BY_VERIFY_GATE',
          observedReviewUsage,
        )
      }
      return resumeAfterDecision(worker, ok(verifyGate.value), claim.task.id)
    }

    const persistedVerify = await withManagedTicketClaim(claim, async (c) => {
      await c.query(
        `UPDATE managed_ticket_stage SET status='SUCCEEDED',output_commit=$2,output_digest=$3,
           evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,usage=$7::jsonb,error=NULL,
           ended_at=now()
         WHERE id=$1`,
        [
          verifyBranch.stageId,
          after.value.head,
          sha256CanonicalJson(verifyResult),
          sha256CanonicalJson(verifyEvidence),
          JSON.stringify(verifyResult),
          JSON.stringify(verifyEvidence),
          JSON.stringify(verifyUsage),
        ],
      )
      await recordWorkflowStageEvidence(
        c,
        workflowNode,
        'verify',
        verifyDefinition,
        after.value.head,
        changedDiff.value,
        '',
        verifyResult,
        verifyEvidence,
        claim.task.package_digest,
        verifyBranch.policyDigest,
      )
      await c.query(
        `UPDATE managed_ticket_task SET current_stage='review',last_error=NULL,updated_at=now() WHERE id=$1`,
        [claim.task.id],
      )
      await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
        stageId: verifyBranch.stageId,
        stage: 'verify',
        nextStage: 'review',
        outputCommit: after.value.head,
        outputDigest: sha256CanonicalJson(verifyResult),
        evidenceDigest: sha256CanonicalJson(verifyEvidence),
      })
    })
    if (!persistedVerify.ok) return persistedVerify
  }

  // 第二步：结算 review 分支（此时 verify 已通过并落库！）
  if (reviewBranch !== null && reviewRun !== null) {
    const updatedPrevious = await asRole('keel_control', (c) =>
      listManagedTicketStagesInTx(c, claim.task.id),
    )
    if (!reviewRun.ok) {
      const reviewProvenance = reviewRun.provenance
      const workTurnRecord = buildWorkTurnHandoff({
        prior: readWorkTurnHandoffFromHandoff(claim.task.handoff),
        stage: 'review',
        role: reviewBranch.plan.role,
        attempt: claim.attempt,
        worktreePath: claim.task.worktree_path,
        inputCommit,
        headCommit: after.value.head,
        clean: after.value.clean,
        effectiveDiffDigest: changedDiff.value,
        errorKind: reviewRun.error.kind,
        errorDetail: reviewRun.error.detail,
        ...(reviewProvenance === undefined ? {} : { provenance: reviewProvenance }),
      })
      if (reviewRun.error.kind === 'HARNESS_UNAVAILABLE') {
        const { failNonVerifyHarnessUnavailable } = await import('./ticket-gates.js')
        return failNonVerifyHarnessUnavailable(
          claim,
          'review',
          reviewBranch.stageId,
          inputCommit,
          updatedPrevious,
          reviewRun.usage,
          reviewRun.error.detail,
          {
            extraEvidence: { work_turn: workTurnRecord },
            ...(reviewProvenance === undefined ? {} : { provenance: reviewProvenance }),
            worktreeUnchangedInAttempt,
          },
        )
      }
      const pause =
        claim.attempt >= claim.task.max_attempts ||
        !['PROTOCOL_ERROR', 'RUN_TIMEOUT', 'RUN_TURN_LIMIT', 'RUN_STALLED'].includes(
          reviewRun.error.kind,
        )
      const repeatedFailurePatch =
        workTurnRecord.repeated_failure && !pause
          ? {
              repeated_failure: {
                stage: workTurnRecord.stage,
                failure_fingerprint: workTurnRecord.failure_fingerprint,
                failure_class: workTurnRecord.failure_class,
                consecutive_count: workTurnRecord.consecutive_same_fingerprint,
                detected_at_attempt: claim.attempt,
                detected_at_generation: Number(claim.task.control_generation),
                error_kind: reviewRun.error.kind,
                input_commit: inputCommit,
                head_commit: after.value.head,
              },
            }
          : {}
      return failStage(
        claim,
        reviewBranch.stageId,
        reviewRun.error.kind,
        reviewRun.usage,
        pause,
        reviewRun.error.detail,
        undefined,
        undefined,
        {
          extraEvidence: { work_turn: workTurnRecord },
          handoffPatch: {
            work_turn_handoff: workTurnRecord,
            ...repeatedFailurePatch,
          },
          ...('repeated_failure' in repeatedFailurePatch
            ? {}
            : { clearHandoffKeys: ['repeated_failure'] }),
        },
      )
    }
    if (parsedReview === null) {
      const rawParsed = validateTicketStageResult(reviewRun.value.output)
      const errorKind = rawParsed.ok ? 'PROTOCOL_ERROR' : 'SCHEMA_VIOLATION'
      const errorDetail = rawParsed.ok
        ? `阶段输出声明 stage=${rawParsed.value.stage}，与当前阶段 review 不一致`
        : rawParsed.error.detail
      const workTurnRecord = buildWorkTurnHandoff({
        prior: readWorkTurnHandoffFromHandoff(claim.task.handoff),
        stage: 'review',
        role: reviewBranch.plan.role,
        attempt: claim.attempt,
        worktreePath: claim.task.worktree_path,
        inputCommit,
        headCommit: after.value.head,
        clean: after.value.clean,
        effectiveDiffDigest: changedDiff.value,
        errorKind,
        errorDetail,
        ...(reviewRun.value.provenance === undefined
          ? {}
          : { provenance: reviewRun.value.provenance }),
      })
      return failStage(
        claim,
        reviewBranch.stageId,
        errorKind,
        reviewRun.value.usage,
        true,
        errorDetail,
        undefined,
        undefined,
        {
          extraEvidence: { work_turn: workTurnRecord },
          handoffPatch: { work_turn_handoff: workTurnRecord },
          clearHandoffKeys: ['repeated_failure'],
        },
      )
    }

    const reviewReqAction = parsedReview.result.requested_action?.action ?? null
    const reviewMustStop =
      reviewReqAction !== null &&
      isMustStopAction(reviewReqAction, ticketPackage.must_stop?.actions ?? [])
    const reviewNonLandPremature =
      parsedReview.result.status === 'completed' &&
      reviewReqAction !== null &&
      !reviewMustStop &&
      isPushAndPullRequestAction(reviewReqAction)
    if (
      parsedReview.result.status === 'must_stop' ||
      parsedReview.result.status === 'blocked' ||
      (reviewReqAction !== null && !reviewNonLandPremature)
    ) {
      const paused = await pauseForDecision(
        claim,
        ticketPackage,
        reviewBranch.stageId,
        parsedReview.result,
        parsedReview.evidence,
        parsedReview.usage,
        parsedReview.result.status === 'must_stop' ? 'must_stop' : 'blocked',
        reviewReqAction,
      )
      return resumeAfterDecision(worker, paused, claim.task.id)
    }

    const reviewControlAbort = new AbortController()
    let checkingReviewControl = false
    const reviewControlTimer = setInterval(() => {
      if (checkingReviewControl || reviewControlAbort.signal.aborted) return
      checkingReviewControl = true
      void asRole('keel_control', (c) =>
        c.query(
          `SELECT 1 FROM managed_ticket_task
           WHERE id=$1 AND status='RUNNING' AND lease_token=$2
             AND control_generation=$3 AND lease_until > now()`,
          [claim.task.id, claim.token, claim.task.control_generation],
        ),
      )
        .then((res) => {
          if (res.rowCount !== 1) reviewControlAbort.abort()
        })
        .catch(() => reviewControlAbort.abort())
        .finally(() => {
          checkingReviewControl = false
        })
    }, 500)

    let reviewGate: Awaited<ReturnType<typeof validateReviewStageResult>>
    try {
      reviewGate = await validateReviewStageResult({
        stageWorker: reviewBranch.stageWorker,
        stageInput: { ...reviewBranch.stageInput, signal: reviewControlAbort.signal },
        claim,
        ticketPackage,
        stageId: reviewBranch.stageId,
        initialUsage: parsedReview.usage,
        initialResult: parsedReview.result,
        evidence: parsedReview.evidence,
        after: after.value,
        inputCommit,
        plan: reviewBranch.plan,
        recovery: null,
        verification,
        paths,
        changedDiffDigest: changedDiff.value,
        repoBinding,
        workflowNode,
        elevatedSnapshot,
        contextId: reviewBranch.contextId,
      })
    } finally {
      clearInterval(reviewControlTimer)
    }
    if (!reviewGate.ok) return reviewGate
    if (reviewGate.value.tickResult !== undefined) return ok(reviewGate.value.tickResult)

    const { finalResult, stageUsage, finalEvidence, elevatedUnavailable, reviewScopeDelta } =
      reviewGate.value
    const rework = finalResult.status === 'rework'
    if (rework && !mayRework(finalResult, changedDiff.value)) {
      return failStage(
        claim,
        reviewBranch.stageId,
        'REWORK_LIMIT',
        stageUsage,
        true,
        `返工次数已达上限（${claim.task.rework_count}/${MANAGED_TICKET_REWORK_LIMIT}）`,
      )
    }

    const reviewOutcome = await withManagedTicketClaim(claim, async (c) => {
      if (rework && highAutonomy) {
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
           evidence_digest=$5,result=$6::jsonb,evidence=$7::jsonb,usage=$8::jsonb,error=NULL,
           ended_at=now()
         WHERE id=$1`,
        [
          reviewBranch.stageId,
          rework ? 'REWORK' : 'SUCCEEDED',
          after.value.head,
          sha256CanonicalJson(finalResult),
          sha256CanonicalJson(finalEvidence),
          JSON.stringify(finalResult),
          JSON.stringify(finalEvidence),
          JSON.stringify(stageUsage),
        ],
      )
      if (rework) {
        if (workflowNode !== null) {
          await invalidateNodeEvidence(
            c,
            workflowNode.workflow_id,
            workflowNode.id,
            'rework requested by review',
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
          `UPDATE managed_ticket_task SET status='READY',current_stage='execute',rework_count=rework_count+1,
             max_attempts=CASE WHEN $2::boolean AND max_attempts >= 12 THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
             handoff=COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer',
             lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, highAutonomy],
        )
        await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
          stageId: reviewBranch.stageId,
          stage: 'review',
          findings: openFindings(finalResult),
          reworkCount: claim.task.rework_count + 1,
          ...(reviewScopeDelta.length === 0 ? {} : { scopeDelta: reviewScopeDelta }),
        })
        return 'REWORK_READY' as const
      }

      await recordWorkflowStageEvidence(
        c,
        workflowNode,
        'review',
        reviewDefinition,
        after.value.head,
        changedDiff.value,
        '',
        finalResult,
        finalEvidence,
        claim.task.package_digest,
        reviewBranch.policyDigest,
      )
      if (elevatedUnavailable === null && claim.task.completion_target !== 'branch_ready') {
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
          workflowNode === null ||
          (
            await c.query(
              `SELECT 1 FROM managed_workflow_evidence
               WHERE workflow_id=$1 AND graph_version=$2 AND node_id=$3
                 AND stage='land' AND status='VALID'
                 AND input_commit=$4 AND diff_digest=$5
               LIMIT 1`,
              [
                workflowNode.workflow_id,
                workflowNode.graph_version,
                workflowNode.id,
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
               handoff=COALESCE(handoff,'{}'::jsonb)
                 - 'elevated_review_unavailable' - 'elevated_review_downgrade' - 'redline_downgrade'
                 - 'commit_policy_rework' - 'infra_backoff' - 'supervisor_guidance'
                 - 'diagnostic_profile_override' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure',
               lease_token=NULL,lease_until=NULL,last_error=NULL,updated_at=now()
             WHERE id=$1`,
            [claim.task.id],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
            stageId: reviewBranch.stageId,
            stage: 'review',
            nextStage: 'land',
            reusedReadyChecks: true,
            outputCommit: after.value.head,
            outputDigest: sha256CanonicalJson(finalResult),
            evidenceDigest: sha256CanonicalJson(finalEvidence),
          })
          return 'PR_READY' as const
        }
      }

      if (elevatedUnavailable !== null) {
        await c.query(
          `UPDATE managed_ticket_task SET current_stage='land',
             handoff=((COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure') #- '{supervision,active_systemic_fault}') || $2::jsonb,
             last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, JSON.stringify({ elevated_review_unavailable: elevatedUnavailable })],
        )
        await ticketEvent(c, claim.task.id, 'ManagedTicketElevatedReviewUnavailable', {
          stageId: reviewBranch.stageId,
          ...elevatedUnavailable,
        })
      } else {
        await c.query(
          `UPDATE managed_ticket_task SET current_stage='land',
             handoff=(COALESCE(handoff,'{}'::jsonb) - 'elevated_review_unavailable' - 'commit_policy_rework' - 'infra_backoff' - 'supervisor_guidance' - 'diagnostic_profile_override' - 'execute_checkpoint' - 'active_writer' - 'work_turn_handoff' - 'repeated_failure') #- '{supervision,active_systemic_fault}',
             last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id],
        )
      }
      await ticketEvent(c, claim.task.id, 'ManagedTicketStageCompleted', {
        stageId: reviewBranch.stageId,
        stage: 'review',
        nextStage: 'land',
        outputCommit: after.value.head,
        outputDigest: sha256CanonicalJson(finalResult),
        evidenceDigest: sha256CanonicalJson(finalEvidence),
      })
      return 'CONTINUE_TO_LAND' as const
    })
    if (!reviewOutcome.ok) return reviewOutcome
    if (typeof reviewOutcome.value !== 'string') {
      return failStage(
        claim,
        reviewBranch.stageId,
        reviewOutcome.value.code,
        stageUsage,
        true,
        reviewOutcome.value.detail,
      )
    }
    if (reviewOutcome.value === 'REWORK_READY') {
      return ok({ taskId: claim.task.id, status: 'READY', stage: 'review' })
    }
    if (reviewOutcome.value === 'PR_READY') {
      return ok({ taskId: claim.task.id, status: 'PR_READY', stage: 'review' })
    }
  }

  // 第三步：双门禁已全部通过，紧接在同一租约内执行零 LLM 的确定性 land！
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
