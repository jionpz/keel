import type { PoolClient } from 'pg'
import {
  err,
  errorFrom,
  type KeelError,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type {
  ManagedActionOutboxClaim,
  ManagedTicketStageRecord,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { objectRecord } from '../../shared/json-record.js'
import {
  effectiveProtectedPaths,
  evaluateMergeGovernance,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  type MergeGovernanceEvaluation,
  matchesProtectedPath,
} from '../../shared/redline-policy.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import {
  enqueueMergeActionIntent,
  getActionOutboxMergeSlotBinding,
  getRepoBinding,
  type RepoActionBinding,
} from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import {
  computeTaskEffectiveBranchDelta,
  resolveTaskEffectiveBaseSha,
} from './effective-branch-diff.js'
import { verifyStageEvidenceRecord } from './execution-identity.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import {
  acquireMergeQueueSlotInTx,
  attachMergeQueueIntentInTx,
  releaseMergeQueueSlotInTx,
} from './merge-queue-store.js'
import { convergeClosedUnmergedPrTask } from './pr-closed-convergence.js'
import {
  discoverManifestSubappDirs,
  extractExplicitRepoFilePaths,
  findGitIgnoredPaths,
  findMissingDeliverableFiles,
  inferMonorepoSubappPrefixes,
  listCommittedTreeFiles,
  readLatestObligationLedgerInTx,
  recordObligationEvidenceInTx,
  verifyTaskObligationsForDeliveryInTx,
} from './requirement-obligations.js'
import { restoreSameHeadStageAndWorkflowEvidenceInTx } from './same-head-evidence.js'
import { readTaskWorkflowSpecSyncGateInTx } from './spec-supplement-sync.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { effectiveNodeScopePathsInTx } from './ticket-scope.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import {
  addedFilesBetween,
  diffDigest,
  inspectTicketWorktree,
  isAncestor,
  resolveEffectiveDiffBase,
} from './ticket-workspace.js'
import { invalidateNodeEvidence, syncManagedWorkflowStatusInTx } from './workflow-store.js'

function isPgRowLockContentionError(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false
  const rec = cause as { code?: unknown; message?: unknown; detail?: unknown }
  if (rec.code === '55P03') return true
  const msg = typeof rec.message === 'string' ? rec.message : ''
  const det = typeof rec.detail === 'string' ? rec.detail : ''
  return /could not obtain lock on row|lock not available|55P03/i.test(`${msg} ${det}`)
}

async function checkCurrentMergeTargetFreshInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  candidate: { readonly target_id: string; readonly head_sha: string },
): Promise<MergeQueueDecision | null> {
  const handoff = objectRecord(task.handoff)
  const reworkedSha = objectRecord(handoff?.pr_rework)?.head_sha
  const boundPrSha = objectRecord(handoff?.pull_request)?.head_sha
  if (
    (typeof reworkedSha === 'string' && reworkedSha === candidate.head_sha) ||
    (typeof boundPrSha === 'string' && boundPrSha !== '' && boundPrSha !== candidate.head_sha)
  ) {
    return {
      taskId: task.id,
      outcome: 'SKIPPED',
      reasons: ['STALE_CHECK_TARGET'],
    }
  }
  const latestTarget = (
    await c.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM managed_check_target
       WHERE task_id=$1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  if (
    latestTarget !== undefined &&
    (latestTarget.id !== candidate.target_id || latestTarget.status !== 'READY')
  ) {
    return {
      taskId: task.id,
      outcome: 'SKIPPED',
      reasons: ['STALE_CHECK_TARGET'],
    }
  }
  return null
}

async function checkExternalPrReviewGateInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  candidate: { readonly pr_number: number; readonly head_sha: string },
  reviewRework: ReviewReworkConfig | undefined,
): Promise<MergeQueueDecision | null> {
  const extReview = objectRecord(objectRecord(task.handoff)?.external_pr_review)
  if (
    extReview !== null &&
    extReview.head_sha === candidate.head_sha &&
    extReview.status === 'incomplete'
  ) {
    return {
      taskId: task.id,
      outcome: 'SKIPPED',
      reasons: ['EXTERNAL_PR_REVIEW_INCOMPLETE'],
    }
  }
  if (reviewRework === undefined || !isReviewReworkEnabled(reviewRework)) {
    return null
  }
  if (
    extReview !== null &&
    extReview.head_sha === candidate.head_sha &&
    extReview.status === 'clean'
  ) {
    return null
  }
  const approval = objectRecord(objectRecord(task.handoff)?.pr_decision_approval)
  const hasMatchingApproval =
    approval !== null &&
    approval.head_sha === candidate.head_sha &&
    approval.pr_number === candidate.pr_number &&
    typeof approval.resolution_id === 'string'
  if (hasMatchingApproval) {
    const limitRev = await c.query(
      `SELECT 1 FROM managed_pr_review_revision
       WHERE task_id=$1 AND pr_number=$2 AND head_sha=$3 AND outcome='limit_reached'
       LIMIT 1`,
      [task.id, candidate.pr_number, candidate.head_sha],
    )
    if (limitRev.rowCount !== 0) return null
  }
  return {
    taskId: task.id,
    outcome: 'SKIPPED',
    reasons: ['EXTERNAL_PR_REVIEW_UNOBSERVED'],
  }
}

function hasOpenFindings(result: unknown): boolean {
  const review = objectRecord(objectRecord(result)?.review)
  const findings = review?.findings
  if (!Array.isArray(findings)) return true
  return findings.some((entry) => {
    const item = objectRecord(entry)
    return item !== null && item.disposition !== 'dismissed' && item.disposition !== 'fixed'
  })
}

export interface QualifyingElevatedReviewGate {
  readonly profile: string
  readonly requiredPasses: number
  readonly completedPasses: number
  readonly reviewedCommit: string
  readonly diffDigest: string
  readonly openFindings: number
}

export interface QualifyingReviewGate {
  readonly stageId: string
  readonly evidenceDigest: string
  readonly reviewerHarness: string | null
  readonly heterogeneous: boolean
  readonly independentContextId: string | null
  readonly elevatedReviewGate: QualifyingElevatedReviewGate | null
}

/**
 * 核验任务是否存在与当前 headSha / diffDigest 精确匹配且无开放 finding 的独立 review 证据。
 */
