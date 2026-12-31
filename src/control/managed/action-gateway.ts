import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ExternalOperationalFact,
  err,
  type KeelError,
  makeError,
  ok,
  type Result,
} from '../../contracts/errors.js'
import type { PullRequestGateway, PullRequestMergeGateway } from '../../contracts/git-provider.js'
import type { GitPushGateway } from '../../contracts/git-push.js'
import type {
  ManagedActionGatewayResult,
  ManagedActionOutboxClaim,
  ManagedActionOutboxRecord,
  ManagedTicketStageRecord,
} from '../../contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { readLocalGitAncestry, syncTicketBranchWithBase } from '../../fact/git-push.js'
import { parseRemoteUrl, pullRequestUrlFor } from '../../fact/github-remote.js'
import type { ManagedExecutionPermit } from '../../generated/managed.js'
import {
  normalizeCommitSubjectForPolicy,
  type RenderedMergeCommitMessage,
  renderMergeCommitMessage,
} from '../../shared/commit-policy.js'
import {
  MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS,
  resolveCheckTimeoutMs,
  resolveGitRemoteTimeoutMs,
} from '../../shared/managed-limits.js'
import {
  parseProjectVerificationBinding,
  projectVerificationDigest,
} from '../../shared/project-verification.js'
import { normalizeIssueReferenceKey, stripManagedIssueTitleEnvelope } from '../pr-description.js'
import { type ActionAuthorization, authorizeAction } from './action-authorization.js'
import {
  handleNativeMergeQueueEviction,
  markReconciledMergeSuccess,
  recordNativeMergeQueueEnqueued,
  resetTaskForMergeBranchSync,
  settleMergeActionSuccess,
  switchDirectMergeToNativeQueue,
} from './action-merge-store.js'
import {
  blockAction,
  claimActionOutbox,
  deferPreflightUnsentDirectMerge,
  deferUncertainObservation,
  executionPermitAvailable,
  executionPermitCanDispatch,
  expireExecutingActions,
  type GatewayBlockAttribution,
  getActionIntent,
  getActionOutbox,
  getActionOutboxMergeSlotBinding,
  getManagedActionTask,
  getRepoBinding,
  hasLiveAuthorityForReconcileInTx,
  isStaleUncertainSettlement,
  issuePermit,
  isTaskControlledOrRevokedOnReconcileInTx,
  listKnownBranchPushHeadShas,
  listUncertainActions,
  markActionExecuting,
  markReconciledFailure,
  markReconciledRetry,
  markReconciledSuccess,
  recordActionPushSucceeded,
  recordDirectMergeDispatchStarted,
  recordUncertainObservationPatch,
  requeueMergeTaskOnLostSlot,
  settleActionFailure,
  settleActionSuccess,
} from './action-store.js'
import { readRootWorkflowBudgetUsageInTx, readTaskAvailableEvidence } from './budget-evidence.js'
import { listDelegationPoliciesInTx } from './decision-store.js'
import { verifyStageEvidenceRecord } from './execution-identity.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import {
  type ActionDispatchMode,
  isKnownDirectMergeAttempt,
  isKnownNativeMergeQueueAttempt,
} from './merge-attempt-mode.js'
import {
  downgradeMergeClaimOnRedline,
  evaluateTaskGovernanceForHead,
  findQualifyingReviewStage,
  type QualifyingReviewGate,
  verifyElevatedReviewGate,
} from './merge-controller.js'
import { classifyMergedObservation, openMergeTargetError } from './merge-observation.js'
import {
  classifyMergeConflict,
  verifyOrRenewMergeSlotForExecutionInTx,
} from './merge-queue-store.js'
import { convergeClosedUnmergedPrTask } from './pr-closed-convergence.js'
import { findOpenPrsForExternalIssueInTx } from './pr-reality-reconciler.js'
import { verifyTaskObligationsForDeliveryInTx } from './requirement-obligations.js'
import { readTaskWorkflowSpecSyncGateInTx } from './spec-supplement-sync.js'
import {
  diffDigest,
  inspectTicketWorktree,
  isAncestor,
  resolveSemanticCommitMessage,
} from './ticket-workspace.js'

export interface ManagedActionGatewayDeps {
  readonly push: GitPushGateway
  readonly pullRequests: PullRequestGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly pullRequestMerge?: PullRequestMergeGateway
  readonly checks?: RequiredCheckGateway
  readonly now?: () => string
  readonly checkTimeoutMs?: number
  /** push_and_pr 只读回查 PR head 暂态滞后时的短退避重试间隔（毫秒）；默认 [1000, 2000, 4000]。 */
  readonly prReadAfterWriteBackoffMs?: readonly number[]
}

// 对账只持有读能力（外加幂等队列撤销接口，不持有 mergePullRequest 写合并权限）；新写入统一回到执行网关的许可路径。
type ManagedActionReadDeps = Pick<
  ManagedActionGatewayDeps,
  'pullRequestStates' | 'checks' | 'checkTimeoutMs' | 'prReadAfterWriteBackoffMs'
> & {
  readonly push: Pick<GitPushGateway, 'inspect'>
  readonly pullRequests: Pick<PullRequestGateway, 'findExistingPullRequest'>
  readonly pullRequestMerge?: Pick<PullRequestMergeGateway, 'dequeuePullRequestMergeQueue'>
}

const DEFAULT_PR_READ_AFTER_WRITE_BACKOFF_MS = [1000, 2000, 4000] as const
const MERGE_QUEUE_REQUEUE_WINDOW_MS = 24 * 3600_000
const MERGE_QUEUE_MAX_AUTO_REQUEUES = 2
const MERGE_QUEUE_REQUEUE_BACKOFF_SECONDS = [60, 180] as const
const MERGE_QUEUE_ALLOWLIST_AUTO_REQUEUE_REASONS = new Set([
  'CHECKS_TIMED_OUT',
  'QUEUE_CLEARED',
  'MERGE_QUEUE_REMOVED',
])
const MERGE_QUEUE_EXPLICIT_NON_TRIGGER_REASONS = new Set([
  'MANUALLY_REMOVED',
  'MERGE_CONFLICT',
  'UNMERGEABLE',
  'FAILED_CHECKS',
  'BRANCH_PROTECTION_FAILURE',
])

/**
 * 确定性检查本地工作树 `.github/workflows/*.{yml,yaml}` 是否存在且全部缺少 `merge_group` 触发器。
 * 支持块级 `merge_group:`、单行 `on: merge_group`、数组 `on: [pull_request, merge_group]` 与列表项 `- merge_group`（#686-9）。
 * 无法读取目录或目录为空时返回 false（宁可不报误诊也不伪造 `merge_group_trigger_missing`）。
 */
function repoWorkflowsMissingMergeGroupTrigger(worktreePath: string | null | undefined): boolean {
  if (!worktreePath) return false
  try {
    const dir = join(worktreePath, '.github', 'workflows')
    const files = readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name))
    if (files.length === 0) return false
    for (const file of files) {
      const raw = readFileSync(join(dir, file), 'utf8')
      const text = raw
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*$/, ''))
        .join('\n')
      if (
        /^\s*merge_group\s*:/m.test(text) ||
        /^\s*on\s*:\s*merge_group\b/m.test(text) ||
        /^\s*on\s*:\s*\[[^\]]*\bmerge_group\b[^\]]*\]/m.test(text) ||
        /^\s*-\s*merge_group\s*$/m.test(text)
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 从 CONFLICT 诊断中抽取不同于 `expectedHeadSha` 的 40 位 SHA，并通过本地 Git 祖先判定确认
 * 它是否为 `expectedHeadSha` 的严格祖先（用于识别 GitHub PR API 读写一致性滞后，而非真实分叉/漂移）。
 */
async function extractStaleAncestorShaFromConflict(
  worktreePath: string,
  expectedHeadSha: string,
  detail: string,
): Promise<string | null> {
  if (!VALID_SHA.test(expectedHeadSha)) return null
  const matches = detail.match(/\b[a-f0-9]{40}\b/gi) ?? []
  const seen = new Set<string>()
  for (const raw of matches) {
    const candidate = raw.toLowerCase()
    if (candidate === expectedHeadSha.toLowerCase() || seen.has(candidate)) continue
    seen.add(candidate)
    if (await isAncestor(worktreePath, candidate, expectedHeadSha)) {
      return candidate
    }
  }
  return null
}

const VALID_SHA = /^[a-f0-9]{40}$/

function stateGatewayFor(deps: {
  readonly pullRequestStates?: PullRequestStateGateway
  readonly pullRequests: object
}): PullRequestStateGateway | undefined {
  if (deps.pullRequestStates !== undefined) return deps.pullRequestStates
  const candidate = deps.pullRequests as Partial<PullRequestStateGateway>
  return typeof candidate.getPullRequest === 'function'
    ? (candidate as PullRequestStateGateway)
    : undefined
}

export function hasConfiguredMergeGateway(deps?: ManagedActionGatewayDeps): boolean {
  return deps !== undefined && mergeGatewayFor(deps) !== undefined
}

function mergeGatewayFor(deps: ManagedActionGatewayDeps): PullRequestMergeGateway | undefined {
  if (deps.pullRequestMerge !== undefined) return deps.pullRequestMerge
  const candidate = deps.pullRequests as Partial<PullRequestMergeGateway>
  return typeof candidate.mergePullRequest === 'function'
    ? (candidate as PullRequestMergeGateway)
    : undefined
}

function dequeueGatewayFor(
  deps: ManagedActionReadDeps | ManagedActionGatewayDeps,
): PullRequestMergeGateway['dequeuePullRequestMergeQueue'] | undefined {
  if (typeof deps.pullRequestMerge?.dequeuePullRequestMergeQueue === 'function') {
    return deps.pullRequestMerge.dequeuePullRequestMergeQueue.bind(deps.pullRequestMerge)
  }
  const candidate = deps.pullRequests as Partial<PullRequestMergeGateway>
  return typeof candidate.dequeuePullRequestMergeQueue === 'function'
    ? candidate.dequeuePullRequestMergeQueue.bind(candidate)
    : undefined
}

function isBehindConflictMessage(detail: string): boolean {
  return /\b(out[- ]of[- ]date|behind|update branch)\b/i.test(detail)
}

function clock(deps: ManagedActionGatewayDeps): string {
  return deps.now?.() ?? new Date().toISOString()
}

function checkDeadline(
  now: string,
  deps: Pick<ManagedActionGatewayDeps, 'checkTimeoutMs'>,
  repoCheckTimeoutMs?: number | null,
): string {
  const timeout =
    typeof repoCheckTimeoutMs === 'number'
      ? resolveCheckTimeoutMs(repoCheckTimeoutMs)
      : (deps.checkTimeoutMs ?? resolveCheckTimeoutMs(null))
  if (!Number.isSafeInteger(timeout) || timeout <= 0)
    throw makeError('SCHEMA_VIOLATION', 'checkTimeoutMs 必须是正整数')
  return new Date(Date.parse(now) + timeout).toISOString()
}

async function pauseGatewayTaskFallback(
  taskId: string,
  detail: string,
  now: string,
  fallbackContext?: {
    readonly outboxId: string
    readonly intentId: string
    readonly action: string
    readonly headSha: string
  },
): Promise<void> {
  await asRole('keel_control', async (c) => {
    const row = (
      await c.query<{ status: string }>(
        'SELECT status FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
        [taskId],
      )
    ).rows[0]
    if (row === undefined || (row.status !== 'WAITING_GATEWAY' && row.status !== 'MERGING')) return
    let resolvedFallback = fallbackContext
    if (resolvedFallback === undefined) {
      const fallbackRow = (
        await c.query<{
          outbox_id: string
          intent_id: string
          action: string
          head_sha: string
        }>(
          `SELECT o.id AS outbox_id, i.id AS intent_id, i.action, i.head_sha
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id=$1 AND o.status='FAILED'
           ORDER BY o.updated_at DESC, o.created_at DESC
           LIMIT 1`,
          [taskId],
        )
      ).rows[0]
      if (fallbackRow !== undefined) {
        resolvedFallback = {
          outboxId: fallbackRow.outbox_id,
          intentId: fallbackRow.intent_id,
          action: fallbackRow.action,
          headSha: fallbackRow.head_sha,
        }
      }
    }
    await c.query(
      `UPDATE managed_ticket_task SET status='PAUSED', last_error=$2, updated_at=$1 WHERE id=$3`,
      [now, `ACTION_FAILED: ${detail}`, taskId],
    )
    if (resolvedFallback !== undefined) {
      await c.query(
        `UPDATE managed_ticket_task SET handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb WHERE id=$1`,
        [
          taskId,
          JSON.stringify({
            gateway_same_head_fallback: {
              outbox_id: resolvedFallback.outboxId,
              intent_id: resolvedFallback.intentId,
              action: resolvedFallback.action,
              head_sha: resolvedFallback.headSha,
              detail: detail.slice(0, 500),
              recorded_at: now,
            },
          }),
        ],
      )
    }
  })
}

function failureSettlementOptions(
  error: KeelError,
  now: string,
  extra: { readonly pauseTask?: boolean } = {},
): {
  readonly pauseTask?: boolean
  readonly operationalFact?: ExternalOperationalFact
  readonly nextAttemptAt?: string
} {
  const hintMs = error.rateLimit?.notBeforeMs ?? error.operationalFact?.retryNotBeforeMs
  const nowMs = Date.parse(now)
  const validFutureHint =
    error.kind === 'HARNESS_UNAVAILABLE' &&
    hintMs !== undefined &&
    Number.isSafeInteger(hintMs) &&
    Number.isFinite(nowMs) &&
    hintMs > nowMs &&
    hintMs - nowMs <= 24 * 60 * 60_000
      ? new Date(hintMs).toISOString()
      : undefined
  return {
    ...extra,
    ...(error.operationalFact === undefined ? {} : { operationalFact: error.operationalFact }),
    ...(validFutureHint === undefined ? {} : { nextAttemptAt: validFutureHint }),
  }
}

function result(
  claim: ManagedActionOutboxClaim,
  status: ManagedActionOutboxRecord['status'],
  extra: Partial<ManagedActionGatewayResult> = {},
): ManagedActionGatewayResult {
  return {
    outboxId: claim.outbox.id,
    taskId: claim.intent.task_id,
    status,
    ...extra,
  }
}

async function revalidate(
  claim: ManagedActionOutboxClaim,
  permitClock: () => string,
  permit?: ManagedExecutionPermit,
  stateGw?: PullRequestStateGateway,
): Promise<
  Result<{ readonly baselineCommit: string; readonly head: string; readonly worktreePath: string }>
> {
  const task = await getManagedActionTask(claim.intent.task_id)
  if (task === null) return err(makeError('NOT_FOUND', '找不到 ticket task'))
  const expectedStatusOk =
    claim.intent.action === 'merge_pr'
      ? task.status === 'MERGING' || task.status === 'WAITING_GATEWAY'
      : task.status === 'WAITING_GATEWAY'
  if (!expectedStatusOk)
    return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不等待 gateway`))
  const repo = await getRepoBinding(claim.intent.repo_id)
  if (repo === null) return err(makeError('NOT_FOUND', '找不到 repo 绑定'))
  if (repo.remote_url !== claim.intent.remote_url)
    return err(makeError('CONFLICT', 'repo remote 已变化，拒绝使用旧 action intent'))
  if (repo.default_branch !== claim.intent.base_branch)
    return err(makeError('CONFLICT', 'repo base branch 已变化，拒绝使用旧 action intent'))
  if (repo.commit_policy_error != null)
    return err(
      makeError('SCHEMA_VIOLATION', `repo commit_policy 语义配置无效：${repo.commit_policy_error}`),
    )
  const worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) return worktree
  if (!worktree.value.clean)
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不干净，拒绝 gateway 动作'))
  if (worktree.value.head !== claim.intent.head_sha)
    return err(
      makeError(
        'CONFLICT',
        `worktree HEAD ${worktree.value.head} 与 intent ${claim.intent.head_sha} 不一致`,
      ),
    )
  if (worktree.value.branch !== claim.intent.head_branch)
    return err(
      makeError(
        'CONFLICT',
        `worktree 分支 ${worktree.value.branch} 与 intent ${claim.intent.head_branch} 不一致`,
      ),
    )
  const diff = await diffDigest(task.worktree_path, task.baseline_commit, worktree.value.head)
  if (!diff.ok) return diff
  if (diff.value !== claim.intent.diff_digest)
    return err(makeError('CONFLICT', 'baseline..HEAD diff 摘要与 intent 不一致'))
  if (claim.intent.action === 'merge_pr') {
    const mergeValid = await validateMergeIntentEvidence(claim, task, repo, diff.value, stateGw)
    if (!mergeValid.ok) return mergeValid
  }
  if (permit !== undefined && !(await executionPermitAvailable(permit.id, permitClock())))
    return err(makeError('CONFLICT', 'ExecutionPermit 的授权、决定或任务控制代次已失效'))
  return ok({
    baselineCommit: task.baseline_commit,
    head: worktree.value.head,
    worktreePath: task.worktree_path,
  })
}

type ApprovedPrTier = 'redline' | 'elevated' | 'commit_policy' | 'normal' | null

interface VerifiedMergeEvidence extends QualifyingReviewGate {
  readonly approvedTier: ApprovedPrTier
}

function readApprovedPrTier(
  handoff: unknown,
  headSha: string,
  resolutionId: string,
): ApprovedPrTier {
  if (typeof handoff !== 'object' || handoff === null || Array.isArray(handoff)) return null
  const approval = (handoff as Record<string, unknown>).pr_decision_approval
  if (typeof approval !== 'object' || approval === null || Array.isArray(approval)) return null
  const record = approval as Record<string, unknown>
  if (record.resolution_id !== resolutionId || record.head_sha !== headSha) return null
  return record.approved_tier === 'redline' ||
    record.approved_tier === 'elevated' ||
    record.approved_tier === 'commit_policy' ||
    record.approved_tier === 'normal'
    ? record.approved_tier
    : null
}

function parseIssueNumberFromRef(externalIssue: string | null | undefined): number | null {
  if (typeof externalIssue !== 'string') return null
  const match = /#([1-9]\d*)$/.exec(externalIssue.trim())
  if (match === null) return null
  const parsed = Number(match[1])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

async function resolveMergeCommitForIntent(
  claim: ManagedActionOutboxClaim,
  task: Awaited<ReturnType<typeof getManagedActionTask>> & object,
  repo: NonNullable<Awaited<ReturnType<typeof getRepoBinding>>>,
): Promise<Result<RenderedMergeCommitMessage>> {
  const dbFacts = await asRole('keel_control', async (c) => {
    const nodeRow = (
      await c.query<{
        id: string
        workflow_id: string
        node_external_issue: string | null
        workflow_external_issue: string | null
        completion_target: 'branch_ready' | 'pr_ready' | 'merged'
        parent_workflow_id: string | null
        graph_node_count: number
      }>(
        `SELECT n.id, n.workflow_id,
                n.external_issue AS node_external_issue,
                w.external_issue AS workflow_external_issue,
                w.completion_target,
                (
                  SELECT NULLIF(b.payload->>'parentWorkflowId', '')
                  FROM managed_workflow_event b
                  WHERE b.workflow_id = w.id AND b.type = 'ManagedWorkflowBound'
                  ORDER BY b.seq ASC LIMIT 1
                ) AS parent_workflow_id,
                (
                  SELECT count(*)::int
                  FROM managed_workflow_node n2
                  WHERE n2.workflow_id = n.workflow_id AND n2.graph_version = n.graph_version
                ) AS graph_node_count
         FROM managed_workflow_node n
         JOIN managed_workflow w ON w.id = n.workflow_id
         WHERE n.ticket_task_id=$1
         ORDER BY n.graph_version DESC LIMIT 1`,
        [task.id],
      )
    ).rows[0]
    const claimRow =
      nodeRow === undefined
        ? undefined
        : (
            await c.query<{ issue_ref: string }>(
              `SELECT issue_ref
               FROM managed_issue_claim
               WHERE (owner_kind='managed_node' AND owner_id=$1)
                  OR (owner_kind='managed_workflow' AND owner_id=$2)
               ORDER BY claimed_at DESC
               LIMIT 1`,
              [nodeRow.id, nodeRow.workflow_id],
            )
          ).rows[0]
    const pushPrRow = (
      await c.query<{ pr_title: string }>(
        `SELECT pr_title FROM managed_action_intent
         WHERE task_id=$1 AND action='push_and_pr' AND head_sha=$2
         ORDER BY created_at DESC LIMIT 1`,
        [task.id, claim.intent.head_sha],
      )
    ).rows[0]
    const nodeIssueNumber = parseIssueNumberFromRef(nodeRow?.node_external_issue)
    const workflowIssueNumber = parseIssueNumberFromRef(nodeRow?.workflow_external_issue)
    const claimedIssueNumber = parseIssueNumberFromRef(claimRow?.issue_ref)
    const issueNumber = nodeIssueNumber ?? claimedIssueNumber ?? workflowIssueNumber ?? null
    const normNodeIssue = normalizeIssueReferenceKey(nodeRow?.node_external_issue, repo.remote_url)
    const normWfIssue = normalizeIssueReferenceKey(
      nodeRow?.workflow_external_issue,
      repo.remote_url,
    )
    const hasDistinctNodeIssue =
      nodeIssueNumber !== null &&
      (normNodeIssue !== null && normWfIssue !== null
        ? normNodeIssue !== normWfIssue
        : nodeRow?.node_external_issue !== nodeRow?.workflow_external_issue)
    const suppressRootAutoClose =
      issueNumber !== null &&
      !hasDistinctNodeIssue &&
      workflowIssueNumber === issueNumber &&
      (nodeRow?.completion_target === 'merged' ||
        (nodeRow?.graph_node_count ?? 1) > 1 ||
        nodeRow?.parent_workflow_id !== null)
    return {
      issueNumber,
      suppressRootAutoClose,
      prTitle: pushPrRow?.pr_title ?? claim.intent.pr_title,
    }
  })
  const fullCommitMsg = await resolveSemanticCommitMessage(
    task.worktree_path,
    claim.intent.head_sha,
    task,
  )
  const latestCommitSubject = fullCommitMsg?.split('\n')[0]
  const rendered = renderMergeCommitMessage(repo.commit_policy, {
    issueNumber: dbFacts.issueNumber,
    issueTitle: stripManagedIssueTitleEnvelope(task.ticket_title),
    prNumber: claim.intent.pr_number ?? 0,
    prTitle: dbFacts.prTitle,
    ...(latestCommitSubject === undefined ? {} : { latestCommitSubject }),
    defaultScope: repo.default_scope_paths?.[0] ?? null,
    taskId: task.id,
    headSha: claim.intent.head_sha,
  })
  if (
    !rendered.ok ||
    !dbFacts.suppressRootAutoClose ||
    dbFacts.issueNumber === null ||
    rendered.value.commitMessage === undefined
  ) {
    return rendered
  }
  const autoClosePattern = new RegExp(
    `(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${dbFacts.issueNumber}\\b`,
    'gi',
  )
  return ok({
    ...rendered.value,
    commitMessage: rendered.value.commitMessage.replace(
      autoClosePattern,
      `Refs #${dbFacts.issueNumber}`,
    ),
  })
}