export async function findQualifyingReviewStage(
  c: PoolClient,
  taskId: string,
  headSha: string,
  expectedDiffDigest: string,
  requiredDigest?: string | null,
): Promise<Result<QualifyingReviewGate>> {
  const taskRow = (
    await c.query<
      Pick<ManagedTicketTask, 'id' | 'package_digest' | 'baseline_commit' | 'control_generation'>
    >(
      `SELECT id, package_digest, baseline_commit, control_generation
       FROM managed_ticket_task
       WHERE id=$1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (taskRow === undefined) {
    return err(makeError('NOT_FOUND', '找不到关联 ticket task'))
  }
  const row = (
    await c.query<
      Pick<
        ManagedTicketStageRecord,
        | 'id'
        | 'task_id'
        | 'stage'
        | 'attempt'
        | 'status'
        | 'package_digest'
        | 'baseline_commit'
        | 'input_commit'
        | 'output_commit'
        | 'output_digest'
        | 'evidence_digest'
        | 'result'
        | 'evidence'
      >
    >(
      `SELECT id, task_id, stage, attempt, status, package_digest, baseline_commit,
              input_commit, output_commit, output_digest, evidence_digest, result, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1
         AND stage='review'
         AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row === undefined) {
    return err(makeError('STALE_EVIDENCE', '缺少已完成的独立 review 阶段证据'))
  }
  const verified = verifyStageEvidenceRecord({
    record: row,
    task: taskRow,
    expectedStage: 'review',
    expectedOutputCommit: headSha,
    expectedDiffDigest,
  })
  if (!verified.ok) return verified
  if (row.evidence_digest === null) {
    return err(makeError('STALE_EVIDENCE', 'review 证据缺少有效 SHA256 摘要'))
  }
  if (
    requiredDigest !== undefined &&
    requiredDigest !== null &&
    row.evidence_digest !== requiredDigest
  ) {
    return err(makeError('STALE_EVIDENCE', 'review 证据摘要与 merge_pr 意图不一致'))
  }
  if (hasOpenFindings(row.result)) {
    return err(makeError('STAGE_GATE_FAILED', 'review 仍存在未关闭的 finding，拒绝自动合并'))
  }
  const gate = objectRecord(objectRecord(row.evidence)?.review_gate)
  if (gate !== null) {
    if (
      gate.reviewed_commit !== headSha ||
      gate.diff_digest !== expectedDiffDigest ||
      gate.open_findings !== 0
    ) {
      return err(makeError('STALE_EVIDENCE', 'review_gate 元数据与当前提交或发现不一致'))
    }
  }
  const elevatedRaw = objectRecord(objectRecord(row.evidence)?.elevated_review_gate)
  const elevatedReviewGate: QualifyingElevatedReviewGate | null =
    elevatedRaw !== null &&
    typeof elevatedRaw.profile === 'string' &&
    typeof elevatedRaw.required_passes === 'number' &&
    typeof elevatedRaw.completed_passes === 'number' &&
    typeof elevatedRaw.reviewed_commit === 'string' &&
    typeof elevatedRaw.diff_digest === 'string' &&
    typeof elevatedRaw.open_findings === 'number'
      ? {
          profile: elevatedRaw.profile,
          requiredPasses: elevatedRaw.required_passes,
          completedPasses: elevatedRaw.completed_passes,
          reviewedCommit: elevatedRaw.reviewed_commit,
          diffDigest: elevatedRaw.diff_digest,
          openFindings: elevatedRaw.open_findings,
        }
      : null
  return ok({
    stageId: row.id,
    evidenceDigest: row.evidence_digest,
    reviewerHarness: typeof gate?.reviewer_harness === 'string' ? gate.reviewer_harness : null,
    heterogeneous: gate?.heterogeneous === true,
    independentContextId:
      typeof gate?.independent_context_id === 'string' ? gate.independent_context_id : null,
    elevatedReviewGate,
  })
}

export function verifyElevatedReviewGate(
  gate: QualifyingElevatedReviewGate | null,
  headSha: string,
  expectedDiffDigest: string,
  repo: Pick<RepoActionBinding, 'elevated_review_profile' | 'elevated_review_passes'>,
  handoff?: unknown,
): Result<null> {
  if (gate !== null) {
    if (
      gate.reviewedCommit !== headSha ||
      gate.diffDigest !== expectedDiffDigest ||
      gate.openFindings !== 0
    ) {
      return err(makeError('STALE_EVIDENCE', '加审证据与当前提交或发现不一致'))
    }
  }
  const internalMatchingPasses =
    gate !== null &&
    (repo.elevated_review_profile === null || gate.profile === repo.elevated_review_profile)
      ? gate.completedPasses
      : 0
  const totalPasses = internalMatchingPasses
  if (totalPasses >= repo.elevated_review_passes) {
    return ok(null)
  }
  if (totalPasses === 0) {
    if (
      gate !== null &&
      repo.elevated_review_profile !== null &&
      gate.profile !== repo.elevated_review_profile
    ) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `加审证据使用的模型配置 ${gate.profile} 与仓库当前要求 ${repo.elevated_review_profile} 不一致`,
        ),
      )
    }
    const unavailable = objectRecord(objectRecord(handoff)?.elevated_review_unavailable)
    const reason =
      unavailable !== null &&
      unavailable.head_sha === headSha &&
      typeof unavailable.reason === 'string'
        ? `加审不可用或执行失败（${unavailable.reason}）`
        : '缺少与当前提交和加审配置匹配的独立加审证据'
    return err(makeError('STAGE_GATE_FAILED', reason))
  }
  return err(
    makeError(
      'STAGE_GATE_FAILED',
      `加审独立遍数不足（已通过 ${totalPasses} 遍，仓库当前要求 ${repo.elevated_review_passes} 遍）`,
    ),
  )
}

/**
 * 解析评估红线与文件数时的有效基线：若任务经历过 base 同步（无冲突自动合并或 execute
 * 解决冲突后合并），只要 sync.base_sha 已成为当前提交祖先，就只计算 base_sha..head 自身变更，
 * 避免上游提交污染红线或 scope 判定。
 */
export async function effectiveRedlineBaseline(
  worktreePath: string,
  task: Pick<ManagedTicketTask, 'baseline_commit' | 'handoff'>,
  headSha: string,
): Promise<string> {
  return resolveEffectiveDiffBase(worktreePath, task, headSha)
}

export function mergeChangedPathsWithPullRequest(
  localFiles: readonly string[],
  prFiles?: readonly PullRequestFile[],
): readonly string[] {
  if (prFiles === undefined || prFiles.length === 0) return localFiles
  const combined = new Set(localFiles)
  for (const file of prFiles) {
    combined.add(file.filename)
    if (typeof file.previousFilename === 'string' && file.previousFilename !== '') {
      combined.add(file.previousFilename)
    }
  }
  return [...combined].sort()
}

export async function evaluateTaskGovernanceForHead(
  task: Pick<ManagedTicketTask, 'worktree_path' | 'baseline_commit' | 'handoff'>,
  repo: Pick<
    RepoActionBinding,
    | 'protected_paths'
    | 'max_auto_merge_files'
    | 'elevated_review'
    | 'elevated_paths'
    | 'elevated_review_profile'
    | 'elevated_review_passes'
  > & {
    readonly autonomy_preset?: RepoActionBinding['autonomy_preset']
    readonly default_branch?: string
  },
  headSha: string,
  prFiles?: readonly PullRequestFile[],
  opts?: { readonly liveBaseSha?: string | null },
): Promise<Result<MergeGovernanceEvaluation>> {
  const delta = await computeTaskEffectiveBranchDelta(task.worktree_path, task, headSha, {
    liveBaseSha: opts?.liveBaseSha ?? null,
    baseBranch: repo.default_branch ?? null,
  })
  if (!delta.ok) return delta
  // 合入前复核：拒绝合入新增了被 .gitignore 忽略的文件的提交（#686-18 / #687-2）
  const addedRes = await addedFilesBetween(
    task.worktree_path,
    delta.value.effectiveBaseSha,
    headSha,
  )
  if (!addedRes.ok) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `GITIGNORED_CHECK_FAILED: 无法检查合入提交新增文件：${addedRes.error.detail}`,
      ),
    )
  }
  if (addedRes.value.length > 0) {
    const deltaChangedSet = new Set(delta.value.changedFiles)
    const addedOwnFiles = addedRes.value.filter((f) => deltaChangedSet.has(f))
    if (addedOwnFiles.length > 0) {
      const ignoredRes = await findGitIgnoredPaths(task.worktree_path, addedOwnFiles)
      if (!ignoredRes.ok) {
        return err(
          makeError(
            'WORKSPACE_ERROR',
            `GITIGNORED_CHECK_FAILED: 无法校验合入提交 .gitignore 状态：${ignoredRes.error.detail}`,
          ),
        )
      }
      if (ignoredRes.value.size > 0) {
        const forbidden = [...ignoredRes.value].sort()
        return err(
          makeError(
            'STAGE_GATE_FAILED',
            `GITIGNORED_FILE_FORBIDDEN: 禁止合入包含被 .gitignore 忽略的新增文件的提交：${forbidden.join(', ')}`,
          ),
        )
      }
    }
  }
  const allPaths = mergeChangedPathsWithPullRequest(delta.value.changedFiles, prFiles)
  return ok(
    evaluateMergeGovernance({
      changedFiles: allPaths,
      ...(repo.autonomy_preset === undefined ? {} : { autonomyPreset: repo.autonomy_preset }),
      redline: {
        protectedPaths: repo.protected_paths,
        maxAutoMergeFiles: repo.max_auto_merge_files,
      },
      elevated: {
        mode: repo.elevated_review,
        paths: repo.elevated_paths,
        profile: repo.elevated_review_profile,
        passes: repo.elevated_review_passes,
      },
    }),
  )
}

interface RedlineDowngradeContext {
  readonly prNumber: number
  readonly prUrl: string
  readonly headSha: string
  readonly headBranch: string
  readonly baseBranch: string
  readonly remoteUrl: string
  readonly reasons: readonly string[]
  readonly matchedFiles: readonly string[]
  readonly fileCount: number
  readonly actionCategory?:
    | 'merge_pr.redline'
    | 'merge_pr.elevated_review'
    | 'merge_pr.commit_policy'
}

function matchedDecisionRules(repo: RepoActionBinding, details: RedlineDowngradeContext): string[] {
  if (details.actionCategory === 'merge_pr.commit_policy') {
    return [`commit_policy:${sha256CanonicalJson(repo.commit_policy)}`]
  }
  const elevated = details.actionCategory === 'merge_pr.elevated_review'
  const patterns = elevated
    ? [
        ...(repo.elevated_paths ?? []),
        ...(resolveAutonomyRuntimeCapabilities(repo.autonomy_preset)
          .enforceSensitiveCodeElevatedReview
          ? HIGH_AUTONOMY_SENSITIVE_CODE_PATHS
          : []),
      ]
    : effectiveProtectedPaths(repo.protected_paths)
  const rules = [...new Set(patterns)]
    .filter((pattern) => details.matchedFiles.some((file) => matchesProtectedPath(file, pattern)))
    .map((pattern) => `${elevated ? 'elevated_paths' : 'protected_paths'}:${pattern}`)
  if (elevated) {
    rules.push(
      `elevated_review_profile:${repo.elevated_review_profile}`,
      `elevated_review_passes:${repo.elevated_review_passes}`,
    )
  }
  return rules.sort()
}

export async function downgradeTaskOnRedlineInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  details: RedlineDowngradeContext,
  now: string,
  evaluatedRepo?: RepoActionBinding,
): Promise<Result<string>> {
  const category = details.actionCategory ?? 'merge_pr.redline'
  const isElevated = category === 'merge_pr.elevated_review'
  const isCommitPolicy = category === 'merge_pr.commit_policy'
  const decisionKeyPrefix = isElevated
    ? 'merge-elevated'
    : isCommitPolicy
      ? 'merge-commit-policy'
      : 'merge-redline'
  const decisionKey = `${decisionKeyPrefix}.${sha256CanonicalJson({
    taskId: task.id,
    headSha: details.headSha,
    prNumber: details.prNumber,
    reasons: [...details.reasons].sort(),
  })}`
  const summary = details.reasons.join('；')
  const question = isElevated
    ? `PR #${details.prNumber}（${details.headSha.slice(0, 8)}）已通过检查与普通评审，但未能满足加审门禁：${summary}` +
      (details.matchedFiles.length === 0
        ? ''
        : `；命中加审文件：${details.matchedFiles.slice(0, 10).join(', ')}`) +
      `。任务已安全降级为 PR_READY + WAITING_HUMAN，请人工决定如何处理。`
    : isCommitPolicy
      ? `PR #${details.prNumber}（${details.headSha.slice(0, 8)}）已通过检查与评审，但合并提交模板或规范校验未通过：${summary}。任务已安全降级为 PR_READY + WAITING_HUMAN，请人工决定如何处理。`
      : `PR #${details.prNumber}（${details.headSha.slice(0, 8)}）已通过检查与评审，但触发自动合并红线：${summary}` +
        (details.matchedFiles.length === 0
          ? ''
          : `；命中受保护文件：${details.matchedFiles.slice(0, 10).join(', ')}`) +
        `。任务已安全降级为 PR_READY + WAITING_HUMAN，请人工决定如何处理。`

  const decision = await openDecisionRequestForTicket(
    {
      task_id: task.id,
      repo_id: task.repo_id,
      stage: 'land',
      attempt: task.attempts,
      decision_key: decisionKey,
      kind: 'approval',
      question: question.slice(0, 16000),
      options: [
        '批准合并当前 PR（走受控 merge_pr）',
        '带修改意见退回 execute 返工',
        '否决并关闭 PR / 取消任务',
      ],
      option_specs: [
        {
          text: '批准合并当前 PR（走受控 merge_pr）',
          control_effect: 'approve_once',
          action_kind: 'approve_merge',
        },
        {
          text: '带修改意见退回 execute 返工',
          control_effect: 'business_choice',
          action_kind: 'rework_pr',
        },
        {
          text: '否决并关闭 PR / 取消任务',
          control_effect: 'stop_and_wait',
          action_kind: 'reject_pr',
        },
      ],
      action_category: category,
      impact: {
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [
          details.remoteUrl,
          `branch:${details.headBranch}`,
          `base:${details.baseBranch}`,
        ],
      },
      workflow_digest: task.package_digest,
      initial_status: 'WAITING_HUMAN',
      writeback_governance: {
        tier: isElevated ? 'elevated_review' : isCommitPolicy ? 'commit_policy' : 'redline',
        prNumber: details.prNumber,
        prUrl: details.prUrl,
        headSha: details.headSha,
        reasons: [...details.reasons],
        matchedFiles: [...details.matchedFiles],
      },
    },
    now,
    c,
  )
  if (!decision.ok) return decision

  const reasonText = `${isElevated ? 'ELEVATED_DOWNGRADE' : isCommitPolicy ? 'COMMIT_POLICY_DOWNGRADE' : 'REDLINE_DOWNGRADE'}: ${summary}`
  const handoffKey = isElevated
    ? 'elevated_review_downgrade'
    : isCommitPolicy
      ? 'commit_policy_downgrade'
      : 'redline_downgrade'
  const repo = evaluatedRepo ?? (await getRepoBinding(task.repo_id, c))
  const handoffPatch = {
    completion_target: 'merged',
    [handoffKey]: {
      triggered: true,
      downgraded_to: 'PR_READY',
      reasons: [...details.reasons],
      matched_files: [...details.matchedFiles],
      matched_rules: repo ? matchedDecisionRules(repo, details) : null,
      file_count: details.fileCount,
      pr_number: details.prNumber,
      pr_url: details.prUrl,
      head_sha: details.headSha,
      decision_request_id: decision.value.id,
      decision_request_revision: decision.value.revision,
      evaluated_at: now,
    },
  }
  assertManagedTicketStatusTransition(
    task.status,
    'WAITING_HUMAN',
    task.status === 'MERGING' ? 'MergeNeedsHuman' : 'DowngradeToHuman',
    { allowSameNonTerminal: true },
  )
  await c.query(
    `UPDATE managed_ticket_task
     SET status='WAITING_HUMAN',
         pending_decision_id=$2,
         pending_decision_revision=$3,
         handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
         last_error=$5,
         lease_token=NULL,
         lease_until=NULL,
         updated_at=$1
     WHERE id=$6`,
    [
      now,
      decision.value.id,
      decision.value.revision,
      JSON.stringify(handoffPatch),
      reasonText,
      task.id,
    ],
  )
  await ticketEvent(
    c,
    task.id,
    isElevated ? 'ManagedMergeElevatedReviewDowngraded' : 'ManagedMergeRedlineDowngraded',
    {
      prNumber: details.prNumber,
      prUrl: details.prUrl,
      headSha: details.headSha,
      reasons: [...details.reasons],
      matchedFiles: [...details.matchedFiles],
      fileCount: details.fileCount,
      decisionRequestId: decision.value.id,
    },
  )
  return ok(decision.value.id)
}

/**
 * 在 merge_pr 网关二次核验命中收紧后的红线或加审门禁时，阻塞当前 outbox 并安全降级任务到 WAITING_HUMAN。
 */
export async function downgradeMergeClaimOnRedline(
  claim: ManagedActionOutboxClaim,
  details: Omit<RedlineDowngradeContext, 'prUrl'> & { readonly prUrl: string },
  now: string,
): Promise<Result<string>> {
  const prefix =
    details.actionCategory === 'merge_pr.elevated_review'
      ? 'ELEVATED_DOWNGRADE'
      : details.actionCategory === 'merge_pr.commit_policy'
        ? 'COMMIT_POLICY_DOWNGRADE'
        : 'REDLINE_DOWNGRADE'
  return asRole('keel_control', async (c) => {
    const outboxClause =
      claim.outbox.status === 'LEASED'
        ? 'id=$3 AND status=$4 AND lease_token=$5'
        : 'id=$3 AND status=$4'
    const outboxParams =
      claim.outbox.status === 'LEASED'
        ? [
            now,
            `${prefix}: ${details.reasons.join('; ')}`,
            claim.outbox.id,
            'LEASED',
            claim.outbox.lease_token,
          ]
        : [now, `${prefix}: ${details.reasons.join('; ')}`, claim.outbox.id, claim.outbox.status]
    await c.query(
      `UPDATE managed_action_outbox
       SET status='BLOCKED',last_error=$2,lease_token=NULL,lease_until=NULL,updated_at=$1
       WHERE ${outboxClause}`,
      outboxParams,
    )
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
        [claim.outbox.permit_id],
      )
    }
    const slotBinding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    await releaseMergeQueueSlotInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      ...(slotBinding.leaseToken !== null
        ? { leaseToken: slotBinding.leaseToken }
        : { holderIntentId: claim.intent.id }),
    })
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        claim.intent.task_id,
      ])
    ).rows[0]
    if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    return downgradeTaskOnRedlineInTx(c, task, details, now)
  })
}

export interface MergeQueueDecision {
  readonly taskId: string
  readonly outcome: 'MERGING' | 'WAITING_HUMAN' | 'SKIPPED'
  readonly outboxId?: string
  readonly intentId?: string
  readonly decisionRequestId?: string
  readonly reasons?: readonly string[]
  readonly error?: KeelError
}

export interface EvaluateMergeOptions {
  readonly shouldStop?: () => boolean
  readonly taskId?: string
  readonly now?: () => string
  readonly pullRequestStates?: PullRequestStateGateway
  readonly headDriftLimit?: number
  readonly reviewRework?: ReviewReworkConfig
}