async function validateMergeIntentEvidence(
  claim: ManagedActionOutboxClaim,
  task: Awaited<ReturnType<typeof getManagedActionTask>> & object,
  repo: NonNullable<Awaited<ReturnType<typeof getRepoBinding>>>,
  diffValue: string,
  stateGw?: PullRequestStateGateway,
): Promise<Result<null>> {
  if (
    claim.intent.pr_number === undefined ||
    claim.intent.merge_method === undefined ||
    claim.intent.review_evidence_digest === undefined ||
    claim.intent.check_evidence_digest === undefined
  ) {
    return err(makeError('SCHEMA_VIOLATION', 'merge_pr 意图缺少 PR 编号、合并方式或门禁摘要'))
  }
  const dbCheck = await asRole(
    'keel_control',
    async (c): Promise<Result<VerifiedMergeEvidence>> => {
      const specSyncGate = await readTaskWorkflowSpecSyncGateInTx(c, task.id)
      if (specSyncGate?.blocking === true) {
        return err(
          makeError(
            'STALE_EVIDENCE',
            specSyncGate.detail ?? '工作流需求同步未读全或失败，禁止签发/执行 merge_pr',
          ),
        )
      }
      const review = await findQualifyingReviewStage(
        c,
        task.id,
        claim.intent.head_sha,
        diffValue,
        claim.intent.review_evidence_digest,
      )
      if (!review.ok) return review
      const verifyRow = (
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
             AND stage='verify'
             AND status IN ('SUCCEEDED','REUSED')
           ORDER BY attempt DESC, started_at DESC
           LIMIT 1`,
          [task.id],
        )
      ).rows[0]
      if (verifyRow === undefined) {
        return err(makeError('STAGE_GATE_FAILED', 'merge_pr 缺少已完成的 verify 阶段证据'))
      }
      const verifiedVerify = verifyStageEvidenceRecord({
        record: verifyRow,
        task,
        expectedStage: 'verify',
        expectedOutputCommit: claim.intent.head_sha,
        expectedDiffDigest: diffValue,
      })
      if (!verifiedVerify.ok) return verifiedVerify
      const binding = parseProjectVerificationBinding(task.project_verification)
      if (!binding.ok) return binding
      const verifyEvObj =
        verifyRow.evidence !== null &&
        typeof verifyRow.evidence === 'object' &&
        !Array.isArray(verifyRow.evidence)
          ? (verifyRow.evidence as Record<string, unknown>)
          : null
      const projectVerif =
        verifyEvObj?.project_verification !== null &&
        typeof verifyEvObj?.project_verification === 'object' &&
        !Array.isArray(verifyEvObj?.project_verification)
          ? (verifyEvObj.project_verification as Record<string, unknown>)
          : null
      if (binding.value !== null) {
        if (
          projectVerif?.status !== 'executed' ||
          projectVerif.contract_digest !== projectVerificationDigest(binding.value)
        ) {
          return err(
            makeError(
              'STAGE_GATE_FAILED',
              '任务绑定了项目验证契约，verify 必须实际执行并匹配 contract_digest 后才允许 merge_pr',
            ),
          )
        }
      } else {
        const verifyResObj =
          verifyRow.result !== null &&
          typeof verifyRow.result === 'object' &&
          !Array.isArray(verifyRow.result)
            ? (verifyRow.result as Record<string, unknown>)
            : null
        const checksArr = Array.isArray(verifyResObj?.checks) ? verifyResObj.checks : []
        const hasPassingCheck =
          checksArr.length > 0 &&
          checksArr.every(
            (chk) =>
              typeof chk === 'object' &&
              chk !== null &&
              (chk as Record<string, unknown>).passed === true &&
              (chk as Record<string, unknown>).exit_code === 0,
          )
        if (!hasPassingCheck) {
          return err(makeError('STAGE_GATE_FAILED', 'verify 缺少有效的通过 checks 证据'))
        }
      }
      const check = await c.query<{ pr_number: number }>(
        `SELECT pr_number FROM managed_check_target
       WHERE task_id=$1
         AND head_sha=$2
         AND status='READY'
         AND evidence_digest=$3
       ORDER BY created_at DESC
       LIMIT 1`,
        [task.id, claim.intent.head_sha, claim.intent.check_evidence_digest],
      )
      if (check.rows[0] === undefined || check.rows[0].pr_number !== claim.intent.pr_number) {
        return err(
          makeError('STALE_EVIDENCE', 'merge_pr 缺少与当前提交和 PR 匹配的 READY check 证据'),
        )
      }
      let approvedTier: ApprovedPrTier = null
      let approvedActionCategory: string | null = null
      if (claim.intent.decision !== undefined) {
        const decRow = await c.query<{ action_category: string }>(
          `SELECT r.action_category
         FROM managed_decision_request r
         JOIN managed_decision_resolution res
           ON res.request_id=r.id AND res.request_revision=r.revision
         WHERE r.id=$1
           AND r.revision=$2
           AND res.id=$3
           AND r.managed_ticket_task_id=$4
           AND r.status='RESOLVED'
           AND res.disposition='human_confirmed'
           AND res.context_digest=$5
         LIMIT 1`,
          [
            claim.intent.decision.request_id,
            claim.intent.decision.request_revision,
            claim.intent.decision.resolution_id,
            task.id,
            claim.intent.decision.digest,
          ],
        )
        if (decRow.rowCount === 1) {
          approvedActionCategory = decRow.rows[0]?.action_category ?? null
          approvedTier = readApprovedPrTier(
            task.handoff,
            claim.intent.head_sha,
            claim.intent.decision.resolution_id,
          )
        }
      }
      if (approvedActionCategory !== 'merge_pr.spec_supplement_limit') {
        const obligationCheck = await verifyTaskObligationsForDeliveryInTx(c, {
          taskId: task.id,
          headSha: claim.intent.head_sha,
          diffDigest: diffValue,
          ...(approvedActionCategory !== null ? { allowHumanApprovedMissingReceipt: true } : {}),
        })
        if (!obligationCheck.ok) return obligationCheck
      }
      return ok({ ...review.value, approvedTier })
    },
  )
  if (!dbCheck.ok) return dbCheck

  let prFiles: readonly PullRequestFile[] | undefined
  if (stateGw?.listPullRequestFiles !== undefined) {
    const listed = await stateGw.listPullRequestFiles({
      repoId: claim.intent.repo_id,
      remoteUrl: claim.intent.remote_url,
      number: claim.intent.pr_number,
    })
    if (!listed.ok) return listed
    prFiles = listed.value
  }
  const governance = await evaluateTaskGovernanceForHead(
    task,
    repo,
    claim.intent.head_sha,
    prFiles,
    { liveBaseSha: claim.intent.base_sha ?? null },
  )
  if (!governance.ok) return governance
  if (governance.value.tier === 'redline') {
    if (dbCheck.value.approvedTier !== 'redline') {
      return err(
        makeError(
          'PERMISSION_DENIED',
          `REDLINE_DOWNGRADE: ${governance.value.redline.reasons.join('; ')}`,
        ),
      )
    }
  } else if (governance.value.tier === 'elevated') {
    if (dbCheck.value.approvedTier !== 'elevated' && dbCheck.value.approvedTier !== 'redline') {
      const elevatedCheck = verifyElevatedReviewGate(
        dbCheck.value.elevatedReviewGate,
        claim.intent.head_sha,
        diffValue,
        repo,
        task.handoff,
      )
      if (!elevatedCheck.ok) {
        const preview = governance.value.matchedFiles.slice(0, 5).join(', ')
        const suffix =
          governance.value.matchedFiles.length > 5
            ? ` 等 ${governance.value.matchedFiles.length} 个文件`
            : ''
        return err(
          makeError(
            'PERMISSION_DENIED',
            `ELEVATED_DOWNGRADE: 命中加审路径（${preview}${suffix}）；${elevatedCheck.error.detail}`,
          ),
        )
      }
    }
  }
  if (dbCheck.value.approvedTier !== 'commit_policy') {
    const renderedCommit = await resolveMergeCommitForIntent(claim, task, repo)
    if (!renderedCommit.ok) {
      return err(
        makeError('PERMISSION_DENIED', `COMMIT_POLICY_DOWNGRADE: ${renderedCommit.error.detail}`),
      )
    }
  }
  return ok(null)
}

async function authorize(
  claim: ManagedActionOutboxClaim,
  now: string,
): Promise<Result<Extract<ActionAuthorization, { ok: true }>>> {
  return asRole('keel_control', async (c) => {
    const policies = await listDelegationPoliciesInTx(c, claim.intent.project_id)
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
      taskId: claim.intent.task_id,
      now,
    })
    const availableEvidence = await readTaskAvailableEvidence(c, {
      taskId: claim.intent.task_id,
      headSha: claim.intent.head_sha,
      diffDigest: claim.intent.diff_digest,
    })
    const decision = authorizeAction(
      {
        project_id: claim.intent.project_id,
        action: claim.intent.action,
        environment: claim.intent.environment,
        reversibility: claim.intent.reversibility,
        affected_resources: claim.intent.affected_resources,
        ...(claim.intent.project_required_checks === undefined
          ? {}
          : { project_required_checks: claim.intent.project_required_checks }),
        attempts: claim.outbox.attempts,
        usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
        available_evidence: availableEvidence,
        now,
      },
      policies,
    )
    if (!decision.ok) return err(makeError('PERMISSION_DENIED', decision.reason))
    return ok(decision)
  })
}

function definiteFailure(kind: string): boolean {
  return ['AUTH_FAILED', 'PERMISSION_DENIED', 'CONFLICT', 'SCHEMA_VIOLATION', 'NOT_FOUND'].includes(
    kind,
  )
}

async function resolveCheckTargetPrUrl(
  taskId: string,
  headSha: string,
  prNumber: number,
  fallbackRemoteOrUrl: string | null,
): Promise<string> {
  const row = await asRole('keel_control', async (c) => {
    const found = await c.query<{ pr_url: string }>(
      `SELECT pr_url FROM managed_check_target
       WHERE task_id=$1 AND head_sha=$2 AND status='READY'
       ORDER BY created_at DESC LIMIT 1`,
      [taskId, headSha],
    )
    return found.rows[0]?.pr_url ?? null
  })
  if (row !== null) return row
  if (fallbackRemoteOrUrl !== null) {
    if (/\/pull\/\d+$/.test(fallbackRemoteOrUrl)) return fallbackRemoteOrUrl
    const parsed = parseRemoteUrl(fallbackRemoteOrUrl)
    if (parsed.ok) return pullRequestUrlFor(parsed.value, prNumber)
    return fallbackRemoteOrUrl
  }
  return `pulls/${prNumber}`
}

async function cleanupBranchBestEffort(
  mergeGw: PullRequestMergeGateway | undefined,
  claim: ManagedActionOutboxClaim,
): Promise<boolean> {
  if (claim.intent.delete_branch !== true || mergeGw?.deleteBranch === undefined) return false
  const deleted = await mergeGw.deleteBranch({
    repoId: claim.intent.repo_id,
    remoteUrl: claim.intent.remote_url,
    branch: claim.intent.head_branch,
  })
  return deleted.ok && deleted.value
}

async function repoExplicitGitRemoteTimeoutOption(
  repoId: string,
): Promise<{ readonly timeoutMs?: number }> {
  const repo = await getRepoBinding(repoId)
  if (repo?.git_remote_timeout_ms === null || repo?.git_remote_timeout_ms === undefined) {
    return {}
  }
  return { timeoutMs: resolveGitRemoteTimeoutMs(repo.git_remote_timeout_ms) }
}

async function handleMergeBranchBehind(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  worktreePath: string,
  now: string,
  fallbackDetail: string,
): Promise<Result<ManagedActionGatewayResult>> {
  const timeoutOpt = await repoExplicitGitRemoteTimeoutOption(claim.intent.repo_id)
  const synced = await syncTicketBranchWithBase({
    worktreePath,
    remoteUrl: claim.intent.remote_url,
    baseBranch: claim.intent.base_branch,
    headBranch: claim.intent.head_branch,
    ...timeoutOpt,
  })
  if (!synced.ok) {
    const status = definiteFailure(synced.error.kind) ? 'FAILED' : 'UNCERTAIN'
    const settled = await settleActionFailure(claim, permit, status, synced.error.detail, now)
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: synced.error.detail }))
  }
  if (synced.value.status === 'up_to_date') {
    const settled = await settleActionFailure(claim, permit, 'FAILED', fallbackDetail, now)
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: fallbackDetail }))
  }
  const reset = await resetTaskForMergeBranchSync(claim, permit, synced.value, now)
  if (!reset.ok) return reset
  return ok(
    result(claim, 'FAILED', {
      error:
        synced.value.status === 'synced'
          ? `PR 分支落后于基线，已本地合并基线并退回 verify 重跑：${synced.value.headSha}`
          : `PR 分支落后且存在合并冲突（${synced.value.conflictFiles.join(', ')}），已退回 execute`,
    }),
  )
}

async function acquireExecutingPermit(
  claim: ManagedActionOutboxClaim,
  now: string,
  dispatchMode: ActionDispatchMode,
  stateGw?: PullRequestStateGateway,
): Promise<
  | {
      readonly ok: true
      readonly permit: ManagedExecutionPermit
      readonly worktreePath: string
      readonly executingClaim: ManagedActionOutboxClaim
    }
  | { readonly ok: false; readonly response: Result<ManagedActionGatewayResult> }
> {
  const valid = await revalidate(claim, () => now, undefined, stateGw)
  if (!valid.ok) {
    const isRedline = valid.error.detail.startsWith('REDLINE_DOWNGRADE:')
    const isElevated = valid.error.detail.startsWith('ELEVATED_DOWNGRADE:')
    const isCommitPolicy = valid.error.detail.startsWith('COMMIT_POLICY_DOWNGRADE:')
    if (claim.intent.action === 'merge_pr' && (isRedline || isElevated || isCommitPolicy)) {
      const task = await getManagedActionTask(claim.intent.task_id)
      const repo = await getRepoBinding(claim.intent.repo_id)
      if (task !== null && repo !== null && claim.intent.pr_number !== undefined) {
        const prFilesResult =
          stateGw?.listPullRequestFiles === undefined
            ? undefined
            : await stateGw.listPullRequestFiles({
                repoId: claim.intent.repo_id,
                remoteUrl: claim.intent.remote_url,
                number: claim.intent.pr_number,
              })
        const governance = await evaluateTaskGovernanceForHead(
          task,
          repo,
          claim.intent.head_sha,
          prFilesResult?.ok ? prFilesResult.value : undefined,
          { liveBaseSha: claim.intent.base_sha ?? null },
        )
        const prUrl = await resolveCheckTargetPrUrl(
          claim.intent.task_id,
          claim.intent.head_sha,
          claim.intent.pr_number,
          claim.outbox.remote_url,
        )
        const matchedFiles = isCommitPolicy
          ? []
          : governance.ok && governance.value.tier === 'redline'
            ? governance.value.redline.matchedFiles
            : governance.ok && governance.value.tier === 'elevated'
              ? governance.value.matchedFiles
              : []
        const reasons =
          !isCommitPolicy && governance.ok && governance.value.tier === 'redline'
            ? governance.value.redline.reasons
            : [valid.error.detail.replace(/^(?:REDLINE|ELEVATED|COMMIT_POLICY)_DOWNGRADE:\s*/, '')]
        const decision = await downgradeMergeClaimOnRedline(
          claim,
          {
            prNumber: claim.intent.pr_number,
            prUrl,
            headSha: claim.intent.head_sha,
            headBranch: claim.intent.head_branch,
            baseBranch: claim.intent.base_branch,
            remoteUrl: claim.intent.remote_url,
            reasons,
            matchedFiles,
            fileCount: governance.ok ? governance.value.fileCount : 0,
            actionCategory: isElevated
              ? 'merge_pr.elevated_review'
              : isCommitPolicy
                ? 'merge_pr.commit_policy'
                : 'merge_pr.redline',
          },
          now,
        )
        if (!decision.ok) return { ok: false, response: decision }
        return { ok: false, response: ok(result(claim, 'BLOCKED', { error: valid.error.detail })) }
      }
    }
    const blockAttribution: GatewayBlockAttribution =
      valid.error.kind === 'WORKSPACE_ERROR' || valid.error.kind === 'HARNESS_UNAVAILABLE'
        ? 'technical_precondition'
        : 'authority_or_budget'
    const blocked = await blockAction(claim, valid.error.detail, now, blockAttribution)
    if (!blocked.ok) return { ok: false, response: blocked }
    return {
      ok: false,
      response: ok(result(claim, blocked.value.status, { error: valid.error.detail })),
    }
  }

  const authorization = await authorize(claim, now)
  if (!authorization.ok) {
    const blocked = await blockAction(claim, authorization.error.detail, now)
    if (!blocked.ok) return { ok: false, response: blocked }
    return {
      ok: false,
      response: ok(result(claim, blocked.value.status, { error: authorization.error.detail })),
    }
  }

  let permit: ManagedExecutionPermit
  try {
    permit = await issuePermit(claim, authorization.value, now)
  } catch (error) {
    return {
      ok: false,
      response: err(
        makeError('CONFLICT', error instanceof Error ? error.message : '无法签发 ExecutionPermit'),
      ),
    }
  }
  const executing = await markActionExecuting(claim, permit, now, dispatchMode)
  if (!executing.ok) {
    const blocked = await blockAction(claim, executing.error.detail, now)
    if (!blocked.ok) return { ok: false, response: blocked }
    return {
      ok: false,
      response: ok(result(claim, blocked.value.status, { error: executing.error.detail })),
    }
  }

  const afterPermit = await revalidate(claim, () => now, permit)
  if (!afterPermit.ok) {
    const settled = await settleActionFailure(
      claim,
      permit,
      'FAILED',
      `permit 后事实变化：${afterPermit.error.detail}`,
      now,
    )
    if (!settled.ok) return { ok: false, response: settled }
    return {
      ok: false,
      response: ok(result(claim, settled.value.status, { error: afterPermit.error.detail })),
    }
  }

  return {
    ok: true,
    permit,
    worktreePath: afterPermit.value.worktreePath,
    executingClaim: { ...claim, outbox: executing.value },
  }
}

function isMergeQueueRequiredDetail(detail: string): boolean {
  return /merge queue|must be made through the merge queue|added to the merge queue|via a merge queue/i.test(
    detail,
  )
}

function buildQueueObservationFromSnapshot(
  mq: Extract<
    import('../../contracts/pull-request-state.js').PullRequestMergeQueueSnapshot,
    { readonly state: 'observed' }
  >,
  membershipState: 'queued' | 'not_queued',
  entryState: string | undefined,
  now: string,
) {
  const group = mq.mergeGroup
  const failedChecks =
    group.state === 'observed'
      ? group.checks
          .filter(
            (c) =>
              c.conclusion !== null &&
              c.conclusion !== 'SUCCESS' &&
              c.conclusion !== 'NEUTRAL' &&
              c.conclusion !== 'SKIPPED',
          )
          .map((c) => ({
            name: c.name,
            kind: c.kind,
            status: c.status,
            conclusion: c.conclusion,
          }))
      : []
  return {
    state: membershipState,
    ...(entryState === undefined ? {} : { entry_state: entryState }),
    merge_group_state: group.state,
    ...(group.state === 'observed'
      ? {
          merge_group_head_oid: group.headCommitOid,
          merge_group_base_oid: group.baseCommitOid ?? null,
          ...(group.rollupState === undefined ? {} : { rollup_state: group.rollupState }),
          total_count: group.checks.length,
          failed_checks: failedChecks,
        }
      : {}),
    head_sha: mq.headSha,
    base_branch: mq.baseBranch,
    observed_at: now,
  }
}

function nextUncertainDueAt(now: string, notBeforeMs = Number.NEGATIVE_INFINITY): string {
  return new Date(
    Math.max(Date.parse(now) + MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS, notBeforeMs),
  ).toISOString()
}

async function settleExecutingMergeObservation(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
  observed: PullRequestState,
  prNumber: number,
  mergeMethod: NonNullable<ManagedActionOutboxClaim['intent']['merge_method']>,
  now: string,
): Promise<Result<ManagedActionGatewayResult>> {
  const evidence = classifyMergedObservation(observed, {
    prNumber,
    headSha: claim.intent.head_sha,
    baseBranch: claim.intent.base_branch,
  })
  if (evidence.kind !== 'exact') {
    const status = evidence.kind === 'contradictory_head' ? 'FAILED' : 'UNCERTAIN'
    const unsettled = await settleActionFailure(claim, permit, status, evidence.detail, now)
    if (!unsettled.ok) return unsettled
    return ok(result(claim, unsettled.value.status, { error: evidence.detail }))
  }
  // 只核销已观察的事实；看到合并不产生新的远端清理权限。
  const settled = await settleMergeActionSuccess(
    claim,
    permit,
    {
      prNumber,
      prUrl: evidence.url,
      mergeSha: evidence.mergeSha,
      mergeMethod,
      branchDeleted: false,
    },
    now,
  )
  if (!settled.ok) return settled
  return ok(result(claim, settled.value.status, { prNumber, prUrl: evidence.url }))
}

async function executeMergeClaim(
  claim: ManagedActionOutboxClaim,
  deps: ManagedActionGatewayDeps,
  now: string,
): Promise<Result<ManagedActionGatewayResult>> {
  const mergeGw = mergeGatewayFor(deps)
  if (mergeGw === undefined) {
    const reason = 'ActionGateway 未配置 PullRequestMergeGateway'
    const blocked = await blockAction(claim, reason, now)
    if (!blocked.ok) return blocked
    return ok(result(claim, blocked.value.status, { error: reason }))
  }

  const slotCheck = await asRole('keel_control', async (c) => {
    const binding = await getActionOutboxMergeSlotBinding(claim.outbox.id, c)
    return verifyOrRenewMergeSlotForExecutionInTx(c, {
      repoId: claim.intent.repo_id,
      baseBranch: claim.intent.base_branch,
      holderTaskId: claim.intent.task_id,
      intentId: claim.intent.id,
      outboxId: claim.outbox.id,
      holderHeadSha: claim.intent.head_sha,
      baseSha: claim.intent.base_sha ?? null,
      integrationTreeSha: claim.intent.integration_tree_sha ?? null,
      expectedLeaseToken: binding.leaseToken,
      expectedGeneration: binding.leaseGeneration,
      now,
    })
  })
  if (!slotCheck.ok) {
    const requeued = await requeueMergeTaskOnLostSlot(claim, slotCheck.detail, now)
    if (!requeued.ok) return requeued
    return ok(result(claim, requeued.value.status, { error: slotCheck.detail }))
  }

  const stateGw = stateGatewayFor(deps)
  const prNumber = claim.intent.pr_number
  const mergeMethod = claim.intent.merge_method
  const supportsNativeEnqueue = typeof mergeGw.enqueuePullRequestMergeQueue === 'function'
  let dispatchMode: 'legacy_direct' | 'native_merge_queue' = 'legacy_direct'
  if (supportsNativeEnqueue) {
    if (isKnownNativeMergeQueueAttempt(claim)) {
      dispatchMode = 'native_merge_queue'
    } else {
      const taskPreview = await getManagedActionTask(claim.intent.task_id)
      const handoffObj =
        taskPreview !== null &&
        typeof taskPreview.handoff === 'object' &&
        taskPreview.handoff !== null
          ? (taskPreview.handoff as Record<string, unknown>)
          : null
      const assuranceObj =
        handoffObj !== null &&
        typeof handoffObj.integration_assurance === 'object' &&
        handoffObj.integration_assurance !== null
          ? (handoffObj.integration_assurance as Record<string, unknown>)
          : null
      const assuranceMode = typeof assuranceObj?.mode === 'string' ? assuranceObj.mode : undefined
      const nativeEnabled = assuranceObj?.native_merge_queue_enabled === true
      if (nativeEnabled || assuranceMode === 'native_merge_queue') {
        dispatchMode = 'native_merge_queue'
      } else if (
        (assuranceObj === null || assuranceMode === 'rest_expected_head_unverified') &&
        prNumber !== undefined &&
        typeof stateGw?.readPullRequestMergeQueue === 'function'
      ) {
        const probeSnap = await stateGw.readPullRequestMergeQueue({
          repoId: claim.intent.repo_id,
          remoteUrl: claim.intent.remote_url,
          number: prNumber,
          expected: {
            headSha: claim.intent.head_sha,
            baseBranch: claim.intent.base_branch,
          },
        })
        if (
          probeSnap.ok &&
          probeSnap.value.state === 'observed' &&
          (probeSnap.value.branchCapability === 'enabled' ||
            probeSnap.value.membership.state === 'queued')
        ) {
          dispatchMode = 'native_merge_queue'
        }
      }
    }
  }

  const acquired = await acquireExecutingPermit(claim, now, dispatchMode, stateGw)
  if (!acquired.ok) return acquired.response
  const { permit, worktreePath, executingClaim } = acquired

  if (prNumber === undefined || mergeMethod === undefined) {
    const settled = await settleActionFailure(
      executingClaim,
      permit,
      'FAILED',
      'merge_pr 缺少 PR 参数',
      now,
    )
    if (!settled.ok) return settled
    return ok(result(executingClaim, settled.value.status, { error: 'merge_pr 缺少 PR 参数' }))
  }

  let prUrl: string | undefined
  let prMergeable: boolean | null | undefined
  let prMergeableState: string | null | undefined
  if (stateGw !== undefined) {
    const pr = await stateGw.getPullRequest({
      repoId: claim.intent.repo_id,
      remoteUrl: claim.intent.remote_url,
      number: prNumber,
    })
    if (!pr.ok) {
      if (!definiteFailure(pr.error.kind) && dispatchMode === 'legacy_direct') {
        const deferred = await deferPreflightUnsentDirectMerge(
          executingClaim,
          permit,
          pr.error.detail,
          now,
          failureSettlementOptions(pr.error, now),
        )
        if (!deferred.ok) return deferred
        return ok(result(executingClaim, deferred.value.status, { error: pr.error.detail }))
      }
      const status = definiteFailure(pr.error.kind) ? 'FAILED' : 'UNCERTAIN'
      const settled = await settleActionFailure(
        executingClaim,
        permit,
        status,
        pr.error.detail,
        now,
        failureSettlementOptions(pr.error, now),
      )
      if (!settled.ok) return settled
      return ok(result(executingClaim, settled.value.status, { error: pr.error.detail }))
    }
    prUrl = pr.value.url
    prMergeable = pr.value.mergeable
    prMergeableState = pr.value.mergeableState
    if (pr.value.merged)
      return settleExecutingMergeObservation(
        executingClaim,
        permit,
        pr.value,
        prNumber,
        mergeMethod,
        now,
      )
    if (pr.value.state === 'closed') {
      const detail = `PR_CLOSED_UNMERGED: PR #${prNumber} 已关闭且未合并`
      const settled = await settleActionFailure(executingClaim, permit, 'FAILED', detail, now, {
        pauseTask: false,
      })
      if (!settled.ok) return settled
      const converged = await convergeClosedUnmergedPrTask({
        taskId: executingClaim.intent.task_id,
        prNumber,
        prUrl,
        detail,
        source: 'action_gateway',
        now,
      })
      if (!converged.ok || (!converged.value.converged && !converged.value.alreadyTerminal)) {
        await pauseGatewayTaskFallback(executingClaim.intent.task_id, detail, now)
      }
      return ok(result(executingClaim, settled.value.status, { error: detail }))
    }
    const targetError = openMergeTargetError(pr.value.baseBranch, claim.intent.base_branch)
    if (targetError !== null) {
      const status = targetError.kind === 'STALE_EVIDENCE' ? 'FAILED' : 'UNCERTAIN'
      const settled = await settleActionFailure(
        executingClaim,
        permit,
        status,
        targetError.detail,
        now,
      )
      if (!settled.ok) return settled
      return ok(result(executingClaim, settled.value.status, { error: targetError.detail }))
    }
    if (pr.value.headSha !== claim.intent.head_sha) {
      const detail = `PR #${prNumber} head SHA ${pr.value.headSha ?? '未知'} 与 intent ${claim.intent.head_sha} 不一致`
      const settled = await settleActionFailure(executingClaim, permit, 'FAILED', detail, now, {
        pauseTask: false,
      })
      if (!settled.ok) return settled
      const reconciled = await reconcileTicketHeadDrift({
        taskId: claim.intent.task_id,
        remoteUrl: claim.intent.remote_url,
        baseBranch: claim.intent.base_branch,
        headBranch: claim.intent.head_branch,
        prNumber,
        trigger: 'merge_pr',
        pullRequestStates: stateGw,
        now,
      })
      if (!reconciled.ok) return reconciled
      if (reconciled.value.outcome === 'unchanged') {
        await pauseGatewayTaskFallback(claim.intent.task_id, detail, now)
      }
      return ok(result(executingClaim, settled.value.status, { error: detail }))
    }
    const hasConflict = pr.value.mergeable === false || pr.value.mergeableState === 'dirty'
    if (dispatchMode === 'native_merge_queue') {
      if (hasConflict) {
        return handleMergeBranchBehind(
          executingClaim,
          permit,
          worktreePath,
          now,
          `PR #${prNumber} 在入队前存在合并冲突（mergeableState=${pr.value.mergeableState ?? 'dirty'}）`,
        )
      }
    } else {
      const baseShaDrifted =
        claim.intent.base_sha !== undefined &&
        pr.value.baseSha !== undefined &&
        pr.value.baseSha !== null &&
        pr.value.baseSha !== claim.intent.base_sha
      const baseNotIntegrated =
        pr.value.baseSha !== undefined &&
        pr.value.baseSha !== null &&
        VALID_SHA.test(pr.value.baseSha) &&
        !(await isAncestor(worktreePath, pr.value.baseSha, claim.intent.head_sha))
      if (pr.value.mergeableState === 'behind' || baseShaDrifted || baseNotIntegrated) {
        return handleMergeBranchBehind(
          executingClaim,
          permit,
          worktreePath,
          now,
          baseShaDrifted
            ? `PR #${prNumber} base SHA 从 ${claim.intent.base_sha} 漂移至 ${pr.value.baseSha}`
            : baseNotIntegrated
              ? `PR #${prNumber} 当前提交 ${claim.intent.head_sha} 尚未集成远端最新基线 ${pr.value.baseSha}`
              : `PR #${prNumber} mergeableState=behind`,
        )
      }
    }
  } else {
    const reason = 'ActionGateway 未配置 PullRequestStateGateway，无法核验当前 PR 目标分支'
    const settled = await settleActionFailure(executingClaim, permit, 'UNCERTAIN', reason, now)
    if (!settled.ok) return settled
    return ok(result(executingClaim, settled.value.status, { error: reason }))
  }

  if (dispatchMode === 'native_merge_queue' && mergeGw.enqueuePullRequestMergeQueue !== undefined) {
    if (typeof stateGw.readPullRequestMergeQueue === 'function') {
      const existingMq = await stateGw.readPullRequestMergeQueue({
        repoId: claim.intent.repo_id,
        remoteUrl: claim.intent.remote_url,
        number: prNumber,
        expected: {
          headSha: claim.intent.head_sha,
          baseBranch: claim.intent.base_branch,
        },
      })
      if (
        existingMq.ok &&
        existingMq.value.state === 'observed' &&
        existingMq.value.membership.state === 'queued'
      ) {
        const recorded = await recordNativeMergeQueueEnqueued(
          executingClaim,
          permit,
          {
            state: 'already_queued',
            entryId: null,
            entryState: existingMq.value.membership.entryState,
            position: null,
            headSha: existingMq.value.headSha,
            baseBranch: existingMq.value.baseBranch,
          },
          nextUncertainDueAt(now),
          now,
        )
        if (!recorded.ok) return recorded
        return ok(
          result(executingClaim, recorded.value.status, {
            prNumber,
            ...(prUrl === undefined ? {} : { prUrl }),
          }),
        )
      }
    }
    const enq = await mergeGw.enqueuePullRequestMergeQueue({
      repoId: claim.intent.repo_id,
      remoteUrl: claim.intent.remote_url,
      prNumber,
      expectedHeadSha: claim.intent.head_sha,
      expectedBaseBranch: claim.intent.base_branch,
    })
    if (!enq.ok) {
      const afterPr = await stateGw.getPullRequest({
        repoId: claim.intent.repo_id,
        remoteUrl: claim.intent.remote_url,
        number: prNumber,
      })
      if (afterPr.ok && afterPr.value.merged) {
        return settleExecutingMergeObservation(
          executingClaim,
          permit,
          afterPr.value,
          prNumber,
          mergeMethod,
          now,
        )
      }
      const fact = enq.error.operationalFact
      const explicitNonDispatchedRejection = fact?.remoteEffectUnknown === false
      if (explicitNonDispatchedRejection) {
        const errDetail = enq.error.detail
        if (
          /\b(?:merge conflict|conflicts?|not mergeable|unmergeable|branch is behind|out-of-date)\b/i.test(
            errDetail,
          )
        ) {
          return handleMergeBranchBehind(executingClaim, permit, worktreePath, now, errDetail)
        }
        if (
          /(?:required status check|status checks?|checks?\b.*(?:fail|failing|failed|pending|expected|missing|required|not successful))/i.test(
            errDetail,
          )
        ) {
          let failedChecks: Array<{
            readonly name: string
            readonly source: 'check_run' | 'commit_status' | 'none'
            readonly conclusion: string
            readonly detailsUrl: string | null
            readonly summary?: string
          }> = []
          if (deps.checks !== undefined) {
            const checkSnap = await deps.checks
              .observeRequiredChecks({
                repoId: claim.intent.repo_id,
                remoteUrl: claim.intent.remote_url,
                prNumber,
                expectedHeadSha: claim.intent.head_sha,
                requiredChecks: [...(claim.intent.project_required_checks ?? [])],
                observedAt: now,
              })
              .catch(() => null)
            if (checkSnap?.ok) {
              failedChecks = checkSnap.value.checks
                .filter(
                  (item) =>
                    item.conclusion === null ||
                    !['success', 'neutral', 'skipped'].includes(item.conclusion.toLowerCase()),
                )
                .map((item) => ({
                  name: item.name,
                  source:
                    item.source === 'commit_status'
                      ? ('commit_status' as const)
                      : ('check_run' as const),
                  conclusion: item.conclusion ?? 'PENDING',
                  detailsUrl: item.detailsUrl ?? prUrl ?? null,
                }))
            }
          }
          if (failedChecks.length === 0) {
            failedChecks = [
              {
                name: 'merge_queue_required_checks',
                source: 'check_run',
                conclusion: 'FAILURE',
                detailsUrl: prUrl ?? null,
                summary: errDetail,
              },
            ]
          }
          const rejected = await handleNativeMergeQueueEviction(
            executingClaim,
            {
              kind: 'checks_failed',
              triggerMissing: false,
              failedChecks,
              reason: `PR #${prNumber} 入队被 GitHub 因必需状态检查未满足明确拒绝：${errDetail}`,
            },
            now,
            {
              permit,
              ...(fact === undefined ? {} : { operationalFact: fact }),
            },
          )
          if (!rejected.ok) return rejected
          return ok(
            result(
              executingClaim,
              rejected.value.status,
              rejected.value.last_error === null ? {} : { error: rejected.value.last_error },
            ),
          )
        }
      }
      const deniedBeforeSend =
        fact?.category === 'dispatch_denied_before_send' && fact.remoteEffectUnknown === false
      const definite =
        fact?.remoteEffectUnknown !== true &&
        (explicitNonDispatchedRejection || deniedBeforeSend || definiteFailure(enq.error.kind))
      const status = definite ? 'FAILED' : 'UNCERTAIN'
      const settled = await settleActionFailure(
        executingClaim,
        permit,
        status,
        enq.error.detail,
        now,
        {
          ...(status === 'UNCERTAIN' ? { pauseTask: false } : {}),
          ...failureSettlementOptions(enq.error, now),
        },
      )
      if (!settled.ok) return settled
      return ok(result(executingClaim, settled.value.status, { error: enq.error.detail }))
    }
    const recorded = await recordNativeMergeQueueEnqueued(
      executingClaim,
      permit,
      enq.value,
      nextUncertainDueAt(now),
      now,
    )
    if (!recorded.ok) return recorded
    return ok(
      result(executingClaim, recorded.value.status, {
        prNumber,
        ...(prUrl === undefined ? {} : { prUrl }),
      }),
    )
  }

  const taskForMerge = await getManagedActionTask(claim.intent.task_id)
  const repoForMerge = await getRepoBinding(claim.intent.repo_id)
  const approvedTierForMerge =
    taskForMerge !== null && claim.intent.decision?.resolution_id !== undefined
      ? readApprovedPrTier(
          taskForMerge.handoff,
          claim.intent.head_sha,
          claim.intent.decision.resolution_id,
        )
      : null
  let renderedMergeCommit: RenderedMergeCommitMessage = {}
  if (taskForMerge !== null && repoForMerge !== null) {
    const commitRendered = await resolveMergeCommitForIntent(claim, taskForMerge, repoForMerge)
    if (!commitRendered.ok) {
      if (approvedTierForMerge !== 'commit_policy') {
        const settled = await settleActionFailure(
          claim,
          permit,
          'FAILED',
          `COMMIT_POLICY_DOWNGRADE: ${commitRendered.error.detail}`,
          now,
        )
        if (!settled.ok) return settled
        return ok(result(claim, settled.value.status, { error: commitRendered.error.detail }))
      }
    } else {
      renderedMergeCommit = commitRendered.value
    }
  }

  const dispatchNow = clock(deps)
  const dispatchStarted = await recordDirectMergeDispatchStarted(
    executingClaim,
    permit,
    dispatchNow,
  )
  if (!dispatchStarted.ok) {
    const settled = await settleActionFailure(
      executingClaim,
      permit,
      'FAILED',
      dispatchStarted.error.detail,
      dispatchNow,
    )
    if (!settled.ok) return dispatchStarted
    return ok(result(executingClaim, settled.value.status, { error: dispatchStarted.error.detail }))
  }
  const dispatchedClaim: ManagedActionOutboxClaim = {
    ...executingClaim,
    outbox: dispatchStarted.value,
  }

  const merged = await mergeGw.mergePullRequest({
    repoId: dispatchedClaim.intent.repo_id,
    remoteUrl: dispatchedClaim.intent.remote_url,
    prNumber,
    expectedHeadSha: dispatchedClaim.intent.head_sha,
    mergeMethod,
    ...(renderedMergeCommit.commitTitle === undefined
      ? {}
      : { commitTitle: renderedMergeCommit.commitTitle }),
    ...(renderedMergeCommit.commitMessage === undefined
      ? {}
      : { commitMessage: renderedMergeCommit.commitMessage }),
  })
  if (!merged.ok) {
    if (stateGw !== undefined) {
      const afterPr = await stateGw.getPullRequest({
        repoId: dispatchedClaim.intent.repo_id,
        remoteUrl: dispatchedClaim.intent.remote_url,
        number: prNumber,
      })
      if (afterPr.ok && afterPr.value.merged)
        return settleExecutingMergeObservation(
          dispatchedClaim,
          permit,
          afterPr.value,
          prNumber,
          mergeMethod,
          now,
        )
      if (afterPr.ok && afterPr.value.state === 'closed' && !afterPr.value.merged) {
        const closeDetail = `PR_CLOSED_UNMERGED: PR #${prNumber} 在合并执行期间已关闭且未合并`
        const settled = await settleActionFailure(
          dispatchedClaim,
          permit,
          'FAILED',
          closeDetail,
          now,
          {
            pauseTask: false,
          },
        )
        if (!settled.ok) return settled
        const converged = await convergeClosedUnmergedPrTask({
          taskId: dispatchedClaim.intent.task_id,
          prNumber,
          prUrl: afterPr.value.url,
          detail: closeDetail,
          source: 'action_gateway',
          now,
        })
        if (!converged.ok || (!converged.value.converged && !converged.value.alreadyTerminal)) {
          await pauseGatewayTaskFallback(dispatchedClaim.intent.task_id, closeDetail, now)
        }
        return ok(result(dispatchedClaim, settled.value.status, { error: closeDetail }))
      }
      if (!afterPr.ok && afterPr.error.kind === 'PROTOCOL_ERROR') {
        const unsettled = await settleActionFailure(
          dispatchedClaim,
          permit,
          'UNCERTAIN',
          afterPr.error.detail,
          now,
        )
        if (!unsettled.ok) return unsettled
        return ok(result(dispatchedClaim, unsettled.value.status, { error: afterPr.error.detail }))
      }
    }
    if (!merged.ok && supportsNativeEnqueue && isMergeQueueRequiredDetail(merged.error.detail)) {
      const adapted = await switchDirectMergeToNativeQueue(
        dispatchedClaim,
        permit,
        merged.error.detail,
        now,
      )
      if (!adapted.ok) return adapted
      return ok(
        result(dispatchedClaim, adapted.value.status, {
          error: merged.error.detail,
        }),
      )
    }
    const conflictClassification = classifyMergeConflict({
      errorKind: merged.error.kind,
      errorDetail: merged.error.detail,
      ...(prMergeable === undefined ? {} : { prMergeable }),
      ...(prMergeableState === undefined ? {} : { prMergeableState }),
    })
    if (
      conflictClassification === 'mechanical_pure_base' ||
      (merged.error.kind === 'CONFLICT' && isBehindConflictMessage(merged.error.detail))
    ) {
      return handleMergeBranchBehind(
        dispatchedClaim,
        permit,
        worktreePath,
        now,
        merged.error.detail,
      )
    }
    const status = definiteFailure(merged.error.kind) ? 'FAILED' : 'UNCERTAIN'
    const settled = await settleActionFailure(
      dispatchedClaim,
      permit,
      status,
      merged.error.detail,
      now,
      failureSettlementOptions(merged.error, now),
    )
    if (!settled.ok) return settled
    return ok(result(dispatchedClaim, settled.value.status, { error: merged.error.detail }))
  }

  const resolvedUrl =
    prUrl ??
    (await resolveCheckTargetPrUrl(
      dispatchedClaim.intent.task_id,
      dispatchedClaim.intent.head_sha,
      prNumber,
      dispatchedClaim.outbox.remote_url,
    ))
  const branchDeleted = await cleanupBranchBestEffort(mergeGw, dispatchedClaim)
  const settled = await settleMergeActionSuccess(
    dispatchedClaim,
    permit,
    {
      prNumber,
      prUrl: resolvedUrl,
      mergeSha: merged.value.sha,
      mergeMethod,
      branchDeleted,
    },
    now,
  )
  if (!settled.ok) return settled
  return ok(result(dispatchedClaim, settled.value.status, { prNumber, prUrl: resolvedUrl }))
}

async function executeClaim(
  claim: ManagedActionOutboxClaim,
  deps: ManagedActionGatewayDeps,
  now: string,
): Promise<Result<ManagedActionGatewayResult>> {
  if (claim.intent.action === 'merge_pr') {
    return executeMergeClaim(claim, deps, now)
  }
  const acquired = await acquireExecutingPermit(claim, now, 'push_and_pr')
  if (!acquired.ok) return acquired.response
  const { permit, worktreePath } = acquired

  const knownParentShas = await listKnownBranchPushHeadShas(
    claim.intent.task_id,
    claim.intent.head_branch,
    claim.intent.id,
  )
  const previousHeadSha = knownParentShas[0]
  const timeoutOpt = await repoExplicitGitRemoteTimeoutOption(claim.intent.repo_id)
  const push = await deps.push.push({
    worktreePath,
    remoteUrl: claim.intent.remote_url,
    headBranch: claim.intent.head_branch,
    headSha: claim.intent.head_sha,
    ...(previousHeadSha === undefined ? {} : { expectedParentSha: previousHeadSha }),
    ...(knownParentShas.length === 0 ? {} : { expectedParentShas: knownParentShas }),
    ...timeoutOpt,
  })
  if (!push.ok) {
    const status = definiteFailure(push.error.kind) ? 'FAILED' : 'UNCERTAIN'
    if (status === 'FAILED' && push.error.kind === 'CONFLICT') {
      const settled = await settleActionFailure(claim, permit, 'FAILED', push.error.detail, now, {
        pauseTask: false,
      })
      if (!settled.ok) return settled
      const stateGw = stateGatewayFor(deps)
      const reconciled = await reconcileTicketHeadDrift({
        taskId: claim.intent.task_id,
        remoteUrl: claim.intent.remote_url,
        baseBranch: claim.intent.base_branch,
        headBranch: claim.intent.head_branch,
        trigger: 'push_and_pr',
        ...(stateGw === undefined ? {} : { pullRequestStates: stateGw }),
        now,
      })
      if (!reconciled.ok) return reconciled
      if (reconciled.value.outcome === 'unchanged') {
        await pauseGatewayTaskFallback(claim.intent.task_id, push.error.detail, now)
      }
      return ok(result(claim, settled.value.status, { error: push.error.detail }))
    }
    const settled = await settleActionFailure(claim, permit, status, push.error.detail, now)
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: push.error.detail }))
  }
  if (push.value.headSha !== claim.intent.head_sha) {
    const detail = `push 返回 ${push.value.headSha}，与 intent ${claim.intent.head_sha} 不一致`
    const settled = await settleActionFailure(claim, permit, 'FAILED', detail, now)
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: detail }))
  }
  const recordedPush = await recordActionPushSucceeded(claim, permit, push.value, now)
  if (!recordedPush.ok) {
    const settled = await settleActionFailure(
      claim,
      permit,
      'UNCERTAIN',
      recordedPush.error.detail,
      now,
    )
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: recordedPush.error.detail }))
  }

  const repoForPr = await getRepoBinding(claim.intent.repo_id)
  const normalizedPrTitle =
    repoForPr !== null && Object.keys(repoForPr.commit_policy).length > 0
      ? normalizeCommitSubjectForPolicy(repoForPr.commit_policy, claim.intent.pr_title, {
          defaultScope: repoForPr.default_scope_paths?.[0] ?? null,
        })
      : null
  const effectivePrTitle =
    normalizedPrTitle?.ok === true ? normalizedPrTitle.value.subject : claim.intent.pr_title

  const beforePr = await revalidate(claim, () => clock(deps), permit)
  if (!beforePr.ok) {
    const detail = `push 后控制或授权变化：${beforePr.error.detail}`
    const settled = await settleActionFailure(claim, permit, 'UNCERTAIN', detail, clock(deps))
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: detail }))
  }

  const prInput = {
    repoId: claim.intent.repo_id,
    remoteUrl: claim.intent.remote_url,
    baseBranch: claim.intent.base_branch,
    headBranch: claim.intent.head_branch,
    expectedHeadSha: claim.intent.head_sha,
    title: effectivePrTitle,
    body: claim.intent.pr_body,
  }
  const dispatchCtrl: Parameters<PullRequestGateway['createPullRequest']>[1] = {
    async checkCurrentAuthority(target) {
      if (
        target.repoId !== claim.intent.repo_id ||
        target.remoteUrl !== claim.intent.remote_url ||
        target.baseBranch !== claim.intent.base_branch ||
        target.headBranch !== claim.intent.head_branch ||
        target.expectedHeadSha !== claim.intent.head_sha
      ) {
        return err(makeError('CONFLICT', '创建 PR 的请求绑定与当前 action intent 不一致'))
      }
      const current = await revalidate(claim, () => clock(deps))
      if (!current.ok) return current
      if (!(await executionPermitCanDispatch(permit.id, () => clock(deps))))
        return err(makeError('CONFLICT', '创建 PR 请求发送前授权已失效或到期'))
      return ok(undefined)
    },
  }
  // 单原单单开 PR 守卫（#686-1）：跨工作流检测同 external_issue 是否已有其他非终态任务绑定开放 PR。
  const duplicateOpenPr = await asRole('keel_control', async (c) => {
    const ctx = (
      await c.query<{ workflow_id: string | null; external_issue: string | null }>(
        `SELECT w.id AS workflow_id,
                COALESCE(w.external_issue, n.external_issue, t.handoff->>'root_external_issue') AS external_issue
         FROM managed_ticket_task t
         LEFT JOIN managed_workflow_node n ON n.ticket_task_id = t.id
         LEFT JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE t.id = $1
         LIMIT 1`,
        [claim.intent.task_id],
      )
    ).rows[0]
    if (!ctx?.external_issue) return null
    const openPrs = await findOpenPrsForExternalIssueInTx(
      c,
      claim.intent.repo_id,
      ctx.external_issue,
      { excludeTaskId: claim.intent.task_id },
    )
    const conflict = openPrs.find(
      (item) =>
        item.workflowId !== ctx.workflow_id &&
        item.headBranch !== null &&
        item.headBranch !== claim.intent.head_branch,
    )
    return conflict === undefined ? null : { externalIssue: ctx.external_issue, conflict }
  })
  if (duplicateOpenPr !== null) {
    const detail = `DUPLICATE_OPEN_PR: issue ${duplicateOpenPr.externalIssue} 已有其他工作流绑定 PR #${duplicateOpenPr.conflict.prNumber}（task=${duplicateOpenPr.conflict.taskId}，branch=${duplicateOpenPr.conflict.headBranch ?? '?'}），拒绝重复建 PR`
    const settled = await settleActionFailure(claim, permit, 'FAILED', detail, clock(deps))
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: detail }))
  }

  let pr = await deps.pullRequests.createPullRequest(prInput, dispatchCtrl)
  let ancestorLagSha: string | null = null
  const resolveLagSha = async (detail: string): Promise<string | null> => {
    const fromDetail = await extractStaleAncestorShaFromConflict(
      worktreePath,
      claim.intent.head_sha,
      detail,
    )
    if (fromDetail !== null) return fromDetail
    const prMatch = /PR\s*#(\d+)/i.exec(detail)
    const stateGw = stateGatewayFor(deps)
    if (prMatch === null || stateGw === undefined) return null
    const prNum = Number(prMatch[1])
    if (!Number.isInteger(prNum) || prNum <= 0) return null
    const livePr = await stateGw.getPullRequest({
      repoId: claim.intent.repo_id,
      remoteUrl: claim.intent.remote_url,
      number: prNum,
      reconciliationObservation: true,
    })
    if (!livePr.ok || livePr.value.headSha === null || !VALID_SHA.test(livePr.value.headSha)) {
      return null
    }
    if (livePr.value.headSha.toLowerCase() === claim.intent.head_sha.toLowerCase()) return null
    return (await isAncestor(worktreePath, livePr.value.headSha, claim.intent.head_sha))
      ? livePr.value.headSha.toLowerCase()
      : null
  }
  if (!pr.ok && pr.error.kind === 'CONFLICT') {
    ancestorLagSha = await resolveLagSha(pr.error.detail)
    if (ancestorLagSha !== null) {
      const backoffs = deps.prReadAfterWriteBackoffMs ?? DEFAULT_PR_READ_AFTER_WRITE_BACKOFF_MS
      for (const delayMs of backoffs) {
        await sleepMs(delayMs)
        pr = await deps.pullRequests.createPullRequest(prInput, dispatchCtrl)
        if (pr.ok || pr.error.kind !== 'CONFLICT') {
          ancestorLagSha = null
          break
        }
        ancestorLagSha = await resolveLagSha(pr.error.detail)
        if (ancestorLagSha === null) break
      }
    }
  }
  if (!pr.ok) {
    const localDenial = pr.error.kind === 'PR_DISPATCH_DENIED'
    // 确认属于 GitHub PR API 读写滞后（PR 旧 head 为新推送 SHA 祖先）时保持 UNCERTAIN 15s 后复查，绝不误判 definite FAILED（#686-3）
    if (ancestorLagSha !== null) {
      const lagNow = clock(deps)
      const lagDetail = `PR API 暂未追平已推送 SHA（PR head=${ancestorLagSha.slice(0, 7)} 为 ${claim.intent.head_sha.slice(0, 7)} 祖先），保持 UNCERTAIN 15s 后复查：${pr.error.detail}`
      const settled = await settleActionFailure(claim, permit, 'UNCERTAIN', lagDetail, lagNow, {
        nextAttemptAt: new Date(Date.parse(lagNow) + 15_000).toISOString(),
      })
      if (!settled.ok) return settled
      return ok(result(claim, settled.value.status, { error: lagDetail }))
    }
    // 未发送 PR 请求不否认先前已执行的 push，仍由只读对账确认整体结果。
    const status = !localDenial && definiteFailure(pr.error.kind) ? 'FAILED' : 'UNCERTAIN'
    const settled = await settleActionFailure(
      claim,
      permit,
      status,
      pr.error.detail,
      localDenial ? clock(deps) : now,
      failureSettlementOptions(pr.error, localDenial ? clock(deps) : now),
    )
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { error: pr.error.detail }))
  }

  const repoForTimeout = await getRepoBinding(claim.intent.repo_id)
  const settled = await settleActionSuccess(
    claim,
    permit,
    pr.value,
    now,
    checkDeadline(now, deps, repoForTimeout?.check_timeout_ms),
  )
  if (!settled.ok) return settled
  return ok(
    result(claim, settled.value.status, {
      prNumber: pr.value.number,
      prUrl: pr.value.url,
    }),
  )
}

export async function runActionGatewayOnce(
  deps: ManagedActionGatewayDeps,
  shouldStop?: () => boolean,
): Promise<Result<ManagedActionGatewayResult | null>> {
  const now = clock(deps)
  await expireExecutingActions(now)
  if (shouldStop?.()) return ok(null)
  const claim = await claimActionOutbox(now)
  if (claim === null) return ok(null)
  return executeClaim(claim, deps, now)
}

type RecordObservationHint = (notBeforeMs: number) => void

async function unknownObservation(
  claim: ManagedActionOutboxClaim,
  error: KeelError,
  recordHint?: RecordObservationHint,
): Promise<Result<ManagedActionGatewayResult>> {
  const hint = error.rateLimit?.notBeforeMs
  if (
    error.kind === 'HARNESS_UNAVAILABLE' &&
    error.rateLimit?.provider === 'github' &&
    hint !== undefined &&
    Number.isSafeInteger(hint) &&
    Number.isFinite(new Date(hint).getTime())
  ) {
    recordHint?.(hint)
  }
  const targetClaim =
    error.operationalFact === undefined
      ? claim
      : await recordUncertainObservationPatch(claim, {
          operational_fact: error.operationalFact,
        })
  return ok(result(targetClaim, 'UNCERTAIN', { error: error.detail }))
}