interface ReadyMergeCandidate {
  readonly task_id: string
  readonly repo_id: string
  readonly target_id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_branch: string
  readonly base_branch: string
  readonly head_sha: string
  readonly base_sha: string | null
  readonly integration_tree_sha: string | null
  readonly diff_digest: string
  readonly remote_url: string
  readonly check_evidence_digest: string
}

export async function listReadyMergeCandidates(
  c: PoolClient,
  taskId: string | undefined,
  now: string,
): Promise<readonly ReadyMergeCandidate[]> {
  const rows = await c.query<ReadyMergeCandidate>(
    `WITH eligible AS (
       SELECT t.id AS task_id,
              t.repo_id,
              t.updated_at,
              ct.id AS target_id,
              ct.pr_number,
              ct.pr_url,
              ct.head_branch,
              ct.base_branch,
              ct.head_sha,
              ct.base_sha,
              ct.integration_tree_sha,
              ct.diff_digest,
              ct.remote_url,
              ct.evidence_digest AS check_evidence_digest,
              CASE
                WHEN COALESCE((t.handoff->'merge_sync'->>'pure_base_sync_count')::int, 0) > 0 THEN 0
                ELSE 1
              END AS sync_priority,
              (
                EXISTS (
                  SELECT 1 FROM managed_merge_queue_slot m
                  WHERE m.repo_id = t.repo_id
                    AND m.base_branch = ct.base_branch
                    AND m.holder_task_id <> t.id
                    AND (
                      m.lease_until > $2::timestamptz
                      OR (
                        m.holder_intent_id IS NOT NULL
                        AND EXISTS (
                          SELECT 1 FROM managed_action_outbox o
                          WHERE o.action_intent_id = m.holder_intent_id
                            AND o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN')
                        )
                      )
                    )
                )
                OR EXISTS (
                  SELECT 1 FROM managed_ticket_task s
                  WHERE s.id <> t.id
                    AND s.repo_id = t.repo_id
                    AND s.status IN ('READY','RUNNING','WAITING_GATEWAY','PR_OPENED','CHECKING')
                    AND (s.handoff->'merge_sync'->>'conflict') = 'false'
                    AND COALESCE(s.handoff->'merge_sync'->>'synced_head_sha', '') <> ''
                    AND s.updated_at > ($2::timestamptz - interval '15 minutes')
                    AND COALESCE(
                      (
                        SELECT ct2.base_branch
                        FROM managed_check_target ct2
                        WHERE ct2.task_id = s.id
                        ORDER BY ct2.created_at DESC
                        LIMIT 1
                      ),
                      ct.base_branch
                    ) = ct.base_branch
                )
              ) AS branch_busy
       FROM managed_ticket_task t
       JOIN LATERAL (
         SELECT * FROM managed_check_target ct2
         WHERE ct2.task_id=t.id
           AND ct2.status='READY'
           AND ct2.evidence_digest IS NOT NULL
         ORDER BY ct2.created_at DESC
         LIMIT 1
       ) ct ON true
       WHERE ($1::uuid IS NULL OR t.id=$1)
         AND t.status='PR_READY'
         AND t.completion_target='merged'
         AND t.pending_decision_id IS NULL
         AND t.lease_token IS NULL
         AND (
           t.handoff->'merge_queue_eviction'->>'next_requeue_at' IS NULL
           OR (t.handoff->'merge_queue_eviction'->>'next_requeue_at')::timestamptz <= $2::timestamptz
         )
         AND (
           $1::uuid IS NOT NULL
           OR NOT EXISTS (
             SELECT 1
             FROM managed_workflow_node wn
             JOIN managed_workflow w ON w.id = wn.workflow_id
             WHERE wn.ticket_task_id = t.id
               AND w.spec_sync_status IN ('incomplete', 'failed')
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id=i.id
           WHERE i.task_id=t.id
             AND i.action='merge_pr'
             AND i.head_sha=ct.head_sha
             AND o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN','SUCCEEDED')
         )
     ),
     ranked AS (
       SELECT *,
              ROW_NUMBER() OVER (
                PARTITION BY repo_id, base_branch
                ORDER BY sync_priority, updated_at, task_id
              ) AS branch_rank
       FROM eligible
     )
     SELECT task_id, repo_id, target_id, pr_number, pr_url, head_branch, base_branch,
            head_sha, base_sha, integration_tree_sha, diff_digest,
            remote_url, check_evidence_digest
     FROM ranked
     ORDER BY branch_busy ASC, branch_rank ASC, sync_priority ASC, updated_at ASC, task_id ASC
     LIMIT 20`,
    [taskId ?? null, now],
  )
  return rows.rows
}

/**
 * 评估已通过 required checks（PR_READY）且目标为 merged 的任务：
 * 核验独立 review 门禁与红线策略；未触发红线则入队 merge_pr，触发红线或缺审则安全降级为 PR_READY + WAITING_HUMAN。
 */