async function reconcileMergeClaim(
  claim: ManagedActionOutboxClaim,
  deps: ManagedActionReadDeps,
  now: string,
  recordHint?: RecordObservationHint,
): Promise<Result<ManagedActionGatewayResult>> {
  const stateGw = stateGatewayFor(deps)
  if (stateGw === undefined) {
    return ok(
      result(claim, 'UNCERTAIN', {
        error: 'ActionGateway 未配置 PullRequestStateGateway，无法对账',
      }),
    )
  }
  const prNumber = claim.intent.pr_number
  const mergeMethod = claim.intent.merge_method
  if (prNumber === undefined || mergeMethod === undefined) {
    const failed = await markReconciledFailure(claim, 'merge_pr 意图缺少 PR 编号或合并方式', now)
    if (!failed.ok) return failed
    return ok(
      result(
        claim,
        failed.value.status,
        failed.value.last_error === null ? {} : { error: failed.value.last_error },
      ),
    )
  }
  const pr = await stateGw.getPullRequest({
    repoId: claim.intent.repo_id,
    remoteUrl: claim.intent.remote_url,
    number: prNumber,
    reconciliationObservation: true,
  })
  if (!pr.ok) {
    return unknownObservation(claim, pr.error, recordHint)
  }
  if (pr.value.merged) {
    const evidence = classifyMergedObservation(pr.value, {
      prNumber,
      headSha: claim.intent.head_sha,
      baseBranch: claim.intent.base_branch,
    })
    if (evidence.kind === 'unknown') {
      return ok(result(claim, 'UNCERTAIN', { error: evidence.detail }))
    }
    if (evidence.kind === 'contradictory_head') {
      const failed = await markReconciledFailure(claim, evidence.detail, now)
      if (!failed.ok) return failed
      return ok(result(claim, failed.value.status, { error: evidence.detail }))
    }
    // 对账只核销已观察的合并。旧意图不能授权新的远端分支清理。
    const settled = await markReconciledMergeSuccess(
      claim,
      {
        prNumber,
        prUrl: evidence.url,
        mergeSha: evidence.mergeSha,
        mergeMethod,
        branchDeleted: false,
      },
      now,
    )
    if (!settled.ok) return settled
    return ok(result(claim, settled.value.status, { prNumber, prUrl: evidence.url }))
  }
  if (pr.value.state === 'closed' && pr.value.merged === false) {
    const closeDetail = `PR_CLOSED_UNMERGED: 远端 PR #${prNumber} 已关闭且未合并（headSha=${pr.value.headSha ?? '未知'}）`
    const failed = await markReconciledFailure(claim, closeDetail, now)
    if (!failed.ok) return failed
    const converged = await convergeClosedUnmergedPrTask({
      taskId: claim.intent.task_id,
      prNumber,
      prUrl: pr.value.url,
      detail: closeDetail,
      source: 'action_gateway',
      now,
    })
    if (!converged.ok || (!converged.value.converged && !converged.value.alreadyTerminal)) {
      await pauseGatewayTaskFallback(claim.intent.task_id, closeDetail, now)
    }
    return ok(
      result(
        claim,
        failed.value.status,
        failed.value.last_error === null ? {} : { error: failed.value.last_error },
      ),
    )
  }
  const targetStillEligible =
    pr.value.state === 'open' &&
    pr.value.headSha === claim.intent.head_sha &&
    openMergeTargetError(pr.value.baseBranch, claim.intent.base_branch) === null
  if (
    !isKnownDirectMergeAttempt(claim) &&
    (!isKnownNativeMergeQueueAttempt(claim) || targetStillEligible)
  ) {
    if (targetStillEligible && typeof stateGw.readPullRequestMergeQueue === 'function') {
      const mergeAttempt =
        typeof claim.outbox.result === 'object' &&
        claim.outbox.result !== null &&
        'merge_attempt' in claim.outbox.result &&
        typeof claim.outbox.result.merge_attempt === 'object' &&
        claim.outbox.result.merge_attempt !== null
          ? (claim.outbox.result.merge_attempt as Record<string, unknown>)
          : null
      const enqueuedAt =
        typeof mergeAttempt?.enqueued_at === 'string' && mergeAttempt.enqueued_at.trim() !== ''
          ? mergeAttempt.enqueued_at
          : claim.intent.created_at
      let queueUnavailableFact: ExternalOperationalFact | undefined
      const mq = await stateGw.readPullRequestMergeQueue({
        repoId: claim.intent.repo_id,
        remoteUrl: claim.intent.remote_url,
        number: prNumber,
        reconciliationObservation: true,
        expected: {
          headSha: claim.intent.head_sha,
          baseBranch: claim.intent.base_branch,
        },
        enqueuedAt,
        onUnavailableFact: (fact) => {
          queueUnavailableFact = fact
        },
      })
      if (!mq.ok) {
        return unknownObservation(claim, mq.error, recordHint)
      }
      if (mq.value.state === 'observed' && mq.value.membership.state === 'queued') {
        const observedClaim = await recordUncertainObservationPatch(claim, {
          queue_observation: buildQueueObservationFromSnapshot(
            mq.value,
            'queued',
            mq.value.membership.entryState,
            now,
          ),
        })
        const authorityStatus = await asRole('keel_control', async (c) => {
          const tRow = (
            await c.query<{
              status: import('../../contracts/managed.js').ManagedTicketStatus
              last_error: string | null
            }>('SELECT status, last_error FROM managed_ticket_task WHERE id=$1', [
              claim.intent.task_id,
            ])
          ).rows[0]
          if (tRow === undefined) {
            return { controlled: true, revoked: true }
          }
          const boundary = await isTaskControlledOrRevokedOnReconcileInTx(
            c,
            claim.intent.task_id,
            tRow.status,
            tRow.last_error,
            claim.outbox.permit_id,
          )
          if (boundary.controlled) return { controlled: true, revoked: boundary.policyRevoked }
          const live = await hasLiveAuthorityForReconcileInTx(c, claim, now)
          return { controlled: false, revoked: !live }
        })
        if (authorityStatus.controlled || authorityStatus.revoked) {
          const dequeueGw = dequeueGatewayFor(deps)
          if (typeof dequeueGw === 'function') {
            const deq = await dequeueGw({
              repoId: claim.intent.repo_id,
              remoteUrl: claim.intent.remote_url,
              prNumber,
              expectedHeadSha: claim.intent.head_sha,
            })
            if (deq.ok) {
              const afterDeq = await recordUncertainObservationPatch(observedClaim, {
                dequeue_observation: {
                  outcome: deq.value.state,
                  entry_id: deq.value.entryId,
                  observed_at: now,
                },
              })
              const reason = authorityStatus.revoked
                ? `PR #${prNumber} 授权已撤销，已确认从 GitHub Merge Queue 退出（${deq.value.state}）`
                : `PR #${prNumber} 处于受控暂停/取消，已确认从 GitHub Merge Queue 退出（${deq.value.state}）`
              const paused = await handleNativeMergeQueueEviction(
                afterDeq,
                { kind: 'requeue_pr_ready', reason, baseSha: pr.value.baseSha ?? null },
                now,
              )
              if (!paused.ok) return paused
              return ok(
                result(
                  afterDeq,
                  paused.value.status,
                  paused.value.last_error === null ? {} : { error: paused.value.last_error },
                ),
              )
            }
            const unrevoked = await recordUncertainObservationPatch(observedClaim, {
              dequeue_observation: {
                outcome: 'remote_async_cancel_uncertain',
                reason: deq.error.detail,
                observed_at: now,
              },
            })
            return ok(
              result(unrevoked, 'UNCERTAIN', {
                error: `PR #${prNumber} 授权撤销或受控后退队失败，已提交远端异步队列可能仍会执行：${deq.error.detail}`,
              }),
            )
          }
          const noDeq = await recordUncertainObservationPatch(observedClaim, {
            dequeue_observation: {
              outcome: 'remote_async_cancel_uncertain',
              reason: 'merge gateway does not support dequeuePullRequestMergeQueue',
              observed_at: now,
            },
          })
          return ok(
            result(noDeq, 'UNCERTAIN', {
              error: `PR #${prNumber} 仍在 GitHub Merge Queue 且当前网关不支持自动退队，已提交远端异步动作可能仍完成合并，仅保持只读跟踪`,
            }),
          )
        }
        return ok(
          result(observedClaim, 'UNCERTAIN', {
            error: `PR #${prNumber} 仍在 GitHub Merge Queue（${mq.value.membership.entryState}），持有可唤醒等待`,
          }),
        )
      }
      if (
        mq.value.state === 'observed' &&
        mq.value.membership.state === 'not_queued' &&
        isKnownNativeMergeQueueAttempt(claim)
      ) {
        const observedNotQueued = await recordUncertainObservationPatch(claim, {
          queue_observation: buildQueueObservationFromSnapshot(
            mq.value,
            'not_queued',
            undefined,
            now,
          ),
        })
        const prevObs =
          typeof claim.outbox.result === 'object' &&
          claim.outbox.result !== null &&
          'queue_observation' in claim.outbox.result &&
          typeof claim.outbox.result.queue_observation === 'object' &&
          claim.outbox.result.queue_observation !== null
            ? (claim.outbox.result.queue_observation as Record<string, unknown>)
            : null
        const prevFailedChecks = Array.isArray(prevObs?.failed_checks)
          ? prevObs.failed_checks
              .map((entry) => {
                if (typeof entry !== 'object' || entry === null) return null
                const rec = entry as Record<string, unknown>
                if (typeof rec.name !== 'string' || typeof rec.conclusion !== 'string') return null
                return {
                  name: rec.name,
                  source:
                    rec.kind === 'status_context'
                      ? ('commit_status' as const)
                      : ('check_run' as const),
                  conclusion: rec.conclusion,
                  detailsUrl: pr.value.url,
                }
              })
              .filter((x): x is NonNullable<typeof x> => x !== null)
          : []
        const prevRollup =
          typeof prevObs?.rollup_state === 'string' ? prevObs.rollup_state : undefined
        const groupFailedChecks =
          mq.value.mergeGroup.state === 'observed'
            ? mq.value.mergeGroup.checks
                .filter(
                  (c) =>
                    c.conclusion !== null &&
                    c.conclusion !== 'SUCCESS' &&
                    c.conclusion !== 'NEUTRAL' &&
                    c.conclusion !== 'SKIPPED',
                )
                .map((c) => ({
                  name: c.name,
                  source:
                    c.kind === 'status_context'
                      ? ('commit_status' as const)
                      : ('check_run' as const),
                  conclusion: c.conclusion ?? 'FAILURE',
                  detailsUrl: pr.value.url,
                }))
            : []
        const mergedFailedChecks =
          groupFailedChecks.length > 0 ? groupFailedChecks : prevFailedChecks
        const taskRowForEvict = await getManagedActionTask(claim.intent.task_id)
        const handoffEviction =
          taskRowForEvict !== null &&
          typeof taskRowForEvict.handoff === 'object' &&
          taskRowForEvict.handoff !== null &&
          typeof (taskRowForEvict.handoff as Record<string, unknown>).merge_queue_eviction ===
            'object' &&
          (taskRowForEvict.handoff as Record<string, unknown>).merge_queue_eviction !== null
            ? ((taskRowForEvict.handoff as Record<string, unknown>).merge_queue_eviction as Record<
                string,
                unknown
              >)
            : null
        const removalReason = mq.value.latestRemoval?.reason?.toUpperCase().trim() ?? null
        const hasConflict =
          removalReason === 'MERGE_CONFLICT' ||
          removalReason === 'UNMERGEABLE' ||
          pr.value.mergeable === false ||
          pr.value.mergeableState === 'dirty'
        const hasFailedGroupCheck =
          removalReason === 'FAILED_CHECKS' ||
          mergedFailedChecks.length > 0 ||
          prevRollup === 'FAILURE' ||
          prevRollup === 'ERROR' ||
          (mq.value.mergeGroup.state === 'observed' &&
            (mq.value.mergeGroup.rollupState === 'FAILURE' ||
              mq.value.mergeGroup.rollupState === 'ERROR'))
        // 彻底移除误诊启发式，仅在非显式无关移出原因且本地 workflow 真实缺少 merge_group 触发器时判定（#686-9）
        const isExplicitNonTriggerRemoval =
          removalReason !== null && MERGE_QUEUE_EXPLICIT_NON_TRIGGER_REASONS.has(removalReason)
        const missingMergeGroupTrigger =
          !hasConflict &&
          !hasFailedGroupCheck &&
          !isExplicitNonTriggerRemoval &&
          repoWorkflowsMissingMergeGroupTrigger(taskRowForEvict?.worktree_path)
        let effectiveFailedChecks = mergedFailedChecks
        if (
          hasFailedGroupCheck &&
          effectiveFailedChecks.length === 0 &&
          deps.checks !== undefined
        ) {
          const observedSha =
            (typeof prevObs?.merge_group_head_oid === 'string' &&
            VALID_SHA.test(prevObs.merge_group_head_oid)
              ? prevObs.merge_group_head_oid
              : null) ?? claim.intent.head_sha
          const checkSnap = await deps.checks
            .observeRequiredChecks({
              repoId: claim.intent.repo_id,
              remoteUrl: claim.intent.remote_url,
              prNumber,
              expectedHeadSha: observedSha,
              requiredChecks: [...(claim.intent.project_required_checks ?? [])],
              observedAt: now,
            })
            .catch(() => null)
          if (checkSnap?.ok) {
            const bad = checkSnap.value.checks
              .filter(
                (item) =>
                  item.conclusion !== null &&
                  !['success', 'neutral', 'skipped', 'pending', 'queued', 'in_progress'].includes(
                    item.conclusion.toLowerCase(),
                  ),
              )
              .map((item) => ({
                name: item.name,
                source:
                  item.source === 'commit_status'
                    ? ('commit_status' as const)
                    : ('check_run' as const),
                conclusion: item.conclusion ?? 'FAILURE',
                detailsUrl: item.detailsUrl ?? pr.value.url,
              }))
            if (bad.length > 0) {
              effectiveFailedChecks = bad
            }
          }
        }
        const allowAutoRequeue =
          removalReason === null || MERGE_QUEUE_ALLOWLIST_AUTO_REQUEUE_REASONS.has(removalReason)
        const nowMs = Date.parse(now)
        const recentEvictionCount = Array.isArray(handoffEviction?.recent_evicted_at)
          ? handoffEviction.recent_evicted_at.filter(
              (t): t is string =>
                typeof t === 'string' &&
                Number.isFinite(Date.parse(t)) &&
                nowMs - Date.parse(t) <= MERGE_QUEUE_REQUEUE_WINDOW_MS,
            ).length
          : 0
        const evictionAction: import('./action-merge-store.js').NativeMergeQueueEvictionAction =
          hasConflict
            ? {
                kind: 'merge_conflict',
                baseSha: pr.value.baseSha ?? null,
                reason: `PR #${prNumber} 因合并冲突从 GitHub Merge Queue 移出（reason=${removalReason ?? 'dirty'}），转入解冲突返工（不占用 CI_REWORK_LIMIT）`,
              }
            : hasFailedGroupCheck || missingMergeGroupTrigger
              ? {
                  kind: 'checks_failed',
                  triggerMissing: missingMergeGroupTrigger,
                  failedChecks: missingMergeGroupTrigger
                    ? [
                        {
                          name: 'merge_group_trigger_missing',
                          source: 'check_run',
                          conclusion: 'FAILURE',
                          detailsUrl: pr.value.url,
                          summary:
                            '本地 .github/workflows/*.yml(yaml) 未配置 on: merge_group 触发器，请补充后重试',
                        },
                      ]
                    : effectiveFailedChecks.length > 0
                      ? effectiveFailedChecks
                      : [
                          {
                            name: 'merge_group_checks',
                            source: 'check_run',
                            conclusion: removalReason ?? prevRollup ?? 'FAILURE',
                            detailsUrl: pr.value.url,
                            summary: `GitHub Merge Queue merge_group 检查失败（reason=${removalReason ?? prevRollup ?? 'FAILURE'}）`,
                          },
                        ],
                  reason: missingMergeGroupTrigger
                    ? `PR #${prNumber} 从 GitHub Merge Queue 移出，且本地 .github/workflows 确认缺少 merge_group 触发器`
                    : `PR #${prNumber} 因 merge_group 检查失败（reason=${removalReason ?? prevRollup ?? 'FAILURE'}）从 GitHub Merge Queue 移出，转入 PR_CHECKS_FAILED 受控返工`,
                }
              : !allowAutoRequeue
                ? {
                    kind: 'pause_requeue_limit',
                    baseSha: pr.value.baseSha ?? null,
                    reason: `PR #${prNumber} 被显式移出合并队列（reason=${removalReason}），按白名单策略不自动重新入队，等待人工确认`,
                  }
                : recentEvictionCount >= MERGE_QUEUE_MAX_AUTO_REQUEUES
                  ? {
                      kind: 'pause_requeue_limit',
                      baseSha: pr.value.baseSha ?? null,
                      reason: `PR #${prNumber} 在 24 小时内已无过错自动重入合并队列 ${recentEvictionCount} 次（本次 reason=${removalReason ?? 'unknown'}），已暂停以避免紧密循环`,
                    }
                  : {
                      kind: 'requeue_pr_ready',
                      baseSha: pr.value.baseSha ?? null,
                      backoffSeconds:
                        MERGE_QUEUE_REQUEUE_BACKOFF_SECONDS[
                          Math.min(
                            recentEvictionCount,
                            MERGE_QUEUE_REQUEUE_BACKOFF_SECONDS.length - 1,
                          )
                        ] ?? 180,
                      reason: `PR #${prNumber} 已从 GitHub Merge Queue 移出（reason=${removalReason ?? 'unknown'}），自身检查仍有效，带退避回 PR_READY 重新评估入队`,
                    }
        const evicted = await handleNativeMergeQueueEviction(observedNotQueued, evictionAction, now)
        if (!evicted.ok) return evicted
        return ok(
          result(
            observedNotQueued,
            evicted.value.status,
            evicted.value.last_error === null ? {} : { error: evicted.value.last_error },
          ),
        )
      }
      if (mq.value.state === 'unavailable') {
        if (mq.value.reason === 'rate_limited') {
          const retryMs = mq.value.retryNotBefore ? Date.parse(mq.value.retryNotBefore) : Number.NaN
          const rateErr: KeelError = {
            ...makeError(
              'HARNESS_UNAVAILABLE',
              `PR #${prNumber} Merge Queue 回查限流，保持只读等待`,
            ),
            ...(Number.isFinite(retryMs)
              ? {
                  rateLimit: {
                    provider: 'github',
                    status: queueUnavailableFact?.httpStatus === 429 ? 429 : 403,
                    basis: 'retry_after',
                    notBeforeMs: retryMs,
                  },
                }
              : {}),
            operationalFact: {
              provider: 'github',
              category: 'rate_limited',
              ...(queueUnavailableFact?.httpStatus === undefined
                ? {}
                : { httpStatus: queueUnavailableFact.httpStatus }),
              ...(Number.isFinite(retryMs) ? { retryNotBeforeMs: retryMs } : {}),
              remoteEffectUnknown: false,
            },
          }
          const observedClaim = await recordUncertainObservationPatch(claim, {
            queue_observation: {
              state: 'unavailable',
              reason: 'rate_limited',
              category: 'rate_limited',
              ...(mq.value.retryNotBefore === undefined
                ? {}
                : { retry_not_before: mq.value.retryNotBefore }),
              observed_at: now,
            },
          })
          return unknownObservation(observedClaim, rateErr, recordHint)
        }
        const category = queueUnavailableFact?.category ?? 'transient_unavailable'
        const unavailableErr: KeelError = {
          ...makeError(
            category === 'auth_denied' ? 'AUTH_FAILED' : 'HARNESS_UNAVAILABLE',
            `PR #${prNumber} Merge Queue 状态暂不可查（${mq.value.reason}）`,
          ),
          ...(queueUnavailableFact === undefined ? {} : { operationalFact: queueUnavailableFact }),
        }
        const observedClaim = await recordUncertainObservationPatch(claim, {
          queue_observation: {
            state: 'unavailable',
            reason: mq.value.reason,
            category,
            ...(queueUnavailableFact?.httpStatus === undefined
              ? {}
              : { http_status: queueUnavailableFact.httpStatus }),
            observed_at: now,
          },
        })
        return unknownObservation(observedClaim, unavailableErr, recordHint)
      }
    }
    return unknownObservation(
      claim,
      makeError('PROTOCOL_ERROR', '无法证明原合并尝试是同步直合；保留只读回查'),
      recordHint,
    )
  }
  const targetError =
    pr.value.state === 'open'
      ? openMergeTargetError(pr.value.baseBranch, claim.intent.base_branch)
      : null
  if (targetError !== null) {
    if (targetError.kind !== 'STALE_EVIDENCE')
      return unknownObservation(claim, targetError, recordHint)
    const failed = await markReconciledFailure(claim, targetError.detail, now)
    if (!failed.ok) return failed
    await pauseGatewayTaskFallback(claim.intent.task_id, targetError.detail, now)
    return ok(result(claim, failed.value.status, { error: targetError.detail }))
  }
  if (pr.value.state === 'open' && pr.value.headSha === claim.intent.head_sha) {
    const retried = await markReconciledRetry(
      claim,
      '远端 PR 仍处于 open 且 head SHA 未变；已确认尚未合并，安全重排 merge_pr',
      now,
    )
    if (!retried.ok) return retried
    return ok(result(claim, retried.value.status))
  }
  if (
    pr.value.state === 'open' &&
    !pr.value.merged &&
    pr.value.headSha !== null &&
    pr.value.headSha !== claim.intent.head_sha
  ) {
    const detail = `远端 PR #${prNumber} head SHA ${pr.value.headSha} 与 merge_pr intent ${claim.intent.head_sha} 不一致`
    const failed = await markReconciledFailure(claim, detail, now)
    if (!failed.ok) return failed
    const reconciled = await reconcileTicketHeadDrift({
      taskId: claim.intent.task_id,
      remoteUrl: claim.intent.remote_url,
      baseBranch: claim.intent.base_branch,
      headBranch: claim.intent.head_branch,
      prNumber,
      trigger: 'merge_pr',
      pullRequestStates: stateGw,
      now,
    })
    if (!reconciled.ok) return reconciled
    if (reconciled.value.outcome === 'unchanged') {
      await pauseGatewayTaskFallback(claim.intent.task_id, detail, now)
    }
    return ok(
      result(
        claim,
        failed.value.status,
        failed.value.last_error === null ? {} : { error: failed.value.last_error },
      ),
    )
  }
  const closeDetail = `远端 PR #${prNumber} 状态为 ${pr.value.state}（merged=${String(pr.value.merged)}, headSha=${pr.value.headSha ?? '未知'}），不能自动重排`
  const failed = await markReconciledFailure(claim, closeDetail, now)
  if (!failed.ok) return failed
  await pauseGatewayTaskFallback(claim.intent.task_id, closeDetail, now)
  return ok(
    result(
      claim,
      failed.value.status,
      failed.value.last_error === null ? {} : { error: failed.value.last_error },
    ),
  )
}

async function reconcileClaim(
  claim: ManagedActionOutboxClaim,
  deps: ManagedActionReadDeps,
  now: string,
  recordHint?: RecordObservationHint,
): Promise<Result<ManagedActionGatewayResult>> {
  if (claim.intent.action === 'merge_pr') {
    return reconcileMergeClaim(claim, deps, now, recordHint)
  }
  const task = await getManagedActionTask(claim.intent.task_id)
  if (task === null) return err(makeError('NOT_FOUND', '找不到 ticket task'))

  const repoForReconcile = await getRepoBinding(claim.intent.repo_id)
  const reconciledTitle =
    repoForReconcile !== null && Object.keys(repoForReconcile.commit_policy).length > 0
      ? normalizeCommitSubjectForPolicy(repoForReconcile.commit_policy, claim.intent.pr_title, {
          defaultScope: repoForReconcile.default_scope_paths?.[0] ?? null,
        })
      : null
  const effectiveReconcileTitle =
    reconciledTitle?.ok === true ? reconciledTitle.value.subject : claim.intent.pr_title

  // 崩溃/回执丢失恢复：即使远端 ai/* 分支在 PR 合并后已被删除，也必须先只读回查远端 PR 状态，
  // 绝不能仅凭 push.inspect==='absent' 盲目重推或重复建 PR。
  if (typeof deps.pullRequests.findExistingPullRequest === 'function') {
    const lookupInput = {
      repoId: claim.intent.repo_id,
      remoteUrl: claim.intent.remote_url,
      baseBranch: claim.intent.base_branch,
      headBranch: claim.intent.head_branch,
      expectedHeadSha: claim.intent.head_sha,
      title: effectiveReconcileTitle,
      body: claim.intent.pr_body,
    }
    let existingPr = await deps.pullRequests.findExistingPullRequest(lookupInput)
    if (!existingPr.ok && existingPr.error.kind === 'CONFLICT') {
      // 仅当旧 PR head 在本地 Git 确认是 intent.head_sha 的严格祖先时，才视作 GitHub 读写一致性滞后并短退避重试/UNCERTAIN（#686-3）
      let lagAncestorSha = await extractStaleAncestorShaFromConflict(
        task.worktree_path,
        claim.intent.head_sha,
        existingPr.error.detail,
      )
      if (lagAncestorSha !== null) {
        const backoffs = deps.prReadAfterWriteBackoffMs ?? DEFAULT_PR_READ_AFTER_WRITE_BACKOFF_MS
        for (const delayMs of backoffs) {
          await sleepMs(delayMs)
          existingPr = await deps.pullRequests.findExistingPullRequest(lookupInput)
          if (existingPr.ok || existingPr.error.kind !== 'CONFLICT') {
            lagAncestorSha = null
            break
          }
          lagAncestorSha = await extractStaleAncestorShaFromConflict(
            task.worktree_path,
            claim.intent.head_sha,
            existingPr.error.detail,
          )
          if (lagAncestorSha === null) break
        }
        if (!existingPr.ok && existingPr.error.kind === 'CONFLICT' && lagAncestorSha !== null) {
          const confirmedLagSha = lagAncestorSha
          const lagDetail = existingPr.error.detail
          const nextRetryAt = new Date(Date.parse(now) + 15_000).toISOString()
          const deferred = await asRole('keel_control', async (c) => {
            const updated = await c.query<Record<string, unknown>>(
              `UPDATE managed_action_outbox
               SET status='UNCERTAIN',
                   last_error=$2,
                   lease_token=NULL,
                   lease_until=NULL,
                   next_attempt_at=$3::timestamptz,
                   updated_at=$1::timestamptz
               WHERE id=$4 AND status = 'UNCERTAIN'
               RETURNING status`,
              [
                now,
                `PR 只读回查暂未追平已推送 SHA（PR head=${confirmedLagSha.slice(0, 7)} 为 ${claim.intent.head_sha.slice(0, 7)} 祖先），保持 UNCERTAIN 15s 后复查：${lagDetail}`,
                nextRetryAt,
                claim.outbox.id,
              ],
            )
            return updated.rows[0] !== undefined
          })
          if (deferred) {
            return ok(
              result(claim, 'UNCERTAIN', {
                error: `PR 只读回查暂未追平已推送 SHA（${claim.intent.head_sha.slice(0, 7)}），将在 15s 后复查`,
              }),
            )
          }
        }
      }
      if (!existingPr.ok && existingPr.error.kind === 'CONFLICT') {
        // 非祖先分叉或无法确认工作区祖先：沿用既有确定失败 + head-drift 对账路径
        const failed = await markReconciledFailure(claim, existingPr.error.detail, now)
        if (!failed.ok) return failed
        const stateGw = stateGatewayFor(deps)
        const reconciled = await reconcileTicketHeadDrift({
          taskId: claim.intent.task_id,
          remoteUrl: claim.intent.remote_url,
          baseBranch: claim.intent.base_branch,
          headBranch: claim.intent.head_branch,
          trigger: 'push_and_pr',
          ...(stateGw === undefined ? {} : { pullRequestStates: stateGw }),
          now,
        })
        if (!reconciled.ok) return reconciled
        if (reconciled.value.outcome === 'unchanged') {
          await pauseGatewayTaskFallback(claim.intent.task_id, existingPr.error.detail, now)
        }
        return ok(
          result(
            claim,
            failed.value.status,
            failed.value.last_error === null ? {} : { error: failed.value.last_error },
          ),
        )
      }
    }
    if (!existingPr.ok) {
      return unknownObservation(claim, existingPr.error, recordHint)
    }
    if (existingPr.value !== null) {
      const repoForTimeout = await getRepoBinding(claim.intent.repo_id)
      const settled = await markReconciledSuccess(
        claim,
        existingPr.value,
        now,
        checkDeadline(now, deps, repoForTimeout?.check_timeout_ms),
      )
      if (!settled.ok) return settled
      return ok(
        result(claim, settled.value.status, {
          prNumber: existingPr.value.number,
          prUrl: existingPr.value.url,
        }),
      )
    }
  } else {
    return ok(result(claim, 'UNCERTAIN', { error: '未配置只读 PR 回查，不能把未知结果当作未创建' }))
  }

  const timeoutOpt = await repoExplicitGitRemoteTimeoutOption(claim.intent.repo_id)
  const inspect = await deps.push.inspect({
    worktreePath: task.worktree_path,
    remoteUrl: claim.intent.remote_url,
    headBranch: claim.intent.head_branch,
    ...timeoutOpt,
  })
  if (!inspect.ok) {
    return ok(result(claim, 'UNCERTAIN', { error: inspect.error.detail }))
  }
  if (inspect.value.state === 'absent') {
    const retried = await markReconciledRetry(
      claim,
      '远端分支与 PR 均不存在；已确认没有外部副作用，安全重排',
      now,
    )
    if (!retried.ok) return retried
    return ok(result(claim, retried.value.status))
  }
  if (inspect.value.headSha === claim.intent.head_sha) {
    const observedClaim = await recordUncertainObservationPatch(claim, {
      observed_push: {
        head_sha: inspect.value.headSha,
        head_branch: claim.intent.head_branch,
        observed_at: now,
      },
    })
    const retried = await markReconciledRetry(
      observedClaim,
      '远端已是同一 head 且未找到对应 PR；只读确认推送并校验当前授权与代次边界后重排',
      now,
    )
    if (!retried.ok) return retried
    return ok(result(observedClaim, retried.value.status))
  }
  const knownParentShas = await listKnownBranchPushHeadShas(
    claim.intent.task_id,
    claim.intent.head_branch,
    claim.intent.id,
  )
  if (inspect.value.headSha !== null && knownParentShas.includes(inspect.value.headSha)) {
    const ancestry = await readLocalGitAncestry(
      task.worktree_path,
      inspect.value.headSha,
      claim.intent.head_sha,
    )
    if (!ancestry.ok) return unknownObservation(claim, ancestry.error, recordHint)
    if (ancestry.value) {
      const retried = await markReconciledRetry(
        claim,
        '远端分支仍指向前序提交；新提交尚未推送且无对应 PR，安全重排',
        now,
      )
      if (!retried.ok) return retried
      return ok(result(claim, retried.value.status))
    }
  }
  const detail = `远端分支指向 ${inspect.value.headSha ?? '未知 SHA'}，不是 intent SHA`
  const failed = await markReconciledFailure(claim, detail, now)
  if (!failed.ok) return failed
  const stateGw = stateGatewayFor(deps)
  const reconciled = await reconcileTicketHeadDrift({
    taskId: claim.intent.task_id,
    remoteUrl: claim.intent.remote_url,
    baseBranch: claim.intent.base_branch,
    headBranch: claim.intent.head_branch,
    trigger: 'push_and_pr',
    ...(stateGw === undefined ? {} : { pullRequestStates: stateGw }),
    now,
  })
  if (!reconciled.ok) return reconciled
  if (reconciled.value.outcome === 'unchanged') {
    await pauseGatewayTaskFallback(claim.intent.task_id, detail, now)
  }
  return ok(
    result(
      claim,
      failed.value.status,
      failed.value.last_error === null ? {} : { error: failed.value.last_error },
    ),
  )
}