export async function evaluateAndQueueMergeForReadyTicket(
  options: EvaluateMergeOptions = {},
): Promise<Result<readonly MergeQueueDecision[]>> {
  const nowFn = options.now ?? (() => new Date().toISOString())
  try {
    const listNow = nowFn()
    const candidates = await asRole('keel_control', (c) =>
      listReadyMergeCandidates(c, options.taskId, listNow),
    )
    const decisions: MergeQueueDecision[] = []
    const busyRepoBranches = new Map<string, 'MERGE_QUEUE_BUSY' | 'MERGE_SYNC_PIPELINE_BUSY'>()
    const batchScan = options.taskId === undefined
    let firstCandidateError: KeelError | null = null
    const recordCandidateFailure = (taskId: string, failure: KeelError): void => {
      firstCandidateError ??= failure
      decisions.push({
        taskId,
        outcome: 'SKIPPED',
        reasons: [failure.kind],
        error: failure,
      })
    }
    for (const candidate of candidates) {
      if (options.shouldStop?.()) break
      try {
        // 先命中同仓同分支繁忙缓存，避免繁忙仓库的其余排队候选重复打开预检事务与读取绑定。
        const candidateBranchKey = `${candidate.repo_id}::${candidate.base_branch}`
        const earlyBusyReason = busyRepoBranches.get(candidateBranchKey)
        if (earlyBusyReason !== undefined) {
          decisions.push({
            taskId: candidate.task_id,
            outcome: 'SKIPPED',
            reasons: [earlyBusyReason],
          })
          continue
        }
        const precheckNow = nowFn()
        const previewBlock = await asRole('keel_control', async (c) => {
          const row = await c.query<ManagedTicketTask>(
            'SELECT * FROM managed_ticket_task WHERE id=$1',
            [candidate.task_id],
          )
          const task = row.rows[0] ?? null
          if (task === null || task.status !== 'PR_READY') {
            return {
              task: null,
              blocked: { taskId: candidate.task_id, outcome: 'SKIPPED' as const },
              busyReason: null as 'MERGE_QUEUE_BUSY' | 'MERGE_SYNC_PIPELINE_BUSY' | null,
              repoDefaultBranch: null as string | null,
            }
          }
          const staleTarget = await checkCurrentMergeTargetFreshInTx(c, task, candidate)
          if (staleTarget !== null) {
            return {
              task,
              blocked: staleTarget,
              busyReason: null as 'MERGE_QUEUE_BUSY' | 'MERGE_SYNC_PIPELINE_BUSY' | null,
              repoDefaultBranch: null as string | null,
            }
          }
          const specSyncGate = await readTaskWorkflowSpecSyncGateInTx(c, task.id)
          if (specSyncGate?.blocking === true) {
            return {
              task,
              blocked: {
                taskId: task.id,
                outcome: 'SKIPPED' as const,
                reasons: [
                  'SPEC_SYNC_INCOMPLETE',
                  ...(specSyncGate.detail === null ? [] : [specSyncGate.detail]),
                ],
              },
              busyReason: null as 'MERGE_QUEUE_BUSY' | 'MERGE_SYNC_PIPELINE_BUSY' | null,
              repoDefaultBranch: null as string | null,
            }
          }
          const blocked = await checkExternalPrReviewGateInTx(
            c,
            task,
            candidate,
            options.reviewRework,
          )
          if (blocked !== null) {
            return {
              task,
              blocked,
              busyReason: null as 'MERGE_QUEUE_BUSY' | 'MERGE_SYNC_PIPELINE_BUSY' | null,
              repoDefaultBranch: null as string | null,
            }
          }
          const repoBranchRow = (
            await c.query<{ default_branch: string }>(
              'SELECT default_branch FROM repo WHERE id=$1 LIMIT 1',
              [task.repo_id],
            )
          ).rows[0]
          const targetBranch = repoBranchRow?.default_branch ?? candidate.base_branch
          const sibling = await c.query(
            `SELECT 1
             FROM managed_ticket_task s
             WHERE s.id <> $1
               AND s.repo_id = $2
               AND s.status IN ('READY','RUNNING','WAITING_GATEWAY','PR_OPENED','CHECKING')
               AND (s.handoff->'merge_sync'->>'conflict') = 'false'
               AND COALESCE(s.handoff->'merge_sync'->>'synced_head_sha', '') <> ''
               AND s.updated_at > ($4::timestamptz - interval '15 minutes')
               AND COALESCE(
                 (
                   SELECT ct2.base_branch
                   FROM managed_check_target ct2
                   WHERE ct2.task_id = s.id
                   ORDER BY ct2.created_at DESC
                   LIMIT 1
                 ),
                 $3
               ) = $3
             LIMIT 1`,
            [task.id, task.repo_id, targetBranch, precheckNow],
          )
          if (sibling.rowCount !== 0) {
            return {
              task,
              blocked: null,
              busyReason: 'MERGE_SYNC_PIPELINE_BUSY' as const,
              repoDefaultBranch: targetBranch,
            }
          }
          const slotBusy = await c.query(
            `SELECT 1
             FROM managed_merge_queue_slot m
             WHERE m.repo_id = $1
               AND m.base_branch = $2
               AND m.holder_task_id <> $3
               AND (
                 m.lease_until > $4::timestamptz
                 OR EXISTS (
                   SELECT 1 FROM managed_action_outbox o
                   WHERE m.holder_intent_id IS NOT NULL
                     AND o.action_intent_id = m.holder_intent_id
                     AND o.status IN ('EXECUTING', 'UNCERTAIN')
                 )
               )
             LIMIT 1`,
            [task.repo_id, targetBranch, task.id, precheckNow],
          )
          return {
            task,
            blocked: null,
            busyReason: slotBusy.rowCount !== 0 ? ('MERGE_QUEUE_BUSY' as const) : null,
            repoDefaultBranch: targetBranch,
          }
        })
        if (previewBlock.blocked !== null) {
          decisions.push(previewBlock.blocked)
          continue
        }
        const taskPreview = previewBlock.task
        if (taskPreview === null) continue
        if (previewBlock.busyReason !== null) {
          busyRepoBranches.set(candidateBranchKey, previewBlock.busyReason)
          if (previewBlock.repoDefaultBranch !== null) {
            busyRepoBranches.set(
              `${taskPreview.repo_id}::${previewBlock.repoDefaultBranch}`,
              previewBlock.busyReason,
            )
          }
          decisions.push({
            taskId: candidate.task_id,
            outcome: 'SKIPPED',
            reasons: [previewBlock.busyReason],
          })
          continue
        }
        const repo = await getRepoBinding(taskPreview.repo_id)
        if (repo === null) {
          const missingRepo = makeError('NOT_FOUND', '找不到 repo 绑定')
          if (!batchScan) return err(missingRepo)
          recordCandidateFailure(candidate.task_id, missingRepo)
          continue
        }
        const repoBranchKey = `${taskPreview.repo_id}::${repo.default_branch}`
        const cachedBusyReason = busyRepoBranches.get(repoBranchKey)
        if (cachedBusyReason !== undefined) {
          decisions.push({
            taskId: candidate.task_id,
            outcome: 'SKIPPED',
            reasons: [cachedBusyReason],
          })
          continue
        }
        let livePrBaseSha: string | null = null
        let integrationAssurance: Record<string, unknown> | null = null
        if (options.pullRequestStates !== undefined) {
          const livePr = await options.pullRequestStates.getPullRequest({
            repoId: taskPreview.repo_id,
            remoteUrl: candidate.remote_url,
            number: candidate.pr_number,
          })
          if (livePr.ok && livePr.value.baseSha !== undefined && livePr.value.baseSha !== null) {
            livePrBaseSha = livePr.value.baseSha
          }
          if (
            livePr.ok &&
            livePr.value.state === 'closed' &&
            !livePr.value.merged &&
            livePr.value.number === candidate.pr_number &&
            livePr.value.url === candidate.pr_url &&
            livePr.value.headBranch === candidate.head_branch &&
            livePr.value.baseBranch === candidate.base_branch
          ) {
            const detail = `PR_CLOSED_UNMERGED: PR #${candidate.pr_number} 已关闭且未合并`
            const converged = await convergeClosedUnmergedPrTask({
              taskId: taskPreview.id,
              prNumber: candidate.pr_number,
              prUrl: candidate.pr_url,
              detail,
              source: 'merge_controller',
              now: nowFn(),
            })
            if (!converged.ok) {
              if (!batchScan) return converged
              recordCandidateFailure(candidate.task_id, converged.error)
              continue
            }
            decisions.push({
              taskId: taskPreview.id,
              outcome: 'SKIPPED',
              reasons: [detail],
            })
            continue
          }
          if (
            livePr.ok &&
            livePr.value.state === 'open' &&
            !livePr.value.merged &&
            livePr.value.headSha !== null &&
            livePr.value.headSha !== candidate.head_sha
          ) {
            const reconciled = await reconcileTicketHeadDrift({
              taskId: taskPreview.id,
              remoteUrl: candidate.remote_url,
              baseBranch: candidate.base_branch,
              headBranch: candidate.head_branch,
              prNumber: candidate.pr_number,
              trigger: 'merge_controller',
              pullRequestStates: options.pullRequestStates,
              ...(options.headDriftLimit === undefined
                ? {}
                : { headDriftLimit: options.headDriftLimit }),
              now: nowFn(),
            })
            if (!reconciled.ok) {
              if (!batchScan) return reconciled
              recordCandidateFailure(candidate.task_id, reconciled.error)
              continue
            }
            if (reconciled.value.outcome === 'rejected_waiting_human') {
              decisions.push({
                taskId: taskPreview.id,
                outcome: 'WAITING_HUMAN',
                decisionRequestId: reconciled.value.decisionRequestId,
                reasons: [reconciled.value.detail],
              })
              continue
            }
            if (reconciled.value.outcome !== 'unchanged') {
              decisions.push({ taskId: taskPreview.id, outcome: 'SKIPPED' })
              continue
            }
          }
          if (options.pullRequestStates.probeMergeIntegrationCapability !== undefined) {
            const cap = await options.pullRequestStates.probeMergeIntegrationCapability({
              repoId: taskPreview.repo_id,
              remoteUrl: candidate.remote_url,
              baseBranch: repo.default_branch,
            })
            if (cap.ok) {
              integrationAssurance = {
                mode: cap.value.mode,
                atomic_base_binding: cap.value.atomicBaseBinding,
                native_merge_queue_enabled: cap.value.nativeMergeQueueEnabled,
                strict_required_status_checks: cap.value.strictRequiredStatusChecks,
                residual_risk: cap.value.residualRisk,
                reason: cap.value.reason,
              }
            } else {
              integrationAssurance = {
                mode: 'rest_expected_head_unverified',
                atomic_base_binding: false,
                native_merge_queue_enabled: false,
                strict_required_status_checks: null,
                residual_risk: 'external_base_advance_between_precheck_and_put',
                reason: `能力探测失败降级：${cap.error.detail}`,
              }
            }
          }
        }
        const worktree = await inspectTicketWorktree(taskPreview.worktree_path)
        if (!worktree.ok) {
          if (!batchScan) return worktree
          recordCandidateFailure(candidate.task_id, worktree.error)
          continue
        }
        if (!worktree.value.clean) {
          const dirty = makeError('WORKSPACE_ERROR', 'ticket worktree 不干净，不能评估自动合并')
          if (!batchScan) return err(dirty)
          recordCandidateFailure(candidate.task_id, dirty)
          continue
        }
        if (
          worktree.value.head !== candidate.head_sha ||
          worktree.value.branch !== candidate.head_branch
        ) {
          const headMismatch = makeError(
            'CONFLICT',
            'worktree HEAD 或分支与已就绪 check target 不一致',
          )
          if (!batchScan) return err(headMismatch)
          recordCandidateFailure(candidate.task_id, headMismatch)
          continue
        }
        const diff = await diffDigest(
          taskPreview.worktree_path,
          taskPreview.baseline_commit,
          candidate.head_sha,
        )
        if (!diff.ok) {
          if (!batchScan) return diff
          recordCandidateFailure(candidate.task_id, diff.error)
          continue
        }
        if (diff.value !== candidate.diff_digest) {
          const diffMismatch = makeError(
            'CONFLICT',
            'baseline..HEAD diff_digest 与 check target 不一致',
          )
          if (!batchScan) return err(diffMismatch)
          recordCandidateFailure(candidate.task_id, diffMismatch)
          continue
        }
        const prFilesResult =
          options.pullRequestStates?.listPullRequestFiles === undefined
            ? undefined
            : await options.pullRequestStates.listPullRequestFiles({
                repoId: taskPreview.repo_id,
                remoteUrl: candidate.remote_url,
                number: candidate.pr_number,
              })
        if (prFilesResult !== undefined && !prFilesResult.ok) {
          if (!batchScan) return prFilesResult
          recordCandidateFailure(candidate.task_id, prFilesResult.error)
          continue
        }
        // 先解析拓扑最晚共同祖先（含 candidate.base_sha 与 livePrBaseSha），再评估红线与加审治理
        const verifiedLocalBaseSha = await resolveTaskEffectiveBaseSha(
          taskPreview.worktree_path,
          taskPreview,
          candidate.head_sha,
          {
            liveBaseSha: livePrBaseSha ?? candidate.base_sha,
            extraCandidateBaseShas: [candidate.base_sha, livePrBaseSha],
            baseBranch: repo.default_branch,
          },
        )
        const candidateBaseIntegrated =
          candidate.base_sha !== null &&
          /^[a-f0-9]{40}$/.test(candidate.base_sha) &&
          (await isAncestor(taskPreview.worktree_path, candidate.base_sha, candidate.head_sha))
        const liveBaseIntegrated =
          livePrBaseSha !== null &&
          /^[a-f0-9]{40}$/.test(livePrBaseSha) &&
          (await isAncestor(taskPreview.worktree_path, livePrBaseSha, candidate.head_sha))
        const resolvedEffectiveBaseSha = /^[a-f0-9]{40}$/.test(verifiedLocalBaseSha)
          ? verifiedLocalBaseSha
          : candidateBaseIntegrated
            ? candidate.base_sha
            : liveBaseIntegrated
              ? livePrBaseSha
              : (candidate.base_sha ?? livePrBaseSha)

        const governance = await evaluateTaskGovernanceForHead(
          taskPreview,
          repo,
          candidate.head_sha,
          prFilesResult?.value,
          { liveBaseSha: resolvedEffectiveBaseSha },
        )
        if (!governance.ok) {
          if (!batchScan) return governance
          recordCandidateFailure(candidate.task_id, governance.error)
          continue
        }

        const now = nowFn()
        const settled = await asRole(
          'keel_control',
          async (c): Promise<Result<MergeQueueDecision>> => {
            const task = (
              await c.query<ManagedTicketTask>(
                'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
                [candidate.task_id],
              )
            ).rows[0]
            if (
              task === undefined ||
              task.status !== 'PR_READY' ||
              task.completion_target !== 'merged' ||
              task.pending_decision_id !== null ||
              task.lease_token !== null
            ) {
              return ok({ taskId: candidate.task_id, outcome: 'SKIPPED' })
            }
            const existingIntent = await c.query(
              `SELECT 1 FROM managed_action_intent i
             JOIN managed_action_outbox o ON o.action_intent_id=i.id
             WHERE i.task_id=$1 AND i.action='merge_pr' AND i.head_sha=$2
               AND o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN','SUCCEEDED')
             LIMIT 1`,
              [task.id, candidate.head_sha],
            )
            if (existingIntent.rowCount !== 0) {
              return ok({ taskId: task.id, outcome: 'SKIPPED' })
            }

            const staleTarget = await checkCurrentMergeTargetFreshInTx(c, task, candidate)
            if (staleTarget !== null) {
              return ok(staleTarget)
            }
            const specSyncGate = await readTaskWorkflowSpecSyncGateInTx(c, task.id)
            if (specSyncGate?.blocking === true) {
              return ok({
                taskId: task.id,
                outcome: 'SKIPPED',
                reasons: [
                  'SPEC_SYNC_INCOMPLETE',
                  ...(specSyncGate.detail === null ? [] : [specSyncGate.detail]),
                ],
              })
            }
            const extBlocked = await checkExternalPrReviewGateInTx(
              c,
              task,
              candidate,
              options.reviewRework,
            )
            if (extBlocked !== null) {
              return ok(extBlocked)
            }
            const approval = objectRecord(objectRecord(task.handoff)?.pr_decision_approval)
            const matchingApproval =
              approval !== null &&
              approval.head_sha === candidate.head_sha &&
              approval.pr_number === candidate.pr_number &&
              typeof approval.resolution_id === 'string'
                ? approval
                : null
            let approvedActionCategory: string | null = null
            if (
              matchingApproval !== null &&
              typeof matchingApproval.request_id === 'string' &&
              typeof matchingApproval.request_revision === 'number' &&
              typeof matchingApproval.resolution_id === 'string'
            ) {
              const decCat = (
                await c.query<{ action_category: string }>(
                  `SELECT r.action_category
                   FROM managed_decision_request r
                   JOIN managed_decision_resolution res
                     ON res.request_id = r.id AND res.request_revision = r.revision
                   WHERE r.id = $1
                     AND r.revision = $2
                     AND res.id = $3
                     AND r.managed_ticket_task_id = $4
                     AND r.status = 'RESOLVED'
                     AND res.disposition = 'human_confirmed'
                   LIMIT 1`,
                  [
                    matchingApproval.request_id,
                    matchingApproval.request_revision,
                    matchingApproval.resolution_id,
                    task.id,
                  ],
                )
              ).rows[0]?.action_category
              approvedActionCategory = decCat ?? null
            }
            const approvedDecision =
              matchingApproval !== null &&
              typeof matchingApproval.request_id === 'string' &&
              typeof matchingApproval.request_revision === 'number' &&
              typeof matchingApproval.resolution_id === 'string' &&
              typeof matchingApproval.digest === 'string'
                ? {
                    request_id: matchingApproval.request_id,
                    request_revision: matchingApproval.request_revision,
                    resolution_id: matchingApproval.resolution_id,
                    digest: matchingApproval.digest,
                  }
                : undefined

            await restoreSameHeadStageAndWorkflowEvidenceInTx(c, {
              taskId: task.id,
              headSha: candidate.head_sha,
              diffDigest: candidate.diff_digest,
              now,
              syncTaskToLand: task.current_stage !== 'land',
            })

            const review = await findQualifyingReviewStage(
              c,
              task.id,
              candidate.head_sha,
              candidate.diff_digest,
            )
            const approvedReviewDigest =
              matchingApproval !== null &&
              typeof matchingApproval.review_evidence_digest === 'string'
                ? matchingApproval.review_evidence_digest
                : null
            const effectiveReviewDigest = review.ok
              ? review.value.evidenceDigest
              : approvedReviewDigest
            if (
              (governance.value.tier === 'redline' && matchingApproval === null) ||
              effectiveReviewDigest === null
            ) {
              const downgradeReasons =
                governance.value.tier === 'redline' ? [...governance.value.redline.reasons] : []
              if (!review.ok) {
                downgradeReasons.push(review.error.detail)
              }
              const decisionId = await downgradeTaskOnRedlineInTx(
                c,
                task,
                {
                  prNumber: candidate.pr_number,
                  prUrl: candidate.pr_url,
                  headSha: candidate.head_sha,
                  headBranch: candidate.head_branch,
                  baseBranch: candidate.base_branch,
                  remoteUrl: candidate.remote_url,
                  reasons: downgradeReasons,
                  matchedFiles:
                    governance.value.tier === 'redline'
                      ? governance.value.redline.matchedFiles
                      : [],
                  fileCount: governance.value.fileCount,
                  actionCategory: 'merge_pr.redline',
                },
                now,
                repo,
              )
              if (!decisionId.ok) return decisionId
              return ok({
                taskId: task.id,
                outcome: 'WAITING_HUMAN',
                decisionRequestId: decisionId.value,
                reasons: downgradeReasons,
              })
            }

            if (governance.value.tier === 'elevated' && matchingApproval === null) {
              if (!review.ok) {
                return ok({
                  taskId: task.id,
                  outcome: 'SKIPPED',
                  reasons: [review.error.detail],
                })
              }
              const elevatedCheck = verifyElevatedReviewGate(
                review.value.elevatedReviewGate,
                candidate.head_sha,
                candidate.diff_digest,
                repo,
                task.handoff,
              )
              if (!elevatedCheck.ok) {
                const preview = governance.value.matchedFiles.slice(0, 5).join(', ')
                const suffix =
                  governance.value.matchedFiles.length > 5
                    ? ` 等 ${governance.value.matchedFiles.length} 个文件`
                    : ''
                const elevatedReasons = [
                  `命中加审路径（${preview}${suffix}）`,
                  elevatedCheck.error.detail,
                ]
                const decisionId = await downgradeTaskOnRedlineInTx(
                  c,
                  task,
                  {
                    prNumber: candidate.pr_number,
                    prUrl: candidate.pr_url,
                    headSha: candidate.head_sha,
                    headBranch: candidate.head_branch,
                    baseBranch: candidate.base_branch,
                    remoteUrl: candidate.remote_url,
                    reasons: elevatedReasons,
                    matchedFiles: governance.value.matchedFiles,
                    fileCount: governance.value.fileCount,
                    actionCategory: 'merge_pr.elevated_review',
                  },
                  now,
                  repo,
                )
                if (!decisionId.ok) return decisionId
                return ok({
                  taskId: task.id,
                  outcome: 'WAITING_HUMAN',
                  decisionRequestId: decisionId.value,
                  reasons: elevatedReasons,
                })
              }
            }

            if (approvedActionCategory !== 'merge_pr.spec_supplement_limit') {
              let obligationCheck = await verifyTaskObligationsForDeliveryInTx(c, {
                taskId: task.id,
                headSha: candidate.head_sha,
                diffDigest: candidate.diff_digest,
                ...(approvedActionCategory !== null
                  ? { allowHumanApprovedMissingReceipt: true }
                  : {}),
              })
              // #721-40：纵深自愈——若当前提交已通过 required checks + 0-finding review，仅因历史 review 漏填回执未写入账本，
              // 先核查无 review 之后才到达的补充需求且显式交付文件全部齐备，满足则当场自动补齐满足记录并继续合并！
              if (!obligationCheck.ok && review.ok) {
                const nodeForObl = (
                  await c.query<{
                    id: string
                    workflow_id: string
                    graph_version: number
                    node_key: string
                    scope_paths: readonly string[]
                    graph_node_count: number
                  }>(
                    `SELECT n.id,
                            n.workflow_id,
                            n.graph_version,
                            n.node_key,
                            n.scope_paths,
                            (
                              SELECT count(*)::int
                              FROM managed_workflow_node wn
                              WHERE wn.workflow_id = n.workflow_id
                                AND wn.graph_version = n.graph_version
                            ) AS graph_node_count
                     FROM managed_workflow_node n
                     WHERE n.ticket_task_id = $1
                     ORDER BY n.graph_version DESC
                     LIMIT 1`,
                    [task.id],
                  )
                ).rows[0]
                if (nodeForObl !== undefined) {
                  const rawLedger = await readLatestObligationLedgerInTx(c, nodeForObl.workflow_id)
                  const validReviewEv = await c.query<{
                    evidence_digest: string
                    created_at: Date | string
                  }>(
                    `SELECT evidence_digest, created_at
                     FROM managed_workflow_evidence
                     WHERE workflow_id = $1
                       AND node_id = $2
                       AND stage = 'review'
                       AND status = 'VALID'
                       AND input_commit = $3
                       AND diff_digest = $4
                     ORDER BY created_at DESC
                     LIMIT 1`,
                    [
                      nodeForObl.workflow_id,
                      nodeForObl.id,
                      candidate.head_sha,
                      candidate.diff_digest,
                    ],
                  )
                  const latestReviewStage = await c.query<{ ended_at: Date | string | null }>(
                    `SELECT ended_at
                     FROM managed_ticket_stage
                     WHERE id = $1
                     LIMIT 1`,
                    [review.value.stageId],
                  )
                  const revEvRow = validReviewEv.rows[0]
                  if (rawLedger !== null && revEvRow !== undefined) {
                    const reviewCompletedMs = Date.parse(
                      String(latestReviewStage.rows[0]?.ended_at ?? revEvRow.created_at ?? now),
                    )
                    const ledgerUpdatedMs = Date.parse(rawLedger.updated_at)
                    const hasPostReviewSupplement =
                      (rawLedger.source_kind === 'trusted_body_edit' ||
                        rawLedger.source_kind === 'trusted_comment') &&
                      Number.isFinite(reviewCompletedMs) &&
                      Number.isFinite(ledgerUpdatedMs) &&
                      ledgerUpdatedMs > reviewCompletedMs + 50
                    if (!hasPostReviewSupplement) {
                      const effectiveScopes = await effectiveNodeScopePathsInTx(
                        c,
                        task.id,
                        nodeForObl.scope_paths,
                      )
                      const candidateObls = rawLedger.obligations.filter((obl) => {
                        if (obl.status !== 'ACTIVE' || obl.assignment_mode === 'waived')
                          return false
                        if (obl.assignment_mode === 'root_only') return false
                        const assigned =
                          obl.assigned_node_ids.includes(nodeForObl.id) ||
                          obl.assigned_node_keys.includes(nodeForObl.node_key)
                        const unassignedSingle =
                          obl.assigned_node_ids.length === 0 &&
                          obl.assigned_node_keys.length === 0 &&
                          (obl.min_valid_ledger_revision > 1 ||
                            obl.source_kind !== 'intake' ||
                            nodeForObl.graph_node_count === 1)
                        return assigned || unassignedSingle
                      })
                      const treeFiles =
                        repo.deliverable_path_gate === 'off'
                          ? null
                          : await listCommittedTreeFiles(task.worktree_path, candidate.head_sha)
                      let filesAllPresent = true
                      for (const obl of candidateObls) {
                        const reqFiles =
                          repo.deliverable_path_gate === 'off'
                            ? []
                            : extractExplicitRepoFilePaths(obl.text)
                        if (reqFiles.length === 0) continue
                        if (treeFiles === null) {
                          filesAllPresent = false
                          break
                        }
                        const subPrefs = inferMonorepoSubappPrefixes({
                          treeFiles,
                          scopePaths: effectiveScopes,
                          contextTexts: [obl.text],
                        })
                        const ignPrefs =
                          subPrefs.length > 0 ? subPrefs : discoverManifestSubappDirs(treeFiles)
                        const ignSet = new Set<string>(reqFiles)
                        for (const rf of reqFiles) {
                          for (const p of ignPrefs) ignSet.add(`${p}/${rf}`)
                        }
                        const ignRes = await findGitIgnoredPaths(task.worktree_path, [...ignSet])
                        const missing = findMissingDeliverableFiles({
                          requiredFiles: reqFiles,
                          treeFiles,
                          scopePaths: effectiveScopes,
                          contextTexts: [obl.text],
                          ...(ignRes.ok ? { ignoredPaths: ignRes.value } : {}),
                        })
                        if (missing.length > 0) {
                          filesAllPresent = false
                          break
                        }
                      }
                      if (filesAllPresent && candidateObls.length > 0) {
                        await recordObligationEvidenceInTx(c, {
                          workflowId: nodeForObl.workflow_id,
                          nodeId: nodeForObl.id,
                          nodeKey: nodeForObl.node_key,
                          verifications: candidateObls.map((obl) => ({
                            obligationId: obl.obligation_id,
                            basis:
                              'auto_reconciled_at_merge_gate_with_clean_review_and_ready_checks',
                          })),
                          stage: 'review',
                          commitSha: candidate.head_sha,
                          diffDigest: candidate.diff_digest,
                          evidenceDigest: revEvRow.evidence_digest,
                          evidenceLedgerRevision: rawLedger.ledger_revision,
                          verifiedAt: now,
                        })
                        obligationCheck = await verifyTaskObligationsForDeliveryInTx(c, {
                          taskId: task.id,
                          headSha: candidate.head_sha,
                          diffDigest: candidate.diff_digest,
                        })
                      }
                    }
                  }
                }
              }
              if (!obligationCheck.ok) {
                // 确系缺失交付文件或收到 review 后新增补充需求：显式经 MT-020 退回 READY/execute 返工，
                // 绝不静默返回 SKIPPED 留在 PR_READY 触发 PR_READY_STALLED 行锁冲突死循环（#721-40）！
                const nodeForRework = (
                  await c.query<{ id: string; workflow_id: string }>(
                    `SELECT id, workflow_id
                     FROM managed_workflow_node
                     WHERE ticket_task_id = $1
                     ORDER BY graph_version DESC
                     LIMIT 1`,
                    [task.id],
                  )
                ).rows[0]
                const reworkReason = `OBLIGATIONS_NOT_SATISFIED: ${obligationCheck.error.detail}`
                const nextGen = Number(task.control_generation) + 1
                const nextRound = Number(task.rework_count) + 1
                await c.query(
                  `UPDATE managed_check_target
                   SET status = 'FAILED', last_error = $2, updated_at = $3
                   WHERE task_id = $1 AND status IN ('PENDING', 'CHECKING')`,
                  [task.id, reworkReason.slice(0, 500), now],
                )
                if (nodeForRework !== undefined) {
                  await invalidateNodeEvidence(
                    c,
                    nodeForRework.workflow_id,
                    nodeForRework.id,
                    reworkReason,
                    ['verify', 'review', 'land'],
                  )
                  await c.query(
                    `UPDATE managed_workflow_node
                     SET status = 'READY', last_error = $2, updated_at = $3
                     WHERE id = $1 AND status NOT IN ('ARCHIVED', 'CANCELLED')`,
                    [nodeForRework.id, reworkReason, now],
                  )
                  await syncManagedWorkflowStatusInTx(
                    c,
                    nodeForRework.workflow_id,
                    'READY',
                    undefined,
                    {
                      expectedFromStatuses: [
                        'READY',
                        'RUNNING',
                        'WAITING_HUMAN',
                        'WAITING_GATEWAY',
                        'PAUSED',
                      ],
                      allowSameNonTerminal: true,
                      lastError: null,
                      clearLease: true,
                      updatedAt: now,
                    },
                  )
                }
                assertManagedTicketStatusTransition(task.status, 'READY', 'PrReviewRework')
                const prReworkFacts = {
                  pr_number: candidate.pr_number,
                  pr_url: candidate.pr_url,
                  head_sha: candidate.head_sha,
                  round: nextRound,
                  limit: Math.max(3, nextRound),
                  source: 'obligation_delivery_gate',
                  reviewer: 'keel_merge_gate',
                  feedback: `合并门禁核查发现未满足需求义务或缺失交付文件，请补齐后提交新 commit：${obligationCheck.error.detail}`,
                  requested_at: now,
                }
                await c.query(
                  `UPDATE managed_ticket_task
                   SET status = 'READY',
                       current_stage = 'execute',
                       control_generation = $2,
                       rework_count = $3,
                       max_attempts = GREATEST(max_attempts, attempts + 4),
                       lease_token = NULL,
                       lease_until = NULL,
                       last_error = $4,
                       handoff = (COALESCE(handoff, '{}'::jsonb) - 'pr_decision_approval') || $5::jsonb,
                       updated_at = $6
                   WHERE id = $1`,
                  [
                    task.id,
                    nextGen,
                    nextRound,
                    reworkReason,
                    JSON.stringify(
                      buildReworkHandoffPatch(
                        {
                          kind: 'pr_review',
                          base_sha: task.baseline_commit,
                          head_sha: candidate.head_sha,
                          round: nextRound,
                          limit: Math.max(3, nextRound),
                          feedback_facts: prReworkFacts,
                          requested_at: now,
                        },
                        { pr_rework: prReworkFacts },
                      ),
                    ),
                    now,
                  ],
                )
                await ticketEvent(c, task.id, 'ManagedTicketReworkRequested', {
                  stage: 'land',
                  reason: 'merge_gate_obligations_unsatisfied',
                  detail: obligationCheck.error.detail,
                  prNumber: candidate.pr_number,
                  headSha: candidate.head_sha,
                  controlGeneration: nextGen,
                })
                return ok({
                  taskId: task.id,
                  outcome: 'SKIPPED',
                  reasons: ['OBLIGATIONS_REWORK_DISPATCHED', obligationCheck.error.detail],
                })
              }
            }

            const activeSiblingSync = await c.query(
              `SELECT 1
               FROM managed_ticket_task s
               WHERE s.id <> $1
                 AND s.repo_id = $2
                 AND s.status IN ('READY','RUNNING','WAITING_GATEWAY','PR_OPENED','CHECKING')
                 AND (s.handoff->'merge_sync'->>'conflict') = 'false'
                 AND COALESCE(s.handoff->'merge_sync'->>'synced_head_sha', '') <> ''
                 AND s.updated_at > ($4::timestamptz - interval '15 minutes')
                 AND COALESCE(
                   (
                     SELECT ct2.base_branch
                     FROM managed_check_target ct2
                     WHERE ct2.task_id = s.id
                     ORDER BY ct2.created_at DESC
                     LIMIT 1
                   ),
                   $3
                 ) = $3
               LIMIT 1`,
              [task.id, task.repo_id, repo.default_branch, now],
            )
            if (activeSiblingSync.rowCount !== 0) {
              return ok({
                taskId: task.id,
                outcome: 'SKIPPED',
                reasons: ['MERGE_SYNC_PIPELINE_BUSY'],
              })
            }

            const effectiveBaseSha = resolvedEffectiveBaseSha
            const slot = await acquireMergeQueueSlotInTx(c, {
              repoId: task.repo_id,
              baseBranch: repo.default_branch,
              holderTaskId: task.id,
              holderHeadSha: candidate.head_sha,
              baseSha: effectiveBaseSha,
              integrationTreeSha: candidate.integration_tree_sha,
              now,
            })
            if (!slot.acquired) {
              return ok({
                taskId: task.id,
                outcome: 'SKIPPED',
                reasons: ['MERGE_QUEUE_BUSY'],
              })
            }

            const enqueued = await enqueueMergeActionIntent(c, {
              task_id: task.id,
              project_id: task.repo_id,
              repo_id: task.repo_id,
              remote_url: repo.remote_url,
              base_branch: repo.default_branch,
              head_branch: candidate.head_branch,
              head_sha: candidate.head_sha,
              ...(effectiveBaseSha === null ? {} : { base_sha: effectiveBaseSha }),
              ...(candidate.integration_tree_sha === null
                ? {}
                : { integration_tree_sha: candidate.integration_tree_sha }),
              diff_digest: candidate.diff_digest,
              environment: 'production',
              reversibility: 'partially_reversible',
              affected_resources: [repo.remote_url, `base:${repo.default_branch}`],
              pr_title: `Merge PR #${candidate.pr_number}: ${task.ticket_title}`,
              pr_body: `Zero-Touch Merge PR #${candidate.pr_number} (${candidate.pr_url}) for ticket ${task.ticket_id} at ${candidate.head_sha}`,
              pr_number: candidate.pr_number,
              merge_method: repo.merge_method,
              delete_branch: repo.delete_branch_on_merge,
              review_evidence_digest: effectiveReviewDigest,
              check_evidence_digest: candidate.check_evidence_digest,
              merge_slot_lease_token: slot.slot.lease_token,
              merge_slot_generation: slot.slot.lease_generation,
              ...(approvedDecision === undefined ? {} : { decision: approvedDecision }),
              ...(integrationAssurance === null
                ? {}
                : {
                    extraHandoff: {
                      integration_assurance: {
                        ...integrationAssurance,
                        probed_at: now,
                      },
                    },
                  }),
              created_at: now,
            })
            await attachMergeQueueIntentInTx(c, {
              repoId: task.repo_id,
              baseBranch: repo.default_branch,
              holderTaskId: task.id,
              intentId: enqueued.intentId,
              leaseToken: slot.slot.lease_token,
              now,
            })
            return ok({
              taskId: task.id,
              outcome: 'MERGING',
              outboxId: enqueued.outboxId,
              intentId: enqueued.intentId,
            })
          },
        )
        if (!settled.ok) {
          if (!batchScan) return settled
          recordCandidateFailure(candidate.task_id, settled.error)
          continue
        }
        if (settled.value.outcome === 'MERGING') {
          busyRepoBranches.set(repoBranchKey, 'MERGE_QUEUE_BUSY')
        } else if (settled.value.reasons?.includes('MERGE_QUEUE_BUSY')) {
          busyRepoBranches.set(repoBranchKey, 'MERGE_QUEUE_BUSY')
        } else if (settled.value.reasons?.includes('MERGE_SYNC_PIPELINE_BUSY')) {
          busyRepoBranches.set(repoBranchKey, 'MERGE_SYNC_PIPELINE_BUSY')
        }
        decisions.push(settled.value)
      } catch (candidateError) {
        if (isPgRowLockContentionError(candidateError)) {
          decisions.push({
            taskId: candidate.task_id,
            outcome: 'SKIPPED',
            reasons: ['TASK_ROW_LOCKED'],
          })
          continue
        }
        const failure = errorFrom(
          candidateError,
          'CONFLICT',
          '评估自动合并红线或入队 merge_pr 失败',
        )
        if (!batchScan) return err(failure)
        recordCandidateFailure(candidate.task_id, failure)
      }
    }
    if (
      batchScan &&
      firstCandidateError !== null &&
      decisions.every((item) => item.outcome === 'SKIPPED')
    ) {
      return err(firstCandidateError)
    }
    return ok(decisions)
  } catch (error) {
    if (isPgRowLockContentionError(error) && options.taskId !== undefined) {
      return ok([
        {
          taskId: options.taskId,
          outcome: 'SKIPPED',
          reasons: ['TASK_ROW_LOCKED'],
        },
      ])
    }
    return err(errorFrom(error, 'CONFLICT', '评估自动合并红线或入队 merge_pr 失败'))
  }
}