export interface UncertainReconcileMetrics {
  readonly attempted: number
  readonly settled: number
  readonly blocked: number
  readonly nextObservationAt: Readonly<Record<string, string>>
}

export interface UncertainReconcileFailure {
  readonly outboxId: string
  readonly taskId: string
  readonly error: KeelError
}

export interface UncertainReconcileReport {
  readonly results: readonly ManagedActionGatewayResult[]
  readonly metrics: UncertainReconcileMetrics
  readonly failures?: readonly UncertainReconcileFailure[]
}

export async function reconcileUncertainActionsDetailed(
  deps: ManagedActionGatewayDeps,
  shouldStop?: () => boolean,
): Promise<Result<UncertainReconcileReport>> {
  const now = clock(deps)
  // 先收口因进程崩溃而过期的 EXECUTING 租约，避免重启首轮对账漏扫并空等完整间隔。
  await expireExecutingActions(now)
  if (shouldStop?.()) {
    return ok({
      results: [],
      metrics: { attempted: 0, settled: 0, blocked: 0, nextObservationAt: {} },
    })
  }
  const uncertain = await listUncertainActions(now)
  const results: ManagedActionGatewayResult[] = []
  const failures: UncertainReconcileFailure[] = []
  let attempted = 0
  let settled = 0
  let blocked = 0
  const nextObservationAt: Record<string, string> = {}
  for (const claim of uncertain) {
    if (shouldStop?.()) break
    attempted += 1
    let remoteNotBefore = Number.NEGATIVE_INFINITY
    const reconciled = await reconcileClaim(claim, deps, now, (hint) => {
      remoteNotBefore = Math.max(remoteNotBefore, hint)
    })
    if (!reconciled.ok) {
      if (isStaleUncertainSettlement(reconciled.error)) continue
      // 非安全抛错的单条对账失败：保持 UNCERTAIN 并将下次观察排至队尾，防止饿死其他健康仓库的未知动作。
      // 缺失 ExecutionPermit 等持久化完整性异常仍通过 throw 立即中止暴露。
      blocked += 1
      const nextAt = new Date(
        Math.max(
          Date.parse(clock(deps)) + MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS,
          remoteNotBefore,
        ),
      ).toISOString()
      nextObservationAt[claim.outbox.id] = nextAt
      await deferUncertainObservation(claim, nextAt)
      failures.push({
        outboxId: claim.outbox.id,
        taskId: claim.intent.task_id,
        error: reconciled.error,
      })
      continue
    }
    if (reconciled.value.status === 'UNCERTAIN') {
      blocked += 1
      const nextAt = new Date(
        Math.max(
          Date.parse(clock(deps)) + MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS,
          remoteNotBefore,
        ),
      ).toISOString()
      nextObservationAt[claim.outbox.id] = nextAt
      await deferUncertainObservation(claim, nextAt)
    } else {
      settled += 1
    }
    results.push(reconciled.value)
  }
  if (results.length === 0 && failures.length > 0) {
    const firstFailure = failures[0]
    if (firstFailure !== undefined) return err(firstFailure.error)
  }
  return ok({
    results,
    metrics: {
      attempted,
      settled,
      blocked,
      nextObservationAt,
    },
    ...(failures.length === 0 ? {} : { failures }),
  })
}

export async function reconcileUncertainActions(
  deps: ManagedActionGatewayDeps,
  shouldStop?: () => boolean,
): Promise<Result<readonly ManagedActionGatewayResult[]>> {
  const detailed = await reconcileUncertainActionsDetailed(deps, shouldStop)
  return detailed.ok ? ok(detailed.value.results) : detailed
}

export async function reconcileAction(
  outboxId: string,
  deps: ManagedActionGatewayDeps,
): Promise<Result<ManagedActionGatewayResult>> {
  const outbox = await getActionOutbox(outboxId)
  if (outbox === null) return err(makeError('NOT_FOUND', '找不到 action outbox'))
  if (outbox.status !== 'UNCERTAIN')
    return err(makeError('CONFLICT', `action outbox 当前是 ${outbox.status}，无需回查`))
  const intent = await getActionIntent(outbox.action_intent_id)
  if (intent === null) return err(makeError('NOT_FOUND', '找不到 action intent'))
  return reconcileClaim({ outbox, intent }, deps, clock(deps))
}
